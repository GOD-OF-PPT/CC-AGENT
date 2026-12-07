//go:build !windows

package pty

import (
	"os"
	"os/exec"
	"strings"
	"sync"

	creackpty "github.com/creack/pty"
)

type unixSession struct {
	cmd      *exec.Cmd
	ptmx     *os.File
	once     sync.Once
	waitOnce sync.Once
	exitCode int
}

func pickUnixShell(requested string) string {
	if strings.TrimSpace(requested) != "" {
		return strings.TrimSpace(requested)
	}
	if env := strings.TrimSpace(os.Getenv("SHELL")); env != "" {
		if _, err := os.Stat(env); err == nil {
			return env
		}
	}
	for _, candidate := range []string{"/bin/zsh", "/bin/bash", "/bin/sh"} {
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
	}
	return "/bin/sh"
}

func startPlatformPTY(opts OpenOptions) (platformSession, error) {
	shell := pickUnixShell(opts.Shell)
	cmd := exec.Command(shell)

	if opts.Cwd != "" {
		if st, err := os.Stat(opts.Cwd); err == nil && st.IsDir() {
			cmd.Dir = opts.Cwd
		}
	}
	if cmd.Dir == "" {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			cmd.Dir = home
		}
	}

	env := make([]string, 0, len(os.Environ())+2)
	for _, kv := range os.Environ() {
		// Unset Claude nested-session guard variables so interactive claude CLI works inside remote PTY
		if strings.HasPrefix(kv, "CLAUDECODE=") || strings.HasPrefix(kv, "CLAUDE_CODE_ENTRYPOINT=") {
			continue
		}
		env = append(env, kv)
	}
	env = append(env, "TERM=xterm-256color", "COLORTERM=truecolor")
	cmd.Env = env

	ptmx, err := creackpty.StartWithSize(cmd, &creackpty.Winsize{
		Cols: uint16(opts.Cols),
		Rows: uint16(opts.Rows),
	})
	if err != nil {
		return nil, err
	}

	return &unixSession{
		cmd:  cmd,
		ptmx: ptmx,
	}, nil
}

func (s *unixSession) Read(p []byte) (int, error) {
	return s.ptmx.Read(p)
}

func (s *unixSession) Write(p []byte) (int, error) {
	return s.ptmx.Write(p)
}

func (s *unixSession) Resize(cols, rows int) error {
	return creackpty.Setsize(s.ptmx, &creackpty.Winsize{
		Cols: uint16(cols),
		Rows: uint16(rows),
	})
}

func (s *unixSession) WaitExitCode() int {
	s.waitOnce.Do(func() {
		if err := s.cmd.Wait(); err != nil {
			if exitErr, ok := err.(*exec.ExitError); ok {
				s.exitCode = exitErr.ExitCode()
			} else {
				s.exitCode = 1
			}
		} else {
			s.exitCode = 0
		}
	})
	return s.exitCode
}

func (s *unixSession) Close() error {
	var retErr error
	s.once.Do(func() {
		if s.cmd.Process != nil {
			_ = s.cmd.Process.Kill()
		}
		retErr = s.ptmx.Close()
		_ = s.WaitExitCode()
	})
	return retErr
}
