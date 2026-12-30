import crypto from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/service.js';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp } from '../auth/session.js';
import type { AppDb } from '../db/index.js';
import { pushSubscriptions, users } from '../db/schema.js';
import { assertSafePublicEndpoint, SsrfBlockedError } from '../lib/ssrf.js';

const MAX_SENT_LOG_ENTRIES = 200;
const PUSH_FETCH_TIMEOUT_MS = 10_000;

function isMockPushEndpoint(parsed: URL): boolean {
  const host = parsed.hostname.toLowerCase();
  return (
    (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
    !parsed.username &&
    !parsed.password &&
    (host.endsWith('.invalid') || host === 'mock-push.local')
  );
}

export async function validatePushEndpoint(rawEndpoint: string): Promise<{ parsed: URL; isMock: boolean }> {
  let parsed: URL;
  try {
    parsed = new URL(rawEndpoint.trim());
  } catch {
    throw new SsrfBlockedError('无效的推送订阅 Endpoint URL');
  }
  if (isMockPushEndpoint(parsed)) {
    return { parsed, isMock: true };
  }
  const safe = await assertSafePublicEndpoint(rawEndpoint);
  return { parsed: safe, isMock: false };
}

export interface PushNotificationPayload {
  title: string;
  body: string;
  url: string;
  tag?: string;
  urgent?: boolean;
}

function base64Url(buf: Buffer): string {
  return buf.toString('base64url');
}

function generateVapidKeyPair(): { publicKey: string; privateKeyPem: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  // Uncompressed P-256 public key is the trailing 65 bytes of SPKI DER (0x04 || X || Y)
  const rawPub = spki.subarray(spki.length - 65);
  return {
    publicKey: base64Url(rawPub),
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
  };
}

function isWithinDnd(prefs: Record<string, unknown>, now = new Date()): boolean {
  if (!prefs.dndEnabled) return false;
  const start = typeof prefs.dndStart === 'string' ? prefs.dndStart : '23:00';
  const end = typeof prefs.dndEnd === 'string' ? prefs.dndEnd : '07:00';
  const toMin = (hhmm: string) => {
    const [h, m] = hhmm.split(':').map(Number);
    return (h || 0) * 60 + (m || 0);
  };
  const cur = now.getHours() * 60 + now.getMinutes();
  const s = toMin(start);
  const e = toMin(end);
  if (s <= e) return cur >= s && cur < e;
  return cur >= s || cur < e;
}

export class PushService {
  private readonly db: AppDb;
  private readonly vapidPublicKey: string;
  private readonly vapidPrivateKeyPem: string;
  private readonly subject: string;
  readonly sentLog: Array<{ endpoint: string; payload: PushNotificationPayload; delivered: boolean }> = [];

  constructor(db: AppDb, opts: { publicKey?: string; privateKeyPem?: string; subject?: string } = {}) {
    this.db = db;
    const generated = generateVapidKeyPair();
    this.vapidPublicKey = opts.publicKey?.trim() || process.env.VAPID_PUBLIC_KEY?.trim() || generated.publicKey;
    this.vapidPrivateKeyPem =
      opts.privateKeyPem?.trim() || process.env.VAPID_PRIVATE_KEY?.trim() || generated.privateKeyPem;
    this.subject = opts.subject || process.env.VAPID_SUBJECT?.trim() || 'mailto:owner@cc-agent.local';
  }

  getPublicKey(): string {
    return this.vapidPublicKey;
  }

  async notifyOwner(payload: PushNotificationPayload): Promise<{ attempted: number; suppressedByDnd: boolean }> {
    const [owner] = await this.db.select().from(users).limit(1);
    if (!owner) return { attempted: 0, suppressedByDnd: false };

    const prefs = (owner.preferencesJson ?? {}) as Record<string, unknown>;
    if (!payload.urgent && isWithinDnd(prefs)) {
      return { attempted: 0, suppressedByDnd: true };
    }

    const subs = await this.db
      .select()
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.userId, owner.id));

    for (const sub of subs) {
      let delivered = false;
      try {
        const { parsed: endpointUrl, isMock } = await validatePushEndpoint(sub.endpoint);
        const audience = `${endpointUrl.protocol}//${endpointUrl.host}`;
        const jwt = this.signVapidJwt(audience);
        // Attempt real HTTP push only for verified public HTTPS push endpoints
        if (!isMock) {
          const resp = await fetch(sub.endpoint, {
            method: 'POST',
            headers: {
              TTL: '300',
              Urgency: payload.urgent ? 'high' : 'normal',
              Authorization: `vapid t=${jwt}, k=${this.vapidPublicKey}`,
            },
            signal: AbortSignal.timeout(PUSH_FETCH_TIMEOUT_MS),
          });
          delivered = resp.ok;
          if (resp.status === 404 || resp.status === 410) {
            await this.db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, sub.id));
          }
        } else {
          delivered = true;
        }
      } catch {
        delivered = false;
      }
      if (this.sentLog.length >= MAX_SENT_LOG_ENTRIES) {
        this.sentLog.splice(0, this.sentLog.length - MAX_SENT_LOG_ENTRIES + 1);
      }
      this.sentLog.push({ endpoint: sub.endpoint, payload, delivered });
    }

    return { attempted: subs.length, suppressedByDnd: false };
  }

  private signVapidJwt(audience: string): string {
    const header = base64Url(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
    const claims = base64Url(
      Buffer.from(
        JSON.stringify({
          aud: audience,
          exp: Math.floor(Date.now() / 1000) + 12 * 3600,
          sub: this.subject,
        }),
      ),
    );
    const unsigned = `${header}.${claims}`;
    const sig = crypto.sign('sha256', Buffer.from(unsigned), {
      key: this.vapidPrivateKeyPem,
      dsaEncoding: 'ieee-p1363',
    });
    return `${unsigned}.${base64Url(sig)}`;
  }
}

const subscribeSchema = z.object({
  endpoint: z.string().url(),
  keys: z.object({
    p256dh: z.string().min(1),
    auth: z.string().min(1),
  }),
});

export function createPushRoutes(db: AppDb, pushService: PushService): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  router.get('/vapid-public-key', (c) => {
    return c.json({ publicKey: pushService.getPublicKey() });
  });

  router.post('/subscribe', async (c) => {
    const auth = c.get('auth');
    const parsed = subscribeSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid push subscription payload' }, 400);
    }

    try {
      await validatePushEndpoint(parsed.data.endpoint);
    } catch (err) {
      if (err instanceof SsrfBlockedError) {
        return c.json({ error: err.message, ssrfBlocked: true }, 403);
      }
      return c.json({ error: 'Invalid push subscription endpoint' }, 400);
    }

    const id = `psh_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await db
      .insert(pushSubscriptions)
      .values({
        id,
        userId: auth.userId,
        endpoint: parsed.data.endpoint,
        p256dh: parsed.data.keys.p256dh,
        auth: parsed.data.keys.auth,
        userAgent: c.req.header('user-agent') ?? null,
      })
      .onConflictDoNothing({ target: pushSubscriptions.endpoint });

    await recordAudit(db, {
      actor: auth.user.username,
      action: 'push.subscribed',
      targetType: 'push_subscription',
      targetId: id,
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });

    return c.json({ ok: true, id }, 201);
  });

  router.delete('/subscribe', async (c) => {
    const auth = c.get('auth');
    const endpoint = c.req.query('endpoint')?.trim();
    if (!endpoint) return c.json({ error: 'endpoint required' }, 400);
    await db
      .delete(pushSubscriptions)
      .where(and(eq(pushSubscriptions.userId, auth.userId), eq(pushSubscriptions.endpoint, endpoint)));
    return c.json({ ok: true });
  });

  return router;
}
