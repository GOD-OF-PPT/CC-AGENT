package acp

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"cc-agent/host/internal/adapters"
)

func TestBuildACPMCPServersFormatsStdioEntry(t *testing.T) {
	if got := buildACPMCPServers(nil, ""); len(got) != 0 {
		t.Fatalf("expected empty slice when nil, got %+v", got)
	}

	secret := "tok_" + "ACP_SECRET_321"
	mcpCfg := adapters.BuildSessionMCP(&adapters.MCPBridgeConfig{
		HostBinary:  "/usr/local/bin/cc-host",
		CloudURL:    "https://cc.seasun-ai.com",
		DeviceToken: secret,
		ConfigPath:  "/Users/dev/.cc-agent/host.json",
	}, "t-acp1", "ses-acp2")

	readyPath := filepath.Join(t.TempDir(), "ready.flag")
	servers := buildACPMCPServers(mcpCfg, readyPath)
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
	if !strings.Contains(s, `"CC_MCP_READY_FILE"`) {
		t.Fatalf("expected CC_MCP_READY_FILE in ACP env array, got: %s", s)
	}
	if _, mutated := mcpCfg.Env["CC_MCP_READY_FILE"]; mutated {
		t.Fatalf("buildACPMCPServers must not mutate caller SessionMCPConfig.Env")
	}
}

func TestStartMCPReadyWatcherReleasesOnSignalFile(t *testing.T) {
	readyPath := filepath.Join(t.TempDir(), "mcp-ready.flag")
	procDone := make(chan struct{})
	ch := startMCPReadyWatcher(context.Background(), procDone, readyPath, 3*time.Second, 20*time.Millisecond)

	select {
	case <-ch:
		t.Fatalf("watcher closed before ready sentinel file was created")
	case <-time.After(60 * time.Millisecond):
	}

	if err := os.WriteFile(readyPath, []byte("ready\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	select {
	case <-ch:
		// expected release after signal + settle
	case <-time.After(1 * time.Second):
		t.Fatalf("watcher did not release after ready sentinel file appeared")
	}
	if _, err := os.Stat(readyPath); !os.IsNotExist(err) {
		t.Fatalf("expected watcher to clean up ready sentinel file")
	}
}
