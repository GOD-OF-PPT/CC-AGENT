//go:build windows

package rpc

import (
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows/registry"
)

// freshSystemPathDirs reads the current Windows User and Machine PATH entries from
// the Registry and expands %VAR% references. This lets long-running cc-host processes
// discover CLIs (such as DeepSeek Harness Desktop's dsh.cmd) installed after cc-host
// or its parent service started.
func freshSystemPathDirs() []string {
	type regSource struct {
		root registry.Key
		path string
	}
	sources := []regSource{
		{registry.CURRENT_USER, `Environment`},
		{registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Control\Session Manager\Environment`},
	}

	seen := make(map[string]bool)
	var dirs []string
	for _, src := range sources {
		k, err := registry.OpenKey(src.root, src.path, registry.QUERY_VALUE)
		if err != nil {
			continue
		}
		raw, _, err := k.GetStringValue("Path")
		_ = k.Close()
		if err != nil || strings.TrimSpace(raw) == "" {
			continue
		}
		expanded, err := registry.ExpandString(raw)
		if err == nil && strings.TrimSpace(expanded) != "" {
			raw = expanded
		}
		for _, part := range strings.Split(raw, string(os.PathListSeparator)) {
			clean := strings.TrimSpace(strings.Trim(part, `"`))
			if clean == "" {
				continue
			}
			clean = filepath.Clean(clean)
			key := strings.ToLower(clean)
			if seen[key] {
				continue
			}
			seen[key] = true
			dirs = append(dirs, clean)
		}
	}
	return dirs
}
