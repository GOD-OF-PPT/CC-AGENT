package droid

import (
	"context"
	"encoding/json"
	"fmt"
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

func (a *Adapter) StartSession(ctx context.Context, params adapters.StartParams, cb adapters.SessionCallbacks) (adapters.SessionHandle, error) {
	bin, err := rpc.ResolveBinary("CC_BIN_DROID", "droid")
	if err != nil {
		return nil, fmt.Errorf("droid binary not found: %w", err)
	}
	model := params.Model
	if params.Channel == nil {
		model = NormalizeModel(params.Model)
	}
	buildDroidLaunch := func(nextM string, ch *protocol.RuntimeChannelConfig) (string, []string, rpc.EnvOverrides, func(), error) {
		if ch == nil {
			norm := NormalizeModel(nextM)
			args := []string{"exec", "--output-format", "acp"}
			if norm != "" {
				args = append(args, "-m", norm)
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
		return launch.EffectiveModel, args, launch.Env, func() { _ = launch.Close() }, nil
	}

	startWithModel := func(m string) (adapters.SessionHandle, error) {
		effM, args, env, cleanup, prepErr := buildDroidLaunch(m, params.Channel)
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

	handle, err := startWithModel(model)
	if err != nil && params.Channel == nil && model != "" && isInvalidModelErr(err) {
		// Older droid CLIs (e.g. v0.188.0) reject newer model IDs like claude-opus-5-5;
		// retry once without -m so droid uses the session's or local default supported model.
		if retryHandle, retryErr := startWithModel(""); retryErr == nil {
			return retryHandle, nil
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
)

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

// ListModels queries Factory Droid built-in models via `droid exec --help` first
// (read-only, avoiding creating empty "New Session" probe transcripts in ~/.factory/sessions),
// falling back to stream-jsonrpc if `--help` yields no models, while strictly skipping user custom:* entries.
func (a *Adapter) ListModels(ctx context.Context, cwd string) ([]adapters.ModelInfo, error) {
	bin, err := rpc.ResolveBinary("CC_BIN_DROID", "droid")
	if err != nil {
		return nil, err
	}
	pCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	if helpModels, helpErr := listModelsFromHelp(pCtx, cwd, bin); helpErr == nil && len(helpModels) > 0 {
		return helpModels, nil
	}
	return a.listModelsViaRPC(pCtx, cwd, bin)
}

func (a *Adapter) listModelsViaRPC(pCtx context.Context, cwd, bin string) ([]adapters.ModelInfo, error) {
	proc, err := rpc.Start(pCtx, cwd, bin, "exec", "--input-format", "stream-jsonrpc", "--output-format", "stream-jsonrpc")
	if err != nil {
		return nil, err
	}
	defer func() { _ = proc.Close() }()

	if _, err := proc.CallFactory(pCtx, "droid.initialize_session", map[string]any{
		"machineId": "cc-agent-host",
		"cwd":       cwd,
	}); err != nil {
		return nil, err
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
		} `json:"models"`
	}
	_ = json.Unmarshal(resp.Result, &data)
	defaultModel := readDroidDefaultModel()
	out := make([]adapters.ModelInfo, 0, len(data.Models))
	for _, m := range data.Models {
		id := m.ModelID
		if id == "" {
			id = m.ID
		}
		if m.IsCustom || strings.HasPrefix(m.ID, "custom:") || strings.HasPrefix(id, "custom:") {
			continue
		}
		out = append(out, adapters.ModelInfo{
			ID:                 id,
			DisplayName:        m.DisplayName,
			Provider:           m.ModelProvider,
			Efforts:            m.SupportedReasoning,
			DefaultEffort:      m.DefaultReasoningEffort,
			SupportsImageInput: true,
			IsDefault:          defaultModel != "" && strings.EqualFold(id, defaultModel),
		})
	}
	return out, nil
}

func (a *Adapter) PollQuota(_ context.Context, _ string) ([]protocol.QuotaSnapshotItem, error) {
	return nil, nil
}
