package adapters

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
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

type fakeACPHandle struct {
	closed *atomic.Bool
}

func (f *fakeACPHandle) Send(_ context.Context, _ string, _ []StagedFile) error { return nil }
func (f *fakeACPHandle) Interrupt(_ context.Context) error                      { return nil }
func (f *fakeACPHandle) SetModel(_, _ string) error                             { return nil }
func (f *fakeACPHandle) SetPermission(_ protocol.PermissionLevel) error         { return nil }
func (f *fakeACPHandle) ExternalThreadID() string                               { return "ext_acp_1" }
func (f *fakeACPHandle) Close() error {
	f.closed.Store(true)
	return nil
}

type fakeACPAdapter struct {
	kind   protocol.HarnessKind
	closed *atomic.Bool
	onCB   func(cb SessionCallbacks)
}

func linkSessionDirectory(t *testing.T, target, link string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		if output, err := exec.Command("cmd", "/c", "mklink", "/J", link, target).CombinedOutput(); err != nil {
			t.Fatalf("junction: %v: %s", err, output)
		}
	} else if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
}

func TestManagerRejectsRedirectedWorkspaceBeforeLaunch(t *testing.T) {
	repo, outside := t.TempDir(), t.TempDir()
	link := filepath.Join(repo, "linked")
	if err := os.Mkdir(filepath.Join(outside, "child"), 0o700); err != nil {
		t.Fatal(err)
	}
	linkSessionDirectory(t, outside, link)
	mgr := NewManager(nil, nil, nil)
	mgr.Register(&fakeACPAdapter{kind: protocol.HarnessKindCodex, onCB: func(SessionCallbacks) {
		t.Fatal("adapter started for a forbidden path")
	}})
	for _, name := range []string{".git", ".ssh", ".aws", ".codex", ".env"} {
		if err := os.Mkdir(filepath.Join(repo, name), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	root := filepath.VolumeName(repo) + string(os.PathSeparator)
	traversal := repo + string(os.PathSeparator) + ".." + string(os.PathSeparator) + filepath.Base(repo)
	for _, cwd := range []string{"", "relative/path", root, traversal, filepath.Join(repo, "missing"), link, filepath.Join(link, "child"),
		filepath.Join(repo, ".git"), filepath.Join(repo, ".ssh"), filepath.Join(repo, ".aws"),
		filepath.Join(repo, ".codex"), filepath.Join(repo, ".env")} {
		_, err := mgr.StartSession(protocol.SessionStartCommand{
			Harness: protocol.HarnessKindCodex, WorktreePath: cwd,
		})
		if !errors.Is(err, errForbiddenWorkspace) {
			t.Fatalf("cwd %q: %v", cwd, err)
		}
	}
}

func TestManagerRechecksScratchBeforeSendAndSteer(t *testing.T) {
	repo, outside := t.TempDir(), t.TempDir()
	mgr := NewManager(nil, nil, nil)
	mgr.Register(&fakeACPAdapter{kind: protocol.HarnessKindCodex, closed: &atomic.Bool{}})
	defer mgr.CloseAll()
	items := []protocol.AttachmentPayload{{Name: "image.png", DataBase64: "YQ=="}}
	_, err := mgr.StartSession(protocol.SessionStartCommand{
		SessionID: "test", Harness: protocol.HarnessKindCodex, WorktreePath: repo, Attachments: items,
	})
	if err != nil {
		t.Fatal(err)
	}
	taskDir := filepath.Join(repo, ".agents", "task")
	if _, err := os.Stat(filepath.Join(taskDir, "attachments", "image.png")); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(taskDir, taskDir+"-old"); err != nil {
		t.Fatal(err)
	}
	linkSessionDirectory(t, outside, taskDir)
	for _, err := range []error{
		mgr.Send(protocol.SessionSendCommand{SessionID: "test"}),
		mgr.Steer(protocol.SessionSteerCommand{SessionID: "test", Attachments: items}),
	} {
		if !errors.Is(err, errForbiddenWorkspace) {
			t.Fatalf("unexpected error: %v", err)
		}
	}
	if _, err := stageAttachments(repo, items); !errors.Is(err, errForbiddenWorkspace) {
		t.Fatalf("stageAttachments: %v", err)
	}
	if _, err := os.Stat(filepath.Join(outside, "attachments")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("external scratch directory was created: %v", err)
	}
}

func TestManagerRejectsRedirectedScratchAttachmentsAndSkills(t *testing.T) {
	t.Run("redirected scratch blocks start and attachment writes", func(t *testing.T) {
		repo, outside := t.TempDir(), t.TempDir()
		if err := os.MkdirAll(filepath.Join(repo, ".agents"), 0o700); err != nil {
			t.Fatal(err)
		}
		linkSessionDirectory(t, outside, filepath.Join(repo, ".agents", "task"))
		mgr := NewManager(nil, nil, nil)
		mgr.Register(&fakeACPAdapter{kind: protocol.HarnessKindCodex, onCB: func(SessionCallbacks) {
			t.Fatal("adapter started for redirected scratch workspace")
		}})
		items := []protocol.AttachmentPayload{{Name: "image.png", DataBase64: "YQ=="}}
		if _, err := mgr.StartSession(protocol.SessionStartCommand{
			Harness: protocol.HarnessKindCodex, WorktreePath: repo, Attachments: items,
		}); !errors.Is(err, errForbiddenWorkspace) {
			t.Fatalf("StartSession error = %v", err)
		}
		if _, err := stageAttachments(repo, items); !errors.Is(err, errForbiddenWorkspace) {
			t.Fatalf("stageAttachments error = %v", err)
		}
		if entries, err := os.ReadDir(outside); err != nil || len(entries) != 0 {
			t.Fatalf("outside scratch directory was modified: %v, %v", entries, err)
		}
	})

	t.Run("protected attachment names are rejected before creating scratch", func(t *testing.T) {
		repo := t.TempDir()
		for _, name := range []string{".env", "id_rsa", "secrets.json", "server.pem"} {
			_, err := stageAttachments(repo, []protocol.AttachmentPayload{{Name: name, DataBase64: "YQ=="}})
			if !errors.Is(err, errForbiddenWorkspace) {
				t.Fatalf("attachment %q: %v", name, err)
			}
		}
		if _, err := os.Stat(filepath.Join(repo, ".agents")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("scratch directory should not be created for rejected attachments: %v", err)
		}
	})

	t.Run("redirected skill destination is rejected before launch", func(t *testing.T) {
		repo, outside := t.TempDir(), t.TempDir()
		skills := filepath.Join(repo, ".agents", "task", "skills")
		if err := os.MkdirAll(skills, 0o700); err != nil {
			t.Fatal(err)
		}
		linkSessionDirectory(t, outside, filepath.Join(skills, "linked"))
		mgr := NewManager(nil, nil, nil)
		mgr.Register(&fakeACPAdapter{kind: protocol.HarnessKindCodex, onCB: func(SessionCallbacks) {
			t.Fatal("adapter started for redirected skill directory")
		}})
		if _, err := mgr.StartSession(protocol.SessionStartCommand{
			Harness: protocol.HarnessKindCodex, WorktreePath: repo, BridgeSkillSlugs: []string{"linked"},
		}); !errors.Is(err, errForbiddenWorkspace) {
			t.Fatalf("StartSession error = %v", err)
		}
	})
}

func TestStageAttachmentsRejectsRedirectedExistingTarget(t *testing.T) {
	repo, outside := t.TempDir(), t.TempDir()
	dir := filepath.Join(repo, ".agents", "task", "attachments")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "sentinel.txt"), []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	linkSessionDirectory(t, outside, filepath.Join(dir, "image.png"))
	if _, err := stageAttachments(repo, []protocol.AttachmentPayload{{Name: "image.png", DataBase64: "YQ=="}}); !errors.Is(err, errForbiddenWorkspace) {
		t.Fatalf("stageAttachments error = %v", err)
	}
	if data, err := os.ReadFile(filepath.Join(outside, "sentinel.txt")); err != nil || string(data) != "keep" {
		t.Fatalf("outside file changed: %q, %v", string(data), err)
	}
	if entries, err := os.ReadDir(outside); err != nil || len(entries) != 1 {
		t.Fatalf("outside directory changed: %v, %v", entries, err)
	}
}

type steerableFakeHandle struct {
	closed     *atomic.Bool
	sendCalls  atomic.Int32
	steerCalls atomic.Int32
	interrupts atomic.Int32
}

func (h *steerableFakeHandle) Send(_ context.Context, _ string, _ []StagedFile) error {
	h.sendCalls.Add(1)
	return nil
}
func (h *steerableFakeHandle) Steer(_ context.Context, _ string, _ []StagedFile) error {
	h.steerCalls.Add(1)
	return nil
}
func (h *steerableFakeHandle) Interrupt(_ context.Context) error {
	h.interrupts.Add(1)
	return nil
}
func (h *steerableFakeHandle) SetModel(_, _ string) error                     { return nil }
func (h *steerableFakeHandle) SetPermission(_ protocol.PermissionLevel) error { return nil }
func (h *steerableFakeHandle) ExternalThreadID() string                       { return "ext_steerable_1" }
func (h *steerableFakeHandle) Close() error {
	if h.closed != nil {
		h.closed.Store(true)
	}
	return nil
}

type steerableFakeAdapter struct {
	kind   protocol.HarnessKind
	handle *steerableFakeHandle
}

func (a *steerableFakeAdapter) Kind() protocol.HarnessKind { return a.kind }
func (a *steerableFakeAdapter) StartSession(_ context.Context, _ StartParams, _ SessionCallbacks) (SessionHandle, error) {
	return a.handle, nil
}
func (a *steerableFakeAdapter) PollQuota(_ context.Context, _ string) ([]protocol.QuotaSnapshotItem, error) {
	return nil, nil
}
func (a *steerableFakeAdapter) ListModels(_ context.Context, _ string) ([]ModelInfo, error) {
	return nil, nil
}

func TestManagerStrictSteerRejectsLegacyHandleWithoutInvokingIt(t *testing.T) {
	handle := &steerableFakeHandle{}
	mgr := NewManager(nil, nil, nil)
	mgr.Register(&steerableFakeAdapter{kind: protocol.HarnessKindCodex, handle: handle})
	defer mgr.CloseAll()
	if _, err := mgr.StartSession(protocol.SessionStartCommand{
		SessionID: "legacy-steer", Harness: protocol.HarnessKindCodex, WorktreePath: t.TempDir(),
	}); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Steer(protocol.SessionSteerCommand{SessionID: "legacy-steer", NativeOnly: true}); err == nil {
		t.Fatal("legacy handle accepted strict steer")
	}
	if handle.steerCalls.Load() != 0 || handle.interrupts.Load() != 0 || handle.sendCalls.Load() != 0 {
		t.Fatal("strict steer invoked the legacy handle")
	}
}

func TestManagerBlocksSteerableSendAndSteerAfterScratchRedirect(t *testing.T) {
	repo, outside := t.TempDir(), t.TempDir()
	handle := &steerableFakeHandle{closed: &atomic.Bool{}}
	mgr := NewManager(nil, nil, nil)
	mgr.Register(&steerableFakeAdapter{kind: protocol.HarnessKindCodex, handle: handle})
	defer mgr.CloseAll()
	items := []protocol.AttachmentPayload{{Name: "image.png", DataBase64: "YQ=="}}
	if _, err := mgr.StartSession(protocol.SessionStartCommand{
		SessionID: "steerable", Harness: protocol.HarnessKindCodex, WorktreePath: repo, Attachments: items,
	}); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Send(protocol.SessionSendCommand{SessionID: "steerable", Prompt: "hi"}); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Steer(protocol.SessionSteerCommand{SessionID: "steerable", Prompt: "steer"}); err != nil {
		t.Fatal(err)
	}
	if handle.sendCalls.Load() != 1 || handle.steerCalls.Load() != 1 {
		t.Fatalf("expected normal send/steer before redirect: send=%d steer=%d", handle.sendCalls.Load(), handle.steerCalls.Load())
	}
	taskDir := filepath.Join(repo, ".agents", "task")
	if err := os.Rename(taskDir, taskDir+"-old"); err != nil {
		t.Fatal(err)
	}
	linkSessionDirectory(t, outside, taskDir)
	if err := mgr.Send(protocol.SessionSendCommand{SessionID: "steerable", Prompt: "hi", Attachments: items}); !errors.Is(err, errForbiddenWorkspace) {
		t.Fatalf("Send error = %v", err)
	}
	if err := mgr.Steer(protocol.SessionSteerCommand{SessionID: "steerable", Prompt: "steer", Attachments: items}); !errors.Is(err, errForbiddenWorkspace) {
		t.Fatalf("Steer error = %v", err)
	}
	if handle.sendCalls.Load() != 1 || handle.steerCalls.Load() != 1 || handle.interrupts.Load() != 0 {
		t.Fatalf("handle invoked after redirect: send=%d steer=%d interrupts=%d", handle.sendCalls.Load(), handle.steerCalls.Load(), handle.interrupts.Load())
	}
	if _, err := os.Stat(filepath.Join(outside, "attachments")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("outside attachments created: %v", err)
	}
}

func (a *fakeACPAdapter) Kind() protocol.HarnessKind { return a.kind }
func (a *fakeACPAdapter) StartSession(_ context.Context, _ StartParams, cb SessionCallbacks) (SessionHandle, error) {
	if a.onCB != nil {
		a.onCB(cb)
	}
	return &fakeACPHandle{closed: a.closed}, nil
}
func (a *fakeACPAdapter) PollQuota(_ context.Context, _ string) ([]protocol.QuotaSnapshotItem, error) {
	return nil, nil
}
func (a *fakeACPAdapter) ListModels(_ context.Context, _ string) ([]ModelInfo, error) {
	return nil, nil
}

func TestManagerApprovalHasOneWinner(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, winner := range []string{"local", "remote", "close"} {
		t.Run(winner, func(t *testing.T) {
			var cb SessionCallbacks
			var closed atomic.Bool
			var remoteEvents int
			cmd := protocol.ApprovalDecisionCommand{SessionID: "s", RpcRequestId: "r", Decision: protocol.ApprovalDecisionKindAllowOnce}
			var mgr *Manager
			// Resolve synchronously during emit so the waiter cannot empty its
			// mailbox between competing decisions, regardless of scheduling.
			mgr = NewManager(nil, func(_, _ string, kind protocol.UnifiedEventType, data any) {
				status, _ := data.(map[string]any)
				if kind == protocol.UnifiedEventTypeStatus && status["kind"] == "approval_resolved_remotely" {
					remoteEvents++
				}
				if kind != protocol.UnifiedEventTypeApprovalRequest {
					return
				}
				switch winner {
				case "local":
					if err := mgr.ResolveApproval(cmd); err != nil {
						t.Fatal(err)
					}
					cb.OnApprovalResolved("r")
				case "remote":
					cb.OnApprovalResolved("r")
				case "close":
					mgr.CloseSession("s")
				}
				if err := mgr.ResolveApproval(cmd); err == nil {
					t.Fatal("losing RPC falsely acknowledged")
				}
			}, nil)
			mgr.Register(&fakeACPAdapter{kind: protocol.HarnessKindCodex, closed: &closed, onCB: func(c SessionCallbacks) { cb = c }})
			_, err := mgr.StartSession(protocol.SessionStartCommand{SessionID: "s", TaskID: "t", Harness: protocol.HarnessKindCodex, WorktreePath: dir})
			if err != nil {
				t.Fatal(err)
			}
			defer mgr.CloseSession("s")
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			got, err := cb.RequestApproval(ctx, ApprovalRequest{RPCRequestID: "r"})
			if err != nil || (got.Decision == protocol.ApprovalDecisionKindAllowOnce) != (winner == "local") {
				t.Fatalf("unexpected result %v, err %v", got, err)
			}
			if (remoteEvents == 1) != (winner == "remote") {
				t.Fatalf("unexpected remote receipt count: %d", remoteEvents)
			}
		})
	}
}

func TestManagerResolveApprovalOwnsDeliveryUnderLockAndRejectsConflicts(t *testing.T) {
	var cbMu sync.Mutex
	var captured SessionCallbacks
	emitted := make(chan string, 4)
	mgr := NewManager(nil, func(_ string, _ string, evType protocol.UnifiedEventType, payload any) {
		if evType != protocol.UnifiedEventTypeApprovalRequest {
			return
		}
		if m, ok := payload.(map[string]any); ok {
			if id, _ := m["rpcRequestId"].(string); id != "" {
				select {
				case emitted <- id:
				default:
				}
			}
		}
	}, nil)
	mgr.Register(&fakeACPAdapter{
		kind:   protocol.HarnessKindCodex,
		closed: &atomic.Bool{},
		onCB: func(cb SessionCallbacks) {
			cbMu.Lock()
			captured = cb
			cbMu.Unlock()
		},
	})

	const sessionID = "ses_approval_lock"
	if _, err := mgr.StartSession(protocol.SessionStartCommand{
		SessionID:    sessionID,
		TaskID:       "task_approval_lock",
		Harness:      protocol.HarnessKindCodex,
		WorktreePath: t.TempDir(),
	}); err != nil {
		t.Fatalf("StartSession: %v", err)
	}
	defer mgr.CloseAll()
	cbMu.Lock()
	cb := captured
	cbMu.Unlock()

	waitApproval := func(id string) {
		t.Helper()
		deadline := time.After(2 * time.Second)
		for {
			select {
			case got := <-emitted:
				if got == id {
					return
				}
			case <-deadline:
				t.Fatalf("timed out waiting for approval request %s", id)
			}
		}
	}

	req1 := make(chan ApprovalResolution, 1)
	req1Err := make(chan error, 1)
	go func() {
		res, err := cb.RequestApproval(context.Background(), ApprovalRequest{RPCRequestID: "rpc_approval_1"})
		if err != nil {
			req1Err <- err
			return
		}
		req1 <- res
	}()
	waitApproval("rpc_approval_1")

	if err := mgr.ResolveApproval(protocol.ApprovalDecisionCommand{
		SessionID:    sessionID,
		RpcRequestId: "rpc_approval_1",
		Decision:     protocol.ApprovalDecisionKindAllowOnce,
		Note:         "approve once",
	}); err != nil {
		t.Fatalf("first ResolveApproval should succeed: %v", err)
	}
	select {
	case res := <-req1:
		if res.Decision != protocol.ApprovalDecisionKindAllowOnce || res.Note != "approve once" {
			t.Fatalf("unexpected resolution: %+v", res)
		}
	case err := <-req1Err:
		t.Fatalf("RequestApproval returned error: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for first approval resolution")
	}

	// A second decision for the already-delivered request must return an explicit conflict.
	err := mgr.ResolveApproval(protocol.ApprovalDecisionCommand{
		SessionID:    sessionID,
		RpcRequestId: "rpc_approval_1",
		Decision:     protocol.ApprovalDecisionKindDeny,
	})
	if err == nil || !strings.Contains(strings.ToLower(err.Error()), "conflict") {
		t.Fatalf("expected approval conflict error, got %v", err)
	}

	// Session close competing with a pending approval must reject later decisions, never nil.
	req2 := make(chan ApprovalResolution, 1)
	go func() {
		res, _ := cb.RequestApproval(context.Background(), ApprovalRequest{RPCRequestID: "rpc_approval_2"})
		req2 <- res
	}()
	waitApproval("rpc_approval_2")
	mgr.CloseSession(sessionID)
	select {
	case res := <-req2:
		if res.Note != "session closed" {
			t.Fatalf("expected session closed deny, got %+v", res)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for closed approval deny")
	}
	if err := mgr.ResolveApproval(protocol.ApprovalDecisionCommand{
		SessionID:    sessionID,
		RpcRequestId: "rpc_approval_2",
		Decision:     protocol.ApprovalDecisionKindAllowOnce,
	}); err == nil {
		t.Fatal("expected conflict/not-active error after session close")
	}
}

func TestManagerResolveApprovalRejectsFullPendingChannel(t *testing.T) {
	mgr := NewManager(nil, nil, nil)
	pa := &pendingApproval{ch: make(chan ApprovalResolution, 1)}
	pa.ch <- ApprovalResolution{Decision: protocol.ApprovalDecisionKindDeny, Note: "resolved remotely"}
	as := &activeSession{
		id:        "ses_full_channel",
		approvals: map[string]*pendingApproval{"rpc_full": pa},
	}
	mgr.sessions[as.id] = as

	err := mgr.ResolveApproval(protocol.ApprovalDecisionCommand{
		SessionID:    as.id,
		RpcRequestId: "rpc_full",
		Decision:     protocol.ApprovalDecisionKindAllowOnce,
	})
	if err == nil {
		t.Fatal("expected conflict when approval channel is already full")
	}
	if !strings.Contains(strings.ToLower(err.Error()), "conflict") {
		t.Fatalf("expected explicit conflict error, got %v", err)
	}
}

func TestManagerAutoReleasesIdleACPSessions(t *testing.T) {
	for _, kind := range []protocol.HarnessKind{protocol.HarnessKindAntigravity, protocol.HarnessKindDroid} {
		t.Run(string(kind), func(t *testing.T) {
			var closed atomic.Bool
			releasedCh := make(chan map[string]any, 1)

			mgr := NewManager(nil, func(_ string, _ string, evType protocol.UnifiedEventType, payload any) {
				if evType == protocol.UnifiedEventTypeStatus {
					if m, ok := payload.(map[string]any); ok && m["status"] == "released" {
						select {
						case releasedCh <- m:
						default:
						}
					}
				}
			}, nil)
			mgr.SetACPIdleReleaseDelay(60 * time.Millisecond)
			mgr.Register(&fakeACPAdapter{kind: kind, closed: &closed})

			_, err := mgr.StartSession(protocol.SessionStartCommand{
				SessionID:    "ses_idle_" + string(kind),
				TaskID:       "t_idle_" + string(kind),
				Harness:      kind,
				WorktreePath: t.TempDir(),
			})
			if err != nil {
				t.Fatalf("StartSession failed: %v", err)
			}

			select {
			case ev := <-releasedCh:
				if ev["reason"] != "idle_timeout" {
					t.Fatalf("expected reason=idle_timeout, got %+v", ev)
				}
			case <-time.After(2 * time.Second):
				t.Fatalf("timed out waiting for idle auto-release for harness=%s", kind)
			}

			if !closed.Load() {
				t.Fatalf("expected handle.Close() to be called for harness=%s", kind)
			}
			if got := mgr.ActiveCount(); got != 0 {
				t.Fatalf("expected ActiveCount=0 after idle release, got %d", got)
			}
		})
	}
}

func TestManagerDelaysIdleReleaseDuringPostTurnAutonomousActivity(t *testing.T) {
	var closed atomic.Bool
	var capturedCB SessionCallbacks
	var cbMu sync.Mutex
	releasedCh := make(chan map[string]any, 1)

	mgr := NewManager(nil, func(_ string, _ string, evType protocol.UnifiedEventType, payload any) {
		if evType == protocol.UnifiedEventTypeStatus {
			if m, ok := payload.(map[string]any); ok && m["status"] == "released" {
				select {
				case releasedCh <- m:
				default:
				}
			}
		}
	}, nil)
	mgr.SetACPIdleReleaseDelay(90 * time.Millisecond)
	mgr.Register(&fakeACPAdapter{
		kind:   protocol.HarnessKindDroid,
		closed: &closed,
		onCB: func(cb SessionCallbacks) {
			cbMu.Lock()
			capturedCB = cb
			cbMu.Unlock()
		},
	})

	const sid = "ses_bg_wakeup_droid"
	const tid = "t_bg_wakeup_droid"
	if _, err := mgr.StartSession(protocol.SessionStartCommand{
		SessionID:    sid,
		TaskID:       tid,
		Harness:      protocol.HarnessKindDroid,
		WorktreePath: t.TempDir(),
	}); err != nil {
		t.Fatalf("StartSession failed: %v", err)
	}

	// Simulate an autonomous post-turn background wakeup (inTurn == false) streaming
	// reasoning & tool_call events for 180ms (> 2x idle release delay).
	cbMu.Lock()
	cb := capturedCB
	cbMu.Unlock()
	for i := 0; i < 6; i++ {
		time.Sleep(30 * time.Millisecond)
		if i%2 == 0 {
			cb.Emit(sid, tid, protocol.UnifiedEventTypeReasoning, map[string]any{"delta": true, "text": "thinking"})
		} else {
			cb.Emit(sid, tid, protocol.UnifiedEventTypeToolCall, map[string]any{"callId": "c1", "toolName": "Execute"})
		}
	}

	if closed.Load() {
		t.Fatalf("expected session NOT to be closed while autonomous post-turn live events are streaming")
	}
	if got := mgr.ActiveCount(); got != 1 {
		t.Fatalf("expected ActiveCount=1 during active post-turn streaming, got %d", got)
	}

	// Once streaming stops, idle timer should fire cleanly after the 90ms quiet delay.
	select {
	case ev := <-releasedCh:
		if ev["reason"] != "idle_timeout" {
			t.Fatalf("expected reason=idle_timeout after quiet period, got %+v", ev)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for idle auto-release after autonomous activity ended")
	}

	if !closed.Load() {
		t.Fatalf("expected handle.Close() after quiet period")
	}
}

type flakyModelAdapter struct {
	kind   protocol.HarnessKind
	fail   atomic.Bool
	models []ModelInfo
}

func (f *flakyModelAdapter) Kind() protocol.HarnessKind { return f.kind }
func (f *flakyModelAdapter) StartSession(_ context.Context, _ StartParams, _ SessionCallbacks) (SessionHandle, error) {
	return nil, ErrNotSupported
}
func (f *flakyModelAdapter) PollQuota(_ context.Context, _ string) ([]protocol.QuotaSnapshotItem, error) {
	return nil, nil
}
func (f *flakyModelAdapter) ListModels(ctx context.Context, _ string) ([]ModelInfo, error) {
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if f.fail.Load() {
		return nil, errors.New("transient agy timeout")
	}
	return f.models, nil
}

func TestListAllModelsPreservesCacheOnTransientErrorAndCancelledContext(t *testing.T) {
	adapter := &flakyModelAdapter{
		kind: protocol.HarnessKindAntigravity,
		models: []ModelInfo{
			{ID: "gemini-4-neon", DisplayName: "Gemini Neon", IsDefault: true},
			{ID: "claude-opus-5-5", DisplayName: "Claude Opus 5.5"},
		},
	}
	mgr := NewManager(nil, nil, nil)
	mgr.Register(adapter)

	// 1. A canceled caller context must NOT poison the 5-minute catalog cache.
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	canceledRes := mgr.ListAllModels(canceledCtx, t.TempDir(), "", false)
	if len(canceledRes) != 1 || len(canceledRes[0].Models) != 0 {
		t.Fatalf("expected canceled initial probe to return empty error entry, got %+v", canceledRes)
	}

	// 2. Subsequent healthy non-forced probe must run live (not reuse poisoned cache) and populate 2 models.
	healthy := mgr.ListAllModels(context.Background(), t.TempDir(), "", false)
	if len(healthy) != 1 || len(healthy[0].Models) != 2 {
		t.Fatalf("expected healthy probe after canceled ctx to discover 2 models, got %+v", healthy)
	}

	// 3. A later forced probe hitting a transient error must preserve the 2 previously cached models.
	adapter.fail.Store(true)
	afterTransientErr := mgr.ListAllModels(context.Background(), t.TempDir(), "", true)
	if len(afterTransientErr) != 1 || len(afterTransientErr[0].Models) != 2 {
		t.Fatalf("expected transient probe error to preserve 2 cached models, got %+v", afterTransientErr)
	}
	if afterTransientErr[0].Error == "" {
		t.Fatalf("expected error metadata to be recorded alongside preserved models")
	}
}

type noopCloseHandle struct{ closed atomic.Bool }

func (h *noopCloseHandle) Send(context.Context, string, []StagedFile) error { return nil }
func (h *noopCloseHandle) Interrupt(context.Context) error                  { return nil }
func (h *noopCloseHandle) SetModel(string, string) error                    { return nil }
func (h *noopCloseHandle) SetPermission(protocol.PermissionLevel) error     { return nil }
func (h *noopCloseHandle) ExternalThreadID() string                         { return "" }
func (h *noopCloseHandle) Close() error                                     { h.closed.Store(true); return nil }

func TestCloseSessionByCommandDoesNotFallbackToTaskIdWhenSessionIdSpecified(t *testing.T) {
	mgr := NewManager(nil, nil, nil)
	h1 := &noopCloseHandle{}
	h2 := &noopCloseHandle{}
	mgr.mu.Lock()
	mgr.sessions["ses-w1"] = &activeSession{id: "ses-w1", taskID: "t-shared", harness: protocol.HarnessKindCodex, handle: h1}
	mgr.sessions["ses-w2"] = &activeSession{id: "ses-w2", taskID: "t-shared", harness: protocol.HarnessKindCodex, handle: h2}
	mgr.mu.Unlock()

	// 1. First close targeting ses-w1 closes ONLY ses-w1, leaving sibling ses-w2 untouched.
	res1, err := mgr.CloseSessionByCommand(protocol.SessionCloseCommand{
		SessionID: "ses-w1",
		TaskID:    "t-shared",
		Reason:    "mega_shard_worker_timeout",
	})
	if err != nil {
		t.Fatalf("first close failed: %v", err)
	}
	if !h1.closed.Load() || h2.closed.Load() || res1["releasedCount"] != 1 {
		t.Fatalf("expected only ses-w1 closed, got h1=%v h2=%v res=%+v", h1.closed.Load(), h2.closed.Load(), res1)
	}

	// 2. Idempotent second close for already-closed ses-w1 (even with TaskID populated) MUST NOT wipe sibling ses-w2!
	res2, err := mgr.CloseSessionByCommand(protocol.SessionCloseCommand{
		SessionID: "ses-w1",
		TaskID:    "t-shared",
		Reason:    "mega_batch_worker_settled",
	})
	if err != nil {
		t.Fatalf("second close failed: %v", err)
	}
	if h2.closed.Load() || res2["releasedCount"] != 0 {
		t.Fatalf("sibling ses-w2 must survive duplicate close of ses-w1, got h2=%v res=%+v", h2.closed.Load(), res2)
	}

	// 3. Explicit task-wide close (empty SessionID) still closes remaining sibling ses-w2 cleanly.
	res3, err := mgr.CloseSessionByCommand(protocol.SessionCloseCommand{
		TaskID: "t-shared",
		Reason: "optimizer_turn_settled",
	})
	if err != nil {
		t.Fatalf("task-wide close failed: %v", err)
	}
	if !h2.closed.Load() || res3["releasedCount"] != 1 {
		t.Fatalf("expected task-wide close to release ses-w2, got h2=%v res=%+v", h2.closed.Load(), res3)
	}
}

type delayedCatalogAdapter struct {
	*flakyModelAdapter
	started chan struct{}
	release chan struct{}
	calls   atomic.Int32
}

func (a *delayedCatalogAdapter) ListModels(ctx context.Context, cwd string) ([]ModelInfo, error) {
	if a.calls.Add(1) == 1 {
		close(a.started)
		select {
		case <-a.release:
			return []ModelInfo{{ID: "old"}}, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	return a.flakyModelAdapter.ListModels(ctx, cwd)
}

func TestListAllModelsMergesRepairWithoutRevivingLateFullResult(t *testing.T) {
	mgr := NewManager(nil, nil, nil)
	a := &delayedCatalogAdapter{
		flakyModelAdapter: &flakyModelAdapter{kind: protocol.HarnessKindCodex, models: []ModelInfo{{ID: "new"}}},
		started:           make(chan struct{}),
		release:           make(chan struct{}),
	}
	mgr.Register(a)
	mgr.Register(&flakyModelAdapter{kind: protocol.HarnessKindClaude, models: []ModelInfo{{ID: "peer"}}})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cwd := t.TempDir()
	full := make(chan []protocol.HarnessModelCatalog, 1)
	go func() { full <- mgr.ListAllModels(ctx, cwd, "", true) }()
	select {
	case <-a.started:
	case <-ctx.Done():
		t.Fatal("full probe did not start")
	}
	mgr.ListAllModels(ctx, cwd, a.kind, true)
	close(a.release)
	check := func(cats []protocol.HarnessModelCatalog) {
		t.Helper()
		if len(cats) != 2 || len(cats[0].Models) != 1 || cats[0].Models[0].ID != "peer" ||
			len(cats[1].Models) != 1 || cats[1].Models[0].ID != "new" {
			t.Fatalf("lost peer or restored stale result: %+v", cats)
		}
	}
	check(<-full)
	fullAt := mgr.lastCatalogProbe
	a.models = []ModelInfo{{ID: "repaired"}}
	mgr.ListAllModels(ctx, cwd, a.kind, true)
	a.models = nil
	mgr.ListAllModels(ctx, cwd, a.kind, true)
	cached := mgr.ListAllModels(ctx, cwd, "", false)
	if len(cached) != 2 || cached[0].Models[0].ID != "peer" || cached[1].Models[0].ID != "repaired" ||
		mgr.lastCatalogProbe != fullAt || a.calls.Load() != 4 {
		t.Fatalf("filtered repair did not preserve full cache and TTL: %+v", cached)
	}
}
