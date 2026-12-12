package channels

import (
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"cc-agent/host/internal/bridge"
	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/redact"
	"cc-agent/host/internal/rpc"
)

// ResolveOpenAIBase ensures bare origins like `https://api.deepseek.com` get `/v1`
// while preserving explicit version paths like `.../v1` or `.../api/paas/v4`.
func ResolveOpenAIBase(baseURL string) string {
	b := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	u, err := url.Parse(b)
	if err != nil || u.Path == "" || u.Path == "/" {
		return b + "/v1"
	}
	return b
}

type PreparedLaunch struct {
	EffectiveModel string
	ExtraArgs      []string
	Env            rpc.EnvOverrides
	BridgeURL      string

	closeOnce sync.Once
	cleanups  []func()
}

func (p *PreparedLaunch) Close() error {
	if p == nil {
		return nil
	}
	p.closeOnce.Do(func() {
		for i := len(p.cleanups) - 1; i >= 0; i-- {
			p.cleanups[i]()
		}
	})
	return nil
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}

// PrepareLaunch configures process-scoped environment variables, CLI flags, ephemeral 0600 runtime files,
// and an on-demand 127.0.0.1 protocol bridge for a custom model channel without touching global CLI files
// or exposing secrets on the process command line.
func PrepareLaunch(
	harness protocol.HarnessKind,
	requestedModel string,
	ch *protocol.RuntimeChannelConfig,
) (*PreparedLaunch, error) {
	if ch == nil {
		return &PreparedLaunch{
			EffectiveModel: strings.TrimSpace(requestedModel),
		}, nil
	}
	if strings.TrimSpace(ch.BaseUrl) == "" {
		return nil, fmt.Errorf("custom channel %q has empty baseUrl", ch.Name)
	}

	out := &PreparedLaunch{
		Env: rpc.EnvOverrides{
			Set: make(map[string]string),
		},
	}

	// Register dynamic secrets for log/event redaction throughout session lifetime
	if strings.TrimSpace(ch.ApiKey) != "" {
		unreg := redact.RegisterDynamicSecret(ch.ApiKey)
		out.cleanups = append(out.cleanups, unreg)
	}
	for _, h := range ch.CustomHeaders {
		if strings.TrimSpace(h.Value) != "" {
			unreg := redact.RegisterDynamicSecret(h.Value)
			out.cleanups = append(out.cleanups, unreg)
		}
	}

	model := strings.TrimSpace(requestedModel)

	switch harness {
	case protocol.HarnessKindClaude:
		if model == "" && ch.ClaudeSlots != nil {
			model = strings.TrimSpace(ch.ClaudeSlots.DefaultModel)
		}
		if model == "" {
			model = "sonnet"
		}
		out.EffectiveModel = model
		out.Env.Unset = []string{
			"ANTHROPIC_API_KEY",
			"ANTHROPIC_AUTH_TOKEN",
			"ANTHROPIC_BASE_URL",
			"ANTHROPIC_CUSTOM_HEADERS",
			"CLAUDE_CODE_USE_BEDROCK",
			"CLAUDE_CODE_USE_VERTEX",
			"CLAUDE_CODE_USE_FOUNDRY",
		}

		if ch.WireProtocol == protocol.ChannelWireProtocolAnthropicMessages {
			out.Env.Set["ANTHROPIC_BASE_URL"] = bridge.ResolveAnthropicBase(ch.BaseUrl)
			apiKey := strings.TrimSpace(ch.ApiKey)
			switch ch.AuthMode {
			case protocol.ChannelAuthModeXApiKey:
				if apiKey != "" {
					out.Env.Set["ANTHROPIC_API_KEY"] = apiKey
				}
			case protocol.ChannelAuthModeNone:
				// Prevent silent fallback to host OAuth keychain subscription
				out.Env.Set["ANTHROPIC_AUTH_TOKEN"] = "cc-local-no-auth"
			default:
				if apiKey != "" {
					out.Env.Set["ANTHROPIC_AUTH_TOKEN"] = apiKey
				} else {
					out.Env.Set["ANTHROPIC_AUTH_TOKEN"] = "cc-local-no-auth"
				}
			}
			if len(ch.CustomHeaders) > 0 {
				var hdrLines []string
				for _, h := range ch.CustomHeaders {
					if k := strings.TrimSpace(h.Key); k != "" {
						hdrLines = append(hdrLines, k+": "+h.Value)
					}
				}
				if len(hdrLines) > 0 {
					out.Env.Set["ANTHROPIC_CUSTOM_HEADERS"] = strings.Join(hdrLines, "\n")
				}
			}
		} else {
			srv, err := bridge.NewServer(bridge.ServerConfig{Channel: *ch})
			if err != nil {
				_ = out.Close()
				return nil, err
			}
			out.BridgeURL = srv.BaseURL()
			out.cleanups = append(out.cleanups, func() { _ = srv.Close() })
			out.Env.Set["ANTHROPIC_BASE_URL"] = srv.BaseURL()
			out.Env.Set["ANTHROPIC_AUTH_TOKEN"] = srv.LocalToken()
		}

		// Slot mapping prevents Claude Code internal subagent / title / index calls from 404ing on 3P gateways
		var slots protocol.ClaudeSlotMapping
		if ch.ClaudeSlots != nil {
			slots = *ch.ClaudeSlots
		}
		primary := firstNonEmpty(model, slots.DefaultModel)
		out.Env.Set["ANTHROPIC_MODEL"] = primary
		out.Env.Set["ANTHROPIC_DEFAULT_OPUS_MODEL"] = firstNonEmpty(slots.OpusModel, primary)
		out.Env.Set["ANTHROPIC_DEFAULT_SONNET_MODEL"] = firstNonEmpty(slots.SonnetModel, primary)
		out.Env.Set["ANTHROPIC_DEFAULT_HAIKU_MODEL"] = firstNonEmpty(slots.HaikuModel, slots.SmallFastModel, primary)
		out.Env.Set["ANTHROPIC_SMALL_FAST_MODEL"] = firstNonEmpty(slots.SmallFastModel, slots.HaikuModel, primary)
		out.Env.Set["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1"
		return out, nil

	case protocol.HarnessKindCodex:
		if model == "" {
			model = "gpt-4.1"
		}
		out.EffectiveModel = model
		out.Env.Unset = []string{
			"OPENAI_API_KEY",
			"OPENAI_BASE_URL",
		}

		// Route through loopback bridge whenever wire translation, x-api-key auth, or custom headers are needed
		// so zero secret values or header tokens ever appear in `-c` CLI arguments (`ps aux`).
		needsBridge := ch.WireProtocol != protocol.ChannelWireProtocolOpenaiResponses ||
			ch.AuthMode == protocol.ChannelAuthModeXApiKey ||
			len(ch.CustomHeaders) > 0

		targetBaseURL := ""
		if needsBridge {
			srv, err := bridge.NewServer(bridge.ServerConfig{Channel: *ch})
			if err != nil {
				_ = out.Close()
				return nil, err
			}
			out.BridgeURL = srv.BaseURL()
			out.cleanups = append(out.cleanups, func() { _ = srv.Close() })
			targetBaseURL = srv.BaseURL() + "/v1"
			out.Env.Set["CC_AGENT_CHANNEL_API_KEY"] = srv.LocalToken()
		} else {
			targetBaseURL = ResolveOpenAIBase(ch.BaseUrl)
			out.Env.Set["CC_AGENT_CHANNEL_API_KEY"] = firstNonEmpty(ch.ApiKey, "cc-local-no-auth")
		}

		providerName := firstNonEmpty(ch.Name, ch.Slug, "CC Custom Channel")
		out.ExtraArgs = []string{
			"-c", `model_provider="cc_ch"`,
			"-c", fmt.Sprintf("model_providers.cc_ch.name=%s", tomlQuote(providerName)),
			"-c", fmt.Sprintf("model_providers.cc_ch.base_url=%s", tomlQuote(targetBaseURL)),
			"-c", `model_providers.cc_ch.env_key="CC_AGENT_CHANNEL_API_KEY"`,
			"-c", `model_providers.cc_ch.wire_api="responses"`,
			// Disable OpenAI-only cloud features on third-party custom channels:
			// 1) features.apps=false prevents Codex from inlining hundreds of ChatGPT Cloud App
			//    Connector schemas (mcp__codex_apps__*, ~950KB / ~370k tokens) on non-OpenAI models
			//    that lack OpenAI's server-side deferred tool search, which otherwise blows past
			//    engine max_context (e.g. 393,216) and triggers immediate compaction loops.
			// 2) features.memories=false prevents background Memory Writing Agents from firing
			//    unsolicited requests with hardcoded OpenAI model IDs (gpt-6-*) at 3P endpoints
			//    and avoids injecting OpenAI-account memories into unrelated 3P sessions.
			// 3) web_search="disabled" drops OpenAI's server-side built-in web_search tool.
			"-c", "features.apps=false",
			"-c", "features.memories=false",
			"-c", `web_search="disabled"`,
		}
		return out, nil

	case protocol.HarnessKindDroid:
		rawModel := strings.TrimSpace(model)
		if strings.HasPrefix(strings.ToLower(rawModel), "custom:") {
			rawModel = strings.TrimSpace(rawModel[len("custom:"):])
		}
		if rawModel == "" {
			rawModel = "default"
		}
		out.EffectiveModel = "custom:" + rawModel

		droidProvider := "generic-chat-completion-api"
		targetBaseURL := ResolveOpenAIBase(ch.BaseUrl)

		// Use loopback bridge when custom headers or x-api-key override on non-anthropic is needed
		if len(ch.CustomHeaders) > 0 || (ch.AuthMode == protocol.ChannelAuthModeBearer && ch.WireProtocol == protocol.ChannelWireProtocolAnthropicMessages) {
			srv, err := bridge.NewServer(bridge.ServerConfig{Channel: *ch})
			if err != nil {
				_ = out.Close()
				return nil, err
			}
			out.BridgeURL = srv.BaseURL()
			out.cleanups = append(out.cleanups, func() { _ = srv.Close() })
			droidProvider = "anthropic"
			targetBaseURL = srv.BaseURL()
			out.Env.Set["CC_AGENT_CHANNEL_API_KEY"] = srv.LocalToken()
		} else {
			switch ch.WireProtocol {
			case protocol.ChannelWireProtocolAnthropicMessages:
				droidProvider = "anthropic"
				targetBaseURL = bridge.ResolveAnthropicBase(ch.BaseUrl)
			case protocol.ChannelWireProtocolOpenaiResponses:
				droidProvider = "openai"
				targetBaseURL = ResolveOpenAIBase(ch.BaseUrl)
			default:
				droidProvider = "generic-chat-completion-api"
				targetBaseURL = ResolveOpenAIBase(ch.BaseUrl)
			}
			out.Env.Set["CC_AGENT_CHANNEL_API_KEY"] = firstNonEmpty(ch.ApiKey, "cc-local-no-auth")
		}

		maxOut := 16384
		if ch.MaxOutputTokens > 0 {
			maxOut = int(ch.MaxOutputTokens)
		}

		// Write ephemeral 0600 runtime settings referencing ${CC_AGENT_CHANNEL_API_KEY} (zero plaintext secret on disk!)
		settingsPayload := map[string]any{
			"customModels": []map[string]any{
				{
					"model":           rawModel,
					"displayName":     fmt.Sprintf("%s (%s)", rawModel, firstNonEmpty(ch.Name, ch.Slug)),
					"baseUrl":         targetBaseURL,
					"apiKey":          "${CC_AGENT_CHANNEL_API_KEY}",
					"provider":        droidProvider,
					"maxOutputTokens": maxOut,
				},
			},
		}
		rawJSON, err := json.MarshalIndent(settingsPayload, "", "  ")
		if err != nil {
			_ = out.Close()
			return nil, err
		}
		tmpFile, err := os.CreateTemp("", "cc-droid-channel-*.json")
		if err != nil {
			_ = out.Close()
			return nil, fmt.Errorf("create droid runtime settings: %w", err)
		}
		tmpPath := filepath.Clean(tmpFile.Name())
		_ = tmpFile.Chmod(0o600)
		if _, werr := tmpFile.Write(rawJSON); werr != nil {
			_ = tmpFile.Close()
			_ = os.Remove(tmpPath)
			_ = out.Close()
			return nil, werr
		}
		_ = tmpFile.Close()
		out.cleanups = append(out.cleanups, func() { _ = os.Remove(tmpPath) })
		out.ExtraArgs = []string{"--settings", tmpPath}
		return out, nil

	default:
		_ = out.Close()
		return nil, fmt.Errorf("harness %q does not support custom model channels", harness)
	}
}

func tomlQuote(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
