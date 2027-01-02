/**
 * Translates raw machine/CLI diagnostic payloads in quota provider notes into
 * human-readable summaries (<= 45 chars, H13/H19) while preserving the verbatim
 * payload for on-demand inspection inside `<details data-visual-diagnostic="1">`.
 */

const MACHINE_TOKEN_RE =
  /command_error:|\b(?:NEEDS_OPTIMIZATION|INFRA_ERROR|HEALTHY_NOOP|REWORK_LIMIT|NO_CHANGES)\b|\bTOUCHED_\d+_FILES\b|\b[a-z_]+:MEGA_\d+\b|\ballowedFiles\b|cc-ckpt-\d+/;

export interface QuotaProviderNoteSummary {
  headline: string;
  rawDiagnostic: string | null;
  isDiagnostic: boolean;
}

export function summarizeQuotaProviderNote(
  raw: string | null | undefined,
): QuotaProviderNoteSummary | null {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (MACHINE_TOKEN_RE.test(trimmed)) {
    return {
      headline: '通道探活存在诊断异常（已保留真实额度）',
      rawDiagnostic: trimmed,
      isDiagnostic: true,
    };
  }
  if (trimmed.length > 44) {
    return {
      headline: `${trimmed.slice(0, 42)}…`,
      rawDiagnostic: trimmed,
      isDiagnostic: false,
    };
  }
  return {
    headline: trimmed,
    rawDiagnostic: null,
    isDiagnostic: false,
  };
}
