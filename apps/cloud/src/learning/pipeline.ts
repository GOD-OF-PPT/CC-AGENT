import crypto from 'node:crypto';
import { sanitizePgValue } from '../lib/pgSafeJson.js';
import {
  FUNCTIONAL_ARCHETYPE_BASELINES,
  neutralizeEmbeddedSlashCommands,
  redactLearningSecrets,
  type FunctionalArchetypeBaseline,
  type LearningCategory,
  type LearningEvidenceItem,
  type LearningScope,
} from './persona.js';

export type EpisodeSignalType =
  | 'user_correction'
  | 'mid_turn_steer'
  | 'checkpoint_rewind'
  | 'interrupt_redirect'
  | 'review_rejection'
  | 'executor_override'
  | 'workflow_preference'
  | 'shallow_decomposition_followup'
  | 'correlated_arc';

export type EpisodeSourceKind =
  | 'live_session'
  | 'cloud_history'
  | 'external_transcript'
  | 'local_corpus';

export interface RawDialogueTurn {
  role: 'user' | 'assistant' | 'tool' | 'system' | 'reasoning';
  text: string;
  timestamp?: string;
  taskId?: string | null;
  sessionId?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  hostId?: string | null;
  harness?: string;
  model?: string;
  signalTypeOverride?: EpisodeSignalType;
  toolName?: string;
  toolError?: boolean;
  touchedFiles?: string[];
}

export interface GitCommitHint {
  sha: string;
  subject: string;
  dateIso?: string;
  files?: string[];
}

export interface CleanedDialogueTurn {
  index: number;
  role: 'user' | 'assistant' | 'tool';
  timestamp?: string;
  taskId?: string | null;
  sessionId?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  hostId?: string | null;
  harness: string;
  model: string;
  humanIntentText: string;
  logDigest?: string;
  hadSecret: boolean;
  isAckOrDeploy: boolean;
  isCorrection: boolean;
  isAestheticCritique: boolean;
  isWorkflowDirective: boolean;
  isFrustrationOrAbort: boolean;
  isFunctionalGapFollowup: boolean;
  matchedArchetypeIds?: Array<FunctionalArchetypeBaseline['id']>;
  signalTypeOverride?: EpisodeSignalType;
  slashCommands: string[];
  referencedFiles: string[];
  referencedModels: string[];
  toolError: boolean;
  touchedFiles: string[];
}

export interface CorrelatedLearningArc {
  arcId: string;
  dedupKey: string;
  sourceKind: EpisodeSourceKind;
  projectId: string | null;
  projectName: string | null;
  hostId: string | null;
  taskId: string | null;
  sessionId: string | null;
  harness: string;
  model: string;
  scopeHint: LearningScope;
  categoryHint: LearningCategory;
  clusterKey: string;
  secondaryClusters: Array<{ scope: LearningScope; category: LearningCategory; slug: string }>;
  signalType: EpisodeSignalType;
  signalWeight: number;
  iterationDepth: number;
  userExcerpt: string;
  initialGoal: string;
  agentAttemptSummary: string;
  interventions: string[];
  resolutionSummary: string;
  correlatedCommits: Array<{ sha: string; subject: string }>;
  touchedFiles: string[];
  hadSecret: boolean;
  timestamp?: string;
}

export interface ClusterDistillationUpdate {
  scope: LearningScope;
  category: LearningCategory;
  slug: string;
  arcKeys: string[];
  hitCount: number;
  confidenceDelta: number;
  totalWeight: number;
  crossProjectCount: number;
  evidence: LearningEvidenceItem[];
  correlatedCommitShas: string[];
}

export interface CleaningPipelineStats {
  rawTurnCount: number;
  cleanedTurnCount: number;
  droppedNoiseCount: number;
  secretsRedactedCount: number;
  correlatedArcCount: number;
  globalArcCount: number;
  projectArcCount: number;
  matchedCommitCount: number;
  clusterCounts: Record<string, number>;
}

export interface DistillationPipelineResult {
  arcs: CorrelatedLearningArc[];
  clusterUpdates: ClusterDistillationUpdate[];
  novelArcs: CorrelatedLearningArc[];
  novelDossierMarkdown: string;
  stats: CleaningPipelineStats;
}

// ==================== Stage 1: Dialogue Cleaning ====================

const SYSTEM_WAKE_PREFIX_RE =
  /^\s*(?:\[(?:SUBTASK_EVENT|SUBTASK_RESULT|SUPERVISOR_WAKE|SUPERVISOR_REQUEST_CHANGES|TEAM_ORCHESTRATOR|CROSS_SESSION|ACCEPTANCE_|SKILL:|GOAL_MODE_CONTRACT|GOAL_CONTINUE|WORKFLOW_[A-Z0-9_]+|CC-AGENT PERSONAL ASSISTANT|CC-AGENT SELF-EVOLUTION FOUNDATION|系统自动续接|云端|人工确认回执|ROLE:[A-Z0-9_-]+)|【(?:CC-AGENT 定时|CC-AGENT 自优化管家|通用项目自优化|6\s*角色多\s*Agent\s*自优化|6\s*角色大问题并行修复|全仓深度广度扫描|防技能误触发约束|云端全局定时|云端防停守护|人工确认回执)|<SYSTEM_MESSAGE>)/i;

const ORCHESTRATOR_RELAY_HEADER_RE =
  /^\s*(?:\[[^\]]{0,80}(?:原[^\]]{0,16}(?:任务|工作树|会话)(?:续接|续作|接续|终审|终验|复核|复验|验收)|(?:选稿|设计|实际提交|提交|实施|修复|产物|前置)已(?:确认|就绪|合入)|(?:终验|复验|终审)(?:补查|返工|复核|续作))[^\]]{0,80}\]|【[^】]{0,80}(?:原[^】]{0,16}(?:任务|工作树|会话)(?:续接|续作|接续|终审|终验|复核|复验|验收)|(?:选稿|设计|实际提交|提交|实施|修复|产物|前置)已(?:确认|就绪|合入)|(?:终验|复验|终审)(?:补查|返工|复核|续作))[^】]{0,80}】)/i;

const PROBE_NOISE_RE =
  /(?:HUB_GPT62_VERIFIED_OK|渠道切换前连通性与推理探针|请不要调用任何工具，直接回复一行文本|Read Codex goal objective|(?:不要|请勿|切勿|严禁|禁止|勿)\s*调用\s*[`'"“”‘’]?(?:mcp__[\w-]+__|cc_agent__)?record_learning\b|\bdo\s+not\s+call\s+[`'"]?(?:mcp__[\w-]+__|cc_agent__)?record_learning\b)/i;

const PURE_ACK_OR_DEPLOY_RE =
  /^(?:好|好的|可以|行|是的|是|确认|认可|同意|确定|继续|需要|要|收到|明白|ok|yes|y|sure|continue|pls continue|1|2|a|b|签收|牵手|部署|部署更新|部署上线|重新部署|提交|推送|推送更新|推送部署|推送并部署|推送上线|更新部署|提交推送|提交推送部署|提交、推送并更新部署|提交并更新部署|提交推送并更新部署|全量提交推送部署|已经升级完成了|已经升级完成|更新完毕|已升级|已升级，请复测|升级完毕|配置完成|已经登录|1\.[是aA]|2\.[是aA])[。！!.,，\s]*$/i;

const CORRECTION_RE =
  /(?:不对|错了|不要|别再|不认可|不接受|还是不行|还是有问题|没修好|报错|崩溃|卡住|穿透|遮挡|失效|失败|回退|回归|溢出|闪烁|白屏|抖动|不见了|看不到|找不到|没有弹出|没弹出|没有拿到|莫名其妙|奇怪|搞错|为什么|为啥|怎么又|怎么没|怎么还是|太慢|拖慢|耗时增加|耗时太长|太耗时|频繁.*(?:测试|e2e|构建|截图)|问题|缺陷|bug|broken|failed|regression|instead\b|wrong\b)/i;

const AESTHETIC_CRITIQUE_RE =
  /(?:塑料感|粗制滥造|好看点|设计感|审美|排版|样式|字体|视觉|图标|icon-first|留白|层次不清晰|信息分层|信息罗列|太挤|折行|错位|不可见|对比度|主题|宋韵|敦煌|单色|木鱼|设计稿|原型|移动端|iphone|safari)/i;

const WORKFLOW_DIRECTIVE_RE =
  /(?:\/plan|\/goal|\/grill-me|\/browser|\/learn|\/review|竞品|t3code|orca|codex desktop|使用场景|拆分步骤|边界|设计方案|提示词|一键|静默升级|多订阅|切换到|总控|子会话|上下文窗口|预构建|docker|vps|内存|磁盘|微规格|微切片|零假控件|七态|分层验证|内环|e2e|playwright|vitest|双轴审查|里程碑)/i;

const FRUSTRATION_ABORT_RE =
  /(?:算了你别弄了|总是搞错|简直粗制滥造|你真的认真做了|简直|非常难用|完全不方便|完全不对|排版全乱了|乱七八糟|缝合怪|停止向总控发任务)/i;

/**
 * Detects post-delivery usability critiques & follow-up requests filling in basic sub-feature loops
 * that were omitted when an initial 1-sentence/epic requirement was dumped as an overview stitch-monster
 * (missing detail drill-down, edit/delete/cancel, runtime config consumption, or batch/filter actions).
 */
export const SHALLOW_DECOMPOSITION_FOLLOWUP_RE =
  /(?:概览型.*缝合怪|没有进行细致拆分|需求没有.*拆分|基本功能没有.*完整|基本功能.*没写|只做了.*(?:概览|展示|壳子|一半)|半成品|只能看(?:不能|没法)|看不了详情|没有详情|点不进去|改不了|删不了|取消不了|不能(?:修改|编辑|删除|取消|撤回|筛选|搜索|批量|钻取)|没法(?:修改|编辑|删除|取消|撤回|看详情|批量)|配置?(?:了|完|好)?.*(?:没生效|不起作用|没按这个走|后端没读)|还要补(?:上|齐).*(?:详情|编辑|修改|删除|取消|批量|筛选)|漏了.*(?:详情|编辑|修改|删除|取消|批量|运行时生效))/i;

const CONSTRUCTIVE_CORE_LOOP_ADDON_RE =
  /^(?:再|顺便|另外|还需要|这里还要|还要|请再|帮我再)?(?:补上|加上|补齐|增加|支持一下|做一下).{0,18}(?:详情|编辑|修改|删除|取消|撤回|暂停|重试|批量|筛选|搜索|回滚|生效)/i;

export function inferMatchedArchetypeIds(text: string): Array<FunctionalArchetypeBaseline['id']> {
  if (!text) return [];
  const low = text.toLowerCase();
  const out: Array<FunctionalArchetypeBaseline['id']> = [];
  for (const arch of FUNCTIONAL_ARCHETYPE_BASELINES) {
    if (arch.triggerKeywords.some((kw) => low.includes(kw.toLowerCase()))) {
      out.push(arch.id);
    }
  }
  return out;
}

const FILE_REF_RE =
  /(?:[\w.-]+\/)+[\w.-]+\.(?:ts|tsx|js|jsx|mjs|go|css|md|json|yaml|yml|toml|sh|sql)\b/g;

const MODEL_REF_RE =
  /\b(?:gpt-[\w.-]+|claude-[\w.-]+|opus[\w.-]*|sonnet[\w.-]*|gemini-[\w.-]+|deepseek-[\w.-]+|qwen[\w.-]*|codex|antigravity|droid|dsh)\b/gi;

const SLASH_CMD_RE = /(?:^|\s)(\/(?:plan|goal|grill-me|browser|learn|review|handoff|compact|test))\b/gi;

/**
 * Single source of truth for "this user-role turn was emitted by CC-AGENT itself"
 * (periodic scans, watchdog wakeups, subtask relays, connectivity probes). Every
 * consumer that mines user text for corrections must go through this check so the
 * cleaning pipeline and live signal inspection never drift apart.
 */
export function isSystemWakeupOrProbeNoise(raw: string): boolean {
  const unwrapped = unwrapXmlTags(raw ?? '');
  if (!unwrapped) return true;
  return (
    SYSTEM_WAKE_PREFIX_RE.test(raw) ||
    SYSTEM_WAKE_PREFIX_RE.test(unwrapped) ||
    ORCHESTRATOR_RELAY_HEADER_RE.test(raw) ||
    ORCHESTRATOR_RELAY_HEADER_RE.test(unwrapped) ||
    PROBE_NOISE_RE.test(unwrapped)
  );
}

function unwrapXmlTags(raw: string): string {
  let text = raw;
  const reqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch && reqMatch[1]) {
    text = reqMatch[1];
  }
  const curReqMatch = text.match(/<current_user_request>\s*([\s\S]*?)\s*<\/current_user_request>/i);
  if (curReqMatch && curReqMatch[1]) {
    text = curReqMatch[1];
  }
  text = text
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, ' ')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, ' ')
    .replace(/\[CC-AGENT PERSONAL ASSISTANT PROFILE[\s\S]*?\[\/CC-AGENT PERSONAL ASSISTANT PROFILE\]/gi, ' ')
    .replace(/\[GOAL_MODE_CONTRACT[\s\S]*?$/gi, ' ');
  return text.trim();
}

function separateDirectiveAndAttachedLog(text: string): {
  humanIntentText: string;
  logDigest?: string;
} {
  // Split out large fenced code blocks or raw JSON / host reply logs pasted after user intent
  const lines = text.split(/\r?\n/);
  const intentLines: string[] = [];
  const logLines: string[] = [];
  let inLogSection = false;
  let inFence = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!inLogSection && trimmed.startsWith('```')) {
      inFence = !inFence;
      if (inFence && intentLines.join(' ').trim().length >= 8) {
        inLogSection = true;
        logLines.push(trimmed);
        continue;
      }
    }
    if (
      !inLogSection &&
      intentLines.length > 0 &&
      (/^(?:===|---|\{"(?:ts|error|status)":|Traceback |Error:|at\s+\S+\s+\(|宿主机回复|宿主机更新提示|回复如下|本轮\*\*)/.test(
        trimmed,
      ) ||
        (trimmed.startsWith('|') && logLines.length === 0 && lines.length > 6))
    ) {
      inLogSection = true;
    }
    if (inLogSection) {
      logLines.push(trimmed);
    } else {
      intentLines.push(trimmed);
    }
  }

  let humanIntentText = intentLines
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!humanIntentText && logLines.length > 0) {
    humanIntentText = logLines
      .filter(Boolean)
      .slice(0, 3)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  const rawLog = logLines.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  return {
    humanIntentText: humanIntentText.slice(0, 420),
    ...(rawLog ? { logDigest: rawLog.slice(0, 220) } : {}),
  };
}

/**
 * Stage 1: Strips system wrappers, wakeups, ghost probes, raw log dumps, and secrets
 * from raw conversation turns across Cloud events or external CLI transcripts.
 */
export function cleanDialogueTurns(rawTurns: ReadonlyArray<RawDialogueTurn>): {
  turns: CleanedDialogueTurn[];
  droppedNoiseCount: number;
  secretsRedactedCount: number;
} {
  const turns: CleanedDialogueTurn[] = [];
  let droppedNoiseCount = 0;
  let secretsRedactedCount = 0;

  for (let i = 0; i < rawTurns.length; i++) {
    const raw = rawTurns[i]!;
    if (raw.role === 'system' || raw.role === 'reasoning') {
      droppedNoiseCount++;
      continue;
    }

    const unwrapped = unwrapXmlTags(raw.text ?? '');
    if (!unwrapped) {
      droppedNoiseCount++;
      continue;
    }
    if (raw.role === 'user' && isSystemWakeupOrProbeNoise(raw.text)) {
      droppedNoiseCount++;
      continue;
    }
    // Filter escaped regex source-code snippets accidentally captured from tool diffs
    if (raw.role === 'user' && /^\\\\s\*|^\\n/.test(unwrapped) && unwrapped.includes('USER_REQUEST')) {
      droppedNoiseCount++;
      continue;
    }

    const { text: redacted, hadSecret } = redactLearningSecrets(unwrapped);
    if (hadSecret) secretsRedactedCount++;

    const { humanIntentText, logDigest } =
      raw.role === 'user'
        ? separateDirectiveAndAttachedLog(redacted)
        : { humanIntentText: redacted.replace(/\s+/g, ' ').trim().slice(0, 320), logDigest: undefined };

    if (!humanIntentText) {
      droppedNoiseCount++;
      continue;
    }

    const referencedFiles = Array.from(
      new Set((redacted.match(FILE_REF_RE) ?? []).slice(0, 8)),
    );
    const referencedModels = Array.from(
      new Set((redacted.match(MODEL_REF_RE) ?? []).map((m) => m.toLowerCase()).slice(0, 8)),
    );
    const slashCommands: string[] = [];
    for (const m of humanIntentText.matchAll(SLASH_CMD_RE)) {
      if (m[1]) slashCommands.push(m[1].toLowerCase());
    }

    const isAckOrDeploy = raw.role === 'user' && PURE_ACK_OR_DEPLOY_RE.test(humanIntentText);
    const isCorrection =
      raw.role === 'user' &&
      !isAckOrDeploy &&
      (Boolean(raw.signalTypeOverride) || CORRECTION_RE.test(humanIntentText));
    const isAestheticCritique =
      raw.role === 'user' && !isAckOrDeploy && AESTHETIC_CRITIQUE_RE.test(humanIntentText);
    const isWorkflowDirective =
      raw.role === 'user' && !isAckOrDeploy && WORKFLOW_DIRECTIVE_RE.test(humanIntentText);
    const isFrustrationOrAbort =
      raw.role === 'user' && FRUSTRATION_ABORT_RE.test(humanIntentText);
    const isFunctionalGapFollowup =
      raw.role === 'user' &&
      !isAckOrDeploy &&
      (raw.signalTypeOverride === 'shallow_decomposition_followup' ||
        SHALLOW_DECOMPOSITION_FOLLOWUP_RE.test(humanIntentText) ||
        CONSTRUCTIVE_CORE_LOOP_ADDON_RE.test(humanIntentText));
    const matchedArchetypeIds =
      raw.role === 'user' ? inferMatchedArchetypeIds(humanIntentText) : [];

    turns.push({
      index: i,
      role: raw.role === 'tool' ? 'tool' : raw.role === 'assistant' ? 'assistant' : 'user',
      timestamp: raw.timestamp,
      taskId: raw.taskId ?? null,
      sessionId: raw.sessionId ?? null,
      projectId: raw.projectId ?? null,
      projectName: raw.projectName ?? null,
      hostId: raw.hostId ?? null,
      harness: raw.harness ?? '',
      model: raw.model ?? '',
      humanIntentText,
      ...(logDigest ? { logDigest: logDigest } : {}),
      hadSecret,
      isAckOrDeploy,
      isCorrection,
      isAestheticCritique,
      isWorkflowDirective,
      isFrustrationOrAbort,
      isFunctionalGapFollowup,
      ...(matchedArchetypeIds.length > 0 ? { matchedArchetypeIds } : {}),
      signalTypeOverride: raw.signalTypeOverride,
      slashCommands: Array.from(new Set(slashCommands)),
      referencedFiles,
      referencedModels,
      toolError: Boolean(raw.toolError),
      touchedFiles: Array.isArray(raw.touchedFiles) ? raw.touchedFiles.slice(0, 10) : [],
    });
  }

  return { turns, droppedNoiseCount, secretsRedactedCount };
}

// ==================== Stage 2: Causal Arc & Cross-Dimension Correlation ====================

interface ClusterRuleDef {
  scope: LearningScope;
  category: LearningCategory;
  slug: string;
  patterns: RegExp[];
  ccAgentOnly?: boolean;
}

const CLUSTER_RULES: ReadonlyArray<ClusterRuleDef> = [
  // Global Tiered Verification / Anti-Per-Slice E2E Guardrail (high priority before generic scenario rules)
  {
    scope: 'global',
    category: 'defect_guardrail',
    slug: 'guardrail-tiered-verification-no-per-slice-e2e',
    patterns: [
      /(?:频繁.*(?:e2e|playwright|浏览器测试|截图)|e2e.*(?:耗时|太慢|拖慢|过长)|playwright.*(?:耗时|太慢|拖慢)|不要每次.*跑.*e2e|逐切片.*e2e|reuseExistingServer|workers:\s*1|内环.*测试|里程碑.*e2e|分层验证)/i,
    ],
  },
  // Global Persona Style
  {
    scope: 'global',
    category: 'persona_style',
    slug: 'gordon-scenario-and-benchmark-first',
    patterns: [
      /(?:使用场景|场景.*拆分|边界.*明确|竞品|t3code|orca|codex desktop|\/grill-me|\/plan|枚举.*场景|达成共识|先通俗|微规格|微切片|七态|零假控件|功能拆分)/i,
    ],
  },
  {
    scope: 'global',
    category: 'persona_style',
    slug: 'gordon-anti-plastic-dual-viewport-craft',
    patterns: [
      /(?:塑料感|粗制滥造|好看点|设计稿|图标.*堆砌|icon-first|字体|审美|举一反三|宋韵|敦煌|精密单色|移动端.*排版|iphone|safari)/i,
    ],
  },
  {
    scope: 'global',
    category: 'persona_style',
    slug: 'gordon-one-step-ops-and-resource-realism',
    patterns: [
      /(?:一键.*安装|一键.*升级|提示词.*部署|静默升级|无感知|多订阅|多账号|资源有限|严禁.*docker|生产服务器.*打满|内存和磁盘|自动.*协议|免配置|别再运行.*jest|空耗token)/i,
    ],
  },
  // Global Human Expression Defects & Implicit Intent Translation
  {
    scope: 'global',
    category: 'expression_defect',
    slug: 'expr-one-sentence-epic-requires-subfeature-tree-before-code',
    patterns: [
      SHALLOW_DECOMPOSITION_FOLLOWUP_RE,
      /(?:一句话需求|大需求.*拆分|完整需求.*拆分|概览型|子功能.*可用性|基本功能.*完整|先拆.*子功能)/i,
    ],
  },
  {
    scope: 'global',
    category: 'expression_defect',
    slug: 'expr-terse-ui-critique-means-holistic-sweep',
    patterns: [
      /(?:没有获取到.*实时|举一反三|全站|其他页面.*也|别只改这一个|同一套.*都要|对比度|塑料感|这里不对|怎么还是老问题|看截图)/i,
    ],
  },
  {
    scope: 'global',
    category: 'expression_defect',
    slug: 'expr-high-level-goal-omits-defensive-boundaries',
    patterns: [
      /(?:需要澄清|我的意思是|不是这个意思|两套系统|是底座|不需要再次选择|不要.*手动|自动注入|内化到底层|无缝|免配置|别做成缝合怪)/i,
    ],
  },
  {
    scope: 'global',
    category: 'expression_defect',
    slug: 'expr-short-action-command-implies-verified-production-loop',
    patterns: [
      /(?:请复测|实测了吗|验证了吗|推送部署了吗|线上.*报错|线上.*还是|测试通过.*部署|全链路.*验证|处理吧|继续推进)/i,
    ],
  },
  // Global Blind-Spot Guardrails
  {
    scope: 'global',
    category: 'defect_guardrail',
    slug: 'guardrail-anti-stitch-monster-preflight',
    patterns: [
      /(?:缝合怪|细节.*拆分不够|残缺不全|怎么又|依然.*没|还是不行|没考虑到边界|两台机器.*落盘|如何判断.*哪一台|那么多bug|之前.*投入生产)/i,
    ],
  },
  {
    scope: 'global',
    category: 'defect_guardrail',
    slug: 'guardrail-additive-redesign-and-dirty-tree',
    patterns: [
      /(?:按钮.*不见了|找不到了|按钮没了|保留.*已有.*主题|当作.*新.*主题|提交推送部署了吗|只确认.*上一轮|检查是否.*全部提交)/i,
    ],
  },
  {
    scope: 'global',
    category: 'defect_guardrail',
    slug: 'guardrail-secret-hygiene-and-loop-budget',
    patterns: [
      /(?:REDACTED_SECRET|REDACTED_API_KEY|REDACTED_PARAM|REDACTED_PAIR_CODE|别再运行.*jest|空耗token|反复.*巡检|一直在运行中|死循环|总控.*停了)/i,
    ],
  },
  {
    scope: 'global',
    category: 'expression_defect',
    slug: 'expr-single-happy-path-request-implies-full-lifecycle-and-fallback-matrix',
    patterns: [
      /(?:只能设置一个|没有涉及.*兜底|轮转和兜底|额度耗尽.*切换|遗漏.*细节|细节和边界|边界问题|没有考虑.*情况|没考虑.*边界|漏了.*场景|如果.*失败了怎么办|异常情况.*处理|重启后.*卡死|断连.*失败)/i,
    ],
  },
  // Global Portable Skills
  {
    scope: 'global',
    category: 'portable_skill',
    slug: 'micro-spec-and-tiered-verification',
    patterns: [
      /(?:微规格|微切片|zero-stub|零假控件|七态|7-state|分层验证|双轴.*(?:review|审查)|功能拆分.*边界|覆盖较多.*边界|频繁.*e2e)/i,
    ],
  },
  {
    scope: 'global',
    category: 'portable_skill',
    slug: 'scenario-and-boundary-completeness',
    patterns: [
      /(?:细节.*边界|边界发现|细节覆盖|边界问题|遗漏.*细节|轮转和兜底|只能设置一个|边界自检|压力测试|极端场景)/i,
    ],
  },
  {
    scope: 'global',
    category: 'portable_skill',
    slug: 'personal-preflight-coach',
    patterns: [/(?:\/plan|\/grill-me|使用场景|边界|缝合怪|新项目|初始化仓库|拆分步骤)/i],
  },
  {
    scope: 'global',
    category: 'portable_skill',
    slug: 'dual-viewport-ui-craft',
    patterns: [/(?:\/browser|移动端|safari|弹窗|排版|样式|设计稿|图标|对比度|溢出|留白)/i],
  },
  {
    scope: 'global',
    category: 'portable_skill',
    slug: 'low-resource-deploy-and-verify',
    patterns: [/(?:部署|vps|docker|预构建|一键升级|宿主机升级|健康检查|服务打满|512mb)/i],
  },
  // CC-AGENT Project-Specific Rules & Skills
  {
    scope: 'project',
    category: 'project_rule',
    slug: 'adapters-and-acp-lifecycle',
    ccAgentOnly: true,
    patterns: [
      /(?:393216|context_length_exceeded|370k|503|acp|idle_timeout|锁住了|active writer|droid.*模型|dsh|subagent|xhigh.*low|思考深度|莫名其妙出现两个antigravity|ghost)/i,
    ],
  },
  {
    scope: 'project',
    category: 'project_rule',
    slug: 'cross-subscription-and-quota-isolation',
    ccAgentOnly: true,
    patterns: [
      /(?:其他订阅|list_agents|v4-pro|v4-flash|deepseek-v4|没有命令你拉起|额度.*不对|两个独立.*池|free账号|5x.*20x|tps|5h额度|周额度|跨.*harness|handoff.*mcp|子会话.*切到|完全权限)/i,
    ],
  },
  {
    scope: 'project',
    category: 'project_rule',
    slug: 'composer-queue-and-streaming-stability',
    ccAgentOnly: true,
    patterns: [
      /(?:闪烁无法操作|消息队列|待发送队列|子任务.*阻塞.*队列|点击发送.*没有任何反馈|归档.*会话还在|向上滚动.*历史|滚动.*抖动|历史消息没了|思考过程.*展示)/i,
    ],
  },
  {
    scope: 'project',
    category: 'project_rule',
    slug: 'mobile-safari-and-theme-craft',
    ccAgentOnly: true,
    patterns: [
      /(?:点击两次.*hover|下拉无效.*历史消息滚动|右侧.*留白|scrollbar-gutter|手机端|移动端.*溢出|主机状态下拉.*溢出|精密单色.*不可见|木鱼|宋韵禅院|pwa)/i,
    ],
  },
  {
    scope: 'project',
    category: 'project_rule',
    slug: 'fine-grained-ux-and-hierarchy',
    ccAgentOnly: true,
    patterns: [
      /(?:信息分层|交互可达|侧边栏.*设置.*4.*菜单|输入框.*细致交互|两个选择推理强度|折行|工作流弹窗|待命模式|断点继续|默认不要展开检视|默认隐藏空列|harness过滤|99\+)/i,
    ],
  },
  {
    scope: 'project',
    category: 'project_rule',
    slug: 'interaction-boundaries-and-micro-cues',
    ccAgentOnly: true,
    patterns: [
      /(?:关闭（esc）|交互式.*卡片|交互式问答|图片不可预览|无法预览|文件.*无法点击查看|主机断开.*显示在线|右侧弹出通知|边界.*微交互|逃逸|esc)/i,
    ],
  },
  {
    scope: 'project',
    category: 'project_rule',
    slug: 'pg-json-sanitization-and-hub-isolation',
    ccAgentOnly: true,
    patterns: [/(?:postgres|jsonb|pgsafejson|断线重连|wss|502|白屏|刷新后报错|bigint)/i],
  },
  {
    scope: 'project',
    category: 'project_rule',
    slug: 'cross-harness-effort-and-handoff-parity',
    ccAgentOnly: true,
    patterns: [/(?:handoff|推理阶梯|effort.*max|切换.*继续|回切|断点)/i],
  },
  {
    scope: 'project',
    category: 'project_rule',
    slug: 'pwa-responsive-and-dock-invariants',
    ccAgentOnly: true,
    patterns: [/(?:底部.*dock|icon-first|输入法|ime|弹窗.*留白|320px|375px)/i],
  },
  {
    scope: 'project',
    category: 'project_skill',
    slug: 'pwa-dual-viewport-audit',
    ccAgentOnly: true,
    patterns: [/(?:\/browser.*走查|走查.*pc.*移动|移动端交互缺陷审计|全页面.*走查)/i],
  },
  {
    scope: 'project',
    category: 'project_skill',
    slug: 'cross-harness-adapter-debug',
    ccAgentOnly: true,
    patterns: [/(?:codex.*锁|droid.*安装|dsh.*检测|antigravity.*会话|503.*运行中|配额.*采集)/i],
  },
  {
    scope: 'project',
    category: 'project_skill',
    slug: 'learn-and-self-optimize-loop',
    ccAgentOnly: true,
    patterns: [/(?:\/learn|常驻.*会话|自进化|定时全局扫描|记忆库|历史会话.*清洗)/i],
  },
];

function isCcAgentProjectName(name?: string | null): boolean {
  if (!name) return false;
  const low = name.trim().toLowerCase();
  return low === 'cc-agent' || low === 'cc_agent' || low.includes('cc-agent');
}

function classifyArcClusters(
  combinedText: string,
  hadSecret: boolean,
  isCcAgent: boolean,
): Array<{ scope: LearningScope; category: LearningCategory; slug: string }> {
  const hits: Array<{ scope: LearningScope; category: LearningCategory; slug: string }> = [];
  const seen = new Set<string>();

  if (hadSecret) {
    seen.add('global:guardrail-secret-hygiene-and-loop-budget');
    hits.push({
      scope: 'global',
      category: 'defect_guardrail',
      slug: 'guardrail-secret-hygiene-and-loop-budget',
    });
  }

  for (const rule of CLUSTER_RULES) {
    if (rule.ccAgentOnly && !isCcAgent) continue;
    if (rule.patterns.some((re) => re.test(combinedText))) {
      const k = `${rule.scope}:${rule.slug}`;
      if (!seen.has(k)) {
        seen.add(k);
        hits.push({ scope: rule.scope, category: rule.category, slug: rule.slug });
      }
    }
  }
  return hits;
}

function tokenizeForCommitMatch(text: string): Set<string> {
  const tokens = new Set<string>();
  const matches = text.toLowerCase().match(/[a-z0-9_-]{3,}|[\u4e00-\u9fa5]{2,4}/g) ?? [];
  for (const t of matches) {
    if (
      t === 'the' ||
      t === 'and' ||
      t === 'for' ||
      t === 'with' ||
      t === 'fix' ||
      t === 'feat' ||
      t === '请看' ||
      t === '截图' ||
      t === '一下'
    ) {
      continue;
    }
    tokens.add(t);
  }
  // Map key Chinese domain terms to English commit tokens for cross-lingual correlation!
  const bilingualMap: ReadonlyArray<[RegExp, string[]]> = [
    [/队列|闪烁/, ['queue', 'queuetray', 'flicker']],
    [/移动端|手机|safari/, ['mobile', 'safari', 'viewport', 'touch']],
    [/弹窗|留白/, ['modal', 'scrollbar', 'gutter', 'popover']],
    [/图标|icon/, ['icon', 'sidebar', 'dock']],
    [/额度|配额|订阅|套餐/, ['quota', 'subscription', 'usage', 'pool']],
    [/切换|待命|handoff/, ['switch', 'handoff', 'standby', 'relay']],
    [/工作流/, ['workflow', 'workflows']],
    [/归档|发送.*反馈/, ['archive', 'send', 'composer', 'ime']],
    [/锁|写锁/, ['lock', 'writer', 'codex']],
    [/思考|推理|深度/, ['effort', 'thinking', 'reasoning']],
    [/主题|单色|宋韵|木鱼/, ['theme', 'dharma', 'contrast', 'monochrome']],
    [/历史.*滚动|抖动|分页/, ['history', 'pagination', 'scroll', 'timeline']],
    [/看板/, ['kanban', 'board']],
    [/卡片|问答/, ['question', 'approval', 'card']],
    [/学习|自进化|记忆/, ['learn', 'learning', 'resident', 'evolution']],
    [/图片.*预览/, ['image', 'preview', 'lightbox']],
    [/断线|离线|重连/, ['offline', 'reconnect', 'disconnect', 'host']],
    [/分层验证|内环|频繁.*e2e|微规格|零假控件/, ['e2e', 'playwright', 'vitest', 'spec', 'tier', 'review']],
  ];
  for (const [re, engTokens] of bilingualMap) {
    if (re.test(text)) {
      for (const et of engTokens) tokens.add(et);
    }
  }
  return tokens;
}

function matchCommitsForArc(
  arcText: string,
  touchedFiles: string[],
  arcTimestamp: string | undefined,
  commits: ReadonlyArray<GitCommitHint>,
): Array<{ sha: string; subject: string }> {
  if (commits.length === 0) return [];
  const arcTokens = tokenizeForCommitMatch(`${arcText} ${touchedFiles.join(' ')}`);
  if (arcTokens.size === 0) return [];

  const arcMs = arcTimestamp ? Date.parse(arcTimestamp) : Number.NaN;
  const scored: Array<{ sha: string; subject: string; score: number }> = [];

  for (const c of commits) {
    const commitText = `${c.subject} ${(c.files ?? []).join(' ')}`.toLowerCase();
    let overlap = 0;
    for (const tok of arcTokens) {
      if (tok.length >= 3 && commitText.includes(tok)) overlap++;
    }
    if (overlap < 2) continue;

    let timeBonus = 0;
    if (Number.isFinite(arcMs) && c.dateIso) {
      const cMs = Date.parse(c.dateIso);
      if (Number.isFinite(cMs)) {
        const diffHours = Math.abs(cMs - arcMs) / 3_600_000;
        if (diffHours <= 72) timeBonus = 2;
        else if (diffHours <= 24 * 7) timeBonus = 1;
      }
    }
    scored.push({ sha: c.sha.slice(0, 8), subject: c.subject.slice(0, 120), score: overlap + timeBonus });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 3).map((s) => ({ sha: s.sha, subject: s.subject }));
}

function computeDedupKey(
  sourceKind: EpisodeSourceKind,
  scope: LearningScope,
  clusterKey: string,
  taskOrSession: string,
  excerpt: string,
): string {
  const norm = excerpt.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 180);
  const hash = crypto
    .createHash('sha256')
    .update(`${sourceKind}|${scope}|${clusterKey}|${taskOrSession}|${norm}`)
    .digest('hex')
    .slice(0, 20);
  return `ep_${hash}`;
}

/**
 * Stage 2: Correlates cleaned multi-turn sequences into causal interaction arcs
 * (`Problem -> Agent Attempt -> User Correction/Steer/Rewind -> Resolution`),
 * links git commit history when available, and classifies Global vs Project clusters.
 */
export function correlateInteractionArcs(
  turns: ReadonlyArray<CleanedDialogueTurn>,
  opts?: {
    sourceKind?: EpisodeSourceKind;
    commits?: ReadonlyArray<GitCommitHint>;
    defaultProjectId?: string | null;
    defaultProjectName?: string | null;
    defaultHostId?: string | null;
  },
): CorrelatedLearningArc[] {
  const sourceKind = opts?.sourceKind ?? 'live_session';
  const commits = opts?.commits ?? [];
  const arcs: CorrelatedLearningArc[] = [];

  // Partition turns by conversation boundary (taskId or sessionId)
  const groups = new Map<string, CleanedDialogueTurn[]>();
  for (const t of turns) {
    const key = t.taskId || t.sessionId || '__default__';
    const arr = groups.get(key) ?? [];
    arr.push(t);
    groups.set(key, arr);
  }

  for (const [convKey, convTurns] of groups.entries()) {
    interface DraftArc {
      initialGoal: string;
      agentAttempt: string;
      toolAttempt: string;
      interventions: string[];
      resolution: string;
      touchedFiles: Set<string>;
      hadSecret: boolean;
      maxWeight: number;
      extraWeight: number;
      functionalGapCount: number;
      signalType: EpisodeSignalType;
      firstTurn: CleanedDialogueTurn;
      lastTurn: CleanedDialogueTurn;
    }

    let current: DraftArc | null = null;

    const flushCurrent = () => {
      if (!current) return;
      const interventionCount = current.interventions.length;
      const isShallowDecompArc =
        current.signalType === 'shallow_decomposition_followup' ||
        current.functionalGapCount >= 2 ||
        (current.functionalGapCount >= 1 && SHALLOW_DECOMPOSITION_FOLLOWUP_RE.test([current.initialGoal, ...current.interventions].join(' ')));
      const combinedText = [
        current.initialGoal,
        ...current.interventions,
        current.agentAttempt,
        current.resolution,
      ]
        .filter(Boolean)
        .join(' | ');

      const projName = current.firstTurn.projectName ?? opts?.defaultProjectName ?? null;
      const projId = current.firstTurn.projectId ?? opts?.defaultProjectId ?? null;
      const hostId = current.firstTurn.hostId ?? opts?.defaultHostId ?? null;
      const isCcAgent = isCcAgentProjectName(projName);

      const clusters = classifyArcClusters(combinedText, current.hadSecret, isCcAgent);
      if (
        isShallowDecompArc &&
        !clusters.some((c) => c.slug === 'expr-one-sentence-epic-requires-subfeature-tree-before-code')
      ) {
        clusters.unshift({
          scope: 'global',
          category: 'expression_defect',
          slug: 'expr-one-sentence-epic-requires-subfeature-tree-before-code',
        });
      }
      const totalWeight = Math.min(
        10,
        current.maxWeight +
          current.extraWeight +
          (isShallowDecompArc ? 2 : 0) +
          (interventionCount >= 3 ? 2 : interventionCount >= 2 ? 1 : 0) +
          (current.hadSecret ? 2 : 0),
      );

      // Skip pure low-signal chit-chat arcs with no correction, workflow preference, or cluster match
      if (totalWeight < 2 && clusters.length === 0) {
        current = null;
        return;
      }

      const primary =
        clusters[0] ??
        ({
          scope: isCcAgent ? 'project' : 'global',
          category: isCcAgent ? 'project_rule' : 'persona_style',
          slug: 'unclustered-behavioral-signal',
        } as const);

      const touchedFiles = Array.from(current.touchedFiles).slice(0, 10);
      const matchedCommits = matchCommitsForArc(
        combinedText,
        touchedFiles,
        current.lastTurn.timestamp ?? current.firstTurn.timestamp,
        commits,
      );

      const leadExcerpt = (
        current.interventions[0] ||
        current.initialGoal ||
        ''
      )
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 260);

      const dedupKey = computeDedupKey(
        sourceKind,
        primary.scope,
        primary.slug,
        convKey,
        leadExcerpt,
      );

      arcs.push({
        arcId: dedupKey,
        dedupKey,
        sourceKind,
        projectId: projId,
        projectName: projName,
        hostId,
        taskId: current.firstTurn.taskId ?? null,
        sessionId: current.firstTurn.sessionId ?? null,
        harness: current.firstTurn.harness,
        model: current.firstTurn.model,
        scopeHint: primary.scope,
        categoryHint: primary.category,
        clusterKey: primary.slug,
        secondaryClusters: clusters.slice(1),
        signalType: isShallowDecompArc
          ? 'shallow_decomposition_followup'
          : interventionCount >= 2 && current.signalType === 'user_correction'
            ? 'correlated_arc'
            : current.signalType,
        signalWeight: totalWeight,
        iterationDepth: Math.max(1, interventionCount),
        userExcerpt: leadExcerpt,
        initialGoal: current.initialGoal.slice(0, 260),
        agentAttemptSummary: (current.agentAttempt || current.toolAttempt).slice(0, 240),
        interventions: current.interventions.slice(0, 6),
        resolutionSummary: current.resolution.slice(0, 200),
        correlatedCommits: matchedCommits,
        touchedFiles,
        hadSecret: current.hadSecret,
        timestamp: current.lastTurn.timestamp ?? current.firstTurn.timestamp,
      });
      current = null;
    };

    for (const turn of convTurns) {
      if (turn.role === 'assistant' || turn.role === 'tool') {
        if (current) {
          for (const f of [...turn.touchedFiles, ...turn.referencedFiles]) {
            current.touchedFiles.add(f);
          }
          // Assistant replies are the authoritative attempt summary; tool output is only
          // a fallback when the conversation history contains no assistant reply at all.
          if (turn.role === 'assistant') {
            if (!current.agentAttempt && turn.humanIntentText) {
              current.agentAttempt = turn.humanIntentText.slice(0, 240);
            }
          } else if (!current.toolAttempt && turn.humanIntentText) {
            current.toolAttempt = turn.humanIntentText.slice(0, 240);
          }
          if (turn.toolError) {
            current.extraWeight = Math.min(3, current.extraWeight + 1);
          }
          current.lastTurn = turn;
        }
        continue;
      }

      // User turn
      if (turn.isAckOrDeploy) {
        if (current) {
          current.resolution = turn.humanIntentText;
          current.lastTurn = turn;
          flushCurrent();
        }
        continue;
      }

      const turnWeight =
        turn.signalTypeOverride === 'checkpoint_rewind'
          ? 5
          : turn.signalTypeOverride === 'mid_turn_steer' ||
              turn.signalTypeOverride === 'interrupt_redirect' ||
              turn.signalTypeOverride === 'review_rejection' ||
              turn.signalTypeOverride === 'shallow_decomposition_followup'
            ? 4
            : turn.isFrustrationOrAbort
              ? 4
              : turn.isFunctionalGapFollowup
                ? 3
                : turn.isCorrection || turn.isAestheticCritique
                  ? 3
                  : turn.isWorkflowDirective || turn.signalTypeOverride === 'executor_override'
                    ? 2
                    : 1;

      const turnSignalType: EpisodeSignalType =
        turn.signalTypeOverride ??
        (turn.isFunctionalGapFollowup && SHALLOW_DECOMPOSITION_FOLLOWUP_RE.test(turn.humanIntentText)
          ? 'shallow_decomposition_followup'
          : turn.isCorrection || turn.isAestheticCritique || turn.isFrustrationOrAbort
            ? 'user_correction'
            : turn.isWorkflowDirective
              ? 'workflow_preference'
              : 'user_correction');

      // Decide whether this user turn continues the current causal arc (follow-up correction or core-loop patch within <= 10 turns)
      const continuesArc =
        current !== null &&
        current.interventions.length < 6 &&
        turn.index - current.lastTurn.index <= 10 &&
        (turn.isCorrection ||
          turn.isAestheticCritique ||
          turn.isFrustrationOrAbort ||
          turn.isFunctionalGapFollowup ||
          Boolean(turn.signalTypeOverride));

      if (continuesArc && current) {
        current.interventions.push(turn.humanIntentText.slice(0, 220));
        current.maxWeight = Math.max(current.maxWeight, turnWeight);
        if (turn.isFunctionalGapFollowup) {
          current.functionalGapCount += 1;
          if (
            current.functionalGapCount >= 2 ||
            SHALLOW_DECOMPOSITION_FOLLOWUP_RE.test(turn.humanIntentText)
          ) {
            current.signalType = 'shallow_decomposition_followup';
          }
        }
        if (turn.signalTypeOverride) current.signalType = turn.signalTypeOverride;
        if (turn.hadSecret) current.hadSecret = true;
        for (const f of turn.referencedFiles) current.touchedFiles.add(f);
        current.lastTurn = turn;
      } else {
        flushCurrent();
        const directShallowCritique =
          turn.signalTypeOverride === 'shallow_decomposition_followup' ||
          SHALLOW_DECOMPOSITION_FOLLOWUP_RE.test(turn.humanIntentText);
        current = {
          initialGoal: turn.humanIntentText.slice(0, 260),
          agentAttempt: '',
          toolAttempt: '',
          interventions:
            turnWeight >= 2 ? [turn.humanIntentText.slice(0, 220)] : [],
          resolution: '',
          touchedFiles: new Set(turn.referencedFiles),
          hadSecret: turn.hadSecret,
          maxWeight: turnWeight,
          extraWeight: 0,
          functionalGapCount: directShallowCritique ? 1 : 0,
          signalType: turnSignalType,
          firstTurn: turn,
          lastTurn: turn,
        };
      }
    }

    flushCurrent();
  }

  return arcs;
}

// ==================== Stage 3: Evidence-Backed Structured Distillation ====================

/**
 * Stage 3: Aggregates correlated arcs into cluster-level evidence updates (`hitCount`,
 * calibrated confidence delta, top deduplicated verbatim evidence excerpts) and synthesizes
 * a compact `/learn` dossier for any unclustered high-weight novel patterns.
 */
export function distillCorrelatedArcs(
  arcs: ReadonlyArray<CorrelatedLearningArc>,
  cleanStats: { rawTurnCount: number; cleanedTurnCount: number; droppedNoiseCount: number; secretsRedactedCount: number },
): DistillationPipelineResult {
  const sanitizeHistoricalField = (value: unknown, maxLen?: number): string => {
    const cleaned = neutralizeEmbeddedSlashCommands(String(value ?? ''))
      .replace(/\s+/g, ' ')
      .trim();
    return typeof maxLen === 'number' ? cleaned.slice(0, maxLen) : cleaned;
  };

  interface Bucket {
    scope: LearningScope;
    category: LearningCategory;
    slug: string;
    arcs: CorrelatedLearningArc[];
    arcKeys: Set<string>;
    projects: Set<string>;
    commitShas: Set<string>;
    totalWeight: number;
  }

  const buckets = new Map<string, Bucket>();
  const novelArcs: CorrelatedLearningArc[] = [];
  let globalArcCount = 0;
  let projectArcCount = 0;
  let matchedCommitCount = 0;

  const addToBucket = (
    scope: LearningScope,
    category: LearningCategory,
    slug: string,
    arc: CorrelatedLearningArc,
  ) => {
    const k = `${scope}:${slug}`;
    let b = buckets.get(k);
    if (!b) {
      b = {
        scope,
        category,
        slug,
        arcs: [],
        arcKeys: new Set(),
        projects: new Set(),
        commitShas: new Set(),
        totalWeight: 0,
      };
      buckets.set(k, b);
    }
    if (b.arcKeys.has(arc.dedupKey)) return;
    b.arcKeys.add(arc.dedupKey);
    b.arcs.push(arc);
    b.totalWeight += arc.signalWeight;
    if (arc.projectName) b.projects.add(arc.projectName.toLowerCase());
    for (const c of arc.correlatedCommits) b.commitShas.add(c.sha);
  };

  for (const arc of arcs) {
    if (arc.scopeHint === 'global') globalArcCount++;
    else projectArcCount++;
    if (arc.correlatedCommits.length > 0) matchedCommitCount++;

    if (arc.clusterKey === 'unclustered-behavioral-signal') {
      if (arc.signalWeight >= 4) novelArcs.push(arc);
      continue;
    }

    addToBucket(arc.scopeHint, arc.categoryHint, arc.clusterKey, arc);
    for (const sec of arc.secondaryClusters) {
      addToBucket(sec.scope, sec.category, sec.slug, arc);
    }
  }

  const clusterUpdates: ClusterDistillationUpdate[] = [];
  const clusterCounts: Record<string, number> = {};

  for (const b of buckets.values()) {
    // Sort arcs by highest weight & iteration depth first, deduplicate excerpts
    const sorted = [...b.arcs].sort(
      (x, y) => y.signalWeight * 10 + y.iterationDepth - (x.signalWeight * 10 + x.iterationDepth),
    );
    const seenExcerpts = new Set<string>();
    const evidence: LearningEvidenceItem[] = [];
    for (const a of sorted) {
      const normKey = a.userExcerpt.toLowerCase().slice(0, 80);
      if (seenExcerpts.has(normKey)) continue;
      seenExcerpts.add(normKey);
      evidence.push(
        sanitizePgValue({
          arcId: sanitizeHistoricalField(a.arcId, 80),
          sourceKind: a.sourceKind,
          ...(a.projectName ? { projectName: sanitizeHistoricalField(a.projectName, 120) } : {}),
          taskId: a.taskId,
          excerpt: sanitizeHistoricalField(a.userExcerpt),
          ...(a.resolutionSummary
            ? { resolution: sanitizeHistoricalField(a.resolutionSummary) }
            : {}),
          ...(a.correlatedCommits[0] ? { commitSha: a.correlatedCommits[0].sha } : {}),
          ...(a.timestamp ? { timestamp: a.timestamp } : {}),
          weight: a.signalWeight,
        }),
      );
      if (evidence.length >= 6) break;
    }

    const hitCount = b.arcs.length;
    const crossProjectBonus = b.projects.size > 1 ? 4 : 0;
    const confidenceDelta = Math.min(14, Math.round(Math.log2(hitCount + 1) * 3.5)) + crossProjectBonus;

    clusterCounts[`${b.scope}:${b.slug}`] = hitCount;
    clusterUpdates.push({
      scope: b.scope,
      category: b.category,
      slug: b.slug,
      arcKeys: [...b.arcKeys],
      hitCount,
      confidenceDelta,
      totalWeight: b.totalWeight,
      crossProjectCount: b.projects.size,
      evidence,
      correlatedCommitShas: Array.from(b.commitShas).slice(0, 8),
    });
  }

  clusterUpdates.sort((a, b) => b.hitCount - a.hitCount);

  const novelLines: string[] = [];
  if (novelArcs.length > 0) {
    novelLines.push(
      `### 待 \`∕learn\` 深度提炼的新增高权重交互因果弧 (${novelArcs.length} 条)`,
      '请分析以下尚未归类的高信号用户纠偏/回滚弧，判断是否需要提炼为新的全局风格（`persona_style`）、盲区护栏（`defect_guardrail`）、跨项目技能（`portable_skill`）或单项目规则，完成后调用 `record_learning` 与 `consume_learning_episodes`：',
      '',
    );
    for (const n of novelArcs.slice(0, 12)) {
      novelLines.push(
        `- **[${sanitizeHistoricalField(n.signalType, 40)} · 权重 ${n.signalWeight} · 迭代 ${n.iterationDepth} 轮]** (\`${sanitizeHistoricalField(n.arcId, 80)}\` · 项目: ${sanitizeHistoricalField(n.projectName ?? 'unknown', 120)}): ${sanitizeHistoricalField(n.userExcerpt)}`,
      );
      if (n.interventions.length > 1) {
        novelLines.push(
          `  - 追问/纠偏轨迹: ${n.interventions
            .slice(0, 3)
            .map((item) => sanitizeHistoricalField(item))
            .join(' → ')}`,
        );
      }
      if (n.correlatedCommits.length > 0) {
        novelLines.push(
          `  - 关联提交: ${n.correlatedCommits
            .map(
              (c) =>
                `\`${sanitizeHistoricalField(c.sha, 24)}\` ${sanitizeHistoricalField(c.subject, 160)}`,
            )
            .join('; ')}`,
        );
      }
    }
  }

  return {
    arcs: [...arcs],
    clusterUpdates,
    novelArcs,
    novelDossierMarkdown: novelLines.join('\n'),
    stats: {
      ...cleanStats,
      correlatedArcCount: arcs.length,
      globalArcCount,
      projectArcCount,
      matchedCommitCount,
      clusterCounts,
    },
  };
}

/**
 * Convenience entry point running Stages 1 -> 2 -> 3 end-to-end on raw dialogue turns.
 */
export function runDialogueCleaningAndDistillation(
  rawTurns: ReadonlyArray<RawDialogueTurn>,
  opts?: {
    sourceKind?: EpisodeSourceKind;
    commits?: ReadonlyArray<GitCommitHint>;
    defaultProjectId?: string | null;
    defaultProjectName?: string | null;
    defaultHostId?: string | null;
  },
): DistillationPipelineResult {
  const cleaned = cleanDialogueTurns(rawTurns);
  const arcs = correlateInteractionArcs(cleaned.turns, opts);
  return distillCorrelatedArcs(arcs, {
    rawTurnCount: rawTurns.length,
    cleanedTurnCount: cleaned.turns.length,
    droppedNoiseCount: cleaned.droppedNoiseCount,
    secretsRedactedCount: cleaned.secretsRedactedCount,
  });
}
