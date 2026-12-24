package droid

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"cc-agent/host/internal/adapters"
	"cc-agent/host/internal/adapters/acp"
	"cc-agent/host/internal/channels"
	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/rpc"
)

type Adapter struct{}

func New() *Adapter { return &Adapter{} }

func (a *Adapter) Kind() protocol.HarnessKind { return protocol.HarnessKindDroid }

func NormalizeModel(model string) string {
	m := strings.TrimSpace(model)
	if m == "" || strings.EqualFold(m, "auto") || strings.EqualFold(m, "default") {
		return ""
	}
	if strings.EqualFold(m, "opus-5.5") {
		return "claude-opus-5-5"
	}
	if strings.EqualFold(m, "sonnet-5.5") {
		return "claude-sonnet-5-5"
	}
	return m
}

func isInvalidModelErr(err error) bool {
	if err == nil {
		return false
	}
	low := strings.ToLower(err.Error())
	return strings.Contains(low, "invalid model") ||
		strings.Contains(low, "unknown model") ||
		strings.Contains(low, "unsupported model") ||
		strings.Contains(low, "available built-in models:")
}

func normalizeDroidEffort(effort string) string {
	switch strings.ToLower(strings.TrimSpace(effort)) {
	case "off", "none", "minimal", "low", "medium", "high", "xhigh", "max":
		return strings.ToLower(strings.TrimSpace(effort))
	default:
		return ""
	}
}

func isInvalidEffortErr(err error) bool {
	if err == nil {
		return false
	}
	low := strings.ToLower(err.Error())
	return strings.Contains(low, "reasoning effort") ||
		strings.Contains(low, "reasoning-effort") ||
		strings.Contains(low, "invalid effort") ||
		strings.Contains(low, "unsupported effort")
}

func (a *Adapter) StartSession(ctx context.Context, params adapters.StartParams, cb adapters.SessionCallbacks) (adapters.SessionHandle, error) {
	bin, err := rpc.ResolveBinary("CC_BIN_DROID", "droid")
	if err != nil {
		return nil, fmt.Errorf("droid binary not found: %w", err)
	}
	isFactorySub := params.Channel != nil && params.Channel.WireProtocol == protocol.ChannelWireProtocolFactorySubscription
	model := params.Model
	if params.Channel == nil || isFactorySub {
		model = NormalizeModel(params.Model)
	}
	effort := normalizeDroidEffort(params.Effort)
	buildDroidLaunch := func(nextM, nextEff string, ch *protocol.RuntimeChannelConfig) (string, []string, rpc.EnvOverrides, func(), error) {
		eff := normalizeDroidEffort(nextEff)
		if ch == nil {
			norm := NormalizeModel(nextM)
			args := []string{"exec", "--output-format", "acp"}
			if norm != "" {
				args = append(args, "-m", norm)
			}
			if eff != "" {
				args = append(args, "-r", eff)
			}
			return norm, args, rpc.EnvOverrides{}, nil, nil
		}
		launch, lerr := channels.PrepareLaunch(protocol.HarnessKindDroid, nextM, ch)
		if lerr != nil {
			return "", nil, rpc.EnvOverrides{}, nil, lerr
		}
		args := []string{"exec", "--output-format", "acp"}
		args = append(args, launch.ExtraArgs...)
		if launch.EffectiveModel != "" {
			args = append(args, "-m", launch.EffectiveModel)
		}
		if eff != "" {
			args = append(args, "-r", eff)
		}
		return launch.EffectiveModel, args, launch.Env, func() { _ = launch.Close() }, nil
	}

	startWith := func(m, eff string) (adapters.SessionHandle, error) {
		effM, args, env, cleanup, prepErr := buildDroidLaunch(m, eff, params.Channel)
		if prepErr != nil {
			return nil, prepErr
		}
		return acp.StartSession(ctx, acp.Config{
			Harness:     protocol.HarnessKindDroid,
			Binary:      bin,
			Args:        args,
			Env:         env,
			OnClose:     cleanup,
			InitTimeout: 15 * time.Second,
			Model:       effM,
			ModelNormalizer: func(nextM, _ string) string {
				return NormalizeModel(nextM)
			},
			ArgsForModel: func(nextM string) []string {
				a := []string{"exec", "--output-format", "acp"}
				if strings.TrimSpace(nextM) != "" {
					a = append(a, "-m", strings.TrimSpace(nextM))
				}
				return a
			},
			PrepareReload: buildDroidLaunch,
		}, params, cb)
	}

	handle, err := startWith(model, effort)
	if err != nil && effort != "" && isInvalidEffortErr(err) {
		// Retry without -r if the target model or older droid binary rejects the requested effort level.
		if retryHandle, retryErr := startWith(model, ""); retryErr == nil {
			return retryHandle, nil
		}
	}
	if err != nil && (params.Channel == nil || isFactorySub) && model != "" && isInvalidModelErr(err) {
		// If a dated snapshot suffix (e.g. deepseek-v4.1-flash-1017) is rejected by an older local
		// droid CLI binary, first try the date-stripped base model (e.g. deepseek-v4.1-flash) so
		// Droid Core selections stay on Droid Core instead of falling back to default Standard Opus.
		if baseModel := stripDroidDateSnapshotSuffix(model); baseModel != "" && !strings.EqualFold(baseModel, model) {
			if retryHandle, retryErr := startWith(baseModel, effort); retryErr == nil {
				return retryHandle, nil
			}
			if effort != "" {
				if retryHandle, retryErr := startWith(baseModel, ""); retryErr == nil {
					return retryHandle, nil
				}
			}
		}
		// Older droid CLIs (e.g. v0.188.0) reject newer model IDs like claude-opus-5-5;
		// retry once without -m so droid uses the session's or local default supported model.
		if retryHandle, retryErr := startWith("", effort); retryErr == nil {
			return retryHandle, nil
		}
		if effort != "" {
			if retryHandle, retryErr := startWith("", ""); retryErr == nil {
				return retryHandle, nil
			}
		}
	}
	return handle, err
}

func readDroidDefaultModel() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	raw, err := os.ReadFile(filepath.Join(home, ".factory", "settings.json"))
	if err != nil {
		return ""
	}
	var cfg struct {
		Model string `json:"model"`
	}
	if json.Unmarshal(raw, &cfg) != nil {
		return ""
	}
	m := strings.TrimSpace(cfg.Model)
	if m == "" || strings.HasPrefix(strings.ToLower(m), "custom:") {
		return ""
	}
	return m
}

func inferDroidProvider(modelID string) string {
	low := strings.ToLower(modelID)
	switch {
	case strings.HasPrefix(low, "claude-"):
		return "anthropic"
	case strings.HasPrefix(low, "gpt-"):
		return "openai"
	case strings.HasPrefix(low, "gemini-"):
		return "google"
	default:
		return "factory"
	}
}

var (
	helpModelRowRe    = regexp.MustCompile(`^\s{2,}([A-Za-z0-9][A-Za-z0-9._:-]*)\s{2,}(.+?)\s*$`)
	helpDetailLineRe  = regexp.MustCompile(`^\s*-\s+(.+?):\s+supports reasoning:.*supported:\s*\[([^\]]*)\];\s*default:\s*([A-Za-z0-9_-]+)`)
	droidDateSuffixRe = regexp.MustCompile(`-(?:20\d{6}|\d{4})$`)
)

func stripDroidDateSnapshotSuffix(modelID string) string {
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return ""
	}
	return droidDateSuffixRe.ReplaceAllString(trimmed, "")
}

func parseDroidHelpOutput(raw string, defaultModel string) []adapters.ModelInfo {
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")

	type detailInfo struct {
		efforts       []string
		defaultEffort string
	}
	detailsByName := make(map[string]detailInfo)

	section := ""
	type rawModel struct {
		id          string
		displayName string
		helpDefault bool
	}
	var parsed []rawModel

	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		switch {
		case trimmed == "Available Models:":
			section = "models"
			continue
		case trimmed == "Model details:":
			section = "details"
			continue
		case section != "" && trimmed != "" && !strings.HasPrefix(line, " ") && strings.HasSuffix(trimmed, ":"):
			section = ""
			continue
		}

		if section == "models" {
			if trimmed == "" {
				section = ""
				continue
			}
			m := helpModelRowRe.FindStringSubmatch(line)
			if len(m) != 3 {
				continue
			}
			id := strings.TrimSpace(m[1])
			disp := strings.TrimSpace(m[2])
			if id == "" || strings.HasPrefix(strings.ToLower(id), "custom:") || strings.Contains(disp, "[Deprecated]") {
				continue
			}
			helpDefault := false
			if strings.HasSuffix(disp, "(default)") {
				helpDefault = true
				disp = strings.TrimSpace(strings.TrimSuffix(disp, "(default)"))
			}
			parsed = append(parsed, rawModel{id: id, displayName: disp, helpDefault: helpDefault})
		} else if section == "details" {
			if trimmed == "" {
				section = ""
				continue
			}
			m := helpDetailLineRe.FindStringSubmatch(line)
			if len(m) != 4 {
				continue
			}
			nameKey := strings.ToLower(strings.TrimSpace(m[1]))
			rawEffs := strings.Split(m[2], ",")
			effs := make([]string, 0, len(rawEffs))
			for _, e := range rawEffs {
				if v := strings.TrimSpace(e); v != "" {
					effs = append(effs, v)
				}
			}
			detailsByName[nameKey] = detailInfo{
				efforts:       effs,
				defaultEffort: strings.TrimSpace(m[3]),
			}
		}
	}

	out := make([]adapters.ModelInfo, 0, len(parsed))
	hasConfiguredMatch := false
	if defaultModel != "" {
		for _, item := range parsed {
			if strings.EqualFold(item.id, defaultModel) {
				hasConfiguredMatch = true
				break
			}
		}
	}

	for _, item := range parsed {
		det := detailsByName[strings.ToLower(item.displayName)]
		effs := det.efforts
		if len(effs) == 0 {
			effs = []string{"low", "medium", "high"}
		}
		defEff := det.defaultEffort
		if defEff == "" {
			defEff = "high"
		}
		isDef := false
		if hasConfiguredMatch {
			isDef = strings.EqualFold(item.id, defaultModel)
		} else {
			isDef = item.helpDefault
		}
		out = append(out, adapters.ModelInfo{
			ID:                 item.id,
			DisplayName:        item.displayName,
			Provider:           inferDroidProvider(item.id),
			Efforts:            effs,
			DefaultEffort:      defEff,
			SupportsImageInput: true,
			IsDefault:          isDef,
		})
	}
	return out
}

func listModelsFromHelp(ctx context.Context, cwd, bin string) ([]adapters.ModelInfo, error) {
	hCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	cmd := exec.CommandContext(hCtx, bin, "exec", "--help")
	if cwd != "" {
		cmd.Dir = cwd
	}
	cmd.Env = rpc.DefaultEnv()
	raw, err := cmd.CombinedOutput()
	if err != nil && len(raw) == 0 {
		return nil, err
	}
	models := parseDroidHelpOutput(string(raw), readDroidDefaultModel())
	if len(models) == 0 {
		return nil, fmt.Errorf("no built-in models found in droid exec --help")
	}
	return models, nil
}

// cleanupDroidProbeSession removes the empty probe transcript created by `droid.initialize_session`
// during live `droid.list_models` discovery so ~/.factory/sessions stays spotless.
func cleanupDroidProbeSession(sessionID string) {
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
		// Guard: only remove genuinely empty probe files (small and containing zero user turns).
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

// ListModels queries Factory Droid's live `droid.list_models` RPC first (which includes server-synced
// models such as GPT-6.2 Sol / GPT-6.2 Astra / GPT-6 Sol that static `droid exec --help` omits),
// immediately cleaning up the empty probe transcript file, and falls back to `droid exec --help`
// if RPC discovery is unavailable.
func (a *Adapter) ListModels(ctx context.Context, cwd string) ([]adapters.ModelInfo, error) {
	bin, err := rpc.ResolveBinary("CC_BIN_DROID", "droid")
	if err != nil {
		return nil, err
	}
	pCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	if rpcModels, rpcErr := a.listModelsViaRPC(pCtx, cwd, bin); rpcErr == nil && len(rpcModels) > 0 {
		return rpcModels, nil
	}
	return listModelsFromHelp(pCtx, cwd, bin)
}

func (a *Adapter) listModelsViaRPC(pCtx context.Context, cwd, bin string) ([]adapters.ModelInfo, error) {
	proc, err := rpc.Start(pCtx, cwd, bin, "exec", "--input-format", "stream-jsonrpc", "--output-format", "stream-jsonrpc")
	if err != nil {
		return nil, err
	}
	var probeSessionID string
	defer func() {
		_ = proc.Close()
		cleanupDroidProbeSession(probeSessionID)
	}()

	initResp, err := proc.CallFactory(pCtx, "droid.initialize_session", map[string]any{
		"machineId": "cc-agent-host",
		"cwd":       cwd,
	})
	if err != nil {
		return nil, err
	}
	var initMeta struct {
		SessionID string `json:"sessionId"`
		Settings  struct {
			ModelID string `json:"modelId"`
		} `json:"settings"`
	}
	if json.Unmarshal(initResp.Result, &initMeta) == nil {
		probeSessionID = strings.TrimSpace(initMeta.SessionID)
	}

	resp, err := proc.CallFactory(pCtx, "droid.list_models", map[string]any{})
	if err != nil {
		return nil, err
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
	_ = json.Unmarshal(resp.Result, &data)
	defaultModel := readDroidDefaultModel()
	if defaultModel == "" {
		cand := strings.TrimSpace(initMeta.Settings.ModelID)
		if cand != "" && !strings.HasPrefix(strings.ToLower(cand), "custom:") {
			defaultModel = cand
		}
	}
	out := make([]adapters.ModelInfo, 0, len(data.Models))
	for _, m := range data.Models {
		id := strings.TrimSpace(m.ModelID)
		if id == "" {
			id = strings.TrimSpace(m.ID)
		}
		if id == "" || m.IsCustom || m.Deprecated || strings.HasPrefix(strings.ToLower(m.ID), "custom:") || strings.HasPrefix(strings.ToLower(id), "custom:") {
			continue
		}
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
			prov = inferDroidProvider(id)
		}
		out = append(out, adapters.ModelInfo{
			ID:                 id,
			DisplayName:        disp,
			Provider:           prov,
			Efforts:            effs,
			DefaultEffort:      defEff,
			SupportsImageInput: true,
			IsDefault:          defaultModel != "" && strings.EqualFold(id, defaultModel),
		})
	}
	return out, nil
}

type factoryBillingBucket struct {
	UsedPercent *float64 `json:"usedPercent"`
	WindowEnd   string   `json:"windowEnd"`
}

type factoryBillingPool struct {
	FiveHour *factoryBillingBucket `json:"fiveHour"`
	Weekly   *factoryBillingBucket `json:"weekly"`
	Monthly  *factoryBillingBucket `json:"monthly"`
}

type factoryBillingLimitsResp struct {
	Limits struct {
		Standard *factoryBillingPool `json:"standard"`
		Core     *factoryBillingPool `json:"core"`
	} `json:"limits"`
	ExtraUsageBalanceCents float64 `json:"extraUsageBalanceCents"`
	OveragePreference      string  `json:"overagePreference"`
	ExtraUsageAllowed      bool    `json:"extraUsageAllowed"`
}

func summarizeFactoryPool(pool *factoryBillingPool, now time.Time) (usedPct float64, resetAt string, detail map[string]any) {
	detail = map[string]any{
		"sampledAt": now.UTC().Format(time.RFC3339),
	}
	if pool == nil {
		return 0, "", detail
	}
	evalBucket := func(b *factoryBillingBucket) (float64, string, bool) {
		if b == nil || b.UsedPercent == nil {
			return 0, "", false
		}
		endStr := strings.TrimSpace(b.WindowEnd)
		if endStr != "" {
			if ts, err := time.Parse(time.RFC3339, endStr); err == nil && !ts.After(now) {
				return 0, "", true
			}
		}
		v := math.Max(0, math.Min(100, *b.UsedPercent))
		return v, endStr, true
	}

	fhUsed, fhReset, fhOk := evalBucket(pool.FiveHour)
	wkUsed, wkReset, wkOk := evalBucket(pool.Weekly)
	moUsed, moReset, moOk := evalBucket(pool.Monthly)

	if fhOk {
		detail["primaryUsedPercent"] = fhUsed
		detail["windowDurationMins"] = 300
		if fhReset != "" {
			detail["primaryResetAt"] = fhReset
		}
	}
	if wkOk {
		detail["weeklyPercent"] = wkUsed
		if wkReset != "" {
			detail["weeklyResetAt"] = wkReset
		}
	}
	if moOk {
		detail["monthlyPercent"] = moUsed
		if moReset != "" {
			detail["monthlyResetAt"] = moReset
		}
	}

	usedPct = math.Max(fhUsed, math.Max(wkUsed, moUsed))
	if usedPct >= 100 {
		for _, pair := range []struct {
			u float64
			r string
		}{{moUsed, moReset}, {wkUsed, wkReset}, {fhUsed, fhReset}} {
			if pair.u >= 100 && pair.r != "" {
				resetAt = pair.r
				break
			}
		}
	} else {
		for _, r := range []string{fhReset, wkReset, moReset} {
			if r != "" {
				resetAt = r
				break
			}
		}
	}
	return usedPct, resetAt, detail
}

func (a *Adapter) PollQuota(ctx context.Context, _ string) ([]protocol.QuotaSnapshotItem, error) {
	// Never shell out to OS Keychain helpers (would pop GUI dialogs on macOS); only poll
	// natively when FACTORY_API_KEY is explicitly present in the daemon environment.
	apiKey := strings.TrimSpace(os.Getenv("FACTORY_API_KEY"))
	if apiKey == "" {
		return nil, nil
	}
	baseURL := strings.TrimRight(strings.TrimSpace(os.Getenv("FACTORY_API_BASE_URL")), "/")
	if baseURL == "" {
		baseURL = "https://api.factory.ai"
	}
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, baseURL+"/api/billing/limits", nil)
	if err != nil {
		return nil, nil
	}
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Accept", "application/json")
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		return nil, nil
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, nil
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 512*1024))
	if err != nil {
		return nil, nil
	}
	var parsed factoryBillingLimitsResp
	if json.Unmarshal(raw, &parsed) != nil {
		return nil, nil
	}
	now := time.Now().UTC()
	makeItem := func(modelKey, groupName string, pool *factoryBillingPool) protocol.QuotaSnapshotItem {
		used, resetAt, detail := summarizeFactoryPool(pool, now)
		detail["groupName"] = groupName
		if parsed.OveragePreference != "" {
			detail["overagePreference"] = parsed.OveragePreference
		}
		status := protocol.QuotaStatusNormal
		if used >= 100 {
			status = protocol.QuotaStatusExhausted
		} else if used >= 80 {
			status = protocol.QuotaStatusWarning
		}
		rawDetail, _ := json.Marshal(detail)
		return protocol.QuotaSnapshotItem{
			Harness:     protocol.HarnessKindDroid,
			ModelKey:    modelKey,
			UsedPercent: used,
			Status:      status,
			ResetAt:     resetAt,
			Source:      "active_rpc",
			Detail:      rawDetail,
		}
	}
	var items []protocol.QuotaSnapshotItem
	if parsed.Limits.Standard != nil {
		items = append(items, makeItem("standard-models", "Standard", parsed.Limits.Standard))
	}
	if parsed.Limits.Core != nil {
		items = append(items, makeItem("core-models", "Droid Core", parsed.Limits.Core))
	}
	return items, nil
}
