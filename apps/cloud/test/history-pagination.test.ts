import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { externalSessions, hostEvents, projects, tasks } from '../src/db/schema.js';
import { parseExternalTranscript, type ExternalPreviewMessage } from '../src/external/routes.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

function extractCookie(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const m = setCookieHeader.match(new RegExp(`${name}=([^;]+)`));
  return m ? `${name}=${m[1]}` : null;
}

async function waitFor<T>(
  fn: () => Promise<T | null | false | undefined>,
  timeoutMs = 15_000,
  intervalMs = 120,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fn();
    if (res) return res;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

function buildCodexTranscriptLines(turnCount: number, startTurn = 1, baseTsMs = Date.parse('2026-12-09T01:00:00Z')): string[] {
  const lines: string[] = [];
  if (startTurn === 1) {
    lines.push(
      JSON.stringify({
        timestamp: new Date(baseTsMs).toISOString(),
        type: 'session_meta',
        payload: { id: 'thr_hist_e2e', cwd: '/repo/history-pagination', model: 'gpt-6.2-sol' },
      }),
    );
  }
  for (let i = startTurn; i < startTurn + turnCount; i++) {
    const userTs = new Date(baseTsMs + i * 2000).toISOString();
    const asstTs = new Date(baseTsMs + i * 2000 + 1000).toISOString();
    const tag = String(i).padStart(3, '0');
    lines.push(
      JSON.stringify({
        timestamp: userTs,
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: `User turn ${tag}: please verify history pagination` }],
        },
      }),
    );
    lines.push(
      JSON.stringify({
        timestamp: asstTs,
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: `Assistant reply ${tag}: verified cleanly.` }],
        },
      }),
    );
  }
  return lines;
}

describe('Backward History Pagination (External Byte-Range, Managed Tasks & Resumed Tasks)', () => {
  it('parseExternalTranscript returns all >80 messages with stable IDs by default', () => {
    const raw = buildCodexTranscriptLines(110).join('\n') + '\n';
    const parsed = parseExternalTranscript('codex', raw, { idPrefix: 'ext:0' });
    expect(parsed.messages).toHaveLength(220);
    expect(parsed.messages[0]).toMatchObject({
      id: 'ext:0:0',
      role: 'user',
      text: 'User turn 001: please verify history pagination',
    });
    expect(parsed.messages[219]).toMatchObject({
      id: 'ext:0:219',
      role: 'assistant',
      text: 'Assistant reply 110: verified cleanly.',
    });
  });

  describe('Live Cloud + Real cc-host v0.3.7 & Legacy v0.3.6 Host Compatibility', () => {
    let server: RunningCloudServer;
    let sessionCookie = '';
    let csrfToken = '';
    let hostProc: ChildProcess | null = null;
    let oldHostWs: WebSocket | null = null;
    let tmpDir = '';
    let liveHostId = '';
    let rolloutPath = '';

    async function apiJson<T>(
      urlPath: string,
      opts: { method?: string; body?: unknown } = {},
    ): Promise<{ status: number; data: T }> {
      const headers: Record<string, string> = {};
      if (sessionCookie) headers.cookie = sessionCookie;
      if (csrfToken && opts.method && !['GET', 'HEAD'].includes(opts.method)) {
        headers['x-csrf-token'] = csrfToken;
      }
      if (opts.body !== undefined) headers['content-type'] = 'application/json';
      const res = await fetch(`${server.url}${urlPath}`, {
        method: opts.method ?? 'GET',
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      const data = (await res.json().catch(() => null)) as T;
      return { status: res.status, data };
    }

    beforeAll(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-history-pag-'));
      const codexSessDir = path.join(tmpDir, '.codex', 'sessions', '2026', '12', '09');
      fs.mkdirSync(codexSessDir, { recursive: true });
      rolloutPath = path.join(
        codexSessDir,
        'rollout-2026-12-09T01-00-00-01a25999-aaaa-7222-8333-111111111111.jsonl',
      );
      // 90 turns = 180 messages (~30KB JSONL) so maxBytes=4096 forces multi-chunk backward reads
      fs.writeFileSync(rolloutPath, buildCodexTranscriptLines(90).join('\n') + '\n', 'utf8');

      server = await startCloudServer({
        port: 0,
        databaseUrl: 'pglite://memory',
        bootstrapToken: 'hist-test-token',
        sessionSecret: 'hist-test-secret-0123456789abcdef',
      });

      const startRes = await apiJson<{ userId: string; totpSecret: string }>(
        '/api/auth/bootstrap/start',
        { method: 'POST', body: { bootstrapToken: 'hist-test-token', username: 'owner' } },
      );
      const completeRes = await fetch(`${server.url}/api/auth/bootstrap/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          bootstrapToken: 'hist-test-token',
          userId: startRes.data.userId,
          username: 'owner',
          displayName: 'Owner',
          totpSecret: startRes.data.totpSecret,
          totpCode: generateTotpCode(startRes.data.totpSecret),
        }),
      });
      sessionCookie = extractCookie(completeRes.headers.get('set-cookie'), 'cc_session') ?? '';
      const completeJson = (await completeRes.json()) as { csrfToken: string };
      csrfToken = completeJson.csrfToken;

      const hostBin = path.join(tmpDir, process.platform === 'win32' ? 'cc-host.exe' : 'cc-host');
      await new Promise<void>((resolve, reject) => {
        const build = spawn('go', ['build', '-o', hostBin, './cmd/cc-host'], {
          cwd: path.join(repoRoot, 'host'),
          stdio: 'pipe',
        });
        let stderr = '';
        build.stderr?.on('data', (d) => (stderr += d.toString()));
        build.on('exit', (code) =>
          code === 0 ? resolve() : reject(new Error(`go build failed: ${stderr}`)),
        );
      });

      const pc = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
        method: 'POST',
        body: { labelHint: 'Hist-Host' },
      });
      const cfgPath = path.join(tmpDir, 'host.json');
      await new Promise<void>((resolve, reject) => {
        const pair = spawn(
          hostBin,
          ['pair', '--cloud', server.url, '--code', pc.data.code, '--name', 'Hist-Host', '--config', cfgPath],
          { stdio: 'pipe' },
        );
        pair.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`pair exit ${code}`))));
      });

      hostProc = spawn(hostBin, ['run', '--config', cfgPath], {
        env: {
          ...process.env,
          CC_SCAN_HOME: tmpDir,
        },
        stdio: 'pipe',
      });

      const hostRow = await waitFor(async () => {
        const res = await apiJson<{
          items: Array<{ id: string; name: string; online: boolean; capabilities?: string[] }>;
        }>('/api/hosts');
        return res.data.items.find(
          (h) =>
            h.name === 'Hist-Host' &&
            h.online &&
            Array.isArray(h.capabilities) &&
            h.capabilities.length > 0,
        );
      }, 15_000);
      liveHostId = hostRow.id;
      expect(hostRow.capabilities).toContain('external.read_range');
    }, 45_000);

    afterAll(async () => {
      if (hostProc) {
        hostProc.kill('SIGTERM');
        await new Promise((r) => setTimeout(r, 250));
      }
      if (oldHostWs) {
        oldHostWs.close();
        oldHostWs = null;
      }
      if (server) await server.close();
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('paginates backwards across multiple byte-range chunks on cc-host v0.3.7 and reconstructs all 180 messages without gaps or duplicates', async () => {
      // Wait for cc-host auto-discovery (or sync) to register the rollout file in external_sessions
      await apiJson('/api/external-sessions/sync', { method: 'POST', body: { hostId: liveHostId } });
      const discovered = await waitFor(async () => {
        const listRes = await apiJson<{
          items: Array<{ id: string; externalId: string; hostId: string }>;
        }>('/api/external-sessions');
        return listRes.data.items.find(
          (x) =>
            x.hostId === liveHostId &&
            x.externalId === '01a25999-aaaa-7222-8333-111111111111',
        );
      }, 10_000);
      const discoveredExtId = discovered.id;

      const pages: ExternalPreviewMessage[][] = [];
      let cursor: string | null = null;
      let sawByteCursor = false;
      let sawHeadMetaModel = '';
      let sawInferredCwd: string | null = null;

      for (let step = 0; step < 25; step++) {
        const qs = cursor
          ? `limit=25&maxBytes=4096&before=${encodeURIComponent(cursor)}`
          : 'limit=25&maxBytes=4096';
        const res = await apiJson<{
          item: { cwd: string | null };
          messages: ExternalPreviewMessage[];
          contextMeta?: { detectedModel?: string };
          hasMore: boolean;
          nextCursor: string | null;
          historyTruncatedByHost: boolean;
        }>(`/api/external-sessions/${discoveredExtId}/preview?${qs}`);

        expect(res.status).toBe(200);
        expect(res.data.historyTruncatedByHost).toBe(false);
        if (step === 0) {
          sawHeadMetaModel = res.data.contextMeta?.detectedModel ?? '';
          sawInferredCwd = res.data.item.cwd;
        }
        pages.push(res.data.messages);
        if (!res.data.hasMore) {
          expect(res.data.nextCursor).toBeNull();
          break;
        }
        expect(res.data.nextCursor).toBeTruthy();
        if (res.data.nextCursor?.startsWith('b:')) {
          sawByteCursor = true;
        }
        cursor = res.data.nextCursor;
      }

      expect(sawByteCursor).toBe(true);
      expect(sawHeadMetaModel).toBe('gpt-6.2-sol');
      expect(sawInferredCwd).toBe('/repo/history-pagination');

      const all: ExternalPreviewMessage[] = [];
      for (let i = pages.length - 1; i >= 0; i--) {
        all.push(...pages[i]!);
      }
      expect(all).toHaveLength(180);
      expect(all[0]!.text).toContain('User turn 001');
      expect(all[179]!.text).toContain('Assistant reply 090');
      // Verify unique IDs and strict chronological order
      const uniqueIds = new Set(all.map((m) => m.id));
      expect(uniqueIds.size).toBe(180);
      for (let t = 1; t <= 90; t++) {
        const tag = String(t).padStart(3, '0');
        expect(all[(t - 1) * 2]!.text).toContain(`User turn ${tag}`);
        expect(all[(t - 1) * 2 + 1]!.text).toContain(`Assistant reply ${tag}`);
      }
    });

    it('paginates long managed tasks and transitions resumed tasks seamlessly into pre-takeover transcript without duplicating post-takeover turns', async () => {
      await server.dbHandle.db.insert(projects).values({
        id: 'prj_hist_test',
        hostId: liveHostId,
        name: 'history-pagination',
        repoPath: '/repo/history-pagination',
        defaultBranch: 'main',
        safeCommandsJson: [],
      });

      // 1) Pure managed task with 65 live events
      await server.dbHandle.db.insert(tasks).values({
        id: 't_managed_65',
        projectId: 'prj_hist_test',
        hostId: liveHostId,
        title: 'Managed 65 events',
        description: 'test',
        status: 'completed',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'high',
        originKind: 'managed',
      });
      const baseMs = Date.parse('2026-12-09T02:00:00Z');
      await server.dbHandle.db.insert(hostEvents).values(
        Array.from({ length: 65 }, (_, idx) => ({
          id: `ev_m_${idx + 1}`,
          hostId: liveHostId,
          seq: 50_000 + idx + 1,
          sessionId: 'ses_m1',
          taskId: 't_managed_65',
          eventType: 'message',
          payloadJson: { role: idx % 2 === 0 ? 'user' : 'assistant', text: `Managed msg #${idx + 1}` },
          createdAt: new Date(baseMs + idx * 1000),
        })),
      );

      const firstDetail = await apiJson<{
        events: Array<{ id: string; payload: { text: string } }>;
        eventsPagination: { hasMore: boolean; nextCursor: string | null; totalEvents: number };
      }>('/api/tasks/t_managed_65?eventsLimit=25');
      expect(firstDetail.status).toBe(200);
      expect(firstDetail.data.events).toHaveLength(25);
      expect(firstDetail.data.events[0]!.id).toBe('ev_m_41');
      expect(firstDetail.data.eventsPagination).toMatchObject({
        hasMore: true,
        nextCursor: 'ev:ev_m_41',
        totalEvents: 65,
      });

      let managedAccum = [...firstDetail.data.events];
      let mCursor = firstDetail.data.eventsPagination.nextCursor;
      while (mCursor) {
        const page = await apiJson<{
          kind: 'events';
          events: Array<{ id: string; payload: { text: string } }>;
          hasMore: boolean;
          nextCursor: string | null;
        }>(`/api/tasks/t_managed_65/history?before=${encodeURIComponent(mCursor)}&limit=25`);
        expect(page.status).toBe(200);
        expect(page.data.kind).toBe('events');
        managedAccum = [...page.data.events, ...managedAccum];
        mCursor = page.data.hasMore ? page.data.nextCursor : null;
      }
      expect(managedAccum).toHaveLength(65);
      expect(managedAccum[0]!.id).toBe('ev_m_1');
      expect(managedAccum[64]!.id).toBe('ev_m_65');

      // 2) Legacy external-resumed task: only last 30 pre-takeover messages stored in sourceRefJson
      //    (no ids, mimicking existing DB tasks), PLUS 15 post-takeover turns appended to BOTH
      //    host_events and the local rollout file after takeover!
      const preTakeoverFull = parseExternalTranscript(
        'codex',
        fs.readFileSync(rolloutPath, 'utf8'),
      ).messages;
      const legacyImported30 = preTakeoverFull.slice(-30).map(({ id: _dropId, ...rest }) => rest);
      const takeoverTime = new Date(Date.parse('2026-12-09T01:05:00Z'));

      // Append 5 post-takeover turns (turns 91..95) directly onto the rollout file on disk
      const postLines = buildCodexTranscriptLines(5, 91, Date.parse('2026-12-09T01:10:00Z'));
      fs.appendFileSync(rolloutPath, postLines.join('\n') + '\n', 'utf8');

      const listForResumed = await apiJson<{
        items: Array<{ id: string; externalId: string; hostId: string }>;
      }>('/api/external-sessions');
      const extRowForResumed = listForResumed.data.items.find(
        (x) =>
          x.hostId === liveHostId &&
          x.externalId === '01a25999-aaaa-7222-8333-111111111111',
      );
      expect(extRowForResumed).toBeTruthy();

      await server.dbHandle.db.insert(tasks).values({
        id: 't_resumed_legacy',
        projectId: 'prj_hist_test',
        hostId: liveHostId,
        title: 'Resumed Legacy Task',
        description: 'continue',
        status: 'completed',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'high',
        source: 'external_takeover',
        originKind: 'external_resumed',
        originExternalId: '01a25999-aaaa-7222-8333-111111111111',
        sourceRefJson: {
          externalSessionId: extRowForResumed!.id,
          externalId: '01a25999-aaaa-7222-8333-111111111111',
          importedMessages: legacyImported30,
        },
        createdAt: takeoverTime,
      });

      await server.dbHandle.db.insert(hostEvents).values(
        Array.from({ length: 18 }, (_, idx) => ({
          id: `ev_r_${idx + 1}`,
          hostId: liveHostId,
          seq: 60_000 + idx + 1,
          sessionId: 'ses_r1',
          taskId: 't_resumed_legacy',
          eventType: 'message',
          payloadJson: { role: idx % 2 === 0 ? 'user' : 'assistant', text: `Live post-takeover #${idx + 1}` },
          createdAt: new Date(Date.parse('2026-12-09T01:10:00Z') + idx * 1000),
        })),
      );

      const resumedDetail = await apiJson<{
        events: Array<{ id: string }>;
        eventsPagination: { hasMore: boolean; nextCursor: string | null };
      }>('/api/tasks/t_resumed_legacy?eventsLimit=10');
      expect(resumedDetail.status).toBe(200);
      expect(resumedDetail.data.events).toHaveLength(10);
      expect(resumedDetail.data.eventsPagination.hasMore).toBe(true);
      expect(resumedDetail.data.eventsPagination.nextCursor).toBe('ev:ev_r_9');

      let liveEventsAccum = [...resumedDetail.data.events];
      let importedAccum: ExternalPreviewMessage[] = [...legacyImported30];
      let rCursor: string | null = resumedDetail.data.eventsPagination.nextCursor;
      let sawTransitionToImported = false;

      for (let step = 0; step < 30 && rCursor; step++) {
        const page = await apiJson<
          | { kind: 'events'; events: Array<{ id: string }>; hasMore: boolean; nextCursor: string | null }
          | { kind: 'imported'; messages: ExternalPreviewMessage[]; hasMore: boolean; nextCursor: string | null }
        >(`/api/tasks/t_resumed_legacy/history?before=${encodeURIComponent(rCursor)}&limit=30&maxBytes=4096`);
        expect(page.status).toBe(200);
        if (page.data.kind === 'events') {
          liveEventsAccum = [...page.data.events, ...liveEventsAccum];
        } else {
          sawTransitionToImported = true;
          importedAccum = [...page.data.messages, ...importedAccum];
        }
        rCursor = page.data.hasMore ? page.data.nextCursor : null;
      }

      expect(sawTransitionToImported).toBe(true);
      expect(liveEventsAccum).toHaveLength(18);
      expect(liveEventsAccum[0]!.id).toBe('ev_r_1');
      // All 180 pre-takeover messages recovered (150 loaded on demand + 30 initially imported)
      // with ZERO post-takeover turns (091..095) duplicated into imported history!
      expect(importedAccum).toHaveLength(180);
      expect(importedAccum[0]!.text).toContain('User turn 001');
      expect(importedAccum[179]!.text).toContain('Assistant reply 090');
      expect(importedAccum.some((m) => m.text.includes('turn 091') || m.text.includes('reply 091'))).toBe(false);
    });

    it('still paginates full >80-message transcripts on an older cc-host without external.read_range capability', async () => {
      const pc = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
        method: 'POST',
        body: { labelHint: 'Old-v036-Host' },
      });
      const pairRes = await fetch(`${server.url}/api/hosts/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          code: pc.data.code,
          name: 'Old-v036-Host',
          os: 'windows',
          arch: 'amd64',
          version: '0.3.6',
          cloneRoot: 'E:\\githome',
          clis: [{ kind: 'codex', installed: true, credentialDir: 'C:\\Users\\KSG\\.codex' }],
        }),
      });
      const paired = (await pairRes.json()) as { hostId: string; deviceToken: string };

      await server.dbHandle.db.insert(externalSessions).values({
        id: 'ext_old_host_140',
        hostId: paired.hostId,
        harness: 'codex',
        externalId: '019b-old-host',
        title: 'Old Host Full Transcript',
        cwd: 'E:\\githome\\demo',
        updatedAtExt: new Date('2026-12-09T03:00:00Z'),
        activeWriting: false,
        summaryJson: { filePath: 'C:\\Users\\KSG\\.codex\\sessions\\rollout-019b-old-host.jsonl' },
      });

      const full140Raw = buildCodexTranscriptLines(70).join('\n') + '\n'; // 140 messages
      oldHostWs = new WebSocket(`${server.wsUrl}/ws/host`, {
        headers: { Authorization: `Bearer ${paired.deviceToken}`, 'X-Host-ID': paired.hostId },
      });
      await new Promise<void>((resolve, reject) => {
        oldHostWs!.once('open', () => resolve());
        oldHostWs!.once('error', reject);
      });
      oldHostWs.on('message', (raw) => {
        const frame = JSON.parse(raw.toString()) as WSFrame;
        if (frame.type === 'external.read') {
          // Simulate v0.3.6 host: returns content & truncated=false WITHOUT startOffset/hasMoreBefore
          oldHostWs!.send(
            JSON.stringify(
              createWSFrame(
                'external.report',
                {
                  ok: true,
                  data: {
                    path: 'C:\\Users\\KSG\\.codex\\sessions\\rollout-019b-old-host.jsonl',
                    size: Buffer.byteLength(full140Raw, 'utf8'),
                    truncated: false,
                    content: full140Raw,
                  },
                },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'external.scan') {
          oldHostWs!.send(JSON.stringify(createWSFrame('external.report', { items: [] }, { id: frame.id })));
        } else if (frame.type === 'git.worktree.files') {
          oldHostWs!.send(JSON.stringify(createWSFrame('git.response', { ok: true, data: [] }, { id: frame.id })));
        }
      });

      oldHostWs.send(
        JSON.stringify(
          createWSFrame('host.hello', {
            hostId: paired.hostId,
            name: 'Old-v036-Host',
            os: 'windows',
            arch: 'amd64',
            version: '0.3.6',
            capabilities: ['external.read'],
            defaultCloneRoot: 'E:\\githome',
            lastSeq: 0,
            clis: [{ kind: 'codex', installed: true, credentialDir: 'C:\\Users\\KSG\\.codex' }],
          }),
        ),
      );

      await waitFor(async () => {
        const res = await apiJson<{ items: Array<{ id: string; online: boolean }> }>('/api/hosts');
        return res.data.items.find((h) => h.id === paired.hostId && h.online);
      }, 10_000);

      let collected: ExternalPreviewMessage[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 10; i++) {
        const qs = cursor ? `limit=50&before=${encodeURIComponent(cursor)}` : 'limit=50';
        const res = await apiJson<{
          messages: ExternalPreviewMessage[];
          hasMore: boolean;
          nextCursor: string | null;
          totalMessages?: number;
        }>(`/api/external-sessions/ext_old_host_140/preview?${qs}`);
        expect(res.status).toBe(200);
        collected = [...res.data.messages, ...collected];
        if (!res.data.hasMore) break;
        cursor = res.data.nextCursor;
      }

      expect(collected).toHaveLength(140);
      expect(collected[0]!.text).toContain('User turn 001');
      expect(collected[139]!.text).toContain('Assistant reply 070');
    });

    it('uses bounded tail window on large (>4500 raw events) tasks while preserving exact coalesced first.id cursors and ACP pre-ready filtering', async () => {
      await server.dbHandle.db.insert(tasks).values({
        id: 't_large_tail_4500',
        projectId: 'prj_hist_test',
        hostId: liveHostId,
        title: 'Large Streaming Tail Window Task',
        description: '4500+ raw events',
        status: 'running',
        harness: 'antigravity',
        model: 'gemini-3-pro',
        effort: 'high',
      });

      const baseMs = Date.parse('2026-12-23T00:00:00Z');
      // 1 pre-ready replay event (seq 1) + ready marker (seq 2) + 300 turns * 15 raw rows (4500 rows)
      // Each turn: 1 user message + 13 assistant delta chunks (coalesce into 1 wire event with first chunk id!) + 1 tool_call
      // Total post-ready wire events = 1 (ready status) + 300 * 3 = 901 wire events
      const rows: Array<typeof hostEvents.$inferInsert> = [
        {
          id: 'ev_lt_preready',
          hostId: liveHostId,
          seq: 900_001,
          sessionId: 'ses_lt_1',
          taskId: 't_large_tail_4500',
          eventType: 'message',
          payloadJson: { role: 'assistant', text: 'stale pre-ready replay' },
          createdAt: new Date(baseMs),
        },
        {
          id: 'ev_lt_ready',
          hostId: liveHostId,
          seq: 900_002,
          sessionId: 'ses_lt_1',
          taskId: 't_large_tail_4500',
          eventType: 'status',
          payloadJson: { status: 'ready', harness: 'antigravity' },
          createdAt: new Date(baseMs + 100),
        },
      ];

      let seqCursor = 900_003;
      let tsCursor = baseMs + 1000;
      for (let turn = 1; turn <= 300; turn++) {
        rows.push({
          id: `ev_lt_t${turn}_u`,
          hostId: liveHostId,
          seq: seqCursor++,
          sessionId: 'ses_lt_1',
          taskId: 't_large_tail_4500',
          eventType: 'message',
          payloadJson: { role: 'user', text: `Turn ${turn} prompt` },
          createdAt: new Date((tsCursor += 10)),
        });
        for (let c = 1; c <= 13; c++) {
          rows.push({
            id: `ev_lt_t${turn}_a${c}`,
            hostId: liveHostId,
            seq: seqCursor++,
            sessionId: 'ses_lt_1',
            taskId: 't_large_tail_4500',
            eventType: 'message',
            payloadJson: { role: 'assistant', text: `chunk-${c} `, delta: true },
            createdAt: new Date((tsCursor += 10)),
          });
        }
        rows.push({
          id: `ev_lt_t${turn}_tool`,
          hostId: liveHostId,
          seq: seqCursor++,
          sessionId: 'ses_lt_1',
          taskId: 't_large_tail_4500',
          eventType: 'tool_call',
          payloadJson: { toolName: 'read_file', callId: `call_${turn}` },
          createdAt: new Date((tsCursor += 10)),
        });
      }

      // Batch insert in chunks of 500 for fast PGlite execution
      for (let i = 0; i < rows.length; i += 500) {
        await server.dbHandle.db.insert(hostEvents).values(rows.slice(i, i + 500));
      }

      // Compare bounded eventsLimit=20 response against full eventsLimit=0 ground truth
      const fullRes = await apiJson<{
        events: Array<{ id: string; eventType: string; payload: { text?: string } }>;
      }>('/api/tasks/t_large_tail_4500?eventsLimit=0');
      expect(fullRes.status).toBe(200);
      expect(fullRes.data.events.some((e) => e.id === 'ev_lt_preready')).toBe(false);
      const expectedLast20 = fullRes.data.events.slice(-20);
      const expectedPrev20 = fullRes.data.events.slice(-40, -20);

      const boundedRes = await apiJson<{
        events: Array<{ id: string; eventType: string; payload: { text?: string } }>;
        eventsPagination: { hasMore: boolean; nextCursor: string | null; totalEvents: number };
      }>('/api/tasks/t_large_tail_4500?eventsLimit=20');
      expect(boundedRes.status).toBe(200);
      expect(boundedRes.data.events).toHaveLength(20);
      expect(boundedRes.data.events.map((e) => e.id)).toEqual(expectedLast20.map((e) => e.id));
      expect(boundedRes.data.eventsPagination.hasMore).toBe(true);
      expect(boundedRes.data.eventsPagination.nextCursor).toBe(`ev:${expectedLast20[0]!.id}`);

      // Continue backward via /history using bounded nextCursor -> zero duplicate or missing events
      const histPage = await apiJson<{
        kind: 'events';
        events: Array<{ id: string }>;
        hasMore: boolean;
        nextCursor: string | null;
      }>(
        `/api/tasks/t_large_tail_4500/history?before=${encodeURIComponent(boundedRes.data.eventsPagination.nextCursor!)}&limit=20`,
      );
      expect(histPage.status).toBe(200);
      expect(histPage.data.kind).toBe('events');
      expect(histPage.data.events.map((e) => e.id)).toEqual(expectedPrev20.map((e) => e.id));
      expect(histPage.data.hasMore).toBe(true);
    });

    it('paginates extreme single-message delta runs with bounded windows instead of scanning all host events', async () => {
      await server.dbHandle.db.insert(tasks).values({
        id: 't_extreme_delta_run',
        projectId: 'prj_hist_test',
        hostId: liveHostId,
        title: 'Extreme Single Message Delta Run',
        description: '10k delta chunks',
        status: 'running',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'high',
      });
      const baseMs = Date.parse('2026-12-24T00:00:00Z');
      const deltaRows: Array<typeof hostEvents.$inferInsert> = Array.from({ length: 10_000 }, (_, idx) => ({
        id: `ev_dr_${idx + 1}`,
        hostId: liveHostId,
        seq: 800_000 + idx + 1,
        sessionId: 'ses_dr_1',
        taskId: 't_extreme_delta_run',
        eventType: 'message',
        payloadJson: { role: 'assistant', text: 'x', delta: true },
        createdAt: new Date(baseMs + idx),
      }));
      for (let i = 0; i < deltaRows.length; i += 500) {
        await server.dbHandle.db.insert(hostEvents).values(deltaRows.slice(i, i + 500));
      }

      const firstRes = await apiJson<{
        events: Array<{ id: string; payload: { text?: string } }>;
        eventsPagination: { hasMore: boolean; nextCursor: string | null };
      }>('/api/tasks/t_extreme_delta_run?eventsLimit=10');
      expect(firstRes.status).toBe(200);
      expect(firstRes.data.events.length).toBeLessThanOrEqual(10);
      expect(firstRes.data.events.length).toBeGreaterThan(0);
      expect(firstRes.data.eventsPagination.hasMore).toBe(true);
      expect(firstRes.data.eventsPagination.nextCursor).toBeTruthy();

      const collected: Array<{ id: string; payload: { text?: string } }> = [...firstRes.data.events];
      let cursor = firstRes.data.eventsPagination.nextCursor;
      let hops = 0;
      while (cursor && hops < 20) {
        hops += 1;
        const page = await apiJson<{
          kind: 'events';
          events: Array<{ id: string; payload: { text?: string } }>;
          hasMore: boolean;
          nextCursor: string | null;
        }>(
          `/api/tasks/t_extreme_delta_run/history?before=${encodeURIComponent(cursor)}&limit=10`,
        );
        expect(page.status).toBe(200);
        expect(page.data.kind).toBe('events');
        expect(page.data.events.length).toBeLessThanOrEqual(10);
        collected.unshift(...page.data.events);
        cursor = page.data.hasMore ? page.data.nextCursor : null;
      }
      expect(cursor).toBeNull();
      expect(hops).toBeLessThanOrEqual(20);
      expect(new Set(collected.map((e) => e.id)).size).toBe(collected.length);
      expect(collected.map((e) => e.payload.text ?? '').join('')).toBe('x'.repeat(10_000));
    });
  });
});
