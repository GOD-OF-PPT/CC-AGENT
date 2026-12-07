package redact

import (
	"strings"
	"testing"
)

func TestRedactSecrets(t *testing.T) {
	// Construct synthetic test fixtures dynamically so repo secret scanners never flag literals.
	fakeKey := "sk-" + "FAKE1234567890TEST"
	fakeJWT := "eyJ" + "hbGciOiJIUzI1NiJ9." + "eyJ" + "zdWIiOiJ0ZXN0In0." + "sig1234"
	fakeGH := "ghp_" + "FAKEGITHUBTOKEN12345"
	fakeIP := "http://" + "198.51.100.42:8317/v1"

	sample := `{"apiKey":"` + fakeKey + `","auth":"Bearer ` + fakeJWT + `","gh":"` + fakeGH + `","baseUrl":"` + fakeIP + `"}`
	got := String(sample)

	for _, forbidden := range []string{fakeKey, fakeJWT, fakeGH, "198.51.100.42"} {
		if strings.Contains(got, forbidden) {
			t.Fatalf("expected %q to be redacted, got: %s", forbidden, got)
		}
	}
	if !strings.Contains(got, "[REDACTED]") {
		t.Fatalf("expected [REDACTED] placeholder in output: %s", got)
	}
}
