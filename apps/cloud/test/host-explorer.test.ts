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
    let offlineHostId = '';
    let scanFailureMode: 'ok' | 'timeout' | 'failed' = 'ok';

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

      // Pair a second host without connecting WS so discovery can surface offline failure states
      const offlinePairCode = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
        method: 'POST',
        body: { labelHint: 'OFFLINE-HOST' },
      });
      const pairedOffline = await apiJson<{ hostId: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: offlinePairCode.data.code,
          name: 'OFFLINE-HOST',
          os: 'linux',
          arch: 'amd64',
          version: '0.4.0',
          defaultCloneRoot: '/tmp/offline-root',
        },
      });
      offlineHostId = pairedOffline.data.hostId;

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
                lastSeq: 0,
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
          if (scanFailureMode === 'timeout') {
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'external.report',
                  { ok: false, error: 'Host RPC external.scan timed out after 10000ms' },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (scanFailureMode === 'failed') {
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'external.report',
                  { ok: false, error: 'scanner exploded while reading sessions' },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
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

    it('returns explicit 503 offline / 404 missing failures for one-click project discovery', async () => {
      const offlineDiscover = await apiJson<{
        ok: boolean;
        error: string;
        code: string;
        retryable: boolean;
        syncedHosts: number;
        totalDiscovered: number;
        projectsDiscovered: number;
      }>('/api/projects/discover', {
        method: 'POST',
        body: { hostId: offlineHostId },
      });
      expect(offlineDiscover.status).toBe(503);
      expect(offlineDiscover.data.ok).toBe(false);
      expect(offlineDiscover.data.code).toBe('host_offline');
      expect(offlineDiscover.data.retryable).toBe(true);
      expect(offlineDiscover.data.syncedHosts).toBe(0);
      expect(offlineDiscover.data.totalDiscovered).toBe(0);
      expect(offlineDiscover.data.projectsDiscovered).toBe(0);
      expect(offlineDiscover.data.error).toContain('OFFLINE-HOST');
      expect(offlineDiscover.data.error).toContain('离线');
      expect(offlineDiscover.data.error).toContain('重试');

      const offlineExternalSync = await apiJson<{ ok: boolean; error: string; code: string }>(
        '/api/external-sessions/sync',
        {
          method: 'POST',
          body: { hostId: offlineHostId },
        },
      );
      expect(offlineExternalSync.status).toBe(503);
      expect(offlineExternalSync.data.ok).toBe(false);
      expect(offlineExternalSync.data.code).toBe('host_offline');
      expect(offlineExternalSync.data.error).toContain('重试');

      const missingDiscover = await apiJson<{
        ok: boolean;
        error: string;
        code: string;
        retryable: boolean;
      }>('/api/projects/discover', {
        method: 'POST',
        body: { hostId: 'hst_missing_w9' },
      });
      expect(missingDiscover.status).toBe(404);
      expect(missingDiscover.data.ok).toBe(false);
      expect(missingDiscover.data.code).toBe('host_not_found');
      expect(missingDiscover.data.retryable).toBe(false);
      expect(missingDiscover.data.error).toContain('宿主机');
    });

    it('surfaces host RPC timeout / discovery exceptions as explicit 504/502 failures instead of empty 200 success', async () => {
      try {
        scanFailureMode = 'timeout';
        const timeoutDiscover = await apiJson<{
          ok: boolean;
          error: string;
          code: string;
          retryable: boolean;
          syncedHosts: number;
        }>('/api/projects/discover', {
          method: 'POST',
          body: { hostId },
        });
        expect(timeoutDiscover.status).toBe(504);
        expect(timeoutDiscover.data.ok).toBe(false);
        expect(timeoutDiscover.data.code).toBe('scan_timeout');
        expect(timeoutDiscover.data.retryable).toBe(true);
        expect(timeoutDiscover.data.syncedHosts).toBe(0);
        expect(timeoutDiscover.data.error).toContain('超时');
        expect(timeoutDiscover.data.error).toContain('重试');

        scanFailureMode = 'failed';
        const failedDiscover = await apiJson<{
          ok: boolean;
          error: string;
          code: string;
          retryable: boolean;
        }>('/api/external-sessions/sync', {
          method: 'POST',
          body: { hostId },
        });
        expect(failedDiscover.status).toBe(502);
        expect(failedDiscover.data.ok).toBe(false);
        expect(failedDiscover.data.code).toBe('scan_failed');
        expect(failedDiscover.data.retryable).toBe(true);
        expect(failedDiscover.data.error).toContain('扫描失败');
        expect(failedDiscover.data.error).toContain('重试');

        // Global sync with one offline host and one timed-out online host must not report 200 success.
        scanFailureMode = 'timeout';
        const globalFailed = await apiJson<{
          ok: boolean;
          error: string;
          code: string;
          syncedHosts: number;
          failures: Array<{ code: string; hostName?: string | null }>;
        }>('/api/projects/discover', {
          method: 'POST',
          body: {},
        });
        expect(globalFailed.status).toBe(504);
        expect(globalFailed.data.ok).toBe(false);
        expect(globalFailed.data.code).toBe('scan_timeout');
        expect(globalFailed.data.syncedHosts).toBe(0);
        expect(globalFailed.data.failures.map((f) => f.code)).toEqual(
          expect.arrayContaining(['host_offline', 'scan_timeout']),
        );
        expect(globalFailed.data.error).toContain('重试');
      } finally {
        scanFailureMode = 'ok';
      }

      // Recovery: subsequent successful scan must still return the unchanged 200 success contract.
      const recovered = await apiJson<{
        ok: boolean;
        syncedHosts: number;
        totalDiscovered: number;
        projectsDiscovered: number;
      }>('/api/projects/discover', {
        method: 'POST',
        body: { hostId },
      });
      expect(recovered.status).toBe(200);
      expect(recovered.data.ok).toBe(true);
      expect(recovered.data.syncedHosts).toBe(1);
    });

    it('isolates identical repo paths per host so same-name repositories never cross-register', async () => {
      const onlineProjects = await apiJson<{
        items: Array<{ id: string; hostId: string; repoPath: string }>;
      }>(`/api/projects?hostId=${hostId}`);
      const alpha = onlineProjects.data.items.find((p) => p.repoPath.endsWith('alpha-repo'));
      expect(alpha).toBeDefined();

      // Pair and bring a second host online so remote repo path validation succeeds on host #2.
      const secondPairCode = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
        method: 'POST',
        body: { labelHint: 'SECOND-ONLINE-HOST' },
      });
      const pairedSecond = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: secondPairCode.data.code,
          name: 'SECOND-ONLINE-HOST',
          os: 'windows',
          arch: 'amd64',
          version: '0.4.0',
          defaultCloneRoot: 'E:/githome',
        },
      });
      const secondHostId = pairedSecond.data.hostId;
      const wsUrl = server.url.replace(/^http/, 'ws') + '/ws/host';
      const secondWs = new WebSocket(wsUrl, {
        headers: { authorization: `Bearer ${pairedSecond.data.deviceToken}` },
      });
      try {
        await new Promise<void>((resolve, reject) => {
          secondWs.on('open', () => {
            secondWs.send(
              JSON.stringify(
                createWSFrame('host.hello', {
                  name: 'SECOND-ONLINE-HOST',
                  os: 'windows',
                  arch: 'amd64',
                  version: '0.4.0',
                  lastSeq: 0,
                  defaultCloneRoot: 'E:/githome',
                  clis: [],
                }),
              ),
            );
            resolve();
          });
          secondWs.on('error', reject);
        });
        secondWs.on('message', (raw) => {
          const frame = JSON.parse(raw.toString()) as WSFrame;
          if (frame.type === 'external.scan') {
            secondWs.send(JSON.stringify(createWSFrame('external.report', { items: [] }, { id: frame.id })));
          } else if (frame.type === 'git.worktree.files') {
            secondWs.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: [{ path: 'README.md', isDir: false, size: 12 }] },
                  { id: frame.id },
                ),
              ),
            );
          }
        });
        await waitFor(async () => {
          const hostsRes = await apiJson<{ items: Array<{ id: string; online: boolean }> }>('/api/hosts');
          return hostsRes.data.items.find((h) => h.id === secondHostId && h.online) ?? null;
        });

        // The same canonical repo path registered on a different host must create an
        // independent project row instead of reusing the first host's project.
        const crossHostCreate = await apiJson<{
          id: string;
          hostId: string;
          repoPath: string;
        }>('/api/projects', {
          method: 'POST',
          body: {
            hostId: secondHostId,
            name: 'alpha-repo',
            repoPath: 'E:/githome/alpha-repo',
          },
        });
        expect(crossHostCreate.status).toBe(201);
        expect(crossHostCreate.data.id).not.toBe(alpha!.id);
        expect(crossHostCreate.data.hostId).toBe(secondHostId);

        // Re-registering the path on the same second host returns 409 conflict pointing to host #2's project.
        const sameHostAgain = await apiJson<{ existingProjectId?: string; error?: string }>(
          '/api/projects',
          {
            method: 'POST',
            body: {
              hostId: secondHostId,
              name: 'alpha-repo-duplicate',
              repoPath: 'E:/githome/alpha-repo/',
            },
          },
        );
        expect(sameHostAgain.status).toBe(409);
        expect(sameHostAgain.data.existingProjectId).toBe(crossHostCreate.data.id);

        const secondHostProjects = await apiJson<{ items: Array<{ id: string; hostId: string }> }>(
          `/api/projects?hostId=${secondHostId}`,
        );
        expect(secondHostProjects.data.items.map((p) => p.id)).toEqual([crossHostCreate.data.id]);
        const onlineAgain = await apiJson<{ items: Array<{ id: string; hostId: string }> }>(
          `/api/projects?hostId=${hostId}`,
        );
        expect(onlineAgain.data.items.some((p) => p.id === crossHostCreate.data.id)).toBe(false);
        expect(onlineAgain.data.items.find((p) => p.id === alpha!.id)?.hostId).toBe(hostId);
      } finally {
        secondWs.close();
      }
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
