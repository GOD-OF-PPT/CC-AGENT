import {
  createWSFrame,
  type SkillCatalogEntry,
  type ThreadQueueItemPayload,
  type WorktreeFileMatch,
  type WSFrame,
} from '@cc-agent/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { buildDynamicPortableHandoff } from '../src/context/service.js';
import type { SessionRow, TaskRow } from '../src/db/schema.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';

function extractCookie(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const parts = setCookieHeader.split(/,\s*(?=[^;]+=)/);
  for (const part of parts) {
    const first = part.split(';')[0]?.trim();
    if (first?.startsWith(`${name}=`)) return first;
  }
  return null;
}

describe('M3 v3 Dynamic 16k/Delta Portable Handoff, Queue/Steer & @/Skills Discovery', () => {
  describe('buildDynamicPortableHandoff unit tests', () => {
    const mockTask = {
      id: 'tsk_handoff_1',
      projectId: 'prj_1',
      hostId: 'hst_1',
      title: 'Implement M3 Composer & Queue',
      description: 'Build Queue/Steer scheduling and 16k dynamic Portable Handoff.',
      status: 'running',
      mode: 'worktree',
      branchName: 'feat/m3-composer',
      worktreePath: '/repo/.worktrees/tsk_handoff_1',
      baseBranch: 'main',
      harness: 'codex',
      model: 'gpt-6.2-sol',
      effort: 'high',
      permissionLevel: 'auto_in_worktree',
      queueOrder: 0,
      queuedOffline: false,
      source: 'web',
      sourceRefJson: null,
      prUrl: null,
      prNumber: null,
      autoSwitchEnabled: true,
      safeReturnEnabled: true,
      originalHarness: 'codex',
      originalModel: 'gpt-6.2-sol',
      imageBudgetLimit: 5,
      parentTaskId: null,
      role: null,
      teamTemplateId: null,
      lifecycleState: 'active',
      pinnedAt: null,
      pinOrder: null,
      lastVisitedAt: null,
      originKind: 'managed',
      originExternalId: null,
      archivedAt: null,
      createdAt: new Date('2026-12-08T01:00:00Z'),
      updatedAt: new Date('2026-12-08T01:00:00Z'),
    } as unknown as TaskRow;

    it('enforces 16k token / 64KB and targetContextWindow*0.25 budgets while stripping reasoning, base64, read dumps and capping command tail', () => {
      const baseTs = Date.parse('2026-12-08T01:00:00Z');
      const events: Array<{
        id: string;
        seq: number;
        sessionId: string;
        eventType: string;
        payloadJson: unknown;
        createdAt: Date;
      }> = [];

      // Reasoning event that must never appear in handoff
      events.push({
        id: 'ev_reason',
        seq: 1,
        sessionId: 'ses_1',
        eventType: 'reasoning',
        payloadJson: { text: 'THOUGHT_MUST_NOT_LEAK private chain of thought' },
        createdAt: new Date(baseTs + 100),
      });

      // Read file dump that must never appear in handoff
      events.push({
        id: 'ev_read',
        seq: 2,
        sessionId: 'ses_1',
        eventType: 'tool_result',
        payloadJson: {
          toolName: 'read_file',
          category: 'read',
          summary: 'read huge file',
          outputPreview: 'READ_DUMP_MUST_NOT_LEAK ' + 'R'.repeat(10_000),
        },
        createdAt: new Date(baseTs + 200),
      });

      // Oversized command output (6,000 chars) whose head must be clipped, keeping <= 2,000 char tail
      const hugeCmdOut = `CMD_HEAD_MARKER_${'X'.repeat(4500)}_CMD_TAIL_MARKER_END`;
      events.push({
        id: 'ev_cmd',
        seq: 3,
        sessionId: 'ses_1',
        eventType: 'tool_result',
        payloadJson: {
          toolName: 'exec',
          category: 'command',
          summary: 'pnpm test',
          outputPreview: hugeCmdOut,
        },
        createdAt: new Date(baseTs + 300),
      });

      // Inline base64 image in a user message
      events.push({
        id: 'ev_img',
        seq: 4,
        sessionId: 'ses_1',
        eventType: 'message',
        payloadJson: {
          role: 'user',
          text: 'Check screenshot: data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg== please fix alignment.',
        },
        createdAt: new Date(baseTs + 400),
      });

      // 80 heavy dialogue turns (~160KB raw)
      for (let i = 0; i < 80; i++) {
        events.push({
          id: `ev_turn_${String(i).padStart(3, '0')}`,
          seq: 10 + i,
          sessionId: 'ses_1',
          eventType: 'message',
          payloadJson: {
            role: i % 2 === 0 ? 'user' : 'assistant',
            text: `Turn-${i}: ${'detail-payload-'.repeat(130)}`,
          },
          createdAt: new Date(baseTs + 1000 + i * 100),
        });
      }

      const fullRes = buildDynamicPortableHandoff({
        task: mockTask,
        fromHarness: 'codex',
        toHarness: 'claude',
        targetModel: 'opus',
        targetContextWindowTokens: 200_000,
        events,
        priorSessions: [],
        diffFiles: [{ path: 'apps/web/src/Composer.tsx', additions: 120, deletions: 8 }],
      });

      expect(fullRes.mode).toBe('full_portable_handoff');
      expect(fullRes.maxBudgetBytes).toBe(64_000);
      expect(fullRes.byteLength).toBeLessThanOrEqual(64_000);
      expect(fullRes.estimatedTokens).toBeLessThanOrEqual(16_000);
      expect(fullRes.markdown).not.toContain('THOUGHT_MUST_NOT_LEAK');
      expect(fullRes.markdown).not.toContain('READ_DUMP_MUST_NOT_LEAK');
      expect(fullRes.markdown).not.toContain('iVBORw0KGgo');
      expect(fullRes.markdown).not.toContain('CMD_HEAD_MARKER');
      expect(fullRes.markdown).toContain('CMD_TAIL_MARKER_END');
      expect(fullRes.markdown).toContain('Turn-79:');

      // Smaller 32k context window => 32k * 0.25 = 8,000 tokens => 32,000 bytes
      const smallWinRes = buildDynamicPortableHandoff({
        task: mockTask,
        fromHarness: 'codex',
        toHarness: 'claude',
        targetContextWindowTokens: 32_000,
        events,
        priorSessions: [],
      });
      expect(smallWinRes.maxBudgetBytes).toBe(32_000);
      expect(smallWinRes.byteLength).toBeLessThanOrEqual(32_000);
      expect(smallWinRes.estimatedTokens).toBeLessThanOrEqual(8_000);
    });

    it('switches to delta_since_target_last_seen when returning to a prior harness and packs only delta turns', () => {
      const baseTs = Date.parse('2026-12-08T02:00:00Z');
      const events = [
        {
          id: 'e1',
          seq: -100,
          sessionId: 'ses_claude_1',
          eventType: 'message',
          payloadJson: { role: 'user', text: 'EARLIER_CLAUDE_TURN_1' },
          createdAt: new Date(baseTs + 100),
        },
        {
          id: 'e2',
          seq: 1,
          sessionId: 'ses_claude_1',
          eventType: 'message',
          payloadJson: { role: 'assistant', text: 'EARLIER_CLAUDE_REPLY_2' },
          createdAt: new Date(baseTs + 200),
        },
        {
          id: 'e3',
          seq: 2,
          sessionId: 'ses_claude_1',
          eventType: 'message',
          payloadJson: { role: 'assistant', text: 'EARLIER_CLAUDE_REPLY_3' },
          createdAt: new Date(baseTs + 300),
        },
        {
          id: 'e4',
          seq: -200,
          sessionId: 'ses_codex_2',
          eventType: 'message',
          payloadJson: { role: 'user', text: 'NEW_CODEX_DELTA_PROMPT_4' },
          createdAt: new Date(baseTs + 400),
        },
        {
          id: 'e5',
          seq: 3,
          sessionId: 'ses_codex_2',
          eventType: 'message',
          payloadJson: { role: 'assistant', text: 'NEW_CODEX_DELTA_RESULT_5' },
          createdAt: new Date(baseTs + 500),
        },
      ];

      const priorSessions = [
        {
          id: 'ses_claude_1',
          taskId: mockTask.id,
          harness: 'claude',
          externalThreadId: 'claude_native_thread_42',
          lastSeenEventSeq: 3,
        } as unknown as SessionRow,
      ];

      const deltaRes = buildDynamicPortableHandoff({
        task: mockTask,
        fromHarness: 'codex',
        toHarness: 'claude',
        events,
        priorSessions,
        followUpPrompt: 'Continue polishing CSS on Claude',
      });

      expect(deltaRes.mode).toBe('delta_since_target_last_seen');
      expect(deltaRes.resumeExternalThreadId).toBe('claude_native_thread_42');
      expect(deltaRes.includedEventCount).toBe(2);
      expect(deltaRes.markdown).toContain('NEW_CODEX_DELTA_PROMPT_4');
      expect(deltaRes.markdown).toContain('NEW_CODEX_DELTA_RESULT_5');
      expect(deltaRes.markdown).not.toContain('EARLIER_CLAUDE_TURN_1');
      expect(deltaRes.markdown).not.toContain('EARLIER_CLAUDE_REPLY_2');
    });
  });

  describe('Cloud E2E: Queue/Steer, Mid-Thread Delta Handoff, @ Search & / Skills', () => {
    let server: RunningCloudServer;
    let modernHostWs: WebSocket | null = null;
    let legacyHostWs: WebSocket | null = null;
    let sessionCookie = '';
    let csrfToken = '';
    let modernHostId = '';
    let legacyHostId = '';
    let modernProjectId = '';
    let legacyProjectId = '';
    let taskId = '';

    let seqCounter = 1;
    let failNextSteer = false;

    const receivedStarts: Array<{ sessionId?: string; harness?: string; resumeThreadId?: string; prompt?: string }> = [];
    const receivedSends: Array<{ sessionId?: string; prompt?: string }> = [];
    const receivedSteers: Array<{ sessionId?: string; prompt?: string }> = [];
    const receivedInterrupts: string[] = [];
    const writtenHandoffs: string[] = [];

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
        bootstrapToken: 'test-bootstrap-v3-m3',
        sessionSecret: 'test-secret-v3-m3-0123456789abcdef',
      });

      const startRes = await apiJson<{
        userId: string;
        username: string;
        displayName: string;
        totpSecret: string;
      }>('/api/auth/bootstrap/start', {
        method: 'POST',
        body: { bootstrapToken: 'test-bootstrap-v3-m3', username: 'owner', displayName: 'Owner' },
      });
      const totpCode = generateTotpCode(startRes.data.totpSecret);
      const completeRes = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'test-bootstrap-v3-m3',
          userId: startRes.data.userId,
          username: startRes.data.username,
          displayName: startRes.data.displayName,
          totpSecret: startRes.data.totpSecret,
          totpCode,
        },
      });
      sessionCookie = extractCookie(completeRes.setCookie, 'cc_session') ?? '';
      csrfToken = completeRes.data.csrfToken;

      // 1. Pair modern v0.3.0 Host
      const pair1 = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
        method: 'POST',
        body: { labelHint: 'M3-MODERN' },
      });
      const paired1 = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pair1.data.code,
          name: 'M3-MODERN',
          os: 'windows',
          arch: 'amd64',
          version: '0.3.0',
          defaultCloneRoot: 'C:\\ws',
        },
      });
      modernHostId = paired1.data.hostId;

      modernHostWs = new WebSocket(`${server.wsUrl}/ws/host`, {
        headers: { Authorization: `Bearer ${paired1.data.deviceToken}` },
      });

      await new Promise<void>((resolve, reject) => {
        modernHostWs!.once('open', () => {
          modernHostWs!.send(
            JSON.stringify(
              createWSFrame('host.hello', {
                hostId: modernHostId,
                name: 'M3-MODERN',
                os: 'windows',
                arch: 'amd64',
                version: '0.3.0',
                lastSeq: 0,
                capabilities: [
                  'command.output.stream',
                  'harness.capabilities',
                  'git.search_files',
                  'skills.catalog',
                  'session.steer',
                ],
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
                  {
                    kind: 'claude',
                    installed: true,
                    capabilities: {
                      nativeResume: true,
                      activeSteer: false,
                      conversationRollback: false,
                      permissionModes: ['read_only', 'approve_writes', 'auto_in_worktree', 'full_auto'],
                      slashDiscovery: true,
                    },
                  },
                ],
              }),
            ),
          );
        });

        modernHostWs!.on('message', (raw) => {
          const frame = JSON.parse(String(raw)) as WSFrame;
          if (frame.type === 'cloud.welcome') {
            resolve();
            return;
          }
          if (frame.type === 'git.worktree.create') {
            const p = (frame.payload ?? {}) as { repoPath?: string };
            modernHostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { worktreePath: p.repoPath ?? 'C:\\ws\\m3', branchName: 'main' } },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'git.worktree.diff') {
            modernHostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { files: [{ path: 'src/composer.ts', additions: 42, deletions: 5 }], totalAdditions: 42, totalDeletions: 5 } },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'git.write_handoff') {
            const p = (frame.payload ?? {}) as { content?: string };
            writtenHandoffs.push(p.content ?? '');
            modernHostWs!.send(
              JSON.stringify(
                createWSFrame('git.response', { ok: true, data: { path: '.agents/task/handoff.md' } }, { id: frame.id }),
              ),
            );
          } else if (frame.type === 'git.worktree.search_files') {
            const p = (frame.payload ?? {}) as { query?: string };
            const q = String(p.query ?? '').toLowerCase();
            const matches: WorktreeFileMatch[] = [
              { path: 'apps/web/src/features/workbench/Composer.tsx', isDir: false, score: 100 },
              { path: 'apps/cloud/src/sessions/service.ts', isDir: false, score: 55 },
            ].filter((m) => !q || m.path.toLowerCase().includes(q));
            modernHostWs!.send(
              JSON.stringify(createWSFrame('git.response', { ok: true, data: matches }, { id: frame.id })),
            );
          } else if (frame.type === 'skills.poll') {
            const items: SkillCatalogEntry[] = [
              {
                trigger: '/deploy-check',
                name: 'deploy-check',
                description: '项目级发布前巡检脚本',
                source: 'project_skill',
                harness: 'all',
              },
              {
                trigger: '/tdd-loop',
                name: 'tdd-loop',
                description: '全局测试驱动开发规范',
                source: 'global_skill',
                harness: 'codex',
              },
            ];
            modernHostWs!.send(
              JSON.stringify(createWSFrame('skills.report', { ok: true, data: { items } }, { id: frame.id })),
            );
          } else if (frame.type === 'session.start') {
            const p = (frame.payload ?? {}) as {
              sessionId?: string;
              harness?: string;
              resumeThreadId?: string;
              initialPrompt?: string;
            };
            receivedStarts.push({
              sessionId: p.sessionId,
              harness: p.harness,
              resumeThreadId: p.resumeThreadId,
              prompt: p.initialPrompt,
            });
            const extId = p.resumeThreadId || `${p.harness ?? 'codex'}_ext_${receivedStarts.length}`;
            modernHostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  { ok: true, data: { sessionId: p.sessionId, externalThreadId: extId } },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'session.send') {
            const p = (frame.payload ?? {}) as { sessionId?: string; prompt?: string };
            receivedSends.push({ sessionId: p.sessionId, prompt: p.prompt });
            modernHostWs!.send(
              JSON.stringify(createWSFrame('session.response', { ok: true, data: { sessionId: p.sessionId } }, { id: frame.id })),
            );
          } else if (frame.type === 'session.steer') {
            const p = (frame.payload ?? {}) as { sessionId?: string; prompt?: string };
            receivedSteers.push({ sessionId: p.sessionId, prompt: p.prompt });
            if (failNextSteer) {
              failNextSteer = false;
              modernHostWs!.send(
                JSON.stringify(
                  createWSFrame('session.response', { ok: false, error: 'steer unavailable' }, { id: frame.id }),
                ),
              );
            } else {
              modernHostWs!.send(
                JSON.stringify(createWSFrame('session.response', { ok: true, data: { steered: true } }, { id: frame.id })),
              );
            }
          } else if (frame.type === 'session.interrupt') {
            const p = (frame.payload ?? {}) as { sessionId?: string };
            receivedInterrupts.push(p.sessionId ?? '');
            modernHostWs!.send(
              JSON.stringify(createWSFrame('session.response', { ok: true, data: { interrupted: true } }, { id: frame.id })),
            );
          } else if (frame.type === 'session.close') {
            modernHostWs!.send(
              JSON.stringify(createWSFrame('session.response', { ok: true, data: { closed: true } }, { id: frame.id })),
            );
          } else if (frame.type === 'git.artifact.read') {
            modernHostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { exists: false, content: '', size: 0, isBase64: false } },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'git.artifact.write') {
            const p = (frame.payload ?? {}) as { worktreePath?: string; relPath?: string };
            modernHostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      path: `${p.worktreePath ?? 'C:\\ws\\m3'}\\.agents\\task\\${p.relPath ?? 'ledger.md'}`,
                      relPath: p.relPath ?? 'ledger.md',
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
          }
        });
        modernHostWs!.once('error', reject);
      });

      // 2. Pair legacy v0.1.0 Host (no v0.3.0 capabilities)
      const pair2 = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
        method: 'POST',
        body: { labelHint: 'M3-LEGACY' },
      });
      const paired2 = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pair2.data.code,
          name: 'M3-LEGACY',
          os: 'windows',
          arch: 'amd64',
          version: '0.1.0',
          defaultCloneRoot: 'C:\\legacy',
        },
      });
      legacyHostId = paired2.data.hostId;

      legacyHostWs = new WebSocket(`${server.wsUrl}/ws/host`, {
        headers: { Authorization: `Bearer ${paired2.data.deviceToken}` },
      });

      await new Promise<void>((resolve, reject) => {
        legacyHostWs!.once('open', () => {
          legacyHostWs!.send(
            JSON.stringify(
              createWSFrame('host.hello', {
                hostId: legacyHostId,
                name: 'M3-LEGACY',
                os: 'windows',
                arch: 'amd64',
                version: '0.1.0',
                lastSeq: 0,
                clis: [
                  {
                    kind: 'claude',
                    installed: true,
                    credentialDir: 'C:\\Users\\gordon\\.claude',
                  },
                ],
              }),
            ),
          );
        });
        legacyHostWs!.on('message', (raw) => {
          const frame = JSON.parse(String(raw)) as WSFrame;
          if (frame.type === 'cloud.welcome') {
            resolve();
            return;
          }
          if (frame.type === 'git.worktree.files') {
            const p = (frame.payload ?? {}) as { worktreePath?: string; subPath?: string };
            const wp = String(p.worktreePath ?? '');
            if (wp.includes('.agents\\skills') || wp.includes('.agents/skills')) {
              legacyHostWs!.send(
                JSON.stringify(
                  createWSFrame(
                    'git.response',
                    { ok: true, data: [{ path: 'legacy-audit', isDir: true, size: 0 }] },
                    { id: frame.id },
                  ),
                ),
              );
            } else if (wp === 'C:\\legacy\\app' && !p.subPath) {
              legacyHostWs!.send(
                JSON.stringify(
                  createWSFrame(
                    'git.response',
                    {
                      ok: true,
                      data: [
                        { path: 'README.md', isDir: false, size: 200 },
                        { path: 'src', isDir: true, size: 0 },
                      ],
                    },
                    { id: frame.id },
                  ),
                ),
              );
            } else if (wp === 'C:\\legacy\\app' && p.subPath === 'src') {
              legacyHostWs!.send(
                JSON.stringify(
                  createWSFrame(
                    'git.response',
                    {
                      ok: true,
                      data: [
                        { path: 'src/app-entry.tsx', isDir: false, size: 400 },
                        { path: 'src/utils.ts', isDir: false, size: 150 },
                      ],
                    },
                    { id: frame.id },
                  ),
                ),
              );
            } else {
              legacyHostWs!.send(
                JSON.stringify(createWSFrame('git.response', { ok: true, data: [] }, { id: frame.id })),
              );
            }
          } else if (frame.type === 'git.worktree.read_file') {
            const p = (frame.payload ?? {}) as { relPath?: string };
            if (p.relPath === 'legacy-audit/SKILL.md') {
              legacyHostWs!.send(
                JSON.stringify(
                  createWSFrame(
                    'git.response',
                    {
                      ok: true,
                      data: {
                        content: `---\nname: legacy-audit\ndescription: "Legacy v0.1.0 frontmatter skill"\n---\n# Body`,
                      },
                    },
                    { id: frame.id },
                  ),
                ),
              );
            } else {
              legacyHostWs!.send(
                JSON.stringify(createWSFrame('git.response', { ok: false, error: 'not found' }, { id: frame.id })),
              );
            }
          }
        });
        legacyHostWs!.once('error', reject);
      });

      const proj1 = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: { hostId: modernHostId, name: 'm3-modern-proj', repoPath: 'C:\\ws\\m3', defaultBranch: 'main' },
      });
      modernProjectId = proj1.data.id;

      const proj2 = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: { hostId: legacyHostId, name: 'm3-legacy-proj', repoPath: 'C:\\legacy\\app', defaultBranch: 'main' },
      });
      legacyProjectId = proj2.data.id;

      const taskRes = await apiJson<{ id: string }>('/api/tasks', {
        method: 'POST',
        body: {
          projectId: modernProjectId,
          title: 'M3 Queue Steer & Handoff E2E',
          description: 'Initial M3 session prompt',
          mode: 'main_dir',
          harness: 'codex',
          autoStart: true,
        },
      });
      taskId = taskRes.data.id;
    }, 25_000);

    afterAll(async () => {
      modernHostWs?.close();
      legacyHostWs?.close();
      await server.close();
    });

    it('queues follow-ups, auto-drains on idle, pauses on failure, promotes via native steer, falls back on steer error, and resumes', async () => {
      const clientWs = new WebSocket(`${server.wsUrl}/ws/client`, {
        headers: { Cookie: sessionCookie },
      });
      const queueFrames: WSFrame[] = [];
      await new Promise<void>((resolve, reject) => {
        clientWs.once('open', () => resolve());
        clientWs.once('error', reject);
        clientWs.on('message', (raw) => {
          const f = JSON.parse(String(raw)) as WSFrame;
          if (f.type === 'thread.queue.updated') queueFrames.push(f);
        });
      });

      const activeSessionId = receivedStarts[0]?.sessionId ?? 'ses_init';

      // Enqueue item #1 with chips
      const q1 = await apiJson<{ item: ThreadQueueItemPayload; items: ThreadQueueItemPayload[] }>(
        `/api/threads/${taskId}/messages`,
        {
          method: 'POST',
          body: {
            prompt: 'Fix queue drain formatting',
            dispatchMode: 'queue',
            chips: [
              { id: 'c1', kind: 'file', label: 'Composer.tsx', value: 'apps/web/src/features/workbench/Composer.tsx' },
              { id: 'c2', kind: 'quote', label: 'Quote', value: 'render queue tray above input' },
            ],
          },
        },
      );
      expect(q1.status).toBe(202);
      expect(q1.data.items).toHaveLength(1);

      // Enqueue item #2
      const q2 = await apiJson<{ item: ThreadQueueItemPayload; items: ThreadQueueItemPayload[] }>(
        `/api/threads/${taskId}/messages`,
        {
          method: 'POST',
          body: { prompt: 'Second queued prompt', dispatchMode: 'queue' },
        },
      );
      expect(q2.status).toBe(202);
      expect(q2.data.items).toHaveLength(2);

      // Edit item #2
      const patched = await apiJson<{ items: ThreadQueueItemPayload[] }>(
        `/api/threads/${taskId}/queue/${q2.data.item.id}`,
        {
          method: 'PATCH',
          body: { prompt: 'Edited second queued prompt' },
        },
      );
      expect(patched.status).toBe(200);
      expect(patched.data.items.find((i) => i.id === q2.data.item.id)?.prompt).toBe('Edited second queued prompt');

      // Verify GET /api/threads/:id includes queueItems
      const threadSnap = await apiJson<{ queueItems: ThreadQueueItemPayload[] }>(`/api/threads/${taskId}`);
      expect(threadSnap.data.queueItems).toHaveLength(2);

      // Emit host status=idle -> Cloud auto-drains item #1
      modernHostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            seq: seqCounter++,
            hostId: modernHostId,
            taskId,
            sessionId: activeSessionId,
            eventType: 'status',
            ts: new Date().toISOString(),
            payload: { status: 'idle', externalThreadId: 'codex_ext_1' },
          }),
        ),
      );

      const waitStart = Date.now();
      while (receivedSends.length < 1 && Date.now() - waitStart < 4_000) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(receivedSends.length).toBeGreaterThanOrEqual(1);
      expect(receivedSends[0].prompt).toContain('apps/web/src/features/workbench/Composer.tsx');
      expect(receivedSends[0].prompt).toContain('render queue tray above input');
      expect(receivedSends[0].prompt).toContain('Fix queue drain formatting');

      // Enqueue item #3, then simulate host status=failed -> remaining items (#2, #3) must pause
      const q3 = await apiJson<{ item: ThreadQueueItemPayload; items: ThreadQueueItemPayload[] }>(
        `/api/threads/${taskId}/messages`,
        {
          method: 'POST',
          body: { prompt: 'Third queued prompt after fail', dispatchMode: 'queue' },
        },
      );
      expect(q3.status).toBe(202);

      modernHostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            seq: seqCounter++,
            hostId: modernHostId,
            taskId,
            sessionId: activeSessionId,
            eventType: 'status',
            ts: new Date().toISOString(),
            payload: { status: 'failed' },
          }),
        ),
      );

      let pausedState = false;
      const pauseStart = Date.now();
      while (!pausedState && Date.now() - pauseStart < 4_000) {
        const curQ = await apiJson<{ items: ThreadQueueItemPayload[]; paused: boolean }>(`/api/threads/${taskId}/queue`);
        pausedState = curQ.data.paused;
        if (!pausedState) await new Promise((r) => setTimeout(r, 30));
      }
      expect(pausedState).toBe(true);

      // Start a fresh running turn after the failed session settled so native steer triggers cleanly on promote
      const restartTurn = await apiJson<{ sessionId: string }>(`/api/threads/${taskId}/messages`, {
        method: 'POST',
        body: { prompt: 'Resume turn after upstream failure' },
      });
      expect(restartTurn.status).toBe(200);
      await new Promise((r) => setTimeout(r, 40));

      // Promote item #2 via native session.steer
      const promoted = await apiJson<{ steered: boolean; mode: string }>(
        `/api/threads/${taskId}/queue/${q2.data.item.id}/promote`,
        { method: 'POST' },
      );
      expect(promoted.status).toBe(200);
      expect(promoted.data.steered).toBe(true);
      expect(promoted.data.mode).toBe('native');
      expect(receivedSteers.some((s) => s.prompt?.includes('Edited second queued prompt'))).toBe(true);

      // Test Steer fallback: fail next native steer -> Cloud falls back to interrupt_and_resume
      failNextSteer = true;
      const fallbackSteer = await apiJson<{ steered: boolean; mode: string }>(
        `/api/threads/${taskId}/messages`,
        {
          method: 'POST',
          body: { prompt: 'Urgent pivot fallback', dispatchMode: 'steer' },
        },
      );
      expect(fallbackSteer.status).toBe(200);
      expect(fallbackSteer.data.steered).toBe(true);
      expect(fallbackSteer.data.mode).toBe('interrupt_and_resume');
      expect(receivedStarts.some((s) => s.resumeThreadId === 'codex_ext_1')).toBe(true);

      // Emit host status=idle for the newly started fallbackSteer session so the task finishes
      // running while paused item #3 waits for explicit resume
      const latestStartedSessionId = receivedStarts[receivedStarts.length - 1]?.sessionId ?? activeSessionId;
      modernHostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            seq: seqCounter++,
            hostId: modernHostId,
            taskId,
            sessionId: latestStartedSessionId,
            eventType: 'status',
            ts: new Date().toISOString(),
            payload: { status: 'idle', externalThreadId: 'codex_ext_1' },
          }),
        ),
      );
      await new Promise((r) => setTimeout(r, 80));

      // Resume paused queue -> drains item #3
      const sendsBeforeResume = receivedSends.length;
      const resumed = await apiJson<{ dispatched: boolean; items: ThreadQueueItemPayload[] }>(
        `/api/threads/${taskId}/queue/resume`,
        { method: 'POST' },
      );
      expect(resumed.status).toBe(200);
      expect(resumed.data.dispatched).toBe(true);
      expect(receivedSends.length).toBeGreaterThan(sendsBeforeResume);

      expect(queueFrames.length).toBeGreaterThanOrEqual(3);
      clientWs.close();
    });

    it('supports mid-thread cross-harness switch (Codex -> Claude -> Codex) with fresh clean session + full portable handoff by default', async () => {
      // Switch Codex -> Claude mid-thread via POST /api/threads/:id/messages
      const sw1 = await apiJson<{
        switched: boolean;
        handoffMode: string;
        sessionId: string;
      }>(`/api/threads/${taskId}/messages`, {
        method: 'POST',
        body: {
          prompt: 'Please review UI spacing on Claude',
          targetHarness: 'claude',
          targetModel: 'opus',
        },
      });
      expect(sw1.status).toBe(200);
      expect(sw1.data.switched).toBe(true);
      expect(sw1.data.handoffMode).toBe('full_portable_handoff');
      expect(writtenHandoffs.length).toBeGreaterThanOrEqual(1);

      // Emit a Claude assistant reply during the Claude session
      modernHostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            seq: seqCounter++,
            hostId: modernHostId,
            taskId,
            sessionId: sw1.data.sessionId,
            eventType: 'message',
            ts: new Date().toISOString(),
            payload: { role: 'assistant', text: 'CLAUDE_SPECIFIC_UI_FIX_SUMMARY' },
          }),
        ),
      );
      await new Promise((r) => setTimeout(r, 80));

      // Switch back Claude -> Codex: by default starts a clean fresh session with full portable handoff
      const startsBeforeReturn = receivedStarts.length;
      const sw2 = await apiJson<{
        switched: boolean;
        handoffMode: string;
        handoffMarkdown: string;
      }>(`/api/threads/${taskId}/messages`, {
        method: 'POST',
        body: {
          prompt: 'Back to Codex to run final build',
          targetHarness: 'codex',
          targetModel: 'gpt-6.2-sol',
        },
      });
      expect(sw2.status).toBe(200);
      expect(sw2.data.switched).toBe(true);
      expect(sw2.data.handoffMode).toBe('full_portable_handoff');
      expect(sw2.data.handoffMarkdown).toContain('CLAUDE_SPECIFIC_UI_FIX_SUMMARY');
      const returnStart = receivedStarts[startsBeforeReturn];
      expect(returnStart?.harness).toBe('codex');
      expect(returnStart?.resumeThreadId).toBeUndefined();
    });

    it('discovers / skills & @ files on both modern v0.3.0 hosts and legacy v0.1.0 hosts', async () => {
      // Modern v0.3.0 search-files
      const modernFiles = await apiJson<{ items: WorktreeFileMatch[] }>(
        `/api/threads/${taskId}/search-files?q=composer`,
      );
      expect(modernFiles.status).toBe(200);
      expect(modernFiles.data.items[0]?.path).toBe('apps/web/src/features/workbench/Composer.tsx');

      // Modern v0.3.0 skills refresh
      const modernSkills = await apiJson<{ items: SkillCatalogEntry[] }>('/api/skills/refresh', {
        method: 'POST',
        body: { hostId: modernHostId, projectId: modernProjectId },
      });
      expect(modernSkills.status).toBe(200);
      expect(modernSkills.data.items.some((s) => s.trigger === '/deploy-check' && s.source === 'project_skill')).toBe(true);
      expect(modernSkills.data.items.some((s) => s.trigger === '/tdd-loop' && s.source === 'global_skill')).toBe(true);
      expect(modernSkills.data.items.some((s) => s.trigger === '/review' && s.source === 'builtin')).toBe(true);

      // Legacy v0.1.0 fallback project search-files
      const legacyFiles = await apiJson<{ items: WorktreeFileMatch[] }>(
        `/api/projects/${legacyProjectId}/search-files?q=app-entry`,
      );
      expect(legacyFiles.status).toBe(200);
      expect(legacyFiles.data.items[0]?.path).toBe('src/app-entry.tsx');

      // Legacy v0.1.0 fallback skills discovery via git.worktree.files + SKILL.md read_file
      const legacySkills = await apiJson<{ items: SkillCatalogEntry[] }>(
        `/api/skills?hostId=${legacyHostId}&projectId=${legacyProjectId}&refresh=1`,
      );
      expect(legacySkills.status).toBe(200);
      expect(
        legacySkills.data.items.some(
          (s) => s.trigger === '/legacy-audit' && s.description === 'Legacy v0.1.0 frontmatter skill',
        ),
      ).toBe(true);
    });
  });
});
