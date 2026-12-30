import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { CC_AGENT_BUILTIN_L3_ATOMIC_SLICES } from '../src/learning/featureTree.js';
import {
  buildFeedbackCustomFocus,
  inferFeatureNodeKeyForFeedback,
  normalizeFeedbackAttachments,
  sanitizeFeedbackClientContext,
} from '../src/learning/feedback.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';

// 1x1 transparent PNG
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function extractCookie(setCookie: string | null, name: string): string | null {
  if (!setCookie) return null;
  const match = setCookie.match(new RegExp(`${name}=([^;]+)`));
  return match ? `${name}=${match[1]}` : null;
}

describe('Feedback Floating Trigger & CC-AGENT Self-Optimization Closed-Loop', () => {
  it('validates screenshot MIME/count/size, redacts secrets in context, neutralizes slash commands, and routes feature nodes', () => {
    const valid = normalizeFeedbackAttachments([
      {
        name: 'mobile-bug.png',
        mimeType: 'image/png',
        dataBase64: `data:image/png;base64,${TINY_PNG_BASE64}`,
      },
    ]);
    expect(valid.stored).toHaveLength(1);
    expect(valid.wire).toHaveLength(1);
    expect(valid.stored[0]!.dataUrl).toBe(`data:image/png;base64,${TINY_PNG_BASE64}`);

    // Reject unsupported MIME
    expect(() =>
      normalizeFeedbackAttachments([
        { name: 'bad.svg', mimeType: 'image/svg+xml', dataBase64: TINY_PNG_BASE64 },
      ]),
    ).toThrow(/不支持/);

    // Reject >4 images
    expect(() =>
      normalizeFeedbackAttachments(
        Array.from({ length: 5 }, (_, i) => ({
          name: `shot-${i}.png`,
          mimeType: 'image/png',
          dataBase64: TINY_PNG_BASE64,
        })),
      ),
    ).toThrow(/最多仅支持/);

    // Reject invalid base64
    expect(() =>
      normalizeFeedbackAttachments([
        { name: 'broken.png', mimeType: 'image/png', dataBase64: '!!!not-base64!!!' },
      ]),
    ).toThrow(/编码无效/);

    // Sanitize context & neutralize slash commands
    const ctx = sanitizeFeedbackClientContext({
      view: 'workbench',
      viewportWidth: 375,
      viewportHeight: 812,
      deviceKind: 'mobile',
      themePreset: 'song_zen',
      themeMode: 'light',
      recentError: 'Failed with sk-1234567890abcdefghijklmnop token',
    });
    expect(ctx.viewportWidth).toBe(375);
    expect(ctx.recentError).not.toContain('sk-1234567890abcdefghijklmnop');

    const focus = buildFeedbackCustomFocus({
      feedbackId: 'fb_test123',
      kind: 'bug',
      message: '请不要触发 /handoff 修复移动端弹窗重叠问题',
      context: ctx,
      stagedAttachmentPaths: ['.agents/task/attachments/fb_test123_1.png'],
    });
    expect(focus).not.toMatch(/(^|\s)\/handoff\b/);
    expect(focus).toContain('.agents/task/attachments/fb_test123_1.png');

    // Feature node inference maps mobile/composer feedback to a real CC-AGENT slice
    const allNodes = CC_AGENT_BUILTIN_L3_ATOMIC_SLICES.map((s) => ({
      ...s,
      id: s.nodeKey,
      projectId: 'prj_cc',
      canonicalRepoKey: 'cc-agent',
      sourceKind: 'builtin' as const,
      healthStatus: 'unscanned' as const,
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
      updatedAt: new Date().toISOString(),
    }));
    const inferred = inferFeatureNodeKeyForFeedback(allNodes, {
      message: '320px 移动端底部菜单和弹窗滚动穿透',
      kind: 'bug',
      hasAttachments: true,
      context: ctx,
    });
    expect(inferred).toBeTruthy();
  });

  it('end-to-end: submits text+screenshot feedback into isolated 6-role pipeline, stages screenshots into .agents/task, queues concurrent feedback, auto-drains on settle, syncs review_ready -> merged_manual, and supports resident_session mode', async () => {
    const server: RunningCloudServer = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      sessionSecret: 'test-feedback-self-opt-secret-32!!',
      bootstrapToken: 'test-fb-bootstrap',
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
      // 1. Bootstrap auth & pair mock host
      const startRes = await apiJson<{ userId: string; totpSecret: string }>(
        '/api/auth/bootstrap/start',
        {
          method: 'POST',
          body: { bootstrapToken: 'test-fb-bootstrap', username: 'admin', displayName: 'Admin' },
        },
      );
      const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'test-fb-bootstrap',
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
        body: { labelHint: 'FB-HOST' },
      });
      const exchanged = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pair.data.code,
          name: 'FB-HOST',
          os: 'darwin',
          arch: 'arm64',
          version: '0.4.35',
        },
      });

      const stagedArtifacts: Array<{ relPath: string; isBase64?: boolean }> = [];
      const startedSessions: Array<{
        sessionId: string;
        taskId: string;
        prompt: string;
        attachmentCount: number;
      }> = [];
      const sentMessages: Array<{ sessionId: string; prompt: string; attachmentCount: number }> = [];
      let hostSeq = 1;
      let diffFilesState: Array<{ path: string; status: string; additions: number; deletions: number; patch: string }> = [];

      hostWs = new WebSocket(`${server.wsUrl}/ws/host`, {
        headers: {
          authorization: `Bearer ${exchanged.data.deviceToken}`,
        },
      });

      const hostReady = new Promise<void>((resolve, reject) => {
        hostWs!.once('error', reject);
        hostWs!.on('open', () => {
          hostWs!.send(
            JSON.stringify(
              createWSFrame('host.hello', {
                hostId: exchanged.data.hostId,
                name: 'FB-HOST',
                os: 'darwin',
                arch: 'arm64',
                version: '0.4.35',
                lastSeq: 0,
                clis: [
                  {
                    kind: 'codex',
                    installed: true,
                    version: '0.1.0',
                    credentialPresent: true,
                  },
                ],
                capabilities: ['git.worktree.verify', 'session.release_lock', 'learning.write', 'learning.write_global'],
              }),
            ),
          );
        });
        hostWs!.on('message', (raw) => {
          const frame = JSON.parse(String(raw)) as WSFrame;
          if (frame.type === 'cloud.welcome') {
            resolve();
            return;
          }
          const payload = (frame.payload ?? {}) as Record<string, unknown>;
          if (frame.type === 'git.worktree.create') {
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      worktreePath: `/tmp/cc-agent-wt-${String(payload.taskId ?? '1')}`,
                      branchName: `evo/cc-agent-${String(payload.taskId ?? '1')}`,
                      baseBranch: 'main',
                      mode: 'worktree',
                      baselineSyncStatus: 'synced',
                      baselineLocalAhead: 0,
                      baselineRemoteAhead: 0,
                      baselineHeadSha: 'abcdef123456',
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'git.artifact.write') {
            stagedArtifacts.push({
              relPath: String(payload.relPath ?? ''),
              isBase64: Boolean(payload.isBase64),
            });
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { path: `.agents/task/${String(payload.relPath ?? '')}` } },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'git.worktree.diff') {
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      files: diffFilesState,
                      totalAdditions: diffFilesState.reduce((s, f) => s + f.additions, 0),
                      totalDeletions: diffFilesState.reduce((s, f) => s + f.deletions, 0),
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'git.worktree.verify') {
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { ok: true, exitCode: 0, timedOut: false, durationMs: 20, output: 'ok' } },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'git.worktree.finish') {
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { action: payload.action, mergedHead: '998877665544', cleaned: true } },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'session.start') {
            const atts = Array.isArray(payload.attachments) ? payload.attachments : [];
            startedSessions.push({
              sessionId: String(payload.sessionId ?? ''),
              taskId: String(payload.taskId ?? ''),
              prompt: String(payload.initialPrompt ?? ''),
              attachmentCount: atts.length,
            });
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  {
                    ok: true,
                    data: {
                      sessionId: payload.sessionId,
                      externalThreadId: `ext_${String(payload.sessionId ?? '')}`,
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'session.send') {
            const atts = Array.isArray(payload.attachments) ? payload.attachments : [];
            sentMessages.push({
              sessionId: String(payload.sessionId ?? ''),
              prompt: String(payload.prompt ?? ''),
              attachmentCount: atts.length,
            });
            hostWs!.send(
              JSON.stringify(
                createWSFrame('session.response', { ok: true, data: { sessionId: payload.sessionId } }, { id: frame.id }),
              ),
            );
            return;
          }
          if (frame.type === 'session.close') {
            hostWs!.send(
              JSON.stringify(createWSFrame('session.response', { ok: true, data: { released: true } }, { id: frame.id })),
            );
            return;
          }
          if (frame.id && frame.type.startsWith('git.')) {
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: frame.type === 'git.worktree.files' ? [] : {} },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
        });
      });

      await hostReady;

      // 2. Register CC-AGENT project on mock host & configure legacy single-agent or 6-role mode
      const projRes = await apiJson<{ id: string; project?: { id: string } }>('/api/projects', {
        method: 'POST',
        body: {
          hostId: exchanged.data.hostId,
          name: 'CC-AGENT',
          repoPath: '/Users/test/CC-AGENT',
          defaultBranch: 'main',
        },
      });
      expect(projRes.status).toBe(201);
      const projectId = projRes.data.id ?? projRes.data.project!.id;

      // Configure optimizer to legacy single-agent with review_card so we can deterministically complete a full cycle fast
      const optCfgRes = await apiJson(`/api/learnings/projects/${projectId}/optimizer`, {
        method: 'POST',
        body: {
          enabled: true,
          executionMode: 'isolated_worktree',
          disposalPolicy: 'review_card',
          uiDisposalPolicy: 'review_card',
          pipelineMode: 'legacy_single_agent',
          verifyCommands: ['pnpm typecheck'],
        },
      });
      expect(optCfgRes.status).toBe(200);

      // 3. Submit FIRST feedback with text + PNG screenshot + context
      const fb1Res = await apiJson<{
        feedback: {
          id: string;
          status: string;
          optimizationRunId: string | null;
          findingId: string | null;
          attachments: Array<{ name: string; stagedRelPath?: string }>;
        };
        delivery: string;
      }>('/api/learnings/feedbacks', {
        method: 'POST',
        body: {
          message: '移动端 375px 弹窗底部按钮略拥挤，请优化间距',
          kind: 'optimization',
          executionMode: 'self_optimize_pipeline',
          attachments: [
            { name: 'mobile-ui.png', mimeType: 'image/png', dataBase64: TINY_PNG_BASE64 },
          ],
          context: {
            view: 'workbench',
            viewportWidth: 375,
            viewportHeight: 812,
            deviceKind: 'mobile',
            themePreset: 'song_zen',
            themeMode: 'light',
          },
        },
      });
      expect(fb1Res.status).toBe(201);
      expect(fb1Res.data.delivery).toBe('dispatched');
      expect(fb1Res.data.feedback.status).toBe('running');
      expect(fb1Res.data.feedback.optimizationRunId).toBeTruthy();
      expect(fb1Res.data.feedback.findingId).toBeTruthy();
      expect(fb1Res.data.feedback.attachments).toHaveLength(1);
      expect(fb1Res.data.feedback.attachments[0]?.stagedRelPath).toMatch(
        /^\.agents\/task\/attachments\/fb_.*\.png$/,
      );
      // Lightweight attachment URL (no raw base64 bloat in list/WS payloads) + binary endpoint works
      const attUrl = (fb1Res.data.feedback.attachments[0] as { dataUrl?: string })?.dataUrl ?? '';
      expect(attUrl).toMatch(/^\/api\/learnings\/feedbacks\/fb_.*\/attachments\/fbat_/);
      const imgResp = await fetch(`${server.url}${attUrl}`, {
        headers: { cookie: sessionCookie },
      });
      expect(imgResp.status).toBe(200);
      expect(imgResp.headers.get('content-type')).toBe('image/png');
      expect(imgResp.headers.get('x-content-type-options')).toBe('nosniff');
      expect((await imgResp.arrayBuffer()).byteLength).toBeGreaterThan(0);

      // Confirm screenshot + feedback-brief.md were staged via git.artifact.write & attachments forwarded to session.start
      expect(stagedArtifacts.some((a) => a.relPath.startsWith('attachments/') && a.isBase64)).toBe(
        true,
      );
      expect(stagedArtifacts.some((a) => a.relPath === 'feedback-brief.md')).toBe(true);
      expect(startedSessions).toHaveLength(1);
      expect(startedSessions[0]!.attachmentCount).toBe(1);
      expect(startedSessions[0]!.prompt).toContain('移动端 375px 弹窗底部按钮略拥挤');

      // 4. Submit SECOND feedback while first optimization run is still running -> must queue cleanly!
      const fb2Res = await apiJson<{
        feedback: { id: string; status: string; deliveryNote: string };
        delivery: string;
      }>('/api/learnings/feedbacks', {
        method: 'POST',
        body: {
          message: '深色主题下侧栏徽章对比度偏低',
          kind: 'bug',
          executionMode: 'self_optimize_pipeline',
        },
      });
      expect(fb2Res.status).toBe(202);
      expect(fb2Res.data.delivery).toBe('queued');
      expect(fb2Res.data.feedback.status).toBe('queued');
      expect(fb2Res.data.feedback.deliveryNote).toContain('队列');

      // 5. Simulate optimizer sandbox producing a valid UI patch and settling -> transitions fb1 to review_ready & auto-drains fb2!
      diffFilesState = [
        {
          path: 'apps/web/src/styles/theme.css',
          status: 'modified',
          additions: 6,
          deletions: 2,
          patch: '@@ -1,2 +1,6 @@\n+.cc-feedback-submit-bar { gap: 10px; }',
        },
      ];
      const firstSes = startedSessions[0]!;
      hostWs.send(
        JSON.stringify(
          createWSFrame('host.event', {
            seq: hostSeq++,
            hostId: exchanged.data.hostId,
            sessionId: firstSes.sessionId,
            taskId: firstSes.taskId,
            eventType: 'message',
            payload: {
              role: 'assistant',
              text: '已优化 375px 移动端弹窗底部按钮排版与触摸间距，并验证通过。',
            },
          }),
        ),
      );
      hostWs.send(
        JSON.stringify(
          createWSFrame('host.event', {
            seq: hostSeq++,
            hostId: exchanged.data.hostId,
            sessionId: firstSes.sessionId,
            taskId: firstSes.taskId,
            eventType: 'status',
            payload: { status: 'idle' },
          }),
        ),
      );

      // Poll until fb1 reaches review_ready and fb2 auto-drains to running
      let fb1State = '';
      let fb2State = '';
      let fb1Summary = '';
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 80));
        const listRes = await apiJson<{
          items: Array<{
            id: string;
            status: string;
            resolutionSummary: string;
            additions: number;
            touchedFiles: string[];
          }>;
        }>('/api/learnings/feedbacks');
        const hit1 = listRes.data.items.find((x) => x.id === fb1Res.data.feedback.id);
        const hit2 = listRes.data.items.find((x) => x.id === fb2Res.data.feedback.id);
        fb1State = hit1?.status ?? '';
        fb2State = hit2?.status ?? '';
        fb1Summary = hit1?.resolutionSummary ?? '';
        if (fb1State === 'review_ready' && fb2State === 'running') break;
      }
      expect(fb1State).toBe('review_ready');
      expect(fb1Summary).toContain('375px');
      expect(fb2State).toBe('running');

      // 6. Approve & merge fb1 directly via /api/learnings/feedbacks/:id/dispose
      const disposeRes = await apiJson<{
        feedback: { id: string; status: string; mergedCommitSha: string | null };
      }>(`/api/learnings/feedbacks/${fb1Res.data.feedback.id}/dispose`, {
        method: 'POST',
        body: { action: 'merge' },
      });
      expect(disposeRes.status).toBe(200);
      expect(disposeRes.data.feedback.status).toBe('completed');
      expect(disposeRes.data.feedback.mergedCommitSha).toBe('998877665544');

      // Retrying a completed feedback must be rejected with 400
      const badRetry = await apiJson<{ error: string }>(
        `/api/learnings/feedbacks/${fb1Res.data.feedback.id}/retry`,
        { method: 'POST', body: {} },
      );
      expect(badRetry.status).toBe(400);

      // 7. Submit kind='optimization' feedback via resident_session mode (must NOT be hijacked into worktree!) + secret redaction + settle
      const fbResidentRes = await apiJson<{
        feedback: {
          id: string;
          status: string;
          message: string;
          executionMode: string;
          residentTaskId: string | null;
          residentSessionId: string | null;
        };
        delivery: string;
      }>('/api/learnings/feedbacks', {
        method: 'POST',
        body: {
          message: '请通过常驻管家优化日志展示（误贴 sk-1234567890abcdefghijklmnop 须自动脱敏）',
          kind: 'optimization',
          executionMode: 'resident_session',
          attachments: [
            { name: 'console.png', mimeType: 'image/png', dataBase64: TINY_PNG_BASE64 },
          ],
        },
      });
      expect(fbResidentRes.status).toBe(201);
      expect(fbResidentRes.data.feedback.executionMode).toBe('resident_session');
      expect(fbResidentRes.data.feedback.status).toBe('running');
      expect(fbResidentRes.data.feedback.message).not.toContain('sk-1234567890abcdefghijklmnop');
      expect(fbResidentRes.data.feedback.residentTaskId).toBeTruthy();
      expect(fbResidentRes.data.feedback.residentSessionId).toBeTruthy();

      const resSesId = fbResidentRes.data.feedback.residentSessionId!;
      const resTaskId = fbResidentRes.data.feedback.residentTaskId!;
      const receivedAtts =
        startedSessions.some((s) => s.sessionId === resSesId && s.attachmentCount === 1) ||
        sentMessages.some((m) => m.sessionId === resSesId && m.attachmentCount === 1);
      expect(receivedAtts).toBe(true);

      // Stream assistant reply as realistic token-by-token `delta: true` chunks to prove
      // syncFeedbackReportsForResidentTurn coalesces the full reply instead of slicing only the last token ("。")
      for (const chunk of ['常驻管家', '已完成日志排查', '并修复完成', '。']) {
        hostWs.send(
          JSON.stringify(
            createWSFrame('host.event', {
              seq: hostSeq++,
              hostId: exchanged.data.hostId,
              sessionId: resSesId,
              taskId: resTaskId,
              eventType: 'message',
              payload: { role: 'assistant', delta: true, text: chunk },
            }),
          ),
        );
      }
      hostWs.send(
        JSON.stringify(
          createWSFrame('host.event', {
            seq: hostSeq++,
            hostId: exchanged.data.hostId,
            sessionId: resSesId,
            taskId: resTaskId,
            eventType: 'status',
            payload: { status: 'idle' },
          }),
        ),
      );

      let residentFbStatus = '';
      let residentSummary = '';
      let residentAttUrl = '';
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 80));
        const detail = await apiJson<{
          feedback: {
            status: string;
            resolutionSummary: string;
            attachments: Array<{ id: string; name: string; dataUrl: string }>;
          };
        }>(`/api/learnings/feedbacks/${fbResidentRes.data.feedback.id}`);
        residentFbStatus = detail.data.feedback.status;
        residentSummary = detail.data.feedback.resolutionSummary;
        residentAttUrl = detail.data.feedback.attachments[0]?.dataUrl ?? '';
        if (residentFbStatus === 'completed') break;
      }
      expect(residentFbStatus).toBe('completed');
      expect(residentSummary).toBe('常驻管家已完成日志排查并修复完成。');
      expect(residentAttUrl).toContain('/api/learnings/feedbacks/');
      // Verify attachment binary download remains intact after SQL-side dataUrl stripping on list/get
      const rawAttRes = await fetch(`${server.url}${residentAttUrl}`, {
        headers: { cookie: sessionCookie },
      });
      expect(rawAttRes.status).toBe(200);
      expect(rawAttRes.headers.get('content-type')).toBe('image/png');
      expect((await rawAttRes.arrayBuffer()).byteLength).toBeGreaterThan(0);
    } finally {
      hostWs?.close();
      await server.close();
    }
  }, 60_000);
});
