package gitops

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestComputeDiffRejectsInvalidWorktrees(t *testing.T) {
	t.Parallel()
	repo := initTestRepo(t)
	for _, dir := range []string{"", t.TempDir(), filepath.Join(repo, "missing")} {
		if diff, err := ComputeDiff(dir, ""); err == nil {
			t.Fatalf("expected worktree error for %q, got %+v", dir, diff)
		}
		if snap, err := CaptureCheckpoint(dir, "invalid", 0, ""); err == nil {
			t.Fatalf("expected checkpoint worktree error for %q, got %+v", dir, snap)
		}
	}
	broken := filepath.Join(repo, "broken")
	if err := os.Mkdir(broken, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(broken, ".git"), []byte("gitdir: missing\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := ComputeDiff(broken, ""); err == nil {
		t.Fatal("expected broken gitdir error")
	}
	if snap, err := CaptureCheckpoint(broken, "invalid", 0, ""); err == nil {
		t.Fatalf("expected broken gitdir checkpoint error, got %+v", snap)
	}
	if err := os.WriteFile(filepath.Join(repo, ".git", "HEAD"), []byte("ref: refs/heads/missing\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := ComputeDiff(repo, ""); err == nil {
		t.Fatal("expected invalid HEAD error")
	}
	if snap, err := CaptureCheckpoint(repo, "invalid", 0, ""); err == nil {
		t.Fatalf("expected invalid HEAD checkpoint error, got %+v", snap)
	}
	if diff, err := DiffCheckpoint(repo, "refs/cc-agent/checkpoints/missing/0", ""); err == nil {
		t.Fatalf("expected missing checkpoint ref error, got %+v", diff)
	}
}

func TestComputeDiffCleanAndBaseBranchErrors(t *testing.T) {
	t.Parallel()
	repo := initTestRepo(t)
	sub := filepath.Join(repo, "sub")
	if err := os.Mkdir(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := ComputeDiff(sub, ""); err == nil {
		t.Fatal("expected nested directory to be rejected as worktree root")
	}
	clean, err := ComputeDiff(repo, "")
	if err != nil || len(clean.Files) != 0 || clean.TotalAdditions != 0 || clean.TotalDeletions != 0 {
		t.Fatalf("expected clean empty diff, got %+v, %v", clean, err)
	}
	if err := os.WriteFile(filepath.Join(repo, ".gitignore"), []byte("ignored.log\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitWithEnv(repo, nil, "add", ".gitignore"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitWithEnv(repo, nil, "commit", "-m", "ignore scratch logs"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "ignored.log"), []byte("noise\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	ignored, err := ComputeDiff(repo, "")
	if err != nil || len(ignored.Files) != 0 {
		t.Fatalf("expected ignored untracked file to keep diff empty, got %+v, %v", ignored, err)
	}
	if _, err := ComputeDiff(repo, "no-such-base-branch"); err == nil {
		t.Fatal("expected missing baseBranch to fail")
	}
	if err := os.WriteFile(filepath.Join(repo, ".git", "index"), []byte("corrupt"), 0o644); err != nil {
		t.Fatal(err)
	}
	if diff, err := ComputeDiff(repo, ""); err == nil {
		t.Fatalf("expected corrupt index ls-files error, got %+v", diff)
	}
}

func TestUnifiedDiffHeaderVariantsAndProtectedPaths(t *testing.T) {
	patch := strings.Join([]string{
		"diff --git a/scripts/run tool.sh b/scripts/run tool.sh",
		"old mode 100644",
		"new mode 100755",
		"diff --git a/dir b/file.bin b/dir b/file.bin",
		"index 1111111..2222222 100644",
		"GIT binary patch",
		"literal 4",
		"diff --git a/new notes.txt b/new notes.txt",
		"new file mode 100644",
		"--- /dev/null",
		"+++ b/new notes.txt",
		"@@ -0,0 +1,2 @@",
		"+first",
		"+second",
		"diff --git a/.env.local b/.env.local",
		"--- a/.env.local",
		"+++ b/.env.local",
		"@@ -1 +1 @@",
		"-SECRET=1",
		"+SECRET=2",
		"diff --git a/.env.example b/.env.example",
		"--- a/.env.example",
		"+++ b/.env.example",
		"@@ -1 +1 @@",
		"-EXAMPLE=1",
		"+EXAMPLE=2",
		"diff --git a/secrets.json b/secrets.json",
		"new file mode 100644",
		"--- /dev/null",
		"+++ b/secrets.json",
		"@@ -0,0 +1 @@",
		"+{}",
		"diff --git a/rename me.txt b/重命名 后.txt",
		"similarity index 100%",
		"rename from rename me.txt",
		"rename to 重命名 后.txt",
	}, "\n")
	files := parseUnifiedDiff(patch)
	if len(files) != 5 {
		t.Fatalf("unexpected parsed files: %+v", files)
	}
	if files[0].Path != "scripts/run tool.sh" || files[0].Status != "modified" || len(files[0].Lines) != 0 {
		t.Fatalf("unexpected mode-only file: %+v", files[0])
	}
	if files[1].Path != "dir b/file.bin" || len(files[1].Lines) != 0 {
		t.Fatalf("unexpected binary file: %+v", files[1])
	}
	if files[2].Path != "new notes.txt" || files[2].Status != "added" ||
		files[2].Additions != 2 || len(files[2].Lines) != 3 ||
		files[2].Lines[1].Kind != "add" || files[2].Lines[1].NewLine != 1 ||
		files[2].Lines[2].NewLine != 2 {
		t.Fatalf("unexpected added file: %+v", files[2])
	}
	if files[3].Path != ".env.example" || files[3].Additions != 1 || files[3].Deletions != 1 ||
		len(files[3].Lines) != 3 || files[3].Lines[1].OldLine != 1 || files[3].Lines[2].NewLine != 1 {
		t.Fatalf("unexpected template file: %+v", files[3])
	}
	if files[4].Path != "重命名 后.txt" || len(files[4].Lines) != 0 {
		t.Fatalf("unexpected renamed file: %+v", files[4])
	}
}

func TestUnifiedDiffQuotedPathsAndHunkBody(t *testing.T) {
	patch := `diff --git "a/\344\270\255 \"ok\".txt" "b/\344\270\255 \"ok\".txt"
--- "a/\344\270\255 \"ok\".txt"
+++ "b/\344\270\255 \"ok\".txt"
@@ -4,2 +7,2 @@ section -200 +300
--- old
+++ new
 `
	files := parseUnifiedDiff(patch)
	if len(files) != 1 || files[0].Path != `中 "ok".txt` || len(files[0].Lines) != 4 {
		t.Fatalf("unexpected patch: %+v", files)
	}
	lines := files[0].Lines
	if lines[1].OldLine != 4 || lines[1].Text != "-- old" || lines[2].NewLine != 7 || lines[2].Text != "++ new" ||
		lines[3].Kind != "ctx" || lines[3].OldLine != 5 || lines[3].NewLine != 8 || lines[3].Text != "" {
		t.Fatalf("unexpected hunk: %+v", lines)
	}
}

func TestDiffCheckpointAndRewindPreservePaths(t *testing.T) {
	t.Parallel()
	repo := initTestRepo(t)
	write := func(name, content string) {
		t.Helper()
		full := filepath.Join(repo, name)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	tracked, added := " 中文 文件.txt", "新 文件.txt"
	if runtime.GOOS != "windows" {
		tracked += " "
		added += " \t\n "
	}
	const handoff = ".agents/task/临时 文件.md"
	write(tracked, "one\n")
	write(handoff, "keep\n")
	if _, err := runGitWithEnv(repo, nil, "add", "-f", "--", tracked, handoff); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitWithEnv(repo, nil, "commit", "-m", "baseline"); err != nil {
		t.Fatal(err)
	}
	base, err := CaptureCheckpoint(repo, "paths", 0, "")
	if err != nil {
		t.Fatal(err)
	}
	paths, err := treePaths(repo, base.TreeSha)
	if err != nil || strings.Contains(strings.Join(paths, "|"), handoff) {
		t.Fatalf("handoff in baseline tree: %q, %v", paths, err)
	}
	write(tracked, "two\n")
	write(added, "new\n")
	write(handoff, "keep updated\n")
	check := func(diff *DiffResult, err error) {
		t.Helper()
		if err != nil || len(diff.Files) != 2 || diff.Files[0].Path != tracked || diff.Files[1].Path != added ||
			diff.TotalAdditions != 2 || diff.TotalDeletions != 1 {
			t.Fatalf("unexpected diff: %+v, %v", diff, err)
		}
	}
	check(ComputeDiff(repo, ""))
	next, err := CaptureCheckpoint(repo, "paths", 1, "")
	if err != nil || strings.Join(next.AuthoredFiles, "|") != tracked+"|"+added {
		t.Fatalf("unexpected snapshot: %+v, %v", next, err)
	}
	check(DiffCheckpoint(repo, base.RefName, next.RefName))
	if _, err := RewindCheckpoint(repo, base.RefName); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(repo, added)); !os.IsNotExist(err) {
		t.Fatalf("added file survived rewind: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(repo, tracked)); err != nil || strings.ReplaceAll(string(got), "\r\n", "\n") != "one\n" {
		t.Fatalf("tracked file not restored: %q, %v", got, err)
	}
	if got, err := os.ReadFile(filepath.Join(repo, handoff)); err != nil || string(got) != "keep updated\n" {
		t.Fatalf("handoff changed on rewind: %q, %v", got, err)
	}
}

func TestDiffGuardsCredentialsAndLinks(t *testing.T) {
	t.Parallel()
	repo := initTestRepo(t)
	for _, name := range []string{".env.local", ".env.example", "secrets.json"} {
		if err := os.WriteFile(filepath.Join(repo, name), []byte("fixture\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "outside.txt"), []byte("outside\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for name, target := range map[string]string{
		"outside-link": filepath.Join(outside, "outside.txt"),
		"inside-link":  filepath.Join(repo, ".env.local"),
		"escape-dir":   outside,
	} {
		if err := os.Symlink(target, filepath.Join(repo, name)); err != nil {
			if runtime.GOOS != "windows" {
				t.Fatal(err)
			}
			t.Logf("Windows symlink unavailable for %s: %v", name, err)
		}
	}
	diff, err := ComputeDiff(repo, "")
	if err != nil || len(diff.Files) != 1 || diff.Files[0].Path != ".env.example" {
		t.Fatalf("unexpected preview: %+v, %v", diff, err)
	}
	snap, err := CaptureCheckpoint(repo, "guard", 1, "")
	if err != nil || strings.Join(snap.AuthoredFiles, "|") != ".env.example" {
		t.Fatalf("unexpected snapshot: %+v, %v", snap, err)
	}
	if _, err := RewindCheckpoint(repo, snap.RefName); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(repo, ".env.local")); err != nil {
		t.Fatalf("credential fixture removed: %v", err)
	}
}

func TestDiffGuardsSensitiveWorktreeRoot(t *testing.T) {
	t.Parallel()
	repo := filepath.Join(t.TempDir(), ".ssh")
	if err := os.Mkdir(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitWithEnv(repo, nil, "init"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitWithEnv(repo, nil, "commit", "--allow-empty", "-m", "baseline"); err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(repo, "config")
	if err := os.WriteFile(config, []byte("fixture\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	diff, err := ComputeDiff(repo, "")
	if err != nil || len(diff.Files) != 0 {
		t.Fatalf("unexpected sensitive-root diff: %+v, %v", diff, err)
	}
	snap, err := CaptureCheckpoint(repo, "sensitive-root", 0, "")
	if err != nil || len(snap.AuthoredFiles) != 0 {
		t.Fatalf("unexpected sensitive-root snapshot: %+v, %v", snap, err)
	}
	if _, err := RewindCheckpoint(repo, snap.RefName); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(config); err != nil {
		t.Fatalf("config removed by rewind: %v", err)
	}
}

func TestCheckpointRenamePathsAreNulDelimited(t *testing.T) {
	t.Parallel()
	repo := initTestRepo(t)
	if _, err := runGitWithEnv(repo, nil, "config", "diff.renames", "true"); err != nil {
		t.Fatal(err)
	}
	oldName := "旧 名字.txt"
	newName := "新 名字.txt"
	if err := os.WriteFile(filepath.Join(repo, oldName), []byte("line one\nline two\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitWithEnv(repo, nil, "add", "--", oldName); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitWithEnv(repo, nil, "commit", "-m", "add rename source"); err != nil {
		t.Fatal(err)
	}
	base, err := CaptureCheckpoint(repo, "rename", 0, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := runGitWithEnv(repo, nil, "mv", oldName, newName); err != nil {
		t.Fatal(err)
	}
	diff, err := ComputeDiff(repo, "")
	if err != nil || len(diff.Files) != 1 || diff.Files[0].Path != newName {
		t.Fatalf("unexpected rename diff: %+v, %v", diff, err)
	}
	next, err := CaptureCheckpoint(repo, "rename", 1, "")
	if err != nil || strings.Join(next.AuthoredFiles, "|") != newName {
		t.Fatalf("unexpected rename checkpoint: %+v, %v", next, err)
	}
	between, err := DiffCheckpoint(repo, base.RefName, next.RefName)
	if err != nil || len(between.Files) != 1 || between.Files[0].Path != newName {
		t.Fatalf("unexpected rename diffcheckpoint: %+v, %v", between, err)
	}
	if _, err := RewindCheckpoint(repo, base.RefName); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(repo, newName)); !os.IsNotExist(err) {
		t.Fatalf("renamed destination survived rewind: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(repo, oldName)); err != nil || strings.ReplaceAll(string(got), "\r\n", "\n") != "line one\nline two\n" {
		t.Fatalf("rename source not restored: %q, %v", got, err)
	}
}

func TestDiffGuardsTrackedSensitiveFiles(t *testing.T) {
	t.Parallel()
	repo := initTestRepo(t)
	for name, content := range map[string]string{
		".env.local":   "SECRET=1\n",
		"secrets.json": "{\"v\":1}\n",
		".env.example": "EXAMPLE=1\n",
	} {
		if err := os.WriteFile(filepath.Join(repo, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := runGitWithEnv(repo, nil, "add", "-f", "--", ".env.local", "secrets.json", ".env.example"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitWithEnv(repo, nil, "commit", "-m", "track fixtures"); err != nil {
		t.Fatal(err)
	}
	base, err := CaptureCheckpoint(repo, "tracked-guards", 0, "")
	if err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string]string{
		".env.local":   "SECRET=2\n",
		"secrets.json": "{\"v\":2}\n",
		".env.example": "EXAMPLE=2\n",
	} {
		if err := os.WriteFile(filepath.Join(repo, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	diff, err := ComputeDiff(repo, "")
	if err != nil || len(diff.Files) != 1 || diff.Files[0].Path != ".env.example" {
		t.Fatalf("unexpected guarded tracked diff: %+v, %v", diff, err)
	}
	next, err := CaptureCheckpoint(repo, "tracked-guards", 1, "")
	if err != nil || strings.Join(next.AuthoredFiles, "|") != ".env.example" {
		t.Fatalf("unexpected guarded tracked checkpoint: %+v, %v", next, err)
	}
	between, err := DiffCheckpoint(repo, base.RefName, next.RefName)
	if err != nil || len(between.Files) != 1 || between.Files[0].Path != ".env.example" {
		t.Fatalf("unexpected guarded tracked diffcheckpoint: %+v, %v", between, err)
	}
	if _, err := RewindCheckpoint(repo, base.RefName); err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]string{
		".env.local":   "SECRET=2\n",
		"secrets.json": "{\"v\":2}\n",
		".env.example": "EXAMPLE=1\n",
	} {
		got, err := os.ReadFile(filepath.Join(repo, name))
		if err != nil || strings.ReplaceAll(string(got), "\r\n", "\n") != want {
			t.Fatalf("unexpected %s after rewind: %q, %v", name, got, err)
		}
	}
}

func TestDiffGuardsSymlinkAncestorEscape(t *testing.T) {
	t.Parallel()
	repo := initTestRepo(t)
	nested := filepath.Join(repo, "nested")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nested, "leak.txt"), []byte("tracked safe\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitWithEnv(repo, nil, "add", "--", "nested/leak.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitWithEnv(repo, nil, "commit", "-m", "add nested"); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "leak.txt"), []byte("outside secret\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(nested); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, nested); err != nil {
		if runtime.GOOS != "windows" {
			t.Fatal(err)
		}
		if err := linkSharedDirectoryOS(outside, nested); err != nil {
			t.Skipf("Windows directory link unavailable: %v", err)
		}
	}
	// Git validates even excluded pathspecs and rejects any path below a symlink.
	spec := guardedPathspec(repo, []string{"nested/leak.txt", "nested/.env.local", "nested"})
	if len(spec) != 3 || spec[2] != ":(top,exclude,literal)nested" {
		t.Fatalf("expected one exclusion at the link boundary, got %q", spec)
	}
	diff, err := ComputeDiff(repo, "")
	if err != nil {
		t.Fatalf("ComputeDiff: %v", err)
	}
	for _, f := range diff.Files {
		if strings.Contains(f.Path, "nested") {
			t.Fatalf("leaked symlinked ancestor path: %+v", f)
		}
	}
	if len(diff.Files) != 0 {
		t.Fatalf("expected no leaked diff files, got %+v", diff.Files)
	}
	snap, err := CaptureCheckpoint(repo, "ancestor-link", 0, "")
	if err != nil {
		t.Fatalf("CaptureCheckpoint: %v", err)
	}
	for _, p := range snap.AuthoredFiles {
		if strings.Contains(p, "nested") {
			t.Fatalf("leaked symlinked ancestor in checkpoint: %+v", snap)
		}
	}
	if _, err := DiffCheckpoint(repo, snap.RefName, ""); err != nil {
		t.Fatalf("DiffCheckpoint: %v", err)
	}
}

func TestRewindRejectsProtectedDirectoryBeforeDeletion(t *testing.T) {
	t.Parallel()
	repo := initTestRepo(t)
	agents := filepath.Join(repo, ".agents")
	if err := os.WriteFile(agents, []byte("original\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	snap, err := CaptureCheckpoint(repo, "directory-conflict", 0, "")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(agents); err != nil {
		t.Fatal(err)
	}
	handoff := filepath.Join(agents, "task", "handoff.md")
	if err := os.MkdirAll(filepath.Dir(handoff), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{handoff, filepath.Join(repo, "new.txt")} {
		if err := os.WriteFile(file, []byte("keep\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := RewindCheckpoint(repo, snap.RefName); err == nil {
		t.Fatal("expected refusal to replace protected directory")
	}
	for _, file := range []string{handoff, filepath.Join(repo, "new.txt")} {
		if got, err := os.ReadFile(file); err != nil || string(got) != "keep\n" {
			t.Fatalf("file changed before refusal: %q, %v", got, err)
		}
	}
}

func TestListFilesRejectsMissingAndNonDirectoryRoots(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	plain := filepath.Join(dir, "plain.txt")
	if err := os.WriteFile(plain, []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := ListFiles("", ""); err == nil {
		t.Fatal("expected blank worktreePath to fail")
	}
	if _, err := ListFiles(filepath.Join(dir, "missing"), ""); err == nil {
		t.Fatal("expected missing directory root to fail")
	}
	if _, err := ListFiles(plain, ""); err == nil {
		t.Fatal("expected file root to fail")
	}
	if _, err := ListFiles(dir, "missing-sub"); err == nil {
		t.Fatal("expected missing subPath to fail")
	}
	files, err := ListFiles(dir, "")
	if err != nil {
		t.Fatalf("ListFiles valid dir: %v", err)
	}
	if len(files) != 1 || files[0].Path != "plain.txt" || files[0].IsDir {
		t.Fatalf("unexpected valid listing: %+v", files)
	}
}

func TestComputeDiffEnforcesWireLineAndByteBudget(t *testing.T) {
	t.Parallel()
	repo := initTestRepo(t)
	var bigBuilder strings.Builder
	for i := 0; i < 4000; i++ {
		bigBuilder.WriteString("const addedLinePayloadForDiffBudgetVerification = 1234567890;\n")
	}
	if err := os.WriteFile(filepath.Join(repo, "huge.ts"), []byte(bigBuilder.String()), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := ComputeDiff(repo, "")
	if err != nil {
		t.Fatalf("ComputeDiff: %v", err)
	}
	if res.TotalAdditions != 4000 || res.TotalDeletions != 0 {
		t.Fatalf("expected exact 4000 additions preserved, got +%d -%d", res.TotalAdditions, res.TotalDeletions)
	}
	if len(res.Files) != 1 || res.Files[0].Additions != 4000 {
		t.Fatalf("unexpected file stats: %+v", res.Files)
	}
	if len(res.Files[0].Lines) > maxDiffLinesPerFile+1 {
		t.Fatalf("expected per-file lines capped to %d+1, got %d", maxDiffLinesPerFile, len(res.Files[0].Lines))
	}
	last := res.Files[0].Lines[len(res.Files[0].Lines)-1]
	if last.Kind != "hunk" || !strings.Contains(last.Text, "已折叠") {
		t.Fatalf("expected trailing truncation hunk notice, got %+v", last)
	}
}
