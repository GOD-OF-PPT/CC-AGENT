// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  learningsApi,
  skillsApi,
  tasksApi,
  type ComposerChipItem,
  type GoalActionPayload,
  type HostItem,
  type TaskGoalContract,
  type TaskItem,
  type ThreadQueueItem,
} from '../../../lib/api';
import { formatShortcutForOs } from '../../../lib/shortcuts';
import { Composer, textToAttachment } from '../Composer';
import { loadQueueEditDraft, persistQueueEditDraft } from './queueEditDraft';
import { DEFAULT_DRAFT_GOAL_STATE, GoalHudPanel } from './GoalHudPanel';
import { QueueTray } from './QueueTray';
import { listThreadStashes, pushThreadStash } from './stashStore';

const NOW_ISO = '2026-12-28T06:00:00.000Z';

const MOCK_HOST: HostItem = {
  id: 'h_dev',
  name: 'DEV-HOST',
  os: 'darwin',
  arch: 'arm64',
  version: '0.4.25',
  online: true,
  capabilities: ['session.steer', 'session.steer.native_only'],
  lastSeenAt: NOW_ISO,
  lastAckSeq: 1,
  metrics: {},
  clis: [
    {
      kind: 'codex',
      installed: true,
      version: '0.171.0',
      capabilities: {
        nativeResume: true,
        activeSteer: true,
        conversationRollback: true,
        permissionModes: ['read_only', 'approve_writes', 'auto_in_worktree', 'full_auto'],
        slashDiscovery: true,
      },
    },
  ],
  cloneRoot: '~/githome',
  revokedAt: null,
  createdAt: NOW_ISO,
};

function makeTask(id: string, status: TaskItem['status'] = 'running'): TaskItem {
  return {
    id,
    projectId: 'prj_1',
    hostId: MOCK_HOST.id,
    title: `Task ${id}`,
    description: '',
    status,
    mode: 'worktree',
    branchName: `feat/${id}`,
    worktreePath: `/tmp/wt-${id}`,
    baseBranch: 'main',
    harness: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    permissionLevel: 'auto_in_worktree',
    queueOrder: 0,
    queuedOffline: false,
    lifecycleState: 'active',
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  };
}

function makeQueueItem(id: string, position: number, prompt: string): ThreadQueueItem {
  return {
    id,
    taskId: 't_1',
    position,
    prompt,
    status: 'queued',
    attachmentCount: 0,
    createdAt: NOW_ISO,
  };
}

function makeGoal(overrides: Partial<TaskGoalContract> = {}): TaskGoalContract {
  return {
    version: 2,
    status: 'active',
    objective: '完成 Round 2 边界验证',
    acceptanceCriteria: [
      { id: 'ac-1', title: '单测全部通过', passes: false, locked: false },
      { id: 'ac-2', title: '类型检查通过', passes: false, locked: false },
    ],
    verifyCommand: 'pnpm typecheck',
    completionPromise: 'GOAL_COMPLETE',
    currentIteration: 1,
    maxIterations: 15,
    autoRotateContext: true,
    contextRotatePercent: 75,
    consecutiveNoProgress: 0,
    history: [],
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function mockViewport(width: number, coarse: boolean) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, 'innerHeight', {
    configurable: true,
    writable: true,
    value: coarse ? 667 : 800,
  });
  window.matchMedia = vi.fn((q: string) => {
    const matchesMax = (() => {
      const m = q.match(/max-width:\s*(\d+)px/);
      return m ? width <= Number(m[1]) : false;
    })();
    const matchesPointer = coarse
      ? q.includes('coarse') || q.includes('hover: none')
      : q.includes('hover: hover') && q.includes('pointer: fine');
    return {
      matches: matchesMax || matchesPointer,
      media: q,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    };
  }) as unknown as typeof window.matchMedia;
}

function setNativeInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function dispatchKey(
  target: EventTarget,
  key: string,
  opts: {
    composing?: boolean;
    keyCode?: number;
    altKey?: boolean;
    shiftKey?: boolean;
    metaKey?: boolean;
    ctrlKey?: boolean;
  } = {},
) {
  const ev = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    altKey: Boolean(opts.altKey),
    shiftKey: Boolean(opts.shiftKey),
    metaKey: Boolean(opts.metaKey),
    ctrlKey: Boolean(opts.ctrlKey),
    ...(opts.composing !== undefined ? { isComposing: opts.composing } : {}),
  });
  if (opts.keyCode !== undefined) {
    Object.defineProperty(ev, 'keyCode', { value: opts.keyCode });
  }
  target.dispatchEvent(ev);
  return ev;
}

function dispatchTouch(
  target: EventTarget,
  type: 'touchstart' | 'touchmove',
  clientX: number,
  clientY: number,
) {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'touches', {
    value: [{ clientX, clientY }],
  });
  target.dispatchEvent(ev);
  return ev;
}

function makePointerDownEvent() {
  return typeof PointerEvent !== 'undefined'
    ? new PointerEvent('pointerdown', { bubbles: true })
    : new Event('pointerdown', { bubbles: true });
}

async function flushMicrotasksAndRaf() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => resolve());
    });
  });
}

function makeDomRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  };
}

function extractCssRuleBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 'm');
  const m = css.match(re);
  return m ? m[1]! : '';
}

describe('Round 2 — Composer, QueueTray, GoalHudPanel & CSS Boundaries', () => {
  const origInnerWidth = window.innerWidth;
  const origInnerHeight = window.innerHeight;
  const origMatchMedia = window.matchMedia;
  const origGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
  const origPlatformDesc = Object.getOwnPropertyDescriptor(window.navigator, 'platform');
  const origUserAgentDataDesc = Object.getOwnPropertyDescriptor(window.navigator, 'userAgentData');

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    document.body.innerHTML = '';
    vi.spyOn(skillsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(learningsApi, 'getRoutingPriors').mockResolvedValue({ recommended: null } as never);
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: origInnerWidth,
    });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: origInnerHeight,
    });
    window.matchMedia = origMatchMedia;
    HTMLElement.prototype.getBoundingClientRect = origGetBoundingClientRect;
    if (origPlatformDesc) {
      Object.defineProperty(window.navigator, 'platform', origPlatformDesc);
    } else {
      delete (window.navigator as { platform?: string }).platform;
    }
    if (origUserAgentDataDesc) {
      Object.defineProperty(window.navigator, 'userAgentData', origUserAgentDataDesc);
    } else {
      delete (window.navigator as { userAgentData?: unknown }).userAgentData;
    }
    delete (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition;
    delete (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition;
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    localStorage.clear();
  });

  /* ── 1. Desktop barWidth & Fixed Clamped Popovers (Composer) ── */
  describe('Composer desktop fixed-clamped popovers, barWidth keycaps, focus & draft preservation', () => {
    it('renders desktop fixed-clamped Stash & +工具 popovers at barWidth<=724, shows running/edit keycaps at barWidth>=600, restores focus on Escape & last-stash delete, and disarms ConfirmArm on close', async () => {
      mockViewport(1280, false);
      let mockBarWidth = 700;
      HTMLElement.prototype.getBoundingClientRect = function () {
        if (this.classList.contains('cc-composer-bar')) {
          return makeDomRect(60, 660, mockBarWidth, 38);
        }
        return makeDomRect(120, 660, 44, 28);
      };

      const threadKey = 'task:t_desktop_pop';
      pushThreadStash(threadKey, { prompt: '暂存草稿一', chips: [] });
      pushThreadStash(threadKey, { prompt: '暂存草稿二', chips: [] });

      const q1 = makeQueueItem('q_d1', 1, '队列任务一');
      const task = makeTask('t_desktop_pop', 'running');
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      function Harness() {
        const [prompt, setPrompt] = useState('继续推进任务');
        const [chips, setChips] = useState<ComposerChipItem[]>([]);
        return (
          <Composer
            composerMode="task"
            threadKey={threadKey}
            activeTask={task}
            activeTaskPriorHarnesses={[]}
            activeHost={MOCK_HOST}
            activeProjectId="prj_1"
            modelCatalogs={[]}
            currentHarness="codex"
            currentModel="gpt-5.4"
            currentEffort="high"
            currentPerm="auto_in_worktree"
            draftMode="worktree"
            onChangeDraftHarness={vi.fn()}
            onChangeModel={vi.fn()}
            onChangeEffort={vi.fn()}
            onChangePerm={vi.fn()}
            onChangeDraftMode={vi.fn()}
            prompt={prompt}
            onChangePrompt={setPrompt}
            chips={chips}
            onChangeChips={setChips}
            attachments={[]}
            onChangeAttachments={vi.fn()}
            queueItems={[{ ...q1, taskId: task.id }]}
            onUpdateQueueItem={vi.fn(async () => {})}
            onDeleteQueueItem={vi.fn(async () => {})}
            onPromoteQueueItem={vi.fn(async () => {})}
            onResumeQueue={vi.fn(async () => {})}
            workspaceFiles={[]}
            recentTasks={[task]}
            busy={false}
            canCreateNew={true}
            onSubmit={vi.fn(async () => true)}
            onImmediateSwitchHarness={vi.fn(async () => {})}
            onInterrupt={vi.fn(async () => {})}
            onOpenDiff={vi.fn()}
            onOpenSwitchStrip={vi.fn()}
            onZoomImage={vi.fn()}
            onError={vi.fn()}
            onNotice={vi.fn()}
          />
        );
      }

      await act(async () => {
        root.render(<Harness />);
      });

      // Running shortcut keycaps render at barWidth=700 (>= 600)
      const queueCta = container.querySelector<HTMLButtonElement>('button[aria-label="加入排队"]')!;
      const steerCta = container.querySelector<HTMLButtonElement>('button[aria-label="立即插队"]')!;
      expect(queueCta.querySelector('.v3-kbd')).not.toBeNull();
      expect(steerCta.querySelector('.v3-kbd')).not.toBeNull();

      // Edit-mode shortcut keycap on "保存并插队" also renders at barWidth=700
      const editBtn = container.querySelector<HTMLButtonElement>('button[aria-label="编辑第 1 条排队指令"]')!;
      await act(async () => {
        editBtn.click();
      });
      const saveAndSteerBtn = container.querySelector<HTMLButtonElement>('button[aria-label="保存修改并插队"]')!;
      expect(saveAndSteerBtn.querySelector('.v3-kbd')).not.toBeNull();
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="取消编辑排队消息"]')!.click();
      });

      // Click Stash trigger at barWidth=700 -> desktop fixed-clamped popover (NOT mobile bottom sheet)
      const stashTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="查看暂存草稿栈 (2)"]')!;
      expect(stashTrigger).toBeTruthy();
      await act(async () => {
        stashTrigger.click();
      });
      const stashPop = container.querySelector<HTMLDivElement>('.v3-stash-popover.is-fixed-clamped');
      expect(stashPop).not.toBeNull();
      expect(document.querySelector('.v3-stash-popover.is-mobile-sheet')).toBeNull();
      expect(stashPop!.style.left).toMatch(/^\d+px$/);
      expect(stashPop!.style.bottom).toMatch(/^\d+px$/);
      expect(stashPop!.style.maxHeight).toMatch(/^\d+px$/);

      // Arm clearStashConfirm inside Stash popover, close via outside pointerdown -> disarms on reopen
      const clearAllBtn = Array.from(stashPop!.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.includes('清空全部'),
      )!;
      await act(async () => {
        clearAllBtn.click();
      });
      expect(clearAllBtn.textContent).toContain('确认清空？');
      expect(clearAllBtn.classList.contains('v3-inline-confirm-danger')).toBe(true);

      await act(async () => {
        document.body.dispatchEvent(makePointerDownEvent());
      });
      expect(container.querySelector('.v3-stash-popover')).toBeNull();

      await act(async () => {
        stashTrigger.click();
      });
      const reopenedClearBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.v3-stash-popover button'),
      ).find((b) => b.textContent?.includes('清空'));
      expect(reopenedClearBtn?.textContent).toBe('清空全部');
      expect(reopenedClearBtn?.classList.contains('v3-inline-confirm-danger')).toBe(false);

      // Escape closes desktop Stash popover and restores focus to stashTriggerRef
      await act(async () => {
        dispatchKey(window, 'Escape');
      });
      expect(container.querySelector('.v3-stash-popover')).toBeNull();
      expect(document.activeElement).toBe(stashTrigger);

      // Desktop "+ 工具" popover renders fixed-clamped; Escape closes it and restores trigger focus
      const overflowTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="更多发送选项"]')!;
      await act(async () => {
        overflowTrigger.click();
      });
      const toolsPop = container.querySelector<HTMLDivElement>(
        '.v3-overflow-popover.cc-tools-menu-popover.is-fixed-clamped',
      );
      expect(toolsPop).not.toBeNull();
      expect(toolsPop!.style.left).toMatch(/^\d+px$/);
      expect(toolsPop!.style.bottom).toMatch(/^\d+px$/);

      await act(async () => {
        dispatchKey(window, 'Escape');
      });
      expect(container.querySelector('.cc-tools-menu-popover')).toBeNull();
      expect(document.activeElement).toBe(overflowTrigger);

      // Deleting the LAST desktop stash item does NOT drop focus to document.body (moves cleanly to overflowTriggerRef)
      await act(async () => {
        stashTrigger.click();
      });
      await act(async () => {
        container.querySelector<HTMLButtonElement>('.v3-stash-slot-del')!.click();
      });
      expect(container.querySelectorAll('.v3-stash-slot-row')).toHaveLength(1);
      await act(async () => {
        container.querySelector<HTMLButtonElement>('.v3-stash-slot-del')!.click();
      });
      expect(container.querySelector('.v3-stash-popover')).toBeNull();
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement).toBe(overflowTrigger);

      // Also verify barWidth === 600 boundary still renders running & edit shortcut keycaps
      await act(async () => root.unmount());
      mockBarWidth = 600;
      const root600 = createRoot(container);
      await act(async () => {
        root600.render(<Harness />);
      });
      expect(
        container.querySelector('button[aria-label="加入排队"] .v3-kbd'),
      ).not.toBeNull();
      expect(
        container.querySelector('button[aria-label="立即插队"] .v3-kbd'),
      ).not.toBeNull();
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="编辑第 1 条排队指令"]')!.click();
      });
      expect(
        container.querySelector('button[aria-label="保存修改并插队"] .v3-kbd'),
      ).not.toBeNull();

      await act(async () => root600.unmount());
    });

    it('keeps queue edit text and original draft attachments isolated across thread switches', async () => {
      mockViewport(1280, false);
      const taskA = makeTask('t_alpha', 'running');
      const taskB = makeTask('t_beta', 'review');
      const qA = { ...makeQueueItem('q_alpha_1', 1, '原排队指令 Alpha'), taskId: taskA.id, attachmentCount: 2 };
      const originalAttachment = textToAttachment('原草稿的附件');
      const draftChip: ComposerChipItem = {
        id: 'chip-app',
        kind: 'file',
        label: 'App.tsx',
        value: 'apps/web/src/App.tsx',
      };
      const onNotice = vi.fn();

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      let switchThread!: (next: 'a' | 'b') => void;

      function SwitchHarness() {
        const [active, setActive] = useState<'a' | 'b'>('a');
        const [prompt, setPrompt] = useState('不能丢失的未发草稿');
        const [chips, setChips] = useState<ComposerChipItem[]>([draftChip]);
        switchThread = setActive;
        const curTask = active === 'a' ? taskA : taskB;
        return (
          <Composer
            composerMode="task"
            threadKey={`task:${curTask.id}`}
            activeTask={curTask}
            activeTaskPriorHarnesses={[]}
            activeHost={MOCK_HOST}
            activeProjectId="prj_1"
            modelCatalogs={[]}
            currentHarness="codex"
            currentModel="gpt-5.4"
            currentEffort="high"
            currentPerm="auto_in_worktree"
            draftMode="worktree"
            onChangeDraftHarness={vi.fn()}
            onChangeModel={vi.fn()}
            onChangeEffort={vi.fn()}
            onChangePerm={vi.fn()}
            onChangeDraftMode={vi.fn()}
            prompt={prompt}
            onChangePrompt={setPrompt}
            chips={chips}
            onChangeChips={setChips}
            attachments={active === 'a' ? [originalAttachment] : []}
            onChangeAttachments={vi.fn()}
            queueItems={active === 'a' ? [qA] : []}
            onUpdateQueueItem={vi.fn(async () => {})}
            onDeleteQueueItem={vi.fn(async () => {})}
            onPromoteQueueItem={vi.fn(async () => {})}
            onResumeQueue={vi.fn(async () => {})}
            workspaceFiles={[]}
            recentTasks={[taskA, taskB]}
            busy={false}
            canCreateNew={true}
            onSubmit={vi.fn(async () => true)}
            onImmediateSwitchHarness={vi.fn(async () => {})}
            onInterrupt={vi.fn(async () => {})}
            onOpenDiff={vi.fn()}
            onOpenSwitchStrip={vi.fn()}
            onZoomImage={vi.fn()}
            onError={vi.fn()}
            onNotice={onNotice}
          />
        );
      }

      await act(async () => {
        root.render(<SwitchHarness />);
      });

      const input = () => container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input')!;
      input().setSelectionRange(1, 4, 'backward');
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="编辑第 1 条排队指令"]')!.click();
      });
      expect(input().value).toBe('原排队指令 Alpha');
      expect(container.textContent).toContain('已有 2 个附件');
      expect(container.querySelector('.cc-att-remove')).toBeNull();
      const setNativeValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      await act(async () => {
        setNativeValue.call(input(), '编辑时写入的文字');
        input().dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => switchThread('b'));
      expect(input().value).toBe('不能丢失的未发草稿');
      expect(loadQueueEditDraft('task:t_beta')).toBeNull();
      expect(loadQueueEditDraft('task:t_alpha')?.prompt).toBe('编辑时写入的文字');
      expect(listThreadStashes('task:t_alpha')).toHaveLength(0);

      await act(async () => switchThread('a'));
      expect(input().value).toBe('编辑时写入的文字');
      await act(async () => {
        input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(container.textContent).toContain('放弃本次修改？');
      await act(async () => {
        Array.from(container.querySelectorAll('button')).find((button) => button.textContent === '放弃修改')!.click();
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
      });
      expect(input().value).toBe('不能丢失的未发草稿');
      expect(container.querySelector('.cc-att-remove')).not.toBeNull();
      expect([input().selectionStart, input().selectionEnd, input().selectionDirection]).toEqual([1, 4, 'backward']);
      expect(loadQueueEditDraft('task:t_alpha')).toBeNull();
      persistQueueEditDraft('task:t_alpha', null);

      await act(async () => root.unmount());
    });

    it.each([
      { label: 'later text and reference change', newText: '最后一次修改', leavesQueue: false },
      { label: 'reference-only change', newText: '先提交的内容', leavesQueue: false },
      { label: 'item leaves the queue', newText: '离队前又补了两句', leavesQueue: true },
    ])('keeps a newer editor draft after an unconfirmed save with $label', async ({ newText, leavesQueue }) => {
      mockViewport(1280, false);
      const task = makeTask(`t_save_receipt_${leavesQueue ? 'left' : newText.length}`);
      const key = `task:${task.id}`;
      const other = makeTask('t_save_receipt_other');
      const oldRef: ComposerChipItem = { id: 'original-ref', kind: 'file', label: '排队原引用', value: 'queue.md' };
      const originalRef: ComposerChipItem = { id: 'draft-ref', kind: 'file', label: '原草稿引用', value: 'draft.md' };
      const attachment = textToAttachment('与队列修改无关的原附件');
      const item = { ...makeQueueItem('q_lost_save_receipt', 1, '队列原文'), taskId: task.id, chips: [oldRef] };
      let serverQueue: ThreadQueueItem[] = [item];
      let submittedChips: ComposerChipItem[] | undefined;
      const save = vi.fn(async (_itemId: string, prompt: string, chips?: ComposerChipItem[]) => {
        submittedChips = chips;
        serverQueue = [{ ...item, prompt, chips }];
        throw new ApiError(504, '储存成功后的回执丢失');
      });
      let move!: (ownThread: boolean) => void;
      let remount!: () => void;
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      function Harness() {
        const [own, setOwn] = useState(true);
        const [mount, setMount] = useState(0);
        const [rows, setRows] = useState<ThreadQueueItem[]>([item]);
        move = setOwn;
        remount = () => setMount((previous) => previous + 1);
        const activeTask = own ? task : other;
        return <Composer
          key={mount} composerMode="task" threadKey={`task:${activeTask.id}`}
          activeTask={activeTask} activeTaskPriorHarnesses={[]} activeHost={MOCK_HOST}
          activeProjectId="prj_1" modelCatalogs={[]} currentHarness="codex" currentModel="gpt-5.4"
          currentEffort="high" currentPerm="auto_in_worktree" draftMode="worktree"
          onChangeDraftHarness={vi.fn()} onChangeModel={vi.fn()} onChangeEffort={vi.fn()}
          onChangePerm={vi.fn()} onChangeDraftMode={vi.fn()}
          prompt={own ? '独立原草稿' : '另一个会话的草稿'} chips={own ? [originalRef] : []}
          attachments={own ? [attachment] : []} onChangePrompt={vi.fn()} onChangeChips={vi.fn()}
          onChangeAttachments={vi.fn()} queueItems={own ? rows : []}
          onRefreshQueue={async () => { setRows(serverQueue); return serverQueue; }}
          onUpdateQueueItem={save} onDeleteQueueItem={vi.fn()} onPromoteQueueItem={vi.fn()}
          onResumeQueue={vi.fn()} workspaceFiles={[]} recentTasks={[task, other]}
          busy={false} canCreateNew onSubmit={vi.fn()} onImmediateSwitchHarness={vi.fn()}
          onInterrupt={vi.fn()} onOpenDiff={vi.fn()} onOpenSwitchStrip={vi.fn()}
          onZoomImage={vi.fn()} onError={vi.fn()} onNotice={vi.fn()}
        />;
      }

      const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
      const textButton = (label: string) => Array.from(container.querySelectorAll('button')).find((node) => node.textContent?.trim() === label)!;
      const input = () => container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input')!;
      const write = async (value: string) => {
        const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
        await act(async () => {
          setValue.call(input(), value);
          input().dispatchEvent(new Event('input', { bubbles: true }));
        });
      };
      try {
        await act(async () => root.render(<Harness />));
        await act(async () => button('编辑第 1 条排队指令').click());
        await write('先提交的内容');
        await act(async () => button('保存排队指令修改').click());
        expect(submittedChips).toEqual([oldRef]);
        expect(serverQueue[0]?.prompt).toBe('先提交的内容');
        expect(input().readOnly).toBe(false);
        await write(newText);
        await act(async () => button('移除引用 排队原引用').click());
        if (leavesQueue) serverQueue = [];
        await act(async () => textButton('查询队列').click());
        expect(input().value).toBe(newText);
        expect(loadQueueEditDraft(key)).toMatchObject({
          prompt: newText, chips: [], pendingSave: undefined,
          ...(!leavesQueue ? { baseline: { prompt: '先提交的内容', chips: [oldRef] } } : {}),
        });
        expect(container.querySelector('.cc-att-remove')).toBeNull();
        expect(JSON.parse(sessionStorage.getItem(`cc_queue_edit:${key}`)!).prompt).toBe(newText);

        await act(async () => move(false));
        expect(input().value).toBe('另一个会话的草稿');
        await act(async () => move(true));
        expect(input().value).toBe(newText);
        await act(async () => remount());
        expect(input().value).toBe(newText);
        if (leavesQueue) {
          await act(async () => textButton('返回原草稿').click());
        } else {
          await act(async () => button('取消编辑排队消息').click());
          await act(async () => textButton('放弃修改').click());
        }
        expect(input().value).toBe('独立原草稿');
        expect(container.querySelector('.cc-att-remove')).not.toBeNull();
        expect(button('移除引用 原草稿引用')).not.toBeNull();
      } finally {
        await act(async () => root.unmount());
        persistQueueEditDraft(key, null);
        container.remove();
      }
    });

    it('renders OS-adaptive Ctrl+ shortcuts on Windows/Linux and exposes QuickPicker role="option" while clearing stale quickPickerFeedback on reopen', async () => {
      // Simulate Windows desktop first
      Object.defineProperty(window.navigator, 'userAgentData', {
        configurable: true,
        value: { platform: 'Windows' },
      });
      Object.defineProperty(window.navigator, 'platform', {
        configurable: true,
        value: 'Win32',
      });
      expect(formatShortcutForOs('⌘⏎')).toBe('Ctrl+Enter');
      expect(formatShortcutForOs('⌘⇧⏎')).toBe('Ctrl+Shift+Enter');
      expect(formatShortcutForOs('⌥↑')).toBe('Alt+↑');

      // Also verify Linux non-Apple platform
      Object.defineProperty(window.navigator, 'userAgentData', {
        configurable: true,
        value: { platform: 'Linux' },
      });
      Object.defineProperty(window.navigator, 'platform', {
        configurable: true,
        value: 'Linux x86_64',
      });
      expect(formatShortcutForOs('⌘S')).toBe('Ctrl+S');

      mockViewport(1280, false);
      HTMLElement.prototype.getBoundingClientRect = function () {
        return makeDomRect(80, 620, 700, 36);
      };

      const threadKey = 'task:t_win';
      pushThreadStash(threadKey, { prompt: 'Win 暂存', chips: [] });
      const task = makeTask('t_win', 'running');
      const q1 = makeQueueItem('q_w1', 1, '队列指令');

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      await act(async () => {
        root.render(
          <Composer
            composerMode="task"
            threadKey={threadKey}
            activeTask={task}
            activeTaskPriorHarnesses={[]}
            activeHost={MOCK_HOST}
            activeProjectId="prj_1"
            modelCatalogs={[]}
            currentHarness="codex"
            currentModel="gpt-5.4"
            currentEffort="high"
            currentPerm="auto_in_worktree"
            draftMode="worktree"
            onChangeDraftHarness={vi.fn()}
            onChangeModel={vi.fn()}
            onChangeEffort={vi.fn()}
            onChangePerm={vi.fn()}
            onChangeDraftMode={vi.fn()}
            prompt="Windows 测试消息"
            onChangePrompt={vi.fn()}
            chips={[]}
            onChangeChips={vi.fn()}
            attachments={[]}
            onChangeAttachments={vi.fn()}
            queueItems={[{ ...q1, taskId: task.id }]}
            onDeleteQueueItem={vi.fn(async () => {})}
            onPromoteQueueItem={vi.fn(async () => {})}
            onResumeQueue={vi.fn(async () => {})}
            workspaceFiles={[]}
            recentTasks={[task]}
            busy={false}
            canCreateNew={true}
            onSubmit={vi.fn(async () => true)}
            onImmediateSwitchHarness={vi.fn(async () => {})}
            onInterrupt={vi.fn(async () => {})}
            onOpenDiff={vi.fn()}
            onOpenSwitchStrip={vi.fn()}
            onZoomImage={vi.fn()}
            onError={vi.fn()}
            onNotice={vi.fn()}
          />,
        );
      });

      // Open "+ 工具" so its shortcut keycaps are also in DOM
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="更多发送选项"]')!.click();
      });

      const kbdTexts = Array.from(container.querySelectorAll('.v3-kbd')).map(
        (el) => el.textContent ?? '',
      );
      const composerDataKbds = [
        container.querySelector('button[aria-label="添加附件"]')?.getAttribute('data-kbd') ?? '',
        container.querySelector('button[aria-label^="查看暂存草稿栈"]')?.getAttribute('data-kbd') ?? '',
        container.querySelector('button[aria-label="加入排队"]')?.getAttribute('data-kbd') ?? '',
        container.querySelector('button[aria-label="立即插队"]')?.getAttribute('data-kbd') ?? '',
      ];
      const queueEditTitle =
        container.querySelector<HTMLButtonElement>('button[aria-label="编辑第 1 条排队指令"]')?.title ??
        '';
      const queueSteerTitle =
        container.querySelector<HTMLButtonElement>('button[aria-label="插队发送第 1 条"]')?.title ??
        '';
      const hintText = container.querySelector('.cc-composer-hint-strip')?.textContent ?? '';
      const combined = [
        ...kbdTexts,
        ...composerDataKbds,
        queueEditTitle,
        queueSteerTitle,
        hintText,
      ].join(' | ');
      expect(combined).toContain('Ctrl+Enter');
      expect(combined).toContain('Ctrl+Shift+Enter');
      expect(combined).toContain('Ctrl+S');
      expect(combined).toContain('Ctrl+Shift+D');
      expect(combined).toContain('Ctrl+V');
      expect(combined).toContain('Alt+↑');
      expect(combined).not.toContain('⌘');
      expect(combined).not.toContain('⌥');

      await act(async () => root.unmount());

      // Mobile QuickPicker: role="option" rows + stale quickPickerFeedback cleared on reopen
      mockViewport(375, true);
      vi.spyOn(skillsApi, 'list').mockResolvedValue({
        items: [{ trigger: '/tdd', name: 'tdd', description: 'TDD Skill', source: 'project_skill' }],
      });
      const refreshSpy = vi.spyOn(skillsApi, 'refresh').mockResolvedValue({
        items: [{ trigger: '/tdd', name: 'tdd', description: 'TDD Skill', source: 'project_skill' }],
      });

      const mobileRoot = createRoot(container);
      await act(async () => {
        mobileRoot.render(
          <Composer
            composerMode="task"
            threadKey="task:t_qp"
            activeTask={makeTask('t_qp', 'review')}
            activeTaskPriorHarnesses={[]}
            activeHost={MOCK_HOST}
            activeProjectId="prj_1"
            modelCatalogs={[]}
            currentHarness="codex"
            currentModel="gpt-5.4"
            currentEffort="high"
            currentPerm="auto_in_worktree"
            draftMode="worktree"
            onChangeDraftHarness={vi.fn()}
            onChangeModel={vi.fn()}
            onChangeEffort={vi.fn()}
            onChangePerm={vi.fn()}
            onChangeDraftMode={vi.fn()}
            prompt=""
            onChangePrompt={vi.fn()}
            chips={[]}
            onChangeChips={vi.fn()}
            attachments={[]}
            onChangeAttachments={vi.fn()}
            queueItems={[]}
            onDeleteQueueItem={vi.fn(async () => {})}
            onPromoteQueueItem={vi.fn(async () => {})}
            onResumeQueue={vi.fn(async () => {})}
            workspaceFiles={[]}
            recentTasks={[]}
            busy={false}
            canCreateNew={true}
            onSubmit={vi.fn(async () => true)}
            onImmediateSwitchHarness={vi.fn(async () => {})}
            onInterrupt={vi.fn(async () => {})}
            onOpenDiff={vi.fn()}
            onOpenSwitchStrip={vi.fn()}
            onZoomImage={vi.fn()}
            onError={vi.fn()}
            onNotice={vi.fn()}
          />,
        );
      });

      const openQuickBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="打开内置功能与技能面板"]',
      )!;
      await act(async () => {
        openQuickBtn.click();
      });

      const slashRows = Array.from(
        document.querySelectorAll<HTMLButtonElement>('.cc-quick-picker-sheet .cc-quick-picker-row'),
      );
      expect(slashRows.length).toBeGreaterThan(0);
      for (const row of slashRows) {
        expect(row.getAttribute('role')).toBe('option');
      }

      // Switch to "$ 技能" tab and verify its rows also carry role="option"
      const skillTab = Array.from(
        document.querySelectorAll<HTMLButtonElement>('.cc-quick-picker-sheet [role="tab"]'),
      ).find((b) => b.textContent?.includes('技能'))!;
      await act(async () => {
        skillTab.click();
      });
      const skillRows = Array.from(
        document.querySelectorAll<HTMLButtonElement>('.cc-quick-picker-sheet .cc-quick-picker-row'),
      );
      expect(skillRows.length).toBe(1);
      expect(skillRows[0]!.getAttribute('role')).toBe('option');

      // Trigger refresh -> feedback banner appears
      const refreshBtn = document.querySelector<HTMLButtonElement>(
        '.cc-quick-picker-sheet button[aria-label="刷新本地 Skills"]',
      )!;
      await act(async () => {
        refreshBtn.click();
        await Promise.resolve();
      });
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(
        document.querySelector('.cc-quick-picker-sheet [role="status"]')?.textContent,
      ).toContain('已刷新 1 项本地 Skills');

      // Close and reopen -> stale quickPickerFeedback MUST be cleared
      await act(async () => {
        document
          .querySelector<HTMLButtonElement>(
            '.cc-quick-picker-sheet button[aria-label="关闭技能与命令面板"]',
          )!
          .click();
      });
      expect(document.querySelector('.cc-quick-picker-sheet')).toBeNull();

      await act(async () => {
        openQuickBtn.click();
      });
      expect(document.querySelector('.cc-quick-picker-sheet [role="status"]')).toBeNull();
      expect(document.querySelector('.cc-quick-picker-sheet [role="alert"]')).toBeNull();

      await act(async () => mobileRoot.unmount());
    });

    it('applies mobile .cc-composer-bar state classes and traps Tab/Shift+Tab inside portaled mobile Stash sheet while disarming stashDeleteConfirm on close', async () => {
      mockViewport(375, true);

      class StubSpeechRecognition {
        lang = 'zh-CN';
        continuous = false;
        interimResults = false;
        onresult: (() => void) | null = null;
        onerror: (() => void) | null = null;
        onend: (() => void) | null = null;
        start() {}
        stop() {}
      }
      (window as unknown as { SpeechRecognition: unknown }).SpeechRecognition = StubSpeechRecognition;

      const threadKey = 'task:t_mob_bar';
      pushThreadStash(threadKey, { prompt: '移动端暂存 1', chips: [] });
      pushThreadStash(threadKey, { prompt: '移动端暂存 2', chips: [] });

      const task = makeTask('t_mob_bar', 'running');
      const q1 = makeQueueItem('q_m1', 1, '移动端排队任务 1');

      const outsideBtn = document.createElement('button');
      outsideBtn.id = 'bg-outside-btn';
      outsideBtn.textContent = 'Background Control';
      document.body.appendChild(outsideBtn);

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      let setPromptExternal!: (next: string) => void;

      function MobileHarness() {
        const [prompt, setPrompt] = useState('运行中的移动端草稿');
        const [chips, setChips] = useState<ComposerChipItem[]>([]);
        setPromptExternal = setPrompt;
        return (
          <Composer
            composerMode="task"
            threadKey={threadKey}
            activeTask={task}
            activeTaskPriorHarnesses={[]}
            activeHost={MOCK_HOST}
            activeProjectId="prj_1"
            modelCatalogs={[]}
            currentHarness="codex"
            currentModel="gpt-5.4"
            currentEffort="high"
            currentPerm="auto_in_worktree"
            draftMode="worktree"
            onChangeDraftHarness={vi.fn()}
            onChangeModel={vi.fn()}
            onChangeEffort={vi.fn()}
            onChangePerm={vi.fn()}
            onChangeDraftMode={vi.fn()}
            prompt={prompt}
            onChangePrompt={setPrompt}
            chips={chips}
            onChangeChips={setChips}
            attachments={[]}
            onChangeAttachments={vi.fn()}
            queueItems={[{ ...q1, taskId: task.id }]}
            onUpdateQueueItem={vi.fn(async () => {})}
            onDeleteQueueItem={vi.fn(async () => {})}
            onPromoteQueueItem={vi.fn(async () => {})}
            onResumeQueue={vi.fn(async () => {})}
            workspaceFiles={[]}
            recentTasks={[task]}
            busy={false}
            canCreateNew={true}
            onSubmit={vi.fn(async () => true)}
            onImmediateSwitchHarness={vi.fn(async () => {})}
            onInterrupt={vi.fn(async () => {})}
            onOpenDiff={vi.fn()}
            onOpenSwitchStrip={vi.fn()}
            onZoomImage={vi.fn()}
            onError={vi.fn()}
            onNotice={vi.fn()}
          />
        );
      }

      await act(async () => {
        root.render(<MobileHarness />);
      });

      const bar = () => container.querySelector<HTMLDivElement>('.cc-composer-bar:not(.cc-composer-parameters)')!;

      // 1. Running with draft -> .is-running-draft-bar
      expect(bar().classList.contains('is-running-draft-bar')).toBe(true);
      expect(bar().classList.contains('is-editing-queue-bar')).toBe(false);
      expect(bar().classList.contains('is-dictating-bar')).toBe(false);

      const quickCommands = bar().querySelector<HTMLButtonElement>(
        'button[aria-label="打开内置功能与技能面板"]',
      )!;
      expect(quickCommands).not.toBeNull();
      await act(async () => quickCommands.click());
      expect(document.querySelector('.cc-quick-picker-sheet')).not.toBeNull();
      expect(container.querySelector('textarea.cc-composer-input')?.getAttribute('placeholder'))
        .toBe('AI 运行中：输入后续指令…');
      expect(container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input')?.value)
        .toBe('运行中的移动端草稿');
      await act(async () => {
        document.querySelector<HTMLButtonElement>(
          '.cc-quick-picker-sheet button[aria-label="关闭技能与命令面板"]',
        )!.click();
      });

      // 2. Expand mobile collapsed QueueTray and edit item -> .is-editing-queue-bar
      await act(async () => {
        container.querySelector<HTMLButtonElement>('.v3-queue-collapse-summary')!.click();
      });
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="编辑第 1 条排队指令"]')!.click();
      });
      expect(bar().classList.contains('is-editing-queue-bar')).toBe(true);
      expect(bar().classList.contains('is-running-draft-bar')).toBe(false);

      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="取消编辑排队消息"]')!.click();
      });
      expect(bar().classList.contains('is-editing-queue-bar')).toBe(false);

      // 3. Start voice dictation via mobile control deck -> .is-dictating-bar
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="更多发送选项"]')!.click();
      });
      const voiceTile = Array.from(
        document.querySelectorAll<HTMLButtonElement>('.v5-composer-deck-sheet button'),
      ).find((b) => b.textContent?.includes('语音'))!;
      await act(async () => {
        voiceTile.click();
      });
      expect(bar().classList.contains('is-dictating-bar')).toBe(true);
      expect(container.querySelector('.cc-composer-state-pill.is-recording')).not.toBeNull();

      // Stop dictation
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="停止语音听写"]')!.click();
      });
      expect(bar().classList.contains('is-dictating-bar')).toBe(false);

      // 4. Clear draft & open portaled mobile Stash sheet (.v3-stash-popover.is-mobile-sheet)
      await act(async () => {
        setPromptExternal('');
      });
      const viewAllStashBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.v3-stash-pill button'),
      ).find((b) => b.textContent?.includes('全部 (2)'))!;
      await act(async () => {
        viewAllStashBtn.click();
      });
      await flushMicrotasksAndRaf();

      const mobileStashSheet = document.querySelector<HTMLDivElement>(
        '.v3-stash-popover.is-mobile-sheet',
      )!;
      expect(mobileStashSheet).not.toBeNull();
      expect(mobileStashSheet.parentElement).toBe(document.body);

      // Verify useModalFocus traps Tab / Shift+Tab strictly inside the mobile Stash sheet
      const sheetButtons = Array.from(
        mobileStashSheet.querySelectorAll<HTMLButtonElement>('button:not([disabled])'),
      );
      expect(sheetButtons.length).toBeGreaterThanOrEqual(4);
      const firstBtn = sheetButtons[0]!;
      const lastBtn = sheetButtons[sheetButtons.length - 1]!;

      // Initial focus landed inside sheet
      expect(mobileStashSheet.contains(document.activeElement)).toBe(true);

      // Tab at last button wraps to first button (never escapes to #bg-outside-btn)
      lastBtn.focus();
      const tabWrapEv = dispatchKey(lastBtn, 'Tab', { shiftKey: false });
      expect(tabWrapEv.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(firstBtn);
      expect(document.activeElement).not.toBe(outsideBtn);

      // Shift+Tab at first button wraps to last button
      firstBtn.focus();
      const shiftTabWrapEv = dispatchKey(firstBtn, 'Tab', { shiftKey: true });
      expect(shiftTabWrapEv.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(lastBtn);

      // Even if focus drifts to background DOM, Tab pulls it back into sheet
      outsideBtn.focus();
      const recoverTabEv = dispatchKey(outsideBtn, 'Tab', { shiftKey: false });
      expect(recoverTabEv.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(firstBtn);

      // Arm stashDeleteConfirm on row 1, close sheet, reopen -> must be disarmed
      const firstDelBtn = mobileStashSheet.querySelector<HTMLButtonElement>('.v3-stash-slot-del')!;
      await act(async () => {
        firstDelBtn.click();
      });
      expect(firstDelBtn.textContent).toContain('确认?');
      expect(firstDelBtn.classList.contains('v3-inline-confirm-danger')).toBe(true);

      await act(async () => {
        mobileStashSheet
          .querySelector<HTMLButtonElement>('button[aria-label="关闭暂存草稿栈"]')!
          .click();
      });
      expect(document.querySelector('.v3-stash-popover.is-mobile-sheet')).toBeNull();

      await act(async () => {
        Array.from(container.querySelectorAll<HTMLButtonElement>('.v3-stash-pill button'))
          .find((b) => b.textContent?.includes('全部 (2)'))!
          .click();
      });
      const reopenedDelBtn = document.querySelector<HTMLButtonElement>(
        '.v3-stash-popover.is-mobile-sheet .v3-stash-slot-del',
      )!;
      expect(reopenedDelBtn.textContent).not.toContain('确认?');
      expect(reopenedDelBtn.classList.contains('v3-inline-confirm-danger')).toBe(false);

      await act(async () => root.unmount());
    });
  });

  /* ── 2. QueueTray Touch Guard, IME 229 & Keyboard Reorder ── */
  describe('QueueTray touch scroll guard, IME 229 & keyboard reorder', () => {
    it('attaches touch scroll guard when expanding from mobile default collapsed bar', async () => {
      mockViewport(375, true);
      const parentTouchMoveSpy = vi.fn();
      const wrapper = document.createElement('div');
      wrapper.addEventListener('touchmove', parentTouchMoveSpy);
      document.body.appendChild(wrapper);
      const root = createRoot(wrapper);

      const items = [
        makeQueueItem('q1', 1, '队列第一条'),
        makeQueueItem('q2', 2, '队列第二条'),
      ];

      await act(async () => {
        root.render(
          <QueueTray
            items={items}
            busy={false}
            editingItemId={null}
            onEditInComposer={vi.fn()}
            onReorderIds={vi.fn(async () => {})}
            onMergeAll={vi.fn(async () => {})}
            onClearAll={vi.fn(async () => {})}
            onPromote={vi.fn(async () => {})}
            onDelete={vi.fn(async () => {})}
            onResume={vi.fn(async () => {})}
          />,
        );
      });

      // Default mobile state is collapsed bar; list is not mounted yet
      expect(wrapper.querySelector('.v3-queue-tray.is-collapsed-bar')).not.toBeNull();
      expect(wrapper.querySelector('.v3-queue-list')).toBeNull();

      // Expand -> .v3-queue-list mounts and attachTouchScrollGuard binds listeners
      await act(async () => {
        wrapper.querySelector<HTMLButtonElement>('.v3-queue-collapse-summary')!.click();
      });

      const listEl = wrapper.querySelector<HTMLDivElement>('.v3-queue-list')!;
      expect(listEl).not.toBeNull();

      // Overscroll boundary (non-scrollable container: scrollHeight === clientHeight) -> blocked & isolated
      Object.defineProperty(listEl, 'scrollHeight', { configurable: true, value: 120 });
      Object.defineProperty(listEl, 'clientHeight', { configurable: true, value: 120 });
      Object.defineProperty(listEl, 'scrollTop', { configurable: true, writable: true, value: 0 });

      const firstRow = listEl.querySelector('.v3-queue-row')!;
      dispatchTouch(firstRow, 'touchstart', 20, 100);
      const overscrollMove = dispatchTouch(firstRow, 'touchmove', 20, 140);
      expect(overscrollMove.defaultPrevented).toBe(true);
      expect(parentTouchMoveSpy).not.toHaveBeenCalled();

      // Scrollable list mid-scroll -> allows smooth inner vertical scroll, still stops propagation to parent
      Object.defineProperty(listEl, 'scrollHeight', { configurable: true, value: 400 });
      Object.defineProperty(listEl, 'clientHeight', { configurable: true, value: 120 });
      listEl.scrollTop = 60;

      dispatchTouch(firstRow, 'touchstart', 20, 140);
      const innerScrollMove = dispatchTouch(firstRow, 'touchmove', 20, 110);
      expect(innerScrollMove.defaultPrevented).toBe(false);
      expect(parentTouchMoveSpy).not.toHaveBeenCalled();

      await act(async () => root.unmount());
    });

    it('guards .v3-queue-text Enter/Space against IME 229 and isComposing', async () => {
      mockViewport(1280, false);
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      const longPrompt =
        '这是一条显著超过六十八个字符上限的长排队指令内容，用来严格验证点击或使用键盘 Enter 与 Space 键展开全文时的中文输入法合成期保护逻辑不会误触发展开或收起动作。';

      await act(async () => {
        root.render(
          <QueueTray
            items={[makeQueueItem('q_long', 1, longPrompt)]}
            busy={false}
            editingItemId={null}
            onEditInComposer={vi.fn()}
            onReorderIds={vi.fn(async () => {})}
            onMergeAll={vi.fn(async () => {})}
            onClearAll={vi.fn(async () => {})}
            onPromote={vi.fn(async () => {})}
            onDelete={vi.fn(async () => {})}
            onResume={vi.fn(async () => {})}
          />,
        );
      });

      const textEl = container.querySelector<HTMLSpanElement>('.v3-queue-text.is-expandable')!;
      expect(textEl).not.toBeNull();
      expect(textEl.getAttribute('aria-expanded')).toBe('false');

      // IME keyCode 229 & isComposing on Enter / Space must be ignored
      await act(async () => {
        dispatchKey(textEl, 'Enter', { keyCode: 229 });
        dispatchKey(textEl, 'Enter', { composing: true });
        dispatchKey(textEl, ' ', { keyCode: 229 });
        dispatchKey(textEl, ' ', { composing: true });
      });
      expect(textEl.getAttribute('aria-expanded')).toBe('false');
      expect(textEl.classList.contains('is-expanded')).toBe(false);

      // Non-IME Enter expands; non-IME Space collapses
      await act(async () => {
        dispatchKey(textEl, 'Enter');
      });
      expect(textEl.getAttribute('aria-expanded')).toBe('true');
      expect(textEl.classList.contains('is-expanded')).toBe(true);

      await act(async () => {
        dispatchKey(textEl, ' ');
      });
      expect(textEl.getAttribute('aria-expanded')).toBe('false');
      expect(textEl.classList.contains('is-expanded')).toBe(false);

      await act(async () => root.unmount());
    });

    it('supports desktop grip ArrowDown/ArrowUp & row Alt+Arrow reorder (IME-guarded), auto-expands past collapsed fold, and preserves grip focus via RAF', async () => {
      mockViewport(1280, false);
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      const initialItems = [
        makeQueueItem('q1', 1, '第 1 条任务'),
        makeQueueItem('q2', 2, '第 2 条任务'),
        makeQueueItem('q3', 3, '第 3 条任务'),
        makeQueueItem('q4', 4, '第 4 条任务'),
      ];
      const reorderSpy = vi.fn();

      function ControlledQueue() {
        const [items, setItems] = useState<ThreadQueueItem[]>(initialItems);
        return (
          <QueueTray
            items={items}
            busy={false}
            editingItemId={null}
            onEditInComposer={vi.fn()}
            onReorderIds={async (orderedIds) => {
              reorderSpy(orderedIds);
              setItems((prev) => {
                const byId = new Map(prev.map((x) => [x.id, x]));
                return orderedIds
                  .map((id, idx) => {
                    const hit = byId.get(id);
                    return hit ? { ...hit, position: idx + 1 } : null;
                  })
                  .filter((x): x is ThreadQueueItem => x !== null);
              });
            }}
            onMergeAll={vi.fn(async () => {})}
            onClearAll={vi.fn(async () => {})}
            onPromote={vi.fn(async () => {})}
            onDelete={vi.fn(async () => {})}
            onResume={vi.fn(async () => {})}
          />
        );
      }

      await act(async () => {
        root.render(<ControlledQueue />);
      });

      // Initially collapsed at threshold 3 -> 3 rows visible, 1 hidden
      expect(container.querySelectorAll('.v3-queue-row')).toHaveLength(3);
      expect(container.querySelector('.v3-queue-more-bar')?.textContent).toContain('还有 1 条');

      const getRow = (id: string) =>
        container.querySelector<HTMLDivElement>(`.v3-queue-row[data-queue-id="${id}"]`)!;
      const getGrip = (id: string) =>
        getRow(id).querySelector<HTMLButtonElement>('button.v3-queue-grip')!;

      // IME 229 & isComposing on grip ArrowDown and row Alt+ArrowDown must be ignored
      getGrip('q3').focus();
      await act(async () => {
        dispatchKey(getGrip('q3'), 'ArrowDown', { keyCode: 229 });
        dispatchKey(getGrip('q3'), 'ArrowDown', { composing: true });
        dispatchKey(getRow('q3'), 'ArrowDown', { altKey: true, keyCode: 229 });
        dispatchKey(getRow('q3'), 'ArrowDown', { altKey: true, composing: true });
      });
      expect(reorderSpy).not.toHaveBeenCalled();

      // Move last visible item q3 (index 2) down past collapsed fold (toIndex = 3 >= effectiveThreshold = 3)
      await act(async () => {
        dispatchKey(getGrip('q3'), 'ArrowDown');
      });
      await flushMicrotasksAndRaf();

      expect(reorderSpy).toHaveBeenLastCalledWith(['q1', 'q2', 'q4', 'q3']);
      // Auto-expanded to show all 4 rows
      expect(container.querySelectorAll('.v3-queue-row')).toHaveLength(4);
      expect(container.querySelector('.v3-queue-more-bar')?.textContent).toContain('收起队列');
      // Focus preserved on moved item's grip button via RAF
      expect(document.activeElement).toBe(getGrip('q3'));

      // Move q3 back up via grip ArrowUp -> focus stays on q3 grip
      await act(async () => {
        dispatchKey(getGrip('q3'), 'ArrowUp');
      });
      await flushMicrotasksAndRaf();
      expect(reorderSpy).toHaveBeenLastCalledWith(['q1', 'q2', 'q3', 'q4']);
      expect(document.activeElement).toBe(getGrip('q3'));

      // Row-level Alt+ArrowUp / Alt+ArrowDown also reorder & preserve grip focus
      await act(async () => {
        dispatchKey(getRow('q3'), 'ArrowUp', { altKey: true });
      });
      await flushMicrotasksAndRaf();
      expect(reorderSpy).toHaveBeenLastCalledWith(['q1', 'q3', 'q2', 'q4']);
      expect(document.activeElement).toBe(getGrip('q3'));

      await act(async () => {
        dispatchKey(getRow('q3'), 'ArrowDown', { altKey: true });
      });
      await flushMicrotasksAndRaf();
      expect(reorderSpy).toHaveBeenLastCalledWith(['q1', 'q2', 'q3', 'q4']);
      expect(document.activeElement).toBe(getGrip('q3'));

      await act(async () => root.unmount());
    });
  });

  /* ── 3. GoalHudPanel Mobile Containment, Error Recovery, ConfirmArm & Escape Isolation ── */
  describe('GoalHudPanel pointer focus, error recovery, two-step stop, Escape yield & chip guards', () => {
    it('skips objectiveRef.focus() on coarse-pointer mobile while focusing on desktop fine-pointer', () => {
      vi.useFakeTimers();

      // Coarse-pointer mobile (375px)
      mockViewport(375, true);
      const mobileContainer = document.createElement('div');
      document.body.appendChild(mobileContainer);
      const mobileRoot = createRoot(mobileContainer);

      act(() => {
        mobileRoot.render(
          <GoalHudPanel
            composerMode="new"
            taskGoal={null}
            draftGoal={{ ...DEFAULT_DRAFT_GOAL_STATE, enabled: true }}
            openConfigurator={true}
            onCloseConfigurator={vi.fn()}
            onChangeDraftGoal={vi.fn()}
          />,
        );
      });
      act(() => {
        vi.advanceTimersByTime(50);
      });
      const mobileTa = mobileContainer.querySelector<HTMLTextAreaElement>('textarea.v3-goal-textarea')!;
      expect(mobileTa).not.toBeNull();
      expect(document.activeElement).not.toBe(mobileTa);
      act(() => mobileRoot.unmount());
      mobileContainer.remove();

      // Fine-pointer desktop (1280px)
      mockViewport(1280, false);
      const desktopContainer = document.createElement('div');
      document.body.appendChild(desktopContainer);
      const desktopRoot = createRoot(desktopContainer);

      act(() => {
        desktopRoot.render(
          <GoalHudPanel
            composerMode="new"
            taskGoal={null}
            draftGoal={{ ...DEFAULT_DRAFT_GOAL_STATE, enabled: true }}
            openConfigurator={true}
            onCloseConfigurator={vi.fn()}
            onChangeDraftGoal={vi.fn()}
          />,
        );
      });
      act(() => {
        vi.advanceTimersByTime(50);
      });
      const desktopTa = desktopContainer.querySelector<HTMLTextAreaElement>('textarea.v3-goal-textarea')!;
      expect(desktopTa).not.toBeNull();
      expect(document.activeElement).toBe(desktopTa);
      act(() => desktopRoot.unmount());
    });

    it('catches runTaskAction rejections, rolls back failed criterion toggles, folds pending newAcText on Save, persists empty acceptanceCriteria: [], and keeps edits intact on Save failure', async () => {
      mockViewport(1280, false);
      const initialGoal = makeGoal();
      vi.spyOn(tasksApi, 'getGoal').mockResolvedValue({
        goal: initialGoal,
        suggestedVerifyCommands: ['pnpm typecheck', 'pnpm test'],
      });

      let shouldFail = true;
      const payloads: GoalActionPayload[] = [];
      const onGoalAction = vi.fn(async (payload: GoalActionPayload) => {
        payloads.push(payload);
        if (shouldFail) {
          throw new Error('网络超时，目标接口拒绝');
        }
      });

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      await act(async () => {
        root.render(
          <GoalHudPanel
            composerMode="task"
            taskId="t_goal_err"
            taskGoal={initialGoal}
            draftGoal={DEFAULT_DRAFT_GOAL_STATE}
            onChangeDraftGoal={vi.fn()}
            onGoalAction={onGoalAction}
          />,
        );
      });

      // Open drawer
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button.v3-goal-hud-toggle')!.click();
      });

      // 1. Optimistic checkbox toggle rolls back on rejection and shows dismissible inline error (role="alert")
      const firstCheckbox = () =>
        container.querySelector<HTMLInputElement>('.v3-goal-ac-item input[type="checkbox"]')!;
      expect(firstCheckbox().checked).toBe(false);
      await act(async () => {
        firstCheckbox().click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(firstCheckbox().checked).toBe(false);
      const inlineErr = container.querySelector<HTMLDivElement>('.v3-goal-inline-error[role="alert"]');
      expect(inlineErr).not.toBeNull();
      expect(inlineErr!.textContent).toContain('网络超时，目标接口拒绝');

      // Dismiss inline error cleanly
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('button[aria-label="关闭目标错误提示"]')!
          .click();
      });
      expect(container.querySelector('.v3-goal-inline-error')).toBeNull();

      // 2. Edit objective + type pending newAcText (without pressing Enter); Save rejection keeps drawer open & edits intact
      const objectiveTa = container.querySelector<HTMLTextAreaElement>('textarea.v3-goal-textarea')!;
      const acInput = container.querySelector<HTMLInputElement>('input.v3-goal-ac-input')!;
      await act(async () => {
        setNativeInputValue(objectiveTa, '修改后的目标总纲');
        setNativeInputValue(acInput, '未按回车自动折叠的验收项');
      });

      const findSaveBtn = () =>
        Array.from(container.querySelectorAll<HTMLButtonElement>('.v3-goal-editor-actions button')).find(
          (b) => b.textContent?.trim() === '保存契约',
        )!;

      await act(async () => {
        findSaveBtn().click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.querySelector('.v3-goal-hud-drawer')).not.toBeNull();
      expect(container.querySelector('.v3-goal-inline-error[role="alert"]')).not.toBeNull();
      expect(
        container.querySelector<HTMLTextAreaElement>('textarea.v3-goal-textarea')!.value,
      ).toBe('修改后的目标总纲');
      expect(
        container.querySelector<HTMLInputElement>('input.v3-goal-ac-input')!.value,
      ).toBe('未按回车自动折叠的验收项');

      // 3. Retry Save when succeeding -> folds pending newAcText into acceptanceCriteria and closes drawer
      shouldFail = false;
      await act(async () => {
        findSaveBtn().click();
        await Promise.resolve();
        await Promise.resolve();
      });
      const foldSavePayload = payloads[payloads.length - 1]!;
      expect(foldSavePayload.action).toBe('update');
      expect(foldSavePayload.objective).toBe('修改后的目标总纲');
      expect(foldSavePayload.acceptanceCriteria?.map((c) => c.title)).toEqual([
        '单测全部通过',
        '类型检查通过',
        '未按回车自动折叠的验收项',
      ]);
      expect(container.querySelector('.v3-goal-hud-drawer')).toBeNull();

      // 4. Clearing ALL criteria on an existing taskGoal persists explicit acceptanceCriteria: []
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button.v3-goal-hud-toggle')!.click();
      });
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="移除验收项 ac-1"]')!.click();
      });
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="移除验收项 ac-2"]')!.click();
      });
      expect(container.querySelectorAll('.v3-goal-ac-item')).toHaveLength(0);

      await act(async () => {
        findSaveBtn().click();
        await Promise.resolve();
        await Promise.resolve();
      });
      const clearCriteriaPayload = payloads[payloads.length - 1]!;
      expect(clearCriteriaPayload.action).toBe('update');
      expect('acceptanceCriteria' in clearCriteriaPayload).toBe(true);
      expect(clearCriteriaPayload.acceptanceCriteria).toEqual([]);

      await act(async () => root.unmount());
    });

    it('requires two-step useConfirmArm confirmation for 退出目标模式 on active and verifying goals', async () => {
      mockViewport(1280, false);
      vi.spyOn(tasksApi, 'getGoal').mockResolvedValue({ goal: null, suggestedVerifyCommands: [] });

      for (const status of ['active', 'verifying'] as const) {
        const onGoalAction = vi.fn(async () => {});
        const container = document.createElement('div');
        document.body.appendChild(container);
        const root = createRoot(container);

        await act(async () => {
          root.render(
            <GoalHudPanel
              composerMode="task"
              taskId={`t_stop_${status}`}
              taskGoal={makeGoal({ status })}
              draftGoal={DEFAULT_DRAFT_GOAL_STATE}
              onChangeDraftGoal={vi.fn()}
              onGoalAction={onGoalAction}
            />,
          );
        });

        const stopBtn = () =>
          container.querySelector<HTMLButtonElement>(
            'button[aria-label="退出目标模式"], button[aria-label="确认退出目标模式"]',
          )!;
        expect(stopBtn().getAttribute('aria-label')).toBe('退出目标模式');

        // First click arms confirmation without dispatching stop
        await act(async () => {
          stopBtn().click();
        });
        expect(onGoalAction).not.toHaveBeenCalled();
        expect(stopBtn().textContent).toContain('确认退出?');
        expect(stopBtn().getAttribute('aria-label')).toBe('确认退出目标模式');
        expect(stopBtn().classList.contains('v3-inline-confirm-danger')).toBe(true);

        // Second click executes { action: 'stop' }
        await act(async () => {
          stopBtn().click();
          await Promise.resolve();
        });
        expect(onGoalAction).toHaveBeenCalledTimes(1);
        expect(onGoalAction).toHaveBeenCalledWith({ action: 'stop' });

        await act(async () => root.unmount());
        container.remove();
      }
    });

    it('guards suggested commands & MAX_ITER_PRESETS chips with disabled + aria-pressed, and enforces capture-phase Escape focus restore, controlsDisabled lock, IME 229 ignore & upper modal/popover yield', async () => {
      mockViewport(1280, false);
      const goal = makeGoal({ verifyCommand: 'pnpm typecheck', maxIterations: 15 });
      vi.spyOn(tasksApi, 'getGoal').mockResolvedValue({
        goal,
        suggestedVerifyCommands: ['pnpm typecheck', 'pnpm test'],
      });

      let resolvePendingSave: (() => void) | null = null;
      const onGoalAction = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolvePendingSave = resolve;
          }),
      );
      const onCloseConfigurator = vi.fn();

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      const renderPanel = (busy: boolean) =>
        act(async () => {
          root.render(
            <GoalHudPanel
              composerMode="task"
              taskId="t_goal_esc"
              taskGoal={goal}
              draftGoal={DEFAULT_DRAFT_GOAL_STATE}
              busy={busy}
              onCloseConfigurator={onCloseConfigurator}
              onChangeDraftGoal={vi.fn()}
              onGoalAction={onGoalAction}
            />,
          );
          await Promise.resolve();
          await Promise.resolve();
        });

      await renderPanel(false);

      const toggleBtn = () => container.querySelector<HTMLButtonElement>('button.v3-goal-hud-toggle')!;
      await act(async () => {
        toggleBtn().click();
        await Promise.resolve();
        await Promise.resolve();
      });

      // Suggested command chips & MAX_ITER_PRESETS chips carry aria-pressed
      const suggestChips = () =>
        Array.from(
          container.querySelectorAll<HTMLButtonElement>('.v3-goal-suggest-chips .v3-goal-suggest-chip'),
        );
      const iterChips = () =>
        Array.from(
          container.querySelectorAll<HTMLButtonElement>('.v3-goal-iter-presets .v3-goal-suggest-chip'),
        );
      expect(suggestChips().map((b) => [b.textContent, b.getAttribute('aria-pressed')])).toEqual([
        ['pnpm typecheck', 'true'],
        ['pnpm test', 'false'],
      ]);
      expect(iterChips().map((b) => [b.textContent, b.getAttribute('aria-pressed')])).toEqual([
        ['10', 'false'],
        ['15', 'true'],
        ['25', 'false'],
        ['50', 'false'],
      ]);

      // Clicking chips toggles aria-pressed cleanly
      await act(async () => {
        suggestChips()[1]!.click();
        iterChips()[2]!.click();
      });
      expect(suggestChips()[1]!.getAttribute('aria-pressed')).toBe('true');
      expect(iterChips()[2]!.getAttribute('aria-pressed')).toBe('true');
      expect(iterChips()[1]!.getAttribute('aria-pressed')).toBe('false');

      // While busy=true: chips are disabled AND capture-phase Escape is locked (drawer remains open)
      await renderPanel(true);
      for (const chip of [...suggestChips(), ...iterChips()]) {
        expect(chip.disabled).toBe(true);
      }
      await act(async () => {
        dispatchKey(window, 'Escape');
      });
      expect(container.querySelector('.v3-goal-hud-drawer')).not.toBeNull();
      expect(onCloseConfigurator).not.toHaveBeenCalled();

      // While saving (async onGoalAction in flight): chips are disabled AND Escape is locked
      await renderPanel(false);
      const saveBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.v3-goal-editor-actions button'),
      ).find((b) => b.textContent?.trim() === '保存契约')!;
      await act(async () => {
        saveBtn.click();
      });
      expect(resolvePendingSave).not.toBeNull();
      for (const chip of [...suggestChips(), ...iterChips()]) {
        expect(chip.disabled).toBe(true);
      }
      await act(async () => {
        dispatchKey(window, 'Escape');
      });
      expect(container.querySelector('.v3-goal-hud-drawer')).not.toBeNull();

      // Finish pending save (which closes drawer), then re-open to test IME & upper overlay yield
      await act(async () => {
        resolvePendingSave!();
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        toggleBtn().click();
      });
      expect(container.querySelector('.v3-goal-hud-drawer')).not.toBeNull();

      // IME 229 & isComposing Escape must be ignored
      await act(async () => {
        dispatchKey(window, 'Escape', { keyCode: 229 });
        dispatchKey(window, 'Escape', { composing: true });
      });
      expect(container.querySelector('.v3-goal-hud-drawer')).not.toBeNull();

      // Upper modal ([aria-modal="true"] / .v3-modal-backdrop) -> Goal drawer YIELDS cleanly
      const modalBackdrop = document.createElement('div');
      modalBackdrop.className = 'v3-modal-backdrop';
      modalBackdrop.innerHTML = '<div role="dialog" aria-modal="true">Upper Modal</div>';
      document.body.appendChild(modalBackdrop);

      let yieldModalEv!: KeyboardEvent;
      await act(async () => {
        yieldModalEv = dispatchKey(window, 'Escape');
      });
      expect(container.querySelector('.v3-goal-hud-drawer')).not.toBeNull();
      expect(yieldModalEv.defaultPrevented).toBe(false);
      modalBackdrop.remove();

      // Dismissible popover (.v3-model-popover) -> Goal drawer YIELDS cleanly
      const upperPopover = document.createElement('div');
      upperPopover.className = 'v3-model-popover';
      document.body.appendChild(upperPopover);

      let yieldPopEv!: KeyboardEvent;
      await act(async () => {
        yieldPopEv = dispatchKey(window, 'Escape');
      });
      expect(container.querySelector('.v3-goal-hud-drawer')).not.toBeNull();
      expect(yieldPopEv.defaultPrevented).toBe(false);
      upperPopover.remove();

      // Clean Escape with no upper overlays closes drawer & restores focus to toggleBtnRef
      onCloseConfigurator.mockClear();
      await act(async () => {
        dispatchKey(window, 'Escape');
      });
      expect(container.querySelector('.v3-goal-hud-drawer')).toBeNull();
      expect(onCloseConfigurator).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(toggleBtn());

      await act(async () => root.unmount());
    });
  });

  /* ── 4. 6-Theme & Dharma Stacking-Context CSS Checks ── */
  describe('6-Theme semantic CSS tokens & Dharma stacking-context invariants', () => {
    const themeCss = fs
      .readFileSync(path.resolve(__dirname, '../../../styles/theme.css'), 'utf8')
      .replace(/\r\n/g, '\n');
    const dharmaCss = fs
      .readFileSync(path.resolve(__dirname, '../../../styles/dharma-light.css'), 'utf8')
      .replace(/\r\n/g, '\n');

    it('contains zero undefined var(--warn / --ok / --err / --ink-muted tokens in theme.css', () => {
      expect(themeCss).not.toMatch(/var\(--warn\b/);
      expect(themeCss).not.toMatch(/var\(--ok\b/);
      expect(themeCss).not.toMatch(/var\(--err\b/);
      expect(themeCss).not.toMatch(/var\(--ink-muted\b/);
    });

    it('uses semantic red tokens with zero hardcoded rgba(164, 59, 46 in composer error/danger/recording rules', () => {
      const targetSelectors = [
        '.cc-composer-feedback-strip.is-error',
        '.v5-composer-icon-cta.danger',
        '.cc-composer-state-pill.is-recording',
        '.v3-mic-btn.recording',
      ];
      for (const sel of targetSelectors) {
        const block = extractCssRuleBlock(themeCss, sel);
        expect(block, `Missing CSS block for ${sel}`).toBeTruthy();
        expect(block).not.toMatch(/rgba\(\s*164\s*,\s*59\s*,\s*46/);
        expect(block).toContain('var(--redwash)');
        expect(block).toContain('var(--redline)');
        expect(block).toContain('var(--red)');
      }
    });

    it('clamps .v3-goal-hud-drawer scroll containment, keyboard height, and 36px touch target on .v3-goal-ac-del', () => {
      const drawerBlock = extractCssRuleBlock(themeCss, '.v3-goal-hud-drawer');
      expect(drawerBlock).toContain('max-height:');
      expect(drawerBlock).toContain('overflow-y: auto');
      expect(drawerBlock).toContain('overscroll-behavior: contain');

      const kbDrawerBlock = extractCssRuleBlock(themeCss, "html[data-kb-open='1'] .v3-goal-hud-drawer");
      expect(kbDrawerBlock).toContain('max-height:');

      expect(themeCss).toMatch(
        /@media\s*\(hover:\s*none\),\s*\(pointer:\s*coarse\)\s*\{\s*\.v3-goal-ac-del\s*\{[^}]*min-width:\s*36px;[^}]*min-height:\s*36px;[^}]*width:\s*36px;[^}]*height:\s*36px;/m,
      );
    });

    it('elevates Dharma .v3-composer-area:has(.is-fixed-clamped) to z-index: 128 and retreats wooden-fish when .v3-stash-popover is open', () => {
      expect(dharmaCss).toMatch(
        /\.v3-composer-area:has\(\.is-fixed-clamped\)\s*\{\s*z-index:\s*128;\s*\}/m,
      );
      expect(dharmaCss).toMatch(
        /\.cc-ide-workspace:has\([\s\S]*?\.v3-stash-popover[\s\S]*?\)\s*\.dharma-muyu-root\s*\{[\s\S]*?pointer-events:\s*none\s*!important;/m,
      );
    });
  });
});
