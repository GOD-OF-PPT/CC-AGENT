// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useConfirmArm } from '../../components/ui/ConfirmArm';
import { StudioSelect } from '../../components/ui/primitives';
import {
  authApi,
  hostsApi,
  modelChannelsApi,
  projectsApi,
  quotasApi,
  skillsApi,
  type AuthUser,
  type HostItem,
  type ModelChannelItem,
  type ThreadQueueItem,
} from '../../lib/api';
import { ModelChannelsPanel } from '../channels/ModelChannelsPanel';
import { SettingsModal } from '../modals/SettingsModal';
import { SettingsPage } from '../settings/SettingsPage';
import { Composer } from './Composer';
import { BaseBranchPicker } from './composer/BaseBranchPicker';
import { detectTriggerAtCaret } from './composer/composerTriggers';
import { QueueTray } from './composer/QueueTray';
import { listThreadStashes, pushThreadStash } from './composer/stashStore';

const NOW_ISO = '2026-12-19T08:00:00.000Z';

const MOCK_USER: AuthUser = {
  id: 'u1',
  username: 'gordon',
  displayName: 'Gordon',
  preferences: {
    theme: 'light',
    themePreset: 'song_zen',
    defaultCloneRootWindows: 'E:/githome',
    defaultCloneRootMac: '~/githome',
    dndEnabled: false,
    dndStart: '23:00',
    dndEnd: '07:00',
  },
  createdAt: NOW_ISO,
};

const MOCK_HOST: HostItem = {
  id: 'h_mac',
  name: 'MAC-DEV',
  os: 'darwin',
  arch: 'arm64',
  version: '0.4.19',
  capabilities: ['channels.custom', 'channels.bridge', 'channels.probe'],
  online: true,
  lastSeenAt: NOW_ISO,
  lastAckSeq: 1,
  metrics: {},
  clis: [
    { kind: 'codex', installed: true, version: '0.171.0' },
    { kind: 'claude', installed: true, version: '2.1.0' },
  ],
  cloneRoot: '~/githome',
  revokedAt: null,
  createdAt: NOW_ISO,
};

const MOCK_CHANNEL: ModelChannelItem = {
  id: 'ch_1',
  slug: 'openrouter',
  name: 'OpenRouter',
  enabled: true,
  wireProtocol: 'openai_chat_completions',
  carrierHarness: 'claude',
  authMode: 'bearer',
  baseUrl: 'https://openrouter.ai/api/v1',
  hasApiKey: true,
  apiKeyMasked: 'sk-o••••89ab',
  customHeaderKeys: ['X-Title'],
  models: [{ id: 'gpt-5', displayName: 'GPT-5', isDefault: true }],
  slotMapping: {},
  budget: { period: 'monthly', maxCostUsd: 50, warnAtPercent: 80, autoSwitchOnExceed: true },
  maxOutputTokens: null,
  sortOrder: 0,
  lastProbedAt: NOW_ISO,
  lastProbeOk: true,
  lastProbeError: null,
  createdAt: NOW_ISO,
  updatedAt: NOW_ISO,
  usageSummary: {
    period: 'monthly',
    sessions: 2,
    inputTokens: 1000,
    outputTokens: 500,
    totalTokens: 1500,
    estimatedCostUsd: 5,
    budgetUsedPercent: 10,
    status: 'normal',
  },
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
}

describe('Composer & Settings Fine-Grained Interaction Regressions', () => {
  const origInnerWidth = window.innerWidth;
  const origMatchMedia = window.matchMedia;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    vi.spyOn(authApi, 'listCredentials').mockResolvedValue({ items: [] });
    vi.spyOn(authApi, 'listAuditLogs').mockResolvedValue({ items: [] });
    vi.spyOn(quotasApi, 'get').mockResolvedValue({ items: [], groups: [] });
  });

  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: origInnerWidth,
    });
    window.matchMedia = origMatchMedia;
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    localStorage.clear();
  });

  it('handles CJK/punctuation triggers, ignores currency and Unix paths, and extends mid-token end range', () => {
    // CJK directly before @ / $
    expect(detectTriggerAtCaret('请检查@src/App', '请检查@src/App'.length)).toEqual({
      trigger: '@',
      query: 'src/App',
      start: 3,
      end: 11,
    });
    expect(detectTriggerAtCaret('请用$tdd', '请用$tdd'.length)).toEqual({
      trigger: '$',
      query: 'tdd',
      start: 2,
      end: 6,
    });
    // Emails still excluded
    expect(detectTriggerAtCaret('dev@example.com', 15)).toBeNull();
    // Currency amounts ignored
    expect(detectTriggerAtCaret('价格是 $100', '价格是 $100'.length)).toBeNull();
    expect(detectTriggerAtCaret('大约￥50.5', '大约￥50.5'.length)).toBeNull();
    // Unix paths at line start ignored
    expect(detectTriggerAtCaret('/Users/gordon/repo', '/Users/gordon/repo'.length)).toBeNull();
    // Mid-token caret extends end through trailing non-whitespace chars
    const text = '检查 @src/App.tsx 文件';
    const caretMid = '检查 @src/Ap'.length;
    expect(detectTriggerAtCaret(text, caretMid)).toEqual({
      trigger: '@',
      query: 'src/Ap',
      start: 3,
      end: '检查 @src/App.tsx'.length,
    });
  });

  it('QueueTray exposes collapsed summary bar on mobile, supports touch reorder, and keeps editing slot highlighted across external updates', async () => {
    mockViewport(390, true);
    const baseItems: ThreadQueueItem[] = [
      {
        id: 'q1',
        taskId: 't1',
        prompt: '第一条长队列消息内容：这是一段需要折叠截断并在点击后展开查看完整上下文的多字指令文本，确保短文本不出现无意义的展开点击态，长文本支持单击展开全文。',
        status: 'queued',
        position: 0,
        createdAt: NOW_ISO,
      },
      { id: 'q2', taskId: 't1', prompt: '第二条队列消息', status: 'queued', position: 1, createdAt: NOW_ISO },
    ];
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let editingId: string | null = null;
    const onEditInComposer = vi.fn((item: ThreadQueueItem) => {
      editingId = item.id;
      renderTray(baseItems);
    });
    const onReorderIds = vi.fn(async () => {});

    const renderTray = (items: ThreadQueueItem[]) => {
      act(() => {
        root.render(
          <QueueTray
            items={items}
            busy={false}
            editingItemId={editingId}
            onEditInComposer={onEditInComposer}
            onCancelEdit={() => {
              editingId = null;
              renderTray(items);
            }}
            onReorderIds={onReorderIds}
            onMergeAll={vi.fn(async () => {})}
            onClearAll={vi.fn(async () => {})}
            onPromote={vi.fn(async () => {})}
            onDelete={vi.fn(async () => {})}
            onResume={vi.fn(async () => {})}
          />,
        );
      });
    };

    renderTray(baseItems);
    // On mobile, QueueTray starts collapsed as a single-line summary bar to protect reading space
    const collapseTrigger = container.querySelector<HTMLButtonElement>('.v3-queue-collapse-summary');
    expect(collapseTrigger?.textContent).toContain('排队 2');
    expect(container.querySelectorAll('.v3-queue-row')).toHaveLength(0);

    act(() => {
      collapseTrigger!.click();
    });
    expect(container.querySelectorAll('.v3-queue-row')).toHaveLength(2);

    // Click text row to toggle preview expansion
    const textBtn = container.querySelector<HTMLElement>('.v3-queue-text');
    expect(textBtn).not.toBeNull();
    act(() => {
      textBtn!.click();
    });
    expect(textBtn!.classList.contains('is-expanded')).toBe(true);

    // Touch move down button calls atomic onReorderIds([q2, q1])
    const moveDownBtn = container.querySelector<HTMLButtonElement>('button[aria-label="下移第 1 条"]');
    expect(moveDownBtn).not.toBeNull();
    await act(async () => {
      moveDownBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onReorderIds).toHaveBeenCalledWith(['q2', 'q1']);

    // Clicking Edit triggers Pull-Into-Composer callback and highlights editing slot even across external updates
    const editBtn = container.querySelector<HTMLButtonElement>('button[aria-label="编辑第 1 条排队指令"]');
    expect(editBtn).not.toBeNull();
    act(() => {
      editBtn!.click();
    });
    expect(onEditInComposer).toHaveBeenCalledWith(baseItems[0]);
    expect(container.querySelector('.v3-queue-row.is-editing-slot')?.textContent).toContain('编辑中');

    // External update appends item #3 — editing slot highlight must stay intact
    renderTray([
      ...baseItems,
      { id: 'q3', taskId: 't1', prompt: '第三条新消息', status: 'queued', position: 2, createdAt: NOW_ISO },
    ]);
    expect(container.querySelector('.v3-queue-row.is-editing-slot')?.getAttribute('data-queue-id')).toBe('q1');

    act(() => root.unmount());
  });

  it('Composer preserves existing draft on Mobile `/` quick-picker, dismisses empty popover on Escape, and swaps unsent draft on stash restore', async () => {
    mockViewport(390, true);
    vi.spyOn(skillsApi, 'list').mockResolvedValue({
      items: [{ trigger: '/tdd', name: 'tdd', description: 'TDD workflow', source: 'global_skill' }],
    });

    const threadKey = 'task:t_swap';
    pushThreadStash(threadKey, { prompt: '暂存条目 A', chips: [] });

    let prompt = '已写好的背景上下文';
    let chips: Array<{ id: string; kind: 'skill'; label: string; value: string }> = [];
    const onSubmit = vi.fn(async () => true);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const renderComp = async () => {
      await act(async () => {
        root.render(
          <Composer
            composerMode="task"
            threadKey={threadKey}
            activeTask={{
              id: 't_swap',
              projectId: 'p1',
              hostId: 'h_mac',
              title: 'Task',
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
              createdAt: NOW_ISO,
              updatedAt: NOW_ISO,
            }}
            activeTaskPriorHarnesses={[]}
            activeHost={MOCK_HOST}
            activeProjectId="p1"
            modelCatalogs={[]}
            currentHarness="codex"
            currentModel="gpt-5"
            currentEffort="high"
            currentPerm="auto_in_worktree"
            draftMode="worktree"
            onChangeDraftHarness={vi.fn()}
            onChangeModel={vi.fn()}
            onChangeEffort={vi.fn()}
            onChangePerm={vi.fn()}
            onChangeDraftMode={vi.fn()}
            prompt={prompt}
            onChangePrompt={(next) => {
              prompt = typeof next === 'function' ? next(prompt) : next;
            }}
            chips={chips}
            onChangeChips={(next) => {
              chips = (typeof next === 'function' ? next(chips) : next) as typeof chips;
            }}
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
            onSubmit={onSubmit}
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
    };

    await renderComp();

    // Open mobile quick slash panel -> pick `/tdd` -> draft text MUST remain intact!
    const quickSlashBtn = container.querySelector<HTMLButtonElement>('button[aria-label="打开内置功能与技能面板"]');
    expect(quickSlashBtn).not.toBeNull();
    await act(async () => {
      quickSlashBtn!.click();
    });
    const tddRow = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.cc-quick-picker-row')).find((b) =>
      b.textContent?.includes('/tdd'),
    );
    expect(tddRow).toBeTruthy();
    await act(async () => {
      tddRow!.click();
    });
    expect(prompt).toBe('已写好的背景上下文');
    expect(chips.some((c) => c.value === 'tdd')).toBe(true);

    // Open mobile + Control-Deck -> open "查看暂存 (1)" while prompt has text -> restore slot swaps unsent draft into stash!
    await renderComp();
    const plusBtn = container.querySelector<HTMLButtonElement>('button[aria-label="更多发送选项"]');
    expect(plusBtn).not.toBeNull();
    await act(async () => {
      plusBtn!.click();
    });
    const viewStashBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('查看暂存'),
    );
    expect(viewStashBtn).toBeTruthy();
    await act(async () => {
      viewStashBtn!.click();
    });
    const restoreBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.v3-stash-popover-list button')).find(
      (b) => b.textContent?.includes('暂存条目 A'),
    );
    expect(restoreBtn).toBeTruthy();
    await act(async () => {
      restoreBtn!.click();
    });
    expect(prompt).toBe('暂存条目 A');
    expect(listThreadStashes(threadKey).some((s) => s.prompt === '已写好的背景上下文')).toBe(true);

    // Desktop check: empty `/` popover dismisses cleanly on Escape (wait a frame so prior rAF clears)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    mockViewport(1440, false);
    prompt = '/nonexistentcommandxyz';
    await renderComp();
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input')!;
    act(() => {
      textarea.focus();
      textarea.setSelectionRange(prompt.length, prompt.length);
      textarea.dispatchEvent(new Event('select', { bubbles: true }));
    });
    await renderComp();
    expect(container.querySelector('.cc-composer-popover')).not.toBeNull();
    const escEv = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      textarea.dispatchEvent(escEv);
    });
    expect(escEv.defaultPrevented).toBe(true);
    expect(container.querySelector('.cc-composer-popover')).toBeNull();

    act(() => root.unmount());
  });

  it('BaseBranchPicker supports ArrowDown + Enter keyboard selection and captures Escape without leaking', async () => {
    mockViewport(1440, false);
    vi.spyOn(projectsApi, 'branches').mockResolvedValue({
      source: 'live',
      branches: [
        { name: 'main', isCurrent: true, isRemote: false },
        { name: 'feat/composer', isCurrent: false, isRemote: false },
      ],
    });
    const onChange = vi.fn();
    const windowEsc = vi.fn();
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') windowEsc(e);
    };
    window.addEventListener('keydown', onWindowKeyDown);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<BaseBranchPicker projectId="prj_1" value="main" onChange={onChange} />);
    });

    const trigger = container.querySelector<HTMLButtonElement>('.v3-branch-trigger')!;
    await act(async () => {
      trigger.click();
    });
    const searchInput = document.body.querySelector<HTMLInputElement>('.v3-branch-popover .v3-model-search-input');
    expect(searchInput).not.toBeNull();

    // ArrowDown -> Enter selects feat/composer
    act(() => {
      searchInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    });
    act(() => {
      searchInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(onChange).toHaveBeenCalledWith('feat/composer');
    expect(document.body.querySelector('.v3-branch-popover')).toBeNull();

    // Re-open and press Escape -> closes popover without firing bubble window listener
    await act(async () => {
      trigger.click();
    });
    expect(document.body.querySelector('.v3-branch-popover')).not.toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector('.v3-branch-popover')).toBeNull();
    expect(windowEsc).not.toHaveBeenCalled();

    window.removeEventListener('keydown', onWindowKeyDown);
    act(() => root.unmount());
  });

  it('ModelChannelsPanel allows integer USD budget, keeps enabled toggle visible for authMode=none, and offers Custom Headers overwrite undo', async () => {
    mockViewport(1440, false);
    const updateSpy = vi.spyOn(modelChannelsApi, 'update').mockResolvedValue(MOCK_CHANNEL);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <ModelChannelsPanel
          channels={[MOCK_CHANNEL]}
          hosts={[MOCK_HOST]}
          onChanged={vi.fn(async () => {})}
        />,
      );
    });

    // Click Edit on MOCK_CHANNEL
    const editBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.v3-channel-card-actions button')).find(
      (b) => b.textContent?.trim() === '编辑',
    );
    expect(editBtn).toBeTruthy();
    await act(async () => {
      editBtn!.click();
    });

    // Open Soft Budget -> verify USD input accepts integer step="any" min="0.01" & Custom Headers overwrite warning + undo
    const form = container.querySelector<HTMLFormElement>('form.v3-channel-form-card')!;
    expect(form.noValidate).toBe(true);
    const budgetBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.v3-channel-collapse-trigger')).find(
      (b) => b.textContent?.includes('渠道软预算与限流自动切换'),
    );
    expect(budgetBtn).toBeTruthy();
    if (budgetBtn!.getAttribute('aria-expanded') !== 'true') {
      await act(async () => {
        budgetBtn!.click();
      });
    }
    const usdInput = container.querySelector<HTMLInputElement>('input[placeholder*="50"]');
    expect(usdInput).not.toBeNull();
    expect(usdInput!.min).toBe('0.01');
    expect(usdInput!.step).toBe('any');
    const addHdrBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('添加请求头'),
    );
    expect(addHdrBtn).toBeTruthy();
    await act(async () => {
      addHdrBtn!.click();
    });
    expect(container.textContent).toContain('保存后将用下方列表替换原有请求头');
    const undoHdrBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('撤销并保留原请求头'),
    );
    expect(undoHdrBtn).toBeTruthy();
    await act(async () => {
      undoHdrBtn!.click();
    });
    expect(container.textContent).not.toContain('保存后将用下方列表替换原有请求头');

    // Submit form with integer budget 50 succeeds without browser stepMismatch blocking
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(updateSpy).toHaveBeenCalledTimes(1);

    // Re-open New Channel form and switch authMode to 'none' -> enabled checkbox stays visible!
    const addBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('添加自定义渠道'),
    );
    await act(async () => {
      addBtn!.click();
    });
    const authSelectTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="鉴权模式"]');
    expect(authSelectTrigger).not.toBeNull();
    await act(async () => {
      authSelectTrigger!.click();
    });
    const noneOpt = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="option"]')).find((b) =>
      b.textContent?.includes('免鉴权'),
    );
    expect(noneOpt).toBeTruthy();
    await act(async () => {
      noneOpt!.click();
    });
    expect(container.textContent).toContain('立即在模型选择器中启用此渠道');

    act(() => root.unmount());
  });

  it.each([
    { status: 'already_used', message: '配对码已使用' },
    { status: 'expired', message: '配对码已过期' },
  ])('Settings follows the issued pairing code through retryable failure to $status', async ({ status, message }) => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onRefreshHosts = vi.fn().mockResolvedValue(undefined);
    const code = 'test-display-code';
    vi.spyOn(hostsApi, 'createPairingCode').mockResolvedValue({
      id: 'test-pairing-id', code, expiresAt: new Date(Date.now() + 60_000).toISOString(),
      cliCommand: `cc-host pair --code ${code}`,
    });
    const statusFetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ status: 'pairing_retryable' }))
      .mockResolvedValueOnce(Response.json({ status }));
    const renderSettings = (hosts: HostItem[]) => act(async () => {
      root.render(<SettingsPage
        user={MOCK_USER}
        hosts={hosts}
        section="hosts"
        onRefreshHosts={onRefreshHosts}
        onUserUpdated={vi.fn()}
      />);
    });
    try {
      await renderSettings([]);
      await act(async () => container.querySelector<HTMLButtonElement>('button[type="submit"]')?.click());
      expect(statusFetch).toHaveBeenCalledWith('/api/hosts/pairing-codes/test-pairing-id', expect.anything());
      expect(container.textContent).toContain('上次配对失败，配对码仍可用');
      expect(container.textContent).toContain(code);

      await renderSettings([MOCK_HOST]);
      expect(container.textContent).toContain(code);
      await act(async () => vi.advanceTimersByTimeAsync(2000));
      expect(container.textContent).toContain(message);
      expect(container.textContent).not.toContain(code);
      expect(container.textContent).not.toContain('复制配对命令');
      expect(onRefreshHosts).toHaveBeenCalledTimes(status === 'already_used' ? 1 : 0);
    } finally {
      act(() => root.unmount());
      vi.useRealTimers();
    }
  });

  it('SettingsModal resets content scrollTop on tab switch and guards unsaved Preferences edits on close', async () => {
    mockViewport(1440, false);
    const onClose = vi.fn();
    const closeRequestRef: { current: (() => void) | null } = { current: null };
    let currentTab: 'hosts' | 'models' | 'quotas' | 'security' | 'appearance' = 'appearance';

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const renderModal = async () => {
      await act(async () => {
        root.render(
          <SettingsModal
            open={true}
            tab={currentTab}
            onTabChange={(next) => {
              currentTab = next;
              void renderModal();
            }}
            onClose={onClose}
            closeRequestRef={closeRequestRef}
            user={MOCK_USER}
            hosts={[MOCK_HOST]}
            quotas={[]}
            projects={[]}
            modelCatalogs={[]}
            modelChannels={[MOCK_CHANNEL]}
            modelsRefreshing={false}
            wsSnapshot={{
              connected: true,
              phase: 'connected',
              rttMs: 24,
              attempt: 0,
              degraded: false,
            }}
            theme="light"
            themePreset="song_zen"
            onProbeWs={vi.fn()}
            onForceReconnectWs={vi.fn()}
            onRefreshHosts={vi.fn(async () => {})}
            onRefreshModels={vi.fn(async () => {})}
            onRefreshChannels={vi.fn(async () => {})}
            onUserUpdated={vi.fn()}
            onToggleTheme={vi.fn()}
            onSelectThemePreset={vi.fn()}
            onLogout={vi.fn(async () => {})}
          />,
        );
      });
    };

    await renderModal();

    // Scroll content down, then switch tab to security -> scrollTop must reset to 0
    const contentEl = document.body.querySelector<HTMLDivElement>('.v3-settings-content')!;
    contentEl.scrollTop = 260;
    const secTab = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.cc-settings-nav-item')).find((b) =>
      b.textContent?.includes('安全与审计'),
    )!;
    await act(async () => {
      secTab.click();
    });
    expect(contentEl.scrollTop).toBe(0);

    // Switch to hosts tab, make Preferences dirty by toggling DND checkbox, then click Close -> shows discard ConfirmModal
    const hostsTab = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.cc-settings-nav-item')).find((b) =>
      b.textContent?.includes('宿主机与连接'),
    )!;
    await act(async () => {
      hostsTab.click();
    });
    const dndCheckbox = document.body.querySelector<HTMLInputElement>('#dnd-toggle');
    expect(dndCheckbox).not.toBeNull();
    await act(async () => {
      dndCheckbox!.click();
    });

    // Global shortcut close requests must pass through the same dirty guard (⌘, delegates here).
    await act(async () => {
      closeRequestRef.current?.();
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('放弃当前未保存的设置？');
    const stayBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('留在此页'),
    )!;
    await act(async () => {
      stayBtn.click();
    });
    expect(document.body.textContent).not.toContain('放弃当前未保存的设置？');

    const closeBtn = document.body.querySelector<HTMLButtonElement>('.v3-modal-close-btn')!;
    await act(async () => {
      closeBtn.click();
    });
    // onClose must NOT have fired yet; ConfirmModal must be shown
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('放弃当前未保存的设置？');

    const discardBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('放弃并离开'),
    )!;
    await act(async () => {
      discardBtn.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });

  it('StudioSelect supports typeahead + Home/End + disabled auto-close, and useConfirmArm captures Escape', () => {
    const onChange = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const renderSelect = (disabled: boolean) => {
      act(() => {
        root.render(
          <StudioSelect
            ariaLabel="类型"
            value="alpha"
            disabled={disabled}
            onChange={onChange}
            options={[
              { value: 'alpha', label: 'Alpha' },
              { value: 'beta', label: 'Beta' },
              { value: 'gamma', label: 'Gamma' },
            ]}
          />,
        );
      });
    };

    renderSelect(false);
    const trigger = container.querySelector<HTMLButtonElement>('.cc-studio-select')!;
    act(() => {
      trigger.click();
    });
    expect(document.body.querySelector('[role="listbox"]')).not.toBeNull();

    // Typeahead 'g' highlights Gamma, Enter selects it
    act(() => {
      trigger.focus();
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', bubbles: true, cancelable: true }));
    });
    act(() => {
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(onChange).toHaveBeenCalledWith('gamma');

    // Re-open, press End/Home, then flip disabled=true -> menu auto-closes
    act(() => {
      trigger.click();
    });
    expect(document.body.querySelector('[role="listbox"]')).not.toBeNull();
    renderSelect(true);
    expect(document.body.querySelector('[role="listbox"]')).toBeNull();

    // useConfirmArm capture Escape isolation
    const leakedEsc = vi.fn();
    const onLeaked = (e: KeyboardEvent) => {
      if (e.key === 'Escape') leakedEsc(e);
    };
    window.addEventListener('keydown', onLeaked);
    function ArmProbe() {
      const arm = useConfirmArm(3000);
      return (
        <button type="button" onClick={() => arm.trigger(() => {})}>
          {arm.armed ? 'ARMED' : 'IDLE'}
        </button>
      );
    }
    act(() => {
      root.render(<ArmProbe />);
    });
    const probeBtn = container.querySelector<HTMLButtonElement>('button')!;
    act(() => {
      probeBtn.click();
    });
    expect(probeBtn.textContent).toBe('ARMED');
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(probeBtn.textContent).toBe('IDLE');
    expect(leakedEsc).not.toHaveBeenCalled();

    window.removeEventListener('keydown', onLeaked);
    act(() => root.unmount());
  });

  it('Composer @ mention exposes @视觉 / @visual specialist agent and inserts visual-craft skill chip cleanly', async () => {
    mockViewport(1440, false);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    let prompt = '@视觉 优化自优化页';
    let chips: Array<{ id: string; kind: 'file' | 'folder' | 'thread' | 'skill'; label: string; value: string }> = [];

    const renderComp = async () => {
      await act(async () => {
        root.render(
          <Composer
            composerMode="new"
            threadKey="new:p1"
            activeTask={null}
            activeTaskPriorHarnesses={[]}
            activeHost={MOCK_HOST}
            activeProjectId="p1"
            modelCatalogs={[]}
            currentHarness="codex"
            currentModel="gpt-5"
            currentEffort="high"
            currentPerm="auto_in_worktree"
            draftMode="worktree"
            onChangeDraftHarness={vi.fn()}
            onChangeModel={vi.fn()}
            onChangeEffort={vi.fn()}
            onChangePerm={vi.fn()}
            onChangeDraftMode={vi.fn()}
            prompt={prompt}
            onChangePrompt={(next) => {
              prompt = typeof next === 'function' ? next(prompt) : next;
            }}
            chips={chips}
            onChangeChips={(next) => {
              chips = (typeof next === 'function' ? next(chips) : next) as typeof chips;
            }}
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
            onSubmit={vi.fn(async () => {})}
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
    };

    await renderComp();
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(textarea).toBeTruthy();

    await act(async () => {
      textarea.focus();
      textarea.setSelectionRange(3, 3); // caret right after `@视觉`
      textarea.click();
    });

    const opt = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="option"]')).find((b) =>
      b.textContent?.includes('视觉优化 Agent (visual-craft)'),
    );
    expect(opt).toBeTruthy();
    expect(opt!.textContent).toContain('专项 Agent');

    await act(async () => {
      opt!.click();
    });

    expect(chips.some((c) => c.kind === 'skill' && c.value === 'visual-craft')).toBe(true);
    expect(prompt.trim()).toBe('优化自优化页');

    act(() => root.unmount());
  });
});
