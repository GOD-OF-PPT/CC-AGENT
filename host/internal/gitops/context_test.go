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
