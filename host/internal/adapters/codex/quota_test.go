package codex

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"cc-agent/host/internal/adapters"
	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/rpc"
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
		Window5hPercent         float64 `json:"window5hPercent"`
		Window5hResetAt         string  `json:"window5hResetAt"`
		WindowDurationMins      int64   `json:"windowDurationMins"`
		WeeklyPercent           float64 `json:"weeklyPercent"`
		WeeklyResetAt           string  `json:"weeklyResetAt"`
		SecondaryWindowDuration int64   `json:"secondaryWindowDurationMins"`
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

func TestParseCodexAccountAndResetCreditsAndAuthMeta(t *testing.T) {
	// 1. Build a fake ~/.codex/auth.json with non-secret JWT claims + secret tokens
	claimsJSON := `{
		"email": "fallback@example.com",
		"https://api.openai.com/auth": {
			"chatgpt_plan_type": "prolite",
			"chatgpt_account_id": "acc_jwt_1",
			"chatgpt_user_id": "user_jwt_1",
			"chatgpt_subscription_active_start": "2026-11-18T00:00:00Z",
			"chatgpt_subscription_active_until": "2026-12-18T00:00:00Z",
			"organizations": [
				{ "title": "Personal", "is_default": false },
				{ "title": "Seasun Lab", "is_default": true }
			]
		}
	}`
	fakeJWT := "eyJhbGciOiJSUzI1NiJ9." + base64.RawURLEncoding.EncodeToString([]byte(claimsJSON)) + ".fake_sig_secret"
	tmpDir := t.TempDir()
	authPath := filepath.Join(tmpDir, "auth.json")
	authDoc := map[string]any{
		"auth_mode": "chatgpt",
		"tokens": map[string]any{
			"id_token":      fakeJWT,
			"access_token":  "ACCESS_TOKEN_MUST_NEVER_LEAK",
			"refresh_token": "REFRESH_TOKEN_MUST_NEVER_LEAK",
			"account_id":    "acc_jwt_1",
		},
	}
	rawAuth, _ := json.Marshal(authDoc)
	if err := os.WriteFile(authPath, rawAuth, 0o600); err != nil {
		t.Fatalf("write auth.json: %v", err)
	}

	localMeta := readCodexAuthMetaFromFile(authPath)
	if localMeta == nil {
		t.Fatal("expected local auth meta")
	}
	if localMeta.SubscriptionActiveUntil != "2026-12-18T00:00:00Z" || localMeta.WorkspaceName != "Seasun Lab" {
		t.Fatalf("unexpected local meta: %+v", localMeta)
	}

	rpcMeta := parseCodexAccountRead(json.RawMessage(`{
		"account": {
			"type": "chatgpt",
			"email": "gordon@seasun.example",
			"planType": "prolite",
			"workspaceName": "Seasun AI Team"
		},
		"userId": "user_rpc_9",
		"workspaceRouting": { "chatgptAccountId": "acc_rpc_9" }
	}`))
	merged := mergeCodexAccountMeta(rpcMeta, localMeta)
	if merged.Email != "gordon@seasun.example" || merged.WorkspaceName != "Seasun AI Team" || merged.SubscriptionActiveUntil != "2026-12-18T00:00:00Z" {
		t.Fatalf("unexpected merged account meta: %+v", merged)
	}

	rawLimits := json.RawMessage(`{
		"ordinaryUsageAllowed": true,
		"accountId": "acc_rpc_9",
		"rateLimits": {
			"limitId": "codex",
			"planType": "prolite",
			"primary": { "usedPercent": 8, "windowDurationMins": 10080, "resetsAt": 1797572006 },
			"secondary": null,
			"credits": { "hasCredits": true, "unlimited": false, "balance": "$24.50" },
			"individualLimit": { "limit": "$100.00", "used": "$12.00", "remainingPercent": 88, "resetsAt": 1798000000 },
			"spendControlReached": false
		},
		"rateLimitsByLimitId": {
			"codex": {
				"limitId": "codex",
				"primary": { "usedPercent": 8, "windowDurationMins": 10080, "resetsAt": 1797572006 }
			},
			"codex_spark": {
				"limitId": "codex_spark",
				"limitName": "Codex Spark",
				"normalModelSlug": "gpt-6.2-spark",
				"primary": { "usedPercent": 35, "windowDurationMins": 300, "resetsAt": 1797100000 }
			}
		},
		"rateLimitResetCredits": {
			"availableCount": 2,
			"credits": [
				{
					"id": "rc_1",
					"resetType": "codexRateLimits",
					"status": "available",
					"grantedAt": 1796000000,
					"expiresAt": 1798500000,
					"title": "Weekly Limit Reset Card",
					"description": "Resets your current Codex weekly window immediately."
				}
			]
		}
	}`)

	items := parseCodexRateLimitsWithAccount(rawLimits, "active_rpc", merged)
	if len(items) != 1 {
		t.Fatalf("expected 1 quota item, got %d", len(items))
	}
	detailStr := string(items[0].Detail)
	if strings.Contains(detailStr, "ACCESS_TOKEN_MUST_NEVER_LEAK") || strings.Contains(detailStr, "REFRESH_TOKEN_MUST_NEVER_LEAK") || strings.Contains(detailStr, "fake_sig_secret") {
		t.Fatalf("secret token leaked into detail: %s", detailStr)
	}

	var parsed struct {
		AccountEmail            string `json:"accountEmail"`
		WorkspaceName           string `json:"workspaceName"`
		SubscriptionActiveUntil string `json:"subscriptionActiveUntil"`
		OrdinaryUsageAllowed    *bool  `json:"ordinaryUsageAllowed"`
		AccountMetaSampledAt    string `json:"accountMetaSampledAt"`
		Credits                 struct {
			HasCredits bool   `json:"hasCredits"`
			Balance    string `json:"balance"`
		} `json:"credits"`
		ResetCredits struct {
			AvailableCount int64 `json:"availableCount"`
			Credits        []struct {
				ID        string `json:"id"`
				Title     string `json:"title"`
				Status    string `json:"status"`
				ExpiresAt string `json:"expiresAt"`
			} `json:"credits"`
		} `json:"resetCredits"`
		IndividualLimit struct {
			Limit            string  `json:"limit"`
			Used             string  `json:"used"`
			RemainingPercent float64 `json:"remainingPercent"`
		} `json:"individualLimit"`
		ExtraBuckets []struct {
			LimitID            string  `json:"limitId"`
			LimitName          string  `json:"limitName"`
			PrimaryUsedPercent float64 `json:"primaryUsedPercent"`
		} `json:"extraBuckets"`
	}
	if err := json.Unmarshal(items[0].Detail, &parsed); err != nil {
		t.Fatalf("unmarshal detail: %v", err)
	}
	if parsed.AccountEmail != "gordon@seasun.example" || parsed.WorkspaceName != "Seasun AI Team" {
		t.Fatalf("missing account info: %+v", parsed)
	}
	if parsed.SubscriptionActiveUntil != "2026-12-18T00:00:00Z" || parsed.AccountMetaSampledAt == "" {
		t.Fatalf("missing subscription/meta timestamps: %+v", parsed)
	}
	if !parsed.Credits.HasCredits || parsed.Credits.Balance != "$24.50" {
		t.Fatalf("unexpected credits: %+v", parsed.Credits)
	}
	if parsed.ResetCredits.AvailableCount != 2 || len(parsed.ResetCredits.Credits) != 1 || parsed.ResetCredits.Credits[0].Title != "Weekly Limit Reset Card" || parsed.ResetCredits.Credits[0].ExpiresAt == "" {
		t.Fatalf("unexpected resetCredits: %+v", parsed.ResetCredits)
	}
	if parsed.IndividualLimit.Limit != "$100.00" || parsed.IndividualLimit.RemainingPercent != 88 {
		t.Fatalf("unexpected individualLimit: %+v", parsed.IndividualLimit)
	}
	if len(parsed.ExtraBuckets) != 1 || parsed.ExtraBuckets[0].LimitID != "codex_spark" || parsed.ExtraBuckets[0].PrimaryUsedPercent != 35 {
		t.Fatalf("unexpected extraBuckets: %+v", parsed.ExtraBuckets)
	}
}

func TestCodexCustomProviderSkipsFreeRateLimitAndRedactsSecrets(t *testing.T) {
	// 1. Parse config/read response with custom gateway + secret token in URL query & bearer field
	cfgRaw := json.RawMessage(`{
		"config": {
			"model_provider": "custom",
			"openai_base_url": null,
			"model_providers": {
				"custom": {
					"name": "OpenAI",
					"base_url": "https://user:pass@aihub.seasungame.com/aidirect/v1?api_key=SECRET_URL_KEY",
					"wire_api": "responses",
					"experimental_bearer_token": "SECRET_BEARER_MUST_NEVER_LEAK"
				}
			}
		}
	}`)
	prov := parseCodexConfigReadCustomProvider(cfgRaw)
	if prov == nil {
		t.Fatal("expected custom provider to be detected")
	}
	if prov.ID != "custom" || prov.BaseURLHost != "https://aihub.seasungame.com" || prov.WireAPI != "responses" {
		t.Fatalf("unexpected custom provider: %+v", prov)
	}

	// Native OpenAI config must NOT be flagged as custom
	nativeRaw := json.RawMessage(`{
		"config": {
			"model_provider": "openai",
			"openai_base_url": "https://api.openai.com/v1"
		}
	}`)
	if got := parseCodexConfigReadCustomProvider(nativeRaw); got != nil {
		t.Fatalf("expected nil for native openai provider, got %+v", got)
	}

	// Fallback config.toml parser
	tmpDir := t.TempDir()
	cfgPath := filepath.Join(tmpDir, "config.toml")
	tomlText := `
model = "gpt-6.2-sol"
model_provider = "custom"

[model_providers.custom]
name = "OpenAI"
base_url = "https://aihub.seasungame.com/aidirect/v1"
wire_api = "responses"
experimental_bearer_token = "SECRET_TOML_BEARER"
`
	if err := os.WriteFile(cfgPath, []byte(tomlText), 0o600); err != nil {
		t.Fatalf("write config.toml: %v", err)
	}
	fromFile := readCodexConfigCustomProviderFromFile(cfgPath)
	if fromFile == nil || fromFile.ID != "custom" || fromFile.BaseURLHost != "https://aihub.seasungame.com" {
		t.Fatalf("unexpected fallback file provider: %+v", fromFile)
	}

	// Build provider_meta snapshot with an unrelated local Free ChatGPT login
	localFree := &codexAccountMeta{
		Email:       "personal-free@example.com",
		PlanType:    "free",
		AccountType: "chatgpt",
	}
	items := buildCodexCustomProviderMetaSnapshot(prov, localFree)
	if len(items) != 1 {
		t.Fatalf("expected 1 provider_meta item, got %d", len(items))
	}
	if items[0].Source != "provider_meta" || items[0].ModelKey != "codex-account" {
		t.Fatalf("unexpected snapshot metadata: %+v", items[0])
	}
	detailStr := string(items[0].Detail)
	if strings.Contains(detailStr, "SECRET_") || strings.Contains(detailStr, "pass@") || strings.Contains(detailStr, "aidirect") {
		t.Fatalf("secret or path leaked into detail: %s", detailStr)
	}
	var parsed struct {
		ProviderMode         string `json:"providerMode"`
		PlanType             string `json:"planType"`
		AccountEmail         string `json:"accountEmail"`
		AccountMetaSampledAt string `json:"accountMetaSampledAt"`
		CustomProvider       struct {
			ID          string `json:"id"`
			BaseURLHost string `json:"baseUrlHost"`
			WireAPI     string `json:"wireApi"`
		} `json:"customProvider"`
		LocalChatgptAuth struct {
			Email    string `json:"email"`
			PlanType string `json:"planType"`
		} `json:"localChatgptAuth"`
	}
	if err := json.Unmarshal(items[0].Detail, &parsed); err != nil {
		t.Fatalf("unmarshal provider_meta detail: %v", err)
	}
	if parsed.PlanType != "" || parsed.AccountEmail != "" {
		t.Fatalf("provider_meta must NOT set top-level planType/accountEmail (would overwrite gateway prolite): %+v", parsed)
	}
	if parsed.ProviderMode != "custom" || parsed.CustomProvider.BaseURLHost != "https://aihub.seasungame.com" {
		t.Fatalf("unexpected customProvider payload: %+v", parsed)
	}
	if parsed.LocalChatgptAuth.Email != "personal-free@example.com" || parsed.LocalChatgptAuth.PlanType != "free" {
		t.Fatalf("expected separated localChatgptAuth metadata: %+v", parsed)
	}
}

func TestHandleNotificationRateLimitsUpdatedOnlyEmitsRateLimitWhenExhausted(t *testing.T) {
	var emitted []protocol.UnifiedEventType
	var quotaUpdates []protocol.QuotaSnapshotItem
	s := &codexSession{
		params: adapters.StartParams{SessionID: "ses_rl_1", TaskID: "t_rl_1"},
		cb: adapters.SessionCallbacks{
			Emit: func(_, _ string, eventType protocol.UnifiedEventType, _ any) {
				emitted = append(emitted, eventType)
			},
			OnQuotaUpdate: func(item protocol.QuotaSnapshotItem) {
				quotaUpdates = append(quotaUpdates, item)
			},
		},
	}

	// 1. Custom-provider all-null rateLimits push must NOT emit UnifiedEventTypeRateLimit
	s.handleNotification(rpc.RawMessage{
		Method: "account/rateLimits/updated",
		Params: json.RawMessage(`{"rateLimits":{"credits":null,"limitId":"codex","primary":null,"secondary":null,"spendControlReached":null,"rateLimitReachedType":null}}`),
	})
	// 2. Healthy 2% usage push updates quota snapshot, but must NOT emit UnifiedEventTypeRateLimit
	s.handleNotification(rpc.RawMessage{
		Method: "account/rateLimits/updated",
		Params: json.RawMessage(`{"rateLimits":{"limitId":"codex","primary":{"usedPercent":2,"resetsAt":1797200000,"windowDurationMins":300},"secondary":null}}`),
	})
	if len(emitted) != 0 {
		t.Fatalf("expected 0 rate_limit events for null/healthy telemetry pushes, got %v", emitted)
	}
	if len(quotaUpdates) == 0 {
		t.Fatalf("expected OnQuotaUpdate to still be invoked for healthy rateLimits push")
	}

	// 3. Exhausted 100% push MUST emit UnifiedEventTypeRateLimit
	s.handleNotification(rpc.RawMessage{
		Method: "account/rateLimits/updated",
		Params: json.RawMessage(`{"rateLimits":{"limitId":"codex","primary":{"usedPercent":100,"resetsAt":1797200000,"windowDurationMins":300},"secondary":null}}`),
	})
	if len(emitted) != 1 || emitted[0] != protocol.UnifiedEventTypeRateLimit {
		t.Fatalf("expected 1 rate_limit event when exhausted, got %v", emitted)
	}
}

func TestScanCodexLocalSessionsAndOvercountContainment(t *testing.T) {
	codexHome := t.TempDir()
	dayDir := filepath.Join(codexHome, "sessions", "2026", "12", "22")
	if err := os.MkdirAll(dayDir, 0o755); err != nil {
		t.Fatalf("mkdir sessions: %v", err)
	}

	// Root session:
	// - Turn 1: total=20000, last(in=18000, cached=15000, out=2000, total=20000) -> uncached=3000, cached=15000, out=2000
	// - Duplicate re-emitted snapshot: total=20000 -> MUST be dropped!
	// - Interleaved smaller sub-agent lineage (CodexBar #2037): total=4000 < maxSeenTotal(20000) -> MUST be dropped!
	// - Turn 2: total=50000, last(in=25000, cached=20000, out=5000, total=30000) -> uncached=5000, cached=20000, out=5000
	// Plus embedded rate_limits (prolite weekly 34%).
	rootLines := strings.Join([]string{
		`{"timestamp":"2026-12-22T13:00:00Z","type":"session_meta","payload":{"id":"11111111-2222-3333-4444-555555555555"}}`,
		`{"timestamp":"2026-12-22T13:00:01Z","type":"turn_context","payload":{"model":"gpt-6.2-sol"}}`,
		`{"timestamp":"2026-12-22T13:05:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":20000},"last_token_usage":{"input_tokens":18000,"cached_input_tokens":15000,"cache_write_input_tokens":0,"output_tokens":2000,"total_tokens":20000}}}}`,
		`{"timestamp":"2026-12-22T13:05:02Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":20000},"last_token_usage":{"input_tokens":18000,"cached_input_tokens":15000,"cache_write_input_tokens":0,"output_tokens":2000,"total_tokens":20000}}}}`,
		`{"timestamp":"2026-12-22T13:06:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":4000},"last_token_usage":{"input_tokens":3500,"cached_input_tokens":0,"output_tokens":500,"total_tokens":4000}}}}`,
		`{"timestamp":"2026-12-22T13:10:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":50000},"last_token_usage":{"input_tokens":25000,"cached_input_tokens":20000,"cache_write_input_tokens":0,"output_tokens":5000,"total_tokens":30000}},"rate_limits":{"limit_id":"codex","plan_type":"prolite","primary":{"used_percent":34.0,"resets_at":1798376181,"window_minutes":10080}}}}`,
	}, "\n") + "\n"
	rootPath := filepath.Join(dayDir, "rollout-2026-12-22-11111111-2222-3333-4444-555555555555.jsonl")
	if err := os.WriteFile(rootPath, []byte(rootLines), 0o644); err != nil {
		t.Fatalf("write root rollout: %v", err)
	}

	// Forked child session whose first cumulative total copies 500,000 parent tokens while last_token_usage is 2,000.
	// Must latch baseline at 500,000 and count ONLY the 2,000 new tokens (never 500,000!).
	forkLines := strings.Join([]string{
		`{"timestamp":"2026-12-22T14:00:00Z","type":"session_meta","payload":{"id":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","forked_from_id":"11111111-2222-3333-4444-555555555555"}}`,
		`{"timestamp":"2026-12-22T14:00:01Z","type":"turn_context","payload":{"model":"gpt-5-mini"}}`,
		`{"timestamp":"2026-12-22T14:05:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":500000},"last_token_usage":{"input_tokens":1500,"cached_input_tokens":1000,"output_tokens":500,"total_tokens":2000}}}}`,
	}, "\n") + "\n"
	forkPath := filepath.Join(dayDir, "rollout-2026-12-22-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl")
	if err := os.WriteFile(forkPath, []byte(forkLines), 0o644); err != nil {
		t.Fatalf("write fork rollout: %v", err)
	}

	now := mustParseRFC3339Test(t, "2026-12-22T15:00:00Z")
	steps, latestRL, scanned := scanCodexLocalSessions(codexHome, now)
	if !scanned {
		t.Fatalf("expected scanned=true")
	}
	if len(steps) != 3 {
		t.Fatalf("expected exactly 3 deduplicated steps (2 root + 1 fork), got %d: %+v", len(steps), steps)
	}
	if latestRL == nil {
		t.Fatalf("expected latestRL extracted from root session")
	}

	customProv := &codexCustomProviderMeta{
		ID:          "seasun",
		Name:        "Seasun Gateway",
		BaseURLHost: "https://aihub.seasungame.com",
	}
	items := buildCodexCustomProviderTranscriptSnapshot(latestRL.Raw, latestRL.SampledAt, customProv, &codexAccountMeta{
		Email:    "personal-free@example.com",
		PlanType: "free",
	})
	items = enrichCodexQuotasWithLocalUsage(items, steps, scanned, now)
	if len(items) != 1 {
		t.Fatalf("expected 1 quota item, got %d", len(items))
	}
	if items[0].Source != "local_transcript" || items[0].UsedPercent != 34 {
		t.Fatalf("unexpected quota snapshot: source=%s used=%v", items[0].Source, items[0].UsedPercent)
	}

	var detail struct {
		PlanType             string `json:"planType"`
		ProviderMode         string `json:"providerMode"`
		LocalAppUsageScanned bool   `json:"localAppUsageScanned"`
		LocalAppUsage7d      struct {
			Turns               int     `json:"turns"`
			UncachedInputTokens int64   `json:"uncachedInputTokens"`
			CacheReadTokens     int64   `json:"cacheReadTokens"`
			OutputTokens        int64   `json:"outputTokens"`
			TotalTokens         int64   `json:"totalTokens"`
			EquivalentCostUsd   float64 `json:"equivalentCostUsd"`
			ByConv              map[string]struct {
				Turns       int   `json:"turns"`
				TotalTokens int64 `json:"totalTokens"`
			} `json:"byConv"`
			ByModel map[string]struct {
				Turns       int   `json:"turns"`
				TotalTokens int64 `json:"totalTokens"`
			} `json:"byModel"`
		} `json:"localAppUsage7d"`
	}
	if err := json.Unmarshal(items[0].Detail, &detail); err != nil {
		t.Fatalf("unmarshal detail: %v", err)
	}
	if detail.PlanType != "prolite" || detail.ProviderMode != "custom" || !detail.LocalAppUsageScanned {
		t.Fatalf("unexpected metadata: %+v", detail)
	}
	// Root: uncached=8000, cached=35000, out=7000 (total=50000)
	// Fork: uncached=500, cached=1000, out=500 (total=2000)
	// Combined: turns=3, uncached=8500, cached=36000, out=7500, total=52000
	if detail.LocalAppUsage7d.Turns != 3 ||
		detail.LocalAppUsage7d.UncachedInputTokens != 8500 ||
		detail.LocalAppUsage7d.CacheReadTokens != 36000 ||
		detail.LocalAppUsage7d.OutputTokens != 7500 ||
		detail.LocalAppUsage7d.TotalTokens != 52000 {
		t.Fatalf("unexpected 7d local totals: %+v", detail.LocalAppUsage7d)
	}
	if detail.LocalAppUsage7d.ByConv["11111111-2222-3333-4444-555555555555"].TotalTokens != 50000 {
		t.Fatalf("expected root session byConv=50000, got %+v", detail.LocalAppUsage7d.ByConv)
	}
	if detail.LocalAppUsage7d.ByConv["aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"].TotalTokens != 2000 {
		t.Fatalf("expected forked session byConv=2000 (no 500k inflation), got %+v", detail.LocalAppUsage7d.ByConv)
	}
	if detail.LocalAppUsage7d.ByModel["gpt-6.2-sol"].Turns != 2 || detail.LocalAppUsage7d.ByModel["gpt-5-mini"].Turns != 1 {
		t.Fatalf("unexpected byModel breakdown: %+v", detail.LocalAppUsage7d.ByModel)
	}
}

func mustParseRFC3339Test(t *testing.T, s string) time.Time {
	t.Helper()
	ts, err := time.Parse(time.RFC3339, s)
	if err != nil {
		t.Fatalf("parse %q: %v", s, err)
	}
	return ts
}

func TestScanCodexLocalSessionsIsolatesCustomChannelRollouts(t *testing.T) {
	now := mustParseRFC3339Test(t, "2026-12-22T15:00:00Z")

	// 1. Empty (missing sessions dir) -> scanned=false
	missingHome := filepath.Join(t.TempDir(), "does-not-exist")
	steps, latestRL, scanned := scanCodexLocalSessions(missingHome, now)
	if scanned || len(steps) != 0 || latestRL != nil {
		t.Fatalf("expected missing dir to return (nil, nil, false), got steps=%d rl=%v scanned=%v", len(steps), latestRL, scanned)
	}

	// 2. Empty (only cc_ch rollouts) -> scanned=true with empty steps and nil rate_limits
	onlyCustomHome := t.TempDir()
	onlyDayDir := filepath.Join(onlyCustomHome, "sessions", "2026", "12", "22")
	if err := os.MkdirAll(onlyDayDir, 0o755); err != nil {
		t.Fatalf("mkdir sessions: %v", err)
	}
	ccOnlyLines := strings.Join([]string{
		`{"timestamp":"2026-12-22T14:00:00Z","type":"session_meta","payload":{"id":"cccccccc-1111-2222-3333-444444444444","model_provider":"cc_ch"}}`,
		`{"timestamp":"2026-12-22T14:01:00Z","type":"turn_context","payload":{"model":"deepseek-v4"}}`,
		`{"timestamp":"2026-12-22T14:05:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":120000},"last_token_usage":{"input_tokens":100000,"cached_input_tokens":20000,"output_tokens":20000,"total_tokens":120000}},"rate_limits":{"limit_id":"codex","plan_type":"free","primary":{"used_percent":98.0,"resets_at":1798376181,"window_minutes":300}}}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(onlyDayDir, "rollout-cc-only.jsonl"), []byte(ccOnlyLines), 0o644); err != nil {
		t.Fatalf("write cc_ch rollout: %v", err)
	}
	steps, latestRL, scanned = scanCodexLocalSessions(onlyCustomHome, now)
	if !scanned || len(steps) != 0 || latestRL != nil {
		t.Fatalf("expected cc_ch-only dir to return (empty, nil, true), got steps=%d rl=%v scanned=%v", len(steps), latestRL, scanned)
	}

	// 3. Ready + Streaming/Burst: mix missing provider, openai (with response_item mentioning cc_ch),
	//    other host custom provider (seasun), and cc_ch variants (standard, camelCase/case-insensitive,
	//    nested meta, late turn_context, late session_meta).
	mixedHome := t.TempDir()
	mixedDir := filepath.Join(mixedHome, "sessions", "2026", "12", "22")
	if err := os.MkdirAll(mixedDir, 0o755); err != nil {
		t.Fatalf("mkdir mixed sessions: %v", err)
	}
	writeRollout := func(name string, lines ...string) string {
		p := filepath.Join(mixedDir, name)
		if err := os.WriteFile(p, []byte(strings.Join(lines, "\n")+"\n"), 0o644); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
		return p
	}

	// Missing model_provider -> kept (10,000 tokens, older rate_limits 22%)
	writeRollout("rollout-missing-provider.jsonl",
		`{"timestamp":"2026-12-22T12:00:00Z","type":"session_meta","payload":{"id":"11111111-1111-1111-1111-111111111111"}}`,
		`{"timestamp":"2026-12-22T12:00:01Z","type":"turn_context","payload":{"model":"gpt-5.4"}}`,
		`{"timestamp":"2026-12-22T12:05:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":10000},"last_token_usage":{"input_tokens":8000,"cached_input_tokens":2000,"output_tokens":2000,"total_tokens":10000}},"rate_limits":{"limit_id":"codex","plan_type":"pro","primary":{"used_percent":22.0,"resets_at":1798376181,"window_minutes":300}}}}`,
	)
	// Explicit openai + chat payload quoting "session_meta" & "cc_ch" -> kept (5,000 tokens)
	writeRollout("rollout-openai.jsonl",
		`{"timestamp":"2026-12-22T12:30:00Z","type":"session_meta","payload":{"id":"22222222-2222-2222-2222-222222222222","model_provider":"openai"}}`,
		`{"timestamp":"2026-12-22T12:30:01Z","type":"response_item","payload":{"type":"message","role":"user","content":"Check session_meta model_provider=\"cc_ch\" handling"}}`,
		`{"timestamp":"2026-12-22T12:31:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":5000},"last_token_usage":{"input_tokens":4000,"cached_input_tokens":1000,"output_tokens":1000,"total_tokens":5000}}}}`,
	)
	// Host-configured custom provider (non-cc_ch) -> kept (15,000 tokens, fresher rate_limits 34% prolite)
	writeRollout("rollout-seasun.jsonl",
		`{"timestamp":"2026-12-22T13:00:00Z","type":"session_meta","payload":{"id":"33333333-3333-3333-3333-333333333333","model_provider":"seasun"}}`,
		`{"timestamp":"2026-12-22T13:00:01Z","type":"turn_context","payload":{"model":"gpt-6.2-sol"}}`,
		`{"timestamp":"2026-12-22T13:10:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":15000},"last_token_usage":{"input_tokens":12000,"cached_input_tokens":4000,"output_tokens":3000,"total_tokens":15000}},"rate_limits":{"limit_id":"codex","plan_type":"prolite","primary":{"used_percent":34.0,"resets_at":1798376181,"window_minutes":10080}}}}`,
	)
	// Standard cc_ch rollout with much newer 99% rate_limits and 300k tokens -> excluded
	writeRollout("rollout-cc-standard.jsonl",
		`{"timestamp":"2026-12-22T14:30:00Z","type":"session_meta","payload":{"id":"44444444-4444-4444-4444-444444444444","model_provider":"cc_ch"}}`,
		`{"timestamp":"2026-12-22T14:30:01Z","type":"turn_context","payload":{"model":"deepseek-v4"}}`,
		`{"timestamp":"2026-12-22T14:35:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":300000},"last_token_usage":{"input_tokens":280000,"cached_input_tokens":100000,"output_tokens":20000,"total_tokens":300000}},"rate_limits":{"limit_id":"codex","plan_type":"free","primary":{"used_percent":99.0,"resets_at":1798376181,"window_minutes":300}}}}`,
	)
	// Case/whitespace + camelCase cc_ch -> excluded
	writeRollout("rollout-cc-camel.jsonl",
		`{"timestamp":"2026-12-22T14:40:00Z","type":"session_meta","payload":{"id":"55555555-5555-5555-5555-555555555555","modelProvider":" CC_CH "}}`,
		`{"timestamp":"2026-12-22T14:41:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":80000},"last_token_usage":{"input_tokens":70000,"output_tokens":10000,"total_tokens":80000}},"rate_limits":{"limit_id":"codex","plan_type":"free","primary":{"used_percent":97.0,"resets_at":1798376181,"window_minutes":300}}}}`,
	)
	// Late turn_context cc_ch arriving AFTER earlier token_count & rate_limits -> entire file excluded
	writeRollout("rollout-cc-late-turn.jsonl",
		`{"timestamp":"2026-12-22T14:42:00Z","type":"session_meta","payload":{"id":"66666666-6666-6666-6666-666666666666"}}`,
		`{"timestamp":"2026-12-22T14:43:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":60000},"last_token_usage":{"input_tokens":50000,"output_tokens":10000,"total_tokens":60000}},"rate_limits":{"limit_id":"codex","plan_type":"free","primary":{"used_percent":95.0,"resets_at":1798376181,"window_minutes":300}}}}`,
		`{"timestamp":"2026-12-22T14:44:00Z","type":"turn_context","payload":{"model":"qwen-3","model_provider":"cc_ch"}}`,
	)
	// Late session_meta cc_ch arriving AFTER earlier token_count & rate_limits -> entire file excluded
	writeRollout("rollout-cc-late-meta.jsonl",
		`{"timestamp":"2026-12-22T14:45:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":45000},"last_token_usage":{"input_tokens":40000,"output_tokens":5000,"total_tokens":45000}},"rate_limits":{"limit_id":"codex","plan_type":"free","primary":{"used_percent":96.0,"resets_at":1798376181,"window_minutes":300}}}}`,
		`{"timestamp":"2026-12-22T14:46:00Z","type":"session_meta","payload":{"id":"77777777-7777-7777-7777-777777777777","meta":{"model_provider":"cc_ch"}}}`,
	)

	steps, latestRL, scanned = scanCodexLocalSessions(mixedHome, now)
	if !scanned {
		t.Fatalf("expected scanned=true")
	}
	if len(steps) != 3 {
		t.Fatalf("expected exactly 3 non-cc_ch steps (missing + openai + seasun), got %d: %+v", len(steps), steps)
	}
	var totalTokens int64
	seenIDs := map[string]bool{}
	for _, st := range steps {
		seenIDs[st.SessionID] = true
		totalTokens += st.UncachedInput + st.CacheWrite + st.CacheRead + st.Output
	}
	if totalTokens != 30000 {
		t.Fatalf("expected combined non-cc_ch totalTokens=30000, got %d", totalTokens)
	}
	for _, wantID := range []string{
		"11111111-1111-1111-1111-111111111111",
		"22222222-2222-2222-2222-222222222222",
		"33333333-3333-3333-3333-333333333333",
	} {
		if !seenIDs[wantID] {
			t.Fatalf("expected non-cc_ch session %s to be included, got %v", wantID, seenIDs)
		}
	}
	if latestRL == nil {
		t.Fatalf("expected non-nil latestRL from seasun rollout")
	}
	parsedRL := parseCodexRateLimits(latestRL.Raw, "local_transcript")
	if len(parsedRL) != 1 || parsedRL[0].UsedPercent != 34.0 {
		t.Fatalf("expected latestRL from seasun (34%%), not newer cc_ch (95-99%%), got %+v", parsedRL)
	}

	// 4. Offline/Queued: cache invalidation when file grows/modtime updates and after cache reset (restart)
	dynHome := t.TempDir()
	dynDir := filepath.Join(dynHome, "sessions", "2026", "12", "22")
	if err := os.MkdirAll(dynDir, 0o755); err != nil {
		t.Fatalf("mkdir dyn sessions: %v", err)
	}
	dynPath := filepath.Join(dynDir, "rollout-dynamic.jsonl")
	initialContent := strings.Join([]string{
		`{"timestamp":"2026-12-22T14:50:00Z","type":"session_meta","payload":{"id":"88888888-8888-8888-8888-888888888888"}}`,
		`{"timestamp":"2026-12-22T14:51:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":9000},"last_token_usage":{"input_tokens":7000,"output_tokens":2000,"total_tokens":9000}},"rate_limits":{"limit_id":"codex","plan_type":"pro","primary":{"used_percent":55.0,"resets_at":1798376181,"window_minutes":300}}}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(dynPath, []byte(initialContent), 0o644); err != nil {
		t.Fatalf("write initial dynamic rollout: %v", err)
	}
	steps, latestRL, scanned = scanCodexLocalSessions(dynHome, now)
	if !scanned || len(steps) != 1 || latestRL == nil {
		t.Fatalf("expected initial dynamic rollout included, got steps=%d rl=%v scanned=%v", len(steps), latestRL, scanned)
	}

	// Append late cc_ch metadata -> size & modtime change -> cache must re-parse and exclude whole file
	updatedContent := initialContent + `{"timestamp":"2026-12-22T14:52:00Z","type":"turn_context","payload":{"model":"deepseek-v4","model_provider":"cc_ch"}}` + "\n"
	if err := os.WriteFile(dynPath, []byte(updatedContent), 0o644); err != nil {
		t.Fatalf("update dynamic rollout: %v", err)
	}
	bumpTime := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(dynPath, bumpTime, bumpTime)

	steps, latestRL, scanned = scanCodexLocalSessions(dynHome, now)
	if !scanned || len(steps) != 0 || latestRL != nil {
		t.Fatalf("expected updated cc_ch rollout excluded after size/mtime change, got steps=%d rl=%v scanned=%v", len(steps), latestRL, scanned)
	}

	// Simulate host restart (empty cache) -> stays excluded
	codexLocalCacheMu.Lock()
	clear(codexLocalCache)
	codexLocalCacheMu.Unlock()

	steps, latestRL, scanned = scanCodexLocalSessions(dynHome, now)
	if !scanned || len(steps) != 0 || latestRL != nil {
		t.Fatalf("expected cc_ch rollout to remain excluded after restart rescan, got steps=%d rl=%v scanned=%v", len(steps), latestRL, scanned)
	}
}

func TestIsCodexCustomChannelProviderFieldVariants(t *testing.T) {
	for _, tc := range []struct {
		name     string
		provider string
		want     bool
	}{
		{name: "exact", provider: "cc_ch", want: true},
		{name: "case_and_whitespace", provider: "  CC_CH\t", want: true},
		{name: "other_custom_provider", provider: "seasun", want: false},
		{name: "native_openai", provider: "openai", want: false},
		{name: "empty", provider: "", want: false},
	} {
		if got := isCodexCustomChannelProvider(tc.provider); got != tc.want {
			t.Fatalf("%s: isCodexCustomChannelProvider(%q)=%v, want %v", tc.name, tc.provider, got, tc.want)
		}
	}

	for _, tc := range []struct {
		name string
		raw  string
		want bool
	}{
		{name: "snake_top", raw: `{"model_provider":"cc_ch"}`, want: true},
		{name: "camel_top", raw: `{"modelProvider":" CC_CH "}`, want: true},
		{name: "snake_id_top", raw: `{"model_provider_id":"cc_ch"}`, want: true},
		{name: "camel_id_top", raw: `{"modelProviderId":"cc_ch"}`, want: true},
		{name: "nested_meta_snake", raw: `{"meta":{"model_provider":"cc_ch"}}`, want: true},
		{name: "nested_meta_camel", raw: `{"meta":{"modelProviderId":"cc_ch"}}`, want: true},
		{name: "meta_string", raw: `{"model_provider":"openai","meta":"cc_ch"}`, want: false},
		{name: "meta_array", raw: `{"model_provider":"openai","meta":["cc_ch"]}`, want: false},
		{name: "meta_null", raw: `{"model_provider":"openai","meta":null}`, want: false},
		{name: "other_provider", raw: `{"model_provider":"seasun"}`, want: false},
	} {
		var p rawCodexProviderFields
		if err := json.Unmarshal([]byte(tc.raw), &p); err != nil {
			t.Fatalf("%s: unmarshal %s: %v", tc.name, tc.raw, err)
		}
		if got := p.isCustomChannel(); got != tc.want {
			t.Fatalf("%s: isCustomChannel(%s)=%v, want %v", tc.name, tc.raw, got, tc.want)
		}
	}
}

func TestScanCodexLocalSessionsCustomChannelVariantsAndMalformedLines(t *testing.T) {
	now := mustParseRFC3339Test(t, "2026-12-22T15:00:00Z")
	codexHome := t.TempDir()
	dayDir := filepath.Join(codexHome, "sessions", "2026", "12", "22")
	if err := os.MkdirAll(dayDir, 0o755); err != nil {
		t.Fatalf("mkdir sessions: %v", err)
	}
	writeRollout := func(name string, lines ...string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dayDir, name), []byte(strings.Join(lines, "\n")+"\n"), 0o644); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}

	// Excluded: session_meta snake model_provider_id.
	writeRollout("rollout-cc-provider-id.jsonl",
		`{"timestamp":"2026-12-22T14:00:00Z","type":"session_meta","payload":{"id":"10101010-1111-2222-3333-444444444444","model_provider_id":"cc_ch"}}`,
		`{"timestamp":"2026-12-22T14:01:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":11111},"last_token_usage":{"input_tokens":10000,"output_tokens":1111,"total_tokens":11111}},"rate_limits":{"limit_id":"codex","plan_type":"free","primary":{"used_percent":99.0,"resets_at":1798376181,"window_minutes":300}}}}`,
	)
	// Excluded: turn_context camelCase modelProviderId with case/whitespace.
	writeRollout("rollout-cc-turn-camel-id.jsonl",
		`{"timestamp":"2026-12-22T14:02:00Z","type":"session_meta","payload":{"id":"20202020-1111-2222-3333-444444444444","model_provider":"openai"}}`,
		`{"timestamp":"2026-12-22T14:03:00Z","type":"turn_context","payload":{"model":"gpt-5.4","modelProviderId":" CC_CH "}}`,
		`{"timestamp":"2026-12-22T14:04:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":22222},"last_token_usage":{"input_tokens":20000,"output_tokens":2222,"total_tokens":22222}},"rate_limits":{"limit_id":"codex","plan_type":"free","primary":{"used_percent":98.0,"resets_at":1798376181,"window_minutes":300}}}}`,
	)
	// Excluded: nested meta on turn_context with camelCase provider id.
	writeRollout("rollout-cc-turn-meta.jsonl",
		`{"timestamp":"2026-12-22T14:05:00Z","type":"session_meta","payload":{"id":"30303030-1111-2222-3333-444444444444"}}`,
		`{"timestamp":"2026-12-22T14:06:00Z","type":"turn_context","payload":{"model":"deepseek-v4","meta":{"modelProviderId":"cc_ch"}}}`,
		`{"timestamp":"2026-12-22T14:07:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":33333},"last_token_usage":{"input_tokens":30000,"output_tokens":3333,"total_tokens":33333}},"rate_limits":{"limit_id":"codex","plan_type":"free","primary":{"used_percent":97.0,"resets_at":1798376181,"window_minutes":300}}}}`,
	)
	// Excluded: non-string session_meta.id forces the fallback provider field decode.
	writeRollout("rollout-cc-fallback-meta.jsonl",
		`{"timestamp":"2026-12-22T14:08:00Z","type":"session_meta","payload":{"id":123456,"model_provider":"cc_ch"}}`,
		`{"timestamp":"2026-12-22T14:09:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":44444},"last_token_usage":{"input_tokens":40000,"output_tokens":4444,"total_tokens":44444}},"rate_limits":{"limit_id":"codex","plan_type":"free","primary":{"used_percent":96.0,"resets_at":1798376181,"window_minutes":300}}}}`,
	)
	// Excluded: non-string turn_context.model forces the fallback provider field decode.
	writeRollout("rollout-cc-fallback-turn.jsonl",
		`{"timestamp":"2026-12-22T14:10:00Z","type":"session_meta","payload":{"id":"50505050-1111-2222-3333-444444444444"}}`,
		`{"timestamp":"2026-12-22T14:11:00Z","type":"turn_context","payload":{"model":42,"model_provider":"cc_ch"}}`,
		`{"timestamp":"2026-12-22T14:12:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":55555},"last_token_usage":{"input_tokens":50000,"output_tokens":5555,"total_tokens":55555}},"rate_limits":{"limit_id":"codex","plan_type":"free","primary":{"used_percent":95.0,"resets_at":1798376181,"window_minutes":300}}}}`,
	)
	// Kept: malformed/truncated lines and non-object provider meta values are isolated, valid usage remains.
	writeRollout("rollout-kept-malformed.jsonl",
		`{"timestamp":"2026-12-22T14:13:00Z","type":"session_meta","payload":{"id":"60606060-1111-2222-3333-444444444444","model_provider":"openai","meta":"cc_ch"}}`,
		`{"timestamp":"2026-12-22T14:14:00Z","type":"turn_context","payload":{"model":"gpt-6.2-sol","meta":["cc_ch"]}}`,
		`{"timestamp":"2026-12-22T14:14:30Z","type":"turn_context","payload":{"model":broken`,
		`not-json-mentions-"session_meta"-and-"cc_ch"`,
		`{"timestamp":"2026-12-22T14:15:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":7777},"last_token_usage":{"input_tokens":7000,"output_tokens":777,"total_tokens":7777}},"rate_limits":{"limit_id":"codex","plan_type":"pro","primary":{"used_percent":27.0,"resets_at":1798376181,"window_minutes":300}}}}`,
	)

	steps, latestRL, scanned := scanCodexLocalSessions(codexHome, now)
	if !scanned {
		t.Fatalf("expected scanned=true")
	}
	if len(steps) != 1 || steps[0].SessionID != "60606060-1111-2222-3333-444444444444" ||
		steps[0].UncachedInput+steps[0].CacheWrite+steps[0].CacheRead+steps[0].Output != 7777 {
		t.Fatalf("expected only kept non-cc_ch step (7777 tokens), got %+v", steps)
	}
	if latestRL == nil {
		t.Fatalf("expected non-nil latestRL from kept rollout")
	}
	parsedRL := parseCodexRateLimits(latestRL.Raw, "local_transcript")
	if len(parsedRL) != 1 || parsedRL[0].UsedPercent != 27.0 {
		t.Fatalf("expected kept rollout rate limit 27%%, got %+v", parsedRL)
	}

	if s, rl := parseCodexSessionUsageFile(filepath.Join(dayDir, "missing-rollout.jsonl")); len(s) != 0 || rl != nil {
		t.Fatalf("expected deterministic empty result for missing file, got steps=%+v rl=%+v", s, rl)
	}
}

func TestScanCodexLocalSessionsStreamingConvergenceAndCacheBounds(t *testing.T) {
	now := mustParseRFC3339Test(t, "2026-12-22T15:00:00Z")
	home := t.TempDir()
	dayDir := filepath.Join(home, "sessions", "2026", "12", "22")
	if err := os.MkdirAll(dayDir, 0o755); err != nil {
		t.Fatalf("mkdir sessions: %v", err)
	}
	rolloutPath := filepath.Join(dayDir, "rollout-streaming.jsonl")
	prefix := strings.Join([]string{
		`{"timestamp":"2026-12-22T14:00:00Z","type":"session_meta","payload":{"id":"70707070-1111-2222-3333-444444444444"}}`,
		`{"timestamp":"2026-12-22T14:01:00Z","type":"turn_context","payload":{"model":"gpt-6.2-sol"}}`,
		`{"timestamp":"2026-12-22T14:02:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":9000},"last_token_usage":{"input_tokens":8000,"output_tokens":1000,"total_tokens":9000}},"rate_limits":{"limit_id":"codex","plan_type":"pro","primary":{"used_percent":71.0,"resets_at":1798376181,"window_minutes":300}}}}`,
	}, "\n") + "\n"
	partialTail := `{"timestamp":"2026-12-22T14:03:00Z","type":"turn_context","payload":{"model":"deepseek-v4","model_provider":"cc_ch"`
	if err := os.WriteFile(rolloutPath, []byte(prefix+partialTail), 0o644); err != nil {
		t.Fatalf("write partial rollout: %v", err)
	}

	// Mid-write burst: incomplete cc_ch metadata line is skipped safely while earlier valid usage stays readable.
	steps, latestRL, scanned := scanCodexLocalSessions(home, now)
	if !scanned || len(steps) != 1 || latestRL == nil {
		t.Fatalf("expected partial write to keep valid step, got scanned=%v steps=%d rl=%v", scanned, len(steps), latestRL)
	}

	// Once the writer completes the cc_ch turn_context line, cache invalidates and the whole file converges to excluded.
	completed := prefix + partialTail + "}}\n"
	if err := os.WriteFile(rolloutPath, []byte(completed), 0o644); err != nil {
		t.Fatalf("write completed rollout: %v", err)
	}
	bumpTime := time.Now().Add(2 * time.Second)
	if err := os.Chtimes(rolloutPath, bumpTime, bumpTime); err != nil {
		t.Fatalf("chtimes: %v", err)
	}
	steps, latestRL, scanned = scanCodexLocalSessions(home, now)
	if !scanned || len(steps) != 0 || latestRL != nil {
		t.Fatalf("expected completed cc_ch rollout to converge to excluded, got steps=%d rl=%v scanned=%v", len(steps), latestRL, scanned)
	}

	// Bounded cache: seed past the cap, then verify burst scans reset and stay bounded.
	codexLocalCacheMu.Lock()
	codexLocalCache = make(map[string]cachedCodexSessionFile, maxCodexLocalCacheEntries+4)
	for i := 0; i < maxCodexLocalCacheEntries+2; i++ {
		codexLocalCache[filepath.Join(home, "sessions", fmt.Sprintf("seed-%d.jsonl", i))] = cachedCodexSessionFile{Size: 1, ModNano: 1}
	}
	codexLocalCacheMu.Unlock()
	t.Cleanup(func() {
		codexLocalCacheMu.Lock()
		clear(codexLocalCache)
		codexLocalCacheMu.Unlock()
	})

	const workers = 8
	type scanResult struct {
		steps   int
		rl      bool
		scanned bool
	}
	results := make(chan scanResult, workers)
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			s, rl, sc := scanCodexLocalSessions(home, now)
			results <- scanResult{steps: len(s), rl: rl != nil, scanned: sc}
		}()
	}
	wg.Wait()
	close(results)
	for r := range results {
		if !r.scanned || r.steps != 0 || r.rl {
			t.Fatalf("expected concurrent scans to converge to empty excluded result, got %+v", r)
		}
	}
	codexLocalCacheMu.Lock()
	cacheLen := len(codexLocalCache)
	codexLocalCacheMu.Unlock()
	if cacheLen > maxCodexLocalCacheEntries+1 {
		t.Fatalf("expected cache bounded near %d entries after burst, got %d", maxCodexLocalCacheEntries, cacheLen)
	}
}

func TestPollQuotaIsolatesCustomChannelRolloutsEndToEnd(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	codexHome := t.TempDir()
	now := time.Now().UTC()
	dayDir := filepath.Join(codexHome, "sessions", now.Format("2006"), now.Format("01"), now.Format("02"))
	if err := os.MkdirAll(dayDir, 0o755); err != nil {
		t.Fatalf("mkdir sessions: %v", err)
	}

	tNative := now.Add(-15 * time.Minute).Format(time.RFC3339)
	tCC := now.Add(-2 * time.Minute).Format(time.RFC3339)
	resetUnix := now.Add(4 * time.Hour).Unix()

	// 1. Custom provider host with ONLY a cc_ch rollout -> must NOT adopt cc_ch rate_limits,
	//    falls back cleanly to provider_meta.
	ccPath := filepath.Join(dayDir, "rollout-cc-ch.jsonl")
	ccBody := fmt.Sprintf(
		"%s\n%s\n",
		`{"timestamp":"`+tCC+`","type":"session_meta","payload":{"id":"aaaa1111-2222-3333-4444-555555555555","model_provider":"cc_ch"}}`,
		fmt.Sprintf(`{"timestamp":%q,"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":250000},"last_token_usage":{"input_tokens":200000,"output_tokens":50000,"total_tokens":250000}},"rate_limits":{"limit_id":"codex","plan_type":"free","primary":{"used_percent":99.0,"resets_at":%d,"window_minutes":300}}}}`, tCC, resetUnix),
	)
	if err := os.WriteFile(ccPath, []byte(ccBody), 0o644); err != nil {
		t.Fatalf("write cc_ch rollout: %v", err)
	}

	t.Setenv("CC_BIN_CODEX", exe)
	t.Setenv("CC_TEST_MOCK_CODEX_SERVER", "1")
	t.Setenv("CC_TEST_MOCK_CODEX_HOME", codexHome)
	t.Setenv("CC_TEST_MOCK_CONFIG_READ", `{"config":{"model_provider":"seasun","model_providers":{"seasun":{"name":"Seasun","base_url":"https://aihub.seasungame.com/v1","wire_api":"responses"}}}}`)

	adapter := New()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	items, err := adapter.PollQuota(ctx, t.TempDir())
	if err != nil {
		t.Fatalf("PollQuota (custom provider, cc_ch only): %v", err)
	}
	if len(items) != 1 || items[0].Source != "provider_meta" {
		t.Fatalf("expected provider_meta fallback when only cc_ch rollout exists, got %+v", items)
	}

	// 2. Add a real seasun rollout (older than cc_ch) -> PollQuota must pick seasun rate_limits (31%)
	//    and exclude cc_ch's 250k tokens from localAppUsage7d.
	seasunPath := filepath.Join(dayDir, "rollout-seasun.jsonl")
	seasunBody := fmt.Sprintf(
		"%s\n%s\n%s\n",
		`{"timestamp":"`+tNative+`","type":"session_meta","payload":{"id":"bbbb1111-2222-3333-4444-555555555555","model_provider":"seasun"}}`,
		`{"timestamp":"`+tNative+`","type":"turn_context","payload":{"model":"gpt-6.2-sol"}}`,
		fmt.Sprintf(`{"timestamp":%q,"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":12000},"last_token_usage":{"input_tokens":10000,"cached_input_tokens":3000,"output_tokens":2000,"total_tokens":12000}},"rate_limits":{"limit_id":"codex","plan_type":"prolite","primary":{"used_percent":31.0,"resets_at":%d,"window_minutes":10080}}}}`, tNative, resetUnix),
	)
	if err := os.WriteFile(seasunPath, []byte(seasunBody), 0o644); err != nil {
		t.Fatalf("write seasun rollout: %v", err)
	}

	items, err = adapter.PollQuota(ctx, t.TempDir())
	if err != nil {
		t.Fatalf("PollQuota (custom provider, seasun + cc_ch): %v", err)
	}
	if len(items) != 1 || items[0].Source != "local_transcript" || items[0].UsedPercent != 31.0 {
		t.Fatalf("expected seasun local_transcript at 31%%, got %+v", items)
	}
	var detail struct {
		PlanType             string `json:"planType"`
		LocalAppUsageScanned bool   `json:"localAppUsageScanned"`
		LocalAppUsage7d      struct {
			Turns       int   `json:"turns"`
			TotalTokens int64 `json:"totalTokens"`
		} `json:"localAppUsage7d"`
	}
	if err := json.Unmarshal(items[0].Detail, &detail); err != nil {
		t.Fatalf("unmarshal detail: %v", err)
	}
	if detail.PlanType != "prolite" || !detail.LocalAppUsageScanned || detail.LocalAppUsage7d.Turns != 1 || detail.LocalAppUsage7d.TotalTokens != 12000 {
		t.Fatalf("expected only seasun usage (1 turn, 12000 tokens), got %+v", detail)
	}

	// 3. Native OpenAI mode -> active_rpc enriched with ONLY non-cc_ch local usage (12000, not 262000).
	t.Setenv("CC_TEST_MOCK_CONFIG_READ", `{"config":{"model_provider":"openai"}}`)
	t.Setenv("CC_TEST_MOCK_RATE_LIMITS", fmt.Sprintf(`{"rateLimits":{"limitId":"codex","planType":"pro","primary":{"usedPercent":18,"resetsAt":%d,"windowDurationMins":300}}}`, resetUnix))
	items, err = adapter.PollQuota(ctx, t.TempDir())
	if err != nil {
		t.Fatalf("PollQuota (native openai + cc_ch): %v", err)
	}
	if len(items) != 1 || items[0].Source != "active_rpc" || items[0].UsedPercent != 18 {
		t.Fatalf("expected active_rpc at 18%%, got %+v", items)
	}
	detail = struct {
		PlanType             string `json:"planType"`
		LocalAppUsageScanned bool   `json:"localAppUsageScanned"`
		LocalAppUsage7d      struct {
			Turns       int   `json:"turns"`
			TotalTokens int64 `json:"totalTokens"`
		} `json:"localAppUsage7d"`
	}{}
	if err := json.Unmarshal(items[0].Detail, &detail); err != nil {
		t.Fatalf("unmarshal native detail: %v", err)
	}
	if !detail.LocalAppUsageScanned || detail.LocalAppUsage7d.Turns != 1 || detail.LocalAppUsage7d.TotalTokens != 12000 {
		t.Fatalf("expected native PollQuota localAppUsage7d to exclude cc_ch (1 turn, 12000 tokens), got %+v", detail)
	}

	// 4. Edge recovery: native OpenAI with ONLY a cc_ch rollout -> zero local usage, never 250k.
	if err := os.Remove(seasunPath); err != nil {
		t.Fatalf("remove seasun rollout: %v", err)
	}
	items, err = adapter.PollQuota(ctx, t.TempDir())
	if err != nil {
		t.Fatalf("PollQuota (native openai + cc_ch only): %v", err)
	}
	if len(items) != 1 || items[0].Source != "active_rpc" || items[0].UsedPercent != 18 {
		t.Fatalf("expected active_rpc at 18%% with cc_ch-only rollouts, got %+v", items)
	}
	detail = struct {
		PlanType             string `json:"planType"`
		LocalAppUsageScanned bool   `json:"localAppUsageScanned"`
		LocalAppUsage7d      struct {
			Turns       int   `json:"turns"`
			TotalTokens int64 `json:"totalTokens"`
		} `json:"localAppUsage7d"`
	}{}
	if err := json.Unmarshal(items[0].Detail, &detail); err != nil {
		t.Fatalf("unmarshal native cc_ch-only detail: %v", err)
	}
	if !detail.LocalAppUsageScanned || detail.LocalAppUsage7d.Turns != 0 || detail.LocalAppUsage7d.TotalTokens != 0 {
		t.Fatalf("expected cc_ch-only rollouts to contribute zero local usage, got %+v", detail)
	}
}
