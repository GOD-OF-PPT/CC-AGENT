package rpc

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// DefaultEnv returns a clean cross-platform subprocess environment ensuring
// user-scoped CLI bin directories take precedence and nested Claude guards are stripped.
func DefaultEnv() []string {
	home, _ := os.UserHomeDir()
	var extras []string
	if runtime.GOOS == "windows" {
		if home != "" {
			extras = append(extras,
				filepath.Join(home, ".local", "bin"),
				filepath.Join(home, ".antigravity", "bin"),
				filepath.Join(home, ".antigravity", "antigravity", "bin"),
				filepath.Join(home, ".factory", "bin"),
				filepath.Join(home, ".dsh", "bin"),
				filepath.Join(home, "bin"),
			)
		}
		if localApp := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localApp != "" {
			extras = append(extras,
				filepath.Join(localApp, "agy", "bin"),
				filepath.Join(localApp, "Programs", "Antigravity", "bin"),
				filepath.Join(localApp, "Programs", "Antigravity", "resources", "app", "bin"),
				filepath.Join(localApp, "Antigravity", "bin"),
				filepath.Join(localApp, "DeepSeek Harness", "bin"),
				filepath.Join(localApp, "Programs", "DeepSeek Harness", "bin"),
				filepath.Join(localApp, "pnpm"),
			)
		}
		if appData := os.Getenv("APPDATA"); appData != "" {
			extras = append(extras, filepath.Join(appData, "npm"))
		}
	} else {
		if home != "" {
			extras = append(extras,
				filepath.Join(home, ".local", "bin"),
				filepath.Join(home, ".antigravity", "antigravity", "bin"),
				filepath.Join(home, ".antigravity", "bin"),
				filepath.Join(home, ".factory", "bin"),
				filepath.Join(home, ".dsh", "bin"),
			)
		}
		extras = append(extras, "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin")
	}

	sep := string(os.PathListSeparator)
	extraPath := strings.Join(extras, sep)
	registryFallbackDirs := freshSystemPathDirs()
	base := os.Environ()
	out := make([]string, 0, len(base)+1)
	hasPath := false
	for _, kv := range base {
		upper := strings.ToUpper(kv)
		if strings.HasPrefix(upper, "CLAUDECODE=") || strings.HasPrefix(upper, "CLAUDE_CODE_ENTRYPOINT=") {
			continue
		}
		if strings.HasPrefix(upper, "PATH=") {
			hasPath = true
			eqIdx := strings.IndexByte(kv, '=')
			key := kv[:eqIdx]
			val := kv[eqIdx+1:]
			merged := val
			if extraPath != "" {
				merged = extraPath + sep + merged
			}
			if len(registryFallbackDirs) > 0 {
				existing := make(map[string]bool)
				for _, part := range strings.Split(merged, sep) {
					if c := strings.TrimSpace(part); c != "" {
						existing[strings.ToLower(filepath.Clean(c))] = true
					}
				}
				var missing []string
				for _, dir := range registryFallbackDirs {
					k := strings.ToLower(filepath.Clean(dir))
					if !existing[k] {
						existing[k] = true
						missing = append(missing, dir)
					}
				}
				if len(missing) > 0 {
					merged = merged + sep + strings.Join(missing, sep)
				}
			}
			out = append(out, key+"="+merged)
			continue
		}
		out = append(out, kv)
	}
	if !hasPath && (extraPath != "" || len(registryFallbackDirs) > 0) {
		parts := make([]string, 0, len(extras)+len(registryFallbackDirs))
		parts = append(parts, extras...)
		parts = append(parts, registryFallbackDirs...)
		out = append(out, "PATH="+strings.Join(parts, sep))
	}
	return out
}

var semverRe = regexp.MustCompile(`(\d+)\.(\d+)\.(\d+)`)

func parseSemverTuple(raw string) ([3]int, bool) {
	m := semverRe.FindStringSubmatch(raw)
	if len(m) != 4 {
		return [3]int{}, false
	}
	a, err1 := strconv.Atoi(m[1])
	b, err2 := strconv.Atoi(m[2])
	c, err3 := strconv.Atoi(m[3])
	if err1 != nil || err2 != nil || err3 != nil {
		return [3]int{}, false
	}
	return [3]int{a, b, c}, true
}

func compareSemver(a, b [3]int) int {
	for i := 0; i < 3; i++ {
		if a[i] != b[i] {
			if a[i] > b[i] {
				return 1
			}
			return -1
		}
	}
	return 0
}

func probeBinaryVersion(binPath string) ([3]int, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	cmd := exec.CommandContext(ctx, binPath, "--version")
	raw, err := cmd.Output()
	if err != nil {
		return [3]int{}, false
	}
	return parseSemverTuple(string(raw))
}

func resolveNewestDroidBinary() (string, error) {
	home, _ := os.UserHomeDir()
	exeName := "droid"
	if runtime.GOOS == "windows" {
		exeName = "droid.exe"
	}
	var rawCandidates []string
	appendBin := func(dir string) {
		d := strings.TrimSpace(dir)
		if d == "" {
			return
		}
		if runtime.GOOS == "windows" {
			rawCandidates = append(rawCandidates,
				filepath.Join(d, "droid.exe"),
				filepath.Join(d, "droid.cmd"),
			)
		} else {
			rawCandidates = append(rawCandidates, filepath.Join(d, "droid"))
		}
	}

	if home != "" {
		rawCandidates = append(rawCandidates,
			filepath.Join(home, ".local", "bin", exeName),
			filepath.Join(home, ".factory", "bin", exeName),
			filepath.Join(home, "bin", exeName),
		)
		if matches, err := filepath.Glob(filepath.Join(home, ".factory", "versions", "*", exeName)); err == nil {
			rawCandidates = append(rawCandidates, matches...)
		}
	}
	// Check ALL directories in current PATH and Windows Registry PATH so an older
	// droid.exe earlier in PATH (e.g. C:\Users\<user>\bin\droid.exe v0.188.0) cannot
	// shadow a newer droid.exe installed later in PATH or in Factory Desktop.
	for _, dir := range strings.Split(os.Getenv("PATH"), string(os.PathListSeparator)) {
		appendBin(dir)
	}
	for _, dir := range freshSystemPathDirs() {
		appendBin(dir)
	}
	if runtime.GOOS == "windows" {
		if localApp := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localApp != "" {
			rawCandidates = append(rawCandidates,
				filepath.Join(localApp, "Programs", "Factory", "resources", "bin", "droid.exe"),
				filepath.Join(localApp, "Programs", "factory", "resources", "bin", "droid.exe"),
				filepath.Join(localApp, "Programs", "Factory", "bin", "droid.exe"),
				filepath.Join(localApp, "Programs", "Droid", "resources", "bin", "droid.exe"),
				filepath.Join(localApp, "Programs", "Droid", "bin", "droid.exe"),
				filepath.Join(localApp, "Factory", "bin", "droid.exe"),
				filepath.Join(localApp, "Factory", "resources", "bin", "droid.exe"),
				filepath.Join(localApp, "Droid", "bin", "droid.exe"),
				filepath.Join(localApp, "droid", "bin", "droid.exe"),
				filepath.Join(localApp, "Microsoft", "WinGet", "Links", "droid.exe"),
			)
			for _, pattern := range []string{
				filepath.Join(localApp, "Factory", "app-*", "resources", "bin", "droid.exe"),
				filepath.Join(localApp, "Programs", "Factory", "resources", "app*", "*", "droid.exe"),
				filepath.Join(localApp, "Droid", "app-*", "resources", "bin", "droid.exe"),
			} {
				if matches, err := filepath.Glob(pattern); err == nil {
					rawCandidates = append(rawCandidates, matches...)
				}
			}
		}
		for _, envKey := range []string{"ProgramFiles", "ProgramFiles(x86)"} {
			if pf := strings.TrimSpace(os.Getenv(envKey)); pf != "" {
				rawCandidates = append(rawCandidates,
					filepath.Join(pf, "Factory", "resources", "bin", "droid.exe"),
					filepath.Join(pf, "Factory", "bin", "droid.exe"),
					filepath.Join(pf, "Droid", "resources", "bin", "droid.exe"),
					filepath.Join(pf, "Droid", "bin", "droid.exe"),
				)
			}
		}
		if appData := strings.TrimSpace(os.Getenv("APPDATA")); appData != "" {
			appendBin(filepath.Join(appData, "npm"))
		}
		if home != "" {
			appendBin(filepath.Join(home, "scoop", "shims"))
		}
	} else {
		rawCandidates = append(rawCandidates,
			"/Applications/Factory.app/Contents/Resources/bin/droid",
			"/opt/homebrew/bin/droid",
			"/usr/local/bin/droid",
		)
		if home != "" {
			rawCandidates = append(rawCandidates,
				filepath.Join(home, "Applications", "Factory.app", "Contents", "Resources", "bin", "droid"),
			)
		}
	}
	if looked, err := exec.LookPath("droid"); err == nil && looked != "" {
		rawCandidates = append(rawCandidates, looked)
	}

	seen := make(map[string]bool)
	var existing []string
	for _, cand := range rawCandidates {
		if cand == "" {
			continue
		}
		abs, err := filepath.Abs(cand)
		if err != nil {
			abs = cand
		}
		key := abs
		if runtime.GOOS == "windows" {
			key = strings.ToLower(abs)
		}
		if seen[key] {
			continue
		}
		fi, err := os.Stat(abs)
		if err != nil || fi.IsDir() {
			continue
		}
		seen[key] = true
		existing = append(existing, abs)
	}

	if len(existing) == 0 {
		return exec.LookPath("droid")
	}
	if len(existing) == 1 {
		return existing[0], nil
	}

	bestPath := existing[0]
	bestVer, bestHasVer := probeBinaryVersion(bestPath)
	bestMod := time.Time{}
	if fi, err := os.Stat(bestPath); err == nil {
		bestMod = fi.ModTime()
	}

	for _, p := range existing[1:] {
		ver, hasVer := probeBinaryVersion(p)
		var mod time.Time
		if fi, err := os.Stat(p); err == nil {
			mod = fi.ModTime()
		}
		better := false
		if hasVer && !bestHasVer {
			better = true
		} else if hasVer && bestHasVer {
			cmp := compareSemver(ver, bestVer)
			if cmp > 0 || (cmp == 0 && mod.After(bestMod)) {
				better = true
			}
		} else if !hasVer && !bestHasVer && mod.After(bestMod) {
			better = true
		}
		if better {
			bestPath = p
			bestVer = ver
			bestHasVer = hasVer
			bestMod = mod
		}
	}
	return bestPath, nil
}

func findBinaryInDirs(name string, dirs []string) string {
	var fileNames []string
	if runtime.GOOS == "windows" {
		if filepath.Ext(name) != "" {
			fileNames = []string{name}
		} else {
			fileNames = []string{name + ".exe", name + ".cmd", name + ".bat"}
		}
	} else {
		fileNames = []string{name}
	}
	for _, dir := range dirs {
		d := strings.TrimSpace(dir)
		if d == "" {
			continue
		}
		for _, fn := range fileNames {
			cand := filepath.Join(d, fn)
			if fi, err := os.Stat(cand); err == nil && !fi.IsDir() {
				if abs, aerr := filepath.Abs(cand); aerr == nil {
					return abs
				}
				return cand
			}
		}
	}
	return ""
}

func resolveDshBinary() (string, error) {
	if looked, err := exec.LookPath("dsh"); err == nil && strings.TrimSpace(looked) != "" {
		return looked, nil
	}

	home, _ := os.UserHomeDir()
	var dirs []string
	dirs = append(dirs, freshSystemPathDirs()...)

	if runtime.GOOS == "windows" {
		if localApp := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localApp != "" {
			dirs = append(dirs,
				filepath.Join(localApp, "DeepSeek Harness", "bin"),
				filepath.Join(localApp, "DeepSeek Harness", "resources", "bin"),
				filepath.Join(localApp, "Programs", "DeepSeek Harness", "bin"),
				filepath.Join(localApp, "Programs", "DeepSeek Harness", "resources", "bin"),
				filepath.Join(localApp, "pnpm"),
			)
		}
		for _, envKey := range []string{"ProgramFiles", "ProgramFiles(x86)"} {
			if pf := strings.TrimSpace(os.Getenv(envKey)); pf != "" {
				dirs = append(dirs,
					filepath.Join(pf, "DeepSeek Harness", "bin"),
					filepath.Join(pf, "DeepSeek Harness", "resources", "bin"),
					filepath.Join(pf, "nodejs"),
				)
			}
		}
		if appData := strings.TrimSpace(os.Getenv("APPDATA")); appData != "" {
			dirs = append(dirs, filepath.Join(appData, "npm"))
		}
		if nvmSym := strings.TrimSpace(os.Getenv("NVM_SYMLINK")); nvmSym != "" {
			dirs = append(dirs, nvmSym)
		}
		if home != "" {
			dirs = append(dirs,
				filepath.Join(home, ".dsh", "bin"),
				filepath.Join(home, ".local", "bin"),
				filepath.Join(home, "bin"),
				filepath.Join(home, ".volta", "bin"),
				filepath.Join(home, ".bun", "bin"),
				filepath.Join(home, "scoop", "shims"),
			)
		}
	} else {
		dirs = append(dirs,
			"/Applications/DeepSeek Harness.app/Contents/Resources/bin",
			"/opt/homebrew/bin",
			"/usr/local/bin",
		)
		if home != "" {
			dirs = append(dirs,
				filepath.Join(home, "Applications", "DeepSeek Harness.app", "Contents", "Resources", "bin"),
				filepath.Join(home, ".dsh", "bin"),
				filepath.Join(home, ".local", "bin"),
				filepath.Join(home, ".volta", "bin"),
				filepath.Join(home, ".bun", "bin"),
			)
		}
	}

	if found := findBinaryInDirs("dsh", dirs); found != "" {
		return found, nil
	}
	return exec.LookPath("dsh")
}

func resolveAgyBinary() (string, error) {
	if looked, err := exec.LookPath("agy"); err == nil && strings.TrimSpace(looked) != "" {
		return looked, nil
	}

	home, _ := os.UserHomeDir()
	var dirs []string
	dirs = append(dirs, freshSystemPathDirs()...)

	if runtime.GOOS == "windows" {
		if home != "" {
			dirs = append(dirs,
				filepath.Join(home, ".local", "bin"),
				filepath.Join(home, ".antigravity", "bin"),
				filepath.Join(home, ".antigravity", "antigravity", "bin"),
				filepath.Join(home, "bin"),
				filepath.Join(home, "scoop", "shims"),
			)
		}
		if localApp := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localApp != "" {
			dirs = append(dirs,
				filepath.Join(localApp, "agy", "bin"),
				filepath.Join(localApp, "Programs", "Antigravity", "bin"),
				filepath.Join(localApp, "Programs", "Antigravity", "resources", "app", "bin"),
				filepath.Join(localApp, "Programs", "Antigravity"),
				filepath.Join(localApp, "Antigravity", "bin"),
				filepath.Join(localApp, "Antigravity"),
				filepath.Join(localApp, "Microsoft", "WinGet", "Links"),
				filepath.Join(localApp, "pnpm"),
			)
		}
		for _, envKey := range []string{"ProgramFiles", "ProgramFiles(x86)"} {
			if pf := strings.TrimSpace(os.Getenv(envKey)); pf != "" {
				dirs = append(dirs,
					filepath.Join(pf, "Antigravity", "bin"),
					filepath.Join(pf, "Antigravity", "resources", "app", "bin"),
					filepath.Join(pf, "Antigravity"),
				)
			}
		}
		if appData := strings.TrimSpace(os.Getenv("APPDATA")); appData != "" {
			dirs = append(dirs, filepath.Join(appData, "npm"))
		}
	} else {
		if home != "" {
			dirs = append(dirs,
				filepath.Join(home, ".local", "bin"),
				filepath.Join(home, ".antigravity", "antigravity", "bin"),
				filepath.Join(home, ".antigravity", "bin"),
				filepath.Join(home, "Applications", "Antigravity.app", "Contents", "Resources", "app", "bin"),
				filepath.Join(home, "bin"),
			)
		}
		dirs = append(dirs,
			"/Applications/Antigravity.app/Contents/Resources/app/bin",
			"/opt/homebrew/bin",
			"/usr/local/bin",
		)
	}

	if found := findBinaryInDirs("agy", dirs); found != "" {
		return found, nil
	}
	return exec.LookPath("agy")
}

// ResolveBinary returns the CLI executable from envOverride if configured (used by Mock CLI tests),
// otherwise resolves defaultName (preferring the newest Factory Droid installation when multiple exist,
// and searching known Desktop / user-prefix / Registry PATH locations for DSH, Antigravity, and Windows CLIs).
func ResolveBinary(envOverride, defaultName string) (string, error) {
	if envOverride != "" {
		if v := strings.TrimSpace(os.Getenv(envOverride)); v != "" {
			return v, nil
		}
	}
	if strings.EqualFold(defaultName, "droid") {
		return resolveNewestDroidBinary()
	}
	if strings.EqualFold(defaultName, "dsh") {
		return resolveDshBinary()
	}
	if strings.EqualFold(defaultName, "agy") {
		return resolveAgyBinary()
	}
	if p, err := exec.LookPath(defaultName); err == nil && strings.TrimSpace(p) != "" {
		return p, nil
	}
	if found := findBinaryInDirs(defaultName, freshSystemPathDirs()); found != "" {
		return found, nil
	}
	return exec.LookPath(defaultName)
}

// RawMessage holds a decoded JSON line plus parsed routing fields.
type RawMessage struct {
	Raw    json.RawMessage
	ID     json.RawMessage `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  json.RawMessage `json:"error,omitempty"`
	Type   string          `json:"type,omitempty"`
}

type ServerRequestHandler func(msg RawMessage) (any, error)
type LineHandler func(msg RawMessage)

// Process wraps a bidirectional stdio NDJSON / JSON-RPC subprocess with no 64KB line limit.
type Process struct {
	cmd    *exec.Cmd
	tree   *processTreeHandle
	stdin  io.WriteCloser
	wmu    sync.Mutex
	nextID atomic.Int64

	pendingMu sync.Mutex
	pending   map[string]chan RawMessage

	stderrMu sync.Mutex
	stderr   []string

	onServerReq ServerRequestHandler
	onLine      LineHandler

	closeOnce sync.Once
	done      chan struct{}
	err       error
}

// EnvOverrides specifies process-scoped environment mutations applied on top of DefaultEnv().
type EnvOverrides struct {
	Set   map[string]string
	Unset []string
}

// MergeEnv returns a new environment slice with Unset keys removed (case-insensitive)
// and Set keys replaced or appended in deterministic order.
func MergeEnv(base []string, ov EnvOverrides) []string {
	if len(ov.Set) == 0 && len(ov.Unset) == 0 {
		out := make([]string, len(base))
		copy(out, base)
		return out
	}
	dropUpper := make(map[string]bool, len(ov.Unset)+len(ov.Set))
	for _, k := range ov.Unset {
		if tk := strings.TrimSpace(k); tk != "" {
			dropUpper[strings.ToUpper(tk)] = true
		}
	}
	setKeys := make([]string, 0, len(ov.Set))
	for k := range ov.Set {
		if tk := strings.TrimSpace(k); tk != "" {
			dropUpper[strings.ToUpper(tk)] = true
			setKeys = append(setKeys, tk)
		}
	}
	// Deterministic ordering for reproducible tests
	for i := 0; i < len(setKeys); i++ {
		for j := i + 1; j < len(setKeys); j++ {
			if setKeys[j] < setKeys[i] {
				setKeys[i], setKeys[j] = setKeys[j], setKeys[i]
			}
		}
	}
	out := make([]string, 0, len(base)+len(setKeys))
	for _, kv := range base {
		eqIdx := strings.IndexByte(kv, '=')
		if eqIdx <= 0 {
			continue
		}
		keyUpper := strings.ToUpper(kv[:eqIdx])
		if dropUpper[keyUpper] {
			continue
		}
		out = append(out, kv)
	}
	for _, k := range setKeys {
		out = append(out, k+"="+ov.Set[k])
	}
	return out
}

func Start(ctx context.Context, dir string, bin string, args ...string) (*Process, error) {
	return StartWithEnv(ctx, dir, EnvOverrides{}, bin, args...)
}

func StartWithEnv(ctx context.Context, dir string, env EnvOverrides, bin string, args ...string) (*Process, error) {
	launchBin := bin
	launchArgs := args
	if runtime.GOOS == "windows" {
		if unwrappedBin, unwrappedArgs, ok := unwrapWindowsCmdShim(bin, args, exec.LookPath); ok {
			launchBin = unwrappedBin
			launchArgs = unwrappedArgs
		}
	}
	cmd := exec.CommandContext(ctx, launchBin, launchArgs...)
	if dir != "" {
		cmd.Dir = dir
	}
	cmd.Env = MergeEnv(DefaultEnv(), env)
	configureProcessTreeCmd(cmd)

	var treeMu sync.Mutex
	var tree *processTreeHandle
	cmd.Cancel = func() error {
		treeMu.Lock()
		t := tree
		treeMu.Unlock()
		if t != nil {
			t.ForceTerminate(cmd)
			return nil
		}
		if cmd.Process != nil {
			return cmd.Process.Kill()
		}
		return nil
	}

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, fmt.Errorf("stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, fmt.Errorf("stderr pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start %s: %w", bin, err)
	}

	attachedTree := attachProcessTree(cmd)
	treeMu.Lock()
	tree = attachedTree
	treeMu.Unlock()

	p := &Process{
		cmd:     cmd,
		tree:    attachedTree,
		stdin:   stdin,
		pending: make(map[string]chan RawMessage),
		done:    make(chan struct{}),
	}

	go p.readStderr(stderr)
	go p.readStdout(stdout)
	return p, nil
}

func (p *Process) SetServerRequestHandler(h ServerRequestHandler) {
	p.onServerReq = h
}

func (p *Process) SetLineHandler(h LineHandler) {
	p.onLine = h
}

func (p *Process) readStderr(r io.Reader) {
	br := bufio.NewReaderSize(r, 64*1024)
	for {
		line, err := br.ReadBytes('\n')
		if len(line) > 0 {
			s := strings.TrimSpace(string(line))
			if s != "" {
				p.stderrMu.Lock()
				if len(p.stderr) < 200 {
					p.stderr = append(p.stderr, s)
				}
				p.stderrMu.Unlock()
			}
		}
		if err != nil {
			return
		}
	}
}

func (p *Process) readStdout(r io.Reader) {
	defer func() {
		if p.tree != nil {
			p.tree.Release()
		}
		close(p.done)
	}()
	br := bufio.NewReaderSize(r, 256*1024)
	for {
		line, err := br.ReadBytes('\n')
		if len(line) > 0 {
			trimmed := bytes.TrimSpace(line)
			if len(trimmed) > 0 && trimmed[0] == '{' {
				var msg RawMessage
				if uerr := json.Unmarshal(trimmed, &msg); uerr == nil {
					msg.Raw = append(json.RawMessage(nil), trimmed...)
					p.dispatch(msg)
				}
			}
		}
		if err != nil {
			p.err = p.cmd.Wait()
			p.failPending()
			return
		}
	}
}

func (p *Process) dispatch(msg RawMessage) {
	hasID := len(msg.ID) > 0 && string(msg.ID) != "null"
	if hasID && msg.Method == "" && msg.Type != "control_request" {
		key := normalizeID(msg.ID)
		p.pendingMu.Lock()
		ch, ok := p.pending[key]
		if ok {
			delete(p.pending, key)
		}
		p.pendingMu.Unlock()
		if ok {
			ch <- msg
			close(ch)
			return
		}
	}

	if hasID && msg.Method != "" {
		if p.onServerReq != nil {
			go func(m RawMessage) {
				res, err := p.onServerReq(m)
				if err != nil {
					_ = p.SendRaw(map[string]any{
						"jsonrpc": "2.0",
						"id":      json.RawMessage(m.ID),
						"error":   map[string]any{"code": -32000, "message": err.Error()},
					})
					return
				}
				if res != nil {
					_ = p.SendRaw(map[string]any{
						"jsonrpc": "2.0",
						"id":      json.RawMessage(m.ID),
						"result":  res,
					})
				}
			}(msg)
		}
		if p.onLine != nil {
			p.onLine(msg)
		}
		return
	}

	if p.onLine != nil {
		p.onLine(msg)
	}
}

func (p *Process) failPending() {
	p.pendingMu.Lock()
	defer p.pendingMu.Unlock()
	for k, ch := range p.pending {
		close(ch)
		delete(p.pending, k)
	}
}

func normalizeID(raw json.RawMessage) string {
	s := strings.TrimSpace(string(raw))
	var str string
	if json.Unmarshal(raw, &str) == nil {
		return str
	}
	return s
}

func (p *Process) SendRaw(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	p.wmu.Lock()
	defer p.wmu.Unlock()
	if _, err := p.stdin.Write(append(b, '\n')); err != nil {
		return err
	}
	return nil
}

func (p *Process) Call(ctx context.Context, method string, params any) (RawMessage, error) {
	id := p.nextID.Add(1)
	key := fmt.Sprintf("%d", id)
	ch := make(chan RawMessage, 1)

	p.pendingMu.Lock()
	p.pending[key] = ch
	p.pendingMu.Unlock()

	req := map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  method,
	}
	if params != nil {
		req["params"] = params
	}
	if err := p.SendRaw(req); err != nil {
		p.pendingMu.Lock()
		delete(p.pending, key)
		p.pendingMu.Unlock()
		return RawMessage{}, err
	}

	select {
	case msg, ok := <-ch:
		if !ok {
			return RawMessage{}, fmt.Errorf("process exited while waiting for %s (stderr=%s)", method, p.StderrTail(8))
		}
		if len(msg.Error) > 0 && string(msg.Error) != "null" {
			return msg, fmt.Errorf("rpc error for %s: %s", method, string(msg.Error))
		}
		return msg, nil
	case <-ctx.Done():
		p.pendingMu.Lock()
		delete(p.pending, key)
		p.pendingMu.Unlock()
		return RawMessage{}, fmt.Errorf("timeout waiting for %s: %w", method, ctx.Err())
	}
}

func (p *Process) CallFactory(ctx context.Context, method string, params any) (RawMessage, error) {
	id := fmt.Sprintf("%d", p.nextID.Add(1))
	ch := make(chan RawMessage, 1)

	p.pendingMu.Lock()
	p.pending[id] = ch
	p.pendingMu.Unlock()

	req := map[string]any{
		"jsonrpc":           "2.0",
		"id":                id,
		"type":              "request",
		"factoryApiVersion": "1.0.0",
		"method":            method,
		"params":            params,
	}
	if params == nil {
		req["params"] = map[string]any{}
	}
	if err := p.SendRaw(req); err != nil {
		p.pendingMu.Lock()
		delete(p.pending, id)
		p.pendingMu.Unlock()
		return RawMessage{}, err
	}

	select {
	case msg, ok := <-ch:
		if !ok {
			return RawMessage{}, fmt.Errorf("droid exited waiting for %s (stderr=%s)", method, p.StderrTail(8))
		}
		if len(msg.Error) > 0 && string(msg.Error) != "null" {
			return msg, fmt.Errorf("droid rpc error for %s: %s", method, string(msg.Error))
		}
		return msg, nil
	case <-ctx.Done():
		p.pendingMu.Lock()
		delete(p.pending, id)
		p.pendingMu.Unlock()
		return RawMessage{}, fmt.Errorf("timeout waiting for droid %s: %w", method, ctx.Err())
	}
}

func (p *Process) Notify(method string, params any) error {
	req := map[string]any{
		"jsonrpc": "2.0",
		"method":  method,
	}
	if params != nil {
		req["params"] = params
	}
	return p.SendRaw(req)
}

func (p *Process) CloseStdin() error {
	p.wmu.Lock()
	defer p.wmu.Unlock()
	return p.stdin.Close()
}

func (p *Process) Done() <-chan struct{} {
	return p.done
}

func (p *Process) Close() error {
	var closeErr error
	p.closeOnce.Do(func() {
		_ = p.CloseStdin()
		select {
		case <-p.done:
			// Even if the direct wrapper exited on EOF, ensure no orphan descendants remain.
			if p.tree != nil {
				p.tree.ForceTerminate(p.cmd)
				p.tree.Release()
			}
			closeErr = p.err
			return
		case <-time.After(1200 * time.Millisecond):
		}

		if p.tree != nil {
			p.tree.GracefulTerminate(p.cmd)
		}
		select {
		case <-p.done:
			if p.tree != nil {
				p.tree.Release()
			}
			closeErr = errors.New("process terminated on close")
			return
		case <-time.After(800 * time.Millisecond):
		}

		if p.tree != nil {
			p.tree.ForceTerminate(p.cmd)
			p.tree.Release()
		} else if p.cmd.Process != nil {
			_ = p.cmd.Process.Kill()
		}
		select {
		case <-p.done:
		case <-time.After(2 * time.Second):
		}
		closeErr = errors.New("process killed on close")
	})
	return closeErr
}

func (p *Process) StderrTail(n int) string {
	p.stderrMu.Lock()
	defer p.stderrMu.Unlock()
	if len(p.stderr) == 0 {
		return ""
	}
	start := len(p.stderr) - n
	if start < 0 {
		start = 0
	}
	return strings.Join(p.stderr[start:], " | ")
}
