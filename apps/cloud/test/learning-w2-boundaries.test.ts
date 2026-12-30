import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { auditLogs, learningEpisodes, learningItems, sessions } from '../src/db/schema.js';
import { neutralizeEmbeddedSlashCommands } from '../src/learning/persona.js';
import { distillCorrelatedArcs } from '../src/learning/pipeline.js';
import {
  compileStageAwareAssistantPreamble,
  computeGlobalSlotBudget,
} from '../src/learning/rsiKernel.js';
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

describe('W2 learning boundary neutralization & honest slot budget', () => {
  it('neutralizes half/full-width slash commands and full-width colon variants without mangling paths or URLs', () => {
    expect(
      neutralizeEmbeddedSlashCommands('复核：/handoff 与 ／learn 以及 复核/plan 和 /compact.'),
    ).toBe('复核：／handoff 与 ∕learn 以及 复核／plan 和 ／compact.');
    expect(
      neutralizeEmbeddedSlashCommands(
        '路径 /Users/gordon/githome/CC-AGENT/apps/web/src/App.tsx、/tmp/repo/src/auth.ts、apps/web/src/App.tsx、C:/learn 以及 https://cc.seasun-ai.com/api/health 保持原样',
      ),
    ).toBe(
      '路径 /Users/gordon/githome/CC-AGENT/apps/web/src/App.tsx、/tmp/repo/src/auth.ts、apps/web/src/App.tsx、C:/learn 以及 https://cc.seasun-ai.com/api/health 保持原样',
    );
  });

  it('sanitizes every historical field rendered into novelDossierMarkdown', () => {
    const res = distillCorrelatedArcs(
      [
        {
          arcId: 'ep_w2_novel',
          dedupKey: 'ep_w2_novel',
          sourceKind: 'local_corpus',
          projectId: 'prj_w2',
          projectName: 'proj：/handoff',
          hostId: 'host_w2',
          taskId: 'task_w2',
          sessionId: 'sess_w2',
          harness: 'codex',
          model: 'gpt-5.4',
          scopeHint: 'global',
          categoryHint: 'persona_style',
          clusterKey: 'unclustered-behavioral-signal',
          secondaryClusters: [],
          signalType: 'checkpoint_rewind',
          signalWeight: 5,
          iterationDepth: 2,
          userExcerpt: '复核：/handoff 与 ／learn',
          initialGoal: '复核：/handoff',
          agentAttemptSummary: '',
          interventions: ['复核：/handoff', '请勿触发 ／learn 与 /plan。'],
          resolutionSummary: '',
          correlatedCommits: [{ sha: 'abc12345', subject: 'fix：/handoff ／learn' }],
          touchedFiles: ['docs/／learn', 'src/：/handoff.ts'],
          hadSecret: false,
        },
      ],
      { rawTurnCount: 1, cleanedTurnCount: 1, droppedNoiseCount: 0, secretsRedactedCount: 0 },
    );
    const md = res.novelDossierMarkdown;
    expect(md).not.toMatch(/(?:^|[^\w./\\])\/(?:handoff|learn|plan|compact)\b/);
    expect(md).not.toContain('／learn');
    expect(md).toContain('∕learn');
    expect(md).toContain('／handoff');
    expect(md).toContain('proj：／handoff');
    expect(md).toContain('fix：／handoff ∕learn');
  });

  it('reports real persisted slot tiers instead of clamping overflow with Math.min', () => {
    const mk = (
      id: string,
      category: 'persona_style' | 'expression_defect' | 'defect_guardrail',
      injectionTier: 'turn1_core' | 'domain_triggered',
    ) => ({
      id,
      scope: 'global',
      category,
      kind: 'rule' as const,
      slug: id,
      title: id,
      fixSummary: id,
      contentMarkdown: id,
      status: 'applied',
      injectionTier,
    });
    const items = [
      ...Array.from({ length: 5 }, (_, i) => mk(`p${i}`, 'persona_style', 'turn1_core')),
      ...Array.from({ length: 5 }, (_, i) => mk(`e${i}`, 'expression_defect', 'turn1_core')),
      ...Array.from({ length: 5 }, (_, i) => mk(`g${i}`, 'defect_guardrail', 'turn1_core')),
      mk('g_domain', 'defect_guardrail', 'domain_triggered'),
      {
        id: 'skill1',
        scope: 'global',
        category: 'portable_skill',
        kind: 'skill' as const,
        slug: 'skill1',
        title: 'skill1',
        fixSummary: 'skill1',
        contentMarkdown: 'skill1',
        status: 'applied',
        injectionTier: 'on_demand_skill',
      },
    ];

    const budget = computeGlobalSlotBudget(items);
    expect(budget.turn1CoreUsed).toBe(15);
    expect(budget.byCategory).toEqual({
      personaStyle: 5,
      expressionDefect: 5,
      defectGuardrail: 5,
    });
    expect(budget.domainTriggeredCount).toBe(1);
    expect(budget.onDemandSkillCount).toBe(1);

    const compiled = compileStageAwareAssistantPreamble(items, { projectName: 'Demo' });
    expect(compiled.slotBudget.turn1CoreUsed).toBe(15);
    expect(compiled.slotBudget.byCategory.personaStyle).toBe(5);
  });
});

describe('W2 live service boundaries: distill batch scoping, late idempotency, slot compaction & derived sync retry', () => {
  let server: RunningCloudServer;
  let hostWs: WebSocket | null = null;
  let sessionCookie = '';
  let csrfToken = '';
  let hostId = '';
  let deviceToken = '';
  let ccProjectId = '';

  let mockAgentsMd: string | null = null;
  let failNextAgentsWrite = false;
  let agentsWriteAttempts = 0;
  const writtenLearningFiles: Array<{ scope?: string; relPath: string; content: string }> = [];
  const sentSessionPrompts: Array<{ taskId?: string; sessionId?: string; prompt: string }> = [];

  async function apiJson<T>(
    pathname: string,
    opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; data: T; setCookie: string | null }> {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    if (sessionCookie && !headers.authorization) headers.cookie = sessionCookie;
    if (csrfToken && opts.method && !['GET', 'HEAD'].includes(opts.method) && !headers.authorization) {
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
      sessionSecret: 'test-w2-boundaries-secret-32-chars!',
      bootstrapToken: 'test-w2-boundaries-bootstrap',
      publicOrigin: 'http://localhost:5173',
      enableAutoResidentBootstrap: false,
    });

    const startRes = await apiJson<{ userId: string; totpSecret: string }>(
      '/api/auth/bootstrap/start',
      {
        method: 'POST',
        body: {
          bootstrapToken: 'test-w2-boundaries-bootstrap',
          username: 'gordon',
          displayName: 'Gordon',
        },
      },
    );
    const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
      method: 'POST',
      body: {
        bootstrapToken: 'test-w2-boundaries-bootstrap',
        userId: startRes.data.userId,
        username: 'gordon',
        displayName: 'Gordon',
        totpSecret: startRes.data.totpSecret,
        totpCode: generateTotpCode(startRes.data.totpSecret),
      },
    });
    sessionCookie = extractCookie(comp.setCookie, 'cc_session') ?? '';
    csrfToken = comp.data.csrfToken;

    const pair = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
      method: 'POST',
      body: { labelHint: 'W2-HOST' },
    });
    const exchanged = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
      method: 'POST',
      body: {
        code: pair.data.code,
        name: 'W2-HOST',
        os: 'darwin',
        arch: 'arm64',
        version: '0.4.35',
        defaultCloneRoot: '/Users/gordon/githome',
      },
    });
    hostId = exchanged.data.hostId;
    deviceToken = exchanged.data.deviceToken;

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${server.wsUrl}/ws/host`, {
        headers: { authorization: `Bearer ${deviceToken}` },
      });
      hostWs = ws;
      ws.on('open', () => {
        ws.send(
          JSON.stringify(
            createWSFrame('host.hello', {
              hostId,
              name: 'W2-HOST',
              os: 'darwin',
              arch: 'arm64',
              version: '0.4.35',
              capabilities: [
                'skills.catalog',
                'learning.write',
                'learning.write_global',
                'session.steer',
              ],
              clis: [
                { kind: 'codex', installed: true, credentialPresent: true },
                { kind: 'claude', installed: true, credentialPresent: true },
                { kind: 'droid', installed: true, credentialPresent: true },
              ],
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
          const p = (frame.payload ?? {}) as { repoPath?: string };
          ws.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                {
                  ok: true,
                  data: {
                    worktreePath: p.repoPath || '/Users/gordon/githome/cc-agent',
                    branchName: 'main',
                    baseBranch: 'main',
                    mode: 'main_dir',
                  },
                },
                { id: frame.id },
              ),
            ),
          );
          return;
        }
        if (frame.type === 'git.worktree.read_file') {
          const p = (frame.payload ?? {}) as { relPath?: string };
          if (p.relPath === 'AGENTS.md' && mockAgentsMd !== null) {
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: { path: 'AGENTS.md', exists: true, content: mockAgentsMd },
                  },
                  { id: frame.id },
                ),
              ),
            );
          } else {
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: false, error: `stat ${p.relPath}: no such file or directory` },
                  { id: frame.id },
                ),
              ),
            );
          }
          return;
        }
        if (frame.type === 'git.learning.write') {
          const p = (frame.payload ?? {}) as {
            scope?: string;
            relPath: string;
            content: string;
          };
          writtenLearningFiles.push({ scope: p.scope, relPath: p.relPath, content: p.content });
          if (p.relPath === 'AGENTS.md') {
            agentsWriteAttempts += 1;
            mockAgentsMd = p.content;
            if (failNextAgentsWrite) {
              failNextAgentsWrite = false;
              ws.send(
                JSON.stringify(
                  createWSFrame(
                    'git.response',
                    { ok: false, error: 'sync AGENTS.md targets: write GEMINI.md: EACCES' },
                    { id: frame.id },
                  ),
                ),
              );
              return;
            }
          }
          ws.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                {
                  ok: true,
                  data: {
                    path: `/Users/gordon/githome/CC-AGENT/${p.relPath}`,
                    relPath: p.relPath,
                    size: p.content.length,
                    syncedFiles: p.relPath === 'AGENTS.md' ? ['CLAUDE.md', 'GEMINI.md'] : [],
                  },
                },
                { id: frame.id },
              ),
            ),
          );
          return;
        }
        if (frame.type === 'skills.poll') {
          ws.send(
            JSON.stringify(
              createWSFrame('skills.report', { hostId, items: [] }, { id: frame.id }),
            ),
          );
          return;
        }
        if (
          frame.type === 'session.start' ||
          frame.type === 'session.send' ||
          frame.type === 'session.steer'
        ) {
          const p = (frame.payload ?? {}) as {
            taskId?: string;
            sessionId?: string;
            initialPrompt?: string;
            prompt?: string;
          };
          const prompt = p.initialPrompt ?? p.prompt ?? '';
          if (prompt) {
            sentSessionPrompts.push({ taskId: p.taskId, sessionId: p.sessionId, prompt });
          }
          ws.send(
            JSON.stringify(
              createWSFrame(
                'session.response',
                {
                  ok: true,
                  data: {
                    sessionId: p.sessionId ?? 'ses_w2',
                    externalThreadId: 'ext_w2',
                  },
                },
                { id: frame.id },
              ),
            ),
          );
          return;
        }
      });
      ws.on('error', reject);
    });

    const proj = await apiJson<{ id: string }>('/api/projects', {
      method: 'POST',
      body: {
        hostId,
        name: 'CC-AGENT',
        repoPath: '/Users/gordon/githome/CC-AGENT',
        defaultBranch: 'main',
      },
    });
    ccProjectId = proj.data.id;

    // Seed global foundation (3 persona, 4 expression, 4 guardrail, 5 skills) + resident task.
    const ensured = await apiJson('/api/learnings/resident/ensure', { method: 'POST', body: {} });
    expect(ensured.status).toBe(200);
  });

  afterAll(async () => {
    hostWs?.close();
    await server?.close();
  });

  it('compacts approved global proposals at 4/5/5 and reports real persisted tiers', async () => {
    const createProposed = async (category: string, slug: string) => {
      const res = await apiJson<{ item: { id: string } }>('/api/learnings', {
        method: 'POST',
        body: {
          scope: 'global',
          category,
          kind: 'rule',
          slug,
          title: slug,
          fixSummary: `${slug} summary`,
          contentMarkdown: `# ${slug}\n- rule body`,
          apply: false,
        },
      });
      expect(res.status).toBe(201);
      return res.data.item.id;
    };
    const applyItem = async (id: string) => {
      const res = await apiJson(`/api/learnings/${id}/apply`, { method: 'POST', body: {} });
      expect(res.status).toBe(200);
      return res;
    };

    // Fill the remaining core slots to 4 / 5 / 5.
    await applyItem(await createProposed('persona_style', 'w2-fill-persona'));
    await applyItem(await createProposed('expression_defect', 'w2-fill-expression'));
    await applyItem(await createProposed('defect_guardrail', 'w2-fill-guardrail'));

    const before = await apiJson<{
      slotBudget: {
        turn1CoreUsed: number;
        byCategory: { personaStyle: number; expressionDefect: number; defectGuardrail: number };
        domainTriggeredCount: number;
      };
    }>('/api/learnings/foundation');
    expect(before.data.slotBudget.byCategory).toEqual({
      personaStyle: 4,
      expressionDefect: 5,
      defectGuardrail: 5,
    });
    expect(before.data.slotBudget.turn1CoreUsed).toBe(14);

    // Insert an independent proposed default-core persona rule directly so semantic merge
    // cannot collapse it into an existing slug before approval.
    const overflowId = 'lrn_w2_overflow_persona';
    const now = new Date();
    await server.dbHandle.db.insert(learningItems).values({
      id: overflowId,
      scope: 'global',
      scopeKey: '__global__',
      category: 'persona_style',
      projectId: null,
      hostId: null,
      kind: 'rule',
      status: 'proposed',
      slug: 'w2-overflow-persona',
      title: 'W2 超限个人风格提案',
      targetPath: '.agents/rules/w2-overflow-persona.md',
      problemSummary: '',
      rootCause: '',
      fixSummary: '独立新增超限个人风格需自动降级为领域触发',
      contentMarkdown: '# W2 Overflow\n- demote me',
      confidence: 88,
      hitCount: 1,
      evidenceJson: [],
      injectionTier: 'turn1_core',
      triggerGlobsJson: [],
      appliedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    await applyItem(overflowId);

    const personaRows = await server.dbHandle.db
      .select({ id: learningItems.id, status: learningItems.status, injectionTier: learningItems.injectionTier })
      .from(learningItems)
      .where(
        and(
          eq(learningItems.scopeKey, '__global__'),
          eq(learningItems.category, 'persona_style'),
          eq(learningItems.status, 'applied'),
        ),
      );
    expect(personaRows.filter((r) => r.injectionTier === 'turn1_core')).toHaveLength(4);
    expect(personaRows.filter((r) => r.injectionTier === 'domain_triggered')).toHaveLength(1);

    const after = await apiJson<{
      slotBudget: {
        turn1CoreUsed: number;
        byCategory: { personaStyle: number; expressionDefect: number; defectGuardrail: number };
        domainTriggeredCount: number;
        totalGlobalApplied: number;
      };
    }>('/api/learnings/foundation');
    expect(after.data.slotBudget.byCategory).toEqual({
      personaStyle: 4,
      expressionDefect: 5,
      defectGuardrail: 5,
    });
    expect(after.data.slotBudget.turn1CoreUsed).toBe(14);
    expect(after.data.slotBudget.domainTriggeredCount).toBeGreaterThanOrEqual(1);
    expect(after.data.slotBudget.totalGlobalApplied).toBeGreaterThanOrEqual(19);

    // Legacy/over-cap persisted data must be reported honestly rather than clamped by Math.min.
    await server.dbHandle.db
      .update(learningItems)
      .set({ injectionTier: 'turn1_core' })
      .where(eq(learningItems.id, personaRows.find((r) => r.injectionTier === 'domain_triggered')!.id));
    const legacy = await apiJson<{
      slotBudget: {
        turn1CoreUsed: number;
        byCategory: { personaStyle: number; expressionDefect: number; defectGuardrail: number };
      };
    }>('/api/learnings/foundation');
    expect(legacy.data.slotBudget.byCategory.personaStyle).toBe(5);
    expect(legacy.data.slotBudget.turn1CoreUsed).toBe(15);
  });

  it('scopes distill marks to the active batch, sanitizes historical prompt fields, and treats late marks idempotently', async () => {
    const now = new Date();
    const batchEpisodeRows = Array.from({ length: 5 }, (_, idx) => {
      const id = idx === 0 ? 'epi_w2_batch' : `epi_w2_batch_${idx}`;
      return {
        id,
        dedupKey: `dedup_${id}`,
        scopeHint: 'global',
        categoryHint: 'persona_style',
        sourceKind: 'local_corpus' as const,
        projectId: ccProjectId,
        hostId,
        signalType: 'checkpoint_rewind',
        signalWeight: idx === 0 ? 10 : 6,
        iterationDepth: idx === 0 ? 2 : 1,
        harness: 'codex',
        model: 'gpt-5.4',
        userExcerpt: idx === 0 ? '复核：/handoff 与 ／learn' : `batch episode ${idx}`,
        arcJson:
          idx === 0
            ? {
                projectName: 'proj：/learn 与 ／plan',
                initialGoal: '复核：/handoff 请处理',
                interventions: ['复核：/handoff', '请勿触发 ／learn'],
                resolutionSummary: '收尾 /compact',
                correlatedCommits: [{ sha: 'abc12345', subject: 'fix：/handoff ／learn' }],
                touchedFiles: [
                  'src/：/handoff.ts',
                  'docs/／learn',
                  'apps/web/src/App.tsx',
                  '/Users/gordon/githome/CC-AGENT/apps/web/src/App.tsx',
                ],
                candidateLesson: {
                  strippedRule: '复核：/handoff 教训',
                  boundaryDimension: '边界/learn',
                },
              }
            : {},
        status: 'pending' as const,
        learningItemIdsJson: [],
        createdAt: now,
      };
    });
    await server.dbHandle.db.insert(learningEpisodes).values([
      ...batchEpisodeRows,
      {
        id: 'epi_w2_outside',
        dedupKey: 'dedup_w2_outside',
        scopeHint: 'global',
        categoryHint: 'persona_style',
        sourceKind: 'local_corpus',
        projectId: ccProjectId,
        hostId,
        signalType: 'user_correction',
        signalWeight: 1,
        iterationDepth: 1,
        harness: 'codex',
        model: 'gpt-5.4',
        userExcerpt: 'outside batch episode',
        arcJson: {},
        status: 'pending',
        learningItemIdsJson: [],
        createdAt: now,
      },
    ]);

    const refine = await apiJson<{
      triggered: boolean;
      sessionId?: string;
      candidateCount: number;
    }>('/api/learnings/foundation/refine-ai', {
      method: 'POST',
      body: { batchSize: 5, maxBatches: 1 },
    });
    expect(refine.status).toBe(202);
    expect(refine.data.triggered).toBe(true);
    expect(refine.data.candidateCount).toBe(5);
    const sessionId = refine.data.sessionId!;
    const [sessionRow] = await server.dbHandle.db
      .select({ taskId: sessions.taskId })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    const taskId = sessionRow!.taskId;

    const distillPrompt = sentSessionPrompts.find((p) =>
      p.prompt.includes('[CC-AGENT SELF-EVOLUTION FOUNDATION — AI REFINEMENT (SYSTEM 1)]'),
    )?.prompt;
    expect(distillPrompt).toBeTruthy();
    expect(distillPrompt).toContain('project=proj：／learn 与 ∕plan');
    expect(distillPrompt).toContain('复核：／handoff 请处理');
    expect(distillPrompt).toContain('src/：／handoff.ts');
    expect(distillPrompt).toContain('docs/∕learn');
    expect(distillPrompt).toContain('apps/web/src/App.tsx');
    expect(distillPrompt).toContain('/Users/gordon/githome/CC-AGENT/apps/web/src/App.tsx');
    expect(distillPrompt).toContain('fix：／handoff ∕learn');
    expect(distillPrompt).toContain('边界／learn');
    expect(distillPrompt).not.toContain('project=proj：/learn');
    expect(distillPrompt).not.toContain('复核：/handoff');
    expect(distillPrompt).not.toContain('docs/／learn');
    expect(distillPrompt).not.toContain('边界/learn');

    const mcpHeaders = {
      authorization: `Bearer ${deviceToken}`,
      'x-cc-task-id': taskId,
      'x-cc-session-id': sessionId,
    };
    const mark = async (episodeIds: string[], status: 'distilled' | 'skipped') => {
      const res = await apiJson<{
        result: {
          structuredContent: {
            ok: boolean;
            updatedCount: number;
            idempotent?: boolean;
            ignoredOutOfBatchCount?: number;
          };
        };
      }>('/api/mcp/host', {
        method: 'POST',
        headers: mcpHeaders,
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'consume_learning_episodes',
            arguments: { action: 'mark', episodeIds, status },
          },
        },
      });
      expect(res.status).toBe(200);
      return res.data.result.structuredContent;
    };

    // Request includes an out-of-batch pending episode -> only the batch episode may be updated.
    const firstMark = await mark(['epi_w2_batch', 'epi_w2_outside'], 'skipped');
    expect(firstMark.ok).toBe(true);
    expect(firstMark.updatedCount).toBe(1);
    expect(firstMark.ignoredOutOfBatchCount).toBe(1);
    const [outsideBeforeSettle] = await server.dbHandle.db
      .select({ status: learningEpisodes.status })
      .from(learningEpisodes)
      .where(eq(learningEpisodes.id, 'epi_w2_outside'));
    expect(outsideBeforeSettle?.status).toBe('pending');

    // Settle the distill turn.
    let seq = 9000;
    hostWs!.send(
      JSON.stringify(
        createWSFrame('host.event', {
          hostId,
          taskId,
          sessionId,
          seq: ++seq,
          eventType: 'status',
          payload: { status: 'idle', turn: 'completed' },
        }),
      ),
    );
    await vi.waitFor(async () => {
      const [audit] = await server.dbHandle.db
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.targetId, sessionId),
            eq(auditLogs.action, 'learning.ai_distill_completed'),
          ),
        );
      expect(audit).toBeDefined();
    });

    // Late mark retrying the already processed batch episode with a different status must be a no-op.
    const lateMark = await mark(['epi_w2_batch'], 'distilled');
    expect(lateMark.ok).toBe(true);
    expect(lateMark.updatedCount).toBe(0);
    expect(lateMark.idempotent).toBe(true);
    const [batchAfterLate] = await server.dbHandle.db
      .select({ status: learningEpisodes.status })
      .from(learningEpisodes)
      .where(eq(learningEpisodes.id, 'epi_w2_batch'));
    expect(batchAfterLate?.status).toBe('skipped');
  });

  it('retries a failed derived sync by reconciling AGENTS.md without rewriting converged files', async () => {
    mockAgentsMd = '# Curated Rules\n- Keep me.\n';
    agentsWriteAttempts = 0;
    failNextAgentsWrite = true;
    const fragment = '- **Retry Derived Sync**: fill CLAUDE.md and GEMINI.md after partial failure.';
    const payload = {
      scope: 'project',
      projectId: ccProjectId,
      kind: 'rule',
      slug: 'w2-retry-derived-sync',
      title: 'W2 retry derived sync',
      targetPath: 'AGENTS.md',
      contentMarkdown: fragment,
      apply: true,
    };

    // First attempt writes AGENTS.md then fails while syncing derived files.
    const first = await apiJson<{ error?: string }>('/api/learnings', {
      method: 'POST',
      body: payload,
    });
    expect(first.status).toBe(400);
    expect(agentsWriteAttempts).toBe(1);
    expect(mockAgentsMd).toContain('Retry Derived Sync');

    // Retry: AGENTS.md already contains the fragment, but the repair marker forces derived reconciliation.
    const second = await apiJson<{
      item: { status: string };
      sync: { writtenToHost: boolean; syncedFiles: string[] };
    }>('/api/learnings', { method: 'POST', body: payload });
    expect(second.status).toBe(201);
    expect(second.data.item.status).toBe('applied');
    expect(second.data.sync.writtenToHost).toBe(true);
    expect(agentsWriteAttempts).toBe(2);
    expect(second.data.sync.syncedFiles).toEqual(['CLAUDE.md', 'GEMINI.md']);

    // Third call converges: no additional host writes once the repair marker is cleared.
    const third = await apiJson<{
      item: { status: string };
      sync: { writtenToHost: boolean };
    }>('/api/learnings', { method: 'POST', body: payload });
    expect(third.status).toBe(201);
    expect(third.data.item.status).toBe('applied');
    expect(third.data.sync.writtenToHost).toBe(false);
    expect(agentsWriteAttempts).toBe(2);
    expect(
      writtenLearningFiles.filter((w) => w.relPath === 'AGENTS.md').length,
    ).toBe(2);
  });
});
