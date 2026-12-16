import { CHANNEL_AUTH_MODES, CHANNEL_WIRE_PROTOCOLS } from '@cc-agent/protocol';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp } from '../auth/session.js';
import { SsrfBlockedError } from '../lib/ssrf.js';
import type { ModelChannelService } from './service.js';

const CARRIER_HARNESSES = ['claude', 'codex', 'droid', 'dsh'] as const;

const headerEntrySchema = z.object({
  key: z.string().trim().min(1).max(120),
  value: z.string().max(4096),
});

const channelModelSchema = z.object({
  id: z.string().trim().min(1).max(160),
  displayName: z.string().max(160).optional(),
  efforts: z.array(z.string().max(32)).max(8).optional(),
  defaultEffort: z.string().max(32).optional(),
  supportsImageInput: z.boolean().optional(),
  contextWindowTokens: z.number().int().min(1024).max(10_000_000).optional(),
  inputPricePer1M: z.number().min(0).max(10_000).optional(),
  outputPricePer1M: z.number().min(0).max(10_000).optional(),
  isDefault: z.boolean().optional(),
});

const slotMappingSchema = z.object({
  defaultModel: z.string().max(160).optional(),
  opusModel: z.string().max(160).optional(),
  sonnetModel: z.string().max(160).optional(),
  haikuModel: z.string().max(160).optional(),
  smallFastModel: z.string().max(160).optional(),
});

const budgetSchema = z.object({
  period: z.enum(['daily', 'weekly', 'monthly', 'total']).optional(),
  maxTokens: z.number().int().min(1).nullable().optional(),
  maxCostUsd: z.number().min(0.01).nullable().optional(),
  warnAtPercent: z.number().min(1).max(100).optional(),
  autoSwitchOnExceed: z.boolean().optional(),
});

const createChannelSchema = z.object({
  name: z.string().trim().min(1).max(120),
  slug: z.string().trim().max(64).optional(),
  enabled: z.boolean().optional(),
  wireProtocol: z.enum(CHANNEL_WIRE_PROTOCOLS).optional(),
  carrierHarness: z.enum(CARRIER_HARNESSES),
  authMode: z.enum(CHANNEL_AUTH_MODES).optional(),
  baseUrl: z.string().trim().min(1).max(512),
  apiKey: z.string().max(4096).nullable().optional(),
  customHeaders: z.array(headerEntrySchema).max(24).optional(),
  models: z.array(channelModelSchema).max(200).optional(),
  slotMapping: slotMappingSchema.optional(),
  budget: budgetSchema.optional(),
  maxOutputTokens: z.number().int().min(256).max(256_000).nullable().optional(),
  sortOrder: z.number().int().min(-1000).max(10000).optional(),
});

const updateChannelSchema = createChannelSchema.partial();

const probeChannelSchema = z.object({
  channelId: z.string().max(80).optional(),
  preferredHostId: z.string().max(80).nullable().optional(),
  wireProtocol: z.enum(CHANNEL_WIRE_PROTOCOLS).optional(),
  carrierHarness: z.enum(CARRIER_HARNESSES).optional(),
  authMode: z.enum(CHANNEL_AUTH_MODES).optional(),
  baseUrl: z.string().trim().max(512).optional(),
  apiKey: z.string().max(4096).optional(),
  customHeaders: z.array(headerEntrySchema).max(24).optional(),
  testModel: z.string().max(160).optional(),
  verifyInference: z.boolean().optional(),
});

export function createModelChannelRoutes(channelService: ModelChannelService): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  router.get('/', async (c) => {
    const items = await channelService.listPublicChannels();
    return c.json({ items });
  });

  router.post('/', async (c) => {
    const auth = c.get('auth');
    const parsed = createChannelSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: '无效的模型渠道配置参数', details: parsed.error.flatten() }, 400);
    }
    try {
      const created = await channelService.createChannel(parsed.data, {
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(created, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.patch('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = updateChannelSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: '无效的渠道更新参数', details: parsed.error.flatten() }, 400);
    }
    try {
      const updated = await channelService.updateChannel(id, parsed.data, {
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      if (!updated) {
        return c.json({ error: '未找到模型渠道' }, 404);
      }
      return c.json(updated);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.delete('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const deleted = await channelService.deleteChannel(id, {
      actor: auth.user.username,
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });
    if (!deleted) {
      return c.json({ error: '未找到模型渠道' }, 404);
    }
    return c.json({ ok: true, id });
  });

  router.post('/probe', async (c) => {
    const parsed = probeChannelSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: '无效的渠道探测请求', details: parsed.error.flatten() }, 400);
    }
    try {
      const report = await channelService.probeChannel(parsed.data);
      return c.json(report);
    } catch (err) {
      if (err instanceof SsrfBlockedError) {
        return c.json({ error: err.message, ssrfBlocked: true }, 403);
      }
      return c.json({ error: (err as Error).message }, 502);
    }
  });

  return router;
}
