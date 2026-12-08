package droid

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
	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/rpc"
)

type Adapter struct{}

func New() *Adapter { return &Adapter{} }

func (a *Adapter) Kind() protocol.HarnessKind { return protocol.HarnessKindDroid }

func NormalizeModel(model string) string {
	m := strings.TrimSpace(model)
	if m == "" || strings.EqualFold(m, "opus-5.5") || strings.EqualFold(m, "opus") {
		return "claude-opus-5-5"
	}
	return m
}

func (a *Adapter) StartSession(ctx context.Context, params adapters.StartParams, cb adapters.SessionCallbacks) (adapters.SessionHandle, error) {
	bin, err := rpc.ResolveBinary("CC_BIN_DROID", "droid")
	if err != nil {
		return nil, fmt.Errorf("droid binary not found: %w", err)
	}
	model := NormalizeModel(params.Model)
	args := []string{"exec", "--output-format", "acp"}
	if model != "" {
		args = append(args, "-m", model)
	}
	return acp.StartSession(ctx, acp.Config{
		Harness:     protocol.HarnessKindDroid,
		Binary:      bin,
		Args:        args,
		InitTimeout: 15 * time.Second,
		Model:       model,
		ModelNormalizer: func(m, _ string) string {
			return NormalizeModel(m)
		},
		ArgsForModel: func(m string) []string {
			a := []string{"exec", "--output-format", "acp"}
			if strings.TrimSpace(m) != "" {
				a = append(a, "-m", strings.TrimSpace(m))
			}
			return a
		},
	}, params, cb)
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

// ListModels queries Factory Droid built-in models via stream-jsonrpc while strictly
// skipping user custom:* entries (never exposing custom endpoints or API keys).
func (a *Adapter) ListModels(ctx context.Context, cwd string) ([]adapters.ModelInfo, error) {
	bin, err := rpc.ResolveBinary("CC_BIN_DROID", "droid")
	if err != nil {
		return nil, err
	}
	pCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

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
