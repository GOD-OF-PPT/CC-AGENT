package wss

import (
	"math"
	"sync"
	"time"
)

// KeepaliveConfig defines Cloudflare-safe WSS heartbeat and backoff parameters (Spike 7).
// Cloudflare proxy idle timeout is ~100s; 30s Ping + 10s Pong deadline guarantees
// traffic well within the idle window while detecting dead sockets quickly.
type KeepaliveConfig struct {
	PingInterval time.Duration
	PongTimeout  time.Duration
	BaseBackoff  time.Duration
	MaxBackoff   time.Duration
	MaxBuffered  int
}

// DefaultCloudflareConfig returns production defaults for Cloudflare-proxied WSS.
func DefaultCloudflareConfig() KeepaliveConfig {
	return KeepaliveConfig{
		PingInterval: 30 * time.Second,
		PongTimeout:  10 * time.Second,
		BaseBackoff:  1 * time.Second,
		MaxBackoff:   30 * time.Second,
		MaxBuffered:  4096,
	}
}

// EventFrame represents a host-to-cloud sequenced event frame.
type EventFrame struct {
	Seq     uint64 `json:"seq"`
	Type    string `json:"type"`
	Payload string `json:"payload"`
}

// ReplayBuffer stores unacknowledged outbound frames so host disconnects never drop events (FR-HOST-03).
type ReplayBuffer struct {
	mu      sync.Mutex
	nextSeq uint64
	ackSeq  uint64
	maxSize int
	frames  []EventFrame
}

func NewReplayBuffer(maxSize int) *ReplayBuffer {
	if maxSize <= 0 {
		maxSize = 4096
	}
	return &ReplayBuffer{maxSize: maxSize}
}

// Append assigns the next monotonic sequence number and stores the frame until acked.
func (b *ReplayBuffer) Append(eventType, payload string) EventFrame {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.nextSeq++
	f := EventFrame{Seq: b.nextSeq, Type: eventType, Payload: payload}
	b.frames = append(b.frames, f)
	if len(b.frames) > b.maxSize {
		b.frames = b.frames[len(b.frames)-b.maxSize:]
	}
	return f
}

// Ack prunes all buffered frames with seq <= ackSeq.
func (b *ReplayBuffer) Ack(ackSeq uint64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if ackSeq > b.ackSeq {
		b.ackSeq = ackSeq
	}
	cut := 0
	for cut < len(b.frames) && b.frames[cut].Seq <= b.ackSeq {
		cut++
	}
	if cut > 0 {
		b.frames = append([]EventFrame(nil), b.frames[cut:]...)
	}
}

// ReplayFrom returns all buffered frames with seq >= fromSeq (for reconnect gap recovery).
func (b *ReplayBuffer) ReplayFrom(fromSeq uint64) []EventFrame {
	b.mu.Lock()
	defer b.mu.Unlock()
	var out []EventFrame
	for _, f := range b.frames {
		if f.Seq >= fromSeq {
			out = append(out, f)
		}
	}
	return out
}

// BackoffDuration computes bounded exponential backoff for reconnect attempt n (0-indexed).
func BackoffDuration(cfg KeepaliveConfig, attempt int) time.Duration {
	if attempt < 0 {
		attempt = 0
	}
	mult := math.Pow(2, float64(attempt))
	d := time.Duration(float64(cfg.BaseBackoff) * mult)
	if d > cfg.MaxBackoff || d <= 0 {
		return cfg.MaxBackoff
	}
	return d
}

// HeartbeatHealthy checks whether the connection is still alive given last pong and ping timestamps.
func HeartbeatHealthy(cfg KeepaliveConfig, lastPingSent, lastPongRecv, now time.Time) bool {
	if lastPingSent.IsZero() {
		return true
	}
	if !lastPongRecv.Before(lastPingSent) {
		return true
	}
	return now.Sub(lastPingSent) <= cfg.PongTimeout
}
