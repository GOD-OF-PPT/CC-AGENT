//go:build windows

package power

import (
	"fmt"
	"runtime"
	"sync"
	"syscall"
)

const (
	esContinuous     uintptr = 0x80000000
	esSystemRequired uintptr = 0x00000001
)

var (
	kernel32                = syscall.NewLazyDLL("kernel32.dll")
	procSetThreadExecState  = kernel32.NewProc("SetThreadExecutionState")
)

type windowsInhibitor struct {
	mu   sync.Mutex
	stop chan struct{}
	done chan struct{}
}

func newPlatformInhibitor() PlatformInhibitor {
	return &windowsInhibitor{}
}

func (w *windowsInhibitor) AcquirePlatform() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.stop != nil {
		return nil
	}

	errCh := make(chan error, 1)
	stop := make(chan struct{})
	done := make(chan struct{})

	// SetThreadExecutionState is thread-affine: hold it on a dedicated locked OS thread.
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		defer close(done)

		ret, _, callErr := procSetThreadExecState.Call(esContinuous | esSystemRequired)
		if ret == 0 {
			errCh <- fmt.Errorf("SetThreadExecutionState(acquire) failed: %w", callErr)
			return
		}
		errCh <- nil
		<-stop
		_, _, _ = procSetThreadExecState.Call(esContinuous)
	}()

	if err := <-errCh; err != nil {
		return err
	}
	w.stop = stop
	w.done = done
	return nil
}

func (w *windowsInhibitor) ReleasePlatform() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.stop == nil {
		return nil
	}
	close(w.stop)
	<-w.done
	w.stop = nil
	w.done = nil
	return nil
}
