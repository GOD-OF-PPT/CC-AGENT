package codex

import (
	"bufio"
	"context"
	"encoding/json"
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
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"serverInfo": map[string]any{"name": "mock-codex"}},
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
