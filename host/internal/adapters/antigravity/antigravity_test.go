package antigravity

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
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

func TestParseAGYModelsOutputGroupsEffortsAndStripsSpinnerNoise(t *testing.T) {
	raw := strings.Join([]string{
		"\x1b[2K\rFetching available models...",
		"gemini-4-neon-high\tGemini 4 Neon (High)",
		"gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
		"gemini-4-neon-medium\tGemini 4 Neon (Medium)",
		"gemini-4-neon-low\tGemini 4 Neon (Low)",
		"gemini-4-carbon-medium   Gemini 4 Carbon (Medium)",
		"gemini-4-carbon-high     Gemini 4 Carbon (High)",
		"gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
		"claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
		"claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
		"claude-opus-5-5-high\tClaude Opus 5.5 (High)",
		"custom:private-endpoint\tPrivate Endpoint",
	}, "\n")

	models := parseAGYModelsOutput(raw, "Gemini 4 Carbon (High)")
	if len(models) != 4 {
		t.Fatalf("expected 4 grouped base models, got %d: %+v", len(models), models)
	}
	if models[0].ID != "gemini-4-neon" || models[0].DisplayName != "Gemini 4 Neon" || len(models[0].Efforts) != 4 || models[0].DefaultEffort != "high" || models[0].IsDefault {
		t.Fatalf("unexpected gemini-4-neon model: %+v", models[0])
	}
	if models[1].ID != "gemini-4-carbon" || models[1].DisplayName != "Gemini 4 Carbon" || !models[1].IsDefault || models[1].DefaultEffort != "high" || len(models[1].Efforts) != 2 {
		t.Fatalf("unexpected default gemini-4-carbon model: %+v", models[1])
	}
	if models[2].ID != "gemini-pro-orchestrator-neon" || models[2].DisplayName != "Orchestrator (Neon)" || len(models[2].Efforts) != 0 {
		t.Fatalf("unexpected orchestrator model: %+v", models[2])
	}
	if models[3].ID != "claude-opus-5-5" || models[3].Provider != "anthropic" || len(models[3].Efforts) != 3 || models[3].DefaultEffort != "high" {
		t.Fatalf("unexpected claude-opus-5-5 model: %+v", models[3])
	}
}

func TestAGYListModelsPrefersReadOnlyCLIOverACP(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell mock script")
	}
	dir := t.TempDir()
	logPath := filepath.Join(dir, "invocations.log")
	scriptPath := filepath.Join(dir, "agy")
	script := `#!/bin/sh
echo "$@" >> "` + logPath + `"
if [ "$1" = "models" ]; then
  echo "Fetching available models..." >&2
  printf "gemini-4-neon-high\tGemini 4 Neon (High)\n"
  printf "gemini-4-neon-low\tGemini 4 Neon (Low)\n"
  printf "claude-opus-5-5-high\tClaude Opus 5.5 (High)\n"
  exit 0
fi
exit 99
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CC_BIN_AGY", scriptPath)

	models, err := New().ListModels(context.Background(), dir)
	if err != nil {
		t.Fatalf("ListModels failed: %v", err)
	}
	if len(models) != 2 {
		t.Fatalf("expected 2 grouped models, got %d: %+v", len(models), models)
	}
	if models[0].ID != "gemini-4-neon" || len(models[0].Efforts) != 2 || !models[0].IsDefault {
		t.Fatalf("unexpected first model: %+v", models[0])
	}
	invRaw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	invocations := strings.TrimSpace(string(invRaw))
	if invocations != "models" {
		t.Fatalf("expected ONLY read-only `agy models` invocation (no acp session/new), got %q", invocations)
	}
}
