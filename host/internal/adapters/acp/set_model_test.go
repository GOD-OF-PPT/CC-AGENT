package acp

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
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

func TestMatchAvailableModelBridgesBaseAndEffortSuffixedIDs(t *testing.T) {
	sm := ParseSessionModels(json.RawMessage(`{
		"models": {
			"currentModelId": "gemini-4-neon-high",
			"availableModels": [
				{ "modelId": "gemini-4-neon-low" },
				{ "modelId": "gemini-4-neon-medium" },
				{ "modelId": "gemini-4-neon-high" },
				{ "modelId": "gemini-4-neon-xhigh" },
				{ "modelId": "gemini-4-carbon-medium" },
				{ "modelId": "claude-opus-5-5-high" }
			]
		}
	}`))

	if id, cur, ok := MatchAvailableModel(sm, "gemini-4-neon", "high"); !ok || id != "gemini-4-neon-high" || !cur {
		t.Fatalf("expected gemini-4-neon/high -> gemini-4-neon-high (current=true), got id=%q cur=%v ok=%v", id, cur, ok)
	}
	if id, cur, ok := MatchAvailableModel(sm, "gemini-4-neon", "xhigh"); !ok || id != "gemini-4-neon-xhigh" || cur {
		t.Fatalf("expected gemini-4-neon/xhigh -> gemini-4-neon-xhigh (current=false), got id=%q cur=%v ok=%v", id, cur, ok)
	}
	if id, _, ok := MatchAvailableModel(sm, "claude-opus-5-5", "xhigh"); !ok || id != "claude-opus-5-5-high" {
		t.Fatalf("expected claude-opus-5-5/xhigh clamp -> claude-opus-5-5-high, got id=%q ok=%v", id, ok)
	}
	if id, _, ok := MatchAvailableModel(sm, "gemini4-carbon", "medium"); !ok || id != "gemini-4-carbon-medium" {
		t.Fatalf("expected compact gemini4-carbon/medium -> gemini-4-carbon-medium, got id=%q ok=%v", id, ok)
	}
	if _, _, ok := MatchAvailableModel(sm, "gemini-4", "high"); ok {
		t.Fatalf("non-family prefix gemini-4 must not falsely match gemini-4-neon-high")
	}

	bareSM := SessionModels{Available: []string{"gemini-4-neon"}}
	if id, _, ok := MatchAvailableModel(bareSM, "gemini-4-neon-xhigh", "high"); !ok || id != "gemini-4-neon" {
		t.Fatalf("expected reverse suffixed -> bare match, got id=%q ok=%v", id, ok)
	}
}

func TestStartSessionResolvesAGYModelsOnAvailableModelsAndEmptyLoad(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed")
	}

	dir := t.TempDir()
	scriptPath := filepath.Join(dir, "mock-agy-setmodel.mjs")
	script := `
import fs from 'node:fs';
import readline from 'node:readline';

const mode = process.env.MOCK_AGY_MODE || 'available_models';
const logPath = process.env.MOCK_ACP_LOG;
const accepted = new Set(['gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-5-nova-xhigh']);
const rl = readline.createInterface({ input: process.stdin });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (logPath) fs.appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + '\n');
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: {
        sessionId: 'agy_1',
        models: {
          currentModelId: 'gemini-4-neon-high',
          availableModels: [...accepted].map((modelId) => ({ modelId })),
        },
      },
    }) + '\n');
  } else if (msg.method === 'session/load') {
    if (mode === 'load_streamed_config') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', method: 'session/update',
        params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed-history' } } },
      }) + '\n');
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: [
              { id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-carbon', options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-carbon' }] },
              { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'high' }, { value: 'xhigh' }] },
            ],
          },
        },
      }) + '\n');
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
  } else if (msg.method === 'session/set_config_option') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
  } else if (msg.method === 'session/set_model') {
    if (accepted.has(msg.params?.modelId)) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
    } else {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: msg.id,
        error: { code: -32602, message: 'Unknown model ID: ' + msg.params?.modelId },
      }) + '\n');
    }
  } else if (msg.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\n');
  }
});
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// 1. Legacy availableModels-only session/new resolves bare gemini-4-neon + xhigh -> gemini-4-neon-xhigh
	//    and applies live effort change to gemini-4-neon-low without process restart.
	log1 := filepath.Join(dir, "case1.log")
	done1 := make(chan struct{}, 1)
	ses1, err := StartSession(ctx, Config{
		Harness: protocol.HarnessKindAntigravity, Binary: nodeBin, Args: []string{scriptPath},
		Model: "gemini-4-neon", UseConfigOptions: true, InitTimeout: 5 * time.Second,
		Env: rpc.EnvOverrides{Set: map[string]string{"MOCK_AGY_MODE": "available_models", "MOCK_ACP_LOG": log1}},
	}, adapters.StartParams{
		SessionID: "ses_a1", TaskID: "t_a1", WorktreePath: dir, Model: "gemini-4-neon", Effort: "xhigh",
	}, adapters.SessionCallbacks{OnTurnFinished: func() { done1 <- struct{}{} }})
	if err != nil {
		t.Fatalf("case 1 StartSession failed: %v", err)
	}
	_ = ses1.SetModel("gemini-4-neon", "low")
	if err := ses1.Send(ctx, "hi", nil); err != nil {
		t.Fatalf("case 1 Send failed: %v", err)
	}
	<-done1
	_ = ses1.Close()
	raw1, _ := os.ReadFile(log1)
	if !strings.Contains(string(raw1), `"modelId":"gemini-4-neon-xhigh"`) || !strings.Contains(string(raw1), `"modelId":"gemini-4-neon-low"`) {
		t.Fatalf("expected suffixed set_model calls in case 1, got:\n%s", string(raw1))
	}
	if strings.Contains(string(raw1), `"modelId":"gemini-4-neon"`) {
		t.Fatalf("must not send invalid bare gemini-4-neon when availableModels lists suffixed IDs:\n%s", string(raw1))
	}

	// 2. session/load returning {} while streaming config_option_update captures configOptions
	//    and suppresses replayed assistant messages.
	log2 := filepath.Join(dir, "case2.log")
	var mu sync.Mutex
	var replayed []string
	ses2, err := StartSession(ctx, Config{
		Harness: protocol.HarnessKindAntigravity, Binary: nodeBin, Args: []string{scriptPath},
		Model: "gemini-4-neon", UseConfigOptions: true, InitTimeout: 5 * time.Second,
		Env: rpc.EnvOverrides{Set: map[string]string{"MOCK_AGY_MODE": "load_streamed_config", "MOCK_ACP_LOG": log2}},
	}, adapters.StartParams{
		SessionID: "ses_a2", TaskID: "t_a2", WorktreePath: dir, ResumeThreadID: "agy_1", Model: "gemini-4-neon", Effort: "xhigh",
	}, adapters.SessionCallbacks{Emit: func(_ string, _ string, ev protocol.UnifiedEventType, payload any) {
		if ev == protocol.UnifiedEventTypeMessage {
			mu.Lock()
			replayed = append(replayed, "msg")
			mu.Unlock()
		}
	}})
	if err != nil {
		t.Fatalf("case 2 StartSession failed: %v", err)
	}
	_ = ses2.Close()
	raw2, _ := os.ReadFile(log2)
	if !strings.Contains(string(raw2), `"method":"session/set_config_option"`) || strings.Contains(string(raw2), `"method":"session/set_model"`) {
		t.Fatalf("expected streamed configOptions to be applied without falling back to set_model, got:\n%s", string(raw2))
	}
	if len(replayed) != 0 {
		t.Fatalf("expected replayed history messages during session/load to be suppressed, got %d", len(replayed))
	}

	// 3. Exact production failure (t-a853eec8): session/load returns {} with no configOptions or availableModels,
	//    server rejects bare "gemini-4-neon" (-32602 Unknown model ID) and accepts "gemini-4-neon-high"
	//    (and bare future model "gemini-5-nova" + xhigh -> "gemini-5-nova-xhigh").
	log3 := filepath.Join(dir, "case3.log")
	ses3, err := StartSession(ctx, Config{
		Harness: protocol.HarnessKindAntigravity, Binary: nodeBin, Args: []string{scriptPath},
		Model: "gemini-4-neon", UseConfigOptions: true, InitTimeout: 5 * time.Second,
		Env: rpc.EnvOverrides{Set: map[string]string{"MOCK_AGY_MODE": "empty_load", "MOCK_ACP_LOG": log3}},
	}, adapters.StartParams{
		SessionID: "ses_a3", TaskID: "t_a3", WorktreePath: dir, ResumeThreadID: "agy_1", Model: "gemini-4-neon", Effort: "high",
	}, adapters.SessionCallbacks{})
	if err != nil {
		t.Fatalf("case 3 StartSession failed on empty session/load fallback: %v", err)
	}
	_ = ses3.Close()
	raw3, _ := os.ReadFile(log3)
	if !strings.Contains(string(raw3), `"modelId":"gemini-4-neon-high"`) {
		t.Fatalf("expected retry with gemini-4-neon-high, got:\n%s", string(raw3))
	}

	log3b := filepath.Join(dir, "case3b.log")
	ses3b, err := StartSession(ctx, Config{
		Harness: protocol.HarnessKindAntigravity, Binary: nodeBin, Args: []string{scriptPath},
		Model: "gemini-5-nova", UseConfigOptions: true, InitTimeout: 5 * time.Second,
		Env: rpc.EnvOverrides{Set: map[string]string{"MOCK_AGY_MODE": "empty_load", "MOCK_ACP_LOG": log3b}},
	}, adapters.StartParams{
		SessionID: "ses_a3b", TaskID: "t_a3b", WorktreePath: dir, ResumeThreadID: "agy_1", Model: "gemini-5-nova", Effort: "xhigh",
	}, adapters.SessionCallbacks{})
	if err != nil {
		t.Fatalf("case 3b StartSession failed on empty session/load future model fallback: %v", err)
	}
	_ = ses3b.Close()
	raw3b, _ := os.ReadFile(log3b)
	if !strings.Contains(string(raw3b), `"modelId":"gemini-5-nova-xhigh"`) {
		t.Fatalf("expected retry with gemini-5-nova-xhigh, got:\n%s", string(raw3b))
	}

	// 4. Truly nonexistent model still fails loudly.
	if _, err := StartSession(ctx, Config{
		Harness: protocol.HarnessKindAntigravity, Binary: nodeBin, Args: []string{scriptPath},
		Model: "nonexistent-model", UseConfigOptions: true, InitTimeout: 5 * time.Second,
		Env: rpc.EnvOverrides{Set: map[string]string{"MOCK_AGY_MODE": "empty_load"}},
	}, adapters.StartParams{
		SessionID: "ses_a4", TaskID: "t_a4", WorktreePath: dir, ResumeThreadID: "agy_1", Model: "nonexistent-model", Effort: "high",
	}, adapters.SessionCallbacks{}); err == nil {
		t.Fatalf("expected truly unknown model to still fail")
	}
}
