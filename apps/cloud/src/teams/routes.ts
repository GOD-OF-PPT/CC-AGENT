import crypto from 'node:crypto';
import { HARNESS_KINDS, PERMISSION_LEVELS, type HarnessKind, type PermissionLevel } from '@cc-agent/protocol';
import { desc, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/service.js';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp } from '../auth/session.js';
import { isDroidCoreModel } from '../channels/factorySubscription.js';
import { clampEffortForModel } from '../context/preflight.js';
import type { AppDb } from '../db/index.js';
import { hosts, modelCatalogs, modelChannels, quotaStates, tasks, teamTemplates, type TeamTemplateRow } from '../db/schema.js';
import { sanitizePgValue } from '../lib/pgSafeJson.js';
import { deserializeCatalog } from '../models/routes.js';

export const STANDARD_ROLES = [
  'orchestrator',
  'designer',
  'implementer',
  'reviewer',
  'supervisor',
] as const;

export type StandardRole = (typeof STANDARD_ROLES)[number];

export interface RoleFallbackTarget {
  hostId?: string | null;
  harness: HarnessKind;
  channelId?: string | null;
  model: string;
  effort?: string;
}

export interface RoleBinding {
  role: StandardRole;
  label: string;
  hostId?: string | null;
  harness: HarnessKind;
  channelId?: string | null;
  model: string;
  effort: string;
  permissionLevel: PermissionLevel;
  fallbacks: RoleFallbackTarget[];
}

export interface ResolvedRoleExecutor {
  role: StandardRole;
  harness: HarnessKind;
  channelId: string | null;
  model: string;
  effort: string;
  permissionLevel: PermissionLevel;
  usedFallback: boolean;
  via: string;
}

export interface OrchestratorWorkflowBlueprint {
  id?: string;
  name: string;
  steps?: Array<{ name: string; role?: string }>;
}

export function dedupeRoleBindings<T extends { role: string }>(rawRoles: readonly T[]): {
  roles: T[];
  duplicateRoles: StandardRole[];
} {
  const byRole = new Map<StandardRole, T>();
  const duplicateSet = new Set<StandardRole>();
  for (const binding of rawRoles) {
    if (!binding || typeof binding.role !== 'string') continue;
    if (!STANDARD_ROLES.includes(binding.role as StandardRole)) continue;
    const role = binding.role as StandardRole;
    if (byRole.has(role)) duplicateSet.add(role);
    // Last binding wins, matching the Web workflow studio Map semantics.
    byRole.set(role, binding);
  }
  return {
    roles: Array.from(byRole.values()),
    duplicateRoles: Array.from(duplicateSet),
  };
}

function findDuplicateRoleNames(roles: readonly { role: string }[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const binding of roles) {
    if (!binding?.role) continue;
    if (seen.has(binding.role)) duplicates.add(binding.role);
    seen.add(binding.role);
  }
  return Array.from(duplicates);
}

export async function buildTeamOrchestratorInitialPrompt(
  teamService: TeamService | null | undefined,
  task: { id: string; teamTemplateId?: string | null },
  userPrompt: string,
  workflowBlueprint?: OrchestratorWorkflowBlueprint | null,
): Promise<string> {
  const tpl = teamService ? await teamService.getTemplate(task.teamTemplateId).catch(() => null) : null;
  const rosterLines = Array.isArray(tpl?.rolesJson)
    ? dedupeRoleBindings(
        tpl.rolesJson as Array<{
          role: StandardRole;
          label?: string;
          harness: HarnessKind;
          channelId?: string | null;
          model: string;
          effort: string;
          permissionLevel: PermissionLevel;
          fallbacks: RoleFallbackTarget[];
        }>,
      ).roles
        .map(
          (r) =>
            `- ${r.role}${r.label ? ` (${r.label})` : ''}: ${r.harness}/${r.model}${r.channelId ? ` [channel:${r.channelId}]` : ''}`,
        )
        .join('\n')
    : '';
  const bpLine = workflowBlueprint?.name
    ? `参考工序蓝图：${workflowBlueprint.name}${
        workflowBlueprint.steps && workflowBlueprint.steps.length > 0
          ? `（${workflowBlueprint.steps.map((s) => `${s.name}${s.role ? `[${s.role}]` : ''}`).join(' → ')}）`
          : ''
      } —— 请先与用户充分沟通澄清需求边界，再按需调用 \`submit_plan\` 提交计划或调用 \`dispatch\` 按角色推进。`
    : '';
  return [
    `[TEAM_ORCHESTRATOR] 你正在以「编排者 (orchestrator)」身份统筹任务 ${task.id}（团队模板：${tpl?.name ?? task.teamTemplateId ?? '默认编码团队'}）。`,
    '当前会话已自动注入 `cc_agent` MCP 编排工具（如当前 CLI 启用了延迟工具加载，请先通过 `ToolSearch` 搜索 `cc_agent` 或 `submit_plan`）：',
    '- `list_agents`：查看宿主机所有可用官方订阅、多账号/自定义渠道、各订阅下的真实模型目录与实时额度',
    '- `submit_plan`：提交多步骤拆解计划（含 role 与 dependsOn）供用户确认后自动派发',
    '- `dispatch` / `create_task` / `wait_result`：按角色或指定任意订阅模型（`harness` / `channelId` / `model`）新开子任务或独立会话并追踪进度',
    '- `get_diff` / `get_artifact` / `ask_human`：检查子任务代码 Diff、读写 `.agents/task/` 产物或向用户发起确认',
    '- `create_schedule` / `list_schedules` / `delete_schedule`：注册云端全局持久化定时器（周期 Cron、单次延时 `delaySeconds`、或 24h+ 防停守护 `watchdog_task`；跨回合与进程回收持续生效，切勿使用随子进程销毁的内存 timer）',
    rosterLines ? `当前团队角色映射：\n${rosterLines}` : '',
    bpLine,
    '',
    '请先分析需求，复杂多角色任务优先调用 `submit_plan` 提交拆解计划并等待确认；简单任务可直接推进。',
    '',
    '## 用户任务目标',
    userPrompt.trim(),
  ]
    .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
    .join('\n');
}

export const DEFAULT_CODING_TEAM_ID = 'tpl_default_coding_team';

// PostgreSQL btrim defaults to ASCII spaces. Match String.prototype.trim() in getTemplate.
const TEMPLATE_REF_WHITESPACE =
  ' \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a' +
  '\u2028\u2029\u202f\u205f\u3000\ufeff';

export class TeamTemplateNotFoundError extends Error {
  constructor(templateId: string) {
    super(`TEAM_TEMPLATE_NOT_FOUND: ${templateId}`);
  }
}

export const DEFAULT_CODING_TEAM_ROLES: RoleBinding[] = [
  {
    role: 'orchestrator',
    label: '编排者',
    harness: 'claude',
    model: 'claude-opus-4-6',
    effort: 'high',
    permissionLevel: 'auto_in_worktree',
    fallbacks: [
      { harness: 'droid', model: 'claude-opus-5-5', effort: 'high' },
      { harness: 'codex', model: 'gpt-5.4', effort: 'high' },
    ],
  },
  {
    role: 'designer',
    label: '设计者',
    harness: 'codex',
    model: 'gpt-5.4',
    effort: 'medium',
    permissionLevel: 'auto_in_worktree',
    fallbacks: [{ harness: 'antigravity', model: 'gemini4-carbon', effort: 'high' }],
  },
  {
    role: 'implementer',
    label: '实施者',
    harness: 'antigravity',
    model: 'gemini4-carbon',
    effort: 'high',
    permissionLevel: 'auto_in_worktree',
    fallbacks: [
      { harness: 'codex', model: 'gpt-5.4', effort: 'high' },
      { harness: 'droid', model: 'claude-opus-5-5', effort: 'high' },
    ],
  },
  {
    role: 'reviewer',
    label: '审查者',
    harness: 'claude',
    model: 'claude-opus-4-6',
    effort: 'high',
    permissionLevel: 'read_only',
    fallbacks: [
      { harness: 'droid', model: 'claude-opus-5-5', effort: 'high' },
      { harness: 'codex', model: 'gpt-5.4', effort: 'high' },
    ],
  },
  {
    role: 'supervisor',
    label: '监督者',
    harness: 'claude',
    model: 'claude-opus-4-6',
    effort: 'medium',
    permissionLevel: 'read_only',
    fallbacks: [
      { harness: 'droid', model: 'claude-opus-5-5', effort: 'medium' },
      { harness: 'codex', model: 'gpt-5.4', effort: 'medium' },
    ],
  },
];

export type FallbackResolverFn = (
  hostId: string,
  currentHarness: string,
  currentModel: string,
  currentChannelId?: string | null,
) => Promise<{ harness: HarnessKind; channelId?: string | null; model: string; effort: string; via: string } | null>;

const roleFallbackSchema = z.object({
  hostId: z.string().max(80).nullable().optional(),
  harness: z.enum(HARNESS_KINDS),
  channelId: z.string().max(80).nullable().optional(),
  model: z.string().min(1).max(120),
  effort: z.string().max(40).optional(),
});

const roleBindingSchema = z.object({
  role: z.enum(STANDARD_ROLES),
  label: z.string().min(1).max(40),
  hostId: z.string().max(80).nullable().optional(),
  harness: z.enum(HARNESS_KINDS),
  channelId: z.string().max(80).nullable().optional(),
  model: z.string().min(1).max(120),
  effort: z.string().max(40).default('high'),
  permissionLevel: z.enum(PERMISSION_LEVELS).default('auto_in_worktree'),
  fallbacks: z.array(roleFallbackSchema).default([]),
});

const createTeamTemplateSchema = z.object({
  slug: z
    .string()
    .min(2)
    .max(80)
    .regex(/^[a-z0-9-]+$/),
  name: z.string().min(1).max(120),
  description: z.string().max(1000).default(''),
  roles: z.array(roleBindingSchema).min(1).max(10),
});

const updateTeamTemplateSchema = z.object({
  expectedUpdatedAt: z.string().datetime().optional(),
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(1000).optional(),
  roles: z.array(roleBindingSchema).min(1).max(10).optional(),
});

export interface LiveCatalogEntry {
  id: string;
  isDefault?: boolean;
  efforts?: string[];
  defaultEffort?: string;
}

export function isHarnessInstalledOnHost(clisJson: unknown, harness: string): boolean {
  if (!Array.isArray(clisJson) || clisJson.length === 0) return true;
  const entry = clisJson.find(
    (c) =>
      c &&
      typeof c === 'object' &&
      String((c as { kind?: unknown }).kind ?? '').toLowerCase() === harness.toLowerCase(),
  ) as { installed?: unknown } | undefined;
  if (!entry) return true;
  return entry.installed !== false;
}

function isQuotaRowStillExhausted(row: { status: string; resetAt?: Date | string | null }): boolean {
  if (row.status !== 'exhausted') return false;
  if (row.resetAt) {
    const ts = row.resetAt instanceof Date ? row.resetAt.getTime() : Date.parse(String(row.resetAt));
    if (Number.isFinite(ts) && ts <= Date.now()) {
      return false;
    }
  }
  return true;
}

function isIsoFutureOrUnknown(iso?: string | null): boolean {
  if (!iso || !iso.trim()) return true;
  const ts = Date.parse(iso);
  return !Number.isFinite(ts) || ts > Date.now();
}

/**
 * Maps a requested model against the host's live `model_catalogs` snapshot for built-in CLIs.
 * If the requested model (e.g. a legacy placeholder like `gpt-6.2-sol`) is not present in the
 * host's live catalog, substitutes the catalog's default model so workflows/teams run cleanly
 * on real machines while preserving exact mock/live matches.
 */
export async function resolveLiveHarnessModel(
  db: AppDb,
  hostId: string,
  harness: HarnessKind,
  requestedModel: string,
  requestedEffort: string,
): Promise<{ model: string; effort: string }> {
  const reqM = (requestedModel ?? '').trim();
  const reqE = (requestedEffort ?? '').trim() || 'high';
  if (harness === 'pty') return { model: reqM, effort: reqE };

  const catalogs = await db
    .select()
    .from(modelCatalogs)
    .where(eq(modelCatalogs.harness, harness));
  const row = catalogs.find((c) => c.hostId === hostId);
  let rawItems: unknown[] = [];
  if (row && Array.isArray(row.modelsJson)) {
    const parsedRow = deserializeCatalog(row.hostId, row.harness, row.modelsJson, row.updatedAt);
    if (parsedRow.source !== 'cross_host_cache') {
      rawItems = row.modelsJson;
    }
  }
  const parseEntries = (items: unknown[]): LiveCatalogEntry[] =>
    items.filter(
      (m): m is LiveCatalogEntry =>
        Boolean(m) &&
        typeof m === 'object' &&
        typeof (m as { id?: unknown }).id === 'string' &&
        ((m as { id: string }).id).trim() !== '',
    );
  const liveModels = parseEntries(rawItems);
  if (liveModels.length === 0) {
    return { model: reqM, effort: reqE };
  }

  const normReq = reqM.toLowerCase();
  const normEff = reqE.toLowerCase();
  const AGY_EFFORT_SUFFIX_RE = /-(xhigh|high|medium|low|max)$/;
  const agyRequestedSuffix = harness === 'antigravity' ? normReq.match(AGY_EFFORT_SUFFIX_RE) : null;

  let matchedLive: LiveCatalogEntry | undefined = liveModels.find(
    (m) => m.id.trim().toLowerCase() === normReq,
  );

  // Antigravity effort-suffixed IDs (`gemini4-carbon` -> `gemini-4-carbon-high`,
  // `gemini-4-neon` + `high`/`xhigh` -> `gemini-4-neon-high`/`gemini-4-neon-xhigh`,
  // or legacy suffixed `gemini-4-neon-xhigh` -> modern base `gemini-4-neon`).
  if (!matchedLive && reqM && harness === 'antigravity') {
    const compactReq = normReq.replace(/-/g, '');
    const strippedReq = normReq.replace(AGY_EFFORT_SUFFIX_RE, '');
    const compactStripped = strippedReq.replace(/-/g, '');
    const preferredEff = agyRequestedSuffix?.[1] || normEff;

    // 1) Exact compact match (e.g. `gemini4-carbon` -> `gemini-4-carbon`)
    matchedLive = liveModels.find(
      (m) => m.id.trim().toLowerCase().replace(/-/g, '') === compactReq,
    );

    // 2) Prefer effort-suffixed live ID matching requested effort (e.g. `gemini-4-neon` + `high` -> `gemini-4-neon-high`)
    if (!matchedLive && preferredEff) {
      matchedLive = liveModels.find((m) => {
        const compactLive = m.id.trim().toLowerCase().replace(/-/g, '');
        return (
          compactLive === `${compactReq}${preferredEff}` ||
          compactLive === `${compactStripped}${preferredEff}`
        );
      });
    }

    // 3) Reverse direction: suffixed request (`gemini-4-neon-xhigh`) -> modern base live model (`gemini-4-neon`)
    if (!matchedLive && compactStripped !== compactReq) {
      matchedLive = liveModels.find(
        (m) => m.id.trim().toLowerCase().replace(/-/g, '') === compactStripped,
      );
    }

    // 4) Fallback to any effort-suffixed live ID of the exact same Antigravity model family
    if (!matchedLive) {
      matchedLive = liveModels.find((m) => {
        const liveBase = m.id
          .trim()
          .toLowerCase()
          .replace(AGY_EFFORT_SUFFIX_RE, '')
          .replace(/-/g, '');
        return liveBase === compactReq || liveBase === compactStripped;
      });
    }
  }

  if (reqM && matchedLive) {
    const effectiveReqEffort = agyRequestedSuffix?.[1] || reqE;
    return {
      model: matchedLive.id.trim(),
      effort: clampEffortForModel(effectiveReqEffort, matchedLive.efforts, matchedLive.defaultEffort),
    };
  }
  // For Factory Droid, if a peer host discovered the exact dated snapshot ID (e.g.
  // `deepseek-v4.1-flash-1214`), preserve the user's explicit model ID verbatim.
  if (reqM && harness === 'droid') {
    for (const peer of catalogs) {
      if (peer.hostId === hostId) continue;
      const peerMatch = parseEntries(Array.isArray(peer.modelsJson) ? peer.modelsJson : []).find(
        (m) => m.id.trim().toLowerCase() === normReq,
      );
      if (peerMatch) {
        return {
          model: peerMatch.id.trim(),
          effort: clampEffortForModel(reqE, peerMatch.efforts, peerMatch.defaultEffort),
        };
      }
    }
  }
  // Claude CLI always accepts its canonical aliases (`opus`, `sonnet`, `haiku`)
  if (harness === 'claude' && ['opus', 'sonnet', 'haiku'].includes(normReq)) {
    const aliasHint = liveModels.find((m) => m.id.toLowerCase().includes(normReq));
    return {
      model: reqM,
      effort: clampEffortForModel(reqE, aliasHint?.efforts, aliasHint?.defaultEffort),
    };
  }

  const metaEntry = rawItems.find(
    (m): m is { __catalogMeta?: { defaultModel?: string; defaultEffort?: string } } =>
      Boolean(m) && typeof m === 'object' && '__catalogMeta' in (m as Record<string, unknown>),
  );
  const metaDefault = metaEntry?.__catalogMeta?.defaultModel?.trim();
  const def =
    (metaDefault ? liveModels.find((m) => m.id.trim().toLowerCase() === metaDefault.toLowerCase()) : undefined) ??
    liveModels.find((m) => m.isDefault) ??
    liveModels[0];
  return {
    model: def.id.trim(),
    effort: clampEffortForModel(
      reqE || def.defaultEffort || metaEntry?.__catalogMeta?.defaultEffort || 'high',
      def.efforts,
      def.defaultEffort || metaEntry?.__catalogMeta?.defaultEffort,
    ),
  };
}

export function formatTeamTemplate(row: TeamTemplateRow) {
  const { roles, duplicateRoles } = dedupeRoleBindings((row.rolesJson ?? []) as RoleBinding[]);
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    roles,
    ...(duplicateRoles.length > 0 ? { duplicateRoles } : {}),
    isDefault: row.isDefault,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt),
  };
}

export class TeamService {
  private readonly db: AppDb;
  private fallbackResolver: FallbackResolverFn | null = null;

  constructor(db: AppDb) {
    this.db = db;
  }

  setFallbackResolver(fn: FallbackResolverFn): void {
    this.fallbackResolver = fn;
  }

  async seedDefaults(): Promise<void> {
    await this.db
      .insert(teamTemplates)
      .values({
        id: DEFAULT_CODING_TEAM_ID,
        slug: 'default-coding-team',
        name: '默认编码团队',
        description:
          '5 标准角色协同团队：编排者(Claude Opus)、设计者(Codex GPT Image)、实施者(Antigravity gemini4-carbon)、审查者(Claude 独立会话)、监督者(Claude 独立只读会话)。',
        rolesJson: DEFAULT_CODING_TEAM_ROLES,
        isDefault: true,
      })
      .onConflictDoNothing({ target: teamTemplates.slug });
  }

  async listTemplates(): Promise<TeamTemplateRow[]> {
    return this.db.select().from(teamTemplates).orderBy(desc(teamTemplates.isDefault), desc(teamTemplates.createdAt));
  }

  async getTemplate(templateId?: string | null): Promise<TeamTemplateRow | null> {
    const ref = templateId?.trim() || DEFAULT_CODING_TEAM_ID;
    const [found] = await this.db
      .select()
      .from(teamTemplates)
      .where(eq(teamTemplates.id, ref))
      .limit(1);
    if (found || ref === DEFAULT_CODING_TEAM_ID) return found ?? null;
    const [bySlug] = await this.db.select().from(teamTemplates).where(eq(teamTemplates.slug, ref)).limit(1);
    return bySlug ?? null;
  }

  /**
   * Resolves concrete executor (harness/model/effort/permissionLevel) for a standard role
   * against the team template and live host quota state (FR-ROLE-03).
   */
  async resolveRoleExecutor(
    hostId: string,
    teamTemplateId: string | null | undefined,
    roleInput: string,
  ): Promise<ResolvedRoleExecutor> {
    const tpl = await this.getTemplate(teamTemplateId);
    if (!tpl && teamTemplateId?.trim()) throw new TeamTemplateNotFoundError(teamTemplateId);
    return this.resolveTemplateRole(hostId, tpl, roleInput);
  }

  async resolveTemplateRole(
    hostId: string,
    tpl: TeamTemplateRow | null,
    roleInput: string,
  ): Promise<ResolvedRoleExecutor> {
    const role = (STANDARD_ROLES.includes(roleInput as StandardRole)
      ? roleInput
      : 'implementer') as StandardRole;

    const bindings = dedupeRoleBindings((tpl?.rolesJson ?? DEFAULT_CODING_TEAM_ROLES) as RoleBinding[]).roles;
    const binding =
      bindings.find((r) => r.role === role) ??
      DEFAULT_CODING_TEAM_ROLES.find((r) => r.role === role) ??
      DEFAULT_CODING_TEAM_ROLES[2];

    const [quotas, [hostRow], allChannels, catalogRows] = await Promise.all([
      this.db.select().from(quotaStates).where(eq(quotaStates.hostId, hostId)),
      this.db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1),
      this.db.select().from(modelChannels),
      this.db.select().from(modelCatalogs).where(eq(modelCatalogs.hostId, hostId)),
    ]);
    const channelsById = new Map(allChannels.map((c) => [c.id, c]));
    const hostClis = Array.isArray(hostRow?.clisJson) ? hostRow.clisJson : [];
    const isHostCredentialMissing = (harness: string) => {
      if (hostClis.length === 0) return false;
      const entry = hostClis.find(
        (c) =>
          c &&
          typeof c === 'object' &&
          String((c as { kind?: unknown }).kind ?? '').toLowerCase() === harness.toLowerCase(),
      ) as { installed?: unknown; credentialPresent?: unknown } | undefined;
      if (!entry) return false;
      return entry.installed === false || entry.credentialPresent === false;
    };
    const isNativeCatalogUnavailable = (harness: string) => {
      const row = catalogRows.find((r) => r.harness.toLowerCase() === harness.toLowerCase());
      if (!row) return false;
      const cat = deserializeCatalog(
        row.hostId,
        row.harness,
        Array.isArray(row.modelsJson) ? row.modelsJson : [],
        row.updatedAt,
      );
      return cat.installed === false || cat.authenticated === false || cat.source === 'cross_host_cache';
    };
    const isUnavailable = (harness: string, channelId?: string | null, candidateModel?: string) => {
      const cid = channelId?.trim() ? channelId.trim() : null;
      if (cid) {
        const ch = channelsById.get(cid);
        if (!ch || !ch.enabled) return true;
        if (!isHarnessInstalledOnHost(hostRow?.clisJson, ch.carrierHarness)) return true;
        const qRows = quotas.filter((q) => q.modelKey === `channel:${cid}`);
        if (ch.wireProtocol === 'factory_subscription') {
          const qRow = qRows[0];
          const fp = (qRow?.detailJson as Record<string, unknown> | null | undefined)?.factoryPools as
            | {
                standard?: { exhausted?: boolean; primaryResetAt?: string | null; resetAt?: string | null };
                core?: { exhausted?: boolean; primaryResetAt?: string | null; resetAt?: string | null };
              }
            | undefined;
          if (fp?.standard && fp?.core) {
            const isCore = isDroidCoreModel(candidateModel);
            const pool = isCore ? fp.core : fp.standard;
            return Boolean(pool.exhausted && isIsoFutureOrUnknown(pool.primaryResetAt ?? pool.resetAt));
          }
          return Boolean(qRow && isQuotaRowStillExhausted(qRow));
        }
        return qRows.some((q) => isQuotaRowStillExhausted(q));
      }
      if (!isHarnessInstalledOnHost(hostRow?.clisJson, harness)) return true;
      if (isHostCredentialMissing(harness) || isNativeCatalogUnavailable(harness)) return true;
      const harnessRows = quotas.filter(
        (q) => q.harness === harness && !q.modelKey.startsWith('channel:'),
      );
      if (harnessRows.length === 0) return false;
      if (harness === 'antigravity') {
        const lowModel = (candidateModel ?? '').toLowerCase();
        const targetPool =
          lowModel.includes('claude') || lowModel.includes('gpt')
            ? 'claude-gpt-models'
            : lowModel.includes('gemini')
              ? 'gemini-models'
              : '';
        if (targetPool) {
          const poolRow = harnessRows.find((q) => q.modelKey === targetPool);
          if (poolRow) return isQuotaRowStillExhausted(poolRow);
          const siblingPool = targetPool === 'gemini-models' ? 'claude-gpt-models' : 'gemini-models';
          return harnessRows
            .filter((q) => q.modelKey !== siblingPool)
            .some((q) => isQuotaRowStillExhausted(q));
        }
        const hasBothPools =
          harnessRows.some((q) => q.modelKey === 'gemini-models') &&
          harnessRows.some((q) => q.modelKey === 'claude-gpt-models');
        if (hasBothPools) {
          return harnessRows.every((q) => isQuotaRowStillExhausted(q));
        }
        return harnessRows
          .filter((q) => q.modelKey !== 'gemini-models' && q.modelKey !== 'claude-gpt-models')
          .some((q) => isQuotaRowStillExhausted(q));
      }
      if (harness === 'droid') {
        const isCore = isDroidCoreModel(candidateModel);
        const targetPool = isCore ? 'core-models' : 'standard-models';
        const poolRow = harnessRows.find((q) => q.modelKey === targetPool);
        if (poolRow) return isQuotaRowStillExhausted(poolRow);
        const siblingPool = isCore ? 'standard-models' : 'core-models';
        return harnessRows
          .filter((q) => q.modelKey !== siblingPool)
          .some((q) => isQuotaRowStillExhausted(q));
      }
      return harnessRows.some((q) => isQuotaRowStillExhausted(q));
    };

    const finalize = async (
      harness: HarnessKind,
      channelId: string | null,
      model: string,
      effort: string,
      usedFallback: boolean,
      via: string,
    ): Promise<ResolvedRoleExecutor> => {
      const cleanCid = channelId?.trim() ? channelId.trim() : null;
      const effectiveHarness = cleanCid
        ? ((channelsById.get(cleanCid)?.carrierHarness as HarnessKind | undefined) ?? harness)
        : harness;
      if (cleanCid) {
        return {
          role,
          harness: effectiveHarness,
          channelId: cleanCid,
          model,
          effort: effort || 'high',
          permissionLevel: defaultPerm,
          usedFallback,
          via,
        };
      }
      const live = await resolveLiveHarnessModel(this.db, hostId, effectiveHarness, model, effort || 'high');
      return {
        role,
        harness: effectiveHarness,
        channelId: null,
        model: live.model,
        effort: live.effort,
        permissionLevel: defaultPerm,
        usedFallback,
        via,
      };
    };

    // Enforce independent read_only permission on supervisor & reviewer by default (FR-ROLE-05)
    const defaultPerm: PermissionLevel =
      binding.permissionLevel ?? (role === 'supervisor' || role === 'reviewer' ? 'read_only' : 'auto_in_worktree');

    if (!isUnavailable(binding.harness, binding.channelId, binding.model)) {
      return finalize(
        binding.harness,
        binding.channelId ?? null,
        binding.model,
        binding.effort || 'high',
        false,
        `role:${role}:primary`,
      );
    }

    for (const fb of binding.fallbacks ?? []) {
      if (!isUnavailable(fb.harness, fb.channelId, fb.model)) {
        return finalize(
          fb.harness,
          fb.channelId ?? null,
          fb.model,
          fb.effort || binding.effort || 'high',
          true,
          `role:${role}:fallback`,
        );
      }
    }

    if (this.fallbackResolver) {
      const globalFb = await this.fallbackResolver(
        hostId,
        binding.harness,
        binding.model,
        binding.channelId ?? null,
      );
      if (globalFb) {
        return finalize(
          globalFb.harness,
          globalFb.channelId ?? null,
          globalFb.model,
          globalFb.effort || binding.effort || 'high',
          true,
          globalFb.via,
        );
      }
    }

    // All candidates exhausted — return primary so caller can report or queue transparently
    return finalize(
      binding.harness,
      binding.channelId ?? null,
      binding.model,
      binding.effort || 'high',
      false,
      `role:${role}:primary_exhausted`,
    );
  }
}

export function createTeamRoutes(db: AppDb, teamService: TeamService): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  router.get('/', async (c) => {
    const rows = await teamService.listTemplates();
    return c.json({ items: rows.map(formatTeamTemplate) });
  });

  router.post('/', async (c) => {
    const auth = c.get('auth');
    const parsed = createTeamTemplateSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid team template payload', details: parsed.error.flatten() }, 400);
    }
    const duplicateRoles = findDuplicateRoleNames(parsed.data.roles);
    if (duplicateRoles.length > 0) {
      return c.json(
        {
          error: `TEAM_TEMPLATE_DUPLICATE_ROLE: duplicate roles / 重复角色: ${duplicateRoles.join(', ')}`,
          code: 'TEAM_TEMPLATE_DUPLICATE_ROLE',
          duplicates: duplicateRoles,
        },
        400,
      );
    }

    const id = `tpl_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const now = new Date();
    try {
      await db.insert(teamTemplates).values({
        id,
        slug: parsed.data.slug,
        name: parsed.data.name,
        description: parsed.data.description,
        rolesJson: parsed.data.roles,
        isDefault: false,
        createdAt: now,
        updatedAt: now,
      });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 409);
    }

    await recordAudit(db, {
      actor: auth.user.username,
      action: 'team_template.created',
      targetType: 'team_template',
      targetId: id,
      detail: { slug: parsed.data.slug, name: parsed.data.name },
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });

    const [row] = await db.select().from(teamTemplates).where(eq(teamTemplates.id, id)).limit(1);
    return c.json(formatTeamTemplate(row), 201);
  });

  router.put('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = updateTeamTemplateSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid team template update', details: parsed.error.flatten() }, 400);
    }

    const { expectedUpdatedAt, name, description, roles } = parsed.data;
    if (roles) {
      const duplicateRoles = findDuplicateRoleNames(roles);
      if (duplicateRoles.length > 0) {
        return c.json(
          {
            error: `TEAM_TEMPLATE_DUPLICATE_ROLE: duplicate roles / 重复角色: ${duplicateRoles.join(', ')}`,
            code: 'TEAM_TEMPLATE_DUPLICATE_ROLE',
            duplicates: duplicateRoles,
          },
          400,
        );
      }
    }
    return db.transaction(async (tx) => {
      const [existing] = await tx.select().from(teamTemplates).where(eq(teamTemplates.id, id)).for('update');
      if (!existing) return c.json({ error: 'Team template not found' }, 404);
      const latest = formatTeamTemplate(existing);
      if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== latest.updatedAt) {
        return c.json({ error: 'TEAM_TEMPLATE_VERSION_CONFLICT', latest }, 409);
      }
      const existingDedup = dedupeRoleBindings((existing.rolesJson ?? []) as RoleBinding[]);
      const rolesToStore = roles ?? (existingDedup.duplicateRoles.length > 0 ? existingDedup.roles : undefined);

      const [updated] = await tx.update(teamTemplates)
        .set({
          name,
          description,
          rolesJson: rolesToStore,
          updatedAt: new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1)),
        })
        .where(eq(teamTemplates.id, id))
        .returning();
      await recordAudit(tx, {
        actor: auth.user.username,
        action: 'team_template.updated',
        targetType: 'team_template',
        targetId: id,
        detail: { name, rolesCount: rolesToStore?.length ?? existingDedup.roles.length },
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(formatTeamTemplate(updated));
    });
  });

  router.delete('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    return db.transaction(async (tx) => {
      const [existing] = await tx.select().from(teamTemplates).where(eq(teamTemplates.id, id)).for('update');
      if (!existing) return c.json({ error: 'Team template not found' }, 404);
      if (existing.isDefault) return c.json({ error: 'Default team template cannot be deleted' }, 400);

      const normalizedRef = sql<string>`btrim(${tasks.teamTemplateId}, ${TEMPLATE_REF_WHITESPACE})`;
      const references = await tx
        .select({
          id: tasks.id,
          status: tasks.status,
          lifecycleState: tasks.lifecycleState,
          archivedAt: tasks.archivedAt,
        })
        .from(tasks)
        .where(inArray(normalizedRef, [id, existing.slug]))
        .for('update');
      const activeTaskIds = references
        .filter((task) =>
          !task.archivedAt &&
          task.lifecycleState !== 'settled' &&
          task.status !== 'completed' &&
          task.status !== 'cancelled',
        )
        .map((task) => task.id);
      if (activeTaskIds.length) {
        return c.json({ error: 'TEAM_TEMPLATE_IN_USE', activeTaskCount: activeTaskIds.length, activeTaskIds }, 409);
      }

      if (references.length) {
        const archive = sanitizePgValue({ archivedTeamTemplate: { id, slug: existing.slug, name: existing.name } });
        await tx
          .update(tasks)
          .set({
            teamTemplateId: null,
            sourceRefJson: sql`${tasks.sourceRefJson} || ${JSON.stringify(archive)}::jsonb`,
            updatedAt: new Date(),
          })
          .where(inArray(tasks.id, references.map((task) => task.id)));
      }
      await tx.delete(teamTemplates).where(eq(teamTemplates.id, id));
      await recordAudit(tx, {
        actor: auth.user.username,
        action: 'team_template.deleted',
        targetType: 'team_template',
        targetId: id,
        detail: { slug: existing.slug },
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json({ ok: true });
    });
  });

  return router;
}
