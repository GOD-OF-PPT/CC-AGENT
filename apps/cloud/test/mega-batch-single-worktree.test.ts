import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { generateTotpCode } from '../src/auth/totp.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';
import { sessions as sessionsTable } from '../src/db/schema.js';
import { eq } from 'drizzle-orm';
import {
  DEFAULT_MEGA_BATCH_FINDINGS,
  MAX_MEGA_BATCH_FINDINGS,
  MAX_MEGA_BATCH_TESTER_REWORK_ROUNDS,
  MAX_MEGA_BATCH_TOTAL_REWORK_ROUNDS,
  MAX_TESTER_REWORK_ROUNDS,
  buildMegaBatchFindingsManifestMarkdown,
  createInitialMegaBatchShardReceipts,
  parsePlanSpecFromText,
  pickNextRunnableMegaShards,
  shardsShareAnyFile,
  synthesizeDeterministicMegaShardsFromFindings,
  type MegaBatchFindingInput,
} from '../src/learning/multiAgentPipeline.js';
import {
  DEFAULT_MEGA_BATCH_IN_WORKTREE_CONCURRENCY,
  canonicalProjectRepoKey,
  computeMegaBatchDiffBudget,
  computePipelineTimeouts,
  normalizeMegaBatchSize,
  resolveMegaBatchInWorktreeConcurrency,
} from '../src/learning/projectOptimizer.js';

describe('Single-Worktree 50-Finding Serial Mega-Batch & In-Worktree Parallel 6-Role Engine', () => {
  it('partitions 50 findings into file-disjoint shards, wave-schedules shared files safely, and computes 238 -> 5 serial rounds', () => {
    expect(DEFAULT_MEGA_BATCH_FINDINGS).toBe(50);
    expect(MAX_MEGA_BATCH_FINDINGS).toBe(50);
    expect(normalizeMegaBatchSize(undefined)).toBe(50);
    expect(normalizeMegaBatchSize(999)).toBe(50);
    expect(normalizeMegaBatchSize(0)).toBe(1);
    expect(Math.ceil(238 / normalizeMegaBatchSize(undefined))).toBe(5);

    // Build 50 findings where 12 share theme.css and 38 span disjoint feature/cloud/host files
    const findings: MegaBatchFindingInput[] = [];
    for (let i = 1; i <= 50; i++) {
      const filePaths =
        i <= 12
          ? ['apps/web/src/styles/theme.css', `apps/web/src/features/mod${i % 3}/View${i % 3}.tsx`]
          : i <= 30
            ? [`apps/cloud/src/mod_${i}/service.ts`]
            : [`host/internal/pkg_${i}/handler.go`];
      findings.push({
        id: `pof_${i}`,
        severity: i <= 10 ? 'high' : i <= 30 ? 'medium' : 'low',
        surface: i <= 12 ? 'ui_ux' : i <= 30 ? 'cloud' : 'host',
        title: `问题 #${i}`,
        description: `根因描述 #${i}`,
        filePaths,
      });
    }

    const shards = synthesizeDeterministicMegaShardsFromFindings(findings, 8);
    expect(shards.length).toBeGreaterThanOrEqual(2);
    expect(shards.length).toBeLessThanOrEqual(8);
    // Every single finding out of 50 is covered without loss
    const coveredIds = new Set(shards.flatMap((s) => s.findingIds));
    expect(coveredIds.size).toBe(50);
    // All 12 theme.css findings MUST land in the exact same shard so zero concurrent workers ever race on theme.css
    const themeShards = shards.filter((s) =>
      s.allowedFiles.some((f) => f.includes('theme.css')),
    );
    expect(themeShards).toHaveLength(1);
    expect(themeShards[0]!.findingIds).toEqual(
      expect.arrayContaining(['pof_1', 'pof_6', 'pof_12']),
    );

    // Wave scheduler: W1 (a.ts) + W2 (b.ts) run concurrently; W3 (a.ts) waits until W1 completes!
    const receipts = createInitialMegaBatchShardReceipts([
      {
        shardId: 'W1',
        title: 'Shard A1',
        goal: 'fix a.ts part 1',
        findingIds: ['pof_1'],
        allowedFiles: ['apps/cloud/src/a.ts'],
        targetedTests: [],
      },
      {
        shardId: 'W2',
        title: 'Shard B',
        goal: 'fix b.ts',
        findingIds: ['pof_2'],
        allowedFiles: ['apps/cloud/src/b.ts'],
        targetedTests: [],
      },
      {
        shardId: 'W3',
        title: 'Shard A2',
        goal: 'fix a.ts part 2',
        findingIds: ['pof_3'],
        allowedFiles: ['apps/cloud/src/a.ts'],
        targetedTests: [],
      },
    ]);

    expect(shardsShareAnyFile(['apps/cloud/src/a.ts'], ['apps/cloud/src/a.ts'])).toBe(true);
    expect(shardsShareAnyFile(['apps/cloud/src/a.ts'], ['apps/cloud/src/b.ts'])).toBe(false);

    const wave1 = pickNextRunnableMegaShards(receipts, 3);
    expect(wave1.map((s) => s.shardId)).toEqual(['W1', 'W2']);
    receipts[0]!.status = 'running';
    receipts[1]!.status = 'running';
    // While W1 is running, W3 must stay queued even with free concurrency slot 3!
    expect(pickNextRunnableMegaShards(receipts, 3)).toEqual([]);
    // Once W1 passes, W3 is immediately unblocked while W2 continues running!
    receipts[0]!.status = 'passed';
    const wave2 = pickNextRunnableMegaShards(receipts, 3);
    expect(wave2.map((s) => s.shardId)).toEqual(['W3']);

    // Mega-Batch Gate 3 budget scales cleanly for 50 findings
    const scaled = computeMegaBatchDiffBudget(
      { maxTouchedFiles: 6, maxNetAdditions: 500 },
      {
        enabled: true,
        findingCount: 50,
        inWorktreeConcurrency: 3,
        batchSize: 50,
        batchIndex: 1,
        totalPlannedBatches: 5,
        manifestPath: '.agents/task/mega-batch-findings.md',
      },
    );
    expect(scaled.maxTouchedFiles).toBe(60);
    expect(scaled.maxNetAdditions).toBe(6000);

    // PlanSpec parser accepts megaShards across web + cloud + host layers
    const parsedPlan = parsePlanSpecFromText(
      `<PLAN_SPEC_JSON>{"changeKind":"bug_boundary","title":"50 项合批修复","rootCause":"跨层批量收敛","antiBandAidCheck":"文件互斥并修","allowedFiles":[],"nonGoals":[],"sevenStateContract":"全覆盖","targetedTests":["pnpm lint:invariants"],"megaShards":[{"shardId":"W1","title":"Web","goal":"web","findingIds":["pof_1"],"allowedFiles":["apps/web/src/a.tsx"],"targetedTests":[]},{"shardId":"W2","title":"Cloud","goal":"cloud","findingIds":["pof_2"],"allowedFiles":["apps/cloud/src/b.ts"],"targetedTests":[]},{"shardId":"W3","title":"Host","goal":"host","findingIds":["pof_3"],"allowedFiles":["host/internal/c.go"],"targetedTests":[]}]}</PLAN_SPEC_JSON>`,
      null,
      null,
      { isMegaBatch: true, claimedFindingCount: 50 },
    );
    expect(parsedPlan?.megaShards).toHaveLength(3);
    expect(parsedPlan?.allowedFiles).toEqual([
      'apps/web/src/a.tsx',
      'apps/cloud/src/b.ts',
      'host/internal/c.go',
    ]);

    const manifest = buildMegaBatchFindingsManifestMarkdown(findings.slice(0, 3), {
      projectName: 'CC-AGENT',
      runId: 'por_mega_1',
      batchIndex: 1,
      totalPlannedBatches: 5,
      inWorktreeConcurrency: 3,
    });
    expect(manifest).toContain('第 1/5 轮串行大批次');
    expect(manifest).toContain('pof_1');
    expect(manifest).toContain('pof_3');
  });

  it('drains 52 findings in 2 serial single-worktree rounds (50 + 2), executes parallel disjoint workers in 1 worktree without killing siblings, and completes 1 unified 6-role cycle', async () => {
    const extractCookie = (setCookieHeader: string | null, name: string): string | null => {
      if (!setCookieHeader) return null;
      const parts = setCookieHeader.split(/,\s*(?=[^;]+=)/);
      for (const part of parts) {
        const first = part.split(';')[0]?.trim();
        if (first?.startsWith(`${name}=`)) return first;
      }
      return null;
    };

    const server: RunningCloudServer = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      sessionSecret: 'test-mega-batch-secret-32-chars!!',
      bootstrapToken: 'test-mega-bootstrap',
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

      // Bootstrap admin & host + repo project
      const boot = await apiJson<{ userId: string; totpSecret: string }>(
        '/api/auth/bootstrap/start',
        {
          method: 'POST',
          body: { bootstrapToken: 'test-mega-bootstrap', username: 'admin', displayName: 'Admin' },
        },
      );
      const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'test-mega-bootstrap',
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
        body: { labelHint: 'MEGA-HOST' },
      });
      const pair = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pairCode.data.code,
          name: 'MEGA-HOST',
          os: 'darwin',
          arch: 'arm64',
          version: '0.4.36',
          defaultCloneRoot: '/repos',
        },
      });
      const { hostId, deviceToken } = pair.data;

      // Track Mock Host WS frames (connect online before POST /api/projects)
      let wtCount = 0;
      const writtenArtifacts: Array<{ relPath: string; content: string }> = [];
      const startedSessions: Array<{
        sessionId: string;
        taskId: string;
        worktreePath: string;
        prompt: string;
      }> = [];
      const closedSessionIds: string[] = [];
      const closedSessionFrames: Array<{ sessionId?: string; taskId?: string; reason?: string }> = [];
      let worktreeHasEdits = false;
      let evSeq = 1;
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
                name: 'MEGA-HOST',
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
          if (frame.type === 'git.worktree.create') {
            wtCount++;
            const p = (frame.payload ?? {}) as { taskId?: string };
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      worktreePath: `/tmp/mega-wt-${wtCount}`,
                      branchName: `evo/mega-${wtCount}`,
                      baseBranch: 'main',
                      baselineSyncStatus: 'synced',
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
            const p = (frame.payload ?? {}) as { relPath?: string; content?: string };
            writtenArtifacts.push({
              relPath: String(p.relPath ?? ''),
              content: String(p.content ?? ''),
            });
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { path: `.agents/task/${p.relPath}` } },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'session.start' || frame.type === 'session.send') {
            const p = (frame.payload ?? {}) as {
              sessionId?: string;
              taskId?: string;
              worktreePath?: string;
              initialPrompt?: string;
              prompt?: string;
            };
            if (frame.type === 'session.start' && p.sessionId) {
              startedSessions.push({
                sessionId: p.sessionId,
                taskId: String(p.taskId ?? ''),
                worktreePath: String(p.worktreePath ?? ''),
                prompt: String(p.initialPrompt ?? p.prompt ?? ''),
              });
            }
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  { ok: true, data: { sessionId: p.sessionId ?? 's', started: true } },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'session.close') {
            const p = (frame.payload ?? {}) as { sessionId?: string; taskId?: string; reason?: string };
            if (p.sessionId) closedSessionIds.push(p.sessionId);
            closedSessionFrames.push({ sessionId: p.sessionId, taskId: p.taskId, reason: p.reason });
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
          if (frame.type === 'git.worktree.diff') {
            const files = worktreeHasEdits
              ? [
                  {
                    path: 'apps/cloud/src/alpha.ts',
                    status: 'modified',
                    additions: 40,
                    deletions: 10,
                    patch: '@@ -1,2 +1,4 @@\n+// fixed alpha mega batch',
                  },
                  {
                    path: 'apps/cloud/src/beta.ts',
                    status: 'modified',
                    additions: 35,
                    deletions: 8,
                    patch: '@@ -1,2 +1,4 @@\n+// fixed beta mega batch',
                  },
                ]
              : [];
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      files,
                      totalAdditions: files.reduce((a, f) => a + f.additions, 0),
                      totalDeletions: files.reduce((a, f) => a + f.deletions, 0),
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
                  { ok: true, data: { mergedHead: `sha_mega_${wtCount}`, cleaned: true } },
                  { id: frame.id },
                ),
              ),
            );
          }
        });
      });

      const projRes = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: { hostId, name: 'MegaRepo', repoPath: '/repos/mega-repo', defaultBranch: 'main' },
      });
      expect(projRes.status).toBe(201);
      const projectId = projRes.data.id;

      await apiJson(`/api/learnings/projects/${projectId}/optimizer`, {
        method: 'POST',
        body: {
          enabled: true,
          executionMode: 'isolated_worktree',
          disposalPolicy: 'auto_merge_low_risk',
          uiDisposalPolicy: 'auto_merge_low_risk',
          pipelineMode: 'multi_agent_6role',
          verifyCommands: ['pnpm lint:invariants'],
          primaryExecutor: { harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' },
        },
      });

      const repoKey = canonicalProjectRepoKey({
        id: projectId,
        name: 'MegaRepo',
        repoPath: '/repos/mega-repo',
      });

      // Seed 52 eligible open findings (Round 1 MUST take exactly 50; Round 2 MUST take remaining 2!)
      const valuesSql: string[] = [];
      for (let i = 1; i <= 52; i++) {
        const file =
          i <= 20
            ? 'apps/cloud/src/alpha.ts'
            : i <= 40
              ? 'apps/cloud/src/beta.ts'
              : i <= 50
                ? 'apps/cloud/src/alpha.ts'
                : 'apps/cloud/src/gamma.ts';
        valuesSql.push(
          `('pof_m${i}', '${projectId}', '${repoKey}', 'cloud-reliability', 'cloud', '${i <= 50 ? 'high' : 'low'}', 'fp_m${i}', '大问题条目 #${i}', '详细描述 #${i}', '${file}:${i}', '["${file}"]', 'auto_fix', 'open', 0)`,
        );
      }
      await server.dbHandle.executeRaw(
        `INSERT INTO project_optimization_findings (id, project_id, canonical_repo_key, audit_dimension, surface, severity, fingerprint, title, description, evidence, file_paths_json, disposal_track, status, attempt_count) VALUES ${valuesSql.join(',')};`,
      );

      const emitAssistantAndIdle = (taskId: string, sessionId: string, text: string) => {
        hostWs!.send(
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
        hostWs!.send(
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
      };

      const waitForSessionsCount = async (minCount: number) => {
        for (let i = 0; i < 80; i++) {
          if (startedSessions.length >= minCount) return;
          await new Promise((r) => setTimeout(r, 40));
        }
      };

      // 1. Trigger delegate-all -> 52 findings = 2 serial rounds (50 + 2), strictly 1 worktree created!
      const startRes = await apiJson<{
        drainState: {
          active: boolean;
          batchSize?: number;
          totalPlannedBatches?: number;
          currentBatchIndex?: number;
        };
        startedRuns: Array<{
          id: string;
          candidateTaskId: string;
          sessionId: string;
          megaBatch?: { enabled: boolean; findingCount: number; inWorktreeConcurrency: number };
        }>;
      }>(`/api/learnings/projects/${projectId}/findings/delegate-all`, {
        method: 'POST',
        body: { mode: 'parallel', maxConcurrency: 2 },
      });

      expect(startRes.status).toBe(201);
      expect(startRes.data.startedRuns).toHaveLength(1);
      expect(wtCount).toBe(1);
      expect(startRes.data.drainState.batchSize).toBe(50);
      expect(startRes.data.drainState.totalPlannedBatches).toBe(2);
      expect(startRes.data.drainState.currentBatchIndex).toBe(1);
      expect(startRes.data.startedRuns[0]!.megaBatch?.findingCount).toBe(50);
      expect(startRes.data.startedRuns[0]!.megaBatch?.inWorktreeConcurrency).toBe(2);

      // Verify `.agents/task/mega-batch-findings.md` was staged with all 50 findings
      const manifestArt = writtenArtifacts.find((a) => a.relPath === 'mega-batch-findings.md');
      expect(manifestArt).toBeTruthy();
      expect(manifestArt!.content).toContain('pof_m1');
      expect(manifestArt!.content).toContain('pof_m50');
      expect(manifestArt!.content).not.toContain('pof_m51');

      const run1 = startRes.data.startedRuns[0]!;
      await waitForSessionsCount(1);
      const scannerSes = startedSessions[0]!;

      // 2. Stage ① Scanner finishes (marks pof_m50 already fixed, passes to ② Architect)
      emitAssistantAndIdle(
        run1.candidateTaskId,
        scannerSes.sessionId,
        `<SCAN_REPORT_JSON>{"verdict":"NEEDS_OPTIMIZATION","healthScore":62,"summary":"核验 50 项问题，pof_m50 已修复，其余按模块切分","alreadyFixedFindingIds":["pof_m50"],"findings":[{"title":"alpha 模块缺陷集群","severity":"high","surface":"cloud","filePaths":["apps/cloud/src/alpha.ts"],"evidence":"alpha.ts:1","description":"覆盖 pof_m1..20 及 pof_m41..49"},{"title":"beta 模块缺陷集群","severity":"high","surface":"cloud","filePaths":["apps/cloud/src/beta.ts"],"evidence":"beta.ts:1","description":"覆盖 pof_m21..40"}]}</SCAN_REPORT_JSON>`,
      );

      await waitForSessionsCount(2);
      const archSes = startedSessions[1]!;

      // 3. Stage ② Architect emits 3 shards: W1(alpha.ts), W2(beta.ts), W3(alpha.ts overlapping W1!)
      const w1Ids = Array.from({ length: 20 }, (_, i) => `pof_m${i + 1}`);
      const w2Ids = Array.from({ length: 20 }, (_, i) => `pof_m${i + 21}`);
      const w3Ids = Array.from({ length: 9 }, (_, i) => `pof_m${i + 41}`);
      emitAssistantAndIdle(
        run1.candidateTaskId,
        archSes.sessionId,
        `<PLAN_SPEC_JSON>{"changeKind":"bug_boundary","title":"50 项大问题单沙箱并修","rootCause":"批量修复 alpha & beta 模块","antiBandAidCheck":"文件互斥分片","allowedFiles":["apps/cloud/src/alpha.ts","apps/cloud/src/beta.ts"],"nonGoals":[],"sevenStateContract":"全覆盖","targetedTests":["pnpm lint:invariants"],"megaShards":[{"shardId":"W1","title":"Alpha 前半","goal":"修复 alpha 1-20","findingIds":${JSON.stringify(w1Ids)},"allowedFiles":["apps/cloud/src/alpha.ts"],"targetedTests":[]},{"shardId":"W2","title":"Beta 全量","goal":"修复 beta 21-40","findingIds":${JSON.stringify(w2Ids)},"allowedFiles":["apps/cloud/src/beta.ts"],"targetedTests":[]},{"shardId":"W3","title":"Alpha 后半","goal":"修复 alpha 41-49","findingIds":${JSON.stringify(w3Ids)},"allowedFiles":["apps/cloud/src/alpha.ts"],"targetedTests":[]}]}</PLAN_SPEC_JSON>`,
      );

      // Stage ③ MUST launch EXACTLY 2 parallel workers (W1 + W2) simultaneously in the SAME worktree (wtCount === 1)!
      // W3 shares alpha.ts with W1 so MUST NOT launch yet!
      await waitForSessionsCount(4);
      expect(wtCount).toBe(1);
      expect(startedSessions).toHaveLength(4);
      const w1Ses = startedSessions[2]!;
      const w2Ses = startedSessions[3]!;
      expect(w1Ses.taskId).toBe(run1.candidateTaskId);
      expect(w2Ses.taskId).toBe(run1.candidateTaskId);
      expect(w1Ses.worktreePath).toBe('/tmp/mega-wt-1');
      expect(w2Ses.worktreePath).toBe('/tmp/mega-wt-1');
      expect(await getSessionRole(w1Ses.sessionId)).toBe('project_opt_impl_w1');
      expect(await getSessionRole(w2Ses.sessionId)).toBe('project_opt_impl_w2');

      // 4. Settle W1 first -> ONLY W1's session is closed (NOT W2!) and Wave 2 immediately launches W3!
      worktreeHasEdits = true;
      closedSessionIds.length = 0;
      emitAssistantAndIdle(
        run1.candidateTaskId,
        w1Ses.sessionId,
        `<IMPLEMENT_REPORT_JSON>{"summary":"W1 完成 alpha 前 20 项","touchedFiles":["apps/cloud/src/alpha.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>`,
      );

      await waitForSessionsCount(5);
      expect(closedSessionIds).toContain(w1Ses.sessionId);
      expect(closedSessionIds).not.toContain(w2Ses.sessionId);
      // Single-worker close frames MUST omit taskId so an idempotent second close can never wipe sibling workers!
      const w1CloseFrames = closedSessionFrames.filter((c) => c.sessionId === w1Ses.sessionId);
      expect(w1CloseFrames.length).toBeGreaterThanOrEqual(1);
      for (const cf of w1CloseFrames) {
        expect(cf.taskId).toBeUndefined();
      }
      const w3Ses = startedSessions[4]!;
      expect(w3Ses.taskId).toBe(run1.candidateTaskId);
      expect(w3Ses.worktreePath).toBe('/tmp/mega-wt-1');
      expect(await getSessionRole(w3Ses.sessionId)).toBe('project_opt_impl_w1');

      // 5. Settle W2 and W3 -> transitions ONCE to Stage ④ Unified Reviewer!
      emitAssistantAndIdle(
        run1.candidateTaskId,
        w2Ses.sessionId,
        `<IMPLEMENT_REPORT_JSON>{"summary":"W2 完成 beta 20 项","touchedFiles":["apps/cloud/src/beta.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>`,
      );
      emitAssistantAndIdle(
        run1.candidateTaskId,
        w3Ses.sessionId,
        `<IMPLEMENT_REPORT_JSON>{"summary":"W3 完成 alpha 9 项","touchedFiles":["apps/cloud/src/alpha.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>`,
      );

      await waitForSessionsCount(6);
      const reviewerSes = startedSessions[5]!;
      expect(await getSessionRole(reviewerSes.sessionId)).toBe('project_opt_reviewer');

      // 6. Stage ④ Unified Reviewer PASS -> Stage ⑤ Unified Tester
      emitAssistantAndIdle(
        run1.candidateTaskId,
        reviewerSes.sessionId,
        `<REVIEW_VERDICT_JSON>{"verdict":"PASS","scopeOk":true,"antiBandAidOk":true,"coreLoopCompleteOk":true,"hasDeterministicBlocker":false,"summary":"整批 50 项合并 Diff 盲审通过","issues":[]}</REVIEW_VERDICT_JSON>`,
      );

      await waitForSessionsCount(7);
      const testerSes = startedSessions[6]!;
      expect(await getSessionRole(testerSes.sessionId)).toBe('project_opt_tester');

      // 7. Stage ⑤ Unified Tester PASS -> Stage ⑥ Unified Evolver
      emitAssistantAndIdle(
        run1.candidateTaskId,
        testerSes.sessionId,
        `<TEST_VERDICT_JSON>{"verdict":"PASS","summary":"定向测试与门禁全绿","executedCommands":["pnpm lint:invariants"],"addedTests":[],"issues":[]}</TEST_VERDICT_JSON>`,
      );

      await waitForSessionsCount(8);
      const evolverSes = startedSessions[7]!;
      expect(await getSessionRole(evolverSes.sessionId)).toBe('project_opt_evolver');

      // 8. Stage ⑥ Unified Evolver settles Round 1 -> resolves all 50 findings & chains Round 2 (remaining 2 findings)!
      emitAssistantAndIdle(
        run1.candidateTaskId,
        evolverSes.sessionId,
        `<EVOLVER_FEEDBACK_JSON>{"nodeHealthScore":93,"summary":"单 Worktree 50 项大问题 6 角色收口完成","lessonTitle":null,"lessonRootCause":null,"lessonFixSummary":null,"lessonRuleMarkdown":null,"lessonDeclarativeCheck":null,"deferredFindings":[]}</EVOLVER_FEEDBACK_JSON>`,
      );

      // Wait for Round 2 to auto-launch serially in a fresh worktree (`wtCount === 2`).
      // Wait until Round 2's session starts before polling GET /optimizer so reconcileStaleRuns
      // cannot race between finding claim and project_optimization_runs insert.
      for (let i = 0; i < 120; i++) {
        if (startedSessions.length >= 9) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      await new Promise((r) => setTimeout(r, 150));
      let round2Run: { id: string; status: string } | undefined;
      for (let i = 0; i < 80; i++) {
        const opt = await apiJson<{
          runs: Array<{ id: string; status: string }>;
        }>(`/api/learnings/projects/${projectId}/optimizer`);
        round2Run = opt.data.runs.find((r) => r.id !== run1.id);
        if (round2Run) break;
        await new Promise((r) => setTimeout(r, 60));
      }
      expect(round2Run).toBeTruthy();
      expect(wtCount).toBe(2);

      // Verify ALL 50 Round-1 findings are now `resolved` and the remaining 2 are `in_progress` in Round 2!
      const findingsAfterR1 = await apiJson<{
        items: Array<{ id: string; status: string }>;
      }>(`/api/learnings/projects/${projectId}/findings?limit=100`);
      const resolvedCount = findingsAfterR1.data.items.filter((f) => f.status === 'resolved').length;
      const inProgressCount = findingsAfterR1.data.items.filter((f) => f.status === 'in_progress').length;
      expect(resolvedCount).toBe(50);
      expect(inProgressCount).toBe(2);
    } finally {
      if (hostWs && hostWs.readyState === WebSocket.OPEN) {
        hostWs.close();
      }
      await server.close();
    }
  }, 45_000);

  it('scales Mega-Batch timeouts past 160m, decouples serial outer drain from inner 3-way shard concurrency, isolates single stalled shards, and preserves attempt_count on hard cap', async () => {
    // 1. Pure helper invariants
    expect(DEFAULT_MEGA_BATCH_IN_WORKTREE_CONCURRENCY).toBe(3);
    expect(
      resolveMegaBatchInWorktreeConcurrency({ mode: 'serial', maxConcurrency: 1, findingCount: 50 }),
    ).toBe(3);
    expect(
      resolveMegaBatchInWorktreeConcurrency({ mode: 'serial', maxConcurrency: 1, findingCount: 2 }),
    ).toBe(1);
    expect(
      resolveMegaBatchInWorktreeConcurrency({ mode: 'parallel', maxConcurrency: 2, findingCount: 50 }),
    ).toBe(2);
    expect(
      resolveMegaBatchInWorktreeConcurrency({ mode: 'parallel', maxConcurrency: 3, findingCount: 50 }),
    ).toBe(3);

    const normalBudget = computePipelineTimeouts({ isMultiAgent: true, isMegaBatch: false });
    expect(normalBudget).toEqual({
      stageSoftMs: 35 * 60_000,
      stageHardMs: 60 * 60_000,
      heartbeatWindowMs: 8 * 60_000,
      totalSoftMs: 120 * 60_000,
      totalHardMs: 160 * 60_000,
    });

    const mega8Conc3 = computePipelineTimeouts({
      isMultiAgent: true,
      isMegaBatch: true,
      shardCount: 8,
      inWorktreeConcurrency: 3,
    });
    expect(mega8Conc3.stageSoftMs).toBe(45 * 60_000);
    expect(mega8Conc3.stageHardMs).toBe(120 * 60_000);
    expect(mega8Conc3.totalSoftMs).toBeGreaterThanOrEqual(240 * 60_000);
    expect(mega8Conc3.totalHardMs).toBeGreaterThanOrEqual(360 * 60_000);
    const megaRework2 = computePipelineTimeouts({
      isMultiAgent: true,
      isMegaBatch: true,
      shardCount: 9,
      inWorktreeConcurrency: 3,
      reworkRound: 2,
    });
    expect(megaRework2.totalHardMs).toBe(495 * 60_000);

    // 2. End-to-end Mega-Batch reconcileStaleRuns test
    const server: RunningCloudServer = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      sessionSecret: 'mega-timeout-test-secret-32chars!',
      bootstrapToken: 'mega-timeout-bootstrap',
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
          body: { bootstrapToken: 'mega-timeout-bootstrap', username: 'admin', displayName: 'Admin' },
        },
      );
      const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'mega-timeout-bootstrap',
          userId: boot.data.userId,
          username: 'admin',
          displayName: 'Admin',
          totpSecret: boot.data.totpSecret,
          totpCode: generateTotpCode(boot.data.totpSecret),
        },
      });
      const setCookie = comp.setCookie ?? '';
      const cookieMatch = setCookie.match(/cc_session=[^;]+/);
      cookie = cookieMatch ? cookieMatch[0] : '';
      csrf = comp.data.csrfToken;

      const pairCode = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
        method: 'POST',
        body: { labelHint: 'MEGA-TIMEOUT-HOST' },
      });
      const pair = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pairCode.data.code,
          name: 'MEGA-TIMEOUT-HOST',
          os: 'darwin',
          arch: 'arm64',
          version: '0.4.36',
          defaultCloneRoot: '/repos',
        },
      });
      const { hostId, deviceToken } = pair.data;

      const startedSessions: Array<{ taskId: string; sessionId: string }> = [];
      const closedSessionIds: string[] = [];
      const closedSessionFrames: Array<{ sessionId?: string; taskId?: string; reason?: string }> = [];
      let worktreeHasEdits = false;
      let evSeq = 1;

      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${server.wsUrl}/ws/host`, {
          headers: { Authorization: `Bearer ${deviceToken}` },
        });
        hostWs = ws;
        ws.on('error', reject);
        ws.on('open', () => {
          ws.send(
            JSON.stringify(
              createWSFrame('host.hello', {
                hostId,
                name: 'MEGA-TIMEOUT-HOST',
                version: '0.4.36',
                os: 'darwin',
                arch: 'arm64',
                capabilities: [
                  'skills.catalog',
                  'learning.write',
                  'learning.write_global',
                  'session.steer',
                  'session.release_lock',
                  'git.worktree.verify',
                ],
                clis: [
                  { kind: 'codex', installed: true, credentialPresent: true },
                  { kind: 'claude', installed: true, credentialPresent: true },
                ],
              }),
            ),
          );
        });
        ws.on('message', (raw) => {
          const f = JSON.parse(String(raw)) as WSFrame<Record<string, unknown>>;
          if (f.type === 'cloud.welcome') {
            resolve();
            return;
          }
          if (f.type === 'git.worktree.files') {
            ws.send(JSON.stringify(createWSFrame('git.response', { ok: true, data: [] }, { id: f.id })));
            return;
          }
          if (f.type === 'git.worktree.create') {
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      worktreePath: '/tmp/mega-timeout-wt-1',
                      branchName: 'evo/mega-timeout-1',
                      baseBranch: 'main',
                      baselineSyncStatus: 'synced',
                      mode: 'worktree',
                    },
                  },
                  { id: f.id },
                ),
              ),
            );
            return;
          }
          if (f.type === 'git.artifact.write') {
            const p = (f.payload ?? {}) as { relPath?: string };
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { path: `.agents/task/${p.relPath}` } },
                  { id: f.id },
                ),
              ),
            );
            return;
          }
          if (f.type === 'git.worktree.finish') {
            ws.send(
              JSON.stringify(
                createWSFrame('git.response', { ok: true, data: { ok: true } }, { id: f.id }),
              ),
            );
            return;
          }
          if (f.type === 'git.worktree.read_file') {
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { exists: true, content: 'export const x = 1;\n' } },
                  { id: f.id },
                ),
              ),
            );
            return;
          }
          if (f.type === 'git.worktree.diff') {
            const files = worktreeHasEdits
              ? [
                  {
                    path: 'apps/cloud/src/alpha.ts',
                    status: 'modified',
                    additions: 12,
                    deletions: 3,
                    patch: '+export const fixed = true;',
                  },
                ]
              : [];
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      files,
                      totalAdditions: files.reduce((a, x) => a + x.additions, 0),
                      totalDeletions: files.reduce((a, x) => a + x.deletions, 0),
                    },
                  },
                  { id: f.id },
                ),
              ),
            );
            return;
          }
          if (f.type === 'git.worktree.verify') {
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { ok: true, exitCode: 0, output: 'ok' } },
                  { id: f.id },
                ),
              ),
            );
            return;
          }
          if (f.type === 'session.start' || f.type === 'session.send') {
            const p = (f.payload ?? {}) as { taskId?: string; sessionId?: string };
            if (f.type === 'session.start' && p.sessionId) {
              startedSessions.push({
                taskId: String(p.taskId ?? ''),
                sessionId: String(p.sessionId),
              });
            }
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  { ok: true, data: { sessionId: p.sessionId ?? 's', started: true } },
                  { id: f.id },
                ),
              ),
            );
            return;
          }
          if (f.type === 'session.close') {
            const p = (f.payload ?? {}) as { sessionId?: string; taskId?: string; reason?: string };
            if (p.sessionId) closedSessionIds.push(p.sessionId);
            closedSessionFrames.push({
              sessionId: p.sessionId,
              taskId: p.taskId,
              reason: p.reason,
            });
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  { ok: true, data: { released: true, releasedCount: 1 } },
                  { id: f.id },
                ),
              ),
            );
          }
        });
      });

      const projRes = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: { hostId, name: 'MegaTimeoutRepo', repoPath: '/repos/mega-timeout', defaultBranch: 'main' },
      });
      expect(projRes.status).toBe(201);
      const projectId = projRes.data.id;
      const repoKey = canonicalProjectRepoKey({
        id: projectId,
        name: 'MegaTimeoutRepo',
        repoPath: '/repos/mega-timeout',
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
          fallbackExecutors: [{ harness: 'claude', channelId: null, model: 'claude-sonnet-4-6', effort: 'high' }],
        },
      });

      // Seed 6 open findings (triggers Single-Worktree Mega-Batch >= 4)
      for (let i = 1; i <= 6; i++) {
        const file = i <= 3 ? 'apps/cloud/src/alpha.ts' : 'apps/cloud/src/beta.ts';
        await server.dbHandle.executeRaw(
          `INSERT INTO project_optimization_findings
             (id, project_id, canonical_repo_key, fingerprint, audit_dimension, surface, disposal_track, severity, title, description, evidence, file_paths_json, status, attempt_count)
           VALUES
             ('pof_mt_${i}', '${projectId}', '${repoKey}', 'fp_mt_${i}', 'security', 'cloud', 'auto_fix', 'high', 'Timeout 边界项 #${i}', '描述 #${i}', '${file}:${i}', '["${file}"]'::jsonb, 'open', 0);`,
        );
      }

      const emitAssistantAndIdle = (taskId: string, sessionId: string, text: string) => {
        hostWs!.send(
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
        hostWs!.send(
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
      };

      const waitForSessions = async (n: number) => {
        for (let i = 0; i < 80; i++) {
          if (startedSessions.length >= n) return;
          await new Promise((r) => setTimeout(r, 40));
        }
      };

      // Launch with mode: 'serial' -> outer drain is strictly 1 worktree, inner Mega-Batch concurrency defaults to 3!
      const startRes = await apiJson<{
        startedRuns: Array<{
          id: string;
          candidateTaskId: string;
          megaBatch?: { enabled: boolean; inWorktreeConcurrency: number };
        }>;
      }>(`/api/learnings/projects/${projectId}/findings/delegate-all`, {
        method: 'POST',
        body: { mode: 'serial', maxConcurrency: 1 },
      });
      expect(startRes.status).toBe(201);
      expect(startRes.data.startedRuns).toHaveLength(1);
      expect(startRes.data.startedRuns[0]!.megaBatch?.enabled).toBe(true);
      expect(startRes.data.startedRuns[0]!.megaBatch?.inWorktreeConcurrency).toBe(3);

      const run1 = startRes.data.startedRuns[0]!;
      await waitForSessions(1);
      emitAssistantAndIdle(
        run1.candidateTaskId,
        startedSessions[0]!.sessionId,
        `<SCAN_REPORT_JSON>{"verdict":"NEEDS_OPTIMIZATION","healthScore":65,"summary":"6项需修","alreadyFixedFindingIds":[],"findings":[{"title":"alpha & beta","severity":"high","surface":"cloud","filePaths":["apps/cloud/src/alpha.ts","apps/cloud/src/beta.ts"],"evidence":"alpha.ts:1","description":"6项"}]}</SCAN_REPORT_JSON>`,
      );
      await waitForSessions(2);
      emitAssistantAndIdle(
        run1.candidateTaskId,
        startedSessions[1]!.sessionId,
        `<PLAN_SPEC_JSON>{"changeKind":"bug_boundary","title":"2分片并行","rootCause":"批量修","antiBandAidCheck":"互斥","allowedFiles":["apps/cloud/src/alpha.ts","apps/cloud/src/beta.ts"],"nonGoals":[],"sevenStateContract":"全覆盖","targetedTests":["pnpm lint:invariants"],"megaShards":[{"shardId":"W1","title":"Alpha","goal":"修1-3","findingIds":["pof_mt_1","pof_mt_2","pof_mt_3"],"allowedFiles":["apps/cloud/src/alpha.ts"],"targetedTests":[]},{"shardId":"W2","title":"Beta","goal":"修4-6","findingIds":["pof_mt_4","pof_mt_5","pof_mt_6"],"allowedFiles":["apps/cloud/src/beta.ts"],"targetedTests":[]}]}</PLAN_SPEC_JSON>`,
      );
      await waitForSessions(4);
      const w1Ses = startedSessions[2]!;
      const w2Ses = startedSessions[3]!;
      // Wait for Stage ③ wave metadata (`pipelineStage === 'implementing'` & 2 running shards) to persist before backdating
      for (let i = 0; i < 40; i++) {
        const check = await apiJson<{
          runs: Array<{ id: string; pipelineStage: string; megaBatchShards?: Array<{ status: string }> }>;
        }>(`/api/learnings/projects/${projectId}/optimizer`);
        const r = check.data.runs.find((x) => x.id === run1.id);
        if (r?.pipelineStage === 'implementing' && (r.megaBatchShards?.filter((s) => s.status === 'running').length ?? 0) === 2) {
          break;
        }
        await new Promise((res) => setTimeout(res, 40));
      }

      // A. Backdate run created_at to 185 minutes ago (> old 160m fatal cap!) while W1 & W2 are freshly running
      // -> MUST remain `running`!
      await server.dbHandle.executeRaw(
        `UPDATE project_optimization_runs SET created_at = NOW() - INTERVAL '185 minutes' WHERE id = '${run1.id}';`,
      );
      const past160 = await apiJson<{
        runs: Array<{ id: string; status: string; pipelineStage: string; summary: string }>;
      }>(
        `/api/learnings/projects/${projectId}/optimizer`,
      );
      const past160Run = past160.data.runs.find((r) => r.id === run1.id);
      expect(past160Run?.status, past160Run?.summary).toBe('running');
      expect(past160Run?.pipelineStage).toBe('implementing');

      // B. Backdate ONLY W1 to 55m old (> 45m soft, no heartbeat) while W2 stays fresh
      // -> ONLY W1 is closed & retried onto a new worker session; worktree & W2 survive!
      await server.dbHandle.executeRaw(
        `UPDATE sessions SET started_at = NOW() - INTERVAL '55 minutes' WHERE id = '${w1Ses.sessionId}';`,
      );
      const afterSingleWorkerStall = await apiJson<{
        runs: Array<{ id: string; status: string; pipelineStage: string }>;
      }>(`/api/learnings/projects/${projectId}/optimizer`);
      expect(afterSingleWorkerStall.data.runs.find((r) => r.id === run1.id)?.status).toBe('running');
      await waitForSessions(5);
      expect(closedSessionIds).toContain(w1Ses.sessionId);
      expect(closedSessionIds).not.toContain(w2Ses.sessionId);
      // Single-worker close frames MUST omit taskId so an idempotent second close can never wipe sibling workers!
      const w1CloseFrames = closedSessionFrames.filter((c) => c.sessionId === w1Ses.sessionId);
      expect(w1CloseFrames.length).toBeGreaterThanOrEqual(1);
      for (const cf of w1CloseFrames) {
        expect(cf.taskId).toBeUndefined();
      }

      // C. Settle retried W1 + W2 -> enters Stage ④ Reviewer while run age is STILL 185m (> old 160m cap!)
      // -> Stage ④ Reviewer MUST stay `running` (stageAge is only seconds old, totalHard >= 360m)!
      worktreeHasEdits = true;
      const w1RetrySes = startedSessions[4]!;
      emitAssistantAndIdle(
        run1.candidateTaskId,
        w1RetrySes.sessionId,
        `<IMPLEMENT_REPORT_JSON>{"summary":"W1重试完成","touchedFiles":["apps/cloud/src/alpha.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>`,
      );
      emitAssistantAndIdle(
        run1.candidateTaskId,
        w2Ses.sessionId,
        `<IMPLEMENT_REPORT_JSON>{"summary":"W2完成","touchedFiles":["apps/cloud/src/beta.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>`,
      );
      await waitForSessions(6);
      const reviewerCheck = await apiJson<{
        runs: Array<{ id: string; status: string; pipelineStage: string }>;
      }>(`/api/learnings/projects/${projectId}/optimizer`);
      expect(reviewerCheck.data.runs.find((r) => r.id === run1.id)?.status).toBe('running');
      expect(reviewerCheck.data.runs.find((r) => r.id === run1.id)?.pipelineStage).toBe('reviewing');

      // D. Pause drain first so hard-cap settle won't immediately re-claim findings, then exceed 490m totalHardMs
      // -> cleanly aborts `gate_failed` AND preserves attempt_count = 0 (`decrementAttemptCount: true`)!
      await apiJson(`/api/learnings/projects/${projectId}/findings/delegate-all/pause`, { method: 'POST' });
      await server.dbHandle.executeRaw(
        `UPDATE project_optimization_runs SET created_at = NOW() - INTERVAL '490 minutes' WHERE id = '${run1.id}';`,
      );
      const hardAbort = await apiJson<{ runs: Array<{ id: string; status: string; pipelineStage: string }> }>(
        `/api/learnings/projects/${projectId}/optimizer`,
      );
      expect(hardAbort.data.runs.find((r) => r.id === run1.id)?.status).toBe('gate_failed');

      const findingsAfterAbort = await apiJson<{
        items: Array<{ id: string; status: string; attemptCount: number }>;
      }>(`/api/learnings/projects/${projectId}/findings?limit=20`);
      const mtItems = findingsAfterAbort.data.items.filter((f) => f.id.startsWith('pof_mt_'));
      expect(mtItems).toHaveLength(6);
      for (const f of mtItems) {
        expect(f.status).toBe('open');
        expect(f.attemptCount).toBe(0);
      }
    } finally {
      if (hostWs && hostWs.readyState === WebSocket.OPEN) {
        hostWs.close();
      }
      await server.close();
    }
  }, 45_000);

  it('rescues ALL simultaneously interrupted shards in one reconcile tick, grants 3 Mega-Batch tester rework rounds, and preserves the worktree as a review_ready megaBatchPartialHold card on exhaustion', async () => {
    expect(MAX_TESTER_REWORK_ROUNDS).toBe(1);
    expect(MAX_MEGA_BATCH_TESTER_REWORK_ROUNDS).toBe(3);
    expect(MAX_MEGA_BATCH_TOTAL_REWORK_ROUNDS).toBe(5);

    const server: RunningCloudServer = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      sessionSecret: 'mega-zeroloss-secret-32chars-ok!',
      bootstrapToken: 'mega-zeroloss-bootstrap',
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
          body: { bootstrapToken: 'mega-zeroloss-bootstrap', username: 'admin', displayName: 'Admin' },
        },
      );
      const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'mega-zeroloss-bootstrap',
          userId: boot.data.userId,
          username: 'admin',
          displayName: 'Admin',
          totpSecret: boot.data.totpSecret,
          totpCode: generateTotpCode(boot.data.totpSecret),
        },
      });
      const cookieMatch = (comp.setCookie ?? '').match(/cc_session=[^;]+/);
      cookie = cookieMatch ? cookieMatch[0] : '';
      csrf = comp.data.csrfToken;

      const pairCode = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
        method: 'POST',
        body: { labelHint: 'MEGA-ZEROLOSS-HOST' },
      });
      const pair = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pairCode.data.code,
          name: 'MEGA-ZEROLOSS-HOST',
          os: 'darwin',
          arch: 'arm64',
          version: '0.4.37',
          defaultCloneRoot: '/repos',
        },
      });
      const { hostId, deviceToken } = pair.data;

      const startedSessions: Array<{ taskId: string; sessionId: string }> = [];
      let discardedWorktreeCount = 0;
      let worktreeHasEdits = false;
      let evSeq = 1;

      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${server.wsUrl}/ws/host`, {
          headers: { Authorization: `Bearer ${deviceToken}` },
        });
        hostWs = ws;
        ws.on('error', reject);
        ws.on('open', () => {
          ws.send(
            JSON.stringify(
              createWSFrame('host.hello', {
                hostId,
                name: 'MEGA-ZEROLOSS-HOST',
                version: '0.4.37',
                os: 'darwin',
                arch: 'arm64',
                capabilities: [
                  'skills.catalog',
                  'learning.write',
                  'learning.write_global',
                  'session.steer',
                  'session.release_lock',
                  'git.worktree.verify',
                ],
                clis: [
                  { kind: 'codex', installed: true, credentialPresent: true },
                  { kind: 'claude', installed: true, credentialPresent: true },
                ],
              }),
            ),
          );
        });
        ws.on('message', (raw) => {
          const f = JSON.parse(String(raw)) as WSFrame<Record<string, unknown>>;
          if (f.type === 'cloud.welcome') {
            resolve();
            return;
          }
          if (f.type === 'git.worktree.files') {
            ws.send(JSON.stringify(createWSFrame('git.response', { ok: true, data: [] }, { id: f.id })));
            return;
          }
          if (f.type === 'git.worktree.create') {
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      worktreePath: '/tmp/mega-zeroloss-wt-1',
                      branchName: 'evo/mega-zeroloss-1',
                      baseBranch: 'main',
                      baselineSyncStatus: 'synced',
                      mode: 'worktree',
                    },
                  },
                  { id: f.id },
                ),
              ),
            );
            return;
          }
          if (f.type === 'git.artifact.write') {
            const p = (f.payload ?? {}) as { relPath?: string };
            ws.send(
              JSON.stringify(
                createWSFrame('git.response', { ok: true, data: { path: `.agents/task/${p.relPath}` } }, { id: f.id }),
              ),
            );
            return;
          }
          if (f.type === 'git.worktree.finish') {
            const p = (f.payload ?? {}) as { action?: string };
            if (p.action === 'discard') discardedWorktreeCount++;
            ws.send(
              JSON.stringify(
                createWSFrame('git.response', { ok: true, data: { ok: true, cleaned: true } }, { id: f.id }),
              ),
            );
            return;
          }
          if (f.type === 'git.worktree.read_file') {
            ws.send(
              JSON.stringify(
                createWSFrame('git.response', { ok: true, data: { exists: true, content: 'export const ok = 1;\n' } }, { id: f.id }),
              ),
            );
            return;
          }
          if (f.type === 'git.worktree.diff') {
            const files = worktreeHasEdits
              ? [
                  { path: 'apps/cloud/src/alpha.ts', status: 'modified', additions: 15, deletions: 4, patch: '+export const a = 1;' },
                  { path: 'apps/cloud/src/beta.ts', status: 'modified', additions: 10, deletions: 2, patch: '+export const b = 2;' },
                ]
              : [];
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      files,
                      totalAdditions: files.reduce((a, x) => a + x.additions, 0),
                      totalDeletions: files.reduce((a, x) => a + x.deletions, 0),
                    },
                  },
                  { id: f.id },
                ),
              ),
            );
            return;
          }
          if (f.type === 'git.worktree.verify') {
            ws.send(
              JSON.stringify(
                createWSFrame('git.response', { ok: true, data: { ok: true, exitCode: 0, output: 'ok' } }, { id: f.id }),
              ),
            );
            return;
          }
          if (f.type === 'session.start' || f.type === 'session.send') {
            const p = (f.payload ?? {}) as { taskId?: string; sessionId?: string };
            if (f.type === 'session.start' && p.sessionId) {
              startedSessions.push({ taskId: String(p.taskId ?? ''), sessionId: String(p.sessionId) });
            }
            ws.send(
              JSON.stringify(
                createWSFrame('session.response', { ok: true, data: { sessionId: p.sessionId ?? 's', started: true } }, { id: f.id }),
              ),
            );
            return;
          }
          if (f.type === 'session.close') {
            ws.send(
              JSON.stringify(
                createWSFrame('session.response', { ok: true, data: { released: true, releasedCount: 1 } }, { id: f.id }),
              ),
            );
          }
        });
      });

      const projRes = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: { hostId, name: 'ZeroLossRepo', repoPath: '/repos/zero-loss', defaultBranch: 'main' },
      });
      expect(projRes.status).toBe(201);
      const projectId = projRes.data.id;
      const repoKey = canonicalProjectRepoKey({
        id: projectId,
        name: 'ZeroLossRepo',
        repoPath: '/repos/zero-loss',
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
          fallbackExecutors: [{ harness: 'claude', channelId: null, model: 'claude-sonnet-4-6', effort: 'high' }],
        },
      });

      for (let i = 1; i <= 6; i++) {
        const file = i <= 3 ? 'apps/cloud/src/alpha.ts' : 'apps/cloud/src/beta.ts';
        await server.dbHandle.executeRaw(
          `INSERT INTO project_optimization_findings
             (id, project_id, canonical_repo_key, fingerprint, audit_dimension, surface, disposal_track, severity, title, description, evidence, file_paths_json, status, attempt_count)
           VALUES
             ('pof_zl_${i}', '${projectId}', '${repoKey}', 'fp_zl_${i}', 'security', 'cloud', 'auto_fix', 'high', 'ZeroLoss 边界项 #${i}', '描述 #${i}', '${file}:${i}', '["${file}"]'::jsonb, 'open', 0);`,
        );
      }

      const emitAssistantAndIdle = (taskId: string, sessionId: string, text: string) => {
        hostWs!.send(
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
        hostWs!.send(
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
      };

      const waitForSessions = async (n: number) => {
        for (let i = 0; i < 100; i++) {
          if (startedSessions.length >= n) return;
          await new Promise((r) => setTimeout(r, 40));
        }
      };

      const startRes = await apiJson<{
        startedRuns: Array<{ id: string; candidateTaskId: string }>;
      }>(`/api/learnings/projects/${projectId}/findings/delegate-all`, {
        method: 'POST',
        body: { mode: 'serial', maxConcurrency: 1 },
      });
      expect(startRes.status).toBe(201);
      const run1 = startRes.data.startedRuns[0]!;
      await waitForSessions(1);
      emitAssistantAndIdle(
        run1.candidateTaskId,
        startedSessions[0]!.sessionId,
        `<SCAN_REPORT_JSON>{"verdict":"NEEDS_OPTIMIZATION","healthScore":65,"summary":"6项需修","alreadyFixedFindingIds":[],"findings":[{"title":"alpha & beta","severity":"high","surface":"cloud","filePaths":["apps/cloud/src/alpha.ts","apps/cloud/src/beta.ts"],"evidence":"alpha.ts:1","description":"6项"}]}</SCAN_REPORT_JSON>`,
      );
      await waitForSessions(2);
      emitAssistantAndIdle(
        run1.candidateTaskId,
        startedSessions[1]!.sessionId,
        `<PLAN_SPEC_JSON>{"changeKind":"bug_boundary","title":"2分片零丢弃验证","rootCause":"批量修","antiBandAidCheck":"互斥","allowedFiles":["apps/cloud/src/alpha.ts","apps/cloud/src/beta.ts"],"nonGoals":[],"sevenStateContract":"全覆盖","targetedTests":["pnpm lint:invariants"],"megaShards":[{"shardId":"W1","title":"Alpha","goal":"修1-3","findingIds":["pof_zl_1","pof_zl_2","pof_zl_3"],"allowedFiles":["apps/cloud/src/alpha.ts"],"targetedTests":[]},{"shardId":"W2","title":"Beta","goal":"修4-6","findingIds":["pof_zl_4","pof_zl_5","pof_zl_6"],"allowedFiles":["apps/cloud/src/beta.ts"],"targetedTests":[]}]}</PLAN_SPEC_JSON>`,
      );
      await waitForSessions(4);
      const w1Ses = startedSessions[2]!;
      const w2Ses = startedSessions[3]!;
      for (let i = 0; i < 40; i++) {
        const chk = await apiJson<{
          runs: Array<{ id: string; pipelineStage: string; megaBatchShards?: Array<{ status: string }> }>;
        }>(`/api/learnings/projects/${projectId}/optimizer`);
        const r = chk.data.runs.find((x) => x.id === run1.id);
        if (r?.pipelineStage === 'implementing' && (r.megaBatchShards?.filter((s) => s.status === 'running').length ?? 0) === 2) break;
        await new Promise((res) => setTimeout(res, 40));
      }

      // 1. Mark BOTH W1 and W2 interrupted simultaneously -> ONE single GET /optimizer MUST rescue BOTH!
      await server.dbHandle.executeRaw(
        `UPDATE sessions SET status = 'interrupted' WHERE id IN ('${w1Ses.sessionId}', '${w2Ses.sessionId}');`,
      );
      await apiJson(`/api/learnings/projects/${projectId}/optimizer`);
      await waitForSessions(6);
      expect(startedSessions.length).toBeGreaterThanOrEqual(6);

      // 2. Settle retried W1 + W2 -> enters Stage ④ Reviewer
      worktreeHasEdits = true;
      emitAssistantAndIdle(
        run1.candidateTaskId,
        startedSessions[4]!.sessionId,
        `<IMPLEMENT_REPORT_JSON>{"summary":"W1完成","touchedFiles":["apps/cloud/src/alpha.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>`,
      );
      emitAssistantAndIdle(
        run1.candidateTaskId,
        startedSessions[5]!.sessionId,
        `<IMPLEMENT_REPORT_JSON>{"summary":"W2完成","touchedFiles":["apps/cloud/src/beta.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>`,
      );

      // 3. Run through Reviewer PASS -> Tester REWORK x3 (rounds 1, 2, 3 MUST all loop back to Implementer!)
      //    and then 4th Tester REWORK MUST convert to `review_ready` (`megaBatchPartialHold: true`) with 0 worktree discards!
      let nextExpectedSessionIdx = 6;
      for (let testerAttempt = 1; testerAttempt <= 4; testerAttempt++) {
        await waitForSessions(nextExpectedSessionIdx + 1);
        const revSes = startedSessions[nextExpectedSessionIdx++]!;
        emitAssistantAndIdle(
          run1.candidateTaskId,
          revSes.sessionId,
          `<REVIEW_VERDICT_JSON>{"verdict":"PASS","scopeOk":true,"antiBandAidOk":true,"coreLoopCompleteOk":true,"hasDeterministicBlocker":false,"summary":"盲审通过","issues":[]}</REVIEW_VERDICT_JSON>`,
        );
        await waitForSessions(nextExpectedSessionIdx + 1);
        const testSes = startedSessions[nextExpectedSessionIdx++]!;
        emitAssistantAndIdle(
          run1.candidateTaskId,
          testSes.sessionId,
          `<TEST_VERDICT_JSON>{"verdict":"REWORK","summary":"基线单测失败 #${testerAttempt}","executedCommands":["pnpm test"],"addedTests":[],"issues":["baseline test assertion #${testerAttempt} failed"]}</TEST_VERDICT_JSON>`,
        );
        if (testerAttempt <= 3) {
          // Mega-Batch MUST grant 3 dedicated Tester rework rounds!
          await waitForSessions(nextExpectedSessionIdx + 1);
          const implReworkSes = startedSessions[nextExpectedSessionIdx++]!;
          emitAssistantAndIdle(
            run1.candidateTaskId,
            implReworkSes.sessionId,
            `<IMPLEMENT_REPORT_JSON>{"summary":"返工 #${testerAttempt} 修复","touchedFiles":["apps/cloud/src/alpha.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>`,
          );
        }
      }

      // 4. Verify ZERO-LOSS Mega-Batch Partial Hold (`status: 'review_ready'`, 0 discards, approval card created!)
      let heldRun:
        | {
            id: string;
            status: string;
            disposalPolicy: string;
            gateReport: Record<string, unknown>;
          }
        | undefined;
      for (let i = 0; i < 60; i++) {
        const res = await apiJson<{
          runs: Array<{
            id: string;
            status: string;
            disposalPolicy: string;
            gateReport: Record<string, unknown>;
          }>;
        }>(`/api/learnings/projects/${projectId}/optimizer`);
        heldRun = res.data.runs.find((r) => r.id === run1.id);
        if (heldRun && heldRun.status !== 'running' && heldRun.status !== 'verifying') break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(discardedWorktreeCount).toBe(0);
      expect(heldRun?.status).toBe('review_ready');
      expect(heldRun?.disposalPolicy).toBe('review_card');
      expect(heldRun?.gateReport?.megaBatchPartialHold).toBe(true);
      expect(typeof heldRun?.gateReport?.pendingApprovalId).toBe('string');

      // Claimed findings remain `in_progress` tied to the preserved review_ready worktree (NOT dropped back to open)
      const findingsRes = await apiJson<{
        items: Array<{ id: string; status: string }>;
      }>(`/api/learnings/projects/${projectId}/findings?limit=20`);
      const zlItems = findingsRes.data.items.filter((f) => f.id.startsWith('pof_zl_'));
      expect(zlItems).toHaveLength(6);
      for (const f of zlItems) {
        expect(f.status).toBe('in_progress');
      }
    } finally {
      if (hostWs && hostWs.readyState === WebSocket.OPEN) {
        hostWs.close();
      }
      await server.close();
    }
  }, 45_000);

  it('preserves completed Mega-Batch worktree as review_ready (zero discard) when Gate 4 hits a Host RPC INFRA_ERROR', async () => {
    const server = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      bootstrapToken: 'mega-g4-infra-bootstrap',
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
          body: { bootstrapToken: 'mega-g4-infra-bootstrap', username: 'admin', displayName: 'Admin' },
        },
      );
      const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'mega-g4-infra-bootstrap',
          userId: boot.data.userId,
          username: 'admin',
          displayName: 'Admin',
          totpSecret: boot.data.totpSecret,
          totpCode: generateTotpCode(boot.data.totpSecret),
        },
      });
      const cookieMatch = (comp.setCookie ?? '').match(/cc_session=[^;]+/);
      cookie = cookieMatch ? cookieMatch[0] : '';
      csrf = comp.data.csrfToken;

      const pairCode = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
        method: 'POST',
        body: { labelHint: 'MEGA-G4-INFRA-HOST' },
      });
      const pair = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pairCode.data.code,
          name: 'MEGA-G4-INFRA-HOST',
          os: 'win32',
          arch: 'x64',
          version: '0.4.37',
          defaultCloneRoot: 'E:\\githome',
        },
      });
      const { hostId, deviceToken } = pair.data;

      const startedSessions: Array<{ taskId: string; sessionId: string }> = [];
      const observedVerifyCommands: string[] = [];
      let discardedWorktreeCount = 0;
      let worktreeHasEdits = false;
      let evSeq = 1;

      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${server.wsUrl}/ws/host`, {
          headers: { Authorization: `Bearer ${deviceToken}` },
        });
        hostWs = ws;
        ws.on('error', reject);
        ws.on('open', () => {
          ws.send(
            JSON.stringify(
              createWSFrame('host.hello', {
                hostId,
                name: 'MEGA-G4-INFRA-HOST',
                version: '0.4.37',
                os: 'win32',
                arch: 'x64',
                capabilities: [
                  'skills.catalog',
                  'learning.write',
                  'learning.write_global',
                  'session.steer',
                  'session.release_lock',
                  'git.worktree.verify',
                ],
                clis: [
                  { kind: 'codex', installed: true, credentialPresent: true },
                  { kind: 'claude', installed: true, credentialPresent: true },
                ],
              }),
            ),
          );
        });
        ws.on('message', (raw) => {
          const f = JSON.parse(String(raw)) as WSFrame<Record<string, unknown>>;
          if (f.type === 'cloud.welcome') {
            resolve();
            return;
          }
          if (f.type === 'git.worktree.files') {
            ws.send(JSON.stringify(createWSFrame('git.response', { ok: true, data: [] }, { id: f.id })));
            return;
          }
          if (f.type === 'git.worktree.create') {
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      worktreePath: 'E:\\githome\\.cc-worktrees\\cc-agent-mega-g4',
                      branchName: 'evo/mega-g4-infra',
                      baseBranch: 'main',
                      baselineSyncStatus: 'synced',
                      mode: 'worktree',
                    },
                  },
                  { id: f.id },
                ),
              ),
            );
            return;
          }
          if (f.type === 'git.artifact.write') {
            const p = (f.payload ?? {}) as { relPath?: string };
            ws.send(
              JSON.stringify(
                createWSFrame('git.response', { ok: true, data: { path: `.agents/task/${p.relPath}` } }, { id: f.id }),
              ),
            );
            return;
          }
          if (f.type === 'git.worktree.finish') {
            const p = (f.payload ?? {}) as { action?: string };
            if (p.action === 'discard') discardedWorktreeCount++;
            ws.send(
              JSON.stringify(
                createWSFrame('git.response', { ok: true, data: { ok: true, cleaned: true } }, { id: f.id }),
              ),
            );
            return;
          }
          if (f.type === 'git.worktree.read_file') {
            ws.send(
              JSON.stringify(
                createWSFrame('git.response', { ok: true, data: { exists: true, content: 'package gitops\n' } }, { id: f.id }),
              ),
            );
            return;
          }
          if (f.type === 'git.worktree.diff') {
            const files = worktreeHasEdits
              ? [
                  { path: 'host/internal/gitops/context.go', status: 'modified', additions: 12, deletions: 2, patch: '+// fixed context' },
                  { path: 'host/internal/transport/client.go', status: 'modified', additions: 8, deletions: 1, patch: '+// fixed client' },
                ]
              : [];
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      files,
                      totalAdditions: files.reduce((a, x) => a + x.additions, 0),
                      totalDeletions: files.reduce((a, x) => a + x.deletions, 0),
                    },
                  },
                  { id: f.id },
                ),
              ),
            );
            return;
          }
          if (f.type === 'git.worktree.verify') {
            const p = (f.payload ?? {}) as { command?: string };
            const cmd = String(p.command ?? '');
            observedVerifyCommands.push(cmd);
            if (cmd.startsWith('go -C host test')) {
              // Simulate a Windows Host RPC timeout / crash (`command_error:*`)
              ws.send(
                JSON.stringify(
                  createWSFrame(
                    'git.response',
                    { ok: false, error: 'Host RPC git.worktree.verify timed out after 255000ms' },
                    { id: f.id },
                  ),
                ),
              );
              return;
            }
            ws.send(
              JSON.stringify(
                createWSFrame('git.response', { ok: true, data: { ok: true, exitCode: 0, output: 'ok' } }, { id: f.id }),
              ),
            );
            return;
          }
          if (f.type === 'session.start' || f.type === 'session.send') {
            const p = (f.payload ?? {}) as { taskId?: string; sessionId?: string };
            if (f.type === 'session.start' && p.sessionId) {
              startedSessions.push({ taskId: String(p.taskId ?? ''), sessionId: String(p.sessionId) });
            }
            ws.send(
              JSON.stringify(
                createWSFrame('session.response', { ok: true, data: { sessionId: p.sessionId ?? 's', started: true } }, { id: f.id }),
              ),
            );
            return;
          }
          if (f.type === 'session.close') {
            ws.send(
              JSON.stringify(
                createWSFrame('session.response', { ok: true, data: { released: true, releasedCount: 1 } }, { id: f.id }),
              ),
            );
          }
        });
      });

      const projRes = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: { hostId, name: 'cc-agent', repoPath: 'E:\\githome\\cc-agent', defaultBranch: 'main' },
      });
      expect(projRes.status).toBe(201);
      const projectId = projRes.data.id;
      const repoKey = canonicalProjectRepoKey({
        id: projectId,
        name: 'cc-agent',
        repoPath: 'E:\\githome\\cc-agent',
      });

      await apiJson(`/api/learnings/projects/${projectId}/optimizer`, {
        method: 'POST',
        body: {
          enabled: true,
          executionMode: 'isolated_worktree',
          disposalPolicy: 'auto_merge_low_risk',
          uiDisposalPolicy: 'review_card',
          pipelineMode: 'multi_agent_6role',
          verifyCommands: ['pnpm protocol:check'],
          primaryExecutor: { harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' },
          fallbackExecutors: [{ harness: 'claude', channelId: null, model: 'claude-sonnet-4-6', effort: 'high' }],
        },
      });

      for (let i = 1; i <= 4; i++) {
        const file = i <= 2 ? 'host/internal/gitops/context.go' : 'host/internal/transport/client.go';
        await server.dbHandle.executeRaw(
          `INSERT INTO project_optimization_findings
             (id, project_id, canonical_repo_key, fingerprint, audit_dimension, surface, disposal_track, severity, title, description, evidence, file_paths_json, status, attempt_count)
           VALUES
             ('pof_g4i_${i}', '${projectId}', '${repoKey}', 'fp_g4i_${i}', 'host-adapters-safety', 'host', 'auto_fix', 'high', 'Gate4 Infra ZeroLoss #${i}', '描述 #${i}', '${file}:${i}', '["${file}"]'::jsonb, 'open', 0);`,
        );
      }

      const emitAssistantAndIdle = (taskId: string, sessionId: string, text: string) => {
        hostWs!.send(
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
        hostWs!.send(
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
      };

      const waitForSessions = async (n: number) => {
        for (let i = 0; i < 100; i++) {
          if (startedSessions.length >= n) return;
          await new Promise((r) => setTimeout(r, 40));
        }
      };

      const startRes = await apiJson<{
        startedRuns: Array<{ id: string; candidateTaskId: string }>;
      }>(`/api/learnings/projects/${projectId}/findings/delegate-all`, {
        method: 'POST',
        body: { mode: 'serial', maxConcurrency: 1 },
      });
      expect(startRes.status).toBe(201);
      const run1 = startRes.data.startedRuns[0]!;

      await waitForSessions(1);
      emitAssistantAndIdle(
        run1.candidateTaskId,
        startedSessions[0]!.sessionId,
        `<SCAN_REPORT_JSON>{"verdict":"NEEDS_OPTIMIZATION","healthScore":65,"summary":"4项Host需修","alreadyFixedFindingIds":[],"findings":[{"title":"host gitops & transport","severity":"high","surface":"host","filePaths":["host/internal/gitops/context.go","host/internal/transport/client.go"],"evidence":"context.go:1","description":"4项"}]}</SCAN_REPORT_JSON>`,
      );

      await waitForSessions(2);
      emitAssistantAndIdle(
        run1.candidateTaskId,
        startedSessions[1]!.sessionId,
        `<PLAN_SPEC_JSON>{"changeKind":"bug_boundary","title":"2分片Host零丢弃验证","rootCause":"批量修","antiBandAidCheck":"互斥","allowedFiles":["host/internal/gitops/context.go","host/internal/transport/client.go"],"nonGoals":[],"sevenStateContract":"全覆盖","targetedTests":["pnpm protocol:check"],"megaShards":[{"shardId":"W1","title":"Gitops","goal":"修1-2","findingIds":["pof_g4i_1","pof_g4i_2"],"allowedFiles":["host/internal/gitops/context.go"],"targetedTests":[]},{"shardId":"W2","title":"Transport","goal":"修3-4","findingIds":["pof_g4i_3","pof_g4i_4"],"allowedFiles":["host/internal/transport/client.go"],"targetedTests":[]}]}</PLAN_SPEC_JSON>`,
      );

      await waitForSessions(4);
      worktreeHasEdits = true;
      emitAssistantAndIdle(
        run1.candidateTaskId,
        startedSessions[2]!.sessionId,
        `<IMPLEMENT_REPORT_JSON>{"summary":"W1完成","touchedFiles":["host/internal/gitops/context.go"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>`,
      );
      emitAssistantAndIdle(
        run1.candidateTaskId,
        startedSessions[3]!.sessionId,
        `<IMPLEMENT_REPORT_JSON>{"summary":"W2完成","touchedFiles":["host/internal/transport/client.go"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>`,
      );

      await waitForSessions(5);
      emitAssistantAndIdle(
        run1.candidateTaskId,
        startedSessions[4]!.sessionId,
        `<REVIEW_VERDICT_JSON>{"verdict":"PASS","scopeOk":true,"antiBandAidOk":true,"coreLoopCompleteOk":true,"hasDeterministicBlocker":false,"summary":"盲审通过","issues":[]}</REVIEW_VERDICT_JSON>`,
      );

      await waitForSessions(6);
      emitAssistantAndIdle(
        run1.candidateTaskId,
        startedSessions[5]!.sessionId,
        `<TEST_VERDICT_JSON>{"verdict":"PASS","summary":"定向测试通过","executedCommands":["pnpm protocol:check"],"addedTests":[],"issues":[]}</TEST_VERDICT_JSON>`,
      );

      let heldRun:
        | {
            id: string;
            status: string;
            disposalPolicy: string;
            gateReport: Record<string, unknown>;
          }
        | undefined;
      for (let i = 0; i < 60; i++) {
        const res = await apiJson<{
          runs: Array<{
            id: string;
            status: string;
            disposalPolicy: string;
            gateReport: Record<string, unknown>;
          }>;
        }>(`/api/learnings/projects/${projectId}/optimizer`);
        heldRun = res.data.runs.find((r) => r.id === run1.id);
        if (heldRun && heldRun.status !== 'running' && heldRun.status !== 'verifying') break;
        await new Promise((r) => setTimeout(r, 50));
      }

      // 1. Gate 4 MUST derive targeted Go sub-packages (NOT monolithic `./...`)
      expect(observedVerifyCommands).toContain(
        'go -C host test -timeout 150s ./internal/gitops ./internal/transport',
      );
      expect(observedVerifyCommands).not.toContain('go -C host test ./...');

      // 2. Even when Gate 4 hits a Host RPC INFRA_ERROR, Mega-Batch worktree MUST NEVER be discarded!
      expect(discardedWorktreeCount).toBe(0);
      expect(heldRun?.status).toBe('review_ready');
      expect(heldRun?.disposalPolicy).toBe('review_card');
      expect(heldRun?.gateReport?.megaBatchPartialHold).toBe(true);
      expect((heldRun?.gateReport?.gate4Verifiers as { infraError?: boolean } | undefined)?.infraError).toBe(true);
      expect((heldRun?.gateReport?.gate2Invariants as { passed?: boolean } | undefined)?.passed).toBe(true);
      expect(typeof heldRun?.gateReport?.pendingApprovalId).toBe('string');

      // 3. Claimed findings remain `in_progress` tied to the preserved review_ready worktree
      const findingsRes = await apiJson<{
        items: Array<{ id: string; status: string }>;
      }>(`/api/learnings/projects/${projectId}/findings?limit=20`);
      const g4Items = findingsRes.data.items.filter((f) => f.id.startsWith('pof_g4i_'));
      expect(g4Items).toHaveLength(4);
      for (const f of g4Items) {
        expect(f.status).toBe('in_progress');
      }
    } finally {
      if (hostWs && hostWs.readyState === WebSocket.OPEN) {
        hostWs.close();
      }
      await server.close();
    }
  }, 45_000);
});
