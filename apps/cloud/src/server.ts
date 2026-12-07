import crypto from 'node:crypto';
import http from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { createApp } from './app.js';
import { createDb, type DbHandle } from './db/index.js';

export interface CloudServerOptions {
  port?: number;
  host?: string;
  databaseUrl?: string;
  dbHandle?: DbHandle;
  bootstrapToken?: string;
  sessionSecret?: string;
  publicOrigin?: string;
  rateLimitMax?: number;
}

export interface RunningCloudServer {
  server: http.Server;
  dbHandle: DbHandle;
  port: number;
  url: string;
  bootstrapToken: string;
  close(): Promise<void>;
}

export async function startCloudServer(options: CloudServerOptions = {}): Promise<RunningCloudServer> {
  const ownsDb = !options.dbHandle;
  const dbHandle =
    options.dbHandle ??
    (await createDb(options.databaseUrl ?? process.env.DATABASE_URL ?? 'pglite://./.data/pglite'));
  await dbHandle.ensureSchema();

  const bootstrapToken =
    options.bootstrapToken ??
    process.env.BOOTSTRAP_TOKEN?.trim() ??
    crypto.randomBytes(24).toString('hex');

  const sessionSecret =
    options.sessionSecret ??
    process.env.SESSION_SECRET?.trim() ??
    crypto.randomBytes(32).toString('hex');

  const app = createApp({
    dbHandle,
    bootstrapToken,
    sessionSecret,
    publicOrigin: options.publicOrigin ?? process.env.PUBLIC_ORIGIN?.trim(),
    rateLimitMax: options.rateLimitMax,
  });

  const listener = getRequestListener(app.fetch);
  const server = http.createServer(listener);

  const bindHost = options.host ?? process.env.HOST ?? '127.0.0.1';
  const bindPort = options.port ?? Number(process.env.PORT ?? 8787);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(bindPort, bindHost, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : bindPort;
  const url = `http://${bindHost}:${actualPort}`;

  return {
    server,
    dbHandle,
    port: actualPort,
    url,
    bootstrapToken,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      if (ownsDb) {
        await dbHandle.close();
      }
    },
  };
}

const isMain =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('/server.ts') || process.argv[1].endsWith('/server.js'));

if (isMain) {
  startCloudServer()
    .then((running) => {
      console.log(`[cc-cloud] listening on ${running.url} (driver=${running.dbHandle.driver})`);
      if (!process.env.BOOTSTRAP_TOKEN) {
        console.log(`[cc-cloud] initial single-owner BOOTSTRAP_TOKEN: ${running.bootstrapToken}`);
      }
    })
    .catch((err) => {
      console.error('[cc-cloud] failed to start:', err);
      process.exit(1);
    });
}
