import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db/index.js';
import {
  hostEvents,
  hosts,
  projectFeatureNodes,
  projectOptimizationConfigs,
  projectOptimizationFindings,
  projectOptimizationRuns,
  projects,
  tasks,
} from '../src/db/schema.js';
import type { SessionService } from '../src/sessions/service.js';
import type { TaskService } from '../src/tasks/service.js';
import { HostHub } from '../src/hosts/hub.js';
import { serializeFeatureNodeRow, type ProjectFeatureNodeView } from '../src/learning/featureTree.js';
import { parseScanReportFromText } from '../src/learning/multiAgentPipeline.js';
import {
  BROAD_DISCOVERY_DIMENSION,
  PROJECT_DISCOVERY_ROLE,
  PROJECT_OPTIMIZER_SOURCE,
  ProjectSelfOptimizationEngine,
  canonicalProjectRepoKey,
  parseStructuredFindingsFromText,
  type ProjectOptimizationFindingView,
  type ProjectOptimizerHostBridge,
} from '../src/learning/projectOptimizer.js';

type DbHandle = Awaited<ReturnType<typeof createDb>>;

async function seedProject(dbHandle: DbHandle, suffix: string) {
  const hostId = `hst_${suffix}`;
  const projectId = `prj_${suffix}`;
  const repoPath = `/tmp/repos/${suffix}`;
  await dbHandle.db.insert(hosts).values({
    id: hostId,
    name: `HOST-${suffix}`,
    os: 'linux',
    arch: 'x64',
    version: '0.4.34',
    tokenHash: `hash_${suffix}`,
    online: true,
  });
  await dbHandle.db.insert(projects).values({
    id: projectId,
    hostId,
    name: 'CC-AGENT',
    repoPath,
    defaultBranch: 'main',
  });
  await dbHandle.db.insert(projectOptimizationConfigs).values({
    projectId,
    hostId,
    enabled: true,
    executionMode: 'isolated_worktree',
    pipelineMode: 'multi_agent_6role',
    primaryExecutorJson: {
      harness: 'codex',
      channelId: null,
      model: 'gpt-5.4',
      effort: 'high',
    },
    fallbackExecutorsJson: [],
  });
  return {
    hostId,
    projectId,
    repoPath,
    repoKey: canonicalProjectRepoKey({ id: projectId, name: 'CC-AGENT', repoPath }),
  };
}

function makeEngine(
  dbHandle: DbHandle,
  opts?: {
    finishTask?: ReturnType<typeof vi.fn>;
    startSessionForTask?: ReturnType<typeof vi.fn>;
  },
) {
  const hub = new HostHub(dbHandle.db);
  const finishTask =
    opts?.finishTask ??
    vi.fn().mockResolvedValue({ ok: true, status: 'cancelled', result: { cleaned: true } });
  const startSessionForTask =
    opts?.startSessionForTask ??
    vi.fn().mockResolvedValue({ id: 'ses_retry_should_not_start' });
  const engine = new ProjectSelfOptimizationEngine({
    db: dbHandle.db,
    hub,
    taskService: { finishTask } as unknown as TaskService,
    sessionService: {
      closeAllSessionsForTask: vi.fn().mockResolvedValue(undefined),
      startSessionForTask,
    } as unknown as SessionService,
    bridge: {
      getAuditDimensions: () => [],
      buildFoundationBriefMarkdown: async () => '',
      buildSelfEvolutionDigestMarkdown: async () => '',
      resolveExecutorForProject: async ({ primary }: { primary: Record<string, unknown> }) => ({
        hostId: primary.hostId ?? null,
        hostName: null,
        harness: primary.harness,
        channelId: primary.channelId ?? null,
        channelName: null,
        model: primary.model,
        effort: primary.effort,
        usedFallback: false,
        fallbackReason: null,
      }),
      ensureResidentForProject: async () => null,
      recordPromotedGlobalLearning: async () => ({ id: 'li', slug: 's', title: 't' }),
    } as unknown as ProjectOptimizerHostBridge,
  });
  return { engine, hub, finishTask, startSessionForTask };
}

async function insertFinding(
  dbHandle: DbHandle,
  params: {
    id: string;
    projectId: string;
    repoKey: string;
    title: string;
    status?: string;
    attemptCount?: number;
    featureNodeKey?: string | null;
    filePaths?: string[];
    severity?: string;
    auditDimension?: string;
    createdAt?: Date;
  },
) {
  await dbHandle.db.insert(projectOptimizationFindings).values({
    id: params.id,
    projectId: params.projectId,
    canonicalRepoKey: params.repoKey,
    fingerprint: `fp_${params.id}`,
    auditDimension: params.auditDimension ?? 'cloud-reliability',
    featureNodeKey: params.featureNodeKey ?? null,
    surface: 'cloud',
    disposalTrack: 'auto_fix',
    severity: params.severity ?? 'medium',
    title: params.title,
    description: params.title,
    evidence: 'test',
    filePathsJson: params.filePaths ?? ['apps/cloud/src/learning/projectOptimizer.ts'],
    status: params.status ?? 'open',
    attemptCount: params.attemptCount ?? 0,
    createdAt: params.createdAt ?? new Date(),
    updatedAt: params.createdAt ?? new Date(),
  });
}

describe('Optimizer broad-discovery outcomes, claim priority and cleanup receipts', () => {
  it('distinguishes legal empty findings array, empty output, and extraction failures; closed {} scan report is rejected', () => {
    expect(parseStructuredFindingsFromText('', 'OPTIMIZATION_FINDINGS_JSON')).toMatchObject({
      status: 'empty_output',
      items: [],
    });
    expect(
      parseStructuredFindingsFromText('扫描完毕，但没有输出结构化块。', 'OPTIMIZATION_FINDINGS_JSON'),
    ).toMatchObject({
      status: 'missing_block',
      items: [],
    });
    expect(
      parseStructuredFindingsFromText(
        '<OPTIMIZATION_FINDINGS_JSON>[{"title":"broken"</OPTIMIZATION_FINDINGS_JSON>',
        'OPTIMIZATION_FINDINGS_JSON',
      ),
    ).toMatchObject({
      status: 'invalid_json',
      items: [],
    });
    expect(
      parseStructuredFindingsFromText(
        '<OPTIMIZATION_FINDINGS_JSON>[]</OPTIMIZATION_FINDINGS_JSON>',
        'OPTIMIZATION_FINDINGS_JSON',
      ),
    ).toMatchObject({
      status: 'parsed',
      rawEntryCount: 0,
      items: [],
    });
    expect(
      parseStructuredFindingsFromText(
        '<OPTIMIZATION_FINDINGS_JSON>[{"title":"缺少文件路径的条目"}]</OPTIMIZATION_FINDINGS_JSON>',
        'OPTIMIZATION_FINDINGS_JSON',
      ),
    ).toMatchObject({
      status: 'no_valid_entries',
      items: [],
    });

    // Closed empty placeholder must be rejected instead of defaulting to NEEDS_OPTIMIZATION
    expect(parseScanReportFromText('<SCAN_REPORT_JSON>{}</SCAN_REPORT_JSON>')).toBeNull();
    expect(parseScanReportFromText('```SCAN_REPORT_JSON\n{}\n```')).toBeNull();

    // Closed valid report with tolerant quote/brace repair still parses
    const repaired = parseScanReportFromText(
      '<SCAN_REPORT_JSON>{"verdict":"NEEDS_OPTIMIZATION","healthScore":70,"summary":"发现 "引号" 问题","findings":[]}</SCAN_REPORT_JSON>',
    );
    expect(repaired?.verdict).toBe('NEEDS_OPTIMIZATION');
    const healthy = parseScanReportFromText(
      '<SCAN_REPORT_JSON>{"verdict":"HEALTHY_NOOP","healthScore":96,"summary":"ok","findings":[]}</SCAN_REPORT_JSON>',
    );
    expect(healthy?.verdict).toBe('HEALTHY_NOOP');
    expect(healthy?.findings).toEqual([]);
  });

  it('shouldAutoRunBroadDiscovery filters attemptCount<3 before the low-watermark cap and keeps 18h createdAt cooldown', async () => {
    const dbHandle = await createDb('memory://');
    await dbHandle.ensureSchema();
    try {
      const { engine } = makeEngine(dbHandle);
      const { projectId, repoKey } = await seedProject(dbHandle, 'watermark');
      const baseTime = new Date('2026-01-01T00:00:00.000Z');

      // 20 paused findings created earlier would previously occupy the whole limit(20) window
      for (let i = 0; i < 20; i++) {
        await insertFinding(dbHandle, {
          id: `pof_paused_${i}`,
          projectId,
          repoKey,
          title: `paused ${i}`,
          attemptCount: 3,
          createdAt: new Date(baseTime.getTime() + i),
        });
      }
      for (let i = 0; i < 4; i++) {
        await insertFinding(dbHandle, {
          id: `pof_actionable_${i}`,
          projectId,
          repoKey,
          title: `actionable ${i}`,
          attemptCount: 0,
          createdAt: new Date(baseTime.getTime() + 100 + i),
        });
      }

      const nowMs = baseTime.getTime() + 10_000;
      expect(await engine.shouldAutoRunBroadDiscovery(projectId, nowMs)).toBe(false);

      // Pause one actionable finding -> 3 < 4 triggers refill (unless inside 18h cooldown)
      await dbHandle.db
        .update(projectOptimizationFindings)
        .set({ attemptCount: 3 })
        .where(eq(projectOptimizationFindings.id, 'pof_actionable_0'));
      expect(await engine.shouldAutoRunBroadDiscovery(projectId, nowMs)).toBe(true);

      // Cooldown is computed from run createdAt even if completedAt is recent
      await dbHandle.db.insert(projectOptimizationRuns).values({
        id: 'por_prev_discovery',
        projectId,
        hostId: `hst_watermark`,
        auditDimension: BROAD_DISCOVERY_DIMENSION,
        harness: 'codex',
        model: 'gpt-5.4',
        status: 'clean_noop',
        disposalPolicy: 'auto_merge_low_risk',
        gateReportJson: { runKind: 'broad_discovery' },
        summary: 'prev',
        createdAt: new Date(baseTime.getTime() - 3_600_000),
        completedAt: new Date(nowMs),
      });
      expect(await engine.shouldAutoRunBroadDiscovery(projectId, nowMs)).toBe(false);
      expect(
        await engine.shouldAutoRunBroadDiscovery(projectId, nowMs + 16 * 3_600_000),
      ).toBe(false);
      expect(
        await engine.shouldAutoRunBroadDiscovery(projectId, nowMs + 18 * 3_600_000),
      ).toBe(true);
    } finally {
      await dbHandle.close();
    }
  });

  it('claimFindingsForRun filters paused rows before limiting and claims a high-priority target-slice finding beyond #80', async () => {
    const dbHandle = await createDb('memory://');
    await dbHandle.ensureSchema();
    try {
      const { engine } = makeEngine(dbHandle);
      const { projectId, repoKey } = await seedProject(dbHandle, 'claim');
      const baseTime = new Date('2026-01-02T00:00:00.000Z');

      await dbHandle.db.insert(projectFeatureNodes).values([
        {
          id: 'pfn_target',
          projectId,
          canonicalRepoKey: repoKey,
          nodeKey: 'target.slice',
          depth: 3,
          domainKey: 'workspace',
          domainTitle: 'Workspace',
          domainOrder: 0,
          nodeOrder: 0,
          title: 'Target slice',
          webPathsJson: ['apps/web/src/features/target/'],
        },
        {
          id: 'pfn_other',
          projectId,
          canonicalRepoKey: repoKey,
          nodeKey: 'other.slice',
          depth: 3,
          domainKey: 'workspace',
          domainTitle: 'Workspace',
          domainOrder: 0,
          nodeOrder: 1,
          title: 'Other slice',
          webPathsJson: ['apps/web/src/features/other/'],
        },
      ]);
      const nodeRows = await dbHandle.db
        .select()
        .from(projectFeatureNodes)
        .where(eq(projectFeatureNodes.projectId, projectId));
      const nodeViews = nodeRows.map((r) => serializeFeatureNodeRow(r));
      const targetNode = nodeViews.find((n) => n.nodeKey === 'target.slice')!;

      // 85 paused rows older than the actionable target finding would fill old limit(80)
      for (let i = 0; i < 85; i++) {
        await insertFinding(dbHandle, {
          id: `pof_claim_paused_${i}`,
          projectId,
          repoKey,
          title: `paused claim ${i}`,
          attemptCount: 3,
          createdAt: new Date(baseTime.getTime() + i),
        });
      }
      await insertFinding(dbHandle, {
        id: 'pof_claim_target_high',
        projectId,
        repoKey,
        title: '目标切片高优根因',
        attemptCount: 0,
        severity: 'high',
        filePaths: ['apps/web/src/features/target/Panel.tsx'],
        createdAt: new Date(baseTime.getTime() + 10_000),
      });
      await insertFinding(dbHandle, {
        id: 'pof_claim_other_low',
        projectId,
        repoKey,
        title: '其他切片低优项',
        attemptCount: 0,
        severity: 'low',
        filePaths: ['apps/web/src/features/other/Other.tsx'],
        createdAt: new Date(baseTime.getTime() + 9_000),
      });

      const claim = (
        engine as unknown as {
          claimFindingsForRun: (opts: {
            canonicalRepoKey: string;
            runId: string;
            auditDimensionSlug: string;
            featureNode?: ProjectFeatureNodeView | null;
            allFeatureNodes?: ReadonlyArray<ProjectFeatureNodeView>;
          }) => Promise<ProjectOptimizationFindingView[]>;
        }
      ).claimFindingsForRun.bind(engine);

      const claimed = await claim({
        canonicalRepoKey: repoKey,
        runId: 'por_claim_run_1',
        auditDimensionSlug: 'web-visible-ui-ux',
        featureNode: targetNode,
        allFeatureNodes: nodeViews,
      });
      expect(claimed.map((f) => f.id)).toEqual(['pof_claim_target_high']);
      expect(claimed[0]).toMatchObject({
        status: 'in_progress',
        claimedRunId: 'por_claim_run_1',
        attemptCount: 1,
      });
      const [claimedRow] = await dbHandle.db
        .select()
        .from(projectOptimizationFindings)
        .where(eq(projectOptimizationFindings.id, 'pof_claim_target_high'));
      expect(claimedRow?.status).toBe('in_progress');
      expect(claimedRow?.attemptCount).toBe(1);
    } finally {
      await dbHandle.close();
    }
  });

  it('refreshFeatureNodeSignals counts only actionable open findings for待修 badges', async () => {
    const dbHandle = await createDb('memory://');
    await dbHandle.ensureSchema();
    try {
      const { engine } = makeEngine(dbHandle);
      const { projectId, repoKey } = await seedProject(dbHandle, 'signals');
      await dbHandle.db.insert(projectFeatureNodes).values({
        id: 'pfn_signal_node',
        projectId,
        canonicalRepoKey: repoKey,
        nodeKey: 'signal.slice',
        depth: 3,
        domainKey: 'workspace',
        domainTitle: 'Workspace',
        domainOrder: 0,
        nodeOrder: 0,
        title: 'Signal slice',
        webPathsJson: ['apps/web/src/features/signal/'],
      });
      // 2 actionable open + 5 paused open + 3 in_progress claimable
      for (let i = 0; i < 2; i++) {
        await insertFinding(dbHandle, {
          id: `pof_sig_open_${i}`,
          projectId,
          repoKey,
          title: `open ${i}`,
          status: 'open',
          attemptCount: 0,
          featureNodeKey: 'signal.slice',
        });
      }
      for (let i = 0; i < 5; i++) {
        await insertFinding(dbHandle, {
          id: `pof_sig_paused_${i}`,
          projectId,
          repoKey,
          title: `paused ${i}`,
          status: 'open',
          attemptCount: 3,
          featureNodeKey: 'signal.slice',
        });
      }
      for (let i = 0; i < 3; i++) {
        await insertFinding(dbHandle, {
          id: `pof_sig_progress_${i}`,
          projectId,
          repoKey,
          title: `progress ${i}`,
          status: 'in_progress',
          attemptCount: 1,
          featureNodeKey: 'signal.slice',
        });
      }

      const refresh = (
        engine as unknown as {
          refreshFeatureNodeSignals: (projectId: string, repoKey: string) => Promise<void>;
        }
      ).refreshFeatureNodeSignals.bind(engine);
      await refresh(projectId, repoKey);

      const [nodeRow] = await dbHandle.db
        .select()
        .from(projectFeatureNodes)
        .where(eq(projectFeatureNodes.id, 'pfn_signal_node'));
      expect(nodeRow?.openFindingsCount).toBe(2);
    } finally {
      await dbHandle.close();
    }
  });

  it('handleBroadDiscoveryTurnSettled classifies empty/extraction-failed output and preserves cleanup failure diagnostics', async () => {
    const dbHandle = await createDb('memory://');
    await dbHandle.ensureSchema();
    try {
      const { engine, hub, finishTask, startSessionForTask } = makeEngine(dbHandle);
      vi.spyOn(hub, 'isHostOnline').mockReturnValue(true);
      const { hostId, projectId, repoKey } = await seedProject(dbHandle, 'discovery');
      await insertFinding(dbHandle, {
        id: 'pof_existing_pool_item',
        projectId,
        repoKey,
        title: '既有池条目必须保留',
        status: 'open',
        attemptCount: 0,
      });

      let eventSeq = 7000;
      const seedRun = async (opts: {
        suffix: string;
        retryCount: number;
        mode?: 'worktree' | 'main_dir';
        text?: string;
      }) => {
        const taskId = `tsk_disc_${opts.suffix}`;
        const sessionId = `ses_disc_${opts.suffix}`;
        const runId = `por_disc_${opts.suffix}`;
        await dbHandle.db.insert(tasks).values({
          id: taskId,
          projectId,
          hostId,
          title: `discovery ${opts.suffix}`,
          description: '',
          status: 'running',
          mode: opts.mode ?? 'main_dir',
          branchName: 'main',
          worktreePath: `/tmp/repos/discovery`,
          baseBranch: 'main',
          harness: 'codex',
          model: 'gpt-5.4',
          source: PROJECT_OPTIMIZER_SOURCE,
          role: PROJECT_DISCOVERY_ROLE,
          lifecycleState: 'settled',
        });
        await dbHandle.db.insert(projectOptimizationRuns).values({
          id: runId,
          projectId,
          hostId,
          candidateTaskId: taskId,
          sessionId,
          auditDimension: BROAD_DISCOVERY_DIMENSION,
          harness: 'codex',
          model: 'gpt-5.4',
          status: 'running',
          disposalPolicy: 'auto_merge_low_risk',
          gateReportJson: {
            runKind: 'broad_discovery',
            discoveryPrompt: 'scan repository',
            discoveryRetryCount: opts.retryCount,
          },
          summary: 'running',
        });
        if (opts.text !== undefined) {
          await dbHandle.db.insert(hostEvents).values({
            id: `hev_disc_${opts.suffix}`,
            hostId,
            seq: eventSeq++,
            taskId,
            sessionId,
            eventType: 'message',
            payloadJson: { role: 'assistant', text: opts.text },
          });
        }
        return { taskId, sessionId, runId };
      };

      // 1. Two consecutive empty outputs (retryCount=1 means retry already exhausted) -> gate_failed, not clean_noop
      const emptyRun = await seedRun({ suffix: 'empty', retryCount: 0 });
      await engine.handleBroadDiscoveryTurnSettled({
        taskId: emptyRun.taskId,
        sessionId: emptyRun.sessionId,
        status: 'idle',
      });
      const [afterFirstIdle] = await dbHandle.db
        .select()
        .from(projectOptimizationRuns)
        .where(eq(projectOptimizationRuns.id, emptyRun.runId));
      expect(afterFirstIdle?.status).toBe('running');
      expect((afterFirstIdle?.gateReportJson as Record<string, unknown>).discoveryRetryCount).toBe(1);
      expect((afterFirstIdle?.gateReportJson as Record<string, unknown>).lastDiscoveryOutcome).toBe(
        'empty_output',
      );
      expect(startSessionForTask).toHaveBeenCalledTimes(1);

      await engine.handleBroadDiscoveryTurnSettled({
        taskId: emptyRun.taskId,
        sessionId: 'ses_retry_should_not_start',
        status: 'idle',
      });
      const [afterSecondIdle] = await dbHandle.db
        .select()
        .from(projectOptimizationRuns)
        .where(eq(projectOptimizationRuns.id, emptyRun.runId));
      expect(afterSecondIdle?.status).toBe('gate_failed');
      expect(afterSecondIdle?.summary).not.toContain('扫描完成');
      expect(afterSecondIdle?.summary).toContain('连续输出为空');
      expect((afterSecondIdle?.gateReportJson as Record<string, unknown>).discoveryFailureKind).toBe(
        'empty_output',
      );
      const [preservedFinding] = await dbHandle.db
        .select()
        .from(projectOptimizationFindings)
        .where(eq(projectOptimizationFindings.id, 'pof_existing_pool_item'));
      expect(preservedFinding?.status).toBe('open');

      // 2. Non-empty output with malformed findings block -> gate_failed with extraction failure kind
      const brokenRun = await seedRun({
        suffix: 'broken',
        retryCount: 1,
        text: '已完成检查，但结构化块损坏：<OPTIMIZATION_FINDINGS_JSON>[{"title":"x"</OPTIMIZATION_FINDINGS_JSON>',
      });
      await engine.handleBroadDiscoveryTurnSettled({
        taskId: brokenRun.taskId,
        sessionId: brokenRun.sessionId,
        status: 'idle',
      });
      const [afterBroken] = await dbHandle.db
        .select()
        .from(projectOptimizationRuns)
        .where(eq(projectOptimizationRuns.id, brokenRun.runId));
      expect(afterBroken?.status).toBe('gate_failed');
      expect(afterBroken?.summary).not.toContain('扫描完成');
      expect((afterBroken?.gateReportJson as Record<string, unknown>).discoveryFailureKind).toBe(
        'invalid_json',
      );

      // 3. Legal empty array `[]` -> clean_noop without retry
      const zeroRun = await seedRun({
        suffix: 'zero',
        retryCount: 0,
        text: '全仓检查完成，未发现新问题。\n<OPTIMIZATION_FINDINGS_JSON>[]</OPTIMIZATION_FINDINGS_JSON>',
      });
      const startCallsBeforeZero = startSessionForTask.mock.calls.length;
      await engine.handleBroadDiscoveryTurnSettled({
        taskId: zeroRun.taskId,
        sessionId: zeroRun.sessionId,
        status: 'idle',
      });
      const [afterZero] = await dbHandle.db
        .select()
        .from(projectOptimizationRuns)
        .where(eq(projectOptimizationRuns.id, zeroRun.runId));
      expect(afterZero?.status).toBe('clean_noop');
      expect(afterZero?.summary).toContain('合法零发现');
      expect((afterZero?.gateReportJson as Record<string, unknown>).discoveryOutcome).toBe('parsed');
      expect(startSessionForTask.mock.calls.length).toBe(startCallsBeforeZero);

      // 4. Cleanup failure must NOT mark the worktree task cancelled and must preserve diagnostics
      finishTask.mockRejectedValueOnce(new Error('worktree locked by another process'));
      const cleanupFailRun = await seedRun({
        suffix: 'cleanupfail',
        retryCount: 1,
        mode: 'worktree',
        text: '<OPTIMIZATION_FINDINGS_JSON>[]</OPTIMIZATION_FINDINGS_JSON>',
      });
      await engine.handleBroadDiscoveryTurnSettled({
        taskId: cleanupFailRun.taskId,
        sessionId: cleanupFailRun.sessionId,
        status: 'idle',
      });
      const [failedTask] = await dbHandle.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, cleanupFailRun.taskId));
      expect(failedTask?.status).toBe('failed');
      expect(failedTask?.status).not.toBe('cancelled');
      expect((failedTask?.sourceRefJson as Record<string, unknown>)?.cleanupFailed).toBe(true);
      expect(String((failedTask?.sourceRefJson as Record<string, unknown>)?.cleanupError)).toContain(
        'worktree locked by another process',
      );
      const [cleanupFailRunRow] = await dbHandle.db
        .select()
        .from(projectOptimizationRuns)
        .where(eq(projectOptimizationRuns.id, cleanupFailRun.runId));
      expect(
        (
          (cleanupFailRunRow?.gateReportJson as Record<string, unknown>)?.cleanupFailure as Record<
            string,
            unknown
          >
        )?.error,
      ).toContain('worktree locked by another process');
    } finally {
      await dbHandle.close();
    }
  });
});
