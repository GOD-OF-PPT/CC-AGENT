import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import {
  isGenericExternalTitle,
  matchProjectForCwd,
  normalizePathKey,
  parseExternalTranscript,
  redactSecrets,
} from '../src/external/routes.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';

function extractCookie(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const m = setCookieHeader.match(new RegExp(`${name}=([^;]+)`));
  return m ? `${name}=${m[1]}` : null;
}

async function waitFor<T>(
  fn: () => Promise<T | null | false | undefined>,
  timeoutMs = 10_000,
  intervalMs = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fn();
    if (res) return res;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

describe('Host Workspace Auto-Discovery, Project File Preview & External Session Preview', () => {
  it('parses Claude Code v2.1+, Codex rollout, and Droid JSON transcripts with secret redaction', () => {
    const claudeJsonl = [
      JSON.stringify({ type: 'file-history-snapshot', messageId: 'snap1' }),
      JSON.stringify({
        type: 'user',
        cwd: 'E:\\githome\\demo-app',
        timestamp: '2026-12-08T01:00:00Z',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: '<ide_opened_file>src/index.ts</ide_opened_file>\n修复 Windows 宿主机项目预览问题，不要泄露 sk-1234567890abcdef123456' },
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'image/png',
                data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
              },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-08T01:00:05Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', name: 'Read', input: { file_path: 'README.md' } },
            { type: 'text', text: '我已定位到原因，令牌 ghp_1234567890abcdefghij1234 已脱敏。' },
          ],
        },
      }),
    ].join('\n');

    const claudeParsed = parseExternalTranscript('claude', claudeJsonl);
    expect(claudeParsed.inferredCwd).toBe('E:\\githome\\demo-app');
    expect(claudeParsed.inferredTitle).toContain('修复 Windows 宿主机项目预览问题');
    expect(claudeParsed.inferredTitle).not.toContain('sk-1234567890abcdef123456');
    expect(claudeParsed.inferredTitle).not.toContain('<ide_opened_file>');
    expect(claudeParsed.messages).toHaveLength(3);
    expect(claudeParsed.messages[0].role).toBe('user');
    expect(claudeParsed.messages[0].text).toContain('[REDACTED_KEY]');
    expect(claudeParsed.messages[0].images).toHaveLength(1);
    expect(claudeParsed.messages[0].images?.[0].dataUrl).toMatch(/^data:image\/png;base64,/);
    expect(claudeParsed.messages[1].role).toBe('assistant');
    expect(claudeParsed.messages[1].text).toContain('[REDACTED_GH_TOKEN]');
    expect(claudeParsed.messages[2].role).toBe('tool');
    expect(claudeParsed.messages[2].toolMeta?.toolName).toBe('Read');
    expect(claudeParsed.messages[2].toolMeta?.filePath).toBe('README.md');

    const codexJsonl = [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: 'thr_1', cwd: 'E:\\githome\\codex-proj' },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-08T02:00:00Z',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '帮我优化构建脚本' }],
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-08T02:00:00Z',
        payload: { type: 'user_message', message: '帮我优化构建脚本' },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-08T02:00:03Z',
        payload: { type: 'agent_message', message: '好的，已完成构建脚本优化。' },
      }),
    ].join('\n');

    const codexParsed = parseExternalTranscript('codex', codexJsonl);
    expect(codexParsed.inferredCwd).toBe('E:\\githome\\codex-proj');
    expect(codexParsed.inferredTitle).toBe('帮我优化构建脚本');
    // Consecutive duplicate user_message should be deduped
    expect(codexParsed.messages).toHaveLength(2);
    expect(codexParsed.messages[1].role).toBe('assistant');

    const droidJson = JSON.stringify({
      title: 'Droid API 重构',
      cwd: 'E:\\githome\\droid-proj',
      messages: [
        { role: 'user', content: '重构 routes.ts' },
        { role: 'assistant', content: '已完成拆分。' },
      ],
    });
    const droidParsed = parseExternalTranscript('droid', droidJson);
    expect(droidParsed.inferredTitle).toBe('Droid API 重构');
    expect(droidParsed.inferredCwd).toBe('E:\\githome\\droid-proj');
    expect(droidParsed.messages).toHaveLength(2);

    expect(isGenericExternalTitle('Claude Session 1234abcd')).toBe(true);
    expect(isGenericExternalTitle('修复 Windows 宿主机项目预览')).toBe(false);
    expect(normalizePathKey('E:\\GitHome\\CC-AGENT\\', true)).toBe('e:/githome/cc-agent');
    expect(redactSecrets('Bearer abcdefghijklmnopqrstuvwxyz12345')).toBe('Bearer [REDACTED_TOKEN]');

    const matchedWt = matchProjectForCwd(
      'C:\\Users\\KSG\\.codex\\worktrees\\6270\\tuilan-demo',
      [{ id: 'prj_1', name: 'tuilan-demo', repoPath: 'E:\\githome\\tuilan-demo' }],
      true,
    );
    expect(matchedWt?.id).toBe('prj_1');
  });

  describe('Live Cloud + Mock Windows Host RPC integration', () => {
    let server: RunningCloudServer;
    let hostWs: WebSocket | null = null;
    let sessionCookie = '';
    let csrfToken = '';
    let hostId = '';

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
        bootstrapToken: 'test-bootstrap-explorer',
        sessionSecret: 'test-secret-explorer-0123456789abcdef',
      });

      // Bootstrap owner
      const startRes = await apiJson<{
        userId: string;
        username: string;
        displayName: string;
        totpSecret: string;
      }>('/api/auth/bootstrap/start', {
        method: 'POST',
        body: { bootstrapToken: 'test-bootstrap-explorer', username: 'owner', displayName: 'Owner' },
      });
      const totpCode = generateTotpCode(startRes.data.totpSecret);
      const completeRes = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'test-bootstrap-explorer',
          userId: startRes.data.userId,
          username: startRes.data.username,
          displayName: startRes.data.displayName,
          totpSecret: startRes.data.totpSecret,
          totpCode,
        },
      });
      sessionCookie = extractCookie(completeRes.setCookie, 'cc_session') ?? '';
      csrfToken = completeRes.data.csrfToken;

      // Pair a simulated Windows host
      const pairCode = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
        method: 'POST',
        body: { labelHint: 'DESKTOP-TEST' },
      });
      const paired = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pairCode.data.code,
          name: 'DESKTOP-TEST',
          os: 'windows',
          arch: 'amd64',
          version: '0.1.0',
          defaultCloneRoot: 'E:/githome',
        },
      });
      hostId = paired.data.hostId;

      // Connect simulated Windows cc-host over WS
      const wsUrl = server.url.replace(/^http/, 'ws') + '/ws/host';
      hostWs = new WebSocket(wsUrl, {
        headers: { authorization: `Bearer ${paired.data.deviceToken}` },
      });

      const claudeSessionJsonl = [
        JSON.stringify({ type: 'file-history-snapshot', messageId: 'm0' }),
        JSON.stringify({
          type: 'user',
          cwd: 'E:\\githome\\alpha-repo',
          timestamp: '2026-12-08T03:00:00Z',
          message: { role: 'user', content: '帮我检查 alpha-repo 的构建配置' },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-08T03:00:04Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: '已检查 package.json，一切正常。' }],
          },
        }),
      ].join('\n');

      await new Promise<void>((resolve, reject) => {
        hostWs!.on('open', () => {
          hostWs!.send(
            JSON.stringify(
              createWSFrame('host.hello', {
                name: 'DESKTOP-TEST',
                os: 'windows',
                arch: 'amd64',
                version: '0.1.0',
                defaultCloneRoot: 'E:/githome',
                clis: [
                  {
                    kind: 'claude',
                    installed: true,
                    version: '2.1.296',
                    credentialDir: 'C:\\Users\\KSG\\.claude',
                    credentialPresent: true,
                  },
                ],
              }),
            ),
          );
          resolve();
        });
        hostWs!.on('error', reject);
      });

      hostWs.on('message', (raw) => {
        const frame = JSON.parse(raw.toString()) as WSFrame;
        if (frame.type === 'external.scan') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'external.report',
                {
                  items: [
                    {
                      harness: 'claude',
                      externalId: 'sess-alpha-001',
                      title: 'Claude Session sess-alp',
                      cwd: 'E:\\githome\\alpha-repo',
                      updatedAt: '2026-12-08T03:00:05Z',
                      activeWriting: false,
                    },
                    {
                      harness: 'codex',
                      externalId: 'sess-wt-pruned',
                      title: 'Codex Worktree Session',
                      cwd: 'C:\\Users\\KSG\\.codex\\worktrees\\6270\\alpha-repo',
                      updatedAt: '2026-12-08T02:30:00Z',
                      activeWriting: false,
                    },
                    {
                      harness: 'claude',
                      externalId: 'sess-home-ignore',
                      title: 'Home Dir Session',
                      cwd: 'C:\\Users\\KSG',
                      updatedAt: '2026-12-08T02:00:00Z',
                      activeWriting: false,
                    },
                  ],
                },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'git.worktree.files') {
          const p = (frame.payload ?? {}) as { worktreePath?: string; subPath?: string };
          if (p.worktreePath === 'E:/githome') {
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: [
                      { path: 'alpha-repo', isDir: true, size: 0 },
                      { path: 'beta-tool', isDir: true, size: 0 },
                      { path: '.hidden-dir', isDir: true, size: 0 },
                    ],
                  },
                  { id: frame.id },
                ),
              ),
            );
          } else if (p.worktreePath?.toLowerCase().includes('.codex\\worktrees')) {
            // Simulate a pruned Codex worktree so Cloud must fall back to matched project repoPath
            hostWs!.send(
              JSON.stringify(
                createWSFrame('git.response', { ok: false, error: 'worktree pruned' }, { id: frame.id }),
              ),
            );
          } else if (p.worktreePath?.toLowerCase().includes('alpha-repo')) {
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: [
                      { path: 'README.md', isDir: false, size: 42 },
                      { path: 'src', isDir: true, size: 0 },
                      { path: 'src/app.ts', isDir: false, size: 128 },
                    ],
                  },
                  { id: frame.id },
                ),
              ),
            );
          } else if (p.worktreePath?.toLowerCase().includes('missing-dir')) {
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: false, error: 'directory not found: no such file or directory' },
                  { id: frame.id },
                ),
              ),
            );
          } else {
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: [{ path: 'E--githome-alpha-repo/sess-alpha-001.jsonl', isDir: false, size: 512 }],
                  },
                  { id: frame.id },
                ),
              ),
            );
          }
        } else if (frame.type === 'git.worktree.read_file') {
          const p = (frame.payload ?? {}) as { worktreePath?: string; relPath?: string };
          if (p.relPath?.includes('sess-alpha-001.jsonl')) {
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      path: p.relPath,
                      content: claudeSessionJsonl,
                      size: claudeSessionJsonl.length,
                      truncated: false,
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
          } else if (p.relPath === 'README.md') {
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      path: 'README.md',
                      content: '# Alpha Repo\nHello from Windows host!',
                      size: 38,
                      truncated: false,
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
          } else {
            hostWs!.send(
              JSON.stringify(
                createWSFrame('git.response', { ok: false, error: 'file not found' }, { id: frame.id }),
              ),
            );
          }
        }
      });
    });

    afterAll(async () => {
      hostWs?.close();
      await server.close();
    });

    it('auto-discovers local projects and enriches external sessions upon host.hello, and serves live file & transcript previews', async () => {
      // Wait for automatic discovery triggered by host.hello
      const discoveredProjects = await waitFor(async () => {
        const res = await apiJson<{ items: Array<{ id: string; name: string; repoPath: string }> }>(
          `/api/projects?hostId=${hostId}`,
        );
        return res.data.items.length >= 2 ? res.data.items : null;
      });

      const names = discoveredProjects.map((p) => p.name).sort();
      expect(names).toEqual(['alpha-repo', 'beta-tool']);
      // Must NOT register hidden dirs or bare user home dir
      expect(names).not.toContain('.hidden-dir');
      expect(names).not.toContain('KSG');

      const alphaProject = discoveredProjects.find((p) => p.name === 'alpha-repo')!;

      // Live project directory listing
      const filesRes = await apiJson<{ items: Array<{ path: string; isDir: boolean }> }>(
        `/api/projects/${alphaProject.id}/files`,
      );
      expect(filesRes.status).toBe(200);
      expect(filesRes.data.items.some((f) => f.path === 'README.md')).toBe(true);

      // Live project file preview
      const contentRes = await apiJson<{ path: string; content: string }>(
        `/api/projects/${alphaProject.id}/file-content?path=README.md`,
      );
      expect(contentRes.status).toBe(200);
      expect(contentRes.data.content).toContain('Hello from Windows host!');

      // External sessions should be populated and generic Claude title enriched
      const extList = await apiJson<{
        items: Array<{ id: string; externalId: string; title: string }>;
      }>(`/api/external-sessions?hostId=${hostId}`);
      const alphaExt = extList.data.items.find((e) => e.externalId === 'sess-alpha-001')!;
      expect(alphaExt).toBeDefined();
      expect(alphaExt.title).toContain('帮我检查 alpha-repo 的构建配置');

      // Live external session read-only preview
      const previewRes = await apiJson<{
        item: { title: string };
        projectId: string | null;
        online: boolean;
        messages: Array<{ role: string; text: string }>;
      }>(`/api/external-sessions/${alphaExt.id}/preview`);
      expect(previewRes.status).toBe(200);
      expect(previewRes.data.online).toBe(true);
      expect(previewRes.data.projectId).toBe(alphaProject.id);
      expect(previewRes.data.messages).toHaveLength(2);
      expect(previewRes.data.messages[0].text).toContain('帮我检查 alpha-repo 的构建配置');
      expect(previewRes.data.messages[1].text).toContain('package.json');

      // Worktree Codex session links to alpha-repo and falls back to project repoPath for live file preview
      const wtExt = extList.data.items.find((e) => e.externalId === 'sess-wt-pruned')!;
      expect(wtExt).toBeDefined();
      const wtPreview = await apiJson<{ projectId: string | null }>(
        `/api/external-sessions/${wtExt.id}/preview`,
      );
      expect(wtPreview.status).toBe(200);
      expect(wtPreview.data.projectId).toBe(alphaProject.id);

      const wtFiles = await apiJson<{ rootPath: string; items: Array<{ path: string }> }>(
        `/api/external-sessions/${wtExt.id}/files`,
      );
      expect(wtFiles.status).toBe(200);
      expect(wtFiles.data.items.some((f) => f.path === 'README.md')).toBe(true);

      const wtContent = await apiJson<{ content: string }>(
        `/api/external-sessions/${wtExt.id}/file-content?path=README.md`,
      );
      expect(wtContent.status).toBe(200);
      expect(wtContent.data.content).toContain('Hello from Windows host!');

      // Explicit POST /api/projects/discover is idempotent (no duplicate projects)
      const discoverAgain = await apiJson<{
        ok: true;
        syncedHosts: number;
        projectsDiscovered: number;
      }>('/api/projects/discover', {
        method: 'POST',
        body: { hostId },
      });
      expect(discoverAgain.status).toBe(200);
      expect(discoverAgain.data.syncedHosts).toBe(1);
      expect(discoverAgain.data.projectsDiscovered).toBe(0);

      // Live remote host directory browser lists immediate subdirectories & marks registered projects
      const dirsRes = await apiJson<{
        hostId: string;
        currentPath: string;
        parentPath: string | null;
        quickRoots: Array<{ label: string; path: string }>;
        entries: Array<{ name: string; path: string; hidden: boolean; alreadyRegistered: boolean; projectId?: string }>;
      }>(`/api/hosts/${hostId}/dirs`);
      expect(dirsRes.status).toBe(200);
      expect(dirsRes.data.currentPath).toBe('E:/githome');
      expect(dirsRes.data.parentPath).toBe('E:/');
      expect(dirsRes.data.quickRoots.some((r) => r.path === 'E:/githome')).toBe(true);
      const alphaEntry = dirsRes.data.entries.find((e) => e.name === 'alpha-repo');
      const hiddenEntry = dirsRes.data.entries.find((e) => e.name === '.hidden-dir');
      expect(alphaEntry?.alreadyRegistered).toBe(true);
      expect(alphaEntry?.projectId).toBe(alphaProject.id);
      expect(hiddenEntry?.hidden).toBe(true);

      // Registering an already-registered path on the same host (different slash style / case on Windows)
      // is rejected with 409 conflict semantics and preserves the existing project id.
      const dupCreate = await apiJson<{ id?: string; error?: string; existingProjectId?: string }>(
        '/api/projects',
        {
          method: 'POST',
          body: {
            hostId,
            name: 'alpha-repo-duplicate',
            repoPath: 'e:/githome/alpha-repo/',
          },
        },
      );
      expect(dupCreate.status).toBe(409);
      expect(dupCreate.data.existingProjectId).toBe(alphaProject.id);
      expect(dupCreate.data.error).toContain('已');
    });

    it('rejects invalid directories with 400 and offline hosts with 503', async () => {
      const invalid = await apiJson<{ error?: string; code?: string }>('/api/projects', {
        method: 'POST',
        body: {
          hostId,
          name: 'missing-dir',
          repoPath: 'E:/githome/missing-dir',
        },
      });
      expect(invalid.status).toBe(400);
      expect(invalid.data.code).toBe('invalid_repo_path');
      expect(invalid.data.error).toContain('目录');

      hostWs!.close();
      const offline = await waitFor(async () => {
        const res = await apiJson<{ error?: string; code?: string }>('/api/projects', {
          method: 'POST',
          body: {
            hostId,
            name: 'beta-tool',
            repoPath: 'E:/githome/beta-tool',
          },
        });
        return res.status === 503 ? res : null;
      });
      expect(offline.data.code).toBe('host_offline');
      expect(offline.data.error).toContain('离线');
    });
  });
});
