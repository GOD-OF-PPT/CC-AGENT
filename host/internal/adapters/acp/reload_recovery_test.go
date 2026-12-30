package acp

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"cc-agent/host/internal/adapters"
	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/rpc"
)

func writeMockRecoveryScript(t *testing.T, dir string) string {
	t.Helper()
	scriptPath := filepath.Join(dir, "mock-acp-recovery.mjs")
	script := `
import fs from 'node:fs';
import readline from 'node:readline';

const mode = process.env.MOCK_RECOVERY_MODE || 'stall_first';
const statePath = process.env.MOCK_RECOVERY_STATE;
const logPath = process.env.MOCK_RECOVERY_LOG;
let instance = 1;
try {
  const prev = Number(fs.readFileSync(statePath, 'utf8').trim() || '0');
  instance = prev + 1;
} catch {}
fs.writeFileSync(statePath, String(instance));
const sessionId = 'acp_ses_recovery';
const log = (entry) => {
  if (logPath) fs.appendFileSync(logPath, JSON.stringify(entry) + '\n');
};
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.method) log({ instance, method: msg.method, id: msg.id, params: msg.params });
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId } }) + '\n');
    if (mode === 'exit_after_new') {
      setTimeout(() => process.exit(0), 10);
    }
  } else if (msg.method === 'session/load' || msg.method === 'session/resume') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
  } else if (msg.method === 'session/prompt') {
    if (mode === 'stall_first' && instance === 1) {
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'recovered-' + instance },
        },
      },
    }) + '\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\n');
  }
});
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	return scriptPath
}

type mockRecoveryLogEntry struct {
	Instance int            `json:"instance"`
	Method   string         `json:"method"`
	Params   map[string]any `json:"params"`
}

func readMockRecoveryLog(t *testing.T, logPath string) []mockRecoveryLogEntry {
	t.Helper()
	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	var out []mockRecoveryLogEntry
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var entry mockRecoveryLogEntry
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			t.Fatalf("invalid log line %q: %v", line, err)
		}
		out = append(out, entry)
	}
	return out
}

func TestACPWatchdogTimeoutMarksReloadAndNextSendRecoversSessionInPlace(t *testing.T) {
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
	acpPromptIdleTimeout = 150 * time.Millisecond
	acpPromptMaxWallTimeout = 5 * time.Second
	acpPromptWatchdogTick = 20 * time.Millisecond

	dir := t.TempDir()
	scriptPath := writeMockRecoveryScript(t, dir)
	statePath := filepath.Join(dir, "instance.txt")
	logPath := filepath.Join(dir, "rpc.log")

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	var mu sync.Mutex
	var statuses []map[string]any
	turnDoneCh := make(chan struct{}, 4)

	ses, err := StartSession(ctx, Config{
		Harness:     protocol.HarnessKindAntigravity,
		Binary:      nodeBin,
		Args:        []string{scriptPath},
		InitTimeout: 5 * time.Second,
		Env: rpc.EnvOverrides{Set: map[string]string{
			"MOCK_RECOVERY_MODE":  "stall_first",
			"MOCK_RECOVERY_STATE": statePath,
			"MOCK_RECOVERY_LOG":   logPath,
		}},
	}, adapters.StartParams{
		SessionID:    "ses_recovery_watchdog",
		TaskID:       "t_recovery_watchdog",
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
			case turnDoneCh <- struct{}{}:
			default:
			}
		},
	})
	if err != nil {
		t.Fatalf("StartSession failed: %v", err)
	}
	defer ses.Close()

	if err := ses.Send(ctx, "stall this turn", nil); err != nil {
		t.Fatalf("first Send failed: %v", err)
	}
	select {
	case <-turnDoneCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for stalled turn to finish")
	}

	ses.mu.Lock()
	reloadFlag := ses.reloadOnNextTurn
	ses.mu.Unlock()
	if !reloadFlag {
		t.Fatal("expected watchdog timeout to set reloadOnNextTurn=true")
	}

	// Next turn on the same session must auto-reload the ACP process via session/load
	// instead of failing with "acp process already exited".
	if err := ses.Send(ctx, "recover and continue", nil); err != nil {
		t.Fatalf("second Send after watchdog timeout failed: %v", err)
	}
	select {
	case <-turnDoneCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for recovered turn to finish")
	}

	mu.Lock()
	got := append([]map[string]any(nil), statuses...)
	mu.Unlock()

	sawIdleTimeout := false
	sawCompleted := false
	for _, m := range got {
		if m["status"] == "failed" && m["reason"] == "idle_timeout" {
			sawIdleTimeout = true
		}
		if m["status"] == "idle" && m["turn"] == "completed" {
			sawCompleted = true
		}
	}
	if !sawIdleTimeout {
		t.Fatalf("expected idle_timeout failure status, got %+v", got)
	}
	if !sawCompleted {
		t.Fatalf("expected recovered turn to complete, got %+v", got)
	}

	entries := readMockRecoveryLog(t, logPath)
	sawInstance2Load := false
	sawInstance2Prompt := false
	for _, e := range entries {
		if e.Instance == 2 && e.Method == "session/load" {
			sawInstance2Load = true
		}
		if e.Instance == 2 && e.Method == "session/prompt" {
			sawInstance2Prompt = true
			if sid, _ := e.Params["sessionId"].(string); sid != "acp_ses_recovery" {
				t.Fatalf("recovered prompt used sessionId=%q, want acp_ses_recovery", sid)
			}
		}
	}
	if !sawInstance2Load || !sawInstance2Prompt {
		t.Fatalf("expected reloaded process to call session/load and session/prompt, log=%+v", entries)
	}
}

func TestACPSendAutoReloadsWhenProcessAlreadyExited(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed")
	}

	dir := t.TempDir()
	scriptPath := writeMockRecoveryScript(t, dir)
	statePath := filepath.Join(dir, "instance.txt")
	logPath := filepath.Join(dir, "rpc.log")

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	var mu sync.Mutex
	var statuses []map[string]any
	turnDoneCh := make(chan struct{}, 2)

	ses, err := StartSession(ctx, Config{
		Harness:     protocol.HarnessKindAntigravity,
		Binary:      nodeBin,
		Args:        []string{scriptPath},
		InitTimeout: 5 * time.Second,
		Env: rpc.EnvOverrides{Set: map[string]string{
			"MOCK_RECOVERY_MODE":  "exit_after_new",
			"MOCK_RECOVERY_STATE": statePath,
			"MOCK_RECOVERY_LOG":   logPath,
		}},
	}, adapters.StartParams{
		SessionID:    "ses_recovery_preexited",
		TaskID:       "t_recovery_preexited",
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
			case turnDoneCh <- struct{}{}:
			default:
			}
		},
	})
	if err != nil {
		t.Fatalf("StartSession failed: %v", err)
	}
	defer ses.Close()

	select {
	case <-ses.proc.Done():
	case <-time.After(3 * time.Second):
		t.Fatal("expected mock ACP process to exit after session/new")
	}

	if err := ses.Send(ctx, "continue after crash", nil); err != nil {
		t.Fatalf("Send after pre-exited process failed: %v", err)
	}
	select {
	case <-turnDoneCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for auto-recovered turn")
	}

	mu.Lock()
	got := append([]map[string]any(nil), statuses...)
	mu.Unlock()
	sawCompleted := false
	for _, m := range got {
		if m["status"] == "idle" && m["turn"] == "completed" {
			sawCompleted = true
		}
	}
	if !sawCompleted {
		t.Fatalf("expected auto-recovered turn to complete, got %+v", got)
	}

	entries := readMockRecoveryLog(t, logPath)
	sawReloadPrompt := false
	for _, e := range entries {
		if e.Instance == 2 && e.Method == "session/prompt" {
			sawReloadPrompt = true
		}
	}
	if !sawReloadPrompt {
		t.Fatalf("expected second process to receive prompt after auto-reload, log=%+v", entries)
	}
}
