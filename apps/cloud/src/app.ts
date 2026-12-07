import { PROTOCOL_VERSION } from '@cc-agent/protocol';
import { Hono } from 'hono';
import type { DbHandle } from './db/index.js';

export interface CloudAppOptions {
  dbHandle: DbHandle;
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

  return app;
}
