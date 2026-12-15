package droid

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"cc-agent/host/internal/adapters"
)

func TestNormalizeModelDoesNotForceHardcodedModel(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"", ""},
		{"   ", ""},
		{"auto", ""},
		{"AUTO", ""},
		{"default", ""},
		{"opus-5.5", "claude-opus-5-5"},
		{"sonnet-5.5", "claude-sonnet-5-5"},
		{"claude-opus-4-6", "claude-opus-4-6"},
		{"opus", "opus"},
	}
	for _, tc := range cases {
		if got := NormalizeModel(tc.in); got != tc.want {
			t.Fatalf("NormalizeModel(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestParseDroidHelpOutput(t *testing.T) {
	sample := `
Available Models:
  claude-opus-4-6                                Opus 4.6
  claude-sonnet-4-6                              Sonnet 4.6
  gpt-5.6-sol                                    GPT-5.6 Sol (default)
  deepseek-v4-pro                                DeepSeek V4 Pro [Deprecated]

Custom Models:
  custom:GLM-5.5-Private                         GLM Private

Model details:
  - Opus 4.6: supports reasoning: Yes; supported: [off, low, medium, high, max]; default: high
  - GPT-5.6 Sol: supports reasoning: Yes; supported: [none, low, medium, high, xhigh]; default: medium
`
	models := parseDroidHelpOutput(sample, "")
	if len(models) != 3 {
		t.Fatalf("expected 3 non-deprecated built-in models, got %d: %+v", len(models), models)
	}
	if models[0].ID != "claude-opus-4-6" || models[0].Provider != "anthropic" || models[0].DefaultEffort != "high" {
		t.Fatalf("unexpected first model: %+v", models[0])
	}
	if len(models[0].Efforts) != 5 || models[0].Efforts[4] != "max" {
		t.Fatalf("unexpected opus 4.6 efforts: %+v", models[0].Efforts)
	}
	if models[2].ID != "gpt-5.6-sol" || !models[2].IsDefault || models[2].DisplayName != "GPT-5.6 Sol" {
		t.Fatalf("expected gpt-5.6-sol marked default with stripped suffix: %+v", models[2])
	}

	// Explicit settings.json default overrides help (default) marker
	withCfg := parseDroidHelpOutput(sample, "claude-opus-4-6")
	if !withCfg[0].IsDefault || withCfg[2].IsDefault {
		t.Fatalf("expected configured default claude-opus-4-6 to take precedence: %+v", withCfg)
	}
}

func TestNormalizeDroidEffort(t *testing.T) {
	for _, tc := range []struct {
		in   string
		want string
	}{
		{"max", "max"},
		{"XHIGH", "xhigh"},
		{" medium ", "medium"},
		{"off", "off"},
		{"none", "none"},
		{"minimal", "minimal"},
		{"invalid", ""},
		{"", ""},
	} {
		if got := normalizeDroidEffort(tc.in); got != tc.want {
			t.Fatalf("normalizeDroidEffort(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestDroidListModelsRPCFirstAndStartSessionPassesEffortFlag(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell shim test runs on unix")
	}
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed")
	}

	dir := t.TempDir()
	argsLog := filepath.Join(dir, "args.log")
	mockScript := filepath.Join(dir, "mock-droid.mjs")
	shimPath := filepath.Join(dir, "droid")

	script := `
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
if (process.env.MOCK_ARGS_LOG) {
  fs.appendFileSync(process.env.MOCK_ARGS_LOG, JSON.stringify(args) + '\n');
}
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.method === 'droid.initialize_session') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      type: 'response',
      id: msg.id,
      result: { sessionId: 'probe_ses_1', settings: { modelId: 'gpt-6.2-sol' } },
    }) + '\n');
  } else if (msg.method === 'droid.list_models') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      type: 'response',
      id: msg.id,
      result: {
        models: [
          { id: 'gpt-6.2-sol', modelId: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', modelProvider: 'openai', supportedReasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], defaultReasoningEffort: 'high' },
          { id: 'gpt-6.2-astra', modelId: 'gpt-6.2-astra', displayName: 'GPT-6.2 Astra', modelProvider: 'openai', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultReasoningEffort: 'high' },
          { id: 'custom:local', modelId: 'custom:local', displayName: 'Custom', isCustom: true },
        ],
      },
    }) + '\n');
  } else if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_droid_1' } }) + '\n');
  } else if (msg.method === 'session/set_model') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
  }
});
`
	if err := os.WriteFile(mockScript, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	shim := "#!/bin/sh\nexec \"" + nodeBin + "\" \"" + mockScript + "\" \"$@\"\n"
	if err := os.WriteFile(shimPath, []byte(shim), 0o755); err != nil {
		t.Fatal(err)
	}

	t.Setenv("CC_BIN_DROID", shimPath)
	t.Setenv("MOCK_ARGS_LOG", argsLog)

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	adp := New()
	models, err := adp.ListModels(ctx, dir)
	if err != nil {
		t.Fatalf("ListModels failed: %v", err)
	}
	if len(models) != 2 || models[0].ID != "gpt-6.2-sol" || models[1].ID != "gpt-6.2-astra" {
		t.Fatalf("expected live RPC GPT-6 models without custom entries, got: %+v", models)
	}

	ses, err := adp.StartSession(ctx, adapters.StartParams{
		SessionID:    "ses_1",
		TaskID:       "t_1",
		WorktreePath: dir,
		Model:        "gpt-6.2-sol",
		Effort:       "max",
	}, adapters.SessionCallbacks{})
	if err != nil {
		t.Fatalf("StartSession failed: %v", err)
	}
	_ = ses.Close()

	rawArgs, err := os.ReadFile(argsLog)
	if err != nil {
		t.Fatal(err)
	}
	logStr := string(rawArgs)
	if !strings.Contains(logStr, `"-m","gpt-6.2-sol","-r","max"`) {
		t.Fatalf("expected droid ACP launch to include -m gpt-6.2-sol -r max, got:\n%s", logStr)
	}
}
