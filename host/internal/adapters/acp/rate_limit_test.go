package acp

import "testing"

func TestIsGenuineRateLimitError(t *testing.T) {
	// Real-world false positive from live Droid tool_call_update where hex toolCallId contained "429"
	falsePositives := []string{
		`{"update":{"status":"completed","rawOutput":{"text":".\\v2\\index.ts"},"toolCallId":"chatcmpl-tool-fef534a5902c4b9c8ca5837fa34299f7","sessionUpdate":"tool_call_update"}}`,
		`line 429 of src/App.tsx`,
		`exit code 0, processed 14290 bytes`,
		`normal response text`,
	}
	for _, raw := range falsePositives {
		if isGenuineRateLimitError(raw) {
			t.Fatalf("expected false for non-rate-limit payload: %s", raw)
		}
	}

	truePositives := []string{
		`HTTP 429 Too Many Requests`,
		`rate_limit_error: Claude Opus 5.5 quota exceeded (429)`,
		`status: 429 rate limit reached`,
		`usage limit exceeded for this account`,
	}
	for _, raw := range truePositives {
		if !isGenuineRateLimitError(raw) {
			t.Fatalf("expected true for rate-limit payload: %s", raw)
		}
	}
}
