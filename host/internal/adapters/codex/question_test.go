package codex

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"cc-agent/host/internal/adapters"
	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/rpc"
)

func TestBuildCodexQuestionResponseStructured(t *testing.T) {
	rawParams := json.RawMessage(`{
		"threadId": "th_1",
		"turnId": "turn_1",
		"questions": [
			{"id": "q_iso", "question": "临时目录隔离策略？"},
			{"id": "q_stack", "question": "技术栈选择？"}
		]
	}`)

	note := `{
		"answers": {"技术栈选择？": "TypeScript"},
		"answersById": {"q_iso": ["约定隔离"]},
		"answersByIndex": [
			{"index": 0, "question": "临时目录隔离策略？", "answers": ["约定隔离"]},
			{"index": 1, "question": "技术栈选择？", "answers": ["TypeScript"]}
		]
	}`

	resp := buildCodexQuestionResponse(rawParams, note)
	answersMap, ok := resp["answers"].(map[string]any)
	if !ok {
		t.Fatalf("expected answers map, got %#v", resp)
	}

	isoEntry, ok := answersMap["q_iso"].(map[string]any)
	if !ok || !reflect.DeepEqual(isoEntry["answers"], []string{"约定隔离"}) {
		t.Fatalf("unexpected q_iso answer: %#v", answersMap["q_iso"])
	}
	stackEntry, ok := answersMap["q_stack"].(map[string]any)
	if !ok || !reflect.DeepEqual(stackEntry["answers"], []string{"TypeScript"}) {
		t.Fatalf("unexpected q_stack answer: %#v", answersMap["q_stack"])
	}
}

func TestBuildCodexQuestionResponsePlainTextFallback(t *testing.T) {
	rawParams := json.RawMessage(`{"questions":[{"id":"q1","question":"确认发布？"}]}`)
	resp := buildCodexQuestionResponse(rawParams, "确认")
	answersMap := resp["answers"].(map[string]any)
	entry := answersMap["q1"].(map[string]any)
	if !reflect.DeepEqual(entry["answers"], []string{"确认"}) {
		t.Fatalf("unexpected fallback entry: %#v", entry)
	}
}

func TestBuildTurnStartParamsCollaborationModeAndFallback(t *testing.T) {
	s := &codexSession{
		threadID:          "th_plan",
		model:             "gpt-6.2-sol",
		effort:            "high",
		collaborationMode: "plan",
	}
	params := s.buildTurnStartParams("分析交互式提问方案", nil, true)
	cm, ok := params["collaborationMode"].(map[string]any)
	if !ok || cm["mode"] != "plan" {
		t.Fatalf("expected collaborationMode=plan, got %#v", params["collaborationMode"])
	}
	settings, ok := cm["settings"].(map[string]any)
	if !ok || settings["model"] != "gpt-6.2-sol" || settings["reasoning_effort"] != "high" {
		t.Fatalf("unexpected collaborationMode settings: %#v", cm["settings"])
	}
	if _, hasDev := settings["developer_instructions"]; !hasDev {
		t.Fatalf("expected developer_instructions key present")
	}

	// Fallback omits collaborationMode and prepends plan prefix
	fb := s.buildTurnStartParams("分析交互式提问方案", nil, false)
	if _, exists := fb["collaborationMode"]; exists {
		t.Fatalf("expected collaborationMode omitted on fallback")
	}
	inputs := fb["input"].([]map[string]any)
	text, _ := inputs[0]["text"].(string)
	if !strings.HasPrefix(text, "[计划模式]") {
		t.Fatalf("expected plan fallback prefix, got %q", text)
	}
}

func TestNonBlockingRequestUserInputEmitsAsyncQuestionCard(t *testing.T) {
	var emittedType protocol.UnifiedEventType
	var emittedPayload protocol.CanonicalToolEventPayload
	s := &codexSession{
		params: adapters.StartParams{SessionID: "s1", TaskID: "t1"},
		cb: adapters.SessionCallbacks{
			Emit: func(_, _ string, evType protocol.UnifiedEventType, payload any) {
				emittedType = evType
				if p, ok := payload.(protocol.CanonicalToolEventPayload); ok {
					emittedPayload = p
				}
			},
		},
	}
	res, err := s.handleApprovalRPC(rpc.RawMessage{
		ID:     json.RawMessage(`"req_async_1"`),
		Method: "item/tool/requestUserInput",
		Params: json.RawMessage(`{
			"threadId": "th_1",
			"turnId": "turn_1",
			"itemId": "call_async_99",
			"isBlocking": false,
			"questions": [
				{
					"id": "q_mode",
					"header": "策略",
					"question": "是否启用渐进式灰度？",
					"isOther": false,
					"isSecret": false,
					"options": [{"label": "是", "description": "先放 10%"}]
				}
			]
		}`),
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if resMap, ok := res.(map[string]any); !ok || resMap["answers"] == nil {
		t.Fatalf("expected immediate empty answers response, got %#v", res)
	}
	if emittedType != protocol.UnifiedEventTypeToolCall || emittedPayload.Category != "question" || emittedPayload.QuestionDelivery != "async" {
		t.Fatalf("unexpected emitted event: type=%s payload=%+v", emittedType, emittedPayload)
	}
	if len(emittedPayload.Questions) != 1 || emittedPayload.Questions[0].IsOther == nil || *emittedPayload.Questions[0].IsOther != false {
		t.Fatalf("expected isOther=false preserved, got %+v", emittedPayload.Questions)
	}
}

func TestServerRequestResolvedNotificationCancelsPendingApproval(t *testing.T) {
	var resolvedID string
	s := &codexSession{
		params: adapters.StartParams{SessionID: "s1", TaskID: "t1"},
		cb: adapters.SessionCallbacks{
			Emit: func(_, _ string, _ protocol.UnifiedEventType, _ any) {},
			OnApprovalResolved: func(reqID string) {
				resolvedID = reqID
			},
		},
	}
	s.handleNotification(rpc.RawMessage{
		Method: "serverRequest/resolved",
		Params: json.RawMessage(`{"threadId":"th_1","requestId":"rpc_42"}`),
	})
	if resolvedID != "rpc_42" {
		t.Fatalf("expected resolvedID=rpc_42, got %q", resolvedID)
	}
}
