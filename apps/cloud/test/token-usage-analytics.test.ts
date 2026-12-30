import { createWSFrame, type SessionStartCommand, type WSFrame } from '@cc-agent/protocol';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { auditLogs, hostEvents, sessions, tokenUsageLedger } from '../src/db/schema.js';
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

    it('isolates Codex watermarks per threadId (guarding >2^31 pre-existing thread totals) and parses exact Antigravity turnUsage', () => {
      // Codex multi-threadId on same session: thread A starts with total=150_253 (last=54_162), then thread B arrives with 12B historical total (last=466_847)
      const thrA1 = normalizeUsageDelta(
        {
          threadId: 'thr_A',
          tokenUsage: {
            last: { inputTokens: 53_923, cachedInputTokens: 53_799, outputTokens: 239, totalTokens: 54_162 },
            total: { inputTokens: 149_516, cachedInputTokens: 94_952, outputTokens: 737, totalTokens: 150_253 },
          },
        },
        'codex',
        {},
      );
      expect(thrA1!.totalTokens).toBe(54_162);

      const state1: Record<string, unknown> = {
        __codexThreadWatermarks: { [thrA1!.codexThreadKey!]: thrA1!.codexTotalWatermark },
      };

      const thrB1 = normalizeUsageDelta(
        {
          threadId: 'thr_B',
          tokenUsage: {
            last: { inputTokens: 458_438, cachedInputTokens: 450_077, outputTokens: 8_409, reasoningOutputTokens: 7_760, totalTokens: 466_847 },
            total: { inputTokens: 12_064_391_023, cachedInputTokens: 11_950_438_871, outputTokens: 15_445_720, reasoningOutputTokens: 8_607_318, totalTokens: 12_079_836_743 },
          },
        },
        'codex',
        state1,
      );
      // MUST bill ONLY `last` (466_847), NOT `12_079_836_743 - 150_253`!
      expect(thrB1!.totalTokens).toBe(466_847);
      expect(thrB1!.reasoningTokens).toBe(7_760);

      state1.__codexThreadWatermarks = {
        ...(state1.__codexThreadWatermarks as Record<string, unknown>),
        [thrB1!.codexThreadKey!]: thrB1!.codexTotalWatermark,
      };

      // Returning to thr_A diffs cleanly against thr_A's 150_253 watermark
      const thrA2 = normalizeUsageDelta(
        {
          threadId: 'thr_A',
          tokenUsage: {
            last: { inputTokens: 55_024, cachedInputTokens: 53_799, outputTokens: 531, totalTokens: 55_555 },
            total: { inputTokens: 204_540, cachedInputTokens: 148_751, outputTokens: 1_268, totalTokens: 205_808 },
          },
        },
        'codex',
        state1,
      );
      expect(thrA2!.totalTokens).toBe(55_555);

      // Antigravity bare context-window gauge without `_meta.antigravity.turnUsage` must NOT bill fake tokens
      const agyGauge = normalizeUsageDelta(
        { update: { size: 1_048_576, used: 305_399, sessionUpdate: 'usage_update' } },
        'antigravity',
        {},
      );
      expect(agyGauge).toBeNull();

      // Antigravity exact `_meta.antigravity.turnUsage` step 1 & step 2 cumulative diff
      const agy1 = normalizeUsageDelta(
        {
          update: {
            size: 1_048_576,
            used: 313_541,
            sessionUpdate: 'usage_update',
            _meta: {
              antigravity: {
                turnUsage: {
                  inputTokens: 312_733,
                  cachedReadTokens: 0,
                  cachedWriteTokens: 0,
                  outputTokens: 808,
                  thoughtTokens: 404,
                  totalTokens: 313_541,
                },
              },
            },
          },
        },
        'antigravity',
        {},
      );
      expect(agy1!.isEstimated).toBe(false);
      expect(agy1!.uncachedInputTokens).toBe(312_733);
      expect(agy1!.outputTokens).toBe(808);
      expect(agy1!.reasoningTokens).toBe(404);
      expect(agy1!.totalTokens).toBe(313_541);

      const agy2 = normalizeUsageDelta(
        {
          update: {
            size: 1_048_576,
            used: 314_451,
            sessionUpdate: 'usage_update',
            _meta: {
              antigravity: {
                turnUsage: {
                  inputTokens: 315_238,
                  cachedReadTokens: 311_258,
                  cachedWriteTokens: 0,
                  outputTokens: 1_496,
                  thoughtTokens: 912,
                  totalTokens: 627_992,
                },
              },
            },
          },
        },
        'antigravity',
        { __antigravityTurnWatermark: agy1!.antigravityTurnWatermark },
      );
      expect(agy2!.isEstimated).toBe(false);
      expect(agy2!.uncachedInputTokens).toBe(2_505);
      expect(agy2!.cacheReadTokens).toBe(311_258);
      expect(agy2!.outputTokens).toBe(688);
      expect(agy2!.reasoningTokens).toBe(508);
      expect(agy2!.totalTokens).toBe(314_451);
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
                  'channels.factory_subscription',
                ],
                clis: [
                  { kind: 'codex', installed: true },
                  { kind: 'claude', installed: true },
                  { kind: 'droid', installed: true },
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
                  { ok: true, data: frame.type === 'git.worktree.files' ? [] : {} },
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

    it('supports BIGINT ledger rows, coalesces Droid ACP streaming updates, seeds zero-usage channels, and recovers deleted channel names from audit logs', async () => {
      // 1. Create a Factory Subscription Droid channel + an unused BYOK channel
      const droidSubRes = await apiJson<{ id: string }>('/api/model-channels', {
        method: 'POST',
        body: {
          name: 'Droid 订阅账号 1',
          carrierHarness: 'droid',
          wireProtocol: 'factory_subscription',
          baseUrl: 'https://api.factory.ai',
          apiKey: 'fk-test-factory-token-1234',
          models: [{ id: 'deepseek-v4.1-flash-1017', displayName: 'DeepSeek Flash' }],
        },
      });
      expect(droidSubRes.status).toBe(201);
      const droidChannelId = droidSubRes.data.id;

      const unusedChRes = await apiJson<{ id: string }>('/api/model-channels', {
        method: 'POST',
        body: {
          name: 'Zero Usage Hub',
          carrierHarness: 'codex',
          wireProtocol: 'auto',
          baseUrl: 'https://hub.example.com',
          apiKey: 'sk-test-unused-hub-1234',
          models: [{ id: 'gpt-6.2-sol', displayName: 'GPT-6.2' }],
        },
      });
      expect(unusedChRes.status).toBe(201);
      const unusedChannelId = unusedChRes.data.id;

      // 2. Start a Droid task on `Droid 订阅账号 1` and emit 4 rapid streaming ACP `usage_update` frames
      const prevStartsCount = receivedStarts.length;
      const droidTaskRes = await apiJson<{ id: string }>('/api/tasks', {
        method: 'POST',
        body: {
          projectId,
          title: 'Droid Streaming Coalesce Test',
          description: '验证流式 usage_update 聚合',
          mode: 'worktree',
          harness: 'droid',
          channelId: droidChannelId,
          model: 'deepseek-v4.1-flash-1017',
          effort: 'high',
          autoStart: true,
        },
      });
      expect(droidTaskRes.status).toBe(201);
      const droidTaskId = droidTaskRes.data.id;
      for (let i = 0; i < 20 && receivedStarts.length <= prevStartsCount; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(receivedStarts.length).toBeGreaterThan(prevStartsCount);
      const droidSes = receivedStarts[receivedStarts.length - 1]!;
      expect(droidSes.taskId).toBe(droidTaskId);

      for (const used of [21_000, 22_500, 24_200, 26_000]) {
        sendHostEvent(droidTaskId, droidSes.sessionId, 'usage', {
          update: { size: 850_000, used, sessionUpdate: 'usage_update' },
        });
        await new Promise((r) => setTimeout(r, 25));
      }
      sendHostEvent(droidTaskId, droidSes.sessionId, 'status', { status: 'idle', turn: 'completed' });
      await new Promise((r) => setTimeout(r, 150));

      // All 4 streaming chunks MUST coalesce into 1 ledger row totaling 26_000 tokens
      const droidLedgerRows = await server.dbHandle.db
        .select()
        .from(tokenUsageLedger)
        .where(eq(tokenUsageLedger.sessionId, droidSes.sessionId));
      expect(droidLedgerRows).toHaveLength(1);
      expect(droidLedgerRows[0]!.totalTokens).toBe(26_000);
      expect(droidLedgerRows[0]!.billingKind).toBe('subscription');

      // 3. Seed an audit log for a deleted historical channel (`ch_deleted_qwen` -> `qwen`) + a >2^31 BIGINT ledger row
      await server.dbHandle.db.insert(auditLogs).values({
        id: 'aud_del_qwen_1',
        actor: 'owner',
        action: 'model_channel.created',
        targetType: 'model_channel',
        targetId: 'ch_deleted_qwen',
        detailJson: {
          name: 'qwen',
          carrierHarness: 'codex',
          wireProtocol: 'openai_responses',
          origin: 'https://qwen-proxy.example.com',
        },
      });
      await server.dbHandle.db.insert(tokenUsageLedger).values({
        id: 'tul_bigint_qwen_1',
        sourceKey: 'manual:bigint:qwen:1',
        hostId,
        projectId,
        taskId: droidTaskId,
        sessionId: droidSes.sessionId,
        harness: 'codex',
        channelId: 'ch_deleted_qwen',
        billingKind: 'byok_api',
        model: 'qwen3-coder',
        effort: 'high',
        sessionRole: 'primary',
        orchestrationSource: 'manual',
        uncachedInputTokens: 2_500_000_000,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 500_000_000,
        reasoningTokens: 0,
        totalTokens: 3_000_000_000,
        actualCostUsd: 12.5,
        equivalentCostUsd: 12.5,
        isEstimated: false,
        recordedAt: new Date(),
      });

      const res = await apiJson<{
        byChannel: Array<{
          channelId: string;
          channelName: string;
          billingKind: string;
          channelKind?: string;
          isDeleted?: boolean;
          providerHint?: string | null;
          totalTokens: number;
        }>;
      }>('/api/usage/analytics?days=30');
      expect(res.status).toBe(200);

      // Configured Factory Subscription channel present with coalesced 26k tokens
      const droidRow = res.data.byChannel.find((c) => c.channelId === droidChannelId);
      expect(droidRow).toBeTruthy();
      expect(droidRow!.channelName).toBe('Droid 订阅账号 1');
      expect(droidRow!.channelKind).toBe('subscription_channel');
      expect(droidRow!.billingKind).toBe('subscription');
      expect(droidRow!.totalTokens).toBe(26_000);

      // Zero-usage configured BYOK channel is STILL visible (not missing!)
      const unusedRow = res.data.byChannel.find((c) => c.channelId === unusedChannelId);
      expect(unusedRow).toBeTruthy();
      expect(unusedRow!.channelName).toBe('Zero Usage Hub');
      expect(unusedRow!.channelKind).toBe('byok_api');
      expect(unusedRow!.totalTokens).toBe(0);

      // Deleted channel recovered from audit logs (NOT mislabeled `官方订阅 (codex)`) & preserves BIGINT 3B total
      const deletedRow = res.data.byChannel.find((c) => c.channelId === 'ch_deleted_qwen');
      expect(deletedRow).toBeTruthy();
      expect(deletedRow!.channelName).toBe('qwen（已删除）');
      expect(deletedRow!.isDeleted).toBe(true);
      expect(deletedRow!.providerHint).toBe('qwen-proxy.example.com');
      expect(deletedRow!.totalTokens).toBe(3_000_000_000);

      // Native CLI filter (`__sub_codex`) filters accurately instead of returning empty
      const subFilterRes = await apiJson<{
        totals: { totalTokens: number };
        byChannel: Array<{ channelId: string }>;
      }>('/api/usage/analytics?days=30&channelId=__sub_codex');
      expect(subFilterRes.status).toBe(200);
      expect(subFilterRes.data.totals.totalTokens).toBe(113_000);
      expect(subFilterRes.data.byChannel.every((c) => c.channelId === '__sub_codex')).toBe(true);
    });
  });
});
