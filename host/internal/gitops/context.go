package gitops

import (
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"path/filepath"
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
	generated := header + strings.TrimLeft(string(srcBytes), "\r\n")
	if !strings.HasSuffix(generated, "\n") {
		generated += "\n"
	}

	diffs := make([]SyncFileDiff, 0, len(targetFiles))
	for _, tf := range targetFiles {
		cleanName := filepath.Base(strings.TrimSpace(tf))
		if cleanName == "" || cleanName == "." || cleanName == ".." || cleanName == "AGENTS.md" {
			continue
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
