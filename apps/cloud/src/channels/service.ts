import crypto from 'node:crypto';
import {
  CHANNEL_AUTH_MODES,
  CHANNEL_WIRE_PROTOCOLS,
  createWSFrame,
  type ChannelAuthMode,
  type ChannelHeaderEntry,
  type ChannelProbeCommand,
  type ChannelProbeReportPayload,
  type ChannelWireProtocol,
  type HarnessKind,
  type ModelCatalogEntry,
  type QuotaSnapshotItem,
  type RuntimeChannelConfig,
} from '@cc-agent/protocol';
import { and, asc, desc, eq } from 'drizzle-orm';
import { recordAudit } from '../audit/service.js';
import type { AppDb } from '../db/index.js';
import {
  hosts,
  modelCatalogs,
  modelChannels,
  quotaStates,
  sessions,
  type ChannelBudgetDef,
  type ChannelModelDef,
  type ChannelSlotMappingDef,
  type ModelChannelRow,
} from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';
import { decryptSecret, encryptSecret, maskSecret } from '../lib/crypto.js';
import { assertSafePublicEndpoint } from '../lib/ssrf.js';
import {
  DEFAULT_FACTORY_API_BASE_URL,
  FALLBACK_FACTORY_DROID_MODELS,
  fetchFactoryBillingLimits,
  formatFactoryDualPoolPreview,
  normalizeFactoryApiBaseUrl,
  type FactoryDualPoolSummary,
} from './factorySubscription.js';

export type CarrierHarnessKind = 'claude' | 'codex' | 'droid' | 'dsh';
const SUPPORTED_CARRIER_HARNESSES = new Set<string>(['claude', 'codex', 'droid', 'dsh']);

export type ConcreteChannelWireProtocol =
  | 'anthropic_messages'
  | 'openai_responses'
  | 'openai_chat_completions';

export function resolveEffectiveWireProtocol(
  configured: ChannelWireProtocol | string | null | undefined,
  targetHarness?: string | null,
  model?: string | null,
): ConcreteChannelWireProtocol {
  if (
    configured === 'anthropic_messages' ||
    configured === 'openai_responses' ||
    configured === 'openai_chat_completions'
  ) {
    return configured;
  }

  const rawModel = (model ?? '').trim().toLowerCase();
  const bareModel = rawModel
    .replace(/^custom:/, '')
    .replace(/^cc-channel\//, '');
  const shortModel = bareModel.includes('/')
    ? bareModel.slice(bareModel.lastIndexOf('/') + 1)
    : bareModel;

  if (shortModel && shortModel !== 'default' && shortModel !== 'auto') {
    if (
      bareModel.startsWith('anthropic/') ||
      shortModel.includes('claude') ||
      shortModel.startsWith('opus') ||
      shortModel.startsWith('sonnet') ||
      shortModel.startsWith('haiku')
    ) {
      return 'anthropic_messages';
    }
    if (
      bareModel.startsWith('openai/') ||
      shortModel.startsWith('gpt-') ||
      shortModel.startsWith('gpt4') ||
      shortModel.startsWith('gpt5') ||
      shortModel.startsWith('gpt6') ||
      shortModel.startsWith('chatgpt-') ||
      shortModel.includes('codex') ||
      /^o[134](?:$|-|_)/.test(shortModel)
    ) {
      return 'openai_responses';
    }
    return 'openai_chat_completions';
  }

  switch ((targetHarness ?? '').trim().toLowerCase()) {
    case 'claude':
      return 'anthropic_messages';
    case 'codex':
      return 'openai_responses';
    default:
      return 'openai_chat_completions';
  }
}

export interface PublicModelChannelItem {
  id: string;
  slug: string;
  name: string;
  enabled: boolean;
  wireProtocol: ChannelWireProtocol;
  carrierHarness: CarrierHarnessKind;
  authMode: ChannelAuthMode;
  baseUrl: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  customHeaderKeys: string[];
  models: ChannelModelDef[];
  slotMapping: ChannelSlotMappingDef;
  budget: ChannelBudgetDef;
  maxOutputTokens: number | null;
  sortOrder: number;
  lastProbedAt: string | null;
  lastProbeOk: boolean | null;
  lastProbeError: string | null;
  createdAt: string;
  updatedAt: string;
  usageSummary: {
    period: 'daily' | 'weekly' | 'monthly' | 'total';
    sessions: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    estimatedCostUsd: number;
    budgetUsedPercent: number | null;
    status: 'normal' | 'warning' | 'exhausted';
    factoryPools?: FactoryDualPoolSummary;
  };
}

export interface CreateOrUpdateChannelInput {
  name: string;
  slug?: string;
  enabled?: boolean;
  wireProtocol?: ChannelWireProtocol;
  carrierHarness: CarrierHarnessKind;
  authMode?: ChannelAuthMode;
  baseUrl: string;
  apiKey?: string | null;
  customHeaders?: ChannelHeaderEntry[];
  models?: ChannelModelDef[];
  slotMapping?: ChannelSlotMappingDef;
  budget?: ChannelBudgetDef;
  maxOutputTokens?: number | null;
  sortOrder?: number;
}

export interface AuditActorMeta {
  actor: string;
  ip?: string;
  userAgent?: string;
}

function slugifyChannelName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (!cleaned || /^[^a-z0-9]/.test(cleaned)) {
    return `ch-${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
  }
  // Ensure pure ASCII slug for TOML / CLI friendliness
  const ascii = cleaned.replace(/[^\x20-\x7E]/g, '').replace(/[^a-z0-9_-]/g, '').replace(/^-+|-+$/g, '');
  return ascii.length >= 2 ? ascii : `ch-${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
}

function extractSessionTokens(usage: Record<string, unknown>): { input: number; output: number } {
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const norm = (usage.__normalizedTotals as Record<string, unknown> | undefined) ?? undefined;
  if (norm && (num(norm.inputTokens) > 0 || num(norm.outputTokens) > 0)) {
    return {
      input: num(norm.inputTokens),
      output: num(norm.outputTokens),
    };
  }
  const tokenUsage = (usage.tokenUsage as Record<string, unknown> | undefined) ?? undefined;
  const tokenUsageTotal = (tokenUsage?.total as Record<string, unknown> | undefined) ?? undefined;
  if (tokenUsageTotal) {
    const tuIn = num(tokenUsageTotal.inputTokens) || num(tokenUsageTotal.input_tokens);
    const tuOut =
      num(tokenUsageTotal.outputTokens) ||
      num(tokenUsageTotal.output_tokens) ||
      num(tokenUsageTotal.reasoningOutputTokens) ||
      num(tokenUsageTotal.reasoning_output_tokens);
    if (tuIn > 0 || tuOut > 0) {
      return { input: tuIn, output: tuOut };
    }
  }
  const sub = (usage.usage as Record<string, unknown> | undefined) ?? {};
  const totalObj = (usage.total as Record<string, unknown> | undefined) ?? {};
  const input =
    (num(usage.inputTokens) ||
      num(usage.input_tokens) ||
      num(sub.inputTokens) ||
      num(sub.input_tokens) ||
      num(totalObj.inputTokens) ||
      num(totalObj.input_tokens)) +
    num(usage.cache_creation_input_tokens) +
    num(usage.cache_read_input_tokens) +
    num(sub.cache_creation_input_tokens) +
    num(sub.cache_read_input_tokens);
  const output =
    num(usage.outputTokens) ||
    num(usage.output_tokens) ||
    num(sub.outputTokens) ||
    num(sub.output_tokens) ||
    num(totalObj.outputTokens) ||
    num(totalObj.output_tokens);
  return { input, output };
}

function resolvePeriodCutoffMs(period: ChannelBudgetDef['period']): number {
  const now = new Date();
  switch (period) {
    case 'daily': {
      const d = new Date(now);
      d.setHours(0, 0, 0, 0);
      return d.getTime();
    }
    case 'weekly': {
      const d = new Date(now);
      const day = d.getDay();
      const diff = day === 0 ? 6 : day - 1;
      d.setDate(d.getDate() - diff);
      d.setHours(0, 0, 0, 0);
      return d.getTime();
    }
    case 'monthly': {
      return new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    }
    default:
      return 0;
  }
}

function resolveAnthropicBase(baseUrl: string): string {
  let b = baseUrl.trim().replace(/\/+$/, '');
  if (b.toLowerCase().endsWith('/v1/messages')) {
    b = b.slice(0, -'/v1/messages'.length);
  } else if (b.toLowerCase().endsWith('/v1')) {
    b = b.slice(0, -'/v1'.length);
  }
  return b.replace(/\/+$/, '');
}

function resolveOpenAiEndpoint(baseUrl: string, suffix: string): string {
  const b = baseUrl.trim().replace(/\/+$/, '');
  const s = suffix.startsWith('/') ? suffix : `/${suffix}`;
  try {
    const u = new URL(b);
    if (!u.pathname || u.pathname === '/') {
      return `${b}/v1${s}`;
    }
    return `${b}${s}`;
  } catch {
    return `${b}/v1${s}`;
  }
}

function safeOriginForAudit(baseUrl: string): string {
  try {
    const u = new URL(baseUrl);
    return `${u.protocol}//${u.host}`;
  } catch {
    return 'invalid-url';
  }
}

export class ModelChannelService {
  private readonly db: AppDb;
  private readonly hub: HostHub;
  private readonly sessionSecret: string;
  private lastFactoryPollAtMs = 0;

  constructor(db: AppDb, hub: HostHub, sessionSecret: string) {
    this.db = db;
    this.hub = hub;
    this.sessionSecret = sessionSecret;
  }

  async getRow(channelId: string): Promise<ModelChannelRow | null> {
    const [row] = await this.db
      .select()
      .from(modelChannels)
      .where(eq(modelChannels.id, channelId))
      .limit(1);
    return row ?? null;
  }

  private decryptCredentials(row: ModelChannelRow): {
    apiKey: string;
    customHeaders: ChannelHeaderEntry[];
  } {
    let apiKey = '';
    if (row.apiKeyEnc) {
      try {
        apiKey = decryptSecret(row.apiKeyEnc, this.sessionSecret);
      } catch {
        apiKey = '';
      }
    }
    let customHeaders: ChannelHeaderEntry[] = [];
    if (row.customHeadersEnc) {
      try {
        const parsed = JSON.parse(decryptSecret(row.customHeadersEnc, this.sessionSecret));
        if (Array.isArray(parsed)) {
          customHeaders = parsed.filter(
            (h): h is ChannelHeaderEntry =>
              Boolean(h && typeof h.key === 'string' && h.key.trim() && typeof h.value === 'string'),
          );
        }
      } catch {
        customHeaders = [];
      }
    }
    return { apiKey, customHeaders };
  }

  assertHostSupportsCustomChannels(
    hostId: string,
    wireProtocol?: ChannelWireProtocol | string | null,
  ): void {
    if (this.hub.isHostOnline(hostId) && !this.hub.hasHostCapability(hostId, 'channels.custom')) {
      throw new Error(
        '目标宿主机 cc-host 版本过旧（缺少 channels.custom 能力），请升级宿主机 cc-host 至 v0.4.0+，以防静默回退扣取官方订阅额度',
      );
    }
    if (
      wireProtocol === 'factory_subscription' &&
      this.hub.isHostOnline(hostId) &&
      !this.hub.hasHostCapability(hostId, 'channels.factory_subscription')
    ) {
      throw new Error(
        '当前宿主机 cc-host 版本需升级至 v0.4.15+ 以支持 Factory Droid 多订阅账号进程级注入，请在「设置 → 宿主机」复制一键升级命令执行后再启动该账号会话。',
      );
    }
  }

  async resolveDroidCatalogModels(): Promise<ChannelModelDef[]> {
    const merged: ChannelModelDef[] = [];
    const seen = new Set<string>();
    const appendEntries = (entries: ChannelModelDef[]) => {
      for (const entry of entries) {
        const id = (entry?.id ?? '').trim();
        if (!id || id.toLowerCase().startsWith('custom:')) continue;
        const key = id.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(entry);
      }
    };

    try {
      const rows = await this.db
        .select({ modelsJson: modelCatalogs.modelsJson, updatedAt: modelCatalogs.updatedAt })
        .from(modelCatalogs)
        .where(eq(modelCatalogs.harness, 'droid'))
        .orderBy(desc(modelCatalogs.updatedAt))
        .limit(20);
      const parsedRows = rows
        .map((row) => {
          const items: ChannelModelDef[] = [];
          if (!Array.isArray(row.modelsJson)) return { items, updatedAt: row.updatedAt };
          for (const entry of row.modelsJson) {
            if (!entry || typeof entry !== 'object') continue;
            const obj = entry as Record<string, unknown>;
            const id = typeof obj.id === 'string' ? obj.id.trim() : '';
            if (!id || id.toLowerCase().startsWith('custom:')) continue;
            const displayName =
              typeof obj.displayName === 'string' && obj.displayName.trim()
                ? obj.displayName.trim()
                : id;
            const efforts = Array.isArray(obj.efforts)
              ? obj.efforts.filter((e): e is string => typeof e === 'string' && e.trim().length > 0)
              : undefined;
            const defaultEffort =
              typeof obj.defaultEffort === 'string' && obj.defaultEffort.trim()
                ? obj.defaultEffort.trim()
                : undefined;
            items.push({
              id,
              displayName,
              ...(efforts && efforts.length > 0 ? { efforts } : {}),
              ...(defaultEffort ? { defaultEffort } : {}),
              supportsImageInput:
                typeof obj.supportsImageInput === 'boolean' ? obj.supportsImageInput : true,
              isDefault: Boolean(obj.isDefault),
            });
          }
          return { items, updatedAt: row.updatedAt };
        })
        .filter((r) => r.items.length > 0)
        // Prefer the host with the richest live catalog first (e.g. authenticated 77-model Droid
        // ahead of 54-model local fallback), then union every distinct model ID across all hosts.
        .sort((a, b) => {
          if (b.items.length !== a.items.length) return b.items.length - a.items.length;
          const aTs = a.updatedAt instanceof Date ? a.updatedAt.getTime() : Date.parse(String(a.updatedAt)) || 0;
          const bTs = b.updatedAt instanceof Date ? b.updatedAt.getTime() : Date.parse(String(b.updatedAt)) || 0;
          return bTs - aTs;
        });

      for (const parsed of parsedRows) {
        appendEntries(parsed.items);
      }
    } catch {
      // Fall through to fallback list below
    }

    appendEntries(FALLBACK_FACTORY_DROID_MODELS.map((m) => ({ ...m })));
    return normalizeChannelModels(merged, 'droid', 'factory_subscription', true);
  }

  private async upsertFactorySubscriptionQuotaForHosts(
    row: ModelChannelRow,
    summary: FactoryDualPoolSummary,
  ): Promise<void> {
    const allHosts = await this.db.select().from(hosts);
    const activeHosts = allHosts.filter((h) => !h.revokedAt);
    if (activeHosts.length === 0) return;

    const modelKey = `channel:${row.id}`;
    const now = new Date();
    const status: 'normal' | 'warning' | 'exhausted' =
      summary.standard.exhausted && summary.core.exhausted
        ? 'exhausted'
        : summary.standard.exhausted || summary.standard.warning
          ? 'warning'
          : 'normal';
    const resetAtDate = summary.standard.primaryResetAt
      ? new Date(summary.standard.primaryResetAt)
      : null;
    const validResetAt =
      resetAtDate && !Number.isNaN(resetAtDate.getTime()) ? resetAtDate : null;

    const detail: Record<string, unknown> = {
      channelId: row.id,
      channelName: row.name,
      wireProtocol: 'factory_subscription',
      sampledAt: summary.sampledAt,
      windowDurationMins: 300,
      ...(summary.accountEmail ? { accountEmail: summary.accountEmail } : {}),
      ...(summary.orgName ? { orgName: summary.orgName } : {}),
      ...(summary.overagePreference ? { overagePreference: summary.overagePreference } : {}),
      ...(summary.extraUsageBalanceCents !== undefined
        ? { extraUsageBalanceCents: summary.extraUsageBalanceCents }
        : {}),
      ...(summary.extraUsageAllowed !== undefined
        ? { extraUsageAllowed: summary.extraUsageAllowed }
        : {}),
      ...(summary.standard.fiveHourUsedPct !== null
        ? { primaryUsedPercent: summary.standard.fiveHourUsedPct }
        : {}),
      ...(summary.standard.fiveHourResetAt
        ? { primaryResetAt: summary.standard.fiveHourResetAt }
        : {}),
      ...(summary.standard.weeklyUsedPct !== null
        ? { weeklyPercent: summary.standard.weeklyUsedPct }
        : {}),
      ...(summary.standard.weeklyResetAt ? { weeklyResetAt: summary.standard.weeklyResetAt } : {}),
      ...(summary.standard.monthlyUsedPct !== null
        ? { monthlyPercent: summary.standard.monthlyUsedPct }
        : {}),
      ...(summary.standard.monthlyResetAt
        ? { monthlyResetAt: summary.standard.monthlyResetAt }
        : {}),
      factoryPools: summary,
    };

    for (const h of activeHosts) {
      const [existing] = await this.db
        .select()
        .from(quotaStates)
        .where(
          and(
            eq(quotaStates.hostId, h.id),
            eq(quotaStates.harness, 'droid'),
            eq(quotaStates.modelKey, modelKey),
          ),
        )
        .limit(1);

      if (existing) {
        await this.db
          .update(quotaStates)
          .set({
            usedPercent: summary.standard.effectiveUsedPct,
            status,
            resetAt: validResetAt,
            source: 'active_rpc',
            detailJson: detail,
            updatedAt: now,
          })
          .where(eq(quotaStates.id, existing.id));
      } else {
        await this.db.insert(quotaStates).values({
          id: `quo_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
          hostId: h.id,
          harness: 'droid',
          modelKey,
          usedPercent: summary.standard.effectiveUsedPct,
          status,
          resetAt: validResetAt,
          source: 'active_rpc',
          detailJson: detail,
          updatedAt: now,
        });
      }

      const item: QuotaSnapshotItem = {
        harness: 'droid',
        modelKey,
        usedPercent: summary.standard.effectiveUsedPct,
        status,
        ...(validResetAt ? { resetAt: validResetAt.toISOString() } : {}),
        source: 'active_rpc',
        detail,
      };
      this.hub.broadcastToClients(createWSFrame('quota.report', { hostId: h.id, item }));
    }
  }

  async pollFactorySubscriptionQuotas(
    onlyChannelId?: string,
    opts?: { minIntervalMs?: number },
  ): Promise<void> {
    const minIntervalMs = opts?.minIntervalMs ?? 0;
    const nowMs = Date.now();
    if (!onlyChannelId && minIntervalMs > 0 && nowMs - this.lastFactoryPollAtMs < minIntervalMs) {
      return;
    }
    if (!onlyChannelId) {
      this.lastFactoryPollAtMs = nowMs;
    }

    const rows = onlyChannelId
      ? await this.db.select().from(modelChannels).where(eq(modelChannels.id, onlyChannelId))
      : await this.db
          .select()
          .from(modelChannels)
          .where(
            and(
              eq(modelChannels.wireProtocol, 'factory_subscription'),
              eq(modelChannels.enabled, true),
            ),
          );

    const targets = rows.filter((r) => r.wireProtocol === 'factory_subscription');
    for (const row of targets) {
      const { apiKey } = this.decryptCredentials(row);
      if (!apiKey) continue;
      try {
        const res = await fetchFactoryBillingLimits(row.baseUrl || DEFAULT_FACTORY_API_BASE_URL, apiKey);
        if (res.ok && res.summary) {
          await this.upsertFactorySubscriptionQuotaForHosts(row, res.summary);
        }
      } catch {
        // Non-fatal background quota poll
      }
    }
  }

  async resolveRuntimeConfig(
    channelId: string,
    selectedModel?: string,
    targetHarness?: string | null,
  ): Promise<{ row: ModelChannelRow; runtime: RuntimeChannelConfig; effectiveModel: string }> {
    const row = await this.getRow(channelId);
    if (!row) {
      throw new Error(`未找到自定义模型渠道 (${channelId})`);
    }
    if (!row.enabled) {
      throw new Error(`自定义模型渠道「${row.name}」当前已禁用`);
    }
    const { apiKey, customHeaders } = this.decryptCredentials(row);
    const models = Array.isArray(row.modelsJson) ? row.modelsJson : [];
    const defaultEntry = models.find((m) => m.isDefault) ?? models[0];
    const configuredWire: ChannelWireProtocol = (CHANNEL_WIRE_PROTOCOLS as readonly string[]).includes(row.wireProtocol)
      ? (row.wireProtocol as ChannelWireProtocol)
      : 'auto';
    const isFactorySub = configuredWire === 'factory_subscription';
    let effectiveModel =
      selectedModel?.trim() ||
      row.slotMappingJson?.defaultModel?.trim() ||
      defaultEntry?.id?.trim() ||
      'default';
    if (isFactorySub && effectiveModel && effectiveModel !== 'default') {
      // Preserve exact requested model ID (including dated snapshots like `deepseek-v4.1-flash-1214`
      // and `-1017`). Only normalize exact case-insensitive matches; Go Host handles runtime fallback
      // only if a local older `droid` binary explicitly rejects the dated snapshot ID.
      const lowerTarget = effectiveModel.toLowerCase();
      const exactSaved = models.find((m) => m.id.trim().toLowerCase() === lowerTarget);
      if (exactSaved?.id) {
        effectiveModel = exactSaved.id.trim();
      } else {
        const liveDroidModels = await this.resolveDroidCatalogModels().catch(() => []);
        const exactLive = liveDroidModels.find((m) => m.id.trim().toLowerCase() === lowerTarget);
        if (exactLive?.id) {
          effectiveModel = exactLive.id.trim();
        }
      }
    }
    const effectiveHarness = isFactorySub
      ? 'droid'
      : targetHarness && SUPPORTED_CARRIER_HARNESSES.has(targetHarness)
        ? targetHarness
        : row.carrierHarness;
    const runtimeWire: ChannelWireProtocol = isFactorySub
      ? 'factory_subscription'
      : resolveEffectiveWireProtocol(configuredWire, effectiveHarness, effectiveModel);

    const runtime: RuntimeChannelConfig = {
      channelId: row.id,
      slug: row.slug,
      name: row.name,
      wireProtocol: runtimeWire,
      authMode: isFactorySub
        ? 'bearer'
        : (CHANNEL_AUTH_MODES as readonly string[]).includes(row.authMode)
          ? (row.authMode as ChannelAuthMode)
          : 'bearer',
      baseUrl: isFactorySub ? normalizeFactoryApiBaseUrl(row.baseUrl) : row.baseUrl,
      ...(apiKey ? { apiKey } : {}),
      ...(!isFactorySub && customHeaders.length > 0 ? { customHeaders } : {}),
      ...(!isFactorySub && row.slotMappingJson && Object.keys(row.slotMappingJson).length > 0
        ? { claudeSlots: row.slotMappingJson }
        : {}),
      ...(!isFactorySub && typeof row.maxOutputTokens === 'number' && row.maxOutputTokens > 0
        ? { maxOutputTokens: row.maxOutputTokens }
        : {}),
    };
    return { row, runtime, effectiveModel };
  }

  private computeChannelUsage(
    row: ModelChannelRow,
    channelSessions: Array<typeof sessions.$inferSelect>,
    channelQuotas: Array<typeof quotaStates.$inferSelect>,
  ): PublicModelChannelItem['usageSummary'] {
    const period = row.budgetJson?.period ?? 'monthly';
    const cutoff = resolvePeriodCutoffMs(period);
    const models = Array.isArray(row.modelsJson) ? row.modelsJson : [];
    const priceByModel = new Map<string, { inP: number; outP: number }>();
    for (const m of models) {
      if (m && typeof m.id === 'string') {
        priceByModel.set(m.id.toLowerCase(), {
          inP: typeof m.inputPricePer1M === 'number' && m.inputPricePer1M >= 0 ? m.inputPricePer1M : 0,
          outP: typeof m.outputPricePer1M === 'number' && m.outputPricePer1M >= 0 ? m.outputPricePer1M : 0,
        });
      }
    }

    let count = 0;
    let inToks = 0;
    let outToks = 0;
    let costUsd = 0;

    for (const s of channelSessions) {
      const ts = s.startedAt instanceof Date ? s.startedAt.getTime() : Date.parse(String(s.startedAt));
      if (cutoff > 0 && Number.isFinite(ts) && ts < cutoff) continue;
      count += 1;
      const tok = extractSessionTokens((s.tokenUsageJson ?? {}) as Record<string, unknown>);
      inToks += tok.input;
      outToks += tok.output;
      const price = priceByModel.get((s.model ?? '').toLowerCase());
      if (price) {
        costUsd += (tok.input / 1_000_000) * price.inP + (tok.output / 1_000_000) * price.outP;
      }
    }

    const totalToks = inToks + outToks;
    const maxTokens = row.budgetJson?.maxTokens ?? null;
    const maxCost = row.budgetJson?.maxCostUsd ?? null;
    let pct: number | null = null;
    if (typeof maxTokens === 'number' && maxTokens > 0) {
      pct = (totalToks / maxTokens) * 100;
    }
    if (typeof maxCost === 'number' && maxCost > 0) {
      const cPct = (costUsd / maxCost) * 100;
      pct = pct === null ? cPct : Math.max(pct, cPct);
    }
    if (pct !== null) {
      pct = Math.round(pct * 10) / 10;
    }

    const warnAt = row.budgetJson?.warnAtPercent ?? 80;
    let factoryPools: FactoryDualPoolSummary | undefined;
    if (row.wireProtocol === 'factory_subscription') {
      let freshestTs = -1;
      for (const q of channelQuotas) {
        const d = q.detailJson as Record<string, unknown> | null | undefined;
        const fp = d?.factoryPools as FactoryDualPoolSummary | undefined;
        if (fp && fp.standard && fp.core) {
          const ts = Date.parse(fp.sampledAt || '') || 0;
          if (ts >= freshestTs) {
            freshestTs = ts;
            factoryPools = fp;
          }
        }
      }
    }

    const nowMs = Date.now();
    const isQuotaStillActive = (q: typeof quotaStates.$inferSelect, target: 'exhausted' | 'warning') => {
      if (q.status !== target) return false;
      if (q.resetAt) {
        const ts = q.resetAt instanceof Date ? q.resetAt.getTime() : Date.parse(String(q.resetAt));
        if (Number.isFinite(ts) && ts <= nowMs) return false;
      }
      return true;
    };
    const isPoolResetPassed = (pool: { primaryResetAt?: string | null; resetAt?: string | null }) => {
      const iso = pool.primaryResetAt ?? pool.resetAt ?? null;
      if (!iso) return false;
      const ts = Date.parse(iso);
      return Number.isFinite(ts) && ts <= nowMs;
    };

    let status: 'normal' | 'warning' | 'exhausted' = 'normal';
    if (factoryPools) {
      const stdExhausted = Boolean(factoryPools.standard.exhausted && !isPoolResetPassed(factoryPools.standard));
      const stdWarning = Boolean(factoryPools.standard.warning && !isPoolResetPassed(factoryPools.standard));
      const coreExhausted = Boolean(factoryPools.core.exhausted && !isPoolResetPassed(factoryPools.core));
      const coreWarning = Boolean(factoryPools.core.warning && !isPoolResetPassed(factoryPools.core));
      if (stdExhausted && coreExhausted) {
        status = 'exhausted';
      } else if (stdExhausted || stdWarning || coreExhausted || coreWarning) {
        status = 'warning';
      }
    } else if (channelQuotas.some((q) => isQuotaStillActive(q, 'exhausted')) || (pct !== null && pct >= 100)) {
      status = 'exhausted';
    } else if (channelQuotas.some((q) => isQuotaStillActive(q, 'warning')) || (pct !== null && pct >= warnAt)) {
      status = 'warning';
    }

    return {
      period,
      sessions: count,
      inputTokens: inToks,
      outputTokens: outToks,
      totalTokens: totalToks,
      estimatedCostUsd: Math.round(costUsd * 10_000) / 10_000,
      budgetUsedPercent: pct,
      status,
      ...(factoryPools ? { factoryPools } : {}),
    };
  }

  private formatPublicItem(
    row: ModelChannelRow,
    channelSessions: Array<typeof sessions.$inferSelect>,
    channelQuotas: Array<typeof quotaStates.$inferSelect>,
  ): PublicModelChannelItem {
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      enabled: row.enabled,
      wireProtocol: row.wireProtocol as ChannelWireProtocol,
      carrierHarness: row.carrierHarness as CarrierHarnessKind,
      authMode: row.authMode as ChannelAuthMode,
      baseUrl: row.baseUrl,
      hasApiKey: Boolean(row.apiKeyEnc),
      apiKeyMasked: row.apiKeyMasked || '',
      customHeaderKeys: Array.isArray(row.customHeaderKeysJson) ? row.customHeaderKeysJson : [],
      models: Array.isArray(row.modelsJson) ? row.modelsJson : [],
      slotMapping: row.slotMappingJson ?? {},
      budget: row.budgetJson ?? {},
      maxOutputTokens: row.maxOutputTokens ?? null,
      sortOrder: row.sortOrder ?? 0,
      lastProbedAt: row.lastProbedAt instanceof Date ? row.lastProbedAt.toISOString() : (row.lastProbedAt ?? null),
      lastProbeOk: row.lastProbeOk ?? null,
      lastProbeError: row.lastProbeError ?? null,
      createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
      updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt),
      usageSummary: this.computeChannelUsage(row, channelSessions, channelQuotas),
    };
  }

  async listPublicChannels(): Promise<PublicModelChannelItem[]> {
    const [rows, allSessions, allQuotas] = await Promise.all([
      this.db
        .select()
        .from(modelChannels)
        .orderBy(asc(modelChannels.sortOrder), asc(modelChannels.createdAt)),
      this.db.select().from(sessions),
      this.db.select().from(quotaStates),
    ]);

    const hasFactorySub = rows.some((r) => r.wireProtocol === 'factory_subscription');
    const liveDroidModels = hasFactorySub ? await this.resolveDroidCatalogModels() : [];

    const sessionsByCh = new Map<string, Array<typeof sessions.$inferSelect>>();
    for (const s of allSessions) {
      if (!s.channelId) continue;
      const arr = sessionsByCh.get(s.channelId) ?? [];
      arr.push(s);
      sessionsByCh.set(s.channelId, arr);
    }

    const quotasByCh = new Map<string, Array<typeof quotaStates.$inferSelect>>();
    for (const q of allQuotas) {
      if (!q.modelKey.startsWith('channel:')) continue;
      const cid = q.modelKey.slice('channel:'.length);
      const arr = quotasByCh.get(cid) ?? [];
      arr.push(q);
      quotasByCh.set(cid, arr);
    }

    return rows.map((r) => {
      const item = this.formatPublicItem(r, sessionsByCh.get(r.id) ?? [], quotasByCh.get(r.id) ?? []);
      if (r.wireProtocol === 'factory_subscription' && liveDroidModels.length > 0) {
        return {
          ...item,
          models: mergeFactorySubscriptionModels(item.models, liveDroidModels),
        };
      }
      return item;
    });
  }

  private async ensureUniqueSlug(desired: string, excludeId?: string): Promise<string> {
    const base = slugifyChannelName(desired);
    const existing = await this.db.select({ id: modelChannels.id, slug: modelChannels.slug }).from(modelChannels);
    const taken = new Set(existing.filter((r) => r.id !== excludeId).map((r) => r.slug.toLowerCase()));
    if (!taken.has(base.toLowerCase())) return base;
    for (let i = 2; i < 1000; i++) {
      const cand = `${base}-${i}`;
      if (!taken.has(cand.toLowerCase())) return cand;
    }
    return `${base}-${crypto.randomUUID().slice(0, 6)}`;
  }

  async createChannel(input: CreateOrUpdateChannelInput, meta: AuditActorMeta): Promise<PublicModelChannelItem> {
    const id = `ch_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const slug = await this.ensureUniqueSlug(input.slug?.trim() || input.name);
    const rawKey = (input.apiKey ?? '').trim();
    const apiKeyEnc = rawKey ? encryptSecret(rawKey, this.sessionSecret) : null;
    const apiKeyMasked = rawKey ? maskSecret(rawKey) : '';

    const cleanHeaders = (input.customHeaders ?? [])
      .map((h) => ({ key: h.key.trim(), value: h.value }))
      .filter((h) => h.key.length > 0);
    const customHeadersEnc =
      cleanHeaders.length > 0 ? encryptSecret(JSON.stringify(cleanHeaders), this.sessionSecret) : null;
    const customHeaderKeys = cleanHeaders.map((h) => h.key);

    const wireProtocol: ChannelWireProtocol = input.wireProtocol ?? 'auto';
    const isFactorySub = wireProtocol === 'factory_subscription';
    const carrierHarness: CarrierHarnessKind = isFactorySub ? 'droid' : input.carrierHarness;
    const authMode: ChannelAuthMode = isFactorySub
      ? 'bearer'
      : input.authMode ?? (wireProtocol === 'anthropic_messages' ? 'x_api_key' : 'bearer');
    const normalizedBaseUrl = isFactorySub
      ? normalizeFactoryApiBaseUrl(input.baseUrl)
      : input.baseUrl.trim();
    const rawCleanModels = normalizeChannelModels(input.models ?? [], carrierHarness, wireProtocol);
    const cleanModels =
      isFactorySub && rawCleanModels.length === 0
        ? await this.resolveDroidCatalogModels()
        : rawCleanModels;

    await this.db.insert(modelChannels).values({
      id,
      slug,
      name: input.name.trim(),
      enabled: input.enabled ?? true,
      wireProtocol,
      carrierHarness,
      authMode,
      baseUrl: normalizedBaseUrl,
      apiKeyEnc,
      apiKeyMasked,
      customHeadersEnc: isFactorySub ? null : customHeadersEnc,
      customHeaderKeysJson: isFactorySub ? [] : customHeaderKeys,
      modelsJson: cleanModels,
      slotMappingJson: isFactorySub ? {} : (input.slotMapping ?? {}),
      budgetJson: input.budget ?? {},
      maxOutputTokens: isFactorySub ? null : (input.maxOutputTokens ?? null),
      sortOrder: input.sortOrder ?? 0,
    });

    await recordAudit(this.db, {
      actor: meta.actor,
      action: 'model_channel.created',
      targetType: 'model_channel',
      targetId: id,
      detail: {
        slug,
        name: input.name.trim(),
        wireProtocol,
        carrierHarness,
        authMode,
        origin: safeOriginForAudit(normalizedBaseUrl),
        modelCount: cleanModels.length,
        hasApiKey: Boolean(apiKeyEnc),
        customHeaderKeys: isFactorySub ? [] : customHeaderKeys,
      },
      ip: meta.ip,
      userAgent: meta.userAgent,
    });

    this.hub.broadcastToClients(createWSFrame('channels.updated', { channelId: id, action: 'created' }));
    if (isFactorySub && apiKeyEnc) {
      void this.pollFactorySubscriptionQuotas(id).catch(() => {});
    }
    const all = await this.listPublicChannels();
    return all.find((x) => x.id === id)!;
  }

  async updateChannel(
    id: string,
    patch: Partial<CreateOrUpdateChannelInput>,
    meta: AuditActorMeta,
  ): Promise<PublicModelChannelItem | null> {
    const existing = await this.getRow(id);
    if (!existing) return null;

    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (patch.name !== undefined) updates.name = patch.name.trim();
    if (patch.slug !== undefined && patch.slug.trim() !== existing.slug) {
      updates.slug = await this.ensureUniqueSlug(patch.slug, id);
    }
    const effectiveWire: ChannelWireProtocol =
      (patch.wireProtocol ?? (existing.wireProtocol as ChannelWireProtocol)) || 'auto';
    const isFactorySub = effectiveWire === 'factory_subscription';
    if (patch.enabled !== undefined) updates.enabled = patch.enabled;
    if (patch.wireProtocol !== undefined) updates.wireProtocol = patch.wireProtocol;
    if (isFactorySub) {
      updates.carrierHarness = 'droid';
      updates.authMode = 'bearer';
      updates.baseUrl = normalizeFactoryApiBaseUrl(patch.baseUrl ?? existing.baseUrl);
    } else {
      if (patch.carrierHarness !== undefined) updates.carrierHarness = patch.carrierHarness;
      if (patch.authMode !== undefined) updates.authMode = patch.authMode;
      if (patch.baseUrl !== undefined) updates.baseUrl = patch.baseUrl.trim();
    }
    if (patch.models !== undefined) {
      const effectiveCarrier: CarrierHarnessKind = isFactorySub
        ? 'droid'
        : ((patch.carrierHarness ?? existing.carrierHarness) as CarrierHarnessKind);
      const normalized = normalizeChannelModels(patch.models, effectiveCarrier, effectiveWire);
      updates.modelsJson =
        isFactorySub && normalized.length === 0
          ? await this.resolveDroidCatalogModels()
          : normalized;
    } else if (isFactorySub && (!Array.isArray(existing.modelsJson) || existing.modelsJson.length === 0)) {
      updates.modelsJson = await this.resolveDroidCatalogModels();
    }
    if (patch.slotMapping !== undefined) updates.slotMappingJson = isFactorySub ? {} : patch.slotMapping;
    if (patch.budget !== undefined) updates.budgetJson = patch.budget;
    if (patch.maxOutputTokens !== undefined) {
      updates.maxOutputTokens = isFactorySub ? null : patch.maxOutputTokens;
    }
    if (patch.sortOrder !== undefined) updates.sortOrder = patch.sortOrder;

    // Only overwrite encrypted API key when explicitly supplied (non-undefined)
    if (patch.apiKey !== undefined) {
      const trimmed = (patch.apiKey ?? '').trim();
      if (trimmed === '') {
        updates.apiKeyEnc = null;
        updates.apiKeyMasked = '';
      } else {
        updates.apiKeyEnc = encryptSecret(trimmed, this.sessionSecret);
        updates.apiKeyMasked = maskSecret(trimmed);
      }
    }

    if (patch.customHeaders !== undefined) {
      const cleanHeaders = patch.customHeaders
        .map((h) => ({ key: h.key.trim(), value: h.value }))
        .filter((h) => h.key.length > 0);
      updates.customHeadersEnc =
        cleanHeaders.length > 0 ? encryptSecret(JSON.stringify(cleanHeaders), this.sessionSecret) : null;
      updates.customHeaderKeysJson = cleanHeaders.map((h) => h.key);
    }

    await this.db.update(modelChannels).set(updates).where(eq(modelChannels.id, id));

    await recordAudit(this.db, {
      actor: meta.actor,
      action: 'model_channel.updated',
      targetType: 'model_channel',
      targetId: id,
      detail: {
        slug: (updates.slug as string | undefined) ?? existing.slug,
        updatedFields: Object.keys(updates).filter((k) => !k.endsWith('Enc')),
        apiKeyRotated: Boolean(patch.apiKey && patch.apiKey.trim()),
      },
      ip: meta.ip,
      userAgent: meta.userAgent,
    });

    this.hub.broadcastToClients(createWSFrame('channels.updated', { channelId: id, action: 'updated' }));
    if (isFactorySub) {
      void this.pollFactorySubscriptionQuotas(id).catch(() => {});
    }
    const all = await this.listPublicChannels();
    return all.find((x) => x.id === id) ?? null;
  }

  async deleteChannel(id: string, meta: AuditActorMeta): Promise<boolean> {
    const existing = await this.getRow(id);
    if (!existing) return false;

    await this.db.delete(modelChannels).where(eq(modelChannels.id, id));
    await this.db.delete(quotaStates).where(eq(quotaStates.modelKey, `channel:${id}`));

    await recordAudit(this.db, {
      actor: meta.actor,
      action: 'model_channel.deleted',
      targetType: 'model_channel',
      targetId: id,
      detail: { slug: existing.slug, name: existing.name },
      ip: meta.ip,
      userAgent: meta.userAgent,
    });

    this.hub.broadcastToClients(createWSFrame('channels.updated', { channelId: id, action: 'deleted' }));
    return true;
  }

  /**
   * Evaluates a custom channel's soft token/USD budget after session usage updates and syncs
   * warning/exhausted status into `quota_states` (`modelKey = "channel:<id>"`).
   */
  async evaluateSoftBudget(
    channelId: string,
    hostId: string,
  ): Promise<{
    status: 'normal' | 'warning' | 'exhausted';
    usedPercent: number | null;
    shouldAutoSwitch: boolean;
  }> {
    const row = await this.getRow(channelId);
    if (!row || !row.budgetJson) {
      return { status: 'normal', usedPercent: null, shouldAutoSwitch: false };
    }
    const maxTok = row.budgetJson.maxTokens ?? null;
    const maxCost = row.budgetJson.maxCostUsd ?? null;
    if ((!maxTok || maxTok <= 0) && (!maxCost || maxCost <= 0)) {
      return { status: 'normal', usedPercent: null, shouldAutoSwitch: false };
    }

    const chSessions = await this.db
      .select()
      .from(sessions)
      .where(eq(sessions.channelId, channelId));
    const summary = this.computeChannelUsage(row, chSessions, []);
    const pct = summary.budgetUsedPercent ?? 0;
    const warnAt = row.budgetJson.warnAtPercent ?? 80;
    const status: 'normal' | 'warning' | 'exhausted' =
      pct >= 100 ? 'exhausted' : pct >= warnAt ? 'warning' : 'normal';

    const modelKey = `channel:${row.id}`;
    const [existingQuota] = await this.db
      .select()
      .from(quotaStates)
      .where(
        and(
          eq(quotaStates.hostId, hostId),
          eq(quotaStates.harness, row.carrierHarness),
          eq(quotaStates.modelKey, modelKey),
        ),
      )
      .limit(1);

    const detail = {
      channelId: row.id,
      channelName: row.name,
      period: summary.period,
      totalTokens: summary.totalTokens,
      estimatedCostUsd: summary.estimatedCostUsd,
      maxTokens: maxTok,
      maxCostUsd: maxCost,
    };

    if (existingQuota) {
      // Do not overwrite an explicit passive 429 exhaustion with 'normal'
      if (existingQuota.source === 'passive_event' && existingQuota.status === 'exhausted' && status !== 'exhausted') {
        return { status: 'exhausted', usedPercent: pct, shouldAutoSwitch: false };
      }
      await this.db
        .update(quotaStates)
        .set({
          usedPercent: Math.min(100, pct),
          status,
          source: 'soft_budget',
          detailJson: detail,
          updatedAt: new Date(),
        })
        .where(eq(quotaStates.id, existingQuota.id));
    } else if (status !== 'normal') {
      await this.db.insert(quotaStates).values({
        id: `quo_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        hostId,
        harness: row.carrierHarness,
        modelKey,
        usedPercent: Math.min(100, pct),
        status,
        source: 'soft_budget',
        detailJson: detail,
      });
    }

    return {
      status,
      usedPercent: pct,
      shouldAutoSwitch: status === 'exhausted' && Boolean(row.budgetJson.autoSwitchOnExceed),
    };
  }

  /**
   * Probes `/models` and optional 1-token inference via an online v0.4.0+ Host when available
   * (supporting localhost Ollama / LAN proxies), falling back to SSRF-guarded Cloud HTTPS fetch.
   */
  async probeChannel(input: {
    channelId?: string;
    preferredHostId?: string | 'cloud' | null;
    wireProtocol?: ChannelWireProtocol;
    carrierHarness?: CarrierHarnessKind;
    authMode?: ChannelAuthMode;
    baseUrl?: string;
    apiKey?: string;
    customHeaders?: ChannelHeaderEntry[];
    testModel?: string;
    verifyInference?: boolean;
  }): Promise<ChannelProbeReportPayload & { executedVia: string }> {
    let existing: ModelChannelRow | null = null;
    if (input.channelId) {
      existing = await this.getRow(input.channelId);
      if (!existing) {
        throw new Error('未找到指定的模型渠道');
      }
    }

    const storedCreds = existing ? this.decryptCredentials(existing) : { apiKey: '', customHeaders: [] };
    const wireProtocol: ChannelWireProtocol =
      input.wireProtocol ?? (existing?.wireProtocol as ChannelWireProtocol) ?? 'auto';
    const carrierHarness = input.carrierHarness ?? existing?.carrierHarness ?? 'claude';
    const authMode: ChannelAuthMode =
      input.authMode ?? (existing?.authMode as ChannelAuthMode) ?? 'bearer';
    const baseUrl = (input.baseUrl ?? existing?.baseUrl ?? '').trim();
    const apiKey =
      input.apiKey !== undefined && input.apiKey.trim() !== '' ? input.apiKey.trim() : storedCreds.apiKey;
    const customHeaders =
      input.customHeaders !== undefined ? input.customHeaders : storedCreds.customHeaders;

    // Factory Droid Official Subscription Accounts probe billing directly from Cloud against
    // api.factory.ai, and also attempt live `droid.list_models` discovery via an online host
    // with the channel's `FACTORY_API_KEY` injected, unioning host-discovered + cross-host
    // Droid catalogs + saved channel models so no entitled model is ever dropped.
    if (wireProtocol === 'factory_subscription') {
      const startMs = Date.now();
      const targetBase = normalizeFactoryApiBaseUrl(baseUrl || DEFAULT_FACTORY_API_BASE_URL);
      const billing = await fetchFactoryBillingLimits(targetBase, apiKey);

      let hostDiscovered: ChannelModelDef[] = [];
      let executedVia = 'cloud';
      if (billing.ok && apiKey && input.preferredHostId !== 'cloud') {
        let probeHostId: string | null = null;
        if (
          input.preferredHostId &&
          this.hub.isHostOnline(input.preferredHostId) &&
          this.hub.hasHostCapability(input.preferredHostId, 'channels.probe')
        ) {
          probeHostId = input.preferredHostId;
        } else {
          const allHosts = await this.db.select().from(hosts);
          const hit = allHosts.find(
            (h) =>
              !h.revokedAt &&
              this.hub.isHostOnline(h.id) &&
              this.hub.hasHostCapability(h.id, 'channels.probe'),
          );
          if (hit) probeHostId = hit.id;
        }
        if (probeHostId) {
          const hostRes = await this.hub
            .requestHost<ChannelProbeReportPayload>(
              probeHostId,
              createWSFrame<ChannelProbeCommand>('channel.probe', {
                wireProtocol: 'factory_subscription',
                authMode: 'bearer',
                baseUrl: targetBase,
                apiKey,
              }),
              15_000,
            )
            .catch(() => null);
          if (hostRes && Array.isArray(hostRes.discoveredModels) && hostRes.discoveredModels.length > 0) {
            executedVia = `host:${probeHostId}`;
            hostDiscovered = hostRes.discoveredModels.map((m) => ({
              id: m.id,
              displayName: m.displayName || m.id,
              ...(Array.isArray(m.efforts) && m.efforts.length > 0 ? { efforts: m.efforts } : {}),
              ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
              supportsImageInput: m.supportsImageInput ?? true,
              isDefault: Boolean(m.isDefault),
            }));
          }
        }
      }

      const catalogDroidModels = billing.ok ? await this.resolveDroidCatalogModels() : [];
      const savedExistingModels = Array.isArray(existing?.modelsJson) ? existing.modelsJson : [];
      const mergedLiveDroid = normalizeChannelModels(
        [...hostDiscovered, ...catalogDroidModels],
        'droid',
        'factory_subscription',
        true,
      );
      const mergedChannelModels = billing.ok
        ? mergeFactorySubscriptionModels(savedExistingModels, mergedLiveDroid).slice(0, 200)
        : [];
      const discoveredModels: ModelCatalogEntry[] = mergedChannelModels.map((m) => ({
        id: m.id,
        displayName: m.displayName || m.id,
        provider: 'factory',
        efforts: m.efforts && m.efforts.length > 0 ? m.efforts : ['low', 'medium', 'high'],
        defaultEffort: m.defaultEffort || 'high',
        supportsImageInput: m.supportsImageInput ?? true,
        isDefault: Boolean(m.isDefault),
      }));
      const report: ChannelProbeReportPayload = {
        ok: billing.ok,
        latencyMs: Date.now() - startMs,
        discoveredModels,
        normalizedBaseUrl: billing.normalizedBaseUrl,
        ...(billing.ok && billing.summary
          ? {
              inferenceOk: true,
              inferencePreview: formatFactoryDualPoolPreview(billing.summary),
            }
          : {
              inferenceOk: false,
              error: billing.error || 'Factory 订阅密钥校验失败',
            }),
      };

      if (existing) {
        const updatePayload: Record<string, unknown> = {
          lastProbedAt: new Date(),
          lastProbeOk: report.ok,
          lastProbeError: report.error ?? null,
          updatedAt: new Date(),
        };
        if (billing.ok && mergedChannelModels.length > 0) {
          updatePayload.modelsJson = mergedChannelModels;
        }
        await this.db
          .update(modelChannels)
          .set(updatePayload)
          .where(eq(modelChannels.id, existing.id));
        if (billing.ok && billing.summary) {
          await this.upsertFactorySubscriptionQuotaForHosts(existing, billing.summary);
        }
        if (billing.ok && mergedChannelModels.length > 0) {
          this.hub.broadcastToClients(
            createWSFrame('channels.updated', { channelId: existing.id, action: 'probed' }),
          );
        }
      }
      return { ...report, executedVia };
    }

    let targetHostId: string | null = null;
    if (input.preferredHostId && input.preferredHostId !== 'cloud') {
      if (
        this.hub.isHostOnline(input.preferredHostId) &&
        this.hub.hasHostCapability(input.preferredHostId, 'channels.probe')
      ) {
        targetHostId = input.preferredHostId;
      }
    } else if (input.preferredHostId !== 'cloud') {
      const allHosts = await this.db.select().from(hosts);
      const hit = allHosts.find(
        (h) => !h.revokedAt && this.hub.isHostOnline(h.id) && this.hub.hasHostCapability(h.id, 'channels.probe'),
      );
      if (hit) targetHostId = hit.id;
    }

    const executedVia = targetHostId ? `host:${targetHostId}` : 'cloud';
    const runSingleProbe = async (
      concreteWire: ConcreteChannelWireProtocol,
      overrideTestModel?: string,
    ): Promise<ChannelProbeReportPayload> => {
      const testModel = (overrideTestModel ?? input.testModel)?.trim();
      const cmd: ChannelProbeCommand = {
        wireProtocol: concreteWire,
        authMode,
        baseUrl,
        ...(apiKey ? { apiKey } : {}),
        ...(customHeaders.length > 0 ? { customHeaders } : {}),
        ...(testModel ? { testModel } : {}),
        ...(input.verifyInference !== undefined ? { verifyInference: input.verifyInference } : {}),
      };
      if (targetHostId) {
        const hostReport = await this.hub.requestHost<ChannelProbeReportPayload>(
          targetHostId,
          createWSFrame<ChannelProbeCommand>('channel.probe', cmd),
          25_000,
        );
        if (Array.isArray(hostReport.discoveredModels) && hostReport.discoveredModels.length > 0) {
          hostReport.discoveredModels = hostReport.discoveredModels.map((m) =>
            normalizeHostProbedModelEfforts(
              m,
              carrierHarness as CarrierHarnessKind,
              concreteWire,
            ),
          );
        }
        return hostReport;
      }
      return this.probeDirectlyFromCloud(cmd, carrierHarness as CarrierHarnessKind);
    };

    let report: ChannelProbeReportPayload;
    if (wireProtocol !== 'auto') {
      report = await runSingleProbe(wireProtocol);
    } else {
      const primaryWire = resolveEffectiveWireProtocol('auto', carrierHarness, input.testModel);
      const candidateOrder: ConcreteChannelWireProtocol[] = [primaryWire];
      for (const fallback of [
        'openai_chat_completions',
        'anthropic_messages',
        'openai_responses',
      ] as const) {
        if (!candidateOrder.includes(fallback)) {
          candidateOrder.push(fallback);
        }
      }

      const first = await runSingleProbe(candidateOrder[0]!);
      let bestDiscovered = Array.isArray(first?.discoveredModels) ? first.discoveredModels : [];
      report = first;

      const isAuthFail = typeof first?.error === 'string' && /HTTP 40[13]/.test(first.error);
      if (!first?.ok && !isAuthFail) {
        const discoveredModelId = input.testModel?.trim() || bestDiscovered[0]?.id?.trim();
        const inferredForDiscovered = discoveredModelId
          ? resolveEffectiveWireProtocol('auto', carrierHarness, discoveredModelId)
          : null;
        const retryOrder = candidateOrder.slice(1);
        if (inferredForDiscovered && retryOrder.includes(inferredForDiscovered)) {
          retryOrder.splice(retryOrder.indexOf(inferredForDiscovered), 1);
          retryOrder.unshift(inferredForDiscovered);
        }
        for (const nextWire of retryOrder) {
          const next = await runSingleProbe(nextWire, discoveredModelId);
          const nextModels = Array.isArray(next?.discoveredModels) ? next.discoveredModels : [];
          if (bestDiscovered.length === 0 && nextModels.length > 0) {
            bestDiscovered = nextModels;
          }
          if (next?.ok) {
            report = {
              ...next,
              discoveredModels: nextModels.length > 0 ? nextModels : bestDiscovered,
            };
            break;
          }
          if (typeof next?.error === 'string' && /HTTP 40[13]/.test(next.error)) {
            break;
          }
        }
        if (
          !report.ok &&
          bestDiscovered.length > 0 &&
          (!Array.isArray(report.discoveredModels) || report.discoveredModels.length === 0)
        ) {
          report = { ...report, discoveredModels: bestDiscovered };
        }
      }
    }

    const normalizedReport: ChannelProbeReportPayload = {
      ...report,
      discoveredModels: Array.isArray(report?.discoveredModels) ? report.discoveredModels : [],
      ...(report?.error ? { error: report.error.slice(0, 1200) } : {}),
    };

    if (existing) {
      const updatePayload: Record<string, unknown> = {
        lastProbedAt: new Date(),
        lastProbeOk: normalizedReport.ok,
        lastProbeError: normalizedReport.error ?? null,
        updatedAt: new Date(),
      };
      let modelsPersisted = false;
      if (normalizedReport.ok && normalizedReport.discoveredModels.length > 0) {
        const existingModels = Array.isArray(existing.modelsJson) ? existing.modelsJson : [];
        const existingIds = new Set(existingModels.map((m) => m.id.trim().toLowerCase()));
        const additions: ChannelModelDef[] = [];
        for (const dm of normalizedReport.discoveredModels) {
          const id = (dm?.id ?? '').trim();
          if (!id || existingIds.has(id.toLowerCase())) continue;
          existingIds.add(id.toLowerCase());
          additions.push({
            id,
            displayName: dm.displayName?.trim() || id,
            ...(Array.isArray(dm.efforts) && dm.efforts.length > 0 ? { efforts: dm.efforts } : {}),
            ...(dm.defaultEffort ? { defaultEffort: dm.defaultEffort } : {}),
            supportsImageInput: dm.supportsImageInput ?? true,
            isDefault: existingModels.length === 0 && additions.length === 0,
          });
        }
        if (additions.length > 0) {
          updatePayload.modelsJson = normalizeChannelModels(
            [...existingModels, ...additions].slice(0, 200),
            carrierHarness as CarrierHarnessKind,
            wireProtocol,
          );
          modelsPersisted = true;
        }
      }
      await this.db
        .update(modelChannels)
        .set(updatePayload)
        .where(eq(modelChannels.id, existing.id));
      if (modelsPersisted) {
        this.hub.broadcastToClients(
          createWSFrame('channels.updated', { channelId: existing.id, action: 'probed' }),
        );
      }
    }

    return { ...normalizedReport, executedVia };
  }

  private async probeDirectlyFromCloud(
    cmd: ChannelProbeCommand,
    carrierHarness?: CarrierHarnessKind,
  ): Promise<ChannelProbeReportPayload> {
    const startMs = Date.now();
    await assertSafePublicEndpoint(cmd.baseUrl);

    const headers: Record<string, string> = {
      accept: 'application/json',
    };
    if (cmd.apiKey && cmd.authMode !== 'none') {
      if (cmd.authMode === 'x_api_key') {
        headers['x-api-key'] = cmd.apiKey;
      } else {
        headers.authorization = `Bearer ${cmd.apiKey}`;
      }
    }
    if (cmd.wireProtocol === 'anthropic_messages') {
      headers['anthropic-version'] = '2023-06-01';
    }
    for (const h of cmd.customHeaders ?? []) {
      if (h.key.trim()) headers[h.key.trim()] = h.value;
    }

    const normBase =
      cmd.wireProtocol === 'anthropic_messages'
        ? resolveAnthropicBase(cmd.baseUrl)
        : resolveOpenAiEndpoint(cmd.baseUrl, '').replace(/\/+$/, '');

    const modelUrls =
      cmd.wireProtocol === 'anthropic_messages'
        ? [`${normBase}/v1/models`, resolveOpenAiEndpoint(cmd.baseUrl, '/models')]
        : [resolveOpenAiEndpoint(cmd.baseUrl, '/models')];

    let discovered: ModelCatalogEntry[] = [];
    let modelsReached = false;
    let lastErr = '';

    for (const ep of modelUrls) {
      await assertSafePublicEndpoint(ep);
      try {
        const resp = await fetch(ep, {
          method: 'GET',
          headers,
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        });
        const text = await resp.text();
        if (resp.ok) {
          modelsReached = true;
          discovered = parseDiscoveredModels(text, cmd.wireProtocol, carrierHarness);
          if (discovered.length > 0) break;
        } else if (resp.status === 401 || resp.status === 403) {
          return {
            ok: false,
            latencyMs: Date.now() - startMs,
            discoveredModels: [],
            normalizedBaseUrl: normBase,
            error: `鉴权失败 (HTTP ${resp.status})`,
          };
        } else {
          lastErr = `HTTP ${resp.status}: ${text.slice(0, 180)}`;
        }
      } catch (err) {
        lastErr = (err as Error).message;
      }
    }

    const testModel = cmd.testModel?.trim() || discovered[0]?.id || '';
    let inferenceOk: boolean | undefined;
    let inferencePreview: string | undefined;

    if ((cmd.verifyInference || !modelsReached) && testModel) {
      let infUrl: string;
      let infBody: Record<string, unknown>;
      if (cmd.wireProtocol === 'anthropic_messages') {
        infUrl = `${resolveAnthropicBase(cmd.baseUrl)}/v1/messages`;
        infBody = {
          model: testModel,
          max_tokens: 8,
          messages: [{ role: 'user', content: 'Reply OK' }],
        };
      } else if (cmd.wireProtocol === 'openai_responses') {
        infUrl = resolveOpenAiEndpoint(cmd.baseUrl, '/responses');
        infBody = {
          model: testModel,
          max_output_tokens: 16,
          input: 'Reply OK',
        };
      } else {
        infUrl = resolveOpenAiEndpoint(cmd.baseUrl, '/chat/completions');
        infBody = {
          model: testModel,
          max_tokens: 8,
          messages: [{ role: 'user', content: 'Reply OK' }],
        };
      }
      await assertSafePublicEndpoint(infUrl);
      try {
        const resp = await fetch(infUrl, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(infBody),
          redirect: 'error',
          signal: AbortSignal.timeout(12_000),
        });
        const text = await resp.text();
        inferenceOk = resp.ok;
        if (resp.ok) {
          inferencePreview = text.slice(0, 160);
        } else {
          lastErr = `推理测试失败 (HTTP ${resp.status}): ${text.slice(0, 180)}`;
        }
      } catch (err) {
        inferenceOk = false;
        lastErr = (err as Error).message;
      }
    }

    let ok = modelsReached || inferenceOk === true;
    if (cmd.verifyInference && inferenceOk === false) {
      ok = false;
    }

    return {
      ok,
      latencyMs: Date.now() - startMs,
      discoveredModels: discovered,
      ...(inferenceOk !== undefined ? { inferenceOk } : {}),
      ...(inferencePreview ? { inferencePreview } : {}),
      normalizedBaseUrl: normBase,
      ...(!ok
        ? {
            error:
              lastErr ||
              '未能获取模型列表（若该网关不提供 /models 接口，请手动填写一个模型 ID 后点击测试推理）',
          }
        : {}),
    };
  }
}

function isLegacyGenericThreeTierEfforts(efforts?: readonly string[] | null): boolean {
  if (!Array.isArray(efforts) || efforts.length !== 3) return false;
  return (
    efforts[0]?.trim().toLowerCase() === 'low' &&
    efforts[1]?.trim().toLowerCase() === 'medium' &&
    efforts[2]?.trim().toLowerCase() === 'high'
  );
}

/**
 * Host probes only see wireProtocol (not carrierHarness), so their inferred ladders may include
 * tiers rejected by the carrier CLI (`max` on Codex, `medium` on DSH) or miss carrier-only tiers
 * (`off` on Droid). Reconcile every host-probed model to the same carrier-aware ladder used by
 * direct Cloud probing so Host and Cloud channels store identical effort ladders.
 */
function normalizeHostProbedModelEfforts(
  model: ModelCatalogEntry,
  carrierHarness: CarrierHarnessKind | undefined,
  wireProtocol: ChannelWireProtocol,
): ModelCatalogEntry {
  const rawEfforts = Array.isArray(model.efforts)
    ? model.efforts.map((e) => (typeof e === 'string' ? e.trim() : '')).filter(Boolean)
    : [];
  const inferred = inferChannelModelEffortLadder(model.id, carrierHarness, wireProtocol);
  const matchesCanonical =
    rawEfforts.length === inferred.efforts.length &&
    rawEfforts.every((e, idx) => e.toLowerCase() === inferred.efforts[idx]?.toLowerCase());
  const efforts = matchesCanonical ? rawEfforts : inferred.efforts;
  const defaultEffort =
    model.defaultEffort && efforts.includes(model.defaultEffort)
      ? model.defaultEffort
      : inferred.defaultEffort;
  return { ...model, efforts, defaultEffort };
}

function inferChannelModelEffortLadderDetailed(
  modelId: string,
  carrierHarness?: CarrierHarnessKind | null,
  wireProtocol?: ChannelWireProtocol | null,
): { efforts: string[]; defaultEffort: string; matchedModel: boolean } {
  const norm = (modelId ?? '').trim().toLowerCase();
  const slashIdx = norm.lastIndexOf('/');
  const short = slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm;

  if (
    /(?:^|\/)(?:gpt-4o(?:$|[-.])|gpt-4\.1(?:$|[-.])|gpt-4-turbo|gpt-4(?:$|-(?:0|32k|preview|vision))|gpt-3\.5|claude-3(?:[-.]5|-(?:opus|sonnet|haiku))(?:$|[-.]))/.test(
      short,
    )
  ) {
    return { efforts: ['none'], defaultEffort: 'none', matchedModel: true };
  }

  if (carrierHarness === 'dsh') {
    return { efforts: ['low', 'high', 'max'], defaultEffort: 'high', matchedModel: true };
  }

  if (/(?:claude-(?:opus|sonnet)-5|claude-5|fable)/.test(short)) {
    const efforts =
      carrierHarness === 'droid'
        ? ['off', 'low', 'medium', 'high', 'xhigh', 'max']
        : carrierHarness === 'codex'
          ? ['low', 'medium', 'high', 'xhigh']
          : ['low', 'medium', 'high', 'max'];
    return { efforts, defaultEffort: 'high', matchedModel: true };
  }

  if (short.includes('haiku')) {
    const efforts =
      carrierHarness === 'droid' ? ['off', 'low', 'medium', 'high'] : ['low', 'medium', 'high'];
    return { efforts, defaultEffort: 'high', matchedModel: true };
  }

  if (/(?:claude-(?:opus|sonnet)-4|claude-4|claude-3[.-]7|(?:^|[-/])(?:opus|sonnet)(?:$|[-.]))/.test(short)) {
    const efforts =
      carrierHarness === 'droid'
        ? ['off', 'low', 'medium', 'high', 'max']
        : carrierHarness === 'codex'
          ? ['low', 'medium', 'high', 'xhigh']
          : ['low', 'medium', 'high', 'max'];
    return { efforts, defaultEffort: 'high', matchedModel: true };
  }

  if (/(?:gpt-5\.[2-9]|gpt-5-[2-9]|gpt-6|codex)/.test(short)) {
    const efforts =
      carrierHarness === 'droid'
        ? ['off', 'low', 'medium', 'high', 'xhigh']
        : carrierHarness === 'codex' || wireProtocol === 'openai_responses'
          ? ['none', 'low', 'medium', 'high', 'xhigh']
          : ['low', 'medium', 'high', 'xhigh'];
    return { efforts, defaultEffort: 'high', matchedModel: true };
  }

  if (/(?:gpt-5(?:$|[.-][01]|-mini|-nano|-pro)|(?:^|\/)o[134](?:$|-))/.test(short)) {
    if (/(?:^|-)pro(?:$|-)/.test(short)) {
      return { efforts: ['medium', 'high', 'xhigh'], defaultEffort: 'high', matchedModel: true };
    }
    return { efforts: ['low', 'medium', 'high'], defaultEffort: 'high', matchedModel: true };
  }

  if (short.includes('gemini')) {
    if (short.includes('flash-lite') || short.includes('flash_lite')) {
      return { efforts: ['off', 'low', 'medium', 'high'], defaultEffort: 'high', matchedModel: true };
    }
    if (/(?:neon|carbon|hydrogen|helium|2[.-]5-pro|3(?:\.[01])?-pro)/.test(short)) {
      const efforts =
        carrierHarness === 'droid'
          ? ['low', 'medium', 'high']
          : ['low', 'medium', 'high', 'xhigh'];
      return { efforts, defaultEffort: 'high', matchedModel: true };
    }
    return { efforts: ['low', 'medium', 'high'], defaultEffort: 'high', matchedModel: true };
  }

  if (/(?:deepseek|qwen-?[34]|qwq|glm-(?:4\.[6-9]|5)|kimi-k[2-9]|minimax-m[23])/.test(short)) {
    const alwaysReasoning = /(?:reasoner|-r1(?:$|-)|qwq)/.test(short) || carrierHarness === 'claude';
    const efforts = alwaysReasoning ? ['low', 'medium', 'high'] : ['off', 'low', 'medium', 'high'];
    return { efforts, defaultEffort: 'high', matchedModel: true };
  }

  if (carrierHarness === 'claude') {
    return { efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', matchedModel: false };
  }
  if (carrierHarness === 'codex') {
    return { efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', matchedModel: false };
  }
  return { efforts: ['low', 'medium', 'high'], defaultEffort: 'high', matchedModel: false };
}

export function inferChannelModelEffortLadder(
  modelId: string,
  carrierHarness?: CarrierHarnessKind | null,
  wireProtocol?: ChannelWireProtocol | null,
): { efforts: string[]; defaultEffort: string } {
  const { efforts, defaultEffort } = inferChannelModelEffortLadderDetailed(
    modelId,
    carrierHarness,
    wireProtocol,
  );
  return { efforts, defaultEffort };
}

function mergeFactorySubscriptionModels(
  savedModels: ChannelModelDef[],
  liveDroidModels: ChannelModelDef[],
): ChannelModelDef[] {
  const stripDate = (id: string) => id.trim().toLowerCase().replace(/-(?:20\d{6}|\d{4})$/, '');
  const savedDefaultId = savedModels.find((m) => m.isDefault)?.id?.trim().toLowerCase() ?? '';
  const savedDefaultBase = savedDefaultId ? stripDate(savedDefaultId) : '';

  const liveById = new Map<string, ChannelModelDef>();
  for (const lm of liveDroidModels) {
    const id = (lm?.id ?? '').trim();
    if (!id) continue;
    const key = id.toLowerCase();
    if (!liveById.has(key)) liveById.set(key, lm);
  }

  const out: ChannelModelDef[] = [];
  const seen = new Set<string>();

  // 1. Preserve every explicitly saved channel model (e.g. deepseek-v4.1-flash-1017), enriching
  // its effort ladder from authoritative live RPC metadata when the saved entry used generic 3-tier efforts.
  for (const sm of savedModels) {
    const id = (sm?.id ?? '').trim();
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const liveHit = liveById.get(key);
    const liveHasAuthEfforts =
      Boolean(liveHit?.efforts && liveHit.efforts.length > 0) &&
      !isLegacyGenericThreeTierEfforts(liveHit?.efforts);
    const savedHasCustomEfforts =
      Boolean(sm.efforts && sm.efforts.length > 0) && !isLegacyGenericThreeTierEfforts(sm.efforts);
    const inferred = inferChannelModelEffortLadder(id, 'droid', 'factory_subscription');
    const efforts = liveHasAuthEfforts
      ? [...liveHit!.efforts!]
      : savedHasCustomEfforts
        ? [...sm.efforts!]
        : inferred.efforts;
    const prefDefaultEff =
      (liveHasAuthEfforts ? liveHit?.defaultEffort : undefined) || sm.defaultEffort || inferred.defaultEffort;
    const defaultEffort = efforts.includes(prefDefaultEff) ? prefDefaultEff : inferred.defaultEffort;

    const savedDisp = sm.displayName?.trim() || '';
    const liveDisp = liveHit?.displayName?.trim() || '';
    const displayName =
      savedDisp && (savedDisp.includes('Droid Core') || !liveDisp || liveDisp.toLowerCase() === key)
        ? savedDisp
        : liveDisp || savedDisp || id;

    out.push({
      ...sm,
      id,
      displayName,
      efforts,
      defaultEffort,
      supportsImageInput: liveHit?.supportsImageInput ?? sm.supportsImageInput ?? true,
      isDefault: false,
    });
  }

  // 2. Append every additional live Droid catalog model across hosts & fallback baselines.
  for (const lm of liveDroidModels) {
    const id = (lm?.id ?? '').trim();
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      ...lm,
      id,
      displayName: lm.displayName?.trim() || id,
      isDefault: false,
    });
  }

  // 3. Exact-ID default priority first, then date-stripped fallback, then first live/saved entry.
  if (out.length > 0) {
    let defaultHit = savedDefaultId
      ? out.find((m) => m.id.toLowerCase() === savedDefaultId)
      : undefined;
    if (!defaultHit && savedDefaultBase) {
      defaultHit = out.find((m) => stripDate(m.id) === savedDefaultBase);
    }
    if (!defaultHit) {
      const liveDefId = liveDroidModels.find((m) => m.isDefault)?.id?.toLowerCase();
      defaultHit = (liveDefId ? out.find((m) => m.id.toLowerCase() === liveDefId) : undefined) ?? out[0];
    }
    if (defaultHit) defaultHit.isDefault = true;
  }

  return out;
}

function normalizeChannelModels(
  raw: ChannelModelDef[],
  carrierHarness?: CarrierHarnessKind,
  wireProtocol?: ChannelWireProtocol,
  preserveAuthoritativeEfforts = false,
): ChannelModelDef[] {
  const seen = new Set<string>();
  const out: ChannelModelDef[] = [];
  for (const item of raw) {
    const id = (item?.id ?? '').trim();
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const providedEfforts = Array.isArray(item.efforts)
      ? item.efforts.filter((e) => typeof e === 'string' && e.trim())
      : [];
    const inferred = inferChannelModelEffortLadderDetailed(id, carrierHarness, wireProtocol);
    // Preserve explicit custom-model effort ladders (e.g. `alpha-gpt` configured with `['low','medium','high']`),
    // while still upgrading legacy 3-tier placeholders for recognized model families (e.g. `gpt-5.4`, `claude-opus-4-6`).
    const shouldUpgradeLegacyThreeTier =
      !preserveAuthoritativeEfforts &&
      inferred.matchedModel &&
      isLegacyGenericThreeTierEfforts(providedEfforts);
    const efforts =
      providedEfforts.length > 0 && !shouldUpgradeLegacyThreeTier
        ? providedEfforts
        : inferred.efforts;
    const rawDefault = item.defaultEffort?.trim() || '';
    const defaultEffort = efforts.includes(rawDefault) ? rawDefault : inferred.defaultEffort;
    out.push({
      id,
      displayName: item.displayName?.trim() || id,
      efforts,
      defaultEffort,
      supportsImageInput: item.supportsImageInput ?? true,
      ...(typeof item.contextWindowTokens === 'number' && item.contextWindowTokens > 0
        ? { contextWindowTokens: item.contextWindowTokens }
        : {}),
      ...(typeof item.inputPricePer1M === 'number' && item.inputPricePer1M >= 0
        ? { inputPricePer1M: item.inputPricePer1M }
        : {}),
      ...(typeof item.outputPricePer1M === 'number' && item.outputPricePer1M >= 0
        ? { outputPricePer1M: item.outputPricePer1M }
        : {}),
      isDefault: Boolean(item.isDefault),
    });
  }
  if (out.length > 0 && !out.some((m) => m.isDefault)) {
    out[0]!.isDefault = true;
  }
  return out;
}

function parseDiscoveredModels(
  rawText: string,
  wireProtocol: ChannelWireProtocol,
  carrierHarness?: CarrierHarnessKind,
): ModelCatalogEntry[] {
  let items: Array<Record<string, unknown>> = [];
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (Array.isArray(parsed)) {
      items = parsed as Array<Record<string, unknown>>;
    } else if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      if (Array.isArray(obj.data)) items = obj.data as Array<Record<string, unknown>>;
      else if (Array.isArray(obj.models)) items = obj.models as Array<Record<string, unknown>>;
    }
  } catch {
    return [];
  }

  const provider =
    wireProtocol === 'anthropic_messages'
      ? 'anthropic'
      : wireProtocol === 'openai_responses'
        ? 'openai'
        : 'custom';
  const seen = new Set<string>();
  const out: ModelCatalogEntry[] = [];

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id ?? item.name ?? item.model ?? '').trim();
    if (!id || seen.has(id.toLowerCase())) continue;
    seen.add(id.toLowerCase());
    const displayName = String(item.display_name ?? item.displayName ?? item.name ?? id).trim() || id;
    const inferred = inferChannelModelEffortLadder(id, carrierHarness, wireProtocol);
    out.push({
      id,
      displayName,
      provider,
      ...(typeof item.description === 'string' && item.description ? { description: item.description } : {}),
      efforts: inferred.efforts,
      defaultEffort: inferred.defaultEffort,
      supportsImageInput: true,
    });
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  if (out.length > 0) {
    out[0]!.isDefault = true;
  }
  return out;
}
