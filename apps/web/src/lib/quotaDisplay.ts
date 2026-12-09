import type { HarnessKind } from '@cc-agent/protocol';
import type { QuotaStateItem } from './api';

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

export interface ResolvedQuotaDisplay {
  quota: QuotaStateItem;
  usedPct: number | null;
  remainingPct: number | null;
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
}

const HARNESS_DISPLAY_ORDER: Record<HarnessKind, number> = {
  codex: 0,
  claude: 1,
  droid: 2,
  antigravity: 3,
  pty: 4,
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

  if (resetIso) {
    const resetMs = Date.parse(resetIso);
    if (Number.isFinite(resetMs)) {
      const remMs = resetMs - nowMs;
      if (remMs > 24 * 3600 * 1000) return '周配额';
      if (remMs > 6 * 3600 * 1000) return '日配额';
      if (remMs > 0) return '5h 配额';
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
  const rawUsed =
    typeof q.detail?.window5hPercent === 'number' && Number.isFinite(q.detail.window5hPercent)
      ? q.detail.window5hPercent
      : typeof q.usedPercent === 'number' && Number.isFinite(q.usedPercent)
        ? q.usedPercent
        : q.status === 'exhausted'
          ? 100
          : null;

  const usedPct = rawUsed !== null ? Math.min(100, Math.max(0, Math.round(rawUsed))) : null;
  const remainingPct =
    q.status === 'exhausted'
      ? 0
      : usedPct !== null
        ? Math.max(0, 100 - usedPct)
        : null;
  const exhausted = q.status === 'exhausted' || (remainingPct !== null && remainingPct <= 0);
  const warning = !exhausted && (q.status === 'warning' || (remainingPct !== null && remainingPct <= 20));

  const resetIso =
    (typeof q.detail?.window5hResetAt === 'string' && q.detail.window5hResetAt.trim()
      ? q.detail.window5hResetAt.trim()
      : null) ??
    (typeof q.resetAt === 'string' && q.resetAt.trim() ? q.resetAt.trim() : null);
  const rawCountdown = formatQuotaCountdown(resetIso, nowMs);
  const resetText = rawCountdown && rawCountdown !== '即将重置' ? rawCountdown : null;
  const windowLabel = inferWindowLabel(q.detail, resetIso, nowMs);

  const shortBadgeText = exhausted
    ? '已耗尽'
    : remainingPct !== null
      ? `剩余 ${remainingPct}%`
      : '正常';
  const barFillPct = exhausted ? 0 : (remainingPct ?? 0);

  const weeklyUsedRaw =
    typeof q.detail?.weeklyPercent === 'number' && Number.isFinite(q.detail.weeklyPercent)
      ? q.detail.weeklyPercent
      : null;
  const weeklyUsedPct =
    weeklyUsedRaw !== null ? Math.min(100, Math.max(0, Math.round(weeklyUsedRaw))) : null;
  const weeklyRemainingPct =
    weeklyUsedPct !== null ? Math.max(0, 100 - weeklyUsedPct) : null;
  const weeklyResetIso =
    typeof q.detail?.weeklyResetAt === 'string' && q.detail.weeklyResetAt.trim()
      ? q.detail.weeklyResetAt.trim()
      : null;
  const rawWeeklyCd = formatQuotaCountdown(weeklyResetIso, nowMs);
  const weeklyResetText = rawWeeklyCd && rawWeeklyCd !== '即将重置' ? rawWeeklyCd : null;

  return {
    quota: q,
    usedPct,
    remainingPct,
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
  };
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
    if (
      q.status !== 'exhausted' &&
      q.status !== 'warning' &&
      typeof q.usedPercent !== 'number' &&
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
    const curRem = disp.remainingPct ?? 101;
    const prevRem = prev.remainingPct ?? 101;
    if (
      (disp.exhausted && !prev.exhausted) ||
      (disp.exhausted === prev.exhausted && curRem < prevRem)
    ) {
      bestByHarness.set(q.harness, disp);
    }
  }
  return Array.from(bestByHarness.values()).sort((a, b) => {
    if (a.exhausted !== b.exhausted) return a.exhausted ? -1 : 1;
    const remA = a.remainingPct ?? 101;
    const remB = b.remainingPct ?? 101;
    if (remA !== remB) return remA - remB;
    return (
      (HARNESS_DISPLAY_ORDER[a.quota.harness] ?? 99) -
      (HARNESS_DISPLAY_ORDER[b.quota.harness] ?? 99)
    );
  });
}
