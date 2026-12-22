package channels

import (
	"reflect"
	"testing"

	"cc-agent/host/internal/protocol"
)

func TestParseModelsListResponseInfersPerModelEfforts(t *testing.T) {
	raw := []byte(`{
		"data": [
			{"id": "claude-opus-4-6", "display_name": "Claude Opus 4.6"},
			{"id": "gpt-5.4", "display_name": "GPT-5.4"},
			{"id": "gpt-4o", "display_name": "GPT-4o"},
			{"id": "o3-pro", "display_name": "o3 Pro"}
		]
	}`)

	models := parseModelsListResponse(raw, protocol.ChannelWireProtocolOpenaiResponses)
	byID := map[string]protocol.ModelCatalogEntry{}
	for _, m := range models {
		byID[m.ID] = m
	}

	if got := byID["claude-opus-4-6"].Efforts; !reflect.DeepEqual(got, []string{"low", "medium", "high", "max"}) {
		t.Fatalf("claude-opus-4-6 efforts = %v, want [low medium high max]", got)
	}
	if got := byID["gpt-5.4"].Efforts; !reflect.DeepEqual(got, []string{"none", "low", "medium", "high", "xhigh"}) {
		t.Fatalf("gpt-5.4 efforts = %v, want [none low medium high xhigh]", got)
	}
	if got := byID["gpt-4o"].Efforts; !reflect.DeepEqual(got, []string{"none"}) {
		t.Fatalf("gpt-4o efforts = %v, want [none]", got)
	}
	if got := byID["gpt-4o"].DefaultEffort; got != "none" {
		t.Fatalf("gpt-4o defaultEffort = %q, want none", got)
	}
	if got := byID["o3-pro"].Efforts; !reflect.DeepEqual(got, []string{"medium", "high", "xhigh"}) {
		t.Fatalf("o3-pro efforts = %v, want [medium high xhigh]", got)
	}
}
