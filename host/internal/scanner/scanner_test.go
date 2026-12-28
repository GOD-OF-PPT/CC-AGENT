package scanner

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"cc-agent/host/internal/protocol"
)

func TestScanAllFourPlatformsAndActiveIsolation(t *testing.T) {
	fakeHome := t.TempDir()
	t.Setenv("CC_SCAN_HOME", fakeHome)

	// 1. Codex session index + rollout file (old timestamp -> inactive, includes fake secret to verify redaction)
	codexDir := filepath.Join(fakeHome, ".codex")
	codexSessDir := filepath.Join(codexDir, "sessions", "2026", "12", "08")
	_ = os.MkdirAll(codexSessDir, 0o755)
	oldTimeVal := time.Now().Add(-2 * time.Hour).UTC()
	oldTime := oldTimeVal.Format(time.RFC3339)
	fakeTok := "sk-" + "testSecret1234567890"
	_ = os.WriteFile(
		filepath.Join(codexDir, "session_index.jsonl"),
		[]byte(`{"id":"codex-thr-1","thread_name":"Fix auth token `+fakeTok+`","cwd":"/repo/a","updated_at":"`+oldTime+`"}`+"\n"),
		0o644,
	)
	codexRollout := filepath.Join(codexSessDir, "codex-thr-1.jsonl")
	_ = os.WriteFile(codexRollout, []byte(`{"type":"session_meta","payload":{"cwd":"/repo/a"}}`+"\n"), 0o644)
	_ = os.Chtimes(codexRollout, oldTimeVal, oldTimeVal)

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

func TestScanSkipsDroidSettingsSidecarAndReadsTranscriptDirectly(t *testing.T) {
	fakeHome := t.TempDir()
	t.Setenv("CC_SCAN_HOME", fakeHome)

	droidDir := filepath.Join(fakeHome, ".factory", "sessions", "proj-a")
	_ = os.MkdirAll(droidDir, 0o755)
	jsonlPath := filepath.Join(droidDir, "abc-123.jsonl")
	settingsPath := filepath.Join(droidDir, "abc-123.settings.json")
	imgB64 := "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
	_ = os.WriteFile(jsonlPath, []byte(`{"type":"session_start","title":"Real Droid Chat","cwd":"/repo/demo"}`+"\n"+`{"type":"message","message":{"role":"user","content":[{"type":"text","text":"hello sk-secretToken123456"},{"type":"image_url","image_url":"`+imgB64+`"}]}}`+"\n"), 0o644)
	_ = os.WriteFile(settingsPath, []byte(`{"model":"claude-opus-5-5"}`), 0o644)

	items := ScanAll()
	if len(items) != 1 {
		t.Fatalf("expected exactly 1 droid session (skipping .settings.json), got %d: %+v", len(items), items)
	}
	if items[0].ExternalId != "abc-123" || items[0].FilePath != jsonlPath {
		t.Fatalf("unexpected droid summary: %+v", items[0])
	}

	res, err := ReadTranscript(protocol.ExternalReadCommand{
		Harness:    protocol.HarnessKindDroid,
		ExternalId: "abc-123",
	})
	if err != nil {
		t.Fatalf("ReadTranscript failed: %v", err)
	}
	content, _ := res["content"].(string)
	if strings.Contains(content, "sk-secretToken123456") {
		t.Fatalf("secret was not redacted from transcript")
	}
	if !strings.Contains(content, imgB64) {
		t.Fatalf("base64 data:image payload was corrupted by redaction")
	}

	// Verify path traversal outside allowed CLI session roots is rejected
	if _, err := ReadTranscript(protocol.ExternalReadCommand{
		Harness:    protocol.HarnessKindDroid,
		ExternalId: "abc-123",
		FilePath:   filepath.Join(fakeHome, "outside.txt"),
	}); err == nil {
		t.Fatalf("expected path outside allowed session roots to be rejected")
	}
}

func TestScanCodexSkipsOrphansUsesRolloutMtimeAndDiscoversUnindexed(t *testing.T) {
	fakeHome := t.TempDir()
	t.Setenv("CC_SCAN_HOME", fakeHome)

	codexDir := filepath.Join(fakeHome, ".codex")
	sessDir := filepath.Join(codexDir, "sessions", "2026", "12", "08")
	_ = os.MkdirAll(sessDir, 0o755)

	oldIndexTime := time.Now().Add(-3 * time.Hour).UTC().Truncate(time.Second)
	recentRolloutTime := time.Now().Add(-20 * time.Second).UTC().Truncate(time.Second)

	realID := "01a254cc-8572-7ec2-ba78-9c3cbee011a7"
	orphanID := "01a254c7-f386-78a2-b4e5-d05adf95bb08"
	unindexedID := "01a25500-1111-7222-8333-444455556666"

	// session_index.jsonl contains:
	// 1. orphanID with NO rollout file (archived/deleted) -> MUST be skipped
	// 2. realID listed twice (renamed title) with old updated_at -> MUST use latest title + newer rollout mtime
	indexContent := strings.Join([]string{
		`{"id":"` + orphanID + `","thread_name":"Orphan Ghost Session","updated_at":"` + oldIndexTime.Format(time.RFC3339) + `"}`,
		`{"id":"` + realID + `","thread_name":"Old Title","updated_at":"` + oldIndexTime.Format(time.RFC3339) + `"}`,
		`{"id":"` + realID + `","thread_name":"Renamed Real Session","updated_at":"` + oldIndexTime.Format(time.RFC3339) + `"}`,
	}, "\n") + "\n"
	_ = os.WriteFile(filepath.Join(codexDir, "session_index.jsonl"), []byte(indexContent), 0o644)

	realRollout := filepath.Join(sessDir, "rollout-2026-12-08T16-36-59-"+realID+".jsonl")
	_ = os.WriteFile(realRollout, []byte(`{"type":"session_meta","payload":{"cwd":"E:\\githome\\jx3-brain"}}`+"\n"), 0o644)
	_ = os.Chtimes(realRollout, recentRolloutTime, recentRolloutTime)

	unindexedRollout := filepath.Join(sessDir, "rollout-2026-12-08T19-30-00-"+unindexedID+".jsonl")
	_ = os.WriteFile(
		unindexedRollout,
		[]byte(`{"type":"session_meta","payload":{"cwd":"E:\\githome\\brand-new"}}`+"\n"+`{"type":"response_item","message":{"role":"user","content":"Build new gateway"}}`+"\n"),
		0o644,
	)
	_ = os.Chtimes(unindexedRollout, oldIndexTime, oldIndexTime)

	items := ScanAll()
	if len(items) != 2 {
		t.Fatalf("expected 2 valid codex sessions (orphan skipped), got %d: %+v", len(items), items)
	}

	byID := map[string]protocol.ExternalSessionSummary{}
	for _, it := range items {
		byID[it.ExternalId] = it
	}
	if _, exists := byID[orphanID]; exists {
		t.Fatalf("orphan session %s without rollout file should not be emitted", orphanID)
	}

	real, ok := byID[realID]
	if !ok {
		t.Fatalf("missing real codex session %s", realID)
	}
	if real.Title != "Renamed Real Session" {
		t.Fatalf("expected latest title from session_index.jsonl, got %q", real.Title)
	}
	if real.Cwd != `E:\githome\jx3-brain` {
		t.Fatalf("expected cwd from rollout file, got %q", real.Cwd)
	}
	if real.UpdatedAt != recentRolloutTime.Format(time.RFC3339) {
		t.Fatalf("expected rollout mtime %s, got %s", recentRolloutTime.Format(time.RFC3339), real.UpdatedAt)
	}
	if !real.ActiveWriting {
		t.Fatalf("expected recent rollout mtime within activeWriteWindow to set ActiveWriting=true")
	}

	unindexed, ok := byID[unindexedID]
	if !ok {
		t.Fatalf("expected unindexed rollout session %s to be discovered", unindexedID)
	}
	if unindexed.Cwd != `E:\githome\brand-new` || unindexed.Title != "Build new gateway" {
		t.Fatalf("unexpected unindexed session metadata: %+v", unindexed)
	}
}

func TestScanCodexTurnLifecycleAndSkipsEmptyDroidProbe(t *testing.T) {
	fakeHome := t.TempDir()
	t.Setenv("CC_SCAN_HOME", fakeHome)

	codexDir := filepath.Join(fakeHome, ".codex")
	sessDir := filepath.Join(codexDir, "sessions", "2026", "12", "09")
	_ = os.MkdirAll(sessDir, 0o755)

	now := time.Now().UTC().Truncate(time.Second)
	agedMod := now.Add(-12 * time.Minute)
	recentEvent := now.Add(-4 * time.Minute)
	freshMod := now.Add(-5 * time.Second)

	runningID := "01a25900-1111-7222-8333-aaaaaaaaaaaa"
	finishedID := "01a25900-2222-7222-8333-bbbbbbbbbbbb"

	_ = os.WriteFile(
		filepath.Join(codexDir, "session_index.jsonl"),
		[]byte(
			`{"id":"`+runningID+`","thread_name":"Long Reasoning Turn","updated_at":"`+agedMod.Format(time.RFC3339)+`"}`+"\n"+
				`{"id":"`+finishedID+`","thread_name":"Just Finished Turn","updated_at":"`+agedMod.Format(time.RFC3339)+`"}`+"\n",
		),
		0o644,
	)

	// Mid-turn Codex session: Windows-like stale ModTime (12m ago), tail event 4m ago with task_started -> ActiveWriting=true
	runningPath := filepath.Join(sessDir, "rollout-2026-12-09T10-00-00-"+runningID+".jsonl")
	_ = os.WriteFile(
		runningPath,
		[]byte(
			`{"timestamp":"`+agedMod.Format(time.RFC3339)+`","type":"session_meta","payload":{"cwd":"E:\\githome\\jx3-brain"}}`+"\n"+
				`{"timestamp":"`+recentEvent.Format(time.RFC3339)+`","type":"event_msg","payload":{"type":"task_started"}}`+"\n",
		),
		0o644,
	)
	_ = os.Chtimes(runningPath, agedMod, agedMod)

	// Completed Codex session: fresh ModTime (5s ago) but ends with task_complete -> ActiveWriting=false immediately
	finishedPath := filepath.Join(sessDir, "rollout-2026-12-09T10-10-00-"+finishedID+".jsonl")
	_ = os.WriteFile(
		finishedPath,
		[]byte(
			`{"timestamp":"`+agedMod.Format(time.RFC3339)+`","type":"session_meta","payload":{"cwd":"E:\\githome\\jx3-brain"}}`+"\n"+
				`{"timestamp":"`+agedMod.Format(time.RFC3339)+`","type":"event_msg","payload":{"type":"task_started"}}`+"\n"+
				`{"timestamp":"`+freshMod.Format(time.RFC3339)+`","type":"event_msg","payload":{"type":"task_complete"}}`+"\n",
		),
		0o644,
	)
	_ = os.Chtimes(finishedPath, freshMod, freshMod)

	// Empty Droid "New Session" probe file -> MUST be skipped
	droidDir := filepath.Join(fakeHome, ".factory", "sessions", "-E-githome")
	_ = os.MkdirAll(droidDir, 0o755)
	_ = os.WriteFile(
		filepath.Join(droidDir, "empty-probe.jsonl"),
		[]byte(`{"type":"session_start","title":"New Session","cwd":"E:/githome"}`+"\n"),
		0o644,
	)

	items := ScanAll()
	byID := map[string]protocol.ExternalSessionSummary{}
	for _, it := range items {
		byID[it.ExternalId] = it
	}

	if _, exists := byID["empty-probe"]; exists {
		t.Fatalf("empty Droid New Session probe should be skipped")
	}
	runItem, ok := byID[runningID]
	if !ok {
		t.Fatalf("missing running codex session %s", runningID)
	}
	if !runItem.ActiveWriting {
		t.Fatalf("expected mid-turn codex session with task_started to have ActiveWriting=true")
	}
	if runItem.UpdatedAt != recentEvent.Format(time.RFC3339) {
		t.Fatalf("expected UpdatedAt advanced from tail event (%s), got %s", recentEvent.Format(time.RFC3339), runItem.UpdatedAt)
	}

	finItem, ok := byID[finishedID]
	if !ok {
		t.Fatalf("missing finished codex session %s", finishedID)
	}
	if finItem.ActiveWriting {
		t.Fatalf("expected codex session ending in task_complete to have ActiveWriting=false immediately")
	}
}

func TestReadTranscriptBackwardByteRangePagination(t *testing.T) {
	fakeHome := t.TempDir()
	t.Setenv("CC_SCAN_HOME", fakeHome)

	codexDir := filepath.Join(fakeHome, ".codex", "sessions", "2026", "12", "09")
	_ = os.MkdirAll(codexDir, 0o755)
	rolloutPath := filepath.Join(codexDir, "rollout-2026-12-09T12-00-00-01a25999-1111-7222-8333-cccccccccccc.jsonl")

	var expectedLines []string
	expectedLines = append(expectedLines, `{"type":"session_meta","payload":{"cwd":"/repo/history-test","model":"gpt-6.2-sol"}}`)
	for i := 1; i <= 45; i++ {
		pad := strings.Repeat("x", 90)
		// Include one oversized line (#20) larger than our test window (1024 bytes) to verify rescue scan
		if i == 20 {
			pad = strings.Repeat("Z", 1800)
		}
		expectedLines = append(
			expectedLines,
			fmt.Sprintf(`{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"turn-%03d %s"}]}}`, i, pad),
		)
	}
	raw := strings.Join(expectedLines, "\n") + "\n"
	if err := os.WriteFile(rolloutPath, []byte(raw), 0o644); err != nil {
		t.Fatalf("write rollout failed: %v", err)
	}

	// Page backwards using a small 1024-byte window
	var chunks [][]string
	endOffset := int64(0)
	var seenHead string
	for step := 0; step < 30; step++ {
		res, err := ReadTranscript(protocol.ExternalReadCommand{
			Harness:    protocol.HarnessKindCodex,
			ExternalId: "01a25999-1111-7222-8333-cccccccccccc",
			FilePath:   rolloutPath,
			MaxBytes:   1024,
			EndOffset:  endOffset,
		})
		if err != nil {
			t.Fatalf("ReadTranscript step %d failed: %v", step, err)
		}
		if step == 0 {
			seenHead, _ = res["headContent"].(string)
		}
		content, _ := res["content"].(string)
		var lines []string
		for _, ln := range strings.Split(content, "\n") {
			if strings.TrimSpace(ln) != "" {
				lines = append(lines, ln)
			}
		}
		chunks = append(chunks, lines)
		startOff, _ := res["startOffset"].(int64)
		hasMore, _ := res["hasMoreBefore"].(bool)
		if !hasMore {
			if startOff != 0 {
				t.Fatalf("expected startOffset=0 when hasMoreBefore=false, got %d", startOff)
			}
			break
		}
		if endOffset > 0 && startOff >= endOffset {
			t.Fatalf("expected strict backward progress: startOffset=%d >= endOffset=%d", startOff, endOffset)
		}
		endOffset = startOff
	}

	if !strings.Contains(seenHead, `"session_meta"`) {
		t.Fatalf("expected initial truncated read to include headContent with session_meta, got %q", seenHead)
	}
	if len(chunks) < 4 {
		t.Fatalf("expected multi-chunk backward pagination, got only %d chunk(s)", len(chunks))
	}

	// Reassemble oldest-to-newest and assert exact 1:1 match with expectedLines
	var reconstructed []string
	for i := len(chunks) - 1; i >= 0; i-- {
		reconstructed = append(reconstructed, chunks[i]...)
	}
	if len(reconstructed) != len(expectedLines) {
		t.Fatalf("expected %d reconstructed lines, got %d", len(expectedLines), len(reconstructed))
	}
	for i := range expectedLines {
		if reconstructed[i] != expectedLines[i] {
			t.Fatalf("line %d mismatch:\nwant: %s\ngot:  %s", i, expectedLines[i][:80], reconstructed[i][:80])
		}
	}
}

func TestScanCodexAndClaudeFilterSubagentRollouts(t *testing.T) {
	home := t.TempDir()
	t.Setenv("CC_SCAN_HOME", home)

	dayDir := filepath.Join(home, ".codex", "sessions", "2026", "12", "14")
	if err := os.MkdirAll(dayDir, 0o755); err != nil {
		t.Fatal(err)
	}

	rootID := "01a27356-bf6d-7141-816e-732e26ed8dc9"
	forkID := "01a2735c-1111-7222-8333-444455556666"
	subSpawnID := "01a2735c-5527-7690-a3a5-2689d2f517bb"
	subReviewID := "01a2735c-79de-7442-82d1-bdc39d0dbfce"
	internalID := "01a2735c-eb25-7b71-934e-821a5c95dd0f"

	writeRollout := func(id, metaLine string) {
		p := filepath.Join(dayDir, "rollout-2026-12-14T15-02-40-"+id+".jsonl")
		body := metaLine + "\n" + `{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"/goal gameplay"}]}}` + "\n"
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// 1. Root Codex Desktop session -> MUST be kept
	writeRollout(rootID, `{"type":"session_meta","payload":{"id":"`+rootID+`","cwd":"E:\\githome\\chenyuan-v3","source":"vscode"}}`)
	// 2. Manual user /fork thread (has forked_from_id, but top-level source:"vscode") -> MUST be kept
	writeRollout(forkID, `{"type":"session_meta","payload":{"id":"`+forkID+`","forked_from_id":"`+rootID+`","cwd":"E:\\githome\\chenyuan-v3","source":"vscode"}}`)
	// 3. Ultra / spawn_agent subagent -> MUST be skipped
	writeRollout(subSpawnID, `{"type":"session_meta","payload":{"id":"`+subSpawnID+`","forked_from_id":"`+rootID+`","cwd":"E:\\githome\\chenyuan-v3","source":{"subagent":{"thread_spawn":{"parent_thread_id":"`+rootID+`","depth":1,"agent_nickname":"actors"}}}}}`)
	// 4. Review subagent -> MUST be skipped
	writeRollout(subReviewID, `{"type":"session_meta","payload":{"id":"`+subReviewID+`","cwd":"E:\\githome\\chenyuan-v3","source":{"subagent":"review"}}}`)
	// 5. Internal background worker -> MUST be skipped
	writeRollout(internalID, `{"type":"session_meta","payload":{"id":"`+internalID+`","cwd":"E:\\githome\\chenyuan-v3","source":{"internal":"memory_consolidation"}}}`)

	// Claude sessions: top-level kept, subagents/ and sidechain skipped
	claudeProj := filepath.Join(home, ".claude", "projects", "demo")
	claudeSub := filepath.Join(claudeProj, "root-claude", "subagents")
	if err := os.MkdirAll(claudeSub, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeProj, "root-claude.jsonl"), []byte(`{"type":"user","cwd":"/repo/demo","message":{"role":"user","content":"Main Claude chat"}}`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeSub, "agent-abc123.jsonl"), []byte(`{"type":"user","isSidechain":true,"cwd":"/repo/demo","message":{"role":"user","content":"Subagent task"}}`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeProj, "sidechain-only.jsonl"), []byte(`{"type":"user","isSidechain":true,"cwd":"/repo/demo","message":{"role":"user","content":"Sidechain prompt"}}`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	items := ScanAll()
	gotIDs := make(map[string]bool)
	for _, it := range items {
		gotIDs[string(it.Harness)+":"+it.ExternalId] = true
	}

	if !gotIDs["codex:"+rootID] {
		t.Fatalf("expected root codex session %s to be kept, got %+v", rootID, gotIDs)
	}
	if !gotIDs["codex:"+forkID] {
		t.Fatalf("expected manual /fork codex session %s to be kept, got %+v", forkID, gotIDs)
	}
	for _, hidden := range []string{"codex:" + subSpawnID, "codex:" + subReviewID, "codex:" + internalID} {
		if gotIDs[hidden] {
			t.Fatalf("expected subagent/internal codex session %s to be filtered out, got %+v", hidden, gotIDs)
		}
	}
	if !gotIDs["claude:root-claude"] {
		t.Fatalf("expected root claude session to be kept, got %+v", gotIDs)
	}
	if gotIDs["claude:agent-abc123"] || gotIDs["claude:sidechain-only"] {
		t.Fatalf("expected claude subagent/sidechain sessions to be filtered out, got %+v", gotIDs)
	}
}

func TestScanAntigravityFiltersEmptyUntitledProbesAndSidecars(t *testing.T) {
	fakeHome := t.TempDir()
	t.Setenv("CC_SCAN_HOME", fakeHome)

	convDir := filepath.Join(fakeHome, ".gemini", "antigravity-cli", "conversations")
	if err := os.MkdirAll(convDir, 0o755); err != nil {
		t.Fatal(err)
	}

	probeID := "e50a7f6b-1111-4222-8333-444455556666"
	realIdleID := "68a8da19-eaf7-4315-8c7b-019fd92408e7"
	realRunningID := "9b9cec36-72ad-4071-9105-e94b13b3552f"

	// All three DBs have fresh mtimes (< 60s), plus SQLite WAL/SHM sidecars.
	for _, name := range []string{
		probeID + ".db",
		probeID + ".db-wal",
		probeID + ".db-shm",
		realIdleID + ".db",
		realIdleID + ".db-journal",
		realRunningID + ".db",
	} {
		if err := os.WriteFile(filepath.Join(convDir, name), []byte("sqlite-stub"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	mockListOutput := strings.Join([]string{
		"Saved conversations: 3 (total 1.5 MB)",
		"",
		"ID                                    SIZE      MODIFIED          STATUS   TITLE",
		probeID + "  416.0 KB  2026-12-15 15:48  idle     (untitled)",
		realIdleID + "  576.0 KB  2026-12-15 15:48  idle     Refactor auth token sk-secretToken1234567890",
		realRunningID + "  544.0 KB  2026-12-15 15:48  running  (untitled)",
	}, "\n")

	prevFn := listAGYConversationsFn
	prevCustom := listAGYConversationsCustom
	agyConvCacheMu.Lock()
	agyConvCache.ok = false
	agyConvCacheMu.Unlock()
	listAGYConversationsFn = func() (map[string]agyConversationMeta, bool) {
		return parseAGYConversationsList(mockListOutput), true
	}
	listAGYConversationsCustom = true
	t.Cleanup(func() {
		listAGYConversationsFn = prevFn
		listAGYConversationsCustom = prevCustom
		agyConvCacheMu.Lock()
		agyConvCache.ok = false
		agyConvCacheMu.Unlock()
	})

	items := ScanAll()
	if len(items) != 2 {
		t.Fatalf("expected exactly 2 Antigravity sessions (skipping empty untitled idle probe and sidecars), got %d: %+v", len(items), items)
	}

	byID := make(map[string]protocol.ExternalSessionSummary, len(items))
	for _, it := range items {
		byID[it.ExternalId] = it
	}
	if _, exists := byID[probeID]; exists {
		t.Fatalf("empty (untitled) idle probe DB %s must be filtered out", probeID)
	}
	idleItem, ok := byID[realIdleID]
	if !ok {
		t.Fatalf("missing real idle Antigravity session %s", realIdleID)
	}
	if idleItem.ActiveWriting {
		t.Fatalf("expected idle Antigravity session with fresh mtime to have ActiveWriting=false")
	}
	if strings.Contains(idleItem.Title, "sk-secretToken1234567890") || !strings.Contains(idleItem.Title, "Refactor auth token") {
		t.Fatalf("expected redacted real title from agy conversations list, got %q", idleItem.Title)
	}
	runItem, ok := byID[realRunningID]
	if !ok {
		t.Fatalf("missing running Antigravity session %s", realRunningID)
	}
	if !runItem.ActiveWriting {
		t.Fatalf("expected running Antigravity session to have ActiveWriting=true")
	}
}

func TestReadTranscriptRecoversLatestTurnContextOutsideTailAndHead(t *testing.T) {
	home := t.TempDir()
	t.Setenv("CC_SCAN_HOME", home)
	dayDir := filepath.Join(home, ".codex", "sessions", "2026", "12", "18")
	if err := os.MkdirAll(dayDir, 0o755); err != nil {
		t.Fatal(err)
	}
	extID := "01a28000-1111-7222-8333-dddddddddddd"
	rolloutPath := filepath.Join(dayDir, "rollout-2026-12-18T08-00-00-"+extID+".jsonl")

	// Build a large Codex JSONL where:
	// - Opening instructions exceed 256KB headCap
	// - An older turn_context has effort="low", a newer turn_context sits 2MB before EOF with effort="xhigh"
	// - The final 2MB of tool outputs contain NO turn_context lines
	var sb strings.Builder
	sb.WriteString(`{"type":"session_meta","payload":{"id":"` + extID + `","cwd":"/tmp/demo"}}` + "\n")
	sb.WriteString(`{"type":"response_item","payload":{"type":"message","role":"developer","content":[{"type":"input_text","text":"` + strings.Repeat("D", 280*1024) + `"}]}}` + "\n")
	sb.WriteString(`{"type":"turn_context","payload":{"model":"gpt-6.1-sol","effort":"low"}}` + "\n")
	sb.WriteString(`{"type":"turn_context","payload":{"model":"gpt-6.2-sol","effort":"xhigh"}}` + "\n")
	chunkPad := strings.Repeat("T", 64*1024)
	for i := 0; i < 36; i++ {
		sb.WriteString(`{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"` + chunkPad + `"}]}}` + "\n")
	}
	if err := os.WriteFile(rolloutPath, []byte(sb.String()), 0o644); err != nil {
		t.Fatal(err)
	}

	res, err := ReadTranscript(protocol.ExternalReadCommand{
		Harness:    protocol.HarnessKindCodex,
		ExternalId: extID,
		FilePath:   rolloutPath,
		MaxBytes:   256 * 1024,
	})
	if err != nil {
		t.Fatalf("ReadTranscript failed: %v", err)
	}
	headContent, _ := res["headContent"].(string)
	if !strings.Contains(headContent, `"effort":"xhigh"`) || !strings.Contains(headContent, `"model":"gpt-6.2-sol"`) {
		t.Fatalf("expected backward turn_context rescue to append latest xhigh turn_context to headContent, got len=%d tail=%q", len(headContent), headContent[max(0, len(headContent)-300):])
	}
}

func TestFileURIToLocalPath(t *testing.T) {
	if got := fileURIToLocalPath("file:///Users/gordon/githome/CC-AGENT"); got != filepath.Clean("/Users/gordon/githome/CC-AGENT") {
		t.Fatalf("unexpected unix path: %q", got)
	}
	if got := fileURIToLocalPath("file:///E:/githome/tuilan-code-recall-poc"); got != `E:\githome\tuilan-code-recall-poc` {
		t.Fatalf("unexpected windows drive path: %q", got)
	}
	if got := firstWorkspacePathFromURIsJSON(`["file:///Users/gordon/githome/CC-AGENT"]`); got != filepath.Clean("/Users/gordon/githome/CC-AGENT") {
		t.Fatalf("unexpected json array workspace path: %q", got)
	}
}

func TestScanAntigravityDesktopBrainAndReadTranscript(t *testing.T) {
	home := t.TempDir()
	t.Setenv("CC_SCAN_HOME", home)

	convID := "151aac0f-f034-40f9-beff-69ede11f7a9e"
	subID := "1e12165a-73e4-4659-a359-8386fe803f3a"
	logDir := filepath.Join(home, ".gemini", "antigravity", "brain", convID, ".system_generated", "logs")
	if err := os.MkdirAll(logDir, 0o755); err != nil {
		t.Fatal(err)
	}
	transcriptPath := filepath.Join(logDir, "transcript.jsonl")
	transcript := strings.Join([]string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-18T08:44:56Z","content":"<USER_REQUEST>\n帮我检查 MAC-DEV 列表\n</USER_REQUEST>\nActive Workspaces:\n- /Users/gordon/githome/CC-AGENT"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-18T08:45:01Z","model":"gemini-4-carbon-high","content":"已定位问题"}`,
	}, "\n") + "\n"
	if err := os.WriteFile(transcriptPath, []byte(transcript), 0o644); err != nil {
		t.Fatal(err)
	}

	// Subagent transcript (no USER_EXPLICIT USER_INPUT) must be excluded in fallback scan
	subDir := filepath.Join(home, ".gemini", "antigravity", "brain", subID, ".system_generated", "logs")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(subDir, "transcript.jsonl"), []byte(`{"step_index":0,"source":"SYSTEM","type":"SYSTEM_MESSAGE","content":"subagent"}`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	items := ScanAll()
	var hit *protocol.ExternalSessionSummary
	for i := range items {
		if items[i].Harness == protocol.HarnessKindAntigravity && items[i].ExternalId == convID {
			hit = &items[i]
		}
		if items[i].ExternalId == subID {
			t.Fatalf("expected subagent conversation %s to be excluded", subID)
		}
	}
	if hit == nil {
		t.Fatalf("expected Antigravity desktop conversation %s to be discovered, got %+v", convID, items)
	}
	if hit.Cwd != filepath.Clean("/Users/gordon/githome/CC-AGENT") {
		t.Fatalf("expected Cwd=/Users/gordon/githome/CC-AGENT, got %q", hit.Cwd)
	}
	if !strings.Contains(hit.Title, "帮我检查 MAC-DEV 列表") {
		t.Fatalf("unexpected title: %q", hit.Title)
	}
	if hit.FilePath != transcriptPath {
		t.Fatalf("expected FilePath=%q, got %q", transcriptPath, hit.FilePath)
	}

	// Verify ReadTranscript allows and reads brain transcript.jsonl
	res, err := ReadTranscript(protocol.ExternalReadCommand{
		Harness:    protocol.HarnessKindAntigravity,
		ExternalId: convID,
		FilePath:   transcriptPath,
	})
	if err != nil {
		t.Fatalf("ReadTranscript failed for Antigravity desktop transcript: %v", err)
	}
	content, _ := res["content"].(string)
	if !strings.Contains(content, "已定位问题") {
		t.Fatalf("expected transcript content to include assistant reply, got %q", content)
	}
}

func TestScanAllCachesUnchangedFilesAndInvalidatesOnUpdate(t *testing.T) {
	home := t.TempDir()
	t.Setenv("CC_SCAN_HOME", home)

	// Seed a historical Codex rollout (>2m old) + Droid session
	codexDir := filepath.Join(home, ".codex", "sessions", "2026", "12", "01")
	if err := os.MkdirAll(codexDir, 0o755); err != nil {
		t.Fatal(err)
	}
	codexID := "01a20000-1111-7222-8333-444455556666"
	codexPath := filepath.Join(codexDir, "rollout-2026-12-01-"+codexID+".jsonl")
	codexBody := `{"timestamp":"2026-12-01T10:00:00Z","type":"session_meta","payload":{"id":"` + codexID + `","cwd":"/tmp/repo","source":"cli"}}` + "\n" +
		`{"timestamp":"2026-12-01T10:00:01Z","type":"event_msg","payload":{"type":"task_complete"}}` + "\n" +
		`{"title":"Initial Codex Title","cwd":"/tmp/repo"}` + "\n"
	if err := os.WriteFile(codexPath, []byte(codexBody), 0o644); err != nil {
		t.Fatal(err)
	}
	oldTime := time.Now().Add(-10 * time.Minute)
	_ = os.Chtimes(codexPath, oldTime, oldTime)

	droidDir := filepath.Join(home, ".factory", "sessions", "proj-a")
	if err := os.MkdirAll(droidDir, 0o755); err != nil {
		t.Fatal(err)
	}
	droidPath := filepath.Join(droidDir, "droid-cache-test.jsonl")
	droidBody := `{"type":"message","title":"Initial Droid Title","cwd":"/tmp/droid-repo","message":{"role":"user","content":"hello"}}` + "\n"
	if err := os.WriteFile(droidPath, []byte(droidBody), 0o644); err != nil {
		t.Fatal(err)
	}

	// First scan populates caches
	items1 := ScanAll()
	findByID := func(items []protocol.ExternalSessionSummary, id string) *protocol.ExternalSessionSummary {
		for i := range items {
			if items[i].ExternalId == id {
				return &items[i]
			}
		}
		return nil
	}
	if got := findByID(items1, codexID); got == nil || got.Title != "Initial Codex Title" || got.ActiveWriting {
		t.Fatalf("unexpected first codex scan result: %+v", got)
	}
	if got := findByID(items1, "droid-cache-test"); got == nil || got.Title != "Initial Droid Title" {
		t.Fatalf("unexpected first droid scan result: %+v", got)
	}

	codexRolloutCacheMu.Lock()
	_, hasCodexCache := codexRolloutCache[codexPath]
	codexRolloutCacheMu.Unlock()
	fileMetaCacheMu.Lock()
	_, hasDroidCache := fileMetaCache["droid:"+droidPath]
	fileMetaCacheMu.Unlock()
	if !hasCodexCache || !hasDroidCache {
		t.Fatalf("expected scanner caches to be populated (codex=%v, droid=%v)", hasCodexCache, hasDroidCache)
	}

	// Second scan hits cache and returns identical metadata
	items2 := ScanAll()
	if got := findByID(items2, "droid-cache-test"); got == nil || got.Title != "Initial Droid Title" {
		t.Fatalf("unexpected cached droid scan result: %+v", got)
	}

	// Mutating file size/mtime must invalidate cache immediately
	updatedDroid := `{"type":"message","title":"Updated Droid Title v2","cwd":"/tmp/droid-repo","message":{"role":"user","content":"updated"}}` + "\n"
	if err := os.WriteFile(droidPath, []byte(updatedDroid), 0o644); err != nil {
		t.Fatal(err)
	}
	items3 := ScanAll()
	if got := findByID(items3, "droid-cache-test"); got == nil || got.Title != "Updated Droid Title v2" {
		t.Fatalf("expected cache invalidation after file update, got %+v", got)
	}
}

func TestReadTranscriptRejectsBinarySQLiteAndProtobufStores(t *testing.T) {
	home := t.TempDir()
	t.Setenv("CC_SCAN_HOME", home)
	convDir := filepath.Join(home, ".gemini", "antigravity", "conversations")
	if err := os.MkdirAll(convDir, 0o755); err != nil {
		t.Fatal(err)
	}

	// Build a multi-MB SQLite-like binary payload that would explode >3x in JSON if read
	binPayload := make([]byte, 2*1024*1024)
	copy(binPayload, []byte("SQLite format 3\x00"))
	for i := 16; i < len(binPayload); i++ {
		binPayload[i] = byte((i*31 + 17) & 0xff)
	}

	dbPath := filepath.Join(convDir, "11111111-2222-3333-4444-555555555555.db")
	pbPath := filepath.Join(convDir, "22222222-3333-4444-5555-666666666666.pb")
	rawPath := filepath.Join(convDir, "33333333-4444-5555-6666-777777777777.dat")
	for _, p := range []string{dbPath, pbPath, rawPath} {
		if err := os.WriteFile(p, binPayload, 0o644); err != nil {
			t.Fatal(err)
		}
	}

	for _, tc := range []struct {
		name string
		id   string
		path string
	}{
		{"sqlite_db", "11111111-2222-3333-4444-555555555555", dbPath},
		{"protobuf_pb", "22222222-3333-4444-5555-666666666666", pbPath},
		{"sniffed_sqlite_dat", "33333333-4444-5555-6666-777777777777", rawPath},
	} {
		res, err := ReadTranscript(protocol.ExternalReadCommand{
			Harness:    protocol.HarnessKindAntigravity,
			ExternalId: tc.id,
			FilePath:   tc.path,
		})
		if err != nil {
			t.Fatalf("%s: unexpected error: %v", tc.name, err)
		}
		if isBin, _ := res["binary"].(bool); !isBin {
			t.Fatalf("%s: expected binary=true, got %+v", tc.name, res)
		}
		if content, _ := res["content"].(string); content != "" {
			t.Fatalf("%s: expected empty content for binary store, got %d bytes", tc.name, len(content))
		}
		if sz, _ := res["size"].(int64); sz != int64(len(binPayload)) {
			t.Fatalf("%s: expected size=%d, got %v", tc.name, len(binPayload), res["size"])
		}
		encoded, merr := json.Marshal(res)
		if merr != nil {
			t.Fatalf("%s: marshal failed: %v", tc.name, merr)
		}
		if len(encoded) > 512 {
			t.Fatalf("%s: expected lightweight metadata frame (<512B), got %d bytes", tc.name, len(encoded))
		}
	}
}

func TestReadTranscriptSkipHeadOmits256KBHeadWhileKeepingCodexTurnContext(t *testing.T) {
	home := t.TempDir()
	t.Setenv("CC_SCAN_HOME", home)
	dayDir := filepath.Join(home, ".codex", "sessions", "2026", "12", "28")
	if err := os.MkdirAll(dayDir, 0o755); err != nil {
		t.Fatal(err)
	}
	extID := "01a29000-1111-7222-8333-eeeeeeeeeeee"
	rolloutPath := filepath.Join(dayDir, "rollout-2026-12-28T08-00-00-"+extID+".jsonl")

	var sb strings.Builder
	sb.WriteString(`{"type":"session_meta","payload":{"id":"` + extID + `","cwd":"/tmp/skip-head"}}` + "\n")
	sb.WriteString(`{"type":"response_item","payload":{"type":"message","role":"developer","content":[{"type":"input_text","text":"` + strings.Repeat("H", 220*1024) + `"}]}}` + "\n")
	sb.WriteString(`{"type":"turn_context","payload":{"model":"gpt-6.2-sol","effort":"high"}}` + "\n")
	chunkPad := strings.Repeat("A", 32*1024)
	for i := 0; i < 8; i++ {
		sb.WriteString(`{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"` + chunkPad + `"}]}}` + "\n")
	}
	if err := os.WriteFile(rolloutPath, []byte(sb.String()), 0o644); err != nil {
		t.Fatal(err)
	}

	resSkip, err := ReadTranscript(protocol.ExternalReadCommand{
		Harness:    protocol.HarnessKindCodex,
		ExternalId: extID,
		FilePath:   rolloutPath,
		MaxBytes:   96 * 1024,
		SkipHead:   true,
	})
	if err != nil {
		t.Fatalf("ReadTranscript(SkipHead=true) failed: %v", err)
	}
	headSkip, _ := resSkip["headContent"].(string)
	if len(headSkip) > 2048 {
		t.Fatalf("expected SkipHead=true to omit 220KB opening prompt, got headContent len=%d", len(headSkip))
	}
	if !strings.Contains(headSkip, `"model":"gpt-6.2-sol"`) {
		t.Fatalf("expected SkipHead=true to retain tiny Codex turn_context rescue, got %q", headSkip)
	}
	if strings.Contains(headSkip, strings.Repeat("H", 1024)) {
		t.Fatalf("SkipHead=true leaked opening developer prompt into headContent")
	}

	// Non-Codex JSONL with SkipHead=true should omit headContent completely
	claudeDir := filepath.Join(home, ".claude", "projects", "demo")
	if err := os.MkdirAll(claudeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	claudePath := filepath.Join(claudeDir, "claude-skip-head.jsonl")
	var csb strings.Builder
	csb.WriteString(`{"type":"user","message":{"role":"user","content":"` + strings.Repeat("C", 180*1024) + `"}}` + "\n")
	for i := 0; i < 6; i++ {
		csb.WriteString(`{"type":"assistant","message":{"role":"assistant","content":"` + chunkPad + `"}}` + "\n")
	}
	if err := os.WriteFile(claudePath, []byte(csb.String()), 0o644); err != nil {
		t.Fatal(err)
	}
	resClaude, err := ReadTranscript(protocol.ExternalReadCommand{
		Harness:    protocol.HarnessKindClaude,
		ExternalId: "claude-skip-head",
		FilePath:   claudePath,
		MaxBytes:   64 * 1024,
		SkipHead:   true,
	})
	if err != nil {
		t.Fatalf("ReadTranscript(Claude SkipHead=true) failed: %v", err)
	}
	if _, hasHead := resClaude["headContent"]; hasHead {
		t.Fatalf("expected Claude SkipHead=true to omit headContent entirely")
	}
}

func TestScanAllPopulatesFileSizeAndFingerprintShortCircuits(t *testing.T) {
	home := t.TempDir()
	t.Setenv("CC_SCAN_HOME", home)
	claudeDir := filepath.Join(home, ".claude", "projects", "fp-demo")
	if err := os.MkdirAll(claudeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(claudeDir, "fp-session-1.jsonl")
	body1 := `{"type":"user","cwd":"/tmp/fp-demo","message":{"role":"user","content":"hello fingerprint"}}` + "\n"
	if err := os.WriteFile(p, []byte(body1), 0o644); err != nil {
		t.Fatal(err)
	}

	items1, fp1, unchanged1 := ScanAllWithFingerprint("")
	if unchanged1 || fp1 == "" || len(items1) != 1 {
		t.Fatalf("expected initial scan with fingerprint, got unchanged=%v fp=%q len=%d", unchanged1, fp1, len(items1))
	}
	if items1[0].FileSize != int64(len(body1)) {
		t.Fatalf("expected FileSize=%d, got %d", len(body1), items1[0].FileSize)
	}

	items2, fp2, unchanged2 := ScanAllWithFingerprint(fp1)
	if !unchanged2 || fp2 != fp1 || items2 != nil {
		t.Fatalf("expected unchanged=true on matching fingerprint, got unchanged=%v fp=%q items=%v", unchanged2, fp2, items2)
	}

	body2 := body1 + `{"type":"assistant","message":{"role":"assistant","content":"new reply appended"}}` + "\n"
	if err := os.WriteFile(p, []byte(body2), 0o644); err != nil {
		t.Fatal(err)
	}
	items3, fp3, unchanged3 := ScanAllWithFingerprint(fp1)
	if unchanged3 || fp3 == fp1 || len(items3) != 1 || items3[0].FileSize != int64(len(body2)) {
		t.Fatalf("expected changed fingerprint and updated FileSize=%d, got unchanged=%v fpEqual=%v items=%+v", len(body2), unchanged3, fp3 == fp1, items3)
	}
}
