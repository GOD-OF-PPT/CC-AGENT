package adapters

import (
	"context"

	"cc-agent/host/internal/protocol"
)

type ModelInfo struct {
	ID                 string   `json:"id"`
	DisplayName        string   `json:"displayName,omitempty"`
	Provider           string   `json:"provider,omitempty"`
	Description        string   `json:"description,omitempty"`
	Efforts            []string `json:"efforts,omitempty"`
	DefaultEffort      string   `json:"defaultEffort,omitempty"`
	SupportsImageInput bool     `json:"supportsImageInput,omitempty"`
	IsDefault          bool     `json:"isDefault,omitempty"`
}

type StagedFile struct {
	Name     string
	MimeType string
	Path     string
}

type ApprovalRequest struct {
	RPCRequestID string
	Category     string
	Title        string
	CommandText  string
	FilePath     string
	RawInput     any
}

type ApprovalResolution struct {
	Decision protocol.ApprovalDecisionKind
	Note     string
}

type PolicyDecision struct {
	Action   string // "allow" | "deny" | "ask"
	Category string
	Reason   string
}

type PolicyEvaluator func(
	level protocol.PermissionLevel,
	worktreeRoot string,
	safeCommands []string,
	toolName string,
	commandText string,
	targetPath string,
) PolicyDecision

type EventEmitter func(sessionID, taskID string, eventType protocol.UnifiedEventType, payload any)

type StartParams struct {
	SessionID         string
	TaskID            string
	WorktreePath      string
	Model             string
	Effort            string
	PermissionLevel   protocol.PermissionLevel
	CollaborationMode string
	SafeCommands      []string
	ResumeThreadID    string
	InitialPrompt     string
	StagedFiles       []StagedFile
	Channel           *protocol.RuntimeChannelConfig
}

type SessionCallbacks struct {
	Emit               EventEmitter
	OnCommandOutput    func(delta protocol.CommandOutputDeltaPayload)
	EvaluatePolicy     PolicyEvaluator
	RequestApproval    func(ctx context.Context, req ApprovalRequest) (ApprovalResolution, error)
	OnApprovalResolved func(rpcRequestID string)
	OnQuotaUpdate      func(item protocol.QuotaSnapshotItem)
	OnTurnStarted      func()
	OnTurnFinished     func()
}

type SessionHandle interface {
	Send(ctx context.Context, prompt string, files []StagedFile) error
	Interrupt(ctx context.Context) error
	SetModel(model, effort string) error
	SetPermission(level protocol.PermissionLevel) error
	ExternalThreadID() string
	Close() error
}

// SteerableHandle is an optional interface implemented by harnesses (e.g. Codex app-server)
// that support injecting mid-turn steering input without tearing down the process.
type SteerableHandle interface {
	Steer(ctx context.Context, prompt string, files []StagedFile) error
}

// CollaborationModeHandle is an optional interface for harnesses (e.g. Codex app-server)
// supporting native turn collaboration modes ("plan" | "default").
type CollaborationModeHandle interface {
	SetCollaborationMode(mode string)
}

// ChannelSetModelHandle is an optional interface for adapters that refresh channel-scoped
// runtime settings / slot env vars when switching models inside the same custom channel.
type ChannelSetModelHandle interface {
	SetModelWithChannel(model, effort string, ch *protocol.RuntimeChannelConfig) error
}

type Adapter interface {
	Kind() protocol.HarnessKind
	StartSession(ctx context.Context, params StartParams, cb SessionCallbacks) (SessionHandle, error)
	ListModels(ctx context.Context, cwd string) ([]ModelInfo, error)
	PollQuota(ctx context.Context, cwd string) ([]protocol.QuotaSnapshotItem, error)
}
