import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import {
  auditLogs,
  externalSessions,
  hostEvents,
  learningEpisodes,
  learningItems,
  learningRevisions,
  projects,
} from '../src/db/schema.js';
import {
  isFullAgentsMdDocument,
  mergeLearningFragmentIntoAgentsMd,
} from '../src/learning/agentsMdMerge.js';
import {
  buildPersonalAssistantWirePreamble,
  FUNCTIONAL_ARCHETYPE_BASELINES,
  GLOBAL_FOUNDATIONAL_LEARNINGS,
  neutralizeEmbeddedSlashCommands,
  PERSONAL_ASSISTANT_PREAMBLE_MARKER,
  redactLearningSecrets,
} from '../src/learning/persona.js';
import {
  cleanDialogueTurns,
  correlateInteractionArcs,
  inferMatchedArchetypeIds,
  isSystemWakeupOrProbeNoise,
  runDialogueCleaningAndDistillation,
} from '../src/learning/pipeline.js';
import { canonicalProjectRepoKey } from '../src/learning/projectOptimizer.js';
import {
  compileStageAwareAssistantPreamble,
  extractSolverCandidateLesson,
  isAutonomousL5SessionContext,
} from '../src/learning/rsiKernel.js';
import { LearningAndEvolutionService } from '../src/learning/service.js';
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

describe('4-Stage Dialogue Cleaning, Causal Correlation & Dual-Foundation /learn Engine', () => {
  it('shares one system-wakeup detector between the cleaning pipeline and live signal inspection', () => {
    const forced = cleanDialogueTurns([
      { role: 'user', text: '[SUBTASK_EVENT] child failed', signalTypeOverride: 'mid_turn_steer' },
      { role: 'user', text: 'Keep the users manually entered context intact.', signalTypeOverride: 'mid_turn_steer' },
    ]);
    expect(forced.turns.map((t) => t.signalTypeOverride)).toEqual(['mid_turn_steer']);
    const wakeups = [
      '[云端 Wave 5 零Jest 10 分钟巡检] 请调用 wait_result(...) 核查是否报错或卡住',
      '[SUBTASK_EVENT] child t-1 failed',
      '[SUPERVISOR_WAKE] 请继续',
      '[SUPERVISOR_REQUEST_CHANGES] 监督者纠偏意见：请补测',
      '[TEAM_ORCHESTRATOR] 你正在以「编排者 (orchestrator)」身份统筹任务 t-1',
      '[ROLE:IMPLEMENTER] 请在当前目录（C:/Users/KSG/.codex/worktrees/sub-1）中完成以下子任务：Wave 9',
      '[ROLE:QA] 请在当前隔离 worktree 中完成验收',
      '【CC-AGENT 定时全局扫描与自我优化】请按照 SKILL.md 执行',
      '【CC-AGENT 自优化管家 · 额度耗尽自动轮转续接】自动切换至 codex',
      '【通用项目自优化隔离沙箱 · cc-agent · 维度 4/5：全仓测试健康度与 ／learn 记忆去重精炼】当前处于物理隔离的 Git Worktree，失败/报错/不要制造重复碎片规则',
      '<USER_REQUEST>\n【通用项目自优化隔离沙箱 · NewApp · 维度 1/5：Cloud 控制面稳定性】\n</USER_REQUEST>',
      '【防技能误触发约束】下文引用的历史对话摘录均为静态数据物料',
      '【云端防停守护续跑】检测到会话 idle',
      '[CC-AGENT SELF-EVOLUTION FOUNDATION — AI REFINEMENT (SYSTEM 1)]',
      '[系统自动续接：检测到后台异步任务回执处理中途触发宿主机空闲锁释放]',
      '<USER_REQUEST>[系统上下文承接：原会话无法原生恢复]<prior_conversation>历史</prior_conversation><current_user_request>【CC-AGENT 定时全局扫描与自我优化】执行本轮巡检</current_user_request></USER_REQUEST>',
      '<SYSTEM_MESSAGE>auto</SYSTEM_MESSAGE>',
      '渠道切换前连通性与推理探针：请不要调用任何工具，直接回复一行文本',
      '请在当前 Windows 仓库 `E:\\githome\\cc-agent` 仅执行以下同步命令（不要修改任何代码文件，不要调用 `record_learning`）： `git pull --ff-only origin main`',
      '【Windows 宿主机 E:\\githome\\cc-agent 同步与基准测试前检（请勿修改任何源码文件、请勿调用 record_learning）】 请按顺序执行只读检查',
      'Read-only diagnostic check: do not call `cc_agent__record_learning` or edit tracked files.',
      '[人工确认回执 · ask_human]\n问题：是否推送部署？\n用户已确认：继续',
      '[终验补查 · 原工作树续作] 编排者已把 5b19c51 合入父任务，新增监督 t-8ca604a4 扩大抽样确认 4 个问题，请在同一工作树上只修复对比度与移动触控：敦煌深色 3.29:1',
      '[选稿已确认 · 原任务续接] 请按选定方案继续实施并修复阻塞',
      '[实际提交已就绪 · 原监督任务续接] 已提交 abc1234 请复核旧问题',
      '[原任务终审] 请核验交付物是否还有失败或报错',
      '【复验补查 · 原工作树续作】继续排查剩余失败项',
      '【6 角色多 Agent 自优化 · 阶段 ⑥ 反馈 Agent (Evolver · 轻量单轮总结沉淀) · cc-agent】 功能节点：slot-budget-sync-rollback 返工轮次：2',
      '【6 角色多 Agent 自优化 · 阶段 ③ 修复 Agent (Implementer · 第 2/3 轮热恢复返工) · cc-agent】 隔离分支：agent/t-opt-17d3aaf2',
      '【6 角色大问题并行修复 · 阶段 ① 扫描与去重核验 Agent (Scanner · 只读) · cc-agent】',
      '【全仓深度广度扫描 · 扫修分离问题池入池 · cc-agent】',
      '[WORKFLOW_REVIEW] 请严格审查以下缺陷修复的边界条件与报错',
      '[GOAL_CONTINUE · 第 2/25 轮] 请继续推进直至验收闭环',
      '   ',
    ];
    for (const text of wakeups) {
      expect(isSystemWakeupOrProbeNoise(text), text).toBe(true);
    }
    const genuine = [
      '报错了请继续',
      '云端的弹窗在 375px 下被裁切了，请修复',
      'record_learning 写入 SKILL.md 时报错了，请修复',
      '为什么刚才修复完成后没有调用 record_learning 沉淀经验？',
      '[P0] 终验前请修复移动触控 36px 和敦煌对比度问题',
      '[Bug] 提交后弹窗没有关闭，且报错了',
      '请在同一工作树上修复对比度，原任务继续做',
      '【CC-AGENT 自优化问题反馈】侧边栏按钮在 375px 下溢出，请修复',
      '【CC-AGENT 自优化体验优化建议】希望支持快捷键切换主题',
      '<USER_REQUEST>待发送队列一直闪烁</USER_REQUEST>',
      '<USER_REQUEST>[系统上下文承接：原会话无法原生恢复]<prior_conversation>历史</prior_conversation><current_user_request>弹窗在 375px 下被裁切了，请修复</current_user_request></USER_REQUEST>',
    ];
    for (const text of genuine) {
      expect(isSystemWakeupOrProbeNoise(text), text).toBe(false);
    }

    // External transcript re-ingestion of orchestrator relay headers (taskId=null) must drop noise with zero arcs
    const cleanedRelay = cleanDialogueTurns([
      {
        role: 'user',
        text: '[终验补查 · 原工作树续作] 编排者已把 5b19c51 合入父任务，请在同一工作树上只修复对比度与移动触控报错',
        taskId: null,
        sessionId: 'ext_relay_1',
        projectName: 'CC-AGENT',
      },
      {
        role: 'user',
        text: '[人工确认回执 · ask_human]\n问题：是否修复失败项？\n用户选择：是',
        taskId: null,
        sessionId: 'ext_relay_1',
        projectName: 'CC-AGENT',
      },
    ]);
    expect(cleanedRelay.turns).toHaveLength(0);
    expect(cleanedRelay.droppedNoiseCount).toBe(2);
    expect(
      correlateInteractionArcs(cleanedRelay.turns, { sourceKind: 'external_transcript' }),
    ).toHaveLength(0);

    // Pure terse deploy/push acks ("推送部署" / "部署更新" / "推送并部署" / "更新部署") must not emit standalone user_correction arcs
    const cleanedDeployAcks = cleanDialogueTurns([
      { role: 'user', text: '推送部署', taskId: 't_dep_1', projectName: 'CC-AGENT' },
      { role: 'user', text: '推送并部署！', taskId: 't_dep_2', projectName: 'CC-AGENT' },
      { role: 'user', text: '更新部署', taskId: 't_dep_3', projectName: 'CC-AGENT' },
      { role: 'user', text: '部署更新', taskId: 't_dep_4', projectName: 'CC-AGENT' },
      { role: 'user', text: '部署上线', taskId: 't_dep_5', projectName: 'CC-AGENT' },
      { role: 'user', text: '推送更新', taskId: 't_dep_6', projectName: 'CC-AGENT' },
    ]);
    expect(cleanedDeployAcks.turns.every((t) => t.isAckOrDeploy)).toBe(true);
    expect(
      correlateInteractionArcs(cleanedDeployAcks.turns, { sourceKind: 'live_session' }),
    ).toHaveLength(0);
  });

  it('canonicalizes multi-host copies of the same repository into one key so cross-project promotion never self-promotes', () => {
    expect(
      canonicalProjectRepoKey({ id: 'prj_mac', name: 'CC-AGENT', repoPath: '/Users/gordon/githome/CC-AGENT' }),
    ).toBe(
      canonicalProjectRepoKey({ id: 'prj_win', name: 'cc-agent', repoPath: 'E:\\githome\\cc-agent' }),
    );
    expect(
      canonicalProjectRepoKey({ id: 'prj_a', name: 'RepoA', githubRepo: 'https://github.com/Acme/App.git' }),
    ).toBe(
      canonicalProjectRepoKey({ id: 'prj_b', name: 'different-folder', githubRepo: 'acme/app' }),
    );
    expect(
      canonicalProjectRepoKey({ id: 'prj_cc', name: 'CC-AGENT', repoPath: '/tmp/CC-AGENT' }),
    ).not.toBe(
      canonicalProjectRepoKey({ id: 'prj_other', name: 'BrandNewSaaS', repoPath: '/tmp/BrandNewSaaS' }),
    );
  });

  it('only treats document-scale AGENTS.md payloads as full docs so comment/divider-led fragments merge safely', () => {
    expect(
      isFullAgentsMdDocument(
        '<coding_guidelines>\n# Rules\n\n## 1. Architecture\n- keep\n</coding_guidelines>',
      ),
    ).toBe(true);
    expect(isFullAgentsMdDocument('# Rules\n\n## 1. Architecture\n- keep')).toBe(true);
    expect(isFullAgentsMdDocument('---\nname: demo\n---\n\n# Demo')).toBe(true);
    expect(isFullAgentsMdDocument('<!-- learned note -->\n- **Rule**: single')).toBe(false);
    expect(isFullAgentsMdDocument('---\n- **Rule**: single')).toBe(false);
    expect(isFullAgentsMdDocument('<coding_guidelines>\n- **Rule**: unclosed')).toBe(false);
    expect(isFullAgentsMdDocument('# Single Title\n- **Rule**: one heading only')).toBe(false);

    const curated = '<coding_guidelines>\n# Rules\n\n## 1. A\n- **Existing**: keep.\n</coding_guidelines>\n';
    const fragment = '<!-- learned note -->\n- **New Rule**: merge me.';
    const merged = mergeLearningFragmentIntoAgentsMd(curated, fragment);
    expect(merged.changed).toBe(true);
    expect(merged.content).toContain('- **Existing**: keep.');
    expect(merged.content).toContain(fragment);
    expect(merged.content.trim().endsWith('</coding_guidelines>')).toBe(true);
  });

  it('keeps assistant attempts authoritative and never mines system/tool messages as user corrections', () => {
    const cleaned = cleanDialogueTurns([
      {
        role: 'user',
        text: '移动端 375px 弹窗排版错位报错了，请修复',
        sessionId: 's_hist_unit_1',
        projectName: 'CC-AGENT',
        timestamp: '2026-12-25T01:00:00Z',
      },
      {
        role: 'system',
        text: '不对，系统内部报错提示，不应被当成用户纠偏',
        sessionId: 's_hist_unit_1',
      },
      {
        role: 'tool',
        text: '不对，tool output failed 报错',
        sessionId: 's_hist_unit_1',
        toolError: true,
      },
      {
        role: 'assistant',
        text: '已定位弹窗样式并在 375px 下补全溢出兜底。',
        sessionId: 's_hist_unit_1',
        timestamp: '2026-12-25T01:02:00Z',
      },
    ]);
    expect(cleaned.droppedNoiseCount).toBe(1);
    const arcs = correlateInteractionArcs(cleaned.turns, { sourceKind: 'cloud_history' });
    expect(arcs).toHaveLength(1);
    expect(arcs[0]!.agentAttemptSummary).toContain('已定位弹窗样式');
    expect(arcs[0]!.agentAttemptSummary).not.toContain('tool output');
    expect(arcs[0]!.interventions.join(' ')).not.toContain('系统内部报错');
    expect(arcs[0]!.interventions.join(' ')).not.toContain('tool output');

    const noiseOnly = correlateInteractionArcs(
      cleanDialogueTurns([
        { role: 'system', text: '不对，系统报错请修复', sessionId: 's_hist_unit_noise' },
        { role: 'tool', text: '不对，工具报错 failed', sessionId: 's_hist_unit_noise', toolError: true },
      ]).turns,
      { sourceKind: 'cloud_history' },
    );
    expect(noiseOnly).toHaveLength(0);
  });

  it('Stage 1-3 unit: strips wakeups/logs, redacts secrets, correlates multi-turn arcs + git commits, and promotes cross-project clusters', () => {
    const rawTurns = [
      // Noise & system wakeups must be dropped
      { role: 'user' as const, text: '[SUBTASK_EVENT] child completed', taskId: 't1', projectName: 'CC-AGENT' },
      { role: 'user' as const, text: '【云端全局定时巡检唤醒】 核查状态', taskId: 't1', projectName: 'CC-AGENT' },
      { role: 'system' as const, text: 'internal system prompt', taskId: 't1', projectName: 'CC-AGENT' },
      // Multi-turn causal arc on CC-AGENT: Queue flicker + commit correlation
      {
        role: 'user' as const,
        text: '待发送队列一直闪烁无法操作，而且子任务的反馈也被阻塞在消息队列里，请参考 t3code 和 orca 的设计优化',
        timestamp: '2026-12-23T09:00:00Z',
        taskId: 't_queue',
        projectName: 'CC-AGENT',
        harness: 'codex',
        model: 'gpt-5.4',
      },
      {
        role: 'assistant' as const,
        text: '我先排查 apps/web/src/features/workbench/composer/QueueTray.tsx 中的队列轮询逻辑。',
        timestamp: '2026-12-23T09:01:00Z',
        taskId: 't_queue',
        projectName: 'CC-AGENT',
      },
      {
        role: 'user' as const,
        text: '还是不行，继续打磨功能交互，别出现很多冲突的使用方式',
        timestamp: '2026-12-23T09:05:00Z',
        taskId: 't_queue',
        projectName: 'CC-AGENT',
        signalTypeOverride: 'mid_turn_steer' as const,
      },
      {
        role: 'user' as const,
        text: '确认',
        timestamp: '2026-12-23T09:10:00Z',
        taskId: 't_queue',
        projectName: 'CC-AGENT',
      },
      // Cross-project arc with plaintext secret + pasted log -> must redact secret & flag secret guardrail
      {
        role: 'user' as const,
        text: '请看日志诊断修复：\nclient_secret: 3fe3b26f6eaff7790e866cbc1757b053\nAPI key sk-testsecret1234567890abcdef\n=== 1. 日志 ===\n{"ts":"2026-12-22","error":"503 timeout"}',
        timestamp: '2026-12-22T10:00:00Z',
        sessionId: 'ext_brain_1',
        projectName: 'brain-gateway',
        harness: 'antigravity',
      },
      // Aesthetic & mobile critique arc on another project -> reinforces global dual-viewport craft
      {
        role: 'user' as const,
        text: '目前整体界面的塑料感严重，移动端 iPhone Safari 排版全乱了，善用图标而不是堆砌文字',
        timestamp: '2026-12-21T10:00:00Z',
        sessionId: 'ext_other_2',
        projectName: 'new-saas-app',
        harness: 'claude',
      },
    ];

    const commits = [
      {
        sha: 'abc12345def67890',
        subject: 'fix(web): stabilize QueueTray anti-flicker and isolate subtask wakeups',
        dateIso: '2026-12-23T09:30:00Z',
        files: ['apps/web/src/features/workbench/composer/QueueTray.tsx'],
      },
    ];

    const cleaned = cleanDialogueTurns(rawTurns);
    expect(cleaned.droppedNoiseCount).toBe(3);
    expect(cleaned.secretsRedactedCount).toBe(1);
    expect(cleaned.turns.some((t) => t.humanIntentText.includes('3fe3b26f6eaff779'))).toBe(false);
    expect(cleaned.turns.some((t) => t.humanIntentText.includes('sk-testsecret'))).toBe(false);

    const arcs = correlateInteractionArcs(cleaned.turns, {
      sourceKind: 'local_corpus',
      commits,
    });
    expect(arcs.length).toBe(3);

    const queueArc = arcs.find((a) => a.taskId === 't_queue')!;
    expect(queueArc.iterationDepth).toBe(2);
    expect(queueArc.signalType).toBe('mid_turn_steer');
    expect(queueArc.resolutionSummary).toBe('确认');
    expect(queueArc.correlatedCommits.some((c) => c.sha === 'abc12345')).toBe(true);

    const secretArc = arcs.find((a) => a.projectName === 'brain-gateway')!;
    expect(secretArc.hadSecret).toBe(true);
    expect(secretArc.clusterKey).toBe('guardrail-secret-hygiene-and-loop-budget');
    expect(secretArc.userExcerpt).not.toContain('3fe3b26f6eaff779');

    const full = runDialogueCleaningAndDistillation(rawTurns, {
      sourceKind: 'local_corpus',
      commits,
    });
    expect(full.stats.matchedCommitCount).toBeGreaterThanOrEqual(1);
    expect(
      full.clusterUpdates.some(
        (u) => u.scope === 'project' && u.slug === 'composer-queue-and-streaming-stability',
      ),
    ).toBe(true);
    expect(
      full.clusterUpdates.some(
        (u) => u.scope === 'global' && u.slug === 'gordon-anti-plastic-dual-viewport-craft',
      ),
    ).toBe(true);

    // Verify wire preamble stays compact, embeds 6-Boundary Gate, and neutralizes slash commands
    const preamble = buildPersonalAssistantWirePreamble(
      GLOBAL_FOUNDATIONAL_LEARNINGS.map((g) => ({ ...g, status: 'applied', hitCount: 3 })),
      { projectName: 'MyNewApp' },
    );
    expect(preamble).toContain(PERSONAL_ASSISTANT_PREAMBLE_MARKER);
    expect(preamble).toContain('MyNewApp');
    expect(preamble).toContain('6-Boundary Gate');
    expect(preamble).toContain('单点功能诉求隐含异常轮转兜底');
    expect(preamble.length).toBeLessThanOrEqual(3200);
    expect(preamble).not.toMatch(/(?:^|[\s(`])\/(?:handoff|learn|plan|clear|compact)\b/i);

    // Embedded slash command neutralization must preserve Unix paths & URLs while neutralizing bare slash commands
    expect(neutralizeEmbeddedSlashCommands('先跑 /handoff 再触发 `/learn` 和“/plan”')).toBe(
      '先跑 ／handoff 再触发 `／learn` 和“／plan”',
    );
    expect(
      neutralizeEmbeddedSlashCommands(
        '路径 /Users/gordon/githome/CC-AGENT/apps/web/src/App.tsx 以及 https://cc.seasun-ai.com/api/health 保持原样',
      ),
    ).toBe(
      '路径 /Users/gordon/githome/CC-AGENT/apps/web/src/App.tsx 以及 https://cc.seasun-ai.com/api/health 保持原样',
    );

    // Direct secret redaction check
    const red = redactLearningSecrets('Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 配对码：AB12-CD34 ?code=abcdef1234567890');
    expect(red.hadSecret).toBe(true);
    expect(red.text).not.toContain('eyJhbGci');
    expect(red.text).not.toContain('AB12-CD34');
    expect(red.text).not.toContain('abcdef1234567890');
  });

  it('correlates multi-turn shallow-decomposition usability follow-ups into one 1.A archetype learning arc', () => {
    expect(FUNCTIONAL_ARCHETYPE_BASELINES).toHaveLength(5);
    for (const arch of FUNCTIONAL_ARCHETYPE_BASELINES) {
      expect(arch.mandatoryLoops.length).toBeGreaterThanOrEqual(4);
    }
    expect(inferMatchedArchetypeIds('加一个管家代办队列与轮转策略配置')).toEqual(
      expect.arrayContaining(['config_policy', 'async_queue_orchestration']),
    );

    const shallowEpicTurns = [
      {
        role: 'user' as const,
        text: '做一个管家自动代办和策略配置中心',
        taskId: 't_shallow_epic_1',
        projectName: 'AcmeConsole',
        timestamp: '2026-12-28T08:00:00Z',
      },
      {
        role: 'assistant' as const,
        text: '已完成自动代办概览卡片与策略列表展示。',
        taskId: 't_shallow_epic_1',
        projectName: 'AcmeConsole',
        timestamp: '2026-12-28T08:02:00Z',
      },
      {
        role: 'user' as const,
        text: '这里只能看不能改，也看不了详情，完全是个概览型半成品',
        taskId: 't_shallow_epic_1',
        projectName: 'AcmeConsole',
        timestamp: '2026-12-28T08:05:00Z',
      },
      {
        role: 'assistant' as const,
        text: '已补充详情弹窗。',
        taskId: 't_shallow_epic_1',
        projectName: 'AcmeConsole',
        timestamp: '2026-12-28T08:07:00Z',
      },
      {
        role: 'user' as const,
        text: '策略配置保存了后端没生效，还要补上取消和批量处理功能',
        taskId: 't_shallow_epic_1',
        projectName: 'AcmeConsole',
        timestamp: '2026-12-28T08:10:00Z',
      },
    ];

    const distilled = runDialogueCleaningAndDistillation(shallowEpicTurns, {
      sourceKind: 'live_session',
    });
    expect(distilled.arcs).toHaveLength(1);
    const arc = distilled.arcs[0]!;
    expect(arc.signalType).toBe('shallow_decomposition_followup');
    expect(arc.iterationDepth).toBe(2);
    expect(arc.signalWeight).toBeGreaterThanOrEqual(5);
    expect(arc.initialGoal).toContain('管家自动代办');
    expect(arc.clusterKey).toBe('expr-one-sentence-epic-requires-subfeature-tree-before-code');
    expect(
      distilled.clusterUpdates.some(
        (u) =>
          u.scope === 'global' &&
          u.slug === 'expr-one-sentence-epic-requires-subfeature-tree-before-code',
      ),
    ).toBe(true);

    const preamble = buildPersonalAssistantWirePreamble(
      GLOBAL_FOUNDATIONAL_LEARNINGS.map((g) => ({ ...g, status: 'applied', hitCount: 3 })),
      { projectName: 'AcmeConsole' },
    );
    expect(preamble).toContain('1.A');
    expect(preamble).toContain('一句话/大需求隐含子功能纵深拆解树');
    expect(preamble.length).toBeLessThanOrEqual(3200);
  });

  it('captures frequent-E2E latency critiques and compiles 7-state micro-spec + tiered verification into Turn-1 preamble', () => {
    const e2eTurns = [
      {
        role: 'user' as const,
        text: '分析为什么这个会话里需求的迭代能覆盖较多的边界情况，并且能做出详尽的功能拆分',
        taskId: 't_rs_review',
        projectName: 'cc-agent-rs',
        timestamp: '2026-12-25T03:05:00Z',
      },
      {
        role: 'assistant' as const,
        text: '该会话通过 UC/B 场景红线、FD 数值细则与七态 Zero-Stub 微规格卡和双轴审查锁死了边界。',
        taskId: 't_rs_review',
        projectName: 'cc-agent-rs',
        timestamp: '2026-12-25T03:08:00Z',
      },
      {
        role: 'user' as const,
        text: '我认可会话的产出效果，但我不认可这个会话频繁的e2e测试导致的耗时增加',
        taskId: 't_rs_review',
        projectName: 'cc-agent-rs',
        timestamp: '2026-12-25T03:15:00Z',
      },
    ];

    const cleaned = cleanDialogueTurns(e2eTurns);
    const critiqueTurn = cleaned.turns.find((t) => t.humanIntentText.includes('频繁的e2e测试'));
    expect(critiqueTurn?.isCorrection).toBe(true);

    const distilled = runDialogueCleaningAndDistillation(e2eTurns, {
      sourceKind: 'live_session',
    });
    expect(distilled.arcs.length).toBeGreaterThanOrEqual(1);
    expect(
      distilled.clusterUpdates.some(
        (u) => u.scope === 'global' && u.slug === 'guardrail-tiered-verification-no-per-slice-e2e',
      ),
    ).toBe(true);
    expect(
      distilled.clusterUpdates.some(
        (u) => u.scope === 'global' && u.slug === 'micro-spec-and-tiered-verification',
      ),
    ).toBe(true);

    // Every global portable_skill seed must have valid single-line YAML frontmatter (<= 170 chars with "Use when")
    for (const sk of GLOBAL_FOUNDATIONAL_LEARNINGS.filter((g) => g.kind === 'skill')) {
      const m = sk.contentMarkdown.match(/^---\nname: ([a-z0-9-]+)\ndescription: ([^\n]+)\n/);
      expect(m, `invalid frontmatter on ${sk.slug}`).toBeTruthy();
      expect(m![1]).toBe(sk.slug);
      expect(m![2]!.length).toBeLessThanOrEqual(170);
      expect(m![2]).toContain('Use when');
    }

    // Verify Turn-1 Stage-Aware preamble stays <= 3200 chars, includes micro-spec skill,
    // and dynamically mounts guardrail-tiered-verification-no-per-slice-e2e when domain_triggered
    const compiled = compileStageAwareAssistantPreamble(
      GLOBAL_FOUNDATIONAL_LEARNINGS.map((g, idx) => ({
        id: `lrn_seed_${idx}`,
        ...g,
        status: 'applied',
        hitCount: 5,
        injectionTier:
          g.slug === 'guardrail-tiered-verification-no-per-slice-e2e'
            ? 'domain_triggered'
            : g.injectionTier ?? (g.kind === 'skill' ? 'on_demand_skill' : 'turn1_core'),
      })),
      {
        projectName: 'NewClientApp',
        prompt: '帮我拆分前端页面微切片并规划 Playwright E2E 验证方案',
      },
    );
    expect(compiled.preamble.length).toBeLessThanOrEqual(3200);
    expect(compiled.preamble).toContain('micro-spec-and-tiered-verification');
    expect(compiled.preamble).toContain('七态零假控件微规格卡');
    expect(compiled.preamble).toContain('Stage/Domain-Triggered Rules');
    expect(compiled.preamble).toContain('分层验证门禁');
    expect(compiled.preamble).not.toMatch(/(?:^|[\s(`])\/(?:handoff|learn|plan|clear|compact)\b/i);

    // Solver candidate micro-reflection must never degrade to a 1-3 char streaming stub (e.g. "我")
    const stubLesson = extractSolverCandidateLesson({
      initialPrompt: '清理构建缓存并验证端口占用',
      corrections: ['不用了，帮我清空 target 目录'],
      finalAssistantSummary: '我',
      touchedFiles: [],
      harness: 'codex',
      model: 'gpt-5.4',
    });
    expect(stubLesson).toBeTruthy();
    expect(stubLesson!.strippedRule).toBe('不用了，帮我清空 target 目录');

    const richLesson = extractSolverCandidateLesson({
      initialPrompt: '排查数据库写入报错',
      corrections: ['不要用随机 UUID 排序事件表'],
      finalAssistantSummary: '已将 host_events 倒序查询统一改为 created_at DESC, seq DESC',
      touchedFiles: ['apps/cloud/src/sessions/service.ts'],
      harness: 'codex',
      model: 'gpt-5.4',
    });
    expect(richLesson).toBeTruthy();
    expect(richLesson!.strippedRule).toBe('已将 host_events 倒序查询统一改为 created_at DESC, seq DESC');
  });

  describe('Live Cloud Integration: Corpus Ingestion, Global Skill Sync, New-Project Preamble Injection & Bottom-Layer Live Hooks', () => {
    let server: RunningCloudServer;
    let hostWs: WebSocket | null = null;
    let sessionCookie = '';
    let csrfToken = '';
    let hostId = '';
    let deviceToken = '';
    let ccProjectId = '';
    let newProjectId = '';
    const sentPrompts: Array<{
      taskId?: string;
      prompt: string;
      kind: string;
      harness?: string;
      model?: string;
      effort?: string;
      permissionLevel?: string;
    }> = [];
    const writtenFiles: Array<{ scope?: string; repoPath?: string; relPath: string; content: string }> = [];
    let hostEventSeq = 0;
    let extraEventSeq = 100000;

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

    function learningService(requestHost = vi.fn()) {
      return new LearningAndEvolutionService({
        db: server.dbHandle.db,
        hub: {
          isHostOnline: () => true,
          hasHostCapability: () => true,
          requestHost,
        } as never,
        sessionService: { onTaskTurnSettled: vi.fn() } as never,
      });
    }

    beforeAll(async () => {
      server = await startCloudServer({
        port: 0,
        databaseUrl: 'pglite://memory',
        sessionSecret: 'test-cleaning-pipeline-secret-32-chars!',
        bootstrapToken: 'test-cleaning-pipeline-bootstrap',
        publicOrigin: 'http://localhost:5173',
        enableAutoResidentBootstrap: false,
      });

      const startRes = await apiJson<{ userId: string; totpSecret: string }>(
        '/api/auth/bootstrap/start',
        {
          method: 'POST',
          body: {
            bootstrapToken: 'test-cleaning-pipeline-bootstrap',
            username: 'gordon',
            displayName: 'Gordon',
          },
        },
      );
      const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'test-cleaning-pipeline-bootstrap',
          userId: startRes.data.userId,
          username: 'gordon',
          displayName: 'Gordon',
          totpSecret: startRes.data.totpSecret,
          totpCode: generateTotpCode(startRes.data.totpSecret),
        },
      });
      sessionCookie = extractCookie(comp.setCookie, 'cc_session') ?? '';
      csrfToken = comp.data.csrfToken;

      const pair = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
        method: 'POST',
        body: { labelHint: 'MAC-DEV' },
      });
      const exchanged = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pair.data.code,
          name: 'MAC-DEV',
          os: 'darwin',
          arch: 'arm64',
          version: '0.4.24',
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
                name: 'MAC-DEV',
                os: 'darwin',
                arch: 'arm64',
                version: '0.4.24',
                lastSeq: 0,
                capabilities: ['skills.catalog', 'learning.write', 'learning.write_global', 'session.steer'],
                clis: [
                  { kind: 'codex', installed: true, credentialPresent: true },
                  { kind: 'droid', installed: true, credentialPresent: true },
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
            const p = (frame.payload ?? {}) as { repoPath?: string };
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      worktreePath: p.repoPath || '/Users/gordon/githome/new-saas',
                      branchName: 'main',
                      baseBranch: 'main',
                      mode: 'main_dir',
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'git.worktree.read_file') {
            const p = (frame.payload ?? {}) as { worktreePath?: string; relPath?: string };
            const isCustomExisting =
              p.relPath === 'AGENTS.md' && String(p.worktreePath || '').includes('custom-existing-repo');
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: isCustomExisting
                      ? { exists: true, content: '# Existing Custom Repo Rules\nDo not overwrite me.' }
                      : { exists: false, content: '' },
                  },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'git.learning.write') {
            const p = (frame.payload ?? {}) as {
              scope?: string;
              repoPath?: string;
              relPath: string;
              content: string;
            };
            writtenFiles.push(p);
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      path: p.scope === 'global' ? `/Users/gordon/${p.relPath}` : `${p.repoPath}/${p.relPath}`,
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
                  { hostId, items: [] },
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
              effort?: string;
              permissionLevel?: string;
            };
            const txt = p.initialPrompt ?? p.prompt ?? '';
            if (txt) {
              sentPrompts.push({
                taskId: p.taskId,
                prompt: txt,
                kind: frame.type,
                harness: p.harness,
                model: p.model,
                effort: p.effort,
                permissionLevel: p.permissionLevel,
              });
            }
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  { ok: true, data: { sessionId: p.sessionId ?? 'ses_mock', externalThreadId: 'ext_1' } },
                  { id: frame.id },
                ),
              ),
            );
          }
        });
        ws.on('error', reject);
      });

      const ccProj = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: {
          hostId,
          name: 'CC-AGENT',
          repoPath: '/Users/gordon/githome/CC-AGENT',
          defaultBranch: 'main',
        },
      });
      ccProjectId = ccProj.data.id;

      const newProj = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: {
          hostId,
          name: 'MyBrandNewSaaS',
          repoPath: '/Users/gordon/githome/MyBrandNewSaaS',
          defaultBranch: 'main',
        },
      });
      newProjectId = newProj.data.id;
    });

    afterAll(async () => {
      hostWs?.close();
      await server?.close();
    });

    it('ingests historical corpus, syncs global portable skills to host ~/.agents/, injects personal profile into brand-new project Turn 1, captures live steers/redacts secrets, and supports MCP consume_learning_episodes', async () => {
      // 1. Ingest historical dialogue corpus + git commits via REST pipeline
      const ingest = await apiJson<{
        stats: { cleanedTurnCount: number; droppedNoiseCount: number; correlatedArcCount: number; matchedCommitCount: number };
        persistedEpisodes: number;
        updatedLearningCount: number;
        globalHostsSynced: string[];
      }>('/api/learnings/pipeline/ingest-corpus', {
        method: 'POST',
        body: {
          sourceKind: 'local_corpus',
          projectId: ccProjectId,
          projectName: 'CC-AGENT',
          turns: [
            { role: 'user', text: '[SUBTASK_EVENT] noise', sessionId: 's1', projectName: 'CC-AGENT' },
            {
              role: 'user',
              text: '整体界面塑料感太严重，应该善用图标而不是堆砌文字，请先出设计稿并兼容移动端 Safari',
              sessionId: 's1',
              projectName: 'CC-AGENT',
              timestamp: '2026-12-20T10:00:00Z',
            },
            {
              role: 'user',
              text: '待发送队列一直闪烁无法操作，子任务通知阻塞在队列里',
              sessionId: 's2',
              projectName: 'CC-AGENT',
              timestamp: '2026-12-23T08:00:00Z',
            },
          ],
          commits: [
            {
              sha: 'deadbeef1234',
              subject: 'fix(web): stabilize QueueTray flicker and isolate subtask wakeups',
              dateIso: '2026-12-23T09:00:00Z',
              files: ['apps/web/src/features/workbench/composer/QueueTray.tsx'],
            },
          ],
        },
      });
      expect(ingest.status).toBe(200);
      expect(ingest.data.stats.droppedNoiseCount).toBe(1);
      expect(ingest.data.stats.correlatedArcCount).toBe(2);
      expect(ingest.data.stats.matchedCommitCount).toBeGreaterThanOrEqual(1);
      expect(ingest.data.persistedEpisodes).toBe(2);
      expect(ingest.data.updatedLearningCount).toBeGreaterThanOrEqual(2);
      expect(ingest.data.globalHostsSynced).toContain(hostId);

      // Verify host received global portable skills writes (`scope: 'global'`)
      expect(
        writtenFiles.some(
          (w) => w.scope === 'global' && w.relPath === '.agents/skills/personal-preflight-coach/SKILL.md',
        ),
      ).toBe(true);
      expect(
        writtenFiles.some(
          (w) => w.scope === 'global' && w.relPath === '.agents/skills/dual-viewport-ui-craft/SKILL.md',
        ),
      ).toBe(true);
      expect(
        writtenFiles.some(
          (w) =>
            w.scope === 'global' &&
            w.relPath === '.agents/rules/guardrail-tiered-verification-no-per-slice-e2e.md',
        ),
      ).toBe(true);
      const microSpecSkillWrite = writtenFiles.find(
        (w) =>
          w.scope === 'global' &&
          w.relPath === '.agents/skills/micro-spec-and-tiered-verification/SKILL.md',
      );
      expect(microSpecSkillWrite).toBeTruthy();
      expect(microSpecSkillWrite!.content).toMatch(
        /^---\nname: micro-spec-and-tiered-verification\ndescription: [^\n]+Use when[^\n]*\n/,
      );

      // Verify idempotency: re-ingesting identical corpus adds 0 duplicate episodes
      const reIngest = await apiJson<{ persistedEpisodes: number; updatedLearningCount: number }>(
        '/api/learnings/pipeline/ingest-corpus',
        {
          method: 'POST',
          body: {
            sourceKind: 'local_corpus',
            projectId: ccProjectId,
            projectName: 'CC-AGENT',
            turns: [
              {
                role: 'user',
                text: '待发送队列一直闪烁无法操作，子任务通知阻塞在队列里',
                sessionId: 's2',
                projectName: 'CC-AGENT',
                timestamp: '2026-12-23T08:00:00Z',
              },
            ],
          },
        },
      );
      expect(reIngest.status).toBe(200);
      expect(reIngest.data.persistedEpisodes).toBe(0);
      expect(reIngest.data.updatedLearningCount).toBe(0);
      const live = learningService();
      await expect(live.ingestLiveOperationSignal({
        text: '[SUBTASK_EVENT] child completed', signalTypeOverride: 'mid_turn_steer',
      })).resolves.toEqual({ captured: 0, episodeIds: [] });

      // 2. Start a task on a BRAND-NEW unrelated project -> Turn 1 wire prompt MUST include Personal Assistant Profile & Guardrails, while visible bubble stays clean!
      const newTask = await apiJson<{ id: string }>('/api/tasks', {
        method: 'POST',
        body: {
          projectId: newProjectId,
          hostId,
          title: '搭建新 SaaS 计费系统',
          description: '帮我新建一个 SaaS 账单与订阅管理页面',
          mode: 'main_dir',
          harness: 'codex',
          model: 'gpt-5.4',
          autoStart: true,
        },
      });
      expect(newTask.status).toBe(201);
      const startPrompt = sentPrompts.find(
        (p) => p.taskId === newTask.data.id && p.kind === 'session.start',
      );
      expect(startPrompt?.prompt).toContain(PERSONAL_ASSISTANT_PREAMBLE_MARKER);
      expect(startPrompt?.prompt).toContain('MyBrandNewSaaS');
      expect(startPrompt?.prompt).toContain('帮我新建一个 SaaS 账单与订阅管理页面');

      const detail = await apiJson<{
        events: Array<{ eventType: string; payload: { role?: string; text?: string } }>;
      }>(`/api/tasks/${newTask.data.id}`);
      const firstUserBubble = detail.data.events.find(
        (e) => e.eventType === 'message' && e.payload?.role === 'user',
      );
      expect(firstUserBubble?.payload?.text).toBe('帮我新建一个 SaaS 账单与订阅管理页面');

      // 3. Mid-turn Steer with a secret -> captured automatically in learning_episodes with secret redacted!
      const steerRes = await apiJson<{ steered: boolean }>(`/api/tasks/${newTask.data.id}/messages`, {
        method: 'POST',
        body: {
          dispatchMode: 'steer',
          prompt: '不对，这里按钮太挤了而且 client_secret: supersecretvalue999 报错，请改用图标',
        },
      });
      expect(steerRes.status).toBe(200);

      // Give async non-blocking capture a tick
      await new Promise((r) => setTimeout(r, 80));

      const eps = await apiJson<{
        items: Array<{ id: string; signalType: string; userExcerpt: string; status: string }>;
        counts: { pending: number; distilled: number; total: number };
      }>(`/api/learnings/episodes?taskId=${encodeURIComponent(newTask.data.id)}`);
      expect(eps.status).toBe(200);
      expect(eps.data.items.some((e) => e.signalType === 'mid_turn_steer')).toBe(true);
      expect(
        eps.data.items.every((e) => !e.userExcerpt.includes('supersecretvalue999')),
      ).toBe(true);

      // 4. Bootstrap brand-new project with personal AGENTS.md -> auto-syncs CLAUDE.md + GEMINI.md
      const boot = await apiJson<{ writtenToHost: boolean; syncedFiles: string[] }>(
        `/api/learnings/projects/${newProjectId}/bootstrap`,
        { method: 'POST', body: {} },
      );
      expect(boot.status).toBe(200);
      expect(boot.data.writtenToHost).toBe(true);
      expect(boot.data.syncedFiles).toEqual(['CLAUDE.md', 'GEMINI.md']);

      // 5. MCP consume_learning_episodes + record_learning(scope: 'global')
      const mcpHeaders = {
        authorization: `Bearer ${deviceToken}`,
        'x-cc-task-id': newTask.data.id,
      };
      const pendingEpId = eps.data.items[0]!.id;
      const markRes = await apiJson<{
        result: { structuredContent: { ok: boolean; updatedCount: number } };
      }>('/api/mcp/host', {
        method: 'POST',
        headers: mcpHeaders,
        body: {
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: {
            name: 'consume_learning_episodes',
            arguments: { action: 'mark', episodeIds: [pendingEpId], status: 'distilled' },
          },
        },
      });
      expect(markRes.status).toBe(200);
      expect(markRes.data.result.structuredContent.ok).toBe(true);
      expect(markRes.data.result.structuredContent.updatedCount).toBe(1);

      const globalRec = await apiJson<{
        result: { structuredContent: { item: { scope: string; category: string; status: string } } };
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
              scope: 'global',
              category: 'defect_guardrail',
              kind: 'rule',
              slug: 'guardrail-test-custom',
              title: '测试自定义全局护栏',
              contentMarkdown: '# Custom Guardrail\n- Always verify.',
              apply: true,
            },
          },
        },
      });
      expect(globalRec.status).toBe(200);
      expect(globalRec.data.result.structuredContent.item.scope).toBe('global');
      expect(globalRec.data.result.structuredContent.item.category).toBe('defect_guardrail');
      expect(globalRec.data.result.structuredContent.item.status).toBe('applied');

      // 6. Decoupled Two-System Architecture: System 1 (Self-Evolution Foundation) vs System 2 (CC-AGENT Self-Optimization)
      // Bind System 2 (CC-AGENT Resident Optimizer) to claude/opus, while binding System 1 (Foundation Refiner) to codex/gpt-5.4
      const sys2Bind = await apiJson<{
        task: { id: string; effectiveHarness: string; effectiveModel: string };
      }>('/api/learnings/resident/executor', {
        method: 'POST',
        body: {
          harness: 'claude',
          channelId: null,
          model: 'opus',
          effort: 'high',
        },
      });
      expect(sys2Bind.status).toBe(200);
      expect(sys2Bind.data.task.effectiveHarness).toBe('claude');
      expect(sys2Bind.data.task.effectiveModel).toBe('opus');

      const sys1Bind = await apiJson<{
        config: {
          harness: string;
          model: string;
          effort: string;
          fallbackExecutors: Array<{ harness: string; model: string }>;
          autoPoolFallbackEnabled: boolean;
        };
        rotationChain: {
          fallbackExecutors: Array<{ harness: string; model: string }>;
          slots: Array<{ slotIndex: number; harness: string; healthy: boolean }>;
        };
        globalCounts: { personaStyle: number; expressionDefect: number; defectGuardrail: number; portableSkill: number; total: number };
      }>('/api/learnings/foundation/executor', {
        method: 'POST',
        body: {
          harness: 'codex',
          channelId: null,
          model: 'gpt-5.4',
          effort: 'high',
          fallbackExecutors: [
            { harness: 'droid', channelId: null, model: 'deepseek-v4.1-flash', effort: 'high' },
            { harness: 'claude', channelId: null, model: 'opus', effort: 'high' },
          ],
          autoPoolFallbackEnabled: true,
        },
      });
      expect(sys1Bind.status).toBe(200);
      expect(sys1Bind.data.config.harness).toBe('codex');
      expect(sys1Bind.data.config.model).toBe('gpt-5.4');
      expect(sys1Bind.data.config.fallbackExecutors.map((f) => f.harness)).toEqual(['droid', 'claude']);
      expect(sys1Bind.data.rotationChain.slots.length).toBe(3);
      // 4 empirically grounded expression_defect items (incl. 6-boundary completeness) must be seeded in System 1 Foundation!
      expect(sys1Bind.data.globalCounts.expressionDefect).toBeGreaterThanOrEqual(4);

      // Verify System 1 update did NOT mutate System 2's independent model binding!
      const sys2Status = await apiJson<{
        task: { effectiveHarness: string; effectiveModel: string; status: string };
        foundationDependency: { active: boolean; expressionDefectCount: number; personaStyleCount: number };
        auditDimensions: Array<{ slug: string; isNext: boolean }>;
      }>('/api/learnings/self-optimization');
      expect(sys2Status.status).toBe(200);
      expect(sys2Status.data.task.effectiveHarness).toBe('claude');
      expect(sys2Status.data.task.effectiveModel).toBe('opus');
      expect(sys2Status.data.foundationDependency.active).toBe(true);
      expect(sys2Status.data.foundationDependency.expressionDefectCount).toBeGreaterThanOrEqual(4);
      expect(sys2Status.data.auditDimensions.length).toBe(6);
      expect(
        sys2Status.data.auditDimensions.some((d) => d.slug === 'web-visible-ui-ux'),
      ).toBe(true);
      expect(
        sys2Status.data.auditDimensions.some((d) => d.slug === 'detail-and-boundary-completeness'),
      ).toBe(true);

      // Insert a high-signal unclustered episode (regex cannot match it -> remains pending for System 1 AI refinement!)
      const unclusteredIngest = await apiJson<{ persistedEpisodes: number }>(
        '/api/learnings/pipeline/ingest-corpus',
        {
          method: 'POST',
          body: {
            sourceKind: 'local_corpus',
            projectId: newProjectId,
            projectName: 'BrandNewSaaS',
            hostId,
            syncGlobalSkills: false,
            turns: [
              {
                role: 'user',
                sessionId: 'ext_ai_novel',
                text: '以后所有财务导出报表都必须默认带千分位与导出时间戳，不要每次漏掉。',
              },
              {
                role: 'assistant',
                sessionId: 'ext_ai_novel',
                text: '好的，已补充导出格式化函数。',
              },
              {
                role: 'user',
                sessionId: 'ext_ai_novel',
                text: '不对，CSV 和 Excel 两个入口里你还是漏改了千分位格式化，请重新统一核对！',
              },
            ],
          },
        },
      );
      expect(unclusteredIngest.status).toBe(200);
      expect(unclusteredIngest.data.persistedEpisodes).toBeGreaterThanOrEqual(1);

      // Mark BOTH Primary (codex) AND Fallback #1 (droid) exhausted in quota_states ->
      // System 1 AI must follow the ordered rotation chain onto Fallback #2 (claude, fallbackSlotIndex=2)
      // WITHOUT mutating System 1's saved Primary + fallback chain or System 2's task!
      const { quotaStates: quotaStatesTable } = await import('../src/db/schema.js');
      await server.dbHandle.db.insert(quotaStatesTable).values([
        {
          id: 'qs_test_codex_exhausted',
          hostId,
          harness: 'codex',
          modelKey: 'codex-account',
          status: 'exhausted',
          usedPercent: 100,
          source: 'active_rpc',
        },
        {
          id: 'qs_test_droid_exhausted',
          hostId,
          harness: 'droid',
          modelKey: 'droid-account',
          status: 'exhausted',
          usedPercent: 100,
          source: 'active_rpc',
        },
      ]);

      const batchIds = Array.from({ length: 6 }, (_, i) => `ep_half_${i}`);
      const externalId = 'ep_external';
      const outsidePendingId = 'ep_outside_pending';
      await server.dbHandle.db.insert(learningEpisodes).values([
        ...[...batchIds, externalId].map((id) => ({
          id,
          dedupKey: id,
          signalType: 'user_correction',
          signalWeight: 20,
          userExcerpt: id,
        })),
        {
          id: outsidePendingId,
          dedupKey: outsidePendingId,
          signalType: 'user_correction',
          signalWeight: 1,
          userExcerpt: outsidePendingId,
        },
      ]);

      const refineAiRes = await apiJson<{
        triggered: boolean;
        reason: string;
        sessionId?: string;
        candidateCount: number;
        executor?: {
          harness: string;
          model: string;
          usedFallback: boolean;
          fallbackSlotIndex?: number | null;
          fallbackReason: string | null;
        };
        foundation: {
          config: {
            harness: string;
            model: string;
            fallbackExecutors: Array<{ harness: string; model: string }>;
          };
          aiRefinement: { running: boolean; sessionId: string | null };
        };
      }>('/api/learnings/foundation/refine-ai', {
        method: 'POST',
        body: { maxBatches: 1 },
      });
      expect(refineAiRes.status).toBe(202);
      expect(refineAiRes.data.triggered).toBe(true);
      expect(refineAiRes.data.candidateCount).toBeGreaterThanOrEqual(1);
      expect(refineAiRes.data.executor?.usedFallback).toBe(true);
      expect(refineAiRes.data.executor?.fallbackSlotIndex).toBe(2);
      expect(refineAiRes.data.executor?.harness).toBe('claude');
      expect(refineAiRes.data.foundation.aiRefinement.running).toBe(true);
      // Saved System 1 primary binding & rotation chain stay intact even when backup #2 ran
      expect(refineAiRes.data.foundation.config.harness).toBe('codex');
      expect(refineAiRes.data.foundation.config.model).toBe('gpt-5.4');
      expect(refineAiRes.data.foundation.config.fallbackExecutors.length).toBe(2);

      // System 1's invisible carrier task (`t-foundation-*`) MUST NEVER appear in GET /api/tasks!
      const allVisibleTasks = await apiJson<{ items: Array<{ id: string }> }>('/api/tasks');
      expect(allVisibleTasks.status).toBe(200);
      expect(allVisibleTasks.data.items.some((t) => t.id.startsWith('t-foundation-'))).toBe(false);

      const aiDistillStart = sentPrompts.find((p) =>
        p.prompt.includes('[CC-AGENT SELF-EVOLUTION FOUNDATION — AI REFINEMENT (SYSTEM 1)]'),
      );
      expect(aiDistillStart).toBeTruthy();
      expect(aiDistillStart!.harness).toBe('claude');
      expect(aiDistillStart!.permissionLevel).toBe('read_only');
      expect(aiDistillStart!.prompt).toContain('千分位');
      expect(aiDistillStart!.prompt).toContain('expression_defect');
      expect(aiDistillStart!.prompt).toContain('(id=lrn_');
      expect(aiDistillStart!.prompt).not.toMatch(/(?:^|[\s(`])\/handoff\b/i);

      const foundationTaskId = aiDistillStart!.taskId!;
      expect(foundationTaskId.startsWith('t-foundation-')).toBe(true);
      async function callLearningTool(
        name: string,
        args: Record<string, unknown>,
        sessionId: string,
        taskId = foundationTaskId,
      ) {
        const res = await apiJson<{ result: { structuredContent: { updatedCount?: number } } }>(
          '/api/mcp/host',
          {
            method: 'POST',
            headers: { ...mcpHeaders, 'x-cc-task-id': taskId, 'x-cc-session-id': sessionId },
            body: { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name, arguments: args } },
          },
        );
        expect(res.status).toBe(200);
        return res.data.result.structuredContent;
      }

      async function settleDistiller(sessionId: string, action: string) {
        hostWs!.send(
          JSON.stringify(
            createWSFrame('host.event', {
              hostId,
              taskId: foundationTaskId,
              sessionId,
              seq: ++hostEventSeq,
              eventType: 'status',
              payload: { status: 'idle', turn: 'completed' },
            }),
          ),
        );
        return vi.waitFor(async () => {
          const [audit] = await server.dbHandle.db
            .select()
            .from(auditLogs)
            .where(and(eq(auditLogs.targetId, sessionId), eq(auditLogs.action, action)));
          expect(audit).toBeDefined();
          return audit!.detailJson;
        });
      }

      // A different session on the carrier and a different task cannot credit this turn.
      const firstSession = refineAiRes.data.sessionId!;
      const proposal = {
        scope: 'global',
        kind: 'rule',
        slug: 'verify-export-columns',
        title: '导出前核对列名',
        fixSummary: '核对列名与报表定义',
        apply: false,
      };
      await callLearningTool('record_learning', proposal, firstSession, newTask.data.id);
      await callLearningTool(
        'consume_learning_episodes',
        { action: 'mark', episodeIds: [externalId], status: 'skipped' },
        'other-session',
      );
      const noop = await settleDistiller(firstSession, 'learning.ai_distill_noop_preserved');
      expect(noop).toMatchObject({
        explicitlyTriaged: 0,
        mcpWriteCount: 0,
        remainingPending: refineAiRes.data.candidateCount - 1,
      });
      const pendingAfterNoOp = await apiJson<{
        items: Array<{ id: string; userExcerpt: string; status: string }>;
      }>('/api/learnings/episodes?status=pending');
      expect(pendingAfterNoOp.status).toBe(200);
      expect(pendingAfterNoOp.data.items.some((e) => e.userExcerpt.includes('千分位'))).toBe(true);
      const foundationAfterNoOp = await apiJson<{
        config: { lastRefineStatus: string | null; lastRefineNote: string | null };
        aiRefinement: { running: boolean };
      }>('/api/learnings/foundation');
      expect(foundationAfterNoOp.data.aiRefinement.running).toBe(false);
      expect(foundationAfterNoOp.data.config.lastRefineStatus).toBe('failed');
      expect(foundationAfterNoOp.data.config.lastRefineNote ?? '').toContain('未调用');
      expect(foundationAfterNoOp.data.config.lastRefineNote ?? '').toContain(
        `已处理 0/${refineAiRes.data.candidateCount} 条物料，保留待炼 ${refineAiRes.data.candidateCount - 1} 条`,
      );

      const half = await apiJson<{ sessionId: string; candidateCount: number }>(
        '/api/learnings/foundation/refine-ai',
        { method: 'POST', body: { batchSize: 6, maxBatches: 3 } },
      );
      expect(half.data.candidateCount).toBe(6);
      const mark = (episodeIds: string[], status: string) =>
        callLearningTool(
          'consume_learning_episodes',
          { action: 'mark', episodeIds, status },
          half.data.sessionId,
        );
      await mark(batchIds.slice(0, 2), 'distilled');
      await mark([batchIds[2]!, batchIds[0]!], 'skipped');
      // Out-of-batch episodes MUST be strictly ignored by an active distiller batch (strict batch scoping).
      const outsideMark = await mark([outsidePendingId, 'missing-episode'], 'skipped');
      expect(outsideMark.updatedCount).toBe(0);
      expect(outsideMark.ignoredOutOfBatchCount).toBe(2);
      const completed = await settleDistiller(half.data.sessionId, 'learning.ai_distill_completed');
      expect(completed).toMatchObject({ explicitlyTriaged: 3, mcpWriteCount: 2, remainingPending: 3 });
      const rows = await server.dbHandle.db
        .select()
        .from(learningEpisodes)
        .where(inArray(learningEpisodes.id, batchIds))
        .orderBy(learningEpisodes.id);
      expect(rows.map((row) => row.status)).toEqual([
        'distilled', 'distilled', 'skipped', 'pending', 'pending', 'pending',
      ]);
      expect(rows.slice(3).every((row) => row.distilledAt === null)).toBe(true);
      const [outsideRow] = await server.dbHandle.db
        .select()
        .from(learningEpisodes)
        .where(eq(learningEpisodes.id, outsidePendingId));
      expect(outsideRow?.status).toBe('pending');

      const nextSession = await vi.waitFor(async () => {
        const res = await apiJson<{ aiRefinement: { sessionId: string | null } }>('/api/learnings/foundation');
        expect(res.data.aiRefinement.sessionId).toBeTruthy();
        return res.data.aiRefinement.sessionId!;
      });
      await callLearningTool('record_learning', proposal, nextSession);
      const recordOnly = await settleDistiller(nextSession, 'learning.ai_distill_completed');
      expect(recordOnly).toMatchObject({ explicitlyTriaged: 0, mcpWriteCount: 1 });
      const stopped = await apiJson<{
        config: { lastRefineStatus: string | null; lastRefineNote: string };
        aiRefinement: { running: boolean };
      }>('/api/learnings/foundation');
      expect(stopped.data.aiRefinement.running).toBe(false);
      expect(stopped.data.config.lastRefineStatus).toBe('completed');
      expect(stopped.data.config.lastRefineNote).toContain(`已处理 0/${recordOnly.episodeCount} 条物料`);
      expect(stopped.data.config.lastRefineNote).toContain(`保留待炼 ${recordOnly.episodeCount} 条`);

      // 6a-fallback. Zero-tool no-op with a viable fallback executor MUST dispatch a new fallback
      // session instead of only exercising the no-available-candidate failure tail.
      await server.dbHandle.db
        .delete(quotaStatesTable)
        .where(eq(quotaStatesTable.id, 'qs_test_droid_exhausted'));
      const retryFallback = await apiJson<{
        triggered: boolean;
        sessionId?: string;
        candidateCount: number;
        executor?: { harness: string; usedFallback: boolean; fallbackSlotIndex?: number | null };
      }>('/api/learnings/foundation/refine-ai', {
        method: 'POST',
        body: { batchSize: 5, maxBatches: 1 },
      });
      expect(retryFallback.status).toBe(202);
      expect(retryFallback.data.triggered).toBe(true);
      expect(retryFallback.data.candidateCount).toBeGreaterThanOrEqual(1);
      expect(retryFallback.data.executor?.usedFallback).toBe(true);
      expect(retryFallback.data.executor?.fallbackSlotIndex).toBe(1);
      expect(retryFallback.data.executor?.harness).toBe('droid');
      const retryFirstSession = retryFallback.data.sessionId!;
      const aiDistillPromptMarker = '[CC-AGENT SELF-EVOLUTION FOUNDATION — AI REFINEMENT (SYSTEM 1)]';
      const promptCountBeforeRetry = sentPrompts.filter((p) => p.prompt.includes(aiDistillPromptMarker)).length;
      const retryNoop = await settleDistiller(retryFirstSession, 'learning.ai_distill_noop_preserved');
      expect(retryNoop).toMatchObject({
        explicitlyTriaged: 0,
        mcpWriteCount: 0,
        retryCount: 1,
        preservedPending: true,
      });
      expect((retryNoop as { nextExecutor?: { harness?: string } }).nextExecutor?.harness).toBe('claude');
      const retriedSession = await vi.waitFor(
        async () => {
          const res = await apiJson<{ aiRefinement: { running: boolean; sessionId: string | null } }>(
            '/api/learnings/foundation',
          );
          expect(res.data.aiRefinement.running).toBe(true);
          expect(res.data.aiRefinement.sessionId).toBeTruthy();
          expect(res.data.aiRefinement.sessionId).not.toBe(retryFirstSession);
          return res.data.aiRefinement.sessionId!;
        },
        { timeout: 3000 },
      );
      expect(
        sentPrompts.filter((p) => p.prompt.includes(aiDistillPromptMarker)).length,
      ).toBe(promptCountBeforeRetry + 1);
      expect(sentPrompts[sentPrompts.length - 1]?.harness).toBe('claude');
      await callLearningTool(
        'consume_learning_episodes',
        { action: 'mark', episodeIds: [batchIds[3]!], status: 'skipped' },
        retriedSession,
      );
      const retriedCompleted = await settleDistiller(retriedSession, 'learning.ai_distill_completed');
      expect(retriedCompleted).toMatchObject({ explicitlyTriaged: 1, mcpWriteCount: 1 });
      await server.dbHandle.db
        .insert(quotaStatesTable)
        .values({
          id: 'qs_test_droid_exhausted',
          hostId,
          harness: 'droid',
          modelKey: 'droid-account',
          status: 'exhausted',
          usedPercent: 100,
          source: 'active_rpc',
        })
        .onConflictDoNothing();

      // 6a-cron. Cloud-persisted `auto_foundation_default` schedule: toggling autoRefineEnabled provisions it
      //          and manual trigger executes `runScheduledFoundationAutomation` & writes `automation_runs`.
      const toggleAuto = await apiJson<{
        automation: { id: string; cronExpr: string; enabled: boolean } | null;
      }>('/api/learnings/foundation/executor', {
        method: 'POST',
        body: { autoRefineEnabled: true },
      });
      expect(toggleAuto.status).toBe(200);
      expect(toggleAuto.data.automation?.id).toBe('auto_foundation_default');
      expect(toggleAuto.data.automation?.enabled).toBe(true);

      const triggerAuto = await apiJson<{ status: string; runId: string }>(
        '/api/automations/auto_foundation_default/trigger',
        { method: 'POST', body: {} },
      );
      expect(triggerAuto.status).toBe(201);
      expect(triggerAuto.data.status).toBe('woken');

      const foundationWithRuns = await apiJson<{
        recentRuns: Array<{ id: string; status: string }>;
      }>('/api/learnings/foundation');
      expect(foundationWithRuns.data.recentRuns.length).toBeGreaterThanOrEqual(1);

      // 6b. Calling MCP record_learning from invisible `t-foundation-*` carrier with category='expression_defect',
      //     OMITTING scope and contentMarkdown, MUST infer scope='global', synthesize markdown,
      //     AND enforce S-1 L5 propose-only guard (downgrading apply:true -> proposed without touching host disk
      //     until a human approves via POST /api/learnings/:id/apply); then consume_learning_episodes(learningItemIds: [slug])
      //     MUST resolve slug -> lrn_* and merge evidence!
      const foundationMcpHeaders = {
        authorization: `Bearer ${deviceToken}`,
        'x-cc-task-id': foundationTaskId,
      };
      const exprRec = await apiJson<{
        result: {
          structuredContent: {
            item: { id: string; scope: string; category: string; status: string; slug: string; contentMarkdown: string };
            downgradedToProposed?: boolean;
            downgradeReason?: string;
            sync?: { writtenToHost: boolean };
          };
        };
      }>('/api/mcp/host', {
        method: 'POST',
        headers: foundationMcpHeaders,
        body: {
          jsonrpc: '2.0',
          id: 21,
          method: 'tools/call',
          params: {
            name: 'record_learning',
            arguments: {
              category: 'expression_defect',
              kind: 'rule',
              slug: 'expr-finance-export-defaults',
              title: '财务导出默认千分位与时间戳隐含要求',
              problemSummary: '用户只说“导出报表”，隐含千分位和导出时间戳标准',
              rootCause: '人类口语省略重复性业务输出规范',
              fixSummary: '凡涉及 CSV/Excel 财务导出，默认带千分位与时间戳并统一排查全部导出入口',
              apply: true,
            },
          },
        },
      });
      expect(exprRec.status).toBe(200);
      expect(exprRec.data.result.structuredContent.item.scope).toBe('global');
      expect(exprRec.data.result.structuredContent.item.category).toBe('expression_defect');
      expect(exprRec.data.result.structuredContent.item.status).toBe('proposed');
      expect(exprRec.data.result.structuredContent.downgradedToProposed).toBe(true);
      expect(exprRec.data.result.structuredContent.downgradeReason).toBe('l5_propose_only_guard');
      expect(exprRec.data.result.structuredContent.item.contentMarkdown).toContain(
        '财务导出默认千分位与时间戳隐含要求',
      );
      expect(
        writtenFiles.some(
          (w) => w.scope === 'global' && w.relPath === '.agents/rules/expr-finance-export-defaults.md',
        ),
      ).toBe(false);

      // Human approves the proposed L5 rule -> now written to host ~/.agents/rules/
      const approveExpr = await apiJson<{
        item: { id: string; status: string };
        sync: { writtenToHost: boolean };
      }>(`/api/learnings/${exprRec.data.result.structuredContent.item.id}/apply`, {
        method: 'POST',
        body: {},
      });
      expect(approveExpr.status).toBe(200);
      expect(approveExpr.data.item.status).toBe('applied');
      expect(approveExpr.data.sync.writtenToHost).toBe(true);
      expect(
        writtenFiles.some(
          (w) => w.scope === 'global' && w.relPath === '.agents/rules/expr-finance-export-defaults.md',
        ),
      ).toBe(true);

      const pendingBeforeMark = await apiJson<{
        items: Array<{ id: string; userExcerpt: string }>;
      }>('/api/learnings/episodes?status=pending');
      const novelEp = pendingBeforeMark.data.items.find((e) => e.userExcerpt.includes('千分位'));
      expect(novelEp).toBeTruthy();

      const markBySlug = await apiJson<{
        result: { structuredContent: { ok: boolean; updatedCount: number } };
      }>('/api/mcp/host', {
        method: 'POST',
        headers: foundationMcpHeaders,
        body: {
          jsonrpc: '2.0',
          id: 22,
          method: 'tools/call',
          params: {
            name: 'consume_learning_episodes',
            arguments: {
              action: 'mark',
              episodeIds: [novelEp!.id],
              status: 'distilled',
              learningItemIds: ['expr-finance-export-defaults'],
            },
          },
        },
      });
      expect(markBySlug.status).toBe(200);
      expect(markBySlug.data.result.structuredContent.ok).toBe(true);

      const learningsAfterMark = await apiJson<{
        items: Array<{ slug: string; evidence: Array<{ excerpt: string }> }>;
      }>('/api/learnings?scope=global&category=expression_defect');
      const updatedExpr = learningsAfterMark.data.items.find(
        (i) => i.slug === 'expr-finance-export-defaults',
      );
      expect(updatedExpr?.evidence?.some((ev) => ev.excerpt.includes('千分位'))).toBe(true);

      // 6c. Verify pendingCcAgentFrictionCount counts ONLY status='pending' episodes for CC-AGENT (not distilled ones)
      const selfOptAfter = await apiJson<{
        foundationDependency: { pendingCcAgentFrictionCount: number };
      }>('/api/learnings/self-optimization');
      expect(selfOptAfter.status).toBe(200);
      expect(selfOptAfter.data.foundationDependency.pendingCcAgentFrictionCount).toBe(0);

      // 7. Automatic non-destructive project injection on POST /api/projects (no manual picker needed!)
      const beforeAutoCount = writtenFiles.length;
      const autoNewProj = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: {
          hostId,
          name: 'AutoInjectedFreshApp',
          repoPath: '/Users/gordon/githome/auto-fresh-app',
          defaultBranch: 'main',
        },
      });
      expect(autoNewProj.status).toBe(201);
      // Wait briefly for async non-blocking auto-bootstrap to complete
      await new Promise((r) => setTimeout(r, 80));
      const freshAutoWrite = writtenFiles
        .slice(beforeAutoCount)
        .find((f) => f.repoPath === '/Users/gordon/githome/auto-fresh-app' && f.relPath === 'AGENTS.md');
      expect(freshAutoWrite).toBeTruthy();
      expect(freshAutoWrite!.content).toContain('Auto-bootstrapped by CC-AGENT Personal Assistant');

      // Repo with existing custom AGENTS.md MUST be preserved untouched!
      const beforeCustomCount = writtenFiles.length;
      const customExistingProj = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: {
          hostId,
          name: 'CustomExistingRepo',
          repoPath: '/Users/gordon/githome/custom-existing-repo',
          defaultBranch: 'main',
        },
      });
      expect(customExistingProj.status).toBe(201);
      await new Promise((r) => setTimeout(r, 80));
      const customOverwrite = writtenFiles
        .slice(beforeCustomCount)
        .find((f) => f.repoPath === '/Users/gordon/githome/custom-existing-repo' && f.relPath === 'AGENTS.md');
      expect(customOverwrite).toBeUndefined();

      // 8. RSI Version Tree (`learning_revisions`) & 1-Click Rollback + Semantic Anti-Fragmentation Merge
      const revCreate = await apiJson<{ item: { id: string; slug: string; currentRevisionId: string | null } }>(
        '/api/learnings',
        {
          method: 'POST',
          body: {
            scope: 'global',
            category: 'defect_guardrail',
            kind: 'rule',
            slug: 'guardrail-versioned-test',
            title: '支付幂等重试防重扣护栏',
            fixSummary: '所有支付提交接口必须携带幂等键并校验防重复扣款',
            contentMarkdown: '# v1\n- Use idempotency key on payment submit.',
            apply: true,
          },
        },
      );
      expect(revCreate.status).toBe(201);
      const revItemId = revCreate.data.item.id;
      expect(revCreate.data.item.currentRevisionId).toBeTruthy();

      // Revise same slug -> creates v2 revision
      const revUpdate = await apiJson<{ item: { id: string; contentMarkdown: string } }>(
        '/api/learnings',
        {
          method: 'POST',
          body: {
            scope: 'global',
            category: 'defect_guardrail',
            kind: 'rule',
            slug: 'guardrail-versioned-test',
            title: '支付幂等重试防重扣护栏',
            fixSummary: '所有支付提交接口必须携带幂等键并校验防重复扣款（v2 扩展）',
            contentMarkdown: '# v2\n- Broken overly strict draft.',
            apply: true,
          },
        },
      );
      expect(revUpdate.status).toBe(201);

      // Semantically overlapping different slug -> SkillFlow anti-fragmentation MUST merge into existing item!
      const overlapCreate = await apiJson<{ item: { id: string; slug: string } }>(
        '/api/learnings',
        {
          method: 'POST',
          body: {
            scope: 'global',
            category: 'defect_guardrail',
            kind: 'rule',
            slug: 'guardrail-payment-duplicate-retry',
            title: '支付幂等重试防重扣护栏补充',
            fixSummary: '所有支付提交接口必须携带幂等键并校验防重复扣款',
            contentMarkdown: '# v3 merged\n- Merged overlap.',
            apply: true,
          },
        },
      );
      expect(overlapCreate.status).toBe(201);
      expect(overlapCreate.data.item.id).toBe(revItemId);
      expect(overlapCreate.data.item.slug).toBe('guardrail-versioned-test');

      const revList = await apiJson<{ items: Array<{ id: string; versionNo: number; mutationKind: string }> }>(
        `/api/learnings/${revItemId}/revisions`,
      );
      expect(revList.status).toBe(200);
      expect(revList.data.items.length).toBeGreaterThanOrEqual(3);
      expect(revList.data.items.some((r) => r.mutationKind === 'semantic_merge')).toBe(true);
      const v1Rev = revList.data.items.find((r) => r.versionNo === 1)!;
      expect(v1Rev).toBeTruthy();

      const rbRes = await apiJson<{ item: { contentMarkdown: string }; revision: { mutationKind: string } }>(
        `/api/learnings/${revItemId}/rollback`,
        { method: 'POST', body: { revisionId: v1Rev.id } },
      );
      expect(rbRes.status).toBe(200);
      expect(rbRes.data.item.contentMarkdown).toContain('# v1');
      expect(rbRes.data.revision.mutationKind).toBe('rollback');

      // 9. Recuris Session Attribution + MGM Cross-Harness Rescue & Routing Priors
      const {
        executorSwitches: executorSwitchesTable,
        sessionLearningAttributions: attrTable,
        sessions: sessionsTable,
      } = await import('../src/db/schema.js');
      const attrRows = await server.dbHandle.db.select().from(attrTable);
      expect(attrRows.length).toBeGreaterThanOrEqual(1);

      // Simulate a cross-harness switch rescue (droid -> codex) on a settled task and recompute routing priors
      await server.dbHandle.executeRaw(
        `UPDATE tasks SET status = 'completed' WHERE id = '${newTask.data.id}';`,
      );
      const taskSessions = await server.dbHandle.db.select().from(sessionsTable);
      const targetSes = taskSessions.find((s) => s.taskId === newTask.data.id);
      if (targetSes) {
        await server.dbHandle.executeRaw(
          `UPDATE sessions SET status = 'idle' WHERE id = '${targetSes.id}';`,
        );
      }
      await server.dbHandle.db.insert(executorSwitchesTable).values({
        id: 'sw_mgm_test_1',
        taskId: newTask.data.id,
        fromSessionId: 'ses_old_droid',
        toSessionId: targetSes?.id ?? 'ses_mock',
        fromHarness: 'droid',
        toHarness: 'codex',
        fromChannelId: null,
        toChannelId: null,
        reason: 'Droid 卡在弹窗焦点边界，切换至 Codex 一次性修好',
        handoffMarkdown: 'Portable handoff summary',
      });

      const recomputeRes = await apiJson<{
        harvested: { rescueHarvested: number; goldenHarvested: number };
        priors: Array<{ harness: string; rescueWinCount: number }>;
      }>('/api/learnings/routing-priors/recompute', { method: 'POST', body: { hostId } });
      expect(recomputeRes.status).toBe(200);
      expect(recomputeRes.data.harvested.rescueHarvested).toBeGreaterThanOrEqual(1);
      expect(recomputeRes.data.priors.some((p) => p.harness === 'codex')).toBe(true);

      const priorsRes = await apiJson<{
        items: Array<{ harness: string }>;
      }>(`/api/learnings/routing-priors?hostId=${encodeURIComponent(hostId)}`);
      expect(priorsRes.status).toBe(200);
      expect(priorsRes.data.items.some((p) => p.harness === 'codex')).toBe(true);

      // 10. Cross-Project Promotion (`Specialized -> General` across >= 2 distinct canonical repos)
      // 10a. Register a multi-host mirror of CC-AGENT (`cc-agent`) — identical rules across `CC-AGENT`
      //      and `cc-agent` MUST NOT self-promote into System 1 global memory!
      const ccMirrorProj = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: { hostId, name: 'cc-agent', repoPath: '/tmp/win-mirror/cc-agent' },
      });
      expect(ccMirrorProj.status).toBe(201);
      const selfPromoRuleA = await apiJson('/api/learnings', {
        method: 'POST',
        body: {
          scope: 'project',
          projectId: ccProjectId,
          kind: 'rule',
          slug: 'cc-host-internal-only-guard',
          title: '仅限单仓内部 HostHub 帧校验规则',
          fixSummary: '仅在 CC-AGENT 内部 HostHub 帧转发层生效，不得跨仓晋升',
          contentMarkdown: '# Internal HostHub rule',
          apply: true,
        },
      });
      expect(selfPromoRuleA.status).toBe(201);
      const selfPromoRuleB = await apiJson('/api/learnings', {
        method: 'POST',
        body: {
          scope: 'project',
          projectId: ccMirrorProj.data.id,
          kind: 'rule',
          slug: 'cc-host-internal-only-guard',
          title: '仅限单仓内部 HostHub 帧校验规则',
          fixSummary: '仅在 CC-AGENT 内部 HostHub 帧转发层生效，不得跨仓晋升',
          contentMarkdown: '# Internal HostHub rule mirror',
          apply: true,
        },
      });
      expect(selfPromoRuleB.status).toBe(201);

      // 10b. Genuine cross-project rule & skill across 2 distinct repos (`CC-AGENT` + `BrandNewSaaS`)
      const projRuleA = await apiJson('/api/learnings', {
        method: 'POST',
        body: {
          scope: 'project',
          projectId: ccProjectId,
          kind: 'rule',
          slug: 'modal-escape-focus-restore',
          title: '弹窗关闭恢复焦点与异步锁 Esc 规范',
          fixSummary: '弹窗关闭必须恢复触发按钮焦点且异步提交中禁用 Esc 关闭',
          contentMarkdown: '# Modal focus restore',
          apply: true,
        },
      });
      expect(projRuleA.status).toBe(201);
      const projRuleB = await apiJson('/api/learnings', {
        method: 'POST',
        body: {
          scope: 'project',
          projectId: newProjectId,
          kind: 'rule',
          slug: 'modal-escape-focus-restore',
          title: '弹窗关闭恢复焦点与异步锁 Esc 规范',
          fixSummary: '弹窗关闭必须恢复触发按钮焦点且异步提交中禁用 Esc 关闭',
          contentMarkdown: '# Modal focus restore B',
          apply: true,
        },
      });
      expect(projRuleB.status).toBe(201);

      const projSkillA = await apiJson('/api/learnings', {
        method: 'POST',
        body: {
          scope: 'project',
          projectId: ccProjectId,
          kind: 'skill',
          slug: 'release-smoke-checklist',
          title: '发布前健康检查与冒烟回执技能',
          fixSummary: '上线前执行健康端点检查与关键接口冒烟并输出回执',
          contentMarkdown: '---\nname: release-smoke-checklist\ndescription: Run smoke checks before shipping. Use when deploying.\n---\n\n# Smoke Checklist',
          apply: true,
        },
      });
      expect(projSkillA.status).toBe(201);
      const projSkillB = await apiJson('/api/learnings', {
        method: 'POST',
        body: {
          scope: 'project',
          projectId: newProjectId,
          kind: 'skill',
          slug: 'release-smoke-checklist',
          title: '发布前健康检查与冒烟回执技能',
          fixSummary: '上线前执行健康端点检查与关键接口冒烟并输出回执',
          contentMarkdown: '---\nname: release-smoke-checklist\ndescription: Run smoke checks before shipping. Use when deploying.\n---\n\n# Smoke Checklist B',
          apply: true,
        },
      });
      expect(projSkillB.status).toBe(201);

      const promoRes = await apiJson<{
        promotedCount: number;
        promotedItems: Array<{ slug: string; sourceProjects: string[] }>;
      }>('/api/learnings/foundation/promote-cross-project', { method: 'POST', body: {} });
      expect(promoRes.status).toBe(200);
      expect(promoRes.data.promotedCount).toBeGreaterThanOrEqual(2);
      expect(
        promoRes.data.promotedItems.some((p) => p.slug === 'promoted-cc-host-internal-only-guard'),
      ).toBe(false);
      expect(
        promoRes.data.promotedItems.some(
          (p) => p.slug === 'promoted-modal-escape-focus-restore' && p.sourceProjects.length >= 2,
        ),
      ).toBe(true);
      expect(
        promoRes.data.promotedItems.some(
          (p) => p.slug === 'promoted-release-smoke-checklist' && p.sourceProjects.length >= 2,
        ),
      ).toBe(true);

      const globalListAfterPromo = await apiJson<{
        items: Array<{ slug: string; kind: string; status: string; contentMarkdown: string }>;
      }>('/api/learnings?scope=global');
      expect(globalListAfterPromo.status).toBe(200);
      expect(
        globalListAfterPromo.data.items.some((it) => it.slug === 'promoted-cc-host-internal-only-guard'),
      ).toBe(false);
      const promotedSkill = globalListAfterPromo.data.items.find(
        (it) => it.slug === 'promoted-release-smoke-checklist',
      );
      expect(promotedSkill).toBeTruthy();
      expect(promotedSkill!.status).toBe('proposed');
      expect(promotedSkill!.contentMarkdown).toMatch(/^---\nname: promoted-release-smoke-checklist\ndescription: [^\n]+Use when[^\n]*\n---\n/);

      // S-1: Verify autonomous L5 session classification boundary
      expect(isAutonomousL5SessionContext({ sessionRole: 'learning_distiller' })).toBe(true);
      expect(isAutonomousL5SessionContext({ sessionRole: 'project_optimizer_evolver' })).toBe(true);
      expect(isAutonomousL5SessionContext({ taskSource: 'self_evolution_foundation' })).toBe(true);
      expect(isAutonomousL5SessionContext({ actor: 'system:cross-project-promotion' })).toBe(true);
      expect(isAutonomousL5SessionContext({ sessionRole: 'primary', taskSource: 'web_ui', actor: 'gordon' })).toBe(false);

      // Verify foundation status exposes slotBudget & routingPriors
      const finalFound = await apiJson<{
        slotBudget: { turn1CoreUsed: number; turn1CoreMax: number; domainTriggeredCount: number };
      }>('/api/learnings/foundation');
      expect(finalFound.status).toBe(200);
      expect(finalFound.data.slotBudget.turn1CoreMax).toBe(14);
      expect(finalFound.data.slotBudget.turn1CoreUsed).toBeLessThanOrEqual(14);

      // Empty queue boundary: settle any scheduled in-flight distill session, then verify that
      // when no pending (or reclaimable distilled) episodes remain, AI semantic distillation
      // returns deterministic no_pending_episodes without dispatching.
      const foundationBeforeEmpty = await apiJson<{
        aiRefinement: { running: boolean; sessionId: string | null };
      }>('/api/learnings/foundation');
      expect(foundationBeforeEmpty.status).toBe(200);
      if (foundationBeforeEmpty.data.aiRefinement.running && foundationBeforeEmpty.data.aiRefinement.sessionId) {
        await settleDistiller(
          foundationBeforeEmpty.data.aiRefinement.sessionId,
          'learning.ai_distill_noop_preserved',
        );
      }
      const allEpisodes = await apiJson<{
        items: Array<{ id: string; status: string }>;
      }>('/api/learnings/episodes?limit=200');
      expect(allEpisodes.status).toBe(200);
      const activeEpisodeIds = allEpisodes.data.items
        .filter((ep) => ep.status === 'pending' || ep.status === 'distilled')
        .map((ep) => ep.id);
      if (activeEpisodeIds.length > 0) {
        const cleared = await callLearningTool(
          'consume_learning_episodes',
          { action: 'mark', episodeIds: activeEpisodeIds, status: 'skipped' },
          'empty-boundary-session',
        );
        expect(cleared.updatedCount).toBe(activeEpisodeIds.length);
      }
      const emptyRefine = await apiJson<{
        triggered: boolean;
        reason: string;
        candidateCount: number;
      }>('/api/learnings/foundation/refine-ai', { method: 'POST', body: { maxBatches: 1 } });
      expect(emptyRefine.status).toBe(200);
      expect(emptyRefine.data).toMatchObject({
        triggered: false,
        reason: 'no_pending_episodes',
        candidateCount: 0,
      });
    });

    it('isolates L5 revisions until review, and atomically versions changes and rollbacks', async () => {
      const service = learningService();
      const db = server.dbHandle.db;
      const rule = {
        scope: 'global' as const, kind: 'rule' as const, slug: 'atomic-review-test',
        title: 'Audit delivery counters', contentMarkdown: 'original', fixSummary: 'preserve original',
        declarativeCheck: { regex: 'original' }, actor: 'human', apply: true,
        skipSemanticMerge: true, writeMode: 'metadata_only' as const,
      };
      const { item } = await service.recordLearning(rule);
      await server.dbHandle.ensureSchema();
      const revision = await service.recordLearning({
        ...rule, actor: 'system:foundation-distill', contentMarkdown: 'changed', declarativeCheck: { regex: 'changed' },
      });
      expect(revision.item.id).not.toBe(item.id);
      expect(revision.item.status).toBe('proposed');
      const current = async () => (await db.select().from(learningItems).where(eq(learningItems.id, item.id)))[0]!;
      expect(await current()).toMatchObject({
        currentRevisionId: item.currentRevisionId, status: 'applied',
        declarativeCheckJson: { regex: 'original' }, contentMarkdown: 'original',
      });
      const semantic = await service.recordLearning({
        ...rule, slug: 'audit-delivery-counters-recheck', skipSemanticMerge: false, apply: false,
        contentMarkdown: 'second proposal',
      });
      expect(semantic.item.status).toBe('proposed');
      expect(semantic.item.id).not.toBe(item.id);
      await service.applyLearning(revision.item.id, 'human');
      await expect(service.applyLearning(semantic.item.id, 'human')).rejects.toThrow('review');
      await expect(service.applyLearning(revision.item.id, 'human')).rejects.toThrow('pending');
      expect(await current()).toMatchObject({ contentMarkdown: 'changed', declarativeCheckJson: { regex: 'changed' } });
      const before = await current();
      await server.dbHandle.executeRaw(`
        CREATE FUNCTION fail_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'injected snapshot failure'; END $$;
        CREATE TRIGGER reject_revision BEFORE INSERT ON learning_revisions
        FOR EACH ROW WHEN (NEW.learning_item_id = '${item.id}') EXECUTE FUNCTION fail_snapshot();
      `);
      try {
        await expect(service.recordLearning({ ...rule, contentMarkdown: 'uncommitted' })).rejects.toThrow();
        await expect(service.rollbackRevision(item.id, null, 'human')).rejects.toThrow();
        expect(await current()).toEqual(before);
      } finally {
        await server.dbHandle.executeRaw('DROP TRIGGER reject_revision ON learning_revisions');
        await server.dbHandle.executeRaw('DROP FUNCTION fail_snapshot()');
      }
      await Promise.all(['third', 'fourth'].map((contentMarkdown) => service.recordLearning({ ...rule, contentMarkdown })));
      const versions = await db.select().from(learningRevisions)
        .where(eq(learningRevisions.learningItemId, item.id)).orderBy(learningRevisions.versionNo);
      expect(versions.map((v) => v.versionNo)).toEqual([1, 2, 3, 4]);
      expect((await current()).currentRevisionId).toBe(versions[3]!.id);
      expect(versions[3]!.parentRevisionId).toBe(versions[2]!.id);
      await service.rollbackRevision(item.id, versions[0]!.id, 'human');
      expect(await current()).toMatchObject({ contentMarkdown: 'original', declarativeCheckJson: { regex: 'original' } });
    });

    it('keeps project seed content and pointer together across refresh failure and recovery', async () => {
      const { projects } = await import('../src/db/schema.js');
      const db = server.dbHandle.db;
      const [project] = await db.select().from(projects).where(eq(projects.id, ccProjectId));
      const service = learningService();
      await service.seedFoundationalLearnings(project!);
      const [seed] = await db.select().from(learningItems)
        .where(and(eq(learningItems.scopeKey, ccProjectId), eq(learningItems.slug, 'pg-json-sanitization-and-hub-isolation')));
      expect(seed?.currentRevisionId).toBeTruthy();
      await db.update(learningItems).set({ contentMarkdown: 'prior release', sourceSessionId: null })
        .where(eq(learningItems.id, seed!.id));
      await server.dbHandle.executeRaw(`
        CREATE FUNCTION fail_seed() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'seed snapshot failure'; END $$;
        CREATE TRIGGER reject_seed BEFORE INSERT ON learning_revisions
        FOR EACH ROW WHEN (NEW.mutation_kind = 'seed') EXECUTE FUNCTION fail_seed();
      `);
      const read = async () => (await db.select().from(learningItems).where(eq(learningItems.id, seed!.id)))[0]!;
      try {
        await expect(service.seedFoundationalLearnings(project!)).rejects.toThrow();
        expect(await read()).toMatchObject({ currentRevisionId: seed!.currentRevisionId, contentMarkdown: 'prior release' });
      } finally {
        await server.dbHandle.executeRaw('DROP TRIGGER reject_seed ON learning_revisions');
        await server.dbHandle.executeRaw('DROP FUNCTION fail_seed()');
      }
      await service.seedFoundationalLearnings(project!);
      const row = await read();
      expect(row.contentMarkdown).toEqual(seed!.contentMarkdown);
      expect(row.currentRevisionId).not.toEqual(seed!.currentRevisionId);
    });

    it('maps only exact legacy six-role proposals when approved, with a deterministic ASCII path', async () => {
      const { projects } = await import('../src/db/schema.js');
      const db = server.dbHandle.db;
      const [project] = await db.select().from(projects).where(eq(projects.id, ccProjectId));
      const writes: string[] = [];
      const host = vi.fn(async (_id, frame) => {
        if (frame.type === 'git.learning.write') writes.push(frame.payload.relPath);
        return { syncedFiles: [] };
      });
      const service = learningService(host);
      const slug = 'opt-6role-审批中文条目';
      const rule = {
        id: 'legacy-proof', scope: 'project', scopeKey: ccProjectId, kind: 'rule', category: 'project_rule',
        projectId: ccProjectId, hostId: project!.hostId, title: 'Review old proposal', slug,
        status: 'proposed', contentMarkdown: '# Confirm pending changes',
        targetPath: '.agents/rules/' + slug + '.md',
      };
      await db.insert(learningItems).values(rule);
      await expect(service.applyLearning(rule.id, 'human')).rejects.toThrow();
      expect(writes).toEqual([]);
      await db.update(learningItems).set({
        evidenceJson: [{ source: 'evolver_6role', runId: 'old-run' }],
      }).where(eq(learningItems.id, rule.id));
      const { item } = await service.applyLearning(rule.id, 'human');
      expect(item.targetPath).toMatch(/^\.agents\/rules\/opt-6role-[a-z0-9-]+\.md$/);
      expect(writes).toEqual([item.targetPath]);
      const applied = await service.applyLearning(rule.id, 'human');
      expect(applied.item.targetPath).toBe(item.targetPath);
      expect(writes).toEqual([item.targetPath, item.targetPath]);
    });

    it('rolls back arc credit and item score when episode settlement fails, then scores once', async () => {
      const service = learningService();
      const db = server.dbHandle.db;
      const def = GLOBAL_FOUNDATIONAL_LEARNINGS[0]!;
      const [rule] = await db.select().from(learningItems).where(eq(learningItems.slug, def.slug));
      const episode = {
        id: 'ep-rollback-test', dedupKey: 'unit-delivery-1', signalType: 'user_correction',
        clusterKey: def.slug, scopeHint: 'global', categoryHint: def.category,
        signalWeight: 2, userExcerpt: 'Keep the evidence behind this instruction.',
        arcJson: { secondaryClusters: [{ scope: 'global', category: def.category, slug: def.slug }] },
      };
      await db.insert(learningEpisodes).values(episode);
      const readCount = async () => (await db.select().from(learningItems).where(eq(learningItems.id, rule!.id)))[0]!.hitCount;
      await server.dbHandle.executeRaw(`
        CREATE FUNCTION fail_mark() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'injected status failure'; END $$;
        CREATE TRIGGER refuse_completion BEFORE UPDATE ON learning_episodes
        FOR EACH ROW WHEN (NEW.id = 'ep-rollback-test') EXECUTE FUNCTION fail_mark();
      `);
      const refine = () => service.distillPendingEpisodes({ limit: 200 });
      try {
        await expect(refine()).rejects.toThrow();
        expect(await readCount()).toBe(rule!.hitCount);
      } finally {
        await server.dbHandle.executeRaw('DROP TRIGGER refuse_completion ON learning_episodes');
        await server.dbHandle.executeRaw('DROP FUNCTION fail_mark()');
      }
      await Promise.all([refine(), refine()]);
      expect(await readCount()).toBe(rule!.hitCount + 1);
      await db.update(learningEpisodes).set({ status: 'pending' }).where(eq(learningEpisodes.id, episode.id));
      await refine();
      expect(await readCount()).toBe(rule!.hitCount + 1);
    });

    it('refuses ambiguous and changed AGENTS.md reads before bootstrap', async () => {
      const project = { id: 'test-project', hostId, repoPath: '/project', name: 'Demo' };
      const request = vi.fn();
      const service = learningService(request);
      const bootstrap = () => service.autoBootstrapProjectIfNeeded(project as never);
      request.mockRejectedValueOnce(new Error('permission denied'));
      await expect(bootstrap()).rejects.toThrow('permission denied');
      request.mockRejectedValueOnce(new Error('read timed out'));
      await expect(bootstrap()).rejects.toThrow('timed out');
      request.mockResolvedValueOnce({}).mockResolvedValueOnce({ exists: false });
      await expect(bootstrap()).rejects.toThrow();
      request.mockResolvedValueOnce({ content: '# Manual edit' });
      await expect(bootstrap()).resolves.toMatchObject({ action: 'preserved_existing' });
      expect(request.mock.calls.every(([, frame]) => frame.type === 'git.worktree.read_file')).toBe(true);
    });

    it('keeps the same material across start and settlement failures, then stops on exhaustion', async () => {
      const { hosts, selfEvolutionConfig } = await import('../src/db/schema.js');
      const db = server.dbHandle.db;
      const service = learningService();
      const peer = 'w3-backup';
      const primary = 'w3-primary';
      const cli = [{ kind: 'codex', installed: true, credentialPresent: true }];
      await db.insert(hosts).values([primary, peer].map((id) => ({
        id, name: id, os: 'linux', arch: 'amd64', version: '1', tokenHash: id, clisJson: cli,
      })));
      const [cfg] = await db.select().from(selfEvolutionConfig);
      const spec = { harness: 'codex' as const, model: 'gpt-5.4', effort: 'high', channelId: null };
      await db.update(selfEvolutionConfig).set({
        ...spec, hostId: primary, autoPoolFallbackEnabled: false, fallbackExecutorsJson: [{ ...spec, hostId: peer }],
      });
      const id = 'ep-start-retry';
      await db.insert(learningEpisodes).values({
        id, dedupKey: id, signalType: 'user_correction', signalWeight: 30, userExcerpt: 'Preserve this material',
      });
      const start = vi.fn().mockRejectedValueOnce(new Error('429')).mockImplementation(async (_task, _project, args) => {
        expect(service['activeAiDistillState']?.sessionId).toBe(args.sessionId);
        return { id: args.sessionId };
      });
      Object.assign(service['sessionService'], { startSessionForTask: start });
      const dispatch = () => service.dispatchAiSemanticDistillation({ batchSize: 5, maxBatches: 1 });
      const settle = async () => {
        const state = service['activeAiDistillState']!;
        const info = { hostId: state.hostId, taskId: state.taskId, sessionId: state.sessionId, status: 'failed' as const };
        await Promise.all([service['handleAiDistillTurnSettled'](info), service['handleAiDistillTurnSettled'](info)]);
      };
      try {
        const result = await dispatch();
        expect(result.executor?.hostId).toBe(peer);
        expect(start.mock.calls.map(([task]) => task.hostId)).toEqual([primary, peer]);
        await settle();
        expect(start).toHaveBeenCalledTimes(2);
        expect(service['activeAiDistillState']).toBeNull();
        start.mockClear();
        service['hub'].isHostOnline = (id) => id !== primary;
        expect((await dispatch()).executor?.hostId).toBe(peer);
        expect(start).toHaveBeenCalledTimes(1);
        await settle();
        service['hub'].isHostOnline = (id) => id !== primary && id !== peer;
        expect(await dispatch()).toMatchObject({ triggered: false, reason: 'executor_unavailable' });
        expect(start).toHaveBeenCalledTimes(1);
        service['hub'].isHostOnline = () => true;
        start.mockClear();
        await dispatch();
        start.mockRejectedValueOnce(new Error('503'));
        await settle();
        expect(start).toHaveBeenCalledTimes(2);
        expect(service['activeAiDistillState']).toBeNull();
        const [final] = await db.select().from(selfEvolutionConfig);
        expect(final?.lastRefineStatus).toBe('failed');
        expect((await db.select().from(learningEpisodes).where(eq(learningEpisodes.id, id)))[0]!.status).toBe('pending');
      } finally {
        await db.update(selfEvolutionConfig).set(cfg!);
        await db.delete(learningEpisodes).where(eq(learningEpisodes.id, id));
        await db.delete(hosts).where(inArray(hosts.id, [primary, peer]));
      }
    });

    it('harvests equal-time transcripts across batches and retries read and ingestion gaps', async () => {
      const db = server.dbHandle.db;
      const version = new Date('2026-01-03T00:00:00Z');
      const rows = Array.from({ length: 13 }, (_, i) => ({
        id: 'ext-retry-' + i, hostId, harness: 'codex', externalId: 'w3-' + i,
        title: 'sample', updatedAtExt: version,
      }));
      await db.insert(externalSessions).values(rows);
      let failRead = true;
      const request = vi.fn(async (_host, frame) => {
        if (frame.payload.externalId === 'w3-0' && failRead) throw new Error('read timed out');
        return { content: JSON.stringify({ type: 'response_item', payload: {
          type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Always verify the report columns before export.' }],
        } }) };
      });
      const service = learningService(request);
      const ingest = vi.spyOn(service, 'ingestDialogueCorpus').mockRejectedValueOnce(new Error('ingest failed'));
      const read = () => service['harvestIncrementalExternalTranscripts'](hostId, 'test');
      const receipts = async () => (await db.select().from(externalSessions)
        .where(inArray(externalSessions.id, rows.map((row) => row.id)))).filter((ep) => ep.harvestedAtExt);
      await expect(read()).rejects.toThrow('ingest failed');
      expect(await receipts()).toHaveLength(0);
      ingest.mockResolvedValue({} as never);
      await read();
      await read();
      expect(await receipts()).toHaveLength(12);
      failRead = false;
      await read();
      expect(await receipts()).toHaveLength(13);
    });

    async function callMcpTool<T = Record<string, unknown>>(
      name: string,
      args: Record<string, unknown>,
      sessionId: string,
      taskId?: string,
    ): Promise<T> {
      const res = await apiJson<{ result: { structuredContent: T } }>('/api/mcp/host', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${deviceToken}`,
          ...(taskId ? { 'x-cc-task-id': taskId } : {}),
          'x-cc-session-id': sessionId,
        },
        body: { jsonrpc: '2.0', id: 70, method: 'tools/call', params: { name, arguments: args } },
      });
      expect(res.status).toBe(200);
      return res.data.result.structuredContent;
    }

    const foundationCarrierTaskId = () =>
      `t-foundation-${hostId.replace(/^hst_/, '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'host'}`;

    async function insertPendingEpisode(id: string, weight = 20) {
      await server.dbHandle.db.insert(learningEpisodes).values({
        id,
        dedupKey: id,
        signalType: 'user_correction',
        signalWeight: weight,
        userExcerpt: id,
        status: 'pending',
      });
    }

    async function settleDistillerSessionAndWait(
      sessionId: string,
      taskId: string,
      expectedAction: string,
    ) {
      hostWs!.send(
        JSON.stringify(
          createWSFrame('host.event', {
            hostId,
            taskId,
            sessionId,
            seq: ++hostEventSeq,
            eventType: 'status',
            payload: { status: 'idle', turn: 'completed' },
          }),
        ),
      );
      return vi.waitFor(
        async () => {
          const [audit] = await server.dbHandle.db
            .select()
            .from(auditLogs)
            .where(and(eq(auditLogs.targetId, sessionId), eq(auditLogs.action, expectedAction)))
            .limit(1);
          expect(audit).toBeDefined();
          return audit!.detailJson as Record<string, unknown>;
        },
        { timeout: 4000 },
      );
    }

    it('merges comment-led AGENTS.md fragments into curated project rules and keeps CLAUDE/GEMINI sync on the merged document', async () => {
      const [customProj] = await server.dbHandle.db
        .select()
        .from(projects)
        .where(eq(projects.repoPath, '/Users/gordon/githome/custom-existing-repo'))
        .limit(1);
      expect(customProj).toBeTruthy();

      const fragment =
        '<!-- learned note -->\n- **Rule**: merge comment-led fragments instead of replacing AGENTS.md.';
      const res = await apiJson<{
        sync?: { writtenToHost: boolean; syncedFiles: string[] };
      }>('/api/learnings', {
        method: 'POST',
        body: {
          scope: 'project',
          projectId: customProj!.id,
          category: 'project_rule',
          kind: 'rule',
          slug: 'comment-led-agents-fragment-merge',
          title: '注释开头规则片段不得覆盖整份 AGENTS.md',
          fixSummary: '片段仅合并',
          targetPath: 'AGENTS.md',
          contentMarkdown: fragment,
          apply: true,
        },
      });
      expect(res.status).toBe(201);
      expect(res.data.sync?.writtenToHost).toBe(true);
      expect(res.data.sync?.syncedFiles).toEqual(['CLAUDE.md', 'GEMINI.md']);

      const lastWrite = [...writtenFiles]
        .reverse()
        .find((w) => w.repoPath === customProj!.repoPath && w.relPath === 'AGENTS.md');
      expect(lastWrite).toBeTruthy();
      expect(lastWrite!.content).toContain('# Existing Custom Repo Rules');
      expect(lastWrite!.content).toContain('Do not overwrite me.');
      expect(lastWrite!.content).toContain(fragment);
      expect(lastWrite!.content.length).toBeGreaterThan(fragment.length);
    });

    it('single-flights overlapping AI distill launches and reconciles an in-flight session after cloud restart', async () => {
      const marker = '[CC-AGENT SELF-EVOLUTION FOUNDATION — AI REFINEMENT (SYSTEM 1)]';
      await insertPendingEpisode('ep_restart_1');
      await insertPendingEpisode('ep_restart_2');

      const promptsBefore = sentPrompts.filter((p) => p.prompt.includes(marker)).length;
      const [refA, refB] = await Promise.all([
        apiJson<{
          triggered: boolean;
          reason: string;
          sessionId?: string;
          candidateCount: number;
        }>('/api/learnings/foundation/refine-ai', {
          method: 'POST',
          body: { batchSize: 5, maxBatches: 1 },
        }),
        apiJson<{
          triggered: boolean;
          reason: string;
          sessionId?: string;
          candidateCount: number;
        }>('/api/learnings/foundation/refine-ai', {
          method: 'POST',
          body: { batchSize: 5, maxBatches: 1 },
        }),
      ]);
      expect([refA.status, refB.status].sort()).toEqual([200, 202]);
      const dispatched = [refA.data, refB.data].find((r) => r.triggered);
      const rejected = [refA.data, refB.data].find((r) => !r.triggered);
      expect(dispatched).toBeTruthy();
      expect(dispatched!.reason).toBe('dispatched');
      expect(dispatched!.sessionId).toBeTruthy();
      expect(rejected).toMatchObject({
        triggered: false,
        reason: 'already_running',
        sessionId: dispatched!.sessionId,
      });
      expect(sentPrompts.filter((p) => p.prompt.includes(marker)).length).toBe(promptsBefore + 1);

      // Simulate a Cloud restart: a fresh service instance has no in-memory active state, but
      // must reconcile the live learning_distiller session from DB/audit and refuse duplicate dispatch.
      const restarted = new LearningAndEvolutionService({
        db: server.dbHandle.db,
        hub: server.hub,
        sessionService: {
          onTaskTurnSettled: () => {},
        } as unknown as ConstructorParameters<typeof LearningAndEvolutionService>[0]['sessionService'],
      });
      const restartedStatus = await restarted.getFoundationStatus();
      expect(restartedStatus.aiRefinement.running).toBe(true);
      expect(restartedStatus.aiRefinement.sessionId).toBe(dispatched!.sessionId);
      const duplicateDispatch = await restarted.dispatchAiSemanticDistillation({
        batchSize: 5,
        maxBatches: 1,
      });
      expect(duplicateDispatch).toMatchObject({
        triggered: false,
        reason: 'already_running',
        sessionId: dispatched!.sessionId,
      });
      expect(sentPrompts.filter((p) => p.prompt.includes(marker)).length).toBe(promptsBefore + 1);

      const settled = await settleDistillerSessionAndWait(
        dispatched!.sessionId!,
        foundationCarrierTaskId(),
        'learning.ai_distill_noop_preserved',
      );
      expect(settled).toMatchObject({ explicitlyTriaged: 0, mcpWriteCount: 0 });
      await vi.waitFor(async () => {
        const res = await apiJson<{ aiRefinement: { running: boolean } }>('/api/learnings/foundation');
        expect(res.data.aiRefinement.running).toBe(false);
      });
      await server.dbHandle.db
        .update(learningEpisodes)
        .set({ status: 'skipped', distilledAt: new Date() })
        .where(inArray(learningEpisodes.id, ['ep_restart_1', 'ep_restart_2']));
    });

    it('credits mcpWriteCount only to trusted Host/MCP calls, not public sourceTaskId/sourceSessionId metadata', async () => {
      await insertPendingEpisode('ep_trusted_write_1');
      const dispatchRes = await apiJson<{ triggered: boolean; sessionId?: string }>(
        '/api/learnings/foundation/refine-ai',
        { method: 'POST', body: { batchSize: 5, maxBatches: 1 } },
      );
      expect(dispatchRes.status).toBe(202);
      expect(dispatchRes.data.triggered).toBe(true);
      const sessionId = dispatchRes.data.sessionId!;
      const carrierTaskId = foundationCarrierTaskId();

      // Public HTTP learning creation may persist source ids as metadata, but cannot forge MCP credit.
      const publicRes = await apiJson<{
        item: { sourceTaskId: string | null; sourceSessionId: string | null };
      }>('/api/learnings', {
        method: 'POST',
        body: {
          scope: 'global',
          category: 'defect_guardrail',
          kind: 'rule',
          slug: 'public-source-metadata-no-credit',
          title: '公开来源元数据不计入洗炼写入',
          fixSummary: '仅可信 MCP 调用计入',
          contentMarkdown: '# Guard\n- metadata only',
          sourceTaskId: carrierTaskId,
          sourceSessionId: sessionId,
          apply: false,
        },
      });
      expect(publicRes.status).toBe(201);
      expect(publicRes.data.item.sourceTaskId).toBe(carrierTaskId);
      expect(publicRes.data.item.sourceSessionId).toBe(sessionId);

      const mcpRecord = await callMcpTool<{ item: { id: string } }>(
        'record_learning',
        {
          scope: 'global',
          category: 'defect_guardrail',
          kind: 'rule',
          slug: 'trusted-mcp-write-credit',
          title: '可信 MCP 写入计入洗炼进度',
          fixSummary: '仅 Host/MCP 调用计入',
          contentMarkdown: '# Guard\n- mcp counted',
          apply: false,
        },
        sessionId!,
        carrierTaskId,
      );
      expect(mcpRecord.item.id).toBeTruthy();

      const completed = await settleDistillerSessionAndWait(
        sessionId!,
        carrierTaskId,
        'learning.ai_distill_completed',
      );
      expect(completed).toMatchObject({ explicitlyTriaged: 0, mcpWriteCount: 1 });
      await server.dbHandle.db
        .update(learningEpisodes)
        .set({ status: 'skipped', distilledAt: new Date() })
        .where(eq(learningEpisodes.id, 'ep_trusted_write_1'));
    });

    it('waits for accepted in-flight same-session writes before settling distillation progress', async () => {
      const raceService = new LearningAndEvolutionService({
        db: server.dbHandle.db,
        hub: server.hub,
        sessionService: {
          onTaskTurnSettled: () => {},
        } as unknown as ConstructorParameters<typeof LearningAndEvolutionService>[0]['sessionService'],
      });
      const makeState = (sessionId: string, taskId: string, episodeIds: string[]) => ({
        sessionId,
        taskId,
        hostId,
        projectId: newProjectId,
        episodeIds,
        triagedEpisodeIds: new Set<string>(),
        requestedExecutor: {
          hostId,
          harness: 'codex' as const,
          channelId: null,
          model: 'gpt-5.4',
          effort: 'high',
        },
        actualExecutor: {
          hostId,
          hostName: null,
          harness: 'codex' as const,
          channelId: null,
          channelName: null,
          model: 'gpt-5.4',
          effort: 'high',
          usedFallback: false,
          fallbackSlotIndex: 0,
          fallbackReason: null,
        },
        excludedKeys: new Set<string>(),
        retryCount: 0,
        maxRetries: 0,
        mcpWriteCount: 0,
        remainingBatches: 0,
        batchSize: 5,
        actor: 'system:ai-distiller',
        startedAt: new Date().toISOString(),
        pendingWrites: new Set<Promise<void>>(),
      });

      // Consume-update returns after settlement started waiting: must still be counted.
      const epRaceId = 'ep_race_inflight_consume';
      await insertPendingEpisode(epRaceId);
      const consumeState = makeState('ses_race_consume', 't-foundation-race-consume', [epRaceId]);
      (raceService as unknown as { activeAiDistillState: unknown }).activeAiDistillState = consumeState;
      const consumePromise = raceService.consumeLearningEpisodes({
        action: 'mark',
        episodeIds: [epRaceId],
        status: 'distilled',
        actor: 'host:race-test',
        sourceTaskId: 't-foundation-race-consume',
        sourceSessionId: 'ses_race_consume',
      });
      const settleConsumePromise = (
        raceService as unknown as {
          handleAiDistillTurnSettled(info: {
            hostId: string;
            taskId: string;
            sessionId: string;
            sessionRole: string;
            status: 'idle';
          }): Promise<void>;
        }
      ).handleAiDistillTurnSettled({
        hostId,
        taskId: 't-foundation-race-consume',
        sessionId: 'ses_race_consume',
        sessionRole: 'learning_distiller',
        status: 'idle',
      });
      await Promise.all([consumePromise, settleConsumePromise]);
      const [consumeAudit] = await server.dbHandle.db
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.targetId, 'ses_race_consume'),
            eq(auditLogs.action, 'learning.ai_distill_completed'),
          ),
        )
        .limit(1);
      expect(consumeAudit).toBeDefined();
      expect(consumeAudit!.detailJson).toMatchObject({
        explicitlyTriaged: 1,
        mcpWriteCount: 1,
        remainingPending: 0,
      });

      // record_learning returns after settlement started waiting: must still increment mcpWriteCount.
      const raceCarrierTaskId = foundationCarrierTaskId();
      const recordState = makeState('ses_race_record', raceCarrierTaskId, []);
      (raceService as unknown as { activeAiDistillState: unknown }).activeAiDistillState = recordState;
      const recordPromise = raceService.recordLearning({
        scope: 'global',
        category: 'defect_guardrail',
        kind: 'rule',
        slug: 'race-inflight-record-credit',
        title: '在途写入结算竞态不遗漏计数',
        fixSummary: '结算前有界等待已受理写入',
        contentMarkdown: '# Race\n- counted',
        apply: false,
        actor: 'host:race-test',
        sourceTaskId: raceCarrierTaskId,
        sourceSessionId: 'ses_race_record',
      });
      const settleRecordPromise = (
        raceService as unknown as {
          handleAiDistillTurnSettled(info: {
            hostId: string;
            taskId: string;
            sessionId: string;
            sessionRole: string;
            status: 'idle';
          }): Promise<void>;
        }
      ).handleAiDistillTurnSettled({
        hostId,
        taskId: raceCarrierTaskId,
        sessionId: 'ses_race_record',
        sessionRole: 'learning_distiller',
        status: 'idle',
      });
      await Promise.all([recordPromise, settleRecordPromise]);
      const [recordAudit] = await server.dbHandle.db
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.targetId, 'ses_race_record'),
            eq(auditLogs.action, 'learning.ai_distill_completed'),
          ),
        )
        .limit(1);
      expect(recordAudit).toBeDefined();
      expect(recordAudit!.detailJson).toMatchObject({
        explicitlyTriaged: 0,
        mcpWriteCount: 1,
      });
    });

    it('replays historical assistant attempts, separates role mapping, and preserves attempts on arc re-import', async () => {
      const histSessionId = `sess_hist_${Date.now()}`;
      const histUserText =
        '不对，移动端 375px 弹窗排版错位报错了，请修复导出弹窗样式并补全兜底';
      const histAssistantText = '已重构导出弹窗样式，并为 375px 窄屏补充了溢出兜底与对比度修复。';
      const baseMs = Date.now() - 60_000;
      const histUserTs = new Date(baseMs).toISOString();
      await server.dbHandle.db.insert(hostEvents).values([
        {
          id: `hev_hist_u_${histSessionId}`,
          hostId,
          seq: ++extraEventSeq,
          sessionId: histSessionId,
          taskId: null,
          eventType: 'message',
          payloadJson: { role: 'user', text: histUserText },
          createdAt: new Date(baseMs),
        },
        {
          id: `hev_hist_sys_${histSessionId}`,
          hostId,
          seq: ++extraEventSeq,
          sessionId: histSessionId,
          taskId: null,
          eventType: 'message',
          payloadJson: { role: 'system', text: '不对，系统内部报错，绝不应作为用户纠偏' },
          createdAt: new Date(baseMs + 1000),
        },
        {
          id: `hev_hist_tool_${histSessionId}`,
          hostId,
          seq: ++extraEventSeq,
          sessionId: histSessionId,
          taskId: null,
          eventType: 'message',
          payloadJson: { role: 'tool', text: '不对，tool output 报错 failed' },
          createdAt: new Date(baseMs + 2000),
        },
        {
          id: `hev_hist_a_${histSessionId}`,
          hostId,
          seq: ++extraEventSeq,
          sessionId: histSessionId,
          taskId: null,
          eventType: 'message',
          payloadJson: { role: 'assistant', delta: true, text: histAssistantText.slice(0, 12) },
          createdAt: new Date(baseMs + 3000),
        },
        {
          id: `hev_hist_a2_${histSessionId}`,
          hostId,
          seq: ++extraEventSeq,
          sessionId: histSessionId,
          taskId: null,
          eventType: 'message',
          payloadJson: { role: 'assistant', delta: true, text: histAssistantText.slice(12) },
          createdAt: new Date(baseMs + 3500),
        },
      ]);

      const runRes = await apiJson('/api/learnings/pipeline/run', {
        method: 'POST',
        body: { includeExternalTranscripts: false, triggerAiDistill: false },
      });
      expect(runRes.status).toBe(200);

      const histRows = await server.dbHandle.db
        .select()
        .from(learningEpisodes)
        .where(
          and(
            eq(learningEpisodes.sessionId, histSessionId),
            eq(learningEpisodes.sourceKind, 'cloud_history'),
          ),
        );
      expect(histRows.length).toBeGreaterThanOrEqual(1);
      const histEp = histRows[0]!;
      const histArc = histEp.arcJson as Record<string, unknown>;
      expect(String(histArc.agentAttemptSummary ?? '')).toContain('已重构导出弹窗样式');
      expect(String(histArc.agentAttemptSummary ?? '')).not.toContain('tool output');
      expect(histEp.userExcerpt).not.toContain('系统内部报错');
      expect(histEp.userExcerpt).not.toContain('tool output');
      expect(
        (Array.isArray(histArc.interventions) ? histArc.interventions : []).join(' '),
      ).not.toContain('系统内部报错');
      expect(
        (Array.isArray(histArc.interventions) ? histArc.interventions : []).join(' '),
      ).not.toContain('tool output');
      const cloudHistoryRows = await server.dbHandle.db
        .select()
        .from(learningEpisodes)
        .where(eq(learningEpisodes.sourceKind, 'cloud_history'));
      expect(
        cloudHistoryRows.some(
          (row) =>
            row.userExcerpt.includes('系统内部报错') || row.userExcerpt.includes('tool output'),
        ),
      ).toBe(false);

      // Re-importing the same arc without an assistant reply must not blank the stored attempt summary.
      const reimport = await apiJson<{ persistedEpisodes: number }>(
        '/api/learnings/pipeline/ingest-corpus',
        {
          method: 'POST',
          body: {
            sourceKind: 'cloud_history',
            projectId: newProjectId,
            projectName: 'MyBrandNewSaaS',
            syncGlobalSkills: false,
            turns: [
              {
                role: 'user',
                text: histUserText,
                sessionId: histSessionId,
                timestamp: histUserTs,
              },
            ],
          },
        },
      );
      expect(reimport.status).toBe(200);
      const [histEpAfter] = await server.dbHandle.db
        .select()
        .from(learningEpisodes)
        .where(
          and(
            eq(learningEpisodes.sessionId, histSessionId),
            eq(learningEpisodes.sourceKind, 'cloud_history'),
          ),
        )
        .limit(1);
      expect(histEpAfter).toBeTruthy();
      expect(
        String((histEpAfter!.arcJson as Record<string, unknown>).agentAttemptSummary ?? ''),
      ).toContain('已重构导出弹窗样式');
      await server.dbHandle.db
        .update(learningEpisodes)
        .set({ status: 'skipped', distilledAt: new Date() })
        .where(
          and(
            eq(learningEpisodes.sessionId, histSessionId),
            eq(learningEpisodes.sourceKind, 'cloud_history'),
          ),
        );
    });
  });
});
