package claude

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io/fs"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"cc-agent/host/internal/adapters"
	"cc-agent/host/internal/channels"
	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/redact"
	"cc-agent/host/internal/rpc"
)

type Adapter struct{}

func New() *Adapter { return &Adapter{} }

func (a *Adapter) Kind() protocol.HarnessKind { return protocol.HarnessKindClaude }

func mapPermissionMode(level protocol.PermissionLevel) string {
	return mapPermissionModeForEUID(level, os.Geteuid())
}

// mapPermissionModeForEUID maps CC-AGENT's canonical PermissionLevel to Claude Code CLI's
// `--permission-mode` flag. When running as root (`euid == 0` on Linux Docker/VPS), Claude CLI
// rejects `bypassPermissions` at startup; falling back to `"default"` routes tool prompts over
// `--permission-prompt-tool stdio`, where `handleControlRequest` auto-allows `full_auto` in <1ms.
func mapPermissionModeForEUID(level protocol.PermissionLevel, euid int) string {
	switch level {
	case protocol.PermissionLevelReadOnly:
		return "plan"
	case protocol.PermissionLevelApproveWrites:
		return "default"
	case protocol.PermissionLevelFullAuto:
		if euid == 0 {
			return "default"
		}
		return "bypassPermissions"
	default:
		// Under auto_in_worktree we let Host policy decide via stdio control_request
		return "default"
	}
}

func isValidBuiltinClaudeModel(id string) bool {
	s := strings.TrimSpace(id)
	if s == "" || len(s) > 100 {
		return false
	}
	low := strings.ToLower(s)
	if strings.HasPrefix(low, "custom:") ||
		strings.HasPrefix(low, "<") ||
		strings.Contains(low, "synthetic") ||
		strings.Contains(low, "://") ||
		strings.Contains(low, " ") {
		return false
	}
	return true
}

func scanRecentClaudeProjectModels(home string, addID func(string)) {
	projectsRoot := filepath.Join(home, ".claude", "projects")
	type fileEntry struct {
		path    string
		modTime time.Time
	}
	var files []fileEntry
	_ = filepath.WalkDir(projectsRoot, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d == nil {
			return nil
		}
		if d.IsDir() {
			if strings.EqualFold(d.Name(), "subagents") {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(strings.ToLower(d.Name()), ".jsonl") {
			return nil
		}
		if info, ierr := d.Info(); ierr == nil {
			files = append(files, fileEntry{path: p, modTime: info.ModTime()})
		}
		return nil
	})
	if len(files) == 0 {
		return
	}
	sort.Slice(files, func(i, j int) bool {
		return files[i].modTime.After(files[j].modTime)
	})
	if len(files) > 20 {
		files = files[:20]
	}
	buf := make([]byte, 64*1024)
	for _, fEntry := range files {
		f, err := os.Open(fEntry.path)
		if err != nil {
			continue
		}
		n, _ := f.Read(buf)
		_ = f.Close()
		if n <= 0 {
			continue
		}
		for _, line := range strings.Split(string(buf[:n]), "\n") {
			trimmed := strings.TrimSpace(line)
			if len(trimmed) < 10 || trimmed[0] != '{' || !strings.Contains(trimmed, `"model"`) {
				continue
			}
			var row struct {
				Message *struct {
					Model string `json:"model"`
				} `json:"message"`
			}
			if json.Unmarshal([]byte(trimmed), &row) == nil && row.Message != nil && row.Message.Model != "" {
				addID(row.Message.Model)
			}
		}
	}
}

func (a *Adapter) ListModels(_ context.Context, _ string) ([]adapters.ModelInfo, error) {
	if _, err := rpc.ResolveBinary("CC_BIN_CLAUDE", "claude"); err != nil {
		return nil, err
	}

	home, _ := os.UserHomeDir()
	configuredDefault := ""
	seen := make(map[string]bool)
	var discovered []string

	addID := func(raw string) {
		id := strings.TrimSpace(raw)
		if !isValidBuiltinClaudeModel(id) {
			return
		}
		// Strip provider prefix like "anthropic/claude-sonnet-4.6" if present
		if idx := strings.LastIndex(id, "/"); idx >= 0 && strings.HasPrefix(strings.ToLower(id), "anthropic/") {
			id = strings.TrimSpace(id[idx+1:])
		}
		key := strings.ToLower(id)
		if seen[key] {
			return
		}
		seen[key] = true
		discovered = append(discovered, id)
	}

	// Read local Claude settings.json (model fields only — never read keys/tokens)
	if home != "" {
		if raw, err := os.ReadFile(filepath.Join(home, ".claude", "settings.json")); err == nil {
			var cfg struct {
				Model string            `json:"model"`
				Env   map[string]string `json:"env"`
			}
			if json.Unmarshal(raw, &cfg) == nil {
				if isValidBuiltinClaudeModel(cfg.Model) {
					configuredDefault = strings.TrimSpace(cfg.Model)
					addID(configuredDefault)
				}
				for _, envKey := range []string{
					"ANTHROPIC_MODEL",
					"ANTHROPIC_DEFAULT_OPUS_MODEL",
					"ANTHROPIC_DEFAULT_SONNET_MODEL",
					"ANTHROPIC_DEFAULT_HAIKU_MODEL",
				} {
					if v := strings.TrimSpace(cfg.Env[envKey]); isValidBuiltinClaudeModel(v) {
						if envKey == "ANTHROPIC_MODEL" && configuredDefault == "" {
							configuredDefault = v
						}
						addID(v)
					}
				}
			}
		}

		if raw, err := os.ReadFile(filepath.Join(home, ".claude", "stats-cache.json")); err == nil {
			var stats struct {
				ModelUsage map[string]any `json:"modelUsage"`
			}
			if json.Unmarshal(raw, &stats) == nil {
				keys := make([]string, 0, len(stats.ModelUsage))
				for k := range stats.ModelUsage {
					keys = append(keys, k)
				}
				sort.Strings(keys)
				for _, k := range keys {
					addID(k)
				}
			}
		}

		scanRecentClaudeProjectModels(home, addID)
	}

	// Always include canonical Claude Code CLI subscription aliases & known full model IDs
	aliases := []adapters.ModelInfo{
		{ID: "opus", DisplayName: "Claude Opus (Default Alias)", Provider: "anthropic", Efforts: []string{"low", "medium", "high", "max"}, DefaultEffort: "high", SupportsImageInput: true},
		{ID: "sonnet", DisplayName: "Claude Sonnet (Alias)", Provider: "anthropic", Efforts: []string{"low", "medium", "high", "max"}, DefaultEffort: "high", SupportsImageInput: true},
		{ID: "haiku", DisplayName: "Claude Haiku (Alias)", Provider: "anthropic", Efforts: []string{"low", "medium", "high"}, DefaultEffort: "medium", SupportsImageInput: true},
		{ID: "fable", DisplayName: "Claude Fable (Alias)", Provider: "anthropic", Efforts: []string{"low", "medium", "high", "max"}, DefaultEffort: "high", SupportsImageInput: true},
		{ID: "claude-fable-5", DisplayName: "Claude Fable 5", Provider: "anthropic", Efforts: []string{"low", "medium", "high", "max"}, DefaultEffort: "high", SupportsImageInput: true},
		{ID: "claude-opus-4-7", DisplayName: "Claude Opus 4.7", Provider: "anthropic", Efforts: []string{"low", "medium", "high", "max"}, DefaultEffort: "high", SupportsImageInput: true},
		{ID: "claude-opus-4-6", DisplayName: "Claude Opus 4.6", Provider: "anthropic", Efforts: []string{"low", "medium", "high", "max"}, DefaultEffort: "high", SupportsImageInput: true},
		{ID: "claude-sonnet-5", DisplayName: "Claude Sonnet 5", Provider: "anthropic", Efforts: []string{"low", "medium", "high", "max"}, DefaultEffort: "high", SupportsImageInput: true},
		{ID: "claude-sonnet-4-6", DisplayName: "Claude Sonnet 4.6", Provider: "anthropic", Efforts: []string{"low", "medium", "high", "max"}, DefaultEffort: "high", SupportsImageInput: true},
		{ID: "claude-haiku-4-5-20251001", DisplayName: "Claude Haiku 4.5", Provider: "anthropic", Efforts: []string{"low", "medium", "high"}, DefaultEffort: "medium", SupportsImageInput: true},
	}

	out := make([]adapters.ModelInfo, 0, len(aliases)+len(discovered))
	outSeen := make(map[string]bool)
	for _, m := range aliases {
		key := strings.ToLower(m.ID)
		outSeen[key] = true
		if configuredDefault != "" && strings.EqualFold(m.ID, configuredDefault) {
			m.IsDefault = true
		}
		out = append(out, m)
	}
	for _, id := range discovered {
		key := strings.ToLower(id)
		if outSeen[key] {
			continue
		}
		outSeen[key] = true
		efforts := []string{"low", "medium", "high", "max"}
		if strings.Contains(key, "haiku") {
			efforts = []string{"low", "medium", "high"}
		}
		out = append(out, adapters.ModelInfo{
			ID:                 id,
			DisplayName:        id,
			Provider:           "anthropic",
			Efforts:            efforts,
			DefaultEffort:      "high",
			SupportsImageInput: true,
			IsDefault:          configuredDefault != "" && strings.EqualFold(id, configuredDefault),
		})
	}
	hasDefault := false
	for _, m := range out {
		if m.IsDefault {
			hasDefault = true
			break
		}
	}
	if !hasDefault && len(out) > 0 {
		out[0].IsDefault = true
	}
	return out, nil
}

type claudeLocalTurnUsage struct {
	Timestamp     time.Time
	Model         string
	Family        string
	UncachedInput int64
	CacheWrite    int64
	CacheRead     int64
	Output        int64
	CostUSD       float64
}

type claudeOfficialRateLimits struct {
	FiveHourUtil  *float64
	FiveHourReset string
	SevenDayUtil  *float64
	SevenDayReset string
	SampledAt     time.Time
}

type cachedClaudeUsageFile struct {
	Size       int64
	ModNano    int64
	Turns      []claudeLocalTurnUsage
	RateLimits *claudeOfficialRateLimits
}

var (
	claudeUsageCacheMu   sync.Mutex
	claudeUsageFileCache = make(map[string]cachedClaudeUsageFile)
)

const maxClaudeUsageCacheEntries = 2048

func resolveClaudeScanHome() string {
	if env := strings.TrimSpace(os.Getenv("CC_SCAN_HOME")); env != "" {
		return env
	}
	home, _ := os.UserHomeDir()
	return strings.TrimSpace(home)
}

func computeClaudeTurnCostUSD(model string, uncachedIn, cacheWrite, cacheRead, output int64) (float64, string) {
	low := strings.ToLower(strings.TrimSpace(model))
	var inP, cwP, crP, outP float64
	family := "sonnet"
	switch {
	case strings.Contains(low, "claude-opus-4-0") ||
		strings.Contains(low, "claude-opus-4.0") ||
		strings.Contains(low, "claude-opus-4-1") ||
		strings.Contains(low, "claude-opus-4.1") ||
		strings.Contains(low, "claude-3-opus"):
		inP, cwP, crP, outP = 15.0, 18.75, 1.5, 75.0
		family = "opus"
	case strings.Contains(low, "opus"):
		inP, cwP, crP, outP = 5.0, 6.25, 0.5, 25.0
		family = "opus"
	case strings.Contains(low, "haiku"):
		inP, cwP, crP, outP = 1.0, 1.25, 0.1, 5.0
		family = "haiku"
	default:
		inP, cwP, crP, outP = 3.0, 3.75, 0.3, 15.0
		family = "sonnet"
	}
	cost := (float64(maxInt64(0, uncachedIn))*inP +
		float64(maxInt64(0, cacheWrite))*cwP +
		float64(maxInt64(0, cacheRead))*crP +
		float64(maxInt64(0, output))*outP) / 1_000_000.0
	return cost, family
}

func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

func round1(v float64) float64 {
	return math.Round(v*10) / 10
}

func round4(v float64) float64 {
	return math.Round(v*10000) / 10000
}

func parseClaudeTimestamp(raw string) (time.Time, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}, false
	}
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t.UTC(), true
	}
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t.UTC(), true
	}
	return time.Time{}, false
}

func isClaudeSubagentPath(fullPath, baseName string) bool {
	slashed := strings.ToLower(filepath.ToSlash(fullPath))
	if strings.Contains(slashed, "/subagents/") {
		return true
	}
	return strings.HasPrefix(strings.ToLower(baseName), "agent-")
}

func parseClaudeUsageJSONLFile(path string) ([]claudeLocalTurnUsage, *claudeOfficialRateLimits) {
	f, err := os.Open(path)
	if err != nil {
		return nil, nil
	}
	defer f.Close()

	type rawUsage struct {
		InputTokens              int64 `json:"input_tokens"`
		CacheCreationInputTokens int64 `json:"cache_creation_input_tokens"`
		CacheReadInputTokens     int64 `json:"cache_read_input_tokens"`
		OutputTokens             int64 `json:"output_tokens"`
	}
	type rawRLBucket struct {
		Utilization *float64 `json:"utilization"`
		ResetsAt    string   `json:"resets_at"`
	}
	type rawLine struct {
		Type      string `json:"type"`
		Timestamp string `json:"timestamp"`
		Message   *struct {
			ID    string    `json:"id"`
			Model string    `json:"model"`
			Usage *rawUsage `json:"usage"`
		} `json:"message"`
		Usage      *rawUsage `json:"usage"`
		RateLimits *struct {
			FiveHour *rawRLBucket `json:"five_hour"`
			SevenDay *rawRLBucket `json:"seven_day"`
		} `json:"rate_limits"`
	}

	br := bufio.NewReaderSize(f, 256*1024)
	byMsgID := make(map[string]claudeLocalTurnUsage)
	var latestRL *claudeOfficialRateLimits
	lineIdx := 0

	for {
		line, rerr := br.ReadBytes('\n')
		if len(line) > 0 {
			lineIdx++
			trimmed := strings.TrimSpace(string(line))
			if len(trimmed) > 2 && trimmed[0] == '{' {
				var row rawLine
				if json.Unmarshal([]byte(trimmed), &row) == nil {
					ts, hasTS := parseClaudeTimestamp(row.Timestamp)
					if row.RateLimits != nil && (row.RateLimits.FiveHour != nil || row.RateLimits.SevenDay != nil) {
						rl := &claudeOfficialRateLimits{SampledAt: ts}
						if row.RateLimits.FiveHour != nil && row.RateLimits.FiveHour.Utilization != nil {
							v := *row.RateLimits.FiveHour.Utilization
							rl.FiveHourUtil = &v
							if parsedR, ok := parseClaudeTimestamp(row.RateLimits.FiveHour.ResetsAt); ok {
								rl.FiveHourReset = parsedR.Format(time.RFC3339)
							}
						}
						if row.RateLimits.SevenDay != nil && row.RateLimits.SevenDay.Utilization != nil {
							v := *row.RateLimits.SevenDay.Utilization
							rl.SevenDayUtil = &v
							if parsedR, ok := parseClaudeTimestamp(row.RateLimits.SevenDay.ResetsAt); ok {
								rl.SevenDayReset = parsedR.Format(time.RFC3339)
							}
						}
						if rl.FiveHourUtil != nil || rl.SevenDayUtil != nil {
							if latestRL == nil || (!ts.IsZero() && !ts.Before(latestRL.SampledAt)) {
								latestRL = rl
							}
						}
					}

					var u *rawUsage
					model := ""
					msgID := ""
					if row.Message != nil && row.Message.Usage != nil {
						u = row.Message.Usage
						model = strings.TrimSpace(row.Message.Model)
						msgID = strings.TrimSpace(row.Message.ID)
					} else if row.Usage != nil && (row.Type == "assistant" || row.Type == "result") {
						u = row.Usage
					}

					if u != nil && hasTS {
						total := maxInt64(0, u.InputTokens) +
							maxInt64(0, u.CacheCreationInputTokens) +
							maxInt64(0, u.CacheReadInputTokens) +
							maxInt64(0, u.OutputTokens)
						if total > 0 {
							cost, fam := computeClaudeTurnCostUSD(
								model,
								u.InputTokens,
								u.CacheCreationInputTokens,
								u.CacheReadInputTokens,
								u.OutputTokens,
							)
							entry := claudeLocalTurnUsage{
								Timestamp:     ts,
								Model:         model,
								Family:        fam,
								UncachedInput: maxInt64(0, u.InputTokens),
								CacheWrite:    maxInt64(0, u.CacheCreationInputTokens),
								CacheRead:     maxInt64(0, u.CacheReadInputTokens),
								Output:        maxInt64(0, u.OutputTokens),
								CostUSD:       cost,
							}
							key := msgID
							if key == "" {
								key = fmt.Sprintf("line:%d", lineIdx)
							}
							prev, exists := byMsgID[key]
							prevScore := prev.Output + prev.UncachedInput + prev.CacheWrite + prev.CacheRead
							curScore := entry.Output + entry.UncachedInput + entry.CacheWrite + entry.CacheRead
							if !exists || entry.Output > prev.Output || (entry.Output == prev.Output && curScore >= prevScore) {
								byMsgID[key] = entry
							}
						}
					}
				}
			}
		}
		if rerr != nil {
			break
		}
	}

	turns := make([]claudeLocalTurnUsage, 0, len(byMsgID))
	for _, t := range byMsgID {
		turns = append(turns, t)
	}
	return turns, latestRL
}

func inspectClaudeAuthAndProvider(home string) (providerMode string, customBaseURLHost string, claudeJSONExists bool, hasOauthAccount bool) {
	if strings.TrimSpace(home) == "" {
		return "", "", false, false
	}

	hasExplicitAPIKey := false
	if raw, err := os.ReadFile(filepath.Join(home, ".claude", "settings.json")); err == nil && len(raw) > 0 {
		var cfg struct {
			Env map[string]string `json:"env"`
		}
		if json.Unmarshal(raw, &cfg) == nil && len(cfg.Env) > 0 {
			if rawBase := strings.TrimSpace(cfg.Env["ANTHROPIC_BASE_URL"]); rawBase != "" {
				parsedURL, perr := url.Parse(rawBase)
				if perr == nil {
					host := strings.ToLower(strings.TrimSpace(parsedURL.Hostname()))
					if host != "" && host != "api.anthropic.com" && !strings.HasSuffix(host, ".anthropic.com") {
						providerMode = "custom"
						customBaseURLHost = host
					}
				}
			}
			if strings.TrimSpace(cfg.Env["ANTHROPIC_API_KEY"]) != "" || strings.TrimSpace(cfg.Env["ANTHROPIC_AUTH_TOKEN"]) != "" {
				hasExplicitAPIKey = true
			}
		}
	}

	if raw, err := os.ReadFile(filepath.Join(home, ".claude.json")); err == nil && len(raw) > 0 {
		var top map[string]json.RawMessage
		if json.Unmarshal(raw, &top) == nil && top != nil {
			claudeJSONExists = true
			if oaRaw, ok := top["oauthAccount"]; ok && len(oaRaw) > 0 {
				var oa map[string]any
				if json.Unmarshal(oaRaw, &oa) == nil && len(oa) > 0 {
					hasOauthAccount = true
				}
			}
		}
	}

	if providerMode == "" {
		if hasExplicitAPIKey && !hasOauthAccount {
			providerMode = "api_key"
		} else if hasOauthAccount {
			providerMode = "oauth"
		}
	}
	return providerMode, customBaseURLHost, claudeJSONExists, hasOauthAccount
}

func pollClaudeLocalQuota(home string, now time.Time) ([]protocol.QuotaSnapshotItem, error) {
	if strings.TrimSpace(home) == "" {
		return nil, nil
	}
	nowUTC := now.UTC()
	cutoffWalk := nowUTC.Add(-8 * 24 * time.Hour)
	cutoff7d := nowUTC.Add(-7 * 24 * time.Hour)

	providerMode, customBaseURLHost, claudeJSONExists, hasOauthAccount := inspectClaudeAuthAndProvider(home)

	statsPath := filepath.Join(home, ".claude", "stats-cache.json")
	lastComputedDate := ""
	if raw, err := os.ReadFile(statsPath); err == nil && len(raw) > 0 {
		var parsed struct {
			LastComputedDate string `json:"lastComputedDate"`
		}
		_ = json.Unmarshal(raw, &parsed)
		lastComputedDate = strings.TrimSpace(parsed.LastComputedDate)
	}

	projectsDir := filepath.Join(home, ".claude", "projects")
	var allTurns []claudeLocalTurnUsage
	var latestOfficialRL *claudeOfficialRateLimits

	if st, err := os.Stat(projectsDir); err == nil && st.IsDir() {
		_ = filepath.WalkDir(projectsDir, func(p string, d fs.DirEntry, werr error) error {
			if werr != nil || d.IsDir() || !strings.HasSuffix(d.Name(), ".jsonl") {
				return nil
			}
			if isClaudeSubagentPath(p, d.Name()) {
				return nil
			}
			info, ierr := d.Info()
			if ierr != nil || info.ModTime().UTC().Before(cutoffWalk) {
				return nil
			}
			sz := info.Size()
			modNano := info.ModTime().UnixNano()

			claudeUsageCacheMu.Lock()
			cached, hit := claudeUsageFileCache[p]
			claudeUsageCacheMu.Unlock()

			if !hit || cached.Size != sz || cached.ModNano != modNano {
				turns, rl := parseClaudeUsageJSONLFile(p)
				cached = cachedClaudeUsageFile{
					Size:       sz,
					ModNano:    modNano,
					Turns:      turns,
					RateLimits: rl,
				}
				claudeUsageCacheMu.Lock()
				if len(claudeUsageFileCache) > maxClaudeUsageCacheEntries {
					clear(claudeUsageFileCache)
				}
				claudeUsageFileCache[p] = cached
				claudeUsageCacheMu.Unlock()
			}

			if len(cached.Turns) > 0 {
				allTurns = append(allTurns, cached.Turns...)
			}
			if cached.RateLimits != nil {
				if latestOfficialRL == nil || cached.RateLimits.SampledAt.After(latestOfficialRL.SampledAt) {
					latestOfficialRL = cached.RateLimits
				}
			}
			return nil
		})
	}

	// Never fabricate a passive_stats Claude subscription snapshot solely from an old stats-cache.json
	if len(allTurns) == 0 && latestOfficialRL == nil {
		return nil, nil
	}

	// Reject third-party custom gateway / pay-as-you-go API key setups and non-OAuth Claude installs
	// unless explicit official Anthropic rate_limits telemetry is present.
	if latestOfficialRL == nil {
		if providerMode == "custom" || providerMode == "api_key" {
			return nil, nil
		}
		if claudeJSONExists && !hasOauthAccount && strings.TrimSpace(os.Getenv("CC_CLAUDE_PLAN")) == "" {
			return nil, nil
		}
	}

	sort.Slice(allTurns, func(i, j int) bool {
		return allTurns[i].Timestamp.Before(allTurns[j].Timestamp)
	})

	// 1. Active 5-hour rolling billing block (ccusage floor-hour algorithm)
	var (
		hasBlock      bool
		blockStart    time.Time
		blockEnd      time.Time
		b5Turns       int
		b5UncachedIn  int64
		b5CacheWrite  int64
		b5CacheRead   int64
		b5Output      int64
		b5CostUSD     float64
	)
	for _, t := range allTurns {
		if !hasBlock || !t.Timestamp.Before(blockEnd) {
			hasBlock = true
			blockStart = t.Timestamp.UTC().Truncate(time.Hour)
			blockEnd = blockStart.Add(5 * time.Hour)
			b5Turns = 0
			b5UncachedIn = 0
			b5CacheWrite = 0
			b5CacheRead = 0
			b5Output = 0
			b5CostUSD = 0
		}
		b5Turns++
		b5UncachedIn += t.UncachedInput
		b5CacheWrite += t.CacheWrite
		b5CacheRead += t.CacheRead
		b5Output += t.Output
		b5CostUSD += t.CostUSD
	}
	block5hActive := hasBlock && blockEnd.After(nowUTC)
	if !block5hActive {
		b5Turns = 0
		b5UncachedIn = 0
		b5CacheWrite = 0
		b5CacheRead = 0
		b5Output = 0
		b5CostUSD = 0
	}
	b5Total := b5UncachedIn + b5CacheWrite + b5CacheRead + b5Output

	// 2. Rolling 7-day weekly window
	var (
		w7Turns       int
		w7UncachedIn  int64
		w7CacheWrite  int64
		w7CacheRead   int64
		w7Output      int64
		w7CostUSD     float64
		w7OpusCost    float64
		w7SonnetCost  float64
		w7HaikuCost   float64
		oldest7dTurn  time.Time
	)
	for _, t := range allTurns {
		if t.Timestamp.Before(cutoff7d) {
			continue
		}
		if w7Turns == 0 || t.Timestamp.Before(oldest7dTurn) {
			oldest7dTurn = t.Timestamp
		}
		w7Turns++
		w7UncachedIn += t.UncachedInput
		w7CacheWrite += t.CacheWrite
		w7CacheRead += t.CacheRead
		w7Output += t.Output
		w7CostUSD += t.CostUSD
		switch t.Family {
		case "opus":
			w7OpusCost += t.CostUSD
		case "haiku":
			w7HaikuCost += t.CostUSD
		default:
			w7SonnetCost += t.CostUSD
		}
	}
	w7Total := w7UncachedIn + w7CacheWrite + w7CacheRead + w7Output

	if w7Turns == 0 && !block5hActive && latestOfficialRL == nil {
		return nil, nil
	}

	// 3. Determine reference tier for heuristic percentage (Cloud overrides with user-configured plan tier)
	planEnv := strings.ToLower(strings.TrimSpace(os.Getenv("CC_CLAUDE_PLAN")))
	inferredPlan := "claude_max5"
	budget5h := 90.0
	budget7d := 625.0
	switch planEnv {
	case "pro", "claude_pro":
		inferredPlan = "claude_pro"
		budget5h = 18.0
		budget7d = 125.0
	case "max20", "ultra", "claude_max20":
		inferredPlan = "claude_max20"
		budget5h = 360.0
		budget7d = 2500.0
	case "team", "claude_team":
		inferredPlan = "claude_team"
		budget5h = 110.0
		budget7d = 750.0
	default:
		if b5CostUSD > 100.0 || w7CostUSD > 700.0 {
			inferredPlan = "claude_max20"
			budget5h = 360.0
			budget7d = 2500.0
		}
	}

	window5hResetAt := ""
	if block5hActive {
		window5hResetAt = blockEnd.Format(time.RFC3339)
	}
	weeklyResetAt := ""
	if w7Turns > 0 && !oldest7dTurn.IsZero() {
		weeklyResetAt = oldest7dTurn.UTC().Add(7 * 24 * time.Hour).Format(time.RFC3339)
	}

	// Heuristic percentages capped at 99% so estimates never trigger false-positive Shared Quota lockouts
	est5hPct := math.Min(99.0, round1((b5CostUSD/budget5h)*100.0))
	est7dPct := math.Min(99.0, round1((w7CostUSD/budget7d)*100.0))
	usedPct := est5hPct
	status := protocol.QuotaStatusNormal
	source := "passive_stats"
	if w7Turns > 0 || block5hActive {
		source = "local_transcript_est"
	}

	// Prefer explicit official Claude rate_limits if present and non-expired
	hasOfficial5h := false
	hasOfficial7d := false
	if latestOfficialRL != nil {
		if latestOfficialRL.FiveHourUtil != nil {
			resetValid := true
			if latestOfficialRL.FiveHourReset != "" {
				if rt, ok := parseClaudeTimestamp(latestOfficialRL.FiveHourReset); ok && !rt.After(nowUTC) {
					resetValid = false
				}
			}
			if resetValid {
				hasOfficial5h = true
				est5hPct = math.Min(100.0, math.Max(0.0, round1(*latestOfficialRL.FiveHourUtil)))
				if latestOfficialRL.FiveHourReset != "" {
					window5hResetAt = latestOfficialRL.FiveHourReset
				}
			}
		}
		if latestOfficialRL.SevenDayUtil != nil {
			resetValid := true
			if latestOfficialRL.SevenDayReset != "" {
				if rt, ok := parseClaudeTimestamp(latestOfficialRL.SevenDayReset); ok && !rt.After(nowUTC) {
					resetValid = false
				}
			}
			if resetValid {
				hasOfficial7d = true
				est7dPct = math.Min(100.0, math.Max(0.0, round1(*latestOfficialRL.SevenDayUtil)))
				if latestOfficialRL.SevenDayReset != "" {
					weeklyResetAt = latestOfficialRL.SevenDayReset
				}
			}
		}
		if hasOfficial5h || hasOfficial7d {
			source = "local_transcript"
			maxOff := est5hPct
			if est7dPct > maxOff {
				maxOff = est7dPct
			}
			usedPct = maxOff
			if maxOff >= 99.95 {
				status = protocol.QuotaStatusExhausted
			} else if maxOff >= 80.0 {
				status = protocol.QuotaStatusWarning
			}
		}
	}

	localUsage5h := map[string]any{
		"active":              block5hActive,
		"turns":               b5Turns,
		"uncachedInputTokens": b5UncachedIn,
		"cacheWriteTokens":    b5CacheWrite,
		"cacheReadTokens":     b5CacheRead,
		"outputTokens":        b5Output,
		"totalTokens":         b5Total,
		"equivalentCostUsd":   round4(b5CostUSD),
	}
	if block5hActive {
		localUsage5h["blockStartAt"] = blockStart.Format(time.RFC3339)
		localUsage5h["resetAt"] = blockEnd.Format(time.RFC3339)
	}

	localUsage7d := map[string]any{
		"turns":               w7Turns,
		"uncachedInputTokens": w7UncachedIn,
		"cacheWriteTokens":    w7CacheWrite,
		"cacheReadTokens":     w7CacheRead,
		"outputTokens":        w7Output,
		"totalTokens":         w7Total,
		"equivalentCostUsd":   round4(w7CostUSD),
		"opusCostUsd":         round4(w7OpusCost),
		"sonnetCostUsd":       round4(w7SonnetCost),
		"haikuCostUsd":        round4(w7HaikuCost),
	}
	if weeklyResetAt != "" {
		localUsage7d["resetAt"] = weeklyResetAt
	}

	effectiveProviderMode := providerMode
	if effectiveProviderMode == "" && (hasOauthAccount || hasOfficial5h || hasOfficial7d) {
		effectiveProviderMode = "oauth"
	}

	detail := map[string]any{
		"windowDurationMins": 300,
		"window5hPercent":    est5hPct,
		"weeklyPercent":      est7dPct,
		"inferredPlan":       inferredPlan,
		"hasOfficialLimits":  hasOfficial5h || hasOfficial7d,
		"hasOauthAccount":    hasOauthAccount,
		"localUsage5h":       localUsage5h,
		"localUsage7d":       localUsage7d,
		"sampledAt":          nowUTC.Format(time.RFC3339),
	}
	if effectiveProviderMode != "" {
		detail["providerMode"] = effectiveProviderMode
	}
	if customBaseURLHost != "" {
		detail["customBaseUrlHost"] = customBaseURLHost
	}
	if window5hResetAt != "" {
		detail["window5hResetAt"] = window5hResetAt
		detail["primaryResetAt"] = window5hResetAt
	}
	if weeklyResetAt != "" {
		detail["weeklyResetAt"] = weeklyResetAt
	}
	if lastComputedDate != "" {
		detail["lastComputedDate"] = lastComputedDate
	}
	if hasOfficial5h {
		detail["primaryUsedPercent"] = est5hPct
	}

	detailRaw, _ := json.Marshal(detail)
	return []protocol.QuotaSnapshotItem{
		{
			Harness:     protocol.HarnessKindClaude,
			ModelKey:    "opus",
			UsedPercent: usedPct,
			Status:      status,
			ResetAt:     window5hResetAt,
			Source:      source,
			Detail:      detailRaw,
		},
	}, nil
}

func (a *Adapter) PollQuota(_ context.Context, _ string) ([]protocol.QuotaSnapshotItem, error) {
	// Read-only local Claude JSONL transcript & stats-cache scanner (zero secrets, zero Keychain access).
	return pollClaudeLocalQuota(resolveClaudeScanHome(), time.Now().UTC())
}

type claudeSession struct {
	ctx              context.Context
	bin              string
	proc             *rpc.Process
	launch           *channels.PreparedLaunch
	mcpCleanup       func()
	params           adapters.StartParams
	cb               adapters.SessionCallbacks
	mu               sync.Mutex
	sessionID        string
	model            string
	effort           string
	permLevel        protocol.PermissionLevel
	reloadOnNextTurn bool
	streamedText     bool
	streamedThinking bool
	msgGen           int
	inTurn           bool
	interrupted      bool
	closed           bool
}

func isClaudeRateLimitText(raw string) bool {
	lowRaw := strings.ToLower(strings.TrimSpace(raw))
	if lowRaw == "" {
		return false
	}
	for _, needle := range []string{
		"rate_limit", "rate limit", "ratelimit", "overloaded", "quota exceeded", "insufficient_quota",
		"credit balance is too low", "insufficient balance", "payment required",
		"status 402", "(402)", "usage limit", "usage_limit", "too many requests",
		"status 429", "status: 429", "http 429", "code 429", "code: 429", "(429)",
	} {
		if strings.Contains(lowRaw, needle) {
			return true
		}
	}
	return false
}

func extractClaudeErrorMessage(raw json.RawMessage) string {
	var parsed struct {
		Message string          `json:"message"`
		Result  string          `json:"result"`
		Error   json.RawMessage `json:"error"`
	}
	if json.Unmarshal(raw, &parsed) == nil {
		if msg := strings.TrimSpace(parsed.Message); msg != "" {
			return redact.String(msg)
		}
		var errStr string
		if len(parsed.Error) > 0 && json.Unmarshal(parsed.Error, &errStr) == nil && strings.TrimSpace(errStr) != "" {
			return redact.String(strings.TrimSpace(errStr))
		}
		var errObj struct {
			Message string `json:"message"`
		}
		if len(parsed.Error) > 0 && json.Unmarshal(parsed.Error, &errObj) == nil && strings.TrimSpace(errObj.Message) != "" {
			return redact.String(strings.TrimSpace(errObj.Message))
		}
		if res := strings.TrimSpace(parsed.Result); res != "" {
			return redact.String(res)
		}
	}
	return redact.String(strings.TrimSpace(string(raw)))
}

func (s *claudeSession) watchProcessExit(proc *rpc.Process) {
	if proc == nil {
		return
	}
	<-proc.Done()

	s.mu.Lock()
	if s.closed || s.proc != proc || (s.ctx != nil && s.ctx.Err() != nil) || !s.inTurn {
		s.mu.Unlock()
		return
	}
	wasInterrupted, modelKey := s.interrupted, s.model
	s.inTurn, s.interrupted, s.streamedText, s.streamedThinking = false, false, false, false
	s.mu.Unlock()

	if s.cb.OnTurnFinished != nil {
		s.cb.OnTurnFinished()
	}
	if wasInterrupted {
		if s.cb.Emit != nil {
			s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeStatus, map[string]any{"status": "idle", "turn": "interrupted"})
		}
		return
	}

	stderrTail := strings.TrimSpace(proc.StderrTail(6))
	msg := "claude process exited unexpectedly during turn"
	if stderrTail != "" {
		msg = fmt.Sprintf("claude process exited unexpectedly: %s", redact.String(stderrTail))
	}
	isRL := isClaudeRateLimitText(stderrTail)
	reason := "process_exited"
	if isRL {
		reason = "rate_limit"
		detailJSON, _ := json.Marshal(map[string]any{"error": msg})
		if s.cb.OnQuotaUpdate != nil {
			s.cb.OnQuotaUpdate(protocol.QuotaSnapshotItem{
				Harness: protocol.HarnessKindClaude, ModelKey: modelKey,
				UsedPercent: 100, Status: protocol.QuotaStatusExhausted, Source: "passive_event", Detail: detailJSON,
			})
		}
		if s.cb.Emit != nil {
			s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeRateLimit, map[string]any{"message": msg, "turnFailed": true})
		}
	} else if s.cb.Emit != nil {
		s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeError, map[string]any{"message": msg})
	}
	if s.cb.Emit != nil {
		s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeStatus, map[string]any{
			"status": "failed", "turn": "failed", "reason": reason, "error": msg,
		})
	}
}

func prepareClaudeMCPConfig(mcp *adapters.SessionMCPConfig, extras []adapters.SessionMCPConfig) (string, func(), error) {
	servers := make(map[string]any, 1+len(extras))
	addEntry := func(cfg adapters.SessionMCPConfig, defaultName string) {
		name := strings.TrimSpace(cfg.ServerName)
		if name == "" {
			name = defaultName
		}
		if name == "" {
			return
		}
		transport := strings.ToLower(strings.TrimSpace(cfg.Transport))
		if transport == "http" || transport == "sse" || (strings.TrimSpace(cfg.Command) == "" && strings.TrimSpace(cfg.URL) != "") {
			if transport != "sse" {
				transport = "http"
			}
			entry := map[string]any{
				"type": transport,
				"url":  strings.TrimSpace(cfg.URL),
			}
			if len(cfg.Headers) > 0 {
				entry["headers"] = cfg.Headers
			}
			servers[name] = entry
			return
		}
		if strings.TrimSpace(cfg.Command) == "" {
			return
		}
		args := cfg.Args
		if args == nil {
			args = []string{}
		}
		entry := map[string]any{
			"command": cfg.Command,
			"args":    args,
		}
		if len(cfg.Env) > 0 {
			entry["env"] = cfg.Env
		}
		servers[name] = entry
	}
	if mcp != nil {
		addEntry(*mcp, "cc_agent")
	}
	for _, ex := range extras {
		key := strings.TrimSpace(ex.ServerName)
		if key == "" {
			continue
		}
		if _, exists := servers[key]; exists {
			continue
		}
		addEntry(ex, "")
	}
	if len(servers) == 0 {
		return "", nil, nil
	}
	payload := map[string]any{
		"mcpServers": servers,
	}
	raw, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return "", nil, err
	}
	tmpFile, err := os.CreateTemp("", "cc-claude-mcp-*.json")
	if err != nil {
		return "", nil, fmt.Errorf("create claude mcp config: %w", err)
	}
	tmpPath := filepath.Clean(tmpFile.Name())
	_ = tmpFile.Chmod(0o600)
	if _, err := tmpFile.Write(raw); err != nil {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
		return "", nil, err
	}
	_ = tmpFile.Close()
	return tmpPath, func() { _ = os.Remove(tmpPath) }, nil
}

func (a *Adapter) StartSession(ctx context.Context, params adapters.StartParams, cb adapters.SessionCallbacks) (adapters.SessionHandle, error) {
	bin, err := rpc.ResolveBinary("CC_BIN_CLAUDE", "claude")
	if err != nil {
		return nil, fmt.Errorf("claude binary not found: %w", err)
	}

	model := strings.TrimSpace(params.Model)
	if params.Channel == nil && (model == "" || strings.EqualFold(model, "opus-5.5")) {
		model = "opus"
	}

	launch, err := channels.PrepareLaunch(protocol.HarnessKindClaude, model, params.Channel)
	if err != nil {
		return nil, err
	}
	if launch.EffectiveModel != "" {
		model = launch.EffectiveModel
	}

	mcpPath, mcpCleanup, mcpErr := prepareClaudeMCPConfig(params.MCP, params.ExtraMCPs)
	if mcpErr != nil {
		_ = launch.Close()
		return nil, mcpErr
	}

	args := []string{
		"-p",
		"--verbose",
		"--input-format", "stream-json",
		"--output-format", "stream-json",
		"--include-partial-messages",
		"--permission-prompt-tool", "stdio",
		"--permission-mode", mapPermissionMode(params.PermissionLevel),
		"--model", model,
	}
	if mcpPath != "" {
		args = append(args, "--mcp-config", mcpPath)
	}
	args = append(args, launch.ExtraArgs...)
	if params.ResumeThreadID != "" {
		args = append(args, "--resume", params.ResumeThreadID)
	}

	proc, err := rpc.StartWithEnv(ctx, params.WorktreePath, launch.Env, bin, args...)
	if err != nil {
		if mcpCleanup != nil {
			mcpCleanup()
		}
		_ = launch.Close()
		return nil, err
	}

	s := &claudeSession{
		ctx:        ctx,
		bin:        bin,
		proc:       proc,
		launch:     launch,
		mcpCleanup: mcpCleanup,
		params:     params,
		cb:         cb,
		sessionID:  params.ResumeThreadID,
		model:      model,
		effort:     params.Effort,
		permLevel:  params.PermissionLevel,
	}

	proc.SetLineHandler(s.handleLine)
	go s.watchProcessExit(proc)

	if strings.TrimSpace(params.InitialPrompt) != "" {
		if err := s.Send(ctx, params.InitialPrompt, params.StagedFiles); err != nil {
			_ = s.Close()
			return nil, err
		}
	}

	return s, nil
}

func (s *claudeSession) handleLine(msg rpc.RawMessage) {
	var env struct {
		Type            string          `json:"type"`
		Subtype         string          `json:"subtype"`
		SessionID       string          `json:"session_id"`
		ParentToolUseID *string         `json:"parent_tool_use_id"`
		RequestID       string          `json:"request_id"`
		Request         json.RawMessage `json:"request"`
		Message         json.RawMessage `json:"message"`
		Event           json.RawMessage `json:"event"`
		Usage           json.RawMessage `json:"usage"`
		TotalCostUSD    *float64        `json:"total_cost_usd"`
		DurationMS      *int64          `json:"duration_ms"`
		ModelUsage      map[string]any  `json:"modelUsage"`
		Result          string          `json:"result"`
		IsError         bool            `json:"is_error"`
	}
	if json.Unmarshal(msg.Raw, &env) != nil {
		return
	}
	isSubagent := env.ParentToolUseID != nil && strings.TrimSpace(*env.ParentToolUseID) != ""

	if env.SessionID != "" {
		s.mu.Lock()
		changed := s.sessionID != env.SessionID
		s.sessionID = env.SessionID
		s.mu.Unlock()
		if changed && s.cb.Emit != nil {
			s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeStatus, map[string]any{
				"status":           "ready",
				"harness":          "claude",
				"externalThreadId": env.SessionID,
				"model":            s.model,
			})
		}
	}

	isErrorEnvelope := env.Type == "error" || env.Type == "rate_limit_event" || (env.Type == "result" && env.IsError)
	isRateLimit := isErrorEnvelope && isClaudeRateLimitText(string(msg.Raw))
	if isRateLimit {
		if s.cb.OnQuotaUpdate != nil {
			s.cb.OnQuotaUpdate(protocol.QuotaSnapshotItem{
				Harness:     protocol.HarnessKindClaude,
				ModelKey:    s.model,
				UsedPercent: 100,
				Status:      protocol.QuotaStatusExhausted,
				Source:      "passive_event",
				Detail:      msg.Raw,
			})
		}
		if s.cb.Emit != nil {
			s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeRateLimit, json.RawMessage(msg.Raw))
		}
	}

	switch env.Type {
	case "control_request":
		go s.handleControlRequest(env.RequestID, env.Request)

	case "stream_event":
		if isSubagent || len(env.Event) == 0 {
			return
		}
		var ev struct {
			Type  string `json:"type"`
			Index int    `json:"index"`
			Delta struct {
				Type     string `json:"type"`
				Text     string `json:"text"`
				Thinking string `json:"thinking"`
			} `json:"delta"`
		}
		if json.Unmarshal(env.Event, &ev) != nil {
			return
		}
		switch ev.Type {
		case "message_start":
			s.mu.Lock()
			s.streamedText = false
			s.streamedThinking = false
			s.msgGen++
			s.mu.Unlock()
		case "content_block_delta":
			if s.cb.Emit == nil {
				return
			}
			switch ev.Delta.Type {
			case "text_delta":
				if ev.Delta.Text != "" {
					s.mu.Lock()
					s.streamedText = true
					gen := s.msgGen
					s.mu.Unlock()
					s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeMessage, map[string]any{
						"role":   "assistant",
						"delta":  true,
						"itemId": fmt.Sprintf("cl_m%d_b%d", gen, ev.Index),
						"text":   redact.String(ev.Delta.Text),
					})
				}
			case "thinking_delta":
				if ev.Delta.Thinking != "" {
					s.mu.Lock()
					s.streamedThinking = true
					s.mu.Unlock()
					s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeReasoning, map[string]any{
						"delta": true,
						"text":  redact.String(ev.Delta.Thinking),
					})
				}
			}
		}

	case "assistant":
		var parsed struct {
			Content []struct {
				ID       string          `json:"id"`
				Type     string          `json:"type"`
				Text     string          `json:"text"`
				Thinking string          `json:"thinking"`
				Name     string          `json:"name"`
				Input    json.RawMessage `json:"input"`
			} `json:"content"`
		}
		if json.Unmarshal(env.Message, &parsed) == nil && s.cb.Emit != nil {
			s.mu.Lock()
			s.msgGen++
			gen := s.msgGen
			s.mu.Unlock()
			for idx, block := range parsed.Content {
				switch block.Type {
				case "text":
					if block.Text != "" {
						skip := false
						if !isSubagent {
							s.mu.Lock()
							skip = s.streamedText
							s.streamedText = false
							s.mu.Unlock()
						}
						if !skip {
							s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeMessage, map[string]any{
								"role":   "assistant",
								"itemId": fmt.Sprintf("cl_a%d_b%d", gen, idx),
								"text":   redact.String(block.Text),
							})
						}
					}
				case "thinking":
					if block.Thinking != "" {
						skip := false
						if !isSubagent {
							s.mu.Lock()
							skip = s.streamedThinking
							s.streamedThinking = false
							s.mu.Unlock()
						}
						if !skip {
							s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeReasoning, map[string]any{
								"text": redact.String(block.Thinking),
							})
						}
					}
				case "tool_use":
					norm := adapters.NormalizeClaudeToolUse(block.ID, block.Name, block.Input)
					s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeToolCall, norm)
				}
			}
		}

	case "error":
		s.mu.Lock()
		s.streamedText = false
		s.streamedThinking = false
		s.inTurn = false
		s.interrupted = false
		s.mu.Unlock()
		if s.cb.OnTurnFinished != nil {
			s.cb.OnTurnFinished()
		}
		if s.cb.Emit != nil {
			errMsg := extractClaudeErrorMessage(msg.Raw)
			if !isRateLimit {
				s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeError, map[string]any{
					"message": errMsg,
				})
			}
			reason := "error"
			if isRateLimit {
				reason = "rate_limit"
			}
			s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeStatus, map[string]any{
				"status": "failed",
				"turn":   "failed",
				"reason": reason,
				"error":  errMsg,
			})
		}

	case "result":
		s.mu.Lock()
		s.streamedText = false
		s.streamedThinking = false
		s.inTurn = false
		s.interrupted = false
		s.mu.Unlock()
		if s.cb.OnTurnFinished != nil {
			s.cb.OnTurnFinished()
		}
		if s.cb.Emit != nil {
			if len(env.Usage) > 0 {
				var usagePayload any = json.RawMessage(env.Usage)
				var usageMap map[string]any
				if json.Unmarshal(env.Usage, &usageMap) == nil && usageMap != nil {
					if env.TotalCostUSD != nil {
						usageMap["total_cost_usd"] = *env.TotalCostUSD
					}
					if env.DurationMS != nil {
						usageMap["duration_ms"] = *env.DurationMS
					}
					if len(env.ModelUsage) > 0 {
						usageMap["modelUsage"] = env.ModelUsage
					}
					usagePayload = usageMap
				}
				s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeUsage, usagePayload)
			}
			if env.IsError {
				redacted := redact.String(env.Result)
				if !isRateLimit {
					s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeError, map[string]any{
						"message": redacted,
					})
				}
				reason := "error"
				if isRateLimit {
					reason = "rate_limit"
				}
				s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeStatus, map[string]any{
					"status": "failed",
					"turn":   "failed",
					"reason": reason,
					"error":  redacted,
				})
			} else {
				s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeStatus, map[string]any{
					"status": "idle",
					"turn":   "completed",
				})
			}
		}
	}
}

func (s *claudeSession) handleControlRequest(requestID string, rawReq json.RawMessage) {
	var req struct {
		Subtype  string          `json:"subtype"`
		ToolName string          `json:"tool_name"`
		Input    json.RawMessage `json:"input"`
	}
	_ = json.Unmarshal(rawReq, &req)

	// Preserve original input object verbatim for updatedInput (critical Spike 3 finding!)
	var inputObj any = map[string]any{}
	if len(req.Input) > 0 {
		_ = json.Unmarshal(req.Input, &inputObj)
	}

	cmdText := ""
	targetPath := ""
	if m, ok := inputObj.(map[string]any); ok {
		if v, ok := m["command"].(string); ok {
			cmdText = v
		}
		for _, k := range []string{"file_path", "path", "target_file"} {
			if v, ok := m[k].(string); ok && v != "" {
				targetPath = v
				break
			}
		}
	}

	sendAllowWith := func(updated any) {
		s.mu.Lock()
		proc := s.proc
		s.mu.Unlock()
		if proc == nil {
			return
		}
		_ = proc.SendRaw(map[string]any{
			"type": "control_response",
			"response": map[string]any{
				"subtype":    "success",
				"request_id": requestID,
				"response": map[string]any{
					"behavior":     "allow",
					"updatedInput": updated,
				},
			},
		})
	}

	sendAllow := func() {
		sendAllowWith(inputObj)
	}

	sendDeny := func(reason string) {
		if reason == "" {
			reason = "Denied by user policy"
		}
		s.mu.Lock()
		proc := s.proc
		s.mu.Unlock()
		if proc == nil {
			return
		}
		_ = proc.SendRaw(map[string]any{
			"type": "control_response",
			"response": map[string]any{
				"subtype":    "success",
				"request_id": requestID,
				"response": map[string]any{
					"behavior": "deny",
					"message":  reason,
				},
			},
		})
	}

	s.mu.Lock()
	level := s.permLevel
	s.mu.Unlock()

	isQuestionTool := strings.EqualFold(strings.TrimSpace(req.ToolName), "AskUserQuestion")
	category := "tool_permission"
	if isQuestionTool {
		category = "user_question"
	}

	if !isQuestionTool && s.cb.EvaluatePolicy != nil {
		pol := s.cb.EvaluatePolicy(level, s.params.WorktreePath, s.params.SafeCommands, req.ToolName, cmdText, targetPath)
		switch pol.Action {
		case "allow":
			sendAllow()
			return
		case "deny":
			if s.cb.Emit != nil {
				s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeError, map[string]any{
					"blocked":  true,
					"category": pol.Category,
					"message":  pol.Reason,
					"command":  redact.String(cmdText),
				})
			}
			sendDeny(pol.Reason)
			return
		}
		if pol.Category == "user_question" {
			isQuestionTool = true
			category = "user_question"
		} else if c := strings.TrimSpace(pol.Category); c != "" && c != "write_or_exec" {
			category = c
		}
	}

	if s.cb.RequestApproval == nil {
		sendDeny("No approval handler registered")
		return
	}

	title := fmt.Sprintf("Claude Code 请求调用 %s", req.ToolName)
	if isQuestionTool {
		title = "Claude Code 请求你确认问题"
	}

	res, err := s.cb.RequestApproval(s.ctx, adapters.ApprovalRequest{
		RPCRequestID: requestID,
		Category:     category,
		Title:        title,
		CommandText:  redact.String(cmdText),
		FilePath:     targetPath,
		RawInput:     inputObj,
	})
	if err != nil || res.Decision != protocol.ApprovalDecisionKindAllowOnce {
		sendDeny(res.Note)
		return
	}
	if isQuestionTool {
		sendAllowWith(buildClaudeQuestionUpdatedInput(inputObj, res.Note))
		return
	}
	sendAllow()
}

func buildClaudeQuestionUpdatedInput(inputObj any, note string) any {
	orig, ok := inputObj.(map[string]any)
	if !ok || orig == nil {
		return inputObj
	}
	cloned := make(map[string]any, len(orig)+1)
	for k, v := range orig {
		cloned[k] = v
	}

	trimmed := strings.TrimSpace(note)
	if trimmed == "" {
		return cloned
	}

	var structured struct {
		Answers        map[string]string `json:"answers"`
		AnswersByIndex []struct {
			Question string   `json:"question"`
			Answers  []string `json:"answers"`
		} `json:"answersByIndex"`
		Summary string `json:"summary"`
	}
	if err := json.Unmarshal([]byte(trimmed), &structured); err == nil {
		ansMap := map[string]string{}
		for q, a := range structured.Answers {
			if strings.TrimSpace(q) != "" && strings.TrimSpace(a) != "" {
				ansMap[q] = a
			}
		}
		for _, item := range structured.AnswersByIndex {
			if strings.TrimSpace(item.Question) != "" && len(item.Answers) > 0 {
				if _, exists := ansMap[item.Question]; !exists {
					ansMap[item.Question] = strings.Join(item.Answers, "、")
				}
			}
		}
		if len(ansMap) > 0 {
			cloned["answers"] = ansMap
			return cloned
		}
		if strings.TrimSpace(structured.Summary) != "" {
			trimmed = strings.TrimSpace(structured.Summary)
		}
	}

	// Plain-text fallback: map every question prompt in inputObj["questions"] to the user's answer text.
	ansMap := map[string]string{}
	if qs, ok := cloned["questions"].([]any); ok {
		for _, rawQ := range qs {
			if qm, ok := rawQ.(map[string]any); ok {
				if qText, ok := qm["question"].(string); ok && strings.TrimSpace(qText) != "" {
					ansMap[qText] = trimmed
				}
			}
		}
	}
	if len(ansMap) > 0 {
		cloned["answers"] = ansMap
	}
	return cloned
}

func (s *claudeSession) respawnForModelLocked() error {
	if s.sessionID == "" || s.bin == "" {
		return nil
	}
	oldProc := s.proc
	oldLaunch := s.launch
	oldMCPCleanup := s.mcpCleanup

	nextLaunch, err := channels.PrepareLaunch(protocol.HarnessKindClaude, s.model, s.params.Channel)
	if err != nil {
		return err
	}
	if nextLaunch.EffectiveModel != "" {
		s.model = nextLaunch.EffectiveModel
	}

	mcpPath, nextMCPCleanup, mcpErr := prepareClaudeMCPConfig(s.params.MCP, s.params.ExtraMCPs)
	if mcpErr != nil {
		_ = nextLaunch.Close()
		return mcpErr
	}

	args := []string{
		"-p",
		"--verbose",
		"--input-format", "stream-json",
		"--output-format", "stream-json",
		"--include-partial-messages",
		"--permission-prompt-tool", "stdio",
		"--permission-mode", mapPermissionMode(s.permLevel),
		"--model", s.model,
	}
	if mcpPath != "" {
		args = append(args, "--mcp-config", mcpPath)
	}
	args = append(args, nextLaunch.ExtraArgs...)
	args = append(args, "--resume", s.sessionID)

	nextProc, err := rpc.StartWithEnv(s.ctx, s.params.WorktreePath, nextLaunch.Env, s.bin, args...)
	if err != nil {
		if nextMCPCleanup != nil {
			nextMCPCleanup()
		}
		_ = nextLaunch.Close()
		return err
	}
	nextProc.SetLineHandler(s.handleLine)
	s.proc = nextProc
	s.launch = nextLaunch
	s.mcpCleanup = nextMCPCleanup
	s.reloadOnNextTurn = false
	s.streamedText = false
	s.streamedThinking = false
	go s.watchProcessExit(nextProc)
	if oldProc != nil {
		go func() {
			_ = oldProc.Close()
			if oldMCPCleanup != nil {
				oldMCPCleanup()
			}
			if oldLaunch != nil {
				_ = oldLaunch.Close()
			}
		}()
	} else {
		if oldMCPCleanup != nil {
			oldMCPCleanup()
		}
		if oldLaunch != nil {
			_ = oldLaunch.Close()
		}
	}
	return nil
}

func (s *claudeSession) Send(_ context.Context, prompt string, files []adapters.StagedFile) error {
	s.mu.Lock()
	if s.reloadOnNextTurn && s.sessionID != "" {
		if err := s.respawnForModelLocked(); err != nil {
			s.mu.Unlock()
			return fmt.Errorf("claude reload with model %s: %w", s.model, err)
		}
	}
	proc := s.proc
	if proc == nil {
		s.mu.Unlock()
		return fmt.Errorf("claude process is not running")
	}
	select {
	case <-proc.Done():
		s.mu.Unlock()
		return fmt.Errorf("claude process already exited")
	default:
	}
	s.inTurn = true
	s.interrupted = false
	s.streamedText = false
	s.streamedThinking = false
	s.mu.Unlock()

	if s.cb.OnTurnStarted != nil {
		s.cb.OnTurnStarted()
	}
	for _, f := range files {
		prompt = fmt.Sprintf("%s\n\n[Attached file: %s]", prompt, f.Path)
	}
	if err := proc.SendRaw(map[string]any{
		"type": "user",
		"message": map[string]any{
			"role": "user",
			"content": []map[string]any{
				{"type": "text", "text": prompt},
			},
		},
	}); err != nil {
		s.mu.Lock()
		wasInTurn := s.inTurn
		s.inTurn = false
		s.mu.Unlock()
		if wasInTurn && s.cb.OnTurnFinished != nil {
			s.cb.OnTurnFinished()
		}
		return err
	}
	return nil
}

func (s *claudeSession) Interrupt(_ context.Context) error {
	s.mu.Lock()
	s.interrupted = true
	proc := s.proc
	s.mu.Unlock()
	if proc == nil {
		return nil
	}
	// Send control interrupt request and gracefully fall back if unsupported
	_ = proc.SendRaw(map[string]any{
		"type":       "control_request",
		"request_id": fmt.Sprintf("int_%d", time.Now().UnixNano()),
		"request":    map[string]any{"subtype": "interrupt"},
	})
	return nil
}

func (s *claudeSession) SetModel(model, effort string) error {
	return s.SetModelWithChannel(model, effort, s.params.Channel)
}

func (s *claudeSession) SetModelWithChannel(model, effort string, ch *protocol.RuntimeChannelConfig) error {
	s.mu.Lock()
	prevChID := ""
	if s.params.Channel != nil {
		prevChID = s.params.Channel.ChannelId
	}
	nextChID := ""
	if ch != nil {
		nextChID = ch.ChannelId
	}
	channelChanged := prevChID != nextChID
	s.params.Channel = ch
	if model != "" {
		norm := strings.TrimSpace(model)
		if s.params.Channel == nil && strings.EqualFold(norm, "opus-5.5") {
			norm = "opus"
		}
		if norm != s.model || channelChanged {
			s.model = norm
			if s.sessionID != "" {
				s.reloadOnNextTurn = true
			}
		}
	} else if channelChanged && s.sessionID != "" {
		s.reloadOnNextTurn = true
	}
	if effort != "" {
		s.effort = effort
	}
	s.mu.Unlock()
	return nil
}

func (s *claudeSession) SetPermission(level protocol.PermissionLevel) error {
	s.mu.Lock()
	prevMode := mapPermissionMode(s.permLevel)
	nextMode := mapPermissionMode(level)
	s.permLevel = level
	if prevMode != nextMode && s.sessionID != "" {
		s.reloadOnNextTurn = true
	}
	s.mu.Unlock()
	return nil
}

func (s *claudeSession) ExternalThreadID() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.sessionID
}

func (s *claudeSession) Close() error {
	s.mu.Lock()
	s.closed = true
	s.inTurn = false
	s.interrupted = false
	proc := s.proc
	launch := s.launch
	mcpCleanup := s.mcpCleanup
	s.launch = nil
	s.mcpCleanup = nil
	s.mu.Unlock()
	var err error
	if proc != nil {
		err = proc.Close()
	}
	if mcpCleanup != nil {
		mcpCleanup()
	}
	if launch != nil {
		_ = launch.Close()
	}
	return err
}
