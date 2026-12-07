package claude

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	"cc-agent/host/internal/adapters"
	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/redact"
	"cc-agent/host/internal/rpc"
)

type Adapter struct{}

func New() *Adapter { return &Adapter{} }

func (a *Adapter) Kind() protocol.HarnessKind { return protocol.HarnessKindClaude }

func mapPermissionMode(level protocol.PermissionLevel) string {
	switch level {
	case protocol.PermissionLevelReadOnly:
		return "plan"
	case protocol.PermissionLevelApproveWrites:
		return "default"
	case protocol.PermissionLevelFullAuto:
		return "bypassPermissions"
	default:
		// Under auto_in_worktree we let Host policy decide via stdio control_request
		return "default"
	}
}

func (a *Adapter) ListModels(_ context.Context, _ string) ([]adapters.ModelInfo, error) {
	return []adapters.ModelInfo{
		{ID: "opus", DisplayName: "Claude Opus 5.5", Provider: "anthropic", Efforts: []string{"low", "medium", "high", "max"}, DefaultEffort: "high"},
		{ID: "sonnet", DisplayName: "Claude Sonnet", Provider: "anthropic", Efforts: []string{"low", "medium", "high"}, DefaultEffort: "high"},
	}, nil
}

func (a *Adapter) PollQuota(_ context.Context, _ string) ([]protocol.QuotaSnapshotItem, error) {
	// Claude Code relies on passive rate-limit event parsing (D38)
	return nil, nil
}

type claudeSession struct {
	ctx       context.Context
	proc      *rpc.Process
	params    adapters.StartParams
	cb        adapters.SessionCallbacks
	mu        sync.Mutex
	sessionID string
	model     string
	effort    string
	permLevel protocol.PermissionLevel
}

func (a *Adapter) StartSession(ctx context.Context, params adapters.StartParams, cb adapters.SessionCallbacks) (adapters.SessionHandle, error) {
	bin, err := rpc.ResolveBinary("CC_BIN_CLAUDE", "claude")
	if err != nil {
		return nil, fmt.Errorf("claude binary not found: %w", err)
	}

	model := params.Model
	if model == "" || strings.EqualFold(model, "opus-5.5") {
		model = "opus"
	}

	args := []string{
		"-p",
		"--verbose",
		"--input-format", "stream-json",
		"--output-format", "stream-json",
		"--include-partial-messages",
		"--permission-prompt-tool", "stdio",
		"--permission-mode", mapPermissionMode(params.PermissionLevel),
		"--model", model,
	}
	if params.ResumeThreadID != "" {
		args = append(args, "--resume", params.ResumeThreadID)
	}

	proc, err := rpc.Start(ctx, params.WorktreePath, bin, args...)
	if err != nil {
		return nil, err
	}

	s := &claudeSession{
		ctx:       ctx,
		proc:      proc,
		params:    params,
		cb:        cb,
		sessionID: params.ResumeThreadID,
		model:     model,
		effort:    params.Effort,
		permLevel: params.PermissionLevel,
	}

	proc.SetLineHandler(s.handleLine)

	if strings.TrimSpace(params.InitialPrompt) != "" {
		if err := s.Send(ctx, params.InitialPrompt, params.StagedFiles); err != nil {
			_ = proc.Close()
			return nil, err
		}
	}

	return s, nil
}

func (s *claudeSession) handleLine(msg rpc.RawMessage) {
	var env struct {
		Type      string          `json:"type"`
		Subtype   string          `json:"subtype"`
		SessionID string          `json:"session_id"`
		RequestID string          `json:"request_id"`
		Request   json.RawMessage `json:"request"`
		Message   json.RawMessage `json:"message"`
		Usage     json.RawMessage `json:"usage"`
		Result    string          `json:"result"`
		IsError   bool            `json:"is_error"`
	}
	if json.Unmarshal(msg.Raw, &env) != nil {
		return
	}

	if env.SessionID != "" {
		s.mu.Lock()
		changed := s.sessionID != env.SessionID
		s.sessionID = env.SessionID
		s.mu.Unlock()
		if changed && s.cb.Emit != nil {
			s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeStatus, map[string]any{
				"status":           "ready",
				"harness":          "claude",
				"externalThreadId": env.SessionID,
				"model":            s.model,
			})
		}
	}

	lowRaw := strings.ToLower(string(msg.Raw))
	if strings.Contains(lowRaw, "rate_limit") || strings.Contains(lowRaw, "overloaded") || strings.Contains(lowRaw, "quota exceeded") {
		if s.cb.OnQuotaUpdate != nil {
			s.cb.OnQuotaUpdate(protocol.QuotaSnapshotItem{
				Harness:     protocol.HarnessKindClaude,
				ModelKey:    s.model,
				UsedPercent: 100,
				Status:      protocol.QuotaStatusExhausted,
				Source:      "passive_event",
				Detail:      msg.Raw,
			})
		}
		if s.cb.Emit != nil {
			s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeRateLimit, json.RawMessage(msg.Raw))
		}
	}

	switch env.Type {
	case "control_request":
		go s.handleControlRequest(env.RequestID, env.Request)

	case "assistant":
		var parsed struct {
			Content []struct {
				Type     string          `json:"type"`
				Text     string          `json:"text"`
				Thinking string          `json:"thinking"`
				Name     string          `json:"name"`
				Input    json.RawMessage `json:"input"`
			} `json:"content"`
		}
		if json.Unmarshal(env.Message, &parsed) == nil && s.cb.Emit != nil {
			for _, block := range parsed.Content {
				switch block.Type {
				case "text":
					if block.Text != "" {
						s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeMessage, map[string]any{
							"role": "assistant",
							"text": redact.String(block.Text),
						})
					}
				case "thinking":
					if block.Thinking != "" {
						s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeReasoning, map[string]any{
							"text": redact.String(block.Thinking),
						})
					}
				case "tool_use":
					s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeToolCall, map[string]any{
						"tool":  block.Name,
						"input": json.RawMessage(block.Input),
					})
				}
			}
		}

	case "result":
		if s.cb.OnTurnFinished != nil {
			s.cb.OnTurnFinished()
		}
		if s.cb.Emit != nil {
			if len(env.Usage) > 0 {
				s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeUsage, json.RawMessage(env.Usage))
			}
			if env.IsError {
				s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeError, map[string]any{
					"message": redact.String(env.Result),
				})
			}
			s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeStatus, map[string]any{
				"status": "idle",
				"turn":   "completed",
			})
		}
	}
}

func (s *claudeSession) handleControlRequest(requestID string, rawReq json.RawMessage) {
	var req struct {
		Subtype  string          `json:"subtype"`
		ToolName string          `json:"tool_name"`
		Input    json.RawMessage `json:"input"`
	}
	_ = json.Unmarshal(rawReq, &req)

	// Preserve original input object verbatim for updatedInput (critical Spike 3 finding!)
	var inputObj any = map[string]any{}
	if len(req.Input) > 0 {
		_ = json.Unmarshal(req.Input, &inputObj)
	}

	cmdText := ""
	targetPath := ""
	if m, ok := inputObj.(map[string]any); ok {
		if v, ok := m["command"].(string); ok {
			cmdText = v
		}
		for _, k := range []string{"file_path", "path", "target_file"} {
			if v, ok := m[k].(string); ok && v != "" {
				targetPath = v
				break
			}
		}
	}

	sendAllow := func() {
		_ = s.proc.SendRaw(map[string]any{
			"type": "control_response",
			"response": map[string]any{
				"subtype":    "success",
				"request_id": requestID,
				"response": map[string]any{
					"behavior":     "allow",
					"updatedInput": inputObj,
				},
			},
		})
	}

	sendDeny := func(reason string) {
		if reason == "" {
			reason = "Denied by user policy"
		}
		_ = s.proc.SendRaw(map[string]any{
			"type": "control_response",
			"response": map[string]any{
				"subtype":    "success",
				"request_id": requestID,
				"response": map[string]any{
					"behavior": "deny",
					"message":  reason,
				},
			},
		})
	}

	s.mu.Lock()
	level := s.permLevel
	s.mu.Unlock()

	if s.cb.EvaluatePolicy != nil {
		pol := s.cb.EvaluatePolicy(level, s.params.WorktreePath, s.params.SafeCommands, req.ToolName, cmdText, targetPath)
		switch pol.Action {
		case "allow":
			sendAllow()
			return
		case "deny":
			if s.cb.Emit != nil {
				s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeError, map[string]any{
					"blocked":  true,
					"category": pol.Category,
					"message":  pol.Reason,
					"command":  redact.String(cmdText),
				})
			}
			sendDeny(pol.Reason)
			return
		}
	}

	if s.cb.RequestApproval == nil {
		sendDeny("No approval handler registered")
		return
	}

	res, err := s.cb.RequestApproval(s.ctx, adapters.ApprovalRequest{
		RPCRequestID: requestID,
		Category:     "tool_permission",
		Title:        fmt.Sprintf("Claude Code 请求调用 %s", req.ToolName),
		CommandText:  redact.String(cmdText),
		FilePath:     targetPath,
		RawInput:     inputObj,
	})
	if err != nil || res.Decision != protocol.ApprovalDecisionKindAllowOnce {
		sendDeny(res.Note)
		return
	}
	sendAllow()
}

func (s *claudeSession) Send(_ context.Context, prompt string, files []adapters.StagedFile) error {
	if s.cb.OnTurnStarted != nil {
		s.cb.OnTurnStarted()
	}
	for _, f := range files {
		prompt = fmt.Sprintf("%s\n\n[Attached file: %s]", prompt, f.Path)
	}
	return s.proc.SendRaw(map[string]any{
		"type": "user",
		"message": map[string]any{
			"role": "user",
			"content": []map[string]any{
				{"type": "text", "text": prompt},
			},
		},
	})
}

func (s *claudeSession) Interrupt(_ context.Context) error {
	// Send control interrupt request and gracefully fall back if unsupported
	_ = s.proc.SendRaw(map[string]any{
		"type":       "control_request",
		"request_id": fmt.Sprintf("int_%d", time.Now().UnixNano()),
		"request":    map[string]any{"subtype": "interrupt"},
	})
	return nil
}

func (s *claudeSession) SetModel(model, effort string) error {
	s.mu.Lock()
	if model != "" {
		s.model = model
	}
	if effort != "" {
		s.effort = effort
	}
	s.mu.Unlock()
	return nil
}

func (s *claudeSession) SetPermission(level protocol.PermissionLevel) error {
	s.mu.Lock()
	s.permLevel = level
	s.mu.Unlock()
	return nil
}

func (s *claudeSession) ExternalThreadID() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.sessionID
}

func (s *claudeSession) Close() error { return s.proc.Close() }
