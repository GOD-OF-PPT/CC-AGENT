package adapters

import (
	"encoding/json"
	"testing"
)

func TestNormalizeCodexItemSkipsDialogueAndNormalizesCommand(t *testing.T) {
	if _, ok := NormalizeCodexItem(json.RawMessage(`{"item":{"type":"userMessage","text":"hi"}}`)); ok {
		t.Fatalf("expected userMessage to be skipped")
	}
	if _, ok := NormalizeCodexItem(json.RawMessage(`{"item":{"type":"agentMessage","text":"hello"}}`)); ok {
		t.Fatalf("expected agentMessage to be skipped")
	}

	norm, ok := NormalizeCodexItem(json.RawMessage(`{"item":{"id":"call_1","type":"commandExecution","parsedCmd":"git status --short","aggregatedOutput":"M README.md","exitCode":0,"status":"completed"}}`))
	if !ok {
		t.Fatalf("expected commandExecution to normalize")
	}
	if norm.Category != "command" || norm.CallId != "call_1" || norm.Command != "git status --short" || norm.IsError {
		t.Fatalf("unexpected codex normalized payload: %+v", norm)
	}
	if norm.ExitCode == nil || *norm.ExitCode != 0 {
		t.Fatalf("expected exitCode 0, got %+v", norm.ExitCode)
	}
}

func TestNormalizeClaudeToolUseAndACPToolUpdate(t *testing.T) {
	cl := NormalizeClaudeToolUse("tu_1", "Read", json.RawMessage(`{"file_path":"src/index.ts"}`))
	if cl.Category != "read" || cl.FilePath != "src/index.ts" || cl.CallId != "tu_1" {
		t.Fatalf("unexpected claude normalized tool: %+v", cl)
	}

	acp := NormalizeACPToolUpdate(json.RawMessage(`{"update":{"toolCallId":"acp_1","name":"run_command","kind":"execute","status":"failed","rawInput":{"CommandLine":"npm test"},"rawOutput":"1 failing"}}`))
	if acp.Category != "command" || !acp.IsError || acp.Command != "npm test" || acp.CallId != "acp_1" {
		t.Fatalf("unexpected acp normalized tool: %+v", acp)
	}
}

func TestNormalizeCodexJSExecInput(t *testing.T) {
	norm, ok := NormalizeCodexItem(json.RawMessage(`{"item":{"id":"call_js_1","type":"customToolCall","name":"exec","input":"await codex.tools.exec_command({ cmd: \"git status -sb\" });"}}`))
	if !ok {
		t.Fatalf("expected customToolCall to normalize")
	}
	if norm.Category != "command" || norm.Command != "git status -sb" || norm.Summary != "git status -sb" {
		t.Fatalf("unexpected js exec normalization: %+v", norm)
	}

	normSummary, ok := NormalizeCodexItem(json.RawMessage(`{"item":{"id":"call_js_2","type":"customToolCall","name":"exec","input":"await mcp__codex_app__update_running_summary({ text: \"checking\" });"}}`))
	if !ok || normSummary.Summary != "更新运行进度摘要" {
		t.Fatalf("expected running summary label, got %+v", normSummary)
	}
}
