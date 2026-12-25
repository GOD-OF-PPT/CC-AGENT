package pty

import (
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"unicode/utf8"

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

type vtEscState uint8

const (
	vtEscNone vtEscState = iota
	vtEscSeen
	vtEscCSI
	vtEscSS3
	vtEscString
	vtEscStringEsc
)

const (
	maxLineInspectBytes = 64 * 1024
	maxCSIBufBytes      = 32
	maxVTStringBytes    = 4096
)

type managedSession struct {
	id                  string
	plat                platformSession
	lineMu              sync.Mutex
	lineBuf             []byte
	lineCursor          int
	escState            vtEscState
	csiBuf              []byte
	vtStringLen         int
	inBracketedPaste    bool
	ptyInBracketedPaste bool
	sentOnLine          bool
	closed              bool
}

func (s *managedSession) resetLine() {
	s.lineBuf = s.lineBuf[:0]
	s.lineCursor = 0
	s.sentOnLine = false
}

func (s *managedSession) clampCursor() {
	if s.lineCursor < 0 {
		s.lineCursor = 0
	} else if s.lineCursor > len(s.lineBuf) {
		s.lineCursor = len(s.lineBuf)
	}
}

func (s *managedSession) insertLineByte(b byte) {
	s.clampCursor()
	if len(s.lineBuf) >= maxLineInspectBytes {
		head := maxLineInspectBytes / 2
		tail := maxLineInspectBytes / 4
		tailStart := len(s.lineBuf) - tail
		keep := make([]byte, 0, head+1+tail+1)
		keep = append(keep, s.lineBuf[:head]...)
		keep = append(keep, ' ')
		keep = append(keep, s.lineBuf[tailStart:]...)
		dropped := tailStart - (head + 1)
		s.lineBuf = keep
		if s.lineCursor > tailStart {
			s.lineCursor -= dropped
		} else if s.lineCursor > head {
			s.lineCursor = head + 1
		}
		s.clampCursor()
	}
	if s.lineCursor == len(s.lineBuf) {
		s.lineBuf = append(s.lineBuf, b)
	} else {
		s.lineBuf = append(s.lineBuf, 0)
		copy(s.lineBuf[s.lineCursor+1:], s.lineBuf[s.lineCursor:])
		s.lineBuf[s.lineCursor] = b
	}
	s.lineCursor++
}

func prevRuneIdx(buf []byte, idx int) int {
	if idx <= 0 {
		return 0
	}
	if idx > len(buf) {
		idx = len(buf)
	}
	i := idx - 1
	for i > 0 && (buf[i]&0xc0) == 0x80 && idx-i < 4 {
		i--
	}
	return i
}

func nextRuneIdx(buf []byte, idx int) int {
	if idx >= len(buf) {
		return len(buf)
	}
	if idx < 0 {
		idx = 0
	}
	_, size := utf8.DecodeRune(buf[idx:])
	if size <= 0 {
		size = 1
	}
	if idx+size > len(buf) {
		return len(buf)
	}
	return idx + size
}

func isWordByte(b byte) bool {
	return b != ' ' && b != '\t' && b != '\n' && b != '\r'
}

func prevWordIdx(buf []byte, idx int) int {
	if idx <= 0 {
		return 0
	}
	if idx > len(buf) {
		idx = len(buf)
	}
	i := idx
	for i > 0 && !isWordByte(buf[i-1]) {
		i--
	}
	for i > 0 && isWordByte(buf[i-1]) {
		i--
	}
	return i
}

func nextWordIdx(buf []byte, idx int) int {
	if idx >= len(buf) {
		return len(buf)
	}
	if idx < 0 {
		idx = 0
	}
	i := idx
	for i < len(buf) && !isWordByte(buf[i]) {
		i++
	}
	for i < len(buf) && isWordByte(buf[i]) {
		i++
	}
	return i
}

func (s *managedSession) deleteBackwardRune() {
	s.clampCursor()
	if s.lineCursor == 0 {
		return
	}
	prev := prevRuneIdx(s.lineBuf, s.lineCursor)
	s.lineBuf = append(s.lineBuf[:prev], s.lineBuf[s.lineCursor:]...)
	s.lineCursor = prev
}

func (s *managedSession) deleteForwardRune() {
	s.clampCursor()
	if s.lineCursor >= len(s.lineBuf) {
		return
	}
	next := nextRuneIdx(s.lineBuf, s.lineCursor)
	s.lineBuf = append(s.lineBuf[:s.lineCursor], s.lineBuf[next:]...)
}

func (s *managedSession) deleteBackwardWord() {
	s.clampCursor()
	if s.lineCursor == 0 {
		return
	}
	prev := prevWordIdx(s.lineBuf, s.lineCursor)
	s.lineBuf = append(s.lineBuf[:prev], s.lineBuf[s.lineCursor:]...)
	s.lineCursor = prev
}

func parseCSICountAndMod(params string) (int, int) {
	if params == "" {
		return 1, 0
	}
	parts := strings.Split(params, ";")
	count := 1
	if n, err := strconv.Atoi(parts[0]); err == nil && n > 0 {
		if n > maxLineInspectBytes {
			n = maxLineInspectBytes
		}
		count = n
	}
	mod := 0
	if len(parts) >= 2 {
		if m, err := strconv.Atoi(parts[1]); err == nil && m > 0 {
			mod = m
		}
	}
	return count, mod
}

func (s *managedSession) handleCSI(params string, final byte) {
	switch final {
	case '~':
		code := params
		if semi := strings.IndexByte(params, ';'); semi >= 0 {
			code = params[:semi]
		}
		switch code {
		case "200":
			s.inBracketedPaste = true
		case "201":
			s.inBracketedPaste = false
		case "1", "7":
			if !s.inBracketedPaste {
				s.lineCursor = 0
			}
		case "4", "8":
			if !s.inBracketedPaste {
				s.lineCursor = len(s.lineBuf)
			}
		case "3":
			if !s.inBracketedPaste {
				s.deleteForwardRune()
			}
		}
	case 'D':
		if !s.inBracketedPaste {
			s.clampCursor()
			count, mod := parseCSICountAndMod(params)
			for i := 0; i < count && s.lineCursor > 0; i++ {
				if mod == 3 || mod == 5 {
					s.lineCursor = prevWordIdx(s.lineBuf, s.lineCursor)
				} else {
					s.lineCursor = prevRuneIdx(s.lineBuf, s.lineCursor)
				}
			}
		}
	case 'C':
		if !s.inBracketedPaste {
			s.clampCursor()
			count, mod := parseCSICountAndMod(params)
			for i := 0; i < count && s.lineCursor < len(s.lineBuf); i++ {
				if mod == 3 || mod == 5 {
					s.lineCursor = nextWordIdx(s.lineBuf, s.lineCursor)
				} else {
					s.lineCursor = nextRuneIdx(s.lineBuf, s.lineCursor)
				}
			}
		}
	case 'H':
		if !s.inBracketedPaste {
			s.lineCursor = 0
		}
	case 'F':
		if !s.inBracketedPaste {
			s.lineCursor = len(s.lineBuf)
		}
	}
}

func (s *managedSession) handleSS3(final byte) {
	if s.inBracketedPaste {
		return
	}
	switch final {
	case 'D':
		s.clampCursor()
		s.lineCursor = prevRuneIdx(s.lineBuf, s.lineCursor)
	case 'C':
		s.clampCursor()
		s.lineCursor = nextRuneIdx(s.lineBuf, s.lineCursor)
	case 'H':
		s.lineCursor = 0
	case 'F':
		s.lineCursor = len(s.lineBuf)
	}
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
		// Advance VT/ANSI input escape state machine first so Bracketed Paste
		// (\x1b[200~...\x1b[201~), CSI cursor sequences (\x1b[D, \x1b[3~), SS3,
		// and OSC frames never pollute command tokens or swallow newlines.
		if sess.escState != vtEscNone {
			reprocessGround := false
			switch sess.escState {
			case vtEscSeen:
				switch b {
				case '[':
					sess.escState = vtEscCSI
					sess.csiBuf = sess.csiBuf[:0]
				case 'O':
					sess.escState = vtEscSS3
				case ']':
					sess.escState = vtEscString
					sess.vtStringLen = 0
				case 0x1b:
					// Stay in vtEscSeen on repeated ESC.
				case 0x7f, 0x08:
					sess.escState = vtEscNone
					if !sess.inBracketedPaste {
						sess.deleteBackwardWord()
					}
				default:
					sess.escState = vtEscNone
					// On Windows cmd.exe standalone ESC clears the active input line without
					// consuming the next character, whereas on Unix shells prior bytes remain.
					// Separating segments with '\n' ensures guard.CheckCommand inspects both.
					if len(sess.lineBuf) > 0 && b != '\r' && b != '\n' {
						sess.lineCursor = len(sess.lineBuf)
						sess.insertLineByte('\n')
					}
					reprocessGround = true
				}
			case vtEscCSI:
				if b >= 0x20 && b <= 0x3f {
					if len(sess.csiBuf) < maxCSIBufBytes {
						sess.csiBuf = append(sess.csiBuf, b)
					}
				} else if b >= 0x40 && b <= 0x7e {
					params := string(sess.csiBuf)
					sess.csiBuf = sess.csiBuf[:0]
					sess.escState = vtEscNone
					sess.handleCSI(params, b)
				} else if b == 0x1b {
					sess.csiBuf = sess.csiBuf[:0]
					sess.escState = vtEscSeen
				} else {
					sess.csiBuf = sess.csiBuf[:0]
					sess.escState = vtEscNone
					reprocessGround = true
				}
			case vtEscSS3:
				if b >= 0x40 && b <= 0x7e {
					sess.escState = vtEscNone
					sess.handleSS3(b)
				} else if b == 0x1b {
					sess.escState = vtEscSeen
				} else {
					sess.escState = vtEscNone
					reprocessGround = true
				}
			case vtEscString:
				if b == 0x07 {
					sess.escState = vtEscNone
				} else if b == 0x1b {
					sess.escState = vtEscStringEsc
				} else if b == '\r' || b == '\n' || b == 0x03 {
					sess.escState = vtEscNone
					reprocessGround = true
				} else {
					sess.vtStringLen++
					if sess.vtStringLen > maxVTStringBytes {
						sess.escState = vtEscNone
					}
				}
			case vtEscStringEsc:
				if b == '\\' {
					sess.escState = vtEscNone
				} else if b == '[' {
					sess.escState = vtEscCSI
					sess.csiBuf = sess.csiBuf[:0]
				} else if b == 0x1b {
					// Stay in vtEscStringEsc.
				} else {
					sess.escState = vtEscNone
					reprocessGround = true
				}
			}

			if !reprocessGround {
				forward = append(forward, b)
				continue
			}
		}

		switch b {
		case 0x1b:
			sess.escState = vtEscSeen
			sess.csiBuf = sess.csiBuf[:0]
			forward = append(forward, b)
		case '\r', '\n':
			line := strings.TrimSpace(string(sess.lineBuf))
			hadPriorBytes := sess.sentOnLine
			wasPtyBracketed := sess.ptyInBracketedPaste
			sess.resetLine()
			if line != "" {
				if dec := guard.CheckCommand(line); !dec.Allowed {
					sess.inBracketedPaste = false
					sess.ptyInBracketedPaste = false
					sess.escState = vtEscNone
					sess.csiBuf = sess.csiBuf[:0]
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
					if hadPriorBytes || wasPtyBracketed {
						cancelByte := byte(0x15) // Ctrl+U clears line in Unix shells
						if runtime.GOOS == "windows" {
							cancelByte = 0x1b // ESC clears input line in Windows cmd.exe
						}
						var cleanup []byte
						if wasPtyBracketed {
							cleanup = append(cleanup, "\x1b[201~"...)
						}
						cleanup = append(cleanup, cancelByte)
						_, _ = sess.plat.Write(cleanup)
					}
					return fmt.Errorf("command blocked by power guard: %s", dec.Rule)
				}
			}
			forward = append(forward, b)
		case '\t':
			// Preserve Tab (0x09) as a shell token separator so "shutdown\t-h\tnow"
			// never concatenates into "shutdown-hnow" and bypasses guard.CheckCommand.
			sess.insertLineByte('\t')
			forward = append(forward, b)
		case 0x7f, 0x08: // Backspace / Ctrl+H
			sess.deleteBackwardRune()
			forward = append(forward, b)
		case 0x04: // Ctrl+D deletes character under cursor when line is non-empty
			if !sess.inBracketedPaste && len(sess.lineBuf) > 0 {
				sess.deleteForwardRune()
			}
			forward = append(forward, b)
		case 0x01: // Ctrl+A moves cursor to start of line
			if !sess.inBracketedPaste {
				sess.lineCursor = 0
			}
			forward = append(forward, b)
		case 0x05: // Ctrl+E moves cursor to end of line
			if !sess.inBracketedPaste {
				sess.lineCursor = len(sess.lineBuf)
			}
			forward = append(forward, b)
		case 0x02: // Ctrl+B moves cursor left one character
			if !sess.inBracketedPaste {
				sess.clampCursor()
				sess.lineCursor = prevRuneIdx(sess.lineBuf, sess.lineCursor)
			}
			forward = append(forward, b)
		case 0x06: // Ctrl+F moves cursor right one character
			if !sess.inBracketedPaste {
				sess.clampCursor()
				sess.lineCursor = nextRuneIdx(sess.lineBuf, sess.lineCursor)
			}
			forward = append(forward, b)
		case 0x03: // Ctrl+C discards active line buffer
			sess.inBracketedPaste = false
			sess.resetLine()
			forward = append(forward, b)
		case 0x15: // Ctrl+U clears backward to line start on Unix termios/readline (ignored by Windows cmd.exe)
			if runtime.GOOS != "windows" && !sess.inBracketedPaste {
				sess.clampCursor()
				sess.lineBuf = append(sess.lineBuf[:0], sess.lineBuf[sess.lineCursor:]...)
				sess.lineCursor = 0
				if len(sess.lineBuf) == 0 && !sess.sentOnLine {
					sess.sentOnLine = false
				}
			}
			forward = append(forward, b)
		default:
			if b >= 0x20 {
				sess.insertLineByte(b)
			}
			forward = append(forward, b)
		}
	}

	if len(forward) == 0 {
		return nil
	}
	if len(sess.lineBuf) > 0 || sess.inBracketedPaste {
		sess.sentOnLine = true
	}
	sess.ptyInBracketedPaste = sess.inBracketedPaste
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
