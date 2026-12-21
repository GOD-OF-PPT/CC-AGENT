package claude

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

	"cc-agent/host/internal/adapters"
	"cc-agent/host/internal/channels"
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

func isValidBuiltinClaudeModel(id string) bool {
	s := strings.TrimSpace(id)
	if s == "" || len(s) > 100 {
		return false
	}
	low := strings.ToLower(s)
	if strings.HasPrefix(low, "custom:") || strings.Contains(low, "://") || strings.Contains(low, " ") {
		return false
	}
	return true
}

func (a *Adapter) ListModels(_ context.Context, _ string) ([]adapters.ModelInfo, error) {
	if _, err := rpc.ResolveBinary("CC_BIN_CLAUDE", "claude"); err != nil {
		return nil, err
	}

	home, _ := os.UserHomeDir()
	configuredDefault := ""
	seen := make(map[string]bool)
	var discovered []string

	addID := func(raw string) {
		id := strings.TrimSpace(raw)
		if !isValidBuiltinClaudeModel(id) {
			return
		}
		// Strip provider prefix like "anthropic/claude-sonnet-4.6" if present
		if idx := strings.LastIndex(id, "/"); idx >= 0 && strings.HasPrefix(strings.ToLower(id), "anthropic/") {
			id = strings.TrimSpace(id[idx+1:])
		}
		key := strings.ToLower(id)
		if seen[key] {
			return
		}
		seen[key] = true
		discovered = append(discovered, id)
	}

	// Read local Claude settings.json (model fields only — never read keys/tokens)
	if home != "" {
		if raw, err := os.ReadFile(filepath.Join(home, ".claude", "settings.json")); err == nil {
			var cfg struct {
				Model string            `json:"model"`
				Env   map[string]string `json:"env"`
			}
			if json.Unmarshal(raw, &cfg) == nil {
				if isValidBuiltinClaudeModel(cfg.Model) {
					configuredDefault = strings.TrimSpace(cfg.Model)
					addID(configuredDefault)
				}
				for _, envKey := range []string{
					"ANTHROPIC_MODEL",
					"ANTHROPIC_DEFAULT_OPUS_MODEL",
					"ANTHROPIC_DEFAULT_SONNET_MODEL",
					"ANTHROPIC_DEFAULT_HAIKU_MODEL",
				} {
					if v := strings.TrimSpace(cfg.Env[envKey]); isValidBuiltinClaudeModel(v) {
						if envKey == "ANTHROPIC_MODEL" && configuredDefault == "" {
							configuredDefault = v
						}
						addID(v)
					}
				}
			}
		}

		if raw, err := os.ReadFile(filepath.Join(home, ".claude", "stats-cache.json")); err == nil {
			var stats struct {
				ModelUsage map[string]any `json:"modelUsage"`
			}
			if json.Unmarshal(raw, &stats) == nil {
				keys := make([]string, 0, len(stats.ModelUsage))
				for k := range stats.ModelUsage {
					keys = append(keys, k)
				}
				sort.Strings(keys)
				for _, k := range keys {
					addID(k)
				}
			}
		}
	}

	// Always include canonical Claude Code CLI subscription aliases
	aliases := []adapters.ModelInfo{
		{ID: "opus", DisplayName: "Claude Opus (Default Alias)", Provider: "anthropic", Efforts: []string{"low", "medium", "high", "max"}, DefaultEffort: "high", SupportsImageInput: true},
		{ID: "sonnet", DisplayName: "Claude Sonnet (Alias)", Provider: "anthropic", Efforts: []string{"low", "medium", "high", "max"}, DefaultEffort: "high", SupportsImageInput: true},
		{ID: "haiku", DisplayName: "Claude Haiku (Alias)", Provider: "anthropic", Efforts: []string{"low", "medium", "high"}, DefaultEffort: "medium", SupportsImageInput: true},
	}

	out := make([]adapters.ModelInfo, 0, len(aliases)+len(discovered))
	outSeen := make(map[string]bool)
	for _, m := range aliases {
		key := strings.ToLower(m.ID)
		outSeen[key] = true
		if configuredDefault != "" && strings.EqualFold(m.ID, configuredDefault) {
			m.IsDefault = true
		}
		out = append(out, m)
	}
	for _, id := range discovered {
		key := strings.ToLower(id)
		if outSeen[key] {
			continue
		}
		outSeen[key] = true
		efforts := []string{"low", "medium", "high", "max"}
		if strings.Contains(key, "haiku") {
			efforts = []string{"low", "medium", "high"}
		}
		out = append(out, adapters.ModelInfo{
			ID:                 id,
			DisplayName:        id,
			Provider:           "anthropic",
			Efforts:            efforts,
			DefaultEffort:      "high",
			SupportsImageInput: true,
			IsDefault:          configuredDefault != "" && strings.EqualFold(id, configuredDefault),
		})
	}
	hasDefault := false
	for _, m := range out {
		if m.IsDefault {
			hasDefault = true
			break
		}
	}
	if !hasDefault && len(out) > 0 {
		out[0].IsDefault = true
	}
	return out, nil
}

func (a *Adapter) PollQuota(_ context.Context, _ string) ([]protocol.QuotaSnapshotItem, error) {
	// Claude Code relies primarily on passive rate-limit events + optional local stats-cache.json inspection (zero secrets)
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return nil, nil
	}
	statsPath := filepath.Join(home, ".claude", "stats-cache.json")
	info, err := os.Stat(statsPath)
	if err != nil || info.IsDir() {
		return nil, nil
	}
	raw, err := os.ReadFile(statsPath)
	if err != nil || len(raw) == 0 {
		return nil, nil
	}
	var parsed struct {
		LastComputedDate string `json:"lastComputedDate"`
	}
	_ = json.Unmarshal(raw, &parsed)
	now := time.Now().UTC()
	next5h := now.Truncate(5 * time.Hour).Add(5 * time.Hour)
	detailRaw, _ := json.Marshal(map[string]any{
		"window5hResetAt":  next5h.Format(time.RFC3339),
		"lastComputedDate": parsed.LastComputedDate,
		"note":             "passive local stats-cache",
	})
	return []protocol.QuotaSnapshotItem{
		{
			Harness:     protocol.HarnessKindClaude,
			ModelKey:    "opus",
			UsedPercent: 0,
			Status:      protocol.QuotaStatusNormal,
			ResetAt:     next5h.Format(time.RFC3339),
			Source:      "passive_stats",
			Detail:      detailRaw,
		},
	}, nil
}

type claudeSession struct {
	ctx              context.Context
	bin              string
	proc             *rpc.Process
	launch           *channels.PreparedLaunch
	mcpCleanup       func()
	params           adapters.StartParams
	cb               adapters.SessionCallbacks
	mu               sync.Mutex
	sessionID        string
	model            string
	effort           string
	permLevel        protocol.PermissionLevel
	reloadOnNextTurn bool
	streamedText     bool
	streamedThinking bool
}

func prepareClaudeMCPConfig(mcp *adapters.SessionMCPConfig, extras []adapters.SessionMCPConfig) (string, func(), error) {
	servers := make(map[string]any, 1+len(extras))
	addEntry := func(cfg adapters.SessionMCPConfig, defaultName string) {
		name := strings.TrimSpace(cfg.ServerName)
		if name == "" {
			name = defaultName
		}
		if name == "" {
			return
		}
		transport := strings.ToLower(strings.TrimSpace(cfg.Transport))
		if transport == "http" || transport == "sse" || (strings.TrimSpace(cfg.Command) == "" && strings.TrimSpace(cfg.URL) != "") {
			if transport != "sse" {
				transport = "http"
			}
			entry := map[string]any{
				"type": transport,
				"url":  strings.TrimSpace(cfg.URL),
			}
			if len(cfg.Headers) > 0 {
				entry["headers"] = cfg.Headers
			}
			servers[name] = entry
			return
		}
		if strings.TrimSpace(cfg.Command) == "" {
			return
		}
		args := cfg.Args
		if args == nil {
			args = []string{}
		}
		entry := map[string]any{
			"command": cfg.Command,
			"args":    args,
		}
		if len(cfg.Env) > 0 {
			entry["env"] = cfg.Env
		}
		servers[name] = entry
	}
	if mcp != nil {
		addEntry(*mcp, "cc_agent")
	}
	for _, ex := range extras {
		key := strings.TrimSpace(ex.ServerName)
		if key == "" {
			continue
		}
		if _, exists := servers[key]; exists {
			continue
		}
		addEntry(ex, "")
	}
	if len(servers) == 0 {
		return "", nil, nil
	}
	payload := map[string]any{
		"mcpServers": servers,
	}
	raw, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return "", nil, err
	}
	tmpFile, err := os.CreateTemp("", "cc-claude-mcp-*.json")
	if err != nil {
		return "", nil, fmt.Errorf("create claude mcp config: %w", err)
	}
	tmpPath := filepath.Clean(tmpFile.Name())
	_ = tmpFile.Chmod(0o600)
	if _, err := tmpFile.Write(raw); err != nil {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
		return "", nil, err
	}
	_ = tmpFile.Close()
	return tmpPath, func() { _ = os.Remove(tmpPath) }, nil
}

func (a *Adapter) StartSession(ctx context.Context, params adapters.StartParams, cb adapters.SessionCallbacks) (adapters.SessionHandle, error) {
	bin, err := rpc.ResolveBinary("CC_BIN_CLAUDE", "claude")
	if err != nil {
		return nil, fmt.Errorf("claude binary not found: %w", err)
	}

	model := strings.TrimSpace(params.Model)
	if params.Channel == nil && (model == "" || strings.EqualFold(model, "opus-5.5")) {
		model = "opus"
	}

	launch, err := channels.PrepareLaunch(protocol.HarnessKindClaude, model, params.Channel)
	if err != nil {
		return nil, err
	}
	if launch.EffectiveModel != "" {
		model = launch.EffectiveModel
	}

	mcpPath, mcpCleanup, mcpErr := prepareClaudeMCPConfig(params.MCP, params.ExtraMCPs)
	if mcpErr != nil {
		_ = launch.Close()
		return nil, mcpErr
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
	if mcpPath != "" {
		args = append(args, "--mcp-config", mcpPath)
	}
	args = append(args, launch.ExtraArgs...)
	if params.ResumeThreadID != "" {
		args = append(args, "--resume", params.ResumeThreadID)
	}

	proc, err := rpc.StartWithEnv(ctx, params.WorktreePath, launch.Env, bin, args...)
	if err != nil {
		if mcpCleanup != nil {
			mcpCleanup()
		}
		_ = launch.Close()
		return nil, err
	}

	s := &claudeSession{
		ctx:        ctx,
		bin:        bin,
		proc:       proc,
		launch:     launch,
		mcpCleanup: mcpCleanup,
		params:     params,
		cb:         cb,
		sessionID:  params.ResumeThreadID,
		model:      model,
		effort:     params.Effort,
		permLevel:  params.PermissionLevel,
	}

	proc.SetLineHandler(s.handleLine)

	if strings.TrimSpace(params.InitialPrompt) != "" {
		if err := s.Send(ctx, params.InitialPrompt, params.StagedFiles); err != nil {
			_ = proc.Close()
			if mcpCleanup != nil {
				mcpCleanup()
			}
			_ = launch.Close()
			return nil, err
		}
	}

	return s, nil
}

func (s *claudeSession) handleLine(msg rpc.RawMessage) {
	var env struct {
		Type            string          `json:"type"`
		Subtype         string          `json:"subtype"`
		SessionID       string          `json:"session_id"`
		ParentToolUseID *string         `json:"parent_tool_use_id"`
		RequestID       string          `json:"request_id"`
		Request         json.RawMessage `json:"request"`
		Message         json.RawMessage `json:"message"`
		Event           json.RawMessage `json:"event"`
		Usage           json.RawMessage `json:"usage"`
		TotalCostUSD    *float64        `json:"total_cost_usd"`
		DurationMS      *int64          `json:"duration_ms"`
		ModelUsage      map[string]any  `json:"modelUsage"`
		Result          string          `json:"result"`
		IsError         bool            `json:"is_error"`
	}
	if json.Unmarshal(msg.Raw, &env) != nil {
		return
	}
	isSubagent := env.ParentToolUseID != nil && strings.TrimSpace(*env.ParentToolUseID) != ""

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

	isErrorEnvelope := env.Type == "error" || env.Type == "rate_limit_event" || (env.Type == "result" && env.IsError)
	if isErrorEnvelope {
		lowRaw := strings.ToLower(string(msg.Raw))
		if strings.Contains(lowRaw, "rate_limit") ||
			strings.Contains(lowRaw, "rate limit") ||
			strings.Contains(lowRaw, "overloaded") ||
			strings.Contains(lowRaw, "quota exceeded") ||
			strings.Contains(lowRaw, "insufficient_quota") ||
			strings.Contains(lowRaw, "credit balance is too low") ||
			strings.Contains(lowRaw, "insufficient balance") ||
			strings.Contains(lowRaw, "payment required") ||
			strings.Contains(lowRaw, "status 402") ||
			strings.Contains(lowRaw, "too many requests") ||
			strings.Contains(lowRaw, "(429)") {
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
	}

	switch env.Type {
	case "control_request":
		go s.handleControlRequest(env.RequestID, env.Request)

	case "stream_event":
		if isSubagent || len(env.Event) == 0 {
			return
		}
		var ev struct {
			Type  string `json:"type"`
			Delta struct {
				Type     string `json:"type"`
				Text     string `json:"text"`
				Thinking string `json:"thinking"`
			} `json:"delta"`
		}
		if json.Unmarshal(env.Event, &ev) != nil {
			return
		}
		switch ev.Type {
		case "message_start":
			s.mu.Lock()
			s.streamedText = false
			s.streamedThinking = false
			s.mu.Unlock()
		case "content_block_delta":
			if s.cb.Emit == nil {
				return
			}
			switch ev.Delta.Type {
			case "text_delta":
				if ev.Delta.Text != "" {
					s.mu.Lock()
					s.streamedText = true
					s.mu.Unlock()
					s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeMessage, map[string]any{
						"role":  "assistant",
						"delta": true,
						"text":  redact.String(ev.Delta.Text),
					})
				}
			case "thinking_delta":
				if ev.Delta.Thinking != "" {
					s.mu.Lock()
					s.streamedThinking = true
					s.mu.Unlock()
					s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeReasoning, map[string]any{
						"delta": true,
						"text":  redact.String(ev.Delta.Thinking),
					})
				}
			}
		}

	case "assistant":
		var parsed struct {
			Content []struct {
				ID       string          `json:"id"`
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
						skip := false
						if !isSubagent {
							s.mu.Lock()
							skip = s.streamedText
							s.streamedText = false
							s.mu.Unlock()
						}
						if !skip {
							s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeMessage, map[string]any{
								"role": "assistant",
								"text": redact.String(block.Text),
							})
						}
					}
				case "thinking":
					if block.Thinking != "" {
						skip := false
						if !isSubagent {
							s.mu.Lock()
							skip = s.streamedThinking
							s.streamedThinking = false
							s.mu.Unlock()
						}
						if !skip {
							s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeReasoning, map[string]any{
								"text": redact.String(block.Thinking),
							})
						}
					}
				case "tool_use":
					norm := adapters.NormalizeClaudeToolUse(block.ID, block.Name, block.Input)
					s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeToolCall, norm)
				}
			}
		}

	case "result":
		s.mu.Lock()
		s.streamedText = false
		s.streamedThinking = false
		s.mu.Unlock()
		if s.cb.OnTurnFinished != nil {
			s.cb.OnTurnFinished()
		}
		if s.cb.Emit != nil {
			if len(env.Usage) > 0 {
				var usagePayload any = json.RawMessage(env.Usage)
				var usageMap map[string]any
				if json.Unmarshal(env.Usage, &usageMap) == nil && usageMap != nil {
					if env.TotalCostUSD != nil {
						usageMap["total_cost_usd"] = *env.TotalCostUSD
					}
					if env.DurationMS != nil {
						usageMap["duration_ms"] = *env.DurationMS
					}
					if len(env.ModelUsage) > 0 {
						usageMap["modelUsage"] = env.ModelUsage
					}
					usagePayload = usageMap
				}
				s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeUsage, usagePayload)
			}
			if env.IsError {
				redacted := redact.String(env.Result)
				s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeError, map[string]any{
					"message": redacted,
				})
				s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeStatus, map[string]any{
					"status": "failed",
					"turn":   "failed",
					"error":  redacted,
				})
			} else {
				s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeStatus, map[string]any{
					"status": "idle",
					"turn":   "completed",
				})
			}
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

	sendAllowWith := func(updated any) {
		_ = s.proc.SendRaw(map[string]any{
			"type": "control_response",
			"response": map[string]any{
				"subtype":    "success",
				"request_id": requestID,
				"response": map[string]any{
					"behavior":     "allow",
					"updatedInput": updated,
				},
			},
		})
	}

	sendAllow := func() {
		sendAllowWith(inputObj)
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

	isQuestionTool := strings.EqualFold(strings.TrimSpace(req.ToolName), "AskUserQuestion")
	category := "tool_permission"
	if isQuestionTool {
		category = "user_question"
	}

	if !isQuestionTool && s.cb.EvaluatePolicy != nil {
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
		if pol.Category == "user_question" {
			isQuestionTool = true
			category = "user_question"
		}
	}

	if s.cb.RequestApproval == nil {
		sendDeny("No approval handler registered")
		return
	}

	title := fmt.Sprintf("Claude Code 请求调用 %s", req.ToolName)
	if isQuestionTool {
		title = "Claude Code 请求你确认问题"
	}

	res, err := s.cb.RequestApproval(s.ctx, adapters.ApprovalRequest{
		RPCRequestID: requestID,
		Category:     category,
		Title:        title,
		CommandText:  redact.String(cmdText),
		FilePath:     targetPath,
		RawInput:     inputObj,
	})
	if err != nil || res.Decision != protocol.ApprovalDecisionKindAllowOnce {
		sendDeny(res.Note)
		return
	}
	if isQuestionTool {
		sendAllowWith(buildClaudeQuestionUpdatedInput(inputObj, res.Note))
		return
	}
	sendAllow()
}

func buildClaudeQuestionUpdatedInput(inputObj any, note string) any {
	orig, ok := inputObj.(map[string]any)
	if !ok || orig == nil {
		return inputObj
	}
	cloned := make(map[string]any, len(orig)+1)
	for k, v := range orig {
		cloned[k] = v
	}

	trimmed := strings.TrimSpace(note)
	if trimmed == "" {
		return cloned
	}

	var structured struct {
		Answers        map[string]string `json:"answers"`
		AnswersByIndex []struct {
			Question string   `json:"question"`
			Answers  []string `json:"answers"`
		} `json:"answersByIndex"`
		Summary string `json:"summary"`
	}
	if err := json.Unmarshal([]byte(trimmed), &structured); err == nil {
		ansMap := map[string]string{}
		for q, a := range structured.Answers {
			if strings.TrimSpace(q) != "" && strings.TrimSpace(a) != "" {
				ansMap[q] = a
			}
		}
		for _, item := range structured.AnswersByIndex {
			if strings.TrimSpace(item.Question) != "" && len(item.Answers) > 0 {
				if _, exists := ansMap[item.Question]; !exists {
					ansMap[item.Question] = strings.Join(item.Answers, "、")
				}
			}
		}
		if len(ansMap) > 0 {
			cloned["answers"] = ansMap
			return cloned
		}
		if strings.TrimSpace(structured.Summary) != "" {
			trimmed = strings.TrimSpace(structured.Summary)
		}
	}

	// Plain-text fallback: map every question prompt in inputObj["questions"] to the user's answer text.
	ansMap := map[string]string{}
	if qs, ok := cloned["questions"].([]any); ok {
		for _, rawQ := range qs {
			if qm, ok := rawQ.(map[string]any); ok {
				if qText, ok := qm["question"].(string); ok && strings.TrimSpace(qText) != "" {
					ansMap[qText] = trimmed
				}
			}
		}
	}
	if len(ansMap) > 0 {
		cloned["answers"] = ansMap
	}
	return cloned
}

func (s *claudeSession) respawnForModelLocked() error {
	if s.sessionID == "" || s.bin == "" {
		return nil
	}
	oldProc := s.proc
	oldLaunch := s.launch
	oldMCPCleanup := s.mcpCleanup

	nextLaunch, err := channels.PrepareLaunch(protocol.HarnessKindClaude, s.model, s.params.Channel)
	if err != nil {
		return err
	}
	if nextLaunch.EffectiveModel != "" {
		s.model = nextLaunch.EffectiveModel
	}

	mcpPath, nextMCPCleanup, mcpErr := prepareClaudeMCPConfig(s.params.MCP, s.params.ExtraMCPs)
	if mcpErr != nil {
		_ = nextLaunch.Close()
		return mcpErr
	}

	args := []string{
		"-p",
		"--verbose",
		"--input-format", "stream-json",
		"--output-format", "stream-json",
		"--include-partial-messages",
		"--permission-prompt-tool", "stdio",
		"--permission-mode", mapPermissionMode(s.permLevel),
		"--model", s.model,
	}
	if mcpPath != "" {
		args = append(args, "--mcp-config", mcpPath)
	}
	args = append(args, nextLaunch.ExtraArgs...)
	args = append(args, "--resume", s.sessionID)

	nextProc, err := rpc.StartWithEnv(s.ctx, s.params.WorktreePath, nextLaunch.Env, s.bin, args...)
	if err != nil {
		if nextMCPCleanup != nil {
			nextMCPCleanup()
		}
		_ = nextLaunch.Close()
		return err
	}
	nextProc.SetLineHandler(s.handleLine)
	s.proc = nextProc
	s.launch = nextLaunch
	s.mcpCleanup = nextMCPCleanup
	s.reloadOnNextTurn = false
	s.streamedText = false
	s.streamedThinking = false
	if oldProc != nil {
		go func() {
			_ = oldProc.Close()
			if oldMCPCleanup != nil {
				oldMCPCleanup()
			}
			if oldLaunch != nil {
				_ = oldLaunch.Close()
			}
		}()
	} else {
		if oldMCPCleanup != nil {
			oldMCPCleanup()
		}
		if oldLaunch != nil {
			_ = oldLaunch.Close()
		}
	}
	return nil
}

func (s *claudeSession) Send(_ context.Context, prompt string, files []adapters.StagedFile) error {
	s.mu.Lock()
	if s.reloadOnNextTurn && s.sessionID != "" {
		if err := s.respawnForModelLocked(); err != nil {
			s.mu.Unlock()
			return fmt.Errorf("claude reload with model %s: %w", s.model, err)
		}
	}
	proc := s.proc
	s.mu.Unlock()

	if s.cb.OnTurnStarted != nil {
		s.cb.OnTurnStarted()
	}
	for _, f := range files {
		prompt = fmt.Sprintf("%s\n\n[Attached file: %s]", prompt, f.Path)
	}
	return proc.SendRaw(map[string]any{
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
	s.mu.Lock()
	proc := s.proc
	s.mu.Unlock()
	if proc == nil {
		return nil
	}
	// Send control interrupt request and gracefully fall back if unsupported
	_ = proc.SendRaw(map[string]any{
		"type":       "control_request",
		"request_id": fmt.Sprintf("int_%d", time.Now().UnixNano()),
		"request":    map[string]any{"subtype": "interrupt"},
	})
	return nil
}

func (s *claudeSession) SetModel(model, effort string) error {
	return s.SetModelWithChannel(model, effort, s.params.Channel)
}

func (s *claudeSession) SetModelWithChannel(model, effort string, ch *protocol.RuntimeChannelConfig) error {
	s.mu.Lock()
	if ch != nil {
		s.params.Channel = ch
	}
	if model != "" {
		norm := strings.TrimSpace(model)
		if s.params.Channel == nil && strings.EqualFold(norm, "opus-5.5") {
			norm = "opus"
		}
		if norm != s.model {
			s.model = norm
			if s.sessionID != "" {
				s.reloadOnNextTurn = true
			}
		}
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

func (s *claudeSession) Close() error {
	s.mu.Lock()
	proc := s.proc
	launch := s.launch
	mcpCleanup := s.mcpCleanup
	s.launch = nil
	s.mcpCleanup = nil
	s.mu.Unlock()
	var err error
	if proc != nil {
		err = proc.Close()
	}
	if mcpCleanup != nil {
		mcpCleanup()
	}
	if launch != nil {
		_ = launch.Close()
	}
	return err
}
