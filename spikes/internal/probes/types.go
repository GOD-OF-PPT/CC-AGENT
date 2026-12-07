package probes

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

// Report aggregates all Mac-side spike verification outputs (strictly redacted).
type Report struct {
	GeneratedAt string         `json:"generated_at"`
	HostOS      string         `json:"host_os"`
	GoVersion   string         `json:"go_version"`
	Codex       *CodexResult   `json:"codex,omitempty"`
	Claude      *ClaudeResult  `json:"claude,omitempty"`
	Droid       *DroidResult   `json:"droid,omitempty"`
	Antigravity *AGYResult     `json:"antigravity,omitempty"`
	Sessions    *SessionResult `json:"sessions,omitempty"`
}

// CreateTempGitWorkspace creates an isolated temporary git repository so probes
// never touch the user's real workspace or ~/.config.
func CreateTempGitWorkspace(prefix string) (string, func(), error) {
	dir, err := os.MkdirTemp("", prefix)
	if err != nil {
		return "", nil, err
	}
	cleanup := func() { _ = os.RemoveAll(dir) }

	// Initialize minimal git repo with a sample file and .agents/task/assets.
	if err := os.MkdirAll(filepath.Join(dir, ".agents", "task", "assets"), 0o755); err != nil {
		cleanup()
		return "", nil, err
	}
	if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("# spike temp workspace\n"), 0o644); err != nil {
		cleanup()
		return "", nil, err
	}
	cmd := exec.Command("git", "init", "-q")
	cmd.Dir = dir
	_ = cmd.Run()
	return dir, cleanup, nil
}

// WriteFallbackBlueCirclePNG writes a deterministic 64x64 solid blue background
// with a white circle in the center, used as backup input for Spike 11 if live
// Codex image generation times out.
func WriteFallbackBlueCirclePNG(dst string) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	const w, h = 64, 64
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	bg := color.RGBA{R: 30, G: 110, B: 235, A: 255}
	fg := color.RGBA{R: 255, G: 255, B: 255, A: 255}
	cx, cy, r2 := 32, 32, 18*18
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			dx, dy := x-cx, y-cy
			if dx*dx+dy*dy <= r2 {
				img.SetRGBA(x, y, fg)
			} else {
				img.SetRGBA(x, y, bg)
			}
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return err
	}
	return os.WriteFile(dst, buf.Bytes(), 0o644)
}

func extractJSONKeys(raw []byte) []string {
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	return keys
}

func compactSnippet(raw []byte, max int) string {
	var buf bytes.Buffer
	if err := json.Compact(&buf, raw); err != nil {
		s := string(raw)
		if len(s) > max {
			return s[:max] + "..."
		}
		return s
	}
	s := buf.String()
	if len(s) > max {
		return s[:max] + "..."
	}
	return s
}

func nowMS(start time.Time) int64 {
	return time.Since(start).Milliseconds()
}

func fmtErr(err error) string {
	if err == nil {
		return ""
	}
	return fmt.Sprintf("%v", err)
}
