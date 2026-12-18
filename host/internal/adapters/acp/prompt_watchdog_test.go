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

func TestACPPromptWatchdogResetsOnActivityAndKillsStalledProcess(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed")
	}

	origIdle := acpPromptIdleTimeout
	origWall := acpPromptMaxWallTimeout
	origTick := acpPromptWatchdogTick
	t.Cleanup(func() {
		acpPromptIdleTimeout = origIdle
		acpPromptMaxWallTimeout = origWall
		acpPromptWatchdogTick = origTick
	})
	acpPromptIdleTimeout = 300 * time.Millisecond
	acpPromptMaxWallTimeout = 5 * time.Second
	acpPromptWatchdogTick = 30 * time.Millisecond

	dir := t.TempDir()
	scriptPath := filepath.Join(dir, "mock-acp-watchdog.mjs")
	script := `
import readline from 'node:readline';

const mode = process.env.MOCK_WATCHDOG_MODE || 'stream';
const rl = readline.createInterface({ input: process.stdin });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_ses_wd' } }) + '\n');
  } else if (msg.method === 'session/prompt') {
    if (mode === 'stream') {
      let count = 0;
      const timer = setInterval(() => {
        count++;
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'acp_ses_wd',
            update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'step ' + count } }
          }
        }) + '\n');
        if (count >= 6) {
          clearInterval(timer);
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\n');
        }
      }, 90);
    }
    // mode === 'stall': intentionally do not respond or emit updates
  }
});
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Run("active streaming exceeds idle timeout without failing", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		var mu sync.Mutex
		var statuses []map[string]any
		doneCh := make(chan struct{}, 1)

		ses, err := StartSession(ctx, Config{
			Harness:     protocol.HarnessKindAntigravity,
			Binary:      nodeBin,
			Args:        []string{scriptPath},
			InitTimeout: 5 * time.Second,
			Env:         rpc.EnvOverrides{Set: map[string]string{"MOCK_WATCHDOG_MODE": "stream"}},
		}, adapters.StartParams{
			SessionID:    "ses_wd_stream",
			TaskID:       "t_wd_stream",
			WorktreePath: dir,
		}, adapters.SessionCallbacks{
			Emit: func(_ string, _ string, evType protocol.UnifiedEventType, payload any) {
				if evType == protocol.UnifiedEventTypeStatus {
					if m, ok := payload.(map[string]any); ok {
						mu.Lock()
						statuses = append(statuses, m)
						mu.Unlock()
					}
				}
			},
			OnTurnFinished: func() {
				select {
				case doneCh <- struct{}{}:
				default:
				}
			},
		})
		if err != nil {
			t.Fatalf("StartSession(stream) failed: %v", err)
		}
		defer ses.Close()

		if err := ses.Send(ctx, "keep streaming", nil); err != nil {
			t.Fatalf("Send(stream) failed: %v", err)
		}

		select {
		case <-doneCh:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for streaming turn to finish")
		}

		mu.Lock()
		got := append([]map[string]any(nil), statuses...)
		mu.Unlock()

		completed := false
		for _, m := range got {
			if m["status"] == "failed" {
				t.Fatalf("expected active streaming turn NOT to fail, got status=%+v", got)
			}
			if m["status"] == "idle" && m["turn"] == "completed" {
				completed = true
			}
		}
		if !completed {
			t.Fatalf("expected turn completed idle status, got %+v", got)
		}
	})

	t.Run("stalled turn triggers idle_timeout and terminates subprocess", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		var mu sync.Mutex
		var statuses []map[string]any
		doneCh := make(chan struct{}, 1)

		ses, err := StartSession(ctx, Config{
			Harness:     protocol.HarnessKindAntigravity,
			Binary:      nodeBin,
			Args:        []string{scriptPath},
			InitTimeout: 5 * time.Second,
			Env:         rpc.EnvOverrides{Set: map[string]string{"MOCK_WATCHDOG_MODE": "stall"}},
		}, adapters.StartParams{
			SessionID:    "ses_wd_stall",
			TaskID:       "t_wd_stall",
			WorktreePath: dir,
		}, adapters.SessionCallbacks{
			Emit: func(_ string, _ string, evType protocol.UnifiedEventType, payload any) {
				if evType == protocol.UnifiedEventTypeStatus {
					if m, ok := payload.(map[string]any); ok {
						mu.Lock()
						statuses = append(statuses, m)
						mu.Unlock()
					}
				}
			},
			OnTurnFinished: func() {
				select {
				case doneCh <- struct{}{}:
				default:
				}
			},
		})
		if err != nil {
			t.Fatalf("StartSession(stall) failed: %v", err)
		}
		defer ses.Close()

		if err := ses.Send(ctx, "stall now", nil); err != nil {
			t.Fatalf("Send(stall) failed: %v", err)
		}

		select {
		case <-doneCh:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for stalled turn to trigger idle timeout")
		}

		// Verify subprocess was actively terminated (no ghost writer left behind).
		select {
		case <-ses.proc.Done():
		case <-time.After(2 * time.Second):
			t.Fatal("expected stalled ACP subprocess to be closed/terminated on idle timeout")
		}

		mu.Lock()
		got := append([]map[string]any(nil), statuses...)
		mu.Unlock()

		sawIdleTimeout := false
		for _, m := range got {
			if m["status"] == "failed" && m["reason"] == "idle_timeout" {
				sawIdleTimeout = true
			}
		}
		if !sawIdleTimeout {
			t.Fatalf("expected status=failed with reason=idle_timeout, got %+v", got)
		}
	})
}
