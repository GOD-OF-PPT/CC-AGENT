package adapters

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"cc-agent/host/internal/guard"
	"cc-agent/host/internal/power"
	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/scanner"
)

const (
	defaultCodexIdleReleaseDelay = 90 * time.Second
	defaultACPIdleReleaseDelay   = 3 * time.Minute
)

func resolveDefaultCodexIdleReleaseDelay() time.Duration {
	raw := strings.TrimSpace(os.Getenv("CC_CODEX_IDLE_RELEASE_SEC"))
	if raw == "" {
		return defaultCodexIdleReleaseDelay
	}
	secs, err := strconv.Atoi(raw)
	if err != nil {
		return defaultCodexIdleReleaseDelay
	}
	if secs <= 0 {
		return 0
	}
	return time.Duration(secs) * time.Second
}

func resolveDefaultACPIdleReleaseDelay() time.Duration {
	raw := strings.TrimSpace(os.Getenv("CC_ACP_IDLE_RELEASE_SEC"))
	if raw == "" {
		return defaultACPIdleReleaseDelay
	}
	secs, err := strconv.Atoi(raw)
	if err != nil {
		return defaultACPIdleReleaseDelay
	}
	if secs <= 0 {
		return 0
	}
	return time.Duration(secs) * time.Second
}

type pendingApproval struct {
	ch chan ApprovalResolution
}

type activeSession struct {
	id         string
	taskID     string
	harness    protocol.HarnessKind
	worktree   string
	handle     SessionHandle
	cancel     context.CancelFunc
	approvals  map[string]*pendingApproval
	approvalMu sync.Mutex

	stateMu   sync.Mutex
	inTurn    bool
	closed    bool
	idleTimer *time.Timer
	idleGen   uint64
}

// Caller holds approvalMu. A successful send consumes the request immediately,
// even when the waiting adapter hasn't resumed yet.
func (as *activeSession) deliverApprovalLocked(id string, result ApprovalResolution) bool {
	pa := as.approvals[id]
	if pa == nil {
		return false
	}
	select {
	case pa.ch <- result:
		delete(as.approvals, id)
		return true
	default:
		return false
	}
}

func (as *activeSession) pendingApprovalCount() int {
	as.approvalMu.Lock()
	defer as.approvalMu.Unlock()
	return len(as.approvals)
}

func (as *activeSession) isInTurn() bool {
	as.stateMu.Lock()
	defer as.stateMu.Unlock()
	return as.inTurn
}

func (as *activeSession) cancelIdleTimer() {
	as.stateMu.Lock()
	as.idleGen++
	if as.idleTimer != nil {
		as.idleTimer.Stop()
		as.idleTimer = nil
	}
	as.stateMu.Unlock()
}

func (as *activeSession) markTurnStarted(inhibitor *power.Inhibitor) {
	acquire := false
	as.stateMu.Lock()
	as.idleGen++
	if as.idleTimer != nil {
		as.idleTimer.Stop()
		as.idleTimer = nil
	}
	if !as.closed && !as.inTurn {
		as.inTurn = true
		acquire = true
	}
	as.stateMu.Unlock()
	if acquire && inhibitor != nil {
		_ = inhibitor.Acquire()
	}
}

func (as *activeSession) markTurnFinished(inhibitor *power.Inhibitor) {
	release := false
	as.stateMu.Lock()
	if as.inTurn {
		as.inTurn = false
		release = true
	}
	as.stateMu.Unlock()
	if release && inhibitor != nil {
		_ = inhibitor.Release()
	}
}

// Manager coordinates all coding CLI adapters, power sleep inhibition,
// attachment staging, idle writer-lock auto-release, and suspended approval channels.
type Manager struct {
	mu                    sync.RWMutex
	adapters              map[protocol.HarnessKind]Adapter
	sessions              map[string]*activeSession
	inhibitor             *power.Inhibitor
	emit                  EventEmitter
	onCommandOutput       func(delta protocol.CommandOutputDeltaPayload)
	onQuota               func(item protocol.QuotaSnapshotItem)
	policyFn              PolicyEvaluator
	mcpBridge             *MCPBridgeConfig
	codexIdleReleaseDelay time.Duration
	acpIdleReleaseDelay   time.Duration
	catalogMu             sync.RWMutex
	catalogProbeMu        sync.Mutex
	cachedCatalogs        []protocol.HarnessModelCatalog
	lastCatalogProbe      time.Time
	catalogGeneration     uint64
	catalogApplied        map[protocol.HarnessKind]uint64
}

func NewManager(
	inhibitor *power.Inhibitor,
	emit EventEmitter,
	onQuota func(item protocol.QuotaSnapshotItem),
) *Manager {
	return &Manager{
		adapters:              make(map[protocol.HarnessKind]Adapter),
		sessions:              make(map[string]*activeSession),
		inhibitor:             inhibitor,
		emit:                  emit,
		onQuota:               onQuota,
		policyFn:              defaultPolicyEvaluator,
		codexIdleReleaseDelay: resolveDefaultCodexIdleReleaseDelay(),
		acpIdleReleaseDelay:   resolveDefaultACPIdleReleaseDelay(),
	}
}

// SetCodexIdleReleaseDelay overrides how long an idle Codex session holds its
// local thread writer lock before automatic unsubscribe & teardown (0 disables).
func (m *Manager) SetCodexIdleReleaseDelay(d time.Duration) {
	m.mu.Lock()
	if d < 0 {
		d = 0
	}
	m.codexIdleReleaseDelay = d
	m.mu.Unlock()
}

// SetACPIdleReleaseDelay overrides how long an idle Antigravity/Droid ACP session
// stays open before automatic teardown & process cleanup (0 disables).
func (m *Manager) SetACPIdleReleaseDelay(d time.Duration) {
	m.mu.Lock()
	if d < 0 {
		d = 0
	}
	m.acpIdleReleaseDelay = d
	m.mu.Unlock()
}

func (m *Manager) idleReleaseDelayFor(harness protocol.HarnessKind) time.Duration {
	m.mu.RLock()
	defer m.mu.RUnlock()
	switch harness {
	case protocol.HarnessKindCodex:
		return m.codexIdleReleaseDelay
	case protocol.HarnessKindAntigravity, protocol.HarnessKindDroid:
		return m.acpIdleReleaseDelay
	default:
		return 0
	}
}

func isLiveActivityEvent(evType protocol.UnifiedEventType) bool {
	switch evType {
	case protocol.UnifiedEventTypeMessage,
		protocol.UnifiedEventTypeReasoning,
		protocol.UnifiedEventTypeToolCall,
		protocol.UnifiedEventTypeToolResult,
		protocol.UnifiedEventTypeFileChange:
		return true
	default:
		return false
	}
}

func (m *Manager) maybeArmIdleTimer(as *activeSession) {
	if as == nil {
		return
	}
	delay := m.idleReleaseDelayFor(as.harness)
	if delay <= 0 {
		return
	}
	if as.pendingApprovalCount() > 0 {
		as.cancelIdleTimer()
		return
	}

	as.stateMu.Lock()
	if as.closed || as.inTurn {
		as.stateMu.Unlock()
		return
	}
	if as.idleTimer != nil {
		as.idleTimer.Stop()
	}
	as.idleGen++
	gen := as.idleGen
	as.idleTimer = time.AfterFunc(delay, func() {
		m.handleIdleTimeout(as, gen)
	})
	as.stateMu.Unlock()
}

func (m *Manager) handleIdleTimeout(as *activeSession, expectedGen uint64) {
	if as == nil || as.pendingApprovalCount() > 0 {
		return
	}
	as.stateMu.Lock()
	if as.closed || as.inTurn || as.idleGen != expectedGen {
		as.stateMu.Unlock()
		return
	}
	as.idleTimer = nil
	as.stateMu.Unlock()

	m.mu.Lock()
	cur, ok := m.sessions[as.id]
	if !ok || cur != as {
		m.mu.Unlock()
		return
	}
	delete(m.sessions, as.id)
	m.mu.Unlock()

	m.teardownSession(as, "idle_timeout", true)
}

func (m *Manager) teardownSession(as *activeSession, reason string, emitReleased bool) string {
	if as == nil {
		return ""
	}
	releaseInhibitor := false
	as.stateMu.Lock()
	if as.closed {
		as.stateMu.Unlock()
		return ""
	}
	as.closed = true
	as.idleGen++
	if as.idleTimer != nil {
		as.idleTimer.Stop()
		as.idleTimer = nil
	}
	if as.inTurn {
		as.inTurn = false
		releaseInhibitor = true
	}
	as.stateMu.Unlock()

	if releaseInhibitor && m.inhibitor != nil {
		_ = m.inhibitor.Release()
	}

	extThreadID := ""
	if as.handle != nil {
		extThreadID = as.handle.ExternalThreadID()
	}
	// Unblock any pending approval channels first so RPC handlers don't stall shutdown,
	// then call handle.Close() BEFORE cancelling sessCtx so Codex can cleanly execute
	// `thread/unsubscribe` while the subprocess is still alive.
	as.approvalMu.Lock()
	for reqID := range as.approvals {
		as.deliverApprovalLocked(reqID, ApprovalResolution{Decision: protocol.ApprovalDecisionKindDeny, Note: "session closed"})
	}
	as.approvals = nil
	as.approvalMu.Unlock()

	if as.handle != nil {
		_ = as.handle.Close()
	}
	if as.cancel != nil {
		as.cancel()
	}
	if emitReleased && m.emit != nil {
		payload := map[string]any{
			"status":  "released",
			"reason":  reason,
			"harness": string(as.harness),
		}
		if extThreadID != "" {
			payload["externalThreadId"] = extThreadID
		}
		m.emit(as.id, as.taskID, protocol.UnifiedEventTypeStatus, payload)
	}
	return extThreadID
}

func (m *Manager) Register(a Adapter) {
	m.mu.Lock()
	m.adapters[a.Kind()] = a
	m.mu.Unlock()
}

func (m *Manager) SetPolicyEvaluator(fn PolicyEvaluator) {
	m.mu.Lock()
	m.policyFn = fn
	m.mu.Unlock()
}

func (m *Manager) SetCommandOutputEmitter(fn func(delta protocol.CommandOutputDeltaPayload)) {
	m.mu.Lock()
	m.onCommandOutput = fn
	m.mu.Unlock()
}

func (m *Manager) SetMCPBridgeConfig(cfg MCPBridgeConfig) {
	copyCfg := cfg
	m.mu.Lock()
	m.mcpBridge = &copyCfg
	m.mu.Unlock()
}

func (m *Manager) ActiveCount() int {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return len(m.sessions)
}

func (m *Manager) StartSession(cmd protocol.SessionStartCommand) (map[string]any, error) {
	m.mu.RLock()
	adapter, ok := m.adapters[cmd.Harness]
	policyFn := m.policyFn
	onCmdOut := m.onCommandOutput
	mcpBridge := m.mcpBridge
	m.mu.RUnlock()
	if !ok {
		return nil, fmt.Errorf("adapter %q is not registered", cmd.Harness)
	}

	if len(cmd.BridgeSkillSlugs) > 0 {
		if err := checkSkillDestinations(cmd.WorktreePath); err != nil {
			return nil, err
		}
	}
	staged, err := stageAttachments(cmd.WorktreePath, cmd.Attachments)
	if err != nil {
		return nil, err
	}

	sessCtx, cancel := context.WithCancel(context.Background())
	as := &activeSession{
		id:        cmd.SessionID,
		taskID:    cmd.TaskID,
		harness:   cmd.Harness,
		worktree:  cmd.WorktreePath,
		cancel:    cancel,
		approvals: make(map[string]*pendingApproval),
	}

	cb := SessionCallbacks{
		Emit: func(sessionID, taskID string, eventType protocol.UnifiedEventType, payload any) {
			if isLiveActivityEvent(eventType) && !as.isInTurn() {
				m.maybeArmIdleTimer(as)
			}
			if m.emit != nil {
				m.emit(sessionID, taskID, eventType, payload)
			}
		},
		OnCommandOutput: func(delta protocol.CommandOutputDeltaPayload) {
			if !as.isInTurn() {
				m.maybeArmIdleTimer(as)
			}
			if onCmdOut != nil {
				onCmdOut(delta)
			}
		},
		EvaluatePolicy: policyFn,
		OnQuotaUpdate: func(item protocol.QuotaSnapshotItem) {
			if cmd.Channel != nil && strings.TrimSpace(cmd.Channel.ChannelId) != "" {
				item.ModelKey = "channel:" + strings.TrimSpace(cmd.Channel.ChannelId)
			}
			if m.onQuota != nil {
				m.onQuota(item)
			}
		},
		OnTurnStarted: func() {
			as.markTurnStarted(m.inhibitor)
		},
		OnTurnFinished: func() {
			as.markTurnFinished(m.inhibitor)
			m.maybeArmIdleTimer(as)
		},
		RequestApproval: func(ctx context.Context, req ApprovalRequest) (ApprovalResolution, error) {
			as.cancelIdleTimer()
			pa := &pendingApproval{ch: make(chan ApprovalResolution, 1)}
			as.approvalMu.Lock()
			if as.approvals == nil || as.approvals[req.RPCRequestID] != nil {
				as.approvalMu.Unlock()
				return ApprovalResolution{Decision: protocol.ApprovalDecisionKindDeny}, fmt.Errorf("approval request %s closed or already pending", req.RPCRequestID)
			}
			as.approvals[req.RPCRequestID] = pa
			as.approvalMu.Unlock()

			defer m.maybeArmIdleTimer(as)

			if m.emit != nil {
				m.emit(cmd.SessionID, cmd.TaskID, protocol.UnifiedEventTypeApprovalRequest, map[string]any{
					"rpcRequestId": req.RPCRequestID,
					"harness":      cmd.Harness,
					"category":     req.Category,
					"title":        req.Title,
					"commandText":  req.CommandText,
					"filePath":     req.FilePath,
					"rawInput":     req.RawInput,
				})
			}

			// Suspend indefinitely until user explicitly approves/denies or session closes (FR-PRM-05: never auto-approve!)
			select {
			case res := <-pa.ch:
				return res, nil
			case <-ctx.Done():
				as.approvalMu.Lock()
				if as.approvals[req.RPCRequestID] == pa {
					delete(as.approvals, req.RPCRequestID)
					as.approvalMu.Unlock()
					return ApprovalResolution{Decision: protocol.ApprovalDecisionKindDeny, Note: "session cancelled"}, ctx.Err()
				}
				as.approvalMu.Unlock()
				// A decision already won the race against cancellation.
				return <-pa.ch, nil
			}
		},
		OnApprovalResolved: func(rpcRequestID string) {
			if rpcRequestID == "" {
				return
			}
			as.approvalMu.Lock()
			delivered := as.deliverApprovalLocked(rpcRequestID, ApprovalResolution{Decision: protocol.ApprovalDecisionKindDeny, Note: "resolved remotely"})
			as.approvalMu.Unlock()
			if delivered && m.emit != nil {
				m.emit(cmd.SessionID, cmd.TaskID, protocol.UnifiedEventTypeStatus, map[string]any{
					"kind":         "approval_resolved_remotely",
					"rpcRequestId": rpcRequestID,
				})
			}
		},
	}

	// Mirror any cross-harness bridged skills locally into .agents/task/skills/<slug>/
	if len(cmd.BridgeSkillSlugs) > 0 && strings.TrimSpace(cmd.WorktreePath) != "" {
		_, _ = scanner.MirrorSkillsToTaskScratch(cmd.WorktreePath, cmd.BridgeSkillSlugs)
	}

	// Resolve any cross-harness bridged MCP server configs locally (zero secrets sent over WSS)
	var extraMCPs []SessionMCPConfig
	if len(cmd.BridgeMcpNames) > 0 {
		resolved := scanner.ResolveBridgedMCPConfigs(cmd.WorktreePath, cmd.Harness, cmd.BridgeMcpNames)
		if len(resolved) > 0 {
			extraMCPs = make([]SessionMCPConfig, 0, len(resolved))
			for _, r := range resolved {
				extraMCPs = append(extraMCPs, SessionMCPConfig{
					ServerName: r.Name,
					Transport:  r.Transport,
					Command:    r.Command,
					Args:       r.Args,
					Env:        r.Env,
					URL:        r.URL,
					Headers:    r.Headers,
				})
			}
		}
	}

	handle, err := adapter.StartSession(sessCtx, StartParams{
		SessionID:         cmd.SessionID,
		TaskID:            cmd.TaskID,
		WorktreePath:      cmd.WorktreePath,
		Model:             cmd.Model,
		Effort:            cmd.Effort,
		PermissionLevel:   cmd.PermissionLevel,
		CollaborationMode: cmd.CollaborationMode,
		SafeCommands:      cmd.SafeCommands,
		ResumeThreadID:    cmd.ResumeThreadId,
		InitialPrompt:     cmd.InitialPrompt,
		StagedFiles:       staged,
		Channel:           cmd.Channel,
		MCP:               BuildSessionMCP(mcpBridge, cmd.TaskID, cmd.SessionID),
		ExtraMCPs:         extraMCPs,
	}, cb)
	if err != nil {
		as.markTurnFinished(m.inhibitor)
		cancel()
		return nil, err
	}
	as.handle = handle

	var replaced *activeSession
	m.mu.Lock()
	if prev, exists := m.sessions[cmd.SessionID]; exists {
		replaced = prev
	}
	m.sessions[cmd.SessionID] = as
	m.mu.Unlock()

	if replaced != nil {
		m.teardownSession(replaced, "replaced", false)
	}
	// If no initial prompt was sent (or it already completed), arm idle lock release immediately.
	if !as.isInTurn() {
		m.maybeArmIdleTimer(as)
	}

	return map[string]any{
		"sessionId":        cmd.SessionID,
		"externalThreadId": handle.ExternalThreadID(),
		"harness":          cmd.Harness,
	}, nil
}

func (m *Manager) Send(cmd protocol.SessionSendCommand) error {
	m.mu.RLock()
	as, ok := m.sessions[cmd.SessionID]
	m.mu.RUnlock()
	if !ok {
		return fmt.Errorf("session %s is not active", cmd.SessionID)
	}
	as.cancelIdleTimer()
	staged, err := stageAttachments(as.worktree, cmd.Attachments)
	if err != nil {
		m.maybeArmIdleTimer(as)
		return err
	}
	if ch, ok := as.handle.(CollaborationModeHandle); ok && cmd.CollaborationMode != "" {
		ch.SetCollaborationMode(cmd.CollaborationMode)
	}
	if err := as.handle.Send(context.Background(), cmd.Prompt, staged); err != nil {
		as.markTurnFinished(m.inhibitor)
		m.maybeArmIdleTimer(as)
		return err
	}
	return nil
}

func (m *Manager) Steer(cmd protocol.SessionSteerCommand) error {
	m.mu.RLock()
	as, ok := m.sessions[cmd.SessionID]
	m.mu.RUnlock()
	if !ok {
		return fmt.Errorf("session %s is not active", cmd.SessionID)
	}
	var steer func(context.Context, string, []StagedFile) error
	if cmd.NativeOnly {
		native, supported := as.handle.(NativeSteerableHandle)
		if !supported {
			return fmt.Errorf("harness %s does not support strict native steer", as.harness)
		}
		steer = native.SteerNative
	} else if steerable, supported := as.handle.(SteerableHandle); supported {
		steer = steerable.Steer
	}
	as.cancelIdleTimer()
	if steer == nil {
		if err := checkSessionWorkspace(as.worktree); err != nil {
			m.maybeArmIdleTimer(as)
			return err
		}
		_ = as.handle.Interrupt(context.Background())
		return fmt.Errorf("harness %s does not support native steer", as.harness)
	}
	staged, err := stageAttachments(as.worktree, cmd.Attachments)
	if err != nil {
		m.maybeArmIdleTimer(as)
		return err
	}
	if ch, ok := as.handle.(CollaborationModeHandle); ok && cmd.CollaborationMode != "" {
		ch.SetCollaborationMode(cmd.CollaborationMode)
	}
	if err := steer(context.Background(), cmd.Prompt, staged); err != nil {
		m.maybeArmIdleTimer(as)
		return err
	}
	return nil
}

func (m *Manager) Interrupt(cmd protocol.SessionInterruptCommand) error {
	m.mu.RLock()
	as, ok := m.sessions[cmd.SessionID]
	m.mu.RUnlock()
	if !ok {
		return nil
	}
	err := as.handle.Interrupt(context.Background())
	as.markTurnFinished(m.inhibitor)
	m.maybeArmIdleTimer(as)
	return err
}

func (m *Manager) SetModel(cmd protocol.SessionSetModelCommand) error {
	m.mu.RLock()
	as, ok := m.sessions[cmd.SessionID]
	m.mu.RUnlock()
	if !ok {
		return fmt.Errorf("session %s is not active", cmd.SessionID)
	}
	if ch, ok := as.handle.(ChannelSetModelHandle); ok && cmd.Channel != nil {
		return ch.SetModelWithChannel(cmd.Model, cmd.Effort, cmd.Channel)
	}
	return as.handle.SetModel(cmd.Model, cmd.Effort)
}

func (m *Manager) SetPermission(cmd protocol.SessionSetPermissionCommand) error {
	m.mu.RLock()
	as, ok := m.sessions[cmd.SessionID]
	m.mu.RUnlock()
	if !ok {
		return fmt.Errorf("session %s is not active", cmd.SessionID)
	}
	return as.handle.SetPermission(cmd.PermissionLevel)
}

func (m *Manager) ResolveApproval(cmd protocol.ApprovalDecisionCommand) error {
	m.mu.RLock()
	defer m.mu.RUnlock()
	as, ok := m.sessions[cmd.SessionID]
	if !ok {
		return fmt.Errorf("session %s not active", cmd.SessionID)
	}
	// Ownership lookup and decision delivery must happen under the same lock:
	// teardown/remote-resolution can otherwise fill the 1-slot channel after we
	// release the lock and we would wrongly report resolved:true.
	as.approvalMu.Lock()
	defer as.approvalMu.Unlock()
	as.stateMu.Lock()
	closed := as.closed
	as.stateMu.Unlock()
	if closed {
		return fmt.Errorf("session %s not active: approval decision conflict (session closed)", cmd.SessionID)
	}
	if _, found := as.approvals[cmd.RpcRequestId]; !found {
		return fmt.Errorf("approval request %s not pending: decision conflict (already resolved or session closed)", cmd.RpcRequestId)
	}
	if !as.deliverApprovalLocked(cmd.RpcRequestId, ApprovalResolution{Decision: cmd.Decision, Note: cmd.Note}) {
		return fmt.Errorf("approval request %s not pending: decision conflict (channel already resolved or full)", cmd.RpcRequestId)
	}
	return nil
}

func (m *Manager) CloseSession(sessionID string) {
	m.CloseSessionWithReason(sessionID, "closed")
}

func (m *Manager) CloseSessionWithReason(sessionID, reason string) (bool, string) {
	m.mu.Lock()
	as, ok := m.sessions[sessionID]
	if ok {
		delete(m.sessions, sessionID)
	}
	m.mu.Unlock()
	if !ok {
		return false, ""
	}
	if strings.TrimSpace(reason) == "" {
		reason = "closed"
	}
	extID := m.teardownSession(as, reason, true)
	return true, extID
}

// CloseSessionByCommand handles `session.close` frames for either a specific session/task
// or bulk idle cleanup across the host.
func (m *Manager) CloseSessionByCommand(cmd protocol.SessionCloseCommand) (map[string]any, error) {
	reason := strings.TrimSpace(cmd.Reason)
	if reason == "" {
		if cmd.IdleOnly {
			reason = "idle_cleanup"
		} else {
			reason = "user_requested"
		}
	}

	if cmd.IdleOnly {
		var toClose []*activeSession
		skippedBusy := 0
		m.mu.Lock()
		for id, as := range m.sessions {
			if cmd.Harness != "" && as.harness != cmd.Harness {
				continue
			}
			if as.isInTurn() || as.pendingApprovalCount() > 0 {
				skippedBusy++
				continue
			}
			toClose = append(toClose, as)
			delete(m.sessions, id)
		}
		m.mu.Unlock()

		releasedIDs := make([]string, 0, len(toClose))
		var wg sync.WaitGroup
		var idMu sync.Mutex
		for _, as := range toClose {
			wg.Add(1)
			go func(sess *activeSession) {
				defer wg.Done()
				m.teardownSession(sess, reason, true)
				idMu.Lock()
				releasedIDs = append(releasedIDs, sess.id)
				idMu.Unlock()
			}(as)
		}
		wg.Wait()
		sort.Strings(releasedIDs)
		return map[string]any{
			"released":           len(releasedIDs) > 0,
			"releasedCount":      len(releasedIDs),
			"releasedSessionIds": releasedIDs,
			"skippedBusyCount":   skippedBusy,
		}, nil
	}

	targetSessionID := strings.TrimSpace(cmd.SessionID)
	targetTaskID := strings.TrimSpace(cmd.TaskID)
	if targetSessionID == "" && targetTaskID == "" {
		return nil, errors.New("sessionId, taskId, or idleOnly is required")
	}

	var matched []*activeSession
	m.mu.Lock()
	if targetSessionID != "" {
		if as, ok := m.sessions[targetSessionID]; ok {
			matched = append(matched, as)
		}
	} else if targetTaskID != "" {
		// Only match by taskId when no explicit sessionId was requested; otherwise an
		// idempotent second close of an already-closed sessionId would wipe sibling
		// parallel workers sharing the same task worktree!
		for _, as := range m.sessions {
			if as.taskID == targetTaskID {
				matched = append(matched, as)
			}
		}
	}
	if reason == "user_requested" {
		for _, as := range matched {
			if as.isInTurn() {
				m.mu.Unlock()
				return nil, errors.New("session is currently running a turn; interrupt it first before releasing lock")
			}
		}
	}
	for _, as := range matched {
		delete(m.sessions, as.id)
	}
	m.mu.Unlock()

	if len(matched) == 0 {
		return map[string]any{
			"released":           false,
			"alreadyClosed":      true,
			"releasedCount":      0,
			"releasedSessionIds": []string{},
		}, nil
	}

	releasedIDs := make([]string, 0, len(matched))
	var wg sync.WaitGroup
	var idMu sync.Mutex
	for _, as := range matched {
		wg.Add(1)
		go func(sess *activeSession) {
			defer wg.Done()
			m.teardownSession(sess, reason, true)
			idMu.Lock()
			releasedIDs = append(releasedIDs, sess.id)
			idMu.Unlock()
		}(as)
	}
	wg.Wait()
	sort.Strings(releasedIDs)
	return map[string]any{
		"released":           true,
		"releasedCount":      len(releasedIDs),
		"releasedSessionIds": releasedIDs,
	}, nil
}

func (m *Manager) CloseAll() {
	m.mu.Lock()
	all := make([]*activeSession, 0, len(m.sessions))
	for id, as := range m.sessions {
		all = append(all, as)
		delete(m.sessions, id)
	}
	m.mu.Unlock()

	var wg sync.WaitGroup
	for _, as := range all {
		wg.Add(1)
		go func(sess *activeSession) {
			defer wg.Done()
			m.teardownSession(sess, "host_shutdown", false)
		}(as)
	}
	wg.Wait()
}

func (m *Manager) PollAllQuotas(ctx context.Context, cwd string) []protocol.QuotaSnapshotItem {
	m.mu.RLock()
	list := make([]Adapter, 0, len(m.adapters))
	for _, a := range m.adapters {
		list = append(list, a)
	}
	m.mu.RUnlock()

	var out []protocol.QuotaSnapshotItem
	for _, a := range list {
		if items, err := a.PollQuota(ctx, cwd); err == nil {
			out = append(out, items...)
		}
	}
	return out
}

// ListAllModels probes registered CLI adapters concurrently for live model catalogs,
// caching full-host scans for 5 minutes unless force=true and deduplicating concurrent
// full-host probes (e.g. startup models.report + Cloud onHostOnline models.poll).
func (m *Manager) ListAllModels(
	ctx context.Context,
	cwd string,
	filterHarness protocol.HarnessKind,
	force bool,
) []protocol.HarnessModelCatalog {
	readCached := func() ([]protocol.HarnessModelCatalog, bool) {
		m.catalogMu.RLock()
		defer m.catalogMu.RUnlock()
		if len(m.cachedCatalogs) > 0 && time.Since(m.lastCatalogProbe) < 5*time.Minute {
			cp := make([]protocol.HarnessModelCatalog, len(m.cachedCatalogs))
			copy(cp, m.cachedCatalogs)
			return cp, true
		}
		return nil, false
	}

	if filterHarness == "" {
		if !force {
			if cp, ok := readCached(); ok {
				return cp
			}
		}
		m.catalogProbeMu.Lock()
		defer m.catalogProbeMu.Unlock()
		if !force {
			if cp, ok := readCached(); ok {
				return cp
			}
		}
	}

	m.mu.RLock()
	list := make([]Adapter, 0, len(m.adapters))
	for kind, a := range m.adapters {
		if filterHarness != "" && kind != filterHarness {
			continue
		}
		list = append(list, a)
	}
	m.mu.RUnlock()

	sort.Slice(list, func(i, j int) bool {
		return string(list[i].Kind()) < string(list[j].Kind())
	})

	m.catalogMu.Lock()
	m.catalogGeneration++
	generation := m.catalogGeneration
	m.catalogMu.Unlock()

	results := make([]protocol.HarnessModelCatalog, len(list))
	var wg sync.WaitGroup
	for idx, adapter := range list {
		wg.Add(1)
		go func(i int, a Adapter) {
			defer wg.Done()
			nowISO := time.Now().UTC().Format(time.RFC3339)
			pCtx, cancel := context.WithTimeout(ctx, 35*time.Second)
			defer cancel()

			models, err := a.ListModels(pCtx, cwd)
			if err != nil {
				errStr := err.Error()
				notInstalled := errors.Is(err, exec.ErrNotFound) ||
					strings.Contains(strings.ToLower(errStr), "not found") ||
					strings.Contains(strings.ToLower(errStr), "executable file not found")
				src := "error"
				if notInstalled {
					src = "not_installed"
					errStr = ""
				}
				results[i] = protocol.HarnessModelCatalog{
					Harness:   a.Kind(),
					Installed: !notInstalled,
					Source:    src,
					Models:    []protocol.ModelCatalogEntry{},
					Error:     errStr,
					ProbedAt:  nowISO,
				}
				return
			}

			entries := make([]protocol.ModelCatalogEntry, 0, len(models))
			defaultModel := ""
			defaultEffort := ""
			for _, item := range models {
				if strings.TrimSpace(item.ID) == "" || strings.HasPrefix(strings.ToLower(item.ID), "custom:") {
					continue
				}
				if item.IsDefault && defaultModel == "" {
					defaultModel = item.ID
					defaultEffort = item.DefaultEffort
				}
				entries = append(entries, protocol.ModelCatalogEntry{
					ID:                 item.ID,
					DisplayName:        item.DisplayName,
					Provider:           item.Provider,
					Description:        item.Description,
					Efforts:            item.Efforts,
					DefaultEffort:      item.DefaultEffort,
					SupportsImageInput: item.SupportsImageInput,
					IsDefault:          item.IsDefault,
				})
			}
			if defaultModel == "" && len(entries) > 0 {
				defaultModel = entries[0].ID
				defaultEffort = entries[0].DefaultEffort
			}
			src := "live_rpc"
			if a.Kind() == protocol.HarnessKindClaude {
				src = "local_config"
			}
			results[i] = protocol.HarnessModelCatalog{
				Harness:       a.Kind(),
				Installed:     true,
				Authenticated: len(entries) > 0,
				Source:        src,
				DefaultModel:  defaultModel,
				DefaultEffort: defaultEffort,
				Models:        entries,
				ProbedAt:      nowISO,
			}
		}(idx, adapter)
	}
	wg.Wait()

	if ctx.Err() != nil {
		return results
	}

	// Full and filtered probes may overlap. Reconcile against the current cache
	// under the lock so even a late full report returns the newer harness entry.
	m.catalogMu.Lock()
	defer m.catalogMu.Unlock()
	if m.catalogApplied == nil {
		m.catalogApplied = make(map[protocol.HarnessKind]uint64)
	}
	for i, cat := range results {
		idx := sort.Search(len(m.cachedCatalogs), func(j int) bool {
			return m.cachedCatalogs[j].Harness >= cat.Harness
		})
		if idx < len(m.cachedCatalogs) && m.cachedCatalogs[idx].Harness == cat.Harness {
			current := m.cachedCatalogs[idx]
			if m.catalogApplied[cat.Harness] > generation {
				results[i] = current
				continue
			}
			if cat.Installed && len(cat.Models) == 0 && len(current.Models) > 0 {
				current.Error = cat.Error
				current.ProbedAt = cat.ProbedAt
				results[i] = current
			}
			m.cachedCatalogs[idx] = results[i]
		} else {
			m.cachedCatalogs = append(m.cachedCatalogs, protocol.HarnessModelCatalog{})
			copy(m.cachedCatalogs[idx+1:], m.cachedCatalogs[idx:])
			m.cachedCatalogs[idx] = cat
		}
		m.catalogApplied[cat.Harness] = generation
	}
	// A partial repair must never extend the TTL of unrelated harnesses.
	if filterHarness == "" {
		m.lastCatalogProbe = time.Now()
	}
	return results
}

var errForbiddenWorkspace = errors.New("WORKSPACE_PATH_FORBIDDEN: invalid, protected or redirected workspace")

func protectedWorkspaceName(name string) bool {
	name = strings.ToLower(strings.TrimSpace(name))
	switch name {
	case ".git", ".ssh", ".aws", ".azure", ".kube", ".gnupg", ".gnupg2", ".docker",
		".codex", ".claude", ".factory", ".gemini", ".antigravity", ".dsh", ".cc-agent",
		".config", ".pki", ".cert", ".certs", ".password-store", ".op", ".1password", ".vault",
		".cursor", ".windsurf", ".continue", ".aider", ".mozilla", ".thunderbird", ".gcloud",
		".vercel", ".netlify", ".cloudflare", ".supabase", ".wrangler", ".heroku", ".ngrok",
		".bitcoin", ".ethereum", ".solana", "keyrings", "keystore", "kwalletd",
		"credentials", "secrets", ".env", ".git-credentials", ".npmrc", ".netrc",
		"id_rsa", "id_ed25519", "auth.json", "secrets.json", "secrets.yml", "secrets.yaml":
		return true
	}
	switch filepath.Ext(name) {
	case ".pem", ".key", ".p12", ".pfx", ".kdbx", ".keystore", ".kubeconfig":
		return true
	}
	return strings.HasPrefix(name, ".env.") || strings.ContainsAny(name, ":\\") ||
		(runtime.GOOS == "windows" && strings.HasSuffix(name, "."))
}

// session.start supplies only the chosen directory. An inferred Git root could
// already belong to the link's target, so require every component to stay put.
func checkSessionWorkspace(worktreePath string) error {
	clean := filepath.Clean(worktreePath)
	if !filepath.IsAbs(clean) || filepath.Dir(clean) == clean || len(filepath.VolumeName(clean)) > 2 {
		return errForbiddenWorkspace
	}
	for _, part := range strings.Split(filepath.ToSlash(worktreePath), "/") {
		if part == ".." {
			return errForbiddenWorkspace
		}
	}
	real, err := filepath.EvalSymlinks(clean)
	darwinSystemAlias := runtime.GOOS == "darwin" &&
		(strings.HasPrefix(clean, "/var/") || strings.HasPrefix(clean, "/tmp/")) &&
		real == "/private"+clean
	if err != nil || (real != clean && !darwinSystemAlias && !(runtime.GOOS == "windows" && strings.EqualFold(real, clean))) {
		return errForbiddenWorkspace
	}
	for dir := real; filepath.Dir(dir) != dir; dir = filepath.Dir(dir) {
		info, err := os.Lstat(dir)
		if err != nil || !info.IsDir() || info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 ||
			protectedWorkspaceName(filepath.Base(dir)) {
			return errForbiddenWorkspace
		}
		if strings.EqualFold(filepath.Base(dir), "AppData") {
			rel, err := filepath.Rel(filepath.Join(dir, "Local", "Temp"), real)
			if err != nil || !filepath.IsLocal(rel) || rel == "." {
				return errForbiddenWorkspace
			}
		}
	}
	// Missing scratch components may be created later. Never follow existing ones.
	dir := real
	for _, name := range []string{".agents", "task", "attachments"} {
		dir = filepath.Join(dir, name)
		info, err := os.Lstat(dir)
		if errors.Is(err, os.ErrNotExist) {
			break
		}
		if err != nil || !info.IsDir() || info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
			return errForbiddenWorkspace
		}
	}
	return nil
}

func checkSkillDestinations(worktreePath string) error {
	if err := checkSessionWorkspace(worktreePath); err != nil {
		return err
	}
	dir := filepath.Join(worktreePath, ".agents", "task", "skills")
	return filepath.WalkDir(dir, func(_ string, entry fs.DirEntry, err error) error {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil || entry.Type()&(os.ModeSymlink|os.ModeIrregular) != 0 || protectedWorkspaceName(entry.Name()) {
			return errForbiddenWorkspace
		}
		return nil
	})
}

func stageAttachments(worktreePath string, items []protocol.AttachmentPayload) ([]StagedFile, error) {
	if err := checkSessionWorkspace(worktreePath); err != nil {
		return nil, err
	}
	if len(items) == 0 {
		return nil, nil
	}
	root, err := os.OpenRoot(worktreePath)
	if err != nil {
		return nil, errForbiddenWorkspace
	}
	defer root.Close()
	dir := filepath.Join(".agents", "task", "attachments")
	out := make([]StagedFile, 0, len(items))
	for i, item := range items {
		safeName := filepath.Base(strings.ReplaceAll(item.Name, "\\", "/"))
		if safeName == "" || safeName == "." || safeName == ".." {
			safeName = fmt.Sprintf("attachment-%d.bin", i+1)
		}
		if protectedWorkspaceName(safeName) || !filepath.IsLocal(safeName) {
			return nil, errForbiddenWorkspace
		}
		target := filepath.Join(dir, safeName)
		info, err := root.Lstat(target)
		if !errors.Is(err, os.ErrNotExist) && (err != nil || !info.Mode().IsRegular()) {
			return nil, errForbiddenWorkspace
		}
		out = append(out, StagedFile{
			Name:     safeName,
			MimeType: item.MimeType,
			Path:     filepath.Join(worktreePath, target),
		})
	}
	for _, subdir := range []string{".agents", filepath.Join(".agents", "task"), dir} {
		if err := root.Mkdir(subdir, 0o755); err != nil && !errors.Is(err, os.ErrExist) {
			return nil, errForbiddenWorkspace
		}
	}
	for i, item := range items {
		raw, err := base64.StdEncoding.DecodeString(item.DataBase64)
		if err != nil {
			return nil, fmt.Errorf("decode attachment %s: %w", item.Name, err)
		}
		file, err := root.OpenFile(filepath.Join(dir, out[i].Name), os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
		if err != nil {
			return nil, errForbiddenWorkspace
		}
		_, writeErr := file.Write(raw)
		if err := file.Close(); writeErr != nil || err != nil {
			return nil, errors.Join(writeErr, err)
		}
	}
	return out, nil
}

func defaultPolicyEvaluator(
	level protocol.PermissionLevel,
	_ string,
	_ []string,
	_ string,
	commandText string,
	_ string,
) PolicyDecision {
	if commandText != "" {
		if dec := guard.CheckCommand(commandText); !dec.Allowed {
			return PolicyDecision{Action: "deny", Category: "power_guard", Reason: dec.Reason}
		}
	}
	switch level {
	case protocol.PermissionLevelReadOnly:
		return PolicyDecision{Action: "deny", Category: "read_only", Reason: "blocked in read_only permission mode"}
	case protocol.PermissionLevelFullAuto:
		return PolicyDecision{Action: "allow", Category: "full_auto"}
	default:
		return PolicyDecision{Action: "ask", Category: "tool_permission", Reason: "requires user approval"}
	}
}

var ErrNotSupported = errors.New("operation not supported by adapter")
