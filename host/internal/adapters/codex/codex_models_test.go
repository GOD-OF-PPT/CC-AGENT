package codex

import (
	"os"
	"path/filepath"
	"testing"
)

func TestReadCodexModelsCachePropagatesConfiguredEffortEvenWithoutModelMatch(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	codexDir := filepath.Join(home, ".codex")
	if err := os.MkdirAll(codexDir, 0o755); err != nil {
		t.Fatal(err)
	}
	cacheJSON := `{
  "models": [
    {
      "slug": "gpt-6.1-sol",
      "display_name": "GPT-6.1-Sol",
      "default_reasoning_level": "low",
      "supported_reasoning_levels": ["low", "medium", "high", "xhigh", "max", "ultra"],
      "input_modalities": ["text", "image"]
    },
    {
      "slug": "gpt-6.2-sol",
      "display_name": "GPT-6.2-Sol",
      "default_reasoning_level": "low",
      "supported_reasoning_levels": ["low", "medium", "high", "xhigh", "max", "ultra"],
      "input_modalities": ["text", "image"]
    },
    {
      "slug": "gpt-mini-no-xhigh",
      "display_name": "GPT-Mini",
      "default_reasoning_level": "medium",
      "supported_reasoning_levels": ["low", "medium", "high"],
      "input_modalities": ["text"]
    }
  ]
}`
	if err := os.WriteFile(filepath.Join(codexDir, "models_cache.json"), []byte(cacheJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	// When config.toml has model_reasoning_effort="xhigh" without matching model slug,
	// fallback default model (out[0]) AND every model supporting xhigh must inherit "xhigh"
	// instead of falling back to upstream "low".
	models, err := readCodexModelsCache("legacy-unlisted-model", "xhigh")
	if err != nil {
		t.Fatalf("readCodexModelsCache: %v", err)
	}
	if len(models) != 3 {
		t.Fatalf("expected 3 models, got %d", len(models))
	}
	if !models[0].IsDefault || models[0].DefaultEffort != "xhigh" {
		t.Fatalf("expected fallback default model gpt-6.1-sol to inherit xhigh, got isDef=%v eff=%q", models[0].IsDefault, models[0].DefaultEffort)
	}
	if models[1].DefaultEffort != "xhigh" {
		t.Fatalf("expected gpt-6.2-sol supporting xhigh to inherit xhigh, got %q", models[1].DefaultEffort)
	}
	if models[2].DefaultEffort != "medium" {
		t.Fatalf("expected model without xhigh support to keep its own default medium, got %q", models[2].DefaultEffort)
	}
}
