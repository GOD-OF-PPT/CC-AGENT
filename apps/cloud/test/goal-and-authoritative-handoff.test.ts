import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { buildWatchdogPromptForTask } from '../src/automations/routes.js';
import {
  buildDynamicPortableHandoff,
  buildStandardHandoffMarkdown,
} from '../src/context/service.js';
import type { TaskRow } from '../src/db/schema.js';
import { redactHandoffSensitive } from '../src/external/transcript.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';
import { coalesceTaskEventsForWire } from '../src/sessions/wireProjection.js';
import {
  AUTHORITATIVE_HANDOFF_SKILL_SOURCE,
  buildAuthoritativeHandoffSkillPrompt,
  extractHandoffSkillInvocation,
} from '../src/skills/handoffSkill.js';
import { parseSkillFrontmatter } from '../src/skills/routes.js';

function extractCookie(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const parts = setCookieHeader.split(/,\s*(?=[^;]+=)/);
  for (const part of parts) {
    const first = part.split(';')[0]?.trim();
    if (first?.startsWith(`${name}=`)) return first;
  }
  return null;
}

describe('Authoritative Handoff Skill, Task Goal Persistence & Reasoning Wire Projection', () => {
  it('parses mattpocock/skills@handoff frontmatter metadata (argument-hint & disable-model-invocation)', () => {
    const parsed = parseSkillFrontmatter(
      [
        '---',
        'name: handoff',
        'description: Compact the current conversation into a handoff document for another agent to pick up.',
        'argument-hint: "What will the next session be used for?"',
        'disable-model-invocation: true',
        '---',
        '',
        'Write a handoff document.',
      ].join('\n'),
      'handoff',
    );
    expect(parsed.name).toBe('handoff');
    expect(parsed.argumentHint).toBe('What will the next session be used for?');
    expect(parsed.disableModelInvocation).toBe(true);
  });

  it('detects /handoff slash and skill-chip invocations and expands authoritative instructions with focus args', () => {
    const viaSlash = extractHandoffSkillInvocation('/handoff 下一阶段聚焦鉴权修复', []);
    expect(viaSlash).toEqual({
      invoked: true,
      focusArgs: '下一阶段聚焦鉴权修复',
      displayPrompt: '/handoff 下一阶段聚焦鉴权修复',
    });

    const viaChip = extractHandoffSkillInvocation('$handoff\nFocus on performance profiling', [
      { kind: 'skill', label: 'handoff', value: 'handoff' },
    ]);
    expect(viaChip).toEqual({
      invoked: true,
      focusArgs: 'Focus on performance profiling',
      displayPrompt: '/handoff Focus on performance profiling',
    });

    const expanded = buildAuthoritativeHandoffSkillPrompt({
      focusArgs: viaSlash.focusArgs,
      taskId: 't-demo1234',
      ledgerPath: '.agents/task/ledger.md',
      activeSkills: ['tdd', 'review', 'handoff'],
    });
    expect(expanded).toContain(AUTHORITATIVE_HANDOFF_SKILL_SOURCE);
    expect(expanded).toContain('$TMPDIR');
    expect(expanded).toContain('suggested skills');
    expect(expanded).toContain('.agents/task/ledger.md');
    expect(expanded).toContain('下一阶段聚焦鉴权修复');
    expect(expanded).toContain('`tdd`');
    expect(expanded).not.toContain('`handoff`');
  });

  it('builds authoritative portable & standard handoff markdown with timestamp freshness warning, suggested skills, artifact refs, and PII/secret redaction', () => {
    const task = {
      id: 't-auth-handoff',
      projectId: 'prj_1',
      hostId: 'hst_1',
      title: 'Fix OAuth callback',
      description: 'Connect postgres://admin:SuperSecret99@db.local/app and email alice.smith@example.com',
      branchName: 'feat/oauth-fix',
      baseBranch: 'main',
      worktreePath: '/repo/.worktrees/t-auth-handoff',
      prUrl: 'https://github.com/org/repo/pull/42',
    } as unknown as TaskRow;

    const dyn = buildDynamicPortableHandoff({
      task,
      fromHarness: 'claude',
      toHarness: 'codex',
      ledgerPath: '.agents/task/ledger.md',
      bridgedSkillPaths: ['.agents/task/skills/tdd/SKILL.md'],
      followUpPrompt: 'Verify OAuth PKCE with password=mySecretPassword123',
      events: [
        {
          id: 'e1',
          seq: 1,
          sessionId: 'ses_1',
          eventType: 'message',
          payloadJson: {
            role: 'user',
            text: 'Check user bob.jones@company.org with api_key=sk-1234567890abcdef123456',
            chips: [{ kind: 'skill', label: 'review', value: 'review' }],
          },
          createdAt: new Date('2026-12-21T01:00:00Z'),
        },
      ],
      priorSessions: [],
      diffFiles: [{ path: 'src/auth.ts', additions: 40, deletions: 5 }],
    });

    expect(dyn.markdown).toContain('Written at');
    expect(dyn.markdown).toContain('Verify current state before acting');
    expect(dyn.markdown).toContain('## Next Session Focus');
    expect(dyn.markdown).toContain('## Suggested Skills');
    expect(dyn.markdown).toContain('`tdd`');
    expect(dyn.markdown).toContain('`review`');
    expect(dyn.markdown).toContain('## Referenced Artifacts');
    expect(dyn.markdown).toContain('.agents/task/ledger.md');
    expect(dyn.markdown).toContain('`src/auth.ts`');
    expect(dyn.markdown).toContain('https://github.com/org/repo/pull/42');
    // Compact diff preview caps long lists (> 8 files) while referencing ledger.md
    const manyFilesHandoff = buildDynamicPortableHandoff({
      task,
      fromHarness: 'claude',
      toHarness: 'codex',
      ledgerPath: '.agents/task/ledger.md',
      events: [],
      priorSessions: [],
      diffFiles: Array.from({ length: 12 }, (_, idx) => ({
        path: `src/mod-${idx + 1}.ts`,
        additions: 5,
        deletions: 1,
      })),
    });
    expect(manyFilesHandoff.markdown).toContain('`src/mod-1.ts`');
    expect(manyFilesHandoff.markdown).toContain('`src/mod-8.ts`');
    expect(manyFilesHandoff.markdown).not.toContain('`src/mod-9.ts`');
    expect(manyFilesHandoff.markdown).toContain('等 12 项');
    // Secrets and PII must be redacted
    expect(dyn.markdown).not.toContain('SuperSecret99');
    expect(dyn.markdown).not.toContain('mySecretPassword123');
    expect(dyn.markdown).not.toContain('sk-1234567890abcdef123456');
    expect(dyn.markdown).not.toContain('bob.jones@company.org');
    expect(dyn.markdown).toContain('b***@company.org');

    const std = buildStandardHandoffMarkdown({
      task,
      fromHarness: 'claude',
      toHarness: 'codex',
      completedWork: ['Migrated callback using postgres://root:PassWord88@127.0.0.1/db'],
      remainingTodos: ['Run e2e'],
      keyFiles: ['`src/auth.ts`'],
      constraints: [],
      ledgerPath: '.agents/task/ledger.md',
      suggestedSkills: ['tdd'],
    });
    expect(std).toContain('Written at');
    expect(std).toContain('## Suggested Skills');
    expect(std).toContain('## Referenced Artifacts');
    expect(std).not.toContain('PassWord88');

    expect(redactHandoffSensitive('postgres://u:secretpass@host/db alice@foo.io')).toContain(
      'postgres://u:[REDACTED]@host/db a***@foo.io',
    );
  });

  it('inserts paragraph breaks when coalescing non-delta reasoning chunks in wireProjection', () => {
    const out = coalesceTaskEventsForWire([
      {
        id: 'r1',
        seq: 1,
        sessionId: 's1',
        eventType: 'reasoning',
        payloadJson: { text: '**Phase 1**\nInspecting routes.' },
        createdAt: '2026-12-21T01:00:00Z',
      },
      {
        id: 'r2',
        seq: 2,
        sessionId: 's1',
        eventType: 'reasoning',
        payloadJson: { text: '**Phase 2**\nUpdating handler.' },
        createdAt: '2026-12-21T01:00:02Z',
      },
    ]);
    expect(out).toHaveLength(1);
    expect((out[0]!.payload as { text: string }).text).toBe(
      '**Phase 1**\nInspecting routes.\n\n**Phase 2**\nUpdating handler.',
    );

    // Streaming delta chunks must still concatenate directly without extra newlines
    const deltaOut = coalesceTaskEventsForWire([
      {
        id: 'd1',
        seq: 1,
        sessionId: 's1',
        eventType: 'reasoning',
        payloadJson: { delta: true, text: 'Hel' },
        createdAt: '2026-12-21T01:00:00Z',
      },
      {
        id: 'd2',
        seq: 2,
        sessionId: 's1',
        eventType: 'reasoning',
        payloadJson: { delta: true, text: 'lo' },
        createdAt: '2026-12-21T01:00:01Z',
      },
    ]);
    expect((deltaOut[0]!.payload as { text: string }).text).toBe('Hello');
  });

  it('embeds task goal into default watchdog prompt while preserving custom overrides', () => {
    const withGoal = buildWatchdogPromptForTask({
      title: 'Refactor auth',
      description: '完成全部单元测试并确保 tsc 0 报错',
    });
    expect(withGoal).toContain('【锁定任务目标与完成标准】');
    expect(withGoal).toContain('完成全部单元测试并确保 tsc 0 报错');
    expect(withGoal).toContain('[WATCHDOG_DONE]');

    const custom = buildWatchdogPromptForTask(
      { title: 'Refactor auth', description: 'goal' },
      '自定义守护指令：检查构建状态',
    );
    expect(custom).toBe('自定义守护指令：检查构建状态');
  });

  describe('Live Cloud API: PATCH settings description goal + /handoff wire expansion', () => {
    let server: RunningCloudServer;
    let hostWs: WebSocket | null = null;
    let sessionCookie = '';
    let csrfToken = '';
    let projectId = '';
    const sentSessionPrompts: string[] = [];
    const writtenLedgers: string[] = [];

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
        encryptionSecret: 'test-goal-handoff-secret-32-chars!!',
        bootstrapToken: 'test-goal-handoff-bootstrap',
        webOrigin: 'http://localhost:5173',
      });
      const startRes = await apiJson<{ userId: string; totpSecret: string }>(
        '/api/auth/bootstrap/start',
        {
          method: 'POST',
          body: {
            bootstrapToken: 'test-goal-handoff-bootstrap',
            username: 'admin',
            displayName: 'Admin',
          },
        },
      );
      const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'test-goal-handoff-bootstrap',
          userId: startRes.data.userId,
          username: 'admin',
          displayName: 'Admin',
          totpSecret: startRes.data.totpSecret,
          totpCode: generateTotpCode(startRes.data.totpSecret),
        },
      });
      sessionCookie = extractCookie(comp.setCookie, 'cc_session') ?? '';
      csrfToken = comp.data.csrfToken;

      const pair = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
        method: 'POST',
        body: { labelHint: 'Goal-Host' },
      });
      const exchanged = await apiJson<{ hostId: string; deviceToken: string }>(
        '/api/hosts/pair',
        {
          method: 'POST',
          body: {
            code: pair.data.code,
            name: 'Goal-Host',
            os: 'darwin',
            arch: 'arm64',
            version: '0.5.0',
            defaultCloneRoot: '/tmp',
          },
        },
      );

      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${server.wsUrl}/ws/host`, {
          headers: { authorization: `Bearer ${exchanged.data.deviceToken}` },
        });
        hostWs = ws;
        ws.on('open', () => {
          ws.send(
            JSON.stringify(
              createWSFrame('host.hello', {
                hostId: exchanged.data.hostId,
                name: 'Goal-Host',
                os: 'darwin',
                arch: 'arm64',
                version: '0.5.0',
                lastSeq: 0,
                clis: [{ kind: 'codex', installed: true, credentialPresent: true }],
              }),
            ),
          );
        });
        ws.on('message', (raw) => {
          const frame = JSON.parse(raw.toString()) as WSFrame;
          if (frame.type === 'cloud.welcome') {
            resolve();
            return;
          }
          if (frame.type === 'git.worktree.create') {
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      worktreePath: '/tmp/wt-goal',
                      branchName: 'agent/t-goal',
                      baseBranch: 'main',
                      mode: 'worktree',
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'git.worktree.diff') {
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { files: [], totalAdditions: 0, totalDeletions: 0 } },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'git.artifact.read') {
            ws.send(
              JSON.stringify(
                createWSFrame('git.response', { ok: true, data: { exists: false, content: '' } }, { id: frame.id }),
              ),
            );
          } else if (frame.type === 'git.artifact.write') {
            const p = (frame.payload ?? {}) as { relPath?: string; content?: string };
            if (p.relPath === 'ledger.md' && typeof p.content === 'string') {
              writtenLedgers.push(p.content);
            }
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { path: `/tmp/wt-goal/.agents/task/${p.relPath}`, relPath: p.relPath, size: 100 } },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'session.start' || frame.type === 'session.send') {
            const p = (frame.payload ?? {}) as { initialPrompt?: string; prompt?: string; sessionId?: string };
            const txt = p.initialPrompt ?? p.prompt ?? '';
            if (txt) sentSessionPrompts.push(txt);
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  { ok: true, data: { sessionId: p.sessionId ?? 'ses_mock', externalThreadId: 'ext_1' } },
                  { id: frame.id },
                ),
              ),
            );
          }
        });
        ws.on('error', reject);
      });

      const proj = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: {
          hostId: exchanged.data.hostId,
          name: 'GoalRepo',
          repoPath: '/tmp/goal-repo',
          defaultBranch: 'main',
        },
      });
      projectId = proj.data.id;
    });

    afterAll(async () => {
      hostWs?.close();
      await server?.close();
    });

    it('updates task description goal via PATCH /settings, refreshes ledger & watchdog prompt, and expands /handoff to authoritative skill prompt', async () => {
      const created = await apiJson<{ id: string; description: string }>('/api/tasks', {
        method: 'POST',
        body: {
          projectId,
          title: 'Goal & Handoff E2E',
          description: '',
          harness: 'codex',
          model: 'gpt-5.4',
          watchdogEnabled: true,
          autoStart: false,
        },
      });
      expect(created.status).toBe(201);
      const taskId = created.data.id;

      // 1. Update goal via PATCH /api/tasks/:id/settings
      const patchRes = await apiJson<{ ok: true; description: string }>(
        `/api/tasks/${taskId}/settings`,
        {
          method: 'PATCH',
          body: { description: '完成 3 项核心优化并通过全量测试' },
        },
      );
      expect(patchRes.status).toBe(200);
      expect(patchRes.data.description).toBe('完成 3 项核心优化并通过全量测试');

      // Verify ledger was refreshed with the new goal
      expect(writtenLedgers.some((md) => md.includes('完成 3 项核心优化并通过全量测试'))).toBe(true);

      // Verify watchdog automation prompt received the locked goal
      const autos = await apiJson<{ items: Array<{ targetTaskId: string; mode: string; prompt: string }> }>(
        '/api/automations',
      );
      const wd = autos.data.items.find((a) => a.targetTaskId === taskId && a.mode === 'watchdog_task');
      expect(wd).toBeTruthy();
      expect(wd!.prompt).toContain('【锁定任务目标与完成标准】');
      expect(wd!.prompt).toContain('完成 3 项核心优化并通过全量测试');

      // 2. Send `/handoff` skill message -> wire prompt expands authoritative skill, timeline stays concise
      const sendRes = await apiJson<{ sessionId: string }>(`/api/tasks/${taskId}/messages`, {
        method: 'POST',
        body: {
          prompt: '下一阶段聚焦移动端布局回归',
          chips: [{ id: 'skill::handoff', kind: 'skill', label: 'handoff', value: 'handoff' }],
        },
      });
      expect(sendRes.status).toBe(200);
      expect(sentSessionPrompts.length).toBeGreaterThan(0);
      const wireSent = sentSessionPrompts[sentSessionPrompts.length - 1]!;
      expect(wireSent).toContain(AUTHORITATIVE_HANDOFF_SKILL_SOURCE);
      expect(wireSent).toContain('下一阶段聚焦移动端布局回归');
      expect(wireSent).toContain('$TMPDIR');

      const detail = await apiJson<{
        events: Array<{ eventType: string; payload: { role?: string; text?: string } }>;
      }>(`/api/tasks/${taskId}`);
      const userMsg = detail.data.events.find(
        (e) => e.eventType === 'message' && e.payload?.role === 'user',
      );
      expect(userMsg?.payload?.text).toBe('/handoff 下一阶段聚焦移动端布局回归');
    });
  });
});
