package scanner

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestScanAllFourPlatformsAndActiveIsolation(t *testing.T) {
	fakeHome := t.TempDir()
	t.Setenv("CC_SCAN_HOME", fakeHome)

	// 1. Codex session index (old timestamp -> inactive, includes fake secret to verify redaction)
	codexDir := filepath.Join(fakeHome, ".codex")
	_ = os.MkdirAll(codexDir, 0o755)
	oldTime := time.Now().Add(-2 * time.Hour).UTC().Format(time.RFC3339)
	fakeTok := "sk-" + "testSecret1234567890"
	_ = os.WriteFile(
		filepath.Join(codexDir, "session_index.jsonl"),
		[]byte(`{"id":"codex-thr-1","thread_name":"Fix auth token `+fakeTok+`","cwd":"/repo/a","updated_at":"`+oldTime+`"}`+"\n"),
		0o644,
	)

	// 2. Claude project JSONL (recent mtime -> activeWriting = true)
	claudeDir := filepath.Join(fakeHome, ".claude", "projects", "demo")
	_ = os.MkdirAll(claudeDir, 0o755)
	_ = os.WriteFile(
		filepath.Join(claudeDir, "claude-uuid-1.jsonl"),
		[]byte(`{"title":"Refactor Passkey flow","cwd":"/repo/b"}`+"\n"),
		0o644,
	)

	// 3. Factory Droid session (aged mtime -> activeWriting = false)
	droidDir := filepath.Join(fakeHome, ".factory", "sessions", "proj")
	_ = os.MkdirAll(droidDir, 0o755)
	droidFile := filepath.Join(droidDir, "droid-ses-1.jsonl")
	_ = os.WriteFile(droidFile, []byte(`{"title":"Droid Opus work","cwd":"/repo/c"}`+"\n"), 0o644)
	past := time.Now().Add(-10 * time.Minute)
	_ = os.Chtimes(droidFile, past, past)

	// 4. Antigravity conversation
	agyDir := filepath.Join(fakeHome, ".gemini", "antigravity-cli", "conversations")
	_ = os.MkdirAll(agyDir, 0o755)
	agyFile := filepath.Join(agyDir, "agy-conv-1.pb")
	_ = os.WriteFile(agyFile, []byte("stub"), 0o644)
	_ = os.Chtimes(agyFile, past, past)

	items := ScanAll()
	if len(items) != 4 {
		t.Fatalf("expected 4 scanned external sessions, got %d: %+v", len(items), items)
	}

	byHarness := map[string]bool{}
	for _, it := range items {
		byHarness[string(it.Harness)] = true
		if strings.Contains(it.Title, fakeTok) {
			t.Fatalf("secret leaked in scanned title: %q", it.Title)
		}
		if it.ExternalId == "claude-uuid-1" && !it.ActiveWriting {
			t.Fatalf("expected recently modified claude session flagged activeWriting=true")
		}
		if it.ExternalId == "droid-ses-1" && it.ActiveWriting {
			t.Fatalf("expected aged droid session flagged activeWriting=false")
		}
	}
	for _, k := range []string{"codex", "claude", "droid", "antigravity"} {
		if !byHarness[k] {
			t.Fatalf("missing harness %s in scan results", k)
		}
	}

	// Verify live CheckActiveLock distinguishes active vs idle sessions
	claudeLock := CheckActiveLock("claude", "claude-uuid-1")
	if !claudeLock.Found || !claudeLock.ActiveWriting {
		t.Fatalf("expected active lock for recent claude session, got %+v", claudeLock)
	}
	codexLock := CheckActiveLock("codex", "codex-thr-1")
	if !codexLock.Found || codexLock.ActiveWriting {
		t.Fatalf("expected idle lock for old codex session, got %+v", codexLock)
	}
}
