package gitops

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func initTestRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if _, err := runGitWithEnv(dir, nil, "init", "-b", "main"); err != nil {
		// Older git fallback
		if _, err2 := runGitWithEnv(dir, nil, "init"); err2 != nil {
			t.Fatalf("git init: %v / %v", err, err2)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("# Demo\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "app.txt"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitWithEnv(dir, nil, "add", "-A"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitWithEnv(dir, nil, "commit", "-m", "initial commit"); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestCaptureCheckpointZeroTouchHeadAndStatus(t *testing.T) {
	t.Parallel()
	repo := initTestRepo(t)

	// Create a mix of staged, unstaged, and untracked changes to simulate a live developer workspace
	if err := os.WriteFile(filepath.Join(repo, "staged.txt"), []byte("staged content\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(repo, "add", "staged.txt"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "app.txt"), []byte("v1-modified\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "untracked.txt"), []byte("hello untracked\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	logBefore, err := runGit(repo, "log", "-1", "--format=%H %s")
	if err != nil {
		t.Fatal(err)
	}
	statusBefore, err := runGit(repo, "status", "--porcelain")
	if err != nil {
		t.Fatal(err)
	}

	snap, err := CaptureCheckpoint(repo, "tsk_zero_touch", 1, "turn 1")
	if err != nil {
		t.Fatalf("CaptureCheckpoint failed: %v", err)
	}
	if snap.RefName != "refs/cc-agent/checkpoints/tsk_zero_touch/1" {
		t.Fatalf("unexpected refName: %s", snap.RefName)
	}
	if snap.Clean {
		t.Fatalf("expected dirty snapshot, got clean=true")
	}
	if len(snap.AuthoredFiles) != 3 {
		t.Fatalf("expected 3 authored files, got %v", snap.AuthoredFiles)
	}

	// Verify ZERO mutation to git log and git status (including real user index!)
	logAfter, err := runGit(repo, "log", "-1", "--format=%H %s")
	if err != nil {
		t.Fatal(err)
	}
	statusAfter, err := runGit(repo, "status", "--porcelain")
	if err != nil {
		t.Fatal(err)
	}
	if logBefore != logAfter {
		t.Fatalf("HEAD log changed! before=%q after=%q", logBefore, logAfter)
	}
	if statusBefore != statusAfter {
		t.Fatalf("git status changed! before=%q after=%q", statusBefore, statusAfter)
	}
}

func TestCheckpointDiffExternalNoiseAndAtomicRewind(t *testing.T) {
	t.Parallel()
	repo := initTestRepo(t)

	// Add .gitignore for node_modules and write an ignored file + .agents/task/handoff.md
	if err := os.WriteFile(filepath.Join(repo, ".gitignore"), []byte("node_modules/\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitWithEnv(repo, nil, "add", ".gitignore"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitWithEnv(repo, nil, "commit", "-m", "add gitignore"); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(repo, "node_modules", "pkg"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "node_modules", "pkg", "index.js"), []byte("keep-me"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := WriteHandoff(repo, "# keep handoff"); err != nil {
		t.Fatal(err)
	}

	// Turn 0 baseline
	snap0, err := CaptureCheckpoint(repo, "tsk_rewind", 0, "baseline")
	if err != nil {
		t.Fatal(err)
	}
	if !snap0.Clean {
		t.Fatalf("expected clean baseline")
	}

	// Turn 1 edits app.txt
	if err := os.WriteFile(filepath.Join(repo, "app.txt"), []byte("v2-turn1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	snap1, err := CaptureCheckpoint(repo, "tsk_rewind", 1, "turn 1")
	if err != nil {
		t.Fatal(err)
	}

	// Simulate an external commit (like git pull) touching external.txt, plus Turn 2 edits app.txt & creates extra.txt
	if err := os.WriteFile(filepath.Join(repo, "external.txt"), []byte("from-pull\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitWithEnv(repo, nil, "add", "external.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitWithEnv(repo, nil, "commit", "-m", "external pull commit"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "app.txt"), []byte("v3-turn2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "extra.txt"), []byte("turn2-new-file\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	snap2, err := CaptureCheckpoint(repo, "tsk_rewind", 2, "turn 2")
	if err != nil {
		t.Fatal(err)
	}
	// external.txt came solely from external commit and matches HEAD; authoredFiles must exclude it!
	for _, f := range snap2.AuthoredFiles {
		if f == "external.txt" {
			t.Fatalf("external pull file should not be listed in turn authoredFiles: %v", snap2.AuthoredFiles)
		}
	}
	joined := strings.Join(snap2.AuthoredFiles, ",")
	if !strings.Contains(joined, "app.txt") || !strings.Contains(joined, "extra.txt") {
		t.Fatalf("expected app.txt and extra.txt in authoredFiles, got %v", snap2.AuthoredFiles)
	}

	// Diff between turn 1 and turn 2
	diffRes, err := DiffCheckpoint(repo, snap1.RefName, snap2.RefName)
	if err != nil {
		t.Fatalf("DiffCheckpoint failed: %v", err)
	}
	if diffRes.TotalAdditions == 0 {
		t.Fatalf("expected non-zero diff additions between turn 1 and turn 2")
	}

	// Rewind back to turn 1
	if _, err := RewindCheckpoint(repo, snap1.RefName); err != nil {
		t.Fatalf("RewindCheckpoint failed: %v", err)
	}

	appContent, err := os.ReadFile(filepath.Join(repo, "app.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.ReplaceAll(string(appContent), "\r\n", "\n") != "v2-turn1\n" {
		t.Fatalf("expected app.txt to revert to v2-turn1, got %q", string(appContent))
	}
	if _, err := os.Stat(filepath.Join(repo, "extra.txt")); !os.IsNotExist(err) {
		t.Fatalf("expected extra.txt created in turn 2 to be removed on rewind")
	}
	// Ignored node_modules & .agents/task/handoff.md must survive rewind intact
	if _, err := os.Stat(filepath.Join(repo, "node_modules", "pkg", "index.js")); err != nil {
		t.Fatalf("ignored node_modules should survive rewind: %v", err)
	}
	if _, err := os.Stat(filepath.Join(repo, ".agents", "task", "handoff.md")); err != nil {
		t.Fatalf(".agents/task/handoff.md should survive rewind: %v", err)
	}
}
