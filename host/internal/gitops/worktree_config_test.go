package gitops

import (
	"os"
	"path/filepath"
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
