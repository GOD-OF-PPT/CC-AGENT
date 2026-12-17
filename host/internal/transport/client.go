package transport

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"runtime"
	"strings"
	"sync"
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

	writeMu sync.Mutex
	connMu  sync.RWMutex
	conn    *websocket.Conn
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

func (c *Client) writeJSON(conn *websocket.Conn, frame protocol.WSFrame) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return conn.WriteJSON(frame)
}

func makeFrame(frameType protocol.WSFrameType, payload any, seq int64) (protocol.WSFrame, error) {
	var raw json.RawMessage
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			return protocol.WSFrame{}, err
		}
		raw = b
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

		err := c.runOnce(ctx, wsURL)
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

func (c *Client) runOnce(ctx context.Context, wsURL string) error {
	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+c.cfg.DeviceToken)
	headers.Set("X-Host-ID", c.cfg.HostID)

	dialer := websocket.Dialer{
		HandshakeTimeout: 10 * time.Second,
		Proxy:            http.ProxyFromEnvironment,
	}

	conn, resp, err := dialer.DialContext(ctx, wsURL, headers)
	if err != nil {
		if resp != nil && (resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden) {
			return ErrTokenRevoked
		}
		return err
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
		return err
	}
	if err := c.writeJSON(conn, helloFrame); err != nil {
		return err
	}

	loopCtx, cancelLoop := context.WithCancel(ctx)
	defer cancelLoop()

	// Cancel read loop cleanly on context cancellation
	go func() {
		<-loopCtx.Done()
		_ = conn.WriteControl(
			websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.CloseNormalClosure, "shutdown"),
			time.Now().Add(2*time.Second),
		)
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
					cancelLoop()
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
							cancelLoop()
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
					return ErrTokenRevoked
				}
				if closeErr.Code == CloseCodeHostStopped {
					return ErrHostStopped
				}
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return err
		}
		_ = conn.SetReadDeadline(readDeadline())

		switch frame.Type {
		case protocol.WSFrameTypeCloudWelcome:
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
