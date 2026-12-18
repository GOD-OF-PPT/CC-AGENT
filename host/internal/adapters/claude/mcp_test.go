package claude

import (
	"encoding/json"
	"os"
	"strings"
	"testing"

	"cc-agent/host/internal/adapters"
)

func TestPrepareClaudeMCPConfigWritesEphemeralJSONAndCleansUp(t *testing.T) {
	secret := "tok_" + "HOST_DEVICE_SECRET_999"
	mcpCfg := adapters.BuildSessionMCP(&adapters.MCPBridgeConfig{
		HostBinary:  "/usr/local/bin/cc-host",
		CloudURL:    "wss://cc.seasun-ai.com",
		DeviceToken: secret,
		ConfigPath:  "/tmp/host.json",
	}, "t-100", "ses-200")
	if mcpCfg == nil {
		t.Fatalf("expected non-nil SessionMCPConfig")
	}

	tmpPath, cleanup, err := prepareClaudeMCPConfig(mcpCfg, []adapters.SessionMCPConfig{
		{
			ServerName: "tuilan_db",
			Transport:  "stdio",
			Command:    "node",
			Args:       []string{"server.js"},
			Env:        map[string]string{"API_KEY": "k1"},
		},
		{
			ServerName: "remote_api",
			Transport:  "http",
			URL:        "https://api.example.com/mcp",
			Headers:    map[string]string{"X-Api-Key": "k2"},
		},
	})
	if err != nil {
		t.Fatalf("prepareClaudeMCPConfig failed: %v", err)
	}
	if tmpPath == "" || cleanup == nil {
		t.Fatalf("expected temp file path and cleanup fn")
	}

	raw, err := os.ReadFile(tmpPath)
	if err != nil {
		t.Fatalf("read temp mcp config: %v", err)
	}
	var parsed struct {
		MCPServers map[string]struct {
			Type    string            `json:"type"`
			Command string            `json:"command"`
			Args    []string          `json:"args"`
			Env     map[string]string `json:"env"`
			URL     string            `json:"url"`
			Headers map[string]string `json:"headers"`
		} `json:"mcpServers"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("unmarshal temp mcp config: %v", err)
	}
	if len(parsed.MCPServers) != 3 {
		t.Fatalf("expected 3 merged MCP servers, got %d: %s", len(parsed.MCPServers), string(raw))
	}
	if parsed.MCPServers["tuilan_db"].Command != "node" || parsed.MCPServers["remote_api"].URL != "https://api.example.com/mcp" {
		t.Fatalf("bridged MCPs missing from claude temp config: %+v", parsed.MCPServers)
	}
	srv, ok := parsed.MCPServers["cc_agent"]
	if !ok {
		t.Fatalf("expected cc_agent server entry in mcpServers, got: %s", string(raw))
	}
	if srv.Command != "/usr/local/bin/cc-host" {
		t.Fatalf("unexpected command: %q", srv.Command)
	}
	joinedArgs := strings.Join(srv.Args, " ")
	if strings.Contains(joinedArgs, secret) {
		t.Fatalf("device token must NEVER appear in MCP CLI args: %q", joinedArgs)
	}
	if !strings.Contains(joinedArgs, "mcp-stdio") || !strings.Contains(joinedArgs, "--task t-100") || !strings.Contains(joinedArgs, "--session ses-200") {
		t.Fatalf("unexpected MCP args: %v", srv.Args)
	}
	if srv.Env["CC_CLOUD_URL"] != "https://cc.seasun-ai.com" || srv.Env["CC_HOST_TOKEN"] != secret {
		t.Fatalf("unexpected MCP env: %+v", srv.Env)
	}

	cleanup()
	if _, err := os.Stat(tmpPath); !os.IsNotExist(err) {
		t.Fatalf("expected temp MCP config removed on cleanup")
	}
}
