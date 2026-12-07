package config

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

type HostConfig struct {
	HostID           string `json:"hostId"`
	Name             string `json:"name"`
	CloudURL         string `json:"cloudUrl"`
	DeviceToken      string `json:"deviceToken"`
	DefaultCloneRoot string `json:"defaultCloneRoot"`
	HeartbeatSec     int    `json:"heartbeatSec,omitempty"`
}

func DefaultPath() string {
	if env := strings.TrimSpace(os.Getenv("CC_HOST_CONFIG")); env != "" {
		return env
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return filepath.Join(".", ".cc-agent", "host.json")
	}
	return filepath.Join(home, ".cc-agent", "host.json")
}

func DefaultCloneRootForOS() string {
	switch runtime.GOOS {
	case "windows":
		return "E:/githome"
	case "darwin":
		home, err := os.UserHomeDir()
		if err == nil && home != "" {
			return filepath.Join(home, "githome")
		}
		return "/Users/gordon/githome"
	default:
		home, err := os.UserHomeDir()
		if err == nil && home != "" {
			return filepath.Join(home, "githome")
		}
		return "/tmp/githome"
	}
}

func Load(path string) (*HostConfig, error) {
	if path == "" {
		path = DefaultPath()
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var cfg HostConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return nil, err
	}
	if cfg.HostID == "" || cfg.CloudURL == "" || cfg.DeviceToken == "" {
		return nil, errors.New("incomplete host configuration: run 'cc-host pair' first")
	}
	if cfg.DefaultCloneRoot == "" {
		cfg.DefaultCloneRoot = DefaultCloneRootForOS()
	}
	if cfg.HeartbeatSec <= 0 {
		cfg.HeartbeatSec = 15
	}
	return &cfg, nil
}

func Save(path string, cfg *HostConfig) error {
	if path == "" {
		path = DefaultPath()
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if cfg.DefaultCloneRoot == "" {
		cfg.DefaultCloneRoot = DefaultCloneRootForOS()
	}
	if cfg.HeartbeatSec <= 0 {
		cfg.HeartbeatSec = 15
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	// Write atomically with strict 0600 permissions so DeviceToken is never world-readable.
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Chmod(tmp, 0o600); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, path)
}
