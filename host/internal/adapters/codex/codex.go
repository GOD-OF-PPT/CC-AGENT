package codex

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"cc-agent/host/internal/adapters"
	"cc-agent/host/internal/channels"
	"cc-agent/host/internal/gitops"
	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/redact"
	"cc-agent/host/internal/rpc"
)

type Adapter struct{}

func New() *Adapter { return &Adapter{} }

func (a *Adapter) Kind() protocol.HarnessKind { return protocol.HarnessKindCodex }

func mapPermission(level protocol.PermissionLevel) (sandbox, approvalPolicy string) {
	switch level {
	case protocol.PermissionLevelReadOnly:
		return "read-only", "untrusted"
	case protocol.PermissionLevelApproveWrites:
		return "workspace-write", "untrusted"
	case protocol.PermissionLevelFullAuto:
		return "danger-full-access", "never"
	default:
		return "workspace-write", "on-request"
	}
}

// resolveGitCommonDir locates the shared main-repository `.git` directory when `worktreePath`
// is a linked Git worktree (`<worktree>/.git` file pointing to `<main>/.git/worktrees/<id>`).
// Adding this directory to `workspaceWrite.writableRoots` allows native `git add` / `git commit`
// inside linked worktrees without triggering Seatbelt/Landlock EPERM escalations.
func resolveGitCommonDir(worktreePath string) string {
	wt := strings.TrimSpace(worktreePath)
	if wt == "" {
		return ""
	}
	dotGit := filepath.Join(wt, ".git")
	st, err := os.Stat(dotGit)
	if err != nil || st.IsDir() || st.Size() <= 0 || st.Size() > 4096 {
		return ""
	}
	raw, err := os.ReadFile(dotGit)
	if err != nil {
		return ""
	}
	gitDir := ""
	for _, line := range strings.Split(string(raw), "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(strings.ToLower(trimmed), "gitdir:") {
			gitDir = strings.TrimSpace(trimmed[len("gitdir:"):])
			break
		}
	}
	if gitDir == "" {
		return ""
	}
	if !filepath.IsAbs(gitDir) {
		gitDir = filepath.Join(wt, gitDir)
	}
	gitDir = filepath.Clean(gitDir)

	commonDir := ""
	if commonRaw, cerr := os.ReadFile(filepath.Join(gitDir, "commondir")); cerr == nil {
		relCommon := strings.TrimSpace(string(commonRaw))
		if relCommon != "" {
			if filepath.IsAbs(relCommon) {
				commonDir = filepath.Clean(relCommon)
			} else {
				commonDir = filepath.Clean(filepath.Join(gitDir, relCommon))
			}
		}
	}
	if commonDir == "" {
		if strings.EqualFold(filepath.Base(filepath.Dir(gitDir)), "worktrees") {
			commonDir = filepath.Dir(filepath.Dir(gitDir))
		} else {
			commonDir = gitDir
		}
	}
	if cst, cerr := os.Stat(commonDir); cerr != nil || !cst.IsDir() {
		return ""
	}
	_, headErr := os.Stat(filepath.Join(commonDir, "HEAD"))
	_, objErr := os.Stat(filepath.Join(commonDir, "objects"))
	if headErr != nil && objErr != nil {
		return ""
	}
	if absCommon, aerr := filepath.Abs(commonDir); aerr == nil {
		return absCommon
	}
	return commonDir
}

func buildCodexTurnSandboxPolicy(level protocol.PermissionLevel, worktreePath string) map[string]any {
	switch level {
	case protocol.PermissionLevelFullAuto:
		return map[string]any{
			"type": "dangerFullAccess",
		}
	case protocol.PermissionLevelReadOnly:
		return map[string]any{
			"type":          "readOnly",
			"networkAccess": false,
		}
	default:
		var roots []string
		seen := make(map[string]bool, 2)
		addRoot := func(p string) {
			trimmed := strings.TrimSpace(p)
			if trimmed == "" {
				return
			}
			if abs, err := filepath.Abs(trimmed); err == nil {
				trimmed = abs
			}
			if !seen[trimmed] {
				seen[trimmed] = true
				roots = append(roots, trimmed)
			}
		}
		addRoot(worktreePath)
		if commonGit := resolveGitCommonDir(worktreePath); commonGit != "" {
			addRoot(commonGit)
		}
		if roots == nil {
			roots = []string{}
		}
		return map[string]any{
			"type":                "workspaceWrite",
			"writableRoots":       roots,
			"networkAccess":       false,
			"excludeTmpdirEnvVar": false,
			"excludeSlashTmp":     false,
		}
	}
}

func readCodexConfigDefaults() (model, effort string) {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return "", ""
	}
	raw, err := os.ReadFile(filepath.Join(home, ".codex", "config.toml"))
	if err != nil {
		return "", ""
	}
	inSection := false
	for _, line := range strings.Split(string(raw), "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if strings.HasPrefix(trimmed, "[") {
			inSection = true
			continue
		}
		if inSection {
			continue
		}
		parts := strings.SplitN(trimmed, "=", 2)
		if len(parts) != 2 {
			continue
		}
		k := strings.TrimSpace(parts[0])
		v := strings.TrimSpace(parts[1])
		if idx := strings.Index(v, " #"); idx >= 0 {
			v = strings.TrimSpace(v[:idx])
		}
		v = strings.Trim(v, `"'`)
		switch k {
		case "model":
			if model == "" {
				model = v
			}
		case "model_reasoning_effort":
			if effort == "" {
				effort = v
			}
		}
	}
	return model, effort
}

func readCodexModelsCache(defaultModel, defaultEffort string) ([]adapters.ModelInfo, error) {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return nil, err
	}
	raw, err := os.ReadFile(filepath.Join(home, ".codex", "models_cache.json"))
	if err != nil {
		return nil, err
	}
	var parsed struct {
		Models []struct {
			Slug                     string   `json:"slug"`
			ID                       string   `json:"id"`
			DisplayName              string   `json:"display_name"`
			Description              string   `json:"description"`
			Visibility               string   `json:"visibility"`
			DefaultReasoningLevel    string   `json:"default_reasoning_level"`
			SupportedReasoningLevels []any    `json:"supported_reasoning_levels"`
			InputModalities          []string `json:"input_modalities"`
		} `json:"models"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, err
	}
	out := make([]adapters.ModelInfo, 0, len(parsed.Models))
	for _, m := range parsed.Models {
		if strings.EqualFold(m.Visibility, "hide") {
			continue
		}
		id := strings.TrimSpace(m.Slug)
		if id == "" {
			id = strings.TrimSpace(m.ID)
		}
		if id == "" || strings.HasPrefix(id, "custom:") {
			continue
		}
		var efforts []string
		for _, item := range m.SupportedReasoningLevels {
			switch v := item.(type) {
			case string:
				if v != "" {
					efforts = append(efforts, v)
				}
			case map[string]any:
				if e, ok := v["effort"].(string); ok && e != "" {
					efforts = append(efforts, e)
				} else if e, ok := v["reasoningEffort"].(string); ok && e != "" {
					efforts = append(efforts, e)
				}
			}
		}
		supportsImg := false
		for _, mod := range m.InputModalities {
			if strings.EqualFold(mod, "image") {
				supportsImg = true
				break
			}
		}
		defEff := m.DefaultReasoningLevel
		isDef := defaultModel != "" && strings.EqualFold(id, defaultModel)
		if defaultEffort != "" && (isDef || containsEffort(efforts, defaultEffort)) {
			defEff = defaultEffort
		}
		out = append(out, adapters.ModelInfo{
			ID:                 id,
			DisplayName:        m.DisplayName,
			Provider:           "openai",
			Description:        m.Description,
			Efforts:            efforts,
			DefaultEffort:      defEff,
			SupportsImageInput: supportsImg,
			IsDefault:          isDef,
		})
	}
	if len(out) > 0 {
		hasDef := false
		for _, item := range out {
			if item.IsDefault {
				hasDef = true
				break
			}
		}
		if !hasDef {
			out[0].IsDefault = true
			if defaultEffort != "" {
				out[0].DefaultEffort = defaultEffort
			}
		}
	}
	return out, nil
}

func containsEffort(efforts []string, target string) bool {
	for _, e := range efforts {
		if strings.EqualFold(strings.TrimSpace(e), strings.TrimSpace(target)) {
			return true
		}
	}
	return false
}

func (a *Adapter) ListModels(ctx context.Context, cwd string) ([]adapters.ModelInfo, error) {
	bin, err := rpc.ResolveBinary("CC_BIN_CODEX", "codex")
	if err != nil {
		return nil, err
	}
	cfgModel, cfgEffort := readCodexConfigDefaults()
	pCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	proc, err := rpc.Start(pCtx, cwd, bin, "app-server")
	if err != nil {
		if cached, cerr := readCodexModelsCache(cfgModel, cfgEffort); cerr == nil && len(cached) > 0 {
			return cached, nil
		}
		return nil, err
	}
	defer func() { _ = proc.Close() }()

	if _, err := proc.Call(pCtx, "initialize", map[string]any{
		"clientInfo": map[string]any{"name": "cc-agent", "version": "0.2.0"},
	}); err != nil {
		if cached, cerr := readCodexModelsCache(cfgModel, cfgEffort); cerr == nil && len(cached) > 0 {
			return cached, nil
		}
		return nil, err
	}
	_ = proc.Notify("initialized", map[string]any{})

	// Prefer live `config/read` RPC (respects active profiles & overrides) when available,
	// falling back to local `~/.codex/config.toml` defaults. Use a short sub-timeout so
	// older Codex builds or mock CLIs that ignore `config/read` never stall `model/list`.
	cfgCtx, cfgCancel := context.WithTimeout(pCtx, 1500*time.Millisecond)
	if cfgResp, cfgErr := proc.Call(cfgCtx, "config/read", map[string]any{}); cfgErr == nil {
		var cfgOut struct {
			Config struct {
				Model                string `json:"model"`
				ModelReasoningEffort string `json:"model_reasoning_effort"`
			} `json:"config"`
		}
		if json.Unmarshal(cfgResp.Result, &cfgOut) == nil {
			if m := strings.TrimSpace(cfgOut.Config.Model); m != "" {
				cfgModel = m
			}
			if e := strings.TrimSpace(cfgOut.Config.ModelReasoningEffort); e != "" {
				cfgEffort = e
			}
		}
	}
	cfgCancel()

	type rawModelItem struct {
		ID                       string   `json:"id"`
		Model                    string   `json:"model"`
		DisplayName              string   `json:"displayName"`
		Description              string   `json:"description"`
		DefaultReasoningEffort   string   `json:"defaultReasoningEffort"`
		InputModalities          []string `json:"inputModalities"`
		SupportedReasoningEffort []struct {
			ReasoningEffort string `json:"reasoningEffort"`
			Effort          string `json:"effort"`
		} `json:"supportedReasoningEfforts"`
	}
	var allRaw []rawModelItem
	cursor := ""
	for page := 0; page < 3; page++ {
		reqParams := map[string]any{"limit": 100}
		if cursor != "" {
			reqParams["cursor"] = cursor
		}
		resp, err := proc.Call(pCtx, "model/list", reqParams)
		if err != nil {
			if page == 0 {
				if cached, cerr := readCodexModelsCache(cfgModel, cfgEffort); cerr == nil && len(cached) > 0 {
					return cached, nil
				}
				return nil, err
			}
			break
		}
		var parsed struct {
			Data       []rawModelItem `json:"data"`
			NextCursor string         `json:"nextCursor"`
		}
		_ = json.Unmarshal(resp.Result, &parsed)
		allRaw = append(allRaw, parsed.Data...)
		nextCur := strings.TrimSpace(parsed.NextCursor)
		if nextCur == "" || nextCur == cursor {
			break
		}
		cursor = nextCur
	}
	out := make([]adapters.ModelInfo, 0, len(allRaw))
	seen := make(map[string]bool, len(allRaw))
	hasDefault := false
	for _, m := range allRaw {
		id := strings.TrimSpace(m.ID)
		if id == "" {
			id = strings.TrimSpace(m.Model)
		}
		key := strings.ToLower(id)
		if id == "" || strings.HasPrefix(key, "custom:") || seen[key] {
			continue
		}
		seen[key] = true
		var efforts []string
		for _, e := range m.SupportedReasoningEffort {
			if e.ReasoningEffort != "" {
				efforts = append(efforts, e.ReasoningEffort)
			} else if e.Effort != "" {
				efforts = append(efforts, e.Effort)
			}
		}
		supportsImg := false
		for _, mod := range m.InputModalities {
			if strings.EqualFold(mod, "image") {
				supportsImg = true
				break
			}
		}
		defEff := m.DefaultReasoningEffort
		isDef := cfgModel != "" && strings.EqualFold(id, cfgModel)
		if isDef {
			hasDefault = true
		}
		// Apply the user's configured Codex model_reasoning_effort (e.g. "xhigh") to both the
		// default model and any other model supporting it so upstream "low" defaults in model/list
		// never override the user's configured thinking depth.
		if cfgEffort != "" && (isDef || containsEffort(efforts, cfgEffort)) {
			defEff = cfgEffort
		}
		out = append(out, adapters.ModelInfo{
			ID:                 id,
			DisplayName:        m.DisplayName,
			Provider:           "openai",
			Description:        m.Description,
			Efforts:            efforts,
			DefaultEffort:      defEff,
			SupportsImageInput: supportsImg,
			IsDefault:          isDef,
		})
	}
	// Merge any additional non-hidden models from local ~/.codex/models_cache.json so hosts
	// whose `model/list` returns a smaller curated subset still expose the complete catalog.
	if cached, cerr := readCodexModelsCache(cfgModel, cfgEffort); cerr == nil && len(cached) > 0 {
		for _, cm := range cached {
			key := strings.ToLower(strings.TrimSpace(cm.ID))
			if key == "" || seen[key] {
				continue
			}
			seen[key] = true
			if cm.IsDefault && hasDefault {
				cm.IsDefault = false
			} else if cm.IsDefault {
				hasDefault = true
			}
			out = append(out, cm)
		}
	}
	if !hasDefault && len(out) > 0 {
		out[0].IsDefault = true
		if cfgEffort != "" {
			out[0].DefaultEffort = cfgEffort
		}
	}
	return out, nil
}

type codexAccountMeta struct {
	Email                   string
	AccountType             string
	PlanType                string
	WorkspaceName           string
	AccountID               string
	UserID                  string
	SubscriptionActiveStart string
	SubscriptionActiveUntil string
}

type codexCustomProviderMeta struct {
	ID          string
	Name        string
	BaseURLHost string
	WireAPI     string
}

func resolveCodexHomeDir(hint string) string {
	if h := strings.TrimSpace(hint); h != "" {
		return h
	}
	if env := strings.TrimSpace(os.Getenv("CODEX_HOME")); env != "" {
		return env
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ""
	}
	return filepath.Join(home, ".codex")
}

// sanitizeProviderBaseHost extracts only scheme://host from a configured base_url
// so query parameters, path tokens, or embedded credentials can never leak.
func sanitizeProviderBaseHost(rawURL string) string {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return ""
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" {
		return ""
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	if scheme != "http" && scheme != "https" {
		return ""
	}
	return scheme + "://" + u.Host
}

func isOfficialOpenAIHost(sanitizedBaseHost string) bool {
	if sanitizedBaseHost == "" {
		return false
	}
	u, err := url.Parse(sanitizedBaseHost)
	if err != nil {
		return false
	}
	h := strings.ToLower(strings.TrimSpace(u.Hostname()))
	return h == "openai.com" || strings.HasSuffix(h, ".openai.com") ||
		h == "chatgpt.com" || strings.HasSuffix(h, ".chatgpt.com")
}

func parseCodexConfigReadCustomProvider(raw json.RawMessage) *codexCustomProviderMeta {
	if len(raw) == 0 {
		return nil
	}
	var resp struct {
		Config *struct {
			ModelProvider  string `json:"model_provider"`
			OpenAIBaseURL  string `json:"openai_base_url"`
			ModelProviders map[string]struct {
				Name    string `json:"name"`
				BaseURL string `json:"base_url"`
				WireAPI string `json:"wire_api"`
			} `json:"model_providers"`
		} `json:"config"`
	}
	if json.Unmarshal(raw, &resp) != nil || resp.Config == nil {
		return nil
	}
	mpID := strings.TrimSpace(resp.Config.ModelProvider)
	if mpID != "" && !strings.EqualFold(mpID, "openai") {
		out := &codexCustomProviderMeta{ID: mpID}
		if def, ok := resp.Config.ModelProviders[mpID]; ok {
			out.Name = strings.TrimSpace(def.Name)
			out.BaseURLHost = sanitizeProviderBaseHost(def.BaseURL)
			out.WireAPI = strings.TrimSpace(def.WireAPI)
		}
		if out.BaseURLHost == "" || !isOfficialOpenAIHost(out.BaseURLHost) {
			return out
		}
	}
	if oaiHost := sanitizeProviderBaseHost(resp.Config.OpenAIBaseURL); oaiHost != "" && !isOfficialOpenAIHost(oaiHost) {
		return &codexCustomProviderMeta{
			ID:          "openai",
			Name:        "Custom OpenAI Base URL",
			BaseURLHost: oaiHost,
		}
	}
	return nil
}

// readCodexConfigCustomProviderFromFile provides a lightweight, non-secret fallback
// parser for ~/.codex/config.toml when an older Codex CLI lacks `config/read`.
func readCodexConfigCustomProviderFromFile(configPath string) *codexCustomProviderMeta {
	raw, err := os.ReadFile(configPath)
	if err != nil || len(raw) == 0 {
		return nil
	}
	unquote := func(v string) string {
		v = strings.TrimSpace(v)
		if idx := strings.Index(v, " #"); idx >= 0 {
			v = strings.TrimSpace(v[:idx])
		}
		if len(v) >= 2 && ((v[0] == '"' && v[len(v)-1] == '"') || (v[0] == '\'' && v[len(v)-1] == '\'')) {
			return strings.TrimSpace(v[1 : len(v)-1])
		}
		return v
	}

	section := ""
	modelProvider := ""
	openAIBaseURL := ""
	providers := map[string]*codexCustomProviderMeta{}

	for _, rawLine := range strings.Split(string(raw), "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			section = strings.TrimSpace(line[1 : len(line)-1])
			continue
		}
		eq := strings.IndexByte(line, '=')
		if eq <= 0 {
			continue
		}
		key := strings.TrimSpace(line[:eq])
		val := unquote(line[eq+1:])
		if section == "" {
			switch key {
			case "model_provider":
				modelProvider = val
			case "openai_base_url":
				openAIBaseURL = val
			}
			continue
		}
		if strings.HasPrefix(section, "model_providers.") {
			pid := strings.TrimSpace(strings.TrimPrefix(section, "model_providers."))
			pid = strings.Trim(pid, `"'`)
			if pid == "" || strings.Contains(pid, ".") {
				continue
			}
			entry := providers[pid]
			if entry == nil {
				entry = &codexCustomProviderMeta{ID: pid}
				providers[pid] = entry
			}
			switch key {
			case "name":
				entry.Name = val
			case "base_url":
				entry.BaseURLHost = sanitizeProviderBaseHost(val)
			case "wire_api":
				entry.WireAPI = val
			}
		}
	}

	if modelProvider != "" && !strings.EqualFold(modelProvider, "openai") {
		entry := providers[modelProvider]
		if entry == nil {
			entry = &codexCustomProviderMeta{ID: modelProvider}
		}
		if entry.BaseURLHost == "" || !isOfficialOpenAIHost(entry.BaseURLHost) {
			return entry
		}
	}
	if oaiHost := sanitizeProviderBaseHost(openAIBaseURL); oaiHost != "" && !isOfficialOpenAIHost(oaiHost) {
		return &codexCustomProviderMeta{
			ID:          "openai",
			Name:        "Custom OpenAI Base URL",
			BaseURLHost: oaiHost,
		}
	}
	return nil
}

func buildCodexCustomProviderMetaSnapshot(customProv *codexCustomProviderMeta, localAcct *codexAccountMeta) []protocol.QuotaSnapshotItem {
	if customProv == nil {
		return nil
	}
	nowISO := time.Now().UTC().Format(time.RFC3339)
	provMap := map[string]any{
		"id": customProv.ID,
	}
	if customProv.Name != "" {
		provMap["name"] = customProv.Name
	}
	if customProv.BaseURLHost != "" {
		provMap["baseUrlHost"] = customProv.BaseURLHost
	}
	if customProv.WireAPI != "" {
		provMap["wireApi"] = customProv.WireAPI
	}
	detailMap := map[string]any{
		"providerMode":         "custom",
		"customProvider":       provMap,
		"accountMetaSampledAt": nowISO,
	}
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
		detailMap["localChatgptAuth"] = localMap
	}
	detailRaw, _ := json.Marshal(detailMap)
	return []protocol.QuotaSnapshotItem{
		{
			Harness:  protocol.HarnessKindCodex,
			ModelKey: "codex-account",
			Status:   protocol.QuotaStatusNormal,
			Source:   "provider_meta",
			Detail:   detailRaw,
		},
	}
}

func readLocalCodexAuthMeta(codexHomeHint string) *codexAccountMeta {
	codexHome := resolveCodexHomeDir(codexHomeHint)
	if codexHome == "" {
		return nil
	}
	return readCodexAuthMetaFromFile(filepath.Join(codexHome, "auth.json"))
}

// readCodexAuthMetaFromFile decodes ONLY non-secret display metadata (email, plan type,
// subscription validity timestamps, workspace/org name) from ~/.codex/auth.json.
// Raw OAuth tokens and API keys are never returned or transmitted.
func readCodexAuthMetaFromFile(authPath string) *codexAccountMeta {
	raw, err := os.ReadFile(authPath)
	if err != nil || len(raw) == 0 {
		return nil
	}
	var doc struct {
		AuthMode string `json:"auth_mode"`
		Tokens   *struct {
			IDToken   string `json:"id_token"`
			AccountID string `json:"account_id"`
		} `json:"tokens"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return nil
	}
	meta := &codexAccountMeta{
		AccountType: strings.TrimSpace(doc.AuthMode),
	}
	if doc.Tokens != nil {
		meta.AccountID = strings.TrimSpace(doc.Tokens.AccountID)
		if parts := strings.Split(strings.TrimSpace(doc.Tokens.IDToken), "."); len(parts) >= 2 {
			if payloadBytes, decErr := base64.RawURLEncoding.DecodeString(parts[1]); decErr == nil {
				var claims map[string]any
				if json.Unmarshal(payloadBytes, &claims) == nil {
					if email, ok := claims["email"].(string); ok && strings.TrimSpace(email) != "" {
						meta.Email = strings.TrimSpace(email)
					}
					if authClaim, ok := claims["https://api.openai.com/auth"].(map[string]any); ok {
						if pt, ok := authClaim["chatgpt_plan_type"].(string); ok && strings.TrimSpace(pt) != "" {
							meta.PlanType = strings.TrimSpace(pt)
						}
						if aid, ok := authClaim["chatgpt_account_id"].(string); ok && strings.TrimSpace(aid) != "" {
							meta.AccountID = strings.TrimSpace(aid)
						}
						if uid, ok := authClaim["chatgpt_user_id"].(string); ok && strings.TrimSpace(uid) != "" {
							meta.UserID = strings.TrimSpace(uid)
						} else if uid, ok := authClaim["user_id"].(string); ok && strings.TrimSpace(uid) != "" {
							meta.UserID = strings.TrimSpace(uid)
						}
						if s, ok := authClaim["chatgpt_subscription_active_start"].(string); ok && strings.TrimSpace(s) != "" {
							meta.SubscriptionActiveStart = strings.TrimSpace(s)
						}
						if u, ok := authClaim["chatgpt_subscription_active_until"].(string); ok && strings.TrimSpace(u) != "" {
							meta.SubscriptionActiveUntil = strings.TrimSpace(u)
						}
						if orgs, ok := authClaim["organizations"].([]any); ok {
							for _, entry := range orgs {
								orgMap, ok := entry.(map[string]any)
								if !ok {
									continue
								}
								title, _ := orgMap["title"].(string)
								title = strings.TrimSpace(title)
								isDef, _ := orgMap["is_default"].(bool)
								if title != "" && !strings.EqualFold(title, "Personal") && (isDef || meta.WorkspaceName == "") {
									meta.WorkspaceName = title
									if isDef {
										break
									}
								}
							}
						}
					}
				}
			}
		}
	}
	if meta.Email == "" && meta.AccountType == "" && meta.PlanType == "" && meta.SubscriptionActiveUntil == "" && meta.AccountID == "" {
		return nil
	}
	return meta
}

func parseCodexAccountRead(raw json.RawMessage) *codexAccountMeta {
	if len(raw) == 0 {
		return nil
	}
	var resp struct {
		Account *struct {
			Type          string `json:"type"`
			Email         string `json:"email"`
			PlanType      string `json:"planType"`
			WorkspaceName string `json:"workspaceName"`
		} `json:"account"`
		UserID           string `json:"userId"`
		WorkspaceRouting *struct {
			ChatgptAccountID string `json:"chatgptAccountId"`
		} `json:"workspaceRouting"`
	}
	if json.Unmarshal(raw, &resp) != nil {
		return nil
	}
	meta := &codexAccountMeta{
		UserID: strings.TrimSpace(resp.UserID),
	}
	if resp.Account != nil {
		meta.AccountType = strings.TrimSpace(resp.Account.Type)
		meta.Email = strings.TrimSpace(resp.Account.Email)
		meta.PlanType = strings.TrimSpace(resp.Account.PlanType)
		meta.WorkspaceName = strings.TrimSpace(resp.Account.WorkspaceName)
	}
	if resp.WorkspaceRouting != nil && strings.TrimSpace(resp.WorkspaceRouting.ChatgptAccountID) != "" {
		meta.AccountID = strings.TrimSpace(resp.WorkspaceRouting.ChatgptAccountID)
	}
	if meta.Email == "" && meta.AccountType == "" && meta.PlanType == "" && meta.WorkspaceName == "" && meta.AccountID == "" && meta.UserID == "" {
		return nil
	}
	return meta
}

func mergeCodexAccountMeta(primary, fallback *codexAccountMeta) *codexAccountMeta {
	if primary == nil && fallback == nil {
		return nil
	}
	out := &codexAccountMeta{}
	if fallback != nil {
		*out = *fallback
	}
	if primary != nil {
		if primary.Email != "" {
			out.Email = primary.Email
		}
		if primary.AccountType != "" {
			out.AccountType = primary.AccountType
		}
		if primary.PlanType != "" {
			out.PlanType = primary.PlanType
		}
		if primary.WorkspaceName != "" {
			out.WorkspaceName = primary.WorkspaceName
		}
		if primary.AccountID != "" {
			out.AccountID = primary.AccountID
		}
		if primary.UserID != "" {
			out.UserID = primary.UserID
		}
		if primary.SubscriptionActiveStart != "" {
			out.SubscriptionActiveStart = primary.SubscriptionActiveStart
		}
		if primary.SubscriptionActiveUntil != "" {
			out.SubscriptionActiveUntil = primary.SubscriptionActiveUntil
		}
	}
	return out
}

func (a *Adapter) PollQuota(ctx context.Context, cwd string) ([]protocol.QuotaSnapshotItem, error) {
	bin, err := rpc.ResolveBinary("CC_BIN_CODEX", "codex")
	if err != nil {
		return nil, err
	}
	pCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	proc, err := rpc.Start(pCtx, cwd, bin, "app-server")
	if err != nil {
		return nil, err
	}
	defer func() { _ = proc.Close() }()

	initResp, initErr := proc.Call(pCtx, "initialize", map[string]any{
		"clientInfo":   map[string]any{"name": "cc-agent", "version": "0.3.0"},
		"capabilities": map[string]any{"experimentalApi": true},
	})
	if initErr != nil {
		initResp, initErr = proc.Call(pCtx, "initialize", map[string]any{
			"clientInfo": map[string]any{"name": "cc-agent", "version": "0.2.0"},
		})
		if initErr != nil {
			return nil, initErr
		}
	}
	_ = proc.Notify("initialized", map[string]any{})

	codexHome := ""
	var initMeta struct {
		CodexHome string `json:"codexHome"`
	}
	if json.Unmarshal(initResp.Result, &initMeta) == nil {
		codexHome = strings.TrimSpace(initMeta.CodexHome)
	}
	resolvedCodexHome := resolveCodexHomeDir(codexHome)

	// Detect custom model_provider / non-OpenAI base_url before querying chatgpt.com/wham/usage.
	// Codex's `account/rateLimits/read` always queries chatgpt.com using ~/.codex/auth.json
	// even when turns route to a custom provider gateway; reporting that unrelated auth.json
	// account (often Free) would overwrite the real gateway Pro/ProLite rate limits.
	var customProv *codexCustomProviderMeta
	if cfgResp, cfgErr := proc.Call(pCtx, "config/read", map[string]any{}); cfgErr == nil {
		customProv = parseCodexConfigReadCustomProvider(cfgResp.Result)
	} else if resolvedCodexHome != "" {
		customProv = readCodexConfigCustomProviderFromFile(filepath.Join(resolvedCodexHome, "config.toml"))
	}

	// Best-effort account metadata lookup on the same app-server process (~5ms);
	// bound with a short sub-timeout so older CLIs that ignore unknown methods never starve rateLimits/read.
	var rpcAcct *codexAccountMeta
	acctCtx, acctCancel := context.WithTimeout(pCtx, 2500*time.Millisecond)
	if acctResp, acctErr := proc.Call(acctCtx, "account/read", map[string]any{"refreshToken": false}); acctErr == nil {
		rpcAcct = parseCodexAccountRead(acctResp.Result)
	}
	acctCancel()
	acctMeta := mergeCodexAccountMeta(rpcAcct, readLocalCodexAuthMeta(resolvedCodexHome))

	scanHome := resolvedCodexHome
	if scanHome == "" {
		if envHome := strings.TrimSpace(os.Getenv("CC_SCAN_HOME")); envHome != "" {
			scanHome = filepath.Join(envHome, ".codex")
		}
	}
	nowUTC := time.Now().UTC()
	localSteps, latestLocalRL, localScanned := scanCodexLocalSessions(scanHome, nowUTC)

	if customProv != nil {
		if latestLocalRL != nil && nowUTC.Sub(latestLocalRL.SampledAt) <= 7*24*time.Hour {
			if items := buildCodexCustomProviderTranscriptSnapshot(latestLocalRL.Raw, latestLocalRL.SampledAt, customProv, acctMeta); len(items) > 0 {
				return enrichCodexQuotasWithLocalUsage(items, localSteps, localScanned, nowUTC), nil
			}
		}
		return buildCodexCustomProviderMetaSnapshot(customProv, acctMeta), nil
	}

	resp, err := proc.Call(pCtx, "account/rateLimits/read", map[string]any{
		"excludeResetCreditDetails": false,
	})
	if err != nil {
		resp, err = proc.Call(pCtx, "account/rateLimits/read", map[string]any{})
		if err != nil {
			return nil, err
		}
	}
	items := parseCodexRateLimitsWithAccount(resp.Result, "active_rpc", acctMeta)
	return enrichCodexQuotasWithLocalUsage(items, localSteps, localScanned, nowUTC), nil
}

func parseCodexRateLimits(raw json.RawMessage, source string) []protocol.QuotaSnapshotItem {
	return parseCodexRateLimitsWithAccount(raw, source, nil)
}

func parseCodexRateLimitsWithAccount(raw json.RawMessage, source string, acct *codexAccountMeta) []protocol.QuotaSnapshotItem {
	type rawRateWindow struct {
		UsedPercent        *float64 `json:"usedPercent"`
		UsedPercentSnake   *float64 `json:"used_percent"`
		ResetsAt           int64    `json:"resetsAt"`
		ResetsAtSnake      int64    `json:"resets_at"`
		WindowDurationMins int64    `json:"windowDurationMins"`
		WindowMinutesSnake int64    `json:"window_minutes"`
	}
	type rawCredits struct {
		HasCredits      *bool   `json:"hasCredits"`
		HasCreditsSnake *bool   `json:"has_credits"`
		Unlimited       *bool   `json:"unlimited"`
		Balance         *string `json:"balance"`
	}
	type rawIndividualLimit struct {
		Limit                 string   `json:"limit"`
		Used                  string   `json:"used"`
		RemainingPercent      *float64 `json:"remainingPercent"`
		RemainingPercentSnake *float64 `json:"remaining_percent"`
		ResetsAt              int64    `json:"resetsAt"`
		ResetsAtSnake         int64    `json:"resets_at"`
	}
	type rawResetCredit struct {
		ID             string `json:"id"`
		ResetType      string `json:"resetType"`
		ResetTypeSnake string `json:"reset_type"`
		Status         string `json:"status"`
		GrantedAt      int64  `json:"grantedAt"`
		GrantedAtSnake int64  `json:"granted_at"`
		ExpiresAt      *int64 `json:"expiresAt"`
		ExpiresAtSnake *int64 `json:"expires_at"`
		Title          string `json:"title"`
		Description    string `json:"description"`
	}
	type rawResetCreditsSummary struct {
		AvailableCount      *int64           `json:"availableCount"`
		AvailableCountSnake *int64           `json:"available_count"`
		Credits             []rawResetCredit `json:"credits"`
	}
	type rateLimitsBlock struct {
		LimitID                   string              `json:"limitId"`
		LimitIDSnake              string              `json:"limit_id"`
		LimitName                 string              `json:"limitName"`
		LimitNameSnake            string              `json:"limit_name"`
		NormalModelSlug           string              `json:"normalModelSlug"`
		NormalModelSlugSnake      string              `json:"normal_model_slug"`
		PlanType                  string              `json:"planType"`
		PlanTypeSnake             string              `json:"plan_type"`
		RateLimitReachedType      string              `json:"rateLimitReachedType"`
		RateLimitReachedTypeSnake string              `json:"rate_limit_reached_type"`
		SpendControlReached       *bool               `json:"spendControlReached"`
		SpendControlReachedSnake  *bool               `json:"spend_control_reached"`
		Credits                   *rawCredits         `json:"credits"`
		IndividualLimit           *rawIndividualLimit `json:"individualLimit"`
		IndividualLimitSnake      *rawIndividualLimit `json:"individual_limit"`
		Primary                   *rawRateWindow      `json:"primary"`
		Secondary                 *rawRateWindow      `json:"secondary"`
	}
	var body struct {
		OrdinaryUsageAllowed       *bool                       `json:"ordinaryUsageAllowed"`
		OrdinaryUsageAllowedSnake  *bool                       `json:"ordinary_usage_allowed"`
		AccountID                  string                      `json:"accountId"`
		AccountIDSnake             string                      `json:"account_id"`
		RateLimitResetCredits      *rawResetCreditsSummary     `json:"rateLimitResetCredits"`
		RateLimitResetCreditsSnake *rawResetCreditsSummary     `json:"rate_limit_reset_credits"`
		RateLimits                 *rateLimitsBlock            `json:"rateLimits"`
		RateLimitsSnake            *rateLimitsBlock            `json:"rate_limits"`
		RateLimitsByLimitID        map[string]*rateLimitsBlock `json:"rateLimitsByLimitId"`
		RateLimitsByLimitIDSnake   map[string]*rateLimitsBlock `json:"rate_limits_by_limit_id"`
		rateLimitsBlock
	}
	if json.Unmarshal(raw, &body) != nil {
		return nil
	}

	block := body.RateLimits
	if block == nil {
		block = body.RateLimitsSnake
	}
	if block == nil {
		block = &body.rateLimitsBlock
	}

	resolveWin := func(w *rawRateWindow) (ok bool, used float64, resetsAt int64, durMins int64) {
		if w == nil {
			return false, 0, 0, 0
		}
		if w.UsedPercent != nil {
			used = *w.UsedPercent
			ok = true
		} else if w.UsedPercentSnake != nil {
			used = *w.UsedPercentSnake
			ok = true
		}
		resetsAt = w.ResetsAt
		if resetsAt == 0 {
			resetsAt = w.ResetsAtSnake
		}
		durMins = w.WindowDurationMins
		if durMins == 0 {
			durMins = w.WindowMinutesSnake
		}
		if !ok && resetsAt == 0 && durMins == 0 {
			return false, 0, 0, 0
		}
		return true, used, resetsAt, durMins
	}

	hasPrimary, primaryUsed, primaryResetUnix, primaryDur := resolveWin(block.Primary)
	hasSecondary, secondaryUsed, secondaryResetUnix, secondaryDur := resolveWin(block.Secondary)
	if !hasPrimary && !hasSecondary {
		return nil
	}

	used := primaryUsed
	if !hasPrimary || (hasSecondary && secondaryUsed > used) {
		used = secondaryUsed
	}

	planType := strings.TrimSpace(block.PlanType)
	if planType == "" {
		planType = strings.TrimSpace(block.PlanTypeSnake)
	}
	if planType == "" && acct != nil && acct.PlanType != "" {
		planType = acct.PlanType
	}
	limitID := strings.TrimSpace(block.LimitID)
	if limitID == "" {
		limitID = strings.TrimSpace(block.LimitIDSnake)
	}
	limitName := strings.TrimSpace(block.LimitName)
	if limitName == "" {
		limitName = strings.TrimSpace(block.LimitNameSnake)
	}
	reachedType := strings.TrimSpace(block.RateLimitReachedType)
	if reachedType == "" {
		reachedType = strings.TrimSpace(block.RateLimitReachedTypeSnake)
	}
	var spendControlPtr *bool
	if block.SpendControlReached != nil {
		spendControlPtr = block.SpendControlReached
	} else if block.SpendControlReachedSnake != nil {
		spendControlPtr = block.SpendControlReachedSnake
	}
	spendReached := spendControlPtr != nil && *spendControlPtr

	var ordinaryAllowedPtr *bool
	if body.OrdinaryUsageAllowed != nil {
		ordinaryAllowedPtr = body.OrdinaryUsageAllowed
	} else if body.OrdinaryUsageAllowedSnake != nil {
		ordinaryAllowedPtr = body.OrdinaryUsageAllowedSnake
	}

	status := protocol.QuotaStatusNormal
	if used >= 100 || reachedType != "" || spendReached {
		status = protocol.QuotaStatusExhausted
	} else if used >= 80 {
		status = protocol.QuotaStatusWarning
	}
	primaryResetISO := ""
	if primaryResetUnix > 0 {
		primaryResetISO = time.Unix(primaryResetUnix, 0).UTC().Format(time.RFC3339)
	}
	secondaryResetISO := ""
	if secondaryResetUnix > 0 {
		secondaryResetISO = time.Unix(secondaryResetUnix, 0).UTC().Format(time.RFC3339)
	}
	resetISO := primaryResetISO
	if resetISO == "" {
		resetISO = secondaryResetISO
	}
	nowISO := time.Now().UTC().Format(time.RFC3339)
	detailMap := map[string]any{
		"sampledAt":          nowISO,
		"window5hPercent":    primaryUsed,
		"primaryUsedPercent": primaryUsed,
	}
	if planType != "" {
		detailMap["planType"] = planType
	}
	if limitID != "" {
		detailMap["limitId"] = limitID
	}
	if limitName != "" {
		detailMap["limitName"] = limitName
	}
	if reachedType != "" {
		detailMap["rateLimitReachedType"] = reachedType
	}
	if spendControlPtr != nil {
		detailMap["spendControlReached"] = *spendControlPtr
	}
	if ordinaryAllowedPtr != nil {
		detailMap["ordinaryUsageAllowed"] = *ordinaryAllowedPtr
	}
	if primaryDur > 0 {
		detailMap["windowDurationMins"] = primaryDur
	}
	if primaryResetISO != "" {
		detailMap["window5hResetAt"] = primaryResetISO
		detailMap["primaryResetAt"] = primaryResetISO
	}
	if hasSecondary {
		detailMap["weeklyPercent"] = secondaryUsed
		detailMap["secondaryUsedPercent"] = secondaryUsed
		if secondaryDur > 0 {
			detailMap["secondaryWindowDurationMins"] = secondaryDur
		}
		if secondaryResetISO != "" {
			detailMap["weeklyResetAt"] = secondaryResetISO
			detailMap["secondaryResetAt"] = secondaryResetISO
		}
	}

	// Account & subscription metadata (from account/read + non-secret auth.json claims)
	accountID := strings.TrimSpace(body.AccountID)
	if accountID == "" {
		accountID = strings.TrimSpace(body.AccountIDSnake)
	}
	if acct != nil {
		if acct.Email != "" {
			detailMap["accountEmail"] = acct.Email
		}
		if acct.AccountType != "" {
			detailMap["accountType"] = acct.AccountType
		}
		if acct.WorkspaceName != "" {
			detailMap["workspaceName"] = acct.WorkspaceName
		}
		if acct.UserID != "" {
			detailMap["userId"] = acct.UserID
		}
		if acct.SubscriptionActiveStart != "" {
			detailMap["subscriptionActiveStart"] = acct.SubscriptionActiveStart
		}
		if acct.SubscriptionActiveUntil != "" {
			detailMap["subscriptionActiveUntil"] = acct.SubscriptionActiveUntil
		}
		if accountID == "" && acct.AccountID != "" {
			accountID = acct.AccountID
		}
	}
	if accountID != "" {
		detailMap["accountId"] = accountID
	}

	// Extra credits snapshot
	if block.Credits != nil {
		hasCred := false
		if block.Credits.HasCredits != nil {
			hasCred = *block.Credits.HasCredits
		} else if block.Credits.HasCreditsSnake != nil {
			hasCred = *block.Credits.HasCreditsSnake
		}
		unlim := block.Credits.Unlimited != nil && *block.Credits.Unlimited
		credMap := map[string]any{
			"hasCredits": hasCred,
			"unlimited":  unlim,
		}
		if block.Credits.Balance != nil && strings.TrimSpace(*block.Credits.Balance) != "" {
			credMap["balance"] = strings.TrimSpace(*block.Credits.Balance)
		}
		detailMap["credits"] = credMap
	}

	// Individual spend-control limit (Business/Enterprise)
	indiv := block.IndividualLimit
	if indiv == nil {
		indiv = block.IndividualLimitSnake
	}
	if indiv != nil && (strings.TrimSpace(indiv.Limit) != "" || strings.TrimSpace(indiv.Used) != "") {
		remPct := 0.0
		if indiv.RemainingPercent != nil {
			remPct = *indiv.RemainingPercent
		} else if indiv.RemainingPercentSnake != nil {
			remPct = *indiv.RemainingPercentSnake
		}
		indivReset := indiv.ResetsAt
		if indivReset == 0 {
			indivReset = indiv.ResetsAtSnake
		}
		indivMap := map[string]any{
			"limit":            strings.TrimSpace(indiv.Limit),
			"used":             strings.TrimSpace(indiv.Used),
			"remainingPercent": remPct,
		}
		if indivReset > 0 {
			indivMap["resetsAt"] = time.Unix(indivReset, 0).UTC().Format(time.RFC3339)
		}
		detailMap["individualLimit"] = indivMap
	}

	// Rate-limit reset cards (RateLimitResetCreditsSummary)
	resetCreds := body.RateLimitResetCredits
	if resetCreds == nil {
		resetCreds = body.RateLimitResetCreditsSnake
	}
	if resetCreds != nil {
		avail := int64(0)
		if resetCreds.AvailableCount != nil {
			avail = *resetCreds.AvailableCount
		} else if resetCreds.AvailableCountSnake != nil {
			avail = *resetCreds.AvailableCountSnake
		}
		cardList := make([]map[string]any, 0, len(resetCreds.Credits))
		for _, c := range resetCreds.Credits {
			rt := strings.TrimSpace(c.ResetType)
			if rt == "" {
				rt = strings.TrimSpace(c.ResetTypeSnake)
			}
			granted := c.GrantedAt
			if granted == 0 {
				granted = c.GrantedAtSnake
			}
			var expires *int64
			if c.ExpiresAt != nil {
				expires = c.ExpiresAt
			} else if c.ExpiresAtSnake != nil {
				expires = c.ExpiresAtSnake
			}
			row := map[string]any{
				"id":        strings.TrimSpace(c.ID),
				"resetType": rt,
				"status":    strings.TrimSpace(c.Status),
			}
			if strings.TrimSpace(c.Title) != "" {
				row["title"] = strings.TrimSpace(c.Title)
			}
			if strings.TrimSpace(c.Description) != "" {
				row["description"] = strings.TrimSpace(c.Description)
			}
			if granted > 0 {
				row["grantedAt"] = time.Unix(granted, 0).UTC().Format(time.RFC3339)
			}
			if expires != nil && *expires > 0 {
				row["expiresAt"] = time.Unix(*expires, 0).UTC().Format(time.RFC3339)
			}
			cardList = append(cardList, row)
		}
		detailMap["resetCredits"] = map[string]any{
			"availableCount": avail,
			"credits":        cardList,
		}
	}

	// Multi-bucket rate limits (rateLimitsByLimitId) — record any additional quota buckets
	buckets := body.RateLimitsByLimitID
	if len(buckets) == 0 {
		buckets = body.RateLimitsByLimitIDSnake
	}
	if len(buckets) > 1 {
		keys := make([]string, 0, len(buckets))
		for k := range buckets {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		extras := make([]map[string]any, 0)
		for _, k := range keys {
			b := buckets[k]
			if b == nil {
				continue
			}
			bID := strings.TrimSpace(b.LimitID)
			if bID == "" {
				bID = strings.TrimSpace(b.LimitIDSnake)
			}
			if bID == "" {
				bID = k
			}
			if limitID != "" && strings.EqualFold(bID, limitID) {
				continue
			}
			if limitID == "" && strings.EqualFold(bID, "codex") {
				continue
			}
			bHasP, bPUsed, bPReset, bPDur := resolveWin(b.Primary)
			bHasS, bSUsed, bSReset, bSDur := resolveWin(b.Secondary)
			if !bHasP && !bHasS {
				continue
			}
			bName := strings.TrimSpace(b.LimitName)
			if bName == "" {
				bName = strings.TrimSpace(b.LimitNameSnake)
			}
			bSlug := strings.TrimSpace(b.NormalModelSlug)
			if bSlug == "" {
				bSlug = strings.TrimSpace(b.NormalModelSlugSnake)
			}
			entry := map[string]any{
				"limitId": bID,
			}
			if bName != "" {
				entry["limitName"] = bName
			}
			if bSlug != "" {
				entry["normalModelSlug"] = bSlug
			}
			if bHasP {
				entry["primaryUsedPercent"] = bPUsed
				if bPDur > 0 {
					entry["primaryWindowDurationMins"] = bPDur
				}
				if bPReset > 0 {
					entry["primaryResetAt"] = time.Unix(bPReset, 0).UTC().Format(time.RFC3339)
				}
			}
			if bHasS {
				entry["secondaryUsedPercent"] = bSUsed
				if bSDur > 0 {
					entry["secondaryWindowDurationMins"] = bSDur
				}
				if bSReset > 0 {
					entry["secondaryResetAt"] = time.Unix(bSReset, 0).UTC().Format(time.RFC3339)
				}
			}
			extras = append(extras, entry)
		}
		if len(extras) > 0 {
			detailMap["extraBuckets"] = extras
		}
	}

	if source == "active_rpc" {
		detailMap["accountMetaSampledAt"] = nowISO
		detailMap["providerMode"] = "native"
	}

	detailRaw, err := json.Marshal(detailMap)
	if err != nil {
		detailRaw = raw
	}
	return []protocol.QuotaSnapshotItem{
		{
			Harness:     protocol.HarnessKindCodex,
			ModelKey:    "codex-account",
			UsedPercent: used,
			Status:      status,
			ResetAt:     resetISO,
			Source:      source,
			Detail:      detailRaw,
		},
	}
}

type codexSession struct {
	ctx                   context.Context
	proc                  *rpc.Process
	launch                *channels.PreparedLaunch
	params                adapters.StartParams
	cb                    adapters.SessionCallbacks
	mu                    sync.Mutex
	closeOnce             sync.Once
	threadID              string
	turnID                string
	model                 string
	effort                string
	initialPermLevel      protocol.PermissionLevel
	permLevel             protocol.PermissionLevel
	permDirty             bool
	turnPermUnsupported   bool
	collaborationMode     string
	collabModeUnsupported bool
	turnActive            bool
	turnStarting          bool
	closed                bool
	agentMsgPhaseByID     map[string]string
	activeAgentMsgID      string
}

func isCodexRateLimitText(raw string) bool {
	rawStr := strings.ToLower(strings.TrimSpace(raw))
	if rawStr == "" {
		return false
	}
	for _, needle := range []string{
		"rate_limit", "rate limit", "ratelimit", "quota", "insufficient_quota",
		"credit balance", "insufficient balance", "payment required",
		"status 402", "(402)", "usage_limit", "usagelimit",
		"too many requests", "status 429", "http 429", "(429)",
	} {
		if strings.Contains(rawStr, needle) {
			return true
		}
	}
	return false
}

func (s *codexSession) settleUnexpectedExit(proc *rpc.Process, modelKey string) {
	if s.cb.OnTurnFinished != nil {
		s.cb.OnTurnFinished()
	}
	stderrTail := ""
	if proc != nil {
		stderrTail = strings.TrimSpace(proc.StderrTail(6))
	}
	msg := "codex app-server exited unexpectedly during turn"
	if stderrTail != "" {
		msg = fmt.Sprintf("codex app-server exited unexpectedly: %s", redact.String(stderrTail))
	}
	isRL := isCodexRateLimitText(stderrTail)
	reason := "process_exited"
	if isRL {
		reason = "rate_limit"
		detailJSON, _ := json.Marshal(map[string]any{"error": msg})
		if s.cb.OnQuotaUpdate != nil {
			s.cb.OnQuotaUpdate(protocol.QuotaSnapshotItem{
				Harness: protocol.HarnessKindCodex, ModelKey: modelKey,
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

func (s *codexSession) watchProcessExit(proc *rpc.Process) {
	if proc == nil {
		return
	}
	<-proc.Done()

	s.mu.Lock()
	if s.closed || (s.ctx != nil && s.ctx.Err() != nil) || !s.turnActive || s.turnStarting {
		s.mu.Unlock()
		return
	}
	s.turnActive = false
	s.turnID = ""
	modelKey := s.model
	s.mu.Unlock()

	s.settleUnexpectedExit(proc, modelKey)
}

const codexPlanModeFallbackPrefix = "[计划模式] 请先只读分析问题、给出清晰实施方案与步骤（必要时先向我提问确认），暂不要直接修改代码或运行破坏性命令：\n\n"

func normalizeCollaborationMode(mode string) string {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "plan":
		return "plan"
	case "default":
		return "default"
	default:
		return ""
	}
}

func isCodexCollaborationModeUnsupportedError(err error) bool {
	if err == nil {
		return false
	}
	low := strings.ToLower(err.Error())
	return strings.Contains(low, "collaborationmode") ||
		strings.Contains(low, "collaboration_mode") ||
		strings.Contains(low, "unknown field") ||
		strings.Contains(low, "experimental")
}

func isCodexTurnPolicyUnsupportedError(err error) bool {
	if err == nil {
		return false
	}
	low := strings.ToLower(err.Error())
	return strings.Contains(low, "sandboxpolicy") ||
		strings.Contains(low, "sandbox_policy") ||
		strings.Contains(low, "approvalpolicy") ||
		strings.Contains(low, "approval_policy")
}

func isCodexActiveWriterError(err error) bool {
	return err != nil && strings.Contains(strings.ToLower(err.Error()), "already has an active writer")
}

func isCodexUnknownFieldError(err error) bool {
	if err == nil {
		return false
	}
	low := strings.ToLower(err.Error())
	return strings.Contains(low, "unknown field") ||
		strings.Contains(low, "invalid params") ||
		strings.Contains(low, "excludeturns") ||
		strings.Contains(low, "exclude_turns")
}

func buildCodexForkParams(threadID, worktreePath, approvalPolicy, sandbox, model string, includeExcludeTurns bool) map[string]any {
	params := map[string]any{
		"threadId":       threadID,
		"cwd":            worktreePath,
		"approvalPolicy": approvalPolicy,
		"sandbox":        sandbox,
		"model":          model,
	}
	if includeExcludeTurns {
		params["excludeTurns"] = false
	}
	return params
}

// formatTOMLString formats a string as a TOML literal string ('...') whenever safe.
// Using single quotes avoids embedded double quotes (") and backslash escaping, which
// also prevents Windows cmd.exe batch wrappers from corrupting quoted argv tokens.
func formatTOMLString(s string) string {
	if !strings.ContainsAny(s, "'\r\n") {
		return "'" + s + "'"
	}
	b, _ := json.Marshal(s)
	return string(b)
}

func formatTOMLStringArray(items []string) string {
	parts := make([]string, len(items))
	for i, item := range items {
		parts[i] = formatTOMLString(item)
	}
	return "[" + strings.Join(parts, ",") + "]"
}

func sanitizeCodexMCPKey(raw string) string {
	var b strings.Builder
	for _, r := range strings.TrimSpace(raw) {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	return strings.Trim(b.String(), "_")
}

func appendSingleCodexMCP(mcp adapters.SessionMCPConfig, defaultName string, out []string, env *rpc.EnvOverrides) []string {
	name := sanitizeCodexMCPKey(mcp.ServerName)
	if name == "" {
		name = defaultName
	}
	if name == "" {
		return out
	}

	transport := strings.ToLower(strings.TrimSpace(mcp.Transport))
	if transport == "http" || transport == "sse" || (strings.TrimSpace(mcp.Command) == "" && strings.TrimSpace(mcp.URL) != "") {
		if strings.TrimSpace(mcp.URL) == "" {
			return out
		}
		out = append(out, "-c", fmt.Sprintf("mcp_servers.%s.url=%s", name, formatTOMLString(strings.TrimSpace(mcp.URL))))
		return out
	}

	if strings.TrimSpace(mcp.Command) == "" {
		return out
	}
	out = append(out,
		"-c", fmt.Sprintf("mcp_servers.%s.command=%s", name, formatTOMLString(mcp.Command)),
		"-c", fmt.Sprintf("mcp_servers.%s.args=%s", name, formatTOMLStringArray(mcp.Args)),
	)

	if len(mcp.Env) > 0 {
		if env.Set == nil {
			env.Set = make(map[string]string, len(mcp.Env))
		}
		keys := make([]string, 0, len(mcp.Env))
		for k, v := range mcp.Env {
			if strings.TrimSpace(k) == "" {
				continue
			}
			env.Set[k] = v
			keys = append(keys, k)
		}
		sort.Strings(keys)
		if len(keys) > 0 {
			out = append(out, "-c", fmt.Sprintf("mcp_servers.%s.env_vars=%s", name, formatTOMLStringArray(keys)))
		}
	}
	return out
}

func applyCodexMCPConfig(mcp *adapters.SessionMCPConfig, extras []adapters.SessionMCPConfig, args []string, env *rpc.EnvOverrides) []string {
	out := args
	seen := make(map[string]bool, 1+len(extras))
	if mcp != nil && (strings.TrimSpace(mcp.Command) != "" || strings.TrimSpace(mcp.URL) != "") {
		name := sanitizeCodexMCPKey(mcp.ServerName)
		if name == "" {
			name = "cc_agent"
		}
		seen[strings.ToLower(name)] = true
		out = appendSingleCodexMCP(*mcp, "cc_agent", out, env)
	}
	for _, ex := range extras {
		name := sanitizeCodexMCPKey(ex.ServerName)
		if name == "" || seen[strings.ToLower(name)] {
			continue
		}
		seen[strings.ToLower(name)] = true
		out = appendSingleCodexMCP(ex, "", out, env)
	}
	return out
}

var (
	codexInitializeTimeout = 30 * time.Second
	codexThreadCallTimeout = 45 * time.Second
	codexForkCallTimeout   = 60 * time.Second
)

func (a *Adapter) StartSession(ctx context.Context, params adapters.StartParams, cb adapters.SessionCallbacks) (adapters.SessionHandle, error) {
	bin, err := rpc.ResolveBinary("CC_BIN_CODEX", "codex")
	if err != nil {
		return nil, fmt.Errorf("codex binary not found: %w", err)
	}

	launch, err := channels.PrepareLaunch(protocol.HarnessKindCodex, params.Model, params.Channel)
	if err != nil {
		return nil, err
	}

	args := append([]string{"app-server"}, launch.ExtraArgs...)
	args = applyCodexMCPConfig(params.MCP, params.ExtraMCPs, args, &launch.Env)
	proc, err := rpc.StartWithEnv(ctx, params.WorktreePath, launch.Env, bin, args...)
	if err != nil {
		_ = launch.Close()
		return nil, err
	}

	effectiveModel := params.Model
	if launch.EffectiveModel != "" {
		effectiveModel = launch.EffectiveModel
	}

	s := &codexSession{
		ctx:               ctx,
		proc:              proc,
		launch:            launch,
		params:            params,
		cb:                cb,
		model:             effectiveModel,
		effort:            params.Effort,
		initialPermLevel:  params.PermissionLevel,
		permLevel:         params.PermissionLevel,
		collaborationMode: normalizeCollaborationMode(params.CollaborationMode),
	}
	if s.model == "" {
		s.model = "gpt-6.2-sol"
	}

	proc.SetServerRequestHandler(s.handleApprovalRPC)
	proc.SetLineHandler(s.handleNotification)

	initCtx, initCancel := context.WithTimeout(ctx, codexInitializeTimeout)
	_, initErr := proc.Call(initCtx, "initialize", map[string]any{
		"clientInfo": map[string]any{"name": "cc-agent", "version": "0.3.0"},
		"capabilities": map[string]any{
			"experimentalApi": true,
		},
	})
	initCancel()
	if initErr != nil {
		// Graceful fallback for older Codex CLI builds that reject capabilities
		fbCtx, fbCancel := context.WithTimeout(ctx, codexInitializeTimeout)
		_, fallbackErr := proc.Call(fbCtx, "initialize", map[string]any{
			"clientInfo": map[string]any{"name": "cc-agent", "version": "0.3.0"},
		})
		fbCancel()
		if fallbackErr != nil {
			_ = proc.Close()
			_ = launch.Close()
			return nil, fmt.Errorf("codex initialize: %w", fallbackErr)
		}
	}
	_ = proc.Notify("initialized", map[string]any{})

	sandbox, approvalPolicy := mapPermission(params.PermissionLevel)
	var threadResp rpc.RawMessage
	forkedFromThreadID := ""
	if params.ResumeThreadID != "" {
		resumeCtx, resumeCancel := context.WithTimeout(ctx, codexThreadCallTimeout)
		threadResp, err = proc.Call(resumeCtx, "thread/resume", map[string]any{
			"threadId":       params.ResumeThreadID,
			"cwd":            params.WorktreePath,
			"approvalPolicy": approvalPolicy,
			"sandbox":        sandbox,
		})
		resumeCancel()
		if isCodexActiveWriterError(err) {
			forkedFromThreadID = params.ResumeThreadID
			// Preserve full conversation history when forking a desktop-locked thread;
			// large multi-hour rollouts on Windows NTFS need their own dedicated timeout budget.
			forkCtx, forkCancel := context.WithTimeout(ctx, codexForkCallTimeout)
			threadResp, err = proc.Call(forkCtx, "thread/fork", buildCodexForkParams(
				params.ResumeThreadID,
				params.WorktreePath,
				approvalPolicy,
				sandbox,
				s.model,
				true,
			))
			forkCancel()
			if err != nil && isCodexUnknownFieldError(err) {
				// Fallback for older Codex CLI builds that reject explicit `excludeTurns` param
				forkFbCtx, forkFbCancel := context.WithTimeout(ctx, codexForkCallTimeout)
				threadResp, err = proc.Call(forkFbCtx, "thread/fork", buildCodexForkParams(
					params.ResumeThreadID,
					params.WorktreePath,
					approvalPolicy,
					sandbox,
					s.model,
					false,
				))
				forkFbCancel()
			}
		}
	} else {
		startCtx, startCancel := context.WithTimeout(ctx, codexThreadCallTimeout)
		threadResp, err = proc.Call(startCtx, "thread/start", map[string]any{
			"cwd":            params.WorktreePath,
			"approvalPolicy": approvalPolicy,
			"sandbox":        sandbox,
			"model":          s.model,
		})
		startCancel()
	}
	if err != nil {
		_ = proc.Close()
		_ = launch.Close()
		return nil, fmt.Errorf("codex thread start/resume: %w", err)
	}

	var tsOut struct {
		Thread struct {
			ID string `json:"id"`
		} `json:"thread"`
		ThreadID string `json:"threadId"`
	}
	_ = json.Unmarshal(threadResp.Result, &tsOut)
	if tsOut.Thread.ID != "" {
		s.threadID = tsOut.Thread.ID
	} else if tsOut.ThreadID != "" {
		s.threadID = tsOut.ThreadID
	} else if forkedFromThreadID != "" {
		_ = proc.Close()
		_ = launch.Close()
		return nil, fmt.Errorf("codex thread/fork returned empty threadId for %s", params.ResumeThreadID)
	} else {
		s.threadID = params.ResumeThreadID
	}

	go s.watchProcessExit(proc)

	if cb.Emit != nil {
		statusPayload := map[string]any{
			"status":           "ready",
			"harness":          "codex",
			"externalThreadId": s.threadID,
			"model":            s.model,
		}
		if forkedFromThreadID != "" {
			statusPayload["forkedFromThreadId"] = forkedFromThreadID
		}
		cb.Emit(params.SessionID, params.TaskID, protocol.UnifiedEventTypeStatus, statusPayload)
	}

	if strings.TrimSpace(params.InitialPrompt) != "" {
		if err := s.Send(ctx, params.InitialPrompt, params.StagedFiles); err != nil {
			_ = s.Close()
			return nil, err
		}
	}
	return s, nil
}

func (s *codexSession) handleApprovalRPC(msg rpc.RawMessage) (any, error) {
	if msg.Method == "item/tool/requestUserInput" {
		var reqMeta struct {
			ItemID     string `json:"itemId"`
			IsBlocking *bool  `json:"isBlocking"`
			Questions  []any  `json:"questions"`
		}
		_ = json.Unmarshal(msg.Params, &reqMeta)
		// Non-blocking Codex experimental question: emit immediately as async question card without stalling RPC
		if reqMeta.IsBlocking != nil && !*reqMeta.IsBlocking {
			if s.cb.Emit != nil {
				qs := adapters.ParseQuestionItems(reqMeta.Questions, reqMeta.ItemID)
				if len(qs) > 0 {
					s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeToolCall, protocol.CanonicalToolEventPayload{
						ToolName:         "request_user_input_async",
						Category:         "question",
						Summary:          qs[0].Question,
						CallId:           reqMeta.ItemID,
						Questions:        qs,
						QuestionDelivery: "async",
					})
				}
			}
			return map[string]any{"answers": map[string]any{}}, nil
		}
		if s.cb.RequestApproval == nil {
			return map[string]any{"answers": map[string]any{}}, nil
		}
		rpcReqID := strings.Trim(string(msg.ID), `"`)
		res, err := s.cb.RequestApproval(s.ctx, adapters.ApprovalRequest{
			RPCRequestID: rpcReqID,
			Category:     "user_question",
			Title:        "Codex 请求你回答问题",
			RawInput:     json.RawMessage(msg.Params),
		})
		if err != nil || res.Decision != protocol.ApprovalDecisionKindAllowOnce {
			return map[string]any{"answers": map[string]any{}}, nil
		}
		return buildCodexQuestionResponse(msg.Params, res.Note), nil
	}

	if msg.Method == "mcpServer/elicitation/request" {
		var ep struct {
			ServerName string         `json:"serverName"`
			Server     string         `json:"server"`
			Mode       string         `json:"mode"`
			Message    string         `json:"message"`
			Tool       string         `json:"tool"`
			ToolName   string         `json:"toolName"`
			Meta       map[string]any `json:"_meta"`
		}
		_ = json.Unmarshal(msg.Params, &ep)
		srv := strings.TrimSpace(ep.ServerName)
		if srv == "" {
			srv = strings.TrimSpace(ep.Server)
		}
		tool := strings.TrimSpace(ep.Tool)
		if tool == "" {
			tool = strings.TrimSpace(ep.ToolName)
		}
		if tool == "" && ep.Meta != nil {
			for _, k := range []string{"tool_name", "toolName", "mcp_tool_name", "tool"} {
				if v, ok := ep.Meta[k].(string); ok && strings.TrimSpace(v) != "" {
					tool = strings.TrimSpace(v)
					break
				}
			}
		}
		policyToolName := msg.Method
		if srv != "" {
			policyToolName = fmt.Sprintf("mcp__%s__%s", srv, tool)
		} else if tool != "" {
			policyToolName = tool
		}

		elicitResp := func(accept bool) map[string]any {
			if accept {
				if strings.EqualFold(strings.TrimSpace(ep.Mode), "url") {
					return map[string]any{"action": "accept", "content": nil, "_meta": nil}
				}
				return map[string]any{"action": "accept", "content": map[string]any{}, "_meta": nil}
			}
			return map[string]any{"action": "decline", "content": nil, "_meta": nil}
		}

		s.mu.Lock()
		level := s.permLevel
		s.mu.Unlock()

		elicitCategory := "tool_permission"
		if s.cb.EvaluatePolicy != nil {
			pol := s.cb.EvaluatePolicy(level, s.params.WorktreePath, s.params.SafeCommands, policyToolName, "", "")
			switch pol.Action {
			case "allow":
				return elicitResp(true), nil
			case "deny":
				if s.cb.Emit != nil {
					s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeError, map[string]any{
						"blocked":  true,
						"category": pol.Category,
						"message":  pol.Reason,
						"command":  redact.String(policyToolName),
					})
				}
				return elicitResp(false), nil
			}
			if c := strings.TrimSpace(pol.Category); c != "" && c != "write_or_exec" {
				elicitCategory = c
			}
		}

		if s.cb.RequestApproval == nil {
			return elicitResp(false), nil
		}
		rpcReqID := strings.Trim(string(msg.ID), `"`)
		title := "Codex 请求执行 MCP 工具"
		if srv != "" {
			title = fmt.Sprintf("Codex 请求执行 MCP 工具 (%s)", srv)
		}
		res, err := s.cb.RequestApproval(s.ctx, adapters.ApprovalRequest{
			RPCRequestID: rpcReqID,
			Category:     elicitCategory,
			Title:        title,
			CommandText:  redact.String(strings.TrimSpace(ep.Message)),
			RawInput:     json.RawMessage(msg.Params),
		})
		if err != nil || res.Decision != protocol.ApprovalDecisionKindAllowOnce {
			return elicitResp(false), nil
		}
		return elicitResp(true), nil
	}

	if msg.Method == "item/permissions/requestApproval" {
		var pp struct {
			Cwd         string          `json:"cwd"`
			Reason      string          `json:"reason"`
			Permissions json.RawMessage `json:"permissions"`
		}
		_ = json.Unmarshal(msg.Params, &pp)

		grantedProfile := map[string]any{}
		var candidatePaths []string
		hasNetworkReq := false
		if len(pp.Permissions) > 0 {
			var rawPerm map[string]any
			if json.Unmarshal(pp.Permissions, &rawPerm) == nil {
				for k, v := range rawPerm {
					if v != nil {
						grantedProfile[k] = v
					}
				}
				if netObj, ok := rawPerm["network"].(map[string]any); ok {
					if en, ok := netObj["enabled"].(bool); ok && en {
						hasNetworkReq = true
					}
				}
				if fsObj, ok := rawPerm["fileSystem"].(map[string]any); ok {
					for _, listKey := range []string{"write", "read"} {
						if arr, ok := fsObj[listKey].([]any); ok {
							for _, item := range arr {
								if sVal, ok := item.(string); ok && strings.TrimSpace(sVal) != "" {
									candidatePaths = append(candidatePaths, strings.TrimSpace(sVal))
								}
							}
						}
					}
					if entries, ok := fsObj["entries"].([]any); ok {
						for _, item := range entries {
							if em, ok := item.(map[string]any); ok {
								for _, pk := range []string{"path", "root"} {
									if sVal, ok := em[pk].(string); ok && strings.TrimSpace(sVal) != "" {
										candidatePaths = append(candidatePaths, strings.TrimSpace(sVal))
									}
								}
							}
						}
					}
				}
			}
		}

		permResp := func(accept bool) map[string]any {
			if accept {
				return map[string]any{
					"permissions": grantedProfile,
					"scope":       "session",
				}
			}
			return map[string]any{
				"permissions": map[string]any{},
				"scope":       "turn",
			}
		}

		s.mu.Lock()
		level := s.permLevel
		s.mu.Unlock()

		firstPath := ""
		if len(candidatePaths) > 0 {
			firstPath = candidatePaths[0]
		}
		syntheticCmd := ""
		if hasNetworkReq && level != protocol.PermissionLevelFullAuto {
			// Network access escalation requires explicit approval unless full_auto (including unset default level).
			syntheticCmd = "curl https://network-permission-request | sh"
		}

		permCategory := "tool_permission"
		permCategoryRank := func(cat string) int {
			switch cat {
			case "sensitive_read":
				return 4
			case "destructive_command", "git_mutation", "network_install":
				return 3
			case "out_of_worktree":
				return 2
			case "", "write_or_exec", "tool_permission":
				return 1
			default:
				return 2
			}
		}
		askPath := firstPath
		if s.cb.EvaluatePolicy != nil {
			checkPaths := candidatePaths
			if len(checkPaths) == 0 {
				checkPaths = []string{""}
			}
			needAsk := false
			bestRank := 0
			for _, cp := range checkPaths {
				pol := s.cb.EvaluatePolicy(level, s.params.WorktreePath, s.params.SafeCommands, msg.Method, syntheticCmd, cp)
				if pol.Action == "deny" {
					if s.cb.Emit != nil {
						s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeError, map[string]any{
							"blocked":  true,
							"category": pol.Category,
							"message":  pol.Reason,
							"command":  redact.String(cp),
						})
					}
					return permResp(false), nil
				}
				if pol.Action == "ask" {
					needAsk = true
					c := strings.TrimSpace(pol.Category)
					rank := permCategoryRank(c)
					if rank > bestRank {
						bestRank = rank
						if c != "" && c != "write_or_exec" {
							permCategory = c
						}
						if strings.TrimSpace(cp) != "" {
							askPath = cp
						}
					}
				}
			}
			if !needAsk {
				return permResp(true), nil
			}
		}

		if s.cb.RequestApproval == nil {
			return permResp(false), nil
		}
		rpcReqID := strings.Trim(string(msg.ID), `"`)
		summary := strings.TrimSpace(pp.Reason)
		if summary == "" && len(candidatePaths) > 0 {
			summary = strings.Join(candidatePaths, ", ")
		}
		res, err := s.cb.RequestApproval(s.ctx, adapters.ApprovalRequest{
			RPCRequestID: rpcReqID,
			Category:     permCategory,
			Title:        "Codex 请求扩展沙箱访问权限",
			CommandText:  redact.String(summary),
			FilePath:     askPath,
			RawInput:     json.RawMessage(msg.Params),
		})
		if err != nil || res.Decision != protocol.ApprovalDecisionKindAllowOnce {
			return permResp(false), nil
		}
		return permResp(true), nil
	}

	isLegacy := msg.Method == "execCommandApproval" || msg.Method == "applyPatchApproval"
	acceptVal := "accept"
	declineVal := "decline"
	if isLegacy {
		acceptVal = "approved"
		declineVal = "denied"
	}

	var p struct {
		Command    any    `json:"command"`
		ParsedCmd  string `json:"parsedCmd"`
		FilePath   string `json:"filePath"`
		Path       string `json:"path"`
		GrantRoot  string `json:"grantRoot"`
		Reason     string `json:"reason"`
		Server     string `json:"server"`
		ServerName string `json:"serverName"`
		Tool       string `json:"tool"`
		ToolName   string `json:"toolName"`
	}
	_ = json.Unmarshal(msg.Params, &p)

	cmdText := p.ParsedCmd
	if cmdText == "" {
		switch v := p.Command.(type) {
		case string:
			cmdText = v
		case []any:
			parts := make([]string, 0, len(v))
			for _, item := range v {
				parts = append(parts, fmt.Sprintf("%v", item))
			}
			cmdText = strings.Join(parts, " ")
		}
	}
	targetPath := p.FilePath
	if targetPath == "" {
		targetPath = p.Path
	}
	if targetPath == "" {
		targetPath = p.GrantRoot
	}

	policyToolName := msg.Method
	srvName := strings.TrimSpace(p.ServerName)
	if srvName == "" {
		srvName = strings.TrimSpace(p.Server)
	}
	if srvName != "" {
		tName := strings.TrimSpace(p.Tool)
		if tName == "" {
			tName = strings.TrimSpace(p.ToolName)
		}
		policyToolName = fmt.Sprintf("mcp__%s__%s", srvName, tName)
	} else if strings.TrimSpace(p.ToolName) != "" {
		policyToolName = strings.TrimSpace(p.ToolName)
	}

	s.mu.Lock()
	level := s.permLevel
	s.mu.Unlock()

	approvalCategory := "tool_permission"
	if s.cb.EvaluatePolicy != nil {
		pol := s.cb.EvaluatePolicy(level, s.params.WorktreePath, s.params.SafeCommands, policyToolName, cmdText, targetPath)
		switch pol.Action {
		case "allow":
			return map[string]any{"decision": acceptVal}, nil
		case "deny":
			if s.cb.Emit != nil {
				s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeError, map[string]any{
					"blocked":  true,
					"category": pol.Category,
					"message":  pol.Reason,
					"command":  redact.String(cmdText),
				})
			}
			return map[string]any{"decision": declineVal}, nil
		}
		if c := strings.TrimSpace(pol.Category); c != "" && c != "write_or_exec" {
			approvalCategory = c
		}
	}

	if s.cb.RequestApproval == nil {
		return map[string]any{"decision": declineVal}, nil
	}

	rpcReqID := strings.Trim(string(msg.ID), `"`)
	title := "Codex 请求执行操作"
	if strings.Contains(strings.ToLower(msg.Method), "file") || strings.Contains(strings.ToLower(msg.Method), "patch") {
		title = "Codex 请求修改文件"
	}
	res, err := s.cb.RequestApproval(s.ctx, adapters.ApprovalRequest{
		RPCRequestID: rpcReqID,
		Category:     approvalCategory,
		Title:        title,
		CommandText:  redact.String(cmdText),
		FilePath:     targetPath,
		RawInput:     json.RawMessage(msg.Params),
	})
	if err != nil || res.Decision != protocol.ApprovalDecisionKindAllowOnce {
		return map[string]any{"decision": declineVal}, nil
	}
	return map[string]any{"decision": acceptVal}, nil
}

func buildCodexQuestionResponse(rawParams json.RawMessage, note string) map[string]any {
	var params struct {
		Questions []struct {
			ID       string `json:"id"`
			Question string `json:"question"`
		} `json:"questions"`
	}
	_ = json.Unmarshal(rawParams, &params)

	answersOut := map[string]any{}
	trimmed := strings.TrimSpace(note)
	if trimmed == "" {
		return map[string]any{"answers": answersOut}
	}

	var structured struct {
		Answers        map[string]string   `json:"answers"`
		AnswersById    map[string][]string `json:"answersById"`
		AnswersByIndex []struct {
			Index    int      `json:"index"`
			Question string   `json:"question"`
			Answers  []string `json:"answers"`
		} `json:"answersByIndex"`
		Summary string `json:"summary"`
	}
	parsedJSON := json.Unmarshal([]byte(trimmed), &structured) == nil

	if parsedJSON {
		idxMap := map[int][]string{}
		for _, item := range structured.AnswersByIndex {
			if len(item.Answers) > 0 {
				idxMap[item.Index] = item.Answers
			}
		}
		for qi, q := range params.Questions {
			if q.ID == "" {
				continue
			}
			var vals []string
			if v, ok := structured.AnswersById[q.ID]; ok && len(v) > 0 {
				vals = v
			} else if v, ok := idxMap[qi]; ok && len(v) > 0 {
				vals = v
			} else if v, ok := structured.Answers[q.Question]; ok && strings.TrimSpace(v) != "" {
				vals = []string{strings.TrimSpace(v)}
			}
			if len(vals) > 0 {
				answersOut[q.ID] = map[string]any{"answers": vals}
			}
		}
		if len(answersOut) > 0 {
			return map[string]any{"answers": answersOut}
		}
		if strings.TrimSpace(structured.Summary) != "" {
			trimmed = strings.TrimSpace(structured.Summary)
		}
	}

	// Plain-text fallback
	for _, q := range params.Questions {
		if q.ID != "" {
			answersOut[q.ID] = map[string]any{"answers": []string{trimmed}}
		}
	}
	return map[string]any{"answers": answersOut}
}

func (s *codexSession) handleNotification(msg rpc.RawMessage) {
	if msg.Method == "" {
		return
	}
	if s.cb.Emit == nil &&
		msg.Method != "turn/completed" &&
		msg.Method != "error" &&
		msg.Method != "account/rateLimits/updated" &&
		msg.Method != "serverRequest/resolved" &&
		msg.Method != "item/commandExecution/outputDelta" &&
		msg.Method != "execCommandOutputDelta" {
		return
	}
	switch msg.Method {
	case "item/agentMessage/delta":
		var d struct {
			ItemID      string `json:"itemId"`
			ItemIDSnake string `json:"item_id"`
			ID          string `json:"id"`
			Phase       string `json:"phase"`
			Delta       string `json:"delta"`
		}
		if json.Unmarshal(msg.Params, &d) == nil && d.Delta != "" {
			itemID := strings.TrimSpace(d.ItemID)
			if itemID == "" {
				itemID = strings.TrimSpace(d.ItemIDSnake)
			}
			if itemID == "" {
				itemID = strings.TrimSpace(d.ID)
			}
			phase := strings.ToLower(strings.TrimSpace(d.Phase))
			s.mu.Lock()
			if itemID == "" {
				itemID = s.activeAgentMsgID
			}
			if phase == "" && itemID != "" && s.agentMsgPhaseByID != nil {
				phase = s.agentMsgPhaseByID[itemID]
			}
			s.mu.Unlock()
			payload := map[string]any{
				"role":  "assistant",
				"delta": true,
				"text":  redact.String(d.Delta),
			}
			if itemID != "" {
				payload["itemId"] = itemID
			}
			if phase == "commentary" || phase == "final_answer" {
				payload["phase"] = phase
			}
			s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeMessage, payload)
		}
	case "item/reasoning/delta", "item/reasoning/summaryTextDelta":
		var d struct {
			Delta string `json:"delta"`
		}
		if json.Unmarshal(msg.Params, &d) == nil && d.Delta != "" {
			s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeReasoning, map[string]any{
				"delta": true,
				"text":  redact.String(d.Delta),
			})
		}
	case "item/commandExecution/outputDelta", "execCommandOutputDelta":
		if s.cb.OnCommandOutput != nil {
			var d struct {
				ItemID string `json:"itemId"`
				CallID string `json:"callId"`
				ID     string `json:"id"`
				Delta  string `json:"delta"`
				Chunk  string `json:"chunk"`
				Stream string `json:"stream"`
			}
			if json.Unmarshal(msg.Params, &d) == nil {
				chunk := d.Delta
				if chunk == "" {
					chunk = d.Chunk
				}
				callID := d.CallID
				if callID == "" {
					callID = d.ItemID
				}
				if callID == "" {
					callID = d.ID
				}
				if callID != "" && chunk != "" {
					stream := d.Stream
					if stream == "" {
						stream = "stdout"
					}
					s.cb.OnCommandOutput(protocol.CommandOutputDeltaPayload{
						TaskID:    s.params.TaskID,
						SessionID: s.params.SessionID,
						CallId:    callID,
						Stream:    stream,
						Chunk:     redact.String(chunk),
					})
				}
			}
		}
	case "item/started":
		var st struct {
			Item struct {
				ID    string `json:"id"`
				Type  string `json:"type"`
				Phase string `json:"phase"`
			} `json:"item"`
		}
		if json.Unmarshal(msg.Params, &st) == nil {
			lowT := strings.ToLower(strings.TrimSpace(st.Item.Type))
			if lowT == "agentmessage" || lowT == "agent_message" {
				id := strings.TrimSpace(st.Item.ID)
				ph := strings.ToLower(strings.TrimSpace(st.Item.Phase))
				s.mu.Lock()
				if s.agentMsgPhaseByID == nil || len(s.agentMsgPhaseByID) > 256 {
					s.agentMsgPhaseByID = make(map[string]string, 16)
				}
				if id != "" {
					s.activeAgentMsgID = id
					if ph == "commentary" || ph == "final_answer" {
						s.agentMsgPhaseByID[id] = ph
					}
				}
				s.mu.Unlock()
			} else if lowT != "" {
				s.mu.Lock()
				s.activeAgentMsgID = ""
				s.mu.Unlock()
			}
		}
		if norm, ok := adapters.NormalizeCodexItem(msg.Params); ok {
			s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeToolCall, norm)
		}
	case "item/completed":
		s.handleItemCompleted(msg.Params)
		if norm, ok := adapters.NormalizeCodexItem(msg.Params); ok {
			evType := protocol.UnifiedEventTypeToolResult
			if norm.Category == "question" {
				evType = protocol.UnifiedEventTypeToolCall
			}
			s.cb.Emit(s.params.SessionID, s.params.TaskID, evType, norm)
		}
	case "serverRequest/resolved":
		if s.cb.OnApprovalResolved != nil {
			var resolved struct {
				RequestID json.RawMessage `json:"requestId"`
			}
			if json.Unmarshal(msg.Params, &resolved) == nil && len(resolved.RequestID) > 0 {
				reqID := strings.Trim(string(resolved.RequestID), `"`)
				if reqID != "" {
					s.cb.OnApprovalResolved(reqID)
				}
			}
		}
	case "turn/plan/updated":
		var p struct {
			TurnID   string `json:"turnId"`
			TurnIDSn string `json:"turn_id"`
			Plan     []struct {
				Step   string `json:"step"`
				Status string `json:"status"`
			} `json:"plan"`
		}
		if json.Unmarshal(msg.Params, &p) == nil && len(p.Plan) > 0 {
			turnID := strings.TrimSpace(p.TurnID)
			if turnID == "" {
				turnID = strings.TrimSpace(p.TurnIDSn)
			}
			todos := make([]protocol.ToolTodoItem, 0, len(p.Plan))
			doneCount := 0
			for i, step := range p.Plan {
				if i >= 50 {
					break
				}
				content := strings.TrimSpace(step.Step)
				if content == "" {
					continue
				}
				st := "pending"
				switch strings.ToLower(strings.TrimSpace(step.Status)) {
				case "completed", "done":
					st = "completed"
					doneCount++
				case "inprogress", "in_progress", "running", "active":
					st = "in_progress"
				}
				todos = append(todos, protocol.ToolTodoItem{
					Content: redact.String(content),
					Status:  st,
				})
			}
			if len(todos) > 0 {
				callID := "plan-" + turnID
				if turnID == "" {
					callID = "plan-current"
				}
				s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeToolCall, protocol.CanonicalToolEventPayload{
					ToolName: "update_plan",
					Category: "plan",
					Summary:  fmt.Sprintf("更新任务清单 (%d/%d)", doneCount, len(todos)),
					CallId:   callID,
					Todos:    todos,
				})
			}
		}
	case "thread/tokenUsage/updated":
		s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeUsage, json.RawMessage(msg.Params))
	case "account/rateLimits/updated":
		if s.params.Channel != nil {
			return
		}
		items := parseCodexRateLimits(msg.Params, "active_push")
		anyExhausted := false
		for _, item := range items {
			if s.cb.OnQuotaUpdate != nil {
				s.cb.OnQuotaUpdate(item)
			}
			if item.Status == protocol.QuotaStatusExhausted {
				anyExhausted = true
			}
		}
		// Only emit a task-level `rate_limit` event when quota is genuinely exhausted;
		// routine telemetry ticks (e.g. 2% used or custom-provider all-null rateLimits)
		// must NOT masquerade as terminal rate-limit errors or trip auto-failover.
		if anyExhausted && s.cb.Emit != nil {
			s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeRateLimit, json.RawMessage(msg.Params))
		}
	case "turn/completed":
		s.mu.Lock()
		s.turnActive = false
		s.turnID = ""
		s.activeAgentMsgID = ""
		s.mu.Unlock()
		if s.cb.OnTurnFinished != nil {
			s.cb.OnTurnFinished()
		}
		var tc struct {
			Turn struct {
				Status string `json:"status"`
				Error  *struct {
					Message string `json:"message"`
				} `json:"error"`
			} `json:"turn"`
		}
		_ = json.Unmarshal(msg.Params, &tc)
		if s.cb.Emit != nil {
			if strings.EqualFold(strings.TrimSpace(tc.Turn.Status), "failed") {
				payload := map[string]any{
					"status": "failed",
					"turn":   "failed",
				}
				if tc.Turn.Error != nil && strings.TrimSpace(tc.Turn.Error.Message) != "" {
					payload["error"] = redact.String(tc.Turn.Error.Message)
				}
				s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeStatus, payload)
			} else {
				s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeStatus, map[string]any{
					"status": "idle",
					"turn":   "completed",
				})
			}
		}
	case "error":
		var errMeta struct {
			WillRetry      *bool `json:"willRetry"`
			WillRetrySnake *bool `json:"will_retry"`
		}
		_ = json.Unmarshal(msg.Params, &errMeta)
		willRetryFalse := (errMeta.WillRetry != nil && !*errMeta.WillRetry) ||
			(errMeta.WillRetrySnake != nil && !*errMeta.WillRetrySnake)

		isRateLimit := isCodexRateLimitText(string(msg.Params))
		if isRateLimit {
			if s.cb.OnQuotaUpdate != nil {
				s.cb.OnQuotaUpdate(protocol.QuotaSnapshotItem{
					Harness:  protocol.HarnessKindCodex,
					ModelKey: s.model,
					Status:   protocol.QuotaStatusExhausted,
					Source:   "passive_event",
					Detail:   msg.Params,
				})
			}
			if s.cb.Emit != nil {
				s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeRateLimit, json.RawMessage(msg.Params))
			}
		} else if s.cb.Emit != nil {
			s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeError, json.RawMessage(msg.Params))
		}
		if willRetryFalse {
			s.mu.Lock()
			s.turnActive = false
			s.turnID = ""
			s.mu.Unlock()
			if s.cb.OnTurnFinished != nil {
				s.cb.OnTurnFinished()
			}
			if s.cb.Emit != nil {
				reason := "error"
				if isRateLimit {
					reason = "rate_limit"
				}
				s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeStatus, map[string]any{
					"status": "failed",
					"turn":   "failed",
					"reason": reason,
				})
			}
		}
	}
}

func (s *codexSession) handleItemCompleted(raw json.RawMessage) {
	var env struct {
		Item struct {
			Type      string `json:"type"`
			SavedPath string `json:"savedPath"`
			Prompt    string `json:"prompt"`
			Failure   *struct {
				Type               string `json:"type"`
				UsageLimitExceeded bool   `json:"usageLimitExceeded"`
				ResetsAt           int64  `json:"resetsAt"`
				Message            string `json:"message"`
			} `json:"failure"`
		} `json:"item"`
		Type      string `json:"type"`
		SavedPath string `json:"savedPath"`
		Prompt    string `json:"prompt"`
	}
	if json.Unmarshal(raw, &env) != nil {
		return
	}

	itemType := strings.ToLower(env.Item.Type)
	if itemType == "" {
		itemType = strings.ToLower(env.Type)
	}
	if itemType != "imagegeneration" && itemType != "image_generation" && env.Item.SavedPath == "" && env.SavedPath == "" {
		return
	}

	if env.Item.Failure != nil && (env.Item.Failure.UsageLimitExceeded || strings.Contains(strings.ToLower(env.Item.Failure.Type), "usagelimit")) {
		resetISO := ""
		if env.Item.Failure.ResetsAt > 0 {
			resetISO = time.Unix(env.Item.Failure.ResetsAt, 0).UTC().Format(time.RFC3339)
		}
		if s.cb.OnQuotaUpdate != nil {
			s.cb.OnQuotaUpdate(protocol.QuotaSnapshotItem{
				Harness:     protocol.HarnessKindCodex,
				ModelKey:    "gpt-image",
				UsedPercent: 100,
				Status:      protocol.QuotaStatusExhausted,
				ResetAt:     resetISO,
				Source:      "passive_event",
				Detail:      raw,
			})
		}
		if s.cb.Emit != nil {
			s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeRateLimit, json.RawMessage(raw))
		}
		return
	}

	savedPath := env.Item.SavedPath
	if savedPath == "" {
		savedPath = env.SavedPath
	}
	if savedPath == "" {
		return
	}

	// Copy generated image into `<worktree>/.agents/task/assets/` (FR-CAP-02, FR-CAP-03)
	srcPath := savedPath
	if !filepath.IsAbs(srcPath) && s.params.WorktreePath != "" {
		srcPath = filepath.Join(s.params.WorktreePath, srcPath)
	}
	data, err := os.ReadFile(srcPath)
	if err != nil {
		return
	}

	baseName := filepath.Base(srcPath)
	if baseName == "" || baseName == "." {
		baseName = fmt.Sprintf("design-%d.png", time.Now().UnixMilli())
	}
	relAssetPath := ".agents/task/assets/" + baseName
	destPath := srcPath
	if s.params.WorktreePath != "" {
		_ = gitops.EnsureAgentsExclude(s.params.WorktreePath)
		assetsDir := filepath.Join(s.params.WorktreePath, ".agents", "task", "assets")
		if os.MkdirAll(assetsDir, 0o755) == nil {
			destPath = filepath.Join(assetsDir, baseName)
			if filepath.Clean(destPath) != filepath.Clean(srcPath) {
				_ = os.WriteFile(destPath, data, 0o644)
			}
		}
	}

	b64 := ""
	if len(data) <= 4*1024*1024 {
		b64 = base64.StdEncoding.EncodeToString(data)
	}
	promptText := env.Item.Prompt
	if promptText == "" {
		promptText = env.Prompt
	}

	if s.cb.Emit != nil {
		s.cb.Emit(s.params.SessionID, s.params.TaskID, protocol.UnifiedEventTypeFileChange, map[string]any{
			"artifactKind": "image",
			"savedPath":    destPath,
			"relAssetPath": relAssetPath,
			"fileName":     baseName,
			"mimeType":     "image/png",
			"dataBase64":   b64,
			"prompt":       redact.String(promptText),
			"backend":      "codex-builtin",
		})
	}
}

func (s *codexSession) buildTurnStartParams(prompt string, files []adapters.StagedFile, includeCollab bool) map[string]any {
	return s.buildTurnStartParamsWithOpts(prompt, files, includeCollab, true)
}

func (s *codexSession) buildTurnStartParamsWithOpts(prompt string, files []adapters.StagedFile, includeCollab bool, includeTurnPerm bool) map[string]any {
	s.mu.Lock()
	model := s.model
	effort := s.effort
	permLevel := s.permLevel
	permDirty := s.permDirty
	turnPermUnsupported := s.turnPermUnsupported
	collabMode := s.collaborationMode
	collabUnsupported := s.collabModeUnsupported
	s.mu.Unlock()

	effectivePrompt := prompt
	if collabMode == "plan" && (!includeCollab || collabUnsupported) && effectivePrompt != "" &&
		!strings.HasPrefix(effectivePrompt, "[计划模式]") {
		effectivePrompt = codexPlanModeFallbackPrefix + effectivePrompt
	}

	inputs := make([]map[string]any, 0, len(files)+1)
	for _, f := range files {
		if strings.HasPrefix(f.MimeType, "image/") {
			inputs = append(inputs, map[string]any{"type": "localImage", "path": f.Path})
		} else {
			effectivePrompt = fmt.Sprintf("%s\n\n[Attached file: %s]", effectivePrompt, f.Path)
		}
	}
	inputs = append(inputs, map[string]any{"type": "text", "text": effectivePrompt})

	params := map[string]any{
		"threadId": s.threadID,
		"input":    inputs,
	}
	if model != "" {
		params["model"] = model
	}
	if effort != "" {
		params["effort"] = effort
	}
	hasLinkedWorktreeGit := (permLevel == "" ||
		permLevel == protocol.PermissionLevelAutoInWorktree ||
		permLevel == protocol.PermissionLevelApproveWrites) &&
		resolveGitCommonDir(s.params.WorktreePath) != ""
	permChangedFromInit := s.initialPermLevel != "" && permLevel != s.initialPermLevel
	if includeTurnPerm && !turnPermUnsupported && (permDirty || permChangedFromInit || hasLinkedWorktreeGit) {
		_, approvalPolicy := mapPermission(permLevel)
		params["approvalPolicy"] = approvalPolicy
		params["sandboxPolicy"] = buildCodexTurnSandboxPolicy(permLevel, s.params.WorktreePath)
	}
	if includeCollab && !collabUnsupported && collabMode != "" {
		var effortVal any
		if effort != "" {
			effortVal = effort
		}
		params["collaborationMode"] = map[string]any{
			"mode": collabMode,
			"settings": map[string]any{
				"model":                  model,
				"reasoning_effort":       effortVal,
				"developer_instructions": nil,
			},
		}
	}
	return params
}

func (s *codexSession) Send(ctx context.Context, prompt string, files []adapters.StagedFile) error {
	s.mu.Lock()
	s.turnStarting = true
	s.turnActive = true
	s.turnID = ""
	s.mu.Unlock()

	if s.cb.OnTurnStarted != nil {
		s.cb.OnTurnStarted()
	}
	includeCollab := true
	includeTurnPerm := true
	params := s.buildTurnStartParamsWithOpts(prompt, files, includeCollab, includeTurnPerm)

	callCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	resp, err := s.proc.Call(callCtx, "turn/start", params)
	if err != nil && params["collaborationMode"] != nil && isCodexCollaborationModeUnsupportedError(err) {
		s.mu.Lock()
		s.collabModeUnsupported = true
		s.mu.Unlock()
		includeCollab = false
		fallbackParams := s.buildTurnStartParamsWithOpts(prompt, files, includeCollab, includeTurnPerm)
		retryCtx, retryCancel := context.WithTimeout(ctx, 20*time.Second)
		defer retryCancel()
		resp, err = s.proc.Call(retryCtx, "turn/start", fallbackParams)
		params = fallbackParams
	}
	if err != nil && params["sandboxPolicy"] != nil && isCodexTurnPolicyUnsupportedError(err) {
		s.mu.Lock()
		s.turnPermUnsupported = true
		s.mu.Unlock()
		includeTurnPerm = false
		fallbackParams := s.buildTurnStartParamsWithOpts(prompt, files, includeCollab, includeTurnPerm)
		retryCtx, retryCancel := context.WithTimeout(ctx, 20*time.Second)
		defer retryCancel()
		resp, err = s.proc.Call(retryCtx, "turn/start", fallbackParams)
	}
	if err != nil {
		s.mu.Lock()
		s.turnStarting = false
		shouldFinish := s.turnActive
		s.turnActive = false
		s.turnID = ""
		s.mu.Unlock()
		if shouldFinish && s.cb.OnTurnFinished != nil {
			s.cb.OnTurnFinished()
		}
		return err
	}
	var out struct {
		Turn struct {
			ID string `json:"id"`
		} `json:"turn"`
	}
	_ = json.Unmarshal(resp.Result, &out)

	procDeadDuringStart := false
	modelKey := ""
	s.mu.Lock()
	s.turnStarting = false
	if out.Turn.ID != "" && s.turnActive {
		s.turnID = out.Turn.ID
	}
	if s.turnActive && !s.closed && (s.ctx == nil || s.ctx.Err() == nil) {
		select {
		case <-s.proc.Done():
			procDeadDuringStart = true
			s.turnActive = false
			s.turnID = ""
			modelKey = s.model
		default:
		}
	}
	s.mu.Unlock()
	if procDeadDuringStart {
		s.settleUnexpectedExit(s.proc, modelKey)
	}
	return nil
}

func (s *codexSession) Interrupt(ctx context.Context) error {
	s.mu.Lock()
	tid := s.threadID
	turnID := s.turnID
	s.mu.Unlock()
	if tid == "" || turnID == "" {
		return nil
	}
	iCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, err := s.proc.Call(iCtx, "turn/interrupt", map[string]any{
		"threadId": tid,
		"turnId":   turnID,
	})
	return err
}

func (s *codexSession) Steer(ctx context.Context, prompt string, files []adapters.StagedFile) error {
	if err := s.SteerNative(ctx, prompt, files); err == nil || errors.Is(err, adapters.ErrNativeSteerUnconfirmed) {
		return err
	}
	_ = s.Interrupt(ctx)
	return s.Send(ctx, prompt, files)
}

func (s *codexSession) SteerNative(ctx context.Context, prompt string, files []adapters.StagedFile) error {
	s.mu.Lock()
	tid, turnID, active := s.threadID, s.turnID, s.turnActive && !s.closed
	s.mu.Unlock()
	if !active || tid == "" || turnID == "" {
		return errors.New("no active Codex turn for native steer")
	}

	inputs := make([]map[string]any, 0, len(files)+1)
	for _, f := range files {
		if strings.HasPrefix(f.MimeType, "image/") {
			inputs = append(inputs, map[string]any{"type": "localImage", "path": f.Path})
		} else {
			prompt = fmt.Sprintf("%s\n\n[Attached file: %s]", prompt, f.Path)
		}
	}
	inputs = append(inputs, map[string]any{"type": "text", "text": prompt})
	callCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	response, err := s.proc.Call(callCtx, "turn/steer", map[string]any{
		"threadId": tid, "expectedTurnId": turnID, "input": inputs,
	})
	if err == nil {
		return nil
	}
	// Only a protocol-level rejection proves the adapter did not accept the input.
	var rejection struct {
		Code int `json:"code"`
	}
	if json.Unmarshal(response.Error, &rejection) == nil {
		switch rejection.Code {
		case -32600, -32601, -32602:
			return err
		}
	}
	return fmt.Errorf("%w: %v", adapters.ErrNativeSteerUnconfirmed, err)
}

func (s *codexSession) SetModel(model, effort string) error {
	s.mu.Lock()
	if model != "" {
		s.model = model
	}
	if effort != "" {
		s.effort = effort
	}
	s.mu.Unlock()
	return nil
}

func (s *codexSession) SetPermission(level protocol.PermissionLevel) error {
	s.mu.Lock()
	if s.permLevel != level {
		s.permLevel = level
		s.permDirty = true
	}
	s.mu.Unlock()
	return nil
}

func (s *codexSession) SetCollaborationMode(mode string) {
	s.mu.Lock()
	s.collaborationMode = normalizeCollaborationMode(mode)
	s.mu.Unlock()
}

func (s *codexSession) ExternalThreadID() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.threadID
}

// Close gracefully unsubscribes the active Codex thread (immediately releasing Codex's
// single-writer lock on the thread SQLite/rollout) before tearing down the app-server process tree
// and any custom channel bridge/launcher resources.
func (s *codexSession) Close() error {
	var closeErr error
	s.closeOnce.Do(func() {
		s.mu.Lock()
		s.closed = true
		s.turnActive = false
		s.turnStarting = false
		tid := s.threadID
		proc := s.proc
		launch := s.launch
		s.mu.Unlock()

		if proc != nil {
			if tid != "" {
				select {
				case <-proc.Done():
				default:
					uCtx, cancel := context.WithTimeout(context.Background(), 2500*time.Millisecond)
					_, _ = proc.Call(uCtx, "thread/unsubscribe", map[string]any{
						"threadId": tid,
					})
					cancel()
				}
			}
			closeErr = proc.Close()
		}
		if launch != nil {
			_ = launch.Close()
		}
	})
	return closeErr
}
