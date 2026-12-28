package scanner

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/klauspost/compress/zstd"

	"cc-agent/host/internal/protocol"
)

const (
	zstdMagicLE            uint32 = 0xFD2FB528
	dshScanMaxRawReadBytes int64  = 2 * 1024 * 1024
	dshScanMaxPlainBytes          = 512 * 1024
	dshScanMaxFrames              = 32
	dshReadMaxPlainBytes          = 64 * 1024 * 1024
)

func resolveDshHome(home string) string {
	if env := strings.TrimSpace(os.Getenv("DSH_HOME")); env != "" && strings.TrimSpace(os.Getenv("CC_SCAN_HOME")) == "" {
		return env
	}
	return filepath.Join(home, ".dsh")
}

func resolveDshSessionsRoot(home string) string {
	return filepath.Join(resolveDshHome(home), "sessions")
}

func resolveDshStoragesRoot(home string) string {
	return filepath.Join(resolveDshHome(home), "storages")
}

func isZstdBytes(b []byte) bool {
	return len(b) >= 4 && binary.LittleEndian.Uint32(b[:4]) == zstdMagicLE
}

type zstdFrameRange struct {
	start int
	end   int
}

// scanZstdFrameRanges locates structurally complete Zstandard frames in a concatenated
// stream (matching @deepseek-ai/dsh-session-persistence-jsonl/src/zstd.ts). If EOF
// interrupts the final frame (e.g., an active writer or crash-torn tail), all preceding
// complete frames are returned cleanly without error.
func scanZstdFrameRanges(buf []byte, maxFrames int) []zstdFrameRange {
	var frames []zstdFrameRange
	offset := 0
	for offset < len(buf) {
		start := offset
		if len(buf)-offset < 4 {
			break
		}
		if binary.LittleEndian.Uint32(buf[offset:offset+4]) != zstdMagicLE {
			break
		}
		offset += 4

		if offset >= len(buf) {
			break
		}
		descriptor := buf[offset]
		offset++
		if (descriptor & 0x18) != 0 {
			break
		}

		contentSizeFlag := descriptor >> 6
		singleSegment := (descriptor & 0x20) != 0
		checksum := (descriptor & 0x04) != 0
		dictionaryFlag := descriptor & 0x03

		dictionaryBytes := int(dictionaryFlag)
		if dictionaryFlag == 3 {
			dictionaryBytes = 4
		}
		var contentSizeBytes int
		if contentSizeFlag == 0 {
			if singleSegment {
				contentSizeBytes = 1
			}
		} else {
			contentSizeBytes = 1 << contentSizeFlag
		}
		windowBytes := 1
		if singleSegment {
			windowBytes = 0
		}
		remainingHeader := windowBytes + dictionaryBytes + contentSizeBytes
		if len(buf)-offset < remainingHeader {
			break
		}
		offset += remainingHeader

		complete := false
		for {
			if len(buf)-offset < 3 {
				break
			}
			bh := uint32(buf[offset]) | uint32(buf[offset+1])<<8 | uint32(buf[offset+2])<<16
			offset += 3
			lastBlock := (bh & 1) != 0
			blockType := (bh >> 1) & 0x03
			blockSize := int(bh >> 3)
			if blockType == 0x03 {
				complete = false
				break
			}
			payloadBytes := blockSize
			if blockType == 0x01 {
				payloadBytes = 1
			}
			if len(buf)-offset < payloadBytes {
				complete = false
				break
			}
			offset += payloadBytes
			if lastBlock {
				complete = true
				break
			}
		}
		if !complete {
			break
		}
		if checksum {
			if len(buf)-offset < 4 {
				break
			}
			offset += 4
		}
		frames = append(frames, zstdFrameRange{start: start, end: offset})
		if maxFrames > 0 && len(frames) >= maxFrames {
			break
		}
	}
	return frames
}

// decompressZstdConcat decodes complete concatenated Zstandard frames up to maxFrames
// and maxOutBytes (0 = unbounded). Returns whether output hit a frame/byte limit.
func decompressZstdConcat(buf []byte, maxFrames int, maxOutBytes int) ([]byte, bool, error) {
	if !isZstdBytes(buf) {
		return nil, false, errors.New("not a zstd stream")
	}
	frames := scanZstdFrameRanges(buf, maxFrames)
	if len(frames) == 0 {
		// Fallback: attempt streaming decode for a single partial/non-standard frame
		dec, err := zstd.NewReader(bytes.NewReader(buf), zstd.WithDecoderConcurrency(1))
		if err != nil {
			return nil, false, err
		}
		defer dec.Close()
		var r io.Reader = dec
		if maxOutBytes > 0 {
			r = io.LimitReader(dec, int64(maxOutBytes))
		}
		plain, rerr := io.ReadAll(r)
		if len(plain) > 0 {
			return plain, maxOutBytes > 0 && len(plain) >= maxOutBytes, nil
		}
		return nil, false, rerr
	}

	dec, err := zstd.NewReader(nil, zstd.WithDecoderConcurrency(1))
	if err != nil {
		return nil, false, err
	}
	defer dec.Close()

	var out []byte
	hitLimit := maxFrames > 0 && len(frames) >= maxFrames && frames[len(frames)-1].end < len(buf)
	for _, fr := range frames {
		decoded, derr := dec.DecodeAll(buf[fr.start:fr.end], nil)
		if derr != nil {
			if len(out) > 0 {
				break
			}
			return nil, false, derr
		}
		if maxOutBytes > 0 && len(out)+len(decoded) > maxOutBytes {
			remain := maxOutBytes - len(out)
			if remain > 0 {
				out = append(out, decoded[:remain]...)
			}
			hitLimit = true
			break
		}
		out = append(out, decoded...)
	}
	return out, hitLimit, nil
}

// decodeDshTranscriptBytes returns UTF-8 JSONL plaintext from either a Zstd-compressed
// DSH artifact (.jsonl.zstd) or an uncompressed plain JSONL file.
func decodeDshTranscriptBytes(raw []byte, maxOutBytes int) ([]byte, error) {
	if !isZstdBytes(raw) {
		return raw, nil
	}
	plain, _, err := decompressZstdConcat(raw, 0, maxOutBytes)
	if err != nil {
		return nil, err
	}
	return plain, nil
}

// parseDshGenerationFilename parses canonical DSH session generation filenames:
//   - session.jsonl.zstd -> (0, true, true)
//   - session.v4.jsonl.zstd -> (4, true, true)
//   - session.jsonl -> (0, false, true)
//   - session.v4.jsonl -> (4, false, true)
func parseDshGenerationFilename(name string) (version int, compressed bool, ok bool) {
	base := name
	if strings.HasSuffix(base, ".zstd") {
		compressed = true
		base = strings.TrimSuffix(base, ".zstd")
	} else if strings.HasSuffix(base, ".zst") {
		compressed = true
		base = strings.TrimSuffix(base, ".zst")
	}
	if !strings.HasSuffix(base, ".jsonl") {
		return 0, false, false
	}
	stem := strings.TrimSuffix(base, ".jsonl")
	if stem == "session" {
		return 0, compressed, true
	}
	if strings.HasPrefix(stem, "session.v") {
		verStr := strings.TrimPrefix(stem, "session.v")
		if len(verStr) == 0 || verStr[0] == '0' {
			return 0, false, false
		}
		v, err := strconv.Atoi(verStr)
		if err != nil || v <= 0 {
			return 0, false, false
		}
		return v, compressed, true
	}
	return 0, false, false
}

// encodeDshSegment reproduces @deepseek-ai/dsh-session-persistence-jsonl encodeSegment().
func encodeDshSegment(raw string) string {
	if raw == "" {
		return ""
	}
	if raw == "." {
		return "~002E"
	}
	if raw == ".." {
		return "~002E~002E"
	}
	units := utf16.Encode([]rune(raw))
	var b strings.Builder
	for _, u := range units {
		if u < 128 && u != '~' && ((u >= 'A' && u <= 'Z') || (u >= 'a' && u <= 'z') || (u >= '0' && u <= '9') || u == '.' || u == '_' || u == '-') {
			b.WriteByte(byte(u))
		} else {
			hex := strings.ToUpper(strconv.FormatUint(uint64(u), 16))
			for len(hex) < 4 {
				hex = "0" + hex
			}
			b.WriteByte('~')
			b.WriteString(hex)
		}
	}
	return b.String()
}

// decodeDshSegment reverses encodeDshSegment() back to the original SessionId.
func decodeDshSegment(seg string) string {
	if !strings.ContainsRune(seg, '~') {
		return seg
	}
	units := make([]uint16, 0, len(seg))
	for i := 0; i < len(seg); {
		if seg[i] == '~' && i+5 <= len(seg) {
			if v, err := strconv.ParseUint(seg[i+1:i+5], 16, 16); err == nil {
				units = append(units, uint16(v))
				i += 5
				continue
			}
		}
		units = append(units, uint16(seg[i]))
		i++
	}
	return string(utf16.Decode(units))
}

type dshProjCacheEntry struct {
	title       string
	cwd         string
	createdAtMs int64
	updatedAtMs int64
	hasEvents   bool
}

func extractProjCacheEntry(rec map[string]any) dshProjCacheEntry {
	var out dshProjCacheEntry
	if ident, ok := rec["identity"].(map[string]any); ok {
		if cwd, ok := ident["cwd"].(string); ok {
			out.cwd = strings.TrimSpace(cwd)
		}
		if createdAt, ok := ident["createdAt"].(float64); ok && createdAt > 0 {
			out.createdAtMs = int64(createdAt)
		}
	}
	if rows, ok := rec["rows"].(map[string]any); ok {
		for k, rawRow := range rows {
			rowMap, ok := rawRow.(map[string]any)
			if !ok {
				continue
			}
			if seq, ok := rowMap["seq"].(float64); ok && seq >= 0 {
				out.hasEvents = true
			}
			if k == "title" {
				switch v := rowMap["val"].(type) {
				case string:
					if t := strings.TrimSpace(v); t != "" {
						out.title = t
					}
				case map[string]any:
					if t, ok := v["title"].(string); ok && strings.TrimSpace(t) != "" {
						out.title = strings.TrimSpace(t)
					}
					if upd, ok := v["updatedAt"].(float64); ok && int64(upd) > out.updatedAtMs {
						out.updatedAtMs = int64(upd)
					}
				}
			}
		}
	}
	return out
}

func loadDshProjectionCache(storagesRoot string) map[string]dshProjCacheEntry {
	result := make(map[string]dshProjCacheEntry)

	// Per-record layout (dsh 0.3.x default): <storages>/session_projcache/sessions/<key>.json
	perRecDir := filepath.Join(storagesRoot, "session_projcache", "sessions")
	if entries, err := os.ReadDir(perRecDir); err == nil {
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(strings.ToLower(e.Name()), ".json") {
				continue
			}
			raw, rerr := os.ReadFile(filepath.Join(perRecDir, e.Name()))
			if rerr != nil || len(raw) == 0 {
				continue
			}
			var doc struct {
				Record map[string]any `json:"record"`
			}
			if json.Unmarshal(raw, &doc) != nil || doc.Record == nil {
				continue
			}
			key := strings.TrimSuffix(e.Name(), filepath.Ext(e.Name()))
			result[decodeDshSegment(key)] = extractProjCacheEntry(doc.Record)
		}
	}

	// Legacy whole-unit fallback: <storages>/session_projcache.json
	if len(result) == 0 {
		if raw, err := os.ReadFile(filepath.Join(storagesRoot, "session_projcache.json")); err == nil && len(raw) > 0 {
			var doc struct {
				Tables struct {
					Sessions map[string]map[string]any `json:"sessions"`
				} `json:"tables"`
			}
			if json.Unmarshal(raw, &doc) == nil {
				for sid, rec := range doc.Tables.Sessions {
					result[sid] = extractProjCacheEntry(rec)
				}
			}
		}
	}
	return result
}

func loadDshWorkspaceSessionCwds(storagesRoot string) map[string]string {
	out := make(map[string]string)
	raw, err := os.ReadFile(filepath.Join(storagesRoot, "workspace.json"))
	if err != nil || len(raw) == 0 {
		return out
	}
	var doc struct {
		Tables struct {
			Workspaces map[string]struct {
				Path       string   `json:"path"`
				SessionIDs []string `json:"sessionIds"`
			} `json:"workspaces"`
		} `json:"tables"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return out
	}
	for _, ws := range doc.Tables.Workspaces {
		p := strings.TrimSpace(ws.Path)
		if p == "" {
			continue
		}
		for _, sid := range ws.SessionIDs {
			if s := strings.TrimSpace(sid); s != "" {
				out[s] = p
			}
		}
	}
	return out
}

type dshDiscoveredFile struct {
	filePath       string
	sessionDirName string
	compressed     bool
	modTime        time.Time
	size           int64
}

func selectLatestDshGenerationInDir(sessionDirPath, dirName string) (dshDiscoveredFile, bool) {
	entries, err := os.ReadDir(sessionDirPath)
	if err != nil {
		return dshDiscoveredFile{}, false
	}
	var best dshDiscoveredFile
	bestVer := -1
	found := false
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		ver, compressed, ok := parseDshGenerationFilename(e.Name())
		if !ok {
			continue
		}
		info, ierr := e.Info()
		if ierr != nil || info.Size() == 0 {
			continue
		}
		better := !found || ver > bestVer
		if !better && ver == bestVer {
			if info.ModTime().After(best.modTime) || (compressed && !best.compressed && info.ModTime().Equal(best.modTime)) {
				better = true
			}
		}
		if better {
			found = true
			bestVer = ver
			best = dshDiscoveredFile{
				filePath:       filepath.Join(sessionDirPath, e.Name()),
				sessionDirName: dirName,
				compressed:     compressed,
				modTime:        info.ModTime().UTC(),
				size:           info.Size(),
			}
		}
	}
	return best, found
}

func discoverDshSessionFiles(root string) []dshDiscoveredFile {
	topEntries, err := os.ReadDir(root)
	if err != nil {
		return nil
	}
	var out []dshDiscoveredFile
	for _, top := range topEntries {
		name := top.Name()
		if strings.HasPrefix(name, ".") {
			// Skip internal directories such as .segments / .locks
			continue
		}
		topPath := filepath.Join(root, name)
		if !top.IsDir() {
			low := strings.ToLower(name)
			if strings.HasSuffix(low, ".jsonl") || strings.HasSuffix(low, ".jsonl.zstd") || strings.HasSuffix(low, ".jsonl.zst") {
				if info, ierr := top.Info(); ierr == nil && info.Size() > 0 {
					stem := name
					for _, sfx := range []string{".jsonl.zstd", ".jsonl.zst", ".jsonl"} {
						if strings.HasSuffix(low, sfx) {
							stem = name[:len(name)-len(sfx)]
							break
						}
					}
					out = append(out, dshDiscoveredFile{
						filePath:       topPath,
						sessionDirName: stem,
						compressed:     strings.HasSuffix(low, ".zstd") || strings.HasSuffix(low, ".zst"),
						modTime:        info.ModTime().UTC(),
						size:           info.Size(),
					})
				}
			}
			continue
		}

		// Check if this directory itself directly contains canonical session*.jsonl[.zstd]
		if direct, ok := selectLatestDshGenerationInDir(topPath, name); ok {
			out = append(out, direct)
			continue
		}

		// Standard 3-level DSH layout: <sessions>/<projectDir>/<encodedSessionId>/session.v4.jsonl.zstd
		sessEntries, serr := os.ReadDir(topPath)
		if serr != nil {
			continue
		}
		for _, sess := range sessEntries {
			sName := sess.Name()
			if strings.HasPrefix(sName, ".") {
				continue
			}
			sPath := filepath.Join(topPath, sName)
			if sess.IsDir() {
				if chosen, ok := selectLatestDshGenerationInDir(sPath, sName); ok {
					out = append(out, chosen)
				}
			} else {
				low := strings.ToLower(sName)
				if strings.HasSuffix(low, ".jsonl") || strings.HasSuffix(low, ".jsonl.zstd") || strings.HasSuffix(low, ".jsonl.zst") {
					if info, ierr := sess.Info(); ierr == nil && info.Size() > 0 {
						stem := sName
						for _, sfx := range []string{".jsonl.zstd", ".jsonl.zst", ".jsonl"} {
							if strings.HasSuffix(low, sfx) {
								stem = sName[:len(sName)-len(sfx)]
								break
							}
						}
						out = append(out, dshDiscoveredFile{
							filePath:       sPath,
							sessionDirName: stem,
							compressed:     strings.HasSuffix(low, ".zstd") || strings.HasSuffix(low, ".zst"),
							modTime:        info.ModTime().UTC(),
							size:           info.Size(),
						})
					}
				}
			}
		}
	}
	return out
}

func extractDshFirstLineTitle(text string) string {
	t := strings.TrimSpace(text)
	if t == "" {
		return ""
	}
	if idx := strings.IndexAny(t, "\r\n"); idx >= 0 {
		t = strings.TrimSpace(t[:idx])
	}
	r := []rune(t)
	if len(r) > 80 {
		t = string(r[:80])
	}
	return t
}

func extractDshUserMessageText(rawData json.RawMessage) (text string, isHuman bool, hasContent bool) {
	// Canonical DSH schema: event.data IS UserMessage directly:
	//   { id, role: "user", content: [{ type: "text", text: "..." }], source: { kind: "user" } }
	// Also tolerate a nested { message: { content: [...] } } wrapper defensively.
	var direct struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		Source struct {
			Kind string `json:"kind"`
		} `json:"source"`
		Message *struct {
			Content []struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
			Source struct {
				Kind string `json:"kind"`
			} `json:"source"`
		} `json:"message"`
	}
	if json.Unmarshal(rawData, &direct) != nil {
		return "", false, false
	}
	sourceKind := strings.TrimSpace(direct.Source.Kind)
	blocks := direct.Content
	if len(blocks) == 0 && direct.Message != nil {
		blocks = direct.Message.Content
		if sourceKind == "" {
			sourceKind = strings.TrimSpace(direct.Message.Source.Kind)
		}
	}
	isHuman = sourceKind == "" || strings.EqualFold(sourceKind, "user")
	for _, b := range blocks {
		if b.Type == "image" || b.Type == "file" {
			hasContent = true
		}
		if (b.Type == "text" || b.Type == "") && strings.TrimSpace(b.Text) != "" {
			hasContent = true
			if text == "" {
				text = extractDshFirstLineTitle(b.Text)
			}
		}
	}
	return text, isHuman, hasContent
}

func scanDsh(home string, now time.Time) []protocol.ExternalSessionSummary {
	sessionsRoot := resolveDshSessionsRoot(home)
	discovered := discoverDshSessionFiles(sessionsRoot)
	if len(discovered) == 0 {
		return nil
	}

	storagesRoot := resolveDshStoragesRoot(home)
	projCache := loadDshProjectionCache(storagesRoot)
	wsCwds := loadDshWorkspaceSessionCwds(storagesRoot)

	seenIDs := make(map[string]bool, len(discovered))
	var out []protocol.ExternalSessionSummary

	for _, item := range discovered {
		f, err := os.Open(item.filePath)
		if err != nil {
			continue
		}
		readCap := item.size
		readTruncated := false
		if readCap > dshScanMaxRawReadBytes {
			readCap = dshScanMaxRawReadBytes
			readTruncated = true
		}
		rawBytes, rerr := io.ReadAll(io.LimitReader(f, readCap))
		_ = f.Close()
		if rerr != nil || len(rawBytes) == 0 {
			continue
		}

		var plain []byte
		hitPlainCap := readTruncated
		if isZstdBytes(rawBytes) {
			decoded, truncated, derr := decompressZstdConcat(rawBytes, dshScanMaxFrames, dshScanMaxPlainBytes)
			if derr != nil || len(decoded) == 0 {
				continue
			}
			plain = decoded
			if truncated {
				hitPlainCap = true
			}
		} else {
			if len(rawBytes) > dshScanMaxPlainBytes {
				plain = rawBytes[:dshScanMaxPlainBytes]
				hitPlainCap = true
			} else {
				plain = rawBytes
			}
		}

		br := bufio.NewReader(bytes.NewReader(plain))
		firstLine, _ := br.ReadBytes('\n')
		trimmedFirst := bytes.TrimSpace(firstLine)
		if len(trimmedFirst) == 0 || trimmedFirst[0] != '{' {
			continue
		}

		var header struct {
			Type      string `json:"type"`
			ID        string `json:"id"`
			Cwd       string `json:"cwd"`
			Origin    string `json:"origin"`
			Title     string `json:"title"`
			CreatedAt int64  `json:"createdAt"`
		}
		if json.Unmarshal(trimmedFirst, &header) != nil {
			continue
		}
		if strings.EqualFold(strings.TrimSpace(header.Origin), "subagent") {
			continue
		}

		extID := strings.TrimSpace(header.ID)
		if extID == "" {
			extID = strings.TrimSpace(decodeDshSegment(item.sessionDirName))
		}
		if extID == "" {
			continue
		}
		lowerKey := strings.ToLower(extID)
		if seenIDs[lowerKey] {
			continue
		}
		seenIDs[lowerKey] = true

		cached, hasCached := projCache[extID]
		title := strings.TrimSpace(header.Title)
		if title == "" && hasCached && cached.title != "" {
			title = cached.title
		}
		cwd := strings.TrimSpace(header.Cwd)
		if cwd == "" && hasCached && cached.cwd != "" {
			cwd = cached.cwd
		}
		if cwd == "" {
			if wsCwd, ok := wsCwds[extID]; ok {
				cwd = wsCwd
			}
		}

		hasUserOrAssistant := hitPlainCap || (hasCached && cached.hasEvents)
		var firstUserTitle string
		var latestEventMs int64 = header.CreatedAt
		if hasCached && cached.updatedAtMs > latestEventMs {
			latestEventMs = cached.updatedAtMs
		}
		turnOpen := false
		sawTurnLifecycle := false

		for i := 0; i < 400; i++ {
			ln, lerr := br.ReadBytes('\n')
			if len(ln) > 0 {
				trimmed := bytes.TrimSpace(ln)
				if len(trimmed) > 0 && trimmed[0] == '{' {
					var ev struct {
						Type string          `json:"type"`
						Time int64           `json:"time"`
						Data json.RawMessage `json:"data"`
					}
					if json.Unmarshal(trimmed, &ev) == nil {
						if ev.Time > latestEventMs {
							latestEventMs = ev.Time
						}
						switch ev.Type {
						case "session/title":
							var td struct {
								Title string `json:"title"`
							}
							if json.Unmarshal(ev.Data, &td) == nil && strings.TrimSpace(td.Title) != "" {
								title = strings.TrimSpace(td.Title)
							}
						case "user/message":
							msgText, isHuman, hasContent := extractDshUserMessageText(ev.Data)
							if isHuman && hasContent {
								hasUserOrAssistant = true
								if firstUserTitle == "" && msgText != "" {
									firstUserTitle = msgText
								}
							}
						case "assistant/message":
							hasUserOrAssistant = true
						case "working-directory/change":
							var wd struct {
								Cwd  string `json:"cwd"`
								Path string `json:"path"`
							}
							if json.Unmarshal(ev.Data, &wd) == nil {
								if strings.TrimSpace(wd.Cwd) != "" {
									cwd = strings.TrimSpace(wd.Cwd)
								} else if strings.TrimSpace(wd.Path) != "" {
									cwd = strings.TrimSpace(wd.Path)
								}
							}
						case "turn/start":
							sawTurnLifecycle = true
							turnOpen = true
						case "turn/end":
							sawTurnLifecycle = true
							turnOpen = false
						}
					}
				}
			}
			if lerr != nil {
				break
			}
		}

		if !hasUserOrAssistant {
			continue
		}
		if title == "" {
			title = firstUserTitle
		}
		if title == "" {
			title = "DSH Session " + shortID(extID)
		}

		mod := item.modTime
		if latestEventMs > 0 {
			evTime := time.UnixMilli(latestEventMs).UTC()
			if evTime.After(mod) {
				mod = evTime
			}
		}
		activeWriting := now.Sub(mod) < activeWriteWindow
		if !hitPlainCap && sawTurnLifecycle {
			activeWriting = turnOpen && now.Sub(mod) < 15*time.Minute
		}

		out = append(out, protocol.ExternalSessionSummary{
			Harness:       protocol.HarnessKindDsh,
			ExternalId:    extID,
			Title:         title,
			Cwd:           cwd,
			UpdatedAt:     mod.Format(time.RFC3339),
			ActiveWriting: activeWriting,
			FilePath:      item.filePath,
			FileSize:      item.size,
		})
	}
	return out
}

func locateDshTranscriptPath(home, externalID string) string {
	root := resolveDshSessionsRoot(home)
	// 1. Legacy flat files directly under <sessionsRoot>
	for _, sfx := range []string{".jsonl.zstd", ".jsonl.zst", ".jsonl"} {
		cand := filepath.Join(root, externalID+sfx)
		if st, err := os.Stat(cand); err == nil && !st.IsDir() {
			return cand
		}
	}

	// 2. Canonical 3-level layout: <sessionsRoot>/<projectDir>/<encodedSessionId>/session.v*.jsonl[.zstd]
	encodedID := encodeDshSegment(externalID)
	topEntries, err := os.ReadDir(root)
	if err != nil {
		return ""
	}
	for _, top := range topEntries {
		if !top.IsDir() || strings.HasPrefix(top.Name(), ".") {
			continue
		}
		projDir := filepath.Join(root, top.Name())
		for _, dirName := range []string{encodedID, externalID} {
			if dirName == "" {
				continue
			}
			sessDir := filepath.Join(projDir, dirName)
			if st, serr := os.Stat(sessDir); serr == nil && st.IsDir() {
				if chosen, ok := selectLatestDshGenerationInDir(sessDir, dirName); ok {
					return chosen.filePath
				}
			}
		}
	}
	return ""
}

// readJSONLBackwardWindowFromBytes mirrors readJSONLBackwardWindow on an in-memory
// UTF-8 JSONL slice (used for Zstd-compressed DSH transcripts).
func readJSONLBackwardWindowFromBytes(data []byte, endOffset, windowBytes int64) ([]byte, int64) {
	fileSize := int64(len(data))
	if endOffset <= 0 || endOffset > fileSize {
		endOffset = fileSize
	}
	if endOffset == 0 {
		return nil, 0
	}
	if windowBytes <= 0 {
		windowBytes = 1536 * 1024
	}
	rawStart := endOffset - windowBytes
	if rawStart < 0 {
		rawStart = 0
	}
	chunk := data[rawStart:endOffset]
	if rawStart == 0 {
		return chunk, 0
	}
	if idx := bytes.IndexByte(chunk, '\n'); idx >= 0 && idx+1 < len(chunk) {
		return chunk[idx+1:], rawStart + int64(idx+1)
	}
	const maxSingleLineBytes int64 = 4 * 1024 * 1024
	rescueLimit := endOffset - maxSingleLineBytes
	if rescueLimit < 0 {
		rescueLimit = 0
	}
	if rescueLimit < rawStart {
		prefix := data[rescueLimit:rawStart]
		if lastNl := bytes.LastIndexByte(prefix, '\n'); lastNl >= 0 {
			lineStart := rescueLimit + int64(lastNl+1)
			return data[lineStart:endOffset], lineStart
		}
		if rescueLimit == 0 {
			return data[:endOffset], 0
		}
		return nil, rescueLimit
	}
	return nil, rawStart
}
