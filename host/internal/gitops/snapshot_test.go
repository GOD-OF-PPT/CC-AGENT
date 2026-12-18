package gitops

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestCaptureWorkspaceSnapshotTracksDigestsAndExcludesAgentsTask(t *testing.T) {
	repo := t.TempDir()
	for _, args := range [][]string{
		{"init"},
		{"config", "user.email", "test@example.com"},
		{"config", "user.name", "Test"},
	} {
		cmd := exec.Command("git", args...)
		cmd.Dir = repo
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v (%s)", args, err, string(out))
		}
	}

	_ = os.WriteFile(filepath.Join(repo, "a.ts"), []byte("export const v = 1;\n"), 0o644)
	cmd := exec.Command("git", "add", "a.ts")
	cmd.Dir = repo
	_ = cmd.Run()
	cmd = exec.Command("git", "commit", "-m", "init")
	cmd.Dir = repo
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git commit failed: %v (%s)", err, string(out))
	}

	// Write a .agents/task/handoff.md (must be excluded) + modify a.ts + add b.ts
	if _, err := WriteHandoff(repo, "# handoff"); err != nil {
		t.Fatalf("WriteHandoff failed: %v", err)
	}
	_ = os.WriteFile(filepath.Join(repo, "a.ts"), []byte("export const v = 2;\n"), 0o644)
	_ = os.WriteFile(filepath.Join(repo, "b.ts"), []byte("export const b = true;\n"), 0o644)

	snap1, err := CaptureWorkspaceSnapshot(repo)
	if err != nil {
		t.Fatalf("CaptureWorkspaceSnapshot failed: %v", err)
	}
	if snap1.HeadSha == "" {
		t.Fatalf("expected non-empty HeadSha")
	}
	if len(snap1.DirtyFiles) != 2 {
		t.Fatalf("expected exactly 2 dirty files (a.ts, b.ts) excluding .agents/task/, got %+v", snap1.DirtyFiles)
	}
	digest1A := snap1.DirtyFiles[0].Digest

	// Mutate a.ts again and verify digest changes
	_ = os.WriteFile(filepath.Join(repo, "a.ts"), []byte("export const v = 3;\n"), 0o644)
	snap2, err := CaptureWorkspaceSnapshot(repo)
	if err != nil {
		t.Fatalf("second CaptureWorkspaceSnapshot failed: %v", err)
	}
	if snap2.DirtyFiles[0].Digest == digest1A {
		t.Fatalf("expected digest of a.ts to change after modification, still %q", digest1A)
	}
}
