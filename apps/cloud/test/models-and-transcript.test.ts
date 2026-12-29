import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { externalSessions } from '../src/db/schema.js';
import {
  isEmptyAntigravityProbeSession,
  mergeExternalContextMeta,
  parseExternalTranscript,
  TRANSCRIPT_PARSER_VERSION,
} from '../src/external/routes.js';
import {
  parseCodexConfigTomlDefaults,
  parseCodexModelsCacheText,
} from '../src/models/routes.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';
import { writeCrossPlatformCliWrapper } from './fixtures/mock-wrapper.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

function extractCookie(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const m = setCookieHeader.match(new RegExp(`${name}=([^;]+)`));
  return m ? `${name}=${m[1]}` : null;
}

async function waitFor<T>(
  fn: () => Promise<T | null | false | undefined>,
  timeoutMs = 15_000,
  intervalMs = 120,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fn();
    if (res) return res;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

describe('3-Layer Canonical Transcript Normalizer & Live Model Catalogs', () => {
  it('strips Codex multi-block bootstrap noise, preserves real user turns, pairs tool calls, and extracts contextMeta', () => {
    const codexRollout = [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: 'thr_real', cwd: 'C:\\Users\\KSG\\.codex\\worktrees\\be55\\tuilan-demo' },
      }),
      JSON.stringify({
        type: 'turn_context',
        payload: { model: 'gpt-6.2-sol', effort: 'xhigh', cwd: 'C:\\Users\\KSG\\.codex\\worktrees\\be55\\tuilan-demo' },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: 'You are Codex, an agent based on GPT-6. # Personality...' }],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: '<app-context># Codex desktop context</app-context>' }],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [
            { type: 'input_text', text: '<multi_agent_role>You are /root</multi_agent_role>' },
            { type: 'input_text', text: '<multi_agent_mode>No delegation</multi_agent_mode>' },
          ],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: '<codex_internal_context source="user_goal">User set the goal: ...</codex_internal_context>' },
          ],
        },
      }),
      // Multi-part user message: AGENTS.md + environment_context + REAL user prompt in block #3
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-08T03:00:00Z',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: '# AGENTS.md instructions for C:\\Users\\KSG\\repo\n<INSTRUCTIONS>rules</INSTRUCTIONS>' },
            { type: 'input_text', text: '<environment_context>\n  <cwd>E:\\githome\\tuilan-demo</cwd>\n  <shell>powershell</shell>\n</environment_context>' },
            { type: 'input_text', text: '<codex_apps_client_time_context><timezone>Asia/Shanghai</timezone></codex_apps_client_time_context>' },
            { type: 'input_text', text: '真实用户验收指令：请核对 R3 快照与测试报告' },
          ],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-08T03:00:02Z',
        payload: {
          type: 'function_call',
          call_id: 'call_git_1',
          name: 'exec_command',
          arguments: JSON.stringify({ cmd: 'git status --short' }),
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-08T03:00:03Z',
        payload: {
          type: 'function_call_output',
          call_id: 'call_git_1',
          output: 'M README.md\n',
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-08T03:00:05Z',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [
            {
              type: 'output_text',
              text: '已完成 R3 独立快照核对。\n<oai-mem-citation><citation_entries>x</citation_entries></oai-mem-citation>',
            },
          ],
        },
      }),
    ].join('\n');

    const parsed = parseExternalTranscript('codex', codexRollout);
    expect(parsed.messages.filter((m) => m.role === 'system')).toHaveLength(0);
    expect(parsed.messages).toHaveLength(3);
    expect(parsed.messages[0]).toMatchObject({
      role: 'user',
      text: '真实用户验收指令：请核对 R3 快照与测试报告',
    });
    expect(parsed.messages[1].role).toBe('tool');
    expect(parsed.messages[1].toolMeta).toMatchObject({
      toolName: 'exec_command',
      category: 'command',
      command: 'git status --short',
      outputPreview: 'M README.md',
    });
    expect(parsed.messages[2].role).toBe('assistant');
    expect(parsed.messages[2].text).toBe('已完成 R3 独立快照核对。');
    expect(parsed.messages[2].text).not.toContain('<oai-mem-citation>');
    expect(parsed.contextMeta).toMatchObject({
      hasAgentsMd: true,
      shell: 'powershell',
      detectedModel: 'gpt-6.2-sol',
      detectedEffort: 'xhigh',
    });
  });

  it('strips Claude isMeta/sidechain/system-reminder and Droid llm_only/coding_guidelines noise', () => {
    const claudeJsonl = [
      JSON.stringify({ type: 'user', isMeta: true, message: { role: 'user', content: '<local-command-caveat>hidden</local-command-caveat>' } }),
      JSON.stringify({ type: 'user', isSidechain: true, message: { role: 'user', content: 'subagent internal prompt' } }),
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: '<system-reminder>Loaded CLAUDE.md instructions</system-reminder>' },
            { type: 'text', text: '修复顶部导航栏模型刷新按钮' },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'text', text: '已接入实时模型目录。' }] },
      }),
    ].join('\n');

    const cl = parseExternalTranscript('claude', claudeJsonl);
    expect(cl.messages).toHaveLength(2);
    expect(cl.messages[0].text).toBe('修复顶部导航栏模型刷新按钮');
    expect(cl.messages[1].text).toBe('已接入实时模型目录。');
    expect(cl.contextMeta.hasClaudeMd).toBe(true);
    expect(cl.contextMeta.detectedModel).toBe('claude-sonnet-5');

    const droidJsonl = [
      JSON.stringify({ type: 'session_start', title: '微信小程序样式设计', cwd: 'E:\\githome\\demo' }),
      JSON.stringify({
        type: 'message',
        message: { role: 'user', visibility: 'llm_only', content: [{ type: 'text', text: '<coding_guidelines>secret</coding_guidelines>' }] },
      }),
      JSON.stringify({
        type: 'message',
        message: {
          role: 'user',
          visibility: 'both',
          content: [
            { type: 'text', text: '<system-reminder>ignore me</system-reminder>' },
            { type: 'text', text: '请给出卡片圆角与配色方案' },
          ],
        },
      }),
      JSON.stringify({
        type: 'message',
        message: { role: 'assistant', visibility: 'both', content: [{ type: 'text', text: '建议使用 12px 圆角。' }] },
      }),
    ].join('\n');

    const dr = parseExternalTranscript('droid', droidJsonl);
    expect(dr.messages).toHaveLength(2);
    expect(dr.messages[0].text).toBe('请给出卡片圆角与配色方案');
    expect(dr.messages[1].text).toBe('建议使用 12px 圆角。');
  });

  it('unwraps Codex <codex_delegation>, extracts Codex JS exec commands, and strips Droid untrusted-folder notices (v3)', () => {
    const codexSubagentJsonl = [
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          output:
            '<codex_delegation>\n  <source_thread_id>01a253e4-f9b1-74e0-9a7a-f9fcce4b00ce</source_thread_id>\n  <input>这是推栏全量召回第40项的原生实施任务，请检查 worktree 并创建独立分支。</input>\n</codex_delegation>',
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          name: 'exec',
          call_id: 'call_js_1',
          input: 'await codex.tools.exec_command({ cmd: "git switch -c codex/tuilan-40" });',
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'call_js_1',
          output:
            'Script completed\nWall time 1.2 seconds\nOutput:\n\n{"content":[{"type":"text","text":"Running summary updated."}],"isError":false}\n{"chunk_id":"76f1bc","output":"Switched to a new branch \'codex/tuilan-40\'\\r\\n"}',
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: 'Skipped AGENTS.md and skills from an untrusted folder: E:\\githome\\tuilan-demo. Reading and editing its files still works.',
            },
          ],
        },
      }),
    ].join('\n');

    const parsed = parseExternalTranscript('codex', codexSubagentJsonl);
    expect(parsed.messages).toHaveLength(2);
    expect(parsed.messages[0].role).toBe('user');
    expect(parsed.messages[0].text).toContain('主控委托任务');
    expect(parsed.messages[0].text).toContain('01a253e4');
    expect(parsed.messages[0].text).toContain('推栏全量召回第40项');
    expect(parsed.messages[1].role).toBe('tool');
    expect(parsed.messages[1].toolMeta?.summary).toBe('git switch -c codex/tuilan-40');
    expect(parsed.messages[1].toolMeta?.outputPreview).toContain("Switched to a new branch 'codex/tuilan-40'");
    expect(parsed.messages[1].toolMeta?.outputPreview).not.toContain('Running summary updated.');
  });

  it('parses authoritative Codex item_completed trace (running summary phase, wait_threads, PowerShell commands) and skips V8 exec/wait carriers (v4)', () => {
    const codexAppJsonl = [
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-09T10:00:00Z',
        payload: {
          type: 'item_completed',
          item: {
            type: 'AgentMessage',
            id: 'msg_1',
            content: [{ type: 'Text', text: '可以。第 47 项现有工作继续推进。' }],
          },
        },
      }),
      // V8 JS exec carrier + wait continuations that should be skipped when item_completed is present
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-09T10:00:02Z',
        payload: {
          type: 'custom_tool_call',
          call_id: 'call_v8_1',
          name: 'exec',
          input: 'await tools.mcp__codex_app__update_running_summary({labels:["给出可落地的提速方案","给出可落地的提速方案"]}); await tools.mcp__codex_app__wait_threads({targets:[]});',
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-09T10:00:03Z',
        payload: {
          type: 'item_completed',
          item: {
            type: 'McpToolCall',
            id: 'exec-summary-1',
            server: 'codex_app',
            tool: 'update_running_summary',
            arguments: { labels: ['给出可落地的提速方案', '给出可落地的提速方案'] },
            status: 'completed',
          },
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-09T10:00:04Z',
        payload: {
          type: 'function_call',
          call_id: 'call_wait_1',
          name: 'wait',
          arguments: '{"cell_id":"1014","yield_time_ms":55000}',
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-09T10:00:05Z',
        payload: {
          type: 'function_call_output',
          call_id: 'call_wait_1',
          output: 'Script yielded after 55s',
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-09T10:00:06Z',
        payload: {
          type: 'item_completed',
          item: {
            type: 'McpToolCall',
            id: 'exec-wt-1',
            server: 'codex_app',
            tool: 'wait_threads',
            arguments: { targets: [{ threadId: 't1', hostId: 'local' }], timeoutMs: 55000 },
            status: 'completed',
            result: { content: [{ type: 'text', text: '{"timedOut":true}' }], isError: false },
          },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-09T10:00:08Z',
        payload: {
          type: 'item_completed',
          item: {
            type: 'CommandExecution',
            id: 'exec-cmd-1',
            command: [
              'powershell.exe',
              '-NoProfile',
              '-Command',
              "$p='C:/Users/KSG/.codex/recall-materials/tuilan-app-full-recall-20261127/47-clubs-esports-teams'; Get-ChildItem $p",
            ],
            aggregated_output: 'report.md',
            exit_code: 0,
            status: 'completed',
          },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-09T10:00:10Z',
        payload: {
          type: 'item_completed',
          item: {
            type: 'CommandExecution',
            id: 'exec-cmd-2',
            command: [
              'powershell.exe',
              '-Command',
              "$ErrorActionPreference='Stop'\n$r='C:/Users/KSG/.codex/recall-materials/tuilan-app-full-recall-20261127'",
            ],
            aggregated_output: '',
            exit_code: 0,
            status: 'completed',
          },
        },
      }),
    ].join('\n');

    const parsed = parseExternalTranscript('codex', codexAppJsonl);
    expect(parsed.messages).toHaveLength(5);
    expect(parsed.messages[0]).toMatchObject({ role: 'assistant', text: '可以。第 47 项现有工作继续推进。' });
    expect(parsed.messages[1].toolMeta).toMatchObject({
      toolName: 'update_running_summary',
      category: 'phase',
      summary: '给出可落地的提速方案',
    });
    expect(parsed.messages[2].toolMeta).toMatchObject({
      category: 'wait',
      summary: '已等待聊天',
    });
    expect(parsed.messages[2].toolMeta?.outputPreview).toBeUndefined();
    expect(parsed.messages[3].toolMeta).toMatchObject({
      category: 'command',
      summary: "$p='C:/Users/KSG/.codex/recall-materials/tuilan-app-full-recall-20261127/47-clubs-esports-teams'; Get-ChildItem $p",
    });
    expect(parsed.messages[4].toolMeta).toMatchObject({
      category: 'command',
      summary: "$ErrorActionPreference='Stop' $r='C:/Users/KSG/.codex/recall-materials/tuilan-app-full-recall-20261127'",
    });
  });

  it('extracts full PowerShell commands with inner single quotes and humanizes wait/wait_threads in response_item-only fallback', () => {
    const fallbackJsonl = [
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'reasoning',
          id: 'rs_1',
          summary: [{ type: 'summary_text', text: '**给出可落地的提速方案**' }],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          call_id: 'call_wt',
          name: 'exec',
          input: 'await tools.mcp__codex_app__wait_threads({ targets: [] });',
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'function_call',
          call_id: 'call_w1',
          name: 'wait',
          arguments: '{"cell_id":"1014","yield_time_ms":55000}',
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          call_id: 'call_ps',
          name: 'exec',
          input: `await tools.exec_command({ cmd: "$p='C:/Users/KSG/.codex/recall-materials/47-clubs'; Get-ChildItem $p" });`,
        },
      }),
    ].join('\n');

    const parsed = parseExternalTranscript('codex', fallbackJsonl);
    expect(parsed.messages).toHaveLength(4);
    expect(parsed.messages[0].toolMeta).toMatchObject({
      category: 'phase_fallback',
      summary: '给出可落地的提速方案',
    });
    expect(parsed.messages[1].toolMeta).toMatchObject({
      category: 'wait',
      summary: '已等待聊天',
    });
    expect(parsed.messages[2].toolMeta).toMatchObject({
      category: 'wait',
      summary: '已等待聊天',
    });
    expect(parsed.messages[3].toolMeta).toMatchObject({
      category: 'command',
      summary: "$p='C:/Users/KSG/.codex/recall-materials/47-clubs'; Get-ChildItem $p",
    });
  });

  it('parses truncated Codex models_cache.json and config.toml defaults without custom:* models', () => {
    const toml = `
# Codex user defaults
model = "gpt-6.2-sol"
model_reasoning_effort = "xhigh"

[profiles.fast]
model = "gpt-5.6-luna"
`;
    expect(parseCodexConfigTomlDefaults(toml)).toEqual({
      model: 'gpt-6.2-sol',
      effort: 'xhigh',
    });

    const truncatedCache =
      '{"fetched_at":"2026-12-08","models":[' +
      '{"slug":"gpt-6.2-sol","display_name":"GPT-6.2 Sol","visibility":"list","default_reasoning_level":"high","supported_reasoning_levels":[{"effort":"low"},{"effort":"high"},{"effort":"xhigh"}],"input_modalities":["text","image"]},' +
      '{"slug":"hidden-model","visibility":"hide"},' +
      '{"slug":"custom:private","visibility":"list"},' +
      '{"slug":"gpt-6.2-astra","display_name":"GPT-6.2 Astra","visibility":"list","default_reasoning_level":"medium","supported_reasoning_levels":["low","medium","high"]},' +
      '{"slug":"truncated-tail","display_na';

    const models = parseCodexModelsCacheText(truncatedCache, 'gpt-6.2-sol', 'xhigh');
    expect(models.map((m) => m.id)).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra']);
    expect(models[0]).toMatchObject({
      id: 'gpt-6.2-sol',
      isDefault: true,
      defaultEffort: 'xhigh',
      supportsImageInput: true,
      efforts: ['low', 'high', 'xhigh'],
    });
  });

  describe('Live Cloud + Real cc-host v0.2.0 (mock-clis) & Legacy v0.1.0 Fallback', () => {
    let server: RunningCloudServer;
    let sessionCookie = '';
    let csrfToken = '';
    let hostProc: ChildProcess | null = null;
    let legacyWs: WebSocket | null = null;
    let tmpDir = '';

    async function apiJson<T>(
      urlPath: string,
      opts: { method?: string; body?: unknown } = {},
    ): Promise<{ status: number; data: T }> {
      const headers: Record<string, string> = {};
      if (sessionCookie) headers.cookie = sessionCookie;
      if (csrfToken && opts.method && !['GET', 'HEAD'].includes(opts.method)) {
        headers['x-csrf-token'] = csrfToken;
      }
      if (opts.body !== undefined) headers['content-type'] = 'application/json';
      const res = await fetch(`${server.url}${urlPath}`, {
        method: opts.method ?? 'GET',
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      const data = (await res.json().catch(() => null)) as T;
      return { status: res.status, data };
    }

    beforeAll(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-models-e2e-'));
      server = await startCloudServer({
        port: 0,
        databaseUrl: 'pglite://memory',
        bootstrapToken: 'models-test-token',
        sessionSecret: 'models-test-secret-0123456789abcdef',
      });

      const startRes = await apiJson<{ userId: string; totpSecret: string }>(
        '/api/auth/bootstrap/start',
        { method: 'POST', body: { bootstrapToken: 'models-test-token', username: 'owner' } },
      );
      const completeRes = await fetch(`${server.url}/api/auth/bootstrap/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          bootstrapToken: 'models-test-token',
          userId: startRes.data.userId,
          username: 'owner',
          displayName: 'Owner',
          totpSecret: startRes.data.totpSecret,
          totpCode: generateTotpCode(startRes.data.totpSecret),
        }),
      });
      sessionCookie = extractCookie(completeRes.headers.get('set-cookie'), 'cc_session') ?? '';
      const completeJson = (await completeRes.json()) as { csrfToken: string };
      csrfToken = completeJson.csrfToken;
    }, 30_000);

    afterAll(async () => {
      if (hostProc) {
        hostProc.kill('SIGTERM');
        await new Promise((r) => setTimeout(r, 300));
      }
      if (legacyWs) {
        legacyWs.close();
        legacyWs = null;
      }
      if (server) await server.close();
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('discovers real live models from cc-host v0.2.0 via models.report / models.poll and filters custom:*', async () => {
      const mockCliScript = path.resolve(__dirname, 'fixtures/mock-clis.mjs');
      const binDir = path.join(tmpDir, 'mock-bins');
      fs.mkdirSync(binDir, { recursive: true });
      const cliBins: Record<string, string> = {};
      for (const name of ['codex', 'claude', 'droid', 'agy']) {
        cliBins[name] = writeCrossPlatformCliWrapper(binDir, name, mockCliScript, [name]);
      }

      // Build cc-host binary into tmpDir
      const hostBin = path.join(tmpDir, process.platform === 'win32' ? 'cc-host.exe' : 'cc-host');
      await new Promise<void>((resolve, reject) => {
        const build = spawn('go', ['build', '-o', hostBin, './cmd/cc-host'], {
          cwd: path.join(repoRoot, 'host'),
          stdio: 'pipe',
        });
        let stderr = '';
        build.stderr?.on('data', (d) => (stderr += d.toString()));
        build.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`go build failed: ${stderr}`))));
      });

      const pc = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
        method: 'POST',
        body: { labelHint: 'v02-Mock-Host' },
      });
      const cfgPath = path.join(tmpDir, 'host.json');
      await new Promise<void>((resolve, reject) => {
        const pair = spawn(
          hostBin,
          ['pair', '--cloud', server.url, '--code', pc.data.code, '--name', 'v02-Mock-Host', '--config', cfgPath],
          { stdio: 'pipe' },
        );
        pair.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`pair exit ${code}`))));
      });

      hostProc = spawn(hostBin, ['run', '--config', cfgPath], {
        env: {
          ...process.env,
          CC_BIN_CODEX: cliBins.codex!,
          CC_BIN_CLAUDE: cliBins.claude!,
          CC_BIN_DROID: cliBins.droid!,
          CC_BIN_AGY: cliBins.agy!,
          CC_SCAN_HOME: tmpDir,
          CC_HOST_NO_SERVICE_CONTROL: '1',
        },
        stdio: 'pipe',
      });

      const hostMainSrc = fs.readFileSync(path.join(repoRoot, 'host/cmd/cc-host/main.go'), 'utf8');
      const expectedHostVersion = hostMainSrc.match(/const HostVersion = "([^"]+)"/)?.[1];
      expect(expectedHostVersion).toMatch(/^\d+\.\d+\.\d+$/);

      const hostRow = await waitFor(async () => {
        const res = await apiJson<{ items: Array<{ id: string; name: string; version: string; online: boolean; capabilities?: string[] }> }>('/api/hosts');
        return res.data.items.find(
          (h) =>
            h.name === 'v02-Mock-Host' &&
            h.online &&
            Array.isArray(h.capabilities) &&
            h.capabilities.length > 0,
        );
      }, 12_000);
      expect(hostRow.version).toBe(expectedHostVersion);
      expect(hostRow.capabilities).toContain('models.catalog');
      expect(hostRow.capabilities).toContain('host.stop');
      expect(hostRow.capabilities).toContain('capabilities.inspect');
      expect(hostRow.capabilities).toContain('git.workspace.snapshot');
      expect(hostRow.capabilities).toContain('channels.custom');
      expect(hostRow.capabilities).toContain('channels.bridge');
      expect(hostRow.capabilities).toContain('channels.probe');
      expect(hostRow.capabilities).toContain('external.read');
      expect(hostRow.capabilities).toContain('external.read_range');
      expect(hostRow.capabilities).toContain('git.branches');
      expect(hostRow.capabilities).toContain('tool.structured');
      expect(hostRow.capabilities).toContain('command.output.stream');
      expect(hostRow.capabilities).toContain('harness.capabilities');

      // Wait for automatic live models.report or explicit refresh
      const refreshed = await apiJson<{
        ok: boolean;
        items: Array<{ harness: string; installed: boolean; source: string; models: Array<{ id: string }> }>;
      }>('/api/models/refresh', { method: 'POST', body: { hostId: hostRow.id } });
      expect(refreshed.status).toBe(200);

      const byHarness = new Map(refreshed.data.items.map((x) => [x.harness, x]));
      expect(byHarness.get('codex')?.models.map((m) => m.id)).toContain('gpt-6.2-sol');
      expect(byHarness.get('droid')?.models.map((m) => m.id)).toContain('claude-opus-5-5');
      expect(byHarness.get('droid')?.models.map((m) => m.id)).not.toContain('custom:my-private-endpoint');
      expect(byHarness.get('antigravity')?.models.map((m) => m.id)).toEqual(
        expect.arrayContaining(['gemini-4-carbon-high', 'gemini-4-neon-xhigh', 'claude-opus-5-5-high']),
      );
      expect(byHarness.get('claude')?.models.map((m) => m.id)).toContain('opus');

      // Verify explicit POST /api/hosts/:id/stop shuts down cc-host cleanly without revoking token
      const stopRes = await apiJson<{ ok: boolean; stoppedAt: string; rpcAcked: boolean }>(
        `/api/hosts/${hostRow.id}/stop`,
        { method: 'POST', body: {} },
      );
      expect(stopRes.status).toBe(200);
      expect(stopRes.data.ok).toBe(true);
      expect(stopRes.data.rpcAcked).toBe(true);
      expect(stopRes.data.stoppedAt).toBeTruthy();

      const hostsAfterStop = await apiJson<{
        items: Array<{ id: string; online: boolean; stoppedAt: string | null; revokedAt: string | null }>;
      }>('/api/hosts');
      const stoppedHost = hostsAfterStop.data.items.find((h) => h.id === hostRow.id);
      expect(stoppedHost?.online).toBe(false);
      expect(stoppedHost?.stoppedAt).toBeTruthy();
      expect(stoppedHost?.revokedAt).toBeNull();
    }, 35_000);

    it('invalidates stale v1 external_sessions cache and cleans legacy system prompts + Droid .settings sidecars', async () => {
      const pc = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
        method: 'POST',
        body: { labelHint: 'Legacy-Win-Host' },
      });
      const pairRes = await fetch(`${server.url}/api/hosts/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          code: pc.data.code,
          name: 'Legacy-Win-Host',
          os: 'windows',
          arch: 'amd64',
          version: '0.1.0',
          cloneRoot: 'E:\\githome',
          clis: [
            { kind: 'codex', installed: true, credentialDir: 'C:\\Users\\KSG\\.codex', credentialPresent: true },
            { kind: 'antigravity', installed: false, credentialDir: 'C:\\Users\\KSG\\.gemini' },
          ],
        }),
      });
      const paired = (await pairRes.json()) as { hostId: string; deviceToken: string };

      // Pre-seed a stale v1 cached external session full of noisy system prompts + a bogus Droid .settings row
      await server.dbHandle.db.insert(externalSessions).values([
        {
          id: 'ext_stale_v1',
          hostId: paired.hostId,
          harness: 'codex',
          externalId: '019a-stale',
          title: 'R3 验收',
          cwd: 'E:\\githome\\demo',
          updatedAtExt: new Date(),
          activeWriting: false,
          summaryJson: {
            transcriptRelPath: '2026/12/08/rollout-019a-stale.jsonl',
            lastMessages: [
              { role: 'system', text: 'You are Codex, an agent based on GPT-6...' },
              { role: 'system', text: '<app-context>desktop</app-context>' },
            ],
          },
        },
        {
          id: 'ext_bogus_settings',
          hostId: paired.hostId,
          harness: 'droid',
          externalId: 'b33eb39f-1111.settings',
          title: 'Droid Session b33eb39f',
          cwd: null,
          updatedAtExt: new Date(),
          activeWriting: false,
          summaryJson: {},
        },
      ]);

      // Connect legacy 0.1.0 mock host that only knows git.worktree.read_file
      legacyWs = new WebSocket(`${server.wsUrl}/ws/host`, {
        headers: { Authorization: `Bearer ${paired.deviceToken}`, 'X-Host-ID': paired.hostId },
      });
      await new Promise<void>((resolve, reject) => {
        legacyWs!.once('open', () => resolve());
        legacyWs!.once('error', reject);
      });
      legacyWs.on('message', (raw) => {
        const frame = JSON.parse(raw.toString()) as WSFrame;
        if (frame.type === 'git.worktree.read_file') {
          const cmd = (frame.payload ?? {}) as { worktreePath: string; relPath: string };
          if (cmd.relPath === 'config.toml') {
            legacyWs!.send(JSON.stringify(createWSFrame('git.response', { ok: true, data: { content: 'model = "gpt-6.2-sol"\nmodel_reasoning_effort = "xhigh"\n' } }, { id: frame.id })));
            return;
          }
          if (cmd.relPath === 'models_cache.json') {
            legacyWs!.send(JSON.stringify(createWSFrame('git.response', { ok: true, data: { content: JSON.stringify({ models: [{ slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', visibility: 'list', supported_reasoning_levels: ['high', 'xhigh'], default_reasoning_level: 'xhigh' }] }) } }, { id: frame.id })));
            return;
          }
          if (cmd.relPath.includes('019a-stale')) {
            const rollout = [
              JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are Codex, an agent based on GPT-6...' }] } }),
              JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions\n<INSTRUCTIONS>x</INSTRUCTIONS>' }, { type: 'input_text', text: '请复查 R3 测试结果' }] } }),
              JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'R3 核查通过。' }] } }),
            ].join('\n');
            legacyWs!.send(JSON.stringify(createWSFrame('git.response', { ok: true, data: { content: rollout } }, { id: frame.id })));
            return;
          }
          legacyWs!.send(JSON.stringify(createWSFrame('git.response', { ok: false, error: 'not found' }, { id: frame.id })));
        } else if (frame.type === 'external.scan') {
          legacyWs!.send(JSON.stringify(createWSFrame('external.report', { items: [] }, { id: frame.id })));
        } else if (frame.type === 'git.worktree.files') {
          legacyWs!.send(JSON.stringify(createWSFrame('git.response', { ok: true, data: [] }, { id: frame.id })));
        }
      });

      legacyWs.send(
        JSON.stringify(
          createWSFrame('host.hello', {
            hostId: paired.hostId,
            name: 'Legacy-Win-Host',
            os: 'windows',
            arch: 'amd64',
            version: '0.1.0',
            defaultCloneRoot: 'E:\\githome',
            lastSeq: 0,
            clis: [
              { kind: 'codex', installed: true, credentialDir: 'C:\\Users\\KSG\\.codex', credentialPresent: true },
              { kind: 'antigravity', installed: false, credentialDir: 'C:\\Users\\KSG\\.gemini' },
            ],
          }),
        ),
      );

      // Verify legacy 0.1.0 host still populates real Codex models & marks antigravity not_installed
      const modelsRes = await waitFor(async () => {
        const res = await apiJson<{ items: Array<{ harness: string; installed: boolean; models: Array<{ id: string }> }> }>(`/api/models?hostId=${paired.hostId}`);
        return res.data.items.length >= 2 ? res.data.items : null;
      }, 10_000);
      expect(modelsRes.find((c) => c.harness === 'codex')?.models.map((m) => m.id)).toContain('gpt-6.2-sol');
      expect(modelsRes.find((c) => c.harness === 'antigravity')?.installed).toBe(false);

      // Verify stale v1 preview is automatically re-parsed cleanly and bogus Droid .settings is hidden
      const listRes = await apiJson<{ items: Array<{ id: string }> }>('/api/external-sessions');
      expect(listRes.data.items.some((x) => x.id === 'ext_bogus_settings')).toBe(false);

      const previewRes = await apiJson<{
        messages: Array<{ role: string; text: string }>;
        contextMeta?: { hasAgentsMd?: boolean };
      }>('/api/external-sessions/ext_stale_v1/preview');
      expect(previewRes.status).toBe(200);
      expect(previewRes.data.messages.filter((m) => m.role === 'system')).toHaveLength(0);
      expect(previewRes.data.messages).toHaveLength(2);
      expect(previewRes.data.messages[0]).toMatchObject({ role: 'user', text: '请复查 R3 测试结果' });
      expect(previewRes.data.messages[1]).toMatchObject({ role: 'assistant', text: 'R3 核查通过。' });
      expect(previewRes.data.contextMeta?.hasAgentsMd).toBe(true);
      expect(TRANSCRIPT_PARSER_VERSION).toBe(9);
    }, 20_000);

    it('detects empty 0-step Antigravity SQLite probe sessions without false positives on real chats', () => {
      // Empty 416 KB probe created by legacy ACP session/new -> detected
      expect(
        isEmptyAntigravityProbeSession(
          'antigravity',
          'Antigravity Conversation e50a7f6b',
          null,
          0,
          false,
          425984,
        ),
      ).toBe(true);
      expect(
        isEmptyAntigravityProbeSession('antigravity', '(untitled)', '', 0, false, 393216),
      ).toBe(true);
      // Real titled, active, larger DB, cwd-bound, or non-empty message sessions -> kept
      expect(
        isEmptyAntigravityProbeSession('antigravity', 'Fix Windows installer', null, 0, false, 425984),
      ).toBe(false);
      expect(
        isEmptyAntigravityProbeSession('antigravity', 'Antigravity Conversation e50a7f6b', null, 0, true, 425984),
      ).toBe(false);
      expect(
        isEmptyAntigravityProbeSession('antigravity', 'Antigravity Conversation 68a8da19', null, 0, false, 589824),
      ).toBe(false);
      expect(
        isEmptyAntigravityProbeSession('antigravity', 'Antigravity Conversation e50a7f6b', '/repo/a', 0, false, 425984),
      ).toBe(false);
      expect(
        isEmptyAntigravityProbeSession('antigravity', 'Antigravity Conversation e50a7f6b', null, 2, false, 425984),
      ).toBe(false);
    });

    it('preserves detectedEffort across empty tail refreshes, parses collaboration_mode effort, and propagates configured Codex xhigh', () => {
      // 1. collaboration_mode.settings.reasoning_effort fallback when top-level effort is omitted
      const collabLine = JSON.stringify({
        type: 'turn_context',
        payload: {
          cwd: '/repo/demo',
          collaboration_mode: {
            mode: 'default',
            settings: { model: 'gpt-6.1-sol', reasoning_effort: 'xhigh' },
          },
        },
      });
      const parsed = parseExternalTranscript('codex', `${collabLine}\n`);
      expect(parsed.contextMeta.detectedModel).toBe('gpt-6.1-sol');
      expect(parsed.contextMeta.detectedEffort).toBe('xhigh');

      // 2. mergeExternalContextMeta never wipes previously detected xhigh when a newer tail chunk lacks turn_context
      const preserved = mergeExternalContextMeta(
        { detectedModel: 'gpt-6.1-sol', detectedEffort: 'xhigh', shell: 'powershell' },
        {},
      );
      expect(preserved).toEqual({
        detectedModel: 'gpt-6.1-sol',
        detectedEffort: 'xhigh',
        shell: 'powershell',
      });
      // Newer explicit effort overrides previous value cleanly
      const updated = mergeExternalContextMeta(preserved, { detectedEffort: 'ultra' });
      expect(updated.detectedEffort).toBe('ultra');
      expect(updated.detectedModel).toBe('gpt-6.1-sol');

      // 3. parseCodexModelsCacheText propagates configured xhigh across supported Codex models instead of upstream "low"
      const cache = JSON.stringify({
        models: [
          {
            slug: 'gpt-6.1-sol',
            display_name: 'GPT-6.1-Sol',
            default_reasoning_level: 'low',
            supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh'],
          },
          {
            slug: 'gpt-6.2-sol',
            display_name: 'GPT-6.2-Sol',
            default_reasoning_level: 'low',
            supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh'],
          },
        ],
      });
      const models = parseCodexModelsCacheText(cache, 'gpt-6.2-sol', 'xhigh');
      expect(models.find((m) => m.id === 'gpt-6.2-sol')?.defaultEffort).toBe('xhigh');
      expect(models.find((m) => m.id === 'gpt-6.1-sol')?.defaultEffort).toBe('xhigh');
    });
  });
});
