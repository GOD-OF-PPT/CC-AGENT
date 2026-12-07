package pty

import (
	"encoding/base64"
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

	// Verify power guard blocks shutdown even over interactive PTY
	if err := mgr.Write("pty_1", []byte("shutdown -h now"+eol)); err == nil {
		t.Fatalf("expected shutdown command to be blocked by guard")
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
