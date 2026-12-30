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

	// DeepSeek Harness (dsh-acp) generic tool_call (kind="other", real tool name in title) + content-array tool_call_update
	dshCall := NormalizeACPToolUpdate(json.RawMessage(`{"update":{"toolCallId":"dsh_1","title":"pwsh","kind":"other","status":"in_progress","rawInput":{"command":"git status -sb"}}}`))
	if dshCall.ToolName != "pwsh" || dshCall.Category != "command" || dshCall.Command != "git status -sb" || dshCall.Summary != "git status -sb" {
		t.Fatalf("unexpected dsh tool_call normalization: %+v", dshCall)
	}
	dshRes := NormalizeACPToolUpdate(json.RawMessage(`{"update":{"toolCallId":"dsh_1","status":"completed","content":[{"type":"content","content":{"type":"text","text":"## main\n M README.md"}}]}}`))
	if dshRes.CallId != "dsh_1" || dshRes.IsError || dshRes.OutputPreview != "## main\n M README.md" {
		t.Fatalf("unexpected dsh tool_call_update normalization: %+v", dshRes)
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

	normPs, ok := NormalizeCodexItem(json.RawMessage(`{"item":{"id":"call_js_ps","type":"customToolCall","name":"exec","input":"await tools.exec_command({ cmd: \"$p='C:/Users/KSG/.codex/recall'; Get-Item $p\" });"}}`))
	if !ok {
		t.Fatalf("expected PowerShell customToolCall to normalize")
	}
	wantPs := "$p='C:/Users/KSG/.codex/recall'; Get-Item $p"
	if normPs.Category != "command" || normPs.Command != wantPs || normPs.Summary != wantPs {
		t.Fatalf("expected full PowerShell command without inner-quote truncation, got %+v", normPs)
	}

	normSummary, ok := NormalizeCodexItem(json.RawMessage(`{"item":{"id":"call_js_2","type":"customToolCall","name":"exec","input":"await mcp__codex_app__update_running_summary({ text: \"checking\" });"}}`))
	if !ok || normSummary.Category != "phase" || normSummary.Summary != "checking" {
		t.Fatalf("expected phase running summary label 'checking', got %+v", normSummary)
	}

	normWaitThreads, ok := NormalizeCodexItem(json.RawMessage(`{"item":{"id":"call_js_3","type":"customToolCall","name":"exec","input":"await tools.mcp__codex_app__wait_threads({ targets: [] });"}}`))
	if !ok || normWaitThreads.Category != "wait" || normWaitThreads.Summary != "已等待聊天" {
		t.Fatalf("expected humanized wait_threads, got %+v", normWaitThreads)
	}

	normWaitCell, ok := NormalizeCodexItem(json.RawMessage(`{"item":{"id":"call_wait_1","type":"functionCall","name":"wait","arguments":"{\"cell_id\":\"1014\",\"yield_time_ms\":55000}"}}`))
	if !ok || normWaitCell.Category != "wait" || normWaitCell.Summary != "已等待聊天" {
		t.Fatalf("expected humanized wait cell_id, got %+v", normWaitCell)
	}

	normViewImg, ok := NormalizeCodexItem(json.RawMessage(`{"item":{"id":"call_js_img","type":"customToolCall","name":"exec","input":"await tools.view_image({ path: \"/Users/demo/.agents/task/design-v1.png\" });"}}`))
	if !ok || normViewImg.Category != "read" || normViewImg.Summary != "查看图片 · design-v1.png" || normViewImg.FilePath != "/Users/demo/.agents/task/design-v1.png" {
		t.Fatalf("expected humanized view_image, got %+v", normViewImg)
	}

	normStdinPoll, ok := NormalizeCodexItem(json.RawMessage(`{"item":{"id":"call_js_poll","type":"customToolCall","name":"exec","input":"await tools.write_stdin({ session_id: 42, chars: \"\" });"}}`))
	if !ok || normStdinPoll.Category != "wait" || normStdinPoll.Summary != "等待终端命令输出" {
		t.Fatalf("expected humanized write_stdin poll, got %+v", normStdinPoll)
	}

	normToolSearch, ok := NormalizeCodexItem(json.RawMessage(`{"item":{"id":"call_js_ts","type":"customToolCall","name":"exec","input":"console.log(ALL_TOOLS.filter(t => t.name.includes('image')));"}}`))
	if !ok || normToolSearch.Category != "search" || normToolSearch.Summary != "检索可用工具" {
		t.Fatalf("expected humanized ALL_TOOLS search, got %+v", normToolSearch)
	}

	normRtkPy, ok := NormalizeCodexItem(json.RawMessage(`{"item":{"id":"call_rtk_py","type":"commandExecution","command":"/opt/homebrew/bin/rtk proxy python3 - <<'PY'\nimport json\nprint(123)\nPY"}}`))
	if !ok || normRtkPy.Category != "command" || normRtkPy.Summary != "执行 Python 内联脚本" {
		t.Fatalf("expected humanized rtk python heredoc, got %+v", normRtkPy)
	}
}

func TestNormalizeStructuredClaudeAndCodexFileChange(t *testing.T) {
	// TodoWrite
	todoNorm := NormalizeClaudeToolUse("tu_todo", "TodoWrite", json.RawMessage(`{
		"todos": [
			{"content": "Step 1", "status": "completed"},
			{"content": "Step 2", "status": "in_progress", "activeForm": "Running step 2"},
			{"content": "Step 3", "status": "pending"}
		]
	}`))
	if todoNorm.Category != "plan" || len(todoNorm.Todos) != 3 || todoNorm.Summary != "更新任务清单 (1/3)" {
		t.Fatalf("unexpected TodoWrite norm: %+v", todoNorm)
	}
	if todoNorm.Todos[1].ActiveForm != "Running step 2" {
		t.Fatalf("expected activeForm preserved, got %+v", todoNorm.Todos[1])
	}

	// AskUserQuestion
	qNorm := NormalizeClaudeToolUse("tu_q", "AskUserQuestion", json.RawMessage(`{
		"questions": [
			{
				"header": "Database",
				"question": "Which engine should we use?",
				"multiSelect": false,
				"options": [
					{"label": "Postgres", "description": "Relational"},
					{"label": "SQLite", "description": "Embedded"}
				]
			}
		]
	}`))
	if qNorm.Category != "question" || len(qNorm.Questions) != 1 || qNorm.Summary != "Which engine should we use?" {
		t.Fatalf("unexpected AskUserQuestion norm: %+v", qNorm)
	}
	if len(qNorm.Questions[0].Options) != 2 || qNorm.Questions[0].Options[0].Label != "Postgres" {
		t.Fatalf("unexpected options: %+v", qNorm.Questions[0])
	}

	// ExitPlanMode
	planNorm := NormalizeClaudeToolUse("tu_plan", "ExitPlanMode", json.RawMessage(`{"plan": "# Migration Plan\n\n1. Step one\n2. Step two"}`))
	if planNorm.Category != "plan" || planNorm.Summary != "提交实施计划" || planNorm.PlanMarkdown == "" {
		t.Fatalf("unexpected ExitPlanMode norm: %+v", planNorm)
	}

	// Edit additions/deletions
	editNorm := NormalizeClaudeToolUse("tu_edit", "Edit", json.RawMessage(`{
		"file_path": "src/app.ts",
		"old_string": "const a = 1;\nconst b = 2;",
		"new_string": "const a = 10;\nconst b = 20;\nconst c = 30;"
	}`))
	if editNorm.Additions != 3 || editNorm.Deletions != 2 {
		t.Fatalf("expected +3/-2 for Edit, got +%d/-%d", editNorm.Additions, editNorm.Deletions)
	}

	// Write additions
	writeNorm := NormalizeClaudeToolUse("tu_write", "Write", json.RawMessage(`{
		"file_path": "src/new.ts",
		"content": "line1\nline2\n"
	}`))
	if writeNorm.Additions != 2 || writeNorm.Deletions != 0 {
		t.Fatalf("expected +2/-0 for Write, got +%d/-%d", writeNorm.Additions, writeNorm.Deletions)
	}

	// Codex fileChange diff stats
	fcNorm, ok := NormalizeCodexItem(json.RawMessage(`{
		"item": {
			"id": "fc_1",
			"type": "fileChange",
			"status": "completed",
			"changes": [
				{
					"path": "src/foo.ts",
					"diff": "--- a/src/foo.ts\n+++ b/src/foo.ts\n@@ -1,2 +1,3 @@\n-old1\n+new1\n+new2\n context"
				}
			]
		}
	}`))
	if !ok || fcNorm.Category != "edit" || fcNorm.FilePath != "src/foo.ts" || fcNorm.Additions != 2 || fcNorm.Deletions != 1 {
		t.Fatalf("unexpected codex fileChange norm: %+v", fcNorm)
	}

	// Codex AgentMessage with delivery="async" and questions (request_user_input_async)
	asyncNorm, ok := NormalizeCodexItem(json.RawMessage(`{
		"item": {
			"id": "call_5ce065",
			"type": "agentMessage",
			"delivery": "async",
			"questions": [
				{
					"title": "是否确认本轮[范围提案 v1](/tmp/scope.md)？",
					"options": ["确认 v1", "需要调整范围"]
				}
			]
		}
	}`))
	if !ok || asyncNorm.Category != "question" || asyncNorm.QuestionDelivery != "async" || len(asyncNorm.Questions) != 1 {
		t.Fatalf("unexpected codex async AgentMessage norm: ok=%v norm=%+v", ok, asyncNorm)
	}
	if asyncNorm.Questions[0].ID != `["request_user_input_async","call_5ce065",0]` || len(asyncNorm.Questions[0].Options) != 2 {
		t.Fatalf("unexpected async question item: %+v", asyncNorm.Questions[0])
	}
}
