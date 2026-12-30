package gitops

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"cc-agent/host/internal/protocol"
)

func TestWorktreeConfigPriorityLinkingAndWindowsJunctionArgs(t *testing.T) {
	args := buildWindowsJunctionArgs(`C:\wt\node_modules`, `C:\repo\node_modules`)
	if len(args) != 5 || args[0] != "/c" || args[1] != "mklink" || args[2] != "/J" {
		t.Fatalf("unexpected Windows junction args: %v", args)
	}

	repo := initTestRepo(t)
	// Create shared cache dir & untracked .env file
	if err := os.MkdirAll(filepath.Join(repo, "shared-cache"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "shared-cache", "item.txt"), []byte("shared-ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, ".env.local"), []byte("API_MODE=dev\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Write both t3.json and orca.yaml — orca.yaml must take precedence over t3.json
	if err := os.WriteFile(filepath.Join(repo, "t3.json"), []byte(`{"sharedDirectories":["ignored-dir"]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "orca.yaml"), []byte("sharedDirectories:\n  - shared-cache\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, ".worktreeinclude"), []byte("# copy local env\n.env.local\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	cfg, err := LoadWorktreeConfig(repo)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.ConfigSource != "orca.yaml" {
		t.Fatalf("expected orca.yaml precedence over t3.json, got %q", cfg.ConfigSource)
	}
	if len(cfg.SharedDirectories) != 1 || cfg.SharedDirectories[0] != "shared-cache" {
		t.Fatalf("unexpected sharedDirectories: %v", cfg.SharedDirectories)
	}
	if len(cfg.IncludePatterns) != 1 || cfg.IncludePatterns[0] != ".env.local" {
		t.Fatalf("expected merged .worktreeinclude patterns, got %v", cfg.IncludePatterns)
	}

	var phases []string
	res, err := CreateWorktreeWithOptions(CreateWorktreeOptions{
		RepoPath:          repo,
		TaskID:            "tsk_cfg_link",
		Mode:              "worktree",
		ApprovalStorePath: filepath.Join(t.TempDir(), "approvals.json"),
	}, func(ev protocol.WorktreeSetupProgressEvent) {
		phases = append(phases, ev.Phase)
	})
	if err != nil {
		t.Fatalf("CreateWorktreeWithOptions failed: %v", err)
	}

	// Verify shared directory symlink & .env.local copy materialized into worktree
	sharedBytes, err := os.ReadFile(filepath.Join(res.WorktreePath, "shared-cache", "item.txt"))
	if err != nil || string(sharedBytes) != "shared-ok" {
		t.Fatalf("expected linked shared-cache/item.txt, got %q err=%v", string(sharedBytes), err)
	}
	envBytes, err := os.ReadFile(filepath.Join(res.WorktreePath, ".env.local"))
	if err != nil || string(envBytes) != "API_MODE=dev\n" {
		t.Fatalf("expected copied .env.local, got %q err=%v", string(envBytes), err)
	}
	if len(phases) < 2 || phases[len(phases)-1] != "ready" {
		t.Fatalf("expected streaming progress phases ending in ready, got %v", phases)
	}
}

func TestWorktreeIncludeCopyCapsEnforced(t *testing.T) {
	src := t.TempDir()
	dst := t.TempDir()

	// Write 3 files of 1,000 bytes each (3,000 bytes total)
	for _, name := range []string{"a.env", "b.env", "c.env"} {
		if err := os.WriteFile(filepath.Join(src, name), []byte(strings.Repeat("x", 1000)), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// Byte limit cap: 2,500 bytes must reject copying 3,000 bytes
	if _, _, err := materializeIncludePatterns(src, dst, []string{"*.env"}, nil, 2500, 100); err == nil || !strings.Contains(err.Error(), "max byte limit") {
		t.Fatalf("expected max byte limit error, got %v", err)
	}

	// File count cap: 2 files must reject copying 3 files
	dst2 := t.TempDir()
	if _, _, err := materializeIncludePatterns(src, dst2, []string{"*.env"}, nil, 1024*1024, 2); err == nil || !strings.Contains(err.Error(), "max file limit") {
		t.Fatalf("expected max file limit error, got %v", err)
	}
}

func TestWorktreeSetupScriptHashApprovalAndSingleByteInvalidation(t *testing.T) {
	t.Parallel()
	repo := initTestRepo(t)
	storePath := filepath.Join(t.TempDir(), "approved_setup_hashes.json")

	// Write t3.json with a setup script that creates setup-ran.txt
	if err := os.WriteFile(filepath.Join(repo, "t3.json"), []byte(`{"scripts":{"setup":"echo v1 > setup-ran.txt"}}`), 0o644); err != nil {
		t.Fatal(err)
	}

	insp1, err := InspectWorktreeConfigWithStore(storePath, repo)
	if err != nil {
		t.Fatal(err)
	}
	if insp1.SetupApproved || insp1.SetupHash == "" {
		t.Fatalf("expected unapproved setup hash initially, got %+v", insp1)
	}

	// 1. Unapproved creation must NOT execute the setup script and must emit requiresApproval=true
	var sawApprovalGate bool
	res1, err := CreateWorktreeWithOptions(CreateWorktreeOptions{
		RepoPath:          repo,
		TaskID:            "tsk_unapproved",
		Mode:              "worktree",
		ApprovalStorePath: storePath,
	}, func(ev protocol.WorktreeSetupProgressEvent) {
		if ev.RequiresApproval && ev.SetupHash == insp1.SetupHash {
			sawApprovalGate = true
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	if !sawApprovalGate {
		t.Fatalf("expected setup_approval_required progress event")
	}
	if _, err := os.Stat(filepath.Join(res1.WorktreePath, "setup-ran.txt")); !os.IsNotExist(err) {
		t.Fatalf("unapproved setup script MUST NOT execute")
	}

	// 2. Approve hash -> subsequent worktree creation executes setup script
	if err := ApproveWorktreeSetupWithStore(storePath, repo, insp1.SetupHash); err != nil {
		t.Fatal(err)
	}
	res2, err := CreateWorktreeWithOptions(CreateWorktreeOptions{
		RepoPath:          repo,
		TaskID:            "tsk_approved",
		Mode:              "worktree",
		ApprovalStorePath: storePath,
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(res2.WorktreePath, "setup-ran.txt")); err != nil {
		t.Fatalf("expected approved setup script to create setup-ran.txt: %v", err)
	}

	// 3. Modify ONE SINGLE BYTE in t3.json setup script (`v1` -> `v2`) -> approval must be immediately invalidated!
	if err := os.WriteFile(filepath.Join(repo, "t3.json"), []byte(`{"scripts":{"setup":"echo v2 > setup-ran.txt"}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	insp2, err := InspectWorktreeConfigWithStore(storePath, repo)
	if err != nil {
		t.Fatal(err)
	}
	if insp2.SetupHash == insp1.SetupHash {
		t.Fatalf("modifying 1 byte must produce a new SHA-256 hash")
	}
	if insp2.SetupApproved {
		t.Fatalf("1-byte setup script change MUST invalidate prior approval")
	}
	res3, err := CreateWorktreeWithOptions(CreateWorktreeOptions{
		RepoPath:          repo,
		TaskID:            "tsk_modified_byte",
		Mode:              "worktree",
		ApprovalStorePath: storePath,
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(res3.WorktreePath, "setup-ran.txt")); !os.IsNotExist(err) {
		t.Fatalf("modified setup script MUST NOT execute without fresh approval")
	}
}

func TestVerifyWorktreeCommandAllowsProtocolCheckAndSafeCommands(t *testing.T) {
	if !matchesVerifyPrefix("pnpm protocol:check", nil) {
		t.Fatalf("expected pnpm protocol:check in defaultSafeVerifyPrefixes")
	}
	if !matchesVerifyPrefix("pnpm run protocol:check", nil) {
		t.Fatalf("expected pnpm run protocol:check in defaultSafeVerifyPrefixes")
	}
	if !matchesVerifyPrefix("pnpm check", nil) {
		t.Fatalf("expected pnpm check in defaultSafeVerifyPrefixes")
	}
	if !matchesVerifyPrefix("go -C host test -timeout 150s ./internal/gitops", nil) {
		t.Fatalf("expected go -C host test in defaultSafeVerifyPrefixes")
	}
	if !matchesVerifyPrefix("custom-verify --strict", []string{"custom-verify"}) {
		t.Fatalf("expected custom-verify matched via safeCommands")
	}
	if matchesVerifyPrefix("rm -rf /", []string{"custom-verify"}) {
		t.Fatalf("unexpected match for unrelated dangerous command")
	}
	if !matchesVerifyPrefix("git show --stat HEAD", nil) {
		t.Fatalf("expected git show --stat HEAD in defaultSafeVerifyPrefixes")
	}
	if matchesVerifyPrefix("git show HEAD --output=pwn.txt", nil) {
		t.Fatalf("expected git show --output=... to be rejected")
	}
}

func TestSharedDirectorySymlinkExcludedFromGitStatusDiffMergeAndListFiles(t *testing.T) {
	t.Parallel()
	repo := initTestRepo(t)
	if err := os.WriteFile(filepath.Join(repo, ".gitignore"), []byte("node_modules/\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "cc-agent.yaml"), []byte("sharedDirectories:\n  - node_modules\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(repo, "add", ".gitignore", "cc-agent.yaml"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(repo, "commit", "-m", "add gitignore and cc-agent.yaml"); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(repo, "node_modules", "pkg-a"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "node_modules", "pkg-a", "index.js"), []byte("module.exports = 1;\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	res, err := CreateWorktreeWithOptions(CreateWorktreeOptions{
		RepoPath:        repo,
		TaskID:          "tsk_symlink_exclude",
		Mode:            "worktree",
		SkipSetupScript: true,
	}, nil)
	if err != nil {
		t.Fatalf("CreateWorktreeWithOptions failed: %v", err)
	}

	status, err := runGit(res.WorktreePath, "status", "--porcelain")
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(status) != "" {
		t.Fatalf("expected clean git status without ?? node_modules, got: %q", status)
	}

	diffRes, err := ComputeDiff(res.WorktreePath, res.BaseBranch)
	if err != nil {
		t.Fatal(err)
	}
	if len(diffRes.Files) != 0 {
		t.Fatalf("expected 0 diff files in untouched worktree, got: %+v", diffRes.Files)
	}

	files, err := ListFiles(res.WorktreePath, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range files {
		if f.Path == "node_modules" || strings.HasPrefix(f.Path, "node_modules/") {
			t.Fatalf("node_modules symlink leaked into ListFiles: %+v", f)
		}
	}

	if err := os.WriteFile(filepath.Join(res.WorktreePath, "feature.txt"), []byte("ok\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := FinishWorktree(repo, res.WorktreePath, res.BranchName, res.BaseBranch, "merge", "feat: real change"); err != nil {
		t.Fatalf("FinishWorktree merge failed: %v", err)
	}
	tracked, err := runGit(repo, "ls-files")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(tracked, "node_modules") {
		t.Fatalf("node_modules symlink must NEVER be committed into git: %q", tracked)
	}
	if !strings.Contains(tracked, "feature.txt") {
		t.Fatalf("expected feature.txt merged into main, got: %q", tracked)
	}
	// Regression guard (Windows NTFS Junction zero-loss): `git worktree remove --force`
	// must NEVER recurse through `<wt>/node_modules` junction and wipe `repo/node_modules`!
	pkgABytes, err := os.ReadFile(filepath.Join(repo, "node_modules", "pkg-a", "index.js"))
	if err != nil || string(pkgABytes) != "module.exports = 1;\n" {
		t.Fatalf("FinishWorktree merge destroyed main repo shared node_modules contents: err=%v body=%q", err, string(pkgABytes))
	}

	// Also verify FinishWorktree discard preserves main repo shared node_modules contents intact
	resDiscard, err := CreateWorktreeWithOptions(CreateWorktreeOptions{
		RepoPath:        repo,
		TaskID:          "tsk_symlink_discard",
		Mode:            "worktree",
		SkipSetupScript: true,
	}, nil)
	if err != nil {
		t.Fatalf("CreateWorktreeWithOptions for discard failed: %v", err)
	}
	if _, err := FinishWorktree(repo, resDiscard.WorktreePath, resDiscard.BranchName, resDiscard.BaseBranch, "discard", ""); err != nil {
		t.Fatalf("FinishWorktree discard failed: %v", err)
	}
	pkgAAfterDiscard, err := os.ReadFile(filepath.Join(repo, "node_modules", "pkg-a", "index.js"))
	if err != nil || string(pkgAAfterDiscard) != "module.exports = 1;\n" {
		t.Fatalf("FinishWorktree discard destroyed main repo shared node_modules contents: err=%v body=%q", err, string(pkgAAfterDiscard))
	}
}

func TestPnpmWorkspaceSubpackageNodeModulesMirroredWithWorktreeIsolation(t *testing.T) {
	t.Parallel()
	repo := initTestRepo(t)
	if err := os.WriteFile(filepath.Join(repo, "pnpm-workspace.yaml"), []byte("packages:\n  - 'packages/*'\n  - 'apps/*'\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "cc-agent.yaml"), []byte("sharedDirectories:\n  - node_modules\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(repo, "packages", "protocol"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "packages", "protocol", "package.json"), []byte(`{"name":"@cc-agent/protocol"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "packages", "protocol", "marker.txt"), []byte("base-protocol"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(repo, "apps", "cloud"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "apps", "cloud", "package.json"), []byte(`{"name":"@cc-agent/cloud"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(repo, "add", "."); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(repo, "commit", "-m", "init pnpm workspace"); err != nil {
		t.Fatal(err)
	}

	if err := os.MkdirAll(filepath.Join(repo, "node_modules", ".pnpm", "hono@1", "node_modules", "hono"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "node_modules", ".pnpm", "hono@1", "node_modules", "hono", "index.js"), []byte("hono-ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(repo, "apps", "cloud", "node_modules", "@cc-agent"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(repo, "apps", "cloud", "node_modules", ".vite-temp"), 0o755); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS == "windows" {
		// Real `pnpm install` on Windows creates NTFS directory junctions with absolute targets
		// (and works without SeCreateSymbolicLinkPrivilege).
		if err := linkSharedDirectoryOS(
			filepath.Join(repo, "node_modules", ".pnpm", "hono@1", "node_modules", "hono"),
			filepath.Join(repo, "apps", "cloud", "node_modules", "hono"),
		); err != nil {
			t.Fatal(err)
		}
		if err := linkSharedDirectoryOS(
			filepath.Join(repo, "packages", "protocol"),
			filepath.Join(repo, "apps", "cloud", "node_modules", "@cc-agent", "protocol"),
		); err != nil {
			t.Fatal(err)
		}
	} else {
		if err := os.Symlink("../../../node_modules/.pnpm/hono@1/node_modules/hono", filepath.Join(repo, "apps", "cloud", "node_modules", "hono")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("../../../../packages/protocol", filepath.Join(repo, "apps", "cloud", "node_modules", "@cc-agent", "protocol")); err != nil {
			t.Fatal(err)
		}
	}

	res, err := CreateWorktreeWithOptions(CreateWorktreeOptions{
		RepoPath:        repo,
		TaskID:          "tsk_pnpm_mirror",
		Mode:            "worktree",
		SkipSetupScript: true,
	}, nil)
	if err != nil {
		t.Fatalf("CreateWorktreeWithOptions failed: %v", err)
	}

	honoBytes, err := os.ReadFile(filepath.Join(res.WorktreePath, "apps", "cloud", "node_modules", "hono", "index.js"))
	if err != nil || string(honoBytes) != "hono-ok" {
		t.Fatalf("expected hono accessible in mirrored workspace node_modules, got %q err=%v", string(honoBytes), err)
	}

	if err := os.WriteFile(filepath.Join(res.WorktreePath, "packages", "protocol", "marker.txt"), []byte("wt-local-protocol"), 0o644); err != nil {
		t.Fatal(err)
	}
	protoBytes, err := os.ReadFile(filepath.Join(res.WorktreePath, "apps", "cloud", "node_modules", "@cc-agent", "protocol", "marker.txt"))
	if err != nil || string(protoBytes) != "wt-local-protocol" {
		t.Fatalf("expected @cc-agent/protocol to resolve inside worktree, got %q err=%v", string(protoBytes), err)
	}
	mainProtoBytes, err := os.ReadFile(filepath.Join(repo, "packages", "protocol", "marker.txt"))
	if err != nil || string(mainProtoBytes) != "base-protocol" {
		t.Fatalf("expected main repo packages/protocol untouched, got %q err=%v", string(mainProtoBytes), err)
	}

	if _, err := os.Lstat(filepath.Join(res.WorktreePath, "apps", "cloud", "node_modules", ".vite-temp")); !os.IsNotExist(err) {
		t.Fatalf("expected .vite-temp cache directory to be skipped")
	}
	status, err := runGit(res.WorktreePath, "status", "--porcelain")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(status, "node_modules") {
		t.Fatalf("expected node_modules excluded from git status, got: %q", status)
	}

	// Disposing the pnpm worktree must leave the main repo's .pnpm store & workspace node_modules intact
	if _, err := FinishWorktree(repo, res.WorktreePath, res.BranchName, res.BaseBranch, "discard", ""); err != nil {
		t.Fatalf("FinishWorktree discard on pnpm workspace worktree failed: %v", err)
	}
	mainHonoAfter, err := os.ReadFile(filepath.Join(repo, "node_modules", ".pnpm", "hono@1", "node_modules", "hono", "index.js"))
	if err != nil || string(mainHonoAfter) != "hono-ok" {
		t.Fatalf("FinishWorktree discard wiped main repo .pnpm store contents: err=%v body=%q", err, string(mainHonoAfter))
	}
	mainLinkedHono, err := os.ReadFile(filepath.Join(repo, "apps", "cloud", "node_modules", "hono", "index.js"))
	if err != nil || string(mainLinkedHono) != "hono-ok" {
		t.Fatalf("FinishWorktree discard broke main repo apps/cloud/node_modules link: err=%v body=%q", err, string(mainLinkedHono))
	}
}

func TestRemapWorktreeLinkTargetHandlesExtendedPathsAndPnpmStore(t *testing.T) {
	base := t.TempDir()
	repo := filepath.Join(base, "cc-agent")
	wt := filepath.Join(base, ".cc-worktrees", "cc-agent-t-1")
	srcEntryDir := filepath.Join(repo, "apps", "cloud", "node_modules", "@cc-agent")
	dstEntryDir := filepath.Join(wt, "apps", "cloud", "node_modules", "@cc-agent")

	// 1. Absolute workspace package target (with Windows \\?\ prefix & mixed case) remaps to wtPath
	absPkg := filepath.Join(repo, "packages", "protocol")
	rawExtended := absPkg
	if runtime.GOOS == "windows" {
		rawExtended = `\\?\` + strings.ToLower(absPkg) + `\`
	}
	gotPkg, remappedPkg := remapWorktreeLinkTarget(repo, wt, srcEntryDir, dstEntryDir, rawExtended, runtime.GOOS == "windows")
	wantPkg := filepath.Join(wt, "packages", "protocol")
	if !remappedPkg || !strings.EqualFold(gotPkg, wantPkg) {
		t.Fatalf("expected workspace package target remapped to %q, got %q (remapped=%v)", wantPkg, gotPkg, remappedPkg)
	}

	// 2. Shared .pnpm store target inside repo/node_modules MUST NOT remap away from node_modules
	absStore := filepath.Join(repo, "node_modules", ".pnpm", "hono@1", "node_modules", "hono")
	gotStore, remappedStore := remapWorktreeLinkTarget(repo, wt, srcEntryDir, dstEntryDir, absStore, runtime.GOOS == "windows")
	if remappedStore || !strings.EqualFold(gotStore, absStore) {
		t.Fatalf("expected .pnpm store target preserved at %q, got %q (remapped=%v)", absStore, gotStore, remappedStore)
	}
}
