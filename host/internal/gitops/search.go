package gitops

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"cc-agent/host/internal/protocol"
)

var searchSkipDirs = map[string]bool{
	".git":         true,
	"node_modules": true,
	"dist":         true,
	".next":        true,
	"target":       true,
	".worktrees":   true,
	".venv":        true,
	"__pycache__":  true,
	"build":        true,
}

func scoreFilePath(relPath, queryLow string) int64 {
	if queryLow == "" {
		// Favor shallow files when no query is entered
		depth := strings.Count(relPath, "/")
		if depth >= 5 {
			return 10
		}
		return int64(60 - depth*8)
	}
	lowPath := strings.ToLower(relPath)
	base := lowPath
	if idx := strings.LastIndexByte(lowPath, '/'); idx >= 0 {
		base = lowPath[idx+1:]
	}
	if base == queryLow {
		return 100
	}
	if strings.HasPrefix(base, queryLow) {
		return 85
	}
	if strings.Contains(base, queryLow) {
		return 70
	}
	if strings.Contains(lowPath, queryLow) {
		return 55
	}
	// Ordered subsequence fuzzy match
	qi := 0
	for i := 0; i < len(lowPath) && qi < len(queryLow); i++ {
		if lowPath[i] == queryLow[qi] {
			qi++
		}
	}
	if qi == len(queryLow) {
		return 35
	}
	return 0
}

func listCandidateFiles(worktreePath string) []string {
	// Fast path: git ls-files respects .gitignore automatically
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", "-C", worktreePath, "ls-files", "-co", "--exclude-standard")
	if out, err := cmd.Output(); err == nil {
		lines := strings.Split(strings.ReplaceAll(string(out), "\r\n", "\n"), "\n")
		seen := make(map[string]struct{}, len(lines))
		res := make([]string, 0, len(lines))
		for _, ln := range lines {
			clean := strings.TrimSpace(strings.ReplaceAll(ln, "\\", "/"))
			if clean == "" {
				continue
			}
			if _, dup := seen[clean]; dup {
				continue
			}
			seen[clean] = struct{}{}
			res = append(res, clean)
			if len(res) >= 15000 {
				break
			}
		}
		if len(res) > 0 {
			return res
		}
	}

	// Fallback for non-git or empty-index directories: bounded filesystem walk
	res := make([]string, 0, 256)
	_ = filepath.WalkDir(worktreePath, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if p == worktreePath {
			return nil
		}
		name := d.Name()
		if d.IsDir() {
			if searchSkipDirs[name] {
				return filepath.SkipDir
			}
			return nil
		}
		rel, rerr := filepath.Rel(worktreePath, p)
		if rerr != nil {
			return nil
		}
		res = append(res, filepath.ToSlash(rel))
		if len(res) >= 15000 {
			return fs.SkipAll
		}
		return nil
	})
	return res
}

// SearchFiles performs fast fuzzy file matching inside worktreePath for Composer `@` mentions.
func SearchFiles(worktreePath, query string, limit int) ([]protocol.WorktreeFileMatch, error) {
	if strings.TrimSpace(worktreePath) == "" {
		return nil, errors.New("worktreePath is required")
	}
	absRoot, err := filepath.Abs(worktreePath)
	if err != nil {
		return nil, err
	}
	st, err := os.Stat(absRoot)
	if err != nil || !st.IsDir() {
		return nil, errors.New("worktreePath does not exist or is not a directory")
	}

	if limit <= 0 {
		limit = 20
	}
	if limit > 60 {
		limit = 60
	}

	candidates := listCandidateFiles(absRoot)
	qLow := strings.ToLower(strings.TrimSpace(query))

	matches := make([]protocol.WorktreeFileMatch, 0, min(limit*2, len(candidates)))
	for _, rel := range candidates {
		score := scoreFilePath(rel, qLow)
		if score <= 0 {
			continue
		}
		matches = append(matches, protocol.WorktreeFileMatch{
			Path:  rel,
			IsDir: false,
			Score: score,
		})
	}

	sort.Slice(matches, func(i, j int) bool {
		if matches[i].Score != matches[j].Score {
			return matches[i].Score > matches[j].Score
		}
		if len(matches[i].Path) != len(matches[j].Path) {
			return len(matches[i].Path) < len(matches[j].Path)
		}
		return matches[i].Path < matches[j].Path
	})

	if len(matches) > limit {
		matches = matches[:limit]
	}
	return matches, nil
}
