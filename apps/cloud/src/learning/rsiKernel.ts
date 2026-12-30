import crypto from 'node:crypto';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { recordAudit } from '../audit/service.js';
import type { AppDb } from '../db/index.js';
import {
  learningItems,
  learningRevisions,
  sessionLearningAttributions,
  type LearningItemRow,
  type LearningRevisionRow,
} from '../db/schema.js';
import { sanitizePgValue } from '../lib/pgSafeJson.js';
import {
  GLOBAL_SCOPE_KEY,
  neutralizeEmbeddedSlashCommands,
  PERSONAL_ASSISTANT_PREAMBLE_MARKER,
  redactLearningSecrets,
} from './persona.js';

export const TASK_DOMAINS = [
  'ui_pwa',
  'backend_db',
  'host_go',
  'devops_deploy',
  'arch_plan',
  'general',
] as const;
export type TaskDomain = (typeof TASK_DOMAINS)[number];

export type InjectionTier = 'turn1_core' | 'domain_triggered' | 'on_demand_skill';
export type RevisionMutationKind =
  | 'seed'
  | 'ai_create'
  | 'ai_revise'
  | 'semantic_merge'
  | 'promotion'
  | 'rollback'
  | 'manual';

export const TURN1_CORE_SLOT_CAPS = {
  persona_style: 4,
  expression_defect: 5,
  defect_guardrail: 5,
} as const;

export const TURN1_CORE_TOTAL_MAX =
  TURN1_CORE_SLOT_CAPS.persona_style +
  TURN1_CORE_SLOT_CAPS.expression_defect +
  TURN1_CORE_SLOT_CAPS.defect_guardrail;

const MAX_PREAMBLE_TOTAL_CHARS = 3200;
const MAX_TURN1_CORE_CHARS = 2250;
const MAX_DOMAIN_TRIGGERED_ITEMS = 3;

export interface SlotBudgetSummary {
  turn1CoreUsed: number;
  turn1CoreMax: number;
  byCategory: {
    personaStyle: number;
    expressionDefect: number;
    defectGuardrail: number;
  };
  domainTriggeredCount: number;
  onDemandSkillCount: number;
  totalGlobalApplied: number;
}

export interface LearningRevisionView {
  id: string;
  learningItemId: string;
  parentRevisionId: string | null;
  versionNo: number;
  mutationKind: string;
  title: string;
  fixSummary: string;
  contentMarkdown: string;
  declarativeCheck: Record<string, unknown> | null;
  gateReport: Record<string, unknown>;
  createdBy: string;
  createdAt: string;
}

export interface SolverCandidateLesson {
  triggerScenario: string;
  strippedRule: string;
  boundaryDimension: string;
  taskDomain: TaskDomain;
  harness: string;
  model: string;
  touchedFilesCount: number;
  generatedAt: string;
}

export interface StageAwareLearningInput {
  id: string;
  scope?: string;
  category?: string;
  kind: 'rule' | 'skill';
  slug: string;
  title: string;
  fixSummary: string;
  contentMarkdown: string;
  status: string;
  confidence?: number;
  hitCount?: number;
  injectionTier?: string;
  triggerGlobs?: string[];
  exposureCount?: number;
  positiveOutcomeCount?: number;
  negativeOutcomeCount?: number;
  utilityScore?: number;
}

export function classifyTaskDomain(input: {
  prompt?: string | null;
  projectName?: string | null;
  touchedPaths?: ReadonlyArray<string>;
}): TaskDomain {
  const joinedPaths = (input.touchedPaths ?? []).join(' ').toLowerCase();
  const text = `${input.prompt ?? ''} ${input.projectName ?? ''} ${joinedPaths}`.toLowerCase();

  if (
    /(?:apps\/web|\.tsx\b|\.css\b|tailwind|safari|mobile|320px|375px|modal|drawer|popover|tooltip|sidebar|dock|ui|pwa|前端|页面|样式|弹窗|移动端|交互|视觉|塑料感|图标|布局)/i.test(
      text,
    )
  ) {
    return 'ui_pwa';
  }
  if (
    /(?:host\/|\.go\b|cc-host|conpty|acp|watchdog|adapter|shim|codex\.cmd|droid|scanner|宿主机|适配器|写锁|看门狗|终端)/i.test(
      text,
    )
  ) {
    return 'host_go';
  }
  if (
    /(?:deploy|docker|nginx|systemd|vps|rsync|ci\/cd|github\/workflows|build|dockerfile|sw\.js|部署|发布|容器|镜像|运维|内存|oom|发版)/i.test(
      text,
    )
  ) {
    return 'devops_deploy';
  }
  if (
    /(?:apps\/cloud|postgres|pglite|drizzle|sql|jsonb|migration|schema|route|api|wss|websocket|mcp|quota|数据库|接口|控制面|后端|迁移|配额|轮转)/i.test(
      text,
    )
  ) {
    return 'backend_db';
  }
  if (
    /(?:\/plan\b|架构|设计方案|拆分|重构|边界|计划|评审|roadmap|rfc|spec|architecture|design)/i.test(text)
  ) {
    return 'arch_plan';
  }
  return 'general';
}

export function computeBayesianUtilityScore(
  positiveCount: number,
  negativeCount: number,
  alpha0 = 3,
  beta0 = 2,
): number {
  const pos = Math.max(0, Number.isFinite(positiveCount) ? positiveCount : 0);
  const neg = Math.max(0, Number.isFinite(negativeCount) ? negativeCount : 0);
  const raw = (pos + alpha0) / (pos + neg + alpha0 + beta0);
  return Number(Math.max(0.05, Math.min(0.99, raw)).toFixed(4));
}

export function computeLearningRankScore(item: {
  utilityScore?: number;
  hitCount?: number;
  confidence?: number;
}): number {
  const utility = typeof item.utilityScore === 'number' && Number.isFinite(item.utilityScore)
    ? item.utilityScore
    : 0.6;
  const hits = Math.max(1, typeof item.hitCount === 'number' && Number.isFinite(item.hitCount) ? item.hitCount : 1);
  const conf = Math.max(10, Math.min(100, typeof item.confidence === 'number' ? item.confidence : 85));
  return utility * Math.log(2 + hits) * (conf / 100);
}

export function extractSemanticTokens(raw: string): Set<string> {
  const tokens = new Set<string>();
  const cleaned = (raw || '')
    .toLowerCase()
    .replace(/[`*_#>\[\]()（）【】「」"'`.,:;!?，。：；！？/\\|-]+/g, ' ');

  for (const word of cleaned.split(/\s+/)) {
    const w = word.trim();
    if (!w) continue;
    if (/^[a-z0-9_]+$/.test(w)) {
      if (w.length >= 2) tokens.add(w);
    } else {
      const cjk = w.replace(/[^\u4e00-\u9fff]/g, '');
      if (cjk.length === 1) {
        tokens.add(cjk);
      } else {
        for (let i = 0; i < cjk.length - 1; i++) {
          tokens.add(cjk.slice(i, i + 2));
        }
      }
      const asciiParts = w.match(/[a-z0-9]{2,}/g);
      if (asciiParts) {
        for (const p of asciiParts) tokens.add(p);
      }
    }
  }
  return tokens;
}

export function computeJaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const tok of small) {
    if (big.has(tok)) inter++;
  }
  const union = a.size + b.size - inter;
  return union <= 0 ? 0 : inter / union;
}

export function findSemanticallyOverlappingLearning(
  candidate: {
    slug: string;
    title: string;
    fixSummary?: string;
    problemSummary?: string;
    category: string;
    kind: 'rule' | 'skill';
  },
  existingInScope: ReadonlyArray<LearningItemRow>,
  threshold = 0.52,
): { item: LearningItemRow; similarity: number } | null {
  const candTokens = extractSemanticTokens(
    `${candidate.title} ${candidate.fixSummary ?? ''} ${candidate.problemSummary ?? ''}`,
  );
  if (candTokens.size < 3) return null;

  let best: { item: LearningItemRow; similarity: number } | null = null;
  for (const row of existingInScope) {
    if (row.status === 'archived') continue;
    if (row.slug === candidate.slug) continue;
    if (row.kind !== candidate.kind) continue;
    if (row.category !== candidate.category) continue;
    const rowTokens = extractSemanticTokens(`${row.title} ${row.fixSummary} ${row.problemSummary}`);
    const sim = computeJaccardSimilarity(candTokens, rowTokens);
    if (sim >= threshold && (!best || sim > best.similarity)) {
      best = { item: row, similarity: Number(sim.toFixed(3)) };
    }
  }
  return best;
}

export function computeGlobalSlotBudget(
  items: ReadonlyArray<{ scope?: string; category?: string; kind?: string; status?: string; injectionTier?: string }>,
): SlotBudgetSummary {
  const appliedGlobal = items.filter(
    (it) => it.status === 'applied' && (it.scope === 'global' || !it.scope),
  );
  let personaStyle = 0;
  let expressionDefect = 0;
  let defectGuardrail = 0;
  let domainTriggeredCount = 0;
  let onDemandSkillCount = 0;

  for (const it of appliedGlobal) {
    if (it.kind === 'skill' || it.category === 'portable_skill' || it.injectionTier === 'on_demand_skill') {
      onDemandSkillCount++;
      continue;
    }
    if (it.injectionTier === 'domain_triggered') {
      domainTriggeredCount++;
      continue;
    }
    if (it.category === 'persona_style') personaStyle++;
    else if (it.category === 'expression_defect') expressionDefect++;
    else if (it.category === 'defect_guardrail') defectGuardrail++;
  }

  return {
    turn1CoreUsed:
      Math.min(personaStyle, TURN1_CORE_SLOT_CAPS.persona_style) +
      Math.min(expressionDefect, TURN1_CORE_SLOT_CAPS.expression_defect) +
      Math.min(defectGuardrail, TURN1_CORE_SLOT_CAPS.defect_guardrail),
    turn1CoreMax: TURN1_CORE_TOTAL_MAX,
    byCategory: {
      personaStyle: Math.min(personaStyle, TURN1_CORE_SLOT_CAPS.persona_style),
      expressionDefect: Math.min(expressionDefect, TURN1_CORE_SLOT_CAPS.expression_defect),
      defectGuardrail: Math.min(defectGuardrail, TURN1_CORE_SLOT_CAPS.defect_guardrail),
    },
    domainTriggeredCount,
    onDemandSkillCount,
    totalGlobalApplied: appliedGlobal.length,
  };
}

function matchesDomainOrGlobs(
  item: StageAwareLearningInput,
  taskDomain: TaskDomain,
  promptLower: string,
  touchedPaths: ReadonlyArray<string>,
): boolean {
  const globs = Array.isArray(item.triggerGlobs) ? item.triggerGlobs : [];
  const lowerPaths = touchedPaths.map((p) => p.toLowerCase());
  for (const raw of globs) {
    const g = String(raw || '').trim().toLowerCase();
    if (!g) continue;
    if (g === taskDomain) return true;
    const bare = g.replace(/^\*\*\/?/, '').replace(/\/?\*\*$/, '').replace(/\*/g, '');
    if (bare.length >= 2) {
      if (lowerPaths.some((p) => p.includes(bare)) || promptLower.includes(bare)) return true;
    }
  }
  const itemDomain = classifyTaskDomain({
    prompt: `${item.title} ${item.fixSummary} ${item.slug}`,
  });
  if (taskDomain !== 'general' && itemDomain === taskDomain) return true;

  if (promptLower.length >= 4) {
    const pTokens = extractSemanticTokens(promptLower);
    const iTokens = extractSemanticTokens(`${item.title} ${item.fixSummary}`);
    if (computeJaccardSimilarity(pTokens, iTokens) >= 0.14) return true;
  }
  return false;
}

/**
 * Stage-Aware Context Compiler (RSI Kernel):
 * - Level 1 (`turn1_core`): Enforces strict per-category slot caps (`4 / 5 / 5`) ranked by
 *   Bayesian utility × log(hitCount) × confidence, capped at `<= 2250` chars.
 * - Level 2 (`domain_triggered`): Dynamically appends up to 3 relevant overflow/domain-triggered
 *   rules matching current `taskDomain`, `triggerGlobs`, or prompt tokens (`<= 950` chars).
 * - Always keeps total compiled preamble `<= 3200` chars with zero bare slash commands, and
 *   returns exact `injectedLearningIds` for Recuris-style Credit Assignment.
 */
export function compileStageAwareAssistantPreamble(
  items: ReadonlyArray<StageAwareLearningInput>,
  opts?: {
    projectName?: string | null;
    prompt?: string | null;
    touchedPaths?: ReadonlyArray<string>;
  },
): {
  preamble: string;
  injectedLearningIds: string[];
  taskDomain: TaskDomain;
  slotBudget: SlotBudgetSummary;
} {
  const taskDomain = classifyTaskDomain({
    prompt: opts?.prompt,
    projectName: opts?.projectName,
    touchedPaths: opts?.touchedPaths,
  });
  const slotBudget = computeGlobalSlotBudget(items);
  const activeGlobal = items.filter(
    (it) => it.status === 'applied' && (it.scope === 'global' || !it.scope),
  );
  if (activeGlobal.length === 0) {
    return { preamble: '', injectedLearningIds: [], taskDomain, slotBudget };
  }

  const byRank = (a: StageAwareLearningInput, b: StageAwareLearningInput) =>
    computeLearningRankScore(b) - computeLearningRankScore(a);

  const pickCoreAndOverflow = (
    cat: 'persona_style' | 'expression_defect' | 'defect_guardrail',
    cap: number,
  ) => {
    const all = activeGlobal
      .filter((it) => it.category === cat && it.kind !== 'skill')
      .sort(byRank);
    const explicitCore = all.filter((it) => (it.injectionTier || 'turn1_core') === 'turn1_core');
    const core = explicitCore.slice(0, cap);
    const coreIds = new Set(core.map((c) => c.id));
    const overflow = all.filter((it) => !coreIds.has(it.id));
    return { core, overflow };
  };

  const stylesPick = pickCoreAndOverflow('persona_style', TURN1_CORE_SLOT_CAPS.persona_style);
  const exprPick = pickCoreAndOverflow('expression_defect', TURN1_CORE_SLOT_CAPS.expression_defect);
  const guardPick = pickCoreAndOverflow('defect_guardrail', TURN1_CORE_SLOT_CAPS.defect_guardrail);
  const skills = activeGlobal
    .filter((it) => it.category === 'portable_skill' || it.kind === 'skill')
    .sort(byRank)
    .slice(0, 6);

  const promptLower = `${opts?.prompt ?? ''} ${opts?.projectName ?? ''}`.toLowerCase();
  const touchedPaths = opts?.touchedPaths ?? [];
  const domainPool = [...stylesPick.overflow, ...exprPick.overflow, ...guardPick.overflow].sort(byRank);
  const domainMatched = domainPool
    .filter((it) => matchesDomainOrGlobs(it, taskDomain, promptLower, touchedPaths))
    .slice(0, MAX_DOMAIN_TRIGGERED_ITEMS);

  if (
    stylesPick.core.length === 0 &&
    exprPick.core.length === 0 &&
    guardPick.core.length === 0 &&
    domainMatched.length === 0 &&
    skills.length === 0
  ) {
    return { preamble: '', injectedLearningIds: [], taskDomain, slotBudget };
  }

  const injectedIds: string[] = [];
  const lines: string[] = [
    `${PERSONAL_ASSISTANT_PREAMBLE_MARKER} & PROACTIVE GUARDRAILS]`,
    `Context: Cross-project personal self-evolution foundation active${opts?.projectName ? ` for "${opts.projectName}"` : ''} (domain=${taskDomain}). Keep replies concise and action-oriented.`,
  ];

  const pushSection = (heading: string, list: StageAwareLearningInput[], maxItemChars: number, intro?: string) => {
    if (list.length === 0) return;
    lines.push('', heading);
    if (intro) lines.push(intro);
    for (const it of list) {
      const summary = neutralizeEmbeddedSlashCommands(it.fixSummary || it.title)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxItemChars);
      lines.push(`- **${neutralizeEmbeddedSlashCommands(it.title)}**: ${summary}`);
      injectedIds.push(it.id);
    }
  };

  pushSection('## Developer Style & Quality Standards', stylesPick.core, 105);
  pushSection(
    '## Human Expression & Implicit Intent Translation (人类表达补全与意图转译)',
    exprPick.core,
    105,
  );
  pushSection(
    '## Tiered Proactive Blind-Spot Guardrails (分级主动纠偏)',
    guardPick.core,
    100,
    '- L0 small fixes: execute directly. L1 (`>=2` sub-features / 1-sentence epic): output `S1..Sn` Sub-Feature Tree + 4-Loop Core Actions for 1.A approval BEFORE coding, then build slice-by-slice to 100% depth + 6-Boundary Gate: (1) quota/failure rotation & auto-return, (2) disconnect/restart self-heal, (3) empty/concurrent/zero-loss idempotency, (4) IME/JSONB/slash-hijack safety, (5) 1280px & 320/375px parity, (6) honest receipt & revert.',
  );

  // Enforce Level 1 core character budget before adding dynamic domain-triggered items
  let coreText = lines.join('\n');
  if (coreText.length > MAX_TURN1_CORE_CHARS) {
    coreText = coreText.slice(0, MAX_TURN1_CORE_CHARS).trimEnd();
  }

  const tailLines: string[] = [];
  if (domainMatched.length > 0) {
    tailLines.push('', `## Stage/Domain-Triggered Rules (按需动态挂载 · ${taskDomain})`);
    for (const dm of domainMatched) {
      const summary = neutralizeEmbeddedSlashCommands(dm.fixSummary || dm.title)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 110);
      tailLines.push(`- **${neutralizeEmbeddedSlashCommands(dm.title)}**: ${summary}`);
      injectedIds.push(dm.id);
    }
  }

  if (skills.length > 0) {
    const skillList = skills.map((sk) => `\`${sk.slug}\` (${sk.title.slice(0, 24)})`).join(', ');
    tailLines.push('', `## Portable Global Skills Available: ${skillList}`);
  }
  tailLines.push('[/CC-AGENT PERSONAL ASSISTANT PROFILE]');

  let out = `${coreText}\n${tailLines.join('\n')}`;
  if (out.length > MAX_PREAMBLE_TOTAL_CHARS) {
    out = `${out.slice(0, MAX_PREAMBLE_TOTAL_CHARS - 44).trimEnd()}\n[/CC-AGENT PERSONAL ASSISTANT PROFILE]`;
  }

  return {
    preamble: out,
    injectedLearningIds: Array.from(new Set(injectedIds)),
    taskDomain,
    slotBudget,
  };
}

export function serializeLearningRevision(row: LearningRevisionRow): LearningRevisionView {
  return {
    id: row.id,
    learningItemId: row.learningItemId,
    parentRevisionId: row.parentRevisionId ?? null,
    versionNo: row.versionNo,
    mutationKind: row.mutationKind,
    title: row.title,
    fixSummary: row.fixSummary,
    contentMarkdown: row.contentMarkdown,
    declarativeCheck:
      row.declarativeCheckJson && typeof row.declarativeCheckJson === 'object'
        ? (row.declarativeCheckJson as Record<string, unknown>)
        : null,
    gateReport:
      row.gateReportJson && typeof row.gateReportJson === 'object'
        ? (row.gateReportJson as Record<string, unknown>)
        : {},
    createdBy: row.createdBy,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
  };
}

export async function appendLearningRevision(
  db: AppDb,
  params: {
    item: LearningItemRow;
    mutationKind: RevisionMutationKind;
    gateReport?: Record<string, unknown>;
    actor: string;
  },
): Promise<LearningRevisionView> {
  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(learningItems)
      .where(eq(learningItems.id, params.item.id)).for('update');
    if (!current) throw new Error('Learning item not found');
    return appendLockedRevision(tx, { ...params, item: current });
  });
}

async function appendLockedRevision(
  db: AppDb,
  params: Parameters<typeof appendLearningRevision>[1],
): Promise<LearningRevisionView> {
  const existingRevs = await db
    .select({ id: learningRevisions.id, versionNo: learningRevisions.versionNo })
    .from(learningRevisions)
    .where(eq(learningRevisions.learningItemId, params.item.id))
    .orderBy(desc(learningRevisions.versionNo))
    .limit(1);

  const prev = existingRevs[0];
  const nextVer = (prev?.versionNo ?? 0) + 1;
  const revId = `lrev_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const now = new Date();

  await db.insert(learningRevisions).values({
    id: revId,
    learningItemId: params.item.id,
    parentRevisionId: params.item.currentRevisionId ?? prev?.id ?? null,
    snapshotMetaJson: {
      problemSummary: params.item.problemSummary,
      rootCause: params.item.rootCause,
      injectionTier: params.item.injectionTier,
      triggerGlobsJson: params.item.triggerGlobsJson,
    },
    versionNo: nextVer,
    mutationKind: params.mutationKind,
    title: params.item.title,
    fixSummary: params.item.fixSummary,
    contentMarkdown: params.item.contentMarkdown,
    declarativeCheckJson: params.item.declarativeCheckJson
      ? (sanitizePgValue(params.item.declarativeCheckJson) as Record<string, unknown>)
      : null,
    gateReportJson: sanitizePgValue(params.gateReport ?? {}) as Record<string, unknown>,
    createdBy: params.actor || 'system',
    createdAt: now,
  });

  await db
    .update(learningItems)
    .set({ currentRevisionId: revId })
    .where(eq(learningItems.id, params.item.id));

  const [created] = await db
    .select()
    .from(learningRevisions)
    .where(eq(learningRevisions.id, revId))
    .limit(1);
  return serializeLearningRevision(created!);
}

export async function backfillMissingInitialRevisions(db: AppDb): Promise<number> {
  const missing = await db
    .select()
    .from(learningItems)
    .where(isNull(learningItems.currentRevisionId));
  let count = 0;
  for (const candidate of missing) {
    const created = await db.transaction(async (tx) => {
      const [item] = await tx.select().from(learningItems)
        .where(eq(learningItems.id, candidate.id)).for('update');
      if (!item || item.currentRevisionId) return false;
      await appendLockedRevision(tx, {
        item,
        mutationKind: 'seed',
        gateReport: { backfilled: true },
        actor: 'system:revision-backfill',
      });
      return true;
    });
    if (!created) continue;
    count++;
  }
  return count;
}

export async function listLearningRevisions(
  db: AppDb,
  learningItemId: string,
): Promise<LearningRevisionView[]> {
  const rows = await db
    .select()
    .from(learningRevisions)
    .where(eq(learningRevisions.learningItemId, learningItemId))
    .orderBy(desc(learningRevisions.versionNo))
    .limit(30);
  return rows.map(serializeLearningRevision);
}

export async function rollbackLearningItemToRevision(
  db: AppDb,
  params: {
    learningItemId: string;
    targetRevisionId?: string | null;
    actor: string;
  },
): Promise<{ item: LearningItemRow; revision: LearningRevisionView }> {
  return db.transaction((tx) => rollbackLockedItem(tx, params));
}

async function rollbackLockedItem(
  db: AppDb,
  params: Parameters<typeof rollbackLearningItemToRevision>[1],
) {
  const [item] = await db
    .select()
    .from(learningItems)
    .where(eq(learningItems.id, params.learningItemId))
    .for('update');
  if (!item) throw new Error('Learning item not found');

  let target: LearningRevisionRow | undefined;
  if (params.targetRevisionId?.trim()) {
    const [found] = await db
      .select()
      .from(learningRevisions)
      .where(
        and(
          eq(learningRevisions.id, params.targetRevisionId.trim()),
          eq(learningRevisions.learningItemId, item.id),
        ),
      )
      .limit(1);
    target = found;
  } else {
    const revs = await db
      .select()
      .from(learningRevisions)
      .where(eq(learningRevisions.learningItemId, item.id))
      .orderBy(desc(learningRevisions.versionNo))
      .limit(2);
    target = revs[1] ?? revs[0];
  }
  if (!target) throw new Error('Target learning revision not found');

  const now = new Date();
  await db
    .update(learningItems)
    .set({
      ...(target.snapshotMetaJson ? {
        problemSummary: target.snapshotMetaJson.problemSummary,
        rootCause: target.snapshotMetaJson.rootCause,
        injectionTier: target.snapshotMetaJson.injectionTier,
        triggerGlobsJson: target.snapshotMetaJson.triggerGlobsJson,
      } : {}),
      title: target.title,
      fixSummary: target.fixSummary,
      contentMarkdown: target.contentMarkdown,
      declarativeCheckJson: target.declarativeCheckJson
        ? (sanitizePgValue(target.declarativeCheckJson) as Record<string, unknown>)
        : null,
      status: item.status === 'archived' && !item.proposalForId ? 'applied' : item.status,
      updatedAt: now,
    })
    .where(eq(learningItems.id, item.id));

  const [updated] = await db
    .select()
    .from(learningItems)
    .where(eq(learningItems.id, item.id))
    .limit(1);

  const revision = await appendLockedRevision(db, {
    item: updated!,
    mutationKind: 'rollback',
    gateReport: { rolledBackToRevisionId: target.id, rolledBackToVersionNo: target.versionNo },
    actor: params.actor,
  });

  const [finalRow] = await db
    .select()
    .from(learningItems)
    .where(eq(learningItems.id, item.id))
    .limit(1);

  await recordAudit(db, {
    actor: params.actor,
    action: 'learning.revision_rolled_back',
    targetType: 'learning_item',
    targetId: item.id,
    detail: {
      targetRevisionId: target.id,
      targetVersionNo: target.versionNo,
      newRevisionId: revision.id,
    },
  });

  return { item: finalRow!, revision };
}

/**
 * Enforces Turn-1 core slot limits per global category (`4 / 5 / 5`): keeps top-ranked
 * items in `turn1_core` and gracefully demotes overflow items to `domain_triggered`
 * (never deletes user/distilled knowledge).
 */
export async function enforceGlobalTurn1SlotCompaction(db: AppDb): Promise<{ demotedIds: string[] }> {
  const rows = await db
    .select()
    .from(learningItems)
    .where(and(eq(learningItems.scopeKey, GLOBAL_SCOPE_KEY), eq(learningItems.status, 'applied')));

  const demotedIds: string[] = [];
  const categories: Array<keyof typeof TURN1_CORE_SLOT_CAPS> = [
    'persona_style',
    'expression_defect',
    'defect_guardrail',
  ];

  for (const cat of categories) {
    const cap = TURN1_CORE_SLOT_CAPS[cat];
    const coreRows = rows
      .filter((r) => r.category === cat && r.kind !== 'skill' && (r.injectionTier || 'turn1_core') === 'turn1_core')
      .sort((a, b) => computeLearningRankScore(b) - computeLearningRankScore(a));
    if (coreRows.length <= cap) continue;
    const overflow = coreRows.slice(cap);
    for (const ov of overflow) {
      await db
        .update(learningItems)
        .set({ injectionTier: 'domain_triggered', updatedAt: new Date() })
        .where(eq(learningItems.id, ov.id));
      demotedIds.push(ov.id);
    }
  }
  return { demotedIds };
}

export async function recordSessionAttributionOnStart(
  db: AppDb,
  params: {
    sessionId: string;
    taskId: string;
    projectId?: string | null;
    hostId?: string | null;
    harness: string;
    channelId?: string | null;
    model: string;
    effort?: string;
    taskDomain: TaskDomain;
    injectedLearningIds: ReadonlyArray<string>;
    invokedSkills?: ReadonlyArray<string>;
  },
): Promise<void> {
  const uniqueIds = Array.from(new Set(params.injectedLearningIds.filter(Boolean)));
  const uniqueSkills = Array.from(new Set((params.invokedSkills ?? []).filter(Boolean)));
  const id = `slat_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;

  await db
    .insert(sessionLearningAttributions)
    .values({
      id,
      sessionId: params.sessionId,
      taskId: params.taskId,
      projectId: params.projectId ?? null,
      hostId: params.hostId ?? null,
      harness: params.harness,
      channelId: params.channelId ?? null,
      model: params.model,
      effort: params.effort ?? '',
      taskDomain: params.taskDomain,
      injectedLearningIdsJson: uniqueIds,
      invokedSkillsJson: uniqueSkills,
    })
    .onConflictDoUpdate({
      target: sessionLearningAttributions.sessionId,
      set: {
        injectedLearningIdsJson: uniqueIds,
        invokedSkillsJson: uniqueSkills,
        taskDomain: params.taskDomain,
      },
    });

  if (uniqueIds.length > 0) {
    await db
      .update(learningItems)
      .set({
        exposureCount: sql`${learningItems.exposureCount} + 1`,
      })
      .where(inArray(learningItems.id, uniqueIds));
  }
}

export async function settleTaskAttributions(
  db: AppDb,
  params: {
    taskId: string;
    sessionId?: string | null;
    steerCount: number;
    rewindCount: number;
    switchedAway: boolean;
    verifiedPass: boolean;
    correctionExcerpts?: ReadonlyArray<string>;
  },
): Promise<{ settledCount: number; autoDemotedIds: string[] }> {
  const rows = await db
    .select()
    .from(sessionLearningAttributions)
    .where(
      params.sessionId
        ? and(
            eq(sessionLearningAttributions.taskId, params.taskId),
            eq(sessionLearningAttributions.sessionId, params.sessionId),
            isNull(sessionLearningAttributions.settledAt),
          )
        : and(
            eq(sessionLearningAttributions.taskId, params.taskId),
            isNull(sessionLearningAttributions.settledAt),
          ),
    );
  if (rows.length === 0) return { settledCount: 0, autoDemotedIds: [] };

  const now = new Date();
  const isCleanPositive =
    params.steerCount === 0 && params.rewindCount === 0 && !params.switchedAway && params.verifiedPass;
  const hasFriction = params.steerCount > 0 || params.rewindCount > 0 || params.switchedAway;
  const corrTokens = extractSemanticTokens((params.correctionExcerpts ?? []).join(' '));
  const autoDemotedIds: string[] = [];

  for (const attr of rows) {
    await db
      .update(sessionLearningAttributions)
      .set({
        steerCount: params.steerCount,
        rewindCount: params.rewindCount,
        switchAway: params.switchedAway,
        verifiedPass: params.verifiedPass,
        settledAt: now,
      })
      .where(eq(sessionLearningAttributions.id, attr.id));

    const ids = Array.isArray(attr.injectedLearningIdsJson) ? attr.injectedLearningIdsJson : [];
    if (ids.length === 0) continue;
    const items = await db.select().from(learningItems).where(inArray(learningItems.id, ids));

    for (const item of items) {
      let nextPos = item.positiveOutcomeCount ?? 0;
      let nextNeg = item.negativeOutcomeCount ?? 0;

      if (isCleanPositive) {
        nextPos += 1;
      } else if (hasFriction) {
        const itemTokens = extractSemanticTokens(`${item.title} ${item.fixSummary} ${item.problemSummary}`);
        const matchesCorrection =
          corrTokens.size === 0 || computeJaccardSimilarity(corrTokens, itemTokens) >= 0.08;
        if (matchesCorrection) {
          nextNeg += 1;
        }
      } else {
        continue;
      }

      const nextUtility = computeBayesianUtilityScore(nextPos, nextNeg);
      const nextExposure = Math.max(item.exposureCount ?? 0, nextPos + nextNeg);
      let nextTier = item.injectionTier || 'turn1_core';
      let nextStatus = item.status;

      if (nextExposure >= 10 && nextUtility < 0.35 && nextTier === 'turn1_core') {
        nextTier = 'domain_triggered';
        autoDemotedIds.push(item.id);
      }
      if (nextExposure >= 15 && nextUtility < 0.25 && nextStatus === 'applied') {
        nextStatus = 'proposed';
        if (!autoDemotedIds.includes(item.id)) autoDemotedIds.push(item.id);
      }

      await db
        .update(learningItems)
        .set({
          positiveOutcomeCount: nextPos,
          negativeOutcomeCount: nextNeg,
          utilityScore: nextUtility,
          injectionTier: nextTier,
          status: nextStatus,
          updatedAt: now,
        })
        .where(eq(learningItems.id, item.id));
    }
  }

  if (autoDemotedIds.length > 0) {
    await recordAudit(db, {
      actor: 'system:rsi-attribution',
      action: 'learning.utility_auto_demoted',
      targetType: 'task',
      targetId: params.taskId,
      detail: { autoDemotedIds },
    });
  }

  return { settledCount: rows.length, autoDemotedIds };
}

/**
 * Evo-Harness Solver-Side Candidate Micro-Reflection:
 * Strips repo-specific absolute paths/IDs and captures a concise structured candidate lesson
 * at trajectory settle while hot context (touched files + corrections + final summary) is fresh.
 */
export function extractSolverCandidateLesson(params: {
  initialPrompt: string;
  corrections: ReadonlyArray<string>;
  finalAssistantSummary: string;
  touchedFiles: ReadonlyArray<string>;
  harness: string;
  model: string;
}): SolverCandidateLesson | null {
  const rawTrigger = (params.corrections[0] || params.initialPrompt || '').trim();
  if (!rawTrigger) return null;

  const stripEphemeral = (s: string) =>
    neutralizeEmbeddedSlashCommands(redactLearningSecrets(s).text)
      .replace(/\/Users\/[^\s"'`]+/g, '<repo-path>')
      .replace(/[A-Za-z]:\\[^\s"'`]+/g, '<repo-path>')
      .replace(/\b(?:t|ses|prj|hst|epi|lrn)_[a-zA-Z0-9_-]{6,}\b/g, '<id>')
      .replace(/\s+/g, ' ')
      .trim();

  const triggerScenario = stripEphemeral(rawTrigger).slice(0, 180);
  const allText = `${params.initialPrompt} ${params.corrections.join(' ')} ${params.finalAssistantSummary}`;
  const taskDomain = classifyTaskDomain({
    prompt: allText,
    touchedPaths: params.touchedFiles,
  });

  let boundaryDimension = 'general-engineering-quality';
  if (/频繁.*e2e|e2e.*耗时|playwright.*慢|分层验证|内环测试|微规格|零假控件|七态/i.test(allText)) {
    boundaryDimension = 'verification-efficiency-and-micro-spec';
  } else if (/配额|额度|轮转|兜底|429|timeout|超时|断连|离线|fallback/i.test(allText)) {
    boundaryDimension = 'quota-and-failure-fallback';
  } else if (/320px|375px|safari|mobile|溢出|裁切|弹窗|遮挡|esc|ime|焦点/i.test(allText)) {
    boundaryDimension = 'dual-viewport-and-interaction-isolation';
  } else if (/幂等|并发|重复|空态|零|跳过|误删|覆盖|锁/i.test(allText)) {
    boundaryDimension = 'empty-concurrent-zero-loss-idempotency';
  } else if (/密钥|secret|安全|越权|注入|脱敏|劫持/i.test(allText)) {
    boundaryDimension = 'security-and-input-sanitization';
  }

  const rawRuleSeed = params.finalAssistantSummary.trim()
    ? stripEphemeral(params.finalAssistantSummary).slice(0, 220)
    : stripEphemeral(params.corrections.join('；')).slice(0, 220);
  const ruleSeed =
    rawRuleSeed.length < 4 && triggerScenario.length >= 4 ? triggerScenario : rawRuleSeed;

  return {
    triggerScenario,
    strippedRule: ruleSeed,
    boundaryDimension,
    taskDomain,
    harness: params.harness,
    model: params.model,
    touchedFilesCount: params.touchedFiles.length,
    generatedAt: new Date().toISOString(),
  };
}

/**
 * Identifies unattended background L5 self-evolution callers (System 1 distiller, 6-role project
 * optimizer, broad discovery scanner, or cross-project auto-promotion) that must strictly operate
 * in propose-only mode (`status: 'proposed'`) and never self-apply rules into active harnesses.
 * Interactive user `/learn` sessions and explicit Web UI clicks return `false`.
 */
export function isAutonomousL5SessionContext(ctx: {
  sessionRole?: string | null;
  taskSource?: string | null;
  actor?: string | null;
}): boolean {
  const role = (ctx.sessionRole ?? '').trim().toLowerCase();
  if (
    role === 'learning_distiller' ||
    role === 'project_optimizer' ||
    role === 'project_discovery_scanner' ||
    role.startsWith('project_optimizer_')
  ) {
    return true;
  }
  const src = (ctx.taskSource ?? '').trim().toLowerCase();
  if (src === 'self_evolution_foundation' || src === 'project_optimizer') {
    return true;
  }
  const actor = (ctx.actor ?? '').trim().toLowerCase();
  if (
    actor === 'system:cross-project-promotion' ||
    actor === 'system:foundation-distill' ||
    actor.startsWith('system:project-optimizer')
  ) {
    return true;
  }
  return false;
}
