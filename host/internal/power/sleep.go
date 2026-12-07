package power

import (
	"sync"
	"time"
)

// PlatformInhibitor performs the OS-specific sleep prevention acquire/release.
type PlatformInhibitor interface {
	AcquirePlatform() error
	ReleasePlatform() error
}

// Inhibitor provides reference-counted sleep inhibition with an optional
// post-release grace period (FR-HOST-05).
type Inhibitor struct {
	mu           sync.Mutex
	refs         int
	active       bool
	grace        time.Duration
	releaseTimer *time.Timer
	platform     PlatformInhibitor
}

// NewInhibitor creates a new OS-native sleep inhibitor.
func NewInhibitor(grace time.Duration) *Inhibitor {
	return NewInhibitorWithPlatform(grace, newPlatformInhibitor())
}

// NewInhibitorWithPlatform allows injecting a fake platform inhibitor for tests.
func NewInhibitorWithPlatform(grace time.Duration, p PlatformInhibitor) *Inhibitor {
	return &Inhibitor{
		grace:    grace,
		platform: p,
	}
}

// Acquire increments the active task count and engages OS sleep inhibition on
// the 0 -> 1 transition.
func (i *Inhibitor) Acquire() error {
	i.mu.Lock()
	defer i.mu.Unlock()

	if i.releaseTimer != nil {
		i.releaseTimer.Stop()
		i.releaseTimer = nil
	}
	i.refs++
	if !i.active {
		if err := i.platform.AcquirePlatform(); err != nil {
			i.refs--
			return err
		}
		i.active = true
	}
	return nil
}

// Release decrements the active task count and schedules/executes OS sleep
// release once active tasks drop to zero.
func (i *Inhibitor) Release() error {
	i.mu.Lock()
	defer i.mu.Unlock()

	if i.refs <= 0 {
		return nil
	}
	i.refs--
	if i.refs > 0 || !i.active {
		return nil
	}
	if i.grace <= 0 {
		err := i.platform.ReleasePlatform()
		i.active = false
		return err
	}
	i.releaseTimer = time.AfterFunc(i.grace, func() {
		i.mu.Lock()
		defer i.mu.Unlock()
		if i.refs == 0 && i.active {
			_ = i.platform.ReleasePlatform()
			i.active = false
		}
		i.releaseTimer = nil
	})
	return nil
}

// ForceRelease immediately releases OS sleep inhibition regardless of grace period.
func (i *Inhibitor) ForceRelease() error {
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.releaseTimer != nil {
		i.releaseTimer.Stop()
		i.releaseTimer = nil
	}
	i.refs = 0
	if !i.active {
		return nil
	}
	err := i.platform.ReleasePlatform()
	i.active = false
	return err
}

// Active reports whether OS sleep inhibition is currently engaged.
func (i *Inhibitor) Active() bool {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.active
}
