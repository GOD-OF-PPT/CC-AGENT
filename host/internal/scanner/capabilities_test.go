package scanner

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"cc-agent/host/internal/protocol"
)

func TestInspectCapabilitiesDiscoversMCPsSkillsPluginsAndZeroSecrets(t *testing.T) {
	home := t.TempDir()
	repo := t.TempDir()

	// 1. Codex global TOML with stdio MCP (secret env) + HTTP MCP (missing bearer env)
	codexDir := filepath.Join(home, ".codex")
	_ = os.MkdirAll(codexDir, 0o755)
	const secretVal = "sk-super-secret-value-99999"
	codexTOML := `
model = "gpt-6.2-sol"

[mcp_servers.tuilan_db]
command = "npx"
args = ["-y", "@tuilan/db-mcp"]
env = { DB_SECRET = "` + secretVal + `" }

[mcp_servers.remote_docs]
url = "https://docs.internal.example/mcp"
bearer_token_env_var = "MISSING_DOCS_TOKEN_XYZ"
`
	if err := os.WriteFile(filepath.Join(codexDir, "config.toml"), []byte(codexTOML), 0o644); err != nil {
		t.Fatal(err)
	}

	// 2. Project .mcp.json (Claude project-scoped MCP)
	projMCP := `{"mcpServers":{"proj_api":{"command":"node","args":["mcp.js"],"env":{"API_KEY":"${MISSING_PROJ_KEY_ABC}"}}}}`
	if err := os.WriteFile(filepath.Join(repo, ".mcp.json"), []byte(projMCP), 0o644); err != nil {
		t.Fatal(err)
	}

	// 3. Antigravity global mcp_config.json + non-portable plugin
	agCfgDir := filepath.Join(home, ".gemini", "config")
	_ = os.MkdirAll(filepath.Join(agCfgDir, "plugins", "chrome-devtools", "hooks"), 0o755)
	if err := os.WriteFile(filepath.Join(agCfgDir, "mcp_config.json"), []byte(`{"mcpServers":{"shared_srv":{"command":"uvx","args":["mcp-shared"]}}}`), 0o644); err != nil {
		t.Fatal(err)
	}

	// 4. Skills in Codex-only dir, universal .agents/skills, and Antigravity plugin skills
	codexSkillDir := filepath.Join(home, ".codex", "skills", "tuilan-recall")
	_ = os.MkdirAll(codexSkillDir, 0o755)
	_ = os.WriteFile(filepath.Join(codexSkillDir, "SKILL.md"), []byte("---\nname: tuilan-recall\ndescription: 推栏召回九项职责\n---\nBody"), 0o644)

	uniSkillDir := filepath.Join(home, ".agents", "skills", "shared-tdd")
	_ = os.MkdirAll(uniSkillDir, 0o755)
	_ = os.WriteFile(filepath.Join(uniSkillDir, "SKILL.md"), []byte("---\nname: shared-tdd\ndescription: Universal TDD\n---\nBody"), 0o644)

	// 5. Rule file AGENTS.md in repo
	_ = os.WriteFile(filepath.Join(repo, "AGENTS.md"), []byte("# Rules\nNo shutdown.\n"), 0o644)

	report := InspectCapabilitiesWithHome(home, repo)

	// Zero secrets must EVER appear in serialized report!
	rawJSON, _ := json.Marshal(report)
	if strings.Contains(string(rawJSON), secretVal) {
		t.Fatalf("SECRET VALUE LEAKED into CapabilitiesReportPayload: %s", string(rawJSON))
	}

	// Verify MCP discovery & missing env detection
	byName := make(map[string]protocol.MCPServerCapabilityEntry)
	for _, m := range report.McpServers {
		byName[m.Name] = m
	}
	tdb, ok := byName["tuilan_db"]
	if !ok || !tdb.Portable || tdb.Transport != "stdio" || len(tdb.ConfiguredIn) != 1 || tdb.ConfiguredIn[0] != "codex" {
		t.Fatalf("unexpected tuilan_db capability entry: %+v", tdb)
	}
	rd, ok := byName["remote_docs"]
	if !ok || rd.Transport != "http" || rd.UrlHost != "https://docs.internal.example" || len(rd.MissingEnvKeys) != 1 || rd.MissingEnvKeys[0] != "MISSING_DOCS_TOKEN_XYZ" {
		t.Fatalf("unexpected remote_docs capability entry: %+v", rd)
	}
	pa, ok := byName["proj_api"]
	if !ok || !pa.IsProjectScoped || len(pa.MissingEnvKeys) != 1 || pa.MissingEnvKeys[0] != "MISSING_PROJ_KEY_ABC" {
		t.Fatalf("unexpected proj_api capability entry: %+v", pa)
	}

	// Verify skill filterHarness actually filters harness-private skills!
	agSkills := ScanSkillsWithHome(home, repo, protocol.HarnessKindAntigravity)
	foundCodexOnlyInAG := false
	foundSharedInAG := false
	for _, s := range agSkills {
		if s.Name == "tuilan-recall" {
			foundCodexOnlyInAG = true
		}
		if s.Name == "shared-tdd" {
			foundSharedInAG = true
		}
	}
	if foundCodexOnlyInAG {
		t.Fatalf("codex-only skill tuilan-recall must NOT appear as native to antigravity")
	}
	if !foundSharedInAG {
		t.Fatalf("universal .agents/skills/shared-tdd must appear for antigravity")
	}

	// Verify ResolveBridgedMCPConfigs skips native servers and resolves secrets ONLY locally
	bridgedForAG := ResolveBridgedMCPConfigsWithHome(home, repo, protocol.HarnessKindAntigravity, []string{"tuilan_db", "shared_srv"})
	if len(bridgedForAG) != 1 || bridgedForAG[0].Name != "tuilan_db" || bridgedForAG[0].Env["DB_SECRET"] != secretVal {
		t.Fatalf("expected only tuilan_db bridged to antigravity with local env resolved, got %+v", bridgedForAG)
	}

	// Verify rule files and non-portable plugin detection
	if len(report.RuleFiles) != 1 || report.RuleFiles[0].RelPath != "AGENTS.md" {
		t.Fatalf("expected AGENTS.md rule file, got %+v", report.RuleFiles)
	}
	foundNonPortablePlugin := false
	for _, p := range report.Plugins {
		if p.Name == "chrome-devtools" && !p.Portable {
			foundNonPortablePlugin = true
		}
	}
	if !foundNonPortablePlugin {
		t.Fatalf("expected antigravity chrome-devtools hooks plugin flagged non-portable, got %+v", report.Plugins)
	}
}

func TestMirrorSkillsToTaskScratchKeepsGitStatusClean(t *testing.T) {
	home := t.TempDir()
	repo := t.TempDir()

	// Initialize a git repo
	for _, args := range [][]string{
		{"init"},
		{"config", "user.email", "test@example.com"},
		{"config", "user.name", "Test"},
	} {
		cmd := exec.Command("git", args...)
		cmd.Dir = repo
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v (%s)", args, err, string(out))
		}
	}
	_ = os.WriteFile(filepath.Join(repo, "README.md"), []byte("demo\n"), 0o644)

	skillDir := filepath.Join(home, ".codex", "skills", "tuilan-recall")
	_ = os.MkdirAll(filepath.Join(skillDir, "references"), 0o755)
	_ = os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte("---\nname: tuilan-recall\ndescription: Recall\n---\nFollow 9 duties.\n"), 0o644)
	_ = os.WriteFile(filepath.Join(skillDir, "references", "checklist.md"), []byte("1. Check API\n"), 0o644)

	mirrored, err := MirrorSkillsToTaskScratchWithHome(home, repo, []string{"tuilan-recall"})
	if err != nil {
		t.Fatalf("MirrorSkillsToTaskScratchWithHome failed: %v", err)
	}
	if len(mirrored) != 1 || mirrored[0] != ".agents/task/skills/tuilan-recall/SKILL.md" {
		t.Fatalf("unexpected mirrored paths: %+v", mirrored)
	}
	if _, err := os.Stat(filepath.Join(repo, ".agents", "task", "skills", "tuilan-recall", "references", "checklist.md")); err != nil {
		t.Fatalf("expected sibling skill reference file mirrored: %v", err)
	}

	statusCmd := exec.Command("git", "status", "--short")
	statusCmd.Dir = repo
	statusOut, err := statusCmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git status failed: %v", err)
	}
	if strings.Contains(string(statusOut), ".agents") {
		t.Fatalf("mirrored skill leaked into git status: %q", string(statusOut))
	}
}
