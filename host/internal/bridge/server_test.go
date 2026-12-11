package bridge

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"cc-agent/host/internal/protocol"
)

func TestBridgeAuthAndCountTokens(t *testing.T) {
	srv, err := NewServer(ServerConfig{
		Channel: protocol.RuntimeChannelConfig{
			ChannelId:    "ch_test",
			Slug:         "test",
			Name:         "Test",
			WireProtocol: protocol.ChannelWireProtocolOpenaiChatCompletions,
			AuthMode:     protocol.ChannelAuthModeBearer,
			BaseUrl:      "http://127.0.0.1:1",
		},
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	defer srv.Close()

	// Missing token -> 401
	resp, err := http.Post(srv.BaseURL()+"/v1/messages/count_tokens", "application/json", strings.NewReader(`{"messages":[{"role":"user","content":"hello world"}]}`))
	if err != nil {
		t.Fatalf("post unauthorized: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without local token, got %d", resp.StatusCode)
	}

	// Valid x-api-key -> 200 with input_tokens > 0
	req, _ := http.NewRequest(http.MethodPost, srv.BaseURL()+"/v1/messages/count_tokens", strings.NewReader(`{"messages":[{"role":"user","content":"hello world"}]}`))
	req.Header.Set("x-api-key", srv.LocalToken())
	resp2, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("post authorized: %v", err)
	}
	defer resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp2.StatusCode)
	}
	var out struct {
		InputTokens int `json:"input_tokens"`
	}
	_ = json.NewDecoder(resp2.Body).Decode(&out)
	if out.InputTokens <= 0 {
		t.Fatalf("expected positive input_tokens, got %d", out.InputTokens)
	}
}

func TestAnthropicFrontendToChatCompletionsUpstreamStreaming(t *testing.T) {
	expectedAuth := "Bearer tok_" + "UPSTREAM_CHAT_999"
	var gotCustomHeader string

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" {
			t.Errorf("unexpected path %s", r.URL.Path)
		}
		if r.Header.Get("Authorization") != expectedAuth {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		gotCustomHeader = r.Header.Get("X-Gateway-Route")

		w.Header().Set("Content-Type", "text/event-stream")
		fl, _ := w.(http.Flusher)
		chunks := []string{
			`{"choices":[{"delta":{"reasoning_content":"先检查目录..."}}]}`,
			`{"choices":[{"delta":{"content":"好的，我来读取文件。"}}]}`,
			`{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_read_1","function":{"name":"Read","arguments":"{\"file_"}}]}}]}`,
			`{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"path\":\"app.ts\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":42,"completion_tokens":18}}`,
		}
		for _, c := range chunks {
			_, _ = fmt.Fprintf(w, "data: %s\n\n", c)
			if fl != nil {
				fl.Flush()
			}
		}
		_, _ = fmt.Fprintf(w, "data: [DONE]\n\n")
	}))
	defer upstream.Close()

	srv, err := NewServer(ServerConfig{
		Channel: protocol.RuntimeChannelConfig{
			ChannelId:    "ch_chat",
			Slug:         "chat-gw",
			Name:         "Chat GW",
			WireProtocol: protocol.ChannelWireProtocolOpenaiChatCompletions,
			AuthMode:     protocol.ChannelAuthModeBearer,
			BaseUrl:      upstream.URL, // bare URL without /v1 -> auto-resolved to /v1/chat/completions
			ApiKey:       "tok_" + "UPSTREAM_CHAT_999",
			CustomHeaders: []protocol.ChannelHeaderEntry{
				{Key: "X-Gateway-Route", Value: "vip-pool"},
			},
		},
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	defer srv.Close()

	anthBody := `{
		"model": "deepseek-chat",
		"max_tokens": 1024,
		"stream": true,
		"system": "You are a coding assistant.",
		"tools": [{"name":"Read","description":"Read file","input_schema":{"type":"object","properties":{"file_path":{"type":"string"}}}}],
		"messages": [{"role":"user","content":"read app.ts"}]
	}`
	req, _ := http.NewRequest(http.MethodPost, srv.BaseURL()+"/v1/messages", strings.NewReader(anthBody))
	req.Header.Set("Authorization", "Bearer "+srv.LocalToken())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("bridge call: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("status %d: %s", resp.StatusCode, string(b))
	}
	sseBytes, _ := io.ReadAll(resp.Body)
	sseText := string(sseBytes)

	if gotCustomHeader != "vip-pool" {
		t.Fatalf("expected custom header forwarded, got %q", gotCustomHeader)
	}
	for _, must := range []string{
		"event: message_start",
		"thinking_delta",
		"先检查目录...",
		"好的，我来读取文件。",
		`"type":"tool_use"`,
		`"name":"Read"`,
		"input_json_delta",
		`"stop_reason":"tool_use"`,
		"event: message_stop",
	} {
		if !strings.Contains(sseText, must) {
			t.Fatalf("expected SSE to contain %q, got:\n%s", must, sseText)
		}
	}
}

func TestResponsesFrontendWithPreviousResponseIDToAnthropicUpstream(t *testing.T) {
	var mu sync.Mutex
	var capturedBodies [][]byte

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/messages" {
			t.Errorf("expected /v1/messages, got %s", r.URL.Path)
		}
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		capturedBodies = append(capturedBodies, b)
		turnNum := len(capturedBodies)
		mu.Unlock()

		w.Header().Set("Content-Type", "text/event-stream")
		if turnNum == 1 {
			_, _ = fmt.Fprintf(w, "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":10,\"output_tokens\":0}}}\n\n")
			_, _ = fmt.Fprintf(w, "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"call_ls\",\"name\":\"shell\"}}\n\n")
			_, _ = fmt.Fprintf(w, "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"cmd\\\":\\\"ls\\\"}\"}}\n\n")
			_, _ = fmt.Fprintf(w, "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n")
			_, _ = fmt.Fprintf(w, "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":6}}\n\n")
			return
		}
		_, _ = fmt.Fprintf(w, "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":25,\"output_tokens\":0}}}\n\n")
		_, _ = fmt.Fprintf(w, "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n")
		_, _ = fmt.Fprintf(w, "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"目录包含 app.ts\"}}\n\n")
		_, _ = fmt.Fprintf(w, "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n")
		_, _ = fmt.Fprintf(w, "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":9}}\n\n")
	}))
	defer upstream.Close()

	// Note trailing /v1 in BaseUrl to verify ResolveAnthropicBase prevents /v1/v1/messages!
	srv, err := NewServer(ServerConfig{
		Channel: protocol.RuntimeChannelConfig{
			ChannelId:    "ch_anth",
			Slug:         "anth-relay",
			Name:         "Anth Relay",
			WireProtocol: protocol.ChannelWireProtocolAnthropicMessages,
			AuthMode:     protocol.ChannelAuthModeXApiKey,
			BaseUrl:      upstream.URL + "/v1",
			ApiKey:       "tok_" + "ANTH_RELAY_888",
		},
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	defer srv.Close()

	// Turn 1: non-stream or stream Responses call returning function_call
	turn1Req := `{
		"model": "claude-sonnet-4-6",
		"instructions": "Be concise",
		"stream": false,
		"tools": [{"type":"function","name":"shell","description":"run shell","parameters":{"type":"object"}}],
		"input": [{"type":"message","role":"user","content":[{"type":"input_text","text":"list files"}]}]
	}`
	r1, _ := http.NewRequest(http.MethodPost, srv.BaseURL()+"/v1/responses", bytes.NewBufferString(turn1Req))
	r1.Header.Set("Authorization", "Bearer "+srv.LocalToken())
	resp1, err := http.DefaultClient.Do(r1)
	if err != nil {
		t.Fatalf("turn1: %v", err)
	}
	var turn1Out struct {
		ID     string           `json:"id"`
		Output []map[string]any `json:"output"`
	}
	_ = json.NewDecoder(resp1.Body).Decode(&turn1Out)
	resp1.Body.Close()
	if turn1Out.ID == "" || len(turn1Out.Output) != 1 || turn1Out.Output[0]["type"] != "function_call" {
		t.Fatalf("unexpected turn1 output: %+v", turn1Out)
	}

	// Turn 2: sends previous_response_id + function_call_output (stream=true)
	turn2Req := fmt.Sprintf(`{
		"model": "claude-sonnet-4-6",
		"previous_response_id": %q,
		"stream": true,
		"input": [{"type":"function_call_output","call_id":"call_ls","output":"app.ts\npackage.json"}]
	}`, turn1Out.ID)
	r2, _ := http.NewRequest(http.MethodPost, srv.BaseURL()+"/v1/responses", bytes.NewBufferString(turn2Req))
	r2.Header.Set("Authorization", "Bearer "+srv.LocalToken())
	resp2, err := http.DefaultClient.Do(r2)
	if err != nil {
		t.Fatalf("turn2: %v", err)
	}
	sse2, _ := io.ReadAll(resp2.Body)
	resp2.Body.Close()
	if !strings.Contains(string(sse2), "目录包含 app.ts") || !strings.Contains(string(sse2), "response.completed") {
		t.Fatalf("unexpected turn2 SSE:\n%s", string(sse2))
	}

	// Verify Turn 2 upstream Anthropic body stitched Turn 1 user + assistant tool_use + Turn 2 user tool_result
	mu.Lock()
	body2 := string(capturedBodies[1])
	mu.Unlock()
	for _, must := range []string{"list files", `"type":"tool_use"`, `"type":"tool_result"`, "app.ts"} {
		if !strings.Contains(body2, must) {
			t.Fatalf("expected stitched history in turn 2 upstream body to contain %q, got:\n%s", must, body2)
		}
	}
}
