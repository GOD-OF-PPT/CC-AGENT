package codex

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"cc-agent/host/internal/adapters"
	"cc-agent/host/internal/protocol"
)

func TestMain(m *testing.M) {
	if os.Getenv("CC_TEST_MOCK_CODEX_SERVER") == "1" && len(os.Args) > 1 && os.Args[1] == "app-server" {
		runMockCodexAppServer()
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func runMockCodexAppServer() {
	logPath := os.Getenv("CC_TEST_MOCK_CODEX_LOG")
	appendLog := func(line string) {
		if logPath == "" {
			return
		}
		f, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
		if err != nil {
			return
		}
		defer f.Close()
		_, _ = f.WriteString(line + "\n")
	}

	sc := bufio.NewScanner(os.Stdin)
	sc.Buffer(make([]byte, 64*1024), 4*1024*1024)
	enc := json.NewEncoder(os.Stdout)

	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var req struct {
			ID     any             `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		if json.Unmarshal([]byte(line), &req) != nil {
			continue
		}
		appendLog(req.Method + " " + string(req.Params))

		switch req.Method {
		case "initialize":
			if d, err := time.ParseDuration(os.Getenv("CC_TEST_MOCK_INIT_DELAY")); err == nil && d > 0 {
				time.Sleep(d)
			}
			initRes := map[string]any{"serverInfo": map[string]any{"name": "mock-codex"}}
			if ch := strings.TrimSpace(os.Getenv("CC_TEST_MOCK_CODEX_HOME")); ch != "" {
				initRes["codexHome"] = ch
			}
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  initRes,
			})
		case "config/read":
			raw := strings.TrimSpace(os.Getenv("CC_TEST_MOCK_CONFIG_READ"))
			if raw == "" {
				raw = `{"config":{}}`
			}
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  json.RawMessage(raw),
			})
		case "account/read":
			raw := strings.TrimSpace(os.Getenv("CC_TEST_MOCK_ACCOUNT_READ"))
			if raw == "" {
				raw = `{}`
			}
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  json.RawMessage(raw),
			})
		case "account/rateLimits/read":
			raw := strings.TrimSpace(os.Getenv("CC_TEST_MOCK_RATE_LIMITS"))
			if raw == "" {
				raw = `{"rateLimits":{"limitId":"codex","planType":"pro","primary":{"usedPercent":12,"resetsAt":1893456000,"windowDurationMins":300}}}`
			}
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  json.RawMessage(raw),
			})
		case "thread/resume":
			if d, err := time.ParseDuration(os.Getenv("CC_TEST_MOCK_RESUME_DELAY")); err == nil && d > 0 {
				time.Sleep(d)
			}
			var p struct {
				ThreadID string `json:"threadId"`
			}
			_ = json.Unmarshal(req.Params, &p)
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"error": map[string]any{
					"code":    -32600,
					"message": fmt.Sprintf("thread %s already has an active writer", p.ThreadID),
				},
			})
		case "thread/fork":
			if d, err := time.ParseDuration(os.Getenv("CC_TEST_MOCK_FORK_DELAY")); err == nil && d > 0 {
				time.Sleep(d)
			}
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"thread": map[string]any{"id": "forked-thread-2"},
				},
			})
		case "turn/start":
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"turn": map[string]any{"id": "turn-1"},
				},
			})
		case "turn/steer":
			if os.Getenv("CC_TEST_MOCK_STEER_OUTCOME") == "unconfirmed" {
				continue
			}
			code := -32602
			if os.Getenv("CC_TEST_MOCK_STEER_OUTCOME") == "internal_error" {
				code = -32603
			}
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"error":   map[string]any{"code": code, "message": "turn has already finished"},
			})
		case "thread/unsubscribe":
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"status": "unsubscribed"},
			})
		}
	}
}

func TestStartSessionAutoForksOnActiveWriterConflict(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	tmpDir := t.TempDir()
	logPath := filepath.Join(tmpDir, "rpc.log")

	t.Setenv("CC_BIN_CODEX", exe)
	t.Setenv("CC_TEST_MOCK_CODEX_SERVER", "1")
	t.Setenv("CC_TEST_MOCK_CODEX_LOG", logPath)

	var readyPayload map[string]any
	adapter := New()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	handle, err := adapter.StartSession(ctx, adapters.StartParams{
		SessionID:       "ses_test_fork",
		TaskID:          "t_test_fork",
		WorktreePath:    tmpDir,
		Model:           "gpt-6.2-sol",
		PermissionLevel: protocol.PermissionLevelAutoInWorktree,
		ResumeThreadID:  "locked-thread-1",
		InitialPrompt:   "continue debugging",
	}, adapters.SessionCallbacks{
		Emit: func(sessionID, taskID string, eventType protocol.UnifiedEventType, payload any) {
			if eventType == protocol.UnifiedEventTypeStatus {
				if m, ok := payload.(map[string]any); ok {
					readyPayload = m
				}
			}
		},
	})
	if err != nil {
		t.Fatalf("StartSession failed: %v", err)
	}
	defer func() { _ = handle.Close() }()

	if got := handle.ExternalThreadID(); got != "forked-thread-2" {
		t.Fatalf("expected forked external thread id 'forked-thread-2', got %q", got)
	}
	if readyPayload == nil {
		t.Fatalf("expected ready status event to be emitted")
	}
	if readyPayload["externalThreadId"] != "forked-thread-2" {
		t.Fatalf("expected ready event externalThreadId=forked-thread-2, got %#v", readyPayload["externalThreadId"])
	}
	if readyPayload["forkedFromThreadId"] != "locked-thread-1" {
		t.Fatalf("expected ready event forkedFromThreadId=locked-thread-1, got %#v", readyPayload["forkedFromThreadId"])
	}

	rawLog, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("read rpc log: %v", err)
	}
	logStr := string(rawLog)
	if !strings.Contains(logStr, "thread/resume ") || !strings.Contains(logStr, "thread/fork ") {
		t.Fatalf("expected both thread/resume and thread/fork in rpc log, got:\n%s", logStr)
	}
	if !strings.Contains(logStr, `turn/start `) || !strings.Contains(logStr, `"threadId":"forked-thread-2"`) {
		t.Fatalf("expected turn/start to use forked-thread-2, got:\n%s", logStr)
	}

	if err := handle.Close(); err != nil {
		t.Fatalf("Close failed: %v", err)
	}
	rawLog, err = os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("read rpc log after close: %v", err)
	}
	if !strings.Contains(string(rawLog), `thread/unsubscribe {"threadId":"forked-thread-2"}`) {
		t.Fatalf("expected thread/unsubscribe for forked-thread-2 on Close, got:\n%s", string(rawLog))
	}
}

func TestStartSessionForkGetsIndependentTimeoutBudget(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	tmpDir := t.TempDir()

	origInit, origThread, origFork := codexInitializeTimeout, codexThreadCallTimeout, codexForkCallTimeout
	codexInitializeTimeout = 350 * time.Millisecond
	codexThreadCallTimeout = 350 * time.Millisecond
	codexForkCallTimeout = 500 * time.Millisecond
	t.Cleanup(func() {
		codexInitializeTimeout = origInit
		codexThreadCallTimeout = origThread
		codexForkCallTimeout = origFork
	})

	// Combined initialize (200ms) + resume (200ms) + fork (250ms) = 650ms > any single phase budget,
	// proving thread/fork receives its own fresh timeout instead of sharing initialize's deadline.
	t.Setenv("CC_BIN_CODEX", exe)
	t.Setenv("CC_TEST_MOCK_CODEX_SERVER", "1")
	t.Setenv("CC_TEST_MOCK_INIT_DELAY", "200ms")
	t.Setenv("CC_TEST_MOCK_RESUME_DELAY", "200ms")
	t.Setenv("CC_TEST_MOCK_FORK_DELAY", "250ms")

	adapter := New()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	handle, err := adapter.StartSession(ctx, adapters.StartParams{
		SessionID:       "ses_test_fork_budget",
		TaskID:          "t_test_fork_budget",
		WorktreePath:    tmpDir,
		Model:           "gpt-6.1-sol",
		PermissionLevel: protocol.PermissionLevelFullAuto,
		ResumeThreadID:  "locked-thread-1",
		InitialPrompt:   "resume from checkpoint",
	}, adapters.SessionCallbacks{})
	if err != nil {
		t.Fatalf("expected StartSession to succeed with independent per-RPC timeouts, got: %v", err)
	}
	defer func() { _ = handle.Close() }()

	if got := handle.ExternalThreadID(); got != "forked-thread-2" {
		t.Fatalf("expected forked-thread-2, got %q", got)
	}
}

func TestCodexStrictNativeSteerNeverRunsFallback(t *testing.T) {
	for _, outcome := range []string{"rejected", "unconfirmed", "internal_error", "no_turn"} {
		t.Run(outcome, func(t *testing.T) {
			exe, err := os.Executable()
			if err != nil {
				t.Fatal(err)
			}
			dir := t.TempDir()
			logPath := filepath.Join(dir, "steer.log")
			t.Setenv("CC_BIN_CODEX", exe)
			t.Setenv("CC_TEST_MOCK_CODEX_SERVER", "1")
			t.Setenv("CC_TEST_MOCK_CODEX_LOG", logPath)
			t.Setenv("CC_TEST_MOCK_STEER_OUTCOME", outcome)
			initialPrompt := "start the existing turn"
			if outcome == "no_turn" {
				initialPrompt = ""
			}
			h, err := New().StartSession(context.Background(), adapters.StartParams{
				SessionID: "ses_steer", TaskID: "t_steer", WorktreePath: dir,
				Model: "gpt-6.2-sol", PermissionLevel: protocol.PermissionLevelAutoInWorktree,
				ResumeThreadID: "locked-thread-1", InitialPrompt: initialPrompt,
			}, adapters.SessionCallbacks{})
			if err != nil {
				t.Fatal(err)
			}
			defer h.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
			defer cancel()
			err = h.(adapters.NativeSteerableHandle).SteerNative(ctx, "inject without interrupt", nil)
			if err == nil || errors.Is(err, adapters.ErrNativeSteerUnconfirmed) != (outcome == "unconfirmed" || outcome == "internal_error") {
				t.Fatalf("outcome %s: error = %v", outcome, err)
			}
			raw, err := os.ReadFile(logPath)
			if err != nil {
				t.Fatal(err)
			}
			log := string(raw)
			if outcome == "no_turn" {
				if strings.Contains(log, "turn/") {
					t.Fatalf("no turn should emit no turn RPCs:\n%s", log)
				}
				return
			}
			if !strings.Contains(log, `"expectedTurnId":"turn-1"`) ||
				strings.Count(log, "turn/start ") != 1 || strings.Contains(log, "turn/interrupt ") {
				t.Fatalf("strict steer used the wrong turn or fell through:\n%s", log)
			}
		})
	}
}
