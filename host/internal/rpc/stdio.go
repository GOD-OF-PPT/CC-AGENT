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
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// DefaultEnv returns a clean cross-platform subprocess environment ensuring
// user-scoped CLI bin directories are resolvable and nested Claude guards are stripped.
func DefaultEnv() []string {
	home, _ := os.UserHomeDir()
	var extras []string
	if runtime.GOOS == "windows" {
		if home != "" {
			extras = append(extras, filepath.Join(home, ".local", "bin"))
		}
		if appData := os.Getenv("APPDATA"); appData != "" {
			extras = append(extras, filepath.Join(appData, "npm"))
		}
	} else {
		if home != "" {
			extras = append(extras, filepath.Join(home, ".local", "bin"))
		}
		extras = append(extras, "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin")
	}

	sep := string(os.PathListSeparator)
	extraPath := strings.Join(extras, sep)
	base := os.Environ()
	out := make([]string, 0, len(base)+1)
	hasPath := false
	for _, kv := range base {
		upper := strings.ToUpper(kv)
		if strings.HasPrefix(upper, "CLAUDECODE=") || strings.HasPrefix(upper, "CLAUDE_CODE_ENTRYPOINT=") {
			continue
		}
		if strings.HasPrefix(upper, "PATH=") {
			hasPath = true
			eqIdx := strings.IndexByte(kv, '=')
			key := kv[:eqIdx]
			val := kv[eqIdx+1:]
			if extraPath != "" {
				out = append(out, key+"="+val+sep+extraPath)
			} else {
				out = append(out, kv)
			}
			continue
		}
		out = append(out, kv)
	}
	if !hasPath && extraPath != "" {
		out = append(out, "PATH="+extraPath)
	}
	return out
}

// ResolveBinary returns the CLI executable from envOverride if configured (used by Mock CLI tests),
// otherwise resolves defaultName via PATH.
func ResolveBinary(envOverride, defaultName string) (string, error) {
	if envOverride != "" {
		if v := strings.TrimSpace(os.Getenv(envOverride)); v != "" {
			return v, nil
		}
	}
	return exec.LookPath(defaultName)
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

type ServerRequestHandler func(msg RawMessage) (any, error)
type LineHandler func(msg RawMessage)

// Process wraps a bidirectional stdio NDJSON / JSON-RPC subprocess with no 64KB line limit.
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

func (p *Process) CloseStdin() error {
	p.wmu.Lock()
	defer p.wmu.Unlock()
	return p.stdin.Close()
}

func (p *Process) Done() <-chan struct{} {
	return p.done
}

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
