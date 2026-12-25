//go:build windows

package pty

import (
	"bufio"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"

	"cc-agent/host/internal/power"
	"cc-agent/host/internal/protocol"
)

var (
	testKernel32                  = windows.NewLazySystemDLL("kernel32.dll")
	procGetHandleInformation      = testKernel32.NewProc("GetHandleInformation")
	procQueryInformationJobObject = testKernel32.NewProc("QueryInformationJobObject")
)

func getHandleInfo(h windows.Handle) (uint32, error) {
	var flags uint32
	r1, _, e1 := procGetHandleInformation.Call(uintptr(h), uintptr(unsafe.Pointer(&flags)))
	if r1 == 0 {
		if e1 != nil && e1 != syscall.Errno(0) {
			return 0, e1
		}
		return 0, windows.ERROR_GEN_FAILURE
	}
	return flags, nil
}

func queryJobExtendedLimits(job windows.Handle) (windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION, error) {
	var info windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	var retLen uint32
	r1, _, e1 := procQueryInformationJobObject.Call(
		uintptr(job),
		uintptr(windows.JobObjectExtendedLimitInformation),
		uintptr(unsafe.Pointer(&info)),
		unsafe.Sizeof(info),
		uintptr(unsafe.Pointer(&retLen)),
	)
	if r1 == 0 {
		if e1 != nil && e1 != syscall.Errno(0) {
			return info, e1
		}
		return info, windows.ERROR_GEN_FAILURE
	}
	return info, nil
}

// TestWindowsConPTYHelperProcess acts as the local test child / grandchild spawned
// inside ConPTY by TestWindowsConPTYLifecycle. When invoked normally by `go test`
// without "-- <role>", it returns immediately.
func TestWindowsConPTYHelperProcess(t *testing.T) {
	sepIdx := -1
	for i, arg := range os.Args {
		if arg == "--" {
			sepIdx = i
			break
		}
	}
	if sepIdx < 0 || sepIdx+1 >= len(os.Args) {
		return
	}
	args := os.Args[sepIdx+1:]
	switch args[0] {
	case "noop":
		os.Exit(0)
	case "grandchild":
		if len(args) < 2 {
			os.Exit(2)
		}
		readyFile := args[1]
		_, _ = fmt.Fprint(os.Stdout, "GRANDCHILD_ATTACHED\r\n")
		_ = writeFileAtomic(readyFile, strconv.Itoa(os.Getpid()))
		// Stay attached to ConPTY console until Job terminates the process tree.
		time.Sleep(30 * time.Second)
		os.Exit(0)
	case "child":
		if len(args) < 3 {
			os.Exit(2)
		}
		mode := args[1]
		metaFile := args[2]
		selfExe, err := os.Executable()
		if err != nil {
			os.Exit(3)
		}

		gcReady := metaFile + ".gc"
		gcCmd := exec.Command(selfExe, "-test.run=^TestWindowsConPTYHelperProcess$", "--", "grandchild", gcReady)
		gcCmd.Stdin = os.Stdin
		gcCmd.Stdout = os.Stdout
		gcCmd.Stderr = os.Stderr
		if err := gcCmd.Start(); err != nil {
			os.Exit(4)
		}
		if _, err := waitFileText(gcReady, 5*time.Second); err != nil {
			_ = gcCmd.Process.Kill()
			os.Exit(5)
		}

		breakawayErr := probeBreakawayBlocked(selfExe)
		meta := fmt.Sprintf("%d %d %d", os.Getpid(), gcCmd.Process.Pid, breakawayErr)
		if err := writeFileAtomic(metaFile, meta); err != nil {
			_ = gcCmd.Process.Kill()
			os.Exit(6)
		}

		switch mode {
		case "hold":
			sc := bufio.NewScanner(os.Stdin)
			for sc.Scan() {
				line := strings.TrimSpace(sc.Text())
				if strings.Contains(line, "PING") {
					_, _ = fmt.Fprint(os.Stdout, "PONG_READY\r\n")
				}
			}
			time.Sleep(30 * time.Second)
			os.Exit(0)
		case "natural_exit_42":
			sc := bufio.NewScanner(os.Stdin)
			for sc.Scan() {
				if strings.Contains(sc.Text(), "EXIT42") {
					_, _ = fmt.Fprint(os.Stdout, "NATURAL_TAIL_SENTINEL_42\r\n")
					os.Exit(42)
				}
			}
			os.Exit(43)
		case "burst":
			chunk := strings.Repeat("B", 4096) + "\r\n"
			for i := 0; i < 4096; i++ {
				if _, err := io.WriteString(os.Stdout, chunk); err != nil {
					break
				}
			}
			time.Sleep(30 * time.Second)
			os.Exit(0)
		default:
			os.Exit(7)
		}
	}
}

func probeBreakawayBlocked(selfExe string) uint32 {
	cmdLine, err := windows.UTF16PtrFromString(fmt.Sprintf(`"%s" -test.run=^TestWindowsConPTYHelperProcess$ -- noop`, selfExe))
	if err != nil {
		return 0
	}
	var si windows.StartupInfo
	si.Cb = uint32(unsafe.Sizeof(si))
	var pi windows.ProcessInformation
	err = windows.CreateProcess(
		nil,
		cmdLine,
		nil,
		nil,
		false,
		windows.CREATE_BREAKAWAY_FROM_JOB,
		nil,
		nil,
		&si,
		&pi,
	)
	if err == nil {
		_ = windows.TerminateProcess(pi.Process, 0)
		_ = windows.CloseHandle(pi.Thread)
		_ = windows.CloseHandle(pi.Process)
		return 0
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		return uint32(errno)
	}
	return 0xffffffff
}

func writeFileAtomic(path, content string) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, []byte(content), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func waitFileText(path string, timeout time.Duration) (string, error) {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if raw, err := os.ReadFile(path); err == nil {
			txt := strings.TrimSpace(string(raw))
			if txt != "" {
				return txt, nil
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	return "", fmt.Errorf("timed out waiting for %s", path)
}

type helperMeta struct {
	childPID      uint32
	grandchildPID uint32
	breakawayErr  uint32
}

func waitHelperMeta(t *testing.T, metaFile string) helperMeta {
	t.Helper()
	raw, err := waitFileText(metaFile, 5*time.Second)
	if err != nil {
		t.Fatalf("helper child failed to publish metadata: %v", err)
	}
	parts := strings.Fields(raw)
	if len(parts) != 3 {
		t.Fatalf("malformed helper metadata %q", raw)
	}
	cPID, err1 := strconv.ParseUint(parts[0], 10, 32)
	gPID, err2 := strconv.ParseUint(parts[1], 10, 32)
	bErr, err3 := strconv.ParseUint(parts[2], 10, 32)
	if err1 != nil || err2 != nil || err3 != nil {
		t.Fatalf("parse helper metadata %q failed: %v %v %v", raw, err1, err2, err3)
	}
	return helperMeta{
		childPID:      uint32(cPID),
		grandchildPID: uint32(gPID),
		breakawayErr:  uint32(bErr),
	}
}

func openWaitHandle(t *testing.T, pid uint32) windows.Handle {
	t.Helper()
	h, err := windows.OpenProcess(windows.SYNCHRONIZE|windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		t.Fatalf("OpenProcess(pid=%d) failed: %v", pid, err)
	}
	t.Cleanup(func() { _ = windows.CloseHandle(h) })
	return h
}

func assertProcessAlive(t *testing.T, label string, h windows.Handle) {
	t.Helper()
	ev, err := windows.WaitForSingleObject(h, 0)
	if err != nil || ev != uint32(windows.WAIT_TIMEOUT) {
		t.Fatalf("expected %s to be alive, got ev=0x%x err=%v", label, ev, err)
	}
}

func assertProcessExited(t *testing.T, label string, h windows.Handle, timeout time.Duration) {
	t.Helper()
	ev, err := windows.WaitForSingleObject(h, uint32(timeout/time.Millisecond))
	if err != nil || ev != windows.WAIT_OBJECT_0 {
		t.Fatalf("expected %s to exit within %v, got ev=0x%x err=%v", label, timeout, ev, err)
	}
}

func helperShellCommand(t *testing.T, mode, metaFile string) string {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable failed: %v", err)
	}
	return fmt.Sprintf(`"%s" -test.run=^TestWindowsConPTYHelperProcess$ -- child %s "%s"`, exe, mode, metaFile)
}

func getWindowsSession(t *testing.T, mgr *Manager, ptyID string) *windowsSession {
	t.Helper()
	mgr.mu.Lock()
	sess, ok := mgr.sessions[ptyID]
	mgr.mu.Unlock()
	if !ok {
		t.Fatalf("session %s not registered", ptyID)
	}
	ws, ok := sess.plat.(*windowsSession)
	if !ok {
		t.Fatalf("session %s platform is %T, want *windowsSession", ptyID, sess.plat)
	}
	return ws
}

func withWinPTYOps(t *testing.T, mutate func(ops *winPTYOps)) {
	t.Helper()
	winOpsMu.Lock()
	prev := winOps
	next := defaultWinPTYOps()
	mutate(&next)
	winOps = next
	winOpsMu.Unlock()
	t.Cleanup(func() {
		winOpsMu.Lock()
		winOps = prev
		winOpsMu.Unlock()
	})
}

func restoreDefaultWinPTYOps() {
	winOpsMu.Lock()
	winOps = defaultWinPTYOps()
	winOpsMu.Unlock()
}

func assertSessionReopenAndClose(t *testing.T, mgr *Manager, ptyID, metaFile string) {
	t.Helper()
	shell := helperShellCommand(t, "hold", metaFile)
	if err := mgr.Open(OpenOptions{PtyID: ptyID, Shell: shell}); err != nil {
		t.Fatalf("expected retry Open with same PtyID %s to succeed, got %v", ptyID, err)
	}
	meta := waitHelperMeta(t, metaFile)
	childH := openWaitHandle(t, meta.childPID)
	gcH := openWaitHandle(t, meta.grandchildPID)
	if err := mgr.Close(ptyID); err != nil {
		t.Fatalf("Close %s after retry failed: %v", ptyID, err)
	}
	assertProcessExited(t, ptyID+"/child", childH, 3*time.Second)
	assertProcessExited(t, ptyID+"/grandchild", gcH, 3*time.Second)
}

func waitPipeActive(t *testing.T, p *pipeEnd, want int) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		p.mu.Lock()
		active := p.active
		p.mu.Unlock()
		if active >= want {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for pipeEnd active IO >= %d", want)
}

type diagEntry struct {
	stage   string
	errCode string
}

func TestWindowsConPTYLifecycle(t *testing.T) {
	t.Run("EmptyNilSessionCloseIdempotent", func(t *testing.T) {
		var nilSess *windowsSession
		if err := nilSess.Close(); err != nil {
			t.Fatalf("nil *windowsSession.Close() = %v, want nil", err)
		}
		var nilPipe *pipeEnd
		nilPipe.Close()
		if _, err := nilPipe.Read(make([]byte, 1)); !errors.Is(err, io.EOF) {
			t.Fatalf("nil pipeEnd.Read = %v, want io.EOF", err)
		}
		if _, err := nilPipe.Write([]byte("x")); !errors.Is(err, io.ErrClosedPipe) {
			t.Fatalf("nil pipeEnd.Write = %v, want io.ErrClosedPipe", err)
		}
	})

	t.Run("ExplicitCloseAndJobInvariants", func(t *testing.T) {
		tmpDir := t.TempDir()
		metaFile := filepath.Join(tmpDir, "explicit.meta")

		fakePower := &fakePlatformInhibitor{}
		inhibitor := power.NewInhibitorWithPlatform(0, fakePower)

		var outMu sync.Mutex
		var outBuf strings.Builder
		pongCh := make(chan struct{}, 1)
		closedCh := make(chan protocol.PtyOutputEvent, 2)

		mgr := NewManager("hst_win_explicit", inhibitor, func(ev protocol.PtyOutputEvent) {
			if ev.DataBase64 != "" {
				if raw, err := base64.StdEncoding.DecodeString(ev.DataBase64); err == nil {
					outMu.Lock()
					outBuf.Write(raw)
					hasPong := strings.Contains(outBuf.String(), "PONG_READY")
					outMu.Unlock()
					if hasPong {
						select {
						case pongCh <- struct{}{}:
						default:
						}
					}
				}
			}
			if ev.Closed {
				closedCh <- ev
			}
		})
		defer mgr.CloseAll()

		if err := mgr.Open(OpenOptions{
			PtyID: "pty_win_explicit",
			Shell: helperShellCommand(t, "hold", metaFile),
			Cols:  80,
			Rows:  24,
		}); err != nil {
			t.Fatalf("Open failed: %v", err)
		}

		meta := waitHelperMeta(t, metaFile)
		ws := getWindowsSession(t, mgr, "pty_win_explicit")

		// Confirm independent process handle and Job security/limit invariants while live.
		ws.mu.Lock()
		procH := ws.proc
		jobH := ws.job
		if !isValidHandle(procH) {
			ws.mu.Unlock()
			t.Fatalf("expected valid independent process handle after Open")
		}
		gotPID, err := windows.GetProcessId(procH)
		if err != nil || gotPID != meta.childPID {
			ws.mu.Unlock()
			t.Fatalf("GetProcessId(session.proc) = (%d, %v), want %d", gotPID, err, meta.childPID)
		}
		if !isValidHandle(jobH) {
			ws.mu.Unlock()
			t.Fatalf("expected valid Job handle after Open")
		}
		handleFlags, err := getHandleInfo(jobH)
		if err != nil {
			ws.mu.Unlock()
			t.Fatalf("GetHandleInformation(job) failed: %v", err)
		}
		if handleFlags&windows.HANDLE_FLAG_INHERIT != 0 {
			ws.mu.Unlock()
			t.Fatalf("Job handle must not be inheritable, flags=0x%x", handleFlags)
		}
		jobInfo, err := queryJobExtendedLimits(jobH)
		if err != nil {
			ws.mu.Unlock()
			t.Fatalf("QueryInformationJobObject failed: %v", err)
		}
		ws.mu.Unlock()

		wantFlags := uint32(windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)
		if jobInfo.BasicLimitInformation.LimitFlags != wantFlags {
			t.Fatalf("Job LimitFlags = 0x%x, want 0x%x (KILL_ON_JOB_CLOSE only, no breakaway)",
				jobInfo.BasicLimitInformation.LimitFlags, wantFlags)
		}
		if meta.breakawayErr != uint32(windows.ERROR_ACCESS_DENIED) {
			t.Fatalf("expected CREATE_BREAKAWAY_FROM_JOB to fail with ERROR_ACCESS_DENIED(5), got %d", meta.breakawayErr)
		}

		childH := openWaitHandle(t, meta.childPID)
		gcH := openWaitHandle(t, meta.grandchildPID)
		assertProcessAlive(t, "child", childH)
		assertProcessAlive(t, "grandchild", gcH)

		// Ready state: Resize, power guard (no raw Ctrl+C), and interactive Write/Read.
		if err := mgr.Resize("pty_win_explicit", 100, 30); err != nil {
			t.Fatalf("Resize failed: %v", err)
		}
		if err := mgr.Write("pty_win_explicit", []byte("shutdown /s /t 0\r")); err == nil {
			t.Fatalf("expected power guard to block shutdown command")
		}
		if err := mgr.Write("pty_win_explicit", []byte("PING\r")); err != nil {
			t.Fatalf("Write PING failed: %v", err)
		}
		select {
		case <-pongCh:
		case <-time.After(3 * time.Second):
			outMu.Lock()
			got := outBuf.String()
			outMu.Unlock()
			t.Fatalf("timed out waiting for PONG_READY, got=%q", got)
		}

		// Explicit Close kills child + grandchild promptly and is idempotent.
		if err := mgr.Close("pty_win_explicit"); err != nil {
			t.Fatalf("Close failed: %v", err)
		}
		assertProcessExited(t, "child", childH, 3*time.Second)
		assertProcessExited(t, "grandchild", gcH, 3*time.Second)

		select {
		case <-closedCh:
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for closed output event")
		}

		if err := mgr.Close("pty_win_explicit"); err != nil {
			t.Fatalf("duplicate Manager.Close failed: %v", err)
		}
		if err := ws.Close(); err != nil {
			t.Fatalf("duplicate platform Close failed: %v", err)
		}
		if _, err := ws.Write([]byte("after_close")); !errors.Is(err, io.ErrClosedPipe) {
			t.Fatalf("Write after Close = %v, want io.ErrClosedPipe", err)
		}
		if err := ws.Resize(80, 24); !errors.Is(err, io.ErrClosedPipe) {
			t.Fatalf("Resize after Close = %v, want io.ErrClosedPipe", err)
		}
		if mgr.ActiveCount() != 0 || inhibitor.Active() {
			t.Fatalf("expected ActiveCount=0 and inhibitor released, got count=%d active=%v",
				mgr.ActiveCount(), inhibitor.Active())
		}
	})

	t.Run("ReadyStartupHandleBinding", func(t *testing.T) {
		tmpDir := t.TempDir()
		metaFile := filepath.Join(tmpDir, "startup.meta")

		var mu sync.Mutex
		var gotFlags uint32
		var gotInherit bool
		var gotSI windows.StartupInfo
		var gotAttrList *windows.ProcThreadAttributeList
		procCalled := false

		withWinPTYOps(t, func(ops *winPTYOps) {
			origCreateProcess := ops.createProcess
			ops.createProcess = func(appName, cmdLine *uint16, procSec, threadSec *windows.SecurityAttributes, inherit bool, flags uint32, env, dir *uint16, si *windows.StartupInfo, pi *windows.ProcessInformation) error {
				mu.Lock()
				gotFlags = flags
				gotInherit = inherit
				if si != nil {
					gotSI = *si
					gotAttrList = (*windows.StartupInfoEx)(unsafe.Pointer(si)).ProcThreadAttributeList
				}
				procCalled = true
				mu.Unlock()
				return origCreateProcess(appName, cmdLine, procSec, threadSec, inherit, flags, env, dir, si, pi)
			}
		})

		mgr := NewManager("hst_win_startup", nil, nil)
		defer mgr.CloseAll()
		if err := mgr.Open(OpenOptions{
			PtyID: "pty_win_startup",
			Shell: helperShellCommand(t, "hold", metaFile),
			Cols:  80,
			Rows:  24,
		}); err != nil {
			t.Fatalf("Open failed: %v", err)
		}
		meta := waitHelperMeta(t, metaFile)

		mu.Lock()
		ok := procCalled
		flags, inherit, si, attrList := gotFlags, gotInherit, gotSI, gotAttrList
		mu.Unlock()
		if !ok {
			t.Fatalf("expected CreateProcess to be called")
		}
		if inherit {
			t.Fatalf("expected CreateProcess inheritHandles=false")
		}
		if flags != uint32(windows.EXTENDED_STARTUPINFO_PRESENT) {
			t.Fatalf("CreateProcess flags = 0x%x, want EXTENDED_STARTUPINFO_PRESENT", flags)
		}
		if si.Flags&windows.STARTF_USESTDHANDLES == 0 {
			t.Fatalf("expected StartupInfo STARTF_USESTDHANDLES, got flags 0x%x", si.Flags)
		}
		if si.StdInput != 0 || si.StdOutput != 0 || si.StdErr != 0 {
			t.Fatalf("expected null std handles to prevent parent pipe leaks, got in=%v out=%v err=%v",
				si.StdInput, si.StdOutput, si.StdErr)
		}
		if attrList == nil {
			t.Fatalf("expected ProcThreadAttributeList to bind ConPTY and Job attributes")
		}

		childH := openWaitHandle(t, meta.childPID)
		gcH := openWaitHandle(t, meta.grandchildPID)
		if err := mgr.Close("pty_win_startup"); err != nil {
			t.Fatalf("Close failed: %v", err)
		}
		assertProcessExited(t, "startup/child", childH, 3*time.Second)
		assertProcessExited(t, "startup/grandchild", gcH, 3*time.Second)
	})

	t.Run("CloseAllKillsAllProcessTrees", func(t *testing.T) {
		tmpDir := t.TempDir()
		fakePower := &fakePlatformInhibitor{}
		inhibitor := power.NewInhibitorWithPlatform(0, fakePower)
		mgr := NewManager("hst_win_closeall", inhibitor, nil)
		defer mgr.CloseAll()

		var handles []windows.Handle
		for _, id := range []string{"pty_all_1", "pty_all_2"} {
			metaFile := filepath.Join(tmpDir, id+".meta")
			if err := mgr.Open(OpenOptions{
				PtyID: id,
				Shell: helperShellCommand(t, "hold", metaFile),
				Cols:  80,
				Rows:  24,
			}); err != nil {
				t.Fatalf("Open %s failed: %v", id, err)
			}
			meta := waitHelperMeta(t, metaFile)
			ch := openWaitHandle(t, meta.childPID)
			gh := openWaitHandle(t, meta.grandchildPID)
			assertProcessAlive(t, id+"/child", ch)
			assertProcessAlive(t, id+"/grandchild", gh)
			handles = append(handles, ch, gh)
		}

		if mgr.ActiveCount() != 2 || !inhibitor.Active() {
			t.Fatalf("expected 2 active sessions and active inhibitor")
		}

		mgr.CloseAll()
		for i, h := range handles {
			assertProcessExited(t, fmt.Sprintf("proc[%d]", i), h, 3*time.Second)
		}
		if mgr.ActiveCount() != 0 || inhibitor.Active() {
			t.Fatalf("expected clean state after CloseAll, got count=%d active=%v",
				mgr.ActiveCount(), inhibitor.Active())
		}
	})

	t.Run("NaturalExitPreservesExitCodeDrainsTailAndKillsGrandchild", func(t *testing.T) {
		tmpDir := t.TempDir()
		metaFile := filepath.Join(tmpDir, "natural.meta")

		fakePower := &fakePlatformInhibitor{}
		inhibitor := power.NewInhibitorWithPlatform(0, fakePower)

		var outMu sync.Mutex
		var outBuf strings.Builder
		closedCh := make(chan protocol.PtyOutputEvent, 2)

		mgr := NewManager("hst_win_natural", inhibitor, func(ev protocol.PtyOutputEvent) {
			if ev.DataBase64 != "" {
				if raw, err := base64.StdEncoding.DecodeString(ev.DataBase64); err == nil {
					outMu.Lock()
					outBuf.Write(raw)
					outMu.Unlock()
				}
			}
			if ev.Closed {
				closedCh <- ev
			}
		})
		defer mgr.CloseAll()

		if err := mgr.Open(OpenOptions{
			PtyID: "pty_win_natural",
			Shell: helperShellCommand(t, "natural_exit_42", metaFile),
			Cols:  80,
			Rows:  24,
		}); err != nil {
			t.Fatalf("Open failed: %v", err)
		}

		meta := waitHelperMeta(t, metaFile)
		childH := openWaitHandle(t, meta.childPID)
		gcH := openWaitHandle(t, meta.grandchildPID)
		assertProcessAlive(t, "child", childH)
		assertProcessAlive(t, "grandchild", gcH)

		// Trigger child natural exit (42) while grandchild stays alive holding ConPTY.
		if err := mgr.Write("pty_win_natural", []byte("EXIT42\r")); err != nil {
			t.Fatalf("Write EXIT42 failed: %v", err)
		}

		select {
		case ev := <-closedCh:
			if ev.ExitCode == nil || *ev.ExitCode != 42 {
				t.Fatalf("expected natural exit code 42, got %+v", ev.ExitCode)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for natural exit close event (blocked by lingering grandchild?)")
		}

		outMu.Lock()
		gotOut := outBuf.String()
		outMu.Unlock()
		if !strings.Contains(gotOut, "NATURAL_TAIL_SENTINEL_42") {
			t.Fatalf("expected bounded tail drain to capture NATURAL_TAIL_SENTINEL_42, got=%q", gotOut)
		}

		assertProcessExited(t, "child", childH, 3*time.Second)
		assertProcessExited(t, "grandchild", gcH, 3*time.Second)
		if mgr.ActiveCount() != 0 || inhibitor.Active() {
			t.Fatalf("expected ActiveCount=0 and inhibitor released after natural exit, got count=%d active=%v",
				mgr.ActiveCount(), inhibitor.Active())
		}
	})

	t.Run("BurstOutputConcurrentResizeWriteAndCloseOrder", func(t *testing.T) {
		tmpDir := t.TempDir()
		metaFile := filepath.Join(tmpDir, "burst.meta")

		var orderMu sync.Mutex
		var trackedIn, trackedOut, trackedHPC windows.Handle
		var closedIn, closedOut bool
		var closePseudoCount int32
		var pipesClosedBeforeHPC bool

		withWinPTYOps(t, func(ops *winPTYOps) {
			origPipe := ops.createPipe
			origCreatePC := ops.createPseudoConsole
			origCloseHandle := ops.closeHandle
			origClosePC := ops.closePseudoConsole
			pipeCalls := 0

			ops.createPipe = func(r, w *windows.Handle, sa *windows.SecurityAttributes, size uint32) error {
				err := origPipe(r, w, sa, size)
				if err == nil {
					orderMu.Lock()
					pipeCalls++
					if pipeCalls == 1 {
						trackedIn = *w
					} else if pipeCalls == 2 {
						trackedOut = *r
					}
					orderMu.Unlock()
				}
				return err
			}
			ops.createPseudoConsole = func(size windows.Coord, in, out windows.Handle, flags uint32, hpc *windows.Handle) error {
				err := origCreatePC(size, in, out, flags, hpc)
				if err == nil {
					orderMu.Lock()
					trackedHPC = *hpc
					orderMu.Unlock()
				}
				return err
			}
			ops.closeHandle = func(h windows.Handle) error {
				err := origCloseHandle(h)
				orderMu.Lock()
				if h == trackedIn {
					closedIn = true
				}
				if h == trackedOut {
					closedOut = true
				}
				orderMu.Unlock()
				return err
			}
			ops.closePseudoConsole = func(hpc windows.Handle) {
				orderMu.Lock()
				if hpc == trackedHPC {
					pipesClosedBeforeHPC = closedIn && closedOut
				}
				orderMu.Unlock()
				atomic.AddInt32(&closePseudoCount, 1)
				origClosePC(hpc)
			}
		})

		gotOutput := make(chan struct{}, 1)
		mgr := NewManager("hst_win_burst", nil, func(ev protocol.PtyOutputEvent) {
			if ev.DataBase64 != "" {
				select {
				case gotOutput <- struct{}{}:
				default:
				}
				// Slow consumer to build ConPTY output pipe backpressure.
				time.Sleep(15 * time.Millisecond)
			}
		})
		defer mgr.CloseAll()

		if err := mgr.Open(OpenOptions{
			PtyID: "pty_win_burst",
			Shell: helperShellCommand(t, "burst", metaFile),
			Cols:  80,
			Rows:  24,
		}); err != nil {
			t.Fatalf("Open burst failed: %v", err)
		}
		meta := waitHelperMeta(t, metaFile)
		ws := getWindowsSession(t, mgr, "pty_win_burst")
		childH := openWaitHandle(t, meta.childPID)
		gcH := openWaitHandle(t, meta.grandchildPID)

		select {
		case <-gotOutput:
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for burst output")
		}

		var wg sync.WaitGroup
		stopStorm := make(chan struct{})
		wg.Add(2)
		go func() {
			defer wg.Done()
			for i := 0; i < 20; i++ {
				select {
				case <-stopStorm:
					return
				default:
					_ = ws.Resize(80+i, 24+i)
				}
			}
		}()
		go func() {
			defer wg.Done()
			payload := []byte(strings.Repeat("x", 1024))
			for i := 0; i < 20; i++ {
				select {
				case <-stopStorm:
					return
				default:
					_, _ = ws.Write(payload)
				}
			}
		}()

		// Race concurrent Close calls against burst output, Resize, and Write.
		var closeWG sync.WaitGroup
		for i := 0; i < 4; i++ {
			closeWG.Add(1)
			go func() {
				defer closeWG.Done()
				_ = mgr.Close("pty_win_burst")
				_ = ws.Close()
			}()
		}
		closeWG.Wait()
		close(stopStorm)
		wg.Wait()

		assertProcessExited(t, "burst/child", childH, 3*time.Second)
		assertProcessExited(t, "burst/grandchild", gcH, 3*time.Second)

		if got := atomic.LoadInt32(&closePseudoCount); got != 1 {
			t.Fatalf("expected ClosePseudoConsole called exactly once, got %d", got)
		}
		orderMu.Lock()
		okOrder := pipesClosedBeforeHPC
		orderMu.Unlock()
		if !okOrder {
			t.Fatalf("expected host input and output pipes to close strictly before ClosePseudoConsole")
		}
		if _, err := ws.Write([]byte("rejected")); !errors.Is(err, io.ErrClosedPipe) {
			t.Fatalf("expected Write after Close to return io.ErrClosedPipe, got %v", err)
		}
	})

	t.Run("BurstPipeEndBlockingClose", func(t *testing.T) {
		ops := defaultWinPTYOps()
		var mu sync.Mutex
		closeCalls := 0
		origClose := ops.closeHandle
		ops.closeHandle = func(h windows.Handle) error {
			mu.Lock()
			closeCalls++
			mu.Unlock()
			return origClose(h)
		}

		var readR, readW, writeR, writeW windows.Handle
		if err := ops.createPipe(&readR, &readW, nil, 1024); err != nil {
			t.Fatalf("CreatePipe(read) failed: %v", err)
		}
		if err := ops.createPipe(&writeR, &writeW, nil, 1024); err != nil {
			_ = ops.closeHandle(readR)
			_ = ops.closeHandle(readW)
			t.Fatalf("CreatePipe(write) failed: %v", err)
		}
		reader := newPipeEnd(readR, ops)
		readPeer := newPipeEnd(readW, ops)
		writer := newPipeEnd(writeW, ops)
		writePeer := newPipeEnd(writeR, ops)

		// Blocked Read must be cancelled by Close and return io.EOF.
		readDone := make(chan error, 1)
		go func() {
			buf := make([]byte, 64)
			_, err := reader.Read(buf)
			readDone <- err
		}()
		waitPipeActive(t, reader, 1)
		readerClosed := make(chan struct{})
		go func() {
			reader.Close()
			close(readerClosed)
		}()
		select {
		case <-readerClosed:
		case <-time.After(2 * time.Second):
			t.Fatalf("pipeEnd.Close hung while Read was blocked")
		}
		select {
		case err := <-readDone:
			if !errors.Is(err, io.EOF) {
				t.Fatalf("blocked Read after Close = %v, want io.EOF", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("blocked pipeEnd.Read did not return after Close")
		}
		reader.Close()
		readPeer.Close()

		// Blocked Write must be cancelled by Close, reject follow-up writes, and close once.
		writeDone := make(chan error, 1)
		go func() {
			_, err := writer.Write(make([]byte, 1<<20))
			writeDone <- err
		}()
		waitPipeActive(t, writer, 1)
		writerClosed := make(chan struct{})
		go func() {
			writer.Close()
			close(writerClosed)
		}()
		select {
		case <-writerClosed:
		case <-time.After(2 * time.Second):
			t.Fatalf("pipeEnd.Close hung while Write was blocked")
		}
		select {
		case err := <-writeDone:
			if !errors.Is(err, io.ErrClosedPipe) {
				t.Fatalf("blocked Write after Close = %v, want io.ErrClosedPipe", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("blocked pipeEnd.Write did not return after Close")
		}
		writer.Close()
		writePeer.Close()
		if _, err := writer.Write([]byte("after-close")); !errors.Is(err, io.ErrClosedPipe) {
			t.Fatalf("Write after Close = %v, want io.ErrClosedPipe", err)
		}

		mu.Lock()
		gotCloseCalls := closeCalls
		mu.Unlock()
		if gotCloseCalls != 4 {
			t.Fatalf("expected each pipe handle closed exactly once, got %d CloseHandle calls", gotCloseCalls)
		}
	})

	t.Run("BurstTailDrainBounded", func(t *testing.T) {
		ops := defaultWinPTYOps()
		ops.tailDrainTimeout = 30 * time.Millisecond

		// Bounded timeout when neither outEOF nor explicit Close arrives.
		timed := &windowsSession{
			ops:             ops,
			outEOF:          make(chan struct{}),
			explicitCloseCh: make(chan struct{}),
		}
		start := time.Now()
		timed.waitTailDrain()
		elapsed := time.Since(start)
		if elapsed < 15*time.Millisecond {
			t.Fatalf("waitTailDrain returned early (%v) without EOF or explicit close", elapsed)
		}
		if elapsed > 2*time.Second {
			t.Fatalf("waitTailDrain was not bounded, took %v", elapsed)
		}

		// outEOF unblocks promptly without waiting for the full timeout.
		eofCh := make(chan struct{})
		close(eofCh)
		eofSess := &windowsSession{
			ops:             winPTYOps{tailDrainTimeout: 5 * time.Second},
			outEOF:          eofCh,
			explicitCloseCh: make(chan struct{}),
		}
		start = time.Now()
		eofSess.waitTailDrain()
		if d := time.Since(start); d > 500*time.Millisecond {
			t.Fatalf("waitTailDrain did not return promptly on outEOF, took %v", d)
		}

		// Explicit close unblocks promptly without waiting for the full timeout.
		closeCh := make(chan struct{})
		close(closeCh)
		closeSess := &windowsSession{
			ops:             winPTYOps{tailDrainTimeout: 5 * time.Second},
			outEOF:          make(chan struct{}),
			explicitCloseCh: closeCh,
		}
		start = time.Now()
		closeSess.waitTailDrain()
		if d := time.Since(start); d > 500*time.Millisecond {
			t.Fatalf("waitTailDrain did not return promptly on explicit close, took %v", d)
		}

		// Non-positive timeout disables tail draining and returns immediately.
		zeroSess := &windowsSession{
			ops:             winPTYOps{tailDrainTimeout: 0},
			outEOF:          make(chan struct{}),
			explicitCloseCh: make(chan struct{}),
		}
		start = time.Now()
		zeroSess.waitTailDrain()
		if d := time.Since(start); d > 500*time.Millisecond {
			t.Fatalf("waitTailDrain with zero timeout blocked for %v", d)
		}
	})

	t.Run("ErrorRecoverableAndRollbackOrder", func(t *testing.T) {
		tmpDir := t.TempDir()

		// 1. Job configuration failure rolls back Job handle, logs sanitized errno, and allows reopening same PtyID.
		t.Run("configure_job", func(t *testing.T) {
			var mu sync.Mutex
			var diags []diagEntry
			var createdJob windows.Handle
			var gotLimitFlags uint32
			closedJob := false

			withWinPTYOps(t, func(ops *winPTYOps) {
				origCreateJob := ops.createJobObject
				origClose := ops.closeHandle
				ops.createJobObject = func(sa *windows.SecurityAttributes, name *uint16) (windows.Handle, error) {
					h, err := origCreateJob(sa, name)
					if err == nil {
						mu.Lock()
						createdJob = h
						mu.Unlock()
					}
					return h, err
				}
				ops.setInformationJobObj = func(job windows.Handle, class uint32, info *windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION) error {
					if info != nil {
						mu.Lock()
						gotLimitFlags = info.BasicLimitInformation.LimitFlags
						mu.Unlock()
					}
					return windows.ERROR_ACCESS_DENIED
				}
				ops.closeHandle = func(h windows.Handle) error {
					err := origClose(h)
					mu.Lock()
					if h == createdJob {
						closedJob = true
					}
					mu.Unlock()
					return err
				}
				ops.logDiag = func(stage, errCode string) {
					mu.Lock()
					diags = append(diags, diagEntry{stage: stage, errCode: errCode})
					mu.Unlock()
				}
			})

			fakePower := &fakePlatformInhibitor{}
			inhibitor := power.NewInhibitorWithPlatform(0, fakePower)
			mgr := NewManager("hst_err_job", inhibitor, nil)
			defer mgr.CloseAll()

			metaFile := filepath.Join(tmpDir, "recover_job.meta")
			shell := helperShellCommand(t, "hold", metaFile)
			if err := mgr.Open(OpenOptions{PtyID: "pty_recover_job", Shell: shell}); err == nil {
				t.Fatalf("expected Open to fail when Job configuration fails")
			}

			mu.Lock()
			gotClosedJob := closedJob
			limitFlags := gotLimitFlags
			gotDiags := append([]diagEntry(nil), diags...)
			mu.Unlock()
			if limitFlags != windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE {
				t.Fatalf("expected configure_job LimitFlags=0x%x, got 0x%x", windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, limitFlags)
			}
			if !gotClosedJob {
				t.Fatalf("expected Job handle to be closed on configure_job rollback")
			}
			assertHasDiag(t, gotDiags, "configure_job", "0x5(5)")
			if mgr.ActiveCount() != 0 || inhibitor.Active() {
				t.Fatalf("expected zero sessions and inactive inhibitor after failed Open")
			}

			// Restore default ops and reopen with the exact same PtyID.
			winOpsMu.Lock()
			winOps = defaultWinPTYOps()
			winOpsMu.Unlock()

			if err := mgr.Open(OpenOptions{PtyID: "pty_recover_job", Shell: shell}); err != nil {
				t.Fatalf("expected retry Open with same PtyID to succeed, got %v", err)
			}
			meta := waitHelperMeta(t, metaFile)
			childH := openWaitHandle(t, meta.childPID)
			gcH := openWaitHandle(t, meta.grandchildPID)
			if err := mgr.Close("pty_recover_job"); err != nil {
				t.Fatalf("Close after recovery failed: %v", err)
			}
			assertProcessExited(t, "recover_job/child", childH, 3*time.Second)
			assertProcessExited(t, "recover_job/grandchild", gcH, 3*time.Second)
		})

		// 2. CreateProcess failure closes pipes strictly BEFORE ClosePseudoConsole, closes Job, and allows reopening same PtyID.
		t.Run("create_process", func(t *testing.T) {
			var mu sync.Mutex
			var diags []diagEntry
			var createdJob, trackedIn, trackedOut, trackedHPC windows.Handle
			var closedJob, closedIn, closedOut, pipesBeforeHPC bool
			pipeCalls := 0

			withWinPTYOps(t, func(ops *winPTYOps) {
				origCreateJob := ops.createJobObject
				origPipe := ops.createPipe
				origCreatePC := ops.createPseudoConsole
				origClose := ops.closeHandle
				origClosePC := ops.closePseudoConsole

				ops.createJobObject = func(sa *windows.SecurityAttributes, name *uint16) (windows.Handle, error) {
					h, err := origCreateJob(sa, name)
					if err == nil {
						mu.Lock()
						createdJob = h
						mu.Unlock()
					}
					return h, err
				}
				ops.createPipe = func(r, w *windows.Handle, sa *windows.SecurityAttributes, size uint32) error {
					err := origPipe(r, w, sa, size)
					if err == nil {
						mu.Lock()
						pipeCalls++
						if pipeCalls == 1 {
							trackedIn = *w
						} else if pipeCalls == 2 {
							trackedOut = *r
						}
						mu.Unlock()
					}
					return err
				}
				ops.createPseudoConsole = func(size windows.Coord, in, out windows.Handle, flags uint32, hpc *windows.Handle) error {
					err := origCreatePC(size, in, out, flags, hpc)
					if err == nil {
						mu.Lock()
						trackedHPC = *hpc
						mu.Unlock()
					}
					return err
				}
				ops.createProcess = func(appName, cmdLine *uint16, procSec, threadSec *windows.SecurityAttributes, inherit bool, flags uint32, env, dir *uint16, si *windows.StartupInfo, pi *windows.ProcessInformation) error {
					return windows.ERROR_FILE_NOT_FOUND
				}
				ops.closeHandle = func(h windows.Handle) error {
					err := origClose(h)
					mu.Lock()
					switch h {
					case createdJob:
						closedJob = true
					case trackedIn:
						closedIn = true
					case trackedOut:
						closedOut = true
					}
					mu.Unlock()
					return err
				}
				ops.closePseudoConsole = func(hpc windows.Handle) {
					mu.Lock()
					if hpc == trackedHPC {
						pipesBeforeHPC = closedIn && closedOut
					}
					mu.Unlock()
					origClosePC(hpc)
				}
				ops.logDiag = func(stage, errCode string) {
					mu.Lock()
					diags = append(diags, diagEntry{stage: stage, errCode: errCode})
					mu.Unlock()
				}
			})

			mgr := NewManager("hst_err_cp", nil, nil)
			defer mgr.CloseAll()

			metaFile := filepath.Join(tmpDir, "recover_cp.meta")
			shell := helperShellCommand(t, "hold", metaFile)
			if err := mgr.Open(OpenOptions{PtyID: "pty_recover_cp", Shell: shell}); err == nil {
				t.Fatalf("expected Open to fail when CreateProcess fails")
			}

			mu.Lock()
			ok := closedJob && closedIn && closedOut && pipesBeforeHPC
			gotDiags := append([]diagEntry(nil), diags...)
			mu.Unlock()
			if !ok {
				t.Fatalf("rollback invariant violated: closedJob=%v closedIn=%v closedOut=%v pipesBeforeHPC=%v",
					closedJob, closedIn, closedOut, pipesBeforeHPC)
			}
			assertHasDiag(t, gotDiags, "create_process", "0x2(2)")

			// Restore default ops and reopen same PtyID.
			winOpsMu.Lock()
			winOps = defaultWinPTYOps()
			winOpsMu.Unlock()

			if err := mgr.Open(OpenOptions{PtyID: "pty_recover_cp", Shell: shell}); err != nil {
				t.Fatalf("expected retry Open with same PtyID to succeed, got %v", err)
			}
			meta := waitHelperMeta(t, metaFile)
			childH := openWaitHandle(t, meta.childPID)
			gcH := openWaitHandle(t, meta.grandchildPID)
			if err := mgr.Close("pty_recover_cp"); err != nil {
				t.Fatalf("Close after retry failed: %v", err)
			}
			assertProcessExited(t, "recover_cp/child", childH, 3*time.Second)
			assertProcessExited(t, "recover_cp/grandchild", gcH, 3*time.Second)
		})

		// 3. TerminateJobObject failure logs sanitized code and STILL terminates tree via last-handle KILL_ON_JOB_CLOSE.
		t.Run("terminate_job", func(t *testing.T) {
			var mu sync.Mutex
			var diags []diagEntry
			withWinPTYOps(t, func(ops *winPTYOps) {
				ops.terminateJobObject = func(job windows.Handle, exitCode uint32) error {
					return windows.ERROR_ACCESS_DENIED
				}
				ops.logDiag = func(stage, errCode string) {
					mu.Lock()
					diags = append(diags, diagEntry{stage: stage, errCode: errCode})
					mu.Unlock()
				}
			})

			mgr := NewManager("hst_err_term", nil, nil)
			defer mgr.CloseAll()

			metaFile := filepath.Join(tmpDir, "term_err.meta")
			shell := helperShellCommand(t, "hold", metaFile)
			if err := mgr.Open(OpenOptions{PtyID: "pty_term_err", Shell: shell}); err != nil {
				t.Fatalf("Open failed: %v", err)
			}
			meta := waitHelperMeta(t, metaFile)
			childH := openWaitHandle(t, meta.childPID)
			gcH := openWaitHandle(t, meta.grandchildPID)

			if err := mgr.Close("pty_term_err"); err != nil {
				t.Fatalf("Close failed: %v", err)
			}
			// Even though TerminateJobObject failed, releasing the last Job handle triggers KILL_ON_JOB_CLOSE.
			assertProcessExited(t, "term_err/child", childH, 3*time.Second)
			assertProcessExited(t, "term_err/grandchild", gcH, 3*time.Second)

			mu.Lock()
			gotDiags := append([]diagEntry(nil), diags...)
			mu.Unlock()
			assertHasDiag(t, gotDiags, "terminate_job", "0x5(5)")
		})

		// 3b. CloseHandle(job) failure logs sanitized code and still completes cleanup/recovery.
		t.Run("close_job", func(t *testing.T) {
			var mu sync.Mutex
			var diags []diagEntry
			var createdJob windows.Handle
			withWinPTYOps(t, func(ops *winPTYOps) {
				origCreateJob := ops.createJobObject
				origClose := ops.closeHandle
				ops.createJobObject = func(sa *windows.SecurityAttributes, name *uint16) (windows.Handle, error) {
					h, err := origCreateJob(sa, name)
					if err == nil {
						mu.Lock()
						createdJob = h
						mu.Unlock()
					}
					return h, err
				}
				ops.closeHandle = func(h windows.Handle) error {
					err := origClose(h)
					mu.Lock()
					isJob := h == createdJob
					mu.Unlock()
					if isJob {
						return windows.ERROR_ACCESS_DENIED
					}
					return err
				}
				ops.logDiag = func(stage, errCode string) {
					mu.Lock()
					diags = append(diags, diagEntry{stage: stage, errCode: errCode})
					mu.Unlock()
				}
			})

			mgr := NewManager("hst_err_closejob", nil, nil)
			defer mgr.CloseAll()

			metaFile := filepath.Join(tmpDir, "close_job_err.meta")
			shell := helperShellCommand(t, "hold", metaFile)
			if err := mgr.Open(OpenOptions{PtyID: "pty_close_job_err", Shell: shell}); err != nil {
				t.Fatalf("Open failed: %v", err)
			}
			meta := waitHelperMeta(t, metaFile)
			childH := openWaitHandle(t, meta.childPID)
			gcH := openWaitHandle(t, meta.grandchildPID)

			if err := mgr.Close("pty_close_job_err"); err != nil {
				t.Fatalf("Close failed: %v", err)
			}
			assertProcessExited(t, "close_job_err/child", childH, 3*time.Second)
			assertProcessExited(t, "close_job_err/grandchild", gcH, 3*time.Second)

			mu.Lock()
			gotDiags := append([]diagEntry(nil), diags...)
			mu.Unlock()
			assertHasDiag(t, gotDiags, "close_job", "0x5(5)")
		})

		// 4. WaitForSingleObject failure logs sanitized code, triggers tree cleanup, and never hangs WaitExitCode/Close.
		t.Run("wait_process", func(t *testing.T) {
			var mu sync.Mutex
			var diags []diagEntry
			releaseWait := make(chan struct{})

			withWinPTYOps(t, func(ops *winPTYOps) {
				ops.waitForSingleObject = func(h windows.Handle, ms uint32) (uint32, error) {
					<-releaseWait
					return uint32(windows.WAIT_FAILED), windows.ERROR_INVALID_HANDLE
				}
				ops.logDiag = func(stage, errCode string) {
					mu.Lock()
					diags = append(diags, diagEntry{stage: stage, errCode: errCode})
					mu.Unlock()
				}
			})

			closedCh := make(chan protocol.PtyOutputEvent, 2)
			fakePower := &fakePlatformInhibitor{}
			inhibitor := power.NewInhibitorWithPlatform(0, fakePower)
			mgr := NewManager("hst_err_wait", inhibitor, func(ev protocol.PtyOutputEvent) {
				if ev.Closed {
					closedCh <- ev
				}
			})
			defer mgr.CloseAll()

			metaFile := filepath.Join(tmpDir, "wait_err.meta")
			shell := helperShellCommand(t, "hold", metaFile)
			if err := mgr.Open(OpenOptions{PtyID: "pty_wait_err", Shell: shell}); err != nil {
				t.Fatalf("Open failed: %v", err)
			}
			meta := waitHelperMeta(t, metaFile)
			childH := openWaitHandle(t, meta.childPID)
			gcH := openWaitHandle(t, meta.grandchildPID)

			close(releaseWait)

			select {
			case ev := <-closedCh:
				if ev.ExitCode == nil || *ev.ExitCode != -1 {
					t.Fatalf("expected wait failure exit code -1, got %+v", ev.ExitCode)
				}
			case <-time.After(3 * time.Second):
				t.Fatalf("timed out waiting for cleanup after wait_process failure")
			}

			assertProcessExited(t, "wait_err/child", childH, 3*time.Second)
			assertProcessExited(t, "wait_err/grandchild", gcH, 3*time.Second)
			if mgr.ActiveCount() != 0 || inhibitor.Active() {
				t.Fatalf("expected clean state after wait_process failure, got count=%d active=%v",
					mgr.ActiveCount(), inhibitor.Active())
			}

			mu.Lock()
			gotDiags := append([]diagEntry(nil), diags...)
			mu.Unlock()
			assertHasDiag(t, gotDiags, "wait_process", "0x6(6)")

			// Restore default ops and verify same PtyID can be reopened cleanly.
			winOpsMu.Lock()
			winOps = defaultWinPTYOps()
			winOpsMu.Unlock()

			metaFile2 := filepath.Join(tmpDir, "wait_err_reopen.meta")
			if err := mgr.Open(OpenOptions{PtyID: "pty_wait_err", Shell: helperShellCommand(t, "hold", metaFile2)}); err != nil {
				t.Fatalf("reopen after wait_process failure failed: %v", err)
			}
			meta2 := waitHelperMeta(t, metaFile2)
			c2 := openWaitHandle(t, meta2.childPID)
			g2 := openWaitHandle(t, meta2.grandchildPID)
			if err := mgr.Close("pty_wait_err"); err != nil {
				t.Fatalf("Close reopened session failed: %v", err)
			}
			assertProcessExited(t, "wait_err_reopen/child", c2, 3*time.Second)
			assertProcessExited(t, "wait_err_reopen/grandchild", g2, 3*time.Second)
		})

		// 5. Exit-code query failure logs sanitized code, keeps bounded cleanup, and allows reopening same PtyID.
		t.Run("exit_code", func(t *testing.T) {
			var mu sync.Mutex
			var diags []diagEntry
			withWinPTYOps(t, func(ops *winPTYOps) {
				ops.getExitCodeProcess = func(h windows.Handle, code *uint32) error {
					return windows.ERROR_ACCESS_DENIED
				}
				ops.logDiag = func(stage, errCode string) {
					mu.Lock()
					diags = append(diags, diagEntry{stage: stage, errCode: errCode})
					mu.Unlock()
				}
			})

			closedCh := make(chan protocol.PtyOutputEvent, 2)
			fakePower := &fakePlatformInhibitor{}
			inhibitor := power.NewInhibitorWithPlatform(0, fakePower)
			mgr := NewManager("hst_err_exitcode", inhibitor, func(ev protocol.PtyOutputEvent) {
				if ev.Closed {
					closedCh <- ev
				}
			})
			defer mgr.CloseAll()

			metaFile := filepath.Join(tmpDir, "exitcode_err.meta")
			shell := helperShellCommand(t, "hold", metaFile)
			if err := mgr.Open(OpenOptions{PtyID: "pty_exitcode_err", Shell: shell}); err != nil {
				t.Fatalf("Open failed: %v", err)
			}
			meta := waitHelperMeta(t, metaFile)
			childH := openWaitHandle(t, meta.childPID)
			gcH := openWaitHandle(t, meta.grandchildPID)

			if err := mgr.Close("pty_exitcode_err"); err != nil {
				t.Fatalf("Close failed: %v", err)
			}
			assertProcessExited(t, "exit_code/child", childH, 3*time.Second)
			assertProcessExited(t, "exit_code/grandchild", gcH, 3*time.Second)

			select {
			case ev := <-closedCh:
				if ev.ExitCode == nil || *ev.ExitCode != -1 {
					t.Fatalf("expected exit code -1 after GetExitCodeProcess failure, got %+v", ev.ExitCode)
				}
			case <-time.After(3 * time.Second):
				t.Fatalf("timed out waiting for closed event after exit_code failure")
			}

			mu.Lock()
			gotDiags := append([]diagEntry(nil), diags...)
			mu.Unlock()
			assertHasDiag(t, gotDiags, "exit_code", "0x5(5)")

			restoreDefaultWinPTYOps()
			assertSessionReopenAndClose(t, mgr, "pty_exitcode_err", filepath.Join(tmpDir, "exitcode_err_reopen.meta"))
		})

		// 5b. WaitExitCode timeout logs wait_exit_timeout and returns -1 (never misreporting zero-value exit code 0).
		t.Run("wait_exit_timeout", func(t *testing.T) {
			var mu sync.Mutex
			var diags []diagEntry
			ops := defaultWinPTYOps()
			ops.waitExitTimeout = 25 * time.Millisecond
			ops.logDiag = func(stage, errCode string) {
				mu.Lock()
				diags = append(diags, diagEntry{stage: stage, errCode: errCode})
				mu.Unlock()
			}

			// Deliberately leave exitCode at Go zero value (0) to verify timeout returns -1.
			stuck := &windowsSession{
				ops:      ops,
				waitDone: make(chan struct{}),
			}
			if got := stuck.WaitExitCode(); got != -1 {
				t.Fatalf("WaitExitCode() on timeout = %d, want -1", got)
			}
			mu.Lock()
			gotDiags := append([]diagEntry(nil), diags...)
			mu.Unlock()
			assertHasDiag(t, gotDiags, "wait_exit_timeout", "timeout")

			// A genuinely exited session with exitCode 0 still returns 0 without logging timeout.
			doneCh := make(chan struct{})
			close(doneCh)
			doneZero := &windowsSession{
				ops:      ops,
				exitCode: 0,
				waitDone: doneCh,
			}
			if got := doneZero.WaitExitCode(); got != 0 {
				t.Fatalf("WaitExitCode() after normal exit 0 = %d, want 0", got)
			}
			mu.Lock()
			diagCount := len(diags)
			mu.Unlock()
			if diagCount != 1 {
				t.Fatalf("expected no extra wait_exit_timeout diagnostic on already-exited session, got %d entries", diagCount)
			}
		})

		// 5c. Close remains bounded when WaitForSingleObject hangs, logs wait_exit_timeout, and releases the process tree.
		t.Run("close_wait_exit_timeout", func(t *testing.T) {
			var mu sync.Mutex
			var diags []diagEntry
			releaseWait := make(chan struct{})
			var releaseOnce sync.Once
			release := func() { releaseOnce.Do(func() { close(releaseWait) }) }
			defer release()

			withWinPTYOps(t, func(ops *winPTYOps) {
				ops.waitExitTimeout = 25 * time.Millisecond
				ops.waitForSingleObject = func(h windows.Handle, ms uint32) (uint32, error) {
					<-releaseWait
					return uint32(windows.WAIT_FAILED), windows.ERROR_INVALID_HANDLE
				}
				ops.logDiag = func(stage, errCode string) {
					mu.Lock()
					diags = append(diags, diagEntry{stage: stage, errCode: errCode})
					mu.Unlock()
				}
			})

			closedCh := make(chan protocol.PtyOutputEvent, 2)
			fakePower := &fakePlatformInhibitor{}
			inhibitor := power.NewInhibitorWithPlatform(0, fakePower)
			mgr := NewManager("hst_close_wait_timeout", inhibitor, func(ev protocol.PtyOutputEvent) {
				if ev.Closed {
					closedCh <- ev
				}
			})
			defer mgr.CloseAll()

			metaFile := filepath.Join(tmpDir, "close_wait_timeout.meta")
			shell := helperShellCommand(t, "hold", metaFile)
			if err := mgr.Open(OpenOptions{PtyID: "pty_close_wait_timeout", Shell: shell}); err != nil {
				t.Fatalf("Open failed: %v", err)
			}
			meta := waitHelperMeta(t, metaFile)
			childH := openWaitHandle(t, meta.childPID)
			gcH := openWaitHandle(t, meta.grandchildPID)
			ws := getWindowsSession(t, mgr, "pty_close_wait_timeout")

			start := time.Now()
			if err := mgr.Close("pty_close_wait_timeout"); err != nil {
				t.Fatalf("Close failed: %v", err)
			}
			elapsed := time.Since(start)
			if elapsed < 10*time.Millisecond {
				t.Fatalf("expected Close to wait waitExitTimeout before timing out, returned in %v", elapsed)
			}
			if elapsed > 2*time.Second {
				t.Fatalf("Close was not bounded by waitExitTimeout, took %v", elapsed)
			}
			assertProcessExited(t, "close_wait_timeout/child", childH, 3*time.Second)
			assertProcessExited(t, "close_wait_timeout/grandchild", gcH, 3*time.Second)

			mu.Lock()
			gotDiags := append([]diagEntry(nil), diags...)
			mu.Unlock()
			assertHasDiag(t, gotDiags, "wait_exit_timeout", "timeout")

			select {
			case ev := <-closedCh:
				if ev.ExitCode == nil || *ev.ExitCode != -1 {
					t.Fatalf("expected closed event exit code -1 on wait timeout, got %+v", ev)
				}
			case <-time.After(3 * time.Second):
				t.Fatalf("timed out waiting for closed event after bounded wait timeout")
			}

			// Unblock the mocked wait so watchProcess can release its process handle before ops restore.
			release()
			deadline := time.Now().Add(2 * time.Second)
			for {
				ws.mu.Lock()
				proc := ws.proc
				ws.mu.Unlock()
				if !isValidHandle(proc) {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("watchProcess did not release process handle after wait unblocked")
				}
				time.Sleep(5 * time.Millisecond)
			}
		})

		// 6. Partial initialization failures release exactly the acquired resources and never touch invalid handles.
		t.Run("partial_init_rollback", func(t *testing.T) {
			type jobListCapture struct {
				called bool
				job    windows.Handle
				size   uintptr
			}
			var jobListMu sync.Mutex
			var jobList jobListCapture

			cases := []struct {
				name         string
				stage        string
				wantCode     string
				wantAcquired int
				wantHPCClose bool
				inject       func(ops *winPTYOps)
				verify       func(t *testing.T, acquired []windows.Handle)
			}{
				{
					name:         "create_job",
					stage:        "create_job",
					wantCode:     "0x5(5)",
					wantAcquired: 0,
					inject: func(ops *winPTYOps) {
						ops.createJobObject = func(sa *windows.SecurityAttributes, name *uint16) (windows.Handle, error) {
							return 0, windows.ERROR_ACCESS_DENIED
						}
					},
				},
				{
					name:         "configure_job",
					stage:        "configure_job",
					wantCode:     "0x5(5)",
					wantAcquired: 1,
					inject: func(ops *winPTYOps) {
						ops.setHandleInformation = func(h windows.Handle, mask, flags uint32) error {
							return windows.ERROR_ACCESS_DENIED
						}
					},
				},
				{
					name:         "create_pipe_in",
					stage:        "create_pipe_in",
					wantCode:     "0x5(5)",
					wantAcquired: 1,
					inject: func(ops *winPTYOps) {
						ops.createPipe = func(r, w *windows.Handle, sa *windows.SecurityAttributes, size uint32) error {
							return windows.ERROR_ACCESS_DENIED
						}
					},
				},
				{
					name:         "create_pipe_out",
					stage:        "create_pipe_out",
					wantCode:     "0x5(5)",
					wantAcquired: 3,
					inject: func(ops *winPTYOps) {
						orig := ops.createPipe
						calls := 0
						ops.createPipe = func(r, w *windows.Handle, sa *windows.SecurityAttributes, size uint32) error {
							calls++
							if calls == 2 {
								return windows.ERROR_ACCESS_DENIED
							}
							return orig(r, w, sa, size)
						}
					},
				},
				{
					name:         "create_conpty",
					stage:        "create_conpty",
					wantCode:     "0x5(5)",
					wantAcquired: 5,
					inject: func(ops *winPTYOps) {
						ops.createPseudoConsole = func(size windows.Coord, in, out windows.Handle, flags uint32, hpc *windows.Handle) error {
							return windows.ERROR_ACCESS_DENIED
						}
					},
				},
				{
					name:         "attr_list_conpty",
					stage:        "attr_list_conpty",
					wantCode:     "0x1f(31)",
					wantAcquired: 5,
					wantHPCClose: true,
					inject: func(ops *winPTYOps) {
						ops.updatePseudoConsole = func(attrList *windows.ProcThreadAttributeList, hpc windows.Handle) error {
							return windows.ERROR_GEN_FAILURE
						}
					},
				},
				{
					name:         "attr_list_job_list",
					stage:        "attr_list_job_list",
					wantCode:     "0x5(5)",
					wantAcquired: 5,
					wantHPCClose: true,
					inject: func(ops *winPTYOps) {
						ops.updateJobList = func(attrList *windows.ProcThreadAttributeListContainer, jobPtr *windows.Handle, size uintptr) error {
							jobListMu.Lock()
							jobList.called = true
							if jobPtr != nil {
								jobList.job = *jobPtr
							}
							jobList.size = size
							jobListMu.Unlock()
							return windows.ERROR_ACCESS_DENIED
						}
					},
					verify: func(t *testing.T, acquired []windows.Handle) {
						t.Helper()
						jobListMu.Lock()
						got := jobList
						jobListMu.Unlock()
						if !got.called {
							t.Fatalf("expected updateJobList to be called before attr_list_job_list failure")
						}
						if got.size != unsafe.Sizeof(windows.Handle(0)) {
							t.Fatalf("updateJobList size = %d, want sizeof(HANDLE)=%d", got.size, unsafe.Sizeof(windows.Handle(0)))
						}
						if len(acquired) == 0 || got.job != acquired[0] {
							t.Fatalf("updateJobList job handle = %v, want created Job handle (acquired=%v)", got.job, acquired)
						}
					},
				},
			}

			for _, tc := range cases {
				t.Run(tc.name, func(t *testing.T) {
					var mu sync.Mutex
					var diags []diagEntry
					var acquired []windows.Handle
					var closedOrder []windows.Handle
					var createdHPC windows.Handle
					hpcCloseCount := 0
					createProcessCalled := false

					withWinPTYOps(t, func(ops *winPTYOps) {
						origCreateJob := ops.createJobObject
						origCreatePipe := ops.createPipe
						origCreatePC := ops.createPseudoConsole
						origCloseHandle := ops.closeHandle
						origClosePC := ops.closePseudoConsole

						ops.createJobObject = func(sa *windows.SecurityAttributes, name *uint16) (windows.Handle, error) {
							h, err := origCreateJob(sa, name)
							if err == nil {
								mu.Lock()
								acquired = append(acquired, h)
								mu.Unlock()
							}
							return h, err
						}
						ops.createPipe = func(r, w *windows.Handle, sa *windows.SecurityAttributes, size uint32) error {
							err := origCreatePipe(r, w, sa, size)
							if err == nil {
								mu.Lock()
								acquired = append(acquired, *r, *w)
								mu.Unlock()
							}
							return err
						}
						ops.createPseudoConsole = func(size windows.Coord, in, out windows.Handle, flags uint32, hpc *windows.Handle) error {
							err := origCreatePC(size, in, out, flags, hpc)
							if err == nil {
								mu.Lock()
								createdHPC = *hpc
								mu.Unlock()
							}
							return err
						}
						ops.closeHandle = func(h windows.Handle) error {
							mu.Lock()
							closedOrder = append(closedOrder, h)
							mu.Unlock()
							return origCloseHandle(h)
						}
						ops.closePseudoConsole = func(hpc windows.Handle) {
							mu.Lock()
							if hpc == createdHPC {
								hpcCloseCount++
							}
							mu.Unlock()
							origClosePC(hpc)
						}
						ops.createProcess = func(appName, cmdLine *uint16, procSec, threadSec *windows.SecurityAttributes, inherit bool, flags uint32, env, dir *uint16, si *windows.StartupInfo, pi *windows.ProcessInformation) error {
							mu.Lock()
							createProcessCalled = true
							mu.Unlock()
							return windows.ERROR_GEN_FAILURE
						}
						ops.logDiag = func(stage, errCode string) {
							mu.Lock()
							diags = append(diags, diagEntry{stage: stage, errCode: errCode})
							mu.Unlock()
						}

						tc.inject(ops)
					})

					mgr := NewManager("hst_partial_"+tc.name, nil, nil)
					defer mgr.CloseAll()

					metaFile := filepath.Join(tmpDir, tc.name+".meta")
					shell := helperShellCommand(t, "hold", metaFile)
					if err := mgr.Open(OpenOptions{PtyID: "pty_partial", Shell: shell}); err == nil {
						t.Fatalf("expected Open to fail at %s", tc.stage)
					}

					mu.Lock()
					gotDiags := append([]diagEntry(nil), diags...)
					gotAcquired := append([]windows.Handle(nil), acquired...)
					gotClosed := append([]windows.Handle(nil), closedOrder...)
					gotHPCCount := hpcCloseCount
					gotHPC := createdHPC
					gotProcCalled := createProcessCalled
					mu.Unlock()

					assertHasDiag(t, gotDiags, tc.stage, tc.wantCode)
					if gotProcCalled {
						t.Fatalf("CreateProcess must not be called after %s failure", tc.stage)
					}
					if len(gotAcquired) != tc.wantAcquired {
						t.Fatalf("acquired %d handles before %s failure, want %d", len(gotAcquired), tc.stage, tc.wantAcquired)
					}

					acquiredSet := make(map[windows.Handle]bool, len(gotAcquired))
					for _, h := range gotAcquired {
						acquiredSet[h] = true
					}
					closedCount := make(map[windows.Handle]int, len(gotClosed))
					for _, h := range gotClosed {
						if h == gotHPC {
							t.Fatalf("HPC %v must be released via ClosePseudoConsole, not CloseHandle", h)
						}
						if !acquiredSet[h] {
							t.Fatalf("CloseHandle called on unacquired handle %v after %s failure", h, tc.stage)
						}
						closedCount[h]++
					}
					for _, h := range gotAcquired {
						if closedCount[h] != 1 {
							t.Fatalf("acquired handle %v closed %d times after %s rollback, want 1", h, closedCount[h], tc.stage)
						}
					}
					if tc.wantHPCClose {
						if gotHPCCount != 1 {
							t.Fatalf("ClosePseudoConsole called %d times after %s failure, want 1", gotHPCCount, tc.stage)
						}
					} else if gotHPCCount != 0 {
						t.Fatalf("ClosePseudoConsole called %d times after %s failure, want 0", gotHPCCount, tc.stage)
					}
					if mgr.ActiveCount() != 0 {
						t.Fatalf("expected 0 active sessions after %s rollback, got %d", tc.stage, mgr.ActiveCount())
					}
					if tc.verify != nil {
						tc.verify(t, gotAcquired)
					}

					restoreDefaultWinPTYOps()
					assertSessionReopenAndClose(t, mgr, "pty_partial", filepath.Join(tmpDir, tc.name+"_reopen.meta"))
				})
			}
		})
	})

	t.Run("GuardedSanitizedErrCode", func(t *testing.T) {
		if got := sanitizedWinErrCode(nil); got != "0" {
			t.Fatalf("sanitizedWinErrCode(nil) = %q, want 0", got)
		}
		if got := sanitizedWinErrCode(windows.ERROR_ACCESS_DENIED); got != "0x5(5)" {
			t.Fatalf("sanitizedWinErrCode(ERROR_ACCESS_DENIED) = %q, want 0x5(5)", got)
		}
		wrapped := fmt.Errorf("C:\\Users\\secret\\token.txt: %w", windows.ERROR_FILE_NOT_FOUND)
		if got := sanitizedWinErrCode(wrapped); got != "0x2(2)" {
			t.Fatalf("sanitizedWinErrCode(wrapped errno) = %q, want 0x2(2)", got)
		}
		if got := sanitizedWinErrCode(errors.New("C:\\Users\\secret\\token.txt denied")); got != "non_errno" {
			t.Fatalf("sanitizedWinErrCode(non-errno) = %q, want non_errno", got)
		}
	})
}

func assertHasDiag(t *testing.T, entries []diagEntry, stage, wantCode string) {
	t.Helper()
	for _, e := range entries {
		if e.stage == stage && e.errCode == wantCode {
			return
		}
	}
	t.Fatalf("expected diagnostic entry {stage:%q errCode:%q}, got %+v", stage, wantCode, entries)
}
