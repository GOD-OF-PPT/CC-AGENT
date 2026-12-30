import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  buildTaskProgressLedger,
  extractPreservedLedgerNotes,
  LEDGER_FILE_PATH,
  LEDGER_NOTES_END,
  LEDGER_NOTES_START,
} from '../src/context/ledger.js';
import {
  buildDynamicPortableHandoff,
  ContextService,
  convertImportedMessagesToHandoffEvents,
} from '../src/context/service.js';
import { createDb, type AppDb } from '../src/db/index.js';
import { artifacts, hosts, projects, tasks, type TaskRow } from '../src/db/schema.js';
import type { HostHub } from '../src/hosts/hub.js';
import type { SessionService } from '../src/sessions/service.js';
import type { TaskService } from '../src/tasks/service.js';

describe('Structured Task Progress Ledger (.agents/task/ledger.md)', () => {
  const sampleTask = {
    id: 'tsk_ledger_1',
    projectId: 'prj_demo',
    hostId: 'hst_win',
    title: '重制战斗系统与关卡循环',
    description: '实现主角连击、受击硬直、Boss 二阶段弹幕并补全单元测试。',
    status: 'failed',
    mode: 'worktree',
    branchName: 'feat/combat-v2',
    worktreePath: 'E:\\githome\\chenyuan-v3',
    baseBranch: 'main',
    harness: 'codex',
    channelId: null,
    model: 'gpt-6.2-sol',
    effort: 'xhigh',
    permissionLevel: 'auto_in_worktree',
    queueOrder: 0,
    queuedOffline: false,
    source: 'external_takeover',
    sourceRefJson: null,
    prUrl: null,
    prNumber: null,
    autoSwitchEnabled: false,
    safeReturnEnabled: false,
    originalHarness: null,
    originalChannelId: null,
    originalModel: null,
    imageBudgetLimit: 5,
    parentTaskId: null,
    role: null,
    teamTemplateId: null,
    lifecycleState: 'active',
    pinnedAt: null,
    pinOrder: null,
    lastVisitedAt: null,
    originKind: 'external_resumed',
    originExternalId: 'codex_ext_99',
    archivedAt: null,
    createdAt: new Date('2026-12-15T01:00:00Z'),
    updatedAt: new Date('2026-12-15T01:30:00Z'),
  } as unknown as TaskRow;

  it('keeps partial replies pending and isolates current host interruption from previous quota errors', () => {
    const result = buildTaskProgressLedger({
      task: { ...sampleTask, status: 'review' },
      events: [
        { eventType: 'rate_limit', payloadJson: { message: 'old 429' } },
        { eventType: 'message', payloadJson: { role: 'user', text: 'finish this' } },
        { eventType: 'message', payloadJson: { role: 'assistant', text: 'partial' } },
        { eventType: 'status', payloadJson: { kind: 'host_interrupted', reason: 'host_process_restarted' } },
      ].map((event, i) => ({ ...event, id: String(i), seq: i, sessionId: 's', createdAt: new Date(i) })),
    });
    expect(result.completedCount).toBe(0);
    expect(result.pendingCount).toBe(1);
    expect(result.stopCause).toMatchObject({ kind: 'host_interrupted', reason: 'host_process_restarted' });
    expect(result.markdown).toContain('**中断原因**: host_process_restarted');
  });

  it('keeps a failed turn pending when the only evidence is a partial answer or an earlier quota warning', () => {
    const events = [
      { eventType: 'message', payloadJson: { role: 'user', text: 'old work' } },
      { eventType: 'rate_limit', payloadJson: { message: 'old 429' } },
      { eventType: 'message', payloadJson: { role: 'user', text: 'new work' } },
      { eventType: 'message', payloadJson: { role: 'assistant', text: 'partial draft' } },
      { eventType: 'status', payloadJson: { status: 'failed', reason: 'host_crash' } },
    ].map((event, i) => ({ ...event, id: String(i), seq: i, sessionId: 'attempt', createdAt: new Date(i) }));
    const receipt = buildTaskProgressLedger({ task: sampleTask, events, trigger: 'turn_failed' });
    expect(receipt.stopCause).toMatchObject({ kind: 'failed', reason: 'host_crash', eventId: '4' });
    expect(receipt.markdown).toContain('**中断原因**: host_crash');
    expect(receipt.completedCount).toBe(0);
    expect(receipt.pendingCount).toBe(2);
    const noFrame = buildTaskProgressLedger({ task: sampleTask, events: events.slice(2, 4) });
    expect(noFrame.stopCause?.kind).toBe('failed');
    expect(noFrame.completedCount).toBe(0);
    const later = buildTaskProgressLedger({
      task: { ...sampleTask, status: 'review' },
      events: [...events, ...[
        { eventType: 'message', payloadJson: { role: 'user', text: 'continue the current task' } },
        { eventType: 'message', payloadJson: { role: 'assistant', text: 'verified' } },
        { eventType: 'status', payloadJson: { status: 'idle', turn: 'completed' } },
      ].map((event, i) => ({ ...event, id: 'next' + i, seq: i + 5, sessionId: 'attempt', createdAt: new Date(i + 5) }))],
    });
    expect(later.stopCause).toBeNull();
    expect(later.markdown).not.toContain('**中断原因**');
  });

  it('synthesizes structured checklist, live git diff, command results, stop point, and lineage', () => {
    const importedEvents = convertImportedMessagesToHandoffEvents(
      [
        {
          role: 'user',
          text: '先完成主角移动与连击状态机',
          timestamp: '2026-12-15T01:00:00Z',
        },
        {
          role: 'assistant',
          text: '主角移动和三段连击已完成，测试通过。',
          timestamp: '2026-12-15T01:05:00Z',
        },
      ],
      '2026-12-15T01:06:00Z',
    );

    const liveEvents = [
      {
        id: 'ev_1',
        seq: 1,
        sessionId: 'ses_codex_1',
        eventType: 'tool_call',
        payloadJson: {
          toolName: 'update_plan',
          input: {
            todos: [
              { content: '实现主角三段连击状态机', status: 'completed' },
              { content: '实现受击硬直与无敌帧', status: 'completed' },
              { content: '实现 Boss 二阶段变身与弹幕', status: 'in_progress' },
              { content: '补齐端到端战斗回归测试', status: 'pending' },
            ],
          },
        },
        createdAt: new Date('2026-12-15T01:10:00Z'),
      },
      {
        id: 'ev_2',
        seq: 2,
        sessionId: 'ses_codex_1',
        eventType: 'tool_result',
        payloadJson: {
          category: 'command',
          summary: 'pnpm test combat.test.ts',
          outputPreview: 'Test Files 1 passed (1) | Tests 14 passed (14)',
          isError: false,
        },
        createdAt: new Date('2026-12-15T01:12:00Z'),
      },
      {
        id: 'ev_3',
        seq: 3,
        sessionId: 'ses_codex_1',
        eventType: 'message',
        payloadJson: { role: 'user', text: '继续实现 Boss 二阶段变身与弹幕，并补全单测' },
        createdAt: new Date('2026-12-15T01:15:00Z'),
      },
      {
        id: 'ev_4',
        seq: 4,
        sessionId: 'ses_codex_1',
        eventType: 'rate_limit',
        payloadJson: { message: 'HTTP 429 usage_limit_reached' },
        createdAt: new Date('2026-12-15T01:15:05Z'),
      },
    ];

    const switches = [
      {
        fromHarness: 'codex',
        toHarness: 'droid',
      },
    ];

    const res = buildTaskProgressLedger({
      task: { ...sampleTask, harness: 'droid' },
      events: liveEvents,
      importedEvents,
      switches,
      diffFiles: [
        { path: 'src/player/ComboFSM.ts', additions: 180, deletions: 12 },
        { path: 'src/combat/HitStun.ts', additions: 95, deletions: 4 },
      ],
      trigger: 'turn_failed',
      now: new Date('2026-12-15T01:16:00Z'),
    });

    expect(res.completedCount).toBe(2);
    expect(res.pendingCount).toBe(2);
    expect(res.changedFileCount).toBe(2);
    expect(res.markdown).toContain('## 1. 原始任务目标');
    expect(res.markdown).toContain('- [x] 实现主角三段连击状态机');
    expect(res.markdown).toContain('- [ ] 实现 Boss 二阶段变身与弹幕 *(进行中)*');
    expect(res.markdown).toContain('`src/player/ComboFSM.ts` (+180 / -12)');
    expect(res.markdown).toContain('✅ `pnpm test combat.test.ts`');
    expect(res.markdown).toContain('因原引擎额度耗尽 / 限流中断');
    expect(res.markdown).toContain('codex → droid');
    expect(res.markdown).toContain(LEDGER_NOTES_START);
    expect(res.markdown).toContain(LEDGER_NOTES_END);
  });

  it('preserves human/agent pinned notes across automatic refreshes and references ledger in handoff', () => {
    const pinnedNote = '- 严禁修改 SaveData v2 序列化字段顺序\n- Boss 弹幕上限不超过 120 颗';
    const first = buildTaskProgressLedger({
      task: sampleTask,
      events: [],
      explicitNotes: pinnedNote,
      trigger: 'notes_updated',
    });

    expect(extractPreservedLedgerNotes(first.markdown)).toBe(pinnedNote);

    // Subsequent auto-refresh reads previous markdown and keeps notes intact
    const second = buildTaskProgressLedger({
      task: sampleTask,
      events: [
        {
          id: 'ev_new',
          seq: 1,
          sessionId: 'ses_droid_1',
          eventType: 'message',
          payloadJson: { role: 'assistant', text: '已完成 Boss 弹幕池对象复用。' },
          createdAt: new Date('2026-12-15T01:20:00Z'),
        },
      ],
      existingLedgerMarkdown: first.markdown,
      trigger: 'turn_completed',
    });

    expect(second.preservedNotes).toBe(pinnedNote);
    expect(second.markdown).toContain('严禁修改 SaveData v2 序列化字段顺序');
    expect(second.markdown).toContain('Boss 弹幕上限不超过 120 颗');

    const handoff = buildDynamicPortableHandoff({
      task: sampleTask,
      fromHarness: 'codex',
      toHarness: 'droid',
      targetModel: 'gpt-6.2-sol',
      events: [],
      priorSessions: [],
      diffFiles: [],
      ledgerPath: LEDGER_FILE_PATH,
    });
    expect(handoff.markdown).toContain('`.agents/task/ledger.md`');
  });

  it('preserves trailing task goal, objective and acceptance clauses in the ledger under long requirements', () => {
    const longDescription = `背景信息：${'前置需求说明。'.repeat(1200)}\n末尾验收条款：LEDGER_DESC_TAIL_CLAUSE 必须保留`;
    const longObjective = `完整目标说明：${'目标细节描述。'.repeat(1000)}\n目标末尾验收：LEDGER_OBJ_TAIL_CLAUSE 必须保留`;
    const criteria = Array.from({ length: 24 }, (_, idx) => ({
      id: `ac-${idx + 1}`,
      title:
        idx === 23
          ? 'LEDGER_CRITERIA_TAIL_CLAUSE 最终验收条款必须执行'
          : `第 ${idx + 1} 项验收 ${'验收细则说明。'.repeat(40)}`,
      passes: false,
      evidence: idx === 23 ? 'LEDGER_EVIDENCE_TAIL' : `验证证据 ${'详细验证记录。'.repeat(10)}`,
    }));
    const task = {
      ...sampleTask,
      description: longDescription,
      goalJson: {
        version: 2,
        status: 'active',
        objective: longObjective,
        acceptanceCriteria: criteria,
        verifyCommand: 'pnpm test',
        completionPromise: 'GOAL_COMPLETE',
        currentIteration: 3,
        maxIterations: 20,
        autoRotateContext: true,
        contextRotatePercent: 75,
        consecutiveNoProgress: 0,
        history: [],
        createdAt: '2026-12-15T01:00:00Z',
        updatedAt: '2026-12-15T01:30:00Z',
      },
    } as unknown as TaskRow;

    const ledger = buildTaskProgressLedger({
      task,
      events: [],
      explicitNotes: '- 人工固定备忘 PINNED_LEDGER_NOTE',
      trigger: 'turn_completed',
    });

    expect(ledger.markdown).toContain('LEDGER_DESC_TAIL_CLAUSE');
    expect(ledger.markdown).toContain('LEDGER_OBJ_TAIL_CLAUSE');
    expect(ledger.markdown).toContain('LEDGER_CRITERIA_TAIL_CLAUSE');
    expect(ledger.markdown).toContain('PINNED_LEDGER_NOTE');
    expect(ledger.byteLength).toBeLessThanOrEqual(12_000);
  });

  it('keeps current task goal and trailing acceptance clauses in portable handoff even under a long follow-up prompt', () => {
    const longDescription = `任务背景：${'长背景描述。'.repeat(4000)}\n末尾验收：HANDOFF_DESC_TAIL_CLAUSE 必须保留`;
    const longObjective = `目标详述：${'长目标描述。'.repeat(3000)}\n目标末尾：HANDOFF_OBJ_TAIL_CLAUSE 必须保留`;
    const criteria = Array.from({ length: 24 }, (_, idx) => ({
      id: `ac-${idx + 1}`,
      title:
        idx === 23
          ? 'HANDOFF_CRITERIA_TAIL_CLAUSE 必须保留'
          : `第 ${idx + 1} 项 ${'验收规则说明。'.repeat(40)}`,
      passes: idx < 22,
      evidence: `证据 ${idx + 1}`,
    }));
    const task = {
      ...sampleTask,
      description: longDescription,
      goalJson: {
        version: 2,
        status: 'active',
        objective: longObjective,
        acceptanceCriteria: criteria,
        verifyCommand: 'pnpm test',
        completionPromise: 'GOAL_COMPLETE',
        currentIteration: 2,
        maxIterations: 15,
        autoRotateContext: true,
        contextRotatePercent: 75,
        consecutiveNoProgress: 0,
        history: [],
        createdAt: '2026-12-15T01:00:00Z',
        updatedAt: '2026-12-15T01:30:00Z',
      },
    } as unknown as TaskRow;
    const longFollowUp = `接手指令：${'继续补充执行细节。'.repeat(6000)}\n接手指令末尾：HANDOFF_FOLLOWUP_TAIL 仍需保留`;

    for (const ledgerPath of ['.agents/task/ledger.md', undefined]) {
      const handoff = buildDynamicPortableHandoff({
        task,
        fromHarness: 'codex',
        toHarness: 'droid',
        targetModel: 'gpt-6.2-sol',
        events: [],
        priorSessions: [],
        diffFiles: [],
        ledgerPath,
        followUpPrompt: longFollowUp,
      });
      expect(handoff.byteLength).toBeLessThanOrEqual(handoff.maxBudgetBytes);
      expect(handoff.markdown).toContain('## 任务目标与约束');
      expect(handoff.markdown).toContain('## Next Session Focus');
      expect(handoff.markdown).toContain('HANDOFF_DESC_TAIL_CLAUSE');
      expect(handoff.markdown).toContain('HANDOFF_OBJ_TAIL_CLAUSE');
      expect(handoff.markdown).toContain('HANDOFF_CRITERIA_TAIL_CLAUSE');
      expect(handoff.markdown).toContain('HANDOFF_FOLLOWUP_TAIL');
    }
  });

  function setupLedgerContext(
    db: AppDb,
    opts: {
      getDiff: () => Promise<{
        files: Array<{ path?: string; additions?: number; deletions?: number }>;
        totalAdditions: number;
        totalDeletions: number;
      }>;
    },
  ) {
    const diskLedger = new Map<string, string>();
    const hub = {
      onHostEvent: () => {},
      isHostOnline: () => true,
      broadcastToClients: () => {},
      requestHost: async (_hostId: string, frame: { type: string; payload?: unknown }) => {
        const p = (frame.payload ?? {}) as { relPath?: string; content?: string };
        if (frame.type === 'git.artifact.read') {
          const content = diskLedger.get(p.relPath ?? '');
          return {
            path: `/wt/${p.relPath}`,
            relPath: p.relPath ?? '',
            exists: Boolean(content),
            content: content ?? '',
            size: content?.length ?? 0,
            isBase64: false,
          };
        }
        if (frame.type === 'git.artifact.write') {
          diskLedger.set(p.relPath ?? '', p.content ?? '');
          return { path: `/wt/${p.relPath}`, relPath: p.relPath ?? '' };
        }
        return {};
      },
    } as unknown as HostHub;
    let settled:
      | ((info: { taskId: string; sessionId: string | null; status: string; sessionRole?: string | null }) => void)
      | undefined;
    const sessionService = {
      onTaskTurnSettled: (cb: typeof settled) => {
        settled = cb;
      },
    } as unknown as SessionService;
    const taskService = { getDiff: opts.getDiff } as unknown as TaskService;
    const contextService = new ContextService(db, hub, taskService, sessionService);
    return {
      contextService,
      diskLedger,
      triggerTurnSettled: (taskId: string, status = 'completed') =>
        settled?.({ taskId, sessionId: 'ses_ledger_sf', status, sessionRole: null }),
    };
  }

  it('serializes turn-end refresh and manual notes update so a late stale snapshot cannot erase pinned notes', async () => {
    const dbHandle = await createDb('memory://');
    await dbHandle.ensureSchema();
    try {
      const db = dbHandle.db;
      await db.insert(hosts).values({
        id: 'hst_ledger_sf',
        name: 'LedgerHost',
        os: 'windows',
        arch: 'amd64',
        version: '0.5.0',
        tokenHash: 'hash',
      });
      await db.insert(projects).values({
        id: 'prj_ledger_sf',
        hostId: 'hst_ledger_sf',
        name: 'demo',
        repoPath: 'E:\\repo',
      });
      await db.insert(tasks).values({
        id: 'tsk_ledger_sf',
        projectId: 'prj_ledger_sf',
        hostId: 'hst_ledger_sf',
        title: 'Ledger Single Flight',
        description: 'Preserve pinned decisions',
        status: 'running',
        mode: 'worktree',
        worktreePath: 'E:\\repo\\.worktrees\\ledger',
        branchName: 'feat/ledger',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'xhigh',
        permissionLevel: 'auto_in_worktree',
      });
      const [taskRow] = await db.select().from(tasks).where(eq(tasks.id, 'tsk_ledger_sf'));

      let firstDiffStarted!: () => void;
      const firstDiffStartedPromise = new Promise<void>((resolve) => {
        firstDiffStarted = resolve;
      });
      let releaseFirstDiff!: () => void;
      const firstDiffGate = new Promise<void>((resolve) => {
        releaseFirstDiff = resolve;
      });
      let diffCall = 0;
      const { contextService, diskLedger, triggerTurnSettled } = setupLedgerContext(db, {
        getDiff: async () => {
          diffCall++;
          if (diffCall === 1) {
            firstDiffStarted();
            await firstDiffGate;
          }
          return { files: [], totalAdditions: 0, totalDeletions: 0 };
        },
      });

      triggerTurnSettled('tsk_ledger_sf');
      await firstDiffStartedPromise;
      const notesPromise = contextService.updateTaskLedgerNotes(
        taskRow!,
        '- 固定决策：PINNED_NOTE_MUST_SURVIVE',
      );
      await new Promise((r) => setTimeout(r, 15));
      releaseFirstDiff();
      await notesPromise;
      await new Promise((r) => setTimeout(r, 20));

      expect(diskLedger.get('ledger.md') ?? '').toContain('PINNED_NOTE_MUST_SURVIVE');
      const ledgerArts = (
        await db.select().from(artifacts).where(eq(artifacts.taskId, 'tsk_ledger_sf'))
      ).filter((a) => a.kind === 'ledger');
      expect(ledgerArts.length).toBe(1);
      expect(ledgerArts[0]?.contentText ?? '').toContain('PINNED_NOTE_MUST_SURVIVE');
      const got = await contextService.getTaskLedger(taskRow!);
      expect(got.preservedNotes).toContain('PINNED_NOTE_MUST_SURVIVE');
    } finally {
      await dbHandle.close();
    }
  });

  it('single-flights concurrent first ledger read and refresh so only one ledger artifact row is created', async () => {
    const dbHandle = await createDb('memory://');
    await dbHandle.ensureSchema();
    try {
      const db = dbHandle.db;
      await db.insert(hosts).values({
        id: 'hst_ledger_dup',
        name: 'LedgerHostDup',
        os: 'windows',
        arch: 'amd64',
        version: '0.5.0',
        tokenHash: 'hash',
      });
      await db.insert(projects).values({
        id: 'prj_ledger_dup',
        hostId: 'hst_ledger_dup',
        name: 'demo',
        repoPath: 'E:\\repo',
      });
      await db.insert(tasks).values({
        id: 'tsk_ledger_dup',
        projectId: 'prj_ledger_dup',
        hostId: 'hst_ledger_dup',
        title: 'Ledger Dedup',
        description: 'Concurrent init',
        status: 'running',
        mode: 'worktree',
        worktreePath: 'E:\\repo\\.worktrees\\dup',
        branchName: 'feat/dup',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'xhigh',
        permissionLevel: 'auto_in_worktree',
      });
      const [taskRow] = await db.select().from(tasks).where(eq(tasks.id, 'tsk_ledger_dup'));
      const { contextService } = setupLedgerContext(db, {
        getDiff: async () => {
          await new Promise((r) => setTimeout(r, 25));
          return { files: [], totalAdditions: 0, totalDeletions: 0 };
        },
      });

      const [firstRead, manualRefresh] = await Promise.all([
        contextService.getTaskLedger(taskRow!),
        contextService.refreshTaskLedger(taskRow!, { trigger: 'manual_refresh' }),
        (async () => {
          await new Promise((r) => setTimeout(r, 5));
          return contextService.refreshTaskLedger(taskRow!, { trigger: 'turn_completed' });
        })(),
      ]);

      expect(firstRead.exists).toBe(true);
      expect(manualRefresh.artifactId).toBeTruthy();
      const ledgerArts = (
        await db.select().from(artifacts).where(eq(artifacts.taskId, 'tsk_ledger_dup'))
      ).filter((a) => a.kind === 'ledger');
      expect(ledgerArts.length).toBe(1);
    } finally {
      await dbHandle.close();
    }
  });
});
