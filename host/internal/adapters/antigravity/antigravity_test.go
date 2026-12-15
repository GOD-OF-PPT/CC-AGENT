package antigravity

import (
	"encoding/json"
	"testing"
	"time"

	"cc-agent/host/internal/protocol"
)

func TestParseAGYSessionModelsWithConfigOptions(t *testing.T) {
	raw := json.RawMessage(`{
		"sessionId": "agy_1",
		"configOptions": [
			{
				"id": "model",
				"category": "model",
				"type": "select",
				"currentValue": "gemini-4-neon",
				"options": [
					{ "value": "gemini-4-neon", "name": "Gemini 4 Neon" },
					{ "value": "claude-opus-5-5", "name": "Claude Opus 5.5" },
					{ "value": "gemini-pro-orchestrator", "name": "Orchestrator (Carbon)" }
				]
			},
			{
				"id": "thought_level",
				"category": "thought_level",
				"type": "select",
				"currentValue": "high",
				"options": [
					{ "value": "low" },
					{ "value": "medium" },
					{ "value": "high" },
					{ "value": "xhigh" }
				]
			}
		],
		"models": {
			"currentModelId": "gemini-4-neon-high",
			"availableModels": [
				{ "modelId": "gemini-4-neon-low", "name": "Gemini 4 Neon (Low)" },
				{ "modelId": "gemini-4-neon-medium", "name": "Gemini 4 Neon (Medium)" },
				{ "modelId": "gemini-4-neon-high", "name": "Gemini 4 Neon (High)" },
				{ "modelId": "gemini-4-neon-xhigh", "name": "Gemini 4 Neon (XHigh)" },
				{ "modelId": "claude-opus-5-5-low", "name": "Claude Opus 5.5 (Low)" },
				{ "modelId": "claude-opus-5-5-medium", "name": "Claude Opus 5.5 (Medium)" },
				{ "modelId": "claude-opus-5-5-high", "name": "Claude Opus 5.5 (High)" },
				{ "modelId": "gemini-pro-orchestrator", "name": "Orchestrator (Carbon)" }
			]
		}
	}`)

	models := parseAGYSessionModels(raw)
	if len(models) != 3 {
		t.Fatalf("expected 3 clean base models from configOptions, got %d: %+v", len(models), models)
	}
	if models[0].ID != "gemini-4-neon" || !models[0].IsDefault || len(models[0].Efforts) != 4 || models[0].DefaultEffort != "high" {
		t.Fatalf("unexpected gemini-4-neon entry: %+v", models[0])
	}
	if models[1].ID != "claude-opus-5-5" || models[1].Provider != "anthropic" || len(models[1].Efforts) != 3 || models[1].DefaultEffort != "high" {
		t.Fatalf("unexpected claude-opus-5-5 entry: %+v", models[1])
	}
	if models[2].ID != "gemini-pro-orchestrator" || len(models[2].Efforts) != 0 {
		t.Fatalf("unexpected orchestrator entry: %+v", models[2])
	}
}

func TestParseAGYUsageJSON(t *testing.T) {
	raw := []byte(`{
		"status": "SUCCESS",
		"command": {
			"name": "usage",
			"data": {
				"groups": [
					{
						"name": "Gemini Models",
						"description": "Gemini 4 Neon, Carbon, Hydrogen",
						"buckets": [
							{
								"id": "gemini-weekly",
								"window": "weekly",
								"remaining_fraction": 0.41148,
								"reset_time": "2026-12-16T11:57:22Z"
							},
							{
								"id": "gemini-5h",
								"window": "5h",
								"remaining_fraction": 0.98108,
								"reset_time": "2026-12-15T10:45:16Z"
							}
						]
					},
					{
						"name": "Claude and GPT models",
						"description": "Claude Opus 5.5, Claude Sonnet 5.5",
						"buckets": [
							{
								"id": "3p-weekly",
								"window": "weekly",
								"remaining_fraction": 1,
								"reset_time": "1970-01-01T00:00:00Z"
							},
							{
								"id": "3p-5h",
								"window": "5h",
								"remaining_fraction": 0,
								"reset_time": "2026-12-15T12:00:00Z"
							}
						]
					}
				]
			}
		}
	}`)

	now := time.Date(2026, 12, 15, 6, 0, 0, 0, time.UTC)
	items := parseAGYUsageJSON(raw, now)
	if len(items) != 2 {
		t.Fatalf("expected 2 quota groups, got %d", len(items))
	}

	g0 := items[0]
	if g0.Harness != protocol.HarnessKindAntigravity || g0.ModelKey != "gemini-models" || g0.Status != protocol.QuotaStatusNormal {
		t.Fatalf("unexpected gemini group: %+v", g0)
	}
	if g0.UsedPercent < 58.0 || g0.UsedPercent > 59.5 {
		t.Fatalf("expected gemini max usedPercent ~58.9, got %v", g0.UsedPercent)
	}
	if g0.ResetAt != "2026-12-16T11:57:22Z" {
		t.Fatalf("expected weekly resetAt as constrained reset, got %q", g0.ResetAt)
	}
	var d0 map[string]any
	if err := json.Unmarshal(g0.Detail, &d0); err != nil {
		t.Fatal(err)
	}
	if d0["primaryUsedPercent"].(float64) < 1.5 || d0["primaryUsedPercent"].(float64) > 2.5 {
		t.Fatalf("expected 5h primaryUsedPercent ~1.9, got %v", d0["primaryUsedPercent"])
	}
	if d0["weeklyPercent"].(float64) < 58.0 || d0["weeklyPercent"].(float64) > 59.5 {
		t.Fatalf("expected weeklyPercent ~58.9, got %v", d0["weeklyPercent"])
	}

	g1 := items[1]
	if g1.ModelKey != "claude-gpt-models" || g1.Status != protocol.QuotaStatusExhausted || g1.UsedPercent != 100 {
		t.Fatalf("expected claude-gpt group exhausted at 100%%, got %+v", g1)
	}
	var d1 map[string]any
	_ = json.Unmarshal(g1.Detail, &d1)
	if _, hasEpoch := d1["weeklyResetAt"]; hasEpoch {
		t.Fatalf("expected 1970 epoch reset_time to be stripped, got %v", d1["weeklyResetAt"])
	}
}
