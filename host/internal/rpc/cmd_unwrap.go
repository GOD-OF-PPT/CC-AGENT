package rpc

import (
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
)

// Matches standard npm / pnpm / yarn Windows .cmd shims that invoke a JS entrypoint via node:
//   "%_prog%"  "%dp0%\node_modules\@openai\codex\bin\codex.js" %*
//   "%_prog%"  "%~dp0\node_modules\...\cli.js" %*
//   node "%dp0%\..." %*
var cmdNodeScriptRe = regexp.MustCompile(`(?i)(?:"%_prog%"|"%~dp0\\node\.exe"|"%dp0%\\node\.exe"|\bnode(?:\.exe)?)\s+"([^"]+\.(?:c?m?js))"\s+%\*`)

// UnwrapCommand resolves Windows .cmd/.bat Node CLI shims directly to (node.exe, script, args...)
// on Windows so callers outside rpc.StdioProcess (such as github/gh) also bypass cmd.exe %* mangling.
func UnwrapCommand(bin string, args []string) (string, []string) {
	if runtime.GOOS == "windows" {
		if unwrappedBin, unwrappedArgs, ok := unwrapWindowsCmdShim(bin, args, exec.LookPath); ok {
			return unwrappedBin, unwrappedArgs
		}
	}
	return bin, args
}

// unwrapWindowsCmdShim detects Windows npm/pnpm .cmd/.bat wrappers around Node.js CLIs
// (e.g. codex.cmd, claude.cmd, agy.cmd) and resolves them directly to (node.exe, script, args...).
// Bypassing cmd.exe completely eliminates batch `%*` quote mangling (e.g. JSON/TOML `-c` flags
// breaking `"C:\Program Files\nodejs\node.exe"` into `'C:\Program'`) and speeds up process teardown.
func unwrapWindowsCmdShim(
	bin string,
	args []string,
	lookPath func(string) (string, error),
) (string, []string, bool) {
	ext := strings.ToLower(filepath.Ext(strings.TrimSpace(bin)))
	if ext != ".cmd" && ext != ".bat" {
		return bin, args, false
	}

	raw, err := os.ReadFile(bin)
	if err != nil || len(raw) == 0 || len(raw) > 64*1024 {
		return bin, args, false
	}

	// Preserve desktop/custom wrapper scripts (such as DeepSeek Harness Desktop's dsh.cmd)
	// that configure runtime environment variables before launching a bundled Node binary.
	upperRaw := strings.ToUpper(string(raw))
	if strings.Contains(upperRaw, "DSH_") || strings.Contains(upperRaw, "ELECTRON_") {
		return bin, args, false
	}

	m := cmdNodeScriptRe.FindSubmatch(raw)
	if len(m) < 2 {
		return bin, args, false
	}

	dp0 := filepath.Dir(bin)
	scriptRaw := string(m[1])
	// Replace npm `%dp0%` and cmd `%~dp0` (with or without trailing slash/backslash)
	script := replaceDp0(scriptRaw, dp0)
	script = filepath.Clean(script)
	if fi, statErr := os.Stat(script); statErr != nil || fi.IsDir() {
		return bin, args, false
	}

	// Prefer co-located node.exe next to the .cmd shim (matching npm's `IF EXIST "%dp0%\node.exe"`)
	nodeBin := ""
	localNode := filepath.Join(dp0, "node.exe")
	if fi, statErr := os.Stat(localNode); statErr == nil && !fi.IsDir() {
		nodeBin = localNode
	}
	if nodeBin == "" && lookPath != nil {
		for _, cand := range []string{"node.exe", "node"} {
			if p, lerr := lookPath(cand); lerr == nil && strings.TrimSpace(p) != "" {
				nodeBin = p
				break
			}
		}
	}
	if nodeBin == "" {
		return bin, args, false
	}

	resolvedArgs := make([]string, 0, len(args)+1)
	resolvedArgs = append(resolvedArgs, script)
	resolvedArgs = append(resolvedArgs, args...)
	return nodeBin, resolvedArgs, true
}

func replaceDp0(raw, dp0 string) string {
	// Handle case-insensitive %dp0% and %~dp0 tokens, normalizing Windows backslashes for cross-platform tests.
	out := raw
	for _, token := range []string{"%dp0%\\", "%dp0%/", "%dp0%", "%DP0%\\", "%DP0%/", "%DP0%", "%~dp0\\", "%~dp0/", "%~dp0", "%~DP0\\", "%~DP0/", "%~DP0"} {
		if strings.Contains(out, token) {
			suffix := strings.TrimPrefix(out, token)
			if suffix != out {
				suffix = strings.ReplaceAll(suffix, "\\", string(filepath.Separator))
				return filepath.Join(dp0, suffix)
			}
		}
	}
	return strings.ReplaceAll(out, "\\", string(filepath.Separator))
}
