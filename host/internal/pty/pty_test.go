package pty

import (
	"bytes"
	"encoding/base64"
	"io"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"cc-agent/host/internal/power"
	"cc-agent/host/internal/protocol"
)

type fakePlatformInhibitor struct {
	mu       sync.Mutex
	acquires int
	releases int
}

func (f *fakePlatformInhibitor) AcquirePlatform() error {
	f.mu.Lock()
	f.acquires++
	f.mu.Unlock()
	return nil
}

func (f *fakePlatformInhibitor) ReleasePlatform() error {
	f.mu.Lock()
	f.releases++
	f.mu.Unlock()
	return nil
}

func TestPTYOpenEchoResizeGuardClose(t *testing.T) {
	fakePower := &fakePlatformInhibitor{}
	inhibitor := power.NewInhibitorWithPlatform(0, fakePower)

	var mu sync.Mutex
	var combined strings.Builder
	gotCh := make(chan struct{}, 1)

	mgr := NewManager("hst_test", inhibitor, func(ev protocol.PtyOutputEvent) {
		if ev.DataBase64 != "" {
			if raw, err := base64.StdEncoding.DecodeString(ev.DataBase64); err == nil {
				mu.Lock()
				combined.Write(raw)
				txt := combined.String()
				mu.Unlock()
				if strings.Contains(txt, "cc_pty_verified_42") {
					select {
					case gotCh <- struct{}{}:
					default:
					}
				}
			}
		}
	})
	defer mgr.CloseAll()

	shell := "/bin/sh"
	eol := "\n"
	if runtime.GOOS == "windows" {
		shell = `C:\Windows\System32\cmd.exe`
		eol = "\r"
	}

	if err := mgr.Open(OpenOptions{
		PtyID: "pty_1",
		Shell: shell,
		Cols:  80,
		Rows:  24,
	}); err != nil {
		t.Fatalf("Open PTY failed: %v", err)
	}

	if mgr.ActiveCount() != 1 {
		t.Fatalf("expected ActiveCount=1, got %d", mgr.ActiveCount())
	}
	if !inhibitor.Active() {
		t.Fatalf("expected sleep inhibitor active while PTY is open")
	}

	if err := mgr.Resize("pty_1", 100, 30); err != nil {
		t.Fatalf("Resize failed: %v", err)
	}

	// Allow ConPTY/shell brief initialization settle before sending input
	time.Sleep(300 * time.Millisecond)

	// Verify power guard blocks shutdown even over interactive PTY (plain, Tab-separated, and Bracketed Paste)
	if err := mgr.Write("pty_1", []byte("shutdown -h now"+eol)); err == nil {
		t.Fatalf("expected shutdown command to be blocked by guard")
	}
	if err := mgr.Write("pty_1", []byte("shutdown\t-h\tnow"+eol)); err == nil {
		t.Fatalf("expected Tab-separated shutdown command to be blocked by guard")
	}
	if err := mgr.Write("pty_1", []byte("\x1b[200~shutdown -h now\x1b[201~"+eol)); err == nil {
		t.Fatalf("expected Bracketed-Paste shutdown command to be blocked by guard")
	}

	// Verify normal echo passes through cleanly
	if err := mgr.Write("pty_1", []byte("echo cc_pty_verified_42"+eol)); err != nil {
		t.Fatalf("Write echo failed: %v", err)
	}

	select {
	case <-gotCh:
	case <-time.After(10 * time.Second):
		mu.Lock()
		out := combined.String()
		mu.Unlock()
		t.Fatalf("timed out waiting for PTY echo output; got=%q", out)
	}

	if err := mgr.Close("pty_1"); err != nil {
		t.Fatalf("Close failed: %v", err)
	}
	if mgr.ActiveCount() != 0 {
		t.Fatalf("expected ActiveCount=0 after Close, got %d", mgr.ActiveCount())
	}
	if inhibitor.Active() {
		t.Fatalf("expected sleep inhibitor released after Close")
	}
}

type recordingPlatformSession struct {
	mu     sync.Mutex
	writes [][]byte
}

func (r *recordingPlatformSession) Read(_ []byte) (int, error) {
	return 0, io.EOF
}

func (r *recordingPlatformSession) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	cp := make([]byte, len(p))
	copy(cp, p)
	r.writes = append(r.writes, cp)
	return len(p), nil
}

func (r *recordingPlatformSession) Close() error              { return nil }
func (r *recordingPlatformSession) Resize(_, _ int) error     { return nil }
func (r *recordingPlatformSession) WaitExitCode() int         { return 0 }
func (r *recordingPlatformSession) joinedWrites() []byte {
	r.mu.Lock()
	defer r.mu.Unlock()
	return bytes.Join(r.writes, nil)
}

func newTestManagerWithRecordingSession(ptyID string) (*Manager, *recordingPlatformSession) {
	plat := &recordingPlatformSession{}
	mgr := NewManager("hst_guard_unit", nil, nil)
	mgr.sessions[ptyID] = &managedSession{
		id:   ptyID,
		plat: plat,
	}
	return mgr, plat
}

func TestManagerWriteGuardBoundaries(t *testing.T) {
	blockedCases := []struct {
		name   string
		chunks []string
	}{
		{"tab separated unix shutdown", []string{"shutdown\t-h\tnow\n"}},
		{"leading and internal tabs with sudo reboot", []string{"\tsudo\t-u\troot\treboot\r"}},
		{"tab separated windows powershell stop-computer", []string{"powershell\t-Command\t\"Stop-Computer -Force\"\r"}},
		{"bracketed paste single write", []string{"\x1b[200~shutdown -h now\x1b[201~\r"}},
		{"bracketed paste windows full path shutdown", []string{"\x1b[200~C:\\Windows\\System32\\shutdown.exe /s /t 0\x1b[201~\r"}},
		{"bracketed paste split across chunks", []string{"\x1b[20", "0~shutdown\t", "-h now\x1b[2", "01~\n"}},
		{"multiline bracketed paste with blocked second line", []string{"\x1b[200~echo preflight_ok\nreboot\x1b[201~\n"}},
		{"trailing arrow CSI sequence does not corrupt command token", []string{"reboot\x1b[D\n"}},
		{"trailing SS3 cursor sequence does not corrupt command token", []string{"poweroff\x1bOD\n"}},
		{"cursor left CSI insertion reconstructs shutdown command", []string{"shutnow", "\x1b[3D", "down -h ", "\r"}},
		{"home CSI insertion reconstructs shutdown command", []string{" -h now\x1b[Hshutdown\n"}},
		{"forward delete CSI key reconstructs shutdown command", []string{"shutXdown -h now\x1b[12D\x1b[3~\n"}},
		{"standalone ESC prefix before shutdown", []string{"\x1bshutdown /s /t 0\r"}},
		{"standalone ESC after safe prefix clears cmd.exe line into shutdown", []string{"echo safe\x1bshutdown /s /t 0\r"}},
		{"unterminated CSI right before newline still inspects command", []string{"shutdown -h now\x1b[\r"}},
		{"OSC title escape sequence before blocked command", []string{"\x1b]0;term-title\x07systemctl reboot\n"}},
		{"long >4KB prefix cannot truncate trailing chained shutdown", []string{"echo " + strings.Repeat("a", 8192) + "; shutdown -h now\n"}},
	}

	for _, tc := range blockedCases {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			mgr, plat := newTestManagerWithRecordingSession("pty_guard")
			var lastErr error
			for i, chunk := range tc.chunks {
				err := mgr.Write("pty_guard", []byte(chunk))
				if i < len(tc.chunks)-1 {
					if err != nil {
						t.Fatalf("unexpected early error on chunk %d: %v", i, err)
					}
				} else {
					lastErr = err
				}
			}
			if lastErr == nil {
				t.Fatalf("expected %q (%v) to be BLOCKED by PTY power guard, got nil (forwarded=%q)", tc.name, tc.chunks, string(plat.joinedWrites()))
			}
			forwarded := plat.joinedWrites()
			if len(tc.chunks) == 1 {
				if len(forwarded) != 0 {
					t.Fatalf("expected zero bytes forwarded on single-chunk blocked write, got %q", string(forwarded))
				}
			} else {
				// Multi-chunk writes must never forward the final executing CR/LF and must close bracketed paste if opened.
				if bytes.HasSuffix(forwarded, []byte("\r")) || bytes.HasSuffix(forwarded, []byte("\n")) {
					t.Fatalf("expected final newline to be withheld on blocked multi-chunk write, got %q", string(forwarded))
				}
				if bytes.Contains(forwarded, []byte("\x1b[200~")) && !bytes.Contains(forwarded, []byte("\x1b[201~")) {
					t.Fatalf("expected bracketed paste mode to be closed on cleanup after multi-chunk block, got %q", string(forwarded))
				}
			}
		})
	}

	allowedCases := []struct {
		name   string
		chunks []string
	}{
		{"tab separated safe command", []string{"git\tstatus\t--short\n"}},
		{"bracketed paste git commit mentioning shutdown", []string{"\x1b[200~git commit -m \"fix graceful shutdown and reboot recovery\"\x1b[201~\r"}},
		{"utf8 CJK with 0x9b continuation byte", []string{"echo 牛看_utf8_safe\n"}},
		{"blocked word erased via backspace before enter", []string{"reboot", "\x7f\x7f\x7f\x7f\x7f\x7f", "echo safe_after_backspace\n"}},
	}

	for _, tc := range allowedCases {
		t.Run("allowed/"+tc.name, func(t *testing.T) {
			mgr, plat := newTestManagerWithRecordingSession("pty_allow")
			var want strings.Builder
			for _, chunk := range tc.chunks {
				want.WriteString(chunk)
				if err := mgr.Write("pty_allow", []byte(chunk)); err != nil {
					t.Fatalf("expected safe command %q to be allowed, got error: %v", tc.name, err)
				}
			}
			if got := string(plat.joinedWrites()); got != want.String() {
				t.Fatalf("expected byte-exact forwarding %q, got %q", want.String(), got)
			}
		})
	}
}
