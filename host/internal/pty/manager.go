package pty

import (
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"runtime"
	"strings"
	"sync"

	"cc-agent/host/internal/guard"
	"cc-agent/host/internal/power"
	"cc-agent/host/internal/protocol"
)

type OpenOptions struct {
	PtyID string
	Cwd   string
	Shell string
	Cols  int
	Rows  int
}

type platformSession interface {
	io.ReadWriteCloser
	Resize(cols, rows int) error
	WaitExitCode() int
}

type managedSession struct {
	id         string
	plat       platformSession
	lineMu     sync.Mutex
	lineBuf    []byte
	sentOnLine bool
	closed     bool
}

type OutputCallback func(ev protocol.PtyOutputEvent)

// Manager owns active interactive PTY sessions, coordinates sleep inhibition
// (FR-HOST-05) and enforces shutdown/reboot hard guard (FR-HOST-06).
type Manager struct {
	hostID    string
	inhibitor *power.Inhibitor
	onOutput  OutputCallback

	mu       sync.Mutex
	sessions map[string]*managedSession
}

func NewManager(hostID string, inhibitor *power.Inhibitor, onOutput OutputCallback) *Manager {
	return &Manager{
		hostID:    hostID,
		inhibitor: inhibitor,
		onOutput:  onOutput,
		sessions:  make(map[string]*managedSession),
	}
}

func (m *Manager) ActiveCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.sessions)
}

func (m *Manager) Open(opts OpenOptions) error {
	if opts.PtyID == "" {
		return errors.New("ptyId is required")
	}
	if opts.Shell != "" {
		if dec := guard.CheckCommand(opts.Shell); !dec.Allowed {
			return fmt.Errorf("shell blocked by power guard (%s): %s", dec.Rule, dec.Reason)
		}
	}
	if opts.Cols <= 0 {
		opts.Cols = 80
	}
	if opts.Rows <= 0 {
		opts.Rows = 24
	}

	m.mu.Lock()
	if _, exists := m.sessions[opts.PtyID]; exists {
		m.mu.Unlock()
		return fmt.Errorf("pty session %s already open", opts.PtyID)
	}
	m.mu.Unlock()

	plat, err := startPlatformPTY(opts)
	if err != nil {
		return err
	}

	if m.inhibitor != nil {
		_ = m.inhibitor.Acquire()
	}

	sess := &managedSession{
		id:   opts.PtyID,
		plat: plat,
	}

	m.mu.Lock()
	m.sessions[opts.PtyID] = sess
	m.mu.Unlock()

	go m.readLoop(sess)
	return nil
}

func (m *Manager) readLoop(sess *managedSession) {
	buf := make([]byte, 4096)
	for {
		n, err := sess.plat.Read(buf)
		if n > 0 && m.onOutput != nil {
			chunk := make([]byte, n)
			copy(chunk, buf[:n])
			m.onOutput(protocol.PtyOutputEvent{
				PtyID:      sess.id,
				HostID:     m.hostID,
				DataBase64: base64.StdEncoding.EncodeToString(chunk),
			})
		}
		if err != nil {
			break
		}
	}

	exitCode := int64(sess.plat.WaitExitCode())
	_ = sess.plat.Close()

	m.mu.Lock()
	_, existed := m.sessions[sess.id]
	delete(m.sessions, sess.id)
	sess.closed = true
	m.mu.Unlock()

	if existed && m.inhibitor != nil {
		_ = m.inhibitor.Release()
	}

	if m.onOutput != nil {
		m.onOutput(protocol.PtyOutputEvent{
			PtyID:    sess.id,
			HostID:   m.hostID,
			Closed:   true,
			ExitCode: &exitCode,
		})
	}
}

func (m *Manager) WriteBase64(ptyID, dataBase64 string) error {
	raw, err := base64.StdEncoding.DecodeString(dataBase64)
	if err != nil {
		return fmt.Errorf("decode pty input: %w", err)
	}
	return m.Write(ptyID, raw)
}

// Write inspects completed interactive lines against guard.CheckCommand before
// delivering newline/enter bytes to the PTY (FR-HOST-06).
func (m *Manager) Write(ptyID string, data []byte) error {
	m.mu.Lock()
	sess, ok := m.sessions[ptyID]
	m.mu.Unlock()
	if !ok {
		return fmt.Errorf("pty session %s not found", ptyID)
	}

	sess.lineMu.Lock()
	defer sess.lineMu.Unlock()

	forward := make([]byte, 0, len(data))
	for _, b := range data {
		switch b {
		case '\r', '\n':
			line := strings.TrimSpace(string(sess.lineBuf))
			hadPriorBytes := sess.sentOnLine
			sess.lineBuf = sess.lineBuf[:0]
			sess.sentOnLine = false
			if line != "" {
				if dec := guard.CheckCommand(line); !dec.Allowed {
					if m.onOutput != nil {
						warn := fmt.Sprintf("\r\n\x1b[31m[CC-AGENT GUARD BLOCKED (%s)] %s\x1b[0m\r\n", dec.Rule, dec.Reason)
						m.onOutput(protocol.PtyOutputEvent{
							PtyID:      sess.id,
							HostID:     m.hostID,
							DataBase64: base64.StdEncoding.EncodeToString([]byte(warn)),
						})
					}
					// Only send a safe line-clear key if earlier characters of this line
					// were already delivered to the PTY in prior interactive writes.
					// Never send Ctrl+C (0x03) on Windows ConPTY as it terminates cmd.exe.
					if hadPriorBytes {
						cancelByte := byte(0x15) // Ctrl+U clears line in Unix shells
						if runtime.GOOS == "windows" {
							cancelByte = 0x1b // ESC clears input line in Windows cmd.exe
						}
						_, _ = sess.plat.Write([]byte{cancelByte})
					}
					return fmt.Errorf("command blocked by power guard: %s", dec.Rule)
				}
			}
			forward = append(forward, b)
		case 0x7f, 0x08: // backspace
			if len(sess.lineBuf) > 0 {
				sess.lineBuf = sess.lineBuf[:len(sess.lineBuf)-1]
			}
			forward = append(forward, b)
		case 0x03, 0x15: // Ctrl+C / Ctrl+U clears line buffer
			sess.lineBuf = sess.lineBuf[:0]
			sess.sentOnLine = false
			forward = append(forward, b)
		default:
			if b >= 0x20 && len(sess.lineBuf) < 4096 {
				sess.lineBuf = append(sess.lineBuf, b)
			}
			forward = append(forward, b)
		}
	}

	if len(forward) == 0 {
		return nil
	}
	if len(sess.lineBuf) > 0 {
		sess.sentOnLine = true
	}
	_, err := sess.plat.Write(forward)
	return err
}

func (m *Manager) Resize(ptyID string, cols, rows int) error {
	m.mu.Lock()
	sess, ok := m.sessions[ptyID]
	m.mu.Unlock()
	if !ok {
		return fmt.Errorf("pty session %s not found", ptyID)
	}
	if cols <= 0 {
		cols = 80
	}
	if rows <= 0 {
		rows = 24
	}
	return sess.plat.Resize(cols, rows)
}

func (m *Manager) Close(ptyID string) error {
	m.mu.Lock()
	sess, ok := m.sessions[ptyID]
	delete(m.sessions, ptyID)
	m.mu.Unlock()
	if !ok {
		return nil
	}
	if m.inhibitor != nil {
		_ = m.inhibitor.Release()
	}
	return sess.plat.Close()
}

func (m *Manager) CloseAll() {
	m.mu.Lock()
	all := make([]*managedSession, 0, len(m.sessions))
	for id, s := range m.sessions {
		all = append(all, s)
		delete(m.sessions, id)
	}
	m.mu.Unlock()

	for _, s := range all {
		_ = s.plat.Close()
		if m.inhibitor != nil {
			_ = m.inhibitor.Release()
		}
	}
}
