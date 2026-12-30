import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';
import {
  AUTHORITATIVE_LEARN_SKILL_SOURCE,
  buildAuthoritativeLearnSkillPrompt,
  extractLearnSkillInvocation,
} from '../src/skills/learnSkill.js';
import {
  ensureValidSkillDocument,
  hasValidSkillFrontmatter,
  isFileNotFoundError,
  isFullAgentsMdDocument,
  isPointerStubLearningContent,
  LEARNED_INVARIANTS_HEADING,
  mergeLearningFragmentIntoAgentsMd,
  mergeLearningIntoSkillMd,
  unescapeSingleLineMarkdown,
} from '../src/learning/agentsMdMerge.js';
import {
  RESIDENT_DEFAULT_CRON,
  RESIDENT_EVOLUTION_TITLE,
  RESIDENT_GLOBAL_SCAN_NAME,
} from '../src/learning/service.js';
import { deriveDiffTargetedTestCommands } from '../src/learning/projectOptimizer.js';

function extractCookie(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const parts = setCookieHeader.split(/,\s*(?=[^;]+=)/);
  for (const part of parts) {
    const first = part.split(';')[0]?.trim();
    if (first?.startsWith(`${name}=`)) return first;
  }
  return null;
}

describe('Internalized /learn Skill, Resident Feedback Session & Periodic Global Self-Optimization', () => {
  it('derives cross-platform Gate-4 diff-targeted test commands for CC-AGENT repos including Windows paths', () => {
    const ccWinProj = { name: 'cc-agent', repoPath: 'E:\\githome\\cc-agent' };
    const cmds = deriveDiffTargetedTestCommands(
      ccWinProj,
      [
        'apps\\cloud\\src\\learning\\projectOptimizer.ts',
        'apps\\cloud\\test\\learn-and-resident-evolution.test.ts',
        'apps\\web\\src\\lib\\useModalFocus.ts',
        'apps\\web\\src\\features\\workbench\\WebMobilePwaBoundaries.test.tsx',
        'host\\internal\\gitops\\worktree.go',
        'packages\\protocol\\schemas\\protocol.schema.json',
      ],
      ['pnpm protocol:check', 'pnpm typecheck'],
    );
    expect(cmds).toEqual([
      'pnpm --filter @cc-agent/protocol run test',
      'pnpm --filter @cc-agent/web exec vitest run src/features/workbench/WebMobilePwaBoundaries.test.tsx',
      'pnpm --filter @cc-agent/cloud exec vitest run test/learn-and-resident-evolution.test.ts',
      'go -C host test -timeout 150s ./internal/gitops',
    ]);

    // Multi-package host diffs (>4 Go packages) are chunked into bounded `-timeout 150s` commands
    // so Windows Gate 4 never hits the 240s/255s `git.worktree.verify` RPC timeout.
    expect(
      deriveDiffTargetedTestCommands(
        ccWinProj,
        [
          'host/cmd/cc-host/main.go',
          'host/cmd/cc-host/mcp.go',
          'host/internal/adapters/manager.go',
          'host/internal/gitops/context.go',
          'host/internal/protocol/generated.go',
          'host/internal/transport/client.go',
        ],
        ['pnpm protocol:check', 'pnpm typecheck'],
      ),
    ).toEqual([
      'go -C host test -timeout 150s ./cmd/cc-host ./internal/adapters ./internal/gitops ./internal/protocol',
      'go -C host test -timeout 150s ./internal/transport',
    ]);

    // Root host/go.mod changes still run the full Go suite with explicit `-timeout 180s`
    expect(
      deriveDiffTargetedTestCommands(ccWinProj, ['host/go.mod'], ['pnpm typecheck']),
    ).toEqual(['go -C host test -timeout 180s ./...']);

    // When only Cloud/Web src or CSS files changed without a touched test file, map to each module's canonical suite(s)
    const mappedOnly = deriveDiffTargetedTestCommands(
      ccWinProj,
      ['apps/cloud/src/hosts/hub.ts', 'apps/web/src/styles/theme.css'],
      ['pnpm protocol:check', 'pnpm typecheck'],
    );
    expect(mappedOnly).toEqual([
      'pnpm --filter @cc-agent/web exec vitest run src/lib/theme.test.tsx src/components/layout/mobileResponsive.test.tsx',
      'pnpm --filter @cc-agent/cloud exec vitest run test/pg-safe-json-and-hub.test.ts',
    ]);

    expect(
      deriveDiffTargetedTestCommands(
        ccWinProj,
        ['apps/web/src/features/plans/PlanApprovalPage.tsx', 'apps/web/src/features/review/DiffReviewView.tsx'],
        ['pnpm protocol:check', 'pnpm typecheck'],
      ),
    ).toEqual([
      'pnpm --filter @cc-agent/web exec vitest run src/features/workbench/InteractionBoundaries.test.tsx src/features/review/DiffReviewView.test.tsx',
    ]);

    // Root bundler/package config outside apps/web/src/ still runs full web test suite
    expect(
      deriveDiffTargetedTestCommands(ccWinProj, ['apps/web/vite.config.ts'], ['pnpm typecheck']),
    ).toEqual(['pnpm --filter @cc-agent/web run test']);

    // Non-CC-AGENT projects must keep only their own configured verifyCommands
    expect(
      deriveDiffTargetedTestCommands(
        { name: 'billing-api', repoPath: '/repos/billing-api' },
        ['host/internal/guard/command_guard.go'],
        ['pnpm typecheck'],
      ),
    ).toEqual([]);
  });

  it('detects /learn, $learn, and learn skill chip invocations and expands cross-harness prompt', () => {
    const viaSlash = extractLearnSkillInvocation('/learn 记住移动端 Dock 必须保持 5 项', []);
    expect(viaSlash).toEqual({
      invoked: true,
      focusArgs: '记住移动端 Dock 必须保持 5 项',
      displayPrompt: '/learn 记住移动端 Dock 必须保持 5 项',
    });

    const viaChip = extractLearnSkillInvocation('$learn\n请结合以上引用上下文处理', [
      { kind: 'skill', label: 'learn', value: 'learn' },
    ]);
    expect(viaChip).toEqual({
      invoked: true,
      focusArgs: '',
      displayPrompt: '/learn',
    });

    const interactivePrompt = buildAuthoritativeLearnSkillPrompt({
      focusArgs: viaSlash.focusArgs,
      taskId: 't-normal',
      projectId: 'prj_cc',
      isResidentEvolution: false,
    });
    expect(interactivePrompt).toContain(AUTHORITATIVE_LEARN_SKILL_SOURCE);
    expect(interactivePrompt).toContain('record_learning');
    expect(interactivePrompt).toContain('apply: false');
    expect(interactivePrompt).toContain('CLAUDE.md');
    expect(interactivePrompt).toContain('GEMINI.md');

    const residentPrompt = buildAuthoritativeLearnSkillPrompt({
      focusArgs: '提炼刚刚修复的 WSS 稳定性经验',
      taskId: 't-evo-cc',
      projectId: 'prj_cc',
      isResidentEvolution: true,
    });
    expect(residentPrompt).toContain('apply: true');
    expect(residentPrompt).toContain('Resident Feedback & Self-Optimization Session');
  });

  it('merges AGENTS.md rule fragments idempotently instead of overwriting the curated document', () => {
    expect(isFullAgentsMdDocument('<coding_guidelines>\n# Rules\n</coding_guidelines>')).toBe(true);
    expect(isFullAgentsMdDocument('# CC-AGENT Rules\n\n## 1. Architecture\n- a')).toBe(true);
    expect(
      isFullAgentsMdDocument('<!-- Auto-bootstrapped by CC-AGENT Personal Assistant -->\n# X\n\n## 1. A\n- a'),
    ).toBe(true);
    expect(isFullAgentsMdDocument('---\nname: demo\n---\n\n# Demo')).toBe(true);
    // Single-prefix rule fragments must never be mistaken for full documents
    expect(isFullAgentsMdDocument('<!-- learned rule note -->\n- **Rule**: a single bullet')).toBe(false);
    expect(isFullAgentsMdDocument('---\n- **Rule**: a single bullet')).toBe(false);
    expect(isFullAgentsMdDocument('<coding_guidelines>\n- **Rule**: unclosed fragment')).toBe(false);
    expect(isFullAgentsMdDocument('# CC-AGENT Rules\n- a')).toBe(false);
    expect(isFullAgentsMdDocument('<!-- Auto-bootstrapped by CC-AGENT Personal Assistant -->\n# X')).toBe(false);
    expect(isFullAgentsMdDocument('- **Rule**: a single bullet')).toBe(false);
    expect(isFullAgentsMdDocument('## 2. Section\n- bullet')).toBe(false);
    expect(isFullAgentsMdDocument('   ')).toBe(false);

    const curated = '<coding_guidelines>\n# Rules\n\n## 1. A\n- **One**: keep.\n</coding_guidelines>\n';
    const first = mergeLearningFragmentIntoAgentsMd(curated, '- **Two**: new.');
    expect(first.changed).toBe(true);
    expect(first.mode).toBe('fragment_appended');
    expect(first.content).toContain('- **One**: keep.');
    expect(first.content).toContain(`${LEARNED_INVARIANTS_HEADING}\n\n- **Two**: new.\n</coding_guidelines>`);

    const second = mergeLearningFragmentIntoAgentsMd(first.content, '- **Three**: more.');
    expect(second.content.split(LEARNED_INVARIANTS_HEADING).length).toBe(2);
    expect(second.content).toContain('- **Two**: new.\n\n- **Three**: more.\n</coding_guidelines>');

    const repeat = mergeLearningFragmentIntoAgentsMd(second.content, '- **Two**:   new.');
    expect(repeat.changed).toBe(false);
    expect(repeat.mode).toBe('already_present');
    expect(repeat.content).toBe(second.content);

    const noWrapper = mergeLearningFragmentIntoAgentsMd('# Rules\n- **One**: keep.\n', '- **Two**: new.');
    expect(noWrapper.content).toBe(`# Rules\n- **One**: keep.\n\n${LEARNED_INVARIANTS_HEADING}\n\n- **Two**: new.\n`);

    const fresh = mergeLearningFragmentIntoAgentsMd('', '- **Two**: new.');
    expect(fresh).toEqual({ content: '- **Two**: new.\n', changed: true, mode: 'fragment_as_new_file' });

    expect(isFileNotFoundError(new Error('stat /repo/AGENTS.md: no such file or directory'))).toBe(true);
    expect(isFileNotFoundError(new Error('CreateFile E:\\repo\\AGENTS.md: The system cannot find the file specified.'))).toBe(true);
    expect(isFileNotFoundError(new Error('Host RPC git.worktree.read_file timed out after 10000ms'))).toBe(false);

    // Double-escaped single-line LLM markdown normalization & SKILL.md / pointer-stub write guards
    const escapedRule =
      '# Personal Style: Observable Orchestration\\n\\n- First bullet keeps `\\n` inside backticks.\\n- Second bullet.';
    expect(unescapeSingleLineMarkdown(escapedRule)).toBe(
      '# Personal Style: Observable Orchestration\n\n- First bullet keeps `\\n` inside backticks.\n- Second bullet.',
    );
    const singleLineInlineEscape = '- **Sanitize**: strip `\\n` and `\\r\\n` in parser.';
    expect(unescapeSingleLineMarkdown(singleLineInlineEscape)).toBe(singleLineInlineEscape);

    const escapedSkill =
      '---\\nname: demo-audit\\ndescription: Audit demo. Use when testing.\\n---\\n\\n# Demo Audit\\n\\n1. Run check';
    expect(hasValidSkillFrontmatter(escapedSkill)).toBe(true);
    expect(unescapeSingleLineMarkdown(escapedSkill)).toContain('---\nname: demo-audit\n');

    expect(
      isPointerStubLearningContent(
        '.agents/skills/pwa-dual-viewport-audit/SKILL.md',
        'Use `.agents/skills/pwa-dual-viewport-audit/SKILL.md` to audit desktop and mobile layouts.',
      ),
    ).toBe(true);
    expect(
      isPointerStubLearningContent(
        '.agents/rules/adapters-and-acp-lifecycle.md',
        'See `.agents/rules/adapters-and-acp-lifecycle.md`: disable Codex built-in apps on custom channels.',
      ),
    ).toBe(true);
    expect(
      isPointerStubLearningContent(
        '.agents/rules/adapters-and-acp-lifecycle.md',
        '# Adapters & ACP Lifecycle\n\n- Disable Codex built-in apps on custom channels.',
      ),
    ).toBe(false);

    const curatedSkill =
      '---\nname: pwa-dual-viewport-audit\ndescription: Audit PWA UI. Use when editing apps/web.\n---\n\n# PWA Audit\n\n- Verify 320px and 375px.\n';
    const stubMerge = mergeLearningIntoSkillMd(
      curatedSkill,
      'Use `.agents/skills/pwa-dual-viewport-audit/SKILL.md` to audit layouts.',
      { slug: 'pwa-dual-viewport-audit', targetPath: '.agents/skills/pwa-dual-viewport-audit/SKILL.md' },
    );
    expect(stubMerge.changed).toBe(false);
    expect(stubMerge.content).toBe(curatedSkill);

    const skillFragMerge = mergeLearningIntoSkillMd(
      curatedSkill,
      '- Sweep all text-input Enter handlers for IME composition guards.',
      { slug: 'pwa-dual-viewport-audit', targetPath: '.agents/skills/pwa-dual-viewport-audit/SKILL.md' },
    );
    expect(skillFragMerge.changed).toBe(true);
    expect(skillFragMerge.content).toContain('name: pwa-dual-viewport-audit');
    expect(skillFragMerge.content).toContain('- Verify 320px and 375px.');
    expect(skillFragMerge.content).toContain(LEARNED_INVARIANTS_HEADING);
    expect(skillFragMerge.content).toContain(
      '- Sweep all text-input Enter handlers for IME composition guards.',
    );

    const synthesizedSkill = ensureValidSkillDocument('# Brand New Skill\n\n- Step 1', {
      slug: 'brand-new-skill',
      title: '全新跨项目检查技能',
      fixSummary: '提交前执行边界自检',
    });
    expect(hasValidSkillFrontmatter(synthesizedSkill)).toBe(true);
    expect(synthesizedSkill).toMatch(/^---\nname: brand-new-skill\ndescription: "[^\n]*Use when[^\n]*"\n---\n/);
  });

  describe('Live Cloud API & MCP: /learn wire expansion, Resident Provisioning, Archive Protection, Global Scan & Learning Persistence', () => {
    let server: RunningCloudServer;
    let hostWs: WebSocket | null = null;
    let sessionCookie = '';
    let csrfToken = '';
    let projectId = '';
    let hostId = '';
    let deviceToken = '';
    const sentSessionPrompts: Array<{ taskId?: string; prompt: string; harness?: string; model?: string }> = [];
    const writtenLearningFiles: Array<{
      scope?: string;
      relPath: string;
      content: string;
      syncRuleTargets?: string[];
      delete?: boolean;
    }> = [];
    const finishedWorktreeActions: Array<{ action: string; branchName: string; commitMessage?: string }> = [];
    const closedSessionsSeen: Array<{ sessionId?: string; taskId?: string; reason?: string; at: number }> = [];
    const verifyCommandsSeen: Array<{ command: string; safeCommands: string[] }> = [];
    let mockVerifyShouldPass = true;
    let mockDiffError: string | null = null;
    let mockSessionStartError: string | null = null;
    let mockFinishDelayMs = 0;
    // Simulated repo AGENTS.md on the host: null = file does not exist yet.
    let mockAgentsMdOnDisk: string | null = null;

    async function apiJson<T>(
      pathname: string,
      opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
    ): Promise<{ status: number; data: T; setCookie: string | null }> {
      const headers: Record<string, string> = { ...(opts.headers ?? {}) };
      if (opts.body !== undefined) headers['content-type'] = 'application/json';
      if (sessionCookie && !headers.authorization) headers.cookie = sessionCookie;
      if (csrfToken && opts.method && !['GET', 'HEAD'].includes(opts.method) && !headers.authorization) {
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
        sessionSecret: 'test-learn-resident-secret-32-chars!!',
        bootstrapToken: 'test-learn-resident-bootstrap',
        publicOrigin: 'http://localhost:5173',
        enableAutoResidentBootstrap: false,
      });

      const startRes = await apiJson<{ userId: string; totpSecret: string }>(
        '/api/auth/bootstrap/start',
        {
          method: 'POST',
          body: {
            bootstrapToken: 'test-learn-resident-bootstrap',
            username: 'admin',
            displayName: 'Admin',
          },
        },
      );
      const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'test-learn-resident-bootstrap',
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
        body: { labelHint: 'Learn-Host' },
      });
      const exchanged = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pair.data.code,
          name: 'Learn-Host',
          os: 'darwin',
          arch: 'arm64',
          version: '0.4.23',
          defaultCloneRoot: '/Users/gordon/githome',
        },
      });
      hostId = exchanged.data.hostId;
      deviceToken = exchanged.data.deviceToken;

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
                name: 'Learn-Host',
                os: 'darwin',
                arch: 'arm64',
                version: '0.4.23',
                lastSeq: 0,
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
          const frame = JSON.parse(raw.toString()) as WSFrame;
          if (frame.type === 'cloud.welcome') {
            resolve();
            return;
          }
          if (frame.type === 'git.worktree.create') {
            const p = (frame.payload ?? {}) as { repoPath?: string; mode?: string; taskId?: string };
            const isWt = p.mode === 'worktree';
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      worktreePath: isWt
                        ? `${p.repoPath || '/Users/gordon/githome/CC-AGENT'}/.worktrees/${p.taskId || 'opt'}`
                        : p.repoPath || '/Users/gordon/githome/CC-AGENT',
                      branchName: isWt ? `evo/${p.taskId || 'opt'}` : 'main',
                      baseBranch: 'main',
                      mode: isWt ? 'worktree' : 'main_dir',
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'git.worktree.diff') {
            if (mockDiffError) {
              const errMsg = mockDiffError;
              ws.send(
                JSON.stringify(
                  createWSFrame(
                    'git.response',
                    { ok: false, error: errMsg },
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
                      files: [
                        {
                          path: 'src/billing/retry.ts',
                          status: 'modified',
                          lines: [
                            { oldLine: 0, newLine: 0, kind: 'hunk', text: '@@ -1,1 +1,2 @@' },
                            { oldLine: 1, newLine: 1, kind: 'ctx', text: '// retry module' },
                            {
                              oldLine: 0,
                              newLine: 2,
                              kind: 'add',
                              text: 'export function withRetryGuard() { return true; }',
                            },
                          ],
                          additions: 12,
                          deletions: 2,
                        },
                        {
                          path: 'src/billing/retry.test.ts',
                          patch: '+it("guards boundary", () => expect(true).toBe(true));',
                          additions: 18,
                          deletions: 0,
                        },
                      ],
                      totalAdditions: 30,
                      totalDeletions: 2,
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'git.worktree.verify') {
            const p = (frame.payload ?? {}) as { command?: string; safeCommands?: string[] };
            const cmd = String(p.command ?? '');
            verifyCommandsSeen.push({
              command: cmd,
              safeCommands: Array.isArray(p.safeCommands) ? p.safeCommands : [],
            });
            if (cmd.startsWith('git log')) {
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
                          'COMMIT:aaaa1111|fix(billing): handle retry boundary timeout',
                          'src/billing/retry.ts',
                          'src/billing/retry.test.ts',
                          'COMMIT:bbbb2222|fix(billing): prevent double charge',
                          'src/billing/retry.ts',
                        ].join('\n'),
                      },
                    },
                    { id: frame.id },
                  ),
                ),
              );
            } else if (cmd.startsWith('node -e ')) {
              ws.send(
                JSON.stringify(
                  createWSFrame(
                    'git.response',
                    { ok: true, data: { ok: true, exitCode: 0, output: '' } },
                    { id: frame.id },
                  ),
                ),
              );
            } else {
              ws.send(
                JSON.stringify(
                  createWSFrame(
                    'git.response',
                    {
                      ok: true,
                      data: mockVerifyShouldPass
                        ? { ok: true, exitCode: 0, output: 'All checks passed' }
                        : { ok: false, exitCode: 1, output: 'TS2322: Type mismatch error' },
                    },
                    { id: frame.id },
                  ),
                ),
              );
            }
          } else if (frame.type === 'git.worktree.finish') {
            const p = (frame.payload ?? {}) as { action: string; branchName: string; commitMessage?: string };
            finishedWorktreeActions.push(p);
            const sendFinishResp = () =>
              ws.send(
                JSON.stringify(
                  createWSFrame(
                    'git.response',
                    {
                      ok: true,
                      data:
                        p.action === 'merge'
                          ? { merged: true, commitSha: 'cafe12345678', cleaned: true }
                          : { discarded: true, cleaned: true },
                    },
                    { id: frame.id },
                  ),
                ),
              );
            if (mockFinishDelayMs > 0) {
              setTimeout(sendFinishResp, mockFinishDelayMs);
            } else {
              sendFinishResp();
            }
          } else if (frame.type === 'git.worktree.read_file') {
            const p = (frame.payload ?? {}) as { relPath?: string };
            if (p.relPath === 'AGENTS.md' && mockAgentsMdOnDisk !== null) {
              ws.send(
                JSON.stringify(
                  createWSFrame(
                    'git.response',
                    { ok: true, data: { path: 'AGENTS.md', content: mockAgentsMdOnDisk } },
                    { id: frame.id },
                  ),
                ),
              );
            } else if (p.relPath === '.agents/skills/pwa-dual-viewport-audit/SKILL.md') {
              ws.send(
                JSON.stringify(
                  createWSFrame(
                    'git.response',
                    {
                      ok: true,
                      data: {
                        path: p.relPath,
                        content:
                          '---\nname: pwa-dual-viewport-audit\ndescription: Updated disk skill\n---\n# Fresh Disk Skill Content\n- IME guard on GoalHudPanel\n',
                      },
                    },
                    { id: frame.id },
                  ),
                ),
              );
            } else {
              ws.send(
                JSON.stringify(
                  createWSFrame(
                    'git.response',
                    { ok: false, error: `stat ${p.relPath}: no such file or directory` },
                    { id: frame.id },
                  ),
                ),
              );
            }
          } else if (frame.type === 'git.learning.write') {
            const p = (frame.payload ?? {}) as {
              scope?: string;
              relPath: string;
              content: string;
              syncRuleTargets?: string[];
              delete?: boolean;
            };
            writtenLearningFiles.push(p);
            if (p.relPath === 'AGENTS.md') mockAgentsMdOnDisk = p.content;
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      path: `/Users/gordon/githome/CC-AGENT/${p.relPath}`,
                      relPath: p.relPath,
                      size: p.content.length,
                      syncedFiles: p.relPath === 'AGENTS.md' ? ['CLAUDE.md', 'GEMINI.md'] : [],
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'skills.poll') {
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'skills.report',
                  {
                    hostId,
                    items: [
                      {
                        trigger: '/learn',
                        name: 'learn',
                        description: 'Internalized learn skill',
                        source: 'project_skill',
                        harness: 'all',
                      },
                    ],
                  },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'session.close') {
            const p = (frame.payload ?? {}) as {
              sessionId?: string;
              taskId?: string;
              reason?: string;
            };
            closedSessionsSeen.push({ ...p, at: Date.now() });
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  { ok: true, data: { released: true, releasedCount: 1 } },
                  { id: frame.id },
                ),
              ),
            );
          } else if (
            frame.type === 'session.start' ||
            frame.type === 'session.send' ||
            frame.type === 'session.steer'
          ) {
            const p = (frame.payload ?? {}) as {
              taskId?: string;
              initialPrompt?: string;
              prompt?: string;
              sessionId?: string;
              harness?: string;
              model?: string;
            };
            const txt = p.initialPrompt ?? p.prompt ?? '';
            if (txt) {
              sentSessionPrompts.push({
                taskId: p.taskId,
                prompt: txt,
                harness: p.harness,
                model: p.model,
              });
            }
            if (frame.type === 'session.start' && mockSessionStartError) {
              const errMsg = mockSessionStartError;
              ws.send(
                JSON.stringify(
                  createWSFrame(
                    'session.response',
                    { ok: false, error: errMsg },
                    { id: frame.id },
                  ),
                ),
              );
              return;
            }
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  { ok: true, data: { sessionId: p.sessionId ?? 'ses_mock', externalThreadId: 'ext_learn_1' } },
                  { id: frame.id },
                ),
              ),
            );
          }
        });
        ws.on('error', reject);
      });

      const proj = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: {
          hostId,
          name: 'CC-AGENT',
          repoPath: '/Users/gordon/githome/CC-AGENT',
          defaultBranch: 'main',
        },
      });
      projectId = proj.data.id;
    });

    afterAll(async () => {
      hostWs?.close();
      await server?.close();
    });

    it('provisions top-pinned Resident Session + periodic wake_task scan, protects against archive, expands /learn & {{SELF_EVOLUTION_DIGEST}}, and persists learnings via REST & MCP', async () => {
      // 1. Provision resident session + periodic global scan automation
      const ensured = await apiJson<{
        provisioned: boolean;
        task: { id: string; title: string; status: string; pinnedAt: string | null };
        automation: { id: string; name: string; cronExpr: string; enabled: boolean };
        learningCounts: { applied: number; total: number };
        globalCounts: { personaStyle: number; expressionDefect: number; defectGuardrail: number; portableSkill: number; total: number };
      }>('/api/learnings/resident/ensure', {
        method: 'POST',
        body: {},
      });
      expect(ensured.status).toBe(200);
      expect(ensured.data.provisioned).toBe(true);
      expect(ensured.data.task.title).toBe(RESIDENT_EVOLUTION_TITLE);
      expect(ensured.data.task.pinnedAt).toBeTruthy();
      expect(ensured.data.automation.name).toBe(RESIDENT_GLOBAL_SCAN_NAME);
      expect(ensured.data.automation.cronExpr).toBe(RESIDENT_DEFAULT_CRON);
      expect(ensured.data.automation.enabled).toBe(true);
      // 17 Global Personal Foundation (incl. 5 expression_defect + 4 defect_guardrail + 5 portable_skill) + 12 CC-AGENT Project Foundation = 29 applied
      expect(ensured.data.learningCounts.applied).toBe(29);
      expect(ensured.data.globalCounts).toEqual({
        personaStyle: 3,
        expressionDefect: 5,
        defectGuardrail: 4,
        portableSkill: 5,
        total: 17,
      });

      // Idempotency: re-ensuring must not duplicate foundational learning items
      const reEnsured = await apiJson<{
        learningCounts: { applied: number; total: number };
      }>('/api/learnings/resident/ensure', {
        method: 'POST',
        body: {},
      });
      expect(reEnsured.status).toBe(200);
      expect(reEnsured.data.learningCounts.applied).toBe(29);
      expect(reEnsured.data.learningCounts.total).toBe(29);

      const residentTaskId = ensured.data.task.id;

      // 2. Verify task serialization exposes isResident=true and archive protection prevents accidental settle/unpin
      const lifecycleAttempt = await apiJson<{
        id: string;
        isResident: boolean;
        lifecycleState: string;
        pinnedAt: string | null;
      }>(`/api/tasks/${residentTaskId}/lifecycle`, {
        method: 'PATCH',
        body: { lifecycleState: 'settled', pinned: false },
      });
      expect(lifecycleAttempt.status).toBe(200);
      expect(lifecycleAttempt.data.isResident).toBe(true);
      expect(lifecycleAttempt.data.lifecycleState).toBe('active');
      expect(lifecycleAttempt.data.pinnedAt).toBeTruthy();

      // 3. Send `/learn` command in Resident Session -> wire expands authoritative autonomous instructions, timeline stays concise
      const learnSend = await apiJson<{ sessionId: string }>(`/api/tasks/${residentTaskId}/messages`, {
        method: 'POST',
        body: {
          prompt: '/learn 总结本次修复经验',
        },
      });
      expect(learnSend.status).toBe(200);
      const latestSent = sentSessionPrompts[sentSessionPrompts.length - 1]!;
      expect(latestSent.prompt).toContain(AUTHORITATIVE_LEARN_SKILL_SOURCE);
      expect(latestSent.prompt).toContain('apply: true');
      expect(latestSent.prompt).toContain('总结本次修复经验');

      const detail = await apiJson<{
        events: Array<{ eventType: string; payload: { role?: string; text?: string } }>;
      }>(`/api/tasks/${residentTaskId}`);
      const userMsg = detail.data.events.find(
        (e) => e.eventType === 'message' && e.payload?.role === 'user',
      );
      expect(userMsg?.payload?.text).toBe('/learn 总结本次修复经验');

      // 4. Test MCP tools: record_learning (apply=true -> git.learning.write + CLAUDE.md/GEMINI.md sync), list_learnings, inspect_learning_signals
      const mcpHeaders = {
        authorization: `Bearer ${deviceToken}`,
        'x-cc-task-id': residentTaskId,
      };
      const recRes = await apiJson<{
        result: { structuredContent: { item: { id: string; status: string }; sync: { writtenToHost: boolean; syncedFiles: string[] } } };
      }>('/api/mcp/host', {
        method: 'POST',
        headers: mcpHeaders,
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'record_learning',
            arguments: {
              kind: 'rule',
              slug: 'no-raw-fs-in-cloud',
              title: 'Cloud 严禁直接访问本地仓库文件系统',
              targetPath: 'AGENTS.md',
              problemSummary: 'Cloud 运行在 VPS 容器，无法直接用 fs 读取宿主机仓库',
              rootCause: '忽视了厚控制面与宿主机 WSS 隔离边界',
              fixSummary: '统一经 HostHub WSS 帧读写宿主机文件',
              contentMarkdown: '# CC-AGENT Rules\n- Never access repoPath via Node fs in apps/cloud.\n',
              apply: true,
            },
          },
        },
      });
      expect(recRes.status).toBe(200);
      expect(recRes.data.result.structuredContent.item.status).toBe('applied');
      expect(recRes.data.result.structuredContent.sync.writtenToHost).toBe(true);
      expect(recRes.data.result.structuredContent.sync.syncedFiles).toEqual(['CLAUDE.md', 'GEMINI.md']);
      expect(writtenLearningFiles.some((w) => w.relPath === 'AGENTS.md')).toBe(true);
      expect(mockAgentsMdOnDisk).toContain('# CC-AGENT Rules');

      // 4b. A bullet fragment targeting AGENTS.md must be MERGED into the curated file, never replace it,
      // and re-recording the same fragment must be a no-op write.
      const curatedAgentsMd = [
        '<coding_guidelines>',
        '# CC-AGENT Engineering Rules & Invariants',
        '',
        '## 1. Architecture',
        '- **Topology**: Cloud + Web + Host.',
        '',
        '## 2. Cloud Stability',
        '- **Postgres JSONB Sanitization**: Always use pgSafeJson.',
        '</coding_guidelines>',
        '',
      ].join('\n');
      mockAgentsMdOnDisk = curatedAgentsMd;
      const fragment =
        '- **Learning Signal Noise Boundary**: gate user-text mining through `isSystemWakeupOrProbeNoise`.';
      const writesBefore = writtenLearningFiles.length;
      const fragRes = await apiJson<{
        result: { structuredContent: { item: { status: string; contentMarkdown: string }; sync: { writtenToHost: boolean } } };
      }>('/api/mcp/host', {
        method: 'POST',
        headers: mcpHeaders,
        body: {
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: {
            name: 'record_learning',
            arguments: {
              kind: 'rule',
              slug: 'learning-signal-noise-boundary',
              title: '学习信号噪音边界',
              targetPath: 'AGENTS.md',
              contentMarkdown: fragment,
              apply: true,
            },
          },
        },
      });
      expect(fragRes.status).toBe(200);
      expect(fragRes.data.result.structuredContent.item.status).toBe('applied');
      expect(fragRes.data.result.structuredContent.sync.writtenToHost).toBe(true);
      // Ledger keeps the fragment, disk keeps the whole curated document plus the fragment.
      expect(fragRes.data.result.structuredContent.item.contentMarkdown).toBe(fragment);
      expect(writtenLearningFiles.length).toBe(writesBefore + 1);
      expect(mockAgentsMdOnDisk).toContain('# CC-AGENT Engineering Rules & Invariants');
      expect(mockAgentsMdOnDisk).toContain('- **Postgres JSONB Sanitization**: Always use pgSafeJson.');
      expect(mockAgentsMdOnDisk).toContain(fragment);
      expect(mockAgentsMdOnDisk!.trim().endsWith('</coding_guidelines>')).toBe(true);
      expect(mockAgentsMdOnDisk!.indexOf(fragment)).toBeLessThan(mockAgentsMdOnDisk!.indexOf('</coding_guidelines>'));

      const fragAgain = await apiJson<{
        result: { structuredContent: { sync: { writtenToHost: boolean; note?: string } } };
      }>('/api/mcp/host', {
        method: 'POST',
        headers: mcpHeaders,
        body: {
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: {
            name: 'record_learning',
            arguments: {
              kind: 'rule',
              slug: 'learning-signal-noise-boundary',
              title: '学习信号噪音边界',
              targetPath: 'AGENTS.md',
              contentMarkdown: fragment,
              apply: true,
            },
          },
        },
      });
      expect(fragAgain.data.result.structuredContent.sync.writtenToHost).toBe(false);
      expect(writtenLearningFiles.length).toBe(writesBefore + 1);
      expect((mockAgentsMdOnDisk!.match(/Learning Signal Noise Boundary/g) ?? []).length).toBe(1);

      const listRes = await apiJson<{
        result: { structuredContent: { items: Array<{ slug: string }> } };
      }>('/api/mcp/host', {
        method: 'POST',
        headers: mcpHeaders,
        body: {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'list_learnings', arguments: {} },
        },
      });
      expect(listRes.data.result.structuredContent.items.some((x) => x.slug === 'no-raw-fs-in-cloud')).toBe(true);

      // Watchdog/relay prompts are user-role messages on the wire but must never count as
      // user corrections, otherwise every periodic scan feeds on its own wakeups.
      for (const prompt of [
        '[云端 Wave 5 零Jest 10 分钟巡检] 请调用 wait_result 核查子任务是否报错或卡住',
        '[SUBTASK_EVENT] child t-child failed',
        '请在当前 Windows 仓库 `E:\\githome\\cc-agent` 仅执行以下同步命令（不要修改任何代码文件，不要调用 `record_learning`）： `git pull --ff-only origin main`',
        '375px 下设置弹窗被裁切，报错了请修复',
      ]) {
        const sent = await apiJson(`/api/tasks/${residentTaskId}/messages`, {
          method: 'POST',
          body: { prompt },
        });
        expect(sent.status).toBe(200);
      }

      const sigRes = await apiJson<{
        result: {
          structuredContent: {
            projectId: string;
            auditDimension: { slug: string };
            userCorrectionSignals: Array<{ taskId: string | null; excerpt: string }>;
            learningCounts: { applied: number };
            projectLearningCounts: { applied: number; proposed: number };
            globalCounts: { total: number };
          };
        };
      }>('/api/mcp/host', {
        method: 'POST',
        headers: mcpHeaders,
        body: {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'inspect_learning_signals', arguments: {} },
        },
      });
      expect(sigRes.data.result.structuredContent.projectId).toBe(projectId);
      expect(sigRes.data.result.structuredContent.auditDimension.slug).toBeTruthy();
      expect(sigRes.data.result.structuredContent.projectLearningCounts.applied).toBe(
        sigRes.data.result.structuredContent.learningCounts.applied -
          sigRes.data.result.structuredContent.globalCounts.total,
      );
      const corrections = sigRes.data.result.structuredContent.userCorrectionSignals;
      expect(corrections.map((c) => c.excerpt)).toEqual(['375px 下设置弹窗被裁切，报错了请修复']);
      expect(corrections[0]?.taskId).toBe(residentTaskId);

      // 5. Mark resident task status='completed' (simulate settled turn) and trigger global scan -> MUST wake (not skipped_terminal) & expand {{SELF_EVOLUTION_DIGEST}}
      await server.dbHandle.executeRaw(
        `UPDATE tasks SET status = 'completed' WHERE id = '${residentTaskId}';`,
      );
      await server.dbHandle.executeRaw(
        `UPDATE sessions SET status = 'idle' WHERE task_id = '${residentTaskId}';`,
      );

      const scanRes = await apiJson<{ ok: boolean; status: string; taskId: string }>(
        '/api/learnings/resident/scan',
        { method: 'POST', body: {} },
      );
      expect(scanRes.status).toBe(201);
      expect(scanRes.data.status).toBe('woken');
      expect(scanRes.data.taskId).toBe(residentTaskId);

      const scanPromptSent = sentSessionPrompts[sentSessionPrompts.length - 1]!.prompt;
      expect(scanPromptSent).toContain('CC-AGENT 自优化遥测摘要');
      expect(scanPromptSent).toContain('自进化底座统计 (System 1)');
      expect(scanPromptSent).toContain('本轮轮换审计维度');
      expect(scanPromptSent).not.toContain('{{SELF_EVOLUTION_DIGEST}}');

      // 6. Disk-first skill edit: calling record_learning(apply: true) without contentMarkdown MUST read
      //    real on-disk SKILL.md into Postgres instead of overwriting disk with stale DB text!
      const writesBeforeDiskSync = writtenLearningFiles.length;
      const diskSyncRes = await apiJson<{
        result: {
          structuredContent: {
            item: { slug: string; contentMarkdown: string };
            sync: { writtenToHost: boolean; note?: string };
          };
        };
      }>('/api/mcp/host', {
        method: 'POST',
        headers: mcpHeaders,
        body: {
          jsonrpc: '2.0',
          id: 14,
          method: 'tools/call',
          params: {
            name: 'record_learning',
            arguments: {
              scope: 'project',
              kind: 'skill',
              slug: 'pwa-dual-viewport-audit',
              title: 'Web/Mobile PWA 双端视觉与交互边界审计技能',
              problemSummary: '新增 GoalHudPanel IME 与 ID 碰撞检查',
              apply: true,
            },
          },
        },
      });
      expect(diskSyncRes.status).toBe(200);
      expect(writtenLearningFiles.length).toBe(writesBeforeDiskSync);
      expect(diskSyncRes.data.result.structuredContent.sync.writtenToHost).toBe(true);
      expect(diskSyncRes.data.result.structuredContent.sync.note).toBe('verified_on_disk');
      expect(diskSyncRes.data.result.structuredContent.item.contentMarkdown).toContain(
        'Fresh Disk Skill Content',
      );

      // 6b. Skill & rule write-safety via live MCP:
      //     - Double-escaped single-line global rule (`\\n\\n`) unescapes to multi-line Markdown on disk;
      //     - Frontmatter-less fragment targeting existing `.agents/skills/pwa-dual-viewport-audit/SKILL.md`
      //       merges into the curated disk skill without stripping its YAML frontmatter.
      const escapedGlobalRes = await apiJson<{
        result: { structuredContent: { item: { contentMarkdown: string } } };
      }>('/api/mcp/host', {
        method: 'POST',
        headers: mcpHeaders,
        body: {
          jsonrpc: '2.0',
          id: 15,
          method: 'tools/call',
          params: {
            name: 'record_learning',
            arguments: {
              scope: 'global',
              category: 'persona_style',
              kind: 'rule',
              slug: 'escaped-newline-regression-rule',
              title: '单行转义换行自动还原回归校验',
              contentMarkdown:
                '# Personal Style: Escaped Newline Guard\\n\\n- Preserve `\\n` inside backticks.\\n- Render real line breaks on disk.',
              apply: true,
            },
          },
        },
      });
      expect(escapedGlobalRes.status).toBe(200);
      expect(escapedGlobalRes.data.result.structuredContent.item.contentMarkdown).toBe(
        '# Personal Style: Escaped Newline Guard\n\n- Preserve `\\n` inside backticks.\n- Render real line breaks on disk.',
      );
      const writtenEscapedGlobal = writtenLearningFiles.find(
        (w) => w.relPath === '.agents/rules/escaped-newline-regression-rule.md',
      );
      expect(writtenEscapedGlobal?.content).toContain('\n\n- Preserve `\\n` inside backticks.\n');

      const skillFragRes = await apiJson<{
        result: {
          structuredContent: {
            item: { contentMarkdown: string };
            sync: { writtenToHost: boolean };
          };
        };
      }>('/api/mcp/host', {
        method: 'POST',
        headers: mcpHeaders,
        body: {
          jsonrpc: '2.0',
          id: 16,
          method: 'tools/call',
          params: {
            name: 'record_learning',
            arguments: {
              scope: 'project',
              kind: 'skill',
              slug: 'pwa-dual-viewport-audit',
              title: 'Web/Mobile PWA 双端视觉与交互边界审计技能',
              contentMarkdown: '- Verify Escape capture inside nested StudioSelect dropdowns.',
              apply: true,
            },
          },
        },
      });
      expect(skillFragRes.status).toBe(200);
      expect(skillFragRes.data.result.structuredContent.sync.writtenToHost).toBe(true);
      const writtenSkillMerge = [...writtenLearningFiles]
        .reverse()
        .find((w) => w.relPath === '.agents/skills/pwa-dual-viewport-audit/SKILL.md');
      expect(writtenSkillMerge?.content).toContain('---\nname: pwa-dual-viewport-audit\n');
      expect(writtenSkillMerge?.content).toContain('# Fresh Disk Skill Content');
      expect(writtenSkillMerge?.content).toContain(
        '- Verify Escape capture inside nested StudioSelect dropdowns.',
      );

      // 7. Transient socket_close self-healing race: session marked `failed` during startup that
      //    subsequently streams `status: ready` -> assistant `message` -> `status: idle, turn: completed`
      //    MUST heal `sessions.status = 'idle'` and `tasks.status = 'review'`!
      const { sessions: sessionsTable, tasks: tasksTable } = await import('../src/db/schema.js');
      const { desc: descOrd, eq: eqOp } = await import('drizzle-orm');
      const [latestSes] = await server.dbHandle.db
        .select()
        .from(sessionsTable)
        .where(eqOp(sessionsTable.taskId, residentTaskId))
        .orderBy(descOrd(sessionsTable.startedAt))
        .limit(1);
      expect(latestSes).toBeTruthy();

      await server.dbHandle.executeRaw(
        `UPDATE sessions SET status = 'failed', ended_at = NOW() WHERE id = '${latestSes!.id}';`,
      );
      await server.dbHandle.executeRaw(
        `UPDATE tasks SET status = 'failed' WHERE id = '${residentTaskId}';`,
      );

      hostWs.send(
        JSON.stringify(
          createWSFrame('host.event', {
            hostId,
            taskId: residentTaskId,
            sessionId: latestSes!.id,
            seq: 1,
            eventType: 'status',
            payload: { status: 'ready', harness: latestSes!.harness, model: latestSes!.model },
          }),
        ),
      );
      hostWs.send(
        JSON.stringify(
          createWSFrame('host.event', {
            hostId,
            taskId: residentTaskId,
            sessionId: latestSes!.id,
            seq: 2,
            eventType: 'message',
            payload: { role: 'assistant', text: '巡检完成，已修复 GoalHudPanel 缺陷。' },
          }),
        ),
      );
      hostWs.send(
        JSON.stringify(
          createWSFrame('host.event', {
            hostId,
            taskId: residentTaskId,
            sessionId: latestSes!.id,
            seq: 3,
            eventType: 'status',
            payload: { status: 'idle', turn: 'completed' },
          }),
        ),
      );

      await new Promise((r) => setTimeout(r, 150));

      const [healedSes] = await server.dbHandle.db
        .select({ status: sessionsTable.status, endedAt: sessionsTable.endedAt })
        .from(sessionsTable)
        .where(eqOp(sessionsTable.id, latestSes!.id))
        .limit(1);
      const [healedTask] = await server.dbHandle.db
        .select({ status: tasksTable.status })
        .from(tasksTable)
        .where(eqOp(tasksTable.id, residentTaskId))
        .limit(1);
      expect(healedSes?.status).toBe('idle');
      expect(healedTask?.status).toBe('review');

      // 8. System 2 independent multi-model rotation chain: when Primary (`codex`) is exhausted in `quota_states`,
      //    `POST /api/learnings/resident/scan` MUST rotate onto System 2's Backup #1 (`claude/opus`)
      //    WITHOUT overwriting `t-evo-*`'s saved Primary binding (`codex`)!
      const bindChain = await apiJson<{
        task: { harness: string; model: string };
        rotationChain: {
          fallbackExecutors: Array<{ harness: string; model: string }>;
          autoPoolFallbackEnabled: boolean;
        };
      }>('/api/learnings/resident/executor', {
        method: 'POST',
        body: {
          harness: 'codex',
          channelId: null,
          model: 'gpt-5.4',
          effort: 'high',
          fallbackExecutors: [{ harness: 'claude', channelId: null, model: 'opus', effort: 'high' }],
          autoPoolFallbackEnabled: true,
        },
      });
      expect(bindChain.status).toBe(200);
      expect(bindChain.data.rotationChain.fallbackExecutors.map((f) => f.harness)).toEqual(['claude']);

      const { quotaStates: quotaStatesTable } = await import('../src/db/schema.js');
      await server.dbHandle.db.insert(quotaStatesTable).values({
        id: 'qs_sys2_codex_exhausted',
        hostId,
        harness: 'codex',
        modelKey: 'codex-account',
        status: 'exhausted',
        usedPercent: 100,
        source: 'active_rpc',
      });
      await server.dbHandle.executeRaw(
        `UPDATE tasks SET status = 'review' WHERE id = '${residentTaskId}';`,
      );
      await server.dbHandle.executeRaw(
        `UPDATE sessions SET status = 'idle' WHERE task_id = '${residentTaskId}';`,
      );

      const promptCountBeforeRotate = sentSessionPrompts.length;
      const rotatedScan = await apiJson<{ ok: boolean; status: string }>(
        '/api/learnings/resident/scan',
        { method: 'POST', body: {} },
      );
      expect(rotatedScan.status).toBe(201);
      expect(rotatedScan.data.status).toBe('woken');
      const rotatedDispatch = sentSessionPrompts[sentSessionPrompts.length - 1]!;
      expect(sentSessionPrompts.length).toBeGreaterThan(promptCountBeforeRotate);
      expect(rotatedDispatch.harness).toBe('claude');
      expect(rotatedDispatch.model).toBe('opus');

      // Primary binding on `t-evo-*` MUST remain `codex/gpt-5.4` for auto-return once quota resets!
      const [taskAfterRotate] = await server.dbHandle.db
        .select({ harness: tasksTable.harness, model: tasksTable.model })
        .from(tasksTable)
        .where(eqOp(tasksTable.id, residentTaskId))
        .limit(1);
      expect(taskAfterRotate?.harness).toBe('codex');
      expect(taskAfterRotate?.model).toBe('gpt-5.4');

      // 8b. Regression: rotation-chain-only updates & concurrent primary+rotation saves MUST NOT
      //     overwrite primary manager model, MUST NOT trigger blocking host global file syncs,
      //     MUST preserve mid-edit fallback slots sharing primary's default model, and MUST sync
      //     `project_optimization_configs` for the CC-AGENT project!
      // Settle step 8's running scan turn back to idle (`review`) before verifying idle primary + rotation updates.
      await server.dbHandle.executeRaw(
        `UPDATE tasks SET status = 'review', staged_switch_json = NULL WHERE id = '${residentTaskId}';`,
      );
      await server.dbHandle.executeRaw(
        `UPDATE sessions SET status = 'idle' WHERE task_id = '${residentTaskId}';`,
      );
      await apiJson(`/api/learnings/projects/${projectId}/optimizer`, {
        method: 'POST',
        body: {
          enabled: true,
          disposalPolicy: 'auto_merge_low_risk',
          primaryExecutor: { harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' },
        },
      });
      const writesBeforeExecEdit = writtenLearningFiles.length;
      const [primaryRes, concurrentChainRes] = await Promise.all([
        apiJson<{
          task: { harness: string; model: string; effort: string };
          rotationChain: { fallbackExecutors: Array<{ harness: string; model: string }> };
        }>('/api/learnings/resident/executor', {
          method: 'POST',
          body: {
            harness: 'antigravity',
            channelId: null,
            model: 'gemini-4-neon',
            effort: 'xhigh',
          },
        }),
        apiJson<{
          task: { harness: string; model: string; effort: string };
          rotationChain: {
            fallbackExecutors: Array<{ harness: string; model: string; effort: string }>;
            autoPoolFallbackEnabled: boolean;
          };
        }>('/api/learnings/resident/executor', {
          method: 'POST',
          body: {
            fallbackExecutors: [
              { harness: 'codex', channelId: null, model: 'gpt-6.2-sol', effort: 'xhigh' },
            ],
            autoPoolFallbackEnabled: true,
          },
        }),
      ]);
      expect(primaryRes.status).toBe(200);
      expect(concurrentChainRes.status).toBe(200);
      expect(writtenLearningFiles.length).toBe(writesBeforeExecEdit);
      // Regardless of which concurrent HTTP request arrived first on the socket, the final
      // serialized state MUST preserve BOTH the primary update AND the rotation chain update!
      const convergedRes = await apiJson<{
        task: { harness: string; model: string; effort: string };
        rotationChain: {
          fallbackExecutors: Array<{ harness: string; model: string; effort: string }>;
          autoPoolFallbackEnabled: boolean;
        };
      }>('/api/learnings/resident');
      expect(convergedRes.status).toBe(200);
      expect(convergedRes.data.task.harness).toBe('antigravity');
      expect(convergedRes.data.task.model).toBe('gemini-4-neon');
      expect(convergedRes.data.task.effort).toBe('xhigh');
      expect(convergedRes.data.rotationChain.fallbackExecutors).toEqual([
        expect.objectContaining({ harness: 'codex', model: 'gpt-6.2-sol' }),
      ]);

      // Mid-edit fallback slot temporarily sharing primary's model MUST be preserved (not wiped to [])
      const midEditChainRes = await apiJson<{
        task: { harness: string; model: string };
        rotationChain: { fallbackExecutors: Array<{ harness: string; model: string }> };
      }>('/api/learnings/resident/executor', {
        method: 'POST',
        body: {
          fallbackExecutors: [
            { harness: 'antigravity', channelId: null, model: 'gemini-4-neon', effort: 'high' },
          ],
          autoPoolFallbackEnabled: true,
        },
      });
      expect(midEditChainRes.status).toBe(200);
      expect(midEditChainRes.data.task.harness).toBe('antigravity');
      expect(midEditChainRes.data.task.model).toBe('gemini-4-neon');
      expect(midEditChainRes.data.rotationChain.fallbackExecutors).toHaveLength(1);
      expect(midEditChainRes.data.rotationChain.fallbackExecutors[0]).toEqual(
        expect.objectContaining({ harness: 'antigravity', model: 'gemini-4-neon' }),
      );

      // Verify project_optimization_configs synced primary & fallbackExecutors with resident task
      const ccOptCfg = await apiJson<{
        config: {
          primaryExecutor: { harness: string; model: string; effort: string } | null;
          fallbackExecutors: Array<{ harness: string; model: string }>;
        };
      }>(`/api/learnings/projects/${projectId}/optimizer`);
      expect(ccOptCfg.status).toBe(200);
      expect(ccOptCfg.data.config.primaryExecutor).toEqual(
        expect.objectContaining({ harness: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh' }),
      );
      expect(ccOptCfg.data.config.fallbackExecutors).toHaveLength(1);

      // 8c. Regression: Droid subscription dated model `deepseek-v4.1-flash-1214` MUST be preserved
      //     verbatim in System 1 (`foundation`) AND System 2 (`resident`) primary & rotation slots
      //     even when the host's local `model_catalogs` row only contains `deepseek-v4.1-flash`!
      const { modelCatalogs: modelCatalogsTable } = await import('../src/db/schema.js');
      await server.dbHandle.db
        .insert(modelCatalogsTable)
        .values({
          id: `${hostId}:droid`,
          hostId,
          harness: 'droid',
          modelsJson: [
            {
              id: 'deepseek-v4.1-flash',
              displayName: 'DeepSeek V4.1 Flash',
              efforts: ['off', 'low', 'high', 'max'],
              defaultEffort: 'high',
            },
          ],
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [modelCatalogsTable.hostId, modelCatalogsTable.harness],
          set: {
            modelsJson: [
              {
                id: 'deepseek-v4.1-flash',
                displayName: 'DeepSeek V4.1 Flash',
                efforts: ['off', 'low', 'high', 'max'],
                defaultEffort: 'high',
              },
            ],
            updatedAt: new Date(),
          },
        });
      const droidSubCh = await apiJson<{ id: string }>('/api/model-channels', {
        method: 'POST',
        body: {
          name: 'Droid Sub 1214 Regression',
          wireProtocol: 'factory_subscription',
          carrierHarness: 'droid',
          baseUrl: 'https://api.factory.ai',
          models: [
            {
              id: 'deepseek-v4.1-flash-1017',
              displayName: 'DeepSeek V4.1 Flash 1017 (Droid Core)',
              efforts: ['off', 'low', 'high', 'max'],
              defaultEffort: 'high',
              isDefault: true,
            },
            {
              id: 'deepseek-v4.1-flash-1214',
              displayName: 'DeepSeek V4.1 Flash 1214',
              efforts: ['off', 'low', 'high', 'max'],
              defaultEffort: 'high',
            },
            {
              id: 'deepseek-v4.1-flash',
              displayName: 'DeepSeek V4.1 Flash',
              efforts: ['off', 'low', 'high', 'max'],
              defaultEffort: 'high',
            },
          ],
        },
      });
      expect(droidSubCh.status).toBe(201);
      const droidChId = droidSubCh.data.id;

      // Resident primary + rotation slot with `deepseek-v4.1-flash-1214`
      const resPrimary1214 = await apiJson<{
        task: { harness: string; channelId: string | null; model: string; effort: string };
      }>('/api/learnings/resident/executor', {
        method: 'POST',
        body: {
          harness: 'droid',
          channelId: droidChId,
          model: 'deepseek-v4.1-flash-1214',
          effort: 'max',
        },
      });
      expect(resPrimary1214.status).toBe(200);
      expect(resPrimary1214.data.task.model).toBe('deepseek-v4.1-flash-1214');
      expect(resPrimary1214.data.task.effort).toBe('max');

      const resFallback1214 = await apiJson<{
        rotationChain: {
          fallbackExecutors: Array<{ harness: string; channelId: string | null; model: string; effort: string }>;
        };
      }>('/api/learnings/resident/executor', {
        method: 'POST',
        body: {
          fallbackExecutors: [
            {
              harness: 'droid',
              channelId: droidChId,
              model: 'deepseek-v4.1-flash-1214',
              effort: 'max',
            },
          ],
          autoPoolFallbackEnabled: true,
        },
      });
      expect(resFallback1214.status).toBe(200);
      expect(resFallback1214.data.rotationChain.fallbackExecutors[0]).toEqual(
        expect.objectContaining({
          harness: 'droid',
          channelId: droidChId,
          model: 'deepseek-v4.1-flash-1214',
          effort: 'max',
        }),
      );

      // Foundation primary + rotation slot with `deepseek-v4.1-flash-1214`
      const found1214 = await apiJson<{
        config: { harness: string; channelId: string | null; model: string; effort: string };
        rotationChain: {
          fallbackExecutors: Array<{ harness: string; channelId: string | null; model: string; effort: string }>;
        };
      }>('/api/learnings/foundation/executor', {
        method: 'POST',
        body: {
          hostId,
          harness: 'droid',
          channelId: droidChId,
          model: 'deepseek-v4.1-flash-1214',
          effort: 'max',
          fallbackExecutors: [
            {
              harness: 'droid',
              channelId: droidChId,
              model: 'deepseek-v4.1-flash-1214',
              effort: 'high',
            },
          ],
        },
      });
      expect(found1214.status).toBe(200);
      expect(found1214.data.config.model).toBe('deepseek-v4.1-flash-1214');
      expect(found1214.data.config.effort).toBe('max');
      expect(found1214.data.rotationChain.fallbackExecutors[0]?.model).toBe(
        'deepseek-v4.1-flash-1214',
      );

      // Restore codex primary for subsequent steps if needed
      await apiJson('/api/learnings/resident/executor', {
        method: 'POST',
        body: { harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' },
      });

      // 9. Universal Multi-Project Self-Optimizer: enable on a second repository (`SecondRepo`),
      //    synthesize Git hotspots & invariants, run isolated worktree optimization with
      //    `disposalPolicy: 'auto_merge_low_risk'` -> all 4 Gates GREEN auto-merges cleanly,
      //    while Gate 4 verifier failure discards worktree and marks `gate_failed`!
      const secondProj = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: {
          hostId,
          name: 'SecondRepo',
          repoPath: '/Users/gordon/githome/SecondRepo',
          defaultBranch: 'main',
        },
      });
      expect(secondProj.status).toBe(201);
      const secondProjectId = secondProj.data.id;

      const cfgRes = await apiJson<{
        config: { enabled: boolean; disposalPolicy: string; verifyCommands: string[] };
      }>(`/api/learnings/projects/${secondProjectId}/optimizer`, {
        method: 'POST',
        body: {
          enabled: true,
          disposalPolicy: 'auto_merge_low_risk',
          executionMode: 'isolated_worktree',
          verifyCommands: ['pnpm typecheck'],
          primaryExecutor: { harness: 'claude', channelId: null, model: 'opus', effort: 'high' },
        },
      });
      expect(cfgRes.status).toBe(200);
      expect(cfgRes.data.config.enabled).toBe(true);
      expect(cfgRes.data.config.disposalPolicy).toBe('auto_merge_low_risk');

      const benchRes = await apiJson<{
        config: {
          hotspotSummary: { commitsAnalyzed: number; topFiles: Array<{ path: string; fixCommits: number }> };
        };
      }>(`/api/learnings/projects/${secondProjectId}/synthesize-bench`, { method: 'POST', body: {} });
      expect(benchRes.status).toBe(200);
      expect(benchRes.data.config.hotspotSummary.commitsAnalyzed).toBe(2);
      expect(benchRes.data.config.hotspotSummary.topFiles[0]?.path).toBe('src/billing/retry.ts');

      // 9a. All 4 Gates GREEN -> auto_merge_low_risk merges automatically!
      const waitForOptRunStatus = async (
        pid: string,
        rid: string,
        expectedStatuses: string[],
        timeoutMs = 3_000,
      ) => {
        const deadline = Date.now() + timeoutMs;
        let last: {
          config: { failureBlacklistCount: number };
          runs: Array<{
            id: string;
            status: string;
            summary: string;
            mergedCommitSha: string | null;
            gateReport: { pendingApprovalId?: string; aiSummary?: string };
          }>;
        } | null = null;
        while (Date.now() < deadline) {
          const res = await apiJson<NonNullable<typeof last>>(
            `/api/learnings/projects/${pid}/optimizer`,
          );
          if (res.status === 200) {
            last = res.data;
            const found = res.data.runs.find((r) => r.id === rid);
            if (found && expectedStatuses.includes(found.status)) return res;
          }
          await new Promise((r) => setTimeout(r, 80));
        }
        return { status: 200, data: last! };
      };

      mockVerifyShouldPass = true;
      const runRes = await apiJson<{
        run: { id: string; candidateTaskId: string; sessionId: string; status: string };
      }>(`/api/learnings/projects/${secondProjectId}/optimize-run`, { method: 'POST', body: {} });
      expect(runRes.status).toBe(201);
      expect(runRes.data.run.status).toBe('running');

      hostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            hostId,
            taskId: runRes.data.run.candidateTaskId,
            sessionId: runRes.data.run.sessionId,
            seq: 4,
            eventType: 'status',
            payload: { status: 'idle', turn: 'completed' },
          }),
        ),
      );
      const afterAutoMerge = await waitForOptRunStatus(secondProjectId, runRes.data.run.id, [
        'auto_merged',
        'review_ready',
        'gate_failed',
      ]);
      expect(afterAutoMerge.status).toBe(200);
      const mergedRun = afterAutoMerge.data.runs.find((r) => r.id === runRes.data.run.id);
      expect(mergedRun?.status).toBe('auto_merged');
      expect(mergedRun?.mergedCommitSha).toBe('cafe12345678');
      expect(finishedWorktreeActions.some((a) => a.action === 'merge')).toBe(true);

      // 9b. Gate 4 Verifier Failure -> MUST NOT merge; auto-discards worktree & marks `gate_failed`!
      mockVerifyShouldPass = false;
      const failRunRes = await apiJson<{
        run: { id: string; candidateTaskId: string; sessionId: string };
      }>(`/api/learnings/projects/${secondProjectId}/optimize-run`, { method: 'POST', body: {} });
      expect(failRunRes.status).toBe(201);

      hostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            hostId,
            taskId: failRunRes.data.run.candidateTaskId,
            sessionId: failRunRes.data.run.sessionId,
            seq: 5,
            eventType: 'status',
            payload: { status: 'idle', turn: 'completed' },
          }),
        ),
      );
      const afterGateFail = await waitForOptRunStatus(secondProjectId, failRunRes.data.run.id, [
        'gate_failed',
        'auto_merged',
        'review_ready',
      ]);
      const failedRun = afterGateFail.data.runs.find((r) => r.id === failRunRes.data.run.id);
      expect(failedRun?.status).toBe('gate_failed');
      expect(afterGateFail.data.config.failureBlacklistCount).toBeGreaterThanOrEqual(1);
      expect(finishedWorktreeActions.some((a) => a.action === 'discard')).toBe(true);

      // 9c. MCP `manage_learning(action: "archive")` cleans polluted global learnings & sends host delete frame,
      //     and `GET /api/learnings/self-optimization` surfaces `latestResidentTurn` summary excerpt!
      const pollutedCreate = await apiJson<{
        result: { structuredContent: { item: { id: string; targetPath: string } } };
      }>('/api/mcp/host', {
        method: 'POST',
        headers: mcpHeaders,
        body: {
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: {
            name: 'record_learning',
            arguments: {
              scope: 'global',
              category: 'defect_guardrail',
              kind: 'rule',
              slug: 'promoted-polluted-test-rule',
              title: '误晋升测试条目',
              contentMarkdown: '# Polluted test rule',
              apply: true,
            },
          },
        },
      });
      expect(pollutedCreate.status).toBe(200);
      const pollutedId = pollutedCreate.data.result.structuredContent.item.id;
      const pollutedPath = pollutedCreate.data.result.structuredContent.item.targetPath;

      const archiveMcpRes = await apiJson<{
        result: {
          structuredContent: {
            ok: boolean;
            action: string;
            updatedCount: number;
            items: Array<{ id: string; status: string }>;
          };
        };
      }>('/api/mcp/host', {
        method: 'POST',
        headers: mcpHeaders,
        body: {
          jsonrpc: '2.0',
          id: 100,
          method: 'tools/call',
          params: {
            name: 'manage_learning',
            arguments: {
              action: 'archive',
              ids: [pollutedId],
              reason: 'same-repo self-promotion cleanup',
            },
          },
        },
      });
      expect(archiveMcpRes.status).toBe(200);
      expect(archiveMcpRes.data.result.structuredContent.ok).toBe(true);
      expect(archiveMcpRes.data.result.structuredContent.updatedCount).toBe(1);
      expect(archiveMcpRes.data.result.structuredContent.items[0]?.status).toBe('archived');
      expect(
        writtenLearningFiles.some(
          (w) => w.scope === 'global' && w.relPath === pollutedPath && w.delete === true,
        ),
      ).toBe(true);

      const selfOptAfter = await apiJson<{
        latestResidentTurn?: {
          sessionId: string;
          status: string;
          harness: string;
          model: string;
          summaryExcerpt: string | null;
        } | null;
      }>('/api/learnings/self-optimization');
      expect(selfOptAfter.status).toBe(200);
      expect(selfOptAfter.data.latestResidentTurn?.sessionId).toBeTruthy();
      expect(selfOptAfter.data.latestResidentTurn?.summaryExcerpt).toContain('巡检完成');

      // 9d. Human Confirmation Flow (`disposalPolicy: 'review_card'`):
      //     - Manual `POST /api/learnings/resident/scan` routes into isolated worktree + 4-Gate sandbox.
      //     - Passing gates creates `review_ready` run + pending `approvals` (`category: 'optimization_review'`).
      //     - `GET /api/learnings/optimization-runs/:runId/diff` exposes real unified diffs.
      //     - Approving via `/api/approvals/:id/decide` merges the branch & syncs run -> `merged_manual`.
      //     - Rejecting with note via `/api/learnings/optimization-runs/:runId/dispose` discards sandbox,
      //       syncs linked approval -> `denied`, and appends rejection reason to failure blacklist!
      await server.dbHandle.executeRaw(
        `UPDATE sessions SET status = 'idle' WHERE task_id = '${residentTaskId}';`,
      );
      await server.dbHandle.executeRaw(
        `UPDATE tasks SET status = 'review' WHERE id = '${residentTaskId}';`,
      );
      const reviewCfgRes = await apiJson<{
        config: { enabled: boolean; disposalPolicy: string; failureBlacklistCount: number };
      }>(`/api/learnings/projects/${projectId}/optimizer`, {
        method: 'POST',
        body: {
          enabled: true,
          executionMode: 'isolated_worktree',
          disposalPolicy: 'review_card',
          pipelineMode: 'legacy_single_agent',
          verifyCommands: ['pnpm protocol:check', 'pnpm typecheck'],
          primaryExecutor: { harness: 'claude', channelId: null, model: 'opus', effort: 'high' },
        },
      });
      expect(reviewCfgRes.status).toBe(200);
      expect(reviewCfgRes.data.config.disposalPolicy).toBe('review_card');
      const blacklistBeforeReject = reviewCfgRes.data.config.failureBlacklistCount;

      mockVerifyShouldPass = true;
      const manualReviewScan = await apiJson<{
        ok: boolean;
        status: string;
        optimizationRunId?: string;
        disposalPolicy?: string;
      }>('/api/learnings/resident/scan', {
        method: 'POST',
        body: { projectId },
      });
      expect(manualReviewScan.status).toBe(201);
      expect(manualReviewScan.data.optimizationRunId).toBeTruthy();
      expect(manualReviewScan.data.disposalPolicy).toBe('review_card');

      const reviewRunId = manualReviewScan.data.optimizationRunId!;
      const beforeSettleOpt = await apiJson<{
        runs: Array<{ id: string; candidateTaskId: string; sessionId: string; status: string }>;
      }>(`/api/learnings/projects/${projectId}/optimizer`);
      const activeReviewRun = beforeSettleOpt.data.runs.find((r) => r.id === reviewRunId);
      expect(activeReviewRun?.status).toBe('running');

      hostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            hostId,
            taskId: activeReviewRun!.candidateTaskId,
            sessionId: activeReviewRun!.sessionId,
            seq: 6,
            eventType: 'message',
            payload: { role: 'assistant', text: '修复了 review_card 人工确认闭环并补齐单测' },
          }),
        ),
      );
      hostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            hostId,
            taskId: activeReviewRun!.candidateTaskId,
            sessionId: activeReviewRun!.sessionId,
            seq: 7,
            eventType: 'status',
            payload: { status: 'idle', turn: 'completed' },
          }),
        ),
      );
      const afterReviewReady = await waitForOptRunStatus(projectId, reviewRunId, [
        'review_ready',
        'auto_merged',
        'gate_failed',
      ]);
      const readyRun = afterReviewReady.data.runs.find((r) => r.id === reviewRunId);
      expect(readyRun?.status).toBe('review_ready');
      expect(readyRun?.summary).toContain('修复了 review_card 人工确认闭环');
      const pendingApprovalId = readyRun?.gateReport?.pendingApprovalId;
      expect(pendingApprovalId).toBeTruthy();

      const pendingApprovals = await apiJson<{
        items: Array<{ id: string; category: string; status: string; title: string }>;
      }>('/api/approvals?status=pending');
      expect(pendingApprovals.status).toBe(200);
      expect(
        pendingApprovals.data.items.some(
          (a) => a.id === pendingApprovalId && a.category === 'optimization_review',
        ),
      ).toBe(true);

      const runDiffRes = await apiJson<{
        runId: string;
        cleaned?: boolean;
        files: Array<{ path: string; patch: string }>;
      }>(`/api/learnings/optimization-runs/${reviewRunId}/diff`);
      expect(runDiffRes.status).toBe(200);
      expect(runDiffRes.data.cleaned).toBe(false);
      expect(runDiffRes.data.files.length).toBeGreaterThanOrEqual(1);
      // Verify real cc-host `GitDiffFile.lines` format is reconstructed into unified patch lines!
      const retryDiffFile = runDiffRes.data.files.find((f) => f.path === 'src/billing/retry.ts');
      expect(retryDiffFile?.patch).toContain('+export function withRetryGuard() { return true; }');
      // Verify Gate 4 forwarded `verifyCommands` into `git.worktree.verify` `safeCommands` allowlist!
      expect(
        verifyCommandsSeen.some(
          (v) =>
            v.command === 'pnpm protocol:check' &&
            v.safeCommands.includes('pnpm protocol:check') &&
            v.safeCommands.includes('pnpm typecheck'),
        ),
      ).toBe(true);

      const decideMergeRes = await apiJson<{ ok: boolean; status: string }>(
        `/api/approvals/${pendingApprovalId}/decide`,
        {
          method: 'POST',
          body: { decision: 'allow_once' },
        },
      );
      expect(decideMergeRes.status).toBe(200);
      expect(decideMergeRes.data.status).toBe('allowed');

      const afterApprovedMerge = await apiJson<{
        runs: Array<{ id: string; status: string; mergedCommitSha: string | null }>;
      }>(`/api/learnings/projects/${projectId}/optimizer`);
      const manuallyMerged = afterApprovedMerge.data.runs.find((r) => r.id === reviewRunId);
      expect(manuallyMerged?.status).toBe('merged_manual');
      expect(manuallyMerged?.mergedCommitSha).toBe('cafe12345678');

      const pendingAfterMerge = await apiJson<{ items: Array<{ id: string }> }>(
        '/api/approvals?status=pending',
      );
      expect(pendingAfterMerge.data.items.some((a) => a.id === pendingApprovalId)).toBe(false);

      // Reject-with-note directly from self-optimization panel -> syncs linked approval to `denied`
      // and records rejection reason into `failureBlacklistCount`
      const rejectRunStart = await apiJson<{
        run: { id: string; candidateTaskId: string; sessionId: string };
      }>(`/api/learnings/projects/${projectId}/optimize-run`, {
        method: 'POST',
        body: { auditDimensionSlug: 'cloud-reliability' },
      });
      expect(rejectRunStart.status).toBe(201);

      hostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            hostId,
            taskId: rejectRunStart.data.run.candidateTaskId,
            sessionId: rejectRunStart.data.run.sessionId,
            seq: 8,
            eventType: 'status',
            payload: { status: 'idle', turn: 'completed' },
          }),
        ),
      );
      const beforeRejectOpt = await waitForOptRunStatus(projectId, rejectRunStart.data.run.id, [
        'review_ready',
        'auto_merged',
        'gate_failed',
      ]);
      const rejectTargetRun = beforeRejectOpt.data.runs.find(
        (r) => r.id === rejectRunStart.data.run.id,
      );
      expect(rejectTargetRun?.status).toBe('review_ready');
      const rejectLinkedApprovalId = rejectTargetRun?.gateReport?.pendingApprovalId;
      expect(rejectLinkedApprovalId).toBeTruthy();

      const rejectDisposeRes = await apiJson<{ run: { id: string; status: string; summary: string } }>(
        `/api/learnings/optimization-runs/${rejectRunStart.data.run.id}/dispose`,
        {
          method: 'POST',
          body: { action: 'discard', note: '暂不采用该重构方案，需保留原接口兼容' },
        },
      );
      expect(rejectDisposeRes.status).toBe(200);
      expect(rejectDisposeRes.data.run.status).toBe('discarded');
      expect(rejectDisposeRes.data.run.summary).toContain('暂不采用该重构方案');

      const [allApprovalsAfterReject, optAfterReject] = await Promise.all([
        apiJson<{ items: Array<{ id: string; status: string; decisionNote: string | null }> }>(
          '/api/approvals',
        ),
        apiJson<{ config: { failureBlacklistCount: number } }>(
          `/api/learnings/projects/${projectId}/optimizer`,
        ),
      ]);
      const syncedApproval = allApprovalsAfterReject.data.items.find(
        (a) => a.id === rejectLinkedApprovalId,
      );
      expect(syncedApproval?.status).toBe('denied');
      expect(syncedApproval?.decisionNote).toContain('暂不采用该重构方案');
      expect(optAfterReject.data.config.failureBlacklistCount).toBeGreaterThan(
        blacklistBeforeReject,
      );

      // 9e. Regression: an interrupted optimization session (e.g. host restart mid-run) MUST be
      //     automatically reconciled out of `running` so subsequent runs are never permanently deadlocked!
      const staleStart = await apiJson<{
        run: { id: string; candidateTaskId: string; sessionId: string; status: string };
      }>(`/api/learnings/projects/${projectId}/optimize-run`, { method: 'POST', body: {} });
      expect(staleStart.status).toBe(201);
      expect(staleStart.data.run.status).toBe('running');
      await server.dbHandle.executeRaw(
        `UPDATE sessions SET status = 'interrupted', ended_at = NOW() WHERE id = '${staleStart.data.run.sessionId}';`,
      );
      const afterReconcile = await apiJson<{
        runs: Array<{ id: string; status: string; summary: string }>;
      }>(`/api/learnings/projects/${projectId}/optimizer`);
      expect(afterReconcile.status).toBe(200);
      const reconciledStale = afterReconcile.data.runs.find((r) => r.id === staleStart.data.run.id);
      expect(reconciledStale?.status).toBe('gate_failed');
      expect(reconciledStale?.summary).toContain('重启中断');

      // Single-flight lock is released -> starting a brand new optimization run succeeds with a new ID
      const nextAfterReconcile = await apiJson<{
        run: { id: string; candidateTaskId: string; sessionId: string; status: string };
      }>(`/api/learnings/projects/${projectId}/optimize-run`, { method: 'POST', body: {} });
      expect(nextAfterReconcile.status).toBe(201);
      expect(nextAfterReconcile.data.run.id).not.toBe(staleStart.data.run.id);
      expect(nextAfterReconcile.data.run.status).toBe('running');

      // 9f. Regression: an async `optimization_review` pending approval attached to `t-evo-*`
      //     MUST NOT block subsequent manual/cron `POST /api/learnings/resident/scan` calls
      //     with `skipped_busy`, AND `extractSessionAssistantExcerpt` must prefer post-tool final text!
      hostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            hostId,
            taskId: nextAfterReconcile.data.run.candidateTaskId,
            sessionId: nextAfterReconcile.data.run.sessionId,
            seq: 9,
            eventType: 'message',
            payload: { role: 'assistant', text: '正在等待旧的中间进度…' },
          }),
        ),
      );
      hostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            hostId,
            taskId: nextAfterReconcile.data.run.candidateTaskId,
            sessionId: nextAfterReconcile.data.run.sessionId,
            seq: 10,
            eventType: 'tool_call',
            payload: { toolName: 'run_command', command: 'pnpm typecheck' },
          }),
        ),
      );
      hostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            hostId,
            taskId: nextAfterReconcile.data.run.candidateTaskId,
            sessionId: nextAfterReconcile.data.run.sessionId,
            seq: 11,
            eventType: 'message',
            payload: { role: 'assistant', text: '最终收口摘要：全部门禁已通过' },
          }),
        ),
      );
      hostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            hostId,
            taskId: nextAfterReconcile.data.run.candidateTaskId,
            sessionId: nextAfterReconcile.data.run.sessionId,
            seq: 12,
            eventType: 'status',
            payload: { status: 'idle', turn: 'completed' },
          }),
        ),
      );
      const settledFor9f = await waitForOptRunStatus(projectId, nextAfterReconcile.data.run.id, [
        'review_ready',
      ]);
      const run9f = settledFor9f.data.runs.find((r) => r.id === nextAfterReconcile.data.run.id);
      expect(run9f?.status).toBe('review_ready');
      expect(run9f?.gateReport?.aiSummary).toContain('最终收口摘要：全部门禁已通过');
      expect(run9f?.gateReport?.aiSummary).not.toContain('正在等待旧的中间进度');

      // Now trigger `POST /api/learnings/resident/scan` WHILE that `optimization_review` approval is pending!
      const scanWhileReviewPending = await apiJson<{
        ok: boolean;
        status: string;
        optimizationRunId?: string;
      }>('/api/learnings/resident/scan', { method: 'POST', body: { projectId } });
      expect(scanWhileReviewPending.status).toBe(201);
      expect(scanWhileReviewPending.data.status).toBe('woken');
      expect(scanWhileReviewPending.data.optimizationRunId).toBeTruthy();
      expect(scanWhileReviewPending.data.optimizationRunId).not.toBe(nextAfterReconcile.data.run.id);

      // 9g. Multi-host subscription parity: Windows DESKTOP-Q6CO5U9 Antigravity subscription can be
      //     used both as a cross-host fallback slot (evaluated against Windows quota & dispatching
      //     isolated worktree failover onto Windows) AND selected as Primary CC-AGENT optimizer
      //     (migrating cleanly to Windows `cc-agent` repo while persisting across reloads)!
      const winPair = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
        method: 'POST',
        body: { labelHint: 'DESKTOP-Q6CO5U9' },
      });
      const winExchanged = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: winPair.data.code,
          name: 'DESKTOP-Q6CO5U9',
          os: 'windows',
          arch: 'amd64',
          version: '0.4.29',
          defaultCloneRoot: 'E:\\githome',
        },
      });
      const winHostId = winExchanged.data.hostId;
      let winHostWs: WebSocket | null = null;
      const winStartedSessions: Array<{ harness?: string; model?: string; initialPrompt?: string }> = [];
      try {
        await new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`${server.wsUrl}/ws/host`, {
            headers: { authorization: `Bearer ${winExchanged.data.deviceToken}` },
          });
          winHostWs = ws;
          ws.on('open', () => {
            ws.send(
              JSON.stringify(
                createWSFrame('host.hello', {
                  hostId: winHostId,
                  name: 'DESKTOP-Q6CO5U9',
                  os: 'windows',
                  arch: 'amd64',
                  version: '0.4.29',
                  lastSeq: 0,
                  capabilities: [
                    'skills.catalog',
                    'learning.write',
                    'learning.write_global',
                    'session.steer',
                    'git.worktree.verify',
                  ],
                  clis: [
                    { kind: 'antigravity', installed: true, credentialPresent: true },
                    { kind: 'codex', installed: true, credentialPresent: true },
                  ],
                }),
              ),
            );
          });
          ws.on('message', (raw) => {
            const frame = JSON.parse(raw.toString()) as WSFrame;
            if (frame.type === 'cloud.welcome') {
              resolve();
              return;
            }
            if (frame.type === 'git.worktree.create') {
              const p = (frame.payload ?? {}) as { repoPath?: string; taskId?: string };
              ws.send(
                JSON.stringify(
                  createWSFrame(
                    'git.response',
                    {
                      ok: true,
                      data: {
                        worktreePath: `E:\\githome\\.cc-worktrees\\cc-agent-${p.taskId ?? 'wt'}`,
                        branchName: `agent/${p.taskId ?? 'wt'}`,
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
            if (frame.type === 'git.worktree.files') {
              ws.send(
                JSON.stringify(
                  createWSFrame('git.response', { ok: true, data: [] }, { id: frame.id }),
                ),
              );
              return;
            }
            if (frame.type === 'git.learning.write' || frame.type === 'git.worktree.read_file') {
              ws.send(
                JSON.stringify(
                  createWSFrame('git.response', { ok: true, data: {} }, { id: frame.id }),
                ),
              );
              return;
            }
            if (
              frame.type === 'session.start' ||
              frame.type === 'session.send' ||
              frame.type === 'session.steer'
            ) {
              const p = (frame.payload ?? {}) as {
                sessionId?: string;
                harness?: string;
                model?: string;
                initialPrompt?: string;
              };
              if (frame.type === 'session.start') {
                winStartedSessions.push({
                  harness: p.harness,
                  model: p.model,
                  initialPrompt: p.initialPrompt,
                });
              }
              ws.send(
                JSON.stringify(
                  createWSFrame(
                    'session.response',
                    { ok: true, data: { sessionId: p.sessionId ?? 'ses_win_mock', externalThreadId: 'ext_win_1' } },
                    { id: frame.id },
                  ),
                ),
              );
              return;
            }
            if (frame.type === 'skills.poll') {
              ws.send(
                JSON.stringify(
                  createWSFrame('skills.report', { hostId: winHostId, items: [] }, { id: frame.id }),
                ),
              );
              return;
            }
            if (frame.id) {
              const respType = frame.type.startsWith('session.') ? 'session.response' : 'git.response';
              ws.send(
                JSON.stringify(
                  createWSFrame(respType, { ok: true, data: {} }, { id: frame.id }),
                ),
              );
            }
          });
          ws.on('error', reject);
        });

        // Register Windows sibling `cc-agent` repository
        const winProjRes = await apiJson<{ id: string }>('/api/projects', {
          method: 'POST',
          body: {
            hostId: winHostId,
            name: 'cc-agent',
            repoPath: 'E:\\githome\\cc-agent',
            defaultBranch: 'main',
          },
        });
        expect(winProjRes.status).toBe(201);
        const winProjectId = winProjRes.data.id;

        // Mark primary host Claude exhausted (98%) & Windows Antigravity Gemini healthy (3%)
        await server.dbHandle.executeRaw(
          `INSERT INTO quota_states (id, host_id, harness, model_key, status, used_percent, source, detail_json, updated_at)
           VALUES
             ('q_mac_claude_9g', '${hostId}', 'claude', 'opus', 'exhausted', 98, 'active_rpc', '{}'::jsonb, NOW()),
             ('q_win_ag_gem_9g', '${winHostId}', 'antigravity', 'gemini-models', 'normal', 3, 'active_rpc', '{}'::jsonb, NOW())
           ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, used_percent = EXCLUDED.used_percent, updated_at = NOW();`,
        );

        // Save Windows Antigravity as fallback slot #2 on Mac's resident optimizer
        const fbSaveRes = await apiJson<{
          rotationChain?: {
            fallbackExecutors: Array<{ hostId?: string | null; hostName?: string | null; harness: string; model: string }>;
            slots: Array<{ slotIndex: number; hostId?: string | null; hostName?: string | null; healthy: boolean; usedPercent: number; isActiveCandidate: boolean }>;
            effectiveNext?: { hostId?: string | null; hostName?: string | null; harness: string; model: string; usedFallback: boolean } | null;
          };
        }>('/api/learnings/resident/executor', {
          method: 'POST',
          body: {
            projectId,
            fallbackExecutors: [
              {
                hostId: winHostId,
                harness: 'antigravity',
                channelId: null,
                model: 'gemini-4-neon',
                effort: 'high',
              },
            ],
            autoPoolFallbackEnabled: true,
          },
        });
        expect(fbSaveRes.status).toBe(200);
        expect(fbSaveRes.data.rotationChain?.fallbackExecutors[0]).toMatchObject({
          hostId: winHostId,
          hostName: 'DESKTOP-Q6CO5U9',
          harness: 'antigravity',
          model: 'gemini-4-neon',
        });
        expect(fbSaveRes.data.rotationChain?.slots[1]).toMatchObject({
          hostId: winHostId,
          hostName: 'DESKTOP-Q6CO5U9',
          healthy: true,
          usedPercent: 3,
          isActiveCandidate: true,
        });
        expect(fbSaveRes.data.rotationChain?.effectiveNext).toMatchObject({
          hostId: winHostId,
          hostName: 'DESKTOP-Q6CO5U9',
          harness: 'antigravity',
          model: 'gemini-4-neon',
          usedFallback: true,
        });

        // Clear the active 9f run so we can trigger a fresh isolated run that fails over to Windows!
        await server.dbHandle.executeRaw(
          `UPDATE project_optimization_runs SET status = 'discarded' WHERE project_id = '${projectId}' AND status IN ('running', 'verifying');`,
        );
        const failoverRunRes = await apiJson<{
          run: { id: string; hostId: string | null; harness: string; model: string; usedFallback: boolean };
        }>(`/api/learnings/projects/${projectId}/optimize-run`, {
          method: 'POST',
          body: { auditDimensionSlug: 'tests-and-memory-hygiene' },
        });
        expect(failoverRunRes.status).toBe(201);
        expect(failoverRunRes.data.run.hostId).toBe(winHostId);
        expect(failoverRunRes.data.run.harness).toBe('antigravity');
        expect(failoverRunRes.data.run.model).toBe('gemini-4-neon');
        expect(failoverRunRes.data.run.usedFallback).toBe(true);
        const failoverStart = winStartedSessions.find(
          (s) => s.harness === 'antigravity' && s.model === 'gemini-4-neon',
        );
        expect(failoverStart).toBeTruthy();
        // Verify dimension-4 sandbox prompt neutralizes `/learn` in header (preventing slash-command hijack)
        // and injects System-1 foundation context at most once (zero duplicate block).
        const failoverPrompt = failoverStart?.initialPrompt ?? '';
        expect(failoverPrompt).toContain('／learn');
        expect(failoverPrompt).not.toMatch(/(?:^|[\s(（【「“"'`、])\/learn(?![/.\w])/);
        expect(
          failoverPrompt.match(/### 底座驱动上下文（来自 System 1「自进化记忆底座」）/g)?.length ?? 0,
        ).toBe(1);

        // Switch Primary CC-AGENT optimizer directly to Windows DESKTOP-Q6CO5U9 Antigravity
        const switchWinPrimary = await apiJson<{
          project: { id: string; hostId: string; hostName?: string | null };
          task: { hostId: string; hostName?: string | null; harness: string; model: string };
        }>('/api/learnings/resident/executor', {
          method: 'POST',
          body: {
            projectId,
            hostId: winHostId,
            harness: 'antigravity',
            channelId: null,
            model: 'gemini-4-neon',
            effort: 'high',
          },
        });
        expect(switchWinPrimary.status).toBe(200);
        expect(switchWinPrimary.data.project.id).toBe(winProjectId);
        expect(switchWinPrimary.data.project.hostId).toBe(winHostId);
        expect(switchWinPrimary.data.project.hostName).toBe('DESKTOP-Q6CO5U9');
        expect(switchWinPrimary.data.task.harness).toBe('antigravity');
        expect(switchWinPrimary.data.task.model).toBe('gemini-4-neon');

        // Reloading GET /api/learnings/self-optimization (without projectId) must remember Windows `cc-agent`!
        const reloadedSelfOpt = await apiJson<{
          project: { id: string; hostId: string; hostName?: string | null } | null;
          task: { id: string; hostId: string } | null;
          projectConfig?: { disposalPolicy: string; enabled: boolean; residentTaskId?: string | null } | null;
        }>('/api/learnings/self-optimization');
        expect(reloadedSelfOpt.status).toBe(200);
        expect(reloadedSelfOpt.data.project?.id).toBe(winProjectId);
        expect(reloadedSelfOpt.data.project?.hostId).toBe(winHostId);
        expect(reloadedSelfOpt.data.projectConfig?.disposalPolicy).toBe('review_card');
        expect(reloadedSelfOpt.data.projectConfig?.enabled).toBe(true);
        expect(reloadedSelfOpt.data.projectConfig?.residentTaskId).toBe(reloadedSelfOpt.data.task?.id);

        // Strict Selected-Host Pinning: after switching to Windows with NO Mac fallback slot,
        // if Windows disconnects, optimize-run on Windows project MUST fail rather than silently jumping to Mac!
        const clearFbRes = await apiJson('/api/learnings/resident/executor', {
          method: 'POST',
          body: {
            projectId: winProjectId,
            fallbackExecutors: [],
            autoPoolFallbackEnabled: true,
          },
        });
        expect(clearFbRes.status).toBe(200);

        winHostWs?.close();
        winHostWs = null;
        await new Promise((r) => setTimeout(r, 150));

        const offlinePinnedRes = await apiJson<{ error?: string }>(
          `/api/learnings/projects/${winProjectId}/optimize-run`,
          { method: 'POST', body: {} },
        );
        expect(offlinePinnedRes.status).toBe(400);
        expect(offlinePinnedRes.data.error).toContain('offline');
      } finally {
        winHostWs?.close();
      }

      // 9h. Project Optimizer 6-Boundary Guards: transient getDiff error preserves sandbox,
      //     dispose enforces 4-Gate + single-flight lock, and launch failure cleans leaked worktree.
      try {
        await server.dbHandle.executeRaw(
          `UPDATE quota_states SET status = 'normal', used_percent = 5 WHERE host_id = '${hostId}';`,
        );
        mockVerifyShouldPass = true;
        mockDiffError = 'Host RPC git.worktree.diff timed out after 15000ms';
        const diffErrRunStart = await apiJson<{
          run: { id: string; candidateTaskId: string; sessionId: string; branchName: string };
        }>(`/api/learnings/projects/${secondProjectId}/optimize-run`, { method: 'POST', body: {} });
        expect(diffErrRunStart.status).toBe(201);

        const bypassMergeRes = await apiJson<{ error?: string }>(
          `/api/learnings/optimization-runs/${diffErrRunStart.data.run.id}/dispose`,
          { method: 'POST', body: { action: 'merge' } },
        );
        expect(bypassMergeRes.status).toBe(400);
        expect(bypassMergeRes.data.error).toContain('禁止跳过门禁直接合入');

        const actionsBeforeDiffErr = finishedWorktreeActions.length;
        hostWs!.send(
          JSON.stringify(
            createWSFrame('host.event', {
              hostId,
              taskId: diffErrRunStart.data.run.candidateTaskId,
              sessionId: diffErrRunStart.data.run.sessionId,
              seq: 13,
              eventType: 'status',
              payload: { status: 'idle', turn: 'completed' },
            }),
          ),
        );
        const afterDiffErr = await waitForOptRunStatus(secondProjectId, diffErrRunStart.data.run.id, [
          'review_ready', 'clean_noop', 'gate_failed',
        ]);
        const heldRun = afterDiffErr.data.runs.find((r) => r.id === diffErrRunStart.data.run.id);
        expect(heldRun?.status).toBe('review_ready');
        expect(heldRun?.summary).toContain('获取沙箱 Diff 异常');
        expect((heldRun?.gateReport?.gate1Diff as { infraError?: boolean } | undefined)?.infraError).toBe(true);
        // Verify candidate CLI session was proactively closed on turn settlement (releasing Windows NTFS worktree locks!)
        expect(
          closedSessionsSeen.some(
            (c) =>
              c.taskId === diffErrRunStart.data.run.candidateTaskId &&
              c.sessionId === diffErrRunStart.data.run.sessionId,
          ),
        ).toBe(true);
        expect(
          finishedWorktreeActions
            .slice(actionsBeforeDiffErr)
            .filter((a) => a.branchName === diffErrRunStart.data.run.branchName),
        ).toHaveLength(0);

        // Unverified infraError diff MUST reject manual merge (4-Gate integrity), while allowing discard.
        const blockedInfraMerge = await apiJson<{ error?: string }>(
          `/api/learnings/optimization-runs/${diffErrRunStart.data.run.id}/dispose`,
          { method: 'POST', body: { action: 'merge' } },
        );
        expect(blockedInfraMerge.status).toBe(400);
        expect(blockedInfraMerge.data.error).toContain('沙箱 Diff 尚未核验');

        const discardInfraHeld = await apiJson<{ run?: { status: string } }>(
          `/api/learnings/optimization-runs/${diffErrRunStart.data.run.id}/dispose`,
          { method: 'POST', body: { action: 'discard' } },
        );
        expect(discardInfraHeld.status).toBe(200);
        expect(discardInfraHeld.data.run?.status).toBe('discarded');

        // Single-flight merge lock on a Gate-verified `review_ready` run: concurrent merges return [200, 400].
        mockDiffError = null;
        await apiJson(`/api/learnings/projects/${secondProjectId}/optimizer`, {
          method: 'POST',
          body: { disposalPolicy: 'review_card' },
        });
        const lockRunStart = await apiJson<{
          run: { id: string; candidateTaskId: string; sessionId: string; branchName: string };
        }>(`/api/learnings/projects/${secondProjectId}/optimize-run`, { method: 'POST', body: {} });
        expect(lockRunStart.status).toBe(201);
        hostWs!.send(
          JSON.stringify(
            createWSFrame('host.event', {
              hostId,
              taskId: lockRunStart.data.run.candidateTaskId,
              sessionId: lockRunStart.data.run.sessionId,
              seq: 14,
              eventType: 'status',
              payload: { status: 'idle', turn: 'completed' },
            }),
          ),
        );
        const lockReady = await waitForOptRunStatus(secondProjectId, lockRunStart.data.run.id, [
          'review_ready', 'auto_merged', 'gate_failed',
        ]);
        expect(lockReady.data.runs.find((r) => r.id === lockRunStart.data.run.id)?.status).toBe('review_ready');

        mockFinishDelayMs = 120;
        const mergeCountBefore = finishedWorktreeActions.filter(
          (a) => a.action === 'merge' && a.branchName === lockRunStart.data.run.branchName,
        ).length;
        const [mergeA, mergeB] = await Promise.all([
          apiJson<{ run?: { status: string }; error?: string }>(
            `/api/learnings/optimization-runs/${lockRunStart.data.run.id}/dispose`,
            { method: 'POST', body: { action: 'merge' } },
          ),
          apiJson<{ run?: { status: string }; error?: string }>(
            `/api/learnings/optimization-runs/${lockRunStart.data.run.id}/dispose`,
            { method: 'POST', body: { action: 'merge' } },
          ),
        ]);
        mockFinishDelayMs = 0;
        expect([mergeA.status, mergeB.status].sort((a, b) => a - b)).toEqual([200, 400]);
        expect(mergeA.status === 400 ? mergeA.data.error : mergeB.data.error).toContain('正在处理中');
        expect(
          finishedWorktreeActions.filter(
            (a) => a.action === 'merge' && a.branchName === lockRunStart.data.run.branchName,
          ).length - mergeCountBefore,
        ).toBe(1);
        await apiJson(`/api/learnings/projects/${secondProjectId}/optimizer`, {
          method: 'POST',
          body: { disposalPolicy: 'auto_merge_low_risk' },
        });

        const discardsBeforeLaunchFail = finishedWorktreeActions.filter((a) => a.action === 'discard').length;
        mockSessionStartError = 'simulated CLI launch crash after worktree creation';
        const failedLaunch = await apiJson<{ error?: string }>(
          `/api/learnings/projects/${secondProjectId}/optimize-run`,
          { method: 'POST', body: {} },
        );
        mockSessionStartError = null;
        expect(failedLaunch.status).toBe(400);
        expect(failedLaunch.data.error).toContain('simulated CLI launch crash');
        expect(finishedWorktreeActions.filter((a) => a.action === 'discard').length).toBe(
          discardsBeforeLaunchFail + 1,
        );
      } finally {
        mockDiffError = null;
        mockSessionStartError = null;
        mockFinishDelayMs = 0;
      }
    });

    it('detaches untracked node_modules & nested @cc-agent/protocol symlinks while preserving git-tracked symlinks and main-repo files', async () => {
      const fs = await import('node:fs');
      const path = await import('node:path');
      const { execFileSync } = await import('node:child_process');
      const os = await import('node:os');
      const { WINDOWS_DETACH_UNTRACKED_JUNCTIONS_VERIFY_CMD, isHostVersionBelow } = await import(
        '../src/tasks/service.js'
      );

      // Must satisfy cc-host VerifyWorktreeCommand and Windows Go cmd.exe /c safety rules
      // (zero double quotes, zero spaces in the -e token, zero `=` padding, zero blocked patterns)
      expect(
        WINDOWS_DETACH_UNTRACKED_JUNCTIONS_VERIFY_CMD.startsWith("node -e eval(Buffer.from('"),
      ).toBe(true);
      expect(WINDOWS_DETACH_UNTRACKED_JUNCTIONS_VERIFY_CMD.split(' ')).toHaveLength(3);
      for (const bad of ['`', '$(', '>', '<', '\n', '\r', ';', '&', '|', '!', '%', '"', '=']) {
        expect(WINDOWS_DETACH_UNTRACKED_JUNCTIONS_VERIFY_CMD.includes(bad)).toBe(false);
      }
      expect(
        /(?:\brm\s+|\bgit\s+|\bsudo\b|\blaunchctl\b|\bsystemctl\b|\bsc\.exe\b|\breg\s+|\b(?:curl|wget)\b|\b(?:npm|pnpm|yarn)\s+|\bpip3?\s+install\b)/i.test(
          WINDOWS_DETACH_UNTRACKED_JUNCTIONS_VERIFY_CMD,
        ),
      ).toBe(false);

      expect(isHostVersionBelow('0.4.29', '0.4.30')).toBe(true);
      expect(isHostVersionBelow('v0.4.29', '0.4.30')).toBe(true);
      expect(isHostVersionBelow('0.4.30', '0.4.30')).toBe(false);
      expect(isHostVersionBelow('0.4.31', '0.4.30')).toBe(false);

      const jsArg = WINDOWS_DETACH_UNTRACKED_JUNCTIONS_VERIFY_CMD.slice('node -e '.length);
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-win-junc-detach-'));
      try {
        const repoProtoDir = path.join(tmp, 'repo', 'packages', 'protocol');
        fs.mkdirSync(repoProtoDir, { recursive: true });
        const protoPkg = path.join(repoProtoDir, 'package.json');
        fs.writeFileSync(protoPkg, '{"name":"@cc-agent/protocol"}', 'utf8');

        const repoCloudNm = path.join(tmp, 'repo', 'apps', 'cloud', 'node_modules', '@cc-agent');
        fs.mkdirSync(repoCloudNm, { recursive: true });
        fs.symlinkSync(repoProtoDir, path.join(repoCloudNm, 'protocol'));

        const repoSharedCache = path.join(tmp, 'repo', '.shared_cache');
        fs.mkdirSync(repoSharedCache, { recursive: true });
        const cacheSentinel = path.join(repoSharedCache, 'data.bin');
        fs.writeFileSync(cacheSentinel, 'ok', 'utf8');

        // Case 1: v0.4.29 outer node_modules symlink + untracked shared symlink + git-tracked symlink
        const wt1 = path.join(tmp, 'wt1');
        fs.mkdirSync(path.join(wt1, 'apps', 'cloud'), { recursive: true });
        execFileSync('git', ['init', '-q'], { cwd: wt1 });
        fs.writeFileSync(path.join(wt1, 'target.txt'), 'hello', 'utf8');
        fs.symlinkSync('target.txt', path.join(wt1, 'tracked_link.txt'));
        execFileSync('git', ['add', 'target.txt', 'tracked_link.txt'], { cwd: wt1 });
        fs.symlinkSync(
          path.join(tmp, 'repo', 'apps', 'cloud', 'node_modules'),
          path.join(wt1, 'apps', 'cloud', 'node_modules'),
        );
        fs.symlinkSync(repoSharedCache, path.join(wt1, '.shared_cache'));

        execFileSync(process.execPath, ['-e', jsArg], { cwd: wt1 });
        expect(fs.existsSync(path.join(wt1, 'tracked_link.txt'))).toBe(true);
        expect(() => fs.lstatSync(path.join(wt1, 'apps', 'cloud', 'node_modules'))).toThrow();
        expect(() => fs.lstatSync(path.join(wt1, '.shared_cache'))).toThrow();
        expect(fs.lstatSync(path.join(repoCloudNm, 'protocol')).isSymbolicLink()).toBe(true);
        expect(fs.existsSync(protoPkg)).toBe(true);
        expect(fs.existsSync(cacheSentinel)).toBe(true);

        // Case 2: v0.4.30 per-entry mirrored workspace symlink (wt2/apps/cloud/node_modules/@cc-agent/protocol)
        const wt2 = path.join(tmp, 'wt2');
        fs.mkdirSync(path.join(wt2, 'apps', 'cloud', 'node_modules', '@cc-agent'), { recursive: true });
        execFileSync('git', ['init', '-q'], { cwd: wt2 });
        fs.symlinkSync(repoProtoDir, path.join(wt2, 'apps', 'cloud', 'node_modules', '@cc-agent', 'protocol'));

        execFileSync(process.execPath, ['-e', jsArg], { cwd: wt2 });
        expect(() =>
          fs.lstatSync(path.join(wt2, 'apps', 'cloud', 'node_modules', '@cc-agent', 'protocol')),
        ).toThrow();
        expect(fs.existsSync(protoPkg)).toBe(true);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('keeps Windows mounts through merge, verifies before discard, and skips pre-detach for main_dir/POSIX', async () => {
      const { TaskService, WINDOWS_DETACH_UNTRACKED_JUNCTIONS_VERIFY_CMD } = await import(
        '../src/tasks/service.js'
      );
      const { hosts: hostsTable, projects: projectsTable, tasks: tasksTable } = await import(
        '../src/db/schema.js'
      );

      const calls: Array<{ type: string; payload: Record<string, unknown> }> = [];
      let verifyResult: { ok: boolean; exitCode: number; output: string } = {
        ok: true,
        exitCode: 0,
        output: '',
      };

      const fakeHub = {
        onHostOnline: () => {},
        isHostOnline: () => true,
        hasHostCapability: (_hostId: string, cap: string) =>
          cap === 'git.worktree.verify' || cap === 'git.worktree.push_deploy',
        broadcastToClients: () => {},
        requestHost: async (_hostId: string, frame: { type: string; payload: Record<string, unknown> }) => {
          calls.push({ type: frame.type, payload: frame.payload });
          if (frame.type === 'git.worktree.verify') {
            return verifyResult;
          }
          if (frame.payload.action === 'guarded_check_root') {
            return { rootExists: true };
          }
          return { action: frame.payload.action, commitSha: 'pre1234', mergedHead: 'mrg5678', cleaned: true };
        },
      };

      const svc = new TaskService(server.dbHandle.db, fakeHub as never);
      const winHostId = 'hst_win_junc_guard';
      const macHostId = 'hst_mac_junc_guard';
      const now = new Date();
      await server.dbHandle.db.insert(hostsTable).values([
        {
          id: winHostId,
          name: 'WIN-GUARD',
          os: 'windows',
          arch: 'amd64',
          version: '0.4.29',
          online: true,
          tokenHash: 'hash_win_guard',
          createdAt: now,
        },
        {
          id: macHostId,
          name: 'MAC-GUARD',
          os: 'darwin',
          arch: 'arm64',
          version: '0.4.29',
          online: true,
          tokenHash: 'hash_mac_guard',
          createdAt: now,
        },
      ]);

      const winProjId = 'prj_win_junc_guard';
      const macProjId = 'prj_mac_junc_guard';
      await server.dbHandle.db.insert(projectsTable).values([
        {
          id: winProjId,
          hostId: winHostId,
          name: 'cc-agent',
          repoPath: 'E:\\githome\\cc-agent',
          defaultBranch: 'main',
          createdAt: now,
          updatedAt: now,
        },
        {
          id: macProjId,
          hostId: macHostId,
          name: 'cc-agent',
          repoPath: '/Users/gordon/githome/CC-AGENT',
          defaultBranch: 'main',
          createdAt: now,
          updatedAt: now,
        },
      ]);

      const [winTask] = await server.dbHandle.db
        .insert(tasksTable)
        .values({
          id: 'tsk_win_merge_guard',
          projectId: winProjId,
          hostId: winHostId,
          title: 'win merge guard',
          description: '',
          mode: 'worktree',
          baseBranch: 'main',
          branchName: 'agent/tsk_win_merge_guard',
          worktreePath: 'E:\\githome\\.cc-worktrees\\cc-agent-tsk_win_merge_guard',
          status: 'running',
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      // 1. A legacy host cannot merge safely while keeping dependencies mounted.
      calls.length = 0;
      await expect(svc.finishTask(winTask!, 'merge', 'feat: guard', 'test')).rejects.toThrow(/cc-host < 0\.4\.30/);
      expect(calls).toEqual([]);
      await server.dbHandle.db.update(hostsTable).set({ version: '0.4.30' }).where(eq(hostsTable.id, winHostId));
      const mergeOut = await svc.finishTask(winTask!, 'merge', 'feat: guard', 'test');
      expect(calls.map((c) => `${c.type}:${String(c.payload.action ?? 'verify')}`)).toEqual([
        'git.worktree.finish:guarded_merge',
      ]);
      expect(mergeOut.result.commitSha).toBe('pre1234');
      expect(mergeOut.result.mergedHead).toBe('mrg5678');

      // 2. Check the root before entering the worktree for pre-detach.
      calls.length = 0;
      await svc.finishTask(winTask!, 'discard', undefined, 'test');
      expect(calls.map((c) => `${c.type}:${String(c.payload.action ?? 'verify')}`)).toEqual([
        'git.worktree.finish:guarded_check_root',
        'git.worktree.verify:verify',
        'git.worktree.finish:guarded_discard',
      ]);
      expect(calls[1]!.payload.command).toBe(WINDOWS_DETACH_UNTRACKED_JUNCTIONS_VERIFY_CMD);
      expect(calls[1]!.payload.safeCommands).toEqual(['node -e']);

      // 3. A non-zero exit code blocks discard even on cc-host >= 0.4.30.
      calls.length = 0;
      verifyResult = { ok: false, exitCode: 2, output: 'junction remained attached' };
      await expect(svc.finishTask(winTask!, 'discard', undefined, 'test')).rejects.toThrow(
        /NTFS junction pre-detach failed \(exitCode=2/,
      );
      expect(calls.map((c) => c.type)).toEqual(['git.worktree.finish', 'git.worktree.verify']);
      verifyResult = { ok: true, exitCode: 0, output: '' };

      // 4. Skips pre-detach on main_dir even on Windows
      const [winMainTask] = await server.dbHandle.db
        .insert(tasksTable)
        .values({
          id: 'tsk_win_maindir_guard',
          projectId: winProjId,
          hostId: winHostId,
          title: 'win maindir',
          description: '',
          mode: 'main_dir',
          baseBranch: 'main',
          branchName: 'main',
          worktreePath: 'E:\\githome\\cc-agent',
          status: 'running',
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      calls.length = 0;
      await svc.finishTask(winMainTask!, 'discard', undefined, 'test');
      expect(calls.map((c) => `${c.type}:${String(c.payload.action ?? '')}`)).toEqual([
        'git.worktree.finish:discard',
      ]);

      // 5. Skips pre-detach on POSIX macOS worktrees
      const [macTask] = await server.dbHandle.db
        .insert(tasksTable)
        .values({
          id: 'tsk_mac_merge_guard',
          projectId: macProjId,
          hostId: macHostId,
          title: 'mac merge',
          description: '',
          mode: 'worktree',
          baseBranch: 'main',
          branchName: 'agent/tsk_mac_merge_guard',
          worktreePath: '/Users/gordon/githome/.cc-worktrees/cc-agent-tsk_mac_merge_guard',
          status: 'running',
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      calls.length = 0;
      await svc.finishTask(macTask!, 'merge', 'feat: mac', 'test');
      expect(calls.map((c) => `${c.type}:${String(c.payload.action ?? '')}`)).toEqual([
        'git.worktree.finish:merge',
      ]);
    });

    it('rescues ACP released broad-discovery & sandbox-repair runs in reconcileStaleRuns and releases claimed findings on orphaned verifying runs', async () => {
      const { eq: eqOp } = await import('drizzle-orm');
      const {
        hostEvents: hostEventsTable,
        projectOptimizationFindings: findingsTable,
        projectOptimizationRuns: runsTable,
        projects: projectsTable,
        sessions: sessionsTable,
        tasks: tasksTable,
      } = await import('../src/db/schema.js');
      const {
        BROAD_DISCOVERY_DIMENSION,
        canonicalProjectRepoKey,
        PROJECT_DISCOVERY_ROLE,
        PROJECT_OPTIMIZER_ROLE,
        PROJECT_OPTIMIZER_SOURCE,
      } = await import('../src/learning/projectOptimizer.js');

      const db = server.dbHandle.db;
      const recProjId = 'prj_acp_released_reconcile';
      const staleTs = new Date(Date.now() - 10 * 60_000);
      await db.insert(projectsTable).values({
        id: recProjId,
        hostId,
        name: 'acp-reconcile-repo',
        repoPath: '/tmp/acp-reconcile-repo',
        defaultBranch: 'main',
        safeCommandsJson: [],
        createdAt: staleTs,
        updatedAt: staleTs,
      });
      const ensureCfgRes = await apiJson(`/api/learnings/projects/${recProjId}/optimizer`, {
        method: 'POST',
        body: {
          enabled: false,
          disposalPolicy: 'auto_merge_low_risk',
          executionMode: 'isolated_worktree',
          verifyCommands: ['pnpm typecheck'],
        },
      });
      expect(ensureCfgRes.status).toBe(200);
      const repoKey = canonicalProjectRepoKey({
        name: 'acp-reconcile-repo',
        repoPath: '/tmp/acp-reconcile-repo',
      });

      // 1. Orphaned `verifying` run whose candidateTask was deleted (`ON DELETE SET NULL` -> candidateTaskId: null)
      //    MUST release claimed `in_progress` findings instead of leaking them permanently!
      const orphanRunId = 'por_orphan_verifying_lock';
      const leakedFindingId = 'pof_orphan_verifying_lock';
      await db.insert(runsTable).values({
        id: orphanRunId,
        projectId: recProjId,
        hostId,
        candidateTaskId: null,
        sessionId: null,
        auditDimension: 'cloud-reliability',
        harness: 'antigravity',
        model: 'gemini-4-neon',
        status: 'verifying',
        disposalPolicy: 'auto_merge_low_risk',
        gateReportJson: { runKind: 'sandbox_repair', claimedFindingIds: [leakedFindingId] },
        summary: '验证中',
        createdAt: staleTs,
      });
      await db.insert(findingsTable).values({
        id: leakedFindingId,
        projectId: recProjId,
        canonicalRepoKey: repoKey,
        fingerprint: 'fp_orphan_verifying_lock',
        auditDimension: 'cloud-reliability',
        surface: 'boundary',
        disposalTrack: 'auto_fix',
        severity: 'high',
        title: '孤儿 verifying 锁释放回归',
        description: '重启对账应自动释放 in_progress 认领锁',
        evidence: 'projectOptimizer.ts:reconcileStaleRuns',
        filePathsJson: ['src/billing/retry.ts'],
        status: 'in_progress',
        claimedRunId: orphanRunId,
        attemptCount: 1,
        createdAt: staleTs,
        updatedAt: staleTs,
      });

      const triggerReconcile1 = await apiJson(`/api/learnings/projects/${recProjId}/optimizer`);
      expect(triggerReconcile1.status).toBe(200);
      const [orphanAfter] = await db.select().from(runsTable).where(eqOp(runsTable.id, orphanRunId));
      const [releasedFinding] = await db.select().from(findingsTable).where(eqOp(findingsTable.id, leakedFindingId));
      expect(orphanAfter?.status).toBe('gate_failed');
      expect(releasedFinding?.status).toBe('open');
      expect(releasedFinding?.claimedRunId).toBeNull();

      // 2. Broad-discovery ACP session converted to `status = 'released'` after 90s idle timeout
      //    MUST still ingest `<OPTIMIZATION_FINDINGS_JSON>` instead of being discarded!
      const discTaskId = 'tsk_disc_acp_released';
      const discSesId = 'ses_disc_acp_released';
      const discRunId = 'por_disc_acp_released';
      await db.insert(tasksTable).values({
        id: discTaskId,
        projectId: recProjId,
        hostId,
        title: 'ACP released discovery',
        description: '',
        mode: 'main_dir',
        baseBranch: 'main',
        branchName: 'main',
        worktreePath: '/tmp/acp-reconcile-repo',
        harness: 'antigravity',
        model: 'gemini-4-neon',
        status: 'review',
        source: PROJECT_OPTIMIZER_SOURCE,
        role: PROJECT_DISCOVERY_ROLE,
        createdAt: staleTs,
        updatedAt: staleTs,
      });
      await db.insert(sessionsTable).values({
        id: discSesId,
        taskId: discTaskId,
        hostId,
        harness: 'antigravity',
        model: 'gemini-4-neon',
        role: PROJECT_DISCOVERY_ROLE,
        status: 'released',
        startedAt: staleTs,
        endedAt: new Date(),
      });
      await db.insert(hostEventsTable).values({
        id: 'hev_disc_acp_released',
        hostId,
        seq: 88001,
        taskId: discTaskId,
        sessionId: discSesId,
        eventType: 'message',
        payloadJson: {
          role: 'assistant',
          text: '扫描完成。\n<OPTIMIZATION_FINDINGS_JSON>[{"title":"ACP released 扫描产物保留验证","description":"会话空闲90秒释放后仍须正常入池","evidence":"reconcileStaleRuns","filePaths":["src/index.ts"],"surface":"boundary","severity":"high","disposalTrack":"auto_fix"}]</OPTIMIZATION_FINDINGS_JSON>',
        },
      });
      await db.insert(runsTable).values({
        id: discRunId,
        projectId: recProjId,
        hostId,
        candidateTaskId: discTaskId,
        sessionId: discSesId,
        auditDimension: BROAD_DISCOVERY_DIMENSION,
        harness: 'antigravity',
        model: 'gemini-4-neon',
        status: 'running',
        disposalPolicy: 'auto_merge_low_risk',
        gateReportJson: { runKind: 'broad_discovery' },
        summary: '扫描中',
        createdAt: staleTs,
      });

      const triggerReconcile2 = await apiJson(`/api/learnings/projects/${recProjId}/optimizer`);
      expect(triggerReconcile2.status).toBe(200);
      for (let i = 0; i < 40; i++) {
        const [r] = await db.select().from(runsTable).where(eqOp(runsTable.id, discRunId));
        if (r?.status === 'clean_noop') break;
        await new Promise((res) => setTimeout(res, 25));
      }
      const [discAfter] = await db.select().from(runsTable).where(eqOp(runsTable.id, discRunId));
      expect(discAfter?.status).toBe('clean_noop');
      expect((discAfter?.gateReportJson as { discoveredFindingsCount?: number })?.discoveredFindingsCount).toBe(1);

      // 3. Sandbox-repair ACP session converted to `status = 'released'` MUST enter Gate 1–4 & auto-merge!
      const repTaskId = 'tsk_rep_acp_released';
      const repSesId = 'ses_rep_acp_released';
      const repRunId = 'por_rep_acp_released';
      await db.insert(tasksTable).values({
        id: repTaskId,
        projectId: recProjId,
        hostId,
        title: 'ACP released repair',
        description: '',
        mode: 'worktree',
        baseBranch: 'main',
        branchName: 'agent/tsk_rep_acp_released',
        worktreePath: '/tmp/wt/tsk_rep_acp_released',
        harness: 'antigravity',
        model: 'gemini-4-neon',
        status: 'review',
        source: PROJECT_OPTIMIZER_SOURCE,
        role: PROJECT_OPTIMIZER_ROLE,
        createdAt: staleTs,
        updatedAt: staleTs,
      });
      await db.insert(sessionsTable).values({
        id: repSesId,
        taskId: repTaskId,
        hostId,
        harness: 'antigravity',
        model: 'gemini-4-neon',
        role: PROJECT_OPTIMIZER_ROLE,
        status: 'released',
        startedAt: staleTs,
        endedAt: new Date(),
      });
      await db
        .update(findingsTable)
        .set({ status: 'in_progress', claimedRunId: repRunId })
        .where(eqOp(findingsTable.id, leakedFindingId));
      await db.insert(runsTable).values({
        id: repRunId,
        projectId: recProjId,
        hostId,
        candidateTaskId: repTaskId,
        sessionId: repSesId,
        auditDimension: 'cloud-reliability',
        branchName: 'agent/tsk_rep_acp_released',
        worktreePath: '/tmp/wt/tsk_rep_acp_released',
        harness: 'antigravity',
        model: 'gemini-4-neon',
        status: 'running',
        disposalPolicy: 'auto_merge_low_risk',
        gateReportJson: { runKind: 'sandbox_repair', claimedFindingIds: [leakedFindingId] },
        summary: '修复中',
        createdAt: staleTs,
      });

      mockVerifyShouldPass = true;
      mockDiffError = null;
      const triggerReconcile3 = await apiJson(`/api/learnings/projects/${recProjId}/optimizer`);
      expect(triggerReconcile3.status).toBe(200);
      for (let i = 0; i < 60; i++) {
        const [r] = await db.select().from(runsTable).where(eqOp(runsTable.id, repRunId));
        if (r?.status === 'auto_merged' || r?.status === 'review_ready' || r?.status === 'gate_failed') break;
        await new Promise((res) => setTimeout(res, 30));
      }
      const [repAfter] = await db.select().from(runsTable).where(eqOp(runsTable.id, repRunId));
      const [resolvedFinding] = await db.select().from(findingsTable).where(eqOp(findingsTable.id, leakedFindingId));
      expect(repAfter?.status).toBe('auto_merged');
      expect(resolvedFinding?.status).toBe('resolved');
      expect(resolvedFinding?.resolvedRunId).toBe(repRunId);

      // S-1: Autonomous background L5 sessions (learning_distiller / self_evolution_foundation)
      // calling MCP record_learning(apply: true) or manage_learning(action: 'apply') MUST be
      // hard-downgraded / blocked in code, never auto-applying rules to host disk.
      const l5TaskId = 'tsk_l5_distill_guard';
      const l5SesId = 'ses_l5_distill_guard';
      await db.insert(tasksTable).values({
        id: l5TaskId,
        projectId: recProjId,
        hostId,
        title: 'System 1 AI 洗炼测试',
        harness: 'codex',
        model: 'gpt-5.4',
        status: 'running',
        source: 'self_evolution_foundation',
        role: 'learning_distiller',
      });
      await db.insert(sessionsTable).values({
        id: l5SesId,
        taskId: l5TaskId,
        hostId,
        harness: 'codex',
        model: 'gpt-5.4',
        role: 'learning_distiller',
        status: 'running',
      });
      const writesBeforeL5 = writtenLearningFiles.length;
      const l5RecRes = await apiJson<{
        result: {
          structuredContent: {
            item: { id: string; status: string };
            downgradedToProposed?: boolean;
            downgradeReason?: string;
            sync?: { writtenToHost?: boolean };
          };
        };
      }>('/api/mcp/host', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${deviceToken}`,
          'x-cc-task-id': l5TaskId,
          'x-cc-session-id': l5SesId,
        },
        body: {
          jsonrpc: '2.0',
          id: 901,
          method: 'tools/call',
          params: {
            name: 'record_learning',
            arguments: {
              scope: 'global',
              category: 'defect_guardrail',
              kind: 'rule',
              slug: 'l5-autonomous-must-propose',
              title: 'L5 自动洗炼必须先进待审批',
              contentMarkdown: '# Propose Only\n- Never auto-apply from L5 distiller.',
              apply: true,
            },
          },
        },
      });
      expect(l5RecRes.status).toBe(200);
      expect(l5RecRes.data.result.structuredContent.item.status).toBe('proposed');
      expect(l5RecRes.data.result.structuredContent.downgradedToProposed).toBe(true);
      expect(l5RecRes.data.result.structuredContent.downgradeReason).toBe('l5_propose_only_guard');
      expect(writtenLearningFiles.length).toBe(writesBeforeL5);

      const l5ProposedId = l5RecRes.data.result.structuredContent.item.id;
      const l5ManageApply = await apiJson<{
        result: {
          structuredContent: { ok: boolean; blocked?: boolean; code?: string };
        };
      }>('/api/mcp/host', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${deviceToken}`,
          'x-cc-task-id': l5TaskId,
          'x-cc-session-id': l5SesId,
        },
        body: {
          jsonrpc: '2.0',
          id: 902,
          method: 'tools/call',
          params: {
            name: 'manage_learning',
            arguments: { action: 'apply', id: l5ProposedId },
          },
        },
      });
      expect(l5ManageApply.status).toBe(200);
      expect(l5ManageApply.data.result.structuredContent.ok).toBe(false);
      expect(l5ManageApply.data.result.structuredContent.blocked).toBe(true);
      expect(l5ManageApply.data.result.structuredContent.code).toBe('L5_PROPOSE_ONLY_BLOCKED');

      // Human approval via Web UI REST endpoint succeeds and promotes to applied
      const humanApplyRes = await apiJson<{ item: { id: string; status: string } }>(
        `/api/learnings/${l5ProposedId}/apply`,
        { method: 'POST', body: {} },
      );
      expect(humanApplyRes.status).toBe(200);
      expect(humanApplyRes.data.item.status).toBe('applied');
    });
  });
});
