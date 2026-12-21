import { createWSFrame, type SessionStartCommand, type WSFrame } from '@cc-agent/protocol';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { hostEvents, sessions, tokenUsageLedger } from '../src/db/schema.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';
import { normalizeUsageDelta, UsageService } from '../src/usage/service.js';

function extractCookie(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const parts = setCookieHeader.split(/,\s*(?=[^;]+=)/);
  for (const part of parts) {
    const first = part.split(';')[0]?.trim();
    if (first?.startsWith(`${name}=`)) return first;
  }
  return null;
}

describe('Multi-Dimensional Token Usage Analytics (Ledger, Dual-Track Cost, Delta Accounting & Backfill)', () => {
  describe('Pure normalizeUsageDelta math', () => {
    it('splits Codex OpenAI subset cachedInputTokens cleanly and diffs multi-step + resumed thread watermarks without double counting', () => {
      // Step 1 on fresh Codex session: input=50_000 (of which 40_000 cached), output=1_000 (of which 400 reasoning), total=51_000
      const step1 = normalizeUsageDelta(
        {
          tokenUsage: {
            last: {
              inputTokens: 50_000,
              cachedInputTokens: 40_000,
              outputTokens: 1_000,
              reasoningOutputTokens: 400,
              totalTokens: 51_000,
            },
            total: {
              inputTokens: 50_000,
              cachedInputTokens: 40_000,
              outputTokens: 1_000,
              reasoningOutputTokens: 400,
              totalTokens: 51_000,
            },
            modelContextWindow: 272_000,
          },
        },
        'codex',
        {},
        { isResumedThread: false },
      );
      expect(step1).not.toBeNull();
      expect(step1!.uncachedInputTokens).toBe(10_000);
      expect(step1!.cacheReadTokens).toBe(40_000);
      expect(step1!.outputTokens).toBe(1_000);
      expect(step1!.reasoningTokens).toBe(400);
      expect(step1!.totalTokens).toBe(51_000);

      // Duplicate tick with identical total must return null (zero double counting)
      const dup = normalizeUsageDelta(
        {
          tokenUsage: {
            last: {
              inputTokens: 50_000,
              cachedInputTokens: 40_000,
              outputTokens: 1_000,
              reasoningOutputTokens: 400,
              totalTokens: 51_000,
            },
            total: {
              inputTokens: 50_000,
              cachedInputTokens: 40_000,
              outputTokens: 1_000,
              reasoningOutputTokens: 400,
              totalTokens: 51_000,
            },
          },
        },
        'codex',
        { __codexTotalWatermark: step1!.codexTotalWatermark },
      );
      expect(dup).toBeNull();

      // Step 2 on same session: cumulative total jumps to input=110_000 (cached=95_000), output=2_200 (reasoning=900)
      const step2 = normalizeUsageDelta(
        {
          tokenUsage: {
            last: {
              inputTokens: 60_000,
              cachedInputTokens: 55_000,
              outputTokens: 1_200,
              reasoningOutputTokens: 500,
              totalTokens: 61_200,
            },
            total: {
              inputTokens: 110_000,
              cachedInputTokens: 95_000,
              outputTokens: 2_200,
              reasoningOutputTokens: 900,
              totalTokens: 112_200,
            },
          },
        },
        'codex',
        { __codexTotalWatermark: step1!.codexTotalWatermark },
      );
      expect(step2!.uncachedInputTokens).toBe(5_000);
      expect(step2!.cacheReadTokens).toBe(55_000);
      expect(step2!.outputTokens).toBe(1_200);
      expect(step2!.reasoningTokens).toBe(500);
      expect(step2!.totalTokens).toBe(61_200);

      // Resumed child session on the same Codex externalThreadId:
      // `total` carries historical 112_200 + new turn 20_500 = 132_700; MUST bill ONLY `last` (20_500)!
      const resumedStep1 = normalizeUsageDelta(
        {
          tokenUsage: {
            last: {
              inputTokens: 20_000,
              cachedInputTokens: 18_000,
              outputTokens: 500,
              reasoningOutputTokens: 100,
              totalTokens: 20_500,
            },
            total: {
              inputTokens: 130_000,
              cachedInputTokens: 113_000,
              outputTokens: 2_700,
              reasoningOutputTokens: 1_000,
              totalTokens: 132_700,
            },
          },
        },
        'codex',
        {},
        { isResumedThread: true },
      );
      expect(resumedStep1!.uncachedInputTokens).toBe(2_000);
      expect(resumedStep1!.cacheReadTokens).toBe(18_000);
      expect(resumedStep1!.outputTokens).toBe(500);
      expect(resumedStep1!.totalTokens).toBe(20_500);
    });

    it('preserves Anthropic additive cache_creation + cache_read + explicit total_cost_usd', () => {
      const claudeTurn = normalizeUsageDelta(
        {
          input_tokens: 1_800,
          cache_creation_input_tokens: 6_400,
          cache_read_input_tokens: 42_000,
          output_tokens: 950,
          total_cost_usd: 0.1425,
        },
        'claude',
        {},
      );
      expect(claudeTurn).not.toBeNull();
      expect(claudeTurn!.uncachedInputTokens).toBe(1_800);
      expect(claudeTurn!.cacheWriteTokens).toBe(6_400);
      expect(claudeTurn!.cacheReadTokens).toBe(42_000);
      expect(claudeTurn!.outputTokens).toBe(950);
      expect(claudeTurn!.totalTokens).toBe(51_150);
      expect(claudeTurn!.explicitCliCostUsd).toBe(0.1425);
    });
  });

  describe('Live Cloud API: multi-harness turns, dual-track pricing, orchestration/role attribution, task breakdown & backfill', () => {
    let server: RunningCloudServer;
    let hostWs: WebSocket | null = null;
    let sessionCookie = '';
    let csrfToken = '';
    let hostId = '';
    let projectId = '';
    let byokChannelId = '';
    let nextHostSeq = 1;
    const receivedStarts: SessionStartCommand[] = [];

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

    function sendHostEvent(
      taskId: string,
      sessionId: string,
      eventType: string,
      payload: Record<string, unknown>,
    ) {
      hostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            seq: nextHostSeq++,
            hostId,
            taskId,
            sessionId,
            eventType,
            ts: new Date().toISOString(),
            payload,
          }),
        ),
      );
    }

    beforeAll(async () => {
      server = await startCloudServer({
        port: 0,
        databaseUrl: 'pglite://memory',
        bootstrapToken: 'test-usage-analytics-bootstrap',
        sessionSecret: 'test-usage-analytics-secret-0123456789ab',
      });

      const startRes = await apiJson<{
        userId: string;
        username: string;
        displayName: string;
        totpSecret: string;
      }>('/api/auth/bootstrap/start', {
        method: 'POST',
        body: { bootstrapToken: 'test-usage-analytics-bootstrap', username: 'owner', displayName: 'Owner' },
      });
      const totpCode = generateTotpCode(startRes.data.totpSecret);
      const completeRes = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'test-usage-analytics-bootstrap',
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
        body: { labelHint: 'USAGE-MAC' },
      });
      const paired = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pairCode.data.code,
          name: 'USAGE-MAC',
          os: 'darwin',
          arch: 'arm64',
          version: '0.4.21',
          defaultCloneRoot: '/tmp/repos',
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
                name: 'USAGE-MAC',
                os: 'darwin',
                arch: 'arm64',
                version: '0.4.21',
                lastSeq: 0,
                capabilities: [
                  'capabilities.inspect',
                  'git.workspace.snapshot',
                  'session.release_lock',
                  'channels.custom',
                  'channels.bridge',
                ],
                clis: [
                  { kind: 'codex', installed: true },
                  { kind: 'claude', installed: true },
                  { kind: 'antigravity', installed: true },
                ],
              }),
            ),
          );
        });
        hostWs!.once('error', reject);
        hostWs!.on('message', (raw) => {
          const frame = JSON.parse(raw.toString()) as WSFrame;
          if (frame.type === 'cloud.welcome') {
            resolve();
            return;
          }
          if (frame.type === 'git.worktree.create') {
            const p = (frame.payload ?? {}) as { branchName?: string };
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      worktreePath: `/tmp/repos/app/.worktrees/${p.branchName ?? 'wt'}`,
                      branchName: p.branchName ?? 'cc/wt',
                      mode: 'worktree',
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'session.start') {
            const p = frame.payload as SessionStartCommand;
            receivedStarts.push(p);
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  { ok: true, data: { sessionId: p.sessionId, externalThreadId: `ext_${receivedStarts.length}` } },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'capabilities.inspect') {
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'capabilities.report',
                  { hostId, worktreePath: '/tmp/repos/app', mcpServers: [], skills: [], plugins: [], ruleFiles: [] },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.id) {
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  frame.type.startsWith('session.') ? 'session.response' : 'git.response',
                  { ok: true, data: {} },
                  { id: frame.id },
                ),
              ),
            );
          }
        });
      });

      const projRes = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: { hostId, name: 'Analytics Repo', repoPath: '/tmp/repos/app', defaultBranch: 'main' },
      });
      projectId = projRes.data.id;

      // Create a BYOK custom channel with explicit $4/1M input & $16/1M output pricing
      const chRes = await apiJson<{ id: string }>('/api/model-channels', {
        method: 'POST',
        body: {
          name: 'OpenRouter Claude',
          carrierHarness: 'claude',
          wireProtocol: 'anthropic_messages',
          baseUrl: 'https://openrouter.ai/api/v1',
          apiKey: 'sk-test-byok-key-1234',
          models: [
            {
              id: 'claude-sonnet-4-5',
              displayName: 'Claude Sonnet 4.5',
              inputPricePer1M: 4,
              outputPricePer1M: 16,
              efforts: ['high'],
              defaultEffort: 'high',
            },
          ],
        },
      });
      expect(chRes.status).toBe(201);
      byokChannelId = chRes.data.id;
    });

    afterAll(async () => {
      hostWs?.close();
      await server.close();
    });

    it('accumulates Codex subscription + Claude BYOK multi-turn + Goal attribution + ACP estimated fallback + custom pricing overrides', async () => {
      // 1. Task A: Goal Mode on Codex native subscription, then switches to Claude BYOK channel (2 turns on Claude)
      const taskARes = await apiJson<{ id: string }>('/api/tasks', {
        method: 'POST',
        body: {
          projectId,
          title: 'Goal Refactor & BYOK Relay',
          description: '完成接口重构',
          mode: 'worktree',
          harness: 'codex',
          model: 'gpt-6.2-sol',
          effort: 'xhigh',
          autoStart: true,
          goal: { enabled: true, objective: '完成全部接口重构并验收' },
        },
      });
      expect(taskARes.status).toBe(201);
      const taskAId = taskARes.data.id;
      const codexSes = receivedStarts[receivedStarts.length - 1]!;

      // Codex emits 2 progressive steps (50k -> 110k cumulative)
      sendHostEvent(taskAId, codexSes.sessionId, 'usage', {
        tokenUsage: {
          last: { inputTokens: 50_000, cachedInputTokens: 40_000, outputTokens: 1_000, reasoningOutputTokens: 300, totalTokens: 51_000 },
          total: { inputTokens: 50_000, cachedInputTokens: 40_000, outputTokens: 1_000, reasoningOutputTokens: 300, totalTokens: 51_000 },
          modelContextWindow: 272_000,
        },
      });
      sendHostEvent(taskAId, codexSes.sessionId, 'usage', {
        tokenUsage: {
          last: { inputTokens: 60_000, cachedInputTokens: 50_000, outputTokens: 2_000, reasoningOutputTokens: 600, totalTokens: 62_000 },
          total: { inputTokens: 110_000, cachedInputTokens: 90_000, outputTokens: 3_000, reasoningOutputTokens: 900, totalTokens: 113_000 },
          modelContextWindow: 272_000,
        },
      });
      sendHostEvent(taskAId, codexSes.sessionId, 'status', { status: 'idle', turn: 'completed' });
      await new Promise((r) => setTimeout(r, 120));

      // Switch Task A to BYOK Claude channel and run TWO turns (verifying multi-turn accumulation, NOT overwrite!)
      const swRes = await apiJson<{ sessionId: string }>(`/api/tasks/${taskAId}/switch-executor`, {
        method: 'POST',
        body: {
          targetHarness: 'claude',
          targetChannelId: byokChannelId,
          targetModel: 'claude-sonnet-4-5',
          targetEffort: 'high',
          executionMode: 'execute',
          followUpPrompt: '第一轮补充测试',
        },
      });
      expect(swRes.status).toBe(200);
      const claudeSesId = swRes.data.sessionId;

      // Claude Turn 1
      sendHostEvent(taskAId, claudeSesId, 'usage', {
        input_tokens: 10_000,
        cache_creation_input_tokens: 5_000,
        cache_read_input_tokens: 80_000,
        output_tokens: 2_000,
      });
      sendHostEvent(taskAId, claudeSesId, 'status', { status: 'idle', turn: 'completed' });
      await new Promise((r) => setTimeout(r, 100));

      // Claude Turn 2 on SAME session
      await apiJson(`/api/tasks/${taskAId}/messages`, {
        method: 'POST',
        body: { prompt: '第二轮优化类型导出' },
      });
      sendHostEvent(taskAId, claudeSesId, 'usage', {
        input_tokens: 4_000,
        cache_creation_input_tokens: 1_000,
        cache_read_input_tokens: 90_000,
        output_tokens: 1_500,
      });
      sendHostEvent(taskAId, claudeSesId, 'status', { status: 'idle', turn: 'completed' });
      await new Promise((r) => setTimeout(r, 120));

      // Verify sessions.tokenUsageJson accumulated BOTH Claude turns (not overwritten by Turn 2!)
      const [claudeSesRow] = await server.dbHandle.db
        .select()
        .from(sessions)
        .where(eq(sessions.id, claudeSesId))
        .limit(1);
      const normTotals = (claudeSesRow?.tokenUsageJson as { __normalizedTotals?: { turns: number; cacheReadTokens: number; outputTokens: number } })?.__normalizedTotals;
      expect(normTotals?.turns).toBe(2);
      expect(normTotals?.cacheReadTokens).toBe(170_000);
      expect(normTotals?.outputTokens).toBe(3_500);

      // 2. Task B: Manual Antigravity session that emits NO raw `usage` event -> triggers estimated fallback (`isEstimated = true`)
      const taskBRes = await apiJson<{ id: string }>('/api/tasks', {
        method: 'POST',
        body: {
          projectId,
          title: 'ACP Estimated Turn',
          description: '请解释这段架构设计并给出优化建议',
          mode: 'worktree',
          harness: 'antigravity',
          model: 'gemini-4-neon',
          effort: 'high',
          autoStart: true,
        },
      });
      expect(taskBRes.status).toBe(201);
      const taskBId = taskBRes.data.id;
      const agySes = receivedStarts[receivedStarts.length - 1]!;
      sendHostEvent(taskBId, agySes.sessionId, 'reasoning', { text: '分析模块耦合边界与数据流向' });
      sendHostEvent(taskBId, agySes.sessionId, 'message', {
        role: 'assistant',
        text: '建议将 Token 账本与查询层解耦为独立服务模块，便于多维聚合与缓存命中率分析。',
      });
      sendHostEvent(taskBId, agySes.sessionId, 'status', { status: 'idle', turn: 'completed' });
      await new Promise((r) => setTimeout(r, 150));

      // 3. Query GET /api/usage/analytics
      const analyticsRes = await apiJson<{
        totals: {
          tasks: number;
          turns: number;
          exactTurns: number;
          estimatedTurns: number;
          uncachedInputTokens: number;
          cacheWriteTokens: number;
          cacheReadTokens: number;
          outputTokens: number;
          reasoningTokens: number;
          totalTokens: number;
          cacheHitRate: number;
          actualCostUsd: number;
          subscriptionEquivalentUsd: number;
        };
        byHarness: Array<{ harness: string; totalTokens: number; cacheReadTokens: number }>;
        byChannel: Array<{ channelId: string; billingKind: string; actualCostUsd: number; subscriptionEquivalentUsd: number }>;
        byModel: Array<{ model: string; effort: string; reasoningTokens: number }>;
        byOrchestration: Array<{ source: string; totalTokens: number }>;
        byRole: Array<{ role: string; totalTokens: number }>;
        topTasks: Array<{ taskId: string; harnesses: string[]; totalTokens: number }>;
        series: Array<{ bucket: string; totalTokens: number }>;
      }>('/api/usage/analytics?days=30');
      expect(analyticsRes.status).toBe(200);
      const a = analyticsRes.data;

      expect(a.totals.tasks).toBe(2);
      expect(a.totals.exactTurns).toBe(4); // 2 Codex steps + 2 Claude turns
      expect(a.totals.estimatedTurns).toBe(1); // 1 Antigravity estimated turn
      expect(a.totals.cacheReadTokens).toBe(90_000 + 170_000);
      expect(a.totals.cacheWriteTokens).toBe(6_000);
      expect(a.totals.reasoningTokens).toBeGreaterThanOrEqual(900);
      expect(a.totals.cacheHitRate).toBeGreaterThan(70);
      // Dual-track separation: BYOK Claude produces actualCostUsd > 0, Codex/Antigravity produce subscriptionEquivalentUsd > 0
      expect(a.totals.actualCostUsd).toBeGreaterThan(0);
      expect(a.totals.subscriptionEquivalentUsd).toBeGreaterThan(0);

      // Harness breakdown includes codex (113k exact), claude (193.5k exact), antigravity (>0 est)
      expect(a.byHarness.find((h) => h.harness === 'codex')?.totalTokens).toBe(113_000);
      expect(a.byHarness.find((h) => h.harness === 'claude')?.totalTokens).toBe(193_500);
      expect(a.byHarness.find((h) => h.harness === 'antigravity')?.totalTokens).toBeGreaterThan(0);

      // Orchestration breakdown distinguishes Goal Mode vs Manual
      expect(a.byOrchestration.find((o) => o.source === 'goal')?.totalTokens).toBe(113_000 + 193_500);
      expect(a.byOrchestration.find((o) => o.source === 'manual')?.totalTokens).toBeGreaterThan(0);
      expect(a.byRole.find((r) => r.role === 'primary')?.totalTokens).toBe(a.totals.totalTokens);

      // Top task shows cross-harness relay (`codex` + `claude`)
      expect(a.topTasks[0]?.taskId).toBe(taskAId);
      expect(a.topTasks[0]?.harnesses).toEqual(expect.arrayContaining(['codex', 'claude']));
      expect(a.series.length).toBeGreaterThanOrEqual(1);

      // 4. In-Thread Task Usage Inspector endpoint: GET /api/usage/tasks/:taskId
      const taskUsageRes = await apiJson<{
        taskId: string;
        totals: { turns: number; totalTokens: number; actualCostUsd: number; subscriptionEquivalentUsd: number };
        byHarness: Array<{ harness: string; totalTokens: number; sharePercent: number }>;
        turns: Array<{ turnIndex: number; harness: string; totalTokens: number }>;
      }>(`/api/usage/tasks/${taskAId}`);
      expect(taskUsageRes.status).toBe(200);
      expect(taskUsageRes.data.totals.turns).toBe(4);
      expect(taskUsageRes.data.totals.totalTokens).toBe(306_500);
      expect(taskUsageRes.data.byHarness).toHaveLength(2);
      expect(taskUsageRes.data.turns).toHaveLength(4);

      // 5. Custom pricing override immediately recalculates historical analytics
      const beforeSubEquiv = a.totals.subscriptionEquivalentUsd;
      const putPricing = await apiJson<{ ok: true; item: { id: string } }>('/api/usage/pricing', {
        method: 'PUT',
        body: {
          modelPattern: 'gpt-6.2-sol',
          displayName: 'Custom GPT-6.2 Sol',
          inputPricePer1M: 20,
          cacheWritePricePer1M: 20,
          cacheReadPricePer1M: 2,
          outputPricePer1M: 80,
        },
      });
      expect(putPricing.status).toBe(200);

      const analyticsAfterOverride = await apiJson<{ totals: { subscriptionEquivalentUsd: number } }>(
        '/api/usage/analytics?days=30',
      );
      expect(analyticsAfterOverride.data.totals.subscriptionEquivalentUsd).toBeGreaterThan(beforeSubEquiv * 3);

      // Cleanup override restores default pricing
      await apiJson(`/api/usage/pricing/${putPricing.data.item.id}`, { method: 'DELETE' });

      // 6. Idempotent historical backfill must NOT duplicate existing ledger rows
      const ledgerBefore = await server.dbHandle.db.select().from(tokenUsageLedger);
      const usageSvc = new UsageService(server.dbHandle.db);
      const bf = await usageSvc.backfillHistoricalUsage();
      expect(bf.backfilledEvents).toBe(0);
      expect(bf.backfilledSessions).toBe(0);
      const ledgerAfter = await server.dbHandle.db.select().from(tokenUsageLedger);
      expect(ledgerAfter).toHaveLength(ledgerBefore.length);
      expect((await server.dbHandle.db.select().from(hostEvents).where(eq(hostEvents.eventType, 'usage'))).length).toBeGreaterThanOrEqual(4);
    });
  });
});
