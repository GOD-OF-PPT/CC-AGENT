import { desc } from 'drizzle-orm';
import { Hono } from 'hono';
import type { AuthEnv } from '../auth/middleware.js';
import type { AppDb } from '../db/index.js';
import { artifacts, hostEvents, modelChannels, quotaStates, sessions, tasks } from '../db/schema.js';

const USAGE_DISCLAIMER =
  '基于适配器上报数据尽力统计，不保证与官方账单完全一致';

function extractTokens(usage: Record<string, unknown>): { input: number; output: number } {
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const input =
    num(usage.inputTokens) ||
    num(usage.input_tokens) ||
    num((usage.usage as Record<string, unknown> | undefined)?.inputTokens) ||
    num((usage.usage as Record<string, unknown> | undefined)?.input_tokens);
  const output =
    num(usage.outputTokens) ||
    num(usage.output_tokens) ||
    num((usage.usage as Record<string, unknown> | undefined)?.outputTokens) ||
    num((usage.usage as Record<string, unknown> | undefined)?.output_tokens);
  return { input, output };
}

export function createUsageRoutes(db: AppDb): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  router.get('/summary', async (c) => {
    const projectId = c.req.query('projectId')?.trim();
    const harnessFilter = c.req.query('harness')?.trim();
    const days = Math.max(1, Math.min(Number(c.req.query('days') ?? 30) || 30, 365));
    const cutoff = Date.now() - days * 86_400_000;

    const [allTasks, allSessions, allArtifacts, allEvents, allQuotas, allChannels] = await Promise.all([
      db.select().from(tasks),
      db.select().from(sessions).orderBy(desc(sessions.startedAt)),
      db.select().from(artifacts),
      db.select().from(hostEvents).orderBy(desc(hostEvents.createdAt)).limit(2000),
      db.select().from(quotaStates),
      db.select().from(modelChannels),
    ]);

    const taskProjectMap = new Map(allTasks.map((t) => [t.id, t.projectId]));
    const sessionHarnessMap = new Map(allSessions.map((s) => [s.id, s.harness]));
    const sessionChannelMap = new Map(allSessions.map((s) => [s.id, s.channelId ?? null]));
    const channelRowMap = new Map(allChannels.map((c) => [c.id, c]));

    const byChannel: Record<
      string,
      {
        channelId: string;
        channelName: string;
        carrierHarness: string;
        wireProtocol: string;
        sessions: number;
        inputTokens: number;
        outputTokens: number;
        totalTokens: number;
        estimatedCostUsd: number;
        rateLimits: number;
      }
    > = {};

    const ensureChannelBucket = (cid: string) => {
      if (!byChannel[cid]) {
        const chRow = channelRowMap.get(cid);
        byChannel[cid] = {
          channelId: cid,
          channelName: chRow?.name ?? cid,
          carrierHarness: chRow?.carrierHarness ?? 'unknown',
          wireProtocol: chRow?.wireProtocol ?? 'unknown',
          sessions: 0,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          estimatedCostUsd: 0,
          rateLimits: 0,
        };
      }
      return byChannel[cid];
    };

    const byHarness: Record<
      string,
      { harness: string; sessions: number; inputTokens: number; outputTokens: number; rateLimits: number; imageCalls: number }
    > = {};

    const ensureBucket = (h: string) => {
      if (!byHarness[h]) {
        byHarness[h] = { harness: h, sessions: 0, inputTokens: 0, outputTokens: 0, rateLimits: 0, imageCalls: 0 };
      }
      return byHarness[h];
    };

    let totalInput = 0;
    let totalOutput = 0;
    let totalSessions = 0;

    for (const s of allSessions) {
      const ts = s.startedAt instanceof Date ? s.startedAt.getTime() : Date.parse(String(s.startedAt));
      if (Number.isFinite(ts) && ts < cutoff) continue;
      if (projectId && taskProjectMap.get(s.taskId) !== projectId) continue;
      if (harnessFilter && s.harness !== harnessFilter) continue;

      const b = ensureBucket(s.harness);
      b.sessions += 1;
      totalSessions += 1;
      const tok = extractTokens((s.tokenUsageJson ?? {}) as Record<string, unknown>);
      b.inputTokens += tok.input;
      b.outputTokens += tok.output;
      totalInput += tok.input;
      totalOutput += tok.output;

      if (s.channelId) {
        const cb = ensureChannelBucket(s.channelId);
        cb.sessions += 1;
        cb.inputTokens += tok.input;
        cb.outputTokens += tok.output;
        cb.totalTokens += tok.input + tok.output;
        const chRow = channelRowMap.get(s.channelId);
        const mMeta = (chRow?.modelsJson ?? []).find(
          (m) => m && typeof m.id === 'string' && m.id.toLowerCase() === (s.model ?? '').toLowerCase(),
        );
        if (mMeta) {
          cb.estimatedCostUsd +=
            (tok.input / 1_000_000) * (mMeta.inputPricePer1M ?? 0) +
            (tok.output / 1_000_000) * (mMeta.outputPricePer1M ?? 0);
        }
      }
    }

    let totalRateLimits = 0;
    for (const ev of allEvents) {
      if (ev.eventType !== 'rate_limit') continue;
      const ts = ev.createdAt instanceof Date ? ev.createdAt.getTime() : Date.parse(String(ev.createdAt));
      if (Number.isFinite(ts) && ts < cutoff) continue;
      if (projectId && ev.taskId && taskProjectMap.get(ev.taskId) !== projectId) continue;
      const h = (ev.sessionId && sessionHarnessMap.get(ev.sessionId)) || 'unknown';
      if (harnessFilter && h !== harnessFilter) continue;
      ensureBucket(h).rateLimits += 1;
      const evCid = ev.sessionId ? sessionChannelMap.get(ev.sessionId) : null;
      if (evCid) {
        ensureChannelBucket(evCid).rateLimits += 1;
      }
      totalRateLimits += 1;
    }

    let totalImageCalls = 0;
    for (const art of allArtifacts) {
      if (art.kind !== 'image') continue;
      const ts = art.createdAt instanceof Date ? art.createdAt.getTime() : Date.parse(String(art.createdAt));
      if (Number.isFinite(ts) && ts < cutoff) continue;
      if (projectId && taskProjectMap.get(art.taskId) !== projectId) continue;
      if (harnessFilter && harnessFilter !== 'codex') continue;
      ensureBucket('codex').imageCalls += 1;
      totalImageCalls += 1;
    }

    return c.json({
      disclaimer: USAGE_DISCLAIMER,
      days,
      totals: {
        sessions: totalSessions,
        inputTokens: totalInput,
        outputTokens: totalOutput,
        totalTokens: totalInput + totalOutput,
        rateLimits: totalRateLimits,
        imageCalls: totalImageCalls,
      },
      byHarness: Object.values(byHarness),
      byChannel: Object.values(byChannel).map((x) => ({
        ...x,
        estimatedCostUsd: Math.round(x.estimatedCostUsd * 10_000) / 10_000,
      })),
      quotas: allQuotas,
    });
  });

  return router;
}
