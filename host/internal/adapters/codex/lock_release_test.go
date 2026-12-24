package codex_test

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"cc-agent/host/internal/adapters"
	"cc-agent/host/internal/adapters/codex"
	"cc-agent/host/internal/power"
	"cc-agent/host/internal/protocol"
)

type fakePlatformInhibitor struct {
	mu       sync.Mutex
	acquires int
	releases int
}

func (f *fakePlatformInhibitor) AcquirePlatform() error {
	f.mu.Lock()
	f.acquires++
	f.mu.Unlock()
	return nil
}

func (f *fakePlatformInhibitor) ReleasePlatform() error {
	f.mu.Lock()
	f.releases++
	f.mu.Unlock()
	return nil
}

func writeMockCodexLockScript(t *testing.T, logPath string, threadID string, delayCompleteMs int, askApproval bool) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("shell mock script runs on unix")
	}
	scriptPath := filepath.Join(t.TempDir(), "mock-codex.sh")
	approvalBlock := ""
	if askApproval {
		approvalBlock = `
      printf '{"jsonrpc":"2.0","id":"req-1","method":"execCommandApproval","params":{"command":"echo hi"}}\n'
`
	}
	// Node.js script for deterministic JSON-RPC line handling
	js := fmt.Sprintf(`#!/usr/bin/env node
const fs = require('fs');
const readline = require('readline');
const logPath = %q;
const threadId = %q;
const delayMs = %d;
const askApproval = %v;
let pendingComplete = null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method) {
    fs.appendFileSync(logPath, msg.method + ':' + JSON.stringify(msg.params || {}) + '\n');
  }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { codexHome: '/tmp' } }) + '\n');
  } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: threadId } } }) + '\n');
  } else if (msg.method === 'turn/start') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: 'turn-1' } } }) + '\n');
    if (askApproval) {
      process.stdout.write(JSON.stringify({ id: 'req-1', method: 'execCommandApproval', params: { command: 'echo hi' } }) + '\n');
    } else if (delayMs >= 0) {
      pendingComplete = setTimeout(() => {
        process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId, turnId: 'turn-1' } }) + '\n');
      }, delayMs);
    }
  } else if (msg.id === 'req-1' && msg.result) {
    process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId, turnId: 'turn-1' } }) + '\n');
  } else if (msg.method === 'turn/interrupt') {
    if (pendingComplete) clearTimeout(pendingComplete);
    process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n');
  } else if (msg.method === 'thread/unsubscribe') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { status: 'unsubscribed' } }) + '\n');
  }
});
rl.on('close', () => process.exit(0));
`, logPath, threadID, delayCompleteMs, askApproval)
	_ = approvalBlock
	if err := os.WriteFile(scriptPath, []byte(js), 0o755); err != nil {
		t.Fatalf("write mock script: %v", err)
	}
	return scriptPath
}

func TestCodexIdleAutoReleaseUnsubscribesAndReleasesInhibitor(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "rpc.log")
	mockBin := writeMockCodexLockScript(t, logPath, "thr-idle-1", 30, false)
	t.Setenv("CC_BIN_CODEX", mockBin)

	plat := &fakePlatformInhibitor{}
	inh := power.NewInhibitorWithPlatform(10*time.Millisecond, plat)

	var evMu sync.Mutex
	var releasedEvents []map[string]any
	mgr := adapters.NewManager(inh, func(sessionID, taskID string, evType protocol.UnifiedEventType, payload any) {
		if evType == protocol.UnifiedEventTypeStatus {
			if m, ok := payload.(map[string]any); ok && m["status"] == "released" {
				evMu.Lock()
				releasedEvents = append(releasedEvents, m)
				evMu.Unlock()
			}
		}
	}, nil)
	mgr.SetCodexIdleReleaseDelay(160 * time.Millisecond)
	mgr.Register(codex.New())
	defer mgr.CloseAll()

	if _, err := mgr.StartSession(protocol.SessionStartCommand{
		SessionID:       "ses-idle-1",
		TaskID:          "t-idle-1",
		Harness:         protocol.HarnessKindCodex,
		WorktreePath:    t.TempDir(),
		PermissionLevel: protocol.PermissionLevelFullAuto,
		InitialPrompt:   "hello",
	}); err != nil {
		t.Fatalf("StartSession: %v", err)
	}

	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		evMu.Lock()
		nReleased := len(releasedEvents)
		evMu.Unlock()
		if mgr.ActiveCount() == 0 && !inh.Active() && nReleased > 0 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if mgr.ActiveCount() != 0 {
		t.Fatalf("expected ActiveCount=0 after idle auto-release, got %d", mgr.ActiveCount())
	}
	if inh.Active() {
		t.Fatalf("expected power inhibitor released after idle auto-release")
	}

	rawLog, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("read rpc log: %v", err)
	}
	if !strings.Contains(string(rawLog), `thread/unsubscribe:{"threadId":"thr-idle-1"}`) {
		t.Fatalf("expected thread/unsubscribe call before teardown, log:\n%s", string(rawLog))
	}

	evMu.Lock()
	defer evMu.Unlock()
	if len(releasedEvents) != 1 || releasedEvents[0]["reason"] != "idle_timeout" || releasedEvents[0]["externalThreadId"] != "thr-idle-1" {
		t.Fatalf("expected released idle_timeout event, got: %+v", releasedEvents)
	}
}

func TestCodexIdleReleaseBlockedByPendingApprovalAndSupportsManualClose(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "rpc-approval.log")
	mockBin := writeMockCodexLockScript(t, logPath, "thr-appr-1", -1, true)
	t.Setenv("CC_BIN_CODEX", mockBin)

	inh := power.NewInhibitorWithPlatform(10*time.Millisecond, &fakePlatformInhibitor{})
	approvalCh := make(chan string, 1)
	mgr := adapters.NewManager(inh, func(sessionID, taskID string, evType protocol.UnifiedEventType, payload any) {
		if evType == protocol.UnifiedEventTypeApprovalRequest {
			if m, ok := payload.(map[string]any); ok {
				if id, _ := m["rpcRequestId"].(string); id != "" {
					select {
					case approvalCh <- id:
					default:
					}
				}
			}
		}
	}, nil)
	mgr.SetCodexIdleReleaseDelay(120 * time.Millisecond)
	mgr.Register(codex.New())
	defer mgr.CloseAll()

	if _, err := mgr.StartSession(protocol.SessionStartCommand{
		SessionID:       "ses-appr-1",
		TaskID:          "t-appr-1",
		Harness:         protocol.HarnessKindCodex,
		WorktreePath:    t.TempDir(),
		PermissionLevel: protocol.PermissionLevelApproveWrites,
		InitialPrompt:   "run cmd",
	}); err != nil {
		t.Fatalf("StartSession: %v", err)
	}

	select {
	case reqID := <-approvalCh:
		// Wait longer than idle timeout — session MUST NOT release while approval is pending & turn active
		time.Sleep(260 * time.Millisecond)
		if mgr.ActiveCount() != 1 {
			t.Fatalf("session was wrongly closed while approval pending")
		}
		// Manual user_requested release while in turn must be refused
		if _, err := mgr.CloseSessionByCommand(protocol.SessionCloseCommand{
			SessionID: "ses-appr-1",
			Reason:    "user_requested",
		}); err == nil {
			t.Fatalf("expected user_requested close to fail while turn is active")
		}
		// Resolve approval -> turn completes -> now idle or explicit close works
		if err := mgr.ResolveApproval(protocol.ApprovalDecisionCommand{
			SessionID:    "ses-appr-1",
			RpcRequestId: reqID,
			Decision:     protocol.ApprovalDecisionKindAllowOnce,
		}); err != nil {
			t.Fatalf("ResolveApproval: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for approval request")
	}

	// Now session should complete and auto-release cleanly
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) && mgr.ActiveCount() > 0 {
		time.Sleep(25 * time.Millisecond)
	}
	if mgr.ActiveCount() != 0 {
		t.Fatalf("expected session auto-released after approval + turn completion")
	}
}

func TestCloseSessionByCommandIdleOnlyAndSingleRelease(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "rpc-manual.log")
	mockBin := writeMockCodexLockScript(t, logPath, "thr-manual-1", 10, false)
	t.Setenv("CC_BIN_CODEX", mockBin)

	inh := power.NewInhibitorWithPlatform(10*time.Millisecond, &fakePlatformInhibitor{})
	mgr := adapters.NewManager(inh, nil, nil)
	mgr.SetCodexIdleReleaseDelay(0) // disable auto-release to test explicit command
	mgr.Register(codex.New())
	defer mgr.CloseAll()

	if _, err := mgr.StartSession(protocol.SessionStartCommand{
		SessionID:       "ses-m1",
		TaskID:          "t-m1",
		Harness:         protocol.HarnessKindCodex,
		WorktreePath:    t.TempDir(),
		PermissionLevel: protocol.PermissionLevelFullAuto,
	}); err != nil {
		t.Fatalf("StartSession: %v", err)
	}

	res, err := mgr.CloseSessionByCommand(protocol.SessionCloseCommand{
		IdleOnly: true,
		Harness:  protocol.HarnessKindCodex,
	})
	if err != nil {
		t.Fatalf("CloseSessionByCommand idleOnly: %v", err)
	}
	if res["releasedCount"] != 1 || mgr.ActiveCount() != 0 {
		t.Fatalf("expected 1 idle session released, got res=%+v active=%d", res, mgr.ActiveCount())
	}

	rawLog, _ := os.ReadFile(logPath)
	if !strings.Contains(string(rawLog), `thread/unsubscribe:{"threadId":"thr-manual-1"}`) {
		t.Fatalf("expected thread/unsubscribe in manual close, log:\n%s", string(rawLog))
	}
}

func TestCodexMidTurnCrashSettlesTurnAndReleasesInhibitor(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell mock script runs on unix")
	}
	scriptPath := filepath.Join(t.TempDir(), "mock-codex-crash.sh")
	js := `#!/usr/bin/env node
const readline = require('readline');
readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ id: msg.id, result: { codexHome: '/tmp' } }) + '\n');
  else if (msg.method === 'thread/start') process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: 'thr-crash-1' } } }) + '\n');
  else if (msg.method === 'turn/start') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: 'turn-crash-1' } } }) + '\n');
    process.stderr.write('panic: socket crash at http://10.0.0.42:8080/internal\n');
    setTimeout(() => process.exit(1), 35);
  }
});`
	if err := os.WriteFile(scriptPath, []byte(js), 0o755); err != nil {
		t.Fatalf("write mock script: %v", err)
	}
	t.Setenv("CC_BIN_CODEX", scriptPath)

	inh := power.NewInhibitorWithPlatform(10*time.Millisecond, &fakePlatformInhibitor{})
	var evMu sync.Mutex
	var failedStatus map[string]any
	var errorMsg string
	mgr := adapters.NewManager(inh, func(_, _ string, evType protocol.UnifiedEventType, payload any) {
		evMu.Lock()
		defer evMu.Unlock()
		if evType == protocol.UnifiedEventTypeError {
			if m, ok := payload.(map[string]any); ok {
				errorMsg, _ = m["message"].(string)
			}
		} else if evType == protocol.UnifiedEventTypeStatus {
			if m, ok := payload.(map[string]any); ok && m["status"] == "failed" && m["turn"] == "failed" {
				failedStatus = m
			}
		}
	}, nil)
	mgr.SetCodexIdleReleaseDelay(120 * time.Millisecond)
	mgr.Register(codex.New())
	defer mgr.CloseAll()

	if _, err := mgr.StartSession(protocol.SessionStartCommand{
		SessionID: "ses-crash-1", TaskID: "t-crash-1", Harness: protocol.HarnessKindCodex,
		WorktreePath: t.TempDir(), PermissionLevel: protocol.PermissionLevelFullAuto, InitialPrompt: "crash",
	}); err != nil {
		t.Fatalf("StartSession: %v", err)
	}
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		evMu.Lock()
		got := failedStatus != nil
		evMu.Unlock()
		if got && !inh.Active() && mgr.ActiveCount() == 0 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if inh.Active() || mgr.ActiveCount() != 0 {
		t.Fatalf("expected inhibitor released & active=0, inh=%v active=%d", inh.Active(), mgr.ActiveCount())
	}
	evMu.Lock()
	defer evMu.Unlock()
	if failedStatus == nil || failedStatus["reason"] != "process_exited" {
		t.Fatalf("expected status=failed reason=process_exited, got %+v", failedStatus)
	}
	if !strings.Contains(errorMsg, "[REDACTED]") || strings.Contains(errorMsg, "10.0.0.42") {
		t.Fatalf("expected redacted crash stderr, got %q", errorMsg)
	}
}

func TestCodexStartSessionInitialPromptFailureClosesSubprocess(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell mock script runs on unix")
	}
	logPath := filepath.Join(t.TempDir(), "rpc-initfail.log")
	scriptPath := filepath.Join(t.TempDir(), "mock-codex-initfail.sh")
	js := fmt.Sprintf(`#!/usr/bin/env node
const fs = require('fs'), readline = require('readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method) fs.appendFileSync(%q, msg.method + '\n');
  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ id: msg.id, result: { codexHome: '/tmp' } }) + '\n');
  else if (msg.method === 'thread/start') process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: 'thr-initfail-1' } } }) + '\n');
  else if (msg.method === 'turn/start') process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'turn rejected' } }) + '\n');
  else if (msg.method === 'thread/unsubscribe') process.stdout.write(JSON.stringify({ id: msg.id, result: { status: 'unsubscribed' } }) + '\n');
});
rl.on('close', () => process.exit(0));`, logPath)
	if err := os.WriteFile(scriptPath, []byte(js), 0o755); err != nil {
		t.Fatalf("write mock script: %v", err)
	}
	t.Setenv("CC_BIN_CODEX", scriptPath)
	mgr := adapters.NewManager(nil, nil, nil)
	mgr.Register(codex.New())
	defer mgr.CloseAll()

	if _, err := mgr.StartSession(protocol.SessionStartCommand{
		SessionID: "ses-initfail-1", TaskID: "t-initfail-1", Harness: protocol.HarnessKindCodex,
		WorktreePath: t.TempDir(), PermissionLevel: protocol.PermissionLevelFullAuto, InitialPrompt: "fail",
	}); err == nil {
		t.Fatal("expected StartSession to fail when initial turn/start fails")
	}
	rawLog, _ := os.ReadFile(logPath)
	if !strings.Contains(string(rawLog), "thread/unsubscribe") {
		t.Fatalf("expected failed StartSession to unsubscribe & close thread, log:\n%s", string(rawLog))
	}
}
