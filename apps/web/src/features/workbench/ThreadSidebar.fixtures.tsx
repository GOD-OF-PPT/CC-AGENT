import { useEffect, type ReactNode } from 'react';
import { AppShell } from '../../components/layout/AppShell';
import {
  FUZZ_LONG_CJK_TITLE,
  FUZZ_UNBROKEN_MODEL_TOKEN,
  fuzzList,
} from '../../dev/fixtures/fuzz';
import type { FixtureModule } from '../../dev/fixtures/registry';
import type {
  AuthUser,
  HostItem,
  ProjectItem,
  TaskItem,
  WorktreeSetupProgressItem,
} from '../../lib/api';
import type { ModelTpsSnapshot } from '../../lib/modelTps';
import { normalizeThemePreset, type ThemeMode, type ThemePreset } from '../../lib/theme';
import type { WsPhaseSnapshot } from '../../lib/wsSupervisor';
import type { UnifiedSessionItem, WorkbenchSelection } from './sessionGrouping';

const BASE_ISO = '2026-12-29T15:30:00.000Z';

const MOCK_USER: AuthUser = {
  id: 'u-fixture',
  username: 'gordon',
  displayName: 'Gordon',
  preferences: {
    theme: 'dark',
    themePreset: 'song_zen',
    defaultCloneRootWindows: 'E:/githome',
    defaultCloneRootMac: '~/githome',
    dndEnabled: false,
    dndStart: '23:00',
    dndEnd: '08:00',
  },
  createdAt: BASE_ISO,
};

const MOCK_WS: WsPhaseSnapshot = {
  connected: true,
  phase: 'connected',
  rttMs: 18,
  attempt: 0,
  degraded: false,
};

const MOCK_HOSTS: HostItem[] = [
  {
    id: 'h-mac',
    name: 'MacBook-Pro',
    os: 'darwin',
    arch: 'arm64',
    version: '0.4.37',
    online: true,
    lastSeenAt: BASE_ISO,
    lastAckSeq: 120,
    metrics: {},
    clis: [
      { kind: 'codex', installed: true, version: '1.0.0' },
      { kind: 'claude', installed: true, version: '1.0.0' },
      { kind: 'antigravity', installed: true, version: '1.0.0' },
    ],
    cloneRoot: '~/githome',
    revokedAt: null,
    createdAt: BASE_ISO,
  },
  {
    id: 'h-win',
    name: 'WORKSTATION-WIN',
    os: 'win32',
    arch: 'x64',
    version: '0.4.37',
    online: true,
    lastSeenAt: BASE_ISO,
    lastAckSeq: 88,
    metrics: {},
    clis: [{ kind: 'codex', installed: true, version: '1.0.0' }],
    cloneRoot: 'E:/githome',
    revokedAt: null,
    createdAt: BASE_ISO,
  },
];

const MOCK_PROJECTS: ProjectItem[] = [
  {
    id: 'p-cc-mac',
    hostId: 'h-mac',
    name: 'CC-AGENT',
    repoPath: '/Users/gordon/githome/CC-AGENT',
    defaultBranch: 'main',
    safeCommands: ['pnpm test'],
    createdAt: BASE_ISO,
  },
  {
    id: 'p-cc-win',
    hostId: 'h-win',
    name: 'CC-AGENT',
    repoPath: 'E:/githome/CC-AGENT',
    defaultBranch: 'main',
    safeCommands: ['pnpm test'],
    createdAt: BASE_ISO,
  },
  {
    id: 'p-cpa',
    hostId: 'h-mac',
    name: 'cpa-domain',
    repoPath: '/Users/gordon/githome/cpa-domain',
    defaultBranch: 'main',
    safeCommands: [],
    createdAt: BASE_ISO,
  },
  {
    id: 'p-empty',
    hostId: 'h-mac',
    name: 'design-sandbox',
    repoPath: '/Users/gordon/githome/design-sandbox',
    defaultBranch: 'main',
    safeCommands: [],
    createdAt: BASE_ISO,
  },
];

function makeTaskMeta(id: string, branchName: string): Partial<TaskItem> {
  return {
    id,
    branchName,
  };
}

const MOCK_SESSIONS: UnifiedSessionItem[] = [
  {
    key: 'task:t-approve',
    kind: 'task',
    id: 't-approve',
    hostId: 'h-mac',
    projectId: 'p-cc-mac',
    projectLabel: 'CC-AGENT',
    harness: 'codex',
    title: '升级自优化流水线多切片门禁与回执卡片',
    subtitle: 'CC-AGENT',
    updatedAt: '2026-12-29T15:28:00.000Z',
    status: 'waiting_approval',
    lifecycleState: 'active',
    pinned: false,
    pinOrder: null,
    unread: true,
    originKind: 'managed',
    isWorktree: true,
    task: makeTaskMeta('t-approve', 'feat/visual-gate') as TaskItem,
  },
  {
    key: 'task:t-pinned',
    kind: 'task',
    id: 't-pinned',
    hostId: 'h-mac',
    projectId: 'p-cc-mac',
    projectLabel: 'CC-AGENT',
    harness: 'antigravity',
    title: '常驻自进化管家 · 持续诊断与规则蒸馏',
    subtitle: 'CC-AGENT',
    updatedAt: '2026-12-29T15:25:00.000Z',
    status: 'completed',
    lifecycleState: 'active',
    isResident: true,
    pinned: true,
    pinOrder: 1,
    unread: false,
    originKind: 'managed',
    task: makeTaskMeta('t-pinned', 'main') as TaskItem,
  },
  {
    key: 'task:t-running',
    kind: 'task',
    id: 't-running',
    hostId: 'h-mac',
    projectId: 'p-cc-mac',
    projectLabel: 'CC-AGENT',
    harness: 'claude',
    title: '提取侧边会话列表设计语言 v0 与夹具画廊基建',
    subtitle: 'CC-AGENT',
    updatedAt: '2026-12-29T15:29:00.000Z',
    status: 'running',
    activeWriting: true,
    lifecycleState: 'active',
    pinned: false,
    pinOrder: null,
    unread: false,
    originKind: 'managed',
    isWorktree: true,
    task: makeTaskMeta('t-running', 'feat/design-language-v0') as TaskItem,
  },
  {
    key: 'task:t-child',
    kind: 'task',
    id: 't-child',
    hostId: 'h-mac',
    projectId: 'p-cc-mac',
    projectLabel: 'CC-AGENT',
    harness: 'claude',
    title: '只读子代理：扫描 session-rail 样式层叠',
    subtitle: 'CC-AGENT',
    updatedAt: '2026-12-29T15:27:00.000Z',
    status: 'completed',
    lifecycleState: 'active',
    pinned: false,
    pinOrder: null,
    unread: false,
    originKind: 'managed',
    parentTaskId: 't-running',
    parentTitle: '提取侧边会话列表设计语言 v0 与夹具画廊基建',
  },
  {
    key: 'task:t-failed',
    kind: 'task',
    id: 't-failed',
    hostId: 'h-win',
    projectId: 'p-cc-win',
    projectLabel: 'CC-AGENT',
    harness: 'codex',
    title: 'Windows 宿主机跨平台路径归一化回归测试',
    subtitle: 'CC-AGENT',
    updatedAt: '2026-12-29T14:50:00.000Z',
    status: 'failed',
    lifecycleState: 'active',
    pinned: false,
    pinOrder: null,
    unread: true,
    originKind: 'managed',
    task: makeTaskMeta('t-failed', 'fix/win-path') as TaskItem,
  },
  {
    key: 'task:t-cpa',
    kind: 'task',
    id: 't-cpa',
    hostId: 'h-mac',
    projectId: 'p-cpa',
    projectLabel: 'cpa-domain',
    harness: 'codex',
    title: '整理云端预构建低内存部署脚本与健康检查',
    subtitle: 'cpa-domain',
    updatedAt: '2026-12-29T13:10:00.000Z',
    status: 'completed',
    lifecycleState: 'active',
    pinned: false,
    pinOrder: null,
    unread: false,
    originKind: 'managed',
    task: makeTaskMeta('t-cpa', 'main') as TaskItem,
  },
  {
    key: 'task:t-settled',
    kind: 'task',
    id: 't-settled',
    hostId: 'h-mac',
    projectId: 'p-cpa',
    projectLabel: 'cpa-domain',
    harness: 'codex',
    title: '历史已结案：修复证书自动续期通知',
    subtitle: 'cpa-domain',
    updatedAt: '2026-12-28T09:00:00.000Z',
    status: 'completed',
    lifecycleState: 'settled',
    pinned: false,
    pinOrder: null,
    unread: false,
    originKind: 'managed',
  },
];

const STRESS_SESSIONS: UnifiedSessionItem[] = [
  ...MOCK_SESSIONS,
  ...fuzzList<UnifiedSessionItem>(
    ({ index }) => ({
      key: `task:t-stress-${index}`,
      kind: 'task',
      id: `t-stress-${index}`,
      hostId: index % 2 === 0 ? 'h-mac' : 'h-win',
      projectId: index % 3 === 0 ? 'p-cpa' : index % 2 === 0 ? 'p-cc-mac' : 'p-cc-win',
      projectLabel: index % 3 === 0 ? 'cpa-domain' : 'CC-AGENT',
      harness: index % 3 === 0 ? 'claude' : 'codex',
      title:
        index % 2 === 0
          ? `[#${index + 1}] ${FUZZ_LONG_CJK_TITLE}`
          : `[#${index + 1}] ${FUZZ_UNBROKEN_MODEL_TOKEN}`,
      subtitle: index % 3 === 0 ? 'cpa-domain' : 'CC-AGENT',
      updatedAt: '2026-12-29T12:00:00.000Z',
      status: index % 5 === 0 ? 'failed' : index % 4 === 0 ? 'running' : 'completed',
      lifecycleState: index > 14 ? 'settled' : 'active',
      pinned: false,
      pinOrder: null,
      unread: index % 3 === 0,
      originKind: 'managed',
      isWorktree: index % 2 === 0,
      task: makeTaskMeta(`t-stress-${index}`, `feat/stress-branch-${index}-${FUZZ_UNBROKEN_MODEL_TOKEN.slice(0, 28)}`) as TaskItem,
    }),
    24,
  ),
];

const MOCK_TPS: Record<string, ModelTpsSnapshot> = {
  't-running': {
    tps: 68.4,
    totalTokens: 1420,
    elapsedMs: 20760,
    updatedAtMs: Date.now(),
    streaming: true,
  } as unknown as ModelTpsSnapshot,
};

const MOCK_WT_PROGRESS: Record<string, WorktreeSetupProgressItem> = {
  't-approve': {
    taskId: 't-approve',
    phase: 'installing',
    message: '正在链接隔离 Worktree 依赖…',
    updatedAt: BASE_ISO,
  } as WorktreeSetupProgressItem,
};

interface SidebarStageProps {
  mode?: 'lifecycle' | 'project';
  width?: number;
  sessions?: UnifiedSessionItem[];
  sessionsReady?: boolean;
  sessionsError?: string | null;
  selection?: WorkbenchSelection;
  sidebarCollapsed?: boolean;
  omitOpenAddProject?: boolean;
  autoClickQuickAdd?: boolean;
}

function SidebarFixtureStage({
  mode = 'lifecycle',
  width = 268,
  sessions = MOCK_SESSIONS,
  sessionsReady = true,
  sessionsError = null,
  selection = { kind: 'task', id: 't-running' },
  sidebarCollapsed = false,
  omitOpenAddProject = false,
  autoClickQuickAdd = false,
}: SidebarStageProps): ReactNode {
  try {
    localStorage.setItem('cc_sidebar_mode_v1', mode);
    localStorage.setItem('cc_sidebar_w_v3', String(width));
  } catch {
    // ignore storage limits
  }

  const docTheme: ThemeMode =
    document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
  const docPreset: ThemePreset = normalizeThemePreset(
    document.documentElement.getAttribute('data-theme-preset'),
  );

  useEffect(() => {
    if (!autoClickQuickAdd) return;
    const btn = document.querySelector<HTMLButtonElement>(
      '.cc-sidebar-cta-row > button:nth-child(2)',
    );
    btn?.click();
  }, [autoClickQuickAdd]);

  return (
    <div style={{ height: '100vh', overflow: 'hidden' }}>
      <AppShell
        key={`${mode}-${width}-${sidebarCollapsed}-${omitOpenAddProject}`}
        sessionsReady={sessionsReady}
        sessionsError={sessionsError}
        onRetrySessions={async () => {}}
        user={MOCK_USER}
        theme={docTheme}
        themePreset={docPreset}
        wsSnapshot={MOCK_WS}
        hosts={MOCK_HOSTS}
        projects={MOCK_PROJECTS}
        unifiedSessions={sessions}
        worktreeProgressByTask={MOCK_WT_PROGRESS}
        sessionTpsByTaskId={MOCK_TPS}
        pendingApprovalCount={1}
        selectedHostId="h-mac"
        selection={selection}
        sidebarCollapsed={sidebarCollapsed}
        onToggleSidebarCollapsed={() => {}}
        onSelectHost={() => {}}
        onSelectSession={() => {}}
        onFocusProject={() => {}}
        onTogglePin={() => {}}
        onToggleSettle={() => {}}
        onRenameSession={() => {}}
        onSnoozeSession={() => {}}
        onBatchSettleCompleted={() => {}}
        onDropFilesOnSession={() => {}}
        onRestartThread={() => {}}
        onDiscoverProjects={() => {}}
        onProjectCreated={() => {}}
        onOpenAddProject={omitOpenAddProject ? undefined : () => {}}
        onOpenNewTask={() => {}}
        onOpenSettings={() => {}}
        onOpenJumpPalette={() => {}}
        onOpenShortcutsHelp={() => {}}
        onOpenSecondaryView={() => {}}
        onProbeOrReconnect={() => {}}
        onToggleTheme={() => {}}
        onSelectThemePreset={() => {}}
        onLogout={() => {}}
      >
        <div
          style={{
            padding: 24,
            color: 'var(--dim)',
            fontSize: 'var(--fs-meta, 12px)',
          }}
        >
          主工作区占位（本夹具聚焦左侧会话栏 `.session-rail`）
        </div>
      </AppShell>
    </div>
  );
}

export const fixture: FixtureModule = {
  fixtureId: 'session-sidebar',
  title: '标杆组件 · 侧边会话列表 (Session Rail)',
  description: '涵盖按状态/按项目双视图、选中/未读/运行中/审批/失败/空态/加载失败/220px窄栏与移动抽屉。',
  kind: 'component',
  auditRootSelector: '.session-rail',
  states: [
    {
      id: 'lifecycle-default',
      title: '按状态视图（默认）',
      render: () => <SidebarFixtureStage mode="lifecycle" />,
    },
    {
      id: 'project-default',
      title: '按项目视图（多主机同名项目 + 空项目）',
      render: () => (
        <SidebarFixtureStage mode="project" selection={{ kind: 'task', id: 't-running' }} />
      ),
    },
    {
      id: 'selected-and-unread',
      title: '选中态 + 未读点',
      render: () => (
        <SidebarFixtureStage mode="lifecycle" selection={{ kind: 'task', id: 't-approve' }} />
      ),
    },
    {
      id: 'narrow-220',
      title: '220px 最小栏宽极限',
      viewport: 'desktop',
      render: () => (
        <SidebarFixtureStage
          mode="lifecycle"
          width={220}
          selection={{ kind: 'task', id: 't-approve' }}
        />
      ),
    },
    {
      id: 'empty-zero',
      title: '零会话空态',
      render: () => <SidebarFixtureStage mode="lifecycle" sessions={[]} />,
    },
    {
      id: 'loading',
      title: '初次加载中',
      render: () => (
        <SidebarFixtureStage mode="lifecycle" sessions={[]} sessionsReady={false} />
      ),
    },
    {
      id: 'load-error',
      title: '初次加载失败 + 重试',
      render: () => (
        <SidebarFixtureStage
          mode="lifecycle"
          sessions={[]}
          sessionsReady={false}
          sessionsError="连接云端会话列表超时（HTTP 504）"
        />
      ),
    },
    {
      id: 'refresh-error-with-rows',
      title: '已有会话时刷新失败',
      render: () => (
        <SidebarFixtureStage
          mode="lifecycle"
          sessions={MOCK_SESSIONS}
          sessionsReady={true}
          sessionsError="网络抖动：会话增量同步失败"
        />
      ),
    },
    {
      id: 'collapsed-rail',
      title: '桌面收起态 52px 迷你栏',
      viewport: 'desktop',
      render: () => <SidebarFixtureStage mode="lifecycle" sidebarCollapsed />,
    },
    {
      id: 'quick-add-project',
      title: '内联快速登记项目表单',
      render: () => (
        <SidebarFixtureStage mode="lifecycle" omitOpenAddProject autoClickQuickAdd />
      ),
    },
    {
      id: 'stress-high-entropy',
      title: '高熵压力 · 30+ 超长标题与无空格标识会话',
      stress: true,
      render: () => (
        <SidebarFixtureStage mode="lifecycle" sessions={STRESS_SESSIONS} sessionsReady={true} />
      ),
    },
  ],
  interactions: [
    {
      id: 'row-hover-lifecycle',
      title: '会话行悬停（按状态视图）',
      stateId: 'lifecycle-default',
      action: 'hover',
      selector: '.session-rail .v3-thread-row:not(.selected)',
      viewport: 'desktop',
    },
    {
      id: 'row-hover-project',
      title: '会话行悬停（按项目视图）',
      stateId: 'project-default',
      action: 'hover',
      selector: '.session-rail .session-project .v3-thread-row:not(.selected)',
      viewport: 'desktop',
    },
    {
      id: 'row-focus-visible',
      title: '键盘焦点环与引擎徽标显露',
      stateId: 'lifecycle-default',
      action: 'focus',
      selector: '.session-rail .v3-thread-row:not(.selected)',
      viewport: 'desktop',
    },
    {
      id: 'row-context-menu',
      title: '桌面右键菜单展开',
      stateId: 'lifecycle-default',
      action: 'contextMenu',
      selector: '.session-rail .v3-thread-row:not(.selected)',
      viewport: 'desktop',
    },
    {
      id: 'filters-disclosure',
      title: '辅助筛选折叠面板展开',
      stateId: 'lifecycle-default',
      action: 'click',
      selector: '.session-rail .session-modes button[aria-expanded]',
      viewport: 'desktop',
      filmstrip: { durationMs: 180, steps: 4 },
    },
    {
      id: 'mobile-long-press-sheet',
      title: '移动端长按行唤起底部操作面板',
      stateId: 'lifecycle-default',
      action: 'longPress',
      selector: '.session-rail .v3-thread-row',
      viewport: '375',
    },
  ],
};

export default fixture;
