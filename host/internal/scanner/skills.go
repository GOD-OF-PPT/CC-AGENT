package scanner

import (
	"os"
	"path/filepath"
	"sort"
	"strings"

	"cc-agent/host/internal/protocol"
)

var builtinHarnessCommands = []protocol.SkillCatalogEntry{
	{
		Trigger:     "/review",
		Name:        "review",
		Description: "审查当前仓库改动并按 P0/P1/P2 列出问题与建议",
		Source:      "builtin",
	},
	{
		Trigger:     "/plan",
		Name:        "plan",
		Description: "先输出结构化技术方案与验收步骤再动手修改",
		Source:      "builtin",
	},
	{
		Trigger:     "/test",
		Name:        "test",
		Description: "运行项目测试与类型检查并定位修复失败项",
		Source:      "builtin",
	},
	{
		Trigger:     "/compact",
		Name:        "compact",
		Description: "压缩当前上下文并保留核心结论与任务进度",
		Source:      "builtin",
	},
	{
		Trigger:     "/init",
		Name:        "init",
		Description: "检查项目结构、脚本入口并初始化 AGENTS.md 协作规范",
		Source:      "builtin",
	},
}

// ParseSkillFrontmatter extracts `name` and `description` from a SKILL.md YAML frontmatter block.
func ParseSkillFrontmatter(raw, fallbackName string) (name, description string) {
	name = strings.TrimSpace(fallbackName)
	text := strings.ReplaceAll(raw, "\r\n", "\n")
	trimmed := strings.TrimSpace(text)

	if strings.HasPrefix(trimmed, "---\n") {
		endIdx := strings.Index(trimmed[4:], "\n---")
		if endIdx >= 0 {
			fm := trimmed[4 : 4+endIdx]
			for _, line := range strings.Split(fm, "\n") {
				ln := strings.TrimSpace(line)
				if ln == "" || strings.HasPrefix(ln, "#") {
					continue
				}
				colon := strings.IndexByte(ln, ':')
				if colon <= 0 {
					continue
				}
				key := strings.ToLower(strings.TrimSpace(ln[:colon]))
				val := strings.Trim(strings.TrimSpace(ln[colon+1:]), `"'`)
				if key == "name" && val != "" {
					name = val
				} else if key == "description" && val != "" && description == "" {
					description = val
				}
			}
		}
	}

	if description == "" {
		// Fallback to first non-heading non-frontmatter prose line
		body := trimmed
		if strings.HasPrefix(body, "---\n") {
			if endIdx := strings.Index(body[4:], "\n---"); endIdx >= 0 {
				body = strings.TrimSpace(body[4+endIdx+4:])
			}
		}
		for _, line := range strings.Split(body, "\n") {
			ln := strings.TrimSpace(line)
			if ln == "" || strings.HasPrefix(ln, "#") || strings.HasPrefix(ln, "---") {
				continue
			}
			description = ln
			break
		}
	}
	if len(description) > 180 {
		description = description[:180] + "…"
	}
	if description == "" {
		description = "本地发现的自定义 Skill"
	}
	return name, description
}

func scanSkillRoot(rootDir, source, harnessHint string, out map[string]protocol.SkillCatalogEntry, overwrite bool) {
	entries, err := os.ReadDir(rootDir)
	if err != nil {
		return
	}
	for _, ent := range entries {
		if !ent.IsDir() {
			continue
		}
		dirName := ent.Name()
		if strings.HasPrefix(dirName, ".") {
			continue
		}
		skillFile := filepath.Join(rootDir, dirName, "SKILL.md")
		data, rerr := os.ReadFile(skillFile)
		if rerr != nil {
			continue
		}
		// Only need first 8KB for frontmatter + summary
		if len(data) > 8192 {
			data = data[:8192]
		}
		name, desc := ParseSkillFrontmatter(string(data), dirName)
		slug := strings.TrimLeft(strings.TrimSpace(name), "/")
		if slug == "" {
			slug = dirName
		}
		trigger := "/" + slug
		key := strings.ToLower(trigger)
		if !overwrite {
			if _, exists := out[key]; exists {
				continue
			}
		}
		out[key] = protocol.SkillCatalogEntry{
			Trigger:     trigger,
			Name:        name,
			Description: desc,
			Source:      source,
			Harness:     harnessHint,
			FilePath:    skillFile,
		}
	}
}

// ScanSkills discovers global (~/.agents/skills, ~/.claude/skills, ~/.codex/skills, ~/.gemini/antigravity/skills)
// and project-level (<repoPath>/.agents/skills, .claude/skills, .codex/skills) SKILL.md catalogs merged with
// built-in harness slash commands.
func ScanSkills(repoPath string, filterHarness protocol.HarnessKind) []protocol.SkillCatalogEntry {
	home, _ := os.UserHomeDir()
	return ScanSkillsWithHome(home, repoPath, filterHarness)
}

// ScanSkillsWithHome enables deterministic unit testing with a temporary home directory.
func ScanSkillsWithHome(homeDir, repoPath string, filterHarness protocol.HarnessKind) []protocol.SkillCatalogEntry {
	_ = filterHarness
	byTrigger := make(map[string]protocol.SkillCatalogEntry, 32)

	for _, b := range builtinHarnessCommands {
		byTrigger[strings.ToLower(b.Trigger)] = b
	}

	if strings.TrimSpace(homeDir) != "" {
		globalRoots := []struct {
			rel     string
			harness string
		}{
			{".agents/skills", "all"},
			{".claude/skills", "claude"},
			{".codex/skills", "codex"},
			{".gemini/antigravity/skills", "antigravity"},
			{".dsh/skills", "dsh"},
		}
		for _, r := range globalRoots {
			scanSkillRoot(filepath.Join(homeDir, filepath.FromSlash(r.rel)), "global_skill", r.harness, byTrigger, true)
		}
		if dshHome := strings.TrimSpace(os.Getenv("DSH_HOME")); dshHome != "" {
			scanSkillRoot(filepath.Join(dshHome, "skills"), "global_skill", "dsh", byTrigger, true)
		}
	}

	if strings.TrimSpace(repoPath) != "" {
		projRoots := []struct {
			rel     string
			harness string
		}{
			{".agents/skills", "all"},
			{".claude/skills", "claude"},
			{".codex/skills", "codex"},
			{".dsh/skills", "dsh"},
		}
		for _, r := range projRoots {
			scanSkillRoot(filepath.Join(repoPath, filepath.FromSlash(r.rel)), "project_skill", r.harness, byTrigger, true)
		}
	}

	list := make([]protocol.SkillCatalogEntry, 0, len(byTrigger))
	for _, item := range byTrigger {
		list = append(list, item)
	}

	sourceRank := func(s string) int {
		switch s {
		case "project_skill":
			return 0
		case "global_skill":
			return 1
		default:
			return 2
		}
	}

	sort.Slice(list, func(i, j int) bool {
		ri, rj := sourceRank(list[i].Source), sourceRank(list[j].Source)
		if ri != rj {
			return ri < rj
		}
		return strings.ToLower(list[i].Trigger) < strings.ToLower(list[j].Trigger)
	})
	return list
}
