package acp

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"cc-agent/host/internal/adapters"
	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/rpc"
)

func TestSessionPromptRPCErrorEmitsTerminalFailedStatus(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed")
	}

	dir := t.TempDir()
	scriptPath := filepath.Join(dir, "mock-acp-err.mjs")
	script := `
import readline from 'node:readline';

const mode = process.env.MOCK_PROMPT_MODE || '503';
const rl = readline.createInterface({ input: process.stdin });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_ses_err' } }) + '\n');
  } else if (msg.method === 'session/set_model') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
  } else if (msg.method === 'session/prompt') {
    if (mode === '429') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32603, message: 'Internal error: Agent error', data: 'HTTP 429 Too Many Requests: rate limit exceeded' },
      }) + '\n');
    } else {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32603, message: 'Internal error: Agent error', data: '503 {"error":{"message":"503 - Tunnel Unavailable","type":"api_error"}}' },
      }) + '\n');
    }
  }
});
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}

	type emittedEvent struct {
		eventType protocol.UnifiedEventType
		payload   any
	}

	runCase := func(mode string, expectFirst protocol.UnifiedEventType, expectReason string) {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		var mu sync.Mutex
		var events []emittedEvent
		doneCh := make(chan struct{}, 1)

		ses, err := StartSession(ctx, Config{
			Harness:     protocol.HarnessKindDroid,
			Binary:      nodeBin,
			Args:        []string{scriptPath},
			Model:       "claude-sonnet-4-6",
			InitTimeout: 5 * time.Second,
			Env:         rpc.EnvOverrides{Set: map[string]string{"MOCK_PROMPT_MODE": mode}},
		}, adapters.StartParams{
			SessionID:    "ses_" + mode,
			TaskID:       "t_" + mode,
			WorktreePath: dir,
			Model:        "claude-sonnet-4-6",
		}, adapters.SessionCallbacks{
			Emit: func(_ string, _ string, evType protocol.UnifiedEventType, payload any) {
				mu.Lock()
				events = append(events, emittedEvent{eventType: evType, payload: payload})
				mu.Unlock()
			},
			OnTurnFinished: func() {
				select {
				case doneCh <- struct{}{}:
				default:
				}
			},
		})
		if err != nil {
			t.Fatalf("StartSession(%s) failed: %v", mode, err)
		}
		defer ses.Close()

		if err := ses.Send(ctx, "hi", nil); err != nil {
			t.Fatalf("Send(%s) failed: %v", mode, err)
		}

		select {
		case <-doneCh:
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for OnTurnFinished in mode=%s", mode)
		}

		mu.Lock()
		got := append([]emittedEvent(nil), events...)
		mu.Unlock()

		var sawPrimary, sawFailedStatus bool
		for _, ev := range got {
			if ev.eventType == expectFirst {
				sawPrimary = true
			}
			if ev.eventType == protocol.UnifiedEventTypeStatus {
				if m, ok := ev.payload.(map[string]any); ok && m["status"] == "failed" && m["turn"] == "failed" && m["reason"] == expectReason {
					sawFailedStatus = true
				}
			}
		}
		if !sawPrimary {
			t.Fatalf("mode=%s: expected %s event, got %+v", mode, expectFirst, got)
		}
		if !sawFailedStatus {
			t.Fatalf("mode=%s: expected terminal status=failed (reason=%s), got %+v", mode, expectReason, got)
		}
	}

	runCase("503", protocol.UnifiedEventTypeError, "prompt_error")
	runCase("429", protocol.UnifiedEventTypeRateLimit, "rate_limit")
}
