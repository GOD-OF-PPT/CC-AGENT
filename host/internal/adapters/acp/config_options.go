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

// SessionModels captures the legacy/parallel ACP `models` object returned in
// `session/new`, `session/load`, or `session/resume` responses.
type SessionModels struct {
	CurrentModelID string
	Available      []string
}

// SessionModes captures the ACP `modes` object (`currentModeId` + `availableModes`)
// returned in `session/new`, `session/load`, `session/resume`, or `current_mode_update` updates.
type SessionModes struct {
	CurrentModeID string
	Available     []string
}

// ParseSessionModes extracts `modes.currentModeId` and `modes.availableModes`
// from an ACP session initialization or update payload.
func ParseSessionModes(raw json.RawMessage) SessionModes {
	if len(raw) == 0 {
		return SessionModes{}
	}
	var env struct {
		Modes *struct {
			CurrentModeID  string `json:"currentModeId"`
			AvailableModes []struct {
				ID     string `json:"id"`
				ModeID string `json:"modeId"`
			} `json:"availableModes"`
		} `json:"modes"`
		Update *struct {
			CurrentModeID string `json:"currentModeId"`
		} `json:"update"`
	}
	if json.Unmarshal(raw, &env) != nil {
		return SessionModes{}
	}
	if env.Modes == nil {
		if env.Update != nil && strings.TrimSpace(env.Update.CurrentModeID) != "" {
			return SessionModes{CurrentModeID: strings.TrimSpace(env.Update.CurrentModeID)}
		}
		return SessionModes{}
	}
	out := SessionModes{
		CurrentModeID: strings.TrimSpace(env.Modes.CurrentModeID),
	}
	seen := make(map[string]bool, len(env.Modes.AvailableModes))
	for _, m := range env.Modes.AvailableModes {
		id := strings.TrimSpace(m.ID)
		if id == "" {
			id = strings.TrimSpace(m.ModeID)
		}
		if id == "" {
			continue
		}
		key := strings.ToLower(id)
		if seen[key] {
			continue
		}
		seen[key] = true
		out.Available = append(out.Available, id)
	}
	return out
}

func modeCandidateOrder(permLevel protocol.PermissionLevel, collaborationMode string) []string {
	if strings.EqualFold(strings.TrimSpace(collaborationMode), "plan") {
		return []string{"plan", "spec"}
	}
	switch permLevel {
	case protocol.PermissionLevelReadOnly:
		// Never hijack read_only sessions into ACP "plan"/"spec" mode unless collaborationMode=="plan":
		// Antigravity's internal plan-mode sandbox blocks audited cc_agent/* MCP tools before
		// consulting cc-host's Layer 0.75 policy. Falling back to "default"/"normal" delegates tool
		// permissions to cc-host policy.Evaluate (allows cc_agent/* + read-only, denies writes).
		return []string{"read-only", "readonly", "default", "normal"}
	case protocol.PermissionLevelApproveWrites:
		return []string{"default", "normal", "manual"}
	case protocol.PermissionLevelAutoInWorktree:
		return []string{"auto", "auto-medium", "accept-edits", "workspace-write", "auto-low"}
	case protocol.PermissionLevelFullAuto:
		return []string{"bypassPermissions", "danger-full-access", "full-auto", "yolo", "auto-high", "auto", "accept-edits"}
	default:
		return nil
	}
}

// HasModeConfigOption reports whether `options` advertises a `mode` configOption.
func HasModeConfigOption(options []ConfigOption) bool {
	for i := range options {
		if options[i].ID == "mode" || options[i].Category == "mode" {
			return true
		}
	}
	return false
}

// MatchAvailableMode resolves `(permLevel, collaborationMode)` against an ACP server's
// `modes.availableModes` list for `session/set_mode`.
func MatchAvailableMode(
	sm SessionModes,
	permLevel protocol.PermissionLevel,
	collaborationMode string,
) (modeID string, alreadyCurrent bool, matched bool) {
	if len(sm.Available) == 0 {
		return "", false, false
	}
	tryOrder := modeCandidateOrder(permLevel, collaborationMode)
	for _, cand := range tryOrder {
		for _, avail := range sm.Available {
			if strings.EqualFold(strings.TrimSpace(avail), cand) {
				return avail, sm.CurrentModeID != "" && strings.EqualFold(avail, sm.CurrentModeID), true
			}
		}
	}
	return "", false, false
}

// ParseSessionModels extracts `models.currentModelId` and `models.availableModels`
// from an ACP `session/new`, `session/load`, or `session/resume` result payload.
func ParseSessionModels(raw json.RawMessage) SessionModels {
	if len(raw) == 0 {
		return SessionModels{}
	}
	var env struct {
		Models *struct {
			CurrentModelID  string `json:"currentModelId"`
			AvailableModels []struct {
				ModelID string `json:"modelId"`
				ID      string `json:"id"`
			} `json:"availableModels"`
		} `json:"models"`
	}
	if json.Unmarshal(raw, &env) != nil || env.Models == nil {
		return SessionModels{}
	}
	out := SessionModels{
		CurrentModelID: strings.TrimSpace(env.Models.CurrentModelID),
	}
	seen := make(map[string]bool, len(env.Models.AvailableModels))
	for _, m := range env.Models.AvailableModels {
		id := strings.TrimSpace(m.ModelID)
		if id == "" {
			id = strings.TrimSpace(m.ID)
		}
		if id == "" {
			continue
		}
		key := strings.ToLower(id)
		if seen[key] {
			continue
		}
		seen[key] = true
		out.Available = append(out.Available, id)
	}
	return out
}

func compactModelID(raw string) string {
	return strings.ReplaceAll(strings.ToLower(strings.TrimSpace(raw)), "-", "")
}

func preferredEffortSuffixOrder(effort string) []string {
	switch strings.ToLower(strings.TrimSpace(effort)) {
	case "xhigh":
		return []string{"xhigh", "max", "high", "medium", "low"}
	case "max":
		return []string{"max", "xhigh", "high", "medium", "low"}
	case "high":
		return []string{"high", "medium", "low", "xhigh", "max"}
	case "medium":
		return []string{"medium", "high", "low", "xhigh", "max"}
	case "low":
		return []string{"low", "medium", "high", "xhigh", "max"}
	case "minimal", "none", "off":
		return []string{"minimal", "none", "off", "low", "medium", "high"}
	default:
		return []string{"high", "medium", "low", "xhigh", "max"}
	}
}

// MatchAvailableModel resolves `(requestedModel, effort)` against an ACP server's
// advertised `models.availableModels` list, bridging base model IDs (`gemini-4-neon` + `high`)
// and effort-suffixed ACP model IDs (`gemini-4-neon-high`) in both directions.
func MatchAvailableModel(sm SessionModels, requestedModel, effort string) (modelID string, alreadyCurrent bool, matched bool) {
	req := strings.TrimSpace(requestedModel)
	if req == "" || len(sm.Available) == 0 {
		return "", false, false
	}
	returnMatch := func(id string) (string, bool, bool) {
		return id, sm.CurrentModelID != "" && strings.EqualFold(id, sm.CurrentModelID), true
	}

	// 1. Exact case-insensitive match
	for _, id := range sm.Available {
		if strings.EqualFold(id, req) {
			return returnMatch(id)
		}
	}

	// 2. Compact hyphen-insensitive match (e.g. `gemini4-carbon-high` -> `gemini-4-carbon-high`)
	compactReq := compactModelID(req)
	for _, id := range sm.Available {
		if compactModelID(id) == compactReq {
			return returnMatch(id)
		}
	}

	// 3. Effort-suffixed family match (e.g. `gemini-4-neon` + `xhigh` -> `gemini-4-neon-xhigh`,
	//    or `claude-opus-5-5` + `xhigh` -> `claude-opus-5-5-high` when xhigh is unavailable)
	baseReq, reqSuffix := SplitModelEffortSuffix(req)
	compactBase := compactModelID(baseReq)
	preferredEff := reqSuffix
	if preferredEff == "" {
		preferredEff = effort
	}
	for _, effCand := range preferredEffortSuffixOrder(preferredEff) {
		for _, id := range sm.Available {
			availBase, availSuffix := SplitModelEffortSuffix(id)
			if availSuffix != "" && compactModelID(availBase) == compactBase && strings.EqualFold(availSuffix, effCand) {
				return returnMatch(id)
			}
		}
	}

	// 4. Reverse direction: suffixed request (`gemini-4-neon-xhigh`) -> bare available ID (`gemini-4-neon`)
	if reqSuffix != "" {
		for _, id := range sm.Available {
			if compactModelID(id) == compactBase {
				return returnMatch(id)
			}
		}
	}

	// 5. Fallback to any remaining effort-suffixed ID of the exact same model family
	for _, id := range sm.Available {
		availBase, availSuffix := SplitModelEffortSuffix(id)
		if availSuffix != "" && compactModelID(availBase) == compactBase {
			return returnMatch(id)
		}
	}

	return "", false, false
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
// `auto` / `plan` or Factory Droid's `autonomy_level`: `normal` / `spec` / `auto-low` / `auto-medium` / `auto-high`)
// and maps CC-AGENT's `(permissionLevel, collaborationMode)` to an advertised value.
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

	tryOrder := modeCandidateOrder(permLevel, collaborationMode)
	if len(tryOrder) == 0 {
		return target.ID, "", target.CurrentValue, false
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
