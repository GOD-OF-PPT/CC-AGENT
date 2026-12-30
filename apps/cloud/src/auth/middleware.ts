import type { MiddlewareHandler } from 'hono';
import type { AppDb } from '../db/index.js';
import {
  getClientIp,
  resolveSessionFromContext,
  timingSafeStringEqual,
  type AuthSessionRecord,
} from './session.js';

export interface AuthEnv {
  Variables: {
    auth: AuthSessionRecord;
  };
}

export function createAuthMiddleware(db: AppDb): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    const cfAud = process.env.CF_ACCESS_AUD?.trim();
    if (cfAud) {
      const cfAssertion = c.req.header('cf-access-jwt-assertion');
      if (!cfAssertion) {
        return c.json({ error: 'Cloudflare Access assertion required' }, 401);
      }
    }

    const session = await resolveSessionFromContext(db, c);
    if (!session) {
      return c.json({ error: 'Authentication required' }, 401);
    }

    c.set('auth', session);
    await next();
  };
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function createCsrfMiddleware(): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    if (!MUTATING_METHODS.has(c.req.method.toUpperCase())) {
      await next();
      return;
    }

    const auth = c.get('auth');
    if (!auth) {
      return c.json({ error: 'Authentication required' }, 401);
    }

    const supplied = c.req.header('x-csrf-token') ?? '';
    if (!supplied || !timingSafeStringEqual(supplied, auth.csrfToken)) {
      return c.json({ error: 'Invalid or missing CSRF token' }, 403);
    }

    await next();
  };
}

export function createRateLimiter(
  options: { windowMs?: number; maxRequests?: number; maxBuckets?: number } = {},
): MiddlewareHandler {
  const windowMs = options.windowMs ?? 60_000;
  const maxRequests = options.maxRequests ?? 30;
  const maxBuckets = Math.max(64, options.maxBuckets ?? 10_000);
  const buckets = new Map<string, number[]>();
  let lastSweepAt = 0;

  const pruneBuckets = (now: number, cutoff: number): void => {
    for (const [key, timestamps] of buckets.entries()) {
      const fresh = timestamps.filter((ts) => ts > cutoff);
      if (fresh.length === 0) {
        buckets.delete(key);
      } else if (fresh.length !== timestamps.length) {
        buckets.set(key, fresh);
      }
    }
    while (buckets.size > maxBuckets) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
    lastSweepAt = now;
  };

  return async (c, next) => {
    const ip = getClientIp(c);
    const now = Date.now();
    const cutoff = now - windowMs;
    if (now - lastSweepAt >= windowMs || buckets.size >= maxBuckets) {
      pruneBuckets(now, cutoff);
    }
    const history = (buckets.get(ip) ?? []).filter((ts) => ts > cutoff);

    if (history.length >= maxRequests) {
      buckets.set(ip, history);
      return c.json(
        {
          error: 'Too many authentication attempts. Please wait and retry.',
          retryAfterSec: Math.max(1, Math.ceil((history[0] + windowMs - now) / 1000)),
        },
        429,
      );
    }

    history.push(now);
    buckets.delete(ip);
    buckets.set(ip, history);
    if (buckets.size > maxBuckets) {
      pruneBuckets(now, cutoff);
    }
    await next();
  };
}
