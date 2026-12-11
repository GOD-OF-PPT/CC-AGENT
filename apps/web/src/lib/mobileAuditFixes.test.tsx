// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmModal, useConfirmArm, useKeyedConfirmArm } from '../components/ui/ConfirmArm';
import { ApprovalSheet, type ApprovalItem } from '../features/approvals/ApprovalSheet';
import { PlanApprovalPage } from '../features/plans/PlanApprovalPage';
import { isInnerScrollableHandlingGesture } from '../features/workbench/timeline/useTimelineFollow';
import { tasksApi, type TaskItem } from './api';
import {
  copyTextToClipboard,
  isFinePointerDevice,
  useBackDismiss,
  useVisualViewport,
} from './mobileTouch';

describe('mobile audit systemic primitives & regression tests', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    document.body.innerHTML = '';
    document.documentElement.removeAttribute('data-kb-open');
    document.documentElement.style.removeProperty('--vvh');
    document.documentElement.style.removeProperty('--kb-inset');
    document.documentElement.style.removeProperty('--app-h');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('useVisualViewport publishes --vvh, --kb-inset, --app-h, and data-kb-open when virtual keyboard shrinks viewport', () => {
    const listeners: Record<string, Array<() => void>> = {};
    const mockVV = {
      height: 844,
      offsetTop: 0,
      addEventListener: vi.fn((ev: string, fn: () => void) => {
        (listeners[ev] ||= []).push(fn);
      }),
      removeEventListener: vi.fn(),
    };
    const origVV = (window as { visualViewport?: unknown }).visualViewport;
    const origInnerH = window.innerHeight;
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 844 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, writable: true, value: mockVV });

    vi.useFakeTimers();
    const origRaf = window.requestAnimationFrame;
    const origCancelRaf = window.cancelAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) =>
      window.setTimeout(() => cb(0), 0)) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = ((id: number) => window.clearTimeout(id)) as typeof window.cancelAnimationFrame;

    function Host() {
      useVisualViewport();
      return null;
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(<Host />);
      });
      expect(document.documentElement.style.getPropertyValue('--vvh')).toBe('844px');
      expect(document.documentElement.style.getPropertyValue('--kb-inset')).toBe('0px');
      expect(document.documentElement.hasAttribute('data-kb-open')).toBe(false);

      // Simulate iOS/Android soft keyboard taking 310px
      mockVV.height = 534;
      act(() => {
        listeners.resize?.forEach((fn) => fn());
        vi.runOnlyPendingTimers();
      });
      expect(document.documentElement.style.getPropertyValue('--vvh')).toBe('534px');
      expect(document.documentElement.style.getPropertyValue('--kb-inset')).toBe('310px');
      expect(document.documentElement.style.getPropertyValue('--app-h')).toBe('534px');
      expect(document.documentElement.getAttribute('data-kb-open')).toBe('1');

      // Keyboard closes
      mockVV.height = 844;
      act(() => {
        listeners.resize?.forEach((fn) => fn());
        vi.runOnlyPendingTimers();
      });
      expect(document.documentElement.hasAttribute('data-kb-open')).toBe(false);
      expect(document.documentElement.style.getPropertyValue('--kb-inset')).toBe('0px');
    } finally {
      act(() => root.unmount());
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCancelRaf;
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: origInnerH });
      Object.defineProperty(window, 'visualViewport', { configurable: true, writable: true, value: origVV });
    }
  });

  it('useBackDismiss handles same-tick overlay handoff (Drawer -> Settings) and LIFO stacked dismissal on mobile without history race', () => {
    vi.useFakeTimers();
    const origInnerW = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    const pushSpy = vi.spyOn(window.history, 'pushState');
    const backSpy = vi.spyOn(window.history, 'back').mockImplementation(() => {});

    function Harness() {
      const [drawerOpen, setDrawerOpen] = useState(false);
      const [settingsOpen, setSettingsOpen] = useState(false);
      const [sheetOpen, setSheetOpen] = useState(false);
      useBackDismiss(drawerOpen, () => setDrawerOpen(false), 'drawer');
      useBackDismiss(settingsOpen, () => setSettingsOpen(false), 'settings');
      useBackDismiss(sheetOpen, () => setSheetOpen(false), 'sheet');
      return (
        <div>
          <span data-testid="state">
            {`d=${drawerOpen ? 1 : 0},s=${settingsOpen ? 1 : 0},sh=${sheetOpen ? 1 : 0}`}
          </span>
          <button type="button" data-testid="open-drawer" onClick={() => setDrawerOpen(true)}>
            open drawer
          </button>
          <button
            type="button"
            data-testid="handoff-settings"
            onClick={() => {
              setDrawerOpen(false);
              setSettingsOpen(true);
            }}
          >
            handoff
          </button>
          <button type="button" data-testid="open-sheet" onClick={() => setSheetOpen(true)}>
            open sheet
          </button>
        </div>
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => root.render(<Harness />));
      const stateEl = () => container.querySelector('[data-testid="state"]')!.textContent;

      // 1. Open drawer
      act(() => {
        (container.querySelector('[data-testid="open-drawer"]') as HTMLButtonElement).click();
      });
      expect(stateEl()).toBe('d=1,s=0,sh=0');
      expect(pushSpy).toHaveBeenCalledTimes(1);

      // 2. Same-tick handoff: Drawer closes while Settings opens -> NO premature history.back()!
      act(() => {
        (container.querySelector('[data-testid="handoff-settings"]') as HTMLButtonElement).click();
      });
      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(stateEl()).toBe('d=0,s=1,sh=0');
      expect(backSpy).not.toHaveBeenCalled();

      // 3. Open nested sheet on top of Settings -> popstate #1 closes sheet, popstate #2 closes settings
      act(() => {
        (container.querySelector('[data-testid="open-sheet"]') as HTMLButtonElement).click();
      });
      expect(stateEl()).toBe('d=0,s=1,sh=1');

      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(stateEl()).toBe('d=0,s=1,sh=0');

      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(stateEl()).toBe('d=0,s=0,sh=0');

      act(() => root.unmount());
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origInnerW });
    }
  });

  it('useBackDismiss does NOT mutate desktop browser history on modal open/close/unmount', () => {
    vi.useFakeTimers();
    const origInnerW = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 });
    const pushSpy = vi.spyOn(window.history, 'pushState');
    const backSpy = vi.spyOn(window.history, 'back').mockImplementation(() => {});

    function DesktopModal() {
      const [open, setOpen] = useState(true);
      useBackDismiss(open, () => setOpen(false), 'desktop-settings');
      return (
        <button type="button" data-testid="close-desktop" onClick={() => setOpen(false)}>
          close
        </button>
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => root.render(<DesktopModal />));
      act(() => {
        (container.querySelector('[data-testid="close-desktop"]') as HTMLButtonElement).click();
      });
      act(() => {
        vi.advanceTimersByTime(100);
      });
      act(() => root.unmount());
      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(pushSpy).not.toHaveBeenCalled();
      expect(backSpy).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origInnerW });
    }
  });

  it('copyTextToClipboard falls back cleanly on non-HTTPS contexts and reports genuine copy failure', async () => {
    const origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });

    const origExec = (document as { execCommand?: (cmd: string) => boolean }).execCommand;
    (document as { execCommand?: (cmd: string) => boolean }).execCommand = vi.fn(() => true);

    try {
      const ok = await copyTextToClipboard('hello world');
      expect(ok).toBe(true);
      expect((document as { execCommand?: (cmd: string) => boolean }).execCommand).toHaveBeenCalledWith('copy');

      (document as { execCommand?: (cmd: string) => boolean }).execCommand = vi.fn(() => false);
      const fail = await copyTextToClipboard('hello world');
      expect(fail).toBe(false);
    } finally {
      if (origClipboard) {
        Object.defineProperty(navigator, 'clipboard', origClipboard);
      }
      if (origExec) {
        (document as { execCommand?: (cmd: string) => boolean }).execCommand = origExec;
      } else {
        delete (document as { execCommand?: (cmd: string) => boolean }).execCommand;
      }
    }
  });

  it('useConfirmArm, useKeyedConfirmArm, and ConfirmModal guard destructive operations with 2-step / modal confirmation', () => {
    vi.useFakeTimers();
    const onDelete = vi.fn();
    const onKeyedDelete = vi.fn();
    const onModalConfirm = vi.fn();

    function Harness() {
      const arm = useConfirmArm(3000);
      const keyed = useKeyedConfirmArm(3000);
      const [modalOpen, setModalOpen] = useState(false);
      return (
        <div>
          <button type="button" data-testid="arm-btn" onClick={() => arm.trigger(onDelete)}>
            {arm.armed ? 'confirm-delete' : 'delete'}
          </button>
          <button type="button" data-testid="keyed-a" onClick={() => keyed.trigger('a', () => onKeyedDelete('a'))}>
            {keyed.armedKey === 'a' ? 'armed-a' : 'del-a'}
          </button>
          <button type="button" data-testid="open-modal" onClick={() => setModalOpen(true)}>
            open
          </button>
          <ConfirmModal
            open={modalOpen}
            title="吊销令牌"
            description="吊销后无法远程重连"
            confirmLabel="确认吊销"
            danger
            onCancel={() => setModalOpen(false)}
            onConfirm={() => {
              onModalConfirm();
              setModalOpen(false);
            }}
          />
        </div>
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => root.render(<Harness />));

    const armBtn = container.querySelector('[data-testid="arm-btn"]') as HTMLButtonElement;
    // First tap only arms
    act(() => armBtn.click());
    expect(armBtn.textContent).toBe('confirm-delete');
    expect(onDelete).not.toHaveBeenCalled();

    // Second tap executes and disarms
    act(() => armBtn.click());
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(armBtn.textContent).toBe('delete');

    // Keyed arm expires cleanly after timeout
    const keyedA = container.querySelector('[data-testid="keyed-a"]') as HTMLButtonElement;
    act(() => keyedA.click());
    expect(keyedA.textContent).toBe('armed-a');
    act(() => vi.advanceTimersByTime(3100));
    expect(keyedA.textContent).toBe('del-a');
    expect(onKeyedDelete).not.toHaveBeenCalled();

    // ConfirmModal blocks destructive action on cancel / Escape and runs only on explicit confirm
    act(() => (container.querySelector('[data-testid="open-modal"]') as HTMLButtonElement).click());
    expect(document.body.querySelector('.v3-confirm-modal-backdrop[role="dialog"]')).toBeTruthy();
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    expect(document.body.querySelector('.v3-confirm-modal-backdrop[role="dialog"]')).toBeNull();
    expect(onModalConfirm).not.toHaveBeenCalled();

    act(() => (container.querySelector('[data-testid="open-modal"]') as HTMLButtonElement).click());
    const confirmBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '确认吊销',
    ) as HTMLButtonElement;
    act(() => confirmBtn.click());
    expect(onModalConfirm).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });

  it('PlanApprovalPage preserves trailing comma while editing dependsOn and submits parsed numeric dependencies', async () => {
    const mockTask = {
      id: 't-plan',
      projectId: 'p1',
      hostId: 'h1',
      title: 'Plan Task',
      description: 'Test plan',
      harness: 'codex',
      model: 'gpt-6.2-sol',
      status: 'plan_review',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as unknown as TaskItem;

    vi.spyOn(tasksApi, 'getPlan').mockResolvedValue({
      task: mockTask,
      plan: {
        id: 'pl1',
        taskId: 't-plan',
        status: 'pending_review',
        summary: 'Test summary',
        steps: [
          {
            stepNo: 1,
            title: 'Step 1',
            goal: 'Do step 1',
            role: 'frontend',
            harness: 'codex',
            dependsOn: [],
          },
          {
            stepNo: 2,
            title: 'Step 2',
            goal: 'Do step 2',
            role: 'backend',
            harness: 'codex',
            dependsOn: [1],
          },
          {
            stepNo: 3,
            title: 'Step 3',
            goal: 'Do step 3',
            role: 'qa',
            harness: 'codex',
            dependsOn: [],
          },
        ],
      },
      subtasks: [],
    } as never);

    const updateSpy = vi.spyOn(tasksApi, 'updatePlan').mockResolvedValue({} as never);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <PlanApprovalPage
          task={mockTask}
          onBack={vi.fn()}
          onOpenSubtask={vi.fn()}
          onPlanChanged={vi.fn(async () => {})}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const depInputs = Array.from(container.querySelectorAll('input[placeholder="如 1, 2"]')) as HTMLInputElement[];
    expect(depInputs.length).toBe(3);

    // Type "1," into step 3's dependsOn input — comma MUST NOT be eaten!
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(depInputs[2]!, '1, ');
      depInputs[2]!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(depInputs[2]!.value).toBe('1, ');

    // Finish typing "1, 2" and click save -> updatePlan receives dependsOn: [1, 2]
    act(() => {
      setter.call(depInputs[2]!, '1, 2');
      depInputs[2]!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('仅保存修改'),
    ) as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
      await Promise.resolve();
    });
    expect(updateSpy).toHaveBeenCalledTimes(1);
    const savedSteps = updateSpy.mock.calls[0]![1];
    expect(savedSteps[2]!.dependsOn).toEqual([1, 2]);

    act(() => root.unmount());
  });

  it('ApprovalSheet renders scrollable body and guards reject-note Enter during IME composition & on touch', () => {
    const onDecide = vi.fn(async () => {});
    const approval: ApprovalItem = {
      id: 'ap-1',
      taskId: 't-1',
      sessionId: 's-1',
      hostId: 'h-1',
      harness: 'codex',
      category: 'command',
      title: 'Run shell command',
      commandText: 'git push --force origin main',
      filePath: null,
      rawInputJson: { cmd: 'git push --force origin main' },
      status: 'pending',
      decisionNote: null,
      requestedAt: new Date().toISOString(),
      resolvedAt: null,
    };

    // Simulate touch device (coarse pointer)
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn((q: string) => ({
      matches: q.includes('coarse') || q.includes('hover: none'),
      media: q,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      expect(isFinePointerDevice()).toBe(false);
      act(() => {
        root.render(<ApprovalSheet approval={approval} onDecide={onDecide} onClose={vi.fn()} />);
      });

      expect(container.querySelector('.v3-approval-sheet-body')).toBeTruthy();

      const rejectNoteBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('附说明拒绝'),
      ) as HTMLButtonElement;
      act(() => rejectNoteBtn.click());

      const input = container.querySelector('input.cc-input') as HTMLInputElement;
      expect(input).toBeTruthy();

      // IME composition Enter must NOT submit
      act(() => {
        const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
        Object.defineProperty(ev, 'isComposing', { value: true });
        input.dispatchEvent(ev);
      });
      expect(onDecide).not.toHaveBeenCalled();

      // Plain Enter on coarse touch pointer must NOT submit
      act(() => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      expect(onDecide).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      window.matchMedia = origMatchMedia;
    }
  });

  it('isInnerScrollableHandlingGesture protects horizontal code/table pan and inner vertical scroll without detaching timeline follow', () => {
    const root = document.createElement('div');
    const pre = document.createElement('pre');
    pre.className = 'cc-md-pre';
    const code = document.createElement('code');
    pre.appendChild(code);
    root.appendChild(pre);

    // Horizontally scrollable code block
    Object.defineProperty(pre, 'scrollWidth', { configurable: true, value: 800 });
    Object.defineProperty(pre, 'clientWidth', { configurable: true, value: 320 });
    Object.defineProperty(pre, 'scrollHeight', { configurable: true, value: 200 });
    Object.defineProperty(pre, 'clientHeight', { configurable: true, value: 200 });

    // Horizontal swipe inside pre -> handled by inner scroller (do NOT detach timeline follow)
    expect(isInnerScrollableHandlingGesture(code, root, -40, 8)).toBe(true);
    // Vertical swipe inside non-vertically-scrollable pre -> NOT handled by inner (timeline scrolls normally)
    expect(isInnerScrollableHandlingGesture(code, root, 4, -40)).toBe(false);

    // Vertically scrollable pre in the middle -> handled by inner scroller
    Object.defineProperty(pre, 'scrollHeight', { configurable: true, value: 500 });
    Object.defineProperty(pre, 'clientHeight', { configurable: true, value: 200 });
    Object.defineProperty(pre, 'scrollTop', { configurable: true, writable: true, value: 100 });
    expect(isInnerScrollableHandlingGesture(code, root, 0, -30)).toBe(true);
    expect(isInnerScrollableHandlingGesture(code, root, 0, 30)).toBe(true);

    // At top boundary pulling down -> hands off to outer timeline
    pre.scrollTop = 0;
    expect(isInnerScrollableHandlingGesture(code, root, 0, 30)).toBe(false);
  });
});
