package transport

import (
	"encoding/json"
	"math"
	"sync"
	"time"

	"cc-agent/host/internal/protocol"
)

// KeepaliveConfig defines Cloudflare-safe WSS heartbeat and backoff parameters.
type KeepaliveConfig struct {
	PingInterval            time.Duration
	PongTimeout             time.Duration
	WriteTimeout            time.Duration
	BaseBackoff             time.Duration
	MaxBackoff              time.Duration
	StableConnResetDuration time.Duration
	MaxBuffered             int
}

func DefaultKeepaliveConfig() KeepaliveConfig {
	return KeepaliveConfig{
		PingInterval:            30 * time.Second,
		PongTimeout:             10 * time.Second,
		WriteTimeout:            20 * time.Second,
		BaseBackoff:             1 * time.Second,
		MaxBackoff:              30 * time.Second,
		StableConnResetDuration: 10 * time.Second,
		MaxBuffered:             4096,
	}
}

// ReplayBuffer buffers sequenced host events prior to Cloud acknowledgement so
// transient network drops never lose events (FR-HOST-03).
type ReplayBuffer struct {
	mu      sync.Mutex
	nextSeq int64
	ackSeq  int64
	maxSize int
	events  []protocol.SequencedEventEnvelope
}

func NewReplayBuffer(maxSize int) *ReplayBuffer {
	if maxSize <= 0 {
		maxSize = 4096
	}
	return &ReplayBuffer{maxSize: maxSize}
}

func (b *ReplayBuffer) Append(hostID, sessionID, taskID string, eventType protocol.UnifiedEventType, payload any) (protocol.SequencedEventEnvelope, error) {
	var raw json.RawMessage
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return protocol.SequencedEventEnvelope{}, err
		}
		raw = encoded
	}

	b.mu.Lock()
	defer b.mu.Unlock()
	b.nextSeq++
	env := protocol.SequencedEventEnvelope{
		Seq:       b.nextSeq,
		HostID:    hostID,
		SessionID: sessionID,
		TaskID:    taskID,
		EventType: eventType,
		TS:        time.Now().UTC().Format(time.RFC3339Nano),
		Payload:   raw,
	}
	b.events = append(b.events, env)
	if len(b.events) > b.maxSize {
		b.events = b.events[len(b.events)-b.maxSize:]
	}
	return env, nil
}

// AdvanceMinSeq advances nextSeq to at least minSeq (e.g. after reconnect when
// Cloud already persisted higher seqs from an earlier process lifetime).
func (b *ReplayBuffer) AdvanceMinSeq(minSeq int64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if minSeq > b.nextSeq {
		b.nextSeq = minSeq
	}
	if minSeq > b.ackSeq {
		b.ackSeq = minSeq
	}
}

func (b *ReplayBuffer) Ack(ackSeq int64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if ackSeq > b.ackSeq {
		b.ackSeq = ackSeq
	}
	cut := 0
	for cut < len(b.events) && b.events[cut].Seq <= b.ackSeq {
		cut++
	}
	if cut > 0 {
		b.events = append([]protocol.SequencedEventEnvelope(nil), b.events[cut:]...)
	}
}

func (b *ReplayBuffer) ReplayFrom(fromSeq int64) []protocol.SequencedEventEnvelope {
	b.mu.Lock()
	defer b.mu.Unlock()
	var out []protocol.SequencedEventEnvelope
	for _, ev := range b.events {
		if ev.Seq >= fromSeq {
			out = append(out, ev)
		}
	}
	return out
}

func (b *ReplayBuffer) LastSeq() int64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.nextSeq
}

func (b *ReplayBuffer) AckSeq() int64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.ackSeq
}

func (b *ReplayBuffer) BufferedCount() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.events)
}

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
