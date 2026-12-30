package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type shortMcpWriter struct{}

func (shortMcpWriter) Write(p []byte) (int, error) {
	return len(p) - 1, nil
}

func TestMcpAckAfterStdioWrite(t *testing.T) {
	var out bytes.Buffer
	acks := make(chan string, 2)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Method string `json:"method"`
			Params struct {
				EventIDs []string `json:"eventIds"`
			} `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Error(err)
			return
		}
		if req.Method == "cc/ackSubtaskEvents" {
			if r.Header.Get("X-CC-Task-Id") != "parent" {
				t.Error("missing caller binding")
			}
			acks <- strings.Join(req.Params.EventIDs, ",")
			return
		}
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"structuredContent":{"pendingSubtaskEventIds":["ev-1"],"pendingSubtaskEvents":["child complete"],"subtaskReceipt":{"taskId":"parent","eventIds":["ev-1"],"claimId":"claim-1"}}}}`))
	}))
	defer server.Close()
	opts := mcpStdioOptions{CloudHTTPURL: server.URL, TaskID: "parent", Client: server.Client()}
	input := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_tasks"}}`
	if err := runMcpStdioLoop(strings.NewReader(input), shortMcpWriter{}, opts); err != io.ErrShortWrite || len(acks) != 0 {
		t.Fatalf("short write must leave receipt unacked: %v, acks=%d", err, len(acks))
	}
	if err := runMcpStdioLoop(strings.NewReader(input), &out, opts); err != nil || len(acks) != 1 {
		t.Fatalf("successful write must ack once: %v, acks=%d", err, len(acks))
	}
	if <-acks != "ev-1" || !strings.Contains(out.String(), "ev-1") || strings.Count(out.String(), "\n") != 1 {
		t.Fatal("expected stable ID and exactly one response line")
	}
	out.Reset()
	if err := runMcpStdioLoop(strings.NewReader(input+"\n"+input), &out, opts); err != nil || len(acks) != 2 {
		t.Fatalf("replay must retry ACK: %v", err)
	}
	if strings.Count(out.String(), "child complete") != 1 || strings.Count(out.String(), "\n") != 2 {
		t.Fatal("same event was delivered twice after lost ACK")
	}
}

func TestMcpStdioRoundtrip(t *testing.T) {
	var seenAuth, seenTask string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/mcp/host" {
			http.NotFound(w, r)
			return
		}
		seenAuth = r.Header.Get("Authorization")
		seenTask = r.Header.Get("X-CC-Task-Id")

		var req struct {
			ID     any            `json:"id"`
			Method string         `json:"method"`
			Params map[string]any `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}

		w.Header().Set("Content-Type", "application/json")
		switch req.Method {
		case "initialize":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"protocolVersion": "2024-11-05",
					"serverInfo":      map[string]any{"name": "cc-agent-orchestrator"},
				},
			})
		case "tools/list":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"tools": []map[string]any{{"name": "submit_plan"}, {"name": "dispatch"}},
				},
			})
		case "tools/call":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"structuredContent": map[string]any{"ok": true, "tool": req.Params["name"]},
				},
			})
		}
	}))
	defer srv.Close()

	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized","params":{}}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"submit_plan","arguments":{"steps":[]}}}`,
		"",
	}, "\n")

	readyFile := filepath.Join(t.TempDir(), "mcp-ready.flag")
	var out bytes.Buffer
	err := runMcpStdioLoop(strings.NewReader(input), &out, mcpStdioOptions{
		CloudHTTPURL: srv.URL,
		DeviceToken:  "tok_test_host",
		TaskID:       "t-parent123",
		ReadyFile:    readyFile,
		Client:       srv.Client(),
	})
	if err != nil {
		t.Fatalf("runMcpStdioLoop failed: %v", err)
	}
	if _, statErr := os.Stat(readyFile); statErr != nil {
		t.Fatalf("expected tools/list to create ready sentinel file %s: %v", readyFile, statErr)
	}
	if seenAuth != "Bearer tok_test_host" {
		t.Fatalf("expected Bearer auth header, got %q", seenAuth)
	}
	if seenTask != "t-parent123" {
		t.Fatalf("expected X-CC-Task-Id header, got %q", seenTask)
	}

	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 3 {
		t.Fatalf("expected 3 JSON-RPC response lines (notification suppressed), got %d: %s", len(lines), out.String())
	}
	if !strings.Contains(lines[0], "cc-agent-orchestrator") {
		t.Fatalf("unexpected initialize response: %s", lines[0])
	}
	if !strings.Contains(lines[1], "submit_plan") || !strings.Contains(lines[1], "dispatch") {
		t.Fatalf("unexpected tools/list response: %s", lines[1])
	}
	if !strings.Contains(lines[2], `"ok":true`) {
		t.Fatalf("unexpected tools/call response: %s", lines[2])
	}
}
