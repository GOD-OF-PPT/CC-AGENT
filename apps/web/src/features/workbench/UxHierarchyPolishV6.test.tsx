// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from '../../components/layout/AppShell';
import {
  tasksApi,
  type AuthUser,
  type HostItem,
  type QuotaStateItem,
  type TaskItem,
} from '../../lib/api';
import { formatQuotaRemainingWithUsed, resolveQuotaDisplay } from '../../lib/quotaDisplay';
import { JumpPaletteModal } from '../modals/JumpPaletteModal';
import { DiffReviewView } from '../review/DiffReviewView';
import { isSupervisorWakeText } from './ConversationTimeline';

const NOW_ISO = '2026-12-19T12:00:00.000Z';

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

const HOST: HostItem = {
  id: 'h1',
  name: 'MacStudio-M4-Max',
  os: 'darwin',
  arch: 'arm64',
  version: '0.4.20',
  online: true,
  lastSeenAt: NOW_ISO,
  lastAckSeq: 1,
  metrics: {},
  clis: [{ kind: 'codex', installed: true, version: '0.171.0' }],
  cloneRoot: '~/githome',
  revokedAt: null,
  createdAt: NOW_ISO,
};

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('v6 UX Hierarchy & Reachability Polish regressions', () => {
  it('UX-11: formats multi-window Codex quota consistently without mixing weekly remaining with 5h used', () => {
    const q: QuotaStateItem = {
      id: 'q_codex',
      hostId: 'h1',
      harness: 'codex',
      modelKey: 'codex-account',
      usedPercent: 62,
      status: 'normal',
      resetAt: new Date(Date.now() + 120 * 60_000).toISOString(),
      source: 'active_rpc',
      detail: {
        primaryUsedPercent: 62,
        windowDurationMins: 300,
        secondaryUsedPercent: 78,
        secondaryWindowDurationMins: 10080,
      },
      updatedAt: NOW_ISO,
    };
    const disp = resolveQuotaDisplay(q, Date.now());
    const text = formatQuotaRemainingWithUsed(disp);
    expect(text).toContain('周配额剩余 22%（已用 78%）');
    expect(text).toContain('剩余 38%');
    expect(text).not.toContain('剩余 22%（已用 62%）');
  });

  it('UX-08: detects [SUPERVISOR_WAKE] prompts so they fold cleanly as internal system rows', () => {
    expect(isSupervisorWakeText('[SUPERVISOR_WAKE] reason=periodic note="定时巡检"')).toBe(true);
    expect(isSupervisorWakeText('  [supervisor_wake] reason=stall')).toBe(true);
    expect(isSupervisorWakeText('帮我优化一下顶栏布局')).toBe(false);
  });

  it('UX-03: collapsed 52px desktop mini-rail provides native title tooltips on every button and includes theme toggle', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <AppShell
          user={USER}
          theme="light"
          themePreset="song_zen"
          wsSnapshot={{ connected: true, phase: 'connected', rttMs: 12, attempt: 0, degraded: false }}
          hosts={[HOST]}
          projects={[]}
          unifiedSessions={[]}
          pendingApprovalCount={1}
          selectedHostId="h1"
          selection={{ kind: 'new', projectId: null }}
          sidebarCollapsed={true}
          onSelectHost={vi.fn()}
          onSelectSession={vi.fn()}
          onTogglePin={vi.fn()}
          onToggleSettle={vi.fn()}
          onOpenAddProject={vi.fn()}
          onOpenNewTask={vi.fn()}
          onOpenSettings={vi.fn()}
          onOpenJumpPalette={vi.fn()}
          onOpenSecondaryView={vi.fn()}
          onOpenShortcutsHelp={vi.fn()}
          onProbeOrReconnect={vi.fn()}
          onToggleTheme={vi.fn()}
          onSelectThemePreset={vi.fn()}
          onLogout={vi.fn()}
        >
          <div>main</div>
        </AppShell>,
      );
    });

    const miniRailBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('.v5-desktop-mini-rail button'));
    expect(miniRailBtns.length).toBeGreaterThanOrEqual(14);
    for (const btn of miniRailBtns) {
      const hasDataTip = Boolean(btn.getAttribute('data-tip'));
      const hasTitle = Boolean(btn.getAttribute('title'));
      expect(hasDataTip || hasTitle).toBe(true);
      // Avoid native browser tooltip overlapping CSS data-tip tooltip
      expect(hasDataTip && hasTitle).toBe(false);
    }
    const themeToggleBtn = miniRailBtns.find((b) => (b.getAttribute('aria-label') || '').includes('切换'));
    expect(themeToggleBtn).toBeTruthy();

    act(() => root.unmount());
  });

  it('UX-16: DiffReviewView guards malformed diff files lacking lines array without crashing', async () => {
    vi.spyOn(tasksApi, 'diff').mockResolvedValue({
      files: [
        {
          path: 'assets/logo.png',
          status: 'modified',
          additions: 0,
          deletions: 0,
          lines: undefined as unknown as [],
        },
      ],
      totalAdditions: 0,
      totalDeletions: 0,
    });
    const task: TaskItem = {
      id: 't_diff',
      projectId: 'p1',
      hostId: 'h1',
      title: 'Binary Diff Guard Test',
      description: '',
      mode: 'worktree',
      harness: 'codex',
      model: 'gpt-6.2-sol',
      effort: 'high',
      permissionLevel: 'auto_in_worktree',
      status: 'review',
      baseBranch: 'main',
      branchName: 'feat/test',
      worktreePath: '/tmp/wt',
      queueOrder: 0,
      queuedOffline: false,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <DiffReviewView
          task={task}
          comments={[]}
          onRefresh={vi.fn(async () => {})}
        />,
      );
    });

    expect(container.textContent).toContain('logo.png');
    act(() => root.unmount());
  });

  it('UX-27: JumpPaletteModal renders only a single right-side badge per command row', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <JumpPaletteModal
          open
          initialMode="commands"
          unifiedSessions={[]}
          activeTaskId={null}
          activeProjectId={null}
          onClose={vi.fn()}
          onSelectSession={vi.fn()}
          onOpenWorkspaceFile={vi.fn()}
          onOpenNewTask={vi.fn()}
          onOpenAddProject={vi.fn()}
          onOpenSettings={vi.fn()}
          onOpenSecondaryView={vi.fn()}
          onToggleSidebar={vi.fn()}
          onToggleTheme={vi.fn()}
          onToggleInspector={vi.fn()}
          onOpenTerminal={vi.fn()}
        />,
      );
    });

    const rows = Array.from(container.querySelectorAll('.v3-jump-row'));
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const badges = row.querySelectorAll('.v3-kbd, .v3-meta-tag');
      expect(badges.length).toBeLessThanOrEqual(1);
    }

    act(() => root.unmount());
  });
});
