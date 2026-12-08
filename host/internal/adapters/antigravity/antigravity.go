package antigravity

import (
	"context"
	"encoding/json"
	"fmt"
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

// NormalizeModel normalizes model aliases per D38 because `agy` rejects un-hyphenated
// `gemini4-carbon` and expects effort-suffixed ACP model IDs (e.g. `gemini-4-carbon-high`,
// `claude-opus-5-5-high`).
func NormalizeModel(model, effort string) string {
	m := strings.TrimSpace(strings.ToLower(model))
	eff := strings.TrimSpace(strings.ToLower(effort))
	if eff == "" || eff == "xhigh" {
		eff = "high"
	}

	switch m {
	case "", "gemini4-carbon", "gemini-4-carbon":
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
		Harness:         protocol.HarnessKindAntigravity,
		Binary:          bin,
		Args:            []string{"acp", "--stdio"},
		InitTimeout:     25 * time.Second,
		Model:           normalized,
		ModelNormalizer: NormalizeModel,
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

func (a *Adapter) ListModels(ctx context.Context, cwd string) ([]adapters.ModelInfo, error) {
	bin, err := rpc.ResolveBinary("CC_BIN_AGY", "agy")
	if err != nil {
		return nil, err
	}
	pCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()

	proc, err := rpc.Start(pCtx, cwd, bin, "acp", "--stdio")
	if err != nil {
		return nil, err
	}
	defer func() { _ = proc.Close() }()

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
	_ = json.Unmarshal(resp.Result, &parsed)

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
	return out, nil
}

func (a *Adapter) PollQuota(_ context.Context, _ string) ([]protocol.QuotaSnapshotItem, error) {
	return nil, nil
}
