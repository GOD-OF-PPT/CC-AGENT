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
	launchBin, launchArgs := rpc.UnwrapCommand(bin, args)
	cmd := exec.CommandContext(ctx, launchBin, launchArgs...)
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

type IssueComment struct {
	Author string `json:"author"`
	Body   string `json:"body"`
}

type IssueItem struct {
	Number    int            `json:"number"`
	Title     string         `json:"title"`
	Body      string         `json:"body"`
	URL       string         `json:"url"`
	State     string         `json:"state"`
	Author    string         `json:"author"`
	Labels    []string       `json:"labels"`
	Comments  []IssueComment `json:"comments"`
	UpdatedAt string         `json:"updatedAt"`
}

type PRItem struct {
	Number      int    `json:"number"`
	Title       string `json:"title"`
	Body        string `json:"body"`
	URL         string `json:"url"`
	HeadRefName string `json:"headRefName"`
	BaseRefName string `json:"baseRefName"`
	Author      string `json:"author"`
	UpdatedAt   string `json:"updatedAt"`
}

type PRCommentItem struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"` // "review_inline" | "review" | "comment"
	Author    string `json:"author"`
	Path      string `json:"path,omitempty"`
	Line      int    `json:"line,omitempty"`
	Body      string `json:"body"`
	CreatedAt string `json:"createdAt,omitempty"`
}

type PRCommentsResult struct {
	Number      int             `json:"number"`
	Title       string          `json:"title"`
	URL         string          `json:"url"`
	HeadRefName string          `json:"headRefName"`
	BaseRefName string          `json:"baseRefName"`
	Comments    []PRCommentItem `json:"comments"`
}

// ListIssues lists GitHub issues for a project repository (FR-GH-04).
func ListIssues(ctx context.Context, cmd protocol.GhIssuesListCommand) ([]IssueItem, error) {
	ghBin, err := resolveGh()
	if err != nil {
		return nil, err
	}
	state := strings.TrimSpace(cmd.State)
	if state == "" {
		state = "open"
	}
	limit := cmd.Limit
	if limit <= 0 || limit > 100 {
		limit = 30
	}
	args := []string{
		"issue", "list",
		"--state", state,
		"--limit", strconv.FormatInt(limit, 10),
		"--json", "number,title,body,url,state,author,labels,comments,updatedAt",
	}
	if strings.TrimSpace(cmd.GithubRepo) != "" {
		args = append(args, "--repo", strings.TrimSpace(cmd.GithubRepo))
	}
	dir := cmd.RepoPath
	if st, serr := os.Stat(dir); serr != nil || !st.IsDir() {
		dir = ""
	}
	out, err := runCmd(ctx, dir, ghBin, args...)
	if err != nil {
		return nil, err
	}
	if out == "" {
		return []IssueItem{}, nil
	}

	var raw []struct {
		Number    int    `json:"number"`
		Title     string `json:"title"`
		Body      string `json:"body"`
		URL       string `json:"url"`
		State     string `json:"state"`
		UpdatedAt string `json:"updatedAt"`
		Author    *struct {
			Login string `json:"login"`
		} `json:"author"`
		Labels []struct {
			Name string `json:"name"`
		} `json:"labels"`
		Comments []struct {
			Body   string `json:"body"`
			Author *struct {
				Login string `json:"login"`
			} `json:"author"`
		} `json:"comments"`
	}
	if err := json.Unmarshal([]byte(out), &raw); err != nil {
		return nil, fmt.Errorf("parse gh issue list: %w", err)
	}
	items := make([]IssueItem, 0, len(raw))
	for _, r := range raw {
		author := ""
		if r.Author != nil {
			author = r.Author.Login
		}
		labels := make([]string, 0, len(r.Labels))
		for _, l := range r.Labels {
			if l.Name != "" {
				labels = append(labels, l.Name)
			}
		}
		cmts := make([]IssueComment, 0, len(r.Comments))
		for _, c := range r.Comments {
			ca := ""
			if c.Author != nil {
				ca = c.Author.Login
			}
			cmts = append(cmts, IssueComment{Author: ca, Body: c.Body})
		}
		items = append(items, IssueItem{
			Number:    r.Number,
			Title:     r.Title,
			Body:      r.Body,
			URL:       r.URL,
			State:     r.State,
			Author:    author,
			Labels:    labels,
			Comments:  cmts,
			UpdatedAt: r.UpdatedAt,
		})
	}
	return items, nil
}

// ListPRs lists GitHub pull requests for a project repository (FR-GH-05).
func ListPRs(ctx context.Context, cmd protocol.GhPrsListCommand) ([]PRItem, error) {
	ghBin, err := resolveGh()
	if err != nil {
		return nil, err
	}
	state := strings.TrimSpace(cmd.State)
	if state == "" {
		state = "open"
	}
	limit := cmd.Limit
	if limit <= 0 || limit > 100 {
		limit = 20
	}
	args := []string{
		"pr", "list",
		"--state", state,
		"--limit", strconv.FormatInt(limit, 10),
		"--json", "number,title,body,url,headRefName,baseRefName,author,updatedAt",
	}
	if strings.TrimSpace(cmd.GithubRepo) != "" {
		args = append(args, "--repo", strings.TrimSpace(cmd.GithubRepo))
	}
	dir := cmd.RepoPath
	if st, serr := os.Stat(dir); serr != nil || !st.IsDir() {
		dir = ""
	}
	out, err := runCmd(ctx, dir, ghBin, args...)
	if err != nil {
		return nil, err
	}
	if out == "" {
		return []PRItem{}, nil
	}

	var raw []struct {
		Number      int    `json:"number"`
		Title       string `json:"title"`
		Body        string `json:"body"`
		URL         string `json:"url"`
		HeadRefName string `json:"headRefName"`
		BaseRefName string `json:"baseRefName"`
		UpdatedAt   string `json:"updatedAt"`
		Author      *struct {
			Login string `json:"login"`
		} `json:"author"`
	}
	if err := json.Unmarshal([]byte(out), &raw); err != nil {
		return nil, fmt.Errorf("parse gh pr list: %w", err)
	}
	items := make([]PRItem, 0, len(raw))
	for _, r := range raw {
		author := ""
		if r.Author != nil {
			author = r.Author.Login
		}
		items = append(items, PRItem{
			Number:      r.Number,
			Title:       r.Title,
			Body:        r.Body,
			URL:         r.URL,
			HeadRefName: r.HeadRefName,
			BaseRefName: r.BaseRefName,
			Author:      author,
			UpdatedAt:   r.UpdatedAt,
		})
	}
	return items, nil
}

// ListPRComments retrieves PR discussion, review summaries, and inline code review comments (FR-GH-05).
func ListPRComments(ctx context.Context, cmd protocol.GhPrCommentsCommand) (*PRCommentsResult, error) {
	ghBin, err := resolveGh()
	if err != nil {
		return nil, err
	}
	numStr := strconv.FormatInt(cmd.PrNumber, 10)
	args := []string{
		"pr", "view", numStr,
		"--json", "number,title,url,headRefName,baseRefName,comments,reviews",
	}
	if strings.TrimSpace(cmd.GithubRepo) != "" {
		args = append(args, "--repo", strings.TrimSpace(cmd.GithubRepo))
	}
	dir := cmd.RepoPath
	if st, serr := os.Stat(dir); serr != nil || !st.IsDir() {
		dir = ""
	}
	out, err := runCmd(ctx, dir, ghBin, args...)
	if err != nil {
		return nil, err
	}

	var view struct {
		Number      int    `json:"number"`
		Title       string `json:"title"`
		URL         string `json:"url"`
		HeadRefName string `json:"headRefName"`
		BaseRefName string `json:"baseRefName"`
		Comments    []struct {
			ID        string `json:"id"`
			Body      string `json:"body"`
			CreatedAt string `json:"createdAt"`
			Author    *struct {
				Login string `json:"login"`
			} `json:"author"`
		} `json:"comments"`
		Reviews []struct {
			ID          string `json:"id"`
			Body        string `json:"body"`
			SubmittedAt string `json:"submittedAt"`
			Author      *struct {
				Login string `json:"login"`
			} `json:"author"`
		} `json:"reviews"`
	}
	if err := json.Unmarshal([]byte(out), &view); err != nil {
		return nil, fmt.Errorf("parse gh pr view: %w", err)
	}

	comments := make([]PRCommentItem, 0, len(view.Comments)+len(view.Reviews))
	for i, r := range view.Reviews {
		if strings.TrimSpace(r.Body) == "" {
			continue
		}
		author := ""
		if r.Author != nil {
			author = r.Author.Login
		}
		id := r.ID
		if id == "" {
			id = fmt.Sprintf("rev_%d", i+1)
		}
		comments = append(comments, PRCommentItem{
			ID:        id,
			Kind:      "review",
			Author:    author,
			Body:      r.Body,
			CreatedAt: r.SubmittedAt,
		})
	}
	for i, c := range view.Comments {
		if strings.TrimSpace(c.Body) == "" {
			continue
		}
		author := ""
		if c.Author != nil {
			author = c.Author.Login
		}
		id := c.ID
		if id == "" {
			id = fmt.Sprintf("cmt_%d", i+1)
		}
		comments = append(comments, PRCommentItem{
			ID:        id,
			Kind:      "comment",
			Author:    author,
			Body:      c.Body,
			CreatedAt: c.CreatedAt,
		})
	}

	// Best-effort fetch inline pull request review comments via gh api
	if strings.TrimSpace(cmd.GithubRepo) != "" {
		apiPath := fmt.Sprintf("repos/%s/pulls/%d/comments", strings.TrimSpace(cmd.GithubRepo), cmd.PrNumber)
		if apiOut, aerr := runCmd(ctx, dir, ghBin, "api", apiPath); aerr == nil && apiOut != "" {
			var inline []struct {
				ID        any    `json:"id"`
				Path      string `json:"path"`
				Line      int    `json:"line"`
				OrigLine  int    `json:"original_line"`
				Body      string `json:"body"`
				CreatedAt string `json:"created_at"`
				User      *struct {
					Login string `json:"login"`
				} `json:"user"`
			}
			if json.Unmarshal([]byte(apiOut), &inline) == nil {
				for _, ic := range inline {
					if strings.TrimSpace(ic.Body) == "" {
						continue
					}
					line := ic.Line
					if line == 0 {
						line = ic.OrigLine
					}
					author := ""
					if ic.User != nil {
						author = ic.User.Login
					}
					comments = append(comments, PRCommentItem{
						ID:        fmt.Sprintf("inline_%v", ic.ID),
						Kind:      "review_inline",
						Author:    author,
						Path:      ic.Path,
						Line:      line,
						Body:      ic.Body,
						CreatedAt: ic.CreatedAt,
					})
				}
			}
		}
	}

	return &PRCommentsResult{
		Number:      view.Number,
		Title:       view.Title,
		URL:         view.URL,
		HeadRefName: view.HeadRefName,
		BaseRefName: view.BaseRefName,
		Comments:    comments,
	}, nil
}
