package gitops

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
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
	t.Parallel()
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

	// Verify .agents/task/ is excluded from git status (FR-GIT-02) and OS temp mirror is also written
	wsHandoffPath, tempHandoffPath, err := WriteHandoffPortable(wt1.WorktreePath, "t-101", "# handoff\ncontext")
	if err != nil {
		t.Fatalf("WriteHandoffPortable failed: %v", err)
	}
	if wsHandoffPath == "" || tempHandoffPath == "" {
		t.Fatalf("expected both workspace and OS temp handoff paths, got ws=%q temp=%q", wsHandoffPath, tempHandoffPath)
	}
	t.Cleanup(func() { _ = os.Remove(tempHandoffPath) })
	if !strings.HasPrefix(tempHandoffPath, filepath.Join(os.TempDir(), "cc-agent-handoffs")) {
		t.Fatalf("expected temp handoff inside OS temp dir, got %q", tempHandoffPath)
	}
	tempBytes, err := os.ReadFile(tempHandoffPath)
	if err != nil || string(tempBytes) != "# handoff\ncontext" {
		t.Fatalf("unexpected OS temp handoff content: err=%v body=%q", err, string(tempBytes))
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

func TestVerifyWorktreeCommandValidatesShellParsedArgs(t *testing.T) {
	for _, cmd := range []string{
		`git diff "--output=pwn.txt"`,
		`git diff --out"put=pwn.txt"`,
		`git diff \-\-output=pwn.txt`,
		`git log -n 1 '--output=pwn.txt'`,
		`git show HEAD --output=pwn.txt`,
		`pnpm --filter web exec rm -rf /`,
		`pnpm --filter web exec vitest run -u`,
		`pnpm --filter web exec tsc`,
		`pnpm --filter web run deploy`,
		`pnpm --filter=web install`,
	} {
		if matchesVerifyPrefix(cmd, nil) {
			t.Fatalf("expected parsed unsafe verification command to be rejected: %s", cmd)
		}
	}
	for _, cmd := range []string{
		`pnpm --filter web test`,
		`pnpm --filter=web run typecheck`,
		`pnpm --filter @cc-agent/cloud exec vitest run test/foo.test.ts`,
		`pnpm --filter @cc-agent/web exec tsc --noEmit`,
		`pnpm -F web build`,
		`git status`,
		`git show --stat HEAD`,
	} {
		if !matchesVerifyPrefix(cmd, nil) {
			t.Fatalf("expected safe verification command to be accepted: %s", cmd)
		}
	}

	repo := initTempRepo(t)
	for _, cmd := range []string{
		`git diff "--output=pwn.txt"`,
		`git diff --out"put=pwn.txt"`,
		`git diff \-\-output=pwn.txt`,
		`pnpm --filter web exec rm -rf /`,
	} {
		if res, err := VerifyWorktreeCommand(repo, cmd, nil, 10); err == nil || res != nil {
			t.Fatalf("VerifyWorktreeCommand accepted parsed unsafe command %q: res=%v err=%v", cmd, res, err)
		}
	}
}

func TestFinishWorktreeRefusesSubdirectoryAndUnregisteredCleanup(t *testing.T) {
	t.Parallel()
	repo := initTempRepo(t)
	sub := filepath.Join(repo, "packages", "sub")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sub, "tracked.txt"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(repo, "add", "-A"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(repo, "-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-m", "sub"); err != nil {
		t.Fatal(err)
	}

	// A clean project subdirectory is main_dir-like: discard must not delete it.
	res, err := FinishWorktree(repo, sub, "main", "main", "discard", "")
	if err != nil || res["cleaned"] != true {
		t.Fatalf("clean subdirectory discard failed: res=%v err=%v", res, err)
	}
	if info, err := os.Stat(sub); err != nil || !info.IsDir() {
		t.Fatalf("project subdirectory was removed by discard: info=%v err=%v", info, err)
	}

	// A dirty subdirectory containing a junction must fail closed and keep the junction untouched.
	shared := t.TempDir()
	if err := os.WriteFile(filepath.Join(shared, "sentinel"), []byte("shared"), 0o644); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(sub, "node_modules")
	if err := linkSharedDirectoryOS(shared, link); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sub, "dirty.txt"), []byte("uncommitted\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err = FinishWorktree(repo, sub, "main", "main", "discard", "")
	if err == nil || res != nil || !strings.Contains(err.Error(), "dirty main_dir") {
		t.Fatalf("dirty subdirectory discard was not refused: res=%v err=%v", res, err)
	}
	if _, err := os.Lstat(link); err != nil {
		t.Fatalf("junction inside subdirectory was detached: %v", err)
	}
	if data, err := os.ReadFile(filepath.Join(shared, "sentinel")); err != nil || string(data) != "shared" {
		t.Fatalf("junction target was modified: data=%q err=%v", string(data), err)
	}

	// An unregistered directory outside the repo is never removed.
	outside := filepath.Join(t.TempDir(), "candidate")
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "keep.txt"), []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	if res, err := FinishWorktree(repo, outside, "agent/candidate", "main", "discard", ""); err == nil || res != nil {
		t.Fatalf("unregistered external directory discard was accepted: res=%v err=%v", res, err)
	}
	if _, err := os.Stat(filepath.Join(outside, "keep.txt")); err != nil {
		t.Fatalf("unregistered directory contents were touched: %v", err)
	}
}

func TestVerifyWorktreeCommandTimeoutTerminatesChildAndReturns(t *testing.T) {
	// Intentionally non-parallel: this test asserts wall-clock process-tree teardown
	// latency (<=12s) and should not contend with 40+ parallel git-spawning tests on Windows.
	repo := initTempRepo(t)
	// The node child keeps stdout open indefinitely; killing only the outer shell
	// would leave cmd/sh.Wait blocked on the inherited pipe.
	scriptPath := filepath.Join(repo, "long-lived.js")
	if err := os.WriteFile(scriptPath, []byte("setInterval(function(){},50);\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	cmd := `node long-lived.js`
	start := time.Now()
	res, err := VerifyWorktreeCommand(repo, cmd, []string{"node long-lived.js"}, 5)
	if err != nil {
		t.Fatalf("VerifyWorktreeCommand returned unexpected error: %v", err)
	}
	if res["timedOut"] != true || res["ok"] != false {
		t.Fatalf("expected timedOut=true ok=false, got: %+v", res)
	}
	if elapsed := time.Since(start); elapsed > 12*time.Second {
		t.Fatalf("timeout waited too long for child process cleanup: %s", elapsed)
	}
}

func TestVerifyTailBufferBoundsMemoryAndKeepsTail(t *testing.T) {
	buf := &verifyTailBuffer{max: 12000}
	if _, err := buf.Write([]byte(strings.Repeat("a", 12000))); err != nil {
		t.Fatal(err)
	}
	if _, err := buf.Write([]byte("TAIL")); err != nil {
		t.Fatal(err)
	}
	if !buf.Truncated() {
		t.Fatal("expected buffer to report truncation")
	}
	out := buf.String()
	if len(out) != 12000 || !strings.HasSuffix(out, "TAIL") {
		t.Fatalf("unexpected ring buffer output: len=%d suffix=%q", len(out), out[len(out)-4:])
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

func TestFinishWorktreeMergePushDeployAndVerify(t *testing.T) {
	t.Parallel()
	repo := initTempRepo(t)
	bareOrigin := filepath.Join(t.TempDir(), "origin.git")
	if _, err := runGit(t.TempDir(), "init", "--bare", bareOrigin); err != nil {
		t.Fatalf("init bare origin failed: %v", err)
	}
	if _, err := runGit(repo, "remote", "add", "origin", bareOrigin); err != nil {
		t.Fatalf("add origin failed: %v", err)
	}
	if _, err := runGit(repo, "push", "-u", "origin", "main"); err != nil {
		t.Fatalf("initial push failed: %v", err)
	}

	wt, err := CreateWorktree(repo, "t-deploy-1", "main", "worktree")
	if err != nil {
		t.Fatalf("CreateWorktree failed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wt.WorktreePath, "ship.txt"), []byte("accepted\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 1. VerifyWorktreeCommand: safe command succeeds, injection & mutating commands are blocked
	vres, err := VerifyWorktreeCommand(wt.WorktreePath, "git status", nil, 30)
	if err != nil {
		t.Fatalf("expected git status verify to succeed, got: %v", err)
	}
	if vres["ok"] != true {
		t.Fatalf("expected ok=true, got: %+v", vres)
	}
	if _, err := VerifyWorktreeCommand(wt.WorktreePath, "git status && rm -rf /", nil, 30); err == nil {
		t.Fatalf("expected destructive command injection to be blocked")
	}
	if _, err := VerifyWorktreeCommand(wt.WorktreePath, "git push origin main", nil, 30); err == nil {
		t.Fatalf("expected git push inside verify command to be blocked")
	}
	if _, err := VerifyWorktreeCommand(wt.WorktreePath, "git status & echo pwned", nil, 30); err == nil {
		t.Fatalf("expected background & operator inside verify command to be blocked")
	}
	if _, err := VerifyWorktreeCommand(wt.WorktreePath, "git diff --output=pwn.txt", nil, 30); err == nil {
		t.Fatalf("expected git diff --output file write inside verify command to be blocked")
	}
	if _, err := VerifyWorktreeCommand(wt.WorktreePath, "git log -n 1 --output=pwn.txt", nil, 30); err == nil {
		t.Fatalf("expected git log --output file write inside verify command to be blocked")
	}
	if _, err := VerifyWorktreeCommand(wt.WorktreePath, "git -C . push origin main", []string{"git -C"}, 30); err == nil {
		t.Fatalf("expected git -C push inside verify command to be blocked even with allowlist")
	}

	// 2. Power guard blocks shutdown inside deployCommand
	if _, err := FinishWorktreeWithOptions(FinishWorktreeOptions{
		RepoPath:      repo,
		WorktreePath:  wt.WorktreePath,
		BranchName:    wt.BranchName,
		BaseBranch:    "main",
		Action:        "commit",
		CommitMessage: "feat: verified ship",
		DeployCommand: "shutdown -h now",
	}); err == nil {
		t.Fatalf("expected shutdown deploy command to be blocked by power guard")
	}

	// 3. Full merge_push_deploy commits, merges to main, pushes to origin, and runs deploy command
	res, err := FinishWorktreeWithOptions(FinishWorktreeOptions{
		RepoPath:      repo,
		WorktreePath:  wt.WorktreePath,
		BranchName:    wt.BranchName,
		BaseBranch:    "main",
		Action:        "merge_push_deploy",
		CommitMessage: "feat: verified ship",
		DeployCommand: "echo DEPLOY_OK_MARKER",
	})
	if err != nil {
		t.Fatalf("merge_push_deploy failed: %v", err)
	}
	if res["pushed"] != true || res["pushedBranch"] != "main" {
		t.Fatalf("expected pushed=true on main, got: %+v", res)
	}
	if res["deployed"] != true || !strings.Contains(res["deployOutput"].(string), "DEPLOY_OK_MARKER") {
		t.Fatalf("expected deployed=true with DEPLOY_OK_MARKER, got: %+v", res)
	}

	// Confirm bare origin remote received the merged commit
	originHead, err := runGit(bareOrigin, "rev-parse", "--short", "main")
	if err != nil {
		t.Fatalf("origin main rev-parse failed: %v", err)
	}
	localHead, err := runGit(repo, "rev-parse", "--short", "main")
	if err != nil {
		t.Fatalf("local main rev-parse failed: %v", err)
	}
	if originHead != localHead {
		t.Fatalf("expected origin main (%s) == local main (%s)", originHead, localHead)
	}
}

func TestReadFileAndListFilesBlockSymlinkEscape(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink test runs on unix")
	}
	base := t.TempDir()
	wt, outside := filepath.Join(base, "wt"), filepath.Join(base, "outside")
	if err := os.MkdirAll(wt, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("top-secret"), 0o600)
	_ = os.WriteFile(filepath.Join(wt, "inside.txt"), []byte("allowed"), 0o644)
	if err := os.Symlink(outside, filepath.Join(wt, "escape-dir")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(wt, "inside.txt"), filepath.Join(wt, "internal-link.txt")); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadFile(wt, "escape-dir/secret.txt"); err == nil {
		t.Fatal("expected ReadFile to reject symlink escaping worktree root")
	}
	if _, err := ListFiles(wt, "escape-dir"); err == nil {
		t.Fatal("expected ListFiles to reject symlink subPath escaping worktree root")
	}
	if res, err := ReadFile(wt, "internal-link.txt"); err != nil || res["content"] != "allowed" {
		t.Fatalf("expected internal symlink readable, got res=%+v err=%v", res, err)
	}
}

func TestFinishWorktreeDiscardRefusesDirtyMainDir(t *testing.T) {
	t.Parallel()
	repo := initTempRepo(t)
	if err := EnsureAgentsExclude(repo); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(repo, "hello.txt"), []byte("developer change\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	untracked := filepath.Join(repo, "keep-me.txt")
	if err := os.WriteFile(untracked, []byte("uncommitted\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	_, err := FinishWorktree(repo, repo, "main", "main", "discard", "")
	if err == nil || !strings.Contains(err.Error(), "dirty main_dir") {
		t.Fatalf("expected dirty main_dir discard to be refused, got %v", err)
	}

	tracked, err := os.ReadFile(filepath.Join(repo, "hello.txt"))
	if err != nil || string(tracked) != "developer change\n" {
		t.Fatalf("tracked change was modified after refused discard: err=%v content=%q", err, string(tracked))
	}
	untrackedBytes, err := os.ReadFile(untracked)
	if err != nil || string(untrackedBytes) != "uncommitted\n" {
		t.Fatalf("untracked change was removed after refused discard: err=%v content=%q", err, string(untrackedBytes))
	}
}

func TestWorktreeCleanupRefusesLockedRegistrationAndRetries(t *testing.T) {
	t.Parallel()
	repo := initTempRepo(t)
	wt, err := CreateWorktree(repo, "locked", "main", "worktree")
	if err != nil {
		t.Fatal(err)
	}
	finish := func(action string) (map[string]any, error) {
		return FinishWorktree(repo, wt.WorktreePath, wt.BranchName, "main", action, "")
	}
	if _, err := runGit(repo, "worktree", "lock", wt.WorktreePath); err != nil {
		t.Fatal(err)
	}
	if res, err := finish("guarded_discard"); err == nil || res != nil {
		t.Fatalf("locked worktree reported success: res=%v err=%v", res, err)
	}
	if _, err := os.Stat(filepath.Join(wt.WorktreePath, "hello.txt")); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(repo, "rev-parse", "--verify", wt.BranchName); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(repo, "worktree", "unlock", wt.WorktreePath); err != nil {
		t.Fatal(err)
	}
	for _, action := range []string{"guarded_discard", "guarded_discard_missing"} {
		res, err := finish(action)
		if err != nil || res["cleaned"] != true || res["action"] != "discard" {
			t.Fatalf("%s: res=%v err=%v", action, res, err)
		}
		if _, err := os.Lstat(wt.WorktreePath); !os.IsNotExist(err) {
			t.Fatalf("worktree still present: %v", err)
		}
		if branch, err := runGit(repo, "branch", "--list", wt.BranchName); err != nil || branch != "" {
			t.Fatalf("branch still present: %q, err=%v", branch, err)
		}
	}
}

func TestWorktreeGuardedDiscardMissingRequiresAbsenceAndCleansStaleRegistration(t *testing.T) {
	t.Parallel()
	repo := initTempRepo(t)
	wt, err := CreateWorktree(repo, "missing-retry", "main", "worktree")
	if err != nil {
		t.Fatal(err)
	}
	if res, err := FinishWorktree(repo, wt.WorktreePath, wt.BranchName, "main", "guarded_discard_missing", ""); err == nil || res != nil || !strings.Contains(err.Error(), "path still exists after removal") {
		t.Fatalf("guarded_discard_missing accepted existing directory: res=%v err=%v", res, err)
	}
	if _, err := os.Stat(filepath.Join(wt.WorktreePath, "hello.txt")); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(repo, "rev-parse", "--verify", wt.BranchName); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(wt.WorktreePath); err != nil {
		t.Fatal(err)
	}
	if res, err := FinishWorktree(repo, wt.WorktreePath, wt.BranchName, "main", "guarded_merge", ""); err == nil || res != nil || !strings.Contains(err.Error(), "worktree directory does not exist") {
		t.Fatalf("guarded_merge accepted missing worktree: res=%v err=%v", res, err)
	}
	if _, err := runGit(repo, "rev-parse", "--verify", wt.BranchName); err != nil {
		t.Fatal(err)
	}
	res, err := FinishWorktree(repo, wt.WorktreePath, wt.BranchName, "main", "guarded_discard", "")
	if err != nil || res["cleaned"] != true || res["action"] != "discard" {
		t.Fatalf("missing directory cleanup failed: res=%v err=%v", res, err)
	}
	if _, err := os.Lstat(wt.WorktreePath); !os.IsNotExist(err) {
		t.Fatalf("worktree path still present: %v", err)
	}
	if branch, err := runGit(repo, "branch", "--list", wt.BranchName); err != nil || branch != "" {
		t.Fatalf("branch still present: %q err=%v", branch, err)
	}
	if list, err := runGit(repo, "worktree", "list", "--porcelain"); err != nil || strings.Contains(list, filepath.Base(wt.WorktreePath)) {
		t.Fatalf("stale worktree registration still present: %q err=%v", list, err)
	}
}

func TestWorktreeMergeConflictPreservesMounts(t *testing.T) {
	t.Parallel()
	repo := initTempRepo(t)
	wt, err := CreateWorktree(repo, "conflict", "main", "worktree")
	if err != nil {
		t.Fatal(err)
	}
	if err := EnsureGitExcludes(wt.WorktreePath, []string{"node_modules"}); err != nil {
		t.Fatal(err)
	}
	shared := t.TempDir()
	link := filepath.Join(wt.WorktreePath, "node_modules")
	if err := linkSharedDirectoryOS(shared, link); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "hello.txt"), []byte("base\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(repo, "-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-am", "base"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wt.WorktreePath, "hello.txt"), []byte("candidate\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := FinishWorktree(repo, wt.WorktreePath, wt.BranchName, "main", "guarded_merge", "")
	if err == nil || res != nil || !strings.Contains(err.Error(), "CONFLICT") {
		t.Fatalf("expected merge conflict: res=%v err=%v", res, err)
	}
	if info, err := os.Lstat(link); err != nil || info.Mode()&(os.ModeSymlink|os.ModeIrregular) == 0 {
		t.Fatalf("candidate mount lost: %v, err=%v", info, err)
	}
}

func TestCreateWorktreeSyncRemoteBaselineStates(t *testing.T) {
	t.Parallel()
	base := t.TempDir()
	bareOrigin := filepath.Join(base, "origin.git")
	if _, err := runGit(base, "init", "--bare", bareOrigin); err != nil {
		t.Fatal(err)
	}

	cloneA := filepath.Join(base, "clone-a")
	if _, err := runGit(base, "clone", bareOrigin, cloneA); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(cloneA, "checkout", "-b", "main"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cloneA, "app.txt"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(cloneA, "add", "-A"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(cloneA, "-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-m", "v1"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(cloneA, "push", "-u", "origin", "main"); err != nil {
		t.Fatal(err)
	}

	cloneB := filepath.Join(base, "clone-b")
	if _, err := runGit(base, "clone", "-b", "main", bareOrigin, cloneB); err != nil {
		t.Fatal(err)
	}

	// 1. synced
	wtSynced, err := CreateWorktreeWithOptions(CreateWorktreeOptions{
		RepoPath:   cloneB,
		TaskID:     "sync-1",
		BaseBranch: "main",
		Mode:       "worktree",
		SyncRemote: true,
	}, nil)
	if err != nil {
		t.Fatalf("synced CreateWorktree failed: %v", err)
	}
	if wtSynced.BaselineSyncStatus != "synced" || wtSynced.BaselineHeadSha == "" {
		t.Fatalf("expected synced status with head sha, got %+v", wtSynced)
	}
	_, _ = FinishWorktree(cloneB, wtSynced.WorktreePath, wtSynced.BranchName, "main", "discard", "")

	// Push v2 from cloneA -> cloneB is clean & strictly behind -> fast_forwarded
	if err := os.WriteFile(filepath.Join(cloneA, "app.txt"), []byte("v2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(cloneA, "add", "-A"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(cloneA, "-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-m", "v2"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(cloneA, "push", "origin", "main"); err != nil {
		t.Fatal(err)
	}

	wtFF, err := CreateWorktreeWithOptions(CreateWorktreeOptions{
		RepoPath:   cloneB,
		TaskID:     "sync-ff",
		BaseBranch: "main",
		Mode:       "worktree",
		SyncRemote: true,
	}, nil)
	if err != nil {
		t.Fatalf("fast_forwarded CreateWorktree failed: %v", err)
	}
	if wtFF.BaselineSyncStatus != "fast_forwarded" || wtFF.BaselineRemoteAhead != 1 {
		t.Fatalf("expected fast_forwarded remoteAhead=1, got %+v", wtFF)
	}
	if body, _ := os.ReadFile(filepath.Join(wtFF.WorktreePath, "app.txt")); strings.ReplaceAll(string(body), "\r\n", "\n") != "v2\n" {
		t.Fatalf("expected v2 in fast-forwarded worktree, got %q", string(body))
	}
	_, _ = FinishWorktree(cloneB, wtFF.WorktreePath, wtFF.BranchName, "main", "discard", "")

	// Push v3 from cloneA while cloneB has uncommitted dirty edits -> branched_from_origin (main untouched!)
	if err := os.WriteFile(filepath.Join(cloneA, "app.txt"), []byte("v3\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(cloneA, "add", "-A"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(cloneA, "-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-m", "v3"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(cloneA, "push", "origin", "main"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cloneB, "app.txt"), []byte("local-dirty\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	wtDirty, err := CreateWorktreeWithOptions(CreateWorktreeOptions{
		RepoPath:   cloneB,
		TaskID:     "sync-dirty",
		BaseBranch: "main",
		Mode:       "worktree",
		SyncRemote: true,
	}, nil)
	if err != nil {
		t.Fatalf("dirty branched_from_origin CreateWorktree failed: %v", err)
	}
	if wtDirty.BaselineSyncStatus != "branched_from_origin" || wtDirty.BaselineRemoteAhead != 1 {
		t.Fatalf("expected branched_from_origin remoteAhead=1, got %+v", wtDirty)
	}
	if body, _ := os.ReadFile(filepath.Join(wtDirty.WorktreePath, "app.txt")); strings.ReplaceAll(string(body), "\r\n", "\n") != "v3\n" {
		t.Fatalf("expected worktree branched from origin/main (v3), got %q", string(body))
	}
	if mainBody, _ := os.ReadFile(filepath.Join(cloneB, "app.txt")); strings.ReplaceAll(string(mainBody), "\r\n", "\n") != "local-dirty\n" {
		t.Fatalf("dirty main working tree was clobbered: got %q", string(mainBody))
	}
	_, _ = FinishWorktree(cloneB, wtDirty.WorktreePath, wtDirty.BranchName, "main", "discard", "")

	// Commit local change on cloneB -> diverged (cloneB has local commit, origin has v3)
	if _, err := runGit(cloneB, "add", "-A"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(cloneB, "-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-m", "local-diverge"); err != nil {
		t.Fatal(err)
	}
	wtDiverged, err := CreateWorktreeWithOptions(CreateWorktreeOptions{
		RepoPath:   cloneB,
		TaskID:     "sync-diverged",
		BaseBranch: "main",
		Mode:       "worktree",
		SyncRemote: true,
	}, nil)
	if err != nil {
		t.Fatalf("diverged CreateWorktree failed: %v", err)
	}
	if wtDiverged.BaselineSyncStatus != "diverged" || wtDiverged.BaselineLocalAhead != 1 || wtDiverged.BaselineRemoteAhead != 1 {
		t.Fatalf("expected diverged (1 local / 1 remote), got %+v", wtDiverged)
	}
	_, _ = FinishWorktree(cloneB, wtDiverged.WorktreePath, wtDiverged.BranchName, "main", "discard", "")

	// Local ahead on cloneA (unpushed local commit) -> local_ahead
	if err := os.WriteFile(filepath.Join(cloneA, "local-only.txt"), []byte("ahead\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(cloneA, "add", "-A"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(cloneA, "-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-m", "local-ahead"); err != nil {
		t.Fatal(err)
	}
	wtAhead, err := CreateWorktreeWithOptions(CreateWorktreeOptions{
		RepoPath:   cloneA,
		TaskID:     "sync-ahead",
		BaseBranch: "main",
		Mode:       "worktree",
		SyncRemote: true,
	}, nil)
	if err != nil {
		t.Fatalf("local_ahead CreateWorktree failed: %v", err)
	}
	if wtAhead.BaselineSyncStatus != "local_ahead" || wtAhead.BaselineLocalAhead != 1 || wtAhead.BaselineRemoteAhead != 0 {
		t.Fatalf("expected local_ahead (1/0), got %+v", wtAhead)
	}
	_, _ = FinishWorktree(cloneA, wtAhead.WorktreePath, wtAhead.BranchName, "main", "discard", "")
}

func TestReadFileRejectsBinaryStoresAndPreservesTextAndImages(t *testing.T) {
	dir := t.TempDir()
	dbFile := filepath.Join(dir, "session.db")
	pbFile := filepath.Join(dir, "state.pb")
	rawBin := filepath.Join(dir, "opaque.dat")
	txtFile := filepath.Join(dir, "notes.txt")
	pngFile := filepath.Join(dir, "dot.png")

	sqliteHeader := append([]byte("SQLite format 3\x00"), make([]byte, 256)...)
	if err := os.WriteFile(dbFile, sqliteHeader, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pbFile, []byte{0x0a, 0x00, 0x12, 0x00, 0xff}, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(rawBin, sqliteHeader, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(txtFile, []byte("hello text\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pngFile, []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}, 0o644); err != nil {
		t.Fatal(err)
	}

	for _, rel := range []string{"session.db", "state.pb", "opaque.dat"} {
		if _, err := ReadFile(dir, rel); err == nil {
			t.Fatalf("expected ReadFile(%s) to reject binary file", rel)
		}
	}
	if res, err := ReadFile(dir, "notes.txt"); err != nil || res["content"] != "hello text\n" {
		t.Fatalf("expected ReadFile(notes.txt) to succeed, got err=%v res=%+v", err, res)
	}
	if res, err := ReadFile(dir, "dot.png"); err != nil || res["isBase64"] != true || res["mimeType"] != "image/png" {
		t.Fatalf("expected ReadFile(dot.png) image preview to succeed, got err=%v res=%+v", err, res)
	}
}
