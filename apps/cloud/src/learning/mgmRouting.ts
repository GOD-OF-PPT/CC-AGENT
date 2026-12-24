import crypto from 'node:crypto';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { AppDb } from '../db/index.js';
import {
  executorSwitches,
  harnessRoutingPriors,
  learningEpisodes,
  modelChannels,
  projects,
  sessionLearningAttributions,
  sessions,
  tasks,
  threadCheckpoints,
  tokenUsageLedger,
  type HarnessRoutingPriorRow,
} from '../db/schema.js';
import { sanitizePgValue } from '../lib/pgSafeJson.js';
import {
  classifyTaskDomain,
  extractSolverCandidateLesson,
  type TaskDomain,
} from './rsiKernel.js';
import { neutralizeEmbeddedSlashCommands, redactLearningSecrets } from './persona.js';

export interface HarnessRoutingPriorView {
  id: string;
  hostId: string;
  taskDomain: TaskDomain;
  harness: string;
  channelId: string | null;
  channelName: string | null;
  model: string;
  sampleCount: number;
  oneShotCount: number;
  rescueWinCount: number;
  switchAwayCount: number;
  oneShotSuccessRate: number;
  switchInWinRate: number;
  switchOutFailRate: number;
  avgTokensPerResolve: number;
  compositeScore: number;
  updatedAt: string;
}

export interface RoutingRecommendationView {
  taskDomain: TaskDomain;
  harness: string;
  channelId: string | null;
  channelName: string | null;
  model: string;
  sampleCount: number;
  oneShotSuccessRate: number;
  switchInWinRate: number;
  compositeScore: number;
  reason: string;
}

export function serializeRoutingPrior(row: HarnessRoutingPriorRow): HarnessRoutingPriorView {
  return {
    id: row.id,
    hostId: row.hostId,
    taskDomain: (row.taskDomain || 'general') as TaskDomain,
    harness: row.harness,
    channelId: row.channelId ?? null,
    channelName: row.channelName ?? null,
    model: row.model,
    sampleCount: row.sampleCount,
    oneShotCount: row.oneShotCount,
    rescueWinCount: row.rescueWinCount,
    switchAwayCount: row.switchAwayCount,
    oneShotSuccessRate: row.oneShotSuccessRate,
    switchInWinRate: row.switchInWinRate,
    switchOutFailRate: row.switchOutFailRate,
    avgTokensPerResolve: row.avgTokensPerResolve,
    compositeScore: row.compositeScore,
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt),
  };
}

/**
 * Mines two high-value non-friction MGM/ReasoningBank trajectories:
 * 1. Cross-Harness Rescue Arcs (`cross_harness_rescue`, weight 5): from `executor_switches`
 *    where Harness A was switched away to Harness B and Harness B cleanly resolved the task.
 * 2. Golden One-Shot Success Arcs (`golden_one_shot`, weight 3, capped 3/project/day):
 *    multi-file completed/review tasks with zero steers, zero rewinds, and zero switches.
 */
export async function harvestCrossHarnessAndGoldenEpisodes(
  db: AppDb,
): Promise<{ rescueHarvested: number; goldenHarvested: number }> {
  const [recentSwitches, allTasks, allProjects, recentCheckpoints] = await Promise.all([
    db.select().from(executorSwitches).orderBy(desc(executorSwitches.createdAt)).limit(80),
    db.select().from(tasks).orderBy(desc(tasks.updatedAt)).limit(200),
    db.select().from(projects),
    db.select().from(threadCheckpoints).orderBy(desc(threadCheckpoints.createdAt)).limit(300),
  ]);

  const taskById = new Map(allTasks.map((t) => [t.id, t]));
  const projectById = new Map(allProjects.map((p) => [p.id, p]));
  const checkpointsByTask = new Map<string, string[]>();
  for (const cp of recentCheckpoints) {
    const files = Array.isArray(cp.authoredFilesJson) ? cp.authoredFilesJson : [];
    if (files.length === 0) continue;
    const prev = checkpointsByTask.get(cp.taskId) ?? [];
    for (const f of files) {
      if (f && !prev.includes(f)) prev.push(f);
    }
    checkpointsByTask.set(cp.taskId, prev);
  }

  let rescueHarvested = 0;
  const switchedTaskIds = new Set<string>();

  for (const sw of recentSwitches) {
    switchedTaskIds.add(sw.taskId);
    const task = taskById.get(sw.taskId);
    if (!task) continue;
    if (task.source === 'self_evolution_foundation' || task.source === 'project_self_optimizer') continue;
    if (task.status !== 'completed' && task.status !== 'review') continue;
    const sameExec =
      sw.fromHarness === sw.toHarness && (sw.fromChannelId ?? null) === (sw.toChannelId ?? null);
    if (sameExec) continue;

    const dedupKey = `ep_mgm_switch_${sw.id}`;
    const [exists] = await db
      .select({ id: learningEpisodes.id })
      .from(learningEpisodes)
      .where(eq(learningEpisodes.dedupKey, dedupKey))
      .limit(1);
    if (exists) continue;

    const proj = projectById.get(task.projectId);
    const touchedFiles = checkpointsByTask.get(task.id) ?? [];
    const taskDomain = classifyTaskDomain({
      prompt: `${task.title} ${task.description} ${sw.reason}`,
      projectName: proj?.name,
      touchedPaths: touchedFiles,
    });
    const safeReason = neutralizeEmbeddedSlashCommands(redactLearningSecrets(sw.reason || '').text).slice(0, 180);
    const safeTitle = neutralizeEmbeddedSlashCommands(redactLearningSecrets(task.title || '').text).slice(0, 140);
    const excerpt = `[MGM 跨引擎救场对照 · ${taskDomain}] ${sw.fromHarness} → ${sw.toHarness}（原因：${safeReason || '原引擎遇阻'}）最终成功解决：${safeTitle}`;
    const candidateLesson = extractSolverCandidateLesson({
      initialPrompt: task.description || task.title,
      corrections: [sw.reason || '跨引擎切换救场'],
      finalAssistantSummary: `切换至 ${sw.toHarness}/${task.model} 后解决（触达 ${touchedFiles.length} 个文件）`,
      touchedFiles,
      harness: sw.toHarness,
      model: task.model,
    });

    await db
      .insert(learningEpisodes)
      .values({
        id: `epi_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        dedupKey,
        scopeHint: 'global',
        categoryHint: 'defect_guardrail',
        sourceKind: 'live_session',
        projectId: task.projectId,
        hostId: task.hostId,
        taskId: task.id,
        sessionId: sw.toSessionId ?? null,
        clusterKey: 'mgm-cross-harness-contrast',
        signalType: 'cross_harness_rescue',
        signalWeight: 5,
        iterationDepth: 2,
        harness: sw.toHarness,
        model: task.model,
        userExcerpt: excerpt,
        arcJson: sanitizePgValue({
          projectName: proj?.name ?? null,
          taskDomain,
          fromHarness: sw.fromHarness,
          fromChannelId: sw.fromChannelId ?? null,
          toHarness: sw.toHarness,
          toChannelId: sw.toChannelId ?? null,
          switchReason: safeReason,
          touchedFiles: touchedFiles.slice(0, 15),
          candidateLesson,
        }) as Record<string, unknown>,
        status: 'pending',
      })
      .onConflictDoNothing();
    rescueHarvested++;
  }

  // Golden one-shot positive trajectories (ReasoningBank) — capped at 3 per project per day
  const goldenDayCountByProj = new Map<string, number>();
  const existingFrictionTasks = await db
    .select({ taskId: learningEpisodes.taskId })
    .from(learningEpisodes)
    .where(
      inArray(learningEpisodes.signalType, [
        'user_correction',
        'mid_turn_steer',
        'checkpoint_rewind',
        'interrupt_redirect',
        'review_rejection',
      ]),
    );
  const frictionTaskIds = new Set(existingFrictionTasks.map((r) => r.taskId).filter(Boolean));

  let goldenHarvested = 0;
  for (const task of allTasks) {
    if (task.status !== 'completed' && task.status !== 'review') continue;
    if (task.source === 'self_evolution_foundation' || task.source === 'project_self_optimizer') continue;
    if (switchedTaskIds.has(task.id) || frictionTaskIds.has(task.id)) continue;

    const touchedFiles = checkpointsByTask.get(task.id) ?? [];
    if (touchedFiles.length < 3) continue;

    const dayKey = `${task.projectId}:${(task.updatedAt instanceof Date ? task.updatedAt.toISOString() : String(task.updatedAt)).slice(0, 10)}`;
    const usedToday = goldenDayCountByProj.get(dayKey) ?? 0;
    if (usedToday >= 3) continue;

    const dedupKey = `ep_golden_${task.id}`;
    const [exists] = await db
      .select({ id: learningEpisodes.id })
      .from(learningEpisodes)
      .where(eq(learningEpisodes.dedupKey, dedupKey))
      .limit(1);
    if (exists) {
      goldenDayCountByProj.set(dayKey, usedToday + 1);
      continue;
    }

    const proj = projectById.get(task.projectId);
    const taskDomain = classifyTaskDomain({
      prompt: `${task.title} ${task.description}`,
      projectName: proj?.name,
      touchedPaths: touchedFiles,
    });
    const safeTitle = neutralizeEmbeddedSlashCommands(redactLearningSecrets(task.title || '').text).slice(0, 140);
    const excerpt = `[ReasoningBank 一次过黄金轨迹 · ${taskDomain}] ${task.harness}/${task.model} 零纠偏完成 ${touchedFiles.length} 文件变更：${safeTitle}`;

    await db
      .insert(learningEpisodes)
      .values({
        id: `epi_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        dedupKey,
        scopeHint: 'global',
        categoryHint: 'persona_style',
        sourceKind: 'live_session',
        projectId: task.projectId,
        hostId: task.hostId,
        taskId: task.id,
        sessionId: null,
        clusterKey: 'reasoningbank-golden-success',
        signalType: 'golden_one_shot',
        signalWeight: 3,
        iterationDepth: 1,
        harness: task.harness,
        model: task.model,
        userExcerpt: excerpt,
        arcJson: sanitizePgValue({
          projectName: proj?.name ?? null,
          taskDomain,
          touchedFiles: touchedFiles.slice(0, 15),
          zeroSteer: true,
        }) as Record<string, unknown>,
        status: 'pending',
      })
      .onConflictDoNothing();
    goldenDayCountByProj.set(dayKey, usedToday + 1);
    goldenHarvested++;
  }

  return { rescueHarvested, goldenHarvested };
}

interface PriorAccumulator {
  hostId: string;
  taskDomain: TaskDomain;
  harness: string;
  channelId: string | null;
  channelKey: string;
  channelName: string | null;
  model: string;
  sampleCount: number;
  oneShotCount: number;
  rescueAttemptCount: number;
  rescueWinCount: number;
  switchAwayCount: number;
  totalTokensSum: number;
  tokenSampleCount: number;
}

export async function recomputeHarnessRoutingPriors(
  db: AppDb,
  hostIdFilter?: string | null,
): Promise<HarnessRoutingPriorView[]> {
  const [allTasks, allSessions, allSwitches, allAttrs, allChannels, allTokens, allProjects, frictionEps] =
    await Promise.all([
      db.select().from(tasks).orderBy(desc(tasks.updatedAt)).limit(400),
      db.select().from(sessions).orderBy(desc(sessions.startedAt)).limit(800),
      db.select().from(executorSwitches).orderBy(desc(executorSwitches.createdAt)).limit(300),
      db.select().from(sessionLearningAttributions).limit(600),
      db.select().from(modelChannels),
      db
        .select({
          sessionId: tokenUsageLedger.sessionId,
          totalTokens: tokenUsageLedger.totalTokens,
        })
        .from(tokenUsageLedger)
        .limit(1200),
      db.select().from(projects),
      db
        .select({ taskId: learningEpisodes.taskId })
        .from(learningEpisodes)
        .where(
          inArray(learningEpisodes.signalType, [
            'user_correction',
            'mid_turn_steer',
            'checkpoint_rewind',
            'interrupt_redirect',
          ]),
        ),
    ]);

  const channelNameById = new Map(allChannels.map((c) => [c.id, c.name]));
  const projectById = new Map(allProjects.map((p) => [p.id, p]));
  const taskById = new Map(allTasks.map((t) => [t.id, t]));
  const attrBySession = new Map(allAttrs.map((a) => [a.sessionId, a]));
  const frictionTaskIds = new Set(frictionEps.map((r) => r.taskId).filter(Boolean));
  const tokensBySession = new Map<string, number>();
  for (const row of allTokens) {
    if (!row.sessionId) continue;
    tokensBySession.set(row.sessionId, (tokensBySession.get(row.sessionId) ?? 0) + (row.totalTokens ?? 0));
  }

  const switchedOutSessionIds = new Set(allSwitches.map((s) => s.fromSessionId).filter(Boolean));
  const switchedInSessionIds = new Set(allSwitches.map((s) => s.toSessionId).filter(Boolean));
  const sessionById = new Map(allSessions.map((s) => [s.id, s]));

  const accMap = new Map<string, PriorAccumulator>();
  const getOrCreate = (
    hostId: string,
    taskDomain: TaskDomain,
    harness: string,
    channelId: string | null,
    model: string,
  ): PriorAccumulator => {
    const normHarness = (harness || 'codex').toLowerCase().trim();
    const normModel = (model || 'default').trim();
    const channelKey = channelId?.trim() || 'native';
    const key = `${hostId}::${taskDomain}::${normHarness}::${channelKey}::${normModel}`;
    let acc = accMap.get(key);
    if (!acc) {
      acc = {
        hostId,
        taskDomain,
        harness: normHarness,
        channelId: channelId?.trim() || null,
        channelKey,
        channelName: channelId ? (channelNameById.get(channelId) ?? null) : null,
        model: normModel,
        sampleCount: 0,
        oneShotCount: 0,
        rescueAttemptCount: 0,
        rescueWinCount: 0,
        switchAwayCount: 0,
        totalTokensSum: 0,
        tokenSampleCount: 0,
      };
      accMap.set(key, acc);
    }
    return acc;
  };

  for (const ses of allSessions) {
    if (
      ses.role === 'learning_distiller' ||
      ses.role === 'supervisor' ||
      ses.role === 'cross_reviewer' ||
      ses.role === 'project_optimizer'
    ) {
      continue;
    }
    if (hostIdFilter && ses.hostId !== hostIdFilter) continue;
    const task = taskById.get(ses.taskId);
    if (!task) continue;
    if (task.source === 'self_evolution_foundation' || task.source === 'project_self_optimizer') continue;
    if (!ses.model?.trim()) continue;

    const proj = projectById.get(task.projectId);
    const attr = attrBySession.get(ses.id);
    const taskDomain: TaskDomain =
      (attr?.taskDomain as TaskDomain | undefined) ??
      classifyTaskDomain({
        prompt: `${task.title} ${task.description}`,
        projectName: proj?.name,
      });

    const acc = getOrCreate(ses.hostId, taskDomain, ses.harness, ses.channelId ?? null, ses.model);
    acc.sampleCount += 1;

    const wasSwitchedOut = switchedOutSessionIds.has(ses.id) || Boolean(attr?.switchAway);
    const wasSwitchedIn = switchedInSessionIds.has(ses.id);
    const sessionSucceeded =
      ses.status === 'idle' || ses.status === 'completed' || ses.status === 'released';
    const taskClean =
      !wasSwitchedOut &&
      sessionSucceeded &&
      (attr ? attr.steerCount === 0 && attr.rewindCount === 0 : !frictionTaskIds.has(task.id));

    if (taskClean) acc.oneShotCount += 1;
    if (wasSwitchedOut) acc.switchAwayCount += 1;
    if (wasSwitchedIn) {
      acc.rescueAttemptCount += 1;
      if (sessionSucceeded && !wasSwitchedOut && (task.status === 'completed' || task.status === 'review')) {
        acc.rescueWinCount += 1;
      }
    }

    const tok = tokensBySession.get(ses.id);
    if (tok && tok > 0) {
      acc.totalTokensSum += tok;
      acc.tokenSampleCount += 1;
    }
  }

  // Also ensure explicit executorSwitches whose target/source session rows weren't in the 800-row slice count properly
  for (const sw of allSwitches) {
    const task = taskById.get(sw.taskId);
    if (!task) continue;
    if (hostIdFilter && task.hostId !== hostIdFilter) continue;
    if (sw.toSessionId && sessionById.has(sw.toSessionId)) continue;
    const proj = projectById.get(task.projectId);
    const taskDomain = classifyTaskDomain({
      prompt: `${task.title} ${task.description} ${sw.reason}`,
      projectName: proj?.name,
    });
    const toAcc = getOrCreate(task.hostId, taskDomain, sw.toHarness, sw.toChannelId ?? null, task.model || 'default');
    toAcc.sampleCount += 1;
    toAcc.rescueAttemptCount += 1;
    if (task.status === 'completed' || task.status === 'review') {
      toAcc.rescueWinCount += 1;
      toAcc.oneShotCount += 1;
    }
    const fromAcc = getOrCreate(
      task.hostId,
      taskDomain,
      sw.fromHarness,
      sw.fromChannelId ?? null,
      'default',
    );
    fromAcc.sampleCount += 1;
    fromAcc.switchAwayCount += 1;
  }

  const now = new Date();
  for (const acc of accMap.values()) {
    if (acc.sampleCount <= 0) continue;
    const oneShotSuccessRate = Number((acc.oneShotCount / acc.sampleCount).toFixed(4));
    const switchInWinRate =
      acc.rescueAttemptCount > 0
        ? Number((acc.rescueWinCount / acc.rescueAttemptCount).toFixed(4))
        : 0;
    const switchOutFailRate = Number((acc.switchAwayCount / acc.sampleCount).toFixed(4));
    const avgTokensPerResolve =
      acc.tokenSampleCount > 0 ? Math.round(acc.totalTokensSum / acc.tokenSampleCount) : 0;
    const rawComposite =
      0.5 * oneShotSuccessRate + 0.3 * switchInWinRate - 0.2 * switchOutFailRate;
    const compositeScore = Number(Math.max(0, Math.min(1, rawComposite)).toFixed(4));

    const id = `hrp_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await db
      .insert(harnessRoutingPriors)
      .values({
        id,
        hostId: acc.hostId,
        taskDomain: acc.taskDomain,
        harness: acc.harness,
        channelId: acc.channelId,
        channelKey: acc.channelKey,
        channelName: acc.channelName,
        model: acc.model,
        sampleCount: acc.sampleCount,
        oneShotCount: acc.oneShotCount,
        rescueWinCount: acc.rescueWinCount,
        switchAwayCount: acc.switchAwayCount,
        oneShotSuccessRate,
        switchInWinRate,
        switchOutFailRate,
        avgTokensPerResolve,
        compositeScore,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [
          harnessRoutingPriors.hostId,
          harnessRoutingPriors.taskDomain,
          harnessRoutingPriors.harness,
          harnessRoutingPriors.channelKey,
          harnessRoutingPriors.model,
        ],
        set: {
          channelId: acc.channelId,
          channelName: acc.channelName,
          sampleCount: acc.sampleCount,
          oneShotCount: acc.oneShotCount,
          rescueWinCount: acc.rescueWinCount,
          switchAwayCount: acc.switchAwayCount,
          oneShotSuccessRate,
          switchInWinRate,
          switchOutFailRate,
          avgTokensPerResolve,
          compositeScore,
          updatedAt: now,
        },
      });
  }

  const rows = hostIdFilter
    ? await db
        .select()
        .from(harnessRoutingPriors)
        .where(eq(harnessRoutingPriors.hostId, hostIdFilter))
        .orderBy(desc(harnessRoutingPriors.compositeScore), desc(harnessRoutingPriors.sampleCount))
        .limit(60)
    : await db
        .select()
        .from(harnessRoutingPriors)
        .orderBy(desc(harnessRoutingPriors.compositeScore), desc(harnessRoutingPriors.sampleCount))
        .limit(60);

  return rows.map(serializeRoutingPrior);
}

export async function getRoutingPriorsAndRecommendation(
  db: AppDb,
  params?: {
    hostId?: string | null;
    taskDomain?: TaskDomain | null;
    prompt?: string | null;
    projectName?: string | null;
    currentHarness?: string | null;
    currentModel?: string | null;
  },
): Promise<{
  taskDomain: TaskDomain;
  items: HarnessRoutingPriorView[];
  recommended: RoutingRecommendationView | null;
}> {
  const inferredDomain: TaskDomain =
    params?.taskDomain ??
    classifyTaskDomain({ prompt: params?.prompt, projectName: params?.projectName });

  const conditions = [];
  if (params?.hostId?.trim()) {
    conditions.push(eq(harnessRoutingPriors.hostId, params.hostId.trim()));
  }

  const allRows =
    conditions.length > 0
      ? await db
          .select()
          .from(harnessRoutingPriors)
          .where(and(...conditions))
          .orderBy(desc(harnessRoutingPriors.compositeScore), desc(harnessRoutingPriors.sampleCount))
          .limit(60)
      : await db
          .select()
          .from(harnessRoutingPriors)
          .orderBy(desc(harnessRoutingPriors.compositeScore), desc(harnessRoutingPriors.sampleCount))
          .limit(60);

  const items = allRows.map(serializeRoutingPrior);
  const domainMatches = items.filter(
    (it) => it.taskDomain === inferredDomain && it.sampleCount >= 2 && it.compositeScore >= 0.45,
  );
  const pool =
    domainMatches.length > 0
      ? domainMatches
      : items.filter((it) => it.sampleCount >= 2 && it.compositeScore >= 0.5);

  const top = pool[0] ?? null;
  let recommended: RoutingRecommendationView | null = null;
  if (top) {
    const oneShotPct = Math.round(top.oneShotSuccessRate * 100);
    const rescuePct = Math.round(top.switchInWinRate * 100);
    recommended = {
      taskDomain: top.taskDomain,
      harness: top.harness,
      channelId: top.channelId,
      channelName: top.channelName,
      model: top.model,
      sampleCount: top.sampleCount,
      oneShotSuccessRate: top.oneShotSuccessRate,
      switchInWinRate: top.switchInWinRate,
      compositeScore: top.compositeScore,
      reason:
        top.rescueWinCount > 0
          ? `历史 ${top.sampleCount} 次样本：一次通过率 ${oneShotPct}%，跨引擎救场胜率 ${rescuePct}%`
          : `历史 ${top.sampleCount} 次样本：同域一次通过率 ${oneShotPct}%`,
    };
  }

  return {
    taskDomain: inferredDomain,
    items,
    recommended,
  };
}
