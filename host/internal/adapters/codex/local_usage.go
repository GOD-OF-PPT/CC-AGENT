package codex

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"cc-agent/host/internal/protocol"
)

type codexLocalStepUsage struct {
	Timestamp     time.Time
	SessionID     string
	BaseModel     string
	UncachedInput int64
	CacheWrite    int64
	CacheRead     int64
	Output        int64
	CostUSD       float64
}

type codexLocalRateLimitsCapture struct {
	SampledAt time.Time
	Raw       json.RawMessage
}

type cachedCodexSessionFile struct {
	Size     int64
	ModNano  int64
	Steps    []codexLocalStepUsage
	LatestRL *codexLocalRateLimitsCapture
}

var (
	codexLocalCacheMu sync.Mutex
	codexLocalCache   = make(map[string]cachedCodexSessionFile)
	codexUUIDRe       = regexp.MustCompile(`([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.jsonl$`)
)

const (
	maxCodexLocalCacheEntries    = 1024
	codexCustomChannelProviderID = "cc_ch"
)

func isCodexCustomChannelProvider(provider string) bool {
	return strings.EqualFold(strings.TrimSpace(provider), codexCustomChannelProviderID)
}

type rawCodexProviderFields struct {
	ModelProvider        string          `json:"model_provider"`
	ModelProviderCamel   string          `json:"modelProvider"`
	ModelProviderID      string          `json:"model_provider_id"`
	ModelProviderIDCamel string          `json:"modelProviderId"`
	Meta                 json.RawMessage `json:"meta"`
}

func (p rawCodexProviderFields) isCustomChannel() bool {
	if isCodexCustomChannelProvider(p.ModelProvider) ||
		isCodexCustomChannelProvider(p.ModelProviderCamel) ||
		isCodexCustomChannelProvider(p.ModelProviderID) ||
		isCodexCustomChannelProvider(p.ModelProviderIDCamel) {
		return true
	}
	metaTrimmed := bytes.TrimSpace(p.Meta)
	if len(metaTrimmed) > 2 && metaTrimmed[0] == '{' {
		var nested struct {
			ModelProvider        string `json:"model_provider"`
			ModelProviderCamel   string `json:"modelProvider"`
			ModelProviderID      string `json:"model_provider_id"`
			ModelProviderIDCamel string `json:"modelProviderId"`
		}
		if json.Unmarshal(metaTrimmed, &nested) == nil {
			return isCodexCustomChannelProvider(nested.ModelProvider) ||
				isCodexCustomChannelProvider(nested.ModelProviderCamel) ||
				isCodexCustomChannelProvider(nested.ModelProviderID) ||
				isCodexCustomChannelProvider(nested.ModelProviderIDCamel)
		}
	}
	return false
}

func round4Codex(v float64) float64 {
	return math.Round(v*10000) / 10000
}

func maxInt64Codex(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

func computeCodexTurnCostUSD(model string, uncachedIn, cacheWrite, cacheRead, output int64) float64 {
	m := strings.ToLower(strings.TrimSpace(model))
	var inP, cwP, crP, outP float64
	switch {
	case strings.Contains(m, "mini"):
		inP, cwP, crP, outP = 1.10, 1.10, 0.275, 4.40
	case strings.Contains(m, "o3-pro") || strings.Contains(m, "gpt-5-pro"):
		inP, cwP, crP, outP = 15.0, 15.0, 3.75, 60.0
	default:
		// Standard OpenAI Codex / GPT-5.x / GPT-6.x rates (10% cached input rate)
		inP, cwP, crP, outP = 2.50, 2.50, 0.25, 10.0
	}
	uncachedIn = maxInt64Codex(0, uncachedIn)
	cacheWrite = maxInt64Codex(0, cacheWrite)
	cacheRead = maxInt64Codex(0, cacheRead)
	output = maxInt64Codex(0, output)
	return (float64(uncachedIn)*inP +
		float64(cacheWrite)*cwP +
		float64(cacheRead)*crP +
		float64(output)*outP) / 1_000_000.0
}

func parseCodexTimestamp(raw string) (time.Time, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}, false
	}
	if ts, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return ts.UTC(), true
	}
	if ts, err := time.Parse(time.RFC3339, s); err == nil {
		return ts.UTC(), true
	}
	return time.Time{}, false
}

func fallbackCodexSessionIDFromPath(path string) string {
	base := filepath.Base(path)
	if m := codexUUIDRe.FindStringSubmatch(base); len(m) == 2 {
		return strings.ToLower(m[1])
	}
	return strings.ToLower(strings.TrimSuffix(base, filepath.Ext(base)))
}

func parseCodexSessionUsageFile(path string) ([]codexLocalStepUsage, *codexLocalRateLimitsCapture) {
	f, err := os.Open(path)
	if err != nil {
		return nil, nil
	}
	defer f.Close()

	type rawTokenUsage struct {
		InputTokens           int64 `json:"input_tokens"`
		CachedInputTokens     int64 `json:"cached_input_tokens"`
		CacheWriteInputTokens int64 `json:"cache_write_input_tokens"`
		OutputTokens          int64 `json:"output_tokens"`
		ReasoningOutputTokens int64 `json:"reasoning_output_tokens"`
		TotalTokens           int64 `json:"total_tokens"`
	}
	type rawTokenInfo struct {
		TotalTokenUsage *rawTokenUsage `json:"total_token_usage"`
		LastTokenUsage  *rawTokenUsage `json:"last_token_usage"`
	}
	type rawSessionMeta struct {
		ID            string `json:"id"`
		SessionID     string `json:"session_id"`
		ForkedFromID  string `json:"forked_from_id"`
		ForkedFromID2 string `json:"forkedFromId"`
		rawCodexProviderFields
	}
	type rawTurnContext struct {
		Model string `json:"model"`
		rawCodexProviderFields
	}
	type rawEventPayload struct {
		Type       string          `json:"type"`
		Info       *rawTokenInfo   `json:"info"`
		RateLimits json.RawMessage `json:"rate_limits"`
	}
	type rawEnvelope struct {
		Timestamp string          `json:"timestamp"`
		Type      string          `json:"type"`
		Payload   json.RawMessage `json:"payload"`
	}

	sessionID := fallbackCodexSessionIDFromPath(path)
	currentModel := "gpt-5.4"
	isForkedChild := false
	seenFirstTokenEvent := false
	var maxSeenTotal int64
	var steps []codexLocalStepUsage
	var latestRL *codexLocalRateLimitsCapture

	br := bufio.NewReaderSize(f, 256*1024)
	for {
		line, rerr := br.ReadBytes('\n')
		if len(line) > 0 {
			hasMeta := bytes.Contains(line, []byte(`"session_meta"`))
			hasTurn := bytes.Contains(line, []byte(`"turn_context"`))
			hasTok := bytes.Contains(line, []byte(`"token_count"`))
			if hasMeta || hasTurn || hasTok {
				trimmed := bytes.TrimSpace(line)
				if len(trimmed) > 2 && trimmed[0] == '{' {
					var env rawEnvelope
					if json.Unmarshal(trimmed, &env) == nil {
						switch env.Type {
						case "session_meta":
							var meta rawSessionMeta
							if json.Unmarshal(env.Payload, &meta) == nil {
								if meta.isCustomChannel() {
									return nil, nil
								}
								if sid := strings.TrimSpace(meta.ID); sid != "" {
									sessionID = strings.ToLower(sid)
								} else if sid := strings.TrimSpace(meta.SessionID); sid != "" {
									sessionID = strings.ToLower(sid)
								}
								if strings.TrimSpace(meta.ForkedFromID) != "" || strings.TrimSpace(meta.ForkedFromID2) != "" {
									isForkedChild = true
								}
							} else {
								var prov rawCodexProviderFields
								if json.Unmarshal(env.Payload, &prov) == nil && prov.isCustomChannel() {
									return nil, nil
								}
							}
						case "turn_context":
							var tc rawTurnContext
							if json.Unmarshal(env.Payload, &tc) == nil {
								if tc.isCustomChannel() {
									return nil, nil
								}
								if m := strings.TrimSpace(tc.Model); m != "" {
									currentModel = m
								}
							} else {
								var prov rawCodexProviderFields
								if json.Unmarshal(env.Payload, &prov) == nil && prov.isCustomChannel() {
									return nil, nil
								}
							}
						case "event_msg":
							if !hasTok {
								break
							}
							var ep rawEventPayload
							if json.Unmarshal(env.Payload, &ep) != nil || ep.Type != "token_count" {
								break
							}
							ts, hasTS := parseCodexTimestamp(env.Timestamp)
							if !hasTS {
								break
							}
							rlTrimmed := bytes.TrimSpace(ep.RateLimits)
							if len(rlTrimmed) > 2 && !bytes.Equal(rlTrimmed, []byte("null")) {
								if latestRL == nil || !ts.Before(latestRL.SampledAt) {
									wrapped, merr := json.Marshal(map[string]json.RawMessage{
										"rate_limits": rlTrimmed,
									})
									if merr == nil {
										latestRL = &codexLocalRateLimitsCapture{
											SampledAt: ts,
											Raw:       wrapped,
										}
									}
								}
							}

							if ep.Info == nil {
								break
							}
							var curTotal int64
							if ep.Info.TotalTokenUsage != nil && ep.Info.TotalTokenUsage.TotalTokens > 0 {
								curTotal = ep.Info.TotalTokenUsage.TotalTokens
							}

							var deltaCap int64
							if isForkedChild && !seenFirstTokenEvent {
								seenFirstTokenEvent = true
								if curTotal > 0 {
									maxSeenTotal = curTotal
								}
								// Forked child sessions start with copied parent cumulative totals.
								// Only count last_token_usage if it is strictly smaller than the copied total.
								if ep.Info.LastTokenUsage == nil || ep.Info.LastTokenUsage.TotalTokens <= 0 ||
									(curTotal > 0 && ep.Info.LastTokenUsage.TotalTokens >= curTotal) {
									break
								}
							} else {
								seenFirstTokenEvent = true
								if curTotal > 0 {
									// CodexBar #1062 & #2037 containment:
									// Drop duplicate re-emitted snapshots (curTotal == maxSeenTotal) and
									// interleaved smaller sub-agent lineages (curTotal < maxSeenTotal).
									if curTotal <= maxSeenTotal {
										break
									}
									if maxSeenTotal > 0 {
										deltaCap = curTotal - maxSeenTotal
									} else {
										deltaCap = curTotal
									}
									maxSeenTotal = curTotal
								}
							}

							last := ep.Info.LastTokenUsage
							if last == nil {
								break
							}
							// In Codex last_token_usage, input_tokens includes cached_input_tokens
							// (input_tokens + output_tokens == total_tokens).
							rawIn := maxInt64Codex(0, last.InputTokens)
							cacheRead := maxInt64Codex(0, last.CachedInputTokens)
							cacheWrite := maxInt64Codex(0, last.CacheWriteInputTokens)
							uncachedIn := maxInt64Codex(0, rawIn-cacheRead-cacheWrite)
							outTok := maxInt64Codex(0, last.OutputTokens)
							if last.TotalTokens > rawIn+outTok {
								outTok = last.TotalTokens - rawIn
							}
							stepTotal := uncachedIn + cacheWrite + cacheRead + outTok
							if stepTotal <= 0 {
								break
							}
							// Containment cap: prevent a corrupted/replayed last_token_usage from exceeding deltaCap
							if deltaCap > 0 && stepTotal > deltaCap*2 {
								scale := float64(deltaCap) / float64(stepTotal)
								uncachedIn = int64(math.Round(float64(uncachedIn) * scale))
								cacheWrite = int64(math.Round(float64(cacheWrite) * scale))
								cacheRead = int64(math.Round(float64(cacheRead) * scale))
								outTok = int64(math.Round(float64(outTok) * scale))
								stepTotal = uncachedIn + cacheWrite + cacheRead + outTok
								if stepTotal <= 0 {
									break
								}
							}

							costUSD := computeCodexTurnCostUSD(currentModel, uncachedIn, cacheWrite, cacheRead, outTok)
							steps = append(steps, codexLocalStepUsage{
								Timestamp:     ts,
								SessionID:     sessionID,
								BaseModel:     currentModel,
								UncachedInput: uncachedIn,
								CacheWrite:    cacheWrite,
								CacheRead:     cacheRead,
								Output:        outTok,
								CostUSD:       costUSD,
							})
						}
					}
				}
			}
		}
		if rerr != nil {
			break
		}
	}

	return steps, latestRL
}

func scanCodexLocalSessions(codexHome string, now time.Time) ([]codexLocalStepUsage, *codexLocalRateLimitsCapture, bool) {
	if strings.TrimSpace(codexHome) == "" {
		return nil, nil, false
	}
	sessionsDir := filepath.Join(codexHome, "sessions")
	st, err := os.Stat(sessionsDir)
	if err != nil || !st.IsDir() {
		return nil, nil, false
	}

	cutoffWalk := now.UTC().Add(-8 * 24 * time.Hour)
	var allSteps []codexLocalStepUsage
	var freshestRL *codexLocalRateLimitsCapture

	_ = filepath.WalkDir(sessionsDir, func(p string, d fs.DirEntry, werr error) error {
		if werr != nil || d.IsDir() || !strings.HasSuffix(strings.ToLower(d.Name()), ".jsonl") {
			return nil
		}
		info, ierr := d.Info()
		if ierr != nil || info.ModTime().UTC().Before(cutoffWalk) {
			return nil
		}
		sz := info.Size()
		modNano := info.ModTime().UnixNano()

		codexLocalCacheMu.Lock()
		cached, hit := codexLocalCache[p]
		codexLocalCacheMu.Unlock()

		if !hit || cached.Size != sz || cached.ModNano != modNano {
			steps, rl := parseCodexSessionUsageFile(p)
			cached = cachedCodexSessionFile{
				Size:     sz,
				ModNano:  modNano,
				Steps:    steps,
				LatestRL: rl,
			}
			codexLocalCacheMu.Lock()
			if len(codexLocalCache) > maxCodexLocalCacheEntries {
				clear(codexLocalCache)
			}
			codexLocalCache[p] = cached
			codexLocalCacheMu.Unlock()
		}

		if len(cached.Steps) > 0 {
			allSteps = append(allSteps, cached.Steps...)
		}
		if cached.LatestRL != nil {
			if freshestRL == nil || cached.LatestRL.SampledAt.After(freshestRL.SampledAt) {
				freshestRL = cached.LatestRL
			}
		}
		return nil
	})

	return allSteps, freshestRL, true
}

func aggregateCodexLocalWindow(steps []codexLocalStepUsage, startUTC, endUTC time.Time, includeModels bool) map[string]any {
	type convAgg struct {
		ID            string
		Turns         int
		UncachedInput int64
		CacheWrite    int64
		CacheRead     int64
		Output        int64
		CostUSD       float64
	}
	type modelAgg struct {
		Turns   int
		Output  int64
		Total   int64
		CostUSD float64
	}

	var (
		turns      int
		uncachedIn int64
		cacheWrite int64
		cacheRead  int64
		output     int64
		costUSD    float64
	)
	byConv := make(map[string]*convAgg)
	byModel := make(map[string]*modelAgg)

	for _, s := range steps {
		if s.Timestamp.Before(startUTC) || s.Timestamp.After(endUTC) {
			continue
		}
		turns++
		uncachedIn += s.UncachedInput
		cacheWrite += s.CacheWrite
		cacheRead += s.CacheRead
		output += s.Output
		costUSD += s.CostUSD

		ca, ok := byConv[s.SessionID]
		if !ok {
			ca = &convAgg{ID: s.SessionID}
			byConv[s.SessionID] = ca
		}
		ca.Turns++
		ca.UncachedInput += s.UncachedInput
		ca.CacheWrite += s.CacheWrite
		ca.CacheRead += s.CacheRead
		ca.Output += s.Output
		ca.CostUSD += s.CostUSD

		if includeModels {
			ma, mok := byModel[s.BaseModel]
			if !mok {
				ma = &modelAgg{}
				byModel[s.BaseModel] = ma
			}
			ma.Turns++
			ma.Output += s.Output
			ma.Total += s.UncachedInput + s.CacheWrite + s.CacheRead + s.Output
			ma.CostUSD += s.CostUSD
		}
	}

	convList := make([]*convAgg, 0, len(byConv))
	for _, c := range byConv {
		convList = append(convList, c)
	}
	sort.Slice(convList, func(i, j int) bool {
		if convList[i].CostUSD != convList[j].CostUSD {
			return convList[i].CostUSD > convList[j].CostUSD
		}
		return convList[i].ID < convList[j].ID
	})

	convMap := make(map[string]any, min(len(convList), 97))
	var rest convAgg
	for i, c := range convList {
		if i < 96 {
			convMap[c.ID] = map[string]any{
				"turns":               c.Turns,
				"uncachedInputTokens": c.UncachedInput,
				"cacheWriteTokens":    c.CacheWrite,
				"cacheReadTokens":     c.CacheRead,
				"outputTokens":        c.Output,
				"totalTokens":         c.UncachedInput + c.CacheWrite + c.CacheRead + c.Output,
				"equivalentCostUsd":   round4Codex(c.CostUSD),
			}
		} else {
			rest.Turns += c.Turns
			rest.UncachedInput += c.UncachedInput
			rest.CacheWrite += c.CacheWrite
			rest.CacheRead += c.CacheRead
			rest.Output += c.Output
			rest.CostUSD += c.CostUSD
		}
	}
	if rest.Turns > 0 {
		convMap["__rest__"] = map[string]any{
			"turns":               rest.Turns,
			"uncachedInputTokens": rest.UncachedInput,
			"cacheWriteTokens":    rest.CacheWrite,
			"cacheReadTokens":     rest.CacheRead,
			"outputTokens":        rest.Output,
			"totalTokens":         rest.UncachedInput + rest.CacheWrite + rest.CacheRead + rest.Output,
			"equivalentCostUsd":   round4Codex(rest.CostUSD),
		}
	}

	out := map[string]any{
		"turns":               turns,
		"uncachedInputTokens": uncachedIn,
		"cacheWriteTokens":    cacheWrite,
		"cacheReadTokens":     cacheRead,
		"outputTokens":        output,
		"totalTokens":         uncachedIn + cacheWrite + cacheRead + output,
		"equivalentCostUsd":   round4Codex(costUSD),
		"byConv":              convMap,
	}
	if includeModels && len(byModel) > 0 {
		mOut := make(map[string]any, len(byModel))
		for mName, ma := range byModel {
			mOut[mName] = map[string]any{
				"turns":             ma.Turns,
				"outputTokens":      ma.Output,
				"totalTokens":       ma.Total,
				"equivalentCostUsd": round4Codex(ma.CostUSD),
			}
		}
		out["byModel"] = mOut
	}
	return out
}

func enrichCodexQuotasWithLocalUsage(items []protocol.QuotaSnapshotItem, steps []codexLocalStepUsage, scanned bool, now time.Time) []protocol.QuotaSnapshotItem {
	if !scanned || len(items) == 0 {
		return items
	}
	nowUTC := now.UTC()
	endUTC := nowUTC.Add(60 * time.Second)

	for i := range items {
		var detail map[string]any
		if len(items[i].Detail) > 0 {
			_ = json.Unmarshal(items[i].Detail, &detail)
		}
		if detail == nil {
			detail = make(map[string]any)
		}

		winMins := 0.0
		if v, ok := detail["windowDurationMins"].(float64); ok {
			winMins = v
		}
		isWeeklyPrimary := winMins >= 7200

		start5h := nowUTC.Add(-5 * time.Hour)
		if !isWeeklyPrimary {
			if rawR, ok := detail["primaryResetAt"].(string); ok && strings.TrimSpace(rawR) != "" {
				if ts, err := time.Parse(time.RFC3339, strings.TrimSpace(rawR)); err == nil && ts.After(nowUTC) {
					start5h = ts.UTC().Add(-5 * time.Hour)
				}
			}
		}

		start7d := nowUTC.Add(-7 * 24 * time.Hour)
		weeklyKey := "weeklyResetAt"
		if isWeeklyPrimary {
			weeklyKey = "primaryResetAt"
		}
		if rawW, ok := detail[weeklyKey].(string); ok && strings.TrimSpace(rawW) != "" {
			if ts, err := time.Parse(time.RFC3339, strings.TrimSpace(rawW)); err == nil && ts.After(nowUTC) {
				start7d = ts.UTC().Add(-7 * 24 * time.Hour)
			}
		}

		detail["localAppUsageScanned"] = true
		detail["localAppUsage5h"] = aggregateCodexLocalWindow(steps, start5h, endUTC, false)
		detail["localAppUsage7d"] = aggregateCodexLocalWindow(steps, start7d, endUTC, true)

		if raw, err := json.Marshal(detail); err == nil {
			items[i].Detail = raw
		}
	}
	return items
}

func buildCodexCustomProviderTranscriptSnapshot(rawRL json.RawMessage, sampledAt time.Time, customProv *codexCustomProviderMeta, localAcct *codexAccountMeta) []protocol.QuotaSnapshotItem {
	// Pass nil for localAcct so ~/.codex/auth.json personal account metadata does not overwrite
	// the custom gateway's planType (e.g. prolite).
	items := parseCodexRateLimitsWithAccount(rawRL, "local_transcript", nil)
	if len(items) == 0 || customProv == nil {
		return items
	}
	var detail map[string]any
	if len(items[0].Detail) > 0 {
		_ = json.Unmarshal(items[0].Detail, &detail)
	}
	if detail == nil {
		detail = make(map[string]any)
	}
	provMap := map[string]any{"id": customProv.ID}
	if customProv.Name != "" {
		provMap["name"] = customProv.Name
	}
	if customProv.BaseURLHost != "" {
		provMap["baseUrlHost"] = customProv.BaseURLHost
	}
	if customProv.WireAPI != "" {
		provMap["wireApi"] = customProv.WireAPI
	}
	detail["providerMode"] = "custom"
	detail["customProvider"] = provMap
	detail["sampledAt"] = sampledAt.UTC().Format(time.RFC3339)
	if localAcct != nil && (localAcct.Email != "" || localAcct.PlanType != "" || localAcct.AccountType != "") {
		localMap := map[string]any{}
		if localAcct.Email != "" {
			localMap["email"] = localAcct.Email
		}
		if localAcct.PlanType != "" {
			localMap["planType"] = localAcct.PlanType
		}
		if localAcct.AccountType != "" {
			localMap["accountType"] = localAcct.AccountType
		}
		if localAcct.WorkspaceName != "" {
			localMap["workspaceName"] = localAcct.WorkspaceName
		}
		detail["localChatgptAuth"] = localMap
	}
	if raw, err := json.Marshal(detail); err == nil {
		items[0].Detail = raw
	}
	return items
}
