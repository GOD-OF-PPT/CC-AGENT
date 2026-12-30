import type {
  EpicSliceExecutionReceiptItem,
  OptimizationFindingSurface,
  OptimizationModuleTag,
  ProjectOptimizationRunItem,
} from '../../../lib/api';

export type SelfOptSubView = 'overview' | 'explore' | 'config' | 'learnings';

export interface SelfOptBusyScopes {
  sandboxRun: string | null;
  disposeRun: string | null;
  toolApproval: string | null;
  findingOp: string | null;
  policySave: string | null;
  primaryModel: boolean;
  rotationChain: boolean;
  roleExecutors: boolean;
  syncModels: boolean;
  feedback: boolean;
  learningOp: string | null;
  openResident: boolean;
}

export const EMPTY_SELF_OPT_BUSY: SelfOptBusyScopes = {
  sandboxRun: null,
  disposeRun: null,
  toolApproval: null,
  findingOp: null,
  policySave: null,
  primaryModel: false,
  rotationChain: false,
  roleExecutors: false,
  syncModels: false,
  feedback: false,
  learningOp: null,
  openResident: false,
};

export function formatOptRunStatus(
  status: string,
  runKind?: 'sandbox_repair' | 'broad_discovery',
): { label: string; tone: 'green' | 'purple' | 'amber' | 'red' | 'blue' | 'default' } {
  if (runKind === 'broad_discovery') {
    if (status === 'clean_noop') return { label: '全仓扫描完成', tone: 'blue' };
    if (status === 'gate_failed') return { label: '全仓扫描中断', tone: 'red' };
    return { label: '全仓扫描运行中', tone: 'purple' };
  }
  switch (status) {
    case 'auto_merged':
      return { label: '全绿已自动合入', tone: 'green' };
    case 'merged_manual':
      return { label: '已手动合入', tone: 'green' };
    case 'review_ready':
      return { label: '四重门禁待确认', tone: 'purple' };
    case 'clean_noop':
      return { label: '无缺陷跳过', tone: 'blue' };
    case 'gate_failed':
      return { label: '门禁拦截已回收', tone: 'red' };
    case 'discarded':
      return { label: '已丢弃沙箱', tone: 'default' };
    case 'verifying':
      return { label: '四重门禁验证中', tone: 'amber' };
    default:
      return { label: '沙箱巡检运行中', tone: 'purple' };
  }
}

export function formatModuleTagMeta(
  tag: OptimizationModuleTag,
): { label: string; tone: 'green' | 'purple' | 'amber' | 'red' | 'blue' | 'default' } {
  switch (tag) {
    case 'ui-ux':
      return { label: '🎨 界面/交互', tone: 'purple' };
    case 'cloud':
      return { label: '☁️ Cloud', tone: 'blue' };
    case 'host-go':
      return { label: '⚙️ Go Host', tone: 'amber' };
    case 'protocol':
      return { label: '📦 Protocol', tone: 'default' };
    case 'tests':
      return { label: '🧪 测试', tone: 'green' };
    case 'docs-rules':
      return { label: '📜 规范/技能', tone: 'default' };
  }
}

export function formatFindingSurfaceMeta(
  surface: OptimizationFindingSurface,
): { label: string; tone: 'green' | 'purple' | 'amber' | 'red' | 'blue' | 'default' } {
  switch (surface) {
    case 'ui_ux':
      return { label: '🎨 界面与交互', tone: 'purple' };
    case 'cloud':
      return { label: '☁️ Cloud', tone: 'blue' };
    case 'host':
      return { label: '⚙️ Go Host', tone: 'amber' };
    case 'tests':
      return { label: '🧪 测试缺口', tone: 'green' };
    default:
      return { label: '🛡️ 六维边界', tone: 'default' };
  }
}

export function formatFindingSeverityMeta(
  severity: 'high' | 'medium' | 'low',
): { label: string; tone: 'red' | 'amber' | 'default' } {
  if (severity === 'high') return { label: '高优', tone: 'red' };
  if (severity === 'medium') return { label: '中优', tone: 'amber' };
  return { label: '低优', tone: 'default' };
}

export function deriveRunTouchedFilesFallback(run: ProjectOptimizationRunItem): string[] {
  if (Array.isArray(run.touchedFiles) && run.touchedFiles.length > 0) return run.touchedFiles;
  const g1 = (run.gateReport?.gate1Diff ?? null) as { touchedFiles?: unknown } | null;
  if (Array.isArray(g1?.touchedFiles)) {
    return (g1!.touchedFiles as unknown[]).filter(
      (f): f is string => typeof f === 'string' && f.trim().length > 0,
    );
  }
  return [];
}

export type RotationSlotConflictKind = 'duplicate_primary' | 'same_quota_pool' | 'ok';

export function getRotationSlotQuotaPoolKey(
  slot: { hostId?: string | null; harness: string; channelId?: string | null; model: string },
  defaultHostId?: string | null,
): string {
  const ch = slot.channelId?.trim() || null;
  if (ch) return `channel:${ch}`;
  const hId = slot.hostId?.trim() || defaultHostId?.trim() || 'default';
  const harness = slot.harness.trim().toLowerCase();
  if (harness === 'antigravity') {
    const agPool = /(?:claude|gpt)/i.test(slot.model || '') ? 'claude-gpt' : 'gemini';
    return `native:${hId}:antigravity:${agPool}`;
  }
  return `native:${hId}:${harness}`;
}

export function inspectRotationSlotConflict(
  slot: { hostId?: string | null; harness: string; channelId?: string | null; model: string },
  primary: { hostId?: string | null; harness: string; channelId?: string | null; model: string },
  defaultHostId?: string | null,
): RotationSlotConflictKind {
  const slotCh = slot.channelId?.trim() || null;
  const primCh = primary.channelId?.trim() || null;
  const slotHost = slotCh ? 'shared' : (slot.hostId?.trim() || defaultHostId?.trim() || '');
  const primHost = primCh ? 'shared' : (primary.hostId?.trim() || defaultHostId?.trim() || '');
  const sameExec =
    slotHost === primHost &&
    slot.harness.trim().toLowerCase() === primary.harness.trim().toLowerCase() &&
    slotCh === primCh;
  if (sameExec && slot.model.trim().toLowerCase() === primary.model.trim().toLowerCase()) {
    return 'duplicate_primary';
  }
  if (
    getRotationSlotQuotaPoolKey(slot, defaultHostId) ===
    getRotationSlotQuotaPoolKey(primary, defaultHostId)
  ) {
    return 'same_quota_pool';
  }
  return 'ok';
}

export function deriveRunModuleTagsFallback(run: ProjectOptimizationRunItem): OptimizationModuleTag[] {
  if (Array.isArray(run.moduleTags) && run.moduleTags.length > 0) return run.moduleTags;
  const files = deriveRunTouchedFilesFallback(run);
  if (files.length === 0) return [];
  const tags = new Set<OptimizationModuleTag>();
  for (const raw of files) {
    const norm = raw.replace(/\\/g, '/').replace(/^\.\//, '').trim();
    const isTest =
      /(?:^|\/)(?:__tests__\/|test\/)/i.test(norm) ||
      /\.(?:test|spec)\.[a-z0-9]+$/i.test(norm) ||
      /_test\.go$/i.test(norm);
    if (isTest) {
      tags.add('tests');
    } else if (norm.startsWith('apps/web/src/') || norm.startsWith('apps/web/public/')) {
      tags.add('ui-ux');
    } else if (norm.startsWith('apps/cloud/src/')) {
      tags.add('cloud');
    } else if (norm.startsWith('host/')) {
      tags.add('host-go');
    } else if (norm.startsWith('packages/protocol/')) {
      tags.add('protocol');
    } else if (/^(?:AGENTS|CLAUDE|GEMINI)\.md$/i.test(norm) || norm.startsWith('.agents/')) {
      tags.add('docs-rules');
    }
  }
  return (['ui-ux', 'cloud', 'host-go', 'protocol', 'tests', 'docs-rules'] as OptimizationModuleTag[]).filter(
    (t) => tags.has(t),
  );
}

export function deriveRunAiSummaryFallback(run: ProjectOptimizationRunItem): string | null {
  if (typeof run.aiSummary === 'string' && run.aiSummary.trim()) return run.aiSummary.trim();
  const raw = typeof run.gateReport?.aiSummary === 'string' ? run.gateReport.aiSummary.trim() : '';
  return raw || null;
}

const STAGE_ROLE_HUMAN_LABELS: Record<string, string> = {
  scanner: '扫描',
  architect: '方案',
  implementer: '代码修复',
  reviewer: '审核',
  tester: '测试验证',
  evolver: '反馈收口',
};

const AUDIT_DIMENSION_HUMAN_LABELS: Record<string, string> = {
  'global-broad-discovery': '全仓广度扫描',
  'web-visible-ui-ux': '界面与交互',
  'ui-ux': '界面与交互',
  'cloud-reliability': '云端可靠性',
  'host-adapters-safety': '宿主机与安全',
  'cross-subscription-quota': '多订阅与配额',
  'learning-distillation-eval': '记忆蒸馏与评测',
  'test-coverage-boundaries': '测试与边界',
  interaction: '交互流程',
  data: '数据与状态',
  host: '宿主机与恢复',
  boundary: '安全与边界',
  verification: '测试与验收',
};

export function formatHumanAuditDimension(slug?: string | null): string {
  const key = (slug ?? '').trim();
  if (!key) return '常规巡检';
  return AUDIT_DIMENSION_HUMAN_LABELS[key] ?? key;
}

export function formatHumanStageVerdict(
  verdict?: string | null,
  status?: string | null,
): string {
  const raw = (verdict ?? '').trim();
  if (raw) {
    const upper = raw.toUpperCase();
    if (upper === 'PASS' || upper === 'PASSED') return '已通过';
    if (upper === 'HEALTHY_NOOP') return '健康免修';
    if (upper === 'NEEDS_OPTIMIZATION') return '发现待修项';
    if (upper === 'NO_CHANGES') return '无需改动';
    if (upper === 'INFRA_ERROR') return '验证环境异常';
    if (upper === 'REWORK' || upper === 'REWORK_LIMIT') return '打回返工';
    if (upper === 'TIMEOUT') return '执行超时';
    if (upper === 'BLOCKED') return '执行遇阻';
    const touchedMatch = /^TOUCHED_(\d+)_FILES$/i.exec(raw);
    if (touchedMatch) return `改动 ${touchedMatch[1]} 文件`;
    const megaMatch = /^([a-z_]+):MEGA_(\d+)$/i.exec(raw);
    if (megaMatch) return `并行切分 ${megaMatch[2]} 片`;
    if (raw === 'ui_ux') return '界面与交互';
    if (raw === 'bug_boundary') return '缺陷与边界';
    if (raw === 'arch_consolidation') return '架构收敛';
    if (raw === 'test_gap') return '测试补齐';
    if (!/^[A-Z0-9_:]{4,}$/.test(raw)) return raw;
  }
  switch (status) {
    case 'passed':
      return '已通过';
    case 'running':
      return '执行中';
    case 'rework':
      return '待返工';
    case 'failed':
      return '未通过';
    case 'skipped':
      return '已跳过';
    default:
      return '待执行';
  }
}

export function formatCompactStageSummary(rawSummary?: string | null): {
  headline: string;
  diagnostic: string | null;
} {
  const text = (rawSummary ?? '').trim();
  if (!text) return { headline: '', diagnostic: null };
  const hasMachineNoise =
    /command_error:|\ballowedFiles\b|cc-ckpt-\d+|\b(?:NEEDS_OPTIMIZATION|INFRA_ERROR|HEALTHY_NOOP|REWORK_LIMIT|NO_CHANGES)\b|\bTOUCHED_\d+_FILES\b/i.test(
      text,
    );
  if (!hasMachineNoise && text.length <= 96) {
    return { headline: text, diagnostic: null };
  }
  const cleaned = text
    .replace(/\s*[（(][^）)]*command_error:[\s\S]*?[）)]/gi, '')
    .replace(/command_error:[^\n，,；;）)]+/gi, '验证命令执行异常')
    .replace(/\ballowedFiles\b/g, '方案白名单')
    .replace(/cc-ckpt-\d+(?:\/\S+)?/g, '临时检查点文件')
    .replace(/\s*[，,]?\s*已零丢弃保留[^。；\n]*/g, '（已保留工作区待复验）')
    .replace(/\s+/g, ' ')
    .trim();
  const headline =
    cleaned.length > 64 ? `${cleaned.slice(0, 63).trim()}…` : cleaned || '阶段执行异常，展开查看诊断明细';
  return {
    headline,
    diagnostic: text,
  };
}

function stripBalancedCommandError(input: string): string {
  return input
    .replace(/\s*[（(][^）)]*command_error:[\s\S]*?[）)]/gi, '')
    .replace(/command_error:\S+/gi, '验证命令异常')
    .replace(/\ballowedFiles\b/g, '白名单')
    .replace(/cc-ckpt-\d+(?:\/\S+)?/g, '检查点文件');
}

function summarizeMachineBlockerReason(rawReason: string): string {
  const text = rawReason.trim();
  if (/command_error:|基础设施异常/i.test(text)) return '基础设施异常待检视';
  if (/allowedFiles|白名单/i.test(text)) return '存在白名单越界改动';
  if (/超时|timed?\s*out/i.test(text)) return '执行超时待检视';
  if (/返工上限|REWORK_LIMIT/i.test(text)) return '达返工上限待收口';
  const stripped = stripBalancedCommandError(text)
    .replace(/[（(][^）)]*已零丢弃[^）)]*[）)]/g, '')
    .replace(/^[①②③④⑤⑥]\s*/, '')
    .split(/[：:；;，,]/)[0]
    ?.trim();
  if (!stripped) return '遇阻待人工检视';
  return stripped.length > 18 ? `${stripped.slice(0, 17)}…` : stripped;
}

/**
 * Splits verbose or machine-diagnostic optimization run summaries into a concise
 * human-readable headline (`<= 45` chars) plus full expandable diagnostic detail.
 */
export function formatCompactRunHeadline(run: ProjectOptimizationRunItem): {
  headline: string;
  detail: string | null;
} {
  const aiText = deriveRunAiSummaryFallback(run);
  const rawSummary = (run.summary || '').trim();
  const primaryRaw = (aiText || rawSummary).trim();
  if (!primaryRaw) {
    return { headline: '待确认优化提案', detail: null };
  }

  // Pattern 0: Broad discovery verbose git-SHA preamble ("在 `ee4c4c3` 的干净工作区完成只读扫描，核实 9 条待优化项。...")
  const broadMatch =
    /^在\s*[`'"]?[0-9a-f]{6,12}[`'"]?\s*的干净工作区完成只读扫描[，,]\s*([^。；\n]+)(?:[。；\n]\s*(.+))?$/i.exec(
      primaryRaw,
    );
  if (broadMatch) {
    const core = broadMatch[1]!.trim();
    return {
      headline: `完成全仓只读扫描 · ${core}`,
      detail: primaryRaw,
    };
  }

  // Pattern 1: Mega-Batch partial-hold boilerplate
  const megaHoldMatch =
    /^已完成\s*(\d+\/\d+)\s*个大合并并行修复分片（共\s*(\d+)\s*项[，,]\s*\d+\s*个?文件）[，,]\s*但在阶段\s*([a-z_]+)\s*遇阻[\s\S]*?[：:]\s*(.+)$/i.exec(
      primaryRaw,
    );
  if (megaHoldMatch) {
    const [, shardRatio, findingCount, roleKey, reasonTail] = megaHoldMatch;
    const roleLabel = STAGE_ROLE_HUMAN_LABELS[roleKey!.toLowerCase()] ?? roleKey;
    const shortReason = summarizeMachineBlockerReason(reasonTail || '');
    return {
      headline: `大合并修复 (${shardRatio} 分片 · ${findingCount} 项) · ${roleLabel}${shortReason}`,
      detail: rawSummary || primaryRaw,
    };
  }

  // Pattern 2: Multi-slice Epic partial-hold boilerplate
  const epicHoldMatch =
    /^已完成前\s*(\d+\/\d+)\s*个子功能切片验证[，,]\s*子切片\s*(S\d+)\s*在阶段\s*([a-z_]+)\s*遇阻[\s\S]*?[：:]\s*(.+)$/i.exec(
      primaryRaw,
    );
  if (epicHoldMatch) {
    const [, sliceRatio, sliceId, roleKey, reasonTail] = epicHoldMatch;
    const roleLabel = STAGE_ROLE_HUMAN_LABELS[roleKey!.toLowerCase()] ?? roleKey;
    const shortReason = summarizeMachineBlockerReason(reasonTail || '');
    return {
      headline: `子功能纵深修复 (${sliceRatio} 片) · ${sliceId} ${roleLabel}${shortReason}`,
      detail: rawSummary || primaryRaw,
    };
  }

  // Pattern 3: Raw CLI / path / internal field leakage or overly verbose diagnostic string
  const hasMachineNoise =
    /command_error:|allowedFiles|cc-ckpt-|已零丢弃保留|\.\.\/|\.\/internal\/|\/tmp\//i.test(
      primaryRaw,
    );
  if (hasMachineNoise || primaryRaw.length > 64) {
    const cleaned = stripBalancedCommandError(primaryRaw)
      .replace(/[（(]已零丢弃保留[^）)]*[）)]/g, '')
      .replace(/[，,]?\s*已零丢弃保留[^，。；:\n]*/g, '')
      .trim();
    const firstClause = cleaned.split(/[：:。]/)[0]?.trim() || cleaned;
    const headline =
      firstClause.length > 48 ? `${firstClause.slice(0, 47).trim()}…` : firstClause;
    return {
      headline,
      detail: rawSummary || primaryRaw,
    };
  }

  const hasExtraRaw =
    Boolean(rawSummary) &&
    rawSummary !== primaryRaw &&
    !rawSummary.includes(primaryRaw.slice(0, 20));
  return {
    headline: primaryRaw,
    detail: hasExtraRaw ? rawSummary : null,
  };
}

export function deriveRunEpicSliceReceipts(
  run: ProjectOptimizationRunItem | null | undefined,
): EpicSliceExecutionReceiptItem[] {
  if (!run) return [];
  if (Array.isArray(run.epicSliceReceipts) && run.epicSliceReceipts.length >= 2) {
    return run.epicSliceReceipts;
  }
  const fromGate = run.gateReport?.epicSliceReceipts;
  if (Array.isArray(fromGate) && fromGate.length >= 2) {
    return fromGate as EpicSliceExecutionReceiptItem[];
  }
  return [];
}

export function doesDiffFileMatchEpicSlice(
  filePath: string,
  slice: EpicSliceExecutionReceiptItem,
): boolean {
  const norm = filePath.replace(/\\/g, '/').replace(/^\.\//, '').trim().toLowerCase();
  if (!norm) return false;
  const candidates =
    slice.touchedFiles && slice.touchedFiles.length > 0
      ? slice.touchedFiles
      : slice.allowedFiles ?? [];
  for (const raw of candidates) {
    const c = raw.replace(/\\/g, '/').replace(/^\.\//, '').trim().toLowerCase();
    if (!c) continue;
    if (c.endsWith('/')) {
      if (norm.startsWith(c)) return true;
    } else if (norm === c || norm.startsWith(`${c}/`)) {
      return true;
    }
    const baseNoExt = c.replace(/\.[a-z0-9]+$/i, '');
    if (baseNoExt.length >= 4 && norm.startsWith(`${baseNoExt}.test.`)) {
      return true;
    }
  }
  return false;
}

export function formatDateTimeSafe(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatCronHumanHint(cronExpr?: string | null): string {
  const c = (cronExpr ?? '').trim();
  if (!c) return '';
  if (c === '0 */6 * * *') return '每 6 小时整点';
  if (c === '0 */4 * * *') return '每 4 小时整点';
  if (c === '0 */12 * * *') return '每 12 小时整点';
  if (c === '0 9 * * *') return '每天 09:00';
  const everyH = /^0 \*\/(\d+) \* \* \*$/.exec(c);
  if (everyH) return `每 ${everyH[1]} 小时整点`;
  const everyM = /^\*\/(\d+) \* \* \* \*$/.exec(c);
  if (everyM) return `每 ${everyM[1]} 分钟`;
  return c;
}

export function scrollSecondaryModalBodyToTop(el?: HTMLElement | null) {
  if (typeof document === 'undefined') return;
  const scrollHost =
    el?.closest<HTMLElement>('.v3-secondary-modal-body') ??
    document.querySelector<HTMLElement>('.v3-secondary-modal-body');
  if (scrollHost) {
    scrollHost.scrollTop = 0;
  }
}
