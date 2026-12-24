import { neutralizeEmbeddedSlashCommands } from '../learning/persona.js';

export type GoalModeStatus =
  | 'active'
  | 'verifying'
  | 'paused'
  | 'blocked'
  | 'completed';

export interface GoalAcceptanceCriterion {
  id: string;
  title: string;
  passes: boolean;
  evidence?: string;
  locked?: boolean;
  updatedAt?: string;
}

export type GoalIterationOutcome =
  | 'launched'
  | 'continued_missing_sentinel'
  | 'continued_unchecked_ac'
  | 'continued_verify_failed'
  | 'continued_fallback_switch'
  | 'context_rotated'
  | 'paused_executor_error'
  | 'blocked_thrash'
  | 'blocked_max_iterations'
  | 'completed';

export interface GoalIterationRecord {
  round: number;
  ts: string;
  sessionId?: string | null;
  outcome: GoalIterationOutcome;
  reason: string;
  verifyExitCode?: number | null;
  verifyOutputSnippet?: string;
  diffFingerprint?: string;
}

export interface TaskGoalContract {
  version: 2;
  status: GoalModeStatus;
  objective: string;
  acceptanceCriteria: GoalAcceptanceCriterion[];
  verifyCommand?: string | null;
  completionPromise: string;
  currentIteration: number;
  maxIterations: number;
  autoRotateContext: boolean;
  contextRotatePercent: number;
  consecutiveNoProgress: number;
  lastDiffFingerprint?: string | null;
  lastVerifyFailureHash?: string | null;
  lastDecisionReason?: string | null;
  lastVerifiedAt?: string | null;
  lastVerifyOk?: boolean | null;
  lastVerifyOutput?: string | null;
  history: GoalIterationRecord[];
  createdAt: string;
  updatedAt: string;
  completedAt?: string | null;
}

export interface CreateGoalContractInput {
  objective: string;
  acceptanceCriteria?: Array<{
    id?: string;
    title: string;
    passes?: boolean;
    evidence?: string;
    locked?: boolean;
  }>;
  verifyCommand?: string | null;
  maxIterations?: number;
  autoRotateContext?: boolean;
  contextRotatePercent?: number;
  completionPromise?: string;
}

const DEFAULT_CONTEXT_WINDOW: Record<string, number> = {
  codex: 272_000,
  claude: 200_000,
  droid: 200_000,
  antigravity: 1_000_000,
  dsh: 131_072,
  pty: 200_000,
};

export function clampMaxIterations(value: unknown, fallback = 15): number {
  const num = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(1, Math.min(100, num));
}

export function clampRotatePercent(value: unknown, fallback = 75): number {
  const num = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(50, Math.min(95, num));
}

export function extractGoalSlashCommand(prompt: string): { invoked: boolean; objective: string } {
  const trimmed = (prompt ?? '').trim();
  const match = trimmed.match(/^[/／]goal(?:\s+([\s\S]*))?$/i);
  if (!match) {
    return { invoked: false, objective: '' };
  }
  return {
    invoked: true,
    objective: (match[1] ?? '').trim(),
  };
}

export function extractDefaultAcceptanceCriteria(objective: string): GoalAcceptanceCriterion[] {
  const cleaned = objective.replace(/\r\n/g, '\n').trim();
  if (!cleaned) return [];

  const rawLines = cleaned
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  const bulletOrNumberPattern =
    /^(?:[-*+]\s*(?:\[[ xX]\]\s*)?|\d+[.)、]\s*|[（(]\d+[)）]\s*)/;

  const listItems: string[] = [];
  for (const line of rawLines) {
    if (bulletOrNumberPattern.test(line)) {
      const stripped = line.replace(bulletOrNumberPattern, '').trim();
      if (stripped.length >= 2) {
        listItems.push(stripped.slice(0, 280));
      }
    }
  }

  let items = listItems;
  if (items.length === 0 && rawLines.length > 1) {
    const candidateLines = rawLines
      .filter((line) => !/^#{1,6}\s/.test(line) && line.length >= 3)
      .map((line) => line.slice(0, 280));
    if (candidateLines.length >= 2) {
      items = candidateLines;
    }
  }

  if (items.length === 0 && /[;；]/.test(cleaned)) {
    const clauses = cleaned
      .split(/[;；]+/)
      .map((part) => part.trim())
      .filter((part) => part.length >= 4)
      .map((part) => part.slice(0, 280));
    if (clauses.length >= 2) {
      items = clauses;
    }
  }

  if (items.length === 0) {
    items = [cleaned.replace(/\s+/g, ' ').slice(0, 280)];
  }

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
    if (deduped.length >= 12) break;
  }

  const nowIso = new Date().toISOString();
  return deduped.map((title, idx) => ({
    id: `ac-${idx + 1}`,
    title,
    passes: false,
    locked: true,
    updatedAt: nowIso,
  }));
}

export function createInitialGoalContract(input: CreateGoalContractInput): TaskGoalContract {
  const nowIso = new Date().toISOString();
  const objective = input.objective.trim().slice(0, 20_000);
  const explicitCriteria = Array.isArray(input.acceptanceCriteria)
    ? input.acceptanceCriteria
        .map((item, idx) => {
          const title = (item.title ?? '').trim().slice(0, 280);
          if (!title) return null;
          const evidence = typeof item.evidence === 'string' && item.evidence.trim() ? item.evidence.trim().slice(0, 500) : undefined;
          return {
            id: (item.id ?? '').trim() || `ac-${idx + 1}`,
            title,
            passes: Boolean(item.passes && evidence),
            ...(evidence ? { evidence } : {}),
            locked: item.locked !== false,
            updatedAt: nowIso,
          } satisfies GoalAcceptanceCriterion;
        })
        .filter((x): x is NonNullable<typeof x> => x !== null)
        .slice(0, 24)
    : [];

  const acceptanceCriteria =
    explicitCriteria.length > 0 ? explicitCriteria : extractDefaultAcceptanceCriteria(objective);

  const verifyCommand =
    typeof input.verifyCommand === 'string' && input.verifyCommand.trim()
      ? input.verifyCommand.trim().slice(0, 600)
      : null;

  const completionPromise =
    typeof input.completionPromise === 'string' && input.completionPromise.trim()
      ? input.completionPromise.trim().slice(0, 64)
      : 'GOAL_COMPLETE';

  return {
    version: 2,
    status: 'active',
    objective,
    acceptanceCriteria,
    verifyCommand,
    completionPromise,
    currentIteration: 1,
    maxIterations: clampMaxIterations(input.maxIterations, 15),
    autoRotateContext: input.autoRotateContext !== false,
    contextRotatePercent: clampRotatePercent(input.contextRotatePercent, 75),
    consecutiveNoProgress: 0,
    lastDiffFingerprint: null,
    lastVerifyFailureHash: null,
    lastDecisionReason: '目标模式已激活，等待本轮执行与验收',
    lastVerifiedAt: null,
    lastVerifyOk: null,
    lastVerifyOutput: null,
    history: [
      {
        round: 1,
        ts: nowIso,
        outcome: 'launched',
        reason: `启动目标模式（${acceptanceCriteria.length} 项验收标准${verifyCommand ? ` · 验证命令: ${verifyCommand}` : ''}）`,
      },
    ],
    createdAt: nowIso,
    updatedAt: nowIso,
    completedAt: null,
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Checks whether an assistant turn emitted an authentic Goal completion sentinel,
 * ignoring code blocks so quoting examples never prematurely terminates the goal.
 */
export function hasGoalCompletionSentinel(
  assistantTurnText: string,
  completionPromise = 'GOAL_COMPLETE',
): boolean {
  if (!assistantTurnText || !assistantTurnText.trim()) return false;
  // Strip fenced code blocks and inline code spans before scanning for completion sentinels
  const withoutFences = assistantTurnText
    .replace(/```[\s\S]*?```/g, '\n')
    .replace(/~~~[\s\S]*?~~~/g, '\n')
    .replace(/`[^`\n]+`/g, ' ');

  const promise = (completionPromise || 'GOAL_COMPLETE').trim();
  const escapedPromise = escapeRegExp(promise);

  if (new RegExp(`<!--\\s*${escapedPromise}\\s*-->`, 'i').test(withoutFences)) {
    return true;
  }
  if (/<!--\s*GOAL_COMPLETE\s*-->/i.test(withoutFences)) {
    return true;
  }
  if (new RegExp(`<promise>\\s*${escapedPromise}\\s*</promise>`, 'i').test(withoutFences)) {
    return true;
  }
  if (
    new RegExp(`^[ \\t]*\\[(?:${escapedPromise}|GOAL_COMPLETE|WATCHDOG_DONE)\\][ \\t]*$`, 'm').test(
      withoutFences,
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Enforces the Anthropic Test-Ratchet when merging agent-supplied updates from
 * `.agents/task/goal.json` or MCP `update_goal_progress`:
 * - Agent cannot delete locked/existing acceptance criteria.
 * - Agent cannot mutate objective, verifyCommand, maxIterations, or status directly.
 * - Flipping `passes` to `true` requires concrete non-empty `evidence` (>= 3 chars).
 * - Agent may append new granular sub-criteria (up to 24 total, marked `locked: false`).
 */
export function mergeAgentGoalJsonWithRatchet(
  authoritative: TaskGoalContract,
  candidate: unknown,
): {
  contract: TaskGoalContract;
  rejectedEmptyEvidenceIds: string[];
  newlyPassedCount: number;
} {
  const nowIso = new Date().toISOString();
  if (!candidate || typeof candidate !== 'object') {
    return { contract: authoritative, rejectedEmptyEvidenceIds: [], newlyPassedCount: 0 };
  }

  const candObj = candidate as Record<string, unknown>;
  const rawList = Array.isArray(candObj.acceptanceCriteria)
    ? candObj.acceptanceCriteria
    : Array.isArray(candObj.criteriaUpdates)
      ? candObj.criteriaUpdates
      : [];
  const rawNew = Array.isArray(candObj.newCriteria) ? candObj.newCriteria : [];

  const candById = new Map<string, Record<string, unknown>>();
  const extraItems: Array<Record<string, unknown>> = [];

  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (id) {
      candById.set(id, item);
    } else if (typeof item.title === 'string' && item.title.trim()) {
      extraItems.push(item);
    }
  }
  for (const entry of rawNew) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    if (typeof item.title === 'string' && item.title.trim()) {
      extraItems.push(item);
    }
  }

  const rejectedEmptyEvidenceIds: string[] = [];
  let newlyPassedCount = 0;

  const existingIds = new Set<string>();
  const nextCriteria: GoalAcceptanceCriterion[] = authoritative.acceptanceCriteria.map((ac) => {
    existingIds.add(ac.id);
    const upd = candById.get(ac.id);
    if (!upd) {
      return ac;
    }

    const rawEvidence =
      typeof upd.evidence === 'string' ? upd.evidence.trim().slice(0, 500) : undefined;
    const effectiveEvidence = rawEvidence || ac.evidence;
    const requestedPasses = typeof upd.passes === 'boolean' ? upd.passes : ac.passes;

    if (requestedPasses) {
      if (!effectiveEvidence || effectiveEvidence.trim().length < 3) {
        rejectedEmptyEvidenceIds.push(ac.id);
        return {
          ...ac,
          passes: false,
          updatedAt: nowIso,
        };
      }
      if (!ac.passes) {
        newlyPassedCount += 1;
      }
      return {
        ...ac,
        passes: true,
        evidence: effectiveEvidence,
        updatedAt: nowIso,
      };
    }

    return {
      ...ac,
      passes: false,
      ...(rawEvidence ? { evidence: rawEvidence } : {}),
      updatedAt: nowIso,
    };
  });

  // Also allow appended criteria from candById whose IDs weren't in authoritative + extraItems
  const existingTitles = new Set(nextCriteria.map((c) => c.title.toLowerCase()));
  let nextIdx = nextCriteria.length + 1;

  for (const [id, item] of candById.entries()) {
    if (existingIds.has(id) || nextCriteria.length >= 24) continue;
    const title = typeof item.title === 'string' ? item.title.trim().slice(0, 280) : '';
    if (!title || existingTitles.has(title.toLowerCase())) continue;
    existingTitles.add(title.toLowerCase());
    existingIds.add(id);
    const evidence =
      typeof item.evidence === 'string' && item.evidence.trim().length >= 3
        ? item.evidence.trim().slice(0, 500)
        : undefined;
    const passes = Boolean(item.passes && evidence);
    if (item.passes && !evidence) {
      rejectedEmptyEvidenceIds.push(id);
    } else if (passes) {
      newlyPassedCount += 1;
    }
    nextCriteria.push({
      id,
      title,
      passes,
      ...(evidence ? { evidence } : {}),
      locked: false,
      updatedAt: nowIso,
    });
  }

  for (const item of extraItems) {
    if (nextCriteria.length >= 24) break;
    const title = typeof item.title === 'string' ? item.title.trim().slice(0, 280) : '';
    if (!title || existingTitles.has(title.toLowerCase())) continue;
    while (existingIds.has(`ac-${nextIdx}`)) nextIdx += 1;
    const id = `ac-${nextIdx++}`;
    existingIds.add(id);
    existingTitles.add(title.toLowerCase());
    const evidence =
      typeof item.evidence === 'string' && item.evidence.trim().length >= 3
        ? item.evidence.trim().slice(0, 500)
        : undefined;
    const passes = Boolean(item.passes && evidence);
    if (item.passes && !evidence) {
      rejectedEmptyEvidenceIds.push(id);
    } else if (passes) {
      newlyPassedCount += 1;
    }
    nextCriteria.push({
      id,
      title,
      passes,
      ...(evidence ? { evidence } : {}),
      locked: false,
      updatedAt: nowIso,
    });
  }

  return {
    contract: {
      ...authoritative,
      acceptanceCriteria: nextCriteria,
      updatedAt: nowIso,
    },
    rejectedEmptyEvidenceIds,
    newlyPassedCount,
  };
}

function positiveNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
}

function nonNegNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

export function extractSessionContextPercent(
  payload: Record<string, unknown> | null | undefined,
  harness: string,
): { usedTokens: number; windowTokens: number; percent: number } | null {
  if (!payload || typeof payload !== 'object') return null;

  const defaultWindow = DEFAULT_CONTEXT_WINDOW[harness] ?? 200_000;
  const tokenUsage =
    payload.tokenUsage && typeof payload.tokenUsage === 'object'
      ? (payload.tokenUsage as Record<string, unknown>)
      : undefined;
  const tokenUsageLast =
    tokenUsage?.last && typeof tokenUsage.last === 'object'
      ? (tokenUsage.last as Record<string, unknown>)
      : undefined;
  const nestedUsage =
    payload.usage && typeof payload.usage === 'object'
      ? (payload.usage as Record<string, unknown>)
      : undefined;
  const acpUpdate =
    payload.update && typeof payload.update === 'object'
      ? (payload.update as Record<string, unknown>)
      : undefined;

  const explicitWindowTokens =
    positiveNum(payload.modelContextWindow) ??
    positiveNum(payload.model_context_window) ??
    positiveNum(tokenUsage?.modelContextWindow) ??
    positiveNum(tokenUsage?.model_context_window) ??
    positiveNum(payload.contextWindow) ??
    positiveNum(payload.context_window) ??
    positiveNum(nestedUsage?.contextWindow) ??
    positiveNum(nestedUsage?.context_window) ??
    positiveNum(acpUpdate?.size) ??
    positiveNum(payload.size);
  const windowTokens = explicitWindowTokens ?? defaultWindow;

  let usedTokens = 0;

  if (tokenUsageLast) {
    const direct =
      positiveNum(tokenUsageLast.totalTokens) ?? positiveNum(tokenUsageLast.total_tokens);
    if (direct) {
      usedTokens = direct;
    } else {
      usedTokens =
        nonNegNum(tokenUsageLast.inputTokens) +
        nonNegNum(tokenUsageLast.input_tokens) +
        nonNegNum(tokenUsageLast.cachedInputTokens) +
        nonNegNum(tokenUsageLast.cached_input_tokens) +
        nonNegNum(tokenUsageLast.outputTokens) +
        nonNegNum(tokenUsageLast.output_tokens);
    }
  }

  if (usedTokens <= 0) {
    const src = nestedUsage ?? payload;
    const claudeSum =
      nonNegNum(src.input_tokens) +
      nonNegNum(src.cache_creation_input_tokens) +
      nonNegNum(src.cache_read_input_tokens) +
      nonNegNum(src.output_tokens);
    const camelSum =
      nonNegNum(src.inputTokens) +
      nonNegNum(src.cacheCreationInputTokens) +
      nonNegNum(src.cacheReadInputTokens) +
      nonNegNum(src.cachedInputTokens) +
      nonNegNum(src.outputTokens);
    const directTotal = positiveNum(src.totalTokens) ?? positiveNum(src.total_tokens);

    if (claudeSum > 0) {
      usedTokens = claudeSum;
    } else if (directTotal) {
      usedTokens = directTotal;
    } else if (camelSum > 0) {
      usedTokens = camelSum;
    } else {
      const acpUsed = positiveNum(acpUpdate?.used) ?? positiveNum(payload.used);
      if (acpUsed) usedTokens = acpUsed;
    }
  }

  if (usedTokens <= 0) return null;

  const percent = Math.min(100, Math.round((usedTokens / windowTokens) * 100));
  return { usedTokens, windowTokens, percent };
}

export function buildGoalContractWireAppendix(
  goal: TaskGoalContract,
  opts: { hasWorktree: boolean },
): string {
  const passed = goal.acceptanceCriteria.filter((c) => c.passes).length;
  const total = goal.acceptanceCriteria.length;
  const checklistLines = goal.acceptanceCriteria.map((c) => {
    const safeTitle = neutralizeEmbeddedSlashCommands(c.title);
    const safeEvidence = c.evidence ? neutralizeEmbeddedSlashCommands(c.evidence) : '';
    return `- [${c.passes ? 'x' : ' '}] \`${c.id}\` ${safeTitle}${safeEvidence ? ` （证据：${safeEvidence}）` : ''}`;
  });

  const lines: string[] = [
    '',
    '---',
    `[GOAL_MODE_CONTRACT · 第 ${goal.currentIteration}/${goal.maxIterations} 轮 · 验收进度 ${passed}/${total}]`,
    `目标总纲：${neutralizeEmbeddedSlashCommands(goal.objective.slice(0, 1800))}`,
    '',
    '验收标准清单（禁止删除已有项；仅在具备客观验证证据时标记 passes: true）：',
    ...(checklistLines.length > 0 ? checklistLines : ['- [ ] `ac-1` 完成上述全部目标要求']),
  ];

  if (goal.verifyCommand?.trim()) {
    lines.push(
      '',
      `硬验证门禁命令：\`${goal.verifyCommand.trim()}\`（当你声明完成时，云端将在宿主机自动执行该命令并要求退出码为 0）。`,
    );
  }

  lines.push(
    '',
    '执行协议（严格遵守）：',
    '1. 持续自主推进并调用工具完成编码、调试与验证，严禁中途输出“已完成第一阶段，是否继续？”类过渡文本而提前结束回合。',
    opts.hasWorktree
      ? '2. 每完成并验证一项验收标准，请调用 `cc_agent` MCP 工具 `update_goal_progress`（或直接更新工作区 `.agents/task/goal.json` 中对应项的 `passes: true` 与具体 `evidence` 如文件路径、单测结果或命令退出码）。'
      : '2. 如当前环境提供 `cc_agent` MCP 工具 `update_goal_progress`，请在逐项完成验证后及时更新 `passes: true` 与 `evidence`。',
    `3. 仅当全部验收标准均已通过客观验证后，在最终回复末尾另起单独一行输出 \`<!-- ${goal.completionPromise} -->\`（未全部达成前严禁在正文中提及或拼出该标记）。`,
  );

  return lines.join('\n');
}

export function buildGoalContinuationPrompts(opts: {
  goal: TaskGoalContract;
  reasonCode: 'missing_sentinel' | 'unchecked_ac' | 'verify_failed';
  rejectedEmptyEvidenceIds?: string[];
  verifyExitCode?: number | null;
  verifyOutput?: string;
}): {
  visiblePrompt: string;
  wirePrompt: string;
  decisionSummary: string;
} {
  const { goal, reasonCode, rejectedEmptyEvidenceIds = [], verifyExitCode, verifyOutput } = opts;
  const unchecked = goal.acceptanceCriteria.filter((c) => !c.passes);
  const passed = goal.acceptanceCriteria.length - unchecked.length;
  const total = goal.acceptanceCriteria.length;

  let decisionSummary = '';
  let diagnosis = '';

  if (reasonCode === 'verify_failed') {
    const codeLabel = typeof verifyExitCode === 'number' ? `退出码 ${verifyExitCode}` : '执行失败';
    decisionSummary = `硬验证命令「${goal.verifyCommand ?? ''}」未通过（${codeLabel}），已自动打回修复`;
    const clippedOut = neutralizeEmbeddedSlashCommands((verifyOutput ?? '').trim().slice(-2400));
    diagnosis = [
      `你声明目标已完成，但宿主机确定性验证门禁 \`${goal.verifyCommand ?? ''}\` 失败（${codeLabel}），停机已被自动拦截。`,
      clippedOut ? `验证命令输出（尾部截断）：\n\`\`\`\n${clippedOut}\n\`\`\`` : '',
      '请立即定位并修复上述报错，确保验证命令本地运行退出码为 0 后，再更新证据并重新声明完成。',
    ]
      .filter(Boolean)
      .join('\n\n');
  } else if (reasonCode === 'unchecked_ac') {
    const missingList = unchecked.map((c) => `\`${c.id}\`: ${neutralizeEmbeddedSlashCommands(c.title)}`).join('；');
    const rejectedNote =
      rejectedEmptyEvidenceIds.length > 0
        ? `（其中 ${rejectedEmptyEvidenceIds.join(', ')} 因缺少客观 evidence 被 Ratchet 门禁驳回）`
        : '';
    decisionSummary = `尚有 ${unchecked.length}/${total} 项验收标准未附证据通过${rejectedNote}，已拦截完工并续跑`;
    diagnosis = [
      `你输出了完成标记，但目标契约中仍有 ${unchecked.length} 项验收标准未标记为通过（passes: true）${rejectedNote}：`,
      unchecked.map((c) => `- [ ] \`${c.id}\`: ${neutralizeEmbeddedSlashCommands(c.title)}`).join('\n'),
      '请逐项完成剩余工作并运行真实验证，通过 `update_goal_progress` 或更新 `.agents/task/goal.json` 为每项补充具体 `evidence` 后，再重新输出完成标记。',
    ].join('\n\n');
    if (!missingList && rejectedEmptyEvidenceIds.length > 0) {
      decisionSummary = `验收项 ${rejectedEmptyEvidenceIds.join(', ')} 缺少客观证据被驳回，已拦截完工并续跑`;
    }
  } else {
    decisionSummary = `本轮未达成完工条件（当前验收 ${passed}/${total}），0 延迟自动续跑第 ${goal.currentIteration}/${goal.maxIterations} 轮`;
    diagnosis = [
      `上一轮在未输出完成标记的情况下提前结束回合（当前验收进度 ${passed}/${total}）。`,
      unchecked.length > 0
        ? `请立即继续推进以下未完成验收项：\n${unchecked.map((c) => `- [ ] \`${c.id}\`: ${neutralizeEmbeddedSlashCommands(c.title)}`).join('\n')}`
        : '请核验全部交付物、运行测试/构建确认无遗漏，并通过工具确认所有证据完整后再输出完成标记。',
    ].join('\n\n');
  }

  const visiblePrompt = `[GOAL_CONTINUE · 第 ${goal.currentIteration}/${goal.maxIterations} 轮] ${decisionSummary}`;
  const wirePrompt = [
    visiblePrompt,
    '',
    diagnosis,
    buildGoalContractWireAppendix(goal, { hasWorktree: true }),
  ].join('\n');

  return { visiblePrompt, wirePrompt, decisionSummary };
}
