package probes

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"cc-agent/spikes/internal/redact"
	"cc-agent/spikes/internal/rpc"
)

// ClaudeResult captures Spike 3, 9, 13, 14 findings for claude stream-json.
type ClaudeResult struct {
	CLIVersion           string   `json:"cli_version"`
	InitReceived         bool     `json:"init_received"`
	InitModel            string   `json:"init_model,omitempty"`
	InitPermissionMode   string   `json:"init_permission_mode,omitempty"`
	SessionID            string   `json:"session_id,omitempty"`
	ControlReqCaptured   bool     `json:"control_request_captured"`
	ControlReqSubtype    string   `json:"control_request_subtype,omitempty"`
	ControlReqToolName   string   `json:"control_request_tool_name,omitempty"`
	ControlReqSnippet    string   `json:"control_request_snippet,omitempty"`
	ControlRespAccepted  bool     `json:"control_response_accepted"`
	ResultReceived       bool     `json:"result_received"`
	ResultUsageSnippet   string   `json:"result_usage_snippet,omitempty"`
	EventTypes           []string `json:"event_types,omitempty"`
	ResumeOK             bool     `json:"resume_ok"`
	ResumeLatencyMS      int64    `json:"resume_latency_ms,omitempty"`
	ResumeReplySnippet   string   `json:"resume_reply_snippet,omitempty"`
	LocalStatsFileKeys   []string `json:"local_stats_file_keys,omitempty"`
	RateLimitEventSeen   bool     `json:"rate_limit_event_seen"`
	Errors               []string `json:"errors,omitempty"`
}

// RunClaudeProbe tests bidirectional stream-json + --permission-prompt-tool stdio
// control_request/control_response and stateless --resume wakeup.
func RunClaudeProbe(ctx context.Context) *ClaudeResult {
	res := &ClaudeResult{CLIVersion: "2.1.220 (Claude Code)"}

	// Inspect local ~/.claude stats file keys only (zero private content).
	if home, err := os.UserHomeDir(); err == nil {
		for _, fn := range []string{".session-stats.json", "stats-cache.json"} {
			if raw, rerr := os.ReadFile(filepath.Join(home, ".claude", fn)); rerr == nil {
				keys := extractJSONKeys(raw)
				sort.Strings(keys)
				res.LocalStatsFileKeys = append(res.LocalStatsFileKeys, fn+":["+strings.Join(keys, ",")+"]")
			}
		}
	}

	wsDir, cleanup, err := CreateTempGitWorkspace("cc-agent-claude-spike-")
	if err != nil {
		res.Errors = append(res.Errors, "temp ws: "+err.Error())
		return res
	}
	defer cleanup()

	pCtx, cancel := context.WithTimeout(ctx, 75*time.Second)
	defer cancel()

	args := []string{
		"-p",
		"--verbose",
		"--input-format", "stream-json",
		"--output-format", "stream-json",
		"--include-partial-messages",
		"--permission-prompt-tool", "stdio",
		"--permission-mode", "manual",
		"--model", "sonnet",
	}
	proc, err := rpc.Start(pCtx, wsDir, "/Users/gordon/.nvm/versions/node/v22.12.0/bin/claude", args...)
	if err != nil {
		res.Errors = append(res.Errors, "start claude: "+err.Error())
		return res
	}

	var mu sync.Mutex
	evSet := make(map[string]bool)
	resultCh := make(chan json.RawMessage, 2)
	var toolExecuted bool

	proc.SetLineHandler(func(msg rpc.RawMessage) {
		var env struct {
			Type           string          `json:"type"`
			Subtype        string          `json:"subtype"`
			SessionID      string          `json:"session_id"`
			Model          string          `json:"model"`
			PermissionMode string          `json:"permissionMode"`
			RequestID      string          `json:"request_id"`
			Request        json.RawMessage `json:"request"`
			Usage          json.RawMessage `json:"usage"`
			Result         string          `json:"result"`
		}
		if json.Unmarshal(msg.Raw, &env) != nil {
			return
		}
		key := env.Type
		if env.Subtype != "" {
			key += ":" + env.Subtype
		}
		mu.Lock()
		evSet[key] = true
		if strings.Contains(strings.ToLower(string(msg.Raw)), "rate_limit") {
			res.RateLimitEventSeen = true
		}
		mu.Unlock()

		switch env.Type {
		case "system":
			if env.Subtype == "init" {
				mu.Lock()
				res.InitReceived = true
				res.InitModel = env.Model
				res.InitPermissionMode = env.PermissionMode
				if env.SessionID != "" {
					res.SessionID = env.SessionID
				}
				mu.Unlock()
			}
		case "control_request":
			var req struct {
				Subtype  string          `json:"subtype"`
				ToolName string          `json:"tool_name"`
				Input    json.RawMessage `json:"input"`
			}
			_ = json.Unmarshal(env.Request, &req)
			mu.Lock()
			res.ControlReqCaptured = true
			res.ControlReqSubtype = req.Subtype
			res.ControlReqToolName = req.ToolName
			res.ControlReqSnippet = redact.String(compactSnippet(env.Request, 320))
			mu.Unlock()

			// Send control_response preserving original updatedInput!
			var inputObj any = map[string]any{}
			if len(req.Input) > 0 {
				_ = json.Unmarshal(req.Input, &inputObj)
			}
			resp := map[string]any{
				"type": "control_response",
				"response": map[string]any{
					"subtype":    "success",
					"request_id": env.RequestID,
					"response": map[string]any{
						"behavior":     "allow",
						"updatedInput": inputObj,
					},
				},
			}
			if err := proc.SendRaw(resp); err == nil {
				mu.Lock()
				toolExecuted = true
				mu.Unlock()
			}
		case "result":
			mu.Lock()
			res.ResultReceived = true
			if env.SessionID != "" {
				res.SessionID = env.SessionID
			}
			if len(env.Usage) > 0 {
				res.ResultUsageSnippet = redact.String(compactSnippet(env.Usage, 320))
			}
			if toolExecuted && strings.Contains(env.Result, "cc-agent-claude-spike") || (toolExecuted && env.Subtype == "success") {
				res.ControlRespAccepted = true
			}
			mu.Unlock()
			select {
			case resultCh <- msg.Raw:
			default:
			}
		}
	})

	// Send first user turn asking Claude to run a harmless Bash echo (triggers can_use_tool under manual mode)
	userMsg := map[string]any{
		"type": "user",
		"message": map[string]any{
			"role": "user",
			"content": []map[string]any{
				{"type": "text", "text": "Use the Bash tool to run `echo cc-agent-claude-spike` and reply with only the command output."},
			},
		},
	}
	if err := proc.SendRaw(userMsg); err != nil {
		res.Errors = append(res.Errors, "send user msg: "+err.Error())
		_ = proc.Close()
		return res
	}

	select {
	case <-resultCh:
	case <-time.After(55 * time.Second):
		res.Errors = append(res.Errors, "timed out waiting for claude result; stderr="+redact.String(proc.StderrTail(3)))
	}

	mu.Lock()
	for k := range evSet {
		res.EventTypes = append(res.EventTypes, k)
	}
	sort.Strings(res.EventTypes)
	sid := res.SessionID
	mu.Unlock()

	_ = proc.Close()

	// Stateless --resume wakeup in a brand-new process (Spike 13)
	if sid != "" {
		rStart := time.Now()
		rCtx, rCancel := context.WithTimeout(ctx, 45*time.Second)
		defer rCancel()

		rArgs := []string{
			"-p",
			"--verbose",
			"--input-format", "stream-json",
			"--output-format", "stream-json",
			"--resume", sid,
			"--model", "sonnet",
		}
		proc2, err := rpc.Start(rCtx, wsDir, "/Users/gordon/.nvm/versions/node/v22.12.0/bin/claude", rArgs...)
		if err != nil {
			res.Errors = append(res.Errors, "resume start: "+err.Error())
			return res
		}
		rDone := make(chan string, 2)
		proc2.SetLineHandler(func(msg rpc.RawMessage) {
			var env struct {
				Type   string `json:"type"`
				Result string `json:"result"`
			}
			if json.Unmarshal(msg.Raw, &env) == nil && env.Type == "result" {
				select {
				case rDone <- env.Result:
				default:
				}
			}
		})
		_ = proc2.SendRaw(map[string]any{
			"type": "user",
			"message": map[string]any{
				"role": "user",
				"content": []map[string]any{
					{"type": "text", "text": "What exact string did I ask you to echo in the previous turn? Reply with only that string."},
				},
			},
		})
		_ = proc2.CloseStdin()
		select {
		case reply := <-rDone:
			res.ResumeOK = true
			res.ResumeLatencyMS = nowMS(rStart)
			res.ResumeReplySnippet = redact.String(strings.TrimSpace(reply))
		case <-time.After(35 * time.Second):
			res.Errors = append(res.Errors, "resume timed out; stderr="+redact.String(proc2.StderrTail(3)))
		}
		_ = proc2.Close()
	}

	return res
}
