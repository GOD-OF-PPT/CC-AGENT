import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthEnv } from '../auth/middleware.js';
import type { AppDb } from '../db/index.js';
import {
  UsageService,
  type UsageBillingKind,
  type UsageGranularity,
} from './service.js';
import { SubscriptionQuotaService } from './subscriptionQuota.js';

const upsertPricingSchema = z.object({
  modelPattern: z.string().trim().min(1).max(120),
  displayName: z.string().trim().max(120).optional(),
  inputPricePer1M: z.number().min(0).max(10_000),
  cacheWritePricePer1M: z.number().min(0).max(10_000).optional(),
  cacheReadPricePer1M: z.number().min(0).max(10_000).optional(),
  outputPricePer1M: z.number().min(0).max(10_000),
});

const upsertSubscriptionPlanSchema = z.object({
  scopeKey: z.string().trim().min(1).max(160),
  hostId: z.string().trim().max(120).nullable().optional(),
  harness: z.string().trim().min(1).max(40),
  channelId: z.string().trim().max(120).nullable().optional(),
  planId: z.string().trim().min(1).max(80),
  custom5hCostUsd: z.number().min(0).max(100_000).nullable().optional(),
  customWeeklyCostUsd: z.number().min(0).max(1_000_000).nullable().optional(),
  custom5hTokens: z.number().min(0).max(100_000_000_000).nullable().optional(),
  customWeeklyTokens: z.number().min(0).max(1_000_000_000_000).nullable().optional(),
});

export function createUsageRoutes(db: AppDb, providedUsageService?: UsageService): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();
  const usageService = providedUsageService ?? new UsageService(db);
  const subscriptionService = new SubscriptionQuotaService(db, usageService);

  router.get('/summary', async (c) => {
    const projectId = c.req.query('projectId')?.trim() || undefined;
    const harness = c.req.query('harness')?.trim() || undefined;
    const days = Number(c.req.query('days') ?? 30) || 30;
    const res = await usageService.getLegacySummary({ projectId, harness, days });
    return c.json(res);
  });

  router.get('/analytics', async (c) => {
    const daysRaw = c.req.query('days');
    const tzRaw = c.req.query('tzOffsetMinutes');
    const granRaw = c.req.query('granularity')?.trim();
    const billingRaw = c.req.query('billingKind')?.trim();

    const res = await usageService.getAnalytics({
      days: daysRaw ? Number(daysRaw) : undefined,
      from: c.req.query('from')?.trim() || undefined,
      to: c.req.query('to')?.trim() || undefined,
      granularity:
        granRaw === 'hour' || granRaw === 'day' || granRaw === 'week' || granRaw === 'month'
          ? (granRaw as UsageGranularity)
          : undefined,
      tzOffsetMinutes: tzRaw !== undefined && tzRaw !== '' ? Number(tzRaw) : undefined,
      projectId: c.req.query('projectId')?.trim() || undefined,
      hostId: c.req.query('hostId')?.trim() || undefined,
      harness: c.req.query('harness')?.trim() || undefined,
      channelId: c.req.query('channelId')?.trim() || undefined,
      billingKind:
        billingRaw === 'subscription' || billingRaw === 'byok_api'
          ? (billingRaw as UsageBillingKind)
          : undefined,
      model: c.req.query('model')?.trim() || undefined,
      orchestrationSource: c.req.query('orchestrationSource')?.trim() || undefined,
      sessionRole: c.req.query('sessionRole')?.trim() || undefined,
    });
    return c.json(res);
  });

  router.get('/tasks/:taskId', async (c) => {
    const taskId = c.req.param('taskId');
    const res = await usageService.getTaskUsage(taskId);
    return c.json(res);
  });

  router.get('/pricing', async (c) => {
    const catalog = await usageService.listPricingCatalog();
    return c.json(catalog);
  });

  router.put('/pricing', async (c) => {
    const parsed = upsertPricingSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid model pricing payload', details: parsed.error.flatten() }, 400);
    }
    const saved = await usageService.upsertPricingOverride(parsed.data);
    return c.json({ ok: true, item: saved });
  });

  router.delete('/pricing/:id', async (c) => {
    const id = c.req.param('id');
    await usageService.deletePricingOverride(id);
    return c.json({ ok: true });
  });

  router.get('/subscriptions', async (c) => {
    const hostId = c.req.query('hostId')?.trim() || undefined;
    const tzRaw = c.req.query('tzOffsetMinutes');
    const res = await subscriptionService.getDashboard({
      hostId,
      tzOffsetMinutes: tzRaw !== undefined && tzRaw !== '' ? Number(tzRaw) : undefined,
    });
    return c.json(res);
  });

  router.put('/subscriptions/plan', async (c) => {
    const parsed = upsertSubscriptionPlanSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid subscription plan payload', details: parsed.error.flatten() }, 400);
    }
    const saved = await subscriptionService.upsertPlanConfig(parsed.data);
    return c.json({ ok: true, config: saved });
  });

  return router;
}
