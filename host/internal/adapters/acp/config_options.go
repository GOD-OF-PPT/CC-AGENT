package acp

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/rpc"
)

// ConfigOptionEntry represents a single selectable option within an ACP v1 SessionConfigOption.
type ConfigOptionEntry struct {
	Value       string `json:"value"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

// ConfigOptionGroup represents a provider/category group of ACP v1 SessionConfigOption entries.
type ConfigOptionGroup struct {
	Group   string              `json:"group"`
	Name    string              `json:"name"`
	Options []ConfigOptionEntry `json:"options"`
}

// ConfigOption represents one ACP v1 session configuration option (`model`, `reasoning_effort`, etc.).
type ConfigOption struct {
	ID           string
	Name         string
	Category     string
	Type         string
	CurrentValue string
	Options      []ConfigOptionEntry
	Groups       []ConfigOptionGroup
}

func (c *ConfigOption) UnmarshalJSON(data []byte) error {
	var raw struct {
		ID           string            `json:"id"`
		Name         string            `json:"name"`
		Category     string            `json:"category"`
		Type         string            `json:"type"`
		CurrentValue string            `json:"currentValue"`
		Options      []json.RawMessage `json:"options"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	c.ID = raw.ID
	c.Name = raw.Name
	c.Category = raw.Category
	c.Type = raw.Type
	c.CurrentValue = raw.CurrentValue
	c.Options = nil
	c.Groups = nil

	for _, item := range raw.Options {
		var probe struct {
			Group   string              `json:"group"`
			Name    string              `json:"name"`
			Value   *string             `json:"value"`
			Desc    string              `json:"description"`
			Options []ConfigOptionEntry `json:"options"`
		}
		if json.Unmarshal(item, &probe) != nil {
			continue
		}
		if probe.Group != "" || len(probe.Options) > 0 {
			c.Groups = append(c.Groups, ConfigOptionGroup{
				Group:   probe.Group,
				Name:    probe.Name,
				Options: probe.Options,
			})
		} else if probe.Value != nil {
			c.Options = append(c.Options, ConfigOptionEntry{
				Value:       *probe.Value,
				Name:        probe.Name,
				Description: probe.Desc,
			})
		}
	}
	return nil
}

// ParseConfigOptions extracts `configOptions` from an ACP `session/new`, `session/resume`,
// `session/set_config_option`, or `config_option_update` JSON payload.
func ParseConfigOptions(raw json.RawMessage) []ConfigOption {
	if len(raw) == 0 {
		return nil
	}
	var env struct {
		ConfigOptions []ConfigOption `json:"configOptions"`
		Update        *struct {
			ConfigOptions []ConfigOption `json:"configOptions"`
		} `json:"update"`
	}
	if json.Unmarshal(raw, &env) != nil {
		return nil
	}
	if len(env.ConfigOptions) > 0 {
		return env.ConfigOptions
	}
	if env.Update != nil && len(env.Update.ConfigOptions) > 0 {
		return env.Update.ConfigOptions
	}
	return nil
}

// ParseAvailableModels extracts advertised model IDs from an ACP `session/new` or `session/load`
// `models.availableModels` array for servers that expose legacy `session/set_model`.
func ParseAvailableModels(raw json.RawMessage) []string {
	if len(raw) == 0 {
		return nil
	}
	var env struct {
		Models struct {
			AvailableModels []struct {
				ModelID string `json:"modelId"`
				ID      string `json:"id"`
			} `json:"availableModels"`
		} `json:"models"`
	}
	if json.Unmarshal(raw, &env) != nil || len(env.Models.AvailableModels) == 0 {
		return nil
	}
	out := make([]string, 0, len(env.Models.AvailableModels))
	for _, m := range env.Models.AvailableModels {
		id := strings.TrimSpace(m.ModelID)
		if id == "" {
			id = strings.TrimSpace(m.ID)
		}
		if id != "" {
			out = append(out, id)
		}
	}
	return out
}

// MatchAvailableModel matches a requested model (and optional effort) against an ACP server's
// `models.availableModels` list, bridging bare IDs (`gemini-4-neon`) and effort-suffixed IDs
// (`gemini-4-neon-high`, `gemini-4-neon-xhigh`) without ever switching model families.
func MatchAvailableModel(available []string, requested, effort string) (string, bool) {
	req := strings.TrimSpace(requested)
	if req == "" || len(available) == 0 {
		return "", false
	}
	for _, id := range available {
		if strings.EqualFold(id, req) {
			return id, true
		}
	}
	base, reqSuf := SplitModelEffortSuffix(req)
	eff := strings.TrimSpace(strings.ToLower(effort))
	if eff == "" {
		eff = reqSuf
	}
	tryEffs := make([]string, 0, 6)
	addEff := func(e string) {
		e = strings.TrimSpace(strings.ToLower(e))
		if e == "" {
			return
		}
		for _, prev := range tryEffs {
			if prev == e {
				return
			}
		}
		tryEffs = append(tryEffs, e)
	}
	if eff != "" {
		addEff(eff)
		switch eff {
		case "max":
			addEff("xhigh")
			addEff("high")
		case "xhigh":
			addEff("max")
			addEff("high")
		case "off", "none", "minimal":
			addEff("low")
		}
	}
	addEff("high")
	addEff("medium")
	addEff("low")

	for _, candEff := range tryEffs {
		cand := base + "-" + candEff
		for _, id := range available {
			if strings.EqualFold(id, cand) {
				return id, true
			}
		}
	}
	for _, id := range available {
		if strings.EqualFold(id, base) {
			return id, true
		}
	}
	return "", false
}

// ParseModelRouteValue decodes opaque ACP tuple values like `["deepseek-official","deepseek-v4-flash"]`.
func ParseModelRouteValue(val string) (provider, model string, ok bool) {
	trimmed := strings.TrimSpace(val)
	if !strings.HasPrefix(trimmed, "[") {
		return "", "", false
	}
	var tuple []string
	if json.Unmarshal([]byte(trimmed), &tuple) != nil || len(tuple) != 2 {
		return "", "", false
	}
	p := strings.TrimSpace(tuple[0])
	m := strings.TrimSpace(tuple[1])
	if m == "" {
		return "", "", false
	}
	return p, m, true
}

// SplitProviderModel splits `"provider/model"` into `(provider, model)` when a provider prefix is present.
func SplitProviderModel(raw string) (provider, model string) {
	s := strings.TrimSpace(raw)
	if p, m, ok := ParseModelRouteValue(s); ok {
		return p, m
	}
	if idx := strings.IndexByte(s, '/'); idx > 0 && idx < len(s)-1 {
		return strings.TrimSpace(s[:idx]), strings.TrimSpace(s[idx+1:])
	}
	return "", s
}

// SplitModelEffortSuffix separates legacy effort-suffixed model IDs such as
// `"claude-opus-5-5-high"` or `"gemini-4-neon-xhigh"` into `(baseModel, effort)`.
func SplitModelEffortSuffix(raw string) (baseModel, effort string) {
	s := strings.TrimSpace(raw)
	low := strings.ToLower(s)
	for _, suffix := range []string{"-xhigh", "-high", "-medium", "-low", "-max", "-minimal", "-none", "-off"} {
		if strings.HasSuffix(low, suffix) && len(s) > len(suffix) {
			return s[:len(s)-len(suffix)], strings.TrimPrefix(suffix, "-")
		}
	}
	return s, ""
}

// MatchModelConfigOption finds the `model` config option and matches `requested` (opaque JSON tuple,
// `"provider/model"`, bare `"model"`, or effort-suffixed `"model-high"`) to an advertised value.
func MatchModelConfigOption(options []ConfigOption, requested string) (configID, value, currentValue string, matched bool) {
	req := strings.TrimSpace(requested)
	if req == "" {
		return "", "", "", false
	}
	var target *ConfigOption
	for i := range options {
		if options[i].ID == "model" || options[i].Category == "model" {
			target = &options[i]
			break
		}
	}
	if target == nil {
		return "", "", "", false
	}

	type candidate struct {
		group string
		entry ConfigOptionEntry
	}
	var all []candidate
	for _, e := range target.Options {
		all = append(all, candidate{entry: e})
	}
	for _, g := range target.Groups {
		for _, e := range g.Options {
			all = append(all, candidate{group: g.Group, entry: e})
		}
	}

	matchSingle := func(q string) (string, bool) {
		// 1. Exact value match (e.g. opaque JSON tuple or plain model ID)
		for _, c := range all {
			if c.entry.Value == q || strings.EqualFold(c.entry.Value, q) {
				return c.entry.Value, true
			}
		}

		reqProv, reqModel := SplitProviderModel(q)

		// 2. Provider + model match (for `"provider/model"` requests)
		if reqProv != "" {
			for _, c := range all {
				p, m, ok := ParseModelRouteValue(c.entry.Value)
				if !ok {
					p = c.group
					m = c.entry.Value
				}
				if strings.EqualFold(p, reqProv) && strings.EqualFold(m, reqModel) {
					return c.entry.Value, true
				}
			}
		}

		// 3. Bare model match — prefer current provider first, then any provider
		curProv, _, _ := ParseModelRouteValue(target.CurrentValue)
		if curProv != "" {
			for _, c := range all {
				p, m, ok := ParseModelRouteValue(c.entry.Value)
				if !ok {
					p = c.group
					m = c.entry.Value
				}
				if strings.EqualFold(p, curProv) && strings.EqualFold(m, reqModel) {
					return c.entry.Value, true
				}
			}
		}
		for _, c := range all {
			_, m, ok := ParseModelRouteValue(c.entry.Value)
			if !ok {
				m = c.entry.Value
			}
			if strings.EqualFold(m, reqModel) {
				return c.entry.Value, true
			}
		}
		return "", false
	}

	if val, ok := matchSingle(req); ok {
		return target.ID, val, target.CurrentValue, true
	}

	// 4. Retry after stripping effort suffix (e.g. `"claude-opus-5-5-high"` -> `"claude-opus-5-5"`
	//    or `"gemini4-carbon-high"` -> `"gemini-4-carbon"`).
	reqProv, reqModel := SplitProviderModel(req)
	if base, suf := SplitModelEffortSuffix(reqModel); suf != "" {
		retryReq := base
		if reqProv != "" {
			retryReq = reqProv + "/" + base
		}
		if val, ok := matchSingle(retryReq); ok {
			return target.ID, val, target.CurrentValue, true
		}
	}

	return target.ID, "", target.CurrentValue, false
}

// MatchEffortConfigOption finds the `reasoning_effort` / `thought_level` config option and maps
// `requested` (including synonyms like `xhigh` <-> `max`, `none` <-> `off`) to an advertised value.
func MatchEffortConfigOption(options []ConfigOption, requested string) (configID, value, currentValue string, matched bool) {
	req := strings.TrimSpace(strings.ToLower(requested))
	if req == "" {
		return "", "", "", false
	}
	var target *ConfigOption
	for i := range options {
		if options[i].ID == "reasoning_effort" || options[i].Category == "thought_level" {
			target = &options[i]
			break
		}
	}
	if target == nil {
		return "", "", "", false
	}

	var entries []ConfigOptionEntry
	entries = append(entries, target.Options...)
	for _, g := range target.Groups {
		entries = append(entries, g.Options...)
	}

	tryOrder := []string{req}
	switch req {
	case "xhigh":
		tryOrder = append(tryOrder, "max", "high")
	case "max":
		tryOrder = append(tryOrder, "xhigh", "high")
	case "none":
		tryOrder = append(tryOrder, "off", "")
	case "off":
		tryOrder = append(tryOrder, "none", "")
	}

	for _, cand := range tryOrder {
		for _, e := range entries {
			if strings.EqualFold(strings.TrimSpace(e.Value), cand) {
				return target.ID, e.Value, target.CurrentValue, true
			}
		}
	}
	return target.ID, "", target.CurrentValue, false
}

// MatchModeConfigOption finds the `mode` config option (e.g. Antigravity's `default` / `accept-edits` /
// `auto` / `plan`) and maps CC-AGENT's `(permissionLevel, collaborationMode)` to an advertised value.
func MatchModeConfigOption(
	options []ConfigOption,
	permLevel protocol.PermissionLevel,
	collaborationMode string,
) (configID, value, currentValue string, matched bool) {
	var target *ConfigOption
	for i := range options {
		if options[i].ID == "mode" || options[i].Category == "mode" {
			target = &options[i]
			break
		}
	}
	if target == nil {
		return "", "", "", false
	}

	var entries []ConfigOptionEntry
	entries = append(entries, target.Options...)
	for _, g := range target.Groups {
		entries = append(entries, g.Options...)
	}

	var tryOrder []string
	if strings.EqualFold(strings.TrimSpace(collaborationMode), "plan") {
		tryOrder = []string{"plan"}
	} else {
		switch permLevel {
		case protocol.PermissionLevelReadOnly:
			// Never hijack read_only sessions into ACP "plan" mode unless collaborationMode=="plan":
			// Antigravity's internal plan-mode sandbox blocks audited cc_agent/* MCP tools before
			// consulting cc-host's Layer 0.75 policy. Falling back to "default" delegates tool
			// permissions to cc-host policy.Evaluate (allows cc_agent/* + read-only, denies writes).
			tryOrder = []string{"read-only", "default"}
		case protocol.PermissionLevelApproveWrites:
			tryOrder = []string{"default"}
		case protocol.PermissionLevelAutoInWorktree:
			tryOrder = []string{"auto", "accept-edits"}
		case protocol.PermissionLevelFullAuto:
			tryOrder = []string{"auto", "accept-edits"}
		default:
			return target.ID, "", target.CurrentValue, false
		}
	}

	for _, cand := range tryOrder {
		for _, e := range entries {
			if strings.EqualFold(strings.TrimSpace(e.Value), cand) {
				return target.ID, e.Value, target.CurrentValue, true
			}
		}
	}
	return target.ID, "", target.CurrentValue, false
}

func applyACPConfigOptions(
	ctx context.Context,
	proc *rpc.Process,
	harness protocol.HarnessKind,
	sessionID string,
	options []ConfigOption,
	model string,
	effort string,
	permLevel protocol.PermissionLevel,
	collaborationMode string,
	strictCustomChannel bool,
) ([]ConfigOption, bool, error) {
	curOpts := options
	if strings.TrimSpace(sessionID) == "" || len(curOpts) == 0 {
		return curOpts, false, nil
	}

	modelMatched := false
	effectiveEffort := strings.TrimSpace(effort)

	if strings.TrimSpace(model) != "" {
		cfgID, val, curVal, ok := MatchModelConfigOption(curOpts, model)
		if !ok {
			if strictCustomChannel {
				return curOpts, false, fmt.Errorf("%s acp model %q not found in session configOptions (refusing silent fallback)", harness, model)
			}
		} else {
			modelMatched = true
			if effectiveEffort == "" {
				_, reqModel := SplitProviderModel(model)
				if _, suffixEff := SplitModelEffortSuffix(reqModel); suffixEff != "" {
					effectiveEffort = suffixEff
				}
			}
			if val != curVal {
				resp, err := proc.Call(ctx, "session/set_config_option", map[string]any{
					"sessionId": sessionID,
					"configId":  cfgID,
					"value":     val,
				})
				if err != nil {
					if strictCustomChannel || !isACPMethodNotFoundErr(err) {
						return curOpts, false, fmt.Errorf("%s acp session/set_config_option (%s=%s): %w", harness, cfgID, val, err)
					}
				} else if updated := ParseConfigOptions(resp.Result); len(updated) > 0 {
					curOpts = updated
				}
			}
		}
	}

	if effectiveEffort != "" {
		cfgID, val, curVal, ok := MatchEffortConfigOption(curOpts, effectiveEffort)
		if ok && val != curVal {
			resp, err := proc.Call(ctx, "session/set_config_option", map[string]any{
				"sessionId": sessionID,
				"configId":  cfgID,
				"value":     val,
			})
			if err == nil {
				if updated := ParseConfigOptions(resp.Result); len(updated) > 0 {
					curOpts = updated
				}
			}
		}
	}

	if cfgID, val, curVal, ok := MatchModeConfigOption(curOpts, permLevel, collaborationMode); ok && val != curVal {
		resp, err := proc.Call(ctx, "session/set_config_option", map[string]any{
			"sessionId": sessionID,
			"configId":  cfgID,
			"value":     val,
		})
		if err == nil {
			if updated := ParseConfigOptions(resp.Result); len(updated) > 0 {
				curOpts = updated
			}
		}
	}

	return curOpts, modelMatched, nil
}
