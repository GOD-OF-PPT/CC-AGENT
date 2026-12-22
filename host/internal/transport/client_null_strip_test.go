package transport

import (
	"encoding/json"
	"strings"
	"testing"

	"cc-agent/host/internal/protocol"
)

func TestStripJSONNullEscapes(t *testing.T) {
	payload := map[string]string{
		"poison":  "orm.json: Unexpected token {\x00\x00a\\\x00b",
		"literal": `replace(/\\u0000/g, "")`,
		"clean":   "normal utf-8 中文 😀",
	}

	frame, err := makeFrame(protocol.WSFrameTypeHostEvent, payload, 1566921)
	if err != nil {
		t.Fatalf("makeFrame failed: %v", err)
	}

	rawStr := string(frame.Payload)
	if strings.ContainsRune(rawStr, 0) {
		t.Fatalf("frame payload still contains raw NUL byte: %q", rawStr)
	}

	var decoded map[string]string
	if err := json.Unmarshal(frame.Payload, &decoded); err != nil {
		t.Fatalf("sanitized payload is not valid JSON: %v (raw=%s)", err, rawStr)
	}
	if decoded["poison"] != `orm.json: Unexpected token {a\b` {
		t.Fatalf("unexpected decoded poison value: %q", decoded["poison"])
	}
	if decoded["literal"] != `replace(/\\u0000/g, "")` {
		t.Fatalf("literal \\\\u0000 was corrupted: %q", decoded["literal"])
	}
	if decoded["clean"] != "normal utf-8 中文 😀" {
		t.Fatalf("clean text modified: %q", decoded["clean"])
	}
}
