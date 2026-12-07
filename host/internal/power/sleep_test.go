package power

import (
	"testing"
	"time"
)

func TestInhibitor_LifecycleAndGrace(t *testing.T) {
	inh := NewInhibitor(40 * time.Millisecond)

	if err := inh.Acquire(); err != nil {
		t.Fatalf("first Acquire failed: %v", err)
	}
	if err := inh.Acquire(); err != nil {
		t.Fatalf("second Acquire failed: %v", err)
	}
	if !inh.Active() {
		t.Fatalf("expected inhibitor active")
	}

	if err := inh.Release(); err != nil {
		t.Fatalf("first Release failed: %v", err)
	}
	if !inh.Active() {
		t.Fatalf("expected inhibitor still active with refcount=1")
	}

	if err := inh.Release(); err != nil {
		t.Fatalf("second Release failed: %v", err)
	}
	if !inh.Active() {
		t.Fatalf("expected inhibitor active during grace period")
	}

	// Re-acquire during grace cancels scheduled release.
	if err := inh.Acquire(); err != nil {
		t.Fatalf("re-acquire failed: %v", err)
	}
	time.Sleep(60 * time.Millisecond)
	if !inh.Active() {
		t.Fatalf("expected inhibitor to remain active after re-acquire")
	}

	if err := inh.Release(); err != nil {
		t.Fatalf("final Release failed: %v", err)
	}
	deadline := time.Now().Add(500 * time.Millisecond)
	for inh.Active() && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if inh.Active() {
		t.Fatalf("expected inhibitor released after grace period")
	}
}
