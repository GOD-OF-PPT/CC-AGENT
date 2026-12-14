package sysinfo

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/rpc"
)

type cliSpec struct {
	kind        protocol.HarnessKind
	binName     string
	envOverride string
	credRel     string
}

var defaultCLISpecs = []cliSpec{
	{kind: protocol.HarnessKindCodex, binName: "codex", envOverride: "CC_BIN_CODEX", credRel: ".codex"},
	{kind: protocol.HarnessKindClaude, binName: "claude", envOverride: "CC_BIN_CLAUDE", credRel: ".claude"},
	{kind: protocol.HarnessKindDroid, binName: "droid", envOverride: "CC_BIN_DROID", credRel: ".factory"},
	{kind: protocol.HarnessKindAntigravity, binName: "agy", envOverride: "CC_BIN_AGY", credRel: ".gemini"},
	{kind: protocol.HarnessKindDsh, binName: "dsh", envOverride: "CC_BIN_DSH", credRel: ".dsh"},
}

// CapabilitiesForHarness declares each CLI adapter's genuine runtime capabilities
// so Cloud orchestrators and Web UI read capabilities instead of hardcoding harness names.
func CapabilitiesForHarness(kind protocol.HarnessKind) *protocol.HarnessCapabilities {
	allPerms := []protocol.PermissionLevel{
		protocol.PermissionLevelReadOnly,
		protocol.PermissionLevelApproveWrites,
		protocol.PermissionLevelAutoInWorktree,
		protocol.PermissionLevelFullAuto,
	}
	switch kind {
	case protocol.HarnessKindCodex:
		return &protocol.HarnessCapabilities{
			NativeResume:         true,
			ActiveSteer:          true,
			ConversationRollback: true,
			PermissionModes:      allPerms,
			SlashDiscovery:       true,
		}
	case protocol.HarnessKindClaude:
		return &protocol.HarnessCapabilities{
			NativeResume:         true,
			ActiveSteer:          false,
			ConversationRollback: false,
			PermissionModes:      allPerms,
			SlashDiscovery:       true,
		}
	case protocol.HarnessKindDroid:
		return &protocol.HarnessCapabilities{
			NativeResume:         true,
			ActiveSteer:          false,
			ConversationRollback: false,
			PermissionModes:      allPerms,
			SlashDiscovery:       true,
		}
	case protocol.HarnessKindAntigravity:
		return &protocol.HarnessCapabilities{
			NativeResume:         true,
			ActiveSteer:          false,
			ConversationRollback: false,
			PermissionModes: []protocol.PermissionLevel{
				protocol.PermissionLevelApproveWrites,
				protocol.PermissionLevelAutoInWorktree,
				protocol.PermissionLevelFullAuto,
			},
			SlashDiscovery: false,
		}
	case protocol.HarnessKindDsh:
		return &protocol.HarnessCapabilities{
			NativeResume:         true,
			ActiveSteer:          false,
			ConversationRollback: false,
			PermissionModes:      allPerms,
			SlashDiscovery:       true,
		}
	default:
		return nil
	}
}

// ProbeCLIs checks for installed coding CLI tools and their credential directories
// without reading or transmitting any secret material.
func ProbeCLIs() []protocol.CLIProbeInfo {
	home, _ := os.UserHomeDir()
	out := make([]protocol.CLIProbeInfo, 0, len(defaultCLISpecs))

	for _, spec := range defaultCLISpecs {
		info := protocol.CLIProbeInfo{
			Kind:         spec.kind,
			Capabilities: CapabilitiesForHarness(spec.kind),
		}
		if spec.kind == protocol.HarnessKindDsh {
			if dshHome := strings.TrimSpace(os.Getenv("DSH_HOME")); dshHome != "" {
				info.CredentialDir = dshHome
				if st, err := os.Stat(dshHome); err == nil && st.IsDir() {
					info.CredentialPresent = true
				}
			}
		}
		if info.CredentialDir == "" && home != "" && spec.credRel != "" {
			credDir := filepath.Join(home, spec.credRel)
			info.CredentialDir = credDir
			if st, err := os.Stat(credDir); err == nil && st.IsDir() {
				info.CredentialPresent = true
			}
		}

		binPath, err := rpc.ResolveBinary(spec.envOverride, spec.binName)
		if err == nil && binPath != "" {
			info.Installed = true
			info.BinaryPath = binPath
			info.Version = readCLIVersion(binPath)
		}
		out = append(out, info)
	}
	return out
}

func readCLIVersion(binPath string) string {
	ctx, cancel := context.WithTimeout(context.Background(), 5000*time.Millisecond)
	defer cancel()

	cmd := exec.CommandContext(ctx, binPath, "--version")
	// Avoid Claude nested-session guard during probe
	env := make([]string, 0, len(os.Environ()))
	for _, kv := range os.Environ() {
		if strings.HasPrefix(kv, "CLAUDECODE=") || strings.HasPrefix(kv, "CLAUDE_CODE_ENTRYPOINT=") {
			continue
		}
		env = append(env, kv)
	}
	cmd.Env = env

	raw, err := cmd.Output()
	if err != nil {
		return ""
	}
	line := strings.TrimSpace(string(raw))
	if idx := strings.IndexByte(line, '\n'); idx >= 0 {
		line = strings.TrimSpace(line[:idx])
	}
	if len(line) > 120 {
		line = line[:120]
	}
	return line
}

func CollectMetrics(cloneRoot string, activeSessions, activePtys int, awakeInhibited bool) protocol.HostMetrics {
	var mem runtime.MemStats
	runtime.ReadMemStats(&mem)

	probePath := cloneRoot
	if probePath == "" {
		probePath, _ = os.Getwd()
	}
	if _, err := os.Stat(probePath); err != nil {
		probePath, _ = os.UserHomeDir()
	}
	if probePath == "" {
		probePath = "."
	}

	return protocol.HostMetrics{
		CPUPercent:     float64(runtime.NumGoroutine()) / float64(max(1, runtime.NumCPU())) * 2.5,
		MemUsedBytes:   int64(mem.Alloc),
		MemTotalBytes:  int64(mem.Sys),
		DiskFreeBytes:  diskFreeBytes(probePath),
		ActiveSessions: int64(activeSessions),
		ActivePtys:     int64(activePtys),
		AwakeInhibited: awakeInhibited,
	}
}
