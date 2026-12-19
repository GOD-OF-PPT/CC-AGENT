import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutomationScheduler, matchesCron } from '../src/automations/routes.js';
import { createDb, type DbHandle } from '../src/db/index.js';
import {
  automationRuns,
  automations,
  hostEvents,
  hosts,
  projects,
  sessions,
  tasks,
} from '../src/db/schema.js';
import type { HostHub } from '../src/hosts/hub.js';
import { McpOrchestrationService } from '../src/mcp/server.js';
import type { SessionService } from '../src/sessions/service.js';
import type { TaskService } from '../src/tasks/service.js';
import type { WorkflowEngine } from '../src/workflows/engine.js';

describe('AutomationScheduler existing-task watchdog & wakeup', () => {
  let dbHandle: DbHandle;
  let scheduler: AutomationScheduler;
  let hostOnline = true;
  let sendMessageSpy: ReturnType<typeof vi.fn>;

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

    await dbHandle.executeRaw(
      'TRUNCATE TABLE automation_runs, automations, approvals, host_events, sessions, tasks, projects, hosts, audit_logs CASCADE;',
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

  it('auto-disables watchdog when assistant emits [WATCHDOG_DONE] across delta chunks', async () => {
    await dbHandle.db.insert(sessions).values({
      id: 'ses_done',
      taskId: TASK_ID,
      hostId: HOST_ID,
      harness: 'droid',
      model: 'deepseek-v4.1-flash-1017',
      status: 'released',
      endedAt: new Date(),
    });
    await dbHandle.db.insert(hostEvents).values([
      {
        id: 'ev_m1',
        hostId: HOST_ID,
        seq: 1,
        sessionId: 'ses_done',
        taskId: TASK_ID,
        eventType: 'message',
        payloadJson: { role: 'assistant', text: 'All 63 items verified. [WATCHDOG_', delta: true },
        createdAt: new Date(Date.now() - 2000),
      },
      {
        id: 'ev_m2',
        hostId: HOST_ID,
        seq: 2,
        sessionId: 'ses_done',
        taskId: TASK_ID,
        eventType: 'message',
        payloadJson: { role: 'assistant', text: 'DONE]', delta: true },
        createdAt: new Date(Date.now() - 1000),
      },
    ]);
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

    const res = await scheduler.trigger('auto_wd_4', 'system:cron');
    expect(res.status).toBe('completed_target');
    expect(sendMessageSpy).not.toHaveBeenCalled();

    const [autoRow] = await dbHandle.db
      .select()
      .from(automations)
      .where(eq(automations.id, 'auto_wd_4'));
    expect(autoRow.enabled).toBe(false);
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
      payloadJson: { role: 'assistant', text: 'Finished everything [WATCHDOG_DONE]' },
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
});
