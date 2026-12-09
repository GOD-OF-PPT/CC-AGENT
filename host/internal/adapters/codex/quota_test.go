package codex

import (
	"encoding/json"
	"testing"

	"cc-agent/host/internal/protocol"
)

func TestParseCodexRateLimitsPrimaryAndWeeklyWindows(t *testing.T) {
	raw := json.RawMessage(`{
		"rateLimits": {
			"primary": { "usedPercent": 84.5, "resetsAt": 1796700000, "windowDurationMins": 300 },
			"secondary": { "usedPercent": 42.0, "resetsAt": 1797200000, "windowDurationMins": 10080 }
		}
	}`)

	items := parseCodexRateLimits(raw, "active_rpc")
	if len(items) != 1 {
		t.Fatalf("expected 1 quota item, got %d", len(items))
	}
	if items[0].ModelKey != "codex-account" {
		t.Fatalf("expected modelKey codex-account, got %s", items[0].ModelKey)
	}
	if items[0].Status != protocol.QuotaStatusWarning {
		t.Fatalf("expected warning status at 84.5%%, got %s", items[0].Status)
	}
	var detail struct {
		Window5hPercent           float64 `json:"window5hPercent"`
		Window5hResetAt           string  `json:"window5hResetAt"`
		WindowDurationMins        int64   `json:"windowDurationMins"`
		WeeklyPercent             float64 `json:"weeklyPercent"`
		WeeklyResetAt             string  `json:"weeklyResetAt"`
		SecondaryWindowDuration   int64   `json:"secondaryWindowDurationMins"`
	}
	if err := json.Unmarshal(items[0].Detail, &detail); err != nil {
		t.Fatalf("unmarshal detail: %v", err)
	}
	if detail.Window5hPercent != 84.5 || detail.WeeklyPercent != 42.0 {
		t.Fatalf("unexpected window percentages: %+v", detail)
	}
	if detail.WindowDurationMins != 300 || detail.SecondaryWindowDuration != 10080 {
		t.Fatalf("unexpected window durations: %+v", detail)
	}
	if detail.Window5hResetAt == "" || detail.WeeklyResetAt == "" {
		t.Fatalf("expected non-empty reset timestamps: %+v", detail)
	}
}

func TestParseCodexRateLimitsWeeklyOnlyPrimary(t *testing.T) {
	raw := json.RawMessage(`{
		"rateLimits": {
			"primary": { "usedPercent": 77, "resetsAt": 1797264203, "windowDurationMins": 10080 },
			"secondary": null
		}
	}`)
	items := parseCodexRateLimits(raw, "active_push")
	if len(items) != 1 {
		t.Fatalf("expected 1 quota item, got %d", len(items))
	}
	var detail struct {
		Window5hPercent    float64 `json:"window5hPercent"`
		WindowDurationMins int64   `json:"windowDurationMins"`
	}
	if err := json.Unmarshal(items[0].Detail, &detail); err != nil {
		t.Fatalf("unmarshal detail: %v", err)
	}
	if detail.Window5hPercent != 77 || detail.WindowDurationMins != 10080 {
		t.Fatalf("expected 77%% with 10080 mins, got %+v", detail)
	}
}

func TestParseCodexRateLimitsSnakeCaseAndPlanType(t *testing.T) {
	raw := json.RawMessage(`{
		"rate_limits": {
			"limit_id": "codex",
			"plan_type": "pro",
			"primary": { "used_percent": 15.0, "resets_at": 1796700000, "window_minutes": 300 },
			"secondary": { "used_percent": 92.5, "resets_at": 1797200000, "window_minutes": 10080 }
		}
	}`)
	items := parseCodexRateLimits(raw, "local_transcript")
	if len(items) != 1 {
		t.Fatalf("expected 1 quota item, got %d", len(items))
	}
	if items[0].ModelKey != "codex-account" {
		t.Fatalf("expected codex-account, got %s", items[0].ModelKey)
	}
	if items[0].UsedPercent != 92.5 {
		t.Fatalf("expected max constrained usedPercent 92.5, got %v", items[0].UsedPercent)
	}
	if items[0].Status != protocol.QuotaStatusWarning {
		t.Fatalf("expected warning status at 92.5%%, got %s", items[0].Status)
	}
	var detail struct {
		PlanType           string  `json:"planType"`
		LimitID            string  `json:"limitId"`
		PrimaryUsedPercent float64 `json:"primaryUsedPercent"`
		WeeklyPercent      float64 `json:"weeklyPercent"`
		WindowDurationMins int64   `json:"windowDurationMins"`
	}
	if err := json.Unmarshal(items[0].Detail, &detail); err != nil {
		t.Fatalf("unmarshal detail: %v", err)
	}
	if detail.PlanType != "pro" || detail.LimitID != "codex" {
		t.Fatalf("unexpected plan/limit metadata: %+v", detail)
	}
	if detail.PrimaryUsedPercent != 15.0 || detail.WeeklyPercent != 92.5 || detail.WindowDurationMins != 300 {
		t.Fatalf("unexpected windows: %+v", detail)
	}
}
