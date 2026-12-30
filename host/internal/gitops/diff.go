package gitops

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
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

func gitWorktreeRoot(worktreePath string) (string, error) {
	if strings.TrimSpace(worktreePath) == "" {
		return "", errors.New("worktreePath is required")
	}
	absWT, err := filepath.Abs(worktreePath)
	if err != nil {
		return "", err
	}
	// Git can discover a parent repository after a linked worktree loses its .git file.
	top, err := runGitRaw(absWT, nil, "rev-parse", "--show-toplevel")
	if err != nil {
		return "", err
	}
	root, err := os.Stat(absWT)
	if err != nil {
		return "", err
	}
	actual, err := os.Stat(strings.TrimSuffix(top, "\n"))
	if err != nil || !os.SameFile(root, actual) {
		return "", fmt.Errorf("not a git worktree root: %s", absWT)
	}
	return absWT, nil
}

func isTaskPath(rel string) bool {
	rel = strings.ToLower(rel)
	return rel == ".agents/task" || strings.HasPrefix(rel, ".agents/task/")
}

func protectedPath(rel string) bool {
	if isTaskPath(rel) {
		return true
	}
	// Match policy's sensitive_read rules without importing the adapter/scanner cycle.
	norm := "/" + strings.ToLower(path.Clean(strings.ReplaceAll(strings.TrimSpace(rel), "\\", "/")))
	base := path.Base(norm)
	switch base {
	case ".git", ".env", "remote-connection.txt", "id_rsa", "id_ed25519",
		"secrets.json", "secrets.yaml", "secrets.yml", "secrets.toml":
		return true
	}
	if strings.HasPrefix(base, ".env.") && base != ".env.example" && base != ".env.sample" && base != ".env.template" {
		return true
	}
	switch path.Ext(base) {
	case ".pem", ".key", ".p12", ".pfx":
		return true
	}
	for _, marker := range []string{"/.git/", "/.ssh/", "/.aws/credentials", "/.codex/auth.json", "/.factory/auth", "/.cc-agent/host.json"} {
		if strings.Contains(norm, marker) {
			return true
		}
	}
	return false
}

// Return the local target on success, or the Git path to exclude on failure.
// Missing leaves are legitimate tracked deletions and may need to be restored.
func worktreeFile(root, rel string) (string, bool) {
	local := filepath.FromSlash(rel)
	if !filepath.IsLocal(local) {
		return rel, false
	}
	// The worktree root itself may be an alias for a sensitive directory.
	realRoot := resolveGitOpsPath(root)
	protected := protectedPath(rel) || protectedPath(filepath.Join(root, local)) ||
		(realRoot != root && protectedPath(filepath.Join(realRoot, local)))
	full := root
	parts := strings.Split(rel, "/")
	for i, part := range parts {
		if protected && i == len(parts)-1 {
			break
		}
		full = filepath.Join(full, part)
		info, err := os.Lstat(full)
		if os.IsNotExist(err) {
			break
		}
		if err != nil {
			return rel, false
		}
		if info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
			// Git validates exclusions too. Never pass a path below a link to git add.
			if i != len(parts)-1 {
				return strings.Join(parts[:i+1], "/"), false
			}
			real, err := filepath.EvalSymlinks(full)
			if err != nil || !isWithinRoot(root, real) || protectedPath(real) {
				return rel, false
			}
			target, err := filepath.Rel(realRoot, real)
			if err != nil || protectedPath(filepath.ToSlash(target)) {
				return rel, false
			}
			return target, true
		}
	}
	if protected {
		return rel, false
	}
	return local, true
}

// Exclude guarded paths before Git reads worktree content or writes an index.
func guardedPathspec(root string, paths ...[]string) []string {
	spec := []string{"--", "."}
	seen := make(map[string]bool)
	for _, list := range paths {
		for _, rel := range list {
			if _, checked := seen[rel]; checked {
				continue
			}
			blocked, ok := worktreeFile(root, rel)
			seen[rel] = false
			if !ok && !seen[blocked] {
				seen[blocked] = true
				spec = append(spec, ":(top,exclude,literal)"+blocked)
			}
		}
	}
	return spec
}

func treePaths(root, tree string) ([]string, error) {
	return gitPaths(root, "ls-tree", "-r", "--name-only", tree)
}

func gitPatch(root string, revisions ...string) ([]protocol.GitDiffFile, error) {
	var lists [][]string
	for _, rev := range revisions {
		paths, err := treePaths(root, rev)
		if err != nil {
			return nil, err
		}
		lists = append(lists, paths)
	}
	if len(revisions) == 1 {
		paths, err := gitPaths(root, "ls-files", "--cached")
		if err != nil {
			return nil, err
		}
		lists = append(lists, paths)
	}
	args := append([]string{"diff", "--no-color", "--no-ext-diff", "--no-textconv", "--unified=3", "--src-prefix=a/", "--dst-prefix=b/"}, revisions...)
	raw, err := runGitRaw(root, nil, append(args, guardedPathspec(root, lists...)...)...)
	if err != nil {
		return nil, err
	}
	return parseUnifiedDiff(raw), nil
}

// ComputeDiff returns tracked changes (vs baseBranch or HEAD) plus untracked files.
func ComputeDiff(worktreePath, baseBranch string) (*DiffResult, error) {
	absWT, err := gitWorktreeRoot(worktreePath)
	if err != nil {
		return nil, err
	}
	diffTarget, err := runGit(absWT, "rev-parse", "--verify", "HEAD^{commit}")
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(baseBranch) != "" {
		diffTarget, err = runGit(absWT, "merge-base", baseBranch, diffTarget)
		if err != nil {
			return nil, err
		}
	}
	files, err := gitPatch(absWT, diffTarget)
	if err != nil {
		return nil, err
	}
	seen := make(map[string]bool, len(files))
	for _, f := range files {
		seen[f.Path] = true
	}

	untracked, err := gitPaths(absWT, "ls-files", "--others", "--exclude-standard")
	if err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(absWT)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	for _, rel := range untracked {
		if seen[rel] || rel == "node_modules" || strings.HasSuffix(rel, "/node_modules") {
			continue
		}
		target, ok := worktreeFile(absWT, rel)
		if !ok {
			continue
		}
		st, err := root.Stat(target)
		if err != nil || !st.Mode().IsRegular() {
			continue
		}
		if st.Size() > 512*1024 {
			files = append(files, protocol.GitDiffFile{Path: rel, Status: "added", Lines: []protocol.GitDiffLine{}})
			continue
		}
		f, err := root.Open(target)
		if err != nil {
			return nil, err
		}
		raw, err := io.ReadAll(io.LimitReader(f, 512*1024))
		f.Close()
		if err != nil {
			return nil, err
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
			Path:      rel,
			Status:    "added",
			Additions: int64(len(diffLines)),
			Deletions: 0,
			Lines:     diffLines,
		})
	}

	return summarizeDiff(files), nil
}

const (
	maxDiffLinesPerFile   = 2500
	maxTotalDiffLines     = 15000
	maxTotalDiffTextBytes = 2 * 1024 * 1024
)

func summarizeDiff(files []protocol.GitDiffFile) *DiffResult {
	sort.Slice(files, func(i, j int) bool { return files[i].Path < files[j].Path })

	var totalAdd, totalDel int64
	var keptLines int
	var keptBytes int
	for i := range files {
		totalAdd += files[i].Additions
		totalDel += files[i].Deletions
		lines := files[i].Lines
		if len(lines) == 0 {
			continue
		}
		if keptLines >= maxTotalDiffLines || keptBytes >= maxTotalDiffTextBytes {
			files[i].Lines = []protocol.GitDiffLine{}
			continue
		}
		limit := len(lines)
		if limit > maxDiffLinesPerFile {
			limit = maxDiffLinesPerFile
		}
		if rem := maxTotalDiffLines - keptLines; limit > rem {
			limit = rem
		}
		end := 0
		for end < limit {
			lineBytes := len(lines[end].Text) + 32
			if keptBytes+lineBytes > maxTotalDiffTextBytes && end > 0 {
				break
			}
			keptBytes += lineBytes
			keptLines++
			end++
		}
		if end < len(lines) {
			trimmed := make([]protocol.GitDiffLine, end, end+1)
			copy(trimmed, lines[:end])
			trimmed = append(trimmed, protocol.GitDiffLine{
				Kind: "hunk",
				Text: fmt.Sprintf("@@ ... 其余 %d 行已折叠以保护内存，可在文件目录查看完整文件 @@", len(lines)-end),
			})
			files[i].Lines = trimmed
		}
	}
	return &DiffResult{
		Files:          files,
		TotalAdditions: totalAdd,
		TotalDeletions: totalDel,
	}
}

func decodeGitPath(path string) string {
	if strings.HasPrefix(path, "\"") {
		if decoded, err := strconv.Unquote(path); err == nil {
			return decoded
		}
	}
	return path
}

// Mode-only and binary patches have no ---/+++ headers. For a plain
// unquoted pair the two names are identical, even if the name contains " b/".
func gitHeaderPath(pair string) string {
	if first, err := strconv.QuotedPrefix(pair); err == nil {
		pair = strings.TrimPrefix(pair[len(first):], " ")
	} else if mid := len(pair) / 2; mid < len(pair) && pair[mid] == ' ' &&
		strings.TrimPrefix(pair[:mid], "a/") == strings.TrimPrefix(pair[mid+1:], "b/") {
		pair = pair[mid+1:]
	} else if _, dest, ok := strings.Cut(pair, " b/"); ok {
		return dest
	} else if _, dest, ok := strings.Cut(pair, " \"b/"); ok {
		pair = "\"b/" + dest
	}
	return strings.TrimPrefix(decodeGitPath(pair), "b/")
}

func parseUnifiedDiff(raw string) []protocol.GitDiffFile {
	files := []protocol.GitDiffFile{}
	var current *protocol.GitDiffFile
	var oldLine, newLine int64
	inHunk := false
	for _, line := range strings.Split(strings.TrimSuffix(raw, "\n"), "\n") {
		line = strings.TrimSuffix(line, "\r")
		if pair, ok := strings.CutPrefix(line, "diff --git "); ok {
			files = append(files, protocol.GitDiffFile{
				Path: gitHeaderPath(pair), Status: "modified", Lines: []protocol.GitDiffLine{},
			})
			current = &files[len(files)-1]
			inHunk = false
			continue
		}
		if current == nil {
			continue
		}
		if strings.HasPrefix(line, "@@ ") {
			inHunk = true
			oldLine, newLine = parseHunkHeader(line)
			current.Lines = append(current.Lines, protocol.GitDiffLine{Kind: "hunk", Text: line})
			continue
		}
		if !inHunk {
			switch {
			case strings.HasPrefix(line, "new file mode"):
				current.Status = "added"
			case strings.HasPrefix(line, "deleted file mode"):
				current.Status = "deleted"
			case strings.HasPrefix(line, "+++ "), strings.HasPrefix(line, "--- "):
				path, _, _ := strings.Cut(line[4:], "\t")
				if path != "/dev/null" {
					prefix := "b/"
					if line[0] == '-' {
						prefix = "a/"
					}
					current.Path = strings.TrimPrefix(decodeGitPath(path), prefix)
				}
			case strings.HasPrefix(line, "rename to "), strings.HasPrefix(line, "copy to "):
				_, path, _ := strings.Cut(line, " to ")
				current.Path = decodeGitPath(path)
			}
			continue
		}
		if line == "" { // diff.suppressBlankEmpty
			line = " "
		}
		entry := protocol.GitDiffLine{Text: line[1:]}
		switch line[0] {
		case '+':
			entry.Kind, entry.NewLine = "add", newLine
			newLine++
			current.Additions++
		case '-':
			entry.Kind, entry.OldLine = "del", oldLine
			oldLine++
			current.Deletions++
		case ' ':
			entry.Kind, entry.OldLine, entry.NewLine = "ctx", oldLine, newLine
			oldLine++
			newLine++
		default:
			continue
		}
		current.Lines = append(current.Lines, entry)
	}
	filtered := files[:0]
	for _, file := range files {
		if !protectedPath(file.Path) {
			filtered = append(filtered, file)
		}
	}
	return filtered
}

func parseHunkHeader(header string) (int64, int64) {
	ranges, _, _ := strings.Cut(strings.TrimPrefix(header, "@@ "), " @@")
	fields := strings.Fields(ranges)
	if len(fields) != 2 {
		return 1, 1
	}
	old, _, _ := strings.Cut(strings.TrimPrefix(fields[0], "-"), ",")
	new, _, _ := strings.Cut(strings.TrimPrefix(fields[1], "+"), ",")
	oldStart, _ := strconv.ParseInt(old, 10, 64)
	newStart, _ := strconv.ParseInt(new, 10, 64)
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
	if strings.TrimSpace(worktreePath) == "" {
		return nil, errors.New("worktreePath is required")
	}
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
	// Reject missing or non-directory roots instead of returning an empty listing,
	// so cloud-side project registration can validate remote directories strictly.
	rootInfo, err := os.Stat(root)
	if err != nil {
		return nil, fmt.Errorf("directory not found: %w", err)
	}
	if !rootInfo.IsDir() {
		return nil, fmt.Errorf("not a directory: %s", root)
	}

	out := make([]FileEntry, 0, 64)
	seen := make(map[string]bool, 64)

	// Add immediate children first so top-level folders/files are never truncated by the 500-entry cap.
	topEntries, rerr := os.ReadDir(root)
	if rerr != nil {
		return nil, rerr
	}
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

	err = filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			if p == root {
				return walkErr
			}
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
