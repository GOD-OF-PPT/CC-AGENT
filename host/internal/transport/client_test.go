package transport

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"cc-agent/host/internal/config"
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
