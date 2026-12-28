package gitops

import (
	"bytes"
	"encoding/base64"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"cc-agent/host/internal/protocol"
)

type DiffResult struct {
	Files          []protocol.GitDiffFile `json:"files"`
	TotalAdditions int64                  `json:"totalAdditions"`
	TotalDeletions int64                  `json:"totalDeletions"`
}

type FileEntry struct {
	Path  string `json:"path"`
	IsDir bool   `json:"isDir"`
	Size  int64  `json:"size"`
}

// ComputeDiff returns structured diffs for tracked changes (vs baseBranch or HEAD)
// plus untracked files inside worktreePath (FR-REV-01).
func ComputeDiff(worktreePath, baseBranch string) (*DiffResult, error) {
	absWT, err := filepath.Abs(worktreePath)
	if err != nil {
		return nil, err
	}

	diffTarget := "HEAD"
	if strings.TrimSpace(baseBranch) != "" {
		if mb, err := runGit(absWT, "merge-base", baseBranch, "HEAD"); err == nil && mb != "" {
			diffTarget = mb
		}
	}

	rawDiff, _ := runGit(absWT, "diff", "--no-color", "--unified=3", diffTarget)
	files := parseUnifiedDiff(rawDiff)
	seen := make(map[string]bool, len(files))
	for _, f := range files {
		seen[f.Path] = true
	}

	// Include untracked non-ignored files (excluding .agents/task/ and shared node_modules symlinks)
	untrackedRaw, _ := runGit(absWT, "ls-files", "--others", "--exclude-standard")
	for _, rel := range strings.Split(untrackedRaw, "\n") {
		rel = strings.TrimSpace(rel)
		if rel == "" || seen[rel] || strings.HasPrefix(rel, ".agents/task/") {
			continue
		}
		slashRel := filepath.ToSlash(rel)
		if slashRel == "node_modules" || strings.HasSuffix(slashRel, "/node_modules") {
			continue
		}
		full := filepath.Join(absWT, filepath.FromSlash(rel))
		if lst, lerr := os.Lstat(full); lerr == nil && lst.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
			if targetSt, terr := os.Stat(full); terr == nil && targetSt.IsDir() {
				continue
			}
		}
		st, err := os.Stat(full)
		if err != nil || st.IsDir() || st.Size() > 512*1024 {
			continue
		}
		raw, err := os.ReadFile(full)
		if err != nil {
			continue
		}
		contentLines := strings.Split(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n")
		if len(contentLines) > 0 && contentLines[len(contentLines)-1] == "" {
			contentLines = contentLines[:len(contentLines)-1]
		}
		diffLines := make([]protocol.GitDiffLine, 0, len(contentLines))
		for i, text := range contentLines {
			diffLines = append(diffLines, protocol.GitDiffLine{
				OldLine: 0,
				NewLine: int64(i + 1),
				Kind:    "add",
				Text:    text,
			})
		}
		files = append(files, protocol.GitDiffFile{
			Path:      filepath.ToSlash(rel),
			Status:    "added",
			Additions: int64(len(diffLines)),
			Deletions: 0,
			Lines:     diffLines,
		})
	}

	sort.Slice(files, func(i, j int) bool { return files[i].Path < files[j].Path })

	var totalAdd, totalDel int64
	for _, f := range files {
		totalAdd += f.Additions
		totalDel += f.Deletions
	}
	return &DiffResult{
		Files:          files,
		TotalAdditions: totalAdd,
		TotalDeletions: totalDel,
	}, nil
}

func parseUnifiedDiff(raw string) []protocol.GitDiffFile {
	if strings.TrimSpace(raw) == "" {
		return []protocol.GitDiffFile{}
	}
	var files []protocol.GitDiffFile
	var current *protocol.GitDiffFile
	var oldLine, newLine int64

	flush := func() {
		if current != nil {
			if current.Lines == nil {
				current.Lines = []protocol.GitDiffLine{}
			}
			files = append(files, *current)
			current = nil
		}
	}

	for _, line := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		if strings.HasPrefix(line, "diff --git ") {
			flush()
			parts := strings.Fields(line)
			filePath := "unknown"
			if len(parts) >= 4 {
				filePath = strings.TrimPrefix(parts[3], "b/")
			}
			current = &protocol.GitDiffFile{
				Path:   filePath,
				Status: "modified",
				Lines:  []protocol.GitDiffLine{},
			}
			continue
		}
		if current == nil {
			continue
		}
		if strings.HasPrefix(line, "new file mode") {
			current.Status = "added"
			continue
		}
		if strings.HasPrefix(line, "deleted file mode") {
			current.Status = "deleted"
			continue
		}
		if strings.HasPrefix(line, "--- ") || strings.HasPrefix(line, "+++ ") || strings.HasPrefix(line, "index ") {
			continue
		}
		if strings.HasPrefix(line, "@@ ") {
			oldLine, newLine = parseHunkHeader(line)
			current.Lines = append(current.Lines, protocol.GitDiffLine{
				OldLine: 0,
				NewLine: 0,
				Kind:    "hunk",
				Text:    line,
			})
			continue
		}
		if strings.HasPrefix(line, "+") {
			current.Additions++
			current.Lines = append(current.Lines, protocol.GitDiffLine{
				OldLine: 0,
				NewLine: newLine,
				Kind:    "add",
				Text:    line[1:],
			})
			newLine++
		} else if strings.HasPrefix(line, "-") {
			current.Deletions++
			current.Lines = append(current.Lines, protocol.GitDiffLine{
				OldLine: oldLine,
				NewLine: 0,
				Kind:    "del",
				Text:    line[1:],
			})
			oldLine++
		} else if strings.HasPrefix(line, " ") {
			current.Lines = append(current.Lines, protocol.GitDiffLine{
				OldLine: oldLine,
				NewLine: newLine,
				Kind:    "ctx",
				Text:    line[1:],
			})
			oldLine++
			newLine++
		}
	}
	flush()
	return files
}

func parseHunkHeader(header string) (int64, int64) {
	// Format: @@ -12,4 +15,7 @@
	var oldStart, newStart int64 = 1, 1
	fields := strings.Fields(header)
	for _, f := range fields {
		if strings.HasPrefix(f, "-") && len(f) > 1 {
			num := strings.SplitN(f[1:], ",", 2)[0]
			if v, err := strconv.ParseInt(num, 10, 64); err == nil {
				oldStart = v
			}
		} else if strings.HasPrefix(f, "+") && len(f) > 1 {
			num := strings.SplitN(f[1:], ",", 2)[0]
			if v, err := strconv.ParseInt(num, 10, 64); err == nil {
				newStart = v
			}
		}
	}
	return oldStart, newStart
}

func isSkippedDirEntry(fullPath string, d fs.DirEntry) bool {
	name := d.Name()
	if name != ".git" && name != "node_modules" && name != "dist" && name != ".next" {
		return false
	}
	if d.IsDir() {
		return true
	}
	// Handle both POSIX symlinks (ModeSymlink) and Windows NTFS directory junctions (ModeIrregular).
	if d.Type()&(fs.ModeSymlink|fs.ModeIrregular) != 0 {
		if st, err := os.Stat(fullPath); err == nil && st.IsDir() {
			return true
		}
	}
	return false
}

// ListFiles returns read-only workspace files (skipping .git & node_modules).
func ListFiles(worktreePath, subPath string) ([]FileEntry, error) {
	absWT, err := filepath.Abs(worktreePath)
	if err != nil {
		return nil, err
	}
	root := absWT
	if strings.TrimSpace(subPath) != "" {
		cand := filepath.Clean(filepath.Join(absWT, filepath.FromSlash(subPath)))
		if !isWithinRoot(absWT, cand) {
			return nil, errors.New("path escapes worktree root")
		}
		root = cand
	}

	out := make([]FileEntry, 0, 64)
	seen := make(map[string]bool, 64)

	// Add immediate children first so top-level folders/files are never truncated by the 500-entry cap.
	if topEntries, rerr := os.ReadDir(root); rerr == nil {
		for _, d := range topEntries {
			name := d.Name()
			full := filepath.Join(root, name)
			if isSkippedDirEntry(full, d) {
				continue
			}
			rel, relErr := filepath.Rel(absWT, full)
			if relErr != nil {
				continue
			}
			slashRel := filepath.ToSlash(rel)
			seen[slashRel] = true
			var sz int64
			if !d.IsDir() {
				if info, ierr := d.Info(); ierr == nil {
					sz = info.Size()
				}
			}
			out = append(out, FileEntry{
				Path:  slashRel,
				IsDir: d.IsDir(),
				Size:  sz,
			})
			if len(out) >= 500 {
				return out, nil
			}
		}
	}

	err = filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if p == root {
			return nil
		}
		if isSkippedDirEntry(p, d) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		rel, rerr := filepath.Rel(absWT, p)
		if rerr != nil {
			return nil
		}
		slashRel := filepath.ToSlash(rel)
		if seen[slashRel] {
			return nil
		}
		seen[slashRel] = true
		var sz int64
		if !d.IsDir() {
			if info, ierr := d.Info(); ierr == nil {
				sz = info.Size()
			}
		}
		out = append(out, FileEntry{
			Path:  slashRel,
			IsDir: d.IsDir(),
			Size:  sz,
		})
		if len(out) >= 500 {
			return fs.SkipAll
		}
		return nil
	})
	if err != nil && !errors.Is(err, fs.SkipAll) {
		return nil, err
	}
	return out, nil
}

func imageMimeType(path string) (string, bool) {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".png":
		return "image/png", true
	case ".jpg", ".jpeg":
		return "image/jpeg", true
	case ".gif":
		return "image/gif", true
	case ".webp":
		return "image/webp", true
	case ".bmp":
		return "image/bmp", true
	case ".ico":
		return "image/x-icon", true
	default:
		return "", false
	}
}

// ReadFile reads a text, JSONL (head+tail for >2MB transcripts), or binary image file
// safely confined inside worktreePath.
func ReadFile(worktreePath, relPath string) (map[string]any, error) {
	absWT, err := filepath.Abs(worktreePath)
	if err != nil {
		return nil, err
	}
	target := filepath.Clean(filepath.Join(absWT, filepath.FromSlash(relPath)))
	if !isWithinRoot(absWT, target) {
		return nil, errors.New("path escapes worktree root")
	}
	st, err := os.Stat(target)
	if err != nil {
		return nil, err
	}
	if st.IsDir() {
		return nil, errors.New("target is a directory")
	}

	// Binary image preview (up to 8MB, returned as base64)
	if mime, ok := imageMimeType(target); ok {
		const maxImgBytes = 8 * 1024 * 1024
		if st.Size() > maxImgBytes {
			return nil, errors.New("image exceeds 8MB preview limit")
		}
		raw, err := os.ReadFile(target)
		if err != nil {
			return nil, err
		}
		return map[string]any{
			"path":      filepath.ToSlash(relPath),
			"content":   base64.StdEncoding.EncodeToString(raw),
			"size":      st.Size(),
			"truncated": false,
			"isBase64":  true,
			"mimeType":  mime,
		}, nil
	}

	// Reject non-image binary database/protobuf stores before reading megabytes into JSON.
	lowTarget := strings.ToLower(target)
	for _, binExt := range []string{".db", ".sqlite", ".sqlite3", ".pb", "-wal", "-shm", "-journal", ".wal", ".shm", ".journal"} {
		if strings.HasSuffix(lowTarget, binExt) {
			return nil, errors.New("binary file preview is not supported")
		}
	}

	f, err := os.Open(target)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	// Large JSONL transcript files: keep first 128KB (session_meta / opening prompt)
	// + last 2MB (latest conversation turns & final report), aligned on newline boundaries.
	if strings.HasSuffix(lowTarget, ".jsonl") {
		const maxJsonlDirect = 2 * 1024 * 1024
		if st.Size() <= maxJsonlDirect {
			raw, err := io.ReadAll(f)
			if err != nil {
				return nil, err
			}
			return map[string]any{
				"path":      filepath.ToSlash(relPath),
				"content":   string(raw),
				"size":      st.Size(),
				"truncated": false,
			}, nil
		}
		const headBytes = 128 * 1024
		const tailBytes = 2 * 1024 * 1024
		headBuf := make([]byte, headBytes)
		hn, _ := io.ReadFull(f, headBuf)
		headChunk := headBuf[:hn]
		if idx := bytes.LastIndexByte(headChunk, '\n'); idx > 0 {
			headChunk = headChunk[:idx+1]
		}
		tailOffset := st.Size() - tailBytes
		if tailOffset < int64(hn) {
			tailOffset = int64(hn)
		}
		tailLen := int(st.Size() - tailOffset)
		tailBuf := make([]byte, tailLen)
		tn, _ := f.ReadAt(tailBuf, tailOffset)
		tailChunk := tailBuf[:tn]
		if idx := bytes.IndexByte(tailChunk, '\n'); idx >= 0 && idx+1 < len(tailChunk) {
			tailChunk = tailChunk[idx+1:]
		}
		combined := make([]byte, 0, len(headChunk)+1+len(tailChunk))
		combined = append(combined, headChunk...)
		if len(combined) > 0 && combined[len(combined)-1] != '\n' {
			combined = append(combined, '\n')
		}
		combined = append(combined, tailChunk...)
		return map[string]any{
			"path":      filepath.ToSlash(relPath),
			"content":   string(combined),
			"size":      st.Size(),
			"truncated": true,
		}, nil
	}

	const maxBytes = 1024 * 1024
	truncated := st.Size() > maxBytes
	buf := make([]byte, min(int(st.Size()), maxBytes))
	n, _ := io.ReadFull(f, buf)
	sampleLen := min(n, 512)
	if sampleLen > 0 {
		sample := buf[:sampleLen]
		if bytes.HasPrefix(sample, []byte("SQLite format 3\x00")) || bytes.Count(sample, []byte{0}) >= 2 {
			return nil, errors.New("binary file preview is not supported")
		}
	}
	return map[string]any{
		"path":      filepath.ToSlash(relPath),
		"content":   string(buf[:n]),
		"size":      st.Size(),
		"truncated": truncated,
	}, nil
}

func resolveGitOpsPath(p string) string {
	cleaned := filepath.Clean(p)
	if resolved, err := filepath.EvalSymlinks(cleaned); err == nil {
		return resolved
	}
	cur := cleaned
	var suffix []string
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return cleaned
		}
		suffix = append(suffix, filepath.Base(cur))
		cur = parent
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			for i := len(suffix) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, suffix[i])
			}
			return filepath.Clean(resolved)
		}
	}
}

func isWithinRoot(root, target string) bool {
	realRoot := resolveGitOpsPath(root)
	realTarget := resolveGitOpsPath(target)
	rel, err := filepath.Rel(realRoot, realTarget)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}
