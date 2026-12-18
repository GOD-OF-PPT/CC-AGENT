package gitops

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"

	"cc-agent/host/internal/protocol"
)

const snapshotMaxHashBytes = 4 * 1024 * 1024 // 4MB cap for exact SHA-256

// CaptureWorkspaceSnapshot records current Git HEAD SHA and digests of all dirty/untracked files
// (excluding `.agents/task/`) so cross-harness round-trips can compute exact files modified offline.
func CaptureWorkspaceSnapshot(worktreePath string) (*protocol.WorkspaceSnapshotPayload, error) {
	absWT, err := filepath.Abs(worktreePath)
	if err != nil {
		return nil, err
	}
	headSha, _ := runGit(absWT, "rev-parse", "HEAD")
	headSha = strings.TrimSpace(headSha)

	// Use `-z` via raw exec.Command (NO strings.TrimSpace!) so the leading status space in ` M path` is preserved.
	cmd := exec.Command("git", "status", "--porcelain=v1", "-z", "-uall")
	cmd.Dir = absWT
	rawStatus, err := cmd.Output()
	if err != nil {
		// Non-git directory fallback: still return empty snapshot cleanly
		return &protocol.WorkspaceSnapshotPayload{
			HeadSha:    headSha,
			DirtyFiles: []protocol.WorkspaceFileDigest{},
		}, nil
	}

	tokens := strings.Split(string(rawStatus), "\x00")
	seen := make(map[string]bool)
	dirty := make([]protocol.WorkspaceFileDigest, 0, len(tokens))

	for i := 0; i < len(tokens); i++ {
		tok := tokens[i]
		if len(tok) < 4 {
			continue
		}
		xy := tok[:2]
		rel := filepath.ToSlash(strings.TrimSpace(tok[3:]))
		// For rename/copy records (`R ` / `C `), `-z` emits the source path as the next NUL token.
		if strings.ContainsAny(xy, "RC") && i+1 < len(tokens) {
			i++
		}
		if rel == "" || rel == ".agents/task" || strings.HasPrefix(rel, ".agents/task/") {
			continue
		}
		if seen[rel] {
			continue
		}
		seen[rel] = true

		status := classifyPorcelainStatus(xy)
		fullPath := filepath.Join(absWT, filepath.FromSlash(rel))
		digest := computeFileDigest(fullPath, status)
		dirty = append(dirty, protocol.WorkspaceFileDigest{
			Path:   rel,
			Status: status,
			Digest: digest,
		})
	}

	sort.Slice(dirty, func(i, j int) bool {
		return dirty[i].Path < dirty[j].Path
	})

	return &protocol.WorkspaceSnapshotPayload{
		HeadSha:    headSha,
		DirtyFiles: dirty,
	}, nil
}

func classifyPorcelainStatus(xy string) string {
	switch {
	case xy == "??":
		return "untracked"
	case strings.Contains(xy, "D"):
		return "deleted"
	case strings.Contains(xy, "A"):
		return "added"
	case strings.Contains(xy, "R"):
		return "renamed"
	default:
		return "modified"
	}
}

func computeFileDigest(fullPath, status string) string {
	if status == "deleted" {
		return "DELETED"
	}
	st, err := os.Stat(fullPath)
	if err != nil {
		return "MISSING"
	}
	if st.IsDir() {
		return "DIR"
	}
	if st.Size() > snapshotMaxHashBytes {
		return fmt.Sprintf("stat:%d:%d", st.Size(), st.ModTime().UnixNano())
	}
	raw, err := os.ReadFile(fullPath)
	if err != nil {
		return fmt.Sprintf("stat:%d:%d", st.Size(), st.ModTime().UnixNano())
	}
	sum := sha256.Sum256(raw)
	return "sha256:" + hex.EncodeToString(sum[:12])
}
