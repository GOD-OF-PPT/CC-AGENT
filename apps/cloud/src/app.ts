import { PROTOCOL_VERSION } from '@cc-agent/protocol';
import { Hono } from 'hono';
import { createAuditRoutes } from './audit/routes.js';
import { createAuthMiddleware, createCsrfMiddleware, type AuthEnv } from './auth/middleware.js';
import { createAuthRoutes } from './auth/routes.js';
import type { DbHandle } from './db/index.js';

export interface CloudAppOptions {
  dbHandle: DbHandle;
  bootstrapToken: string;
  sessionSecret: string;
  publicOrigin?: string;
  rateLimitMax?: number;
}

export function createApp(options: CloudAppOptions): Hono {
  const app = new Hono();

  app.get('/api/health', (c) => {
    return c.json({
      ok: true,
      service: 'cc-agent-cloud',
      driver: options.dbHandle.driver,
      protocolVersion: PROTOCOL_VERSION,
      time: new Date().toISOString(),
    });
  });

  app.route(
    '/api/auth',
    createAuthRoutes({
      db: options.dbHandle.db,
      bootstrapToken: options.bootstrapToken,
      sessionSecret: options.sessionSecret,
      publicOrigin: options.publicOrigin,
      rateLimitMax: options.rateLimitMax,
    }),
  );

  // Protected API routes (authenticated + CSRF enforced on mutations)
  const protectedApi = new Hono<AuthEnv>();
  protectedApi.use('*', createAuthMiddleware(options.dbHandle.db));
  protectedApi.use('*', createCsrfMiddleware());
  protectedApi.route('/audit-logs', createAuditRoutes(options.dbHandle.db));
  app.route('/api', protectedApi);

  return app;
}
