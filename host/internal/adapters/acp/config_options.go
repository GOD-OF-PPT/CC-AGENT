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

// MatchModelConfigOption finds the `model` config option and matches `requested` (opaque JSON tuple,
// `"provider/model"`, or bare `"model"`) to an advertised value.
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

	// 1. Exact value match (e.g. opaque JSON tuple or plain model ID)
	for _, c := range all {
		if c.entry.Value == req || strings.EqualFold(c.entry.Value, req) {
			return target.ID, c.entry.Value, target.CurrentValue, true
		}
	}

	reqProv, reqModel := SplitProviderModel(req)

	// 2. Provider + model match (for `"provider/model"` requests)
	if reqProv != "" {
		for _, c := range all {
			p, m, ok := ParseModelRouteValue(c.entry.Value)
			if !ok {
				p = c.group
				m = c.entry.Value
			}
			if strings.EqualFold(p, reqProv) && strings.EqualFold(m, reqModel) {
				return target.ID, c.entry.Value, target.CurrentValue, true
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
				return target.ID, c.entry.Value, target.CurrentValue, true
			}
		}
	}
	for _, c := range all {
		_, m, ok := ParseModelRouteValue(c.entry.Value)
		if !ok {
			m = c.entry.Value
		}
		if strings.EqualFold(m, reqModel) {
			return target.ID, c.entry.Value, target.CurrentValue, true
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

func applyACPConfigOptions(
	ctx context.Context,
	proc *rpc.Process,
	harness protocol.HarnessKind,
	sessionID string,
	options []ConfigOption,
	model string,
	effort string,
	strictCustomChannel bool,
) ([]ConfigOption, error) {
	curOpts := options
	if strings.TrimSpace(sessionID) == "" || len(curOpts) == 0 {
		return curOpts, nil
	}

	if strings.TrimSpace(model) != "" {
		cfgID, val, curVal, ok := MatchModelConfigOption(curOpts, model)
		if !ok {
			if strictCustomChannel {
				return curOpts, fmt.Errorf("%s acp model %q not found in session configOptions (refusing silent fallback)", harness, model)
			}
		} else if val != curVal {
			resp, err := proc.Call(ctx, "session/set_config_option", map[string]any{
				"sessionId": sessionID,
				"configId":  cfgID,
				"value":     val,
			})
			if err != nil {
				if strictCustomChannel || !isACPMethodNotFoundErr(err) {
					return curOpts, fmt.Errorf("%s acp session/set_config_option (%s=%s): %w", harness, cfgID, val, err)
				}
			} else if updated := ParseConfigOptions(resp.Result); len(updated) > 0 {
				curOpts = updated
			}
		}
	}

	if strings.TrimSpace(effort) != "" {
		cfgID, val, curVal, ok := MatchEffortConfigOption(curOpts, effort)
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

	return curOpts, nil
}
