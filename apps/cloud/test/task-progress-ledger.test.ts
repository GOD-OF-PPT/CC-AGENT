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
  convertImportedMessagesToHandoffEvents,
} from '../src/context/service.js';
import type { TaskRow } from '../src/db/schema.js';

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
});
