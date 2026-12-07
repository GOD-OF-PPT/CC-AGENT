package probes

import (
	"context"
	"encoding/json"
	"sort"
	"strings"
	"sync"
	"time"

	"cc-agent/spikes/internal/redact"
	"cc-agent/spikes/internal/rpc"
)

// DroidModelInfo stores sanitized metadata for a built-in Droid model.
type DroidModelInfo struct {
	ID             string   `json:"id"`
	Provider       string   `json:"provider"`
	DisplayName    string   `json:"display_name"`
	Efforts        []string `json:"supported_reasoning_efforts,omitempty"`
	DefaultEffort  string   `json:"default_reasoning_effort,omitempty"`
}

// DroidResult captures Spike 2, 9, 10, 13, 14 findings for Factory Droid.
type DroidResult struct {
	CLIVersion             string           `json:"cli_version"`
	StreamJSONRPCInitOK    bool             `json:"stream_jsonrpc_init_ok"`
	ProtocolVersion        string           `json:"protocol_version,omitempty"`
	SessionID              string           `json:"session_id,omitempty"`
	BuiltinModels          []DroidModelInfo `json:"builtin_models,omitempty"`
	HasOpus55              bool             `json:"has_opus_5_5"`
	OpusModelIDs           []string         `json:"opus_model_ids,omitempty"`
	GPT62SolFound          bool             `json:"gpt_6_2_sol_found"`
	Gemini4CarbonFound     bool             `json:"gemini_4_carbon_found"`
	StreamRPCNotifTypes    []string         `json:"stream_rpc_notif_types,omitempty"`
	ACPInitOK              bool             `json:"acp_init_ok"`
	ACPCapabilitiesSnippet string           `json:"acp_capabilities_snippet,omitempty"`
	ACPSessionID           string           `json:"acp_session_id,omitempty"`
	ACPSessionNewSnippet   string           `json:"acp_session_new_snippet,omitempty"`
	ACPPermissionCaptured  bool             `json:"acp_permission_captured"`
	ACPPermissionSnippet   string           `json:"acp_permission_snippet,omitempty"`
	ACPPromptCompleted     bool             `json:"acp_prompt_completed"`
	ACPUpdateTypes         []string         `json:"acp_update_types,omitempty"`
	ACPResumeOK            bool             `json:"acp_resume_ok"`
	ACPResumeLatencyMS     int64            `json:"acp_resume_latency_ms,omitempty"`
	ACPResumeReplySnippet  string           `json:"acp_resume_reply_snippet,omitempty"`
	QuotaSignalsObserved   string           `json:"quota_signals_observed,omitempty"`
	Errors                 []string         `json:"errors,omitempty"`
}

// RunDroidProbe tests both droid exec stream-jsonrpc (for model catalog & native RPC)
// and droid exec --output-format acp (for unified ACP approval + resume flow).
func RunDroidProbe(ctx context.Context) *DroidResult {
	res := &DroidResult{CLIVersion: "droid 0.228.0"}

	wsDir, cleanup, err := CreateTempGitWorkspace("cc-agent-droid-spike-")
	if err != nil {
		res.Errors = append(res.Errors, "temp ws: "+err.Error())
		return res
	}
	defer cleanup()

	runDroidStreamJSONRPC(ctx, wsDir, res)
	runDroidACP(ctx, wsDir, res)
	return res
}

func runDroidStreamJSONRPC(ctx context.Context, wsDir string, res *DroidResult) {
	pCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()

	proc, err := rpc.Start(pCtx, wsDir, "/Users/gordon/.local/bin/droid",
		"exec", "--input-format", "stream-jsonrpc", "--output-format", "stream-jsonrpc")
	if err != nil {
		res.Errors = append(res.Errors, "start droid stream-jsonrpc: "+err.Error())
		return
	}
	defer func() { _ = proc.Close() }()

	var mu sync.Mutex
	notifSet := make(map[string]bool)
	proc.SetLineHandler(func(msg rpc.RawMessage) {
		var env struct {
			FactoryProtocolVersion string `json:"factoryProtocolVersion"`
			Params                 struct {
				Notification struct {
					Type string `json:"type"`
				} `json:"notification"`
			} `json:"params"`
		}
		if json.Unmarshal(msg.Raw, &env) == nil {
			mu.Lock()
			if env.FactoryProtocolVersion != "" && res.ProtocolVersion == "" {
				res.ProtocolVersion = env.FactoryProtocolVersion
			}
			if env.Params.Notification.Type != "" {
				notifSet[env.Params.Notification.Type] = true
			}
			mu.Unlock()
		}
	})

	initResp, err := proc.CallFactory(pCtx, "droid.initialize_session", map[string]any{
		"machineId": "cc-agent-spike-mac",
		"cwd":       wsDir,
	})
	if err != nil {
		res.Errors = append(res.Errors, "droid.initialize_session: "+redact.String(err.Error()))
		return
	}
	res.StreamJSONRPCInitOK = true
	var initData struct {
		SessionID string `json:"sessionId"`
	}
	_ = json.Unmarshal(initResp.Result, &initData)
	res.SessionID = initData.SessionID

	// Query built-in model catalog (Spike 10 & 14) - strictly skip custom:* entries.
	if mResp, err := proc.CallFactory(pCtx, "droid.list_models", map[string]any{}); err == nil {
		var mData struct {
			Models []struct {
				ID                      string   `json:"id"`
				ModelID                 string   `json:"modelId"`
				ModelProvider           string   `json:"modelProvider"`
				DisplayName             string   `json:"displayName"`
				SupportedReasoning      []string `json:"supportedReasoningEfforts"`
				DefaultReasoningEffort  string   `json:"defaultReasoningEffort"`
				IsCustom                bool     `json:"isCustom"`
			} `json:"models"`
		}
		if json.Unmarshal(mResp.Result, &mData) == nil {
			for _, m := range mData.Models {
				id := m.ModelID
				if id == "" {
					id = m.ID
				}
				if m.IsCustom || strings.HasPrefix(m.ID, "custom:") || strings.HasPrefix(id, "custom:") {
					continue
				}
				res.BuiltinModels = append(res.BuiltinModels, DroidModelInfo{
					ID:            id,
					Provider:      m.ModelProvider,
					DisplayName:   m.DisplayName,
					Efforts:       m.SupportedReasoning,
					DefaultEffort: m.DefaultReasoningEffort,
				})
				low := strings.ToLower(id + " " + m.DisplayName)
				if strings.Contains(low, "opus") {
					res.OpusModelIDs = append(res.OpusModelIDs, id)
					if strings.Contains(low, "5-5") || strings.Contains(low, "5.5") {
						res.HasOpus55 = true
					}
				}
				if strings.Contains(low, "gpt-6.2-sol") || strings.Contains(low, "gpt-6-2-sol") {
					res.GPT62SolFound = true
				}
				if strings.Contains(low, "gemini-4-carbon") || strings.Contains(low, "gemini4-carbon") {
					res.Gemini4CarbonFound = true
				}
			}
		}
	} else {
		res.Errors = append(res.Errors, "droid.list_models: "+redact.String(err.Error()))
	}

	mu.Lock()
	for k := range notifSet {
		res.StreamRPCNotifTypes = append(res.StreamRPCNotifTypes, k)
	}
	sort.Strings(res.StreamRPCNotifTypes)
	mu.Unlock()
}

func runDroidACP(ctx context.Context, wsDir string, res *DroidResult) {
	pCtx, cancel := context.WithTimeout(ctx, 75*time.Second)
	defer cancel()

	proc, err := rpc.Start(pCtx, wsDir, "/Users/gordon/.local/bin/droid",
		"exec", "--output-format", "acp")
	if err != nil {
		res.Errors = append(res.Errors, "start droid acp: "+err.Error())
		return
	}

	var mu sync.Mutex
	updSet := make(map[string]bool)
	var quotaHint strings.Builder

	proc.SetServerRequestHandler(func(msg rpc.RawMessage) (any, error) {
		if msg.Method == "session/request_permission" {
			mu.Lock()
			res.ACPPermissionCaptured = true
			res.ACPPermissionSnippet = redact.String(compactSnippet(msg.Params, 360))
			mu.Unlock()

			// Pick an allow_once option dynamically from params.options.
			var p struct {
				Options []struct {
					OptionID string `json:"optionId"`
					Kind     string `json:"kind"`
				} `json:"options"`
			}
			_ = json.Unmarshal(msg.Params, &p)
			chosen := ""
			for _, o := range p.Options {
				if o.Kind == "allow_once" || strings.Contains(strings.ToLower(o.OptionID), "allow") {
					chosen = o.OptionID
					break
				}
			}
			if chosen == "" && len(p.Options) > 0 {
				chosen = p.Options[0].OptionID
			}
			return map[string]any{
				"outcome": map[string]any{
					"outcome":  "selected",
					"optionId": chosen,
				},
			}, nil
		}
		return nil, nil
	})

	proc.SetLineHandler(func(msg rpc.RawMessage) {
		if msg.Method == "session/update" {
			var p struct {
				Update struct {
					SessionUpdate string `json:"sessionUpdate"`
				} `json:"update"`
			}
			if json.Unmarshal(msg.Params, &p) == nil && p.Update.SessionUpdate != "" {
				mu.Lock()
				updSet[p.Update.SessionUpdate] = true
				if strings.Contains(strings.ToLower(string(msg.Params)), "usage") || strings.Contains(strings.ToLower(string(msg.Params)), "quota") {
					if quotaHint.Len() < 300 {
						quotaHint.WriteString(redact.String(compactSnippet(msg.Params, 140)) + "; ")
					}
				}
				mu.Unlock()
			}
		}
	})

	initResp, err := proc.Call(pCtx, "initialize", map[string]any{
		"protocolVersion":    1,
		"clientCapabilities": map[string]any{},
		"clientInfo":         map[string]any{"name": "cc-agent-spike", "version": "0.1.0"},
	})
	if err != nil {
		res.Errors = append(res.Errors, "droid acp initialize: "+redact.String(err.Error()))
		_ = proc.Close()
		return
	}
	res.ACPInitOK = true
	res.ACPCapabilitiesSnippet = redact.String(compactSnippet(initResp.Result, 320))

	snResp, err := proc.Call(pCtx, "session/new", map[string]any{
		"cwd":        wsDir,
		"mcpServers": []any{},
	})
	if err != nil {
		res.Errors = append(res.Errors, "droid acp session/new: "+redact.String(err.Error()))
		_ = proc.Close()
		return
	}
	res.ACPSessionNewSnippet = redact.String(compactSnippet(snResp.Result, 320))
	var snData struct {
		SessionID string `json:"sessionId"`
	}
	_ = json.Unmarshal(snResp.Result, &snData)
	res.ACPSessionID = snData.SessionID

	// Note: set mode to default/ask if available so shell tool triggers session/request_permission, or simply prompt a command.
	if snData.SessionID != "" {
		_, _ = proc.Call(pCtx, "session/set_mode", map[string]any{
			"sessionId": snData.SessionID,
			"modeId":    "default",
		})
		promptCtx, pCancel := context.WithTimeout(pCtx, 40*time.Second)
		prResp, perr := proc.Call(promptCtx, "session/prompt", map[string]any{
			"sessionId": snData.SessionID,
			"prompt": []map[string]any{
				{"type": "text", "text": "Run the shell command `echo droid-acp-spike-ok` and reply with only its output."},
			},
		})
		pCancel()
		if perr != nil {
			res.Errors = append(res.Errors, "droid acp session/prompt: "+redact.String(perr.Error()))
		} else {
			res.ACPPromptCompleted = true
			if strings.Contains(strings.ToLower(string(prResp.Result)), "usage") {
				quotaHint.WriteString("promptResult=" + redact.String(compactSnippet(prResp.Result, 180)))
			}
		}
	}

	mu.Lock()
	for k := range updSet {
		res.ACPUpdateTypes = append(res.ACPUpdateTypes, k)
	}
	sort.Strings(res.ACPUpdateTypes)
	res.QuotaSignalsObserved = strings.TrimSpace(quotaHint.String())
	mu.Unlock()

	_ = proc.Close()

	// Stateless resume via a second droid acp process + session/load (Spike 13)
	if res.ACPSessionID != "" {
		rStart := time.Now()
		rCtx, rCancel := context.WithTimeout(ctx, 45*time.Second)
		defer rCancel()

		proc2, err := rpc.Start(rCtx, wsDir, "/Users/gordon/.local/bin/droid", "exec", "--output-format", "acp")
		if err == nil {
			var reply strings.Builder
			var rmu sync.Mutex
			proc2.SetLineHandler(func(msg rpc.RawMessage) {
				if msg.Method == "session/update" {
					var p struct {
						Update struct {
							SessionUpdate string `json:"sessionUpdate"`
							Content       struct {
								Text string `json:"text"`
							} `json:"content"`
						} `json:"update"`
					}
					if json.Unmarshal(msg.Params, &p) == nil && p.Update.SessionUpdate == "agent_message_chunk" {
						rmu.Lock()
						reply.WriteString(p.Update.Content.Text)
						rmu.Unlock()
					}
				}
			})
			if _, err := proc2.Call(rCtx, "initialize", map[string]any{
				"protocolVersion":    1,
				"clientCapabilities": map[string]any{},
			}); err == nil {
				if _, lerr := proc2.Call(rCtx, "session/load", map[string]any{
					"sessionId":  res.ACPSessionID,
					"cwd":        wsDir,
					"mcpServers": []any{},
				}); lerr != nil {
					res.Errors = append(res.Errors, "droid acp session/load: "+redact.String(lerr.Error()))
				} else {
					if _, perr := proc2.Call(rCtx, "session/prompt", map[string]any{
						"sessionId": res.ACPSessionID,
						"prompt": []map[string]any{
							{"type": "text", "text": "What exact string did I ask you to echo in the previous turn? Reply with only that string."},
						},
					}); perr == nil {
						res.ACPResumeOK = true
						res.ACPResumeLatencyMS = nowMS(rStart)
						rmu.Lock()
						res.ACPResumeReplySnippet = redact.String(strings.TrimSpace(reply.String()))
						rmu.Unlock()
					} else {
						res.Errors = append(res.Errors, "droid acp resume prompt: "+redact.String(perr.Error()))
					}
				}
			}
			_ = proc2.Close()
		}
	}
}
