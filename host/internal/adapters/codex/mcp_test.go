package codex

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"cc-agent/host/internal/adapters"
	"cc-agent/host/internal/policy"
	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/rpc"
)

func TestApplyCodexMCPConfigKeepsSecretsOutOfCLIArgs(t *testing.T) {
	secret := "tok_" + "CODEX_MCP_SECRET_777"
	mcpCfg := adapters.BuildSessionMCP(&adapters.MCPBridgeConfig{
		HostBinary:  `C:\Users\dev\AppData\Local\cc-agent\cc-host.exe`,
		CloudURL:    "https://cc.seasun-ai.com/",
		DeviceToken: secret,
		ConfigPath:  `C:\Users\dev\.cc-agent\host.json`,
	}, "t-555", "ses-666")
	if mcpCfg == nil {
		t.Fatalf("expected non-nil SessionMCPConfig")
	}

	env := rpc.EnvOverrides{}
	args := applyCodexMCPConfig(mcpCfg, []adapters.SessionMCPConfig{
		{
			ServerName: "tuilan_db",
			Transport:  "stdio",
			Command:    "npx",
			Args:       []string{"-y", "tuilan-mcp"},
			Env:        map[string]string{"TUILAN_TOKEN": "tok_extra_secret"},
		},
		{
			ServerName: "docs_http",
			Transport:  "http",
			URL:        "https://docs.example.com/mcp",
		},
	}, []string{"app-server"}, &env)
	joined := strings.Join(args, " ")

	if strings.Contains(joined, secret) || strings.Contains(joined, "tok_extra_secret") {
		t.Fatalf("secret device token leaked into codex CLI args: %s", joined)
	}
	if !strings.Contains(joined, `mcp_servers.tuilan_db.command='npx'`) || !strings.Contains(joined, `mcp_servers.docs_http.url='https://docs.example.com/mcp'`) {
		t.Fatalf("missing bridged extra MCPs in codex args: %s", joined)
	}
	if env.Set["TUILAN_TOKEN"] != "tok_extra_secret" {
		t.Fatalf("expected bridged MCP env var on EnvOverrides.Set, got: %+v", env.Set)
	}
	if strings.Contains(joined, `"`) {
		t.Fatalf("expected TOML literal single-quoted overrides with zero double quotes for Windows cmd safety, got: %s", joined)
	}
	if !strings.Contains(joined, `mcp_servers.cc_agent.command='C:\Users\dev\AppData\Local\cc-agent\cc-host.exe'`) {
		t.Fatalf("missing codex mcp command override: %s", joined)
	}
	if !strings.Contains(joined, `mcp_servers.cc_agent.args=['mcp-stdio','--config','C:\Users\dev\.cc-agent\host.json','--task','t-555','--session','ses-666']`) {
		t.Fatalf("missing codex mcp args override: %s", joined)
	}
	if !strings.Contains(joined, `mcp_servers.cc_agent.env_vars=['CC_CLOUD_URL','CC_HOST_TOKEN','CC_SESSION_ID','CC_TASK_ID']`) {
		t.Fatalf("missing codex mcp env_vars override: %s", joined)
	}
	if env.Set["CC_HOST_TOKEN"] != secret || env.Set["CC_TASK_ID"] != "t-555" || env.Set["CC_SESSION_ID"] != "ses-666" {
		t.Fatalf("expected MCP env vars populated on EnvOverrides.Set, got: %+v", env.Set)
	}
}

func TestHandleApprovalRPCMcpServerElicitation(t *testing.T) {
	for _, level := range []protocol.PermissionLevel{
		protocol.PermissionLevelReadOnly,
		protocol.PermissionLevelApproveWrites,
		protocol.PermissionLevelAutoInWorktree,
	} {
		approvalCalled := false
		s := &codexSession{
			ctx:       context.Background(),
			permLevel: level,
			params:    adapters.StartParams{WorktreePath: "/tmp/wt"},
			cb: adapters.SessionCallbacks{
				EvaluatePolicy: policy.Evaluate,
				RequestApproval: func(context.Context, adapters.ApprovalRequest) (adapters.ApprovalResolution, error) {
					approvalCalled = true
					return adapters.ApprovalResolution{Decision: protocol.ApprovalDecisionKindDeny}, nil
				},
			},
		}

		// 1. cc_agent MCP tool elicitation must auto-accept with Codex McpServerElicitationRequestResponse shape
		rawParams, _ := json.Marshal(map[string]any{
			"threadId":   "thr_1",
			"turnId":     "turn_1",
			"serverName": "cc_agent",
			"mode":       "form",
			"message":    "Allow cc_agent submit_plan?",
			"_meta":      map[string]any{"codex_approval_kind": "mcp_tool_call", "tool_name": "submit_plan"},
		})
		res, err := s.handleApprovalRPC(rpc.RawMessage{
			ID:     json.RawMessage(`1`),
			Method: "mcpServer/elicitation/request",
			Params: rawParams,
		})
		if err != nil {
			t.Fatalf("level=%s: unexpected error: %v", level, err)
		}
		if approvalCalled {
			t.Fatalf("level=%s: cc_agent elicitation must not prompt manual approval", level)
		}
		respMap, ok := res.(map[string]any)
		if !ok || respMap["action"] != "accept" {
			t.Fatalf("level=%s: expected action=accept for cc_agent elicitation, got %#v", level, res)
		}
		if _, hasContent := respMap["content"]; !hasContent {
			t.Fatalf("level=%s: expected content key in elicitation response, got %#v", level, res)
		}
	}

	// 2. Third-party MCP server elicitation in read_only mode must decline with action="decline"
	sReadOnly := &codexSession{
		ctx:       context.Background(),
		permLevel: protocol.PermissionLevelReadOnly,
		params:    adapters.StartParams{WorktreePath: "/tmp/wt"},
		cb:        adapters.SessionCallbacks{EvaluatePolicy: policy.Evaluate},
	}
	thirdPartyParams, _ := json.Marshal(map[string]any{
		"threadId":   "thr_1",
		"serverName": "other_mcp",
		"mode":       "form",
		"message":    "Allow other_mcp write?",
	})
	res, err := sReadOnly.handleApprovalRPC(rpc.RawMessage{
		ID:     json.RawMessage(`2`),
		Method: "mcpServer/elicitation/request",
		Params: thirdPartyParams,
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	respMap, ok := res.(map[string]any)
	if !ok || respMap["action"] != "decline" || respMap["content"] != nil {
		t.Fatalf("expected action=decline content=nil for third-party MCP in read_only, got %#v", res)
	}
}

func TestBuildCodexForkParamsPreservesHistory(t *testing.T) {
	withFlag := buildCodexForkParams("thr_abc", "/repo/wt", "on-request", "workspace-write", "gpt-6.2-sol", true)
	val, exists := withFlag["excludeTurns"]
	if !exists {
		t.Fatalf("expected excludeTurns field to be set")
	}
	if b, ok := val.(bool); !ok || b {
		t.Fatalf("excludeTurns MUST be false when forking a locked desktop thread so prior turns are preserved, got %#v", val)
	}

	withoutFlag := buildCodexForkParams("thr_abc", "/repo/wt", "on-request", "workspace-write", "gpt-6.2-sol", false)
	if _, exists := withoutFlag["excludeTurns"]; exists {
		t.Fatalf("expected fallback fork params to omit excludeTurns")
	}
}

func TestCodexApprovalRPCPropagatesHighRiskPolicyCategory(t *testing.T) {
	var gotCategory string
	s := &codexSession{
		ctx:       context.Background(),
		permLevel: protocol.PermissionLevelAutoInWorktree,
		params:    adapters.StartParams{WorktreePath: "/tmp/wt"},
		cb: adapters.SessionCallbacks{
			EvaluatePolicy: policy.Evaluate,
			RequestApproval: func(_ context.Context, req adapters.ApprovalRequest) (adapters.ApprovalResolution, error) {
				gotCategory = req.Category
				return adapters.ApprovalResolution{Decision: protocol.ApprovalDecisionKindDeny}, nil
			},
		},
	}

	params, _ := json.Marshal(map[string]any{
		"command": "cat .env|head",
	})
	res, err := s.handleApprovalRPC(rpc.RawMessage{
		ID:     json.RawMessage(`9`),
		Method: "item/commandExecution/requestApproval",
		Params: params,
	})
	if err != nil {
		t.Fatalf("handleApprovalRPC failed: %v", err)
	}
	respMap, ok := res.(map[string]any)
	if !ok || respMap["decision"] != "decline" {
		t.Fatalf("expected decline response, got %#v", res)
	}
	if gotCategory != "sensitive_read" {
		t.Fatalf("expected ApprovalRequest.Category=sensitive_read, got %q", gotCategory)
	}
}
