package codex

import (
	"strings"
	"testing"

	"cc-agent/host/internal/adapters"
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
	args := applyCodexMCPConfig(mcpCfg, []string{"app-server"}, &env)
	joined := strings.Join(args, " ")

	if strings.Contains(joined, secret) {
		t.Fatalf("secret device token leaked into codex CLI args: %s", joined)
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
