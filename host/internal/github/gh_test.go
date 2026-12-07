package github

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"

	"cc-agent/host/internal/gitops"
	"cc-agent/host/internal/protocol"
)

func writeMockGh(t *testing.T, dir string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		p := filepath.Join(dir, "mock-gh.cmd")
		script := `@echo off
if "%1"=="repo" if "%2"=="list" (
  echo [{"name":"demo-repo","nameWithOwner":"owner/demo-repo","description":"Demo","url":"https://github.com/owner/demo-repo","sshUrl":"git@github.com:owner/demo-repo.git","defaultBranchRef":{"name":"main"},"isPrivate":true,"updatedAt":"2026-12-07T10:00:00Z"}]
  exit /b 0
)
if "%1"=="pr" if "%2"=="create" (
  echo https://github.com/owner/demo-repo/pull/7
  exit /b 0
)
exit /b 1
`
		if err := os.WriteFile(p, []byte(script), 0o755); err != nil {
			t.Fatalf("write mock-gh.cmd: %v", err)
		}
		return p
	}

	p := filepath.Join(dir, "mock-gh.sh")
	script := `#!/bin/sh
if [ "$1" = "repo" ] && [ "$2" = "list" ]; then
  echo '[{"name":"demo-repo","nameWithOwner":"owner/demo-repo","description":"Demo","url":"https://github.com/owner/demo-repo","sshUrl":"git@github.com:owner/demo-repo.git","defaultBranchRef":{"name":"main"},"isPrivate":true,"updatedAt":"2026-12-07T10:00:00Z"}]'
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "create" ]; then
  echo 'https://github.com/owner/demo-repo/pull/7'
  exit 0
fi
exit 1
`
	if err := os.WriteFile(p, []byte(script), 0o755); err != nil {
		t.Fatalf("write mock-gh.sh: %v", err)
	}
	return p
}

func runGitTest(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
}

func TestListCloneAndCreatePR(t *testing.T) {
	tmp := t.TempDir()
	mockGh := writeMockGh(t, tmp)
	t.Setenv("CC_BIN_GH", mockGh)

	ctx := context.Background()

	// 1. ListRepos
	repos, err := ListRepos(ctx, 10)
	if err != nil {
		t.Fatalf("ListRepos: %v", err)
	}
	if len(repos) != 1 || repos[0].NameWithOwner != "owner/demo-repo" || repos[0].DefaultBranch != "main" {
		t.Fatalf("unexpected repos: %+v", repos)
	}

	// 2. Reject path traversal on CloneRepo
	if _, err := CloneRepo(ctx, protocol.GhRepoCloneCommand{
		NameWithOwner: "owner/evil",
		RepoName:      "../evil",
		CloneUrl:      "file:///nonexistent",
	}, filepath.Join(tmp, "githome")); err == nil {
		t.Fatalf("expected path traversal rejection")
	}

	// 3. Create bare origin + seed commit, then CloneRepo into managed cloneRoot
	bareDir := filepath.Join(tmp, "origin.git")
	seedDir := filepath.Join(tmp, "seed")
	cloneRoot := filepath.Join(tmp, "githome")
	_ = os.MkdirAll(bareDir, 0o755)
	_ = os.MkdirAll(seedDir, 0o755)

	runGitTest(t, bareDir, "init", "--bare", "-b", "main")
	runGitTest(t, seedDir, "init", "-b", "main")
	runGitTest(t, seedDir, "config", "user.email", "test@cc-agent.local")
	runGitTest(t, seedDir, "config", "user.name", "Test")
	_ = os.WriteFile(filepath.Join(seedDir, "README.md"), []byte("# Demo\n"), 0o644)
	runGitTest(t, seedDir, "add", ".")
	runGitTest(t, seedDir, "commit", "-m", "init")
	runGitTest(t, seedDir, "remote", "add", "origin", bareDir)
	runGitTest(t, seedDir, "push", "-u", "origin", "main")

	cloned, err := CloneRepo(ctx, protocol.GhRepoCloneCommand{
		NameWithOwner: "owner/demo-repo",
		RepoName:      "demo-repo",
		CloneUrl:      bareDir,
	}, cloneRoot)
	if err != nil {
		t.Fatalf("CloneRepo: %v", err)
	}
	if cloned.DefaultBranch != "main" {
		t.Fatalf("expected defaultBranch main, got %s", cloned.DefaultBranch)
	}

	// 4. Create task worktree, modify file, push & create PR
	wt, err := gitops.CreateWorktree(cloned.RepoPath, "t-pr1", "main", "worktree")
	if err != nil {
		t.Fatalf("CreateWorktree: %v", err)
	}
	_ = os.WriteFile(filepath.Join(wt.WorktreePath, "feature.txt"), []byte("hello pr\n"), 0o644)

	pr, err := CreatePR(ctx, protocol.GhPrCreateCommand{
		WorktreePath:  wt.WorktreePath,
		BranchName:    wt.BranchName,
		BaseBranch:    "main",
		Title:         "feat: add feature",
		Body:          "Automated PR test",
		CommitMessage: "feat: add feature.txt",
		GithubRepo:    "owner/demo-repo",
	})
	if err != nil {
		t.Fatalf("CreatePR: %v", err)
	}
	if pr.Number != 7 || pr.URL != "https://github.com/owner/demo-repo/pull/7" {
		t.Fatalf("unexpected PR result: %+v", pr)
	}
}
