package bridge

import (
	"encoding/json"
	"fmt"
	"strings"
)

type BlockKind string

const (
	BlockText       BlockKind = "text"
	BlockImage      BlockKind = "image"
	BlockToolUse    BlockKind = "tool_use"
	BlockToolResult BlockKind = "tool_result"
	BlockThinking   BlockKind = "thinking"
)

type CanonicalBlock struct {
	Kind              BlockKind
	Text              string
	ImageMediaType    string
	ImageDataBase64   string
	ImageURL          string
	ToolCallID        string
	ToolName          string
	ToolArgumentsJSON string
	IsError           bool
}

type CanonicalMessage struct {
	Role   string // "user" | "assistant"
	Blocks []CanonicalBlock
}

type CanonicalToolDef struct {
	Name        string
	Description string
	Parameters  json.RawMessage
}

type CanonicalTurnRequest struct {
	Model              string
	System             string
	Messages           []CanonicalMessage
	Tools              []CanonicalToolDef
	MaxTokens          int
	Temperature        *float64
	Stream             bool
	ReasoningEffort    string
	PreviousResponseID string
}

type StreamEventType string

const (
	EventThinkingDelta StreamEventType = "thinking_delta"
	EventTextDelta     StreamEventType = "text_delta"
	EventToolStart     StreamEventType = "tool_start"
	EventToolArgsDelta StreamEventType = "tool_args_delta"
	EventToolEnd       StreamEventType = "tool_end"
	EventUsage         StreamEventType = "usage"
	EventFinish        StreamEventType = "finish"
)

type CanonicalStreamEvent struct {
	Type         StreamEventType
	Text         string
	ToolIndex    int
	ToolCallID   string
	ToolName     string
	InputTokens  int
	OutputTokens int
	StopReason   string // "end_turn" | "tool_use" | "max_tokens"
}

type UpstreamError struct {
	StatusCode int
	Body       string
}

func (e *UpstreamError) Error() string {
	return fmt.Sprintf("upstream HTTP %d: %s", e.StatusCode, e.Body)
}

func normalizeSchemaObject(raw json.RawMessage) json.RawMessage {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return json.RawMessage(`{"type":"object","properties":{}}`)
	}
	var obj map[string]any
	if json.Unmarshal(raw, &obj) == nil {
		if _, hasType := obj["type"]; !hasType {
			obj["type"] = "object"
		}
		if _, hasProps := obj["properties"]; !hasProps && obj["type"] == "object" {
			obj["properties"] = map[string]any{}
		}
		if b, err := json.Marshal(obj); err == nil {
			return b
		}
	}
	return raw
}

func ensureValidJSONObjectString(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "{}"
	}
	var js any
	if json.Unmarshal([]byte(trimmed), &js) == nil {
		return trimmed
	}
	b, _ := json.Marshal(map[string]string{"_raw": raw})
	return string(b)
}

func extractFlexibleText(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var arr []map[string]any
	if json.Unmarshal(raw, &arr) == nil {
		var parts []string
		for _, item := range arr {
			if t, ok := item["text"].(string); ok && t != "" {
				parts = append(parts, t)
			} else if c, ok := item["content"].(string); ok && c != "" {
				parts = append(parts, c)
			}
		}
		if len(parts) > 0 {
			return strings.Join(parts, "\n")
		}
	}
	return string(raw)
}

// ParseAnthropicRequest decodes an Anthropic `/v1/messages` JSON body into CanonicalTurnRequest.
func ParseAnthropicRequest(body []byte) (*CanonicalTurnRequest, error) {
	var payload struct {
		Model       string          `json:"model"`
		System      json.RawMessage `json:"system"`
		MaxTokens   int             `json:"max_tokens"`
		Temperature *float64        `json:"temperature"`
		Stream      bool            `json:"stream"`
		Thinking    *struct {
			Type         string `json:"type"`
			BudgetTokens int    `json:"budget_tokens"`
		} `json:"thinking"`
		Tools []struct {
			Name        string          `json:"name"`
			Description string          `json:"description"`
			InputSchema json.RawMessage `json:"input_schema"`
		} `json:"tools"`
		Messages []struct {
			Role    string          `json:"role"`
			Content json.RawMessage `json:"content"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, fmt.Errorf("invalid anthropic messages json: %w", err)
	}

	req := &CanonicalTurnRequest{
		Model:       strings.TrimSpace(payload.Model),
		System:      strings.TrimSpace(extractFlexibleText(payload.System)),
		MaxTokens:   payload.MaxTokens,
		Temperature: payload.Temperature,
		Stream:      payload.Stream,
	}
	if payload.Thinking != nil && payload.Thinking.Type == "enabled" {
		switch {
		case payload.Thinking.BudgetTokens >= 16000:
			req.ReasoningEffort = "high"
		case payload.Thinking.BudgetTokens >= 4000:
			req.ReasoningEffort = "medium"
		default:
			req.ReasoningEffort = "low"
		}
	}

	for _, t := range payload.Tools {
		if strings.TrimSpace(t.Name) == "" {
			continue
		}
		req.Tools = append(req.Tools, CanonicalToolDef{
			Name:        t.Name,
			Description: t.Description,
			Parameters:  normalizeSchemaObject(t.InputSchema),
		})
	}

	for _, m := range payload.Messages {
		role := "user"
		if strings.EqualFold(m.Role, "assistant") {
			role = "assistant"
		}
		var strContent string
		if json.Unmarshal(m.Content, &strContent) == nil {
			req.Messages = append(req.Messages, CanonicalMessage{
				Role:   role,
				Blocks: []CanonicalBlock{{Kind: BlockText, Text: strContent}},
			})
			continue
		}

		var rawBlocks []map[string]any
		if json.Unmarshal(m.Content, &rawBlocks) != nil {
			continue
		}
		var blocks []CanonicalBlock
		for _, rb := range rawBlocks {
			bType, _ := rb["type"].(string)
			switch bType {
			case "text":
				txt, _ := rb["text"].(string)
				blocks = append(blocks, CanonicalBlock{Kind: BlockText, Text: txt})
			case "thinking":
				th, _ := rb["thinking"].(string)
				if th != "" {
					blocks = append(blocks, CanonicalBlock{Kind: BlockThinking, Text: th})
				}
			case "image":
				if src, ok := rb["source"].(map[string]any); ok {
					srcType, _ := src["type"].(string)
					if srcType == "base64" {
						mt, _ := src["media_type"].(string)
						data, _ := src["data"].(string)
						if data != "" {
							if mt == "" {
								mt = "image/png"
							}
							blocks = append(blocks, CanonicalBlock{
								Kind:            BlockImage,
								ImageMediaType:  mt,
								ImageDataBase64: data,
							})
						}
					} else if srcType == "url" {
						u, _ := src["url"].(string)
						if u != "" {
							blocks = append(blocks, CanonicalBlock{Kind: BlockImage, ImageURL: u})
						}
					}
				}
			case "tool_use":
				id, _ := rb["id"].(string)
				name, _ := rb["name"].(string)
				argsBytes, _ := json.Marshal(rb["input"])
				blocks = append(blocks, CanonicalBlock{
					Kind:              BlockToolUse,
					ToolCallID:        id,
					ToolName:          name,
					ToolArgumentsJSON: ensureValidJSONObjectString(string(argsBytes)),
				})
			case "tool_result":
				id, _ := rb["tool_use_id"].(string)
				isErr, _ := rb["is_error"].(bool)
				rawC, _ := json.Marshal(rb["content"])
				blocks = append(blocks, CanonicalBlock{
					Kind:       BlockToolResult,
					ToolCallID: id,
					Text:       extractFlexibleText(rawC),
					IsError:    isErr,
				})
			}
		}
		if len(blocks) > 0 {
			req.Messages = append(req.Messages, CanonicalMessage{Role: role, Blocks: blocks})
		}
	}
	return req, nil
}

// ParseResponsesRequest decodes an OpenAI `/v1/responses` JSON body into CanonicalTurnRequest.
func ParseResponsesRequest(body []byte) (*CanonicalTurnRequest, error) {
	var payload struct {
		Model              string          `json:"model"`
		Instructions       string          `json:"instructions"`
		Input              json.RawMessage `json:"input"`
		Tools              []map[string]any `json:"tools"`
		MaxOutputTokens    int             `json:"max_output_tokens"`
		Temperature        *float64        `json:"temperature"`
		Stream             bool            `json:"stream"`
		PreviousResponseID string          `json:"previous_response_id"`
		Reasoning          *struct {
			Effort string `json:"effort"`
		} `json:"reasoning"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, fmt.Errorf("invalid openai responses json: %w", err)
	}

	req := &CanonicalTurnRequest{
		Model:              strings.TrimSpace(payload.Model),
		MaxTokens:          payload.MaxOutputTokens,
		Temperature:        payload.Temperature,
		Stream:             payload.Stream,
		PreviousResponseID: strings.TrimSpace(payload.PreviousResponseID),
	}
	if payload.Reasoning != nil {
		req.ReasoningEffort = strings.TrimSpace(payload.Reasoning.Effort)
	}

	var sysParts []string
	if strings.TrimSpace(payload.Instructions) != "" {
		sysParts = append(sysParts, strings.TrimSpace(payload.Instructions))
	}

	for _, t := range payload.Tools {
		tType, _ := t["type"].(string)
		if tType != "" && tType != "function" {
			// Skip built-in OpenAI-only server tools (e.g. web_search_preview) unsupported on 3P chat/anthropic endpoints
			continue
		}
		name, _ := t["name"].(string)
		desc, _ := t["description"].(string)
		paramsRaw, _ := json.Marshal(t["parameters"])
		if fnObj, ok := t["function"].(map[string]any); ok && name == "" {
			name, _ = fnObj["name"].(string)
			desc, _ = fnObj["description"].(string)
			paramsRaw, _ = json.Marshal(fnObj["parameters"])
		}
		if strings.TrimSpace(name) == "" {
			continue
		}
		req.Tools = append(req.Tools, CanonicalToolDef{
			Name:        name,
			Description: desc,
			Parameters:  normalizeSchemaObject(paramsRaw),
		})
	}

	if len(payload.Input) > 0 {
		var strInput string
		if json.Unmarshal(payload.Input, &strInput) == nil {
			req.Messages = append(req.Messages, CanonicalMessage{
				Role:   "user",
				Blocks: []CanonicalBlock{{Kind: BlockText, Text: strInput}},
			})
		} else {
			var items []map[string]any
			if json.Unmarshal(payload.Input, &items) == nil {
				for _, item := range items {
					iType, _ := item["type"].(string)
					switch iType {
					case "function_call":
						callID, _ := item["call_id"].(string)
						if callID == "" {
							callID, _ = item["id"].(string)
						}
						name, _ := item["name"].(string)
						args, _ := item["arguments"].(string)
						req.Messages = append(req.Messages, CanonicalMessage{
							Role: "assistant",
							Blocks: []CanonicalBlock{{
								Kind:              BlockToolUse,
								ToolCallID:        callID,
								ToolName:          name,
								ToolArgumentsJSON: ensureValidJSONObjectString(args),
							}},
						})
					case "function_call_output":
						callID, _ := item["call_id"].(string)
						outRaw, _ := json.Marshal(item["output"])
						req.Messages = append(req.Messages, CanonicalMessage{
							Role: "user",
							Blocks: []CanonicalBlock{{
								Kind:       BlockToolResult,
								ToolCallID: callID,
								Text:       extractFlexibleText(outRaw),
							}},
						})
					case "reasoning":
						// Skip foreign encrypted reasoning items when bridging across providers
						continue
					default:
						// "message" or untyped role/content item
						role, _ := item["role"].(string)
						rawC, _ := json.Marshal(item["content"])
						if role == "system" || role == "developer" {
							if txt := strings.TrimSpace(extractFlexibleText(rawC)); txt != "" {
								sysParts = append(sysParts, txt)
							}
							continue
						}
						normRole := "user"
						if strings.EqualFold(role, "assistant") {
							normRole = "assistant"
						}
						blocks := parseResponsesContentBlocks(item["content"])
						if len(blocks) > 0 {
							req.Messages = append(req.Messages, CanonicalMessage{
								Role:   normRole,
								Blocks: blocks,
							})
						}
					}
				}
			}
		}
	}

	req.System = strings.Join(sysParts, "\n\n")
	return req, nil
}

func parseResponsesContentBlocks(content any) []CanonicalBlock {
	if s, ok := content.(string); ok {
		return []CanonicalBlock{{Kind: BlockText, Text: s}}
	}
	arr, ok := content.([]any)
	if !ok {
		return nil
	}
	var blocks []CanonicalBlock
	for _, elem := range arr {
		m, ok := elem.(map[string]any)
		if !ok {
			continue
		}
		pType, _ := m["type"].(string)
		switch pType {
		case "input_text", "output_text", "text", "":
			if t, ok := m["text"].(string); ok {
				blocks = append(blocks, CanonicalBlock{Kind: BlockText, Text: t})
			}
		case "input_image", "image_url":
			var u string
			switch v := m["image_url"].(type) {
			case string:
				u = v
			case map[string]any:
				u, _ = v["url"].(string)
			}
			if u != "" {
				if strings.HasPrefix(u, "data:") {
					if comma := strings.IndexByte(u, ','); comma > 5 {
						meta := u[5:comma]
						mt := strings.Split(meta, ";")[0]
						b64 := u[comma+1:]
						blocks = append(blocks, CanonicalBlock{
							Kind:            BlockImage,
							ImageMediaType:  mt,
							ImageDataBase64: b64,
						})
						continue
					}
				}
				blocks = append(blocks, CanonicalBlock{Kind: BlockImage, ImageURL: u})
			}
		}
	}
	return blocks
}

// EstimateRequestTokens computes a fast token count estimate for Claude Code's `/v1/messages/count_tokens`.
func EstimateRequestTokens(body []byte) int {
	n := len(body) / 4
	if n < 1 {
		n = 1
	}
	return n
}

// NormalizeAlternatingMessages merges consecutive messages of the same role so upstreams
// with strict alternating user/assistant constraints (Anthropic Messages API) never reject requests.
func NormalizeAlternatingMessages(msgs []CanonicalMessage) []CanonicalMessage {
	var out []CanonicalMessage
	for _, m := range msgs {
		if len(m.Blocks) == 0 {
			continue
		}
		role := m.Role
		if role != "assistant" {
			role = "user"
		}
		if len(out) > 0 && out[len(out)-1].Role == role {
			out[len(out)-1].Blocks = append(out[len(out)-1].Blocks, m.Blocks...)
		} else {
			cp := make([]CanonicalBlock, len(m.Blocks))
			copy(cp, m.Blocks)
			out = append(out, CanonicalMessage{Role: role, Blocks: cp})
		}
	}
	// Anthropic requires the first message to be role="user"
	if len(out) > 0 && out[0].Role != "user" {
		out = append([]CanonicalMessage{{
			Role:   "user",
			Blocks: []CanonicalBlock{{Kind: BlockText, Text: "(continue)"}},
		}}, out...)
	}
	return out
}
