import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import {
  formatBacklogDrainAutomationPrompt,
  matchesCron,
  parseBacklogDrainAutomationSpec,
} from '../src/automations/routes.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';
import {
  canonicalProjectRepoKey,
  classifyOptimizationModuleTags,
  extractFindingConflictScopes,
  extractStructuredFindingsFromText,
  normalizeDrainModeAndConcurrency,
  parseGitNumstatOutput,
  parseGitUnifiedDiffOutput,
  pruneFallbackSlotsMatchingPrimary,
  stripStructuredFindingsTags,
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

describe('Self-Optimization Transparency, Findings Backlog & Visible UI/UX Dual-Track', () => {
  it('classifies module tags honestly and parses/sanitizes structured findings & git diffs', () => {
    // Test-only frontend edits MUST NOT claim 'ui-ux'
    expect(
      classifyOptimizationModuleTags([
        'apps/web/src/features/workbench/WebMobilePwaBoundaries.test.tsx',
      ]),
    ).toEqual(['tests']);

    // Real production frontend + test + cloud + host
    expect(
      classifyOptimizationModuleTags([
        'apps/web/src/features/workbench/composer/GoalHudPanel.tsx',
        'apps/web/src/features/workbench/composer/GoalHudPanel.test.tsx',
        'apps/cloud/src/learning/projectOptimizer.ts',
        'host/internal/gitops/worktree.go',
        'AGENTS.md',
      ]),
    ).toEqual(['ui-ux', 'cloud', 'host-go', 'tests', 'docs-rules']);

    // Structured findings extraction: strips tags from summary, rejects traversal/secret paths,
    // neutralizes embedded slash commands, and demotes fake ui_ux on test-only paths.
    const rawAssistant = [
      '完成全仓体检，建议重点改善自优化面板可读性。',
      '<OPTIMIZATION_FINDINGS_JSON>',
      '```json',
      JSON.stringify([
        {
          title: '自优化记录卡片缺少可见改动摘要 /handoff 风险测试',
          description: '自动合入后仅显示文件数，用户无法看清改动内容',
          evidence: 'AutomationsUsagePage.tsx 渲染 run.summary',
          filePaths: ['apps/web/src/features/automations/AutomationsUsagePage.tsx'],
          surface: 'ui_ux',
          severity: 'high',
          auditDimension: 'web-visible-ui-ux',
          disposalTrack: 'ui_review_card',
        },
        {
          title: '越权路径与敏感文件应被拦截',
          description: '测试路径过滤',
          filePaths: ['../outside.ts', '.env.production'],
          surface: 'cloud',
          severity: 'high',
        },
        {
          title: '纯测试文件不可冒充显性界面问题',
          description: '补充单测覆盖',
          filePaths: ['apps/web/src/features/workbench/Foo.test.tsx'],
          surface: 'ui_ux',
          severity: 'medium',
        },
      ]),
      '```',
      '</OPTIMIZATION_FINDINGS_JSON>',
    ].join('\n');

    expect(stripStructuredFindingsTags(rawAssistant)).toBe(
      '完成全仓体检，建议重点改善自优化面板可读性。',
    );
    const parsed = extractStructuredFindingsFromText(rawAssistant, 'OPTIMIZATION_FINDINGS_JSON');
    expect(parsed).toHaveLength(2);
    expect(parsed[0]!.surface).toBe('ui_ux');
    expect(parsed[0]!.disposalTrack).toBe('ui_review_card');
    expect(parsed[0]!.title).not.toContain('/handoff');
    expect(parsed[1]!.surface).toBe('tests');
    expect(parsed[1]!.disposalTrack).toBe('auto_fix');

    // Quote-resilient multi-item `<OPTIMIZATION_FINDINGS_JSON>` parsing repairs unescaped ASCII quotes inside Chinese prose
    const brokenQuotesDiscovery = [
      '全仓扫描完成：',
      '<OPTIMIZATION_FINDINGS_JSON>',
      '[{"title":"修复 "待拉取" 模型下拉空选项","description":"当字段为 "auto", 页面未刷新列表","evidence":"FeatureTreePipelinePanels.tsx","filePaths":["apps/web/src/features/automations/FeatureTreePipelinePanels.tsx"],"surface":"ui_ux","severity":"high","disposalTrack":"ui_review_card"},',
      '{"title":"HostHub 队列 "背压" 缺上限","description":"突发重放无界增长","evidence":"hub.ts","filePaths":["apps/cloud/src/hosts/hub.ts"],"surface":"cloud","severity":"medium",}]',
      '</OPTIMIZATION_FINDINGS_JSON>',
    ].join('\n');
    const repairedDiscovery = extractStructuredFindingsFromText(
      brokenQuotesDiscovery,
      'OPTIMIZATION_FINDINGS_JSON',
    );
    expect(repairedDiscovery).toHaveLength(2);
    expect(repairedDiscovery[0]!.title).toContain('待拉取');
    expect(repairedDiscovery[0]!.disposalTrack).toBe('ui_review_card');
    expect(repairedDiscovery[1]!.surface).toBe('cloud');

    // Markdown fenced ```OPTIMIZATION_FINDINGS_JSON ... ``` format is parsed & stripped cleanly
    const fencedDiscovery = [
      '四象限广度扫描完成。',
      '```OPTIMIZATION_FINDINGS_JSON',
      '[{"title":"Host diff 路径空格截断","description":"parseUnifiedDiff 使用 strings.Fields 拆分路径","evidence":"diff.go:131","filePaths":["host/internal/gitops/diff.go"],"surface":"host","severity":"medium"}]',
      '```',
    ].join('\n');
    const parsedFencedDiscovery = extractStructuredFindingsFromText(
      fencedDiscovery,
      'OPTIMIZATION_FINDINGS_JSON',
    );
    expect(parsedFencedDiscovery).toHaveLength(1);
    expect(parsedFencedDiscovery[0]!.surface).toBe('host');
    expect(stripStructuredFindingsTags(fencedDiscovery)).toBe('四象限广度扫描完成。');

    const numstat = parseGitNumstatOutput(
      '12\t3\tapps/web/src/features/workbench/GoalHudPanel.tsx\n5\t0\tapps/cloud/src/learning/projectOptimizer.ts\n',
    );
    expect(numstat).toEqual([
      { path: 'apps/web/src/features/workbench/GoalHudPanel.tsx', additions: 12, deletions: 3 },
      { path: 'apps/cloud/src/learning/projectOptimizer.ts', additions: 5, deletions: 0 },
    ]);

    const parsedDiff = parseGitUnifiedDiffOutput(
      [
        'diff --git a/apps/web/src/App.tsx b/apps/web/src/App.tsx',
        '--- a/apps/web/src/App.tsx',
        '+++ b/apps/web/src/App.tsx',
        '@@ -1,2 +1,3 @@',
        ' const a = 1;',
        '+const b = 2;',
        '-const c = 3;',
      ].join('\n'),
    );
    const appPatch = parsedDiff.get('apps/web/src/App.tsx');
    expect(appPatch?.additions).toBe(1);
    expect(appPatch?.deletions).toBe(1);
    expect(appPatch?.patch).toContain('+const b = 2;');
  });

  it('runs broad discovery backlog, 3-tier offline/commit diff, inline approval surfacing, and visible UI dual-track policy end-to-end', async () => {
    const server: RunningCloudServer = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      sessionSecret: 'test-opt-transparency-secret-32-ch!!',
      bootstrapToken: 'test-opt-bootstrap',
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
      if (
        csrfToken &&
        opts.method &&
        !['GET', 'HEAD'].includes(opts.method) &&
        !headers.authorization
      ) {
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
          body: {
            bootstrapToken: 'test-opt-bootstrap',
            username: 'admin',
            displayName: 'Admin',
          },
        },
      );
      expect(startRes.status).toBe(200);

      const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'test-opt-bootstrap',
          userId: startRes.data.userId,
          username: 'admin',
          displayName: 'Admin',
          totpSecret: startRes.data.totpSecret,
          totpCode: generateTotpCode(startRes.data.totpSecret),
        },
      });
      expect(comp.status).toBe(200);
      sessionCookie = extractCookie(comp.setCookie, 'cc_session') ?? '';
      csrfToken = comp.data.csrfToken;

      const pair = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
        method: 'POST',
        body: { labelHint: 'WIN-OPT-TEST' },
      });
      const exchanged = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pair.data.code,
          name: 'WIN-OPT-TEST',
          os: 'windows',
          arch: 'amd64',
          version: '0.4.31',
          defaultCloneRoot: 'E:\\githome',
        },
      });
      const hostId = exchanged.data.hostId;
      const deviceToken = exchanged.data.deviceToken;

      let mockDiffFiles: Array<{
        path: string;
        status: string;
        additions: number;
        deletions: number;
        patch: string;
      }> = [];
      let mockMergedSha = 'a1b2c3d4e5f6';
      let gitLogVerifyCalls: string[] = [];
      const capturedPrompts: Array<{ permissionLevel?: string; prompt: string }> = [];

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
                name: 'WIN-OPT-TEST',
                os: 'windows',
                arch: 'amd64',
                version: '0.4.31',
                lastSeq: 0,
                capabilities: [
                  'skills.catalog',
                  'learning.write',
                  'learning.write_global',
                  'session.steer',
                  'session.release_lock',
                  'git.worktree.verify',
                ],
                clis: [{ kind: 'codex', installed: true, credentialPresent: true }],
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
          if (frame.type === 'git.worktree.files') {
            ws.send(JSON.stringify(createWSFrame('git.response', { ok: true, data: [] }, { id: frame.id })));
            return;
          }
          if (frame.type === 'session.start' || frame.type === 'session.send') {
            const p = (frame.payload ?? {}) as {
              sessionId?: string;
              permissionLevel?: string;
              initialPrompt?: string;
              prompt?: string;
            };
            capturedPrompts.push({
              permissionLevel: p.permissionLevel,
              prompt: String(p.initialPrompt ?? p.prompt ?? ''),
            });
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  {
                    ok: true,
                    data: {
                      sessionId: p.sessionId ?? 'ses_mock',
                      externalThreadId: 'ext_opt_1',
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'session.close') {
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  { ok: true, data: { released: true, releasedCount: 1 } },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'git.worktree.create') {
            const p = (frame.payload ?? {}) as { taskId?: string; mode?: string };
            const taskId = String(p.taskId ?? 't-opt');
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      worktreePath: `E:\\githome\\.cc-worktrees\\cc-agent-${taskId}`,
                      branchName: `agent/${taskId}`,
                      baseBranch: 'main',
                      mode: p.mode === 'main_dir' ? 'main_dir' : 'worktree',
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'git.artifact.write') {
            const p = (frame.payload ?? {}) as { relPath?: string };
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { path: `.agents/task/${p.relPath ?? 'artifact.md'}` } },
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
                  {
                    ok: true,
                    data: {
                      files: mockDiffFiles,
                      totalAdditions,
                      totalDeletions,
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'git.worktree.verify') {
            const p = (frame.payload ?? {}) as { command?: string };
            const cmd = String(p.command ?? '');
            if (cmd.startsWith('git log')) {
              gitLogVerifyCalls.push(cmd);
              if (cmd.includes('--numstat')) {
                ws.send(
                  JSON.stringify(
                    createWSFrame(
                      'git.response',
                      {
                        ok: true,
                        data: {
                          ok: true,
                          exitCode: 0,
                          output: '9\t1\tapps/web/src/features/workbench/composer/GoalHudPanel.tsx\n',
                        },
                      },
                      { id: frame.id },
                    ),
                  ),
                );
                return;
              }
              ws.send(
                JSON.stringify(
                  createWSFrame(
                    'git.response',
                    {
                      ok: true,
                      data: {
                        ok: true,
                        exitCode: 0,
                        output: [
                          'diff --git a/apps/web/src/features/workbench/composer/GoalHudPanel.tsx b/apps/web/src/features/workbench/composer/GoalHudPanel.tsx',
                          '--- a/apps/web/src/features/workbench/composer/GoalHudPanel.tsx',
                          '+++ b/apps/web/src/features/workbench/composer/GoalHudPanel.tsx',
                          '@@ -10,2 +10,3 @@',
                          ' export function GoalHudPanel() {',
                          '+  // historical commit diff line',
                          '-  // old line',
                        ].join('\n'),
                      },
                    },
                    { id: frame.id },
                  ),
                ),
              );
              return;
            }
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { ok: true, exitCode: 0, output: 'ok' } },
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
                  {
                    ok: true,
                    data:
                      p.action === 'merge' || p.action === 'guarded_merge'
                        ? { action: 'merge', mergedHead: mockMergedSha, commitSha: mockMergedSha, cleaned: true }
                        : { action: 'discard', cleaned: true },
                  },
                  { id: frame.id },
                ),
              ),
            );
          }
        });
      });

      const projRes = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: {
          hostId,
          name: 'CC-AGENT',
          repoPath: 'E:\\githome\\cc-agent',
          defaultBranch: 'main',
          safeCommands: ['pnpm protocol:check', 'pnpm typecheck'],
        },
      });
      expect(projRes.status).toBe(201);
      const projectId = projRes.data.id;

      // Configure optimizer: general auto_merge_low_risk + explicit uiDisposalPolicy = review_card (default)
      const cfgRes = await apiJson<{
        config: { disposalPolicy: string; uiDisposalPolicy: string };
      }>(`/api/learnings/projects/${projectId}/optimizer`, {
        method: 'POST',
        body: {
          enabled: true,
          executionMode: 'isolated_worktree',
          disposalPolicy: 'auto_merge_low_risk',
          uiDisposalPolicy: 'review_card',
          verifyCommands: ['pnpm protocol:check'],
          primaryExecutor: { harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' },
        },
      });
      expect(cfgRes.status).toBe(200);
      expect(cfgRes.data.config.disposalPolicy).toBe('auto_merge_low_risk');
      expect(cfgRes.data.config.uiDisposalPolicy).toBe('review_card');

      const waitForRun = async (runId: string, expectedStatuses: string[]) => {
        for (let i = 0; i < 60; i++) {
          const res = await apiJson<{
            runs: Array<{
              id: string;
              status: string;
              runKind: string;
              aiSummary: string | null;
              moduleTags: string[];
              touchedFiles: string[];
              resolvedFindingIds: string[];
              discoveredFindingsCount: number;
              pendingToolApproval: { approvalId: string; title: string } | null;
              mergedCommitSha: string | null;
              summary: string;
              candidateTaskId: string | null;
              sessionId: string | null;
              gateReport: Record<string, unknown>;
            }>;
          }>(`/api/learnings/projects/${projectId}/optimizer`);
          const found = res.data.runs.find((r) => r.id === runId);
          if (found && expectedStatuses.includes(found.status)) {
            return found;
          }
          await new Promise((r) => setTimeout(r, 40));
        }
        throw new Error(`Timed out waiting for run ${runId}`);
      };

      // 1. Broad Multi-Dimension Discovery Scan -> populates Findings Backlog
      const discStart = await apiJson<{
        run: { id: string; candidateTaskId: string; sessionId: string; runKind: string };
      }>(`/api/learnings/projects/${projectId}/discover-findings`, {
        method: 'POST',
        body: {},
      });
      expect(discStart.status).toBe(201);
      expect(discStart.data.run.runKind).toBe('broad_discovery');
      expect(capturedPrompts[capturedPrompts.length - 1]?.permissionLevel).toBe('auto_in_worktree');

      const discFindingsPayload = [
        {
          title: '工作台 Goal 状态栏失败时缺少重试引导按钮',
          description: '在 GoalHudPanel 暂停态补充显性重试按钮与原因摘要',
          evidence: 'GoalHudPanel.tsx renderPausedBar',
          filePaths: ['apps/web/src/features/workbench/composer/GoalHudPanel.tsx'],
          surface: 'ui_ux',
          severity: 'high',
          auditDimension: 'web-visible-ui-ux',
          disposalTrack: 'ui_review_card',
        },
        {
          title: 'HostHub 断连重放队列缺少背压上限保护',
          description: '限制单主机 pending replay 缓冲长度防止内存峰值',
          evidence: 'apps/cloud/src/hosts/hub.ts replayQueue',
          filePaths: ['apps/cloud/src/hosts/hub.ts'],
          surface: 'cloud',
          severity: 'high',
          auditDimension: 'cloud-reliability',
          disposalTrack: 'auto_fix',
        },
        // Duplicate of #1 to verify fingerprint/semantic deduplication
        {
          title: '工作台 Goal 状态栏失败时缺少重试引导按钮',
          description: '重复项应被去重',
          evidence: 'GoalHudPanel.tsx',
          filePaths: ['apps/web/src/features/workbench/composer/GoalHudPanel.tsx'],
          surface: 'ui_ux',
          severity: 'high',
        },
      ];

      hostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            hostId,
            taskId: discStart.data.run.candidateTaskId,
            sessionId: discStart.data.run.sessionId,
            seq: 1,
            eventType: 'message',
            payload: {
              role: 'assistant',
              text: `全仓扫描完成，发现 2 项核心可优化点。\n<OPTIMIZATION_FINDINGS_JSON>\n${JSON.stringify(discFindingsPayload)}\n</OPTIMIZATION_FINDINGS_JSON>`,
            },
          }),
        ),
      );
      hostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            hostId,
            taskId: discStart.data.run.candidateTaskId,
            sessionId: discStart.data.run.sessionId,
            seq: 2,
            eventType: 'status',
            payload: { status: 'idle', turn: 'completed' },
          }),
        ),
      );

      const settledDisc = await waitForRun(discStart.data.run.id, ['clean_noop', 'gate_failed']);
      expect(settledDisc.status).toBe('clean_noop');
      expect(settledDisc.discoveredFindingsCount).toBe(2);
      expect(settledDisc.aiSummary).toContain('全仓扫描完成');
      expect(settledDisc.aiSummary).not.toContain('OPTIMIZATION_FINDINGS_JSON');

      const findingsList1 = await apiJson<{
        items: Array<{
          id: string;
          surface: string;
          disposalTrack: string;
          status: string;
          title: string;
        }>;
        summary: { open: number; openBySurface: Record<string, number> };
      }>(`/api/learnings/projects/${projectId}/findings`);
      expect(findingsList1.status).toBe(200);
      expect(findingsList1.data.summary.open).toBe(2);
      expect(findingsList1.data.summary.openBySurface.ui_ux).toBe(1);
      expect(findingsList1.data.summary.openBySurface.cloud).toBe(1);

      const uiFinding = findingsList1.data.items.find((f) => f.surface === 'ui_ux')!;
      const cloudFinding = findingsList1.data.items.find((f) => f.surface === 'cloud')!;

      // 2. Visible UI Track (`web-visible-ui-ux`): test-only diff MUST be intercepted by Gate 2
      //    AND release the claimed finding back to `open`!
      mockDiffFiles = [
        {
          path: 'apps/web/src/features/workbench/composer/GoalHudPanel.test.tsx',
          status: 'modified',
          additions: 15,
          deletions: 0,
          patch: '@@ -1,1 +1,2 @@\n+// test only edit',
        },
      ];
      const testOnlyUiRun = await apiJson<{
        run: { id: string; candidateTaskId: string; sessionId: string; disposalPolicy: string };
      }>(`/api/learnings/projects/${projectId}/optimize-run`, {
        method: 'POST',
        body: { findingIds: [uiFinding.id], auditDimensionSlug: 'web-visible-ui-ux' },
      });
      expect(testOnlyUiRun.status).toBe(201);
      expect(testOnlyUiRun.data.run.disposalPolicy).toBe('review_card');

      // Verify inline sandbox tool_permission approval surfacing while running!
      await server.dbHandle.executeRaw(
        `INSERT INTO approvals (id, task_id, session_id, host_id, harness, rpc_request_id, category, title, command_text, status)
         VALUES ('apr_sandbox_tool_1', '${testOnlyUiRun.data.run.candidateTaskId}', '${testOnlyUiRun.data.run.sessionId}', '${hostId}', 'codex', 'rpc_tool_1', 'tool_permission', '运行前端回归测试', 'pnpm --filter @cc-agent/web exec vitest run', 'pending');`,
      );
      const liveOptStatus = await apiJson<{
        optimizationRuns: Array<{
          id: string;
          pendingToolApproval: { approvalId: string; title: string; commandText: string } | null;
        }>;
      }>(`/api/learnings/self-optimization?projectId=${encodeURIComponent(projectId)}`);
      const liveRun = liveOptStatus.data.optimizationRuns.find(
        (r) => r.id === testOnlyUiRun.data.run.id,
      );
      expect(liveRun?.pendingToolApproval?.approvalId).toBe('apr_sandbox_tool_1');
      expect(liveRun?.pendingToolApproval?.title).toBe('运行前端回归测试');

      hostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            hostId,
            taskId: testOnlyUiRun.data.run.candidateTaskId,
            sessionId: testOnlyUiRun.data.run.sessionId,
            seq: 3,
            eventType: 'status',
            payload: { status: 'idle', turn: 'completed' },
          }),
        ),
      );
      const settledTestOnly = await waitForRun(testOnlyUiRun.data.run.id, [
        'gate_failed',
        'review_ready',
        'auto_merged',
      ]);
      expect(settledTestOnly.status).toBe('gate_failed');
      expect(settledTestOnly.summary).toContain('未修改任何前端生产组件/样式文件');

      // Claimed UI finding MUST be released back to `open` with `attemptCount: 1`
      const afterFailFindings = await apiJson<{
        items: Array<{ id: string; status: string; attemptCount: number; lastError: string | null }>;
      }>(`/api/learnings/projects/${projectId}/findings`);
      const releasedUi = afterFailFindings.data.items.find((f) => f.id === uiFinding.id)!;
      expect(releasedUi.status).toBe('open');
      expect(releasedUi.attemptCount).toBe(1);
      expect(releasedUi.lastError).toContain('未修改任何前端生产组件/样式文件');

      // 3. Visible UI Track with REAL production UI edit -> passes all 4 gates and holds in
      //    `review_ready` (due to `uiDisposalPolicy: 'review_card'`), then manual merge resolves finding!
      mockDiffFiles = [
        {
          path: 'apps/web/src/features/workbench/composer/GoalHudPanel.tsx',
          status: 'modified',
          additions: 18,
          deletions: 2,
          patch: '@@ -20,2 +20,4 @@\n+  <button>重试 Goal</button>',
        },
        {
          path: 'apps/web/src/features/workbench/composer/GoalHudPanel.test.tsx',
          status: 'modified',
          additions: 12,
          deletions: 0,
          patch: '@@ -1,1 +1,3 @@\n+  expect(btn).toBeTruthy();',
        },
      ];
      mockMergedSha = 'face1234abcd';
      const realUiRun = await apiJson<{
        run: { id: string; candidateTaskId: string; sessionId: string; disposalPolicy: string };
      }>(`/api/learnings/projects/${projectId}/optimize-run`, {
        method: 'POST',
        body: { findingIds: [uiFinding.id], auditDimensionSlug: 'web-visible-ui-ux' },
      });
      expect(realUiRun.status).toBe(201);
      expect(realUiRun.data.run.disposalPolicy).toBe('review_card');

      hostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            hostId,
            taskId: realUiRun.data.run.candidateTaskId,
            sessionId: realUiRun.data.run.sessionId,
            seq: 4,
            eventType: 'message',
            payload: {
              role: 'assistant',
              text:
                '为 GoalHudPanel 异常暂停态增加了显性「重试 Goal」按钮与组件单测。\n<DEFERRED_FINDINGS_JSON>' +
                JSON.stringify([
                  {
                    title: 'WorkflowPage 失败步骤卡片缺少日志复制按钮',
                    description: '顺带发现可增强交互体验',
                    evidence: 'WorkflowPage.tsx stepCard',
                    filePaths: ['apps/web/src/features/workflows/WorkflowPage.tsx'],
                    surface: 'ui_ux',
                    severity: 'medium',
                    auditDimension: 'web-visible-ui-ux',
                    disposalTrack: 'ui_review_card',
                  },
                ]) +
                '</DEFERRED_FINDINGS_JSON>',
            },
          }),
        ),
      );
      hostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            hostId,
            taskId: realUiRun.data.run.candidateTaskId,
            sessionId: realUiRun.data.run.sessionId,
            seq: 5,
            eventType: 'status',
            payload: { status: 'idle', turn: 'completed' },
          }),
        ),
      );

      const settledRealUi = await waitForRun(realUiRun.data.run.id, [
        'review_ready',
        'auto_merged',
        'gate_failed',
      ]);
      expect(settledRealUi.status).toBe('review_ready');
      expect(settledRealUi.moduleTags).toEqual(['ui-ux', 'tests']);
      expect(settledRealUi.discoveredFindingsCount).toBe(1);
      expect(settledRealUi.aiSummary).toContain('重试 Goal');
      expect(settledRealUi.aiSummary).not.toContain('DEFERRED_FINDINGS_JSON');

      // Manual merge -> resolves `uiFinding` with `resolvedCommitSha`
      const mergeRes = await apiJson<{
        run: { status: string; mergedCommitSha: string; resolvedFindingIds: string[] };
      }>(`/api/learnings/optimization-runs/${realUiRun.data.run.id}/dispose`, {
        method: 'POST',
        body: { action: 'merge' },
      });
      expect(mergeRes.status).toBe(200);
      expect(mergeRes.data.run.status).toBe('merged_manual');
      expect(mergeRes.data.run.mergedCommitSha).toBe('face1234abcd');
      expect(mergeRes.data.run.resolvedFindingIds).toContain(uiFinding.id);

      const findingsAfterUiMerge = await apiJson<{
        items: Array<{ id: string; status: string; resolvedCommitSha: string | null; title: string }>;
      }>(`/api/learnings/projects/${projectId}/findings`);
      expect(
        findingsAfterUiMerge.data.items.find((f) => f.id === uiFinding.id)?.status,
      ).toBe('resolved');
      expect(
        findingsAfterUiMerge.data.items.find((f) => f.id === uiFinding.id)?.resolvedCommitSha,
      ).toBe('face1234abcd');
      // Deferred finding emitted during sandbox repair MUST also be persisted in Backlog!
      expect(
        findingsAfterUiMerge.data.items.some((f) =>
          f.title.includes('WorkflowPage 失败步骤卡片缺少日志复制按钮'),
        ),
      ).toBe(true);

      // 4. Backend `cloud` finding auto-merges under `auto_merge_low_risk`, persists `diffSnapshot`,
      //    and remains readable OFFLINE after host disconnects!
      mockDiffFiles = [
        {
          path: 'apps/cloud/src/hosts/hub.ts',
          status: 'modified',
          additions: 14,
          deletions: 2,
          patch: '@@ -12,2 +12,5 @@\n+const MAX_REPLAY_QUEUE = 512;',
        },
      ];
      mockMergedSha = 'deadbeef9999';
      const cloudRun = await apiJson<{
        run: { id: string; candidateTaskId: string; sessionId: string; disposalPolicy: string };
      }>(`/api/learnings/projects/${projectId}/optimize-run`, {
        method: 'POST',
        body: { findingIds: [cloudFinding.id], auditDimensionSlug: 'cloud-reliability' },
      });
      expect(cloudRun.status).toBe(201);
      expect(cloudRun.data.run.disposalPolicy).toBe('auto_merge_low_risk');

      hostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            hostId,
            taskId: cloudRun.data.run.candidateTaskId,
            sessionId: cloudRun.data.run.sessionId,
            seq: 6,
            eventType: 'message',
            payload: { role: 'assistant', text: '为 HostHub 增加重放队列背压上限 MAX_REPLAY_QUEUE' },
          }),
        ),
      );
      hostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            hostId,
            taskId: cloudRun.data.run.candidateTaskId,
            sessionId: cloudRun.data.run.sessionId,
            seq: 7,
            eventType: 'status',
            payload: { status: 'idle', turn: 'completed' },
          }),
        ),
      );
      const settledCloud = await waitForRun(cloudRun.data.run.id, [
        'auto_merged',
        'review_ready',
        'gate_failed',
      ]);
      expect(settledCloud.status).toBe('auto_merged');
      expect(settledCloud.moduleTags).toEqual(['cloud']);
      expect(settledCloud.summary).toContain('MAX_REPLAY_QUEUE');

      // 5. Tier-3 Historical Merged Commit Diff Fallback (pre-snapshot run with mergedCommitSha)
      await server.dbHandle.executeRaw(
        `INSERT INTO project_optimization_runs (id, project_id, host_id, audit_dimension, harness, model, status, disposal_policy, touched_files_count, additions, deletions, gate_report_json, summary, merged_commit_sha)
         VALUES ('por_hist_commit_1', '${projectId}', '${hostId}', 'web-pwa-ux', 'codex', 'gpt-5.4', 'auto_merged', 'auto_merge_low_risk', 1, 9, 1, '{"gate1Diff":{"passed":true,"touchedFiles":["apps/web/src/features/workbench/composer/GoalHudPanel.tsx"]}}'::jsonb, '历史自动合入记录', '6cd3c8e50a80');`,
      );
      gitLogVerifyCalls = [];
      const histDiffRes = await apiJson<{
        source?: string;
        cleaned?: boolean;
        files: Array<{ path: string; patch: string }>;
      }>('/api/learnings/optimization-runs/por_hist_commit_1/diff');
      expect(histDiffRes.status).toBe(200);
      expect(histDiffRes.data.cleaned).toBe(false);
      expect(histDiffRes.data.source).toBe('commit');
      expect(histDiffRes.data.files[0]?.path).toBe(
        'apps/web/src/features/workbench/composer/GoalHudPanel.tsx',
      );
      expect(histDiffRes.data.files[0]?.patch).toContain('historical commit diff line');
      expect(gitLogVerifyCalls.some((c) => c.includes('-m --first-parent --numstat'))).toBe(true);
      expect(gitLogVerifyCalls.some((c) => c.includes('-m --first-parent -p'))).toBe(true);

      // Disconnect host -> Tier-2 snapshot diff MUST still work offline!
      hostWs!.close();
      await new Promise((r) => setTimeout(r, 150));

      const offlineSnapshotDiff = await apiJson<{
        source?: string;
        cleaned?: boolean;
        files: Array<{ path: string; patch: string }>;
      }>(`/api/learnings/optimization-runs/${cloudRun.data.run.id}/diff`);
      expect(offlineSnapshotDiff.status).toBe(200);
      expect(offlineSnapshotDiff.data.cleaned).toBe(false);
      expect(offlineSnapshotDiff.data.source).toBe('snapshot');
      expect(offlineSnapshotDiff.data.files[0]?.patch).toContain('MAX_REPLAY_QUEUE');

      // Pre-snapshot uncached historical run while host is offline -> honest `offlineHost: true`
      await server.dbHandle.executeRaw(
        `INSERT INTO project_optimization_runs (id, project_id, host_id, audit_dimension, harness, model, status, disposal_policy, touched_files_count, additions, deletions, gate_report_json, summary, merged_commit_sha)
         VALUES ('por_hist_offline_2', '${projectId}', '${hostId}', 'cloud-reliability', 'codex', 'gpt-5.4', 'auto_merged', 'auto_merge_low_risk', 1, 5, 0, '{}'::jsonb, '历史记录离线测试', '890709da1122');`,
      );
      const offlineMissDiff = await apiJson<{
        cleaned?: boolean;
        offlineHost?: boolean;
        files: unknown[];
      }>('/api/learnings/optimization-runs/por_hist_offline_2/diff');
      expect(offlineMissDiff.status).toBe(200);
      expect(offlineMissDiff.data.cleaned).toBe(true);
      expect(offlineMissDiff.data.offlineHost).toBe(true);

      // Dismiss & Reopen finding via PATCH route
      const deferredFinding = findingsAfterUiMerge.data.items.find((f) =>
        f.title.includes('WorkflowPage'),
      )!;
      const dismissRes = await apiJson<{ finding: { status: string } }>(
        `/api/learnings/optimization-findings/${deferredFinding.id}`,
        { method: 'PATCH', body: { status: 'dismissed' } },
      );
      expect(dismissRes.status).toBe(200);
      expect(dismissRes.data.finding.status).toBe('dismissed');
      const reopenRes = await apiJson<{ finding: { status: string } }>(
        `/api/learnings/optimization-findings/${deferredFinding.id}`,
        { method: 'PATCH', body: { status: 'open' } },
      );
      expect(reopenRes.status).toBe(200);
      expect(reopenRes.data.finding.status).toBe('open');
    } finally {
      if (hostWs && hostWs.readyState === WebSocket.OPEN) {
        hostWs.close();
      }
      await server.close();
    }
  }, 30_000);

  it('honors roleExecutors.scanner + 1-time fallback retry in broad discovery and triggers system:cron low-watermark auto refill with 18h anti-loop cooldown', async () => {
    const server: RunningCloudServer = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      sessionSecret: 'test-cron-refill-secret-32-chars!!',
      bootstrapToken: 'test-cron-refill-boot',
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
          body: { bootstrapToken: 'test-cron-refill-boot', username: 'admin', displayName: 'Admin' },
        },
      );
      const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'test-cron-refill-boot',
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
        body: { labelHint: 'CRON-REFILL-HOST' },
      });
      const exchanged = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pair.data.code,
          name: 'CRON-REFILL-HOST',
          os: 'darwin',
          arch: 'arm64',
          version: '0.4.34',
          defaultCloneRoot: '/tmp/repos',
        },
      });
      const hostId = exchanged.data.hostId;
      const deviceToken = exchanged.data.deviceToken;

      let seq = 1;
      const startedSessions: Array<{ harness: string; model: string; taskId: string; sessionId: string }> = [];
      const syncRemoteFlags: boolean[] = [];
      let scriptQueue: Array<{ status?: 'idle' | 'failed'; text: string }> = [
        // 1st broad_discovery attempt (on roleExecutors.scanner = claude/claude-opus-4-6) fails -> triggers 1-time fallback retry!
        { status: 'failed', text: '' },
        // Retry attempt (on fallback codex/gpt-5.4) completes cleanly with 0 findings (clean repo)
        { status: 'idle', text: '全仓检查完毕，暂无新问题。<OPTIMIZATION_FINDINGS_JSON>[]</OPTIMIZATION_FINDINGS_JSON>' },
      ];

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
                name: 'CRON-REFILL-HOST',
                os: 'darwin',
                arch: 'arm64',
                version: '0.4.34',
                lastSeq: 0,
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
          if (frame.type === 'git.worktree.files') {
            ws.send(JSON.stringify(createWSFrame('git.response', { ok: true, data: [] }, { id: frame.id })));
            return;
          }
          if (frame.type === 'git.worktree.create') {
            const p = (frame.payload ?? {}) as { taskId?: string; syncRemote?: boolean };
            syncRemoteFlags.push(Boolean(p.syncRemote));
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      worktreePath: `/tmp/.cc-worktrees/${p.taskId}`,
                      branchName: `disc/${p.taskId}`,
                      baseBranch: 'main',
                      mode: 'worktree',
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'git.worktree.finish') {
            ws.send(
              JSON.stringify(
                createWSFrame('git.response', { ok: true, data: { action: 'discard', cleaned: true } }, { id: frame.id }),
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
            };
            const sid = p.sessionId ?? `ses_${seq}`;
            startedSessions.push({
              harness: String(p.harness ?? ''),
              model: String(p.model ?? ''),
              taskId: String(p.taskId ?? ''),
              sessionId: sid,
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
              setTimeout(() => {
                if (nextStep.text) {
                  ws.send(
                    JSON.stringify(
                      createWSFrame('host.event', {
                        hostId,
                        taskId: p.taskId,
                        sessionId: sid,
                        seq: seq++,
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
                      seq: seq++,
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
      const projectId = projRes.data.id;

      await apiJson(`/api/learnings/projects/${projectId}/optimizer`, {
        method: 'POST',
        body: {
          enabled: true,
          executionMode: 'isolated_worktree',
          disposalPolicy: 'auto_merge_low_risk',
          pipelineMode: 'multi_agent_6role',
          syncRemoteBeforeRun: true,
          primaryExecutor: { harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' },
          fallbackExecutors: [
            { harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' },
          ],
          roleExecutors: {
            scanner: { harness: 'claude', channelId: null, model: 'claude-opus-4-6', effort: 'high' },
          },
          verifyCommands: ['pnpm protocol:check'],
        },
      });

      // Provision resident feedback session & scheduled automation via API
      const selfOptInit = await apiJson<{
        task: { id: string } | null;
        automation: { id: string } | null;
      }>(`/api/learnings/self-optimization?projectId=${encodeURIComponent(projectId)}`);
      expect(selfOptInit.status).toBe(200);
      const residentAutoId = selfOptInit.data.automation?.id;
      expect(residentAutoId).toBeTruthy();

      // 1st real `AutomationScheduler` `system:cron` wakeup with 0 open findings (< 4) ->
      // MUST auto-trigger `broad_discovery` on `roleExecutors.scanner` (claude/claude-opus-4-6),
      // fail once, automatically retry on fallback (codex/gpt-5.4), and settle `clean_noop`!
      await server.dbHandle.executeRaw(
        `UPDATE automations SET enabled = TRUE, run_at = NOW() - INTERVAL '1 second' WHERE id = '${residentAutoId}';`,
      );

      let settledRun: {
        id: string;
        auditDimension: string;
        runKind?: string;
        status: string;
        model: string;
        gateReport?: Record<string, unknown>;
      } | undefined;
      for (let i = 0; i < 160; i++) {
        const r = await apiJson<{ runs: Array<NonNullable<typeof settledRun>> }>(
          `/api/learnings/projects/${projectId}/optimizer`,
        );
        const hit = r.data.runs.find(
          (x) =>
            x.auditDimension === 'global-broad-discovery' &&
            ['clean_noop', 'gate_failed'].includes(x.status),
        );
        if (hit) {
          settledRun = hit;
          break;
        }
        await new Promise((res) => setTimeout(res, 100));
      }
      expect(settledRun).toBeTruthy();
      expect(syncRemoteFlags[0]).toBe(true);
      expect(startedSessions[0]).toMatchObject({ harness: 'claude', model: 'claude-opus-4-6' });
      expect(settledRun?.auditDimension).toBe('global-broad-discovery');
      expect(settledRun?.runKind).toBe('broad_discovery');
      expect(settledRun?.status).toBe('clean_noop');
      expect(settledRun?.model).toBe('gpt-5.4');
      expect(settledRun?.gateReport?.discoveryRetryCount).toBe(1);
      expect(startedSessions.length).toBe(2);

      // 2nd immediate real `system:cron` wakeup (open findings STILL 0 < 4!):
      // MUST honor 18h BROAD_DISCOVERY_COOLDOWN_MS and run normal 6-role Feature Tree scan instead of looping!
      scriptQueue = [];
      await server.dbHandle.executeRaw(
        `UPDATE automations SET enabled = TRUE, run_at = NOW() - INTERVAL '1 second' WHERE id = '${residentAutoId}';`,
      );

      let run2:
        | { id: string; auditDimension: string; runKind?: string; featureNodeKey: string | null }
        | undefined;
      for (let i = 0; i < 160; i++) {
        const afterCron2 = await apiJson<{
          runs: Array<{ id: string; auditDimension: string; runKind?: string; featureNodeKey: string | null }>;
        }>(`/api/learnings/projects/${projectId}/optimizer`);
        const hit = afterCron2.data.runs.find((r) => r.id !== settledRun!.id);
        if (hit) {
          run2 = hit;
          break;
        }
        await new Promise((res) => setTimeout(res, 100));
      }
      expect(run2).toBeTruthy();
      expect(run2?.auditDimension).not.toBe('global-broad-discovery');
      expect(run2?.runKind).toBe('sandbox_repair');
      expect(run2?.featureNodeKey).toBeTruthy();
    } finally {
      if (hostWs && hostWs.readyState === WebSocket.OPEN) {
        hostWs.close();
      }
      await server.close();
    }
  }, 45_000);

  it('supports batch finding status transitions (with in_progress & cross-project safety), >80 findings listing without truncation, and sequential batch learning apply/archive', async () => {
    const server: RunningCloudServer = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      sessionSecret: 'test-batch-triage-secret-32-chars!!',
      bootstrapToken: 'test-batch-bootstrap',
      publicOrigin: 'http://localhost:5173',
      enableAutoResidentBootstrap: false,
    });

    let sessionCookie = '';
    let csrfToken = '';
    const apiJson = async <T,>(
      pathname: string,
      opts: { method?: string; body?: unknown } = {},
    ): Promise<{ status: number; data: T; setCookie: string | null }> => {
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
    };

    try {
      const startRes = await apiJson<{ userId: string; totpSecret: string }>(
        '/api/auth/bootstrap/start',
        {
          method: 'POST',
          body: {
            bootstrapToken: 'test-batch-bootstrap',
            username: 'admin',
            displayName: 'Admin',
          },
        },
      );
      expect(startRes.status).toBe(200);
      const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'test-batch-bootstrap',
          userId: startRes.data.userId,
          username: 'admin',
          displayName: 'Admin',
          totpSecret: startRes.data.totpSecret,
          totpCode: generateTotpCode(startRes.data.totpSecret),
        },
      });
      expect(comp.status).toBe(200);
      sessionCookie = extractCookie(comp.setCookie, 'cc_session') ?? '';
      csrfToken = comp.data.csrfToken;

      const pair = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
        method: 'POST',
        body: { labelHint: 'BATCH-HOST' },
      });
      const exchanged = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pair.data.code,
          name: 'BATCH-HOST',
          os: 'darwin',
          arch: 'arm64',
          version: '0.4.35',
          defaultCloneRoot: '/repos',
        },
      });
      const hostId = exchanged.data.hostId;
      const deviceToken = exchanged.data.deviceToken;

      // Connect a minimal online mock host just to register RepoA & RepoB via POST /api/projects,
      // then disconnect so subsequent learning batch-action tests offlinePendingCount honestly.
      let projARes: { status: number; data: { id: string } };
      let projBRes: { status: number; data: { id: string } };
      {
        let setupWs: WebSocket | null = null;
        try {
          await new Promise<void>((resolve, reject) => {
            const ws = new WebSocket(`${server.wsUrl}/ws/host`, {
              headers: { authorization: `Bearer ${deviceToken}` },
            });
            setupWs = ws;
            ws.on('open', () => {
              ws.send(
                JSON.stringify(
                  createWSFrame('host.hello', {
                    hostId,
                    name: 'BATCH-HOST',
                    os: 'darwin',
                    arch: 'arm64',
                    version: '0.4.35',
                    capabilities: [],
                    clis: [],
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
              if (frame.type === 'git.worktree.files') {
                ws.send(JSON.stringify(createWSFrame('git.response', { ok: true, data: [] }, { id: frame.id })));
                return;
              }
            });
          });
          projARes = await apiJson<{ id: string }>('/api/projects', {
            method: 'POST',
            body: { hostId, name: 'RepoA', repoPath: '/repos/repo-a', defaultBranch: 'main' },
          });
          projBRes = await apiJson<{ id: string }>('/api/projects', {
            method: 'POST',
            body: { hostId, name: 'RepoB', repoPath: '/repos/repo-b', defaultBranch: 'main' },
          });
        } finally {
          if (setupWs && setupWs.readyState === WebSocket.OPEN) {
            setupWs.close();
          }
        }
        for (let i = 0; i < 40; i++) {
          const h = await apiJson<{ items: Array<{ id: string; online: boolean }> }>('/api/hosts');
          if (!h.data.items.find((x) => x.id === hostId)?.online) break;
          await new Promise((r) => setTimeout(r, 25));
        }
      }
      expect(projARes.status).toBe(201);
      expect(projBRes.status).toBe(201);
      const projA = projARes.data.id;
      const projB = projBRes.data.id;

      // Seed 95 open findings in RepoA (1 poisoned, 1 in_progress) + 1 open finding in RepoB
      const repoKeyA = canonicalProjectRepoKey({ id: projA, name: 'RepoA', repoPath: '/repos/repo-a' });
      const repoKeyB = canonicalProjectRepoKey({ id: projB, name: 'RepoB', repoPath: '/repos/repo-b' });
      for (let i = 1; i <= 95; i++) {
        const sev = i <= 10 ? 'high' : i <= 30 ? 'medium' : 'low';
        const status = i === 1 ? 'in_progress' : 'open';
        const attempts = i === 2 ? 3 : 0;
        await server.dbHandle.executeRaw(
          `INSERT INTO project_optimization_findings (id, project_id, canonical_repo_key, audit_dimension, surface, severity, fingerprint, title, description, evidence, file_paths_json, disposal_track, status, attempt_count, last_error)
           VALUES ('pof_a_${i}', '${projA}', '${repoKeyA}', 'cloud-reliability', 'cloud', '${sev}', 'fp_a_${i}', '问题 #${i}', '描述 #${i}', 'ev #${i}', '[]', 'auto_fix', '${status}', ${attempts}, ${attempts >= 3 ? "'多次超时'" : 'NULL'});`,
        );
      }
      await server.dbHandle.executeRaw(
        `INSERT INTO project_optimization_findings (id, project_id, canonical_repo_key, audit_dimension, surface, severity, fingerprint, title, description, evidence, file_paths_json, disposal_track, status, attempt_count)
         VALUES ('pof_b_1', '${projB}', '${repoKeyB}', 'cloud-reliability', 'cloud', 'high', 'fp_b_1', '他项目问题', '描述', 'ev', '[]', 'auto_fix', 'open', 0);`,
      );

      // 1. Default listing returns all 95 items (no longer truncated at 80) + accurate severity/poisoned summary
      const listRes = await apiJson<{
        items: Array<{ id: string }>;
        summary: {
          total: number;
          open: number;
          inProgress: number;
          openBySeverity?: { high: number; medium: number; low: number };
          openPoisonedCount?: number;
        };
      }>(`/api/learnings/projects/${projA}/findings`);
      expect(listRes.status).toBe(200);
      expect(listRes.data.items).toHaveLength(95);
      expect(listRes.data.summary.open).toBe(94);
      expect(listRes.data.summary.inProgress).toBe(1);
      expect(listRes.data.summary.openBySeverity).toEqual({ high: 9, medium: 20, low: 65 });
      expect(listRes.data.summary.openPoisonedCount).toBe(1);

      // 2. Batch dismiss protects in_progress (`pof_a_1`) and cross-project (`pof_b_1`), dismisses `pof_a_2` & `pof_a_3`
      const batchDismiss = await apiJson<{
        updatedIds: string[];
        skipped: Array<{ id: string; reason: string }>;
        updatedCount: number;
        skippedCount: number;
        summary: { open: number; dismissed: number };
      }>(`/api/learnings/projects/${projA}/findings/batch-status`, {
        method: 'POST',
        body: {
          findingIds: ['pof_a_1', 'pof_a_2', 'pof_a_3', 'pof_b_1'],
          status: 'dismissed',
        },
      });
      expect(batchDismiss.status).toBe(200);
      expect(batchDismiss.data.updatedCount).toBe(2);
      expect(batchDismiss.data.updatedIds.sort()).toEqual(['pof_a_2', 'pof_a_3']);
      expect(batchDismiss.data.skippedCount).toBe(2);
      expect(batchDismiss.data.skipped.map((s) => s.id).sort()).toEqual(['pof_a_1', 'pof_b_1']);
      expect(batchDismiss.data.summary.dismissed).toBe(2);

      // 3. Batch reopen resets poisoned `attemptCount` and `lastError`
      const batchReopen = await apiJson<{
        updatedCount: number;
        summary: { openPoisonedCount?: number; dismissed: number };
      }>(`/api/learnings/projects/${projA}/findings/batch-status`, {
        method: 'POST',
        body: { findingIds: ['pof_a_2'], status: 'open' },
      });
      expect(batchReopen.status).toBe(200);
      expect(batchReopen.data.updatedCount).toBe(1);
      expect(batchReopen.data.summary.openPoisonedCount).toBe(0);
      expect(batchReopen.data.summary.dismissed).toBe(1);

      // 4. Batch learning apply & archive (sequential, idempotent, honest offlinePendingCount)
      const lrn1 = await apiJson<{ item: { id: string } }>('/api/learnings', {
        method: 'POST',
        body: {
          scope: 'project',
          category: 'project_rule',
          projectId: projA,
          kind: 'rule',
          slug: 'security-cloud-boundary',
          title: '云端服务严禁直接访问本地文件系统',
          targetPath: '.agents/rules/security-cloud-boundary.md',
          problemSummary: '云端直接调用 fs 读取宿主机仓库',
          fixSummary: '统一改为 HostHub WSS 帧协议',
          contentMarkdown: '# Cloud Boundary\n- Never use node:fs on repoPath',
          apply: false,
        },
      });
      const lrn2 = await apiJson<{ item: { id: string } }>('/api/learnings', {
        method: 'POST',
        body: {
          scope: 'project',
          category: 'project_skill',
          projectId: projA,
          kind: 'skill',
          slug: 'mobile-viewport-audit',
          title: '移动端 320px 视口溢出专项排查技能',
          targetPath: '.agents/skills/mobile-viewport-audit/SKILL.md',
          problemSummary: '窄屏工具栏出现横向滚动条',
          fixSummary: '为弹性容器补充 min-width: 0 与 flex-wrap',
          contentMarkdown: '# Mobile Audit\n- Verify 320px and 375px zero overflow',
          apply: false,
        },
      });
      const id1 = lrn1.data.item.id;
      const id2 = lrn2.data.item.id;
      expect(id1).not.toBe(id2);

      const batchApply = await apiJson<{
        succeededCount: number;
        failedCount: number;
        skippedCount: number;
        offlinePendingCount: number;
      }>('/api/learnings/batch-action', {
        method: 'POST',
        body: { ids: [id1, id2, 'lrn_missing'], action: 'apply' },
      });
      expect(batchApply.status).toBe(200);
      expect(batchApply.data.succeededCount).toBe(2);
      expect(batchApply.data.failedCount).toBe(0);
      expect(batchApply.data.skippedCount).toBe(1);
      expect(batchApply.data.offlinePendingCount).toBe(2);

      // Re-applying already applied items skips them cleanly
      const batchApplyAgain = await apiJson<{
        succeededCount: number;
        skippedCount: number;
      }>('/api/learnings/batch-action', {
        method: 'POST',
        body: { ids: [id1], action: 'apply' },
      });
      expect(batchApplyAgain.status).toBe(200);
      expect(batchApplyAgain.data.succeededCount).toBe(0);
      expect(batchApplyAgain.data.skippedCount).toBe(1);

      // Batch archive both
      const batchArchive = await apiJson<{
        succeededCount: number;
        failedCount: number;
      }>('/api/learnings/batch-action', {
        method: 'POST',
        body: { ids: [id1, id2], action: 'archive' },
      });
      expect(batchArchive.status).toBe(200);
      expect(batchArchive.data.succeededCount).toBe(2);
      expect(batchArchive.data.failedCount).toBe(0);
    } finally {
      await server.close();
    }
  }, 30_000);

  it('delegates all findings in parallel with strict file/module conflict isolation, chains next batch on settlement, and supports live pause', async () => {
    // Pure conflict-scope & mode normalization invariants
    expect(normalizeDrainModeAndConcurrency('serial', 3)).toEqual({ mode: 'serial', maxConcurrency: 1 });
    expect(normalizeDrainModeAndConcurrency('parallel', 9)).toEqual({ mode: 'parallel', maxConcurrency: 3 });
    expect(normalizeDrainModeAndConcurrency('parallel', 1)).toEqual({ mode: 'parallel', maxConcurrency: 2 });

    // Primary-switch auto-dedup removes exact duplicates of new primary & internal duplicates
    const prunedRes = pruneFallbackSlotsMatchingPrimary(
      'hst_win',
      { hostId: 'hst_win', harness: 'codex', channelId: null, model: 'gpt-6.2-sol' },
      [
        { harness: 'codex', channelId: null, model: 'gpt-6.2-sol', effort: 'xhigh' },
        { harness: 'codex', channelId: 'ch_hub', model: 'gpt-6.2-sol', effort: 'xhigh' },
        { harness: 'codex', channelId: 'ch_hub', model: 'gpt-6.2-sol', effort: 'high' },
        { harness: 'droid', channelId: 'ch_hugo', model: 'deepseek-v4.1-flash-1214', effort: 'max' },
      ],
    );
    expect(prunedRes.removedCount).toBe(2);
    expect(prunedRes.cleaned.map((s) => `${s.harness}:${s.channelId ?? 'native'}`)).toEqual([
      'codex:ch_hub',
      'droid:ch_hugo',
    ]);

    const scopeWebA = extractFindingConflictScopes({
      filePaths: ['apps/web/src/features/automations/SelfOptTreeAndBacklog.tsx'],
    });
    const scopeWebB = extractFindingConflictScopes({
      filePaths: ['apps/web/src/features/automations/AutomationsUsagePage.tsx'],
    });
    const scopeCloud = extractFindingConflictScopes({
      filePaths: ['apps/cloud/src/hosts/hub.ts'],
    });
    expect(scopeWebA.scopes).toEqual(['dir:apps/web/src/features/automations']);
    expect(scopeWebB.scopes).toEqual(['dir:apps/web/src/features/automations']);
    expect(scopeCloud.scopes).toEqual(['dir:apps/cloud/src/hosts']);

    const server: RunningCloudServer = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      sessionSecret: 'test-parallel-drain-secret-32-ch!!',
      bootstrapToken: 'test-drain-bootstrap',
      publicOrigin: 'http://localhost:5173',
      enableAutoResidentBootstrap: false,
    });

    let sessionCookie = '';
    let csrfToken = '';
    const apiJson = async <T,>(
      pathname: string,
      opts: { method?: string; body?: unknown } = {},
    ): Promise<{ status: number; data: T; setCookie: string | null }> => {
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
    };

    let hostWs: WebSocket | null = null;
    try {
      const startRes = await apiJson<{ userId: string; totpSecret: string }>(
        '/api/auth/bootstrap/start',
        {
          method: 'POST',
          body: { bootstrapToken: 'test-drain-bootstrap', username: 'admin', displayName: 'Admin' },
        },
      );
      const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'test-drain-bootstrap',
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
        body: { labelHint: 'DRAIN-HOST' },
      });
      const exchanged = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pair.data.code,
          name: 'DRAIN-HOST',
          os: 'darwin',
          arch: 'arm64',
          version: '0.4.36',
          defaultCloneRoot: '/repos',
        },
      });
      const hostId = exchanged.data.hostId;
      const deviceToken = exchanged.data.deviceToken;

      // Register DrainRepo with an online mock host, then disconnect before testing offline delegation
      let projRes: { status: number; data: { id: string } };
      {
        let setupWs: WebSocket | null = null;
        try {
          await new Promise<void>((resolve, reject) => {
            const ws = new WebSocket(`${server.wsUrl}/ws/host`, {
              headers: { authorization: `Bearer ${deviceToken}` },
            });
            setupWs = ws;
            ws.on('open', () => {
              ws.send(
                JSON.stringify(
                  createWSFrame('host.hello', {
                    hostId,
                    name: 'DRAIN-HOST',
                    os: 'darwin',
                    arch: 'arm64',
                    version: '0.4.36',
                    capabilities: ['git.worktree.verify'],
                    clis: [{ kind: 'codex', installed: true, credentialPresent: true }],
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
              if (frame.type === 'git.worktree.files') {
                ws.send(JSON.stringify(createWSFrame('git.response', { ok: true, data: [] }, { id: frame.id })));
                return;
              }
            });
          });
          projRes = await apiJson<{ id: string }>('/api/projects', {
            method: 'POST',
            body: {
              hostId,
              name: 'DrainRepo',
              repoPath: '/repos/drain-repo',
              defaultBranch: 'main',
            },
          });
        } finally {
          if (setupWs && setupWs.readyState === WebSocket.OPEN) {
            setupWs.close();
          }
        }
        for (let i = 0; i < 40; i++) {
          const h = await apiJson<{ items: Array<{ id: string; online: boolean }> }>('/api/hosts');
          if (!h.data.items.find((x) => x.id === hostId)?.online) break;
          await new Promise((r) => setTimeout(r, 25));
        }
      }
      expect(projRes.status).toBe(201);
      const projectId = projRes.data.id;

      // Configure legacy_single_agent + auto_merge_low_risk for fast deterministic settlement
      await apiJson(`/api/learnings/projects/${projectId}/optimizer`, {
        method: 'POST',
        body: {
          enabled: true,
          executionMode: 'isolated_worktree',
          disposalPolicy: 'auto_merge_low_risk',
          uiDisposalPolicy: 'auto_merge_low_risk',
          pipelineMode: 'legacy_single_agent',
          verifyCommands: ['pnpm lint:invariants'],
          primaryExecutor: { harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' },
        },
      });

      const repoKey = canonicalProjectRepoKey({
        id: projectId,
        name: 'DrainRepo',
        repoPath: '/repos/drain-repo',
      });
      // Seed 4 eligible findings + 1 poisoned finding:
      // - pof_d1 + pof_d3: apps/cloud/src/hosts/{hub,replay}.ts (paired into Run #1, max 2/batch)
      // - pof_d2: apps/web/src/features/settings/SettingsPage.tsx (DISJOINT -> Run #2 in parallel!)
      // - pof_d5: apps/cloud/src/hosts/backoff.ts (3rd item in occupied dir:apps/cloud/src/hosts -> MUST queue!)
      // - pof_d4: apps/cloud/src/auth/login.ts (poisoned attempt_count=3 -> skipped!)
      await server.dbHandle.executeRaw(
        `INSERT INTO project_optimization_findings (id, project_id, canonical_repo_key, audit_dimension, surface, severity, fingerprint, title, description, evidence, file_paths_json, disposal_track, status, attempt_count) VALUES
          ('pof_d1', '${projectId}', '${repoKey}', 'cloud-reliability', 'cloud', 'high', 'fp_d1', 'HostHub 重连队列保护', '描述1', 'hub.ts:10', '["apps/cloud/src/hosts/hub.ts"]', 'auto_fix', 'open', 0),
          ('pof_d2', '${projectId}', '${repoKey}', 'web-pwa-ux', 'boundary', 'high', 'fp_d2', 'Settings 表单校验补齐', '描述2', 'SettingsPage.tsx:20', '["apps/web/src/features/settings/SettingsPage.tsx"]', 'auto_fix', 'open', 0),
          ('pof_d3', '${projectId}', '${repoKey}', 'cloud-reliability', 'cloud', 'medium', 'fp_d3', 'HostHub replay 顺序修正', '描述3', 'replay.ts:30', '["apps/cloud/src/hosts/replay.ts"]', 'auto_fix', 'open', 0),
          ('pof_d5', '${projectId}', '${repoKey}', 'cloud-reliability', 'cloud', 'medium', 'fp_d5', 'HostHub backoff 抖动修正', '描述5', 'backoff.ts:40', '["apps/cloud/src/hosts/backoff.ts"]', 'auto_fix', 'open', 0),
          ('pof_d4', '${projectId}', '${repoKey}', 'cloud-reliability', 'cloud', 'low', 'fp_d4', '已卡住项', '描述4', 'login.ts:5', '["apps/cloud/src/auth/login.ts"]', 'auto_fix', 'open', 3);`,
      );

      // 1. Offline host delegation arms durably in `host_offline_waiting`
      const offlineDel = await apiJson<{
        drainState: { active: boolean; mode: string; maxConcurrency: number; pausedReason: string | null };
        startedRuns: unknown[];
        eligibleCount: number;
        poisonedCount: number;
      }>(`/api/learnings/projects/${projectId}/findings/delegate-all`, {
        method: 'POST',
        body: { mode: 'parallel', maxConcurrency: 2 },
      });
      expect(offlineDel.status).toBe(200);
      expect(offlineDel.data.eligibleCount).toBe(4);
      expect(offlineDel.data.poisonedCount).toBe(1);
      expect(offlineDel.data.drainState.active).toBe(true);
      expect(offlineDel.data.drainState.mode).toBe('parallel');
      expect(offlineDel.data.drainState.maxConcurrency).toBe(2);
      expect(offlineDel.data.drainState.pausedReason).toBe('host_offline_waiting');
      expect(offlineDel.data.startedRuns).toHaveLength(0);

      // Pause cleanly while offline
      const pausedRes = await apiJson<{
        drainState: { active: boolean; pausedReason: string | null };
      }>(`/api/learnings/projects/${projectId}/findings/pause-delegate`, {
        method: 'POST',
        body: {},
      });
      expect(pausedRes.status).toBe(200);
      expect(pausedRes.data.drainState.active).toBe(false);
      expect(pausedRes.data.drainState.pausedReason).toBe('manual_pause');

      // 2. Connect mock Host WS -> delegate all in Parallel 3-way (only 2 disjoint slots launch, 3rd queues!)
      let wtCounter = 0;
      const diffFilesByWorktree = new Map<string, string[]>();
      const plannedDiffFiles: string[][] = [
        ['apps/cloud/src/hosts/hub.ts', 'apps/web/src/features/settings/SettingsPage.tsx'],
        ['apps/cloud/src/hosts/replay.ts', 'apps/cloud/src/hosts/backoff.ts'],
      ];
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
                name: 'DRAIN-HOST',
                os: 'darwin',
                arch: 'arm64',
                version: '0.4.36',
                capabilities: [
                  'skills.catalog',
                  'learning.write',
                  'learning.write_global',
                  'session.steer',
                  'session.release_lock',
                  'git.worktree.verify',
                ],
                clis: [{ kind: 'codex', installed: true, credentialPresent: true }],
              }),
            ),
          );
        });
        ws.on('error', reject);
        ws.on('message', (raw) => {
          const frame = JSON.parse(raw.toString()) as WSFrame<Record<string, unknown>>;
          if (frame.type === 'cloud.welcome') {
            resolve();
            return;
          }
          if (frame.type === 'git.worktree.files') {
            ws.send(JSON.stringify(createWSFrame('git.response', { ok: true, data: [] }, { id: frame.id })));
            return;
          }
          if (frame.type === 'session.start' || frame.type === 'session.send') {
            const p = (frame.payload ?? {}) as { sessionId?: string };
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  {
                    ok: true,
                    data: { sessionId: p.sessionId ?? 's-drain', started: true },
                  },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'session.close') {
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  { ok: true, data: { released: true, releasedCount: 1 } },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'git.worktree.create') {
            wtCounter++;
            const p = (frame.payload ?? {}) as { taskId?: string; mode?: string };
            const taskId = String(p.taskId ?? `t-drain-${wtCounter}`);
            const wtPath = `/tmp/drain-wt-${wtCounter}-${taskId}`;
            diffFilesByWorktree.set(
              wtPath,
              plannedDiffFiles[wtCounter - 1] ?? [`apps/cloud/src/hosts/fix_${wtCounter}.ts`],
            );
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      worktreePath: wtPath,
                      branchName: `agent/${taskId}`,
                      baseBranch: 'main',
                      baselineSyncStatus: 'branched_from_origin',
                      mode: p.mode === 'main_dir' ? 'main_dir' : 'worktree',
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'git.artifact.write') {
            const p = (frame.payload ?? {}) as { relPath?: string };
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { path: `.agents/task/${p.relPath ?? 'artifact.md'}` } },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'git.worktree.diff') {
            const p = (frame.payload ?? {}) as { worktreePath?: string };
            const wtPath = String(p.worktreePath ?? '');
            const filesList = diffFilesByWorktree.get(wtPath) || ['apps/cloud/src/hosts/hub.ts'];
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      files: filesList.map((file) => ({
                        path: file,
                        status: 'modified',
                        additions: 6,
                        deletions: 1,
                        patch: `@@ -1,1 +1,2 @@\n+// fixed ${file}`,
                      })),
                      totalAdditions: filesList.length * 6,
                      totalDeletions: filesList.length,
                    },
                  },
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
                  { ok: true, data: { ok: true, exitCode: 0, output: 'ok' } },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'git.worktree.finish') {
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { mergedHead: `sha_drain_${wtCounter}`, cleaned: true } },
                  { id: frame.id },
                ),
              ),
            );
          }
        });
      });

      // Delegate all with batchSize=2, Parallel 3-way (in-worktree) -> MUST launch strictly 1 worktree
      // at a time (serial across rounds: 4 eligible / 2 per batch = 2 serial rounds: Run #1 takes 2, Run #2 chains next 2)!
      const startPar = await apiJson<{
        drainState: {
          active: boolean;
          mode: string;
          maxConcurrency: number;
          batchSize?: number;
          totalPlannedBatches?: number;
          currentBatchIndex?: number;
          pausedNote: string | null;
        };
        startedRuns: Array<{ id: string; candidateTaskId: string; sessionId: string }>;
      }>(`/api/learnings/projects/${projectId}/findings/delegate-all`, {
        method: 'POST',
        body: { mode: 'parallel', maxConcurrency: 3, batchSize: 2 },
      });
      expect(startPar.status).toBe(201);
      expect(startPar.data.startedRuns).toHaveLength(1);
      expect(startPar.data.drainState.active).toBe(true);
      expect(startPar.data.drainState.batchSize).toBe(2);
      expect(startPar.data.drainState.totalPlannedBatches).toBe(2);
      expect(startPar.data.drainState.currentBatchIndex).toBe(1);

      // Verify Round #1 claimed top-2 high-priority findings (pof_d1 & pof_d2), while pof_d3 & pof_d5 wait for Round #2!
      const midFindings = await apiJson<{
        items: Array<{ id: string; status: string }>;
      }>(`/api/learnings/projects/${projectId}/findings`);
      expect(midFindings.data.items.find((f) => f.id === 'pof_d1')?.status).toBe('in_progress');
      expect(midFindings.data.items.find((f) => f.id === 'pof_d2')?.status).toBe('in_progress');
      expect(midFindings.data.items.find((f) => f.id === 'pof_d3')?.status).toBe('open');
      expect(midFindings.data.items.find((f) => f.id === 'pof_d5')?.status).toBe('open');

      // Settle Round #1 -> Round #2 (pof_d3 & pof_d5) MUST auto-chain serially!
      let seq = 1;
      for (const r of startPar.data.startedRuns) {
        hostWs.send(
          JSON.stringify(
            createWSFrame('host.event', {
              hostId,
              taskId: r.candidateTaskId,
              sessionId: r.sessionId,
              seq: seq++,
              eventType: 'status',
              payload: { status: 'idle', turn: 'completed' },
            }),
          ),
        );
      }

      // Wait for Round #2 to auto-launch for pof_d3 + pof_d5
      let run2: { id: string; candidateTaskId: string; sessionId: string; status: string } | undefined;
      const initialIds = new Set(startPar.data.startedRuns.map((r) => r.id));
      for (let i = 0; i < 80; i++) {
        const opt = await apiJson<{
          runs: Array<{ id: string; candidateTaskId: string; sessionId: string; status: string }>;
        }>(`/api/learnings/projects/${projectId}/optimizer`);
        run2 = opt.data.runs.find((r) => !initialIds.has(r.id));
        if (run2) break;
        await new Promise((res) => setTimeout(res, 60));
      }
      expect(run2).toBeTruthy();

      // Settle Round #2 -> drain MUST auto-complete (`active: false`, `pausedReason: 'completed'`)!
      hostWs.send(
        JSON.stringify(
          createWSFrame('host.event', {
            hostId,
            taskId: run2!.candidateTaskId,
            sessionId: run2!.sessionId,
            seq: seq++,
            eventType: 'status',
            payload: { status: 'idle', turn: 'completed' },
          }),
        ),
      );

      let completedDrain:
        | { active: boolean; pausedReason: string | null; processedRunsCount: number; resolvedCount: number }
        | null = null;
      for (let i = 0; i < 80; i++) {
        const opt = await apiJson<{
          config: {
            backlogDrainState?: {
              active: boolean;
              pausedReason: string | null;
              processedRunsCount: number;
              resolvedCount: number;
            } | null;
          };
        }>(`/api/learnings/projects/${projectId}/optimizer`);
        if (opt.data.config.backlogDrainState?.pausedReason === 'completed') {
          completedDrain = opt.data.config.backlogDrainState;
          break;
        }
        await new Promise((res) => setTimeout(res, 60));
      }
      expect(completedDrain).toBeTruthy();
      expect(completedDrain!.active).toBe(false);
      expect(completedDrain!.processedRunsCount).toBe(2);
      expect(completedDrain!.resolvedCount).toBe(4);
    } finally {
      if (hostWs && hostWs.readyState === WebSocket.OPEN) {
        hostWs.close();
      }
      await server.close();
    }
  }, 40_000);

  it('schedules and triggers mode=backlog_drain cron (00:30 Asia/Shanghai) for parallel backlog repair, empty skip, and offline queueing', async () => {
    // Pure helper & Asia/Shanghai 00:30 cron matching verification
    expect(matchesCron('30 0 * * *', new Date('2026-12-28T16:30:00.000Z'), 'Asia/Shanghai')).toBe(true);
    expect(matchesCron('30 0 * * *', new Date('2026-12-28T16:29:00.000Z'), 'Asia/Shanghai')).toBe(false);
    expect(parseBacklogDrainAutomationSpec(formatBacklogDrainAutomationPrompt('', 'parallel', 2))).toEqual({
      mode: 'parallel',
      maxConcurrency: 2,
    });
    expect(parseBacklogDrainAutomationSpec(formatBacklogDrainAutomationPrompt('每日清池', 'parallel', 3))).toEqual({
      mode: 'parallel',
      maxConcurrency: 3,
    });
    expect(parseBacklogDrainAutomationSpec(formatBacklogDrainAutomationPrompt('稳健模式', 'serial', 3))).toEqual({
      mode: 'serial',
      maxConcurrency: 1,
    });

    const server: RunningCloudServer = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      sessionSecret: 'test-sched-drain-secret-32-chars!!',
      bootstrapToken: 'test-sched-drain-boot',
      publicOrigin: 'http://localhost:5173',
      enableAutoResidentBootstrap: false,
    });

    let sessionCookie = '';
    let csrfToken = '';
    const apiJson = async <T>(
      pathname: string,
      opts: { method?: string; body?: unknown } = {},
    ): Promise<{ status: number; data: T; setCookie: string | null }> => {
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
    };

    let hostWs: WebSocket | null = null;
    try {
      const startRes = await apiJson<{ userId: string; totpSecret: string }>(
        '/api/auth/bootstrap/start',
        {
          method: 'POST',
          body: { bootstrapToken: 'test-sched-drain-boot', username: 'admin', displayName: 'Admin' },
        },
      );
      const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'test-sched-drain-boot',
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
        body: { labelHint: 'SCHED-DRAIN-HOST' },
      });
      const exchanged = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pair.data.code,
          name: 'SCHED-DRAIN-HOST',
          os: 'darwin',
          arch: 'arm64',
          version: '0.4.36',
          defaultCloneRoot: '/tmp/repos',
        },
      });
      const hostId = exchanged.data.hostId;
      const deviceToken = exchanged.data.deviceToken;

      // Connect online mock host before POST /api/projects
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
                name: 'SCHED-DRAIN-HOST',
                os: 'darwin',
                arch: 'arm64',
                version: '0.4.36',
                capabilities: ['git.worktree.verify', 'session.release_lock'],
                clis: [{ kind: 'codex', installed: true, credentialPresent: true }],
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
          if (frame.type === 'git.worktree.files') {
            ws.send(JSON.stringify(createWSFrame('git.response', { ok: true, data: [] }, { id: frame.id })));
            return;
          }
          if (frame.type === 'git.worktree.create') {
            const p = (frame.payload ?? {}) as { taskId?: string };
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      worktreePath: `/tmp/.cc-worktrees/${p.taskId}`,
                      branchName: `opt/${p.taskId}`,
                      baseBranch: 'main',
                      mode: 'worktree',
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'git.artifact.write') {
            const p = (frame.payload ?? {}) as { relPath?: string };
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { path: `.agents/task/${p.relPath ?? 'artifact.md'}` } },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'session.start' || frame.type === 'session.send') {
            ws.send(
              JSON.stringify(
                createWSFrame('session.response', { ok: true, data: { started: true } }, { id: frame.id }),
              ),
            );
          }
        });
      });

      const projRes = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: { hostId, name: 'cc-agent', repoPath: '/tmp/repos/cc-agent' },
      });
      expect(projRes.status).toBe(201);
      const projectId = projRes.data.id;

      // Create daily 00:30 parallel backlog drain schedule
      const created = await apiJson<{ id: string; mode: string; cronExpr: string; prompt: string }>(
        '/api/automations',
        {
          method: 'POST',
          body: {
            projectId,
            mode: 'backlog_drain',
            name: '每日凌晨并发修复功能树与问题池全部待修',
            cronExpr: '30 0 * * *',
            timezone: 'Asia/Shanghai',
            drainMode: 'parallel',
            maxConcurrency: 2,
            offlinePolicy: 'queue',
          },
        },
      );
      expect(created.status).toBe(201);
      expect(created.data.mode).toBe('backlog_drain');
      expect(created.data.cronExpr).toBe('30 0 * * *');
      expect(created.data.prompt).toContain('[drain:parallel:2]');

      // GET /api/automations enriches drainMode & maxConcurrency
      const listRes = await apiJson<{
        items: Array<{ id: string; mode: string; drainMode?: string; maxConcurrency?: number }>;
      }>('/api/automations');
      const listed = listRes.data.items.find((a) => a.id === created.data.id);
      expect(listed?.drainMode).toBe('parallel');
      expect(listed?.maxConcurrency).toBe(2);

      // 1. Trigger when backlog is empty -> graceful skipped_empty (NOT failed)
      const emptyTrig = await apiJson<{ status: string }>(
        `/api/automations/${created.data.id}/trigger`,
        { method: 'POST' },
      );
      expect(emptyTrig.status).toBe(201);
      expect(emptyTrig.data.status).toBe('skipped_empty');

      // 2. Seed 2 disjoint open findings -> trigger dispatches 2 parallel runs!
      const { projectOptimizationFindings } = await import('../src/db/schema.js');
      const repoKey = canonicalProjectRepoKey({ name: 'cc-agent', repoPath: '/tmp/repos/cc-agent' });
      await server.dbHandle.db.insert(projectOptimizationFindings).values([
        {
          id: 'pof_sched_1',
          projectId,
          canonicalRepoKey: repoKey,
          fingerprint: 'fp_sched_1',
          auditDimension: 'cloud-reliability',
          surface: 'cloud',
          disposalTrack: 'auto_fix',
          severity: 'high',
          title: 'Cloud host ack ordering guard',
          description: 'Fix ack ordering',
          evidence: 'hosts/hub.ts',
          filePathsJson: ['apps/cloud/src/hosts/hub.ts'],
          status: 'open',
          attemptCount: 0,
        },
        {
          id: 'pof_sched_2',
          projectId,
          canonicalRepoKey: repoKey,
          fingerprint: 'fp_sched_2',
          auditDimension: 'web-pwa-ux',
          surface: 'ui_ux',
          disposalTrack: 'ui_review_card',
          severity: 'medium',
          title: 'Settings viewport overflow guard',
          description: 'Fix narrow viewport overflow',
          evidence: 'settings/SettingsPage.tsx',
          filePathsJson: ['apps/web/src/features/settings/SettingsPage.tsx'],
          status: 'open',
          attemptCount: 0,
        },
      ]);

      // Configure single-agent fast sandbox mode so trigger kicks both immediately
      await apiJson(`/api/learnings/projects/${projectId}/optimizer`, {
        method: 'PATCH',
        body: { pipelineMode: 'single_agent', enabled: true },
      });

      const onlineTrig = await apiJson<{ status: string; taskId: string | null }>(
        `/api/automations/${created.data.id}/trigger`,
        { method: 'POST' },
      );
      expect(onlineTrig.status).toBe(201);
      expect(onlineTrig.data.status).toBe('dispatched');
      expect(onlineTrig.data.taskId).toBeTruthy();

      const optAfter = await apiJson<{
        config: { backlogDrainState?: { active: boolean; mode: string; maxConcurrency: number } | null };
        runs: Array<{ id: string; status: string }>;
      }>(`/api/learnings/projects/${projectId}/optimizer`);
      expect(optAfter.data.config.backlogDrainState?.active).toBe(true);
      expect(optAfter.data.config.backlogDrainState?.mode).toBe('parallel');
      expect(optAfter.data.config.backlogDrainState?.maxConcurrency).toBe(2);
      // Single-Worktree Serial Mega-Batch: merges up to 50 open findings into 1 worktree run
      // with up to `maxConcurrency` (2) parallel in-worktree workers!
      expect(optAfter.data.runs.filter((r) => r.status === 'running')).toHaveLength(1);
      const schedFindings = await apiJson<{ items: Array<{ id: string; status: string }> }>(
        `/api/learnings/projects/${projectId}/findings`,
      );
      expect(schedFindings.data.items.find((f) => f.id === 'pof_sched_1')?.status).toBe('in_progress');
      expect(schedFindings.data.items.find((f) => f.id === 'pof_sched_2')?.status).toBe('in_progress');

      // 3. Disconnect host + pause drain -> trigger queues offline cleanly!
      await apiJson(`/api/learnings/projects/${projectId}/findings/pause-delegate`, {
        method: 'POST',
      });
      hostWs!.close();
      await new Promise((r) => setTimeout(r, 150));

      const { projectOptimizationFindings: pofTable } = await import('../src/db/schema.js');
      await server.dbHandle.db.insert(pofTable).values({
        id: 'pof_sched_3',
        projectId,
        canonicalRepoKey: repoKey,
        fingerprint: 'fp_sched_3',
        auditDimension: 'host-adapters-safety',
        surface: 'host',
        disposalTrack: 'auto_fix',
        severity: 'high',
        title: 'Host reconnect timer cleanup',
        description: 'Clean timer on disconnect',
        evidence: 'host/internal/transport/client.go',
        filePathsJson: ['host/internal/transport/client.go'],
        status: 'open',
        attemptCount: 0,
      });

      const offlineTrig = await apiJson<{ status: string }>(
        `/api/automations/${created.data.id}/trigger`,
        { method: 'POST' },
      );
      expect(offlineTrig.status).toBe(201);
      expect(offlineTrig.data.status).toBe('queued_offline');
    } finally {
      if (hostWs && hostWs.readyState === WebSocket.OPEN) {
        hostWs.close();
      }
      await server.close();
    }
  }, 30_000);

  it('reconciles orphaned in_progress findings on zero-active-run load, separates activeInProgress vs pendingReview, sorts open above pendingReview, and discards review_ready runs even if candidateTask was removed', async () => {
    const server: RunningCloudServer = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      sessionSecret: 'test-orphan-reconcile-secret-32c!!',
      bootstrapToken: 'test-orphan-reconcile-boot',
      publicOrigin: 'http://localhost:5173',
      enableAutoResidentBootstrap: false,
    });

    let sessionCookie = '';
    let csrfToken = '';
    const apiJson = async <T>(
      pathname: string,
      opts: { method?: string; body?: unknown } = {},
    ): Promise<{ status: number; data: T; setCookie: string | null }> => {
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
    };

    try {
      const startRes = await apiJson<{ userId: string; totpSecret: string }>(
        '/api/auth/bootstrap/start',
        {
          method: 'POST',
          body: { bootstrapToken: 'test-orphan-reconcile-boot', username: 'admin', displayName: 'Admin' },
        },
      );
      const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'test-orphan-reconcile-boot',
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
        body: { labelHint: 'ORPHAN-HOST' },
      });
      const exchanged = await apiJson<{ hostId: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pair.data.code,
          name: 'ORPHAN-HOST',
          os: 'darwin',
          arch: 'arm64',
          version: '0.4.36',
          defaultCloneRoot: '/tmp/repos',
        },
      });
      const hostId = exchanged.data.hostId;

      const {
        projects: projectsTable,
        projectOptimizationFindings: pofTable,
        projectOptimizationRuns: porTable,
      } = await import('../src/db/schema.js');

      const projectId = 'prj_orphan_reconcile_1';
      await server.dbHandle.db.insert(projectsTable).values({
        id: projectId,
        hostId,
        name: 'CC-AGENT',
        repoPath: '/tmp/repos/CC-AGENT',
        defaultBranch: 'main',
      });
      const repoKey = canonicalProjectRepoKey({
        name: 'CC-AGENT',
        repoPath: '/tmp/repos/CC-AGENT',
      });

      // Insert 1 review_ready run (with ON DELETE SET NULL candidateTaskId = null) and 1 settled gate_failed run (zero running/verifying runs!)
      await server.dbHandle.db.insert(porTable).values([
        {
          id: 'por_review_hold_1',
          projectId,
          hostId,
          candidateTaskId: null,
          auditDimension: 'ui-ux',
          harness: 'codex',
          model: 'gpt-5.4',
          status: 'review_ready',
          disposalPolicy: 'review_card',
          touchedFilesCount: 2,
          additions: 30,
          deletions: 4,
          gateReportJson: {},
          summary: '大合并保留待审',
        },
        {
          id: 'por_failed_done_1',
          projectId,
          hostId,
          auditDimension: 'cloud-reliability',
          harness: 'codex',
          model: 'gpt-5.4',
          status: 'gate_failed',
          disposalPolicy: 'review_card',
          touchedFilesCount: 0,
          additions: 0,
          deletions: 0,
          gateReportJson: {},
          summary: '历史已失败',
        },
      ]);

      await server.dbHandle.db.insert(pofTable).values([
        // Legitimately claimed by review_ready run
        {
          id: 'pof_pending_rev',
          projectId,
          canonicalRepoKey: repoKey,
          fingerprint: 'fp_pending_rev',
          auditDimension: 'ui-ux',
          surface: 'ui_ux',
          disposalTrack: 'ui_review_card',
          severity: 'high',
          title: '提案已修复待审问题',
          description: 'desc',
          evidence: 'ev',
          filePathsJson: ['apps/web/src/App.tsx'],
          status: 'in_progress',
          claimedRunId: 'por_review_hold_1',
          attemptCount: 1,
        },
        // Orphaned #1: claimedRunId points to already settled gate_failed run
        {
          id: 'pof_orphan_settled',
          projectId,
          canonicalRepoKey: repoKey,
          fingerprint: 'fp_orphan_settled',
          auditDimension: 'cloud-reliability',
          surface: 'cloud',
          disposalTrack: 'auto_fix',
          severity: 'high',
          title: '滞留在已结束运行上的孤儿问题',
          description: 'desc',
          evidence: 'ev',
          filePathsJson: ['apps/cloud/src/server.ts'],
          status: 'in_progress',
          claimedRunId: 'por_failed_done_1',
          attemptCount: 2,
        },
        // Orphaned #2: claimedRunId is null
        {
          id: 'pof_orphan_null',
          projectId,
          canonicalRepoKey: repoKey,
          fingerprint: 'fp_orphan_null',
          auditDimension: 'cloud-reliability',
          surface: 'cloud',
          disposalTrack: 'auto_fix',
          severity: 'medium',
          title: '无认领运行 ID 的孤儿问题',
          description: 'desc',
          evidence: 'ev',
          filePathsJson: ['apps/cloud/src/index.ts'],
          status: 'in_progress',
          claimedRunId: null,
          attemptCount: 1,
        },
      ]);

      // Calling optimizer endpoint triggers reconcileStaleRuns -> heals both orphaned findings even with 0 active runs!
      const optRes = await apiJson<{
        findings: Array<{ id: string; status: string; attemptCount: number; claimedRunId: string | null }>;
        findingsSummary: {
          open: number;
          inProgress: number;
          activeInProgress?: number;
          pendingReview?: number;
        };
      }>(`/api/learnings/projects/${projectId}/optimizer`);
      expect(optRes.status).toBe(200);
      expect(optRes.data.findingsSummary.open).toBe(2);
      expect(optRes.data.findingsSummary.inProgress).toBe(1);
      expect(optRes.data.findingsSummary.activeInProgress).toBe(0);
      expect(optRes.data.findingsSummary.pendingReview).toBe(1);

      // Actionable `open` findings MUST sort ahead of `review_ready`-locked findings!
      expect(optRes.data.findings.map((f) => f.id)).toEqual([
        'pof_orphan_settled',
        'pof_orphan_null',
        'pof_pending_rev',
      ]);
      expect(optRes.data.findings[0]?.status).toBe('open');
      expect(optRes.data.findings[0]?.attemptCount).toBe(1);
      expect(optRes.data.findings[1]?.status).toBe('open');
      expect(optRes.data.findings[1]?.attemptCount).toBe(0);
      expect(optRes.data.findings[2]?.status).toBe('in_progress');

      // Discarding a review_ready run whose candidateTask was already deleted still succeeds & releases its findings!
      const discardRes = await apiJson<{ run: { status: string } }>(
        '/api/learnings/optimization-runs/por_review_hold_1/dispose',
        { method: 'POST', body: { action: 'discard' } },
      );
      expect(discardRes.status).toBe(200);
      expect(discardRes.data.run.status).toBe('discarded');

      const afterDiscard = await apiJson<{
        items: Array<{ id: string; status: string }>;
        summary: { open: number; inProgress: number; activeInProgress?: number; pendingReview?: number };
      }>(`/api/learnings/projects/${projectId}/findings`);
      expect(afterDiscard.data.summary.open).toBe(3);
      expect(afterDiscard.data.summary.inProgress).toBe(0);
      expect(afterDiscard.data.summary.activeInProgress).toBe(0);
      expect(afterDiscard.data.summary.pendingReview).toBe(0);
    } finally {
      await server.close();
    }
  }, 30_000);
});
