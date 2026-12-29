import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AutomationScheduler,
  createAutomationRoutes,
  isValidCronExpr,
  isValidFiveFieldCronExpr,
  isValidTimeZone,
  matchesCron,
} from '../src/automations/routes.js';
import type { AuthEnv } from '../src/auth/middleware.js';
import type { ContextService } from '../src/context/service.js';
import { createDb, type DbHandle } from '../src/db/index.js';
import {
  automationRuns,
  automations,
  hostEvents,
  hosts,
  projects,
  sessions,
  stepRuns,
  tasks,
  workflowRuns,
  workflows,
} from '../src/db/schema.js';
import type { HostHub } from '../src/hosts/hub.js';
import { McpOrchestrationService } from '../src/mcp/server.js';
import type { PushService } from '../src/push/service.js';
import type { SessionService } from '../src/sessions/service.js';
import { TaskService } from '../src/tasks/service.js';
import { WorkflowEngine } from '../src/workflows/engine.js';
import { Hono } from 'hono';

describe('AutomationScheduler existing-task watchdog & wakeup', () => {
  let dbHandle: DbHandle;
  let scheduler: AutomationScheduler;
  let hostOnline = true;
  let sendMessageSpy: ReturnType<typeof vi.fn>;
  let interruptTaskSpy: ReturnType<typeof vi.fn>;

  const HOST_ID = 'hst_test_win';
  const SUP_HOST_ID = 'hst_test_mac';
  const PROJECT_ID = 'prj_test_tuilan';
  const SUP_PROJECT_ID = 'prj_test_sup';
  const TASK_ID = 't-watch-target';
  const SUP_TASK_ID = 't-sup-target';

  beforeAll(async () => {
    dbHandle = await createDb('memory://');
    await dbHandle.ensureSchema();
  });

  afterAll(async () => {
    await dbHandle.close();
  });

  beforeEach(async () => {
    hostOnline = true;
    sendMessageSpy = vi.fn(async () => ({ sessionId: 'ses_revived' }));
    interruptTaskSpy = vi.fn(async () => {});

    await dbHandle.executeRaw(
      'TRUNCATE TABLE step_runs, workflow_runs, workflows, automation_runs, automations, approvals, host_events, sessions, tasks, projects, hosts, audit_logs CASCADE;',
    );

    await dbHandle.db.insert(hosts).values([
      {
        id: HOST_ID,
        name: 'WIN-TEST',
        os: 'windows',
        arch: 'amd64',
        version: '1.0.0',
        tokenHash: 'hash_win',
        online: true,
      },
      {
        id: SUP_HOST_ID,
        name: 'MAC-TEST',
        os: 'darwin',
        arch: 'amd64',
        version: '1.0.0',
        tokenHash: 'hash_mac',
        online: true,
      },
    ]);

    await dbHandle.db.insert(projects).values([
      {
        id: PROJECT_ID,
        hostId: HOST_ID,
        name: 'tuilan',
        repoPath: 'E:\\tuilan',
      },
      {
        id: SUP_PROJECT_ID,
        hostId: SUP_HOST_ID,
        name: 'cc-agent',
        repoPath: '/Users/dev/cc-agent',
      },
    ]);

    await dbHandle.db.insert(tasks).values([
      {
        id: TASK_ID,
        projectId: PROJECT_ID,
        hostId: HOST_ID,
        title: 'Recall Master',
        status: 'review',
        harness: 'droid',
        model: 'deepseek-v4.1-flash-1017',
        effort: 'max',
      },
      {
        id: SUP_TASK_ID,
        projectId: SUP_PROJECT_ID,
        hostId: SUP_HOST_ID,
        title: 'Supervisor Thread',
        status: 'review',
        harness: 'antigravity',
        model: 'gemini-pro-orchestrator',
        effort: 'high',
      },
    ]);

    const mockHub = {
      isHostOnline: () => hostOnline,
      broadcastToClients: vi.fn(),
      setMcpCallHandler: vi.fn(),
    } as unknown as HostHub;
    const mockTaskService = {} as unknown as TaskService;
    const mockWorkflowEngine = {} as unknown as WorkflowEngine;
    const mockSessionService = {
      sendMessage: sendMessageSpy,
      interruptTask: interruptTaskSpy,
      onTaskTurnSettled: vi.fn(),
    } as unknown as SessionService;

    scheduler = new AutomationScheduler(
      dbHandle.db,
      mockHub,
      mockTaskService,
      mockWorkflowEngine,
      mockSessionService,
    );
  });

  it('returns healthy_running without calling sendMessage when target task is running with a live session', async () => {
    await dbHandle.db.update(tasks).set({ status: 'running' }).where(eq(tasks.id, TASK_ID));
    await dbHandle.db.insert(sessions).values({
      id: 'ses_live',
      taskId: TASK_ID,
      hostId: HOST_ID,
      harness: 'droid',
      model: 'deepseek-v4.1-flash-1017',
      status: 'running',
    });
    await dbHandle.db.insert(hostEvents).values({
      id: 'ev_fresh',
      hostId: HOST_ID,
      seq: 1,
      sessionId: 'ses_live',
      taskId: TASK_ID,
      eventType: 'tool_call',
      payloadJson: { toolName: 'Edit', summary: 'editing css' },
      createdAt: new Date(),
    });
    await dbHandle.db.insert(automations).values({
      id: 'auto_wd_1',
      projectId: PROJECT_ID,
      hostId: HOST_ID,
      name: 'watchdog',
      cronExpr: '*/3 * * * *',
      mode: 'watchdog_task',
      targetTaskId: TASK_ID,
      prompt: 'continue now',
      enabled: true,
    });

    const res = await scheduler.trigger('auto_wd_1', 'system:cron');
    expect(res.status).toBe('healthy_running');
    expect(sendMessageSpy).not.toHaveBeenCalled();

    // Silent on cron healthy_running checks to avoid bloating automation_runs
    const runs = await dbHandle.db
      .select()
      .from(automationRuns)
      .where(eq(automationRuns.automationId, 'auto_wd_1'));
    expect(runs).toHaveLength(0);
  });

  it('revives a stopped review task whose latest primary session is released', async () => {
    await dbHandle.db.insert(sessions).values({
      id: 'ses_rel',
      taskId: TASK_ID,
      hostId: HOST_ID,
      harness: 'droid',
      model: 'deepseek-v4.1-flash-1017',
      status: 'released',
      endedAt: new Date(),
    });
    await dbHandle.db.insert(automations).values({
      id: 'auto_wd_2',
      projectId: PROJECT_ID,
      hostId: HOST_ID,
      name: 'watchdog',
      cronExpr: '*/3 * * * *',
      mode: 'watchdog_task',
      targetTaskId: TASK_ID,
      prompt: 'continue recall work',
      enabled: true,
    });

    const res = await scheduler.trigger('auto_wd_2', 'system:cron');
    expect(res.status).toBe('revived');
    expect(sendMessageSpy).toHaveBeenCalledTimes(1);
    expect(sendMessageSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: TASK_ID }),
      'continue recall work',
      undefined,
      'system:cron',
      undefined,
      undefined,
    );

    const runs = await dbHandle.db
      .select()
      .from(automationRuns)
      .where(eq(automationRuns.automationId, 'auto_wd_2'));
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('revived');
  });

  it('respects manual user interrupt and does not revive', async () => {
    await dbHandle.db.insert(sessions).values({
      id: 'ses_int',
      taskId: TASK_ID,
      hostId: HOST_ID,
      harness: 'droid',
      model: 'deepseek-v4.1-flash-1017',
      status: 'interrupted',
      endedAt: new Date(),
    });
    await dbHandle.db.insert(automations).values({
      id: 'auto_wd_3',
      projectId: PROJECT_ID,
      hostId: HOST_ID,
      name: 'watchdog',
      cronExpr: '*/3 * * * *',
      mode: 'watchdog_task',
      targetTaskId: TASK_ID,
      prompt: 'continue recall work',
      enabled: true,
    });

    const res = await scheduler.trigger('auto_wd_3', 'system:cron');
    expect(res.status).toBe('skipped_user_interrupted');
    expect(sendMessageSpy).not.toHaveBeenCalled();
  });

  it('ignores negated inline [WATCHDOG_DONE] mentions and only auto-disables on a standalone marker line', async () => {
    await dbHandle.db.insert(sessions).values({
      id: 'ses_neg',
      taskId: TASK_ID,
      hostId: HOST_ID,
      harness: 'droid',
      model: 'deepseek-v4.1-flash-1017',
      status: 'released',
      endedAt: new Date(),
    });
    await dbHandle.db.insert(hostEvents).values({
      id: 'ev_neg',
      hostId: HOST_ID,
      seq: 1,
      sessionId: 'ses_neg',
      taskId: TASK_ID,
      eventType: 'message',
      payloadJson: { role: 'assistant', text: '故不输出 `[WATCHDOG_DONE]`。' },
      createdAt: new Date(Date.now() - 3000),
    });
    await dbHandle.db.insert(automations).values({
      id: 'auto_wd_4',
      projectId: PROJECT_ID,
      hostId: HOST_ID,
      name: 'watchdog',
      cronExpr: '*/3 * * * *',
      mode: 'watchdog_task',
      targetTaskId: TASK_ID,
      prompt: 'continue recall work',
      enabled: true,
    });

    const revRes = await scheduler.trigger('auto_wd_4', 'system:cron');
    expect(revRes.status).toBe('revived');
    expect(sendMessageSpy).toHaveBeenCalledTimes(1);

    // Now simulate a new session emitting standalone [WATCHDOG_DONE] across delta chunks
    sendMessageSpy.mockClear();
    await dbHandle.db.insert(sessions).values({
      id: 'ses_done',
      taskId: TASK_ID,
      hostId: HOST_ID,
      harness: 'droid',
      model: 'deepseek-v4.1-flash-1017',
      status: 'released',
      startedAt: new Date(Date.now() + 1000),
      endedAt: new Date(Date.now() + 2000),
    });
    await dbHandle.db.insert(hostEvents).values([
      {
        id: 'ev_m1',
        hostId: HOST_ID,
        seq: 2,
        sessionId: 'ses_done',
        taskId: TASK_ID,
        eventType: 'message',
        payloadJson: { role: 'assistant', text: 'All 63 items verified.\n[WATCHDOG_', delta: true },
        createdAt: new Date(Date.now() - 2000),
      },
      {
        id: 'ev_m2',
        hostId: HOST_ID,
        seq: 3,
        sessionId: 'ses_done',
        taskId: TASK_ID,
        eventType: 'message',
        payloadJson: { role: 'assistant', text: 'DONE]\n', delta: true },
        createdAt: new Date(Date.now() - 1000),
      },
    ]);

    const res = await scheduler.trigger('auto_wd_4', 'system:cron');
    expect(res.status).toBe('completed_target');
    expect(sendMessageSpy).not.toHaveBeenCalled();

    const [autoRow] = await dbHandle.db
      .select()
      .from(automations)
      .where(eq(automations.id, 'auto_wd_4'));
    expect(autoRow.enabled).toBe(false);
    const [taskRow] = await dbHandle.db.select().from(tasks).where(eq(tasks.id, TASK_ID));
    expect(taskRow.watchdogEnabled).toBe(false);
  });

  it('expands TASK_SNAPSHOT macro on wake_task and skips when supervisor task is busy', async () => {
    await dbHandle.db.insert(sessions).values([
      {
        id: 'ses_target',
        taskId: TASK_ID,
        hostId: HOST_ID,
        harness: 'droid',
        model: 'deepseek-v4.1-flash-1017',
        status: 'released',
        endedAt: new Date(),
      },
      {
        id: 'ses_sup',
        taskId: SUP_TASK_ID,
        hostId: SUP_HOST_ID,
        harness: 'antigravity',
        model: 'gemini-pro-orchestrator',
        status: 'released',
        endedAt: new Date(),
      },
    ]);
    await dbHandle.db.insert(tasks).values({
      id: 't-child-1',
      projectId: PROJECT_ID,
      hostId: HOST_ID,
      parentTaskId: TASK_ID,
      title: 'Child Check',
      status: 'review',
      harness: 'droid',
      model: 'deepseek-v4.1-flash-1017',
    });
    await dbHandle.db.insert(hostEvents).values({
      id: 'ev_t1',
      hostId: HOST_ID,
      seq: 1,
      sessionId: 'ses_target',
      taskId: TASK_ID,
      eventType: 'tool_call',
      payloadJson: { toolName: 'Execute', command: 'git push origin codex/tuilan-app-full-recall-20261127' },
      createdAt: new Date(),
    });
    await dbHandle.db.insert(automations).values({
      id: 'auto_wake_1',
      projectId: SUP_PROJECT_ID,
      hostId: SUP_HOST_ID,
      name: 'reporter',
      cronExpr: '*/30 * * * *',
      mode: 'wake_task',
      targetTaskId: SUP_TASK_ID,
      prompt: '巡检快照:\n{{TASK_SNAPSHOT:t-watch-target}}',
      enabled: true,
    });

    const wokenRes = await scheduler.trigger('auto_wake_1', 'system:cron');
    expect(wokenRes.status).toBe('woken');
    expect(sendMessageSpy).toHaveBeenCalledTimes(1);
    const expandedPrompt = sendMessageSpy.mock.calls[0][1] as string;
    expect(expandedPrompt).toContain('[任务快照 t-watch-target] Recall Master');
    expect(expandedPrompt).toContain('review:1');
    expect(expandedPrompt).toContain('git push origin codex/tuilan-app-full-recall-20261127');

    // Busy check when supervisor task is running
    sendMessageSpy.mockClear();
    await dbHandle.db.update(tasks).set({ status: 'running' }).where(eq(tasks.id, SUP_TASK_ID));
    const busyRes = await scheduler.trigger('auto_wake_1', 'system:cron');
    expect(busyRes.status).toBe('skipped_busy');
    expect(sendMessageSpy).not.toHaveBeenCalled();
  });

  it('evaluates matchesCron in the configured IANA timezone (Asia/Shanghai)', () => {
    // 2026-12-19T01:00:00Z is 09:00 Asia/Shanghai
    const shanghaiNineAm = new Date('2026-12-19T01:00:00Z');
    // 2026-12-19T09:00:00Z is 17:00 Asia/Shanghai
    const shanghaiFivePm = new Date('2026-12-19T09:00:00Z');
    expect(matchesCron('0 9 * * *', shanghaiNineAm, 'Asia/Shanghai')).toBe(true);
    expect(matchesCron('0 9 * * *', shanghaiFivePm, 'Asia/Shanghai')).toBe(false);
    expect(matchesCron('@once', shanghaiNineAm, 'Asia/Shanghai')).toBe(false);
  });

  it('postpones due one-shot delaySeconds timer when busy, then wakes once and auto-disables', async () => {
    await dbHandle.db.update(tasks).set({ status: 'running' }).where(eq(tasks.id, SUP_TASK_ID));
    const created = await scheduler.createSchedule({
      mode: 'wake_task',
      targetTaskId: SUP_TASK_ID,
      name: 'one-shot check',
      delaySeconds: 1,
      prompt: 'check build output',
      actor: 'tester',
    });
    expect(created.cronExpr).toBe('@once');
    expect(created.maxRuns).toBe(1);
    expect(created.runAt).not.toBeNull();

    // Fast-forward tick to after runAt while task is still running
    const dueTime = new Date(Date.now() + 5_000);
    await scheduler.tick(dueTime);
    expect(sendMessageSpy).not.toHaveBeenCalled();

    const [postponed] = await dbHandle.db
      .select()
      .from(automations)
      .where(eq(automations.id, created.id));
    expect(postponed.enabled).toBe(true);
    expect(postponed.runCount).toBe(0);
    expect(postponed.runAt!.getTime()).toBeGreaterThan(dueTime.getTime());

    // Now target task becomes review and timer becomes due again
    await dbHandle.db.update(tasks).set({ status: 'review' }).where(eq(tasks.id, SUP_TASK_ID));
    await scheduler.tick(new Date(postponed.runAt!.getTime() + 1_000));
    expect(sendMessageSpy).toHaveBeenCalledTimes(1);

    const [doneRow] = await dbHandle.db
      .select()
      .from(automations)
      .where(eq(automations.id, created.id));
    expect(doneRow.enabled).toBe(false);
    expect(doneRow.runCount).toBe(1);
    expect(doneRow.runAt).toBeNull();
  });

  it('exposes create_schedule, list_schedules, delete_schedule via cc_agent MCP and syncs watchdogEnabled', async () => {
    const mockHub = {
      isHostOnline: () => hostOnline,
      broadcastToClients: vi.fn(),
      setMcpCallHandler: vi.fn(),
    } as unknown as HostHub;
    const mockSessionService = {
      sendMessage: sendMessageSpy,
      interruptTask: interruptTaskSpy,
      onTaskTurnSettled: vi.fn(),
    } as unknown as SessionService;

    const mcp = new McpOrchestrationService({
      db: dbHandle.db,
      hub: mockHub,
      taskService: {} as unknown as TaskService,
      sessionService: mockSessionService,
      contextService: {} as never,
      imageService: {} as never,
      teamService: {} as never,
      pushService: {} as never,
      automationScheduler: scheduler,
    });

    const createdRes = await mcp.callTool(
      'create_schedule',
      { mode: 'watchdog_task', cronExpr: '*/3 * * * *', prompt: 'keep going' },
      { taskId: TASK_ID, actor: 'agent' },
    );
    expect(createdRes.ok).toBe(true);
    const [taskOn] = await dbHandle.db.select().from(tasks).where(eq(tasks.id, TASK_ID));
    expect(taskOn.watchdogEnabled).toBe(true);

    const listed = await mcp.callTool('list_schedules', {}, { taskId: TASK_ID, actor: 'agent' });
    const listedItems = listed.items as Array<{ mode: string; targetTaskId: string }>;
    expect(listedItems.length).toBe(1);
    expect(listedItems[0].mode).toBe('watchdog_task');
    expect(listedItems[0].targetTaskId).toBe(TASK_ID);

    // Emitting [WATCHDOG_DONE] disables both automation and task.watchdogEnabled
    await dbHandle.db.insert(hostEvents).values({
      id: 'ev_mcp_done',
      hostId: HOST_ID,
      seq: 99,
      sessionId: 'ses_x',
      taskId: TASK_ID,
      eventType: 'message',
      payloadJson: { role: 'assistant', text: 'Finished everything\n[WATCHDOG_DONE]\n' },
      createdAt: new Date(),
    });
    const autoId = (createdRes.schedule as { id: string }).id;
    const doneTrigger = await scheduler.trigger(autoId, 'system:cron');
    expect(doneTrigger.status).toBe('completed_target');
    const [taskAfterDone] = await dbHandle.db.select().from(tasks).where(eq(tasks.id, TASK_ID));
    expect(taskAfterDone.watchdogEnabled).toBe(false);

    // Re-enable then delete via MCP delete_schedule
    await mcp.callTool('create_schedule', { mode: 'watchdog_task' }, { taskId: TASK_ID, actor: 'agent' });
    const [taskReEnabled] = await dbHandle.db.select().from(tasks).where(eq(tasks.id, TASK_ID));
    expect(taskReEnabled.watchdogEnabled).toBe(true);

    const delRes = await mcp.callTool(
      'delete_schedule',
      { mode: 'watchdog_task' },
      { taskId: TASK_ID, actor: 'agent' },
    );
    expect((delRes.deletedIds as string[]).length).toBe(1);
    const [taskAfterDel] = await dbHandle.db.select().from(tasks).where(eq(tasks.id, TASK_ID));
    expect(taskAfterDel.watchdogEnabled).toBe(false);
  });

  it('only enters skipped_backoff on failed task when zero tool_call progress occurred since last revival', async () => {
    await dbHandle.db.update(tasks).set({ status: 'failed' }).where(eq(tasks.id, TASK_ID));
    await dbHandle.db.insert(sessions).values({
      id: 'ses_bo',
      taskId: TASK_ID,
      hostId: HOST_ID,
      harness: 'droid',
      model: 'deepseek-v4.1-flash-1017',
      status: 'failed',
      endedAt: new Date(),
    });
    await dbHandle.db.insert(automations).values({
      id: 'auto_wd_bo',
      projectId: PROJECT_ID,
      hostId: HOST_ID,
      name: 'watchdog backoff',
      cronExpr: '*/2 * * * *',
      mode: 'watchdog_task',
      targetTaskId: TASK_ID,
      prompt: 'continue',
      enabled: true,
    });
    const baseMs = Date.now() - 10 * 60_000;
    const latestRevivalAt = new Date(baseMs + 4 * 60_000);
    await dbHandle.db.insert(automationRuns).values([
      { id: 'r1', automationId: 'auto_wd_bo', taskId: TASK_ID, status: 'revived', triggeredAt: new Date(baseMs) },
      { id: 'r2', automationId: 'auto_wd_bo', taskId: TASK_ID, status: 'revived', triggeredAt: new Date(baseMs + 2 * 60_000) },
      { id: 'r3', automationId: 'auto_wd_bo', taskId: TASK_ID, status: 'revived', triggeredAt: latestRevivalAt },
    ]);

    // Case A: Productive tool_call occurred AFTER the most recent revival -> revive again
    await dbHandle.db.insert(hostEvents).values({
      id: 'ev_prog',
      hostId: HOST_ID,
      seq: 10,
      sessionId: 'ses_bo',
      taskId: TASK_ID,
      eventType: 'tool_call',
      payloadJson: { toolName: 'Edit', summary: 'fixed css' },
      createdAt: new Date(latestRevivalAt.getTime() + 60_000),
    });
    const productiveRes = await scheduler.trigger('auto_wd_bo', 'system:cron');
    expect(productiveRes.status).toBe('revived');
    expect(sendMessageSpy).toHaveBeenCalledTimes(1);

    // Case B: Zero tool_call progress after the 3rd (now latest) revival -> skipped_backoff
    sendMessageSpy.mockClear();
    const backoffRes = await scheduler.trigger('auto_wd_bo', 'system:cron');
    expect(backoffRes.status).toBe('skipped_backoff');
    expect(sendMessageSpy).not.toHaveBeenCalled();
  });

  it('interrupts a stalled live session (idle >= 15m) before reviving via sendMessage', async () => {
    await dbHandle.db.update(tasks).set({ status: 'running' }).where(eq(tasks.id, TASK_ID));
    await dbHandle.db.insert(sessions).values({
      id: 'ses_stalled',
      taskId: TASK_ID,
      hostId: HOST_ID,
      harness: 'droid',
      model: 'deepseek-v4.1-flash-1017',
      status: 'running',
    });
    await dbHandle.db.insert(hostEvents).values({
      id: 'ev_old',
      hostId: HOST_ID,
      seq: 20,
      sessionId: 'ses_stalled',
      taskId: TASK_ID,
      eventType: 'tool_call',
      payloadJson: { toolName: 'Execute', command: 'npx jest --runInBand' },
      createdAt: new Date(Date.now() - 16 * 60_000),
    });
    await dbHandle.db.insert(automations).values({
      id: 'auto_wd_stall',
      projectId: PROJECT_ID,
      hostId: HOST_ID,
      name: 'watchdog stall',
      cronExpr: '*/2 * * * *',
      mode: 'watchdog_task',
      targetTaskId: TASK_ID,
      prompt: 'resume after stall',
      enabled: true,
    });

    const res = await scheduler.trigger('auto_wd_stall', 'system:cron');
    expect(res.status).toBe('revived');
    expect(interruptTaskSpy).toHaveBeenCalledTimes(1);
    expect(sendMessageSpy).toHaveBeenCalledTimes(1);
    expect(interruptTaskSpy.mock.invocationCallOrder[0]).toBeLessThan(
      sendMessageSpy.mock.invocationCallOrder[0],
    );
  });

  it('revives an interrupted session caused by host_process_restarted while respecting manual interrupts', async () => {
    await dbHandle.db.insert(sessions).values({
      id: 'ses_host_restart',
      taskId: TASK_ID,
      hostId: HOST_ID,
      harness: 'droid',
      model: 'deepseek-v4.1-flash-1017',
      status: 'interrupted',
      endedAt: new Date(),
    });
    await dbHandle.db.insert(hostEvents).values({
      id: 'ev_host_restart',
      hostId: HOST_ID,
      seq: 30,
      sessionId: 'ses_host_restart',
      taskId: TASK_ID,
      eventType: 'status',
      payloadJson: { kind: 'host_interrupted', reason: 'host_process_restarted' },
      createdAt: new Date(),
    });
    await dbHandle.db.insert(automations).values({
      id: 'auto_wd_restart',
      projectId: PROJECT_ID,
      hostId: HOST_ID,
      name: 'watchdog restart',
      cronExpr: '*/2 * * * *',
      mode: 'watchdog_task',
      targetTaskId: TASK_ID,
      prompt: 'resume after host restart',
      enabled: true,
    });

    const restartRes = await scheduler.trigger('auto_wd_restart', 'system:cron');
    expect(restartRes.status).toBe('revived');
    expect(sendMessageSpy).toHaveBeenCalledTimes(1);

    // Manual interrupt (no host_interrupted status event) must still stay skipped
    sendMessageSpy.mockClear();
    await dbHandle.db.insert(sessions).values({
      id: 'ses_manual_int',
      taskId: TASK_ID,
      hostId: HOST_ID,
      harness: 'droid',
      model: 'deepseek-v4.1-flash-1017',
      status: 'interrupted',
      startedAt: new Date(Date.now() + 1000),
      endedAt: new Date(Date.now() + 2000),
    });
    const manualRes = await scheduler.trigger('auto_wd_restart', 'system:cron');
    expect(manualRes.status).toBe('skipped_user_interrupted');
    expect(sendMessageSpy).not.toHaveBeenCalled();
  });

  it('waits with healthy_waiting_subtasks when active subtasks exist and revives once settled past grace window', async () => {
    await dbHandle.db.insert(tasks).values({
      id: 't-child-active',
      projectId: PROJECT_ID,
      hostId: HOST_ID,
      parentTaskId: TASK_ID,
      title: 'Wave 1 child',
      status: 'running',
      harness: 'droid',
      model: 'claude-sonnet-5-5',
      effort: 'high',
      updatedAt: new Date(),
    });
    await dbHandle.db.insert(automations).values({
      id: 'auto_wd_subtasks',
      projectId: PROJECT_ID,
      hostId: HOST_ID,
      name: 'watchdog subtasks',
      cronExpr: '*/2 * * * *',
      mode: 'watchdog_task',
      targetTaskId: TASK_ID,
      prompt: 'merge child branches',
      enabled: true,
    });

    const activeRes = await scheduler.trigger('auto_wd_subtasks', 'system:cron');
    expect(activeRes.status).toBe('healthy_waiting_subtasks');
    expect(sendMessageSpy).not.toHaveBeenCalled();

    // Child settles inside 60s grace window -> still wait for [SUBTASK_EVENT]
    await dbHandle.db
      .update(tasks)
      .set({ status: 'review', updatedAt: new Date() })
      .where(eq(tasks.id, 't-child-active'));
    const graceRes = await scheduler.trigger('auto_wd_subtasks', 'system:cron');
    expect(graceRes.status).toBe('healthy_waiting_subtasks');
    expect(sendMessageSpy).not.toHaveBeenCalled();

    // Child settled > 60s ago -> revive parent to collect & merge
    await dbHandle.db
      .update(tasks)
      .set({ status: 'review', updatedAt: new Date(Date.now() - 90_000) })
      .where(eq(tasks.id, 't-child-active'));
    const settledRes = await scheduler.trigger('auto_wd_subtasks', 'system:cron');
    expect(settledRes.status).toBe('revived');
    expect(sendMessageSpy).toHaveBeenCalledTimes(1);
  });

  it('handles cron stepped ranges, Sunday=7, and rejects empty comma segments matching 0', () => {
    const sun9 = new Date('2026-12-20T01:00:00Z'); // Sunday 09:00 Asia/Shanghai
    const sun10 = new Date('2026-12-20T02:00:00Z');
    const sun11 = new Date('2026-12-20T03:00:00Z');

    expect(matchesCron('0 9-17/2 * * *', sun9, 'Asia/Shanghai')).toBe(true);
    expect(matchesCron('0 9-17/2 * * *', sun10, 'Asia/Shanghai')).toBe(false);
    expect(matchesCron('0 9-17/2 * * *', sun11, 'Asia/Shanghai')).toBe(true);
    expect(matchesCron('0 9 * * 7', sun9, 'Asia/Shanghai')).toBe(true);
    expect(matchesCron('0 9 * * 5-7', sun9, 'Asia/Shanghai')).toBe(true);
    expect(matchesCron('1,,2 9 * * *', sun9, 'Asia/Shanghai')).toBe(false);
    expect(matchesCron('1, 9 * * *', sun9, 'Asia/Shanghai')).toBe(false);
  });

  it('stops one-shot (@once) timers from spinning infinitely on terminal targets, offline hosts, or repeated sendMessage failures', async () => {
    const baseMs = Date.now();
    const getAuto = async (id: string) =>
      (await dbHandle.db.select().from(automations).where(eq(automations.id, id)))[0]!;
    const getRuns = (id: string) =>
      dbHandle.db.select().from(automationRuns).where(eq(automationRuns.automationId, id));

    // 1. Terminal target -> disables cleanly after 1 tick
    await dbHandle.db.update(tasks).set({ status: 'completed' }).where(eq(tasks.id, SUP_TASK_ID));
    const term = await scheduler.createSchedule({
      mode: 'wake_task',
      targetTaskId: SUP_TASK_ID,
      name: 'once-terminal',
      runAt: new Date(baseMs + 1_000),
      prompt: 'ping terminal',
      actor: 'tester',
    });
    await scheduler.tick(new Date(baseMs + 2_000));
    expect((await getAuto(term.id)).enabled).toBe(false);
    expect((await getAuto(term.id)).runAt).toBeNull();

    await dbHandle.db.update(tasks).set({ status: 'review' }).where(eq(tasks.id, SUP_TASK_ID));

    // 2a. Offline host + offlinePolicy='skip' -> disables after 1 skipped_offline run
    hostOnline = false;
    const offSkip = await scheduler.createSchedule({
      mode: 'wake_task',
      targetTaskId: SUP_TASK_ID,
      name: 'once-offline-skip',
      runAt: new Date(baseMs + 1_000),
      offlinePolicy: 'skip',
      prompt: 'ping offline skip',
      actor: 'tester',
    });
    await scheduler.tick(new Date(baseMs + 2_000));
    await scheduler.tick(new Date(baseMs + 12_000));
    expect((await getAuto(offSkip.id)).enabled).toBe(false);
    expect((await getRuns(offSkip.id)).map((r) => r.status)).toEqual(['skipped_offline']);

    // 2b. Offline host + offlinePolicy='queue' -> postpones runAt by 60s instead of spinning every 10s
    const offQueue = await scheduler.createSchedule({
      mode: 'wake_task',
      targetTaskId: SUP_TASK_ID,
      name: 'once-offline-queue',
      runAt: new Date(baseMs + 1_000),
      offlinePolicy: 'queue',
      prompt: 'ping offline queue',
      actor: 'tester',
    });
    const t0 = new Date(baseMs + 2_000);
    await scheduler.tick(t0);
    await scheduler.tick(new Date(t0.getTime() + 10_000));
    expect(await getRuns(offQueue.id)).toHaveLength(1);
    expect((await getAuto(offQueue.id)).runAt!.getTime()).toBe(t0.getTime() + 60_000);

    // 3. Repeated sendMessage failures -> backs off 60s on attempts 1-2, disables on 3rd failure
    hostOnline = true;
    sendMessageSpy.mockRejectedValue(new Error('transient host rpc error'));
    const failAuto = await scheduler.createSchedule({
      mode: 'wake_task',
      targetTaskId: SUP_TASK_ID,
      name: 'once-fail-backoff',
      runAt: new Date(baseMs + 1_000),
      prompt: 'will fail',
      actor: 'tester',
    });
    const f1 = new Date(baseMs + 2_000);
    await scheduler.tick(f1);
    await scheduler.tick(new Date(f1.getTime() + 10_000));
    expect((await getAuto(failAuto.id)).enabled).toBe(true);
    expect((await getAuto(failAuto.id)).runAt!.getTime()).toBe(f1.getTime() + 60_000);
    const f2 = new Date(f1.getTime() + 61_000);
    await scheduler.tick(f2);
    expect((await getAuto(failAuto.id)).enabled).toBe(true);
    await scheduler.tick(new Date(f2.getTime() + 61_000));
    expect((await getAuto(failAuto.id)).enabled).toBe(false);
    expect((await getAuto(failAuto.id)).runAt).toBeNull();
    expect(await getRuns(failAuto.id)).toHaveLength(3);
  });

  it('orders same-millisecond streaming chunks by seq DESC when detecting standalone [WATCHDOG_DONE]', async () => {
    await dbHandle.db.insert(sessions).values({
      id: 'ses_same_ms',
      taskId: TASK_ID,
      hostId: HOST_ID,
      harness: 'droid',
      model: 'deepseek-v4.1-flash-1017',
      status: 'released',
      endedAt: new Date(),
    });
    const sameTs = new Date();
    await dbHandle.db.insert(hostEvents).values([
      { id: 'ev_ms_2', hostId: HOST_ID, seq: 102, sessionId: 'ses_same_ms', taskId: TASK_ID, eventType: 'message', payloadJson: { role: 'assistant', text: 'DONE]\n', delta: true }, createdAt: sameTs },
      { id: 'ev_ms_1', hostId: HOST_ID, seq: 101, sessionId: 'ses_same_ms', taskId: TASK_ID, eventType: 'message', payloadJson: { role: 'assistant', text: 'Completed!\n[WATCHDOG_', delta: true }, createdAt: sameTs },
    ]);
    await dbHandle.db.insert(automations).values({
      id: 'auto_wd_same_ms',
      projectId: PROJECT_ID,
      hostId: HOST_ID,
      name: 'watchdog same ms',
      cronExpr: '*/3 * * * *',
      mode: 'watchdog_task',
      targetTaskId: TASK_ID,
      prompt: 'continue',
      enabled: true,
    });
    const res = await scheduler.trigger('auto_wd_same_ms', 'system:cron');
    expect(res.status).toBe('completed_target');
    expect(sendMessageSpy).not.toHaveBeenCalled();
  });

  it('rejects out-of-range, inverted-range, zero-step, and unfireable @once crons across createSchedule, syncTaskWatchdog, and PATCH /:id', async () => {
    expect(isValidFiveFieldCronExpr('*/15 9-17 1,15 1-12 0-7')).toBe(true);
    expect(isValidFiveFieldCronExpr('5/15 * * * 7')).toBe(true);
    expect(isValidFiveFieldCronExpr('60 * * * *')).toBe(false);
    expect(isValidFiveFieldCronExpr('0 24 * * *')).toBe(false);
    expect(isValidFiveFieldCronExpr('0 9 0 * *')).toBe(false);
    expect(isValidFiveFieldCronExpr('0 9 32 * *')).toBe(false);
    expect(isValidFiveFieldCronExpr('0 9 * 13 *')).toBe(false);
    expect(isValidFiveFieldCronExpr('0 9 * * 8')).toBe(false);
    expect(isValidFiveFieldCronExpr('30-10 * * * *')).toBe(false);
    expect(isValidFiveFieldCronExpr('*/0 * * * *')).toBe(false);
    expect(isValidFiveFieldCronExpr('bad five word cron expr')).toBe(false);
    expect(isValidFiveFieldCronExpr('@once')).toBe(false);
    expect(isValidCronExpr('@once')).toBe(true);

    // 1. createSchedule rejects 5-token garbage & out-of-range fields instead of storing silent zombies
    await expect(
      scheduler.createSchedule({
        projectId: PROJECT_ID,
        name: 'invalid-words',
        cronExpr: 'foo bar baz qux quux',
        actor: 'tester',
      }),
    ).rejects.toThrow(/valid 5-field cron/i);
    await expect(
      scheduler.createSchedule({
        projectId: PROJECT_ID,
        name: 'invalid-hour',
        cronExpr: '0 25 * * *',
        actor: 'tester',
      }),
    ).rejects.toThrow(/valid 5-field cron/i);

    // 2. syncTaskWatchdog rejects @once and out-of-range fields
    await expect(
      scheduler.syncTaskWatchdog(TASK_ID, {
        enabled: true,
        cronExpr: '30-10 * * * *',
        actor: 'tester',
      }),
    ).rejects.toThrow(/valid 5-field cron/i);

    // 3. PATCH /:id blocks out-of-range crons, enabled @once without runAt, and workflow mode without workflowId
    const valid = await scheduler.createSchedule({
      projectId: PROJECT_ID,
      name: 'valid-periodic',
      cronExpr: '0 9 * * *',
      actor: 'tester',
    });

    const app = new Hono<AuthEnv>();
    app.use('*', async (c, next) => {
      c.set('auth', {
        user: {
          id: 'u_test',
          username: 'tester',
          displayName: 'Tester',
          createdAt: new Date(),
        },
        sessionId: 'sess_test',
        csrfToken: 'csrf_test',
      } as AuthEnv['Variables']['auth']);
      await next();
    });
    app.route('/automations', createAutomationRoutes(dbHandle.db, scheduler));

    const badRangePatch = await app.request(`/automations/${valid.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cronExpr: '0 24 * * *' }),
    });
    expect(badRangePatch.status).toBe(400);

    const zombieOncePatch = await app.request(`/automations/${valid.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cronExpr: '@once' }),
    });
    expect(zombieOncePatch.status).toBe(400);

    const missingWfPatch = await app.request(`/automations/${valid.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'workflow' }),
    });
    expect(missingWfPatch.status).toBe(400);
  });

  it('queues scheduled multi-step workflows offline without degrading to plain tasks and self-heals upon host reconnect', async () => {
    let online = false;
    const startedStepPrompts: string[] = [];
    const realHub = {
      isHostOnline: () => online,
      hasHostCapability: () => true,
      onHostOnline: vi.fn(),
      onHostEvent: vi.fn(),
      broadcastToClients: vi.fn(),
      requestHost: vi.fn(async (_hostId: string, frame: { type: string; payload?: Record<string, unknown> }) => {
        if (frame.type === 'git.worktree.create') {
          return {
            worktreePath: 'E:\\tuilan\\.wt\\wf',
            branchName: 'cc/wf-auto',
            baseBranch: 'main',
            mode: String(frame.payload?.mode ?? 'main_dir'),
          };
        }
        return { ok: true };
      }),
    } as unknown as HostHub;

    const realTaskService = new TaskService(dbHandle.db, realHub);
    const mockContextService = {
      resolvePromptVariables: vi.fn(async (tpl: string, t: { title: string; description: string }) =>
        tpl.replaceAll('{{task_title}}', t.title).replaceAll('{{task_goal}}', t.description),
      ),
      refreshTaskLedger: vi.fn(async () => {}),
    } as unknown as ContextService;
    const wfSessionService = {
      onSoftBudgetExceeded: vi.fn(),
      onTaskTurnSettled: vi.fn(),
      sendMessage: sendMessageSpy,
      interruptTask: interruptTaskSpy,
      evaluateTaskSwitchPreflight: vi.fn(async () => null),
      startSessionForTask: vi.fn(async (t: { id: string }, _p: unknown, opts: { sessionId?: string; initialPrompt?: string }) => {
        startedStepPrompts.push(opts.initialPrompt ?? '');
        return { id: opts.sessionId ?? `ses_${t.id}` };
      }),
    } as unknown as SessionService;
    const mockPush = { notifyOwner: vi.fn(async () => {}) } as unknown as PushService;

    const realWorkflowEngine = new WorkflowEngine(
      dbHandle.db,
      realHub,
      realTaskService,
      wfSessionService,
      mockContextService,
      mockPush,
    );
    realTaskService.setOnTaskDispatched(async (task) => {
      if (task.source === 'workflow') {
        await realWorkflowEngine.resumeQueuedWorkflowForTask(task);
      }
    });
    const wfScheduler = new AutomationScheduler(
      dbHandle.db,
      realHub,
      realTaskService,
      realWorkflowEngine,
      wfSessionService,
    );

    // Upfront validation: mode='workflow' requires an existing workflowId
    await expect(
      wfScheduler.createSchedule({
        projectId: PROJECT_ID,
        name: 'missing-wf-id',
        cronExpr: '0 9 * * *',
        mode: 'workflow',
        actor: 'tester',
      }),
    ).rejects.toThrow(/workflowId is required/i);
    await expect(
      wfScheduler.createSchedule({
        projectId: PROJECT_ID,
        name: 'unknown-wf-id',
        cronExpr: '0 9 * * *',
        mode: 'workflow',
        workflowId: 'wf_does_not_exist',
        actor: 'tester',
      }),
    ).rejects.toThrow(/Workflow not found/i);

    const wfAuto = await wfScheduler.createSchedule({
      projectId: PROJECT_ID,
      name: '每日边界审计流',
      cronExpr: '0 9 * * *',
      mode: 'workflow',
      workflowId: 'wf_builtin_audit',
      prompt: '检查离线自愈链路',
      offlinePolicy: 'queue',
      actor: 'tester',
    });

    // Trigger while host is OFFLINE -> must create a queued workflow_run (NOT degrade to source='cron' plain task!)
    const trig = await wfScheduler.trigger(wfAuto.id, 'system:cron');
    expect(trig.status).toBe('queued_offline');
    expect(trig.taskId).toBeTruthy();
    expect(startedStepPrompts).toHaveLength(0);

    const [queuedTask] = await dbHandle.db.select().from(tasks).where(eq(tasks.id, trig.taskId!));
    expect(queuedTask?.source).toBe('workflow');
    expect(queuedTask?.queuedOffline).toBe(true);
    expect(queuedTask?.status).toBe('queued');

    const [queuedWfRun] = await dbHandle.db
      .select()
      .from(workflowRuns)
      .where(eq(workflowRuns.taskId, trig.taskId!));
    expect(queuedWfRun).toBeTruthy();
    expect(queuedWfRun?.workflowId).toBe('wf_builtin_audit');
    expect(queuedWfRun?.status).toBe('queued');

    // Host reconnects -> drainConcurrencyQueue dispatches task and resumes multi-step workflow Step 0!
    online = true;
    await realTaskService.drainConcurrencyQueue(HOST_ID);

    const [resumedWfRun] = await dbHandle.db
      .select()
      .from(workflowRuns)
      .where(eq(workflowRuns.id, queuedWfRun!.id));
    expect(resumedWfRun?.status).toBe('running');

    const steps = await dbHandle.db
      .select()
      .from(stepRuns)
      .where(eq(stepRuns.workflowRunId, queuedWfRun!.id));
    expect(steps).toHaveLength(1);
    expect(steps[0]?.stepIndex).toBe(0);
    expect(steps[0]?.status).toBe('running');
    expect(startedStepPrompts[0]).toContain('[WORKFLOW_AUDIT_ARCH]');
    expect(startedStepPrompts[0]).toContain('检查离线自愈链路');
  });

  it('validates IANA timezones, preserves sibling fields & watchdogEnabled invariants across PATCH /:id, resets cleared custom prompts, and prevents due-runAt spin on watchdog_task', async () => {
    expect(isValidTimeZone('Asia/Shanghai')).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('Invalid/No_Such_Zone')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);

    await expect(
      scheduler.createSchedule({ projectId: PROJECT_ID, name: 'typo-tz', cronExpr: '0 9 * * *', timezone: 'Asia/Shanghia', actor: 'tester' }),
    ).rejects.toThrow(/Invalid IANA timezone/i);

    await dbHandle.db.update(tasks).set({ description: '实现完整支付对账与幂等补偿闭环' }).where(eq(tasks.id, TASK_ID));

    // syncTaskWatchdog custom prompt -> explicit empty string `prompt: "   "` resets back to auto-managed locked goal prompt
    const wdCreated = await scheduler.syncTaskWatchdog(TASK_ID, { enabled: true, prompt: '自定义临时守护指令', actor: 'tester' });
    const wdId = wdCreated.automationId!;
    expect((await dbHandle.db.select().from(automations).where(eq(automations.id, wdId)))[0]?.prompt).toBe('自定义临时守护指令');

    await scheduler.syncTaskWatchdog(TASK_ID, { enabled: true, prompt: '   ', actor: 'tester' });
    const [afterClear] = await dbHandle.db.select().from(automations).where(eq(automations.id, wdId));
    expect(afterClear?.prompt).toContain('【云端防停守护续跑】');
    expect(afterClear?.prompt).toContain('实现完整支付对账与幂等补偿闭环');

    const app = new Hono<AuthEnv>();
    app.use('*', async (c, next) => {
      c.set('auth', {
        user: { id: 'u_test', username: 'tester', displayName: 'Tester', createdAt: new Date() },
        sessionId: 'sess_test',
        csrfToken: 'csrf_test',
      } as AuthEnv['Variables']['auth']);
      await next();
    });
    app.route('/automations', createAutomationRoutes(dbHandle.db, scheduler));
    const patchAuto = (targetId: string, body: Record<string, unknown>) =>
      app.request(`/automations/${targetId}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    expect((await patchAuto(wdId, { timezone: 'Mars/Olympus_Mons' })).status).toBe(400);
    expect((await patchAuto(wdId, { targetTaskId: null })).status).toBe(400);
    expect((await patchAuto(wdId, { targetTaskId: 't-does-not-exist' })).status).toBe(404);

    // Sibling fields + enabled update in a single PATCH request must NOT drop `name` / `timezone` / `maxRuns`
    expect((await patchAuto(wdId, { enabled: true, name: '主控对账防停守护', timezone: 'UTC', maxRuns: 12, cronExpr: '*/5 * * * *' })).status).toBe(200);
    const [afterRich] = await dbHandle.db.select().from(automations).where(eq(automations.id, wdId));
    expect(afterRich?.name).toBe('主控对账防停守护');
    expect(afterRich?.timezone).toBe('UTC');
    expect(afterRich?.maxRuns).toBe(12);
    expect(afterRich?.cronExpr).toBe('*/5 * * * *');

    // Retargeting `targetTaskId` updates `wdId` in place (no orphan row), aligns projectId/hostId, and reconciles `watchdogEnabled`
    expect((await patchAuto(wdId, { enabled: true, targetTaskId: SUP_TASK_ID })).status).toBe(200);
    const allWatchdogs = await dbHandle.db.select().from(automations).where(eq(automations.mode, 'watchdog_task'));
    expect(allWatchdogs).toHaveLength(1);
    expect(allWatchdogs[0]).toMatchObject({ id: wdId, targetTaskId: SUP_TASK_ID, projectId: SUP_PROJECT_ID, hostId: SUP_HOST_ID });
    expect((await dbHandle.db.select().from(tasks).where(eq(tasks.id, TASK_ID)))[0]?.watchdogEnabled).toBe(false);
    expect((await dbHandle.db.select().from(tasks).where(eq(tasks.id, SUP_TASK_ID)))[0]?.watchdogEnabled).toBe(true);

    // Switching mode away from `watchdog_task` -> `wake_task` clears `SUP_TASK_ID.watchdogEnabled`
    expect((await patchAuto(wdId, { mode: 'wake_task', prompt: '定时巡检汇报' })).status).toBe(200);
    expect((await dbHandle.db.select().from(tasks).where(eq(tasks.id, SUP_TASK_ID)))[0]?.watchdogEnabled).toBe(false);

    // Switching a `@once` schedule to `watchdog_task` without a 5-field cronExpr is rejected with 400
    const onceWake = await scheduler.createSchedule({ mode: 'wake_task', targetTaskId: TASK_ID, runAt: new Date(Date.now() + 60_000), prompt: 'once ping', actor: 'tester' });
    expect((await patchAuto(onceWake.id, { mode: 'watchdog_task' })).status).toBe(400);

    // A `watchdog_task` carrying a due `runAt` clears `runAt` after its first non-counted `healthy_running` check (no 10s spin)
    await dbHandle.db.update(tasks).set({ status: 'running' }).where(eq(tasks.id, TASK_ID));
    await dbHandle.db.insert(sessions).values({ id: 'ses_spin_guard', taskId: TASK_ID, hostId: HOST_ID, harness: 'droid', model: 'deepseek-v4.1-flash-1017', status: 'running' });
    const tBase = new Date('2026-12-25T01:02:05Z'); // minute=2 (does NOT match */15)
    await dbHandle.db.insert(hostEvents).values({ id: 'ev_spin_guard', hostId: HOST_ID, seq: 1, sessionId: 'ses_spin_guard', taskId: TASK_ID, eventType: 'tool_call', payloadJson: { toolName: 'Read' }, createdAt: new Date() });
    await dbHandle.db.insert(automations).values({
      id: 'auto_wd_due_runat',
      projectId: PROJECT_ID,
      hostId: HOST_ID,
      name: 'delayed watchdog',
      cronExpr: '*/15 * * * *',
      timezone: 'UTC',
      mode: 'watchdog_task',
      targetTaskId: TASK_ID,
      prompt: 'check',
      runAt: new Date(tBase.getTime() - 1_000),
      enabled: true,
    });

    expect(await scheduler.tick(tBase)).toBeGreaterThanOrEqual(1);
    expect((await dbHandle.db.select().from(automations).where(eq(automations.id, 'auto_wd_due_runat')))[0]?.runAt).toBeNull();
    expect(await scheduler.tick(new Date(tBase.getTime() + 10_000))).toBe(0);
  });

  it('guards backlog_drain single-flight/review-cap/circuit-breaker receipts, PATCH chat-project rejection, and wake_task transient-disconnect runAt settlement', async () => {
    const startDrainMock = vi.fn();
    const wakeResidentMock = vi.fn(async () => {
      throw new Error('宿主机当前离线 (socket_close)');
    });
    scheduler.setLearningService({
      startProjectBacklogDrain: startDrainMock,
      wakeResidentForScheduledScan: wakeResidentMock,
    } as unknown as Parameters<AutomationScheduler['setLearningService']>[0]);

    const app = new Hono<AuthEnv>();
    app.use('*', async (c, next) => {
      c.set('auth', {
        user: { id: 'u_test', username: 'tester', displayName: 'Tester', createdAt: new Date() },
        sessionId: 'sess_test',
        csrfToken: 'csrf_test',
      } as AuthEnv['Variables']['auth']);
      await next();
    });
    app.route('/automations', createAutomationRoutes(dbHandle.db, scheduler));

    // 1. POST /automations & listSchedules return drainMode/maxConcurrency parity
    const tDue = new Date('2026-12-29T00:30:00.000Z');
    const createRes = await app.request('/automations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: PROJECT_ID,
        name: '单次延迟清池',
        mode: 'backlog_drain',
        runAt: tDue.toISOString(),
        drainMode: 'parallel',
        maxConcurrency: 3,
      }),
    });
    expect(createRes.status).toBe(201);
    const createdBody = (await createRes.json()) as {
      id: string;
      mode: string;
      drainMode?: string;
      maxConcurrency?: number;
    };
    expect(createdBody.mode).toBe('backlog_drain');
    expect(createdBody.drainMode).toBe('parallel');
    expect(createdBody.maxConcurrency).toBe(3);

    const listed = await scheduler.listSchedules({ projectId: PROJECT_ID });
    const listedItem = listed.items.find((i) => i.id === createdBody.id);
    expect(listedItem?.drainMode).toBe('parallel');
    expect(listedItem?.maxConcurrency).toBe(3);

    // 2. Active drain in-flight -> honest `skipped_busy`, does NOT burn runCount/disable @once, postpones runAt +60s
    startDrainMock.mockResolvedValueOnce({
      drainState: { active: true, mode: 'parallel', maxConcurrency: 3, pausedReason: null },
      startedRun: null,
      startedRuns: [],
      eligibleCount: 5,
      poisonedCount: 0,
      alreadyRunning: true,
      message: '当前在跑沙箱结束后将自动串行接力下一批',
    });
    const busyTrig = await scheduler.trigger(createdBody.id, 'system:cron', undefined, undefined, tDue);
    expect(busyTrig.status).toBe('skipped_busy');
    const [afterBusy] = await dbHandle.db.select().from(automations).where(eq(automations.id, createdBody.id));
    expect(afterBusy?.enabled).toBe(true);
    expect(afterBusy?.runCount).toBe(0);
    expect(afterBusy?.runAt?.getTime()).toBe(tDue.getTime() + 60_000);

    // 3. Pending review cap reached -> honest `skipped_waiting_human`, preserves @once & postpones runAt +60s
    const tRetry = new Date(tDue.getTime() + 60_000);
    startDrainMock.mockResolvedValueOnce({
      drainState: { active: true, mode: 'parallel', maxConcurrency: 3, pausedReason: 'review_backlog_cap' },
      startedRun: null,
      startedRuns: [],
      eligibleCount: 5,
      poisonedCount: 0,
      alreadyRunning: false,
      message: '待确认提案已达上限',
    });
    const capTrig = await scheduler.trigger(createdBody.id, 'system:cron', undefined, undefined, tRetry);
    expect(capTrig.status).toBe('skipped_waiting_human');
    const [afterCap] = await dbHandle.db.select().from(automations).where(eq(automations.id, createdBody.id));
    expect(afterCap?.enabled).toBe(true);
    expect(afterCap?.runCount).toBe(0);
    expect(afterCap?.runAt?.getTime()).toBe(tRetry.getTime() + 60_000);

    // 4. Circuit breaker -> honest `failed` receipt (not fake `dispatched`)
    const tFail = new Date(tRetry.getTime() + 60_000);
    startDrainMock.mockResolvedValueOnce({
      drainState: { active: false, mode: 'parallel', maxConcurrency: 3, pausedReason: 'circuit_breaker' },
      startedRun: null,
      startedRuns: [],
      eligibleCount: 5,
      poisonedCount: 0,
      alreadyRunning: false,
      message: '连续失败已自动熔断',
    });
    const failTrig = await scheduler.trigger(createdBody.id, 'system:cron', undefined, undefined, tFail);
    expect(failTrig.status).toBe('failed');
    const [afterFail] = await dbHandle.db.select().from(automations).where(eq(automations.id, createdBody.id));
    expect(afterFail?.runCount).toBe(0);
    expect(afterFail?.runAt?.getTime()).toBe(tFail.getTime() + 60_000);

    // 5. PATCH /:id rejects converting a proj_chat_* automation into mode='backlog_drain'
    await dbHandle.db.insert(projects).values({
      id: 'proj_chat_guard',
      hostId: HOST_ID,
      name: 'Direct Chat',
      repoPath: '/tmp/chat',
    });
    const chatAuto = await scheduler.createSchedule({
      projectId: 'proj_chat_guard',
      name: 'chat cron',
      cronExpr: '0 9 * * *',
      mode: 'task',
      prompt: 'daily note',
      actor: 'tester',
    });
    const badPatch = await app.request(`/automations/${chatAuto.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'backlog_drain' }),
    });
    expect(badPatch.status).toBe(400);

    // 6. PATCH /:id switching watchdog_task -> backlog_drain clears stale targetTaskId & reconciles watchdogEnabled
    const wdSync = await scheduler.syncTaskWatchdog(TASK_ID, { enabled: true, actor: 'tester' });
    const switchPatch = await app.request(`/automations/${wdSync.automationId!}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'backlog_drain', drainMode: 'serial' }),
    });
    expect(switchPatch.status).toBe(200);
    const [switchedAuto] = await dbHandle.db
      .select()
      .from(automations)
      .where(eq(automations.id, wdSync.automationId!));
    expect(switchedAuto?.mode).toBe('backlog_drain');
    expect(switchedAuto?.targetTaskId).toBeNull();
    expect(switchedAuto?.prompt).toContain('[drain:serial:1]');
    expect((await dbHandle.db.select().from(tasks).where(eq(tasks.id, TASK_ID)))[0]?.watchdogEnabled).toBe(false);

    // 7. Resident wake_task hitting transient disconnect mid-handshake settles due @once runAt (no 10s spin)
    await dbHandle.db.insert(tasks).values({
      id: 't-resident-spin',
      projectId: PROJECT_ID,
      hostId: HOST_ID,
      title: 'CC-AGENT 问题反馈与自进化管家',
      status: 'review',
      source: 'resident_evolution',
      harness: 'codex',
      model: 'gpt-6.2-sol',
      effort: 'high',
    });
    const tWakeDue = new Date('2026-12-29T01:00:00.000Z');
    const onceResidentWake = await scheduler.createSchedule({
      mode: 'wake_task',
      targetTaskId: 't-resident-spin',
      runAt: tWakeDue,
      offlinePolicy: 'skip',
      prompt: 'resident scan',
      actor: 'tester',
    });
    const wakeRes = await scheduler.trigger(
      onceResidentWake.id,
      'system:cron',
      undefined,
      undefined,
      tWakeDue,
    );
    expect(wakeRes.status).toBe('skipped_offline');
    const [afterWake] = await dbHandle.db
      .select()
      .from(automations)
      .where(eq(automations.id, onceResidentWake.id));
    expect(afterWake?.enabled).toBe(false);
    expect(afterWake?.runAt).toBeNull();
  });
});
