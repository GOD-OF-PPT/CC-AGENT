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
	"reflect"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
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

func nonInteractiveGitEnv() []string {
	return append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GCM_INTERACTIVE=never")
}

func runGit(dir string, args ...string) (string, error) {
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = nonInteractiveGitEnv()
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
	cmd.Env = nonInteractiveGitEnv()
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
	Mode          string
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
	"go -C host test",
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

// canonicalizeAncestorDir resolves symlinks on the nearest existing ancestor
// directory without dereferencing the leaf path itself, so macOS /var -> /private/var
// and /tmp -> /private/tmp match `git worktree list --porcelain` while preventing
// a symlinked worktree leaf from spoofing a registered worktree path.
func canonicalizeAncestorDir(clean string) string {
	dir := filepath.Dir(clean)
	if dir == clean {
		return clean
	}
	tail := []string{filepath.Base(clean)}
	cur := dir
	for {
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			parts := make([]string, 0, len(tail)+1)
			parts = append(parts, resolved)
			for i := len(tail) - 1; i >= 0; i-- {
				parts = append(parts, tail[i])
			}
			return filepath.Clean(filepath.Join(parts...))
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return clean
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
}

func normalizedPathKey(path string) string {
	clean := canonicalizeAncestorDir(filepath.Clean(path))
	if runtime.GOOS == "windows" {
		return strings.ToLower(clean)
	}
	return clean
}

func sameNormalizedPath(a, b string) bool {
	return normalizedPathKey(a) == normalizedPathKey(b)
}

func isPathWithin(parent, child string) bool {
	rel, err := filepath.Rel(normalizedPathKey(parent), normalizedPathKey(child))
	if err != nil {
		return false
	}
	return rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// Only paths explicitly registered in this repository's `git worktree list`
// may be removed by cleanup. A project subdirectory is never a worktree.
func registeredWorktreePaths(repo string) (map[string]string, error) {
	list, err := runGit(repo, "worktree", "list", "--porcelain", "-z")
	if err != nil {
		return nil, err
	}
	registered := make(map[string]string)
	for _, field := range strings.Split(list, "\x00") {
		if name, ok := strings.CutPrefix(field, "worktree "); ok {
			name = strings.TrimSpace(name)
			if name == "" {
				continue
			}
			if !filepath.IsAbs(name) {
				name = filepath.Join(repo, name)
			}
			registered[normalizedPathKey(name)] = name
		}
	}
	return registered, nil
}

func cleanupIsolatedWorktreeFailClosed(repo, wt string, opts FinishWorktreeOptions, deleteFlag string) error {
	root, err := inspectWorktreeRoot(wt)
	if err != nil {
		return err
	}
	registeredPaths, err := registeredWorktreePaths(repo)
	if err != nil {
		return err
	}
	registeredPath, registered := registeredPaths[normalizedPathKey(wt)]
	// Never traverse a directory that Git does not own as a registered worktree;
	// this prevents recursive junction detachment inside the main repository.
	if root != nil && !registered {
		return fmt.Errorf("refusing worktree cleanup: %q is not a registered git worktree of %q", wt, repo)
	}
	existedBeforeDetach := false
	if registered && root != nil {
		existedBeforeDetach, err = detachWorktreeReparsePointsChecked(wt)
		if err != nil {
			return fmt.Errorf("worktree cleanup blocked: %w", err)
		}
	}
	// Detect a missing worktree directory that reappeared during cleanup so we never
	// remove a freshly recreated directory.
	if _, err := inspectCleanupWorktreeRoot(wt, existedBeforeDetach); err != nil {
		return err
	}
	// A retry can find a missing directory with a still-registered Git worktree.
	// Only remove that registration, never prune unrelated worktrees.
	if registered {
		removeTarget := wt
		if registeredPath != "" {
			removeTarget = registeredPath
		}
		if _, err := runGit(repo, "worktree", "remove", "--force", removeTarget); err != nil {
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
	sameRoot := sameNormalizedPath(absRepo, absWT)
	isMainDir := strings.EqualFold(strings.TrimSpace(opts.Mode), "main_dir") || sameRoot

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

	if !sameRoot {
		rootInfo, rootErr := inspectWorktreeRoot(absWT)
		if rootErr != nil {
			return nil, rootErr
		}
		registeredPaths, regErr := registeredWorktreePaths(absRepo)
		_, isRegisteredWorktree := registeredPaths[normalizedPathKey(absWT)]
		isRegisteredWorktree = regErr == nil && isRegisteredWorktree
		insideRepo := isPathWithin(absRepo, absWT)
		insideRegisteredWorktree := false
		if !insideRepo && regErr == nil {
			for root := range registeredPaths {
				if isPathWithin(root, absWT) {
					insideRegisteredWorktree = true
					break
				}
			}
		}
		if !isMainDir && !isRegisteredWorktree && insideRepo {
			// A customCwd task may point at a plain project subdirectory. That is
			// main_dir-like and must never enter the recursive worktree cleanup path.
			isMainDir = true
		}
		if isMainDir {
			if !insideRepo && !insideRegisteredWorktree && !isRegisteredWorktree {
				return nil, fmt.Errorf("refusing worktree operation: %q is outside repository %q", absWT, absRepo)
			}
		} else if !isRegisteredWorktree {
			if rootInfo == nil {
				if baseAction == "discard" {
					// Idempotent retry of an already-removed worktree / stale registration.
				} else {
					return nil, fmt.Errorf("worktree directory does not exist: %s", absWT)
				}
			} else {
				return nil, fmt.Errorf("refusing worktree operation: %q is not a registered git worktree of %q", absWT, absRepo)
			}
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

func isExecNamed(token, name string) bool {
	base := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(token), "\\", "/"))
	if idx := strings.LastIndex(base, "/"); idx >= 0 {
		base = base[idx+1:]
	}
	base = strings.TrimSuffix(base, ".exe")
	base = strings.TrimSuffix(base, ".cmd")
	return base == name
}

func isGitVerifyExecutable(token string) bool {
	return isExecNamed(token, "git")
}

func isPnpmVerifyExecutable(token string) bool {
	return isExecNamed(token, "pnpm")
}

var allowedGitVerifySubcommands = map[string]bool{
	"status":       true,
	"diff":         true,
	"log":          true,
	"show":         true,
	"rev-parse":    true,
	"ls-files":     true,
	"ls-tree":      true,
	"cat-file":     true,
	"merge-base":   true,
	"describe":     true,
	"blame":        true,
	"grep":         true,
	"shortlog":     true,
	"name-rev":     true,
	"for-each-ref": true,
}

// parseGitVerifyInvocation skips Git global flags so a quoted/escaped global
// option cannot hide a mutating subcommand or a write option from validation.
func parseGitVerifyInvocation(tokens []string) (subcommand string, args []string, ok bool) {
	if len(tokens) == 0 || !isGitVerifyExecutable(tokens[0]) {
		return "", nil, false
	}
	i := 1
	for i < len(tokens) {
		tok := strings.ToLower(tokens[i])
		if tok == "--" {
			i++
			break
		}
		switch tok {
		case "-c", "-C", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--exec-path", "--html-path":
			i += 2
			continue
		}
		if strings.HasPrefix(tok, "--git-dir=") || strings.HasPrefix(tok, "--work-tree=") ||
			strings.HasPrefix(tok, "--namespace=") || strings.HasPrefix(tok, "--super-prefix=") ||
			strings.HasPrefix(tok, "--config-env=") || strings.HasPrefix(tok, "--exec-path=") ||
			(strings.HasPrefix(tok, "-c") && len(tok) > 2) ||
			(strings.HasPrefix(tok, "-C") && len(tok) > 2) {
			i++
			continue
		}
		if strings.HasPrefix(tok, "-") {
			i++
			continue
		}
		break
	}
	if i >= len(tokens) {
		return "", nil, false
	}
	return strings.ToLower(tokens[i]), tokens[i+1:], true
}

func isGitWriteOption(arg string) bool {
	low := strings.ToLower(strings.TrimSpace(arg))
	if low == "" {
		return false
	}
	if low == "--output" || strings.HasPrefix(low, "--output=") || low == "--ext-diff" || strings.HasPrefix(low, "--ext-diff=") {
		return true
	}
	name := low
	if idx := strings.IndexByte(name, '='); idx >= 0 {
		name = name[:idx]
	}
	if name == "--o" || name == "--ou" || name == "--out" || name == "--outp" || name == "--outpu" || name == "--output" {
		return true
	}
	return strings.HasPrefix(name, "--output-")
}

func isSafePnpmScript(name string) bool {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "test", "typecheck", "protocol:check", "check", "lint", "build":
		return true
	default:
		return false
	}
}

func isSafePnpmExecCommand(execArgs []string) bool {
	if len(execArgs) == 0 {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(execArgs[0])) {
	case "vitest":
		for _, a := range execArgs[1:] {
			low := strings.ToLower(strings.TrimSpace(a))
			if low == "-u" || low == "--update" || strings.HasPrefix(low, "--update=") {
				return false
			}
		}
		return true
	case "tsc":
		for _, a := range execArgs[1:] {
			if strings.EqualFold(strings.TrimSpace(a), "--noemit") {
				return true
			}
		}
		return false
	default:
		return false
	}
}

// validatePnpmFilteredCommand constrains what may run after `pnpm --filter/-F`.
// Previously the bare `pnpm --filter ` prefix permitted `exec`, `dlx`, `add`, etc.
func validatePnpmFilteredCommand(tokens []string) (filtered bool, err error) {
	if len(tokens) == 0 || !isPnpmVerifyExecutable(tokens[0]) {
		return false, nil
	}
	i := 1
	hasFilter := false
	for i < len(tokens) {
		tok := strings.ToLower(tokens[i])
		if tok == "--" {
			i++
			continue
		}
		if tok == "--filter" || tok == "-f" {
			hasFilter = true
			i += 2
			continue
		}
		if strings.HasPrefix(tok, "--filter=") || (strings.HasPrefix(tok, "-f") && len(tok) > 2 && !strings.HasPrefix(tok, "--")) {
			hasFilter = true
			i++
			continue
		}
		switch tok {
		case "--dir", "-c", "--workspace-concurrency", "--reporter", "--loglevel", "--store-dir", "--virtual-store-dir", "--registry":
			i += 2
			continue
		}
		if strings.HasPrefix(tok, "-") {
			i++
			continue
		}
		cmdTokens := tokens[i:]
		if !hasFilter {
			return false, nil
		}
		if len(cmdTokens) == 0 {
			break
		}
		sub := strings.ToLower(cmdTokens[0])
		if isSafePnpmScript(sub) {
			return true, nil
		}
		if sub == "run" || sub == "run-script" {
			if len(cmdTokens) < 2 || !isSafePnpmScript(cmdTokens[1]) {
				return true, errors.New("pnpm --filter run must target an allowlisted verification script")
			}
			return true, nil
		}
		if sub == "exec" {
			if len(cmdTokens) < 2 || !isSafePnpmExecCommand(cmdTokens[1:]) {
				return true, errors.New("pnpm --filter exec must target an allowlisted read-only verifier (vitest or tsc --noEmit)")
			}
			return true, nil
		}
		return true, fmt.Errorf("pnpm --filter subcommand %q is not allowed for verification", cmdTokens[0])
	}
	if hasFilter {
		return true, errors.New("pnpm --filter requires an allowlisted verification script (test/typecheck/lint/build/check/protocol:check)")
	}
	return false, nil
}

func matchesTokenPrefix(tokensLower []string, entry string) bool {
	fields := strings.Fields(strings.ToLower(strings.TrimSpace(entry)))
	if len(fields) == 0 || len(tokensLower) < len(fields) {
		return false
	}
	for i := range fields {
		if tokensLower[i] != fields[i] {
			return false
		}
	}
	return true
}

func matchesVerifyTokens(tokens []string, allowlist []string) bool {
	if len(tokens) == 0 {
		return false
	}
	low := make([]string, len(tokens))
	for i, tok := range tokens {
		low[i] = strings.ToLower(tok)
	}
	for _, entry := range allowlist {
		if matchesTokenPrefix(low, entry) {
			return true
		}
	}
	for _, entry := range defaultSafeVerifyPrefixes {
		if matchesTokenPrefix(low, entry) {
			return true
		}
	}
	return false
}

// splitVerifyCommandSegments performs shell-level tokenization (quotes and
// backslash/Windows-caret escapes) before allowlist checks, so quoted or escaped
// arguments are validated using the argv the child shell actually receives.
func splitVerifyCommandSegments(input string) ([][]string, error) {
	var segments [][]string
	var currentTokens []string
	var token strings.Builder
	inToken := false
	var quote byte
	escaped := false

	flushToken := func() {
		if inToken {
			currentTokens = append(currentTokens, token.String())
			token.Reset()
			inToken = false
		}
	}
	flushSegment := func() {
		flushToken()
		if len(currentTokens) > 0 {
			segments = append(segments, currentTokens)
			currentTokens = nil
		}
	}

	for i := 0; i < len(input); i++ {
		ch := input[i]
		if quote == '\'' {
			if ch == '\'' {
				quote = 0
			} else {
				token.WriteByte(ch)
			}
			inToken = true
			continue
		}
		if escaped {
			if ch == '\n' || ch == '\r' {
				return nil, errors.New("verification command cannot contain multi-line scripts")
			}
			token.WriteByte(ch)
			inToken = true
			escaped = false
			continue
		}
		if quote == '"' {
			switch ch {
			case '\\', '^':
				escaped = true
			case '"':
				quote = 0
			case '`', '$':
				return nil, errors.New("verification command cannot contain shell variable expansion or subshells")
			default:
				token.WriteByte(ch)
			}
			inToken = true
			continue
		}
		switch ch {
		case '\'':
			quote = '\''
			inToken = true
		case '"':
			quote = '"'
			inToken = true
		case '\\', '^':
			escaped = true
			inToken = true
		case ' ', '\t':
			flushToken()
		case ';':
			flushSegment()
		case '&':
			if i+1 < len(input) && input[i+1] == '&' {
				i++
				flushSegment()
			} else {
				return nil, errors.New("verification command cannot contain background & operators")
			}
		case '|':
			return nil, errors.New("verification command cannot contain pipes or || fallbacks")
		case '>', '<':
			return nil, errors.New("verification command cannot contain redirections")
		case '`':
			return nil, errors.New("verification command cannot contain subshells")
		case '$':
			return nil, errors.New("verification command cannot contain shell variable expansion or subshells")
		case '\n', '\r':
			return nil, errors.New("verification command cannot contain multi-line scripts")
		default:
			token.WriteByte(ch)
			inToken = true
		}
	}
	if quote != 0 {
		return nil, errors.New("verification command has an unclosed quote")
	}
	if escaped {
		return nil, errors.New("verification command has a dangling escape")
	}
	flushSegment()
	return segments, nil
}

func validateVerifySegment(tokens []string, safeCommands []string) error {
	if len(tokens) == 0 {
		return nil
	}
	normalized := strings.ToLower(strings.Join(tokens, " "))
	if dec := guard.CheckArgv(tokens); !dec.Allowed {
		return fmt.Errorf("command blocked by power guard: %s", dec.Reason)
	}
	if reVerifyBlocked.MatchString(normalized) {
		return fmt.Errorf("verification command %q contains blocked mutating or privileged operations", normalized)
	}
	if isGitVerifyExecutable(tokens[0]) {
		if sub, args, ok := parseGitVerifyInvocation(tokens); ok {
			if !allowedGitVerifySubcommands[sub] {
				return fmt.Errorf("git subcommand %q is not allowed for verification", sub)
			}
			for _, arg := range args {
				if isGitWriteOption(arg) {
					return fmt.Errorf("git %s option %q can write files or execute external diff tools and is blocked", sub, arg)
				}
			}
		}
	}
	filtered, err := validatePnpmFilteredCommand(tokens)
	if filtered {
		return err
	}
	if !matchesVerifyTokens(tokens, safeCommands) {
		return fmt.Errorf("command %q is not in project safeCommands or standard test/lint/build verification allowlist", strings.Join(tokens, " "))
	}
	return nil
}

func matchesVerifyPrefix(segment string, allowlist []string) bool {
	segments, err := splitVerifyCommandSegments(strings.TrimSpace(segment))
	if err != nil {
		return false
	}
	validSegs := 0
	for _, tokens := range segments {
		if len(tokens) == 0 {
			continue
		}
		if err := validateVerifySegment(tokens, allowlist); err != nil {
			return false
		}
		validSegs++
	}
	return validSegs > 0
}

type verifyTailBuffer struct {
	mu        sync.Mutex
	max       int
	buf       []byte
	truncated bool
}

func (b *verifyTailBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.max <= 0 {
		b.max = 12000
	}
	if len(p) >= b.max {
		b.truncated = true
		b.buf = append(b.buf[:0], p[len(p)-b.max:]...)
		return len(p), nil
	}
	if len(b.buf)+len(p) > b.max {
		drop := len(b.buf) + len(p) - b.max
		if drop >= len(b.buf) {
			copy(b.buf, b.buf[:0])
		} else {
			copy(b.buf, b.buf[drop:])
			b.buf = b.buf[:len(b.buf)-drop]
		}
		b.truncated = true
	}
	b.buf = append(b.buf, p...)
	return len(p), nil
}

func (b *verifyTailBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return string(bytes.TrimSpace(b.buf))
}

func (b *verifyTailBuffer) Truncated() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.truncated
}

func configureVerifyProcessTree(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	attr := reflect.ValueOf(cmd.SysProcAttr)
	if attr.Kind() != reflect.Pointer || attr.IsNil() {
		return
	}
	elem := attr.Elem()
	if runtime.GOOS == "windows" {
		if field := elem.FieldByName("CreationFlags"); field.IsValid() && field.CanSet() && field.Kind() == reflect.Uint32 {
			field.SetUint(field.Uint() | 0x00000200) // CREATE_NEW_PROCESS_GROUP
		}
		return
	}
	if field := elem.FieldByName("Setpgid"); field.IsValid() && field.CanSet() && field.Kind() == reflect.Bool {
		field.SetBool(true)
	}
}

func terminateVerifyProcessTree(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	pid := cmd.Process.Pid
	if pid <= 0 {
		return
	}
	if runtime.GOOS == "windows" {
		_ = exec.Command("taskkill", "/F", "/T", "/PID", strconv.Itoa(pid)).Run()
		_ = cmd.Process.Kill()
		return
	}
	// Setpgid makes the child its own process group leader (pgid == pid).
	_ = exec.Command("kill", "-KILL", "--", "-"+strconv.Itoa(pid)).Run()
	_ = cmd.Process.Kill()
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

	segments, err := splitVerifyCommandSegments(trimmed)
	if err != nil {
		return nil, err
	}
	validSegs := 0
	for _, tokens := range segments {
		if len(tokens) == 0 {
			continue
		}
		if err := validateVerifySegment(tokens, safeCommands); err != nil {
			return nil, err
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
	execCmd.Env = append(nonInteractiveGitEnv(), "CI=true")
	var cancelCalled atomic.Bool
	configureVerifyProcessTree(execCmd)
	execCmd.Cancel = func() error {
		cancelCalled.Store(true)
		terminateVerifyProcessTree(execCmd)
		return nil
	}
	execCmd.WaitDelay = 2 * time.Second
	outBuf := &verifyTailBuffer{max: 12000}
	execCmd.Stdout = outBuf
	execCmd.Stderr = outBuf
	runErr := execCmd.Run()
	durationMs := time.Since(start).Milliseconds()

	exitCode := 0
	timedOut := errors.Is(ctx.Err(), context.DeadlineExceeded)
	if (timedOut || errors.Is(runErr, exec.ErrWaitDelay)) && !cancelCalled.Load() {
		terminateVerifyProcessTree(execCmd)
	}
	if runErr != nil {
		var exitErr *exec.ExitError
		if errors.As(runErr, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			exitCode = 1
		}
	}
	output := outBuf.String()
	if outBuf.Truncated() {
		output = "…(truncated head)\n" + output
	}

	return map[string]any{
		"ok":         runErr == nil && !timedOut,
		"exitCode":   exitCode,
		"timedOut":   timedOut,
		"durationMs": durationMs,
		"output":     output,
	}, nil
}
