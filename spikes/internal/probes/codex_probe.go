package probes

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"cc-agent/spikes/internal/redact"
	"cc-agent/spikes/internal/rpc"
)

// CodexResult captures Spike 4, 9, 12, 13, 14 empirical findings for codex app-server.
type CodexResult struct {
	CLIVersion            string              `json:"cli_version"`
	HandshakeOK           bool                `json:"handshake_ok"`
	InitSnippet           string              `json:"init_snippet,omitempty"`
	ModelCount            int                 `json:"model_count"`
	GPT62SolFound         bool                `json:"gpt_6_2_sol_found"`
	GPT62SolEfforts       []string            `json:"gpt_6_2_sol_efforts,omitempty"`
	SampleModels          []string            `json:"sample_models,omitempty"`
	RateLimitsOK          bool                `json:"rate_limits_ok"`
	RateLimitsSnippet     string              `json:"rate_limits_snippet,omitempty"`
	UsageReadOK           bool                `json:"usage_read_ok"`
	UsageReadSnippet      string              `json:"usage_read_snippet,omitempty"`
	ThreadID              string              `json:"thread_id,omitempty"`
	ApprovalIntercepted   bool                `json:"approval_intercepted"`
	ApprovalMethod        string              `json:"approval_method,omitempty"`
	ApprovalParamsSnippet string              `json:"approval_params_snippet,omitempty"`
	TurnCompleted         bool                `json:"turn_completed"`
	TurnEventTypes        []string            `json:"turn_event_types,omitempty"`
	InterruptTested       bool                `json:"interrupt_tested"`
	InterruptResult       string              `json:"interrupt_result,omitempty"`
	ResumeOK              bool                `json:"resume_ok"`
	ResumeLatencyMS       int64               `json:"resume_latency_ms,omitempty"`
	ResumeReplySnippet    string              `json:"resume_reply_snippet,omitempty"`
	ImageGenAttempted     bool                `json:"image_gen_attempted"`
	ImageGenSucceeded     bool                `json:"image_gen_succeeded"`
	ImageGenEvents        []string            `json:"image_gen_events,omitempty"`
	ImageGenAssetPath     string              `json:"image_gen_asset_path,omitempty"`
	ImageGenCodexDirDelta []string            `json:"image_gen_codex_dir_delta,omitempty"`
	ImageGenNotes         string              `json:"image_gen_notes,omitempty"`
	Errors                []string            `json:"errors,omitempty"`
	GeneratedImageForNext string              `json:"-"` // internal path passed to Spike 11
}

// RunCodexProbe executes Codex app-server handshake, model catalog, rate limits,
// approval callback, interrupt, stateless resume, and built-in image generation.
func RunCodexProbe(ctx context.Context, runImageGen bool, sharedAssetOut string) *CodexResult {
	res := &CodexResult{CLIVersion: "codex-cli 0.171.0"}

	wsDir, cleanup, err := CreateTempGitWorkspace("cc-agent-codex-spike-")
	if err != nil {
		res.Errors = append(res.Errors, "temp ws: "+err.Error())
		return res
	}
	defer cleanup()

	pCtx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()

	proc, err := rpc.Start(pCtx, wsDir, "/usr/local/bin/codex", "app-server")
	if err != nil {
		res.Errors = append(res.Errors, "start codex app-server: "+err.Error())
		return res
	}

	var mu sync.Mutex
	eventSet := make(map[string]bool)
	turnDoneCh := make(chan string, 4)
	var deltaBuf strings.Builder
	var lastError string

	proc.SetServerRequestHandler(func(msg rpc.RawMessage) (any, error) {
		mu.Lock()
		res.ApprovalIntercepted = true
		res.ApprovalMethod = msg.Method
		res.ApprovalParamsSnippet = redact.String(compactSnippet(msg.Params, 360))
		mu.Unlock()

		// Respond using schema-verified approval decision shape.
		switch msg.Method {
		case "item/commandExecution/requestApproval", "item/fileChange/requestApproval":
			return map[string]any{"decision": "accept"}, nil
		case "execCommandApproval", "applyPatchApproval":
			return map[string]any{"decision": "approved"}, nil
		default:
			return map[string]any{"decision": "decline"}, nil
		}
	})

	proc.SetLineHandler(func(msg rpc.RawMessage) {
		if msg.Method == "" {
			return
		}
		mu.Lock()
		eventSet[msg.Method] = true
		if msg.Method == "error" {
			lastError = redact.String(compactSnippet(msg.Params, 300))
		}
		if msg.Method == "item/agentMessage/delta" {
			var d struct {
				Delta string `json:"delta"`
			}
			if json.Unmarshal(msg.Params, &d) == nil {
				deltaBuf.WriteString(d.Delta)
			}
		}
		mu.Unlock()
		if msg.Method == "turn/completed" {
			select {
			case turnDoneCh <- string(msg.Params):
			default:
			}
		}
	})

	// 1. initialize + initialized
	initResp, err := proc.Call(pCtx, "initialize", map[string]any{
		"clientInfo": map[string]any{"name": "cc-agent-spike", "version": "0.1.0"},
	})
	if err != nil {
		res.Errors = append(res.Errors, "initialize: "+redact.String(err.Error()))
		_ = proc.Close()
		return res
	}
	res.HandshakeOK = true
	res.InitSnippet = redact.String(compactSnippet(initResp.Result, 280))
	_ = proc.Notify("initialized", map[string]any{})

	// 2. model/list (Spike 14)
	if mlResp, err := proc.Call(pCtx, "model/list", map[string]any{"limit": 100}); err == nil {
		var parsed struct {
			Data []struct {
				ID                       string `json:"id"`
				Model                    string `json:"model"`
				SupportedReasoningEffort []struct {
					ReasoningEffort string `json:"reasoningEffort"`
					Effort          string `json:"effort"`
				} `json:"supportedReasoningEfforts"`
			} `json:"data"`
			Models []struct {
				ID    string `json:"id"`
				Slug  string `json:"slug"`
				Model string `json:"model"`
			} `json:"models"`
		}
		if json.Unmarshal(mlResp.Result, &parsed) == nil {
			res.ModelCount = len(parsed.Data)
			for i, m := range parsed.Data {
				id := m.ID
				if id == "" {
					id = m.Model
				}
				if i < 12 {
					res.SampleModels = append(res.SampleModels, id)
				}
				if id == "gpt-6.2-sol" {
					res.GPT62SolFound = true
					for _, e := range m.SupportedReasoningEffort {
						if e.ReasoningEffort != "" {
							res.GPT62SolEfforts = append(res.GPT62SolEfforts, e.ReasoningEffort)
						} else if e.Effort != "" {
							res.GPT62SolEfforts = append(res.GPT62SolEfforts, e.Effort)
						}
					}
				}
			}
		}
	} else {
		res.Errors = append(res.Errors, "model/list: "+redact.String(err.Error()))
	}

	// 3. account/rateLimits/read & account/usage/read (Spike 9)
	if rlResp, err := proc.Call(pCtx, "account/rateLimits/read", map[string]any{}); err == nil {
		res.RateLimitsOK = true
		res.RateLimitsSnippet = redact.String(compactSnippet(rlResp.Result, 420))
	} else {
		res.Errors = append(res.Errors, "account/rateLimits/read: "+redact.String(err.Error()))
	}
	if uResp, err := proc.Call(pCtx, "account/usage/read", map[string]any{}); err == nil {
		res.UsageReadOK = true
		res.UsageReadSnippet = redact.String(compactSnippet(uResp.Result, 320))
	} else {
		res.Errors = append(res.Errors, "account/usage/read: "+redact.String(err.Error()))
	}

	// 4. thread/start + turn/start triggering command approval (Spike 4)
	tsResp, err := proc.Call(pCtx, "thread/start", map[string]any{
		"cwd":            wsDir,
		"approvalPolicy": "untrusted",
		"sandbox":        "workspace-write",
		"model":          "gpt-6.2-sol",
	})
	if err != nil {
		res.Errors = append(res.Errors, "thread/start: "+redact.String(err.Error()))
		_ = proc.Close()
		return res
	}
	var tsOut struct {
		Thread struct {
			ID string `json:"id"`
		} `json:"thread"`
		ThreadID string `json:"threadId"`
	}
	_ = json.Unmarshal(tsResp.Result, &tsOut)
	tid := tsOut.Thread.ID
	if tid == "" {
		tid = tsOut.ThreadID
	}
	res.ThreadID = tid

	// Trigger a harmless shell command that requires approval under approvalPolicy="untrusted"
	turnResp, err := proc.Call(pCtx, "turn/start", map[string]any{
		"threadId": tid,
		"input": []map[string]any{
			{"type": "text", "text": "Run the shell command `touch spike_codex_marker.txt && echo codex-spike-ok` in the workspace, then reply with only OK."},
		},
	})
	if err != nil {
		res.Errors = append(res.Errors, "turn/start: "+redact.String(err.Error()))
	} else {
		var tOut struct {
			Turn struct {
				ID string `json:"id"`
			} `json:"turn"`
		}
		_ = json.Unmarshal(turnResp.Result, &tOut)
		select {
		case <-turnDoneCh:
			res.TurnCompleted = true
		case <-time.After(40 * time.Second):
			res.Errors = append(res.Errors, "turn/start timed out waiting for turn/completed")
			if tOut.Turn.ID != "" {
				if _, ierr := proc.Call(pCtx, "turn/interrupt", map[string]any{"threadId": tid, "turnId": tOut.Turn.ID}); ierr == nil {
					res.InterruptTested = true
					res.InterruptResult = "interrupted-after-timeout"
				}
			}
		}
	}

	// 5. Explicit turn/interrupt test on a quick long-running prompt
	if tid != "" {
		if t2, err := proc.Call(pCtx, "turn/start", map[string]any{
			"threadId": tid,
			"input": []map[string]any{
				{"type": "text", "text": "Count slowly from 1 to 200 one number per line."},
			},
		}); err == nil {
			var t2Out struct {
				Turn struct {
					ID string `json:"id"`
				} `json:"turn"`
			}
			_ = json.Unmarshal(t2.Result, &t2Out)
			time.Sleep(1500 * time.Millisecond)
			if t2Out.Turn.ID != "" {
				iCtx, iCancel := context.WithTimeout(pCtx, 8*time.Second)
				_, ierr := proc.Call(iCtx, "turn/interrupt", map[string]any{
					"threadId": tid,
					"turnId":   t2Out.Turn.ID,
				})
				iCancel()
				res.InterruptTested = true
				if ierr != nil {
					res.InterruptResult = "err: " + redact.String(ierr.Error())
				} else {
					res.InterruptResult = "ok"
					select {
					case <-turnDoneCh:
					case <-time.After(5 * time.Second):
					}
				}
			}
		}
	}

	mu.Lock()
	for k := range eventSet {
		res.TurnEventTypes = append(res.TurnEventTypes, k)
	}
	sort.Strings(res.TurnEventTypes)
	if lastError != "" {
		res.Errors = append(res.Errors, "turn error notif: "+lastError)
	}
	mu.Unlock()

	// Tear down first app-server process completely before testing stateless thread/resume (Spike 13)
	_ = proc.Close()

	// 6. Stateless thread/resume wakeup in a brand-new codex app-server process
	if tid != "" {
		rStart := time.Now()
		rCtx, rCancel := context.WithTimeout(ctx, 45*time.Second)
		defer rCancel()

		proc2, err := rpc.Start(rCtx, wsDir, "/usr/local/bin/codex", "app-server")
		if err != nil {
			res.Errors = append(res.Errors, "resume start: "+err.Error())
		} else {
			done2 := make(chan struct{}, 2)
			var reply2 strings.Builder
			var mu2 sync.Mutex
			proc2.SetLineHandler(func(msg rpc.RawMessage) {
				if msg.Method == "error" {
			lastError = redact.String(compactSnippet(msg.Params, 300))
		}
		if msg.Method == "item/agentMessage/delta" {
					var d struct {
						Delta string `json:"delta"`
					}
					if json.Unmarshal(msg.Params, &d) == nil {
						mu2.Lock()
						reply2.WriteString(d.Delta)
						mu2.Unlock()
					}
				}
				if msg.Method == "turn/completed" {
					select {
					case done2 <- struct{}{}:
					default:
					}
				}
			})

			if _, err := proc2.Call(rCtx, "initialize", map[string]any{
				"clientInfo": map[string]any{"name": "cc-agent-spike-resume", "version": "0.1.0"},
			}); err == nil {
				_ = proc2.Notify("initialized", map[string]any{})
				if _, err := proc2.Call(rCtx, "thread/resume", map[string]any{
					"threadId": tid,
				}); err != nil {
					res.Errors = append(res.Errors, "thread/resume: "+redact.String(err.Error()))
				} else {
					if _, err := proc2.Call(rCtx, "turn/start", map[string]any{
						"threadId": tid,
						"input": []map[string]any{
							{"type": "text", "text": "What marker filename did I ask you to touch in our first turn? Reply with only the filename."},
						},
					}); err == nil {
						select {
						case <-done2:
							res.ResumeOK = true
							res.ResumeLatencyMS = nowMS(rStart)
							mu2.Lock()
							res.ResumeReplySnippet = redact.String(strings.TrimSpace(reply2.String()))
							mu2.Unlock()
						case <-time.After(30 * time.Second):
							res.Errors = append(res.Errors, "resume turn timed out")
						}
					}
				}
			}
			_ = proc2.Close()
		}
	}

	// 7. Spike 12: Codex built-in image generation probe
	if runImageGen {
		runCodexImageGenProbe(ctx, res, wsDir, sharedAssetOut)
	}

	return res
}

func runCodexImageGenProbe(ctx context.Context, res *CodexResult, wsDir, sharedAssetOut string) {
	res.ImageGenAttempted = true
	home, _ := os.UserHomeDir()
	genDir := filepath.Join(home, ".codex", "generated_images")
	before := listFileSet(genDir)

	targetAsset := filepath.Join(wsDir, ".agents", "task", "assets", "spike-icon.png")
	iCtx, cancel := context.WithTimeout(ctx, 110*time.Second)
	defer cancel()

	proc, err := rpc.Start(iCtx, wsDir, "/usr/local/bin/codex", "app-server")
	if err != nil {
		res.ImageGenNotes = "start failed: " + err.Error()
		ensureFallbackAsset(res, sharedAssetOut)
		return
	}
	defer func() { _ = proc.Close() }()

	var mu sync.Mutex
	evTypes := make(map[string]bool)
	var itemSamples []string
	doneCh := make(chan struct{}, 2)

	proc.SetServerRequestHandler(func(msg rpc.RawMessage) (any, error) {
		return map[string]any{"decision": "accept"}, nil
	})
	proc.SetLineHandler(func(msg rpc.RawMessage) {
		if msg.Method == "" {
			return
		}
		mu.Lock()
		evTypes[msg.Method] = true
		if (msg.Method == "item/started" || msg.Method == "item/completed") && len(itemSamples) < 8 {
			var it struct {
				Item struct {
					Type string `json:"type"`
				} `json:"item"`
			}
			if json.Unmarshal(msg.Params, &it) == nil && it.Item.Type != "" {
				itemSamples = append(itemSamples, msg.Method+":"+it.Item.Type)
			}
		}
		mu.Unlock()
		if msg.Method == "turn/completed" {
			select {
			case doneCh <- struct{}{}:
			default:
			}
		}
	})

	if _, err := proc.Call(iCtx, "initialize", map[string]any{
		"clientInfo": map[string]any{"name": "cc-agent-spike-img", "version": "0.1.0"},
	}); err != nil {
		res.ImageGenNotes = "initialize failed: " + redact.String(err.Error())
		ensureFallbackAsset(res, sharedAssetOut)
		return
	}
	_ = proc.Notify("initialized", map[string]any{})

	tsResp, err := proc.Call(iCtx, "thread/start", map[string]any{
		"cwd":            wsDir,
		"approvalPolicy": "never",
		"sandbox":        "workspace-write",
		"model":          "gpt-6.2-sol",
	})
	if err != nil {
		res.ImageGenNotes = "thread/start failed: " + redact.String(err.Error())
		ensureFallbackAsset(res, sharedAssetOut)
		return
	}
	var tsOut struct {
		Thread struct {
			ID string `json:"id"`
		} `json:"thread"`
		ThreadID string `json:"threadId"`
	}
	_ = json.Unmarshal(tsResp.Result, &tsOut)
	tid := tsOut.Thread.ID
	if tid == "" {
		tid = tsOut.ThreadID
	}

	prompt := fmt.Sprintf("Use your built-in image generation capability (do not write a python script) to generate a simple flat blue square icon with a white circle in the center. If it is saved in ~/.codex/generated_images or another path, also copy or save it to %s, and reply with the exact output file path.", targetAsset)
	if _, err := proc.Call(iCtx, "turn/start", map[string]any{
		"threadId": tid,
		"input":    []map[string]any{{"type": "text", "text": prompt}},
	}); err != nil {
		res.ImageGenNotes = "turn/start failed: " + redact.String(err.Error())
		ensureFallbackAsset(res, sharedAssetOut)
		return
	}

	select {
	case <-doneCh:
	case <-time.After(95 * time.Second):
		res.ImageGenNotes = "timed out waiting for image generation turn"
	}

	mu.Lock()
	for k := range evTypes {
		res.ImageGenEvents = append(res.ImageGenEvents, k)
	}
	sort.Strings(res.ImageGenEvents)
	if len(itemSamples) > 0 {
		res.ImageGenEvents = append(res.ImageGenEvents, "items=["+strings.Join(itemSamples, ",")+"]")
	}
	mu.Unlock()

	after := listFileSet(genDir)
	for f := range after {
		if !before[f] {
			res.ImageGenCodexDirDelta = append(res.ImageGenCodexDirDelta, f)
		}
	}
	sort.Strings(res.ImageGenCodexDirDelta)

	if st, err := os.Stat(targetAsset); err == nil && st.Size() > 0 {
		res.ImageGenSucceeded = true
		res.ImageGenAssetPath = targetAsset
		if sharedAssetOut != "" {
			if raw, rerr := os.ReadFile(targetAsset); rerr == nil {
				_ = os.MkdirAll(filepath.Dir(sharedAssetOut), 0o755)
				_ = os.WriteFile(sharedAssetOut, raw, 0o644)
				res.GeneratedImageForNext = sharedAssetOut
			}
		}
		return
	}
	if len(res.ImageGenCodexDirDelta) > 0 {
		res.ImageGenSucceeded = true
		newest := filepath.Join(genDir, res.ImageGenCodexDirDelta[len(res.ImageGenCodexDirDelta)-1])
		res.ImageGenAssetPath = "~/.codex/generated_images/" + res.ImageGenCodexDirDelta[len(res.ImageGenCodexDirDelta)-1]
		if sharedAssetOut != "" {
			if raw, rerr := os.ReadFile(newest); rerr == nil {
				_ = os.MkdirAll(filepath.Dir(sharedAssetOut), 0o755)
				_ = os.WriteFile(sharedAssetOut, raw, 0o644)
				res.GeneratedImageForNext = sharedAssetOut
			}
		}
		return
	}

	ensureFallbackAsset(res, sharedAssetOut)
}

func ensureFallbackAsset(res *CodexResult, sharedAssetOut string) {
	if sharedAssetOut == "" {
		return
	}
	if err := WriteFallbackBlueCirclePNG(sharedAssetOut); err == nil {
		res.GeneratedImageForNext = sharedAssetOut
		if res.ImageGenNotes == "" {
			res.ImageGenNotes = "no new image file emitted by Codex turn; synthesized deterministic 64x64 blue-circle PNG fallback for Spike 11 multimodal probe"
		}
	}
}

func listFileSet(dir string) map[string]bool {
	out := make(map[string]bool)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return out
	}
	for _, e := range entries {
		if !e.IsDir() {
			out[e.Name()] = true
		}
	}
	return out
}
