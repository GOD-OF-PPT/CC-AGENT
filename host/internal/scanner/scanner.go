package scanner

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/redact"
	"cc-agent/host/internal/rpc"
)

const (
	activeWriteWindow      = 60 * time.Second
	codexTurnLivenessWindow = 30 * time.Minute
)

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
	out = append(out, scanDsh(home, now)...)

	sort.Slice(out, func(i, j int) bool {
		return out[i].UpdatedAt > out[j].UpdatedAt
	})
	if len(out) > 1000 {
		out = out[:1000]
	}
	return out
}

// ScanAllWithFingerprint returns external session summaries along with a stable SHA-256
// fingerprint. When ifNoneMatch matches the current fingerprint, items is nil and
// unchanged is true so callers can skip serializing and transmitting unchanged scan payloads.
func ScanAllWithFingerprint(ifNoneMatch string) ([]protocol.ExternalSessionSummary, string, bool) {
	items := ScanAll()
	raw, err := json.Marshal(items)
	if err != nil {
		return items, "", false
	}
	sum := sha256.Sum256(raw)
	fp := hex.EncodeToString(sum[:])
	if trimmed := strings.TrimSpace(ifNoneMatch); trimmed != "" && trimmed == fp {
		return nil, fp, true
	}
	return items, fp, false
}

type codexIndexMeta struct {
	id        string
	title     string
	cwd       string
	updatedAt time.Time
}

func indexCodexRolloutFiles(home string) map[string]string {
	sessionsDir := filepath.Join(home, ".codex", "sessions")
	byID := make(map[string]string)
	if _, err := os.Stat(sessionsDir); err != nil {
		return byID
	}
	uuidRe := regexp.MustCompile(`([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.jsonl$`)
	_ = filepath.WalkDir(sessionsDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(d.Name(), ".jsonl") {
			return nil
		}
		if m := uuidRe.FindStringSubmatch(d.Name()); len(m) == 2 {
			byID[strings.ToLower(m[1])] = p
			return nil
		}
		stem := strings.TrimSuffix(d.Name(), ".jsonl")
		if stem != "" {
			byID[strings.ToLower(stem)] = p
		}
		return nil
	})
	return byID
}

var (
	codexIndexCacheMu sync.Mutex
	codexIndexCache   struct {
		path string
		stat fileStatKey
		byID map[string]codexIndexMeta
	}

	codexRolloutCacheMu sync.Mutex
	codexRolloutCache   = make(map[string]cachedCodexRollout)

	fileMetaCacheMu sync.Mutex
	fileMetaCache   = make(map[string]cachedFileMeta)
)

type fileStatKey struct {
	size    int64
	modNano int64
}

type cachedCodexRollout struct {
	stat          fileStatKey
	isSubagent    bool
	hasTailState  bool
	lastEventTS   time.Time
	seenLifecycle bool
	inTurn        bool
	hasPeekMeta   bool
	inferredTitle string
	inferredCwd   string
}

type cachedFileMeta struct {
	stat         fileStatKey
	isSubagent   bool
	isEmptyProbe bool
	title        string
	cwd          string
	isUserChat   bool
}

const maxScannerFileCacheEntries = 4096

func statKeyFromFileInfo(fi fs.FileInfo) fileStatKey {
	return fileStatKey{
		size:    fi.Size(),
		modNano: fi.ModTime().UnixNano(),
	}
}

func readCodexSessionIndex(home string) map[string]codexIndexMeta {
	byID := make(map[string]codexIndexMeta)
	idxPath := filepath.Join(home, ".codex", "session_index.jsonl")
	st, err := os.Stat(idxPath)
	if err != nil || st.IsDir() {
		return byID
	}
	sk := statKeyFromFileInfo(st)
	codexIndexCacheMu.Lock()
	if codexIndexCache.path == idxPath && codexIndexCache.stat == sk && codexIndexCache.byID != nil {
		cached := codexIndexCache.byID
		codexIndexCacheMu.Unlock()
		return cached
	}
	codexIndexCacheMu.Unlock()

	f, err := os.Open(idxPath)
	if err != nil {
		return byID
	}
	defer f.Close()

	br := bufio.NewReaderSize(f, 256*1024)
	for {
		line, rerr := br.ReadBytes('\n')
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
				id := strings.TrimSpace(row.ID)
				if id == "" {
					id = strings.TrimSpace(row.ThreadID)
				}
				if id == "" {
					continue
				}
				key := strings.ToLower(id)
				prev := byID[key]
				title := strings.TrimSpace(row.ThreadName)
				if title == "" {
					title = strings.TrimSpace(row.Title)
				}
				if title == "" {
					title = prev.title
				}
				cwd := strings.TrimSpace(row.Cwd)
				if cwd == "" {
					cwd = prev.cwd
				}
				upd := prev.updatedAt
				if t, terr := time.Parse(time.RFC3339Nano, row.UpdatedAt); terr == nil {
					upd = t.UTC()
				} else if t, terr := time.Parse(time.RFC3339, row.UpdatedAt); terr == nil {
					upd = t.UTC()
				}
				byID[key] = codexIndexMeta{
					id:        id,
					title:     title,
					cwd:       cwd,
					updatedAt: upd,
				}
			}
		}
		if rerr != nil {
			break
		}
	}
	codexIndexCacheMu.Lock()
	codexIndexCache.path = idxPath
	codexIndexCache.stat = sk
	codexIndexCache.byID = byID
	codexIndexCacheMu.Unlock()
	return byID
}

func scanCodex(home string, now time.Time) []protocol.ExternalSessionSummary {
	rolloutPaths := indexCodexRolloutFiles(home)
	if len(rolloutPaths) == 0 {
		return nil
	}
	indexByID := readCodexSessionIndex(home)
	var out []protocol.ExternalSessionSummary

	for lowerID, filePath := range rolloutPaths {
		fi, err := os.Stat(filePath)
		if err != nil || fi.IsDir() {
			continue
		}
		sk := statKeyFromFileInfo(fi)
		codexRolloutCacheMu.Lock()
		cached, hit := codexRolloutCache[filePath]
		codexRolloutCacheMu.Unlock()
		if !hit || cached.stat != sk {
			cached = cachedCodexRollout{
				stat:       sk,
				isSubagent: isCodexSubagentOrInternalRollout(filePath),
			}
		}
		if cached.isSubagent {
			codexRolloutCacheMu.Lock()
			if len(codexRolloutCache) > maxScannerFileCacheEntries {
				clear(codexRolloutCache)
			}
			codexRolloutCache[filePath] = cached
			codexRolloutCacheMu.Unlock()
			continue
		}
		meta, hasMeta := indexByID[lowerID]
		extID := lowerID
		if hasMeta && meta.id != "" {
			extID = meta.id
		}
		upd := fi.ModTime().UTC()
		if hasMeta && !meta.updatedAt.IsZero() && meta.updatedAt.After(upd) {
			upd = meta.updatedAt
		}
		var activeWriting bool
		fileSize := fi.Size()
		// On Windows NTFS, open write handles can lag directory ModTime/Size until opened;
		// force a live handle inspection when session_index reports a newer timestamp.
		winIndexNewer := runtime.GOOS == "windows" && hasMeta && !meta.updatedAt.IsZero() && meta.updatedAt.After(fi.ModTime().UTC())
		// Reuse cached tail lifecycle for quiescent historical rollouts (>2m old, not inTurn,
		// unchanged size+mtime) while still live-inspecting active/recent files (NTFS-safe).
		if !winIndexNewer && cached.hasTailState && !cached.inTurn && now.Sub(fi.ModTime().UTC()) >= activeWriteWindow*2 {
			if !cached.lastEventTS.IsZero() && cached.lastEventTS.After(upd) {
				upd = cached.lastEventTS
			}
			if cached.seenLifecycle {
				activeWriting = false
			} else {
				activeWriting = now.Sub(upd) < activeWriteWindow
			}
		} else {
			var lastEvTS time.Time
			var seenLC, inTurn bool
			var liveSize int64
			upd, activeWriting, lastEvTS, seenLC, inTurn, liveSize = inspectCodexRolloutStateDetailed(filePath, upd, now)
			if liveSize > 0 {
				fileSize = liveSize
			}
			cached.hasTailState = true
			cached.lastEventTS = lastEvTS
			cached.seenLifecycle = seenLC
			cached.inTurn = inTurn
		}
		title := ""
		cwd := ""
		if hasMeta {
			title = meta.title
			cwd = meta.cwd
		}
		if title == "" || cwd == "" {
			if !cached.hasPeekMeta {
				cached.inferredTitle, cached.inferredCwd = peekJSONLTitleAndCwd(filePath, "")
				cached.hasPeekMeta = true
			}
			if title == "" {
				title = cached.inferredTitle
			}
			if cwd == "" {
				cwd = cached.inferredCwd
			}
		}
		codexRolloutCacheMu.Lock()
		if len(codexRolloutCache) > maxScannerFileCacheEntries {
			clear(codexRolloutCache)
		}
		codexRolloutCache[filePath] = cached
		codexRolloutCacheMu.Unlock()
		if title == "" {
			title = "Codex Session " + shortID(extID)
		}
		out = append(out, protocol.ExternalSessionSummary{
			Harness:       protocol.HarnessKindCodex,
			ExternalId:    extID,
			Title:         redact.String(truncate(title, 120)),
			Cwd:           cwd,
			UpdatedAt:     upd.Format(time.RFC3339),
			ActiveWriting: activeWriting,
			FilePath:      filePath,
			FileSize:      fileSize,
		})
	}
	return out
}

// inspectCodexRolloutState reads the tail (up to 64KB) of a Codex rollout JSONL file
// using an open handle (bypassing stale Windows NTFS directory ModTime on active handles)
// to extract the latest event timestamp and turn lifecycle state (task_started vs task_complete/turn_aborted).
func inspectCodexRolloutState(filePath string, baseUpd time.Time, now time.Time) (time.Time, bool) {
	upd, active, _, _, _, _ := inspectCodexRolloutStateDetailed(filePath, baseUpd, now)
	return upd, active
}

func inspectCodexRolloutStateDetailed(filePath string, baseUpd time.Time, now time.Time) (time.Time, bool, time.Time, bool, bool, int64) {
	f, err := os.Open(filePath)
	if err != nil {
		return baseUpd, now.Sub(baseUpd) < activeWriteWindow, time.Time{}, false, false, 0
	}
	defer f.Close()

	st, err := f.Stat()
	if err != nil {
		return baseUpd, now.Sub(baseUpd) < activeWriteWindow, time.Time{}, false, false, 0
	}
	upd := baseUpd
	if mt := st.ModTime().UTC(); mt.After(upd) {
		upd = mt
	}

	const tailCap int64 = 64 * 1024
	size := st.Size()
	if size > tailCap {
		_, _ = f.Seek(size-tailCap, io.SeekStart)
	}
	raw, err := io.ReadAll(io.LimitReader(f, tailCap))
	if err != nil || len(raw) == 0 {
		return upd, now.Sub(upd) < activeWriteWindow, time.Time{}, false, false, size
	}
	text := string(raw)
	if size > tailCap {
		if idx := strings.IndexByte(text, '\n'); idx >= 0 && idx+1 < len(text) {
			text = text[idx+1:]
		}
	}

	seenLifecycle := false
	inTurn := false
	var lastEventTS time.Time

	for _, line := range strings.Split(text, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		var row struct {
			Timestamp string `json:"timestamp"`
			Type      string `json:"type"`
			Payload   struct {
				Type string `json:"type"`
				Role string `json:"role"`
			} `json:"payload"`
		}
		if json.Unmarshal([]byte(trimmed), &row) != nil {
			continue
		}
		var lineTS time.Time
		if row.Timestamp != "" {
			if t, terr := time.Parse(time.RFC3339Nano, row.Timestamp); terr == nil {
				lineTS = t.UTC()
			} else if t, terr := time.Parse(time.RFC3339, row.Timestamp); terr == nil {
				lineTS = t.UTC()
			}
			if !lineTS.IsZero() && lineTS.After(lastEventTS) {
				lastEventTS = lineTS
			}
		}
		switch row.Type {
		case "event_msg":
			switch row.Payload.Type {
			case "task_started", "turn_started":
				seenLifecycle = true
				inTurn = true
			case "task_complete", "turn_aborted", "turn_complete":
				seenLifecycle = true
				inTurn = false
			}
		case "turn_context":
			if !inTurn && !lineTS.IsZero() && now.Sub(lineTS) < activeWriteWindow {
				inTurn = true
			}
		case "response_item":
			if row.Payload.Role == "user" && !inTurn && !lineTS.IsZero() && now.Sub(lineTS) < activeWriteWindow {
				inTurn = true
			}
		}
	}

	if !lastEventTS.IsZero() && lastEventTS.After(upd) {
		upd = lastEventTS
	}
	if seenLifecycle {
		return upd, inTurn && now.Sub(upd) < codexTurnLivenessWindow, lastEventTS, true, inTurn, size
	}
	return upd, now.Sub(upd) < activeWriteWindow, lastEventTS, false, inTurn, size
}

// isCodexSubagentOrInternalRollout inspects the opening session_meta line of a Codex
// rollout JSONL file and returns true when the thread is a spawned subagent (e.g. Ultra /
// spawn_agent / review / compact) or internal background worker (memory_consolidation /
// guardian) rather than a top-level user conversation. Manual user /fork threads keep a
// top-level source ("vscode" / "cli") and are NOT filtered.
func isCodexSubagentOrInternalRollout(filePath string) bool {
	f, err := os.Open(filePath)
	if err != nil {
		return false
	}
	defer f.Close()

	br := bufio.NewReaderSize(f, 32*1024)
	for i := 0; i < 3; i++ {
		line, rerr := br.ReadBytes('\n')
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 && trimmed[0] == '{' {
			var rec struct {
				Type    string          `json:"type"`
				Payload json.RawMessage `json:"payload"`
			}
			if json.Unmarshal(trimmed, &rec) == nil && rec.Type == "session_meta" && len(rec.Payload) > 0 {
				return isCodexSubagentPayload(rec.Payload)
			}
		}
		if rerr != nil {
			break
		}
	}
	return false
}

func isCodexSubagentPayload(raw json.RawMessage) bool {
	var payload struct {
		Source         json.RawMessage `json:"source"`
		ParentThreadID string          `json:"parent_thread_id"`
		ParentCamel    string          `json:"parentThreadId"`
		AgentNickname  string          `json:"agent_nickname"`
		AgentNickCamel string          `json:"agentNickname"`
		AgentRole      string          `json:"agent_role"`
		AgentRoleCamel string          `json:"agentRole"`
		AgentPath      string          `json:"agent_path"`
		AgentPathCamel string          `json:"agentPath"`
		IsSubagent     bool            `json:"is_subagent"`
		IsSubCamel     bool            `json:"isSubagent"`
	}
	if json.Unmarshal(raw, &payload) != nil {
		return false
	}
	if payload.IsSubagent || payload.IsSubCamel ||
		strings.TrimSpace(payload.ParentThreadID) != "" ||
		strings.TrimSpace(payload.ParentCamel) != "" ||
		strings.TrimSpace(payload.AgentNickname) != "" ||
		strings.TrimSpace(payload.AgentNickCamel) != "" ||
		strings.TrimSpace(payload.AgentRole) != "" ||
		strings.TrimSpace(payload.AgentRoleCamel) != "" ||
		strings.TrimSpace(payload.AgentPath) != "" ||
		strings.TrimSpace(payload.AgentPathCamel) != "" {
		return true
	}
	srcTrimmed := bytes.TrimSpace(payload.Source)
	if len(srcTrimmed) == 0 {
		return false
	}
	if srcTrimmed[0] == '"' {
		var s string
		if json.Unmarshal(srcTrimmed, &s) == nil {
			switch strings.ToLower(strings.TrimSpace(s)) {
			case "subagent", "sub_agent", "internal", "memory_consolidation", "guardian", "compact", "review":
				return true
			}
		}
		return false
	}
	if srcTrimmed[0] == '{' {
		var obj map[string]json.RawMessage
		if json.Unmarshal(srcTrimmed, &obj) == nil {
			for k := range obj {
				switch strings.ToLower(strings.TrimSpace(k)) {
				case "subagent", "sub_agent", "internal", "thread_spawn", "threadspawn":
					return true
				}
			}
		}
	}
	return false
}

func isClaudeSubagentFile(filePath, fileName string) bool {
	if strings.Contains(strings.ToLower(filepath.ToSlash(filePath)), "/subagents/") {
		return true
	}
	if strings.HasPrefix(strings.ToLower(fileName), "agent-") {
		return true
	}
	f, err := os.Open(filePath)
	if err != nil {
		return false
	}
	defer f.Close()
	br := bufio.NewReaderSize(f, 8*1024)
	for i := 0; i < 3; i++ {
		line, rerr := br.ReadBytes('\n')
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 && trimmed[0] == '{' {
			var rec struct {
				IsSidechain bool `json:"isSidechain"`
			}
			if json.Unmarshal(trimmed, &rec) == nil && rec.IsSidechain {
				return true
			}
		}
		if rerr != nil {
			break
		}
	}
	return false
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
		sk := statKeyFromFileInfo(info)
		cacheKey := "claude:" + p
		fileMetaCacheMu.Lock()
		cached, hit := fileMetaCache[cacheKey]
		fileMetaCacheMu.Unlock()
		if !hit || cached.stat != sk {
			sub := isClaudeSubagentFile(p, d.Name())
			title, cwd := "", ""
			if !sub {
				title, cwd = peekJSONLTitleAndCwd(p, "Claude Session "+shortID(extID))
			}
			cached = cachedFileMeta{
				stat:       sk,
				isSubagent: sub,
				title:      title,
				cwd:        cwd,
			}
			fileMetaCacheMu.Lock()
			if len(fileMetaCache) > maxScannerFileCacheEntries {
				clear(fileMetaCache)
			}
			fileMetaCache[cacheKey] = cached
			fileMetaCacheMu.Unlock()
		}
		if cached.isSubagent {
			return nil
		}
		mod := info.ModTime().UTC()
		out = append(out, protocol.ExternalSessionSummary{
			Harness:       protocol.HarnessKindClaude,
			ExternalId:    extID,
			Title:         redact.String(truncate(cached.title, 120)),
			Cwd:           cached.cwd,
			UpdatedAt:     mod.Format(time.RFC3339),
			ActiveWriting: now.Sub(mod) < activeWriteWindow,
			FilePath:      p,
			FileSize:      info.Size(),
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
		// Skip Droid per-session settings sidecar files (<uuid>.settings.json)
		if strings.HasSuffix(strings.ToLower(d.Name()), ".settings.json") {
			return nil
		}
		info, ierr := d.Info()
		if ierr != nil {
			return nil
		}
		extID := strings.TrimSuffix(strings.TrimSuffix(d.Name(), ".jsonl"), ".json")
		sk := statKeyFromFileInfo(info)
		cacheKey := "droid:" + p
		fileMetaCacheMu.Lock()
		cached, hit := fileMetaCache[cacheKey]
		fileMetaCacheMu.Unlock()
		if !hit || cached.stat != sk {
			title, cwd := peekJSONLTitleAndCwd(p, "Droid Session "+shortID(extID))
			emptyProbe := isEmptyDroidProbeFile(p, title, info.Size())
			cached = cachedFileMeta{
				stat:         sk,
				isEmptyProbe: emptyProbe,
				title:        title,
				cwd:          cwd,
			}
			fileMetaCacheMu.Lock()
			if len(fileMetaCache) > maxScannerFileCacheEntries {
				clear(fileMetaCache)
			}
			fileMetaCache[cacheKey] = cached
			fileMetaCacheMu.Unlock()
		}
		if cached.isEmptyProbe {
			return nil
		}
		mod := info.ModTime().UTC()
		out = append(out, protocol.ExternalSessionSummary{
			Harness:       protocol.HarnessKindDroid,
			ExternalId:    extID,
			Title:         redact.String(truncate(cached.title, 120)),
			Cwd:           cached.cwd,
			UpdatedAt:     mod.Format(time.RFC3339),
			ActiveWriting: now.Sub(mod) < activeWriteWindow,
			FilePath:      p,
			FileSize:      info.Size(),
		})
		return nil
	})
	return out
}

// isEmptyDroidProbeFile filters out empty 0-message "New Session" transcripts created by
// Factory Droid ACP initialization probes while preserving real Droid chats.
func isEmptyDroidProbeFile(filePath, title string, size int64) bool {
	trimmed := strings.TrimSpace(title)
	isGenericOrNew := strings.EqualFold(trimmed, "New Session") || strings.HasPrefix(trimmed, "Droid Session ")
	if !isGenericOrNew || size >= 2048 {
		return false
	}
	raw, err := os.ReadFile(filePath)
	if err != nil {
		return false
	}
	text := string(raw)
	for _, line := range strings.Split(text, "\n") {
		lt := strings.TrimSpace(line)
		if lt == "" {
			continue
		}
		var obj map[string]any
		if json.Unmarshal([]byte(lt), &obj) != nil {
			continue
		}
		if t, _ := obj["type"].(string); t == "message" {
			return false
		}
		if _, hasMsg := obj["message"]; hasMsg {
			return false
		}
		if p, _ := obj["prompt"].(string); strings.TrimSpace(p) != "" {
			return false
		}
	}
	return true
}

type agyConversationMeta struct {
	ID     string
	Status string
	Title  string
}

var (
	agyConvLineRe = regexp.MustCompile(
		`^([A-Za-z0-9][A-Za-z0-9_-]{7,})\s+\d+(?:\.\d+)?\s*(?:B|KB|MB|GB|TB|KiB|MiB|GiB|bytes)?\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+(\S+)(?:\s+(.*))?$`,
	)
	agyConvCacheMu sync.Mutex
	agyConvCache   struct {
		home        string
		fingerprint string
		fetchedAt   time.Time
		hasRunning  bool
		ok          bool
		items       map[string]agyConversationMeta
	}
	listAGYConversationsFn      = fetchAGYConversationsList
	listAGYConversationsCustom  = false

	agyDesktopCacheMu sync.Mutex
	agyDesktopCache   struct {
		dbPath      string
		fingerprint string
		fetchedAt   time.Time
		hasRunning  bool
		ok          bool
		rows        []agyDesktopSummaryRow
	}
	agyUserReqRe      = regexp.MustCompile(`(?s)<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>`)
	agyActiveWsRe     = regexp.MustCompile(`(?m)Active Workspaces:\s*\r?\n-\s+([^\r\n]+)`)
)

type agyDesktopSummaryRow struct {
	ConversationID   string `json:"conversation_id"`
	Title            string `json:"title"`
	StepCount        int    `json:"step_count"`
	LastModifiedTime string `json:"last_modified_time"`
	WorkspaceURIs    string `json:"workspace_uris"`
	Status           string `json:"status"`
	NotFullyIdle     int    `json:"not_fully_idle"`
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

func fileURIToLocalPath(rawURI string) string {
	trimmed := strings.TrimSpace(rawURI)
	if trimmed == "" {
		return ""
	}
	if !strings.HasPrefix(strings.ToLower(trimmed), "file://") {
		return filepath.Clean(trimmed)
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		rawPath := strings.TrimPrefix(trimmed, "file://")
		if unesc, uerr := url.PathUnescape(rawPath); uerr == nil {
			rawPath = unesc
		}
		return filepath.Clean(rawPath)
	}
	p := u.Path
	if unesc, uerr := url.PathUnescape(p); uerr == nil {
		p = unesc
	}
	if u.Host != "" && !strings.EqualFold(u.Host, "localhost") {
		p = "//" + u.Host + p
	}
	if len(p) >= 3 && p[0] == '/' && isASCIIAlpha(p[1]) && p[2] == ':' {
		p = p[1:]
		return strings.ReplaceAll(p, "/", `\`)
	}
	if p == "" {
		return ""
	}
	return filepath.Clean(p)
}

func firstWorkspacePathFromURIsJSON(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	var uris []string
	if json.Unmarshal([]byte(trimmed), &uris) == nil {
		for _, uri := range uris {
			if p := fileURIToLocalPath(uri); p != "" {
				return p
			}
		}
	}
	if strings.HasPrefix(strings.ToLower(trimmed), "file://") {
		return fileURIToLocalPath(trimmed)
	}
	return ""
}

func parseAntigravitySummaryTimestamp(raw string) (time.Time, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}, false
	}
	layouts := []string{
		time.RFC3339Nano,
		time.RFC3339,
		"2006-01-02 15:04:05.999999999-07:00",
		"2006-01-02 15:04:05-07:00",
		"2006-01-02 15:04:05.999999999Z07:00",
		"2006-01-02 15:04:05.999999999",
		"2006-01-02 15:04:05",
	}
	for _, layout := range layouts {
		if ts, err := time.Parse(layout, s); err == nil {
			return ts.UTC(), true
		}
	}
	return time.Time{}, false
}

func resolveSQLite3Binary() string {
	if p, err := exec.LookPath("sqlite3"); err == nil && p != "" {
		return p
	}
	for _, cand := range []string{"/usr/bin/sqlite3", "/opt/homebrew/bin/sqlite3", "/usr/local/bin/sqlite3"} {
		if st, err := os.Stat(cand); err == nil && !st.IsDir() {
			return cand
		}
	}
	return ""
}

func computeAntigravitySummariesFingerprint(dbPath string) string {
	var b strings.Builder
	for _, p := range []string{dbPath, dbPath + "-wal", dbPath + "-shm"} {
		if st, err := os.Stat(p); err == nil {
			fmt.Fprintf(&b, "%s:%d:%d;", filepath.Base(p), st.Size(), st.ModTime().UnixNano())
		}
	}
	return b.String()
}

func loadAntigravityDesktopSummariesCached(dbPath string, now time.Time) ([]agyDesktopSummaryRow, bool) {
	fp := computeAntigravitySummariesFingerprint(dbPath)
	if fp == "" {
		return nil, false
	}
	agyDesktopCacheMu.Lock()
	if agyDesktopCache.ok && agyDesktopCache.dbPath == dbPath && agyDesktopCache.fingerprint == fp {
		ttl := 60 * time.Second
		if agyDesktopCache.hasRunning {
			ttl = 5 * time.Second
		}
		if now.Sub(agyDesktopCache.fetchedAt) < ttl {
			rows := agyDesktopCache.rows
			agyDesktopCacheMu.Unlock()
			return rows, true
		}
	}
	agyDesktopCacheMu.Unlock()

	sqliteBin := resolveSQLite3Binary()
	if sqliteBin == "" {
		return nil, false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	const query = `SELECT conversation_id, title, step_count, last_modified_time, workspace_uris, status, not_fully_idle FROM conversation_summaries WHERE parent_conversation_id = '' AND nesting_depth = 0 AND killed = 0 AND step_count > 0 ORDER BY last_modified_time DESC;`
	cmd := exec.CommandContext(ctx, sqliteBin, "-json", dbPath, query)
	cmd.Env = rpc.DefaultEnv()
	raw, err := cmd.Output()
	if err != nil {
		return nil, false
	}
	trimmed := bytes.TrimSpace(raw)
	var rows []agyDesktopSummaryRow
	if len(trimmed) > 0 {
		if err := json.Unmarshal(trimmed, &rows); err != nil {
			return nil, false
		}
	}
	hasRunning := false
	for _, r := range rows {
		if isAntigravityRunningStatus(r.Status) || strings.Contains(strings.ToUpper(r.Status), "RUNNING") || r.NotFullyIdle != 0 {
			hasRunning = true
			break
		}
	}
	agyDesktopCacheMu.Lock()
	agyDesktopCache.dbPath = dbPath
	agyDesktopCache.fingerprint = fp
	agyDesktopCache.fetchedAt = now
	agyDesktopCache.hasRunning = hasRunning
	agyDesktopCache.ok = true
	agyDesktopCache.rows = rows
	agyDesktopCacheMu.Unlock()
	return rows, true
}

func peekAntigravityBrainTranscriptMeta(transcriptPath string) (title, cwd string, isUserChat bool) {
	st, err := os.Stat(transcriptPath)
	if err != nil || st.IsDir() {
		return "", "", false
	}
	sk := statKeyFromFileInfo(st)
	cacheKey := "agy_brain:" + transcriptPath
	fileMetaCacheMu.Lock()
	if cached, hit := fileMetaCache[cacheKey]; hit && cached.stat == sk {
		fileMetaCacheMu.Unlock()
		return cached.title, cached.cwd, cached.isUserChat
	}
	fileMetaCacheMu.Unlock()

	f, err := os.Open(transcriptPath)
	if err != nil {
		return "", "", false
	}
	defer f.Close()
	br := bufio.NewReaderSize(f, 64*1024)
	for i := 0; i < 12; i++ {
		line, rerr := br.ReadBytes('\n')
		if len(line) > 0 {
			var step struct {
				Source  string `json:"source"`
				Type    string `json:"type"`
				Content string `json:"content"`
			}
			if json.Unmarshal(line, &step) == nil {
				if step.Source == "USER_EXPLICIT" && step.Type == "USER_INPUT" {
					isUserChat = true
					if title == "" {
						if m := agyUserReqRe.FindStringSubmatch(step.Content); len(m) == 2 {
							title = cleanTitleLine(m[1])
						}
					}
				}
				if cwd == "" && step.Content != "" {
					if m := agyActiveWsRe.FindStringSubmatch(step.Content); len(m) == 2 {
						cand := strings.TrimSpace(m[1])
						if cand != "" {
							cwd = filepath.Clean(cand)
						}
					}
				}
			}
		}
		if rerr != nil || (isUserChat && title != "" && cwd != "") {
			break
		}
	}
	fileMetaCacheMu.Lock()
	if len(fileMetaCache) > maxScannerFileCacheEntries {
		clear(fileMetaCache)
	}
	fileMetaCache[cacheKey] = cachedFileMeta{
		stat:       sk,
		title:      title,
		cwd:        cwd,
		isUserChat: isUserChat,
	}
	fileMetaCacheMu.Unlock()
	return title, cwd, isUserChat
}

func scanAntigravityDesktop(home string, now time.Time) []protocol.ExternalSessionSummary {
	appDir := filepath.Join(home, ".gemini", "antigravity")
	if _, err := os.Stat(appDir); err != nil {
		return nil
	}

	dbPath := filepath.Join(appDir, "conversation_summaries.db")
	if rows, ok := loadAntigravityDesktopSummariesCached(dbPath, now); ok {
		out := make([]protocol.ExternalSessionSummary, 0, len(rows))
		for _, r := range rows {
			extID := strings.TrimSpace(r.ConversationID)
			if extID == "" {
				continue
			}
			cwd := firstWorkspacePathFromURIsJSON(r.WorkspaceURIs)
			transcriptPath := filepath.Join(appDir, "brain", extID, ".system_generated", "logs", "transcript.jsonl")
			filePath := ""
			var fileMod time.Time
			var fileSize int64
			if st, serr := os.Stat(transcriptPath); serr == nil && !st.IsDir() {
				filePath = transcriptPath
				fileMod = st.ModTime().UTC()
				fileSize = st.Size()
			} else {
				convDB := filepath.Join(appDir, "conversations", extID+".db")
				if st, serr := os.Stat(convDB); serr == nil && !st.IsDir() {
					filePath = convDB
					fileMod = st.ModTime().UTC()
					fileSize = st.Size()
				}
			}

			running := isAntigravityRunningStatus(r.Status) ||
				strings.Contains(strings.ToUpper(r.Status), "RUNNING") ||
				r.NotFullyIdle != 0
			title := strings.TrimSpace(r.Title)
			if isAntigravityUntitled(title) && strings.HasSuffix(filePath, ".jsonl") {
				if peekTitle, peekCwd, _ := peekAntigravityBrainTranscriptMeta(filePath); peekTitle != "" {
					title = peekTitle
					if cwd == "" && peekCwd != "" {
						cwd = peekCwd
					}
				}
			}
			if isAntigravityUntitled(title) {
				if !running && cwd == "" {
					continue
				}
				title = "Antigravity Conversation " + shortID(extID)
			} else {
				title = truncate(redact.String(title), 120)
			}

			updatedAt, hasTS := parseAntigravitySummaryTimestamp(r.LastModifiedTime)
			if !hasTS {
				updatedAt = fileMod
			} else if !fileMod.IsZero() && fileMod.After(updatedAt) {
				updatedAt = fileMod
			}
			if updatedAt.IsZero() {
				updatedAt = now.UTC()
			}

			out = append(out, protocol.ExternalSessionSummary{
				Harness:       protocol.HarnessKindAntigravity,
				ExternalId:    extID,
				Title:         title,
				Cwd:           cwd,
				UpdatedAt:     updatedAt.UTC().Format(time.RFC3339),
				ActiveWriting: running,
				FilePath:      filePath,
				FileSize:      fileSize,
			})
		}
		return out
	}

	// Pure-Go fallback when sqlite3 CLI or conversation_summaries.db is unavailable.
	brainDir := filepath.Join(appDir, "brain")
	entries, err := os.ReadDir(brainDir)
	if err != nil {
		return nil
	}
	var out []protocol.ExternalSessionSummary
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		extID := strings.TrimSpace(entry.Name())
		if extID == "" || strings.HasPrefix(extID, ".") {
			continue
		}
		transcriptPath := filepath.Join(brainDir, extID, ".system_generated", "logs", "transcript.jsonl")
		st, serr := os.Stat(transcriptPath)
		if serr != nil || st.IsDir() || st.Size() == 0 {
			continue
		}
		title, cwd, isUserChat := peekAntigravityBrainTranscriptMeta(transcriptPath)
		if !isUserChat {
			continue
		}
		if title == "" {
			title = "Antigravity Conversation " + shortID(extID)
		} else {
			title = truncate(redact.String(title), 120)
		}
		mod := st.ModTime().UTC()
		out = append(out, protocol.ExternalSessionSummary{
			Harness:       protocol.HarnessKindAntigravity,
			ExternalId:    extID,
			Title:         title,
			Cwd:           cwd,
			UpdatedAt:     mod.Format(time.RFC3339),
			ActiveWriting: now.Sub(mod) < activeWriteWindow,
			FilePath:      transcriptPath,
			FileSize:      st.Size(),
		})
	}
	return out
}

func isAntigravitySidecarName(name string) bool {
	low := strings.ToLower(strings.TrimSpace(name))
	if low == "" || strings.HasPrefix(low, ".") {
		return true
	}
	for _, suffix := range []string{"-wal", "-shm", "-journal", ".wal", ".shm", ".journal", ".bak", ".tmp"} {
		if strings.HasSuffix(low, suffix) {
			return true
		}
	}
	return false
}

func isAntigravityRunningStatus(status string) bool {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "running", "active", "in_progress", "in-progress", "streaming":
		return true
	default:
		return false
	}
}

func isAntigravityUntitled(title string) bool {
	t := strings.TrimSpace(title)
	return t == "" || strings.EqualFold(t, "(untitled)") || strings.EqualFold(t, "untitled")
}

func parseAGYConversationsList(raw string) map[string]agyConversationMeta {
	out := make(map[string]agyConversationMeta)
	for _, rawLine := range strings.Split(raw, "\n") {
		line := strings.TrimSpace(strings.TrimRight(rawLine, "\r"))
		if line == "" {
			continue
		}
		m := agyConvLineRe.FindStringSubmatch(line)
		if len(m) < 3 {
			continue
		}
		id := strings.TrimSpace(m[1])
		status := strings.TrimSpace(m[2])
		title := ""
		if len(m) >= 4 {
			title = strings.TrimSpace(m[3])
		}
		if id == "" || strings.EqualFold(id, "id") {
			continue
		}
		out[strings.ToLower(id)] = agyConversationMeta{
			ID:     id,
			Status: status,
			Title:  title,
		}
	}
	return out
}

func fetchAGYConversationsList() (map[string]agyConversationMeta, bool) {
	bin, err := rpc.ResolveBinary("CC_BIN_AGY", "agy")
	if err != nil {
		return nil, false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "conversations", "list", "--limit", "0")
	cmd.Env = rpc.DefaultEnv()
	raw, err := cmd.Output()
	if err != nil {
		return nil, false
	}
	text := string(raw)
	parsed := parseAGYConversationsList(text)
	if len(parsed) == 0 && !strings.Contains(strings.ToLower(text), "saved conversations") && !strings.Contains(strings.ToLower(text), "no saved conversations") {
		return nil, false
	}
	return parsed, true
}

func loadAGYConversationsCached(home, fingerprint string, now time.Time) (map[string]agyConversationMeta, bool) {
	agyConvCacheMu.Lock()
	if agyConvCache.ok && agyConvCache.home == home && agyConvCache.fingerprint == fingerprint {
		ttl := 60 * time.Second
		if agyConvCache.hasRunning {
			ttl = 5 * time.Second
		}
		if now.Sub(agyConvCache.fetchedAt) < ttl {
			items := agyConvCache.items
			agyConvCacheMu.Unlock()
			return items, true
		}
	}
	fn := listAGYConversationsFn
	agyConvCacheMu.Unlock()

	items, ok := fn()
	if !ok {
		return nil, false
	}
	hasRunning := false
	for _, meta := range items {
		if isAntigravityRunningStatus(meta.Status) {
			hasRunning = true
			break
		}
	}
	agyConvCacheMu.Lock()
	agyConvCache.home = home
	agyConvCache.fingerprint = fingerprint
	agyConvCache.fetchedAt = now
	agyConvCache.hasRunning = hasRunning
	agyConvCache.ok = true
	agyConvCache.items = items
	agyConvCacheMu.Unlock()
	return items, true
}

func scanAntigravity(home string, now time.Time) []protocol.ExternalSessionSummary {
	var out []protocol.ExternalSessionSummary
	seen := make(map[string]bool)

	for _, item := range scanAntigravityDesktop(home, now) {
		key := strings.ToLower(strings.TrimSpace(item.ExternalId))
		if key == "" || seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, item)
	}

	root := filepath.Join(home, ".gemini", "antigravity-cli", "conversations")
	entries, err := os.ReadDir(root)
	if err != nil {
		return out
	}

	type convEntry struct {
		name string
		info fs.FileInfo
	}
	var candidates []convEntry
	var fpBuilder strings.Builder
	hasSQLiteDBs := false

	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		info, ierr := entry.Info()
		if ierr != nil {
			continue
		}
		name := entry.Name()
		// Include all files (including -wal/-shm) in the cache fingerprint so active writes invalidate cache.
		fmt.Fprintf(&fpBuilder, "%s:%d:%d;", name, info.Size(), info.ModTime().UnixNano())
		if isAntigravitySidecarName(name) {
			continue
		}
		if strings.HasSuffix(strings.ToLower(name), ".db") {
			hasSQLiteDBs = true
		}
		candidates = append(candidates, convEntry{name: name, info: info})
	}
	if len(candidates) == 0 {
		return out
	}

	var agyMeta map[string]agyConversationMeta
	agyMetaOK := false
	if hasSQLiteDBs && (strings.TrimSpace(os.Getenv("CC_SCAN_HOME")) == "" || listAGYConversationsCustom) {
		agyMeta, agyMetaOK = loadAGYConversationsCached(home, fpBuilder.String(), now)
	}

	for _, cand := range candidates {
		extID := strings.TrimSuffix(cand.name, filepath.Ext(cand.name))
		if extID == "" {
			continue
		}
		key := strings.ToLower(extID)
		if seen[key] {
			continue
		}
		seen[key] = true

		mod := cand.info.ModTime().UTC()
		isDB := strings.HasSuffix(strings.ToLower(cand.name), ".db")
		title := "Antigravity Conversation " + shortID(extID)
		activeWriting := now.Sub(mod) < activeWriteWindow

		if isDB && agyMetaOK {
			meta, found := agyMeta[key]
			if !found {
				// Authoritative `agy conversations list` succeeded but omitted this DB;
				// skip small unindexed empty probe DBs and avoid falsely marking idle DBs as active.
				if cand.info.Size() <= 440*1024 {
					continue
				}
				activeWriting = false
			} else {
				running := isAntigravityRunningStatus(meta.Status)
				untitled := isAntigravityUntitled(meta.Title)
				// Skip empty 0-step `(untitled)` probe conversations (e.g. from legacy ACP `session/new` probes).
				if !running && untitled {
					continue
				}
				if !untitled {
					title = truncate(redact.String(strings.TrimSpace(meta.Title)), 120)
				}
				activeWriting = running
			}
		}

		out = append(out, protocol.ExternalSessionSummary{
			Harness:       protocol.HarnessKindAntigravity,
			ExternalId:    extID,
			Title:         title,
			UpdatedAt:     mod.Format(time.RFC3339),
			ActiveWriting: activeWriting,
			FilePath:      filepath.Join(root, cand.name),
			FileSize:      cand.info.Size(),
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
			var rec struct {
				Cwd          string `json:"cwd"`
				Title        string `json:"title"`
				Summary      string `json:"summary"`
				SessionTitle string `json:"sessionTitle"`
				Prompt       string `json:"prompt"`
				Payload      *struct {
					Cwd string `json:"cwd"`
				} `json:"payload"`
				Message *struct {
					Role    string `json:"role"`
					Content any    `json:"content"`
				} `json:"message"`
			}
			if json.Unmarshal(line, &rec) == nil {
				if cwd == "" {
					if rec.Cwd != "" {
						cwd = rec.Cwd
					} else if rec.Payload != nil && rec.Payload.Cwd != "" {
						cwd = rec.Payload.Cwd
					}
				}
				if title == "" {
					for _, v := range []string{rec.Title, rec.Summary, rec.SessionTitle, rec.Prompt} {
						if strings.TrimSpace(v) != "" {
							title = strings.TrimSpace(v)
							break
						}
					}
				}
				if title == "" && rec.Message != nil {
					if rec.Message.Role == "" || rec.Message.Role == "user" {
						if extracted := extractMessageText(rec.Message.Content); extracted != "" {
							title = extracted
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

func isWithinAllowedRoots(target string, roots []string) bool {
	absTarget, err := filepath.Abs(target)
	if err != nil {
		return false
	}
	cleanTarget := filepath.Clean(absTarget)
	for _, root := range roots {
		absRoot, err := filepath.Abs(root)
		if err != nil {
			continue
		}
		cleanRoot := filepath.Clean(absRoot)
		rel, err := filepath.Rel(cleanRoot, cleanTarget)
		if err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return true
		}
	}
	return false
}

var dataImageBase64Re = regexp.MustCompile(`data:image/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+`)

func redactPreservingDataImages(raw string) string {
	// Preserve data:image/...;base64,... payloads verbatim so base64 images are never mangled
	placeholders := make([]string, 0)
	replaced := dataImageBase64Re.ReplaceAllStringFunc(raw, func(match string) string {
		idx := len(placeholders)
		placeholders = append(placeholders, match)
		return "__CC_DATA_IMG_" + string(rune('0'+idx%10)) + "_" + strings.Repeat("X", 4) + "__"
	})
	// Use unique index tokens when multiple images exist
	if len(placeholders) > 0 {
		placeholders = placeholders[:0]
		replaced = dataImageBase64Re.ReplaceAllStringFunc(raw, func(match string) string {
			idx := len(placeholders)
			placeholders = append(placeholders, match)
			return "__CC_IMG_SLOT_" + intToStr(idx) + "__"
		})
	}
	redacted := redact.String(replaced)
	for i, img := range placeholders {
		redacted = strings.Replace(redacted, "__CC_IMG_SLOT_"+intToStr(i)+"__", img, 1)
	}
	return redacted
}

func intToStr(n int) string {
	if n == 0 {
		return "0"
	}
	var digits []byte
	for n > 0 {
		digits = append([]byte{byte('0' + n%10)}, digits...)
		n /= 10
	}
	return string(digits)
}

func locateTranscriptPath(home string, harness protocol.HarnessKind, externalID string) string {
	if externalID == "" || strings.Contains(externalID, "..") || strings.ContainsAny(externalID, `/\`) {
		return ""
	}
	switch harness {
	case protocol.HarnessKindCodex:
		byID := indexCodexRolloutFiles(home)
		if p, ok := byID[strings.ToLower(externalID)]; ok {
			return p
		}
		var found string
		_ = filepath.WalkDir(filepath.Join(home, ".codex", "sessions"), func(p string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() || found != "" {
				return nil
			}
			if strings.HasSuffix(d.Name(), ".jsonl") && strings.Contains(strings.ToLower(d.Name()), strings.ToLower(externalID)) {
				found = p
				return fs.SkipAll
			}
			return nil
		})
		return found
	case protocol.HarnessKindClaude:
		var found string
		_ = filepath.WalkDir(filepath.Join(home, ".claude", "projects"), func(p string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() || found != "" {
				return nil
			}
			if d.Name() == externalID+".jsonl" {
				found = p
				return fs.SkipAll
			}
			return nil
		})
		return found
	case protocol.HarnessKindDroid:
		var found string
		_ = filepath.WalkDir(filepath.Join(home, ".factory", "sessions"), func(p string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() || found != "" {
				return nil
			}
			low := strings.ToLower(d.Name())
			if strings.HasSuffix(low, ".settings.json") {
				return nil
			}
			if d.Name() == externalID+".jsonl" || d.Name() == externalID+".json" {
				found = p
				return fs.SkipAll
			}
			return nil
		})
		return found
	case protocol.HarnessKindAntigravity:
		brainTranscript := filepath.Join(home, ".gemini", "antigravity", "brain", externalID, ".system_generated", "logs", "transcript.jsonl")
		if st, err := os.Stat(brainTranscript); err == nil && !st.IsDir() {
			return brainTranscript
		}
		for _, root := range []string{
			filepath.Join(home, ".gemini", "antigravity-cli", "conversations"),
			filepath.Join(home, ".gemini", "antigravity", "conversations"),
		} {
			entries, err := os.ReadDir(root)
			if err != nil {
				continue
			}
			for _, e := range entries {
				if e.IsDir() || isAntigravitySidecarName(e.Name()) {
					continue
				}
				if strings.TrimSuffix(e.Name(), filepath.Ext(e.Name())) == externalID || strings.Contains(e.Name(), externalID) {
					return filepath.Join(root, e.Name())
				}
			}
		}
	case protocol.HarnessKindDsh:
		return locateDshTranscriptPath(home, externalID)
	}
	return ""
}

func isBinaryTranscriptPath(target string) bool {
	low := strings.ToLower(strings.TrimSpace(target))
	for _, sfx := range []string{
		".db", ".sqlite", ".sqlite3", ".pb",
		"-wal", "-shm", "-journal",
		".wal", ".shm", ".journal", ".bin",
	} {
		if strings.HasSuffix(low, sfx) {
			return true
		}
	}
	return false
}

func looksLikeBinarySample(sample []byte) bool {
	if len(sample) == 0 {
		return false
	}
	if bytes.HasPrefix(sample, []byte("SQLite format 3\x00")) {
		return true
	}
	nulCount := 0
	nonTextBytes := 0
	for i := 0; i < len(sample); {
		b := sample[i]
		if b == 0 {
			nulCount++
			nonTextBytes++
			i++
			continue
		}
		if b < 0x20 {
			if b != '\t' && b != '\n' && b != '\r' {
				nonTextBytes++
			}
			i++
			continue
		}
		if b < 0x80 {
			i++
			continue
		}
		r, width := utf8.DecodeRune(sample[i:])
		if r == utf8.RuneError && width == 1 {
			nonTextBytes++
		}
		i += width
	}
	if nulCount >= 2 {
		return true
	}
	return len(sample) >= 32 && nonTextBytes*100/len(sample) > 15
}

func binaryTranscriptMetadataResponse(target string, size int64) map[string]any {
	return map[string]any{
		"path":          target,
		"size":          size,
		"binary":        true,
		"truncated":     false,
		"startOffset":   int64(0),
		"endOffset":     int64(0),
		"hasMoreBefore": false,
		"content":       "",
	}
}

// ReadTranscript directly locates and reads an external CLI session transcript on disk
// without relying on the 500-entry directory listing limit of git.worktree.files.
func ReadTranscript(cmd protocol.ExternalReadCommand) (map[string]any, error) {
	home := resolveBaseHome()
	if home == "" {
		return nil, errors.New("unable to resolve host home directory")
	}
	allowedRoots := []string{
		filepath.Join(home, ".codex", "sessions"),
		filepath.Join(home, ".claude", "projects"),
		filepath.Join(home, ".factory", "sessions"),
		filepath.Join(home, ".gemini", "antigravity-cli", "conversations"),
		filepath.Join(home, ".gemini", "antigravity", "brain"),
		filepath.Join(home, ".gemini", "antigravity", "conversations"),
		resolveDshSessionsRoot(home),
	}

	target := strings.TrimSpace(cmd.FilePath)
	if target != "" {
		if !isWithinAllowedRoots(target, allowedRoots) {
			return nil, errors.New("transcript path outside allowed CLI session roots")
		}
		if _, err := os.Stat(target); err != nil {
			target = ""
		}
	}
	if target == "" {
		target = locateTranscriptPath(home, cmd.Harness, cmd.ExternalId)
	}
	if target == "" {
		return nil, errors.New("external session transcript file not found")
	}
	if !isWithinAllowedRoots(target, allowedRoots) {
		return nil, errors.New("resolved transcript path outside allowed roots")
	}

	f, err := os.Open(target)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	size := st.Size()

	// Never read binary SQLite/Protobuf stores (.db/.pb/WAL) into JSON text — raw binary bytes
	// expand >3x under UTF-8/JSON escaping and trigger multi-MB bandwidth storms.
	if isBinaryTranscriptPath(target) {
		return binaryTranscriptMetadataResponse(target, size), nil
	}

	maxBytes := cmd.MaxBytes
	if maxBytes <= 0 || maxBytes > 2*1024*1024 {
		maxBytes = 1536 * 1024 // 1.5MB default
	}

	var content string
	var headContent string
	truncated := false
	startOffset := int64(0)
	endOffset := size
	hasMoreBefore := false
	lowTarget := strings.ToLower(target)
	isJSONL := strings.HasSuffix(lowTarget, ".jsonl")
	isCompressedJSONL := strings.HasSuffix(lowTarget, ".jsonl.zstd") || strings.HasSuffix(lowTarget, ".jsonl.zst")

	// Sniff magic bytes in case a .jsonl file is actually zstd-framed
	if !isCompressedJSONL && size >= 4 {
		var magic [4]byte
		if n, _ := f.ReadAt(magic[:], 0); n == 4 && isZstdBytes(magic[:]) {
			isCompressedJSONL = true
		}
	}

	// Defense-in-depth binary sniff for non-zstd, non-JSONL files (e.g. misnamed SQLite/protobuf)
	if !isCompressedJSONL && !isJSONL && size > 0 {
		var probe [512]byte
		pn, _ := f.ReadAt(probe[:], 0)
		if looksLikeBinarySample(probe[:pn]) {
			return binaryTranscriptMetadataResponse(target, size), nil
		}
	}

	if isCompressedJSONL {
		raw, rerr := io.ReadAll(io.LimitReader(f, 32*1024*1024))
		if rerr != nil {
			return nil, rerr
		}
		decoded, derr := decodeDshTranscriptBytes(raw, dshReadMaxPlainBytes)
		if derr != nil {
			return nil, derr
		}
		decodedSize := int64(len(decoded))
		size = decodedSize
		if cmd.EndOffset > 0 {
			reqEnd := cmd.EndOffset
			if reqEnd > decodedSize {
				reqEnd = decodedSize
			}
			chunk, actualStart := readJSONLBackwardWindowFromBytes(decoded, reqEnd, maxBytes)
			content = string(chunk)
			startOffset = actualStart
			endOffset = reqEnd
			hasMoreBefore = startOffset > 0
			truncated = hasMoreBefore || endOffset < decodedSize
		} else if decodedSize <= maxBytes {
			content = string(decoded)
			startOffset = 0
			endOffset = decodedSize
			hasMoreBefore = false
			truncated = false
		} else {
			chunk, actualStart := readJSONLBackwardWindowFromBytes(decoded, decodedSize, maxBytes)
			content = string(chunk)
			startOffset = actualStart
			endOffset = decodedSize
			hasMoreBefore = startOffset > 0
			truncated = hasMoreBefore
			if hasMoreBefore && !cmd.SkipHead {
				headCap := int64(64 * 1024)
				if headCap > startOffset {
					headCap = startOffset
				}
				if headCap > 0 {
					headSlice := decoded[:headCap]
					if idx := bytes.LastIndexByte(headSlice, '\n'); idx > 0 {
						headSlice = headSlice[:idx+1]
					}
					headContent = string(headSlice)
				}
			}
		}
	} else if isJSONL && cmd.EndOffset > 0 {
		reqEnd := cmd.EndOffset
		if reqEnd > size {
			reqEnd = size
		}
		chunk, actualStart, rerr := readJSONLBackwardWindow(f, size, reqEnd, maxBytes)
		if rerr != nil {
			return nil, rerr
		}
		content = string(chunk)
		startOffset = actualStart
		endOffset = reqEnd
		hasMoreBefore = startOffset > 0
		truncated = hasMoreBefore || endOffset < size
	} else if size <= maxBytes {
		raw, err := io.ReadAll(f)
		if err != nil {
			return nil, err
		}
		content = string(raw)
		startOffset = 0
		endOffset = size
		hasMoreBefore = false
		truncated = false
	} else if isJSONL {
		// Pure contiguous tail window aligned on JSONL line boundaries, plus a small
		// metadata-only headContent snippet so session_meta/title/cwd are preserved
		// without splicing opening turns into the latest page.
		chunk, actualStart, rerr := readJSONLBackwardWindow(f, size, size, maxBytes)
		if rerr != nil {
			return nil, rerr
		}
		content = string(chunk)
		startOffset = actualStart
		endOffset = size
		hasMoreBefore = startOffset > 0
		truncated = hasMoreBefore

		if hasMoreBefore {
			if !cmd.SkipHead {
				headCap := int64(256 * 1024)
				if headCap > startOffset {
					headCap = startOffset
				}
				if headCap > 0 {
					headBuf := make([]byte, headCap)
					hn, _ := f.ReadAt(headBuf, 0)
					headSlice := headBuf[:hn]
					if idx := bytes.LastIndexByte(headSlice, '\n'); idx > 0 {
						headSlice = headSlice[:idx+1]
					}
					headContent = string(headSlice)
				}
			}
			// On large Codex rollout JSONLs (>1.5MB), the latest turn's tool output can push the
			// most recent `turn_context` line out of the tail window, while opening instructions
			// (~180KB+) can push the first `turn_context` out of small head slices. Scan backward
			// locally for the latest `turn_context` line (~1KB) so Cloud always gets exact model/effort.
			if cmd.Harness == protocol.HarnessKindCodex && !containsTurnContextLine(content) {
				if latestTC := findLatestTurnContextLine(f, startOffset); latestTC != "" {
					if !cmd.SkipHead || len(latestTC) <= 16*1024 {
						if headContent != "" && !strings.HasSuffix(headContent, "\n") {
							headContent += "\n"
						}
						headContent += latestTC + "\n"
					}
				}
			}
		}
	} else {
		raw, err := io.ReadAll(io.LimitReader(f, maxBytes))
		if err != nil {
			return nil, err
		}
		content = string(raw)
		startOffset = 0
		endOffset = int64(len(raw))
		hasMoreBefore = false
		truncated = size > maxBytes
	}

	res := map[string]any{
		"path":          target,
		"size":          size,
		"truncated":     truncated,
		"startOffset":   startOffset,
		"endOffset":     endOffset,
		"hasMoreBefore": hasMoreBefore,
		"content":       redactPreservingDataImages(content),
	}
	if headContent != "" {
		res["headContent"] = redactPreservingDataImages(headContent)
	}
	return res, nil
}

// readJSONLBackwardWindow reads a newline-aligned chunk ending at endOffset of up to
// windowBytes (rescuing single oversized lines up to 4 MiB) while guaranteeing strict
// backward progress (startOffset < endOffset whenever endOffset > 0).
func readJSONLBackwardWindow(f *os.File, fileSize, endOffset, windowBytes int64) ([]byte, int64, error) {
	if endOffset <= 0 || endOffset > fileSize {
		endOffset = fileSize
	}
	if endOffset == 0 {
		return nil, 0, nil
	}
	if windowBytes <= 0 {
		windowBytes = 1536 * 1024
	}

	rawStart := endOffset - windowBytes
	if rawStart < 0 {
		rawStart = 0
	}
	readLen := int(endOffset - rawStart)
	buf := make([]byte, readLen)
	n, err := f.ReadAt(buf, rawStart)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, 0, err
	}
	chunk := buf[:n]

	if rawStart == 0 {
		return chunk, 0, nil
	}

	if idx := bytes.IndexByte(chunk, '\n'); idx >= 0 && idx+1 < len(chunk) {
		return chunk[idx+1:], rawStart + int64(idx+1), nil
	}

	// No interior newline inside [rawStart, endOffset): a single JSONL line spans past
	// windowBytes. Scan backwards up to 4 MiB to recover the complete line boundary.
	const maxSingleLineBytes int64 = 4 * 1024 * 1024
	rescueLimit := endOffset - maxSingleLineBytes
	if rescueLimit < 0 {
		rescueLimit = 0
	}
	if rescueLimit < rawStart {
		prefixLen := int(rawStart - rescueLimit)
		prefixBuf := make([]byte, prefixLen)
		pn, perr := f.ReadAt(prefixBuf, rescueLimit)
		if perr != nil && !errors.Is(perr, io.EOF) {
			return nil, 0, perr
		}
		prefix := prefixBuf[:pn]
		if lastNl := bytes.LastIndexByte(prefix, '\n'); lastNl >= 0 {
			lineStart := rescueLimit + int64(lastNl+1)
			combined := make([]byte, 0, len(prefix)-(lastNl+1)+len(chunk))
			combined = append(combined, prefix[lastNl+1:]...)
			combined = append(combined, chunk...)
			return combined, lineStart, nil
		}
		if rescueLimit == 0 {
			combined := make([]byte, 0, len(prefix)+len(chunk))
			combined = append(combined, prefix...)
			combined = append(combined, chunk...)
			return combined, 0, nil
		}
		// Single line exceeds 4 MiB safety cap: skip safely without stalling pagination.
		return nil, rescueLimit, nil
	}

	return nil, rawStart, nil
}

func containsTurnContextLine(content string) bool {
	return strings.Contains(content, `"type":"turn_context"`) ||
		strings.Contains(content, `"type": "turn_context"`)
}

// findLatestTurnContextLine scans backwards from beforeOffset (up to 16 MiB) in a Codex
// rollout JSONL file to locate the most recent `turn_context` JSON line so model &
// reasoning effort are preserved even when the latest turn's tool output exceeds the
// 1.5 MiB tail read window.
func findLatestTurnContextLine(f *os.File, beforeOffset int64) string {
	if beforeOffset <= 0 {
		return ""
	}
	const (
		stepBytes int64 = 512 * 1024
		maxScan   int64 = 16 * 1024 * 1024
	)
	minOffset := beforeOffset - maxScan
	if minOffset < 0 {
		minOffset = 0
	}
	cursor := beforeOffset
	for cursor > minOffset {
		winStart := cursor - stepBytes
		if winStart < minOffset {
			winStart = minOffset
		}
		readLen := int(cursor - winStart)
		buf := make([]byte, readLen)
		n, err := f.ReadAt(buf, winStart)
		if err != nil && !errors.Is(err, io.EOF) {
			return ""
		}
		chunk := buf[:n]
		// Align to full lines when winStart > 0 so we don't parse a truncated leading fragment.
		if winStart > 0 {
			if nl := bytes.IndexByte(chunk, '\n'); nl >= 0 && nl+1 < len(chunk) {
				chunk = chunk[nl+1:]
				winStart += int64(nl + 1)
			}
		}
		lines := bytes.Split(chunk, []byte("\n"))
		for i := len(lines) - 1; i >= 0; i-- {
			line := bytes.TrimSpace(lines[i])
			if len(line) == 0 || line[0] != '{' || len(line) > 128*1024 {
				continue
			}
			if !bytes.Contains(line, []byte(`"turn_context"`)) {
				continue
			}
			var probe struct {
				Type string `json:"type"`
			}
			if json.Unmarshal(line, &probe) == nil && probe.Type == "turn_context" {
				return string(line)
			}
		}
		if winStart == cursor {
			break
		}
		cursor = winStart
	}
	return ""
}
