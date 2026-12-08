package scanner

import (
	"os"
	"path/filepath"
	"testing"
)

func TestScanSkillsDiscoversGlobalAndProjectOverrides(t *testing.T) {
	home := t.TempDir()
	repo := t.TempDir()

	globalSkill := filepath.Join(home, ".agents", "skills", "tdd", "SKILL.md")
	if err := os.MkdirAll(filepath.Dir(globalSkill), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(globalSkill, []byte("---\nname: tdd\ndescription: Red-Green-Refactor test-first loop\n---\n# TDD\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	projSkill := filepath.Join(repo, ".claude", "skills", "tdd", "SKILL.md")
	if err := os.MkdirAll(filepath.Dir(projSkill), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(projSkill, []byte("---\nname: tdd\ndescription: Project-specific TDD workflow\n---\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	projOnly := filepath.Join(repo, ".agents", "skills", "deploy-check", "SKILL.md")
	if err := os.MkdirAll(filepath.Dir(projOnly), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(projOnly, []byte("# Deploy Check\nVerify health endpoints after release.\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	items := ScanSkillsWithHome(home, repo, "")
	foundTdd := false
	foundDeploy := false
	foundReview := false
	for _, it := range items {
		switch it.Trigger {
		case "/tdd":
			foundTdd = true
			if it.Source != "project_skill" || it.Description != "Project-specific TDD workflow" {
				t.Fatalf("expected project skill to override global skill, got %+v", it)
			}
		case "/deploy-check":
			foundDeploy = true
			if it.Description != "Verify health endpoints after release." {
				t.Fatalf("unexpected fallback description: %+v", it)
			}
		case "/review":
			foundReview = true
		}
	}
	if !foundTdd || !foundDeploy || !foundReview {
		t.Fatalf("missing expected skills (tdd=%v deploy=%v review=%v): %+v", foundTdd, foundDeploy, foundReview, items)
	}
}
