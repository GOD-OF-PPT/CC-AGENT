//go:build darwin

package service

import "testing"

func TestParseLaunchctlJobPID(t *testing.T) {
	dictOut := `{
	"LimitLoadToSessionType" = "Aqua";
	"Label" = "com.cc-agent.host";
	"OnDemand" = true;
	"LastExitStatus" = 0;
	"PID" = 48123;
};`
	if got := parseLaunchctlJobPID(dictOut); got != 48123 {
		t.Fatalf("expected PID 48123 from dict output, got %d", got)
	}

	tabOut := "48123\t0\tcom.cc-agent.host\n"
	if got := parseLaunchctlJobPID(tabOut); got != 48123 {
		t.Fatalf("expected PID 48123 from tabular output, got %d", got)
	}

	stoppedOut := "-\t0\tcom.cc-agent.host\n"
	if got := parseLaunchctlJobPID(stoppedOut); got != 0 {
		t.Fatalf("expected PID 0 when stopped, got %d", got)
	}
}

func TestExtractPlistConfigPath(t *testing.T) {
	plist := `<array>
    <string>/Users/gordon/.local/bin/cc-host</string>
    <string>run</string>
    <string>--config</string>
    <string>/Users/gordon/.cc-agent/host.json</string>
  </array>`
	if got := extractPlistConfigPath(plist, "/Users/gordon"); got != "/Users/gordon/.cc-agent/host.json" {
		t.Fatalf("expected explicit config path, got %q", got)
	}

	plistDefault := `<array>
    <string>/Users/gordon/.local/bin/cc-host</string>
    <string>run</string>
  </array>`
	if got := extractPlistConfigPath(plistDefault, "/Users/gordon"); got != "/Users/gordon/.cc-agent/host.json" {
		t.Fatalf("expected default config path, got %q", got)
	}
}

func TestShouldUnloadLaunchdService(t *testing.T) {
	plist := `<array>
    <string>/Users/gordon/.local/bin/cc-host</string>
    <string>run</string>
    <string>--config</string>
    <string>/Users/gordon/.cc-agent/host.json</string>
  </array>`
	launchOut := "{\n\t\"Label\" = \"com.cc-agent.host\";\n\t\"PID\" = 9001;\n};"

	// 1. Ephemeral E2E test cc-host (different PID & temp config) MUST NOT unload real LaunchAgent
	if shouldUnloadLaunchdService(9999, "/var/folders/tmp/host.json", plist, launchOut, "/Users/gordon", "") {
		t.Fatalf("ephemeral test cc-host must never unload live LaunchAgent")
	}

	// 2. Different PID even with same config path MUST NOT unload
	if shouldUnloadLaunchdService(9999, "/Users/gordon/.cc-agent/host.json", plist, launchOut, "/Users/gordon", "") {
		t.Fatalf("non-launchd PID must never unload live LaunchAgent")
	}

	// 3. Matching PID but mismatched config path MUST NOT unload
	if shouldUnloadLaunchdService(9001, "/tmp/other-host.json", plist, launchOut, "/Users/gordon", "") {
		t.Fatalf("mismatched config path must not unload LaunchAgent")
	}

	// 4. CC_HOST_NO_SERVICE_CONTROL=1 MUST block unloading even when PID/config match
	if shouldUnloadLaunchdService(9001, "/Users/gordon/.cc-agent/host.json", plist, launchOut, "/Users/gordon", "1") {
		t.Fatalf("CC_HOST_NO_SERVICE_CONTROL=1 must block unloading LaunchAgent")
	}

	// 5. Genuine launchd-managed daemon (matching PID + matching config) SHOULD unload cleanly
	if !shouldUnloadLaunchdService(9001, "/Users/gordon/.cc-agent/host.json", plist, launchOut, "/Users/gordon", "") {
		t.Fatalf("genuine launchd-managed daemon should unload cleanly on explicit host.stop")
	}
}
