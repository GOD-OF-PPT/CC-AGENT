import type { CanonicalToolEventPayload, HarnessKind, ModelCatalogEntry } from '@cc-agent/protocol';
import { createContext } from 'react';
import type { ModelChannelItem, StoredHarnessCatalogItem } from './api';

export interface ModelRefreshScope {
  hostId?: string | null;
  harness?: HarnessKind | null;
}

export const ModelRefreshScopeContext = createContext<readonly ModelRefreshScope[]>([]);

export const EMERGENCY_BASELINES: Record<HarnessKind, { model: string; effort: string }> = {
  codex: { model: 'gpt-6.2-sol', effort: 'xhigh' },
  claude: { model: 'opus', effort: 'high' },
  droid: { model: 'claude-opus-5-5', effort: 'high' },
  antigravity: { model: 'gemini-4-neon', effort: 'high' },
  dsh: { model: 'deepseek-official/deepseek-v4-flash', effort: 'high' },
  pty: { model: '', effort: '' },
};

export const KNOWN_HARNESS_MODELS: Record<HarnessKind, ReadonlyArray<ModelCatalogEntry>> = {
  codex: [
    { id: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', provider: 'openai', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'xhigh', supportsImageInput: true, isDefault: true },
    { id: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra', provider: 'openai', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'xhigh', supportsImageInput: true },
    { id: 'gpt-6.1-terra', displayName: 'GPT-6.1 Terra', provider: 'openai', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'xhigh', supportsImageInput: true },
    { id: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol', provider: 'openai', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'xhigh', supportsImageInput: true },
    { id: 'gpt-6-astra', displayName: 'GPT-6-Astra', provider: 'openai', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'xhigh', supportsImageInput: true },
    { id: 'gpt-6-sol', displayName: 'GPT-6-Sol', provider: 'openai', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'xhigh', supportsImageInput: true },
    { id: 'gpt-6-luna', displayName: 'GPT-6-Luna', provider: 'openai', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'xhigh', supportsImageInput: true },
    { id: 'gpt-5.6-sol', displayName: 'GPT-5.6-Sol', provider: 'openai', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'xhigh', supportsImageInput: true },
    { id: 'gpt-5.5', displayName: 'GPT-5.5', provider: 'openai', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'xhigh', supportsImageInput: true },
    { id: 'gpt-5.4', displayName: 'GPT-5.4', provider: 'openai', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'xhigh', supportsImageInput: true },
    { id: 'gpt-5.3-codex', displayName: 'GPT-5.3-Codex', provider: 'openai', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'xhigh', supportsImageInput: true },
  ],
  claude: [
    { id: 'opus', displayName: 'Claude Opus (Default Alias)', provider: 'anthropic', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true, isDefault: true },
    { id: 'sonnet', displayName: 'Claude Sonnet (Alias)', provider: 'anthropic', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true },
    { id: 'haiku', displayName: 'Claude Haiku (Alias)', provider: 'anthropic', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', supportsImageInput: true },
    { id: 'fable', displayName: 'Claude Fable (Alias)', provider: 'anthropic', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true },
    { id: 'claude-fable-5', displayName: 'Claude Fable 5', provider: 'anthropic', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true },
    { id: 'claude-opus-4-7', displayName: 'Claude Opus 4.7', provider: 'anthropic', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true },
    { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', provider: 'anthropic', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true },
    { id: 'claude-sonnet-5', displayName: 'Claude Sonnet 5', provider: 'anthropic', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true },
    { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', provider: 'anthropic', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true },
    { id: 'claude-haiku-4-5-20251001', displayName: 'Claude Haiku 4.5', provider: 'anthropic', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', supportsImageInput: true },
  ],
  droid: [
    { id: 'claude-opus-5-5', displayName: 'Opus 5.5', provider: 'anthropic', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', supportsImageInput: true, isDefault: true },
    { id: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', provider: 'anthropic', efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', supportsImageInput: true },
    { id: 'claude-fable-5.2', displayName: 'Fable 5.2', provider: 'anthropic', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', supportsImageInput: true },
    { id: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', provider: 'openai', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'xhigh', supportsImageInput: true },
    { id: 'gpt-6.2-astra', displayName: 'GPT-6.2 Astra', provider: 'openai', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', supportsImageInput: true },
    { id: 'gpt-6.1-sol', displayName: 'GPT-6.1 Sol', provider: 'openai', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', supportsImageInput: true },
    { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', provider: 'google', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsImageInput: true },
    { id: 'deepseek-v4.1-flash-1017', displayName: 'DeepSeek V4.1 Flash 1017 (Droid Core)', provider: 'factory', efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high', supportsImageInput: false },
    { id: 'deepseek-v4.1-flash-1214', displayName: 'DeepSeek V4.1 Flash 1214 (Droid Core)', provider: 'factory', efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high', supportsImageInput: false },
    { id: 'qwen3.8-max', displayName: 'Qwen 3.8 Max (Droid Core)', provider: 'factory', efforts: ['low', 'medium', 'xhigh'], defaultEffort: 'xhigh', supportsImageInput: false },
    { id: 'kimi-k3', displayName: 'Kimi K3 (Droid Core)', provider: 'factory', efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high', supportsImageInput: false },
    { id: 'glm-5.3', displayName: 'GLM-5.3 (Droid Core)', provider: 'factory', efforts: ['low', 'high', 'max'], defaultEffort: 'max', supportsImageInput: false },
    { id: 'minimax-m3.1-flash', displayName: 'MiniMax M3.1 Flash (Droid Core)', provider: 'factory', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'max', supportsImageInput: false },
    { id: 'claude-opus-4-6', displayName: 'Opus 4.6', provider: 'anthropic', efforts: ['off', 'low', 'medium', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true },
    { id: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', provider: 'anthropic', efforts: ['off', 'low', 'medium', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true },
    { id: 'gpt-5.4', displayName: 'GPT-5.4', provider: 'openai', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium', supportsImageInput: true },
  ],
  antigravity: [
    { id: 'gemini-4-neon', displayName: 'Gemini Neon', provider: 'google', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsImageInput: true, isDefault: true },
    { id: 'gemini-4-carbon', displayName: 'Gemini Carbon', provider: 'google', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsImageInput: true },
    { id: 'gemini-helium', displayName: 'Gemini Helium', provider: 'google', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsImageInput: true },
    { id: 'gemini-4-hydrogen', displayName: 'Gemini Hydrogen', provider: 'google', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsImageInput: true },
    { id: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)', provider: 'google', supportsImageInput: true },
    { id: 'gemini-pro-orchestrator', displayName: 'Orchestrator (Carbon)', provider: 'google', supportsImageInput: true },
    { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', provider: 'anthropic', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsImageInput: true },
    { id: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5', provider: 'anthropic', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsImageInput: true },
  ],
  dsh: [
    { id: 'deepseek-official/deepseek-v4-flash', displayName: 'DeepSeek V4 Flash · DeepSeek API', provider: 'deepseek-official', efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true, isDefault: true },
    { id: 'deepseek-official/deepseek-v4-pro', displayName: 'DeepSeek V4 Pro · DeepSeek API', provider: 'deepseek-official', efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true },
    { id: 'deepseek-official/deepseek-reasoner', displayName: 'DeepSeek Reasoner · DeepSeek API', provider: 'deepseek-official', efforts: ['low', 'high', 'max'], defaultEffort: 'high', supportsImageInput: false },
    { id: 'deepseek-account/deepseek-flash', displayName: 'DeepSeek Flash · DeepSeek Account', provider: 'deepseek-account', efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true },
  ],
  pty: [],
};

export const EFFORT_LABELS: Record<string, string> = {
  none: '推理 · 关闭',
  off: '推理 · 关闭',
  minimal: '推理 · 极低',
  low: '推理 · 低',
  medium: '推理 · 中',
  high: '推理 · 高',
  xhigh: '推理 · 极高',
  max: '推理 · Max',
  ultra: '推理 · Ultra',
};

function stripModelOrgPrefix(modelId: string): string {
  const norm = modelId.trim().toLowerCase();
  const slashIdx = norm.lastIndexOf('/');
  return slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm;
}

export function stripModelDateSnapshotSuffix(modelId: string): string {
  const short = stripModelOrgPrefix(modelId);
  return short.replace(/-(?:20\d{6}|\d{4})$/, '');
}

export function isLegacyGenericThreeTierEfforts(efforts?: readonly string[] | null): boolean {
  if (!Array.isArray(efforts) || efforts.length !== 3) return false;
  return (
    efforts[0]?.trim().toLowerCase() === 'low' &&
    efforts[1]?.trim().toLowerCase() === 'medium' &&
    efforts[2]?.trim().toLowerCase() === 'high'
  );
}

function pickPreferredEffort(efforts: string[], preferred = 'high'): string {
  if (efforts.length === 0) return preferred;
  if (efforts.includes(preferred)) return preferred;
  if (efforts.includes('high')) return 'high';
  if (efforts.includes('medium')) return 'medium';
  return efforts[efforts.length - 1] ?? preferred;
}

const EFFORT_RANK: Record<string, number> = {
  off: 0,
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  med: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  ultra: 7,
};

function normalizeEffortToken(raw: string | undefined | null): string {
  const token = (raw ?? '').trim().toLowerCase();
  if (!token) return '';
  return token === 'med' ? 'medium' : token;
}

/**
 * Semantically clamps a requested reasoning effort to the nearest tier supported by the target
 * model, keeping cross-harness switches (e.g. xhigh <-> max, none <-> off) lossless and valid.
 */
export function clampEffortForModel(
  requestedEffort: string | undefined | null,
  supportedEfforts: readonly string[] | undefined | null,
  fallbackDefault?: string,
): string {
  const reqNorm = normalizeEffortToken(requestedEffort);
  const defNorm = normalizeEffortToken(fallbackDefault) || 'high';
  const cleanSupported = Array.isArray(supportedEfforts)
    ? supportedEfforts.map((e) => String(e).trim()).filter(Boolean)
    : [];

  if (cleanSupported.length === 0) {
    return reqNorm || defNorm;
  }

  const target = reqNorm || defNorm;
  const exact = cleanSupported.find((e) => normalizeEffortToken(e) === target);
  if (exact) return exact;

  const targetRank = EFFORT_RANK[target];
  if (targetRank === undefined) {
    const defMatch = cleanSupported.find((e) => normalizeEffortToken(e) === defNorm);
    return defMatch ?? cleanSupported[0]!;
  }

  let best = cleanSupported[0]!;
  let bestDist = Number.POSITIVE_INFINITY;
  let bestRank = EFFORT_RANK[normalizeEffortToken(best)] ?? 3;

  for (const cand of cleanSupported) {
    const candRank = EFFORT_RANK[normalizeEffortToken(cand)];
    if (candRank === undefined) continue;
    const dist = Math.abs(candRank - targetRank);
    // On tie, prefer the higher tier (e.g. `xhigh` -> `max` over `high` when `['low','medium','high','max']`)
    // except when the user explicitly asked for `off`/`none` (prefer the lowest available tier).
    const preferCand =
      dist < bestDist ||
      (dist === bestDist && (targetRank === 0 ? candRank < bestRank : candRank > bestRank));
    if (preferCand) {
      best = cand;
      bestDist = dist;
      bestRank = candRank;
    }
  }

  return best;
}

function matchCatalogEntryById(
  models: ModelCatalogEntry[],
  modelId: string,
  harness?: HarnessKind | null,
): ModelCatalogEntry | undefined {
  const norm = modelId.trim().toLowerCase();
  if (!norm) return undefined;
  const exact = models.find((m) => m.id.trim().toLowerCase() === norm);
  if (exact) return exact;

  const short = stripModelOrgPrefix(norm);
  const byShort = models.find((m) => stripModelOrgPrefix(m.id) === short);
  if (byShort) return byShort;

  const baseNoDate = stripModelDateSnapshotSuffix(short);
  if (baseNoDate && baseNoDate !== short) {
    const byBase = models.find(
      (m) => stripModelOrgPrefix(m.id) === baseNoDate || stripModelDateSnapshotSuffix(m.id) === baseNoDate,
    );
    if (byBase) return byBase;
  } else if (baseNoDate) {
    const byLiveDate = models.find((m) => stripModelDateSnapshotSuffix(m.id) === baseNoDate);
    if (byLiveDate) return byLiveDate;
  }

  if (harness === 'claude' && (norm === 'opus' || norm === 'sonnet' || norm === 'haiku')) {
    return models.find((m) => m.id.toLowerCase().includes(norm));
  }
  return undefined;
}

export function inferModelEffortLadder(
  modelId: string,
  carrierHarness?: HarnessKind | null,
  wireProtocol?: string | null,
  liveCatalogs?: StoredHarnessCatalogItem[],
  hostId?: string | null,
): { efforts: string[]; defaultEffort: string } {
  const norm = (modelId ?? '').trim().toLowerCase();
  const short = stripModelOrgPrefix(norm);

  // 1. Live host catalog match takes precedence whenever non-generic efforts exist
  if (norm && liveCatalogs && liveCatalogs.length > 0) {
    const orderedCatalogs: StoredHarnessCatalogItem[] = [];
    const seenCat = new Set<StoredHarnessCatalogItem>();
    const pushCat = (c: StoredHarnessCatalogItem | undefined) => {
      if (c && !seenCat.has(c)) {
        seenCat.add(c);
        orderedCatalogs.push(c);
      }
    };
    if (hostId && carrierHarness) {
      pushCat(liveCatalogs.find((c) => c.hostId === hostId && c.harness === carrierHarness));
    }
    if (carrierHarness) {
      for (const c of liveCatalogs) {
        if (c.harness === carrierHarness) pushCat(c);
      }
    }
    if (hostId) {
      for (const c of liveCatalogs) {
        if (c.hostId === hostId) pushCat(c);
      }
    }
    for (const c of liveCatalogs) pushCat(c);

    for (const cat of orderedCatalogs) {
      const hit = matchCatalogEntryById(cat.models ?? [], norm, cat.harness);
      const isAuthoritativeLive =
        Boolean(cat.source) && cat.source !== 'pending' && cat.source !== 'fallback';
      if (
        hit?.efforts &&
        hit.efforts.length > 0 &&
        (isAuthoritativeLive || !isLegacyGenericThreeTierEfforts(hit.efforts))
      ) {
        return {
          efforts: [...hit.efforts],
          defaultEffort: pickPreferredEffort(hit.efforts, hit.defaultEffort || 'high'),
        };
      }
    }
  }

  // 2. Non-reasoning legacy families (GPT-4o / 4.1 / 4-turbo / 3.5, Claude 3.0 & 3.5)
  if (
    /(?:^|\/)(?:gpt-4o(?:$|[-.])|gpt-4\.1(?:$|[-.])|gpt-4-turbo|gpt-4(?:$|-(?:0|32k|preview|vision))|gpt-3\.5|claude-3(?:[-.]5|-(?:opus|sonnet|haiku))(?:$|[-.]))/.test(
      short,
    )
  ) {
    return { efforts: ['none'], defaultEffort: 'none' };
  }

  // 3. dsh CLI carrier ladder
  if (carrierHarness === 'dsh') {
    return { efforts: ['low', 'high', 'max'], defaultEffort: 'high' };
  }

  // 4. Claude 5.x / Fable
  if (/(?:claude-(?:opus|sonnet)-5|claude-5|fable)/.test(short)) {
    const efforts =
      carrierHarness === 'droid'
        ? ['off', 'low', 'medium', 'high', 'xhigh', 'max']
        : carrierHarness === 'codex'
          ? ['low', 'medium', 'high', 'xhigh']
          : ['low', 'medium', 'high', 'max'];
    return { efforts, defaultEffort: 'high' };
  }

  // 5. Claude Haiku
  if (short.includes('haiku')) {
    const efforts =
      carrierHarness === 'droid' ? ['off', 'low', 'medium', 'high'] : ['low', 'medium', 'high'];
    return { efforts, defaultEffort: 'high' };
  }

  // 6. Claude 4.x / Opus / Sonnet / Claude 3.7
  if (/(?:claude-(?:opus|sonnet)-4|claude-4|claude-3[.-]7|(?:^|[-/])(?:opus|sonnet)(?:$|[-.]))/.test(short)) {
    const efforts =
      carrierHarness === 'droid'
        ? ['off', 'low', 'medium', 'high', 'max']
        : carrierHarness === 'codex'
          ? ['low', 'medium', 'high', 'xhigh']
          : ['low', 'medium', 'high', 'max'];
    return { efforts, defaultEffort: 'high' };
  }

  // 7. GPT-5.2+ / 5.3 / 5.4 / 6.x / Codex
  if (/(?:gpt-5\.[2-9]|gpt-5-[2-9]|gpt-6|codex)/.test(short)) {
    const efforts =
      carrierHarness === 'droid'
        ? ['off', 'low', 'medium', 'high', 'xhigh']
        : carrierHarness === 'codex' || wireProtocol === 'openai_responses'
          ? ['none', 'low', 'medium', 'high', 'xhigh']
          : ['low', 'medium', 'high', 'xhigh'];
    return { efforts, defaultEffort: 'high' };
  }

  // 8. GPT-5.0 / 5.1 / o1 / o3 / o4
  if (/(?:gpt-5(?:$|[.-][01]|-mini|-nano|-pro)|(?:^|\/)o[134](?:$|-))/.test(short)) {
    if (/(?:^|-)pro(?:$|-)/.test(short)) {
      return { efforts: ['medium', 'high', 'xhigh'], defaultEffort: 'high' };
    }
    return { efforts: ['low', 'medium', 'high'], defaultEffort: 'high' };
  }

  // 9. Gemini
  if (short.includes('gemini')) {
    if (short.includes('flash-lite') || short.includes('flash_lite')) {
      return { efforts: ['off', 'low', 'medium', 'high'], defaultEffort: 'high' };
    }
    if (/(?:neon|carbon|hydrogen|helium|2[.-]5-pro|3(?:\.[01])?-pro)/.test(short)) {
      const efforts =
        carrierHarness === 'droid'
          ? ['low', 'medium', 'high']
          : ['low', 'medium', 'high', 'xhigh'];
      return { efforts, defaultEffort: 'high' };
    }
    return { efforts: ['low', 'medium', 'high'], defaultEffort: 'high' };
  }

  // 10. DeepSeek / Qwen3-4 / QwQ / GLM-4.6+ / GLM-5 / Kimi-K2+ / MiniMax-M2-3
  if (/(?:deepseek|qwen-?[34]|qwq|glm-(?:4\.[6-9]|5)|kimi-k[2-9]|minimax-m[23])/.test(short)) {
    const alwaysReasoning = /(?:reasoner|-r1(?:$|-)|qwq)/.test(short) || carrierHarness === 'claude';
    const efforts = alwaysReasoning ? ['low', 'medium', 'high'] : ['off', 'low', 'medium', 'high'];
    return { efforts, defaultEffort: 'high' };
  }

  // 11. Unknown fallback by carrier CLI
  if (carrierHarness === 'claude') {
    return { efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high' };
  }
  if (carrierHarness === 'codex') {
    return { efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' };
  }
  return { efforts: ['low', 'medium', 'high'], defaultEffort: 'high' };
}

export const TOOL_CATEGORY_META: Record<string, { label: string; icon: string }> = {
  command: { label: '命令', icon: '' },
  read: { label: '读取', icon: '' },
  edit: { label: '修改', icon: '' },
  search: { label: '搜索', icon: '' },
  wait: { label: '等待', icon: '' },
  collab: { label: '协同', icon: '' },
  plan: { label: '计划', icon: '' },
  question: { label: '提问', icon: '' },
  mcp: { label: 'MCP', icon: '' },
  other: { label: '工具', icon: '' },
};

export interface ResolvedHarnessModels {
  installed: boolean;
  source: string;
  models: ModelCatalogEntry[];
  defaultModel: string;
  defaultEffort: string;
  effortsForModel: (modelId: string) => string[];
}

export function resolveHarnessModels(
  catalogs: StoredHarnessCatalogItem[],
  hostId: string | null | undefined,
  harness: HarnessKind,
  currentModel?: string,
): ResolvedHarnessModels {
  const exact = hostId
    ? catalogs.find((c) => c.hostId === hostId && c.harness === harness)
    : undefined;

  // Gather all non-empty catalogs for this harness across hosts: prefer `exact` first if it has
  // real models, followed by peer hosts ordered by catalog richness (models.length DESC) so a
  // transient 0-model error or partial catalog on one host never hides models discovered elsewhere.
  const nonEmptyForHarness = catalogs
    .filter((c) => c.harness === harness && Array.isArray(c.models) && c.models.length > 0)
    .sort((a, b) => {
      const aExact = hostId && a.hostId === hostId ? 1 : 0;
      const bExact = hostId && b.hostId === hostId ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;
      return (b.models?.length ?? 0) - (a.models?.length ?? 0);
    });

  const primaryCat = nonEmptyForHarness[0] ?? exact ?? catalogs.find((c) => c.harness === harness);
  const baseline = EMERGENCY_BASELINES[harness] ?? EMERGENCY_BASELINES.codex;
  const installed = exact ? exact.installed : (primaryCat ? primaryCat.installed : true);
  const source =
    nonEmptyForHarness.length > 0
      ? (nonEmptyForHarness[0]!.source ?? 'live_rpc')
      : (primaryCat?.source ?? 'pending');

  const rawModels: ModelCatalogEntry[] = [];
  const seenIds = new Set<string>();
  const appendModel = (m: ModelCatalogEntry) => {
    const id = (m?.id ?? '').trim();
    if (!id) return;
    const key = id.toLowerCase();
    if (seenIds.has(key)) return;
    seenIds.add(key);
    rawModels.push({
      ...m,
      id,
      displayName: m.displayName || id,
      efforts: Array.isArray(m.efforts) ? [...m.efforts] : undefined,
    });
  };

  for (const cat of nonEmptyForHarness) {
    for (const m of cat.models) {
      appendModel(m);
    }
  }

  // Enrich Claude (whose local config only lists previously used models) and any empty/stub
  // harness catalog with curated known subscription models so dropdowns are never empty.
  const knownFallback = KNOWN_HARNESS_MODELS[harness] ?? [];
  if (knownFallback.length > 0 && (harness === 'claude' || rawModels.length <= 1)) {
    for (const km of knownFallback) {
      appendModel(km);
    }
  }

  if (rawModels.length === 0 && baseline.model) {
    const inferred = inferModelEffortLadder(baseline.model, harness, undefined, catalogs, hostId);
    rawModels.push({
      id: baseline.model,
      displayName: `${baseline.model} (待拉取)`,
      efforts: inferred.efforts,
      defaultEffort: pickPreferredEffort(inferred.efforts, baseline.effort || inferred.defaultEffort),
      isDefault: true,
    });
  }

  if (
    currentModel &&
    currentModel.trim() &&
    !rawModels.some((m) => m.id.toLowerCase() === currentModel.trim().toLowerCase())
  ) {
    const inferred = inferModelEffortLadder(currentModel, harness, undefined, catalogs, hostId);
    rawModels.unshift({
      id: currentModel,
      displayName: currentModel,
      efforts: inferred.efforts,
      defaultEffort: pickPreferredEffort(inferred.efforts, baseline.effort || inferred.defaultEffort),
    });
  }

  const defaultModel =
    (primaryCat?.defaultModel &&
    rawModels.some((m) => m.id.toLowerCase() === primaryCat.defaultModel!.toLowerCase())
      ? rawModels.find((m) => m.id.toLowerCase() === primaryCat.defaultModel!.toLowerCase())!.id
      : '') ||
    rawModels.find((m) => m.isDefault)?.id ||
    rawModels[0]?.id ||
    baseline.model;

  const defaultEffort =
    primaryCat?.defaultEffort ||
    rawModels.find((m) => m.id === defaultModel)?.defaultEffort ||
    baseline.effort;

  const effortsForModel = (modelId: string): string[] => {
    const hit = matchCatalogEntryById(rawModels, modelId, harness);
    if (hit?.efforts && hit.efforts.length > 0) {
      return hit.efforts;
    }
    return inferModelEffortLadder(modelId, harness, undefined, catalogs, hostId).efforts;
  };

  return {
    installed,
    source,
    models: rawModels,
    defaultModel,
    defaultEffort,
    effortsForModel,
  };
}

export function resolveChannelModels(
  channel: ModelChannelItem | null | undefined,
  currentModel?: string,
  liveCatalogs?: StoredHarnessCatalogItem[],
  hostId?: string | null,
): ResolvedHarnessModels {
  if (!channel) {
    return {
      installed: false,
      source: 'custom_channel',
      models: [],
      defaultModel: '',
      defaultEffort: 'high',
      effortsForModel: () => ['low', 'medium', 'high'],
    };
  }

  const baseline = EMERGENCY_BASELINES[channel.carrierHarness] ?? EMERGENCY_BASELINES.claude;
  const isFactorySub = channel.wireProtocol === 'factory_subscription';
  const liveCatsForCarrier = (liveCatalogs ?? [])
    .filter(
      (c) =>
        c.harness === channel.carrierHarness &&
        Array.isArray(c.models) &&
        c.models.length > 0 &&
        c.source !== 'pending' &&
        c.source !== 'error',
    )
    .sort((a, b) => {
      if (isFactorySub) {
        // For Factory Droid subscriptions, prefer the richest live catalog first (e.g. authenticated
        // host with 77 models) ahead of a sparser local catalog so newer models lead ordering.
        if (b.models.length !== a.models.length) return b.models.length - a.models.length;
      }
      const aExact = hostId && a.hostId === hostId ? 1 : 0;
      const bExact = hostId && b.hostId === hostId ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;
      return b.models.length - a.models.length;
    });

  const liveCat = liveCatsForCarrier[0];
  const isLiveCatAuthoritative =
    Boolean(liveCat?.source) && liveCat?.source !== 'pending' && liveCat?.source !== 'fallback';

  const savedModels = Array.isArray(channel.models) ? channel.models : [];
  const savedDefaultId = savedModels.find((m) => m.isDefault)?.id?.trim() ?? '';
  const savedDefaultLow = savedDefaultId.toLowerCase();

  let rawModels: ModelCatalogEntry[];
  if (isFactorySub) {
    // Union ALL live Droid catalogs across hosts + explicit channel.models + known Droid baselines
    // so configured/entitled models like `deepseek-v4.1-flash-1017` are NEVER wiped by a single host's subset.
    const liveById = new Map<string, { entry: ModelCatalogEntry; authoritative: boolean }>();
    const orderedLiveModels: ModelCatalogEntry[] = [];
    for (const cat of liveCatsForCarrier) {
      const auth = Boolean(cat.source) && cat.source !== 'pending' && cat.source !== 'fallback';
      for (const lm of cat.models) {
        const id = (lm?.id ?? '').trim();
        if (!id) continue;
        const key = id.toLowerCase();
        if (!liveById.has(key)) {
          liveById.set(key, { entry: lm, authoritative: auth });
          orderedLiveModels.push(lm);
        }
      }
    }

    const merged: ModelCatalogEntry[] = [];
    const seen = new Set<string>();

    const toResolvedEntry = (
      id: string,
      saved?: ModelChannelItem['models'][number],
      liveRec?: { entry: ModelCatalogEntry; authoritative: boolean },
    ): ModelCatalogEntry => {
      const liveHit = liveRec?.entry;
      const liveHasAuthEfforts =
        Boolean(liveHit?.efforts && liveHit.efforts.length > 0) &&
        (Boolean(liveRec?.authoritative) || !isLegacyGenericThreeTierEfforts(liveHit?.efforts));
      const savedHasCustomNonLegacy =
        Boolean(saved?.efforts && saved.efforts.length > 0) &&
        !isLegacyGenericThreeTierEfforts(saved?.efforts);
      const inferred =
        liveHasAuthEfforts || savedHasCustomNonLegacy
          ? null
          : inferModelEffortLadder(
              id,
              channel.carrierHarness,
              channel.wireProtocol,
              liveCatalogs,
              hostId,
            );
      const efforts = liveHasAuthEfforts
        ? [...liveHit!.efforts!]
        : savedHasCustomNonLegacy
          ? [...saved!.efforts!]
          : inferred!.efforts;
      const defaultEffort = pickPreferredEffort(
        efforts,
        (liveHasAuthEfforts ? liveHit?.defaultEffort : undefined) ||
          saved?.defaultEffort ||
          inferred?.defaultEffort ||
          baseline.effort,
      );
      const savedDisp = saved?.displayName?.trim() || '';
      const liveDisp = liveHit?.displayName?.trim() || '';
      const displayName =
        savedDisp && (savedDisp.includes('Droid Core') || !liveDisp || liveDisp.toLowerCase() === id.toLowerCase())
          ? savedDisp
          : liveDisp || savedDisp || id;
      return {
        id,
        displayName,
        efforts,
        defaultEffort,
        supportsImageInput: liveHit?.supportsImageInput ?? saved?.supportsImageInput ?? true,
        isDefault: savedDefaultLow ? id.toLowerCase() === savedDefaultLow : Boolean(liveHit?.isDefault ?? saved?.isDefault),
      };
    };

    // 1. Saved channel models first (guarantees channel-pinned models like `deepseek-v4.1-flash-1017`
    // are always present and immediately discoverable)
    for (const sm of savedModels) {
      const id = (sm?.id ?? '').trim();
      if (!id) continue;
      const key = id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(toResolvedEntry(id, sm, liveById.get(key)));
    }

    // 2. All live RPC models discovered across online hosts
    for (const lm of orderedLiveModels) {
      const id = (lm?.id ?? '').trim();
      if (!id) continue;
      const key = id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(toResolvedEntry(id, undefined, liveById.get(key)));
    }

    // 3. Curated Droid baseline entries (ensures critical Droid Core / flagship IDs remain available)
    for (const km of KNOWN_HARNESS_MODELS.droid) {
      const key = km.id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({ ...km, efforts: km.efforts ? [...km.efforts] : undefined, isDefault: false });
    }

    if (savedDefaultLow && !merged.some((m) => m.isDefault)) {
      const savedBase = stripModelDateSnapshotSuffix(savedDefaultLow);
      const fallbackDef = merged.find((m) => stripModelDateSnapshotSuffix(m.id) === savedBase);
      if (fallbackDef) fallbackDef.isDefault = true;
    }

    rawModels = merged;
  } else {
    const channelEntries = savedModels.map((m) => {
      const liveHit = liveCat
        ? matchCatalogEntryById(liveCat.models, m.id, channel.carrierHarness)
        : undefined;
      const hasLiveEfforts =
        Boolean(liveHit?.efforts && liveHit.efforts.length > 0) &&
        (isLiveCatAuthoritative || !isLegacyGenericThreeTierEfforts(liveHit?.efforts));
      const hasCustomNonLegacy =
        Array.isArray(m.efforts) &&
        m.efforts.length > 0 &&
        !isLegacyGenericThreeTierEfforts(m.efforts);
      const inferred =
        hasLiveEfforts || hasCustomNonLegacy
          ? null
          : inferModelEffortLadder(
              m.id,
              channel.carrierHarness,
              channel.wireProtocol,
              liveCatalogs,
              hostId,
            );
      const efforts = hasLiveEfforts
        ? [...liveHit!.efforts!]
        : hasCustomNonLegacy
          ? m.efforts!
          : inferred!.efforts;
      const defaultEffort = pickPreferredEffort(
        efforts,
        (hasLiveEfforts ? liveHit?.defaultEffort : undefined) ||
          m.defaultEffort ||
          inferred?.defaultEffort ||
          baseline.effort,
      );
      return {
        id: m.id,
        displayName: m.displayName || m.id,
        efforts,
        defaultEffort,
        supportsImageInput: m.supportsImageInput,
        isDefault: m.isDefault,
      };
    });

    if (channelEntries.length === 0 && channel.slotMapping) {
      const slotIds = [
        channel.slotMapping.defaultModel,
        channel.slotMapping.opusModel,
        channel.slotMapping.sonnetModel,
        channel.slotMapping.haikuModel,
        channel.slotMapping.smallFastModel,
      ]
        .map((s) => s?.trim() || '')
        .filter(Boolean);
      const seenSlots = new Set<string>();
      for (const sid of slotIds) {
        if (seenSlots.has(sid.toLowerCase())) continue;
        seenSlots.add(sid.toLowerCase());
        const inferred = inferModelEffortLadder(
          sid,
          channel.carrierHarness,
          channel.wireProtocol,
          liveCatalogs,
          hostId,
        );
        channelEntries.push({
          id: sid,
          displayName: sid,
          efforts: inferred.efforts,
          defaultEffort: inferred.defaultEffort,
          supportsImageInput: true,
          isDefault: channelEntries.length === 0,
        });
      }
    }
    rawModels = channelEntries;
  }

  if (
    currentModel &&
    currentModel.trim() &&
    !rawModels.some((m) => m.id.toLowerCase() === currentModel.trim().toLowerCase())
  ) {
    const liveHit = liveCat
      ? matchCatalogEntryById(liveCat.models, currentModel, channel.carrierHarness)
      : undefined;
    const savedHit = savedModels.find(
      (m) => m.id.trim().toLowerCase() === currentModel.trim().toLowerCase(),
    );
    const hasLiveEfforts =
      Boolean(liveHit?.efforts && liveHit.efforts.length > 0) &&
      (isLiveCatAuthoritative || !isLegacyGenericThreeTierEfforts(liveHit?.efforts));
    const inferred = hasLiveEfforts
      ? null
      : inferModelEffortLadder(
          currentModel,
          channel.carrierHarness,
          channel.wireProtocol,
          liveCatalogs,
          hostId,
        );
    const efforts = hasLiveEfforts ? [...liveHit!.efforts!] : inferred!.efforts;
    rawModels.unshift({
      id: currentModel,
      displayName: savedHit?.displayName || liveHit?.displayName || currentModel,
      efforts,
      defaultEffort: pickPreferredEffort(
        efforts,
        (hasLiveEfforts ? liveHit?.defaultEffort : undefined) ||
          savedHit?.defaultEffort ||
          baseline.effort ||
          inferred?.defaultEffort,
      ),
    });
  }

  const slotDefault = channel.slotMapping?.defaultModel?.trim();
  const defaultModel =
    (slotDefault && rawModels.some((m) => m.id === slotDefault) ? slotDefault : '') ||
    rawModels.find((m) => m.isDefault)?.id ||
    rawModels[0]?.id ||
    slotDefault ||
    '';

  const defaultEffort =
    rawModels.find((m) => m.id === defaultModel)?.defaultEffort || baseline.effort;

  const effortsForModel = (modelId: string): string[] => {
    const hit = matchCatalogEntryById(rawModels, modelId, channel.carrierHarness);
    if (hit?.efforts && hit.efforts.length > 0) {
      return hit.efforts;
    }
    return inferModelEffortLadder(
      modelId,
      channel.carrierHarness,
      channel.wireProtocol,
      liveCatalogs,
      hostId,
    ).efforts;
  };

  return {
    installed: Boolean(channel.enabled),
    source: 'custom_channel',
    models: rawModels,
    defaultModel,
    defaultEffort,
    effortsForModel,
  };
}

export function formatModelOptionLabel(entry: ModelCatalogEntry): string {
  const name = entry.displayName?.trim();
  const idLow = entry.id.toLowerCase();
  const nameLow = name?.toLowerCase() ?? '';
  if (
    !name ||
    nameLow === idLow ||
    nameLow.startsWith(`${idLow} `) ||
    nameLow.includes(`(${idLow})`)
  ) {
    return `◎ ${name || entry.id}`;
  }
  return `◎ ${name} (${entry.id})`;
}

export function extractClientCodexDelegation(
  raw: string | undefined,
): { prompt: string; sourceThreadId?: string; formatted: string } | null {
  if (!raw || !/<codex_delegation\b/i.test(raw)) return null;
  const blockMatch = raw.match(/<codex_delegation\b[^>]*>([\s\S]*?)(?:<\/codex_delegation>|$)/i);
  if (!blockMatch) return null;
  const inner = blockMatch[1];
  const srcMatch = inner.match(/<source_thread_id>\s*([^<\s]+)\s*<\/source_thread_id>/i);
  const sourceThreadId = srcMatch?.[1]?.trim() || undefined;
  const inputMatch = inner.match(/<input>([\s\S]*?)(?:<\/input>|$)/i);
  const prompt = (
    inputMatch ? inputMatch[1] : inner.replace(/<source_thread_id>[\s\S]*?<\/source_thread_id>/i, '')
  ).trim();
  if (!prompt) return null;
  const header = sourceThreadId
    ? `> **主控委托任务** · 源会话 \`${sourceThreadId.slice(0, 8)}\``
    : '> **主控委托任务**';
  return {
    prompt,
    sourceThreadId,
    formatted: `${header}\n\n${prompt}`,
  };
}

export function isLegacyBootstrapNoise(msg: { role?: string; text?: string; images?: unknown[] }): boolean {
  if (msg.images && msg.images.length > 0) return false;
  if (msg.role === 'system') return true;
  const text = (msg.text ?? '').trim();
  if (!text) return true;
  if (
    /^You are Codex,\s+an agent based on\b/i.test(text) ||
    /^#\s*AGENTS\.md instructions\b/i.test(text) ||
    /^Skipped AGENTS\.md and skills from an untrusted folder:/i.test(text) ||
    /^<(?:app-context|multi_agent_role|multi_agent_mode|environment_context|codex_apps_client_time_context|codex_internal_context|system-reminder|local-command-caveat|coding_guidelines)\b/i.test(
      text,
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Normalizes live `tool_call` / `tool_result` event payloads from BOTH v0.2.0
 * (`CanonicalToolEventPayload`) and legacy v0.1.0 raw CLI JSON frames so the UI
 * never falls back to raw `JSON.stringify(p)` dumps.
 * Returns null for non-tool Codex items like `userMessage` or `agentMessage`.
 */
function humanizeClientToolSummaryAndCategory(params: {
  lowName: string;
  rawCategory: string;
  rawSummary: string;
  command?: string;
  filePath?: string;
}): { category: string; summary: string } {
  const { lowName, rawCategory, rawSummary, command, filePath } = params;
  if (lowName === 'update_focus') {
    return { category: 'phase', summary: rawSummary };
  }
  if (lowName === 'schedule' || (lowName === 'manage_task' && rawCategory === 'other')) {
    return {
      category: 'wait',
      summary: rawSummary.trim().toLowerCase() === 'schedule' ? '已设置定时唤醒' : rawSummary,
    };
  }
  if (lowName === 'view_image') {
    const base = filePath ? filePath.replace(/\\/g, '/').split('/').pop() || filePath : '';
    return {
      category: 'read',
      summary: base ? `查看图片 · ${base}` : '查看图片',
    };
  }
  if (lowName === 'write_stdin') {
    return {
      category: 'wait',
      summary: rawSummary && rawSummary.toLowerCase() !== 'write_stdin' ? rawSummary : '等待终端命令输出',
    };
  }
  if (
    lowName === 'tool_search' ||
    lowName === 'toolsearch' ||
    /\bALL_TOOLS\b|\btool_search\b|\bToolSearch\b/.test(rawSummary) ||
    (command && /\bALL_TOOLS\b|\btool_search\b|\bToolSearch\b/.test(command))
  ) {
    return {
      category: 'search',
      summary: '检索可用工具',
    };
  }

  // Strip verbose `/.../rtk proxy ` wrappers & multiline Python/Node heredocs on historical rows
  const cmdSource = (command || rawSummary || '').trim();
  const rtkCleaned = cmdSource.replace(/^(?:\S*\/)?rtk\s+proxy\s+/i, '').trim();
  if (rtkCleaned && /<<['"]?[A-Za-z0-9_]+['"]?/.test(rtkCleaned)) {
    const firstToken = (rtkCleaned.split(/\s+/)[0] || '').replace(/^.*\//, '').toLowerCase();
    if (firstToken.startsWith('python') || /python3?\s+-\s*<</.test(rtkCleaned)) {
      return { category: 'command', summary: '执行 Python 内联脚本' };
    }
    if (firstToken === 'node' || firstToken === 'tsx' || /node\s+-\s*<</.test(rtkCleaned)) {
      return { category: 'command', summary: '执行 Node.js 内联脚本' };
    }
  }
  if (rtkCleaned !== cmdSource && rawSummary.includes('rtk proxy')) {
    const singleLine = rtkCleaned.replace(/\s+/g, ' ');
    return {
      category: rawCategory === 'other' ? 'command' : rawCategory,
      summary: singleLine.length > 140 ? `${singleLine.slice(0, 140)}…` : singleLine,
    };
  }

  // Historical bare Codex V8 JS REPL `exec` tool entries without `exec_command`
  if (lowName === 'exec' && rawSummary.trim().toLowerCase() === 'exec') {
    if (filePath) {
      const base = filePath.replace(/\\/g, '/').split('/').pop() || filePath;
      const isImg = /\.(?:png|jpe?g|webp|gif|svg|bmp)$/i.test(base);
      return {
        category: 'read',
        summary: isImg ? `查看图片 · ${base}` : `处理文件 · ${base}`,
      };
    }
    return { category: 'command', summary: '执行内置 JS 脚本' };
  }

  return { category: rawCategory, summary: rawSummary };
}

export function normalizeLiveToolEvent(
  eventType: string,
  rawPayload: Record<string, unknown>,
): CanonicalToolEventPayload | null {
  // Already normalized CanonicalToolEventPayload (cc-host v0.2.0+ / wire-projected v0.7.0)
  if (typeof rawPayload.toolName === 'string' && typeof rawPayload.summary === 'string') {
    const lowName = rawPayload.toolName.trim().toLowerCase().replace(/^default_api:/, '');
    const rawCat = typeof rawPayload.category === 'string' ? rawPayload.category : 'other';
    const cmdVal = typeof rawPayload.command === 'string' ? rawPayload.command : undefined;
    const fpVal = typeof rawPayload.filePath === 'string' ? rawPayload.filePath : undefined;
    const { category: normalizedCat, summary: normalizedSummary } =
      humanizeClientToolSummaryAndCategory({
        lowName,
        rawCategory: rawCat,
        rawSummary: rawPayload.summary,
        command: cmdVal,
        filePath: fpVal,
      });
    return {
      toolName: rawPayload.toolName,
      category: normalizedCat,
      summary: normalizedSummary,
      callId: typeof rawPayload.callId === 'string' ? rawPayload.callId : undefined,
      command: typeof rawPayload.command === 'string' ? rawPayload.command : undefined,
      filePath: typeof rawPayload.filePath === 'string' ? rawPayload.filePath : undefined,
      outputPreview:
        typeof rawPayload.outputPreview === 'string'
          ? rawPayload.outputPreview
          : typeof rawPayload.preview === 'string'
            ? rawPayload.preview
            : undefined,
      exitCode: typeof rawPayload.exitCode === 'number' ? rawPayload.exitCode : undefined,
      isError: Boolean(rawPayload.isError),
      outputOmitted: Boolean(rawPayload.outputOmitted || rawPayload.omitted),
      outputByteSize:
        typeof rawPayload.outputByteSize === 'number'
          ? rawPayload.outputByteSize
          : typeof rawPayload.byteSize === 'number'
            ? rawPayload.byteSize
            : undefined,
      detailEventSeq:
        typeof rawPayload.detailEventSeq === 'number' ? rawPayload.detailEventSeq : undefined,
      todos: Array.isArray(rawPayload.todos)
        ? (rawPayload.todos as CanonicalToolEventPayload['todos'])
        : undefined,
      questions: Array.isArray(rawPayload.questions)
        ? (rawPayload.questions as CanonicalToolEventPayload['questions'])
        : undefined,
      planMarkdown:
        typeof rawPayload.planMarkdown === 'string' ? rawPayload.planMarkdown : undefined,
      additions: typeof rawPayload.additions === 'number' ? rawPayload.additions : undefined,
      deletions: typeof rawPayload.deletions === 'number' ? rawPayload.deletions : undefined,
    };
  }

  // Legacy Codex v0.1.0 `item/started` or `item/completed`
  if (rawPayload.item && typeof rawPayload.item === 'object') {
    const item = rawPayload.item as Record<string, unknown>;
    const lowType = String(item.type ?? '').toLowerCase();
    if (!lowType || ['usermessage', 'user_message', 'agentmessage', 'agent_message', 'reasoning', 'message'].includes(lowType)) {
      return null;
    }
    const toolName = String(item.tool ?? item.name ?? item.type ?? 'tool');
    const cmd = typeof item.parsedCmd === 'string' ? item.parsedCmd : typeof item.command === 'string' ? item.command : undefined;
    const filePath = typeof item.filePath === 'string' ? item.filePath : typeof item.path === 'string' ? item.path : undefined;
    const output = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : typeof item.output === 'string' ? item.output : undefined;
    const exitCode = typeof item.exitCode === 'number' ? item.exitCode : undefined;
    return {
      toolName,
      category: cmd ? 'command' : filePath ? 'edit' : 'other',
      summary: (cmd || filePath || toolName).slice(0, 140),
      callId: typeof item.id === 'string' ? item.id : undefined,
      command: cmd,
      filePath,
      outputPreview: output ? output.slice(0, 800) : undefined,
      exitCode,
      isError: (exitCode !== undefined && exitCode !== 0) || item.status === 'failed',
    };
  }

  // Legacy Claude v0.1.0 `{ tool, input }`
  if (typeof rawPayload.tool === 'string') {
    const inp = (rawPayload.input && typeof rawPayload.input === 'object' ? rawPayload.input : {}) as Record<string, unknown>;
    const cmd = typeof inp.command === 'string' ? inp.command : undefined;
    const filePath =
      typeof inp.file_path === 'string'
        ? inp.file_path
        : typeof inp.path === 'string'
          ? inp.path
          : undefined;
    return {
      toolName: rawPayload.tool,
      category: cmd ? 'command' : /read|view|list/i.test(rawPayload.tool) ? 'read' : /edit|write|patch/i.test(rawPayload.tool) ? 'edit' : 'other',
      summary: (cmd || (filePath ? `${rawPayload.tool} · ${filePath}` : rawPayload.tool)).slice(0, 140),
      command: cmd,
      filePath,
    };
  }

  // Legacy ACP v0.1.0 `{ update: { toolCallId, name, title, kind, rawInput, rawOutput } }`
  if (rawPayload.update && typeof rawPayload.update === 'object') {
    const u = rawPayload.update as Record<string, unknown>;
    const toolName = String(u.name ?? u.kind ?? 'tool');
    const rawIn = (u.rawInput && typeof u.rawInput === 'object' ? u.rawInput : u.args && typeof u.args === 'object' ? u.args : {}) as Record<string, unknown>;
    const cmd = typeof rawIn.CommandLine === 'string' ? rawIn.CommandLine : typeof rawIn.command === 'string' ? rawIn.command : undefined;
    const filePath = typeof rawIn.file_path === 'string' ? rawIn.file_path : typeof rawIn.path === 'string' ? rawIn.path : undefined;
    return {
      toolName,
      category: cmd || u.kind === 'execute' ? 'command' : 'other',
      summary: String(u.title ?? cmd ?? filePath ?? toolName).slice(0, 140),
      callId: typeof u.toolCallId === 'string' ? u.toolCallId : undefined,
      command: cmd,
      filePath,
      outputPreview: typeof u.rawOutput === 'string' ? u.rawOutput.slice(0, 800) : undefined,
      isError: u.status === 'failed' || u.status === 'error',
    };
  }

  // Generic safe concise fallback (still no giant raw JSON dump)
  const fallbackName = String(rawPayload.name ?? rawPayload.tool ?? eventType);
  return {
    toolName: fallbackName,
    category: 'other',
    summary: fallbackName,
    outputPreview: typeof rawPayload.message === 'string' ? rawPayload.message : undefined,
  };
}
