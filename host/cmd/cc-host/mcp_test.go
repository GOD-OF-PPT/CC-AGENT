package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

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
