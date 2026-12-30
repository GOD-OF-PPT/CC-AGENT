import { createHash } from 'node:crypto';
import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { CC_AGENT_BUILTIN_L3_ATOMIC_SLICES } from '../src/learning/featureTree.js';
import {
  MAX_EPIC_SLICES,
  MAX_PLAN_ALLOWED_PROD_FILES,
  MAX_TESTER_REWORK_ROUNDS,
  buildArchitectRolePrompt,
  buildEpicPipelineContext,
  buildImplementerRolePrompt,
  buildReviewerRolePrompt,
  buildScannerRolePrompt,
  buildTesterRolePrompt,
  capPlanAllowedFiles,
  containsAnyMultiAgentTag,
  createInitialEpicSliceReceipts,
  createInitialPipelineStages,
  parseEvolverFeedbackFromText,
  parsePlanSpecFromText,
  parseReviewVerdictFromText,
  parseScanReportFromText,
  parseTestVerdictFromText,
  repairUnclosedTrailingDelimiters,
  resolveActiveSlicePlanSpec,
  updatePipelineStage,
} from '../src/learning/multiAgentPipeline.js';
import {
  evolverRuleSlug,
  independentLearningSources,
  ProjectSelfOptimizationEngine,
  serializeProjectOptimizationRun,
} from '../src/learning/projectOptimizer.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';

function extractCookie(setCookie: string | null, name: string): string | null {
  if (!setCookie) return null;
  const match = setCookie.match(new RegExp(`${name}=([^;]+)`));
  return match ? `${name}=${match[1]}` : null;
}

describe('Optimizer v2 Hardening (O-1 through O-7)', () => {
  it('counts mixed registrations once, including ambiguous aliases and distinct remote owners', () => {
    const remote = { id: 'a', name: 'checkout', githubRepo: 'git@github.com:Acme/cc-agent.git' };
    const local = { id: 'b', name: 'Windows', repoPath: 'D:\\code\\CC-AGENT.git' };
    const copy = { id: 'c', repoPath: '/tmp/windows' };
    const other = { id: 'd', githubRepo: 'https://github.com/Other/cc-agent.git/' };
    expect(independentLearningSources([local, remote, copy, { id: 'unknown' }]).size).toBe(1);
    expect(independentLearningSources([copy, local, remote, other]).size).toBe(2);
    expect(independentLearningSources([remote, other, local, copy]).size).toBe(2);
    expect(independentLearningSources([local, { id: 'e', repoPath: '/tmp/different' }]).size).toBe(2);
  });

  it('keeps ASCII rule paths stable across historical approval and long common title prefixes', () => {
    const title = '六角色审核回归';
    const oldSlug = 'opt-6role-' + title;
    expect(evolverRuleSlug(title)).toBe(
      'opt-6role-' + createHash('sha256').update(oldSlug).digest('hex').slice(0, 20),
    );
    for (const sample of [title, '🔬', 'A'.repeat(100), '中文标题'.repeat(25)]) {
      expect(evolverRuleSlug(sample)).toMatch(/^opt-6role-[a-f0-9]{20}$/);
      expect(evolverRuleSlug(sample)).toBe(evolverRuleSlug(sample));
    }
    const prefix = '细节'.repeat(30);
    expect(evolverRuleSlug(prefix + '甲')).not.toBe(evolverRuleSlug(prefix + '乙'));
  });

  it('shares manual, timer and discovery initialization and releases the flight on failure', async () => {
    let reads = 0;
    const db = { select() { reads++; return this; }, from() { return this; },
      where() { return this; }, limit: async () => [] };
    const engine = new ProjectSelfOptimizationEngine({
      db, hub: {}, sessionService: {}, bridge: {},
    } as unknown as ConstructorParameters<typeof ProjectSelfOptimizationEngine>[0]);
    const opts = { projectId: 'one', actor: 'manual' };
    const attempts = await Promise.allSettled([
      engine.startIsolatedOptimizationRun(opts),
      engine.startIsolatedOptimizationRun({ ...opts, actor: 'system:timer' }),
      engine.startBroadDiscoveryScan(opts),
      engine.startBroadDiscoveryScan({ ...opts, projectId: 'two' }),
    ]);
    expect(attempts.every((entry) => entry.status === 'rejected')).toBe(true);
    expect(reads).toBe(2);
    await expect(engine.startBroadDiscoveryScan(opts)).rejects.toThrow('Target project not found');
    expect(reads).toBe(3);
  });

  it('rejects malformed closed verdict blocks before the retry handler can promote them', () => {
    const reviewer = { scopeOk: true, antiBandAidOk: true, issues: [] };
    const tester = { executedCommands: [], addedTests: [], issues: [] };
    for (const verdict of [undefined, null, 'ok', 'PASS | REWORK', ['PASS'], 1]) {
      expect(parseReviewVerdictFromText(
        '<REVIEW_VERDICT_JSON>' + JSON.stringify({ ...reviewer, verdict }) + '</REVIEW_VERDICT_JSON>',
      )).toBeNull();
      expect(parseTestVerdictFromText(
        '<TEST_VERDICT_JSON>' + JSON.stringify({ ...tester, verdict }) + '</TEST_VERDICT_JSON>',
      )).toBeNull();
    }
    for (const body of ['{}', '{"summary":"ok"}', '{"verdict":"PASS"}']) {
      expect(parseReviewVerdictFromText('<REVIEW_VERDICT_JSON>' + body + '</REVIEW_VERDICT_JSON>')).toBeNull();
      expect(parseTestVerdictFromText('<TEST_VERDICT_JSON>' + body + '</TEST_VERDICT_JSON>')).toBeNull();
    }
  });

  it('O-1/O-2/O-5/O-6/O-7 unit guards: unclosed brace repair, <=3 concrete/2-layer cap, hot-resume prompt, tester 0-budget guard, declarativeCheck validation, and cumulative stage telemetry', () => {
    // O-1: Droid-style missing single outer `}` before closing XML tag is conservatively repaired
    const droidMissingBrace =
      '已完成扫描\n<SCAN_REPORT_JSON>{"verdict":"NEEDS_OPTIMIZATION","healthScore":72,"summary":"发现 1 项问题","findings":[{"title":"预算截断","severity":"high","surface":"cloud","filePaths":["apps/cloud/src/context/service.ts"],"evidence":"service.ts:464","description":"中文截断"}]</SCAN_REPORT_JSON>';
    const repairedScan = parseScanReportFromText(droidMissingBrace);
    expect(repairedScan).toBeTruthy();
    expect(repairedScan?.verdict).toBe('NEEDS_OPTIMIZATION');
    expect(repairedScan?.findings).toHaveLength(1);
    expect(repairedScan?.findings[0]?.title).toBe('预算截断');

    // Mid-string truncation or >2 missing nesting levels MUST refuse to fabricate
    expect(repairUnclosedTrailingDelimiters('{"verdict":"NEEDS_OPTIMIZATION","summary":"unclosed')).toBeNull();
    expect(repairUnclosedTrailingDelimiters('{"a":{"b":{"c":1')).toBeNull();
    // Unclosed EOF / repaired JSON MUST validate schema and refuse truncated PASS or HEALTHY_NOOP
    expect(
      parseReviewVerdictFromText('<REVIEW_VERDICT_JSON>{"verdict":"PASS","summary":"checking'),
    ).toBeNull();
    expect(
      parseScanReportFromText('<SCAN_REPORT_JSON>{"verdict":"HEALTHY_NOOP"'),
    ).toBeNull();

    // O-1: containsAnyMultiAgentTag detects delimited tags only (never bare prose mentions)
    expect(containsAnyMultiAgentTag('<PLAN_SPEC_JSON>{}</PLAN_SPEC_JSON>')).toBe(true);
    expect(containsAnyMultiAgentTag('```REVIEW_VERDICT_JSON\n{}\n```')).toBe(true);
    expect(containsAnyMultiAgentTag('<EVOLVER_FEEDBACK_JSON>{}</EVOLVER_FEEDBACK_JSON>')).toBe(true);
    expect(containsAnyMultiAgentTag('已完成 PLAN_SPEC_JSON 核对，未发现问题')).toBe(false);
    expect(containsAnyMultiAgentTag('plain text without tags')).toBe(false);

    // O-2: capPlanAllowedFiles expands bare directory prefixes, limits to <=2 runtime layers and <=3 prod files
    expect(MAX_PLAN_ALLOWED_PROD_FILES).toBe(3);
    const slicePwa = CC_AGENT_BUILTIN_L3_ATOMIC_SLICES.find(
      (n) => n.nodeKey === 'observability.pwa-themes-modals.mobile-touch-sw-cache',
    )!;
    const expanded = capPlanAllowedFiles(
      ['apps/web/src/features/pwa/', 'apps/web/public/sw.js', 'apps/web/src/features/pwa/sw.test.ts'],
      {
        fallbackNode: slicePwa,
        scanFindings: [
          {
            filePaths: [
              'apps/web/src/features/pwa/swRegistration.ts',
              'apps/web/src/features/pwa/AddToHomeScreenGuide.tsx',
            ],
          },
        ],
        selectedFindingIndices: [0],
      },
    );
    expect(expanded).not.toContain('apps/web/src/features/pwa/');
    expect(expanded).toContain('apps/web/src/features/pwa/swRegistration.ts');
    expect(expanded).toContain('apps/web/public/sw.js');
    expect(expanded).toContain('apps/web/src/features/pwa/sw.test.ts');
    expect(expanded.filter((f) => !f.endsWith('.test.ts')).length).toBeLessThanOrEqual(3);

    // Unmatched bare dir alongside concrete file is dropped; selected finding files are preferred;
    // bare-dir-only fallback keeps at most 1 dir; maxProdFiles: 0 keeps only test files
    const droppedBareDir = capPlanAllowedFiles(
      ['apps/unknown/dir/', 'apps/cloud/src/mcp/routes.ts'],
      { fallbackNode: null },
    );
    expect(droppedBareDir).toEqual(['apps/cloud/src/mcp/routes.ts']);

    const preferredSelected = capPlanAllowedFiles(
      ['apps/cloud/src/learning/'],
      {
        fallbackNode: null,
        scanFindings: [
          { filePaths: ['apps/cloud/src/learning/unselected.ts'] },
          { filePaths: ['apps/cloud/src/learning/selected.ts'] },
        ],
        selectedFindingIndices: [1],
        maxProdFiles: 1,
      },
    );
    expect(preferredSelected).toEqual(['apps/cloud/src/learning/selected.ts']);

    const bareDirOnly = capPlanAllowedFiles(
      ['apps/unknown/a/', 'apps/unknown/b/'],
      { fallbackNode: null },
    );
    expect(bareDirOnly).toEqual(['apps/unknown/a/']);

    const zeroProdCap = capPlanAllowedFiles(
      ['apps/cloud/src/mcp/routes.ts', 'apps/cloud/test/mcp.test.ts'],
      { fallbackNode: null, maxProdFiles: 0 },
    );
    expect(zeroProdCap).toEqual(['apps/cloud/test/mcp.test.ts']);

    // 3-layer mega-plan (host + cloud + web) must be trimmed to <=2 layers and <=3 prod files
    const threeLayerPlan = parsePlanSpecFromText(
      `<PLAN_SPEC_JSON>${JSON.stringify({
        changeKind: 'bug_boundary',
        title: '三层跨仓大包裁剪测试',
        rootCause: 'test',
        antiBandAidCheck: 'test',
        allowedFiles: [
          'apps/cloud/src/models/routes.ts',
          'host/internal/adapters/manager.go',
          'apps/web/src/features/workbench/composer/ModelPicker.tsx',
          'apps/web/src/App.tsx',
        ],
        nonGoals: ['不跨三层'],
        sevenStateContract: 'ready',
        targetedTests: [],
      })}</PLAN_SPEC_JSON>`,
    );
    expect(threeLayerPlan).toBeTruthy();
    const layers = new Set(
      threeLayerPlan!.allowedFiles.map((f) =>
        f.startsWith('apps/web/') ? 'web' : f.startsWith('apps/cloud/') ? 'cloud' : 'host',
      ),
    );
    expect(layers.size).toBeLessThanOrEqual(2);
    expect(threeLayerPlan!.allowedFiles.length).toBeLessThanOrEqual(3);

    // O-5: Hot-resume Implementer prompt is lean and explicitly signals thread reuse
    const fakeNodeView = {
      id: 'v_test',
      projectId: 'prj_test',
      ...slicePwa,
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
    };
    const resumedImplPrompt = buildImplementerRolePrompt({
      projectName: 'CC-AGENT',
      branchName: 'agent/t-opt-1',
      featureNode: fakeNodeView,
      planSpec: threeLayerPlan!,
      reworkRound: 1,
      reworkSource: 'reviewer',
      reworkIssues: ['修复空值保护'],
      isResumedThread: true,
    });
    expect(resumedImplPrompt).toContain('热恢复返工');
    expect(resumedImplPrompt).toContain('修复空值保护');
    expect(resumedImplPrompt).not.toContain('### 阶段 ② 方案 Agent 批准的改动契约');

    // O-6: Tester 0-budget guard prompt + deferredFindings parsing
    expect(MAX_TESTER_REWORK_ROUNDS).toBe(1);
    const zeroBudgetTesterPrompt = buildTesterRolePrompt({
      projectName: 'CC-AGENT',
      featureNode: fakeNodeView,
      planSpec: threeLayerPlan!,
      touchedFiles: ['apps/cloud/src/models/routes.ts'],
      recommendedTestCommands: ['pnpm typecheck'],
      reworkRound: 2,
      remainingTesterReworkRounds: 0,
    });
    expect(zeroBudgetTesterPrompt).toContain('剩余测试返工机会：0 轮');
    expect(zeroBudgetTesterPrompt).toContain('deferredFindings');

    const parsedTestWithDeferred = parseTestVerdictFromText(
      `<TEST_VERDICT_JSON>${JSON.stringify({
        verdict: 'PASS',
        summary: '既有与本轮测试全绿',
        executedCommands: ['vitest'],
        addedTests: [],
        issues: [],
        deferredFindings: [
          {
            title: '补充中文句末标点斜杠中和用例',
            description: '后续单卡拓展标点集合',
            evidence: 'apps/cloud/src/context/ledger.ts:23',
            filePaths: ['apps/cloud/src/context/ledger.ts'],
            surface: 'tests',
            severity: 'low',
          },
        ],
      })}</TEST_VERDICT_JSON>`,
    );
    expect(parsedTestWithDeferred?.deferredFindings).toHaveLength(1);

    // O-7: Evolver declarativeCheck validation accepts safe regex and rejects nested-quantifier ReDoS
    const validEvolver = parseEvolverFeedbackFromText(
      `<EVOLVER_FEEDBACK_JSON>${JSON.stringify({
        nodeHealthScore: 94,
        summary: '已收敛',
        lessonTitle: '禁止直接绕过 safeRegex',
        lessonRootCause: '手写正则失控',
        lessonFixSummary: '统一经安全校验',
        lessonRuleMarkdown: '统一使用安全校验器',
        lessonDeclarativeCheck: {
          pathPrefix: 'apps/cloud/src/learning/',
          regex: 'limit\\(500\\)',
          reason: '禁止硬编码 500 条流式事件截断',
        },
        deferredFindings: [],
      })}</EVOLVER_FEEDBACK_JSON>`,
    );
    expect(validEvolver?.lessonDeclarativeCheck).toMatchObject({
      pathPrefix: 'apps/cloud/src/learning/',
      regex: 'limit\\(500\\)',
    });

    const redosEvolver = parseEvolverFeedbackFromText(
      `<EVOLVER_FEEDBACK_JSON>${JSON.stringify({
        nodeHealthScore: 91,
        summary: '已收敛',
        lessonTitle: '危险正则必须过滤',
        lessonRuleMarkdown: '保留文档教训但丢弃危险正则',
        lessonDeclarativeCheck: {
          pathPrefix: 'apps/cloud/src/',
          regex: '(a+)+$',
          reason: 'ReDoS',
        },
        deferredFindings: [],
      })}</EVOLVER_FEEDBACK_JSON>`,
    );
    expect(redosEvolver?.lessonTitle).toBe('危险正则必须过滤');
    expect(redosEvolver?.lessonDeclarativeCheck).toBeUndefined();
    expect(redosEvolver?.lessonDeclarativeCheckRejectedReason).toBeTruthy();

    // Non-string regex, path traversal, bounded-quantifier ReDoS, alternation ReDoS, and backreference ReDoS MUST all reject with reason
    for (const badCheck of [
      { pathPrefix: 'apps/cloud/src/', regex: {} as unknown as string, reason: 'non-string regex' },
      { pathPrefix: '../etc/passwd', regex: 'root', reason: 'path traversal' },
      { pathPrefix: 'apps/cloud/src/', regex: '(a+){2,}', reason: 'bounded nested quantifier' },
      { pathPrefix: 'apps/cloud/src/', regex: '(a|a)+', reason: 'alternation quantifier' },
      { pathPrefix: 'apps/cloud/src/', regex: '(a+)\\1+', reason: 'backreference' },
    ]) {
      const parsed = parseEvolverFeedbackFromText(
        `<EVOLVER_FEEDBACK_JSON>${JSON.stringify({
          nodeHealthScore: 90,
          summary: 'ok',
          lessonTitle: 'bad declarative check',
          lessonRuleMarkdown: 'keep rule',
          lessonDeclarativeCheck: badCheck,
          deferredFindings: [],
        })}</EVOLVER_FEEDBACK_JSON>`,
      );
      expect(parsed?.lessonDeclarativeCheck).toBeUndefined();
      expect(parsed?.lessonDeclarativeCheckRejectedReason).toBeTruthy();
    }

    // O-7b: S3 Epic multi-slice PLAN_SPEC_JSON parsing, active slice projection, JTBD scanner prompt, and coreLoopCompleteOk reviewer gate
    expect(MAX_EPIC_SLICES).toBe(4);
    const scannerJtbdPrompt = buildScannerRolePrompt({
      projectName: 'CC-AGENT',
      branchName: 'agent/t-opt-jtbd',
      featureNode: fakeNodeView,
      auditDimensionTitle: '显性界面呈现与交互体验升级',
      auditDimensionIndex: 1,
      totalDimensions: 6,
      disposalPolicy: 'review_card',
      claimedLines: [],
      foundationBrief: '',
      digestMd: '',
      hotspotLines: [],
      blacklistEntries: [],
    });
    expect(scannerJtbdPrompt).toContain('核心任务真用动线走查');
    expect(scannerJtbdPrompt).toContain('core_loop_incomplete');

    const archDualTrackPrompt = buildArchitectRolePrompt({
      projectName: 'CC-AGENT',
      featureNode: fakeNodeView,
      scanReport: {
        verdict: 'NEEDS_OPTIMIZATION',
        healthScore: 68,
        summary: '策略配置只有只读卡片无编辑与后端消费',
        findings: [
          {
            title: '策略配置半成品',
            severity: 'high',
            surface: 'ui_ux',
            gapKind: 'core_loop_incomplete',
            filePaths: ['apps/web/src/features/automations/AutomationsUsagePage.tsx'],
            evidence: 'AutomationsUsagePage.tsx:120',
            description: '仅展示概览无编辑/取消',
          },
        ],
      },
      claimedLines: [],
      foundationBrief: '',
    });
    expect(archDualTrackPrompt).toContain('epicSlices');
    expect(archDualTrackPrompt).toContain('coreLoopChecklist');

    const epicPlan = parsePlanSpecFromText(
      `<PLAN_SPEC_JSON>${JSON.stringify({
        changeKind: 'ui_ux',
        title: '策略配置与运行时全链路闭环',
        rootCause: '原界面仅展示概览无编辑取消，且后端未读取新字段',
        antiBandAidCheck: '分两片纵深打通后端消费与前端全生命周期交互',
        nonGoals: ['不新增第三方通知集成'],
        sevenStateContract: '覆盖空态、加载、乐观保存与回滚',
        epicSlices: [
          {
            sliceId: 'S1',
            title: '协议与后端配置读写及调度全消费点接通',
            goal: '打通 API 保存校验与调度器实时消费',
            allowedFiles: ['packages/protocol/src/index.ts', 'apps/cloud/src/learning/routes.ts'],
            coreLoopChecklist: ['保存校验与默认值回显', '调度器真实消费新配置并区分历史快照'],
            targetedTests: ['pnpm --filter @cc-agent/cloud exec vitest run test/routes.test.ts'],
          },
          {
            sliceId: 'S2',
            title: '前端详情钻取、编辑重配与取消回执交互',
            goal: '补齐列表钻取详情、编辑保存、停用/重置及跨面板同步',
            allowedFiles: ['apps/web/src/features/automations/AutomationsUsagePage.tsx'],
            coreLoopChecklist: ['支持详情钻取与行内编辑重置', '保存后顶部徽章同步刷新'],
            targetedTests: ['pnpm --filter @cc-agent/web exec vitest run AutomationsUsagePage.test.tsx'],
          },
        ],
      })}</PLAN_SPEC_JSON>`,
    );
    expect(epicPlan).toBeTruthy();
    expect(epicPlan?.epicSlices).toHaveLength(2);
    expect(epicPlan?.allowedFiles).toEqual([
      'packages/protocol/src/index.ts',
      'apps/cloud/src/learning/routes.ts',
    ]);
    const receiptsInit = createInitialEpicSliceReceipts(epicPlan);
    expect(receiptsInit).toHaveLength(2);
    expect(receiptsInit[0]?.status).toBe('running');
    expect(receiptsInit[1]?.status).toBe('pending');

    const slice2Plan = resolveActiveSlicePlanSpec(epicPlan!, 1);
    expect(slice2Plan.title).toContain('[S2/2]');
    expect(slice2Plan.allowedFiles).toEqual([
      'apps/web/src/features/automations/AutomationsUsagePage.tsx',
    ]);
    const epicCtx2 = buildEpicPipelineContext(epicPlan, 1, [
      {
        ...receiptsInit[0]!,
        status: 'passed',
        touchedFiles: ['apps/cloud/src/learning/routes.ts'],
        implementSummary: '已打通 API 与调度消费',
      },
      receiptsInit[1]!,
    ]);
    expect(epicCtx2?.completedSlices).toHaveLength(1);
    const revPromptSlice2 = buildReviewerRolePrompt({
      projectName: 'CC-AGENT',
      featureNode: fakeNodeView,
      planSpec: epicPlan!,
      diffStatLines: ['`apps/web/src/features/automations/AutomationsUsagePage.tsx` (+85/-12)'],
      diffExcerpt: '+ edit handler',
      outOfScopeFiles: [],
      reworkRound: 0,
      epicContext: epicCtx2,
    });
    expect(revPromptSlice2).toContain('coreLoopCompleteOk');
    expect(revPromptSlice2).toContain('S2');
    expect(revPromptSlice2).toContain('AutomationsUsagePage.tsx');
    expect(revPromptSlice2).not.toContain('packages/protocol/src/index.ts');

    // coreLoopCompleteOk: false deterministically forces REWORK even if LLM wrote verdict: PASS
    const shallowOverviewReview = parseReviewVerdictFromText(
      `<REVIEW_VERDICT_JSON>${JSON.stringify({
        verdict: 'PASS',
        scopeOk: true,
        antiBandAidOk: true,
        coreLoopCompleteOk: false,
        summary: '仅实现了只读卡片，未实现编辑与重置动作',
        issues: [],
      })}</REVIEW_VERDICT_JSON>`,
    );
    expect(shallowOverviewReview?.verdict).toBe('REWORK');
    expect(shallowOverviewReview?.coreLoopCompleteOk).toBe(false);
    expect(shallowOverviewReview?.hasDeterministicBlocker).toBe(true);
    expect(shallowOverviewReview?.issues.length).toBeGreaterThanOrEqual(1);

    // O-3: serializeProjectOptimizationRun strips ephemeral lastStagePromptFull even on active running runs
    const serializedRunning = serializeProjectOptimizationRun({
      id: 'run_running_strip',
      projectId: 'prj_test',
      trigger: 'manual',
      status: 'running',
      pipelineMode: 'multi_agent_6role',
      pipelineStage: 'architect',
      auditDimension: 'feature_tree',
      featureNodeKey: 'test.node',
      candidateTaskId: 'tsk_1',
      candidateSessionId: 'ses_1',
      branchName: 'agent/t-1',
      baseBranch: 'main',
      targetHarness: 'codex',
      targetModel: 'gpt-5.4',
      reworkRound: 0,
      touchedFilesCount: 0,
      additions: 0,
      deletions: 0,
      summary: 'running',
      stagesJson: [],
      gateReportJson: {
        lastStagePromptFull: 'VERY LARGE PROMPT SHOULD NEVER LEAK TO API',
        planSpec: { title: 'ok' },
      },
      createdAt: new Date(),
      completedAt: null,
    } as Parameters<typeof serializeProjectOptimizationRun>[0]);
    expect(serializedRunning.gateReport?.lastStagePromptFull).toBeUndefined();
    expect(serializedRunning.gateReport?.planSpec).toEqual({ title: 'ok' });

    // O-7: updatePipelineStage accumulates cumulativeDurationMs & attemptCount across rework rounds
    let stages = createInitialPipelineStages();
    stages = updatePipelineStage(stages, 'implementer', { status: 'running', round: 0, sessionId: 's0' });
    stages = updatePipelineStage(stages, 'implementer', { status: 'passed', round: 0, durationMs: 1200 });
    stages = updatePipelineStage(stages, 'implementer', { status: 'running', round: 1, sessionId: 's1' });
    stages = updatePipelineStage(stages, 'implementer', { status: 'passed', round: 1, durationMs: 2500 });
    stages = updatePipelineStage(stages, 'implementer', { status: 'running', round: 2, sessionId: 's2' });
    stages = updatePipelineStage(stages, 'implementer', { status: 'passed', round: 2, durationMs: 1800 });
    const implStage = stages.find((s) => s.role === 'implementer');
    expect(implStage?.durationMs).toBe(1800);
    expect(implStage?.cumulativeDurationMs).toBe(5500);
    expect(implStage?.attemptCount).toBe(3);
  });

  it('O-1..O-7 end-to-end: >500 single-token deltas zero-truncation, Architect full-prompt failover, Implementer hot-resume & cold fallback, pre-review Gate 3 bounce, decoupled Tester repair, peak abort diff, and merged_manual completedAt preservation', async () => {
    const server: RunningCloudServer = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      sessionSecret: 'test-opt-v2-hardening-secret-32!!',
      bootstrapToken: 'test-optv2-bootstrap',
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
          body: { bootstrapToken: 'test-optv2-bootstrap', username: 'admin', displayName: 'Admin' },
        },
      );
      const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'test-optv2-bootstrap',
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
        body: { labelHint: 'OPTV2-HOST' },
      });
      const exchanged = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pair.data.code,
          name: 'OPTV2-HOST',
          os: 'darwin',
          arch: 'arm64',
          version: '0.4.35',
          defaultCloneRoot: '/tmp/repos',
        },
      });
      const hostId = exchanged.data.hostId;
      const deviceToken = exchanged.data.deviceToken;

      let seqCounter = 1;
      let mockDiffFiles: Array<{
        path: string;
        status: string;
        additions: number;
        deletions: number;
        patch: string;
      }> = [];

      let rejectNextDiff = false;
      let diffRequests = 0;
      interface ScriptStep {
        status?: 'idle' | 'failed';
        /** When set, mock host rejects `session.start` synchronously with `{ ok: false, error }` */
        failSessionStart?: string;
        text: string;
        /** When > 0, emit text split into >= N single-token delta host_events (reproducing Codex streaming) */
        deltaChunkSize?: number;
        preToolCalls?: number;
        setDiff?: typeof mockDiffFiles;
        externalThreadId?: string;
        onStart?: (p: {
          sessionId?: string;
          harness?: string;
          model?: string;
          resumeThreadId?: string;
          initialPrompt?: string;
        }) => void;
      }

      let scriptQueue: ScriptStep[] = [];
      const startedSessions: Array<{
        sessionId: string;
        harness: string;
        model: string;
        resumeThreadId?: string;
        prompt: string;
      }> = [];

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
                lastSeq: 0,
                name: 'OPTV2-HOST',
                os: 'darwin',
                arch: 'arm64',
                version: '0.4.35',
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
                      branchName: `agent/${p.taskId}`,
                      baseBranch: 'main',
                      mode: 'worktree',
                      baselineSyncStatus: 'synced',
                      baselineLocalAhead: 0,
                      baselineRemoteAhead: 0,
                      baselineHeadSha: '96dd652',
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          if (frame.type === 'git.worktree.diff') {
            diffRequests++;
            if (rejectNextDiff) {
              rejectNextDiff = false;
              ws.send(JSON.stringify(createWSFrame(
                'git.response',
                { ok: false, error: { code: 'DIFF_UNAVAILABLE', message: 'temporary diff outage' } },
                { id: frame.id },
              )));
              return;
            }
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
          if (frame.type === 'git.worktree.verify') {
            ws.send(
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
            const p = (frame.payload ?? {}) as { action?: string };
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { action: p.action, mergedHead: 'c0ffee1234', cleaned: true } },
                  { id: frame.id },
                ),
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
              resumeThreadId?: string;
              initialPrompt?: string;
            };
            const sid = p.sessionId ?? `ses_${seqCounter}`;
            const nextStep = scriptQueue.shift();
            startedSessions.push({
              sessionId: sid,
              harness: String(p.harness ?? ''),
              model: String(p.model ?? ''),
              resumeThreadId: p.resumeThreadId,
              prompt: String(p.initialPrompt ?? ''),
            });
            if (nextStep?.failSessionStart) {
              nextStep.onStart?.(p);
              ws.send(
                JSON.stringify(
                  createWSFrame(
                    'session.response',
                    {
                      ok: false,
                      error: { code: 'ACP_START_FAILED', message: nextStep.failSessionStart },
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
                  'session.response',
                  {
                    ok: true,
                    data: {
                      sessionId: sid,
                      externalThreadId: nextStep?.externalThreadId ?? `ext_${sid}`,
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
            if (nextStep) {
              nextStep.onStart?.(p);
              if (nextStep.setDiff) mockDiffFiles = nextStep.setDiff;
              setTimeout(async () => {
                if (nextStep.preToolCalls && nextStep.preToolCalls > 0) {
                  for (let i = 0; i < nextStep.preToolCalls; i++) {
                    ws.send(
                      JSON.stringify(
                        createWSFrame('host.event', {
                          hostId,
                          taskId: p.taskId,
                          sessionId: sid,
                          seq: seqCounter++,
                          eventType: 'tool_result',
                          payload: { toolName: 'read_file', ok: true },
                        }),
                      ),
                    );
                  }
                }
                if (nextStep.text) {
                  if (nextStep.deltaChunkSize && nextStep.deltaChunkSize > 0) {
                    // Direct fast bulk insert into host_events to simulate >700 Codex single-token deltas without WS event storm
                    const chunkSize = nextStep.deltaChunkSize;
                    const valuesSql: string[] = [];
                    for (let pos = 0; pos < nextStep.text.length; pos += chunkSize) {
                      const chunk = nextStep.text.slice(pos, pos + chunkSize);
                      const seq = seqCounter++;
                      const payloadLiteral = JSON.stringify({
                        role: 'assistant',
                        text: chunk,
                        delta: true,
                      }).replace(/'/g, "''");
                      valuesSql.push(
                        `('hev_delta_${sid}_${seq}', '${hostId}', ${seq}, '${p.taskId}', '${sid}', 'message', '${payloadLiteral}'::jsonb, NOW())`,
                      );
                    }
                    // The fixture bypasses host.event for bulk deltas. Persist their receipt
                    // with the rows so the next status frame has a contiguous sequence.
                    await server.dbHandle.executeRaw(
                      `WITH deltas AS (
                         INSERT INTO host_events (id, host_id, seq, task_id, session_id, event_type, payload_json, created_at)
                         VALUES ${valuesSql.join(',')} RETURNING seq
                       )
                       UPDATE hosts SET last_ack_seq = (SELECT MAX(seq) FROM deltas)
                       WHERE id = '${hostId}';`,
                    );
                  } else {
                    ws.send(
                      JSON.stringify(
                        createWSFrame('host.event', {
                          hostId,
                          taskId: p.taskId,
                          sessionId: sid,
                          seq: seqCounter++,
                          eventType: 'message',
                          payload: { role: 'assistant', text: nextStep.text },
                        }),
                      ),
                    );
                  }
                }
                ws.send(
                  JSON.stringify(
                    createWSFrame('host.event', {
                      hostId,
                      taskId: p.taskId,
                      sessionId: sid,
                      seq: seqCounter++,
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
        body: {
          hostId,
          name: 'CC-AGENT',
          repoPath: '/tmp/repos/CC-AGENT',
          defaultBranch: 'main',
        },
      });
      expect(projRes.status).toBe(201);
      const projectId = projRes.data.id;

      const cfgRes = await apiJson<{ config: { pipelineMode: string } }>(
        `/api/learnings/projects/${projectId}/optimizer`,
        {
          method: 'POST',
          body: {
            enabled: true,
            executionMode: 'isolated_worktree',
            disposalPolicy: 'review_card',
            uiDisposalPolicy: 'review_card',
            pipelineMode: 'multi_agent_6role',
            verifyCommands: ['pnpm typecheck'],
            primaryExecutor: { harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' },
            fallbackExecutors: [
              { harness: 'claude', channelId: null, model: 'claude-sonnet-4-6', effort: 'high' },
            ],
          },
        },
      );
      expect(cfgRes.status).toBe(200);

      const waitForRun = async (runId: string) => {
        const deadline = Date.now() + 45_000;
        let lastSeen: { status?: string; pipelineStage?: string; summary?: string; reworkRound?: number } | null = null;
        while (Date.now() < deadline) {
          const r = await apiJson<{
            runs: Array<{
              id: string;
              status: string;
              pipelineStage?: string;
              summary?: string;
              reworkRound: number;
              touchedFilesCount: number;
              additions: number;
              deletions: number;
              completedAt: string | null;
              stages: Array<{
                role: string;
                status: string;
                verdict?: string;
                cumulativeDurationMs?: number | null;
                attemptCount?: number | null;
              }>;
              gateReport?: Record<string, unknown>;
            }>;
          }>(`/api/learnings/projects/${projectId}/optimizer`);
          const found = r.data.runs.find((x) => x.id === runId);
          if (found) {
            lastSeen = {
              status: found.status,
              pipelineStage: found.pipelineStage,
              summary: found.summary,
              reworkRound: found.reworkRound,
            };
          }
          if (found && ['review_ready', 'auto_merged', 'gate_failed', 'clean_noop'].includes(found.status)) {
            return found;
          }
          await new Promise((res) => setTimeout(res, 70));
        }
        throw new Error(
          `Timed out waiting for run ${runId} (lastSeen=${JSON.stringify(lastSeen)}, remainingScript=${scriptQueue.length}, totalStarted=${startedSessions.length})`,
        );
      };

      // ==================== Scenario A: O-1 (>700 single-token deltas), O-2 (Architect retry), O-3 (full >6000-char failover prompt), O-7 (Evolver declarativeCheckJson proposed + merged_manual completedAt) ====================
      const longPad = '背景说明：'.repeat(1300); // > 6,500 chars to prove lastStagePromptFull beats old 6000-char slice!
      const archSpecJson =
        '<PLAN_SPEC_JSON>' +
        JSON.stringify({
          changeKind: 'bug_boundary',
          selectedFindingIndices: [0],
          title: '消除流式 500 行事件截断缺陷',
          rootCause: 'extractSessionFullAssistantText 仅取 500 条事件导致长输出丢失开标签',
          antiBandAidCheck: '按工具边界 seq 顺序拉取完整回合消息',
          allowedFiles: ['apps/cloud/src/context/service.ts'],
          nonGoals: ['严禁改动前端 DiffReviewView', '严禁修改协议 Schema'],
          sevenStateContract: '空事件、长流式 2000+ delta、多工具调用均完整还原',
          targetedTests: [],
        }) +
        '</PLAN_SPEC_JSON>';
      const revPassJson =
        '<REVIEW_VERDICT_JSON>' +
        JSON.stringify({
          verdict: 'PASS',
          scopeOk: true,
          antiBandAidOk: true,
          hasDeterministicBlocker: false,
          summary: '超过 700 个单 token delta 的审核裁决块依然完整解析通过，零截断误判！',
          issues: [],
        }) +
        '</REVIEW_VERDICT_JSON>';
      const evolverJson =
        '<EVOLVER_FEEDBACK_JSON>' +
        JSON.stringify({
          nodeHealthScore: 95,
          summary: '长流式提取修复并通过全门禁验证',
          lessonTitle: '流式事件提取严禁使用 500 行硬截断',
          lessonRootCause: 'Codex 单 token 写入超过 500 条事件会砍掉 JSON 开标签',
          lessonFixSummary: '改为先定位工具边界 seq 再升序拉取完整消息',
          lessonRuleMarkdown: '所有流式事件聚合必须拉取完整回合消息，禁止 .limit(500)。',
          lessonDeclarativeCheck: {
            pathPrefix: 'apps/cloud/src/learning/',
            regex: '\\.limit\\(500\\)',
            reason: '禁止在流式消息提取中使用 500 行截断上限',
          },
          deferredFindings: [],
        }) +
        '</EVOLVER_FEEDBACK_JSON>';

      let archRetryPrompt = '';
      mockDiffFiles = [];
      const paddedFindings = Array.from({ length: 6 }, (_, idx) => ({
        title: `流式事件截断缺陷 #${idx + 1}`,
        severity: idx === 0 ? 'high' : 'medium',
        surface: 'cloud',
        filePaths: ['apps/cloud/src/context/service.ts'],
        evidence: `apps/cloud/src/context/service.ts:${100 + idx * 50} ${'详尽上下文证据'.repeat(20)}`,
        description: `${'长描述说明用于撑大方案阶段提示词超过六千字符以验证全量容灾保真。'.repeat(14)} (${idx})`,
      }));
      scriptQueue = [
        // ① Scanner emits Droid-style missing outer `}` before closing tag -> O-1 repairs without wasting failover!
        {
          text:
            '<SCAN_REPORT_JSON>' +
            JSON.stringify({
              verdict: 'NEEDS_OPTIMIZATION',
              healthScore: 70,
              summary: longPad.slice(0, 200),
              findings: paddedFindings,
            }).slice(0, -1) +
            '</SCAN_REPORT_JSON>',
        },
        // ② Architect attempt 1 emits malformed non-empty prose -> O-2 MUST retry (NOT silent degraded fallback!)
        {
          text: '抱歉，我只输出了分析散文，忘记写结构化 JSON 块。',
        },
        // ② Architect retry receives FULL >6,000-char prompt (O-3) and streams >700 single-token deltas (O-1)
        {
          onStart: (p) => {
            archRetryPrompt = String(p.initialPrompt ?? '');
          },
          preToolCalls: 2,
          deltaChunkSize: 1, // > 400-800 single-char deltas!
          text: `前期排查说明：${'检查代码签名与边界条件。'.repeat(25)}\n${archSpecJson}`,
        },
        // ③ Implementer
        {
          externalThreadId: 'ext_impl_a',
          setDiff: [
            {
              path: 'apps/cloud/src/context/service.ts',
              status: 'modified',
              additions: 20,
              deletions: 5,
              patch: '@@ -100,5 +100,20 @@\n+// zero-truncation stream fix',
            },
          ],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"完成修复","touchedFiles":["apps/cloud/src/context/service.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>',
        },
        // ④ Reviewer streams >600 single-token deltas (O-1)
        {
          preToolCalls: 1,
          deltaChunkSize: 1,
          text: `${'静态双轴盲审核对完成。'.repeat(30)}\n${revPassJson}`,
        },
        // ⑤ Tester PASS
        {
          text: '<TEST_VERDICT_JSON>{"verdict":"PASS","summary":"定向测试通过","executedCommands":["pnpm typecheck"],"addedTests":[],"issues":[]}</TEST_VERDICT_JSON>',
        },
        // ⑥ Evolver streams >550 single-token deltas with lessonDeclarativeCheck (O-1 + O-7)
        {
          deltaChunkSize: 1,
          text: `${'复盘沉淀中。'.repeat(35)}\n${evolverJson}`,
        },
      ];

      const runAStart = await apiJson<{ run: { id: string } }>(
        `/api/learnings/projects/${projectId}/feature-tree/run`,
        {
          method: 'POST',
          body: { nodeKey: 'workspace.diff-artifacts-handoff.portable-handoff-context' },
        },
      );
      expect(runAStart.status).toBe(201);
      const runADone = await waitForRun(runAStart.data.run.id);
      expect(runADone.status).toBe('review_ready');
      // O-3: Architect failover retry prompt preserved full tail `<PLAN_SPEC_JSON>` schema (>6000 chars!)
      expect(archRetryPrompt.length).toBeGreaterThan(6000);
      expect(archRetryPrompt).toContain('</PLAN_SPEC_JSON>');
      // O-3: Ephemeral lastStagePromptFull stripped on settlement
      expect(runADone.gateReport?.lastStagePromptFull).toBeUndefined();
      // O-1: Architect nonGoals & sevenStateContract 100% preserved despite >700 single-token deltas!
      const savedPlan = runADone.gateReport?.planSpec as { nonGoals?: string[]; sevenStateContract?: string } | undefined;
      expect(savedPlan?.nonGoals).toEqual(['严禁改动前端 DiffReviewView', '严禁修改协议 Schema']);
      expect(savedPlan?.sevenStateContract).toContain('2000+ delta');
      expect(runADone.gateReport?.architectFallbackDegraded).toBeUndefined();

      // O-7: Evolver distilled rule landed strictly as `proposed` WITH validated declarativeCheck
      const learningsRes = await apiJson<{
        items: Array<{
          title: string;
          status: string;
          slug: string;
          targetPath: string;
          declarativeCheck?: Record<string, unknown> | null;
        }>;
      }>(`/api/learnings?projectId=${encodeURIComponent(projectId)}&scope=project`);
      const evolverRule = learningsRes.data.items.find((i) =>
        i.title.includes('流式事件提取严禁使用 500 行硬截断'),
      );
      expect(evolverRule).toBeTruthy();
      expect(evolverRule?.targetPath).toBe(`.agents/rules/${evolverRuleSlug(evolverRule!.title)}.md`);
      expect(evolverRule?.slug).toMatch(/^opt-6role-[a-f0-9]{20}$/);
      expect(evolverRule?.status).toBe('proposed');
      expect(evolverRule?.declarativeCheck).toMatchObject({
        pathPrefix: 'apps/cloud/src/learning/',
        regex: '\\.limit\\(500\\)',
      });

      // O-7: merged_manual preserves original pipeline completedAt & records manualMergedAt
      const originalCompletedAt = runADone.completedAt;
      expect(originalCompletedAt).toBeTruthy();
      await new Promise((r) => setTimeout(r, 40));
      const mergeA = await apiJson<{ run: { status: string; completedAt: string | null; gateReport?: Record<string, unknown> } }>(
        `/api/learnings/optimization-runs/${runAStart.data.run.id}/dispose`,
        { method: 'POST', body: { action: 'merge' } },
      );
      expect(mergeA.status).toBe(200);
      expect(mergeA.data.run.status).toBe('merged_manual');
      expect(mergeA.data.run.completedAt).toBe(originalCompletedAt);
      expect(typeof mergeA.data.run.gateReport?.manualMergedAt).toBe('string');

      // ==================== Scenario B: O-5 (Implementer hot-resume + failure cold fallback + Reviewer zero-resume isolation) & O-6 (Pre-review Gate 3 bounce + Decoupled Tester 1-round repair after Reviewer 2/2) ====================
      mockDiffFiles = [];
      const capturedStarts: Array<{
        step: string;
        resumeThreadId?: string;
        prompt: string;
      }> = [];
      scriptQueue = [
        // ① Scanner
        {
          text: '<SCAN_REPORT_JSON>{"verdict":"NEEDS_OPTIMIZATION","healthScore":72,"summary":"发现 MCP 派发边界缺陷","findings":[{"title":"MCP 派发锁顺序缺陷","severity":"high","surface":"cloud","filePaths":["apps/cloud/src/mcp/routes.ts"],"evidence":"routes.ts:200","description":"修复顺序"}]}</SCAN_REPORT_JSON>',
        },
        // ② Architect
        {
          text: '<PLAN_SPEC_JSON>{"changeKind":"bug_boundary","selectedFindingIndices":[0],"title":"修复 MCP 派发锁顺序","rootCause":"顺序反转","antiBandAidCheck":"单一状态机","allowedFiles":["apps/cloud/src/mcp/routes.ts"],"nonGoals":["不改前端"],"sevenStateContract":"并发稳定","targetedTests":[]}</PLAN_SPEC_JSON>',
        },
        // ③ Implementer R0: produces bloated +920 prod net additions (> 800!) -> O-6 Gate 3 MUST pre-review bounce directly to ③ Implementer R1 (hot-resumed!) WITHOUT invoking ④ Reviewer!
        {
          externalThreadId: 'ext_impl_hot_r0',
          onStart: (p) => capturedStarts.push({ step: 'impl_r0', resumeThreadId: p.resumeThreadId, prompt: String(p.initialPrompt ?? '') }),
          setDiff: [
            {
              path: 'apps/cloud/src/mcp/routes.ts',
              status: 'modified',
              additions: 930,
              deletions: 10,
              patch: '@@ -1,10 +1,930 @@\n+// bloated r0',
            },
          ],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"r0","touchedFiles":["apps/cloud/src/mcp/routes.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>',
        },
        // ③ Implementer R1 (pre-Gate3 bounce, hot-resumed with ext_impl_hot_r0) -> simulates 30s handshake failure!
        // O-5 MUST immediately cold-start retry on the SAME slot WITHOUT resumeThreadId and WITH full planSpec prompt!
        {
          status: 'failed',
          onStart: (p) => capturedStarts.push({ step: 'impl_r1_resumed_fail', resumeThreadId: p.resumeThreadId, prompt: String(p.initialPrompt ?? '') }),
          text: '',
        },
        // ③ Implementer R1 cold-start fallback succeeds and slims diff to +40!
        {
          externalThreadId: 'ext_impl_hot_r1',
          onStart: (p) => capturedStarts.push({ step: 'impl_r1_cold_retry', resumeThreadId: p.resumeThreadId, prompt: String(p.initialPrompt ?? '') }),
          setDiff: [
            {
              path: 'apps/cloud/src/mcp/routes.ts',
              status: 'modified',
              additions: 45,
              deletions: 5,
              patch: '@@ -1,5 +1,45 @@\n+// slimmed r1',
            },
          ],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"r1 slimmed","touchedFiles":["apps/cloud/src/mcp/routes.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>',
        },
        // ④ Reviewer R1 (MUST NEVER receive resumeThreadId!) -> REWORK (reviewerReworkRound: 1 -> 2)
        {
          onStart: (p) => capturedStarts.push({ step: 'rev_r1', resumeThreadId: p.resumeThreadId, prompt: String(p.initialPrompt ?? '') }),
          text: '<REVIEW_VERDICT_JSON>{"verdict":"REWORK","scopeOk":true,"antiBandAidOk":true,"hasDeterministicBlocker":true,"summary":"补齐边界校验","issues":["routes.ts:20 补齐空指针保护"]}</REVIEW_VERDICT_JSON>',
        },
        // ③ Implementer R2 (hot-resumed with ext_impl_hot_r1!)
        {
          externalThreadId: 'ext_impl_hot_r2',
          onStart: (p) => capturedStarts.push({ step: 'impl_r2_resumed', resumeThreadId: p.resumeThreadId, prompt: String(p.initialPrompt ?? '') }),
          setDiff: [
            {
              path: 'apps/cloud/src/mcp/routes.ts',
              status: 'modified',
              additions: 52,
              deletions: 5,
              patch: '@@ -1,5 +1,52 @@\n+// r2 null guard',
            },
          ],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"r2 fixed","touchedFiles":["apps/cloud/src/mcp/routes.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>',
        },
        // ④ Reviewer R2 (reviewerReworkRound = 2, exhausted!) -> PASS to ⑤ Tester
        {
          onStart: (p) => capturedStarts.push({ step: 'rev_r2', resumeThreadId: p.resumeThreadId, prompt: String(p.initialPrompt ?? '') }),
          text: '<REVIEW_VERDICT_JSON>{"verdict":"PASS","scopeOk":true,"antiBandAidOk":true,"hasDeterministicBlocker":false,"summary":"审核通过","issues":[]}</REVIEW_VERDICT_JSON>',
        },
        // ⑤ Tester R2: even though Reviewer already used 2/2, O-6 gives Tester 1 dedicated repair round!
        {
          onStart: (p) => capturedStarts.push({ step: 'tester_r2_rework', resumeThreadId: p.resumeThreadId, prompt: String(p.initialPrompt ?? '') }),
          text: '<TEST_VERDICT_JSON>{"verdict":"REWORK","summary":"新增边界测试失败","executedCommands":["vitest"],"addedTests":["apps/cloud/test/mcp-host-boundary.test.ts"],"issues":["空数组时返回 undefined"]}</TEST_VERDICT_JSON>',
        },
        // ③ Implementer R3 (Tester dedicated repair pass, hot-resumed with ext_impl_hot_r2!)
        {
          externalThreadId: 'ext_impl_hot_r3',
          onStart: (p) => capturedStarts.push({ step: 'impl_r3_tester_fix', resumeThreadId: p.resumeThreadId, prompt: String(p.initialPrompt ?? '') }),
          setDiff: [
            {
              path: 'apps/cloud/src/mcp/routes.ts',
              status: 'modified',
              additions: 58,
              deletions: 5,
              patch: '@@ -1,5 +1,58 @@\n+// r3 fixed empty array for tester',
            },
          ],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"r3 fixed tester bug","touchedFiles":["apps/cloud/src/mcp/routes.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>',
        },
        // ④ Reviewer R3 incremental re-review PASS (MUST NOT have resumeThreadId!)
        {
          onStart: (p) => capturedStarts.push({ step: 'rev_r3', resumeThreadId: p.resumeThreadId, prompt: String(p.initialPrompt ?? '') }),
          text: '<REVIEW_VERDICT_JSON>{"verdict":"PASS","scopeOk":true,"antiBandAidOk":true,"hasDeterministicBlocker":false,"summary":"增量复核通过","issues":[]}</REVIEW_VERDICT_JSON>',
        },
        // ⑤ Tester R3 (remainingTesterReworkRounds === 0!) PASS + emits 1 deferredFinding
        {
          onStart: (p) => capturedStarts.push({ step: 'tester_r3_pass', resumeThreadId: p.resumeThreadId, prompt: String(p.initialPrompt ?? '') }),
          text: '<TEST_VERDICT_JSON>{"verdict":"PASS","summary":"全绿","executedCommands":["pnpm typecheck"],"addedTests":[],"issues":[],"deferredFindings":[{"title":"后续可补压测长队列","description":"1000 项压测","evidence":"routes.ts:220","filePaths":["apps/cloud/src/mcp/routes.ts"],"surface":"tests","severity":"low"}]}</TEST_VERDICT_JSON>',
        },
        // ⑥ Evolver PASS
        {
          text: '<EVOLVER_FEEDBACK_JSON>{"nodeHealthScore":93,"summary":"经前置预算拦截与独立测试修复全绿收口","lessonTitle":null,"deferredFindings":[]}</EVOLVER_FEEDBACK_JSON>',
        },
      ];

      const runBStart = await apiJson<{ run: { id: string } }>(
        `/api/learnings/projects/${projectId}/feature-tree/run`,
        {
          method: 'POST',
          body: { nodeKey: 'orchestration.mcp-subtasks-team.mcp-dispatch-boundary' },
        },
      );
      expect(runBStart.status).toBe(201);
      const runBDone = await waitForRun(runBStart.data.run.id);
      expect(runBDone.status).toBe('review_ready');
      expect(runBDone.gateReport?.preReviewBudgetBounced).toBe(true);
      expect(runBDone.gateReport?.testerReworkRound).toBe(1);
      expect(runBDone.reworkRound).toBe(3);

      // Verify O-5 hot-resume & cold-fallback sequence + strict Reviewer/Tester isolation
      expect(capturedStarts.find((s) => s.step === 'impl_r0')?.resumeThreadId).toBeUndefined();
      const r1Fail = capturedStarts.find((s) => s.step === 'impl_r1_resumed_fail');
      expect(r1Fail?.resumeThreadId).toBe('ext_impl_hot_r0');
      expect(r1Fail?.prompt).toContain('热恢复返工');
      expect(r1Fail?.prompt).toContain('Gate 3 预算前置拦截');
      const r1Cold = capturedStarts.find((s) => s.step === 'impl_r1_cold_retry');
      expect(r1Cold?.resumeThreadId).toBeUndefined();
      expect(r1Cold?.prompt).toContain('### 阶段 ② 方案 Agent 批准的改动契约');
      expect(capturedStarts.find((s) => s.step === 'impl_r2_resumed')?.resumeThreadId).toBe('ext_impl_hot_r1');
      expect(capturedStarts.find((s) => s.step === 'impl_r3_tester_fix')?.resumeThreadId).toBe('ext_impl_hot_r2');
      // Reviewer & Tester NEVER receive resumeThreadId!
      expect(capturedStarts.find((s) => s.step === 'rev_r1')?.resumeThreadId).toBeUndefined();
      expect(capturedStarts.find((s) => s.step === 'rev_r2')?.resumeThreadId).toBeUndefined();
      expect(capturedStarts.find((s) => s.step === 'rev_r3')?.resumeThreadId).toBeUndefined();
      expect(capturedStarts.find((s) => s.step === 'tester_r2_rework')?.resumeThreadId).toBeUndefined();
      // O-6: Tester R3 received 0-remaining-budget guard!
      expect(capturedStarts.find((s) => s.step === 'tester_r3_pass')?.prompt).toContain('剩余测试返工机会：0 轮');
      // O-7: Cumulative attemptCount on implementer tracked across all rounds!
      expect(runBDone.stages.find((s) => s.role === 'implementer')?.attemptCount).toBeGreaterThanOrEqual(4);

      // ==================== Scenario C: O-6 Pre-Review Gate 1 Sensitive File Block + O-7 Peak Diff Preserved on Abort ====================
      mockDiffFiles = [];
      let reviewerCalledOnSensitive = false;
      scriptQueue = [
        {
          text: '<SCAN_REPORT_JSON>{"verdict":"NEEDS_OPTIMIZATION","healthScore":68,"summary":"中继边界检查","findings":[{"title":"中继校验","severity":"medium","surface":"cloud","filePaths":["apps/cloud/src/supervisor/service.ts"],"evidence":"service.ts:1","description":"desc"}]}</SCAN_REPORT_JSON>',
        },
        {
          text: '<PLAN_SPEC_JSON>{"changeKind":"bug_boundary","title":"中继校验","rootCause":"rc","antiBandAidCheck":"ok","allowedFiles":["apps/cloud/src/supervisor/service.ts"],"nonGoals":[],"sevenStateContract":"ready","targetedTests":[]}</PLAN_SPEC_JSON>',
        },
        {
          setDiff: [
            { path: '.env.production', status: 'modified', additions: 12, deletions: 2, patch: '+SECRET=1' },
            { path: 'apps/cloud/src/supervisor/service.ts', status: 'modified', additions: 30, deletions: 4, patch: '+// edit' },
          ],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"edited","touchedFiles":[".env.production","apps/cloud/src/supervisor/service.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>',
        },
        {
          onStart: () => {
            reviewerCalledOnSensitive = true;
          },
          text: '<REVIEW_VERDICT_JSON>{"verdict":"PASS","scopeOk":true,"antiBandAidOk":true,"summary":"should never run","issues":[]}</REVIEW_VERDICT_JSON>',
        },
      ];
      const runCStart = await apiJson<{ run: { id: string } }>(
        `/api/learnings/projects/${projectId}/feature-tree/run`,
        {
          method: 'POST',
          body: { nodeKey: 'orchestration.mcp-subtasks-team.subtask-steer-relay' },
        },
      );
      expect(runCStart.status).toBe(201);
      const runCDone = await waitForRun(runCStart.data.run.id);
      expect(runCDone.status).toBe('gate_failed');
      expect(reviewerCalledOnSensitive).toBe(false);
      expect(runCDone.stages.find((s) => s.role === 'implementer')?.verdict).toBe('SENSITIVE_FILE_BLOCKED');
      // O-7: Peak diff counts preserved on abort (NOT 0/0/0!)
      expect(runCDone.touchedFilesCount).toBe(2);
      expect(runCDone.additions).toBe(42);
      expect(runCDone.deletions).toBe(6);
      expect(runCDone.gateReport?.lastStagePromptFull).toBeUndefined();

      // ==================== Scenario D: Synchronous `session.start` Failure in `launchNextRole` Fails Over to Fallback Slot Without Stranding Run ====================
      mockDiffFiles = [];
      let archFailedSlotModel = '';
      let archFallbackSlotModel = '';
      scriptQueue = [
        {
          text: '<SCAN_REPORT_JSON>{"verdict":"NEEDS_OPTIMIZATION","healthScore":72,"summary":"发现启动降级测试目标","findings":[{"title":"HostHub ackSeq 持久化边界补齐","severity":"high","surface":"cloud","filePaths":["apps/cloud/src/hosts/hub.ts"],"evidence":"hub.ts:120","description":"desc"}]}</SCAN_REPORT_JSON>',
        },
        // Stage ② Architect primary slot (codex/gpt-5.4) fails synchronously at `session.start`!
        {
          failSessionStart: 'ACP handshake timeout',
          onStart: (p) => {
            archFailedSlotModel = `${p.harness}/${p.model}`;
          },
          text: '',
        },
        // `launchNextRole` MUST synchronously fail over to fallback (claude/claude-sonnet-4-6)!
        {
          onStart: (p) => {
            archFallbackSlotModel = `${p.harness}/${p.model}`;
          },
          text: '<PLAN_SPEC_JSON>{"changeKind":"bug_boundary","selectedFindingIndices":[0],"title":"补齐 HostHub ackSeq 持久化边界","rootCause":"rc","antiBandAidCheck":"ok","allowedFiles":["apps/cloud/src/hosts/hub.ts"],"nonGoals":[],"sevenStateContract":"ready","targetedTests":[]}</PLAN_SPEC_JSON>',
        },
        {
          setDiff: [
            { path: 'apps/cloud/src/hosts/hub.ts', status: 'modified', additions: 12, deletions: 2, patch: '@@ -120,2 +120,12 @@\n+// failover fix' },
          ],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"done","touchedFiles":["apps/cloud/src/hosts/hub.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>',
        },
        {
          text: '<REVIEW_VERDICT_JSON>{"verdict":"PASS","scopeOk":true,"antiBandAidOk":true,"hasDeterministicBlocker":false,"summary":"ok","issues":[]}</REVIEW_VERDICT_JSON>',
        },
        {
          text: '<TEST_VERDICT_JSON>{"verdict":"PASS","summary":"ok","executedCommands":["pnpm typecheck"],"addedTests":[],"issues":[]}</TEST_VERDICT_JSON>',
        },
        {
          text: '<EVOLVER_FEEDBACK_JSON>{"nodeHealthScore":94,"summary":"同步启动失败自动降级成功收口","lessonTitle":null,"deferredFindings":[]}</EVOLVER_FEEDBACK_JSON>',
        },
      ];
      const discoveryScenario = [...scriptQueue];
      const runDStart = await apiJson<{ run: { id: string } }>(
        `/api/learnings/projects/${projectId}/feature-tree/run`,
        {
          method: 'POST',
          body: { nodeKey: 'hosts.pairing-wss-replay.hub-ackseq-isolation' },
        },
      );
      expect(runDStart.status).toBe(201);
      const runDDone = await waitForRun(runDStart.data.run.id);
      expect(runDDone.status).toBe('review_ready');
      expect(archFailedSlotModel).toBe('codex/gpt-5.4');
      expect(archFallbackSlotModel).toBe('claude/claude-sonnet-4-6');
      expect(runDDone.stages.find((s) => s.role === 'architect')?.status).toBe('passed');

      // ==================== Scenario E: Stage ① Cross-Slice Titles Flow to Stage ⑤ Tester + Out-of-Scope Reviewer Demand Auto-Promotes to PASS_DEFERRED_EDGES ====================
      mockDiffFiles = [];
      let stage5TesterPrompt = '';
      scriptQueue = [
        {
          // ① Scanner finds 1 in-slice item on quotas/routes.ts (shared apps/cloud/src/quotas/ dir tie-breaks to active S-2.4.3!) + 1 cross-slice item on workflows/engine.ts
          text:
            '<SCAN_REPORT_JSON>' +
            JSON.stringify({
              verdict: 'NEEDS_OPTIMIZATION',
              healthScore: 68,
              summary: '发现 2 项问题（1 项配额保护 + 1 项取消任务自动恢复）',
              findings: [
                {
                  title: 'Free RPC 覆盖已耗尽 429 证据',
                  severity: 'high',
                  surface: 'cloud',
                  filePaths: ['apps/cloud/src/quotas/routes.ts'],
                  evidence: 'routes.ts:120',
                  description: '未校验旧行 exhausted 与 resetAt',
                },
                {
                  title: '手动取消后的任务被迟到 idle 自动重启',
                  severity: 'high',
                  surface: 'cloud',
                  filePaths: ['apps/cloud/src/workflows/engine.ts'],
                  evidence: 'engine.ts:2514',
                  description: 'maybeSafePointReturn 漏检 cancelled',
                },
              ],
            }) +
            '</SCAN_REPORT_JSON>',
        },
        {
          // ② Architect strictly scopes to quotas/routes.ts and puts manual-cancel recovery in nonGoals
          text:
            '<PLAN_SPEC_JSON>' +
            JSON.stringify({
              changeKind: 'bug_boundary',
              selectedFindingIndices: [0],
              title: '保护 429 耗尽证据免受 Free RPC 覆盖',
              rootCause: 'routes.ts 合并前未检查旧行状态',
              antiBandAidCheck: '在 upsertQuota 统一守卫',
              allowedFiles: ['apps/cloud/src/quotas/routes.ts'],
              nonGoals: ['手动取消后的自动恢复入口'],
              sevenStateContract: '空态与异常安全保留原证据',
              targetedTests: [],
            }) +
            '</PLAN_SPEC_JSON>',
        },
        {
          // ③ Implementer cleanly touches ONLY quotas/routes.ts
          setDiff: [
            {
              path: 'apps/cloud/src/quotas/routes.ts',
              status: 'modified',
              additions: 18,
              deletions: 4,
              patch: '@@ -120,4 +120,18 @@\n+// guard exhausted 429 evidence',
            },
          ],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"保护 429 证据","touchedFiles":["apps/cloud/src/quotas/routes.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>',
        },
        {
          // ④ Reviewer mistakenly demands out-of-scope edit to apps/cloud/src/workflows/engine.ts with hasDeterministicBlocker=true!
          // Cloud MUST deterministically convert this out-of-scope demand to deferredFindings & promote to PASS_DEFERRED_EDGES without burning rework rounds!
          text:
            '<REVIEW_VERDICT_JSON>' +
            JSON.stringify({
              verdict: 'REWORK',
              scopeOk: true,
              antiBandAidOk: true,
              hasDeterministicBlocker: true,
              summary: '配额路由改动完整，但取消恢复入口尚未修复',
              issues: [
                '请主控单独授权修复 apps/cloud/src/workflows/engine.ts:2513-2516，对 task.status === cancelled 直接返回。保留 apps/cloud/test/cross-harness-boundaries.test.ts 断言。',
              ],
            }) +
            '</REVIEW_VERDICT_JSON>',
        },
        {
          // ⑤ Tester MUST receive allowedFiles, nonGoals, and Stage ① cross-slice deferredSameSliceTitles!
          onStart: (p) => {
            stage5TesterPrompt = String(p.initialPrompt ?? '');
          },
          text: '<TEST_VERDICT_JSON>{"verdict":"PASS","summary":"白名单单测全绿","executedCommands":["pnpm typecheck"],"addedTests":[],"issues":[]}</TEST_VERDICT_JSON>',
        },
        {
          text: '<EVOLVER_FEEDBACK_JSON>{"nodeHealthScore":95,"summary":"零返工收口，越界需求自动分流入池","lessonTitle":null,"deferredFindings":[]}</EVOLVER_FEEDBACK_JSON>',
        },
      ];
      const runEStart = await apiJson<{ run: { id: string } }>(
        `/api/learnings/projects/${projectId}/feature-tree/run`,
        {
          method: 'POST',
          body: { nodeKey: 'harnesses.quota-watchdog-failover.ledger-takeover-resume' },
        },
      );
      expect(runEStart.status).toBe(201);
      const runEDone = await waitForRun(runEStart.data.run.id);
      expect(runEDone.status).toBe('review_ready');
      expect(runEDone.reworkRound).toBe(0);
      expect(runEDone.stages.find((s) => s.role === 'reviewer')?.verdict).toBe('PASS_DEFERRED_EDGES');
      expect(runEDone.gateReport?.reviewerOutOfScopePromoted).toBe(true);
      expect(stage5TesterPrompt).toContain('`apps/cloud/src/quotas/routes.ts`');
      expect(stage5TesterPrompt).toContain('手动取消后的自动恢复入口');
      expect(stage5TesterPrompt).toContain('手动取消后的任务被迟到 idle 自动重启');
      expect(stage5TesterPrompt).toContain('严禁越界造红灯');
      const optAfterE = await apiJson<{
        findings: Array<{ title: string; sourceRunId: string | null }>;
      }>(`/api/learnings/projects/${projectId}/optimizer`);
      expect(
        optAfterE.data.findings.some(
          (f) =>
            f.sourceRunId === runEStart.data.run.id &&
            f.title.includes('apps/cloud/src/workflows/engine.ts'),
        ),
      ).toBe(true);

      // ==================== Scenario F: Fullstack UI Slice (`S-1.3.2`) with Pure-Backend `bug_boundary` Plan Exempts Visible-UI Gate 2 ====================
      mockDiffFiles = [];
      scriptQueue = [
        {
          text:
            '<SCAN_REPORT_JSON>' +
            JSON.stringify({
              verdict: 'NEEDS_OPTIMIZATION',
              healthScore: 70,
              summary: '发现审批单飞认领竞态',
              findings: [
                {
                  title: '宿主机确认前已写入审批终态',
                  severity: 'high',
                  surface: 'cloud',
                  filePaths: ['apps/cloud/src/approvals/routes.ts'],
                  evidence: 'approvals/routes.ts:120',
                  description: 'RPC 确认前写入终态会导致刷新误报成功',
                },
              ],
            }) +
            '</SCAN_REPORT_JSON>',
        },
        {
          text:
            '<PLAN_SPEC_JSON>' +
            JSON.stringify({
              changeKind: 'bug_boundary',
              selectedFindingIndices: [0],
              title: '分离审批单飞认领与终态写入',
              rootCause: 'RPC 确认前写入终态',
              antiBandAidCheck: '条件更新分离认领与终态',
              allowedFiles: ['apps/cloud/src/approvals/routes.ts'],
              nonGoals: ['前端弹层 409 刷新归后续 UI 切片'],
              sevenStateContract: 'pending 等待确认后条件落库',
              targetedTests: [],
            }) +
            '</PLAN_SPEC_JSON>',
        },
        {
          setDiff: [
            {
              path: 'apps/cloud/src/approvals/routes.ts',
              status: 'modified',
              additions: 24,
              deletions: 6,
              patch: '@@ -120,6 +120,24 @@\n+// single-flight approval claim',
            },
          ],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"完成审批单飞认领","touchedFiles":["apps/cloud/src/approvals/routes.ts"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>',
        },
        {
          text: '<REVIEW_VERDICT_JSON>{"verdict":"PASS","scopeOk":true,"antiBandAidOk":true,"hasDeterministicBlocker":false,"summary":"后端审批契约通过","issues":[]}</REVIEW_VERDICT_JSON>',
        },
        {
          text: '<TEST_VERDICT_JSON>{"verdict":"PASS","summary":"定向单测通过","executedCommands":["pnpm typecheck"],"addedTests":[],"issues":[]}</TEST_VERDICT_JSON>',
        },
        {
          text: '<EVOLVER_FEEDBACK_JSON>{"nodeHealthScore":95,"summary":"全栈切片纯后端修复免除误报并顺利收敛","lessonTitle":null,"deferredFindings":[]}</EVOLVER_FEEDBACK_JSON>',
        },
      ];
      const runFStart = await apiJson<{ run: { id: string } }>(
        `/api/learnings/projects/${projectId}/feature-tree/run`,
        {
          method: 'POST',
          body: { nodeKey: 'workspace.streaming-timeline-cards.approval-rpc-receipts' },
        },
      );
      expect(runFStart.status).toBe(201);
      const runFDone = await waitForRun(runFStart.data.run.id);
      expect(runFDone.status).toBe('review_ready');
      expect(runFDone.reworkRound).toBe(0);
      expect(runFDone.gateReport?.uiVisibilityCheck).toMatchObject({
        required: false,
        passed: true,
      });

      // ==================== Scenario G: Multi-Slice Epic (S1 Backend -> S2 Frontend + coreLoopCompleteOk Rework) -> Single Complete Acceptance Card ====================
      mockDiffFiles = [];
      let slice2ReviewerPrompt = '';
      scriptQueue = [
        // ① Scanner detects overview-only half-baked feature (`core_loop_incomplete`)
        {
          text:
            '<SCAN_REPORT_JSON>' +
            JSON.stringify({
              verdict: 'NEEDS_OPTIMIZATION',
              healthScore: 62,
              summary: '审批策略仅有只读概览卡，缺后端实时消费、详情钻取与编辑撤回闭环',
              findings: [
                {
                  title: '审批策略仅展示概览无编辑撤回且后端未消费',
                  severity: 'high',
                  surface: 'ui_ux',
                  gapKind: 'core_loop_incomplete',
                  filePaths: [
                    'apps/cloud/src/approvals/routes.ts',
                    'apps/web/src/features/approvals/ApprovalSheet.tsx',
                  ],
                  evidence: 'ApprovalSheet.tsx:88',
                  description: '用户只能看到静态标签，无法查看详情、编辑或撤回策略',
                },
              ],
            }) +
            '</SCAN_REPORT_JSON>',
        },
        // ② Architect decomposes into S1 (Backend runtime truth) -> S2 (Frontend full lifecycle UI)
        {
          text:
            '<PLAN_SPEC_JSON>' +
            JSON.stringify({
              changeKind: 'ui_ux',
              selectedFindingIndices: [0],
              title: '审批策略后端消费与前端全生命周期闭环',
              rootCause: '原实现单轮摊大饼仅做了概览壳子，缺后端消费与前端编辑撤回',
              antiBandAidCheck: '同沙箱分两片按依赖逐片 100% 写深主业务四闭环',
              allowedFiles: ['apps/cloud/src/approvals/routes.ts'],
              nonGoals: ['不新增外部 Webhook 推送'],
              sevenStateContract: '覆盖空态、加载、乐观编辑与撤回回滚',
              targetedTests: [],
              epicSlices: [
                {
                  sliceId: 'S1',
                  title: '后端策略持久化校验与审批路由全消费点接通',
                  goal: '补齐策略编辑/撤回接口并在审批判定链路 100% 真实消费',
                  allowedFiles: ['apps/cloud/src/approvals/routes.ts'],
                  coreLoopChecklist: [
                    '策略保存校验与默认值回显',
                    '审批执行器真实消费新策略并区分历史审批快照',
                  ],
                  targetedTests: [],
                },
                {
                  sliceId: 'S2',
                  title: '前端详情钻取、编辑重配与撤回回执完整交互',
                  goal: '补齐详情抽屉、编辑保存、撤回确认与跨面板徽章同步',
                  allowedFiles: ['apps/web/src/features/approvals/ApprovalSheet.tsx'],
                  coreLoopChecklist: [
                    '点击卡片钻取完整策略与历史快照详情',
                    '支持编辑保存、一键撤回及顶部审批计数联动刷新',
                  ],
                  targetedTests: [],
                },
              ],
            }) +
            '</PLAN_SPEC_JSON>',
        },
        // S1 ③ Implementer (backend only — must NOT be blocked by ui_ux visible-UI guard because S2 owns frontend!)
        {
          setDiff: [
            {
              path: 'apps/cloud/src/approvals/routes.ts',
              status: 'modified',
              additions: 48,
              deletions: 8,
              patch: '@@ -80,8 +80,48 @@\n+// full backend policy CRUD + runtime consumer',
            },
          ],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"已完成策略 CRUD 与运行时消费","touchedFiles":["apps/cloud/src/approvals/routes.ts"],"selfTestNotes":"cloud unit green"}</IMPLEMENT_REPORT_JSON>',
        },
        // S1 ④ Reviewer PASS
        {
          text: '<REVIEW_VERDICT_JSON>{"verdict":"PASS","scopeOk":true,"antiBandAidOk":true,"coreLoopCompleteOk":true,"hasDeterministicBlocker":false,"summary":"S1 后端消费闭环完整","issues":[]}</REVIEW_VERDICT_JSON>',
        },
        // S1 ⑤ Tester PASS -> pipeline automatically advances to S2 ③ Implementer in SAME worktree!
        {
          text: '<TEST_VERDICT_JSON>{"verdict":"PASS","summary":"S1 路由与消费单测全绿","executedCommands":["vitest"],"addedTests":[],"issues":[]}</TEST_VERDICT_JSON>',
        },
        // S2 ③ Implementer Round 0 (writes overview-only card first, keeping S1 file intact in worktree!)
        {
          setDiff: [
            {
              path: 'apps/cloud/src/approvals/routes.ts',
              status: 'modified',
              additions: 48,
              deletions: 8,
              patch: '@@ -80,8 +80,48 @@\n+// full backend policy CRUD + runtime consumer',
            },
            {
              path: 'apps/web/src/features/approvals/ApprovalSheet.tsx',
              status: 'modified',
              additions: 32,
              deletions: 4,
              patch: '@@ -40,4 +40,32 @@\n+// read-only summary card only',
            },
          ],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"初版前端卡片","touchedFiles":["apps/web/src/features/approvals/ApprovalSheet.tsx"],"selfTestNotes":"ok"}</IMPLEMENT_REPORT_JSON>',
        },
        // S2 ④ Reviewer Round 0 catches incomplete core loop (`coreLoopCompleteOk: false`) and verify S1 file was NOT falsely flagged out-of-scope!
        {
          onStart: (p) => {
            slice2ReviewerPrompt = String(p.initialPrompt ?? '');
          },
          text: '<REVIEW_VERDICT_JSON>{"verdict":"REWORK","scopeOk":true,"antiBandAidOk":true,"coreLoopCompleteOk":false,"hasDeterministicBlocker":true,"summary":"S2 仅渲染了只读概览，缺少编辑与撤回按钮闭环","issues":["补齐策略编辑保存与撤回动作及顶部计数联动"]}</REVIEW_VERDICT_JSON>',
        },
        // S2 ③ Implementer Round 1 completes full 4-loop depth
        {
          setDiff: [
            {
              path: 'apps/cloud/src/approvals/routes.ts',
              status: 'modified',
              additions: 48,
              deletions: 8,
              patch: '@@ -80,8 +80,48 @@\n+// full backend policy CRUD + runtime consumer',
            },
            {
              path: 'apps/web/src/features/approvals/ApprovalSheet.tsx',
              status: 'modified',
              additions: 96,
              deletions: 6,
              patch: '@@ -40,6 +40,96 @@\n+// full detail drill-down + edit + revoke + badge sync',
            },
          ],
          text: '<IMPLEMENT_REPORT_JSON>{"summary":"已补齐详情钻取、编辑保存、撤回与徽章同步","touchedFiles":["apps/web/src/features/approvals/ApprovalSheet.tsx"],"selfTestNotes":"component tests green"}</IMPLEMENT_REPORT_JSON>',
        },
        // S2 ④ Reviewer Round 1 PASS
        {
          text: '<REVIEW_VERDICT_JSON>{"verdict":"PASS","scopeOk":true,"antiBandAidOk":true,"coreLoopCompleteOk":true,"hasDeterministicBlocker":false,"summary":"S2 前端四闭环完整实现","issues":[]}</REVIEW_VERDICT_JSON>',
        },
        // S2 ⑤ Tester PASS -> all 2 slices done -> launches ⑥ Evolver!
        {
          text: '<TEST_VERDICT_JSON>{"verdict":"PASS","summary":"S2 组件交互单测全绿","executedCommands":["vitest"],"addedTests":[],"issues":[]}</TEST_VERDICT_JSON>',
        },
        // ⑥ Evolver summarizes complete 2-slice Epic
        {
          text: '<EVOLVER_FEEDBACK_JSON>{"nodeHealthScore":96,"summary":"已通过 S1 后端消费 + S2 前端全生命周期两片纵深交付完整审批策略功能","lessonTitle":null,"deferredFindings":[]}</EVOLVER_FEEDBACK_JSON>',
        },
      ];
      const runGStart = await apiJson<{ run: { id: string } }>(
        `/api/learnings/projects/${projectId}/feature-tree/run`,
        {
          method: 'POST',
          body: { nodeKey: 'workspace.streaming-timeline-cards.approval-rpc-receipts' },
        },
      );
      expect(runGStart.status).toBe(201);
      const runGDone = await waitForRun(runGStart.data.run.id);
      expect(runGDone.status).toBe('review_ready');
      expect(runGDone.summary).toContain('完整功能验收卡');
      expect(slice2ReviewerPrompt).not.toContain('存在超出 allowedFiles 白名单的生产文件');
      expect(slice2ReviewerPrompt).toContain('ApprovalSheet.tsx');
      const runGDetailed = runGDone as unknown as {
        totalEpicSlices?: number;
        epicSliceReceipts?: Array<{
          sliceId: string;
          status: string;
          touchedFiles: string[];
          coreLoopCompleteOk?: boolean;
          reworkRoundsUsed?: number;
        }>;
      };
      expect(runGDetailed.totalEpicSlices).toBe(2);
      expect(runGDetailed.epicSliceReceipts).toHaveLength(2);
      expect(runGDetailed.epicSliceReceipts?.[0]).toMatchObject({
        sliceId: 'S1',
        status: 'passed',
        touchedFiles: ['apps/cloud/src/approvals/routes.ts'],
        coreLoopCompleteOk: true,
        reworkRoundsUsed: 0,
      });
      expect(runGDetailed.epicSliceReceipts?.[1]).toMatchObject({
        sliceId: 'S2',
        status: 'passed',
        touchedFiles: ['apps/web/src/features/approvals/ApprovalSheet.tsx'],
        coreLoopCompleteOk: true,
        reworkRoundsUsed: 1,
      });

      const [scan, , plan, implement, review, test, feedback] = discoveryScenario;
      const throughImplementation = [scan!, { text: plan!.text }, implement!];
      const runScript = async (steps: ScriptStep[]) => {
        mockDiffFiles = [];
        scriptQueue = [...steps];
        const launched = await apiJson<{ run: { id: string } }>(
          `/api/learnings/projects/${projectId}/feature-tree/run`,
          { method: 'POST', body: { nodeKey: 'hosts.pairing-wss-replay.hub-ackseq-isolation' } },
        );
        expect(launched.status).toBe(201);
        return waitForRun(launched.data.run.id);
      };
      const failDiff = () => {
        rejectNextDiff = true;
      };
      for (const [stage, steps] of [
        ['scanning', [{ text: '<SCAN_REPORT_JSON>{"verdict":"HEALTHY_NOOP","findings":[]}</SCAN_REPORT_JSON>', onStart: failDiff }]],
        ['planning', [scan!, { text: plan!.text, onStart: failDiff }]],
        ['reviewing', [...throughImplementation, { text: review!.text, onStart: failDiff }]],
        ['feedback', [...throughImplementation, review!, test!, { text: feedback!.text, onStart: failDiff }]],
      ] as const) {
        const held = await runScript([...steps]);
        expect(held.status).toBe('review_ready');
        expect(held.gateReport?.gate1Diff).toMatchObject({ passed: false, infraError: true, stage });
        if (stage !== 'feedback') expect(held.gateReport?.preTesterProdHashes).toBeUndefined();
        if (stage === 'reviewing') {
          expect(held.gateReport?.preReviewerFileHashes).toHaveProperty(['apps/cloud/src/hosts/hub.ts']);
        }
        const merge = await apiJson(`/api/learnings/optimization-runs/${held.id}/dispose`, {
          method: 'POST', body: { action: 'merge' },
        });
        expect(merge.status).toBeGreaterThanOrEqual(400);
        const discard = await apiJson(`/api/learnings/optimization-runs/${held.id}/dispose`, {
          method: 'POST', body: { action: 'discard' },
        });
        expect(discard.status).toBe(200);
      }

      // The tester restores one production edit to HEAD. Its PASS must trigger Gate 2 rework.
      const [first] = implement!.setDiff!;
      const second = { ...first!, path: 'apps/cloud/src/hosts/replay.ts', patch: '+// replay' };
      const spec = JSON.parse(plan!.text.split('<PLAN_SPEC_JSON>')[1]!.split('</PLAN_SPEC_JSON>')[0]!);
      const extendedPlan = {
        text: '<PLAN_SPEC_JSON>' + JSON.stringify({
          ...spec, allowedFiles: [first!.path, second.path],
        }) + '</PLAN_SPEC_JSON>',
      };
      let repairPrompt = '';
      let atReview = 0;
      let atTest = 0;
      const reverted = await runScript([
        scan!, extendedPlan,
        { ...implement!, setDiff: [first!, second] },
        { ...review!, onStart: () => { atReview = diffRequests; } },
        { ...test!, setDiff: [second], onStart: () => { atTest = diffRequests; } },
        {
          ...implement!,
          setDiff: [first!, second],
          onStart: (p) => { repairPrompt = p.initialPrompt ?? ''; },
        },
        review!, test!, feedback!,
      ]);
      expect(atTest - atReview).toBe(1);
      expect(reverted.reworkRound).toBe(1);
      expect(repairPrompt).toContain(first!.path);
      expect(repairPrompt).toContain('生产源码文件');
      expect(reverted.status).toBe('review_ready');
      const discarded = await apiJson(`/api/learnings/optimization-runs/${reverted.id}/dispose`, {
        method: 'POST', body: { action: 'discard' },
      });
      expect(discarded.status).toBe(200);

      for (const role of ['reviewer', 'tester']) {
        const malformed = role === 'reviewer'
          ? '<REVIEW_VERDICT_JSON>{}</REVIEW_VERDICT_JSON>'
          : '<TEST_VERDICT_JSON>{"verdict":"MAYBE","executedCommands":[]}</TEST_VERDICT_JSON>';
        const prompts: string[] = [];
        const badStep: ScriptStep = {
          text: malformed,
          onStart: (p) => prompts.push(p.initialPrompt ?? ''),
        };
        const failed = await runScript([
          ...throughImplementation,
          ...(role === 'tester' ? [review!] : []),
          badStep,
          badStep,
        ]);
        expect(failed.status).toBe('gate_failed');
        expect(failed.gateReport?.malformedStageVerdict).toBe(role);
        expect(prompts).toHaveLength(2);
        expect(prompts[1]).toEqual(prompts[0]);
        expect(prompts[1]).toContain(role === 'reviewer' ? '</REVIEW_VERDICT_JSON>' : '</TEST_VERDICT_JSON>');
      }
    } finally {
      hostWs?.close();
      await server.close();
    }
  }, 120_000);
});
