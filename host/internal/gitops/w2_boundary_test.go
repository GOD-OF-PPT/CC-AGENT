package gitops

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestWorktreeCleanupAbortsWhenMissingDirectoryReappears(t *testing.T) {
	wt := filepath.Join(t.TempDir(), "reappeared-worktree")

	existed, err := detachWorktreeReparsePointsChecked(wt)
	if err != nil || existed {
		t.Fatalf("expected missing root before detach, got existed=%v err=%v", existed, err)
	}
	if info, err := inspectCleanupWorktreeRoot(wt, existed); err != nil || info != nil {
		t.Fatalf("expected absent root to remain absent, got info=%v err=%v", info, err)
	}

	if err := os.MkdirAll(wt, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := inspectCleanupWorktreeRoot(wt, false); err == nil || !strings.Contains(err.Error(), "reappeared") {
		t.Fatalf("expected cleanup to abort when a missing directory reappears, got %v", err)
	}
	if st, statErr := os.Stat(wt); statErr != nil || !st.IsDir() {
		t.Fatalf("reappeared directory must be preserved for safety, stat=%v err=%v", st, statErr)
	}
	if info, err := inspectCleanupWorktreeRoot(wt, true); err != nil || info == nil || !info.IsDir() {
		t.Fatalf("expected normally existing root to pass cleanup inspection, info=%v err=%v", info, err)
	}
}

func TestWriteLearningFileRetryRepairsMissingOrStaleDerivedFiles(t *testing.T) {
	tmp := t.TempDir()
	agents := "# CC-AGENT Rules\n- Always verify boundaries.\n"
	if _, err := WriteLearningFile(tmp, "AGENTS.md", agents, nil); err != nil {
		t.Fatalf("initial WriteLearningFile failed: %v", err)
	}

	// Simulate one derived write failing after AGENTS.md changed.
	if err := os.Remove(filepath.Join(tmp, "GEMINI.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(tmp, "GEMINI.md"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := WriteLearningFile(tmp, "AGENTS.md", "# CC-AGENT Rules\n- Retry convergence.\n", nil); err == nil {
		t.Fatal("expected derived sync failure when GEMINI.md is a directory")
	}
	if raw, err := os.ReadFile(filepath.Join(tmp, "AGENTS.md")); err != nil || !strings.Contains(string(raw), "Retry convergence.") {
		t.Fatalf("AGENTS.md was not updated before derived failure: %q err=%v", string(raw), err)
	}
	if err := os.Remove(filepath.Join(tmp, "GEMINI.md")); err != nil {
		t.Fatal(err)
	}

	// Retry with the same AGENTS.md content: only the missing/stale derived file is filled.
	res, err := WriteLearningFile(tmp, "AGENTS.md", "# CC-AGENT Rules\n- Retry convergence.\n", nil)
	if err != nil {
		t.Fatalf("retry WriteLearningFile failed: %v", err)
	}
	if len(res.SyncedFiles) != 1 || res.SyncedFiles[0] != "GEMINI.md" {
		t.Fatalf("retry should only rewrite stale/missing derived targets, got %+v", res.SyncedFiles)
	}
	rawGemini, err := os.ReadFile(filepath.Join(tmp, "GEMINI.md"))
	if err != nil || !strings.Contains(string(rawGemini), "AGENTS.md") {
		t.Fatalf("GEMINI.md was not repaired: %q err=%v", string(rawGemini), err)
	}

	// Stale CLAUDE.md and deleted GEMINI.md are both repaired on a later reconciliation pass.
	if err := os.WriteFile(filepath.Join(tmp, "CLAUDE.md"), []byte("stale\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(tmp, "GEMINI.md")); err != nil {
		t.Fatal(err)
	}
	reconcile, err := WriteLearningFile(tmp, "AGENTS.md", "# CC-AGENT Rules\n- Retry convergence.\n", nil)
	if err != nil {
		t.Fatalf("reconcile WriteLearningFile failed: %v", err)
	}
	if len(reconcile.SyncedFiles) != 2 {
		t.Fatalf("expected both stale/missing derived files to be repaired, got %+v", reconcile.SyncedFiles)
	}
	rawClaude, err := os.ReadFile(filepath.Join(tmp, "CLAUDE.md"))
	if err != nil || !strings.Contains(string(rawClaude), "Retry convergence.") {
		t.Fatalf("CLAUDE.md was not repaired: %q err=%v", string(rawClaude), err)
	}
}
