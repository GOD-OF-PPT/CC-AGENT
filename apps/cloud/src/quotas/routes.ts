import crypto from 'node:crypto';
import { createWSFrame, type QuotaSnapshotItem, type WSFrame } from '@cc-agent/protocol';
import { and, desc, eq, exists, isNull, lte, notExists, or, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/service.js';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp } from '../auth/session.js';
import type { AppDb } from '../db/index.js';
import { hosts, modelGroups, quotaStates } from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';
import type { PushService } from '../push/service.js';
import { evaluateSharedQuotaProtection } from '../workflows/engine.js';

export interface ModelGroupMember {
  harness: string;
  channelId?: string | null;
  model: string;
  effort: string;
}

export const DEFAULT_MODEL_GROUPS: Array<{ slug: string; name: string; kind: string; members: ModelGroupMember[] }> = [
  {
    slug: 'opus-5.5',
    name: 'Claude Opus 5.5 三家等价组 (D37)',
    kind: 'equivalence',
    members: [
      { harness: 'claude', model: 'opus', effort: 'high' },
      { harness: 'droid', model: 'claude-opus-5-5', effort: 'high' },
      { harness: 'antigravity', model: 'claude-opus-5-5', effort: 'high' },
    ],
  },
  {
    slug: 'default-fallback',
    name: '默认编码备选链 (D33 / D38)',
    kind: 'fallback_chain',
    members: [
      { harness: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' },
      { harness: 'antigravity', model: 'gemini-4-neon', effort: 'high' },
      { harness: 'droid', model: 'claude-opus-5-5', effort: 'high' },
    ],
  },
];

/**
 * Detects false-positive passive quota exhaustion reports emitted by legacy cc-host
 * adapters (e.g. matching "429" inside a hex toolCallId on a normal `tool_call_update`,
 * or matching "rate_limit" in normal assistant/user message text).
 */
export function isBogusPassiveQuotaDetail(detail: unknown): boolean {
  if (!detail || typeof detail !== 'object') return false;
  const obj = detail as Record<string, unknown>;

  if (obj.update && typeof obj.update === 'object') {
    const upd = obj.update as Record<string, unknown>;
    const kind = typeof upd.sessionUpdate === 'string' ? upd.sessionUpdate.trim() : '';
    if (kind && kind !== 'error') {
      return true;
    }
  }

  if (typeof obj.type === 'string') {
    const t = obj.type.trim();
    if (
      t === 'assistant' ||
      t === 'user' ||
      t === 'system' ||
      t === 'stream_event' ||
      t === 'control_request'
    ) {
      return true;
    }
    if (t === 'result' && obj.is_error === false) {
      return true;
    }
  }

  return false;
}

export function normalizeQuotaModelKey(harness: string, modelKey: string): string {
  const trimmed = (modelKey ?? '').trim();
  if (trimmed.toLowerCase().startsWith('channel:')) {
    return trimmed;
  }
  if (harness === 'codex') {
    const low = trimmed.toLowerCase();
    if (!low || low === 'gpt-6.2-sol' || low === 'codex' || low === 'codex-account' || low === 'account') {
      return 'codex-account';
    }
  }
  return trimmed || harness;
}

const STICKY_ACCOUNT_QUOTA_META_KEYS = [
  'accountEmail',
  'accountType',
  'workspaceName',
  'accountId',
  'userId',
  'subscriptionActiveStart',
  'subscriptionActiveUntil',
  'resetCredits',
  'credits',
  'individualLimit',
  'ordinaryUsageAllowed',
  'extraBuckets',
  'accountMetaSampledAt',
  'planType',
  'providerMode',
  'customProvider',
  'localChatgptAuth',
  'rpcMismatch',
] as const;

const PROVIDER_META_ONLY_KEYS = [
  'providerMode',
  'customProvider',
  'localChatgptAuth',
  'accountMetaSampledAt',
] as const;

export function isPaidCodexPlanType(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const low = raw.trim().toLowerCase();
  return low !== '' && low !== 'free' && low !== 'unknown' && low !== 'guest';
}

const PAID_SESSION_GUARD_WINDOW_MS = 24 * 60 * 60 * 1000;

type QuotaRow = typeof quotaStates.$inferSelect;

function isFreeCodexAccountRpc(item: QuotaSnapshotItem, detail: Record<string, unknown>): boolean {
  return (
    item.harness === 'codex' &&
    normalizeQuotaModelKey(item.harness, item.modelKey) === 'codex-account' &&
    item.source === 'active_rpc' &&
    typeof detail.planType === 'string' &&
    detail.planType.trim().toLowerCase() === 'free'
  );
}

export function isContradictoryFreeCodexRpc(
  existingSource: string,
  existingDetail: unknown,
  existingUpdatedAtMs: number,
  incomingItem: QuotaSnapshotItem,
  incomingDetail: Record<string, unknown>,
  nowMs = Date.now(),
  existingState?: Pick<QuotaRow, 'status' | 'resetAt'>,
): boolean {
  if (!isFreeCodexAccountRpc(incomingItem, incomingDetail)) return false;
  if (!existingDetail || typeof existingDetail !== 'object' || Array.isArray(existingDetail)) {
    return false;
  }
  const cur = existingDetail as Record<string, unknown>;
  if (!isPaidCodexPlanType(cur.planType)) {
    return false;
  }
  if (cur.providerMode === 'custom' || cur.customProvider) return true;
  if (existingState?.status === 'exhausted') {
    return !existingState.resetAt || existingState.resetAt.getTime() > nowMs;
  }
  if (existingSource !== 'local_transcript' && existingSource !== 'active_push') return false;

  const sampledMs = typeof cur.sampledAt === 'string' ? Date.parse(cur.sampledAt) : Number.NaN;
  const evidenceMs = Number.isFinite(sampledMs) ? sampledMs : existingUpdatedAtMs;
  return nowMs - evidenceMs <= PAID_SESSION_GUARD_WINDOW_MS;
}

function inQuotaCooldown(row: QuotaRow | undefined, nowMs: number): boolean {
  return row?.status === 'exhausted' &&
    (row.resetAt?.getTime() ?? row.updatedAt.getTime() + 5 * 60_000) > nowMs;
}

const quotaSeverity: Record<string, number> = { unknown: 0, normal: 1, warning: 2, exhausted: 3 };

function admitsTranscript(
  current: QuotaRow,
  item: QuotaSnapshotItem,
  detail: Record<string, unknown>,
  sampledMs: number,
  resetAt: Date | null,
  nowMs: number,
): boolean {
  if (!Number.isFinite(sampledMs) || sampledMs <= 0) return false;
  const previous = current.detailJson ?? {};
  const parsed = typeof previous.sampledAt === 'string' ? Date.parse(previous.sampledAt) : NaN;
  const updatedMs = current.updatedAt.getTime();
  // A workflow 429 carries forward the previous snapshot's sampledAt.
  const previousMs = Number.isFinite(parsed) ? parsed : updatedMs;
  const evidenceMs = current.source === 'passive_event' ? Math.max(previousMs, updatedMs) : previousMs;
  const healsFreeRpc = item.harness === 'codex' && current.source === 'active_rpc' &&
    current.status !== 'exhausted' && typeof previous.planType === 'string' &&
    previous.planType.trim().toLowerCase() === 'free' && isPaidCodexPlanType(detail.planType) &&
    nowMs - sampledMs <= PAID_SESSION_GUARD_WINDOW_MS;
  if (sampledMs < evidenceMs && !healsFreeRpc) return false;
  if (Math.floor(sampledMs / 1000) === Math.floor(evidenceMs / 1000)) {
    const used = item.usedPercent ?? current.usedPercent;
    if (quotaSeverity[item.status] < quotaSeverity[current.status]) return false;
    if (used != null && current.usedPercent != null && used < current.usedPercent) return false;
    if (!healsFreeRpc && sampledMs === evidenceMs && item.status === current.status && used === current.usedPercent &&
        (resetAt ?? current.resetAt)?.getTime() === current.resetAt?.getTime()) return false;
  }
  return true;
}

function unchangedQuota(row: QuotaRow) {
  // PostgreSQL defaults can have sub-millisecond precision. Compare at the precision read by Date.
  return and(
    eq(quotaStates.id, row.id),
    eq(quotaStates.status, row.status),
    eq(quotaStates.source, row.source),
    eq(quotaStates.detailJson, row.detailJson),
    sql`${quotaStates.usedPercent} is not distinct from ${row.usedPercent}`,
    sql`date_trunc('milliseconds', ${quotaStates.resetAt}) is not distinct from ${row.resetAt?.toISOString() ?? null}::timestamptz`,
    sql`date_trunc('milliseconds', ${quotaStates.updatedAt}) = ${row.updatedAt.toISOString()}::timestamptz`,
  );
}

function freeRpcMismatch(item: QuotaSnapshotItem, detail: Record<string, unknown>) {
  const mismatch: Record<string, unknown> = {
    reason: 'paid_session_contradicts_free_rpc',
    ignoredPlanType: 'free',
    ignoredUsedPercent: item.usedPercent ?? 0,
    detectedAt: new Date().toISOString(),
  };
  if (typeof detail.windowDurationMins === 'number') {
    mismatch.ignoredWindowDurationMins = detail.windowDurationMins;
  }
  if (typeof detail.accountEmail === 'string' && detail.accountEmail.trim()) {
    mismatch.ignoredAccountEmail = detail.accountEmail.trim();
  }
  return mismatch;
}

/**
 * Merges incoming quota detail with previously stored sticky account & reset-credit metadata.
 * - `active_rpc` snapshots are authoritative for account metadata (so switching accounts clears stale fields).
 * - Non-RPC snapshots (`local_transcript`, `active_push`, `passive_event`) carry forward missing account
 *   email, workspace name, subscription validity, reset cards, credits, and extra buckets.
 */
export function mergeQuotaDetailWithStickyMeta(
  existingDetail: unknown,
  incomingDetail: Record<string, unknown>,
  incomingSource: string,
): Record<string, unknown> {
  if (incomingSource === 'active_rpc') {
    return { ...incomingDetail };
  }
  if (!existingDetail || typeof existingDetail !== 'object' || Array.isArray(existingDetail)) {
    return { ...incomingDetail };
  }
  const prev = existingDetail as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...incomingDetail };
  for (const key of STICKY_ACCOUNT_QUOTA_META_KEYS) {
    if (merged[key] === undefined && prev[key] !== undefined) {
      merged[key] = prev[key];
    }
  }
  return merged;
}

export class QuotaService {
  private readonly db: AppDb;
  private readonly hub: HostHub;
  private readonly push: PushService;
  private readonly refreshHooks: Array<() => Promise<void>> = [];
  private readonly lastPollAtByHost = new Map<string, number>();
  private periodicTimer: NodeJS.Timeout | null = null;

  constructor(db: AppDb, hub: HostHub, push: PushService) {
    this.db = db;
    this.hub = hub;
    this.push = push;
    this.hub.setHostFrameHandler((hostId, frame) => this.handleHostFrame(hostId, frame));
    if (typeof this.hub.onHostOnline === 'function') {
      this.hub.onHostOnline((hostId) => {
        const timer = setTimeout(() => {
          this.requestHostQuotaPoll(hostId, { minIntervalMs: 0 });
        }, 1500);
        if (typeof timer.unref === 'function') timer.unref();
      });
    }
  }

  requestHostQuotaPoll(hostId: string, opts?: { minIntervalMs?: number }): boolean {
    if (!this.hub.isHostOnline(hostId)) return false;
    const minIntervalMs = opts?.minIntervalMs ?? 45_000;
    const now = Date.now();
    const prev = this.lastPollAtByHost.get(hostId) ?? 0;
    if (minIntervalMs > 0 && now - prev < minIntervalMs) {
      return false;
    }
    this.lastPollAtByHost.set(hostId, now);
    this.hub.sendToHost(hostId, createWSFrame('quota.poll', {}));
    return true;
  }

  startPeriodicPolling(intervalMs = 3 * 60_000): void {
    this.stop();
    if (intervalMs <= 0) return;
    this.periodicTimer = setInterval(() => {
      void this.db
        .select({ id: hosts.id })
        .from(hosts)
        .where(eq(hosts.online, true))
        .then((rows) => {
          for (const row of rows) {
            this.requestHostQuotaPoll(row.id, { minIntervalMs: 60_000 });
          }
        })
        .catch(() => {});
      void this.runRefreshHooks().catch(() => {});
    }, intervalMs);
    this.periodicTimer.unref?.();
  }

  stop(): void {
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
  }

  onRefreshRequest(fn: () => Promise<void>): void {
    this.refreshHooks.push(fn);
  }

  async runRefreshHooks(): Promise<void> {
    await Promise.all(this.refreshHooks.map((fn) => fn().catch(() => {})));
  }

  async migrateLegacyCodexQuotas(): Promise<number> {
    const legacyRows = await this.db
      .select()
      .from(quotaStates)
      .where(and(eq(quotaStates.harness, 'codex'), eq(quotaStates.modelKey, 'gpt-6.2-sol')));
    if (legacyRows.length === 0) return 0;

    let migrated = 0;
    for (const row of legacyRows) {
      const [canonical] = await this.db
        .select()
        .from(quotaStates)
        .where(
          and(
            eq(quotaStates.hostId, row.hostId),
            eq(quotaStates.harness, 'codex'),
            eq(quotaStates.modelKey, 'codex-account'),
          ),
        )
        .limit(1);

      if (canonical) {
        const legacyMs =
          row.updatedAt instanceof Date ? row.updatedAt.getTime() : Date.parse(String(row.updatedAt)) || 0;
        const canonicalMs =
          canonical.updatedAt instanceof Date
            ? canonical.updatedAt.getTime()
            : Date.parse(String(canonical.updatedAt)) || 0;
        if (legacyMs > canonicalMs) {
          await this.db
            .update(quotaStates)
            .set({
              usedPercent: row.usedPercent,
              status: row.status,
              resetAt: row.resetAt,
              source: row.source,
              detailJson: row.detailJson,
              updatedAt: row.updatedAt,
            })
            .where(eq(quotaStates.id, canonical.id));
        }
        await this.db.delete(quotaStates).where(eq(quotaStates.id, row.id));
      } else {
        await this.db
          .update(quotaStates)
          .set({ modelKey: 'codex-account' })
          .where(eq(quotaStates.id, row.id));
      }
      migrated += 1;
    }
    return migrated;
  }

  async pruneBogusPassiveQuotas(): Promise<number> {
    const rows = await this.db
      .select()
      .from(quotaStates)
      .where(eq(quotaStates.source, 'passive_event'));
    if (rows.length === 0) return 0;

    const nowMs = Date.now();
    let pruned = 0;
    for (const row of rows) {
      const expired =
        row.resetAt instanceof Date &&
        !Number.isNaN(row.resetAt.getTime()) &&
        row.resetAt.getTime() <= nowMs;
      if (isBogusPassiveQuotaDetail(row.detailJson) || expired) {
        await this.db.delete(quotaStates).where(eq(quotaStates.id, row.id));
        pruned += 1;
      }
    }
    return pruned;
  }

  async seedDefaults(): Promise<void> {
    for (const grp of DEFAULT_MODEL_GROUPS) {
      await this.db
        .insert(modelGroups)
        .values({
          id: `grp_${grp.slug.replace(/[^a-z0-9]/g, '_')}`,
          slug: grp.slug,
          name: grp.name,
          kind: grp.kind,
          membersJson: grp.members,
        })
        .onConflictDoNothing({ target: modelGroups.slug });
    }
    await this.pruneBogusPassiveQuotas().catch(() => {});
    await this.migrateLegacyCodexQuotas().catch(() => {});
  }

  private async handleHostFrame(hostId: string, frame: WSFrame): Promise<void> {
    if (frame.type !== 'quota.report') return;
    const body = (frame.payload ?? {}) as { items?: QuotaSnapshotItem[] };
    const items = Array.isArray(body.items) ? body.items : [];
    for (const item of items) {
      if (item.harness === 'codex') {
        const d =
          item.detail && typeof item.detail === 'object' && !Array.isArray(item.detail)
            ? (item.detail as Record<string, unknown>)
            : {};
        const cp =
          d.customProvider && typeof d.customProvider === 'object' && !Array.isArray(d.customProvider)
            ? (d.customProvider as Record<string, unknown>)
            : null;
        console.log(
          `[cc-cloud] codex quota.report host=${hostId} source=${item.source} plan=${String(d.planType ?? '-')} used=${item.usedPercent ?? '-'} winMins=${String(d.windowDurationMins ?? '-')} meta=${Boolean(d.accountMetaSampledAt)} customProvider=${cp ? String(cp.id ?? 'custom') : '-'}`,
        );
      }
      await this.upsertQuota(hostId, item);
    }
  }

  async upsertQuota(hostId: string, rawItem: QuotaSnapshotItem): Promise<void> {
    if (rawItem.source === 'passive_event' && isBogusPassiveQuotaDetail(rawItem.detail)) {
      return;
    }
    const modelKey = normalizeQuotaModelKey(rawItem.harness, rawItem.modelKey);
    const now = new Date();
    const rawDetail =
      rawItem.detail && typeof rawItem.detail === 'object' && !Array.isArray(rawItem.detail)
        ? { ...(rawItem.detail as Record<string, unknown>) }
        : {};
    const parsedIncomingSampleMs =
      typeof rawDetail.sampledAt === 'string' ? Date.parse(rawDetail.sampledAt) : Number.NaN;
    const incomingSampledMs = Number.isFinite(parsedIncomingSampleMs)
      ? parsedIncomingSampleMs
      : rawItem.source === 'local_transcript'
        ? 0
        : now.getTime();
    if (!rawDetail.sampledAt && incomingSampledMs > 0) {
      rawDetail.sampledAt = new Date(incomingSampledMs).toISOString();
    }

    const item: QuotaSnapshotItem = {
      ...rawItem,
      modelKey,
      detail: rawDetail,
    };
    const resetAt = item.resetAt ? new Date(item.resetAt) : null;
    const validResetAt = resetAt && !Number.isNaN(resetAt.getTime()) ? resetAt : null;

    const pool = and(
      eq(quotaStates.hostId, hostId),
      eq(quotaStates.harness, item.harness),
      eq(quotaStates.modelKey, modelKey),
    );
    const readQuota = () => this.db.select().from(quotaStates).where(pool).limit(1);
    let [current] = await readQuota();

    // Metadata-only custom provider report from upgraded cc-host: enrich existing detail
    // without touching real gateway quota percentages, planType, resetAt, or sampledAt.
    if (item.source === 'provider_meta') {
      const target = [quotaStates.hostId, quotaStates.harness, quotaStates.modelKey];
      const mergeProviderMeta = (base: unknown) => {
        const detail =
          base && typeof base === 'object' && !Array.isArray(base)
            ? { ...(base as Record<string, unknown>) }
            : {};
        for (const key of PROVIDER_META_ONLY_KEYS) {
          if (rawDetail[key] !== undefined) {
            detail[key] = rawDetail[key];
          }
        }
        delete detail.rpcMismatch;
        return detail;
      };

      for (;;) {
        if (current) {
          const cur = current;
          const curDetail = mergeProviderMeta(cur.detailJson);
          const [saved] = await this.db
            .update(quotaStates)
            .set({
              detailJson: curDetail,
              updatedAt: now,
            })
            .where(and(eq(quotaStates.id, cur.id), unchangedQuota(cur)))
            .returning();
          if (!saved) {
            [current] = await readQuota();
            continue;
          }
          this.hub.broadcastToClients(
            createWSFrame('quota.report', {
              hostId,
              item: {
                harness: saved.harness as QuotaSnapshotItem['harness'],
                modelKey: saved.modelKey,
                usedPercent: saved.usedPercent ?? undefined,
                status: saved.status as QuotaSnapshotItem['status'],
                resetAt: saved.resetAt instanceof Date ? saved.resetAt.toISOString() : undefined,
                source: saved.source,
                detail: saved.detailJson,
              },
            }),
          );
          return;
        }

        const metaDetail = mergeProviderMeta(undefined);
        const [saved] = await this.db
          .insert(quotaStates)
          .values({
            id: `qst_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
            hostId,
            harness: item.harness,
            modelKey,
            usedPercent: null,
            status: 'unknown',
            resetAt: null,
            source: 'provider_meta',
            detailJson: metaDetail,
            updatedAt: now,
          })
          .onConflictDoNothing({ target })
          .returning();
        if (!saved) {
          // A concurrent paid snapshot won the first insert; re-read and merge via the metadata whitelist.
          [current] = await readQuota();
          continue;
        }
        this.hub.broadcastToClients(
          createWSFrame('quota.report', {
            hostId,
            item: {
              ...item,
              usedPercent: undefined,
              status: 'unknown',
              detail: saved.detailJson,
            },
          }),
        );
        return;
      }
    }

    const estimate = item.source === 'passive_stats' || item.source === 'local_transcript_est';
    const siblingKey = modelKey === 'opus' ? 'claude-account' : 'opus';
    const siblingPool = item.harness === 'claude' && (modelKey === 'opus' || modelKey === 'claude-account') && and(
      eq(quotaStates.hostId, hostId),
      eq(quotaStates.harness, item.harness),
      eq(quotaStates.modelKey, siblingKey),
    );
    const freeRpc = isFreeCodexAccountRpc(item, rawDetail);
    const target = [quotaStates.hostId, quotaStates.harness, quotaStates.modelKey];
    let broadcastItem: QuotaSnapshotItem;
    let sibling: QuotaRow | undefined;
    for (;;) {
      // Both insert and update conflicts must re-evaluate admission against the winning evidence.
      if (estimate && siblingPool) {
        [sibling] = await this.db.select().from(quotaStates).where(siblingPool).limit(1);
      }
      const writeTime = new Date();
      const nowMs = writeTime.getTime();
      if (estimate && (inQuotaCooldown(current, nowMs) || inQuotaCooldown(sibling, nowMs))) return;
      if (current && item.source === 'local_transcript' &&
          !admitsTranscript(current, item, rawDetail, incomingSampledMs, validResetAt, nowMs)) return;

      // Include the other alias in the CAS even when it was absent at admission.
      const siblingCas = estimate && siblingPool
        ? sibling
          ? exists(this.db.select().from(quotaStates).where(and(siblingPool, unchangedQuota(sibling))))
          : notExists(this.db.select().from(quotaStates).where(siblingPool))
        : undefined;
      const detailJson = mergeQuotaDetailWithStickyMeta(current?.detailJson, rawDetail, item.source);
      // A bare 429 starts a new cooldown unless the previous window is still active.
      let nextResetAt = validResetAt ?? current?.resetAt ?? null;
      if (item.source === 'passive_event' && item.status === 'exhausted' && !validResetAt &&
          nextResetAt && nextResetAt.getTime() <= nowMs) {
        nextResetAt = null;
      }
      const values = {
        usedPercent: item.usedPercent ?? current?.usedPercent ?? null,
        status: item.status,
        resetAt: nextResetAt,
        source: item.source,
        detailJson,
        updatedAt: writeTime,
      };
      const insert = () => {
        const id = `qst_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
        const query = this.db.insert(quotaStates);
        if (!siblingCas) return query.values({ id, hostId, harness: item.harness, modelKey, ...values });
        return query.select(sql`select ${id}, ${hostId}, ${item.harness}, ${modelKey},
          ${values.usedPercent}, ${values.status}, ${values.resetAt?.toISOString() ?? null},
          ${values.source}, ${sql.param(detailJson, quotaStates.detailJson)}, ${writeTime.toISOString()}
          where ${siblingCas}`);
      };
      const guarded = freeRpc && current && isContradictoryFreeCodexRpc(
        current.source,
        current.detailJson,
        current.updatedAt.getTime(),
        item,
        rawDetail,
        nowMs,
        current,
      );
      const changes = guarded
        ? { detailJson: { ...current.detailJson, rpcMismatch: freeRpcMismatch(item, rawDetail) } }
        : values;
      const [saved] = current
        ? await this.db.update(quotaStates)
            .set(changes)
            .where(and(pool, unchangedQuota(current), siblingCas))
            .returning()
        : await insert().onConflictDoNothing({ target }).returning();
      if (!saved) {
        [current] = await readQuota();
        continue;
      }
      broadcastItem = {
        harness: item.harness,
        modelKey: saved.modelKey,
        usedPercent: saved.usedPercent ?? undefined,
        status: saved.status as QuotaSnapshotItem['status'],
        resetAt: saved.resetAt?.toISOString(),
        source: saved.source,
        detail: saved.detailJson,
      };
      if (guarded) {
        this.hub.broadcastToClients(createWSFrame('quota.report', { hostId, item: broadcastItem }));
        return;
      }
      break;
    }

    // Estimates may reconcile only the expired sibling they observed before the write.
    if (siblingPool && item.status === 'normal' && (!estimate || sibling?.status === 'exhausted')) {
      await this.db
        .update(quotaStates)
        .set({
          status: 'normal',
          usedPercent: item.usedPercent ?? null,
          updatedAt: new Date(),
        })
        .where(and(
          siblingPool,
          eq(quotaStates.status, 'exhausted'),
          estimate && sibling ? unchangedQuota(sibling) : undefined,
          or(isNull(quotaStates.resetAt), lte(quotaStates.resetAt, new Date())),
        ));
    }

    if ((item.status === 'warning' || item.status === 'exhausted') && current?.status !== item.status) {
      await this.push.notifyOwner({
        title:
          item.status === 'exhausted'
            ? `额度已耗尽：${item.harness} · ${item.modelKey}`
            : `额度预警 (${Math.round(item.usedPercent ?? 80)}%)：${item.harness} · ${item.modelKey}`,
        body: '可一键切换至同组等价执行器或备选链继续当前 worktree 任务。',
        url: '/?tab=quotas',
        tag: `quota-${hostId}-${item.harness}-${item.modelKey}`,
        urgent: item.status === 'exhausted',
      });
    }

    this.hub.broadcastToClients(
      createWSFrame('quota.report', {
        hostId,
        item: broadcastItem,
      }),
    );
  }
}

const updateGroupSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  members: z
    .array(
      z.object({
        harness: z.string().min(1),
        channelId: z.string().max(80).nullable().optional(),
        model: z.string().min(1),
        effort: z.string().default('high'),
      }),
    )
    .min(1),
});

const upsertQuotaStateSchema = z.object({
  hostId: z.string().min(1),
  harness: z.enum(['codex', 'claude', 'droid', 'antigravity', 'dsh', 'pty']),
  modelKey: z.string().min(1),
  usedPercent: z.number().min(0).max(100).optional(),
  status: z.enum(['normal', 'warning', 'exhausted', 'unknown']),
  resetAt: z.string().optional(),
  source: z.string().default('manual'),
});

export function createQuotaRoutes(db: AppDb, hub: HostHub, quotaService: QuotaService): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  router.get('/', async (c) => {
    await quotaService.seedDefaults();
    const [items, groups] = await Promise.all([
      db.select().from(quotaStates).orderBy(desc(quotaStates.updatedAt)),
      db.select().from(modelGroups),
    ]);
    return c.json({
      items: items.map((q) => ({
        id: q.id,
        hostId: q.hostId,
        harness: q.harness,
        modelKey: q.modelKey,
        usedPercent: q.usedPercent,
        status: q.status,
        resetAt: q.resetAt instanceof Date ? q.resetAt.toISOString() : q.resetAt,
        source: q.source,
        detail: (q.detailJson as Record<string, unknown>) ?? {},
        updatedAt: q.updatedAt instanceof Date ? q.updatedAt.toISOString() : String(q.updatedAt),
      })),
      groups: groups.map((g) => ({
        id: g.id,
        slug: g.slug,
        name: g.name,
        kind: g.kind,
        members: g.membersJson,
        updatedAt: g.updatedAt instanceof Date ? g.updatedAt.toISOString() : String(g.updatedAt),
      })),
    });
  });

  router.post('/refresh', async (c) => {
    const allHosts = await db.select().from(hosts);
    let polled = 0;
    for (const h of allHosts) {
      if (!h.revokedAt && hub.isHostOnline(h.id)) {
        hub.sendToHost(h.id, createWSFrame('quota.poll', {}));
        polled++;
      }
    }
    await quotaService.runRefreshHooks();
    return c.json({ ok: true, polledHosts: polled });
  });

  router.get('/groups', async (c) => {
    await quotaService.seedDefaults();
    const groups = await db.select().from(modelGroups);
    return c.json({
      items: groups.map((g) => ({
        id: g.id,
        slug: g.slug,
        name: g.name,
        kind: g.kind,
        members: g.membersJson,
      })),
    });
  });

  router.put('/groups/:slug', async (c) => {
    const auth = c.get('auth');
    const slug = c.req.param('slug');
    const parsed = updateGroupSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid model group payload' }, 400);
    }

    const [existing] = await db.select().from(modelGroups).where(eq(modelGroups.slug, slug)).limit(1);
    if (!existing) {
      return c.json({ error: 'Model group not found' }, 404);
    }

    await db
      .update(modelGroups)
      .set({
        name: parsed.data.name ?? existing.name,
        membersJson: parsed.data.members,
        updatedAt: new Date(),
      })
      .where(eq(modelGroups.slug, slug));

    await recordAudit(db, {
      actor: auth.user.username,
      action: 'quota.group.updated',
      targetType: 'model_group',
      targetId: slug,
      detail: { membersCount: parsed.data.members.length },
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });

    return c.json({ ok: true, slug, members: parsed.data.members });
  });

  // Shared Quota Protection evaluator (FR-QUO-07)
  router.get('/shared-protection', async (c) => {
    const hostId = c.req.query('hostId')?.trim();
    const harness = c.req.query('harness')?.trim() || 'claude';
    const role = c.req.query('role')?.trim() || 'supervisor';
    if (!hostId) return c.json({ error: 'hostId query param required' }, 400);
    const decision = await evaluateSharedQuotaProtection(db, hostId, harness, role);
    return c.json(decision);
  });

  // Update or clear quota state (useful for manual reset or quota testing)
  router.put('/state', async (c) => {
    const parsed = upsertQuotaStateSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid quota state payload' }, 400);
    await quotaService.upsertQuota(parsed.data.hostId, {
      harness: parsed.data.harness,
      modelKey: parsed.data.modelKey,
      usedPercent: parsed.data.usedPercent,
      status: parsed.data.status,
      resetAt: parsed.data.resetAt,
      source: parsed.data.source,
    });
    return c.json({ ok: true });
  });

  router.delete('/state/:id', async (c) => {
    const id = c.req.param('id');
    await db.delete(quotaStates).where(eq(quotaStates.id, id));
    hub.broadcastToClients(createWSFrame('quota.report', { deletedId: id }));
    return c.json({ ok: true });
  });

  return router;
}
