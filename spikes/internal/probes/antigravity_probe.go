package probes

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"sort"
	"strings"
	"sync"
	"time"

	"cc-agent/spikes/internal/redact"
	"cc-agent/spikes/internal/rpc"
)

// AGYResult captures Spike 1, 9, 11, 13, 14 findings for Antigravity.
type AGYResult struct {
	CLIVersion                string   `json:"cli_version"`
	ACPInitOK                 bool     `json:"acp_init_ok"`
	ACPCapabilitiesSnippet    string   `json:"acp_capabilities_snippet,omitempty"`
	ACPSessionID              string   `json:"acp_session_id,omitempty"`
	ACPSessionNewSnippet      string   `json:"acp_session_new_snippet,omitempty"`
	ACPPermissionCaptured     bool     `json:"acp_permission_captured"`
	ACPPermissionSnippet      string   `json:"acp_permission_snippet,omitempty"`
	ACPPromptCompleted        bool     `json:"acp_prompt_completed"`
	ACPUpdateTypes            []string `json:"acp_update_types,omitempty"`
	ACPMultimodalOK           bool     `json:"acp_multimodal_ok"`
	ACPMultimodalReply        string   `json:"acp_multimodal_reply,omitempty"`
	ACPResumeOK               bool     `json:"acp_resume_ok"`
	ACPResumeLatencyMS        int64    `json:"acp_resume_latency_ms,omitempty"`
	ACPResumeReply            string   `json:"acp_resume_reply,omitempty"`
	StreamJSONCarbonOK        bool     `json:"stream_json_gemini_4_carbon_ok"`
	StreamJSONCarbonEvents    []string `json:"stream_json_carbon_events,omitempty"`
	StreamJSONCarbonConvID    string   `json:"stream_json_carbon_conv_id,omitempty"`
	StreamJSONCarbonUsage     string   `json:"stream_json_carbon_usage,omitempty"`
	StreamJSONAliasTested     bool     `json:"stream_json_gemini4_alias_tested"`
	StreamJSONAliasAccepted   bool     `json:"stream_json_gemini4_alias_accepted"`
	StreamJSONAliasNote       string   `json:"stream_json_gemini4_alias_note,omitempty"`
	StreamJSONResumeOK        bool     `json:"stream_json_resume_ok"`
	StreamJSONResumeLatencyMS int64    `json:"stream_json_resume_latency_ms,omitempty"`
	StreamJSONResumeReply     string   `json:"stream_json_resume_reply,omitempty"`
	ConversationServiceOK     bool     `json:"conversation_service_ok"`
	ConversationServiceCount  int      `json:"conversation_service_count"`
	ConversationServiceKeys   []string `json:"conversation_service_keys,omitempty"`
	ConversationServiceNote   string   `json:"conversation_service_note,omitempty"`
	PyPISDKAvailable          bool     `json:"pypi_sdk_available"`
	PyPISDKLatestVersion      string   `json:"pypi_sdk_latest_version,omitempty"`
	Errors                    []string `json:"errors,omitempty"`
}

// RunAntigravityProbe verifies agy acp --stdio, agy stream-json (gemini-4-carbon
// vs gemini4-carbon, resume), multimodal image reading (Spike 11), local
// ConversationService, and PyPI google-antigravity SDK metadata.
func RunAntigravityProbe(ctx context.Context, imagePath string) *AGYResult {
	res := &AGYResult{CLIVersion: "agy 1.5.8"}

	wsDir, cleanup, err := CreateTempGitWorkspace("cc-agent-agy-spike-")
	if err != nil {
		res.Errors = append(res.Errors, "temp ws: "+err.Error())
		return res
	}
	defer cleanup()

	runAGYACP(ctx, wsDir, imagePath, res)
	runAGYStreamJSON(ctx, wsDir, res)
	checkConversationService(ctx, res)
	checkPyPISDK(ctx, res)
	return res
}

func runAGYACP(ctx context.Context, wsDir, imagePath string, res *AGYResult) {
	pCtx, cancel := context.WithTimeout(ctx, 110*time.Second)
	defer cancel()

	proc, err := rpc.Start(pCtx, wsDir, "/Users/gordon/.local/bin/agy", "acp", "--stdio")
	if err != nil {
		res.Errors = append(res.Errors, "start agy acp: "+err.Error())
		return
	}

	var mu sync.Mutex
	updSet := make(map[string]bool)
	var textBuf strings.Builder

	proc.SetServerRequestHandler(func(msg rpc.RawMessage) (any, error) {
		if msg.Method == "session/request_permission" {
			mu.Lock()
			res.ACPPermissionCaptured = true
			res.ACPPermissionSnippet = redact.String(compactSnippet(msg.Params, 360))
			mu.Unlock()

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
					Content       struct {
						Text string `json:"text"`
					} `json:"content"`
				} `json:"update"`
			}
			if json.Unmarshal(msg.Params, &p) == nil {
				mu.Lock()
				if p.Update.SessionUpdate != "" {
					updSet[p.Update.SessionUpdate] = true
				}
				if p.Update.SessionUpdate == "agent_message_chunk" {
					textBuf.WriteString(p.Update.Content.Text)
				}
				mu.Unlock()
			}
		}
	})

	// agy acp cold-starts its embedded runtime (~6-12s), so give initialize 25s.
	iCtx, iCancel := context.WithTimeout(pCtx, 25*time.Second)
	initResp, err := proc.Call(iCtx, "initialize", map[string]any{
		"protocolVersion":    1,
		"clientCapabilities": map[string]any{},
		"clientInfo":         map[string]any{"name": "cc-agent-spike", "version": "0.1.0"},
	})
	iCancel()
	if err != nil {
		res.Errors = append(res.Errors, "agy acp initialize: "+redact.String(err.Error()))
		_ = proc.Close()
		return
	}
	res.ACPInitOK = true
	res.ACPCapabilitiesSnippet = redact.String(compactSnippet(initResp.Result, 360))

	snResp, err := proc.Call(pCtx, "session/new", map[string]any{
		"cwd":        wsDir,
		"mcpServers": []any{},
	})
	if err != nil {
		res.Errors = append(res.Errors, "agy acp session/new: "+redact.String(err.Error()))
		_ = proc.Close()
		return
	}
	res.ACPSessionNewSnippet = redact.String(compactSnippet(snResp.Result, 420))
	var snData struct {
		SessionID string `json:"sessionId"`
	}
	_ = json.Unmarshal(snResp.Result, &snData)
	res.ACPSessionID = snData.SessionID

	if snData.SessionID != "" {
		// Turn 1: Trigger shell command to verify session/request_permission callback
		t1Ctx, t1Cancel := context.WithTimeout(pCtx, 40*time.Second)
		_, perr := proc.Call(t1Ctx, "session/prompt", map[string]any{
			"sessionId": snData.SessionID,
			"prompt": []map[string]any{
				{"type": "text", "text": "Run the shell command `echo agy-acp-spike-ok` and reply with only the command output."},
			},
		})
		t1Cancel()
		if perr != nil {
			res.Errors = append(res.Errors, "agy acp prompt1: "+redact.String(perr.Error()))
		} else {
			res.ACPPromptCompleted = true
		}

		// Turn 2: Spike 11 multimodal image input via ACP image content block
		if imagePath != "" {
			if rawPNG, rerr := os.ReadFile(imagePath); rerr == nil {
				mu.Lock()
				textBuf.Reset()
				mu.Unlock()
				b64 := base64.StdEncoding.EncodeToString(rawPNG)
				t2Ctx, t2Cancel := context.WithTimeout(pCtx, 35*time.Second)
				_, merr := proc.Call(t2Ctx, "session/prompt", map[string]any{
					"sessionId": snData.SessionID,
					"prompt": []map[string]any{
						{"type": "image", "mimeType": "image/png", "data": b64},
						{"type": "text", "text": "In one short sentence, describe the main colors and shape in this image."},
					},
				})
				t2Cancel()
				if merr != nil {
					res.Errors = append(res.Errors, "agy acp multimodal: "+redact.String(merr.Error()))
				} else {
					res.ACPMultimodalOK = true
					mu.Lock()
					res.ACPMultimodalReply = redact.String(strings.TrimSpace(textBuf.String()))
					mu.Unlock()
				}
			}
		}
	}

	mu.Lock()
	for k := range updSet {
		res.ACPUpdateTypes = append(res.ACPUpdateTypes, k)
	}
	sort.Strings(res.ACPUpdateTypes)
	mu.Unlock()

	_ = proc.Close()

	// Stateless resume via a second agy acp process + session/load (Spike 13)
	if res.ACPSessionID != "" {
		rStart := time.Now()
		rCtx, rCancel := context.WithTimeout(ctx, 50*time.Second)
		defer rCancel()

		proc2, err := rpc.Start(rCtx, wsDir, "/Users/gordon/.local/bin/agy", "acp", "--stdio")
		if err == nil {
			var rBuf strings.Builder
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
						rBuf.WriteString(p.Update.Content.Text)
						rmu.Unlock()
					}
				}
			})
			if _, err := proc2.Call(rCtx, "initialize", map[string]any{
				"protocolVersion":    1,
				"clientCapabilities": map[string]any{},
			}); err == nil {
				_, lerr := proc2.Call(rCtx, "session/load", map[string]any{
					"sessionId":  res.ACPSessionID,
					"cwd":        wsDir,
					"mcpServers": []any{},
				})
				if lerr != nil {
					// Fallback: try session/resume if session/load differs
					_, lerr = proc2.Call(rCtx, "session/resume", map[string]any{
						"sessionId":  res.ACPSessionID,
						"cwd":        wsDir,
						"mcpServers": []any{},
					})
				}
				if lerr != nil {
					res.Errors = append(res.Errors, "agy acp resume/load: "+redact.String(lerr.Error()))
				} else {
					if _, perr := proc2.Call(rCtx, "session/prompt", map[string]any{
						"sessionId": res.ACPSessionID,
						"prompt": []map[string]any{
							{"type": "text", "text": "What exact string did I ask you to echo in our first turn? Reply with only that string."},
						},
					}); perr == nil {
						res.ACPResumeOK = true
						res.ACPResumeLatencyMS = nowMS(rStart)
						rmu.Lock()
						res.ACPResumeReply = redact.String(strings.TrimSpace(rBuf.String()))
						rmu.Unlock()
					} else {
						res.Errors = append(res.Errors, "agy acp resume prompt: "+redact.String(perr.Error()))
					}
				}
			}
			_ = proc2.Close()
		}
	}
}

func runAGYStreamJSON(ctx context.Context, wsDir string, res *AGYResult) {
	// Subtest A: agy -p --output-format stream-json --model gemini-4-carbon --effort high
	runOne := func(model, convID, prompt string) (ok bool, events []string, cid, usage, reply, errNote string) {
		cCtx, cancel := context.WithTimeout(ctx, 40*time.Second)
		defer cancel()
		args := []string{"-p", prompt, "--output-format", "stream-json", "--model", model, "--effort", "high"}
		if convID != "" {
			args = append(args, "--conversation", convID)
		}
		cmd := exec.CommandContext(cCtx, "/Users/gordon/.local/bin/agy", args...)
		cmd.Dir = wsDir
		cmd.Env = rpc.DefaultEnv()
		var stdout, stderr bytes.Buffer
		cmd.Stdout = &stdout
		cmd.Stderr = &stderr
		err := cmd.Run()

		evSet := make(map[string]bool)
		for _, line := range strings.Split(stdout.String(), "\n") {
			line = strings.TrimSpace(line)
			if line == "" || !strings.HasPrefix(line, "{") {
				continue
			}
			var m map[string]any
			if json.Unmarshal([]byte(line), &m) != nil {
				continue
			}
			evName, _ := m["event"].(string)
			if evName == "" {
				evName, _ = m["type"].(string)
			}
			if evName != "" {
				if su, ok := m["step_update"].(map[string]any); ok {
					if st, _ := su["step_type"].(string); st != "" {
						evSet[evName+":"+st] = true
					} else {
						evSet[evName] = true
					}
				} else {
					evSet[evName] = true
				}
			}
			if c, _ := m["conversation_id"].(string); c != "" && cid == "" {
				cid = c
			}
			if resObj, ok := m["result"].(map[string]any); ok {
				if u, exists := resObj["usage"]; exists && usage == "" {
					if ub, uerr := json.Marshal(u); uerr == nil {
						usage = redact.String(compactSnippet(ub, 240))
					}
				}
				if r, _ := resObj["response"].(string); r != "" {
					reply = r
				}
			}
		}
		for k := range evSet {
			events = append(events, k)
		}
		sort.Strings(events)
		if err != nil {
			errNote = redact.String(fmt.Sprintf("rc=%v stderr=%s", err, compactSnippet(stderr.Bytes(), 220)))
			return false, events, cid, usage, reply, errNote
		}
		return len(events) > 0, events, cid, usage, redact.String(strings.TrimSpace(reply)), ""
	}

	ok, evs, cid, usage, _, note := runOne("gemini-4-carbon", "", "Reply with only OK_CARBON_SPIKE.")
	res.StreamJSONCarbonOK = ok
	res.StreamJSONCarbonEvents = evs
	res.StreamJSONCarbonConvID = cid
	res.StreamJSONCarbonUsage = usage
	if note != "" {
		res.Errors = append(res.Errors, "agy stream-json gemini-4-carbon: "+note)
	}

	// Subtest B: test un-hyphenated alias "gemini4-carbon" (D33) to confirm normalization requirement
	res.StreamJSONAliasTested = true
	aOK, _, _, _, _, aNote := runOne("gemini4-carbon", "", "Reply with only OK.")
	res.StreamJSONAliasAccepted = aOK
	if aOK {
		res.StreamJSONAliasNote = "CLI accepted gemini4-carbon directly"
	} else {
		res.StreamJSONAliasNote = "CLI rejected gemini4-carbon (must normalize to gemini-4-carbon): " + aNote
	}

	// Subtest C: stateless --conversation resume (Spike 13)
	if cid != "" {
		rStart := time.Now()
		rOK, _, _, _, rReply, rNote := runOne("gemini-4-carbon", cid, "What exact token did I ask you to reply with in the previous turn? Reply with only that token.")
		res.StreamJSONResumeOK = rOK
		res.StreamJSONResumeLatencyMS = nowMS(rStart)
		res.StreamJSONResumeReply = rReply
		if rNote != "" {
			res.Errors = append(res.Errors, "agy stream-json resume: "+rNote)
		}
	}
}

func checkConversationService(ctx context.Context, res *AGYResult) {
	addr := os.Getenv("ANTIGRAVITY_LS_ADDRESS")
	csrf := os.Getenv("ANTIGRAVITY_CSRF_TOKEN")
	if addr == "" || csrf == "" {
		res.ConversationServiceNote = "ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN not set in process environment"
		return
	}
	reqCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost,
		"http://"+addr+"/product.v1.ConversationService/ListConversations",
		strings.NewReader(`{"pageSize":5,"includeArchived":false}`))
	if err != nil {
		res.ConversationServiceNote = err.Error()
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Connect-Protocol-Version", "1")
	req.Header.Set("x-antigravity-csrf-token", csrf)
	resp, err := (&http.Client{}).Do(req)
	if err != nil {
		res.ConversationServiceNote = redact.String("http call failed (may require non-sandbox): " + err.Error())
		return
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if resp.StatusCode != 200 {
		res.ConversationServiceNote = fmt.Sprintf("HTTP %d", resp.StatusCode)
		return
	}
	var parsed struct {
		Conversations []json.RawMessage `json:"conversations"`
	}
	if json.Unmarshal(body, &parsed) == nil {
		res.ConversationServiceOK = true
		res.ConversationServiceCount = len(parsed.Conversations)
		if len(parsed.Conversations) > 0 {
			keys := extractJSONKeys(parsed.Conversations[0])
			sort.Strings(keys)
			res.ConversationServiceKeys = keys
		}
	}
}

func checkPyPISDK(ctx context.Context, res *AGYResult) {
	cCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cCtx, "/Users/gordon/anaconda3/bin/python3", "-m", "pip", "index", "versions", "google-antigravity")
	out, err := cmd.CombinedOutput()
	s := strings.TrimSpace(string(out))
	if err == nil && strings.Contains(s, "google-antigravity") {
		res.PyPISDKAvailable = true
		lines := strings.Split(s, "\n")
		for _, l := range lines {
			if strings.HasPrefix(strings.TrimSpace(l), "google-antigravity") {
				res.PyPISDKLatestVersion = strings.TrimSpace(l)
				break
			}
		}
	}
}
