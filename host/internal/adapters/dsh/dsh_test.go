package dsh

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"cc-agent/host/internal/adapters"
	"cc-agent/host/internal/protocol"
)

func TestDshAdapterListModelsAndSessionLifecycle(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed")
	}

	dir := t.TempDir()
	logPath := filepath.Join(dir, "dsh-rpc.log")
	mockScript := filepath.Join(dir, "mock-dsh.mjs")

	script := `
import fs from 'node:fs';
import readline from 'node:readline';

const logPath = process.env.MOCK_DSH_LOG;
const record = (entry) => {
  if (logPath) fs.appendFileSync(logPath, JSON.stringify(entry) + '\n');
};

record({ argv: process.argv.slice(2), permMode: process.env.DSH_PERMISSION_MODE || '' });

let currentModel = JSON.stringify(['deepseek-official', 'deepseek-v4-flash']);
let currentEffort = 'high';

const buildConfigOptions = () => ([
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: currentModel,
    options: [
      {
        group: 'deepseek-official',
        name: 'DeepSeek API',
        options: [
          { value: JSON.stringify(['deepseek-official', 'deepseek-v4-flash']), name: 'DeepSeek V4 Flash', description: 'Fast model' },
          { value: JSON.stringify(['deepseek-official', 'deepseek-v4-pro']), name: 'DeepSeek V4 Pro', description: 'Pro model' },
        ],
      },
      {
        group: 'deepseek-account',
        name: 'DeepSeek Account',
        options: [
          { value: JSON.stringify(['deepseek-account', 'deepseek-flash']), name: 'DeepSeek Flash' },
        ],
      },
    ],
  },
  {
    id: 'reasoning_effort',
    name: 'Reasoning effort',
    category: 'thought_level',
    type: 'select',
    currentValue: currentEffort,
    options: [
      { value: 'low', name: 'Low' },
      { value: 'high', name: 'High' },
      { value: 'max', name: 'Max' },
    ],
  },
]);

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  record({ method: msg.method, params: msg.params });

  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'deepseek-harness-acp', version: '0.3.0-rc.1' },
        agentCapabilities: {
          mcpCapabilities: { http: true },
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
          sessionCapabilities: { close: {}, list: {}, resume: {} },
        },
        authMethods: [],
      },
    }) + '\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: 'dsh_ses_1', configOptions: buildConfigOptions() },
    }) + '\n');
  } else if (msg.method === 'session/resume') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { configOptions: buildConfigOptions() },
    }) + '\n');
  } else if (msg.method === 'session/set_config_option') {
    if (msg.params.configId === 'model') currentModel = msg.params.value;
    if (msg.params.configId === 'reasoning_effort') currentEffort = msg.params.value;
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { configOptions: buildConfigOptions() },
    }) + '\n');
  } else if (msg.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello from dsh' } },
      },
    }) + '\n');
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn' },
    }) + '\n');
  } else if (msg.method === 'session/close') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
  }
});
`
	if err := os.WriteFile(mockScript, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}

	wrapper := filepath.Join(dir, "dsh-wrapper.sh")
	wrapperBody := "#!/bin/sh\nexec \"" + nodeBin + "\" \"" + mockScript + "\" \"$@\"\n"
	if runtime.GOOS == "windows" {
		wrapper = filepath.Join(dir, "dsh-wrapper.cmd")
		wrapperBody = "@echo off\r\n\"" + nodeBin + "\" \"" + mockScript + "\" %*\r\n"
	}
	if err := os.WriteFile(wrapper, []byte(wrapperBody), 0o755); err != nil {
		t.Fatal(err)
	}

	t.Setenv("CC_BIN_DSH", wrapper)
	t.Setenv("MOCK_DSH_LOG", logPath)

	adapter := New()
	if adapter.Kind() != protocol.HarnessKindDsh {
		t.Fatalf("expected kind dsh, got %s", adapter.Kind())
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	// 1. ListModels probes via --profile acp --patch <temp> and parses configOptions groups
	models, err := adapter.ListModels(ctx, dir)
	if err != nil {
		t.Fatalf("ListModels failed: %v", err)
	}
	if len(models) != 3 {
		t.Fatalf("expected 3 models from configOptions, got %d: %+v", len(models), models)
	}
	if models[0].ID != "deepseek-official/deepseek-v4-flash" || !models[0].IsDefault {
		t.Fatalf("unexpected first/default model: %+v", models[0])
	}
	if models[2].ID != "deepseek-account/deepseek-flash" || models[2].Provider != "deepseek-account" {
		t.Fatalf("unexpected account model: %+v", models[2])
	}
	if len(models[0].Efforts) != 3 || models[0].DefaultEffort != "high" {
		t.Fatalf("expected efforts [low high max], got %+v (default=%q)", models[0].Efforts, models[0].DefaultEffort)
	}

	// 2. StartSession applies model + reasoning_effort (mapping xhigh -> max) via session/set_config_option,
	//    falls back to [Attached file: ...] when promptCapabilities.image == false,
	//    supports live SetModel without process restart, and closes via session/close.
	var mu sync.Mutex
	var gotAssistantText string
	doneCh := make(chan struct{}, 2)

	imgPath := filepath.Join(dir, "sample.png")
	_ = os.WriteFile(imgPath, []byte{0x89, 'P', 'N', 'G'}, 0o600)

	handle, err := adapter.StartSession(ctx, adapters.StartParams{
		SessionID:       "ses_dsh_1",
		TaskID:          "t_dsh_1",
		WorktreePath:    dir,
		Model:           "deepseek-official/deepseek-v4-pro",
		Effort:          "xhigh",
		PermissionLevel: protocol.PermissionLevelReadOnly,
	}, adapters.SessionCallbacks{
		Emit: func(_ string, _ string, evType protocol.UnifiedEventType, payload any) {
			if evType == protocol.UnifiedEventTypeMessage {
				if m, ok := payload.(map[string]any); ok {
					if txt, ok := m["text"].(string); ok {
						mu.Lock()
						gotAssistantText += txt
						mu.Unlock()
					}
				}
			}
		},
		OnTurnFinished: func() {
			select {
			case doneCh <- struct{}{}:
			default:
			}
		},
	})
	if err != nil {
		t.Fatalf("StartSession failed: %v", err)
	}
	if handle.ExternalThreadID() != "dsh_ses_1" {
		t.Fatalf("expected externalThreadID dsh_ses_1, got %q", handle.ExternalThreadID())
	}

	if err := handle.Send(ctx, "inspect this", []adapters.StagedFile{{Path: imgPath, MimeType: "image/png"}}); err != nil {
		t.Fatalf("Send failed: %v", err)
	}
	select {
	case <-doneCh:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for first turn")
	}

	// Switch model live -> should call session/set_config_option before next prompt
	if err := handle.SetModel("deepseek-account/deepseek-flash", "low"); err != nil {
		t.Fatalf("SetModel failed: %v", err)
	}
	if err := handle.Send(ctx, "turn two", nil); err != nil {
		t.Fatalf("second Send failed: %v", err)
	}
	select {
	case <-doneCh:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for second turn")
	}

	// Switch permission mid-session -> PrepareReloadWithPerm reloads DSH with DSH_PERMISSION_MODE=workspace-write
	if err := handle.SetPermission(protocol.PermissionLevelAutoInWorktree); err != nil {
		t.Fatalf("SetPermission failed: %v", err)
	}
	if err := handle.Send(ctx, "turn three after perm switch", nil); err != nil {
		t.Fatalf("third Send after SetPermission failed: %v", err)
	}
	select {
	case <-doneCh:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for third turn")
	}

	if err := handle.Close(); err != nil {
		t.Fatalf("Close failed: %v", err)
	}

	// 3. Resume session uses session/resume (never session/load)
	resumed, err := adapter.StartSession(ctx, adapters.StartParams{
		SessionID:       "ses_dsh_2",
		TaskID:          "t_dsh_1",
		WorktreePath:    dir,
		ResumeThreadID:  "dsh_ses_1",
		Model:           "deepseek-official/deepseek-v4-pro",
		PermissionLevel: protocol.PermissionLevelFullAuto,
	}, adapters.SessionCallbacks{})
	if err != nil {
		t.Fatalf("StartSession(resume) failed: %v", err)
	}
	_ = resumed.Close()

	mu.Lock()
	text := gotAssistantText
	mu.Unlock()
	if !strings.Contains(text, "hello from dsh") {
		t.Fatalf("expected assistant output 'hello from dsh', got %q", text)
	}

	rawLog, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	logStr := string(rawLog)
	for _, want := range []string{
		`"--profile","acp"`,
		`"permMode":"read-only"`,
		`"permMode":"workspace-write"`,
		`"permMode":"danger-full-access"`,
		`"method":"session/set_config_option"`,
		`"configId":"model"`,
		`"configId":"reasoning_effort","sessionId":"dsh_ses_1","value":"max"`,
		`"configId":"reasoning_effort","sessionId":"dsh_ses_1","value":"low"`,
		`[Attached file:`,
		`"method":"session/resume"`,
		`"method":"session/close"`,
	} {
		if !strings.Contains(logStr, want) {
			t.Fatalf("expected RPC log to contain %s, got:\n%s", want, logStr)
		}
	}
	if strings.Contains(logStr, `"type":"image"`) {
		t.Fatalf("must not send inline image block when promptCapabilities.image is false:\n%s", logStr)
	}
	if strings.Contains(logStr, `"method":"session/load"`) {
		t.Fatalf("dsh adapter must use session/resume rather than session/load:\n%s", logStr)
	}
}
