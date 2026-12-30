package acp

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"cc-agent/host/internal/adapters"
	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/rpc"
)

func TestSplitModelEffortSuffixAndMatchModelConfigOption(t *testing.T) {
	opts := []ConfigOption{
		{
			ID:           "model",
			Category:     "model",
			CurrentValue: "gemini-4-neon",
			Options: []ConfigOptionEntry{
				{Value: "gemini-4-neon", Name: "Gemini 4 Neon"},
				{Value: "gemini-4-carbon", Name: "Gemini 4 Carbon"},
				{Value: "claude-opus-5-5", Name: "Claude Opus 5.5"},
				{Value: "claude-sonnet-5-5", Name: "Claude Sonnet 5.5"},
			},
		},
		{
			ID:           "thought_level",
			Category:     "thought_level",
			CurrentValue: "high",
			Options: []ConfigOptionEntry{
				{Value: "low"},
				{Value: "medium"},
				{Value: "high"},
				{Value: "xhigh"},
			},
		},
		{
			ID:           "mode",
			Category:     "mode",
			CurrentValue: "default",
			Options: []ConfigOptionEntry{
				{Value: "default"},
				{Value: "accept-edits"},
				{Value: "auto"},
				{Value: "plan"},
			},
		},
	}

	// Exact match
	if cfgID, val, _, ok := MatchModelConfigOption(opts, "claude-opus-5-5"); !ok || cfgID != "model" || val != "claude-opus-5-5" {
		t.Fatalf("exact match failed: cfgID=%q val=%q ok=%v", cfgID, val, ok)
	}

	// Effort-suffixed legacy Antigravity model ID matches unsuffixed configOption!
	if cfgID, val, _, ok := MatchModelConfigOption(opts, "claude-opus-5-5-high"); !ok || cfgID != "model" || val != "claude-opus-5-5" {
		t.Fatalf("suffixed match failed: cfgID=%q val=%q ok=%v", cfgID, val, ok)
	}
	if cfgID, val, _, ok := MatchModelConfigOption(opts, "gemini-4-carbon-medium"); !ok || cfgID != "model" || val != "gemini-4-carbon" {
		t.Fatalf("suffixed carbon match failed: cfgID=%q val=%q ok=%v", cfgID, val, ok)
	}

	// Mode mapping for permissions and plan collaboration mode
	if cfgID, val, _, ok := MatchModeConfigOption(opts, protocol.PermissionLevelAutoInWorktree, ""); !ok || cfgID != "mode" || val != "auto" {
		t.Fatalf("auto_in_worktree mode match failed: cfgID=%q val=%q ok=%v", cfgID, val, ok)
	}
	if cfgID, val, _, ok := MatchModeConfigOption(opts, protocol.PermissionLevelFullAuto, "plan"); !ok || cfgID != "mode" || val != "plan" {
		t.Fatalf("plan collaboration mode match failed: cfgID=%q val=%q ok=%v", cfgID, val, ok)
	}
	if cfgID, val, _, ok := MatchModeConfigOption(opts, protocol.PermissionLevelReadOnly, "plan"); !ok || cfgID != "mode" || val != "plan" {
		t.Fatalf("read_only+plan mode match failed: cfgID=%q val=%q ok=%v", cfgID, val, ok)
	}
	if cfgID, val, _, ok := MatchModeConfigOption(opts, protocol.PermissionLevelReadOnly, ""); !ok || cfgID != "mode" || val != "default" {
		t.Fatalf("read_only (default collaboration) must not enter plan mode: cfgID=%q val=%q ok=%v", cfgID, val, ok)
	}
	if cfgID, val, _, ok := MatchModeConfigOption(opts, protocol.PermissionLevelReadOnly, "default"); !ok || cfgID != "mode" || val != "default" {
		t.Fatalf("read_only+default collaboration must map to default: cfgID=%q val=%q ok=%v", cfgID, val, ok)
	}
	optsWithReadOnly := []ConfigOption{
		{
			ID:           "mode",
			Category:     "mode",
			CurrentValue: "default",
			Options: []ConfigOptionEntry{
				{Value: "default"},
				{Value: "read-only"},
				{Value: "plan"},
			},
		},
	}
	if cfgID, val, _, ok := MatchModeConfigOption(optsWithReadOnly, protocol.PermissionLevelReadOnly, ""); !ok || cfgID != "mode" || val != "read-only" {
		t.Fatalf("read_only should prefer read-only when advertised: cfgID=%q val=%q ok=%v", cfgID, val, ok)
	}
	if cfgID, val, _, ok := MatchModeConfigOption(opts, protocol.PermissionLevelApproveWrites, ""); !ok || cfgID != "mode" || val != "default" {
		t.Fatalf("approve_writes mode match failed: cfgID=%q val=%q ok=%v", cfgID, val, ok)
	}
}

func TestStartSessionAppliesAGYConfigOptionsForSuffixedModelEffortAndMode(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed")
	}

	dir := t.TempDir()
	logPath := filepath.Join(dir, "agy-rpc.log")
	scriptPath := filepath.Join(dir, "mock-agy-acp.mjs")
	script := `
import fs from 'node:fs';
import readline from 'node:readline';

const logPath = process.env.MOCK_ACP_LOG;
const state = {
  model: 'gemini-4-neon',
  thought_level: 'high',
  mode: 'default',
};

function currentConfigOptions() {
  const thoughtOpts = state.model === 'claude-opus-5-5'
    ? [{ value: 'low' }, { value: 'medium' }, { value: 'high' }]
    : [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }];
  return [
    {
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue: state.model,
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      ],
    },
    {
      id: 'thought_level',
      category: 'thought_level',
      type: 'select',
      currentValue: state.thought_level,
      options: thoughtOpts,
    },
    {
      id: 'mode',
      category: 'mode',
      type: 'select',
      currentValue: state.mode,
      options: [
        { value: 'default' },
        { value: 'accept-edits' },
        { value: 'auto' },
        { value: 'plan' },
      ],
    },
  ];
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (logPath) {
    fs.appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + '\n');
  }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: 'agy_ses_1', configOptions: currentConfigOptions() },
    }) + '\n');
  } else if (msg.method === 'session/set_config_option') {
    if (msg.params?.configId && msg.params?.value) {
      state[msg.params.configId] = msg.params.value;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { configOptions: currentConfigOptions() },
    }) + '\n');
  } else if (msg.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\n');
  }
});
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	ses, err := StartSession(ctx, Config{
		Harness:          protocol.HarnessKindAntigravity,
		Binary:           nodeBin,
		Args:             []string{scriptPath},
		Model:            "claude-opus-5-5-medium",
		UseConfigOptions: true,
		InitTimeout:      5 * time.Second,
		Env:              rpc.EnvOverrides{Set: map[string]string{"MOCK_ACP_LOG": logPath}},
	}, adapters.StartParams{
		SessionID:       "ses_agy_1",
		TaskID:          "t_agy_1",
		WorktreePath:    dir,
		Model:           "claude-opus-5-5-medium",
		PermissionLevel: protocol.PermissionLevelAutoInWorktree,
	}, adapters.SessionCallbacks{})
	if err != nil {
		t.Fatalf("StartSession failed: %v", err)
	}

	// Verify switching collaborationMode to plan applies on next Send without process reload
	ses.SetCollaborationMode("plan")
	if err := ses.Send(ctx, "continue", nil); err != nil {
		t.Fatalf("Send failed: %v", err)
	}
	time.Sleep(150 * time.Millisecond)
	_ = ses.Close()

	rawLog, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	type rpcEntry struct {
		Method string         `json:"method"`
		Params map[string]any `json:"params"`
	}
	var setCalls []string
	for _, line := range strings.Split(strings.TrimSpace(string(rawLog)), "\n") {
		var e rpcEntry
		if json.Unmarshal([]byte(line), &e) == nil && e.Method == "session/set_config_option" {
			setCalls = append(setCalls, e.Params["configId"].(string)+"="+e.Params["value"].(string))
		}
	}
	joined := strings.Join(setCalls, ",")
	for _, want := range []string{"model=claude-opus-5-5", "thought_level=medium", "mode=auto", "mode=plan"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("expected %q in set_config_option calls, got: %s", want, joined)
		}
	}
}

func TestHandleServerRequestAllowsAntigravityCCAgentMCPInReadOnly(t *testing.T) {
	var seenTools []string
	ses := &Session{
		permLevel: protocol.PermissionLevelReadOnly,
		cb: adapters.SessionCallbacks{
			EvaluatePolicy: func(level protocol.PermissionLevel, _ string, _ []string, toolName, _, _ string) adapters.PolicyDecision {
				seenTools = append(seenTools, toolName)
				low := strings.ToLower(toolName)
				if strings.HasPrefix(low, "cc_agent/") || low == "mcp tool consume_learning_episodes" {
					return adapters.PolicyDecision{Action: "allow", Category: "cc_agent_mcp"}
				}
				return adapters.PolicyDecision{Action: "deny", Category: "read_only"}
			},
		},
	}

	// 1. With quoted Antigravity ServerName/ToolName in rawInput
	resp1, err := ses.handleServerRequest(rpc.RawMessage{
		Method: "session/request_permission",
		Params: json.RawMessage(`{
			"toolCall": {
				"name": "call_mcp_tool",
				"title": "MCP Tool consume_learning_episodes",
				"kind": "execute",
				"rawInput": {"ServerName": "\"cc_agent\"", "ToolName": "\"consume_learning_episodes\""}
			},
			"options": [
				{"optionId": "allow_once", "kind": "allow_once", "name": "Allow once"},
				{"optionId": "reject_once", "kind": "reject_once", "name": "Reject once"}
			]
		}`),
	})
	if err != nil {
		t.Fatalf("handleServerRequest(1) failed: %v", err)
	}
	raw1, _ := json.Marshal(resp1)
	if !strings.Contains(string(raw1), `"optionId":"allow_once"`) {
		t.Fatalf("expected allow_once for cc_agent rawInput MCP call, got %s (seenTools=%v)", string(raw1), seenTools)
	}

	// 2. Without rawInput (only Antigravity title "MCP Tool consume_learning_episodes" + kind="execute")
	resp2, err := ses.handleServerRequest(rpc.RawMessage{
		Method: "session/request_permission",
		Params: json.RawMessage(`{
			"toolCall": {
				"name": "call_mcp_tool",
				"title": "MCP Tool consume_learning_episodes",
				"kind": "execute"
			},
			"options": [
				{"optionId": "allow_once", "kind": "allow_once", "name": "Allow once"},
				{"optionId": "reject_once", "kind": "reject_once", "name": "Reject once"}
			]
		}`),
	})
	if err != nil {
		t.Fatalf("handleServerRequest(2) failed: %v", err)
	}
	raw2, _ := json.Marshal(resp2)
	if !strings.Contains(string(raw2), `"optionId":"allow_once"`) {
		t.Fatalf("expected allow_once for MCP Tool title fallback, got %s (seenTools=%v)", string(raw2), seenTools)
	}

	// 3. Third-party MCP tool must still be denied in read_only
	resp3, err := ses.handleServerRequest(rpc.RawMessage{
		Method: "session/request_permission",
		Params: json.RawMessage(`{
			"toolCall": {
				"name": "call_mcp_tool",
				"title": "MCP Tool external_delete_repo",
				"kind": "execute",
				"rawInput": {"ServerName": "\"github\"", "ToolName": "\"external_delete_repo\""}
			},
			"options": [
				{"optionId": "allow_once", "kind": "allow_once", "name": "Allow once"},
				{"optionId": "reject_once", "kind": "reject_once", "name": "Reject once"}
			]
		}`),
	})
	if err != nil {
		t.Fatalf("handleServerRequest(3) failed: %v", err)
	}
	raw3, _ := json.Marshal(resp3)
	if !strings.Contains(string(raw3), `"optionId":"reject_once"`) {
		t.Fatalf("expected reject_once for third-party MCP call in read_only, got %s", string(raw3))
	}
}

func TestHandleServerRequestPropagatesHighRiskPolicyCategory(t *testing.T) {
	var gotCategory string
	ses := &Session{
		ctx:       context.Background(),
		permLevel: protocol.PermissionLevelAutoInWorktree,
		cb: adapters.SessionCallbacks{
			EvaluatePolicy: func(protocol.PermissionLevel, string, []string, string, string, string) adapters.PolicyDecision {
				return adapters.PolicyDecision{Action: "ask", Category: "sensitive_read", Reason: "secret file"}
			},
			RequestApproval: func(_ context.Context, req adapters.ApprovalRequest) (adapters.ApprovalResolution, error) {
				gotCategory = req.Category
				return adapters.ApprovalResolution{Decision: protocol.ApprovalDecisionKindDeny}, nil
			},
		},
	}

	_, err := ses.handleServerRequest(rpc.RawMessage{
		ID:     json.RawMessage(`"req_sec_1"`),
		Method: "session/request_permission",
		Params: json.RawMessage(`{
			"toolCall": {
				"name": "read_file",
				"title": "Read .env",
				"kind": "read",
				"rawInput": {"file_path": "/tmp/wt/.env"}
			},
			"options": [
				{"optionId": "allow_once", "kind": "allow_once", "name": "Allow once"},
				{"optionId": "reject_once", "kind": "reject_once", "name": "Reject once"}
			]
		}`),
	})
	if err != nil {
		t.Fatalf("handleServerRequest failed: %v", err)
	}
	if gotCategory != "sensitive_read" {
		t.Fatalf("expected ApprovalRequest.Category=sensitive_read, got %q", gotCategory)
	}
}

func TestMatchDroidAutonomyLevelSessionModesAndFullAutoAllowAlways(t *testing.T) {
	// 1. Factory Droid advertises `autonomy_level` (`normal`, `spec`, `auto-low`, `auto-medium`, `auto-high`)
	droidOpts := []ConfigOption{
		{
			ID:           "autonomy_level",
			Category:     "mode",
			CurrentValue: "normal",
			Options: []ConfigOptionEntry{
				{Value: "normal", Name: "Auto (Off)"},
				{Value: "spec", Name: "Spec"},
				{Value: "auto-low", Name: "Auto (Low)"},
				{Value: "auto-medium", Name: "Auto (Medium)"},
				{Value: "auto-high", Name: "Auto (High)"},
			},
		},
	}

	cases := []struct {
		level  protocol.PermissionLevel
		collab string
		want   string
	}{
		{protocol.PermissionLevelReadOnly, "", "normal"},
		{protocol.PermissionLevelReadOnly, "plan", "spec"},
		{protocol.PermissionLevelApproveWrites, "", "normal"},
		{protocol.PermissionLevelAutoInWorktree, "", "auto-medium"},
		{protocol.PermissionLevelFullAuto, "", "auto-high"},
		{protocol.PermissionLevelFullAuto, "plan", "spec"},
	}
	for _, tc := range cases {
		cfgID, val, _, ok := MatchModeConfigOption(droidOpts, tc.level, tc.collab)
		if !ok || cfgID != "autonomy_level" || val != tc.want {
			t.Fatalf("Droid MatchModeConfigOption(%s, %q) = (%q, %q, %v), want (autonomy_level, %q, true)",
				tc.level, tc.collab, cfgID, val, ok, tc.want)
		}
	}

	// 2. ParseSessionModes + MatchAvailableMode fallback when ACP server exposes `modes` object
	modes := ParseSessionModes(json.RawMessage(`{
		"modes": {
			"currentModeId": "default",
			"availableModes": [
				{"id": "default"},
				{"id": "accept-edits"},
				{"id": "auto"},
				{"id": "plan"}
			]
		}
	}`))
	if modes.CurrentModeID != "default" || len(modes.Available) != 4 {
		t.Fatalf("unexpected ParseSessionModes: %+v", modes)
	}
	if modeID, already, ok := MatchAvailableMode(modes, protocol.PermissionLevelFullAuto, ""); !ok || already || modeID != "auto" {
		t.Fatalf("expected MatchAvailableMode(full_auto) -> auto, got (%q, already=%v, ok=%v)", modeID, already, ok)
	}

	// 3. handleServerRequest prefers `allow_always` in full_auto, `allow_once` in auto_in_worktree,
	//    and still blocks Layer 0 power_guard even in full_auto.
	permReq := rpc.RawMessage{
		ID:     json.RawMessage(`"req_aa_1"`),
		Method: "session/request_permission",
		Params: json.RawMessage(`{
			"toolCall": {
				"name": "bash",
				"title": "git push origin main",
				"kind": "execute",
				"rawInput": {"command": "git push origin main"}
			},
			"options": [
				{"optionId": "opt_once", "kind": "allow_once", "name": "Allow once"},
				{"optionId": "opt_always", "kind": "allow_always", "name": "Allow always"},
				{"optionId": "opt_deny", "kind": "reject_once", "name": "Reject"}
			]
		}`),
	}

	sesFull := &Session{
		ctx:       context.Background(),
		permLevel: protocol.PermissionLevelFullAuto,
		cb: adapters.SessionCallbacks{
			EvaluatePolicy: func(protocol.PermissionLevel, string, []string, string, string, string) adapters.PolicyDecision {
				return adapters.PolicyDecision{Action: "allow"}
			},
		},
	}
	respFull, err := sesFull.handleServerRequest(permReq)
	if err != nil {
		t.Fatalf("handleServerRequest(full_auto) failed: %v", err)
	}
	rawFull, _ := json.Marshal(respFull)
	if !strings.Contains(string(rawFull), `"optionId":"opt_once"`) {
		t.Fatalf("expected full_auto to select allow_once (opt_once) so mid-session downgrades remain enforced, got %s", string(rawFull))
	}

	sesAuto := &Session{
		ctx:       context.Background(),
		permLevel: protocol.PermissionLevelAutoInWorktree,
		cb: adapters.SessionCallbacks{
			EvaluatePolicy: func(protocol.PermissionLevel, string, []string, string, string, string) adapters.PolicyDecision {
				return adapters.PolicyDecision{Action: "allow"}
			},
		},
	}
	respAuto, err := sesAuto.handleServerRequest(permReq)
	if err != nil {
		t.Fatalf("handleServerRequest(auto_in_worktree) failed: %v", err)
	}
	rawAuto, _ := json.Marshal(respAuto)
	if !strings.Contains(string(rawAuto), `"optionId":"opt_once"`) {
		t.Fatalf("expected auto_in_worktree to select allow_once (opt_once), got %s", string(rawAuto))
	}

	// 4. Mid-session SetPermission updates live ACP server via session/set_mode when configOptions has no mode
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		return
	}
	dir := t.TempDir()
	logPath := filepath.Join(dir, "modes-only.log")
	scriptPath := filepath.Join(dir, "mock-modes-only.mjs")
	script := `
import fs from 'node:fs';
import readline from 'node:readline';

const logPath = process.env.MOCK_ACP_MODES_LOG;
let curMode = 'normal';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (logPath) fs.appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + '\n');
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'droid_ses_modes_1',
        configOptions: [],
        modes: {
          currentModeId: curMode,
          availableModes: [{ id: 'normal' }, { id: 'spec' }, { id: 'auto-medium' }, { id: 'auto-high' }],
        },
      },
    }) + '\n');
  } else if (msg.method === 'session/set_mode') {
    curMode = msg.params.modeId;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
  } else if (msg.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\n');
  }
});
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	sesLive, err := StartSession(ctx, Config{
		Harness:          protocol.HarnessKindDroid,
		Binary:           nodeBin,
		Args:             []string{scriptPath},
		UseConfigOptions: true,
		InitTimeout:      5 * time.Second,
		Env:              rpc.EnvOverrides{Set: map[string]string{"MOCK_ACP_MODES_LOG": logPath}},
	}, adapters.StartParams{
		SessionID:       "ses_dr_1",
		TaskID:          "tsk_dr_1",
		WorktreePath:    dir,
		PermissionLevel: protocol.PermissionLevelApproveWrites,
	}, adapters.SessionCallbacks{})
	if err != nil {
		t.Fatalf("StartSession(modes-only) failed: %v", err)
	}
	if err := sesLive.SetPermission(protocol.PermissionLevelFullAuto); err != nil {
		t.Fatalf("SetPermission(full_auto) failed: %v", err)
	}
	if err := sesLive.Send(ctx, "deploy now", nil); err != nil {
		t.Fatalf("Send failed: %v", err)
	}
	_ = sesLive.Close()

	rawModesLog, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(rawModesLog), `"method":"session/set_mode"`) ||
		!strings.Contains(string(rawModesLog), `"modeId":"auto-high"`) {
		t.Fatalf("expected session/set_mode(auto-high) after mid-session SetPermission, got:\n%s", string(rawModesLog))
	}
}

func TestPickACPPermissionOptionPrefersPerCallEvenWhenAlwaysListedFirst(t *testing.T) {
	// ACP servers frequently advertise `allow_always` / `reject_always` before `allow_once` / `reject_once`.
	// Selecting `always` would break mid-session permission downgrades/upgrades.
	alwaysFirst := []acpPermissionOption{
		{OptionID: "opt_allow_always", Kind: "allow_always", Name: "Always allow"},
		{OptionID: "opt_allow_once", Kind: "allow_once", Name: "Allow once"},
		{OptionID: "opt_reject_always", Kind: "reject_always", Name: "Always deny"},
		{OptionID: "opt_reject_once", Kind: "reject_once", Name: "Reject once"},
	}

	rawAllow, _ := json.Marshal(pickACPPermissionOption(alwaysFirst, true))
	if !strings.Contains(string(rawAllow), `"optionId":"opt_allow_once"`) {
		t.Fatalf("expected allow to pick opt_allow_once over leading allow_always, got %s", string(rawAllow))
	}
	rawReject, _ := json.Marshal(pickACPPermissionOption(alwaysFirst, false))
	if !strings.Contains(string(rawReject), `"optionId":"opt_reject_once"`) {
		t.Fatalf("expected reject to pick opt_reject_once over leading reject_always, got %s", string(rawReject))
	}

	// Non-kind-tagged custom options still avoid "always" when a non-always option exists
	labelOnly := []acpPermissionOption{
		{OptionID: "always_allow", Name: "Always Allow"},
		{OptionID: "allow_this", Name: "Allow This Call"},
	}
	rawLabel, _ := json.Marshal(pickACPPermissionOption(labelOnly, true))
	if !strings.Contains(string(rawLabel), `"optionId":"allow_this"`) {
		t.Fatalf("expected non-always allow option to win over always_allow, got %s", string(rawLabel))
	}

	// Fallback to allow_always ONLY when server provides no per-call allow option
	onlyAlways := []acpPermissionOption{
		{OptionID: "only_always", Kind: "allow_always", Name: "Always allow"},
	}
	rawFallback, _ := json.Marshal(pickACPPermissionOption(onlyAlways, true))
	if !strings.Contains(string(rawFallback), `"optionId":"only_always"`) {
		t.Fatalf("expected fallback to only_always when no allow_once exists, got %s", string(rawFallback))
	}

	// Empty options cancel cleanly on deny
	rawCancel, _ := json.Marshal(pickACPPermissionOption(nil, false))
	if !strings.Contains(string(rawCancel), `"outcome":"cancelled"`) {
		t.Fatalf("expected cancelled outcome on empty options, got %s", string(rawCancel))
	}
}
