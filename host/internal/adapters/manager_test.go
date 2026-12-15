package adapters

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"cc-agent/host/internal/protocol"
)

type countingModelAdapter struct {
	kind  protocol.HarnessKind
	calls *atomic.Int32
}

func (c *countingModelAdapter) Kind() protocol.HarnessKind { return c.kind }

func (c *countingModelAdapter) StartSession(_ context.Context, _ StartParams, _ SessionCallbacks) (SessionHandle, error) {
	return nil, ErrNotSupported
}

func (c *countingModelAdapter) PollQuota(_ context.Context, _ string) ([]protocol.QuotaSnapshotItem, error) {
	return nil, nil
}

func (c *countingModelAdapter) ListModels(_ context.Context, _ string) ([]ModelInfo, error) {
	c.calls.Add(1)
	time.Sleep(60 * time.Millisecond)
	return []ModelInfo{{ID: "gemini-4-neon", DisplayName: "Gemini 4 Neon", IsDefault: true}}, nil
}

func TestListAllModelsDeduplicatesConcurrentProbes(t *testing.T) {
	var calls atomic.Int32
	mgr := NewManager(nil, nil, nil)
	mgr.Register(&countingModelAdapter{
		kind:  protocol.HarnessKindAntigravity,
		calls: &calls,
	})

	var wg sync.WaitGroup
	results := make([][]protocol.HarnessModelCatalog, 3)
	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			results[idx] = mgr.ListAllModels(context.Background(), t.TempDir(), "", false)
		}(i)
	}
	wg.Wait()

	if got := calls.Load(); got != 1 {
		t.Fatalf("expected concurrent full-host ListAllModels calls to execute exactly 1 probe, got %d", got)
	}
	for i, res := range results {
		if len(res) != 1 || len(res[0].Models) != 1 || res[0].Models[0].ID != "gemini-4-neon" {
			t.Fatalf("unexpected catalog result[%d]: %+v", i, res)
		}
	}
}
