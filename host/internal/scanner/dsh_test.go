package scanner

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/klauspost/compress/zstd"

	"cc-agent/host/internal/protocol"
)

func compressZstdFramesForTest(t *testing.T, chunks ...string) []byte {
	t.Helper()
	enc, err := zstd.NewWriter(nil, zstd.WithEncoderCRC(true))
	if err != nil {
		t.Fatalf("zstd.NewWriter: %v", err)
	}
	defer enc.Close()
	var out []byte
	for _, c := range chunks {
		out = append(out, enc.EncodeAll([]byte(c), nil)...)
	}
	return out
}

func TestScanDshNestedZstdAndReadTranscript(t *testing.T) {
	home := t.TempDir()
	t.Setenv("CC_SCAN_HOME", home)

	// 1. Canonical 3-level nested Zstd v4 session (plus stale v3 generation & torn trailing bytes)
	sessID := "019d7000-1111-7222-8333-444455556666"
	sessDir := filepath.Join(home, ".dsh", "sessions", "--C-Users-KSG-demo-app--", sessID)
	if err := os.MkdirAll(sessDir, 0o755); err != nil {
		t.Fatal(err)
	}

	v3Bytes := compressZstdFramesForTest(t,
		`{"type":"session","version":3,"id":"`+sessID+`","createdAt":1765000000000,"cwd":"C:\\Users\\KSG\\demo-app","isSeeded":false,"delegationDepth":0}`+"\n",
		`{"type":"user/message","seq":0,"time":1765000001000,"data":{"id":"u0","role":"user","source":{"kind":"user"},"content":[{"type":"text","text":"Old v3 prompt"}]}}`+"\n",
	)
	if err := os.WriteFile(filepath.Join(sessDir, "session.v3.jsonl.zstd"), v3Bytes, 0o600); err != nil {
		t.Fatal(err)
	}

	v4Frame0 := `{"type":"session","version":4,"id":"` + sessID + `","createdAt":1765000000000,"cwd":"C:\\Users\\KSG\\demo-app","isSeeded":false,"delegationDepth":0}` + "\n"
	v4Frame1 := strings.Join([]string{
		`{"type":"turn/start","seq":0,"time":1765000001000,"data":{"turn":1}}`,
		`{"type":"user/message","seq":1,"time":1765000001050,"data":{"id":"u-sys","role":"user","source":{"kind":"instructions"},"content":[{"type":"text","text":"Injected AGENTS.md instructions"}]}}`,
		`{"type":"user/message","seq":2,"time":1765000001100,"data":{"id":"u1","role":"user","source":{"kind":"user"},"content":[{"type":"text","text":"修复登录页校验"}]}}`,
		`{"type":"assistant/message","seq":3,"time":1765000002000,"data":{"turn":1,"step":1,"message":{"id":"a1","role":"assistant","source":{"kind":"model","provider":"deepseek-official","model":"deepseek-flash"},"content":[{"type":"reasoning","text":"检查表单逻辑"},{"type":"text","text":"已定位并修复。"}]}}}`,
		`{"type":"turn/end","seq":4,"time":1765000002500,"data":{"turn":1,"reason":{"kind":"completed"}}}`,
		`{"type":"session/title","seq":5,"time":1765000003000,"data":{"title":"登录页表单校验修复","messageSeqs":[2],"source":{"kind":"provider"}}}`,
	}, "\n") + "\n"

	v4Bytes := compressZstdFramesForTest(t, v4Frame0, v4Frame1)
	// Append a simulated torn partial Zstd frame at EOF (active crash/write resilience)
	v4WithTornTail := append(append([]byte(nil), v4Bytes...), 0x28, 0xB5, 0x2F, 0xFD, 0x24, 0x00)
	v4Path := filepath.Join(sessDir, "session.v4.jsonl.zstd")
	if err := os.WriteFile(v4Path, v4WithTornTail, 0o600); err != nil {
		t.Fatal(err)
	}

	// 2. Subagent child session should be ignored
	subID := "sub-child-1"
	subDir := filepath.Join(home, ".dsh", "sessions", "--C-Users-KSG-demo-app--", subID)
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatal(err)
	}
	subBytes := compressZstdFramesForTest(t,
		`{"type":"session","version":4,"id":"`+subID+`","createdAt":1765000000000,"cwd":"C:\\Users\\KSG\\demo-app","isSeeded":false,"origin":"subagent","delegationDepth":1}`+"\n",
		`{"type":"user/message","seq":0,"time":1765000001000,"data":{"id":"su1","role":"user","source":{"kind":"user"},"content":[{"type":"text","text":"Subagent task"}]}}`+"\n",
	)
	if err := os.WriteFile(filepath.Join(subDir, "session.v4.jsonl.zstd"), subBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	// 3. Session with title & cwd coming from storages/session_projcache + storages/workspace.json
	cachedID := "019d7000-aaaa-7bbb-8ccc-ddddeeeeffff"
	cachedDir := filepath.Join(home, ".dsh", "sessions", "_no-cwd", cachedID)
	if err := os.MkdirAll(cachedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	cachedLog := compressZstdFramesForTest(t,
		`{"type":"session","version":4,"id":"`+cachedID+`","createdAt":1765000010000,"isSeeded":false,"delegationDepth":0}`+"\n",
		`{"type":"user/message","seq":0,"time":1765000011000,"data":{"id":"cu1","role":"user","source":{"kind":"user"},"content":[{"type":"text","text":"Hello world"}]}}`+"\n",
	)
	if err := os.WriteFile(filepath.Join(cachedDir, "session.v4.jsonl.zstd"), cachedLog, 0o600); err != nil {
		t.Fatal(err)
	}

	projCacheDir := filepath.Join(home, ".dsh", "storages", "session_projcache", "sessions")
	if err := os.MkdirAll(projCacheDir, 0o755); err != nil {
		t.Fatal(err)
	}
	projCacheDoc := `{"version":7,"record":{"identity":{"formatVersion":4,"createdAt":1765000010000,"isSeeded":false},"rows":{"title":{"ver":1,"seq":3,"val":{"title":"来自缓存的标题","updatedAt":1765000015000}}}}}`
	if err := os.WriteFile(filepath.Join(projCacheDir, cachedID+".json"), []byte(projCacheDoc), 0o600); err != nil {
		t.Fatal(err)
	}
	wsDoc := `{"unit":{"name":"workspace","version":2},"global":{"initialized":true,"workspaceIds":["ws1"]},"tables":{"workspaces":{"ws1":{"path":"C:\\Users\\KSG\\ws-from-json","title":"ws-from-json","sessionIds":["` + cachedID + `"],"createdAt":"2026-12-14T00:00:00Z","updatedAt":"2026-12-14T00:00:00Z"}}}}`
	if err := os.WriteFile(filepath.Join(home, ".dsh", "storages", "workspace.json"), []byte(wsDoc), 0o600); err != nil {
		t.Fatal(err)
	}

	items := scanDsh(home, time.Now())
	if len(items) != 2 {
		t.Fatalf("expected 2 non-subagent DSH sessions, got %d: %+v", len(items), items)
	}

	byID := make(map[string]protocol.ExternalSessionSummary)
	for _, it := range items {
		byID[it.ExternalId] = it
	}

	mainItem, ok := byID[sessID]
	if !ok {
		t.Fatalf("missing primary session %s", sessID)
	}
	if mainItem.Title != "登录页表单校验修复" {
		t.Fatalf("expected session/title override, got %q", mainItem.Title)
	}
	if mainItem.Cwd != `C:\Users\KSG\demo-app` {
		t.Fatalf("unexpected cwd: %q", mainItem.Cwd)
	}
	if mainItem.FilePath != v4Path {
		t.Fatalf("expected highest generation %s, got %s", v4Path, mainItem.FilePath)
	}

	cachedItem, ok := byID[cachedID]
	if !ok {
		t.Fatalf("missing cached session %s", cachedID)
	}
	if cachedItem.Title != "来自缓存的标题" {
		t.Fatalf("expected projcache title, got %q", cachedItem.Title)
	}
	if cachedItem.Cwd != `C:\Users\KSG\ws-from-json` {
		t.Fatalf("expected workspace.json fallback cwd, got %q", cachedItem.Cwd)
	}

	// Verify ReadTranscript locates nested .jsonl.zstd WITHOUT FilePath and returns clean decoded JSONL
	res, err := ReadTranscript(protocol.ExternalReadCommand{
		Harness:    protocol.HarnessKindDsh,
		ExternalId: sessID,
	})
	if err != nil {
		t.Fatalf("ReadTranscript failed: %v", err)
	}
	content, _ := res["content"].(string)
	if !strings.Contains(content, "登录页表单校验修复") || !strings.Contains(content, "已定位并修复") {
		t.Fatalf("expected decompressed JSONL content, got: %q", content)
	}
	if gotPath, _ := res["path"].(string); gotPath != v4Path {
		t.Fatalf("expected resolved path %s, got %s", v4Path, gotPath)
	}

	// Verify backward pagination on decoded Zstd JSONL
	page1, err := ReadTranscript(protocol.ExternalReadCommand{
		Harness:    protocol.HarnessKindDsh,
		ExternalId: sessID,
		MaxBytes:   260,
	})
	if err != nil {
		t.Fatalf("ReadTranscript paginated page 1 failed: %v", err)
	}
	if hasMore, _ := page1["hasMoreBefore"].(bool); !hasMore {
		t.Fatalf("expected hasMoreBefore=true on small window, got %+v", page1)
	}
	if headContent, _ := page1["headContent"].(string); !strings.Contains(headContent, `"type":"session"`) {
		t.Fatalf("expected headContent with session header, got %q", headContent)
	}
	start1, _ := page1["startOffset"].(int64)
	if start1 <= 0 {
		t.Fatalf("expected positive startOffset on page 1, got %d", start1)
	}
	page2, err := ReadTranscript(protocol.ExternalReadCommand{
		Harness:    protocol.HarnessKindDsh,
		ExternalId: sessID,
		MaxBytes:   4096,
		EndOffset:  start1,
	})
	if err != nil {
		t.Fatalf("ReadTranscript paginated page 2 failed: %v", err)
	}
	if c2, _ := page2["content"].(string); !strings.Contains(c2, `"type":"session"`) {
		t.Fatalf("expected older page 2 to contain header line, got %q", c2)
	}
}

func TestDshSegmentEncodingRoundTrip(t *testing.T) {
	cases := []string{
		"019d7000-1111-7222-8333-444455556666",
		"sess:with/slash~tilde",
		".",
		"..",
	}
	for _, tc := range cases {
		enc := encodeDshSegment(tc)
		dec := decodeDshSegment(enc)
		if dec != tc {
			t.Fatalf("round-trip failed for %q -> %q -> %q", tc, enc, dec)
		}
	}
}
