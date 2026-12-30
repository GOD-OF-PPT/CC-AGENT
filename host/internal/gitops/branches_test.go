package gitops

import (
	"os"
	"path/filepath"
	"testing"
)

func TestListBranchesAndCheckpointWorktreeBase(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	repo := filepath.Join(tmp, "repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}

	mustGit := func(args ...string) {
		t.Helper()
		if _, err := runGit(repo, args...); err != nil {
			t.Fatalf("git %v failed: %v", args, err)
		}
	}

	mustGit("init", "-b", "main")
	mustGit("config", "user.email", "test@cc-agent.local")
	mustGit("config", "user.name", "Tester")
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("# demo\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit("add", ".")
	mustGit("commit", "-m", "initial")

	mustGit("checkout", "-b", "feat/alpha")
	if err := os.WriteFile(filepath.Join(repo, "alpha.txt"), []byte("a\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit("add", ".")
	mustGit("commit", "-m", "alpha")

	// Also verify ListBranches returns both branches and marks current
	res, err := ListBranches(repo, 50)
	if err != nil {
		t.Fatalf("ListBranches failed: %v", err)
	}
	if len(res.Branches) < 2 {
		t.Fatalf("expected at least 2 branches, got %+v", res.Branches)
	}
	foundCurrent := false
	foundMain := false
	for _, b := range res.Branches {
		if b.Name == "feat/alpha" && b.IsCurrent && !b.IsRemote {
			foundCurrent = true
		}
		if b.Name == "main" && !b.IsRemote {
			foundMain = true
		}
	}
	if !foundCurrent || !foundMain {
		t.Fatalf("missing expected branches in %+v", res.Branches)
	}

	// Verify a hidden checkpoint ref can serve as baseBranch for CreateWorktree (fork requirement)
	snap, err := CaptureCheckpoint(repo, "t-fork-src", 1, "turn 1")
	if err != nil {
		t.Fatalf("CaptureCheckpoint failed: %v", err)
	}
	wt, err := CreateWorktree(repo, "t-fork-dst", snap.RefName, "worktree")
	if err != nil {
		t.Fatalf("CreateWorktree from hidden checkpoint ref failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(wt.WorktreePath, "alpha.txt")); err != nil {
		t.Fatalf("expected forked worktree to contain alpha.txt: %v", err)
	}
}
