import { describe, expect, it } from 'vitest';
import type { ExternalSessionItem, ProjectItem, TaskItem } from '../../lib/api';
import { buildUnifiedSessions, matchExternalToProject, rankThreadsForJumpPalette } from './sessionGrouping';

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
});
