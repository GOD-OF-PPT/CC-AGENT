import type { CanonicalToolEventPayload, HarnessKind, ModelCatalogEntry } from '@cc-agent/protocol';
import type { ModelChannelItem, StoredHarnessCatalogItem } from './api';

export const EMERGENCY_BASELINES: Record<HarnessKind, { model: string; effort: string }> = {
  codex: { model: 'gpt-6.2-sol', effort: 'xhigh' },
  claude: { model: 'opus', effort: 'high' },
  droid: { model: 'claude-opus-5-5', effort: 'high' },
  antigravity: { model: 'gemini-4-neon', effort: 'high' },
  dsh: { model: 'deepseek-official/deepseek-v4-flash', effort: 'high' },
  pty: { model: '', effort: '' },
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
      if (hit?.efforts && hit.efforts.length > 0 && !isLegacyGenericThreeTierEfforts(hit.efforts)) {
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
  const fallbackAny = exact ?? catalogs.find((c) => c.harness === harness);

  const baseline = EMERGENCY_BASELINES[harness] ?? EMERGENCY_BASELINES.codex;
  const rawModels = fallbackAny?.models ? [...fallbackAny.models] : [];
  const installed = fallbackAny ? fallbackAny.installed : true;
  const source = fallbackAny?.source ?? 'pending';

  if (rawModels.length === 0 && installed && baseline.model) {
    const inferred = inferModelEffortLadder(baseline.model, harness, undefined, catalogs, hostId);
    rawModels.push({
      id: baseline.model,
      displayName: `${baseline.model} (待拉取)`,
      efforts: inferred.efforts,
      defaultEffort: pickPreferredEffort(inferred.efforts, baseline.effort || inferred.defaultEffort),
      isDefault: true,
    });
  }

  if (currentModel && currentModel.trim() && !rawModels.some((m) => m.id === currentModel)) {
    const inferred = inferModelEffortLadder(currentModel, harness, undefined, catalogs, hostId);
    rawModels.unshift({
      id: currentModel,
      displayName: currentModel,
      efforts: inferred.efforts,
      defaultEffort: pickPreferredEffort(inferred.efforts, baseline.effort || inferred.defaultEffort),
    });
  }

  const defaultModel =
    fallbackAny?.defaultModel ||
    rawModels.find((m) => m.isDefault)?.id ||
    rawModels[0]?.id ||
    baseline.model;

  const defaultEffort =
    fallbackAny?.defaultEffort ||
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
  const rawModels: ModelCatalogEntry[] = (channel.models ?? []).map((m) => {
    const hasCustomNonLegacy =
      Array.isArray(m.efforts) &&
      m.efforts.length > 0 &&
      (isFactorySub || !isLegacyGenericThreeTierEfforts(m.efforts));
    const inferred = hasCustomNonLegacy
      ? null
      : inferModelEffortLadder(m.id, channel.carrierHarness, channel.wireProtocol, liveCatalogs, hostId);
    const efforts = hasCustomNonLegacy ? m.efforts! : inferred!.efforts;
    const defaultEffort = pickPreferredEffort(
      efforts,
      m.defaultEffort || inferred?.defaultEffort || baseline.effort,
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

  if (currentModel && currentModel.trim() && !rawModels.some((m) => m.id === currentModel)) {
    const inferred = inferModelEffortLadder(
      currentModel,
      channel.carrierHarness,
      channel.wireProtocol,
      liveCatalogs,
      hostId,
    );
    rawModels.unshift({
      id: currentModel,
      displayName: currentModel,
      efforts: inferred.efforts,
      defaultEffort: pickPreferredEffort(inferred.efforts, baseline.effort || inferred.defaultEffort),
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
export function normalizeLiveToolEvent(
  eventType: string,
  rawPayload: Record<string, unknown>,
): CanonicalToolEventPayload | null {
  // Already normalized CanonicalToolEventPayload (cc-host v0.2.0+ / wire-projected v0.7.0)
  if (typeof rawPayload.toolName === 'string' && typeof rawPayload.summary === 'string') {
    const lowName = rawPayload.toolName.trim().toLowerCase().replace(/^default_api:/, '');
    const rawCat = typeof rawPayload.category === 'string' ? rawPayload.category : 'other';
    const normalizedCat =
      lowName === 'update_focus'
        ? 'phase'
        : lowName === 'schedule' || (lowName === 'manage_task' && rawCat === 'other')
          ? 'wait'
          : rawCat;
    const normalizedSummary =
      lowName === 'schedule' && rawPayload.summary.trim().toLowerCase() === 'schedule'
        ? '已设置定时唤醒'
        : rawPayload.summary;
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
