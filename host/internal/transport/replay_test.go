package transport

import (
	"testing"
	"time"

	"cc-agent/host/internal/protocol"
)

func TestReplayBufferLifecycle(t *testing.T) {
	buf := NewReplayBuffer(10)

	e1, err := buf.Append("hst_1", "ses_1", "", protocol.UnifiedEventTypeMessage, map[string]string{"text": "a"})
	if err != nil {
		t.Fatalf("append 1 failed: %v", err)
	}
	e2, _ := buf.Append("hst_1", "ses_1", "", protocol.UnifiedEventTypeStatus, map[string]string{"state": "ok"})
	e3, _ := buf.Append("hst_1", "ses_1", "", protocol.UnifiedEventTypeUsage, map[string]int{"tokens": 42})

	if e1.Seq != 1 || e2.Seq != 2 || e3.Seq != 3 {
		t.Fatalf("unexpected seqs: %d %d %d", e1.Seq, e2.Seq, e3.Seq)
	}
	if buf.BufferedCount() != 3 {
		t.Fatalf("expected 3 buffered, got %d", buf.BufferedCount())
	}

	buf.Ack(1)
	if buf.BufferedCount() != 2 || buf.AckSeq() != 1 {
		t.Fatalf("expected 2 buffered after ack=1, got %d", buf.BufferedCount())
	}

	replay := buf.ReplayFrom(2)
	if len(replay) != 2 || replay[0].Seq != 2 || replay[1].Seq != 3 {
		t.Fatalf("unexpected replay slice: %+v", replay)
	}

	buf.AdvanceMinSeq(10)
	e4, _ := buf.Append("hst_1", "ses_1", "", protocol.UnifiedEventTypeStatus, nil)
	if e4.Seq != 11 {
		t.Fatalf("expected seq 11 after AdvanceMinSeq(10), got %d", e4.Seq)
	}
}

func TestBackoffBounds(t *testing.T) {
	cfg := DefaultKeepaliveConfig()
	if got := BackoffDuration(cfg, 0); got != 1*time.Second {
		t.Fatalf("attempt 0: expected 1s, got %v", got)
	}
	if got := BackoffDuration(cfg, 3); got != 8*time.Second {
		t.Fatalf("attempt 3: expected 8s, got %v", got)
	}
	if got := BackoffDuration(cfg, 10); got != 30*time.Second {
		t.Fatalf("attempt 10: expected capped 30s, got %v", got)
	}
}
