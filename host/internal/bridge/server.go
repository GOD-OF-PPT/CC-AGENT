package bridge

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/redact"
)

var versionSuffixRe = regexp.MustCompile(`(?i)/v\d+[a-z0-9_-]*$`)

// ResolveAnthropicBase strips a trailing `/v1` or `/` so appending `/v1/messages`
// (whether by Claude Code SDK or by the bridge) never produces `/v1/v1/messages`.
func ResolveAnthropicBase(baseURL string) string {
	b := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if strings.HasSuffix(strings.ToLower(b), "/v1/messages") {
		b = b[:len(b)-len("/v1/messages")]
	} else if strings.HasSuffix(strings.ToLower(b), "/v1") {
		b = b[:len(b)-len("/v1")]
	}
	return strings.TrimRight(b, "/")
}

// ResolveOpenAIEndpoint appends `/chat/completions`, `/responses`, or `/models` intelligently:
// - If baseURL has no path (e.g. `https://api.deepseek.com`), inserts `/v1` before suffix.
// - If baseURL already has a versioned or custom API prefix (e.g. `.../v1`, `.../api/paas/v4`, `.../openai`), appends suffix directly.
func ResolveOpenAIEndpoint(baseURL, suffix string) string {
	b := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if !strings.HasPrefix(suffix, "/") {
		suffix = "/" + suffix
	}
	u, err := url.Parse(b)
	if err != nil || u.Path == "" || u.Path == "/" {
		return b + "/v1" + suffix
	}
	if versionSuffixRe.MatchString(u.Path) {
		return b + suffix
	}
	return b + suffix
}

type ServerConfig struct {
	Channel        protocol.RuntimeChannelConfig
	HTTPClient     *http.Client
	DefaultMaxToks int
}

// Server runs an ephemeral loopback (`127.0.0.1:<random>`) protocol translation proxy
// protected by a random per-session bearer/api-key secret.
type Server struct {
	cfg        ServerConfig
	localToken string
	baseURL    string
	ln         net.Listener
	srv        *http.Server
	seq        atomic.Int64

	histMu    sync.Mutex
	histOrder []string
	histMap   map[string][]CanonicalMessage
}

func randomHex(nBytes int) string {
	buf := make([]byte, nBytes)
	_, _ = rand.Read(buf)
	return hex.EncodeToString(buf)
}

func NewServer(cfg ServerConfig) (*Server, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("bridge listen loopback: %w", err)
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{Timeout: 15 * time.Minute}
	}
	if cfg.DefaultMaxToks <= 0 {
		if cfg.Channel.MaxOutputTokens > 0 {
			cfg.DefaultMaxToks = int(cfg.Channel.MaxOutputTokens)
		} else {
			cfg.DefaultMaxToks = 16384
		}
	}

	s := &Server{
		cfg:        cfg,
		localToken: "cc_local_" + randomHex(24),
		baseURL:    "http://" + ln.Addr().String(),
		ln:         ln,
		histMap:    make(map[string][]CanonicalMessage),
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/v1/messages/count_tokens", s.authWrap(s.handleAnthropicCountTokens))
	mux.HandleFunc("/messages/count_tokens", s.authWrap(s.handleAnthropicCountTokens))
	mux.HandleFunc("/v1/messages", s.authWrap(s.handleAnthropicMessages))
	mux.HandleFunc("/messages", s.authWrap(s.handleAnthropicMessages))
	mux.HandleFunc("/v1/responses", s.authWrap(s.handleOpenAIResponses))
	mux.HandleFunc("/responses", s.authWrap(s.handleOpenAIResponses))
	mux.HandleFunc("/v1/models", s.authWrap(s.handleModelsStub))
	mux.HandleFunc("/models", s.authWrap(s.handleModelsStub))

	s.srv = &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 15 * time.Second,
	}
	go func() {
		_ = s.srv.Serve(ln)
	}()
	return s, nil
}

// BaseURL returns `http://127.0.0.1:<port>` (suitable for ANTHROPIC_BASE_URL; append `/v1` for Codex base_url).
func (s *Server) BaseURL() string { return s.baseURL }

// LocalToken returns the session-scoped authentication token required by the loopback server.
func (s *Server) LocalToken() string { return s.localToken }

func (s *Server) Close() error {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = s.srv.Shutdown(ctx)
	return s.ln.Close()
}

func (s *Server) authWrap(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		got := ""
		if auth := strings.TrimSpace(r.Header.Get("Authorization")); auth != "" {
			if strings.HasPrefix(strings.ToLower(auth), "bearer ") {
				got = strings.TrimSpace(auth[7:])
			} else {
				got = auth
			}
		}
		if got == "" {
			got = strings.TrimSpace(r.Header.Get("x-api-key"))
		}
		if got != s.localToken {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"message":"invalid local bridge token","type":"authentication_error"}}`))
			return
		}
		next(w, r)
	}
}

func (s *Server) loadHistory(prevID string) []CanonicalMessage {
	if prevID == "" {
		return nil
	}
	s.histMu.Lock()
	defer s.histMu.Unlock()
	src, ok := s.histMap[prevID]
	if !ok {
		return nil
	}
	out := make([]CanonicalMessage, len(src))
	copy(out, src)
	return out
}

func (s *Server) saveHistory(respID string, msgs []CanonicalMessage) {
	if respID == "" {
		return
	}
	s.histMu.Lock()
	defer s.histMu.Unlock()
	cp := make([]CanonicalMessage, len(msgs))
	copy(cp, msgs)
	if _, exists := s.histMap[respID]; !exists {
		s.histOrder = append(s.histOrder, respID)
		for len(s.histOrder) > 64 {
			oldest := s.histOrder[0]
			s.histOrder = s.histOrder[1:]
			delete(s.histMap, oldest)
		}
	}
	s.histMap[respID] = cp
}

func (s *Server) handleModelsStub(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write([]byte(`{"object":"list","data":[]}`))
}

func (s *Server) handleAnthropicCountTokens(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(io.LimitReader(r.Body, 16<<20))
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]int{
		"input_tokens": EstimateRequestTokens(body),
	})
}

func writeBridgeError(w http.ResponseWriter, format string, err error) {
	status := http.StatusBadGateway
	msg := redact.String(err.Error())
	var upErr *UpstreamError
	if errors.As(err, &upErr) && upErr.StatusCode >= 400 {
		status = upErr.StatusCode
		msg = redact.String(upErr.Body)
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if format == "anthropic" {
		errType := "api_error"
		if status == http.StatusTooManyRequests || status == http.StatusPaymentRequired {
			errType = "rate_limit_error"
		} else if status == http.StatusUnauthorized || status == http.StatusForbidden {
			errType = "authentication_error"
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"type": "error",
			"error": map[string]any{
				"type":    errType,
				"message": msg,
			},
		})
		return
	}
	code := "upstream_error"
	if status == http.StatusTooManyRequests || status == http.StatusPaymentRequired {
		code = "rate_limit_exceeded"
	}
	_ = json.NewEncoder(w).Encode(map[string]any{
		"error": map[string]any{
			"message": msg,
			"type":    code,
			"code":    code,
		},
	})
}

func writeSSE(w http.ResponseWriter, flusher http.Flusher, eventName string, payload any) {
	data, _ := json.Marshal(payload)
	if eventName != "" {
		_, _ = fmt.Fprintf(w, "event: %s\n", eventName)
	}
	_, _ = fmt.Fprintf(w, "data: %s\n\n", data)
	if flusher != nil {
		flusher.Flush()
	}
}

func (s *Server) handleAnthropicMessages(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(io.LimitReader(r.Body, 32<<20))
	if err != nil {
		writeBridgeError(w, "anthropic", err)
		return
	}
	req, err := ParseAnthropicRequest(body)
	if err != nil {
		writeBridgeError(w, "anthropic", err)
		return
	}
	if req.MaxTokens <= 0 {
		req.MaxTokens = s.cfg.DefaultMaxToks
	}

	if !req.Stream {
		var textBuf strings.Builder
		var thinkBuf strings.Builder
		type accTool struct {
			id   string
			name string
			args strings.Builder
		}
		var tools []*accTool
		toolByIdx := map[int]*accTool{}
		inToks, outToks := 0, 0
		stopReason := "end_turn"

		err := s.executeUpstream(r.Context(), req, func(ev CanonicalStreamEvent) error {
			switch ev.Type {
			case EventThinkingDelta:
				thinkBuf.WriteString(ev.Text)
			case EventTextDelta:
				textBuf.WriteString(ev.Text)
			case EventToolStart:
				id := ev.ToolCallID
				if id == "" {
					id = fmt.Sprintf("toolu_%s", randomHex(8))
				}
				t := &accTool{id: id, name: ev.ToolName}
				tools = append(tools, t)
				toolByIdx[ev.ToolIndex] = t
			case EventToolArgsDelta:
				if t := toolByIdx[ev.ToolIndex]; t != nil {
					t.args.WriteString(ev.Text)
				}
			case EventUsage:
				if ev.InputTokens > 0 {
					inToks = ev.InputTokens
				}
				if ev.OutputTokens > 0 {
					outToks = ev.OutputTokens
				}
			case EventFinish:
				if ev.StopReason != "" {
					stopReason = ev.StopReason
				}
			}
			return nil
		})
		if err != nil {
			writeBridgeError(w, "anthropic", err)
			return
		}
		var content []map[string]any
		if thinkBuf.Len() > 0 {
			content = append(content, map[string]any{"type": "thinking", "thinking": thinkBuf.String()})
		}
		if textBuf.Len() > 0 || len(tools) == 0 {
			content = append(content, map[string]any{"type": "text", "text": textBuf.String()})
		}
		for _, t := range tools {
			var parsedInput any = map[string]any{}
			_ = json.Unmarshal([]byte(ensureValidJSONObjectString(t.args.String())), &parsedInput)
			content = append(content, map[string]any{
				"type":  "tool_use",
				"id":    t.id,
				"name":  t.name,
				"input": parsedInput,
			})
		}
		if len(tools) > 0 {
			stopReason = "tool_use"
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id":          "msg_" + randomHex(10),
			"type":        "message",
			"role":        "assistant",
			"model":       req.Model,
			"content":     content,
			"stop_reason": stopReason,
			"usage": map[string]int{
				"input_tokens":  inToks,
				"output_tokens": outToks,
			},
		})
		return
	}

	flusher, _ := w.(http.Flusher)
	headerSent := false
	msgID := "msg_" + randomHex(10)
	nextBlockIdx := 0
	openBlockIdx := -1
	openBlockKind := ""
	toolBlockByUpstreamIdx := map[int]int{}
	toolHasArgs := map[int]bool{}
	hasAnyTool := false
	inToks, outToks := EstimateRequestTokens(body), 0
	stopReason := "end_turn"

	ensureHeader := func() {
		if headerSent {
			return
		}
		headerSent = true
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Connection", "keep-alive")
		w.WriteHeader(http.StatusOK)
		writeSSE(w, flusher, "message_start", map[string]any{
			"type": "message_start",
			"message": map[string]any{
				"id":            msgID,
				"type":          "message",
				"role":          "assistant",
				"model":         req.Model,
				"content":       []any{},
				"stop_reason":   nil,
				"stop_sequence": nil,
				"usage":         map[string]int{"input_tokens": inToks, "output_tokens": 0},
			},
		})
	}

	closeOpenBlock := func() {
		if openBlockIdx < 0 {
			return
		}
		if openBlockKind == "tool_use" && !toolHasArgs[openBlockIdx] {
			writeSSE(w, flusher, "content_block_delta", map[string]any{
				"type":  "content_block_delta",
				"index": openBlockIdx,
				"delta": map[string]any{"type": "input_json_delta", "partial_json": "{}"},
			})
		}
		writeSSE(w, flusher, "content_block_stop", map[string]any{
			"type":  "content_block_stop",
			"index": openBlockIdx,
		})
		openBlockIdx = -1
		openBlockKind = ""
	}

	err = s.executeUpstream(r.Context(), req, func(ev CanonicalStreamEvent) error {
		switch ev.Type {
		case EventUsage:
			if ev.InputTokens > 0 {
				inToks = ev.InputTokens
			}
			if ev.OutputTokens > 0 {
				outToks = ev.OutputTokens
			}
		case EventThinkingDelta:
			if ev.Text == "" {
				return nil
			}
			ensureHeader()
			if openBlockKind != "thinking" {
				closeOpenBlock()
				openBlockIdx = nextBlockIdx
				nextBlockIdx++
				openBlockKind = "thinking"
				writeSSE(w, flusher, "content_block_start", map[string]any{
					"type":          "content_block_start",
					"index":         openBlockIdx,
					"content_block": map[string]any{"type": "thinking", "thinking": ""},
				})
			}
			writeSSE(w, flusher, "content_block_delta", map[string]any{
				"type":  "content_block_delta",
				"index": openBlockIdx,
				"delta": map[string]any{"type": "thinking_delta", "thinking": ev.Text},
			})
		case EventTextDelta:
			if ev.Text == "" {
				return nil
			}
			ensureHeader()
			if openBlockKind != "text" {
				closeOpenBlock()
				openBlockIdx = nextBlockIdx
				nextBlockIdx++
				openBlockKind = "text"
				writeSSE(w, flusher, "content_block_start", map[string]any{
					"type":          "content_block_start",
					"index":         openBlockIdx,
					"content_block": map[string]any{"type": "text", "text": ""},
				})
			}
			writeSSE(w, flusher, "content_block_delta", map[string]any{
				"type":  "content_block_delta",
				"index": openBlockIdx,
				"delta": map[string]any{"type": "text_delta", "text": ev.Text},
			})
		case EventToolStart:
			ensureHeader()
			closeOpenBlock()
			hasAnyTool = true
			callID := ev.ToolCallID
			if callID == "" {
				callID = "toolu_" + randomHex(8)
			}
			openBlockIdx = nextBlockIdx
			nextBlockIdx++
			openBlockKind = "tool_use"
			toolBlockByUpstreamIdx[ev.ToolIndex] = openBlockIdx
			writeSSE(w, flusher, "content_block_start", map[string]any{
				"type":  "content_block_start",
				"index": openBlockIdx,
				"content_block": map[string]any{
					"type":  "tool_use",
					"id":    callID,
					"name":  ev.ToolName,
					"input": map[string]any{},
				},
			})
		case EventToolArgsDelta:
			if ev.Text == "" {
				return nil
			}
			ensureHeader()
			bIdx, ok := toolBlockByUpstreamIdx[ev.ToolIndex]
			if !ok {
				bIdx = openBlockIdx
			}
			if bIdx >= 0 {
				toolHasArgs[bIdx] = true
				writeSSE(w, flusher, "content_block_delta", map[string]any{
					"type":  "content_block_delta",
					"index": bIdx,
					"delta": map[string]any{"type": "input_json_delta", "partial_json": ev.Text},
				})
			}
		case EventToolEnd:
			if bIdx, ok := toolBlockByUpstreamIdx[ev.ToolIndex]; ok && openBlockIdx == bIdx {
				closeOpenBlock()
			}
		case EventFinish:
			if ev.StopReason != "" {
				stopReason = ev.StopReason
			}
		}
		return nil
	})

	if err != nil {
		if !headerSent {
			writeBridgeError(w, "anthropic", err)
			return
		}
		closeOpenBlock()
		writeSSE(w, flusher, "error", map[string]any{
			"type": "error",
			"error": map[string]any{
				"type":    "api_error",
				"message": redact.String(err.Error()),
			},
		})
		return
	}

	ensureHeader()
	if nextBlockIdx == 0 {
		writeSSE(w, flusher, "content_block_start", map[string]any{
			"type":          "content_block_start",
			"index":         0,
			"content_block": map[string]any{"type": "text", "text": ""},
		})
		writeSSE(w, flusher, "content_block_stop", map[string]any{"type": "content_block_stop", "index": 0})
	} else {
		closeOpenBlock()
	}
	if hasAnyTool {
		stopReason = "tool_use"
	}
	writeSSE(w, flusher, "message_delta", map[string]any{
		"type":  "message_delta",
		"delta": map[string]any{"stop_reason": stopReason, "stop_sequence": nil},
		"usage": map[string]int{"output_tokens": outToks},
	})
	writeSSE(w, flusher, "message_stop", map[string]any{"type": "message_stop"})
}

func (s *Server) handleOpenAIResponses(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(io.LimitReader(r.Body, 32<<20))
	if err != nil {
		writeBridgeError(w, "openai", err)
		return
	}
	req, err := ParseResponsesRequest(body)
	if err != nil {
		writeBridgeError(w, "openai", err)
		return
	}
	if req.MaxTokens <= 0 {
		req.MaxTokens = s.cfg.DefaultMaxToks
	}

	// Stitch prior conversation turns if Codex sent previous_response_id
	if req.PreviousResponseID != "" {
		if prev := s.loadHistory(req.PreviousResponseID); len(prev) > 0 {
			combined := make([]CanonicalMessage, 0, len(prev)+len(req.Messages))
			combined = append(combined, prev...)
			combined = append(combined, req.Messages...)
			req.Messages = combined
		}
	}

	respID := fmt.Sprintf("resp_%d_%s", s.seq.Add(1), randomHex(6))
	createdAt := time.Now().Unix()

	type respToolAcc struct {
		itemID    string
		callID    string
		name      string
		outputIdx int
		args      strings.Builder
		done      bool
	}

	headerSent := false
	flusher, _ := w.(http.Flusher)
	nextOutIdx := 0

	msgItemID := ""
	msgOutIdx := -1
	var textBuf strings.Builder

	reasonItemID := ""
	reasonOutIdx := -1
	var reasonBuf strings.Builder

	var toolOrder []*respToolAcc
	toolByUpIdx := map[int]*respToolAcc{}
	var finalOutputItems []map[string]any
	var assistantHistoryBlocks []CanonicalBlock
	inToks, outToks := 0, 0

	emitEvent := func(evType string, payload map[string]any) {
		if !req.Stream {
			return
		}
		payload["type"] = evType
		writeSSE(w, flusher, evType, payload)
	}

	ensureHeader := func() {
		if headerSent || !req.Stream {
			headerSent = true
			return
		}
		headerSent = true
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Connection", "keep-alive")
		w.WriteHeader(http.StatusOK)
		baseResp := map[string]any{
			"id":         respID,
			"object":     "response",
			"created_at": createdAt,
			"status":     "in_progress",
			"model":      req.Model,
			"output":     []any{},
		}
		emitEvent("response.created", map[string]any{"response": baseResp})
		emitEvent("response.in_progress", map[string]any{"response": baseResp})
	}

	closeReasoningItem := func() {
		if reasonOutIdx < 0 {
			return
		}
		summaryText := reasonBuf.String()
		itemObj := map[string]any{
			"id":     reasonItemID,
			"type":   "reasoning",
			"status": "completed",
			"summary": []map[string]any{
				{"type": "summary_text", "text": summaryText},
			},
		}
		emitEvent("response.reasoning_summary_text.done", map[string]any{
			"item_id":       reasonItemID,
			"output_index":  reasonOutIdx,
			"summary_index": 0,
			"text":          summaryText,
		})
		emitEvent("response.output_item.done", map[string]any{
			"output_index": reasonOutIdx,
			"item":         itemObj,
		})
		finalOutputItems = append(finalOutputItems, itemObj)
		reasonOutIdx = -1
	}

	closeMessageItem := func() {
		if msgOutIdx < 0 {
			return
		}
		fullText := textBuf.String()
		partObj := map[string]any{
			"type":        "output_text",
			"text":        fullText,
			"annotations": []any{},
		}
		itemObj := map[string]any{
			"id":      msgItemID,
			"type":    "message",
			"status":  "completed",
			"role":    "assistant",
			"content": []map[string]any{partObj},
		}
		emitEvent("response.output_text.done", map[string]any{
			"item_id":       msgItemID,
			"output_index":  msgOutIdx,
			"content_index": 0,
			"text":          fullText,
		})
		emitEvent("response.content_part.done", map[string]any{
			"item_id":       msgItemID,
			"output_index":  msgOutIdx,
			"content_index": 0,
			"part":          partObj,
		})
		emitEvent("response.output_item.done", map[string]any{
			"output_index": msgOutIdx,
			"item":         itemObj,
		})
		finalOutputItems = append(finalOutputItems, itemObj)
		if fullText != "" {
			assistantHistoryBlocks = append(assistantHistoryBlocks, CanonicalBlock{Kind: BlockText, Text: fullText})
		}
		msgOutIdx = -1
	}

	closeToolItem := func(t *respToolAcc) {
		if t == nil || t.done {
			return
		}
		t.done = true
		argsStr := ensureValidJSONObjectString(t.args.String())
		itemObj := map[string]any{
			"id":        t.itemID,
			"type":      "function_call",
			"status":    "completed",
			"call_id":   t.callID,
			"name":      t.name,
			"arguments": argsStr,
		}
		emitEvent("response.function_call_arguments.done", map[string]any{
			"item_id":      t.itemID,
			"output_index": t.outputIdx,
			"arguments":    argsStr,
		})
		emitEvent("response.output_item.done", map[string]any{
			"output_index": t.outputIdx,
			"item":         itemObj,
		})
		finalOutputItems = append(finalOutputItems, itemObj)
		assistantHistoryBlocks = append(assistantHistoryBlocks, CanonicalBlock{
			Kind:              BlockToolUse,
			ToolCallID:        t.callID,
			ToolName:          t.name,
			ToolArgumentsJSON: argsStr,
		})
	}

	err = s.executeUpstream(r.Context(), req, func(ev CanonicalStreamEvent) error {
		switch ev.Type {
		case EventUsage:
			if ev.InputTokens > 0 {
				inToks = ev.InputTokens
			}
			if ev.OutputTokens > 0 {
				outToks = ev.OutputTokens
			}
		case EventThinkingDelta:
			if ev.Text == "" {
				return nil
			}
			ensureHeader()
			if reasonOutIdx < 0 {
				reasonItemID = "rs_" + randomHex(8)
				reasonOutIdx = nextOutIdx
				nextOutIdx++
				reasonBuf.Reset()
				emitEvent("response.output_item.added", map[string]any{
					"output_index": reasonOutIdx,
					"item": map[string]any{
						"id":      reasonItemID,
						"type":    "reasoning",
						"status":  "in_progress",
						"summary": []any{},
					},
				})
			}
			reasonBuf.WriteString(ev.Text)
			emitEvent("response.reasoning_summary_text.delta", map[string]any{
				"item_id":       reasonItemID,
				"output_index":  reasonOutIdx,
				"summary_index": 0,
				"delta":         ev.Text,
			})
		case EventTextDelta:
			if ev.Text == "" {
				return nil
			}
			ensureHeader()
			closeReasoningItem()
			if msgOutIdx < 0 {
				msgItemID = "msg_" + randomHex(8)
				msgOutIdx = nextOutIdx
				nextOutIdx++
				textBuf.Reset()
				emitEvent("response.output_item.added", map[string]any{
					"output_index": msgOutIdx,
					"item": map[string]any{
						"id":      msgItemID,
						"type":    "message",
						"status":  "in_progress",
						"role":    "assistant",
						"content": []any{},
					},
				})
				emitEvent("response.content_part.added", map[string]any{
					"item_id":       msgItemID,
					"output_index":  msgOutIdx,
					"content_index": 0,
					"part":          map[string]any{"type": "output_text", "text": "", "annotations": []any{}},
				})
			}
			textBuf.WriteString(ev.Text)
			emitEvent("response.output_text.delta", map[string]any{
				"item_id":       msgItemID,
				"output_index":  msgOutIdx,
				"content_index": 0,
				"delta":         ev.Text,
			})
		case EventToolStart:
			ensureHeader()
			closeReasoningItem()
			closeMessageItem()
			callID := ev.ToolCallID
			if callID == "" {
				callID = "call_" + randomHex(8)
			}
			itemID := "fc_" + randomHex(8)
			outIdx := nextOutIdx
			nextOutIdx++
			acc := &respToolAcc{
				itemID:    itemID,
				callID:    callID,
				name:      ev.ToolName,
				outputIdx: outIdx,
			}
			toolOrder = append(toolOrder, acc)
			toolByUpIdx[ev.ToolIndex] = acc
			emitEvent("response.output_item.added", map[string]any{
				"output_index": outIdx,
				"item": map[string]any{
					"id":        itemID,
					"type":      "function_call",
					"status":    "in_progress",
					"call_id":   callID,
					"name":      ev.ToolName,
					"arguments": "",
				},
			})
		case EventToolArgsDelta:
			if ev.Text == "" {
				return nil
			}
			ensureHeader()
			if acc := toolByUpIdx[ev.ToolIndex]; acc != nil {
				acc.args.WriteString(ev.Text)
				emitEvent("response.function_call_arguments.delta", map[string]any{
					"item_id":      acc.itemID,
					"output_index": acc.outputIdx,
					"delta":        ev.Text,
				})
			}
		case EventToolEnd:
			if acc := toolByUpIdx[ev.ToolIndex]; acc != nil {
				closeToolItem(acc)
			}
		}
		return nil
	})

	if err != nil {
		if !headerSent || !req.Stream {
			writeBridgeError(w, "openai", err)
			return
		}
		code := "upstream_error"
		var upErr *UpstreamError
		if errors.As(err, &upErr) && (upErr.StatusCode == http.StatusTooManyRequests || upErr.StatusCode == http.StatusPaymentRequired) {
			code = "rate_limit_exceeded"
		}
		emitEvent("response.failed", map[string]any{
			"response": map[string]any{
				"id":     respID,
				"object": "response",
				"status": "failed",
				"error": map[string]any{
					"code":    code,
					"message": redact.String(err.Error()),
				},
			},
		})
		return
	}

	ensureHeader()
	closeReasoningItem()
	closeMessageItem()
	for _, acc := range toolOrder {
		closeToolItem(acc)
	}

	if len(assistantHistoryBlocks) > 0 {
		updated := make([]CanonicalMessage, 0, len(req.Messages)+1)
		updated = append(updated, req.Messages...)
		updated = append(updated, CanonicalMessage{
			Role:   "assistant",
			Blocks: assistantHistoryBlocks,
		})
		s.saveHistory(respID, updated)
	}

	completedObj := map[string]any{
		"id":         respID,
		"object":     "response",
		"created_at": createdAt,
		"status":     "completed",
		"model":      req.Model,
		"output":     finalOutputItems,
		"usage": map[string]int{
			"input_tokens":  inToks,
			"output_tokens": outToks,
			"total_tokens":  inToks + outToks,
		},
	}

	if !req.Stream {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(completedObj)
		return
	}
	emitEvent("response.completed", map[string]any{"response": completedObj})
}

// ResolveEffectiveWireProtocol maps `auto` (multi-protocol gateway) to a concrete wire protocol
// using the model family first (Claude -> /v1/messages, GPT/o-series/Codex -> /v1/responses,
// other models -> /chat/completions) and falling back to carrier harness native protocol.
func ResolveEffectiveWireProtocol(
	configured protocol.ChannelWireProtocol,
	harness protocol.HarnessKind,
	model string,
) protocol.ChannelWireProtocol {
	switch configured {
	case protocol.ChannelWireProtocolAnthropicMessages,
		protocol.ChannelWireProtocolOpenaiResponses,
		protocol.ChannelWireProtocolOpenaiChatCompletions,
		protocol.ChannelWireProtocolFactorySubscription:
		return configured
	}

	raw := strings.ToLower(strings.TrimSpace(model))
	bare := strings.TrimPrefix(strings.TrimPrefix(raw, "custom:"), "cc-channel/")
	short := bare
	if idx := strings.LastIndexByte(bare, '/'); idx >= 0 {
		short = bare[idx+1:]
	}

	if short != "" && short != "default" && short != "auto" {
		if strings.HasPrefix(bare, "anthropic/") ||
			strings.Contains(short, "claude") ||
			strings.HasPrefix(short, "opus") ||
			strings.HasPrefix(short, "sonnet") ||
			strings.HasPrefix(short, "haiku") {
			return protocol.ChannelWireProtocolAnthropicMessages
		}
		if strings.HasPrefix(bare, "openai/") ||
			strings.HasPrefix(short, "gpt-") ||
			strings.HasPrefix(short, "gpt4") ||
			strings.HasPrefix(short, "gpt5") ||
			strings.HasPrefix(short, "gpt6") ||
			strings.HasPrefix(short, "chatgpt-") ||
			strings.Contains(short, "codex") ||
			isOpenAIReasoningSlug(short) {
			return protocol.ChannelWireProtocolOpenaiResponses
		}
		return protocol.ChannelWireProtocolOpenaiChatCompletions
	}

	switch harness {
	case protocol.HarnessKindClaude:
		return protocol.ChannelWireProtocolAnthropicMessages
	case protocol.HarnessKindCodex:
		return protocol.ChannelWireProtocolOpenaiResponses
	default:
		return protocol.ChannelWireProtocolOpenaiChatCompletions
	}
}

func isOpenAIReasoningSlug(s string) bool {
	if len(s) < 2 || s[0] != 'o' {
		return false
	}
	if s[1] != '1' && s[1] != '3' && s[1] != '4' {
		return false
	}
	return len(s) == 2 || s[2] == '-' || s[2] == '_'
}

func (s *Server) applyUpstreamHeaders(req *http.Request, wire protocol.ChannelWireProtocol) {
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "text/event-stream")
	ch := s.cfg.Channel
	apiKey := strings.TrimSpace(ch.ApiKey)
	if apiKey != "" && ch.AuthMode != protocol.ChannelAuthModeNone {
		switch ch.AuthMode {
		case protocol.ChannelAuthModeXApiKey:
			req.Header.Set("x-api-key", apiKey)
		default:
			req.Header.Set("Authorization", "Bearer "+apiKey)
		}
	}
	if wire == protocol.ChannelWireProtocolAnthropicMessages {
		req.Header.Set("anthropic-version", "2023-06-01")
	}
	for _, h := range ch.CustomHeaders {
		k := strings.TrimSpace(h.Key)
		if k != "" {
			req.Header.Set(k, h.Value)
		}
	}
}

func (s *Server) executeUpstream(
	ctx context.Context,
	req *CanonicalTurnRequest,
	emit func(CanonicalStreamEvent) error,
) error {
	effectiveWire := ResolveEffectiveWireProtocol(s.cfg.Channel.WireProtocol, "", req.Model)
	switch effectiveWire {
	case protocol.ChannelWireProtocolAnthropicMessages:
		return s.callAnthropicUpstream(ctx, req, emit)
	case protocol.ChannelWireProtocolOpenaiResponses:
		return s.callResponsesUpstream(ctx, req, emit)
	default:
		return s.callChatCompletionsUpstream(ctx, req, emit)
	}
}

func readSSEStream(r io.Reader, onEvent func(eventName, data string) error) error {
	br := bufio.NewReaderSize(r, 64*1024)
	var curEvent string
	var dataLines []string

	flush := func() error {
		if len(dataLines) == 0 {
			curEvent = ""
			return nil
		}
		joined := strings.Join(dataLines, "\n")
		ev := curEvent
		curEvent = ""
		dataLines = dataLines[:0]
		return onEvent(ev, joined)
	}

	for {
		line, err := br.ReadString('\n')
		if len(line) > 0 {
			trimmed := strings.TrimRight(line, "\r\n")
			if trimmed == "" {
				if ferr := flush(); ferr != nil {
					return ferr
				}
			} else if strings.HasPrefix(trimmed, "event:") {
				curEvent = strings.TrimSpace(trimmed[6:])
			} else if strings.HasPrefix(trimmed, "data:") {
				val := trimmed[5:]
				if strings.HasPrefix(val, " ") {
					val = val[1:]
				}
				dataLines = append(dataLines, val)
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				return flush()
			}
			return err
		}
	}
}

func (s *Server) doUpstreamPost(ctx context.Context, endpoint string, payload any) (*http.Response, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	wire := s.cfg.Channel.WireProtocol
	if strings.HasSuffix(endpoint, "/v1/messages") {
		wire = protocol.ChannelWireProtocolAnthropicMessages
	} else if strings.HasSuffix(endpoint, "/responses") {
		wire = protocol.ChannelWireProtocolOpenaiResponses
	}
	s.applyUpstreamHeaders(httpReq, wire)
	resp, err := s.cfg.HTTPClient.Do(httpReq)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 400 {
		defer resp.Body.Close()
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
		return nil, &UpstreamError{
			StatusCode: resp.StatusCode,
			Body:       strings.TrimSpace(string(errBody)),
		}
	}
	return resp, nil
}

func (s *Server) callChatCompletionsUpstream(
	ctx context.Context,
	req *CanonicalTurnRequest,
	emit func(CanonicalStreamEvent) error,
) error {
	endpoint := ResolveOpenAIEndpoint(s.cfg.Channel.BaseUrl, "/chat/completions")

	var messages []map[string]any
	if strings.TrimSpace(req.System) != "" {
		messages = append(messages, map[string]any{
			"role":    "system",
			"content": req.System,
		})
	}

	for _, m := range req.Messages {
		if m.Role == "assistant" {
			var textParts []string
			var toolCalls []map[string]any
			for _, b := range m.Blocks {
				switch b.Kind {
				case BlockText:
					if b.Text != "" {
						textParts = append(textParts, b.Text)
					}
				case BlockToolUse:
					callID := b.ToolCallID
					if callID == "" {
						callID = "call_" + randomHex(6)
					}
					toolCalls = append(toolCalls, map[string]any{
						"id":   callID,
						"type": "function",
						"function": map[string]any{
							"name":      b.ToolName,
							"arguments": ensureValidJSONObjectString(b.ToolArgumentsJSON),
						},
					})
				}
			}
			if len(textParts) == 0 && len(toolCalls) == 0 {
				continue
			}
			msgObj := map[string]any{"role": "assistant"}
			if len(textParts) > 0 {
				msgObj["content"] = strings.Join(textParts, "\n")
			} else {
				msgObj["content"] = nil
			}
			if len(toolCalls) > 0 {
				msgObj["tool_calls"] = toolCalls
			}
			messages = append(messages, msgObj)
			continue
		}

		// User role: emit tool results as role="tool" messages and user text/images as role="user"
		var userParts []map[string]any
		hasImage := false
		var plainTexts []string
		flushUserParts := func() {
			if len(userParts) == 0 {
				return
			}
			if !hasImage && len(plainTexts) == len(userParts) {
				messages = append(messages, map[string]any{
					"role":    "user",
					"content": strings.Join(plainTexts, "\n"),
				})
			} else {
				cp := make([]map[string]any, len(userParts))
				copy(cp, userParts)
				messages = append(messages, map[string]any{
					"role":    "user",
					"content": cp,
				})
			}
			userParts = userParts[:0]
			plainTexts = plainTexts[:0]
			hasImage = false
		}

		for _, b := range m.Blocks {
			switch b.Kind {
			case BlockToolResult:
				flushUserParts()
				content := b.Text
				if content == "" {
					content = "(empty)"
				}
				messages = append(messages, map[string]any{
					"role":         "tool",
					"tool_call_id": b.ToolCallID,
					"content":      content,
				})
			case BlockText:
				userParts = append(userParts, map[string]any{"type": "text", "text": b.Text})
				plainTexts = append(plainTexts, b.Text)
			case BlockImage:
				hasImage = true
				imgURL := b.ImageURL
				if imgURL == "" && b.ImageDataBase64 != "" {
					mt := b.ImageMediaType
					if mt == "" {
						mt = "image/png"
					}
					imgURL = fmt.Sprintf("data:%s;base64,%s", mt, b.ImageDataBase64)
				}
				if imgURL != "" {
					userParts = append(userParts, map[string]any{
						"type":      "image_url",
						"image_url": map[string]any{"url": imgURL},
					})
				}
			}
		}
		flushUserParts()
	}

	buildBody := func(includeStreamOpts bool) map[string]any {
		body := map[string]any{
			"model":    req.Model,
			"messages": messages,
			"stream":   true,
		}
		if includeStreamOpts {
			body["stream_options"] = map[string]any{"include_usage": true}
		}
		if req.MaxTokens > 0 {
			body["max_tokens"] = req.MaxTokens
		}
		if req.Temperature != nil {
			body["temperature"] = *req.Temperature
		}
		if len(req.Tools) > 0 {
			tools := make([]map[string]any, 0, len(req.Tools))
			for _, t := range req.Tools {
				var params any
				_ = json.Unmarshal(t.Parameters, &params)
				tools = append(tools, map[string]any{
					"type": "function",
					"function": map[string]any{
						"name":        t.Name,
						"description": t.Description,
						"parameters":  params,
					},
				})
			}
			body["tools"] = tools
		}
		return body
	}

	resp, err := s.doUpstreamPost(ctx, endpoint, buildBody(true))
	if err != nil {
		var upErr *UpstreamError
		if errors.As(err, &upErr) && upErr.StatusCode == http.StatusBadRequest && strings.Contains(strings.ToLower(upErr.Body), "stream_options") {
			resp, err = s.doUpstreamPost(ctx, endpoint, buildBody(false))
		}
		if err != nil {
			return err
		}
	}
	defer resp.Body.Close()

	// Graceful fallback if upstream returned non-SSE application/json despite stream=true
	if strings.Contains(strings.ToLower(resp.Header.Get("Content-Type")), "application/json") {
		raw, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
		if err != nil {
			return err
		}
		var nonStream struct {
			Choices []struct {
				FinishReason string `json:"finish_reason"`
				Message      struct {
					Content          string `json:"content"`
					ReasoningContent string `json:"reasoning_content"`
					ToolCalls        []struct {
						ID       string `json:"id"`
						Function struct {
							Name      string `json:"name"`
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"message"`
			} `json:"choices"`
			Usage struct {
				PromptTokens     int `json:"prompt_tokens"`
				CompletionTokens int `json:"completion_tokens"`
			} `json:"usage"`
		}
		if err := json.Unmarshal(raw, &nonStream); err != nil {
			return err
		}
		if nonStream.Usage.PromptTokens > 0 || nonStream.Usage.CompletionTokens > 0 {
			_ = emit(CanonicalStreamEvent{
				Type:         EventUsage,
				InputTokens:  nonStream.Usage.PromptTokens,
				OutputTokens: nonStream.Usage.CompletionTokens,
			})
		}
		stop := "end_turn"
		if len(nonStream.Choices) > 0 {
			msg := nonStream.Choices[0].Message
			if msg.ReasoningContent != "" {
				_ = emit(CanonicalStreamEvent{Type: EventThinkingDelta, Text: msg.ReasoningContent})
			}
			if msg.Content != "" {
				_ = emit(CanonicalStreamEvent{Type: EventTextDelta, Text: msg.Content})
			}
			for i, tc := range msg.ToolCalls {
				stop = "tool_use"
				_ = emit(CanonicalStreamEvent{Type: EventToolStart, ToolIndex: i, ToolCallID: tc.ID, ToolName: tc.Function.Name})
				_ = emit(CanonicalStreamEvent{Type: EventToolArgsDelta, ToolIndex: i, Text: ensureValidJSONObjectString(tc.Function.Arguments)})
				_ = emit(CanonicalStreamEvent{Type: EventToolEnd, ToolIndex: i})
			}
		}
		return emit(CanonicalStreamEvent{Type: EventFinish, StopReason: stop})
	}

	startedTools := map[int]bool{}
	stopReason := "end_turn"

	err = readSSEStream(resp.Body, func(_, data string) error {
		trimmed := strings.TrimSpace(data)
		if trimmed == "" || trimmed == "[DONE]" {
			return nil
		}
		var chunk struct {
			Error *struct {
				Message string `json:"message"`
			} `json:"error"`
			Choices []struct {
				FinishReason *string `json:"finish_reason"`
				Delta        struct {
					Content          string `json:"content"`
					ReasoningContent string `json:"reasoning_content"`
					Reasoning        string `json:"reasoning"`
					ToolCalls        []struct {
						Index    int    `json:"index"`
						ID       string `json:"id"`
						Function struct {
							Name      string `json:"name"`
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"delta"`
			} `json:"choices"`
			Usage *struct {
				PromptTokens     int `json:"prompt_tokens"`
				CompletionTokens int `json:"completion_tokens"`
			} `json:"usage"`
		}
		if json.Unmarshal([]byte(trimmed), &chunk) != nil {
			return nil
		}
		if chunk.Error != nil && chunk.Error.Message != "" {
			return errors.New(chunk.Error.Message)
		}
		if chunk.Usage != nil && (chunk.Usage.PromptTokens > 0 || chunk.Usage.CompletionTokens > 0) {
			if err := emit(CanonicalStreamEvent{
				Type:         EventUsage,
				InputTokens:  chunk.Usage.PromptTokens,
				OutputTokens: chunk.Usage.CompletionTokens,
			}); err != nil {
				return err
			}
		}
		for _, ch := range chunk.Choices {
			reasoning := ch.Delta.ReasoningContent
			if reasoning == "" {
				reasoning = ch.Delta.Reasoning
			}
			if reasoning != "" {
				if err := emit(CanonicalStreamEvent{Type: EventThinkingDelta, Text: reasoning}); err != nil {
					return err
				}
			}
			if ch.Delta.Content != "" {
				if err := emit(CanonicalStreamEvent{Type: EventTextDelta, Text: ch.Delta.Content}); err != nil {
					return err
				}
			}
			for _, tc := range ch.Delta.ToolCalls {
				if !startedTools[tc.Index] {
					startedTools[tc.Index] = true
					stopReason = "tool_use"
					if err := emit(CanonicalStreamEvent{
						Type:       EventToolStart,
						ToolIndex:  tc.Index,
						ToolCallID: tc.ID,
						ToolName:   tc.Function.Name,
					}); err != nil {
						return err
					}
				}
				if tc.Function.Arguments != "" {
					if err := emit(CanonicalStreamEvent{
						Type:      EventToolArgsDelta,
						ToolIndex: tc.Index,
						Text:      tc.Function.Arguments,
					}); err != nil {
						return err
					}
				}
			}
			if ch.FinishReason != nil {
				switch *ch.FinishReason {
				case "tool_calls", "function_call":
					stopReason = "tool_use"
				case "length":
					if stopReason != "tool_use" {
						stopReason = "max_tokens"
					}
				}
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	for idx := range startedTools {
		_ = emit(CanonicalStreamEvent{Type: EventToolEnd, ToolIndex: idx})
	}
	return emit(CanonicalStreamEvent{Type: EventFinish, StopReason: stopReason})
}

func (s *Server) callAnthropicUpstream(
	ctx context.Context,
	req *CanonicalTurnRequest,
	emit func(CanonicalStreamEvent) error,
) error {
	endpoint := ResolveAnthropicBase(s.cfg.Channel.BaseUrl) + "/v1/messages"
	normMsgs := NormalizeAlternatingMessages(req.Messages)

	outMsgs := make([]map[string]any, 0, len(normMsgs))
	for _, m := range normMsgs {
		var blocks []map[string]any
		for _, b := range m.Blocks {
			switch b.Kind {
			case BlockText:
				if b.Text != "" {
					blocks = append(blocks, map[string]any{"type": "text", "text": b.Text})
				}
			case BlockImage:
				if b.ImageDataBase64 != "" {
					mt := b.ImageMediaType
					if mt == "" {
						mt = "image/png"
					}
					blocks = append(blocks, map[string]any{
						"type": "image",
						"source": map[string]any{
							"type":       "base64",
							"media_type": mt,
							"data":       b.ImageDataBase64,
						},
					})
				} else if b.ImageURL != "" {
					blocks = append(blocks, map[string]any{
						"type":   "image",
						"source": map[string]any{"type": "url", "url": b.ImageURL},
					})
				}
			case BlockToolUse:
				var inputObj any = map[string]any{}
				_ = json.Unmarshal([]byte(ensureValidJSONObjectString(b.ToolArgumentsJSON)), &inputObj)
				callID := b.ToolCallID
				if callID == "" {
					callID = "toolu_" + randomHex(6)
				}
				blocks = append(blocks, map[string]any{
					"type":  "tool_use",
					"id":    callID,
					"name":  b.ToolName,
					"input": inputObj,
				})
			case BlockToolResult:
				blocks = append(blocks, map[string]any{
					"type":        "tool_result",
					"tool_use_id": b.ToolCallID,
					"content":     b.Text,
					"is_error":    b.IsError,
				})
			}
		}
		if len(blocks) > 0 {
			outMsgs = append(outMsgs, map[string]any{
				"role":    m.Role,
				"content": blocks,
			})
		}
	}

	maxToks := req.MaxTokens
	if maxToks <= 0 {
		maxToks = s.cfg.DefaultMaxToks
	}
	payload := map[string]any{
		"model":      req.Model,
		"max_tokens": maxToks,
		"messages":   outMsgs,
		"stream":     true,
	}
	if strings.TrimSpace(req.System) != "" {
		payload["system"] = req.System
	}
	if req.Temperature != nil {
		payload["temperature"] = *req.Temperature
	}
	if len(req.Tools) > 0 {
		tools := make([]map[string]any, 0, len(req.Tools))
		for _, t := range req.Tools {
			var schemaObj any
			_ = json.Unmarshal(t.Parameters, &schemaObj)
			tools = append(tools, map[string]any{
				"name":         t.Name,
				"description":  t.Description,
				"input_schema": schemaObj,
			})
		}
		payload["tools"] = tools
	}

	resp, err := s.doUpstreamPost(ctx, endpoint, payload)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	blockTypes := map[int]string{}
	stopReason := "end_turn"
	err = readSSEStream(resp.Body, func(evName, data string) error {
		trimmed := strings.TrimSpace(data)
		if trimmed == "" || trimmed == "[DONE]" {
			return nil
		}
		var env struct {
			Type  string `json:"type"`
			Index int    `json:"index"`
			Error *struct {
				Message string `json:"message"`
			} `json:"error"`
			Message *struct {
				Usage struct {
					InputTokens  int `json:"input_tokens"`
					OutputTokens int `json:"output_tokens"`
				} `json:"usage"`
			} `json:"message"`
			ContentBlock *struct {
				Type string `json:"type"`
				ID   string `json:"id"`
				Name string `json:"name"`
				Text string `json:"text"`
			} `json:"content_block"`
			Delta *struct {
				Type        string `json:"type"`
				Text        string `json:"text"`
				Thinking    string `json:"thinking"`
				PartialJSON string `json:"partial_json"`
				StopReason  string `json:"stop_reason"`
			} `json:"delta"`
			Usage *struct {
				InputTokens  int `json:"input_tokens"`
				OutputTokens int `json:"output_tokens"`
			} `json:"usage"`
		}
		if json.Unmarshal([]byte(trimmed), &env) != nil {
			return nil
		}
		t := env.Type
		if t == "" {
			t = evName
		}
		switch t {
		case "error":
			if env.Error != nil && env.Error.Message != "" {
				return errors.New(env.Error.Message)
			}
		case "message_start":
			if env.Message != nil {
				_ = emit(CanonicalStreamEvent{
					Type:         EventUsage,
					InputTokens:  env.Message.Usage.InputTokens,
					OutputTokens: env.Message.Usage.OutputTokens,
				})
			}
		case "content_block_start":
			if env.ContentBlock != nil {
				blockTypes[env.Index] = env.ContentBlock.Type
				if env.ContentBlock.Type == "tool_use" {
					stopReason = "tool_use"
					if err := emit(CanonicalStreamEvent{
						Type:       EventToolStart,
						ToolIndex:  env.Index,
						ToolCallID: env.ContentBlock.ID,
						ToolName:   env.ContentBlock.Name,
					}); err != nil {
						return err
					}
				} else if env.ContentBlock.Type == "text" && env.ContentBlock.Text != "" {
					if err := emit(CanonicalStreamEvent{Type: EventTextDelta, Text: env.ContentBlock.Text}); err != nil {
						return err
					}
				}
			}
		case "content_block_delta":
			if env.Delta != nil {
				switch env.Delta.Type {
				case "text_delta":
					return emit(CanonicalStreamEvent{Type: EventTextDelta, Text: env.Delta.Text})
				case "thinking_delta":
					return emit(CanonicalStreamEvent{Type: EventThinkingDelta, Text: env.Delta.Thinking})
				case "input_json_delta":
					return emit(CanonicalStreamEvent{
						Type:      EventToolArgsDelta,
						ToolIndex: env.Index,
						Text:      env.Delta.PartialJSON,
					})
				}
			}
		case "content_block_stop":
			if blockTypes[env.Index] == "tool_use" {
				return emit(CanonicalStreamEvent{Type: EventToolEnd, ToolIndex: env.Index})
			}
		case "message_delta":
			if env.Delta != nil && env.Delta.StopReason != "" {
				stopReason = env.Delta.StopReason
			}
			if env.Usage != nil && env.Usage.OutputTokens > 0 {
				_ = emit(CanonicalStreamEvent{
					Type:         EventUsage,
					InputTokens:  env.Usage.InputTokens,
					OutputTokens: env.Usage.OutputTokens,
				})
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	return emit(CanonicalStreamEvent{Type: EventFinish, StopReason: stopReason})
}

func (s *Server) callResponsesUpstream(
	ctx context.Context,
	req *CanonicalTurnRequest,
	emit func(CanonicalStreamEvent) error,
) error {
	endpoint := ResolveOpenAIEndpoint(s.cfg.Channel.BaseUrl, "/responses")
	var inputItems []map[string]any

	for _, m := range req.Messages {
		for _, b := range m.Blocks {
			switch b.Kind {
			case BlockText:
				partType := "input_text"
				if m.Role == "assistant" {
					partType = "output_text"
				}
				inputItems = append(inputItems, map[string]any{
					"type": "message",
					"role": m.Role,
					"content": []map[string]any{
						{"type": partType, "text": b.Text},
					},
				})
			case BlockImage:
				imgURL := b.ImageURL
				if imgURL == "" && b.ImageDataBase64 != "" {
					mt := b.ImageMediaType
					if mt == "" {
						mt = "image/png"
					}
					imgURL = fmt.Sprintf("data:%s;base64,%s", mt, b.ImageDataBase64)
				}
				if imgURL != "" {
					inputItems = append(inputItems, map[string]any{
						"type": "message",
						"role": "user",
						"content": []map[string]any{
							{"type": "input_image", "image_url": imgURL},
						},
					})
				}
			case BlockToolUse:
				callID := b.ToolCallID
				if callID == "" {
					callID = "call_" + randomHex(6)
				}
				inputItems = append(inputItems, map[string]any{
					"type":      "function_call",
					"call_id":   callID,
					"name":      b.ToolName,
					"arguments": ensureValidJSONObjectString(b.ToolArgumentsJSON),
				})
			case BlockToolResult:
				inputItems = append(inputItems, map[string]any{
					"type":    "function_call_output",
					"call_id": b.ToolCallID,
					"output":  b.Text,
				})
			}
		}
	}

	payload := map[string]any{
		"model":  req.Model,
		"input":  inputItems,
		"stream": true,
		"store":  false,
	}
	if strings.TrimSpace(req.System) != "" {
		payload["instructions"] = req.System
	}
	if req.MaxTokens > 0 {
		payload["max_output_tokens"] = req.MaxTokens
	}
	if len(req.Tools) > 0 {
		tools := make([]map[string]any, 0, len(req.Tools))
		for _, t := range req.Tools {
			var params any
			_ = json.Unmarshal(t.Parameters, &params)
			tools = append(tools, map[string]any{
				"type":        "function",
				"name":        t.Name,
				"description": t.Description,
				"parameters":  params,
			})
		}
		payload["tools"] = tools
	}

	resp, err := s.doUpstreamPost(ctx, endpoint, payload)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	stopReason := "end_turn"
	startedTools := map[int]bool{}
	toolSawArgsDelta := map[int]bool{}
	sawTextDelta := false
	err = readSSEStream(resp.Body, func(evName, data string) error {
		trimmed := strings.TrimSpace(data)
		if trimmed == "" || trimmed == "[DONE]" {
			return nil
		}
		var env struct {
			Type        string `json:"type"`
			OutputIndex int    `json:"output_index"`
			Delta       string `json:"delta"`
			Item        *struct {
				Type      string `json:"type"`
				ID        string `json:"id"`
				CallID    string `json:"call_id"`
				Name      string `json:"name"`
				Arguments string `json:"arguments"`
				Content   []struct {
					Type string `json:"type"`
					Text string `json:"text"`
				} `json:"content"`
			} `json:"item"`
			Response *struct {
				Error *struct {
					Message string `json:"message"`
				} `json:"error"`
				Usage *struct {
					InputTokens  int `json:"input_tokens"`
					OutputTokens int `json:"output_tokens"`
				} `json:"usage"`
			} `json:"response"`
		}
		if json.Unmarshal([]byte(trimmed), &env) != nil {
			return nil
		}
		t := env.Type
		if t == "" {
			t = evName
		}
		switch t {
		case "response.reasoning_summary_text.delta", "response.reasoning_text.delta":
			return emit(CanonicalStreamEvent{Type: EventThinkingDelta, Text: env.Delta})
		case "response.output_text.delta":
			if env.Delta != "" {
				sawTextDelta = true
			}
			return emit(CanonicalStreamEvent{Type: EventTextDelta, Text: env.Delta})
		case "response.output_item.added":
			if env.Item != nil && env.Item.Type == "function_call" {
				stopReason = "tool_use"
				startedTools[env.OutputIndex] = true
				callID := env.Item.CallID
				if callID == "" {
					callID = env.Item.ID
				}
				return emit(CanonicalStreamEvent{
					Type:       EventToolStart,
					ToolIndex:  env.OutputIndex,
					ToolCallID: callID,
					ToolName:   env.Item.Name,
				})
			}
		case "response.function_call_arguments.delta":
			if env.Delta != "" {
				toolSawArgsDelta[env.OutputIndex] = true
			}
			return emit(CanonicalStreamEvent{
				Type:      EventToolArgsDelta,
				ToolIndex: env.OutputIndex,
				Text:      env.Delta,
			})
		case "response.output_item.done":
			if env.Item != nil && env.Item.Type == "function_call" {
				if !startedTools[env.OutputIndex] {
					stopReason = "tool_use"
					startedTools[env.OutputIndex] = true
					callID := env.Item.CallID
					if callID == "" {
						callID = env.Item.ID
					}
					if err := emit(CanonicalStreamEvent{
						Type:       EventToolStart,
						ToolIndex:  env.OutputIndex,
						ToolCallID: callID,
						ToolName:   env.Item.Name,
					}); err != nil {
						return err
					}
				}
				if !toolSawArgsDelta[env.OutputIndex] && env.Item.Arguments != "" {
					if err := emit(CanonicalStreamEvent{
						Type:      EventToolArgsDelta,
						ToolIndex: env.OutputIndex,
						Text:      env.Item.Arguments,
					}); err != nil {
						return err
					}
				}
			} else if env.Item != nil && env.Item.Type == "message" && !sawTextDelta {
				for _, part := range env.Item.Content {
					if part.Text != "" {
						if err := emit(CanonicalStreamEvent{Type: EventTextDelta, Text: part.Text}); err != nil {
							return err
						}
					}
				}
			}
			if startedTools[env.OutputIndex] {
				delete(startedTools, env.OutputIndex)
				return emit(CanonicalStreamEvent{Type: EventToolEnd, ToolIndex: env.OutputIndex})
			}
		case "response.completed":
			if env.Response != nil && env.Response.Usage != nil {
				_ = emit(CanonicalStreamEvent{
					Type:         EventUsage,
					InputTokens:  env.Response.Usage.InputTokens,
					OutputTokens: env.Response.Usage.OutputTokens,
				})
			}
		case "response.failed", "error":
			if env.Response != nil && env.Response.Error != nil && env.Response.Error.Message != "" {
				return errors.New(env.Response.Error.Message)
			}
			return errors.New("upstream responses stream failed")
		}
		return nil
	})
	if err != nil {
		return err
	}
	for idx := range startedTools {
		_ = emit(CanonicalStreamEvent{Type: EventToolEnd, ToolIndex: idx})
	}
	return emit(CanonicalStreamEvent{Type: EventFinish, StopReason: stopReason})
}
