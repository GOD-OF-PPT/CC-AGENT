package transport

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sync"
	"time"

	"cc-agent/host/internal/protocol"
)

// Reserve the largest JavaScript safe integer for the next-sequence cursor.
const maxEventSeq int64 = (1 << 53) - 2

var errReplayBufferFull = errors.New("replay buffer is full")
var errEventSequenceExhausted = errors.New("host event sequence exhausted")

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
	space   chan struct{}
}

func NewReplayBuffer(maxSize int) *ReplayBuffer {
	if maxSize <= 0 {
		maxSize = 4096
	}
	return &ReplayBuffer{maxSize: maxSize}
}

func (b *ReplayBuffer) Append(hostID, sessionID, taskID string, eventType protocol.UnifiedEventType, payload any) (protocol.SequencedEventEnvelope, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.nextSeq >= maxEventSeq {
		return protocol.SequencedEventEnvelope{}, errEventSequenceExhausted
	}
	if len(b.events) == b.maxSize {
		return protocol.SequencedEventEnvelope{}, errReplayBufferFull
	}

	var raw json.RawMessage
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return protocol.SequencedEventEnvelope{}, err
		}
		raw = encoded
	}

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
	return env, nil
}

// rebase assigns the first welcome's persisted watermark to this process's
// unsent backlog. The watermark belongs to an earlier sequence space.
func (b *ReplayBuffer) rebase(ackSeq int64) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if ackSeq < 0 || ackSeq > maxEventSeq-int64(len(b.events)) {
		return errEventSequenceExhausted
	}
	b.ackSeq = ackSeq
	b.nextSeq = ackSeq
	for i := range b.events {
		b.nextSeq++
		b.events[i].Seq = b.nextSeq
	}
	return nil
}

func (b *ReplayBuffer) Ack(ackSeq int64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if ackSeq <= b.ackSeq || ackSeq > b.nextSeq {
		return
	}
	b.ackSeq = ackSeq
	cut := 0
	for cut < len(b.events) && b.events[cut].Seq <= b.ackSeq {
		cut++
	}
	if cut > 0 {
		clear(b.events[:cut])
		b.events = b.events[cut:]
		if b.space != nil {
			close(b.space)
			b.space = nil
		}
	}
}

func (b *ReplayBuffer) waitForSpace() <-chan struct{} {
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(b.events) < b.maxSize {
		return nil
	}
	if b.space == nil {
		b.space = make(chan struct{})
		fmt.Printf("[cc-host] replay buffer full (%d events, seq %d–%d); pausing producers until Cloud ACK\n",
			b.maxSize, b.events[0].Seq, b.nextSeq)
	}
	return b.space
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
