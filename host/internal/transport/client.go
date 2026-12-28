package transport

import (
	"bytes"
	"context"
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

// SendEvent appends a sequenced event to the ReplayBuffer before sending over WSS
// so transient disconnects never drop events.
func (c *Client) SendEvent(sessionID, taskID string, eventType protocol.UnifiedEventType, payload any) (int64, error) {
	env, err := c.replay.Append(c.cfg.HostID, sessionID, taskID, eventType, payload)
	if err != nil {
		return 0, err
	}
	frame, err := makeFrame(protocol.WSFrameTypeHostEvent, env, env.Seq)
	if err != nil {
		return env.Seq, err
	}
	_ = c.SendFrame(frame)
	return env.Seq, nil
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

	c.connMu.Lock()
	c.conn = conn
	c.connMu.Unlock()

	defer func() {
		c.connMu.Lock()
		if c.conn == conn {
			c.conn = nil
		}
		c.connMu.Unlock()
		_ = conn.Close()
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

	hello := protocol.HostHelloPayload{
		HostID:           c.cfg.HostID,
		Name:             c.cfg.Name,
		OS:               runtime.GOOS,
		Arch:             runtime.GOARCH,
		Version:          c.hostVersion,
		DefaultCloneRoot: c.cfg.DefaultCloneRoot,
		LastSeq:          c.replay.LastSeq(),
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
		var frame protocol.WSFrame
		if err := conn.ReadJSON(&frame); err != nil {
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

		switch frame.Type {
		case protocol.WSFrameTypeCloudWelcome:
			welcomeReceived.Store(true)
			var welcome protocol.CloudWelcomePayload
			if len(frame.Payload) > 0 {
				_ = json.Unmarshal(frame.Payload, &welcome)
			}
			c.replay.Ack(welcome.LastAckSeq)
			c.replay.AdvanceMinSeq(welcome.LastAckSeq)
			// Replay any unacknowledged events
			for _, ev := range c.replay.ReplayFrom(welcome.ReplayFromSeq) {
				if f, err := makeFrame(protocol.WSFrameTypeHostEvent, ev, ev.Seq); err == nil {
					_ = c.writeJSON(conn, f)
				}
			}
			if c.onConnected != nil {
				go c.onConnected()
			}

		case protocol.WSFrameTypeCloudAck:
			var ack protocol.AckFrame
			if len(frame.Payload) > 0 && json.Unmarshal(frame.Payload, &ack) == nil && ack.AckSeq > 0 {
				c.replay.Ack(ack.AckSeq)
			} else if frame.AckSeq > 0 {
				c.replay.Ack(frame.AckSeq)
			}

		default:
			if c.onCommand != nil {
				go c.onCommand(loopCtx, frame)
			}
		}
	}
}
