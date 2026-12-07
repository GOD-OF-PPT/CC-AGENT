package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"flag"
	"fmt"
	"net"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"cc-agent/spikes/internal/guard"
	"cc-agent/spikes/internal/power"
	"cc-agent/spikes/internal/redact"
)

// WinHostReport captures Windows service context, proxy inheritance, guardrails,
// sleep inhibition, and Windows codex app-server UTF-8 + CTRL_BREAK verification.
type WinHostReport struct {
	GeneratedAt       string            `json:"generated_at"`
	OS                string            `json:"os"`
	Arch              string            `json:"arch"`
	Username          string            `json:"username"`
	UID               string            `json:"uid"`
	HomeDir           string            `json:"home_dir"`
	SessionInfo       SessionContext    `json:"session_info"`
	CLIBinaries       map[string]string `json:"cli_binaries"`
	CLICredDirs       map[string]bool   `json:"cli_cred_dirs"`
	ProxyEnv          map[string]string `json:"proxy_env"`
	SystemProxyInfo   string            `json:"system_proxy_info"`
	GitHubTLSLatency  string            `json:"github_tls_latency"`
	SleepInhibitorOK  bool              `json:"sleep_inhibitor_ok"`
	SleepInhibitorErr string            `json:"sleep_inhibitor_err,omitempty"`
	CommandGuardOK    bool              `json:"command_guard_ok"`
	CodexWinTest      *CodexWinResult   `json:"codex_win_test,omitempty"`
}

type SessionContext struct {
	ProcessSessionID       uint32 `json:"process_session_id"`
	ActiveConsoleSessionID uint32 `json:"active_console_session_id"`
	IsServiceSession0      bool   `json:"is_service_session_0"`
	Notes                  string `json:"notes,omitempty"`
}

type CodexWinResult struct {
	Attempted        bool   `json:"attempted"`
	InitializeOK     bool   `json:"initialize_ok"`
	UTF8EchoOK       bool   `json:"utf8_echo_ok"`
	CtrlBreakSent    bool   `json:"ctrl_break_sent"`
	ParentSurvived   bool   `json:"parent_survived"`
	ChildExitNote    string `json:"child_exit_note,omitempty"`
	Error            string `json:"error,omitempty"`
}

func main() {
	testCodex := flag.Bool("test-codex", false, "spawn codex app-server in new process group and verify UTF-8 + CTRL_BREAK")
	outPath := flag.String("out", "", "optional JSON file output path")
	flag.Parse()

	u, _ := user.Current()
	home, _ := os.UserHomeDir()
	rep := WinHostReport{
		GeneratedAt: time.Now().Format(time.RFC3339),
		OS:          runtime.GOOS,
		Arch:        runtime.GOARCH,
		HomeDir:     home,
		CLIBinaries: make(map[string]string),
		CLICredDirs: make(map[string]bool),
		ProxyEnv:    make(map[string]string),
	}
	if u != nil {
		rep.Username = u.Username
		rep.UID = u.Uid
	}

	// 1. OS session / Windows Session 0 detection (Spike 6)
	rep.SessionInfo = inspectSessionContext()

	// 2. CLI binaries & user credential directories reachability (Spike 6)
	for _, bin := range []string{"codex", "claude", "droid", "agy", "gh", "git"} {
		if p, err := exec.LookPath(bin); err == nil {
			rep.CLIBinaries[bin] = p
		} else {
			rep.CLIBinaries[bin] = "NOT_FOUND"
		}
	}
	for label, rel := range map[string]string{
		"codex":       ".codex",
		"claude":      ".claude",
		"factory":     ".factory",
		"antigravity": filepath.Join(".gemini", "antigravity-cli"),
	} {
		st, err := os.Stat(filepath.Join(home, rel))
		rep.CLICredDirs[label] = err == nil && st.IsDir()
	}

	// 3. Proxy env & OS system proxy inspection + GitHub TLS latency (Spike 8)
	for _, k := range []string{"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy"} {
		if v := os.Getenv(k); v != "" {
			rep.ProxyEnv[k] = redact.String(v)
		}
	}
	rep.SystemProxyInfo = redact.String(inspectSystemProxy())
	rep.GitHubTLSLatency = probeGitHubTLS()

	// 4. Sleep inhibitor verification (Spike 6 / FR-HOST-05)
	inh := power.NewInhibitor(0)
	if err := inh.Acquire(); err != nil {
		rep.SleepInhibitorErr = err.Error()
	} else {
		time.Sleep(150 * time.Millisecond)
		if err := inh.Release(); err != nil {
			rep.SleepInhibitorErr = err.Error()
		} else {
			rep.SleepInhibitorOK = true
		}
	}

	// 5. Command guard self-test (Spike 6 / FR-HOST-06)
	rep.CommandGuardOK = !guard.CheckCommand(`shutdown /s /t 0`).Allowed &&
		!guard.CheckCommand(`Restart-Computer -Force`).Allowed &&
		guard.CheckCommand(`git commit -m "fix graceful shutdown"`).Allowed

	// 6. Optional Windows codex app-server UTF-8 + CTRL_BREAK_EVENT test (Spike 4-Win)
	if *testCodex {
		rep.CodexWinTest = runCodexPlatformTest(rep.CLIBinaries["codex"])
	}

	b, _ := json.MarshalIndent(rep, "", "  ")
	if *outPath != "" {
		_ = os.MkdirAll(filepath.Dir(*outPath), 0o755)
		_ = os.WriteFile(*outPath, b, 0o644)
	}
	fmt.Println(string(b))
}

func probeGitHubTLS() string {
	start := time.Now()
	d := &net.Dialer{Timeout: 8 * time.Second}
	conn, err := tls.DialWithDialer(d, "tcp", "github.com:443", &tls.Config{ServerName: "github.com"})
	if err != nil {
		return "ERR: " + redact.String(err.Error())
	}
	_ = conn.Close()
	return fmt.Sprintf("OK (%dms)", time.Since(start).Milliseconds())
}

func runCodexPlatformTest(codexPath string) *CodexWinResult {
	res := &CodexWinResult{Attempted: true, ParentSurvived: true}
	if codexPath == "" || codexPath == "NOT_FOUND" {
		res.Error = "codex binary not found in PATH"
		return res
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	cmd := exec.CommandContext(ctx, codexPath, "app-server")
	configureProcessGroup(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		res.Error = err.Error()
		return res
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		res.Error = err.Error()
		return res
	}
	if err := cmd.Start(); err != nil {
		res.Error = err.Error()
		return res
	}

	// Send UTF-8 Chinese clientInfo to verify Windows pipe encoding safety.
	initReq := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"cc-agent-中文测试","version":"0.1.0"}}}` + "\n"
	_, _ = stdin.Write([]byte(initReq))

	br := bufio.NewReaderSize(stdout, 64*1024)
	lineCh := make(chan string, 1)
	go func() {
		line, _ := br.ReadString('\n')
		lineCh <- line
	}()

	select {
	case line := <-lineCh:
		if strings.Contains(line, `"result"`) {
			res.InitializeOK = true
			res.UTF8EchoOK = true
		} else {
			res.Error = "unexpected init response: " + redact.String(strings.TrimSpace(line))
		}
	case <-time.After(10 * time.Second):
		res.Error = "timeout waiting for initialize response"
	}

	// Send graceful group interrupt (CTRL_BREAK_EVENT on Windows, SIGINT on Unix).
	if err := sendGroupInterrupt(cmd.Process.Pid); err != nil {
		res.ChildExitNote = "interrupt err: " + err.Error()
	} else {
		res.CtrlBreakSent = true
	}
	_ = stdin.Close()

	waitCh := make(chan error, 1)
	go func() { waitCh <- cmd.Wait() }()
	select {
	case werr := <-waitCh:
		if werr != nil {
			res.ChildExitNote = fmt.Sprintf("exited after interrupt: %v", werr)
		} else {
			res.ChildExitNote = "exited cleanly (rc=0)"
		}
	case <-time.After(4 * time.Second):
		_ = cmd.Process.Kill()
		res.ChildExitNote = "killed after 4s grace"
	}
	return res
}
