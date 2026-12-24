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
		{"gemini-4-neon", "high", "gemini-4-neon-high"},
		{"gemini-4-neon", "xhigh", "gemini-4-neon-xhigh"},
		{"gemini-4-neon", "max", "gemini-4-neon-xhigh"},
		{"gemini-4-neon", "", "gemini-4-neon-high"},
		{"gemini-4-neon", "off", "gemini-4-neon-low"},
		{"gemini4-neon", "xhigh", "gemini-4-neon-xhigh"},
		{"gemini4-neon-low", "high", "gemini-4-neon-low"},
		{"gemini-4-neon-xhigh", "high", "gemini-4-neon-xhigh"},
		{"gemini-helium", "xhigh", "gemini-helium-xhigh"},
		{"gemini-4-helium", "medium", "gemini-helium-medium"},
		{"gemini-4-hydrogen", "xhigh", "gemini-4-hydrogen-xhigh"},
		{"opus-5.5", "high", "claude-opus-5-5-high"},
		{"claude-opus-5-5", "high", "claude-opus-5-5-high"},
		{"claude-opus-5-5", "xhigh", "claude-opus-5-5-high"},
		{"claude-opus-5-5-high", "high", "claude-opus-5-5-high"},
		{"sonnet-5.5", "high", "claude-sonnet-5-5-high"},
		{"claude-sonnet-5-5", "xhigh", "claude-sonnet-5-5-high"},
		{"gemini-pro-orchestrator", "high", "gemini-pro-orchestrator"},
		{"gemini-pro-orchestrator-neon", "high", "gemini-pro-orchestrator-neon"},
	}
	for _, tc := range cases {
		if got := NormalizeModel(tc.model, tc.effort); got != tc.want {
			t.Errorf("NormalizeModel(%q, %q) = %q; want %q", tc.model, tc.effort, got, tc.want)
		}
	}
}
