// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  skillsApi,
  tasksApi,
  type ComposerChipItem,
  type HostItem,
  type ThreadQueueItem,
} from '../../lib/api';
import {
  clearThreadStash,
  Composer,
  getUtf8ByteLength,
  loadThreadStash,
  PASTE_ATTACHMENT_BYTE_THRESHOLD,
  resolveSubmitDispatchMode,
  saveThreadStash,
  shouldConvertPasteToAttachment,
  textToAttachment,
  type ComposerAttachment,
} from './Composer';
import { listThreadStashes, pushThreadStash } from './composer/stashStore';

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem(k: string) {
      return store.get(k) ?? null;
    },
    setItem(k: string, v: string) {
      store.set(k, v);
    },
    removeItem(k: string) {
      store.delete(k);
    },
    clear() {
      store.clear();
    },
  };
}

describe('M3 Composer helpers: >=32KiB paste attachment, Cmd+S stash & Queue/Steer dispatch mode', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
  });

  it('converts >=32 KiB UTF-8 pasted text into a .txt attachment while keeping smaller text inline', () => {
    const smallText = 'hello world '.repeat(200);
    expect(getUtf8ByteLength(smallText)).toBeLessThan(PASTE_ATTACHMENT_BYTE_THRESHOLD);
    expect(shouldConvertPasteToAttachment(smallText)).toBe(false);

    // Multi-byte UTF-8 text just above 32 KiB (Chinese char = 3 UTF-8 bytes)
    const bigChineseText = '测试超长日志粘贴'.repeat(1500);
    const bytes = getUtf8ByteLength(bigChineseText);
    expect(bytes).toBeGreaterThanOrEqual(PASTE_ATTACHMENT_BYTE_THRESHOLD);
    expect(shouldConvertPasteToAttachment(bigChineseText)).toBe(true);

    const att = textToAttachment(bigChineseText);
    expect(att.mimeType).toBe('text/plain');
    expect(att.size).toBe(bytes);
    expect(att.name).toMatch(/^pasted-text-\d+\.\dKB\.txt$/);
    expect(att.dataBase64.length).toBeGreaterThan(1000);
    // Verify round-trip UTF-8 decode from base64
    const decoded = Buffer.from(att.dataBase64, 'base64').toString('utf8');
    expect(decoded).toBe(bigChineseText);
  });

  it('round-trips Cmd+S draft stash with prompt and structured chips', () => {
    const key = 'task:tsk_123';
    expect(loadThreadStash(key)).toBeNull();

    saveThreadStash(key, {
      prompt: 'Check diff before deploy',
      chips: [
        { id: 'c1', kind: 'file', label: 'Composer.tsx', value: 'apps/web/src/features/workbench/Composer.tsx' },
        { id: 'c2', kind: 'quote', label: 'Quote', value: 'Ensure zero horizontal overflow' },
      ],
    });

    const loaded = loadThreadStash(key);
    expect(loaded).not.toBeNull();
    expect(loaded?.prompt).toBe('Check diff before deploy');
    expect(loaded?.chips).toHaveLength(2);
    expect(loaded?.chips[0]?.value).toBe('apps/web/src/features/workbench/Composer.tsx');

    clearThreadStash(key);
    expect(loadThreadStash(key)).toBeNull();
  });

  it('resolves running Enter -> queue, running Mod+Enter -> steer, and idle/cross-harness -> auto', () => {
    expect(
      resolveSubmitDispatchMode({
        composerMode: 'task',
        isRunning: false,
        isModEnter: false,
        pendingCrossHarness: false,
      }),
    ).toBe('auto');

    expect(
      resolveSubmitDispatchMode({
        composerMode: 'task',
        isRunning: true,
        isModEnter: false,
        pendingCrossHarness: false,
      }),
    ).toBe('queue');

    expect(
      resolveSubmitDispatchMode({
        composerMode: 'task',
        isRunning: true,
        isModEnter: true,
        pendingCrossHarness: false,
      }),
    ).toBe('steer');

    expect(
      resolveSubmitDispatchMode({
        composerMode: 'task',
        isRunning: true,
        isModEnter: false,
        pendingCrossHarness: true,
      }),
    ).toBe('auto');

    expect(
      resolveSubmitDispatchMode({
        composerMode: 'new',
        isRunning: true,
        isModEnter: true,
        pendingCrossHarness: false,
      }),
    ).toBe('auto');

    // Configurable runningEnterMode = 'steer' swaps plain Enter and Mod+Enter cleanly
    expect(
      resolveSubmitDispatchMode({
        composerMode: 'task',
        isRunning: true,
        isModEnter: false,
        pendingCrossHarness: false,
        runningEnterMode: 'steer',
      }),
    ).toBe('steer');

    expect(
      resolveSubmitDispatchMode({
        composerMode: 'task',
        isRunning: true,
        isModEnter: true,
        pendingCrossHarness: false,
        runningEnterMode: 'steer',
      }),
    ).toBe('queue');
  });
});

const MOCK_HOST: HostItem = {
  id: 'h_test',
  name: 'DEV-HOST',
  os: 'darwin',
  arch: 'arm64',
  version: '0.4.19',
  capabilities: [],
  online: true,
  lastSeenAt: '2026-12-26T00:00:00.000Z',
  lastAckSeq: 1,
  metrics: {},
  clis: [{ kind: 'codex', installed: true, version: '0.171.0' }],
  cloneRoot: '~/githome',
  revokedAt: null,
  createdAt: '2026-12-26T00:00:00.000Z',
};

function mockViewport(width: number, coarse: boolean) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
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
  window.dispatchEvent(new Event('resize'));
}

describe('S-1.2.1 Composer DOM: live textareaRef sync, atomic stash swap under quota failure, tombstone empty guard & IME 229', () => {
  const origInnerWidth = window.innerWidth;
  const origMatchMedia = window.matchMedia;
  const mountedRoots: Root[] = [];

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    vi.spyOn(skillsApi, 'list').mockResolvedValue({ items: [] });
  });

  afterEach(() => {
    vi.useRealTimers();
    while (mountedRoots.length > 0) {
      const r = mountedRoots.pop()!;
      act(() => {
        r.unmount();
      });
    }
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: origInnerWidth,
    });
    window.matchMedia = origMatchMedia;
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  async function mountHarness(
    initialThreadKey: string,
    initialPrompt = '',
    overrides?: {
      activeHost?: HostItem;
      initialChips?: ComposerChipItem[];
      initialAttachments?: ComposerAttachment[];
      queueItems?: ThreadQueueItem[];
      workspaceFiles?: string[];
      onSubmitImpl?: () => Promise<boolean | void>;
    },
  ) {
    let latestPrompt = initialPrompt;
    let latestChips: ComposerChipItem[] = overrides?.initialChips ?? [];
    let latestAttachments: ComposerAttachment[] = overrides?.initialAttachments ?? [];
    let extSetState: ((patch: {
      threadKey?: string;
      prompt?: string;
      chips?: ComposerChipItem[];
      attachments?: ComposerAttachment[];
    }) => void) | null = null;
    const notices: Array<string | null> = [];
    const errors: Array<string | null> = [];
    const onSubmit = vi.fn(overrides?.onSubmitImpl ?? (async () => true));

    function HarnessHost() {
      const [state, setState] = useState<{
        threadKey: string;
        prompt: string;
        chips: ComposerChipItem[];
        attachments: ComposerAttachment[];
      }>({
        threadKey: initialThreadKey,
        prompt: initialPrompt,
        chips: overrides?.initialChips ?? [],
        attachments: overrides?.initialAttachments ?? [],
      });
      latestPrompt = state.prompt;
      latestChips = state.chips;
      latestAttachments = state.attachments;
      extSetState = (patch) => {
        setState((prev) => ({
          threadKey: patch.threadKey !== undefined ? patch.threadKey : prev.threadKey,
          prompt: patch.prompt !== undefined ? patch.prompt : prev.prompt,
          chips: patch.chips !== undefined ? patch.chips : prev.chips,
          attachments: patch.attachments !== undefined ? patch.attachments : prev.attachments,
        }));
      };
      return createElement(Composer, {
        composerMode: 'task',
        threadKey: state.threadKey,
        activeTask: {
          id: 't_121',
          projectId: 'p1',
          hostId: 'h_test',
          title: 'S-1.2.1 Task',
          description: '',
          status: 'review',
          mode: 'worktree',
          branchName: 'main',
          worktreePath: '/tmp/wt',
          baseBranch: 'main',
          harness: 'codex',
          model: 'gpt-5',
          effort: 'high',
          permissionLevel: 'auto_in_worktree',
          queueOrder: 0,
          queuedOffline: false,
          lifecycleState: 'active',
          createdAt: '2026-12-26T00:00:00.000Z',
          updatedAt: '2026-12-26T00:00:00.000Z',
        },
        activeTaskPriorHarnesses: [],
        activeHost: overrides?.activeHost ?? MOCK_HOST,
        activeProjectId: 'p1',
        modelCatalogs: [],
        currentHarness: 'codex',
        currentModel: 'gpt-5',
        currentEffort: 'high',
        currentPerm: 'auto_in_worktree',
        draftMode: 'worktree',
        onChangeDraftHarness: vi.fn(),
        onChangeModel: vi.fn(),
        onChangeEffort: vi.fn(),
        onChangePerm: vi.fn(),
        onChangeDraftMode: vi.fn(),
        prompt: state.prompt,
        onChangePrompt: (next) => {
          setState((prev) => {
            const nextPrompt = typeof next === 'function' ? next(prev.prompt) : next;
            latestPrompt = nextPrompt;
            return { ...prev, prompt: nextPrompt };
          });
        },
        chips: state.chips,
        onChangeChips: (next) => {
          setState((prev) => {
            const nextChips = typeof next === 'function' ? next(prev.chips) : next;
            latestChips = nextChips;
            return { ...prev, chips: nextChips };
          });
        },
        attachments: state.attachments,
        onChangeAttachments: (next) => {
          setState((prev) => {
            const nextAttachments = typeof next === 'function' ? next(prev.attachments) : next;
            latestAttachments = nextAttachments;
            return { ...prev, attachments: nextAttachments };
          });
        },
        queueItems: overrides?.queueItems ?? [],
        onUpdateQueueItem: vi.fn(async () => {}),
        onDeleteQueueItem: vi.fn(async () => {}),
        onPromoteQueueItem: vi.fn(async () => {}),
        onResumeQueue: vi.fn(async () => {}),
        workspaceFiles: overrides?.workspaceFiles ?? [],
        recentTasks: [],
        busy: false,
        canCreateNew: true,
        onSubmit,
        onImmediateSwitchHarness: vi.fn(async () => {}),
        onInterrupt: vi.fn(async () => {}),
        onOpenDiff: vi.fn(),
        onOpenSwitchStrip: vi.fn(),
        onZoomImage: vi.fn(),
        onError: (m) => errors.push(m),
        onNotice: (m) => notices.push(m),
      });
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mountedRoots.push(root);

    await act(async () => {
      root.render(createElement(HarnessHost));
    });

    return {
      container,
      root,
      notices,
      errors,
      onSubmit,
      getPrompt: () => latestPrompt,
      getChips: () => latestChips,
      getAttachments: () => latestAttachments,
      setStateAndRender: async (patch: {
        threadKey?: string;
        prompt?: string;
        chips?: ComposerChipItem[];
        attachments?: ComposerAttachment[];
      }) => {
        await act(async () => {
          extSetState?.(patch);
        });
      },
    };
  }

  it('syncs live textareaRef DOM text on Cmd+S & 320px mobile stash tile, swaps atomically under QuotaExceededError, and prevents ghost .v3-stash-pill on removeItem failure', async () => {
    // 1. Desktop: empty input & no stash renders zero .v3-stash-pill ghost strip
    mockViewport(1280, false);
    const key = 'task:t_dom_121';
    const h = await mountHarness(key, '');
    expect(h.container.querySelector('.v3-stash-pill')).toBeNull();

    // Mutate textarea.value directly (simulating unflushed IME/DOM text before parent prompt prop re-render)
    const textarea = h.container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input')!;
    textarea.value = '桌面实时DOM未发原稿';

    // Press Cmd+S -> must read live textareaRef.current.value, stash it, and clear textarea DOM value
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(textarea.value).toBe('');
    expect(h.getPrompt()).toBe('');
    expect(listThreadStashes(key).map((s) => s.prompt)).toEqual(['桌面实时DOM未发原稿']);
    expect(h.container.querySelector('.v3-stash-pill')?.textContent).toContain('桌面实时DOM未发原稿');

    // 2. 320px Mobile viewport: live textareaRef DOM text + QuotaExceededError during stash tile & slot swap
    await act(async () => {
      mockViewport(320, true);
    });
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });

    // Put live unsent text in DOM textarea without firing React onChange first, open '+' deck and tap '草稿' tile
    textarea.value = '320px移动端实时草稿B';
    const plusBtn = h.container.querySelector<HTMLButtonElement>('button[aria-label="更多发送选项"]')!;
    await act(async () => {
      plusBtn.click();
    });
    const draftTile = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.v5-cc-tile')).find((b) =>
      b.textContent?.includes('草稿'),
    )!;
    expect(draftTile).toBeTruthy();
    await act(async () => {
      draftTile.click();
    });
    expect(textarea.value).toBe('');
    expect(listThreadStashes(key).map((s) => s.prompt)).toEqual([
      '320px移动端实时草稿B',
      '桌面实时DOM未发原稿',
    ]);
    expect(h.notices.some((n) => n?.includes('会话内存'))).toBe(true);

    // Now type a third live draft into DOM textarea while localStorage STILL throws QuotaExceededError,
    // open mobile stash sheet and tap '桌面实时DOM未发原稿' -> must atomically swap without losing '互换前未发新稿C'!
    await h.setStateAndRender({ prompt: '父组件旧值' });
    textarea.value = '互换前未发新稿C';
    await act(async () => {
      plusBtn.click();
    });
    const viewStashBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('查看暂存'),
    )!;
    expect(viewStashBtn).toBeTruthy();
    await act(async () => {
      viewStashBtn.click();
    });
    const targetSlotBtn = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('.v3-stash-popover-list .v3-stash-slot-main'),
    ).find((b) => b.textContent?.includes('桌面实时DOM未发原稿'))!;
    expect(targetSlotBtn).toBeTruthy();
    await act(async () => {
      targetSlotBtn.click();
    });

    expect(h.getPrompt()).toBe('桌面实时DOM未发原稿');
    expect(textarea.value).toBe('桌面实时DOM未发原稿');
    expect(listThreadStashes(key).map((s) => s.prompt)).toEqual([
      '互换前未发新稿C',
      '320px移动端实时草稿B',
    ]);

    // 3. Tombstone guard on .v3-stash-pill clear when removeItem throws: pill must vanish and stay gone across thread switch
    vi.restoreAllMocks();
    vi.spyOn(skillsApi, 'list').mockResolvedValue({ items: [] });
    const cleanKey = 'task:t_clear_tombstone';
    pushThreadStash(cleanKey, { prompt: '待清空旧暂存', chips: [] });
    await h.setStateAndRender({ threadKey: cleanKey, prompt: '' });
    expect(h.container.querySelector('.v3-stash-pill')).not.toBeNull();

    vi.spyOn(localStorage, 'removeItem').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError');
    });
    const clearPillBtn = Array.from(
      h.container.querySelectorAll<HTMLButtonElement>('.v3-stash-pill button'),
    ).find((b) => b.textContent?.includes('清空'))!;
    // Two-step confirm arm -> click 1 arms, click 2 executes clear
    await act(async () => {
      clearPillBtn.click();
    });
    await act(async () => {
      clearPillBtn.click();
    });
    expect(h.container.querySelector('.v3-stash-pill')).toBeNull();
    expect(
      h.notices.some((n) => n?.includes('本地存储写入受限，已在当前会话内存中清空暂存草稿')),
    ).toBe(true);

    // Switch to another thread and switch back -> tombstone must block old localStorage stash from resurrecting
    await h.setStateAndRender({ threadKey: 'task:other_thread', prompt: '' });
    await h.setStateAndRender({ threadKey: cleanKey, prompt: '' });
    expect(h.container.querySelector('.v3-stash-pill')).toBeNull();
  });

  it('degrades Cmd+S restore and re-stash to session memory under QuotaExceededError with non-blocking notice and zero draft loss', async () => {
    mockViewport(1280, false);
    const key = 'task:t_quota_cmd_s_121';
    pushThreadStash(key, { prompt: '旧稿A', chips: [] });
    pushThreadStash(key, { prompt: '最新稿B', chips: [] });

    const h = await mountHarness(key, '');
    expect(h.container.querySelector('.v3-stash-pill')?.textContent).toContain('最新稿B');

    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });
    const textarea = h.container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input')!;
    const pressCmdS = async () => {
      await act(async () => {
        textarea.dispatchEvent(
          new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true }),
        );
      });
    };

    // Restore latest under quota outage: restores 最新稿B, keeps 旧稿A in session memory, warns non-blockingly
    await pressCmdS();
    expect(h.getPrompt()).toBe('最新稿B');
    expect(textarea.value).toBe('最新稿B');
    expect(h.errors).toEqual([]);
    expect(h.notices.some((n) => n?.includes('本地存储写入受限'))).toBe(true);
    expect(listThreadStashes(key).map((s) => s.prompt)).toEqual(['旧稿A']);
    expect(h.container.querySelector('.v5-stash-count')?.textContent).toBe('1');

    // Re-stash under ongoing quota outage: both drafts stay in memory, input clears, pill shows 2
    await pressCmdS();
    expect(h.getPrompt()).toBe('');
    expect(textarea.value).toBe('');
    expect(h.errors).toEqual([]);
    expect(listThreadStashes(key).map((s) => s.prompt)).toEqual(['最新稿B', '旧稿A']);
    expect(h.container.querySelector('.v3-stash-pill')?.textContent).toContain('已暂存 2 条');

    // Restore latest again under quota outage: still zero-loss
    await pressCmdS();
    expect(h.getPrompt()).toBe('最新稿B');
    expect(listThreadStashes(key).map((s) => s.prompt)).toEqual(['旧稿A']);
  });

  it('guards Enter, Escape, and Cmd+S during IME composition (isComposing / keyCode 229 / Safari 50ms window) and never clears input when stash cannot save', async () => {
    mockViewport(1280, false);
    const h = await mountHarness('task:t_ime_121', '正在输入中文候选词');
    const textarea = h.container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input')!;

    // 1. keyCode === 229 Enter & Cmd+S must NOT submit or stash
    await act(async () => {
      const enter229 = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      Object.defineProperty(enter229, 'keyCode', { value: 229 });
      textarea.dispatchEvent(enter229);

      const stash229 = new KeyboardEvent('keydown', {
        key: 's',
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(stash229, 'keyCode', { value: 229 });
      textarea.dispatchEvent(stash229);
    });
    expect(h.onSubmit).not.toHaveBeenCalled();
    expect(listThreadStashes('task:t_ime_121')).toHaveLength(0);
    expect(h.getPrompt()).toBe('正在输入中文候选词');

    // 2. compositionstart -> Enter (isComposing) -> compositionend -> immediate Enter within 50ms Safari burst must NOT submit
    await act(async () => {
      textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }),
      );
      textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      // Immediate post-compositionend Enter (< 50ms)
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(h.onSubmit).not.toHaveBeenCalled();
    expect(h.getPrompt()).toBe('正在输入中文候选词');

    // 3. Unsaveable stash (empty threadKey = '') must NEVER clear current input or emit fake stash notice
    await h.setStateAndRender({ threadKey: '', prompt: '绝不能被误清空的草稿' });
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(h.getPrompt()).toBe('绝不能被误清空的草稿');
    expect(textarea.value).toBe('绝不能被误清空的草稿');
    expect(h.errors.some((e) => e?.includes('保留在输入框中'))).toBe(true);
  });

  it('covers 7-state submit lock & failed-send draft/attachment retention, fake-timer Safari 50ms post-IME & 3.5s confirm disarm, 375px offline banner, and S-1.2.2/S-1.2.3 guardrails', async () => {
    vi.useFakeTimers();
    vi.spyOn(tasksApi, 'searchFiles').mockResolvedValue({ items: [] });
    mockViewport(375, true);

    const key = 'task:t_7state_121';
    pushThreadStash(key, { prompt: '预先暂存的方案A', chips: [] });

    let rejectPendingSubmit: ((err: Error) => void) | null = null;
    let submitCallCount = 0;
    const sampleAttachment: ComposerAttachment = {
      id: 'att_7s_1',
      name: 'diag.txt',
      mimeType: 'text/plain',
      size: 128,
      dataBase64: 'ZGlhZw==',
    };
    const sampleChip: ComposerChipItem = {
      id: 'chip_7s_1',
      kind: 'file',
      label: 'Composer.tsx',
      value: 'apps/web/src/features/workbench/Composer.tsx',
    };

    const h = await mountHarness(key, '', {
      activeHost: { ...MOCK_HOST, online: false },
      initialAttachments: [sampleAttachment],
      workspaceFiles: ['apps/web/src/App.tsx'],
      queueItems: [
        {
          id: 'q_guard_1',
          taskId: 't_121',
          prompt: '排队中的待执行指令',
          status: 'queued',
          position: 1,
          createdAt: '2026-12-26T00:00:00.000Z',
        },
      ],
      onSubmitImpl: () => {
        submitCallCount += 1;
        if (submitCallCount === 1) {
          return new Promise<boolean>((_resolve, reject) => {
            rejectPendingSubmit = reject;
          });
        }
        return Promise.resolve(true);
      },
    });

    // 1. Offline/Queued (375px mobile): shows offline queue status banner & stash pill with two-step 3.5s fake-timer auto-disarm
    expect(h.container.querySelector('.cc-composer-feedback-strip.is-warn')?.textContent).toContain(
      '暂存离线队列',
    );
    const clearStashBtn = Array.from(
      h.container.querySelectorAll<HTMLButtonElement>('.v3-stash-pill button'),
    ).find((b) => b.textContent?.includes('清空'))!;
    expect(clearStashBtn).toBeTruthy();
    await act(async () => {
      clearStashBtn.click();
    });
    expect(clearStashBtn.textContent).toContain('确认清空');
    await act(async () => {
      vi.advanceTimersByTime(3600);
    });
    expect(clearStashBtn.textContent).toBe('清空');
    expect(listThreadStashes(key)).toHaveLength(1);

    // 2. Switch to desktop fine-pointer to test Loading lock, Error-Recoverable rollback, Fake-Timer 50ms post-IME window, and S-1.2.2/S-1.2.3
    await act(async () => {
      mockViewport(1280, false);
    });
    await h.setStateAndRender({
      chips: [sampleChip],
    });
    const textarea = h.container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input')!;
    await act(async () => {
      const nativeValueSetter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      nativeValueSetter?.call(textarea, '请检查@App');
      textarea.setSelectionRange('请检查@App'.length, '请检查@App'.length);
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // S-1.2.2 guardrail: @ trigger opens completion popover; IME Escape is ignored; clean Escape dismisses ONLY popover while preserving draft
    expect(
      h.container.querySelector('.cc-composer-popover[aria-label="检索工作区目录、文件与会话"]'),
    ).not.toBeNull();
    await act(async () => {
      const esc229 = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      Object.defineProperty(esc229, 'keyCode', { value: 229 });
      textarea.dispatchEvent(esc229);
    });
    expect(
      h.container.querySelector('.cc-composer-popover[aria-label="检索工作区目录、文件与会话"]'),
    ).not.toBeNull();
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(
      h.container.querySelector('.cc-composer-popover[aria-label="检索工作区目录、文件与会话"]'),
    ).toBeNull();
    expect(h.getPrompt()).toBe('请检查@App');

    // Fake-timer Safari 50ms post-compositionend window: Enter at +20ms blocked, Enter at +60ms proceeds!
    await act(async () => {
      textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      vi.advanceTimersByTime(20);
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(h.onSubmit).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(45);
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(h.onSubmit).toHaveBeenCalledTimes(1);

    // Loading state: send CTA is locked (`aria-busy="true"`, `disabled`) and duplicate Enter is ignored while RPC is in-flight
    const busySendBtn = h.container.querySelector<HTMLButtonElement>('button[aria-busy="true"].v5-composer-icon-cta.primary')!;
    expect(busySendBtn.disabled).toBe(true);
    expect(busySendBtn.getAttribute('aria-busy')).toBe('true');
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(h.onSubmit).toHaveBeenCalledTimes(1);

    // Error-Recoverable: RPC rejection unlocks CTA, surfaces error, and preserves prompt + chips + attachments for immediate 1-click retry
    await act(async () => {
      rejectPendingSubmit?.(new Error('RPC 503 Service Unavailable'));
      await Promise.resolve();
    });
    expect(busySendBtn.disabled).toBe(false);
    expect(h.getPrompt()).toBe('请检查@App');
    expect(h.getChips()).toEqual([sampleChip]);
    expect(h.getAttachments()).toEqual([sampleAttachment]);
    expect(h.errors.some((e) => Boolean(e))).toBe(true);

    // One-click retry succeeds cleanly
    await act(async () => {
      busySendBtn.click();
      await Promise.resolve();
    });
    expect(h.onSubmit).toHaveBeenCalledTimes(2);

    // S-1.2.3 guardrail: Pull-Into-Composer queue edit (Alt+ArrowUp at caret 0) blocks Cmd+S stash mutation & restores pre-edit draft on Escape
    await h.setStateAndRender({ prompt: '', chips: [] });
    expect(h.container.querySelector('.v3-stash-pill')).not.toBeNull();
    textarea.setSelectionRange(0, 0);
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(textarea.value).toBe('排队中的待执行指令');
    expect(h.getPrompt()).toBe('');
    expect(h.container.querySelector('.v3-stash-pill')).toBeNull();

    // IME Guarded: keyCode 229 / isComposing Escape must NOT cancel queue edit mode
    await act(async () => {
      const esc229 = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      Object.defineProperty(esc229, 'keyCode', { value: 229 });
      textarea.dispatchEvent(esc229);
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }),
      );
    });
    expect(textarea.value).toBe('排队中的待执行指令');
    expect(h.getPrompt()).toBe('');
    expect(h.container.querySelector('.v3-stash-pill')).toBeNull();

    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(listThreadStashes(key).map((s) => s.prompt)).toEqual(['预先暂存的方案A']);
    expect(h.notices.some((n) => n?.includes('正在编辑排队消息'))).toBe(true);

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(h.getPrompt()).toBe('');
    expect(h.container.querySelector('.v3-stash-pill')).not.toBeNull();
  });
});
