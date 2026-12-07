import http from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { createApp } from './app.js';
import { createDb, type DbHandle } from './db/index.js';

export interface CloudServerOptions {
  port?: number;
  host?: string;
  databaseUrl?: string;
  dbHandle?: DbHandle;
}

export interface RunningCloudServer {
  server: http.Server;
  dbHandle: DbHandle;
  port: number;
  url: string;
  close(): Promise<void>;
}

export async function startCloudServer(options: CloudServerOptions = {}): Promise<RunningCloudServer> {
  const ownsDb = !options.dbHandle;
  const dbHandle =
    options.dbHandle ??
    (await createDb(options.databaseUrl ?? process.env.DATABASE_URL ?? 'pglite://./.data/pglite'));
  await dbHandle.ensureSchema();

  const app = createApp({ dbHandle });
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
    })
    .catch((err) => {
      console.error('[cc-cloud] failed to start:', err);
      process.exit(1);
    });
}
