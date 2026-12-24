package gitops

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"cc-agent/host/internal/protocol"
)

const (
	MaxIncludeCopyBytes int64 = 2 * 1024 * 1024 * 1024 // 2 GiB safety cap
	MaxIncludeCopyFiles int   = 50_000                 // 50,000 files safety cap
)

var approvalStoreMu sync.Mutex

type WorktreeConfig struct {
	ConfigSource      string
	SharedDirectories []string
	IncludePatterns   []string
	SetupCommands     []string
	DeployCommands    []string
	SetupHash         string
}

func defaultApprovalStorePath() string {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return filepath.Join(os.TempDir(), "cc-agent-approved-setup-hashes.json")
	}
	return filepath.Join(home, ".cc-agent", "approved_setup_hashes.json")
}

func buildWindowsJunctionArgs(dstDir, srcDir string) []string {
	return []string{"/c", "mklink", "/J", dstDir, srcDir}
}

func dedupeTrimmed(list []string) []string {
	seen := make(map[string]bool, len(list))
	out := make([]string, 0, len(list))
	for _, raw := range list {
		s := strings.TrimSpace(raw)
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	return out
}

func parseStringOrSlice(raw any) []string {
	switch v := raw.(type) {
	case string:
		if strings.TrimSpace(v) != "" {
			return []string{strings.TrimSpace(v)}
		}
	case []any:
		out := make([]string, 0, len(v))
		for _, item := range v {
			if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
				out = append(out, strings.TrimSpace(s))
			}
		}
		return out
	case []string:
		return dedupeTrimmed(v)
	}
	return nil
}

// parseSimpleWorktreeYAML parses cc-agent.yaml / orca.yaml without external YAML dependencies.
func parseSimpleWorktreeYAML(content string) (shared []string, includes []string, setup []string) {
	sh, inc, st, _ := parseSimpleWorktreeYAMLFull(content)
	return sh, inc, st
}

func parseSimpleWorktreeYAMLFull(content string) (shared []string, includes []string, setup []string, deploy []string) {
	lines := strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n")
	section := ""
	subSection := ""

	for _, rawLine := range lines {
		trimmed := strings.TrimSpace(rawLine)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		indent := len(rawLine) - len(strings.TrimLeft(rawLine, " \t"))

		if strings.HasPrefix(trimmed, "- ") {
			val := strings.Trim(strings.TrimSpace(trimmed[2:]), `"'`)
			if val == "" {
				continue
			}
			key := section
			if subSection != "" {
				key = section + "." + subSection
			}
			switch key {
			case "sharedDirectories", "shared_directories", "symlinkDirs", "symlink_dirs":
				shared = append(shared, val)
			case "include", "includePatterns", "copyFiles", "copy_files":
				includes = append(includes, val)
			case "setup", "runOnWorktreeCreate", "scripts.setup", "scripts.postCreate":
				setup = append(setup, val)
			case "deploy", "runOnDeploy", "scripts.deploy":
				deploy = append(deploy, val)
			}
			continue
		}

		colon := strings.Index(trimmed, ":")
		if colon <= 0 {
			continue
		}
		key := strings.TrimSpace(trimmed[:colon])
		val := strings.Trim(strings.TrimSpace(trimmed[colon+1:]), `"'`)

		if indent == 0 {
			section = key
			subSection = ""
		} else {
			subSection = key
		}

		fullKey := section
		if subSection != "" {
			fullKey = section + "." + subSection
		}

		if val != "" && !strings.HasPrefix(val, "[") {
			switch fullKey {
			case "setup", "runOnWorktreeCreate", "scripts.setup", "scripts.postCreate":
				setup = append(setup, val)
			case "deploy", "runOnDeploy", "scripts.deploy":
				deploy = append(deploy, val)
			}
		} else if strings.HasPrefix(val, "[") && strings.HasSuffix(val, "]") {
			inner := strings.TrimSpace(val[1 : len(val)-1])
			for _, part := range strings.Split(inner, ",") {
				item := strings.Trim(strings.TrimSpace(part), `"'`)
				if item == "" {
					continue
				}
				switch fullKey {
				case "sharedDirectories", "shared_directories", "symlinkDirs", "symlink_dirs":
					shared = append(shared, item)
				case "include", "includePatterns", "copyFiles", "copy_files":
					includes = append(includes, item)
				case "setup", "runOnWorktreeCreate", "scripts.setup", "scripts.postCreate":
					setup = append(setup, item)
				case "deploy", "runOnDeploy", "scripts.deploy":
					deploy = append(deploy, item)
				}
			}
		}
	}
	return dedupeTrimmed(shared), dedupeTrimmed(includes), dedupeTrimmed(setup), dedupeTrimmed(deploy)
}

func parseT3JSON(raw []byte) (shared []string, includes []string, setup []string) {
	sh, inc, st, _ := parseT3JSONFull(raw)
	return sh, inc, st
}

func parseT3JSONFull(raw []byte) (shared []string, includes []string, setup []string, deploy []string) {
	var body map[string]any
	if err := json.Unmarshal(raw, &body); err != nil {
		return nil, nil, nil, nil
	}
	shared = append(shared, parseStringOrSlice(body["sharedDirectories"])...)
	shared = append(shared, parseStringOrSlice(body["shared_directories"])...)
	shared = append(shared, parseStringOrSlice(body["symlinkDirs"])...)

	includes = append(includes, parseStringOrSlice(body["include"])...)
	includes = append(includes, parseStringOrSlice(body["copyFiles"])...)
	includes = append(includes, parseStringOrSlice(body["worktreeInclude"])...)

	setup = append(setup, parseStringOrSlice(body["setup"])...)
	setup = append(setup, parseStringOrSlice(body["runOnWorktreeCreate"])...)
	deploy = append(deploy, parseStringOrSlice(body["deploy"])...)
	deploy = append(deploy, parseStringOrSlice(body["runOnDeploy"])...)
	if scripts, ok := body["scripts"].(map[string]any); ok {
		setup = append(setup, parseStringOrSlice(scripts["setup"])...)
		setup = append(setup, parseStringOrSlice(scripts["postCreate"])...)
		deploy = append(deploy, parseStringOrSlice(scripts["deploy"])...)
	}
	return dedupeTrimmed(shared), dedupeTrimmed(includes), dedupeTrimmed(setup), dedupeTrimmed(deploy)
}

func parseWorktreeIncludeFile(raw string) []string {
	var out []string
	for _, line := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		ln := strings.TrimSpace(line)
		if ln == "" || strings.HasPrefix(ln, "#") {
			continue
		}
		out = append(out, ln)
	}
	return dedupeTrimmed(out)
}

// ComputeSetupHash returns a deterministic SHA-256 hex digest over repoPath + setup commands.
// Changing even a single byte of any setup command produces a completely different hash.
func ComputeSetupHash(repoPath string, commands []string) string {
	cleanCmds := dedupeTrimmed(commands)
	if len(cleanCmds) == 0 {
		return ""
	}
	absRepo, err := filepath.Abs(repoPath)
	if err != nil {
		absRepo = filepath.Clean(repoPath)
	}
	h := sha256.New()
	_, _ = h.Write([]byte(filepath.Clean(absRepo)))
	_, _ = h.Write([]byte("\n"))
	for _, cmd := range cleanCmds {
		_, _ = h.Write([]byte(cmd))
		_, _ = h.Write([]byte("\n"))
	}
	return hex.EncodeToString(h.Sum(nil))
}

// LoadWorktreeConfig probes repoPath in priority order:
// cc-agent.yaml -> orca.yaml -> t3.json, and always merges `.worktreeinclude` if present.
func LoadWorktreeConfig(repoPath string) (*WorktreeConfig, error) {
	absRepo, err := filepath.Abs(repoPath)
	if err != nil {
		return nil, err
	}
	cfg := &WorktreeConfig{
		SharedDirectories: []string{},
		IncludePatterns:   []string{},
		SetupCommands:     []string{},
		DeployCommands:    []string{},
	}

	candidates := []struct {
		name string
		kind string
	}{
		{"cc-agent.yaml", "yaml"},
		{"cc-agent.yml", "yaml"},
		{"orca.yaml", "yaml"},
		{"orca.yml", "yaml"},
		{"t3.json", "json"},
	}
	for _, c := range candidates {
		full := filepath.Join(absRepo, c.name)
		raw, err := os.ReadFile(full)
		if err != nil {
			continue
		}
		cfg.ConfigSource = c.name
		if c.kind == "yaml" {
			cfg.SharedDirectories, cfg.IncludePatterns, cfg.SetupCommands, cfg.DeployCommands = parseSimpleWorktreeYAMLFull(string(raw))
		} else {
			cfg.SharedDirectories, cfg.IncludePatterns, cfg.SetupCommands, cfg.DeployCommands = parseT3JSONFull(raw)
		}
		break
	}

	if incRaw, err := os.ReadFile(filepath.Join(absRepo, ".worktreeinclude")); err == nil {
		extra := parseWorktreeIncludeFile(string(incRaw))
		cfg.IncludePatterns = dedupeTrimmed(append(cfg.IncludePatterns, extra...))
		if cfg.ConfigSource == "" {
			cfg.ConfigSource = ".worktreeinclude"
		}
	}

	cfg.SetupHash = ComputeSetupHash(absRepo, cfg.SetupCommands)
	return cfg, nil
}

func loadApprovedHashMap(storePath string) map[string]string {
	out := map[string]string{}
	raw, err := os.ReadFile(storePath)
	if err != nil {
		return out
	}
	_ = json.Unmarshal(raw, &out)
	return out
}

func IsWorktreeSetupApprovedWithStore(storePath, repoPath, setupHash string) bool {
	if strings.TrimSpace(setupHash) == "" {
		return true
	}
	absRepo, err := filepath.Abs(repoPath)
	if err != nil {
		absRepo = filepath.Clean(repoPath)
	}
	approvalStoreMu.Lock()
	defer approvalStoreMu.Unlock()
	m := loadApprovedHashMap(storePath)
	return m[filepath.Clean(absRepo)] == strings.TrimSpace(setupHash)
}

func ApproveWorktreeSetupWithStore(storePath, repoPath, setupHash string) error {
	if strings.TrimSpace(repoPath) == "" || strings.TrimSpace(setupHash) == "" {
		return errors.New("repoPath and setupHash are required")
	}
	absRepo, err := filepath.Abs(repoPath)
	if err != nil {
		return err
	}
	approvalStoreMu.Lock()
	defer approvalStoreMu.Unlock()
	if err := os.MkdirAll(filepath.Dir(storePath), 0o755); err != nil {
		return err
	}
	m := loadApprovedHashMap(storePath)
	m[filepath.Clean(absRepo)] = strings.TrimSpace(setupHash)
	encoded, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(storePath, encoded, 0o600)
}

func InspectWorktreeConfig(repoPath string) (*protocol.WorktreeConfigInspection, error) {
	return InspectWorktreeConfigWithStore(defaultApprovalStorePath(), repoPath)
}

func InspectWorktreeConfigWithStore(storePath, repoPath string) (*protocol.WorktreeConfigInspection, error) {
	absRepo, err := filepath.Abs(repoPath)
	if err != nil {
		return nil, err
	}
	cfg, err := LoadWorktreeConfig(absRepo)
	if err != nil {
		return nil, err
	}
	approved := true
	if cfg.SetupHash != "" {
		approved = IsWorktreeSetupApprovedWithStore(storePath, absRepo, cfg.SetupHash)
	}
	return &protocol.WorktreeConfigInspection{
		RepoPath:          absRepo,
		ConfigSource:      cfg.ConfigSource,
		SharedDirectories: cfg.SharedDirectories,
		IncludePatterns:   cfg.IncludePatterns,
		SetupCommands:     cfg.SetupCommands,
		SetupHash:         cfg.SetupHash,
		SetupApproved:     approved,
	}, nil
}

func ApproveWorktreeSetup(repoPath, setupHash string) (*protocol.WorktreeConfigInspection, error) {
	if err := ApproveWorktreeSetupWithStore(defaultApprovalStorePath(), repoPath, setupHash); err != nil {
		return nil, err
	}
	return InspectWorktreeConfig(repoPath)
}

func safeRelativeUnder(root, rel string) (string, string, error) {
	cleanRel := filepath.Clean(filepath.FromSlash(strings.TrimSpace(rel)))
	if cleanRel == "." || cleanRel == "" || filepath.IsAbs(cleanRel) || strings.HasPrefix(cleanRel, "..") {
		return "", "", fmt.Errorf("unsafe relative path: %s", rel)
	}
	full := filepath.Join(root, cleanRel)
	relCheck, err := filepath.Rel(root, full)
	if err != nil || strings.HasPrefix(relCheck, "..") {
		return "", "", fmt.Errorf("path escapes root: %s", rel)
	}
	return filepath.ToSlash(cleanRel), full, nil
}

func discoverPnpmWorkspacePackages(repoPath string) []string {
	var raw []byte
	var err error
	for _, name := range []string{"pnpm-workspace.yaml", "pnpm-workspace.yml"} {
		raw, err = os.ReadFile(filepath.Join(repoPath, name))
		if err == nil {
			break
		}
	}
	if err != nil || len(raw) == 0 {
		return nil
	}

	var posPatterns []string
	var negPatterns []string
	inPackages := false
	for _, rawLine := range strings.Split(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n") {
		trimmed := strings.TrimSpace(rawLine)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		indent := len(rawLine) - len(strings.TrimLeft(rawLine, " \t"))
		if indent == 0 && strings.Contains(trimmed, ":") {
			key := strings.TrimSpace(strings.SplitN(trimmed, ":", 2)[0])
			inPackages = key == "packages"
			continue
		}
		if !inPackages || !strings.HasPrefix(trimmed, "- ") {
			continue
		}
		val := strings.Trim(strings.TrimSpace(trimmed[2:]), `"'`)
		val = strings.TrimSuffix(val, "/**")
		val = strings.TrimSuffix(val, "/")
		if val == "" {
			continue
		}
		if strings.HasPrefix(val, "!") {
			neg := strings.TrimPrefix(val, "!")
			if neg != "" {
				negPatterns = append(negPatterns, filepath.ToSlash(neg))
			}
		} else {
			posPatterns = append(posPatterns, filepath.ToSlash(val))
		}
	}
	if len(posPatterns) == 0 {
		return nil
	}

	seen := make(map[string]bool)
	var out []string
	for _, pat := range posPatterns {
		matches, gerr := filepath.Glob(filepath.Join(repoPath, filepath.FromSlash(pat)))
		if gerr != nil {
			continue
		}
		for _, full := range matches {
			st, serr := os.Stat(full)
			if serr != nil || !st.IsDir() {
				continue
			}
			if _, perr := os.Stat(filepath.Join(full, "package.json")); perr != nil {
				continue
			}
			rel, rerr := filepath.Rel(repoPath, full)
			if rerr != nil || strings.HasPrefix(rel, "..") || rel == "." {
				continue
			}
			relSlash := filepath.ToSlash(rel)
			excluded := false
			for _, neg := range negPatterns {
				if relSlash == neg {
					excluded = true
					break
				}
				if ok, _ := filepath.Match(neg, relSlash); ok {
					excluded = true
					break
				}
			}
			if excluded || seen[relSlash] {
				continue
			}
			seen[relSlash] = true
			out = append(out, relSlash)
		}
	}
	return out
}

func isTransientNodeModulesCacheDir(name string) bool {
	switch name {
	case ".vite", ".vite-temp", ".cache", ".turbo":
		return true
	default:
		return false
	}
}

func stripWindowsExtendedPathPrefix(p string) string {
	if len(p) >= 8 && strings.EqualFold(p[:8], `\\?\UNC\`) {
		return `\\` + p[8:]
	}
	if strings.HasPrefix(p, `\\?\`) || strings.HasPrefix(p, `\??\`) {
		return p[4:]
	}
	return p
}

func hasNodeModulesSegment(relSlash string) bool {
	for _, seg := range strings.Split(filepath.ToSlash(relSlash), "/") {
		if strings.EqualFold(seg, "node_modules") {
			return true
		}
	}
	return false
}

func relWithinRoot(root, target string, caseInsensitive bool) (string, bool) {
	cleanRoot := filepath.Clean(stripWindowsExtendedPathPrefix(strings.TrimSpace(root)))
	cleanTarget := filepath.Clean(stripWindowsExtendedPathPrefix(strings.TrimSpace(target)))
	if cleanRoot == "" || cleanRoot == "." || cleanTarget == "" || cleanTarget == "." {
		return "", false
	}
	if caseInsensitive {
		if strings.EqualFold(cleanTarget, cleanRoot) {
			return ".", true
		}
		sep := string(filepath.Separator)
		rootWithSep := cleanRoot
		if !strings.HasSuffix(rootWithSep, sep) {
			rootWithSep += sep
		}
		if len(cleanTarget) > len(rootWithSep) && strings.EqualFold(cleanTarget[:len(rootWithSep)], rootWithSep) {
			return filepath.ToSlash(cleanTarget[len(rootWithSep):]), true
		}
		return "", false
	}
	rel, err := filepath.Rel(cleanRoot, cleanTarget)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", false
	}
	return filepath.ToSlash(rel), true
}

// remapWorktreeLinkTarget resolves a mirrored node_modules link target and remaps
// in-repository workspace package targets (e.g. Windows NTFS junctions pointing to
// `E:\repo\packages\protocol\`) to the isolated worktree (`wtPath\packages\protocol`)
// while keeping shared `.pnpm` store links inside `node_modules` intact.
func remapWorktreeLinkTarget(
	repoPath, wtPath, srcEntryDir, dstEntryDir, rawTarget string,
	caseInsensitive bool,
) (resolvedTarget string, remapped bool) {
	cleanedRaw := stripWindowsExtendedPathPrefix(strings.TrimSpace(rawTarget))
	var srcTargetAbs string
	if filepath.IsAbs(cleanedRaw) {
		srcTargetAbs = filepath.Clean(cleanedRaw)
	} else {
		srcTargetAbs = filepath.Clean(filepath.Join(srcEntryDir, cleanedRaw))
	}
	if relToRepo, insideRepo := relWithinRoot(repoPath, srcTargetAbs, caseInsensitive); insideRepo &&
		relToRepo != "." &&
		!hasNodeModulesSegment(relToRepo) &&
		strings.TrimSpace(wtPath) != "" {
		wtClean := filepath.Clean(stripWindowsExtendedPathPrefix(wtPath))
		return filepath.Join(wtClean, filepath.FromSlash(relToRepo)), true
	}
	if !filepath.IsAbs(cleanedRaw) && strings.TrimSpace(dstEntryDir) != "" {
		return filepath.Clean(filepath.Join(dstEntryDir, cleanedRaw)), false
	}
	return srcTargetAbs, false
}

func mirrorNodeModulesEntries(repoPath, wtPath, srcDir, dstDir string, copyRegularFiles bool) error {
	if err := os.MkdirAll(dstDir, 0o755); err != nil {
		return err
	}
	entries, err := os.ReadDir(srcDir)
	if err != nil {
		return err
	}
	for _, d := range entries {
		name := d.Name()
		if isTransientNodeModulesCacheDir(name) {
			continue
		}
		srcEntry := filepath.Join(srcDir, name)
		dstEntry := filepath.Join(dstDir, name)
		if _, err := os.Lstat(dstEntry); err == nil {
			continue
		}
		if d.Type()&(fs.ModeSymlink|fs.ModeIrregular) != 0 {
			target, rerr := os.Readlink(srcEntry)
			if rerr != nil {
				continue
			}
			resolvedTarget, remapped := remapWorktreeLinkTarget(
				repoPath,
				wtPath,
				filepath.Dir(srcEntry),
				filepath.Dir(dstEntry),
				target,
				runtime.GOOS == "windows",
			)
			if runtime.GOOS == "windows" {
				linkTarget := resolvedTarget
				if remapped {
					if _, serr := os.Stat(linkTarget); serr != nil {
						linkTarget = stripWindowsExtendedPathPrefix(target)
						if !filepath.IsAbs(linkTarget) {
							linkTarget = filepath.Join(filepath.Dir(srcEntry), linkTarget)
						}
						linkTarget = filepath.Clean(linkTarget)
					}
				}
				if st, serr := os.Stat(linkTarget); serr == nil && st.IsDir() {
					if lerr := linkSharedDirectoryOS(linkTarget, dstEntry); lerr != nil {
						return lerr
					}
					continue
				}
			} else if remapped && filepath.IsAbs(target) {
				if _, serr := os.Stat(resolvedTarget); serr == nil {
					if serr := os.Symlink(resolvedTarget, dstEntry); serr != nil {
						return serr
					}
					continue
				}
			}
			if serr := os.Symlink(target, dstEntry); serr != nil {
				return serr
			}
			continue
		}
		if d.IsDir() {
			if name == ".bin" {
				if berr := mirrorNodeModulesEntries(repoPath, wtPath, srcEntry, dstEntry, true); berr != nil {
					return berr
				}
				continue
			}
			if strings.HasPrefix(name, "@") {
				if serr := mirrorNodeModulesEntries(repoPath, wtPath, srcEntry, dstEntry, false); serr != nil {
					return serr
				}
				continue
			}
			if serr := linkSharedDirectoryOS(srcEntry, dstEntry); serr != nil {
				return serr
			}
			continue
		}
		if copyRegularFiles {
			if info, ierr := d.Info(); ierr == nil && info.Mode().IsRegular() {
				if cerr := copySingleFile(srcEntry, dstEntry, info.Mode()); cerr != nil {
					return cerr
				}
			}
		}
	}
	return nil
}

func mirrorPnpmSubpackageNodeModules(repoPath, wtPath, srcNM, dstNM string) error {
	return mirrorNodeModulesEntries(repoPath, wtPath, srcNM, dstNM, false)
}

func linkSharedDirectories(repoPath, wtPath string, dirs []string) (map[string]bool, error) {
	linked := map[string]bool{}
	for _, rawDir := range dirs {
		cleanSlash, srcDir, err := safeRelativeUnder(repoPath, rawDir)
		if err != nil {
			continue
		}
		st, err := os.Stat(srcDir)
		if err != nil || !st.IsDir() {
			continue
		}
		_, dstDir, err := safeRelativeUnder(wtPath, cleanSlash)
		if err != nil {
			continue
		}
		if _, err := os.Lstat(dstDir); err == nil {
			linked[cleanSlash] = true
		} else {
			if err := os.MkdirAll(filepath.Dir(dstDir), 0o755); err != nil {
				return linked, err
			}
			if err := linkSharedDirectoryOS(srcDir, dstDir); err != nil {
				return linked, fmt.Errorf("link shared dir %s: %w", cleanSlash, err)
			}
			linked[cleanSlash] = true
		}

		if cleanSlash == "node_modules" {
			for _, pkgRel := range discoverPnpmWorkspacePackages(repoPath) {
				subRel := pkgRel + "/node_modules"
				_, subSrc, serr := safeRelativeUnder(repoPath, subRel)
				if serr != nil {
					continue
				}
				sst, statErr := os.Stat(subSrc)
				if statErr != nil || !sst.IsDir() {
					continue
				}
				_, subDst, derr := safeRelativeUnder(wtPath, subRel)
				if derr != nil {
					continue
				}
				if _, lerr := os.Lstat(subDst); lerr == nil {
					linked[subRel] = true
					continue
				}
				if err := mirrorPnpmSubpackageNodeModules(repoPath, wtPath, subSrc, subDst); err != nil {
					return linked, fmt.Errorf("mirror workspace node_modules %s: %w", subRel, err)
				}
				linked[subRel] = true
			}
		}
	}
	return linked, nil
}

func matchesIncludePattern(relSlash, pattern string) bool {
	pat := filepath.ToSlash(strings.TrimSpace(pattern))
	pat = strings.TrimPrefix(pat, "./")
	pat = strings.TrimSuffix(pat, "/")
	if pat == "" {
		return false
	}
	if relSlash == pat || strings.HasPrefix(relSlash, pat+"/") {
		return true
	}
	if ok, _ := filepath.Match(pat, relSlash); ok {
		return true
	}
	if !strings.Contains(pat, "/") {
		base := filepath.Base(relSlash)
		if ok, _ := filepath.Match(pat, base); ok {
			return true
		}
	}
	return false
}

func copySingleFile(src, dst string, mode fs.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode.Perm())
	if err != nil {
		return err
	}
	defer out.Close()
	_, err = io.Copy(out, in)
	return err
}

// materializeIncludePatterns copies matched `.worktreeinclude` files from repoPath into wtPath
// while strictly enforcing maxBytes (default 2 GiB) and maxFiles (default 50,000).
func materializeIncludePatterns(
	repoPath, wtPath string,
	patterns []string,
	skipDirs map[string]bool,
	maxBytes int64,
	maxFiles int,
) (int, int64, error) {
	if len(patterns) == 0 {
		return 0, 0, nil
	}
	var copiedFiles int
	var copiedBytes int64

	err := filepath.WalkDir(repoPath, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if path == repoPath {
			return nil
		}
		rel, err := filepath.Rel(repoPath, path)
		if err != nil {
			return nil
		}
		relSlash := filepath.ToSlash(rel)
		if relSlash == ".git" || strings.HasPrefix(relSlash, ".git/") || strings.HasPrefix(relSlash, ".agents/task") {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.IsDir() && skipDirs[relSlash] {
			return filepath.SkipDir
		}
		if d.IsDir() {
			return nil
		}

		matched := false
		for _, pat := range patterns {
			if matchesIncludePattern(relSlash, pat) {
				matched = true
				break
			}
		}
		if !matched {
			return nil
		}

		info, err := d.Info()
		if err != nil || !info.Mode().IsRegular() {
			return nil
		}
		copiedFiles++
		copiedBytes += info.Size()
		if maxFiles > 0 && copiedFiles > maxFiles {
			return fmt.Errorf(".worktreeinclude copy aborted: exceeded max file limit (%d files)", maxFiles)
		}
		if maxBytes > 0 && copiedBytes > maxBytes {
			return fmt.Errorf(".worktreeinclude copy aborted: exceeded max byte limit (%d bytes)", maxBytes)
		}

		dst := filepath.Join(wtPath, rel)
		if _, err := os.Lstat(dst); err == nil {
			return nil // do not overwrite tracked files already checked out in worktree
		}
		return copySingleFile(path, dst, info.Mode())
	})
	return copiedFiles, copiedBytes, err
}

func runWorktreeSetupCommands(wtPath string, commands []string) error {
	for _, rawCmd := range commands {
		cmdStr := strings.TrimSpace(rawCmd)
		if cmdStr == "" {
			continue
		}
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
		var cmd *exec.Cmd
		if runtime.GOOS == "windows" {
			cmd = exec.CommandContext(ctx, "cmd", "/c", cmdStr)
		} else {
			cmd = exec.CommandContext(ctx, "sh", "-c", cmdStr)
		}
		cmd.Dir = wtPath
		var outBuf bytes.Buffer
		cmd.Stdout = &outBuf
		cmd.Stderr = &outBuf
		err := cmd.Run()
		cancel()
		if err != nil {
			msg := strings.TrimSpace(outBuf.String())
			if len(msg) > 400 {
				msg = msg[len(msg)-400:]
			}
			return fmt.Errorf("worktree setup command failed (%s): %w (%s)", cmdStr, err, msg)
		}
	}
	return nil
}
