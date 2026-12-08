package gitops

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"cc-agent/host/internal/protocol"
)

const checkpointRefPrefix = "refs/cc-agent/checkpoints/"

func runGitWithEnv(dir string, extraEnv []string, args ...string) (string, error) {
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	env := append([]string{}, os.Environ()...)
	env = append(env,
		"GIT_AUTHOR_NAME=CC-AGENT",
		"GIT_AUTHOR_EMAIL=cc-agent@local",
		"GIT_COMMITTER_NAME=CC-AGENT",
		"GIT_COMMITTER_EMAIL=cc-agent@local",
	)
	env = append(env, extraEnv...)
	cmd.Env = env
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

// snapshotWorkingTree captures the full tracked + untracked non-ignored working tree into a Git tree SHA
// using an isolated temporary GIT_INDEX_FILE, guaranteeing ZERO mutations to HEAD or user `.git/index`.
func snapshotWorkingTree(absWT string) (treeSha string, baseCommit string, clean bool, err error) {
	_ = EnsureAgentsExclude(absWT)

	baseCommit, _ = runGit(absWT, "rev-parse", "--verify", "HEAD")
	headTree := ""
	if baseCommit != "" {
		headTree, _ = runGit(absWT, "rev-parse", "--verify", "HEAD^{tree}")
	}

	statusOut, statusErr := runGit(absWT, "status", "--porcelain")
	if statusErr == nil && headTree != "" {
		dirty := false
		for _, ln := range strings.Split(statusOut, "\n") {
			trimmed := strings.TrimSpace(ln)
			if trimmed == "" {
				continue
			}
			// Porcelain format: XY <path>
			pathPart := trimmed
			if len(ln) > 3 {
				pathPart = strings.TrimSpace(ln[3:])
			}
			if strings.HasPrefix(pathPart, ".agents/task/") || pathPart == ".agents/task" {
				continue
			}
			dirty = true
			break
		}
		if !dirty {
			return headTree, baseCommit, true, nil
		}
	}

	tmpDir, err := os.MkdirTemp("", "cc-ckpt-*")
	if err != nil {
		return "", baseCommit, false, fmt.Errorf("create temp index dir: %w", err)
	}
	defer func() { _ = os.RemoveAll(tmpDir) }()

	tmpIndex := filepath.Join(tmpDir, "index")
	env := []string{"GIT_INDEX_FILE=" + tmpIndex}

	if baseCommit != "" {
		if _, err := runGitWithEnv(absWT, env, "read-tree", "HEAD"); err != nil {
			return "", baseCommit, false, err
		}
	}
	if _, err := runGitWithEnv(absWT, env, "add", "-A", "--", "."); err != nil {
		return "", baseCommit, false, err
	}
	_, _ = runGitWithEnv(absWT, env, "rm", "-r", "--cached", "--ignore-unmatch", ".agents/task")

	treeSha, err = runGitWithEnv(absWT, env, "write-tree")
	if err != nil {
		return "", baseCommit, false, err
	}
	return treeSha, baseCommit, false, nil
}

func checkpointRefName(taskID string, turnSeq int64) string {
	return fmt.Sprintf("%s%s/%d", checkpointRefPrefix, sanitizeTaskID(taskID), turnSeq)
}

// CaptureCheckpoint writes a hidden Git ref `refs/cc-agent/checkpoints/<taskId>/<turnSeq>`
// without touching the user's current branch, HEAD, or staging index.
func CaptureCheckpoint(worktreePath, taskID string, turnSeq int64, label string) (*protocol.GitCheckpointSnapshot, error) {
	if strings.TrimSpace(worktreePath) == "" {
		return nil, errors.New("worktreePath is required")
	}
	absWT, err := filepath.Abs(worktreePath)
	if err != nil {
		return nil, err
	}
	if _, err := runGit(absWT, "rev-parse", "--is-inside-work-tree"); err != nil {
		return nil, fmt.Errorf("not a git repository: %w", err)
	}

	treeSha, baseCommit, clean, err := snapshotWorkingTree(absWT)
	if err != nil {
		return nil, err
	}

	// Determine previous comparison tree (prior checkpoint turnSeq-1, else HEAD^{tree})
	prevTree := ""
	prevBaseCommit := baseCommit
	if turnSeq > 0 {
		prevRef := checkpointRefName(taskID, turnSeq-1)
		if t, err := runGit(absWT, "rev-parse", "--verify", prevRef+"^{tree}"); err == nil && t != "" {
			prevTree = t
			if p, perr := runGit(absWT, "rev-parse", "--verify", prevRef+"^1"); perr == nil && p != "" {
				prevBaseCommit = p
			}
		}
	}
	if prevTree == "" && baseCommit != "" {
		prevTree, _ = runGit(absWT, "rev-parse", "--verify", "HEAD^{tree}")
	}

	// Detect files modified exclusively by external pull/merge between prevBaseCommit and baseCommit
	externalSet := map[string]bool{}
	if prevBaseCommit != "" && baseCommit != "" && prevBaseCommit != baseCommit {
		if extOut, err := runGit(absWT, "diff", "--name-only", prevBaseCommit, baseCommit); err == nil {
			for _, p := range strings.Split(extOut, "\n") {
				p = strings.TrimSpace(p)
				if p != "" {
					externalSet[p] = true
				}
			}
		}
	}

	authoredFiles := []string{}
	var totalAdd, totalDel int64
	if prevTree != "" && prevTree != treeSha {
		numstat, _ := runGit(absWT, "diff", "--numstat", prevTree, treeSha)
		for _, line := range strings.Split(numstat, "\n") {
			line = strings.TrimSpace(line)
			if line == "" {
				continue
			}
			parts := strings.Split(line, "\t")
			if len(parts) < 3 {
				continue
			}
			relPath := filepath.ToSlash(strings.TrimSpace(parts[len(parts)-1]))
			if relPath == "" || strings.HasPrefix(relPath, ".agents/task/") {
				continue
			}
			// Exclude files whose working tree content matches the external pull/merge commit untouched
			if externalSet[relPath] {
				treeBlob, err1 := runGit(absWT, "rev-parse", "--verify", treeSha+":"+relPath)
				headBlob, err2 := runGit(absWT, "rev-parse", "--verify", baseCommit+":"+relPath)
				if (err1 == nil && err2 == nil && treeBlob == headBlob) || (err1 != nil && err2 != nil) {
					continue
				}
			}
			authoredFiles = append(authoredFiles, relPath)
			if a, err := strconv.ParseInt(parts[0], 10, 64); err == nil {
				totalAdd += a
			}
			if d, err := strconv.ParseInt(parts[1], 10, 64); err == nil {
				totalDel += d
			}
		}
	}
	sort.Strings(authoredFiles)

	msg := fmt.Sprintf("cc-agent checkpoint %s turn %d", sanitizeTaskID(taskID), turnSeq)
	if strings.TrimSpace(label) != "" {
		msg += " (" + strings.TrimSpace(label) + ")"
	}

	commitArgs := []string{"commit-tree", treeSha, "-m", msg}
	if baseCommit != "" {
		commitArgs = append(commitArgs, "-p", baseCommit)
	}
	commitSha, err := runGitWithEnv(absWT, nil, commitArgs...)
	if err != nil {
		return nil, fmt.Errorf("commit-tree checkpoint: %w", err)
	}

	refName := checkpointRefName(taskID, turnSeq)
	if _, err := runGit(absWT, "update-ref", refName, commitSha); err != nil {
		return nil, fmt.Errorf("update-ref %s: %w", refName, err)
	}

	return &protocol.GitCheckpointSnapshot{
		RefName:       refName,
		CommitSha:     commitSha,
		TreeSha:       treeSha,
		BaseCommit:    baseCommit,
		TurnSeq:       turnSeq,
		AuthoredFiles: authoredFiles,
		Additions:     totalAdd,
		Deletions:     totalDel,
		Clean:         clean,
	}, nil
}

// DiffCheckpoint computes a structured diff between two hidden checkpoint refs
// (or between fromRef and the current live working tree when toRef is empty).
func DiffCheckpoint(worktreePath, fromRef, toRef string) (*DiffResult, error) {
	if strings.TrimSpace(worktreePath) == "" || strings.TrimSpace(fromRef) == "" {
		return nil, errors.New("worktreePath and fromRef are required")
	}
	absWT, err := filepath.Abs(worktreePath)
	if err != nil {
		return nil, err
	}

	fromTree, err := runGit(absWT, "rev-parse", "--verify", strings.TrimSpace(fromRef)+"^{tree}")
	if err != nil {
		return nil, fmt.Errorf("resolve fromRef %s: %w", fromRef, err)
	}

	toTree := ""
	if strings.TrimSpace(toRef) == "" {
		snapTree, _, _, err := snapshotWorkingTree(absWT)
		if err != nil {
			return nil, err
		}
		toTree = snapTree
	} else {
		t, err := runGit(absWT, "rev-parse", "--verify", strings.TrimSpace(toRef)+"^{tree}")
		if err != nil {
			return nil, fmt.Errorf("resolve toRef %s: %w", toRef, err)
		}
		toTree = t
	}

	if fromTree == toTree {
		return &DiffResult{Files: []protocol.GitDiffFile{}, TotalAdditions: 0, TotalDeletions: 0}, nil
	}

	rawDiff, err := runGit(absWT, "diff", "--no-color", "--unified=3", fromTree, toTree)
	if err != nil {
		return nil, err
	}
	files := parseUnifiedDiff(rawDiff)
	filtered := make([]protocol.GitDiffFile, 0, len(files))
	var totalAdd, totalDel int64
	for _, f := range files {
		if strings.HasPrefix(f.Path, ".agents/task/") {
			continue
		}
		filtered = append(filtered, f)
		totalAdd += f.Additions
		totalDel += f.Deletions
	}
	sort.Slice(filtered, func(i, j int) bool { return filtered[i].Path < filtered[j].Path })

	return &DiffResult{
		Files:          filtered,
		TotalAdditions: totalAdd,
		TotalDeletions: totalDel,
	}, nil
}

// RewindCheckpoint restores working tree files to match targetRef (strictly under refs/cc-agent/checkpoints/)
// while preserving HEAD, `.agents/task/`, and ignored directories such as `node_modules/`.
func RewindCheckpoint(worktreePath, targetRef string) (map[string]any, error) {
	if strings.TrimSpace(worktreePath) == "" {
		return nil, errors.New("worktreePath is required")
	}
	cleanRef := strings.TrimSpace(targetRef)
	if !strings.HasPrefix(cleanRef, checkpointRefPrefix) {
		return nil, fmt.Errorf("refusing rewind to non-checkpoint ref: %s", cleanRef)
	}
	absWT, err := filepath.Abs(worktreePath)
	if err != nil {
		return nil, err
	}

	targetTree, err := runGit(absWT, "rev-parse", "--verify", cleanRef+"^{tree}")
	if err != nil {
		return nil, fmt.Errorf("resolve checkpoint ref %s: %w", cleanRef, err)
	}

	targetListRaw, err := runGit(absWT, "ls-tree", "-r", "--name-only", targetTree)
	if err != nil {
		return nil, err
	}
	targetFiles := make(map[string]bool)
	for _, rel := range strings.Split(targetListRaw, "\n") {
		rel = filepath.ToSlash(strings.TrimSpace(rel))
		if rel != "" {
			targetFiles[rel] = true
		}
	}

	// Remove tracked or untracked non-ignored files that did not exist in targetTree
	currentListRaw, _ := runGit(absWT, "ls-files", "-co", "--exclude-standard")
	for _, rel := range strings.Split(currentListRaw, "\n") {
		rel = filepath.ToSlash(strings.TrimSpace(rel))
		if rel == "" || strings.HasPrefix(rel, ".agents/task/") || targetFiles[rel] {
			continue
		}
		full := filepath.Join(absWT, filepath.FromSlash(rel))
		_ = os.Remove(full)
	}

	// Restore exact snapshot contents from targetTree
	if len(targetFiles) > 0 {
		if _, err := runGit(absWT, "checkout", "-f", targetTree, "--", "."); err != nil {
			return nil, fmt.Errorf("checkout checkpoint tree: %w", err)
		}
	}

	// Reset staging index back to HEAD so HEAD commit stays untouched and restored deltas remain cleanly unstaged
	headCommit, _ := runGit(absWT, "rev-parse", "--verify", "HEAD")
	if headCommit != "" {
		_, _ = runGit(absWT, "reset", "--quiet", "HEAD", "--", ".")
	}

	return map[string]any{
		"ok":            true,
		"restoredFiles": len(targetFiles),
		"headCommit":    headCommit,
		"refName":       cleanRef,
	}, nil
}
