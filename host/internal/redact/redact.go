package redact

import (
	"regexp"
	"sort"
	"strings"
	"sync"
)

var (
	dynamicMu      sync.RWMutex
	dynamicSecrets = make(map[string]int)
	dynamicSorted  []string
)

func rebuildDynamicSortedLocked() {
	keys := make([]string, 0, len(dynamicSecrets))
	for k, n := range dynamicSecrets {
		if n > 0 && len(k) >= 8 {
			keys = append(keys, k)
		}
	}
	sort.Slice(keys, func(i, j int) bool {
		if len(keys[i]) != len(keys[j]) {
			return len(keys[i]) > len(keys[j])
		}
		return keys[i] < keys[j]
	})
	dynamicSorted = keys
}

// RegisterDynamicSecret registers an in-memory runtime secret (e.g. custom channel API key
// or header token) so arbitrary non-sk-* tokens are scrubbed from stderr and events.
// Returns an idempotent unregister callback to release the secret on session close.
func RegisterDynamicSecret(secret string) func() {
	s := strings.TrimSpace(secret)
	if len(s) < 8 {
		return func() {}
	}
	dynamicMu.Lock()
	dynamicSecrets[s]++
	rebuildDynamicSortedLocked()
	dynamicMu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			dynamicMu.Lock()
			if cur := dynamicSecrets[s]; cur <= 1 {
				delete(dynamicSecrets, s)
			} else {
				dynamicSecrets[s] = cur - 1
			}
			rebuildDynamicSortedLocked()
			dynamicMu.Unlock()
		})
	}
}

var secretPatterns = []*regexp.Regexp{
	// OpenAI / Factory / Anthropic style sk- keys
	regexp.MustCompile(`sk-[A-Za-z0-9_-]{8,}`),
	// Bearer tokens
	regexp.MustCompile(`(?i)Bearer\s+[A-Za-z0-9._~+/=-]{8,}`),
	// JWTs
	regexp.MustCompile(`eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)?`),
	// GitHub tokens
	regexp.MustCompile(`gh[pousr]_[A-Za-z0-9_]{8,}`),
	// Google API keys
	regexp.MustCompile(`AIza[0-9A-Za-z_-]{10,}`),
	// Generic key/token/secret JSON fields
	regexp.MustCompile(`(?i)("(?:apiKey|api_key|access_token|refresh_token|id_token|token|secret|password|authorization|csrf_token)"\s*:\s*)"[^"]+"`),
	// Private or raw IPv4 endpoint URLs (to avoid leaking custom proxy/model endpoints)
	regexp.MustCompile(`https?://\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:/[^\s"']*)?`),
}

// String redacts known secret tokens, JWTs, API keys, dynamically registered channel secrets, and raw IP endpoints.
func String(input string) string {
	out := input
	dynamicMu.RLock()
	active := dynamicSorted
	dynamicMu.RUnlock()
	for _, s := range active {
		if strings.Contains(out, s) {
			out = strings.ReplaceAll(out, s, "[REDACTED]")
		}
	}
	for i, re := range secretPatterns {
		if i == 5 {
			out = re.ReplaceAllString(out, `${1}"[REDACTED]"`)
		} else {
			out = re.ReplaceAllString(out, "[REDACTED]")
		}
	}
	return out
}

// Lines redacts a slice of strings and truncates excessively long lines.
func Lines(lines []string, maxLen int) []string {
	res := make([]string, 0, len(lines))
	for _, l := range lines {
		s := String(strings.TrimSpace(l))
		if maxLen > 0 && len(s) > maxLen {
			s = s[:maxLen] + "...[truncated]"
		}
		res = append(res, s)
	}
	return res
}
