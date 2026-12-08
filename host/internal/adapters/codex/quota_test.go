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
	if items[0].Status != protocol.QuotaStatusWarning {
		t.Fatalf("expected warning status at 84.5%%, got %s", items[0].Status)
	}
	var detail struct {
		Window5hPercent float64 `json:"window5hPercent"`
		Window5hResetAt string  `json:"window5hResetAt"`
		WeeklyPercent   float64 `json:"weeklyPercent"`
		WeeklyResetAt   string  `json:"weeklyResetAt"`
	}
	if err := json.Unmarshal(items[0].Detail, &detail); err != nil {
		t.Fatalf("unmarshal detail: %v", err)
	}
	if detail.Window5hPercent != 84.5 || detail.WeeklyPercent != 42.0 {
		t.Fatalf("unexpected window percentages: %+v", detail)
	}
	if detail.Window5hResetAt == "" || detail.WeeklyResetAt == "" {
		t.Fatalf("expected non-empty reset timestamps: %+v", detail)
	}
}
