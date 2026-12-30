package adapters

import (
	"context"
	"errors"
	"strings"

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

// MCPBridgeConfig stores host-level parameters used to spawn `cc-host mcp-stdio`
// as a session-scoped MCP server inside coding CLI harnesses (zero global config pollution).
type MCPBridgeConfig struct {
	HostBinary  string
	CloudURL    string
	DeviceToken string
	ConfigPath  string
}

// SessionMCPConfig describes a session-scoped MCP server entry (cc_agent or bridged user MCP).
type SessionMCPConfig struct {
	ServerName string
	Transport  string // "stdio" (default) | "http" | "sse"
	Command    string
	Args       []string
	Env        map[string]string
	URL        string
	Headers    map[string]string
}

// BuildSessionMCP builds a session-scoped `cc_agent` MCP stdio server config with
// taskId/sessionId headers propagated via args/env and zero plaintext token on CLI args.
func BuildSessionMCP(cfg *MCPBridgeConfig, taskID, sessionID string) *SessionMCPConfig {
	if cfg == nil {
		return nil
	}
	bin := strings.TrimSpace(cfg.HostBinary)
	if bin == "" {
		return nil
	}
	cloudURL := strings.TrimRight(strings.TrimSpace(cfg.CloudURL), "/")
	if strings.HasPrefix(cloudURL, "wss://") {
		cloudURL = "https://" + strings.TrimPrefix(cloudURL, "wss://")
	} else if strings.HasPrefix(cloudURL, "ws://") {
		cloudURL = "http://" + strings.TrimPrefix(cloudURL, "ws://")
	}
	token := strings.TrimSpace(cfg.DeviceToken)
	cfgPath := strings.TrimSpace(cfg.ConfigPath)
	if (cloudURL == "" || token == "") && cfgPath == "" {
		return nil
	}

	args := []string{"mcp-stdio"}
	if cfgPath != "" {
		args = append(args, "--config", cfgPath)
	}
	if t := strings.TrimSpace(taskID); t != "" {
		args = append(args, "--task", t)
	}
	if s := strings.TrimSpace(sessionID); s != "" {
		args = append(args, "--session", s)
	}

	env := make(map[string]string, 4)
	if cloudURL != "" {
		env["CC_CLOUD_URL"] = cloudURL
	}
	if token != "" {
		env["CC_HOST_TOKEN"] = token
	}
	if t := strings.TrimSpace(taskID); t != "" {
		env["CC_TASK_ID"] = t
	}
	if s := strings.TrimSpace(sessionID); s != "" {
		env["CC_SESSION_ID"] = s
	}

	return &SessionMCPConfig{
		ServerName: "cc_agent",
		Command:    bin,
		Args:       args,
		Env:        env,
	}
}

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
	MCP               *SessionMCPConfig
	ExtraMCPs         []SessionMCPConfig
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

// NativeSteerableHandle may only inject into an existing turn.
type NativeSteerableHandle interface {
	SteerNative(ctx context.Context, prompt string, files []StagedFile) error
}

var ErrNativeSteerUnconfirmed = errors.New("native steer delivery unconfirmed")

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
