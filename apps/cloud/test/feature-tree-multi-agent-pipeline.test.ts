import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';
import {
  CC_AGENT_BUILTIN_ALL_FEATURE_NODES,
  CC_AGENT_BUILTIN_FEATURE_TREE,
  CC_AGENT_BUILTIN_L3_ATOMIC_SLICES,
  buildSiblingMicroSpecSummaries,
  isForbiddenPerSliceSlowE2eCommand,
  isNonFrontendFeatureSlice,
  mapFeatureNodeToAuditDimensionSlug,
  matchPathsToFeatureNodeKey,
  selectNextFeatureNodeForScan,
  synthesizeThirdPartyFeatureNodes,
  type ProjectFeatureNodeView,
} from '../src/learning/featureTree.js';
import {
  MAX_PLAN_ALLOWED_PROD_FILES,
  buildImplementerRolePrompt,
  buildReviewerRolePrompt,
  buildScannerRolePrompt,
  buildTesterRolePrompt,
  extractDiagnosticFailureExcerpt,
  findOutOfScopeTouchedFiles,
  isOutOfScopeReviewDemand,
  parseEvolverFeedbackFromText,
  parseMicroSpecBatchFromText,
  parsePlanSpecFromText,
  parseReviewVerdictFromText,
  parseScanReportFromText,
  stripMultiAgentTags,
} from '../src/learning/multiAgentPipeline.js';
import {
  canonicalProjectRepoKey,
  sanitizeRoleExecutorsMap,
} from '../src/learning/projectOptimizer.js';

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

    const cooling = views[0]!;
    const backedOff = { ...views[1]!, consecFailCount: 1, cooldownUntil: cooling.cooldownUntil };
    const pending = new Set([views[2]!.nodeKey]);
    const blocked = [backedOff, views[2]!, { ...backedOff, consecFailCount: 2 }];
    expect(selectNextFeatureNodeForScan(blocked, { pendingReviewNodeKeys: pending })).toBeNull();
    expect(selectNextFeatureNodeForScan([cooling], {
      pendingReviewNodeKeys: new Set([cooling.nodeKey]),
    })).toBeNull();
    expect(selectNextFeatureNodeForScan([...blocked, cooling], {
      allowCooldownFallback: true, pendingReviewNodeKeys: pending,
    })?.node).toBe(cooling);
    expect(selectNextFeatureNodeForScan([cooling], { allowCooldownFallback: false })).toBeNull();

    // Longest-prefix matching accurately maps paths across web/cloud/host
    expect(
      matchPathsToFeatureNodeKey(views, ['apps/web/src/features/usage/UsageAnalyticsPage.tsx']),
    ).toBe('observability.token-usage-analytics');
    expect(
      matchPathsToFeatureNodeKey(views, ['host/internal/gitops/worktree.go']),
    ).toBe('orchestration.worktree-gitops-deploy');
    expect(
      matchPathsToFeatureNodeKey(views, ['apps/web/src/features/workbench/ConversationTimeline.tsx']),
    ).toBe('workspace.streaming-timeline-cards');

    // Every builtin webPaths entry (both 19 L2 modules and 48 L3 slices = 67 nodes) must be valid
    expect(CC_AGENT_BUILTIN_L3_ATOMIC_SLICES.length).toBe(48);
    expect(CC_AGENT_BUILTIN_ALL_FEATURE_NODES.length).toBe(67);
    const l2KeySet = new Set(CC_AGENT_BUILTIN_FEATURE_TREE.map((n) => n.nodeKey));
    for (const def of CC_AGENT_BUILTIN_ALL_FEATURE_NODES) {
      for (const wp of def.webPaths) {
        expect(
          wp.endsWith('/') || /\.(?:tsx?|css|js)$/.test(wp),
          `Invalid bare webPath without extension on ${def.nodeKey}: ${wp}`,
        ).toBe(true);
      }
      if (def.depth === 3) {
        expect(l2KeySet.has(def.parentNodeKey ?? '')).toBe(true);
        expect(def.microSpec).toBeTruthy();
        expect(def.microSpec!.cardId).toMatch(/^S-\d+\.\d+\.\d+$/);
        expect(def.microSpec!.sevenStateMatrix.empty.length).toBeGreaterThan(4);
        expect(def.microSpec!.sevenStateMatrix.errorRecoverable.length).toBeGreaterThan(4);
        expect(def.microSpec!.zeroStubControls.length).toBeGreaterThan(0);
        for (const cmd of def.microSpec!.tier1VerifyCommands) {
          expect(isForbiddenPerSliceSlowE2eCommand(cmd), `Forbidden E2E cmd in ${def.nodeKey}: ${cmd}`).toBe(false);
        }
      }
    }

    // L3 specificity routing prefers L3 atomic slices over L2 parents when both exist
    const allViews: ProjectFeatureNodeView[] = CC_AGENT_BUILTIN_ALL_FEATURE_NODES.map((def, i) => ({
      id: `pfn_all_${i}`,
      projectId: 'prj_cc',
      ...def,
      healthStatus: 'unscanned',
      healthScore: 100,
      scanCount: 0,
      repairCount: 0,
      consecPatchCount: 0,
      openFindingsCount: 0,
      recentErrorSignals: 0,
      cooldownUntil: null,
      inCooldown: false,
      lastScannedAt: null,
      lastRunId: null,
      lastSummary: '',
      updatedAt: new Date().toISOString(),
    }));
    expect(
      matchPathsToFeatureNodeKey(allViews, ['apps/web/src/features/approvals/ApprovalSheet.tsx']),
    ).toBe('workspace.streaming-timeline-cards.approval-rpc-receipts');
    expect(
      matchPathsToFeatureNodeKey(allViews, ['host/internal/guard/command_guard.go']),
    ).toBe('hosts.pty-explorer-guard.power-ansi-guard');

    // Module-level L3 selection picks only L3 leaves under that parentNodeKey
    const modPick = selectNextFeatureNodeForScan(allViews, {
      parentNodeKey: 'workspace.streaming-timeline-cards',
    });
    expect(modPick?.node.depth).toBe(3);
    expect(modPick?.node.parentNodeKey).toBe('workspace.streaming-timeline-cards');

    // parseMicroSpecBatchFromText strips forbidden slow Playwright/browser E2E commands deterministically
    const parsedBatch = parseMicroSpecBatchFromText(
      `<MICRO_SPEC_BATCH_JSON>{"cards":[{"cardId":"S-1.1.1","sliceNodeKey":"foo.bar.slice1","title":"Checkout","surfaceKind":"fullstack_ui","scenarios":["Pay"],"nonGoals":["No admin"],"thresholdsAndErrors":["503 retry"],"tier1VerifyCommands":["pnpm vitest run checkout.test.ts","pnpm playwright test e2e/full.spec.ts","npx cypress run"]}]}</MICRO_SPEC_BATCH_JSON>`,
      'foo.bar',
      'fullstack_ui',
    );
    expect(parsedBatch.length).toBe(1);
    expect(parsedBatch[0]!.tier1VerifyCommands).toEqual(['pnpm vitest run checkout.test.ts']);

    // Frontend plans automatically allow shared theme CSS companions while blocking unrelated prod files
    expect(
      findOutOfScopeTouchedFiles(
        [
          'apps/web/src/features/approvals/ApprovalSheet.tsx',
          'apps/web/src/styles/theme.css',
          'apps/web/src/features/approvals/ApprovalSheet.test.tsx',
          'apps/cloud/src/auth/routes.ts',
        ],
        ['apps/web/src/features/approvals/'],
        (p) => p.endsWith('.test.tsx') || p.endsWith('.test.ts'),
      ),
    ).toEqual(['apps/cloud/src/auth/routes.ts']);

    // Third-party repo 3-level synthesis + baseline 7-State Micro-Spec Cards
    const thirdParty = synthesizeThirdPartyFeatureNodes('billing-platform', [
      'apps/web/src/features/checkout/Cart.tsx',
      'apps/web/src/features/checkout/Summary.tsx',
      'apps/web/src/features/checkout/PaymentForm.tsx',
      'apps/web/src/features/checkout/CouponModal.tsx',
      'internal/ledger/balance.go',
      'internal/ledger/audit.go',
      'internal/ledger/reconcile.go',
      'internal/ledger/lock.go',
      'src/features/invoices/pdf.ts',
    ]);
    expect(thirdParty.length).toBeGreaterThanOrEqual(5);
    expect(thirdParty.some((n) => n.defaultTrack === 'ui_review_card')).toBe(true);
    expect(thirdParty.some((n) => n.hostPaths.some((p) => p.startsWith('internal/ledger/')))).toBe(
      true,
    );
    expect(thirdParty.some((n) => n.depth === 3 && Boolean(n.parentNodeKey) && Boolean(n.microSpec))).toBe(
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
      let verifyRpcCallCount = 0;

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
                lastSeq: 0,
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
            verifyRpcCallCount++;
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
                  { ok: true, data: { action: p.action, mergedHead: 'feed9999aaaa', cleaned: true } },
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

      // Verify 6 domains x 19 L2 modules x 48 L3 atomic slices (+ 48 Micro-Spec Cards) seeded
      const treeRes = await apiJson<{
        featureTree: {
          summary: {
            totalDomains: number;
            totalModules: number;
            totalNodes: number;
            unscannedNodes: number;
            totalMicroSpecs: number;
            verifiedMicroSpecs: number;
          };
          domains: Array<{
            domainKey: string;
            nodes: Array<{
              nodeKey: string;
              healthStatus: string;
              inCooldown: boolean;
              children?: Array<{ nodeKey: string; healthStatus: string; inCooldown: boolean }>;
              microSpecBatch?: Array<{ cardId: string; sliceNodeKey: string }>;
            }>;
          }>;
        };
      }>(`/api/learnings/projects/${projectId}/feature-tree`);
      expect(treeRes.status).toBe(200);
      expect(treeRes.data.featureTree.summary.totalDomains).toBe(6);
      expect(treeRes.data.featureTree.summary.totalModules).toBe(19);
      expect(treeRes.data.featureTree.summary.totalNodes).toBe(48);
      expect(treeRes.data.featureTree.summary.unscannedNodes).toBe(48);
      expect(treeRes.data.featureTree.summary.totalMicroSpecs).toBe(48);
      const timelineMod = treeRes.data.featureTree.domains
        .flatMap((d) => d.nodes)
        .find((n) => n.nodeKey === 'workspace.streaming-timeline-cards');
      expect(timelineMod?.children?.length).toBe(3);
      expect(timelineMod?.microSpecBatch?.map((c) => c.cardId)).toEqual(['S-1.3.1', 'S-1.3.2', 'S-1.3.3']);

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

      // Selecting L2 module `workspace.sidebar-navigation` auto-routes to its highest-priority L3 slice (`v6-hierarchy-tasks`)
      // and injects both active Micro-Spec Card (S-1.1.1) and sibling batch guardrails (S-1.1.2 / S-1.1.3)!
      expect(healthyStart.data.run.featureNodeKey).toBe('workspace.sidebar-navigation.v6-hierarchy-tasks');
      expect(startedRoleSessions.at(-1)?.prompt).toContain('S-1.1.1');
      expect(startedRoleSessions.at(-1)?.prompt).toContain('S-1.1.3');

      // L3 slice must now be in 24h healthy_cooldown & counted as verified micro-spec, rolled up to L2!
      const treeAfterHealthy = await apiJson<{
        featureTree: {
          summary: { healthyCooldownNodes: number; coveredNodes: number; verifiedMicroSpecs: number };
          domains: Array<{
            nodes: Array<{
              nodeKey: string;
              healthStatus: string;
              inCooldown: boolean;
              coveredLeaves?: number;
              totalLeaves?: number;
              children?: Array<{ nodeKey: string; healthStatus: string; inCooldown: boolean }>;
            }>;
          }>;
        };
      }>(`/api/learnings/projects/${projectId}/feature-tree`);
      expect(treeAfterHealthy.data.featureTree.summary.healthyCooldownNodes).toBe(1);
      expect(treeAfterHealthy.data.featureTree.summary.verifiedMicroSpecs).toBe(1);
      const sidebarNode = treeAfterHealthy.data.featureTree.domains
        .flatMap((d) => d.nodes)
        .find((n) => n.nodeKey === 'workspace.sidebar-navigation');
      expect(sidebarNode?.coveredLeaves).toBe(1);
      expect(sidebarNode?.totalLeaves).toBe(3);
      const sidebarLeaf1 = sidebarNode?.children?.find(
        (c) => c.nodeKey === 'workspace.sidebar-navigation.v6-hierarchy-tasks',
      );
      expect(sidebarLeaf1?.healthStatus).toBe('healthy_cooldown');
      expect(sidebarLeaf1?.inCooldown).toBe(true);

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
      // All isolated-worktree 6-role sessions must use auto_in_worktree so Antigravity ACP never aborts read-only searches
      expect(startedRoleSessions.length).toBeGreaterThanOrEqual(8);
      expect(startedRoleSessions.every((s) => s.permissionLevel === 'auto_in_worktree')).toBe(true);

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

      // ==================== Scenario 5a: 0-Byte Empty Scanner Output Retries & NEVER Falsely Marks HEALTHY_NOOP ====================
      mockDiffFiles = [];
      scriptQueue = [
        // Both initial attempt and fallback retry emit 0-byte empty idle turns -> MUST abort gate_failed, NOT healthy_cooldown!
        { status: 'idle', text: '' },
        { status: 'idle', text: '' },
      ];
      const emptyScanStart = await apiJson<{ run: { id: string } }>(
        `/api/learnings/projects/${projectId}/feature-tree/run`,
        { method: 'POST', body: { nodeKey: 'harnesses.codex-claude-adapters' } },
      );
      expect(emptyScanStart.status).toBe(201);
      const emptyScanDone = await waitForRunStatus(emptyScanStart.data.run.id, [
        'gate_failed',
        'clean_noop',
      ]);
      expect(emptyScanDone.status).toBe('gate_failed');
      expect(emptyScanDone.stages.find((s) => s.role === 'scanner')?.verdict).toBe('EMPTY_SCAN_OUTPUT');
      const treeAfterEmpty = await apiJson<{
        featureTree: { domains: Array<{ nodes: Array<{ nodeKey: string; healthStatus: string }> }> };
      }>(`/api/learnings/projects/${projectId}/feature-tree`);
      const codexNode = treeAfterEmpty.data.featureTree.domains
        .flatMap((d) => d.nodes)
        .find((n) => n.nodeKey === 'harnesses.codex-claude-adapters');
      expect(codexNode?.healthStatus).not.toBe('healthy_cooldown');

      // ==================== Scenario 5b: Cloud Immutability Guard Catches ④ Reviewer File Mutation ====================
      mockDiffFiles = [];
      scriptQueue = [
        {
          text: '<SCAN_REPORT_JSON>{"verdict":"NEEDS_OPTIMIZATION","healthScore":72,"summary":"需修","findings":[{"title":"边界","severity":"medium","surface":"cloud","filePaths":["apps/cloud/src/models/service.ts"],"evidence":"service.ts","description":"边界"}]}</SCAN_REPORT_JSON>',
        },
        {
          text: '<PLAN_SPEC_JSON>{"changeKind":"bug_boundary","title":"模型目录边界","rootCause":"空值","antiBandAidCheck":"单入口收敛","allowedFiles":["apps/cloud/src/models/service.ts"],"nonGoals":[],"sevenStateContract":"空态","targetedTests":[]}</PLAN_SPEC_JSON>',
        },
        {
          setDiff: [{ path: 'apps/cloud/src/models/service.ts', status: 'modified', additions: 5, deletions: 0, patch: '+// impl edit' }],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"impl","touchedFiles":["apps/cloud/src/models/service.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>',
        },
        // ④ Reviewer illegally mutates production file -> Cloud hash guard MUST abort with REVIEWER_MUTATED_WORKTREE!
        {
          setDiff: [{ path: 'apps/cloud/src/models/service.ts', status: 'modified', additions: 9, deletions: 0, patch: '+// impl edit\n+// illegal reviewer edit' }],
          text: '<REVIEW_VERDICT_JSON>{"verdict":"PASS","scopeOk":true,"antiBandAidOk":true,"summary":"ok","issues":[]}</REVIEW_VERDICT_JSON>',
        },
      ];
      const revMutStart = await apiJson<{ run: { id: string } }>(
        `/api/learnings/projects/${projectId}/feature-tree/run`,
        { method: 'POST', body: { nodeKey: 'harnesses.acp-droid-dsh' } },
      );
      expect(revMutStart.status).toBe(201);
      const revMutDone = await waitForRunStatus(revMutStart.data.run.id, ['gate_failed', 'auto_merged', 'review_ready']);
      expect(revMutDone.status).toBe('gate_failed');
      expect(revMutDone.stages.find((s) => s.role === 'reviewer')?.verdict).toBe('REVIEWER_MUTATED_WORKTREE');

      // ==================== Scenario 6: Node-Scoped Finding Claim (P1) + Production-Scoped Gate 3 & Tester Rework Fast-Path (P2) ====================
      const canonicalRepo = canonicalProjectRepoKey({
        id: projectId,
        name: 'CC-AGENT',
        repoPath: '/tmp/repos/CC-AGENT',
      });
      await server.dbHandle.executeRaw(
        `INSERT INTO project_optimization_findings (id, project_id, canonical_repo_key, fingerprint, audit_dimension, feature_node_key, surface, disposal_track, severity, title, description, evidence, file_paths_json, status, attempt_count, created_at, updated_at)
         VALUES
           ('pof_other_dom5', '${projectId}', '${canonicalRepo}', 'fp_dom5_auto', 'web-visible-ui-ux', NULL, 'ui_ux', 'ui_review_card', 'high', '定时任务列表缺内联编辑', '域5问题', 'AutomationsUsagePage', '["apps/web/src/features/automations/AutomationsUsagePage.tsx"]', 'open', 0, NOW() - INTERVAL '2 hours', NOW() - INTERVAL '2 hours'),
           ('pof_target_dom1', '${projectId}', '${canonicalRepo}', 'fp_dom1_timeline', 'web-visible-ui-ux', NULL, 'ui_ux', 'ui_review_card', 'high', '审批卡远端冲突收敛缺陷', '域1问题', 'StructuredCards', '["apps/web/src/features/workbench/timeline/StructuredCards.tsx"]', 'open', 0, NOW() - INTERVAL '1 hour', NOW() - INTERVAL '1 hour');`,
      );
      mockDiffFiles = [];
      const verifyBeforeScenario6 = verifyRpcCallCount;
      scriptQueue = [
        {
          text: '<SCAN_REPORT_JSON>{"verdict":"NEEDS_OPTIMIZATION","healthScore":74,"summary":"定位审批卡冲突收敛缺陷","findings":[{"title":"审批卡远端冲突收敛缺陷","severity":"high","surface":"ui_ux","filePaths":["apps/web/src/features/workbench/timeline/StructuredCards.tsx"],"evidence":"StructuredCards.tsx","description":"修复冲突回执"}]}</SCAN_REPORT_JSON>',
        },
        {
          text: '<PLAN_SPEC_JSON>{"changeKind":"ui_ux","title":"修复审批卡远端冲突收敛","rootCause":"缺少冲突收敛状态","antiBandAidCheck":"单一状态源","allowedFiles":["apps/web/src/features/workbench/timeline/StructuredCards.tsx"],"nonGoals":[],"sevenStateContract":"错误态收敛","targetedTests":[]}</PLAN_SPEC_JSON>',
        },
        {
          setDiff: [{ path: 'apps/web/src/features/workbench/timeline/StructuredCards.tsx', status: 'modified', additions: 300, deletions: 10, patch: '+// prod fix r0' }],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"r0","touchedFiles":["apps/web/src/features/workbench/timeline/StructuredCards.tsx"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>',
        },
        {
          text: '<REVIEW_VERDICT_JSON>{"verdict":"PASS","scopeOk":true,"antiBandAidOk":true,"summary":"r0 pass","issues":[]}</REVIEW_VERDICT_JSON>',
        },
        // ⑤ Tester requests REWORK -> MUST fast-path without burning Gate 4 verify RPCs!
        {
          text: '<TEST_VERDICT_JSON>{"verdict":"REWORK","summary":"复现 useEffect 闭包缺陷","executedCommands":["vitest"],"addedTests":[],"issues":["StructuredCards.tsx useEffect 漏依赖"]}</TEST_VERDICT_JSON>',
        },
        // Round 1 Implementer + Reviewer + Tester PASS with +300 prod lines and +750 test lines (total net 1040 > 800, prod net 290 <= 800 -> Gate 3 PASS!)
        {
          setDiff: [{ path: 'apps/web/src/features/workbench/timeline/StructuredCards.tsx', status: 'modified', additions: 300, deletions: 10, patch: '+// prod fix r1' }],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"r1 fixed useEffect","touchedFiles":["apps/web/src/features/workbench/timeline/StructuredCards.tsx"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>',
        },
        {
          text: '<REVIEW_VERDICT_JSON>{"verdict":"PASS","scopeOk":true,"antiBandAidOk":true,"summary":"r1 pass","issues":[]}</REVIEW_VERDICT_JSON>',
        },
        {
          setDiff: [
            { path: 'apps/web/src/features/workbench/timeline/StructuredCards.tsx', status: 'modified', additions: 300, deletions: 10, patch: '+// prod fix r1' },
            { path: 'apps/web/src/features/workbench/timeline/historyPagination.test.tsx', status: 'modified', additions: 750, deletions: 0, patch: '+// thorough regression tests' },
          ],
          text: '<TEST_VERDICT_JSON>{"verdict":"PASS","summary":"全绿","executedCommands":["vitest"],"addedTests":["apps/web/src/features/workbench/timeline/historyPagination.test.tsx"],"issues":[]}</TEST_VERDICT_JSON>',
        },
        {
          text: '<EVOLVER_FEEDBACK_JSON>{"nodeHealthScore":93,"summary":"已完成审批卡冲突收敛与回归测试","lessonTitle":null,"deferredFindings":[]}</EVOLVER_FEEDBACK_JSON>',
        },
      ];
      const scopedStart = await apiJson<{ run: { id: string; featureNodeKey: string; microSpecCard?: { cardId: string } | null } }>(
        `/api/learnings/projects/${projectId}/feature-tree/run`,
        { method: 'POST', body: { nodeKey: 'workspace.streaming-timeline-cards' } },
      );
      expect(scopedStart.status).toBe(201);
      expect(scopedStart.data.run.featureNodeKey).toBe('workspace.streaming-timeline-cards.approval-rpc-receipts');
      expect(scopedStart.data.run.microSpecCard?.cardId).toBe('S-1.3.2');
      const scopedDone = await waitForRunStatus(scopedStart.data.run.id, ['review_ready', 'auto_merged', 'gate_failed']);
      expect(scopedDone.status).toBe('review_ready');
      expect(scopedDone.reworkRound).toBe(1);
      // Verify Round-1 Reviewer prompt received incremental re-review anti-moving-goalpost contract after Tester REWORK
      const reviewerPromptsWithDelta = startedRoleSessions.filter(
        (s) =>
          s.prompt.includes('增量复审契约（防移动球门铁律）') &&
          s.prompt.includes('StructuredCards.tsx'),
      );
      expect(reviewerPromptsWithDelta.length).toBeGreaterThanOrEqual(1);
      // Verify ONLY Domain-1 finding was claimed (Domain-5 AutomationsUsagePage remained open!) and Gate 3 passed prod budget
      const optDetail = await apiJson<{
        runs: Array<{ id: string; gateReport?: Record<string, unknown> }>;
        findings: Array<{ id: string; status: string; claimedRunId: string | null }>;
      }>(`/api/learnings/projects/${projectId}/optimizer`);
      expect(optDetail.data.findings.find((f) => f.id === 'pof_other_dom5')?.status).toBe('open');
      expect(optDetail.data.findings.find((f) => f.id === 'pof_target_dom1')?.status).toBe('in_progress');
      const scopedGate = optDetail.data.runs.find((r) => r.id === scopedStart.data.run.id)?.gateReport;
      expect((scopedGate?.gate3Budget as { passed?: boolean; prodNetAdditions?: number } | undefined)?.passed).toBe(true);
      expect((scopedGate?.gate3Budget as { prodNetAdditions?: number } | undefined)?.prodNetAdditions).toBe(290);
      // Tester REWORK fast-path skipped Round-0 Gate 4 verify; Round-1 PASS ran Gate 4 once (<= 4 commands)
      expect(verifyRpcCallCount - verifyBeforeScenario6).toBeGreaterThanOrEqual(2);
      expect(verifyRpcCallCount - verifyBeforeScenario6).toBeLessThanOrEqual(4);

      // Simulate an unrelated finding erroneously attached to this run, then dispose(merge):
      // touched finding -> resolved; untouched finding -> released back to open (never falsely resolved!)
      await server.dbHandle.executeRaw(
        `UPDATE project_optimization_findings SET status = 'in_progress', claimed_run_id = '${scopedStart.data.run.id}', attempt_count = 1 WHERE id = 'pof_other_dom5';`,
      );
      const mergeScoped = await apiJson<{ run: { status: string } }>(
        `/api/learnings/optimization-runs/${scopedStart.data.run.id}/dispose`,
        { method: 'POST', body: { action: 'merge' } },
      );
      expect(mergeScoped.status).toBe(200);
      expect(mergeScoped.data.run.status).toBe('merged_manual');
      const afterDispose = await apiJson<{
        findings: Array<{ id: string; status: string; claimedRunId: string | null }>;
      }>(`/api/learnings/projects/${projectId}/optimizer`);
      expect(afterDispose.data.findings.find((f) => f.id === 'pof_target_dom1')?.status).toBe('resolved');
      expect(afterDispose.data.findings.find((f) => f.id === 'pof_other_dom5')?.status).toBe('open');
      expect(afterDispose.data.findings.find((f) => f.id === 'pof_other_dom5')?.claimedRunId).toBeNull();

      // ==================== Scenario 7: Activity-Aware Stage Timeout in reconcileStaleRuns ====================
      mockDiffFiles = [];
      scriptQueue = []; // Leave Stage ① running without settling
      const staleStart = await apiJson<{ run: { id: string; sessionId: string } }>(
        `/api/learnings/projects/${projectId}/feature-tree/run`,
        { method: 'POST', body: { nodeKey: 'hosts.auth-webauthn-audit' } },
      );
      expect(staleStart.status).toBe(201);
      // 7a. Total run age = 50m (> old 45m bug!), BUT active stage started only 2m ago -> MUST stay running!
      await server.dbHandle.executeRaw(
        `UPDATE project_optimization_runs SET created_at = NOW() - INTERVAL '50 minutes' WHERE id = '${staleStart.data.run.id}';`,
      );
      const midCheck = await apiJson<{ runs: Array<{ id: string; status: string }> }>(
        `/api/learnings/projects/${projectId}/optimizer`,
      );
      expect(midCheck.data.runs.find((r) => r.id === staleStart.data.run.id)?.status).toBe('running');

      // 7b. Backdate active stage & session to 40m ago (> 35m soft limit), WITH a fresh host_event 2m ago (< 8m heartbeat)
      // -> actively streaming stage MUST stay running instead of being prematurely killed!
      const staleIso = new Date(Date.now() - 40 * 60_000).toISOString();
      await server.dbHandle.executeRaw(
        `UPDATE sessions SET started_at = '${staleIso}' WHERE id = '${staleStart.data.run.sessionId}';
         UPDATE project_optimization_runs
         SET stages_json = jsonb_set(stages_json, '{0,startedAt}', to_jsonb('${staleIso}'::text))
         WHERE id = '${staleStart.data.run.id}';
         INSERT INTO host_events (id, host_id, seq, session_id, event_type, payload_json, created_at)
         VALUES ('hev_heartbeat_active_1', '${hostId}', 990001, '${staleStart.data.run.sessionId}', 'tool_call', '{"toolName":"run_command"}'::jsonb, NOW() - INTERVAL '2 minutes');`,
      );
      const activeHeartbeatCheck = await apiJson<{ runs: Array<{ id: string; status: string }> }>(
        `/api/learnings/projects/${projectId}/optimizer`,
      );
      expect(activeHeartbeatCheck.data.runs.find((r) => r.id === staleStart.data.run.id)?.status).toBe('running');

      // 7c. Once that last host_event is 15m old (>= 8m idle while stageAge = 40m >= 35m)
      // -> MUST settle gate_failed AND mark stage failed with STAGE_TIMEOUT!
      await server.dbHandle.executeRaw(
        `UPDATE host_events SET created_at = NOW() - INTERVAL '15 minutes' WHERE id = 'hev_heartbeat_active_1';`,
      );
      const timedOutCheck = await apiJson<{
        runs: Array<{
          id: string;
          status: string;
          pipelineStage: string;
          stages: Array<{ role: string; status: string; verdict?: string }>;
        }>;
      }>(`/api/learnings/projects/${projectId}/optimizer`);
      const timedOutRun = timedOutCheck.data.runs.find((r) => r.id === staleStart.data.run.id);
      expect(timedOutRun?.status).toBe('gate_failed');
      expect(timedOutRun?.pipelineStage).toBe('settled');
      expect(timedOutRun?.stages.find((s) => s.role === 'scanner')?.status).toBe('failed');
      expect(timedOutRun?.stages.find((s) => s.role === 'scanner')?.verdict).toBe('STAGE_TIMEOUT');
      expect(timedOutRun?.stages.find((s) => s.role === 'architect')?.status).toBe('skipped');

      // 7d. Hard ceiling check: at stageAge = 65m (>= 60m hard cap), EVEN WITH a fresh 1m-old host_event
      // -> MUST still abort as STAGE_TIMEOUT so an infinite tool-call loop can never hold the lock forever!
      scriptQueue = [];
      const hardCapStart = await apiJson<{ run: { id: string; sessionId: string } }>(
        `/api/learnings/projects/${projectId}/feature-tree/run`,
        { method: 'POST', body: { nodeKey: 'hosts.auth-webauthn-audit' } },
      );
      expect(hardCapStart.status).toBe(201);
      const hardCapIso = new Date(Date.now() - 65 * 60_000).toISOString();
      await server.dbHandle.executeRaw(
        `UPDATE sessions SET started_at = '${hardCapIso}' WHERE id = '${hardCapStart.data.run.sessionId}';
         UPDATE project_optimization_runs
         SET stages_json = jsonb_set(stages_json, '{0,startedAt}', to_jsonb('${hardCapIso}'::text))
         WHERE id = '${hardCapStart.data.run.id}';
         INSERT INTO host_events (id, host_id, seq, session_id, event_type, payload_json, created_at)
         VALUES ('hev_heartbeat_hardcap_1', '${hostId}', 990002, '${hardCapStart.data.run.sessionId}', 'tool_call', '{"toolName":"run_command"}'::jsonb, NOW() - INTERVAL '1 minute');`,
      );
      const hardCapCheck = await apiJson<{
        runs: Array<{
          id: string;
          status: string;
          pipelineStage: string;
          stages: Array<{ role: string; status: string; verdict?: string }>;
        }>;
      }>(`/api/learnings/projects/${projectId}/optimizer`);
      const hardCapRun = hardCapCheck.data.runs.find((r) => r.id === hardCapStart.data.run.id);
      expect(hardCapRun?.status).toBe('gate_failed');
      expect(hardCapRun?.pipelineStage).toBe('settled');
      expect(hardCapRun?.stages.find((s) => s.role === 'scanner')?.verdict).toBe('STAGE_TIMEOUT');
      // ==================== Scenario 8: Pure Backend L3 Slice (S-1.4.2) Under UI Parent Passes Gate 2 & Auto-Merges ====================
      mockDiffFiles = [];
      scriptQueue = [
        {
          text:
            '<SCAN_REPORT_JSON>' +
            JSON.stringify({
              verdict: 'NEEDS_OPTIMIZATION',
              healthScore: 76,
              summary: 'Portable Handoff 16k 预算裁剪存在边界缺失',
              findings: [
                {
                  title: 'Handoff 预算裁剪保护当前目标',
                  severity: 'medium',
                  surface: 'cloud',
                  filePaths: ['apps/cloud/src/context/handoff.ts'],
                  evidence: 'handoff.ts',
                  description: '确保超限裁剪保留当前目标段落',
                },
              ],
            }) +
            '</SCAN_REPORT_JSON>',
        },
        // Architect emits unescaped Chinese/ASCII quotes inside JSON prose + changeKind bug_boundary -> resilient parser MUST succeed!
        {
          text:
            '<PLAN_SPEC_JSON>{"changeKind":"bug_boundary","title":"修复 "16k" Portable Handoff 预算裁剪","rootCause":"超限时未优先保留 "当前任务目标" 段落","antiBandAidCheck":"统一预算分配器单入口收敛","allowedFiles":["apps/cloud/src/context/handoff.ts"],"nonGoals":["不改动前端 DiffReviewView"],"sevenStateContract":"超限裁剪态","targetedTests":[]}</PLAN_SPEC_JSON>',
        },
        {
          setDiff: [
            {
              path: 'apps/cloud/src/context/handoff.ts',
              status: 'modified',
              additions: 14,
              deletions: 3,
              patch: '@@ -1,3 +1,14 @@\n+// preserve active objective within 16k budget',
            },
          ],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"完成 Handoff 16k 预算保护","touchedFiles":["apps/cloud/src/context/handoff.ts"],"selfTestNotes":"vitest ok"}</IMPLEMENT_REPORT_JSON>',
        },
        {
          text: '<REVIEW_VERDICT_JSON>{"verdict":"PASS","scopeOk":true,"antiBandAidOk":true,"summary":"纯后端改动干净收敛","issues":[]}</REVIEW_VERDICT_JSON>',
        },
        {
          text: '<TEST_VERDICT_JSON>{"verdict":"PASS","summary":"定向单测通过","executedCommands":[],"addedTests":[],"issues":[]}</TEST_VERDICT_JSON>',
        },
        {
          text: '<EVOLVER_FEEDBACK_JSON>{"nodeHealthScore":95,"summary":"已完成 "S-1.4.2" Handoff 预算保护并全绿收口","lessonTitle":null,"deferredFindings":[]}</EVOLVER_FEEDBACK_JSON>',
        },
      ];
      const backendSliceStart = await apiJson<{ run: { id: string; auditDimension: string } }>(
        `/api/learnings/projects/${projectId}/feature-tree/run`,
        {
          method: 'POST',
          body: { nodeKey: 'workspace.diff-artifacts-handoff.portable-handoff-context' },
        },
      );
      expect(backendSliceStart.status).toBe(201);
      expect(backendSliceStart.data.run.auditDimension).toBe('cloud-reliability');
      const backendSliceDone = await waitForRunStatus(backendSliceStart.data.run.id, [
        'auto_merged',
        'review_ready',
        'gate_failed',
      ]);
      expect(backendSliceDone.status).toBe('auto_merged');
      expect(backendSliceDone.stages.every((s) => s.status === 'passed')).toBe(true);

      // ==================== Scenario 9: L2 Co-Scan + Dual-Stage Spill-Over + Exact Sibling Directory Resolution ====================
      mockDiffFiles = [];
      scriptQueue = [
        // Stage ① reports 4 findings across target S-1.2.1 (2) + siblings S-1.2.2 (1) & S-1.2.3 (1)
        {
          text:
            '<SCAN_REPORT_JSON>' +
            JSON.stringify({
              verdict: 'NEEDS_OPTIMIZATION',
              healthScore: 70,
              summary: '在 Composer 模块整批联扫中发现 4 处独立改进点',
              findings: [
                {
                  title: 'Composer 草稿恢复缺少过期时间戳清理',
                  severity: 'high',
                  surface: 'ui_ux',
                  filePaths: [
                    'apps/web/src/features/workbench/Composer.tsx',
                    'apps/web/src/features/workbench/composer/composerDraftStore.ts',
                  ],
                  evidence: 'composerDraftStore.ts loadDraft',
                  description: '陈旧草稿无限堆积导致 localStorage 配额告警',
                },
                {
                  title: 'Stash 暂存条缺少一键清空确认提示',
                  severity: 'medium',
                  surface: 'ui_ux',
                  filePaths: ['apps/web/src/features/workbench/composer/stashStore.ts'],
                  evidence: 'stashStore.ts clearStash',
                  description: '误点清空会丢失暂存内容',
                },
                {
                  title: 'QueueTray 折叠条窄屏下缺少数量角标',
                  severity: 'medium',
                  surface: 'ui_ux',
                  filePaths: ['apps/web/src/features/workbench/composer/QueueTray.tsx'],
                  evidence: 'QueueTray.tsx mobile bar',
                  description: '320px 下看不到待发队列条数',
                },
                {
                  title: '中文全角感叹号触发器未过滤行中 URL 片段',
                  severity: 'low',
                  surface: 'ui_ux',
                  filePaths: ['apps/web/src/features/workbench/composer/composerTriggers.ts'],
                  evidence: 'composerTriggers.ts matchTrigger',
                  description: '粘贴含！链接时误弹命令菜单',
                },
              ],
            }) +
            '</SCAN_REPORT_JSON>',
        },
        // Stage ② selects only [0] (Composer + composerDraftStore) -> [1] (stashStore) MUST spill over to backlog immediately!
        {
          text:
            '<PLAN_SPEC_JSON>' +
            JSON.stringify({
              changeKind: 'ui_ux',
              selectedFindingIndices: [0],
              title: '收敛 Composer 草稿过期清理机制',
              rootCause: '草稿存储缺少 TTL 淘汰',
              antiBandAidCheck: '在 composerDraftStore 单一入口做 LRU 淘汰',
              allowedFiles: [
                'apps/web/src/features/workbench/Composer.tsx',
                'apps/web/src/features/workbench/composer/composerDraftStore.ts',
              ],
              nonGoals: ['Stash 清空提示留待后续轮次'],
              sevenStateContract: '配额满降级态',
              targetedTests: [],
            }) +
            '</PLAN_SPEC_JSON>',
        },
        {
          setDiff: [
            {
              path: 'apps/web/src/features/workbench/Composer.tsx',
              status: 'modified',
              additions: 6,
              deletions: 1,
              patch: '@@ -1,2 +1,7 @@\n+// trigger draft ttl prune',
            },
            {
              path: 'apps/web/src/features/workbench/composer/composerDraftStore.ts',
              status: 'modified',
              additions: 12,
              deletions: 2,
              patch: '@@ -1,2 +1,12 @@\n+// prune expired drafts',
            },
          ],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"完成草稿 TTL 淘汰","touchedFiles":["apps/web/src/features/workbench/Composer.tsx","apps/web/src/features/workbench/composer/composerDraftStore.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>',
        },
        {
          text: '<REVIEW_VERDICT_JSON>{"verdict":"PASS","scopeOk":true,"antiBandAidOk":true,"summary":"范围精准","issues":[]}</REVIEW_VERDICT_JSON>',
        },
        {
          text: '<TEST_VERDICT_JSON>{"verdict":"PASS","summary":"定向测试通过","executedCommands":[],"addedTests":[],"issues":[]}</TEST_VERDICT_JSON>',
        },
        {
          text: '<EVOLVER_FEEDBACK_JSON>{"nodeHealthScore":93,"summary":"完成草稿过期清理，其余联扫项已分流入池","lessonTitle":null,"deferredFindings":[]}</EVOLVER_FEEDBACK_JSON>',
        },
      ];
      const coScanStart = await apiJson<{ run: { id: string } }>(
        `/api/learnings/projects/${projectId}/feature-tree/run`,
        { method: 'POST', body: { nodeKey: 'workspace.composer-queue-drafts.ime-draft-stash' } },
      );
      expect(coScanStart.status).toBe(201);
      const coScanDone = await waitForRunStatus(coScanStart.data.run.id, [
        'review_ready',
        'auto_merged',
        'gate_failed',
      ]);
      expect(coScanDone.status).toBe('review_ready');

      const afterCoScanOpt = await apiJson<{
        runs: Array<{ id: string; discoveredFindingsCount?: number }>;
        findings: Array<{ id: string; title: string; status: string; featureNodeKey: string | null }>;
      }>(`/api/learnings/projects/${projectId}/optimizer`);
      const coScanRunView = afterCoScanOpt.data.runs.find((r) => r.id === coScanStart.data.run.id);
      expect(coScanRunView?.discoveredFindingsCount).toBe(3);

      const stashSpill = afterCoScanOpt.data.findings.find((f) =>
        f.title.includes('Stash 暂存条缺少一键清空确认提示'),
      );
      const queueSpill = afterCoScanOpt.data.findings.find((f) =>
        f.title.includes('QueueTray 折叠条窄屏下缺少数量角标'),
      );
      const triggerSpill = afterCoScanOpt.data.findings.find((f) =>
        f.title.includes('中文全角感叹号触发器未过滤行中 URL 片段'),
      );
      expect(stashSpill).toMatchObject({
        status: 'open',
        featureNodeKey: 'workspace.composer-queue-drafts.ime-draft-stash',
      });
      expect(queueSpill).toMatchObject({
        status: 'open',
        featureNodeKey: 'workspace.composer-queue-drafts.queue-tray-sync',
      });
      expect(triggerSpill).toMatchObject({
        status: 'open',
        featureNodeKey: 'workspace.composer-queue-drafts.triggers-popovers',
      });

      // Verify Feature Tree openFindingsCount updated immediately via refreshFeatureNodeSignals!
      const treeAfterSpill = await apiJson<{
        featureTree: {
          domains: Array<{
            nodes: Array<{
              nodeKey: string;
              children?: Array<{ nodeKey: string; openFindingsCount: number }>;
            }>;
          }>;
        };
      }>(`/api/learnings/projects/${projectId}/feature-tree`);
      const composerMod = treeAfterSpill.data.featureTree.domains
        .flatMap((d) => d.nodes)
        .find((n) => n.nodeKey === 'workspace.composer-queue-drafts');
      expect(
        composerMod?.children?.find(
          (c) => c.nodeKey === 'workspace.composer-queue-drafts.queue-tray-sync',
        )?.openFindingsCount,
      ).toBeGreaterThanOrEqual(1);

      // Scenario 9b: Exact Sibling Directory Isolation in `resolveClaimedFindings`:
      // Both `composerDraftStore.ts` (touched) and `stashStore.ts` (UNTOUCHED sibling in same folder!)
      // are claimed on `coScanStart`; merging MUST resolve ONLY `composerDraftStore.ts` and return `stashStore.ts` to `open`!
      await server.dbHandle.executeRaw(
        `INSERT INTO project_optimization_findings (id, project_id, canonical_repo_key, fingerprint, audit_dimension, feature_node_key, surface, disposal_track, severity, title, description, evidence, file_paths_json, status, claimed_run_id, attempt_count, created_at, updated_at)
         VALUES ('pof_same_dir_touched', '${projectId}', '${canonicalRepo}', 'fp_same_dir_touched_1', 'web-visible-ui-ux', 'workspace.composer-queue-drafts.ime-draft-stash', 'ui_ux', 'ui_review_card', 'high', '同目录已改文件问题', 'desc', 'ev', '["apps/web/src/features/workbench/composer/composerDraftStore.ts"]', 'in_progress', '${coScanStart.data.run.id}', 1, NOW(), NOW());
         UPDATE project_optimization_findings SET status = 'in_progress', claimed_run_id = '${coScanStart.data.run.id}', attempt_count = 1 WHERE id = '${stashSpill!.id}';`,
      );
      const mergeCoScan = await apiJson<{ run: { status: string } }>(
        `/api/learnings/optimization-runs/${coScanStart.data.run.id}/dispose`,
        { method: 'POST', body: { action: 'merge' } },
      );
      expect(mergeCoScan.status).toBe(200);
      expect(mergeCoScan.data.run.status).toBe('merged_manual');
      const afterSameDirMerge = await apiJson<{
        findings: Array<{ id: string; status: string; claimedRunId: string | null }>;
      }>(`/api/learnings/projects/${projectId}/optimizer`);
      expect(
        afterSameDirMerge.data.findings.find((f) => f.id === 'pof_same_dir_touched')?.status,
      ).toBe('resolved');
      expect(
        afterSameDirMerge.data.findings.find((f) => f.id === stashSpill!.id)?.status,
      ).toBe('open');
      expect(
        afterSameDirMerge.data.findings.find((f) => f.id === stashSpill!.id)?.claimedRunId,
      ).toBeNull();

      // ==================== Scenario 10: Healthy Target Slice + Cross-Slice Sibling Finding -> Early HEALTHY_NOOP + Banked Finding ====================
      mockDiffFiles = [];
      scriptQueue = [
        {
          text:
            '<SCAN_REPORT_JSON>' +
            JSON.stringify({
              verdict: 'NEEDS_OPTIMIZATION',
              healthScore: 90,
              summary: '当前 Handoff 切片健康，但顺带发现同模块 DiffReviewView 存在批注草稿提醒缺失',
              findings: [
                {
                  title: 'DiffReviewView 切换文件时未提示未保存批注草稿',
                  severity: 'high',
                  surface: 'ui_ux',
                  filePaths: ['apps/web/src/features/review/DiffReviewView.tsx'],
                  evidence: 'DiffReviewView.tsx handleSelectFile',
                  description: '直接切换文件会静默丢失未保存批注',
                },
              ],
            }) +
            '</SCAN_REPORT_JSON>',
        },
      ];
      const crossOnlyStart = await apiJson<{ run: { id: string } }>(
        `/api/learnings/projects/${projectId}/feature-tree/run`,
        {
          method: 'POST',
          body: { nodeKey: 'workspace.diff-artifacts-handoff.portable-handoff-context' },
        },
      );
      expect(crossOnlyStart.status).toBe(201);
      const crossOnlyDone = await waitForRunStatus(crossOnlyStart.data.run.id, [
        'clean_noop',
        'auto_merged',
        'review_ready',
        'gate_failed',
      ]);
      expect(crossOnlyDone.status).toBe('clean_noop');
      expect(crossOnlyDone.stages.find((s) => s.role === 'scanner')?.verdict).toBe('HEALTHY_NOOP');
      expect(crossOnlyDone.stages.find((s) => s.role === 'architect')?.status).toBe('skipped');

      const afterCrossOnlyOpt = await apiJson<{
        runs: Array<{ id: string; discoveredFindingsCount?: number }>;
        findings: Array<{ title: string; status: string; featureNodeKey: string | null; disposalTrack: string }>;
      }>(`/api/learnings/projects/${projectId}/optimizer`);
      expect(
        afterCrossOnlyOpt.data.runs.find((r) => r.id === crossOnlyStart.data.run.id)
          ?.discoveredFindingsCount,
      ).toBe(1);
      const diffReviewSpill = afterCrossOnlyOpt.data.findings.find((f) =>
        f.title.includes('DiffReviewView 切换文件时未提示未保存批注草稿'),
      );
      expect(diffReviewSpill).toMatchObject({
        status: 'open',
        featureNodeKey: 'workspace.diff-artifacts-handoff.diff-review-inspector',
        disposalTrack: 'ui_review_card',
      });

      // ==================== Scenario 11: Stage ④ Round 0 PASS + deferredFindings & Stage ② deferredSameSliceTitles Isolation ====================
      mockDiffFiles = [];
      const capturedRound0Prompts: Record<string, string> = {};
      scriptQueue = [
        {
          // ① Scanner finds 2 issues in same slice
          text:
            '<SCAN_REPORT_JSON>' +
            JSON.stringify({
              verdict: 'NEEDS_OPTIMIZATION',
              healthScore: 72,
              summary: 'S-1.4.2 发现 2 项独立问题',
              findings: [
                {
                  title: 'Handoff 历史斜杠指令未中和',
                  severity: 'high',
                  surface: 'cloud',
                  filePaths: ['apps/cloud/src/context/service.ts'],
                  evidence: 'service.ts:451',
                  description: '内嵌 /handoff 需要转全角',
                },
                {
                  title: 'Handoff 预算裁剪日志缺少原始 token 计数',
                  severity: 'low',
                  surface: 'cloud',
                  filePaths: ['apps/cloud/src/context/service.ts'],
                  evidence: 'service.ts:512',
                  description: '建议补齐诊断日志',
                },
              ],
            }) +
            '</SCAN_REPORT_JSON>',
        },
        {
          // ② Architect selects ONLY finding #0; finding #1 spills over & populates deferredSameSliceTitles
          text:
            '<PLAN_SPEC_JSON>' +
            JSON.stringify({
              changeKind: 'bug_boundary',
              selectedFindingIndices: [0],
              title: '中和 Handoff 历史斜杠指令',
              rootCause: '历史对话中的 /handoff 未转为全角导致二次解析',
              antiBandAidCheck: '在统一渲染入口做规范化',
              allowedFiles: ['apps/cloud/src/context/service.ts'],
              nonGoals: ['不改动预算日志格式'],
              sevenStateContract: '空态与异常均安全中和',
              targetedTests: [],
            }) +
            '</PLAN_SPEC_JSON>',
        },
        {
          // ③ Implementer receives deferredSameSliceTitles block
          onStart: (p) => {
            capturedRound0Prompts.implementer = String(p.initialPrompt ?? '');
          },
          setDiff: [
            {
              path: 'apps/cloud/src/context/service.ts',
              status: 'modified',
              additions: 14,
              deletions: 2,
              patch: '@@ -450,2 +450,14 @@\n+// neutralize slash commands',
            },
          ],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"完成斜杠中和","touchedFiles":["apps/cloud/src/context/service.ts"],"selfTestNotes":"vitest ok"}</IMPLEMENT_REPORT_JSON>',
        },
        {
          // ④ Reviewer receives deferredSameSliceTitles isolation block, passes cleanly & emits 1 deferredFinding
          onStart: (p) => {
            capturedRound0Prompts.reviewer = String(p.initialPrompt ?? '');
          },
          text:
            '```REVIEW_VERDICT_JSON\n' +
            JSON.stringify({
              verdict: 'PASS',
              scopeOk: true,
              antiBandAidOk: true,
              hasDeterministicBlocker: false,
              summary: '主方案根因收敛清晰，顺带发现 1 项次级边界转入待修池',
              issues: [],
              deferredFindings: [
                {
                  title: 'Handoff 超长代码块内嵌斜杠需区分围栏上下文',
                  description: '三级围栏内代码片段中的命令字样可单独豁免，后续单卡处理',
                  evidence: 'apps/cloud/src/context/service.ts:465',
                  filePaths: ['apps/cloud/src/context/service.ts'],
                  surface: 'cloud',
                  severity: 'low',
                },
              ],
            }) +
            '\n```',
        },
        {
          text: '<TEST_VERDICT_JSON>{"verdict":"PASS","summary":"定向测试通过","executedCommands":[],"addedTests":[],"issues":[]}</TEST_VERDICT_JSON>',
        },
        {
          text: '<EVOLVER_FEEDBACK_JSON>{"nodeHealthScore":94,"summary":"完成斜杠中和且无返工","lessonTitle":null,"deferredFindings":[]}</EVOLVER_FEEDBACK_JSON>',
        },
      ];
      const s11Start = await apiJson<{ run: { id: string } }>(
        `/api/learnings/projects/${projectId}/feature-tree/run`,
        {
          method: 'POST',
          body: { nodeKey: 'workspace.diff-artifacts-handoff.portable-handoff-context' },
        },
      );
      expect(s11Start.status).toBe(201);
      const s11Done = await waitForRunStatus(s11Start.data.run.id, [
        'auto_merged',
        'review_ready',
        'gate_failed',
      ]);
      expect(['auto_merged', 'review_ready']).toContain(s11Done.status);
      expect(capturedRound0Prompts.implementer).toContain('本切片已分流至待修池的独立问题');
      expect(capturedRound0Prompts.implementer).toContain('Handoff 预算裁剪日志缺少原始 token 计数');
      expect(capturedRound0Prompts.reviewer).toContain('本切片已分流至待修池的独立问题');
      expect(capturedRound0Prompts.reviewer).toContain('Handoff 预算裁剪日志缺少原始 token 计数');
      expect(s11Done.stages.find((s) => s.role === 'reviewer')?.verdict).toBe('PASS');

      const afterS11Opt = await apiJson<{
        runs: Array<{ id: string; discoveredFindingsCount?: number }>;
        findings: Array<{ title: string; status: string; sourceRunId: string | null }>;
      }>(`/api/learnings/projects/${projectId}/optimizer`);
      expect(
        afterS11Opt.data.runs.find((r) => r.id === s11Start.data.run.id)?.discoveredFindingsCount,
      ).toBeGreaterThanOrEqual(2);
      expect(
        afterS11Opt.data.findings.some(
          (f) =>
            f.sourceRunId === s11Start.data.run.id &&
            f.title.includes('Handoff 超长代码块内嵌斜杠需区分围栏上下文'),
        ),
      ).toBe(true);

      // ==================== Scenario 12: Multi-Round Reviewer Rework Checklist Freeze + Final-Round (2/2) Non-Blocker Convergence ====================
      mockDiffFiles = [];
      const capturedReworkPrompts: { revRound1?: string; revRound2?: string; implRound1?: string } = {};
      scriptQueue = [
        {
          text: '<SCAN_REPORT_JSON>{"verdict":"NEEDS_OPTIMIZATION","healthScore":70,"summary":"发现 MCP 派发队列同步问题","findings":[{"title":"MCP 派发同步版本缺单调校验","severity":"high","surface":"cloud","filePaths":["apps/cloud/src/mcp/dispatch.ts"],"evidence":"dispatch.ts:210","description":"乱序回包覆盖"}]}</SCAN_REPORT_JSON>',
        },
        {
          text: '<PLAN_SPEC_JSON>{"changeKind":"bug_boundary","title":"补齐 MCP 派发单调版本校验","rootCause":"缺版本号单调比较","antiBandAidCheck":"统一版本守卫","allowedFiles":["apps/cloud/src/mcp/dispatch.ts"],"nonGoals":[],"sevenStateContract":"并发不回退","targetedTests":[]}</PLAN_SPEC_JSON>',
        },
        {
          // ③ Implementer round 0
          setDiff: [
            {
              path: 'apps/cloud/src/mcp/dispatch.ts',
              status: 'modified',
              additions: 22,
              deletions: 4,
              patch: '@@ -210,4 +210,22 @@\n+// round 0 monotonic guard',
            },
          ],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"round 0 完成","touchedFiles":["apps/cloud/src/mcp/dispatch.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>',
        },
        {
          // ④ Reviewer round 0 -> REWORK (with deterministic blocker)
          text: '<REVIEW_VERDICT_JSON>{"verdict":"REWORK","scopeOk":true,"antiBandAidOk":false,"hasDeterministicBlocker":true,"summary":"缺少版本号边界相等处理","issues":["apps/cloud/src/mcp/dispatch.ts:218 版本号相等时未丢弃重复回包"]}</REVIEW_VERDICT_JSON>',
        },
        {
          // ③ Implementer round 1 receives rework budget discipline
          onStart: (p) => {
            capturedReworkPrompts.implRound1 = String(p.initialPrompt ?? '');
          },
          setDiff: [
            {
              path: 'apps/cloud/src/mcp/dispatch.ts',
              status: 'modified',
              additions: 28,
              deletions: 5,
              patch: '@@ -210,5 +210,28 @@\n+// round 1 monotonic <= guard',
            },
          ],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"round 1 完成","touchedFiles":["apps/cloud/src/mcp/dispatch.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>',
        },
        {
          // ④ Reviewer round 1 receives frozen checklist (priorReviewerReworkContext) -> REWORK again
          onStart: (p) => {
            capturedReworkPrompts.revRound1 = String(p.initialPrompt ?? '');
          },
          text: '<REVIEW_VERDICT_JSON>{"verdict":"REWORK","scopeOk":true,"antiBandAidOk":true,"hasDeterministicBlocker":true,"summary":"清理重置时漏归零版本","issues":["apps/cloud/src/mcp/dispatch.ts:235 清空队列时未重置版本号"]}</REVIEW_VERDICT_JSON>',
        },
        {
          // ③ Implementer round 2
          setDiff: [
            {
              path: 'apps/cloud/src/mcp/dispatch.ts',
              status: 'modified',
              additions: 34,
              deletions: 5,
              patch: '@@ -210,5 +210,34 @@\n+// round 2 reset version on clear',
            },
          ],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"round 2 完成","touchedFiles":["apps/cloud/src/mcp/dispatch.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>',
        },
        {
          // ④ Reviewer round 2 (terminal) emits REWORK with hasDeterministicBlocker=false -> Cloud MUST promote to PASS_DEFERRED_EDGES & bank issue!
          onStart: (p) => {
            capturedReworkPrompts.revRound2 = String(p.initialPrompt ?? '');
          },
          text: '<REVIEW_VERDICT_JSON>{"verdict":"REWORK","scopeOk":true,"antiBandAidOk":true,"hasDeterministicBlocker":false,"summary":"主问题与上轮清单已闭环，仅剩极端双故障次级边界","issues":["apps/cloud/src/mcp/dispatch.ts:240 断网重连与并发清空同时失败时可补指标埋点"]}</REVIEW_VERDICT_JSON>',
        },
        {
          text: '<TEST_VERDICT_JSON>{"verdict":"PASS","summary":"定向测试全绿","executedCommands":[],"addedTests":[],"issues":[]}</TEST_VERDICT_JSON>',
        },
        {
          text: '<EVOLVER_FEEDBACK_JSON>{"nodeHealthScore":91,"summary":"最终轮非阻断放行并通过 ⑤ 测试落地","lessonTitle":null,"deferredFindings":[]}</EVOLVER_FEEDBACK_JSON>',
        },
      ];
      const s12Start = await apiJson<{ run: { id: string } }>(
        `/api/learnings/projects/${projectId}/feature-tree/run`,
        {
          method: 'POST',
          body: { nodeKey: 'orchestration.mcp-subtasks-team.mcp-dispatch-boundary' },
        },
      );
      expect(s12Start.status).toBe(201);
      const s12Done = await waitForRunStatus(s12Start.data.run.id, [
        'auto_merged',
        'review_ready',
        'gate_failed',
        'clean_noop',
      ]);
      expect(['auto_merged', 'review_ready']).toContain(s12Done.status);
      expect(capturedReworkPrompts.implRound1).toContain('当前返工 Diff 预算纪律');
      expect(capturedReworkPrompts.revRound1).toContain('审核返工增量验收冻结契约');
      expect(capturedReworkPrompts.revRound1).toContain('版本号相等时未丢弃重复回包');
      expect(capturedReworkPrompts.revRound1).toContain('[本轮返工增量变更]');
      expect(capturedReworkPrompts.revRound2).toContain('最终轮防误毁沙箱规则');
      expect(s12Done.stages.find((s) => s.role === 'reviewer')?.verdict).toBe('PASS_DEFERRED_EDGES');
      expect(s12Done.stages.find((s) => s.role === 'tester')?.status).toBe('passed');

      const afterS12Opt = await apiJson<{
        findings: Array<{ title: string; sourceRunId: string | null }>;
      }>(`/api/learnings/projects/${projectId}/optimizer`);
      expect(
        afterS12Opt.data.findings.some(
          (f) =>
            f.sourceRunId === s12Start.data.run.id &&
            f.title.includes('断网重连与并发清空同时失败时可补指标埋点'),
        ),
      ).toBe(true);

      // ==================== Scenario 13: Final-Round (2/2) REWORK WITH hasDeterministicBlocker=true Still Honestly Aborts ====================
      mockDiffFiles = [];
      scriptQueue = [
        {
          text: '<SCAN_REPORT_JSON>{"verdict":"NEEDS_OPTIMIZATION","healthScore":65,"summary":"发现安全边界问题","findings":[{"title":"敏感路径校验遗漏","severity":"high","surface":"cloud","filePaths":["apps/cloud/src/supervisor/steerRelay.ts"],"evidence":"steerRelay.ts:300","description":"越权路径"}]}</SCAN_REPORT_JSON>',
        },
        {
          text: '<PLAN_SPEC_JSON>{"changeKind":"bug_boundary","title":"收紧路径校验","rootCause":"缺少规范化校验","antiBandAidCheck":"统一入口拦截","allowedFiles":["apps/cloud/src/supervisor/steerRelay.ts"],"nonGoals":[],"sevenStateContract":"错误态拦截","targetedTests":[]}</PLAN_SPEC_JSON>',
        },
        {
          setDiff: [
            {
              path: 'apps/cloud/src/supervisor/steerRelay.ts',
              status: 'modified',
              additions: 10,
              deletions: 1,
              patch: '@@ -300,1 +300,10 @@\n+// r0',
            },
          ],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"r0","touchedFiles":["apps/cloud/src/supervisor/steerRelay.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>',
        },
        {
          text: '<REVIEW_VERDICT_JSON>{"verdict":"REWORK","scopeOk":true,"antiBandAidOk":false,"hasDeterministicBlocker":true,"summary":"r0 blocker","issues":["仍存在路径穿越"]}</REVIEW_VERDICT_JSON>',
        },
        {
          setDiff: [
            {
              path: 'apps/cloud/src/supervisor/steerRelay.ts',
              status: 'modified',
              additions: 14,
              deletions: 1,
              patch: '@@ -300,1 +300,14 @@\n+// r1',
            },
          ],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"r1","touchedFiles":["apps/cloud/src/supervisor/steerRelay.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>',
        },
        {
          text: '<REVIEW_VERDICT_JSON>{"verdict":"REWORK","scopeOk":true,"antiBandAidOk":false,"hasDeterministicBlocker":true,"summary":"r1 blocker","issues":["Windows 反斜杠穿越未拦"]}</REVIEW_VERDICT_JSON>',
        },
        {
          setDiff: [
            {
              path: 'apps/cloud/src/supervisor/steerRelay.ts',
              status: 'modified',
              additions: 16,
              deletions: 1,
              patch: '@@ -300,1 +300,16 @@\n+// r2',
            },
          ],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"r2","touchedFiles":["apps/cloud/src/supervisor/steerRelay.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>',
        },
        {
          // Terminal round with explicit deterministic P0 blocker MUST still abort honestly!
          text: '<REVIEW_VERDICT_JSON>{"verdict":"REWORK","scopeOk":true,"antiBandAidOk":false,"hasDeterministicBlocker":true,"summary":"r2 仍存在确定性路径穿越漏洞","issues":["apps/cloud/src/supervisor/steerRelay.ts:308 仍可绕过"]}</REVIEW_VERDICT_JSON>',
        },
      ];
      const s13Start = await apiJson<{ run: { id: string } }>(
        `/api/learnings/projects/${projectId}/feature-tree/run`,
        {
          method: 'POST',
          body: { nodeKey: 'orchestration.mcp-subtasks-team.subtask-steer-relay' },
        },
      );
      expect(s13Start.status).toBe(201);
      const s13Done = await waitForRunStatus(s13Start.data.run.id, [
        'auto_merged',
        'review_ready',
        'gate_failed',
        'clean_noop',
      ]);
      expect(s13Done.status).toBe('gate_failed');
      expect(s13Done.stages.find((s) => s.role === 'reviewer')?.verdict).toBe('REWORK_LIMIT_REACHED');
      expect(s13Done.stages.find((s) => s.role === 'tester')?.status).toBe('skipped');
    } finally {
      hostWs?.close();
      await server.close();
    }
  }, 150_000);

  it('enforces non-UI slice exemption, failure backoff cooldown, pending-review load-balancing, 5-file Architect cap, quote-resilient JSON parsing, Gate 4 failure excerpting, and static-only Reviewer prompt', () => {
    // 1. P0 #1: S-1.4.2 (backend_state under UI parent workspace.diff-artifacts-handoff) must have defaultTrack='auto_fix' and never map to web-visible-ui-ux
    const s142 = CC_AGENT_BUILTIN_L3_ATOMIC_SLICES.find(
      (n) => n.nodeKey === 'workspace.diff-artifacts-handoff.portable-handoff-context',
    );
    expect(s142).toBeTruthy();
    expect(s142!.defaultTrack).toBe('auto_fix');
    expect(isNonFrontendFeatureSlice(s142, s142!.microSpec)).toBe(true);
    expect(mapFeatureNodeToAuditDimensionSlug(s142!)).toBe('cloud-reliability');

    // Quote-resilient tagged JSON parsing repairs unescaped interior ASCII quotes & trailing commas
    const repairedPlan = parsePlanSpecFromText(
      `<PLAN_SPEC_JSON>{"title":"修复 "待拉取" 提示","rootCause":"字段 "harness" 包含 ":builtin:" 前缀","antiBandAidCheck":"单入口规范化","allowedFiles":["apps/cloud/src/context/handoff.ts",],"nonGoals":[],"sevenStateContract":"空态与错误态","targetedTests":[],}</PLAN_SPEC_JSON>`,
      {
        title: s142!.title,
        defaultTrack: 'ui_review_card', // Even if stale DB had ui_review_card, backend_state must NOT default to ui_ux!
        webPaths: [],
        cloudPaths: ['apps/cloud/src/context/'],
        hostPaths: [],
        testSuites: [],
        microSpec: s142!.microSpec,
      },
    );
    expect(repairedPlan).toBeTruthy();
    expect(repairedPlan!.title).toContain('待拉取');
    expect(repairedPlan!.changeKind).toBe('bug_boundary');

    const repairedEvolver = parseEvolverFeedbackFromText(
      `<EVOLVER_FEEDBACK_JSON>{"nodeHealthScore":91,"summary":"完成了 "S-1.4.2", 所有边界用例全绿","lessonTitle":null,"deferredFindings":[],}</EVOLVER_FEEDBACK_JSON>`,
    );
    expect(repairedEvolver).toBeTruthy();
    expect(repairedEvolver!.nodeHealthScore).toBe(91);
    expect(repairedEvolver!.summary).toContain('S-1.4.2');

    // 2. P0 #2 & P2 #6: Failure backoff cooldown overrides needs_attention/openFindings AND pending review_ready load-balances across modules & domains
    const nowMs = Date.parse('2026-12-26T00:00:00.000Z');
    const makeView = (
      def: (typeof CC_AGENT_BUILTIN_L3_ATOMIC_SLICES)[number],
      overrides: Partial<ProjectFeatureNodeView> = {},
    ): ProjectFeatureNodeView => ({
      id: `v_${def.nodeKey}`,
      projectId: 'prj_test',
      ...def,
      healthStatus: 'unscanned',
      healthScore: 100,
      scanCount: 0,
      repairCount: 0,
      consecPatchCount: 0,
      consecFailCount: 0,
      openFindingsCount: 0,
      recentErrorSignals: 0,
      cooldownUntil: null,
      inCooldown: false,
      lastScannedAt: null,
      lastRunId: null,
      lastSummary: '',
      updatedAt: new Date(nowMs).toISOString(),
      ...overrides,
    });

    const sliceA = CC_AGENT_BUILTIN_L3_ATOMIC_SLICES.find(
      (n) => n.nodeKey === 'workspace.composer-queue-drafts.ime-draft-stash',
    )!;
    const sliceASibling = CC_AGENT_BUILTIN_L3_ATOMIC_SLICES.find(
      (n) => n.nodeKey === 'workspace.composer-queue-drafts.queue-tray-sync',
    )!;
    const sliceDom1OtherMod = CC_AGENT_BUILTIN_L3_ATOMIC_SLICES.find(
      (n) => n.nodeKey === 'workspace.sidebar-navigation.v6-hierarchy-tasks',
    )!;
    const sliceDom2 = CC_AGENT_BUILTIN_L3_ATOMIC_SLICES.find(
      (n) => n.nodeKey === 'harnesses.codex-claude-adapters.codex-lock-bloat',
    )!;

    // 2a. Failed node with consecFailCount=1 & active 30m cooldown MUST be skipped even with needs_attention + openFindingsCount=2
    const backoffPick = selectNextFeatureNodeForScan(
      [
        makeView(sliceA, {
          healthStatus: 'needs_attention',
          scanCount: 1,
          consecFailCount: 1,
          openFindingsCount: 2,
          cooldownUntil: new Date(nowMs + 25 * 60_000).toISOString(),
          inCooldown: true,
        }),
        makeView(sliceDom2),
      ],
      { nowMs },
    );
    expect(backoffPick?.node.nodeKey).toBe(sliceDom2.nodeKey);

    // 2b. Pending review_ready on sliceA skips sliceA and prefers Dom2 (+110) over Dom1 other module (+90) over sibling in same L2 module (+45)
    const pendingSet = new Set([sliceA.nodeKey]);
    const lbPickCrossDomain = selectNextFeatureNodeForScan(
      [makeView(sliceA), makeView(sliceASibling), makeView(sliceDom1OtherMod), makeView(sliceDom2)],
      { nowMs, pendingReviewNodeKeys: pendingSet },
    );
    expect(lbPickCrossDomain?.node.nodeKey).toBe(sliceDom2.nodeKey);

    const lbPickSameDomainOtherMod = selectNextFeatureNodeForScan(
      [makeView(sliceA), makeView(sliceASibling), makeView(sliceDom1OtherMod)],
      { nowMs, pendingReviewNodeKeys: pendingSet },
    );
    expect(lbPickSameDomainOtherMod?.node.nodeKey).toBe(sliceDom1OtherMod.nodeKey);

    // 3. P1 #3: Architect allowedFiles hard-capped to MAX_PLAN_ALLOWED_PROD_FILES (5), prioritizing node-scoped paths while keeping tests
    const widePlan = parsePlanSpecFromText(
      `<PLAN_SPEC_JSON>${JSON.stringify({
        changeKind: 'ui_ux',
        title: '过宽白名单裁剪测试',
        rootCause: 'test',
        antiBandAidCheck: 'test',
        allowedFiles: [
          'apps/web/src/App.tsx',
          'apps/web/src/features/workbench/Composer.tsx',
          'apps/web/src/features/workbench/WorkbenchPage.tsx',
          'apps/web/src/features/workbench/composer/QueueTray.tsx',
          'apps/web/src/features/workbench/composer/composerDraftStore.ts',
          'apps/web/src/features/workbench/composer/stashStore.ts',
          'apps/web/src/features/workbench/composer/composerTriggers.ts',
          'apps/web/src/features/workbench/Composer.test.ts',
        ],
        nonGoals: [],
        sevenStateContract: 'ready',
        targetedTests: [],
      })}</PLAN_SPEC_JSON>`,
      sliceA,
    );
    expect(widePlan).toBeTruthy();
    const prodAllowed = widePlan!.allowedFiles.filter((f) => !f.endsWith('.test.ts'));
    expect(prodAllowed.length).toBe(MAX_PLAN_ALLOWED_PROD_FILES);
    expect(prodAllowed).toContain('apps/web/src/features/workbench/Composer.tsx');
    expect(prodAllowed).toContain('apps/web/src/features/workbench/composer/composerDraftStore.ts');
    expect(prodAllowed).toContain('apps/web/src/features/workbench/composer/stashStore.ts');
    expect(widePlan!.allowedFiles).toContain('apps/web/src/features/workbench/Composer.test.ts');

    // 4. P1 #4: extractDiagnosticFailureExcerpt preserves early `--- FAIL:` block even when 20 passing packages follow
    const longGoTestOutput = [
      'ok  \tgithub.com/cc-agent/host/internal/adapters/claude\t0.12s',
      '--- FAIL: TestWindowsConPTYKillTree (0.04s)',
      '    pty_windows_test.go:188: expected child process exit code 0, got 1',
      'FAIL\tgithub.com/cc-agent/host/internal/pty\t0.21s',
      ...Array.from(
        { length: 28 },
        (_, i) => `ok  \tgithub.com/cc-agent/host/internal/pkg${String(i).padStart(2, '0')}\t0.05s`,
      ),
      'FAIL',
    ].join('\n');
    const excerpt = extractDiagnosticFailureExcerpt(longGoTestOutput, 900);
    expect(excerpt).toContain('--- FAIL: TestWindowsConPTYKillTree');
    expect(excerpt).toContain('pty_windows_test.go:188');
    expect(excerpt).toContain('FAIL\tgithub.com/cc-agent/host/internal/pty');

    // 5. P1 #4 & P2 #5: Implementer fast inner-loop & Reviewer static-only + incremental anti-moving-goalpost prompts
    const implPrompt = buildImplementerRolePrompt({
      projectName: 'CC-AGENT',
      branchName: 'evo/test',
      featureNode: makeView(sliceA),
      planSpec: widePlan!,
      reworkRound: 0,
    });
    expect(implPrompt).toContain('1–2 个定向测试文件或单个 Go 子包');

    const reviewerPrompt = buildReviewerRolePrompt({
      projectName: 'CC-AGENT',
      featureNode: makeView(sliceA),
      planSpec: widePlan!,
      diffStatLines: ['`apps/web/src/features/workbench/Composer.tsx` (+10/-2)'],
      diffExcerpt: '+const x = 1;',
      outOfScopeFiles: [],
      reworkRound: 1,
      priorApprovalContext: {
        approvedRound: 0,
        reworkSource: 'tester',
        reworkIssues: ['Escape key test failed'],
        deltaChangedFiles: ['apps/web/src/features/workbench/Composer.tsx'],
      },
    });
    expect(reviewerPrompt).toContain('skipSetupScript: true');
    expect(reviewerPrompt).toContain('严禁执行 `vitest` / `tsc` / `pnpm test`');
    expect(reviewerPrompt).toContain('增量复审契约（防移动球门铁律）');
    expect(reviewerPrompt).toContain('Escape key test failed');

    // 6. S-B1/S-B2/S-6.2.x: Built-in 7-state micro-specs synced, L2 co-scan prompt & selectedFindingIndices parsing
    const s621 = CC_AGENT_BUILTIN_L3_ATOMIC_SLICES.find((n) => n.microSpec?.cardId === 'S-6.2.1');
    const s622 = CC_AGENT_BUILTIN_L3_ATOMIC_SLICES.find((n) => n.microSpec?.cardId === 'S-6.2.2');
    const s623 = CC_AGENT_BUILTIN_L3_ATOMIC_SLICES.find((n) => n.microSpec?.cardId === 'S-6.2.3');
    expect(s621?.microSpec?.thresholdsAndErrors.join(' ')).toContain('30m');
    expect(s622?.microSpec?.scenarios.join(' ')).toContain('<=3');
    expect(s623?.microSpec?.thresholdsAndErrors.join(' ')).toContain('18h');
    expect(s623?.microSpec?.sevenStateMatrix.guardedDisabled).toContain('同目录未改动文件');

    const composerViews = [makeView(sliceA), makeView(sliceASibling)];
    const sibSummaries = buildSiblingMicroSpecSummaries(composerViews, composerViews[0]!);
    expect(sibSummaries[0]?.webPaths).toContain('apps/web/src/features/workbench/composer/QueueTray.tsx');
    const scannerPrompt = buildScannerRolePrompt({
      projectName: 'CC-AGENT',
      branchName: 'evo/test',
      featureNode: composerViews[0]!,
      siblingMicroSpecs: sibSummaries,
      auditDimensionTitle: '显性界面呈现',
      auditDimensionIndex: 0,
      totalDimensions: 6,
      disposalPolicy: 'review_card',
      claimedLines: [],
      existingModuleFindingLines: ['  - [open/ui_ux] 已有问题示例 (`Composer.tsx`)'],
      foundationBrief: '',
      digestMd: '',
      hotspotLines: [],
      blacklistEntries: [],
    });
    expect(scannerPrompt).toContain('同模块整批联扫范围');
    expect(scannerPrompt).toContain('QueueTray.tsx');
    expect(scannerPrompt).toContain('1–8 条，最多 8 条');
    expect(scannerPrompt).toContain('已有问题示例');

    const parsedSelected = parsePlanSpecFromText(
      `<PLAN_SPEC_JSON>{"changeKind":"bug_boundary","selectedFindingIndices":[0,2,2,-1],"title":"定选测试","rootCause":"rc","antiBandAidCheck":"ok","allowedFiles":["apps/cloud/src/hosts/hub.ts"],"nonGoals":[],"sevenStateContract":"ready","targetedTests":[]}</PLAN_SPEC_JSON>`,
    );
    expect(parsedSelected?.selectedFindingIndices).toEqual([0, 2]);

    // 7. Markdown fenced ```SCAN_REPORT_JSON ... ``` and trailing ```json schema fallback (deepseek-v4.1-flash-1214 live format)
    const fencedScanRaw = [
      '已完成只读联扫，发现 2 项真实缺陷。',
      '```SCAN_REPORT_JSON',
      '{"verdict":"NEEDS_OPTIMIZATION","healthScore":62,"summary":"发现 2 项真实缺陷","findings":[{"title":"历史斜杠指令未中和","severity":"high","surface":"boundary","filePaths":["apps/cloud/src/context/service.ts"],"evidence":"service.ts:451","description":"存在命令注入风险"},{"title":"parseUnifiedDiff 中文路径解析错乱","severity":"medium","surface":"host","filePaths":["host/internal/gitops/diff.go"],"evidence":"diff.go:131","description":"strings.Fields 拆分空格路径"}]}',
      '```',
    ].join('\n');
    const parsedFencedScan = parseScanReportFromText(fencedScanRaw);
    expect(parsedFencedScan).toBeTruthy();
    expect(parsedFencedScan!.verdict).toBe('NEEDS_OPTIMIZATION');
    expect(parsedFencedScan!.healthScore).toBe(62);
    expect(parsedFencedScan!.findings).toHaveLength(2);
    expect(stripMultiAgentTags(fencedScanRaw)).toBe('已完成只读联扫，发现 2 项真实缺陷。');

    const jsonOnlyScanRaw = [
      '诊断结论如下：',
      '```json',
      '{"verdict":"NEEDS_OPTIMIZATION","healthScore":71,"summary":"仅用 json 围栏输出","findings":[{"title":"预算截断","severity":"high","surface":"cloud","filePaths":["apps/cloud/src/context/service.ts"],"evidence":"service.ts:720","description":"desc"}]}',
      '```',
    ].join('\n');
    const parsedJsonOnlyScan = parseScanReportFromText(jsonOnlyScanRaw);
    expect(parsedJsonOnlyScan?.verdict).toBe('NEEDS_OPTIMIZATION');
    expect(parsedJsonOnlyScan?.findings).toHaveLength(1);

    // 8. Reviewer verdict parser (hasDeterministicBlocker + deferredFindings) & anti-snowball prompt contracts
    const parsedRevWithDeferred = parseReviewVerdictFromText(
      [
        '审核结论如下：',
        '```REVIEW_VERDICT_JSON',
        JSON.stringify({
          verdict: 'PASS',
          scopeOk: true,
          antiBandAidOk: true,
          hasDeterministicBlocker: false,
          summary: '主根因已收敛，次级并发边界已分流',
          issues: [],
          deferredFindings: [
            {
              title: '双失败撤销顺序协调',
              description: '原请求与撤销双失败时回滚基线可后续独立完善',
              evidence: 'apps/web/src/App.tsx:2327',
              filePaths: ['apps/web/src/App.tsx'],
              surface: 'ui_ux',
              severity: 'medium',
            },
          ],
        }),
        '```',
      ].join('\n'),
    );
    expect(parsedRevWithDeferred).toMatchObject({
      verdict: 'PASS',
      hasDeterministicBlocker: false,
    });
    expect(parsedRevWithDeferred?.deferredFindings).toHaveLength(1);
    expect(parsedRevWithDeferred?.deferredFindings?.[0]?.title).toBe('双失败撤销顺序协调');

    const parsedLegacyRev = parseReviewVerdictFromText(
      '<REVIEW_VERDICT_JSON>{"verdict":"REWORK","scopeOk":true,"antiBandAidOk":false,"summary":"legacy","issues":["fix it"]}</REVIEW_VERDICT_JSON>',
    );
    expect(parsedLegacyRev?.hasDeterministicBlocker).toBeUndefined();

    const frozenReworkReviewerPrompt = buildReviewerRolePrompt({
      projectName: 'CC-AGENT',
      featureNode: makeView(sliceA),
      planSpec: widePlan!,
      diffStatLines: ['`apps/web/src/features/workbench/Composer.tsx` (+620/-40) [本轮返工增量变更]'],
      diffExcerpt: '+const guard = true;',
      outOfScopeFiles: [],
      reworkRound: 2,
      deferredSameSliceTitles: ['已分流独立问题：>150ms 加载态与批量重试'],
      currentDiffBudget: {
        prodNetAdditions: 580,
        maxNetAdditions: 800,
        totalAdditions: 900,
        totalDeletions: 40,
      },
      priorReviewerReworkContext: {
        previousRound: 1,
        reworkIssues: ['补齐撤销保护判断'],
        deltaChangedFiles: ['apps/web/src/features/workbench/Composer.tsx'],
      },
    });
    expect(frozenReworkReviewerPrompt).toContain('本切片已分流至待修池的独立问题');
    expect(frozenReworkReviewerPrompt).toContain('已分流独立问题：>150ms 加载态与批量重试');
    expect(frozenReworkReviewerPrompt).toContain('审核返工增量验收冻结契约');
    expect(frozenReworkReviewerPrompt).toContain('最终轮防误毁沙箱规则');
    expect(frozenReworkReviewerPrompt).toContain('生产代码净增预算警戒');
    expect(frozenReworkReviewerPrompt).toContain('"hasDeterministicBlocker":false');
    expect(frozenReworkReviewerPrompt).toContain('"deferredFindings"');

    const reworkImplPrompt = buildImplementerRolePrompt({
      projectName: 'CC-AGENT',
      branchName: 'evo/test',
      featureNode: makeView(sliceA),
      planSpec: widePlan!,
      reworkRound: 1,
      reworkSource: 'reviewer',
      reworkIssues: ['补齐撤销保护判断'],
      deferredSameSliceTitles: ['已分流独立问题：>150ms 加载态与批量重试'],
      currentDiffBudget: {
        prodNetAdditions: 580,
        maxNetAdditions: 800,
        totalAdditions: 900,
        totalDeletions: 40,
      },
    });
    expect(reworkImplPrompt).toContain('本切片已分流至待修池的独立问题');
    expect(reworkImplPrompt).toContain('当前返工 Diff 预算纪律');

    // 9. Stage ⑤ Tester scope isolation, Implementer tester-rework escape hatch, Reviewer out-of-scope guard & deterministic isOutOfScopeReviewDemand
    const isTest = (p: string) =>
      /(?:^|\/)(?:__tests__|test|tests)\//.test(p) || /\.(?:test|spec)\.[a-z0-9]+$/i.test(p);
    expect(
      isOutOfScopeReviewDemand(
        [
          '请主控单独授权修复 apps/cloud/src/workflows/engine.ts:2513–2516，在 maybeSafePointReturn 读取任务后、任何回切操作前，对 task.status === cancelled 直接返回。保留 apps/cloud/test/cross-harness-boundaries.test.ts 中 Package 3b。',
        ],
        ['apps/cloud/src/quotas/routes.ts'],
        isTest,
      ),
    ).toBe(true);
    expect(
      isOutOfScopeReviewDemand(
        ['apps/cloud/src/quotas/routes.ts:412 未处理 resetAt === null'],
        ['apps/cloud/src/quotas/routes.ts'],
        isTest,
      ),
    ).toBe(false);
    expect(
      isOutOfScopeReviewDemand(
        ['quotas/routes.ts 修改导出签名导致 apps/cloud/src/index.ts 编译报错'],
        ['apps/cloud/src/quotas/routes.ts'],
        isTest,
      ),
    ).toBe(false);
    expect(
      isOutOfScopeReviewDemand(
        ['逻辑边界未覆盖空数组场景'],
        ['apps/cloud/src/quotas/routes.ts'],
        isTest,
      ),
    ).toBe(false);

    const testerScopePrompt = buildTesterRolePrompt({
      projectName: 'CC-AGENT',
      featureNode: makeView(sliceA),
      planSpec: {
        ...widePlan!,
        rootCause: 'isContradictoryFreeCodexRpc 缺少状态与重置时间保护',
        allowedFiles: ['apps/cloud/src/quotas/routes.ts'],
        nonGoals: ['手动取消后的自动恢复入口及 executor_switches 审计补写'],
      },
      touchedFiles: ['apps/cloud/src/quotas/routes.ts', 'apps/cloud/test/codex-quota-metadata.test.ts'],
      recommendedTestCommands: ['pnpm --filter @cc-agent/cloud exec vitest run test/codex-quota-metadata.test.ts'],
      reworkRound: 0,
      remainingTesterReworkRounds: 1,
      deferredSameSliceTitles: ['手动取消后自动重启任务（跨切片已入池）'],
    });
    expect(testerScopePrompt).toContain('isContradictoryFreeCodexRpc 缺少状态与重置时间保护');
    expect(testerScopePrompt).toContain('`apps/cloud/src/quotas/routes.ts`');
    expect(testerScopePrompt).toContain('手动取消后的自动恢复入口及 executor_switches 审计补写');
    expect(testerScopePrompt).toContain('手动取消后自动重启任务（跨切片已入池）');
    expect(testerScopePrompt).toContain('严禁越界造红灯');

    const testerReworkImplPrompt = buildImplementerRolePrompt({
      projectName: 'CC-AGENT',
      branchName: 'evo/test',
      featureNode: makeView(sliceA),
      planSpec: widePlan!,
      reworkRound: 1,
      reworkSource: 'tester',
      reworkIssues: ['Package 3b 失败：engine.ts 未处理 cancelled'],
      deferredSameSliceTitles: ['手动取消后自动重启任务'],
      isResumedThread: true,
    });
    expect(testerReworkImplPrompt).toContain('越界红灯单测解死锁规则');
    expect(frozenReworkReviewerPrompt).toContain('严禁越界索要修改或请求主控扩权');
  });

  it('sanitizeRoleExecutorsMap strips accidental :builtin:/native:/channel: prefixes and drops corrupted non-codex gpt-6.2-sol stubs', () => {
    const cleaned = sanitizeRoleExecutorsMap({
      scanner: {
        hostId: 'hst_win',
        harness: ':builtin:codex',
        channelId: null,
        model: 'gpt-5.4',
        effort: 'xhigh',
      },
      architect: {
        hostId: 'hst_win',
        harness: ':builtin:antigravity',
        channelId: null,
        model: 'gemini-4-carbon',
        effort: 'high',
      },
      reviewer: {
        hostId: 'hst_win',
        harness: ':builtin:antigravity',
        channelId: null,
        model: 'gpt-6.2-sol',
        effort: 'xhigh',
      },
      implementer: {
        hostId: 'hst_win',
        harness: 'channel:mch_droid',
        channelId: null,
        model: 'deepseek-v4.1-flash-1017',
        effort: 'high',
      },
    });
    expect(cleaned.scanner).toMatchObject({
      hostId: 'hst_win',
      harness: 'codex',
      channelId: null,
      model: 'gpt-5.4',
    });
    expect(cleaned.architect).toMatchObject({
      hostId: 'hst_win',
      harness: 'antigravity',
      channelId: null,
      model: 'gemini-4-carbon',
    });
    expect(cleaned.reviewer).toBeUndefined();
    expect(cleaned.implementer).toMatchObject({
      hostId: null,
      channelId: 'mch_droid',
      model: 'deepseek-v4.1-flash-1017',
    });
  });
});
