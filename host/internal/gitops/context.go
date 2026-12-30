package gitops

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

type ArtifactReadResult struct {
	Path     string `json:"path"`
	RelPath  string `json:"relPath"`
	Exists   bool   `json:"exists"`
	Content  string `json:"content"`
	Size     int64  `json:"size"`
	IsBase64 bool   `json:"isBase64"`
}

type ArtifactWriteResult struct {
	Path    string `json:"path"`
	RelPath string `json:"relPath"`
	Size    int    `json:"size"`
}

type SyncFileDiff struct {
	TargetFile string `json:"targetFile"`
	Changed    bool   `json:"changed"`
	UnifiedDiff string `json:"unifiedDiff"`
	Before     string `json:"before"`
	After      string `json:"after"`
}

type AgentsMdSyncResult struct {
	SourceFile string         `json:"sourceFile"`
	Applied    bool           `json:"applied"`
	Files      []SyncFileDiff `json:"files"`
}

type LearningWriteResult struct {
	Path        string   `json:"path"`
	RelPath     string   `json:"relPath"`
	Size        int      `json:"size"`
	SyncedFiles []string `json:"syncedFiles,omitempty"`
}

var (
	learningRuleRelRe  = regexp.MustCompile(`^\.agents/rules/[A-Za-z0-9][A-Za-z0-9._-]{0,79}\.md$`)
	learningSkillRelRe = regexp.MustCompile(`^\.agents/skills/[A-Za-z0-9][A-Za-z0-9._-]{0,79}/(?:SKILL|REFERENCE)\.md$`)
)

func resolveSafeArtifactPath(worktreePath, relPath string) (string, string, error) {
	if strings.TrimSpace(worktreePath) == "" {
		return "", "", errors.New("worktreePath is required")
	}
	cleanRel := filepath.ToSlash(filepath.Clean(strings.TrimSpace(relPath)))
	cleanRel = strings.TrimPrefix(cleanRel, ".agents/task/")
	cleanRel = strings.TrimPrefix(cleanRel, "/")
	if cleanRel == "" || cleanRel == "." || cleanRel == ".." || strings.HasPrefix(cleanRel, "../") || strings.Contains(cleanRel, "/../") {
		return "", "", fmt.Errorf("invalid artifact path: %q", relPath)
	}
	baseDir := filepath.Join(worktreePath, ".agents", "task")
	absBase, err := filepath.Abs(baseDir)
	if err != nil {
		return "", "", err
	}
	target := filepath.Join(absBase, filepath.FromSlash(cleanRel))
	relCheck, err := filepath.Rel(absBase, target)
	if err != nil || strings.HasPrefix(relCheck, "..") {
		return "", "", errors.New("artifact path escapes .agents/task/")
	}
	return target, ".agents/task/" + cleanRel, nil
}

// ReadTaskArtifact reads a text or binary artifact from `.agents/task/` (FR-CTX-01).
func ReadTaskArtifact(worktreePath, relPath string, asBase64 bool) (*ArtifactReadResult, error) {
	target, canonicalRel, err := resolveSafeArtifactPath(worktreePath, relPath)
	if err != nil {
		return nil, err
	}
	st, err := os.Stat(target)
	if err != nil {
		if os.IsNotExist(err) {
			return &ArtifactReadResult{
				Path:     target,
				RelPath:  canonicalRel,
				Exists:   false,
				Content:  "",
				Size:     0,
				IsBase64: asBase64,
			}, nil
		}
		return nil, err
	}
	raw, err := os.ReadFile(target)
	if err != nil {
		return nil, err
	}
	content := string(raw)
	if asBase64 {
		content = base64.StdEncoding.EncodeToString(raw)
	}
	return &ArtifactReadResult{
		Path:     target,
		RelPath:  canonicalRel,
		Exists:   true,
		Content:  content,
		Size:     st.Size(),
		IsBase64: asBase64,
	}, nil
}

// WriteTaskArtifact writes a file inside `.agents/task/` while preserving git exclude isolation (FR-CTX-01).
func WriteTaskArtifact(worktreePath, relPath, content string, isBase64 bool) (*ArtifactWriteResult, error) {
	target, canonicalRel, err := resolveSafeArtifactPath(worktreePath, relPath)
	if err != nil {
		return nil, err
	}
	_ = EnsureAgentsExclude(worktreePath)
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return nil, err
	}
	var data []byte
	if isBase64 {
		decoded, err := base64.StdEncoding.DecodeString(content)
		if err != nil {
			return nil, fmt.Errorf("decode base64 artifact: %w", err)
		}
		data = decoded
	} else {
		data = []byte(content)
	}
	if err := os.WriteFile(target, data, 0o644); err != nil {
		return nil, err
	}
	return &ArtifactWriteResult{
		Path:    target,
		RelPath: canonicalRel,
		Size:    len(data),
	}, nil
}

func buildSimpleUnifiedDiff(filename, before, after string) string {
	if before == after {
		return ""
	}
	oldLines := []string{}
	if before != "" {
		oldLines = strings.Split(strings.TrimRight(before, "\n"), "\n")
	}
	newLines := []string{}
	if after != "" {
		newLines = strings.Split(strings.TrimRight(after, "\n"), "\n")
	}
	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("--- a/%s\n+++ b/%s\n@@ -1,%d +1,%d @@\n", filename, filename, len(oldLines), len(newLines)))
	for _, l := range oldLines {
		sb.WriteString("-" + l + "\n")
	}
	for _, l := range newLines {
		sb.WriteString("+" + l + "\n")
	}
	return sb.String()
}

// SyncAgentsMd previews or applies syncing repository root `AGENTS.md` (Single Source of Truth)
// into target agent rule files such as `CLAUDE.md` (FR-CTX-03).
func SyncAgentsMd(repoPath string, targetFiles []string, apply bool) (*AgentsMdSyncResult, error) {
	absRepo, err := filepath.Abs(strings.TrimSpace(repoPath))
	if err != nil {
		return nil, err
	}
	sourcePath := filepath.Join(absRepo, "AGENTS.md")
	srcBytes, err := os.ReadFile(sourcePath)
	if err != nil {
		return nil, fmt.Errorf("read AGENTS.md: %w", err)
	}

	if len(targetFiles) == 0 {
		targetFiles = []string{"CLAUDE.md"}
	}

	header := "<!-- Auto-synced from AGENTS.md by CC-AGENT (Single Source of Truth, FR-CTX-03). Edit AGENTS.md instead. -->\n\n"
	fullGenerated := header + strings.TrimLeft(string(srcBytes), "\r\n")
	if !strings.HasSuffix(fullGenerated, "\n") {
		fullGenerated += "\n"
	}
	geminiPointer := "<!-- Auto-synced pointer from AGENTS.md by CC-AGENT (Single Source of Truth, FR-CTX-03). Edit AGENTS.md instead. -->\n\nRead `AGENTS.md` in the repository root for all engineering rules and invariants.\n"

	diffs := make([]SyncFileDiff, 0, len(targetFiles))
	for _, tf := range targetFiles {
		cleanName := filepath.Base(strings.TrimSpace(tf))
		if cleanName == "" || cleanName == "." || cleanName == ".." || cleanName == "AGENTS.md" {
			continue
		}
		generated := fullGenerated
		if strings.EqualFold(cleanName, "GEMINI.md") {
			generated = geminiPointer
		}
		targetPath := filepath.Join(absRepo, cleanName)
		beforeBytes, _ := os.ReadFile(targetPath)
		before := string(beforeBytes)
		changed := before != generated
		if apply && changed {
			if err := os.WriteFile(targetPath, []byte(generated), 0o644); err != nil {
				return nil, fmt.Errorf("write %s: %w", cleanName, err)
			}
		}
		diffs = append(diffs, SyncFileDiff{
			TargetFile:  cleanName,
			Changed:     changed,
			UnifiedDiff: buildSimpleUnifiedDiff(cleanName, before, generated),
			Before:      before,
			After:       generated,
		})
	}

	return &AgentsMdSyncResult{
		SourceFile: "AGENTS.md",
		Applied:    apply,
		Files:      diffs,
	}, nil
}

func isAllowedLearningRelPath(rel string) bool {
	switch rel {
	case "AGENTS.md", "CLAUDE.md", "GEMINI.md":
		return true
	}
	return learningRuleRelRe.MatchString(rel) || learningSkillRelRe.MatchString(rel)
}

func resolveSafeLearningPath(repoPath, relPath string) (absRepo, target, canonicalRel string, err error) {
	trimmedRepo := strings.TrimSpace(repoPath)
	if trimmedRepo == "" {
		return "", "", "", errors.New("repoPath is required")
	}
	absRepo, err = filepath.Abs(trimmedRepo)
	if err != nil {
		return "", "", "", err
	}
	if realRepo, rerr := filepath.EvalSymlinks(absRepo); rerr == nil {
		absRepo = realRepo
	}

	rawRel := strings.ReplaceAll(strings.TrimSpace(relPath), "\\", "/")
	rawRel = strings.TrimPrefix(rawRel, "./")
	rawRel = strings.TrimPrefix(rawRel, "/")
	cleanRel := filepath.ToSlash(filepath.Clean(rawRel))
	if cleanRel == "" || cleanRel == "." || cleanRel == ".." ||
		strings.HasPrefix(cleanRel, "../") || strings.Contains(cleanRel, "/../") ||
		!isAllowedLearningRelPath(cleanRel) {
		return "", "", "", fmt.Errorf("disallowed learning path: %q", relPath)
	}

	target = filepath.Join(absRepo, filepath.FromSlash(cleanRel))
	relCheck, err := filepath.Rel(absRepo, target)
	if err != nil || relCheck == ".." || strings.HasPrefix(relCheck, ".."+string(filepath.Separator)) {
		return "", "", "", errors.New("learning path escapes repository root")
	}

	// Verify existing ancestor directories and target (if present) do not symlink outside absRepo
	probe := target
	for {
		if _, serr := os.Lstat(probe); serr == nil {
			resolved, rerr := filepath.EvalSymlinks(probe)
			if rerr != nil {
				return "", "", "", fmt.Errorf("resolve learning path symlink: %w", rerr)
			}
			check, rerr := filepath.Rel(absRepo, resolved)
			if rerr != nil || check == ".." || strings.HasPrefix(check, ".."+string(filepath.Separator)) {
				return "", "", "", errors.New("learning path resolves outside repository root via symlink")
			}
			break
		}
		parent := filepath.Dir(probe)
		if parent == probe || parent == absRepo {
			break
		}
		probe = parent
	}

	return absRepo, target, cleanRel, nil
}

// WriteLearningFile safely writes a repository learning file (AGENTS.md, CLAUDE.md, GEMINI.md,
// `.agents/rules/<slug>.md`, or `.agents/skills/<slug>/(SKILL|REFERENCE).md`) and optionally
// synchronizes AGENTS.md to cross-harness rule files such as CLAUDE.md and GEMINI.md.
func WriteLearningFile(repoPath, relPath, content string, syncRuleTargets []string) (*LearningWriteResult, error) {
	absRepo, target, canonicalRel, err := resolveSafeLearningPath(repoPath, relPath)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return nil, err
	}
	data := []byte(content)
	existing, readErr := os.ReadFile(target)
	if readErr != nil || !bytes.Equal(existing, data) {
		if err := os.WriteFile(target, data, 0o644); err != nil {
			return nil, err
		}
	}

	var syncedFiles []string
	targets := syncRuleTargets
	if canonicalRel == "AGENTS.md" && len(targets) == 0 {
		targets = []string{"CLAUDE.md", "GEMINI.md"}
	}
	if len(targets) > 0 {
		// Reconcile derived targets even when the source file was already up to date so
		// a retry after a partial derived-sync failure repairs missing or stale files.
		if _, statErr := os.Stat(filepath.Join(absRepo, "AGENTS.md")); statErr == nil {
			syncRes, syncErr := SyncAgentsMd(absRepo, targets, true)
			if syncErr != nil {
				return nil, fmt.Errorf("sync AGENTS.md targets: %w", syncErr)
			}
			for _, f := range syncRes.Files {
				if f.Changed {
					syncedFiles = append(syncedFiles, f.TargetFile)
				}
			}
		}
	}

	return &LearningWriteResult{
		Path:        target,
		RelPath:     canonicalRel,
		Size:        len(data),
		SyncedFiles: syncedFiles,
	}, nil
}

func isAllowedGlobalLearningRelPath(rel string) bool {
	return learningRuleRelRe.MatchString(rel) || learningSkillRelRe.MatchString(rel)
}

func resolveSafeGlobalLearningPath(homeDirOverride, relPath string) (agentsRoot, target, cleanRel string, err error) {
	home := strings.TrimSpace(homeDirOverride)
	if home == "" {
		home, err = os.UserHomeDir()
		if err != nil || strings.TrimSpace(home) == "" {
			return "", "", "", fmt.Errorf("resolve user home dir: %w", err)
		}
	}
	absHome, err := filepath.Abs(home)
	if err != nil {
		return "", "", "", err
	}
	if realHome, rerr := filepath.EvalSymlinks(absHome); rerr == nil {
		absHome = realHome
	}

	rawRel := strings.ReplaceAll(strings.TrimSpace(relPath), "\\", "/")
	rawRel = strings.TrimPrefix(rawRel, "./")
	rawRel = strings.TrimPrefix(rawRel, "/")
	cleanRel = filepath.ToSlash(filepath.Clean(rawRel))
	if cleanRel == "" || cleanRel == "." || cleanRel == ".." ||
		strings.HasPrefix(cleanRel, "../") || strings.Contains(cleanRel, "/../") ||
		!isAllowedGlobalLearningRelPath(cleanRel) {
		return "", "", "", fmt.Errorf("disallowed global learning path: %q", relPath)
	}

	agentsRoot = filepath.Join(absHome, ".agents")
	target = filepath.Join(absHome, filepath.FromSlash(cleanRel))
	relCheck, err := filepath.Rel(agentsRoot, target)
	if err != nil || relCheck == ".." || strings.HasPrefix(relCheck, ".."+string(filepath.Separator)) {
		return "", "", "", errors.New("global learning path escapes ~/.agents/")
	}

	// Verify existing ancestor directories and target do not symlink outside absHome/.agents
	probe := target
	for {
		if _, serr := os.Lstat(probe); serr == nil {
			resolved, rerr := filepath.EvalSymlinks(probe)
			if rerr != nil {
				return "", "", "", fmt.Errorf("resolve global learning path symlink: %w", rerr)
			}
			// If probe is absHome itself, allow; otherwise must stay under absHome/.agents
			if resolved != absHome {
				check, rerr := filepath.Rel(agentsRoot, resolved)
				if rerr != nil || check == ".." || strings.HasPrefix(check, ".."+string(filepath.Separator)) {
					return "", "", "", errors.New("global learning path resolves outside ~/.agents/ via symlink")
				}
			}
			break
		}
		parent := filepath.Dir(probe)
		if parent == probe || parent == absHome {
			break
		}
		probe = parent
	}

	return agentsRoot, target, cleanRel, nil
}

// WriteGlobalLearningFile safely writes a user-global portable rule or skill file
// strictly under `<homeDir>/.agents/rules/<slug>.md` or
// `<homeDir>/.agents/skills/<slug>/(SKILL|REFERENCE).md` so all 5 CLI harnesses
// discover cross-project skills & rules automatically on every project.
func WriteGlobalLearningFile(homeDirOverride, relPath, content string) (*LearningWriteResult, error) {
	_, target, cleanRel, err := resolveSafeGlobalLearningPath(homeDirOverride, relPath)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return nil, err
	}
	data := []byte(content)
	if err := os.WriteFile(target, data, 0o644); err != nil {
		return nil, err
	}
	return &LearningWriteResult{
		Path:    target,
		RelPath: cleanRel,
		Size:    len(data),
	}, nil
}

// DeleteGlobalLearningFile safely deletes an archived user-global rule or skill file
// strictly under `<homeDir>/.agents/rules/<slug>.md` or
// `<homeDir>/.agents/skills/<slug>/(SKILL|REFERENCE).md` (and prunes an empty skill dir).
func DeleteGlobalLearningFile(homeDirOverride, relPath string) (*LearningWriteResult, error) {
	agentsRoot, target, cleanRel, err := resolveSafeGlobalLearningPath(homeDirOverride, relPath)
	if err != nil {
		return nil, err
	}
	if rmErr := os.Remove(target); rmErr != nil && !os.IsNotExist(rmErr) {
		return nil, rmErr
	}
	// If we removed `<homeDir>/.agents/skills/<slug>/SKILL.md` and the `<slug>` folder is now empty, prune it.
	if learningSkillRelRe.MatchString(cleanRel) {
		parent := filepath.Dir(target)
		skillsRoot := filepath.Join(agentsRoot, "skills")
		if filepath.Dir(parent) == skillsRoot {
			_ = os.Remove(parent)
		}
	}
	return &LearningWriteResult{
		Path:    target,
		RelPath: cleanRel,
		Size:    0,
	}, nil
}
