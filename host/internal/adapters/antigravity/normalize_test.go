package antigravity

import "testing"

func TestNormalizeModelAliasesD38(t *testing.T) {
	cases := []struct {
		model  string
		effort string
		want   string
	}{
		{"gemini4-carbon", "high", "gemini-4-carbon-high"},
		{"gemini4-carbon", "xhigh", "gemini-4-carbon-high"},
		{"gemini4-carbon", "medium", "gemini-4-carbon-medium"},
		{"gemini-4-carbon", "", "gemini-4-carbon-high"},
		{"gemini4-carbon-low", "high", "gemini-4-carbon-low"},
		{"gemini-4-carbon-high", "high", "gemini-4-carbon-high"},
		{"opus-5.5", "high", "claude-opus-5-5-high"},
		{"claude-opus-5-5", "high", "claude-opus-5-5-high"},
		{"claude-opus-5-5-high", "high", "claude-opus-5-5-high"},
	}
	for _, tc := range cases {
		if got := NormalizeModel(tc.model, tc.effort); got != tc.want {
			t.Errorf("NormalizeModel(%q, %q) = %q; want %q", tc.model, tc.effort, got, tc.want)
		}
	}
}
