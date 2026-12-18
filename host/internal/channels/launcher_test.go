package channels

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/redact"
)

func TestPrepareLaunchClaudeSlotsAndURLNormalization(t *testing.T) {
	secret := "tok_" + "CLAUDE_SLOT_SECRET_1234"
	launch, err := PrepareLaunch(protocol.HarnessKindClaude, "glm-5-coding", &protocol.RuntimeChannelConfig{
		ChannelId:    "ch_glm",
		Slug:         "glm",
		Name:         "GLM Plan",
		WireProtocol: protocol.ChannelWireProtocolAnthropicMessages,
		AuthMode:     protocol.ChannelAuthModeBearer,
		BaseUrl:      "https://api.example.com/anthropic/v1/",
		ApiKey:       secret,
		ClaudeSlots: &protocol.ClaudeSlotMapping{
			HaikuModel: "glm-5-flash",
		},
	})
	if err != nil {
		t.Fatalf("PrepareLaunch: %v", err)
	}

	// Trailing /v1/ stripped so Claude SDK won't request /v1/v1/messages
	if got := launch.Env.Set["ANTHROPIC_BASE_URL"]; got != "https://api.example.com/anthropic" {
		t.Fatalf("unexpected ANTHROPIC_BASE_URL: %s", got)
	}
	if got := launch.Env.Set["ANTHROPIC_DEFAULT_HAIKU_MODEL"]; got != "glm-5-flash" {
		t.Fatalf("expected haiku slot override, got %s", got)
	}
	if got := launch.Env.Set["ANTHROPIC_DEFAULT_SONNET_MODEL"]; got != "glm-5-coding" {
		t.Fatalf("expected unmapped sonnet slot to fall back to selected model, got %s", got)
	}
	if red := redact.String("leaked " + secret); strings.Contains(red, secret) {
		t.Fatalf("expected secret registered in dynamic redactor while session active")
	}

	_ = launch.Close()
	if red := redact.String("after close " + secret); !strings.Contains(red, secret) {
		t.Fatalf("expected dynamic redactor entry cleaned up after Close()")
	}
}

func TestPrepareLaunchCodexAndDroidZeroPlaintextSecrets(t *testing.T) {
	secret := "tok_" + "ZERO_ARGV_SECRET_5678"

	// 1. Codex with custom headers -> uses loopback bridge so zero secret or header token appears in ExtraArgs
	codexLaunch, err := PrepareLaunch(protocol.HarnessKindCodex, "deepseek-reasoner", &protocol.RuntimeChannelConfig{
		ChannelId:    "ch_ds",
		Slug:         "deepseek",
		Name:         "DeepSeek",
		WireProtocol: protocol.ChannelWireProtocolOpenaiChatCompletions,
		AuthMode:     protocol.ChannelAuthModeBearer,
		BaseUrl:      "https://api.deepseek.com",
		ApiKey:       secret,
		CustomHeaders: []protocol.ChannelHeaderEntry{
			{Key: "X-Custom-Secret", Value: "hdr_" + "HIDDEN_VALUE_9999"},
		},
	})
	if err != nil {
		t.Fatalf("PrepareLaunch codex: %v", err)
	}
	joinedArgs := strings.Join(codexLaunch.ExtraArgs, " ")
	if strings.Contains(joinedArgs, secret) || strings.Contains(joinedArgs, "HIDDEN_VALUE") {
		t.Fatalf("secret leaked into CLI argv: %s", joinedArgs)
	}
	if codexLaunch.BridgeURL == "" {
		t.Fatalf("expected loopback bridge started for chat_completions on codex")
	}
	for _, wantFlag := range []string{
		`features.apps=false`,
		`features.memories=false`,
		`web_search="disabled"`,
	} {
		if !strings.Contains(joinedArgs, wantFlag) {
			t.Fatalf("expected Codex custom channel ExtraArgs to contain %q, got: %s", wantFlag, joinedArgs)
		}
	}
	_ = codexLaunch.Close()

	// 1b. Codex direct openai_responses channel (e.g. Ninfer/Qwen) -> no bridge, still disables OpenAI cloud apps/memories/web_search
	directCodex, err := PrepareLaunch(protocol.HarnessKindCodex, "qwen4-heretic-ud-iq4-xs-v2", &protocol.RuntimeChannelConfig{
		ChannelId:    "ch_qwen_resp",
		Slug:         "qwen",
		Name:         "qwen",
		WireProtocol: protocol.ChannelWireProtocolOpenaiResponses,
		AuthMode:     protocol.ChannelAuthModeBearer,
		BaseUrl:      "https://ninfer.example.com/v1",
		ApiKey:       secret,
	})
	if err != nil {
		t.Fatalf("PrepareLaunch direct codex: %v", err)
	}
	if directCodex.BridgeURL != "" {
		t.Fatalf("expected direct openai_responses channel without custom headers to bypass bridge, got %s", directCodex.BridgeURL)
	}
	directArgs := strings.Join(directCodex.ExtraArgs, " ")
	for _, wantFlag := range []string{
		`model_provider="cc_ch"`,
		`features.apps=false`,
		`features.memories=false`,
		`web_search="disabled"`,
	} {
		if !strings.Contains(directArgs, wantFlag) {
			t.Fatalf("expected direct Codex custom channel ExtraArgs to contain %q, got: %s", wantFlag, directArgs)
		}
	}
	_ = directCodex.Close()

	// 1c. Official Codex (nil channel) -> keeps default OpenAI apps/memories untouched
	officialCodex, err := PrepareLaunch(protocol.HarnessKindCodex, "gpt-6.2-sol", nil)
	if err != nil {
		t.Fatalf("PrepareLaunch official codex: %v", err)
	}
	if len(officialCodex.ExtraArgs) != 0 {
		t.Fatalf("expected official Codex launch to have no ExtraArgs, got: %v", officialCodex.ExtraArgs)
	}
	_ = officialCodex.Close()

	// 2. Droid -> routes via loopback bridge with ephemeral local token (zero real secret on disk!),
	// writes explicit id/index + sessionDefaultSettings.model, and deletes temp file on Close()
	droidLaunch, err := PrepareLaunch(protocol.HarnessKindDroid, "qwen3-coder-plus", &protocol.RuntimeChannelConfig{
		ChannelId:    "ch_qwen",
		Slug:         "qwen",
		Name:         "Qwen",
		WireProtocol: protocol.ChannelWireProtocolOpenaiChatCompletions,
		AuthMode:     protocol.ChannelAuthModeBearer,
		BaseUrl:      "https://dashscope.aliyuncs.com/compatible-mode/v1",
		ApiKey:       secret,
	})
	if err != nil {
		t.Fatalf("PrepareLaunch droid: %v", err)
	}
	if droidLaunch.EffectiveModel != "custom:qwen3-coder-plus" {
		t.Fatalf("unexpected droid effective model: %s", droidLaunch.EffectiveModel)
	}
	if droidLaunch.BridgeURL == "" {
		t.Fatalf("expected loopback bridge started for droid custom channel so apiKey never needs env interpolation")
	}
	if len(droidLaunch.ExtraArgs) != 2 || droidLaunch.ExtraArgs[0] != "--settings" {
		t.Fatalf("expected --settings <path>, got %v", droidLaunch.ExtraArgs)
	}
	settingsPath := droidLaunch.ExtraArgs[1]
	rawSettings, err := os.ReadFile(settingsPath)
	if err != nil {
		t.Fatalf("read temp droid settings: %v", err)
	}
	if strings.Contains(string(rawSettings), secret) {
		t.Fatalf("plaintext secret leaked to temp settings file!")
	}
	var parsedDroid struct {
		CustomModels []struct {
			ID       string `json:"id"`
			Index    int    `json:"index"`
			Model    string `json:"model"`
			BaseURL  string `json:"baseUrl"`
			APIKey   string `json:"apiKey"`
			Provider string `json:"provider"`
		} `json:"customModels"`
		SessionDefaultSettings struct {
			Model string `json:"model"`
		} `json:"sessionDefaultSettings"`
	}
	if err := json.Unmarshal(rawSettings, &parsedDroid); err != nil {
		t.Fatalf("unmarshal temp droid settings: %v", err)
	}
	if len(parsedDroid.CustomModels) != 1 {
		t.Fatalf("expected 1 customModel entry, got %d", len(parsedDroid.CustomModels))
	}
	cm := parsedDroid.CustomModels[0]
	if cm.ID != "custom:qwen3-coder-plus" || cm.Model != "qwen3-coder-plus" || cm.Provider != "anthropic" {
		t.Fatalf("unexpected customModel fields: %+v", cm)
	}
	if cm.BaseURL != droidLaunch.BridgeURL || !strings.HasPrefix(cm.APIKey, "cc_local_") {
		t.Fatalf("expected loopback bridge URL and ephemeral local token in settings, got baseUrl=%s apiKey=%s", cm.BaseURL, cm.APIKey)
	}
	if parsedDroid.SessionDefaultSettings.Model != "custom:qwen3-coder-plus" {
		t.Fatalf("expected sessionDefaultSettings.model set to custom:qwen3-coder-plus, got %q", parsedDroid.SessionDefaultSettings.Model)
	}
	_ = droidLaunch.Close()
	if _, err := os.Stat(settingsPath); !os.IsNotExist(err) {
		t.Fatalf("expected temp settings file deleted on Close()")
	}

	// DSH: loopback bridge + ephemeral --patch YAML (zero real upstream secret on disk)
	dshLaunch, err := PrepareLaunch(protocol.HarnessKindDsh, "deepseek-v4-pro", &protocol.RuntimeChannelConfig{
		ChannelId:    "ch_dsh",
		Name:         "Custom DeepSeek Gateway",
		WireProtocol: protocol.ChannelWireProtocolOpenaiChatCompletions,
		AuthMode:     protocol.ChannelAuthModeBearer,
		BaseUrl:      "https://gateway.example.invalid/v1",
		ApiKey:       secret,
	})
	if err != nil {
		t.Fatalf("PrepareLaunch(dsh) failed: %v", err)
	}
	if dshLaunch.EffectiveModel != "cc-channel/deepseek-v4-pro" || dshLaunch.BridgeURL == "" {
		t.Fatalf("unexpected dsh launch: model=%q bridge=%q", dshLaunch.EffectiveModel, dshLaunch.BridgeURL)
	}
	if len(dshLaunch.ExtraArgs) != 2 || dshLaunch.ExtraArgs[0] != "--patch" {
		t.Fatalf("expected --patch <file> extra args, got %v", dshLaunch.ExtraArgs)
	}
	patchPath := dshLaunch.ExtraArgs[1]
	rawPatch, err := os.ReadFile(patchPath)
	if err != nil {
		t.Fatalf("failed reading dsh patch file: %v", err)
	}
	patchStr := string(rawPatch)
	if strings.Contains(patchStr, secret) {
		t.Fatalf("dsh patch file must never contain real upstream API key")
	}
	for _, want := range []string{
		"@deepseek-ai/dsh-llm-pi-ai/provider",
		`apiKeyEnv: CC_AGENT_CHANNEL_API_KEY`,
		dshLaunch.BridgeURL,
		`provider: "cc-channel"`,
		`model: "deepseek-v4-pro"`,
	} {
		if !strings.Contains(patchStr, want) {
			t.Fatalf("expected dsh patch to contain %q, got:\n%s", want, patchStr)
		}
	}
	_ = dshLaunch.Close()
	if _, err := os.Stat(patchPath); !os.IsNotExist(err) {
		t.Fatalf("expected dsh temp patch file deleted on Close()")
	}
}

func TestProbeModelsAndInference(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"deepseek-chat","display_name":"DeepSeek V3"},{"id":"deepseek-reasoner"}]}`))
		case "/v1/chat/completions":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"OK"}}]}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	res := Probe(context.Background(), protocol.ChannelProbeCommand{
		WireProtocol:    protocol.ChannelWireProtocolOpenaiChatCompletions,
		AuthMode:        protocol.ChannelAuthModeBearer,
		BaseUrl:         srv.URL,
		ApiKey:          "tok_" + "PROBE_KEY_1234",
		VerifyInference: true,
	})
	if !res.Ok || !res.InferenceOk || len(res.DiscoveredModels) != 2 {
		t.Fatalf("unexpected probe result: %+v", res)
	}
}

func TestProbe502ReturnsEmptyDiscoveredModelsArrayAndCompactsError(t *testing.T) {
	longBody := `{"type":"https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-502/","detail":"` + strings.Repeat("origin_bad_gateway_", 40) + `"}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write([]byte(longBody))
	}))
	defer srv.Close()

	res := Probe(context.Background(), protocol.ChannelProbeCommand{
		WireProtocol:    protocol.ChannelWireProtocolOpenaiChatCompletions,
		AuthMode:        protocol.ChannelAuthModeBearer,
		BaseUrl:         srv.URL,
		VerifyInference: true,
	})
	if res.Ok {
		t.Fatalf("expected failed probe on HTTP 502")
	}
	if res.DiscoveredModels == nil {
		t.Fatalf("DiscoveredModels must be non-nil empty slice so JSON marshals [] instead of null")
	}
	encoded, err := json.Marshal(res)
	if err != nil {
		t.Fatalf("json.Marshal failed: %v", err)
	}
	if !strings.Contains(string(encoded), `"discoveredModels":[]`) {
		t.Fatalf("expected JSON to contain empty array for discoveredModels, got: %s", string(encoded))
	}
	if len([]rune(res.Error)) > 420 {
		t.Fatalf("expected oversized 502 error body to be compacted, got len=%d", len([]rune(res.Error)))
	}
}

func TestPrepareLaunchAutoMultiProtocolRouting(t *testing.T) {
	autoCh := &protocol.RuntimeChannelConfig{
		ChannelId:    "ch_multi",
		Slug:         "bohrium-multi",
		Name:         "Bohrium Multi-Protocol",
		WireProtocol: protocol.ChannelWireProtocolAuto,
		AuthMode:     protocol.ChannelAuthModeBearer,
		BaseUrl:      "https://open.bohrium.com/openapi/model-gateway/v1",
		ApiKey:       "cpa_test_multi_key",
	}

	// 1. Claude + claude-opus-4-6 -> native direct /v1/messages (no bridge)
	claudeDirect, err := PrepareLaunch(protocol.HarnessKindClaude, "claude-opus-4-6", autoCh)
	if err != nil {
		t.Fatalf("PrepareLaunch auto claude direct failed: %v", err)
	}
	defer claudeDirect.Close()
	if claudeDirect.BridgeURL != "" {
		t.Fatalf("expected auto Claude + claude-opus-4-6 to connect directly, got bridge %s", claudeDirect.BridgeURL)
	}

	// 2. Codex + gpt-5.4 -> native direct /v1/responses (no bridge)
	codexDirect, err := PrepareLaunch(protocol.HarnessKindCodex, "gpt-5.4", autoCh)
	if err != nil {
		t.Fatalf("PrepareLaunch auto codex direct failed: %v", err)
	}
	defer codexDirect.Close()
	if codexDirect.BridgeURL != "" {
		t.Fatalf("expected auto Codex + gpt-5.4 to connect directly, got bridge %s", codexDirect.BridgeURL)
	}

	// 3. Codex + deepseek-reasoner -> resolves to openai_chat_completions -> uses loopback bridge
	codexBridged, err := PrepareLaunch(protocol.HarnessKindCodex, "deepseek-reasoner", autoCh)
	if err != nil {
		t.Fatalf("PrepareLaunch auto codex bridged failed: %v", err)
	}
	defer codexBridged.Close()
	if codexBridged.BridgeURL == "" {
		t.Fatalf("expected auto Codex + deepseek-reasoner to use loopback bridge")
	}
}

func TestPrepareLaunchFactoryDroidSubscriptionNativeEnvInjection(t *testing.T) {
	fkKey := "fk-" + "FACTORY_SUB_ACCOUNT_2_SECRET_999"
	launch, err := PrepareLaunch(protocol.HarnessKindDroid, "claude-opus-5-5", &protocol.RuntimeChannelConfig{
		ChannelId:    "ch_droid_sub2",
		Slug:         "droid-sub-2",
		Name:         "Droid 订阅账号 2",
		WireProtocol: protocol.ChannelWireProtocolFactorySubscription,
		AuthMode:     protocol.ChannelAuthModeBearer,
		BaseUrl:      "https://api.factory.ai",
		ApiKey:       fkKey,
	})
	if err != nil {
		t.Fatalf("PrepareLaunch factory_subscription: %v", err)
	}

	if launch.EffectiveModel != "claude-opus-5-5" {
		t.Fatalf("expected bare native model ID without custom: prefix, got %q", launch.EffectiveModel)
	}
	if launch.BridgeURL != "" {
		t.Fatalf("expected no loopback bridge for factory_subscription, got %q", launch.BridgeURL)
	}
	if len(launch.ExtraArgs) != 0 {
		t.Fatalf("expected no --settings ExtraArgs for factory_subscription, got %v", launch.ExtraArgs)
	}
	if got := launch.Env.Set["FACTORY_API_KEY"]; got != fkKey {
		t.Fatalf("expected FACTORY_API_KEY injected into subprocess env, got %q", got)
	}
	if _, hasCustomBase := launch.Env.Set["FACTORY_API_BASE_URL"]; hasCustomBase {
		t.Fatalf("expected default api.factory.ai not to set FACTORY_API_BASE_URL")
	}
	if red := redact.String("leak " + fkKey); strings.Contains(red, fkKey) {
		t.Fatalf("expected factory API key registered in dynamic redactor")
	}
	_ = launch.Close()
	if red := redact.String("after close " + fkKey); !strings.Contains(red, fkKey) {
		t.Fatalf("expected dynamic redactor entry removed after Close()")
	}

	// Custom EU base URL sets FACTORY_API_BASE_URL and strips accidental custom: prefix
	euLaunch, err := PrepareLaunch(protocol.HarnessKindDroid, "custom:deepseek-v4.1-flash-1017", &protocol.RuntimeChannelConfig{
		ChannelId:    "ch_droid_eu",
		Slug:         "droid-eu",
		Name:         "Droid EU",
		WireProtocol: protocol.ChannelWireProtocolFactorySubscription,
		AuthMode:     protocol.ChannelAuthModeBearer,
		BaseUrl:      "https://api.eu.factory.ai/",
		ApiKey:       fkKey,
	})
	if err != nil {
		t.Fatalf("PrepareLaunch EU factory_subscription: %v", err)
	}
	defer euLaunch.Close()
	if euLaunch.EffectiveModel != "deepseek-v4.1-flash-1017" {
		t.Fatalf("expected custom: prefix stripped, got %q", euLaunch.EffectiveModel)
	}
	if got := euLaunch.Env.Set["FACTORY_API_BASE_URL"]; got != "https://api.eu.factory.ai" {
		t.Fatalf("expected EU FACTORY_API_BASE_URL set, got %q", got)
	}

	// Missing API key must fail loudly instead of falling back to host OAuth login
	if _, err := PrepareLaunch(protocol.HarnessKindDroid, "claude-opus-5-5", &protocol.RuntimeChannelConfig{
		ChannelId:    "ch_droid_empty",
		Name:         "Missing Key",
		WireProtocol: protocol.ChannelWireProtocolFactorySubscription,
		AuthMode:     protocol.ChannelAuthModeBearer,
		BaseUrl:      "https://api.factory.ai",
		ApiKey:       "   ",
	}); err == nil {
		t.Fatalf("expected error when factory_subscription channel has empty API key")
	}
}

func TestProbeFactorySubscriptionBillingLimits(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/billing/limits" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if r.Header.Get("Authorization") != "Bearer fk-valid-sub" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"invalid token"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"limits": {
				"standard": {
					"fiveHour": { "usedPercent": 0, "windowEnd": "2099-01-01T00:00:00Z" },
					"weekly": { "usedPercent": 7, "windowEnd": "2099-01-07T00:00:00Z" },
					"monthly": { "usedPercent": 2, "windowEnd": "2099-01-31T00:00:00Z" }
				},
				"core": {
					"fiveHour": { "usedPercent": 0, "windowEnd": "2099-01-01T00:00:00Z" }
				}
			}
		}`))
	}))
	defer srv.Close()

	okRes := Probe(context.Background(), protocol.ChannelProbeCommand{
		WireProtocol: protocol.ChannelWireProtocolFactorySubscription,
		AuthMode:     protocol.ChannelAuthModeBearer,
		BaseUrl:      srv.URL,
		ApiKey:       "fk-valid-sub",
	})
	if !okRes.Ok || !okRes.InferenceOk {
		t.Fatalf("expected successful factory probe, got: %+v", okRes)
	}
	if !strings.Contains(okRes.InferencePreview, "Standard 剩余 93%") || !strings.Contains(okRes.InferencePreview, "Droid Core 剩余 100%") {
		t.Fatalf("unexpected factory probe preview: %q", okRes.InferencePreview)
	}

	badRes := Probe(context.Background(), protocol.ChannelProbeCommand{
		WireProtocol: protocol.ChannelWireProtocolFactorySubscription,
		AuthMode:     protocol.ChannelAuthModeBearer,
		BaseUrl:      srv.URL,
		ApiKey:       "fk-bad",
	})
	if badRes.Ok || !strings.Contains(badRes.Error, "401") {
		t.Fatalf("expected 401 auth failure, got: %+v", badRes)
	}
}
