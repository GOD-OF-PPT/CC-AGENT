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
  low: '推理 · 低',
  medium: '推理 · 中',
  high: '推理 · 高',
  xhigh: '推理 · 极高',
  max: '推理 · Max',
  ultra: '推理 · Ultra',
};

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
    rawModels.push({
      id: baseline.model,
      displayName: `${baseline.model} (待拉取)`,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: baseline.effort,
      isDefault: true,
    });
  }

  if (currentModel && currentModel.trim() && !rawModels.some((m) => m.id === currentModel)) {
    rawModels.unshift({
      id: currentModel,
      displayName: currentModel,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: baseline.effort,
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
    const hit = rawModels.find((m) => m.id === modelId);
    if (hit?.efforts && hit.efforts.length > 0) {
      return hit.efforts;
    }
    return ['low', 'medium', 'high', 'xhigh'];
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
): ResolvedHarnessModels {
  if (!channel) {
    return {
      installed: false,
      source: 'custom_channel',
      models: [],
      defaultModel: '',
      defaultEffort: 'high',
      effortsForModel: () => ['low', 'medium', 'high', 'xhigh'],
    };
  }

  const baseline = EMERGENCY_BASELINES[channel.carrierHarness] ?? EMERGENCY_BASELINES.claude;
  const rawModels: ModelCatalogEntry[] = (channel.models ?? []).map((m) => ({
    id: m.id,
    displayName: m.displayName || m.id,
    efforts: m.efforts && m.efforts.length > 0 ? m.efforts : ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: m.defaultEffort || baseline.effort,
    supportsImageInput: m.supportsImageInput,
    isDefault: m.isDefault,
  }));

  if (currentModel && currentModel.trim() && !rawModels.some((m) => m.id === currentModel)) {
    rawModels.unshift({
      id: currentModel,
      displayName: currentModel,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: baseline.effort,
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
    const hit = rawModels.find((m) => m.id === modelId);
    if (hit?.efforts && hit.efforts.length > 0) {
      return hit.efforts;
    }
    return ['low', 'medium', 'high', 'xhigh'];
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
    return {
      toolName: rawPayload.toolName,
      category: typeof rawPayload.category === 'string' ? rawPayload.category : 'other',
      summary: rawPayload.summary,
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
