package adapters

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"cc-agent/host/internal/guard"
	"cc-agent/host/internal/power"
	"cc-agent/host/internal/protocol"
)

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
}

// Manager coordinates all coding CLI adapters, power sleep inhibition,
// attachment staging, and suspended approval channels.
type Manager struct {
	mu        sync.RWMutex
	adapters  map[protocol.HarnessKind]Adapter
	sessions  map[string]*activeSession
	inhibitor *power.Inhibitor
	emit      EventEmitter
	onQuota   func(item protocol.QuotaSnapshotItem)
	policyFn  PolicyEvaluator
}

func NewManager(
	inhibitor *power.Inhibitor,
	emit EventEmitter,
	onQuota func(item protocol.QuotaSnapshotItem),
) *Manager {
	return &Manager{
		adapters:  make(map[protocol.HarnessKind]Adapter),
		sessions:  make(map[string]*activeSession),
		inhibitor: inhibitor,
		emit:      emit,
		onQuota:   onQuota,
		policyFn:  defaultPolicyEvaluator,
	}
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

func (m *Manager) ActiveCount() int {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return len(m.sessions)
}

func (m *Manager) StartSession(cmd protocol.SessionStartCommand) (map[string]any, error) {
	m.mu.RLock()
	adapter, ok := m.adapters[cmd.Harness]
	policyFn := m.policyFn
	m.mu.RUnlock()
	if !ok {
		return nil, fmt.Errorf("adapter %q is not registered", cmd.Harness)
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
		Emit:           m.emit,
		EvaluatePolicy: policyFn,
		OnQuotaUpdate: func(item protocol.QuotaSnapshotItem) {
			if m.onQuota != nil {
				m.onQuota(item)
			}
		},
		OnTurnStarted: func() {
			if m.inhibitor != nil {
				_ = m.inhibitor.Acquire()
			}
		},
		OnTurnFinished: func() {
			if m.inhibitor != nil {
				_ = m.inhibitor.Release()
			}
		},
		RequestApproval: func(ctx context.Context, req ApprovalRequest) (ApprovalResolution, error) {
			pa := &pendingApproval{ch: make(chan ApprovalResolution, 1)}
			as.approvalMu.Lock()
			as.approvals[req.RPCRequestID] = pa
			as.approvalMu.Unlock()

			defer func() {
				as.approvalMu.Lock()
				delete(as.approvals, req.RPCRequestID)
				as.approvalMu.Unlock()
			}()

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
				return ApprovalResolution{Decision: protocol.ApprovalDecisionKindDeny, Note: "session cancelled"}, ctx.Err()
			}
		},
	}

	handle, err := adapter.StartSession(sessCtx, StartParams{
		SessionID:       cmd.SessionID,
		TaskID:          cmd.TaskID,
		WorktreePath:    cmd.WorktreePath,
		Model:           cmd.Model,
		Effort:          cmd.Effort,
		PermissionLevel: cmd.PermissionLevel,
		SafeCommands:    cmd.SafeCommands,
		ResumeThreadID:  cmd.ResumeThreadId,
		InitialPrompt:   cmd.InitialPrompt,
		StagedFiles:     staged,
	}, cb)
	if err != nil {
		cancel()
		return nil, err
	}
	as.handle = handle

	m.mu.Lock()
	if prev, exists := m.sessions[cmd.SessionID]; exists {
		prev.cancel()
		_ = prev.handle.Close()
	}
	m.sessions[cmd.SessionID] = as
	m.mu.Unlock()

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
	staged, err := stageAttachments(as.worktree, cmd.Attachments)
	if err != nil {
		return err
	}
	return as.handle.Send(context.Background(), cmd.Prompt, staged)
}

func (m *Manager) Interrupt(cmd protocol.SessionInterruptCommand) error {
	m.mu.RLock()
	as, ok := m.sessions[cmd.SessionID]
	m.mu.RUnlock()
	if !ok {
		return nil
	}
	return as.handle.Interrupt(context.Background())
}

func (m *Manager) ResolveApproval(cmd protocol.ApprovalDecisionCommand) error {
	m.mu.RLock()
	as, ok := m.sessions[cmd.SessionID]
	m.mu.RUnlock()
	if !ok {
		return fmt.Errorf("session %s not active", cmd.SessionID)
	}
	as.approvalMu.Lock()
	pa, found := as.approvals[cmd.RpcRequestId]
	as.approvalMu.Unlock()
	if !found {
		return fmt.Errorf("approval request %s not pending", cmd.RpcRequestId)
	}
	select {
	case pa.ch <- ApprovalResolution{Decision: cmd.Decision, Note: cmd.Note}:
	default:
	}
	return nil
}

func (m *Manager) CloseSession(sessionID string) {
	m.mu.Lock()
	as, ok := m.sessions[sessionID]
	delete(m.sessions, sessionID)
	m.mu.Unlock()
	if ok {
		as.cancel()
		_ = as.handle.Close()
	}
}

func (m *Manager) CloseAll() {
	m.mu.Lock()
	all := make([]*activeSession, 0, len(m.sessions))
	for id, as := range m.sessions {
		all = append(all, as)
		delete(m.sessions, id)
	}
	m.mu.Unlock()
	for _, as := range all {
		as.cancel()
		_ = as.handle.Close()
	}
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

func stageAttachments(worktreePath string, items []protocol.AttachmentPayload) ([]StagedFile, error) {
	if len(items) == 0 {
		return nil, nil
	}
	dir := filepath.Join(worktreePath, ".agents", "task", "attachments")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	out := make([]StagedFile, 0, len(items))
	for i, item := range items {
		raw, err := base64.StdEncoding.DecodeString(item.DataBase64)
		if err != nil {
			return nil, fmt.Errorf("decode attachment %s: %w", item.Name, err)
		}
		safeName := filepath.Base(strings.ReplaceAll(item.Name, "\\", "/"))
		if safeName == "" || safeName == "." || safeName == ".." {
			safeName = fmt.Sprintf("attachment-%d.bin", i+1)
		}
		target := filepath.Join(dir, safeName)
		if err := os.WriteFile(target, raw, 0o600); err != nil {
			return nil, err
		}
		out = append(out, StagedFile{
			Name:     safeName,
			MimeType: item.MimeType,
			Path:     target,
		})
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
