package guard

import (
	"encoding/base64"
	"testing"
	"unicode/utf16"
)

func encodePS(script string) string {
	u16 := utf16.Encode([]rune(script))
	b := make([]byte, len(u16)*2)
	for i, v := range u16 {
		b[2*i] = byte(v)
		b[2*i+1] = byte(v >> 8)
	}
	return base64.StdEncoding.EncodeToString(b)
}

func TestCheckCommand_Blocked(t *testing.T) {
	cases := []struct {
		name string
		cmd  string
	}{
		{"windows shutdown", `shutdown /s /t 0`},
		{"windows full path shutdown", `C:\Windows\System32\shutdown.exe /r /t 0`},
		{"powershell restart", `Restart-Computer -Force`},
		{"powershell stop", `pwsh -Command "Stop-Computer -Force"`},
		{"powershell encoded restart", `powershell.exe -EncodedCommand ` + encodePS("Restart-Computer -Force")},
		{"powershell enc alias", `pwsh -enc ` + encodePS("shutdown /s /t 0")},
		{"cmd wrapper", `cmd.exe /c "echo bye && shutdown /r /t 0"`},
		{"unix sudo reboot", `sudo /sbin/reboot`},
		{"sudo with user flag", `sudo -u root reboot`},
		{"sudo with group flag", `sudo -g wheel shutdown -h now`},
		{"doas with user flag", `doas -u root poweroff`},
		{"env unset wrapper", `env -u PATH poweroff`},
		{"env split-string wrapper", `env -S "shutdown -h now"`},
		{"setsid wrapper", `setsid reboot`},
		{"bash combined short flags -ec", `bash -ec "reboot"`},
		{"sh combined short flags -xc", `sh -xc "shutdown -h now"`},
		{"bash flags before -c", `bash -euo pipefail -c "poweroff"`},
		{"sh -c with -- separator", `sh -c -- "reboot"`},
		{"bash -lc with -- separator", `bash -lc -- "shutdown -h now"`},
		{"sh -c followed by -e flag", `sh -c -e "poweroff"`},
		{"sh -c followed by -o option", `sh -c -o errexit "reboot"`},
		{"quoted paren inside subshell", `echo "$(echo ')'; reboot)"`},
		{"quoted open paren inside subshell", `echo "$(echo '('; shutdown -h now)"`},
		{"escaped backtick in backticks", "echo `echo \\`hi\\`; reboot`"},
		{"chained poweroff", `pnpm build && poweroff`},
		{"subshell halt", `echo $(halt)`},
		{"backtick reboot", "echo `reboot`"},
		{"init 0", `sudo init 0`},
		{"systemctl reboot", `systemctl reboot`},
		{"wsl shutdown", `wsl --shutdown`},
		{"logoff", `logoff`},
		{"macos osascript", `osascript -e 'tell app "System Events" to shut down'`},
		{"macos pmset", `pmset sleepnow`},
		{"rundll32 suspend", `rundll32.exe powrprof.dll,SetSuspendState 0,1,0`},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			d := CheckCommand(tc.cmd)
			if d.Allowed {
				t.Fatalf("expected command %q to be BLOCKED, but was allowed", tc.cmd)
			}
		})
	}
}

func TestCheckCommand_AllowedDevCommands(t *testing.T) {
	cases := []struct {
		name string
		cmd  string
	}{
		{"git commit mentioning shutdown", `git commit -m "fix graceful shutdown and reboot recovery"`},
		{"go test shutdown pkg", `go test -v ./internal/shutdown/...`},
		{"echo shutdown literal", `echo "testing shutdown-handler without running it"`},
		{"grep reboot in repo", `grep -rn "Restart-Computer" spikes/`},
		{"pnpm test", `pnpm test && git status --short`},
		{"systemctl status", `systemctl status nginx`},
		{"wsl list", `wsl --list --verbose`},
		{"bash -ec safe echo", `bash -ec "echo ok"`},
		{"sh -c -- safe echo with reboot arg0", `sh -c -- 'echo "$0"' reboot`},
		{"quoted paren safe subshell", `echo "$(echo ')'; echo safe)"`},
		{"env unset safe test", `env -u NODE_OPTIONS pnpm test`},
		{"sudo safe query", `sudo -u postgres psql -c "SELECT 1"`},
		{"powershell safe encoded", `powershell -EncodedCommand ` + encodePS(`Write-Output "graceful shutdown test"`)},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			d := CheckCommand(tc.cmd)
			if !d.Allowed {
				t.Fatalf("expected dev command %q to be ALLOWED, but was blocked (rule=%s reason=%s)", tc.cmd, d.Rule, d.Reason)
			}
		})
	}
}
