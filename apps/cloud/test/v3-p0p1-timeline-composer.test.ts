import {
  createWSFrame,
  type WSFrame,
} from '@cc-agent/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';
import { formatPromptWithChips } from '../src/sessions/service.js';
import { projectEventPayloadForWire, sortAndFilterTaskEvents } from '../src/sessions/wireProjection.js';

function extractCookie(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const parts = setCookieHeader.split(/,\s*(?=[^;]+=)/);
  for (const part of parts) {
    const first = part.split(';')[0]?.trim();
    if (first?.startsWith(`${name}=`)) return first;
  }
  return null;
}

describe('P0/P1 Stage 1: Chronology, Fork, Context Reset, Chips, Branches & Structured Wire', () => {
  describe('Pure unit checks: formatPromptWithChips & wireProjection', () => {
    it('translates skill chips to $skill for codex and /skill for claude on the first line, plus reply/review_comment/folder', () => {
      const codexOut = formatPromptWithChips(
        '开始执行任务',
        [
          { id: 'c1', kind: 'file', label: 'index.ts', value: 'src/index.ts' },
          { id: 'c2', kind: 'skill', label: '/review-pr', value: '/review-pr' },
          { id: 'c3', kind: 'folder', label: 'src/ui', value: 'src/ui' },
          { id: 'c4', kind: 'reply', label: '回复: 此前', value: '第一行\n第二行' },
          { id: 'c5', kind: 'review_comment', label: 'src/app.ts L10–L12', value: '修一下空指针' },
        ],
        'codex',
      );
      expect(codexOut.split('\n')[0]).toBe('$review-pr');
      expect(codexOut).toContain('- 引用文件: `src/index.ts`');
      expect(codexOut).toContain('- 引用目录: `src/ui`');
      expect(codexOut).toContain('> 回复此前消息：\n> 第一行\n> 第二行');
      expect(codexOut).toContain('- 代码批注 src/app.ts L10–L12:\n  修一下空指针');
      expect(codexOut.endsWith('开始执行任务')).toBe(true);

      const claudeOut = formatPromptWithChips(
        '检查测试',
        [{ id: 's1', kind: 'skill', label: '$tdd', value: '$tdd' }],
        'claude',
      );
      expect(claudeOut).toBe('/tdd\n检查测试');
    });

    it('preserves todos, questions, planMarkdown, additions and deletions in projectEventPayloadForWire', () => {
      const hugeOutput = 'X'.repeat(4096);
      const raw = {
        toolName: 'TodoWrite',
        category: 'plan',
        summary: '更新任务清单 (1/2)',
        todos: [
          { content: 'Item 1', status: 'completed' },
          { content: 'Item 2', status: 'in_progress', activeForm: 'Working' },
        ],
        questions: [
          {
            question: 'Pick one?',
            header: 'Choice',
            options: [{ label: 'A' }, { label: 'B' }],
          },
        ],
        planMarkdown: '# Plan\n' + 'step '.repeat(300),
        additions: 12,
        deletions: 4,
        outputPreview: hugeOutput,
      };
      const projected = projectEventPayloadForWire('tool_call', 7, raw) as Record<string, unknown>;
      expect(projected.todos).toEqual(raw.todos);
      expect(projected.questions).toEqual(raw.questions);
      expect(projected.planMarkdown).toEqual(raw.planMarkdown);
      expect(projected.additions).toBe(12);
      expect(projected.deletions).toBe(4);
      expect(projected.outputOmitted).toBe(true);
    });

    it('deduplicates id/session-seq duplicates and keeps positive seq monotonic across mid-stream Steer events', () => {
      const base = { eventType: 'message', payloadJson: { role: 'assistant', delta: true } };
      const rows = [
        {
          ...base,
          id: 'u1',
          seq: -1700000001000,
          sessionId: 'ses_1',
          payloadJson: { role: 'user', text: 'start' },
          createdAt: new Date('2026-12-08T12:38:00.000Z'),
        },
        { ...base, id: 'd3', seq: 3, sessionId: 'ses_1', payloadJson: { role: 'assistant', delta: true, text: '3' }, createdAt: new Date('2026-12-08T12:38:01.002Z') },
        { ...base, id: 'd1', seq: 1, sessionId: 'ses_1', payloadJson: { role: 'assistant', delta: true, text: '1' }, createdAt: new Date('2026-12-08T12:38:01.001Z') },
        { ...base, id: 'd1', seq: 1, sessionId: 'ses_1', payloadJson: { role: 'assistant', delta: true, text: '1' }, createdAt: new Date('2026-12-08T12:38:01.001Z') },
        { ...base, id: 'd1-dup', seq: 1, sessionId: 'ses_1', payloadJson: { role: 'assistant', delta: true, text: '1' }, createdAt: new Date('2026-12-08T12:38:01.001Z') },
        { ...base, id: 'steer', seq: -1700000001500, sessionId: 'ses_1', payloadJson: { role: 'user', steer: true, text: 'steer' }, createdAt: new Date('2026-12-08T12:38:01.003Z') },
        { ...base, id: 'd2', seq: 2, sessionId: 'ses_1', payloadJson: { role: 'assistant', delta: true, text: '2' }, createdAt: new Date('2026-12-08T12:38:01.004Z') },
        { ...base, id: 'd4', seq: 4, sessionId: 'ses_1', payloadJson: { role: 'assistant', delta: true, text: '4' }, createdAt: new Date('2026-12-08T12:38:01.005Z') },
        { ...base, id: 'd2', seq: 99, sessionId: 'ses_1', payloadJson: { role: 'assistant', text: 'dup-id' }, createdAt: new Date('2026-12-08T12:38:01.006Z') },
        { ...base, id: 'other-d2', seq: 2, sessionId: 'ses_2', payloadJson: { role: 'assistant', text: 'other' }, createdAt: new Date('2026-12-08T12:38:01.007Z') },
      ];
      const ordered = sortAndFilterTaskEvents(rows, 'codex');
      expect(ordered.map((row) => row.id)).toEqual(['u1', 'd1', 'd2', 'steer', 'd3', 'd4', 'other-d2']);
      expect(ordered.filter((row) => row.seq > 0 && row.sessionId === 'ses_1').map((row) => Number(row.seq))).toEqual([1, 2, 3, 4]);
      expect(sortAndFilterTaskEvents(ordered, 'codex').map((row) => row.id)).toEqual([
        'u1',
        'd1',
        'd2',
        'steer',
        'd3',
        'd4',
        'other-d2',
      ]);
    });
  });

  describe('Cloud E2E routes: chronology, fork, compact/clear & branches live/fallback', () => {
    let server: RunningCloudServer;
    let hostWs: WebSocket | null = null;
    let legacyHostWs: WebSocket | null = null;
    let sessionCookie = '';
    let csrfToken = '';
    let hostId = '';
    let legacyHostId = '';
    let projectId = '';
    let legacyProjectId = '';
    let seqCounter = 1;

    const worktreeCreateBases: string[] = [];
    const sessionStartResumes: Array<string | undefined> = [];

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
        bootstrapToken: 'test-bootstrap-p0p1',
        sessionSecret: 'test-secret-p0p1-0123456789abcdef',
      });

      const startRes = await apiJson<{
        userId: string;
        username: string;
        displayName: string;
        totpSecret: string;
      }>('/api/auth/bootstrap/start', {
        method: 'POST',
        body: { bootstrapToken: 'test-bootstrap-p0p1', username: 'owner', displayName: 'Owner' },
      });
      const totpCode = generateTotpCode(startRes.data.totpSecret);
      const completeRes = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'test-bootstrap-p0p1',
          userId: startRes.data.userId,
          username: startRes.data.username,
          displayName: startRes.data.displayName,
          totpSecret: startRes.data.totpSecret,
          totpCode,
        },
      });
      sessionCookie = extractCookie(completeRes.setCookie, 'cc_session') ?? '';
      csrfToken = completeRes.data.csrfToken;

      // Pair modern v0.3.1 host
      const pair = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
        method: 'POST',
        body: { labelHint: 'P0P1-HOST' },
      });
      const paired = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pair.data.code,
          name: 'P0P1-HOST',
          os: 'darwin',
          arch: 'arm64',
          version: '0.3.1',
          defaultCloneRoot: '/ws',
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
                name: 'P0P1-HOST',
                os: 'darwin',
                arch: 'arm64',
                version: '0.3.1',
                lastSeq: 0,
                capabilities: ['git.checkpoints', 'git.branches', 'tool.structured'],
                clis: [{ kind: 'claude', installed: true }],
              }),
            ),
          );
        });
        hostWs!.on('message', (raw) => {
          const frame = JSON.parse(String(raw)) as WSFrame;
          if (frame.type === 'cloud.welcome') {
            resolve();
            return;
          }
          if (frame.type === 'git.worktree.create') {
            const p = (frame.payload ?? {}) as { taskId?: string; baseBranch?: string; mode?: string };
            worktreeCreateBases.push(p.baseBranch ?? 'main');
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      worktreePath: `/ws/.wt/${p.taskId ?? 'x'}`,
                      branchName: `agent/${p.taskId ?? 'x'}`,
                      baseBranch: p.baseBranch ?? 'main',
                      mode: p.mode ?? 'worktree',
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'git.write_handoff') {
            hostWs!.send(
              JSON.stringify(
                createWSFrame('git.response', { ok: true, data: { path: '.agents/task/handoff.md' } }, { id: frame.id }),
              ),
            );
          } else if (frame.type === 'git.worktree.diff') {
            hostWs!.send(
              JSON.stringify(
                createWSFrame('git.response', { ok: true, data: { files: [], totalAdditions: 0, totalDeletions: 0 } }, { id: frame.id }),
              ),
            );
          } else if (frame.type === 'git.checkpoint.capture') {
            const p = (frame.payload ?? {}) as { taskId: string; turnSeq: number };
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      refName: `refs/cc-agent/checkpoints/${p.taskId}/${p.turnSeq}`,
                      commitSha: `c_${p.turnSeq}`,
                      treeSha: `t_${p.turnSeq}`,
                      baseCommit: 'base_0',
                      turnSeq: p.turnSeq,
                      authoredFiles: p.turnSeq === 0 ? [] : [`src/turn${p.turnSeq}.ts`],
                      additions: p.turnSeq * 5,
                      deletions: p.turnSeq,
                      clean: p.turnSeq === 0,
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'git.branches.list') {
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      branches: [
                        { name: 'main', isRemote: false, isCurrent: true, committedAt: '2026-12-08T01:00:00Z' },
                        { name: 'feat/live-ui', isRemote: false, committedAt: '2026-12-08T02:00:00Z' },
                        { name: 'origin/main', isRemote: true, committedAt: '2026-12-08T01:00:00Z' },
                      ],
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'session.start') {
            const p = (frame.payload ?? {}) as { sessionId: string; resumeThreadId?: string };
            sessionStartResumes.push(p.resumeThreadId);
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  { ok: true, data: { sessionId: p.sessionId, externalThreadId: `ext_${p.sessionId}` } },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'session.send' || frame.type === 'session.interrupt') {
            hostWs!.send(
              JSON.stringify(createWSFrame('session.response', { ok: true, data: {} }, { id: frame.id })),
            );
          }
        });
        hostWs!.once('error', reject);
      });

      // Pair legacy v0.1.0 host without git.branches capability
      const pairLegacy = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
        method: 'POST',
        body: { labelHint: 'LEGACY-HOST' },
      });
      const pairedLegacy = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pairLegacy.data.code,
          name: 'LEGACY-HOST',
          os: 'windows',
          arch: 'amd64',
          version: '0.1.0',
          defaultCloneRoot: 'C:\\ws',
        },
      });
      legacyHostId = pairedLegacy.data.hostId;
      legacyHostWs = new WebSocket(`${server.wsUrl}/ws/host`, {
        headers: { Authorization: `Bearer ${pairedLegacy.data.deviceToken}` },
      });
      await new Promise<void>((resolve, reject) => {
        legacyHostWs!.once('open', () => {
          legacyHostWs!.send(
            JSON.stringify(
              createWSFrame('host.hello', {
                hostId: legacyHostId,
                name: 'LEGACY-HOST',
                os: 'windows',
                arch: 'amd64',
                version: '0.1.0',
                lastSeq: 0,
                capabilities: [],
                clis: [{ kind: 'codex', installed: true }],
              }),
            ),
          );
        });
        legacyHostWs!.on('message', (raw) => {
          const frame = JSON.parse(String(raw)) as WSFrame;
          if (frame.type === 'cloud.welcome') resolve();
        });
        legacyHostWs!.once('error', reject);
      });

      const prj = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: { hostId, name: 'demo', repoPath: '/ws/demo', defaultBranch: 'main' },
      });
      projectId = prj.data.id;

      const legacyPrj = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: { hostId: legacyHostId, name: 'legacy-demo', repoPath: 'C:\\ws\\legacy', defaultBranch: 'develop' },
      });
      legacyProjectId = legacyPrj.data.id;
    });

    afterAll(async () => {
      hostWs?.close();
      legacyHostWs?.close();
      await server?.close();
    });

    it('returns events in chronological order (interleaving negative user virtual seq and positive host seq), captures text attachment content, forks from checkpoint, and resets context', async () => {
      const created = await apiJson<{ id: string }>('/api/tasks', {
        method: 'POST',
        body: {
          projectId,
          title: 'Timeline Chronology Task',
          description: 'First user prompt',
          mode: 'worktree',
          harness: 'claude',
          model: 'opus',
        },
      });
      expect(created.status).toBe(201);
      const taskId = created.data.id;

      // Wait briefly for baseline checkpoint
      await new Promise((r) => setTimeout(r, 80));

      const d0 = await apiJson<{ sessions: Array<{ id: string }> }>(`/api/tasks/${taskId}`);
      const sesId = d0.data.sessions[0].id;

      // Emit assistant reply #1 (positive seq)
      hostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            seq: seqCounter++,
            hostId,
            sessionId: sesId,
            taskId,
            eventType: 'message',
            ts: new Date().toISOString(),
            payload: { role: 'assistant', text: 'First assistant reply' },
          }),
        ),
      );
      await new Promise((r) => setTimeout(r, 40));

      // Emit idle -> triggers turn 1 checkpoint
      hostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            seq: seqCounter++,
            hostId,
            sessionId: sesId,
            taskId,
            eventType: 'status',
            ts: new Date().toISOString(),
            payload: { status: 'idle' },
          }),
        ),
      );
      await new Promise((r) => setTimeout(r, 120));

      // Send second user message with a text attachment (negative virtual seq, later createdAt!)
      const attBase64 = Buffer.from('hello pasted attachment text', 'utf8').toString('base64');
      const sendRes = await apiJson<{ sessionId: string }>(`/api/tasks/${taskId}/messages`, {
        method: 'POST',
        body: {
          prompt: 'Second user prompt',
          attachments: [{ name: 'notes.txt', mimeType: 'text/plain', dataBase64: attBase64 }],
          chips: [{ id: 'f1', kind: 'file', label: 'README.md', value: 'README.md' }],
        },
      });
      expect(sendRes.status).toBe(200);
      await new Promise((r) => setTimeout(r, 30));

      // Emit assistant reply #2
      hostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            seq: seqCounter++,
            hostId,
            sessionId: sendRes.data.sessionId,
            taskId,
            eventType: 'message',
            ts: new Date().toISOString(),
            payload: { role: 'assistant', text: 'Second assistant reply' },
          }),
        ),
      );
      await new Promise((r) => setTimeout(r, 60));

      const detail = await apiJson<{
        events: Array<{ id: string; eventType: string; payload: Record<string, unknown> }>;
        checkpoints: Array<{ turnSeq: number; refName: string }>;
      }>(`/api/tasks/${taskId}`);
      expect(detail.status).toBe(200);

      const msgTexts = detail.data.events
        .filter((e) => e.eventType === 'message')
        .map((e) => `${String(e.payload.role)}:${String(e.payload.text)}`);
      expect(msgTexts.length).toBe(4);
      expect(msgTexts[0]).toContain('user:First user prompt');
      expect(msgTexts[1]).toBe('assistant:First assistant reply');
      expect(msgTexts[2]).toContain('user:');
      expect(msgTexts[2]).toContain('Second user prompt');
      expect(msgTexts[3]).toBe('assistant:Second assistant reply');

      // Verify textContent saved on text attachment and chips persisted on user message
      const secondUserEv = detail.data.events.filter((e) => e.eventType === 'message')[2];
      const savedAtts = secondUserEv.payload.attachments as Array<{ name: string; textContent?: string }>;
      expect(savedAtts?.[0]?.textContent).toBe('hello pasted attachment text');
      expect(Array.isArray(secondUserEv.payload.chips)).toBe(true);

      // Fork from first assistant reply -> should pick turn 1 checkpoint ref as baseBranch
      const firstAssistantEv = detail.data.events.filter((e) => e.eventType === 'message')[1];
      const forkRes = await apiJson<{
        id: string;
        title: string;
        baseBranch: string;
        source: string;
        sourceRef: { forkedFrom?: { taskId: string; eventId: string } };
      }>(`/api/tasks/${taskId}/fork`, {
        method: 'POST',
        body: { fromEventId: firstAssistantEv.id },
      });
      expect(forkRes.status).toBe(201);
      expect(forkRes.data.title).toContain('Fork');
      expect(forkRes.data.source).toBe('fork');
      expect(forkRes.data.sourceRef.forkedFrom?.taskId).toBe(taskId);
      expect(forkRes.data.baseBranch).toMatch(/^refs\/cc-agent\/checkpoints\//);
      expect(worktreeCreateBases[worktreeCreateBases.length - 1]).toBe(forkRes.data.baseBranch);

      // Context compact -> forces fresh session (resumeThreadId undefined) and inserts context_boundary
      const resumesBefore = sessionStartResumes.length;
      const compactRes = await apiJson<{ ok: true; action: string }>(`/api/tasks/${taskId}/context`, {
        method: 'POST',
        body: { action: 'compact' },
      });
      expect(compactRes.status).toBe(200);
      expect(compactRes.data.action).toBe('compact');
      expect(sessionStartResumes.length).toBe(resumesBefore + 1);
      expect(sessionStartResumes[sessionStartResumes.length - 1]).toBeUndefined();

      // Context clear -> marks sessions completed + externalThreadId null + inserts boundary
      const clearRes = await apiJson<{ ok: true; action: string }>(`/api/tasks/${taskId}/context`, {
        method: 'POST',
        body: { action: 'clear' },
      });
      expect(clearRes.status).toBe(200);
      expect(clearRes.data.action).toBe('clear');

      const afterReset = await apiJson<{
        sessions: Array<{ status: string; externalThreadId: string | null }>;
        events: Array<{ eventType: string; payload: Record<string, unknown> }>;
      }>(`/api/tasks/${taskId}`);
      expect(afterReset.data.sessions.every((s) => s.status === 'completed' && s.externalThreadId === null)).toBe(true);
      const boundaries = afterReset.data.events.filter(
        (e) => e.eventType === 'status' && e.payload.kind === 'context_boundary',
      );
      expect(boundaries.map((b) => b.payload.action)).toEqual(['compact', 'clear']);
    });

    it('lists live branches for v0.3.1 hosts and falls back gracefully for legacy hosts', async () => {
      const liveRes = await apiJson<{
        branches: Array<{ name: string; isRemote: boolean; isCurrent?: boolean }>;
        source: string;
      }>(`/api/projects/${projectId}/branches`);
      expect(liveRes.status).toBe(200);
      expect(liveRes.data.source).toBe('live');
      expect(liveRes.data.branches.some((b) => b.name === 'feat/live-ui')).toBe(true);

      const fallbackRes = await apiJson<{
        branches: Array<{ name: string; isRemote: boolean; isCurrent?: boolean }>;
        source: string;
      }>(`/api/projects/${legacyProjectId}/branches`);
      expect(fallbackRes.status).toBe(200);
      expect(fallbackRes.data.source).toBe('fallback');
      expect(fallbackRes.data.branches[0]?.name).toBe('develop');
    });
  });
});
