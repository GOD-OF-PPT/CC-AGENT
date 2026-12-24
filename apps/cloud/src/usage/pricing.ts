import type { ChannelModelDef, ModelPricingOverrideRow } from '../db/schema.js';

export interface ModelPricingRate {
  pattern: string;
  displayName: string;
  provider: string;
  inputPricePer1M: number;
  cacheWritePricePer1M: number;
  cacheReadPricePer1M: number;
  outputPricePer1M: number;
  source: 'custom_override' | 'channel_config' | 'public_catalog';
}

export interface PublicPricingPreset {
  pattern: string;
  displayName: string;
  provider: 'anthropic' | 'openai' | 'google' | 'deepseek';
  matchers: string[];
  inputPricePer1M: number;
  cacheWritePricePer1M: number;
  cacheReadPricePer1M: number;
  outputPricePer1M: number;
}

/**
 * Authoritative built-in public API reference rates (USD per 1M tokens) used to compute
 * Subscription Equivalent API Value (`2.A`) and fallback BYOK cost when no custom override
 * or channel model rate is configured.
 */
export const PUBLIC_MODEL_PRICING: PublicPricingPreset[] = [
  // Anthropic Claude family
  {
    pattern: 'claude-opus-4-6',
    displayName: 'Claude Opus 4.5 / 4.6 / 5.x',
    provider: 'anthropic',
    matchers: ['claude-opus-5', 'claude-opus-4-6', 'claude-opus-4.6', 'claude-opus-4-5', 'claude-opus-4.5', 'opus-5', 'opus'],
    inputPricePer1M: 5.0,
    cacheWritePricePer1M: 6.25,
    cacheReadPricePer1M: 0.5,
    outputPricePer1M: 25.0,
  },
  {
    pattern: 'claude-opus-4-0',
    displayName: 'Claude Opus 4.0 / 4.1 / 3',
    provider: 'anthropic',
    matchers: ['claude-opus-4-1', 'claude-opus-4.1', 'claude-opus-4-0', 'claude-opus-4.0', 'claude-3-opus'],
    inputPricePer1M: 15.0,
    cacheWritePricePer1M: 18.75,
    cacheReadPricePer1M: 1.5,
    outputPricePer1M: 75.0,
  },
  {
    pattern: 'claude-sonnet',
    displayName: 'Claude Sonnet 4.x / 5.x',
    provider: 'anthropic',
    matchers: ['claude-sonnet', 'sonnet'],
    inputPricePer1M: 3.0,
    cacheWritePricePer1M: 3.75,
    cacheReadPricePer1M: 0.3,
    outputPricePer1M: 15.0,
  },
  {
    pattern: 'claude-haiku',
    displayName: 'Claude Haiku 4.5 / 3.5',
    provider: 'anthropic',
    matchers: ['claude-haiku', 'haiku'],
    inputPricePer1M: 1.0,
    cacheWritePricePer1M: 1.25,
    cacheReadPricePer1M: 0.1,
    outputPricePer1M: 5.0,
  },
  // OpenAI / Codex family
  {
    pattern: 'gpt-6-codex',
    displayName: 'GPT-5 / GPT-6 / Codex Flagship',
    provider: 'openai',
    matchers: ['gpt-6', 'gpt-5.4', 'gpt-5.3', 'gpt-5.2', 'gpt-5.1', 'gpt-5-codex', 'codex'],
    inputPricePer1M: 2.5,
    cacheWritePricePer1M: 2.5,
    cacheReadPricePer1M: 0.25,
    outputPricePer1M: 10.0,
  },
  {
    pattern: 'gpt-5-mini',
    displayName: 'GPT-5 Mini / o4-mini / 4.1-mini',
    provider: 'openai',
    matchers: ['gpt-5-mini', 'gpt-5-nano', 'o4-mini', 'o3-mini', 'gpt-4.1-mini', 'gpt-4o-mini'],
    inputPricePer1M: 0.4,
    cacheWritePricePer1M: 0.4,
    cacheReadPricePer1M: 0.1,
    outputPricePer1M: 1.6,
  },
  {
    pattern: 'gpt-4.1',
    displayName: 'GPT-4.1 / GPT-5 / o3',
    provider: 'openai',
    matchers: ['gpt-5', 'gpt-4.1', 'gpt-4o', 'o3'],
    inputPricePer1M: 2.0,
    cacheWritePricePer1M: 2.0,
    cacheReadPricePer1M: 0.5,
    outputPricePer1M: 8.0,
  },
  // Google Gemini / Antigravity family (official ai.google.dev/gemini-api/docs/pricing Standard Paid Tier)
  {
    pattern: 'gemini-4-carbon',
    displayName: 'Gemini 4 Carbon / Argon (Flagship Reasoning)',
    provider: 'google',
    matchers: ['gemini-4-carbon', 'gemini4-carbon', 'gemini-4-argon', 'carbon', 'argon'],
    inputPricePer1M: 4.0,
    cacheWritePricePer1M: 4.0,
    cacheReadPricePer1M: 0.2,
    outputPricePer1M: 20.0,
  },
  {
    pattern: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon (Frontier Reasoning)',
    provider: 'google',
    matchers: ['gemini-4-neon', 'gemini4-neon', 'neon'],
    inputPricePer1M: 3.0,
    cacheWritePricePer1M: 3.0,
    cacheReadPricePer1M: 0.15,
    outputPricePer1M: 15.0,
  },
  {
    pattern: 'gemini-pro-orchestrator',
    displayName: 'Antigravity Orchestrator (Carbon + Helium)',
    provider: 'google',
    matchers: ['gemini-pro-orchestrator', 'orchestrator-carbon'],
    inputPricePer1M: 2.4,
    cacheWritePricePer1M: 2.4,
    cacheReadPricePer1M: 0.12,
    outputPricePer1M: 12.0,
  },
  {
    pattern: 'gemini-pro-orchestrator-neon',
    displayName: 'Antigravity Orchestrator (Neon + Helium)',
    provider: 'google',
    matchers: ['gemini-pro-orchestrator-neon', 'orchestrator-neon'],
    inputPricePer1M: 2.0,
    cacheWritePricePer1M: 2.0,
    cacheReadPricePer1M: 0.1,
    outputPricePer1M: 10.0,
  },
  {
    pattern: 'gemini-helium',
    displayName: 'Gemini Helium / Gemini 4 Hydrogen',
    provider: 'google',
    matchers: ['gemini-helium', 'gemini-4-hydrogen', 'gemini4-hydrogen', 'helium', 'hydrogen'],
    inputPricePer1M: 1.5,
    cacheWritePricePer1M: 1.5,
    cacheReadPricePer1M: 0.075,
    outputPricePer1M: 7.5,
  },
  {
    pattern: 'gemini-pro',
    displayName: 'Gemini 3.1 Pro / 2.5 Pro',
    provider: 'google',
    matchers: ['gemini-3.1-pro', 'gemini-3-1-pro', 'gemini-2.5-pro', 'gemini-3', 'gemini-pro'],
    inputPricePer1M: 2.0,
    cacheWritePricePer1M: 2.0,
    cacheReadPricePer1M: 0.2,
    outputPricePer1M: 12.0,
  },
  {
    pattern: 'gemini-flash',
    displayName: 'Gemini 3.8 / 3.6 / 2.5 Flash',
    provider: 'google',
    matchers: ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-2.5-flash', 'gemini-flash', 'flash'],
    inputPricePer1M: 0.75,
    cacheWritePricePer1M: 0.75,
    cacheReadPricePer1M: 0.075,
    outputPricePer1M: 3.75,
  },
  // DeepSeek / DSH family
  {
    pattern: 'deepseek-reasoner',
    displayName: 'DeepSeek R1 / Reasoner',
    provider: 'deepseek',
    matchers: ['deepseek-r1', 'deepseek-reasoner', 'reasoner'],
    inputPricePer1M: 0.55,
    cacheWritePricePer1M: 0.55,
    cacheReadPricePer1M: 0.14,
    outputPricePer1M: 2.19,
  },
  {
    pattern: 'deepseek-v4',
    displayName: 'DeepSeek V3 / V4 / Chat',
    provider: 'deepseek',
    matchers: ['deepseek-v4', 'deepseek-v3', 'deepseek-chat', 'deepseek'],
    inputPricePer1M: 0.27,
    cacheWritePricePer1M: 0.27,
    cacheReadPricePer1M: 0.07,
    outputPricePer1M: 1.1,
  },
];

const HARNESS_FALLBACK_PATTERN: Record<string, string> = {
  claude: 'claude-sonnet',
  codex: 'gpt-6-codex',
  droid: 'claude-opus-4-6',
  antigravity: 'gemini-pro',
  dsh: 'deepseek-v4',
};

export function resolveEffectiveModelPricing(
  model: string,
  harness: string,
  opts?: {
    overrides?: ModelPricingOverrideRow[];
    channelModelDef?: ChannelModelDef | null;
  },
): ModelPricingRate {
  const normModel = (model || '').trim().toLowerCase();
  const overrides = opts?.overrides ?? [];

  // 1. User custom pricing override (exact match first, then longest prefix/substring match)
  if (normModel && overrides.length > 0) {
    let best: ModelPricingOverrideRow | null = null;
    let bestScore = -1;
    for (const ov of overrides) {
      const pat = ov.modelPattern.trim().toLowerCase();
      if (!pat) continue;
      if (pat === normModel) {
        best = ov;
        bestScore = 10_000;
        break;
      }
      if (normModel.startsWith(pat) && pat.length + 1000 > bestScore) {
        best = ov;
        bestScore = pat.length + 1000;
      } else if (normModel.includes(pat) && pat.length > bestScore) {
        best = ov;
        bestScore = pat.length;
      }
    }
    if (best) {
      return {
        pattern: best.modelPattern,
        displayName: best.displayName || best.modelPattern,
        provider: 'custom',
        inputPricePer1M: best.inputPricePer1M,
        cacheWritePricePer1M: best.cacheWritePricePer1M,
        cacheReadPricePer1M: best.cacheReadPricePer1M,
        outputPricePer1M: best.outputPricePer1M,
        source: 'custom_override',
      };
    }
  }

  // 2. Channel-configured explicit model pricing (BYOK channels)
  const chModel = opts?.channelModelDef;
  if (
    chModel &&
    ((typeof chModel.inputPricePer1M === 'number' && chModel.inputPricePer1M > 0) ||
      (typeof chModel.outputPricePer1M === 'number' && chModel.outputPricePer1M > 0))
  ) {
    const inP = Math.max(0, Number(chModel.inputPricePer1M ?? 0));
    const outP = Math.max(0, Number(chModel.outputPricePer1M ?? 0));
    return {
      pattern: chModel.id,
      displayName: chModel.displayName || chModel.id,
      provider: 'channel',
      inputPricePer1M: inP,
      cacheWritePricePer1M: Math.round(inP * 1.25 * 1000) / 1000,
      cacheReadPricePer1M: Math.round(inP * 0.1 * 1000) / 1000,
      outputPricePer1M: outP,
      source: 'channel_config',
    };
  }

  // 3. Built-in public catalog match (check more specific patterns before generic ones)
  if (normModel) {
    // Check legacy Opus 4.0/4.1/3 before generic "opus"
    const ordered = [
      ...PUBLIC_MODEL_PRICING.filter((p) => p.pattern === 'claude-opus-4-0'),
      ...PUBLIC_MODEL_PRICING.filter((p) => p.pattern !== 'claude-opus-4-0'),
    ];
    let bestPreset: PublicPricingPreset | null = null;
    let bestMatchLen = -1;
    for (const preset of ordered) {
      for (const m of preset.matchers) {
        if (normModel.includes(m) && m.length > bestMatchLen) {
          bestPreset = preset;
          bestMatchLen = m.length;
        }
      }
    }
    if (bestPreset) {
      return {
        pattern: bestPreset.pattern,
        displayName: bestPreset.displayName,
        provider: bestPreset.provider,
        inputPricePer1M: bestPreset.inputPricePer1M,
        cacheWritePricePer1M: bestPreset.cacheWritePricePer1M,
        cacheReadPricePer1M: bestPreset.cacheReadPricePer1M,
        outputPricePer1M: bestPreset.outputPricePer1M,
        source: 'public_catalog',
      };
    }
  }

  // 4. Fallback by harness default family
  const fallbackPattern = HARNESS_FALLBACK_PATTERN[(harness || '').toLowerCase()] ?? 'gpt-6-codex';
  const fallback =
    PUBLIC_MODEL_PRICING.find((p) => p.pattern === fallbackPattern) ?? PUBLIC_MODEL_PRICING[0]!;
  return {
    pattern: fallback.pattern,
    displayName: fallback.displayName,
    provider: fallback.provider,
    inputPricePer1M: fallback.inputPricePer1M,
    cacheWritePricePer1M: fallback.cacheWritePricePer1M,
    cacheReadPricePer1M: fallback.cacheReadPricePer1M,
    outputPricePer1M: fallback.outputPricePer1M,
    source: 'public_catalog',
  };
}

export interface TokenCostInput {
  uncachedInputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}

export function computeDualTrackUsd(
  tokens: TokenCostInput,
  billingKind: 'subscription' | 'byok_api',
  rate: ModelPricingRate,
  explicitCliCostUsd?: number | null,
): { actualCostUsd: number; equivalentCostUsd: number } {
  // Never double-bill reasoning tokens on top of outputTokens (OpenAI includes reasoning inside output)
  const billableOutput = Math.max(
    Math.max(0, tokens.outputTokens),
    Math.max(0, tokens.reasoningTokens),
  );
  const formulaUsd =
    (Math.max(0, tokens.uncachedInputTokens) * rate.inputPricePer1M +
      Math.max(0, tokens.cacheWriteTokens) * rate.cacheWritePricePer1M +
      Math.max(0, tokens.cacheReadTokens) * rate.cacheReadPricePer1M +
      billableOutput * rate.outputPricePer1M) /
    1_000_000;

  const hasExplicitCliCost =
    typeof explicitCliCostUsd === 'number' &&
    Number.isFinite(explicitCliCostUsd) &&
    explicitCliCostUsd > 0;

  const equivalentRaw =
    rate.source === 'public_catalog' && hasExplicitCliCost ? explicitCliCostUsd! : formulaUsd;

  const round6 = (v: number) => Math.round(Math.max(0, v) * 1_000_000) / 1_000_000;
  if (billingKind === 'byok_api') {
    const paid = round6(formulaUsd);
    return { actualCostUsd: paid, equivalentCostUsd: paid };
  }
  return {
    actualCostUsd: 0,
    equivalentCostUsd: round6(equivalentRaw),
  };
}
