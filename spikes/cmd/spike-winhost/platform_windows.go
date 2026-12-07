//go:build windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"unsafe"
)

const (
	createNewProcessGroup = 0x00000200
	ctrlBreakEvent        = 1
)

var (
	kernel32DLL                    = syscall.NewLazyDLL("kernel32.dll")
	procProcessIDToSessionID       = kernel32DLL.NewProc("ProcessIdToSessionId")
	procWTSGetActiveConsoleSession = kernel32DLL.NewProc("WTSGetActiveConsoleSessionId")
	procGenerateConsoleCtrlEvent   = kernel32DLL.NewProc("GenerateConsoleCtrlEvent")
)

func inspectSessionContext() SessionContext {
	var procSess uint32
	_, _, _ = procProcessIDToSessionID.Call(uintptr(os.Getpid()), uintptr(unsafe.Pointer(&procSess)))
	activeSess, _, _ := procWTSGetActiveConsoleSession.Call()
	sc := SessionContext{
		ProcessSessionID:       procSess,
		ActiveConsoleSessionID: uint32(activeSess),
		IsServiceSession0:      procSess == 0,
	}
	if procSess == 0 {
		sc.Notes = "Running in Session 0 (Windows Service). Verify Log On As User account so %USERPROFILE% CLI credentials match interactive login."
	} else {
		sc.Notes = "Running in interactive user session. For background service, configure SCM service Log On As .\\<User>."
	}
	return sc
}

func inspectSystemProxy() string {
	// Read user-level Windows Internet Settings proxy via reg.exe (no external x/sys/windows/registry dep required).
	out, err := exec.Command("reg", "query", `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`, "/v", "ProxyEnable").CombinedOutput()
	if err != nil {
		return "reg query ProxyEnable unavailable"
	}
	enableLine := strings.TrimSpace(string(out))
	srvOut, _ := exec.Command("reg", "query", `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`, "/v", "ProxyServer").CombinedOutput()
	return fmt.Sprintf("ProxyEnable=[%s] ProxyServer=[%s]", strings.ReplaceAll(enableLine, "\r\n", " "), strings.ReplaceAll(strings.TrimSpace(string(srvOut)), "\r\n", " "))
}

func configureProcessGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: createNewProcessGroup,
	}
}

func sendGroupInterrupt(pid int) error {
	r1, _, err := procGenerateConsoleCtrlEvent.Call(uintptr(ctrlBreakEvent), uintptr(pid))
	if r1 == 0 {
		return fmt.Errorf("GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, %d): %w", pid, err)
	}
	return nil
}
