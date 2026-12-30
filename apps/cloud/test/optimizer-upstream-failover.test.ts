import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db/index.js';
import {
  hostEvents,
  hosts,
  projectFeatureNodes,
  projectOptimizationConfigs,
  projectOptimizationRuns,
  projects,
  sessions,
  tasks,
} from '../src/db/schema.js';
import { HostHub } from '../src/hosts/hub.js';
import { createInitialPipelineStages, updatePipelineStage } from '../src/learning/multiAgentPipeline.js';
import { ProjectSelfOptimizationEngine } from '../src/learning/projectOptimizer.js';
import { SessionService } from '../src/sessions/service.js';
import { TaskService } from '../src/tasks/service.js';

describe('ProjectOptimizationService multi-slot upstream failover & geo-block skip', () => {
  it('fails over Stage 5 tester across droid(429) -> antigravity(400 location) -> codex(healthy) without false MALFORMED_TEST_VERDICT', async () => {
    const dbHandle = await createDb('memory://');
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    const hub = new HostHub(db);
    const taskService = new TaskService(db, hub);
    const sessionService = new SessionService(db, hub);

    const startedSlots: Array<{ harness: string; channelId: string | null; model: string; sessionId: string }> = [];
    let sessionSeq = 1;

    const optimizer = new ProjectSelfOptimizationEngine({
      db,
      hub,
      taskService,
      sessionService,
      bridge: {
        getAuditDimensions: () => [],
        buildFoundationBriefMarkdown: async () => '',
        buildSelfEvolutionDigestMarkdown: async () => '',
        resolveExecutorForProject: async (o) => ({
          hostId: o.primary.hostId || o.hostId,
          harness: o.primary.harness,
          channelId: o.primary.channelId ?? null,
          model: o.primary.model,
          effort: o.primary.effort,
          usedFallback: false,
          reason: 'mock',
        }),
        ensureResidentForProject: async () => ({
          taskId: 't_resident',
          automationId: 'auto_1',
          provisioned: false,
        }),
        recordPromotedGlobalLearning: async () => ({ itemId: 'li_1' }),
      },
    });

    try {
      await db.insert(hosts).values({
        id: 'hst_win_1',
        name: 'DESKTOP-TEST',
        os: 'windows',
        arch: 'amd64',
        version: '0.4.36',
        tokenHash: 'hash_opt_failover',
        online: true,
      });
      await db.insert(projects).values({
        id: 'prj_opt_1',
        hostId: 'hst_win_1',
        name: 'CC-AGENT',
        repoPath: 'E:/githome/cc-agent',
      });
      await db.insert(projectFeatureNodes).values({
        id: 'pfn_opt_1',
        projectId: 'prj_opt_1',
        canonicalRepoKey: 'cc-agent',
        nodeKey: 'web-visible-ui-ux.workflows',
        domainKey: 'web-visible-ui-ux',
        domainTitle: 'Web UI/UX',
        title: '工作流与任务联动',
        description: 'workflows',
        webPathsJson: ['apps/web/src/features/workflows/WorkflowPage.tsx'],
        cloudPathsJson: [],
        hostPathsJson: [],
        healthScore: 80,
      });
      await db.insert(projectOptimizationConfigs).values({
        projectId: 'prj_opt_1',
        hostId: 'hst_win_1',
        enabled: true,
        primaryExecutorJson: {
          hostId: 'hst_win_1',
          harness: 'antigravity',
          channelId: null,
          model: 'gemini-4-neon',
          effort: 'xhigh',
        },
        fallbackExecutorsJson: [
          {
            hostId: 'hst_win_1',
            harness: 'codex',
            channelId: null,
            model: 'gpt-6.2-sol',
            effort: 'xhigh',
          },
        ],
        roleExecutorsJson: {
          tester: {
            hostId: 'hst_win_1',
            harness: 'droid',
            channelId: 'ch_droid_1',
            model: 'deepseek-v4.1-flash-1214',
            effort: 'max',
          },
        },
        autoPoolFallbackEnabled: true,
      });
      await db.insert(tasks).values({
        id: 't_opt_cand',
        projectId: 'prj_opt_1',
        hostId: 'hst_win_1',
        title: 'opt run',
        description: 'opt',
        mode: 'worktree',
        worktreePath: 'E:/githome/cc-agent/.wt',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'xhigh',
        permissionLevel: 'auto_in_worktree',
        status: 'running',
      });
      await db.insert(sessions).values({
        id: 'ses_tester_1',
        taskId: 't_opt_cand',
        hostId: 'hst_win_1',
        role: 'opt_tester',
        harness: 'droid',
        channelId: 'ch_droid_1',
        model: 'deepseek-v4.1-flash-1214',
        effort: 'max',
        permissionLevel: 'auto_in_worktree',
        status: 'failed',
      });
      await db.insert(hostEvents).values({
        id: 'ev_429_1',
        hostId: 'hst_win_1',
        seq: 10,
        taskId: 't_opt_cand',
        sessionId: 'ses_tester_1',
        eventType: 'rate_limit',
        payloadJson: {
          message: 'rpc error for session/prompt: {"code":-32603,"message":"Internal error: 429 Rate limit exceeded"}',
        },
      });

      const initialStages = updatePipelineStage(createInitialPipelineStages(), 'tester', {
        status: 'running',
        round: 0,
        sessionId: 'ses_tester_1',
        harness: 'droid',
        channelId: 'ch_droid_1',
        model: 'deepseek-v4.1-flash-1214',
        startedAt: new Date().toISOString(),
      });

      await db.insert(projectOptimizationRuns).values({
        id: 'por_failover_1',
        projectId: 'prj_opt_1',
        hostId: 'hst_win_1',
        candidateTaskId: 't_opt_cand',
        sessionId: 'ses_tester_1',
        auditDimension: 'web-visible-ui-ux',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        status: 'running',
        featureNodeKey: 'web-visible-ui-ux.workflows',
        featureNodeTitle: '工作流与任务联动',
        pipelineStage: 'testing',
        reworkRound: 0,
        stagesJson: initialStages,
        gateReportJson: {
          pipelineMode: 'multi_agent_6role',
          lastStagePromptFull: 'Run targeted tests and output <TEST_VERDICT_JSON>.',
          planSpec: {
            changeKind: 'ui_ux',
            title: '工作流修复',
            rootCause: 'test',
            antiBandAidCheck: 'ok',
            allowedFiles: ['apps/web/src/features/workflows/WorkflowPage.tsx'],
            nonGoals: [],
            sevenStateContract: 'ok',
            targetedTests: [],
          },
        },
      });

      vi.spyOn(hub, 'isHostOnline').mockReturnValue(true);
      vi.spyOn(sessionService, 'startSessionForTask').mockImplementation(async (_task, _proj, opts) => {
        const id = `ses_retry_${++sessionSeq}`;
        startedSlots.push({
          harness: opts.harness ?? 'codex',
          channelId: opts.channelId ?? null,
          model: opts.model ?? '',
          sessionId: id,
        });
        await db.insert(sessions).values({
          id,
          taskId: 't_opt_cand',
          hostId: 'hst_win_1',
          role: opts.role ?? 'opt_tester',
          harness: opts.harness ?? 'codex',
          channelId: opts.channelId ?? null,
          model: opts.model ?? '',
          effort: opts.effort ?? 'high',
          permissionLevel: 'auto_in_worktree',
          status: 'running',
        });
        return { id } as unknown as Awaited<ReturnType<SessionService['startSessionForTask']>>;
      });

      // Attempt 1 fails with droid 429 -> must fail over to slot #2 (antigravity/gemini-4-neon)
      await optimizer.handleProjectOptimizerTurnSettled({
        hostId: 'hst_win_1',
        taskId: 't_opt_cand',
        sessionId: 'ses_tester_1',
        sessionRole: 'opt_tester',
        status: 'failed',
      });
      expect(startedSlots).toHaveLength(1);
      expect(startedSlots[0]).toMatchObject({
        harness: 'antigravity',
        model: 'gemini-4-neon',
      });

      // Attempt 2 (antigravity) emits 400 location-unsupported banner even if settled as idle
      const agySessionId = startedSlots[0]!.sessionId;
      await db.insert(hostEvents).values({
        id: 'ev_agy_400_banner',
        hostId: 'hst_win_1',
        seq: 20,
        taskId: 't_opt_cand',
        sessionId: agySessionId,
        eventType: 'message',
        payloadJson: {
          role: 'assistant',
          text: '\n⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.\n',
        },
      });
      await optimizer.handleProjectOptimizerTurnSettled({
        hostId: 'hst_win_1',
        taskId: 't_opt_cand',
        sessionId: agySessionId,
        sessionRole: 'opt_tester',
        status: 'idle',
      });

      // Must NOT abort with MALFORMED_TEST_VERDICT — must advance to slot #3 (codex/gpt-6.2-sol)
      // and blacklist hst_win_1::antigravity for the rest of this run!
      expect(startedSlots).toHaveLength(2);
      expect(startedSlots[1]).toMatchObject({
        harness: 'codex',
        model: 'gpt-6.2-sol',
      });

      const [runAfterRetry2] = await db
        .select()
        .from(projectOptimizationRuns)
        .where(eq(projectOptimizationRuns.id, 'por_failover_1'))
        .limit(1);
      expect(runAfterRetry2?.status).toBe('running');
      const gateAfter2 = (runAfterRetry2?.gateReportJson ?? {}) as Record<string, unknown>;
      expect(gateAfter2.runFailedHarnessKeys).toEqual(['hst_win_1::antigravity']);
      expect(
        (gateAfter2.stageFailedSlotKeys as Record<string, string[]>)?.['tester:r0'],
      ).toEqual([
        'hst_win_1::droid::ch_droid_1::deepseek-v4.1-flash-1214',
        'hst_win_1::antigravity::native::gemini-4-neon',
      ]);

      // If slot #3 (codex) ALSO fails with an upstream error, abort with UPSTREAM_EXECUTOR_ERROR
      // and surface the real error summary (NOT MALFORMED_TEST_VERDICT)
      const codexSessionId = startedSlots[1]!.sessionId;
      await db.insert(hostEvents).values({
        id: 'ev_codex_503',
        hostId: 'hst_win_1',
        seq: 30,
        taskId: 't_opt_cand',
        sessionId: codexSessionId,
        eventType: 'error',
        payloadJson: {
          message: 'UNAVAILABLE (code 503): upstream service temporarily unavailable',
        },
      });
      vi.spyOn(hub, 'requestHost').mockResolvedValue({ ok: true });
      await optimizer.handleProjectOptimizerTurnSettled({
        hostId: 'hst_win_1',
        taskId: 't_opt_cand',
        sessionId: codexSessionId,
        sessionRole: 'opt_tester',
        status: 'failed',
      });

      const [finalRun] = await db
        .select()
        .from(projectOptimizationRuns)
        .where(eq(projectOptimizationRuns.id, 'por_failover_1'))
        .limit(1);
      expect(finalRun?.status).toBe('gate_failed');
      expect(finalRun?.summary).toContain('UNAVAILABLE (code 503)');
      expect(finalRun?.summary).not.toContain('TEST_VERDICT_JSON');
      const testerStage = (finalRun?.stagesJson ?? []).find((s) => s.role === 'tester');
      expect(testerStage?.verdict).toBe('UPSTREAM_EXECUTOR_ERROR');
    } finally {
      sessionService.stop();
      await hub.closeAll();
      await dbHandle.close();
    }
  });
});
