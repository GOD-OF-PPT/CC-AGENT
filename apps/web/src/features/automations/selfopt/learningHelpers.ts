import type { LearningItem } from '../../../lib/api';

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
