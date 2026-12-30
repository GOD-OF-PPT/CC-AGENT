import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { parseExternalTranscript } from '../src/external/routes.js';
import {
  inferClaudePermissionLevel,
  inferCodexPermissionLevel,
  inferDroidPermissionLevel,
} from '../src/external/transcript.js';
import { resolvePermissionCascade } from '../src/lib/defaultPermission.js';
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

describe('Local Permissions: Cascade Inheritance, Transcript Detection & Waiting-Approval Live Upgrade', () => {
  describe('Unit: resolvePermissionCascade & external transcript permission inference', () => {
    it('follows strict cascade priority: projectDefault > userDefault > externalDetected > auto_in_worktree', () => {
      expect(
        resolvePermissionCascade({
          projectDefault: 'approve_writes',
          userDefault: 'full_auto',
          userHasExplicitDefault: true,
          externalDetected: 'read_only',
        }),
      ).toBe('approve_writes');

      expect(
        resolvePermissionCascade({
          projectDefault: null,
          userDefault: 'full_auto',
          userHasExplicitDefault: true,
          externalDetected: 'approve_writes',
        }),
      ).toBe('full_auto');

      // When user default is left at baseline 'auto_in_worktree', any valid externalDetected tier is preserved
      expect(
        resolvePermissionCascade({
          projectDefault: null,
          userDefault: 'auto_in_worktree',
          userHasExplicitDefault: true,
          externalDetected: 'full_auto',
        }),
      ).toBe('full_auto');
      expect(
        resolvePermissionCascade({
          projectDefault: null,
          userDefault: 'auto_in_worktree',
          userHasExplicitDefault: true,
          externalDetected: 'approve_writes',
        }),
      ).toBe('approve_writes');

      expect(
        resolvePermissionCascade({
          projectDefault: null,
          userDefault: null,
          externalDetected: 'approve_writes',
        }),
      ).toBe('approve_writes');

      expect(resolvePermissionCascade({})).toBe('auto_in_worktree');
    });

    it('infers detectedPermissionLevel accurately across Codex, Claude, and Factory Droid transcripts', () => {
      // Codex
      expect(
        inferCodexPermissionLevel({
          sandbox_policy: { type: 'danger-full-access' },
          approval_policy: 'never',
        }),
      ).toBe('full_auto');
      expect(
        inferCodexPermissionLevel({
          sandbox_policy: { type: 'read-only' },
          approval_policy: 'untrusted',
        }),
      ).toBe('read_only');
      expect(
        inferCodexPermissionLevel({
          sandbox_policy: { type: 'workspace-write' },
          approval_policy: 'untrusted',
        }),
      ).toBe('approve_writes');
      expect(
        inferCodexPermissionLevel({
          sandbox_policy: { type: 'workspace-write' },
          approval_policy: 'on-request',
        }),
      ).toBe('auto_in_worktree');

      // Claude
      expect(inferClaudePermissionLevel('bypassPermissions')).toBe('full_auto');
      expect(inferClaudePermissionLevel('plan')).toBe('read_only');
      expect(inferClaudePermissionLevel('acceptEdits')).toBe('auto_in_worktree');
      expect(inferClaudePermissionLevel('default')).toBeUndefined();

      // Factory Droid
      expect(inferDroidPermissionLevel('auto-high', false)).toBe('full_auto');
      expect(inferDroidPermissionLevel('normal', true)).toBe('full_auto');
      expect(inferDroidPermissionLevel('auto-medium', false)).toBe('auto_in_worktree');
      expect(inferDroidPermissionLevel('spec', false)).toBe('read_only');
      expect(inferDroidPermissionLevel('normal', false)).toBe('approve_writes');

      // End-to-end JSONL extraction via parseExternalTranscript
      const codexJsonl = [
        JSON.stringify({
          type: 'session_meta',
          payload: { id: 'thr_1', cwd: '/repo', model_provider: 'openai' },
        }),
        JSON.stringify({
          type: 'turn_context',
          payload: {
            model: 'gpt-6.2-codex',
            effort: 'high',
            sandbox_policy: { type: 'danger-full-access' },
            approval_policy: 'never',
          },
        }),
      ].join('\n');
      const codexParsed = parseExternalTranscript('codex', codexJsonl);
      expect(codexParsed.contextMeta.detectedPermissionLevel).toBe('full_auto');

      const claudeJsonl = JSON.stringify({
        type: 'user',
        permissionMode: 'bypassPermissions',
        message: { role: 'user', content: 'ship release' },
      });
      const claudeParsed = parseExternalTranscript('claude', claudeJsonl);
      expect(claudeParsed.contextMeta.detectedPermissionLevel).toBe('full_auto');
    });
  });

  describe('Cloud PGlite + Host WSS E2E: Settings Inheritance, Project Override & Live Upgrade During waiting_approval', () => {
    let server: RunningCloudServer;
    let hostWs: WebSocket | null = null;
    let sessionCookie = '';
    let csrfToken = '';
    let hostId = '';
    let projectId = '';
    let seqCounter = 1;

    const receivedStarts: Array<{ sessionId: string; permissionLevel?: string }> = [];
    const receivedPermChanges: Array<{ sessionId: string; permissionLevel: string }> = [];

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

    beforeAll(async () => {
      server = await startCloudServer({
        port: 0,
        databaseUrl: 'pglite://memory',
        bootstrapToken: 'test-bootstrap-local-perm',
        sessionSecret: 'test-secret-local-perm-0123456789abcdef',
      });

      const startRes = await apiJson<{
        userId: string;
        username: string;
        displayName: string;
        totpSecret: string;
      }>('/api/auth/bootstrap/start', {
        method: 'POST',
        body: {
          bootstrapToken: 'test-bootstrap-local-perm',
          username: 'owner',
          displayName: 'Owner',
        },
      });
      const totpCode = generateTotpCode(startRes.data.totpSecret);
      const completeRes = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'test-bootstrap-local-perm',
          userId: startRes.data.userId,
          username: startRes.data.username,
          displayName: startRes.data.displayName,
          totpSecret: startRes.data.totpSecret,
          totpCode,
        },
      });
      sessionCookie = extractCookie(completeRes.setCookie, 'cc_session') ?? '';
      csrfToken = completeRes.data.csrfToken;

      const pair = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
        method: 'POST',
        body: { labelHint: 'PERM-HOST' },
      });
      const paired = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pair.data.code,
          name: 'PERM-HOST',
          os: 'darwin',
          arch: 'arm64',
          version: '0.4.37',
          defaultCloneRoot: '/tmp/ws',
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
                name: 'PERM-HOST',
                os: 'darwin',
                arch: 'arm64',
                version: '0.4.37',
                lastSeq: 0,
                capabilities: ['harness.capabilities', 'session.steer'],
                clis: [
                  {
                    kind: 'codex',
                    installed: true,
                    capabilities: {
                      nativeResume: true,
                      activeSteer: true,
                      conversationRollback: true,
                      permissionModes: ['read_only', 'approve_writes', 'auto_in_worktree', 'full_auto'],
                      slashDiscovery: true,
                    },
                  },
                ],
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
          if (frame.type.startsWith('git.')) {
            const p = (frame.payload ?? {}) as { repoPath?: string };
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data:
                      frame.type === 'git.worktree.files'
                        ? []
                        : {
                            worktreePath: p.repoPath ?? '/tmp/perm-repo',
                            branchName: 'main',
                            files: [],
                          },
                  },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'session.start') {
            const p = frame.payload as { sessionId: string; permissionLevel?: string };
            receivedStarts.push({ sessionId: p.sessionId, permissionLevel: p.permissionLevel });
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  {
                    ok: true,
                    data: {
                      sessionId: p.sessionId,
                      externalThreadId: `cdx_ext_${receivedStarts.length}`,
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'session.set_permission') {
            const p = frame.payload as { sessionId: string; permissionLevel: string };
            receivedPermChanges.push({
              sessionId: p.sessionId,
              permissionLevel: p.permissionLevel,
            });
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  { ok: true, data: { updated: true } },
                  { id: frame.id },
                ),
              ),
            );
          }
        });
        hostWs!.once('error', reject);
      });

      const projRes = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: {
          hostId,
          name: 'perm-repo',
          repoPath: '/tmp/perm-repo',
          defaultBranch: 'main',
        },
      });
      expect(projRes.status).toBe(201);
      projectId = projRes.data.id;
    });

    afterAll(async () => {
      hostWs?.close();
      await server?.close();
    });

    it('persists user defaultPermissionLevel, applies project override + null reset, and forwards session.set_permission during waiting_approval', async () => {
      // 1. Set global defaultPermissionLevel = 'full_auto'
      const prefRes = await apiJson<{ preferences: { defaultPermissionLevel?: string } }>(
        '/api/auth/preferences',
        {
          method: 'PATCH',
          body: { defaultPermissionLevel: 'full_auto' },
        },
      );
      expect(prefRes.status).toBe(200);
      expect(prefRes.data.preferences.defaultPermissionLevel).toBe('full_auto');

      // 2. Create task WITHOUT explicit permissionLevel -> inherits 'full_auto' from user Settings!
      const t1 = await apiJson<{ id: string; permissionLevel: string }>('/api/tasks', {
        method: 'POST',
        body: {
          projectId,
          title: 'Release v1.0',
          description: 'git commit && git push',
          mode: 'main_dir',
          harness: 'codex',
          autoStart: true,
        },
      });
      expect(t1.status).toBe(201);
      expect(t1.data.permissionLevel).toBe('full_auto');
      expect(receivedStarts.at(-1)?.permissionLevel).toBe('full_auto');

      // 3. Set project override = 'approve_writes' -> overrides user 'full_auto'
      const pPatch1 = await apiJson<{ ok: boolean }>(`/api/projects/${projectId}`, {
        method: 'PATCH',
        body: { defaultPermissionLevel: 'approve_writes' },
      });
      expect(pPatch1.status).toBe(200);

      const pList = await apiJson<{
        items: Array<{ id: string; defaultPermissionLevel: string | null }>;
      }>('/api/projects');
      expect(pList.data.items.find((p) => p.id === projectId)?.defaultPermissionLevel).toBe(
        'approve_writes',
      );

      const t2 = await apiJson<{ id: string; permissionLevel: string }>('/api/tasks', {
        method: 'POST',
        body: {
          projectId,
          title: 'Careful migration',
          description: 'run migration',
          mode: 'main_dir',
          harness: 'codex',
          autoStart: true,
        },
      });
      expect(t2.status).toBe(201);
      expect(t2.data.permissionLevel).toBe('approve_writes');
      const t2SessionId = receivedStarts.at(-1)!.sessionId;

      // 4. Simulate Host raising an approval_request event so session & task enter `waiting_approval`
      const evSeq = seqCounter++;
      hostWs!.send(
        JSON.stringify(
          createWSFrame(
            'host.event',
            {
              seq: evSeq,
              hostId,
              sessionId: t2SessionId,
              taskId: t2.data.id,
              eventType: 'approval_request',
              ts: new Date().toISOString(),
              payload: {
                harness: 'codex',
                rpcRequestId: 'rpc_push_1',
                category: 'git_mutation',
                title: 'Codex 请求执行命令',
                commandText: 'git push origin main',
              },
            },
            { seq: evSeq },
          ),
        ),
      );
      await new Promise((r) => setTimeout(r, 120));

      // 5. Upgrade task permissionLevel to 'full_auto' WHILE session is in `waiting_approval`!
      const livePatch = await apiJson<{ ok: boolean; forwarded: boolean }>(
        `/api/tasks/${t2.data.id}/settings`,
        {
          method: 'PATCH',
          body: { permissionLevel: 'full_auto' },
        },
      );
      expect(livePatch.status).toBe(200);
      expect(livePatch.data.forwarded).toBe(true);
      expect(receivedPermChanges).toContainEqual({
        sessionId: t2SessionId,
        permissionLevel: 'full_auto',
      });

      // Verify `permission_updated` milestone divider event was recorded in task detail
      const detail = await apiJson<{
        task: { permissionLevel: string };
        events: Array<{ eventType: string; payload: Record<string, unknown> }>;
      }>(`/api/tasks/${t2.data.id}`);
      expect(detail.data.task.permissionLevel).toBe('full_auto');
      const permEv = detail.data.events.find(
        (e) => e.eventType === 'status' && e.payload?.kind === 'permission_updated',
      );
      expect(permEv).toBeTruthy();
      expect(permEv?.payload?.from).toBe('approve_writes');
      expect(permEv?.payload?.to).toBe('full_auto');

      // 6. Reset project override to null -> subsequent task inherits user 'full_auto' again
      const pPatchReset = await apiJson<{ ok: boolean }>(`/api/projects/${projectId}`, {
        method: 'PATCH',
        body: { defaultPermissionLevel: null },
      });
      expect(pPatchReset.status).toBe(200);

      const t3 = await apiJson<{ id: string; permissionLevel: string }>('/api/tasks', {
        method: 'POST',
        body: {
          projectId,
          title: 'Back to user default',
          description: 'status check',
          mode: 'main_dir',
          harness: 'codex',
          autoStart: true,
        },
      });
      expect(t3.status).toBe(201);
      expect(t3.data.permissionLevel).toBe('full_auto');

      // 7. Read-only system roles (`supervisor`) MUST stay locked to `read_only` even when user default is `full_auto`!
      const tSup = await apiJson<{ id: string; permissionLevel: string }>('/api/tasks', {
        method: 'POST',
        body: {
          projectId,
          title: 'Supervisor patrol',
          description: 'audit progress',
          mode: 'main_dir',
          harness: 'codex',
          role: 'supervisor',
          autoStart: true,
        },
      });
      expect(tSup.status).toBe(201);
      expect(tSup.data.permissionLevel).toBe('read_only');
    });
  });
});
