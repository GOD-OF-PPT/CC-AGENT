import type { HarnessKind } from '@cc-agent/protocol';
import type {
  FactoryDualPoolSummary,
  ModelChannelItem,
  QuotaStateItem,
} from './api';

function roundUsedPercentSafe(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  if (raw <= 0) return 0;
  if (raw >= 100) return 100;
  return Math.min(99, Math.max(1, Math.round(raw)));
}

export function formatQuotaCountdown(resetAt?: string | null, nowMs = Date.now()): string {
  if (!resetAt) return '';
  const targetMs = Date.parse(resetAt);
  if (!Number.isFinite(targetMs)) return '';
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return '即将重置';
  const totalMins = Math.ceil(diffMs / 60_000);
  if (totalMins < 60) return `${totalMins}m`;
  const totalHours = Math.floor(totalMins / 60);
  const remMins = totalMins % 60;
  if (totalHours < 24) {
    return remMins > 0 ? `${totalHours}h ${remMins}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export interface ResolvedCodexResetCreditCard {
  id: string;
  title: string;
  description: string | null;
  resetType: string;
  status: string;
  statusLabel: string;
  grantedAt: string | null;
  expiresAt: string | null;
}

export interface ResolvedCodexExtraBucket {
  limitId: string;
  label: string;
  primaryUsedPct: number | null;
  primaryRemainingPct: number | null;
  primaryWindowLabel: string;
  primaryResetText: string | null;
  secondaryUsedPct: number | null;
  secondaryRemainingPct: number | null;
  secondaryResetText: string | null;
}

export interface ResolvedCodexCustomProvider {
  id: string;
  name: string | null;
  baseUrlHost: string | null;
  wireApi: string | null;
}

export interface ResolvedCodexLocalChatgptAuth {
  email: string | null;
  planType: string | null;
  planLabel: string | null;
  accountType: string | null;
  workspaceName: string | null;
}

export interface ResolvedCodexRpcMismatch {
  reason: string;
  ignoredPlanType: string;
  ignoredPlanLabel: string;
  ignoredUsedPercent: number;
  ignoredWindowDurationMins: number | null;
  ignoredAccountEmail: string | null;
  detectedAt: string | null;
}

export interface ResolvedCodexQuotaMeta {
  accountEmail: string | null;
  accountType: string | null;
  accountTypeLabel: string | null;
  planType: string | null;
  planLabel: string;
  workspaceName: string | null;
  accountId: string | null;
  subscriptionActiveStart: string | null;
  subscriptionActiveUntil: string | null;
  subscriptionCountdownText: string | null;
  ordinaryUsageAllowed: boolean | null;
  spendControlReached: boolean | null;
  rateLimitReachedType: string | null;
  credits: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null;
  resetCredits: {
    availableCount: number;
    credits: ResolvedCodexResetCreditCard[];
  } | null;
  individualLimit: {
    limit: string;
    used: string;
    remainingPercent: number;
    resetsAt: string | null;
  } | null;
  extraBuckets: ResolvedCodexExtraBucket[];
  providerMode: string | null;
  customProvider: ResolvedCodexCustomProvider | null;
  localChatgptAuth: ResolvedCodexLocalChatgptAuth | null;
  rpcMismatch: ResolvedCodexRpcMismatch | null;
  accountMetaSampledAt: string | null;
  hasRpcAccountData: boolean;
}

export interface ResolvedQuotaDisplay {
  quota: QuotaStateItem;
  displayTargetLabel: string;
  overviewLabel: string;
  sourceLabel: string;
  sampledAtIso: string | null;
  usedPct: number | null;
  remainingPct: number | null;
  effectiveRemainingPct: number | null;
  exhausted: boolean;
  warning: boolean;
  windowLabel: string;
  resetIso: string | null;
  resetText: string | null;
  shortBadgeText: string;
  barFillPct: number;
  weeklyUsedPct: number | null;
  weeklyRemainingPct: number | null;
  weeklyResetText: string | null;
  codexMeta: ResolvedCodexQuotaMeta | null;
}

function resolveCodexPlanLabel(planTypeRaw?: string | null): string {
  const planType = (planTypeRaw ?? '').trim().toLowerCase();
  switch (planType) {
    case 'pro':
      return 'ChatGPT Pro 账户';
    case 'prolite':
      return 'ChatGPT Pro Lite 账户';
    case 'promax':
      return 'ChatGPT Pro Max 账户';
    case 'plus':
      return 'ChatGPT Plus 账户';
    case 'go':
      return 'ChatGPT Go 账户';
    case 'free':
      return 'ChatGPT Free 账户';
    case 'team':
      return 'ChatGPT Team 账户';
    case 'business':
    case 'self_serve_business_prolite':
    case 'self_serve_business_usage_based':
      return 'ChatGPT Business 账户';
    case 'enterprise':
    case 'ent26':
    case 'enterprise_cbp_automation':
    case 'enterprise_cbp_usage_based':
      return 'ChatGPT Enterprise 账户';
    case 'edu':
    case 'edu_plus':
    case 'edu_pro':
      return 'ChatGPT Edu 账户';
    case 'sci':
    case 'sci_plus':
      return 'ChatGPT Science 账户';
    default:
      return 'Codex 账户配额';
  }
}

function resolveCodexAccountTypeLabel(accountTypeRaw?: string | null): string | null {
  const t = (accountTypeRaw ?? '').trim().toLowerCase();
  if (!t) return null;
  switch (t) {
    case 'chatgpt':
      return 'ChatGPT 订阅登录';
    case 'apikey':
    case 'api_key':
      return 'OpenAI API Key';
    case 'amazonbedrock':
    case 'amazon_bedrock':
      return 'Amazon Bedrock';
    case 'gcp':
      return 'Google Cloud';
    default:
      return accountTypeRaw!.trim();
  }
}

function resolveResetCreditStatusLabel(statusRaw?: string | null): string {
  const s = (statusRaw ?? '').trim().toLowerCase();
  switch (s) {
    case 'available':
      return '可用';
    case 'redeeming':
      return '兑换中';
    case 'redeemed':
      return '已使用';
    default:
      return statusRaw?.trim() || '未知';
  }
}

function resolveCodexQuotaMeta(q: QuotaStateItem, nowMs: number): ResolvedCodexQuotaMeta | null {
  if (q.harness !== 'codex') return null;
  const d = q.detail;
  const pickStr = (v: unknown): string | null =>
    typeof v === 'string' && v.trim() ? v.trim() : null;

  const planType = pickStr(d?.planType);
  const accountEmail = pickStr(d?.accountEmail);
  const accountType = pickStr(d?.accountType);
  const workspaceName = pickStr(d?.workspaceName);
  const accountId = pickStr(d?.accountId);
  const subscriptionActiveStart = pickStr(d?.subscriptionActiveStart);
  const subscriptionActiveUntil = pickStr(d?.subscriptionActiveUntil);
  const rawSubCd = formatQuotaCountdown(subscriptionActiveUntil, nowMs);
  const subscriptionCountdownText = rawSubCd
    ? rawSubCd === '即将重置'
      ? '已到期'
      : rawSubCd
    : null;
  const ordinaryUsageAllowed =
    typeof d?.ordinaryUsageAllowed === 'boolean' ? d.ordinaryUsageAllowed : null;
  const spendControlReached =
    typeof d?.spendControlReached === 'boolean' ? d.spendControlReached : null;
  const rateLimitReachedType = pickStr(d?.rateLimitReachedType);
  const accountMetaSampledAt = pickStr(d?.accountMetaSampledAt);

  let credits: ResolvedCodexQuotaMeta['credits'] = null;
  if (d?.credits && typeof d.credits === 'object' && !Array.isArray(d.credits)) {
    credits = {
      hasCredits: Boolean(d.credits.hasCredits),
      unlimited: Boolean(d.credits.unlimited),
      balance: pickStr(d.credits.balance),
    };
  }

  let resetCredits: ResolvedCodexQuotaMeta['resetCredits'] = null;
  if (d?.resetCredits && typeof d.resetCredits === 'object' && !Array.isArray(d.resetCredits)) {
    const rawCount = Number(d.resetCredits.availableCount ?? 0);
    const availableCount = Number.isFinite(rawCount) && rawCount >= 0 ? Math.floor(rawCount) : 0;
    const rawList = Array.isArray(d.resetCredits.credits) ? d.resetCredits.credits : [];
    const cards: ResolvedCodexResetCreditCard[] = rawList.map((c, idx) => ({
      id: pickStr(c.id) ?? `rc-${idx}`,
      title: pickStr(c.title) ?? 'Codex 额度重置卡',
      description: pickStr(c.description),
      resetType: pickStr(c.resetType) ?? 'codexRateLimits',
      status: pickStr(c.status) ?? 'unknown',
      statusLabel: resolveResetCreditStatusLabel(c.status),
      grantedAt: pickStr(c.grantedAt),
      expiresAt: pickStr(c.expiresAt),
    }));
    resetCredits = { availableCount, credits: cards };
  }

  let individualLimit: ResolvedCodexQuotaMeta['individualLimit'] = null;
  if (d?.individualLimit && typeof d.individualLimit === 'object' && !Array.isArray(d.individualLimit)) {
    const limit = pickStr(d.individualLimit.limit) ?? '';
    const used = pickStr(d.individualLimit.used) ?? '';
    if (limit || used) {
      const rem = Number(d.individualLimit.remainingPercent ?? 0);
      individualLimit = {
        limit,
        used,
        remainingPercent: Number.isFinite(rem) ? Math.min(100, Math.max(0, Math.round(rem))) : 0,
        resetsAt: pickStr(d.individualLimit.resetsAt),
      };
    }
  }

  const extraBuckets: ResolvedCodexExtraBucket[] = [];
  if (Array.isArray(d?.extraBuckets)) {
    for (const b of d.extraBuckets) {
      if (!b || typeof b !== 'object') continue;
      const limitId = pickStr(b.limitId);
      if (!limitId) continue;
      const pUsed =
        typeof b.primaryUsedPercent === 'number' && Number.isFinite(b.primaryUsedPercent)
          ? roundUsedPercentSafe(b.primaryUsedPercent)
          : null;
      const sUsed =
        typeof b.secondaryUsedPercent === 'number' && Number.isFinite(b.secondaryUsedPercent)
          ? roundUsedPercentSafe(b.secondaryUsedPercent)
          : null;
      const pResetIso = pickStr(b.primaryResetAt);
      const sResetIso = pickStr(b.secondaryResetAt);
      const pCd = formatQuotaCountdown(pResetIso, nowMs);
      const sCd = formatQuotaCountdown(sResetIso, nowMs);
      extraBuckets.push({
        limitId,
        label: pickStr(b.limitName) || pickStr(b.normalModelSlug) || limitId,
        primaryUsedPct: pUsed,
        primaryRemainingPct: pUsed !== null ? Math.max(0, 100 - pUsed) : null,
        primaryWindowLabel: inferWindowLabel(
          { windowDurationMins: b.primaryWindowDurationMins },
          pResetIso,
          nowMs,
        ),
        primaryResetText: pCd || null,
        secondaryUsedPct: sUsed,
        secondaryRemainingPct: sUsed !== null ? Math.max(0, 100 - sUsed) : null,
        secondaryResetText: sCd || null,
      });
    }
  }

  const providerMode = pickStr(d?.providerMode);
  let customProvider: ResolvedCodexCustomProvider | null = null;
  if (d?.customProvider && typeof d.customProvider === 'object' && !Array.isArray(d.customProvider)) {
    const id = pickStr(d.customProvider.id);
    if (id) {
      customProvider = {
        id,
        name: pickStr(d.customProvider.name),
        baseUrlHost: pickStr(d.customProvider.baseUrlHost),
        wireApi: pickStr(d.customProvider.wireApi),
      };
    }
  }

  let localChatgptAuth: ResolvedCodexLocalChatgptAuth | null = null;
  if (
    d?.localChatgptAuth &&
    typeof d.localChatgptAuth === 'object' &&
    !Array.isArray(d.localChatgptAuth)
  ) {
    const email = pickStr(d.localChatgptAuth.email);
    const localPlan = pickStr(d.localChatgptAuth.planType);
    const localType = pickStr(d.localChatgptAuth.accountType);
    const localWs = pickStr(d.localChatgptAuth.workspaceName);
    if (email || localPlan || localType || localWs) {
      localChatgptAuth = {
        email,
        planType: localPlan,
        planLabel: localPlan ? resolveCodexPlanLabel(localPlan) : null,
        accountType: localType,
        workspaceName: localWs,
      };
    }
  }

  let rpcMismatch: ResolvedCodexRpcMismatch | null = null;
  if (d?.rpcMismatch && typeof d.rpcMismatch === 'object' && !Array.isArray(d.rpcMismatch)) {
    const ignoredPlan = pickStr(d.rpcMismatch.ignoredPlanType) ?? 'free';
    const rawUsed = Number(d.rpcMismatch.ignoredUsedPercent ?? 0);
    const rawWin = d.rpcMismatch.ignoredWindowDurationMins;
    rpcMismatch = {
      reason: pickStr(d.rpcMismatch.reason) ?? 'paid_session_contradicts_free_rpc',
      ignoredPlanType: ignoredPlan,
      ignoredPlanLabel: resolveCodexPlanLabel(ignoredPlan),
      ignoredUsedPercent: Number.isFinite(rawUsed) ? Math.min(100, Math.max(0, Math.round(rawUsed))) : 0,
      ignoredWindowDurationMins: typeof rawWin === 'number' && Number.isFinite(rawWin) ? rawWin : null,
      ignoredAccountEmail: pickStr(d.rpcMismatch.ignoredAccountEmail),
      detectedAt: pickStr(d.rpcMismatch.detectedAt),
    };
  }

  const hasRpcAccountData = Boolean(
    accountEmail ||
      workspaceName ||
      subscriptionActiveUntil ||
      resetCredits !== null ||
      customProvider !== null ||
      accountMetaSampledAt,
  );

  return {
    accountEmail,
    accountType,
    accountTypeLabel: resolveCodexAccountTypeLabel(accountType),
    planType,
    planLabel: resolveCodexPlanLabel(planType),
    workspaceName,
    accountId,
    subscriptionActiveStart,
    subscriptionActiveUntil,
    subscriptionCountdownText,
    ordinaryUsageAllowed,
    spendControlReached,
    rateLimitReachedType,
    credits,
    resetCredits,
    individualLimit,
    extraBuckets,
    providerMode,
    customProvider,
    localChatgptAuth,
    rpcMismatch,
    accountMetaSampledAt,
    hasRpcAccountData,
  };
}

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

export function extractFactoryDualPools(
  quota?: QuotaStateItem | null,
  channel?: ModelChannelItem | null,
): FactoryDualPoolSummary | null {
  const fromQuota = (quota?.detail as Record<string, unknown> | undefined)?.factoryPools as
    | FactoryDualPoolSummary
    | undefined;
  if (fromQuota?.standard && fromQuota?.core) {
    return fromQuota;
  }
  const fromChannel = channel?.usageSummary?.factoryPools;
  if (fromChannel?.standard && fromChannel?.core) {
    return fromChannel;
  }
  return null;
}

export function inferAntigravityPoolKeyForModel(
  modelId?: string | null,
): 'gemini-models' | 'claude-gpt-models' | null {
  const low = (modelId ?? '').trim().toLowerCase();
  if (!low) return null;
  if (/^(?:gemini|orchestrator)/.test(low)) return 'gemini-models';
  if (/^(?:claude|gpt|opus|sonnet|haiku|o[134](?:$|-))/.test(low)) return 'claude-gpt-models';
  return null;
}

export function resolveOverviewShortHarnessName(q: QuotaStateItem): string {
  if (q.harness === 'antigravity') {
    const lowKey = (q.modelKey ?? '').trim().toLowerCase();
    if (lowKey === 'gemini-models') return 'agy · gemini';
    if (lowKey === 'claude-gpt-models') return 'agy · claude';
  }
  if ((q.modelKey ?? '').trim().toLowerCase().startsWith('channel:')) {
    const detailObj = q.detail as Record<string, unknown> | undefined;
    if (detailObj?.wireProtocol === 'factory_subscription') {
      const chName =
        typeof detailObj.channelName === 'string' && detailObj.channelName.trim()
          ? detailObj.channelName.trim()
          : q.modelKey.slice('channel:'.length);
      return `droid · ${chName}`;
    }
  }
  return q.harness;
}

function resolveDisplayTargetLabel(q: QuotaStateItem): string {
  const rawKey = (q.modelKey ?? '').trim();
  const lowKey = rawKey.toLowerCase();
  if (lowKey.startsWith('channel:')) {
    const detailObj = q.detail as Record<string, unknown> | undefined;
    const nameFromDetail =
      typeof detailObj?.channelName === 'string' && detailObj.channelName.trim()
        ? detailObj.channelName.trim()
        : rawKey.slice('channel:'.length);
    if (detailObj?.wireProtocol === 'factory_subscription') {
      return `Droid 订阅 · ${nameFromDetail}`;
    }
    return `自定义渠道 · ${nameFromDetail}`;
  }
  if (
    q.harness === 'codex' &&
    (!lowKey ||
      lowKey === 'codex-account' ||
      lowKey === 'gpt-6.2-sol' ||
      lowKey === 'codex' ||
      lowKey === 'account')
  ) {
    return resolveCodexPlanLabel(typeof q.detail?.planType === 'string' ? q.detail.planType : null);
  }
  if (q.harness === 'antigravity') {
    if (lowKey === 'gemini-models') return 'Antigravity · Gemini 模型';
    if (lowKey === 'claude-gpt-models') return 'Antigravity · Claude / GPT 模型';
    if (typeof q.detail?.groupName === 'string' && q.detail.groupName.trim()) {
      return `Antigravity · ${q.detail.groupName.trim()}`;
    }
  }
  return rawKey || q.harness;
}

function resolveQuotaSourceLabel(source: string): string {
  switch ((source ?? '').trim()) {
    case 'local_transcript':
      return '本地会话实时同步';
    case 'active_push':
      return '会话实时推送';
    case 'active_rpc':
      return '主动 RPC 采集';
    case 'provider_meta':
      return '自定义通道元数据';
    case 'passive_event':
      return '限流事件感知';
    case 'soft_budget':
      return '渠道软预算监控';
    case 'manual':
      return '手动配置';
    default:
      return source || '未知来源';
  }
}

const HARNESS_DISPLAY_ORDER: Record<HarnessKind, number> = {
  codex: 0,
  claude: 1,
  droid: 2,
  antigravity: 3,
  dsh: 4,
  pty: 5,
};

function inferWindowLabel(
  detail: QuotaStateItem['detail'],
  resetIso: string | null,
  nowMs: number,
): string {
  const mins = typeof detail?.windowDurationMins === 'number' ? detail.windowDurationMins : 0;
  if (mins >= 7200) return '周配额';
  if (mins >= 1200) return '日配额';
  if (mins > 0 && mins <= 360) return '5h 配额';

  const hasExplicitWeeklyOnly =
    typeof detail?.weeklyPercent === 'number' &&
    typeof detail?.window5hPercent !== 'number' &&
    !detail?.window5hResetAt;
  if (hasExplicitWeeklyOnly) return '周配额';

  if (resetIso) {
    const resetMs = Date.parse(resetIso);
    if (Number.isFinite(resetMs)) {
      const remMs = resetMs - nowMs;
      if (remMs > 24 * 3600 * 1000) return '周配额';
      if (remMs > 6 * 3600 * 1000) return '日配额';
      if (remMs > 0 && (detail?.window5hResetAt || typeof detail?.window5hPercent === 'number')) {
        return '5h 配额';
      }
    }
  }
  return '配额';
}

/**
 * Unifies quota presentation across Sidebar Footer, Model Picker, and Settings Quota Page.
 * Converts backend `usedPercent` into intuitive `remainingPct` (`100 - usedPercent`),
 * matching Codex Desktop (`% left`) and ensuring `exhausted` never renders as `100%`.
 */
export function resolveQuotaDisplay(
  q: QuotaStateItem,
  nowMs: number = Date.now(),
): ResolvedQuotaDisplay {
  const detailPrimaryUsed =
    typeof q.detail?.primaryUsedPercent === 'number' && Number.isFinite(q.detail.primaryUsedPercent)
      ? q.detail.primaryUsedPercent
      : null;
  const rawUsed =
    detailPrimaryUsed !== null
      ? detailPrimaryUsed
      : typeof q.detail?.window5hPercent === 'number' && Number.isFinite(q.detail.window5hPercent)
        ? q.detail.window5hPercent
        : typeof q.usedPercent === 'number' && Number.isFinite(q.usedPercent)
          ? q.usedPercent
          : q.status === 'exhausted'
            ? 100
            : null;

  const usedPct = rawUsed !== null ? roundUsedPercentSafe(rawUsed) : null;
  const resetIso =
    (typeof q.detail?.primaryResetAt === 'string' && q.detail.primaryResetAt.trim()
      ? q.detail.primaryResetAt.trim()
      : null) ??
    (typeof q.detail?.window5hResetAt === 'string' && q.detail.window5hResetAt.trim()
      ? q.detail.window5hResetAt.trim()
      : null) ??
    (typeof q.resetAt === 'string' && q.resetAt.trim() ? q.resetAt.trim() : null);
  const rawCountdown = formatQuotaCountdown(resetIso, nowMs);
  const resetText = rawCountdown || null;
  const windowLabel = inferWindowLabel(q.detail, resetIso, nowMs);

  const weeklyUsedRaw =
    windowLabel === '周配额'
      ? null
      : typeof q.detail?.weeklyPercent === 'number' && Number.isFinite(q.detail.weeklyPercent)
        ? q.detail.weeklyPercent
        : typeof q.detail?.secondaryUsedPercent === 'number' && Number.isFinite(q.detail.secondaryUsedPercent)
          ? q.detail.secondaryUsedPercent
          : null;
  const weeklyUsedPct =
    weeklyUsedRaw !== null ? roundUsedPercentSafe(weeklyUsedRaw) : null;
  const weeklyRemainingPct =
    weeklyUsedPct !== null ? Math.max(0, 100 - weeklyUsedPct) : null;
  const weeklyResetIso =
    windowLabel === '周配额'
      ? null
      : (typeof q.detail?.weeklyResetAt === 'string' && q.detail.weeklyResetAt.trim()
          ? q.detail.weeklyResetAt.trim()
          : null) ??
        (typeof q.detail?.secondaryResetAt === 'string' && q.detail.secondaryResetAt.trim()
          ? q.detail.secondaryResetAt.trim()
          : null);
  const rawWeeklyCd = formatQuotaCountdown(weeklyResetIso, nowMs);
  const weeklyResetText = rawWeeklyCd || null;

  const remainingPct =
    usedPct !== null
      ? q.status === 'exhausted' && weeklyRemainingPct === null
        ? 0
        : Math.max(0, 100 - usedPct)
      : q.status === 'exhausted'
        ? 0
        : null;

  const effectiveRemainingPct =
    q.status === 'exhausted'
      ? 0
      : remainingPct !== null && weeklyRemainingPct !== null
        ? Math.min(remainingPct, weeklyRemainingPct)
        : remainingPct ?? weeklyRemainingPct;

  const exhausted =
    q.status === 'exhausted' || (effectiveRemainingPct !== null && effectiveRemainingPct <= 0);
  const warning =
    !exhausted &&
    (q.status === 'warning' || (effectiveRemainingPct !== null && effectiveRemainingPct <= 20));

  const shortBadgeText = exhausted
    ? '已耗尽'
    : effectiveRemainingPct !== null
      ? `剩余 ${effectiveRemainingPct}%`
      : '正常';
  const barFillPct = exhausted ? 0 : (effectiveRemainingPct ?? 0);

  const sampledAtIso =
    typeof q.detail?.sampledAt === 'string' && q.detail.sampledAt.trim()
      ? q.detail.sampledAt.trim()
      : q.updatedAt || null;

  return {
    quota: q,
    displayTargetLabel: resolveDisplayTargetLabel(q),
    overviewLabel: resolveOverviewShortHarnessName(q),
    sourceLabel: resolveQuotaSourceLabel(q.source),
    sampledAtIso,
    usedPct,
    remainingPct,
    effectiveRemainingPct,
    exhausted,
    warning,
    windowLabel,
    resetIso,
    resetText,
    shortBadgeText,
    barFillPct,
    weeklyUsedPct,
    weeklyRemainingPct,
    weeklyResetText,
    codexMeta: resolveCodexQuotaMeta(q, nowMs),
  };
}

/**
 * Formats a mathematically consistent quota remaining/used summary.
 * Prevents contradictory copy such as "剩余 22%（已用 62%）" when the weekly
 * secondary cap is tighter than the primary 5h window.
 */
export function formatQuotaRemainingWithUsed(disp: ResolvedQuotaDisplay): string {
  if (disp.exhausted) return '已耗尽';
  const weeklyIsTighter =
    disp.weeklyRemainingPct !== null &&
    (disp.remainingPct === null || disp.weeklyRemainingPct < disp.remainingPct);
  if (weeklyIsTighter) {
    const weeklyPart = `周配额剩余 ${disp.weeklyRemainingPct}%${
      disp.weeklyUsedPct !== null ? `（已用 ${disp.weeklyUsedPct}%）` : ''
    }`;
    if (disp.remainingPct !== null) {
      return `${weeklyPart} · ${disp.windowLabel}剩余 ${disp.remainingPct}%`;
    }
    return weeklyPart;
  }
  const primaryRem = disp.remainingPct ?? disp.effectiveRemainingPct;
  if (primaryRem === null) return '正常';
  return `剩余 ${primaryRem}%${disp.usedPct !== null ? `（已用 ${disp.usedPct}%）` : ''}`;
}

/**
 * Selects one canonical quota record per harness for the active host, choosing the
 * most constrained row (exhausted / lowest remaining %) when a host reports multiple models.
 */
export function selectHostQuotasByHarness(
  quotas: readonly QuotaStateItem[],
  hostId?: string | null,
  nowMs: number = Date.now(),
): ResolvedQuotaDisplay[] {
  const bestByHarness = new Map<HarnessKind, ResolvedQuotaDisplay>();
  for (const q of quotas) {
    if (hostId && q.hostId !== hostId) continue;
    if ((q.modelKey ?? '').trim().toLowerCase().startsWith('channel:')) continue;
    if (
      q.status !== 'exhausted' &&
      q.status !== 'warning' &&
      typeof q.usedPercent !== 'number' &&
      typeof q.detail?.primaryUsedPercent !== 'number' &&
      typeof q.detail?.window5hPercent !== 'number'
    ) {
      continue;
    }
    const disp = resolveQuotaDisplay(q, nowMs);
    const prev = bestByHarness.get(q.harness);
    if (!prev) {
      bestByHarness.set(q.harness, disp);
      continue;
    }
    const curRem = disp.effectiveRemainingPct ?? 101;
    const prevRem = prev.effectiveRemainingPct ?? 101;
    // Antigravity splits Gemini and Claude/GPT into independent quota pools:
    // 1. If one pool is exhausted and the other is still available, prefer the available
    //    pool so exhausting Gemini alone doesn't falsely mark the whole harness unusable.
    // 2. When both pools are non-exhausted (or both exhausted), prefer the most constrained
    //    (lowest remaining %) pool so active consumption/warnings aren't hidden behind an
    //    untouched 100% pool.
    if (q.harness === 'antigravity') {
      if (
        (!disp.exhausted && prev.exhausted) ||
        (disp.exhausted === prev.exhausted && curRem < prevRem)
      ) {
        bestByHarness.set(q.harness, disp);
      }
      continue;
    }
    if (
      (disp.exhausted && !prev.exhausted) ||
      (disp.exhausted === prev.exhausted && curRem < prevRem)
    ) {
      bestByHarness.set(q.harness, disp);
    }
  }
  return Array.from(bestByHarness.values()).sort((a, b) => {
    if (a.exhausted !== b.exhausted) return a.exhausted ? -1 : 1;
    const remA = a.effectiveRemainingPct ?? 101;
    const remB = b.effectiveRemainingPct ?? 101;
    if (remA !== remB) return remA - remB;
    return (
      (HARNESS_DISPLAY_ORDER[a.quota.harness] ?? 99) -
      (HARNESS_DISPLAY_ORDER[b.quota.harness] ?? 99)
    );
  });
}

export function selectAntigravityPoolQuotas(
  quotas: readonly QuotaStateItem[],
  hostId?: string | null,
  nowMs: number = Date.now(),
): {
  gemini: ResolvedQuotaDisplay | null;
  claudeGpt: ResolvedQuotaDisplay | null;
  pools: ResolvedQuotaDisplay[];
} {
  let gemini: ResolvedQuotaDisplay | null = null;
  let claudeGpt: ResolvedQuotaDisplay | null = null;
  const others: ResolvedQuotaDisplay[] = [];

  for (const q of quotas) {
    if (q.harness !== 'antigravity') continue;
    if (hostId && q.hostId !== hostId) continue;
    const key = (q.modelKey ?? '').trim().toLowerCase();
    if (key.startsWith('channel:')) continue;
    if (
      q.status !== 'exhausted' &&
      q.status !== 'warning' &&
      typeof q.usedPercent !== 'number' &&
      typeof q.detail?.primaryUsedPercent !== 'number' &&
      typeof q.detail?.window5hPercent !== 'number'
    ) {
      continue;
    }
    const disp = resolveQuotaDisplay(q, nowMs);
    if (key === 'gemini-models') {
      gemini = disp;
    } else if (key === 'claude-gpt-models') {
      claudeGpt = disp;
    } else {
      others.push(disp);
    }
  }

  const pools: ResolvedQuotaDisplay[] = [];
  if (gemini) pools.push(gemini);
  if (claudeGpt) pools.push(claudeGpt);
  pools.push(...others);
  return { gemini, claudeGpt, pools };
}

export function selectModelAwareHarnessQuota(
  quotas: readonly QuotaStateItem[],
  harness: HarnessKind,
  modelId?: string | null,
  hostId?: string | null,
  nowMs: number = Date.now(),
): ResolvedQuotaDisplay | null {
  if (harness === 'antigravity') {
    const poolKey = inferAntigravityPoolKeyForModel(modelId);
    if (poolKey) {
      const agy = selectAntigravityPoolQuotas(quotas, hostId, nowMs);
      if (poolKey === 'gemini-models' && agy.gemini) return agy.gemini;
      if (poolKey === 'claude-gpt-models' && agy.claudeGpt) return agy.claudeGpt;
    }
  }
  return selectHostQuotasByHarness(quotas, hostId, nowMs).find((d) => d.quota.harness === harness) ?? null;
}

/**
 * Selects quota rows for overview/warning surfaces (Host Popover, Sidebar Warning Strip).
 * Unlike `selectHostQuotasByHarness`, Antigravity's independent Gemini and Claude/GPT pools
 * are returned as separate rows so neither pool masks the other's real usage or warnings.
 */
export function selectHostQuotaOverviewRows(
  quotas: readonly QuotaStateItem[],
  hostId?: string | null,
  nowMs: number = Date.now(),
): ResolvedQuotaDisplay[] {
  const bestByKey = new Map<string, ResolvedQuotaDisplay>();
  for (const q of quotas) {
    if (hostId && q.hostId !== hostId) continue;
    const lowKey = (q.modelKey ?? '').trim().toLowerCase();
    if (lowKey.startsWith('channel:')) continue;
    if (
      q.status !== 'exhausted' &&
      q.status !== 'warning' &&
      typeof q.usedPercent !== 'number' &&
      typeof q.detail?.primaryUsedPercent !== 'number' &&
      typeof q.detail?.window5hPercent !== 'number'
    ) {
      continue;
    }
    const disp = resolveQuotaDisplay(q, nowMs);
    const bucketKey = q.harness === 'antigravity' ? `${q.harness}::${lowKey || 'default'}` : q.harness;
    const prev = bestByKey.get(bucketKey);
    if (!prev) {
      bestByKey.set(bucketKey, disp);
      continue;
    }
    const curRem = disp.effectiveRemainingPct ?? 101;
    const prevRem = prev.effectiveRemainingPct ?? 101;
    if (
      (disp.exhausted && !prev.exhausted) ||
      (disp.exhausted === prev.exhausted && curRem < prevRem)
    ) {
      bestByKey.set(bucketKey, disp);
    }
  }
  return Array.from(bestByKey.values()).sort((a, b) => {
    if (a.exhausted !== b.exhausted) return a.exhausted ? -1 : 1;
    const remA = a.effectiveRemainingPct ?? 101;
    const remB = b.effectiveRemainingPct ?? 101;
    if (remA !== remB) return remA - remB;
    const hDiff =
      (HARNESS_DISPLAY_ORDER[a.quota.harness] ?? 99) -
      (HARNESS_DISPLAY_ORDER[b.quota.harness] ?? 99);
    if (hDiff !== 0) return hDiff;
    return a.overviewLabel.localeCompare(b.overviewLabel);
  });
}

export function selectChannelQuotaDisplay(
  quotas: readonly QuotaStateItem[],
  channelId: string,
  hostId?: string | null,
  nowMs: number = Date.now(),
): ResolvedQuotaDisplay | null {
  const targetKey = `channel:${channelId}`;
  let best: ResolvedQuotaDisplay | null = null;
  for (const q of quotas) {
    if (hostId && q.hostId !== hostId) continue;
    if ((q.modelKey ?? '').trim() !== targetKey) continue;
    const disp = resolveQuotaDisplay(q, nowMs);
    if (!best) {
      best = disp;
      continue;
    }
    const curRem = disp.effectiveRemainingPct ?? 101;
    const prevRem = best.effectiveRemainingPct ?? 101;
    if ((disp.exhausted && !best.exhausted) || (disp.exhausted === best.exhausted && curRem < prevRem)) {
      best = disp;
    }
  }
  return best;
}

/**
 * Returns true when a task is currently running on a failover executor/channel/model
 * different from its recorded primary executor (including same-harness dual-pool failover
 * such as Factory Droid Standard -> Core or Antigravity Gemini -> Claude/GPT).
 */
export function isTaskOnFallbackExecutor(task: {
  harness: string;
  channelId?: string | null;
  model?: string | null;
  originalHarness?: string | null;
  originalChannelId?: string | null;
  originalModel?: string | null;
}): boolean {
  if (!task.originalHarness) return false;
  if (task.originalHarness !== task.harness) return true;
  if ((task.originalChannelId ?? null) !== (task.channelId ?? null)) return true;
  const origModel = (task.originalModel ?? '').trim().toLowerCase();
  const curModel = (task.model ?? '').trim().toLowerCase();
  return Boolean(origModel && origModel !== curModel);
}

/**
 * Pool-aware recovery check mirroring backend `maybeSafePointReturn` (FR-QUO-06):
 * scopes recovery to the exact Factory dual-pool (`standard` vs `core`), Antigravity
 * dual-pool (`gemini-models` vs `claude-gpt-models`), or native Droid pool so an
 * unrelated pool never blocks recovery or falsely prompts bouncing back to an exhausted pool.
 */
export function isOriginalExecutorQuotaRecovered(
  task: {
    hostId: string;
    harness: string;
    channelId?: string | null;
    model?: string | null;
    originalHarness?: string | null;
    originalChannelId?: string | null;
    originalModel?: string | null;
  },
  quotas: readonly QuotaStateItem[],
  nowMs: number = Date.now(),
): boolean {
  if (!isTaskOnFallbackExecutor(task) || !task.originalHarness) return false;
  const origH = task.originalHarness;
  const origCh = task.originalChannelId ?? null;
  const origModel = (task.originalModel ?? '').trim();
  const hostQuotas = quotas.filter((q) => q.hostId === task.hostId);

  const isRowRecovered = (q: QuotaStateItem): boolean => {
    const d = resolveQuotaDisplay(q, nowMs);
    const resetMs = q.resetAt ? Date.parse(q.resetAt) : Number.NaN;
    const resetPassed = Number.isFinite(resetMs) && resetMs <= nowMs;
    return (
      (!d.exhausted &&
        !d.warning &&
        d.effectiveRemainingPct !== null &&
        d.effectiveRemainingPct >= 50) ||
      resetPassed
    );
  };

  if (origCh) {
    const matching = hostQuotas.filter((q) => q.modelKey === `channel:${origCh}`);
    const factoryRow = matching.find((q) => Boolean(extractFactoryDualPools(q)));
    if (factoryRow) {
      const fp = extractFactoryDualPools(factoryRow)!;
      const pool = isDroidCoreModel(origModel) ? fp.core : fp.standard;
      const resetIso = pool.primaryResetAt ?? factoryRow.resetAt ?? null;
      const resetMs = resetIso ? Date.parse(resetIso) : Number.NaN;
      const resetPassed = Number.isFinite(resetMs) && resetMs <= nowMs;
      return (!pool.exhausted && !pool.warning && pool.effectiveRemainingPct >= 50) || resetPassed;
    }
    return matching.length > 0 && matching.every(isRowRecovered);
  }

  const harnessRows = hostQuotas.filter(
    (q) => q.harness === origH && !q.modelKey.startsWith('channel:'),
  );
  let matching = harnessRows;
  if (origH === 'antigravity') {
    const poolKey = inferAntigravityPoolKeyForModel(origModel);
    if (poolKey) {
      const poolRow = harnessRows.find((q) => q.modelKey === poolKey);
      if (poolRow) matching = [poolRow];
    }
  } else if (origH === 'droid' && origModel) {
    const poolKey = isDroidCoreModel(origModel) ? 'core-models' : 'standard-models';
    const poolRow = harnessRows.find((q) => q.modelKey === poolKey);
    if (poolRow) matching = [poolRow];
  }
  return matching.length > 0 && matching.every(isRowRecovered);
}
