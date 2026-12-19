package transport

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"cc-agent/host/internal/config"
	"cc-agent/host/internal/protocol"
)

func TestClientStopsCleanlyOnCloseCodeHostStoppedWithoutReconnecting(t *testing.T) {
	var connections atomic.Int32
	upgrader := websocket.Upgrader{
		CheckOrigin: func(r *http.Request) bool { return true },
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		connections.Add(1)
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		// Consume host.hello then immediately close with CloseCodeHostStopped (4002)
		_, _, _ = conn.ReadMessage()
		msg := websocket.FormatCloseMessage(CloseCodeHostStopped, "manual_stop")
		_ = conn.WriteControl(websocket.CloseMessage, msg, time.Now().Add(time.Second))
		time.Sleep(50 * time.Millisecond)
	}))
	defer srv.Close()

	ka := DefaultKeepaliveConfig()
	ka.BaseBackoff = 10 * time.Millisecond
	ka.MaxBackoff = 20 * time.Millisecond

	cli := NewClient(ClientOptions{
		Config: &config.HostConfig{
			HostID:      "hst_test_stop",
			Name:        "Test-Mac",
			CloudURL:    srv.URL,
			DeviceToken: "cch_test_tok",
		},
		HostVersion:    "0.4.12",
		Keepalive:      &ka,
		HeartbeatEvery: time.Second,
	})

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	err := cli.Run(ctx)
	if !errors.Is(err, ErrHostStopped) {
		t.Fatalf("expected ErrHostStopped, got %v", err)
	}
	if got := connections.Load(); got != 1 {
		t.Fatalf("expected exactly 1 connection (no reconnect after explicit stop), got %d", got)
	}
}

func TestClientResetsBackoffAfterStableConnection(t *testing.T) {
	var mu sync.Mutex
	var connectTimes []time.Time
	var connCount atomic.Int32

	upgrader := websocket.Upgrader{
		CheckOrigin: func(r *http.Request) bool { return true },
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := connCount.Add(1)
		mu.Lock()
		connectTimes = append(connectTimes, time.Now())
		mu.Unlock()

		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()

		// Consume host.hello
		_, _, _ = conn.ReadMessage()

		if n <= 3 {
			// Immediately drop first 3 connections to drive exponential backoff up to MaxBackoff.
			return
		}
		if n == 4 {
			// Send cloud.welcome and stay healthy past StableConnResetDuration, then drop.
			welcomePayload, _ := json.Marshal(protocol.CloudWelcomePayload{
				HostID:        "hst_test_backoff",
				LastAckSeq:    0,
				ReplayFromSeq: 1,
				ServerTime:    time.Now().UTC().Format(time.RFC3339),
			})
			_ = conn.WriteJSON(protocol.WSFrame{
				Type:    protocol.WSFrameTypeCloudWelcome,
				TS:      time.Now().UTC().Format(time.RFC3339Nano),
				Payload: welcomePayload,
			})
			time.Sleep(80 * time.Millisecond)
			return
		}
		// 5th connection: stop cleanly so Run exits.
		msg := websocket.FormatCloseMessage(CloseCodeHostStopped, "done")
		_ = conn.WriteControl(websocket.CloseMessage, msg, time.Now().Add(time.Second))
		time.Sleep(30 * time.Millisecond)
	}))
	defer srv.Close()

	ka := DefaultKeepaliveConfig()
	ka.BaseBackoff = 25 * time.Millisecond
	ka.MaxBackoff = 500 * time.Millisecond
	ka.StableConnResetDuration = 40 * time.Millisecond

	cli := NewClient(ClientOptions{
		Config: &config.HostConfig{
			HostID:      "hst_test_backoff",
			Name:        "Test-Mac",
			CloudURL:    srv.URL,
			DeviceToken: "cch_test_tok",
		},
		HostVersion:    "0.4.20",
		Keepalive:      &ka,
		HeartbeatEvery: time.Second,
	})

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	err := cli.Run(ctx)
	if !errors.Is(err, ErrHostStopped) {
		t.Fatalf("expected ErrHostStopped, got %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(connectTimes) < 5 {
		t.Fatalf("expected at least 5 connections, got %d", len(connectTimes))
	}
	// Connection #4 stayed open for ~80ms, then dropped; connection #5 should reconnect
	// after BaseBackoff (~25ms), well under MaxBackoff (500ms).
	gapAfterStable := connectTimes[4].Sub(connectTimes[3]) - 80*time.Millisecond
	if gapAfterStable > 250*time.Millisecond {
		t.Fatalf("expected backoff reset after stable connection (~25ms), got reconnect gap %v", gapAfterStable)
	}
}

func TestClientPingHandlerRefreshesReadDeadlineAndAnswersPong(t *testing.T) {
	var pongsReceived atomic.Int32
	upgrader := websocket.Upgrader{
		CheckOrigin: func(r *http.Request) bool { return true },
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()

		conn.SetPongHandler(func(string) error {
			pongsReceived.Add(1)
			return nil
		})

		// Consume host.hello
		_, _, _ = conn.ReadMessage()
		welcomePayload, _ := json.Marshal(protocol.CloudWelcomePayload{
			HostID:        "hst_test_ping",
			LastAckSeq:    0,
			ReplayFromSeq: 1,
			ServerTime:    time.Now().UTC().Format(time.RFC3339),
		})
		_ = conn.WriteJSON(protocol.WSFrame{
			Type:    protocol.WSFrameTypeCloudWelcome,
			TS:      time.Now().UTC().Format(time.RFC3339Nano),
			Payload: welcomePayload,
		})

		// Pump reader so server processes incoming pongs while sending pings every 40ms
		done := make(chan struct{})
		go func() {
			defer close(done)
			for {
				if _, _, err := conn.ReadMessage(); err != nil {
					return
				}
			}
		}()

		for i := 0; i < 6; i++ {
			time.Sleep(40 * time.Millisecond)
			if err := conn.WriteControl(websocket.PingMessage, []byte("hb"), time.Now().Add(time.Second)); err != nil {
				return
			}
		}
		msg := websocket.FormatCloseMessage(CloseCodeHostStopped, "done")
		_ = conn.WriteControl(websocket.CloseMessage, msg, time.Now().Add(time.Second))
		<-done
	}))
	defer srv.Close()

	ka := DefaultKeepaliveConfig()
	// Client PingInterval + PongTimeout = 130ms, while server keeps alive with pings for ~240ms
	// without sending any JSON frames after welcome.
	ka.PingInterval = 80 * time.Millisecond
	ka.PongTimeout = 50 * time.Millisecond
	ka.BaseBackoff = 10 * time.Millisecond
	ka.MaxBackoff = 20 * time.Millisecond

	cli := NewClient(ClientOptions{
		Config: &config.HostConfig{
			HostID:      "hst_test_ping",
			Name:        "Test-Mac",
			CloudURL:    srv.URL,
			DeviceToken: "cch_test_tok",
		},
		HostVersion:    "0.4.20",
		Keepalive:      &ka,
		HeartbeatEvery: 30 * time.Millisecond,
	})

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	err := cli.Run(ctx)
	if !errors.Is(err, ErrHostStopped) {
		t.Fatalf("expected ErrHostStopped (staying alive on server pings), got %v", err)
	}
	if got := pongsReceived.Load(); got < 4 {
		t.Fatalf("expected server to receive >=4 pongs, got %d", got)
	}
}
