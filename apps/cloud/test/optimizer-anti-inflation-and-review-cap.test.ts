import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { eq } from 'drizzle-orm';
import { generateTotpCode } from '../src/auth/totp.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';
import {
  approvals as approvalsTable,
  projectOptimizationConfigs,
  projectOptimizationFindings,
  projectOptimizationRuns,
  sessions as sessionsTable,
  tasks as tasksTable,
} from '../src/db/schema.js';
import {
  BACKLOG_SPILLOVER_HIGH_WATERMARK,
  MAX_PENDING_REVIEW_CARDS_DURING_DRAIN,
  MAX_PENDING_REVIEW_CARDS_GLOBAL,
  canonicalProjectRepoKey,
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

describe('Self-Optimizer 4 Hard Valves: Anti-Inflation, >200 Dedup, Global Review Cap & Clean Infra Failures', () => {
  it('enforces all 4 anti-inflation & flow-control valves end-to-end across Cloud optimizer, cron wakeup, dedupe & batch-discard APIs', async () => {
    expect(MAX_PENDING_REVIEW_CARDS_GLOBAL).toBe(3);
    expect(MAX_PENDING_REVIEW_CARDS_DURING_DRAIN).toBe(3);
    expect(BACKLOG_SPILLOVER_HIGH_WATERMARK).toBe(30);

    const server: RunningCloudServer = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      sessionSecret: 'test-anti-inflation-secret-32ch!',
      bootstrapToken: 'test-valves-bootstrap',
      publicOrigin: 'http://localhost:5173',
      enableAutoResidentBootstrap: false,
    });

    let hostWs: WebSocket | null = null;
    try {
      let cookie = '';
      let csrf = '';
      const apiJson = async <T = Record<string, unknown>>(
        path: string,
        opts: { method?: string; body?: unknown } = {},
      ): Promise<{ status: number; data: T; setCookie: string | null }> => {
        const res = await fetch(`${server.url}${path}`, {
          method: opts.method ?? 'GET',
          headers: {
            ...(cookie ? { cookie } : {}),
            ...(csrf && opts.method && !['GET', 'HEAD'].includes(opts.method)
              ? { 'x-csrf-token': csrf }
              : {}),
            ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        });
        const text = await res.text();
        return {
          status: res.status,
          data: (text ? JSON.parse(text) : {}) as T,
          setCookie: res.headers.get('set-cookie'),
        };
      };

      const boot = await apiJson<{ userId: string; totpSecret: string }>(
        '/api/auth/bootstrap/start',
        {
          method: 'POST',
          body: { bootstrapToken: 'test-valves-bootstrap', username: 'admin', displayName: 'Admin' },
        },
      );
      const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'test-valves-bootstrap',
          userId: boot.data.userId,
          username: 'admin',
          displayName: 'Admin',
          totpSecret: boot.data.totpSecret,
          totpCode: generateTotpCode(boot.data.totpSecret),
        },
      });
      cookie = extractCookie(comp.setCookie, 'cc_session') ?? '';
      csrf = comp.data.csrfToken;

      const pairCode = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
        method: 'POST',
        body: { labelHint: 'VALVES-HOST' },
      });
      const pair = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pairCode.data.code,
          name: 'VALVES-HOST',
          os: 'darwin',
          arch: 'arm64',
          version: '0.4.36',
          defaultCloneRoot: '/repos',
        },
      });
      const { hostId, deviceToken } = pair.data;

      // Mock Host WS supporting scripted 6-role runs + controllable verify infra error (online before POST /api/projects)
      let wtCount = 0;
      let evSeq = 1;
      let verifyShouldThrowInfraError = false;
      const discardedBranches: string[] = [];
      let activeDiffFiles: Array<{
        path: string;
        status: string;
        additions: number;
        deletions: number;
        patch: string;
      }> = [];
      let stageResponder: ((role: string) => string) | null = null;

      const getSessionRole = async (sessionId: string): Promise<string | null> => {
        const [row] = await server.dbHandle.db
          .select({ role: sessionsTable.role })
          .from(sessionsTable)
          .where(eq(sessionsTable.id, sessionId))
          .limit(1);
        return row?.role ?? null;
      };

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
                name: 'VALVES-HOST',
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
          const frame = JSON.parse(String(raw)) as WSFrame<Record<string, unknown>>;
          if (frame.type === 'cloud.welcome') {
            resolve();
            return;
          }
          if (frame.type === 'git.worktree.files') {
            ws.send(JSON.stringify(createWSFrame('git.response', { ok: true, data: [] }, { id: frame.id })));
            return;
          }
          if (frame.type === 'git.worktree.create') {
            wtCount++;
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      worktreePath: `/tmp/valves-wt-${wtCount}`,
                      branchName: `evo/valves-${wtCount}`,
                      baseBranch: 'main',
                      mode: 'worktree',
                      baselineSyncStatus: 'synced',
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'git.worktree.diff') {
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      files: activeDiffFiles,
                      totalAdditions: activeDiffFiles.reduce((a, f) => a + f.additions, 0),
                      totalDeletions: activeDiffFiles.reduce((a, f) => a + f.deletions, 0),
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'git.worktree.verify') {
            if (verifyShouldThrowInfraError) {
              ws.send(
                JSON.stringify(
                  createWSFrame(
                    'git.response',
                    { ok: false, error: 'Host RPC verifier runner crashed (ENOENT)' },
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
                  { ok: true, data: { ok: true, exitCode: 0, output: 'ALL GREEN' } },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'git.worktree.finish') {
            const action = String(frame.payload.action ?? '');
            if (action === 'discard') {
              discardedBranches.push(String(frame.payload.branchName ?? ''));
            }
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { mergedHead: 'abcd1234ef56', cleaned: true } },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'git.artifact.write' || frame.type === 'git.worktree.read_file') {
            ws.send(
              JSON.stringify(
                createWSFrame('git.response', { ok: true, data: { content: '' } }, { id: frame.id }),
              ),
            );
            return;
          }
          if (frame.type === 'session.close' || frame.type === 'session.interrupt') {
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
          if (frame.type === 'session.start' || frame.type === 'session.send') {
            const taskId = String(frame.payload.taskId ?? '');
            const sessionId = String(frame.payload.sessionId ?? '');
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  { ok: true, data: { sessionId, started: true } },
                  { id: frame.id },
                ),
              ),
            );
            setTimeout(() => {
              void (async () => {
                const role = (await getSessionRole(sessionId)) ?? 'scanner';
                const text = stageResponder ? stageResponder(role) : 'OK';
                ws.send(
                  JSON.stringify(
                    createWSFrame('host.event', {
                      hostId,
                      taskId,
                      sessionId,
                      seq: evSeq++,
                      eventType: 'message',
                      payload: { role: 'assistant', text },
                    }),
                  ),
                );
                ws.send(
                  JSON.stringify(
                    createWSFrame('host.event', {
                      hostId,
                      taskId,
                      sessionId,
                      seq: evSeq++,
                      eventType: 'status',
                      payload: { status: 'idle', turn: 'completed' },
                    }),
                  ),
                );
              })();
            }, 25);
          }
        });
      });

      const projRes = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: { hostId, name: 'ValvesRepo', repoPath: '/repos/valves-repo', defaultBranch: 'main' },
      });
      expect(projRes.status).toBe(201);
      const projectId = projRes.data.id;
      const repoKey = canonicalProjectRepoKey({
        id: projectId,
        name: 'ValvesRepo',
        repoPath: '/repos/valves-repo',
      });

      await apiJson(`/api/learnings/projects/${projectId}/optimizer`, {
        method: 'POST',
        body: {
          enabled: true,
          executionMode: 'isolated_worktree',
          disposalPolicy: 'auto_merge_low_risk',
          uiDisposalPolicy: 'review_card',
          pipelineMode: 'multi_agent_6role',
          verifyCommands: ['pnpm lint:invariants'],
          primaryExecutor: { harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' },
        },
      });

      // ==================== VALVE 2: >200-Row Dedup Fix + Inventory Dedupe API ====================
      // Seed 225 findings so the earliest rows sit past the legacy `.limit(200)` blindspot!
      const nowMs = Date.now();
      const seedValues: string[] = [];
      for (let i = 1; i <= 220; i++) {
        const tsIso = new Date(nowMs - (300 - i) * 60_000).toISOString();
        seedValues.push(
          `('pof_bulk_${i}', '${projectId}', '${repoKey}', 'cloud-reliability', 'cloud', 'medium', 'fp_bulk_${i}', '历史独立条目 #${i} 校验超时保护', '模块 ${i} 独立边界问题描述', 'apps/cloud/src/mod_${i}.ts:${i}', '["apps/cloud/src/mod_${i}.ts"]', 'auto_fix', 'open', 0, '${tsIso}', '${tsIso}')`,
        );
      }
      // Put 3 canonical targets at the VERY OLDEST timestamps (row #1..#3, strictly beyond limit(200)!)
      const oldTs = new Date(nowMs - 5 * 24 * 3600_000).toISOString();
      seedValues.push(
        `('pof_old_open_high', '${projectId}', '${repoKey}', 'web-visible-ui-ux', 'ui_ux', 'high', 'fp_old_open_high', 'Composer 移动端 IME 组合态回车误发送消息', '组合输入期间回车会误触发发送', 'apps/web/src/features/workbench/Composer.tsx:120', '["apps/web/src/features/workbench/Composer.tsx"]', 'ui_review_card', 'open', 0, '${oldTs}', '${oldTs}')`,
        `('pof_old_resolved', '${projectId}', '${repoKey}', 'web-visible-ui-ux', 'ui_ux', 'high', 'fp_old_resolved', 'ApprovalSheet 窄屏审批卡片操作按钮溢出裁剪', '320px 窄屏审批按钮被裁切', 'apps/web/src/features/approvals/ApprovalSheet.tsx:88', '["apps/web/src/features/approvals/ApprovalSheet.tsx"]', 'ui_review_card', 'resolved', 1, '${oldTs}', '${oldTs}')`,
        `('pof_old_dismissed', '${projectId}', '${repoKey}', 'cloud-reliability', 'cloud', 'low', 'fp_old_dismissed', 'WorkflowEngine 冗余调试日志格式微调', '无关紧要的日志标点格式', 'apps/cloud/src/workflows/engine.ts:44', '["apps/cloud/src/workflows/engine.ts"]', 'auto_fix', 'dismissed', 0, '${oldTs}', '${oldTs}')`,
      );
      // Now add 3 NEW `open` duplicates matching those 3 >200-row-old entries!
      const freshTs = new Date(nowMs).toISOString();
      seedValues.push(
        `('pof_dup_open_low', '${projectId}', '${repoKey}', 'web-visible-ui-ux', 'ui_ux', 'low', 'fp_dup_open_low', 'Composer 移动端 IME 组合态回车误发送消息！', '组合输入期间回车仍会误触发发送消息', 'apps/web/src/features/workbench/Composer.tsx:121', '["apps/web/src/features/workbench/Composer.tsx"]', 'ui_review_card', 'open', 1, '${freshTs}', '${freshTs}')`,
        `('pof_dup_resolved', '${projectId}', '${repoKey}', 'web-visible-ui-ux', 'ui_ux', 'medium', 'fp_dup_resolved', 'ApprovalSheet 窄屏审批卡片操作按钮溢出裁剪', '320px 窄屏下按钮溢出裁剪重复上报', 'apps/web/src/features/approvals/ApprovalSheet.tsx:89', '["apps/web/src/features/approvals/ApprovalSheet.tsx"]', 'ui_review_card', 'open', 0, '${freshTs}', '${freshTs}')`,
        `('pof_dup_dismissed', '${projectId}', '${repoKey}', 'cloud-reliability', 'cloud', 'low', 'fp_dup_dismissed', 'WorkflowEngine 冗余调试日志格式微调', '日志标点格式重复建议', 'apps/cloud/src/workflows/engine.ts:45', '["apps/cloud/src/workflows/engine.ts"]', 'auto_fix', 'open', 0, '${freshTs}', '${freshTs}')`,
      );
      await server.dbHandle.executeRaw(
        `INSERT INTO project_optimization_findings (id, project_id, canonical_repo_key, audit_dimension, surface, severity, fingerprint, title, description, evidence, file_paths_json, disposal_track, status, attempt_count, created_at, updated_at) VALUES ${seedValues.join(',')};`,
      );

      // Run one-click inventory dedupe API!
      const dedupeRes = await apiJson<{
        scannedOpenCount: number;
        deduplicatedCount: number;
        remainingOpenCount: number;
        mergedIntoExistingActiveOrResolved: number;
        mergedOpenDuplicates: number;
        message: string;
      }>(`/api/learnings/projects/${projectId}/findings/dedupe`, { method: 'POST', body: {} });
      expect(dedupeRes.status).toBe(200);
      expect(dedupeRes.data.scannedOpenCount).toBe(224);
      expect(dedupeRes.data.deduplicatedCount).toBe(3);
      expect(dedupeRes.data.mergedOpenDuplicates).toBe(1);
      expect(dedupeRes.data.mergedIntoExistingActiveOrResolved).toBe(2);
      expect(dedupeRes.data.remainingOpenCount).toBe(221);

      // Verify higher-priority canonical `pof_old_open_high` survived while `pof_dup_open_low` was dismissed!
      const [keptRow] = await server.dbHandle.db
        .select()
        .from(projectOptimizationFindings)
        .where(eq(projectOptimizationFindings.id, 'pof_old_open_high'))
        .limit(1);
      const [dismissedLowDup] = await server.dbHandle.db
        .select()
        .from(projectOptimizationFindings)
        .where(eq(projectOptimizationFindings.id, 'pof_dup_open_low'))
        .limit(1);
      expect(keptRow?.status).toBe('open');
      expect(dismissedLowDup?.status).toBe('dismissed');
      expect(dismissedLowDup?.lastError).toContain('pof_old_open_high');

      // ==================== VALVE 1: High-Watermark Zero-Spillover Gate ====================
      // With 221 open findings (>= BACKLOG_SPILLOVER_HIGH_WATERMARK = 30), even a normal single-node
      // 6-role run whose Scanner, Architect, Reviewer, Tester & Evolver ALL emit deferred findings MUST
      // insert ZERO new `open` findings!
      activeDiffFiles = [];
      stageResponder = (role) => {
        if (role.includes('scanner')) {
          return (
            '<SCAN_REPORT_JSON>' +
            JSON.stringify({
              verdict: 'NEEDS_OPTIMIZATION',
              healthScore: 70,
              summary: '发现 2 个问题',
              findings: [
                {
                  title: '修复 mod_1 超时保护',
                  severity: 'high',
                  surface: 'cloud',
                  filePaths: ['apps/cloud/src/mod_1.ts'],
                  evidence: 'mod_1.ts:1',
                  description: '超时保护修复',
                },
                {
                  title: '高水位下不应入池的同切片溢出项',
                  severity: 'medium',
                  surface: 'cloud',
                  filePaths: ['apps/cloud/src/mod_extra.ts'],
                  evidence: 'mod_extra.ts:10',
                  description: '高水位应该拦截',
                },
              ],
            }) +
            '</SCAN_REPORT_JSON>'
          );
        }
        if (role.includes('architect')) {
          return (
            '<PLAN_SPEC_JSON>' +
            JSON.stringify({
              changeKind: 'bug_boundary',
              selectedFindingIndices: [0],
              title: '修复 mod_1 超时保护',
              rootCause: '缺少超时保护',
              antiBandAidCheck: '统一超时守卫',
              allowedFiles: ['apps/cloud/src/mod_1.ts'],
              nonGoals: [],
              sevenStateContract: '覆盖超时',
              targetedTests: [],
            }) +
            '</PLAN_SPEC_JSON>'
          );
        }
        if (role.includes('implementer')) {
          activeDiffFiles = [
            {
              path: 'apps/cloud/src/mod_1.ts',
              status: 'modified',
              additions: 12,
              deletions: 2,
              patch: '@@ -1,2 +1,12 @@\n+// fixed mod_1 timeout',
            },
          ];
          return '<IMPLEMENT_REPORT_JSON>{"summary":"完成 mod_1 修复","touchedFiles":["apps/cloud/src/mod_1.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>';
        }
        if (role.includes('reviewer')) {
          return (
            '<REVIEW_VERDICT_JSON>' +
            JSON.stringify({
              verdict: 'PASS',
              scopeOk: true,
              antiBandAidOk: true,
              hasDeterministicBlocker: false,
              summary: '审核通过',
              issues: [],
              deferredFindings: [
                {
                  title: '高水位下 Reviewer 派生项不应入池',
                  description: '应被 Valve 1 抑制',
                  evidence: 'mod_r.ts:1',
                  filePaths: ['apps/cloud/src/mod_r.ts'],
                  surface: 'cloud',
                  severity: 'medium',
                },
              ],
            }) +
            '</REVIEW_VERDICT_JSON>'
          );
        }
        if (role.includes('tester')) {
          return (
            '<TEST_VERDICT_JSON>' +
            JSON.stringify({
              verdict: 'PASS',
              summary: '测试通过',
              executedCommands: [],
              addedTests: [],
              issues: [],
              deferredFindings: [
                {
                  title: '高水位下 Tester 派生项不应入池',
                  description: '应被 Valve 1 抑制',
                  evidence: 'mod_t.ts:1',
                  filePaths: ['apps/cloud/src/mod_t.ts'],
                  surface: 'tests',
                  severity: 'medium',
                },
              ],
            }) +
            '</TEST_VERDICT_JSON>'
          );
        }
        return (
          '<EVOLVER_FEEDBACK_JSON>' +
          JSON.stringify({
            nodeHealthScore: 95,
            summary: '收口完成',
            lessonTitle: null,
            deferredFindings: [
              {
                title: '高水位下 Evolver 派生项不应入池',
                description: '应被 Valve 1 抑制',
                evidence: 'mod_e.ts:1',
                filePaths: ['apps/cloud/src/mod_e.ts'],
                surface: 'boundary',
                severity: 'medium',
              },
            ],
          }) +
          '</EVOLVER_FEEDBACK_JSON>'
        );
      };

      const waitForRun = async (runId: string) => {
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          const [row] = await server.dbHandle.db
            .select()
            .from(projectOptimizationRuns)
            .where(eq(projectOptimizationRuns.id, runId))
            .limit(1);
          if (row && !['running', 'verifying'].includes(row.status)) return row;
          await new Promise((r) => setTimeout(r, 60));
        }
        throw new Error(`Timed out waiting for run ${runId}`);
      };

      const spillRunStart = await apiJson<{ run: { id: string } }>(
        `/api/learnings/projects/${projectId}/optimize-run`,
        { method: 'POST', body: { findingIds: ['pof_bulk_1'] } },
      );
      expect(spillRunStart.status).toBe(201);
      const spillRunDone = await waitForRun(spillRunStart.data.run.id);
      expect(spillRunDone.status).toBe('auto_merged');
      const spillReport = (spillRunDone.gateReportJson ?? {}) as { discoveredFindingsCount?: number };
      expect(spillReport.discoveredFindingsCount ?? 0).toBe(0);

      // Confirm open count strictly decreased (221 -> 220) and zero derived findings leaked in!
      const findingsAfterValve1 = await apiJson<{ summary: { open: number }; items: Array<{ title: string }> }>(
        `/api/learnings/projects/${projectId}/findings?status=open&limit=500`,
      );
      expect(findingsAfterValve1.data.summary.open).toBe(220);
      expect(findingsAfterValve1.data.items.some((f) => f.title.includes('不应入池'))).toBe(false);

      // ==================== VALVE 4A: 6-Role Gate 4 Infra Error -> Clean gate_failed (No review_ready, No Finding Poisoning) ====================
      activeDiffFiles = [];
      verifyShouldThrowInfraError = true;
      const infraRunStart = await apiJson<{ run: { id: string } }>(
        `/api/learnings/projects/${projectId}/optimize-run`,
        { method: 'POST', body: { findingIds: ['pof_bulk_2'] } },
      );
      expect(infraRunStart.status).toBe(201);
      const infraRunDone = await waitForRun(infraRunStart.data.run.id);
      expect(infraRunDone.status).toBe('gate_failed');
      const infraReport = (infraRunDone.gateReportJson ?? {}) as {
        gate4Verifiers?: { infraError?: boolean };
      };
      expect(infraReport.gate4Verifiers?.infraError).toBe(true);
      expect(discardedBranches.length).toBeGreaterThanOrEqual(1);
      // Claimed finding MUST be released back to `open` with `attemptCount === 0` (decremented, not poisoned!)
      const [releasedInfraFinding] = await server.dbHandle.db
        .select()
        .from(projectOptimizationFindings)
        .where(eq(projectOptimizationFindings.id, 'pof_bulk_2'))
        .limit(1);
      expect(releasedInfraFinding?.status).toBe('open');
      expect(releasedInfraFinding?.attemptCount).toBe(0);
      verifyShouldThrowInfraError = false;

      // ==================== VALVE 3 + VALVE 4B: Global Cap (3) + Real Cron Gate + Drain Cap + One-Click Batch Discard ====================
      // Provision the real resident session + scheduled cron automation for this project
      const ensureRes = await apiJson<{ automation: { id: string } }>('/api/learnings/resident/ensure', {
        method: 'POST',
        body: { projectId },
      });
      expect(ensureRes.status).toBe(200);
      const residentAutoId = ensureRes.data.automation.id;
      expect(residentAutoId).toBeTruthy();

      // Seed 3 `review_ready` runs with candidate tasks, linked pending approvals, and claimed findings
      const reviewRunIds = ['por_rev_cap_1', 'por_rev_cap_2', 'por_rev_cap_3'];
      for (let i = 0; i < reviewRunIds.length; i++) {
        const rid = reviewRunIds[i]!;
        const tid = `t-rev-cap-${i + 1}`;
        const aid = `apr_rev_cap_${i + 1}`;
        const fid = `pof_bulk_${10 + i}`;
        await server.dbHandle.db.insert(tasksTable).values({
          id: tid,
          projectId,
          hostId,
          title: `Opt Candidate ${i + 1}`,
          harness: 'codex',
          model: 'gpt-5.4',
          status: 'review',
          mode: 'worktree',
          branchName: `evo/rev-cap-${i + 1}`,
          worktreePath: `/repos/.cc-worktrees/rev-cap-${i + 1}`,
        });
        await server.dbHandle.db.insert(projectOptimizationRuns).values({
          id: rid,
          projectId,
          hostId,
          candidateTaskId: tid,
          auditDimension: 'web-visible-ui-ux',
          branchName: `evo/rev-cap-${i + 1}`,
          worktreePath: `/repos/.cc-worktrees/rev-cap-${i + 1}`,
          harness: 'codex',
          model: 'gpt-5.4',
          status: 'review_ready',
          disposalPolicy: 'review_card',
          summary: `Pending review proposal #${i + 1}`,
          gateReportJson: { pendingApprovalId: aid },
        });
        await server.dbHandle.db.insert(approvalsTable).values({
          id: aid,
          taskId: tid,
          sessionId: tid,
          hostId,
          harness: 'codex',
          rpcRequestId: `mcp_opt_${rid}`,
          category: 'optimization_review',
          title: `Opt Review ${i + 1}`,
          commandText: `git merge evo/rev-cap-${i + 1}`,
          rawInputJson: { optimizationRunId: rid },
          status: 'pending',
        });
        await server.dbHandle.db
          .update(projectOptimizationFindings)
          .set({ status: 'in_progress', claimedRunId: rid, attemptCount: 1 })
          .where(eq(projectOptimizationFindings.id, fid));
      }

      // Valve 3A: Trigger real `system:cron` wakeup while 3 `review_ready` proposals exist ->
      // MUST skip cleanly with `skipped_waiting_human` and create ZERO new optimization runs!
      const runsBeforeCron = (
        await apiJson<{ runs: Array<{ id: string }> }>(`/api/learnings/projects/${projectId}/optimizer`)
      ).data.runs.length;
      await server.dbHandle.executeRaw(
        `UPDATE automations SET enabled = TRUE, run_at = NOW() - INTERVAL '1 second' WHERE id = '${residentAutoId}';`,
      );
      let cronSkipRun: { status: string; note: string | null } | undefined;
      for (let i = 0; i < 80; i++) {
        const autoRes = await apiJson<{
          recentRuns: Array<{ automationId: string; status: string; note: string | null }>;
        }>('/api/automations');
        const hit = autoRes.data.recentRuns.find((r) => r.automationId === residentAutoId);
        if (hit) {
          cronSkipRun = hit;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(cronSkipRun?.status).toBe('skipped_waiting_human');
      expect(cronSkipRun?.note ?? '').toContain('全局上限 3');
      const runsAfterCron = (
        await apiJson<{ runs: Array<{ id: string }> }>(`/api/learnings/projects/${projectId}/optimizer`)
      ).data.runs.length;
      expect(runsAfterCron).toBe(runsBeforeCron);

      // Valve 3B: `delegate-all` at 3 `review_ready` proposals MUST immediately pause with `review_backlog_cap`!
      const drainCappedRes = await apiJson<{
        drainState: { active: boolean; pausedReason: string | null };
        startedRun: unknown;
      }>(`/api/learnings/projects/${projectId}/findings/delegate-all`, {
        method: 'POST',
        body: { mode: 'serial', maxConcurrency: 1, batchSize: 50 },
      });
      expect(drainCappedRes.status).toBe(200);
      expect(drainCappedRes.data.startedRun).toBeNull();
      expect(drainCappedRes.data.drainState.pausedReason).toBe('review_backlog_cap');

      // Pause drain before batch discard so discard does not immediately launch a new background batch during assertions
      await apiJson(`/api/learnings/projects/${projectId}/findings/pause-delegate`, {
        method: 'POST',
        body: {},
      });

      // Valve 4B: One-click Batch Discard Pending Reviews cleanly discards all 3, syncs approvals,
      // releases findings back to `open` with decremented `attemptCount`, and keeps `failureBlacklistJson` empty!
      const batchDiscardRes = await apiJson<{
        discardedCount: number;
        failedCount: number;
        discardedRunIds: string[];
        message: string;
      }>(`/api/learnings/projects/${projectId}/optimization-runs/batch-discard-reviews`, {
        method: 'POST',
        body: { note: '清理上线前历史提案' },
      });
      expect(batchDiscardRes.status).toBe(200);
      expect(batchDiscardRes.data.discardedCount).toBe(3);
      expect(batchDiscardRes.data.failedCount).toBe(0);

      for (let i = 0; i < reviewRunIds.length; i++) {
        const [rRow] = await server.dbHandle.db
          .select()
          .from(projectOptimizationRuns)
          .where(eq(projectOptimizationRuns.id, reviewRunIds[i]!))
          .limit(1);
        expect(rRow?.status).toBe('discarded');
        const [aRow] = await server.dbHandle.db
          .select()
          .from(approvalsTable)
          .where(eq(approvalsTable.id, `apr_rev_cap_${i + 1}`))
          .limit(1);
        expect(aRow?.status).toBe('denied');
        const [fRow] = await server.dbHandle.db
          .select()
          .from(projectOptimizationFindings)
          .where(eq(projectOptimizationFindings.id, `pof_bulk_${10 + i}`))
          .limit(1);
        expect(fRow?.status).toBe('open');
        expect(fRow?.attemptCount).toBe(0);
      }

      const [cfgAfterDiscard] = await server.dbHandle.db
        .select()
        .from(projectOptimizationConfigs)
        .where(eq(projectOptimizationConfigs.projectId, projectId))
        .limit(1);
      expect(
        Array.isArray(cfgAfterDiscard?.failureBlacklistJson)
          ? cfgAfterDiscard!.failureBlacklistJson.length
          : 0,
      ).toBe(0);
    } finally {
      hostWs?.close();
      await server.close();
    }
  }, 45_000);
});
