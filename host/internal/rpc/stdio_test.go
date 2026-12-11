package rpc

import (
	"strings"
	"testing"
)

func TestMergeEnvUnsetAndSet(t *testing.T) {
	base := []string{
		"PATH=/usr/bin:/bin",
		"ANTHROPIC_API_KEY=old_host_key",
		"anthropic_auth_token=old_lower_token",
		"KEEP_VAR=hello",
	}
	merged := MergeEnv(base, EnvOverrides{
		Unset: []string{"ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"},
		Set: map[string]string{
			"ANTHROPIC_BASE_URL":   "http://127.0.0.1:19999",
			"ANTHROPIC_AUTH_TOKEN": "new_isolated_token",
		},
	})
	joined := strings.Join(merged, "\n")
	if strings.Contains(joined, "old_host_key") || strings.Contains(joined, "old_lower_token") {
		t.Fatalf("expected unset keys to be stripped, got:\n%s", joined)
	}
	if !strings.Contains(joined, "ANTHROPIC_BASE_URL=http://127.0.0.1:19999") ||
		!strings.Contains(joined, "ANTHROPIC_AUTH_TOKEN=new_isolated_token") ||
		!strings.Contains(joined, "KEEP_VAR=hello") {
		t.Fatalf("expected set and preserved keys, got:\n%s", joined)
	}
}
