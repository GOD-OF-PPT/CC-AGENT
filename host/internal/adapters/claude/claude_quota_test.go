package claude

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"cc-agent/host/internal/protocol"
)

func TestPollClaudeLocalQuota_5hBlocksWeeklyAndDedup(t *testing.T) {
	home := t.TempDir()
	projDir := filepath.Join(home, ".claude", "projects", "demo-repo")
	subDir := filepath.Join(projDir, "subagents")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}

	now := time.Date(2026, 12, 22, 14, 30, 0, 0, time.UTC)

	// Main transcript with:
	// 1. Turn 2 days ago (Sonnet): outside active 5h block, inside 7d weekly window
	// 2. Duplicate message.id in active 5h block (Opus): partial line (output=50) + final line (output=100000) -> MUST keep only final!
	// 3. Second turn in active 5h block (Opus): 13:45 UTC (block started at 12:00 UTC -> resets 17:00 UTC)
	mainLines := "" +
		`{"type":"assistant","timestamp":"2026-12-20T10:15:00Z","message":{"id":"msg_old","model":"claude-sonnet-4-5","usage":{"input_tokens":100000,"cache_creation_input_tokens":0,"cache_read_input_tokens":1000000,"output_tokens":50000}}}` + "\n" +
		`{"type":"assistant","timestamp":"2026-12-22T12:15:00Z","message":{"id":"msg_cur_1","model":"claude-opus-4-6","usage":{"input_tokens":100000,"cache_creation_input_tokens":100000,"cache_read_input_tokens":1000000,"output_tokens":50}}}` + "\n" +
		`{"type":"assistant","timestamp":"2026-12-22T12:15:05Z","message":{"id":"msg_cur_1","model":"claude-opus-4-6","usage":{"input_tokens":100000,"cache_creation_input_tokens":100000,"cache_read_input_tokens":1000000,"output_tokens":100000}}}` + "\n" +
		`{"type":"assistant","timestamp":"2026-12-22T13:45:00Z","message":{"id":"msg_cur_2","model":"claude-opus-4-6","usage":{"input_tokens":100000,"cache_creation_input_tokens":0,"cache_read_input_tokens":1000000,"output_tokens":100000}}}` + "\n"

	mainFile := filepath.Join(projDir, "session-main.jsonl")
	if err := os.WriteFile(mainFile, []byte(mainLines), 0o644); err != nil {
		t.Fatalf("write main: %v", err)
	}

	// Subagent files MUST be ignored (both /subagents/ directory and agent-*.jsonl filename)
	subLine := `{"type":"assistant","timestamp":"2026-12-22T13:50:00Z","message":{"id":"msg_sub","model":"claude-opus-4-6","usage":{"input_tokens":9999999,"output_tokens":9999999}}}` + "\n"
	if err := os.WriteFile(filepath.Join(subDir, "child.jsonl"), []byte(subLine), 0o644); err != nil {
		t.Fatalf("write sub: %v", err)
	}
	if err := os.WriteFile(filepath.Join(projDir, "agent-helper.jsonl"), []byte(subLine), 0o644); err != nil {
		t.Fatalf("write agent: %v", err)
	}

	items, err := pollClaudeLocalQuota(home, now)
	if err != nil {
		t.Fatalf("pollClaudeLocalQuota error: %v", err)
	}
	if len(items) != 1 {
		t.Fatalf("expected 1 quota item, got %d", len(items))
	}
	item := items[0]
	if item.Harness != protocol.HarnessKindClaude || item.ModelKey != "opus" {
		t.Fatalf("unexpected identity: %+v", item)
	}
	if item.Source != "local_transcript_est" {
		t.Fatalf("expected source local_transcript_est, got %q", item.Source)
	}
	// Heuristic estimate must NEVER mark exhausted/warning on its own
	if item.Status != protocol.QuotaStatusNormal {
		t.Fatalf("expected status normal for heuristic estimate, got %q", item.Status)
	}

	var detail struct {
		Window5hResetAt string `json:"window5hResetAt"`
		LocalUsage5h    struct {
			Active            bool    `json:"active"`
			BlockStartAt      string  `json:"blockStartAt"`
			ResetAt           string  `json:"resetAt"`
			Turns             int     `json:"turns"`
			OutputTokens      int64   `json:"outputTokens"`
			EquivalentCostUSD float64 `json:"equivalentCostUsd"`
		} `json:"localUsage5h"`
		LocalUsage7d struct {
			Turns             int     `json:"turns"`
			EquivalentCostUSD float64 `json:"equivalentCostUsd"`
			OpusCostUSD       float64 `json:"opusCostUsd"`
			SonnetCostUSD     float64 `json:"sonnetCostUsd"`
		} `json:"localUsage7d"`
	}
	if err := json.Unmarshal(item.Detail, &detail); err != nil {
		t.Fatalf("unmarshal detail: %v", err)
	}

	// Block started at 12:15 -> floored to 12:00 UTC -> resets at 17:00 UTC
	if !detail.LocalUsage5h.Active {
		t.Fatalf("expected active 5h block")
	}
	if detail.LocalUsage5h.BlockStartAt != "2026-12-22T12:00:00Z" {
		t.Fatalf("expected blockStartAt 12:00Z, got %q", detail.LocalUsage5h.BlockStartAt)
	}
	if detail.LocalUsage5h.ResetAt != "2026-12-22T17:00:00Z" || detail.Window5hResetAt != "2026-12-22T17:00:00Z" {
		t.Fatalf("expected 5h resetAt 17:00Z, got %q / %q", detail.LocalUsage5h.ResetAt, detail.Window5hResetAt)
	}
	// Dedup: 2 turns in 5h block (100k + 100k = 200k output tokens)
	if detail.LocalUsage5h.Turns != 2 {
		t.Fatalf("expected 2 deduplicated 5h turns, got %d", detail.LocalUsage5h.Turns)
	}
	if detail.LocalUsage5h.OutputTokens != 200000 {
		t.Fatalf("expected 200000 output tokens (deduped), got %d", detail.LocalUsage5h.OutputTokens)
	}
	// Opus cost:
	// msg_cur_1: 0.1*5 + 0.1*6.25 + 1.0*0.5 + 0.1*25 = 0.5 + 0.625 + 0.5 + 2.5 = $4.125
	// msg_cur_2: 0.1*5 + 0 + 1.0*0.5 + 0.1*25 = 0.5 + 0.5 + 2.5 = $3.50
	// Total 5h Opus = $7.625
	if detail.LocalUsage5h.EquivalentCostUSD < 7.62 || detail.LocalUsage5h.EquivalentCostUSD > 7.63 {
		t.Fatalf("expected 5h equivalent cost ~$7.625, got %v", detail.LocalUsage5h.EquivalentCostUSD)
	}

	// Weekly (7d): includes msg_old (Sonnet: 0.1*3 + 1.0*0.3 + 0.05*15 = 0.3 + 0.3 + 0.75 = $1.35) + $7.625 = $8.975
	if detail.LocalUsage7d.Turns != 3 {
		t.Fatalf("expected 3 weekly turns, got %d", detail.LocalUsage7d.Turns)
	}
	if detail.LocalUsage7d.OpusCostUSD < 7.62 || detail.LocalUsage7d.OpusCostUSD > 7.63 {
		t.Fatalf("expected weekly opus cost ~$7.625, got %v", detail.LocalUsage7d.OpusCostUSD)
	}
	if detail.LocalUsage7d.SonnetCostUSD < 1.34 || detail.LocalUsage7d.SonnetCostUSD > 1.36 {
		t.Fatalf("expected weekly sonnet cost ~$1.35, got %v", detail.LocalUsage7d.SonnetCostUSD)
	}

	// Verify expired 5h block (6 hours later at 18:30 UTC): 5h resets to 0 while 7d stays intact!
	later := time.Date(2026, 12, 22, 18, 30, 0, 0, time.UTC)
	itemsLater, err := pollClaudeLocalQuota(home, later)
	if err != nil || len(itemsLater) != 1 {
		t.Fatalf("later poll failed: %v", err)
	}
	var detailLater struct {
		LocalUsage5h struct {
			Active bool `json:"active"`
			Turns  int  `json:"turns"`
		} `json:"localUsage5h"`
		LocalUsage7d struct {
			Turns int `json:"turns"`
		} `json:"localUsage7d"`
	}
	_ = json.Unmarshal(itemsLater[0].Detail, &detailLater)
	if detailLater.LocalUsage5h.Active || detailLater.LocalUsage5h.Turns != 0 {
		t.Fatalf("expected expired 5h block to be inactive/zero, got %+v", detailLater.LocalUsage5h)
	}
	if detailLater.LocalUsage7d.Turns != 3 {
		t.Fatalf("expected 7d weekly turns to remain 3, got %d", detailLater.LocalUsage7d.Turns)
	}
}

func TestPollClaudeLocalQuota_SuppressesPhantomSubscriptions(t *testing.T) {
	now := time.Date(2026, 12, 22, 14, 30, 0, 0, time.UTC)

	// 1. Stale stats-cache.json alone (zero recent turns) must return nil — no passive_stats ghost card
	t.Run("stale_stats_cache_only", func(t *testing.T) {
		home := t.TempDir()
		if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		if err := os.WriteFile(
			filepath.Join(home, ".claude", "stats-cache.json"),
			[]byte(`{"lastComputedDate":"2026-03-22"}`),
			0o644,
		); err != nil {
			t.Fatalf("write stats: %v", err)
		}
		items, err := pollClaudeLocalQuota(home, now)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if len(items) != 0 {
			t.Fatalf("expected 0 items for stale stats-cache only, got %d", len(items))
		}
	})

	// 2. .claude.json present without oauthAccount (non-OAuth / API key install) must return nil
	t.Run("no_oauth_account_in_claude_json", func(t *testing.T) {
		home := t.TempDir()
		projDir := filepath.Join(home, ".claude", "projects", "demo")
		if err := os.MkdirAll(projDir, 0o755); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		if err := os.WriteFile(
			filepath.Join(home, ".claude.json"),
			[]byte(`{"numStartups":3,"hasCompletedOnboarding":true}`),
			0o644,
		); err != nil {
			t.Fatalf("write claude.json: %v", err)
		}
		line := `{"type":"assistant","timestamp":"2026-12-22T13:00:00Z","message":{"id":"msg_1","model":"claude-sonnet-4-5","usage":{"input_tokens":5000,"output_tokens":1000}}}` + "\n"
		if err := os.WriteFile(filepath.Join(projDir, "s1.jsonl"), []byte(line), 0o644); err != nil {
			t.Fatalf("write jsonl: %v", err)
		}
		items, err := pollClaudeLocalQuota(home, now)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if len(items) != 0 {
			t.Fatalf("expected 0 items without oauthAccount, got %d", len(items))
		}
	})

	// 3. Custom third-party ANTHROPIC_BASE_URL in settings.json must return nil
	t.Run("custom_anthropic_base_url_relay", func(t *testing.T) {
		home := t.TempDir()
		projDir := filepath.Join(home, ".claude", "projects", "demo")
		if err := os.MkdirAll(projDir, 0o755); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		if err := os.WriteFile(
			filepath.Join(home, ".claude", "settings.json"),
			[]byte(`{"env":{"ANTHROPIC_BASE_URL":"https://relay.example.com/anthropic"}}`),
			0o644,
		); err != nil {
			t.Fatalf("write settings: %v", err)
		}
		if err := os.WriteFile(
			filepath.Join(home, ".claude.json"),
			[]byte(`{"oauthAccount":{"emailAddress":"dev@example.com"}}`),
			0o644,
		); err != nil {
			t.Fatalf("write claude.json: %v", err)
		}
		line := `{"type":"assistant","timestamp":"2026-12-22T13:00:00Z","message":{"id":"msg_2","model":"claude-opus-4-6","usage":{"input_tokens":5000,"output_tokens":1000}}}` + "\n"
		if err := os.WriteFile(filepath.Join(projDir, "s2.jsonl"), []byte(line), 0o644); err != nil {
			t.Fatalf("write jsonl: %v", err)
		}
		items, err := pollClaudeLocalQuota(home, now)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if len(items) != 0 {
			t.Fatalf("expected 0 items for custom ANTHROPIC_BASE_URL relay, got %d", len(items))
		}
	})
}
