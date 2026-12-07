import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import pg from 'pg';
import { schema, type Schema } from './schema.js';

export type AppDb = PgDatabase<PgQueryResultHKT, Schema>;
export type DbDriver = 'pg' | 'pglite';

export interface DbHandle {
  db: AppDb;
  driver: DbDriver;
  ensureSchema(): Promise<void>;
  executeRaw(sql: string): Promise<void>;
  close(): Promise<void>;
}

const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    preferences_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE TABLE IF NOT EXISTS credentials (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    credential_id TEXT,
    public_key TEXT,
    counter BIGINT NOT NULL DEFAULT 0,
    transports_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    secret_enc TEXT,
    last_used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE INDEX IF NOT EXISTS idx_credentials_user_id ON credentials(user_id);`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_credentials_credential_id ON credentials(credential_id) WHERE credential_id IS NOT NULL;`,
  `CREATE TABLE IF NOT EXISTS auth_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    csrf_token TEXT NOT NULL,
    user_agent TEXT,
    ip TEXT,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE INDEX IF NOT EXISTS idx_auth_sessions_user_id ON auth_sessions(user_id);`,
  `CREATE TABLE IF NOT EXISTS webauthn_challenges (
    id TEXT PRIMARY KEY,
    challenge TEXT NOT NULL,
    purpose TEXT NOT NULL,
    user_id TEXT,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE TABLE IF NOT EXISTS pairing_codes (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    label_hint TEXT,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE TABLE IF NOT EXISTS hosts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    os TEXT NOT NULL,
    arch TEXT NOT NULL,
    version TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    online BOOLEAN NOT NULL DEFAULT FALSE,
    last_seen_at TIMESTAMPTZ,
    last_ack_seq BIGINT NOT NULL DEFAULT 0,
    metrics_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    clis_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    clone_root TEXT,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE TABLE IF NOT EXISTS host_events (
    id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    seq BIGINT NOT NULL,
    session_id TEXT,
    task_id TEXT,
    event_type TEXT NOT NULL,
    payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_host_events_host_seq ON host_events(host_id, seq);`,
  `CREATE INDEX IF NOT EXISTS idx_host_events_session_id ON host_events(session_id);`,
  `CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT,
    detail_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    ip TEXT,
    user_agent TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );`,
  `CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at);`,
  `CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action);`,
];

export async function createDb(databaseUrl = process.env.DATABASE_URL): Promise<DbHandle> {
  const url = (databaseUrl ?? '').trim();

  if (url.startsWith('postgres://') || url.startsWith('postgresql://')) {
    const pool = new pg.Pool({ connectionString: url });
    const db = drizzlePg(pool, { schema }) as unknown as AppDb;

    const executeRaw = async (sql: string): Promise<void> => {
      await pool.query(sql);
    };

    const ensureSchema = async (): Promise<void> => {
      for (const stmt of SCHEMA_STATEMENTS) {
        await pool.query(stmt);
      }
    };

    return {
      db,
      driver: 'pg',
      ensureSchema,
      executeRaw,
      close: async () => {
        await pool.end();
      },
    };
  }

  let pglite: PGlite;
  if (!url || url === 'memory://' || url === 'pglite://memory' || url === ':memory:') {
    pglite = new PGlite();
  } else {
    const dir = url.startsWith('pglite://') ? url.slice('pglite://'.length) : url;
    const resolved = path.resolve(dir);
    fs.mkdirSync(resolved, { recursive: true });
    pglite = new PGlite(resolved);
  }

  await pglite.waitReady;
  const db = drizzlePglite(pglite, { schema }) as unknown as AppDb;

  const executeRaw = async (sql: string): Promise<void> => {
    await pglite.exec(sql);
  };

  const ensureSchema = async (): Promise<void> => {
    for (const stmt of SCHEMA_STATEMENTS) {
      await pglite.exec(stmt);
    }
  };

  return {
    db,
    driver: 'pglite',
    ensureSchema,
    executeRaw,
    close: async () => {
      await pglite.close();
    },
  };
}

export { schema };
