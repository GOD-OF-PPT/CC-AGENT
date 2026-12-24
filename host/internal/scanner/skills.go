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
	{
		Trigger:                "/handoff",
		Name:                   "handoff",
		Description:            "按开源权威 mattpocock/skills@handoff 将当前会话浓缩为便携交接文档（保存至系统临时目录）",
		Source:                 "builtin",
		ArgumentHint:           "下一会话将聚焦什么目标？（选填）",
		DisableModelInvocation: true,
	},
	{
		Trigger:                "/learn",
		Name:                   "learn",
		Description:            "从近期交互纠偏、故障修复或成功方案中提炼可复用规范（Rule）或技能（Skill）并持久化",
		Source:                 "builtin",
		ArgumentHint:           "想沉淀哪条纠正经验、规范或排障流程？（选填，留空自动提炼本会话经验）",
		DisableModelInvocation: false,
	},
}

// SkillFrontmatterMeta holds parsed metadata from a SKILL.md YAML frontmatter block.
type SkillFrontmatterMeta struct {
	Name                   string
	Description            string
	ArgumentHint           string
	DisableModelInvocation bool
}

// ParseSkillFrontmatterMeta extracts `name`, `description`, `argument-hint`, and
// `disable-model-invocation` from a SKILL.md YAML frontmatter block.
func ParseSkillFrontmatterMeta(raw, fallbackName string) SkillFrontmatterMeta {
	meta := SkillFrontmatterMeta{
		Name: strings.TrimSpace(fallbackName),
	}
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
				switch key {
				case "name":
					if val != "" {
						meta.Name = val
					}
				case "description":
					if val != "" && meta.Description == "" {
						meta.Description = val
					}
				case "argument-hint", "argument_hint", "argumenthint":
					if val != "" && meta.ArgumentHint == "" {
						meta.ArgumentHint = val
					}
				case "disable-model-invocation", "disable_model_invocation", "disablemodelinvocation":
					if strings.EqualFold(val, "true") {
						meta.DisableModelInvocation = true
					}
				}
			}
		}
	}

	if meta.Description == "" {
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
			meta.Description = ln
			break
		}
	}
	if len(meta.Description) > 180 {
		meta.Description = meta.Description[:180] + "…"
	}
	if meta.Description == "" {
		meta.Description = "本地发现的自定义 Skill"
	}
	if len(meta.ArgumentHint) > 160 {
		meta.ArgumentHint = meta.ArgumentHint[:160] + "…"
	}
	return meta
}

// ParseSkillFrontmatter extracts `name` and `description` from a SKILL.md YAML frontmatter block.
func ParseSkillFrontmatter(raw, fallbackName string) (name, description string) {
	meta := ParseSkillFrontmatterMeta(raw, fallbackName)
	return meta.Name, meta.Description
}

var allNativeSkillHarnesses = []string{"codex", "claude", "droid", "antigravity", "dsh"}

type discoveredSkillRecord struct {
	entry     protocol.SkillCatalogEntry
	slug      string
	harnesses map[string]bool
}

func addSkillHarnesses(set map[string]bool, hint string) {
	h := strings.ToLower(strings.TrimSpace(hint))
	if h == "" || h == "all" {
		for _, k := range allNativeSkillHarnesses {
			set[k] = true
		}
		return
	}
	set[h] = true
}

func scanSkillRootDetailed(rootDir, source, harnessHint string, out map[string]*discoveredSkillRecord, overwrite bool) {
	entries, err := os.ReadDir(rootDir)
	if err != nil {
		return
	}
	for _, ent := range entries {
		dirName := ent.Name()
		if strings.HasPrefix(dirName, ".") {
			continue
		}
		fullDir := filepath.Join(rootDir, dirName)
		if !ent.IsDir() {
			// Follow symlinks pointing to skill directories (common in ~/.agents/skills and plugin installs)
			if st, serr := os.Stat(fullDir); serr != nil || !st.IsDir() {
				continue
			}
		}
		skillFile := filepath.Join(fullDir, "SKILL.md")
		data, rerr := os.ReadFile(skillFile)
		if rerr != nil {
			continue
		}
		// Only need first 8KB for frontmatter + summary
		if len(data) > 8192 {
			data = data[:8192]
		}
		meta := ParseSkillFrontmatterMeta(string(data), dirName)
		slug := strings.TrimLeft(strings.TrimSpace(meta.Name), "/")
		if slug == "" {
			slug = dirName
		}
		trigger := "/" + slug
		key := strings.ToLower(trigger)

		existing, exists := out[key]
		if exists {
			addSkillHarnesses(existing.harnesses, harnessHint)
			if overwrite {
				existing.entry = protocol.SkillCatalogEntry{
					Trigger:                trigger,
					Name:                   meta.Name,
					Description:            meta.Description,
					Source:                 source,
					Harness:                harnessHint,
					FilePath:               skillFile,
					ArgumentHint:           meta.ArgumentHint,
					DisableModelInvocation: meta.DisableModelInvocation,
				}
				existing.slug = slug
			}
			continue
		}
		hSet := make(map[string]bool, 5)
		addSkillHarnesses(hSet, harnessHint)
		out[key] = &discoveredSkillRecord{
			slug: slug,
			entry: protocol.SkillCatalogEntry{
				Trigger:                trigger,
				Name:                   meta.Name,
				Description:            meta.Description,
				Source:                 source,
				Harness:                harnessHint,
				FilePath:               skillFile,
				ArgumentHint:           meta.ArgumentHint,
				DisableModelInvocation: meta.DisableModelInvocation,
			},
			harnesses: hSet,
		}
	}
}

func scanPluginSkillRootsDetailed(pluginsRoot, source, harnessHint string, out map[string]*discoveredSkillRecord) {
	entries, err := os.ReadDir(pluginsRoot)
	if err != nil {
		return
	}
	for _, ent := range entries {
		if strings.HasPrefix(ent.Name(), ".") {
			continue
		}
		pluginDir := filepath.Join(pluginsRoot, ent.Name())
		if !ent.IsDir() {
			if st, serr := os.Stat(pluginDir); serr != nil || !st.IsDir() {
				continue
			}
		}
		scanSkillRootDetailed(filepath.Join(pluginDir, "skills"), source, harnessHint, out, false)
	}
}

func collectSkillRecordsWithHome(homeDir, repoPath string) map[string]*discoveredSkillRecord {
	records := make(map[string]*discoveredSkillRecord, 48)

	if strings.TrimSpace(homeDir) != "" {
		globalRoots := []struct {
			rel     string
			harness string
		}{
			{".agents/skills", "all"},
			{".cc-switch/skills", "all"},
			{".claude/skills", "claude"},
			{".codex/skills", "codex"},
			{".codex/skills/.system", "codex"},
			{".factory/skills", "droid"},
			{".gemini/antigravity/skills", "antigravity"},
			{".gemini/config/skills", "antigravity"},
			{".gemini/antigravity/builtin/skills", "antigravity"},
			{".dsh/skills", "dsh"},
		}
		for _, r := range globalRoots {
			scanSkillRootDetailed(filepath.Join(homeDir, filepath.FromSlash(r.rel)), "global_skill", r.harness, records, true)
		}
		// Antigravity plugin-bundled skills (`~/.gemini/config/plugins/<plugin>/skills/<skill>/SKILL.md`)
		scanPluginSkillRootsDetailed(filepath.Join(homeDir, ".gemini", "config", "plugins"), "global_skill", "antigravity", records)
		if dshHome := strings.TrimSpace(os.Getenv("DSH_HOME")); dshHome != "" {
			scanSkillRootDetailed(filepath.Join(dshHome, "skills"), "global_skill", "dsh", records, true)
		}
	}

	if strings.TrimSpace(repoPath) != "" {
		projRoots := []struct {
			rel     string
			harness string
		}{
			{".agents/skills", "all"},
			{".cc-switch/skills", "all"},
			{".claude/skills", "claude"},
			{".codex/skills", "codex"},
			{".factory/skills", "droid"},
			{".gemini/skills", "antigravity"},
			{".dsh/skills", "dsh"},
		}
		for _, r := range projRoots {
			scanSkillRootDetailed(filepath.Join(repoPath, filepath.FromSlash(r.rel)), "project_skill", r.harness, records, true)
		}
	}

	return records
}

func sortedHarnessList(set map[string]bool) []string {
	out := make([]string, 0, len(set))
	for _, h := range allNativeSkillHarnesses {
		if set[h] {
			out = append(out, h)
		}
	}
	for h := range set {
		found := false
		for _, k := range out {
			if k == h {
				found = true
				break
			}
		}
		if !found {
			out = append(out, h)
		}
	}
	return out
}

// ScanSkillCapabilitiesWithHome returns cross-harness visibility metadata for all discovered SKILL.md entries.
func ScanSkillCapabilitiesWithHome(homeDir, repoPath string) []protocol.SkillCapabilityEntry {
	records := collectSkillRecordsWithHome(homeDir, repoPath)
	out := make([]protocol.SkillCapabilityEntry, 0, len(records))
	for _, rec := range records {
		out = append(out, protocol.SkillCapabilityEntry{
			Slug:                   rec.slug,
			Trigger:                rec.entry.Trigger,
			Name:                   rec.entry.Name,
			Description:            rec.entry.Description,
			Source:                 rec.entry.Source,
			NativeHarnesses:        sortedHarnessList(rec.harnesses),
			FilePath:               rec.entry.FilePath,
			ArgumentHint:           rec.entry.ArgumentHint,
			DisableModelInvocation: rec.entry.DisableModelInvocation,
			Portable:               true,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		return strings.ToLower(out[i].Slug) < strings.ToLower(out[j].Slug)
	})
	return out
}

// ScanSkills discovers global and project-level SKILL.md catalogs merged with built-in harness slash commands.
func ScanSkills(repoPath string, filterHarness protocol.HarnessKind) []protocol.SkillCatalogEntry {
	home, _ := os.UserHomeDir()
	return ScanSkillsWithHome(home, repoPath, filterHarness)
}

// ScanSkillsWithHome enables deterministic unit testing with a temporary home directory.
func ScanSkillsWithHome(homeDir, repoPath string, filterHarness protocol.HarnessKind) []protocol.SkillCatalogEntry {
	filter := strings.ToLower(strings.TrimSpace(string(filterHarness)))
	byTrigger := make(map[string]protocol.SkillCatalogEntry, 32)

	for _, b := range builtinHarnessCommands {
		byTrigger[strings.ToLower(b.Trigger)] = b
	}

	records := collectSkillRecordsWithHome(homeDir, repoPath)
	for key, rec := range records {
		if filter != "" && filter != "all" {
			if !rec.harnesses[filter] {
				continue
			}
		}
		entry := rec.entry
		if len(rec.harnesses) >= len(allNativeSkillHarnesses) {
			entry.Harness = "all"
		} else if filter != "" && filter != "all" && rec.harnesses[filter] {
			entry.Harness = filter
		}
		byTrigger[key] = entry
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
