import type { WorkflowRunItem } from '../../lib/api';

export const WORKFLOW_RUN_PAGE_SIZE = 20;

export const WORKFLOW_REVIEW_REASONS: Record<string, string> = {
  INVALID_VERDICT: '缺少明确裁决',
  NEEDS_CHANGES: '需要修改',
  MAX_LOOPS_REACHED: '达到循环上限',
  SAFETY_LIMIT: '达到自动执行保护上限',
};

const WORKFLOW_STEP_VERDICT_LABELS: Record<string, string> = {
  PASS: '通过',
  MANUAL_PASS: '人工放行',
  EMPTY_OUTPUT: '无有效输出',
  ARTIFACT_WRITE_FAILED: '产物写入失败',
  QUOTA_EXHAUSTED: '额度耗尽已暂停',
  INTERRUPTED: '中断待恢复',
  SWITCH_FAILED: '切换失败',
  START_FAILED: '启动失败',
  NEEDS_OPTIMIZATION: '待优化',
  INFRA_ERROR: '环境异常',
  HEALTHY_NOOP: '无需改动',
  REWORK_LIMIT: '达返工上限',
  NO_CHANGES: '无改动',
  ...WORKFLOW_REVIEW_REASONS,
};

const MACHINE_DIAGNOSTIC_RE =
  /command_error:|\b(?:NEEDS_OPTIMIZATION|INFRA_ERROR|HEALTHY_NOOP|REWORK_LIMIT|NO_CHANGES)\b|\bTOUCHED_\d+_FILES\b|\b[a-z_]+:MEGA_\d+\b|\ballowedFiles\b|cc-ckpt-\d+/i;

export interface TranslatedStepVerdict {
  label: string;
  tone: 'pass' | 'warn' | 'err';
  isRawFallback: boolean;
}

export function translateWorkflowStepVerdict(
  verdict?: string | null,
): TranslatedStepVerdict | null {
  if (!verdict) return null;
  const known = WORKFLOW_STEP_VERDICT_LABELS[verdict];
  let label = known;
  let isRawFallback = false;
  if (!label) {
    if (/^TOUCHED_\d+_FILES$/i.test(verdict)) {
      label = '改动文件过多';
      isRawFallback = true;
    } else if (/MEGA_\d+/i.test(verdict)) {
      label = '边界异常';
      isRawFallback = true;
    } else if (/^[A-Z0-9_:-]+$/.test(verdict)) {
      label = '待确认异常';
      isRawFallback = true;
    } else {
      label = verdict;
    }
  }
  const tone: 'pass' | 'warn' | 'err' =
    verdict === 'PASS' || verdict === 'MANUAL_PASS' || verdict === 'HEALTHY_NOOP'
      ? 'pass'
      : verdict === 'INFRA_ERROR' ||
          verdict === 'ARTIFACT_WRITE_FAILED' ||
          verdict === 'START_FAILED'
        ? 'err'
        : 'warn';
  return { label, tone, isRawFallback };
}

export interface SanitizedRunHeadline {
  headline: string;
  hasRawDiagnostic: boolean;
  diagnosticSummary: string | null;
  rawText: string;
}

export function sanitizeWorkflowRunHeadline(
  rawTitle: string | null | undefined,
  workflowName: string,
): SanitizedRunHeadline {
  const raw = (rawTitle || workflowName).trim();
  if (!MACHINE_DIAGNOSTIC_RE.test(raw)) {
    return {
      headline: raw,
      hasRawDiagnostic: false,
      diagnosticSummary: null,
      rawText: raw,
    };
  }
  const prefixToken = raw.split('·')[0]?.trim() ?? '';
  const translated = translateWorkflowStepVerdict(prefixToken)?.label;
  let summary = '执行过程中触发环境或校验异常，原始诊断已收折';
  if (/allowedFiles|cc-ckpt-/i.test(raw)) {
    summary = '存在白名单外改动或验证器环境异常（工作树已保留待复验）';
  } else if (/command_error:/i.test(raw)) {
    summary = '测试或验证命令执行失败，原始输出已收折';
  }
  const headline = translated
    ? `${workflowName}（${translated}）`
    : `${workflowName} · 诊断待复核`;
  return {
    headline,
    hasRawDiagnostic: true,
    diagnosticSummary: summary,
    rawText: raw,
  };
}

export type WorkflowRunStatusBucket =
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export function workflowRunStatusBucket(status: string): WorkflowRunStatusBucket {
  if (status === 'running' || status === 'queued') return 'running';
  if (status === 'paused') return 'paused';
  if (status === 'completed') return 'completed';
  if (status === 'failed') return 'failed';
  return 'cancelled';
}

export function workflowRunShortStatusLabel(status: string): string {
  if (status === 'paused') return '待处理';
  if (status === 'running') return '运行中';
  if (status === 'queued') return '排队中';
  if (status === 'completed') return '完成';
  if (status === 'failed') return '失败';
  if (status === 'cancelled') return '终止';
  return status;
}

export function sortWorkflowRunsForDisplay(runs: WorkflowRunItem[]): WorkflowRunItem[] {
  return [...runs].sort((a, b) => {
    const rank = (s: string) =>
      s === 'paused' ? 0 : s === 'running' || s === 'queued' ? 1 : 2;
    const diff = rank(a.status) - rank(b.status);
    if (diff !== 0) return diff;
    return (b.startedAt || '').localeCompare(a.startedAt || '');
  });
}

export function shortenWorkflowModelLabel(model: string): string {
  if (model.length <= 28) return model;
  return `${model.slice(0, 24)}…`;
}

export function workflowArtifactBasename(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}
