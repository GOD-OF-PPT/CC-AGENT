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

func TestDynamicSecretLifecycle(t *testing.T) {
	customTok := "relay_" + "CUSTOM_UUID_99887766"
	unreg1 := RegisterDynamicSecret(customTok)
	unreg2 := RegisterDynamicSecret(customTok)

	if got := String("upstream failed with key " + customTok); strings.Contains(got, customTok) {
		t.Fatalf("expected dynamic secret to be redacted, got: %s", got)
	}

	// First unregister keeps ref-count at 1
	unreg1()
	if got := String("still active " + customTok); strings.Contains(got, customTok) {
		t.Fatalf("expected ref-counted dynamic secret to remain redacted until last release, got: %s", got)
	}

	// Second unregister releases completely
	unreg2()
	if got := String("released " + customTok); !strings.Contains(got, customTok) {
		t.Fatalf("expected released dynamic secret to no longer match, got: %s", got)
	}
}
