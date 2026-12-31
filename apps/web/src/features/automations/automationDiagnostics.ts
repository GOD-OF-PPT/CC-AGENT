import type { AutomationItem } from '../../lib/api';

const MACHINE_DIAGNOSTIC_RE =
  /command_error:|\b(?:NEEDS_OPTIMIZATION|INFRA_ERROR|HEALTHY_NOOP|REWORK_LIMIT|NO_CHANGES)\b|\bTOUCHED_\d+_FILES\b|\b[a-z_]+:MEGA_\d+\b|\ballowedFiles\b|cc-ckpt-\d+/;

export function hasRawMachineDiagnostic(text: string | null | undefined): boolean {
  return MACHINE_DIAGNOSTIC_RE.test((text ?? '').trim());
}

/**
 * Translates raw CLI errors, uppercase backend verdict enums, and overly long telemetry notes
 * into a concise (<= 45 chars) natural-language headline (Design Language v0.5 H13/H19),
 * preserving the verbatim text in `rawDiagnostic` for on-demand `<details>` inspection.
 */
export function humanizeAutomationDiagnostic(
  raw: string | null | undefined,
  fallbackHeadline: string,
): { headline: string; rawDiagnostic: string | null } {
  const text = (raw ?? '').trim();
  if (!text) {
    return { headline: fallbackHeadline, rawDiagnostic: null };
  }
  if (MACHINE_DIAGNOSTIC_RE.test(text)) {
    let headline = '执行受阻，请展开诊断详情排查后重试';
    if (text.includes('allowedFiles')) {
      headline = '沙箱改动超出白名单范围，已保留工作树待复验';
    } else if (text.includes('command_error:')) {
      headline = '验证命令执行失败，已保留现场诊断日志';
    } else if (text.includes('INFRA_ERROR')) {
      headline = '运行环境异常中断，已触发回退待重试';
    } else if (text.includes('NEEDS_OPTIMIZATION')) {
      headline = '发现待优化项，已转入问题池待修复';
    } else if (text.includes('TOUCHED_')) {
      headline = '改动文件较多，已进入预览确认流程';
    } else if (text.includes('MEGA_')) {
      headline = '批量修复分片遇阻，已记录边界诊断';
    } else if (text.includes('REWORK_LIMIT')) {
      headline = '返工次数达到上限，已暂存现场待人工复核';
    } else if (text.includes('HEALTHY_NOOP') || text.includes('NO_CHANGES')) {
      headline = '巡检结果健康，本轮无需改动';
    }
    return { headline, rawDiagnostic: text };
  }
  if (text.length > 44) {
    return { headline: `${text.slice(0, 42)}…`, rawDiagnostic: text };
  }
  return { headline: text, rawDiagnostic: null };
}

export function formatAutomationModeLabel(mode: AutomationItem['mode']): string {
  switch (mode) {
    case 'backlog_drain':
      return '定时清池';
    case 'watchdog_task':
      return '防停守护';
    case 'wake_task':
      return '定时唤醒';
    case 'workflow':
      return '工作流';
    default:
      return '新建任务';
  }
}

export function getAutomationRunTone(
  status: string,
): 'green' | 'amber' | 'blue' | 'red' | 'default' {
  if (
    status === 'dispatched' ||
    status === 'revived' ||
    status === 'woken' ||
    status === 'healthy_running' ||
    status === 'completed_target'
  ) {
    return 'green';
  }
  if (
    status === 'queued_offline' ||
    status === 'skipped_offline' ||
    status === 'skipped_waiting_human' ||
    status === 'skipped_backoff'
  ) {
    return 'amber';
  }
  if (status === 'skipped_busy' || status === 'healthy_waiting_subtasks') {
    return 'blue';
  }
  if (status === 'failed' || status === 'error') {
    return 'red';
  }
  return 'default';
}

export function getAutomationRunDotTone(
  status: string,
): 'ok' | 'ask' | 'alert' | 'live' | 'soft' {
  const badgeTone = getAutomationRunTone(status);
  if (badgeTone === 'red') return 'alert';
  if (badgeTone === 'amber') return 'ask';
  if (badgeTone === 'blue') return 'live';
  if (badgeTone === 'green') return 'ok';
  return 'soft';
}
