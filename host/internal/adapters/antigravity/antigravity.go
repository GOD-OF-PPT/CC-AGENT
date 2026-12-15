package antigravity

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"cc-agent/host/internal/adapters"
	"cc-agent/host/internal/adapters/acp"
	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/rpc"
)

type Adapter struct{}

func New() *Adapter { return &Adapter{} }

func (a *Adapter) Kind() protocol.HarnessKind { return protocol.HarnessKindAntigravity }

// NormalizeModel normalizes legacy model aliases per D38 because older `agy` builds
// reject un-hyphenated `gemini4-carbon` and expect effort-suffixed ACP model IDs
// (e.g. `gemini-4-carbon-high`, `claude-opus-5-5-high`). Newer `agy` builds exposing ACP
// `configOptions` automatically split effort suffixes in `acp.MatchModelConfigOption`.
func NormalizeModel(model, effort string) string {
	m := strings.TrimSpace(strings.ToLower(model))
	if m == "" {
		return ""
	}
	eff := strings.TrimSpace(strings.ToLower(effort))
	if eff == "" || eff == "xhigh" {
		eff = "high"
	}

	switch m {
	case "gemini4-carbon", "gemini-4-carbon":
		return "gemini-4-carbon-" + eff
	case "opus-5.5", "opus", "claude-opus-5-5":
		return "claude-opus-5-5-" + eff
	}

	// Handle prefix with missing hyphen: gemini4-carbon-high -> gemini-4-carbon-high
	if strings.HasPrefix(m, "gemini4-carbon-") {
		return "gemini-4-carbon-" + strings.TrimPrefix(m, "gemini4-carbon-")
	}
	return strings.TrimSpace(model)
}

func (a *Adapter) StartSession(ctx context.Context, params adapters.StartParams, cb adapters.SessionCallbacks) (adapters.SessionHandle, error) {
	bin, err := rpc.ResolveBinary("CC_BIN_AGY", "agy")
	if err != nil {
		return nil, fmt.Errorf("agy binary not found: %w", err)
	}
	normalized := NormalizeModel(params.Model, params.Effort)
	return acp.StartSession(ctx, acp.Config{
		Harness:          protocol.HarnessKindAntigravity,
		Binary:           bin,
		Args:             []string{"acp", "--stdio"},
		InitTimeout:      25 * time.Second,
		Model:            normalized,
		ModelNormalizer:  NormalizeModel,
		UseConfigOptions: true,
	}, params, cb)
}

func inferAGYEffort(modelID string) ([]string, string) {
	low := strings.ToLower(modelID)
	for _, suffix := range []string{"-xhigh", "-high", "-medium", "-low"} {
		if strings.HasSuffix(low, suffix) {
			eff := strings.TrimPrefix(suffix, "-")
			return []string{eff}, eff
		}
	}
	return []string{"low", "medium", "high"}, "high"
}

func inferAGYProvider(modelID string) string {
	low := strings.ToLower(modelID)
	switch {
	case strings.Contains(low, "claude"):
		return "anthropic"
	case strings.Contains(low, "gpt"):
		return "openai"
	default:
		return "google"
	}
}

var canonicalAGYEffortOrder = []string{"low", "medium", "high", "xhigh", "max"}

func sortAGYEfforts(set map[string]bool) []string {
	if len(set) == 0 {
		return nil
	}
	out := make([]string, 0, len(set))
	seen := make(map[string]bool, len(set))
	for _, e := range canonicalAGYEffortOrder {
		if set[e] {
			out = append(out, e)
			seen[e] = true
		}
	}
	for e := range set {
		if !seen[e] {
			out = append(out, e)
		}
	}
	return out
}

func parseAGYSessionModels(raw json.RawMessage) []adapters.ModelInfo {
	var parsed struct {
		Models struct {
			CurrentModelID  string `json:"currentModelId"`
			AvailableModels []struct {
				ModelID     string `json:"modelId"`
				ID          string `json:"id"`
				Name        string `json:"name"`
				Description string `json:"description"`
			} `json:"availableModels"`
		} `json:"models"`
	}
	_ = json.Unmarshal(raw, &parsed)

	configOpts := acp.ParseConfigOptions(raw)
	var modelOpt *acp.ConfigOption
	var thoughtOpt *acp.ConfigOption
	for i := range configOpts {
		if modelOpt == nil && (configOpts[i].ID == "model" || configOpts[i].Category == "model") {
			modelOpt = &configOpts[i]
		}
		if thoughtOpt == nil && (configOpts[i].ID == "thought_level" || configOpts[i].ID == "reasoning_effort" || configOpts[i].Category == "thought_level") {
			thoughtOpt = &configOpts[i]
		}
	}

	// Modern `agy` (ACP v1 `configOptions`): emit clean base models with per-model effort lists
	// derived from `models.availableModels` so users pick model + effort cleanly without duplicate rows.
	if modelOpt != nil {
		var entries []acp.ConfigOptionEntry
		entries = append(entries, modelOpt.Options...)
		for _, g := range modelOpt.Groups {
			entries = append(entries, g.Options...)
		}
		if len(entries) > 0 {
			effortsByBase := make(map[string]map[string]bool)
			descByBase := make(map[string]string)
			for _, m := range parsed.Models.AvailableModels {
				id := strings.TrimSpace(m.ModelID)
				if id == "" {
					id = strings.TrimSpace(m.ID)
				}
				if id == "" || strings.HasPrefix(strings.ToLower(id), "custom:") {
					continue
				}
				base, suf := acp.SplitModelEffortSuffix(id)
				baseKey := strings.ToLower(strings.TrimSpace(base))
				if suf != "" {
					if effortsByBase[baseKey] == nil {
						effortsByBase[baseKey] = make(map[string]bool)
					}
					effortsByBase[baseKey][suf] = true
				}
				if d := strings.TrimSpace(m.Description); d != "" && descByBase[baseKey] == "" {
					descByBase[baseKey] = d
				}
			}

			thoughtEfforts := make(map[string]bool)
			thoughtDefault := ""
			if thoughtOpt != nil {
				thoughtDefault = strings.ToLower(strings.TrimSpace(thoughtOpt.CurrentValue))
				for _, e := range thoughtOpt.Options {
					if v := strings.ToLower(strings.TrimSpace(e.Value)); v != "" {
						thoughtEfforts[v] = true
					}
				}
			}

			out := make([]adapters.ModelInfo, 0, len(entries))
			for _, e := range entries {
				id := strings.TrimSpace(e.Value)
				if id == "" || strings.HasPrefix(strings.ToLower(id), "custom:") {
					continue
				}
				baseKey := strings.ToLower(id)
				efforts := sortAGYEfforts(effortsByBase[baseKey])
				if len(efforts) == 0 && len(parsed.Models.AvailableModels) == 0 {
					efforts = sortAGYEfforts(thoughtEfforts)
				}
				defEff := ""
				if len(efforts) > 0 {
					for _, cand := range []string{thoughtDefault, "high", "medium", efforts[len(efforts)-1]} {
						if cand == "" {
							continue
						}
						for _, avail := range efforts {
							if strings.EqualFold(avail, cand) {
								defEff = avail
								break
							}
						}
						if defEff != "" {
							break
						}
					}
				}
				name := strings.TrimSpace(e.Name)
				if name == "" {
					name = id
				}
				desc := strings.TrimSpace(e.Description)
				if desc == "" {
					desc = descByBase[baseKey]
				}
				isDef := modelOpt.CurrentValue != "" && strings.EqualFold(id, modelOpt.CurrentValue)
				out = append(out, adapters.ModelInfo{
					ID:                 id,
					DisplayName:        name,
					Provider:           inferAGYProvider(id),
					Description:        desc,
					Efforts:            efforts,
					DefaultEffort:      defEff,
					SupportsImageInput: true,
					IsDefault:          isDef,
				})
			}
			if len(out) > 0 {
				return out
			}
		}
	}

	// Legacy `agy` fallback without `configOptions`: use `models.availableModels` directly.
	out := make([]adapters.ModelInfo, 0, len(parsed.Models.AvailableModels))
	for _, m := range parsed.Models.AvailableModels {
		id := strings.TrimSpace(m.ModelID)
		if id == "" {
			id = strings.TrimSpace(m.ID)
		}
		if id == "" || strings.HasPrefix(strings.ToLower(id), "custom:") {
			continue
		}
		efforts, defEff := inferAGYEffort(id)
		name := strings.TrimSpace(m.Name)
		if name == "" {
			name = id
		}
		out = append(out, adapters.ModelInfo{
			ID:                 id,
			DisplayName:        name,
			Provider:           inferAGYProvider(id),
			Description:        strings.TrimSpace(m.Description),
			Efforts:            efforts,
			DefaultEffort:      defEff,
			SupportsImageInput: true,
			IsDefault:          parsed.Models.CurrentModelID != "" && strings.EqualFold(id, parsed.Models.CurrentModelID),
		})
	}
	return out
}

var (
	agyANSICSIRe       = regexp.MustCompile(`\x1b\[[0-9;?]*[A-Za-z]`)
	agyModelIDTokenRe  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/-]*$`)
	agyEffortParenRe   = regexp.MustCompile(`(?i)\s*\((?:xhigh|high|medium|low|max|minimal|none|off)\)\s*$`)
	agySafeSessionIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{8,128}$`)
)

func readAGYDefaultModelSetting() string {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ""
	}
	raw, err := os.ReadFile(filepath.Join(home, ".gemini", "antigravity-cli", "settings.json"))
	if err != nil {
		return ""
	}
	var cfg struct {
		Model string `json:"model"`
	}
	if json.Unmarshal(raw, &cfg) != nil {
		return ""
	}
	return strings.TrimSpace(cfg.Model)
}

func stripAGYEffortLabelSuffix(name string) string {
	cleaned := strings.TrimSpace(agyEffortParenRe.ReplaceAllString(strings.TrimSpace(name), ""))
	if cleaned != "" {
		return cleaned
	}
	return strings.TrimSpace(name)
}

func pickAGYDefaultEffort(efforts []string, preferred string) string {
	if len(efforts) == 0 {
		return ""
	}
	for _, cand := range []string{strings.ToLower(strings.TrimSpace(preferred)), "high", "medium", efforts[len(efforts)-1]} {
		if cand == "" {
			continue
		}
		for _, avail := range efforts {
			if strings.EqualFold(avail, cand) {
				return avail
			}
		}
	}
	return efforts[len(efforts)-1]
}

// parseAGYModelsOutput parses the read-only stdout of `agy models` into grouped base models
// with per-model effort lists, matching the clean shape emitted by ACP v1 `configOptions`.
func parseAGYModelsOutput(raw string, defaultSetting string) []adapters.ModelInfo {
	if strings.TrimSpace(raw) == "" {
		return nil
	}

	type groupedModel struct {
		id              string
		displayName     string
		efforts         map[string]bool
		isDefault       bool
		preferredEffort string
	}

	defaultNorm := strings.ToLower(strings.TrimSpace(defaultSetting))
	var order []string
	byBase := make(map[string]*groupedModel)

	for _, rawLine := range strings.Split(raw, "\n") {
		if idx := strings.LastIndexByte(rawLine, '\r'); idx >= 0 {
			rawLine = rawLine[idx+1:]
		}
		line := strings.TrimSpace(agyANSICSIRe.ReplaceAllString(rawLine, ""))
		if line == "" {
			continue
		}
		lowLine := strings.ToLower(line)
		if strings.HasPrefix(lowLine, "fetching ") ||
			strings.HasPrefix(lowLine, "usage:") ||
			strings.HasPrefix(lowLine, "error:") ||
			strings.HasPrefix(lowLine, "available models") {
			continue
		}

		var rawID, rawName string
		if idPart, namePart, ok := strings.Cut(line, "\t"); ok {
			rawID = strings.TrimSpace(idPart)
			rawName = strings.TrimSpace(namePart)
		} else {
			fields := strings.Fields(line)
			if len(fields) == 0 {
				continue
			}
			rawID = strings.TrimSpace(fields[0])
			if len(fields) > 1 {
				rawName = strings.TrimSpace(strings.Join(fields[1:], " "))
			}
		}

		if rawID == "" || !agyModelIDTokenRe.MatchString(rawID) {
			continue
		}
		idLow := strings.ToLower(rawID)
		if idLow == "id" || idLow == "model" || idLow == "name" || strings.HasPrefix(idLow, "custom:") {
			continue
		}
		// Require either a separator (`-`, `_`, `.`, `:`, `/`) or a display name to avoid prose tokens.
		if !strings.ContainsAny(rawID, "-_.:/") && rawName == "" {
			continue
		}

		baseID, suf := acp.SplitModelEffortSuffix(rawID)
		baseKey := strings.ToLower(strings.TrimSpace(baseID))
		if baseKey == "" {
			continue
		}

		grp, exists := byBase[baseKey]
		if !exists {
			disp := rawName
			if suf != "" {
				disp = stripAGYEffortLabelSuffix(rawName)
			}
			if disp == "" {
				disp = baseID
			}
			grp = &groupedModel{
				id:          baseID,
				displayName: disp,
				efforts:     make(map[string]bool),
			}
			byBase[baseKey] = grp
			order = append(order, baseKey)
		}
		if suf != "" {
			grp.efforts[suf] = true
		}

		if defaultNorm != "" {
			if strings.EqualFold(rawID, defaultNorm) ||
				(rawName != "" && strings.EqualFold(rawName, defaultNorm)) ||
				strings.EqualFold(baseID, defaultNorm) ||
				strings.EqualFold(grp.displayName, defaultNorm) {
				grp.isDefault = true
				if suf != "" {
					grp.preferredEffort = suf
				}
			}
		}
	}

	if len(order) == 0 {
		return nil
	}

	out := make([]adapters.ModelInfo, 0, len(order))
	hasDefault := false
	for _, key := range order {
		grp := byBase[key]
		efforts := sortAGYEfforts(grp.efforts)
		if grp.isDefault {
			hasDefault = true
		}
		out = append(out, adapters.ModelInfo{
			ID:                 grp.id,
			DisplayName:        grp.displayName,
			Provider:           inferAGYProvider(grp.id),
			Efforts:            efforts,
			DefaultEffort:      pickAGYDefaultEffort(efforts, grp.preferredEffort),
			SupportsImageInput: true,
			IsDefault:          grp.isDefault,
		})
	}
	if !hasDefault && len(out) > 0 {
		out[0].IsDefault = true
	}
	return out
}

func listModelsFromCLI(ctx context.Context, cwd, bin string) ([]adapters.ModelInfo, error) {
	pCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	cmd := exec.CommandContext(pCtx, bin, "models")
	if strings.TrimSpace(cwd) != "" {
		cmd.Dir = cwd
	}
	cmd.Env = rpc.DefaultEnv()
	raw, err := cmd.Output()
	if err != nil {
		return nil, err
	}
	models := parseAGYModelsOutput(string(raw), readAGYDefaultModelSetting())
	if len(models) == 0 {
		return nil, fmt.Errorf("agy models returned no models")
	}
	return models, nil
}

func cleanupEmptyAGYProbeSession(sessionID string) {
	id := strings.TrimSpace(sessionID)
	if !agySafeSessionIDRe.MatchString(id) {
		return
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return
	}
	convDir := filepath.Join(home, ".gemini", "antigravity-cli", "conversations")
	for _, suffix := range []string{".db", ".db-wal", ".db-shm", ".db-journal"} {
		_ = os.Remove(filepath.Join(convDir, id+suffix))
	}
}

func listModelsViaACP(ctx context.Context, cwd, bin string) ([]adapters.ModelInfo, error) {
	pCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()

	proc, err := rpc.Start(pCtx, cwd, bin, "acp", "--stdio")
	if err != nil {
		return nil, err
	}

	var probeSessionID string
	defer func() {
		_ = proc.Close()
		cleanupEmptyAGYProbeSession(probeSessionID)
	}()

	if _, err := proc.Call(pCtx, "initialize", map[string]any{
		"protocolVersion":    1,
		"clientCapabilities": map[string]any{},
		"clientInfo":         map[string]any{"name": "cc-agent", "version": "0.2.0"},
	}); err != nil {
		return nil, err
	}

	resp, err := proc.Call(pCtx, "session/new", map[string]any{
		"cwd":        cwd,
		"mcpServers": []any{},
	})
	if err != nil {
		return nil, err
	}
	var sessMeta struct {
		SessionID string `json:"sessionId"`
	}
	_ = json.Unmarshal(resp.Result, &sessMeta)
	probeSessionID = strings.TrimSpace(sessMeta.SessionID)

	return parseAGYSessionModels(resp.Result), nil
}

// ListModels queries the read-only `agy models` CLI first (creating zero local SQLite
// conversation files), falling back to ACP `session/new` with immediate probe-DB cleanup
// only when the CLI subcommand is unavailable.
func (a *Adapter) ListModels(ctx context.Context, cwd string) ([]adapters.ModelInfo, error) {
	bin, err := rpc.ResolveBinary("CC_BIN_AGY", "agy")
	if err != nil {
		return nil, err
	}
	if models, cliErr := listModelsFromCLI(ctx, cwd, bin); cliErr == nil && len(models) > 0 {
		return models, nil
	}
	return listModelsViaACP(ctx, cwd, bin)
}

func normalizeAGYResetTime(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		return ""
	}
	// `agy usage --json` reports `1970-01-01T00:00:00Z` for untouched 100%-remaining buckets.
	if t.Year() <= 1971 {
		return ""
	}
	return t.UTC().Format(time.RFC3339)
}

func agyQuotaModelKey(groupName string, idx int) string {
	low := strings.ToLower(strings.TrimSpace(groupName))
	switch {
	case strings.Contains(low, "gemini"):
		return "gemini-models"
	case strings.Contains(low, "claude") || strings.Contains(low, "gpt"):
		return "claude-gpt-models"
	default:
		slug := strings.Map(func(r rune) rune {
			if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
				return r
			}
			if r == ' ' || r == '-' || r == '_' {
				return '-'
			}
			return -1
		}, low)
		slug = strings.Trim(slug, "-")
		if slug == "" {
			return fmt.Sprintf("antigravity-group-%d", idx+1)
		}
		return slug
	}
}

func fractionToUsedPercent(rem float64) float64 {
	if math.IsNaN(rem) || math.IsInf(rem, 0) {
		return 0
	}
	if rem < 0 {
		rem = 0
	}
	if rem > 1 {
		rem = 1
	}
	used := (1.0 - rem) * 100.0
	return math.Round(used*10) / 10
}

func parseAGYUsageJSON(raw []byte, now time.Time) []protocol.QuotaSnapshotItem {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil
	}
	if idx := bytes.IndexByte(trimmed, '{'); idx > 0 {
		trimmed = trimmed[idx:]
	}

	type agyBucket struct {
		ID                string   `json:"id"`
		Name              string   `json:"name"`
		Description       string   `json:"description"`
		Window            string   `json:"window"`
		RemainingFraction *float64 `json:"remaining_fraction"`
		ResetTime         string   `json:"reset_time"`
	}
	type agyGroup struct {
		Name        string      `json:"name"`
		Description string      `json:"description"`
		Buckets     []agyBucket `json:"buckets"`
	}
	var env struct {
		Status  string `json:"status"`
		Command struct {
			Name string `json:"name"`
			Data struct {
				Groups []agyGroup `json:"groups"`
			} `json:"data"`
		} `json:"command"`
	}
	if err := json.Unmarshal(trimmed, &env); err != nil {
		return nil
	}
	if len(env.Command.Data.Groups) == 0 {
		return nil
	}

	sampledAt := now.UTC().Format(time.RFC3339)
	items := make([]protocol.QuotaSnapshotItem, 0, len(env.Command.Data.Groups))

	for i, grp := range env.Command.Data.Groups {
		var b5h *agyBucket
		var bWeekly *agyBucket
		var fallback *agyBucket

		for j := range grp.Buckets {
			b := &grp.Buckets[j]
			if b.RemainingFraction == nil {
				continue
			}
			if fallback == nil {
				fallback = b
			}
			win := strings.ToLower(strings.TrimSpace(b.Window))
			idLow := strings.ToLower(strings.TrimSpace(b.ID))
			if b5h == nil && (win == "5h" || strings.HasSuffix(idLow, "-5h")) {
				b5h = b
			} else if bWeekly == nil && (win == "weekly" || strings.HasSuffix(idLow, "-weekly")) {
				bWeekly = b
			}
		}

		primary := b5h
		primaryWinMins := 300
		var secondary *agyBucket
		if primary != nil {
			secondary = bWeekly
		} else if bWeekly != nil {
			primary = bWeekly
			primaryWinMins = 10080
		} else if fallback != nil {
			primary = fallback
			primaryWinMins = 0
		} else {
			continue
		}

		primaryUsed := fractionToUsedPercent(*primary.RemainingFraction)
		primaryReset := normalizeAGYResetTime(primary.ResetTime)
		maxUsed := primaryUsed
		effectiveReset := primaryReset

		detail := map[string]any{
			"groupName":          strings.TrimSpace(grp.Name),
			"groupDescription":   strings.TrimSpace(grp.Description),
			"primaryUsedPercent": primaryUsed,
			"sampledAt":          sampledAt,
		}
		if primaryWinMins > 0 {
			detail["windowDurationMins"] = primaryWinMins
		}
		if primaryReset != "" {
			detail["primaryResetAt"] = primaryReset
		}

		if secondary != nil && secondary.RemainingFraction != nil {
			secUsed := fractionToUsedPercent(*secondary.RemainingFraction)
			secReset := normalizeAGYResetTime(secondary.ResetTime)
			detail["weeklyPercent"] = secUsed
			detail["secondaryUsedPercent"] = secUsed
			if secReset != "" {
				detail["weeklyResetAt"] = secReset
				detail["secondaryResetAt"] = secReset
			}
			if secUsed > maxUsed {
				maxUsed = secUsed
				if secReset != "" {
					effectiveReset = secReset
				}
			}
		}

		status := protocol.QuotaStatusNormal
		if maxUsed >= 99.95 {
			status = protocol.QuotaStatusExhausted
		} else if maxUsed >= 80 {
			status = protocol.QuotaStatusWarning
		}

		detailJSON, _ := json.Marshal(detail)
		items = append(items, protocol.QuotaSnapshotItem{
			Harness:     protocol.HarnessKindAntigravity,
			ModelKey:    agyQuotaModelKey(grp.Name, i),
			UsedPercent: maxUsed,
			Status:      status,
			ResetAt:     effectiveReset,
			Source:      "active_rpc",
			Detail:      detailJSON,
		})
	}
	return items
}

func (a *Adapter) PollQuota(ctx context.Context, cwd string) ([]protocol.QuotaSnapshotItem, error) {
	bin, err := rpc.ResolveBinary("CC_BIN_AGY", "agy")
	if err != nil {
		return nil, err
	}
	pCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	cmd := exec.CommandContext(pCtx, bin, "usage", "--json")
	if strings.TrimSpace(cwd) != "" {
		cmd.Dir = cwd
	}
	cmd.Env = rpc.DefaultEnv()
	raw, err := cmd.Output()
	if err != nil {
		return nil, err
	}
	return parseAGYUsageJSON(raw, time.Now()), nil
}
