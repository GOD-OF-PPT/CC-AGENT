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

export function createRateLimiter(options: { windowMs?: number; maxRequests?: number } = {}): MiddlewareHandler {
  const windowMs = options.windowMs ?? 60_000;
  const maxRequests = options.maxRequests ?? 30;
  const buckets = new Map<string, number[]>();

  return async (c, next) => {
    const ip = getClientIp(c);
    const now = Date.now();
    const cutoff = now - windowMs;
    const history = (buckets.get(ip) ?? []).filter((ts) => ts > cutoff);

    if (history.length >= maxRequests) {
      return c.json(
        {
          error: 'Too many authentication attempts. Please wait and retry.',
          retryAfterSec: Math.ceil((history[0] + windowMs - now) / 1000),
        },
        429,
      );
    }

    history.push(now);
    buckets.set(ip, history);
    await next();
  };
}
