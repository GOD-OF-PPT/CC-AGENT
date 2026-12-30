package policy

import (
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"unicode"

	"cc-agent/host/internal/adapters"
	"cc-agent/host/internal/guard"
	"cc-agent/host/internal/protocol"
)

const gitGlobalFlagsRe = `(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|--(?:git-dir|work-tree|namespace|super-prefix|config-env)(?:=(?:"[^"]*"|'[^']*'|\S+)|\s+(?:"[^"]*"|'[^']*'|\S+))|--(?:bare|no-pager|paginate|no-replace-objects|literal-pathspecs|glob-pathspecs|noglob-pathspecs|icase-pathspecs)|-[pP]))*`

var (
	reDestructiveDelete = regexp.MustCompile(`(?i)(\brm\s+(?:-\S+\s+)*(?:-[a-z]*[rf][a-z]*\b|--(?:recursive|force)\b)|\bgit` + gitGlobalFlagsRe + `\s+reset\s+--hard\b|\bgit` + gitGlobalFlagsRe + `\s+clean\s+-[a-z]*f|\bremove-item\b.*(-recurse|-force)|\brmdir\s+/s\b|\bdel\s+/[sqf])`)
	reGitPush           = regexp.MustCompile(`(?i)\bgit` + gitGlobalFlagsRe + `\s+push\b`)
	reNetworkInstall    = regexp.MustCompile(`(?i)((curl|wget)\b[^|]*\|\s*(sh|bash|zsh|pwsh|powershell)|\b(npm|pnpm|yarn)\s+(i|install|add)\s+(-g|--global)\b|\bpip3?\s+install\b|\bbrew\s+install\b|\bapt(-get)?\s+install\b|\bplaywright\s+install\b|\b(choco|winget)\s+install\b)`)
	reSystemConfig      = regexp.MustCompile(`(?i)(\bsudo\b|\blaunchctl\b|\bsystemctl\b|\bsc\.exe\b|\breg\s+(add|delete)\b|/etc/|/Library/Launch|C:\\Windows\\System32)`)
	reEnvDumpCmd        = regexp.MustCompile(`(?i)(?:^|[;&|]\s*)(?:(?:[/\\]\S*[/\\])?printenv\b|(?:[/\\]\S*[/\\])?env(?:\s+(?:-0|--null)\b|\s*(?:$|[|;&>]))|(?:get-childitem|gci|dir|ls)\s+env:)`)
)

// Evaluate applies the unified 4-tier permission matrix plus non-overridable
// FR-HOST-06 power guard, FR-PRM-03 high-risk classification, and FR-PRM-04 safe allowlist.
func Evaluate(
	level protocol.PermissionLevel,
	worktreeRoot string,
	safeCommands []string,
	toolName string,
	commandText string,
	targetPath string,
) adapters.PolicyDecision {
	cmd := strings.TrimSpace(commandText)
	path := strings.TrimSpace(targetPath)

	// Layer 0: Non-overridable power/shutdown guard (applies even in full_auto!)
	if cmd != "" {
		if dec := guard.CheckCommand(cmd); !dec.Allowed {
			return adapters.PolicyDecision{
				Action:   "deny",
				Category: "power_guard",
				Reason:   dec.Reason,
			}
		}
	}

	// Layer 0.5: Interactive user-question tools MUST always suspend for user input,
	// regardless of permission level (never auto-allow with empty answers and never deny in read_only).
	if isInteractiveQuestionTool(toolName) {
		return adapters.PolicyDecision{
			Action:   "ask",
			Category: "user_question",
			Reason:   "agent requested interactive user input",
		}
	}

	// Layer 0.75: CC-AGENT built-in cloud MCP orchestration & supervisor tools are authenticated,
	// audited, and plan-approval gated on Cloud; allow them even in read_only supervisor/planner sessions
	// without relaxing local filesystem/shell write protections.
	if isCCAgentControlTool(toolName) {
		return adapters.PolicyDecision{
			Action:   "allow",
			Category: "cc_agent_mcp",
			Reason:   "audited cc_agent cloud MCP orchestration tool",
		}
	}

	// Layer 1: High-risk operation classification (FR-PRM-03)
	highRiskCat, highRiskReason := classifyHighRisk(worktreeRoot, toolName, cmd, path)

	// Layer 2: Project safe-command allowlist (FR-PRM-04)
	isSafeAllowlisted := cmd != "" && matchesAllowlist(cmd, safeCommands)

	// Layer 3: 4-tier matrix (FR-PRM-01)
	switch level {
	case protocol.PermissionLevelReadOnly:
		if isReadOnlyTool(toolName, cmd) && highRiskCat == "" {
			return adapters.PolicyDecision{Action: "allow", Category: "read_only_safe"}
		}
		return adapters.PolicyDecision{
			Action:   "deny",
			Category: "read_only",
			Reason:   "writes and command execution are blocked in read_only mode",
		}

	case protocol.PermissionLevelApproveWrites:
		if isReadOnlyTool(toolName, cmd) && highRiskCat == "" {
			return adapters.PolicyDecision{Action: "allow", Category: "read_only_safe"}
		}
		if isSafeAllowlisted && highRiskCat == "" {
			return adapters.PolicyDecision{Action: "allow", Category: "safe_allowlist"}
		}
		cat := highRiskCat
		reason := highRiskReason
		if cat == "" {
			cat = "write_or_exec"
			reason = "approve_writes mode requires confirmation for writes and shell commands"
		}
		return adapters.PolicyDecision{Action: "ask", Category: cat, Reason: reason}

	case protocol.PermissionLevelAutoInWorktree:
		if highRiskCat != "" {
			return adapters.PolicyDecision{Action: "ask", Category: highRiskCat, Reason: highRiskReason}
		}
		return adapters.PolicyDecision{Action: "allow", Category: "worktree_auto"}

	case protocol.PermissionLevelFullAuto:
		return adapters.PolicyDecision{Action: "allow", Category: "full_auto"}

	default:
		if highRiskCat != "" {
			return adapters.PolicyDecision{Action: "ask", Category: highRiskCat, Reason: highRiskReason}
		}
		return adapters.PolicyDecision{Action: "allow", Category: "worktree_auto"}
	}
}

func classifyHighRisk(worktreeRoot, toolName, cmd, targetPath string) (string, string) {
	if targetPath != "" {
		if isSensitiveSecretPath(targetPath) {
			return "sensitive_read", "accessing secret or credential file requires explicit approval"
		}
		symlinkCandidate := targetPath
		if !filepath.IsAbs(symlinkCandidate) && worktreeRoot != "" {
			symlinkCandidate = filepath.Join(worktreeRoot, symlinkCandidate)
		}
		resolved := resolvePathWithAncestors(symlinkCandidate)
		if resolved != symlinkCandidate && isSensitiveSecretPath(resolved) {
			return "sensitive_read", "accessing secret or credential file via symlink requires explicit approval"
		}
	}
	if targetPath != "" && worktreeRoot != "" {
		if !isInsideDir(worktreeRoot, targetPath) {
			if !(isReadOnlyTool(toolName, cmd) && isKnownReadOnlySkillOrConfigPath(targetPath)) {
				return "out_of_worktree", "target path escapes task worktree boundary"
			}
		}
	}
	if cmd == "" {
		return "", ""
	}
	if reGitPush.MatchString(cmd) {
		return "git_push", "pushing to remote repository requires explicit approval"
	}
	if reDestructiveDelete.MatchString(cmd) {
		return "destructive_delete", "destructive delete/reset command requires explicit approval"
	}
	if reNetworkInstall.MatchString(cmd) {
		return "network_install", "network package or binary installation requires explicit approval"
	}
	if reSystemConfig.MatchString(cmd) {
		return "system_config", "system-level configuration or privileged command requires explicit approval"
	}
	if commandAccessesSensitiveSecret(cmd) {
		return "sensitive_read", "command accesses secret or credential file/environment and requires explicit approval"
	}
	return "", ""
}

func isSensitiveSecretPath(candidate string) bool {
	trimmed := strings.TrimSpace(candidate)
	if trimmed == "" {
		return false
	}
	norm := strings.ToLower(path.Clean(strings.ReplaceAll(trimmed, "\\", "/")))
	base := path.Base(norm)
	if base == ".env" || (strings.HasPrefix(base, ".env.") &&
		base != ".env.example" && base != ".env.sample" && base != ".env.template") {
		return true
	}
	if base == "remote-connection.txt" || base == "id_rsa" || base == "id_ed25519" ||
		base == "id_ecdsa" || base == "id_dsa" ||
		base == ".netrc" || base == ".npmrc" || base == ".pypirc" ||
		base == ".git-credentials" || base == ".claude.json" ||
		base == ".vault-token" || base == ".dockercfg" ||
		base == "secrets.json" || base == "secrets.yaml" || base == "secrets.yml" || base == "secrets.toml" {
		return true
	}
	if strings.HasPrefix(norm, "/proc/") && base == "environ" {
		return true
	}
	if strings.HasSuffix(base, ".pem") || strings.HasSuffix(base, ".key") ||
		strings.HasSuffix(base, ".p12") || strings.HasSuffix(base, ".pfx") ||
		strings.HasSuffix(base, ".kubeconfig") {
		return true
	}
	for _, marker := range []string{
		"/.ssh/",
		"/.gnupg/",
		"/.aws/credentials",
		"/.kube/config",
		"/.docker/config.json",
		"/.codex/auth.json",
		"/.claude/.credentials.json",
		"/.gemini/oauth_creds.json",
		"/.config/gh/hosts.yml",
		"/.factory/auth",
		"/.cc-agent/host.json",
	} {
		if strings.Contains(norm, marker) || strings.HasPrefix(norm, strings.TrimPrefix(marker, "/")) {
			return true
		}
	}
	return false
}

func isCommandSecretDelimiter(r rune) bool {
	if unicode.IsSpace(r) {
		return true
	}
	switch r {
	case '|', '&', ';', '<', '>', '(', ')', '[', ']', '{', '}', ',', '"', '\'', '`':
		return true
	default:
		return false
	}
}

func commandAccessesSensitiveSecret(cmd string) bool {
	if reEnvDumpCmd.MatchString(cmd) {
		return true
	}
	for _, rawTok := range strings.FieldsFunc(cmd, isCommandSecretDelimiter) {
		tok := strings.TrimLeft(rawTok, "@")
		if tok == "" {
			continue
		}
		if isSensitiveSecretPath(tok) {
			return true
		}
		if eqIdx := strings.IndexByte(tok, '='); eqIdx > 0 && eqIdx+1 < len(tok) {
			val := strings.TrimLeft(tok[eqIdx+1:], "@")
			if isSensitiveSecretPath(val) {
				return true
			}
		}
	}
	return false
}

func matchesAllowlist(cmd string, allowlist []string) bool {
	trimmed := strings.TrimSpace(cmd)
	if trimmed == "" || len(allowlist) == 0 {
		return false
	}
	if strings.Contains(trimmed, "`") ||
		strings.Contains(trimmed, "$(") ||
		strings.ContainsAny(trimmed, "|><\n\r") {
		return false
	}
	normalized := strings.ReplaceAll(trimmed, "&&", ";")
	if strings.Contains(normalized, "&") {
		return false
	}
	segments := strings.Split(normalized, ";")
	if len(segments) == 0 {
		return false
	}
	for _, rawSeg := range segments {
		seg := strings.ToLower(strings.TrimSpace(rawSeg))
		if seg == "" {
			return false
		}
		matched := false
		for _, entry := range allowlist {
			e := strings.ToLower(strings.TrimSpace(entry))
			if e == "" {
				continue
			}
			if seg == e || strings.HasPrefix(seg, e+" ") || strings.HasPrefix(seg, e+"\t") {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	return true
}

func isInteractiveQuestionTool(toolName string) bool {
	switch strings.ToLower(strings.TrimSpace(toolName)) {
	case "askuserquestion", "ask_user", "askuser", "request_user_input", "item/tool/requestuserinput":
		return true
	default:
		return false
	}
}

var knownCCAgentMCPTools = map[string]bool{
	"list_agents":               true,
	"list_hosts":                true,
	"submit_plan":               true,
	"create_task":               true,
	"dispatch":                  true,
	"list_external_sessions":    true,
	"takeover_external_session": true,
	"send_task_message":         true,
	"wait_result":               true,
	"get_diff":                  true,
	"get_artifact":              true,
	"ask_human":                 true,
	"generate_image":            true,
	"edit_image":                true,
	"post_note":                 true,
	"request_changes":           true,
	"pause_task":                true,
	"escalate":                  true,
	"approve_milestone":         true,
	"create_schedule":           true,
	"list_schedules":            true,
	"delete_schedule":           true,
	"whoami_task":               true,
	"list_tasks":                true,
	"read_task_context":         true,
	"send_session_message":      true,
	"run_acceptance_check":      true,
	"request_task_acceptance":   true,
	"submit_acceptance_verdict": true,
	"update_goal_progress":      true,
	"inspect_learning_signals":  true,
	"list_learnings":            true,
	"record_learning":           true,
	"manage_learning":           true,
	"consume_learning_episodes": true,
	"report_issue_to_resident":  true,
}

func isCCAgentControlTool(toolName string) bool {
	low := strings.ToLower(strings.TrimSpace(toolName))
	if low == "" {
		return false
	}
	if strings.HasPrefix(low, "mcp tool ") {
		name := strings.TrimSpace(strings.TrimPrefix(low, "mcp tool "))
		if knownCCAgentMCPTools[name] {
			return true
		}
	}
	return strings.HasPrefix(low, "mcp__cc_agent__") ||
		strings.HasPrefix(low, "mcp__cc-agent__") ||
		strings.HasPrefix(low, "mcp_cc_agent_") ||
		strings.HasPrefix(low, "mcp_cc-agent_") ||
		strings.HasPrefix(low, "mcp(cc_agent/") ||
		strings.HasPrefix(low, "mcp(cc-agent/") ||
		strings.HasPrefix(low, "mcp(cc_agent:") ||
		strings.HasPrefix(low, "mcp(cc-agent:") ||
		strings.HasPrefix(low, "cc_agent___") ||
		strings.HasPrefix(low, "cc-agent___") ||
		strings.HasPrefix(low, "[mcp] cc_agent:") ||
		strings.HasPrefix(low, "[mcp] cc-agent:") ||
		strings.HasPrefix(low, "cc_agent:") ||
		strings.HasPrefix(low, "cc_agent/") ||
		strings.HasPrefix(low, "cc-agent:") ||
		strings.HasPrefix(low, "cc-agent/")
}

func hasGitOutputFlag(lowCmd string) bool {
	for _, f := range strings.Fields(lowCmd) {
		if f == "--output" || strings.HasPrefix(f, "--output=") {
			return true
		}
	}
	return false
}

func isReadOnlyTool(toolName, cmd string) bool {
	lowTool := strings.ToLower(strings.TrimSpace(toolName))
	switch lowTool {
	case "read", "glob", "grep", "ls", "view_file", "read_file", "read_text_file", "fs/read_text_file", "list_dir", "search_files":
		return true
	}
	if cmd == "" {
		return false
	}
	lowCmd := strings.ToLower(strings.TrimSpace(cmd))
	if strings.ContainsAny(lowCmd, "|&;><`$\n\r") {
		return false
	}
	for _, prefix := range []string{"git status", "git diff", "git log", "ls", "pwd", "cat"} {
		if prefix == "cat" {
			if strings.HasPrefix(lowCmd, "cat ") || strings.HasPrefix(lowCmd, "cat\t") {
				return true
			}
			continue
		}
		if lowCmd == prefix || strings.HasPrefix(lowCmd, prefix+" ") || strings.HasPrefix(lowCmd, prefix+"\t") {
			if (prefix == "git diff" || prefix == "git log") && hasGitOutputFlag(lowCmd) {
				return false
			}
			return true
		}
	}
	return false
}

func isKnownReadOnlySkillOrConfigPath(targetPath string) bool {
	norm := strings.ToLower(filepath.ToSlash(filepath.Clean(targetPath)))
	for _, marker := range []string{
		"/.agents/skills/",
		"/.codex/skills/",
		"/.claude/skills/",
		"/.factory/skills/",
		"/.gemini/config/skills/",
		"/.gemini/config/plugins/",
		"/.gemini/antigravity/builtin/skills/",
		"/.gemini/antigravity/skills/",
		"/.dsh/skills/",
	} {
		if strings.Contains(norm, marker) {
			return true
		}
	}
	return false
}

func resolvePathWithAncestors(p string) string {
	cleaned := filepath.Clean(p)
	if resolved, err := filepath.EvalSymlinks(cleaned); err == nil {
		return resolved
	}
	cur := cleaned
	var suffix []string
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return cleaned
		}
		suffix = append(suffix, filepath.Base(cur))
		cur = parent
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			for i := len(suffix) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, suffix[i])
			}
			return filepath.Clean(resolved)
		}
	}
}

func isInsideDir(root, candidate string) bool {
	absRoot, err1 := filepath.Abs(root)
	if err1 != nil {
		return false
	}
	target := candidate
	if !filepath.IsAbs(target) {
		target = filepath.Join(absRoot, target)
	}
	absTarget, err2 := filepath.Abs(target)
	if err2 != nil {
		return false
	}
	realRoot := resolvePathWithAncestors(absRoot)
	realTarget := resolvePathWithAncestors(absTarget)
	rel, err := filepath.Rel(realRoot, realTarget)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}
