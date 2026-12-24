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

func TestScanSkillsParsesHandoffFrontmatterMetaAndCcSwitchRoot(t *testing.T) {
	home := t.TempDir()
	repo := t.TempDir()

	// Without local handoff skill, builtin authoritative /handoff fallback must be present
	fallbackItems := ScanSkillsWithHome(home, repo, "")
	foundBuiltinHandoff := false
	for _, it := range fallbackItems {
		if it.Trigger == "/handoff" {
			foundBuiltinHandoff = true
			if it.Source != "builtin" || !it.DisableModelInvocation || it.ArgumentHint == "" {
				t.Fatalf("unexpected builtin /handoff entry: %+v", it)
			}
		}
	}
	if !foundBuiltinHandoff {
		t.Fatalf("expected builtin /handoff fallback when no local handoff skill exists")
	}

	// Install mattpocock/skills@handoff under ~/.cc-switch/skills/handoff/SKILL.md
	ccSwitchSkill := filepath.Join(home, ".cc-switch", "skills", "handoff", "SKILL.md")
	if err := os.MkdirAll(filepath.Dir(ccSwitchSkill), 0o755); err != nil {
		t.Fatal(err)
	}
	raw := "---\nname: handoff\ndescription: Compact the current conversation into a handoff document.\nargument-hint: \"What will the next session be used for?\"\ndisable-model-invocation: true\n---\n\nWrite a handoff document.\n"
	if err := os.WriteFile(ccSwitchSkill, []byte(raw), 0o644); err != nil {
		t.Fatal(err)
	}

	items := ScanSkillsWithHome(home, repo, "")
	foundGlobalHandoff := false
	for _, it := range items {
		if it.Trigger == "/handoff" {
			foundGlobalHandoff = true
			if it.Source != "global_skill" {
				t.Fatalf("expected global_skill override from .cc-switch/skills, got %+v", it)
			}
			if it.ArgumentHint != "What will the next session be used for?" {
				t.Fatalf("expected argumentHint parsed, got %q", it.ArgumentHint)
			}
			if !it.DisableModelInvocation {
				t.Fatalf("expected disableModelInvocation=true, got %+v", it)
			}
		}
	}
	if !foundGlobalHandoff {
		t.Fatalf("expected /handoff discovered from .cc-switch/skills")
	}

	caps := ScanSkillCapabilitiesWithHome(home, repo)
	foundCap := false
	for _, c := range caps {
		if c.Slug == "handoff" {
			foundCap = true
			if !c.DisableModelInvocation || c.ArgumentHint != "What will the next session be used for?" {
				t.Fatalf("unexpected skill capability metadata: %+v", c)
			}
		}
	}
	if !foundCap {
		t.Fatalf("expected handoff capability entry")
	}
}

func TestScanSkillsIncludesBuiltinLearnCommand(t *testing.T) {
	home := t.TempDir()
	repo := t.TempDir()

	items := ScanSkillsWithHome(home, repo, "")
	foundLearn := false
	for _, it := range items {
		if it.Trigger == "/learn" {
			foundLearn = true
			if it.Source != "builtin" || it.Name != "learn" || it.ArgumentHint == "" || it.DisableModelInvocation {
				t.Fatalf("unexpected builtin /learn entry: %+v", it)
			}
		}
	}
	if !foundLearn {
		t.Fatalf("expected builtin /learn entry in ScanSkillsWithHome")
	}
}
