//go:build !windows

package main

import (
	"os/exec"
	"syscall"
)

func inspectSessionContext() SessionContext {
	return SessionContext{
		Notes: "Non-Windows host (macOS/Linux): launchd user agent runs directly in logged-in user context.",
	}
}

func inspectSystemProxy() string {
	out, err := exec.Command("scutil", "--proxy").CombinedOutput()
	if err != nil {
		return "scutil unavailable"
	}
	return string(out)
}

func configureProcessGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

func sendGroupInterrupt(pid int) error {
	return syscall.Kill(-pid, syscall.SIGINT)
}
