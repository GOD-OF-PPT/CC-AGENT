package gitops

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func TestWorktreeRootJunctionRejectedBeforeVerifyAndMerge(t *testing.T) {
	repo := initTempRepo(t)
	root := filepath.Join(t.TempDir(), "candidate")
	if err := linkSharedDirectoryOS(repo, root); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "dirty.txt"), []byte("preserve"), 0o644); err != nil {
		t.Fatal(err)
	}
	if res, err := VerifyWorktreeCommand(root, "git status", nil, 10); err == nil || res != nil || !strings.Contains(err.Error(), "root reparse point") {
		t.Fatalf("verify accepted junction root: res=%v err=%v", res, err)
	}
	for _, action := range []string{"guarded_check_root", "guarded_merge", "guarded_discard"} {
		res, err := FinishWorktree(repo, root, "agent/candidate", "main", action, "")
		if err == nil || res != nil || !strings.Contains(err.Error(), "root reparse point") {
			t.Fatalf("%s accepted junction root: res=%v err=%v", action, res, err)
		}
	}
	if status, err := runGit(repo, "status", "--porcelain"); err != nil || status != "?? dirty.txt" {
		t.Fatalf("root target changed: status=%q err=%v", status, err)
	}
	if _, err := os.Lstat(root); err != nil {
		t.Fatal(err)
	}
}

func TestWorktreeRootInspectionDistinguishesMissingFromErrors(t *testing.T) {
	repo := initTempRepo(t)
	for _, root := range []string{repo, filepath.Join(repo, "missing")} {
		res, err := FinishWorktree(repo, root, "agent/candidate", "main", "guarded_check_root", "")
		if err != nil || res["rootExists"] != (root == repo) {
			t.Fatalf("inspect %q: res=%v err=%v", root, res, err)
		}
	}
	if res, err := VerifyWorktreeCommand(filepath.Join(repo, "hello.txt"), "git status", nil, 10); err == nil || res != nil {
		t.Fatalf("verify accepted file as cwd: res=%v err=%v", res, err)
	}
	if res, err := FinishWorktree(repo, filepath.Join(repo, "hello.txt"), "agent/candidate", "main", "guarded_check_root", ""); err == nil || res != nil || !strings.Contains(err.Error(), "not a directory") {
		t.Fatalf("check_root accepted file as worktree root: res=%v err=%v", res, err)
	}
}

func TestWorktreeLockedJunctionFailsClosed(t *testing.T) {
	t.Parallel()
	for _, action := range []string{"guarded_discard", "guarded_merge", "guarded_merge_and_push", "guarded_merge_push_deploy"} {
		action := action
		t.Run(action, func(t *testing.T) {
			t.Parallel()
			repo := initTempRepo(t)
			wt, err := CreateWorktree(repo, "junction", "main", "worktree")
			if err != nil {
				t.Fatal(err)
			}
			if err := EnsureGitExcludes(wt.WorktreePath, []string{"node_modules"}); err != nil {
				t.Fatal(err)
			}
			shared := t.TempDir()
			sentinel := filepath.Join(shared, "sentinel")
			if err := os.WriteFile(sentinel, []byte("shared"), 0o644); err != nil {
				t.Fatal(err)
			}
			dir := filepath.Join(wt.WorktreePath, "node_modules", "nested")
			if err := os.MkdirAll(dir, 0o755); err != nil {
				t.Fatal(err)
			}
			link := filepath.Join(dir, "pkg")
			if err := linkSharedDirectoryOS(shared, link); err != nil {
				t.Fatal(err)
			}
			path, err := windows.UTF16PtrFromString(link)
			if err != nil {
				t.Fatal(err)
			}
			// Open the junction itself without FILE_SHARE_DELETE.
			handle, err := windows.CreateFile(path, windows.GENERIC_READ, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE,
				nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
			if err != nil {
				t.Fatal(err)
			}
			finish := func() (map[string]any, error) {
				return FinishWorktree(repo, wt.WorktreePath, wt.BranchName, "main", action, "")
			}
			res, err := finish()
			if closeErr := windows.CloseHandle(handle); closeErr != nil {
				t.Fatal(closeErr)
			}
			if err == nil || res != nil || !strings.Contains(err.Error(), "worktree cleanup blocked") {
				t.Fatalf("locked junction: res=%v err=%v", res, err)
			}
			if _, err := os.Lstat(link); err != nil {
				t.Fatal(err)
			}
			if _, err := runGit(repo, "rev-parse", "--verify", wt.BranchName); err != nil {
				t.Fatal(err)
			}
			res, err = finish()
			if err != nil || res["cleaned"] != true {
				t.Fatalf("retry: res=%v err=%v", res, err)
			}
			if data, err := os.ReadFile(sentinel); err != nil || string(data) != "shared" {
				t.Fatalf("shared file lost: %q err=%v", data, err)
			}
		})
	}
}
