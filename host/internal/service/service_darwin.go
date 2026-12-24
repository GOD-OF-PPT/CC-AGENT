//go:build darwin

package service

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"cc-agent/host/internal/rpc"
)

const launchdLabel = "com.cc-agent.host"

func plistPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, "Library", "LaunchAgents", launchdLabel+".plist"), nil
}

func buildLaunchdPath(home string) string {
	var parts []string
	seen := make(map[string]bool)
	add := func(dir string) {
		d := strings.TrimSpace(dir)
		if d == "" {
			return
		}
		clean := filepath.Clean(d)
		if seen[clean] {
			return
		}
		seen[clean] = true
		parts = append(parts, clean)
	}

	if home != "" {
		if nvmBins, err := filepath.Glob(filepath.Join(home, ".nvm", "versions", "node", "*", "bin")); err == nil && len(nvmBins) > 0 {
			sort.Sort(sort.Reverse(sort.StringSlice(nvmBins)))
			for _, b := range nvmBins {
				add(b)
			}
		}
	}

	for _, kv := range rpc.DefaultEnv() {
		if strings.HasPrefix(kv, "PATH=") {
			for _, seg := range strings.Split(kv[len("PATH="):], string(os.PathListSeparator)) {
				add(seg)
			}
			break
		}
	}
	for _, fallback := range []string{"/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"} {
		add(fallback)
	}
	return strings.Join(parts, string(os.PathListSeparator))
}

func xmlEscape(s string) string {
	r := strings.NewReplacer(
		"&", "&amp;",
		"<", "&lt;",
		">", "&gt;",
		`"`, "&quot;",
		"'", "&apos;",
	)
	return r.Replace(s)
}

func Install(opts InstallOptions) error {
	p, err := plistPath()
	if err != nil {
		return err
	}
	home, _ := os.UserHomeDir()
	logDir := filepath.Join(home, ".cc-agent", "logs")
	if err := os.MkdirAll(logDir, 0o700); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}

	argsXML := fmt.Sprintf("    <string>%s</string>\n    <string>run</string>", xmlEscape(opts.BinaryPath))
	if opts.ConfigPath != "" {
		argsXML += fmt.Sprintf("\n    <string>--config</string>\n    <string>%s</string>", xmlEscape(opts.ConfigPath))
	}

	launchPath := buildLaunchdPath(home)

	plist := fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>%s</string>
  <key>ProgramArguments</key>
  <array>
%s
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>%s</string>
    <key>PATH</key>
    <string>%s</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>%s</string>
  <key>StandardErrorPath</key>
  <string>%s</string>
</dict>
</plist>
`, launchdLabel, argsXML, xmlEscape(home), xmlEscape(launchPath), xmlEscape(filepath.Join(logDir, "cc-host.out.log")), xmlEscape(filepath.Join(logDir, "cc-host.err.log")))

	if err := os.WriteFile(p, []byte(plist), 0o644); err != nil {
		return err
	}
	_ = exec.Command("launchctl", "unload", p).Run()
	return exec.Command("launchctl", "load", "-w", p).Run()
}

func Start() error {
	p, err := plistPath()
	if err != nil {
		return err
	}
	if _, err := os.Stat(p); err != nil {
		return fmt.Errorf("LaunchAgent plist not installed (%s); run 'cc-host service install' first", p)
	}
	_ = exec.Command("launchctl", "unload", p).Run()
	return exec.Command("launchctl", "load", "-w", p).Run()
}

func Stop() error {
	p, err := plistPath()
	if err != nil {
		return err
	}
	if _, err := os.Stat(p); err != nil {
		return nil
	}
	_ = exec.Command("launchctl", "unload", "-w", p).Run()
	return nil
}

var (
	launchctlDictPIDRe   = regexp.MustCompile(`"PID"\s*=\s*(\d+)\s*;`)
	plistStringElementRe = regexp.MustCompile(`<string>([^<]*)</string>`)
)

func parseLaunchctlJobPID(output string) int {
	if m := launchctlDictPIDRe.FindStringSubmatch(output); len(m) == 2 {
		if pid, err := strconv.Atoi(m[1]); err == nil && pid > 0 {
			return pid
		}
	}
	for _, line := range strings.Split(output, "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 3 && fields[2] == launchdLabel {
			if pid, err := strconv.Atoi(fields[0]); err == nil && pid > 0 {
				return pid
			}
		}
	}
	return 0
}

func extractPlistConfigPath(plistContent, home string) string {
	matches := plistStringElementRe.FindAllStringSubmatch(plistContent, -1)
	for i := 0; i+1 < len(matches); i++ {
		if strings.TrimSpace(matches[i][1]) == "--config" {
			cfg := strings.TrimSpace(matches[i+1][1])
			if cfg != "" {
				return filepath.Clean(cfg)
			}
		}
	}
	if strings.TrimSpace(home) != "" {
		return filepath.Clean(filepath.Join(home, ".cc-agent", "host.json"))
	}
	return ""
}

func shouldUnloadLaunchdService(selfPID int, activeConfigPath, plistContent, launchctlListOut, home, noServiceEnv string) bool {
	if strings.TrimSpace(noServiceEnv) == "1" {
		return false
	}
	if selfPID <= 0 {
		return false
	}
	jobPID := parseLaunchctlJobPID(launchctlListOut)
	if jobPID != selfPID {
		return false
	}
	if cfg := strings.TrimSpace(activeConfigPath); cfg != "" {
		plistCfg := extractPlistConfigPath(plistContent, home)
		if plistCfg != "" && filepath.Clean(cfg) != filepath.Clean(plistCfg) {
			return false
		}
	}
	return true
}

func RequestStopFromDaemon(activeConfigPath string) {
	if strings.TrimSpace(os.Getenv("CC_HOST_NO_SERVICE_CONTROL")) == "1" {
		return
	}
	p, err := plistPath()
	if err != nil {
		return
	}
	plistBytes, err := os.ReadFile(p)
	if err != nil {
		return
	}
	home, _ := os.UserHomeDir()
	out, err := exec.Command("launchctl", "list", launchdLabel).CombinedOutput()
	if err != nil {
		return
	}
	if !shouldUnloadLaunchdService(
		os.Getpid(),
		activeConfigPath,
		string(plistBytes),
		string(out),
		home,
		os.Getenv("CC_HOST_NO_SERVICE_CONTROL"),
	) {
		return
	}
	cmd := exec.Command("sh", "-c", `sleep 0.3 && launchctl unload -w "$1" >/dev/null 2>&1`, "sh", p)
	_ = cmd.Start()
}

func Uninstall() error {
	p, err := plistPath()
	if err != nil {
		return err
	}
	_ = exec.Command("launchctl", "unload", "-w", p).Run()
	if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

func Status() (StatusInfo, error) {
	p, err := plistPath()
	if err != nil {
		return StatusInfo{}, err
	}
	if _, err := os.Stat(p); err != nil {
		return StatusInfo{Installed: false, Details: "LaunchAgent plist not installed"}, nil
	}
	out, err := exec.Command("launchctl", "list", launchdLabel).CombinedOutput()
	return StatusInfo{
		Installed: true,
		Running:   err == nil,
		Details:   string(out),
	}, nil
}

func RunMaybeAsService(ctx context.Context, runFn func(context.Context) error) error {
	return runFn(ctx)
}
