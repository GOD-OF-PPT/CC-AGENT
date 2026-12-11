//go:build !windows

package rpc

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestProcessCloseTerminatesFullProcessTree(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "grandchild.pid")
	script := fmt.Sprintf(`sleep 60 &
echo $! > %q
echo '{"ready":true}'
sleep 60
`, pidFile)

	p, err := Start(context.Background(), "", "/bin/sh", "-c", script)
	if err != nil {
		t.Fatalf("start shell tree: %v", err)
	}

	// Wait until grandchild PID is written
	deadline := time.Now().Add(3 * time.Second)
	var childPID int
	for time.Now().Before(deadline) {
		raw, err := os.ReadFile(pidFile)
		if err == nil {
			if v, perr := strconv.Atoi(strings.TrimSpace(string(raw))); perr == nil && v > 0 {
				childPID = v
				break
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	if childPID == 0 {
		_ = p.Close()
		t.Fatal("grandchild process PID was never recorded")
	}

	// Verify grandchild is alive before Close
	if err := syscall.Kill(childPID, 0); err != nil {
		_ = p.Close()
		t.Fatalf("expected grandchild %d alive before close: %v", childPID, err)
	}

	_ = p.Close()

	// Grandchild must also be gone shortly after Close()
	killDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(killDeadline) {
		if err := syscall.Kill(childPID, 0); err != nil {
			return // ESRCH -> process tree cleanly terminated
		}
		time.Sleep(30 * time.Millisecond)
	}
	_ = syscall.Kill(childPID, syscall.SIGKILL)
	t.Fatalf("orphan grandchild process %d survived Process.Close()", childPID)
}
