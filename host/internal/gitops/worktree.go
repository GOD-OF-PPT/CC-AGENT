package gitops

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"

	"cc-agent/host/internal/protocol"
)

var worktreeMu sync.Mutex

type WorktreeResult struct {
	WorktreePath         string `json:"worktreePath"`
	BranchName           string `json:"branchName"`
	BaseBranch           string `json:"baseBranch"`
	Mode                 string `json:"mode"`
	ConfigSource         string `json:"configSource,omitempty"`
	SetupPendingApproval bool   `json:"setupPendingApproval,omitempty"`
	SetupHash            string `json:"setupHash,omitempty"`
}

type CreateWorktreeOptions struct {
	RepoPath          string
	TaskID            string
	BaseBranch        string
	Mode              string
	ApproveSetupHash  string
	SkipSetupScript   bool
	ApprovalStorePath string
}

var safeTaskIDRe = regexp.MustCompile(`[^a-zA-Z0-9._-]+`)

func sanitizeTaskID(taskID string) string {
	s := safeTaskIDRe.ReplaceAllString(strings.TrimSpace(taskID), "-")
	s = strings.Trim(s, "-.")
	if s == "" {
		return "task"
	}
	return s
}

func runGit(dir string, args ...string) (string, error) {
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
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
		return "", fmt.Errorf("git %s: %s", strings.Join(args, " "), msg)
	}
	return strings.TrimSpace(stdout.String()), nil
}

// DetectDefaultBranch returns the current checked-out branch of repoPath.
func DetectDefaultBranch(repoPath string) (string, error) {
	if _, err := os.Stat(repoPath); err != nil {
		return "", fmt.Errorf("repo path does not exist: %w", err)
	}
	branch, err := runGit(repoPath, "rev-parse", "--abbrev-ref", "HEAD")
	if err != nil {
		return "", err
	}
	if branch == "HEAD" || branch == "" {
		return "main", nil
	}
	return branch, nil
}

// EnsureAgentsExclude guarantees `.agents/task/` is listed in git's local
// info/exclude so task handoff/attachment files never pollute git status (FR-GIT-02).
func EnsureAgentsExclude(repoOrWorktree string) error {
	commonDir, err := runGit(repoOrWorktree, "rev-parse", "--git-common-dir")
	if err != nil {
		return err
	}
	if !filepath.IsAbs(commonDir) {
		commonDir = filepath.Join(repoOrWorktree, commonDir)
	}
	excludePath := filepath.Join(commonDir, "info", "exclude")
	if err := os.MkdirAll(filepath.Dir(excludePath), 0o755); err != nil {
		return err
	}
	existing, _ := os.ReadFile(excludePath)
	const rule = ".agents/task/"
	for _, line := range strings.Split(string(existing), "\n") {
		if strings.TrimSpace(line) == rule {
			return nil
		}
	}
	var buf bytes.Buffer
	buf.Write(existing)
	if len(existing) > 0 && existing[len(existing)-1] != '\n' {
		buf.WriteByte('\n')
	}
	buf.WriteString("# CC-AGENT local task scratch/handoff (FR-GIT-02)\n")
	buf.WriteString(rule + "\n")
	return os.WriteFile(excludePath, buf.Bytes(), 0o644)
}

// CreateWorktree creates an isolated git worktree on branch `agent/<taskId>` or
// binds `main_dir` directly (FR-GIT-01 / FR-GIT-02 / FR-GIT-03).
func CreateWorktree(repoPath, taskID, baseBranch, mode string) (*WorktreeResult, error) {
	return CreateWorktreeWithOptions(CreateWorktreeOptions{
		RepoPath:   repoPath,
		TaskID:     taskID,
		BaseBranch: baseBranch,
		Mode:       mode,
	}, nil)
}

// CreateWorktreeWithOptions creates an isolated worktree with cc-agent.yaml / orca.yaml / t3.json /
// .worktreeinclude support, SHA-256 setup script approval gating, and streaming progress callbacks.
func CreateWorktreeWithOptions(
	opts CreateWorktreeOptions,
	onProgress func(ev protocol.WorktreeSetupProgressEvent),
) (*WorktreeResult, error) {
	worktreeMu.Lock()
	defer worktreeMu.Unlock()

	emit := func(phase, msg string, pct int64, setupHash string, requiresApproval bool) {
		if onProgress == nil {
			return
		}
		onProgress(protocol.WorktreeSetupProgressEvent{
			TaskID:           opts.TaskID,
			Phase:            phase,
			Message:          msg,
			Percent:          pct,
			SetupHash:        setupHash,
			RequiresApproval: requiresApproval,
		})
	}

	absRepo, err := filepath.Abs(opts.RepoPath)
	if err != nil {
		return nil, err
	}
	if st, err := os.Stat(absRepo); err != nil || !st.IsDir() {
		return nil, fmt.Errorf("repository directory not found: %s", absRepo)
	}
	if _, err := runGit(absRepo, "rev-parse", "--is-inside-work-tree"); err != nil {
		// Non-Git directory: bind directory directly so users can chat or work without git init
		emit("ready", "非 Git 目录，已直接绑定工作目录", 100, "", false)
		return &WorktreeResult{
			WorktreePath: absRepo,
			BranchName:   "",
			BaseBranch:   "",
			Mode:         "main_dir",
		}, nil
	}

	baseBranch := opts.BaseBranch
	if strings.TrimSpace(baseBranch) == "" {
		detected, err := DetectDefaultBranch(absRepo)
		if err != nil {
			return nil, err
		}
		baseBranch = detected
	}

	if err := EnsureAgentsExclude(absRepo); err != nil {
		return nil, err
	}

	if opts.Mode == "main_dir" {
		emit("ready", "已绑定主目录", 100, "", false)
		return &WorktreeResult{
			WorktreePath: absRepo,
			BranchName:   baseBranch,
			BaseBranch:   baseBranch,
			Mode:         "main_dir",
		}, nil
	}

	emit("creating_worktree", "正在创建独立 Git Worktree…", 20, "", false)

	safeID := sanitizeTaskID(opts.TaskID)
	branchName := "agent/" + safeID
	parentDir := filepath.Dir(absRepo)
	repoName := filepath.Base(absRepo)
	wtRoot := filepath.Join(parentDir, ".cc-worktrees")
	if err := os.MkdirAll(wtRoot, 0o755); err != nil {
		return nil, err
	}
	wtPath := filepath.Join(wtRoot, repoName+"-"+safeID)

	// If worktree already exists (idempotent retry), return it cleanly
	if st, err := os.Stat(wtPath); err == nil && st.IsDir() {
		emit("ready", "复用已有 Worktree", 100, "", false)
		return &WorktreeResult{
			WorktreePath: wtPath,
			BranchName:   branchName,
			BaseBranch:   baseBranch,
			Mode:         "worktree",
		}, nil
	}

	// Create worktree + branch from baseBranch (or origin/baseBranch for remote PR branches)
	if _, err := runGit(absRepo, "worktree", "add", "-b", branchName, wtPath, baseBranch); err != nil {
		// Try fetching remote PR branch if local ref is missing
		_, _ = runGit(absRepo, "fetch", "origin", baseBranch)
		if _, errRemote := runGit(absRepo, "worktree", "add", "-b", branchName, wtPath, "origin/"+baseBranch); errRemote != nil {
			if _, err2 := runGit(absRepo, "worktree", "add", wtPath, branchName); err2 != nil {
				return nil, err
			}
		}
	}

	res := &WorktreeResult{
		WorktreePath: wtPath,
		BranchName:   branchName,
		BaseBranch:   baseBranch,
		Mode:         "worktree",
	}

	// Materialize cc-agent.yaml / orca.yaml / t3.json / .worktreeinclude compatibility config
	cfg, cfgErr := LoadWorktreeConfig(absRepo)
	if cfgErr == nil && cfg != nil {
		res.ConfigSource = cfg.ConfigSource
		if len(cfg.SharedDirectories) > 0 || len(cfg.IncludePatterns) > 0 {
			emit("linking_shared", "正在挂载共享目录与复制 .worktreeinclude 文件…", 55, "", false)
			linked, linkErr := linkSharedDirectories(absRepo, wtPath, cfg.SharedDirectories)
			if linkErr != nil {
				return nil, linkErr
			}
			if _, _, copyErr := materializeIncludePatterns(
				absRepo,
				wtPath,
				cfg.IncludePatterns,
				linked,
				MaxIncludeCopyBytes,
				MaxIncludeCopyFiles,
			); copyErr != nil {
				return nil, copyErr
			}
		}

		if len(cfg.SetupCommands) > 0 && !opts.SkipSetupScript {
			storePath := opts.ApprovalStorePath
			if strings.TrimSpace(storePath) == "" {
				storePath = defaultApprovalStorePath()
			}
			if opts.ApproveSetupHash != "" && opts.ApproveSetupHash == cfg.SetupHash {
				_ = ApproveWorktreeSetupWithStore(storePath, absRepo, cfg.SetupHash)
			}
			if IsWorktreeSetupApprovedWithStore(storePath, absRepo, cfg.SetupHash) {
				emit("running_setup", "正在执行已批准的 Worktree 初始化脚本…", 80, cfg.SetupHash, false)
				if err := runWorktreeSetupCommands(wtPath, cfg.SetupCommands); err != nil {
					return nil, err
				}
			} else {
				res.SetupPendingApproval = true
				res.SetupHash = cfg.SetupHash
				emit(
					"setup_approval_required",
					fmt.Sprintf("检测到未批准的 %s 初始化脚本（SHA-256 变更或首次运行），需人工确认后执行", cfg.ConfigSource),
					85,
					cfg.SetupHash,
					true,
				)
			}
		}
	}

	emit("ready", "Worktree 已就绪", 100, res.SetupHash, false)
	return res, nil
}

// WriteHandoff writes `.agents/task/handoff.md` inside the task worktree (FR-QUO-04).
func WriteHandoff(worktreePath, content string) (string, error) {
	if strings.TrimSpace(worktreePath) == "" {
		return "", errors.New("worktreePath is required")
	}
	_ = EnsureAgentsExclude(worktreePath)
	targetDir := filepath.Join(worktreePath, ".agents", "task")
	if err := os.MkdirAll(targetDir, 0o755); err != nil {
		return "", err
	}
	targetFile := filepath.Join(targetDir, "handoff.md")
	if err := os.WriteFile(targetFile, []byte(content), 0o644); err != nil {
		return "", err
	}
	return targetFile, nil
}

// FinishWorktree executes commit, merge-to-base, or discard+cleanup (FR-GIT-06).
func FinishWorktree(repoPath, worktreePath, branchName, baseBranch, action, commitMessage string) (map[string]any, error) {
	worktreeMu.Lock()
	defer worktreeMu.Unlock()

	absRepo, err := filepath.Abs(repoPath)
	if err != nil {
		return nil, err
	}
	absWT, err := filepath.Abs(worktreePath)
	if err != nil {
		return nil, err
	}
	isMainDir := filepath.Clean(absRepo) == filepath.Clean(absWT)

	commitIfDirty := func() (string, error) {
		status, err := runGit(absWT, "status", "--porcelain")
		if err != nil {
			return "", err
		}
		if strings.TrimSpace(status) == "" {
			return "", nil
		}
		if _, err := runGit(absWT, "add", "-A"); err != nil {
			return "", err
		}
		msg := strings.TrimSpace(commitMessage)
		if msg == "" {
			msg = fmt.Sprintf("chore(cc-agent): task %s changes", branchName)
		}
		if _, err := runGit(absWT, "-c", "user.name=CC-AGENT", "-c", "user.email=cc-agent@local", "commit", "-m", msg); err != nil {
			return "", err
		}
		sha, _ := runGit(absWT, "rev-parse", "--short", "HEAD")
		return sha, nil
	}

	switch action {
	case "commit":
		sha, err := commitIfDirty()
		if err != nil {
			return nil, err
		}
		return map[string]any{"action": "commit", "commitSha": sha}, nil

	case "merge":
		sha, err := commitIfDirty()
		if err != nil {
			return nil, err
		}
		if !isMainDir {
			if baseBranch != "" {
				if _, err := runGit(absRepo, "checkout", baseBranch); err != nil {
					return nil, err
				}
			}
			if _, err := runGit(absRepo, "-c", "user.name=CC-AGENT", "-c", "user.email=cc-agent@local", "merge", "--no-ff", branchName, "-m", "Merge "+branchName); err != nil {
				return nil, err
			}
			_, _ = runGit(absRepo, "worktree", "remove", "--force", absWT)
			_, _ = runGit(absRepo, "branch", "-d", branchName)
		}
		headSha, _ := runGit(absRepo, "rev-parse", "--short", "HEAD")
		return map[string]any{"action": "merge", "commitSha": sha, "mergedHead": headSha}, nil

	case "discard":
		if isMainDir {
			_, _ = runGit(absWT, "checkout", "--", ".")
			_, _ = runGit(absWT, "clean", "-fd")
		} else {
			if _, err := runGit(absRepo, "worktree", "remove", "--force", absWT); err != nil {
				_ = os.RemoveAll(absWT)
				_, _ = runGit(absRepo, "worktree", "prune")
			}
			if branchName != "" && branchName != baseBranch {
				_, _ = runGit(absRepo, "branch", "-D", branchName)
			}
		}
		return map[string]any{"action": "discard", "cleaned": true}, nil

	default:
		return nil, fmt.Errorf("unsupported finish action: %s", action)
	}
}
