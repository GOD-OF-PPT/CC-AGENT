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
		{"posix continuation LF after wrapper", "sudo \\\nreboot"},
		{"posix continuation CRLF after wrapper", "sudo \\\r\nreboot"},
		{"posix continuation CR after wrapper", "sudo \\\rreboot"},
		{"posix continuation mid-word shutdown LF", "shut\\\ndown -h now"},
		{"posix continuation mid-word shutdown CRLF", "shut\\\r\ndown -h now"},
		{"posix continuation mid-word shutdown CR", "shut\\\rdown -h now"},
		{"posix continuation inside double quotes", "\"shut\\\ndown\" -h now"},
		{"even backslashes before newline do not fold separator", "echo safe\\\\\nreboot"},
		{"odd triple backslashes before newline plus alias escape", "sudo \\\\\\\nreboot"},
		{"nested bash -c single-quoted continuation", "bash -c 'shut\\\ndown -h now'"},
		{"subshell with mid-word line continuation", "echo $(re\\\nboot)"},
		{"intra-word backslash reboot", `re\boot`},
		{"leading alias-bypass backslash reboot", `\reboot`},
		{"multi intra-word backslashes reboot", `\r\e\b\o\o\t`},
		{"intra-word backslash shutdown", `shut\down -h now`},
		{"posix absolute path with intra-word backslash", `/sbin/re\boot`},
		{"posix dot-slash path with intra-word backslash", `./shut\down -h now`},
		{"wrapper and flag intra-word backslashes", `su\do -\u root re\boot`},
		{"env split-string intra-word backslashes", `en\v -\S "shut\down -h now"`},
		{"bash flag and payload intra-word backslashes", `ba\sh -\c "re\boot"`},
		{"systemctl subcommand intra-word backslash", `systemctl re\boot`},
		{"wsl flag intra-word backslash", `wsl --shut\down`},
		{"init runlevel backslash escape", `init \0`},
		{"pmset subcommand intra-word backslash", `pm\set sleep\now`},
		{"rundll32 intra-word backslash", `rundll\32 powr\prof.dll,SetSuspendState 0,1,0`},
		{"wsl bash intra-word backslash on exe", `shut\down.exe /s /t 0`},
		{"backtick double-backslash unescape into reboot", "echo `re\\\\boot`"},
		{"double-quoted windows full path shutdown", `"C:\Windows\System32\shutdown.exe" /r /t 0`},
		{"single-quoted windows full path shutdown", `'C:\Windows\System32\shutdown.exe' /s /t 0`},
		{"windows UNC path shutdown", `\\fileserver\admin\shutdown.exe /s /t 0`},
		{"double-quoted windows UNC path shutdown", `"\\fileserver\admin\shutdown.exe" /s /t 0`},
		{"windows dot-backslash relative shutdown", `.\shutdown.exe /s /t 0`},
		{"windows parent-backslash relative reboot", `..\bin\reboot.cmd`},
		{"windows system32 dir without drive or ext", `\Windows\System32\shutdown /s /t 0`},
		{"cmd /c quoted path with spaces to pwsh stop-computer", `cmd.exe /c "C:\Program Files\PowerShell\7\pwsh.exe" -Command "Stop-Computer -Force"`},
		{"posix subshell parens around reboot", `(reboot)`},
		{"nested posix subshell parens around sudo shutdown", `((sudo -u root (shutdown -h now)))`},
		{"chained posix subshell parens poweroff", `echo preflight && (echo inner; poweroff)`},
		{"surplus closing parens before reboot", `))))))))reboot`},
		{"forward-slash drive path with intra-word backslash exe", `C:/Windows/System32/shut\down.exe /s /t 0`},
		{"forward-slash drive path with intra-word backslash no ext", `C:/Windows/System32/re\boot`},
		{"wsl relative mnt path with intra-word backslash exe", `mnt/c/Windows/System32/shut\down.exe /s /t 0`},
		{"wsl absolute mnt path with intra-word backslash exe", `/mnt/c/Windows/System32/shut\down.exe /s /t 0`},
		{"relative slash path with intra-word backslash cmd ext", `tools/bin/re\boot.cmd`},
		{"forward-slash program files with escaped space and intra-word pwsh", `C:/Program\ Files/PowerShell/7/pw\sh.exe -Command "Stop-Computer -Force"`},
		{"quoted windows dir prefix concatenated with intra-word backslash exe", `'C:\Windows\System32\'shut\down.exe /s /t 0`},
		{"mixed forward and backslash windows path shutdown", `C:/Windows\System32\shutdown.exe /s /t 0`},
		{"rundll32 forward-slash path with intra-word backslashes", `rundll32 C:/Windows/System32/powr\prof.dll,Set\SuspendState 0,1,0`},
		{"bash -c unquoted posix escaped semicolon with exe suffix", `bash -c echo\ ok\;reboot\ x.exe`},
		{"bash -c unquoted posix escaped semicolon with windows dir prefix", `bash -c C:\\Windows\\System32\\cmd.exe\ /c\ echo\;reboot`},
		{"env --split-string unquoted posix escaped semicolon with cmd suffix", `env --split-string=echo\ ok\;poweroff\ x.cmd`},
		{"env -S attached unquoted posix escaped semicolon with bat suffix", `env -Secho\ ok\;shutdown\ -h\ now\ x.bat`},
		{"pwsh -c unquoted posix escaped semicolon before hash ps1 comment", `pwsh -c Stop-Computer\;#x.ps1`},
		{"powershell -c unquoted posix escaped space with windows user path", `powershell -c Stop-\Computer\ C:\\Users\\admin`},
		{"osascript -e unquoted posix escaped action with exe suffix", `osascript -e tell\ app\ \"System\ Events\"\ to\ shut\ \down\ x.exe`},
		{"osascript -e unquoted posix escaped restart with windows dir", `osascript -e tell\ app\ \"System\ Events\"\ to\ re\start\ users\\foo`},
		{"osascript -e tab and multi-space verb split", "osascript -e 'tell app \"System   Events\" to shut\tdown'"},
		{"double-quoted backtick escaped inner quotes systemctl reboot", "echo \"`bash -c \\\"echo ok; systemctl reboot\\\"`\""},
		{"env --split-string windows full path shutdown", `env --split-string=C:\Windows\System32\shutdown.exe`},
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
		{"empty command", ``},
		{"whitespace only command", "   \t\r\n  "},
		{"single-quoted literal backslash newline shutdown", "echo 'shut\\\ndown'"},
		{"multiline double-quoted git commit mentioning shutdown", "git commit -m \"fix graceful \\\nshutdown and reboot\""},
		{"posix continuation making shutdown an echo arg", "echo \\\nshutdown"},
		{"double-quoted windows git binary with shutdown msg", `"C:\Program Files\Git\cmd\git.exe" commit -m "graceful shutdown"`},
		{"windows relative go test shutdown package", `go test -v .\internal\shutdown\...`},
		{"windows relative dev batch script", `.\scripts\verify-reboot-guard.bat`},
		{"unquoted command substitution followed by literal shutdown arg", `echo $(pwd) shutdown`},
		{"unquoted backtick subshell with parens followed by shutdown arg", "echo `(pwd)` shutdown"},
		{"double-quoted unclosed dollar-paren literal in git commit", `git commit -m "fix $( shutdown parser bug"`},
		{"forward-slash git path with escaped space mentioning shutdown", `C:/Program\ Files/Git/cmd/git.exe commit -m "graceful shutdown"`},
		{"bash -c unquoted posix escaped inner quoted semicolon mentioning shutdown with exe arg", `bash -c echo\ \"a\\\"b\;\ shutdown\"\ x.exe`},
		{"pwsh -c unquoted posix escaped single-quoted semicolon mentioning shutdown with ps1", `pwsh -c Write-Host\ \'graceful\;shutdown\'\ x.ps1`},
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

func TestCheckArgv_Boundaries(t *testing.T) {
	if d := CheckArgv(nil); !d.Allowed {
		t.Fatalf("expected nil argv to be allowed, got %+v", d)
	}
	if d := CheckArgv([]string{}); !d.Allowed {
		t.Fatalf("expected empty argv to be allowed, got %+v", d)
	}
	if d := CheckArgv([]string{`C:\Windows\System32\shutdown.exe`, "/s", "/t", "0"}); d.Allowed {
		t.Fatalf("expected Windows shutdown argv to be blocked")
	}
	if d := CheckArgv([]string{"env", "-u", "PATH", "sudo", "--user", "root", "--", "/sbin/poweroff"}); d.Allowed || d.Rule != "blocked-power-command" {
		t.Fatalf("expected wrapped poweroff argv to be blocked with blocked-power-command, got %+v", d)
	}
	if d := CheckArgv([]string{"telinit", "6"}); d.Allowed || d.Rule != "blocked-runlevel" {
		t.Fatalf("expected telinit 6 argv to be blocked with blocked-runlevel, got %+v", d)
	}
	if d := CheckArgv([]string{"init", "3"}); !d.Allowed {
		t.Fatalf("expected non-shutdown runlevel init 3 argv to be allowed, got %+v", d)
	}
	if d := CheckArgv([]string{"git", "commit", "-m", "shutdown cleanup"}); !d.Allowed {
		t.Fatalf("expected git commit argv to be allowed, got %+v", d)
	}
}

func TestCheckCommand_MaxNestingAndRuleBoundaries(t *testing.T) {
	// Exceeding max wrapper/subshell nesting depth (>4) must deterministically block with max-nesting.
	deepCmd := "echo $(echo $(echo $(echo $(echo $(echo $(echo ok))))))"
	if d := CheckCommand(deepCmd); d.Allowed || d.Rule != "max-nesting" {
		t.Fatalf("expected deep command to be blocked by max-nesting, got %+v", d)
	}

	// Within nesting budget (<=4) safe command passes, while nested power command blocks.
	if d := CheckCommand("echo $(echo $(echo $(echo $(echo ok))))"); !d.Allowed {
		t.Fatalf("expected depth-4 safe subshell to be allowed, got %+v", d)
	}
	if d := CheckCommand("echo $(echo $(echo $(echo $(reboot))))"); d.Allowed || d.Rule != "blocked-power-command" {
		t.Fatalf("expected depth-4 subshell reboot to be blocked, got %+v", d)
	}

	// Odd-byte plain UTF-8 base64 fallback in PowerShell -EncodedCommand must still inspect payload.
	oddUTF8B64 := base64.StdEncoding.EncodeToString([]byte("reboot "))
	if d := CheckCommand("powershell -EncodedCommand " + oddUTF8B64); d.Allowed || d.Rule != "powershell-encoded-blocked-power-command" {
		t.Fatalf("expected odd-length UTF-8 base64 PowerShell payload to be blocked, got %+v", d)
	}
	// Malformed base64 in -EncodedCommand must not panic.
	if d := CheckCommand("powershell -EncodedCommand %%%invalid-b64%%%"); !d.Allowed {
		t.Fatalf("expected malformed base64 without power command not to false-block, got %+v", d)
	}

	// Specific rule classifications vs allowed service management siblings.
	blockedRules := []struct {
		cmd  string
		rule string
	}{
		{"systemctl hibernate", "blocked-systemctl-power"},
		{"systemctl kexec", "blocked-systemctl-power"},
		{"telinit 6", "blocked-runlevel"},
		{"rundll32.exe user32.dll,ExitWindowsEx", "blocked-rundll32-power"},
		{`osascript -e 'tell app "Finder" to sleep'`, "blocked-osascript-power"},
	}
	for _, tc := range blockedRules {
		if d := CheckCommand(tc.cmd); d.Allowed || d.Rule != tc.rule {
			t.Fatalf("expected %q to block with rule %q, got %+v", tc.cmd, tc.rule, d)
		}
	}

	for _, safeCmd := range []string{
		"systemctl restart nginx",
		"init 3",
		`osascript -e 'display notification "shut down notice"'`,
	} {
		if d := CheckCommand(safeCmd); !d.Allowed {
			t.Fatalf("expected safe command %q to be allowed, got %+v", safeCmd, d)
		}
	}
}

func TestLooksLikeWindowsPath_Boundaries(t *testing.T) {
	if !looksLikeWindowsPath(`C:\Windows\System32\shutdown.exe`) {
		t.Fatalf("expected standard Windows backslash path to be recognized")
	}
	if !looksLikeWindowsPath(`C:/Windows\System32\shutdown.exe`) {
		t.Fatalf("expected mixed-slash Windows path with backslash before binary to be recognized")
	}
	for _, nonWin := range []string{
		`C:/Windows/System32/shut\down.exe`,
		`mnt/c/Windows/System32/shut\down.exe`,
		`C:/Windows/System32/re\boot`,
		`foo/bar/my\tool.exe`,
		`shut\down.exe`,
		`re\boot.cmd`,
		`C:\Windows\System32\shut\down.exe`,
		`echo ok\;reboot x.exe`,
		`--split-string=echo ok\;poweroff x.cmd`,
		`Stop-Computer\;#x.ps1`,
		`tell app "System Events" to re\start users\foo`,
	} {
		if looksLikeWindowsPath(nonWin) {
			t.Fatalf("expected %q NOT to be treated as Windows path separator token", nonWin)
		}
	}
}
