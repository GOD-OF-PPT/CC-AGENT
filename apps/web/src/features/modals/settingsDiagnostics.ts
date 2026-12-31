/**
 * Shared human-readable diagnostic & URL formatting helpers for Settings Center (H13 / H19).
 * Translates raw CLI / infrastructure error tokens into calm <= 45-char Chinese headlines
 * while preserving the exact raw payload for on-demand diagnostic disclosure.
 */

const RAW_MACHINE_TOKEN_RE =
  /command_error:|\b(?:NEEDS_OPTIMIZATION|INFRA_ERROR|HEALTHY_NOOP|REWORK_LIMIT|NO_CHANGES)\b|\bTOUCHED_\d+_FILES\b|\b[a-z_]+:MEGA_\d+\b|\ballowedFiles\b|cc-ckpt-\d+/;

export interface HumanDiagnosticSummary {
  headline: string;
  raw: string | null;
  hasRawPayload: boolean;
}

export function summarizeSettingsDiagnostic(raw?: string | null): HumanDiagnosticSummary {
  if (!raw || !raw.trim()) {
    return { headline: '状态异常，请展开查看诊断', raw: null, hasRawPayload: false };
  }
  const clean = raw.trim();
  if (/ECONNREFUSED|127\.0\.0\.1|localhost/i.test(clean)) {
    return {
      headline: '本地网关连接被拒绝，请确认服务已启动',
      raw: clean,
      hasRawPayload: true,
    };
  }
  if (/timeout|timed out|ETIMEDOUT/i.test(clean)) {
    return {
      headline: '探测请求超时，请检查网络或宿主机连通性',
      raw: clean,
      hasRawPayload: true,
    };
  }
  if (/401|403|unauthorized|forbidden|invalid.*key/i.test(clean)) {
    return {
      headline: '鉴权未通过，请核对 API Key 或自定义请求头',
      raw: clean,
      hasRawPayload: true,
    };
  }
  if (/502|503|504|bad gateway|cloudflare/i.test(clean)) {
    return {
      headline: '上游网关返回 5xx 异常，请稍后重试或切换节点',
      raw: clean,
      hasRawPayload: true,
    };
  }
  if (RAW_MACHINE_TOKEN_RE.test(clean)) {
    return {
      headline: '探测命令执行异常或节点超时，已保留原始诊断',
      raw: clean,
      hasRawPayload: true,
    };
  }
  if (clean.length > 42) {
    return {
      headline: `${clean.slice(0, 40)}…`,
      raw: clean,
      hasRawPayload: true,
    };
  }
  return { headline: clean, raw: clean, hasRawPayload: false };
}

export function formatCompactEndpoint(rawUrl: string, maxLen = 34): string {
  try {
    const parsed = new URL(rawUrl);
    const shortPath = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname.slice(0, 12) : '';
    const combined = `${parsed.host}${shortPath}`;
    return combined.length > maxLen ? `${combined.slice(0, maxLen - 1)}…` : combined;
  } catch {
    return rawUrl.length > maxLen ? `${rawUrl.slice(0, maxLen - 1)}…` : rawUrl;
  }
}

export const SETTINGS_HARNESS_LABELS: Record<string, string> = {
  codex: 'Codex',
  claude: 'Claude',
  droid: 'Droid',
  antigravity: 'Antigravity',
  dsh: 'DSH',
};
