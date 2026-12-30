import { HARNESS_KINDS } from '@cc-agent/protocol';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp } from '../auth/session.js';
import type { FeedbackStatus, RoleExecutorOverrides } from '../db/schema.js';
import type { LearningCategory, LearningScope } from './persona.js';
import { TASK_DOMAINS, type TaskDomain } from './rsiKernel.js';
import type { LearningAndEvolutionService } from './service.js';

const executorOverrideSchema = z.object({
  hostId: z.string().max(120).nullable().optional(),
  harness: z.enum(HARNESS_KINDS),
  channelId: z.string().max(80).nullable().optional(),
  model: z.string().min(1).max(160),
  effort: z.string().max(40).optional(),
});

const fallbackSlotSchema = z.object({
  hostId: z.string().max(120).nullable().optional(),
  harness: z.enum(HARNESS_KINDS),
  channelId: z.string().max(80).nullable().optional(),
  model: z.string().min(1).max(160),
  effort: z.string().max(40).optional(),
});

const updateResidentExecutorSchema = z.object({
  projectId: z.string().min(1).nullable().optional(),
  hostId: z.string().max(120).nullable().optional(),
  harness: z.enum(HARNESS_KINDS).optional(),
  channelId: z.string().max(80).nullable().optional(),
  model: z.string().min(1).max(160).optional(),
  effort: z.string().max(40).optional(),
  fallbackExecutors: z.array(fallbackSlotSchema).max(5).optional(),
  autoPoolFallbackEnabled: z.boolean().optional(),
});

const updateFoundationExecutorSchema = z.object({
  hostId: z.string().min(1).nullable().optional(),
  harness: z.enum(HARNESS_KINDS).optional(),
  channelId: z.string().max(80).nullable().optional(),
  model: z.string().min(1).max(160).optional(),
  effort: z.string().max(40).optional(),
  fallbackExecutors: z.array(fallbackSlotSchema).max(5).optional(),
  autoPoolFallbackEnabled: z.boolean().optional(),
  autoRefineEnabled: z.boolean().optional(),
  autoInjectProjects: z.boolean().optional(),
});

const distillAiSchema = z.object({
  projectId: z.string().min(1).nullable().optional(),
  batchSize: z.number().int().min(5).max(40).optional(),
  maxBatches: z.number().int().min(1).max(3).optional(),
  executorOverride: executorOverrideSchema.nullable().optional(),
});

const createLearningSchema = z.object({
  scope: z.enum(['global', 'project']).optional(),
  category: z
    .enum([
      'persona_style',
      'expression_defect',
      'defect_guardrail',
      'portable_skill',
      'project_rule',
      'project_skill',
    ])
    .optional(),
  projectId: z.string().min(1).nullable().optional(),
  sourceTaskId: z.string().min(1).nullable().optional(),
  sourceSessionId: z.string().min(1).nullable().optional(),
  kind: z.enum(['rule', 'skill']),
  slug: z.string().max(120).optional(),
  title: z.string().min(1).max(200),
  targetPath: z.string().max(240).nullable().optional(),
  problemSummary: z.string().max(4000).optional(),
  rootCause: z.string().max(4000).optional(),
  fixSummary: z.string().max(4000).optional(),
  contentMarkdown: z.string().max(80_000).optional(),
  confidence: z.number().int().min(10).max(99).optional(),
  apply: z.boolean().optional(),
  writeMode: z.enum(['auto', 'verify_on_disk', 'metadata_only']).optional(),
  injectionTier: z.enum(['turn1_core', 'domain_triggered', 'on_demand_skill']).optional(),
  triggerGlobs: z.array(z.string().max(120)).max(12).optional(),
  declarativeCheck: z.record(z.unknown()).nullable().optional(),
});

const rollbackRevisionSchema = z.object({
  revisionId: z.string().min(1).max(80).optional(),
});

const roleExecutorsSchema = z
  .object({
    scanner: fallbackSlotSchema.nullable().optional(),
    architect: fallbackSlotSchema.nullable().optional(),
    implementer: fallbackSlotSchema.nullable().optional(),
    reviewer: fallbackSlotSchema.nullable().optional(),
    tester: fallbackSlotSchema.nullable().optional(),
    evolver: fallbackSlotSchema.nullable().optional(),
  })
  .optional();

const upsertProjectOptimizerSchema = z.object({
  enabled: z.boolean().optional(),
  cronExpr: z.string().min(5).max(80).optional(),
  executionMode: z.enum(['isolated_worktree', 'main_dir_readonly_report']).optional(),
  disposalPolicy: z.enum(['auto_merge_low_risk', 'review_card']).optional(),
  uiDisposalPolicy: z.enum(['auto_merge_low_risk', 'review_card']).optional(),
  pipelineMode: z.enum(['multi_agent_6role', 'legacy_single_agent']).optional(),
  syncRemoteBeforeRun: z.boolean().optional(),
  primaryExecutor: fallbackSlotSchema.nullable().optional(),
  fallbackExecutors: z.array(fallbackSlotSchema).max(5).optional(),
  roleExecutors: roleExecutorsSchema,
  autoPoolFallbackEnabled: z.boolean().optional(),
  verifyCommands: z.array(z.string().min(1).max(200)).max(8).optional(),
});

const startOptimizeRunSchema = z.object({
  auditDimensionSlug: z.string().max(80).nullable().optional(),
  featureNodeKey: z.string().max(120).nullable().optional(),
  domainKey: z.string().max(80).nullable().optional(),
  pipelineMode: z.enum(['multi_agent_6role', 'legacy_single_agent']).nullable().optional(),
  customFocus: z.string().max(2000).nullable().optional(),
  findingIds: z.array(z.string().min(1).max(80)).max(50).optional(),
});

const startFeatureTreeRunSchema = z.object({
  nodeKey: z.string().max(120).nullable().optional(),
  domainKey: z.string().max(80).nullable().optional(),
  customFocus: z.string().max(2000).nullable().optional(),
  findingIds: z.array(z.string().min(1).max(80)).max(50).optional(),
});

const startBroadDiscoverySchema = z.object({
  customFocus: z.string().max(2000).nullable().optional(),
});

const patchOptimizationFindingSchema = z.object({
  status: z.enum(['open', 'dismissed']),
});

const batchOptimizationFindingStatusSchema = z.object({
  findingIds: z.array(z.string().min(1).max(80)).min(1).max(200),
  status: z.enum(['open', 'dismissed']),
});

const delegateBacklogDrainSchema = z.object({
  mode: z.enum(['serial', 'parallel']).optional(),
  maxConcurrency: z.number().int().min(1).max(3).optional(),
  batchSize: z.number().int().min(1).max(50).optional(),
});

const batchLearningActionSchema = z.object({
  ids: z.array(z.string().min(1).max(80)).min(1).max(100),
  action: z.enum(['apply', 'archive']),
});

const disposeOptimizationRunSchema = z.object({
  action: z.enum(['merge', 'discard']),
  note: z.string().max(1000).optional(),
});

const batchDiscardPendingReviewsSchema = z.object({
  note: z.string().max(500).optional(),
});

const patchLearningSchema = z.object({
  status: z.enum(['proposed', 'applied', 'archived']),
});

const ensureResidentSchema = z.object({
  projectId: z.string().min(1).optional(),
  hostId: z.string().min(1).optional(),
  cronExpr: z.string().min(5).max(80).optional(),
});

const feedbackAttachmentSchema = z.object({
  name: z.string().min(1).max(200),
  mimeType: z.string().min(1).max(80),
  dataBase64: z.string().min(1).max(6_000_000),
});

const feedbackContextSchema = z
  .object({
    view: z.string().max(64).nullable().optional(),
    routePath: z.string().max(200).nullable().optional(),
    activeTaskId: z.string().max(80).nullable().optional(),
    activeTaskTitle: z.string().max(140).nullable().optional(),
    activeHarness: z.string().max(40).nullable().optional(),
    activeModel: z.string().max(120).nullable().optional(),
    activeProjectId: z.string().max(80).nullable().optional(),
    activeProjectName: z.string().max(120).nullable().optional(),
    viewportWidth: z.number().finite().nullable().optional(),
    viewportHeight: z.number().finite().nullable().optional(),
    deviceKind: z.enum(['desktop', 'mobile']).nullable().optional(),
    themePreset: z.string().max(40).nullable().optional(),
    themeMode: z.enum(['light', 'dark']).nullable().optional(),
    recentError: z.string().max(400).nullable().optional(),
  })
  .optional();

const feedbackSchema = z.object({
  message: z.string().min(1).max(20_000),
  fromTaskId: z.string().min(1).nullable().optional(),
  projectId: z.string().min(1).nullable().optional(),
  kind: z.enum(['bug', 'optimization']).optional(),
  attachments: z.array(feedbackAttachmentSchema).max(4).optional(),
  context: feedbackContextSchema.nullable().optional(),
});

const submitUserFeedbackSchema = z.object({
  message: z.string().min(1).max(10_000),
  kind: z.enum(['bug', 'optimization']).optional(),
  executionMode: z.enum(['self_optimize_pipeline', 'resident_session']).optional(),
  attachments: z.array(feedbackAttachmentSchema).max(4).optional(),
  context: feedbackContextSchema.nullable().optional(),
  projectId: z.string().min(1).nullable().optional(),
  fromTaskId: z.string().min(1).nullable().optional(),
});

const retryFeedbackSchema = z.object({
  executionMode: z.enum(['self_optimize_pipeline', 'resident_session']).optional(),
});

const disposeFeedbackSchema = z.object({
  action: z.enum(['merge', 'discard']),
  note: z.string().max(1000).optional(),
});

const runPipelineSchema = z.object({
  includeExternalTranscripts: z.boolean().optional(),
  maxExternalSessions: z.number().int().min(1).max(60).optional(),
  triggerAiDistill: z.boolean().optional(),
  maxAiBatches: z.number().int().min(1).max(3).optional(),
  executorOverride: executorOverrideSchema.nullable().optional(),
  commits: z
    .array(
      z.object({
        sha: z.string().min(4).max(64),
        subject: z.string().max(300),
        dateIso: z.string().max(64).optional(),
        files: z.array(z.string().max(300)).max(60).optional(),
      }),
    )
    .max(500)
    .optional(),
});

const ingestCorpusSchema = z.object({
  sourceKind: z
    .enum(['live_session', 'cloud_history', 'external_transcript', 'local_corpus'])
    .optional(),
  projectId: z.string().min(1).nullable().optional(),
  projectName: z.string().max(160).nullable().optional(),
  hostId: z.string().min(1).nullable().optional(),
  autoApplyClusterEvidence: z.boolean().optional(),
  syncGlobalSkills: z.boolean().optional(),
  turns: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant', 'tool', 'system', 'reasoning']),
        text: z.string().max(40_000),
        timestamp: z.string().max(64).optional(),
        taskId: z.string().max(120).nullable().optional(),
        sessionId: z.string().max(160).nullable().optional(),
        projectId: z.string().max(120).nullable().optional(),
        projectName: z.string().max(160).nullable().optional(),
        hostId: z.string().max(120).nullable().optional(),
        harness: z.string().max(40).optional(),
        model: z.string().max(120).optional(),
        toolName: z.string().max(120).optional(),
        toolError: z.boolean().optional(),
        touchedFiles: z.array(z.string().max(300)).max(30).optional(),
      }),
    )
    .min(1)
    .max(2500),
  commits: z
    .array(
      z.object({
        sha: z.string().min(4).max(64),
        subject: z.string().max(300),
        dateIso: z.string().max(64).optional(),
        files: z.array(z.string().max(300)).max(60).optional(),
      }),
    )
    .max(500)
    .optional(),
});

export function createLearningRoutes(service: LearningAndEvolutionService): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  router.get('/', async (c) => {
    const projectId = c.req.query('projectId')?.trim() || null;
    const scopeRaw = c.req.query('scope')?.trim();
    const categoryRaw = c.req.query('category')?.trim();
    const statusRaw = c.req.query('status')?.trim();
    const kindRaw = c.req.query('kind')?.trim();
    const query = c.req.query('q')?.trim() || null;
    const scope =
      scopeRaw === 'global' || scopeRaw === 'project' || scopeRaw === 'all' ? scopeRaw : 'all';
    const category: LearningCategory | null =
      categoryRaw === 'persona_style' ||
      categoryRaw === 'expression_defect' ||
      categoryRaw === 'defect_guardrail' ||
      categoryRaw === 'portable_skill' ||
      categoryRaw === 'project_rule' ||
      categoryRaw === 'project_skill'
        ? categoryRaw
        : null;
    const status =
      statusRaw === 'proposed' || statusRaw === 'applied' || statusRaw === 'archived'
        ? statusRaw
        : null;
    const kind = kindRaw === 'rule' || kindRaw === 'skill' ? kindRaw : null;

    const [items, foundation, resident] = await Promise.all([
      service.listLearnings({ projectId, scope, category, status, kind, query }),
      service.getFoundationStatus(),
      service.getResidentStatus(projectId),
    ]);
    return c.json({ items, foundation, resident });
  });

  // ==================== System 1: Self-Evolution Foundation Routes ====================
  router.get('/foundation', async (c) => {
    const foundation = await service.getFoundationStatus();
    return c.json(foundation);
  });

  router.post('/foundation/executor', async (c) => {
    const auth = c.get('auth');
    const parsed = updateFoundationExecutorSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid foundation executor payload', details: parsed.error.flatten() }, 400);
    }
    try {
      const foundation = await service.updateFoundationExecutor({
        hostId: parsed.data.hostId ?? null,
        harness: parsed.data.harness,
        channelId: parsed.data.channelId,
        model: parsed.data.model,
        effort: parsed.data.effort,
        fallbackExecutors: parsed.data.fallbackExecutors,
        autoPoolFallbackEnabled: parsed.data.autoPoolFallbackEnabled,
        autoRefineEnabled: parsed.data.autoRefineEnabled,
        autoInjectProjects: parsed.data.autoInjectProjects,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(foundation, 200);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.post('/foundation/refine-ai', async (c) => {
    const auth = c.get('auth');
    const parsed = distillAiSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: 'Invalid foundation AI refinement payload', details: parsed.error.flatten() }, 400);
    }
    try {
      const result = await service.dispatchAiSemanticDistillation({
        projectId: parsed.data.projectId ?? null,
        batchSize: parsed.data.batchSize,
        maxBatches: parsed.data.maxBatches,
        executorOverride: parsed.data.executorOverride ?? null,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      const foundation = await service.getFoundationStatus();
      return c.json({ ...result, foundation }, result.triggered ? 202 : 200);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  // ==================== System 2: CC-AGENT Self-Optimization Routes ====================
  router.get('/self-optimization', async (c) => {
    const projectId = c.req.query('projectId')?.trim() || null;
    const status = await service.getSelfOptimizationStatus(projectId);
    return c.json(status);
  });

  router.get('/episodes', async (c) => {
    const statusRaw = c.req.query('status')?.trim();
    const scopeRaw = c.req.query('scope')?.trim();
    const projectId = c.req.query('projectId')?.trim() || null;
    const taskId = c.req.query('taskId')?.trim() || null;
    const limitRaw = Number(c.req.query('limit') ?? 50);
    const status =
      statusRaw === 'pending' || statusRaw === 'distilled' || statusRaw === 'skipped'
        ? statusRaw
        : null;
    const scopeHint: LearningScope | null =
      scopeRaw === 'global' || scopeRaw === 'project' ? scopeRaw : null;

    const res = await service.listEpisodes({
      status,
      scopeHint,
      projectId,
      taskId,
      limit: Number.isFinite(limitRaw) ? limitRaw : 50,
    });
    return c.json(res);
  });

  router.post('/pipeline/run', async (c) => {
    const auth = c.get('auth');
    const parsed = runPipelineSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: 'Invalid pipeline run payload', details: parsed.error.flatten() }, 400);
    }
    try {
      const res = await service.runHistoricalCleaningPipeline({
        ...parsed.data,
        actor: auth.user.username,
      });
      return c.json(res, 200);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  router.post('/pipeline/ingest-corpus', async (c) => {
    const auth = c.get('auth');
    const parsed = ingestCorpusSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid corpus payload', details: parsed.error.flatten() }, 400);
    }
    try {
      const res = await service.ingestDialogueCorpus({
        ...parsed.data,
        actor: auth.user.username,
      });
      return c.json(res, 200);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  router.post('/distill-now', async (c) => {
    const auth = c.get('auth');
    const body = (await c.req.json().catch(() => ({}))) as {
      taskId?: string;
      notifyResident?: boolean;
      triggerAi?: boolean;
      executorOverride?: unknown;
    };
    const parsedOverride = body.executorOverride
      ? executorOverrideSchema.safeParse(body.executorOverride)
      : null;
    if (parsedOverride && !parsedOverride.success) {
      return c.json({ error: 'Invalid executorOverride payload' }, 400);
    }
    const res = await service.distillPendingEpisodes({
      taskId: body.taskId?.trim() || null,
      notifyResident: Boolean(body.notifyResident),
      triggerAi: Boolean(body.triggerAi),
      executorOverride: parsedOverride?.success ? parsedOverride.data : null,
      actor: auth.user.username,
    });
    return c.json(res, 200);
  });

  router.post('/distill-ai', async (c) => {
    const auth = c.get('auth');
    const parsed = distillAiSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: 'Invalid AI distill payload', details: parsed.error.flatten() }, 400);
    }
    try {
      const result = await service.dispatchAiSemanticDistillation({
        projectId: parsed.data.projectId ?? null,
        batchSize: parsed.data.batchSize,
        maxBatches: parsed.data.maxBatches,
        executorOverride: parsed.data.executorOverride ?? null,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      const [foundation, resident] = await Promise.all([
        service.getFoundationStatus(),
        service.getResidentStatus(parsed.data.projectId ?? null),
      ]);
      return c.json({ ...result, foundation, resident }, result.triggered ? 202 : 200);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  router.post('/projects/:projectId/bootstrap', async (c) => {
    const auth = c.get('auth');
    const projectId = c.req.param('projectId');
    try {
      const res = await service.bootstrapProjectWithPersona(
        projectId,
        auth.user.username,
        getClientIp(c),
        c.req.header('user-agent'),
      );
      return c.json(res, 200);
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 400);
    }
  });

  router.get('/signals', async (c) => {
    const projectId = c.req.query('projectId')?.trim() || null;
    const sinceHoursRaw = Number(c.req.query('sinceHours') ?? 72);
    const limitRaw = Number(c.req.query('limit') ?? 15);
    const signals = await service.inspectLearningSignals({
      projectId,
      sinceHours: Number.isFinite(sinceHoursRaw) ? sinceHoursRaw : 72,
      limit: Number.isFinite(limitRaw) ? limitRaw : 15,
    });
    return c.json(signals);
  });

  router.get('/resident', async (c) => {
    const projectId = c.req.query('projectId')?.trim() || null;
    const resident = await service.getResidentStatus(projectId);
    return c.json(resident);
  });

  router.post('/resident/ensure', async (c) => {
    const auth = c.get('auth');
    const parsed = ensureResidentSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: 'Invalid resident ensure payload', details: parsed.error.flatten() }, 400);
    }
    const resident = await service.ensureResidentFeedbackSession({
      ...parsed.data,
      actor: auth.user.username,
    });
    if (!resident) {
      return c.json(
        { error: '未找到 CC-AGENT 项目，请先在宿主机登记 CC-AGENT 仓库或指定 projectId' },
        404,
      );
    }
    return c.json(resident, 200);
  });

  router.post('/resident/executor', async (c) => {
    const auth = c.get('auth');
    const parsed = updateResidentExecutorSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid resident executor payload', details: parsed.error.flatten() }, 400);
    }
    try {
      const resident = await service.updateResidentExecutor({
        projectId: parsed.data.projectId ?? null,
        hostId: parsed.data.hostId,
        harness: parsed.data.harness,
        channelId: parsed.data.channelId,
        model: parsed.data.model,
        effort: parsed.data.effort,
        fallbackExecutors: parsed.data.fallbackExecutors,
        autoPoolFallbackEnabled: parsed.data.autoPoolFallbackEnabled,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(resident, 200);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.get('/feedbacks', async (c) => {
    const statusRaw = c.req.query('status')?.trim();
    const limitRaw = Number(c.req.query('limit') ?? 40);
    const validStatuses = new Set<FeedbackStatus>([
      'queued',
      'running',
      'review_ready',
      'completed',
      'failed',
      'discarded',
    ]);
    const status =
      statusRaw && validStatuses.has(statusRaw as FeedbackStatus)
        ? (statusRaw as FeedbackStatus)
        : null;
    const res = await service.listUserFeedbacks({
      status,
      limit: Number.isFinite(limitRaw) ? limitRaw : 40,
    });
    return c.json(res);
  });

  router.get('/feedbacks/:id', async (c) => {
    const id = c.req.param('id');
    const feedback = await service.getUserFeedback(id);
    if (!feedback) {
      return c.json({ error: 'Feedback report not found' }, 404);
    }
    return c.json({ feedback });
  });

  router.get('/feedbacks/:id/attachments/:attId', async (c) => {
    const id = c.req.param('id');
    const attId = c.req.param('attId');
    const att = await service.getUserFeedbackAttachment(id, attId);
    if (!att) {
      return c.json({ error: 'Feedback attachment not found' }, 404);
    }
    return new Response(new Uint8Array(att.bytes), {
      status: 200,
      headers: {
        'content-type': att.mimeType,
        'content-length': String(att.bytes.byteLength),
        'cache-control': 'private, max-age=86400',
        'x-content-type-options': 'nosniff',
      },
    });
  });

  router.post('/feedbacks', async (c) => {
    const auth = c.get('auth');
    const parsed = submitUserFeedbackSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        { error: 'Invalid feedback submission payload', details: parsed.error.flatten() },
        400,
      );
    }
    try {
      const res = await service.submitUserFeedback({
        message: parsed.data.message,
        kind: parsed.data.kind,
        executionMode: parsed.data.executionMode,
        attachments: parsed.data.attachments ?? null,
        context: parsed.data.context ?? null,
        projectId: parsed.data.projectId ?? null,
        fromTaskId: parsed.data.fromTaskId ?? null,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(res, res.delivery === 'queued' ? 202 : 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.post('/feedbacks/:id/retry', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = retryFeedbackSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: 'Invalid retry feedback payload' }, 400);
    }
    try {
      const res = await service.retryUserFeedback({
        feedbackId: id,
        executionMode: parsed.data.executionMode,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(res, res.delivery === 'queued' ? 202 : 200);
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('不存在') ? 404 : 400);
    }
  });

  router.post('/feedbacks/:id/dispose', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = disposeFeedbackSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid dispose feedback payload' }, 400);
    }
    try {
      const res = await service.disposeUserFeedback({
        feedbackId: id,
        action: parsed.data.action,
        note: parsed.data.note,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(res, 200);
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('不存在') ? 404 : 400);
    }
  });

  router.post('/resident/feedback', async (c) => {
    const auth = c.get('auth');
    const parsed = feedbackSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid feedback payload', details: parsed.error.flatten() }, 400);
    }
    try {
      const res = await service.reportIssueToResident({
        message: parsed.data.message,
        fromTaskId: parsed.data.fromTaskId ?? null,
        projectId: parsed.data.projectId ?? null,
        kind: parsed.data.kind,
        attachments: parsed.data.attachments ?? null,
        context: parsed.data.context ?? null,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(res, res.delivery === 'queued' ? 202 : 200);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.post('/resident/scan', async (c) => {
    const auth = c.get('auth');
    const body = (await c.req.json().catch(() => ({}))) as { projectId?: string };
    const requestedProjectId = body.projectId?.trim() || null;
    try {
      const res = await service.triggerGlobalScanNow({
        projectId: requestedProjectId,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      // Scheduling a manual re-run must not silently no-op just because the resident chat
      // session is busy: fall back to starting/reusing the isolated optimization sandbox.
      if (res && (res as { status?: string }).status === 'skipped_busy') {
        const resident = await service
          .getResidentStatus(requestedProjectId)
          .catch(() => null);
        const targetProjectId = requestedProjectId || resident?.project?.id || null;
        if (targetProjectId) {
          try {
            const run = await service.startIsolatedOptimizationRun({
              projectId: targetProjectId,
              actor: auth.user.username,
              ip: getClientIp(c),
              userAgent: c.req.header('user-agent'),
            });
            const gateReport =
              run.gateReport && typeof run.gateReport === 'object'
                ? (run.gateReport as Record<string, unknown>)
                : {};
            const rawClaimed = gateReport.claimedFindingIds;
            const claimedFindingIds = Array.isArray(rawClaimed)
              ? rawClaimed.filter((x): x is string => typeof x === 'string')
              : [];
            return c.json(
              {
                ...res,
                status: 'woken',
                taskId: run.candidateTaskId ?? res.taskId ?? null,
                optimizationRunId: run.id,
                disposalPolicy: run.disposalPolicy,
                claimedFindingIds,
                runStatus: run.status,
                run,
              },
              201,
            );
          } catch (fallbackErr) {
            return c.json({ error: (fallbackErr as Error).message }, 400);
          }
        }
      }
      return c.json(res, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.post('/', async (c) => {
    const auth = c.get('auth');
    const parsed = createLearningSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid learning payload', details: parsed.error.flatten() }, 400);
    }
    try {
      const res = await service.recordLearning({
        ...parsed.data,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(res, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.post('/foundation/promote-cross-project', async (c) => {
    const auth = c.get('auth');
    try {
      const res = await service.promoteCrossProjectLearnings(auth.user.username);
      return c.json(res, 200);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  router.get('/routing-priors', async (c) => {
    const hostId = c.req.query('hostId')?.trim() || null;
    const rawDomain = c.req.query('taskDomain')?.trim() || null;
    const taskDomain =
      rawDomain && (TASK_DOMAINS as readonly string[]).includes(rawDomain)
        ? (rawDomain as TaskDomain)
        : null;
    const prompt = c.req.query('prompt')?.trim() || null;
    const projectName = c.req.query('projectName')?.trim() || null;
    const currentHarness = c.req.query('currentHarness')?.trim() || null;
    const currentModel = c.req.query('currentModel')?.trim() || null;
    const res = await service.getRoutingPriors({
      hostId,
      taskDomain,
      prompt,
      projectName,
      currentHarness,
      currentModel,
    });
    return c.json(res);
  });

  router.post('/routing-priors/recompute', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { hostId?: string };
    try {
      const res = await service.recomputeRoutingPriors(body?.hostId?.trim() || null);
      return c.json(res, 200);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  router.get('/project-optimizers', async (c) => {
    const items = await service.listProjectOptimizers();
    return c.json({ items });
  });

  router.get('/projects/:projectId/optimizer', async (c) => {
    const projectId = c.req.param('projectId');
    try {
      const res = await service.getProjectOptimizer(projectId);
      return c.json(res);
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 400);
    }
  });

  router.post('/projects/:projectId/optimizer', async (c) => {
    const auth = c.get('auth');
    const projectId = c.req.param('projectId');
    const parsed = upsertProjectOptimizerSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid project optimizer config', details: parsed.error.flatten() }, 400);
    }
    try {
      const { roleExecutors: rawRoleExecutors, ...restOptData } = parsed.data;
      const normalizedRoleExecutors: RoleExecutorOverrides | undefined = rawRoleExecutors
        ? (Object.fromEntries(
            Object.entries(rawRoleExecutors).map(([role, slot]) => [
              role,
              slot
                ? {
                    hostId: slot.hostId ?? null,
                    harness: slot.harness,
                    channelId: slot.channelId ?? null,
                    model: slot.model,
                    effort: slot.effort || 'high',
                  }
                : null,
            ]),
          ) as RoleExecutorOverrides)
        : undefined;
      const config = await service.upsertProjectOptimizer(projectId, {
        ...restOptData,
        primaryExecutor: restOptData.primaryExecutor
          ? {
              hostId: restOptData.primaryExecutor.hostId ?? null,
              harness: restOptData.primaryExecutor.harness,
              channelId: restOptData.primaryExecutor.channelId ?? null,
              model: restOptData.primaryExecutor.model,
              effort: restOptData.primaryExecutor.effort || 'high',
            }
          : restOptData.primaryExecutor,
        fallbackExecutors: restOptData.fallbackExecutors?.map((fb) => ({
          hostId: fb.hostId ?? null,
          harness: fb.harness,
          channelId: fb.channelId ?? null,
          model: fb.model,
          effort: fb.effort || 'high',
        })),
        ...(normalizedRoleExecutors !== undefined ? { roleExecutors: normalizedRoleExecutors } : {}),
        actor: auth.user.username,
      });
      return c.json({ config });
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 400);
    }
  });

  router.get('/projects/:projectId/feature-tree', async (c) => {
    const projectId = c.req.param('projectId');
    try {
      const featureTree = await service.getProjectFeatureTree(projectId);
      return c.json({ featureTree });
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 400);
    }
  });

  router.post('/projects/:projectId/feature-tree/sync', async (c) => {
    const projectId = c.req.param('projectId');
    try {
      const featureTree = await service.syncProjectFeatureTree(projectId);
      return c.json({ featureTree });
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 400);
    }
  });

  router.post('/projects/:projectId/feature-tree/run', async (c) => {
    const auth = c.get('auth');
    const projectId = c.req.param('projectId');
    const parsed = startFeatureTreeRunSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: 'Invalid feature-tree run payload', details: parsed.error.flatten() }, 400);
    }
    try {
      const run = await service.startFeatureTreeOptimizationRun({
        projectId,
        nodeKey: parsed.data.nodeKey ?? null,
        domainKey: parsed.data.domainKey ?? null,
        customFocus: parsed.data.customFocus ?? null,
        findingIds: parsed.data.findingIds ?? null,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json({ run }, 201);
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 400);
    }
  });

  router.post('/projects/:projectId/synthesize-bench', async (c) => {
    const auth = c.get('auth');
    const projectId = c.req.param('projectId');
    try {
      const config = await service.synthesizeProjectBench(projectId, auth.user.username);
      return c.json({ config });
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 400);
    }
  });

  router.post('/projects/:projectId/discover-findings', async (c) => {
    const auth = c.get('auth');
    const projectId = c.req.param('projectId');
    const parsed = startBroadDiscoverySchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: 'Invalid discover-findings payload', details: parsed.error.flatten() }, 400);
    }
    try {
      const run = await service.startBroadDiscoveryScan({
        projectId,
        customFocus: parsed.data.customFocus ?? null,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json({ run }, 201);
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 400);
    }
  });

  router.get('/projects/:projectId/findings', async (c) => {
    const projectId = c.req.param('projectId');
    const statusRaw = c.req.query('status')?.trim();
    const surfaceRaw = c.req.query('surface')?.trim();
    const limitRaw = Number(c.req.query('limit') ?? 300);
    const offsetRaw = Number(c.req.query('offset') ?? 0);
    const status =
      statusRaw === 'open' ||
      statusRaw === 'in_progress' ||
      statusRaw === 'resolved' ||
      statusRaw === 'dismissed'
        ? statusRaw
        : null;
    const surface =
      surfaceRaw === 'ui_ux' ||
      surfaceRaw === 'cloud' ||
      surfaceRaw === 'host' ||
      surfaceRaw === 'tests' ||
      surfaceRaw === 'boundary'
        ? surfaceRaw
        : null;
    const findingQuery: {
      status?: 'open' | 'in_progress' | 'resolved' | 'dismissed' | null;
      surface?: 'ui_ux' | 'cloud' | 'host' | 'tests' | 'boundary' | null;
      limit: number;
      offset: number;
    } = {
      status,
      surface,
      limit: Number.isFinite(limitRaw) ? limitRaw : 300,
      offset: Number.isFinite(offsetRaw) ? offsetRaw : 0,
    };
    const res = await service.listProjectFindings(projectId, findingQuery);
    return c.json(res);
  });

  router.post('/projects/:projectId/findings/batch-status', async (c) => {
    const auth = c.get('auth');
    const projectId = c.req.param('projectId');
    const parsed = batchOptimizationFindingStatusSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return c.json(
        { error: 'Invalid batch finding status payload', details: parsed.error.flatten() },
        400,
      );
    }
    try {
      const res = await service.batchUpdateProjectFindingsStatus(
        projectId,
        parsed.data.findingIds,
        parsed.data.status,
        auth.user.username,
      );
      return c.json(res);
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 400);
    }
  });

  router.post('/projects/:projectId/findings/dedupe', async (c) => {
    const auth = c.get('auth');
    const projectId = c.req.param('projectId');
    try {
      const res = await service.dedupeProjectFindings(projectId, auth.user.username);
      return c.json(res);
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 400);
    }
  });

  router.post('/projects/:projectId/optimization-runs/batch-discard-reviews', async (c) => {
    const auth = c.get('auth');
    const projectId = c.req.param('projectId');
    const parsed = batchDiscardPendingReviewsSchema.safeParse(
      await c.req.json().catch(() => ({})),
    );
    if (!parsed.success) {
      return c.json(
        { error: 'Invalid batch discard payload', details: parsed.error.flatten() },
        400,
      );
    }
    try {
      const res = await service.batchDiscardProjectPendingReviewRuns(projectId, {
        actor: auth.user.username,
        note: parsed.data.note,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(res);
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 400);
    }
  });

  router.post('/projects/:projectId/findings/delegate-all', async (c) => {
    const auth = c.get('auth');
    const projectId = c.req.param('projectId');
    const parsed = delegateBacklogDrainSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(
        { error: 'Invalid delegate-all payload', details: parsed.error.flatten() },
        400,
      );
    }
    try {
      const res = await service.startProjectBacklogDrain({
        projectId,
        mode: parsed.data.mode ?? null,
        maxConcurrency: parsed.data.maxConcurrency ?? null,
        batchSize: parsed.data.batchSize ?? null,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(res, res.startedRun ? 201 : 200);
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 400);
    }
  });

  router.post('/projects/:projectId/findings/pause-delegate', async (c) => {
    const auth = c.get('auth');
    const projectId = c.req.param('projectId');
    try {
      const res = await service.pauseProjectBacklogDrain({
        projectId,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(res);
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 400);
    }
  });

  router.patch('/optimization-findings/:findingId', async (c) => {
    const auth = c.get('auth');
    const findingId = c.req.param('findingId');
    const parsed = patchOptimizationFindingSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid finding status payload' }, 400);
    }
    try {
      const finding = await service.updateProjectFindingStatus(
        findingId,
        parsed.data.status,
        auth.user.username,
      );
      return c.json({ finding });
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 400);
    }
  });

  router.post('/projects/:projectId/optimize-run', async (c) => {
    const auth = c.get('auth');
    const projectId = c.req.param('projectId');
    const parsed = startOptimizeRunSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: 'Invalid optimize-run payload', details: parsed.error.flatten() }, 400);
    }
    try {
      const run = await service.startIsolatedOptimizationRun({
        projectId,
        auditDimensionSlug: parsed.data.auditDimensionSlug ?? null,
        featureNodeKey: parsed.data.featureNodeKey ?? null,
        domainKey: parsed.data.domainKey ?? null,
        pipelineMode: parsed.data.pipelineMode ?? null,
        customFocus: parsed.data.customFocus ?? null,
        findingIds: parsed.data.findingIds ?? null,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json({ run }, 201);
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 400);
    }
  });

  router.get('/optimization-runs/:runId/diff', async (c) => {
    const runId = c.req.param('runId');
    try {
      const diff = await service.getOptimizationRunDiff(runId);
      return c.json(diff);
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 400);
    }
  });

  router.post('/optimization-runs/:runId/dispose', async (c) => {
    const auth = c.get('auth');
    const runId = c.req.param('runId');
    const parsed = disposeOptimizationRunSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid dispose action' }, 400);
    }
    try {
      const run = await service.disposeOptimizationRun(
        runId,
        parsed.data.action,
        auth.user.username,
        getClientIp(c),
        c.req.header('user-agent'),
        parsed.data.note,
      );
      return c.json({ run });
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 400);
    }
  });

  router.get('/:id/revisions', async (c) => {
    const id = c.req.param('id');
    const items = await service.listRevisions(id);
    return c.json({ items });
  });

  router.post('/:id/rollback', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = rollbackRevisionSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: 'Invalid rollback payload' }, 400);
    }
    try {
      const res = await service.rollbackRevision(id, parsed.data.revisionId, auth.user.username);
      return c.json(res);
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 400);
    }
  });

  router.post('/batch-action', async (c) => {
    const auth = c.get('auth');
    const parsed = batchLearningActionSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        { error: 'Invalid batch learning action payload', details: parsed.error.flatten() },
        400,
      );
    }
    try {
      const res = await service.batchLearningAction(
        parsed.data.ids,
        parsed.data.action,
        auth.user.username,
        getClientIp(c),
        c.req.header('user-agent'),
      );
      return c.json(res);
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, 400);
    }
  });

  router.post('/:id/apply', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    try {
      const res = await service.applyLearning(
        id,
        auth.user.username,
        getClientIp(c),
        c.req.header('user-agent'),
      );
      return c.json(res);
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 400);
    }
  });

  router.patch('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = patchLearningSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid learning patch payload' }, 400);
    }
    try {
      const item = await service.updateLearningStatus(
        id,
        parsed.data.status,
        auth.user.username,
        getClientIp(c),
        c.req.header('user-agent'),
      );
      return c.json({ item });
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 400);
    }
  });

  return router;
}
