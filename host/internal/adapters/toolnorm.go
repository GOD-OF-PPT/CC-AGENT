package adapters

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/redact"
)

var (
	jsCmdRe  = regexp.MustCompile(`(?:cmd|command|CommandLine)\s*:\s*["'\x60]([^"'\x60\r\n]{2,200})["'\x60]`)
	jsPathRe = regexp.MustCompile(`(?:file_path|filePath|path|target_file)\s*:\s*["'\x60]([^"'\x60\r\n]{2,180})["'\x60]`)
	jsMcpRe  = regexp.MustCompile(`\b(mcp__[a-zA-Z0-9_]+)\b`)
)

func classifyToolCategory(name string) string {
	low := strings.ToLower(strings.TrimSpace(name))
	switch {
	case strings.Contains(low, "bash"), strings.Contains(low, "shell"), strings.Contains(low, "command"),
		strings.Contains(low, "exec"), strings.Contains(low, "terminal"), low == "execute":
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
	if len(s) <= max {
		return s
	}
	return s[:max] + "…"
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

// NormalizeCodexItem converts Codex app-server item/started or item/completed payloads
// into a CanonicalToolEventPayload. Returns ok=false for non-tool items (userMessage,
// agentMessage, reasoning) which are already emitted as message/reasoning events.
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
	switch lowType {
	case "", "usermessage", "user_message", "agentmessage", "agent_message", "reasoning", "message":
		return protocol.CanonicalToolEventPayload{}, false
	}

	callID := extractMapField(item, "id", "callId", "call_id")
	toolName := extractMapField(item, "tool", "name", "toolName")
	if toolName == "" {
		toolName = itemType
	}
	cmd := redact.String(extractMapField(item, "command", "parsedCmd", "cmd"))
	filePath := extractMapField(item, "filePath", "file_path", "path")
	output := redact.String(extractMapField(item, "aggregatedOutput", "output", "stdout", "result", "text"))

	var exitCode *int64
	if rawExit, ok := item["exitCode"].(float64); ok {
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
	if cmd == "" {
		if rawInput := extractMapField(item, "input", "arguments"); rawInput != "" {
			if m := jsCmdRe.FindStringSubmatch(rawInput); len(m) > 1 {
				cmd = redact.String(strings.TrimSpace(m[1]))
			} else if strings.Contains(rawInput, "mcp__codex_app__update_running_summary") {
				category = "other"
				summary = "更新运行进度摘要"
			} else if m := jsMcpRe.FindStringSubmatch(rawInput); len(m) > 1 {
				category = "mcp"
				summary = m[1]
			} else if m := jsPathRe.FindStringSubmatch(rawInput); len(m) > 1 && filePath == "" {
				filePath = strings.TrimSpace(m[1])
			}
		}
	}
	if cmd != "" {
		summary = truncateText(cmd, 140)
		category = "command"
	} else if filePath != "" {
		summary = truncateText(filePath, 140)
	} else if lowType == "imagegeneration" || lowType == "image_generation" {
		summary = "生成图像产物"
		if p := extractMapField(item, "savedPath"); p != "" {
			filePath = p
		}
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
	}, true
}

// NormalizeClaudeToolUse converts a Claude Code tool_use content block into CanonicalToolEventPayload.
func NormalizeClaudeToolUse(callID, name string, rawInput json.RawMessage) protocol.CanonicalToolEventPayload {
	var m map[string]any
	_ = json.Unmarshal(rawInput, &m)
	cmd := redact.String(extractMapField(m, "command", "cmd"))
	filePath := extractMapField(m, "file_path", "path", "target_file", "pattern")
	category := classifyToolCategory(name)
	summary := name
	if cmd != "" {
		summary = truncateText(cmd, 140)
		category = "command"
	} else if filePath != "" {
		summary = fmt.Sprintf("%s · %s", name, truncateText(filePath, 120))
	} else if q := extractMapField(m, "query", "pattern", "description"); q != "" {
		summary = fmt.Sprintf("%s · %s", name, truncateText(q, 120))
	}
	return protocol.CanonicalToolEventPayload{
		ToolName: name,
		Category: category,
		Summary:  summary,
		CallId:   callID,
		Command:  truncateText(cmd, 400),
		FilePath: filePath,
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
		toolName = strings.TrimSpace(u.Kind)
	}
	if toolName == "" {
		toolName = "tool"
	}

	inputMap := u.RawInput
	if len(inputMap) == 0 {
		inputMap = u.Args
	}
	cmd := redact.String(extractMapField(inputMap, "CommandLine", "command", "cmd"))
	filePath := extractMapField(inputMap, "file_path", "path", "Path", "TargetFile", "target_file")

	output := ""
	if len(u.RawOutput) > 0 && string(u.RawOutput) != "null" {
		output = redact.String(strings.Trim(string(u.RawOutput), `"`))
	} else if s, ok := u.Content.(string); ok {
		output = redact.String(s)
	}

	category := classifyToolCategory(toolName + " " + u.Kind)
	summary := strings.TrimSpace(u.Title)
	if summary == "" {
		if cmd != "" {
			summary = truncateText(cmd, 140)
		} else if filePath != "" {
			summary = fmt.Sprintf("%s · %s", toolName, truncateText(filePath, 120))
		} else {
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
