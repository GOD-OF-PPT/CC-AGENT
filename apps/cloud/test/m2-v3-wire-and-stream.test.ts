import {
  createWSFrame,
  type CommandOutputDeltaPayload,
  type CommandOutputSubscribePayload,
  type WSFrame,
} from '@cc-agent/protocol';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { hostEvents } from '../src/db/schema.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';
import {
  coalesceTaskEventsForWire,
  DETAIL_RESPONSE_BYTE_LIMIT,
  WIRE_INLINE_BYTE_LIMIT,
} from '../src/sessions/wireProjection.js';

function extractCookie(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const parts = setCookieHeader.split(/,\s*(?=[^;]+=)/);
  for (const part of parts) {
    const first = part.split(';')[0]?.trim();
    if (first?.startsWith(`${name}=`)) return first;
  }
  return null;
}

describe('M2 v3 Slim Wire Projection, Lazy 256KiB Detail & 100ms CommandOutputHub', () => {
  let server: RunningCloudServer;
  let hostWs: WebSocket | null = null;
  let sessionCookie = '';
  let csrfToken = '';
  let hostId = '';
  let taskId = '';

  async function apiJson<T>(
    pathname: string,
    opts: { method?: string; body?: unknown } = {},
  ): Promise<{ status: number; data: T; setCookie: string | null }> {
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    if (sessionCookie) headers.cookie = sessionCookie;
    if (csrfToken && opts.method && !['GET', 'HEAD'].includes(opts.method)) {
      headers['x-csrf-token'] = csrfToken;
    }
    const res = await fetch(`${server.url}${pathname}`, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    return {
      status: res.status,
      data: (text ? JSON.parse(text) : null) as T,
      setCookie: res.headers.get('set-cookie'),
    };
  }

  beforeAll(async () => {
    server = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      bootstrapToken: 'test-bootstrap-v3-m2',
      sessionSecret: 'test-secret-v3-m2-0123456789abcdef',
    });

    const startRes = await apiJson<{
      userId: string;
      username: string;
      displayName: string;
      totpSecret: string;
    }>('/api/auth/bootstrap/start', {
      method: 'POST',
      body: { bootstrapToken: 'test-bootstrap-v3-m2', username: 'owner', displayName: 'Owner' },
    });
    const totpCode = generateTotpCode(startRes.data.totpSecret);
    const completeRes = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
      method: 'POST',
      body: {
        bootstrapToken: 'test-bootstrap-v3-m2',
        userId: startRes.data.userId,
        username: startRes.data.username,
        displayName: startRes.data.displayName,
        totpSecret: startRes.data.totpSecret,
        totpCode,
      },
    });
    sessionCookie = extractCookie(completeRes.setCookie, 'cc_session') ?? '';
    csrfToken = completeRes.data.csrfToken;

    const pairCode = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
      method: 'POST',
      body: { labelHint: 'M2-HOST' },
    });
    const paired = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
      method: 'POST',
      body: {
        code: pairCode.data.code,
        name: 'M2-HOST',
        os: 'windows',
        arch: 'amd64',
        version: '0.3.0',
        defaultCloneRoot: 'C:\\ws',
      },
    });
    hostId = paired.data.hostId;

    hostWs = new WebSocket(`${server.wsUrl}/ws/host`, {
      headers: { Authorization: `Bearer ${paired.data.deviceToken}` },
    });

    await new Promise<void>((resolve, reject) => {
      hostWs!.once('open', () => {
        hostWs!.send(
          JSON.stringify(
            createWSFrame('host.hello', {
              hostId,
              name: 'M2-HOST',
              os: 'windows',
              arch: 'amd64',
              version: '0.3.0',
              lastSeq: 0,
              capabilities: ['command.output.stream', 'harness.capabilities'],
              clis: [
                {
                  kind: 'codex',
                  installed: true,
                  capabilities: {
                    nativeResume: true,
                    activeSteer: true,
                    conversationRollback: true,
                    permissionModes: ['read_only', 'approve_writes', 'auto_in_worktree', 'full_auto'],
                    slashDiscovery: true,
                  },
                },
              ],
            }),
          ),
        );
      });
      hostWs!.on('message', (raw) => {
        const frame = JSON.parse(String(raw)) as WSFrame;
        if (frame.type === 'cloud.welcome') {
          resolve();
        } else if (frame.type === 'git.worktree.create') {
          const p = (frame.payload ?? {}) as { repoPath?: string };
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                { ok: true, data: { worktreePath: p.repoPath ?? 'C:\\ws\\demo', branchName: 'main' } },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'session.start') {
          const p = (frame.payload ?? {}) as { sessionId?: string };
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'session.response',
                { ok: true, data: { sessionId: p.sessionId, externalThreadId: 'ext_m2_1' } },
                { id: frame.id },
              ),
            ),
          );
        }
      });
      hostWs!.once('error', reject);
    });

    const projRes = await apiJson<{ id: string }>('/api/projects', {
      method: 'POST',
      body: { hostId, name: 'm2-demo', repoPath: 'C:\\ws\\demo', defaultBranch: 'main' },
    });
    const taskRes = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId: projRes.data.id,
        title: 'M2 Slim Wire & Output Hub Task',
        mode: 'main_dir',
        harness: 'codex',
        autoStart: false,
      },
    });
    taskId = taskRes.data.id;
  }, 20_000);

  afterAll(async () => {
    hostWs?.close();
    await server.close();
  });

  it('slims >2KiB tool outputs on GET /api/threads/:id & live WS while serving full detail capped at 256KiB', async () => {
    const clientWs = new WebSocket(`${server.wsUrl}/ws/client`, {
      headers: { Cookie: sessionCookie },
    });
    const liveEvents: WSFrame[] = [];
    await new Promise<void>((resolve, reject) => {
      clientWs.once('open', () => resolve());
      clientWs.once('error', reject);
      clientWs.on('message', (raw) => {
        const f = JSON.parse(String(raw)) as WSFrame;
        if (f.type === 'host.event') liveEvents.push(f);
      });
    });

    const bigOutput10k = Array.from({ length: 200 }, (_, i) => `line-${i}: ${'x'.repeat(45)}`).join('\n');
    expect(Buffer.byteLength(bigOutput10k, 'utf8')).toBeGreaterThan(WIRE_INLINE_BYTE_LIMIT * 4);

    // Emit 5 heavy tool_result events + 1 huge 300KiB tool_result event with secret
    for (let seq = 1; seq <= 5; seq++) {
      hostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            seq,
            hostId,
            taskId,
            sessionId: 'ses_m2',
            eventType: 'tool_result',
            ts: new Date().toISOString(),
            payload: {
              toolName: 'exec',
              category: 'command',
              summary: `pnpm test #${seq}`,
              callId: `call_${seq}`,
              outputPreview: bigOutput10k,
            },
          }),
        ),
      );
    }

    const hugeOutput300k = `token=sk-1234567890abcdefghijklmnop\n${'A'.repeat(300_000)}`;
    hostWs!.send(
      JSON.stringify(
        createWSFrame('host.event', {
          seq: 6,
          hostId,
          taskId,
          sessionId: 'ses_m2',
          eventType: 'tool_result',
          ts: new Date().toISOString(),
          payload: {
            toolName: 'exec',
            category: 'command',
            summary: 'dump huge log',
            callId: 'call_6',
            outputPreview: hugeOutput300k,
          },
        }),
      ),
    );

    // Wait for all 6 events to broadcast to client WS
    const startWait = Date.now();
    while (liveEvents.length < 6 && Date.now() - startWait < 5_000) {
      await new Promise((r) => setTimeout(r, 30));
    }
    clientWs.close();

    expect(liveEvents.length).toBeGreaterThanOrEqual(6);
    const liveFirst = (liveEvents[0].payload as { payload: Record<string, unknown> }).payload;
    expect(liveFirst.outputOmitted).toBe(true);
    expect(liveFirst.detailEventSeq).toBe(1);
    expect(String(liveFirst.outputPreview).length).toBeLessThan(260);

    // Verify GET /api/threads/:id snapshot achieves >= 70% wire size reduction vs raw payloads
    const threadRes = await apiJson<{
      task: { id: string };
      events: Array<{ seq: number; payload: Record<string, unknown> }>;
    }>(`/api/threads/${taskId}`);
    expect(threadRes.status).toBe(200);
    const snapshotBytes = Buffer.byteLength(JSON.stringify(threadRes.data.events), 'utf8');
    const rawBytes = 5 * Buffer.byteLength(bigOutput10k, 'utf8') + Buffer.byteLength(hugeOutput300k, 'utf8');
    expect(snapshotBytes).toBeLessThan(rawBytes * 0.3);

    const ev1 = threadRes.data.events.find((e) => e.seq === 1)!;
    expect(ev1.payload.outputOmitted).toBe(true);
    expect(ev1.payload.detailEventSeq).toBe(1);

    // Verify on-demand detail for seq=1 returns full 10KiB output
    const detail1 = await apiJson<{
      seq: number;
      fullOutput: string;
      truncatedToCap: boolean;
      totalByteSize: number;
    }>(`/api/threads/${taskId}/events/1/detail`);
    expect(detail1.status).toBe(200);
    expect(detail1.data.truncatedToCap).toBe(false);
    expect(detail1.data.fullOutput).toBe(bigOutput10k);

    // Verify on-demand detail for seq=6 caps at 256KiB and redacts secrets
    const detail6 = await apiJson<{
      seq: number;
      fullOutput: string;
      truncatedToCap: boolean;
      totalByteSize: number;
    }>(`/api/threads/${taskId}/events/6/detail`);
    expect(detail6.status).toBe(200);
    expect(detail6.data.truncatedToCap).toBe(true);
    expect(Buffer.byteLength(detail6.data.fullOutput, 'utf8')).toBeLessThanOrEqual(DETAIL_RESPONSE_BYTE_LIMIT);
    expect(detail6.data.fullOutput).toContain('[REDACTED_KEY]');
    expect(detail6.data.fullOutput).not.toContain('sk-1234567890abcdefghijklmnop');
  });

  it('coalesces 10 rapid command.output.delta bursts within 100ms, bypasses host_events DB, and replays tail on late subscribe', async () => {
    const beforeRows = await server.dbHandle.db
      .select()
      .from(hostEvents)
      .where(eq(hostEvents.taskId, taskId));
    const beforeCount = beforeRows.length;

    const client1 = new WebSocket(`${server.wsUrl}/ws/client`, {
      headers: { Cookie: sessionCookie },
    });
    const received1: CommandOutputDeltaPayload[] = [];
    await new Promise<void>((resolve, reject) => {
      client1.once('open', () => {
        client1.send(
          JSON.stringify(
            createWSFrame<CommandOutputSubscribePayload>('command.output.subscribe', {
              taskId,
              callId: 'call_stream_1',
            }),
          ),
        );
        resolve();
      });
      client1.once('error', reject);
      client1.on('message', (raw) => {
        const f = JSON.parse(String(raw)) as WSFrame;
        if (f.type === 'command.output.delta' && f.payload) {
          received1.push(f.payload as CommandOutputDeltaPayload);
        }
      });
    });

    // Small settle delay so Cloud processes subscribe frame
    await new Promise((r) => setTimeout(r, 40));

    // Burst 10 rapid chunks inside <15ms -> should coalesce into <=2 client frames over 100ms window
    for (let i = 0; i < 10; i++) {
      hostWs!.send(
        JSON.stringify(
          createWSFrame<CommandOutputDeltaPayload>('command.output.delta', {
            taskId,
            sessionId: 'ses_m2',
            callId: 'call_stream_1',
            stream: 'stdout',
            chunk: `chunk-${i}\n`,
          }),
        ),
      );
    }

    await new Promise((r) => setTimeout(r, 220));
    expect(received1.length).toBeGreaterThanOrEqual(1);
    expect(received1.length).toBeLessThanOrEqual(2);
    const merged = received1.map((d) => d.chunk).join('');
    for (let i = 0; i < 10; i++) {
      expect(merged).toContain(`chunk-${i}\n`);
    }

    // Late subscriber receives ring buffer replay immediately
    const client2 = new WebSocket(`${server.wsUrl}/ws/client`, {
      headers: { Cookie: sessionCookie },
    });
    const received2: CommandOutputDeltaPayload[] = [];
    await new Promise<void>((resolve, reject) => {
      client2.once('open', () => {
        client2.send(
          JSON.stringify(
            createWSFrame<CommandOutputSubscribePayload>('command.output.subscribe', {
              taskId,
              callId: 'call_stream_1',
            }),
          ),
        );
        resolve();
      });
      client2.once('error', reject);
      client2.on('message', (raw) => {
        const f = JSON.parse(String(raw)) as WSFrame;
        if (f.type === 'command.output.delta' && f.payload) {
          received2.push(f.payload as CommandOutputDeltaPayload);
        }
      });
    });

    await new Promise((r) => setTimeout(r, 80));
    expect(received2.some((d) => d.replay === true && d.chunk.includes('chunk-9\n'))).toBe(true);

    // Unsubscribe stops further delivery
    client1.send(
      JSON.stringify(
        createWSFrame<CommandOutputSubscribePayload>('command.output.unsubscribe', {
          taskId,
          callId: 'call_stream_1',
        }),
      ),
    );
    await new Promise((r) => setTimeout(r, 40));
    const countBeforeUnsubChunk = received1.length;

    hostWs!.send(
      JSON.stringify(
        createWSFrame<CommandOutputDeltaPayload>('command.output.delta', {
          taskId,
          sessionId: 'ses_m2',
          callId: 'call_stream_1',
          stream: 'stdout',
          chunk: 'after-unsub\n',
          eof: true,
        }),
      ),
    );
    await new Promise((r) => setTimeout(r, 120));
    expect(received1.length).toBe(countBeforeUnsubChunk);
    expect(received2.some((d) => d.chunk.includes('after-unsub\n') && d.eof === true)).toBe(true);

    client1.close();
    client2.close();

    // Confirm ZERO rows were written to host_events by CommandOutputHub
    const afterRows = await server.dbHandle.db
      .select()
      .from(hostEvents)
      .where(eq(hostEvents.taskId, taskId));
    expect(afterRows.length).toBe(beforeCount);
  });

  it('preserves streamStartedAt, streamFirstTextLen, and streamChunkCount when coalescing streaming runs', () => {
    const t0 = new Date('2026-12-21T10:00:00.000Z');
    const t1 = new Date('2026-12-21T10:00:05.000Z');
    const t2 = new Date('2026-12-21T10:00:06.000Z');
    const t3 = new Date('2026-12-21T10:00:07.000Z');

    const coalesced = coalesceTaskEventsForWire([
      {
        id: 'u1',
        seq: -1,
        sessionId: 'ses_1',
        eventType: 'message',
        payloadJson: { role: 'user', text: 'hello' },
        createdAt: t0,
      },
      {
        id: 'm1',
        seq: 1,
        sessionId: 'ses_1',
        eventType: 'message',
        payloadJson: { role: 'assistant', delta: true, text: 'First ' },
        createdAt: t1,
      },
      {
        id: 'm2',
        seq: 2,
        sessionId: 'ses_1',
        eventType: 'message',
        payloadJson: { role: 'assistant', delta: true, text: 'second ' },
        createdAt: t2,
      },
      {
        id: 'm3',
        seq: 3,
        sessionId: 'ses_1',
        eventType: 'message',
        payloadJson: { role: 'assistant', delta: true, text: 'third' },
        createdAt: t3,
      },
    ]);

    expect(coalesced).toHaveLength(2);
    const mergedMsg = coalesced[1]!;
    expect(mergedMsg.id).toBe('m1');
    expect(mergedMsg.seq).toBe(3);
    expect(mergedMsg.createdAt).toBe(t3.toISOString());
    expect(mergedMsg.payload).toMatchObject({
      role: 'assistant',
      delta: true,
      text: 'First second third',
      streamStartedAt: t1.toISOString(),
      streamFirstTextLen: 6,
      streamChunkCount: 3,
    });
  });
});
