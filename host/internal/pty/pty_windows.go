//go:build windows

package pty

import (
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	// PROC_THREAD_ATTRIBUTE_JOB_LIST from Windows SDK WinBase.h:
	// ProcThreadAttributeValue(ProcThreadAttributeJobList=13, FALSE, TRUE, FALSE)
	// = (13 & 0xFFFF) | PROC_THREAD_ATTRIBUTE_INPUT (0x00020000).
	// Absent from golang.org/x/sys v0.31.0.
	procThreadAttributeJobList uintptr = 0x0002000D

	defaultTailDrainTimeout = 150 * time.Millisecond
	waitExitFallbackTimeout = 5 * time.Second
	maxPipeIOChunk          = 1 << 30
)

var (
	modKernel32                   = windows.NewLazySystemDLL("kernel32.dll")
	procUpdateProcThreadAttribute = modKernel32.NewProc("UpdateProcThreadAttribute")
	procSetInformationJobObject   = modKernel32.NewProc("SetInformationJobObject")
)

type winPTYOps struct {
	createPipe           func(r, w *windows.Handle, sa *windows.SecurityAttributes, size uint32) error
	createJobObject      func(sa *windows.SecurityAttributes, name *uint16) (windows.Handle, error)
	setHandleInformation func(h windows.Handle, mask, flags uint32) error
	setInformationJobObj func(job windows.Handle, class uint32, info *windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION) error
	terminateJobObject   func(job windows.Handle, exitCode uint32) error
	createPseudoConsole  func(size windows.Coord, in, out windows.Handle, flags uint32, hpc *windows.Handle) error
	resizePseudoConsole  func(hpc windows.Handle, size windows.Coord) error
	closePseudoConsole   func(hpc windows.Handle)
	updatePseudoConsole  func(attrList *windows.ProcThreadAttributeList, hpc windows.Handle) error
	updateJobList        func(attrList *windows.ProcThreadAttributeListContainer, jobPtr *windows.Handle, size uintptr) error
	createProcess        func(appName, cmdLine *uint16, procSec, threadSec *windows.SecurityAttributes, inherit bool, flags uint32, env, dir *uint16, si *windows.StartupInfo, pi *windows.ProcessInformation) error
	waitForSingleObject  func(h windows.Handle, ms uint32) (uint32, error)
	getExitCodeProcess   func(h windows.Handle, code *uint32) error
	readFile             func(h windows.Handle, p []byte, done *uint32, o *windows.Overlapped) error
	writeFile            func(h windows.Handle, p []byte, done *uint32, o *windows.Overlapped) error
	cancelIoEx           func(h windows.Handle, o *windows.Overlapped) error
	closeHandle          func(h windows.Handle) error
	logDiag              func(stage, errCode string)
	tailDrainTimeout     time.Duration
	waitExitTimeout      time.Duration
}

func defaultWinPTYOps() winPTYOps {
	return winPTYOps{
		createPipe:           windows.CreatePipe,
		createJobObject:      windows.CreateJobObject,
		setHandleInformation: windows.SetHandleInformation,
		setInformationJobObj: setInformationJobObject,
		terminateJobObject:   windows.TerminateJobObject,
		createPseudoConsole:  windows.CreatePseudoConsole,
		resizePseudoConsole:  windows.ResizePseudoConsole,
		closePseudoConsole:   windows.ClosePseudoConsole,
		updatePseudoConsole:  updatePseudoConsoleAttr,
		updateJobList: func(attrList *windows.ProcThreadAttributeListContainer, jobPtr *windows.Handle, size uintptr) error {
			return attrList.Update(procThreadAttributeJobList, unsafe.Pointer(jobPtr), size)
		},
		createProcess:       windows.CreateProcess,
		waitForSingleObject: windows.WaitForSingleObject,
		getExitCodeProcess:  windows.GetExitCodeProcess,
		readFile:            windows.ReadFile,
		writeFile:           windows.WriteFile,
		cancelIoEx:          windows.CancelIoEx,
		closeHandle:         windows.CloseHandle,
		logDiag: func(stage, errCode string) {
			_, _ = fmt.Fprintf(os.Stderr, "[cc-host][pty-win] stage=%s err_code=%s\n", stage, errCode)
		},
		tailDrainTimeout: defaultTailDrainTimeout,
		waitExitTimeout:  waitExitFallbackTimeout,
	}
}

var (
	winOpsMu sync.RWMutex
	winOps   = defaultWinPTYOps()
)

func currentWinPTYOps() winPTYOps {
	winOpsMu.RLock()
	ops := winOps
	winOpsMu.RUnlock()
	return ops
}

func updatePseudoConsoleAttr(attrList *windows.ProcThreadAttributeList, hpc windows.Handle) error {
	r1, _, e1 := procUpdateProcThreadAttribute.Call(
		uintptr(unsafe.Pointer(attrList)),
		0,
		windows.PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
		uintptr(hpc),
		unsafe.Sizeof(hpc),
		0,
		0,
	)
	if r1 == 0 {
		if e1 != nil && e1 != syscall.Errno(0) {
			return e1
		}
		return windows.ERROR_GEN_FAILURE
	}
	return nil
}

// setInformationJobObject invokes kernel32!SetInformationJobObject via LazyProc.Call
// (which carries //go:uintptrescapes) so info escapes safely and stays pinned across the syscall.
func setInformationJobObject(job windows.Handle, class uint32, info *windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION) error {
	if info == nil {
		return windows.ERROR_INVALID_PARAMETER
	}
	r1, _, e1 := procSetInformationJobObject.Call(
		uintptr(job),
		uintptr(class),
		uintptr(unsafe.Pointer(info)),
		unsafe.Sizeof(*info),
	)
	if r1 == 0 {
		if e1 != nil && e1 != syscall.Errno(0) {
			return e1
		}
		return windows.ERROR_GEN_FAILURE
	}
	return nil
}

func isValidHandle(h windows.Handle) bool {
	return h != 0 && h != windows.InvalidHandle
}

func closeHandleIfValid(ops winPTYOps, hp *windows.Handle) {
	if hp == nil || !isValidHandle(*hp) {
		return
	}
	h := *hp
	*hp = 0
	_ = ops.closeHandle(h)
}

func sanitizedWinErrCode(err error) string {
	if err == nil {
		return "0"
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		return fmt.Sprintf("0x%x(%d)", uint32(errno), uint32(errno))
	}
	return "non_errno"
}

func logStageErr(ops winPTYOps, stage string, err error) string {
	code := sanitizedWinErrCode(err)
	if ops.logDiag != nil {
		ops.logDiag(stage, code)
	}
	return code
}

func failStage(ops winPTYOps, stage string, err error) error {
	code := logStageErr(ops, stage, err)
	return fmt.Errorf("windows pty %s (code=%s): %w", stage, code, err)
}

func clampCoord(cols, rows int) windows.Coord {
	if cols <= 0 {
		cols = 80
	} else if cols > math.MaxInt16 {
		cols = math.MaxInt16
	}
	if rows <= 0 {
		rows = 24
	} else if rows > math.MaxInt16 {
		rows = math.MaxInt16
	}
	return windows.Coord{X: int16(cols), Y: int16(rows)}
}

// pipeEnd coordinates synchronous Windows pipe I/O with CancelIoEx-driven close so
// handles are never closed while a syscall is active and Close completes before ClosePseudoConsole.
type pipeEnd struct {
	mu     sync.Mutex
	handle windows.Handle
	closed bool
	active int
	done   chan struct{}
	ops    winPTYOps
}

func newPipeEnd(h windows.Handle, ops winPTYOps) *pipeEnd {
	return &pipeEnd{
		handle: h,
		done:   make(chan struct{}),
		ops:    ops,
	}
}

func (p *pipeEnd) isClosed() bool {
	if p == nil {
		return true
	}
	p.mu.Lock()
	closed := p.closed
	p.mu.Unlock()
	return closed
}

func (p *pipeEnd) beginIO() (windows.Handle, bool) {
	if p == nil {
		return 0, false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed || !isValidHandle(p.handle) {
		return 0, false
	}
	p.active++
	return p.handle, true
}

func (p *pipeEnd) endIO() {
	p.mu.Lock()
	p.active--
	if p.closed && p.active == 0 {
		if isValidHandle(p.handle) {
			_ = p.ops.closeHandle(p.handle)
			p.handle = 0
		}
		close(p.done)
	}
	p.mu.Unlock()
}

func (p *pipeEnd) Read(dst []byte) (int, error) {
	if len(dst) == 0 {
		return 0, nil
	}
	h, ok := p.beginIO()
	if !ok {
		return 0, io.EOF
	}
	defer p.endIO()

	if len(dst) > maxPipeIOChunk {
		dst = dst[:maxPipeIOChunk]
	}
	var n uint32
	err := p.ops.readFile(h, dst, &n, nil)
	if n > 0 {
		return int(n), nil
	}
	if err != nil {
		return 0, io.EOF
	}
	return 0, io.EOF
}

func (p *pipeEnd) Write(src []byte) (int, error) {
	written := 0
	for len(src) > 0 {
		h, ok := p.beginIO()
		if !ok {
			return written, io.ErrClosedPipe
		}
		chunk := src
		if len(chunk) > maxPipeIOChunk {
			chunk = chunk[:maxPipeIOChunk]
		}
		var n uint32
		err := p.ops.writeFile(h, chunk, &n, nil)
		p.endIO()
		written += int(n)
		if err != nil {
			if p.isClosed() ||
				errors.Is(err, windows.ERROR_OPERATION_ABORTED) ||
				errors.Is(err, windows.ERROR_BROKEN_PIPE) ||
				errors.Is(err, windows.ERROR_NO_DATA) {
				return written, io.ErrClosedPipe
			}
			return written, err
		}
		if n == 0 {
			return written, io.ErrShortWrite
		}
		src = src[n:]
	}
	return written, nil
}

func (p *pipeEnd) Close() {
	if p == nil {
		return
	}
	p.mu.Lock()
	if p.closed {
		done := p.done
		p.mu.Unlock()
		if done != nil {
			<-done
		}
		return
	}
	p.closed = true
	if p.active == 0 {
		if isValidHandle(p.handle) {
			_ = p.ops.closeHandle(p.handle)
			p.handle = 0
		}
		close(p.done)
		p.mu.Unlock()
		return
	}
	done := p.done
	p.mu.Unlock()

	timer := time.NewTimer(time.Millisecond)
	defer timer.Stop()
	for {
		p.mu.Lock()
		h := p.handle
		if isValidHandle(h) {
			_ = p.ops.cancelIoEx(h, nil)
		}
		p.mu.Unlock()
		if !isValidHandle(h) {
			<-done
			return
		}
		select {
		case <-done:
			return
		case <-timer.C:
			timer.Reset(time.Millisecond)
		}
	}
}

type windowsSession struct {
	ops    winPTYOps
	closed atomic.Bool

	hpcMu sync.RWMutex
	hpc   windows.Handle

	inPipe  *pipeEnd
	outPipe *pipeEnd

	mu       sync.Mutex
	job      windows.Handle
	proc     windows.Handle
	exitCode int

	waitDone          chan struct{}
	outEOF            chan struct{}
	outEOFOnce        sync.Once
	explicitCloseCh   chan struct{}
	explicitCloseOnce sync.Once
	closeOnce         sync.Once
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

func createSessionJob(ops winPTYOps) (windows.Handle, error) {
	job, err := ops.createJobObject(nil, nil)
	if err != nil {
		return 0, failStage(ops, "create_job", err)
	}
	if err := ops.setHandleInformation(job, windows.HANDLE_FLAG_INHERIT, 0); err != nil {
		_ = ops.closeHandle(job)
		return 0, failStage(ops, "configure_job", err)
	}
	var info windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	// KILL_ON_JOB_CLOSE ensures process-tree teardown on close or host exit;
	// omitting BREAKAWAY_OK / SILENT_BREAKAWAY_OK forbids children from escaping the Job.
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if err := ops.setInformationJobObj(
		job,
		windows.JobObjectExtendedLimitInformation,
		&info,
	); err != nil {
		_ = ops.closeHandle(job)
		return 0, failStage(ops, "configure_job", err)
	}
	return job, nil
}

func startPlatformPTY(opts OpenOptions) (platformSession, error) {
	ops := currentWinPTYOps()

	var (
		job        windows.Handle
		inRead     windows.Handle
		inWrite    windows.Handle
		outRead    windows.Handle
		outWrite   windows.Handle
		hpc        windows.Handle
		attrList   *windows.ProcThreadAttributeListContainer
		jobHandles [1]windows.Handle
		committed  bool
	)

	defer func() {
		if committed {
			return
		}
		if attrList != nil {
			attrList.Delete()
			runtime.KeepAlive(&jobHandles)
		}
		closeHandleIfValid(ops, &job)
		closeHandleIfValid(ops, &inRead)
		closeHandleIfValid(ops, &outWrite)
		closeHandleIfValid(ops, &inWrite)
		closeHandleIfValid(ops, &outRead)
		if isValidHandle(hpc) {
			ops.closePseudoConsole(hpc)
		}
	}()

	var err error
	job, err = createSessionJob(ops)
	if err != nil {
		return nil, err
	}

	if err := ops.createPipe(&inRead, &inWrite, nil, 0); err != nil {
		return nil, failStage(ops, "create_pipe_in", err)
	}
	if err := ops.createPipe(&outRead, &outWrite, nil, 0); err != nil {
		return nil, failStage(ops, "create_pipe_out", err)
	}

	coord := clampCoord(opts.Cols, opts.Rows)
	if err := ops.createPseudoConsole(coord, inRead, outWrite, 0, &hpc); err != nil {
		return nil, failStage(ops, "create_conpty", err)
	}

	// Close the ConPTY-owned pipe ends immediately so EOF propagates on close.
	closeHandleIfValid(ops, &inRead)
	closeHandleIfValid(ops, &outWrite)

	attrList, err = windows.NewProcThreadAttributeList(2)
	if err != nil {
		return nil, failStage(ops, "attr_list_init", err)
	}
	if err := ops.updatePseudoConsole(attrList.List(), hpc); err != nil {
		return nil, failStage(ops, "attr_list_conpty", err)
	}
	jobHandles[0] = job
	if err := ops.updateJobList(attrList, &jobHandles[0], unsafe.Sizeof(jobHandles[0])); err != nil {
		return nil, failStage(ops, "attr_list_job_list", err)
	}

	cmdLine, err := windows.UTF16PtrFromString(pickWindowsShell(opts.Shell))
	if err != nil {
		return nil, failStage(ops, "encode_command", err)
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
	if err := ops.createProcess(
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
		return nil, failStage(ops, "create_process", err)
	}

	attrList.Delete()
	runtime.KeepAlive(&jobHandles)
	attrList = nil
	closeHandleIfValid(ops, &pi.Thread)

	sess := &windowsSession{
		ops:             ops,
		hpc:             hpc,
		inPipe:          newPipeEnd(inWrite, ops),
		outPipe:         newPipeEnd(outRead, ops),
		job:             job,
		proc:            pi.Process,
		exitCode:        -1,
		waitDone:        make(chan struct{}),
		outEOF:          make(chan struct{}),
		explicitCloseCh: make(chan struct{}),
	}
	committed = true
	go sess.watchProcess()
	return sess, nil
}

func (s *windowsSession) markOutEOF() {
	if s.outEOF == nil {
		return
	}
	s.outEOFOnce.Do(func() { close(s.outEOF) })
}

func (s *windowsSession) isExplicitClose() bool {
	if s.explicitCloseCh == nil {
		return false
	}
	select {
	case <-s.explicitCloseCh:
		return true
	default:
		return false
	}
}

func (s *windowsSession) waitTailDrain() {
	timeout := s.ops.tailDrainTimeout
	if timeout <= 0 {
		return
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-s.outEOF:
	case <-s.explicitCloseCh:
	case <-timer.C:
	}
}

func (s *windowsSession) watchProcess() {
	s.mu.Lock()
	proc := s.proc
	s.mu.Unlock()

	exitCode := -1
	waitFailed := false
	if isValidHandle(proc) {
		ev, waitErr := s.ops.waitForSingleObject(proc, windows.INFINITE)
		if waitErr != nil || ev != windows.WAIT_OBJECT_0 {
			waitFailed = true
			if waitErr != nil {
				logStageErr(s.ops, "wait_process", waitErr)
			} else if s.ops.logDiag != nil {
				s.ops.logDiag("wait_process", fmt.Sprintf("wait_0x%x", ev))
			}
		} else {
			var code uint32
			if err := s.ops.getExitCodeProcess(proc, &code); err != nil {
				logStageErr(s.ops, "exit_code", err)
			} else {
				exitCode = int(code)
			}
		}
	}

	s.mu.Lock()
	s.exitCode = exitCode
	procToClose := s.proc
	s.proc = 0
	s.mu.Unlock()

	if isValidHandle(procToClose) {
		_ = s.ops.closeHandle(procToClose)
	}
	close(s.waitDone)

	s.teardown(waitFailed)
}

func (s *windowsSession) waitExitTimeout() time.Duration {
	if s.ops.waitExitTimeout > 0 {
		return s.ops.waitExitTimeout
	}
	return waitExitFallbackTimeout
}

func (s *windowsSession) teardown(immediate bool) {
	s.closeOnce.Do(func() {
		s.closed.Store(true)

		s.mu.Lock()
		job := s.job
		s.job = 0
		s.mu.Unlock()

		if isValidHandle(job) {
			if err := s.ops.terminateJobObject(job, 1); err != nil {
				logStageErr(s.ops, "terminate_job", err)
			}
			if err := s.ops.closeHandle(job); err != nil {
				logStageErr(s.ops, "close_job", err)
			}
		}

		s.inPipe.Close()
		if !immediate && !s.isExplicitClose() {
			s.waitTailDrain()
		}
		s.outPipe.Close()

		s.hpcMu.Lock()
		hpc := s.hpc
		s.hpc = 0
		s.hpcMu.Unlock()
		if isValidHandle(hpc) {
			s.ops.closePseudoConsole(hpc)
		}

		if s.waitDone != nil {
			select {
			case <-s.waitDone:
			default:
				timer := time.NewTimer(s.waitExitTimeout())
				defer timer.Stop()
				select {
				case <-s.waitDone:
				case <-timer.C:
					if s.ops.logDiag != nil {
						s.ops.logDiag("wait_exit_timeout", "timeout")
					}
				}
			}
		}
	})
}

func (s *windowsSession) Read(p []byte) (int, error) {
	if len(p) == 0 {
		if s.closed.Load() {
			return 0, io.EOF
		}
		return 0, nil
	}
	n, err := s.outPipe.Read(p)
	if n > 0 {
		return n, nil
	}
	s.markOutEOF()
	if err != nil {
		return 0, io.EOF
	}
	return 0, io.EOF
}

func (s *windowsSession) Write(p []byte) (int, error) {
	if s.closed.Load() {
		return 0, io.ErrClosedPipe
	}
	if len(p) == 0 {
		return 0, nil
	}
	return s.inPipe.Write(p)
}

func (s *windowsSession) Resize(cols, rows int) error {
	if s.closed.Load() {
		return io.ErrClosedPipe
	}
	s.hpcMu.RLock()
	defer s.hpcMu.RUnlock()
	if s.closed.Load() || !isValidHandle(s.hpc) {
		return io.ErrClosedPipe
	}
	return s.ops.resizePseudoConsole(s.hpc, clampCoord(cols, rows))
}

func (s *windowsSession) WaitExitCode() int {
	if s.waitDone != nil {
		select {
		case <-s.waitDone:
		default:
			timer := time.NewTimer(s.waitExitTimeout())
			defer timer.Stop()
			select {
			case <-s.waitDone:
			case <-timer.C:
				if s.ops.logDiag != nil {
					s.ops.logDiag("wait_exit_timeout", "timeout")
				}
				return -1
			}
		}
	}
	s.mu.Lock()
	code := s.exitCode
	s.mu.Unlock()
	return code
}

func (s *windowsSession) Close() error {
	if s == nil {
		return nil
	}
	if s.explicitCloseCh != nil {
		s.explicitCloseOnce.Do(func() { close(s.explicitCloseCh) })
	}
	s.closed.Store(true)
	s.teardown(true)
	return nil
}
