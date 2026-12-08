package gitops

import (
	"fmt"
	"path/filepath"
	"strings"

	"cc-agent/host/internal/protocol"
)

// ListBranches lists local and remote branches sorted by latest committer date.
func ListBranches(repoPath string, limit int) (protocol.GitBranchesListResult, error) {
	if strings.TrimSpace(repoPath) == "" {
		return protocol.GitBranchesListResult{Branches: []protocol.GitBranchItem{}}, fmt.Errorf("repoPath is required")
	}
	absRepo, err := filepath.Abs(repoPath)
	if err != nil {
		return protocol.GitBranchesListResult{Branches: []protocol.GitBranchItem{}}, err
	}
	if limit <= 0 {
		limit = 200
	}
	if limit > 500 {
		limit = 500
	}

	out, err := runGit(
		absRepo,
		"for-each-ref",
		"--sort=-committerdate",
		"--format=%(refname)%09%(refname:short)%09%(committerdate:iso-strict)%09%(HEAD)",
		"refs/heads",
		"refs/remotes",
	)
	if err != nil {
		return protocol.GitBranchesListResult{Branches: []protocol.GitBranchItem{}}, err
	}

	branches := make([]protocol.GitBranchItem, 0, 16)
	seen := make(map[string]struct{})
	for _, rawLine := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n") {
		if strings.TrimSpace(rawLine) == "" {
			continue
		}
		parts := strings.Split(rawLine, "\t")
		if len(parts) < 2 {
			continue
		}
		fullRef := strings.TrimSpace(parts[0])
		shortName := strings.TrimSpace(parts[1])
		if shortName == "" || shortName == "origin/HEAD" || strings.HasSuffix(shortName, "/HEAD") {
			continue
		}
		if _, dup := seen[shortName]; dup {
			continue
		}
		seen[shortName] = struct{}{}

		committedAt := ""
		if len(parts) >= 3 {
			committedAt = strings.TrimSpace(parts[2])
		}
		isCurrent := false
		if len(parts) >= 4 && strings.TrimSpace(parts[3]) == "*" {
			isCurrent = true
		}
		isRemote := strings.HasPrefix(fullRef, "refs/remotes/")

		branches = append(branches, protocol.GitBranchItem{
			Name:        shortName,
			IsRemote:    isRemote,
			IsCurrent:   isCurrent,
			CommittedAt: committedAt,
		})
		if len(branches) >= limit {
			break
		}
	}

	return protocol.GitBranchesListResult{Branches: branches}, nil
}
