//go:build windows

package rpc

import (
	"os/exec"
	"strconv"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
)

type processTreeHandle struct {
	mu  sync.Mutex
	pid int
	job windows.Handle
}

func configureProcessTreeCmd(_ *exec.Cmd) {}

// attachProcessTree binds the spawned subprocess to a Windows Job Object configured
// with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE so nested wrappers (codex.cmd -> node.exe -> codex.exe)
// are always torn down together on Close() or if cc-host exits unexpectedly.
func attachProcessTree(cmd *exec.Cmd) *processTreeHandle {
	h := &processTreeHandle{}
	if cmd == nil || cmd.Process == nil || cmd.Process.Pid <= 0 {
		return h
	}
	h.pid = cmd.Process.Pid

	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return h
	}
	var info windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(
		job,
		windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)),
		uint32(unsafe.Sizeof(info)),
	); err != nil {
		_ = windows.CloseHandle(job)
		return h
	}

	procHandle, err := windows.OpenProcess(
		windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE,
		false,
		uint32(h.pid),
	)
	if err != nil {
		_ = windows.CloseHandle(job)
		return h
	}
	defer func() { _ = windows.CloseHandle(procHandle) }()

	if err := windows.AssignProcessToJobObject(job, procHandle); err != nil {
		_ = windows.CloseHandle(job)
		return h
	}
	h.job = job
	return h
}

func (h *processTreeHandle) GracefulTerminate(cmd *exec.Cmd) {
	h.ForceTerminate(cmd)
}

func (h *processTreeHandle) ForceTerminate(cmd *exec.Cmd) {
	if h == nil {
		return
	}
	h.mu.Lock()
	job := h.job
	h.job = 0
	pid := h.pid
	h.mu.Unlock()

	terminatedViaJob := false
	if job != 0 {
		if err := windows.TerminateJobObject(job, 1); err == nil {
			terminatedViaJob = true
		}
		_ = windows.CloseHandle(job)
	}
	if !terminatedViaJob && pid > 0 {
		// Fallback when nested inside a restricted Windows Job without breakaway
		_ = exec.Command("taskkill", "/F", "/T", "/PID", strconv.Itoa(pid)).Run()
	}
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
}

func (h *processTreeHandle) Release() {
	if h == nil {
		return
	}
	h.mu.Lock()
	job := h.job
	h.job = 0
	h.mu.Unlock()
	if job != 0 {
		_ = windows.CloseHandle(job)
	}
}
