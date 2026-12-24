package codex

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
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
