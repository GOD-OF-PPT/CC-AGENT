import crypto from 'node:crypto';
import http from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { createApp } from './app.js';
import { ApprovalService } from './approvals/routes.js';
import { AutomationScheduler } from './automations/routes.js';
import { ImageCapabilityService } from './capabilities/image.js';
import { ModelChannelService } from './channels/service.js';
import { ContextService } from './context/service.js';
import { createDb, type DbHandle } from './db/index.js';
import { ExternalSessionService } from './external/routes.js';
import { GithubService } from './github/routes.js';
import { GoalEngine } from './goals/engine.js';
import { HostHub, type HostHubOptions } from './hosts/hub.js';
import { LearningAndEvolutionService } from './learning/service.js';
import { McpOrchestrationService } from './mcp/server.js';
import { ModelCatalogService } from './models/routes.js';
import { PtyRelay } from './pty/relay.js';
import { PushService } from './push/service.js';
import { QuotaService } from './quotas/routes.js';
import { CommandOutputHub } from './sessions/commandOutputHub.js';
import { SessionService, type SessionServiceOptions } from './sessions/service.js';
import { SkillsCatalogService } from './skills/routes.js';
import { SupervisorEngine } from './supervisor/engine.js';
import { TaskService } from './tasks/service.js';
import {
  buildTeamOrchestratorInitialPrompt,
  TeamService,
  type OrchestratorWorkflowBlueprint,
} from './teams/routes.js';
import { UsageService } from './usage/service.js';
import { WorkflowEngine } from './workflows/engine.js';

export interface CloudServerOptions {
  port?: number;
  host?: string;
  databaseUrl?: string;
  dbHandle?: DbHandle;
  bootstrapToken?: string;
  sessionSecret?: string;
  publicOrigin?: string;
  rateLimitMax?: number;
  webDistDir?: string;
  hubOptions?: HostHubOptions;
  offlineTaskGraceMs?: number;
  sessionServiceOptions?: SessionServiceOptions;
  goalEngineOptions?: { settleDelayMs?: number; sweepIntervalMs?: number };
  enableAutoResidentBootstrap?: boolean;
}

export interface RunningCloudServer {
  server: http.Server;
  dbHandle: DbHandle;
  hub: HostHub;
  port: number;
  url: string;
  wsUrl: string;
  bootstrapToken: string;
  close(): Promise<void>;
}

export async function startCloudServer(options: CloudServerOptions = {}): Promise<RunningCloudServer> {
  const ownsDb = !options.dbHandle;
  const dbHandle =
    options.dbHandle ??
    (await createDb(options.databaseUrl ?? process.env.DATABASE_URL ?? 'pglite://./.data/pglite'));
  await dbHandle.ensureSchema();

  const bootstrapToken =
    options.bootstrapToken ??
    process.env.BOOTSTRAP_TOKEN?.trim() ??
    crypto.randomBytes(24).toString('hex');

  const sessionSecret =
    options.sessionSecret ??
    process.env.SESSION_SECRET?.trim() ??
    crypto.randomBytes(32).toString('hex');

  const hub = new HostHub(dbHandle.db, options.hubOptions);
  await hub.resetAllHostsOfflineOnStartup();
  const ptyRelay = new PtyRelay(dbHandle.db, hub);
  ptyRelay.attach();
  const commandOutputHub = new CommandOutputHub(hub);
  const pushService = new PushService(dbHandle.db);
  const approvalService = new ApprovalService(dbHandle.db, hub, pushService);
  const quotaService = new QuotaService(dbHandle.db, hub, pushService);
  await quotaService.seedDefaults();
  quotaService.startPeriodicPolling();
  const modelService = new ModelCatalogService(dbHandle.db, hub);
  const channelService = new ModelChannelService(dbHandle.db, hub, sessionSecret);
  const skillsService = new SkillsCatalogService(dbHandle.db, hub);
  const externalService = new ExternalSessionService(dbHandle.db, hub);
  await externalService.clearAllStaleActiveWritingOnStartup();
  const teamService = new TeamService(dbHandle.db);
  await teamService.seedDefaults();
  const taskService = new TaskService(dbHandle.db, hub);
  taskService.setTeamService(teamService);
  const sessionService = new SessionService(dbHandle.db, hub, {
    ...options.sessionServiceOptions,
    offlineTaskGraceMs: options.offlineTaskGraceMs ?? options.sessionServiceOptions?.offlineTaskGraceMs,
  });
  sessionService.setChannelService(channelService);
  sessionService.setTeamService(teamService);
  const usageService = new UsageService(dbHandle.db);
  sessionService.setUsageService(usageService);
  await usageService
    .backfillHistoricalUsage()
    .then((bf) => {
      if (bf.backfilledEvents > 0 || bf.backfilledSessions > 0) {
        console.log(
          `[cc-cloud] usage backfill complete: events=${bf.backfilledEvents} sessions=${bf.backfilledSessions}`,
        );
      }
    })
    .catch((err) => {
      console.error('[cc-cloud] backfillHistoricalUsage failed:', err);
    });
  sessionService.onTaskTurnSettled(({ hostId }) => {
    void taskService.drainConcurrencyQueue(hostId).catch(() => {});
    quotaService.requestHostQuotaPoll(hostId, { minIntervalMs: 45_000 });
    void channelService.pollFactorySubscriptionQuotas(undefined, { minIntervalMs: 45_000 }).catch(() => {});
  });
  externalService.setSessionService(sessionService);
  sessionService.setBeforeReattachReleasedTask(async (task) => {
    await externalService.syncReleasedTaskDelta(task, { force: true });
  });
  externalService.setQuotaService(quotaService);
  quotaService.onRefreshRequest(() => externalService.refreshCodexQuotasFromHosts());
  quotaService.onRefreshRequest(() => channelService.pollFactorySubscriptionQuotas());
  void channelService.pollFactorySubscriptionQuotas().catch(() => {});
  await sessionService.reconcileZombieTasks();
  await sessionService.scheduleStartupOfflineReconcile();
  const githubService = new GithubService(dbHandle.db, hub, taskService);
  const contextService = new ContextService(dbHandle.db, hub, taskService, sessionService);
  const imageService = new ImageCapabilityService(dbHandle.db, hub, sessionService, contextService);
  const workflowEngine = new WorkflowEngine(dbHandle.db, hub, taskService, sessionService, contextService, pushService);
  workflowEngine.setTeamService(teamService);
  workflowEngine.setChannelService(channelService);
  teamService.setFallbackResolver((hostId, harness, model, channelId) =>
    workflowEngine.selectFallbackTarget(hostId, harness, model, channelId),
  );
  await workflowEngine.seedBuiltins();
  await workflowEngine.reconcileRunningWorkflows();
  const automationScheduler = new AutomationScheduler(
    dbHandle.db,
    hub,
    taskService,
    workflowEngine,
    sessionService,
  );
  const learningService = new LearningAndEvolutionService({
    db: dbHandle.db,
    hub,
    taskService,
    sessionService,
    skillsService,
    automationScheduler,
    approvalService,
    pushService,
  });
  sessionService.setLearningService(learningService);
  approvalService.setLearningService(learningService);
  automationScheduler.setLearningService(learningService);
  automationScheduler.start();
  const mcpService = new McpOrchestrationService({
    db: dbHandle.db,
    hub,
    taskService,
    sessionService,
    contextService,
    imageService,
    teamService,
    pushService,
    githubService,
    approvalService,
    externalService,
    automationScheduler,
    modelService,
    channelService,
    learningService,
  });
  const autoResidentBootstrap =
    options.enableAutoResidentBootstrap ?? (dbHandle.driver !== 'pglite');
  if (autoResidentBootstrap) {
    learningService.startAutonomousFoundationLoop();
    void learningService.ensureResidentFeedbackSession().catch((err) => {
      console.error('[cc-cloud] ensureResidentFeedbackSession startup failed:', err);
    });
    hub.onHostOnline((hostId) => {
      void learningService
        .ensureResidentFeedbackSession({ hostId })
        .catch(() => {})
        .then(() => learningService.syncGlobalLearningsToHost(hostId))
        .catch(() => {})
        .then(() => learningService.drainQueuedFeedbackReportsForHost(hostId))
        .catch(() => {})
        .then(() => learningService.resumeActiveBacklogDrainsForHost(hostId))
        .catch(() => {});
      learningService.scheduleFoundationAutoCycleForHost(hostId, 20_000);
    });
  }
  const supervisorEngine = new SupervisorEngine({
    db: dbHandle.db,
    hub,
    taskService,
    sessionService,
    contextService,
    teamService,
    pushService,
  });
  mcpService.setSupervisorHandler(supervisorEngine);
  supervisorEngine.start();
  const goalEngine = new GoalEngine({
    db: dbHandle.db,
    hub,
    taskService,
    sessionService,
    contextService,
    pushService,
    selectFallbackTarget: (hostId, harness, model, channelId) =>
      workflowEngine.selectFallbackTarget(hostId, harness, model, channelId ?? null),
    settleDelayMs: options.goalEngineOptions?.settleDelayMs,
    sweepIntervalMs: options.goalEngineOptions?.sweepIntervalMs,
  });
  mcpService.setGoalEngine(goalEngine);
  goalEngine.start();
  taskService.setOnTaskDispatched(async (task, project) => {
    if (task.source === 'workflow') {
      await workflowEngine.resumeQueuedWorkflowForTask(task);
      return;
    }
    const ref =
      task.sourceRefJson && typeof task.sourceRefJson === 'object'
        ? (task.sourceRefJson as Record<string, unknown>)
        : null;
    if (
      task.parentTaskId &&
      ref?.subtaskDispatch &&
      typeof ref.subtaskDispatch === 'object' &&
      mcpService
    ) {
      await mcpService.resumeQueuedSubtaskSession(task, project);
      return;
    }
    // A queued cross-session acceptance request already carries the full reviewer prompt;
    // deliver it as the initial turn now that the workspace is ready instead of burning a
    // generic description turn first.
    if (await sessionService.hasQueuedAcceptanceRequest(task.id).catch(() => false)) {
      const delivered = await sessionService
        .drainNextQueuedItem(task.id, 'system:queued_acceptance')
        .catch(() => false);
      if (delivered) return;
    }
    if (task.source === 'auto_reviewer') {
      return;
    }
    if (task.description && task.description.trim() !== '') {
      const collaborationMode =
        ref?.collaborationMode === 'plan' || ref?.collaborationMode === 'default'
          ? ref.collaborationMode
          : undefined;
      let initialPrompt: string | undefined;
      let userVisiblePrompt: string | undefined;
      if (task.teamTemplateId && task.role === 'orchestrator' && !task.parentTaskId) {
        const bp =
          ref?.workflowBlueprint && typeof ref.workflowBlueprint === 'object'
            ? (ref.workflowBlueprint as OrchestratorWorkflowBlueprint)
            : null;
        initialPrompt = await buildTeamOrchestratorInitialPrompt(
          teamService,
          task,
          task.description.trim(),
          bp,
        );
        userVisiblePrompt = task.description.trim();
      }
      await sessionService.startSessionForTask(task, project, {
        ...(collaborationMode ? { collaborationMode } : {}),
        ...(initialPrompt ? { initialPrompt, userVisiblePrompt } : {}),
      });
    }
  });

  const app = createApp({
    dbHandle,
    hub,
    taskService,
    sessionService,
    approvalService,
    pushService,
    quotaService,
    modelService,
    channelService,
    skillsService,
    externalService,
    githubService,
    contextService,
    imageService,
    workflowEngine,
    automationScheduler,
    teamService,
    mcpService,
    supervisorEngine,
    goalEngine,
    usageService,
    learningService,
    bootstrapToken,
    sessionSecret,
    publicOrigin: options.publicOrigin ?? process.env.PUBLIC_ORIGIN?.trim(),
    rateLimitMax: options.rateLimitMax,
    webDistDir: options.webDistDir ?? process.env.WEB_DIST_DIR?.trim(),
  });

  const listener = getRequestListener(app.fetch);
  const server = http.createServer(listener);
  hub.attach(server);

  const bindHost = options.host ?? process.env.HOST ?? '127.0.0.1';
  const bindPort = options.port ?? Number(process.env.PORT ?? 8787);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(bindPort, bindHost, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : bindPort;
  const url = `http://${bindHost}:${actualPort}`;
  const wsUrl = `ws://${bindHost}:${actualPort}`;

  return {
    server,
    dbHandle,
    hub,
    port: actualPort,
    url,
    wsUrl,
    bootstrapToken,
    close: async () => {
      commandOutputHub.close();
      quotaService.stop();
      externalService.stop();
      sessionService.stop();
      supervisorEngine.stop();
      goalEngine.stop();
      automationScheduler.stop();
      learningService.stop();
      await hub.closeAll();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      if (ownsDb) {
        await dbHandle.close();
      }
    },
  };
}

const isMain =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('/server.ts') || process.argv[1].endsWith('/server.js'));

if (isMain) {
  process.on('unhandledRejection', (reason) => {
    console.error('[cc-cloud] unhandledRejection (isolated to preserve live WSS hub):', reason);
  });
  startCloudServer()
    .then((running) => {
      console.log(`[cc-cloud] listening on ${running.url} (driver=${running.dbHandle.driver})`);
      if (!process.env.BOOTSTRAP_TOKEN) {
        console.log(`[cc-cloud] initial single-owner BOOTSTRAP_TOKEN: ${running.bootstrapToken}`);
      }
    })
    .catch((err) => {
      console.error('[cc-cloud] failed to start:', err);
      process.exit(1);
    });
}
