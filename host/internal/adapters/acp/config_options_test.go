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
