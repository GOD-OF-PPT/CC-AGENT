package codex

import (
	"encoding/json"
	"reflect"
	"testing"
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
