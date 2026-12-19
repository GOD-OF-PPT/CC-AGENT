import type { HarnessKind } from '@cc-agent/protocol';
import type { ComposerChipItem } from '../../../lib/api';

/**
 * Mirrors Cloud's `formatPromptWithChips` (`apps/cloud/src/sessions/service.ts`)
 * so `external` and `new` composer modes format skills, replies, review comments,
 * folders, files, threads, and quotes identically to `task` mode.
 */
export function formatPromptWithChips(
  prompt: string,
  chips?: ComposerChipItem[],
  harness?: HarnessKind,
): string {
  const cleanPrompt = prompt.trim();
  if (!Array.isArray(chips) || chips.length === 0) return cleanPrompt;

  const skillTokens: string[] = [];
  const contextLines: string[] = [];
  for (const ch of chips) {
    if (!ch || !ch.label) continue;
    if (ch.kind === 'skill') {
      const rawName = (ch.value || ch.label).trim().replace(/^[/\$]+/, '');
      if (rawName) {
        skillTokens.push(harness === 'codex' ? `$${rawName}` : `/${rawName}`);
      }
    } else if (ch.kind === 'file') {
      const target = ch.value || ch.label.replace(/^@/, '');
      contextLines.push(`- 引用文件: \`${target}\``);
    } else if (ch.kind === 'folder') {
      const target = ch.value || ch.label.replace(/^@/, '');
      contextLines.push(`- 引用目录: \`${target}\``);
    } else if (ch.kind === 'thread') {
      const tid = (ch.value || '').trim();
      if (ch.snippet === 'handoff:accept') {
        const targetDesc =
          !tid || tid === 'auto'
            ? '自动新建独立交叉模型验收会话'
            : `「${ch.label}」 (taskId: \`${tid}\`)`;
        contextLines.push(
          `- 完工移交验收目标: ${targetDesc}（本轮完成后将自动移交独立验收，通过即提交合并推送部署，最多 5 轮自动返工）`,
        );
      } else {
        const idSuffix = tid && tid !== ch.label ? ` (taskId: \`${tid}\`)` : '';
        contextLines.push(
          `- 关联会话: 「${ch.label}」${idSuffix}${ch.snippet ? ` — ${ch.snippet}` : ''}` +
            (tid
              ? '（可通过 cc_agent MCP 工具 read_task_context / send_session_message / request_task_acceptance 与该会话通信或移交验收）'
              : ''),
        );
      }
    } else if (ch.kind === 'reply') {
      const body = (ch.snippet || ch.value || ch.label).trim();
      contextLines.push(`> 回复此前消息：\n> ${body.replace(/\r?\n/g, '\n> ')}`);
    } else if (ch.kind === 'review_comment') {
      const body = (ch.value || ch.snippet || '').trim();
      if (body) {
        contextLines.push(`- 代码批注 ${ch.label}:\n  ${body.replace(/\r?\n/g, '\n  ')}`);
      } else {
        contextLines.push(`- 代码批注 ${ch.label}`);
      }
    } else if (ch.kind === 'quote' || ch.kind === 'cite') {
      const body = (ch.snippet || ch.value || ch.label).trim();
      contextLines.push(`> ${body.replace(/\r?\n/g, '\n> ')}`);
    } else {
      contextLines.push(`- 上下文: ${ch.label}`);
    }
  }

  const sections: string[] = [];
  if (skillTokens.length > 0) {
    sections.push(skillTokens.join(' '));
  }
  if (contextLines.length > 0) {
    sections.push(contextLines.join('\n'));
  }
  if (cleanPrompt) {
    sections.push(cleanPrompt);
  }
  if (sections.length === 0) return cleanPrompt;
  if (skillTokens.length > 0 && contextLines.length === 0 && cleanPrompt) {
    return `${skillTokens.join(' ')}\n${cleanPrompt}`.trim();
  }
  return sections.join('\n\n').trim();
}
