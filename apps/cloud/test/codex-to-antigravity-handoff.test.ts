import { describe, expect, it } from 'vitest';
import {
  buildDynamicPortableHandoff,
  convertImportedMessagesToHandoffEvents,
} from '../src/context/service.js';
import type { SessionRow, TaskRow } from '../src/db/schema.js';

describe('Codex -> Antigravity cross-harness handoff continuity', () => {
  const baseTask = {
    id: 'tsk_codex_limit',
    projectId: 'prj_demo',
    hostId: 'hst_win',
    title: '重制完整精良的游戏',
    description: '在现有代码库中继续完成关卡系统与战斗循环。',
    status: 'failed',
    mode: 'main_dir',
    branchName: 'main',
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
    originExternalId: 'codex_ext_1',
    archivedAt: null,
    createdAt: new Date('2026-12-15T01:00:00Z'),
    updatedAt: new Date('2026-12-15T01:10:00Z'),
  } as unknown as TaskRow;

  it('converts external importedMessages preserving dialogue, non-read tool outputs, and rate-limit errors', () => {
    const events = convertImportedMessagesToHandoffEvents(
      [
        {
          role: 'user',
          text: '先重构战斗状态机并跑测试',
          timestamp: '2026-12-15T01:00:00Z',
        },
        {
          role: 'tool',
          text: 'HUGE FILE CONTENT',
          toolMeta: { category: 'read', toolName: 'read_file', summary: 'read src/combat.ts', outputPreview: 'x'.repeat(5000) },
          timestamp: '2026-12-15T01:00:10Z',
        },
        {
          role: 'tool',
          text: 'vitest output',
          toolMeta: { category: 'command', toolName: 'shell', summary: 'pnpm test', outputPreview: 'PASS 12/12 combat.test.ts', status: 'completed' },
          timestamp: '2026-12-15T01:00:20Z',
        },
        {
          role: 'assistant',
          text: '战斗状态机已重构并通过 12 个单测，下一步准备接管 Boss AI。',
          timestamp: '2026-12-15T01:00:30Z',
        },
        {
          role: 'system',
          text: 'HTTP 429 usage_limit_reached: weekly Codex quota exhausted',
          timestamp: '2026-12-15T01:00:40Z',
        },
      ],
      '2026-12-15T01:01:00Z',
    );

    expect(events.some((e) => e.eventType === 'message')).toBe(true);
    expect(events.some((e) => e.eventType === 'tool_result')).toBe(true);
    expect(events.some((e) => e.eventType === 'error')).toBe(true);
    // Read-file dumps must be excluded
    expect(JSON.stringify(events)).not.toContain('HUGE FILE CONTENT');
  });

  it('includes imported pre-takeover Codex history + rate_limit error + live git diff when switching to Antigravity', () => {
    const importedEvents = convertImportedMessagesToHandoffEvents(
      [
        {
          role: 'user',
          text: '先完成主角移动与受击硬直逻辑',
          timestamp: '2026-12-15T01:00:00Z',
        },
        {
          role: 'assistant',
          text: '已完成 PlayerController.ts 的移动与受击硬直，接下来写 Boss 阶段切换。',
          timestamp: '2026-12-15T01:02:00Z',
        },
      ],
      '2026-12-15T01:03:00Z',
    );

    const liveEvents = [
      {
        id: 'ev_live_1',
        seq: 1,
        sessionId: 'ses_codex_1',
        eventType: 'message',
        payloadJson: { role: 'user', text: '继续实现 Boss 二阶段变身与弹幕' },
        createdAt: new Date('2026-12-15T01:05:00Z'),
      },
      {
        id: 'ev_live_2',
        seq: 2,
        sessionId: 'ses_codex_1',
        eventType: 'rate_limit',
        payloadJson: { message: 'Codex usage_limit_reached (429)' },
        createdAt: new Date('2026-12-15T01:05:05Z'),
      },
    ];

    const handoff = buildDynamicPortableHandoff({
      task: baseTask,
      fromHarness: 'codex',
      toHarness: 'antigravity',
      targetModel: 'claude-opus-5-5',
      events: liveEvents,
      importedEvents,
      priorSessions: [],
      diffFiles: [
        { path: 'src/player/PlayerController.ts', additions: 142, deletions: 18 },
      ],
      reason: 'Codex 订阅额度耗尽，切换至 Antigravity 继续执行',
      followUpPrompt: '继续实现 Boss 二阶段变身与弹幕',
    });

    expect(handoff.mode).toBe('full_portable_handoff');
    expect(handoff.markdown).toContain('PlayerController.ts');
    expect(handoff.markdown).toContain('先完成主角移动与受击硬直逻辑');
    expect(handoff.markdown).toContain('继续实现 Boss 二阶段变身与弹幕');
    expect(handoff.markdown).toContain('[额度耗尽 / Rate Limit]');
    expect(handoff.markdown).toContain('(+142 / -18)');
  });

  it('keeps delta_since_target_last_seen watermark exact over live events when returning to Codex', () => {
    const importedEvents = convertImportedMessagesToHandoffEvents([
      { role: 'user', text: 'Pre-takeover turn 1', timestamp: '2026-12-15T01:00:00Z' },
      { role: 'assistant', text: 'Pre-takeover reply 1', timestamp: '2026-12-15T01:01:00Z' },
    ]);
    const liveEvents = [
      {
        id: 'ev_1',
        seq: 1,
        sessionId: 'ses_codex_1',
        eventType: 'message',
        payloadJson: { role: 'user', text: 'Live turn 1 seen by Codex' },
        createdAt: new Date('2026-12-15T01:05:00Z'),
      },
      {
        id: 'ev_2',
        seq: 2,
        sessionId: 'ses_agy_1',
        eventType: 'message',
        payloadJson: { role: 'assistant', text: 'Antigravity completed Boss phase 2' },
        createdAt: new Date('2026-12-15T01:10:00Z'),
      },
    ];
    const priorCodex = {
      id: 'ses_codex_1',
      taskId: baseTask.id,
      harness: 'codex',
      externalThreadId: 'codex_ext_1',
      lastSeenEventSeq: 1,
      startedAt: new Date('2026-12-15T01:04:00Z'),
    } as unknown as SessionRow;

    const deltaHandoff = buildDynamicPortableHandoff({
      task: baseTask,
      fromHarness: 'antigravity',
      toHarness: 'codex',
      targetModel: 'gpt-6.2-sol',
      events: liveEvents,
      importedEvents,
      priorSessions: [priorCodex],
      diffFiles: [],
    });

    expect(deltaHandoff.mode).toBe('delta_since_target_last_seen');
    expect(deltaHandoff.resumeExternalThreadId).toBe('codex_ext_1');
    expect(deltaHandoff.markdown).toContain('Antigravity completed Boss phase 2');
    expect(deltaHandoff.markdown).not.toContain('Pre-takeover turn 1');
    expect(deltaHandoff.markdown).not.toContain('Live turn 1 seen by Codex');
  });
});
