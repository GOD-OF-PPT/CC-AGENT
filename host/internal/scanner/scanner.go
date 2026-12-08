package scanner

import (
	"bufio"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/redact"
)

const activeWriteWindow = 60 * time.Second

func resolveBaseHome() string {
	if env := strings.TrimSpace(os.Getenv("CC_SCAN_HOME")); env != "" {
		return env
	}
	h, _ := os.UserHomeDir()
	return h
}

// ScanAll scans local Codex, Claude Code, Factory Droid, and Antigravity
// session stores in read-only mode (FR-EXT-01, FR-EXT-03).
func ScanAll() []protocol.ExternalSessionSummary {
	home := resolveBaseHome()
	if home == "" {
		return []protocol.ExternalSessionSummary{}
	}
	now := time.Now()
	var out []protocol.ExternalSessionSummary
	out = append(out, scanCodex(home, now)...)
	out = append(out, scanClaude(home, now)...)
	out = append(out, scanDroid(home, now)...)
	out = append(out, scanAntigravity(home, now)...)

	sort.Slice(out, func(i, j int) bool {
		return out[i].UpdatedAt > out[j].UpdatedAt
	})
	if len(out) > 200 {
		out = out[:200]
	}
	return out
}

func scanCodex(home string, now time.Time) []protocol.ExternalSessionSummary {
	idxPath := filepath.Join(home, ".codex", "session_index.jsonl")
	st, err := os.Stat(idxPath)
	if err != nil || st.IsDir() {
		return nil
	}
	f, err := os.Open(idxPath)
	if err != nil {
		return nil
	}
	defer f.Close()

	var out []protocol.ExternalSessionSummary
	br := bufio.NewReaderSize(f, 256*1024)
	for {
		line, err := br.ReadBytes('\n')
		if len(line) > 0 {
			var row struct {
				ID         string `json:"id"`
				ThreadID   string `json:"thread_id"`
				ThreadName string `json:"thread_name"`
				Title      string `json:"title"`
				Cwd        string `json:"cwd"`
				UpdatedAt  string `json:"updated_at"`
			}
			if json.Unmarshal(line, &row) == nil {
				id := row.ID
				if id == "" {
					id = row.ThreadID
				}
				if id == "" {
					continue
				}
				title := row.ThreadName
				if title == "" {
					title = row.Title
				}
				if title == "" {
					title = "Codex Session " + shortID(id)
				}
				upd := st.ModTime().UTC()
				if t, terr := time.Parse(time.RFC3339, row.UpdatedAt); terr == nil {
					upd = t.UTC()
				}
				out = append(out, protocol.ExternalSessionSummary{
					Harness:       protocol.HarnessKindCodex,
					ExternalId:    id,
					Title:         redact.String(truncate(title, 120)),
					Cwd:           row.Cwd,
					UpdatedAt:     upd.Format(time.RFC3339),
					ActiveWriting: now.Sub(upd) < activeWriteWindow,
				})
			}
		}
		if err != nil {
			break
		}
	}
	return out
}

func scanClaude(home string, now time.Time) []protocol.ExternalSessionSummary {
	root := filepath.Join(home, ".claude", "projects")
	if _, err := os.Stat(root); err != nil {
		return nil
	}
	var out []protocol.ExternalSessionSummary
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(d.Name(), ".jsonl") {
			return nil
		}
		info, ierr := d.Info()
		if ierr != nil {
			return nil
		}
		extID := strings.TrimSuffix(d.Name(), ".jsonl")
		title, cwd := peekJSONLTitleAndCwd(p, "Claude Session "+shortID(extID))
		mod := info.ModTime().UTC()
		out = append(out, protocol.ExternalSessionSummary{
			Harness:       protocol.HarnessKindClaude,
			ExternalId:    extID,
			Title:         redact.String(truncate(title, 120)),
			Cwd:           cwd,
			UpdatedAt:     mod.Format(time.RFC3339),
			ActiveWriting: now.Sub(mod) < activeWriteWindow,
		})
		return nil
	})
	return out
}

func scanDroid(home string, now time.Time) []protocol.ExternalSessionSummary {
	root := filepath.Join(home, ".factory", "sessions")
	if _, err := os.Stat(root); err != nil {
		return nil
	}
	var out []protocol.ExternalSessionSummary
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if !strings.HasSuffix(d.Name(), ".jsonl") && !strings.HasSuffix(d.Name(), ".json") {
			return nil
		}
		info, ierr := d.Info()
		if ierr != nil {
			return nil
		}
		extID := strings.TrimSuffix(strings.TrimSuffix(d.Name(), ".jsonl"), ".json")
		title, cwd := peekJSONLTitleAndCwd(p, "Droid Session "+shortID(extID))
		mod := info.ModTime().UTC()
		out = append(out, protocol.ExternalSessionSummary{
			Harness:       protocol.HarnessKindDroid,
			ExternalId:    extID,
			Title:         redact.String(truncate(title, 120)),
			Cwd:           cwd,
			UpdatedAt:     mod.Format(time.RFC3339),
			ActiveWriting: now.Sub(mod) < activeWriteWindow,
		})
		return nil
	})
	return out
}

func scanAntigravity(home string, now time.Time) []protocol.ExternalSessionSummary {
	root := filepath.Join(home, ".gemini", "antigravity-cli", "conversations")
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil
	}
	var out []protocol.ExternalSessionSummary
	for _, entry := range entries {
		info, ierr := entry.Info()
		if ierr != nil {
			continue
		}
		extID := strings.TrimSuffix(entry.Name(), filepath.Ext(entry.Name()))
		mod := info.ModTime().UTC()
		out = append(out, protocol.ExternalSessionSummary{
			Harness:       protocol.HarnessKindAntigravity,
			ExternalId:    extID,
			Title:         "Antigravity Conversation " + shortID(extID),
			UpdatedAt:     mod.Format(time.RFC3339),
			ActiveWriting: now.Sub(mod) < activeWriteWindow,
		})
	}
	return out
}

func peekJSONLTitleAndCwd(filePath, fallbackTitle string) (string, string) {
	f, err := os.Open(filePath)
	if err != nil {
		return fallbackTitle, ""
	}
	defer f.Close()

	br := bufio.NewReaderSize(f, 64*1024)
	title := ""
	cwd := ""
	for i := 0; i < 25; i++ {
		line, err := br.ReadBytes('\n')
		if len(line) > 0 {
			var obj map[string]any
			if json.Unmarshal(line, &obj) == nil {
				if cwd == "" {
					if v, ok := obj["cwd"].(string); ok {
						cwd = v
					}
				}
				if title == "" {
					for _, key := range []string{"title", "summary", "sessionTitle", "prompt"} {
						if v, ok := obj[key].(string); ok && strings.TrimSpace(v) != "" {
							title = strings.TrimSpace(v)
							break
						}
					}
				}
				if title == "" {
					if msg, ok := obj["message"].(map[string]any); ok {
						role, _ := msg["role"].(string)
						if role == "" || role == "user" {
							if extracted := extractMessageText(msg["content"]); extracted != "" {
								title = extracted
							}
						}
					}
				}
			}
		}
		if err != nil || (title != "" && cwd != "") {
			break
		}
	}
	if title == "" {
		title = fallbackTitle
	}
	return title, cwd
}

func extractMessageText(content any) string {
	switch v := content.(type) {
	case string:
		return cleanTitleLine(v)
	case []any:
		for _, item := range v {
			if m, ok := item.(map[string]any); ok {
				typ, _ := m["type"].(string)
				if typ == "" || typ == "text" || typ == "input_text" {
					if text, ok := m["text"].(string); ok {
						if cleaned := cleanTitleLine(text); cleaned != "" {
							return cleaned
						}
					}
				}
			}
		}
	}
	return ""
}

func cleanTitleLine(s string) string {
	s = strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(s, "\r", " "), "\n", " "))
	if s == "" || strings.HasPrefix(s, "<") {
		return ""
	}
	return s
}

func shortID(id string) string {
	if len(id) <= 8 {
		return id
	}
	return id[:8]
}

func truncate(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen] + "…"
}

type LockStatus struct {
	Found         bool   `json:"found"`
	ActiveWriting bool   `json:"activeWriting"`
	Reason        string `json:"reason,omitempty"`
	Cwd           string `json:"cwd,omitempty"`
	UpdatedAt     string `json:"updatedAt,omitempty"`
}

// CheckActiveLock re-checks whether an external local CLI session is currently actively
// modified (within activeWriteWindow) before Cloud takes it over (FR-EXT-02, FR-EXT-03).
func CheckActiveLock(harness protocol.HarnessKind, externalID string) LockStatus {
	items := ScanAll()
	for _, item := range items {
		if item.Harness == harness && item.ExternalId == externalID {
			reason := ""
			if item.ActiveWriting {
				reason = "session file was modified within the last 60 seconds; local desktop/terminal CLI may still be active"
			}
			return LockStatus{
				Found:         true,
				ActiveWriting: item.ActiveWriting,
				Reason:        reason,
				Cwd:           item.Cwd,
				UpdatedAt:     item.UpdatedAt,
			}
		}
	}
	return LockStatus{Found: false, ActiveWriting: false}
}
