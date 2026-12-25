import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';
import {
  CC_AGENT_BUILTIN_FEATURE_TREE,
  matchPathsToFeatureNodeKey,
  selectNextFeatureNodeForScan,
  synthesizeThirdPartyFeatureNodes,
  type ProjectFeatureNodeView,
} from '../src/learning/featureTree.js';

function extractCookie(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const parts = setCookieHeader.split(/,\s*(?=[^;]+=)/);
  for (const part of parts) {
    const first = part.split(';')[0]?.trim();
    if (first?.startsWith(`${name}=`)) return first;
  }
  return null;
}

describe('Feature Tree Entrypoint & 6-Role Multi-Agent Self-Optimization Pipeline', () => {
  it('models 6 domains x 19 vertical CC-AGENT nodes, derives third-party trees, and weights cold zones + real signals over cooldown', () => {
    const domains = new Set(CC_AGENT_BUILTIN_FEATURE_TREE.map((n) => n.domainKey));
    expect(domains.size).toBe(6);
    expect(CC_AGENT_BUILTIN_FEATURE_TREE.length).toBe(19);

    const views: ProjectFeatureNodeView[] = CC_AGENT_BUILTIN_FEATURE_TREE.map((def, i) => ({
      id: `pfn_${i}`,
      projectId: 'prj_cc',
      ...def,
      healthStatus: i === 0 ? 'healthy_cooldown' : i === 1 ? 'needs_attention' : 'unscanned',
      healthScore: 95,
      scanCount: i < 2 ? 1 : 0,
      repairCount: 0,
      consecPatchCount: 0,
      openFindingsCount: i === 1 ? 2 : 0,
      recentErrorSignals: i === 0 ? 0 : i === 2 ? 2 : 0,
      cooldownUntil: i === 0 ? new Date(Date.now() + 12 * 3_600_000).toISOString() : null,
      inCooldown: i === 0,
      lastScannedAt: i < 2 ? new Date(Date.now() - 3_600_000).toISOString() : null,
      lastRunId: null,
      lastSummary: '',
      updatedAt: new Date().toISOString(),
    }));

    // Node 2 is BOTH unscanned (+100) AND has 2 real error signals (+70) -> beats node 1 (scanned + 2 findings) and skips cooling node 0!
    const pick = selectNextFeatureNodeForScan(views);
    expect(pick?.node.nodeKey).toBe(CC_AGENT_BUILTIN_FEATURE_TREE[2]!.nodeKey);
    expect(pick?.reason).toContain('未覆盖冷区优先');
    expect(pick?.reason).toContain('真实报错/纠偏信号');

    // Longest-prefix matching accurately maps paths across web/cloud/host
    expect(
      matchPathsToFeatureNodeKey(views, ['apps/web/src/features/usage/UsageAnalyticsPage.tsx']),
    ).toBe('observability.token-usage-analytics');
    expect(
      matchPathsToFeatureNodeKey(views, ['host/internal/gitops/worktree.go']),
    ).toBe('orchestration.worktree-gitops-deploy');

    // Third-party repo synthesis
    const thirdParty = synthesizeThirdPartyFeatureNodes('billing-platform', [
      'apps/web/src/features/checkout/Cart.tsx',
      'apps/web/src/features/checkout/Summary.tsx',
      'internal/ledger/balance.go',
      'internal/ledger/audit.go',
      'src/features/invoices/pdf.ts',
    ]);
    expect(thirdParty.length).toBeGreaterThanOrEqual(3);
    expect(thirdParty.some((n) => n.defaultTrack === 'ui_review_card')).toBe(true);
    expect(thirdParty.some((n) => n.hostPaths.some((p) => p.startsWith('internal/ledger/')))).toBe(
      true,
    );
  });

  it('executes HEALTHY_NOOP early stop, full 6-role flow with Reviewer rework & 2-round cap, per-role overrides + 429 retry, and A4 disposal', async () => {
    const server: RunningCloudServer = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      sessionSecret: 'test-feature-tree-6role-secret-32!!',
      bootstrapToken: 'test-ft-bootstrap',
      publicOrigin: 'http://localhost:5173',
      enableAutoResidentBootstrap: false,
    });

    let sessionCookie = '';
    let csrfToken = '';
    const apiJson = async <T>(
      pathname: string,
      opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
    ): Promise<{ status: number; data: T; setCookie: string | null }> => {
      const headers: Record<string, string> = { ...(opts.headers ?? {}) };
      if (opts.body !== undefined) headers['content-type'] = 'application/json';
      if (sessionCookie && !headers.authorization) headers.cookie = sessionCookie;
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
    };

    let hostWs: WebSocket | null = null;
    try {
      const startRes = await apiJson<{ userId: string; totpSecret: string }>(
        '/api/auth/bootstrap/start',
        {
          method: 'POST',
          body: { bootstrapToken: 'test-ft-bootstrap', username: 'admin', displayName: 'Admin' },
        },
      );
      const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'test-ft-bootstrap',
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
        body: { labelHint: 'FT-TEST-HOST' },
      });
      const exchanged = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pair.data.code,
          name: 'FT-TEST-HOST',
          os: 'darwin',
          arch: 'arm64',
          version: '0.4.32',
          defaultCloneRoot: '/tmp/repos',
        },
      });
      const hostId = exchanged.data.hostId;
      const deviceToken = exchanged.data.deviceToken;

      let seqCounter = 1;
      let mockBaselineStatus: string = 'fast_forwarded';
      let mockBaselineLocalAhead = 0;
      let mockBaselineRemoteAhead = 2;
      let mockDiffFiles: Array<{
        path: string;
        status: string;
        additions: number;
        deletions: number;
        patch: string;
      }> = [];
      let scriptQueue: Array<{
        status?: 'idle' | 'failed';
        text: string;
        onStart?: (p: { harness?: string; model?: string; permissionLevel?: string }) => void;
        setDiff?: typeof mockDiffFiles;
      }> = [];
      const startedRoleSessions: Array<{
        sessionId: string;
        harness: string;
        model: string;
        permissionLevel: string;
        prompt: string;
      }> = [];
      const capturedCreateSyncRemote: boolean[] = [];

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
                name: 'FT-TEST-HOST',
                os: 'darwin',
                arch: 'arm64',
                version: '0.4.32',
                capabilities: ['git.worktree.verify', 'session.release_lock'],
                clis: [
                  { kind: 'codex', installed: true, credentialPresent: true },
                  { kind: 'claude', installed: true, credentialPresent: true },
                ],
              }),
            ),
          );
        });
        ws.on('error', reject);
        ws.on('message', (raw) => {
          const frame = JSON.parse(raw.toString()) as WSFrame;
          if (frame.type === 'cloud.welcome') {
            resolve();
            return;
          }
          if (frame.type === 'git.worktree.create') {
            const p = (frame.payload ?? {}) as { taskId?: string; syncRemote?: boolean };
            capturedCreateSyncRemote.push(Boolean(p.syncRemote));
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      worktreePath: `/tmp/.cc-worktrees/${p.taskId}`,
                      branchName: `agent/${p.taskId}`,
                      baseBranch: 'main',
                      mode: 'worktree',
                      baselineSyncStatus: mockBaselineStatus,
                      baselineLocalAhead: mockBaselineLocalAhead,
                      baselineRemoteAhead: mockBaselineRemoteAhead,
                      baselineHeadSha: 'abc1234',
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'git.worktree.diff') {
            const totalAdditions = mockDiffFiles.reduce((s, f) => s + f.additions, 0);
            const totalDeletions = mockDiffFiles.reduce((s, f) => s + f.deletions, 0);
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { files: mockDiffFiles, totalAdditions, totalDeletions } },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'git.worktree.verify') {
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { ok: true, exitCode: 0, timedOut: false, durationMs: 25, output: 'ok' } },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'git.worktree.finish') {
            const p = (frame.payload ?? {}) as { action?: string };
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { action: p.action, mergedHead: 'feed9999aaaa' } },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'session.close') {
            ws.send(
              JSON.stringify(
                createWSFrame('session.response', { ok: true, data: { released: true } }, { id: frame.id }),
              ),
            );
            return;
          }
          if (frame.type === 'session.start') {
            const p = (frame.payload ?? {}) as {
              taskId?: string;
              sessionId?: string;
              harness?: string;
              model?: string;
              permissionLevel?: string;
              initialPrompt?: string;
            };
            const sid = p.sessionId ?? `ses_${seqCounter}`;
            startedRoleSessions.push({
              sessionId: sid,
              harness: String(p.harness ?? ''),
              model: String(p.model ?? ''),
              permissionLevel: String(p.permissionLevel ?? ''),
              prompt: String(p.initialPrompt ?? ''),
            });
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  { ok: true, data: { sessionId: sid, externalThreadId: `ext_${sid}` } },
                  { id: frame.id },
                ),
              ),
            );
            const nextStep = scriptQueue.shift();
            if (nextStep) {
              nextStep.onStart?.(p);
              if (nextStep.setDiff) mockDiffFiles = nextStep.setDiff;
              setTimeout(() => {
                if (nextStep.text) {
                  ws.send(
                    JSON.stringify(
                      createWSFrame('host.event', {
                        hostId,
                        taskId: p.taskId,
                        sessionId: sid,
                        seq: seqCounter++,
                        eventType: 'message',
                        payload: { role: 'assistant', text: nextStep.text },
                      }),
                    ),
                  );
                }
                ws.send(
                  JSON.stringify(
                    createWSFrame('host.event', {
                      hostId,
                      taskId: p.taskId,
                      sessionId: sid,
                      seq: seqCounter++,
                      eventType: 'status',
                      payload: { status: nextStep.status ?? 'idle', turn: 'completed' },
                    }),
                  ),
                );
              }, 35);
            }
          }
        });
      });

      const projRes = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: { hostId, name: 'CC-AGENT', repoPath: '/tmp/repos/CC-AGENT', defaultBranch: 'main' },
      });
      expect(projRes.status).toBe(201);
      const projectId = projRes.data.id;

      // Configure per-role overrides (A2): Architect & Reviewer on claude/claude-opus-4-6; primary codex/gpt-5.4 + fallback claude/claude-sonnet-4-6
      const cfgRes = await apiJson<{
        config: {
          pipelineMode: string;
          syncRemoteBeforeRun: boolean;
          roleExecutors: Record<string, { harness: string; model: string } | null>;
        };
      }>(`/api/learnings/projects/${projectId}/optimizer`, {
        method: 'POST',
        body: {
          enabled: true,
          disposalPolicy: 'auto_merge_low_risk',
          uiDisposalPolicy: 'review_card',
          pipelineMode: 'multi_agent_6role',
          syncRemoteBeforeRun: true,
          primaryExecutor: { harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' },
          fallbackExecutors: [
            { harness: 'claude', channelId: null, model: 'claude-sonnet-4-6', effort: 'high' },
          ],
          roleExecutors: {
            architect: { harness: 'claude', channelId: null, model: 'claude-opus-4-6', effort: 'high' },
            reviewer: { harness: 'claude', channelId: null, model: 'claude-opus-4-6', effort: 'high' },
          },
          verifyCommands: ['pnpm protocol:check', 'pnpm typecheck'],
        },
      });
      expect(cfgRes.status).toBe(200);
      expect(cfgRes.data.config.pipelineMode).toBe('multi_agent_6role');
      expect(cfgRes.data.config.roleExecutors.architect?.model).toBe('claude-opus-4-6');
      expect(cfgRes.data.config.roleExecutors.reviewer?.model).toBe('claude-opus-4-6');

      // Verify 6 domains x 19 nodes seeded
      const treeRes = await apiJson<{
        featureTree: {
          summary: { totalDomains: number; totalNodes: number; unscannedNodes: number };
          domains: Array<{ domainKey: string; nodes: Array<{ nodeKey: string; healthStatus: string; inCooldown: boolean }> }>;
        };
      }>(`/api/learnings/projects/${projectId}/feature-tree`);
      expect(treeRes.status).toBe(200);
      expect(treeRes.data.featureTree.summary.totalDomains).toBe(6);
      expect(treeRes.data.featureTree.summary.totalNodes).toBe(19);
      expect(treeRes.data.featureTree.summary.unscannedNodes).toBe(19);

      const waitForRunStatus = async (runId: string, terminal: string[]) => {
        for (let i = 0; i < 80; i++) {
          const r = await apiJson<{
            runs: Array<{
              id: string;
              status: string;
              pipelineStage: string;
              reworkRound: number;
              featureNodeKey: string | null;
              baselineSync?: { status: string; remoteAhead: number } | null;
              changeKind?: string | null;
              stages: Array<{ role: string; status: string; model?: string; verdict?: string }>;
              summary: string;
            }>;
          }>(`/api/learnings/projects/${projectId}/optimizer`);
          const found = r.data.runs.find((x) => x.id === runId);
          if (found && terminal.includes(found.status)) return found;
          await new Promise((res) => setTimeout(res, 60));
        }
        throw new Error(`Timed out waiting for run ${runId}`);
      };

      // ==================== Scenario 1: ① Scanner HEALTHY_NOOP Early Stop (A3) ====================
      mockDiffFiles = [];
      scriptQueue = [
        {
          text:
            '已完成端到端检查，该节点无异常。\n<SCAN_REPORT_JSON>' +
            JSON.stringify({
              verdict: 'HEALTHY_NOOP',
              healthScore: 98,
              summary: '侧栏与移动端 5 槽导航主链路健康，无需改动',
              findings: [],
            }) +
            '</SCAN_REPORT_JSON>',
        },
      ];
      const healthyStart = await apiJson<{ run: { id: string; featureNodeKey: string } }>(
        `/api/learnings/projects/${projectId}/feature-tree/run`,
        { method: 'POST', body: { nodeKey: 'workspace.sidebar-navigation' } },
      );
      expect(healthyStart.status).toBe(201);
      expect(capturedCreateSyncRemote.at(-1)).toBe(true);

      const healthyDone = await waitForRunStatus(healthyStart.data.run.id, ['clean_noop', 'gate_failed']);
      expect(healthyDone.status).toBe('clean_noop');
      expect(healthyDone.pipelineStage).toBe('settled');
      expect(healthyDone.baselineSync?.status).toBe('fast_forwarded');
      expect(healthyDone.stages.find((s) => s.role === 'scanner')?.verdict).toBe('HEALTHY_NOOP');
      expect(healthyDone.stages.find((s) => s.role === 'architect')?.status).toBe('skipped');
      expect(healthyDone.stages.find((s) => s.role === 'evolver')?.verdict).toBe('COOLDOWN_24H');

      // Node must now be in 24h healthy_cooldown!
      const treeAfterHealthy = await apiJson<{
        featureTree: {
          summary: { healthyCooldownNodes: number; coveredNodes: number };
          domains: Array<{ nodes: Array<{ nodeKey: string; healthStatus: string; inCooldown: boolean }> }>;
        };
      }>(`/api/learnings/projects/${projectId}/feature-tree`);
      expect(treeAfterHealthy.data.featureTree.summary.healthyCooldownNodes).toBe(1);
      const sidebarNode = treeAfterHealthy.data.featureTree.domains
        .flatMap((d) => d.nodes)
        .find((n) => n.nodeKey === 'workspace.sidebar-navigation');
      expect(sidebarNode?.healthStatus).toBe('healthy_cooldown');
      expect(sidebarNode?.inCooldown).toBe(true);

      // ==================== Scenario 2: Full 6-Role Flow with Role Overrides, 429 Retry, Reviewer Rework (1/2) & Auto-Merge ====================
      startedRoleSessions.length = 0;
      mockDiffFiles = [];
      scriptQueue = [
        // ① Scanner fails first on codex/gpt-5.4 -> triggers 1-time fallback retry on claude/claude-sonnet-4-6!
        { status: 'failed', text: '' },
        // ① Scanner retry succeeds
        {
          text:
            '<SCAN_REPORT_JSON>' +
            JSON.stringify({
              verdict: 'NEEDS_OPTIMIZATION',
              healthScore: 72,
              summary: 'HostHub 并发重放缺少背压上限',
              findings: [
                {
                  title: 'HostHub 重放队列需要有界保护',
                  severity: 'high',
                  surface: 'cloud',
                  filePaths: ['apps/cloud/src/hosts/hub.ts'],
                  evidence: 'hub.ts replayQueue',
                  description: '高并发事件重放时可能积压',
                },
              ],
            }) +
            '</SCAN_REPORT_JSON>',
        },
        // ② Architect (must run on claude-opus-4-6 per roleExecutors override!)
        {
          text:
            '<PLAN_SPEC_JSON>' +
            JSON.stringify({
              changeKind: 'bug_boundary',
              title: '为 HostHub 重放队列增加有界背压上限',
              rootCause: '缺少最大队列长度限制',
              antiBandAidCheck: '在单一入队入口收敛队列容量，不加外部散装定时器',
              allowedFiles: ['apps/cloud/src/hosts/hub.ts'],
              nonGoals: ['不改动 Web 前端'],
              sevenStateContract: '覆盖高负载背压与断线重连态',
              targetedTests: ['pnpm --filter @cc-agent/cloud exec vitest run test/pg-safe-json-and-hub.test.ts'],
            }) +
            '</PLAN_SPEC_JSON>',
        },
        // ③ Implementer round 0 (produces diff)
        {
          setDiff: [
            {
              path: 'apps/cloud/src/hosts/hub.ts',
              status: 'modified',
              additions: 12,
              deletions: 2,
              patch: '@@ -10,2 +10,5 @@\n+const MAX_QUEUE = 512;',
            },
          ],
          text:
            '<IMPLEMENT_REPORT_JSON>' +
            JSON.stringify({
              summary: '新增 MAX_QUEUE = 512 限制',
              touchedFiles: ['apps/cloud/src/hosts/hub.ts'],
              selfTestNotes: 'typecheck passed',
            }) +
            '</IMPLEMENT_REPORT_JSON>',
        },
        // ④ Reviewer round 0 (must run on claude-opus-4-6!) -> requests REWORK!
        {
          text:
            '<REVIEW_VERDICT_JSON>' +
            JSON.stringify({
              verdict: 'REWORK',
              scopeOk: true,
              antiBandAidOk: true,
              summary: '缺少超限时丢弃最旧事件的单测与边界日志',
              issues: ['请补充队列超限边界日志与回归测试'],
            }) +
            '</REVIEW_VERDICT_JSON>',
        },
        // ③ Implementer rework round 1
        {
          setDiff: [
            {
              path: 'apps/cloud/src/hosts/hub.ts',
              status: 'modified',
              additions: 18,
              deletions: 2,
              patch: '@@ -10,2 +10,8 @@\n+const MAX_QUEUE = 512;\n+// bounded eviction',
            },
          ],
          text:
            '<IMPLEMENT_REPORT_JSON>' +
            JSON.stringify({
              summary: '补齐超限淘汰逻辑与日志',
              touchedFiles: ['apps/cloud/src/hosts/hub.ts'],
              selfTestNotes: 'vitest passed',
            }) +
            '</IMPLEMENT_REPORT_JSON>',
        },
        // ④ Reviewer round 1 -> PASS
        {
          text:
            '<REVIEW_VERDICT_JSON>' +
            JSON.stringify({
              verdict: 'PASS',
              scopeOk: true,
              antiBandAidOk: true,
              summary: '范围清晰、根因收敛扎实，审核通过',
              issues: [],
            }) +
            '</REVIEW_VERDICT_JSON>',
        },
        // ⑤ Tester -> PASS (adds only a test file, keeping production file hash untouched!)
        {
          setDiff: [
            {
              path: 'apps/cloud/src/hosts/hub.ts',
              status: 'modified',
              additions: 18,
              deletions: 2,
              patch: '@@ -10,2 +10,8 @@\n+const MAX_QUEUE = 512;\n+// bounded eviction',
            },
            {
              path: 'apps/cloud/test/pg-safe-json-and-hub.test.ts',
              status: 'modified',
              additions: 15,
              deletions: 0,
              patch: '@@ -1,1 +1,4 @@\n+it("bounds replay queue", () => {});',
            },
          ],
          text:
            '<TEST_VERDICT_JSON>' +
            JSON.stringify({
              verdict: 'PASS',
              summary: '定向单测全部通过',
              executedCommands: ['pnpm --filter @cc-agent/cloud exec vitest run test/pg-safe-json-and-hub.test.ts'],
              addedTests: ['apps/cloud/test/pg-safe-json-and-hub.test.ts'],
              issues: [],
            }) +
            '</TEST_VERDICT_JSON>',
        },
        // ⑥ Evolver -> distills reusable lesson + summary
        {
          text:
            '<EVOLVER_FEEDBACK_JSON>' +
            JSON.stringify({
              nodeHealthScore: 94,
              summary: '已完成 HostHub 重放队列有界背压保护并补齐单测',
              lessonTitle: 'HostHub 重放队列必须设置显式上限与淘汰日志',
              lessonRootCause: '无界队列在高并发断线重连下存在内存增长风险',
              lessonFixSummary: '在单一入队入口强制有界淘汰并记录指标',
              lessonRuleMarkdown: '任何内存重放队列均需设置显式容量上限与淘汰日志。',
              deferredFindings: [],
            }) +
            '</EVOLVER_FEEDBACK_JSON>',
        },
      ];

      const fullRunStart = await apiJson<{ run: { id: string } }>(
        `/api/learnings/projects/${projectId}/feature-tree/run`,
        { method: 'POST', body: { nodeKey: 'hosts.pairing-wss-replay' } },
      );
      expect(fullRunStart.status).toBe(201);

      const fullRunDone = await waitForRunStatus(fullRunStart.data.run.id, [
        'auto_merged',
        'review_ready',
        'gate_failed',
      ]);
      expect(fullRunDone.status).toBe('auto_merged');
      expect(fullRunDone.reworkRound).toBe(1);
      expect(fullRunDone.changeKind).toBe('bug_boundary');
      expect(fullRunDone.stages.every((s) => s.status === 'passed')).toBe(true);
      // Verify role model routing: scanner retry fell back to claude-sonnet-4-6, architect & reviewer used claude-opus-4-6!
      expect(fullRunDone.stages.find((s) => s.role === 'scanner')?.model).toBe('claude-sonnet-4-6');
      expect(fullRunDone.stages.find((s) => s.role === 'architect')?.model).toBe('claude-opus-4-6');
      expect(fullRunDone.stages.find((s) => s.role === 'reviewer')?.model).toBe('claude-opus-4-6');
      expect(fullRunDone.stages.find((s) => s.role === 'implementer')?.model).toBe('gpt-5.4');

      // Verify Evolver distilled proposed project learning rule
      const learningsRes = await apiJson<{ items: Array<{ title: string; status: string }> }>(
        `/api/learnings?projectId=${encodeURIComponent(projectId)}&scope=project`,
      );
      expect(
        learningsRes.data.items.some(
          (l) => l.title.includes('HostHub 重放队列') && l.status === 'proposed',
        ),
      ).toBe(true);

      // ==================== Scenario 3: A4 Architectural Consolidation + Diverged Baseline -> MUST route to review_ready! ====================
      mockBaselineStatus = 'diverged';
      mockBaselineLocalAhead = 2;
      mockBaselineRemoteAhead = 1;
      mockDiffFiles = [];
      scriptQueue = [
        {
          text:
            '<SCAN_REPORT_JSON>' +
            JSON.stringify({
              verdict: 'NEEDS_ARCH_CONSOLIDATION',
              healthScore: 68,
              summary: '多处状态源分散需做架构收敛',
              findings: [{ title: '统一状态源', severity: 'high', surface: 'cloud', filePaths: ['apps/cloud/src/workflows/engine.ts'], evidence: 'engine.ts', description: '状态收敛' }],
            }) +
            '</SCAN_REPORT_JSON>',
        },
        {
          text:
            '<PLAN_SPEC_JSON>' +
            JSON.stringify({
              changeKind: 'arch_consolidation',
              title: '收敛 WorkflowEngine 恢复状态机',
              rootCause: '双状态写入竞争',
              antiBandAidCheck: '删除冗余标志位归并至单一状态迁移函数',
              allowedFiles: ['apps/cloud/src/workflows/engine.ts'],
              nonGoals: [],
              sevenStateContract: '重启恢复态',
              targetedTests: [],
            }) +
            '</PLAN_SPEC_JSON>',
        },
        {
          setDiff: [
            {
              path: 'apps/cloud/src/workflows/engine.ts',
              status: 'modified',
              additions: 10,
              deletions: 14,
              patch: '@@ -1,3 +1,2 @@\n+// consolidated state transition',
            },
          ],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"完成状态归并减法","touchedFiles":["apps/cloud/src/workflows/engine.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>',
        },
        {
          text: '<REVIEW_VERDICT_JSON>{"verdict":"PASS","scopeOk":true,"antiBandAidOk":true,"summary":"减法重构干净","issues":[]}</REVIEW_VERDICT_JSON>',
        },
        {
          text: '<TEST_VERDICT_JSON>{"verdict":"PASS","summary":"通过","executedCommands":[],"addedTests":[],"issues":[]}</TEST_VERDICT_JSON>',
        },
        {
          text: '<EVOLVER_FEEDBACK_JSON>{"nodeHealthScore":90,"summary":"架构收敛完成待人工确认","lessonTitle":null,"deferredFindings":[]}</EVOLVER_FEEDBACK_JSON>',
        },
      ];
      const archStart = await apiJson<{ run: { id: string } }>(
        `/api/learnings/projects/${projectId}/feature-tree/run`,
        { method: 'POST', body: { nodeKey: 'orchestration.goal-plan-workflows' } },
      );
      expect(archStart.status).toBe(201);
      const archDone = await waitForRunStatus(archStart.data.run.id, [
        'review_ready',
        'auto_merged',
        'gate_failed',
      ]);
      expect(archDone.status).toBe('review_ready');
      expect(archDone.changeKind).toBe('arch_consolidation');
      expect(archDone.baselineSync?.status).toBe('diverged');

      // ==================== Scenario 4: Rework Cap (= 2) Honest Abort (A3) ====================
      mockBaselineStatus = 'synced';
      mockBaselineLocalAhead = 0;
      mockBaselineRemoteAhead = 0;
      mockDiffFiles = [];
      scriptQueue = [
        {
          text: '<SCAN_REPORT_JSON>{"verdict":"NEEDS_OPTIMIZATION","healthScore":70,"summary":"需修复","findings":[{"title":"边界缺口","severity":"medium","surface":"cloud","filePaths":["apps/cloud/src/pty/service.ts"],"evidence":"service.ts","description":"边界"}]}</SCAN_REPORT_JSON>',
        },
        {
          text: '<PLAN_SPEC_JSON>{"changeKind":"bug_boundary","title":"PTY 关闭边界","rootCause":"未防重入","antiBandAidCheck":"单入口幂等","allowedFiles":["apps/cloud/src/pty/service.ts"],"nonGoals":[],"sevenStateContract":"关闭态","targetedTests":[]}</PLAN_SPEC_JSON>',
        },
        // Round 0 impl -> Reviewer REWORK (1/2)
        {
          setDiff: [{ path: 'apps/cloud/src/pty/service.ts', status: 'modified', additions: 4, deletions: 0, patch: '+// r0' }],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"r0","touchedFiles":["apps/cloud/src/pty/service.ts"],"selfTestNotes":""}</IMPLEMENT_REPORT_JSON>',
        },
        {
          text: '<REVIEW_VERDICT_JSON>{"verdict":"REWORK","scopeOk":true,"antiBandAidOk":false,"summary":"仍是局部补丁","issues":["不要用布尔锁"]}</REVIEW_VERDICT_JSON>',
        },
        // Round 1 impl -> Reviewer REWORK (2/2)
        {
          setDiff: [{ path: 'apps/cloud/src/pty/service.ts', status: 'modified', additions: 5, deletions: 0, patch: '+// r1' }],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"r1","touchedFiles":["apps/cloud/src/pty/service.ts"],"selfTestNotes":""}</IMPLEMENT_REPORT_JSON>',
        },
        {
          text: '<REVIEW_VERDICT_JSON>{"verdict":"REWORK","scopeOk":true,"antiBandAidOk":false,"summary":"仍有问题","issues":["依然缺少清理"]}</REVIEW_VERDICT_JSON>',
        },
        // Round 2 impl -> Reviewer REWORK -> Cap reached -> gate_failed!
        {
          setDiff: [{ path: 'apps/cloud/src/pty/service.ts', status: 'modified', additions: 6, deletions: 0, patch: '+// r2' }],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"r2","touchedFiles":["apps/cloud/src/pty/service.ts"],"selfTestNotes":""}</IMPLEMENT_REPORT_JSON>',
        },
        {
          text: '<REVIEW_VERDICT_JSON>{"verdict":"REWORK","scopeOk":true,"antiBandAidOk":false,"summary":"第 3 次打回触发返工上限","issues":["终止"]}</REVIEW_VERDICT_JSON>',
        },
      ];
      const capStart = await apiJson<{ run: { id: string } }>(
        `/api/learnings/projects/${projectId}/feature-tree/run`,
        { method: 'POST', body: { nodeKey: 'hosts.pty-explorer-guard' } },
      );
      expect(capStart.status).toBe(201);
      const capDone = await waitForRunStatus(capStart.data.run.id, [
        'gate_failed',
        'auto_merged',
        'review_ready',
      ]);
      expect(capDone.status).toBe('gate_failed');
      expect(capDone.reworkRound).toBe(2);
      expect(capDone.stages.find((s) => s.role === 'reviewer')?.verdict).toBe('REWORK_LIMIT_REACHED');
      expect(capDone.summary).toContain('返工上限');
    } finally {
      hostWs?.close();
      await server.close();
    }
  });
});
