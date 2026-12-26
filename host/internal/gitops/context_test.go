package gitops

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestTaskArtifactsAndAgentsMdSync(t *testing.T) {
	tmp := t.TempDir()
	runGitOrFail := func(args ...string) {
		if _, err := runGit(tmp, args...); err != nil {
			t.Fatalf("git %v: %v", args, err)
		}
	}
	runGitOrFail("init", "-b", "main")
	runGitOrFail("config", "user.email", "test@cc-agent.local")
	runGitOrFail("config", "user.name", "Test")
	_ = os.WriteFile(filepath.Join(tmp, "AGENTS.md"), []byte("# Project Rules\n- Always run tests.\n"), 0o644)
	runGitOrFail("add", ".")
	runGitOrFail("commit", "-m", "init")

	// 1. Reject path traversal
	if _, err := WriteTaskArtifact(tmp, "../escape.md", "bad", false); err == nil {
		t.Fatalf("expected path traversal rejection")
	}

	// 2. Write & read .agents/task/review.md and confirm git status stays clean
	w, err := WriteTaskArtifact(tmp, "review.md", "## Review\nVERDICT: PASS\n", false)
	if err != nil {
		t.Fatalf("WriteTaskArtifact: %v", err)
	}
	if w.RelPath != ".agents/task/review.md" {
		t.Fatalf("unexpected relPath: %s", w.RelPath)
	}
	r, err := ReadTaskArtifact(tmp, "review.md", false)
	if err != nil || !r.Exists || !strings.Contains(r.Content, "VERDICT: PASS") {
		t.Fatalf("unexpected ReadTaskArtifact: %+v err=%v", r, err)
	}
	status, _ := runGit(tmp, "status", "--short")
	if strings.Contains(status, ".agents") {
		t.Fatalf(".agents/task/ leaked into git status: %s", status)
	}

	// 3. AGENTS.md -> CLAUDE.md preview does NOT write file yet
	preview, err := SyncAgentsMd(tmp, nil, false)
	if err != nil {
		t.Fatalf("SyncAgentsMd preview: %v", err)
	}
	if len(preview.Files) != 1 || !preview.Files[0].Changed || !strings.Contains(preview.Files[0].UnifiedDiff, "+# Project Rules") {
		t.Fatalf("unexpected preview diff: %+v", preview)
	}
	if _, statErr := os.Stat(filepath.Join(tmp, "CLAUDE.md")); !os.IsNotExist(statErr) {
		t.Fatalf("CLAUDE.md must not be written during preview")
	}

	// 4. Apply writes CLAUDE.md
	applied, err := SyncAgentsMd(tmp, nil, true)
	if err != nil || !applied.Applied {
		t.Fatalf("SyncAgentsMd apply: %v", err)
	}
	rawClaude, err := os.ReadFile(filepath.Join(tmp, "CLAUDE.md"))
	if err != nil || !strings.Contains(string(rawClaude), "Always run tests.") {
		t.Fatalf("unexpected CLAUDE.md content: %q err=%v", string(rawClaude), err)
	}
}

func TestWriteLearningFileAndMultiTargetSync(t *testing.T) {
	tmp := t.TempDir()

	// 1. Write AGENTS.md -> auto-syncs full CLAUDE.md and compact pointer GEMINI.md (prevents Antigravity double-loading)
	res, err := WriteLearningFile(tmp, "AGENTS.md", "# CC-AGENT Rules\n- Sanitize Postgres JSONB.\n", nil)
	if err != nil {
		t.Fatalf("WriteLearningFile AGENTS.md: %v", err)
	}
	if res.RelPath != "AGENTS.md" || len(res.SyncedFiles) != 2 {
		t.Fatalf("unexpected WriteLearningFile result: %+v", res)
	}
	rawClaude, rerr := os.ReadFile(filepath.Join(tmp, "CLAUDE.md"))
	if rerr != nil || !strings.Contains(string(rawClaude), "Sanitize Postgres JSONB.") {
		t.Fatalf("expected full synced CLAUDE.md, got %q err=%v", string(rawClaude), rerr)
	}
	rawGemini, gerr := os.ReadFile(filepath.Join(tmp, "GEMINI.md"))
	if gerr != nil || !strings.Contains(string(rawGemini), "AGENTS.md") || strings.Contains(string(rawGemini), "Sanitize Postgres JSONB.") || len(rawGemini) > 300 {
		t.Fatalf("expected compact GEMINI.md pointer referencing AGENTS.md without duplicating body, got %q err=%v", string(rawGemini), gerr)
	}

	// 2. Write scoped skill and scoped rule
	skillRes, err := WriteLearningFile(tmp, ".agents/skills/demo-fix/SKILL.md", "---\nname: demo-fix\ndescription: Demo fix workflow.\n---\n# Demo\n", nil)
	if err != nil || skillRes.RelPath != ".agents/skills/demo-fix/SKILL.md" {
		t.Fatalf("WriteLearningFile skill failed: res=%+v err=%v", skillRes, err)
	}
	ruleRes, err := WriteLearningFile(tmp, ".agents/rules/ui-layout.md", "# UI Layout Invariants\n", nil)
	if err != nil || ruleRes.RelPath != ".agents/rules/ui-layout.md" {
		t.Fatalf("WriteLearningFile rule failed: res=%+v err=%v", ruleRes, err)
	}

	// 3. Reject arbitrary source files and path traversal
	for _, bad := range []string{"src/index.ts", "../escape.md", ".agents/skills/../AGENTS.md", ".agents/skills/bad/run.sh", "/etc/passwd"} {
		if _, berr := WriteLearningFile(tmp, bad, "bad", nil); berr == nil {
			t.Fatalf("expected rejection for disallowed path %q", bad)
		}
	}
}

func TestWriteGlobalLearningFileSecurityAndWhitelist(t *testing.T) {
	home := t.TempDir()

	// 1. Valid portable global skill and global rule under ~/.agents/
	sk, err := WriteGlobalLearningFile(home, ".agents/skills/personal-preflight-coach/SKILL.md", "---\nname: personal-preflight-coach\ndescription: Global preflight coach.\n---\n# Coach\n")
	if err != nil {
		t.Fatalf("WriteGlobalLearningFile skill: %v", err)
	}
	if sk.RelPath != ".agents/skills/personal-preflight-coach/SKILL.md" {
		t.Fatalf("unexpected relPath: %s", sk.RelPath)
	}
	raw, err := os.ReadFile(filepath.Join(home, ".agents", "skills", "personal-preflight-coach", "SKILL.md"))
	if err != nil || !strings.Contains(string(raw), "personal-preflight-coach") {
		t.Fatalf("expected persisted skill file, got %q err=%v", string(raw), err)
	}

	rl, err := WriteGlobalLearningFile(home, ".agents/rules/gordon-persona.md", "# Persona\n")
	if err != nil || rl.RelPath != ".agents/rules/gordon-persona.md" {
		t.Fatalf("WriteGlobalLearningFile rule: res=%+v err=%v", rl, err)
	}

	// 2. Reject root AGENTS.md, traversal, and non-whitelisted files
	for _, bad := range []string{"AGENTS.md", "CLAUDE.md", "../escape.md", ".agents/skills/foo/run.sh", ".ssh/authorized_keys", "/etc/passwd"} {
		if _, berr := WriteGlobalLearningFile(home, bad, "bad"); berr == nil {
			t.Fatalf("expected global write rejection for %q", bad)
		}
	}

	// 3. Reject symlink escaping ~/.agents/
	outside := t.TempDir()
	_ = os.MkdirAll(filepath.Join(home, ".agents", "skills"), 0o755)
	if serr := os.Symlink(outside, filepath.Join(home, ".agents", "skills", "evil")); serr == nil {
		if _, berr := WriteGlobalLearningFile(home, ".agents/skills/evil/SKILL.md", "escaped"); berr == nil {
			t.Fatalf("expected symlink escape rejection")
		}
		if _, berr := DeleteGlobalLearningFile(home, ".agents/skills/evil/SKILL.md"); berr == nil {
			t.Fatalf("expected symlink escape rejection on delete")
		}
	}

	// 4. DeleteGlobalLearningFile removes archived global rules & prunes empty skill directories
	if _, err := DeleteGlobalLearningFile(home, ".agents/rules/gordon-persona.md"); err != nil {
		t.Fatalf("DeleteGlobalLearningFile rule: %v", err)
	}
	if _, err := os.Stat(filepath.Join(home, ".agents", "rules", "gordon-persona.md")); !os.IsNotExist(err) {
		t.Fatalf("expected deleted rule file to be absent, stat err=%v", err)
	}
	if _, err := DeleteGlobalLearningFile(home, ".agents/skills/personal-preflight-coach/SKILL.md"); err != nil {
		t.Fatalf("DeleteGlobalLearningFile skill: %v", err)
	}
	if _, err := os.Stat(filepath.Join(home, ".agents", "skills", "personal-preflight-coach")); !os.IsNotExist(err) {
		t.Fatalf("expected empty skill folder to be pruned, stat err=%v", err)
	}
	// Idempotent second delete succeeds
	if _, err := DeleteGlobalLearningFile(home, ".agents/rules/gordon-persona.md"); err != nil {
		t.Fatalf("idempotent DeleteGlobalLearningFile failed: %v", err)
	}
	// Reject non-whitelisted path on delete
	if _, berr := DeleteGlobalLearningFile(home, "AGENTS.md"); berr == nil {
		t.Fatalf("expected delete rejection for AGENTS.md")
	}
}
