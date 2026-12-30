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

func TestClientRebasesStartupAndDrainsReplayBeforeBackpressuredEvent(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	const hostID = "hst_replay_order"
	upgrader := websocket.Upgrader{}
	hellos := make(chan protocol.HostHelloPayload, 2)
	writes := make(chan protocol.WSFrame, 5)
	allowWelcome := make(chan struct{})
	allowAck := make(chan struct{})
	var connections atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		n := connections.Add(1)
		var frame protocol.WSFrame
		var hello protocol.HostHelloPayload
		if conn.ReadJSON(&frame) != nil || json.Unmarshal(frame.Payload, &hello) != nil {
			return
		}
		hellos <- hello
		ack, _ := json.Marshal(protocol.AckFrame{AckSeq: 2})
		if n == 1 {
			// A stale ACK before the welcome must leave the startup buffer untouched.
			_ = conn.WriteJSON(protocol.WSFrame{Type: protocol.WSFrameTypeCloudAck, Payload: ack})
			return
		}
		read := make(chan struct{})
		go func() {
			defer close(read)
			for {
				var event protocol.WSFrame
				if conn.ReadJSON(&event) != nil {
					return
				}
				writes <- event
			}
		}()
		select {
		case <-allowWelcome:
		case <-ctx.Done():
			return
		}
		welcome, _ := json.Marshal(protocol.CloudWelcomePayload{HostID: hostID, LastAckSeq: 1, ReplayFromSeq: 2})
		_ = conn.WriteJSON(protocol.WSFrame{Type: protocol.WSFrameTypeCloudWelcome, Payload: welcome})
		select {
		case <-allowAck:
		case <-ctx.Done():
			return
		}
		_ = conn.WriteJSON(protocol.WSFrame{Type: protocol.WSFrameTypeCloudAck, Payload: ack})
		select {
		case <-read:
		case <-ctx.Done():
		}
	}))
	defer srv.Close()
	defer cancel()
	ka := DefaultKeepaliveConfig()
	ka.MaxBuffered = 2
	ka.BaseBackoff = time.Millisecond
	client := NewClient(ClientOptions{Config: &config.HostConfig{HostID: hostID, CloudURL: srv.URL}, Keepalive: &ka})
	for _, value := range []string{"host_started", "offline"} {
		if _, err := client.SendEvent(ctx, "", "", protocol.UnifiedEventTypeStatus, value); err != nil {
			t.Fatal(err)
		}
	}
	done := make(chan error, 1)
	go func() { done <- client.Run(ctx) }()
	var firstID string
	for i := 0; i < 2; i++ {
		select {
		case hello := <-hellos:
			if hello.LastSeq != 0 || hello.ProcessStartId == "" || (i == 1 && hello.ProcessStartId != firstID) {
				t.Fatalf("unexpected hello: %+v", hello)
			}
			firstID = hello.ProcessStartId
		case <-ctx.Done():
			t.Fatal("missing hello")
		}
	}
	sent := make(chan error, 1)
	go func() {
		_, err := client.SendEvent(ctx, "", "", protocol.UnifiedEventTypeStatus, "live")
		sent <- err
	}()
	select {
	case frame := <-writes:
		t.Fatalf("event sent before welcome: %v", frame)
	case err := <-sent:
		t.Fatalf("full buffer accepted live event before ACK: %v", err)
	case <-time.After(30 * time.Millisecond):
	}
	close(allowWelcome)
	assertEvent := func(seq int64, payload string) {
		t.Helper()
		select {
		case frame := <-writes:
			var env protocol.SequencedEventEnvelope
			if err := json.Unmarshal(frame.Payload, &env); err != nil || frame.Seq != seq || env.Seq != seq || string(env.Payload) != payload {
				t.Fatalf("unexpected event at %d: %+v (%v)", seq, env, err)
			}
		case <-ctx.Done():
			t.Fatalf("missing event %d", seq)
		}
	}
	assertEvent(2, `"host_started"`)
	assertEvent(3, `"offline"`)
	close(allowAck)
	assertEvent(4, `"live"`)
	if err := <-sent; err != nil {
		t.Fatal(err)
	}
	cancel()
	<-done
}

func TestClientInvalidSequenceReceiptsLeaveReplayIntact(t *testing.T) {
	client := NewClient(ClientOptions{Config: &config.HostConfig{HostID: "hst_receipts"}})
	if _, err := client.SendEvent(context.Background(), "", "", protocol.UnifiedEventTypeStatus, nil); err != nil {
		t.Fatal(err)
	}
	for _, payload := range []string{
		`{"hostId":"hst_receipts","lastAckSeq":12.5,"replayFromSeq":13}`,
		`{"hostId":"hst_receipts","lastAckSeq":"1","replayFromSeq":2}`,
		`{"hostId":"hst_receipts","lastAckSeq":null,"replayFromSeq":1}`,
		`{"hostId":"hst_receipts","lastAckSeq":9007199254740991,"replayFromSeq":9007199254740992}`,
		`{"hostId":"hst_receipts","lastAckSeq":650,"replayFromSeq":650}`,
	} {
		if err := client.replayOnWelcome(nil, json.RawMessage(payload)); err == nil {
			t.Fatalf("accepted invalid welcome %s", payload)
		}
	}
	client.highestSent = 1
	for _, payload := range []string{`{"ackSeq":0}`, `{"ackSeq":1.5}`, `{"ackSeq":"1"}`, `{"ackSeq":2}`} {
		if err := client.acceptAck(protocol.WSFrame{Payload: json.RawMessage(payload)}, json.RawMessage("1")); err == nil {
			t.Fatalf("accepted invalid acknowledgement %s", payload)
		}
	}
	if client.replay.AckSeq() != 0 || client.replay.BufferedCount() != 1 {
		t.Fatal("invalid receipts changed replay state")
	}
	if err := client.acceptAck(protocol.WSFrame{}, json.RawMessage("1")); err != nil || client.replay.BufferedCount() != 0 {
		t.Fatalf("legacy envelope-only ACK did not drain the replay buffer: %v", err)
	}
}
