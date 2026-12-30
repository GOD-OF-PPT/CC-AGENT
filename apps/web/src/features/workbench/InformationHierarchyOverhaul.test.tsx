// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from '../../components/layout/AppShell';
import {
  authApi,
  projectsApi,
  quotasApi,
  skillsApi,
  type AuthUser,
  type HostItem,
  type ModelChannelItem,
  type ProjectItem,
} from '../../lib/api';
import { SettingsModal } from '../modals/SettingsModal';
import { Composer } from './Composer';
import type { UnifiedSessionItem } from './sessionGrouping';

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

const NOW_ISO = '2026-12-18T15:00:00.000Z';

const USER: AuthUser = {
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
    dndEnd: '08:00',
  },
  createdAt: NOW_ISO,
};

const HOSTS: HostItem[] = [
  {
    id: 'h_mac',
    name: 'MAC-DEV',
    os: 'darwin',
    arch: 'arm64',
    version: '0.4.18',
    online: true,
    lastSeenAt: NOW_ISO,
    lastAckSeq: 12,
    metrics: {},
    clis: [
      { kind: 'codex', installed: true, version: '0.171.0' },
      { kind: 'claude', installed: true, version: '2.1.0' },
      { kind: 'droid', installed: true, version: '0.228.0' },
    ],
    cloneRoot: '~/githome',
    revokedAt: null,
    createdAt: NOW_ISO,
  },
];

const PROJECTS: ProjectItem[] = [
  {
    id: 'prj_1',
    hostId: 'h_mac',
    name: 'CC-AGENT',
    repoPath: '/Users/gordon/githome/CC-AGENT',
    defaultBranch: 'main',
    safeCommands: [],
    createdAt: NOW_ISO,
  },
];

const SESSIONS: UnifiedSessionItem[] = [
  {
    key: 'tsk:t1',
    kind: 'task',
    id: 't1',
    hostId: 'h_mac',
    harness: 'codex',
    title: 'Alpha Task Thread',
    subtitle: 'CC-AGENT',
    projectId: 'prj_1',
    projectLabel: 'CC-AGENT',
    status: 'running',
    activeWriting: true,
    pinned: false,
    pinOrder: 0,
    unread: false,
    lifecycleState: 'active',
    snoozedUntil: null,
    updatedAt: NOW_ISO,
    originKind: 'managed',
  },
  {
    key: 'tsk:t2',
    kind: 'task',
    id: 't2',
    hostId: 'h_mac',
    harness: 'claude',
    title: 'Beta Review Thread',
    subtitle: 'CC-AGENT',
    projectId: 'prj_1',
    projectLabel: 'CC-AGENT',
    status: 'review',
    activeWriting: false,
    pinned: false,
    pinOrder: 0,
    unread: false,
    lifecycleState: 'active',
    snoozedUntil: null,
    updatedAt: NOW_ISO,
    originKind: 'managed',
  },
];

const CHANNELS: ModelChannelItem[] = [
  {
    id: 'ch_1',
    slug: 'relay-1',
    name: 'Relay Channel 1',
    enabled: true,
    wireProtocol: 'openai_chat_completions',
    carrierHarness: 'claude',
    authMode: 'bearer',
    baseUrl: 'https://relay.example.com/v1',
    hasApiKey: true,
    apiKeyMasked: 'sk-•••12',
    customHeaderKeys: [],
    models: [{ id: 'gpt-5', isDefault: true }],
    slotMapping: {},
    budget: {},
    maxOutputTokens: null,
    sortOrder: 0,
    lastProbedAt: NOW_ISO,
    lastProbeOk: true,
    lastProbeError: null,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    usageSummary: {
      period: 'monthly',
      sessions: 1,
      inputTokens: 1000,
      outputTokens: 500,
      totalTokens: 1500,
      estimatedCostUsd: 0.02,
      budgetUsedPercent: null,
      status: 'normal',
    },
  },
];

describe('V6 Information Hierarchy & Reachability Overhaul (Sidebar, Settings 4-Menu, Composer)', () => {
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
    vi.spyOn(authApi, 'listAuditLogs').mockResolvedValue({
      items: [
        {
          id: 'aud_1',
          actor: 'gordon',
          action: 'host.pair',
          targetType: 'host',
          targetId: 'h_mac',
          detail: {},
          ip: '127.0.0.1',
          userAgent: null,
          createdAt: NOW_ISO,
        },
        {
          id: 'aud_2',
          actor: 'gordon',
          action: 'auth.passkey.login',
          targetType: 'user',
          targetId: 'u1',
          detail: {},
          ip: '10.0.0.8',
          userAgent: null,
          createdAt: NOW_ISO,
        },
      ],
    });
    vi.spyOn(quotasApi, 'get').mockResolvedValue({ items: [], groups: [] });
    vi.spyOn(projectsApi, 'inspectWorktreeConfig').mockResolvedValue({
      repoPath: '/Users/gordon/githome/CC-AGENT',
      configSource: 'cc-agent.yaml',
      sharedDirectories: ['node_modules'],
      includePatterns: ['.env.local'],
      setupCommands: ['pnpm install'],
      setupHash: 'abcdef1234567890',
      setupApproved: true,
    });
    vi.spyOn(skillsApi, 'list').mockResolvedValue({ items: [] });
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

  it('renders 3-tier Sidebar controls, reset filter affordance, five-slot desktop footer, and labeled 5-item mobile dock', () => {
    mockViewport(1440, false);
    const onOpenNewTask = vi.fn();
    const onOpenAddProject = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <AppShell
          user={USER}
          theme="light"
          themePreset="song_zen"
          wsSnapshot={{ connected: true, phase: 'connected', rttMs: 18, attempt: 0, degraded: false }}
          hosts={HOSTS}
          projects={PROJECTS}
          unifiedSessions={SESSIONS}
          pendingApprovalCount={0}
          selectedHostId="h_mac"
          selection={{ kind: 'task', id: 't1' }}
          sidebarCollapsed={false}
          onSelectHost={vi.fn()}
          onSelectSession={vi.fn()}
          onTogglePin={vi.fn()}
          onToggleSettle={vi.fn()}
          onOpenAddProject={onOpenAddProject}
          onOpenNewTask={onOpenNewTask}
          onOpenSettings={vi.fn()}
          onOpenJumpPalette={vi.fn()}
          onOpenSecondaryView={vi.fn()}
          onProbeOrReconnect={vi.fn()}
          onToggleTheme={vi.fn()}
          onSelectThemePreset={vi.fn()}
          onLogout={vi.fn()}
        >
          <div>workspace</div>
        </AppShell>,
      );
    });

    // Tier 1 CTAs
    const newChatBtn = container.querySelector('.cc-sidebar-primary-cta') as HTMLButtonElement;
    const newProjBtn = container.querySelector('.cc-sidebar-secondary-cta') as HTMLButtonElement;
    expect(newChatBtn.textContent).toContain('新建会话');
    expect(newProjBtn.textContent).toContain('新建项目');
    act(() => {
      newChatBtn.click();
      newProjBtn.click();
    });
    expect(onOpenNewTask).toHaveBeenCalledTimes(1);
    expect(onOpenAddProject).toHaveBeenCalledWith('h_mac');

    // Tier 2 view switch & count / reset
    const panel = container.querySelector<HTMLElement>('.session-filters')!;
    expect(panel.hidden).toBe(true);
    expect(container.querySelector('.cc-sidebar-scope')?.textContent).toContain('按状态');
    expect(container.querySelector('.cc-sidebar-mode-seg')?.textContent).toContain('按状态');
    expect(container.querySelector('.cc-sidebar-mode-seg')?.textContent).toContain('按项目');
    expect(container.querySelector('.cc-sidebar-view-count')?.textContent).toContain('2 个会话');

    // Desktop filter rows stay collapsed by default to maximize task list height; funnel button opens them
    expect(container.querySelector('.cc-sidebar-filter-fields')).toBeNull();
    const filterToggleBtn = container.querySelector('.cc-sidebar-filter-toggle') as HTMLButtonElement;
    expect(filterToggleBtn).toBeTruthy();
    act(() => {
      filterToggleBtn.click();
    });

    expect(panel.hidden).toBe(false);
    expect(document.getElementById(filterToggleBtn.getAttribute('aria-controls')!)).toBe(panel);
    expect(filterToggleBtn.getAttribute('aria-expanded')).toBe('true');
    act(() => {
      panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(panel.hidden).toBe(true);
    expect(document.activeElement).toBe(filterToggleBtn);
    act(() => filterToggleBtn.click());

    const harnessSelect = panel.querySelectorAll<HTMLSelectElement>('select')[1]!;
    act(() => {
      harnessSelect.value = 'claude';
      harnessSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelector('.cc-sidebar-filter-badge')?.textContent).toBe('1');
    expect(container.querySelector('.cc-sidebar-scope')?.textContent).toContain('Claude');
    const resetBtn = panel.querySelector<HTMLButtonElement>('.cc-sidebar-filter-reset')!;
    act(() => resetBtn.click());
    expect(resetBtn.disabled).toBe(true);
    expect(container.querySelector('.cc-sidebar-filter-badge')).toBeNull();

    // five-slot desktop footer
    expect(container.querySelector('.cc-rail-views-grid')?.textContent).not.toContain('看板');
    expect(container.querySelector('.cc-rail-views-grid')?.textContent).toContain('工作流');
    expect(container.querySelector('.cc-rail-views-grid')?.textContent).toContain('自动化');
    expect(container.querySelector('.cc-rail-views-grid')?.textContent).toContain('额度');
    expect(container.querySelector('.cc-rail-settings-btn')?.textContent).toContain('设置');

    // Mobile 5-item labeled dock keeps exact 5 direct children
    act(() => root.unmount());
    mockViewport(390, true);
    const mobileRoot = createRoot(container);
    act(() => {
      mobileRoot.render(
        <AppShell
          user={USER}
          theme="light"
          themePreset="song_zen"
          wsSnapshot={{ connected: true, phase: 'connected', rttMs: 18, attempt: 0, degraded: false }}
          hosts={HOSTS}
          projects={PROJECTS}
          unifiedSessions={SESSIONS}
          pendingApprovalCount={0}
          selectedHostId="h_mac"
          selection={{ kind: 'task', id: 't1' }}
          sidebarCollapsed={false}
          onSelectHost={vi.fn()}
          onSelectSession={vi.fn()}
          onTogglePin={vi.fn()}
          onToggleSettle={vi.fn()}
          onOpenAddProject={onOpenAddProject}
          onOpenNewTask={onOpenNewTask}
          onOpenSettings={vi.fn()}
          onOpenJumpPalette={vi.fn()}
          onOpenSecondaryView={vi.fn()}
          onProbeOrReconnect={vi.fn()}
          onToggleTheme={vi.fn()}
          onSelectThemePreset={vi.fn()}
          onLogout={vi.fn()}
        >
          <div>workspace</div>
        </AppShell>,
      );
    });

    const dockChildren = container.querySelectorAll('.v5-mobile-icon-dock > *');
    expect(dockChildren).toHaveLength(5);
    expect(container.querySelector('.v5-mobile-icon-dock')?.textContent).not.toContain('看板');
    expect(container.querySelector('.v5-mobile-icon-dock')?.textContent).toContain('额度');
    expect(container.querySelector('.v5-mobile-icon-dock')?.textContent).toContain('设置');

    act(() => mobileRoot.unmount());
  });

  it('consolidates SettingsModal into 4 structured menus with progressive Worktree disclosure, quotas subtab routing, and searchable audit logs', async () => {
    mockViewport(1440, false);
    const onTabChange = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const renderSettings = async (tab: 'hosts' | 'models' | 'quotas' | 'security' | 'appearance') => {
      await act(async () => {
        root.render(
          <SettingsModal
            open
            tab={tab}
            onTabChange={onTabChange}
            onClose={vi.fn()}
            user={USER}
            hosts={HOSTS}
            quotas={[]}
            projects={PROJECTS}
            modelCatalogs={[]}
            modelChannels={CHANNELS}
            modelsRefreshing={false}
            wsSnapshot={{ connected: true, phase: 'connected', rttMs: 24, attempt: 0, degraded: false }}
            theme="light"
            themePreset="song_zen"
            onProbeWs={vi.fn()}
            onForceReconnectWs={vi.fn()}
            onRefreshHosts={vi.fn().mockResolvedValue(undefined)}
            onRefreshModels={vi.fn().mockResolvedValue(undefined)}
            onUserUpdated={vi.fn()}
            onToggleTheme={vi.fn()}
            onSelectThemePreset={vi.fn()}
          />,
        );
      });
    };

    await renderSettings('hosts');

    const navBtns = Array.from(container.querySelectorAll('.v3-settings-nav button'));
    expect(navBtns).toHaveLength(4);
    expect(navBtns.map((b) => b.querySelector('.cc-settings-nav-title')?.textContent)).toEqual([
      '模型与配额',
      '宿主机与连接',
      '外观与偏好',
      '安全与审计',
    ]);

    // Primary Host Pairing card sits above collapsed Worktree disclosure
    const contentText = container.querySelector('.v3-settings-content')?.textContent ?? '';
    expect(contentText.indexOf('主机配对与设备令牌')).toBeGreaterThan(-1);
    expect(contentText.indexOf('主机配对与设备令牌')).toBeLessThan(
      contentText.indexOf('高级：项目 Worktree 配置与 Setup 哈希门禁'),
    );

    const disclosureBtn = container.querySelector('.cc-settings-disclosure-head') as HTMLButtonElement;
    expect(disclosureBtn.getAttribute('aria-expanded')).toBe('false');
    act(() => {
      disclosureBtn.click();
    });
    expect(disclosureBtn.getAttribute('aria-expanded')).toBe('true');

    // Deep-link tab="quotas" highlights "模型与配额" & activates "实时额度与切换" subtab
    await renderSettings('quotas');
    expect(navBtns[0]!.className).toContain('active');
    const subtabs = Array.from(container.querySelectorAll('.cc-settings-subtab'));
    expect(subtabs.map((s) => s.textContent)).toEqual([
      '自定义渠道1',
      '实时额度与切换',
      '主机模型目录0',
    ]);
    expect(subtabs[1]!.getAttribute('aria-selected')).toBe('true');

    // Security audit log live search filtering
    await renderSettings('security');
    const searchInput = container.querySelector('input[aria-label="筛选审计日志"]') as HTMLInputElement;
    expect(searchInput).toBeTruthy();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(searchInput, 'passkey');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const secText = container.querySelector('.v3-settings-content')?.textContent ?? '';
    expect(secText).toContain('auth.passkey.login');
    expect(secText).not.toContain('host.pair');

    act(() => root.unmount());
  });

  it('places Composer parameters above the input and tools below, with running action controls', async () => {
    mockViewport(1440, false);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <Composer
          composerMode="task"
          threadKey="task:t1"
          activeTask={{
            id: 't1',
            projectId: 'prj_1',
            hostId: 'h_mac',
            title: 'Test',
            description: '',
            status: 'running',
            mode: 'worktree',
            branchName: 'feat/ux',
            worktreePath: '/Users/gordon/githome/CC-AGENT/.worktrees/ux',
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
          activeHost={{ ...HOSTS[0]!, capabilities: ['session.steer', 'session.steer.native_only'] }}
          activeProjectId="prj_1"
          modelCatalogs={[]}
          modelChannels={[]}
          quotas={[]}
          currentHarness="codex"
          currentModel="gpt-5"
          currentEffort="high"
          currentPerm="auto_in_worktree"
          draftMode="worktree"
          planMode={false}
          onTogglePlanMode={vi.fn()}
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
          onSubmit={vi.fn(async () => {})}
          onRunShellCommand={vi.fn()}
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

    const textarea = container.querySelector('textarea.cc-composer-input') as HTMLTextAreaElement;
    expect(textarea.placeholder).toContain('AI 运行中：输入后续指令');
    expect(textarea.placeholder).not.toContain('Esc×2');

    const pod = textarea.closest('.cc-composer-pod')!;
    const deck = pod.closest('.cc-composer-deck');
    expect(deck).not.toBeNull();
    const parameters = deck!.querySelector(':scope > .cc-composer-parameters');
    const tools = deck!.querySelector(':scope > .cc-composer-actions .cc-composer-tools-group');
    expect(pod.querySelector('.cc-composer-bar')).toBeNull();
    expect(parameters).not.toBeNull();
    expect(tools).not.toBeNull();
    expect(parameters!.querySelector('.cc-composer-exec-group')).not.toBeNull();
    expect(parameters!.querySelector('.cc-composer-plan-pill')?.textContent).toContain('计划');
    expect(parameters!.compareDocumentPosition(textarea)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(textarea.compareDocumentPosition(tools!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(tools!.querySelector('button[aria-label="引用目录、文件与会话"]')).not.toBeNull();
    expect(container.querySelector('.cc-composer-hint-strip')?.textContent).toContain('$ 技能');
    expect(container.querySelector('.cc-composer-hint-strip')?.textContent).toContain('! 终端');

    // Open structured '+ 工具' popover
    const toolsTrigger = tools!.querySelector<HTMLButtonElement>('.cc-composer-tools-trigger')!;
    expect(toolsTrigger.textContent).toContain('工具');
    act(() => {
      toolsTrigger.click();
    });

    const menuPopover = container.querySelector('.cc-tools-menu-popover') as HTMLElement;
    expect(menuPopover).toBeTruthy();
    expect(menuPopover.textContent).toContain('插入本地 Skill');
    expect(menuPopover.textContent).toContain('宿主机终端命令模式');
    expect(menuPopover.textContent).toContain('AI 运行时按 ⏎');
    // The Host advertises strict native steering.
    expect(menuPopover.textContent).toContain('排队');
    expect(menuPopover.textContent).toContain('插队');
    expect(menuPopover.textContent).not.toContain('中断发送');

    const steerBtn = Array.from(menuPopover.querySelectorAll('.cc-enter-mode-seg button')).find((b) =>
      b.textContent?.includes('插队'),
    ) as HTMLButtonElement;
    act(() => {
      steerBtn.click();
    });
    expect(localStorage.getItem('cc_running_enter_v3')).toBe('steer');

    await act(async () => root.unmount());
  });
});
