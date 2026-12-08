package claude

import (
	"testing"
)

func TestBuildClaudeQuestionUpdatedInputStructuredJSON(t *testing.T) {
	inputObj := map[string]any{
		"questions": []any{
			map[string]any{
				"question": "临时目录隔离粒度？",
				"header":   "FR-07",
			},
			map[string]any{
				"question": "是否同步更新 PRD？",
				"header":   "PRD",
			},
		},
	}

	note := `{"answers":{"临时目录隔离粒度？":"A（建议） · 约定隔离","是否同步更新 PRD？":"A（建议） · 同步更新"},"summary":"- 临时目录隔离粒度？: A"}`
	updated, ok := buildClaudeQuestionUpdatedInput(inputObj, note).(map[string]any)
	if !ok {
		t.Fatalf("expected map[string]any updatedInput")
	}
	// Original inputObj must not be mutated
	if _, mutated := inputObj["answers"]; mutated {
		t.Fatalf("original inputObj was unexpectedly mutated")
	}
	ans, ok := updated["answers"].(map[string]string)
	if !ok {
		t.Fatalf("expected answers map[string]string, got %#v", updated["answers"])
	}
	if ans["临时目录隔离粒度？"] != "A（建议） · 约定隔离" {
		t.Fatalf("unexpected answer 1: %q", ans["临时目录隔离粒度？"])
	}
	if ans["是否同步更新 PRD？"] != "A（建议） · 同步更新" {
		t.Fatalf("unexpected answer 2: %q", ans["是否同步更新 PRD？"])
	}
}

func TestBuildClaudeQuestionUpdatedInputPlainTextFallback(t *testing.T) {
	inputObj := map[string]any{
		"questions": []any{
			map[string]any{"question": "继续执行吗？"},
		},
	}
	updated := buildClaudeQuestionUpdatedInput(inputObj, "全部按建议执行").(map[string]any)
	ans := updated["answers"].(map[string]string)
	if ans["继续执行吗？"] != "全部按建议执行" {
		t.Fatalf("unexpected plain text fallback answer: %#v", ans)
	}
}
