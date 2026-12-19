package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"

	"cc-agent/host/internal/config"
)

type mcpStdioOptions struct {
	CloudHTTPURL string
	DeviceToken  string
	TaskID       string
	SessionID    string
	Cwd          string
	ReadyFile    string
	Client       *http.Client
}

func normalizeCloudHTTPURL(raw string) string {
	u := strings.TrimRight(strings.TrimSpace(raw), "/")
	if strings.HasPrefix(u, "wss://") {
		u = "https://" + strings.TrimPrefix(u, "wss://")
	} else if strings.HasPrefix(u, "ws://") {
		u = "http://" + strings.TrimPrefix(u, "ws://")
	}
	return u
}

func cmdMcpStdio(args []string) error {
	fs := flag.NewFlagSet("mcp-stdio", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	cloudFlag := fs.String("cloud", os.Getenv("CC_CLOUD_URL"), "Cloud server HTTP/WS URL")
	tokenFlag := fs.String("token", os.Getenv("CC_HOST_TOKEN"), "Host device token")
	cfgPath := fs.String("config", config.DefaultPath(), "Path to host.json config file")
	taskFlag := fs.String("task", os.Getenv("CC_TASK_ID"), "Default taskId context")
	sessionFlag := fs.String("session", os.Getenv("CC_SESSION_ID"), "Default sessionId context")
	cwdFlag := fs.String("cwd", os.Getenv("CC_CWD"), "Working directory context for external CLI auto-binding")
	readyFlag := fs.String("ready-file", os.Getenv("CC_MCP_READY_FILE"), "Optional sentinel file written after tools/list succeeds")
	if err := fs.Parse(args); err != nil {
		return err
	}

	cloudURL := strings.TrimSpace(*cloudFlag)
	token := strings.TrimSpace(*tokenFlag)

	if cloudURL == "" || token == "" {
		if cfg, err := config.Load(*cfgPath); err == nil {
			if cloudURL == "" {
				cloudURL = cfg.CloudURL
			}
			if token == "" {
				token = cfg.DeviceToken
			}
		}
	}

	cloudURL = normalizeCloudHTTPURL(cloudURL)
	if cloudURL == "" || token == "" {
		return errors.New("mcp-stdio requires --cloud and --token (or a valid paired host.json config)")
	}

	resolvedCwd := strings.TrimSpace(*cwdFlag)
	if resolvedCwd == "" {
		if wd, err := os.Getwd(); err == nil {
			resolvedCwd = strings.TrimSpace(wd)
		}
	}

	return runMcpStdioLoop(os.Stdin, os.Stdout, mcpStdioOptions{
		CloudHTTPURL: cloudURL,
		DeviceToken:  token,
		TaskID:       strings.TrimSpace(*taskFlag),
		SessionID:    strings.TrimSpace(*sessionFlag),
		Cwd:          resolvedCwd,
		ReadyFile:    strings.TrimSpace(*readyFlag),
		Client:       &http.Client{Timeout: 90 * time.Second},
	})
}

// runMcpStdioLoop reads newline-delimited JSON-RPC 2.0 MCP requests from `in`,
// forwards them to Cloud `/api/mcp/host` using host Bearer auth, and writes
// single-line JSON-RPC responses to `out` (stdout stays 100% pure JSON-RPC).
func runMcpStdioLoop(in io.Reader, out io.Writer, opts mcpStdioOptions) error {
	client := opts.Client
	if client == nil {
		client = &http.Client{Timeout: 90 * time.Second}
	}
	endpoint := strings.TrimRight(opts.CloudHTTPURL, "/") + "/api/mcp/host"

	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 0, 64*1024), 8*1024*1024)
	readySignaled := false

	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}

		var peek struct {
			ID     any    `json:"id"`
			Method string `json:"method"`
		}
		if err := json.Unmarshal([]byte(line), &peek); err != nil {
			resp := map[string]any{
				"jsonrpc": "2.0",
				"id":      nil,
				"error":   map[string]any{"code": -32700, "message": "Parse error"},
			}
			enc, _ := json.Marshal(resp)
			_, _ = out.Write(append(enc, '\n'))
			continue
		}

		// JSON-RPC notifications (no id, e.g. notifications/initialized) expect no response line.
		// Handle locally without incurring an unnecessary Cloud HTTP round-trip.
		if peek.ID == nil && strings.TrimSpace(peek.Method) != "" {
			continue
		}

		req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader([]byte(line)))
		if err != nil {
			writeMcpError(out, peek.ID, -32000, err.Error())
			continue
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+opts.DeviceToken)
		if opts.TaskID != "" {
			req.Header.Set("X-CC-Task-Id", opts.TaskID)
		}
		if opts.SessionID != "" {
			req.Header.Set("X-CC-Session-Id", opts.SessionID)
		}
		if opts.Cwd != "" {
			req.Header.Set("X-CC-Cwd", opts.Cwd)
		}

		resp, err := client.Do(req)
		if err != nil {
			writeMcpError(out, peek.ID, -32000, fmt.Sprintf("cloud MCP request failed: %v", err))
			continue
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		resp.Body.Close()

		if readErr != nil {
			writeMcpError(out, peek.ID, -32000, readErr.Error())
			continue
		}

		trimmed := bytes.TrimSpace(body)
		if len(trimmed) == 0 || resp.StatusCode >= 400 && !bytes.HasPrefix(trimmed, []byte("{")) {
			writeMcpError(out, peek.ID, -32000, fmt.Sprintf("HTTP %d: %s", resp.StatusCode, string(trimmed)))
			continue
		}

		// Ensure compact single-line JSON output
		var compact bytes.Buffer
		if err := json.Compact(&compact, trimmed); err == nil {
			_, _ = out.Write(append(compact.Bytes(), '\n'))
		} else {
			_, _ = out.Write(append(trimmed, '\n'))
		}

		// Signal parent ACP adapter once `tools/list` has been served so async MCP merges
		// (like Factory Droid's background startMcpServerMerge) finish before Turn 1 starts.
		if !readySignaled && opts.ReadyFile != "" && peek.Method == "tools/list" && resp.StatusCode < 400 {
			readySignaled = true
			_ = os.WriteFile(opts.ReadyFile, []byte("ready\n"), 0o600)
		}
	}

	return scanner.Err()
}

func writeMcpError(out io.Writer, id any, code int, msg string) {
	payload := map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"error":   map[string]any{"code": code, "message": msg},
	}
	enc, _ := json.Marshal(payload)
	_, _ = out.Write(append(enc, '\n'))
}
