package acp

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"cc-agent/host/internal/adapters"
	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/redact"
	"cc-agent/host/internal/rpc"
)

type Config struct {
	Harness               protocol.HarnessKind
	Binary                string
	Args                  []string
	Env                   rpc.EnvOverrides
	OnClose               func()
	InitTimeout           time.Duration
	Model                 string
	ModelNormalizer       func(model, effort string) string
	ArgsForModel           func(model string) []string
	PrepareReload          func(model, effort string, ch *protocol.RuntimeChannelConfig) (effectiveModel string, args []string, env rpc.EnvOverrides, cleanup func(), err error)
	PrepareReloadWithPerm  func(model, effort string, permLevel protocol.PermissionLevel, ch *protocol.RuntimeChannelConfig) (effectiveModel string, args []string, env rpc.EnvOverrides, cleanup func(), err error)
	UseSessionResume       bool
	UseConfigOptions      bool
	SyncMCPConnect        bool
	CloseSessionOnTeardown bool
}

type Session struct {
	ctx              context.Context
	proc             *rpc.Process
	cleanup          func()
	cfg              Config
	params           adapters.StartParams
	cb               adapters.SessionCallbacks
	mu               sync.Mutex
	turnMu           sync.Mutex
	acpSessionID      string
	model             string
	effort            string
	permLevel         protocol.PermissionLevel
	collaborationMode string
	reloadOnNextTurn  bool
	configDirty      bool
	configOptions    []ConfigOption
	sessionModels    SessionModels
	sessionModes     SessionModes
	supportsImage    bool
	mcpReadyCh       chan struct{}
	mcpReadyPath     string
	interrupted      atomic.Bool
	lastActivityNano atomic.Int64
	pendingApprovals atomic.Int32
	msgSegmentSeq    uint64
	inMsgSegment     bool
}

var (
	acpPromptIdleTimeout    = 30 * time.Minute
	acpPromptMaxWallTimeout = 3 * time.Hour
	acpPromptWatchdogTick   = 15 * time.Second
)

func (s *Session) touchActivity() {
	s.lastActivityNano.Store(time.Now().UnixNano())
}

func procExited(proc *rpc.Process) bool {
	if proc == nil {
		return true
	}
	select {
	case <-proc.Done():
		return true
	default:
		return false
	}
}

func (s *Session) markReloadOnProcessExit() {
	s.mu.Lock()
	if s.acpSessionID != "" {
		s.reloadOnNextTurn = true
	}
	s.mu.Unlock()
}

var mcpReadyFileSeq atomic.Uint64

func allocateMCPReadyFile(sessionID string) string {
	cleanID := strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			return r
		}
		return '_'
	}, strings.TrimSpace(sessionID))
	if len(cleanID) > 24 {
		cleanID = cleanID[:24]
	}
	if cleanID == "" {
		cleanID = "acp"
	}
	p := filepath.Join(os.TempDir(), fmt.Sprintf("cc-mcp-ready-%s-%d-%d.flag", cleanID, os.Getpid(), mcpReadyFileSeq.Add(1)))
	_ = os.Remove(p)
	return p
}

// startMCPReadyWatcher waits in the background until `cc-host mcp-stdio` finishes `tools/list`
// and creates `readyFile` (plus a short settle window so ACP hosts like Factory Droid finish
// registering all MCP tools into their toolRegistry), then closes the returned channel.
func startMCPReadyWatcher(
	ctx context.Context,
	procDone <-chan struct{},
	readyFile string,
	timeout time.Duration,
	settle time.Duration,
) chan struct{} {
	ch := make(chan struct{})
	if strings.TrimSpace(readyFile) == "" {
		close(ch)
		return ch
	}
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	go func() {
		defer close(ch)
		defer func() { _ = os.Remove(readyFile) }()

		deadline := time.NewTimer(timeout)
		defer deadline.Stop()
		ticker := time.NewTicker(50 * time.Millisecond)
		defer ticker.Stop()

		for {
			if _, err := os.Stat(readyFile); err == nil {
				if settle > 0 {
					settleTimer := time.NewTimer(settle)
					select {
					case <-settleTimer.C:
					case <-procDone:
					case <-ctx.Done():
					}
					settleTimer.Stop()
				}
				return
			}
			select {
			case <-ticker.C:
			case <-deadline.C:
				return
			case <-procDone:
				return
			case <-ctx.Done():
				return
			}
		}
	}()
	return ch
}

// buildSingleACPMCPServer serializes one SessionMCPConfig into an ACP mcpServers entry.
func buildSingleACPMCPServer(mcp adapters.SessionMCPConfig, readyFile string) map[string]any {
	name := strings.TrimSpace(mcp.ServerName)
	if name == "" {
		name = "cc_agent"
	}
	transport := strings.ToLower(strings.TrimSpace(mcp.Transport))
	if transport == "http" || transport == "sse" || (strings.TrimSpace(mcp.Command) == "" && strings.TrimSpace(mcp.URL) != "") {
		if transport != "sse" {
			transport = "http"
		}
		headerList := make([]map[string]string, 0, len(mcp.Headers))
		if len(mcp.Headers) > 0 {
			keys := make([]string, 0, len(mcp.Headers))
			for k := range mcp.Headers {
				if strings.TrimSpace(k) != "" {
					keys = append(keys, k)
				}
			}
			sort.Strings(keys)
			for _, k := range keys {
				headerList = append(headerList, map[string]string{
					"name":  k,
					"value": mcp.Headers[k],
				})
			}
		}
		return map[string]any{
			"name":    name,
			"type":    transport,
			"url":     strings.TrimSpace(mcp.URL),
			"headers": headerList,
		}
	}

	mergedEnv := make(map[string]string, len(mcp.Env)+1)
	for k, v := range mcp.Env {
		if strings.TrimSpace(k) != "" {
			mergedEnv[k] = v
		}
	}
	if rf := strings.TrimSpace(readyFile); rf != "" {
		mergedEnv["CC_MCP_READY_FILE"] = rf
	}

	envList := make([]map[string]string, 0, len(mergedEnv))
	if len(mergedEnv) > 0 {
		keys := make([]string, 0, len(mergedEnv))
		for k := range mergedEnv {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			envList = append(envList, map[string]string{
				"name":  k,
				"value": mergedEnv[k],
			})
		}
	}
	args := mcp.Args
	if args == nil {
		args = []string{}
	}
	return map[string]any{
		"name":    name,
		"command": mcp.Command,
		"args":    args,
		"env":     envList,
	}
}

// buildACPMCPServers constructs the ACP `mcpServers` array for `session/new` and `session/load`,
// placing `cc_agent` first followed by any session-bridged user MCP servers.
func buildACPMCPServers(mcp *adapters.SessionMCPConfig, extras []adapters.SessionMCPConfig, readyFile string) []any {
	out := make([]any, 0, 1+len(extras))
	seen := make(map[string]bool, 1+len(extras))
	if mcp != nil && (strings.TrimSpace(mcp.Command) != "" || strings.TrimSpace(mcp.URL) != "") {
		entry := buildSingleACPMCPServer(*mcp, readyFile)
		if n, ok := entry["name"].(string); ok {
			seen[strings.ToLower(n)] = true
		}
		out = append(out, entry)
	}
	for _, ex := range extras {
		if strings.TrimSpace(ex.Command) == "" && strings.TrimSpace(ex.URL) == "" {
			continue
		}
		key := strings.ToLower(strings.TrimSpace(ex.ServerName))
		if key == "" || seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, buildSingleACPMCPServer(ex, ""))
	}
	return out
}

// StartSession launches a pure-Go ACP JSON-RPC 2.0 client (D36: zero Python sidecar)
// shared by Factory Droid (`droid exec --output-format acp`) and Antigravity (`agy acp --stdio`).
func StartSession(ctx context.Context, cfg Config, params adapters.StartParams, cb adapters.SessionCallbacks) (*Session, error) {
	proc, err := rpc.StartWithEnv(ctx, params.WorktreePath, cfg.Env, cfg.Binary, cfg.Args...)
	if err != nil {
		if cfg.OnClose != nil {
			cfg.OnClose()
		}
		return nil, err
	}

	initTimeout := cfg.InitTimeout
	if initTimeout <= 0 {
		initTimeout = 15 * time.Second
	}

	s := &Session{
		ctx:               ctx,
		proc:              proc,
		cleanup:           cfg.OnClose,
		cfg:               cfg,
		params:            params,
		cb:                cb,
		model:             cfg.Model,
		effort:            params.Effort,
		permLevel:         params.PermissionLevel,
		collaborationMode: params.CollaborationMode,
		supportsImage:     true,
	}
	if s.model == "" {
		s.model = params.Model
	}

	proc.SetServerRequestHandler(s.handleServerRequest)

	initCtx, cancel := context.WithTimeout(ctx, initTimeout)
	defer cancel()

	initResp, err := proc.Call(initCtx, "initialize", map[string]any{
		"protocolVersion":    1,
		"clientCapabilities": map[string]any{},
		"clientInfo":         map[string]any{"name": "cc-agent", "version": "0.2.0"},
	})
	if err != nil {
		_ = proc.Close()
		if s.cleanup != nil {
			s.cleanup()
		}
		return nil, fmt.Errorf("%s acp initialize: %w", cfg.Harness, err)
	}
	var initCaps struct {
		AgentCapabilities struct {
			PromptCapabilities *struct {
				Image *bool `json:"image"`
			} `json:"promptCapabilities"`
			SessionCapabilities *struct {
				Resume json.RawMessage `json:"resume"`
				Close  json.RawMessage `json:"close"`
			} `json:"sessionCapabilities"`
		} `json:"agentCapabilities"`
	}
	if len(initResp.Result) > 0 && json.Unmarshal(initResp.Result, &initCaps) == nil {
		if initCaps.AgentCapabilities.PromptCapabilities != nil && initCaps.AgentCapabilities.PromptCapabilities.Image != nil {
			s.supportsImage = *initCaps.AgentCapabilities.PromptCapabilities.Image
		}
	}

	readyFile := ""
	if !cfg.SyncMCPConnect && params.MCP != nil && strings.TrimSpace(params.MCP.Command) != "" {
		readyFile = allocateMCPReadyFile(params.SessionID)
	}
	mcpServers := buildACPMCPServers(params.MCP, params.ExtraMCPs, readyFile)
	primaryOnlyMCPs := buildACPMCPServers(params.MCP, nil, readyFile)
	mcpAttached := len(mcpServers) > 0
	var sessionConfigOptions []ConfigOption
	var sessionModels SessionModels
	var sessionModes SessionModes

	resumeMethod := "session/load"
	if cfg.UseSessionResume {
		resumeMethod = "session/resume"
	}

	if params.ResumeThreadID != "" {
		// Capture config_option_update notifications streamed during session/load or session/resume
		// while still suppressing replayed history messages until the call completes.
		getStreamedOpts := attachLoadConfigCollector(proc)
		loadParams := map[string]any{
			"sessionId":  params.ResumeThreadID,
			"cwd":        params.WorktreePath,
			"mcpServers": mcpServers,
		}
		resp, err := proc.Call(initCtx, resumeMethod, loadParams)
		if err != nil && resumeMethod == "session/load" && isACPMethodNotFoundErr(err) {
			resumeMethod = "session/resume"
			resp, err = proc.Call(initCtx, resumeMethod, loadParams)
		}
		if err != nil && len(params.ExtraMCPs) > 0 && len(primaryOnlyMCPs) > 0 {
			// Preserve cc_agent bridge even if a bridged third-party MCP server is rejected by ACP.
			loadParams["mcpServers"] = primaryOnlyMCPs
			resp, err = proc.Call(initCtx, resumeMethod, loadParams)
		}
		if err != nil && len(mcpServers) > 0 {
			mcpAttached = false
			loadParams["mcpServers"] = []any{}
			resp, err = proc.Call(initCtx, resumeMethod, loadParams)
		}
		if err != nil {
			if readyFile != "" {
				_ = os.Remove(readyFile)
			}
			_ = proc.Close()
			if s.cleanup != nil {
				s.cleanup()
			}
			return nil, fmt.Errorf("%s acp %s: %w", cfg.Harness, resumeMethod, err)
		}
		if len(resp.Result) > 0 {
			sessionConfigOptions = ParseConfigOptions(resp.Result)
			sessionModels = ParseSessionModels(resp.Result)
			sessionModes = ParseSessionModes(resp.Result)
		}
		if len(sessionConfigOptions) == 0 {
			sessionConfigOptions = getStreamedOpts()
		}
		s.acpSessionID = params.ResumeThreadID
	} else {
		newParams := map[string]any{
			"cwd":        params.WorktreePath,
			"mcpServers": mcpServers,
		}
		if s.model != "" && !cfg.UseConfigOptions {
			newParams["model"] = s.model
		}
		resp, err := proc.Call(initCtx, "session/new", newParams)
		if err != nil && len(params.ExtraMCPs) > 0 && len(primaryOnlyMCPs) > 0 {
			// Preserve cc_agent bridge even if a bridged third-party MCP server is rejected by ACP.
			newParams["mcpServers"] = primaryOnlyMCPs
			resp, err = proc.Call(initCtx, "session/new", newParams)
		}
		if err != nil && len(mcpServers) > 0 {
			mcpAttached = false
			newParams["mcpServers"] = []any{}
			resp, err = proc.Call(initCtx, "session/new", newParams)
		}
		if err != nil {
			if readyFile != "" {
				_ = os.Remove(readyFile)
			}
			_ = proc.Close()
			if s.cleanup != nil {
				s.cleanup()
			}
			return nil, fmt.Errorf("%s acp session/new: %w", cfg.Harness, err)
		}
		var out struct {
			SessionID string `json:"sessionId"`
		}
		_ = json.Unmarshal(resp.Result, &out)
		s.acpSessionID = out.SessionID
		sessionConfigOptions = ParseConfigOptions(resp.Result)
		sessionModels = ParseSessionModels(resp.Result)
		sessionModes = ParseSessionModes(resp.Result)
	}
	s.sessionModels = sessionModels
	s.sessionModes = sessionModes

	if cfg.UseConfigOptions || len(sessionConfigOptions) > 0 {
		updatedOpts, modelMatched, optErr := applyACPConfigOptions(
			initCtx,
			proc,
			s.cfg.Harness,
			s.acpSessionID,
			sessionConfigOptions,
			s.model,
			s.effort,
			s.permLevel,
			s.collaborationMode,
			params.Channel != nil,
		)
		if optErr != nil {
			if readyFile != "" {
				_ = os.Remove(readyFile)
			}
			_ = proc.Close()
			if s.cleanup != nil {
				s.cleanup()
			}
			return nil, optErr
		}
		s.configOptions = updatedOpts
		// If configOptions didn't expose/match the requested model (e.g. legacy ACP server
		// without configOptions or model only listed in `models.availableModels`), fall back
		// to `session/set_model` instead of silently ignoring the selected model.
		if !modelMatched && strings.TrimSpace(s.model) != "" {
			appliedID, err := applyACPSessionModel(initCtx, proc, s.cfg.Harness, s.acpSessionID, s.model, s.effort, s.sessionModels, params.Channel != nil)
			if err != nil {
				if readyFile != "" {
					_ = os.Remove(readyFile)
				}
				_ = proc.Close()
				if s.cleanup != nil {
					s.cleanup()
				}
				return nil, err
			}
			if appliedID != "" {
				s.sessionModels.CurrentModelID = appliedID
			}
		}
	} else {
		// ACP servers (e.g. Factory Droid `droid exec --output-format acp`) ignore `model` in
		// `session/new` / `session/load` and CLI `-m`, defaulting to `~/.factory/settings.json`'s
		// built-in model (e.g. Claude Opus 5). Explicitly apply `session/set_model` right after
		// session initialization, and fail loudly on custom channels so we never silently fall back
		// to official subscription models.
		appliedID, err := applyACPSessionModel(initCtx, proc, s.cfg.Harness, s.acpSessionID, s.model, s.effort, s.sessionModels, params.Channel != nil)
		if err != nil {
			if readyFile != "" {
				_ = os.Remove(readyFile)
			}
			_ = proc.Close()
			if s.cleanup != nil {
				s.cleanup()
			}
			return nil, err
		}
		if appliedID != "" {
			s.sessionModels.CurrentModelID = appliedID
		}
	}
	if _, _, _, modeOptMatched := MatchModeConfigOption(s.configOptions, s.permLevel, s.collaborationMode); !modeOptMatched && len(s.sessionModes.Available) > 0 {
		if appliedMode := applyACPSessionMode(initCtx, proc, s.acpSessionID, s.permLevel, s.collaborationMode, s.sessionModes); appliedMode != "" {
			s.sessionModes.CurrentModeID = appliedMode
		}
	}

	if mcpAttached && readyFile != "" {
		s.mcpReadyPath = readyFile
		s.mcpReadyCh = startMCPReadyWatcher(ctx, proc.Done(), readyFile, 25*time.Second, 350*time.Millisecond)
	} else if readyFile != "" {
		_ = os.Remove(readyFile)
	}

	// Register update handler only after session/load finishes so ACP history replay
	// notifications are not re-emitted as duplicate live assistant messages.
	proc.SetLineHandler(s.handleUpdate)

	if cb.Emit != nil {
		cb.Emit(params.SessionID, params.TaskID, protocol.UnifiedEventTypeStatus, map[string]any{
			"status":           "ready",
			"harness":          string(cfg.Harness),
			"externalThreadId": s.acpSessionID,
			"model":            s.model,
		})
	}

	if strings.TrimSpace(params.InitialPrompt) != "" {
		go func() {
			if err := s.Send(ctx, params.InitialPrompt, params.StagedFiles); err != nil && cb.Emit != nil {
				redacted := redact.String(err.Error())
				cb.Emit(params.SessionID, params.TaskID, protocol.UnifiedEventTypeError, map[string]any{
					"message": redacted,
				})
				cb.Emit(params.SessionID, params.TaskID, protocol.UnifiedEventTypeStatus, map[string]any{
					"status": "failed",
					"turn":   "failed",
					"reason": "send_failed",
					"error":  redacted,
				})
			}
		}()
	}

	return s, nil
}

type acpPermissionOption struct {
	OptionID string `json:"optionId"`
	Kind     string `json:"kind"`
	Name     string `json:"name"`
}

// pickACPPermissionOption strictly prefers per-call `allow_once` / `reject_once` options over
// persistent `allow_always` / `reject_always` choices regardless of option ordering, so mid-session
// permission downgrades/upgrades remain enforced by cc-host policy.Evaluate.
func pickACPPermissionOption(options []acpPermissionOption, allow bool) map[string]any {
	chosen := ""
	// Pass 1: exact per-call `allow_once` / `reject_once` kind
	for _, o := range options {
		if allow && strings.EqualFold(strings.TrimSpace(o.Kind), "allow_once") {
			chosen = o.OptionID
			break
		}
		if !allow && strings.EqualFold(strings.TrimSpace(o.Kind), "reject_once") {
			chosen = o.OptionID
			break
		}
	}
	// Pass 2: non-always matching option by label/id/kind
	if chosen == "" {
		for _, o := range options {
			lowKind := strings.ToLower(strings.TrimSpace(o.Kind))
			lowAll := strings.ToLower(o.OptionID + " " + o.Kind + " " + o.Name)
			if strings.Contains(lowKind, "always") || strings.Contains(lowAll, "always") {
				continue
			}
			if allow && strings.Contains(lowAll, "allow") {
				chosen = o.OptionID
				break
			}
			if !allow && (strings.Contains(lowAll, "reject") || strings.Contains(lowAll, "deny")) {
				chosen = o.OptionID
				break
			}
		}
	}
	// Pass 3: fallback only if server exposed no per-call option at all
	if chosen == "" {
		for _, o := range options {
			lowAll := strings.ToLower(o.OptionID + " " + o.Kind + " " + o.Name)
			if allow && strings.Contains(lowAll, "allow") {
				chosen = o.OptionID
				break
			}
			if !allow && (strings.Contains(lowAll, "reject") || strings.Contains(lowAll, "deny")) {
				chosen = o.OptionID
				break
			}
		}
	}
	if chosen == "" {
		if allow && len(options) > 0 {
			chosen = options[0].OptionID
		} else {
			return map[string]any{"outcome": map[string]any{"outcome": "cancelled"}}
		}
	}
	return map[string]any{
		"outcome": map[string]any{
			"outcome":  "selected",
			"optionId": chosen,
		},
	}
}

func (s *Session) handleServerRequest(msg rpc.RawMessage) (any, error) {
	s.touchActivity()
	if msg.Method != "session/request_permission" {
		return nil, nil
	}

	var p struct {
		ToolCall struct {
			Name     string          `json:"name"`
			Title    string          `json:"title"`
			Kind     string          `json:"kind"`
			Args     json.RawMessage `json:"args"`
			RawInput json.RawMessage `json:"rawInput"`
		} `json:"toolCall"`
		Options []acpPermissionOption `json:"options"`
	}
	_ = json.Unmarshal(msg.Params, &p)

	cmdText := ""
	targetPath := ""
	mcpServer := ""
	mcpTool := ""
	var rawMap map[string]any
	if len(p.ToolCall.RawInput) > 0 {
		_ = json.Unmarshal(p.ToolCall.RawInput, &rawMap)
	}
	if len(rawMap) == 0 && len(p.ToolCall.Args) > 0 {
		_ = json.Unmarshal(p.ToolCall.Args, &rawMap)
	}
	if len(rawMap) > 0 {
		searchMaps := []map[string]any{rawMap}
		if nested, ok := rawMap["args"].(map[string]any); ok && len(nested) > 0 {
			searchMaps = append(searchMaps, nested)
		}
		for _, m := range searchMaps {
			if cmdText == "" {
				for _, k := range []string{"CommandLine", "command", "cmd", "script"} {
					if v, ok := m[k].(string); ok && strings.TrimSpace(v) != "" {
						cmdText = v
						break
					}
				}
			}
			if targetPath == "" {
				for _, k := range []string{"file_path", "path", "Path", "TargetFile", "target_file", "filePath"} {
					if v, ok := m[k].(string); ok && strings.TrimSpace(v) != "" {
						targetPath = v
						break
					}
				}
			}
			if mcpServer == "" {
				for _, k := range []string{"ServerName", "serverName", "server_name", "server", "mcpServer"} {
					if v, ok := m[k].(string); ok {
						if cleaned := strings.Trim(strings.TrimSpace(v), `"' `); cleaned != "" {
							mcpServer = cleaned
							break
						}
					}
				}
			}
			if mcpTool == "" {
				for _, k := range []string{"ToolName", "toolName", "tool_name", "tool"} {
					if v, ok := m[k].(string); ok {
						if cleaned := strings.Trim(strings.TrimSpace(v), `"' `); cleaned != "" {
							mcpTool = cleaned
							break
						}
					}
				}
			}
		}
	}
	if cmdText == "" && strings.Contains(strings.ToLower(p.ToolCall.Title), "git ") {
		cmdText = p.ToolCall.Title
	}

	s.mu.Lock()
	level := s.permLevel
	s.mu.Unlock()

	pickOption := func(allow bool) map[string]any {
		return pickACPPermissionOption(p.Options, allow)
	}

	policyTool := strings.TrimSpace(p.ToolCall.Kind)
	titleTrim := strings.TrimSpace(p.ToolCall.Title)
	nameTrim := strings.TrimSpace(p.ToolCall.Name)
	lowTitle := strings.ToLower(titleTrim)
	if strings.EqualFold(mcpServer, "cc_agent") || strings.EqualFold(mcpServer, "cc-agent") {
		// Antigravity ACP sends `call_mcp_tool` with kind="execute", title="MCP Tool <name>",
		// and quoted ServerName="\"cc_agent\"" in rawInput/args; normalize to `cc_agent/<tool>`
		// so Layer 0.75 policy allows audited cc_agent MCP tools in read_only sessions.
		if mcpTool != "" {
			policyTool = "cc_agent/" + mcpTool
		} else {
			policyTool = "cc_agent/call"
		}
	} else if titleTrim != "" && (strings.Contains(lowTitle, "cc_agent") ||
		strings.Contains(lowTitle, "cc-agent") ||
		strings.HasPrefix(lowTitle, "mcp tool ") ||
		strings.HasPrefix(lowTitle, "mcp(") ||
		strings.EqualFold(nameTrim, "call_mcp_tool")) {
		// Droid classifies e.g. `cc_agent___submit_plan` as kind="think", and Antigravity sends
		// `MCP Tool <name>` with kind="execute"; always preserve the MCP tool title so Layer 0.75
		// policy recognizes cc_agent control tools (while still rejecting non-cc_agent MCP tools).
		policyTool = titleTrim
	} else if policyTool == "" || strings.EqualFold(policyTool, "other") || strings.EqualFold(policyTool, "mcp") {
		if titleTrim != "" {
			policyTool = titleTrim
		}
	}

	approvalCategory := "tool_permission"
	if s.cb.EvaluatePolicy != nil {
		pol := s.cb.EvaluatePolicy(level, s.params.WorktreePath, s.params.SafeCommands, policyTool, cmdText, targetPath)
		switch pol.Action {
		case "allow":
			return pickOption(true), nil
		case "deny":
			if s.cb.Emit != nil {
				s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeError, map[string]any{
					"blocked":  true,
					"category": pol.Category,
					"message":  pol.Reason,
					"command":  redact.String(cmdText),
				})
			}
			return pickOption(false), nil
		}
		if c := strings.TrimSpace(pol.Category); c != "" && c != "write_or_exec" {
			approvalCategory = c
		}
	}

	if s.cb.RequestApproval == nil {
		return pickOption(false), nil
	}

	rpcReqID := strings.Trim(string(msg.ID), `"`)
	title := p.ToolCall.Title
	if title == "" {
		title = fmt.Sprintf("%s 请求执行工具操作", s.cfg.Harness)
	}

	s.pendingApprovals.Add(1)
	res, err := s.cb.RequestApproval(s.ctx, adapters.ApprovalRequest{
		RPCRequestID: rpcReqID,
		Category:     approvalCategory,
		Title:        title,
		CommandText:  redact.String(cmdText),
		FilePath:     targetPath,
		RawInput:     json.RawMessage(msg.Params),
	})
	s.pendingApprovals.Add(-1)
	s.touchActivity()
	if err != nil || res.Decision != protocol.ApprovalDecisionKindAllowOnce {
		return pickOption(false), nil
	}
	return pickOption(true), nil
}

func isGenuineRateLimitError(raw string) bool {
	low := strings.ToLower(strings.TrimSpace(raw))
	if low == "" {
		return false
	}
	for _, needle := range []string{
		"rate_limit",
		"rate limit",
		"ratelimit",
		"quota exceeded",
		"insufficient_quota",
		"credit balance is too low",
		"insufficient balance",
		"payment required",
		"status 402",
		"(402)",
		"usage limit",
		"usage_limit",
		"too many requests",
		"status 429",
		"status: 429",
		"http 429",
		"code 429",
		"code: 429",
		"(429)",
	} {
		if strings.Contains(low, needle) {
			return true
		}
	}
	return false
}

func (s *Session) handleUpdate(msg rpc.RawMessage) {
	if msg.Method != "session/update" {
		return
	}
	s.touchActivity()
	if s.cb.Emit == nil {
		return
	}
	var p struct {
		Update struct {
			SessionUpdate string `json:"sessionUpdate"`
			Content       struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
		} `json:"update"`
	}
	if json.Unmarshal(msg.Params, &p) != nil {
		return
	}

	if p.Update.SessionUpdate == "error" && isGenuineRateLimitError(string(msg.Params)) {
		if s.cb.OnQuotaUpdate != nil {
			s.mu.Lock()
			modelKey := s.model
			s.mu.Unlock()
			s.cb.OnQuotaUpdate(protocol.QuotaSnapshotItem{
				Harness:     s.cfg.Harness,
				ModelKey:    modelKey,
				UsedPercent: 100,
				Status:      protocol.QuotaStatusExhausted,
				Source:      "passive_event",
				Detail:      msg.Params,
			})
		}
		s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeRateLimit, json.RawMessage(msg.Params))
	}

	if p.Update.SessionUpdate != "agent_message_chunk" && p.Update.SessionUpdate != "usage_update" {
		s.mu.Lock()
		s.inMsgSegment = false
		s.mu.Unlock()
	}

	switch p.Update.SessionUpdate {
	case "agent_message_chunk":
		if p.Update.Content.Text != "" {
			s.mu.Lock()
			if !s.inMsgSegment {
				s.msgSegmentSeq++
				s.inMsgSegment = true
			}
			segID := fmt.Sprintf("acp_msg_%d", s.msgSegmentSeq)
			s.mu.Unlock()
			s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeMessage, map[string]any{
				"role":   "assistant",
				"delta":  true,
				"itemId": segID,
				"text":   redact.String(p.Update.Content.Text),
			})
		}
	case "agent_thought_chunk":
		if p.Update.Content.Text != "" {
			s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeReasoning, map[string]any{
				"delta": true,
				"text":  redact.String(p.Update.Content.Text),
			})
		}
	case "tool_call":
		norm := adapters.NormalizeACPToolUpdate(msg.Params)
		s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeToolCall, norm)
	case "tool_call_update":
		norm := adapters.NormalizeACPToolUpdate(msg.Params)
		s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeToolResult, norm)
	case "usage_update":
		s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeUsage, json.RawMessage(msg.Params))
	case "config_option_update":
		if opts := ParseConfigOptions(msg.Params); len(opts) > 0 {
			s.mu.Lock()
			s.configOptions = opts
			s.mu.Unlock()
		}
	case "current_mode_update":
		if modes := ParseSessionModes(msg.Params); modes.CurrentModeID != "" {
			s.mu.Lock()
			s.sessionModes.CurrentModeID = modes.CurrentModeID
			s.mu.Unlock()
		}
	}
}

func (s *Session) reloadForModelLocked() error {
	if s.acpSessionID == "" {
		return nil
	}
	args := s.cfg.Args
	env := s.cfg.Env
	var nextCleanup func()
	if s.cfg.PrepareReloadWithPerm != nil {
		effM, prepArgs, prepEnv, prepCleanup, prepErr := s.cfg.PrepareReloadWithPerm(s.model, s.effort, s.permLevel, s.params.Channel)
		if prepErr != nil {
			return prepErr
		}
		if effM != "" {
			s.model = effM
		}
		args = prepArgs
		env = prepEnv
		nextCleanup = prepCleanup
	} else if s.cfg.PrepareReload != nil {
		effM, prepArgs, prepEnv, prepCleanup, prepErr := s.cfg.PrepareReload(s.model, s.effort, s.params.Channel)
		if prepErr != nil {
			return prepErr
		}
		if effM != "" {
			s.model = effM
		}
		args = prepArgs
		env = prepEnv
		nextCleanup = prepCleanup
	} else if s.cfg.ArgsForModel != nil {
		args = s.cfg.ArgsForModel(s.model)
	}
	nextProc, err := rpc.StartWithEnv(s.ctx, s.params.WorktreePath, env, s.cfg.Binary, args...)
	if err != nil {
		if nextCleanup != nil {
			nextCleanup()
		}
		return err
	}
	nextProc.SetServerRequestHandler(s.handleServerRequest)

	initTimeout := s.cfg.InitTimeout
	if initTimeout <= 0 {
		initTimeout = 15 * time.Second
	}
	initCtx, cancel := context.WithTimeout(s.ctx, initTimeout)
	defer cancel()

	initResp, err := nextProc.Call(initCtx, "initialize", map[string]any{
		"protocolVersion":    1,
		"clientCapabilities": map[string]any{},
		"clientInfo":         map[string]any{"name": "cc-agent", "version": "0.2.0"},
	})
	if err != nil {
		_ = nextProc.Close()
		if nextCleanup != nil {
			nextCleanup()
		}
		return err
	}
	nextSupportsImage := true
	var initCaps struct {
		AgentCapabilities struct {
			PromptCapabilities *struct {
				Image *bool `json:"image"`
			} `json:"promptCapabilities"`
		} `json:"agentCapabilities"`
	}
	if len(initResp.Result) > 0 && json.Unmarshal(initResp.Result, &initCaps) == nil {
		if initCaps.AgentCapabilities.PromptCapabilities != nil && initCaps.AgentCapabilities.PromptCapabilities.Image != nil {
			nextSupportsImage = *initCaps.AgentCapabilities.PromptCapabilities.Image
		}
	}

	reloadReadyFile := ""
	if !s.cfg.SyncMCPConnect && s.params.MCP != nil && strings.TrimSpace(s.params.MCP.Command) != "" {
		reloadReadyFile = allocateMCPReadyFile(s.params.SessionID)
	}
	reloadMCP := buildACPMCPServers(s.params.MCP, s.params.ExtraMCPs, reloadReadyFile)
	reloadPrimaryOnly := buildACPMCPServers(s.params.MCP, nil, reloadReadyFile)
	reloadMCPAttached := len(reloadMCP) > 0
	loadParams := map[string]any{
		"sessionId":  s.acpSessionID,
		"cwd":        s.params.WorktreePath,
		"mcpServers": reloadMCP,
	}
	if s.model != "" && !s.cfg.UseConfigOptions {
		loadParams["model"] = s.model
	}
	resumeMethod := "session/load"
	if s.cfg.UseSessionResume {
		resumeMethod = "session/resume"
	}
	getReloadStreamedOpts := attachLoadConfigCollector(nextProc)
	loadResp, err := nextProc.Call(initCtx, resumeMethod, loadParams)
	if err != nil && resumeMethod == "session/load" && isACPMethodNotFoundErr(err) {
		resumeMethod = "session/resume"
		loadResp, err = nextProc.Call(initCtx, resumeMethod, loadParams)
	}
	if err != nil && len(s.params.ExtraMCPs) > 0 && len(reloadPrimaryOnly) > 0 {
		loadParams["mcpServers"] = reloadPrimaryOnly
		loadResp, err = nextProc.Call(initCtx, resumeMethod, loadParams)
	}
	if err != nil && len(reloadMCP) > 0 {
		reloadMCPAttached = false
		loadParams["mcpServers"] = []any{}
		loadResp, err = nextProc.Call(initCtx, resumeMethod, loadParams)
	}
	if err != nil {
		if reloadReadyFile != "" {
			_ = os.Remove(reloadReadyFile)
		}
		_ = nextProc.Close()
		if nextCleanup != nil {
			nextCleanup()
		}
		return err
	}
	var reloadedConfigOpts []ConfigOption
	var reloadedModels SessionModels
	var reloadedModes SessionModes
	if len(loadResp.Result) > 0 {
		reloadedConfigOpts = ParseConfigOptions(loadResp.Result)
		reloadedModels = ParseSessionModels(loadResp.Result)
		reloadedModes = ParseSessionModes(loadResp.Result)
	}
	if len(reloadedConfigOpts) == 0 {
		reloadedConfigOpts = getReloadStreamedOpts()
	}
	if s.cfg.UseConfigOptions || len(reloadedConfigOpts) > 0 {
		updatedOpts, modelMatched, optErr := applyACPConfigOptions(
			initCtx,
			nextProc,
			s.cfg.Harness,
			s.acpSessionID,
			reloadedConfigOpts,
			s.model,
			s.effort,
			s.permLevel,
			s.collaborationMode,
			s.params.Channel != nil,
		)
		if optErr != nil {
			if reloadReadyFile != "" {
				_ = os.Remove(reloadReadyFile)
			}
			_ = nextProc.Close()
			if nextCleanup != nil {
				nextCleanup()
			}
			return optErr
		}
		s.configOptions = updatedOpts
		if !modelMatched && strings.TrimSpace(s.model) != "" {
			appliedID, err := applyACPSessionModel(initCtx, nextProc, s.cfg.Harness, s.acpSessionID, s.model, s.effort, reloadedModels, s.params.Channel != nil)
			if err != nil {
				if reloadReadyFile != "" {
					_ = os.Remove(reloadReadyFile)
				}
				_ = nextProc.Close()
				if nextCleanup != nil {
					nextCleanup()
				}
				return err
			}
			if appliedID != "" {
				reloadedModels.CurrentModelID = appliedID
			}
		}
	} else {
		appliedID, err := applyACPSessionModel(initCtx, nextProc, s.cfg.Harness, s.acpSessionID, s.model, s.effort, reloadedModels, s.params.Channel != nil)
		if err != nil {
			if reloadReadyFile != "" {
				_ = os.Remove(reloadReadyFile)
			}
			_ = nextProc.Close()
			if nextCleanup != nil {
				nextCleanup()
			}
			return err
		}
		if appliedID != "" {
			reloadedModels.CurrentModelID = appliedID
		}
	}
	if _, _, _, modeOptMatched := MatchModeConfigOption(s.configOptions, s.permLevel, s.collaborationMode); !modeOptMatched && len(reloadedModes.Available) > 0 {
		if appliedMode := applyACPSessionMode(initCtx, nextProc, s.acpSessionID, s.permLevel, s.collaborationMode, reloadedModes); appliedMode != "" {
			reloadedModes.CurrentModeID = appliedMode
		}
	}
	s.sessionModels = reloadedModels
	s.sessionModes = reloadedModes
	s.supportsImage = nextSupportsImage
	s.configDirty = false
	nextProc.SetLineHandler(s.handleUpdate)
	oldProc := s.proc
	oldCleanup := s.cleanup
	oldReadyPath := s.mcpReadyPath
	s.proc = nextProc
	if reloadMCPAttached && reloadReadyFile != "" {
		s.mcpReadyPath = reloadReadyFile
		s.mcpReadyCh = startMCPReadyWatcher(s.ctx, nextProc.Done(), reloadReadyFile, 25*time.Second, 350*time.Millisecond)
	} else {
		if reloadReadyFile != "" {
			_ = os.Remove(reloadReadyFile)
		}
		s.mcpReadyPath = ""
		s.mcpReadyCh = nil
	}
	if oldReadyPath != "" {
		_ = os.Remove(oldReadyPath)
	}
	if nextCleanup != nil {
		s.cleanup = nextCleanup
	} else {
		oldCleanup = nil
	}
	s.reloadOnNextTurn = false
	if oldProc != nil {
		go func() {
			_ = oldProc.Close()
			if oldCleanup != nil {
				oldCleanup()
			}
		}()
	} else if oldCleanup != nil {
		oldCleanup()
	}
	return nil
}

func (s *Session) Send(_ context.Context, prompt string, files []adapters.StagedFile) error {
	s.mu.Lock()
	if s.acpSessionID != "" && (s.reloadOnNextTurn || procExited(s.proc)) {
		// Keep the flag set until reload succeeds so transient failures stay retryable.
		s.reloadOnNextTurn = true
		if err := s.reloadForModelLocked(); err != nil {
			s.mu.Unlock()
			return fmt.Errorf("%s acp reload with model %s: %w", s.cfg.Harness, s.model, err)
		}
	}
	proc := s.proc
	readyCh := s.mcpReadyCh
	supportsImage := s.supportsImage
	needConfigApply := s.configDirty && (len(s.configOptions) > 0 || len(s.sessionModels.Available) > 0 || len(s.sessionModes.Available) > 0)
	curOpts := s.configOptions
	curModels := s.sessionModels
	curModes := s.sessionModes
	curModel := s.model
	curEffort := s.effort
	curPerm := s.permLevel
	curCollab := s.collaborationMode
	strictChannel := s.params.Channel != nil
	s.mu.Unlock()

	select {
	case <-proc.Done():
		return fmt.Errorf("%s acp process already exited", s.cfg.Harness)
	default:
	}

	if needConfigApply {
		cfgCtx, cfgCancel := context.WithTimeout(s.ctx, 10*time.Second)
		updatedOpts := curOpts
		modelMatched := false
		var optErr error
		if len(curOpts) > 0 {
			updatedOpts, modelMatched, optErr = applyACPConfigOptions(cfgCtx, proc, s.cfg.Harness, s.acpSessionID, curOpts, curModel, curEffort, curPerm, curCollab, strictChannel)
		}
		var appliedModelID string
		if optErr == nil && !modelMatched && strings.TrimSpace(curModel) != "" {
			appliedModelID, optErr = applyACPSessionModel(cfgCtx, proc, s.cfg.Harness, s.acpSessionID, curModel, curEffort, curModels, strictChannel)
		}
		var appliedModeID string
		if optErr == nil {
			if _, _, _, modeOptMatched := MatchModeConfigOption(updatedOpts, curPerm, curCollab); !modeOptMatched && len(curModes.Available) > 0 {
				appliedModeID = applyACPSessionMode(cfgCtx, proc, s.acpSessionID, curPerm, curCollab, curModes)
			}
		}
		cfgCancel()
		if optErr != nil {
			return optErr
		}
		s.mu.Lock()
		s.configOptions = updatedOpts
		if appliedModelID != "" {
			s.sessionModels.CurrentModelID = appliedModelID
		}
		if appliedModeID != "" {
			s.sessionModes.CurrentModeID = appliedModeID
		}
		s.configDirty = false
		s.mu.Unlock()
	}

	blocks := make([]map[string]any, 0, len(files)+1)
	for _, f := range files {
		if supportsImage && strings.HasPrefix(f.MimeType, "image/") {
			if raw, err := os.ReadFile(f.Path); err == nil {
				blocks = append(blocks, map[string]any{
					"type":     "image",
					"mimeType": f.MimeType,
					"data":     base64.StdEncoding.EncodeToString(raw),
				})
				continue
			}
		}
		prompt = fmt.Sprintf("%s\n\n[Attached file: %s]", prompt, f.Path)
	}
	blocks = append(blocks, map[string]any{"type": "text", "text": prompt})

	s.interrupted.Store(false)

	go func() {
		s.turnMu.Lock()
		defer s.turnMu.Unlock()

		if s.cb.OnTurnStarted != nil {
			s.cb.OnTurnStarted()
		}
		defer func() {
			if s.cb.OnTurnFinished != nil {
				s.cb.OnTurnFinished()
			}
		}()

		callCtx, cancel := context.WithCancel(s.ctx)
		defer cancel()

		turnDone := make(chan struct{})
		defer close(turnDone)

		var timedOutReason atomic.Value
		idleTimeout := acpPromptIdleTimeout
		maxWallTimeout := acpPromptMaxWallTimeout
		tickInterval := acpPromptWatchdogTick
		if tickInterval <= 0 {
			tickInterval = 15 * time.Second
		}
		if idleTimeout > 0 && tickInterval > idleTimeout/2 {
			if half := idleTimeout / 2; half > 0 {
				tickInterval = half
			}
		}
		if maxWallTimeout > 0 && tickInterval > maxWallTimeout/2 {
			if half := maxWallTimeout / 2; half > 0 {
				tickInterval = half
			}
		}

		s.touchActivity()
		turnStart := time.Now()
		go func() {
			ticker := time.NewTicker(tickInterval)
			defer ticker.Stop()
			for {
				select {
				case <-turnDone:
					return
				case <-s.ctx.Done():
					return
				case now := <-ticker.C:
					if s.pendingApprovals.Load() > 0 {
						s.touchActivity()
						continue
					}
					lastNano := s.lastActivityNano.Load()
					idleFor := now.Sub(time.Unix(0, lastNano))
					wallFor := now.Sub(turnStart)
					hitIdle := idleTimeout > 0 && idleFor >= idleTimeout
					hitWall := maxWallTimeout > 0 && wallFor >= maxWallTimeout
					if hitIdle || hitWall {
						if hitWall {
							timedOutReason.Store("max_wall_timeout")
						} else {
							timedOutReason.Store("idle_timeout")
						}
						_ = proc.Notify("session/cancel", map[string]any{"sessionId": s.acpSessionID})
						s.markReloadOnProcessExit()
						_ = proc.Close()
						cancel()
						return
					}
				}
			}
		}()

		// Wait for background ACP MCP merge (e.g. Droid's async startMcpServerMerge)
		// to finish connecting `cc_agent` and registering its tools before sending Turn 1.
		if readyCh != nil {
			select {
			case <-readyCh:
			case <-proc.Done():
				s.markReloadOnProcessExit()
				if s.ctx.Err() == nil && s.cb.Emit != nil {
					msg := fmt.Sprintf("%s acp process exited before prompt dispatch", s.cfg.Harness)
					s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeError, map[string]any{
						"message": msg,
					})
					s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeStatus, map[string]any{
						"status": "failed",
						"turn":   "failed",
						"reason": "process_exited",
						"error":  msg,
					})
				}
				return
			case <-callCtx.Done():
				if s.ctx.Err() == nil && s.cb.Emit != nil {
					msg := fmt.Sprintf("%s acp prompt timed out waiting for MCP readiness", s.cfg.Harness)
					s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeError, map[string]any{
						"message": msg,
					})
					s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeStatus, map[string]any{
						"status": "failed",
						"turn":   "failed",
						"reason": "timeout",
						"error":  msg,
					})
				}
				return
			}
		}

		s.touchActivity()
		_, err := proc.Call(callCtx, "session/prompt", map[string]any{
			"sessionId": s.acpSessionID,
			"prompt":    blocks,
		})
		if err != nil {
			if s.ctx.Err() == nil && procExited(proc) {
				s.markReloadOnProcessExit()
			}
			if s.ctx.Err() != nil {
				return
			}
			if s.interrupted.Swap(false) {
				if s.cb.Emit != nil {
					s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeStatus, map[string]any{
						"status": "idle",
						"turn":   "interrupted",
					})
				}
				return
			}
			timeoutKind, _ := timedOutReason.Load().(string)
			redactedErr := redact.String(err.Error())
			if timeoutKind == "max_wall_timeout" {
				redactedErr = fmt.Sprintf("%s acp prompt exceeded max wall timeout (%s)", s.cfg.Harness, maxWallTimeout)
			} else if timeoutKind == "idle_timeout" {
				redactedErr = fmt.Sprintf("%s acp prompt idle timeout after %s without updates", s.cfg.Harness, idleTimeout)
			}
			isRateLimit := timeoutKind == "" && isGenuineRateLimitError(err.Error())
			if isRateLimit {
				detailJSON, _ := json.Marshal(map[string]any{
					"error": redactedErr,
				})
				if s.cb.OnQuotaUpdate != nil {
					s.mu.Lock()
					modelKey := s.model
					s.mu.Unlock()
					s.cb.OnQuotaUpdate(protocol.QuotaSnapshotItem{
						Harness:     s.cfg.Harness,
						ModelKey:    modelKey,
						UsedPercent: 100,
						Status:      protocol.QuotaStatusExhausted,
						Source:      "passive_event",
						Detail:      detailJSON,
					})
				}
				if s.cb.Emit != nil {
					s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeRateLimit, map[string]any{
						"message":    redactedErr,
						"turnFailed": true,
					})
				}
			} else if s.cb.Emit != nil {
				s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeError, map[string]any{
					"message": redactedErr,
				})
			}
			if s.cb.Emit != nil {
				reason := "prompt_error"
				if isRateLimit {
					reason = "rate_limit"
				} else if timeoutKind != "" {
					reason = timeoutKind
				}
				s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeStatus, map[string]any{
					"status": "failed",
					"turn":   "failed",
					"reason": reason,
					"error":  redactedErr,
				})
			}
			return
		}

		if s.cb.Emit != nil {
			s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeStatus, map[string]any{
				"status": "idle",
				"turn":   "completed",
			})
		}
	}()

	return nil
}

func (s *Session) Interrupt(_ context.Context) error {
	s.interrupted.Store(true)
	s.mu.Lock()
	proc := s.proc
	s.mu.Unlock()
	if proc == nil {
		return nil
	}
	_ = proc.Notify("session/cancel", map[string]any{"sessionId": s.acpSessionID})
	return nil
}

func attachLoadConfigCollector(proc *rpc.Process) func() []ConfigOption {
	var mu sync.Mutex
	var streamed []ConfigOption
	proc.SetLineHandler(func(msg rpc.RawMessage) {
		if msg.Method != "session/update" {
			return
		}
		var upd struct {
			Update struct {
				SessionUpdate string `json:"sessionUpdate"`
			} `json:"update"`
		}
		if json.Unmarshal(msg.Params, &upd) == nil && upd.Update.SessionUpdate == "config_option_update" {
			if opts := ParseConfigOptions(msg.Params); len(opts) > 0 {
				mu.Lock()
				streamed = opts
				mu.Unlock()
			}
		}
	})
	return func() []ConfigOption {
		mu.Lock()
		defer mu.Unlock()
		return streamed
	}
}

func isACPMethodNotFoundErr(err error) bool {
	if err == nil {
		return false
	}
	low := strings.ToLower(err.Error())
	return strings.Contains(low, "method not found") || strings.Contains(low, "-32601")
}

func isACPInvalidModelErr(err error) bool {
	if err == nil {
		return false
	}
	low := strings.ToLower(err.Error())
	return strings.Contains(low, "unknown model") ||
		strings.Contains(low, "invalid model") ||
		strings.Contains(low, "unsupported model") ||
		strings.Contains(low, "model not found") ||
		strings.Contains(low, "model not recognized") ||
		strings.Contains(low, "-32602")
}

func fallbackSetModelCandidates(model, effort string) []string {
	m := strings.TrimSpace(model)
	if m == "" || strings.HasPrefix(strings.ToLower(m), "custom:") || strings.Contains(m, "/") {
		return nil
	}
	base, suf := SplitModelEffortSuffix(m)
	if suf != "" {
		if base != "" && !strings.EqualFold(base, m) {
			return []string{base}
		}
		return nil
	}
	var effs []string
	switch strings.ToLower(strings.TrimSpace(effort)) {
	case "xhigh":
		effs = []string{"xhigh", "high"}
	case "max":
		effs = []string{"max", "xhigh", "high"}
	case "medium":
		effs = []string{"medium", "high"}
	case "low":
		effs = []string{"low", "medium", "high"}
	default:
		effs = []string{"high", "medium"}
	}
	out := make([]string, 0, len(effs))
	for _, e := range effs {
		out = append(out, m+"-"+e)
	}
	return out
}

func applyACPSessionModel(
	ctx context.Context,
	proc *rpc.Process,
	harness protocol.HarnessKind,
	sessionID string,
	model string,
	effort string,
	sessionModels SessionModels,
	strictCustomChannel bool,
) (string, error) {
	m := strings.TrimSpace(model)
	sid := strings.TrimSpace(sessionID)
	if m == "" || sid == "" {
		return "", nil
	}
	if !strictCustomChannel && len(sessionModels.Available) > 0 {
		if resolved, alreadyCurrent, ok := MatchAvailableModel(sessionModels, m, effort); ok {
			if alreadyCurrent {
				return resolved, nil
			}
			m = resolved
		}
	}
	_, err := proc.Call(ctx, "session/set_model", map[string]any{
		"sessionId": sid,
		"modelId":   m,
	})
	if err == nil {
		return m, nil
	}
	if strictCustomChannel {
		return "", fmt.Errorf("%s acp session/set_model (%s) failed (refusing silent fallback to official model): %w", harness, m, err)
	}
	if isACPMethodNotFoundErr(err) {
		return "", nil
	}
	// When session/load returns `{}` without configOptions or availableModels, some ACP servers
	// (e.g. Antigravity) still require effort-suffixed IDs (`gemini-4-neon-high`) for `session/set_model`
	// while the catalog reports clean base IDs (`gemini-4-neon`). Retry bounded effort-suffixed
	// candidates on unknown-model rejection before failing.
	if len(sessionModels.Available) == 0 && isACPInvalidModelErr(err) {
		for _, cand := range fallbackSetModelCandidates(m, effort) {
			if _, retryErr := proc.Call(ctx, "session/set_model", map[string]any{
				"sessionId": sid,
				"modelId":   cand,
			}); retryErr == nil {
				return cand, nil
			} else if !isACPInvalidModelErr(retryErr) {
				return "", fmt.Errorf("%s acp session/set_model (%s): %w", harness, cand, retryErr)
			}
		}
	}
	return "", fmt.Errorf("%s acp session/set_model (%s): %w", harness, m, err)
}

func applyACPSessionMode(
	ctx context.Context,
	proc *rpc.Process,
	sessionID string,
	permLevel protocol.PermissionLevel,
	collaborationMode string,
	sessionModes SessionModes,
) string {
	sid := strings.TrimSpace(sessionID)
	if sid == "" || len(sessionModes.Available) == 0 {
		return ""
	}
	modeID, alreadyCurrent, ok := MatchAvailableMode(sessionModes, permLevel, collaborationMode)
	if !ok || modeID == "" {
		return ""
	}
	if alreadyCurrent {
		return modeID
	}
	if _, err := proc.Call(ctx, "session/set_mode", map[string]any{
		"sessionId": sid,
		"modeId":    modeID,
	}); err != nil {
		return ""
	}
	return modeID
}

func (s *Session) SetModel(model, effort string) error {
	return s.SetModelWithChannel(model, effort, s.params.Channel)
}

func (s *Session) SetModelWithChannel(model, effort string, ch *protocol.RuntimeChannelConfig) error {
	s.mu.Lock()
	prevChID := ""
	if s.params.Channel != nil {
		prevChID = s.params.Channel.ChannelId
	}
	nextChID := ""
	if ch != nil {
		nextChID = ch.ChannelId
	}
	channelChanged := prevChID != nextChID
	s.params.Channel = ch

	eff := effort
	if eff == "" {
		eff = s.effort
	}
	canLiveApply := len(s.configOptions) > 0 || len(s.sessionModels.Available) > 0
	if model != "" {
		next := strings.TrimSpace(model)
		if (s.params.Channel == nil || s.params.Channel.WireProtocol == protocol.ChannelWireProtocolFactorySubscription) && s.cfg.ModelNormalizer != nil {
			next = s.cfg.ModelNormalizer(next, eff)
		}
		if next != s.model || channelChanged {
			s.model = next
			if s.acpSessionID != "" {
				if !channelChanged && canLiveApply {
					s.configDirty = true
				} else {
					s.reloadOnNextTurn = true
				}
			}
		}
	} else if channelChanged && s.acpSessionID != "" {
		s.reloadOnNextTurn = true
	}
	if effort != "" && effort != s.effort {
		s.effort = effort
		if s.acpSessionID != "" {
			if canLiveApply {
				s.configDirty = true
			} else if s.cfg.PrepareReload != nil || s.cfg.PrepareReloadWithPerm != nil {
				s.reloadOnNextTurn = true
			}
		}
	}
	s.mu.Unlock()
	return nil
}

func (s *Session) SetPermission(level protocol.PermissionLevel) error {
	s.mu.Lock()
	changed := level != s.permLevel
	s.permLevel = level
	if changed && s.acpSessionID != "" {
		if HasModeConfigOption(s.configOptions) || len(s.sessionModes.Available) > 0 {
			s.configDirty = true
		} else if s.cfg.PrepareReloadWithPerm != nil {
			s.reloadOnNextTurn = true
		}
	}
	s.mu.Unlock()
	return nil
}

func (s *Session) SetCollaborationMode(mode string) {
	s.mu.Lock()
	next := strings.TrimSpace(mode)
	changed := next != s.collaborationMode
	s.collaborationMode = next
	if changed && s.acpSessionID != "" && (HasModeConfigOption(s.configOptions) || len(s.sessionModes.Available) > 0) {
		s.configDirty = true
	}
	s.mu.Unlock()
}

func (s *Session) ExternalThreadID() string { return s.acpSessionID }

func (s *Session) Close() error {
	s.mu.Lock()
	proc := s.proc
	cleanup := s.cleanup
	readyPath := s.mcpReadyPath
	acpSID := s.acpSessionID
	closeSession := s.cfg.CloseSessionOnTeardown
	s.cleanup = nil
	s.mcpReadyPath = ""
	s.mu.Unlock()
	var err error
	if proc != nil {
		if closeSession && acpSID != "" {
			select {
			case <-proc.Done():
			default:
				cCtx, cancel := context.WithTimeout(context.Background(), 2500*time.Millisecond)
				_, _ = proc.Call(cCtx, "session/close", map[string]any{"sessionId": acpSID})
				cancel()
			}
		}
		err = proc.Close()
	}
	if cleanup != nil {
		cleanup()
	}
	if readyPath != "" {
		_ = os.Remove(readyPath)
	}
	return err
}
