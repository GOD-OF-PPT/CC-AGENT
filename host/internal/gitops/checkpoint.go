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
	out, err := runGitRaw(dir, extraEnv, args...)
	return strings.TrimSpace(out), err
}

// Preserve path bytes, NUL separators and trailing patch context.
func runGitRaw(dir string, extraEnv []string, args ...string) (string, error) {
	cmd := exec.Command("git", append([]string{"-c", "core.quotepath=false"}, args...)...)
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
		return "", fmt.Errorf("git %s: %s", args[0], msg)
	}
	return stdout.String(), nil
}

func gitPaths(dir string, args ...string) ([]string, error) {
	return gitPathsWithEnv(dir, nil, args...)
}

func gitPathsWithEnv(dir string, env []string, args ...string) ([]string, error) {
	raw, err := runGitRaw(dir, env, append([]string{args[0], "-z"}, args[1:]...)...)
	if err != nil || raw == "" {
		return nil, err
	}
	if !strings.HasSuffix(raw, "\x00") {
		return nil, fmt.Errorf("git %s: incomplete NUL-delimited output", args[0])
	}
	return strings.Split(strings.TrimSuffix(raw, "\x00"), "\x00"), nil
}

// snapshotWorkingTree uses an isolated index and leaves HEAD and the user's index untouched.
func snapshotWorkingTree(absWT string) (treeSha string, baseCommit string, clean bool, err error) {
	baseCommit, err = runGit(absWT, "rev-parse", "--verify", "HEAD^{commit}")
	if err != nil {
		return "", "", false, err
	}
	if err := EnsureAgentsExclude(absWT); err != nil {
		return "", baseCommit, false, err
	}
	headTree, err := runGit(absWT, "rev-parse", "--verify", baseCommit+"^{tree}")
	if err != nil {
		return "", baseCommit, false, err
	}
	tmpDir, err := os.MkdirTemp("", "cc-ckpt-*")
	if err != nil {
		return "", baseCommit, false, fmt.Errorf("create temp index dir: %w", err)
	}
	defer os.RemoveAll(tmpDir)
	env := []string{"GIT_INDEX_FILE=" + filepath.Join(tmpDir, "index")}
	if _, err := runGitWithEnv(absWT, env, "read-tree", headTree); err != nil {
		return "", baseCommit, false, err
	}
	// A tracked handoff must be removed even on a clean HEAD.
	if _, err := runGitWithEnv(absWT, env, "rm", "-rf", "--cached", "--ignore-unmatch", "--", ":(top,icase).agents/task"); err != nil {
		return "", baseCommit, false, err
	}
	// Enumerate the temporary index after removing tracked handoffs. Passing an
	// ignored directory as an explicit pathspec makes git add fail.
	current, err := gitPathsWithEnv(absWT, env, "ls-files", "-co", "--exclude-standard")
	if err != nil {
		return "", baseCommit, false, err
	}
	spec := guardedPathspec(absWT, current)
	if _, err := runGitWithEnv(absWT, env, append([]string{"add", "-A"}, spec...)...); err != nil {
		return "", baseCommit, false, err
	}
	treeSha, err = runGitWithEnv(absWT, env, "write-tree")
	return treeSha, baseCommit, treeSha == headTree, err
}

func checkpointRefName(taskID string, turnSeq int64) string {
	return fmt.Sprintf("%s%s/%d", checkpointRefPrefix, sanitizeTaskID(taskID), turnSeq)
}

// CaptureCheckpoint writes a hidden Git ref `refs/cc-agent/checkpoints/<taskId>/<turnSeq>`
// without touching the user's current branch, HEAD, or staging index.
func CaptureCheckpoint(worktreePath, taskID string, turnSeq int64, label string) (*protocol.GitCheckpointSnapshot, error) {
	absWT, err := gitWorktreeRoot(worktreePath)
	if err != nil {
		return nil, err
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
	if prevTree == "" {
		prevTree, err = runGit(absWT, "rev-parse", "--verify", baseCommit+"^{tree}")
		if err != nil {
			return nil, err
		}
	}

	// Only paths changed upstream and still identical to the new HEAD are external.
	externalSet := map[string]bool{}
	if prevBaseCommit != baseCommit {
		external, err := gitPaths(absWT, "diff", "--name-only", "--no-renames", prevBaseCommit, baseCommit)
		if err != nil {
			return nil, err
		}
		for _, rel := range external {
			externalSet[rel] = true
		}
		local, err := gitPaths(absWT, "diff", "--name-only", "--no-renames", baseCommit, treeSha)
		if err != nil {
			return nil, err
		}
		for _, rel := range local {
			delete(externalSet, rel)
		}
	}

	authoredFiles := []string{}
	var totalAdd, totalDel int64
	if prevTree != treeSha {
		records, err := gitPaths(absWT, "diff", "--numstat", "--no-textconv", "--no-ext-diff", prevTree, treeSha)
		if err != nil {
			return nil, err
		}
		for i := 0; i < len(records); i++ {
			parts := strings.SplitN(records[i], "\t", 3)
			if len(parts) != 3 {
				return nil, errors.New("invalid git diff --numstat record")
			}
			rel := parts[2]
			// A rename/copy has an empty path followed by separate source and destination records.
			if rel == "" {
				if i+2 >= len(records) {
					return nil, errors.New("incomplete git diff --numstat rename")
				}
				i += 2
				rel = records[i]
			}
			if externalSet[rel] || protectedPath(rel) {
				continue
			}
			authoredFiles = append(authoredFiles, rel)
			a, _ := strconv.ParseInt(parts[0], 10, 64)
			d, _ := strconv.ParseInt(parts[1], 10, 64)
			totalAdd += a
			totalDel += d
		}
	}
	sort.Strings(authoredFiles)

	msg := fmt.Sprintf("cc-agent checkpoint %s turn %d", sanitizeTaskID(taskID), turnSeq)
	if strings.TrimSpace(label) != "" {
		msg += " (" + strings.TrimSpace(label) + ")"
	}

	commitArgs := []string{"commit-tree", treeSha, "-m", msg, "-p", baseCommit}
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
	absWT, err := gitWorktreeRoot(worktreePath)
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

	files, err := gitPatch(absWT, fromTree, toTree)
	if err != nil {
		return nil, err
	}
	return summarizeDiff(files), nil
}

// A forced checkout can replace a whole directory, including ignored entries
// absent from ls-files. Inspect those descendants before any rewind mutations.
func checkRewindDirectory(root, rel string) error {
	full := filepath.Join(root, filepath.FromSlash(rel))
	info, err := os.Lstat(full)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil || !info.IsDir() {
		return err
	}
	return filepath.WalkDir(full, func(candidate string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		child, err := filepath.Rel(root, candidate)
		if err != nil {
			return err
		}
		if _, ok := worktreeFile(root, filepath.ToSlash(child)); !ok ||
			entry.IsDir() && entry.Type()&(os.ModeSymlink|os.ModeIrregular) != 0 {
			return fmt.Errorf("refusing to replace directory %q containing a protected path", rel)
		}
		return nil
	})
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
	absWT, err := gitWorktreeRoot(worktreePath)
	if err != nil {
		return nil, err
	}

	targetTree, err := runGit(absWT, "rev-parse", "--verify", cleanRef+"^{tree}")
	if err != nil {
		return nil, fmt.Errorf("resolve checkpoint ref %s: %w", cleanRef, err)
	}

	headCommit, err := runGit(absWT, "rev-parse", "--verify", "HEAD^{commit}")
	if err != nil {
		return nil, err
	}
	head, err := treePaths(absWT, headCommit)
	if err != nil {
		return nil, err
	}
	target, err := treePaths(absWT, targetTree)
	if err != nil {
		return nil, err
	}
	current, err := gitPaths(absWT, "ls-files", "-co", "--exclude-standard")
	if err != nil {
		return nil, err
	}
	spec := guardedPathspec(absWT, head, target, current)
	targetFiles := make(map[string]bool)
	for _, rel := range target {
		if _, ok := worktreeFile(absWT, rel); ok {
			if err := checkRewindDirectory(absWT, rel); err != nil {
				return nil, err
			}
			targetFiles[rel] = true
		}
	}

	root, err := os.OpenRoot(absWT)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	for _, rel := range current {
		if targetFiles[rel] {
			continue
		}
		if _, ok := worktreeFile(absWT, rel); !ok {
			continue
		}
		// Remove the listed entry, never its resolved link target.
		if err := root.Remove(filepath.FromSlash(rel)); err != nil && !os.IsNotExist(err) {
			return nil, err
		}
	}
	if len(targetFiles) > 0 {
		if _, err := runGit(absWT, append([]string{"checkout", "-f", targetTree}, spec...)...); err != nil {
			return nil, fmt.Errorf("checkout checkpoint tree: %w", err)
		}
	}
	if _, err := runGit(absWT, append([]string{"reset", "--quiet", headCommit}, spec...)...); err != nil {
		return nil, err
	}

	return map[string]any{
		"ok":            true,
		"restoredFiles": len(targetFiles),
		"headCommit":    headCommit,
		"refName":       cleanRef,
	}, nil
}
