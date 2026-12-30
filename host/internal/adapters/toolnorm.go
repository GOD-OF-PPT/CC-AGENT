package adapters

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"

	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/redact"
)

const maxPlanMarkdownBytes = 16 * 1024

func countTextLines(s string) int64 {
	if s == "" {
		return 0
	}
	trimmed := strings.TrimSuffix(strings.ReplaceAll(s, "\r\n", "\n"), "\n")
	if trimmed == "" {
		return 0
	}
	return int64(strings.Count(trimmed, "\n") + 1)
}

func truncateUTF8Bytes(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	b := []byte(s)
	end := maxBytes
	for end > 0 && !utf8.RuneStart(b[end]) {
		end--
	}
	return string(b[:end])
}

func normalizeTodoStatus(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "completed", "done":
		return "completed"
	case "in_progress", "inprogress", "running", "active":
		return "in_progress"
	default:
		return "pending"
	}
}

func countDiffLineStats(diff string) (additions int64, deletions int64) {
	if diff == "" {
		return 0, 0
	}
	for _, line := range strings.Split(strings.ReplaceAll(diff, "\r\n", "\n"), "\n") {
		if strings.HasPrefix(line, "+") && !strings.HasPrefix(line, "+++") {
			additions++
		} else if strings.HasPrefix(line, "-") && !strings.HasPrefix(line, "---") {
			deletions++
		}
	}
	return additions, deletions
}

var (
	jsMcpRe   = regexp.MustCompile(`\b(mcp__[a-zA-Z0-9_]+)\b`)
	jsPropKey = regexp.MustCompile(`(?:^|[{,\s(])["']?([a-zA-Z0-9_]+)["']?\s*:\s*`)
)

func scanJSStringLiteral(src string, quoteIdx int, maxChars int) (string, int, bool) {
	if quoteIdx < 0 || quoteIdx >= len(src) {
		return "", quoteIdx, false
	}
	quote := src[quoteIdx]
	if quote != '"' && quote != '\'' && quote != '`' {
		return "", quoteIdx, false
	}
	var b strings.Builder
	limit := len(src)
	if quoteIdx+1+maxChars < limit {
		limit = quoteIdx + 1 + maxChars
	}
	for i := quoteIdx + 1; i < limit; i++ {
		ch := src[i]
		if ch == '\\' && i+1 < limit {
			next := src[i+1]
			switch next {
			case 'n':
				b.WriteByte('\n')
			case 'r':
				// drop CR
			case 't':
				b.WriteByte('\t')
			default:
				b.WriteByte(next)
			}
			i++
			continue
		}
		if ch == quote {
			return b.String(), i, true
		}
		b.WriteByte(ch)
	}
	return "", quoteIdx, false
}

func extractJSQuotedProp(src string, keys ...string) string {
	if src == "" || len(keys) == 0 {
		return ""
	}
	keySet := make(map[string]struct{}, len(keys))
	for _, k := range keys {
		keySet[k] = struct{}{}
	}
	matches := jsPropKey.FindAllStringSubmatchIndex(src, -1)
	for _, loc := range matches {
		if len(loc) < 4 {
			continue
		}
		key := src[loc[2]:loc[3]]
		if _, ok := keySet[key]; !ok {
			continue
		}
		valStart := loc[1]
		if valStart >= len(src) {
			continue
		}
		if val, _, ok := scanJSStringLiteral(src, valStart, 8000); ok {
			if trimmed := strings.TrimSpace(val); trimmed != "" {
				return trimmed
			}
		}
	}
	return ""
}

func extractJSStringArrayFirstTwo(src string, key string) (string, string) {
	if src == "" || key == "" {
		return "", ""
	}
	matches := jsPropKey.FindAllStringSubmatchIndex(src, -1)
	for _, loc := range matches {
		if len(loc) < 4 || src[loc[2]:loc[3]] != key {
			continue
		}
		i := loc[1]
		if i >= len(src) || src[i] != '[' {
			continue
		}
		i++
		var found []string
		limit := len(src)
		if i+1000 < limit {
			limit = i + 1000
		}
		for i < limit && len(found) < 2 {
			ch := src[i]
			if ch == ']' {
				break
			}
			if ch == '"' || ch == '\'' || ch == '`' {
				val, endIdx, ok := scanJSStringLiteral(src, i, 300)
				if !ok {
					break
				}
				if trimmed := strings.TrimSpace(val); trimmed != "" {
					found = append(found, trimmed)
				}
				i = endIdx + 1
				continue
			}
			i++
		}
		if len(found) == 1 {
			return found[0], ""
		}
		if len(found) >= 2 {
			return found[0], found[1]
		}
	}
	return "", ""
}

func baseFileNameShort(p string) string {
	cleaned := strings.TrimSpace(strings.ReplaceAll(p, "\\", "/"))
	cleaned = strings.TrimRight(cleaned, "/")
	if idx := strings.LastIndexByte(cleaned, '/'); idx >= 0 && idx+1 < len(cleaned) {
		return cleaned[idx+1:]
	}
	return cleaned
}

func humanizeShellCommandSummary(cmd string) (category, summary string) {
	trimmed := strings.TrimSpace(cmd)
	if trimmed == "" {
		return "command", ""
	}
	// Strip leading `rtk proxy ` / `/opt/homebrew/bin/rtk proxy ` wrapper
	fields := strings.Fields(trimmed)
	if len(fields) >= 3 && strings.EqualFold(baseFileNameShort(fields[0]), "rtk") && strings.EqualFold(fields[1], "proxy") {
		idx := strings.Index(trimmed, fields[1])
		if idx >= 0 {
			trimmed = strings.TrimSpace(trimmed[idx+len(fields[1]):])
			fields = strings.Fields(trimmed)
		}
	}
	firstBin := ""
	if len(fields) > 0 {
		firstBin = strings.ToLower(baseFileNameShort(fields[0]))
	}
	hasHeredoc := strings.Contains(trimmed, "<<")
	if hasHeredoc {
		switch {
		case strings.HasPrefix(firstBin, "python"):
			return "command", "执行 Python 内联脚本"
		case firstBin == "node" || firstBin == "tsx" || firstBin == "ts-node":
			return "command", "执行 Node.js 内联脚本"
		case isShellBinary(firstBin):
			if strings.Contains(trimmed, "python3 - <<") || strings.Contains(trimmed, "python - <<") {
				return "command", "执行 Python 内联脚本"
			}
			if strings.Contains(trimmed, "node - <<") {
				return "command", "执行 Node.js 内联脚本"
			}
		}
	}
	return "command", collapseSingleLineCommand(trimmed, 140)
}

func humanizeCodexJSReplScript(rawInput string) (category, summary, filePath string, ok bool) {
	trimmed := strings.TrimSpace(rawInput)
	if trimmed == "" {
		return "", "", "", false
	}
	if strings.Contains(trimmed, "view_image") {
		p := extractJSQuotedProp(trimmed, "path", "file_path", "filePath", "image_path")
		if p != "" {
			return "read", "查看图片 · " + truncateText(baseFileNameShort(p), 80), p, true
		}
		return "read", "查看图片", "", true
	}
	if strings.Contains(trimmed, "write_stdin") {
		chars := extractJSQuotedProp(trimmed, "chars", "input")
		if chars == "" {
			return "wait", "等待终端命令输出", "", true
		}
		return "command", "向终端发送输入", "", true
	}
	if strings.Contains(trimmed, "ALL_TOOLS") || strings.Contains(trimmed, "tool_search") || strings.Contains(trimmed, "ToolSearch") {
		return "search", "检索可用工具", "", true
	}
	if strings.Contains(trimmed, `load("write")`) || strings.Contains(trimmed, `load('write')`) || strings.Contains(trimmed, "writeFileSync") || strings.Contains(trimmed, "fs.writeFile") {
		p := extractJSQuotedProp(trimmed, "path", "file_path", "filePath", "file")
		if p != "" {
			return "edit", "写入文件 · " + truncateText(baseFileNameShort(p), 80), p, true
		}
		return "edit", "执行 JS 文件写入脚本", "", true
	}
	if strings.Contains(trimmed, `load("bat")`) || strings.Contains(trimmed, `load('bat')`) || strings.Contains(trimmed, "readFileSync") || strings.Contains(trimmed, "fs.readFile") {
		p := extractJSQuotedProp(trimmed, "path", "file_path", "filePath", "file")
		if p != "" {
			return "read", "读取文件 · " + truncateText(baseFileNameShort(p), 80), p, true
		}
		return "read", "执行 JS 文件读取脚本", "", true
	}
	return "", "", "", false
}

func collapseSingleLineCommand(cmd string, maxRunes int) string {
	fields := strings.Fields(strings.ReplaceAll(cmd, "\r\n", "\n"))
	single := strings.Join(fields, " ")
	return truncateText(single, maxRunes)
}

func unwrapCodexCommand(item map[string]any) string {
	if rawParsed, ok := item["parsed_cmd"]; ok {
		if s := unwrapParsedCmd(rawParsed); s != "" {
			return s
		}
	}
	if rawParsed, ok := item["parsedCmd"]; ok {
		if s := unwrapParsedCmd(rawParsed); s != "" {
			return s
		}
	}
	if rawCmd, ok := item["command"]; ok {
		switch v := rawCmd.(type) {
		case string:
			if trimmed := strings.TrimSpace(v); trimmed != "" {
				return trimmed
			}
		case []any:
			parts := make([]string, 0, len(v))
			for _, elem := range v {
				s := fmt.Sprintf("%v", elem)
				if s != "" {
					parts = append(parts, s)
				}
			}
			if len(parts) >= 3 && isShellBinary(parts[0]) {
				for i := 1; i < len(parts)-1; i++ {
					flag := strings.ToLower(parts[i])
					if flag == "-c" || flag == "-lc" || flag == "-ic" || flag == "-command" || flag == "/c" || flag == "/k" {
						return strings.TrimSpace(strings.Join(parts[i+1:], " "))
					}
				}
			}
			if len(parts) > 0 {
				return strings.TrimSpace(strings.Join(parts, " "))
			}
		}
	}
	return extractMapField(item, "cmd")
}

func isShellBinary(bin string) bool {
	low := strings.ToLower(strings.TrimSpace(bin))
	low = strings.TrimSuffix(low, ".exe")
	if idx := strings.LastIndexAny(low, `/\`); idx >= 0 {
		low = low[idx+1:]
	}
	switch low {
	case "sh", "bash", "zsh", "fish", "pwsh", "powershell", "cmd":
		return true
	default:
		return false
	}
}

func unwrapParsedCmd(raw any) string {
	switch v := raw.(type) {
	case string:
		return strings.TrimSpace(v)
	case map[string]any:
		return strings.TrimSpace(extractMapField(v, "cmd", "command"))
	case []any:
		parts := make([]string, 0, len(v))
		for _, elem := range v {
			switch item := elem.(type) {
			case string:
				if t := strings.TrimSpace(item); t != "" {
					parts = append(parts, t)
				}
			case map[string]any:
				if t := strings.TrimSpace(extractMapField(item, "cmd", "command")); t != "" {
					parts = append(parts, t)
				}
			}
		}
		return strings.Join(parts, " && ")
	default:
		return ""
	}
}

func humanizeCodexToolName(rawName string, argsMap map[string]any, rawInput string) (category, summary, outputPreview string, ok bool) {
	low := strings.ToLower(strings.TrimSpace(rawName))
	shortName := strings.TrimPrefix(low, "mcp__codex_app__")
	shortName = strings.TrimPrefix(shortName, "codex_app.")
	shortName = strings.TrimPrefix(shortName, "codex_app:")

	switch shortName {
	case "update_running_summary":
		var active, completed string
		if argsMap != nil {
			if rawLabels, exists := argsMap["labels"].([]any); exists {
				var strs []string
				for _, l := range rawLabels {
					if s, ok := l.(string); ok && strings.TrimSpace(s) != "" {
						strs = append(strs, strings.TrimSpace(s))
					}
				}
				if len(strs) > 0 {
					active = strs[0]
					if len(strs) > 1 {
						completed = strs[1]
					}
				}
			}
			if active == "" {
				active = extractMapField(argsMap, "summary", "text", "label")
			}
		}
		if active == "" && strings.Contains(rawInput, "update_running_summary") {
			idx := strings.Index(rawInput, "update_running_summary")
			slice := rawInput[idx:]
			if len(slice) > 600 {
				slice = slice[:600]
			}
			active, completed = extractJSStringArrayFirstTwo(slice, "labels")
			if active == "" {
				active = extractJSQuotedProp(slice, "summary", "text", "label")
			}
		}
		if active == "" {
			active = "更新运行进度摘要"
		}
		outPrev := ""
		if completed != "" && completed != active {
			outPrev = redact.String(completed)
		}
		return "phase", redact.String(active), outPrev, true

	case "wait_threads", "wait_agent":
		return "wait", "已等待聊天", "", true

	case "wait":
		hasCell := false
		if argsMap != nil {
			if _, ok1 := argsMap["cell_id"]; ok1 {
				hasCell = true
			}
			if _, ok2 := argsMap["yield_time_ms"]; ok2 {
				hasCell = true
			}
			if _, ok3 := argsMap["session_id"]; ok3 {
				hasCell = true
			}
		}
		if hasCell || strings.Contains(rawInput, "cell_id") || strings.Contains(rawInput, "yield_time_ms") {
			return "wait", "已等待聊天", "", true
		}

	case "sleep":
		return "wait", "已等待", "", true

	case "send_message_to_thread", "send_message", "followup_task", "send_input":
		target := ""
		if argsMap != nil {
			target = extractMapField(argsMap, "target", "agent", "task_name", "name")
		}
		if target != "" && len(target) <= 60 && !strings.Contains(target, " ") {
			return "collab", "已向子会话发送消息 · " + strings.TrimPrefix(target, "/root/"), "", true
		}
		return "collab", "已向子会话发送消息", "", true

	case "spawn_agent", "create_thread":
		label := ""
		if argsMap != nil {
			label = extractMapField(argsMap, "task_name", "title", "name")
		}
		if label != "" {
			return "collab", "已创建子会话 · " + truncateText(label, 60), "", true
		}
		return "collab", "已创建子会话", "", true

	case "interrupt_agent":
		return "collab", "已中断子会话", "", true
	case "close_agent":
		return "collab", "已关闭子会话", "", true
	case "read_thread":
		return "read", "已读取子会话", "", true
	case "list_threads", "list_archived_threads", "list_agents":
		return "read", "已查看会话列表", "", true
	case "handoff_thread", "get_handoff_status":
		return "collab", "已请求会话交接", "", true
	case "list_projects":
		return "read", "已查看项目列表", "", true
	}
	return "", "", "", false
}

func classifyToolCategory(name string) string {
	low := strings.ToLower(strings.TrimSpace(name))
	switch {
	case strings.Contains(low, "bash"), strings.Contains(low, "pwsh"), strings.Contains(low, "shell"),
		strings.Contains(low, "command"), strings.Contains(low, "exec"), strings.Contains(low, "terminal"),
		low == "execute":
		return "command"
	case strings.Contains(low, "read"), strings.Contains(low, "view"), strings.Contains(low, "cat"),
		strings.Contains(low, "list"), strings.Contains(low, "ls"):
		return "read"
	case strings.Contains(low, "write"), strings.Contains(low, "edit"), strings.Contains(low, "patch"),
		strings.Contains(low, "replace"), strings.Contains(low, "create"), strings.Contains(low, "delete"):
		return "edit"
	case strings.Contains(low, "search"), strings.Contains(low, "grep"), strings.Contains(low, "find"),
		strings.Contains(low, "glob"), strings.Contains(low, "web"):
		return "search"
	case strings.HasPrefix(low, "mcp_") || strings.Contains(low, "mcp"):
		return "mcp"
	default:
		return "other"
	}
}

func truncateText(s string, max int) string {
	s = strings.TrimSpace(s)
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	return string(runes[:max]) + "…"
}

func extractMapField(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			switch val := v.(type) {
			case string:
				if strings.TrimSpace(val) != "" {
					return strings.TrimSpace(val)
				}
			case []any:
				parts := make([]string, 0, len(val))
				for _, item := range val {
					parts = append(parts, fmt.Sprintf("%v", item))
				}
				joined := strings.TrimSpace(strings.Join(parts, " "))
				if joined != "" {
					return joined
				}
			}
		}
	}
	return ""
}

// ParseQuestionItems extracts normalized ToolQuestionItem entries from Claude AskUserQuestion,
// Codex item/tool/requestUserInput, or Codex request_user_input_async question arrays.
func ParseQuestionItems(raw any, asyncCallID string) []protocol.ToolQuestionItem {
	rawQs, ok := raw.([]any)
	if !ok || len(rawQs) == 0 {
		return nil
	}
	questions := make([]protocol.ToolQuestionItem, 0, len(rawQs))
	for idx, item := range rawQs {
		qm, ok := item.(map[string]any)
		if !ok {
			continue
		}
		qText := extractMapField(qm, "question", "prompt", "title", "text")
		if qText == "" {
			continue
		}
		qID := extractMapField(qm, "id")
		if qID == "" && asyncCallID != "" {
			if encoded, err := json.Marshal([]any{"request_user_input_async", asyncCallID, idx}); err == nil {
				qID = string(encoded)
			}
		}
		multi, _ := qm["multiSelect"].(bool)
		if !multi {
			multi, _ = qm["multi_select"].(bool)
		}
		var isOther *bool
		if v, ok := qm["isOther"].(bool); ok {
			b := v
			isOther = &b
		} else if v, ok := qm["is_other"].(bool); ok {
			b := v
			isOther = &b
		}
		isSecret, _ := qm["isSecret"].(bool)
		if !isSecret {
			isSecret, _ = qm["is_secret"].(bool)
		}
		opts := make([]protocol.ToolQuestionOption, 0)
		if rawOpts, ok := qm["options"].([]any); ok {
			for _, optItem := range rawOpts {
				switch ov := optItem.(type) {
				case string:
					lbl := strings.TrimSpace(ov)
					if lbl != "" {
						opts = append(opts, protocol.ToolQuestionOption{Label: redact.String(lbl)})
					}
				case map[string]any:
					lbl := extractMapField(ov, "label", "title", "value")
					if lbl == "" {
						continue
					}
					opts = append(opts, protocol.ToolQuestionOption{
						Label:       redact.String(lbl),
						Description: redact.String(extractMapField(ov, "description")),
					})
				}
			}
		}
		questions = append(questions, protocol.ToolQuestionItem{
			ID:          qID,
			Question:    redact.String(qText),
			Header:      redact.String(extractMapField(qm, "header")),
			MultiSelect: multi,
			IsOther:     isOther,
			IsSecret:    isSecret,
			Options:     opts,
		})
	}
	if len(questions) == 0 {
		return nil
	}
	return questions
}

// NormalizeCodexItem converts Codex app-server item/started or item/completed payloads
// into a CanonicalToolEventPayload. Returns ok=false for non-tool items (userMessage,
// agentMessage without async questions, reasoning) which are already emitted as message/reasoning events.
func NormalizeCodexItem(raw json.RawMessage) (protocol.CanonicalToolEventPayload, bool) {
	var env struct {
		Item map[string]any `json:"item"`
	}
	if json.Unmarshal(raw, &env) != nil || env.Item == nil {
		return protocol.CanonicalToolEventPayload{}, false
	}
	item := env.Item
	itemType := strings.TrimSpace(extractMapField(item, "type"))
	lowType := strings.ToLower(itemType)
	callID := extractMapField(item, "id", "callId", "call_id")

	// Codex async non-blocking question delivery (`AgentMessage { delivery: "async", questions: [...] }`)
	if lowType == "agentmessage" || lowType == "agent_message" {
		delivery := strings.ToLower(extractMapField(item, "delivery"))
		if delivery == "async" {
			if qs := ParseQuestionItems(item["questions"], callID); len(qs) > 0 {
				return protocol.CanonicalToolEventPayload{
					ToolName:         "request_user_input_async",
					Category:         "question",
					Summary:          truncateText(qs[0].Question, 120),
					CallId:           callID,
					Questions:        qs,
					QuestionDelivery: "async",
				}, true
			}
		}
		return protocol.CanonicalToolEventPayload{}, false
	}

	switch lowType {
	case "", "usermessage", "user_message", "reasoning", "message":
		return protocol.CanonicalToolEventPayload{}, false
	}

	toolName := extractMapField(item, "tool", "name", "toolName")
	if toolName == "" {
		toolName = itemType
	}
	lowToolName := strings.ToLower(strings.TrimSpace(toolName))
	rawInput := extractMapField(item, "input", "arguments")
	var argsMap map[string]any
	if rawArgsMap, ok := item["arguments"].(map[string]any); ok {
		argsMap = rawArgsMap
	} else if rawInput != "" && strings.HasPrefix(strings.TrimSpace(rawInput), "{") {
		_ = json.Unmarshal([]byte(rawInput), &argsMap)
	}

	// Structured user question tool calls (`request_user_input`, `request_user_input_async`, `AskUserQuestion`)
	if lowToolName == "request_user_input" ||
		lowToolName == "request_user_input_async" ||
		lowToolName == "askuserquestion" ||
		lowToolName == "ask_user_question" ||
		lowToolName == "item/tool/requestuserinput" {
		isAsync := lowToolName == "request_user_input_async"
		asyncID := ""
		if isAsync {
			asyncID = callID
		}
		var qs []protocol.ToolQuestionItem
		if argsMap != nil {
			qs = ParseQuestionItems(argsMap["questions"], asyncID)
		}
		if len(qs) == 0 {
			qs = ParseQuestionItems(item["questions"], asyncID)
		}
		if len(qs) > 0 {
			delivery := "blocking"
			if isAsync {
				delivery = "async"
			}
			return protocol.CanonicalToolEventPayload{
				ToolName:         toolName,
				Category:         "question",
				Summary:          truncateText(qs[0].Question, 120),
				CallId:           callID,
				Questions:        qs,
				QuestionDelivery: delivery,
			}, true
		}
	}

	cmd := redact.String(unwrapCodexCommand(item))
	filePath := extractMapField(item, "filePath", "file_path", "path")
	output := redact.String(extractMapField(item, "aggregatedOutput", "aggregated_output", "output", "stdout", "result", "text"))

	var exitCode *int64
	if rawExit, ok := item["exitCode"].(float64); ok {
		v := int64(rawExit)
		exitCode = &v
	} else if rawExit, ok := item["exit_code"].(float64); ok {
		v := int64(rawExit)
		exitCode = &v
	}
	isErr := false
	if status := strings.ToLower(extractMapField(item, "status")); status == "failed" || status == "error" || status == "declined" {
		isErr = true
	}
	if exitCode != nil && *exitCode != 0 {
		isErr = true
	}

	category := classifyToolCategory(toolName)
	summary := toolName
	if hCat, hSum, hOut, hOk := humanizeCodexToolName(toolName, argsMap, rawInput); hOk {
		category = hCat
		summary = hSum
		if hCat == "phase" && hOut != "" {
			output = hOut
		} else if hCat == "wait" && !isErr {
			output = ""
		}
	} else if cmd == "" && rawInput != "" {
		if extractedCmd := extractJSQuotedProp(rawInput, "cmd", "command", "CommandLine"); extractedCmd != "" {
			cmd = redact.String(extractedCmd)
		} else if jsCat, jsSum, jsPath, jsOk := humanizeCodexJSReplScript(rawInput); jsOk {
			category = jsCat
			summary = jsSum
			if jsPath != "" && filePath == "" {
				filePath = jsPath
			}
			if jsCat == "wait" && !isErr {
				output = ""
			}
		} else {
			mcpMatches := jsMcpRe.FindAllStringSubmatch(rawInput, -1)
			var primaryMcp string
			for _, m := range mcpMatches {
				if len(m) > 1 && m[1] != "mcp__codex_app__update_running_summary" {
					primaryMcp = m[1]
					break
				}
			}
			if primaryMcp != "" {
				if hCat, hSum, hOut, hOk := humanizeCodexToolName(primaryMcp, argsMap, rawInput); hOk {
					category = hCat
					summary = hSum
					if hCat == "wait" && !isErr {
						output = ""
					} else if hOut != "" {
						output = hOut
					}
				} else {
					category = "mcp"
					summary = primaryMcp
				}
			} else if strings.Contains(rawInput, "mcp__codex_app__update_running_summary") {
				if hCat, hSum, hOut, hOk := humanizeCodexToolName("mcp__codex_app__update_running_summary", argsMap, rawInput); hOk {
					category = hCat
					summary = hSum
					if hOut != "" {
						output = hOut
					}
				}
			} else if extractedPath := extractJSQuotedProp(rawInput, "file_path", "filePath", "path", "target_file"); extractedPath != "" && filePath == "" {
				filePath = extractedPath
			} else if lowToolName == "exec" || lowType == "customtoolcall" {
				category = "command"
				summary = "执行内置 JS 脚本"
			}
		}
	}
	var additions int64
	var deletions int64
	if lowType == "filechange" || lowType == "file_change" {
		category = "edit"
		if rawChanges, ok := item["changes"].([]any); ok {
			for _, entry := range rawChanges {
				cm, ok := entry.(map[string]any)
				if !ok {
					continue
				}
				if filePath == "" {
					if p := extractMapField(cm, "path", "filePath", "file_path"); p != "" {
						filePath = p
					}
				}
				if diffStr := extractMapField(cm, "unified_diff", "diff", "patch"); diffStr != "" {
					a, d := countDiffLineStats(diffStr)
					additions += a
					deletions += d
				}
			}
		} else if rawChangesMap, ok := item["changes"].(map[string]any); ok {
			for p, rawEntry := range rawChangesMap {
				if filePath == "" && strings.TrimSpace(p) != "" {
					filePath = strings.TrimSpace(p)
				}
				if cm, ok := rawEntry.(map[string]any); ok {
					if diffStr := extractMapField(cm, "unified_diff", "diff", "patch"); diffStr != "" {
						a, d := countDiffLineStats(diffStr)
						additions += a
						deletions += d
					} else if strings.ToLower(extractMapField(cm, "type")) == "add" {
						if c := extractMapField(cm, "content"); c != "" {
							additions += countTextLines(c)
						}
					}
				}
			}
		}
		if additions == 0 && deletions == 0 {
			if diffStr := extractMapField(item, "unified_diff", "diff", "patch"); diffStr != "" {
				additions, deletions = countDiffLineStats(diffStr)
			}
		}
	}

	if cmd != "" {
		cmdCat, cmdSum := humanizeShellCommandSummary(cmd)
		summary = cmdSum
		category = cmdCat
	} else if filePath != "" && category != "phase" && category != "wait" && summary == toolName {
		summary = truncateText(filePath, 140)
	} else if lowType == "imagegeneration" || lowType == "image_generation" {
		summary = "生成图像产物"
		if p := extractMapField(item, "savedPath"); p != "" {
			filePath = p
		}
	} else if (lowToolName == "exec" || lowType == "customtoolcall") && strings.EqualFold(strings.TrimSpace(summary), "exec") {
		summary = "执行内置 JS 脚本"
		category = "command"
	}

	if category == "wait" && !isErr {
		output = ""
	}

	return protocol.CanonicalToolEventPayload{
		ToolName:      toolName,
		Category:      category,
		Summary:       summary,
		CallId:        callID,
		Command:       truncateText(cmd, 400),
		FilePath:      filePath,
		OutputPreview: truncateText(output, 800),
		ExitCode:      exitCode,
		IsError:       isErr,
		Additions:     additions,
		Deletions:     deletions,
	}, true
}

// NormalizeClaudeToolUse converts a Claude Code tool_use content block into CanonicalToolEventPayload.
func NormalizeClaudeToolUse(callID, name string, rawInput json.RawMessage) protocol.CanonicalToolEventPayload {
	var m map[string]any
	_ = json.Unmarshal(rawInput, &m)

	trimmedName := strings.TrimSpace(name)
	lowName := strings.ToLower(trimmedName)

	// TodoWrite structured task checklist
	if lowName == "todowrite" || lowName == "todo_write" {
		var todos []protocol.ToolTodoItem
		doneCount := 0
		if rawTodos, ok := m["todos"].([]any); ok {
			limit := len(rawTodos)
			if limit > 50 {
				limit = 50
			}
			for _, item := range rawTodos[:limit] {
				tm, ok := item.(map[string]any)
				if !ok {
					continue
				}
				content := extractMapField(tm, "content", "step", "title")
				if content == "" {
					continue
				}
				status := normalizeTodoStatus(extractMapField(tm, "status"))
				if status == "completed" {
					doneCount++
				}
				todos = append(todos, protocol.ToolTodoItem{
					Content:    redact.String(content),
					Status:     status,
					ActiveForm: redact.String(extractMapField(tm, "activeForm", "active_form")),
				})
			}
		}
		return protocol.CanonicalToolEventPayload{
			ToolName: trimmedName,
			Category: "plan",
			Summary:  fmt.Sprintf("更新任务清单 (%d/%d)", doneCount, len(todos)),
			CallId:   callID,
			Todos:    todos,
		}
	}

	// AskUserQuestion / request_user_input structured interactive questions
	if lowName == "askuserquestion" ||
		lowName == "ask_user_question" ||
		lowName == "request_user_input" ||
		lowName == "request_user_input_async" {
		asyncID := ""
		delivery := "blocking"
		if lowName == "request_user_input_async" {
			asyncID = callID
			delivery = "async"
		}
		questions := ParseQuestionItems(m["questions"], asyncID)
		summary := "等待回答问题"
		if len(questions) > 0 {
			summary = truncateText(questions[0].Question, 120)
		}
		return protocol.CanonicalToolEventPayload{
			ToolName:         trimmedName,
			Category:         "question",
			Summary:          summary,
			CallId:           callID,
			Questions:        questions,
			QuestionDelivery: delivery,
		}
	}

	// ExitPlanMode proposed implementation plan
	if lowName == "exitplanmode" || lowName == "exit_plan_mode" {
		planMd := redact.String(extractMapField(m, "plan", "planMarkdown", "plan_markdown"))
		planMd = truncateUTF8Bytes(planMd, maxPlanMarkdownBytes)
		return protocol.CanonicalToolEventPayload{
			ToolName:     trimmedName,
			Category:     "plan",
			Summary:      "提交实施计划",
			CallId:       callID,
			PlanMarkdown: planMd,
		}
	}

	cmd := redact.String(extractMapField(m, "command", "cmd"))
	filePath := extractMapField(m, "file_path", "path", "target_file", "pattern")
	category := classifyToolCategory(trimmedName)
	summary := trimmedName
	if cmd != "" {
		summary = truncateText(cmd, 140)
		category = "command"
	} else if filePath != "" {
		summary = fmt.Sprintf("%s · %s", trimmedName, truncateText(filePath, 120))
	} else if q := extractMapField(m, "query", "pattern", "description"); q != "" {
		summary = fmt.Sprintf("%s · %s", trimmedName, truncateText(q, 120))
	}

	var additions int64
	var deletions int64
	switch lowName {
	case "edit":
		if newStr, ok := m["new_string"].(string); ok {
			additions = countTextLines(newStr)
		}
		if oldStr, ok := m["old_string"].(string); ok {
			deletions = countTextLines(oldStr)
		}
	case "multiedit", "multi_edit":
		if rawEdits, ok := m["edits"].([]any); ok {
			for _, ed := range rawEdits {
				em, ok := ed.(map[string]any)
				if !ok {
					continue
				}
				if newStr, ok := em["new_string"].(string); ok {
					additions += countTextLines(newStr)
				}
				if oldStr, ok := em["old_string"].(string); ok {
					deletions += countTextLines(oldStr)
				}
			}
		}
	case "write":
		if contentStr, ok := m["content"].(string); ok {
			additions = countTextLines(contentStr)
		}
	}

	return protocol.CanonicalToolEventPayload{
		ToolName:  trimmedName,
		Category:  category,
		Summary:   summary,
		CallId:    callID,
		Command:   truncateText(cmd, 400),
		FilePath:  filePath,
		Additions: additions,
		Deletions: deletions,
	}
}

// NormalizeACPToolUpdate converts an ACP session/update (tool_call / tool_call_update) into CanonicalToolEventPayload.
func NormalizeACPToolUpdate(raw json.RawMessage) protocol.CanonicalToolEventPayload {
	var env struct {
		Update struct {
			ToolCallID string          `json:"toolCallId"`
			Name       string          `json:"name"`
			Title      string          `json:"title"`
			Kind       string          `json:"kind"`
			Status     string          `json:"status"`
			Args       map[string]any  `json:"args"`
			RawInput   map[string]any  `json:"rawInput"`
			RawOutput  json.RawMessage `json:"rawOutput"`
			Content    any             `json:"content"`
		} `json:"update"`
	}
	_ = json.Unmarshal(raw, &env)
	u := env.Update
	toolName := strings.TrimSpace(u.Name)
	if toolName == "" {
		k := strings.TrimSpace(u.Kind)
		if k != "" && !strings.EqualFold(k, "other") {
			toolName = k
		} else if t := strings.TrimSpace(u.Title); t != "" {
			toolName = t
		} else {
			toolName = k
		}
	}
	if toolName == "" {
		toolName = "tool"
	}

	inputMap := u.RawInput
	if len(inputMap) == 0 {
		inputMap = u.Args
	}
	cmd := redact.String(extractMapField(inputMap, "CommandLine", "command", "cmd", "script"))
	filePath := extractMapField(inputMap, "file_path", "path", "Path", "TargetFile", "target_file", "filePath")

	output := ""
	if len(u.RawOutput) > 0 && string(u.RawOutput) != "null" {
		output = redact.String(strings.Trim(string(u.RawOutput), `"`))
	} else if s, ok := u.Content.(string); ok {
		output = redact.String(s)
	} else if arr, ok := u.Content.([]any); ok {
		var parts []string
		for _, item := range arr {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			if txt, ok := m["text"].(string); ok && strings.TrimSpace(txt) != "" {
				parts = append(parts, txt)
				continue
			}
			if nested, ok := m["content"].(map[string]any); ok {
				if txt, ok := nested["text"].(string); ok && strings.TrimSpace(txt) != "" {
					parts = append(parts, txt)
				}
			}
		}
		if len(parts) > 0 {
			output = redact.String(strings.Join(parts, "\n"))
		}
	}

	category := classifyToolCategory(toolName + " " + u.Kind)
	summary := strings.TrimSpace(u.Title)
	if summary == "" || strings.EqualFold(summary, toolName) {
		if cmd != "" {
			summary = truncateText(cmd, 140)
		} else if filePath != "" {
			summary = fmt.Sprintf("%s · %s", toolName, truncateText(filePath, 120))
		} else if summary == "" {
			summary = toolName
		}
	}

	statusLow := strings.ToLower(strings.TrimSpace(u.Status))
	isErr := statusLow == "failed" || statusLow == "error" || statusLow == "cancelled"

	return protocol.CanonicalToolEventPayload{
		ToolName:      toolName,
		Category:      category,
		Summary:       truncateText(redact.String(summary), 160),
		CallId:        u.ToolCallID,
		Command:       truncateText(cmd, 400),
		FilePath:      filePath,
		OutputPreview: truncateText(output, 800),
		IsError:       isErr,
	}
}
