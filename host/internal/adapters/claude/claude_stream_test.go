package claude

import (
	"encoding/json"
	"testing"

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
