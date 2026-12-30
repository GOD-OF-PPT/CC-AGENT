package codex

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"cc-agent/host/internal/adapters"
	"cc-agent/host/internal/policy"
	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/rpc"
)

func TestResolveGitCommonDirAndBuildCodexTurnSandboxPolicy(t *testing.T) {
	root := t.TempDir()
	mainGit := filepath.Join(root, "main-repo", ".git")
	wtGitDir := filepath.Join(mainGit, "worktrees", "tsk_1")
	if err := os.MkdirAll(filepath.Join(mainGit, "objects"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(wtGitDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(mainGit, "HEAD"), []byte("ref: refs/heads/main\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wtGitDir, "commondir"), []byte("../..\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	wtDir := filepath.Join(root, "worktrees", "tsk_1")
	if err := os.MkdirAll(wtDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wtDir, ".git"), []byte("gitdir: "+wtGitDir+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	gotCommon := resolveGitCommonDir(wtDir)
	absMainGit, _ := filepath.Abs(mainGit)
	if gotCommon != absMainGit {
		t.Fatalf("resolveGitCommonDir(%q) = %q, want %q", wtDir, gotCommon, absMainGit)
	}

	// auto_in_worktree includes both worktreePath and shared main-repo .git dir in writableRoots
	autoPol := buildCodexTurnSandboxPolicy(protocol.PermissionLevelAutoInWorktree, wtDir)
	if autoPol["type"] != "workspaceWrite" {
		t.Fatalf("expected workspaceWrite for auto_in_worktree, got %#v", autoPol)
	}
	roots, ok := autoPol["writableRoots"].([]string)
	if !ok || len(roots) < 2 {
		t.Fatalf("expected >=2 writableRoots (worktree + shared .git), got %#v", autoPol["writableRoots"])
	}
	absWt, _ := filepath.Abs(wtDir)
	if roots[0] != absWt || roots[1] != absMainGit {
		t.Fatalf("unexpected writableRoots order: %#v (want [%q, %q])", roots, absWt, absMainGit)
	}

	// full_auto maps to dangerFullAccess
	fullPol := buildCodexTurnSandboxPolicy(protocol.PermissionLevelFullAuto, wtDir)
	if fullPol["type"] != "dangerFullAccess" {
		t.Fatalf("expected dangerFullAccess for full_auto, got %#v", fullPol)
	}

	// read_only maps to readOnly without networkAccess
	roPol := buildCodexTurnSandboxPolicy(protocol.PermissionLevelReadOnly, wtDir)
	if roPol["type"] != "readOnly" || roPol["networkAccess"] != false {
		t.Fatalf("expected readOnly(networkAccess=false) for read_only, got %#v", roPol)
	}
}

func TestCodexHandleApprovalRPCItemPermissionsGrantRootAndPowerGuard(t *testing.T) {
	wtDir := t.TempDir()
	evalPolicy := func(level protocol.PermissionLevel, wt string, safe []string, toolName, cmd, filePath string) adapters.PolicyDecision {
		d := policy.Evaluate(level, wt, safe, toolName, cmd, filePath)
		return adapters.PolicyDecision{Action: d.Action, Category: d.Category, Reason: d.Reason}
	}

	// 1. full_auto auto-grants item/permissions/requestApproval with session scope
	sesFull := &codexSession{
		ctx:       context.Background(),
		permLevel: protocol.PermissionLevelFullAuto,
		params:    adapters.StartParams{SessionID: "ses_1", TaskID: "tsk_1", WorktreePath: wtDir},
		cb:        adapters.SessionCallbacks{EvaluatePolicy: evalPolicy},
	}
	resp1, err := sesFull.handleApprovalRPC(rpc.RawMessage{
		ID:     json.RawMessage(`"req_p1"`),
		Method: "item/permissions/requestApproval",
		Params: json.RawMessage(`{
			"reason": "push branch to origin",
			"permissions": {
				"network": {"enabled": true},
				"fileSystem": {"write": ["` + filepath.ToSlash(wtDir) + `"]}
			}
		}`),
	})
	if err != nil {
		t.Fatalf("handleApprovalRPC(full_auto) failed: %v", err)
	}
	raw1, _ := json.Marshal(resp1)
	if !strings.Contains(string(raw1), `"scope":"session"`) || !strings.Contains(string(raw1), `"network":{"enabled":true}`) {
		t.Fatalf("expected session-scoped granted permissions in full_auto, got %s", string(raw1))
	}

	// 2. read_only denies item/permissions/requestApproval with empty permissions
	sesRO := &codexSession{
		ctx:       context.Background(),
		permLevel: protocol.PermissionLevelReadOnly,
		params:    adapters.StartParams{SessionID: "ses_2", TaskID: "tsk_2", WorktreePath: wtDir},
		cb:        adapters.SessionCallbacks{EvaluatePolicy: evalPolicy},
	}
	resp2, err := sesRO.handleApprovalRPC(rpc.RawMessage{
		ID:     json.RawMessage(`"req_p2"`),
		Method: "item/permissions/requestApproval",
		Params: json.RawMessage(`{
			"reason": "write outside sandbox",
			"permissions": {"fileSystem": {"write": ["/tmp/outside"]}}
		}`),
	})
	if err != nil {
		t.Fatalf("handleApprovalRPC(read_only) failed: %v", err)
	}
	raw2, _ := json.Marshal(resp2)
	if !strings.Contains(string(raw2), `"permissions":{}`) || !strings.Contains(string(raw2), `"scope":"turn"`) {
		t.Fatalf("expected empty permissions decline in read_only, got %s", string(raw2))
	}

	// 3. auto_in_worktree network escalation asks user via RequestApproval
	askedCount := 0
	sesAuto := &codexSession{
		ctx:       context.Background(),
		permLevel: protocol.PermissionLevelAutoInWorktree,
		params:    adapters.StartParams{SessionID: "ses_3", TaskID: "tsk_3", WorktreePath: wtDir},
		cb: adapters.SessionCallbacks{
			EvaluatePolicy: evalPolicy,
			RequestApproval: func(_ context.Context, req adapters.ApprovalRequest) (adapters.ApprovalResolution, error) {
				askedCount++
				return adapters.ApprovalResolution{Decision: protocol.ApprovalDecisionKindAllowOnce}, nil
			},
		},
	}
	resp3, err := sesAuto.handleApprovalRPC(rpc.RawMessage{
		ID:     json.RawMessage(`"req_p3"`),
		Method: "item/permissions/requestApproval",
		Params: json.RawMessage(`{
			"reason": "enable network",
			"permissions": {"network": {"enabled": true}}
		}`),
	})
	if err != nil {
		t.Fatalf("handleApprovalRPC(auto network ask) failed: %v", err)
	}
	raw3, _ := json.Marshal(resp3)
	if askedCount != 1 || !strings.Contains(string(raw3), `"scope":"session"`) {
		t.Fatalf("expected 1 approval prompt and granted session scope, got asked=%d resp=%s", askedCount, string(raw3))
	}

	// 4. grantRoot outside worktree in auto_in_worktree triggers out_of_worktree prompt
	var gotGrantPath string
	sesGrant := &codexSession{
		ctx:       context.Background(),
		permLevel: protocol.PermissionLevelAutoInWorktree,
		params:    adapters.StartParams{SessionID: "ses_4", TaskID: "tsk_4", WorktreePath: wtDir},
		cb: adapters.SessionCallbacks{
			EvaluatePolicy: evalPolicy,
			RequestApproval: func(_ context.Context, req adapters.ApprovalRequest) (adapters.ApprovalResolution, error) {
				gotGrantPath = req.FilePath
				return adapters.ApprovalResolution{Decision: protocol.ApprovalDecisionKindDeny}, nil
			},
		},
	}
	outsidePath := filepath.Join(t.TempDir(), "external-dir")
	resp4, err := sesGrant.handleApprovalRPC(rpc.RawMessage{
		ID:     json.RawMessage(`"req_fc_1"`),
		Method: "item/fileChange/requestApproval",
		Params: json.RawMessage(`{"grantRoot": "` + filepath.ToSlash(outsidePath) + `"}`),
	})
	if err != nil {
		t.Fatalf("handleApprovalRPC(grantRoot) failed: %v", err)
	}
	raw4, _ := json.Marshal(resp4)
	if gotGrantPath == "" || !strings.Contains(string(raw4), `"decision":"decline"`) {
		t.Fatalf("expected grantRoot outside worktree to ask and decline, got path=%q resp=%s", gotGrantPath, string(raw4))
	}

	// 5. Layer 0 power_guard blocks shutdown/reboot even in full_auto!
	var blockedCategory string
	sesGuard := &codexSession{
		ctx:       context.Background(),
		permLevel: protocol.PermissionLevelFullAuto,
		params:    adapters.StartParams{SessionID: "ses_5", TaskID: "tsk_5", WorktreePath: wtDir},
		cb: adapters.SessionCallbacks{
			EvaluatePolicy: evalPolicy,
			Emit: func(_, _ string, evType protocol.UnifiedEventType, payload any) {
				if evType == protocol.UnifiedEventTypeError {
					if m, ok := payload.(map[string]any); ok {
						blockedCategory, _ = m["category"].(string)
					}
				}
			},
		},
	}
	resp5, err := sesGuard.handleApprovalRPC(rpc.RawMessage{
		ID:     json.RawMessage(`"req_guard_1"`),
		Method: "item/commandExecution/requestApproval",
		Params: json.RawMessage(`{"command": "sudo shutdown -h now"}`),
	})
	if err != nil {
		t.Fatalf("handleApprovalRPC(power_guard) failed: %v", err)
	}
	raw5, _ := json.Marshal(resp5)
	if blockedCategory != "power_guard" || !strings.Contains(string(raw5), `"decision":"decline"`) {
		t.Fatalf("expected power_guard decline even in full_auto, got category=%q resp=%s", blockedCategory, string(raw5))
	}

	// 6. item/permissions/requestApproval preserves higher-risk sensitive_read category & askPath when mixed with out_of_worktree
	var gotPermCat, gotPermPath string
	sesPriority := &codexSession{
		ctx:       context.Background(),
		permLevel: protocol.PermissionLevelAutoInWorktree,
		params:    adapters.StartParams{SessionID: "ses_6", TaskID: "tsk_6", WorktreePath: wtDir},
		cb: adapters.SessionCallbacks{
			EvaluatePolicy: evalPolicy,
			RequestApproval: func(_ context.Context, req adapters.ApprovalRequest) (adapters.ApprovalResolution, error) {
				gotPermCat = req.Category
				gotPermPath = req.FilePath
				return adapters.ApprovalResolution{Decision: protocol.ApprovalDecisionKindDeny}, nil
			},
		},
	}
	envSecretPath := filepath.ToSlash(filepath.Join(wtDir, ".env.production"))
	outsideOtherPath := filepath.ToSlash(filepath.Join(t.TempDir(), "other-dir"))
	_, err = sesPriority.handleApprovalRPC(rpc.RawMessage{
		ID:     json.RawMessage(`"req_prio_1"`),
		Method: "item/permissions/requestApproval",
		Params: json.RawMessage(`{
			"reason": "read env and external dir",
			"permissions": {"fileSystem": {"read": ["` + envSecretPath + `", "` + outsideOtherPath + `"]}}
		}`),
	})
	if err != nil {
		t.Fatalf("handleApprovalRPC(category priority) failed: %v", err)
	}
	if gotPermCat != "sensitive_read" || gotPermPath != envSecretPath {
		t.Fatalf("expected sensitive_read + %q to beat out_of_worktree, got cat=%q path=%q", envSecretPath, gotPermCat, gotPermPath)
	}

	// 7. Unset default permission level ("") and approve_writes MUST prompt with network_install on network escalation (never silently auto-allow)
	for _, lvl := range []protocol.PermissionLevel{"", protocol.PermissionLevelApproveWrites} {
		var netCat string
		asked := 0
		sesNet := &codexSession{
			ctx:       context.Background(),
			permLevel: lvl,
			params:    adapters.StartParams{SessionID: "ses_net", TaskID: "tsk_net", WorktreePath: wtDir},
			cb: adapters.SessionCallbacks{
				EvaluatePolicy: evalPolicy,
				RequestApproval: func(_ context.Context, req adapters.ApprovalRequest) (adapters.ApprovalResolution, error) {
					asked++
					netCat = req.Category
					return adapters.ApprovalResolution{Decision: protocol.ApprovalDecisionKindDeny}, nil
				},
			},
		}
		respNet, err := sesNet.handleApprovalRPC(rpc.RawMessage{
			ID:     json.RawMessage(`"req_net_1"`),
			Method: "item/permissions/requestApproval",
			Params: json.RawMessage(`{"reason": "enable network", "permissions": {"network": {"enabled": true}}}`),
		})
		if err != nil {
			t.Fatalf("handleApprovalRPC(level=%q network) failed: %v", lvl, err)
		}
		rawNet, _ := json.Marshal(respNet)
		if asked != 1 || netCat != "network_install" || !strings.Contains(string(rawNet), `"permissions":{}`) {
			t.Fatalf("level=%q: expected 1 ask/network_install decline, got asked=%d cat=%q resp=%s", lvl, asked, netCat, string(rawNet))
		}
	}
}

func TestCodexMidSessionSetPermissionHotSwitchAndLegacyFallback(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed")
	}

	dir := t.TempDir()
	logPath := filepath.Join(dir, "codex-rpc.log")
	mockScript := filepath.Join(dir, "mock-codex.mjs")
	script := `
import fs from 'node:fs';
import readline from 'node:readline';

const logPath = process.env.MOCK_CODEX_LOG;
const rejectTurnPolicy = process.env.MOCK_REJECT_TURN_POLICY === '1';
const record = (entry) => {
  if (logPath) fs.appendFileSync(logPath, JSON.stringify(entry) + '\n');
};

let turnSeq = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  record({ method: msg.method, params: msg.params });

  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-mock' } }) + '\n');
  } else if (msg.method === 'thread/start') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_perm_1' } } }) + '\n');
  } else if (msg.method === 'turn/start') {
    if (rejectTurnPolicy && (msg.params?.sandboxPolicy || msg.params?.approvalPolicy)) {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32602, message: 'invalid params: unknown field sandboxPolicy' },
      }) + '\n');
      return;
    }
    turnSeq += 1;
    const tid = 'turn_' + turnSeq;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: tid } } }) + '\n');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId: 'thr_perm_1', turn: { id: tid, status: 'completed' } },
      }) + '\n');
    }, 15);
  } else if (msg.method === 'thread/unsubscribe') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
  }
});
`
	if err := os.WriteFile(mockScript, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	wrapper := filepath.Join(dir, "codex-wrapper.sh")
	wrapperBody := "#!/bin/sh\nexec \"" + nodeBin + "\" \"" + mockScript + "\" \"$@\"\n"
	if runtime.GOOS == "windows" {
		wrapper = filepath.Join(dir, "codex-wrapper.cmd")
		wrapperBody = "@echo off\r\n\"" + nodeBin + "\" \"" + mockScript + "\" %*\r\n"
	}
	if err := os.WriteFile(wrapper, []byte(wrapperBody), 0o755); err != nil {
		t.Fatal(err)
	}

	t.Setenv("CC_BIN_CODEX", wrapper)
	t.Setenv("MOCK_CODEX_LOG", logPath)

	t.Run("modern app-server receives mid-session approvalPolicy and sandboxPolicy on turn/start", func(t *testing.T) {
		_ = os.Remove(logPath)
		t.Setenv("MOCK_REJECT_TURN_POLICY", "0")
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		doneCh := make(chan struct{}, 4)

		ses, err := New().StartSession(ctx, adapters.StartParams{
			SessionID:       "ses_cdx_hot_1",
			TaskID:          "tsk_cdx_hot_1",
			WorktreePath:    dir,
			Model:           "gpt-6.2-codex",
			Effort:          "high",
			PermissionLevel: protocol.PermissionLevelAutoInWorktree,
			InitialPrompt:   "first turn",
		}, adapters.SessionCallbacks{
			OnTurnFinished: func() { doneCh <- struct{}{} },
		})
		if err != nil {
			t.Fatalf("StartSession failed: %v", err)
		}
		defer ses.Close()

		select {
		case <-doneCh:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for turn 1")
		}

		// Hot-switch to full_auto mid-session without restarting app-server!
		if err := ses.SetPermission(protocol.PermissionLevelFullAuto); err != nil {
			t.Fatalf("SetPermission failed: %v", err)
		}
		if err := ses.Send(ctx, "git push origin main", nil); err != nil {
			t.Fatalf("Send turn 2 failed: %v", err)
		}
		select {
		case <-doneCh:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for turn 2")
		}

		// Turn 3 MUST ALSO carry the mid-session permission override (sticky across all subsequent turns!)
		if err := ses.Send(ctx, "npm publish", nil); err != nil {
			t.Fatalf("Send turn 3 failed: %v", err)
		}
		select {
		case <-doneCh:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for turn 3")
		}

		rawLog, err := os.ReadFile(logPath)
		if err != nil {
			t.Fatal(err)
		}
		logStr := string(rawLog)
		if strings.Count(logStr, `"approvalPolicy":"never"`) < 2 || strings.Count(logStr, `"type":"dangerFullAccess"`) < 2 {
			t.Fatalf("expected both turn 2 and turn 3 turn/start to carry approvalPolicy=never & dangerFullAccess, got:\n%s", logStr)
		}
	})

	t.Run("legacy app-server rejecting sandboxPolicy on turn/start retries cleanly without turn failure", func(t *testing.T) {
		_ = os.Remove(logPath)
		t.Setenv("MOCK_REJECT_TURN_POLICY", "1")
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		doneCh := make(chan struct{}, 4)

		ses, err := New().StartSession(ctx, adapters.StartParams{
			SessionID:       "ses_cdx_legacy_1",
			TaskID:          "tsk_cdx_legacy_1",
			WorktreePath:    dir,
			Model:           "gpt-6.2-codex",
			Effort:          "high",
			PermissionLevel: protocol.PermissionLevelAutoInWorktree,
		}, adapters.SessionCallbacks{
			OnTurnFinished: func() { doneCh <- struct{}{} },
		})
		if err != nil {
			t.Fatalf("StartSession failed: %v", err)
		}
		defer ses.Close()

		if err := ses.SetPermission(protocol.PermissionLevelFullAuto); err != nil {
			t.Fatalf("SetPermission failed: %v", err)
		}
		if err := ses.Send(ctx, "fallback turn", nil); err != nil {
			t.Fatalf("expected fallback retry on legacy CLI to succeed, got: %v", err)
		}
		select {
		case <-doneCh:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for fallback turn")
		}
	})
}
