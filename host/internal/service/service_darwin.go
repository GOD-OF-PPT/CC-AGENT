//go:build darwin

package service

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
)

const launchdLabel = "com.cc-agent.host"

func plistPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, "Library", "LaunchAgents", launchdLabel+".plist"), nil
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

	argsXML := fmt.Sprintf("    <string>%s</string>\n    <string>run</string>", opts.BinaryPath)
	if opts.ConfigPath != "" {
		argsXML += fmt.Sprintf("\n    <string>--config</string>\n    <string>%s</string>", opts.ConfigPath)
	}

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
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>%s</string>
  <key>StandardErrorPath</key>
  <string>%s</string>
</dict>
</plist>
`, launchdLabel, argsXML, filepath.Join(logDir, "cc-host.out.log"), filepath.Join(logDir, "cc-host.err.log"))

	if err := os.WriteFile(p, []byte(plist), 0o644); err != nil {
		return err
	}
	_ = exec.Command("launchctl", "unload", p).Run()
	return exec.Command("launchctl", "load", "-w", p).Run()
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
