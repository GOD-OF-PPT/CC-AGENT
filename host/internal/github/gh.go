package github

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"cc-agent/host/internal/gitops"
	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/redact"
	"cc-agent/host/internal/rpc"
)

type RepoItem struct {
	Name          string `json:"name"`
	NameWithOwner string `json:"nameWithOwner"`
	Description   string `json:"description"`
	URL           string `json:"url"`
	SSHURL        string `json:"sshUrl"`
	DefaultBranch string `json:"defaultBranch"`
	IsPrivate     bool   `json:"isPrivate"`
	UpdatedAt     string `json:"updatedAt"`
}

type CloneResult struct {
	Name          string `json:"name"`
	RepoPath      string `json:"repoPath"`
	DefaultBranch string `json:"defaultBranch"`
	GithubRepo    string `json:"githubRepo"`
}

type CreatePRResult struct {
	Number     int    `json:"number"`
	URL        string `json:"url"`
	Title      string `json:"title"`
	BranchName string `json:"branchName"`
	BaseBranch string `json:"baseBranch"`
}

var prURLRe = regexp.MustCompile(`https?://[^\s]+/pull/(\d+)`)

func runCmd(ctx context.Context, dir, bin string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, bin, args...)
	if dir != "" {
		cmd.Dir = dir
	}
	cmd.Env = rpc.DefaultEnv()
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = strings.TrimSpace(stdout.String())
		}
		if msg == "" {
			msg = err.Error()
		}
		return "", fmt.Errorf("%s %s: %s", filepath.Base(bin), strings.Join(args, " "), redact.String(msg))
	}
	return strings.TrimSpace(stdout.String()), nil
}

func resolveGh() (string, error) {
	bin, err := rpc.ResolveBinary("CC_BIN_GH", "gh")
	if err != nil {
		return "", fmt.Errorf("gh CLI not found (install GitHub CLI and run `gh auth login`, or configure GH_TOKEN): %w", err)
	}
	return bin, nil
}

// ListRepos queries repositories accessible to the host's authenticated `gh` CLI (FR-GH-01, FR-GH-02).
func ListRepos(ctx context.Context, limit int64) ([]RepoItem, error) {
	ghBin, err := resolveGh()
	if err != nil {
		return nil, err
	}
	if limit <= 0 || limit > 100 {
		limit = 30
	}
	out, err := runCmd(
		ctx,
		"",
		ghBin,
		"repo", "list",
		"--limit", strconv.FormatInt(limit, 10),
		"--json", "name,nameWithOwner,description,url,sshUrl,defaultBranchRef,isPrivate,updatedAt",
	)
	if err != nil {
		return nil, err
	}
	if out == "" {
		return []RepoItem{}, nil
	}

	var raw []struct {
		Name             string `json:"name"`
		NameWithOwner    string `json:"nameWithOwner"`
		Description      string `json:"description"`
		URL              string `json:"url"`
		SSHURL           string `json:"sshUrl"`
		IsPrivate        bool   `json:"isPrivate"`
		UpdatedAt        string `json:"updatedAt"`
		DefaultBranchRef *struct {
			Name string `json:"name"`
		} `json:"defaultBranchRef"`
	}
	if err := json.Unmarshal([]byte(out), &raw); err != nil {
		return nil, fmt.Errorf("parse gh repo list output: %w", err)
	}
	items := make([]RepoItem, 0, len(raw))
	for _, r := range raw {
		defBranch := "main"
		if r.DefaultBranchRef != nil && r.DefaultBranchRef.Name != "" {
			defBranch = r.DefaultBranchRef.Name
		}
		items = append(items, RepoItem{
			Name:          r.Name,
			NameWithOwner: r.NameWithOwner,
			Description:   r.Description,
			URL:           r.URL,
			SSHURL:        r.SSHURL,
			DefaultBranch: defBranch,
			IsPrivate:     r.IsPrivate,
			UpdatedAt:     r.UpdatedAt,
		})
	}
	return items, nil
}

// CloneRepo clones a GitHub repository into the host's managed cloneRoot (D32, FR-GH-02).
func CloneRepo(ctx context.Context, cmd protocol.GhRepoCloneCommand, defaultRoot string) (*CloneResult, error) {
	root := strings.TrimSpace(cmd.CloneRoot)
	if root == "" {
		root = strings.TrimSpace(defaultRoot)
	}
	if root == "" {
		return nil, errors.New("cloneRoot is required")
	}

	repoName := strings.TrimSpace(cmd.RepoName)
	if repoName == "" && cmd.NameWithOwner != "" {
		parts := strings.Split(strings.Trim(cmd.NameWithOwner, "/"), "/")
		repoName = parts[len(parts)-1]
	}
	if repoName == "" || repoName == "." || repoName == ".." ||
		strings.ContainsAny(repoName, `/\`) || strings.Contains(repoName, "..") {
		return nil, fmt.Errorf("invalid repository directory name: %q", repoName)
	}

	absRoot, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(absRoot, 0o755); err != nil {
		return nil, fmt.Errorf("create cloneRoot %s: %w", absRoot, err)
	}

	targetDir := filepath.Join(absRoot, repoName)
	rel, err := filepath.Rel(absRoot, targetDir)
	if err != nil || strings.HasPrefix(rel, "..") {
		return nil, errors.New("target directory escapes cloneRoot")
	}

	// If already cloned as a git repo, reuse it idempotently
	if st, statErr := os.Stat(filepath.Join(targetDir, ".git")); statErr == nil && (st.IsDir() || st.Mode().IsRegular()) {
		branch, _ := gitops.DetectDefaultBranch(targetDir)
		if branch == "" {
			branch = "main"
		}
		return &CloneResult{
			Name:          repoName,
			RepoPath:      targetDir,
			DefaultBranch: branch,
			GithubRepo:    cmd.NameWithOwner,
		}, nil
	}

	if strings.TrimSpace(cmd.CloneUrl) != "" {
		if _, err := runCmd(ctx, absRoot, "git", "clone", strings.TrimSpace(cmd.CloneUrl), targetDir); err != nil {
			return nil, err
		}
	} else {
		ghBin, err := resolveGh()
		if err != nil {
			return nil, err
		}
		if _, err := runCmd(ctx, absRoot, ghBin, "repo", "clone", cmd.NameWithOwner, targetDir); err != nil {
			return nil, err
		}
	}

	branch, err := gitops.DetectDefaultBranch(targetDir)
	if err != nil || branch == "" {
		branch = "main"
	}

	return &CloneResult{
		Name:          repoName,
		RepoPath:      targetDir,
		DefaultBranch: branch,
		GithubRepo:    cmd.NameWithOwner,
	}, nil
}

// CreatePR commits pending changes if dirty, pushes branch to origin, and creates a GitHub PR (FR-GH-03).
func CreatePR(ctx context.Context, cmd protocol.GhPrCreateCommand) (*CreatePRResult, error) {
	if strings.TrimSpace(cmd.WorktreePath) == "" || strings.TrimSpace(cmd.BranchName) == "" {
		return nil, errors.New("worktreePath and branchName are required")
	}
	absWT, err := filepath.Abs(cmd.WorktreePath)
	if err != nil {
		return nil, err
	}

	// Commit uncommitted worktree changes before pushing
	status, err := runCmd(ctx, absWT, "git", "status", "--porcelain")
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(status) != "" {
		if _, err := runCmd(ctx, absWT, "git", "add", "-A"); err != nil {
			return nil, err
		}
		commitMsg := strings.TrimSpace(cmd.CommitMessage)
		if commitMsg == "" {
			commitMsg = strings.TrimSpace(cmd.Title)
		}
		if commitMsg == "" {
			commitMsg = fmt.Sprintf("chore(cc-agent): %s", cmd.BranchName)
		}
		if _, err := runCmd(ctx, absWT, "git", "-c", "user.name=CC-AGENT", "-c", "user.email=cc-agent@local", "commit", "-m", commitMsg); err != nil {
			return nil, err
		}
	}

	// Push task branch to origin
	if _, err := runCmd(ctx, absWT, "git", "push", "-u", "origin", cmd.BranchName); err != nil {
		return nil, err
	}

	ghBin, err := resolveGh()
	if err != nil {
		return nil, err
	}

	baseBranch := strings.TrimSpace(cmd.BaseBranch)
	if baseBranch == "" {
		baseBranch = "main"
	}
	args := []string{
		"pr", "create",
		"--base", baseBranch,
		"--head", cmd.BranchName,
		"--title", cmd.Title,
		"--body", cmd.Body,
	}
	if strings.TrimSpace(cmd.GithubRepo) != "" {
		args = append(args, "--repo", strings.TrimSpace(cmd.GithubRepo))
	}

	out, err := runCmd(ctx, absWT, ghBin, args...)
	if err != nil {
		return nil, err
	}

	prURL := strings.TrimSpace(out)
	prNum := 0
	if m := prURLRe.FindStringSubmatch(out); len(m) == 2 {
		prURL = m[0]
		prNum, _ = strconv.Atoi(m[1])
	}

	return &CreatePRResult{
		Number:     prNum,
		URL:        prURL,
		Title:      cmd.Title,
		BranchName: cmd.BranchName,
		BaseBranch: baseBranch,
	}, nil
}
