package antigravity

import (
	"context"
	"encoding/json"
	"math"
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

func TestEnrichAGYQuotasWithLocalBrainUsage(t *testing.T) {
	home := t.TempDir()
	convDir := filepath.Join(home, ".gemini", "antigravity", "brain", "conv-alpha", ".system_generated", "logs")
	if err := os.MkdirAll(convDir, 0o755); err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 23, 0, 20, 0, 0, time.UTC)
	// Weekly reset: 2026-12-23T11:57:22Z -> active weekly starts 2026-12-16T11:57:22Z
	// 5h reset:     2026-12-23T02:47:43Z -> active 5h starts 2026-12-22T21:47:43Z
	lines := strings.Join([]string{
		// Before weekly cycle start -> MUST be excluded!
		`{"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-12-16T08:00:00Z","model":"gemini-4-neon-xhigh","input_tokens":9000000,"cache_read_tokens":0,"output_tokens":500000}`,
		// Inside weekly cycle (Dec 20), Gemini 4 Carbon: 1M uncached * $4 + 10M cacheRead * $0.20 + 0.1M out * $20 = $4 + $2 + $2 = $8.00
		`{"step_index":2,"type":"PLANNER_RESPONSE","created_at":"2026-12-20T10:00:00Z","model":"gemini-4-carbon-high","input_tokens":1000000,"cache_read_tokens":10000000,"output_tokens":100000}`,
		// Duplicate step_index=2 with smaller tokens -> MUST be ignored in favor of larger step_index=2 above
		`{"step_index":2,"type":"PLANNER_RESPONSE","created_at":"2026-12-20T10:00:00Z","model":"gemini-4-carbon-high","input_tokens":1000,"cache_read_tokens":0,"output_tokens":100}`,
		// Inside active 5h window (Dec 22 23:00Z), Gemini 4 Neon: 1M * $3 + 10M * $0.15 + 0.1M * $15 = $3 + $1.50 + $1.50 = $6.00
		`{"step_index":3,"type":"PLANNER_RESPONSE","created_at":"2026-12-22T23:00:00Z","model":"gemini-4-neon-xhigh","input_tokens":1000000,"cache_read_tokens":10000000,"output_tokens":100000}`,
		// CHECKPOINT (empty model -> gemini-4-hydrogen $1.50/$0.075/$7.50) inside active 5h: 0 + 0 + 0.2M * $7.50 = $1.50
		`{"step_index":4,"type":"CHECKPOINT","created_at":"2026-12-22T23:30:00Z","input_tokens":0,"cache_read_tokens":0,"output_tokens":200000}`,
		// Claude pool turn inside weekly window: 1M * $3 + 0 + 0.1M * $15 = $4.50 -> MUST stay isolated in claude-gpt-models!
		`{"step_index":5,"type":"PLANNER_RESPONSE","created_at":"2026-12-21T12:00:00Z","model":"claude-sonnet-5-5-high","input_tokens":1000000,"cache_read_tokens":0,"output_tokens":100000}`,
	}, "\n") + "\n"

	if err := os.WriteFile(filepath.Join(convDir, "transcript.jsonl"), []byte(lines), 0o644); err != nil {
		t.Fatal(err)
	}

	rawUsage := []byte(`{
		"status": "SUCCESS",
		"command": {
			"name": "usage",
			"data": {
				"groups": [
					{
						"name": "Gemini Models",
						"buckets": [
							{ "id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.16, "reset_time": "2026-12-23T11:57:22Z" },
							{ "id": "gemini-5h", "window": "5h", "remaining_fraction": 0.88, "reset_time": "2026-12-23T02:47:43Z" }
						]
					},
					{
						"name": "Claude and GPT models",
						"buckets": [
							{ "id": "3p-weekly", "window": "weekly", "remaining_fraction": 0.5, "reset_time": "2026-12-25T06:00:00Z" },
							{ "id": "3p-5h", "window": "5h", "remaining_fraction": 1.0, "reset_time": "1970-01-01T00:00:00Z" }
						]
					}
				]
			}
		}
	}`)

	items := parseAGYUsageJSON(rawUsage, now)
	enriched := enrichAGYQuotasWithLocalUsage(items, home, now)
	if len(enriched) != 2 {
		t.Fatalf("expected 2 enriched groups, got %d", len(enriched))
	}

	var gemDetail struct {
		LocalAppUsageScanned bool `json:"localAppUsageScanned"`
		LocalAppUsage5h      struct {
			Turns             int     `json:"turns"`
			EquivalentCostUSD float64 `json:"equivalentCostUsd"`
		} `json:"localAppUsage5h"`
		LocalAppUsage7d struct {
			Turns             int                        `json:"turns"`
			EquivalentCostUSD float64                    `json:"equivalentCostUsd"`
			ByConv            map[string]json.RawMessage `json:"byConv"`
			ByModel           map[string]json.RawMessage `json:"byModel"`
		} `json:"localAppUsage7d"`
	}
	if err := json.Unmarshal(enriched[0].Detail, &gemDetail); err != nil {
		t.Fatal(err)
	}
	if !gemDetail.LocalAppUsageScanned {
		t.Fatalf("expected localAppUsageScanned=true")
	}
	// Active 5h: step 3 ($6.00) + step 4 ($1.50) = $7.50 (2 turns)
	if gemDetail.LocalAppUsage5h.Turns != 2 || math.Abs(gemDetail.LocalAppUsage5h.EquivalentCostUSD-7.5) > 0.01 {
		t.Fatalf("unexpected gemini 5h local app usage: %+v", gemDetail.LocalAppUsage5h)
	}
	// Active 7d: step 2 ($8.00) + step 3 ($6.00) + step 4 ($1.50) = $15.50 (3 turns; step 1 excluded, step 5 in claude pool)
	if gemDetail.LocalAppUsage7d.Turns != 3 || math.Abs(gemDetail.LocalAppUsage7d.EquivalentCostUSD-15.5) > 0.01 {
		t.Fatalf("unexpected gemini 7d local app usage: %+v", gemDetail.LocalAppUsage7d)
	}
	if _, ok := gemDetail.LocalAppUsage7d.ByConv["conv-alpha"]; !ok {
		t.Fatalf("expected conv-alpha in byConv")
	}
	if _, ok := gemDetail.LocalAppUsage7d.ByModel["gemini-4-carbon"]; !ok {
		t.Fatalf("expected normalized gemini-4-carbon in byModel")
	}

	var cgDetail struct {
		LocalAppUsage7d struct {
			Turns             int     `json:"turns"`
			EquivalentCostUSD float64 `json:"equivalentCostUsd"`
		} `json:"localAppUsage7d"`
	}
	if err := json.Unmarshal(enriched[1].Detail, &cgDetail); err != nil {
		t.Fatal(err)
	}
	if cgDetail.LocalAppUsage7d.Turns != 1 || math.Abs(cgDetail.LocalAppUsage7d.EquivalentCostUSD-4.5) > 0.01 {
		t.Fatalf("unexpected claude-gpt 7d local app usage: %+v", cgDetail.LocalAppUsage7d)
	}
}
