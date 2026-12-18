package scanner

import (
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"cc-agent/host/internal/gitops"
	"cc-agent/host/internal/protocol"
)

// ResolvedMCPServer holds full local MCP server launch config resolved on Host.
// Secrets in Env/Headers NEVER leave Host memory or ephemeral 0600 files.
type ResolvedMCPServer struct {
	Name              string
	Transport         string // "stdio" | "http" | "sse"
	Command           string
	Args              []string
	Env               map[string]string
	URL               string
	Headers           map[string]string
	ConfiguredIn      map[string]bool
	RequiredEnvKeys   map[string]bool
	MissingEnvKeys    map[string]bool
	IsProjectScoped   bool
	Portable          bool
	NonPortableReason string
}

var envPlaceholderRe = regexp.MustCompile(`\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}`)

func isInternalCCAgentMCP(name string) bool {
	low := strings.ToLower(strings.TrimSpace(name))
	return low == "" || low == "cc_agent" || low == "cc-agent"
}

func expandEnvPlaceholders(raw string, required, missing map[string]bool) string {
	return envPlaceholderRe.ReplaceAllStringFunc(raw, func(match string) string {
		m := envPlaceholderRe.FindStringSubmatch(match)
		if len(m) < 2 {
			return match
		}
		key := m[1]
		required[key] = true
		val, ok := os.LookupEnv(key)
		if !ok || strings.TrimSpace(val) == "" {
			// Check for default value syntax ${VAR:-default}
			if idx := strings.Index(match, ":-"); idx >= 0 && strings.HasSuffix(match, "}") {
				return match[idx+2 : len(match)-1]
			}
			missing[key] = true
			return ""
		}
		return val
	})
}

func extractURLHost(rawURL string) string {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Host == "" {
		return ""
	}
	return u.Scheme + "://" + u.Host
}

func mergeMCPServer(
	all map[string]*ResolvedMCPServer,
	name string,
	harness string,
	projectScoped bool,
	srv *ResolvedMCPServer,
) {
	if isInternalCCAgentMCP(name) || srv == nil {
		return
	}
	key := strings.ToLower(strings.TrimSpace(name))
	existing, exists := all[key]
	if !exists {
		if srv.ConfiguredIn == nil {
			srv.ConfiguredIn = make(map[string]bool)
		}
		if srv.RequiredEnvKeys == nil {
			srv.RequiredEnvKeys = make(map[string]bool)
		}
		if srv.MissingEnvKeys == nil {
			srv.MissingEnvKeys = make(map[string]bool)
		}
		srv.Name = strings.TrimSpace(name)
		srv.ConfiguredIn[harness] = true
		srv.IsProjectScoped = projectScoped
		all[key] = srv
		return
	}
	existing.ConfiguredIn[harness] = true
	if projectScoped {
		existing.IsProjectScoped = true
	}
	// Prefer a portable concrete config if existing was non-portable, or project-scoped over global
	if (!existing.Portable && srv.Portable) || (projectScoped && srv.Portable) {
		existing.Transport = srv.Transport
		existing.Command = srv.Command
		existing.Args = srv.Args
		existing.Env = srv.Env
		existing.URL = srv.URL
		existing.Headers = srv.Headers
		existing.Portable = srv.Portable
		existing.NonPortableReason = srv.NonPortableReason
	}
	for k := range srv.RequiredEnvKeys {
		existing.RequiredEnvKeys[k] = true
	}
	for k := range srv.MissingEnvKeys {
		existing.MissingEnvKeys[k] = true
	}
}

func parseJSONMCPMap(rawMap map[string]json.RawMessage, harness string, projectScoped bool, out map[string]*ResolvedMCPServer) {
	for name, rawDef := range rawMap {
		if isInternalCCAgentMCP(name) {
			continue
		}
		var def struct {
			Disabled bool              `json:"disabled"`
			Enabled  *bool             `json:"enabled"`
			Type     string            `json:"type"`
			Command  string            `json:"command"`
			Args     []string          `json:"args"`
			Env      map[string]string `json:"env"`
			URL      string            `json:"url"`
			ServerURL string           `json:"serverUrl"`
			HTTPURL  string            `json:"httpUrl"`
			Headers  map[string]string `json:"headers"`
		}
		if json.Unmarshal(rawDef, &def) != nil {
			continue
		}
		if def.Disabled || (def.Enabled != nil && !*def.Enabled) {
			continue
		}
		reqEnv := make(map[string]bool)
		missEnv := make(map[string]bool)

		targetURL := strings.TrimSpace(def.URL)
		if targetURL == "" {
			targetURL = strings.TrimSpace(def.ServerURL)
		}
		if targetURL == "" {
			targetURL = strings.TrimSpace(def.HTTPURL)
		}
		cmd := strings.TrimSpace(def.Command)

		srv := &ResolvedMCPServer{
			Name:            strings.TrimSpace(name),
			RequiredEnvKeys: reqEnv,
			MissingEnvKeys:  missEnv,
		}

		if cmd != "" {
			srv.Transport = "stdio"
			srv.Command = expandEnvPlaceholders(cmd, reqEnv, missEnv)
			if len(def.Args) > 0 {
				srv.Args = make([]string, len(def.Args))
				for i, a := range def.Args {
					srv.Args[i] = expandEnvPlaceholders(a, reqEnv, missEnv)
				}
			}
			if len(def.Env) > 0 {
				srv.Env = make(map[string]string, len(def.Env))
				for k, v := range def.Env {
					srv.Env[k] = expandEnvPlaceholders(v, reqEnv, missEnv)
				}
			}
			srv.Portable = true
		} else if targetURL != "" {
			t := strings.ToLower(strings.TrimSpace(def.Type))
			if t == "sse" {
				srv.Transport = "sse"
			} else {
				srv.Transport = "http"
			}
			srv.URL = expandEnvPlaceholders(targetURL, reqEnv, missEnv)
			if len(def.Headers) > 0 {
				srv.Headers = make(map[string]string, len(def.Headers))
				for k, v := range def.Headers {
					srv.Headers[k] = expandEnvPlaceholders(v, reqEnv, missEnv)
				}
			}
			srv.Portable = true
		} else {
			srv.Transport = "proprietary"
			srv.Portable = false
			srv.NonPortableReason = "未声明标准 stdio 命令或 HTTP URL（可能依赖宿主专有集成或 OAuth）"
		}
		mergeMCPServer(out, name, harness, projectScoped, srv)
	}
}

func parseJSONMCPFile(path, harness string, projectScoped bool, out map[string]*ResolvedMCPServer) {
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) == 0 {
		return
	}
	var doc struct {
		MCPServers map[string]json.RawMessage `json:"mcpServers"`
	}
	if json.Unmarshal(raw, &doc) != nil || len(doc.MCPServers) == 0 {
		return
	}
	parseJSONMCPMap(doc.MCPServers, harness, projectScoped, out)
}

func parseClaudeJSONFile(path, worktreePath string, out map[string]*ResolvedMCPServer) {
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) == 0 {
		return
	}
	var doc struct {
		MCPServers map[string]json.RawMessage `json:"mcpServers"`
		Projects   map[string]struct {
			MCPServers map[string]json.RawMessage `json:"mcpServers"`
		} `json:"projects"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return
	}
	if len(doc.MCPServers) > 0 {
		parseJSONMCPMap(doc.MCPServers, "claude", false, out)
	}
	normWT := normalizeMatchPath(worktreePath)
	if normWT != "" && len(doc.Projects) > 0 {
		for projPath, proj := range doc.Projects {
			if len(proj.MCPServers) == 0 {
				continue
			}
			normProj := normalizeMatchPath(projPath)
			if normProj == normWT || (normProj != "" && strings.HasPrefix(normWT, normProj+"/")) {
				parseJSONMCPMap(proj.MCPServers, "claude", true, out)
			}
		}
	}
}

func normalizeMatchPath(p string) string {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return ""
	}
	s := strings.ReplaceAll(trimmed, "\\", "/")
	s = strings.TrimRight(s, "/")
	return strings.ToLower(s)
}

func stripTOMLComment(val string) string {
	inSingle := false
	inDouble := false
	escaped := false
	for i := 0; i < len(val); i++ {
		c := val[i]
		if escaped {
			escaped = false
			continue
		}
		if c == '\\' && inDouble {
			escaped = true
			continue
		}
		if c == '\'' && !inDouble {
			inSingle = !inSingle
			continue
		}
		if c == '"' && !inSingle {
			inDouble = !inDouble
			continue
		}
		if c == '#' && !inSingle && !inDouble {
			return strings.TrimSpace(val[:i])
		}
	}
	return strings.TrimSpace(val)
}

func unquoteTOMLString(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) >= 2 && s[0] == '\'' && s[len(s)-1] == '\'' {
		return s[1 : len(s)-1]
	}
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		var out string
		if json.Unmarshal([]byte(s), &out) == nil {
			return out
		}
		return s[1 : len(s)-1]
	}
	return s
}

func parseTOMLStringArray(raw string) []string {
	s := strings.TrimSpace(raw)
	if !strings.HasPrefix(s, "[") || !strings.HasSuffix(s, "]") {
		return nil
	}
	inner := strings.TrimSpace(s[1 : len(s)-1])
	if inner == "" {
		return nil
	}
	var out []string
	var cur strings.Builder
	inSingle := false
	inDouble := false
	escaped := false
	flush := func() {
		tok := strings.TrimSpace(cur.String())
		if tok != "" {
			out = append(out, unquoteTOMLString(tok))
		}
		cur.Reset()
	}
	for i := 0; i < len(inner); i++ {
		c := inner[i]
		if escaped {
			cur.WriteByte(c)
			escaped = false
			continue
		}
		if c == '\\' && inDouble {
			cur.WriteByte(c)
			escaped = true
			continue
		}
		if c == '\'' && !inDouble {
			inSingle = !inSingle
			cur.WriteByte(c)
			continue
		}
		if c == '"' && !inSingle {
			inDouble = !inDouble
			cur.WriteByte(c)
			continue
		}
		if c == ',' && !inSingle && !inDouble {
			flush()
			continue
		}
		cur.WriteByte(c)
	}
	flush()
	return out
}

func parseTOMLInlineTable(raw string) map[string]string {
	s := strings.TrimSpace(raw)
	if !strings.HasPrefix(s, "{") || !strings.HasSuffix(s, "}") {
		return nil
	}
	inner := strings.TrimSpace(s[1 : len(s)-1])
	if inner == "" {
		return nil
	}
	res := make(map[string]string)
	var cur strings.Builder
	inSingle := false
	inDouble := false
	escaped := false
	flush := func() {
		pair := strings.TrimSpace(cur.String())
		cur.Reset()
		if pair == "" {
			return
		}
		eq := strings.IndexByte(pair, '=')
		if eq <= 0 {
			return
		}
		k := unquoteTOMLString(strings.TrimSpace(pair[:eq]))
		v := unquoteTOMLString(strings.TrimSpace(pair[eq+1:]))
		if k != "" {
			res[k] = v
		}
	}
	for i := 0; i < len(inner); i++ {
		c := inner[i]
		if escaped {
			cur.WriteByte(c)
			escaped = false
			continue
		}
		if c == '\\' && inDouble {
			cur.WriteByte(c)
			escaped = true
			continue
		}
		if c == '\'' && !inDouble {
			inSingle = !inSingle
			cur.WriteByte(c)
			continue
		}
		if c == '"' && !inSingle {
			inDouble = !inDouble
			cur.WriteByte(c)
			continue
		}
		if c == ',' && !inSingle && !inDouble {
			flush()
			continue
		}
		cur.WriteByte(c)
	}
	flush()
	return res
}

type codexTOMLMCPAcc struct {
	name              string
	command           string
	args              []string
	url               string
	env               map[string]string
	envVars           []string
	headers           map[string]string
	bearerTokenEnvVar string
	disabled          bool
}

func parseCodexTOMLHeader(header string) (name, subSection string, ok bool) {
	if !strings.HasPrefix(header, "mcp_servers.") {
		return "", "", false
	}
	rest := strings.TrimPrefix(header, "mcp_servers.")
	if rest == "" {
		return "", "", false
	}
	// Support quoted server name like mcp_servers."my.server".env
	if rest[0] == '"' || rest[0] == '\'' {
		quote := rest[0]
		end := strings.IndexByte(rest[1:], quote)
		if end < 0 {
			return "", "", false
		}
		name = rest[1 : 1+end]
		tail := rest[2+end:]
		if tail == "" {
			return name, "", true
		}
		if strings.HasPrefix(tail, ".") {
			return name, strings.TrimPrefix(tail, "."), true
		}
		return "", "", false
	}
	parts := strings.SplitN(rest, ".", 2)
	if len(parts) == 1 {
		return strings.TrimSpace(parts[0]), "", true
	}
	return strings.TrimSpace(parts[0]), strings.TrimSpace(parts[1]), true
}

func parseCodexConfigTOML(path string, projectScoped bool, out map[string]*ResolvedMCPServer) {
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) == 0 {
		return
	}
	accs := make(map[string]*codexTOMLMCPAcc)
	getAcc := func(name string) *codexTOMLMCPAcc {
		if a, ok := accs[name]; ok {
			return a
		}
		a := &codexTOMLMCPAcc{
			name:    name,
			env:     make(map[string]string),
			headers: make(map[string]string),
		}
		accs[name] = a
		return a
	}

	curName := ""
	curSub := ""
	for _, rawLine := range strings.Split(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if strings.HasPrefix(line, "[") && !strings.HasPrefix(line, "[[") {
			endIdx := strings.IndexByte(line, ']')
			if endIdx > 1 {
				header := strings.TrimSpace(line[1:endIdx])
				if name, sub, ok := parseCodexTOMLHeader(header); ok && !isInternalCCAgentMCP(name) {
					curName = name
					curSub = sub
					getAcc(name)
				} else {
					curName = ""
					curSub = ""
				}
			}
			continue
		}
		if curName == "" {
			continue
		}
		eq := strings.IndexByte(line, '=')
		if eq <= 0 {
			continue
		}
		k := unquoteTOMLString(strings.TrimSpace(line[:eq]))
		v := stripTOMLComment(strings.TrimSpace(line[eq+1:]))
		acc := getAcc(curName)

		switch curSub {
		case "":
			switch k {
			case "command":
				acc.command = unquoteTOMLString(v)
			case "args":
				acc.args = parseTOMLStringArray(v)
			case "url":
				acc.url = unquoteTOMLString(v)
			case "env_vars":
				acc.envVars = append(acc.envVars, parseTOMLStringArray(v)...)
			case "bearer_token_env_var":
				acc.bearerTokenEnvVar = unquoteTOMLString(v)
			case "enabled":
				if strings.EqualFold(v, "false") {
					acc.disabled = true
				}
			case "disabled":
				if strings.EqualFold(v, "true") {
					acc.disabled = true
				}
			case "env":
				for ek, ev := range parseTOMLInlineTable(v) {
					acc.env[ek] = ev
				}
			case "http_headers":
				for hk, hv := range parseTOMLInlineTable(v) {
					acc.headers[hk] = hv
				}
			}
		case "env":
			if k != "" {
				acc.env[k] = unquoteTOMLString(v)
			}
		case "http_headers":
			if k != "" {
				acc.headers[k] = unquoteTOMLString(v)
			}
		}
	}

	for name, acc := range accs {
		if acc.disabled {
			continue
		}
		reqEnv := make(map[string]bool)
		missEnv := make(map[string]bool)
		resolvedEnv := make(map[string]string, len(acc.env)+len(acc.envVars))
		for k, v := range acc.env {
			resolvedEnv[k] = expandEnvPlaceholders(v, reqEnv, missEnv)
		}
		for _, envKey := range acc.envVars {
			ek := strings.TrimSpace(envKey)
			if ek == "" {
				continue
			}
			reqEnv[ek] = true
			if val, ok := os.LookupEnv(ek); ok && strings.TrimSpace(val) != "" {
				resolvedEnv[ek] = val
			} else if _, already := resolvedEnv[ek]; !already {
				missEnv[ek] = true
			}
		}
		resolvedHeaders := make(map[string]string, len(acc.headers)+1)
		for k, v := range acc.headers {
			resolvedHeaders[k] = expandEnvPlaceholders(v, reqEnv, missEnv)
		}
		if acc.bearerTokenEnvVar != "" {
			reqEnv[acc.bearerTokenEnvVar] = true
			if val, ok := os.LookupEnv(acc.bearerTokenEnvVar); ok && strings.TrimSpace(val) != "" {
				resolvedHeaders["Authorization"] = "Bearer " + val
			} else {
				missEnv[acc.bearerTokenEnvVar] = true
			}
		}

		srv := &ResolvedMCPServer{
			Name:            name,
			RequiredEnvKeys: reqEnv,
			MissingEnvKeys:  missEnv,
		}
		if strings.TrimSpace(acc.command) != "" {
			srv.Transport = "stdio"
			srv.Command = strings.TrimSpace(acc.command)
			srv.Args = acc.args
			srv.Env = resolvedEnv
			srv.Portable = true
		} else if strings.TrimSpace(acc.url) != "" {
			srv.Transport = "http"
			srv.URL = strings.TrimSpace(acc.url)
			srv.Headers = resolvedHeaders
			srv.Portable = true
		} else {
			srv.Transport = "proprietary"
			srv.Portable = false
			srv.NonPortableReason = "Codex MCP 配置缺少 command 或 url 字段"
		}
		mergeMCPServer(out, name, "codex", projectScoped, srv)
	}
}

func discoverAllLocalMCPs(homeDir, worktreePath string) map[string]*ResolvedMCPServer {
	all := make(map[string]*ResolvedMCPServer)

	if strings.TrimSpace(homeDir) != "" {
		// Codex global
		codexHome := strings.TrimSpace(os.Getenv("CODEX_HOME"))
		if codexHome == "" {
			codexHome = filepath.Join(homeDir, ".codex")
		}
		parseCodexConfigTOML(filepath.Join(codexHome, "config.toml"), false, all)

		// Claude global + project entry inside ~/.claude.json
		parseClaudeJSONFile(filepath.Join(homeDir, ".claude.json"), worktreePath, all)

		// Factory Droid global
		parseJSONMCPFile(filepath.Join(homeDir, ".factory", "mcp.json"), "droid", false, all)

		// Antigravity global
		parseJSONMCPFile(filepath.Join(homeDir, ".gemini", "config", "mcp_config.json"), "antigravity", false, all)
		parseJSONMCPFile(filepath.Join(homeDir, ".gemini", "antigravity", "mcp_config.json"), "antigravity", false, all)

		// Antigravity plugin-bundled .mcp.json files
		pluginsDir := filepath.Join(homeDir, ".gemini", "config", "plugins")
		if entries, err := os.ReadDir(pluginsDir); err == nil {
			for _, ent := range entries {
				if strings.HasPrefix(ent.Name(), ".") {
					continue
				}
				pDir := filepath.Join(pluginsDir, ent.Name())
				parseJSONMCPFile(filepath.Join(pDir, ".mcp.json"), "antigravity", false, all)
			}
		}

		// DSH global
		parseJSONMCPFile(filepath.Join(homeDir, ".dsh", "mcp.json"), "dsh", false, all)
		parseJSONMCPFile(filepath.Join(homeDir, ".config", "dsh", "mcp.json"), "dsh", false, all)
	}

	if strings.TrimSpace(worktreePath) != "" {
		parseCodexConfigTOML(filepath.Join(worktreePath, ".codex", "config.toml"), true, all)
		parseJSONMCPFile(filepath.Join(worktreePath, ".mcp.json"), "claude", true, all)
		parseJSONMCPFile(filepath.Join(worktreePath, ".factory", "mcp.json"), "droid", true, all)
		parseJSONMCPFile(filepath.Join(worktreePath, ".gemini", "mcp_config.json"), "antigravity", true, all)
	}

	return all
}

func scanPluginsWithHome(homeDir string) []protocol.PluginCapabilityEntry {
	if strings.TrimSpace(homeDir) == "" {
		return []protocol.PluginCapabilityEntry{}
	}
	var out []protocol.PluginCapabilityEntry

	// 1. Claude enabledPlugins in ~/.claude/settings.json
	if raw, err := os.ReadFile(filepath.Join(homeDir, ".claude", "settings.json")); err == nil {
		var cfg struct {
			EnabledPlugins map[string]bool `json:"enabledPlugins"`
		}
		if json.Unmarshal(raw, &cfg) == nil {
			keys := make([]string, 0, len(cfg.EnabledPlugins))
			for k := range cfg.EnabledPlugins {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			for _, k := range keys {
				if !cfg.EnabledPlugins[k] {
					continue
				}
				out = append(out, protocol.PluginCapabilityEntry{
					ID:                "claude:" + k,
					Name:              k,
					Harness:           "claude",
					Enabled:           true,
					Portable:          false,
					NonPortableReason: "Claude Code 专属插件（可能含私有 hooks/命令），切换至其他引擎时不会自动生效",
				})
			}
		}
	}

	// 2. Antigravity plugins in ~/.gemini/config/plugins/*
	pluginsDir := filepath.Join(homeDir, ".gemini", "config", "plugins")
	if entries, err := os.ReadDir(pluginsDir); err == nil {
		for _, ent := range entries {
			if strings.HasPrefix(ent.Name(), ".") {
				continue
			}
			pDir := filepath.Join(pluginsDir, ent.Name())
			if st, serr := os.Stat(pDir); serr != nil || !st.IsDir() {
				continue
			}
			// If a plugin has hooks, UI, auth providers, or commands beyond pure skills/.mcp.json, mark non-portable
			hasNonPortable := false
			reason := ""
			for _, probe := range []struct {
				sub string
				why string
			}{
				{"hooks", "包含 Antigravity 专属 Hooks"},
				{"ui", "包含 Antigravity 专属侧边栏 UI 面板"},
				{"auth", "包含 Antigravity 专属账号鉴权集成"},
			} {
				if _, perr := os.Stat(filepath.Join(pDir, probe.sub)); perr == nil {
					hasNonPortable = true
					reason = probe.why
					break
				}
			}
			// Check plugin.json / manifest.json for oauth/cli providers if present
			if !hasNonPortable {
				for _, mf := range []string{"plugin.json", "manifest.json"} {
					if mRaw, merr := os.ReadFile(filepath.Join(pDir, mf)); merr == nil {
						low := strings.ToLower(string(mRaw))
						if strings.Contains(low, `"oauth"`) || strings.Contains(low, `"authproviders"`) || strings.Contains(low, `"hooks"`) {
							hasNonPortable = true
							reason = "包含 Antigravity 专属鉴权或生命周期钩子"
							break
						}
					}
				}
			}
			out = append(out, protocol.PluginCapabilityEntry{
				ID:                "antigravity:" + ent.Name(),
				Name:              ent.Name(),
				Harness:           "antigravity",
				Enabled:           true,
				Portable:          !hasNonPortable,
				NonPortableReason: reason,
			})
		}
	}

	return out
}

func scanRuleFiles(worktreePath string) []protocol.RuleFileEntry {
	if strings.TrimSpace(worktreePath) == "" {
		return []protocol.RuleFileEntry{}
	}
	candidates := []struct {
		rel       string
		harnesses []string
	}{
		{"AGENTS.md", []string{"codex", "droid", "dsh"}},
		{"CLAUDE.md", []string{"claude"}},
		{".claude/CLAUDE.md", []string{"claude"}},
		{"GEMINI.md", []string{"antigravity"}},
		{".gemini/STYLE.md", []string{"antigravity"}},
	}
	var out []protocol.RuleFileEntry
	for _, c := range candidates {
		full := filepath.Join(worktreePath, filepath.FromSlash(c.rel))
		if st, err := os.Stat(full); err == nil && !st.IsDir() {
			out = append(out, protocol.RuleFileEntry{
				FileName:        filepath.Base(c.rel),
				RelPath:         c.rel,
				NativeHarnesses: c.harnesses,
			})
		}
	}
	return out
}

func sortedKeys(set map[string]bool) []string {
	if len(set) == 0 {
		return nil
	}
	out := make([]string, 0, len(set))
	for k := range set {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// InspectCapabilities discovers metadata-only MCP servers, skills, plugins, and rule files across harnesses.
func InspectCapabilities(worktreePath string) protocol.CapabilitiesReportPayload {
	home, _ := os.UserHomeDir()
	return InspectCapabilitiesWithHome(home, worktreePath)
}

// InspectCapabilitiesWithHome enables deterministic unit testing with a temporary home directory.
// Guarantees zero secret values (env values / HTTP headers) are included in the returned payload.
func InspectCapabilitiesWithHome(homeDir, worktreePath string) protocol.CapabilitiesReportPayload {
	discoveredMCPs := discoverAllLocalMCPs(homeDir, worktreePath)
	mcpEntries := make([]protocol.MCPServerCapabilityEntry, 0, len(discoveredMCPs))
	for _, srv := range discoveredMCPs {
		cmdBase := ""
		if srv.Command != "" {
			cmdBase = filepath.Base(srv.Command)
		}
		mcpEntries = append(mcpEntries, protocol.MCPServerCapabilityEntry{
			Name:              srv.Name,
			Transport:         srv.Transport,
			ConfiguredIn:      sortedHarnessList(srv.ConfiguredIn),
			CommandBase:       cmdBase,
			UrlHost:           extractURLHost(srv.URL),
			RequiredEnvKeys:   sortedKeys(srv.RequiredEnvKeys),
			MissingEnvKeys:    sortedKeys(srv.MissingEnvKeys),
			IsProjectScoped:   srv.IsProjectScoped,
			Portable:          srv.Portable,
			NonPortableReason: srv.NonPortableReason,
		})
	}
	sort.Slice(mcpEntries, func(i, j int) bool {
		return strings.ToLower(mcpEntries[i].Name) < strings.ToLower(mcpEntries[j].Name)
	})

	skills := ScanSkillCapabilitiesWithHome(homeDir, worktreePath)
	plugins := scanPluginsWithHome(homeDir)
	rules := scanRuleFiles(worktreePath)

	return protocol.CapabilitiesReportPayload{
		WorktreePath: worktreePath,
		McpServers:   mcpEntries,
		Skills:       skills,
		Plugins:      plugins,
		RuleFiles:    rules,
	}
}

// ResolveBridgedMCPConfigs resolves full local MCP server launch configs for requested names
// that are NOT already natively configured in targetHarness.
func ResolveBridgedMCPConfigs(worktreePath string, targetHarness protocol.HarnessKind, names []string) []ResolvedMCPServer {
	home, _ := os.UserHomeDir()
	return ResolveBridgedMCPConfigsWithHome(home, worktreePath, targetHarness, names)
}

// ResolveBridgedMCPConfigsWithHome is the testable counterpart accepting an explicit homeDir.
func ResolveBridgedMCPConfigsWithHome(homeDir, worktreePath string, targetHarness protocol.HarnessKind, names []string) []ResolvedMCPServer {
	if len(names) == 0 {
		return nil
	}
	all := discoverAllLocalMCPs(homeDir, worktreePath)
	targetKey := strings.ToLower(strings.TrimSpace(string(targetHarness)))
	seen := make(map[string]bool, len(names))
	var out []ResolvedMCPServer
	for _, rawName := range names {
		name := strings.TrimSpace(rawName)
		if isInternalCCAgentMCP(name) {
			continue
		}
		key := strings.ToLower(name)
		if seen[key] {
			continue
		}
		seen[key] = true
		srv, ok := all[key]
		if !ok || !srv.Portable {
			continue
		}
		if targetKey != "" && srv.ConfiguredIn[targetKey] {
			continue
		}
		out = append(out, *srv)
	}
	return out
}

const maxMirroredSkillBytes = 2 * 1024 * 1024 // 2MB cap per skill directory

func sanitizeSkillSlug(slug string) string {
	s := strings.TrimLeft(strings.TrimSpace(slug), "/$")
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	out := strings.Trim(b.String(), "._")
	return out
}

// MirrorSkillsToTaskScratch copies requested skill directories into `<worktree>/.agents/task/skills/<slug>/`
// while guaranteeing `.agents/task/` is excluded from git via `.git/info/exclude`.
func MirrorSkillsToTaskScratch(worktreePath string, slugs []string) ([]string, error) {
	home, _ := os.UserHomeDir()
	return MirrorSkillsToTaskScratchWithHome(home, worktreePath, slugs)
}

// MirrorSkillsToTaskScratchWithHome is the testable counterpart accepting an explicit homeDir.
func MirrorSkillsToTaskScratchWithHome(homeDir, worktreePath string, slugs []string) ([]string, error) {
	if strings.TrimSpace(worktreePath) == "" || len(slugs) == 0 {
		return nil, nil
	}
	_ = gitops.EnsureAgentsExclude(worktreePath)

	records := collectSkillRecordsWithHome(homeDir, worktreePath)
	bySlug := make(map[string]*discoveredSkillRecord, len(records))
	for _, rec := range records {
		bySlug[strings.ToLower(rec.slug)] = rec
		bySlug[strings.ToLower(strings.TrimLeft(rec.entry.Trigger, "/"))] = rec
		bySlug[strings.ToLower(rec.entry.Name)] = rec
	}

	var mirrored []string
	seen := make(map[string]bool, len(slugs))
	for _, rawSlug := range slugs {
		norm := strings.ToLower(strings.TrimLeft(strings.TrimSpace(rawSlug), "/$"))
		if norm == "" || seen[norm] {
			continue
		}
		seen[norm] = true
		rec, ok := bySlug[norm]
		if !ok || strings.TrimSpace(rec.entry.FilePath) == "" {
			continue
		}
		srcDir := filepath.Dir(rec.entry.FilePath)
		safeSlug := sanitizeSkillSlug(rec.slug)
		if safeSlug == "" {
			continue
		}
		dstDir := filepath.Join(worktreePath, ".agents", "task", "skills", safeSlug)
		if err := copySkillDirCapped(srcDir, dstDir, maxMirroredSkillBytes); err != nil {
			continue
		}
		mirrored = append(mirrored, fmt.Sprintf(".agents/task/skills/%s/SKILL.md", safeSlug))
	}
	sort.Strings(mirrored)
	return mirrored, nil
}

func copySkillDirCapped(srcDir, dstDir string, maxBytes int64) error {
	if err := os.MkdirAll(dstDir, 0o755); err != nil {
		return err
	}
	var copied int64
	return filepath.WalkDir(srcDir, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		rel, rerr := filepath.Rel(srcDir, path)
		if rerr != nil || rel == "." {
			return nil
		}
		base := d.Name()
		if d.IsDir() {
			if base == ".git" || base == "node_modules" || strings.HasPrefix(base, ".") {
				return filepath.SkipDir
			}
			return os.MkdirAll(filepath.Join(dstDir, rel), 0o755)
		}
		if strings.HasPrefix(base, ".") {
			return nil
		}
		info, ierr := d.Info()
		if ierr != nil || info.Size() > maxBytes || copied+info.Size() > maxBytes {
			return nil
		}
		dstPath := filepath.Join(dstDir, rel)
		if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
			return err
		}
		in, oerr := os.Open(path)
		if oerr != nil {
			return nil
		}
		defer func() { _ = in.Close() }()
		out, cerr := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if cerr != nil {
			return cerr
		}
		n, cpyErr := io.Copy(out, io.LimitReader(in, maxBytes-copied+1))
		_ = out.Close()
		if cpyErr != nil {
			return cpyErr
		}
		copied += n
		return nil
	})
}
