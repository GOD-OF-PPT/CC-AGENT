import { and, eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { consumeChallenge } from '../src/auth/passkey.js';
import { sha256Hex } from '../src/auth/session.js';
import { patchPgQueryable, wrapPgPoolForSafeParams } from '../src/db/index.js';
import {
  auditLogs,
  authSessions,
  approvals,
  hostEvents,
  hosts,
  pairingCodes,
  projects,
  sessions,
  tasks,
  users,
  webauthnChallenges,
} from '../src/db/schema.js';
import {
  sanitizePgJsonEscapeString,
  sanitizePgQueryParams,
  sanitizePgString,
  sanitizePgValue,
} from '../src/lib/pgSafeJson.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';

describe('PostgreSQL NUL / surrogate sanitization & HostHub poison-pill resilience', () => {
  const runningServers: RunningCloudServer[] = [];

  afterEach(async () => {
    while (runningServers.length > 0) {
      const s = runningServers.pop();
      if (s) await s.close();
    }
  });

  it('strips raw NUL bytes and odd-backslash JSON \\u0000 escapes while preserving literal \\\\u0000 user text and valid emojis', () => {
    expect(sanitizePgString('clean text 😀')).toBe('clean text 😀');
    expect(sanitizePgString('orm.json: Unexpected token \u0000\u0000{')).toBe(
      'orm.json: Unexpected token {',
    );
    // Lone surrogate gets replaced with U+FFFD, while valid surrogate pair 😀 stays intact
    expect(sanitizePgString('bad \uD800 lone and good 😀')).toBe('bad \uFFFD lone and good 😀');

    // JSON-serialized NUL bytes (including consecutive `\u0000\u0000` and odd backslashes `\\\u0000`)
    const poisonJson = JSON.stringify({
      text: 'orm.json: Unexpected token "{\u0000\u0000a\\\u0000b"',
      literalCode: 'replace(/\\u0000/g, "")',
      emoji: '😀',
    });
    expect(poisonJson).toContain('\\u0000');
    const cleanedJson = sanitizePgJsonEscapeString(poisonJson);
    const reparsed = JSON.parse(cleanedJson) as {
      text: string;
      literalCode: string;
      emoji: string;
    };
    expect(reparsed.text).toBe('orm.json: Unexpected token "{a\\b"');
    expect(reparsed.literalCode).toBe('replace(/\\u0000/g, "")');
    expect(reparsed.emoji).toBe('😀');

    // Recursive object key/value & query params sanitization
    const nested = sanitizePgValue({
      ['bad\0key']: ['ok', { msg: 'hello\0world', when: new Date('2026-12-22T00:00:00Z') }],
    });
    expect(Object.keys(nested)).toEqual(['badkey']);
    expect((nested.badkey as [string, { msg: string; when: Date }])[1].msg).toBe('helloworld');

    const params = sanitizePgQueryParams([poisonJson, 'raw\0text', 42, null]);
    expect(params?.[1]).toBe('rawtext');
    expect(params?.[2]).toBe(42);
    expect(JSON.parse(String(params?.[0])).literalCode).toBe('replace(/\\u0000/g, "")');
  });

  it('preserves literal \\u0000/\\uD800 in plain TEXT params, sanitizes DAG shared references & tricky surrogate escapes, and enforces PGlite parity', async () => {
    expect(sanitizePgString('\uD800\u0000\uDC00')).toBe('\uFFFD\uFFFD');

    const trickyJson = JSON.stringify({ tricky: '\\uD800\uDC00', pair: '😀' });
    expect(JSON.parse(sanitizePgJsonEscapeString(trickyJson))).toEqual({
      tricky: '\\uD800\uFFFD',
      pair: '😀',
    });
    expect(sanitizePgJsonEscapeString('frag \\\\uD800\\uDC00 end')).toBe('frag \\\\uD800\\uFFFD end');
    expect(sanitizePgJsonEscapeString('frag \\uD800\\\\uDC00 end')).toBe('frag \\uFFFD\\\\uDC00 end');

    const shared = { msg: 'hello\0world', lone: '\uD800' };
    const dag = sanitizePgValue({ a: shared, b: shared });
    expect(dag.a).toEqual({ msg: 'helloworld', lone: '\uFFFD' });
    expect(dag.b).toEqual({ msg: 'helloworld', lone: '\uFFFD' });

    const cyclic: Record<string, unknown> = { text: 'ok\0!' };
    cyclic.self = cyclic;
    expect(sanitizePgValue(cyclic).text).toBe('ok!');

    const plainCode = 'const re = /\\u0000/g; const lone = "\\uD800";';
    expect(sanitizePgQueryParams([plainCode, 'raw\0byte + literal \\u0000'])).toEqual([
      plainCode,
      'rawbyte + literal \\u0000',
    ]);

    // Whitespace-padded JSON strings (e.g. pretty-printed or newline-terminated) must still sanitize JSON escapes
    const paddedJson = '  {\n  "bad": "\\u0000hi\\uD800",\n  "literal": "\\\\u0000"\n}\n';
    const cleanedPadded = sanitizePgQueryParams([paddedJson])?.[0] as string;
    expect(JSON.parse(cleanedPadded)).toEqual({ bad: 'hi\uFFFD', literal: '\\u0000' });

    // End-to-end real PGlite DB write: poison JSONB cleaned, literal TEXT `\u0000` preserved
    const server = await startCloudServer({ port: 0, databaseUrl: 'pglite://memory' });
    runningServers.push(server);

    const hostId = 'hst_pglite_parity';
    await server.dbHandle.db.insert(hosts).values({
      id: hostId,
      name: 'PGLITE-PARITY',
      os: 'darwin',
      arch: 'arm64',
      version: '0.4.22',
      tokenHash: sha256Hex('tok_pglite_parity'),
      online: false,
    });
    await server.dbHandle.db.insert(projects).values({
      id: 'prj_pglite_parity',
      hostId,
      name: 'parity-repo',
      repoPath: '/tmp/parity-repo',
    });
    await server.dbHandle.db.insert(tasks).values({
      id: 't_pglite_parity',
      projectId: 'prj_pglite_parity',
      hostId,
      title: 'Keep literal \\u0000 in title',
      description: plainCode,
      sourceRefJson: {
        poison: 'bad\u0000value',
        tricky: '\\uD800\uDC00',
        literal: 'replace(/\\u0000/g, "")',
      },
    });

    const [saved] = await server.dbHandle.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, 't_pglite_parity'))
      .limit(1);
    expect(saved?.description).toBe(plainCode);
    expect(saved?.title).toBe('Keep literal \\u0000 in title');
    expect(saved?.sourceRefJson).toEqual({
      poison: 'badvalue',
      tricky: '\\uD800\uFFFD',
      literal: 'replace(/\\u0000/g, "")',
    });
  });

  it('serializes burst host.event frames in strict FIFO order with monotonic lastAckSeq and isolates malformed cookies / broken client sockets', async () => {
    const server = await startCloudServer({ port: 0, databaseUrl: 'pglite://memory' });
    runningServers.push(server);

    const hostId = 'hst_fifo_order';
    const token = 'tok_fifo_order_123456';
    await server.dbHandle.db.insert(hosts).values({
      id: hostId,
      name: 'FIFO-HOST',
      os: 'darwin',
      arch: 'arm64',
      version: '0.4.22',
      tokenHash: sha256Hex(token),
      online: false,
      lastAckSeq: 9,
    });
    await server.dbHandle.db.insert(users).values({
      id: 'usr_fifo',
      username: 'fifo_owner',
      displayName: 'FIFO Owner',
    });
    const sessionToken = 'tok_client_session_fifo_test';
    await server.dbHandle.db.insert(authSessions).values({
      id: sha256Hex(sessionToken),
      userId: 'usr_fifo',
      csrfToken: 'csrf_fifo_test',
      expiresAt: new Date(Date.now() + 3_600_000),
    });

    // Delay listener on seq=10 so unserialized concurrent dispatch would let seq=11 overtake seq=10
    const listenerOrder: number[] = [];
    server.hub.onHostEvent(async (_hid, env) => {
      if (env.seq === 10) await new Promise((r) => setTimeout(r, 80));
      listenerOrder.push(env.seq);
    });

    const openWs = (url: string, headers: Record<string, string>) =>
      new Promise<WebSocket>((resolve, reject) => {
        const sock = new WebSocket(url, { headers });
        sock.once('open', () => resolve(sock));
        sock.once('error', reject);
      });

    // Malformed `%E0%A4%A` unrelated cookie must NOT crash parseCookies during /ws/client upgrade
    const clientWs = await openWs(`${server.wsUrl}/ws/client`, {
      Cookie: `broken_cookie=%E0%A4%A; cc_session=${sessionToken}`,
    });
    // Inject a throwing client socket BEFORE healthyClientWs so Map iteration hits the throw first
    const internalClients = (
      server.hub as unknown as { clients: Map<string, { ws: { readyState: number; send: () => void } }> }
    ).clients;
    internalClients.set('cli_broken_thrower', {
      ws: {
        readyState: WebSocket.OPEN,
        send: () => {
          throw new Error('simulated EPIPE on broken client socket');
        },
      },
    });
    const healthyClientWs = await openWs(`${server.wsUrl}/ws/client`, {
      Cookie: `cc_session=${sessionToken}`,
    });
    const hostWs = await openWs(`${server.wsUrl}/ws/host`, {
      Authorization: `Bearer ${token}`,
      'X-Host-ID': hostId,
    });

    const clientReceivedSeqs: number[] = [];
    const healthyReceivedSeqs: number[] = [];
    const ackSeqs: number[] = [];
    const collectSeq = (target: number[], field: 'seq' | 'ackSeq', frameType: string) => (data: Buffer) => {
      try {
        const f = JSON.parse(data.toString()) as { type?: string; payload?: Record<string, unknown> };
        if (f.type === frameType && typeof f.payload?.[field] === 'number') {
          target.push(f.payload[field] as number);
        }
      } catch {
        // ignore
      }
    };
    clientWs.on('message', collectSeq(clientReceivedSeqs, 'seq', 'host.event'));
    healthyClientWs.on('message', collectSeq(healthyReceivedSeqs, 'seq', 'host.event'));
    hostWs.on('message', collectSeq(ackSeqs, 'ackSeq', 'cloud.ack'));

    hostWs.send(
      JSON.stringify({
        type: 'host.hello',
        ts: new Date().toISOString(),
        payload: { hostId, name: 'FIFO-HOST', os: 'darwin', arch: 'arm64', version: '0.4.22', lastSeq: 9 },
      }),
    );

    for (const ev of [
      { seq: 10, eventType: 'error', payload: { message: 'boom' } },
      { seq: 11, eventType: 'status', payload: { status: 'idle' } },
      { seq: 12, eventType: 'message', payload: { role: 'assistant', text: 'after' } },
    ]) {
      hostWs.send(
        JSON.stringify({
          type: 'host.event',
          seq: ev.seq,
          ts: new Date().toISOString(),
          payload: { seq: ev.seq, hostId, eventType: ev.eventType, payload: ev.payload },
        }),
      );
    }

    const deadline = Date.now() + 4_000;
    while (
      Date.now() < deadline &&
      (clientReceivedSeqs.length < 3 || healthyReceivedSeqs.length < 3)
    ) {
      await new Promise((r) => setTimeout(r, 30));
    }

    expect(listenerOrder).toEqual([10, 11, 12]);
    expect(ackSeqs).toEqual([10, 11, 12]);
    expect(clientReceivedSeqs).toEqual([10, 11, 12]);
    expect(healthyReceivedSeqs).toEqual([10, 11, 12]);
    internalClients.delete('cli_broken_thrower');

    const [updatedHost] = await server.dbHandle.db
      .select()
      .from(hosts)
      .where(eq(hosts.id, hostId))
      .limit(1);
    expect(Number(updatedHost?.lastAckSeq)).toBe(12);

    hostWs.close();
    clientWs.close();
    healthyClientWs.close();
  });

  it('sanitizes Drizzle 2-arg query(configObject, params), config.values, Submittable instances, and pool.connect() clients', async () => {
    const captured: Array<{ first: unknown; second?: unknown }> = [];
    const makeFakeClient = () => ({
      query(first: unknown, second?: unknown) {
        captured.push({ first, second });
        return Promise.resolve({ rows: [] });
      },
    });

    const poisonJson = JSON.stringify({ msg: 'bad\u0000\uD800ok', literal: 'keep\\u0000' });

    // 1. Drizzle node-postgres 2-arg form: client.query({ name, text, rowMode: 'array' }, params)
    const fakePool = Object.assign(makeFakeClient(), {
      async connect() {
        return makeFakeClient();
      },
    });
    const wrappedPool = wrapPgPoolForSafeParams(fakePool as unknown as import('pg').Pool);
    await (wrappedPool as unknown as { query: (a: unknown, b?: unknown) => Promise<unknown> }).query(
      { name: 'ins_1', text: 'INSERT INTO host_events VALUES ($1, $2)', rowMode: 'array' },
      [poisonJson, 'raw\u0000text'],
    );
    expect(captured).toHaveLength(1);
    const drizzleParams = captured[0]!.second as string[];
    expect(JSON.parse(drizzleParams[0]!).msg).toBe('bad\uFFFDok');
    expect(JSON.parse(drizzleParams[0]!).literal).toBe('keep\\u0000');
    expect(drizzleParams[1]).toBe('rawtext');

    // 2. pool.connect() client also sanitizes 2-arg Drizzle queries
    const client = await wrappedPool.connect();
    await (client as unknown as { query: (a: unknown, b?: unknown) => Promise<unknown> }).query(
      { text: 'UPDATE tasks SET title = $1', rowMode: 'array' },
      ['title\u0000end'],
    );
    expect((captured[1]!.second as string[])[0]).toBe('titleend');

    // 3. Non-plain Query class instance preserves prototype while sanitizing .values
    class FakeSubmittable {
      values: unknown[];
      constructor(values: unknown[]) {
        this.values = values;
      }
      isSubmittable() {
        return true;
      }
    }
    const sub = new FakeSubmittable(['sub\u0000val']);
    const standalone = patchPgQueryable(makeFakeClient());
    await standalone.query(sub);
    const receivedSub = captured[2]!.first as FakeSubmittable;
    expect(receivedSub).toBeInstanceOf(FakeSubmittable);
    expect(receivedSub.isSubmittable()).toBe(true);
    expect(receivedSub.values[0]).toBe('subval');
  });

  it('persists sanitized host.event containing UTF-16LE \\u0000 payloads, sends cloud.ack, and isolates throwing hostFrameHandlers without disconnecting', async () => {
    const server = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
    });
    runningServers.push(server);

    const hostId = 'hst_poison_pill_test';
    const token = 'tok_poison_pill_test_123456';
    await server.dbHandle.db.insert(hosts).values({
      id: hostId,
      name: 'DESKTOP-TEST',
      os: 'windows',
      arch: 'amd64',
      version: '0.4.22',
      tokenHash: sha256Hex(token),
      online: false,
      lastAckSeq: 1566920,
    });

    // Register a deliberately throwing frame handler to verify unhandled rejections are isolated
    server.hub.setHostFrameHandler(async (_hid, frame) => {
      if (frame.type === 'custom.boom' as unknown as typeof frame.type) {
        throw new Error('simulated handler crash');
      }
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const ws = new WebSocket(`${server.wsUrl}/ws/host`, {
        headers: {
          Authorization: `Bearer ${token}`,
          'X-Host-ID': hostId,
        },
      });

      const received: Array<{ type: string; payload?: Record<string, unknown> }> = [];
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      ws.on('message', (data) => {
        try {
          received.push(JSON.parse(data.toString()));
        } catch {
          // ignore
        }
      });

      ws.send(
        JSON.stringify({
          type: 'host.hello',
          ts: new Date().toISOString(),
          payload: {
            hostId,
            name: 'DESKTOP-TEST',
            os: 'windows',
            arch: 'amd64',
            version: '0.4.22',
            lastSeq: 1566921,
            clis: [],
            capabilities: [],
          },
        }),
      );

      // Send exact poison-pill event resembling Windows UTF-16LE JSON parse error with \u0000
      ws.send(
        JSON.stringify({
          type: 'host.event',
          seq: 1566921,
          ts: new Date().toISOString(),
          payload: {
            seq: 1566921,
            hostId,
            eventType: 'tool_result',
            payload: {
              output: 'orm.json: Unexpected token \uFFFD, "\uFFFD\uFFFD{\u0000\u0000" + literal \\u0000',
            },
          },
        }),
      );

      // Trigger throwing frame handler
      ws.send(
        JSON.stringify({
          type: 'custom.boom',
          ts: new Date().toISOString(),
          payload: {},
        }),
      );

      // Wait for cloud.ack confirming seq 1566921
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const ack = received.find(
          (f) => f.type === 'cloud.ack' && Number(f.payload?.ackSeq) === 1566921,
        );
        if (ack) break;
        await new Promise((r) => setTimeout(r, 30));
      }

      const ackFrame = received.find(
        (f) => f.type === 'cloud.ack' && Number(f.payload?.ackSeq) === 1566921,
      );
      expect(ackFrame).toBeDefined();
      expect(ws.readyState).toBe(WebSocket.OPEN);
      expect(unhandled).toHaveLength(0);

      const storedEvents = await server.dbHandle.db
        .select()
        .from(hostEvents)
        .where(eq(hostEvents.hostId, hostId));
      expect(storedEvents).toHaveLength(1);
      const outputText = String((storedEvents[0]!.payloadJson as Record<string, unknown>).output);
      expect(outputText).not.toContain('\u0000');
      expect(outputText).toContain('literal \\u0000');

      const [updatedHost] = await server.dbHandle.db
        .select()
        .from(hosts)
        .where(eq(hosts.id, hostId))
        .limit(1);
      expect(Number(updatedHost?.lastAckSeq)).toBe(1566921);

      const sendEvent = (seq: unknown, envelopeSeq = seq) => ws.send(JSON.stringify({
        type: 'host.event',
        seq: envelopeSeq,
        ts: new Date().toISOString(),
        payload: { seq, hostId, eventType: 'status', payload: { status: 'running' } },
      }));
      const acks = () => received.filter((f) => f.type === 'cloud.ack').map((f) => f.payload?.ackSeq);

      for (const invalid of [1566922.5, '1566922', null, -1, 0, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1]) {
        sendEvent(invalid);
      }
      sendEvent(1566922, 1566923);
      for (const seq of [1566925, 1566923, 1566924, 1566921]) sendEvent(seq);
      await expect.poll(acks).toEqual([1566921, 1566921]);
      expect(await server.dbHandle.db.select().from(hostEvents).where(eq(hostEvents.hostId, hostId))).toHaveLength(1);

      sendEvent(1566922);
      await expect.poll(acks).toEqual([1566921, 1566921, 1566922, 1566923, 1566924, 1566925]);
      const [hostAfterBurst] = await server.dbHandle.db
        .select()
        .from(hosts)
        .where(eq(hosts.id, hostId))
        .limit(1);
      expect(Number(hostAfterBurst?.lastAckSeq)).toBe(1566925);

      ws.close();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('rolls back events when their watermark cannot persist and resumes on a replacement socket', async () => {
    const server = await startCloudServer({ port: 0, databaseUrl: 'pglite://memory' });
    runningServers.push(server);
    const db = server.dbHandle.db;
    const hostId = 'hst_replay_rollback';
    const token = crypto.randomUUID();
    await db.insert(hosts).values({
      id: hostId, tokenHash: sha256Hex(token), name: 'TEST', os: 'windows', arch: 'amd64', version: 'test',
    });
    const connect = () => new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`${server.wsUrl}/ws/host`, { headers: { Authorization: `Bearer ${token}` } });
      ws.once('open', () => resolve(ws));
      ws.once('error', reject);
    });
    const send = (ws: WebSocket, type: string, payload: object) =>
      ws.send(JSON.stringify({ type, payload, ts: new Date().toISOString() }));
    const persisted = () => db.select().from(hostEvents).where(eq(hostEvents.hostId, hostId));
    const processStarts = () => db.select({ detail: auditLogs.detailJson }).from(auditLogs).where(and(
      eq(auditLogs.targetId, hostId), eq(auditLogs.action, 'host.process_started'),
    ));

    const invalid = await connect();
    const invalidClosed = new Promise((resolve) => invalid.once('close', resolve));
    send(invalid, 'host.hello', { hostId, lastSeq: '1' });
    expect(await invalidClosed).toBe(1008);

    await db.execute(sql`ALTER TABLE hosts ADD CONSTRAINT test_reject_ack CHECK (last_ack_seq <> 1)`);
    const first = await connect();
    const firstClosed = new Promise((resolve) => first.once('close', resolve));
    const firstTypes: string[] = [];
    first.on('message', (raw) => firstTypes.push(JSON.parse(raw.toString()).type));
    send(first, 'host.hello', { hostId, lastSeq: 1, processStartId: 'boot_first' });
    send(first, 'host.event', { hostId, seq: 1, eventType: 'status' });
    expect(await firstClosed).toBe(1011);
    expect(firstTypes).toContain('cloud.welcome');
    expect(firstTypes).not.toContain('cloud.ack');
    expect(await persisted()).toEqual([]);
    expect(await processStarts()).toEqual([{ detail: { processStartId: 'boot_first' } }]);
    await db.execute(sql`ALTER TABLE hosts DROP CONSTRAINT test_reject_ack`);

    const restarts: boolean[] = [];
    server.hub.onHostOnline((_hostId, meta) => { restarts.push(Boolean(meta?.processRestarted)); });
    const replayed = await connect();
    const acks: number[] = [];
    replayed.on('message', (raw) => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === 'cloud.ack') acks.push(frame.payload.ackSeq);
    });
    send(replayed, 'host.hello', { hostId, lastSeq: 1, processStartId: 'boot_first' });
    send(replayed, 'host.event', {
      hostId, seq: 1, eventType: 'status', payload: { event: 'host_started' },
    });
    await expect.poll(() => acks).toEqual([1]);
    expect(await persisted()).toHaveLength(1);
    send(replayed, 'host.event', { hostId, seq: 3, eventType: 'status', payload: { source: 'replaced' } });
    send(replayed, 'host.event', { hostId, seq: 1, eventType: 'status' });
    await expect.poll(() => acks).toEqual([1, 1]);

    const sameProcess = await connect();
    send(sameProcess, 'host.hello', { hostId, lastSeq: 3, processStartId: 'boot_first' });
    await expect.poll(() => restarts).toEqual([false, false]);

    // A new process can report the same lastSeq as the old process's persisted watermark.
    const restarted = await connect();
    const newAcks: number[] = [];
    restarted.on('message', (raw) => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === 'cloud.ack') newAcks.push(frame.payload.ackSeq);
    });
    send(restarted, 'host.hello', { hostId, lastSeq: 1, processStartId: 'boot_second' });
    send(restarted, 'host.event', {
      hostId, seq: 2, eventType: 'status', payload: { event: 'host_started' },
    });
    await expect.poll(() => newAcks).toEqual([2]);
    expect(restarts).toEqual([false, false, true]);
    expect((await persisted()).map((ev) => ev.seq).sort()).toEqual([1, 2]);
    expect(await processStarts()).toHaveLength(2);
    restarted.close();
  });

  it('tolerates unrelated malformed percent-encoded browser cookies during /ws/client upgrade', async () => {
    const server = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
    });
    runningServers.push(server);

    const rawSessionToken = 'tok_client_cookie_resilience_test';
    await server.dbHandle.db.insert(users).values({
      id: 'usr_cookie_test',
      username: 'owner',
      displayName: 'Owner',
    });
    await server.dbHandle.db.insert(authSessions).values({
      id: sha256Hex(rawSessionToken),
      userId: 'usr_cookie_test',
      csrfToken: 'csrf_test',
      expiresAt: new Date(Date.now() + 3600_000),
    });

    const ws = new WebSocket(`${server.wsUrl}/ws/client`, {
      headers: {
        Cookie: `broken_third_party=100%E0%A4%A; cc_session=${rawSessionToken}`,
      },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.close();
  });

  it('deduplicates replayed host.event seqs, keeps host.hello lastAckSeq authoritative, rejects replaced-socket RPCs, and enforces cross-host RPC isolation', async () => {
    const server = await startCloudServer({ port: 0, databaseUrl: 'pglite://memory' });
    runningServers.push(server);

    const [hostA, tokenA, hostB, tokenB] = [
      'hst_replay_dedup_a',
      'tok_replay_dedup_a_123456',
      'hst_replay_dedup_b',
      'tok_replay_dedup_b_123456',
    ];
    await server.dbHandle.db.insert(hosts).values([
      { id: hostA, name: 'HOST-A', os: 'darwin', arch: 'arm64', version: '0.4.22', tokenHash: sha256Hex(tokenA), online: false, lastAckSeq: 199 },
      { id: hostB, name: 'HOST-B', os: 'darwin', arch: 'arm64', version: '0.4.22', tokenHash: sha256Hex(tokenB), online: false, lastAckSeq: 0 },
    ]);
    await server.dbHandle.db.insert(projects).values({ id: 'prj_replay_a', hostId: hostA, name: 'replay-repo', repoPath: '/tmp/replay-repo' });
    await server.dbHandle.db.insert(tasks).values({ id: 't_replay_a', projectId: 'prj_replay_a', hostId: hostA, title: 'Replay Task', status: 'running', harness: 'codex', model: 'gpt-6.2-sol' });
    await server.dbHandle.db.insert(sessions).values({ id: 'ses_replay_a', taskId: 't_replay_a', hostId: hostA, harness: 'codex', model: 'gpt-6.2-sol', status: 'running' });
    await server.dbHandle.db.insert(users).values({ id: 'usr_replay', username: 'replay_owner', displayName: 'Replay Owner' });
    const clientTok = 'tok_client_replay_test';
    await server.dbHandle.db.insert(authSessions).values({ id: sha256Hex(clientTok), userId: 'usr_replay', csrfToken: 'csrf_replay', expiresAt: new Date(Date.now() + 3_600_000) });

    const listenerSeqs: number[] = [];
    server.hub.onHostEvent((hid, env) => {
      if (hid === hostA) listenerSeqs.push(env.seq);
    });

    const openWs = (url: string, headers: Record<string, string>) =>
      new Promise<WebSocket>((resolve, reject) => {
        const sock = new WebSocket(url, { headers });
        sock.once('open', () => resolve(sock));
        sock.once('error', reject);
      });

    const clientWs = await openWs(`${server.wsUrl}/ws/client`, { Cookie: `cc_session=${clientTok}` });
    const hostWsA1 = await openWs(`${server.wsUrl}/ws/host`, { Authorization: `Bearer ${tokenA}` });
    const hostWsB = await openWs(`${server.wsUrl}/ws/host`, { Authorization: `Bearer ${tokenB}` });

    const clientEventSeqs: number[] = [];
    const acksA1: number[] = [];
    clientWs.on('message', (data) => {
      const f = JSON.parse(data.toString()) as { type?: string; payload?: Record<string, unknown> };
      if (f.type === 'host.event' && typeof f.payload?.seq === 'number') clientEventSeqs.push(f.payload.seq);
    });
    hostWsA1.on('message', (data) => {
      const f = JSON.parse(data.toString()) as { type?: string; payload?: Record<string, unknown> };
      if (f.type === 'cloud.ack' && typeof f.payload?.ackSeq === 'number') acksA1.push(f.payload.ackSeq);
    });

    const approvalFrame = JSON.stringify({
      type: 'host.event',
      seq: 200,
      ts: new Date().toISOString(),
      payload: {
        seq: 200,
        hostId: hostA,
        taskId: 't_replay_a',
        sessionId: 'ses_replay_a',
        eventType: 'approval_request',
        payload: { rpcRequestId: 'rpc_replay_1', harness: 'codex', category: 'tool_permission', title: 'Run shell command', commandText: 'echo hi' },
      },
    });

    // 1. Replay duplicate seq=200: both receive cloud.ack(200), but listeners, approvals & broadcasts fire ONCE
    hostWsA1.send(approvalFrame);
    hostWsA1.send(approvalFrame);
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline && acksA1.length < 2) await new Promise((r) => setTimeout(r, 25));

    expect(acksA1).toEqual([200, 200]);
    expect(listenerSeqs).toEqual([200]);
    expect(clientEventSeqs).toEqual([200]);
    expect(await server.dbHandle.db.select().from(approvals).where(eq(approvals.taskId, 't_replay_a'))).toHaveLength(1);

    // 2. Cross-host RPC isolation + immediate rejection when host socket is replaced
    const rpcId = 'rpc_cross_host_iso_1';
    const rpcOutcome = server.hub
      .requestHost(hostA, { type: 'git.worktree.diff', id: rpcId, ts: new Date().toISOString(), payload: {} }, 5_000)
      .then(() => 'resolved', (err: Error) => err.message);
    hostWsB.send(JSON.stringify({ type: 'git.response', id: rpcId, ts: new Date().toISOString(), payload: { ok: true, data: { spoofed: true } } }));
    await new Promise((r) => setTimeout(r, 60));

    const tReplaceStart = Date.now();
    const hostWsA2 = await openWs(`${server.wsUrl}/ws/host`, { Authorization: `Bearer ${tokenA}` });
    expect(await rpcOutcome).toMatch(/disconnected \(replaced\)/);
    expect(Date.now() - tReplaceStart).toBeLessThan(2_000);

    // 3. cloud.welcome on replacement socket carries authoritative lastAckSeq=200 / replayFromSeq=201
    const welcomePromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('welcome timeout')), 3_000);
      hostWsA2.on('message', (data) => {
        const f = JSON.parse(data.toString()) as { type?: string; payload?: Record<string, unknown> };
        if (f.type === 'cloud.welcome') {
          clearTimeout(timer);
          resolve(f.payload ?? {});
        }
      });
    });
    hostWsA2.send(JSON.stringify({ type: 'host.hello', ts: new Date().toISOString(), payload: { hostId: hostA, name: 'HOST-A', os: 'darwin', arch: 'arm64', version: '0.4.22', lastSeq: 200 } }));
    const welcome = await welcomePromise;
    expect(welcome.lastAckSeq).toBe(200);
    expect(welcome.replayFromSeq).toBe(201);

    // 4. Synchronous ws.send throw inside requestHost must reject cleanly and leak zero pendingRpcs entries
    const hostSocketsMap = (server.hub as unknown as { hostSockets: Map<string, unknown> }).hostSockets;
    const pendingRpcsMap = (server.hub as unknown as { pendingRpcs: Map<string, unknown> }).pendingRpcs;
    hostSocketsMap.set('hst_throw_send', { readyState: WebSocket.OPEN, send: () => { throw new Error('simulated EPIPE'); } });
    await expect(
      server.hub.requestHost('hst_throw_send', { type: 'git.worktree.diff', id: 'rpc_throw_1', ts: new Date().toISOString(), payload: {} }, 5_000),
    ).rejects.toThrow(/offline/i);
    expect(pendingRpcsMap.has('rpc_throw_1')).toBe(false);
    hostSocketsMap.delete('hst_throw_send');

    hostWsA1.close();
    hostWsA2.close();
    hostWsB.close();
    clientWs.close();
  });

  it('enforces atomic single-use pairing code & WebAuthn challenge claims, bounds /api/hosts/:id/events pagination, and isolates sendToClient errors', async () => {
    const server = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      sessionSecret: 'atomic-claim-boundary-secret-32-chars!!',
      bootstrapToken: 'atomic-claim-bootstrap',
      publicOrigin: 'http://localhost:5173',
      enableAutoResidentBootstrap: false,
    });
    runningServers.push(server);

    // 1. Concurrent redemption of one single-use pairing code must mint strictly ONE host
    await server.dbHandle.db.insert(pairingCodes).values({
      id: 'prc_race_1',
      code: 'ABCD-2345',
      labelHint: 'RACE-HOST',
      expiresAt: new Date(Date.now() + 60_000),
    });
    const pairBody = JSON.stringify({
      code: 'ABCD-2345',
      name: 'RACE-HOST',
      os: 'darwin',
      arch: 'arm64',
      version: '0.4.36',
    });
    const [pairA, pairB] = await Promise.all([
      fetch(`${server.url}/api/hosts/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: pairBody,
      }),
      fetch(`${server.url}/api/hosts/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: pairBody,
      }),
    ]);
    const pairStatuses = [pairA.status, pairB.status].sort((a, b) => a - b);
    expect(pairStatuses).toEqual([201, 401]);
    const allHosts = await server.dbHandle.db.select().from(hosts);
    expect(allHosts).toHaveLength(1);
    const pairedHostId = allHosts[0]!.id;

    // 2. Concurrent consumeChallenge must allow strictly ONE consumer to receive the challenge
    await server.dbHandle.db.insert(webauthnChallenges).values({
      id: 'chg_race_1',
      challenge: 'secret-challenge-value',
      purpose: 'login',
      userId: 'usr_1',
      expiresAt: new Date(Date.now() + 60_000),
    });
    const [chA, chB] = await Promise.all([
      consumeChallenge(server.dbHandle.db, 'chg_race_1', 'login'),
      consumeChallenge(server.dbHandle.db, 'chg_race_1', 'login'),
    ]);
    const winners = [chA, chB].filter((x) => x !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.challenge).toBe('secret-challenge-value');

    // 3. GET /api/hosts/:id/events supports bounded limit & afterSeq cursor without unbounded scan
    await server.dbHandle.db.insert(users).values({
      id: 'usr_events_1',
      username: 'owner',
      displayName: 'Owner',
    });
    const sessTok = 'tok_events_page_test';
    await server.dbHandle.db.insert(authSessions).values({
      id: sha256Hex(sessTok),
      userId: 'usr_events_1',
      csrfToken: 'csrf_events_test',
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    await server.dbHandle.db.insert(hostEvents).values(
      [1, 2, 3, 4, 5].map((seq) => ({
        id: `hev_page_${seq}`,
        hostId: pairedHostId,
        seq,
        eventType: 'status',
        payloadJson: { status: 'idle', seq },
      })),
    );
    const page1Res = await fetch(`${server.url}/api/hosts/${pairedHostId}/events?limit=2`, {
      headers: { cookie: `cc_session=${sessTok}` },
    });
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as {
      items: Array<{ seq: number }>;
      hasMore: boolean;
      nextAfterSeq: number | null;
    };
    expect(page1.items.map((i) => i.seq)).toEqual([1, 2]);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextAfterSeq).toBe(2);

    const page2Res = await fetch(
      `${server.url}/api/hosts/${pairedHostId}/events?limit=10&afterSeq=${page1.nextAfterSeq}`,
      { headers: { cookie: `cc_session=${sessTok}` } },
    );
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as {
      items: Array<{ seq: number }>;
      hasMore: boolean;
      nextAfterSeq: number | null;
    };
    expect(page2.items.map((i) => i.seq)).toEqual([3, 4, 5]);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextAfterSeq).toBe(5);

    // 4. sendToClient catches synchronous ws.send errors and returns false cleanly
    const clientsMap = (
      server.hub as unknown as { clients: Map<string, { ws: { readyState: number; send: () => void } }> }
    ).clients;
    clientsMap.set('cli_throw_direct', {
      ws: {
        readyState: WebSocket.OPEN,
        send: () => {
          throw new Error('simulated EPIPE on direct client send');
        },
      },
    });
    expect(
      server.hub.sendToClient('cli_throw_direct', {
        type: 'cloud.ack',
        ts: new Date().toISOString(),
        payload: { ackSeq: 0 },
      }),
    ).toBe(false);
    clientsMap.delete('cli_throw_direct');
  });

  it('does not ack, advance lastAckSeq, or wire-broadcast a host.event whose listener throws, and reprocesses the replay once', async () => {
    const server = await startCloudServer({ port: 0, databaseUrl: 'pglite://memory' });
    runningServers.push(server);

    const hostId = 'hst_listener_retry';
    const token = 'tok_listener_retry_123456';
    await server.dbHandle.db.insert(hosts).values({
      id: hostId,
      name: 'LISTENER-RETRY-HOST',
      os: 'linux',
      arch: 'x64',
      version: '0.4.25',
      tokenHash: sha256Hex(token),
      online: false,
      lastAckSeq: 40,
    });

    const broadcasts: Array<{ type?: string; payload?: Record<string, unknown> }> = [];
    const originalBroadcast = server.hub.broadcastToClients.bind(server.hub);
    server.hub.broadcastToClients = (frame) => {
      broadcasts.push(frame as unknown as { type?: string; payload?: Record<string, unknown> });
      originalBroadcast(frame);
    };

    let failOnce = true;
    const seenSeqs: number[] = [];
    server.hub.onHostEvent(async (_hid, env) => {
      if (env.seq !== 41) return;
      if (failOnce) {
        failOnce = false;
        throw new Error('simulated approval listener failure');
      }
      seenSeqs.push(env.seq);
    });

    const frames: Array<{ type?: string; payload?: Record<string, unknown> }> = [];
    const ws = new WebSocket(`${server.wsUrl}/ws/host`, {
      headers: { Authorization: `Bearer ${token}`, 'X-Host-ID': hostId },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.on('message', (data) => {
      try {
        frames.push(JSON.parse(data.toString()) as { type?: string; payload?: Record<string, unknown> });
      } catch {
        // ignore
      }
    });
    ws.send(JSON.stringify({
      type: 'host.hello',
      ts: new Date().toISOString(),
      payload: { hostId, name: 'LISTENER-RETRY-HOST', os: 'linux', arch: 'x64', version: '0.4.25', lastSeq: 40, clis: [], capabilities: [] },
    }));
    const welcomeDeadline = Date.now() + 3_000;
    while (Date.now() < welcomeDeadline && !frames.some((f) => f.type === 'cloud.welcome')) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(frames.some((f) => f.type === 'cloud.welcome')).toBe(true);

    const eventFrame = JSON.stringify({
      type: 'host.event',
      seq: 41,
      ts: new Date().toISOString(),
      payload: {
        seq: 41,
        hostId,
        eventType: 'status',
        payload: { status: 'running' },
      },
    });
    ws.send(eventFrame);
    await new Promise((r) => setTimeout(r, 350));

    const acksAfterFailure = frames
      .filter((f) => f.type === 'cloud.ack')
      .map((f) => Number(f.payload?.ackSeq));
    expect(acksAfterFailure).not.toContain(41);
    expect(seenSeqs).toEqual([]);
    expect(broadcasts.some((f) => f.type === 'host.event' && (f.payload as { seq?: number })?.seq === 41)).toBe(false);
    const [hostAfterFailure] = await server.dbHandle.db
      .select()
      .from(hosts)
      .where(eq(hosts.id, hostId))
      .limit(1);
    expect(Number(hostAfterFailure?.lastAckSeq)).toBe(40);
    const persistedBeforeReplay = await server.dbHandle.db
      .select()
      .from(hostEvents)
      .where(eq(hostEvents.hostId, hostId));
    expect(persistedBeforeReplay.filter((e) => Number(e.seq) === 41)).toHaveLength(1);

    // Replaying the same unacknowledged seq retries listeners without duplicating persistence.
    ws.send(eventFrame);
    const replayDeadline = Date.now() + 4_000;
    while (
      Date.now() < replayDeadline &&
      !(
        frames.some((f) => f.type === 'cloud.ack' && Number(f.payload?.ackSeq) === 41) &&
        seenSeqs.length === 1 &&
        broadcasts.some((f) => f.type === 'host.event' && (f.payload as { seq?: number })?.seq === 41)
      )
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(seenSeqs).toEqual([41]);
    expect(
      frames.filter((f) => f.type === 'cloud.ack' && Number(f.payload?.ackSeq) === 41),
    ).toHaveLength(1);
    expect(
      broadcasts.filter((f) => f.type === 'host.event' && (f.payload as { seq?: number })?.seq === 41),
    ).toHaveLength(1);
    const [hostAfterReplay] = await server.dbHandle.db
      .select()
      .from(hosts)
      .where(eq(hosts.id, hostId))
      .limit(1);
    expect(Number(hostAfterReplay?.lastAckSeq)).toBe(41);
    const persistedAfterReplay = await server.dbHandle.db
      .select()
      .from(hostEvents)
      .where(eq(hostEvents.hostId, hostId));
    expect(persistedAfterReplay.filter((e) => Number(e.seq) === 41)).toHaveLength(1);

    ws.close();
  });

  it('does not ack or advance lastAckSeq when hostEvents persistence throws, and replays successfully after DB recovers', async () => {
    const server = await startCloudServer({ port: 0, databaseUrl: 'pglite://memory' });
    runningServers.push(server);

    const hostId = 'hst_persist_retry';
    const token = 'tok_persist_retry_123456';
    await server.dbHandle.db.insert(hosts).values({
      id: hostId,
      name: 'PERSIST-RETRY-HOST',
      os: 'linux',
      arch: 'x64',
      version: '0.4.25',
      tokenHash: sha256Hex(token),
      online: false,
      lastAckSeq: 50,
    });

    const dbAny = server.dbHandle.db as unknown as { insert: (table: unknown) => unknown };
    const hadOwnInsert = Object.prototype.hasOwnProperty.call(dbAny, 'insert');
    const originalInsert = dbAny.insert;
    let failOnce = true;
    dbAny.insert = function patchedInsert(this: unknown, table: unknown) {
      if (table === hostEvents && failOnce) {
        failOnce = false;
        throw new Error('simulated transient hostEvents insert failure');
      }
      return (originalInsert as (this: unknown, t: unknown) => unknown).call(this, table);
    };
    try {
      const frames: Array<{ type?: string; payload?: Record<string, unknown> }> = [];
      const ws = new WebSocket(`${server.wsUrl}/ws/host`, {
        headers: { Authorization: `Bearer ${token}`, 'X-Host-ID': hostId },
      });
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      ws.on('message', (data) => {
        try {
          frames.push(JSON.parse(data.toString()) as { type?: string; payload?: Record<string, unknown> });
        } catch {
          // ignore
        }
      });
      ws.send(JSON.stringify({
        type: 'host.hello',
        ts: new Date().toISOString(),
        payload: { hostId, name: 'PERSIST-RETRY-HOST', os: 'linux', arch: 'x64', version: '0.4.25', lastSeq: 50, clis: [], capabilities: [] },
      }));
      const welcomeDeadline = Date.now() + 3_000;
      while (Date.now() < welcomeDeadline && !frames.some((f) => f.type === 'cloud.welcome')) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(frames.some((f) => f.type === 'cloud.welcome')).toBe(true);

      const eventFrame = JSON.stringify({
        type: 'host.event',
        seq: 51,
        ts: new Date().toISOString(),
        payload: { seq: 51, hostId, eventType: 'status', payload: { status: 'running' } },
      });
      ws.send(eventFrame);
      await new Promise((r) => setTimeout(r, 300));

      expect(
        frames.filter((f) => f.type === 'cloud.ack').map((f) => Number(f.payload?.ackSeq)),
      ).not.toContain(51);
      const [hostAfterFailure] = await server.dbHandle.db
        .select()
        .from(hosts)
        .where(eq(hosts.id, hostId))
        .limit(1);
      expect(Number(hostAfterFailure?.lastAckSeq)).toBe(50);
      expect(
        await server.dbHandle.db.select().from(hostEvents).where(eq(hostEvents.hostId, hostId)),
      ).toHaveLength(0);

      ws.send(eventFrame);
      const replayDeadline = Date.now() + 4_000;
      while (
        Date.now() < replayDeadline &&
        !frames.some((f) => f.type === 'cloud.ack' && Number(f.payload?.ackSeq) === 51)
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(
        frames.filter((f) => f.type === 'cloud.ack' && Number(f.payload?.ackSeq) === 51),
      ).toHaveLength(1);
      const [hostAfterReplay] = await server.dbHandle.db
        .select()
        .from(hosts)
        .where(eq(hosts.id, hostId))
        .limit(1);
      expect(Number(hostAfterReplay?.lastAckSeq)).toBe(51);
      expect(
        await server.dbHandle.db.select().from(hostEvents).where(eq(hostEvents.hostId, hostId)),
      ).toHaveLength(1);
      ws.close();
    } finally {
      if (hadOwnInsert) {
        dbAny.insert = originalInsert;
      } else {
        delete (dbAny as { insert?: unknown }).insert;
      }
    }
  });
});
