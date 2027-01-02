/**
 * Human-readable diagnostic sanitizer for Usage Analytics (`UsageAnalyticsPage`).
 * Enforces Design Language v0.5 H13 & H19: prevents raw CLI command errors, uppercase
 * internal verdict enums, or snapshot path tokens from leaking onto visible list rows,
 * while preserving verbatim payloads for on-demand `<details>` inspection.
 */

const MACHINE_DIAGNOSTIC_TOKEN_RE =
  /(command_error:|NEEDS_OPTIMIZATION|HEALTHY_NOOP|INFRA_ERROR|REWORK_LIMIT|TOUCHED_\d+_FILES|bug_boundary:|allowedFiles|cc-ckpt-)/;

export interface SanitizedUsageText {
  /** Concise human-readable text safe for direct display in list rows (<= 45 chars when sanitized) */
  headline: string;
  /** Verbatim raw payload when sanitization occurred, folded into on-demand `<details>` */
  rawDetail: string | null;
}

export function summarizeUsageDiagnosticText(
  raw: string | null | undefined,
  fallbackLabel: string,
): SanitizedUsageText {
  const clean = (raw ?? '').trim();
  if (!clean) return { headline: '', rawDetail: null };

  if (MACHINE_DIAGNOSTIC_TOKEN_RE.test(clean)) {
    let reason = '含异常诊断记录';
    if (clean.includes('allowedFiles')) {
      reason = '触发范围门禁异常';
    } else if (clean.includes('command_error:')) {
      reason = '验证命令执行异常';
    } else if (clean.includes('INFRA_ERROR')) {
      reason = '验证环境执行异常';
    } else if (clean.includes('REWORK_LIMIT')) {
      reason = '达到返工次数上限';
    } else if (clean.includes('NEEDS_OPTIMIZATION')) {
      reason = '存在待优化项';
    } else if (clean.includes('HEALTHY_NOOP')) {
      reason = '巡检通过无新增改动';
    }
    return {
      headline: `${fallbackLabel}（${reason}，已保留详情）`,
      rawDetail: clean,
    };
  }

  return { headline: clean, rawDetail: null };
}
