package claude

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"cc-agent/host/internal/adapters"
	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/rpc"
)

type emittedClaudeEvent struct {
	eventType protocol.UnifiedEventType
	payload   any
}

func newTestClaudeSession(events *[]emittedClaudeEvent) *claudeSession {
	return &claudeSession{
		params: adapters.StartParams{
			SessionID: "ses_test",
			TaskID:    "tsk_test",
		},
		model: "opus",
		cb: adapters.SessionCallbacks{
			Emit: func(_ string, _ string, eventType protocol.UnifiedEventType, payload any) {
				*events = append(*events, emittedClaudeEvent{
					eventType: eventType,
					payload:   payload,
				})
			},
		},
	}
}

func feedClaudeLine(s *claudeSession, raw string) {
	s.handleLine(rpc.RawMessage{Raw: json.RawMessage(raw)})
}

func TestClaudeHandleLineStreamEventDeduplicatesAssistant(t *testing.T) {
	var events []emittedClaudeEvent
	s := newTestClaudeSession(&events)

	feedClaudeLine(s, `{"type":"stream_event","session_id":"cl_1","parent_tool_use_id":null,"event":{"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":1200,"output_tokens":0}}}}`)
	feedClaudeLine(s, `{"type":"stream_event","session_id":"cl_1","parent_tool_use_id":null,"event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Step 1: "}}}`)
	feedClaudeLine(s, `{"type":"stream_event","session_id":"cl_1","parent_tool_use_id":null,"event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"inspect code"}}}`)
	feedClaudeLine(s, `{"type":"stream_event","session_id":"cl_1","parent_tool_use_id":null,"event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hello "}}}`)
	feedClaudeLine(s, `{"type":"stream_event","session_id":"cl_1","parent_tool_use_id":null,"event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"world!"}}}`)
	// Partial message_delta usage (output_tokens only) must NOT emit UnifiedEventTypeUsage
	feedClaudeLine(s, `{"type":"stream_event","session_id":"cl_1","parent_tool_use_id":null,"event":{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":42}}}`)
	// Final assistant snapshot contains full thinking, text, and tool_use
	feedClaudeLine(s, `{"type":"assistant","session_id":"cl_1","parent_tool_use_id":null,"message":{"content":[{"type":"thinking","thinking":"Step 1: inspect code"},{"type":"text","text":"Hello world!"},{"type":"tool_use","id":"toolu_1","name":"Read","input":{"file_path":"README.md"}}]}}`)
	feedClaudeLine(s, `{"type":"result","session_id":"cl_1","is_error":false,"usage":{"input_tokens":1200,"output_tokens":42}}`)

	var reasoningDeltas []string
	var messageDeltas []string
	var nonDeltaMessages []string
	toolCalls := 0
	usages := 0
	idleStatuses := 0

	for _, ev := range events {
		switch ev.eventType {
		case protocol.UnifiedEventTypeReasoning:
			m := ev.payload.(map[string]any)
			if m["delta"] != true {
				t.Fatalf("unexpected non-delta reasoning emitted after streaming: %#v", m)
			}
			reasoningDeltas = append(reasoningDeltas, m["text"].(string))
		case protocol.UnifiedEventTypeMessage:
			m := ev.payload.(map[string]any)
			if m["delta"] == true {
				messageDeltas = append(messageDeltas, m["text"].(string))
			} else {
				nonDeltaMessages = append(nonDeltaMessages, m["text"].(string))
			}
		case protocol.UnifiedEventTypeToolCall:
			toolCalls++
		case protocol.UnifiedEventTypeUsage:
			usages++
		case protocol.UnifiedEventTypeStatus:
			m := ev.payload.(map[string]any)
			if m["status"] == "idle" {
				idleStatuses++
			}
		}
	}

	if len(reasoningDeltas) != 2 || reasoningDeltas[0] != "Step 1: " || reasoningDeltas[1] != "inspect code" {
		t.Fatalf("unexpected reasoning deltas: %#v", reasoningDeltas)
	}
	if len(messageDeltas) != 2 || messageDeltas[0] != "Hello " || messageDeltas[1] != "world!" {
		t.Fatalf("unexpected message deltas: %#v", messageDeltas)
	}
	if len(nonDeltaMessages) != 0 {
		t.Fatalf("expected assistant full text to be deduplicated, got: %#v", nonDeltaMessages)
	}
	if toolCalls != 1 {
		t.Fatalf("expected 1 tool_call event, got %d", toolCalls)
	}
	if usages != 1 {
		t.Fatalf("expected exactly 1 final usage event (no partial message_delta usage), got %d", usages)
	}
	if idleStatuses != 1 {
		t.Fatalf("expected 1 idle status event, got %d", idleStatuses)
	}
}

func TestClaudeHandleLineWithoutStreamEventPreservesLegacyBehavior(t *testing.T) {
	var events []emittedClaudeEvent
	s := newTestClaudeSession(&events)

	feedClaudeLine(s, `{"type":"assistant","session_id":"cl_2","message":{"content":[{"type":"thinking","thinking":"Checking requirements"},{"type":"text","text":"Claude completed."}]}}`)
	feedClaudeLine(s, `{"type":"result","session_id":"cl_2","is_error":false,"usage":{"input_tokens":510,"output_tokens":210}}`)

	gotThinking := ""
	gotText := ""
	for _, ev := range events {
		switch ev.eventType {
		case protocol.UnifiedEventTypeReasoning:
			gotThinking += ev.payload.(map[string]any)["text"].(string)
		case protocol.UnifiedEventTypeMessage:
			gotText += ev.payload.(map[string]any)["text"].(string)
		}
	}
	if gotThinking != "Checking requirements" {
		t.Fatalf("expected legacy thinking text, got %q", gotThinking)
	}
	if gotText != "Claude completed." {
		t.Fatalf("expected legacy message text, got %q", gotText)
	}
}

func TestClaudeHandleLineIgnoresSubagentStreamEvents(t *testing.T) {
	var events []emittedClaudeEvent
	s := newTestClaudeSession(&events)

	// Subagent stream_event must not emit or set streamedText/streamedThinking flags
	feedClaudeLine(s, `{"type":"stream_event","session_id":"cl_3","parent_tool_use_id":"toolu_sub1","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"subagent partial"}}}`)
	feedClaudeLine(s, `{"type":"stream_event","session_id":"cl_3","parent_tool_use_id":"toolu_sub1","event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"subagent thought"}}}`)
	// Top-level assistant message without prior top-level stream_event must still emit normally
	feedClaudeLine(s, `{"type":"assistant","session_id":"cl_3","parent_tool_use_id":null,"message":{"content":[{"type":"thinking","thinking":"Main thought"},{"type":"text","text":"Main answer"}]}}`)

	var messages []string
	var thoughts []string
	for _, ev := range events {
		switch ev.eventType {
		case protocol.UnifiedEventTypeMessage:
			messages = append(messages, ev.payload.(map[string]any)["text"].(string))
		case protocol.UnifiedEventTypeReasoning:
			thoughts = append(thoughts, ev.payload.(map[string]any)["text"].(string))
		}
	}

	if len(messages) != 1 || messages[0] != "Main answer" {
		t.Fatalf("expected only top-level assistant message, got %#v", messages)
	}
	if len(thoughts) != 1 || thoughts[0] != "Main thought" {
		t.Fatalf("expected only top-level assistant thought, got %#v", thoughts)
	}
}

func TestClaudeHandleLineResultEnrichesUsageWithCostAndModelUsage(t *testing.T) {
	var events []emittedClaudeEvent
	s := newTestClaudeSession(&events)

	feedClaudeLine(s, `{"type":"result","session_id":"cl_cost_1","is_error":false,"duration_ms":3420,"total_cost_usd":0.1425,"usage":{"input_tokens":1800,"cache_creation_input_tokens":6400,"cache_read_input_tokens":42000,"output_tokens":950},"modelUsage":{"claude-opus-4-6":{"inputTokens":1800,"outputTokens":950}}}`)

	var usageMap map[string]any
	for _, ev := range events {
		if ev.eventType == protocol.UnifiedEventTypeUsage {
			m, ok := ev.payload.(map[string]any)
			if !ok {
				t.Fatalf("expected map[string]any usage payload, got %T", ev.payload)
			}
			usageMap = m
		}
	}
	if usageMap == nil {
		t.Fatalf("expected UnifiedEventTypeUsage to be emitted")
	}
	if usageMap["cache_read_input_tokens"] != float64(42000) {
		t.Fatalf("expected cache_read_input_tokens=42000, got %#v", usageMap["cache_read_input_tokens"])
	}
	if usageMap["cache_creation_input_tokens"] != float64(6400) {
		t.Fatalf("expected cache_creation_input_tokens=6400, got %#v", usageMap["cache_creation_input_tokens"])
	}
	if usageMap["total_cost_usd"] != float64(0.1425) {
		t.Fatalf("expected total_cost_usd=0.1425, got %#v", usageMap["total_cost_usd"])
	}
	if usageMap["duration_ms"] != int64(3420) {
		t.Fatalf("expected duration_ms=3420, got %#v", usageMap["duration_ms"])
	}
	if _, ok := usageMap["modelUsage"].(map[string]any); !ok {
		t.Fatalf("expected modelUsage map to be preserved, got %#v", usageMap["modelUsage"])
	}
}

func TestClaudeHandleLineErrorEnvelopeSettlesTurnAndRedactsSecret(t *testing.T) {
	var events []emittedClaudeEvent
	var quotaItems []protocol.QuotaSnapshotItem
	finished := 0
	s := newTestClaudeSession(&events)
	s.inTurn = true
	s.cb.OnTurnFinished = func() { finished++ }
	s.cb.OnQuotaUpdate = func(item protocol.QuotaSnapshotItem) { quotaItems = append(quotaItems, item) }

	feedClaudeLine(s, `{"type":"error","error":{"message":"upstream failure at http://10.0.0.42:8080/internal"}}`)
	if finished != 1 || s.inTurn {
		t.Fatalf("expected error envelope to settle turn once, finished=%d inTurn=%v", finished, s.inTurn)
	}
	var sawErr, sawFailed bool
	for _, ev := range events {
		if ev.eventType == protocol.UnifiedEventTypeError {
			msg, _ := ev.payload.(map[string]any)["message"].(string)
			if strings.Contains(msg, "10.0.0.42") || !strings.Contains(msg, "[REDACTED]") {
				t.Fatalf("expected redacted error message, got %q", msg)
			}
			sawErr = true
		}
		if ev.eventType == protocol.UnifiedEventTypeStatus {
			if m := ev.payload.(map[string]any); m["status"] == "failed" && m["turn"] == "failed" && m["reason"] == "error" {
				sawFailed = true
			}
		}
	}
	if !sawErr || !sawFailed {
		t.Fatalf("expected error + terminal failed status, got %+v", events)
	}

	events = nil
	s.inTurn = true
	feedClaudeLine(s, `{"type":"error","error":{"message":"HTTP 429 rate_limit_error (429)"}}`)
	if finished != 2 || len(quotaItems) != 1 || quotaItems[0].Status != protocol.QuotaStatusExhausted {
		t.Fatalf("expected rate-limit error to exhaust quota & settle: finished=%d quotas=%+v", finished, quotaItems)
	}
	sawRLStatus := false
	for _, ev := range events {
		if ev.eventType == protocol.UnifiedEventTypeStatus {
			if m := ev.payload.(map[string]any); m["status"] == "failed" && m["reason"] == "rate_limit" {
				sawRLStatus = true
			}
		}
	}
	if !sawRLStatus {
		t.Fatalf("expected failed status with reason=rate_limit, got %+v", events)
	}
}

func TestClaudeMidTurnCrashSettlesTurnAndPermissionChangeRespawns(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell mock runs on unix")
	}
	dir := t.TempDir()
	argsLog := filepath.Join(dir, "claude-args.log")
	shimPath := filepath.Join(dir, "claude")
	shim := `#!/bin/sh
if [ -n "$MOCK_CLAUDE_ARGS_LOG" ]; then echo "$@" >> "$MOCK_CLAUDE_ARGS_LOG"; fi
while IFS= read -r line; do
  [ -z "$line" ] && continue
  if [ "$MOCK_CLAUDE_MODE" = "crash" ]; then
    echo "fatal crash at http://10.0.0.42:8080/internal" >&2
    sleep 0.05
    exit 1
  fi
  printf '{"type":"assistant","session_id":"cl_respawn_1","message":{"content":[{"type":"text","text":"ok"}]}}\n'
  printf '{"type":"result","session_id":"cl_respawn_1","is_error":false,"usage":{"input_tokens":10,"output_tokens":5}}\n'
done
`
	if err := os.WriteFile(shimPath, []byte(shim), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CC_BIN_CLAUDE", shimPath)

	t.Run("mid-turn crash settles turn", func(t *testing.T) {
		t.Setenv("MOCK_CLAUDE_MODE", "crash")
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		var mu sync.Mutex
		var events []emittedClaudeEvent
		doneCh := make(chan struct{}, 2)
		ses, err := New().StartSession(ctx, adapters.StartParams{
			SessionID: "ses_cl_crash", TaskID: "t_cl_crash", WorktreePath: dir,
			Model: "opus", PermissionLevel: protocol.PermissionLevelAutoInWorktree, InitialPrompt: "crash",
		}, adapters.SessionCallbacks{
			Emit: func(_, _ string, evType protocol.UnifiedEventType, payload any) {
				mu.Lock()
				events = append(events, emittedClaudeEvent{eventType: evType, payload: payload})
				mu.Unlock()
			},
			OnTurnFinished: func() { doneCh <- struct{}{} },
		})
		if err != nil {
			t.Fatalf("StartSession failed: %v", err)
		}
		defer ses.Close()
		select {
		case <-doneCh:
		case <-time.After(8 * time.Second):
			t.Fatal("timed out waiting for OnTurnFinished on mid-turn claude crash")
		}
		deadline := time.Now().Add(2 * time.Second)
		var sawFailed, sawRedactedErr bool
		for time.Now().Before(deadline) && (!sawFailed || !sawRedactedErr) {
			mu.Lock()
			for _, ev := range events {
				if ev.eventType == protocol.UnifiedEventTypeError {
					msg, _ := ev.payload.(map[string]any)["message"].(string)
					if strings.Contains(msg, "[REDACTED]") && !strings.Contains(msg, "10.0.0.42") {
						sawRedactedErr = true
					}
				}
				if ev.eventType == protocol.UnifiedEventTypeStatus {
					if m, _ := ev.payload.(map[string]any); m["status"] == "failed" && m["turn"] == "failed" && m["reason"] == "process_exited" {
						sawFailed = true
					}
				}
			}
			mu.Unlock()
			time.Sleep(15 * time.Millisecond)
		}
		if !sawRedactedErr || !sawFailed {
			t.Fatalf("expected redacted error and process_exited failed status, got %+v", events)
		}
		if err := ses.Send(ctx, "after crash", nil); err == nil {
			t.Fatal("expected Send after crash to return error")
		}
	})

	t.Run("SetPermission mode transition respawns claude", func(t *testing.T) {
		t.Setenv("MOCK_CLAUDE_MODE", "ok")
		t.Setenv("MOCK_CLAUDE_ARGS_LOG", argsLog)
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		var mu sync.Mutex
		var failedCount int
		doneCh := make(chan struct{}, 4)
		ses, err := New().StartSession(ctx, adapters.StartParams{
			SessionID: "ses_cl_perm", TaskID: "t_cl_perm", WorktreePath: dir,
			Model: "opus", PermissionLevel: protocol.PermissionLevelFullAuto, InitialPrompt: "turn 1",
		}, adapters.SessionCallbacks{
			Emit: func(_, _ string, evType protocol.UnifiedEventType, payload any) {
				if evType == protocol.UnifiedEventTypeStatus {
					if m, ok := payload.(map[string]any); ok && m["status"] == "failed" {
						mu.Lock()
						failedCount++
						mu.Unlock()
					}
				}
			},
			OnTurnFinished: func() { doneCh <- struct{}{} },
		})
		if err != nil {
			t.Fatalf("StartSession failed: %v", err)
		}
		defer ses.Close()
		select {
		case <-doneCh:
		case <-time.After(8 * time.Second):
			t.Fatal("timed out waiting for turn 1")
		}
		if err := ses.SetPermission(protocol.PermissionLevelReadOnly); err != nil {
			t.Fatalf("SetPermission failed: %v", err)
		}
		if err := ses.Send(ctx, "turn 2", nil); err != nil {
			t.Fatalf("Send turn 2 failed: %v", err)
		}
		select {
		case <-doneCh:
		case <-time.After(8 * time.Second):
			t.Fatal("timed out waiting for turn 2 after respawn")
		}
		rawArgs, _ := os.ReadFile(argsLog)
		logStr := string(rawArgs)
		if !strings.Contains(logStr, "--permission-mode bypassPermissions") ||
			!strings.Contains(logStr, "--permission-mode plan") ||
			!strings.Contains(logStr, "--resume cl_respawn_1") {
			t.Fatalf("unexpected respawn args:\n%s", logStr)
		}
		mu.Lock()
		if failedCount != 0 {
			t.Fatalf("respawn emitted %d spurious crash failures", failedCount)
		}
		mu.Unlock()
	})
}

func TestClaudeRateLimitResultReasonAndApprovalCategoryPropagation(t *testing.T) {
	var events []emittedClaudeEvent
	var quotaUpdates []protocol.QuotaSnapshotItem
	ses := newTestClaudeSession(&events)
	ses.cb.OnQuotaUpdate = func(item protocol.QuotaSnapshotItem) {
		quotaUpdates = append(quotaUpdates, item)
	}

	// 1. Rate-limit error delivered via `result` with `is_error: true` and HTTP 429 text
	ses.handleLine(rpc.RawMessage{
		Raw: json.RawMessage(`{"type":"result","is_error":true,"result":"API Error: HTTP 429 rate limited"}`),
	})

	if len(quotaUpdates) != 1 || quotaUpdates[0].Status != protocol.QuotaStatusExhausted {
		t.Fatalf("expected 1 exhausted quota update on HTTP 429 result, got %+v", quotaUpdates)
	}
	sawRateLimit := false
	sawGenericError := false
	sawFailedRateLimitStatus := false
	for _, ev := range events {
		switch ev.eventType {
		case protocol.UnifiedEventTypeRateLimit:
			sawRateLimit = true
		case protocol.UnifiedEventTypeError:
			sawGenericError = true
		case protocol.UnifiedEventTypeStatus:
			if m, ok := ev.payload.(map[string]any); ok && m["status"] == "failed" && m["reason"] == "rate_limit" {
				sawFailedRateLimitStatus = true
			}
		}
	}
	if !sawRateLimit || sawGenericError || !sawFailedRateLimitStatus {
		t.Fatalf("expected rate_limit + failed(reason=rate_limit) without duplicate error, got events=%+v", events)
	}

	// 2. High-risk policy category propagates verbatim to RequestApproval
	var gotCategory string
	sesCat := &claudeSession{
		ctx:       context.Background(),
		permLevel: protocol.PermissionLevelAutoInWorktree,
		params:    adapters.StartParams{WorktreePath: "/tmp/wt"},
		cb: adapters.SessionCallbacks{
			EvaluatePolicy: func(protocol.PermissionLevel, string, []string, string, string, string) adapters.PolicyDecision {
				return adapters.PolicyDecision{Action: "ask", Category: "sensitive_read", Reason: "secret file"}
			},
			RequestApproval: func(_ context.Context, req adapters.ApprovalRequest) (adapters.ApprovalResolution, error) {
				gotCategory = req.Category
				return adapters.ApprovalResolution{Decision: protocol.ApprovalDecisionKindDeny}, nil
			},
		},
	}
	sesCat.handleControlRequest("req_cat_1", json.RawMessage(`{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"cat .env|head"}}`))
	if gotCategory != "sensitive_read" {
		t.Fatalf("expected ApprovalRequest.Category=sensitive_read, got %q", gotCategory)
	}
}

func TestMapPermissionModeForEUIDRootSafety(t *testing.T) {
	if got := mapPermissionModeForEUID(protocol.PermissionLevelFullAuto, 1000); got != "bypassPermissions" {
		t.Fatalf("non-root full_auto should use bypassPermissions, got %q", got)
	}
	// Root container/VPS (euid == 0): Claude CLI crashes if passed bypassPermissions; must fall back to "default"
	// so `--permission-prompt-tool stdio` auto-allows full_auto in <1ms without process exit.
	if got := mapPermissionModeForEUID(protocol.PermissionLevelFullAuto, 0); got != "default" {
		t.Fatalf("root (euid=0) full_auto must fall back to default, got %q", got)
	}
	if got := mapPermissionModeForEUID(protocol.PermissionLevelReadOnly, 0); got != "plan" {
		t.Fatalf("read_only should map to plan, got %q", got)
	}
	if got := mapPermissionModeForEUID(protocol.PermissionLevelAutoInWorktree, 1000); got != "default" {
		t.Fatalf("auto_in_worktree should map to default, got %q", got)
	}
}
