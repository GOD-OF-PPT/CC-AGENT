import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createWSFrame, type PtyOutputEvent, type WSFrame } from '@cc-agent/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

function resolveHostBinary(): string {
  const fromEnv = process.env.CC_HOST_BIN?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const localBin = path.join(repoRoot, 'host', 'bin', process.platform === 'win32' ? 'cc-host.exe' : 'cc-host');
  if (fs.existsSync(localBin)) return localBin;
  throw new Error(`cc-host binary not found at ${localBin}; build host/bin/cc-host before running E2E tests`);
}

function extractCookie(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const regex = new RegExp(`${name}=([^;]+)`);
  const m = setCookieHeader.match(regex);
  return m ? `${name}=${m[1]}` : null;
}

async function waitFor<T>(
  fn: () => Promise<T | null | false | undefined>,
  timeoutMs = 12_000,
  intervalMs = 150,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    try {
      const res = await fn();
      if (res) return res;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms${lastErr ? `: ${String(lastErr)}` : ''}`);
}

describe('M0 End-to-End Integration (Cloud + Real cc-host + PTY + Replay + Revoke)', () => {
  let server: RunningCloudServer;
  let tmpDir: string;
  let hostProc: ChildProcess | null = null;
  const hostBin = resolveHostBinary();

  let sessionCookie = '';
  let csrfToken = '';
  let totpSecret = '';
  let recoveryCodes: string[] = [];
  let pairedHostId = '';

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agent-m0-e2e-'));
    const dbUrl = process.env.DATABASE_URL?.trim() || 'pglite://memory';

    server = await startCloudServer({
      port: 0,
      host: '127.0.0.1',
      databaseUrl: dbUrl,
      bootstrapToken: 'test-bootstrap-token-m0-secure',
      sessionSecret: 'test-session-secret-32-bytes-minimum-key',
      rateLimitMax: 200,
    });

    // Clean any leftover state when running against shared CI PostgreSQL 16
    await server.dbHandle.executeRaw(
      'TRUNCATE TABLE host_events, hosts, pairing_codes, auth_sessions, webauthn_challenges, credentials, users, audit_logs CASCADE;',
    );
  });

  afterAll(async () => {
    if (hostProc && hostProc.exitCode === null) {
      hostProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
    }
    await server?.close();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  async function apiJson<T>(
    pathname: string,
    opts: { method?: string; body?: unknown; cookie?: string; csrf?: string } = {},
  ): Promise<{ status: number; data: T; setCookie: string | null }> {
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    if (opts.cookie) headers.cookie = opts.cookie;
    if (opts.csrf) headers['x-csrf-token'] = opts.csrf;

    const res = await fetch(`${server.url}${pathname}`, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
    }
    return { status: res.status, data: data as T, setCookie: res.headers.get('set-cookie') };
  }

  it('reports health and dual-driver status', async () => {
    const res = await apiJson<{ ok: boolean; driver: string }>('/api/health');
    expect(res.status).toBe(200);
    expect(res.data.ok).toBe(true);
    expect(['pg', 'pglite']).toContain(res.data.driver);
    if (process.env.DATABASE_URL?.startsWith('postgres')) {
      expect(res.data.driver).toBe('pg');
    } else {
      expect(res.data.driver).toBe('pglite');
    }
  });

  it('completes single-owner bootstrap, locks further bootstrap, enforces CSRF and single-use recovery codes', async () => {
    // Reject wrong bootstrap token
    const badStart = await apiJson('/api/auth/bootstrap/start', {
      method: 'POST',
      body: { bootstrapToken: 'wrong-token' },
    });
    expect(badStart.status).toBe(403);

    // Valid bootstrap start
    const start = await apiJson<{
      userId: string;
      username: string;
      displayName: string;
      totpSecret: string;
    }>('/api/auth/bootstrap/start', {
      method: 'POST',
      body: {
        bootstrapToken: server.bootstrapToken,
        username: 'gordon',
        displayName: 'Gordon',
      },
    });
    expect(start.status).toBe(200);
    totpSecret = start.data.totpSecret;
    expect(totpSecret.length).toBeGreaterThanOrEqual(16);

    // Complete bootstrap with real RFC 6238 TOTP code
    const complete = await apiJson<{
      user: { username: string };
      csrfToken: string;
      recoveryCodes: string[];
    }>('/api/auth/bootstrap/complete', {
      method: 'POST',
      body: {
        bootstrapToken: server.bootstrapToken,
        userId: start.data.userId,
        username: start.data.username,
        displayName: start.data.displayName,
        totpSecret,
        totpCode: generateTotpCode(totpSecret),
      },
    });
    expect(complete.status).toBe(200);
    expect(complete.data.user.username).toBe('gordon');
    expect(complete.data.recoveryCodes).toHaveLength(10);
    recoveryCodes = complete.data.recoveryCodes;
    sessionCookie = extractCookie(complete.setCookie, 'cc_session') ?? '';
    csrfToken = complete.data.csrfToken;
    expect(sessionCookie).toContain('cc_session=');

    // Permanent single-owner lockout
    const locked = await apiJson('/api/auth/bootstrap/start', {
      method: 'POST',
      body: { bootstrapToken: server.bootstrapToken },
    });
    expect(locked.status).toBe(403);

    // Unauthenticated API access rejected
    const unauth = await apiJson('/api/hosts');
    expect(unauth.status).toBe(401);

    // Mutation without CSRF header rejected
    const noCsrf = await apiJson('/api/hosts/pairing-codes', {
      method: 'POST',
      cookie: sessionCookie,
      body: {},
    });
    expect(noCsrf.status).toBe(403);

    // Logout, login once with recovery code, verify reuse is rejected
    const logout = await apiJson('/api/auth/logout', {
      method: 'POST',
      cookie: sessionCookie,
      csrf: csrfToken,
      body: {},
    });
    expect(logout.status).toBe(200);

    const rcLogin = await apiJson<{ csrfToken: string; usedRecoveryCode: boolean }>(
      '/api/auth/login/totp',
      {
        method: 'POST',
        body: { code: recoveryCodes[0] },
      },
    );
    expect(rcLogin.status).toBe(200);
    expect(rcLogin.data.usedRecoveryCode).toBe(true);

    const rcReuse = await apiJson('/api/auth/login/totp', {
      method: 'POST',
      body: { code: recoveryCodes[0] },
    });
    expect(rcReuse.status).toBe(401);

    // Sign in with live TOTP code for subsequent tests
    const totpLogin = await apiJson<{ csrfToken: string; usedRecoveryCode: boolean }>(
      '/api/auth/login/totp',
      {
        method: 'POST',
        body: { code: generateTotpCode(totpSecret) },
      },
    );
    expect(totpLogin.status).toBe(200);
    expect(totpLogin.data.usedRecoveryCode).toBe(false);
    sessionCookie = extractCookie(totpLogin.setCookie, 'cc_session') ?? '';
    csrfToken = totpLogin.data.csrfToken;
  });

  it('pairs real cc-host, runs live PTY echo & power guard, replays events across disconnect, revokes token, and audits all actions', async () => {
    // 1. Generate one-time pairing code
    const pcRes = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
      method: 'POST',
      cookie: sessionCookie,
      csrf: csrfToken,
      body: { labelHint: 'E2E-Real-Host' },
    });
    expect(pcRes.status).toBe(201);
    const code = pcRes.data.code;

    // 2. Run real `cc-host pair`
    const cfgPath = path.join(tmpDir, 'host.json');
    await execFileAsync(hostBin, [
      'pair',
      '--cloud',
      server.url,
      '--code',
      code,
      '--config',
      cfgPath,
    ]);
    expect(fs.existsSync(cfgPath)).toBe(true);
    if (process.platform !== 'win32') {
      const mode = fs.statSync(cfgPath).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    // Pairing code cannot be reused
    const reusePair = await apiJson('/api/hosts/pair', {
      method: 'POST',
      body: { code, name: 'Rogue', os: 'linux', arch: 'amd64', version: '0.1.0' },
    });
    expect(reusePair.status).toBe(401);

    // 3. Start real `cc-host run`
    hostProc = spawn(hostBin, ['run', '--config', cfgPath], {
      env: {
        ...process.env,
        CC_HOST_HEARTBEAT_MS: '300',
        CC_HOST_BASE_BACKOFF_MS: '150',
        CC_HOST_EMIT_INTERVAL_MS: '200',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // Wait for host online + initial host_started event persisted
    const onlineHost = await waitFor(async () => {
      const list = await apiJson<{
        items: Array<{ id: string; name: string; online: boolean; lastAckSeq: number }>;
      }>('/api/hosts', { cookie: sessionCookie });
      const found = list.data.items.find((h) => h.name === 'E2E-Real-Host');
      if (found && found.online && found.lastAckSeq >= 2) return found;
      return null;
    });
    pairedHostId = onlineHost.id;

    // 4. Reject unauthenticated /ws/client upgrade
    const unauthWsStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${server.wsUrl}/ws/client`);
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('open', () => {
        ws.close();
        resolve(200);
      });
    });
    expect(unauthWsStatus).toBe(401);

    // 5. Open authenticated /ws/client and verify real PTY echo + power guard
    const clientWs = new WebSocket(`${server.wsUrl}/ws/client`, {
      headers: { cookie: sessionCookie },
    });
    await new Promise<void>((resolve, reject) => {
      clientWs.once('open', () => resolve());
      clientWs.once('error', reject);
    });

    let ptyOutputBuf = '';
    clientWs.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as WSFrame;
      if (frame.type === 'pty.output' && frame.payload) {
        const ev = frame.payload as PtyOutputEvent;
        if (ev.dataBase64) {
          ptyOutputBuf += Buffer.from(ev.dataBase64, 'base64').toString('utf8');
        }
      }
    });

    const ptyId = 'pty_m0_e2e_1';
    clientWs.send(
      JSON.stringify(
        createWSFrame('pty.open', {
          ptyId,
          hostId: pairedHostId,
          shell: '/bin/sh',
          cols: 80,
          rows: 24,
        }),
      ),
    );

    await new Promise((r) => setTimeout(r, 300));
    clientWs.send(
      JSON.stringify(
        createWSFrame('pty.input', {
          ptyId,
          hostId: pairedHostId,
          dataBase64: Buffer.from('echo m0_e2e_pty_verified\n', 'utf8').toString('base64'),
        }),
      ),
    );

    await waitFor(async () => (ptyOutputBuf.includes('m0_e2e_pty_verified') ? true : null), 10_000);

    // Trigger shutdown hard guard over real remote PTY
    clientWs.send(
      JSON.stringify(
        createWSFrame('pty.input', {
          ptyId,
          hostId: pairedHostId,
          dataBase64: Buffer.from('shutdown -h now\n', 'utf8').toString('base64'),
        }),
      ),
    );
    await waitFor(async () => (ptyOutputBuf.includes('GUARD BLOCKED') ? true : null), 8_000);

    clientWs.send(JSON.stringify(createWSFrame('pty.close', { ptyId, hostId: pairedHostId })));
    clientWs.close();

    // 6. Force transient disconnect and verify gap-free sequenced event replay
    const preDropRes = await apiJson<{ items: Array<{ seq: number }> }>(
      `/api/hosts/${pairedHostId}/events`,
      { cookie: sessionCookie },
    );
    const preDropSeq = preDropRes.data.items.at(-1)?.seq ?? 0;
    expect(preDropSeq).toBeGreaterThanOrEqual(2);

    expect(server.hub.dropHostConnectionForReconnect(pairedHostId)).toBe(true);

    // Wait for automatic reconnect and at least 3 more events replayed/persisted
    const postReplayEvents = await waitFor(async () => {
      const evRes = await apiJson<{ items: Array<{ seq: number }> }>(
        `/api/hosts/${pairedHostId}/events`,
        { cookie: sessionCookie },
      );
      if (evRes.data.items.length >= preDropSeq + 3 && server.hub.isHostOnline(pairedHostId)) {
        return evRes.data.items;
      }
      return null;
    }, 10_000);

    // Assert strictly contiguous 1..N with zero gaps and zero duplicates
    const seqs = postReplayEvents.map((e) => e.seq);
    for (let i = 0; i < seqs.length; i++) {
      expect(seqs[i]).toBe(i + 1);
    }

    // 7. Instant token revocation disconnects host and causes clean exit (no infinite reconnect)
    const exitPromise = new Promise<number | null>((resolve) => {
      hostProc!.once('exit', (exitCode) => resolve(exitCode));
    });

    const revokeRes = await apiJson('/api/hosts/' + pairedHostId + '/revoke', {
      method: 'POST',
      cookie: sessionCookie,
      csrf: csrfToken,
      body: {},
    });
    expect(revokeRes.status).toBe(200);

    await waitFor(async () => (!server.hub.isHostOnline(pairedHostId) ? true : null), 5_000);
    await Promise.race([
      exitPromise,
      new Promise((_, rej) => setTimeout(() => rej(new Error('cc-host did not exit after revocation')), 6_000)),
    ]);

    // 8. Verify immutable audit log completeness & absence of DELETE endpoint
    const auditRes = await apiJson<{ items: Array<{ action: string }> }>('/api/audit-logs?limit=100', {
      cookie: sessionCookie,
    });
    expect(auditRes.status).toBe(200);
    const actions = new Set(auditRes.data.items.map((a) => a.action));
    for (const expectedAction of [
      'auth.bootstrap',
      'auth.login.recovery_code',
      'auth.login.totp',
      'host.pairing_code.created',
      'host.paired',
      'pty.opened',
      'pty.closed',
      'host.revoked',
    ]) {
      expect(actions.has(expectedAction)).toBe(true);
    }

    const delAudit = await apiJson('/api/audit-logs', {
      method: 'DELETE',
      cookie: sessionCookie,
      csrf: csrfToken,
    });
    expect(delAudit.status).toBe(404);
  });
});
