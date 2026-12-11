package acp

import (
	"encoding/json"
	"strings"
	"testing"

	"cc-agent/host/internal/adapters"
)

func TestBuildACPMCPServersFormatsStdioEntry(t *testing.T) {
	if got := buildACPMCPServers(nil); len(got) != 0 {
		t.Fatalf("expected empty slice when nil, got %+v", got)
	}

	secret := "tok_" + "ACP_SECRET_321"
	mcpCfg := adapters.BuildSessionMCP(&adapters.MCPBridgeConfig{
		HostBinary:  "/usr/local/bin/cc-host",
		CloudURL:    "https://cc.seasun-ai.com",
		DeviceToken: secret,
		ConfigPath:  "/Users/dev/.cc-agent/host.json",
	}, "t-acp1", "ses-acp2")

	servers := buildACPMCPServers(mcpCfg)
	if len(servers) != 1 {
		t.Fatalf("expected 1 ACP MCP server, got %d", len(servers))
	}
	raw, err := json.Marshal(servers)
	if err != nil {
		t.Fatalf("marshal ACP mcpServers: %v", err)
	}
	s := string(raw)
	if !strings.Contains(s, `"name":"cc_agent"`) || !strings.Contains(s, `"command":"/usr/local/bin/cc-host"`) {
		t.Fatalf("unexpected ACP mcpServers JSON: %s", s)
	}
	if !strings.Contains(s, `{"name":"CC_TASK_ID","value":"t-acp1"}`) || !strings.Contains(s, `{"name":"CC_SESSION_ID","value":"ses-acp2"}`) {
		t.Fatalf("expected ACP env array with task/session vars, got: %s", s)
	}
}
