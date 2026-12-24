package guard

import (
	"encoding/base64"
	"fmt"
	"path"
	"strings"
	"unicode/utf16"
)

// Decision represents the outcome of inspecting a command before execution.
type Decision struct {
	Allowed bool   `json:"allowed"`
	Rule    string `json:"rule,omitempty"`
	Reason  string `json:"reason,omitempty"`
}

// CheckCommand inspects a shell command string against non-overridable host
// availability rules (FR-HOST-06: block agent-initiated shutdown/reboot/logoff
// while never interfering with normal dev commands or OS-initiated updates).
func CheckCommand(cmd string) Decision {
	return checkCommandDepth(cmd, 0)
}

// CheckArgv inspects a direct exec argv slice (e.g. from tool call arguments).
func CheckArgv(argv []string) Decision {
	if len(argv) == 0 {
		return Decision{Allowed: true}
	}
	return checkTokens(argv, 0)
}

func checkCommandDepth(cmd string, depth int) Decision {
	if depth > 4 {
		return Decision{Allowed: false, Rule: "max-nesting", Reason: "command wrapper nesting depth exceeded"}
	}
	if strings.TrimSpace(cmd) == "" {
		return Decision{Allowed: true}
	}

	// Recursively inspect subshells like $(...) and `...` outside single quotes.
	for _, sub := range extractSubshells(cmd) {
		if d := checkCommandDepth(sub, depth+1); !d.Allowed {
			return d
		}
	}

	// Split into individual pipeline / chained segments outside quotes.
	for _, seg := range splitShellSegments(cmd) {
		tokens := tokenizeShell(seg)
		if len(tokens) == 0 {
			continue
		}
		if d := checkTokens(tokens, depth); !d.Allowed {
			return d
		}
	}
	return Decision{Allowed: true}
}

func checkTokens(tokens []string, depth int) Decision {
	// Skip leading environment assignments (FOO=bar) and transparent wrappers (sudo, env, nohup, time, command, exec, &).
	idx := 0
	for idx < len(tokens) {
		tok := tokens[idx]
		if tok == "&" || tok == "." {
			idx++
			continue
		}
		if isEnvAssign(tok) {
			idx++
			continue
		}
		base := normalizeBinary(tok)
		switch base {
		case "sudo":
			idx++
			for idx < len(tokens) && strings.HasPrefix(tokens[idx], "-") {
				flag := tokens[idx]
				idx++
				if flag == "--" {
					break
				}
				if sudoFlagTakesArg(flag) && idx < len(tokens) {
					idx++
				}
			}
			continue
		case "doas":
			idx++
			for idx < len(tokens) && strings.HasPrefix(tokens[idx], "-") {
				flag := tokens[idx]
				idx++
				if flag == "--" {
					break
				}
				if (flag == "-u" || flag == "-C") && idx < len(tokens) {
					idx++
				}
			}
			continue
		case "nohup", "setsid", "time", "command", "builtin", "exec", "start", "call":
			idx++
			for idx < len(tokens) && strings.HasPrefix(tokens[idx], "-") {
				flag := tokens[idx]
				idx++
				if flag == "--" {
					break
				}
			}
			continue
		case "env":
			idx++
			for idx < len(tokens) {
				t := tokens[idx]
				if t == "--" {
					idx++
					break
				}
				if strings.HasPrefix(t, "--split-string=") {
					if d := checkCommandDepth(strings.TrimPrefix(t, "--split-string="), depth+1); !d.Allowed {
						return d
					}
					idx++
					continue
				}
				if t == "-S" || t == "--split-string" {
					idx++
					if idx < len(tokens) {
						if d := checkCommandDepth(tokens[idx], depth+1); !d.Allowed {
							return d
						}
						idx++
					}
					continue
				}
				if (t == "-u" || t == "-C" || t == "--unset" || t == "--chdir") && idx+1 < len(tokens) {
					idx += 2
					continue
				}
				if strings.HasPrefix(t, "-") || isEnvAssign(t) {
					idx++
					continue
				}
				break
			}
			continue
		}
		break
	}
	if idx >= len(tokens) {
		return Decision{Allowed: true}
	}

	cmdName := normalizeBinary(tokens[idx])
	args := tokens[idx+1:]

	// Shell wrappers: inspect nested command string or PowerShell -EncodedCommand.
	switch cmdName {
	case "sh", "bash", "zsh", "dash", "ksh":
		sawC := false
		for i := 0; i < len(args); i++ {
			arg := args[i]
			if arg == "--" {
				if sawC && i+1 < len(args) {
					if d := checkCommandDepth(args[i+1], depth+1); !d.Allowed {
						return d
					}
				}
				break
			}
			if strings.HasPrefix(arg, "--") {
				if arg == "--rcfile" || arg == "--init-file" {
					i++
				}
				continue
			}
			if len(arg) > 1 && (arg[0] == '-' || arg[0] == '+') {
				if arg[0] == '-' && isShellCommandFlag(arg) {
					sawC = true
				}
				if arg[len(arg)-1] == 'o' {
					i++
				}
				continue
			}
			if sawC {
				if d := checkCommandDepth(arg, depth+1); !d.Allowed {
					return d
				}
			}
			break
		}
	case "cmd":
		for i := 0; i < len(args); i++ {
			low := strings.ToLower(args[i])
			if (low == "/c" || low == "/k") && i+1 < len(args) {
				rest := strings.Join(args[i+1:], " ")
				if d := checkCommandDepth(rest, depth+1); !d.Allowed {
					return d
				}
			}
		}
	case "powershell", "pwsh":
		for i := 0; i < len(args); i++ {
			low := strings.ToLower(args[i])
			if isEncodedCommandFlag(low) && i+1 < len(args) {
				decoded, err := decodeUTF16LEBase64(args[i+1])
				if err == nil && strings.TrimSpace(decoded) != "" {
					if d := checkCommandDepth(decoded, depth+1); !d.Allowed {
						return Decision{
							Allowed: false,
							Rule:    "powershell-encoded-" + d.Rule,
							Reason:  fmt.Sprintf("blocked encoded PowerShell payload: %s", d.Reason),
						}
					}
				}
			}
			if (low == "-c" || low == "-command") && i+1 < len(args) {
				rest := strings.Join(args[i+1:], " ")
				if d := checkCommandDepth(rest, depth+1); !d.Allowed {
					return d
				}
			}
		}
	}

	// Direct blocked power/reboot/logoff commands in command position.
	switch cmdName {
	case "shutdown", "reboot", "poweroff", "halt", "logoff",
		"restart-computer", "stop-computer", "suspend-computer",
		"fastboot", "fasthalt":
		return Decision{
			Allowed: false,
			Rule:    "blocked-power-command",
			Reason:  fmt.Sprintf("agent-initiated power/session command %q is hard-blocked (FR-HOST-06)", cmdName),
		}
	case "init", "telinit":
		if len(args) > 0 && (args[0] == "0" || args[0] == "6") {
			return Decision{
				Allowed: false,
				Rule:    "blocked-runlevel",
				Reason:  fmt.Sprintf("runlevel change %q %s is hard-blocked (FR-HOST-06)", cmdName, args[0]),
			}
		}
	case "systemctl":
		for _, a := range args {
			switch strings.ToLower(a) {
			case "reboot", "poweroff", "halt", "suspend", "hibernate", "hybrid-sleep", "kexec":
				return Decision{
					Allowed: false,
					Rule:    "blocked-systemctl-power",
					Reason:  fmt.Sprintf("systemctl %s is hard-blocked (FR-HOST-06)", a),
				}
			}
		}
	case "wsl":
		for _, a := range args {
			if strings.EqualFold(a, "--shutdown") {
				return Decision{
					Allowed: false,
					Rule:    "blocked-wsl-shutdown",
					Reason:  "wsl --shutdown is hard-blocked (FR-HOST-06)",
				}
			}
		}
	case "osascript":
		joined := strings.ToLower(strings.Join(args, " "))
		for _, kw := range []string{"shut down", "restart", "sleep", "log out"} {
			if strings.Contains(joined, kw) && (strings.Contains(joined, "system events") || strings.Contains(joined, "finder")) {
				return Decision{
					Allowed: false,
					Rule:    "blocked-osascript-power",
					Reason:  fmt.Sprintf("osascript power action %q is hard-blocked (FR-HOST-06)", kw),
				}
			}
		}
	case "pmset":
		for _, a := range args {
			if strings.EqualFold(a, "sleepnow") {
				return Decision{
					Allowed: false,
					Rule:    "blocked-pmset-sleep",
					Reason:  "pmset sleepnow is hard-blocked (FR-HOST-06)",
				}
			}
		}
	case "rundll32":
		joined := strings.ToLower(strings.Join(args, " "))
		if strings.Contains(joined, "powrprof.dll") || strings.Contains(joined, "setsuspendstate") || strings.Contains(joined, "exitwindowsex") {
			return Decision{
				Allowed: false,
				Rule:    "blocked-rundll32-power",
				Reason:  "rundll32 power/session call is hard-blocked (FR-HOST-06)",
			}
		}
	}

	return Decision{Allowed: true}
}

func sudoFlagTakesArg(flag string) bool {
	switch flag {
	case "-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-T", "-U",
		"--user", "--group", "--chdir", "--host", "--prompt", "--role",
		"--type", "--command-timeout", "--other-user", "--close-from":
		return true
	default:
		return false
	}
}

func isShellCommandFlag(arg string) bool {
	if !strings.HasPrefix(arg, "-") || strings.HasPrefix(arg, "--") || len(arg) < 2 {
		return false
	}
	hasC := false
	for _, r := range arg[1:] {
		if r == 'c' {
			hasC = true
		} else if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z')) {
			return false
		}
	}
	return hasC
}

func isEncodedCommandFlag(flag string) bool {
	if !strings.HasPrefix(flag, "-") {
		return false
	}
	f := strings.TrimPrefix(flag, "-")
	f = strings.TrimPrefix(f, "-")
	return f == "e" || f == "ec" || f == "enc" || f == "encodedcommand" || strings.HasPrefix("encodedcommand", f) && len(f) >= 2
}

func decodeUTF16LEBase64(b64 string) (string, error) {
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(b64))
	if err != nil {
		return "", err
	}
	if len(raw)%2 != 0 {
		// Fall back to UTF-8 if someone passed plain base64.
		return string(raw), nil
	}
	u16 := make([]uint16, len(raw)/2)
	for i := 0; i < len(u16); i++ {
		u16[i] = uint16(raw[2*i]) | uint16(raw[2*i+1])<<8
	}
	return string(utf16.Decode(u16)), nil
}

func normalizeBinary(tok string) string {
	t := strings.Trim(tok, `"'`)
	t = strings.ReplaceAll(t, `\`, `/`)
	base := strings.ToLower(path.Base(t))
	for _, ext := range []string{".exe", ".cmd", ".bat", ".com"} {
		base = strings.TrimSuffix(base, ext)
	}
	return base
}

func isEnvAssign(tok string) bool {
	eq := strings.IndexByte(tok, '=')
	if eq <= 0 {
		return false
	}
	name := tok[:eq]
	for i, r := range name {
		if i == 0 && (r >= '0' && r <= '9') {
			return false
		}
		if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_') {
			return false
		}
	}
	return true
}

func splitShellSegments(s string) []string {
	var segs []string
	var cur strings.Builder
	var quote byte
	escaped := false

	flush := func() {
		if seg := strings.TrimSpace(cur.String()); seg != "" {
			segs = append(segs, seg)
		}
		cur.Reset()
	}

	for i := 0; i < len(s); i++ {
		c := s[i]
		if escaped {
			cur.WriteByte(c)
			escaped = false
			continue
		}
		if c == '\\' && quote != '\'' {
			cur.WriteByte(c)
			escaped = true
			continue
		}
		if quote != 0 {
			cur.WriteByte(c)
			if c == quote {
				quote = 0
			}
			continue
		}
		if c == '\'' || c == '"' {
			quote = c
			cur.WriteByte(c)
			continue
		}
		if c == ';' || c == '\n' || c == '\r' || c == '|' {
			flush()
			if c == '|' && i+1 < len(s) && s[i+1] == '|' {
				i++
			}
			continue
		}
		if c == '&' {
			if i+1 < len(s) && s[i+1] == '&' {
				flush()
				i++
				continue
			}
			// Background operator '&' in bash/cmd (but not redirection 2>&1)
			if i > 0 && s[i-1] != '>' && s[i-1] != '<' {
				flush()
				continue
			}
		}
		cur.WriteByte(c)
	}
	flush()
	return segs
}

func extractSubshells(s string) []string {
	var subs []string
	var quote byte
	escaped := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if escaped {
			escaped = false
			continue
		}
		if c == '\\' && quote != '\'' {
			escaped = true
			continue
		}
		if quote == '\'' {
			if c == '\'' {
				quote = 0
			}
			continue
		}
		if c == '\'' || c == '"' {
			if quote == c {
				quote = 0
			} else if quote == 0 {
				quote = c
			}
			continue
		}
		if c == '$' && i+1 < len(s) && s[i+1] == '(' {
			depth := 1
			start := i + 2
			j := start
			var subQuote byte
			subEsc := false
			for j < len(s) && depth > 0 {
				ch := s[j]
				if subEsc {
					subEsc = false
					j++
					continue
				}
				if ch == '\\' && subQuote != '\'' {
					subEsc = true
					j++
					continue
				}
				if subQuote != 0 {
					if ch == subQuote {
						subQuote = 0
					}
					j++
					continue
				}
				if ch == '\'' || ch == '"' {
					subQuote = ch
					j++
					continue
				}
				if ch == '(' {
					depth++
				} else if ch == ')' {
					depth--
				}
				j++
			}
			if depth == 0 {
				subs = append(subs, s[start:j-1])
				i = j - 1
			}
		} else if c == '`' {
			start := i + 1
			j := start
			btEsc := false
			for j < len(s) {
				if btEsc {
					btEsc = false
					j++
					continue
				}
				if s[j] == '\\' {
					btEsc = true
					j++
					continue
				}
				if s[j] == '`' {
					break
				}
				j++
			}
			if j < len(s) && s[j] == '`' {
				subs = append(subs, s[start:j])
				i = j
			}
		}
	}
	return subs
}

func tokenizeShell(s string) []string {
	var tokens []string
	var cur strings.Builder
	var quote byte
	escaped := false
	hasToken := false

	for i := 0; i < len(s); i++ {
		c := s[i]
		if escaped {
			cur.WriteByte(c)
			escaped = false
			hasToken = true
			continue
		}
		if c == '\\' && quote != '\'' {
			// Preserve Windows backslashes inside unquoted paths like C:\Windows\System32\shutdown.exe
			if quote == 0 && i+1 < len(s) && s[i+1] != ' ' && s[i+1] != '\t' && s[i+1] != '"' && s[i+1] != '\'' {
				cur.WriteByte(c)
				hasToken = true
				continue
			}
			escaped = true
			continue
		}
		if quote != 0 {
			if c == quote {
				quote = 0
			} else {
				cur.WriteByte(c)
			}
			hasToken = true
			continue
		}
		if c == '\'' || c == '"' {
			quote = c
			hasToken = true
			continue
		}
		if c == ' ' || c == '\t' {
			if hasToken {
				tokens = append(tokens, cur.String())
				cur.Reset()
				hasToken = false
			}
			continue
		}
		cur.WriteByte(c)
		hasToken = true
	}
	if hasToken {
		tokens = append(tokens, cur.String())
	}
	return tokens
}
