package antigravity

import (
	"context"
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
		Harness:     protocol.HarnessKindAntigravity,
		Binary:      bin,
		Args:        []string{"acp", "--stdio"},
		InitTimeout: 25 * time.Second,
		Model:       normalized,
	}, params, cb)
}

func (a *Adapter) ListModels(_ context.Context, _ string) ([]adapters.ModelInfo, error) {
	return []adapters.ModelInfo{
		{ID: "gemini-4-carbon-high", DisplayName: "Gemini 4 Carbon (High)", Provider: "google", Efforts: []string{"low", "medium", "high"}, DefaultEffort: "high"},
		{ID: "claude-opus-5-5-high", DisplayName: "Claude Opus 5.5 (High)", Provider: "anthropic", Efforts: []string{"medium", "high"}, DefaultEffort: "high"},
	}, nil
}

func (a *Adapter) PollQuota(_ context.Context, _ string) ([]protocol.QuotaSnapshotItem, error) {
	return nil, nil
}
