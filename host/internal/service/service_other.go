//go:build !windows && !darwin

package service

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
)

func unitPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".config", "systemd", "user", "cc-agent-host.service"), nil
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
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`, ServiceDescription, execStart)
	return os.WriteFile(p, []byte(unit), 0o644)
}

func Uninstall() error {
	p, err := unitPath()
	if err != nil {
		return err
	}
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
	return StatusInfo{Installed: true, Details: p}, nil
}

func RunMaybeAsService(ctx context.Context, runFn func(context.Context) error) error {
	return runFn(ctx)
}
