package gitops

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func initTempRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	repo := filepath.Join(dir, "demo-repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(repo, "init", "-b", "main"); err != nil {
		// Fallback for older git without -b
		if _, err2 := runGit(repo, "init"); err2 != nil {
			t.Fatal(err2)
		}
		_, _ = runGit(repo, "checkout", "-b", "main")
	}
	if err := os.WriteFile(filepath.Join(repo, "hello.txt"), []byte("line1\nline2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(repo, "add", "-A"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(repo, "-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-m", "initial"); err != nil {
		t.Fatal(err)
	}
	return repo
}

func TestConcurrentWorktreesDiffAndMerge(t *testing.T) {
	repo := initTempRepo(t)

	// Create 3 isolated concurrent worktrees (S05 acceptance gate)
	wt1, err := CreateWorktree(repo, "t-101", "main", "worktree")
	if err != nil {
		t.Fatalf("CreateWorktree 1 failed: %v", err)
	}
	wt2, err := CreateWorktree(repo, "t-102", "main", "worktree")
	if err != nil {
		t.Fatalf("CreateWorktree 2 failed: %v", err)
	}
	wt3, err := CreateWorktree(repo, "t-103", "main", "worktree")
	if err != nil {
		t.Fatalf("CreateWorktree 3 failed: %v", err)
	}

	if wt1.WorktreePath == wt2.WorktreePath || wt2.WorktreePath == wt3.WorktreePath {
		t.Fatalf("worktree paths collided")
	}
	if wt1.BranchName != "agent/t-101" {
		t.Fatalf("expected branch agent/t-101, got %s", wt1.BranchName)
	}

	// Verify .agents/task/ is excluded from git status (FR-GIT-02)
	if _, err := WriteHandoff(wt1.WorktreePath, "# handoff\ncontext"); err != nil {
		t.Fatalf("WriteHandoff failed: %v", err)
	}
	statusOut, err := runGit(wt1.WorktreePath, "status", "--porcelain")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(statusOut, "handoff.md") {
		t.Fatalf(".agents/task/handoff.md leaked into git status: %q", statusOut)
	}

	// Modify tracked file + add untracked file in wt1 only
	if err := os.WriteFile(filepath.Join(wt1.WorktreePath, "hello.txt"), []byte("line1\nline2-edited\nline3\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wt1.WorktreePath, "new_feature.txt"), []byte("brand new\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Verify wt2 is unaffected
	wt2Diff, err := ComputeDiff(wt2.WorktreePath, "main")
	if err != nil {
		t.Fatal(err)
	}
	if len(wt2Diff.Files) != 0 {
		t.Fatalf("expected wt2 isolated with 0 diff files, got %d", len(wt2Diff.Files))
	}

	// Verify wt1 diff contains both edited and untracked files
	wt1Diff, err := ComputeDiff(wt1.WorktreePath, "main")
	if err != nil {
		t.Fatal(err)
	}
	if len(wt1Diff.Files) != 2 || wt1Diff.TotalAdditions < 3 {
		t.Fatalf("unexpected wt1 diff: %+v", wt1Diff)
	}

	// Verify read-only file listing & traversal guard
	if _, err := ReadFile(wt1.WorktreePath, "../escape.txt"); err == nil {
		t.Fatalf("expected traversal guard error")
	}
	fileObj, err := ReadFile(wt1.WorktreePath, "new_feature.txt")
	if err != nil || !strings.Contains(fileObj["content"].(string), "brand new") {
		t.Fatalf("unexpected ReadFile result: %v %+v", err, fileObj)
	}

	// Merge wt1 into main & discard wt2, wt3
	if _, err := FinishWorktree(repo, wt1.WorktreePath, wt1.BranchName, "main", "merge", "feat: add new feature"); err != nil {
		t.Fatalf("merge wt1 failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(repo, "new_feature.txt")); err != nil {
		t.Fatalf("merged file missing in main repo: %v", err)
	}

	if _, err := FinishWorktree(repo, wt2.WorktreePath, wt2.BranchName, "main", "discard", ""); err != nil {
		t.Fatalf("discard wt2 failed: %v", err)
	}
	if _, err := FinishWorktree(repo, wt3.WorktreePath, wt3.BranchName, "main", "discard", ""); err != nil {
		t.Fatalf("discard wt3 failed: %v", err)
	}
}

func TestCreateWorktreeNonGitFallback(t *testing.T) {
	plainDir := filepath.Join(t.TempDir(), "keyboard-logger")
	if err := os.MkdirAll(plainDir, 0o755); err != nil {
		t.Fatal(err)
	}

	wt, err := CreateWorktree(plainDir, "t-chat-1", "main", "worktree")
	if err != nil {
		t.Fatalf("expected non-git directory to fall back gracefully, got error: %v", err)
	}
	if wt.Mode != "main_dir" {
		t.Fatalf("expected Mode main_dir, got %q", wt.Mode)
	}
	if wt.WorktreePath != plainDir {
		t.Fatalf("expected WorktreePath %q, got %q", plainDir, wt.WorktreePath)
	}
	if wt.BranchName != "" {
		t.Fatalf("expected empty BranchName on non-git fallback, got %q", wt.BranchName)
	}
}
