package transport

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"

	"cc-agent/host/internal/config"
	"cc-agent/host/internal/protocol"
	"cc-agent/host/internal/redact"
)

var ErrTokenRevoked = errors.New("host device token revoked or unauthorized")
var ErrHostStopped = errors.New("host explicitly stopped")

const (
	CloseCodeTokenRevoked = 4001
	CloseCodeHostStopped  = 4002
)

type CommandHandler func(ctx context.Context, frame protocol.WSFrame)

type MetricsProvider func() (protocol.HostMetrics, []protocol.CLIProbeInfo)

type Client struct {
	cfg             *config.HostConfig
	hostVersion     string
	capabilities    []string
	keepalive       KeepaliveConfig
	heartbeatEvery  time.Duration
	replay          *ReplayBuffer
	onCommand       CommandHandler
	metricsProvider MetricsProvider
	onConnected     func()
	processStartID  string

	eventMu          sync.Mutex
	eventConn        *websocket.Conn
	sequenceAssigned bool
	highestSent      int64

	writeMu             sync.Mutex
	outboundWindowStart time.Time
	outboundWindowBytes int64
	lastTrafficWarnAt   time.Time
	connMu              sync.RWMutex
	conn                *websocket.Conn
}

type ClientOptions struct {
	Config          *config.HostConfig
	HostVersion     string
	Capabilities    []string
	Keepalive       *KeepaliveConfig
	HeartbeatEvery  time.Duration
	OnCommand       CommandHandler
	MetricsProvider MetricsProvider
	OnConnected     func()
}

func NewClient(opts ClientOptions) *Client {
	ka := DefaultKeepaliveConfig()
	if opts.Keepalive != nil {
		ka = *opts.Keepalive
	}
	hb := opts.HeartbeatEvery
	if hb <= 0 {
		sec := 15
		if opts.Config != nil && opts.Config.HeartbeatSec > 0 {
			sec = opts.Config.HeartbeatSec
		}
		hb = time.Duration(sec) * time.Second
	}
	return &Client{
		cfg:             opts.Config,
		hostVersion:     opts.HostVersion,
		capabilities:    opts.Capabilities,
		keepalive:       ka,
		heartbeatEvery:  hb,
		replay:          NewReplayBuffer(ka.MaxBuffered),
		onCommand:       opts.OnCommand,
		metricsProvider: opts.MetricsProvider,
		onConnected:     opts.OnConnected,
		processStartID:  rand.Text(),
	}
}

func (c *Client) ReplayBuffer() *ReplayBuffer {
	return c.replay
}

func BuildWSURL(cloudURL string) (string, error) {
	u, err := url.Parse(strings.TrimRight(cloudURL, "/"))
	if err != nil {
		return "", err
	}
	switch u.Scheme {
	case "https":
		u.Scheme = "wss"
	case "http":
		u.Scheme = "ws"
	case "ws", "wss":
		// already ws
	default:
		return "", fmt.Errorf("unsupported cloud URL scheme: %s", u.Scheme)
	}
	u.Path = strings.TrimRight(u.Path, "/") + "/ws/host"
	return u.String(), nil
}

// SendEvent retains events through transport failures and waits for a Cloud
// acknowledgement when the replay buffer is full. The first welcome assigns
// the final wire sequence to events queued before the connection.
func (c *Client) SendEvent(ctx context.Context, sessionID, taskID string, eventType protocol.UnifiedEventType, payload any) (int64, error) {
	for ctx.Err() == nil {
		c.eventMu.Lock()
		env, err := c.replay.Append(c.cfg.HostID, sessionID, taskID, eventType, payload)
		if errors.Is(err, errReplayBufferFull) {
			space := c.replay.waitForSpace()
			c.eventMu.Unlock()
			if space != nil {
				select {
				case <-space:
				case <-ctx.Done():
				}
			}
			continue
		}
		if err == nil && c.eventConn != nil {
			conn := c.eventConn
			if writeErr := c.writeEvent(conn, env); writeErr != nil {
				fmt.Printf("[cc-host] host.event seq %d queued for replay after write failure: %s\n", env.Seq, redact.String(writeErr.Error()))
				c.eventConn = nil
				_ = conn.Close()
			}
		}
		c.eventMu.Unlock()
		return env.Seq, err
	}
	return 0, ctx.Err()
}

// writeEvent is called with eventMu held. A failed write may have reached the
// peer, so the next welcome may confirm any sequence we attempted to send.
func (c *Client) writeEvent(conn *websocket.Conn, env protocol.SequencedEventEnvelope) error {
	frame, err := makeFrame(protocol.WSFrameTypeHostEvent, env, env.Seq)
	if err != nil {
		return err
	}
	c.highestSent = max(c.highestSent, env.Seq)
	return c.writeJSON(conn, frame)
}

func (c *Client) replayOnWelcome(conn *websocket.Conn, raw json.RawMessage) error {
	var welcome struct {
		protocol.CloudWelcomePayload
		LastAckSeq    *int64 `json:"lastAckSeq"`
		ReplayFromSeq *int64 `json:"replayFromSeq"`
	}
	if json.Unmarshal(raw, &welcome) != nil || welcome.HostID != c.cfg.HostID ||
		welcome.LastAckSeq == nil || welcome.ReplayFromSeq == nil {
		return errors.New("invalid cloud.welcome payload")
	}
	ack, from := *welcome.LastAckSeq, *welcome.ReplayFromSeq
	if ack < 0 || ack > maxEventSeq || from != ack+1 {
		return errors.New("invalid cloud.welcome sequence range")
	}

	c.eventMu.Lock()
	defer c.eventMu.Unlock()
	if !c.sequenceAssigned {
		if err := c.replay.rebase(ack); err != nil {
			return err
		}
		c.sequenceAssigned = true
		c.highestSent = ack
	} else if ack < c.replay.AckSeq() || ack > c.highestSent {
		return fmt.Errorf("cloud.welcome acknowledgement %d is outside sent sequence range [%d, %d]", ack, c.replay.AckSeq(), c.highestSent)
	} else {
		c.replay.Ack(ack)
	}

	for _, ev := range c.replay.ReplayFrom(from) {
		if err := c.writeEvent(conn, ev); err != nil {
			return fmt.Errorf("replay host.event seq %d: %w", ev.Seq, err)
		}
	}
	c.eventConn = conn
	return nil
}

func (c *Client) acceptAck(frame protocol.WSFrame, frameAck json.RawMessage) error {
	var ack protocol.AckFrame
	var envelopeAck int64
	if len(frameAck) > 0 && (json.Unmarshal(frameAck, &envelopeAck) != nil || envelopeAck <= 0) {
		return errors.New("invalid cloud.ack envelope sequence")
	}
	if len(frame.Payload) == 0 {
		ack.AckSeq = envelopeAck
	} else if json.Unmarshal(frame.Payload, &ack) != nil || (envelopeAck > 0 && envelopeAck != ack.AckSeq) {
		return errors.New("invalid cloud.ack payload")
	}

	c.eventMu.Lock()
	defer c.eventMu.Unlock()
	if ack.AckSeq <= 0 || ack.AckSeq > c.highestSent {
		return fmt.Errorf("cloud.ack sequence %d is outside sent sequence range [1, %d]", ack.AckSeq, c.highestSent)
	}
	c.replay.Ack(ack.AckSeq)
	return nil
}

func (c *Client) SendFrame(frame protocol.WSFrame) error {
	c.connMu.RLock()
	conn := c.conn
	c.connMu.RUnlock()
	if conn == nil {
		return errors.New("websocket not connected")
	}
	return c.writeJSON(conn, frame)
}

const (
	largeOutboundFrameWarnBytes   = 2 * 1024 * 1024
	outboundTrafficWarnPerMinBytes = 25 * 1024 * 1024
)

func (c *Client) writeJSON(conn *websocket.Conn, frame protocol.WSFrame) error {
	raw, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	now := time.Now()
	wt := c.keepalive.WriteTimeout
	if wt <= 0 {
		wt = 20 * time.Second
	}
	if len(raw) >= largeOutboundFrameWarnBytes {
		fmt.Printf("[cc-host] warn: large outbound ws frame type=%s bytes=%d\n", frame.Type, len(raw))
	}
	if c.outboundWindowStart.IsZero() || now.Sub(c.outboundWindowStart) >= time.Minute {
		c.outboundWindowStart = now
		c.outboundWindowBytes = 0
	}
	c.outboundWindowBytes += int64(len(raw))
	if c.outboundWindowBytes >= outboundTrafficWarnPerMinBytes && (c.lastTrafficWarnAt.IsZero() || now.Sub(c.lastTrafficWarnAt) >= time.Minute) {
		c.lastTrafficWarnAt = now
		fmt.Printf("[cc-host] warn: high outbound ws traffic %.2f MB in last 60s (last frame type=%s bytes=%d)\n", float64(c.outboundWindowBytes)/(1024*1024), frame.Type, len(raw))
	}
	_ = conn.SetWriteDeadline(now.Add(wt))
	return conn.WriteMessage(websocket.TextMessage, raw)
}

// stripJSONNullEscapes removes raw NUL bytes and odd-backslash JSON `\u0000` escapes
// from marshaled JSON payloads so PostgreSQL JSONB never rejects them with 22P05,
// while preserving even-backslash literal text like `\\u0000`.
func stripJSONNullEscapes(b []byte) []byte {
	if !bytes.ContainsRune(b, 0) && !bytes.Contains(b, []byte(`\u0000`)) && !bytes.Contains(b, []byte(`\U0000`)) {
		return b
	}
	out := make([]byte, 0, len(b))
	for i := 0; i < len(b); {
		if b[i] == 0 {
			i++
			continue
		}
		if b[i] == '\\' {
			bsEnd := i
			for bsEnd < len(b) && b[bsEnd] == '\\' {
				bsEnd++
			}
			bsCount := bsEnd - i
			if bsCount%2 == 1 && bsEnd+5 <= len(b) && (b[bsEnd] == 'u' || b[bsEnd] == 'U') &&
				b[bsEnd+1] == '0' && b[bsEnd+2] == '0' && b[bsEnd+3] == '0' && b[bsEnd+4] == '0' {
				if bsCount > 1 {
					out = append(out, b[i:bsEnd-1]...)
				}
				i = bsEnd + 5
				continue
			}
			out = append(out, b[i:bsEnd]...)
			i = bsEnd
			continue
		}
		out = append(out, b[i])
		i++
	}
	return out
}

func makeFrame(frameType protocol.WSFrameType, payload any, seq int64) (protocol.WSFrame, error) {
	var raw json.RawMessage
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			return protocol.WSFrame{}, err
		}
		raw = stripJSONNullEscapes(b)
	}
	return protocol.WSFrame{
		Type:    frameType,
		Seq:     seq,
		TS:      time.Now().UTC().Format(time.RFC3339Nano),
		Payload: raw,
	}, nil
}

// Run maintains a persistent outbound WSS connection with bounded exponential
// backoff until ctx is cancelled or the device token is revoked.
func (c *Client) Run(ctx context.Context) error {
	wsURL, err := BuildWSURL(c.cfg.CloudURL)
	if err != nil {
		return err
	}

	attempt := 0
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}

		healthy, err := c.runOnce(ctx, wsURL)
		if err == nil {
			return nil
		}
		if errors.Is(err, ErrTokenRevoked) {
			return ErrTokenRevoked
		}
		if errors.Is(err, ErrHostStopped) {
			return ErrHostStopped
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}

		// Reset exponential backoff once a previous connection proved healthy so
		// transient proxy/network drops recover quickly instead of staying pinned
		// at MaxBackoff (30s) for the rest of the process lifetime.
		if healthy {
			attempt = 0
		}
		delay := BackoffDuration(c.keepalive, attempt)
		attempt++
		fmt.Printf("[cc-host] wss disconnected (%s); reconnecting in %s\n", redact.String(err.Error()), delay)

		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
}

func (c *Client) runOnce(ctx context.Context, wsURL string) (bool, error) {
	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+c.cfg.DeviceToken)
	headers.Set("X-Host-ID", c.cfg.HostID)

	dialer := websocket.Dialer{
		HandshakeTimeout:  10 * time.Second,
		Proxy:             http.ProxyFromEnvironment,
		EnableCompression: true,
	}

	conn, resp, err := dialer.DialContext(ctx, wsURL, headers)
	if err != nil {
		if resp != nil && (resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden) {
			return false, ErrTokenRevoked
		}
		return false, err
	}
	conn.EnableWriteCompression(true)

	connectedAt := time.Now()
	var welcomeReceived atomic.Bool
	stableReset := c.keepalive.StableConnResetDuration
	if stableReset <= 0 {
		stableReset = 10 * time.Second
	}
	isHealthy := func() bool {
		return welcomeReceived.Load() && time.Since(connectedAt) >= stableReset
	}

	defer func() {
		_ = conn.Close()
		c.eventMu.Lock()
		if c.eventConn == conn {
			c.eventConn = nil
		}
		c.eventMu.Unlock()
		c.connMu.Lock()
		if c.conn == conn {
			c.conn = nil
		}
		c.connMu.Unlock()
	}()

	// Configure Ping/Pong keepalive deadlines (Cloudflare 100s idle safe)
	readDeadline := func() time.Time {
		return time.Now().Add(c.keepalive.PingInterval + c.keepalive.PongTimeout)
	}
	_ = conn.SetReadDeadline(readDeadline())
	conn.SetPongHandler(func(string) error {
		_ = conn.SetReadDeadline(readDeadline())
		return nil
	})
	// Handle server-initiated Ping frames under writeMu so gorilla/websocket's
	// default PingHandler never overwrites an in-flight writeJSON deadline with 1s,
	// and so incoming server pings refresh our read liveness deadline.
	conn.SetPingHandler(func(appData string) error {
		_ = conn.SetReadDeadline(readDeadline())
		pongTimeout := c.keepalive.PongTimeout
		if pongTimeout <= 0 {
			pongTimeout = 10 * time.Second
		}
		c.writeMu.Lock()
		defer c.writeMu.Unlock()
		err := conn.WriteControl(websocket.PongMessage, []byte(appData), time.Now().Add(pongTimeout))
		if err == websocket.ErrCloseSent {
			return nil
		}
		return err
	})

	// Send host.hello
	var clis []protocol.CLIProbeInfo
	if c.metricsProvider != nil {
		_, clis = c.metricsProvider()
	}
	if clis == nil {
		clis = []protocol.CLIProbeInfo{}
	}
	c.eventMu.Lock()
	var lastSeq int64
	if c.sequenceAssigned {
		lastSeq = c.replay.LastSeq()
	}
	c.eventMu.Unlock()

	hello := protocol.HostHelloPayload{
		HostID:           c.cfg.HostID,
		Name:             c.cfg.Name,
		OS:               runtime.GOOS,
		Arch:             runtime.GOARCH,
		Version:          c.hostVersion,
		DefaultCloneRoot: c.cfg.DefaultCloneRoot,
		ProcessStartId:   c.processStartID,
		LastSeq:          lastSeq,
		CLIs:             clis,
		Capabilities:     c.capabilities,
	}
	helloFrame, err := makeFrame(protocol.WSFrameTypeHostHello, hello, 0)
	if err != nil {
		return false, err
	}
	if err := c.writeJSON(conn, helloFrame); err != nil {
		return false, err
	}
	c.connMu.Lock()
	c.conn = conn
	c.connMu.Unlock()

	loopCtx, cancelLoop := context.WithCancel(ctx)
	defer cancelLoop()

	var loopErrMu sync.Mutex
	var loopErr error
	failLoop := func(cause string, err error) {
		loopErrMu.Lock()
		if loopErr == nil && err != nil {
			loopErr = fmt.Errorf("%s: %w", cause, err)
		}
		loopErrMu.Unlock()
		cancelLoop()
	}
	getLoopErr := func() error {
		loopErrMu.Lock()
		defer loopErrMu.Unlock()
		return loopErr
	}

	// Cancel read loop cleanly on context cancellation
	go func() {
		<-loopCtx.Done()
		c.writeMu.Lock()
		_ = conn.WriteControl(
			websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.CloseNormalClosure, "shutdown"),
			time.Now().Add(2*time.Second),
		)
		c.writeMu.Unlock()
		_ = conn.Close()
	}()

	// Ping + heartbeat goroutine
	go func() {
		pingTicker := time.NewTicker(c.keepalive.PingInterval)
		hbTicker := time.NewTicker(c.heartbeatEvery)
		defer pingTicker.Stop()
		defer hbTicker.Stop()

		for {
			select {
			case <-loopCtx.Done():
				return
			case <-pingTicker.C:
				c.writeMu.Lock()
				_ = conn.SetWriteDeadline(time.Now().Add(c.keepalive.PongTimeout))
				err := conn.WriteMessage(websocket.PingMessage, nil)
				c.writeMu.Unlock()
				if err != nil {
					failLoop("ping write failed", err)
					return
				}
			case <-hbTicker.C:
				if c.metricsProvider != nil {
					metrics, latestClis := c.metricsProvider()
					hb := protocol.HostHeartbeatPayload{
						HostID:  c.cfg.HostID,
						Metrics: metrics,
						CLIs:    latestClis,
					}
					if f, err := makeFrame(protocol.WSFrameTypeHostHeartbeat, hb, 0); err == nil {
						if err := c.writeJSON(conn, f); err != nil {
							failLoop("heartbeat write failed", err)
							return
						}
					}
				}
			}
		}
	}()

	// Read frames until error or close
	for {
		var incoming struct {
			protocol.WSFrame
			AckSeq json.RawMessage `json:"ackSeq"`
		}
		if err := conn.ReadJSON(&incoming); err != nil {
			var closeErr *websocket.CloseError
			if errors.As(err, &closeErr) {
				if closeErr.Code == CloseCodeTokenRevoked {
					return isHealthy(), ErrTokenRevoked
				}
				if closeErr.Code == CloseCodeHostStopped {
					return isHealthy(), ErrHostStopped
				}
			}
			if ctx.Err() != nil {
				return isHealthy(), ctx.Err()
			}
			if cause := getLoopErr(); cause != nil {
				return isHealthy(), cause
			}
			return isHealthy(), err
		}
		_ = conn.SetReadDeadline(readDeadline())
		frame := incoming.WSFrame

		switch frame.Type {
		case protocol.WSFrameTypeCloudWelcome:
			if welcomeReceived.Load() {
				return isHealthy(), errors.New("unexpected second cloud.welcome")
			}
			if err := c.replayOnWelcome(conn, frame.Payload); err != nil {
				return false, err
			}
			welcomeReceived.Store(true)
			if c.onConnected != nil {
				go c.onConnected()
			}

		case protocol.WSFrameTypeCloudAck:
			if !welcomeReceived.Load() {
				return false, errors.New("cloud.ack received before cloud.welcome")
			}
			if err := c.acceptAck(frame, incoming.AckSeq); err != nil {
				return isHealthy(), err
			}

		default:
			if c.onCommand != nil {
				go c.onCommand(loopCtx, frame)
			}
		}
	}
}
