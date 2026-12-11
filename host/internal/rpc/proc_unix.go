//go:build !windows

package rpc

import (
	"os/exec"
	"sync"
	"syscall"
)

type processTreeHandle struct {
	mu   sync.Mutex
	pgid int
}

func configureProcessTreeCmd(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setpgid: true,
	}
}

func attachProcessTree(cmd *exec.Cmd) *processTreeHandle {
	h := &processTreeHandle{}
	if cmd != nil && cmd.Process != nil && cmd.Process.Pid > 0 {
		h.pgid = cmd.Process.Pid
	}
	return h
}

func (h *processTreeHandle) GracefulTerminate(cmd *exec.Cmd) {
	if h == nil {
		return
	}
	h.mu.Lock()
	pgid := h.pgid
	h.mu.Unlock()
	if pgid > 0 {
		_ = syscall.Kill(-pgid, syscall.SIGTERM)
		return
	}
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Signal(syscall.SIGTERM)
	}
}

func (h *processTreeHandle) ForceTerminate(cmd *exec.Cmd) {
	if h == nil {
		return
	}
	h.mu.Lock()
	pgid := h.pgid
	h.mu.Unlock()
	if pgid > 0 {
		_ = syscall.Kill(-pgid, syscall.SIGKILL)
	}
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
}

func (h *processTreeHandle) Release() {}
