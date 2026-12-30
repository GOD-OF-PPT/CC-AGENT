import { createContext } from 'react';
import type { LearningItem, ProjectOptimizationRunItem } from '../../../lib/api';

const REVIEW_GATES = [
  { key: 'gate1Diff', label: 'Gate 1 敏感文件' },
  { key: 'gate2Invariants', label: 'Gate 2 不变量与测试保护' },
  { key: 'gate3Budget', label: 'Gate 3 改动规模预算' },
] as const;

export const OptimizationReviewDiffContext = createContext<{
  getBlock: (runId: string) => string | undefined;
  retry: (runId: string) => void;
} | null>(null);

export function getOptimizationReviewGates(run: ProjectOptimizationRunItem) {
  return REVIEW_GATES.map(({ key, label }) => {
    const raw = run.gateReport?.[key];
    const receipt = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
    const error = typeof receipt?.error === 'string' ? receipt.error : undefined;
    const result = receipt?.infraError === true || receipt?.missingWorktree === true || error
      ? 'error'
      : receipt?.passed === true
        ? 'passed'
        : receipt?.passed === false
          ? 'failed'
          : 'missing';
    return { key, label, result, error, receipt } as const;
  });
}

export function getOptimizationMergeBlock(
  gates: ReturnType<typeof getOptimizationReviewGates>,
  diffBlock?: string,
): string | undefined {
  const gate = gates.find(({ result }) => result === 'error') ??
    gates.find(({ result }) => result === 'missing');
  if (gate?.result === 'error') {
    return `${gate.label}验证异常${gate.error ? `（${gate.error}）` : ''}，等待服务端门禁回执。`;
  }
  return diffBlock ?? (gate ? `${gate.label}未执行或缺少回执，等待服务端门禁回执。` : undefined);
}

/**
 * Extracts a concise, human-scannable preview from a learning item's markdown body
 * (skipping YAML frontmatter and headings-only noise) so users immediately see what
 * rule/skill content will be written without clicking into every <details>.
 */
export function extractLearningPreview(contentMarkdown: string | null | undefined, maxLines = 3): {
  preview: string;
  truncated: boolean;
} {
  const raw = (contentMarkdown || '').replace(/\r\n/g, '\n').trim();
  if (!raw) return { preview: '', truncated: false };

  let body = raw;
  if (body.startsWith('---')) {
    const endIdx = body.indexOf('\n---', 3);
    if (endIdx !== -1) {
      body = body.slice(endIdx + 4).trim();
    }
  }

  const meaningfulLines = body
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line !== '```' && !line.startsWith('<!--'));

  if (meaningfulLines.length === 0) return { preview: '', truncated: false };

  const picked = meaningfulLines.slice(0, maxLines);
  const joined = picked.join('\n');
  const maxChars = 260;
  if (joined.length > maxChars) {
    return { preview: `${joined.slice(0, maxChars).trimEnd()}…`, truncated: true };
  }
  return {
    preview: joined,
    truncated: meaningfulLines.length > maxLines,
  };
}

export function formatLearningImpactText(item: LearningItem): {
  tierLabel: string;
  hasGate: boolean;
  impactNote: string;
} {
  const hasGate = Boolean(item.declarativeCheck && Object.keys(item.declarativeCheck).length > 0);
  const tierLabel =
    item.injectionTier === 'domain_triggered'
      ? '按需挂载'
      : item.injectionTier === 'on_demand_skill'
        ? '按需技能'
        : '首轮核心';

  const baseNote =
    item.injectionTier === 'domain_triggered'
      ? '命中相关目录/领域时自动加载'
      : item.injectionTier === 'on_demand_skill'
        ? '按需调用该专属技能'
        : item.scope === 'global'
          ? '新会话首轮自动注入全部项目'
          : '本项目新会话首轮自动注入';

  return {
    tierLabel,
    hasGate,
    impactNote: hasGate ? `${baseNote} · 生效后自动加入 Gate 2 静态门禁` : baseNote,
  };
}
