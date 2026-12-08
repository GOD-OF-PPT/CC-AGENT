package droid

import "testing"

func TestNormalizeModelDoesNotForceHardcodedModel(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"", ""},
		{"   ", ""},
		{"auto", ""},
		{"AUTO", ""},
		{"default", ""},
		{"opus-5.5", "claude-opus-5-5"},
		{"sonnet-5.5", "claude-sonnet-5-5"},
		{"claude-opus-4-6", "claude-opus-4-6"},
		{"opus", "opus"},
	}
	for _, tc := range cases {
		if got := NormalizeModel(tc.in); got != tc.want {
			t.Fatalf("NormalizeModel(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestParseDroidHelpOutput(t *testing.T) {
	sample := `
Available Models:
  claude-opus-4-6                                Opus 4.6
  claude-sonnet-4-6                              Sonnet 4.6
  gpt-5.6-sol                                    GPT-5.6 Sol (default)
  deepseek-v4-pro                                DeepSeek V4 Pro [Deprecated]

Custom Models:
  custom:GLM-5.5-Private                         GLM Private

Model details:
  - Opus 4.6: supports reasoning: Yes; supported: [off, low, medium, high, max]; default: high
  - GPT-5.6 Sol: supports reasoning: Yes; supported: [none, low, medium, high, xhigh]; default: medium
`
	models := parseDroidHelpOutput(sample, "")
	if len(models) != 3 {
		t.Fatalf("expected 3 non-deprecated built-in models, got %d: %+v", len(models), models)
	}
	if models[0].ID != "claude-opus-4-6" || models[0].Provider != "anthropic" || models[0].DefaultEffort != "high" {
		t.Fatalf("unexpected first model: %+v", models[0])
	}
	if len(models[0].Efforts) != 5 || models[0].Efforts[4] != "max" {
		t.Fatalf("unexpected opus 4.6 efforts: %+v", models[0].Efforts)
	}
	if models[2].ID != "gpt-5.6-sol" || !models[2].IsDefault || models[2].DisplayName != "GPT-5.6 Sol" {
		t.Fatalf("expected gpt-5.6-sol marked default with stripped suffix: %+v", models[2])
	}

	// Explicit settings.json default overrides help (default) marker
	withCfg := parseDroidHelpOutput(sample, "claude-opus-4-6")
	if !withCfg[0].IsDefault || withCfg[2].IsDefault {
		t.Fatalf("expected configured default claude-opus-4-6 to take precedence: %+v", withCfg)
	}
}
