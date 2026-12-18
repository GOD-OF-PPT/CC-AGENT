import type { ChannelModelDef } from '../db/schema.js';
import { assertSafePublicEndpoint } from '../lib/ssrf.js';

export const DEFAULT_FACTORY_API_BASE_URL = 'https://api.factory.ai';

const DROID_CORE_MODEL_RE =
  /^(?:deepseek-|qwen|kimi-|glm-|minimax-|nemotron-|inkling)/i;

export function isDroidCoreModel(modelId?: string | null): boolean {
  const raw = (modelId ?? '').trim().toLowerCase();
  if (!raw) return false;
  const stripped = raw
    .replace(/^custom:/, '')
    .replace(/^factory\//, '')
    .replace(/^cc-channel\//, '');
  const short = stripped.includes('/')
    ? stripped.slice(stripped.lastIndexOf('/') + 1)
    : stripped;
  return DROID_CORE_MODEL_RE.test(short);
}

export const FALLBACK_FACTORY_DROID_MODELS: ReadonlyArray<ChannelModelDef> = [
  {
    id: 'claude-opus-5-5',
    displayName: 'Opus 5.5',
    efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
    supportsImageInput: true,
    isDefault: true,
  },
  {
    id: 'claude-sonnet-5-5',
    displayName: 'Sonnet 5.5',
    efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
    supportsImageInput: true,
  },
  {
    id: 'claude-fable-5.2',
    displayName: 'Fable 5.2',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
    supportsImageInput: true,
  },
  {
    id: 'gpt-6.2-sol',
    displayName: 'GPT-6.2 Sol',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'xhigh',
    supportsImageInput: true,
  },
  {
    id: 'gpt-6.2-astra',
    displayName: 'GPT-6.2 Astra',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
    supportsImageInput: true,
  },
  {
    id: 'gpt-6.1-sol',
    displayName: 'GPT-6.1 Sol',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
    supportsImageInput: true,
  },
  {
    id: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon',
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'high',
    supportsImageInput: true,
  },
  {
    id: 'deepseek-v4.1-flash-1017',
    displayName: 'DeepSeek V4.1 Flash 1017 (Droid Core)',
    efforts: ['off', 'low', 'medium', 'high'],
    defaultEffort: 'high',
    supportsImageInput: false,
  },
  {
    id: 'qwen3.8-max',
    displayName: 'Qwen 3.8 Max (Droid Core)',
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'high',
    supportsImageInput: false,
  },
  {
    id: 'kimi-k3',
    displayName: 'Kimi K3 (Droid Core)',
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'high',
    supportsImageInput: false,
  },
  {
    id: 'glm-5.3',
    displayName: 'GLM-5.3 (Droid Core)',
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'high',
    supportsImageInput: false,
  },
  {
    id: 'minimax-m3.1-flash',
    displayName: 'MiniMax M3.1 Flash (Droid Core)',
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'high',
    supportsImageInput: false,
  },
];

export interface FactoryPoolQuotaSnapshot {
  fiveHourUsedPct: number | null;
  fiveHourResetAt: string | null;
  weeklyUsedPct: number | null;
  weeklyResetAt: string | null;
  monthlyUsedPct: number | null;
  monthlyResetAt: string | null;
  effectiveUsedPct: number;
  effectiveRemainingPct: number;
  exhausted: boolean;
  warning: boolean;
  primaryResetAt: string | null;
}

export interface FactoryDualPoolSummary {
  standard: FactoryPoolQuotaSnapshot;
  core: FactoryPoolQuotaSnapshot;
  overagePreference?: string | null;
  extraUsageBalanceCents?: number | null;
  extraUsageAllowed?: boolean | null;
  accountEmail?: string | null;
  orgName?: string | null;
  sampledAt: string;
}

export function normalizeFactoryApiBaseUrl(baseUrl?: string | null): string {
  let cleaned = (baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!cleaned) return DEFAULT_FACTORY_API_BASE_URL;
  if (cleaned.toLowerCase().endsWith('/v1')) {
    cleaned = cleaned.slice(0, -3).replace(/\/+$/, '');
  }
  return cleaned || DEFAULT_FACTORY_API_BASE_URL;
}

interface RawBucket {
  usedPercent?: unknown;
  windowEnd?: unknown;
}

function evalBucket(
  raw: unknown,
  nowMs: number,
): { usedPct: number | null; resetAt: string | null; active: boolean } {
  if (!raw || typeof raw !== 'object') {
    return { usedPct: null, resetAt: null, active: false };
  }
  const obj = raw as RawBucket;
  const usedRaw = typeof obj.usedPercent === 'number' && Number.isFinite(obj.usedPercent)
    ? obj.usedPercent
    : null;
  if (usedRaw === null) {
    return { usedPct: null, resetAt: null, active: false };
  }
  const endStr =
    typeof obj.windowEnd === 'string' && obj.windowEnd.trim() ? obj.windowEnd.trim() : null;
  if (endStr) {
    const endMs = Date.parse(endStr);
    if (Number.isFinite(endMs) && endMs <= nowMs) {
      // Window expired / not started yet -> 0% used (100% left, matching Droid CLI TokenLimitService)
      return { usedPct: 0, resetAt: null, active: false };
    }
  }
  const clamped = Math.min(100, Math.max(0, usedRaw));
  return { usedPct: clamped, resetAt: endStr, active: true };
}

function parsePool(rawPool: unknown, nowMs: number): FactoryPoolQuotaSnapshot {
  const poolObj =
    rawPool && typeof rawPool === 'object' ? (rawPool as Record<string, unknown>) : {};
  const fh = evalBucket(poolObj.fiveHour, nowMs);
  const wk = evalBucket(poolObj.weekly, nowMs);
  const mo = evalBucket(poolObj.monthly, nowMs);

  const candidates = [fh.usedPct ?? 0, wk.usedPct ?? 0, mo.usedPct ?? 0];
  const effectiveUsedPct = Math.round(Math.max(...candidates) * 10) / 10;
  const effectiveRemainingPct = Math.max(0, Math.min(100, Math.round(100 - effectiveUsedPct)));
  const exhausted = effectiveUsedPct >= 100;
  const warning = !exhausted && effectiveUsedPct >= 80;

  let primaryResetAt: string | null = null;
  if (exhausted) {
    // Pick the longest reset among exhausted buckets (monthly > weekly > 5h)
    if ((mo.usedPct ?? 0) >= 100 && mo.resetAt) primaryResetAt = mo.resetAt;
    else if ((wk.usedPct ?? 0) >= 100 && wk.resetAt) primaryResetAt = wk.resetAt;
    else if ((fh.usedPct ?? 0) >= 100 && fh.resetAt) primaryResetAt = fh.resetAt;
  } else {
    primaryResetAt = fh.resetAt ?? wk.resetAt ?? mo.resetAt ?? null;
  }

  return {
    fiveHourUsedPct: fh.usedPct !== null ? Math.round(fh.usedPct * 10) / 10 : null,
    fiveHourResetAt: fh.resetAt,
    weeklyUsedPct: wk.usedPct !== null ? Math.round(wk.usedPct * 10) / 10 : null,
    weeklyResetAt: wk.resetAt,
    monthlyUsedPct: mo.usedPct !== null ? Math.round(mo.usedPct * 10) / 10 : null,
    monthlyResetAt: mo.resetAt,
    effectiveUsedPct,
    effectiveRemainingPct,
    exhausted,
    warning,
    primaryResetAt,
  };
}

export function parseFactoryBillingLimitsPayload(
  raw: unknown,
  nowMs = Date.now(),
  whoami?: { email?: string | null; orgName?: string | null },
): FactoryDualPoolSummary {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const limitsObj =
    obj.limits && typeof obj.limits === 'object'
      ? (obj.limits as Record<string, unknown>)
      : {};
  const standard = parsePool(limitsObj.standard, nowMs);
  const core = parsePool(limitsObj.core, nowMs);
  const overagePreference =
    typeof obj.overagePreference === 'string' && obj.overagePreference.trim()
      ? obj.overagePreference.trim()
      : null;
  const extraUsageBalanceCents =
    typeof obj.extraUsageBalanceCents === 'number' && Number.isFinite(obj.extraUsageBalanceCents)
      ? obj.extraUsageBalanceCents
      : null;
  const extraUsageAllowed =
    typeof obj.extraUsageAllowed === 'boolean' ? obj.extraUsageAllowed : null;

  return {
    standard,
    core,
    ...(overagePreference ? { overagePreference } : {}),
    ...(extraUsageBalanceCents !== null ? { extraUsageBalanceCents } : {}),
    ...(extraUsageAllowed !== null ? { extraUsageAllowed } : {}),
    ...(whoami?.email ? { accountEmail: whoami.email } : {}),
    ...(whoami?.orgName ? { orgName: whoami.orgName } : {}),
    sampledAt: new Date(nowMs).toISOString(),
  };
}

export function formatFactoryDualPoolPreview(summary: FactoryDualPoolSummary): string {
  const fmtPool = (name: string, pool: FactoryPoolQuotaSnapshot) => {
    const parts: string[] = [];
    if (pool.fiveHourUsedPct !== null) {
      parts.push(`5h 余 ${Math.max(0, Math.round(100 - pool.fiveHourUsedPct))}%`);
    }
    if (pool.weeklyUsedPct !== null) {
      parts.push(`周余 ${Math.max(0, Math.round(100 - pool.weeklyUsedPct))}%`);
    }
    if (pool.monthlyUsedPct !== null) {
      parts.push(`月余 ${Math.max(0, Math.round(100 - pool.monthlyUsedPct))}%`);
    }
    const detail = parts.length > 0 ? ` (${parts.join(' · ')})` : '';
    return pool.exhausted
      ? `${name} 已耗尽${detail}`
      : `${name} 剩余 ${pool.effectiveRemainingPct}%${detail}`;
  };
  const who = summary.accountEmail ? `[${summary.accountEmail}] ` : '';
  return `${who}${fmtPool('Standard', summary.standard)} | ${fmtPool('Droid Core', summary.core)}`;
}

export async function fetchFactoryBillingLimits(
  baseUrl: string,
  apiKey: string,
  nowMs = Date.now(),
): Promise<{
  ok: boolean;
  statusCode: number;
  normalizedBaseUrl: string;
  summary?: FactoryDualPoolSummary;
  error?: string;
}> {
  const trimmedKey = apiKey.trim();
  const normalizedBaseUrl = normalizeFactoryApiBaseUrl(baseUrl);
  if (!trimmedKey) {
    return {
      ok: false,
      statusCode: 0,
      normalizedBaseUrl,
      error: '请填写 Factory API Key (fk-...)',
    };
  }

  const limitsUrl = `${normalizedBaseUrl}/api/billing/limits`;
  const whoamiUrl = `${normalizedBaseUrl}/api/cli/whoami`;
  await assertSafePublicEndpoint(limitsUrl);

  const headers = {
    accept: 'application/json',
    authorization: `Bearer ${trimmedKey}`,
  };

  let limitsResp: Response;
  try {
    limitsResp = await fetch(limitsUrl, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    return {
      ok: false,
      statusCode: 0,
      normalizedBaseUrl,
      error: `连接 Factory API 失败：${(err as Error).message}`,
    };
  }

  const limitsText = await limitsResp.text();
  if (limitsResp.status === 401 || limitsResp.status === 403) {
    return {
      ok: false,
      statusCode: limitsResp.status,
      normalizedBaseUrl,
      error: `Factory 订阅密钥鉴权失败 (HTTP ${limitsResp.status})，请确认 fk-... 密钥未过期或被吊销`,
    };
  }
  if (!limitsResp.ok) {
    return {
      ok: false,
      statusCode: limitsResp.status,
      normalizedBaseUrl,
      error: `Factory 配额查询失败 (HTTP ${limitsResp.status}): ${limitsText.slice(0, 200)}`,
    };
  }

  let parsedLimits: unknown;
  try {
    parsedLimits = JSON.parse(limitsText);
  } catch {
    return {
      ok: false,
      statusCode: limitsResp.status,
      normalizedBaseUrl,
      error: 'Factory 配额响应不是合法 JSON',
    };
  }

  // Best-effort account identity enrichment (never blocks quota retrieval)
  let whoami: { email?: string | null; orgName?: string | null } | undefined;
  try {
    const whoResp = await fetch(whoamiUrl, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(4_000),
    });
    if (whoResp.ok) {
      const whoJson = (await whoResp.json()) as Record<string, unknown>;
      const userObj =
        whoJson.user && typeof whoJson.user === 'object'
          ? (whoJson.user as Record<string, unknown>)
          : whoJson;
      const orgObj =
        whoJson.org && typeof whoJson.org === 'object'
          ? (whoJson.org as Record<string, unknown>)
          : whoJson.organization && typeof whoJson.organization === 'object'
            ? (whoJson.organization as Record<string, unknown>)
            : null;
      const email =
        typeof userObj.email === 'string' && userObj.email.trim()
          ? userObj.email.trim()
          : typeof whoJson.email === 'string' && whoJson.email.trim()
            ? whoJson.email.trim()
            : null;
      const orgName =
        orgObj && typeof orgObj.name === 'string' && orgObj.name.trim()
          ? orgObj.name.trim()
          : typeof whoJson.orgName === 'string' && whoJson.orgName.trim()
            ? whoJson.orgName.trim()
            : null;
      if (email || orgName) {
        whoami = { email, orgName };
      }
    }
  } catch {
    // Optional identity metadata; ignore errors
  }

  const summary = parseFactoryBillingLimitsPayload(parsedLimits, nowMs, whoami);
  return {
    ok: true,
    statusCode: limitsResp.status,
    normalizedBaseUrl,
    summary,
  };
}
