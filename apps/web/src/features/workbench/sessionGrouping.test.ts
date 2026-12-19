import { describe, expect, it } from 'vitest';
import type { ExternalSessionItem, ProjectItem, TaskItem } from '../../lib/api';
import {
  buildUnifiedSessions,
  countSessionsByHarness,
  formatSessionCountBadge,
  matchExternalToProject,
  nestChildSessions,
  partitionLifecycleBuckets,
  rankThreadsForJumpPalette,
} from './sessionGrouping';

const PROJECTS: ProjectItem[] = [
  {
    id: 'prj_1',
    hostId: 'h_1',
    name: 'CC-AGENT',
    repoPath: 'E:\\githome\\CC-AGENT',
    defaultBranch: 'main',
    safeCommands: [],
    createdAt: '2026-12-08T00:00:00Z',
  },
];

describe('sessionGrouping unified Thread model & Jump Palette ranking', () => {
  it('deduplicates external sessions matched by originExternalId and strips legacy [接管] prefix', () => {
    const tasks: TaskItem[] = [
      {
        id: 't-100',
        projectId: 'prj_1',
        hostId: 'h_1',
        title: '[接管] 修复重连探活',
        description: '',
        status: 'running',
        mode: 'main_dir',
        branchName: 'main',
        worktreePath: 'E:\\githome\\CC-AGENT',
        baseBranch: 'main',
        harness: 'claude',
        model: 'opus',
        effort: 'high',
        permissionLevel: 'auto_in_worktree',
        queueOrder: 0,
        queuedOffline: false,
        source: 'external_takeover',
        originKind: 'external_resumed',
        originExternalId: 'ext-abc',
        lifecycleState: 'active',
        pinnedAt: '2026-12-08T01:00:00Z',
        lastVisitedAt: '2026-12-08T01:00:00Z',
        createdAt: '2026-12-08T01:00:00Z',
        updatedAt: '2026-12-08T02:00:00Z',
      },
    ];
    const exts: ExternalSessionItem[] = [
      {
        id: 'ext_row_1',
        hostId: 'h_1',
        harness: 'claude',
        externalId: 'ext-abc',
        title: '修复重连探活',
        cwd: 'E:\\githome\\CC-AGENT',
        updatedAt: '2026-12-08T01:30:00Z',
        activeWriting: false,
        syncedAt: '2026-12-08T01:30:00Z',
      },
      {
        id: 'ext_row_2',
        hostId: 'h_1',
        harness: 'codex',
        externalId: 'ext-xyz',
        title: '独立本地 Codex 会话',
        cwd: 'E:\\githome\\CC-AGENT',
        updatedAt: '2026-12-08T01:40:00Z',
        activeWriting: false,
        syncedAt: '2026-12-08T01:40:00Z',
      },
    ];

    const unified = buildUnifiedSessions(tasks, exts, PROJECTS);
    expect(unified).toHaveLength(2);
    const resumed = unified.find((u) => u.id === 't-100')!;
    expect(resumed.title).toBe('修复重连探活');
    expect(resumed.pinned).toBe(true);
    expect(resumed.unread).toBe(true);
    expect(resumed.originKind).toBe('external_resumed');
  });

  it('ranks approval > working > failed/unread > idle > settled for Jump Palette', () => {
    const base: TaskItem = {
      id: 't-base',
      projectId: 'prj_1',
      hostId: 'h_1',
      title: 'Base',
      description: '',
      status: 'completed',
      mode: 'worktree',
      branchName: 'main',
      worktreePath: 'E:\\githome\\CC-AGENT',
      baseBranch: 'main',
      harness: 'codex',
      model: 'gpt',
      effort: 'high',
      permissionLevel: 'auto_in_worktree',
      queueOrder: 0,
      queuedOffline: false,
      lifecycleState: 'active',
      lastVisitedAt: '2026-12-08T03:00:00Z',
      createdAt: '2026-12-08T01:00:00Z',
      updatedAt: '2026-12-08T02:00:00Z',
    };
    const unified = buildUnifiedSessions(
      [
        { ...base, id: 't-settled', title: 'Settled', lifecycleState: 'settled', status: 'completed' },
        { ...base, id: 't-idle', title: 'Idle', status: 'completed' },
        { ...base, id: 't-working', title: 'Working', status: 'running' },
        { ...base, id: 't-approval', title: 'Needs Approval', status: 'waiting_approval' },
      ],
      [],
      PROJECTS,
    );
    const ranked = rankThreadsForJumpPalette(unified);
    expect(ranked.map((r) => r.id)).toEqual(['t-approval', 't-working', 't-idle', 't-settled']);
  });

  it('prefers the longest most-specific project repoPath when parent and child directories are both registered', () => {
    const nestedProjects: ProjectItem[] = [
      {
        id: 'prj_parent',
        hostId: 'h_1',
        name: 'githome',
        repoPath: 'E:/githome',
        defaultBranch: 'main',
        safeCommands: [],
        createdAt: '2026-12-08T00:00:00Z',
      },
      {
        id: 'prj_child',
        hostId: 'h_1',
        name: 'jx3-brain',
        repoPath: 'E:/githome/jx3-brain',
        defaultBranch: 'main',
        safeCommands: [],
        createdAt: '2026-12-08T01:00:00Z',
      },
    ];
    const ext: ExternalSessionItem = {
      id: 'ext_brain',
      hostId: 'h_1',
      harness: 'codex',
      externalId: '01a254cc-8572-7ec2-ba78-9c3cbee011a7',
      title: '梳理项目大脑跨部门调用需求',
      cwd: 'E:\\githome\\jx3-brain',
      updatedAt: '2026-12-08T11:34:00Z',
      activeWriting: false,
      syncedAt: '2026-12-08T11:35:00Z',
    };
    const matched = matchExternalToProject(ext, nestedProjects);
    expect(matched.project?.id).toBe('prj_child');
    expect(matched.project?.name).toBe('jx3-brain');
  });

  it('partitions attention-first lifecycle buckets with needs_you on top and respects pinOrder', () => {
    const base: TaskItem = {
      id: 't-base',
      projectId: 'prj_1',
      hostId: 'h_1',
      title: 'Base',
      description: '',
      status: 'completed',
      mode: 'worktree',
      branchName: 'main',
      worktreePath: 'E:\\githome\\CC-AGENT',
      baseBranch: 'main',
      harness: 'codex',
      model: 'gpt',
      effort: 'high',
      permissionLevel: 'auto_in_worktree',
      queueOrder: 0,
      queuedOffline: false,
      lifecycleState: 'active',
      lastVisitedAt: '2026-12-08T03:00:00Z',
      createdAt: '2026-12-08T01:00:00Z',
      updatedAt: '2026-12-08T02:00:00Z',
    };
    const nowMs = Date.parse('2026-12-08T10:00:00Z');
    const unified = buildUnifiedSessions(
      [
        { ...base, id: 't-idle', title: 'Idle' },
        { ...base, id: 't-run', title: 'Running', status: 'running' },
        { ...base, id: 't-pin-2', title: 'Pin 2', pinnedAt: '2026-12-08T01:00:00Z', pinOrder: 2, updatedAt: '2026-12-08T09:00:00Z' },
        { ...base, id: 't-pin-1', title: 'Pin 1', pinnedAt: '2026-12-08T01:00:00Z', pinOrder: 1, updatedAt: '2026-12-08T01:00:00Z' },
        { ...base, id: 't-approve', title: 'Approve', status: 'waiting_approval' },
        { ...base, id: 't-snoozed', title: 'Snoozed' },
        { ...base, id: 't-settled', title: 'Settled', lifecycleState: 'settled' },
      ],
      [],
      PROJECTS,
      {
        snoozedUntilByKey: {
          'task:t-snoozed': nowMs + 3_600_000,
        },
      },
    );

    const buckets = partitionLifecycleBuckets(unified, nowMs);
    expect(buckets.map((b) => b.key)).toEqual([
      'needs_you',
      'pinned',
      'working',
      'active',
      'snoozed',
      'settled',
    ]);
    expect(buckets[0]!.rows.map((r) => r.id)).toEqual(['t-approve']);
    expect(buckets[1]!.rows.map((r) => r.id)).toEqual(['t-pin-1', 't-pin-2']);
    expect(buckets[2]!.rows.map((r) => r.id)).toEqual(['t-run']);
    expect(buckets[3]!.rows.map((r) => r.id)).toEqual(['t-idle']);
    expect(buckets[4]!.rows.map((r) => r.id)).toEqual(['t-snoozed']);
  });

  it('surfaces activeWriting external Codex sessions in working above active and skips empty Droid New Session probes', () => {
    const exts: ExternalSessionItem[] = [
      {
        id: 'ext_codex_live',
        hostId: 'h_1',
        harness: 'codex',
        externalId: 'codex-live-1',
        title: '剑网3项目大脑跨部门调用需求',
        cwd: 'E:\\githome\\CC-AGENT',
        updatedAt: '2026-12-09T02:30:00Z',
        activeWriting: true,
        syncedAt: '2026-12-09T02:30:00Z',
      },
      {
        id: 'ext_codex_idle',
        hostId: 'h_1',
        harness: 'codex',
        externalId: 'codex-idle-1',
        title: '历史空闲会话',
        cwd: 'E:\\githome\\CC-AGENT',
        updatedAt: '2026-12-09T01:00:00Z',
        activeWriting: false,
        syncedAt: '2026-12-09T02:30:00Z',
      },
      {
        id: 'ext_droid_probe',
        hostId: 'h_1',
        harness: 'droid',
        externalId: 'droid-empty-probe',
        title: 'New Session',
        cwd: 'E:/githome',
        updatedAt: '2026-12-09T02:31:00Z',
        activeWriting: false,
        snippet: null,
        syncedAt: '2026-12-09T02:31:00Z',
      },
    ];
    const unified = buildUnifiedSessions([], exts, PROJECTS);
    expect(unified.map((u) => u.id)).toEqual(['ext_codex_live', 'ext_codex_idle']);
    const buckets = partitionLifecycleBuckets(unified, Date.parse('2026-12-09T02:32:00Z'));
    expect(buckets.map((b) => b.key)).toEqual(['working', 'active']);
    expect(buckets[0]!.label).toBe('运行中');
    expect(buckets[0]!.rows.map((r) => r.id)).toEqual(['ext_codex_live']);
    expect(buckets[1]!.rows.map((r) => r.id)).toEqual(['ext_codex_idle']);
  });

  it('auto-wakes snoozed threads on waiting_approval or failed status', () => {
    const base: TaskItem = {
      id: 't-base',
      projectId: 'prj_1',
      hostId: 'h_1',
      title: 'Base',
      description: '',
      status: 'waiting_approval',
      mode: 'worktree',
      branchName: 'main',
      worktreePath: 'E:\\githome\\CC-AGENT',
      baseBranch: 'main',
      harness: 'claude',
      model: 'opus',
      effort: 'high',
      permissionLevel: 'auto_in_worktree',
      queueOrder: 0,
      queuedOffline: false,
      lifecycleState: 'active',
      createdAt: '2026-12-08T01:00:00Z',
      updatedAt: '2026-12-08T02:00:00Z',
    };
    const nowMs = Date.parse('2026-12-08T10:00:00Z');
    const unified = buildUnifiedSessions(
      [
        { ...base, id: 't-woke-approve', status: 'waiting_approval' },
        { ...base, id: 't-woke-fail', status: 'failed' },
      ],
      [],
      PROJECTS,
      {
        snoozedUntilByKey: {
          'task:t-woke-approve': 0,
          'task:t-woke-fail': nowMs + 3_600_000,
        },
      },
    );
    const buckets = partitionLifecycleBuckets(unified, nowMs);
    expect(buckets.find((b) => b.key === 'snoozed')).toBeUndefined();
    expect(buckets.find((b) => b.key === 'needs_you')?.rows.map((r) => r.id)).toEqual(['t-woke-approve']);
    expect(buckets.find((b) => b.key === 'active')?.rows.map((r) => r.id)).toEqual(['t-woke-fail']);
  });

  it('nests child subagent tasks under parentTaskId and keeps orphan children visible at top level', () => {
    const base: TaskItem = {
      id: 't-base',
      projectId: 'prj_1',
      hostId: 'h_1',
      title: 'Base',
      description: '',
      status: 'completed',
      mode: 'worktree',
      branchName: 'main',
      worktreePath: 'E:\\githome\\CC-AGENT',
      baseBranch: 'main',
      harness: 'codex',
      model: 'gpt',
      effort: 'high',
      permissionLevel: 'auto_in_worktree',
      queueOrder: 0,
      queuedOffline: false,
      lifecycleState: 'active',
      createdAt: '2026-12-08T01:00:00Z',
      updatedAt: '2026-12-08T02:00:00Z',
    };
    const unified = buildUnifiedSessions(
      [
        { ...base, id: 't-parent', title: 'Parent' },
        { ...base, id: 't-child-1', title: 'Child 1', parentTaskId: 't-parent', role: 'implementer' },
        { ...base, id: 't-orphan-child', title: 'Orphan', parentTaskId: 't-missing-parent', role: 'reviewer' },
      ],
      [],
      PROJECTS,
    );
    const nested = nestChildSessions(unified);
    expect(nested.map((n) => n.root.id)).toEqual(['t-parent', 't-orphan-child']);
    expect(nested[0]!.children.map((c) => c.id)).toEqual(['t-child-1']);
    expect(nested[1]!.children).toHaveLength(0);
  });

  it('deduplicates multiple resumed TaskItems sharing the same (hostId, harness, externalId) and keeps the canonical row', () => {
    const base: TaskItem = {
      id: 't-dup-base',
      projectId: 'prj_1',
      hostId: 'h_1',
      title: '[接管] Read Codex goal objective',
      description: '',
      status: 'failed',
      mode: 'main_dir',
      branchName: 'main',
      worktreePath: 'E:\\githome\\CC-AGENT',
      baseBranch: 'main',
      harness: 'codex',
      model: 'gpt-5.3-codex',
      effort: 'high',
      permissionLevel: 'auto_in_worktree',
      queueOrder: 0,
      queuedOffline: false,
      source: 'external_takeover',
      originKind: 'managed',
      originExternalId: null,
      sourceRef: { externalId: 'ext-dup-1', externalSessionId: 'ext_row_dup' },
      lifecycleState: 'active',
      createdAt: '2026-12-08T01:58:27Z',
      updatedAt: '2026-12-08T01:58:27Z',
    };
    const tasks: TaskItem[] = [
      { ...base, id: 't-dup-failed-old', status: 'failed', updatedAt: '2026-12-08T01:58:27Z' },
      { ...base, id: 't-dup-review-winner', status: 'review', originKind: 'external_resumed', originExternalId: 'ext-dup-1', updatedAt: '2026-12-08T01:58:30Z' },
      { ...base, id: 't-dup-failed-newer', status: 'failed', updatedAt: '2026-12-08T01:58:39Z' },
    ];
    const exts: ExternalSessionItem[] = [
      {
        id: 'ext_row_dup',
        hostId: 'h_1',
        harness: 'codex',
        externalId: 'ext-dup-1',
        title: 'Read Codex goal objective',
        cwd: 'E:\\githome\\CC-AGENT',
        updatedAt: '2026-12-08T01:55:26Z',
        activeWriting: false,
        syncedAt: '2026-12-08T01:55:26Z',
      },
    ];

    const unified = buildUnifiedSessions(tasks, exts, PROJECTS);
    expect(unified).toHaveLength(1);
    expect(unified[0]!.id).toBe('t-dup-review-winner');
    expect(unified[0]!.title).toBe('Read Codex goal objective');
  });

  it('formats harness session count badges with 99+ cap and tallies counts by harness', () => {
    expect(formatSessionCountBadge(0)).toBe('0');
    expect(formatSessionCountBadge(-5)).toBe('0');
    expect(formatSessionCountBadge(1)).toBe('1');
    expect(formatSessionCountBadge(99)).toBe('99');
    expect(formatSessionCountBadge(100)).toBe('99+');
    expect(formatSessionCountBadge(245)).toBe('99+');

    const mockItems = [
      ...Array.from({ length: 105 }, () => ({ harness: 'codex' as const })),
      ...Array.from({ length: 12 }, () => ({ harness: 'droid' as const })),
      ...Array.from({ length: 4 }, () => ({ harness: 'claude' as const })),
      ...Array.from({ length: 2 }, () => ({ harness: 'antigravity' as const })),
    ];
    const counts = countSessionsByHarness(mockItems);
    expect(counts.total).toBe(123);
    expect(counts.byHarness).toEqual({
      codex: 105,
      droid: 12,
      claude: 4,
      antigravity: 2,
      dsh: 0,
      pty: 0,
    });
    expect(formatSessionCountBadge(counts.total)).toBe('99+');
    expect(formatSessionCountBadge(counts.byHarness.codex)).toBe('99+');
    expect(formatSessionCountBadge(counts.byHarness.droid)).toBe('12');
    expect(formatSessionCountBadge(counts.byHarness.claude)).toBe('4');
    expect(formatSessionCountBadge(counts.byHarness.antigravity)).toBe('2');
  });

  it('clears activeWriting and moves external sessions out of working when their host is offline', () => {
    const exts: ExternalSessionItem[] = [
      {
        id: 'ext_offline_host',
        hostId: 'h_1',
        harness: 'codex',
        externalId: 'codex-offline-1',
        title: '推栏 48｜独立验收',
        cwd: 'E:\\githome\\CC-AGENT',
        updatedAt: '2026-12-09T14:29:09Z',
        activeWriting: true,
        syncedAt: '2026-12-09T14:29:16Z',
      },
      {
        id: 'ext_online_host',
        hostId: 'h_2',
        harness: 'codex',
        externalId: 'codex-online-1',
        title: 'Online Host Session',
        cwd: 'E:\\githome\\other',
        updatedAt: '2026-12-09T14:29:10Z',
        activeWriting: true,
        syncedAt: '2026-12-09T14:29:16Z',
      },
    ];

    const unified = buildUnifiedSessions([], exts, PROJECTS, {
      offlineHostIds: new Set(['h_1']),
    });
    const offlineRow = unified.find((u) => u.id === 'ext_offline_host');
    const onlineRow = unified.find((u) => u.id === 'ext_online_host');
    expect(offlineRow?.activeWriting).toBe(false);
    expect(onlineRow?.activeWriting).toBe(true);

    const buckets = partitionLifecycleBuckets(unified);
    const working = buckets.find((b) => b.key === 'working');
    const active = buckets.find((b) => b.key === 'active');
    expect(working?.rows.map((r) => r.id)).toEqual(['ext_online_host']);
    expect(active?.rows.map((r) => r.id)).toEqual(['ext_offline_host']);
  });

  it('deduplicates identical running task IDs so concurrent WS refresh and optimistic prepend never show duplicate rows', () => {
    const runningTask: TaskItem = {
      id: 't-dup-running',
      projectId: 'proj_chat_h_1',
      hostId: 'h_1',
      title: 'hi',
      description: 'hi',
      status: 'running',
      mode: 'main_dir',
      branchName: null,
      worktreePath: 'E:/githome',
      baseBranch: 'main',
      harness: 'droid',
      model: 'qwen4-heretic-ud-iq4-xs-v2',
      effort: 'high',
      permissionLevel: 'auto_in_worktree',
      queueOrder: 1,
      queuedOffline: false,
      lifecycleState: 'active',
      createdAt: '2026-12-12T13:36:15Z',
      updatedAt: '2026-12-12T13:36:15Z',
    };
    const unified = buildUnifiedSessions([runningTask, { ...runningTask }], [], PROJECTS);
    expect(unified.filter((u) => u.id === 't-dup-running')).toHaveLength(1);
    const buckets = partitionLifecycleBuckets(unified);
    expect(buckets.find((b) => b.key === 'working')?.rows.map((r) => r.id)).toEqual(['t-dup-running']);
  });

  it('deduplicates original codex external session even after managed task switched harness to droid', () => {
    const switchedTask: TaskItem = {
      id: 't-d1694dd2',
      projectId: 'prj_1',
      hostId: 'h_1',
      title: '推栏全量召回｜总控｜63 项',
      description: '',
      status: 'review',
      mode: 'main_dir',
      branchName: 'main',
      worktreePath: 'E:\\githome\\CC-AGENT',
      baseBranch: 'main',
      harness: 'droid',
      originalHarness: 'codex',
      originKind: 'external_resumed',
      originExternalId: '01a21ba0-16ca-7270-9eb7-c0dd937e51be',
      model: 'deepseek-v4.1-flash-1017',
      effort: 'high',
      permissionLevel: 'full_auto',
      queueOrder: 0,
      queuedOffline: false,
      lifecycleState: 'active',
      createdAt: '2026-12-18T00:00:00Z',
      updatedAt: '2026-12-18T10:13:57Z',
    };
    const exts: ExternalSessionItem[] = [
      {
        id: 'ext_orig_codex',
        hostId: 'h_1',
        harness: 'codex',
        externalId: '01a21ba0-16ca-7270-9eb7-c0dd937e51be',
        title: '推栏全量召回｜总控｜63 项',
        cwd: 'E:\\githome\\CC-AGENT',
        updatedAt: '2026-12-18T07:50:00Z',
        activeWriting: false,
        syncedAt: '2026-12-18T10:44:00Z',
      },
    ];
    const unified = buildUnifiedSessions([switchedTask], exts, PROJECTS);
    expect(unified.map((u) => u.id)).toEqual(['t-d1694dd2']);
  });

  it('surfaces diverged Antigravity Desktop external sessions with dedicated subtitle even when previously taken over', () => {
    const forkedTask: TaskItem = {
      id: 't-c5b710ef',
      projectId: 'prj_1',
      hostId: 'h_1',
      title: '移动端交互缺陷检查',
      description: '',
      status: 'completed',
      mode: 'main_dir',
      branchName: 'main',
      worktreePath: 'E:\\githome\\CC-AGENT',
      baseBranch: 'main',
      harness: 'antigravity',
      originalHarness: 'antigravity',
      originKind: 'external_resumed',
      originExternalId: 'c7cac69b-51b0-40c6-b9a4-0bb9431de0b8',
      model: 'gemini-4-neon',
      effort: 'high',
      permissionLevel: 'full_auto',
      queueOrder: 0,
      queuedOffline: false,
      lifecycleState: 'active',
      createdAt: '2026-12-19T00:17:36Z',
      updatedAt: '2026-12-19T08:11:04Z',
    };
    const exts: ExternalSessionItem[] = [
      {
        id: 'ext_fde3bcd5414a',
        hostId: 'h_1',
        harness: 'antigravity',
        externalId: 'c7cac69b-51b0-40c6-b9a4-0bb9431de0b8',
        title: '移动端交互缺陷检查',
        cwd: 'E:\\githome\\CC-AGENT',
        updatedAt: '2026-12-19T15:16:35Z',
        activeWriting: true,
        takenOverTaskId: 't-c5b710ef',
        divergedAfterTakeover: true,
        syncedAt: '2026-12-19T15:16:35Z',
      },
      {
        id: 'ext_cli_shadow',
        hostId: 'h_1',
        harness: 'antigravity',
        externalId: '2ea5e04c-6010-442d-9927-01f1ddee4595',
        title: '移动端交互缺陷检查',
        cwd: 'E:\\githome\\CC-AGENT',
        updatedAt: '2026-12-19T08:11:04Z',
        activeWriting: false,
        takenOverTaskId: 't-c5b710ef',
        syncedAt: '2026-12-19T15:16:35Z',
      },
    ];
    const unified = buildUnifiedSessions([forkedTask], exts, PROJECTS);
    expect(unified.map((u) => u.id)).toEqual(['ext_fde3bcd5414a', 't-c5b710ef']);
    const desktopRow = unified.find((u) => u.id === 'ext_fde3bcd5414a')!;
    expect(desktopRow.kind).toBe('external');
    expect(desktopRow.subtitle).toBe('桌面会话 · 新进展');
    expect(desktopRow.activeWriting).toBe(true);
  });
});
