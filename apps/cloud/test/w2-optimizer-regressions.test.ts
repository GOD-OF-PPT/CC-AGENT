import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import {
  projectOptimizationFindings,
  projectOptimizationRuns,
} from '../src/db/schema.js';
import { canonicalProjectRepoKey } from '../src/learning/projectOptimizer.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';

function extractCookie(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  for (const part of setCookieHeader.split(/,\s*(?=[^;]+=)/)) {
    const first = part.split(';')[0]?.trim();
    if (first?.startsWith(`${name}=`)) return first;
  }
  return null;
}

describe('W2 optimizer regression fixes', () => {
  it('links cross-slice feedback claims, paginates findings, discards orphan runs, reconciles on host online, and falls back on busy resident scan', async () => {
    const server: RunningCloudServer = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      sessionSecret: 'test-w2-optimizer-secret-32-chars!!',
      bootstrapToken: 'test-w2-bootstrap',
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
    const capturedSessions: Array<{
      sessionId?: string;
      prompt: string;
      harness?: string;
      model?: string;
    }> = [];
    let seqCounter = 0;
    let mockDiffFiles: Array<{
      path: string;
      status: string;
      additions: number;
      deletions: number;
      patch: string;
    }> = [];

    const attachHostSocket = async (deviceToken: string, hostId: string): Promise<WebSocket> => {
      const ws = new WebSocket(`${server.wsUrl}/ws/host`, {
        headers: { authorization: `Bearer ${deviceToken}` },
      });
      await new Promise<void>((resolve, reject) => {
        ws.on('open', () => {
          ws.send(
            JSON.stringify(
              createWSFrame('host.hello', {
                hostId,
                name: 'WIN-W2-OPTIMIZER',
                os: 'windows',
                arch: 'amd64',
                version: '0.4.35',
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
          const p = (frame.payload ?? {}) as Record<string, unknown>;
          if (frame.type === 'session.start' || frame.type === 'session.send' || frame.type === 'session.steer') {
            if (frame.type === 'session.start') {
              capturedSessions.push({
                sessionId: typeof p.sessionId === 'string' ? p.sessionId : undefined,
                prompt: String(p.initialPrompt ?? p.prompt ?? ''),
                harness: typeof p.harness === 'string' ? p.harness : undefined,
                model: typeof p.model === 'string' ? p.model : undefined,
              });
            }
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  {
                    ok: true,
                    data: {
                      sessionId: p.sessionId ?? `ses_w2_${capturedSessions.length}`,
                      externalThreadId: `ext_w2_${capturedSessions.length}`,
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
          if (frame.type === 'git.worktree.finish') {
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data:
                      p.action === 'merge' || p.action === 'guarded_merge'
                        ? {
                            action: 'merge',
                            mergedHead: 'feedface1234',
                            commitSha: 'feedface1234',
                            cleaned: true,
                          }
                        : { action: 'discard', cleaned: true },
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
          if (frame.type === 'skills.poll') {
            ws.send(
              JSON.stringify(
                createWSFrame('skills.report', { hostId, items: [] }, { id: frame.id }),
              ),
            );
            return;
          }
          if (
            frame.type === 'git.learning.write' ||
            frame.type === 'git.worktree.read_file' ||
            frame.type === 'git.files.read'
          ) {
            ws.send(
              JSON.stringify(
                createWSFrame('git.response', { ok: true, data: {} }, { id: frame.id }),
              ),
            );
          }
        });
      });
      hostWs = ws;
      return ws;
    };

    const sendHostEvent = (
      ws: WebSocket,
      hostId: string,
      taskId: string,
      sessionId: string,
      eventType: 'message' | 'status',
      payload: Record<string, unknown>,
    ) => {
      seqCounter += 1;
      ws.send(
        JSON.stringify(
          createWSFrame('host.event', {
            hostId,
            taskId,
            sessionId,
            seq: seqCounter,
            eventType,
            payload,
          }),
        ),
      );
    };

    try {
      const startRes = await apiJson<{ userId: string; totpSecret: string }>(
        '/api/auth/bootstrap/start',
        {
          method: 'POST',
          body: {
            bootstrapToken: 'test-w2-bootstrap',
            username: 'admin',
            displayName: 'Admin',
          },
        },
      );
      expect(startRes.status).toBe(200);
      const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'test-w2-bootstrap',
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
        body: { labelHint: 'WIN-W2-OPTIMIZER' },
      });
      const exchanged = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pair.data.code,
          name: 'WIN-W2-OPTIMIZER',
          os: 'windows',
          arch: 'amd64',
          version: '0.4.35',
          defaultCloneRoot: 'E:\\githome',
        },
      });
      const hostId = exchanged.data.hostId;
      const deviceToken = exchanged.data.deviceToken;
      await attachHostSocket(deviceToken, hostId);

      const projRes = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: {
          hostId,
          name: 'CC-AGENT',
          repoPath: 'E:\\githome\\cc-agent',
          defaultBranch: 'main',
          safeCommands: ['pnpm typecheck'],
        },
      });
      expect(projRes.status).toBe(201);
      const projectId = projRes.data.id;
      const canonicalRepo = canonicalProjectRepoKey({
        name: 'CC-AGENT',
        repoPath: 'E:\\githome\\cc-agent',
      });

      const cfgRes = await apiJson(`/api/learnings/projects/${projectId}/optimizer`, {
        method: 'POST',
        body: {
          enabled: true,
          executionMode: 'isolated_worktree',
          disposalPolicy: 'review_card',
          uiDisposalPolicy: 'review_card',
          pipelineMode: 'multi_agent_6role',
          verifyCommands: ['pnpm typecheck'],
          primaryExecutor: { harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' },
        },
      });
      expect(cfgRes.status).toBe(200);

      // ===== #3: cross-slice feedback reassociation preserves verified slice/files and exact closure =====
      const s623Key = 'evolution.system2-feature-pipeline.backlog-diff-review-ui';
      const s313Key = 'orchestration.mcp-subtasks-team.team-board-contracts';
      await server.dbHandle.executeRaw(
        `INSERT INTO project_optimization_findings
          (id, project_id, canonical_repo_key, fingerprint, audit_dimension, feature_node_key, surface, disposal_track, severity, title, description, evidence, file_paths_json, status, attempt_count, created_at, updated_at)
         VALUES
          ('fb_board_w2', '${projectId}', '${canonicalRepo}', 'fp_fb_board_w2', 'web-visible-ui-ux', '${s623Key}', 'ui_ux', 'ui_review_card', 'high', '看板反馈：会话释放被误标为待审查', '看板把普通会话释放归入待审查列', 'KanbanBoardPage', '["apps/web/src/features/automations/AutomationsUsagePage.tsx","apps/cloud/src/learning/projectOptimizer.ts"]'::jsonb, 'open', 0, NOW(), NOW()),
          ('pof_sibling_board_w2', '${projectId}', '${canonicalRepo}', 'fp_sibling_board_w2', 'web-visible-ui-ux', '${s313Key}', 'ui_ux', 'ui_review_card', 'medium', '同目录未修改问题', '同目录其他看板文件问题', 'OtherBoardWidget', '["apps/web/src/features/board/OtherBoardWidget.tsx"]'::jsonb, 'open', 0, NOW(), NOW());`,
      );
      const preFindings = await apiJson<{
        items: Array<{ id: string; filePaths: string[] }>;
      }>(`/api/learnings/projects/${projectId}/findings?status=open`);
      expect(preFindings.data.items.map((f) => f.id)).toContain('fb_board_w2');
      const feedbackRun = await apiJson<{
        run: { id: string; candidateTaskId: string; sessionId: string; featureNodeKey: string };
      }>(`/api/learnings/projects/${projectId}/optimize-run`, {
        method: 'POST',
        body: { findingIds: ['fb_board_w2'] },
      });
      expect(feedbackRun.status).toBe(201);
      expect(feedbackRun.data.run.featureNodeKey).toBe(s623Key);
      const scannerSessionCount = capturedSessions.length;
      expect(scannerSessionCount).toBeGreaterThanOrEqual(1);
      sendHostEvent(
        hostWs!,
        hostId,
        feedbackRun.data.run.candidateTaskId,
        feedbackRun.data.run.sessionId,
        'message',
        {
          role: 'assistant',
          text:
            '已完成扫描。\n<SCAN_REPORT_JSON>' +
            JSON.stringify({
              verdict: 'NEEDS_OPTIMIZATION',
              healthScore: 72,
              summary: '核实看板反馈实际位于团队看板切片',
              findings: [
                {
                  title: '看板反馈：会话释放被误标为待审查',
                  severity: 'high',
                  surface: 'ui_ux',
                  filePaths: ['apps/web/src/features/board/KanbanBoardPage.tsx'],
                  evidence: 'KanbanBoardPage.tsx:25',
                  description: '看板把普通会话释放归入待审查列',
                },
              ],
            }) +
            '</SCAN_REPORT_JSON>',
        },
      );
      sendHostEvent(
        hostWs!,
        hostId,
        feedbackRun.data.run.candidateTaskId,
        feedbackRun.data.run.sessionId,
        'status',
        { status: 'idle', turn: 'completed' },
      );
      for (let i = 0; i < 80; i++) {
        if (capturedSessions.length >= scannerSessionCount + 1) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(capturedSessions.length).toBeGreaterThanOrEqual(scannerSessionCount + 1);
      expect(capturedSessions[capturedSessions.length - 1]!.prompt).toContain(
        'apps/web/src/features/board/KanbanBoardPage.tsx',
      );
      const afterReassociate = await apiJson<{
        findings: Array<{
          id: string;
          status: string;
          featureNodeKey: string | null;
          filePaths: string[];
        }>;
        runs: Array<{ id: string; gateReport: Record<string, unknown> }>;
      }>(`/api/learnings/projects/${projectId}/optimizer`);
      const linkedFinding = afterReassociate.data.findings.find((f) => f.id === 'fb_board_w2')!;
      expect(linkedFinding.featureNodeKey).toBe(s313Key);
      expect(linkedFinding.filePaths).toEqual(['apps/web/src/features/board/KanbanBoardPage.tsx']);
      expect(linkedFinding.status).toBe('in_progress');
      expect(
        afterReassociate.data.findings.find((f) => f.id === 'pof_sibling_board_w2')?.status,
      ).toBe('open');
      const feedbackRunView = afterReassociate.data.runs.find(
        (r) => r.id === feedbackRun.data.run.id,
      )!;
      expect(
        Array.isArray(
          (feedbackRunView.gateReport.scanReport as { findings?: Array<{ linkedClaimedFindingId?: string }> })
            ?.findings,
        ) &&
          (feedbackRunView.gateReport.scanReport as { findings: Array<{ linkedClaimedFindingId?: string }> })
            .findings[0]?.linkedClaimedFindingId,
      ).toBe('fb_board_w2');
      // Ensure no duplicate backlog row was created for the same feedback.
      expect(
        afterReassociate.data.findings.filter((f) => f.id === 'fb_board_w2'),
      ).toHaveLength(1);

      // Complete the remaining 6-role stages so the board file is actually touched, then merge.
      const waitForCapturedSessions = async (minCount: number) => {
        for (let i = 0; i < 100; i++) {
          if (capturedSessions.length >= minCount) return capturedSessions[minCount - 1]!;
          await new Promise((r) => setTimeout(r, 30));
        }
        const [dbg] = await server.dbHandle.db
          .select({
            status: projectOptimizationRuns.status,
            pipelineStage: projectOptimizationRuns.pipelineStage,
            summary: projectOptimizationRuns.summary,
          })
          .from(projectOptimizationRuns)
          .where(eq(projectOptimizationRuns.id, feedbackRun.data.run.id));
        throw new Error(
          `Timed out waiting for captured session count ${minCount} (have ${capturedSessions.length}, run=${JSON.stringify(dbg)})`,
        );
      };
      const sendCurrentRunTurn = async (text: string, expectedSessionId?: string) => {
        let row: { sessionId: string | null; status: string } | undefined;
        for (let i = 0; i < 60; i++) {
          const [latest] = await server.dbHandle.db
            .select({
              sessionId: projectOptimizationRuns.sessionId,
              status: projectOptimizationRuns.status,
            })
            .from(projectOptimizationRuns)
            .where(eq(projectOptimizationRuns.id, feedbackRun.data.run.id));
          row = latest;
          if (
            row?.status === 'running' &&
            row?.sessionId &&
            (!expectedSessionId || row.sessionId === expectedSessionId)
          ) {
            break;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(row?.status).toBe('running');
        sendHostEvent(
          hostWs!,
          hostId,
          feedbackRun.data.run.candidateTaskId,
          row?.sessionId ?? '',
          'message',
          { role: 'assistant', text },
        );
        sendHostEvent(
          hostWs!,
          hostId,
          feedbackRun.data.run.candidateTaskId,
          row?.sessionId ?? '',
          'status',
          { status: 'idle', turn: 'completed' },
        );
      };

      const archSes = await waitForCapturedSessions(scannerSessionCount + 1); // architect launched
      await sendCurrentRunTurn(
        '<PLAN_SPEC_JSON>' +
          JSON.stringify({
            changeKind: 'ui_ux',
            selectedFindingIndices: [0],
            title: '修复团队看板会话释放归类',
            rootCause: '看板错误归类释放会话',
            antiBandAidCheck: '在状态聚合单一入口修正',
            allowedFiles: ['apps/web/src/features/board/KanbanBoardPage.tsx'],
            nonGoals: [],
            sevenStateContract: '正常与空态一致',
            targetedTests: [],
          }) +
          '</PLAN_SPEC_JSON>',
        archSes.sessionId,
      );
      const implSes = await waitForCapturedSessions(scannerSessionCount + 2); // implementer launched
      mockDiffFiles = [
        {
          path: 'apps/web/src/features/board/KanbanBoardPage.tsx',
          status: 'modified',
          additions: 8,
          deletions: 2,
          patch: '@@ -1,1 +1,3 @@\n+// verified board fix',
        },
      ];
      await sendCurrentRunTurn(
        '<IMPLEMENT_REPORT_JSON>{"summary":"修复看板归类","touchedFiles":["apps/web/src/features/board/KanbanBoardPage.tsx"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>',
        implSes.sessionId,
      );
      const revSes = await waitForCapturedSessions(scannerSessionCount + 3); // reviewer launched
      await sendCurrentRunTurn(
        '<REVIEW_VERDICT_JSON>{"verdict":"PASS","scopeOk":true,"antiBandAidOk":true,"hasDeterministicBlocker":false,"summary":"通过","issues":[]}</REVIEW_VERDICT_JSON>',
        revSes.sessionId,
      );
      const testSes = await waitForCapturedSessions(scannerSessionCount + 4); // tester launched
      await sendCurrentRunTurn(
        '<TEST_VERDICT_JSON>{"verdict":"PASS","summary":"通过","executedCommands":["pnpm typecheck"],"addedTests":[],"issues":[]}</TEST_VERDICT_JSON>',
        testSes.sessionId,
      );
      const evoSes = await waitForCapturedSessions(scannerSessionCount + 5); // evolver launched
      await sendCurrentRunTurn(
        '<EVOLVER_FEEDBACK_JSON>{"nodeHealthScore":94,"summary":"看板反馈修复完成","lessonTitle":null,"deferredFindings":[]}</EVOLVER_FEEDBACK_JSON>',
        evoSes.sessionId,
      );
      let reviewReadyRun:
        | { id: string; status: string; resolvedFindingIds?: string[] }
        | undefined;
      for (let i = 0; i < 100; i++) {
        const [row] = await server.dbHandle.db
          .select({
            id: projectOptimizationRuns.id,
            status: projectOptimizationRuns.status,
            gateReportJson: projectOptimizationRuns.gateReportJson,
          })
          .from(projectOptimizationRuns)
          .where(eq(projectOptimizationRuns.id, feedbackRun.data.run.id));
        if (row?.status === 'review_ready' || row?.status === 'auto_merged') {
          reviewReadyRun = {
            id: row.id,
            status: row.status,
            resolvedFindingIds: Array.isArray((row.gateReportJson as { resolvedFindingIds?: unknown })?.resolvedFindingIds)
              ? ((row.gateReportJson as { resolvedFindingIds: string[] }).resolvedFindingIds)
              : [],
          };
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(reviewReadyRun?.status).toBe('review_ready');
      const mergeFeedback = await apiJson<{
        run: { status: string; resolvedFindingIds?: string[] };
      }>(`/api/learnings/optimization-runs/${feedbackRun.data.run.id}/dispose`, {
        method: 'POST',
        body: { action: 'merge' },
      });
      expect(mergeFeedback.status).toBe(200);
      expect(mergeFeedback.data.run.status).toBe('merged_manual');
      expect(mergeFeedback.data.run.resolvedFindingIds).toEqual(['fb_board_w2']);
      const afterFeedbackMerge = await apiJson<{
        findings: Array<{ id: string; status: string; resolvedRunId: string | null }>;
      }>(`/api/learnings/projects/${projectId}/optimizer`);
      const resolvedFeedback = afterFeedbackMerge.data.findings.find(
        (f) => f.id === 'fb_board_w2',
      )!;
      expect(resolvedFeedback.status).toBe('resolved');
      expect(resolvedFeedback.resolvedRunId).toBe(feedbackRun.data.run.id);
      expect(
        afterFeedbackMerge.data.findings.find((f) => f.id === 'pof_sibling_board_w2')?.status,
      ).toBe('open');

      // ===== #22: explicit cross-slice IDs claim exactly one lead finding; duplicate submit reuses active run =====
      await server.dbHandle.executeRaw(
        `INSERT INTO project_optimization_findings
          (id, project_id, canonical_repo_key, fingerprint, audit_dimension, feature_node_key, surface, disposal_track, severity, title, description, evidence, file_paths_json, status, attempt_count, created_at, updated_at)
         VALUES
          ('pof_cross_high_w2', '${projectId}', '${canonicalRepo}', 'fp_cross_high_w2', 'web-visible-ui-ux', NULL, 'ui_ux', 'ui_review_card', 'high', '看板高优问题', '高优', 'KanbanBoardPage.tsx', '["apps/web/src/features/board/KanbanBoardPage.tsx"]'::jsonb, 'open', 0, NOW() - INTERVAL '2 hours', NOW()),
          ('pof_cross_med_w2', '${projectId}', '${canonicalRepo}', 'fp_cross_med_w2', 'web-visible-ui-ux', NULL, 'ui_ux', 'ui_review_card', 'medium', '面板中优问题', '中优', 'AutomationsUsagePage.tsx', '["apps/web/src/features/automations/AutomationsUsagePage.tsx"]'::jsonb, 'open', 0, NOW() - INTERVAL '1 hour', NOW());`,
      );
      const crossRun = await apiJson<{
        run: { id: string; gateReport: { claimedFindingIds?: string[] } };
      }>(`/api/learnings/projects/${projectId}/optimize-run`, {
        method: 'POST',
        body: { findingIds: ['pof_cross_med_w2', 'pof_cross_high_w2'] },
      });
      expect(crossRun.status).toBe(201);
      expect(crossRun.data.run.gateReport.claimedFindingIds).toEqual(['pof_cross_high_w2']);
      const dupRun = await apiJson<{
        run: { id: string; gateReport: { claimedFindingIds?: string[] } };
      }>(`/api/learnings/projects/${projectId}/optimize-run`, {
        method: 'POST',
        body: { findingIds: ['pof_cross_med_w2', 'pof_cross_high_w2'] },
      });
      expect(dupRun.status).toBe(201);
      expect(dupRun.data.run.id).toBe(crossRun.data.run.id);
      expect(dupRun.data.run.gateReport.claimedFindingIds).toEqual(['pof_cross_high_w2']);
      const claimedRows = await server.dbHandle.db
        .select({
          id: projectOptimizationFindings.id,
          status: projectOptimizationFindings.status,
          attemptCount: projectOptimizationFindings.attemptCount,
        })
        .from(projectOptimizationFindings)
        .where(eq(projectOptimizationFindings.canonicalRepoKey, canonicalRepo));
      expect(claimedRows.find((r) => r.id === 'pof_cross_high_w2')).toMatchObject({
        status: 'in_progress',
        attemptCount: 1,
      });
      expect(claimedRows.find((r) => r.id === 'pof_cross_med_w2')).toMatchObject({
        status: 'open',
        attemptCount: 0,
      });
      await apiJson(`/api/learnings/optimization-runs/${crossRun.data.run.id}/dispose`, {
        method: 'POST',
        body: { action: 'discard' },
      });

      // ===== #23: server-side status/surface filter + offset pagination unifies summary and list =====
      const proj2Res = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: {
          hostId,
          name: 'PAGINATION-REPO',
          repoPath: 'E:\\githome\\pagination-repo',
          defaultBranch: 'main',
          safeCommands: [],
        },
      });
      expect(proj2Res.status).toBe(201);
      const project2Id = proj2Res.data.id;
      const canonicalRepo2 = canonicalProjectRepoKey({
        name: 'PAGINATION-REPO',
        repoPath: 'E:\\githome\\pagination-repo',
      });
      const valueRows: string[] = [];
      for (let i = 0; i < 80; i++) {
        valueRows.push(
          `('pof_pg_open_${i}', '${project2Id}', '${canonicalRepo2}', 'fp_pg_open_${i}', 'web-visible-ui-ux', NULL, 'ui_ux', 'ui_review_card', 'high', '分页待修 ${i}', 'desc', 'ev', '["apps/web/src/features/board/KanbanBoardPage.tsx"]'::jsonb, 'open', 0, NOW() - INTERVAL '${80 - i} minutes', NOW())`,
        );
      }
      valueRows.push(
        `('pof_pg_dismissed_1', '${project2Id}', '${canonicalRepo2}', 'fp_pg_dismissed_1', 'web-visible-ui-ux', NULL, 'ui_ux', 'ui_review_card', 'high', '唯一已忽略问题', 'desc', 'ev', '["apps/web/src/features/board/KanbanBoardPage.tsx"]'::jsonb, 'dismissed', 0, NOW() - INTERVAL '90 minutes', NOW())`,
      );
      await server.dbHandle.executeRaw(
        `INSERT INTO project_optimization_findings
          (id, project_id, canonical_repo_key, fingerprint, audit_dimension, feature_node_key, surface, disposal_track, severity, title, description, evidence, file_paths_json, status, attempt_count, created_at, updated_at)
         VALUES ${valueRows.join(',')};`,
      );
      const pageDefault = await apiJson<{
        items: Array<{ id: string; status: string }>;
        summary: { total: number; open: number; dismissed: number };
        total: number;
        hasMore: boolean;
      }>(`/api/learnings/projects/${project2Id}/findings?limit=80`);
      expect(pageDefault.status).toBe(200);
      expect(pageDefault.data.summary).toMatchObject({ total: 81, open: 80, dismissed: 1 });
      expect(pageDefault.data.items).toHaveLength(80);
      expect(pageDefault.data.total).toBe(81);
      expect(pageDefault.data.hasMore).toBe(true);
      expect(pageDefault.data.items.some((f) => f.id === 'pof_pg_dismissed_1')).toBe(false);
      const dismissedPage = await apiJson<{
        items: Array<{ id: string; status: string }>;
        total: number;
        hasMore: boolean;
      }>(`/api/learnings/projects/${project2Id}/findings?status=dismissed`);
      expect(dismissedPage.data.items.map((i) => i.id)).toEqual(['pof_pg_dismissed_1']);
      expect(dismissedPage.data.total).toBe(1);
      expect(dismissedPage.data.hasMore).toBe(false);
      const offsetPage = await apiJson<{
        items: Array<{ id: string }>;
        total: number;
        hasMore: boolean;
      }>(`/api/learnings/projects/${project2Id}/findings?status=open&limit=30&offset=60`);
      expect(offsetPage.data.items).toHaveLength(20);
      expect(offsetPage.data.total).toBe(80);
      expect(offsetPage.data.hasMore).toBe(false);

      // ===== #37: discard converges orphan review_ready run with deleted candidate task + releases claim =====
      await server.dbHandle.executeRaw(
        `INSERT INTO project_optimization_runs
          (id, project_id, host_id, candidate_task_id, session_id, audit_dimension, harness, model, status, disposal_policy, gate_report_json, summary, created_at)
         VALUES
          ('por_orphan_discard_w2', '${projectId}', '${hostId}', NULL, NULL, 'web-visible-ui-ux', 'codex', 'gpt-5.4', 'review_ready', 'review_card', '{"claimedFindingIds":["pof_orphan_discard_w2"]}'::jsonb, '待确认孤儿运行', NOW());
         INSERT INTO project_optimization_findings
          (id, project_id, canonical_repo_key, fingerprint, audit_dimension, feature_node_key, surface, disposal_track, severity, title, description, evidence, file_paths_json, status, claimed_run_id, attempt_count, created_at, updated_at)
         VALUES
          ('pof_orphan_discard_w2', '${projectId}', '${canonicalRepo}', 'fp_orphan_discard_w2', 'web-visible-ui-ux', NULL, 'ui_ux', 'ui_review_card', 'high', '孤儿沙箱认领问题', 'desc', 'ev', '["apps/web/src/features/board/KanbanBoardPage.tsx"]'::jsonb, 'in_progress', 'por_orphan_discard_w2', 1, NOW(), NOW());`,
      );
      const orphanDiscard = await apiJson<{ run: { status: string; summary: string } }>(
        '/api/learnings/optimization-runs/por_orphan_discard_w2/dispose',
        { method: 'POST', body: { action: 'discard' } },
      );
      expect(orphanDiscard.status).toBe(200);
      expect(orphanDiscard.data.run.status).toBe('discarded');
      const [orphanFindingRow] = await server.dbHandle.db
        .select({
          status: projectOptimizationFindings.status,
          claimedRunId: projectOptimizationFindings.claimedRunId,
        })
        .from(projectOptimizationFindings)
        .where(eq(projectOptimizationFindings.id, 'pof_orphan_discard_w2'));
      expect(orphanFindingRow).toMatchObject({ status: 'open', claimedRunId: null });

      // ===== #37: host reconnect proactively reconciles orphan running run without panel fetch =====
      await server.dbHandle.executeRaw(
        `INSERT INTO tasks (id, project_id, host_id, title, description, mode, base_branch, branch_name, worktree_path, harness, model, status, source, role, created_at, updated_at)
         VALUES ('t-opt-reconcile-w2', '${projectId}', '${hostId}', 'orphan sandbox', '', 'worktree', 'main', 'agent/t-opt-reconcile-w2', 'E:\\githome\\.cc-worktrees\\t-opt-reconcile-w2', 'codex', 'gpt-5.4', 'running', 'project_self_optimizer', 'project_optimizer', NOW(), NOW());
         INSERT INTO sessions (id, task_id, host_id, harness, model, role, status, started_at, ended_at)
         VALUES ('ses_reconcile_w2', 't-opt-reconcile-w2', '${hostId}', 'codex', 'gpt-5.4', 'project_optimizer', 'interrupted', NOW() - INTERVAL '5 minutes', NOW());
         INSERT INTO project_optimization_runs
          (id, project_id, host_id, candidate_task_id, session_id, audit_dimension, harness, model, status, disposal_policy, gate_report_json, summary, created_at)
         VALUES
          ('por_reconcile_w2', '${projectId}', '${hostId}', 't-opt-reconcile-w2', 'ses_reconcile_w2', 'web-visible-ui-ux', 'codex', 'gpt-5.4', 'running', 'review_card', '{"runKind":"sandbox_repair","claimedFindingIds":["pof_reconcile_w2"]}'::jsonb, '运行中', NOW());
         INSERT INTO project_optimization_findings
          (id, project_id, canonical_repo_key, fingerprint, audit_dimension, feature_node_key, surface, disposal_track, severity, title, description, evidence, file_paths_json, status, claimed_run_id, attempt_count, created_at, updated_at)
         VALUES
          ('pof_reconcile_w2', '${projectId}', '${canonicalRepo}', 'fp_reconcile_w2', 'web-visible-ui-ux', NULL, 'ui_ux', 'ui_review_card', 'high', '重连对账遗留问题', 'desc', 'ev', '["apps/web/src/features/board/KanbanBoardPage.tsx"]'::jsonb, 'in_progress', 'por_reconcile_w2', 1, NOW(), NOW());`,
      );
      hostWs!.close();
      await new Promise((r) => setTimeout(r, 120));
      await attachHostSocket(deviceToken, hostId);
      let reconciled = false;
      for (let i = 0; i < 80; i++) {
        const [row] = await server.dbHandle.db
          .select({ status: projectOptimizationRuns.status })
          .from(projectOptimizationRuns)
          .where(eq(projectOptimizationRuns.id, 'por_reconcile_w2'));
        if (row?.status === 'gate_failed') {
          reconciled = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(reconciled).toBe(true);
      const [reconcileFindingRow] = await server.dbHandle.db
        .select({
          status: projectOptimizationFindings.status,
          claimedRunId: projectOptimizationFindings.claimedRunId,
        })
        .from(projectOptimizationFindings)
        .where(eq(projectOptimizationFindings.id, 'pof_reconcile_w2'));
      expect(reconcileFindingRow).toMatchObject({ status: 'open', claimedRunId: null });

      // ===== #26: manual resident scan while chat session busy still starts dedicated optimization run =====
      const ensured = await apiJson<{ task?: { id: string } }>('/api/learnings/resident/ensure', {
        method: 'POST',
        body: { projectId },
      });
      expect(ensured.status).toBe(200);
      await server.dbHandle.executeRaw(
        `UPDATE tasks SET status = 'running' WHERE id = '${ensured.data.task?.id ?? ''}';`,
      );
      const busyScan = await apiJson<{
        ok: boolean;
        status: string;
        optimizationRunId?: string;
        claimedFindingIds?: string[];
      }>('/api/learnings/resident/scan', {
        method: 'POST',
        body: { projectId },
      });
      expect(busyScan.status).toBe(201);
      expect(busyScan.data.status).toBe('woken');
      expect(busyScan.data.optimizationRunId).toBeTruthy();
      const [busyRunRow] = await server.dbHandle.db
        .select({ id: projectOptimizationRuns.id, status: projectOptimizationRuns.status })
        .from(projectOptimizationRuns)
        .where(eq(projectOptimizationRuns.id, busyScan.data.optimizationRunId!));
      expect(busyRunRow?.status).toBe('running');
      await apiJson(`/api/learnings/optimization-runs/${busyRunRow!.id}/dispose`, {
        method: 'POST',
        body: { action: 'discard' },
      });
    } finally {
      if (hostWs && hostWs.readyState === WebSocket.OPEN) {
        hostWs.close();
      }
      await server.close();
    }
  }, 90_000);
});
