package wss

import (
	"testing"
	"time"
)

func TestCloudflareConfigSafeUnder100s(t *testing.T) {
	cfg := DefaultCloudflareConfig()
	if cfg.PingInterval+cfg.PongTimeout >= 100*time.Second {
		t.Fatalf("ping+pong (%v) must be well below Cloudflare 100s idle timeout", cfg.PingInterval+cfg.PongTimeout)
	}
}

func TestReplayBuffer_AckAndReconnectReplay(t *testing.T) {
	buf := NewReplayBuffer(10)
	f1 := buf.Append("status", "running")
	f2 := buf.Append("message", "hello")
	f3 := buf.Append("approval_request", "git push")

	if f1.Seq != 1 || f2.Seq != 2 || f3.Seq != 3 {
		t.Fatalf("expected monotonic seq 1,2,3 got %d,%d,%d", f1.Seq, f2.Seq, f3.Seq)
	}

	buf.Ack(1)
	replay := buf.ReplayFrom(2)
	if len(replay) != 2 || replay[0].Seq != 2 || replay[1].Seq != 3 {
		t.Fatalf("expected replay [2,3], got %+v", replay)
	}

	buf.Ack(3)
	if rem := buf.ReplayFrom(1); len(rem) != 0 {
		t.Fatalf("expected empty buffer after full ack, got %+v", rem)
	}
}

func TestBackoffAndHeartbeatTimeout(t *testing.T) {
	cfg := DefaultCloudflareConfig()
	if got := BackoffDuration(cfg, 0); got != 1*time.Second {
		t.Fatalf("attempt 0: want 1s got %v", got)
	}
	if got := BackoffDuration(cfg, 3); got != 8*time.Second {
		t.Fatalf("attempt 3: want 8s got %v", got)
	}
	if got := BackoffDuration(cfg, 10); got != 30*time.Second {
		t.Fatalf("attempt 10: want capped 30s got %v", got)
	}

	t0 := time.Now()
	if !HeartbeatHealthy(cfg, t0, t0.Add(2*time.Second), t0.Add(15*time.Second)) {
		t.Fatalf("expected healthy when pong received after ping")
	}
	if HeartbeatHealthy(cfg, t0, t0.Add(-5*time.Second), t0.Add(11*time.Second)) {
		t.Fatalf("expected unhealthy when pong overdue past PongTimeout")
	}
}
