//go:build windows

package pty

import (
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
)

type windowsSession struct {
	mu       sync.Mutex
	closed   bool
	hpc      windows.Handle
	inFile   *os.File
	outFile  *os.File
	proc     windows.Handle
	thread   windows.Handle
	attrList *windows.ProcThreadAttributeListContainer

	once     sync.Once
	waitOnce sync.Once
	exitCode int
}

func pickWindowsShell(requested string) string {
	req := strings.TrimSpace(requested)
	if req != "" {
		// Cross-platform clients or tests may request a POSIX shell path (e.g. "/bin/sh",
		// "/bin/zsh") against a Windows host; fall back to COMSPEC/cmd.exe when absent.
		if !strings.HasPrefix(req, "/") {
			return req
		}
		if _, err := os.Stat(req); err == nil {
			return req
		}
	}
	if comspec := strings.TrimSpace(os.Getenv("COMSPEC")); comspec != "" {
		return comspec
	}
	return `C:\Windows\System32\cmd.exe`
}

func startPlatformPTY(opts OpenOptions) (platformSession, error) {
	var inRead, inWrite windows.Handle
	var outRead, outWrite windows.Handle

	if err := windows.CreatePipe(&inRead, &inWrite, nil, 0); err != nil {
		return nil, fmt.Errorf("CreatePipe stdin: %w", err)
	}
	if err := windows.CreatePipe(&outRead, &outWrite, nil, 0); err != nil {
		_ = windows.CloseHandle(inRead)
		_ = windows.CloseHandle(inWrite)
		return nil, fmt.Errorf("CreatePipe stdout: %w", err)
	}

	coord := windows.Coord{X: int16(opts.Cols), Y: int16(opts.Rows)}
	var hpc windows.Handle
	if err := windows.CreatePseudoConsole(coord, inRead, outWrite, 0, &hpc); err != nil {
		_ = windows.CloseHandle(inRead)
		_ = windows.CloseHandle(inWrite)
		_ = windows.CloseHandle(outRead)
		_ = windows.CloseHandle(outWrite)
		return nil, fmt.Errorf("CreatePseudoConsole: %w", err)
	}

	// Close the ConPTY-owned ends immediately so EOF propagates on close.
	_ = windows.CloseHandle(inRead)
	_ = windows.CloseHandle(outWrite)

	attrList, err := windows.NewProcThreadAttributeList(1)
	if err != nil {
		windows.ClosePseudoConsole(hpc)
		_ = windows.CloseHandle(inWrite)
		_ = windows.CloseHandle(outRead)
		return nil, fmt.Errorf("NewProcThreadAttributeList: %w", err)
	}

	if err := attrList.Update(
		windows.PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
		unsafe.Pointer(hpc),
		unsafe.Sizeof(hpc),
	); err != nil {
		attrList.Delete()
		windows.ClosePseudoConsole(hpc)
		_ = windows.CloseHandle(inWrite)
		_ = windows.CloseHandle(outRead)
		return nil, fmt.Errorf("UpdateProcThreadAttribute: %w", err)
	}

	cmdLine, err := windows.UTF16PtrFromString(pickWindowsShell(opts.Shell))
	if err != nil {
		attrList.Delete()
		windows.ClosePseudoConsole(hpc)
		_ = windows.CloseHandle(inWrite)
		_ = windows.CloseHandle(outRead)
		return nil, err
	}

	var cwdPtr *uint16
	cwd := opts.Cwd
	if cwd == "" {
		cwd, _ = os.UserHomeDir()
	}
	if cwd != "" {
		if st, statErr := os.Stat(cwd); statErr == nil && st.IsDir() {
			cwdPtr, _ = windows.UTF16PtrFromString(cwd)
		}
	}

	var siEx windows.StartupInfoEx
	siEx.Cb = uint32(unsafe.Sizeof(siEx))
	// Explicitly bind null std handles so headless runners (CI / Windows Service)
	// do not leak invalid parent pipe handles instead of attaching to ConPTY.
	siEx.StartupInfo.Flags = windows.STARTF_USESTDHANDLES
	siEx.StartupInfo.StdInput = 0
	siEx.StartupInfo.StdOutput = 0
	siEx.StartupInfo.StdErr = 0
	siEx.ProcThreadAttributeList = attrList.List()

	var pi windows.ProcessInformation
	flags := uint32(windows.EXTENDED_STARTUPINFO_PRESENT)
	if err := windows.CreateProcess(
		nil,
		cmdLine,
		nil,
		nil,
		false,
		flags,
		nil,
		cwdPtr,
		&siEx.StartupInfo,
		&pi,
	); err != nil {
		attrList.Delete()
		windows.ClosePseudoConsole(hpc)
		_ = windows.CloseHandle(inWrite)
		_ = windows.CloseHandle(outRead)
		return nil, fmt.Errorf("CreateProcess ConPTY: %w", err)
	}

	return &windowsSession{
		hpc:      hpc,
		inFile:   os.NewFile(uintptr(inWrite), "conpty-in"),
		outFile:  os.NewFile(uintptr(outRead), "conpty-out"),
		proc:     pi.Process,
		thread:   pi.Thread,
		attrList: attrList,
	}, nil
}

func (s *windowsSession) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	n, err := s.outFile.Read(p)
	if err != nil {
		if n > 0 {
			return n, nil
		}
		return 0, io.EOF
	}
	if n == 0 {
		return 0, io.EOF
	}
	return n, nil
}

func (s *windowsSession) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	return s.inFile.Write(p)
}

func (s *windowsSession) Resize(cols, rows int) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return io.ErrClosedPipe
	}
	return windows.ResizePseudoConsole(s.hpc, windows.Coord{X: int16(cols), Y: int16(rows)})
}

func (s *windowsSession) WaitExitCode() int {
	s.waitOnce.Do(func() {
		_, _ = windows.WaitForSingleObject(s.proc, 5000)
		var code uint32
		if err := windows.GetExitCodeProcess(s.proc, &code); err == nil {
			s.exitCode = int(code)
		}
	})
	return s.exitCode
}

func (s *windowsSession) Close() error {
	s.once.Do(func() {
		s.mu.Lock()
		s.closed = true
		hpc := s.hpc
		s.mu.Unlock()

		_ = windows.TerminateProcess(s.proc, 0)
		windows.ClosePseudoConsole(hpc)
		_ = s.inFile.Close()
		_ = s.outFile.Close()
		_ = s.WaitExitCode()
		_ = windows.CloseHandle(s.thread)
		_ = windows.CloseHandle(s.proc)
		if s.attrList != nil {
			s.attrList.Delete()
		}
	})
	return nil
}
