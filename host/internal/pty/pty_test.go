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
		{"interactive backslash continuation LF across chunks", []string{"shut\\\n", "down -h now\n"}},
		{"interactive backslash continuation CR across chunks", []string{"sudo \\\r", "reboot\r"}},
		{"interactive backslash continuation CRLF across chunks", []string{"sudo \\\r\n", "reboot\r\n"}},
		{"continuation lineEditFloor blocks backspace across physical newline", []string{"shut\\\n", "\x7f\x7f\x7f\x7f\x7f\x7fdown -h now\n"}},
		{"continuation lineEditFloor blocks Ctrl+W and Home across physical newline", []string{"shut\\\n", " -h now\x1b[H\x17down\n"}},
		{"even backslashes before newline do not fold into echo in single write", []string{"echo ok\\\\\nreboot\n"}},
		{"even backslashes before newline reset line and block next multi-chunk reboot", []string{"echo ok\\\\\n", "re", "boot\n"}},
		{"Ctrl+W word erase reconstructs shutdown", []string{"shut decoy", "\x17\x7f", "down -h now\n"}},
		{"Ctrl+W full line erase into reboot", []string{"echo harmless\x17\x17reboot\n"}},
		{"Ctrl+K kill-to-end reconstructs reboot", []string{"re_harmless_suffix", "\x1b[16D\x0b", "boot\n"}},
		{"Ctrl+K kill-to-end reconstructs systemctl reboot", []string{"systemctl re_harmless\x1b[9D\x0bboot\n"}},
		{">64KiB evicted middle command latched via overflowDecision", []string{
			"echo " + strings.Repeat("a", 34000) + "; shutdown -h now; echo " + strings.Repeat("b", 34000) + "\n",
		}},
		{">64KiB boundary-straddling command latched across second compaction", []string{
			"echo " + strings.Repeat("a", maxLineInspectBytes-9) + "; shut",
			"down -h now; echo " + strings.Repeat("b", 20000) + "\n",
		}},
		{">64KiB quote opened in head and closed in evicted cannot swallow tail reboot", []string{
			"echo \"" + strings.Repeat("a", 34000) + "\"; echo " + strings.Repeat("b", 34000) + "; reboot\n",
		}},
		{">64KiB quote opened in evicted and closed in tail cannot invert quotes over tail reboot", []string{
			"echo " + strings.Repeat("a", 34000) + "; echo \"" + strings.Repeat("b", 34000) + "\"; reboot; echo \"ok\"\n",
		}},
		{">64KiB subshell opened in head and closed in evicted cannot swallow tail poweroff", []string{
			"echo \"$(" + strings.Repeat("a", 34000) + ")\" " + strings.Repeat("b", 34000) + "; poweroff\n",
		}},
		{">64KiB wrapper in evicted with >16KiB space padding before tail flag", []string{
			"echo " + strings.Repeat("a", 34000) + "; wsl " + strings.Repeat(" ", 20000) + "--shutdown\n",
		}},
		{">64KiB bash -c single double-quoted payload spanning head evicted tail", []string{
			"bash -c \"echo " + strings.Repeat("a", 70000) + "; reboot\"\n",
		}},
		{">64KiB bash -c double-quoted evicted semicolon and systemctl before space-padded tail reboot", []string{
			"bash -c \"echo " + strings.Repeat("a", 34000) + "; systemctl " + strings.Repeat(" ", 34000) + "reboot\"\n",
		}},
		{">64KiB bash -c single-quoted evicted semicolon and systemctl before space-padded tail reboot", []string{
			"bash -c 'echo " + strings.Repeat("a", 34000) + "; systemctl " + strings.Repeat(" ", 34000) + "reboot'\n",
		}},
		{">64KiB bash -c double-quoted inner single-quote closed in evicted before tail reboot", []string{
			"bash -c \"echo '" + strings.Repeat("a", 34000) + "'; " + strings.Repeat(" ", 34000) + "reboot\"\n",
		}},
		{">64KiB bash -c double-quoted escaped inner quote closed in evicted before tail reboot", []string{
			"bash -c \"echo \\\"" + strings.Repeat("a", 34000) + "\\\"; " + strings.Repeat(" ", 34000) + "reboot\"\n",
		}},
		{">64KiB bash -c single-quoted unclosed inner subshell middle command latched before eviction", []string{
			"bash -c 'echo \"$(echo " + strings.Repeat("a", 34000) + "; shutdown -h now; echo " + strings.Repeat("b", 34000) + ")\"'\n",
		}},
		{">64KiB nested bash -c single-quoted sh -c double-quoted evicted wsl --shutdown", []string{
			"bash -c 'sh -c \"echo " + strings.Repeat("a", 34000) + "; wsl " + strings.Repeat(" ", 34000) + "--shutdown\"'\n",
		}},
		{">64KiB double-quoted subshell evicted semicolon and systemctl before space-padded tail reboot", []string{
			"echo \"$(echo " + strings.Repeat("a", 34000) + "; systemctl " + strings.Repeat(" ", 34000) + "reboot)\"\n",
		}},
		{">64KiB unquoted subshell evicted semicolon and wsl before space-padded tail --shutdown", []string{
			"echo $(echo " + strings.Repeat("a", 34000) + "; wsl " + strings.Repeat(" ", 34000) + "--shutdown)\n",
		}},
		{">64KiB double-quoted backtick evicted semicolon and systemctl before space-padded tail reboot", []string{
			"echo \"`echo " + strings.Repeat("a", 34000) + "; systemctl " + strings.Repeat(" ", 34000) + "reboot`\"\n",
		}},
		{">64KiB unquoted backtick evicted semicolon and poweroff in tail", []string{
			"echo `echo " + strings.Repeat("a", 34000) + "; " + strings.Repeat(" ", 34000) + "poweroff`\n",
		}},
		{">64KiB long env assignment before evicted wsl and space-padded tail --shutdown", []string{
			"env FOO=" + strings.Repeat("a", 34000) + " wsl " + strings.Repeat(" ", 34000) + "--shutdown\n",
		}},
		{">64KiB unclosed double-quoted subshell middle command latched via unwindLexStateToTop", []string{
			"echo \"$(echo " + strings.Repeat("a", 34000) + "; shutdown -h now; echo " + strings.Repeat("b", 34000) + ")\"\n",
		}},
		{">64KiB unclosed backtick subshell middle command latched via unwindLexStateToTop", []string{
			"echo \"`echo " + strings.Repeat("a", 34000) + "; poweroff; echo " + strings.Repeat("b", 34000) + "`\"\n",
		}},
		{">64KiB deep parenExtra inside subshell middle command latched before eviction", []string{
			"echo \"$(" + strings.Repeat("(", 20000) + "echo ok; shutdown -h now; echo " + strings.Repeat("a", 46000) + ")" + strings.Repeat(")", 20000) + "\"\n",
		}},
		{">64KiB deep parenExtra opened in head and closed in evicted cannot hide tail reboot", []string{
			"echo \"$(" + strings.Repeat("(", 20000) + "echo a" + strings.Repeat(")", 20000) + strings.Repeat("b", 26000) + "; reboot)\"\n",
		}},
		{">64KiB deep parenExtra opened in evicted and closed in tail cannot hide tail reboot", []string{
			"echo \"" + strings.Repeat("a", 32762) + "$(" + strings.Repeat("(", 16382) + "echo ok" + strings.Repeat(")", 16382) + "; reboot)\"\n",
		}},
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
		{"blocked word erased via Ctrl+W before enter", []string{"reboot", "\x17", "echo safe_after_ctrl_w\n"}},
		{"blocked line killed via Ctrl+A Ctrl+K before enter", []string{"shutdown -h now", "\x01\x0b", "echo safe_after_ctrl_k\n"}},
		{"safe multiline backslash continuation", []string{"echo hello \\\n", "world\n"}},
		{">64KiB double-quoted log literal containing shutdown across compaction", []string{
			"echo \"" + strings.Repeat("a", 35000) + " graceful; shutdown -h now; recovery " + strings.Repeat("b", 35000) + "\"\n",
		}},
		{">64KiB single-quoted log literal containing subshell syntax and shutdown across compaction", []string{
			"echo '" + strings.Repeat("a", 35000) + "; $(shutdown -h now); reboot " + strings.Repeat("b", 35000) + "'\n",
		}},
		{">64KiB subshell with safe quoted shutdown literal across compaction", []string{
			"echo \"$(echo " + strings.Repeat("a", 34000) + "; echo 'graceful; shutdown -h now'; echo " + strings.Repeat("b", 34000) + ")\"\n",
		}},
		{">64KiB bash -c double-quoted with safe inner single-quoted shutdown across compaction", []string{
			"bash -c \"echo '" + strings.Repeat("a", 34000) + "; shutdown -h now; " + strings.Repeat("b", 34000) + "'\"\n",
		}},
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
				t.Fatalf("expected byte-exact forwarding (len=%d), got len=%d", want.Len(), len(got))
			}
		})
	}
}

func TestManagerEmptyRecoveryAndBufferCapInvariants(t *testing.T) {
	mgr, plat := newTestManagerWithRecordingSession("pty_inv")
	sess := mgr.sessions["pty_inv"]

	// Empty state: empty write performs zero underlying platform writes.
	if err := mgr.Write("pty_inv", nil); err != nil {
		t.Fatalf("nil write failed: %v", err)
	}
	if err := mgr.Write("pty_inv", []byte{}); err != nil {
		t.Fatalf("empty write failed: %v", err)
	}
	if len(plat.writes) != 0 {
		t.Fatalf("expected zero underlying writes on empty input, got %d", len(plat.writes))
	}

	// Streaming/Burst + Error-Recoverable: >64KiB blocked stream + continuation + bracketed paste
	// stays strictly <= 64KiB and resets all state cleanly after block.
	if err := mgr.Write("pty_inv", []byte("\x1b[200~echo "+strings.Repeat("x", 70000)+"; shut\\\n")); err != nil {
		t.Fatalf("unexpected error on continuation chunk: %v", err)
	}
	if len(sess.lineBuf) > maxLineInspectBytes {
		t.Fatalf("lineBuf exceeded 64KiB hard cap: %d", len(sess.lineBuf))
	}
	if sess.lineEditFloor == 0 {
		t.Fatalf("expected lineEditFloor > 0 after continuation newline")
	}
	if err := mgr.Write("pty_inv", []byte("down -h now\x1b[201~\n")); err == nil {
		t.Fatalf("expected continued >64KiB shutdown to be blocked")
	}

	if len(sess.lineBuf) != 0 || sess.lineCursor != 0 || sess.lineEditFloor != 0 || sess.overflowDecision != nil || sess.inBracketedPaste || sess.ptyInBracketedPaste || sess.escState != vtEscNone {
		t.Fatalf("expected complete session line/escape state reset after block")
	}

	plat.mu.Lock()
	plat.writes = nil
	plat.mu.Unlock()

	if err := mgr.Write("pty_inv", []byte("echo clean_recovery\n")); err != nil {
		t.Fatalf("expected recovery write after block to succeed, got: %v", err)
	}
	if got := string(plat.joinedWrites()); got != "echo clean_recovery\n" {
		t.Fatalf("unexpected recovery output %q", got)
	}

	// Even backslashes at EOL finish the physical command cleanly without leaking into next single-chunk blocked write.
	plat.mu.Lock()
	plat.writes = nil
	plat.mu.Unlock()
	if err := mgr.Write("pty_inv", []byte("echo trailing_backslash\\\\\n")); err != nil {
		t.Fatalf("expected safe even-backslash command to pass: %v", err)
	}
	if sess.lineEditFloor != 0 || len(sess.lineBuf) != 0 {
		t.Fatalf("expected even-backslash newline to reset line state")
	}
	if err := mgr.Write("pty_inv", []byte("reboot\n")); err == nil {
		t.Fatalf("expected subsequent reboot line to be blocked")
	}
	if got := string(plat.joinedWrites()); got != "echo trailing_backslash\\\\\n" {
		t.Fatalf("expected only first safe command forwarded, got %q", got)
	}

	// Paren-flood >64KiB stress check: every single inserted byte must keep
	// len(lineBuf) <= 64KiB and amortize compactions without byte-by-byte thrashing.
	sess.resetLine()
	flood := []byte("echo \"$(" + strings.Repeat("(", 60000) + "echo ok" + strings.Repeat(")", 60000) + ")\"")
	compactions := 0
	prevLen := 0
	for i, b := range flood {
		sess.insertLineByte(b)
		if len(sess.lineBuf) > maxLineInspectBytes {
			t.Fatalf("byte %d: lineBuf len %d exceeded maxLineInspectBytes (%d)", i, len(sess.lineBuf), maxLineInspectBytes)
		}
		if len(sess.lineBuf) < prevLen {
			compactions++
			if prevLen-len(sess.lineBuf) < maxLineInspectBytes/8 {
				t.Fatalf("byte %d: compaction dropped too few bytes (%d -> %d), risking thrashing", i, prevLen, len(sess.lineBuf))
			}
		}
		prevLen = len(sess.lineBuf)
	}
	if compactions == 0 || compactions > 10 {
		t.Fatalf("expected bounded amortized compactions (1..10) for 120KB paren flood, got %d", compactions)
	}
	sess.resetLine()
}

func TestManagerEmptyAndMissingSessionBoundaries(t *testing.T) {
	fakePower := &fakePlatformInhibitor{}
	inhibitor := power.NewInhibitorWithPlatform(0, fakePower)
	mgr := NewManager("hst_empty_bounds", inhibitor, nil)

	// Empty PtyID rejected deterministically without side effects.
	if err := mgr.Open(OpenOptions{PtyID: ""}); err == nil {
		t.Fatalf("expected Open with empty PtyID to fail")
	}
	if mgr.ActiveCount() != 0 || fakePower.acquires != 0 {
		t.Fatalf("expected zero sessions/acquires after rejected Open, got count=%d acquires=%d", mgr.ActiveCount(), fakePower.acquires)
	}

	// Missing session operations are deterministic and never over-release inhibitor.
	if err := mgr.Write("missing_pty", []byte("echo hi\n")); err == nil {
		t.Fatalf("expected Write on missing session to fail")
	}
	if err := mgr.WriteBase64("missing_pty", base64.StdEncoding.EncodeToString([]byte("echo hi\n"))); err == nil {
		t.Fatalf("expected WriteBase64 on missing session to fail")
	}
	if err := mgr.Resize("missing_pty", 120, 40); err == nil {
		t.Fatalf("expected Resize on missing session to fail")
	}
	if err := mgr.Close("missing_pty"); err != nil {
		t.Fatalf("expected Close on missing session to be idempotent nil, got %v", err)
	}
	mgr.CloseAll()
	if fakePower.releases != 0 {
		t.Fatalf("expected zero inhibitor releases on missing/empty closes, got %d", fakePower.releases)
	}

	// Empty / pure-control / base64 writes on active session.
	plat := &recordingPlatformSession{}
	sess := &managedSession{id: "pty_empty", plat: plat}
	mgr.sessions["pty_empty"] = sess

	if err := mgr.WriteBase64("pty_empty", ""); err != nil {
		t.Fatalf("expected empty WriteBase64 to succeed, got %v", err)
	}
	if len(plat.writes) != 0 {
		t.Fatalf("expected zero underlying writes for empty WriteBase64, got %d", len(plat.writes))
	}
	if err := mgr.WriteBase64("pty_empty", "%%%invalid-base64%%%"); err == nil {
		t.Fatalf("expected malformed WriteBase64 to return decode error")
	}
	if err := mgr.WriteBase64("pty_empty", base64.StdEncoding.EncodeToString([]byte("shutdown -h now\n"))); err == nil {
		t.Fatalf("expected blocked WriteBase64 payload to fail")
	}
	if len(plat.writes) != 0 {
		t.Fatalf("expected zero underlying writes after rejected WriteBase64 calls, got %d", len(plat.writes))
	}

	for _, emptyLine := range []string{
		"   \t  \r\n",
		"\x1b[200~\x1b[201~\r\n",
		"\x1b[D\x1b[C\x1bOD\x1b]0;empty-title\x07\n",
	} {
		if err := mgr.Write("pty_empty", []byte(emptyLine)); err != nil {
			t.Fatalf("expected pure whitespace/control sequence %q to pass, got %v", emptyLine, err)
		}
		if len(sess.lineBuf) != 0 || sess.inBracketedPaste || sess.escState != vtEscNone {
			t.Fatalf("expected clean session state after pure control line %q", emptyLine)
		}
	}
}

func TestManagerOpenShellGuardAndSingleFlight(t *testing.T) {
	fakePower := &fakePlatformInhibitor{}
	inhibitor := power.NewInhibitorWithPlatform(0, fakePower)
	mgr := NewManager("hst_loading_guard", inhibitor, nil)
	defer mgr.CloseAll()

	// Loading guard: dangerous Shell parameter must be blocked before starting PTY or acquiring inhibitor.
	for _, badShell := range []string{
		"shutdown /s /t 0",
		"bash -c 'reboot'",
		`C:\Windows\System32\shutdown.exe /r /t 0`,
	} {
		err := mgr.Open(OpenOptions{PtyID: "pty_guarded_shell", Shell: badShell})
		if err == nil || !strings.Contains(err.Error(), "shell blocked by power guard") {
			t.Fatalf("expected Shell %q to be blocked by power guard, got %v", badShell, err)
		}
	}
	if mgr.ActiveCount() != 0 || fakePower.acquires != 0 || len(mgr.opening) != 0 {
		t.Fatalf("expected clean manager state after blocked Shell Open attempts: count=%d acquires=%d opening=%d",
			mgr.ActiveCount(), fakePower.acquires, len(mgr.opening))
	}

	shell := "/bin/sh"
	if runtime.GOOS == "windows" {
		shell = `C:\Windows\System32\cmd.exe`
	}

	// Deterministic in-flight opening reservation blocks re-entrant Open for same PtyID.
	mgr.mu.Lock()
	mgr.opening["pty_inflight"] = struct{}{}
	mgr.mu.Unlock()

	if err := mgr.Open(OpenOptions{PtyID: "pty_inflight", Shell: shell}); err == nil || !strings.Contains(err.Error(), "already open") {
		t.Fatalf("expected re-entrant Open on in-flight PtyID to fail with already open, got %v", err)
	}
	mgr.mu.Lock()
	_, stillReserved := mgr.opening["pty_inflight"]
	delete(mgr.opening, "pty_inflight")
	mgr.mu.Unlock()
	if !stillReserved || fakePower.acquires != 0 {
		t.Fatalf("expected in-flight reservation untouched and zero inhibitor acquires, reserved=%v acquires=%d", stillReserved, fakePower.acquires)
	}

	// Concurrent single-flight Open race on real platform shell: exactly 1 succeeds.
	const racers = 6
	start := make(chan struct{})
	errs := make([]error, racers)
	var wg sync.WaitGroup
	for i := 0; i < racers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			errs[idx] = mgr.Open(OpenOptions{
				PtyID: "pty_race_1",
				Shell: shell,
				Cols:  80,
				Rows:  24,
			})
		}(i)
	}
	close(start)
	wg.Wait()

	successes := 0
	alreadyOpen := 0
	for _, err := range errs {
		if err == nil {
			successes++
		} else if strings.Contains(err.Error(), "already open") {
			alreadyOpen++
		} else {
			t.Fatalf("unexpected error in single-flight Open race: %v", err)
		}
	}
	if successes != 1 || alreadyOpen != racers-1 {
		t.Fatalf("expected 1 success and %d already-open errors, got successes=%d alreadyOpen=%d", racers-1, successes, alreadyOpen)
	}
	if mgr.ActiveCount() != 1 || fakePower.acquires != 1 {
		t.Fatalf("expected ActiveCount=1 and acquires=1, got count=%d acquires=%d", mgr.ActiveCount(), fakePower.acquires)
	}
	if err := mgr.Close("pty_race_1"); err != nil {
		t.Fatalf("Close pty_race_1 failed: %v", err)
	}
	if mgr.ActiveCount() != 0 || fakePower.releases != 1 || inhibitor.Active() {
		t.Fatalf("expected clean release after Close: count=%d releases=%d active=%v", mgr.ActiveCount(), fakePower.releases, inhibitor.Active())
	}
}

func TestManagerBlockCleanupAndDiagnosticOutput(t *testing.T) {
	expectedCancel := byte(0x15)
	if runtime.GOOS == "windows" {
		expectedCancel = 0x1b
	}

	var outMu sync.Mutex
	var warnings []string
	plat := &recordingPlatformSession{}
	mgr := NewManager("hst_diag", nil, func(ev protocol.PtyOutputEvent) {
		if ev.DataBase64 != "" {
			if raw, err := base64.StdEncoding.DecodeString(ev.DataBase64); err == nil {
				outMu.Lock()
				warnings = append(warnings, string(raw))
				outMu.Unlock()
			}
		}
	})
	sess := &managedSession{id: "pty_diag", plat: plat}
	mgr.sessions["pty_diag"] = sess

	// 1. Single-chunk blocked write: emits structured diagnostic output, writes 0 cleanup bytes to PTY.
	if err := mgr.Write("pty_diag", []byte("shutdown -h now\n")); err == nil {
		t.Fatalf("expected single-chunk shutdown to be blocked")
	}
	if len(plat.writes) != 0 {
		t.Fatalf("expected 0 writes to platform on single-chunk block, got %q", string(plat.joinedWrites()))
	}
	outMu.Lock()
	if len(warnings) != 1 || !strings.Contains(warnings[0], "[CC-AGENT GUARD BLOCKED (blocked-power-command)]") {
		t.Fatalf("expected structured guard diagnostic event, got %v", warnings)
	}
	warnings = nil
	outMu.Unlock()

	// 2. Multi-chunk interactive blocked write (non-bracketed): sends platform cancel key (never 0x03 Ctrl+C or newline).
	if err := mgr.Write("pty_diag", []byte("shut")); err != nil {
		t.Fatalf("unexpected error on prefix chunk: %v", err)
	}
	if err := mgr.Write("pty_diag", []byte("down -h now\r")); err == nil {
		t.Fatalf("expected multi-chunk shutdown to be blocked")
	}
	plat.mu.Lock()
	if len(plat.writes) != 2 || string(plat.writes[0]) != "shut" || !bytes.Equal(plat.writes[1], []byte{expectedCancel}) {
		t.Fatalf("expected writes [\"shut\", [%#x]], got %q", expectedCancel, plat.writes)
	}
	if bytes.Contains(plat.writes[1], []byte{0x03}) {
		t.Fatalf("must never send Ctrl+C (0x03) as line-clear cleanup")
	}
	plat.writes = nil
	plat.mu.Unlock()

	// 3. Multi-chunk unclosed Bracketed Paste blocked write: closes \x1b[201~ + platform cancel key, resets state.
	if err := mgr.Write("pty_diag", []byte("\x1b[200~re")); err != nil {
		t.Fatalf("unexpected error on bracketed paste prefix: %v", err)
	}
	if !sess.inBracketedPaste || !sess.ptyInBracketedPaste {
		t.Fatalf("expected bracketed paste flags tracked after prefix chunk")
	}
	if err := mgr.Write("pty_diag", []byte("boot\r")); err == nil {
		t.Fatalf("expected unclosed bracketed-paste reboot to be blocked")
	}
	wantCleanup := append([]byte("\x1b[201~"), expectedCancel)
	plat.mu.Lock()
	if len(plat.writes) != 2 || string(plat.writes[0]) != "\x1b[200~re" || !bytes.Equal(plat.writes[1], wantCleanup) {
		t.Fatalf("expected writes [\"\\x1b[200~re\", %q], got %q", string(wantCleanup), plat.writes)
	}
	plat.writes = nil
	plat.mu.Unlock()

	if len(sess.lineBuf) != 0 || sess.lineCursor != 0 || sess.lineEditFloor != 0 || sess.overflowDecision != nil ||
		sess.inBracketedPaste || sess.ptyInBracketedPaste || sess.escState != vtEscNone || sess.sentOnLine {
		t.Fatalf("expected complete session state reset after bracketed paste block")
	}

	// Clean recovery after block.
	if err := mgr.Write("pty_diag", []byte("echo recovered_ok\n")); err != nil {
		t.Fatalf("expected clean command after recovery to succeed, got %v", err)
	}
	if got := string(plat.joinedWrites()); got != "echo recovered_ok\n" {
		t.Fatalf("expected verbatim forwarded recovery command, got %q", got)
	}
}

func TestManagerVTStateMachineAndConcurrentBurst(t *testing.T) {
	// VT/ANSI state machine & readline editing edge cases.
	blockedSequences := []struct {
		name   string
		chunks []string
	}{
		{"trailing backslash before standalone ESC cannot fold across cmd.exe line clear", []string{"echo safe\\\x1bshutdown /s /t 0\r"}},
		{"Alt+Backspace word erase reconstructs shutdown", []string{"shut decoy", "\x1b\x7f\x7f", "down -h now\n"}},
		{"SS3 Home/End plus Ctrl+D forward delete reconstructs shutdown", []string{" -h now\x1bOHshutXdown\x1b[5D\x04\x1bOF\n"}},
		{"Ctrl+Left word jump CSI modifier insertion reconstructs systemctl reboot", []string{"systemctl boot", "\x1b[1;5D", "re", "\n"}},
		{"OSC terminated by ST before reboot", []string{"\x1b]0;window-title\x1b\\reboot\n"}},
		{"unclosed OSC at exact maxVTStringBytes boundary auto-recovers into poweroff", []string{"\x1b]0;" + strings.Repeat("t", maxVTStringBytes-1) + "poweroff\n"}},
		{"unclosed OSC exceeding maxVTStringBytes auto-recovers and blocks chained poweroff", []string{"\x1b]0;" + strings.Repeat("t", maxVTStringBytes+64) + "; poweroff\n"}},
		{"oversized CSI parameter flood stays bounded and blocks shutdown", []string{"\x1b[" + strings.Repeat("0", maxCSIBufBytes+64) + "Dshutdown -h now\n"}},
	}
	for _, tc := range blockedSequences {
		t.Run(tc.name, func(t *testing.T) {
			mgr, _ := newTestManagerWithRecordingSession("pty_vt")
			var err error
			for _, ch := range tc.chunks {
				err = mgr.Write("pty_vt", []byte(ch))
			}
			if err == nil {
				t.Fatalf("expected %q to be blocked", tc.name)
			}
			if len(mgr.sessions["pty_vt"].csiBuf) > maxCSIBufBytes {
				t.Fatalf("csiBuf exceeded cap: %d", len(mgr.sessions["pty_vt"].csiBuf))
			}
		})
	}

	// Ctrl+C (0x03) after >64KiB latched overflowDecision discards buffer and clears latched block.
	mgr, _ := newTestManagerWithRecordingSession("pty_sigint")
	sess := mgr.sessions["pty_sigint"]
	if err := mgr.Write("pty_sigint", []byte("echo "+strings.Repeat("a", 34000)+"; reboot; echo "+strings.Repeat("b", 34000))); err != nil {
		t.Fatalf("unexpected error before newline: %v", err)
	}
	if sess.overflowDecision == nil {
		t.Fatalf("expected overflowDecision latched after >64KiB middle reboot")
	}
	if err := mgr.Write("pty_sigint", []byte{0x03}); err != nil {
		t.Fatalf("unexpected error on Ctrl+C: %v", err)
	}
	if sess.overflowDecision != nil || len(sess.lineBuf) != 0 {
		t.Fatalf("expected Ctrl+C to clear overflowDecision and lineBuf")
	}
	if err := mgr.Write("pty_sigint", []byte("echo safe_after_ctrl_c\n")); err != nil {
		t.Fatalf("expected safe command after Ctrl+C reset to pass, got %v", err)
	}

	// Concurrent burst under lineMu: multiple goroutines writing safe/blocked chunks + resizing.
	burstMgr, _ := newTestManagerWithRecordingSession("pty_burst")
	burstSess := burstMgr.sessions["pty_burst"]
	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for iter := 0; iter < 10; iter++ {
				if id%2 == 0 {
					_ = burstMgr.Write("pty_burst", []byte("echo "+strings.Repeat("z", 4096)+"\n"))
				} else {
					_ = burstMgr.Resize("pty_burst", 80+iter, 24+iter)
					_ = burstMgr.Write("pty_burst", []byte("\x03shutdown -h now\n"))
				}
			}
		}(g)
	}
	wg.Wait()

	burstSess.lineMu.Lock()
	bufLen := len(burstSess.lineBuf)
	burstSess.lineMu.Unlock()
	if bufLen > maxLineInspectBytes {
		t.Fatalf("expected lineBuf <= %d after concurrent burst, got %d", maxLineInspectBytes, bufLen)
	}
	if err := burstMgr.Write("pty_burst", []byte("\x03echo burst_converged\n")); err != nil {
		t.Fatalf("expected session to converge cleanly after concurrent burst, got %v", err)
	}
}

type eofPlatformSession struct {
	closeOnce sync.Once
	eofCh     chan struct{}
	exitCode  int
}

func newEOFPlatformSession(exitCode int) *eofPlatformSession {
	return &eofPlatformSession{
		eofCh:    make(chan struct{}),
		exitCode: exitCode,
	}
}

func (s *eofPlatformSession) Read(_ []byte) (int, error) {
	<-s.eofCh
	return 0, io.EOF
}

func (s *eofPlatformSession) Write(p []byte) (int, error) { return len(p), nil }
func (s *eofPlatformSession) Resize(_, _ int) error       { return nil }
func (s *eofPlatformSession) WaitExitCode() int           { return s.exitCode }
func (s *eofPlatformSession) Close() error {
	s.closeOnce.Do(func() { close(s.eofCh) })
	return nil
}

func TestManagerCloseAllAndProcessExitInhibitorPairing(t *testing.T) {
	fakePower := &fakePlatformInhibitor{}
	inhibitor := power.NewInhibitorWithPlatform(0, fakePower)

	closedEvents := make(chan protocol.PtyOutputEvent, 8)
	mgr := NewManager("hst_lifecycle", inhibitor, func(ev protocol.PtyOutputEvent) {
		if ev.Closed {
			closedEvents <- ev
		}
	})

	register := func(id string, code int) *eofPlatformSession {
		plat := newEOFPlatformSession(code)
		if err := inhibitor.Acquire(); err != nil {
			t.Fatalf("Acquire failed: %v", err)
		}
		sess := &managedSession{id: id, plat: plat}
		mgr.mu.Lock()
		mgr.sessions[id] = sess
		mgr.mu.Unlock()
		go mgr.readLoop(sess)
		return plat
	}

	platExit := register("pty_natural_exit", 0)
	_ = register("pty_explicit_close", 0)
	_ = register("pty_close_all", 0)

	if mgr.ActiveCount() != 3 || !inhibitor.Active() {
		t.Fatalf("expected 3 active sessions with sleep inhibitor active")
	}

	// 1. Natural process exit triggers readLoop cleanup + single inhibitor release.
	_ = platExit.Close()
	select {
	case ev := <-closedEvents:
		if ev.PtyID != "pty_natural_exit" || ev.ExitCode == nil || *ev.ExitCode != 0 {
			t.Fatalf("unexpected closed event: %+v", ev)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for natural process exit event")
	}
	// Duplicate Close after natural exit must not double-release inhibitor (refs must remain 2).
	if err := mgr.Close("pty_natural_exit"); err != nil {
		t.Fatalf("duplicate Close after natural exit failed: %v", err)
	}
	if !inhibitor.Active() || mgr.ActiveCount() != 2 {
		t.Fatalf("expected 2 active sessions and active inhibitor after natural exit + dup Close, got count=%d active=%v",
			mgr.ActiveCount(), inhibitor.Active())
	}

	// 2. Explicit Close of second session drops refs 2 -> 1 (still active), then CloseAll drops 1 -> 0 (released).
	if err := mgr.Close("pty_explicit_close"); err != nil {
		t.Fatalf("Close pty_explicit_close failed: %v", err)
	}
	select {
	case <-closedEvents:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for pty_explicit_close readLoop exit")
	}
	if !inhibitor.Active() || mgr.ActiveCount() != 1 {
		t.Fatalf("expected 1 remaining active session with inhibitor still active, got count=%d active=%v",
			mgr.ActiveCount(), inhibitor.Active())
	}

	mgr.CloseAll()
	select {
	case <-closedEvents:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for pty_close_all readLoop exit")
	}

	if mgr.ActiveCount() != 0 {
		t.Fatalf("expected 0 orphan sessions after Close/CloseAll, got %d", mgr.ActiveCount())
	}
	if inhibitor.Active() {
		t.Fatalf("expected inhibitor inactive after all sessions closed")
	}
	fakePower.mu.Lock()
	acquires, releases := fakePower.acquires, fakePower.releases
	fakePower.mu.Unlock()
	if acquires != 1 || releases != 1 {
		t.Fatalf("expected ref-counted platform acquires=1 releases=1 across 3 paired sessions, got acquires=%d releases=%d", acquires, releases)
	}
}
