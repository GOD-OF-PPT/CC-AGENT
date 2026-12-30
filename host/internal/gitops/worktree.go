package gitops

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"cc-agent/host/internal/guard"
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
	BaselineSyncStatus   string `json:"baselineSyncStatus,omitempty"`
	BaselineLocalAhead   int    `json:"baselineLocalAhead,omitempty"`
	BaselineRemoteAhead  int    `json:"baselineRemoteAhead,omitempty"`
	BaselineHeadSha      string `json:"baselineHeadSha,omitempty"`
}

type CreateWorktreeOptions struct {
	RepoPath          string
	TaskID            string
	BaseBranch        string
	Mode              string
	ApproveSetupHash  string
	SkipSetupScript   bool
	SyncRemote        bool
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

func runGitWithTimeout(dir string, timeout time.Duration, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", args...)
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

// syncRemoteBaseline safely fetches origin/<baseBranch> and computes divergence
// without ever running git reset --hard or discarding uncommitted working-tree changes.
func syncRemoteBaseline(absRepo, baseBranch string) (startRef, status string, localAhead, remoteAhead int) {
	startRef = baseBranch
	if strings.TrimSpace(baseBranch) == "" {
		return startRef, "fetch_skipped", 0, 0
	}
	if _, err := runGit(absRepo, "remote", "get-url", "origin"); err != nil {
		return startRef, "fetch_skipped", 0, 0
	}
	if _, err := runGitWithTimeout(absRepo, 20*time.Second, "fetch", "--quiet", "origin", baseBranch); err != nil {
		return startRef, "fetch_skipped", 0, 0
	}
	remoteRef := "origin/" + baseBranch
	if _, err := runGit(absRepo, "rev-parse", "--verify", remoteRef); err != nil {
		return startRef, "fetch_skipped", 0, 0
	}
	// If local baseBranch ref does not exist yet, branch directly from origin/<baseBranch>.
	if _, err := runGit(absRepo, "rev-parse", "--verify", baseBranch); err != nil {
		return remoteRef, "branched_from_origin", 0, 0
	}
	counts, err := runGit(absRepo, "rev-list", "--left-right", "--count", baseBranch+"..."+remoteRef)
	if err != nil {
		return startRef, "fetch_skipped", 0, 0
	}
	fields := strings.Fields(counts)
	if len(fields) != 2 {
		return startRef, "fetch_skipped", 0, 0
	}
	localAhead, _ = strconv.Atoi(fields[0])
	remoteAhead, _ = strconv.Atoi(fields[1])

	if localAhead == 0 && remoteAhead == 0 {
		return baseBranch, "synced", 0, 0
	}
	if localAhead == 0 && remoteAhead > 0 {
		dirty, statusErr := runGit(absRepo, "status", "--porcelain")
		curBranch, branchErr := runGit(absRepo, "rev-parse", "--abbrev-ref", "HEAD")
		if statusErr == nil && strings.TrimSpace(dirty) == "" && branchErr == nil && strings.TrimSpace(curBranch) == baseBranch {
			if _, ffErr := runGit(absRepo, "merge", "--ff-only", remoteRef); ffErr == nil {
				return baseBranch, "fast_forwarded", 0, remoteAhead
			}
		}
		// Never mutate dirty working tree or unrelated checked-out branch; branch worktree directly from origin/<baseBranch>.
		return remoteRef, "branched_from_origin", 0, remoteAhead
	}
	if localAhead > 0 && remoteAhead == 0 {
		return baseBranch, "local_ahead", localAhead, 0
	}
	return baseBranch, "diverged", localAhead, remoteAhead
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

// EnsureGitExcludes guarantees every pattern in rules is listed in git's local
// info/exclude (idempotently, without touching tracked .gitignore).
func EnsureGitExcludes(repoOrWorktree string, rules []string) error {
	cleanRules := make([]string, 0, len(rules))
	seenNew := make(map[string]bool, len(rules))
	for _, r := range rules {
		t := strings.TrimSpace(r)
		if t == "" || seenNew[t] {
			continue
		}
		seenNew[t] = true
		cleanRules = append(cleanRules, t)
	}
	if len(cleanRules) == 0 {
		return nil
	}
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
	present := make(map[string]bool)
	for _, line := range strings.Split(string(existing), "\n") {
		if trimmed := strings.TrimSpace(line); trimmed != "" {
			present[trimmed] = true
		}
	}
	var missing []string
	for _, r := range cleanRules {
		if !present[r] {
			missing = append(missing, r)
		}
	}
	if len(missing) == 0 {
		return nil
	}
	var buf bytes.Buffer
	buf.Write(existing)
	if len(existing) > 0 && existing[len(existing)-1] != '\n' {
		buf.WriteByte('\n')
	}
	if !present[".agents/task/"] && len(missing) == 1 && missing[0] == ".agents/task/" {
		buf.WriteString("# CC-AGENT local task scratch/handoff (FR-GIT-02)\n")
	} else {
		buf.WriteString("# CC-AGENT local worktree excludes\n")
	}
	for _, r := range missing {
		buf.WriteString(r + "\n")
	}
	return os.WriteFile(excludePath, buf.Bytes(), 0o644)
}

// sharedDirExcludeRules converts relative directory paths (e.g. "node_modules",
// "apps/cloud/node_modules") into anchored git exclude patterns WITHOUT trailing
// slashes so git ignores both real directories AND symlinks (mode 120000).
func sharedDirExcludeRules(paths []string) []string {
	out := make([]string, 0, len(paths))
	for _, p := range paths {
		clean := strings.Trim(filepath.ToSlash(strings.TrimSpace(p)), "/")
		if clean == "" || clean == "." {
			continue
		}
		out = append(out, "/"+clean)
	}
	return out
}

// EnsureAgentsExclude guarantees `.agents/task/` is listed in git's local
// info/exclude so task handoff/attachment files never pollute git status (FR-GIT-02).
func EnsureAgentsExclude(repoOrWorktree string) error {
	return EnsureGitExcludes(repoOrWorktree, []string{".agents/task/"})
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

	startRef := baseBranch
	baselineSyncStatus := ""
	baselineLocalAhead := 0
	baselineRemoteAhead := 0
	if opts.SyncRemote {
		emit("syncing_baseline", "正在安全检查并对齐远端 Git 基线…", 15, "", false)
		startRef, baselineSyncStatus, baselineLocalAhead, baselineRemoteAhead = syncRemoteBaseline(absRepo, baseBranch)
	}

	// Create worktree + branch from startRef (baseBranch or origin/baseBranch for remote PR branches)
	if _, err := runGit(absRepo, "worktree", "add", "-b", branchName, wtPath, startRef); err != nil {
		// Try fetching remote PR branch if local ref is missing
		_, _ = runGit(absRepo, "fetch", "origin", baseBranch)
		if _, errRemote := runGit(absRepo, "worktree", "add", "-b", branchName, wtPath, "origin/"+baseBranch); errRemote != nil {
			if _, err2 := runGit(absRepo, "worktree", "add", wtPath, branchName); err2 != nil {
				return nil, err
			}
		}
	}

	headSha, _ := runGit(wtPath, "rev-parse", "--short", "HEAD")
	res := &WorktreeResult{
		WorktreePath:        wtPath,
		BranchName:          branchName,
		BaseBranch:          baseBranch,
		Mode:                "worktree",
		BaselineSyncStatus:  baselineSyncStatus,
		BaselineLocalAhead:  baselineLocalAhead,
		BaselineRemoteAhead: baselineRemoteAhead,
		BaselineHeadSha:     headSha,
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
			if len(linked) > 0 {
				linkedPaths := make([]string, 0, len(linked))
				for rel := range linked {
					linkedPaths = append(linkedPaths, rel)
				}
				_ = EnsureGitExcludes(wtPath, sharedDirExcludeRules(linkedPaths))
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

var reSafeHandoffTaskID = regexp.MustCompile(`[^a-zA-Z0-9._-]+`)

// WriteHandoffPortable writes a portable handoff document to the OS temporary directory
// (`$TMPDIR`/`/tmp`/`%TEMP%/cc-agent-handoffs/<taskId>-handoff.md`, matching mattpocock/skills@handoff)
// and also mirrors `.agents/task/handoff.md` inside worktreePath (git-excluded) when provided
// so workspace-sandboxed harnesses can always read it.
func WriteHandoffPortable(worktreePath, taskID, content string) (workspacePath string, tempPath string, err error) {
	safeID := strings.Trim(reSafeHandoffTaskID.ReplaceAllString(strings.TrimSpace(taskID), "_"), "._-")
	if safeID == "" {
		safeID = "session"
	}
	if len(safeID) > 80 {
		safeID = safeID[:80]
	}

	tempDir := filepath.Join(os.TempDir(), "cc-agent-handoffs")
	if mkErr := os.MkdirAll(tempDir, 0o700); mkErr == nil {
		cand := filepath.Join(tempDir, safeID+"-handoff.md")
		if wErr := os.WriteFile(cand, []byte(content), 0o600); wErr == nil {
			tempPath = cand
		}
	}

	if strings.TrimSpace(worktreePath) != "" {
		_ = EnsureAgentsExclude(worktreePath)
		targetDir := filepath.Join(worktreePath, ".agents", "task")
		if mkErr := os.MkdirAll(targetDir, 0o755); mkErr != nil {
			return "", tempPath, mkErr
		}
		targetFile := filepath.Join(targetDir, "handoff.md")
		if wErr := os.WriteFile(targetFile, []byte(content), 0o644); wErr != nil {
			return "", tempPath, wErr
		}
		workspacePath = targetFile
	} else if tempPath == "" {
		return "", "", errors.New("worktreePath is required when OS temp handoff write fails")
	}

	return workspacePath, tempPath, nil
}

// WriteHandoff writes `.agents/task/handoff.md` inside the task worktree (FR-QUO-04)
// and also mirrors the document into the OS temporary directory.
func WriteHandoff(worktreePath, content string) (string, error) {
	if strings.TrimSpace(worktreePath) == "" {
		return "", errors.New("worktreePath is required")
	}
	wsPath, _, err := WriteHandoffPortable(worktreePath, filepath.Base(worktreePath), content)
	return wsPath, err
}

type FinishWorktreeOptions struct {
	RepoPath      string
	WorktreePath  string
	BranchName    string
	BaseBranch    string
	Action        string
	CommitMessage string
	Push          bool
	DeployCommand string
}

const verifyGitGlobalFlagsRe = `(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|--(?:git-dir|work-tree|namespace|super-prefix|config-env)(?:=(?:"[^"]*"|'[^']*'|\S+)|\s+(?:"[^"]*"|'[^']*'|\S+))|--(?:bare|no-pager|paginate)|-[pP]))*`

var (
	reVerifyBlocked = regexp.MustCompile(`(?i)(\brm\s+(?:-\S+\s+)*(?:-[a-z]*[rf][a-z]*\b|--(?:recursive|force)\b)|\bgit` + verifyGitGlobalFlagsRe + `\s+(?:reset\s+--hard|clean\s+-[a-z]*f|push|checkout|merge|rebase)\b|\bsudo\b|\blaunchctl\b|\bsystemctl\b|\bsc\.exe\b|\breg\s+(add|delete)\b|\b(curl|wget)\b|\b(npm|pnpm|yarn)\s+(i|install|add)\b|\bpip3?\s+install\b)`)
)

var defaultSafeVerifyPrefixes = []string{
	"pnpm test",
	"pnpm run test",
	"pnpm typecheck",
	"pnpm run typecheck",
	"pnpm protocol:check",
	"pnpm run protocol:check",
	"pnpm check",
	"pnpm run check",
	"pnpm lint",
	"pnpm run lint",
	"pnpm build",
	"pnpm run build",
	"pnpm --filter ",
	"npm test",
	"npm run test",
	"npm run typecheck",
	"npm run check",
	"npm run lint",
	"npm run build",
	"npx tsc",
	"npx vitest",
	"yarn test",
	"yarn typecheck",
	"yarn check",
	"yarn lint",
	"yarn build",
	"go test",
	"go vet",
	"go build",
	"cargo test",
	"cargo check",
	"pytest",
	"python -m pytest",
	"python3 -m pytest",
	"git status",
	"git diff",
	"git log",
	"git show",
}

// Git for Windows can recurse through junctions during worktree removal.
// Only an absent directory entry proves that its target is no longer reachable.
func requireWorktreePathAbsent(path string) error {
	_, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("verify removal of %q: %w", path, err)
	}
	return fmt.Errorf("path still exists after removal: %q", path)
}

// A missing root is safe for idempotent cleanup, but never a valid cwd.
func inspectWorktreeRoot(path string) (fs.FileInfo, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("lstat worktree root %q: %w", path, err)
	}
	if info.Mode()&(fs.ModeSymlink|fs.ModeIrregular) != 0 {
		return nil, fmt.Errorf("refusing worktree root reparse point: %q", path)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("worktree root is not a directory: %q", path)
	}
	return info, nil
}

func requireWorktreeDirectory(path string) error {
	info, err := inspectWorktreeRoot(path)
	if err == nil && info == nil {
		return fmt.Errorf("worktree directory does not exist: %s", path)
	}
	return err
}

func detachWorktreeReparsePoints(root string) error {
	_, err := detachWorktreeReparsePointsChecked(root)
	return err
}

// detachWorktreeReparsePointsChecked reports whether the root existed before detachment.
// Callers use that observation to detect a directory that was recreated during cleanup.
func detachWorktreeReparsePointsChecked(root string) (bool, error) {
	cleanRoot := filepath.Clean(root)
	if cleanRoot == "." {
		return false, errors.New("invalid worktree root for reparse point detachment")
	}
	info, err := inspectWorktreeRoot(cleanRoot)
	if err != nil {
		return false, err
	}
	if info == nil {
		return false, nil
	}
	if err := detachWorktreeEntry(cleanRoot, info); err != nil {
		return true, err
	}
	return true, nil
}

func inspectCleanupWorktreeRoot(wt string, existedBeforeDetach bool) (fs.FileInfo, error) {
	root, err := inspectWorktreeRoot(wt)
	if err != nil {
		return nil, err
	}
	if !existedBeforeDetach && root != nil {
		return nil, fmt.Errorf("worktree cleanup blocked: directory reappeared during cleanup: %s", wt)
	}
	return root, nil
}

func detachWorktreeEntry(path string, info fs.FileInfo) error {
	if info.Mode()&(fs.ModeSymlink|fs.ModeIrregular) != 0 {
		if err := os.Remove(path); err != nil {
			return fmt.Errorf("detach reparse point %q: %w", path, err)
		}
		return requireWorktreePathAbsent(path)
	}
	if !info.IsDir() {
		return nil
	}
	entries, err := os.ReadDir(path)
	if err != nil {
		return fmt.Errorf("read worktree directory %q: %w", path, err)
	}
	for _, entry := range entries {
		child := filepath.Join(path, entry.Name())
		childInfo, err := os.Lstat(child)
		if err != nil {
			return fmt.Errorf("lstat %q: %w", child, err)
		}
		if err := detachWorktreeEntry(child, childInfo); err != nil {
			return err
		}
	}
	return nil
}

func cleanupIsolatedWorktreeFailClosed(repo, wt string, opts FinishWorktreeOptions, deleteFlag string) error {
	existedBeforeDetach, err := detachWorktreeReparsePointsChecked(wt)
	if err != nil {
		return fmt.Errorf("worktree cleanup blocked: %w", err)
	}
	// A retry can find a missing directory with a still-registered Git worktree.
	// Only remove that registration, never prune unrelated worktrees.
	root, err := inspectCleanupWorktreeRoot(wt, existedBeforeDetach)
	if err != nil {
		return err
	}
	registered := root != nil
	if !registered {
		list, err := runGit(repo, "worktree", "list", "--porcelain", "-z")
		if err != nil {
			return err
		}
		for _, field := range strings.Split(list, "\x00") {
			if name, ok := strings.CutPrefix(field, "worktree "); ok && filepath.Clean(name) == wt {
				registered = true
				break
			}
		}
	}
	if registered {
		if _, err := runGit(repo, "worktree", "remove", "--force", wt); err != nil {
			return fmt.Errorf("worktree cleanup failed: %w", err)
		}
	}
	if err := requireWorktreePathAbsent(wt); err != nil {
		return fmt.Errorf("worktree cleanup failed: %w", err)
	}
	if opts.BranchName != "" && opts.BranchName != opts.BaseBranch {
		branch, err := runGit(repo, "branch", "--list", "--", opts.BranchName)
		if err != nil {
			return err
		}
		if branch != "" {
			if _, err := runGit(repo, "branch", deleteFlag, "--", opts.BranchName); err != nil {
				return fmt.Errorf("worktree branch cleanup failed: %w", err)
			}
		}
	}
	return nil
}

// FinishWorktree executes commit, merge-to-base, or discard+cleanup (FR-GIT-06).
func FinishWorktree(repoPath, worktreePath, branchName, baseBranch, action, commitMessage string) (map[string]any, error) {
	return FinishWorktreeWithOptions(FinishWorktreeOptions{
		RepoPath:      repoPath,
		WorktreePath:  worktreePath,
		BranchName:    branchName,
		BaseBranch:    baseBranch,
		Action:        action,
		CommitMessage: commitMessage,
	})
}

// FinishWorktreeWithOptions executes commit, merge-to-base, optional git push to origin,
// optional deploy script execution, or discard+cleanup.
func FinishWorktreeWithOptions(opts FinishWorktreeOptions) (map[string]any, error) {
	worktreeMu.Lock()
	defer worktreeMu.Unlock()

	absRepo, err := filepath.Abs(opts.RepoPath)
	if err != nil {
		return nil, err
	}
	absWT, err := filepath.Abs(opts.WorktreePath)
	if err != nil {
		return nil, err
	}
	isMainDir := filepath.Clean(absRepo) == filepath.Clean(absWT)

	baseAction := strings.TrimSpace(opts.Action)
	doPush := opts.Push
	doDeploy := strings.TrimSpace(opts.DeployCommand) != ""

	// Older hosts reject these actions instead of running their unguarded cleanup.
	if action, guarded := strings.CutPrefix(baseAction, "guarded_"); guarded {
		if action == "check_root" {
			root, err := inspectWorktreeRoot(absWT)
			if err != nil {
				return nil, err
			}
			return map[string]any{"rootExists": root != nil}, nil
		}
		if action == "discard_missing" {
			if err := requireWorktreePathAbsent(absWT); err != nil {
				return nil, fmt.Errorf("worktree absence unconfirmed: %w", err)
			}
			action = "discard"
		}
		switch action {
		case "discard", "merge", "merge_and_push", "merge_push_deploy":
			opts.Action = action
			baseAction = action
		default:
			return nil, fmt.Errorf("unsupported finish action: %s", opts.Action)
		}
	}

	switch baseAction {
	case "commit_and_push":
		baseAction = "commit"
		doPush = true
	case "merge_and_push":
		baseAction = "merge"
		doPush = true
	case "merge_push_deploy":
		baseAction = "merge"
		doPush = true
		doDeploy = true
	}

	commitLabel := strings.TrimSpace(opts.BranchName)
	if commitLabel == "" {
		commitLabel = strings.TrimSpace(opts.BaseBranch)
	}
	if commitLabel == "" {
		commitLabel = "main"
	}

	commitIfDirty := func() (string, error) {
		if !isMainDir {
			if cfg, cerr := LoadWorktreeConfig(absRepo); cerr == nil && cfg != nil && len(cfg.SharedDirectories) > 0 {
				excludeDirs := append([]string{}, cfg.SharedDirectories...)
				for _, sd := range cfg.SharedDirectories {
					if strings.Trim(filepath.ToSlash(strings.TrimSpace(sd)), "/") == "node_modules" {
						for _, pkgRel := range discoverPnpmWorkspacePackages(absRepo) {
							excludeDirs = append(excludeDirs, pkgRel+"/node_modules")
						}
					}
				}
				_ = EnsureGitExcludes(absWT, sharedDirExcludeRules(excludeDirs))
			}
		}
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
		msg := strings.TrimSpace(opts.CommitMessage)
		if msg == "" {
			msg = fmt.Sprintf("chore(cc-agent): task %s changes", commitLabel)
		}
		if _, err := runGit(absWT, "-c", "user.name=CC-AGENT", "-c", "user.email=cc-agent@local", "commit", "-m", msg); err != nil {
			return "", err
		}
		sha, _ := runGit(absWT, "rev-parse", "--short", "HEAD")
		return sha, nil
	}

	runPushStep := func(pushDir, preferredBranch string, out map[string]any) error {
		targetBranch := strings.TrimSpace(preferredBranch)
		if targetBranch == "" {
			if detected, derr := DetectDefaultBranch(pushDir); derr == nil {
				targetBranch = detected
			}
		}
		if targetBranch == "" {
			targetBranch = "main"
		}
		if _, rerr := runGit(pushDir, "remote", "get-url", "origin"); rerr != nil {
			out["pushed"] = false
			out["pushSkippedReason"] = "no_origin_remote"
			return nil
		}
		if _, perr := runGit(pushDir, "push", "origin", targetBranch); perr != nil {
			return fmt.Errorf("git push origin %s failed: %w", targetBranch, perr)
		}
		out["pushed"] = true
		out["pushedBranch"] = targetBranch
		return nil
	}

	runDeployStep := func(out map[string]any) error {
		var deployCmds []string
		if explicit := strings.TrimSpace(opts.DeployCommand); explicit != "" {
			deployCmds = []string{explicit}
		} else if cfg, cerr := LoadWorktreeConfig(absRepo); cerr == nil && cfg != nil && len(cfg.DeployCommands) > 0 {
			deployCmds = cfg.DeployCommands
		}
		if len(deployCmds) == 0 {
			out["deployed"] = false
			out["deploySkippedReason"] = "no_deploy_command_configured"
			return nil
		}
		var combinedOut strings.Builder
		for _, rawCmd := range deployCmds {
			cmdStr := strings.TrimSpace(rawCmd)
			if cmdStr == "" {
				continue
			}
			if dec := guard.CheckCommand(cmdStr); !dec.Allowed {
				return fmt.Errorf("deploy command blocked by host power guard (%s): %s", dec.Rule, dec.Reason)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
			var cmd *exec.Cmd
			if runtime.GOOS == "windows" {
				cmd = exec.CommandContext(ctx, "cmd", "/c", cmdStr)
			} else {
				cmd = exec.CommandContext(ctx, "sh", "-c", cmdStr)
			}
			cmd.Dir = absRepo
			var buf bytes.Buffer
			cmd.Stdout = &buf
			cmd.Stderr = &buf
			runErr := cmd.Run()
			cancel()
			if combinedOut.Len() > 0 {
				combinedOut.WriteByte('\n')
			}
			combinedOut.WriteString(strings.TrimSpace(buf.String()))
			if runErr != nil {
				tail := combinedOut.String()
				if len(tail) > 1200 {
					tail = tail[len(tail)-1200:]
				}
				return fmt.Errorf("deploy command failed (%s): %w (%s)", cmdStr, runErr, tail)
			}
		}
		tail := combinedOut.String()
		if len(tail) > 2000 {
			tail = tail[len(tail)-2000:]
		}
		out["deployed"] = true
		out["deployOutput"] = tail
		return nil
	}

	switch baseAction {
	case "commit":
		sha, err := commitIfDirty()
		if err != nil {
			return nil, err
		}
		out := map[string]any{"action": opts.Action, "commitSha": sha}
		if doPush {
			if err := runPushStep(absWT, opts.BranchName, out); err != nil {
				return nil, err
			}
		}
		if doDeploy {
			if err := runDeployStep(out); err != nil {
				return nil, err
			}
		}
		return out, nil

	case "merge":
		if !isMainDir {
			if err := requireWorktreeDirectory(absWT); err != nil {
				return nil, err
			}
		}
		sha, err := commitIfDirty()
		if err != nil {
			return nil, err
		}
		if !isMainDir {
			if opts.BaseBranch != "" {
				if _, err := runGit(absRepo, "checkout", opts.BaseBranch); err != nil {
					return nil, err
				}
			}
			if _, err := runGit(absRepo, "-c", "user.name=CC-AGENT", "-c", "user.email=cc-agent@local", "merge", "--no-ff", opts.BranchName, "-m", "Merge "+opts.BranchName); err != nil {
				_, _ = runGit(absRepo, "merge", "--abort")
				return nil, err
			}
			if err := cleanupIsolatedWorktreeFailClosed(absRepo, absWT, opts, "-d"); err != nil {
				return nil, err
			}
		}
		headSha, _ := runGit(absRepo, "rev-parse", "--short", "HEAD")
		out := map[string]any{"action": opts.Action, "commitSha": sha, "mergedHead": headSha}
		if !isMainDir {
			out["cleaned"] = true
		}
		if doPush {
			if err := runPushStep(absRepo, opts.BaseBranch, out); err != nil {
				return nil, err
			}
		}
		if doDeploy {
			if err := runDeployStep(out); err != nil {
				return nil, err
			}
		}
		return out, nil

	case "discard":
		if isMainDir {
			status, statusErr := runGit(absWT, "status", "--porcelain")
			if statusErr != nil {
				return nil, fmt.Errorf("refusing discard of main_dir: inspect working tree: %w", statusErr)
			}
			if strings.TrimSpace(status) != "" {
				return nil, errors.New("refusing discard of dirty main_dir to preserve uncommitted changes")
			}
			_, _ = runGit(absWT, "checkout", "--", ".")
			_, _ = runGit(absWT, "clean", "-fd")
		} else if err := cleanupIsolatedWorktreeFailClosed(absRepo, absWT, opts, "-D"); err != nil {
			return nil, err
		}
		return map[string]any{"action": "discard", "cleaned": true}, nil

	default:
		return nil, fmt.Errorf("unsupported finish action: %s", opts.Action)
	}
}

func matchesVerifyPrefix(segment string, allowlist []string) bool {
	low := strings.ToLower(strings.TrimSpace(segment))
	if low == "" {
		return false
	}
	if strings.HasPrefix(low, "git diff ") || strings.HasPrefix(low, "git diff\t") ||
		strings.HasPrefix(low, "git log ") || strings.HasPrefix(low, "git log\t") ||
		strings.HasPrefix(low, "git show ") || strings.HasPrefix(low, "git show\t") {
		for _, f := range strings.Fields(low) {
			if f == "--output" || strings.HasPrefix(f, "--output=") {
				return false
			}
		}
	}
	for _, entry := range allowlist {
		e := strings.ToLower(strings.TrimSpace(entry))
		if e == "" {
			continue
		}
		if low == e || strings.HasPrefix(low, e+" ") {
			return true
		}
	}
	for _, pref := range defaultSafeVerifyPrefixes {
		p := strings.ToLower(strings.TrimSpace(pref))
		if strings.HasSuffix(pref, " ") {
			if strings.HasPrefix(low, p+" ") {
				return true
			}
		} else if low == p || strings.HasPrefix(low, p+" ") {
			return true
		}
	}
	return false
}

// VerifyWorktreeCommand runs a strictly allowlisted, non-destructive verification command
// (tests, typecheck, lint, build, git diff/status) inside a target task worktree so an
// independent reviewer session can run real acceptance checks across worktrees safely.
func VerifyWorktreeCommand(worktreePath, command string, safeCommands []string, timeoutSeconds int) (map[string]any, error) {
	trimmed := strings.TrimSpace(command)
	if trimmed == "" {
		return nil, errors.New("verification command is required")
	}
	absWT, err := filepath.Abs(worktreePath)
	if err != nil {
		return nil, err
	}
	if err := requireWorktreeDirectory(absWT); err != nil {
		return nil, err
	}
	if dec := guard.CheckCommand(trimmed); !dec.Allowed {
		return nil, fmt.Errorf("command blocked by power guard: %s", dec.Reason)
	}
	if strings.Contains(trimmed, "`") || strings.Contains(trimmed, "$(") || strings.ContainsAny(trimmed, "><\n\r") {
		return nil, errors.New("verification command cannot contain subshells, redirections, or multi-line scripts")
	}
	if reVerifyBlocked.MatchString(trimmed) {
		return nil, errors.New("verification command contains blocked mutating or privileged operations")
	}

	// Split chained commands on && / ; and verify every segment matches allowlist
	normalized := strings.ReplaceAll(trimmed, "&&", ";")
	if strings.Contains(normalized, "||") || strings.Contains(normalized, "|") {
		return nil, errors.New("verification command cannot contain pipes or || fallbacks")
	}
	if strings.Contains(normalized, "&") {
		return nil, errors.New("verification command cannot contain background & operators")
	}
	segments := strings.Split(normalized, ";")
	validSegs := 0
	for _, seg := range segments {
		s := strings.TrimSpace(seg)
		if s == "" {
			continue
		}
		if !matchesVerifyPrefix(s, safeCommands) {
			return nil, fmt.Errorf("command %q is not in project safeCommands or standard test/lint/build verification allowlist", s)
		}
		validSegs++
	}
	if validSegs == 0 {
		return nil, errors.New("verification command is empty")
	}

	timeout := timeoutSeconds
	if timeout <= 0 {
		timeout = 120
	}
	if timeout < 5 {
		timeout = 5
	}
	if timeout > 300 {
		timeout = 300
	}

	start := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeout)*time.Second)
	defer cancel()

	var execCmd *exec.Cmd
	if runtime.GOOS == "windows" {
		execCmd = exec.CommandContext(ctx, "cmd", "/c", trimmed)
	} else {
		execCmd = exec.CommandContext(ctx, "sh", "-c", trimmed)
	}
	execCmd.Dir = absWT
	var outBuf bytes.Buffer
	execCmd.Stdout = &outBuf
	execCmd.Stderr = &outBuf
	runErr := execCmd.Run()
	durationMs := time.Since(start).Milliseconds()

	exitCode := 0
	timedOut := errors.Is(ctx.Err(), context.DeadlineExceeded)
	if runErr != nil {
		var exitErr *exec.ExitError
		if errors.As(runErr, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			exitCode = 1
		}
	}
	output := strings.TrimSpace(outBuf.String())
	if len(output) > 12000 {
		output = "…(truncated head)\n" + output[len(output)-12000:]
	}

	return map[string]any{
		"ok":         runErr == nil && !timedOut,
		"exitCode":   exitCode,
		"timedOut":   timedOut,
		"durationMs": durationMs,
		"output":     output,
	}, nil
}
