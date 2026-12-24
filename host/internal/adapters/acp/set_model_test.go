package acp

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"cc-agent/host/internal/adapters"
	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/rpc"
)

func TestStartSessionCallsSetModelAndRefusesCustomChannelFallback(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed")
	}

	dir := t.TempDir()
	logPath := filepath.Join(dir, "rpc.log")
	scriptPath := filepath.Join(dir, "mock-acp.mjs")
	script := `
import fs from 'node:fs';
import readline from 'node:readline';

const mode = process.env.MOCK_ACP_MODE || 'ok';
const logPath = process.env.MOCK_ACP_LOG;
const rl = readline.createInterface({ input: process.stdin });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (logPath) {
    fs.appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + '\n');
  }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_ses_1' } }) + '\n');
  } else if (msg.method === 'session/set_model') {
    if (mode === 'reject_model') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Model not recognized' } }) + '\n');
    } else if (mode === 'method_not_found') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } }) + '\n');
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
    }
  }
});
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// 1. Custom channel succeeds only after calling session/set_model with custom:qwen4
	customCh := &protocol.RuntimeChannelConfig{
		ChannelId:    "ch_qwen",
		Name:         "qwen",
		WireProtocol: protocol.ChannelWireProtocolOpenaiResponses,
		BaseUrl:      "https://example.invalid/v1",
	}
	ses, err := StartSession(ctx, Config{
		Harness:     protocol.HarnessKindDroid,
		Binary:      nodeBin,
		Args:        []string{scriptPath},
		Model:       "custom:qwen4-heretic-ud-iq4-xs-v2",
		InitTimeout: 5 * time.Second,
		Env:         rpc.EnvOverrides{Set: map[string]string{"MOCK_ACP_MODE": "ok", "MOCK_ACP_LOG": logPath}},
	}, adapters.StartParams{
		SessionID:    "ses_1",
		TaskID:       "t_1",
		WorktreePath: dir,
		Model:        "qwen4-heretic-ud-iq4-xs-v2",
		Channel:      customCh,
	}, adapters.SessionCallbacks{})
	if err != nil {
		t.Fatalf("expected custom channel StartSession to succeed, got: %v", err)
	}
	_ = ses.Close()

	rawLog, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	logStr := string(rawLog)
	if !strings.Contains(logStr, `"method":"session/set_model"`) || !strings.Contains(logStr, `"modelId":"custom:qwen4-heretic-ud-iq4-xs-v2"`) {
		t.Fatalf("expected session/set_model with custom modelId in RPC log, got:\n%s", logStr)
	}

	// 2. Custom channel MUST fail loudly if session/set_model fails (never silently fall back to Factory Opus 5)
	_, err = StartSession(ctx, Config{
		Harness:     protocol.HarnessKindDroid,
		Binary:      nodeBin,
		Args:        []string{scriptPath},
		Model:       "custom:qwen4-heretic-ud-iq4-xs-v2",
		InitTimeout: 5 * time.Second,
		Env:         rpc.EnvOverrides{Set: map[string]string{"MOCK_ACP_MODE": "reject_model"}},
	}, adapters.StartParams{
		SessionID:    "ses_2",
		TaskID:       "t_2",
		WorktreePath: dir,
		Model:        "qwen4-heretic-ud-iq4-xs-v2",
		Channel:      customCh,
	}, adapters.SessionCallbacks{})
	if err == nil || !strings.Contains(err.Error(), "refusing silent fallback") {
		t.Fatalf("expected custom channel StartSession to fail loudly on set_model error, got: %v", err)
	}

	// 3. Official ACP server without session/set_model (-32601 Method not found) is tolerated gracefully
	ses3, err := StartSession(ctx, Config{
		Harness:     protocol.HarnessKindAntigravity,
		Binary:      nodeBin,
		Args:        []string{scriptPath},
		Model:       "gemini-3-pro",
		InitTimeout: 5 * time.Second,
		Env:         rpc.EnvOverrides{Set: map[string]string{"MOCK_ACP_MODE": "method_not_found"}},
	}, adapters.StartParams{
		SessionID:    "ses_3",
		TaskID:       "t_3",
		WorktreePath: dir,
		Model:        "gemini-3-pro",
	}, adapters.SessionCallbacks{})
	if err != nil {
		t.Fatalf("expected official ACP without session/set_model to succeed, got: %v", err)
	}
	_ = ses3.Close()
}

func TestStartSessionResolvesAntigravityAvailableModelsAndSetModelSuffixFallback(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed")
	}

	dir := t.TempDir()
	logPath := filepath.Join(dir, "rpc.log")
	scriptPath := filepath.Join(dir, "mock-agy-legacy-acp.mjs")
	script := `
import fs from 'node:fs';
import readline from 'node:readline';

const mode = process.env.MOCK_AGY_MODE || 'available_models';
const logPath = process.env.MOCK_ACP_LOG;
const accepted = new Set(['gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-5-nova-xhigh']);
const rl = readline.createInterface({ input: process.stdin });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (logPath) {
    fs.appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + '\n');
  }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n');
  } else if (msg.method === 'session/new') {
    const result = mode === 'available_models'
      ? {
          sessionId: 'agy_legacy_1',
          models: {
            currentModelId: 'gemini-4-neon-high',
            availableModels: [
              { modelId: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
              { modelId: 'gemini-4-neon-xhigh', name: 'Gemini Neon (XHigh)' },
            ],
          },
        }
      : { sessionId: 'agy_legacy_1' };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
  } else if (msg.method === 'session/load') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
  } else if (msg.method === 'session/set_model') {
    const mid = msg.params?.modelId || '';
    if (accepted.has(mid)) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Unknown model ID: ' + mid } }) + '\n');
    }
  }
});
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// 1. Legacy session/new returning models.availableModels (no configOptions) matches bare gemini-4-neon + xhigh -> gemini-4-neon-xhigh on first call
	ses1, err := StartSession(ctx, Config{
		Harness:          protocol.HarnessKindAntigravity,
		Binary:           nodeBin,
		Args:             []string{scriptPath},
		Model:            "gemini-4-neon",
		UseConfigOptions: true,
		InitTimeout:      5 * time.Second,
		Env:              rpc.EnvOverrides{Set: map[string]string{"MOCK_AGY_MODE": "available_models", "MOCK_ACP_LOG": logPath}},
	}, adapters.StartParams{
		SessionID:    "ses_agy_av",
		TaskID:       "t_agy_av",
		WorktreePath: dir,
		Model:        "gemini-4-neon",
		Effort:       "xhigh",
	}, adapters.SessionCallbacks{})
	if err != nil {
		t.Fatalf("expected availableModels resolution to succeed, got: %v", err)
	}
	_ = ses1.Close()

	rawLog, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(rawLog), `"modelId":"gemini-4-neon-xhigh"`) {
		t.Fatalf("expected session/set_model with gemini-4-neon-xhigh, got:\n%s", string(rawLog))
	}

	// 2. session/load returning empty {} recovers from -32602 Unknown model ID for bare future model by retrying effort-suffixed ID
	ses2, err := StartSession(ctx, Config{
		Harness:          protocol.HarnessKindAntigravity,
		Binary:           nodeBin,
		Args:             []string{scriptPath},
		Model:            "gemini-5-nova",
		UseConfigOptions: true,
		InitTimeout:      5 * time.Second,
		Env:              rpc.EnvOverrides{Set: map[string]string{"MOCK_AGY_MODE": "empty", "MOCK_ACP_LOG": logPath}},
	}, adapters.StartParams{
		SessionID:      "ses_agy_load",
		TaskID:         "t_agy_load",
		WorktreePath:   dir,
		ResumeThreadID: "agy_prev_thread",
		Model:          "gemini-5-nova",
		Effort:         "xhigh",
	}, adapters.SessionCallbacks{})
	if err != nil {
		t.Fatalf("expected session/load effort-suffix fallback to succeed, got: %v", err)
	}
	_ = ses2.Close()

	rawLog2, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(rawLog2), `"modelId":"gemini-5-nova-xhigh"`) {
		t.Fatalf("expected fallback session/set_model with gemini-5-nova-xhigh, got:\n%s", string(rawLog2))
	}
}
