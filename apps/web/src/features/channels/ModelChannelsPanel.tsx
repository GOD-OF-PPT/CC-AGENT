import type { ChannelAuthMode, ChannelHeaderEntry, ChannelWireProtocol } from '@cc-agent/protocol';
import { useMemo, useState, type FormEvent } from 'react';
import { useKeyedConfirmArm } from '../../components/ui/ConfirmArm';
import { CheckIcon, RefreshIcon } from '../../components/ui/icons';
import { Badge, Banner, Button, HarnessBadge, StudioSelect } from '../../components/ui/primitives';
import {
  modelChannelsApi,
  type CarrierHarnessKind,
  type ChannelBudgetDef,
  type ChannelModelDef,
  type ChannelProbeResult,
  type ChannelSlotMappingDef,
  type FactoryPoolQuotaSnapshot,
  type HostItem,
  type ModelChannelInput,
  type ModelChannelItem,
} from '../../lib/api';
import { formatQuotaCountdown } from '../../lib/quotaDisplay';

export interface ChannelPresetTemplate {
  id: string;
  label: string;
  subtitle: string;
  name: string;
  wireProtocol: ChannelWireProtocol;
  carrierHarness: CarrierHarnessKind;
  authMode: ChannelAuthMode;
  baseUrl: string;
  models: ChannelModelDef[];
}

export const FACTORY_DROID_SUBSCRIPTION_PRESET: ChannelPresetTemplate = {
  id: 'factory_droid_subscription',
  label: 'Factory Droid 官方订阅账号',
  subtitle: 'fk-... 订阅密钥 · 多号免登出轮换 · Standard + Droid Core 双池',
  name: 'Droid 订阅账号 1',
  wireProtocol: 'factory_subscription',
  carrierHarness: 'droid',
  authMode: 'bearer',
  baseUrl: 'https://api.factory.ai',
  models: [
    { id: 'claude-opus-5-5', displayName: 'Opus 5.5', isDefault: true },
    { id: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5' },
    { id: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol' },
    { id: 'claude-fable-5.2', displayName: 'Fable 5.2' },
    { id: 'deepseek-v4.1-flash-1017', displayName: 'DeepSeek V4.1 Flash 1017 (Droid Core)' },
    { id: 'qwen3.8-max', displayName: 'Qwen 3.8 Max (Droid Core)' },
    { id: 'kimi-k3', displayName: 'Kimi K3 (Droid Core)' },
    { id: 'glm-5.3', displayName: 'GLM-5.3 (Droid Core)' },
  ],
};

export const CHANNEL_PRESETS: ReadonlyArray<ChannelPresetTemplate> = [
  FACTORY_DROID_SUBSCRIPTION_PRESET,
  {
    id: 'anthropic_relay',
    label: 'Anthropic / Claude 中转',
    subtitle: 'Messages API · Claude Code 原生',
    name: 'Claude 第三方中转',
    wireProtocol: 'anthropic_messages',
    carrierHarness: 'claude',
    authMode: 'x_api_key',
    baseUrl: 'https://api.anthropic.com',
    models: [
      { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', isDefault: true },
      { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6' },
      { id: 'claude-haiku-4-5', displayName: 'Claude Haiku 4.5' },
    ],
  },
  {
    id: 'openai_responses',
    label: 'OpenAI / Codex Responses',
    subtitle: 'Responses API · Codex 原生',
    name: 'OpenAI Responses 渠道',
    wireProtocol: 'openai_responses',
    carrierHarness: 'codex',
    authMode: 'bearer',
    baseUrl: 'https://api.openai.com/v1',
    models: [
      { id: 'gpt-5.4', displayName: 'GPT-5.4', isDefault: true },
      { id: 'o3', displayName: 'o3' },
    ],
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    subtitle: 'Chat Completions · 本地桥接',
    name: 'OpenRouter',
    wireProtocol: 'openai_chat_completions',
    carrierHarness: 'claude',
    authMode: 'bearer',
    baseUrl: 'https://openrouter.ai/api/v1',
    models: [
      { id: 'anthropic/claude-sonnet-4', displayName: 'Claude Sonnet 4 (OR)', isDefault: true },
      { id: 'openai/gpt-5', displayName: 'GPT-5 (OR)' },
      { id: 'google/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro (OR)' },
    ],
  },
  {
    id: 'deepseek',
    label: 'DeepSeek / 硅基流动',
    subtitle: 'Chat Completions · 推理思考流',
    name: 'DeepSeek 官方 API',
    wireProtocol: 'openai_chat_completions',
    carrierHarness: 'claude',
    authMode: 'bearer',
    baseUrl: 'https://api.deepseek.com/v1',
    models: [
      { id: 'deepseek-reasoner', displayName: 'DeepSeek Reasoner (R1)', isDefault: true },
      { id: 'deepseek-chat', displayName: 'DeepSeek Chat (V3)' },
    ],
  },
  {
    id: 'glm_coding',
    label: 'GLM Coding Plan',
    subtitle: 'Anthropic 兼容端点',
    name: 'GLM Coding Plan',
    wireProtocol: 'anthropic_messages',
    carrierHarness: 'claude',
    authMode: 'x_api_key',
    baseUrl: 'https://open.bigmodel.cn/api/anthropic',
    models: [
      { id: 'glm-4.7', displayName: 'GLM-4.7', isDefault: true },
      { id: 'glm-4.5-air', displayName: 'GLM-4.5-Air' },
    ],
  },
  {
    id: 'local_ollama',
    label: '本地 Ollama / vLLM',
    subtitle: '免鉴权本地网关 · 宿主机探测',
    name: '本地 Ollama',
    wireProtocol: 'openai_chat_completions',
    carrierHarness: 'claude',
    authMode: 'none',
    baseUrl: 'http://127.0.0.1:11434/v1',
    models: [{ id: 'qwen2.5-coder:32b', displayName: 'Qwen 2.5 Coder 32B', isDefault: true }],
  },
];

export const WIRE_PROTOCOL_LABELS: Record<ChannelWireProtocol, string> = {
  auto: '自动适配 / 全协议兼容（推荐）',
  factory_subscription: 'Factory Droid 官方订阅密钥 (FACTORY_API_KEY)',
  anthropic_messages: 'Anthropic Messages (/v1/messages)',
  openai_responses: 'OpenAI Responses (/v1/responses)',
  openai_chat_completions: 'OpenAI Chat Completions (/chat/completions)',
};

export const WIRE_PROTOCOL_SHORT: Record<ChannelWireProtocol, string> = {
  auto: '全协议自动',
  factory_subscription: 'Droid 官方订阅',
  anthropic_messages: 'Anthropic Messages',
  openai_responses: 'OpenAI Responses',
  openai_chat_completions: 'Chat Completions',
};

export const AUTH_MODE_LABELS: Record<ChannelAuthMode, string> = {
  bearer: 'Bearer Token (Authorization: Bearer)',
  x_api_key: 'x-api-key 请求头',
  none: '免鉴权 (本地 Ollama / vLLM / 内网网关)',
};

const PERIOD_LABELS: Record<NonNullable<ChannelBudgetDef['period']>, string> = {
  daily: '每日',
  weekly: '每周',
  monthly: '每月',
  total: '累计总额',
};

export function describeChannelRouting(
  wireProtocol: ChannelWireProtocol,
  carrierHarness: CarrierHarnessKind,
  authMode: ChannelAuthMode,
  hasCustomHeaders: boolean,
): { bridged: boolean; label: string; detail: string } {
  if (wireProtocol === 'factory_subscription') {
    return {
      bridged: false,
      label: 'CLI 进程级原生订阅',
      detail:
        '仅向该会话的 droid 子进程注入 FACTORY_API_KEY，原生享用该账号的 Standard + Droid Core 双池额度，免登出且同机多账号免 Handoff 原线程秒切',
    };
  }
  if (wireProtocol === 'auto') {
    if (carrierHarness === 'claude') {
      return {
        bridged: false,
        label: '全协议自动适配',
        detail:
          'Claude 模型原生直连 /v1/messages；GPT/Codex 模型走 /v1/responses；其他模型自动经本地桥接走 /chat/completions',
      };
    }
    if (carrierHarness === 'codex') {
      const directOpenAi = authMode === 'bearer' && !hasCustomHeaders;
      return {
        bridged: !directOpenAi,
        label: directOpenAi ? '全协议自动适配' : '全协议自动适配（本地桥接）',
        detail:
          'GPT/Codex 模型直连 /v1/responses；Claude 模型走 /v1/messages；DeepSeek/Qwen/Gemini 等模型自动走 /chat/completions',
      };
    }
    return {
      bridged: true,
      label: '全协议自动适配（本地桥接）',
      detail:
        '按实际选用模型自动匹配 /v1/messages（Claude）、/v1/responses（GPT/Codex）或 /chat/completions（通用模型），零磁盘密钥泄露',
    };
  }
  if (carrierHarness === 'claude') {
    if (wireProtocol === 'anthropic_messages') {
      return {
        bridged: false,
        label: 'CLI 原生直连',
        detail: '通过子进程隔离环境变量直连 Anthropic 兼容端点，零污染 ~/.claude 配置',
      };
    }
    return {
      bridged: true,
      label: '宿主机本地协议桥接',
      detail: 'cc-host 启动 127.0.0.1 随机端口鉴权桥接，将 Claude Code 请求实时互译为目标协议',
    };
  }
  if (carrierHarness === 'codex') {
    if (wireProtocol === 'openai_responses' && authMode === 'bearer' && !hasCustomHeaders) {
      return {
        bridged: false,
        label: 'CLI 原生直连',
        detail: '通过临时 provider 与环境变量注入直连 /v1/responses，不改写 ~/.codex/config.toml',
      };
    }
    return {
      bridged: true,
      label: '宿主机本地协议桥接',
      detail: 'cc-host 启动 127.0.0.1 会话态桥接（支持 previous_response_id 续接与零命令行密钥暴露）',
    };
  }
  if (carrierHarness === 'dsh') {
    return {
      bridged: true,
      label: '宿主机本地协议桥接',
      detail: '通过 cc-host 本地 127.0.0.1 桥接 + 会话态临时 --patch 注入（零磁盘密钥泄露，会话结束自动销毁）',
    };
  }
  // droid
  if (!hasCustomHeaders && authMode !== 'none') {
    return {
      bridged: false,
      label: 'CLI 临时 BYOK 直连',
      detail: '使用会话态 0600 临时 --settings 文件 + 环境变量引用直连，会话结束自动销毁',
    };
  }
  return {
    bridged: true,
    label: '宿主机本地协议桥接',
    detail: '通过 cc-host 本地回环代理注入自定义请求头或免鉴权转发',
  };
}

export interface ModelChannelsPanelProps {
  hosts: HostItem[];
  channels: ModelChannelItem[];
  onChanged: () => Promise<void> | void;
}

export function ModelChannelsPanel({ hosts, channels, onChanged }: ModelChannelsPanelProps) {
  const activeHosts = useMemo(() => hosts.filter((h) => !h.revokedAt), [hosts]);
  const onlineHosts = useMemo(() => activeHosts.filter((h) => h.online), [activeHosts]);
  const legacyOnlineHosts = useMemo(
    () =>
      onlineHosts.filter(
        (h) => Array.isArray(h.capabilities) && !h.capabilities.includes('channels.custom'),
      ),
    [onlineHosts],
  );
  const legacyFactorySubOnlineHosts = useMemo(
    () =>
      onlineHosts.filter(
        (h) =>
          Array.isArray(h.capabilities) &&
          !h.capabilities.includes('channels.factory_subscription'),
      ),
    [onlineHosts],
  );
  const existingFactorySubCount = useMemo(
    () => channels.filter((c) => c.wireProtocol === 'factory_subscription').length,
    [channels],
  );

  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [wireProtocol, setWireProtocol] = useState<ChannelWireProtocol>('auto');
  const [carrierHarness, setCarrierHarness] = useState<CarrierHarnessKind>('claude');
  const [authMode, setAuthMode] = useState<ChannelAuthMode>('bearer');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [clearSavedApiKey, setClearSavedApiKey] = useState(false);
  const [editingMaskedKey, setEditingMaskedKey] = useState('');
  const [editingHeaderKeys, setEditingHeaderKeys] = useState<string[]>([]);
  const [replaceCustomHeaders, setReplaceCustomHeaders] = useState(false);
  const [customHeaders, setCustomHeaders] = useState<ChannelHeaderEntry[]>([]);
  const [models, setModels] = useState<ChannelModelDef[]>([]);
  const [manualModelInput, setManualModelInput] = useState('');
  const [slotMapping, setSlotMapping] = useState<ChannelSlotMappingDef>({});
  const [slotMappingOpen, setSlotMappingOpen] = useState(false);
  const [budgetOpen, setBudgetOpen] = useState(false);
  const [budgetPeriod, setBudgetPeriod] = useState<NonNullable<ChannelBudgetDef['period']>>('monthly');
  const [budgetMaxTokens, setBudgetMaxTokens] = useState('');
  const [budgetMaxCostUsd, setBudgetMaxCostUsd] = useState('');
  const [budgetWarnPercent, setBudgetWarnPercent] = useState('80');
  const [budgetAutoSwitch, setBudgetAutoSwitch] = useState(true);

  const [probeHostId, setProbeHostId] = useState<string>('');
  const [verifyInference, setVerifyInference] = useState(true);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [formProbeBusy, setFormProbeBusy] = useState(false);
  const [probeResult, setProbeResult] = useState<ChannelProbeResult | null>(null);
  const [discoveredFilter, setDiscoveredFilter] = useState('');

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const deleteConfirm = useKeyedConfirmArm(3500);

  function resetForm() {
    setEditingId(null);
    setName('');
    setEnabled(true);
    setWireProtocol('auto');
    setCarrierHarness('claude');
    setAuthMode('bearer');
    setBaseUrl('');
    setApiKey('');
    setClearSavedApiKey(false);
    setEditingMaskedKey('');
    setEditingHeaderKeys([]);
    setReplaceCustomHeaders(false);
    setCustomHeaders([]);
    setModels([]);
    setManualModelInput('');
    setSlotMapping({});
    setSlotMappingOpen(false);
    setBudgetOpen(false);
    setBudgetPeriod('monthly');
    setBudgetMaxTokens('');
    setBudgetMaxCostUsd('');
    setBudgetWarnPercent('80');
    setBudgetAutoSwitch(true);
    setProbeResult(null);
    setDiscoveredFilter('');
  }

  function openCreateWithPreset(preset?: ChannelPresetTemplate) {
    resetForm();
    if (preset) {
      setName(preset.name);
      setWireProtocol(preset.wireProtocol);
      setCarrierHarness(preset.carrierHarness);
      setAuthMode(preset.authMode);
      setBaseUrl(preset.baseUrl);
      setModels(preset.models.map((m) => ({ ...m })));
    }
    setProbeHostId(onlineHosts[0]?.id ?? 'cloud');
    setError(null);
    setNotice(null);
    setFormOpen(true);
  }

  function openEditChannel(ch: ModelChannelItem) {
    resetForm();
    setEditingId(ch.id);
    setName(ch.name);
    setEnabled(ch.enabled);
    setWireProtocol(ch.wireProtocol);
    setCarrierHarness(ch.carrierHarness);
    setAuthMode(ch.authMode);
    setBaseUrl(ch.baseUrl);
    setEditingMaskedKey(ch.apiKeyMasked || '');
    setEditingHeaderKeys(ch.customHeaderKeys ?? []);
    setModels((ch.models ?? []).map((m) => ({ ...m })));
    const sm = ch.slotMapping ?? {};
    setSlotMapping({ ...sm });
    setSlotMappingOpen(Boolean(sm.opusModel || sm.sonnetModel || sm.haikuModel));
    const hasBudget = Boolean(ch.budget?.maxTokens || ch.budget?.maxCostUsd);
    setBudgetOpen(hasBudget);
    setBudgetPeriod(ch.budget?.period ?? 'monthly');
    setBudgetMaxTokens(ch.budget?.maxTokens ? String(ch.budget.maxTokens) : '');
    setBudgetMaxCostUsd(ch.budget?.maxCostUsd ? String(ch.budget.maxCostUsd) : '');
    setBudgetWarnPercent(String(ch.budget?.warnAtPercent ?? 80));
    setBudgetAutoSwitch(ch.budget?.autoSwitchOnExceed ?? true);
    setProbeHostId(onlineHosts[0]?.id ?? 'cloud');
    setError(null);
    setNotice(null);
    setFormOpen(true);
  }

  function openCreateFactoryDroidAccount() {
    openCreateWithPreset({
      ...FACTORY_DROID_SUBSCRIPTION_PRESET,
      name: `Droid 订阅账号 ${existingFactorySubCount + 1}`,
    });
  }

  function applyPresetToCurrentForm(preset: ChannelPresetTemplate) {
    if (!name.trim() || preset.wireProtocol === 'factory_subscription') {
      setName(
        preset.wireProtocol === 'factory_subscription'
          ? `Droid 订阅账号 ${existingFactorySubCount + 1}`
          : preset.name,
      );
    }
    setWireProtocol(preset.wireProtocol);
    setCarrierHarness(preset.carrierHarness);
    setAuthMode(preset.authMode);
    setBaseUrl(preset.baseUrl);
    if (models.length === 0 || preset.wireProtocol === 'factory_subscription') {
      setModels(preset.models.map((m) => ({ ...m })));
    }
    setProbeResult(null);
  }

  function addManualModel() {
    const cleanId = manualModelInput.trim();
    if (!cleanId) return;
    setModels((prev) => {
      if (prev.some((m) => m.id === cleanId)) return prev;
      const isFirst = prev.length === 0;
      return [...prev, { id: cleanId, displayName: cleanId, isDefault: isFirst }];
    });
    setManualModelInput('');
  }

  function importDiscoveredModel(id: string, displayName?: string) {
    setModels((prev) => {
      if (prev.some((m) => m.id === id)) return prev;
      const isFirst = prev.length === 0;
      return [...prev, { id, displayName: displayName || id, isDefault: isFirst }];
    });
  }

  function importAllFilteredDiscovered(entries: Array<{ id: string; displayName?: string }>) {
    if (entries.length === 0) return;
    setModels((prev) => {
      const existing = new Set(prev.map((m) => m.id));
      const next = [...prev];
      for (const e of entries) {
        if (existing.has(e.id)) continue;
        existing.add(e.id);
        next.push({
          id: e.id,
          displayName: e.displayName || e.id,
          isDefault: next.length === 0,
        });
      }
      return next.slice(0, 200);
    });
  }

  function markDefaultModel(modelId: string) {
    setModels((prev) => prev.map((m) => ({ ...m, isDefault: m.id === modelId })));
  }

  function updateModelPrice(modelId: string, field: 'inputPricePer1M' | 'outputPricePer1M', raw: string) {
    const trimmed = raw.trim();
    const parsed = trimmed === '' ? undefined : Number(trimmed);
    setModels((prev) =>
      prev.map((m) =>
        m.id === modelId
          ? {
              ...m,
              [field]: parsed !== undefined && Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined,
            }
          : m,
      ),
    );
  }

  function removeModel(modelId: string) {
    setModels((prev) => {
      const filtered = prev.filter((m) => m.id !== modelId);
      if (filtered.length > 0 && !filtered.some((m) => m.isDefault)) {
        filtered[0] = { ...filtered[0]!, isDefault: true };
      }
      return filtered;
    });
  }

  async function handleProbeForm() {
    if (!baseUrl.trim()) {
      setError('请先填写渠道 Base URL 再执行探测');
      return;
    }
    setFormProbeBusy(true);
    setError(null);
    setProbeResult(null);
    try {
      const validHeaders = customHeaders.filter((h) => h.key.trim().length > 0);
      const primaryModel =
        models.find((m) => m.isDefault)?.id || models[0]?.id || manualModelInput.trim() || undefined;
      const rawRes = await modelChannelsApi.probe({
        ...(editingId ? { channelId: editingId } : {}),
        preferredHostId: probeHostId || undefined,
        wireProtocol,
        carrierHarness,
        authMode,
        baseUrl: baseUrl.trim(),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        ...(validHeaders.length > 0 ? { customHeaders: validHeaders } : {}),
        testModel: primaryModel,
        verifyInference,
      });
      const discovered = Array.isArray(rawRes?.discoveredModels) ? rawRes.discoveredModels : [];
      const res: ChannelProbeResult = { ...rawRes, discoveredModels: discovered };
      setProbeResult(res);
      if (res.ok && discovered.length > 0 && (models.length === 0 || wireProtocol === 'factory_subscription')) {
        setModels(
          discovered.slice(0, wireProtocol === 'factory_subscription' ? 40 : 12).map((m, idx) => ({
            id: m.id,
            displayName: m.displayName || m.id,
            efforts: m.efforts,
            defaultEffort: m.defaultEffort,
            supportsImageInput: m.supportsImageInput,
            isDefault: Boolean(m.isDefault) || idx === 0,
          })),
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '渠道探测失败');
    } finally {
      setFormProbeBusy(false);
    }
  }

  async function handleQuickProbeCard(ch: ModelChannelItem) {
    setProbingId(ch.id);
    setError(null);
    setNotice(null);
    try {
      const res = await modelChannelsApi.probe({
        channelId: ch.id,
        preferredHostId: onlineHosts[0]?.id,
        testModel: ch.models.find((m) => m.isDefault)?.id || ch.models[0]?.id,
        verifyInference: true,
      });
      const discovered = Array.isArray(res?.discoveredModels) ? res.discoveredModels : [];
      if (res.ok) {
        setNotice(
          ch.wireProtocol === 'factory_subscription'
            ? `账号「${ch.name}」密钥有效 · 耗时 ${res.latencyMs}ms${res.inferencePreview ? ` · ${res.inferencePreview}` : ''}`
            : `渠道「${ch.name}」连通正常 · 耗时 ${res.latencyMs}ms · 发现 ${discovered.length} 个模型${res.inferenceOk ? ' · 1-token 推理握手通过' : ''}`,
        );
      } else {
        setError(`渠道「${ch.name}」探测未通过：${res.error || '未知错误'}`);
      }
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : '渠道探测请求失败');
    } finally {
      setProbingId(null);
    }
  }

  async function handleToggleChannelEnabled(ch: ModelChannelItem) {
    setError(null);
    try {
      await modelChannelsApi.update(ch.id, { enabled: !ch.enabled });
      setNotice(`已${!ch.enabled ? '启用' : '停用'}渠道「${ch.name}」`);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新渠道状态失败');
    }
  }

  async function handleSaveForm(e: FormEvent) {
    e.preventDefault();
    const isFactorySub = wireProtocol === 'factory_subscription';
    const effectiveBaseUrl = baseUrl.trim() || (isFactorySub ? 'https://api.factory.ai' : '');
    if (!name.trim() || !effectiveBaseUrl) {
      setError('请填写渠道名称与 Base URL');
      return;
    }
    if (isFactorySub && !editingId && !apiKey.trim()) {
      setError('请粘贴该 Droid 订阅账号的 Factory API Key (fk-...)');
      return;
    }
    let finalModels = [...models];
    if (manualModelInput.trim() && !finalModels.some((m) => m.id === manualModelInput.trim())) {
      finalModels.push({
        id: manualModelInput.trim(),
        displayName: manualModelInput.trim(),
        isDefault: finalModels.length === 0,
      });
    }
    if (!isFactorySub && finalModels.length === 0) {
      setError('请至少添加或导入 1 个可用模型 ID');
      return;
    }
    if (finalModels.length > 0 && !finalModels.some((m) => m.isDefault)) {
      finalModels = finalModels.map((m, idx) => ({ ...m, isDefault: idx === 0 }));
    }

    const maxTokNum = budgetMaxTokens.trim() ? Number(budgetMaxTokens.trim()) : null;
    const maxUsdNum = budgetMaxCostUsd.trim() ? Number(budgetMaxCostUsd.trim()) : null;
    const warnNum = Number(budgetWarnPercent.trim() || '80');

    const budget: ChannelBudgetDef = {
      period: budgetPeriod,
      maxTokens: maxTokNum && Number.isFinite(maxTokNum) && maxTokNum > 0 ? Math.round(maxTokNum) : null,
      maxCostUsd: maxUsdNum && Number.isFinite(maxUsdNum) && maxUsdNum > 0 ? maxUsdNum : null,
      warnAtPercent: Number.isFinite(warnNum) ? Math.min(100, Math.max(1, Math.round(warnNum))) : 80,
      autoSwitchOnExceed: budgetAutoSwitch,
    };

    const validHeaders = customHeaders
      .map((h) => ({ key: h.key.trim(), value: h.value }))
      .filter((h) => h.key.length > 0);

    const payload: Partial<ModelChannelInput> = {
      name: name.trim(),
      enabled,
      wireProtocol,
      carrierHarness: isFactorySub ? 'droid' : carrierHarness,
      authMode: isFactorySub ? 'bearer' : authMode,
      baseUrl: effectiveBaseUrl,
      models: finalModels,
      slotMapping:
        !isFactorySub && carrierHarness === 'claude'
          ? {
              defaultModel: finalModels.find((m) => m.isDefault)?.id || finalModels[0]?.id,
              ...(slotMapping.opusModel?.trim() ? { opusModel: slotMapping.opusModel.trim() } : {}),
              ...(slotMapping.sonnetModel?.trim() ? { sonnetModel: slotMapping.sonnetModel.trim() } : {}),
              ...(slotMapping.haikuModel?.trim()
                ? {
                    haikuModel: slotMapping.haikuModel.trim(),
                    smallFastModel: slotMapping.haikuModel.trim(),
                  }
                : {}),
            }
          : {},
      budget,
    };

    if (!editingId) {
      if (authMode !== 'none' && apiKey.trim()) {
        payload.apiKey = apiKey.trim();
      }
      if (validHeaders.length > 0) {
        payload.customHeaders = validHeaders;
      }
    } else {
      if (authMode === 'none' || clearSavedApiKey) {
        payload.apiKey = null;
      } else if (apiKey.trim()) {
        payload.apiKey = apiKey.trim();
      }
      if (replaceCustomHeaders || validHeaders.length > 0 || editingHeaderKeys.length === 0) {
        if (replaceCustomHeaders || validHeaders.length > 0) {
          payload.customHeaders = validHeaders;
        }
      }
    }

    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      if (editingId) {
        await modelChannelsApi.update(editingId, payload);
        setNotice(`已更新自定义模型渠道「${name.trim()}」`);
      } else {
        await modelChannelsApi.create(payload as ModelChannelInput);
        setNotice(`已添加自定义模型渠道「${name.trim()}」，现在可在输入框模型选择器左侧直接切换使用`);
      }
      setFormOpen(false);
      resetForm();
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存模型渠道失败');
    } finally {
      setSaving(false);
    }
  }

  const isFactorySubForm = wireProtocol === 'factory_subscription';
  const formRouting = describeChannelRouting(
    wireProtocol,
    isFactorySubForm ? 'droid' : carrierHarness,
    isFactorySubForm ? 'bearer' : authMode,
    !isFactorySubForm &&
      (customHeaders.some((h) => h.key.trim().length > 0) ||
        (!replaceCustomHeaders && editingHeaderKeys.length > 0)),
  );

  const renderFactoryPoolRow = (label: string, pool: FactoryPoolQuotaSnapshot) => {
    const tone = pool.exhausted ? 'var(--red)' : pool.warning ? 'var(--amber)' : 'var(--green)';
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
    const cd = formatQuotaCountdown(pool.primaryResetAt);
    return (
      <div key={label} style={{ display: 'grid', gap: 3 }}>
        <div className="v3-channel-budget-meta mono">
          <span>
            <strong>{label}</strong>
            {parts.length > 0 ? ` · ${parts.join(' · ')}` : ''}
            {cd && cd !== '即将重置' ? ` · ${cd}后重置` : ''}
          </span>
          <span style={{ color: tone, fontWeight: 600 }}>
            {pool.exhausted ? '已耗尽' : `剩余 ${pool.effectiveRemainingPct}%`}
          </span>
        </div>
        <div className="v3-channel-budget-bar">
          <div
            style={{
              width: `${Math.min(100, Math.max(0, pool.exhausted ? 100 : pool.effectiveUsedPct))}%`,
              height: '100%',
              background: tone,
            }}
          />
        </div>
      </div>
    );
  };

  const probeDiscoveredModels = useMemo(
    () => (Array.isArray(probeResult?.discoveredModels) ? probeResult.discoveredModels : []),
    [probeResult],
  );

  const filteredDiscovered = useMemo(() => {
    if (probeDiscoveredModels.length === 0) return [];
    const q = discoveredFilter.trim().toLowerCase();
    if (!q) return probeDiscoveredModels;
    return probeDiscoveredModels.filter(
      (m) => m.id.toLowerCase().includes(q) || (m.displayName && m.displayName.toLowerCase().includes(q)),
    );
  }, [probeDiscoveredModels, discoveredFilter]);

  return (
    <div className="v3-channels-panel">
      <div className="v3-channels-head">
        <div>
          <div className="v3-settings-group-title" style={{ margin: 0 }}>
            自定义模型渠道（BYOK 订阅 / 第三方中转 / 本地网关）
          </div>
          <div style={{ fontSize: 12, color: 'var(--quiet)', marginTop: 3 }}>
            密钥经云端 AES-256-GCM 加密存储，运行时仅注入子进程内存环境变量与会话态本地桥接，零污染本机 CLI 配置文件。
          </div>
        </div>
        {!formOpen && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button type="button" size="sm" variant="primary" onClick={() => openCreateWithPreset()}>
              + 添加自定义渠道
            </Button>
            <Button type="button" size="sm" variant="default" onClick={openCreateFactoryDroidAccount}>
              + 添加 Droid 订阅账号
            </Button>
          </div>
        )}
      </div>

      {legacyOnlineHosts.length > 0 && (
        <Banner tone="amber">
          检测到在线宿主机（{legacyOnlineHosts.map((h) => h.name).join('、')}）尚未升级至支持自定义渠道的{' '}
          <code className="mono">cc-host v0.4.0+</code>，请重新编译或更新宿主机守护进程后再派发自定义渠道会话。
        </Banner>
      )}

      {(existingFactorySubCount > 0 || isFactorySubForm) && legacyFactorySubOnlineHosts.length > 0 && (
        <Banner tone="amber">
          密钥保存与 <code className="mono">Standard / Droid Core</code> 双池配额监控立即可用；若要使用新账号直接派发 Droid 会话，请稍后前往「设置 → 宿主机」复制一键升级命令，将{' '}
          {legacyFactorySubOnlineHosts.map((h) => h.name).join('、')} 升级至{' '}
          <code className="mono">cc-host v0.4.15+</code>。
        </Banner>
      )}

      {error && <Banner tone="error">{error}</Banner>}
      {notice && <Banner tone="green">{notice}</Banner>}

      {!formOpen && channels.length === 0 && (
        <div className="v3-settings-group" style={{ padding: 14 }}>
          <div style={{ fontSize: 12.5, color: 'var(--dim)', marginBottom: 10 }}>
            尚未添加自定义模型渠道。选择下方常用预设模板可一键带入协议与推荐配置：
          </div>
          <div className="v3-channel-preset-grid">
            {CHANNEL_PRESETS.map((p) => (
              <button
                key={p.id}
                type="button"
                className="v3-channel-preset-card"
                onClick={() => openCreateWithPreset(p)}
              >
                <span className="v3-channel-preset-title">{p.label}</span>
                <span className="v3-channel-preset-sub">{p.subtitle}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Existing Channels List (hidden while focused form sub-view is active so editor always opens in-viewport) */}
      {!formOpen && channels.length > 0 && (
        <div className="v3-channel-card-list">
          {channels.map((ch) => {
            const routing = describeChannelRouting(
              ch.wireProtocol,
              ch.carrierHarness,
              ch.authMode,
              ch.customHeaderKeys.length > 0,
            );
            const defaultModel = ch.models.find((m) => m.isDefault)?.id || ch.models[0]?.id || '未配置模型';
            const hasSoftBudget = Boolean(ch.budget?.maxTokens || ch.budget?.maxCostUsd);
            const budgetPct = ch.usageSummary?.budgetUsedPercent;
            const budgetTone =
              ch.usageSummary?.status === 'exhausted'
                ? 'var(--red)'
                : ch.usageSummary?.status === 'warning'
                  ? 'var(--amber)'
                  : 'var(--green)';

            return (
              <div
                key={ch.id}
                className={`v3-channel-card ${!ch.enabled ? 'is-disabled' : ''}`}
                data-testid={`channel-card-${ch.slug}`}
              >
                <div className="v3-channel-card-top">
                  <div className="v3-channel-card-title-row">
                    <strong style={{ fontSize: 13.5, color: 'var(--ink)' }}>{ch.name}</strong>
                    <HarnessBadge kind={ch.carrierHarness} />
                    <Badge tone="blue">{WIRE_PROTOCOL_SHORT[ch.wireProtocol]}</Badge>
                    <Badge tone={routing.bridged ? 'purple' : 'green'}>{routing.label}</Badge>
                    {!ch.enabled && <Badge>已停用</Badge>}
                    {ch.lastProbeOk === true && <Badge tone="green">连通正常</Badge>}
                    {ch.lastProbeOk === false && <Badge tone="red">探测异常</Badge>}
                  </div>
                  <div className="v3-channel-card-actions">
                    <button
                      type="button"
                      className="cc-mini-btn"
                      onClick={() => void handleToggleChannelEnabled(ch)}
                    >
                      {ch.enabled ? '停用' : '启用'}
                    </button>
                    <button
                      type="button"
                      className="cc-mini-btn"
                      disabled={probingId === ch.id}
                      onClick={() => void handleQuickProbeCard(ch)}
                    >
                      <RefreshIcon size={11} className={probingId === ch.id ? 'v3-spin-icon' : ''} />{' '}
                      {probingId === ch.id ? '探测中…' : '测试连通'}
                    </button>
                    <button
                      type="button"
                      className="cc-mini-btn"
                      onClick={() => openEditChannel(ch)}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      className={`cc-mini-btn ${deleteConfirm.armedKey === ch.id ? 'v3-inline-confirm-danger' : 'cc-mini-btn-danger'}`}
                      onClick={() =>
                        deleteConfirm.trigger(ch.id, async () => {
                          await modelChannelsApi.remove(ch.id);
                          setNotice(`已删除渠道「${ch.name}」`);
                          if (editingId === ch.id) {
                            setFormOpen(false);
                            resetForm();
                          }
                          await onChanged();
                        })
                      }
                    >
                      {deleteConfirm.armedKey === ch.id ? '确认删除？' : '删除'}
                    </button>
                  </div>
                </div>

                <div className="v3-channel-card-meta mono">
                  <span>{ch.baseUrl}</span>
                  <span>·</span>
                  <span>
                    {ch.authMode === 'none'
                      ? '免鉴权'
                      : ch.hasApiKey
                        ? `密钥 ${ch.apiKeyMasked}`
                        : '未配置密钥'}
                  </span>
                  {ch.customHeaderKeys.length > 0 && (
                    <>
                      <span>·</span>
                      <span>请求头 {ch.customHeaderKeys.join(', ')}</span>
                    </>
                  )}
                  <span>·</span>
                  <span>
                    {ch.models.length} 个模型（默认 {defaultModel}）
                  </span>
                </div>

                {ch.wireProtocol === 'factory_subscription' && ch.usageSummary?.factoryPools && (
                  <div className="v3-channel-budget-strip" style={{ display: 'grid', gap: 6 }}>
                    {ch.usageSummary.factoryPools.accountEmail && (
                      <div style={{ fontSize: 11.5, color: 'var(--dim)' }} className="mono">
                        绑定账号：{ch.usageSummary.factoryPools.accountEmail}
                        {ch.usageSummary.factoryPools.orgName
                          ? ` (${ch.usageSummary.factoryPools.orgName})`
                          : ''}
                      </div>
                    )}
                    {renderFactoryPoolRow('Standard 池 (Claude/GPT)', ch.usageSummary.factoryPools.standard)}
                    {renderFactoryPoolRow('Droid Core 池 (DeepSeek/Qwen)', ch.usageSummary.factoryPools.core)}
                  </div>
                )}

                {(hasSoftBudget || (ch.usageSummary && ch.usageSummary.sessions > 0)) && (
                  <div className="v3-channel-budget-strip">
                    <div className="v3-channel-budget-meta mono">
                      <span>
                        {PERIOD_LABELS[ch.usageSummary.period] ?? '周期'}用量：{ch.usageSummary.sessions} 会话 ·{' '}
                        {ch.usageSummary.totalTokens.toLocaleString()} tokens
                        {ch.usageSummary.estimatedCostUsd > 0
                          ? ` · 预估 $${ch.usageSummary.estimatedCostUsd.toFixed(4)}`
                          : ''}
                      </span>
                      {budgetPct !== null && (
                        <span style={{ color: budgetTone, fontWeight: 600 }}>
                          软预算已用 {Math.round(budgetPct)}%
                        </span>
                      )}
                    </div>
                    {budgetPct !== null && (
                      <div className="v3-channel-budget-bar">
                        <div
                          style={{
                            width: `${Math.min(100, Math.max(0, budgetPct))}%`,
                            height: '100%',
                            background: budgetTone,
                          }}
                        />
                      </div>
                    )}
                  </div>
                )}

                {ch.lastProbeOk === false && ch.lastProbeError && (
                  <div className="v3-channel-probe-error">上次探测失败：{ch.lastProbeError}</div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Add / Edit Channel Form */}
      {formOpen && (
        <form className="v3-channel-form-card" onSubmit={(e) => void handleSaveForm(e)}>
          <div className="v3-channel-form-head">
            <strong style={{ fontSize: 13.5, color: 'var(--ink)' }}>
              {editingId ? '编辑自定义模型渠道' : '新建自定义模型渠道'}
            </strong>
            <button
              type="button"
              className="cc-mini-btn"
              onClick={() => {
                setFormOpen(false);
                resetForm();
              }}
            >
              ← 返回渠道列表
            </button>
          </div>

          {/* Preset Quick-Fill Strip */}
          <div>
            <div className="cc-label" style={{ marginBottom: 6 }}>
              一键套用预设模板
            </div>
            <div className="v3-channel-preset-chips">
              {CHANNEL_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className="cc-mini-btn"
                  onClick={() => applyPresetToCurrentForm(p)}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          <div className="v3-channel-form-grid-2">
            <label className="cc-field">
              <span className="cc-label">
                {isFactorySubForm ? '订阅账号名称' : '渠道显示名称'}
              </span>
              <input
                className="cc-input"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={
                  isFactorySubForm
                    ? '例如：Droid 订阅账号 1 / Droid 订阅账号 2'
                    : '例如：OpenRouter / DeepSeek / 公司内部 Claude 网关'
                }
              />
            </label>
            <label className="cc-field">
              <span className="cc-label">
                {isFactorySubForm ? 'Factory API 地址（默认即可）' : 'Base URL'}
              </span>
              <input
                className="cc-input mono"
                required
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder={isFactorySubForm ? 'https://api.factory.ai' : 'https://api.example.com/v1'}
              />
            </label>
          </div>

          <div className="v3-channel-form-grid-3">
            <div className="cc-field">
              <span className="cc-label">上游接口协议 (Wire Protocol)</span>
              <StudioSelect
                ariaLabel="上游接口协议"
                value={wireProtocol}
                onChange={(val) => {
                  const nextProto = val as ChannelWireProtocol;
                  setWireProtocol(nextProto);
                  if (nextProto === 'factory_subscription') {
                    setCarrierHarness('droid');
                    setAuthMode('bearer');
                    if (!baseUrl.trim() || !baseUrl.includes('factory.ai')) {
                      setBaseUrl('https://api.factory.ai');
                    }
                    if (models.length === 0) {
                      setModels(FACTORY_DROID_SUBSCRIPTION_PRESET.models.map((m) => ({ ...m })));
                    }
                  } else if (nextProto === 'anthropic_messages' && authMode === 'bearer' && !editingId && !apiKey) {
                    setAuthMode('x_api_key');
                  } else if (nextProto !== 'anthropic_messages' && authMode === 'x_api_key' && !editingId && !apiKey) {
                    setAuthMode('bearer');
                  }
                }}
                options={[
                  { value: 'auto', label: WIRE_PROTOCOL_LABELS.auto },
                  { value: 'factory_subscription', label: WIRE_PROTOCOL_LABELS.factory_subscription },
                  { value: 'anthropic_messages', label: WIRE_PROTOCOL_LABELS.anthropic_messages },
                  { value: 'openai_responses', label: WIRE_PROTOCOL_LABELS.openai_responses },
                  { value: 'openai_chat_completions', label: WIRE_PROTOCOL_LABELS.openai_chat_completions },
                ]}
              />
            </div>

            <div className="cc-field">
              <span className="cc-label">承载执行器 CLI (Carrier Harness)</span>
              <StudioSelect
                ariaLabel="承载执行器 CLI"
                value={isFactorySubForm ? 'droid' : carrierHarness}
                disabled={isFactorySubForm}
                onChange={(val) => setCarrierHarness(val as CarrierHarnessKind)}
                options={[
                  { value: 'claude', label: 'Claude Code (claude)' },
                  { value: 'codex', label: 'Codex CLI (codex)' },
                  { value: 'droid', label: 'Factory Droid (droid)' },
                  { value: 'dsh', label: 'DeepSeek Harness (dsh)' },
                ]}
              />
            </div>

            <div className="cc-field">
              <span className="cc-label">鉴权模式</span>
              <StudioSelect
                ariaLabel="鉴权模式"
                value={isFactorySubForm ? 'bearer' : authMode}
                disabled={isFactorySubForm}
                onChange={(val) => setAuthMode(val as ChannelAuthMode)}
                options={[
                  { value: 'bearer', label: AUTH_MODE_LABELS.bearer },
                  { value: 'x_api_key', label: AUTH_MODE_LABELS.x_api_key },
                  { value: 'none', label: AUTH_MODE_LABELS.none },
                ]}
              />
            </div>
          </div>

          <div className="v3-channel-routing-banner">
            <Badge tone={formRouting.bridged ? 'purple' : 'green'}>{formRouting.label}</Badge>
            <span>{formRouting.detail}</span>
          </div>

          {isFactorySubForm && (
            <Banner tone="info">
              前往 <code className="mono">https://app.factory.ai/settings/api-keys</code> 为每个 Droid 订阅账号生成一个{' '}
              <code className="mono">fk-...</code> 密钥并粘贴到下方。添加 2 个账号后，不仅可在模型选择器随时免 Handoff 秒切，Standard 耗尽时还会自动按「账号 2 Standard → Droid Core 开源池」顺序容灾。
            </Banner>
          )}

          {(isFactorySubForm || authMode !== 'none') && (
            <div className="v3-channel-form-grid-2">
              <label className="cc-field">
                <span className="cc-label">
                  {isFactorySubForm ? 'Factory API Key (fk-...)' : 'API Key'}
                  {editingId && editingMaskedKey && !clearSavedApiKey
                    ? `（已加密保存 ${editingMaskedKey}，留空保持不变）`
                    : ''}
                </span>
                <input
                  type="password"
                  autoComplete="new-password"
                  className="cc-input mono"
                  value={apiKey}
                  disabled={clearSavedApiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={
                    editingId && editingMaskedKey
                      ? `已保存 ${editingMaskedKey} · 输入新密钥可覆盖`
                      : isFactorySubForm
                        ? '粘贴 fk-... 订阅密钥（仅 AES-256-GCM 加密落库，前端不回显明文）'
                        : '输入上游订阅或 API Key（仅加密落库，前端不回显明文）'
                  }
                />
              </label>

              <div className="cc-field" style={{ justifyContent: 'flex-end' }}>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12.5, minHeight: 36 }}>
                  <input
                    type="checkbox"
                    checked={enabled}
                    onChange={(e) => setEnabled(e.target.checked)}
                  />
                  <span>立即在模型选择器中启用此渠道</span>
                </label>
                {editingId && editingMaskedKey && (
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--dim)' }}>
                    <input
                      type="checkbox"
                      checked={clearSavedApiKey}
                      onChange={(e) => {
                        setClearSavedApiKey(e.target.checked);
                        if (e.target.checked) setApiKey('');
                      }}
                    />
                    <span>清空已保存的 API Key</span>
                  </label>
                )}
              </div>
            </div>
          )}

          {/* Custom HTTP Headers (hidden for Factory official subscriptions) */}
          {!isFactorySubForm && (
          <div className="v3-channel-subbox">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <div>
                <div className="cc-label">自定义请求头（可选 · 如 HTTP-Referer / X-Title / CF-Access-Client-Id）</div>
                {editingId && editingHeaderKeys.length > 0 && !replaceCustomHeaders && customHeaders.length === 0 && (
                  <div style={{ fontSize: 11.5, color: 'var(--quiet)', marginTop: 2 }}>
                    已加密保存请求头：<span className="mono">{editingHeaderKeys.join(', ')}</span>（不改动将继续保留）
                  </div>
                )}
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                {editingId && editingHeaderKeys.length > 0 && !replaceCustomHeaders && (
                  <button
                    type="button"
                    className="cc-mini-btn"
                    onClick={() => {
                      setReplaceCustomHeaders(true);
                      setCustomHeaders([]);
                    }}
                  >
                    清空已存请求头
                  </button>
                )}
                <button
                  type="button"
                  className="cc-mini-btn"
                  onClick={() => {
                    setReplaceCustomHeaders(true);
                    setCustomHeaders((prev) => [...prev, { key: '', value: '' }]);
                  }}
                >
                  + 添加请求头
                </button>
              </div>
            </div>

            {customHeaders.length > 0 && (
              <div style={{ display: 'grid', gap: 6, marginTop: 8 }}>
                {customHeaders.map((hdr, idx) => (
                  <div key={idx} className="v3-channel-header-row">
                    <input
                      className="cc-input mono"
                      placeholder="Header 名称 (如 X-Title)"
                      value={hdr.key}
                      onChange={(e) =>
                        setCustomHeaders((prev) =>
                          prev.map((item, i) => (i === idx ? { ...item, key: e.target.value } : item)),
                        )
                      }
                    />
                    <input
                      type="password"
                      autoComplete="new-password"
                      className="cc-input mono"
                      placeholder="Header 值（加密保存并自动日志脱敏）"
                      value={hdr.value}
                      onChange={(e) =>
                        setCustomHeaders((prev) =>
                          prev.map((item, i) => (i === idx ? { ...item, value: e.target.value } : item)),
                        )
                      }
                    />
                    <button
                      type="button"
                      className="cc-mini-btn"
                      aria-label="移除该请求头"
                      onClick={() => setCustomHeaders((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
          )}

          {/* Connectivity Probe & /models Auto-Discovery */}
          <div className="v3-channel-subbox">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span className="cc-label">
                {isFactorySubForm ? '订阅密钥验证与双池配额同步（零消耗校验）' : '连通性测试与 /models 自动拉取'}
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0, maxWidth: '100%' }}>
                {!isFactorySubForm && (
                  <>
                    <StudioSelect
                      variant="inline"
                      style={{ maxWidth: '100%', minWidth: 0 }}
                      ariaLabel="探测执行节点"
                      value={probeHostId}
                      onChange={setProbeHostId}
                      options={[
                        ...onlineHosts.map((h) => ({
                          value: h.id,
                          label: `经宿主机探测：${h.name}（支持本机/内网网关）`,
                        })),
                        { value: 'cloud', label: '云端直连探测（仅公网 HTTPS · SSRF 防护）' },
                      ]}
                    />
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
                      <input
                        type="checkbox"
                        checked={verifyInference}
                        onChange={(e) => setVerifyInference(e.target.checked)}
                      />
                      <span>1-token 推理验证</span>
                    </label>
                  </>
                )}
                <Button
                  type="button"
                  size="sm"
                  disabled={formProbeBusy || (!isFactorySubForm && !baseUrl.trim())}
                  onClick={() => void handleProbeForm()}
                >
                  <RefreshIcon size={12} className={formProbeBusy ? 'v3-spin-icon' : ''} />{' '}
                  {formProbeBusy
                    ? '验证中…'
                    : isFactorySubForm
                      ? '验证 fk-... 密钥 & 同步双池配额'
                      : '测试连接 & 拉取 /models'}
                </Button>
              </div>
            </div>

            {probeResult && (
              <div style={{ marginTop: 8, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8, minWidth: 0 }}>
                <Banner tone={probeResult.ok ? 'green' : 'error'}>
                  {probeResult.ok ? (
                    <>
                      <CheckIcon size={12} /> 连通成功（执行节点：<code className="mono">{probeResult.executedVia}</code> ·{' '}
                      {probeResult.latencyMs}ms）· 发现 {probeDiscoveredModels.length} 个模型
                      {probeResult.inferenceOk
                        ? ` · 1-token 推理握手通过${probeResult.inferencePreview ? ` (${probeResult.inferencePreview})` : ''}`
                        : probeResult.error
                          ? ` · 提示：${probeResult.error}`
                          : ''}
                    </>
                  ) : (
                    <div className="v3-channel-probe-error">
                      探测失败（{probeResult.executedVia}）：{probeResult.error || '连接被拒绝或鉴权失败'}
                    </div>
                  )}
                </Banner>

                {probeDiscoveredModels.length > 0 && (
                  <div className="v3-channel-discovered-box">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <input
                        className="cc-input mono"
                        style={{ flex: '1 1 180px', maxWidth: 260, minWidth: 0, minHeight: 32, fontSize: 12 }}
                        value={discoveredFilter}
                        onChange={(e) => setDiscoveredFilter(e.target.value)}
                        placeholder={`筛选发现的 ${probeDiscoveredModels.length} 个模型…`}
                      />
                      <button
                        type="button"
                        className="cc-mini-btn"
                        onClick={() => importAllFilteredDiscovered(filteredDiscovered)}
                      >
                        导入当前全部 ({filteredDiscovered.length})
                      </button>
                    </div>
                    <div className="v3-channel-discovered-chips">
                      {filteredDiscovered.slice(0, 60).map((m) => {
                        const added = models.some((x) => x.id === m.id);
                        return (
                          <button
                            key={m.id}
                            type="button"
                            disabled={added}
                            className={`cc-mini-btn mono ${added ? 'active' : ''}`}
                            onClick={() => importDiscoveredModel(m.id, m.displayName)}
                          >
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
                              {added ? '✓ ' : '+ '}
                              {m.id}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Configured Models List + Manual Add */}
          <div className="v3-channel-subbox">
            <div className="cc-label" style={{ marginBottom: 6 }}>
              可用模型列表（点击「默认」设定该渠道首选模型，可选填百万 Token 单价用于软预算估算）
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8, minWidth: 0 }}>
              <input
                className="cc-input mono"
                style={{ flex: '1 1 180px', minWidth: 0 }}
                value={manualModelInput}
                onChange={(e) => setManualModelInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addManualModel();
                  }
                }}
                placeholder="手动输入模型 ID（如 claude-sonnet-4-6 / gpt-5.4 / deepseek-reasoner）并按添加"
              />
              <Button type="button" size="sm" onClick={addManualModel}>
                添加模型
              </Button>
            </div>

            {models.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--quiet)' }}>
                尚未添加模型，可点击上方「测试连接 & 拉取 /models」导入，或在输入框手动添加。
              </div>
            ) : (
              <div style={{ display: 'grid', gap: 6 }}>
                {models.map((m) => (
                  <div key={m.id} className="v3-channel-model-edit-row">
                    <button
                      type="button"
                      className={`cc-mini-btn ${m.isDefault ? 'active' : ''}`}
                      onClick={() => markDefaultModel(m.id)}
                      title="设为该渠道默认模型"
                    >
                      {m.isDefault ? '★ 默认' : '设为默认'}
                    </button>
                    <code
                      className="mono"
                      title={m.id}
                      style={{ fontSize: 12, color: 'var(--ink)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                    >
                      {m.id}
                    </code>
                    {!isFactorySubForm && (
                      <div className="v3-channel-price-inputs">
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          className="cc-input mono"
                          placeholder="In $/1M"
                          aria-label={`${m.id} 输入百万 Token 单价`}
                          value={m.inputPricePer1M ?? ''}
                          onChange={(e) => updateModelPrice(m.id, 'inputPricePer1M', e.target.value)}
                        />
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          className="cc-input mono"
                          placeholder="Out $/1M"
                          aria-label={`${m.id} 输出百万 Token 单价`}
                          value={m.outputPricePer1M ?? ''}
                          onChange={(e) => updateModelPrice(m.id, 'outputPricePer1M', e.target.value)}
                        />
                      </div>
                    )}
                    <button
                      type="button"
                      className="cc-mini-btn"
                      aria-label={`移除模型 ${m.id}`}
                      onClick={() => removeModel(m.id)}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Claude Code Slot Mapping (collapsible disclosure by default) */}
          {!isFactorySubForm && carrierHarness === 'claude' && (
            <div className="v3-channel-subbox">
              <button
                type="button"
                className="v3-channel-collapse-trigger"
                aria-expanded={slotMappingOpen}
                onClick={() => setSlotMappingOpen((v) => !v)}
              >
                <span className="cc-label" style={{ margin: 0 }}>
                  Claude Code 槽位映射（可选 · 默认跟随主模型）
                </span>
                <span className="mono" style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                  {slotMappingOpen ? '收起 ▲' : '展开配置 ▼'}
                </span>
              </button>
              {slotMappingOpen && (
                <>
                  <div style={{ fontSize: 11.5, color: 'var(--quiet)', margin: '6px 0 8px' }}>
                    Claude Code 后台摘要与子 Agent 会请求 Haiku/Sonnet/Opus 槽位。留空时将自动回退到当前选中的主模型，防止第三方中转站返回模型不存在 (404)。
                  </div>
                  <div className="v3-channel-form-grid-3">
                    <label className="cc-field">
                      <span className="cc-label">Opus 槽位模型</span>
                      <input
                        className="cc-input mono"
                        list="cc-channel-models-datalist"
                        value={slotMapping.opusModel ?? ''}
                        onChange={(e) => setSlotMapping((prev) => ({ ...prev, opusModel: e.target.value }))}
                        placeholder="留空跟随当前选中模型"
                      />
                    </label>
                    <label className="cc-field">
                      <span className="cc-label">Sonnet 槽位模型</span>
                      <input
                        className="cc-input mono"
                        list="cc-channel-models-datalist"
                        value={slotMapping.sonnetModel ?? ''}
                        onChange={(e) => setSlotMapping((prev) => ({ ...prev, sonnetModel: e.target.value }))}
                        placeholder="留空跟随当前选中模型"
                      />
                    </label>
                    <label className="cc-field">
                      <span className="cc-label">Haiku / 快速小模型槽位</span>
                      <input
                        className="cc-input mono"
                        list="cc-channel-models-datalist"
                        value={slotMapping.haikuModel ?? ''}
                        onChange={(e) => setSlotMapping((prev) => ({ ...prev, haikuModel: e.target.value }))}
                        placeholder="例如轻量高速模型 ID"
                      />
                    </label>
                  </div>
                  <datalist id="cc-channel-models-datalist">
                    {models.map((m) => (
                      <option key={m.id} value={m.id} />
                    ))}
                  </datalist>
                </>
              )}
            </div>
          )}

          {/* Soft Budget & Auto-Switch */}
          <div className="v3-channel-subbox">
            <button
              type="button"
              className="v3-channel-collapse-trigger"
              aria-expanded={budgetOpen}
              onClick={() => setBudgetOpen((v) => !v)}
            >
              <span className="cc-label" style={{ margin: 0 }}>
                渠道软预算与限流自动切换（可选）
              </span>
              <span className="mono" style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                {budgetOpen ? '收起 ▲' : '展开配置 ▼'}
              </span>
            </button>

            {budgetOpen && (
              <div style={{ marginTop: 10, display: 'grid', gap: 10 }}>
                <div className="v3-channel-form-grid-3">
                  <div className="cc-field">
                    <span className="cc-label">预算统计周期</span>
                    <StudioSelect
                      ariaLabel="预算统计周期"
                      value={budgetPeriod}
                      onChange={(val) => setBudgetPeriod(val as NonNullable<ChannelBudgetDef['period']>)}
                      options={[
                        { value: 'daily', label: '每日重置' },
                        { value: 'weekly', label: '每周重置' },
                        { value: 'monthly', label: '每月重置' },
                        { value: 'total', label: '累计总额' },
                      ]}
                    />
                  </div>
                  <label className="cc-field">
                    <span className="cc-label">周期 Token 上限</span>
                    <input
                      type="number"
                      min="1000"
                      step="1000"
                      className="cc-input mono"
                      value={budgetMaxTokens}
                      onChange={(e) => setBudgetMaxTokens(e.target.value)}
                      placeholder="不限（如 10000000）"
                    />
                  </label>
                  <label className="cc-field">
                    <span className="cc-label">周期预估金额上限 (USD)</span>
                    <input
                      type="number"
                      min="0.1"
                      step="0.5"
                      className="cc-input mono"
                      value={budgetMaxCostUsd}
                      onChange={(e) => setBudgetMaxCostUsd(e.target.value)}
                      placeholder="不限（如 50）"
                    />
                  </label>
                </div>

                <div className="v3-channel-form-grid-2" style={{ alignItems: 'center' }}>
                  <label className="cc-field">
                    <span className="cc-label">预警百分比 (%)</span>
                    <input
                      type="number"
                      min="1"
                      max="100"
                      className="cc-input mono"
                      value={budgetWarnPercent}
                      onChange={(e) => setBudgetWarnPercent(e.target.value)}
                    />
                  </label>
                  <label className="v3-channel-checkbox-field" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12.5, paddingTop: 16 }}>
                    <input
                      type="checkbox"
                      checked={budgetAutoSwitch}
                      onChange={(e) => setBudgetAutoSwitch(e.target.checked)}
                    />
                    <span>达到 100% 软预算或触发 429/402 时自动切换至等价组/备选链（绝不影响官方订阅配额状态）</span>
                  </label>
                </div>
              </div>
            )}
          </div>

          <div className="v3-channel-form-footer">
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setFormOpen(false);
                resetForm();
              }}
            >
              取消
            </Button>
            <Button type="submit" variant="primary" disabled={saving}>
              {saving ? '保存中…' : editingId ? '保存渠道配置' : '创建并启用渠道'}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
