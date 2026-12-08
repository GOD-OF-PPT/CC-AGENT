package gitops

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSearchFilesFuzzyRankingAndSkipDirs(t *testing.T) {
	dir := t.TempDir()
	files := []string{
		"README.md",
		"apps/web/src/features/workbench/Composer.tsx",
		"apps/cloud/src/sessions/commandOutputHub.ts",
		"apps/cloud/src/context/service.ts",
		"node_modules/pkg/Composer.tsx",
	}
	for _, rel := range files {
		full := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte("ok"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	matches, err := SearchFiles(dir, "comp", 10)
	if err != nil {
		t.Fatalf("SearchFiles failed: %v", err)
	}
	if len(matches) == 0 {
		t.Fatalf("expected Composer.tsx match")
	}
	if matches[0].Path != "apps/web/src/features/workbench/Composer.tsx" {
		t.Fatalf("expected Composer.tsx ranked first, got %+v", matches)
	}
	for _, m := range matches {
		if m.Path == "node_modules/pkg/Composer.tsx" {
			t.Fatalf("node_modules should be excluded from search")
		}
	}

	// Subsequence match ("coh" -> commandOutputHub.ts)
	sub, err := SearchFiles(dir, "coh", 10)
	if err != nil || len(sub) == 0 || sub[0].Path != "apps/cloud/src/sessions/commandOutputHub.ts" {
		t.Fatalf("expected subsequence match for commandOutputHub.ts, got %+v (err=%v)", sub, err)
	}
}
