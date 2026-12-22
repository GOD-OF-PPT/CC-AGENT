import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { sha256Hex } from '../src/auth/session.js';
import { hostEvents, hosts } from '../src/db/schema.js';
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

      ws.close();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
