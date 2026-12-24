package channels

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"cc-agent/host/internal/bridge"
	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/redact"
	"cc-agent/host/internal/rpc"
)

func applyProbeHeaders(req *http.Request, cmd protocol.ChannelProbeCommand) {
	req.Header.Set("Accept", "application/json")
	apiKey := strings.TrimSpace(cmd.ApiKey)
	if apiKey != "" && cmd.AuthMode != protocol.ChannelAuthModeNone {
		switch cmd.AuthMode {
		case protocol.ChannelAuthModeXApiKey:
			req.Header.Set("x-api-key", apiKey)
		default:
			req.Header.Set("Authorization", "Bearer "+apiKey)
		}
	}
	if cmd.WireProtocol == protocol.ChannelWireProtocolAnthropicMessages ||
		cmd.WireProtocol == protocol.ChannelWireProtocolAuto {
		req.Header.Set("anthropic-version", "2023-06-01")
	}
	for _, h := range cmd.CustomHeaders {
		if k := strings.TrimSpace(h.Key); k != "" {
			req.Header.Set(k, h.Value)
		}
	}
}

var (
	reNonReasoningModel = regexp.MustCompile(`(?:^|/)(?:gpt-4o(?:$|[-.])|gpt-4\.1(?:$|[-.])|gpt-4-turbo|gpt-4(?:$|-(?:0|32k|preview|vision))|gpt-3\.5|claude-3(?:[-.]5|-(?:opus|sonnet|haiku))(?:$|[-.]))`)
	reClaude5Model      = regexp.MustCompile(`(?:claude-(?:opus|sonnet)-5|claude-5|fable)`)
	reClaude4Model      = regexp.MustCompile(`(?:claude-(?:opus|sonnet)-4|claude-4|claude-3[.-]7|(?:^|[-/])(?:opus|sonnet)(?:$|[-.]))`)
	reGpt52PlusModel    = regexp.MustCompile(`(?:gpt-5\.[2-9]|gpt-5-[2-9]|gpt-6|codex)`)
	reGpt50OSeriesModel = regexp.MustCompile(`(?:gpt-5(?:$|[.-][01]|-mini|-nano|-pro)|(?:^|/)o[134](?:$|-))`)
	reProSuffix         = regexp.MustCompile(`(?:^|-)pro(?:$|-)`)
	reGeminiProModel    = regexp.MustCompile(`(?:neon|carbon|hydrogen|helium|2[.-]5-pro|3(?:\.[01])?-pro)`)
	reOpenWeightReason  = regexp.MustCompile(`(?:deepseek|qwen-?[34]|qwq|glm-(?:4\.[6-9]|5)|kimi-k[2-9]|minimax-m[23])`)
	reAlwaysReasonModel = regexp.MustCompile(`(?:reasoner|-r1(?:$|-)|qwq)`)
)

func inferDiscoveredModelEfforts(modelID string, wire protocol.ChannelWireProtocol) ([]string, string) {
	norm := strings.ToLower(strings.TrimSpace(modelID))
	short := norm
	if idx := strings.LastIndex(norm, "/"); idx >= 0 {
		short = norm[idx+1:]
	}

	if reNonReasoningModel.MatchString(short) {
		return []string{"none"}, "none"
	}
	if reClaude5Model.MatchString(short) {
		return []string{"low", "medium", "high", "max"}, "high"
	}
	if strings.Contains(short, "haiku") {
		return []string{"low", "medium", "high"}, "high"
	}
	if reClaude4Model.MatchString(short) {
		return []string{"low", "medium", "high", "max"}, "high"
	}
	if reGpt52PlusModel.MatchString(short) {
		if wire == protocol.ChannelWireProtocolOpenaiResponses {
			return []string{"none", "low", "medium", "high", "xhigh"}, "high"
		}
		return []string{"low", "medium", "high", "xhigh"}, "high"
	}
	if reGpt50OSeriesModel.MatchString(short) {
		if reProSuffix.MatchString(short) {
			return []string{"medium", "high", "xhigh"}, "high"
		}
		return []string{"low", "medium", "high"}, "high"
	}
	if strings.Contains(short, "gemini") {
		if strings.Contains(short, "flash-lite") || strings.Contains(short, "flash_lite") {
			return []string{"off", "low", "medium", "high"}, "high"
		}
		if reGeminiProModel.MatchString(short) {
			return []string{"low", "medium", "high", "xhigh"}, "high"
		}
		return []string{"low", "medium", "high"}, "high"
	}
	if reOpenWeightReason.MatchString(short) {
		if reAlwaysReasonModel.MatchString(short) {
			return []string{"low", "medium", "high"}, "high"
		}
		return []string{"off", "low", "medium", "high"}, "high"
	}
	if wire == protocol.ChannelWireProtocolAnthropicMessages {
		return []string{"low", "medium", "high", "max"}, "high"
	}
	if wire == protocol.ChannelWireProtocolOpenaiResponses {
		return []string{"low", "medium", "high", "xhigh"}, "high"
	}
	return []string{"low", "medium", "high"}, "high"
}

func parseModelsListResponse(raw []byte, wire protocol.ChannelWireProtocol) []protocol.ModelCatalogEntry {
	var wrapper struct {
		Data   []map[string]any `json:"data"`
		Models []map[string]any `json:"models"`
	}
	items := wrapper.Data
	if json.Unmarshal(raw, &wrapper) == nil {
		if len(wrapper.Data) > 0 {
			items = wrapper.Data
		} else if len(wrapper.Models) > 0 {
			items = wrapper.Models
		}
	}
	if len(items) == 0 {
		var direct []map[string]any
		if json.Unmarshal(raw, &direct) == nil {
			items = direct
		}
	}

	provider := "custom"
	switch wire {
	case protocol.ChannelWireProtocolAnthropicMessages:
		provider = "anthropic"
	case protocol.ChannelWireProtocolOpenaiResponses:
		provider = "openai"
	}

	seen := map[string]bool{}
	out := make([]protocol.ModelCatalogEntry, 0, len(items))
	for _, item := range items {
		id, _ := item["id"].(string)
		if id == "" {
			id, _ = item["name"].(string)
		}
		if id == "" {
			id, _ = item["model"].(string)
		}
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		// Strip Google/OpenRouter models/ prefix only if format is "models/xxx" without org slash
		low := strings.ToLower(id)
		if seen[low] {
			continue
		}
		seen[low] = true
		disp, _ := item["display_name"].(string)
		if disp == "" {
			disp, _ = item["displayName"].(string)
		}
		if disp == "" {
			disp, _ = item["name"].(string)
		}
		if disp == "" {
			disp = id
		}
		desc, _ := item["description"].(string)
		efforts, defEffort := inferDiscoveredModelEfforts(id, wire)
		out = append(out, protocol.ModelCatalogEntry{
			ID:                 id,
			DisplayName:        disp,
			Provider:           provider,
			Description:        desc,
			Efforts:            efforts,
			DefaultEffort:      defEffort,
			SupportsImageInput: true,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].ID < out[j].ID
	})
	if len(out) > 0 {
		out[0].IsDefault = true
	}
	return out
}

// Probe discovers available models from `{baseUrl}/models` and optionally executes a minimal
// 1-token inference request against the configured wire protocol to verify credentials end-to-end.
func Probe(ctx context.Context, cmd protocol.ChannelProbeCommand) protocol.ChannelProbeReportPayload {
	start := time.Now()
	var cleanups []func()
	if strings.TrimSpace(cmd.ApiKey) != "" {
		cleanups = append(cleanups, redact.RegisterDynamicSecret(cmd.ApiKey))
	}
	for _, h := range cmd.CustomHeaders {
		if strings.TrimSpace(h.Value) != "" {
			cleanups = append(cleanups, redact.RegisterDynamicSecret(h.Value))
		}
	}
	defer func() {
		for _, fn := range cleanups {
			fn()
		}
	}()

	base := strings.TrimSpace(cmd.BaseUrl)
	if cmd.WireProtocol == protocol.ChannelWireProtocolFactorySubscription {
		return probeFactorySubscription(ctx, start, cmd)
	}
	if base == "" {
		return protocol.ChannelProbeReportPayload{
			Ok:               false,
			LatencyMs:        0,
			DiscoveredModels: []protocol.ModelCatalogEntry{},
			Error:            "Base URL 不能为空",
		}
	}

	normBase := ResolveOpenAIBase(base)
	var modelEndpoints []string
	if cmd.WireProtocol == protocol.ChannelWireProtocolAnthropicMessages {
		normBase = bridge.ResolveAnthropicBase(base)
		modelEndpoints = []string{
			normBase + "/v1/models",
			ResolveOpenAIBase(base) + "/models",
		}
	} else if cmd.WireProtocol == protocol.ChannelWireProtocolAuto || cmd.WireProtocol == "" {
		openAIEndpoint := bridge.ResolveOpenAIEndpoint(base, "/models")
		anthEndpoint := bridge.ResolveAnthropicBase(base) + "/v1/models"
		modelEndpoints = []string{openAIEndpoint}
		if anthEndpoint != openAIEndpoint {
			modelEndpoints = append(modelEndpoints, anthEndpoint)
		}
	} else {
		modelEndpoints = []string{
			bridge.ResolveOpenAIEndpoint(base, "/models"),
		}
	}

	client := &http.Client{Timeout: 15 * time.Second}
	discovered := []protocol.ModelCatalogEntry{}
	var lastModelsErr string
	modelsHTTPReached := false

	for _, ep := range modelEndpoints {
		reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		httpReq, err := http.NewRequestWithContext(reqCtx, http.MethodGet, ep, nil)
		if err != nil {
			cancel()
			lastModelsErr = err.Error()
			continue
		}
		applyProbeHeaders(httpReq, cmd)
		resp, err := client.Do(httpReq)
		if err != nil {
			cancel()
			lastModelsErr = err.Error()
			continue
		}
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		_ = resp.Body.Close()
		cancel()

		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			modelsHTTPReached = true
			discovered = parseModelsListResponse(raw, cmd.WireProtocol)
			if len(discovered) > 0 {
				break
			}
		} else if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
			return protocol.ChannelProbeReportPayload{
				Ok:                false,
				LatencyMs:         time.Since(start).Milliseconds(),
				DiscoveredModels:  []protocol.ModelCatalogEntry{},
				NormalizedBaseUrl: normBase,
				Error:             redact.String(fmt.Sprintf("鉴权失败 (HTTP %d): %s", resp.StatusCode, compactProbeErrorBody(raw))),
			}
		} else {
			lastModelsErr = fmt.Sprintf("HTTP %d: %s", resp.StatusCode, compactProbeErrorBody(raw))
		}
	}

	testModel := strings.TrimSpace(cmd.TestModel)
	if testModel == "" && len(discovered) > 0 {
		testModel = discovered[0].ID
	}

	var inferenceOk *bool
	inferencePreview := ""
	var inferenceErr string

	if (cmd.VerifyInference || !modelsHTTPReached) && testModel != "" {
		okVal, preview, errStr := runMinimalInferenceProbe(ctx, client, cmd, testModel)
		inferenceOk = &okVal
		inferencePreview = preview
		inferenceErr = errStr
	}

	latency := time.Since(start).Milliseconds()
	overallOk := modelsHTTPReached || (inferenceOk != nil && *inferenceOk)
	if cmd.VerifyInference && inferenceOk != nil && !*inferenceOk {
		overallOk = false
	}

	errMsg := ""
	if !overallOk {
		if inferenceErr != "" {
			errMsg = redact.String(inferenceErr)
		} else if lastModelsErr != "" {
			errMsg = redact.String(lastModelsErr)
		} else {
			errMsg = "未能获取模型列表（若该网关不提供 /models 接口，请手动填写一个模型 ID 后点击测试推理）"
		}
	}

	if discovered == nil {
		discovered = []protocol.ModelCatalogEntry{}
	}

	res := protocol.ChannelProbeReportPayload{
		Ok:                overallOk,
		LatencyMs:         latency,
		DiscoveredModels:  discovered,
		InferencePreview:  redact.String(inferencePreview),
		NormalizedBaseUrl: normBase,
		Error:             errMsg,
	}
	if inferenceOk != nil {
		res.InferenceOk = *inferenceOk
	}
	return res
}

func runMinimalInferenceProbe(
	ctx context.Context,
	client *http.Client,
	cmd protocol.ChannelProbeCommand,
	model string,
) (bool, string, string) {
	reqCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()

	effectiveWire := bridge.ResolveEffectiveWireProtocol(cmd.WireProtocol, "", model)
	var endpoint string
	var body map[string]any
	switch effectiveWire {
	case protocol.ChannelWireProtocolAnthropicMessages:
		endpoint = bridge.ResolveAnthropicBase(cmd.BaseUrl) + "/v1/messages"
		body = map[string]any{
			"model":      model,
			"max_tokens": 8,
			"messages": []map[string]any{
				{"role": "user", "content": "Reply OK"},
			},
		}
	case protocol.ChannelWireProtocolOpenaiResponses:
		endpoint = bridge.ResolveOpenAIEndpoint(cmd.BaseUrl, "/responses")
		body = map[string]any{
			"model":             model,
			"max_output_tokens": 16,
			"input":             "Reply OK",
		}
	default:
		endpoint = bridge.ResolveOpenAIEndpoint(cmd.BaseUrl, "/chat/completions")
		body = map[string]any{
			"model":      model,
			"max_tokens": 8,
			"messages": []map[string]any{
				{"role": "user", "content": "Reply OK"},
			},
		}
	}

	rawReq, _ := json.Marshal(body)
	httpReq, err := http.NewRequestWithContext(reqCtx, http.MethodPost, endpoint, bytes.NewReader(rawReq))
	if err != nil {
		return false, "", err.Error()
	}
	applyProbeHeaders(httpReq, cmd)
	httpReq.Header.Set("Content-Type", "application/json")

	resp, err := client.Do(httpReq)
	if err != nil {
		return false, "", err.Error()
	}
	defer resp.Body.Close()
	rawResp, _ := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return false, "", fmt.Sprintf("推理测试失败 (HTTP %d): %s", resp.StatusCode, compactProbeErrorBody(rawResp))
	}
	preview := strings.TrimSpace(string(rawResp))
	if len(preview) > 160 {
		preview = preview[:160] + "..."
	}
	return true, preview, ""
}

func probeFactorySubscription(
	ctx context.Context,
	start time.Time,
	cmd protocol.ChannelProbeCommand,
) protocol.ChannelProbeReportPayload {
	apiKey := strings.TrimSpace(cmd.ApiKey)
	if apiKey == "" {
		return protocol.ChannelProbeReportPayload{
			Ok:               false,
			LatencyMs:        time.Since(start).Milliseconds(),
			DiscoveredModels: []protocol.ModelCatalogEntry{},
			Error:            "请填写 Factory API Key (fk-...)",
		}
	}
	base := strings.TrimRight(strings.TrimSpace(cmd.BaseUrl), "/")
	if base == "" {
		base = "https://api.factory.ai"
	}
	base = strings.TrimSuffix(base, "/v1")

	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	httpReq, err := http.NewRequestWithContext(reqCtx, http.MethodGet, base+"/api/billing/limits", nil)
	if err != nil {
		return protocol.ChannelProbeReportPayload{
			Ok:                false,
			LatencyMs:         time.Since(start).Milliseconds(),
			DiscoveredModels:  []protocol.ModelCatalogEntry{},
			NormalizedBaseUrl: base,
			Error:             redact.String(err.Error()),
		}
	}
	httpReq.Header.Set("Authorization", "Bearer "+apiKey)
	httpReq.Header.Set("Accept", "application/json")

	client := &http.Client{Timeout: 12 * time.Second}
	resp, err := client.Do(httpReq)
	if err != nil {
		return protocol.ChannelProbeReportPayload{
			Ok:                false,
			LatencyMs:         time.Since(start).Milliseconds(),
			DiscoveredModels:  []protocol.ModelCatalogEntry{},
			NormalizedBaseUrl: base,
			Error:             redact.String(err.Error()),
		}
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 512*1024))
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return protocol.ChannelProbeReportPayload{
			Ok:                false,
			LatencyMs:         time.Since(start).Milliseconds(),
			DiscoveredModels:  []protocol.ModelCatalogEntry{},
			NormalizedBaseUrl: base,
			Error:             redact.String(fmt.Sprintf("Factory 订阅密钥鉴权失败 (HTTP %d): %s", resp.StatusCode, compactProbeErrorBody(raw))),
		}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return protocol.ChannelProbeReportPayload{
			Ok:                false,
			LatencyMs:         time.Since(start).Milliseconds(),
			DiscoveredModels:  []protocol.ModelCatalogEntry{},
			NormalizedBaseUrl: base,
			Error:             redact.String(fmt.Sprintf("Factory 配额接口请求失败 (HTTP %d): %s", resp.StatusCode, compactProbeErrorBody(raw))),
		}
	}

	var limits struct {
		Limits struct {
			Standard *struct {
				FiveHour *struct {
					UsedPercent float64 `json:"usedPercent"`
					WindowEnd   string  `json:"windowEnd"`
				} `json:"fiveHour"`
				Weekly *struct {
					UsedPercent float64 `json:"usedPercent"`
					WindowEnd   string  `json:"windowEnd"`
				} `json:"weekly"`
				Monthly *struct {
					UsedPercent float64 `json:"usedPercent"`
					WindowEnd   string  `json:"windowEnd"`
				} `json:"monthly"`
			} `json:"standard"`
			Core *struct {
				FiveHour *struct {
					UsedPercent float64 `json:"usedPercent"`
					WindowEnd   string  `json:"windowEnd"`
				} `json:"fiveHour"`
				Weekly *struct {
					UsedPercent float64 `json:"usedPercent"`
					WindowEnd   string  `json:"windowEnd"`
				} `json:"weekly"`
				Monthly *struct {
					UsedPercent float64 `json:"usedPercent"`
					WindowEnd   string  `json:"windowEnd"`
				} `json:"monthly"`
			} `json:"core"`
		} `json:"limits"`
	}
	now := time.Now().UTC()
	calcRem := func(vals []struct {
		used float64
		end  string
	}) int {
		maxUsed := 0.0
		for _, v := range vals {
			if end := strings.TrimSpace(v.end); end != "" {
				if ts, err := time.Parse(time.RFC3339, end); err == nil && !ts.After(now) {
					continue
				}
			}
			if v.used > maxUsed {
				maxUsed = v.used
			}
		}
		if maxUsed >= 100 {
			return 0
		}
		if maxUsed <= 0 {
			return 100
		}
		return int(100 - maxUsed + 0.5)
	}

	preview := "Factory 订阅密钥有效"
	if json.Unmarshal(raw, &limits) == nil {
		stdVals := make([]struct {
			used float64
			end  string
		}, 0, 3)
		if s := limits.Limits.Standard; s != nil {
			if s.FiveHour != nil {
				stdVals = append(stdVals, struct {
					used float64
					end  string
				}{s.FiveHour.UsedPercent, s.FiveHour.WindowEnd})
			}
			if s.Weekly != nil {
				stdVals = append(stdVals, struct {
					used float64
					end  string
				}{s.Weekly.UsedPercent, s.Weekly.WindowEnd})
			}
			if s.Monthly != nil {
				stdVals = append(stdVals, struct {
					used float64
					end  string
				}{s.Monthly.UsedPercent, s.Monthly.WindowEnd})
			}
		}
		coreVals := make([]struct {
			used float64
			end  string
		}, 0, 3)
		if c := limits.Limits.Core; c != nil {
			if c.FiveHour != nil {
				coreVals = append(coreVals, struct {
					used float64
					end  string
				}{c.FiveHour.UsedPercent, c.FiveHour.WindowEnd})
			}
			if c.Weekly != nil {
				coreVals = append(coreVals, struct {
					used float64
					end  string
				}{c.Weekly.UsedPercent, c.Weekly.WindowEnd})
			}
			if c.Monthly != nil {
				coreVals = append(coreVals, struct {
					used float64
					end  string
				}{c.Monthly.UsedPercent, c.Monthly.WindowEnd})
			}
		}
		preview = fmt.Sprintf("Standard 剩余 %d%% · Droid Core 剩余 %d%%", calcRem(stdVals), calcRem(coreVals))
	}

	discovered := discoverFactoryDroidModelsWithKey(ctx, apiKey, base)
	if discovered == nil {
		discovered = []protocol.ModelCatalogEntry{}
	}

	return protocol.ChannelProbeReportPayload{
		Ok:                true,
		LatencyMs:         time.Since(start).Milliseconds(),
		DiscoveredModels:  discovered,
		InferenceOk:       true,
		InferencePreview:  preview,
		NormalizedBaseUrl: base,
	}
}

func cleanupFactoryProbeSession(sessionID string) {
	sid := strings.TrimSpace(sessionID)
	if sid == "" || strings.ContainsAny(sid, `/\`) || strings.Contains(sid, "..") {
		return
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return
	}
	pattern := filepath.Join(home, ".factory", "sessions", "*", sid+".jsonl")
	matches, err := filepath.Glob(pattern)
	if err != nil {
		return
	}
	for _, jsonlPath := range matches {
		fi, serr := os.Stat(jsonlPath)
		if serr != nil || fi.Size() > 8192 {
			continue
		}
		raw, rerr := os.ReadFile(jsonlPath)
		if rerr != nil {
			continue
		}
		if strings.Contains(string(raw), `"role":"user"`) || strings.Contains(string(raw), `"role": "user"`) {
			continue
		}
		_ = os.Remove(jsonlPath)
		_ = os.Remove(strings.TrimSuffix(jsonlPath, ".jsonl") + ".settings.json")
	}
}

func discoverFactoryDroidModelsWithKey(ctx context.Context, apiKey, baseURL string) []protocol.ModelCatalogEntry {
	bin, err := rpc.ResolveBinary("CC_BIN_DROID", "droid")
	if err != nil {
		return nil
	}
	pCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()

	cwd := os.TempDir()
	env := rpc.EnvOverrides{
		Set: map[string]string{
			"FACTORY_API_KEY": apiKey,
		},
	}
	if strings.TrimSpace(baseURL) != "" {
		env.Set["FACTORY_API_BASE_URL"] = strings.TrimSpace(baseURL)
	}
	proc, err := rpc.StartWithEnv(pCtx, cwd, env, bin, "exec", "--input-format", "stream-jsonrpc", "--output-format", "stream-jsonrpc")
	if err != nil {
		return nil
	}
	var probeSessionID string
	defer func() {
		_ = proc.Close()
		cleanupFactoryProbeSession(probeSessionID)
	}()

	initResp, err := proc.CallFactory(pCtx, "droid.initialize_session", map[string]any{
		"machineId": "cc-agent-host",
		"cwd":       cwd,
	})
	if err != nil {
		return nil
	}
	var initMeta struct {
		SessionID string `json:"sessionId"`
	}
	if json.Unmarshal(initResp.Result, &initMeta) == nil {
		probeSessionID = strings.TrimSpace(initMeta.SessionID)
	}

	resp, err := proc.CallFactory(pCtx, "droid.list_models", map[string]any{})
	if err != nil {
		return nil
	}
	var data struct {
		Models []struct {
			ID                     string   `json:"id"`
			ModelID                string   `json:"modelId"`
			ModelProvider          string   `json:"modelProvider"`
			DisplayName            string   `json:"displayName"`
			SupportedReasoning     []string `json:"supportedReasoningEfforts"`
			DefaultReasoningEffort string   `json:"defaultReasoningEffort"`
			IsCustom               bool     `json:"isCustom"`
			Deprecated             bool     `json:"deprecated"`
		} `json:"models"`
	}
	if json.Unmarshal(resp.Result, &data) != nil {
		return nil
	}
	seen := map[string]bool{}
	out := make([]protocol.ModelCatalogEntry, 0, len(data.Models))
	for _, m := range data.Models {
		id := strings.TrimSpace(m.ModelID)
		if id == "" {
			id = strings.TrimSpace(m.ID)
		}
		low := strings.ToLower(id)
		if id == "" || m.IsCustom || m.Deprecated || strings.HasPrefix(strings.ToLower(m.ID), "custom:") || strings.HasPrefix(low, "custom:") || seen[low] {
			continue
		}
		seen[low] = true
		effs := m.SupportedReasoning
		if len(effs) == 0 {
			effs = []string{"low", "medium", "high"}
		}
		defEff := strings.TrimSpace(m.DefaultReasoningEffort)
		if defEff == "" {
			defEff = "high"
		}
		disp := strings.TrimSpace(m.DisplayName)
		if disp == "" {
			disp = id
		}
		prov := strings.TrimSpace(m.ModelProvider)
		if prov == "" {
			prov = "factory"
		}
		out = append(out, protocol.ModelCatalogEntry{
			ID:                 id,
			DisplayName:        disp,
			Provider:           prov,
			Efforts:            effs,
			DefaultEffort:      defEff,
			SupportsImageInput: true,
		})
	}
	return out
}

func compactProbeErrorBody(raw []byte) string {
	s := strings.TrimSpace(string(raw))
	if s == "" {
		return "上游未返回错误详情"
	}
	// Collapse excessive whitespace/newlines so error banners remain compact
	s = strings.Join(strings.Fields(s), " ")
	runes := []rune(s)
	if len(runes) > 360 {
		return string(runes[:360]) + "…"
	}
	return s
}
