//go:build windows

package service

import (
	"context"
	"fmt"
	"os/exec"
	"os/user"
	"strings"
	"time"

	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

// Install registers CC-AGENT-Host as a Windows Service running under .\<User> (D39)
// so %USERPROFILE% CLI credentials and user-scoped proxy settings work cleanly.
func Install(opts InstallOptions) error {
	m, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("connect Windows SCM (run as Administrator): %w", err)
	}
	defer m.Disconnect()

	if existing, err := m.OpenService(ServiceName); err == nil {
		existing.Close()
		return fmt.Errorf("service %s already exists; uninstall first", ServiceName)
	}

	serviceUser := strings.TrimSpace(opts.Username)
	if serviceUser == "" {
		if u, err := user.Current(); err == nil && u.Username != "" {
			// Format as .\<Account> when local domain matches
			parts := strings.Split(u.Username, `\`)
			serviceUser = `.\` + parts[len(parts)-1]
		}
	}

	cfg := mgr.Config{
		DisplayName:      ServiceDisplayName,
		Description:      ServiceDescription,
		StartType:        mgr.StartAutomatic,
		ServiceStartName: serviceUser,
		Password:         opts.Password,
	}

	args := []string{"run"}
	if opts.ConfigPath != "" {
		args = append(args, "--config", opts.ConfigPath)
	}

	s, err := m.CreateService(ServiceName, opts.BinaryPath, cfg, args...)
	if err != nil {
		return fmt.Errorf("create Windows service: %w", err)
	}
	defer s.Close()

	// Configure automatic crash recovery via sc.exe failure (FR-HOST-01)
	_ = exec.Command(
		"sc.exe", "failure", ServiceName,
		"reset=", "86400",
		"actions=", "restart/5000/restart/15000/restart/30000",
	).Run()

	return nil
}

func Start() error {
	m, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("connect Windows SCM (run as Administrator): %w", err)
	}
	defer m.Disconnect()

	s, err := m.OpenService(ServiceName)
	if err != nil {
		return fmt.Errorf("open service %s: %w", ServiceName, err)
	}
	defer s.Close()

	return s.Start()
}

func Stop() error {
	m, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("connect Windows SCM (run as Administrator): %w", err)
	}
	defer m.Disconnect()

	s, err := m.OpenService(ServiceName)
	if err != nil {
		return fmt.Errorf("open service %s: %w", ServiceName, err)
	}
	defer s.Close()

	if _, err := s.Control(svc.Stop); err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "not been started") {
			return nil
		}
		return err
	}
	return nil
}

func RequestStopFromDaemon(activeConfigPath string) {
	_ = activeConfigPath
}

func Uninstall() error {
	m, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("connect Windows SCM: %w", err)
	}
	defer m.Disconnect()

	s, err := m.OpenService(ServiceName)
	if err != nil {
		return fmt.Errorf("open service %s: %w", ServiceName, err)
	}
	defer s.Close()

	_, _ = s.Control(svc.Stop)
	return s.Delete()
}

func Status() (StatusInfo, error) {
	m, err := mgr.Connect()
	if err != nil {
		return StatusInfo{Details: err.Error()}, err
	}
	defer m.Disconnect()

	s, err := m.OpenService(ServiceName)
	if err != nil {
		return StatusInfo{Installed: false, Details: "not installed"}, nil
	}
	defer s.Close()

	st, err := s.Query()
	if err != nil {
		return StatusInfo{Installed: true, Details: err.Error()}, err
	}
	return StatusInfo{
		Installed: true,
		Running:   st.State == svc.Running,
		Details:   fmt.Sprintf("state=%d", st.State),
	}, nil
}

type winServiceHandler struct {
	runFn func(ctx context.Context) error
}

func (h *winServiceHandler) Execute(args []string, r <-chan svc.ChangeRequest, s chan<- svc.Status) (bool, uint32) {
	const cmdsAccepted = svc.AcceptStop | svc.AcceptShutdown
	s <- svc.Status{State: svc.StartPending}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	errCh := make(chan error, 1)
	go func() {
		errCh <- h.runFn(ctx)
	}()

	s <- svc.Status{State: svc.Running, Accepts: cmdsAccepted}

	for {
		select {
		case err := <-errCh:
			s <- svc.Status{State: svc.StopPending}
			if err != nil {
				return false, 1
			}
			return false, 0
		case req := <-r:
			switch req.Cmd {
			case svc.Interrogate:
				s <- req.CurrentStatus
				time.Sleep(100 * time.Millisecond)
				s <- req.CurrentStatus
			case svc.Stop, svc.Shutdown:
				s <- svc.Status{State: svc.StopPending}
				cancel()
				<-errCh
				return false, 0
			}
		}
	}
}

// RunMaybeAsService runs runFn under Windows SCM when launched as a Windows Service,
// or interactively in the console otherwise.
func RunMaybeAsService(ctx context.Context, runFn func(context.Context) error) error {
	isSvc, err := svc.IsWindowsService()
	if err == nil && isSvc {
		return svc.Run(ServiceName, &winServiceHandler{runFn: runFn})
	}
	return runFn(ctx)
}
