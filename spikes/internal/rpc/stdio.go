package rpc

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// DefaultEnv returns a clean subprocess environment ensuring all local CLI paths
// are resolvable and nested Claude session guards are unset.
func DefaultEnv() []string {
	extraPath := "/usr/local/bin:/Users/gordon/.local/bin:/Users/gordon/.nvm/versions/node/v22.12.0/bin:/Users/gordon/anaconda3/bin:/usr/bin:/bin:/usr/sbin:/sbin"
	base := os.Environ()
	out := make([]string, 0, len(base)+1)
	hasPath := false
	for _, kv := range base {
		if strings.HasPrefix(kv, "CLAUDECODE=") || strings.HasPrefix(kv, "CLAUDE_CODE_ENTRYPOINT=") {
			continue
		}
		if strings.HasPrefix(kv, "PATH=") {
			hasPath = true
			out = append(out, "PATH="+extraPath+":"+strings.TrimPrefix(kv, "PATH="))
			continue
		}
		out = append(out, kv)
	}
	if !hasPath {
		out = append(out, "PATH="+extraPath)
	}
	return out
}

// RawMessage holds a decoded JSON line plus parsed routing fields.
type RawMessage struct {
	Raw    json.RawMessage
	ID     json.RawMessage `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  json.RawMessage `json:"error,omitempty"`
	Type   string          `json:"type,omitempty"`
}

// ServerRequestHandler handles reverse JSON-RPC requests (e.g. approval callbacks).
// Returning a non-nil result sends a JSON-RPC response automatically; returning an
// error sends a JSON-RPC error response.
type ServerRequestHandler func(msg RawMessage) (any, error)

// LineHandler is invoked for every non-response JSON line (notifications or NDJSON frames).
type LineHandler func(msg RawMessage)

// Process wraps a bidirectional stdio NDJSON / JSON-RPC subprocess.
type Process struct {
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	wmu    sync.Mutex
	nextID atomic.Int64

	pendingMu sync.Mutex
	pending   map[string]chan RawMessage

	stderrMu sync.Mutex
	stderr   []string

	onServerReq ServerRequestHandler
	onLine      LineHandler

	done chan struct{}
	err  error
}

// Start launches a subprocess with stdio pipes and begins background reading.
func Start(ctx context.Context, dir string, bin string, args ...string) (*Process, error) {
	cmd := exec.CommandContext(ctx, bin, args...)
	if dir != "" {
		cmd.Dir = dir
	}
	cmd.Env = DefaultEnv()

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, fmt.Errorf("stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, fmt.Errorf("stderr pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start %s: %w", bin, err)
	}

	p := &Process{
		cmd:     cmd,
		stdin:   stdin,
		pending: make(map[string]chan RawMessage),
		done:    make(chan struct{}),
	}

	go p.readStderr(stderr)
	go p.readStdout(stdout)
	return p, nil
}

func (p *Process) SetServerRequestHandler(h ServerRequestHandler) {
	p.onServerReq = h
}

func (p *Process) SetLineHandler(h LineHandler) {
	p.onLine = h
}

func (p *Process) readStderr(r io.Reader) {
	br := bufio.NewReaderSize(r, 64*1024)
	for {
		line, err := br.ReadBytes('\n')
		if len(line) > 0 {
			s := strings.TrimSpace(string(line))
			if s != "" {
				p.stderrMu.Lock()
				if len(p.stderr) < 200 {
					p.stderr = append(p.stderr, s)
				}
				p.stderrMu.Unlock()
			}
		}
		if err != nil {
			return
		}
	}
}

func (p *Process) readStdout(r io.Reader) {
	defer close(p.done)
	// Use ReadBytes instead of bufio.Scanner so >64KB NDJSON frames never fail.
	br := bufio.NewReaderSize(r, 256*1024)
	for {
		line, err := br.ReadBytes('\n')
		if len(line) > 0 {
			trimmed := bytes.TrimSpace(line)
			if len(trimmed) > 0 && trimmed[0] == '{' {
				var msg RawMessage
				if uerr := json.Unmarshal(trimmed, &msg); uerr == nil {
					msg.Raw = append(json.RawMessage(nil), trimmed...)
					p.dispatch(msg)
				}
			}
		}
		if err != nil {
			p.err = p.cmd.Wait()
			p.failPending()
			return
		}
	}
}

func (p *Process) dispatch(msg RawMessage) {
	hasID := len(msg.ID) > 0 && string(msg.ID) != "null"
	// 1. JSON-RPC Response (has id, no method)
	if hasID && msg.Method == "" && msg.Type != "control_request" {
		key := normalizeID(msg.ID)
		p.pendingMu.Lock()
		ch, ok := p.pending[key]
		if ok {
			delete(p.pending, key)
		}
		p.pendingMu.Unlock()
		if ok {
			ch <- msg
			close(ch)
			return
		}
	}

	// 2. JSON-RPC Server->Client Reverse Request (has id AND method)
	if hasID && msg.Method != "" {
		if p.onServerReq != nil {
			go func(m RawMessage) {
				res, err := p.onServerReq(m)
				if err != nil {
					_ = p.SendRaw(map[string]any{
						"jsonrpc": "2.0",
						"id":      json.RawMessage(m.ID),
						"error":   map[string]any{"code": -32000, "message": err.Error()},
					})
					return
				}
				if res != nil {
					_ = p.SendRaw(map[string]any{
						"jsonrpc": "2.0",
						"id":      json.RawMessage(m.ID),
						"result":  res,
					})
				}
			}(msg)
		}
		if p.onLine != nil {
			p.onLine(msg)
		}
		return
	}

	// 3. Notifications or non-JSON-RPC NDJSON frames (Claude / agy stream-json)
	if p.onLine != nil {
		p.onLine(msg)
	}
}

func (p *Process) failPending() {
	p.pendingMu.Lock()
	defer p.pendingMu.Unlock()
	for k, ch := range p.pending {
		close(ch)
		delete(p.pending, k)
	}
}

func normalizeID(raw json.RawMessage) string {
	s := strings.TrimSpace(string(raw))
	var str string
	if json.Unmarshal(raw, &str) == nil {
		return str
	}
	return s
}

// SendRaw serializes v as a single NDJSON line to stdin.
func (p *Process) SendRaw(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	p.wmu.Lock()
	defer p.wmu.Unlock()
	if _, err := p.stdin.Write(append(b, '\n')); err != nil {
		return err
	}
	return nil
}

// Call sends a standard JSON-RPC 2.0 request and waits for the matching response.
func (p *Process) Call(ctx context.Context, method string, params any) (RawMessage, error) {
	id := p.nextID.Add(1)
	key := fmt.Sprintf("%d", id)
	ch := make(chan RawMessage, 1)

	p.pendingMu.Lock()
	p.pending[key] = ch
	p.pendingMu.Unlock()

	req := map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  method,
	}
	if params != nil {
		req["params"] = params
	}
	if err := p.SendRaw(req); err != nil {
		p.pendingMu.Lock()
		delete(p.pending, key)
		p.pendingMu.Unlock()
		return RawMessage{}, err
	}

	select {
	case msg, ok := <-ch:
		if !ok {
			return RawMessage{}, fmt.Errorf("process exited while waiting for %s (stderr=%s)", method, p.StderrTail(3))
		}
		if len(msg.Error) > 0 && string(msg.Error) != "null" {
			return msg, fmt.Errorf("rpc error for %s: %s", method, string(msg.Error))
		}
		return msg, nil
	case <-ctx.Done():
		p.pendingMu.Lock()
		delete(p.pending, key)
		p.pendingMu.Unlock()
		return RawMessage{}, fmt.Errorf("timeout waiting for %s: %w", method, ctx.Err())
	}
}

// CallFactory sends a Factory Droid stream-jsonrpc request (with string id + type + factoryApiVersion).
func (p *Process) CallFactory(ctx context.Context, method string, params any) (RawMessage, error) {
	id := fmt.Sprintf("%d", p.nextID.Add(1))
	ch := make(chan RawMessage, 1)

	p.pendingMu.Lock()
	p.pending[id] = ch
	p.pendingMu.Unlock()

	req := map[string]any{
		"jsonrpc":           "2.0",
		"id":                id,
		"type":              "request",
		"factoryApiVersion": "1.0.0",
		"method":            method,
		"params":            params,
	}
	if params == nil {
		req["params"] = map[string]any{}
	}
	if err := p.SendRaw(req); err != nil {
		p.pendingMu.Lock()
		delete(p.pending, id)
		p.pendingMu.Unlock()
		return RawMessage{}, err
	}

	select {
	case msg, ok := <-ch:
		if !ok {
			return RawMessage{}, fmt.Errorf("droid exited waiting for %s (stderr=%s)", method, p.StderrTail(3))
		}
		if len(msg.Error) > 0 && string(msg.Error) != "null" {
			return msg, fmt.Errorf("droid rpc error for %s: %s", method, string(msg.Error))
		}
		return msg, nil
	case <-ctx.Done():
		p.pendingMu.Lock()
		delete(p.pending, id)
		p.pendingMu.Unlock()
		return RawMessage{}, fmt.Errorf("timeout waiting for droid %s: %w", method, ctx.Err())
	}
}

// Notify sends a JSON-RPC notification (no id).
func (p *Process) Notify(method string, params any) error {
	req := map[string]any{
		"jsonrpc": "2.0",
		"method":  method,
	}
	if params != nil {
		req["params"] = params
	}
	return p.SendRaw(req)
}

// CloseStdin signals EOF to the child process.
func (p *Process) CloseStdin() error {
	p.wmu.Lock()
	defer p.wmu.Unlock()
	return p.stdin.Close()
}

// Wait waits for the child process to finish or ctx to cancel.
func (p *Process) Wait(ctx context.Context) error {
	select {
	case <-p.done:
		return p.err
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Close cleanly shuts down the subprocess, killing it after a short grace period.
func (p *Process) Close() error {
	_ = p.CloseStdin()
	select {
	case <-p.done:
		return p.err
	case <-time.After(1500 * time.Millisecond):
		if p.cmd.Process != nil {
			_ = p.cmd.Process.Kill()
		}
		<-p.done
		return errors.New("process killed on close")
	}
}

func (p *Process) StderrTail(n int) string {
	p.stderrMu.Lock()
	defer p.stderrMu.Unlock()
	if len(p.stderr) == 0 {
		return ""
	}
	start := len(p.stderr) - n
	if start < 0 {
		start = 0
	}
	return strings.Join(p.stderr[start:], " | ")
}
