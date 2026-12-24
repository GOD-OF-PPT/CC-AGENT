//go:build !windows && !darwin

package service

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
)

const systemdUnitName = "cc-agent-host.service"

func unitPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".config", "systemd", "user", systemdUnitName), nil
}

func Install(opts InstallOptions) error {
	p, err := unitPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	execStart := fmt.Sprintf("%s run", opts.BinaryPath)
	if opts.ConfigPath != "" {
		execStart += fmt.Sprintf(" --config %s", opts.ConfigPath)
	}
	unit := fmt.Sprintf(`[Unit]
Description=%s
After=network-online.target

[Service]
ExecStart=%s
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`, ServiceDescription, execStart)
	if err := os.WriteFile(p, []byte(unit), 0o644); err != nil {
		return err
	}
	_ = exec.Command("systemctl", "--user", "daemon-reload").Run()
	_ = exec.Command("systemctl", "--user", "enable", "--now", systemdUnitName).Run()
	return nil
}

func Start() error {
	p, err := unitPath()
	if err != nil {
		return err
	}
	if _, err := os.Stat(p); err != nil {
		return fmt.Errorf("systemd user unit not installed (%s); run 'cc-host service install' first", p)
	}
	_ = exec.Command("systemctl", "--user", "daemon-reload").Run()
	return exec.Command("systemctl", "--user", "start", systemdUnitName).Run()
}

func Stop() error {
	p, err := unitPath()
	if err != nil {
		return err
	}
	if _, err := os.Stat(p); err != nil {
		return nil
	}
	return exec.Command("systemctl", "--user", "stop", systemdUnitName).Run()
}

func RequestStopFromDaemon(activeConfigPath string) {
	_ = activeConfigPath
	if strings.TrimSpace(os.Getenv("CC_HOST_NO_SERVICE_CONTROL")) == "1" {
		return
	}
	p, err := unitPath()
	if err != nil {
		return
	}
	if _, err := os.Stat(p); err != nil {
		return
	}
	out, err := exec.Command("systemctl", "--user", "show", "--property", "MainPID", "--value", systemdUnitName).CombinedOutput()
	if err != nil || strings.TrimSpace(string(out)) != strconv.Itoa(os.Getpid()) {
		return
	}
	cmd := exec.Command("sh", "-c", `sleep 0.3 && systemctl --user stop cc-agent-host.service >/dev/null 2>&1`)
	_ = cmd.Start()
}

func Uninstall() error {
	p, err := unitPath()
	if err != nil {
		return err
	}
	_ = exec.Command("systemctl", "--user", "disable", "--now", systemdUnitName).Run()
	if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

func Status() (StatusInfo, error) {
	p, err := unitPath()
	if err != nil {
		return StatusInfo{}, err
	}
	if _, err := os.Stat(p); err != nil {
		return StatusInfo{Installed: false, Details: "systemd user unit not installed"}, nil
	}
	running := exec.Command("systemctl", "--user", "is-active", "--quiet", systemdUnitName).Run() == nil
	return StatusInfo{Installed: true, Running: running, Details: p}, nil
}

func RunMaybeAsService(ctx context.Context, runFn func(context.Context) error) error {
	return runFn(ctx)
}
