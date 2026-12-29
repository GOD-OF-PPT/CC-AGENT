package dsh

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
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

func (a *Adapter) Kind() protocol.HarnessKind { return protocol.HarnessKindDsh }

func dshPermissionMode(level protocol.PermissionLevel) string {
	switch level {
	case protocol.PermissionLevelReadOnly:
		return "read-only"
	case protocol.PermissionLevelFullAuto:
		return "danger-full-access"
	default:
		return "workspace-write"
	}
}

// writeEphemeralPatch creates a temporary 0600 YAML overlay file for `dsh --profile acp --patch <file>`.
func writeEphemeralPatch(prefix, yamlBody string) (string, func(), error) {
	f, err := os.CreateTemp("", prefix+"-*.yml")
	if err != nil {
		return "", nil, err
	}
	p := filepath.Clean(f.Name())
	_ = f.Chmod(0o600)
	if _, err := f.WriteString(yamlBody); err != nil {
		_ = f.Close()
		_ = os.Remove(p)
		return "", nil, err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(p)
		return "", nil, err
	}
	return p, func() { _ = os.Remove(p) }, nil
}

func quoteYAMLString(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func buildRoutePatchYAML(provider, model string) string {
	var b strings.Builder
	b.WriteString("- id: acp\n  config:\n")
	if strings.TrimSpace(provider) != "" {
		b.WriteString("    provider: ")
		b.WriteString(quoteYAMLString(strings.TrimSpace(provider)))
		b.WriteString("\n")
	}
	if strings.TrimSpace(model) != "" {
		b.WriteString("    model: ")
		b.WriteString(quoteYAMLString(strings.TrimSpace(model)))
		b.WriteString("\n")
	}
	return b.String()
}

func resolveAbsCwd(cwd string) string {
	trimmed := strings.TrimSpace(cwd)
	if trimmed != "" {
		if abs, err := filepath.Abs(trimmed); err == nil {
			if st, serr := os.Stat(abs); serr == nil && st.IsDir() {
				return abs
			}
		}
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		return home
	}
	if wd, err := os.Getwd(); err == nil && strings.TrimSpace(wd) != "" {
		return wd
	}
	return os.TempDir()
}

func (a *Adapter) StartSession(ctx context.Context, params adapters.StartParams, cb adapters.SessionCallbacks) (adapters.SessionHandle, error) {
	bin, err := rpc.ResolveBinary("CC_BIN_DSH", "dsh")
	if err != nil {
		return nil, fmt.Errorf("dsh binary not found: %w", err)
	}

	buildLaunch := func(nextModel, _ string, nextPerm protocol.PermissionLevel, ch *protocol.RuntimeChannelConfig) (string, []string, rpc.EnvOverrides, func(), error) {
		env := rpc.EnvOverrides{
			Set: map[string]string{
				"DSH_PERMISSION_MODE": dshPermissionMode(nextPerm),
			},
		}
		if ch != nil {
			launch, lerr := channels.PrepareLaunch(protocol.HarnessKindDsh, nextModel, ch)
			if lerr != nil {
				return "", nil, rpc.EnvOverrides{}, nil, lerr
			}
			for k, v := range launch.Env.Set {
				env.Set[k] = v
			}
			env.Unset = append(env.Unset, launch.Env.Unset...)
			args := append([]string{"--profile", "acp"}, launch.ExtraArgs...)
			return launch.EffectiveModel, args, env, func() { _ = launch.Close() }, nil
		}

		trimmed := strings.TrimSpace(nextModel)
		if strings.EqualFold(trimmed, "auto") || strings.EqualFold(trimmed, "default") {
			trimmed = ""
		}
		args := []string{"--profile", "acp"}
		var cleanup func()
		if prov, mdl := acp.SplitProviderModel(trimmed); prov != "" && mdl != "" {
			// Patch initial ACP provider/model so `initialize` inspects the selected route
			// (enabling image prompt capability when that exact route supports images).
			patchPath, patchCleanup, perr := writeEphemeralPatch("cc-dsh-route", buildRoutePatchYAML(prov, mdl))
			if perr == nil {
				args = append(args, "--patch", patchPath)
				cleanup = patchCleanup
			}
		}
		return trimmed, args, env, cleanup, nil
	}

	effModel, args, env, cleanup, prepErr := buildLaunch(params.Model, params.Effort, params.PermissionLevel, params.Channel)
	if prepErr != nil {
		return nil, prepErr
	}

	return acp.StartSession(ctx, acp.Config{
		Harness:                protocol.HarnessKindDsh,
		Binary:                 bin,
		Args:                   args,
		Env:                    env,
		OnClose:                cleanup,
		InitTimeout:            30 * time.Second,
		Model:                  effModel,
		PrepareReloadWithPerm:  buildLaunch,
		UseSessionResume:       true,
		UseConfigOptions:       true,
		SyncMCPConnect:         true,
		CloseSessionOnTeardown: true,
	}, params, cb)
}

func parseModelsFromSessionNewResult(raw json.RawMessage, supportsImage bool) []adapters.ModelInfo {
	configOpts := acp.ParseConfigOptions(raw)

	var defaultEfforts []string
	defaultEffort := "high"
	for _, opt := range configOpts {
		if opt.ID == "reasoning_effort" || opt.Category == "thought_level" {
			var effs []string
			for _, e := range opt.Options {
				v := strings.TrimSpace(e.Value)
				if v != "" {
					effs = append(effs, v)
				}
			}
			if len(effs) > 0 {
				defaultEfforts = effs
			}
			if cur := strings.TrimSpace(opt.CurrentValue); cur != "" {
				defaultEffort = cur
			} else if len(effs) > 0 {
				defaultEffort = effs[0]
			}
			break
		}
	}
	if len(defaultEfforts) == 0 {
		defaultEfforts = []string{"low", "high", "max"}
	}

	var out []adapters.ModelInfo
	seen := make(map[string]bool)

	for _, opt := range configOpts {
		if opt.ID != "model" && opt.Category != "model" {
			continue
		}
		addEntry := func(groupID, groupName string, e acp.ConfigOptionEntry) {
			prov, modelID, isTuple := acp.ParseModelRouteValue(e.Value)
			if !isTuple {
				prov = strings.TrimSpace(groupID)
				modelID = strings.TrimSpace(e.Value)
			}
			if modelID == "" {
				return
			}
			canonicalID := modelID
			if prov != "" {
				canonicalID = prov + "/" + modelID
			}
			key := strings.ToLower(canonicalID)
			if seen[key] {
				return
			}
			seen[key] = true

			disp := strings.TrimSpace(e.Name)
			if disp == "" {
				disp = modelID
			}
			if groupName != "" && !strings.Contains(strings.ToLower(disp), strings.ToLower(groupName)) {
				disp = fmt.Sprintf("%s · %s", disp, groupName)
			}

			out = append(out, adapters.ModelInfo{
				ID:                 canonicalID,
				DisplayName:        disp,
				Provider:           prov,
				Description:        strings.TrimSpace(e.Description),
				Efforts:            append([]string(nil), defaultEfforts...),
				DefaultEffort:      defaultEffort,
				SupportsImageInput: supportsImage,
				IsDefault:          opt.CurrentValue != "" && e.Value == opt.CurrentValue,
			})
		}
		for _, g := range opt.Groups {
			for _, e := range g.Options {
				addEntry(g.Group, strings.TrimSpace(g.Name), e)
			}
		}
		for _, e := range opt.Options {
			addEntry("", "", e)
		}
	}

	if len(out) > 0 {
		return out
	}

	// Fallback for legacy/community dsh-acp servers returning `models.availableModels`.
	var legacy struct {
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
	if json.Unmarshal(raw, &legacy) == nil {
		for _, m := range legacy.Models.AvailableModels {
			id := strings.TrimSpace(m.ModelID)
			if id == "" {
				id = strings.TrimSpace(m.ID)
			}
			if id == "" || seen[strings.ToLower(id)] {
				continue
			}
			seen[strings.ToLower(id)] = true
			name := strings.TrimSpace(m.Name)
			if name == "" {
				name = id
			}
			prov, _ := acp.SplitProviderModel(id)
			if prov == "" {
				prov = "deepseek"
			}
			out = append(out, adapters.ModelInfo{
				ID:                 id,
				DisplayName:        name,
				Provider:           prov,
				Description:        strings.TrimSpace(m.Description),
				Efforts:            append([]string(nil), defaultEfforts...),
				DefaultEffort:      defaultEffort,
				SupportsImageInput: supportsImage,
				IsDefault:          legacy.Models.CurrentModelID != "" && strings.EqualFold(id, legacy.Models.CurrentModelID),
			})
		}
	}

	return out
}

// ListModels probes `dsh --profile acp` live via ACP `initialize` + `session/new` (`configOptions`),
// redirecting session persistence to an ephemeral temp directory so probing leaves zero junk sessions
// in the user's `$DSH_HOME/sessions`.
func (a *Adapter) ListModels(ctx context.Context, cwd string) ([]adapters.ModelInfo, error) {
	bin, err := rpc.ResolveBinary("CC_BIN_DSH", "dsh")
	if err != nil {
		return nil, err
	}

	probeCwd := resolveAbsCwd(cwd)
	probeRoot, err := os.MkdirTemp("", "cc-dsh-probe-*")
	if err != nil {
		return nil, err
	}
	defer func() { _ = os.RemoveAll(probeRoot) }()

	probeSessionsDir := filepath.Join(probeRoot, "sessions")
	_ = os.MkdirAll(probeSessionsDir, 0o700)
	probePatchPath := filepath.Join(probeRoot, "probe.patch.yml")
	probePatchYAML := fmt.Sprintf("- id: session-persistence-jsonl\n  config:\n    root: %s\n", quoteYAMLString(probeSessionsDir))
	if err := os.WriteFile(probePatchPath, []byte(probePatchYAML), 0o600); err != nil {
		return nil, err
	}

	pCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()

	proc, err := rpc.StartWithEnv(pCtx, probeCwd, rpc.EnvOverrides{}, bin, "--profile", "acp", "--patch", probePatchPath)
	if err != nil {
		return nil, err
	}
	defer func() { _ = proc.Close() }()

	initResp, err := proc.Call(pCtx, "initialize", map[string]any{
		"protocolVersion":    1,
		"clientCapabilities": map[string]any{},
		"clientInfo":         map[string]any{"name": "cc-agent", "version": "0.2.0"},
	})
	if err != nil {
		return nil, err
	}
	supportsImage := true
	var initCaps struct {
		AgentCapabilities struct {
			PromptCapabilities *struct {
				Image *bool `json:"image"`
			} `json:"promptCapabilities"`
		} `json:"agentCapabilities"`
	}
	if len(initResp.Result) > 0 && json.Unmarshal(initResp.Result, &initCaps) == nil {
		if initCaps.AgentCapabilities.PromptCapabilities != nil && initCaps.AgentCapabilities.PromptCapabilities.Image != nil {
			supportsImage = *initCaps.AgentCapabilities.PromptCapabilities.Image
		}
	}

	resp, err := proc.Call(pCtx, "session/new", map[string]any{
		"cwd":        probeCwd,
		"mcpServers": []any{},
	})
	if err != nil {
		return nil, err
	}

	var sid struct {
		SessionID string `json:"sessionId"`
	}
	if json.Unmarshal(resp.Result, &sid) == nil && sid.SessionID != "" {
		cCtx, cCancel := context.WithTimeout(context.Background(), 2*time.Second)
		_, _ = proc.Call(cCtx, "session/close", map[string]any{"sessionId": sid.SessionID})
		cCancel()
	}

	return parseModelsFromSessionNewResult(resp.Result, supportsImage), nil
}

func (a *Adapter) PollQuota(_ context.Context, _ string) ([]protocol.QuotaSnapshotItem, error) {
	return nil, nil
}
