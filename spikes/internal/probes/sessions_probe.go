package probes

import (
	"bufio"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// StoreInfo describes the sanitized on-disk schema of a CLI's local session store.
type StoreInfo struct {
	Path        string   `json:"path"`
	Exists      bool     `json:"exists"`
	Format      string   `json:"format"`
	EntryCount  int      `json:"entry_count"`
	SampleKeys  []string `json:"sample_keys,omitempty"`
	Notes       string   `json:"notes,omitempty"`
}

// SessionResult aggregates external session storage findings (FR-EXT-01/02).
type SessionResult struct {
	Codex       StoreInfo `json:"codex"`
	Claude      StoreInfo `json:"claude"`
	Droid       StoreInfo `json:"droid"`
	Antigravity StoreInfo `json:"antigravity"`
}

// RunSessionsProbe inspects local session store directories and top-level schema
// keys only (zero private conversation text is read or recorded).
func RunSessionsProbe() *SessionResult {
	home, _ := os.UserHomeDir()
	res := &SessionResult{}

	// 1. Codex: ~/.codex/session_index.jsonl + ~/.codex/sessions + thread_history_1.sqlite
	codexIdx := filepath.Join(home, ".codex", "session_index.jsonl")
	res.Codex = StoreInfo{Path: "~/.codex/session_index.jsonl (+ sessions/ & thread_history_1.sqlite)", Format: "JSONL + SQLite"}
	if st, err := os.Stat(codexIdx); err == nil && !st.IsDir() {
		res.Codex.Exists = true
		cnt, keys := inspectJSONLKeys(codexIdx)
		res.Codex.EntryCount = cnt
		res.Codex.SampleKeys = keys
		res.Codex.Notes = "Also supports codex app-server thread/list & thread/read RPCs"
	}

	// 2. Claude Code: ~/.claude/projects/*/*.jsonl
	claudeDir := filepath.Join(home, ".claude", "projects")
	res.Claude = StoreInfo{Path: "~/.claude/projects/*/*.jsonl", Format: "JSONL per session"}
	if entries, err := os.ReadDir(claudeDir); err == nil {
		res.Claude.Exists = true
		var sampleFile string
		count := 0
		for _, proj := range entries {
			if !proj.IsDir() {
				continue
			}
			files, _ := os.ReadDir(filepath.Join(claudeDir, proj.Name()))
			for _, f := range files {
				if strings.HasSuffix(f.Name(), ".jsonl") {
					count++
					if sampleFile == "" {
						sampleFile = filepath.Join(claudeDir, proj.Name(), f.Name())
					}
				}
			}
		}
		res.Claude.EntryCount = count
		if sampleFile != "" {
			_, keys := inspectJSONLKeys(sampleFile)
			res.Claude.SampleKeys = keys
		}
		res.Claude.Notes = "Resumable via claude --resume <uuid>"
	}

	// 3. Factory Droid: ~/.factory/sessions
	droidDir := filepath.Join(home, ".factory", "sessions")
	res.Droid = StoreInfo{Path: "~/.factory/sessions", Format: "Directory tree (JSONL/JSON)"}
	if _, err := os.ReadDir(droidDir); err == nil {
		res.Droid.Exists = true
		count := 0
		var sampleFile string
		_ = filepath.WalkDir(droidDir, func(p string, d os.DirEntry, werr error) error {
			if werr != nil || d.IsDir() {
				return nil
			}
			if strings.HasSuffix(d.Name(), ".jsonl") || strings.HasSuffix(d.Name(), ".json") {
				count++
				if sampleFile == "" && strings.HasSuffix(d.Name(), ".jsonl") {
					sampleFile = p
				}
			}
			return nil
		})
		res.Droid.EntryCount = count
		if sampleFile != "" {
			_, keys := inspectJSONLKeys(sampleFile)
			res.Droid.SampleKeys = keys
		}
		res.Droid.Notes = "Also supports droid exec --output-format acp session/list & session/load"
	}

	// 4. Antigravity CLI: ~/.gemini/antigravity-cli/conversations + conversation_summaries.db
	agyDir := filepath.Join(home, ".gemini", "antigravity-cli", "conversations")
	res.Antigravity = StoreInfo{Path: "~/.gemini/antigravity-cli/conversations (+ conversation_summaries.db & ConversationService)", Format: "Files + SQLite + Connect HTTP / ACP"}
	if entries, err := os.ReadDir(agyDir); err == nil {
		res.Antigravity.Exists = true
		res.Antigravity.EntryCount = len(entries)
		res.Antigravity.Notes = "CLI resumable via agy --conversation <id> or agy acp session/list + session/load"
	}

	return res
}

func inspectJSONLKeys(path string) (int, []string) {
	f, err := os.Open(path)
	if err != nil {
		return 0, nil
	}
	defer f.Close()

	br := bufio.NewReaderSize(f, 256*1024)
	count := 0
	var firstKeys []string
	for {
		line, err := br.ReadBytes('\n')
		if len(line) > 0 {
			trimmed := strings.TrimSpace(string(line))
			if strings.HasPrefix(trimmed, "{") {
				count++
				if len(firstKeys) == 0 {
					firstKeys = extractJSONKeys([]byte(trimmed))
					sort.Strings(firstKeys)
				}
			}
		}
		if err != nil {
			break
		}
	}
	return count, firstKeys
}
