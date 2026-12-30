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

	buf.Ack(3)
	e4, _ := buf.Append("hst_1", "ses_1", "", protocol.UnifiedEventTypeStatus, nil)
	if e4.Seq != 4 {
		t.Fatalf("expected seq 4, got %d", e4.Seq)
	}
}

func TestReplayBufferRebasePreservesUnsentEventsAtCapacity(t *testing.T) {
	buf := NewReplayBuffer(DefaultKeepaliveConfig().MaxBuffered)
	for i := 0; i < 4096; i++ {
		if _, err := buf.Append("hst_1", "", "", protocol.UnifiedEventTypeStatus, i); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := buf.Append("hst_1", "", "", protocol.UnifiedEventTypeStatus, nil); err != errReplayBufferFull {
		t.Fatalf("expected backpressure, got %v", err)
	}
	space := buf.waitForSpace()
	if err := buf.rebase(maxEventSeq); err != errEventSequenceExhausted || buf.LastSeq() != 4096 {
		t.Fatalf("overflow changed replay sequence: last=%d err=%v", buf.LastSeq(), err)
	}
	if err := buf.rebase(5000); err != nil {
		t.Fatal(err)
	}
	buf.Ack(9097) // An impossible acknowledgement must not release the buffer.
	select {
	case <-space:
		t.Fatal("invalid ACK released backpressure")
	default:
	}
	replay := buf.ReplayFrom(5001)
	if len(replay) != 4096 || replay[0].Seq != 5001 || string(replay[0].Payload) != "0" || replay[len(replay)-1].Seq != 9096 {
		t.Fatalf("invalid rebased replay of %d events", len(replay))
	}
	buf.Ack(5001)
	select {
	case <-space:
	default:
		t.Fatal("valid ACK did not release backpressure")
	}
	ev, err := buf.Append("hst_1", "", "", protocol.UnifiedEventTypeStatus, nil)
	if err != nil || ev.Seq != 9097 {
		t.Fatalf("append after ACK: seq=%d err=%v", ev.Seq, err)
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
