import type { ChannelAuthMode, ChannelHeaderEntry, ChannelWireProtocol } from '@cc-agent/protocol';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ConfirmModal, hasActiveConfirmArm, useKeyedConfirmArm } from '../../components/ui/ConfirmArm';
import { CheckIcon, CopyIcon, RefreshIcon } from '../../components/ui/icons';
import { Badge, Banner, Button, FieldHint, StudioSelect } from '../../components/ui/primitives';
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
import { copyTextToClipboard, useBackDismiss } from '../../lib/mobileTouch';
import { hasVisibleChildPopover, isTopmostModalContainer } from '../../lib/modalLayers';
import { formatQuotaCountdown } from '../../lib/quotaDisplay';
import { formatUiError } from '../../lib/uiError';
import {
  formatCompactEndpoint,
  SETTINGS_HARNESS_LABELS,
  summarizeSettingsDiagnostic,
} from '../modals/settingsDiagnostics';
import '../modals/settings-modal.css';

function calcRemainingPctSafe(usedPct: number): number {
  if (!Number.isFinite(usedPct)) return 100;
  if (usedPct <= 0) return 100;
  if (usedPct >= 100) return 0;
  const roundedUsed = Math.min(99, Math.max(1, Math.round(usedPct)));
  return 100 - roundedUsed;
}

interface HeaderDraftRow extends ChannelHeaderEntry {
  id: string;
}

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
  onDirtyChange?: (dirty: boolean) => void;
  onToast?: (msg: string) => void;
}

export function ModelChannelsPanel({
  hosts,
  channels,
  onChanged,
  onDirtyChange,
  onToast,
}: ModelChannelsPanelProps) {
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
  const [lastAppliedPresetId, setLastAppliedPresetId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [wireProtocol, setWireProtocol] = useState<ChannelWireProtocol>('auto');
  const [carrierHarness, setCarrierHarness] = useState<CarrierHarnessKind>('claude');
  const [authMode, setAuthMode] = useState<ChannelAuthMode>('bearer');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [showApiKey, setShowApiKey] = useState(false);
  const [clearSavedApiKey, setClearSavedApiKey] = useState(false);
  const [editingHasKey, setEditingHasKey] = useState(false);
  const [editingMaskedKey, setEditingMaskedKey] = useState('');
  const [editingHeaderKeys, setEditingHeaderKeys] = useState<string[]>([]);
  const [replaceCustomHeaders, setReplaceCustomHeaders] = useState(false);
  const [explicitClearHeaders, setExplicitClearHeaders] = useState(false);
  const [customHeaders, setCustomHeaders] = useState<HeaderDraftRow[]>([]);
  const [shownHeaderIds, setShownHeaderIds] = useState<Record<string, boolean>>({});
  const nextHeaderRowIdRef = useRef(1);
  const [models, setModels] = useState<ChannelModelDef[]>([]);
  const [manualModelInput, setManualModelInput] = useState('');
  const [manualModelHint, setManualModelHint] = useState<string | null>(null);
  const [priceHint, setPriceHint] = useState<string | null>(null);
  const [presetNote, setPresetNote] = useState<string | null>(null);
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
  const [probingIds, setProbingIds] = useState<Set<string>>(() => new Set());
  const [togglingIds, setTogglingIds] = useState<Set<string>>(() => new Set());
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [probeLatencyById, setProbeLatencyById] = useState<Record<string, number>>({});
  const [copiedUrlId, setCopiedUrlId] = useState<string | null>(null);
  const [listFilter, setListFilter] = useState('');
  const [listStatusFilter, setListStatusFilter] = useState<'all' | 'enabled' | 'alert' | 'droid'>('all');
  const [visibleChannelCount, setVisibleChannelCount] = useState(10);
  const [legacyNoticeOpen, setLegacyNoticeOpen] = useState(false);
  const [formProbeBusy, setFormProbeBusy] = useState(false);
  const [formProbeError, setFormProbeError] = useState<string | null>(null);
  const [probeResult, setProbeResult] = useState<ChannelProbeResult | null>(null);
  const [discoveredFilter, setDiscoveredFilter] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const deleteConfirm = useKeyedConfirmArm(3500);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const formCardRef = useRef<HTMLFormElement | null>(null);
  const savingRef = useRef(false);
  const lastFormTriggerRef = useRef<HTMLElement | null>(null);
  const lastOpenerSelectorRef = useRef<string | null>(null);
  const wasFormOpenRef = useRef(false);
  const errorBannerRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const initialSnapshotRef = useRef<string>('');

  const currentFormSnapshot = useMemo(
    () =>
      JSON.stringify({
        name,
        enabled,
        wireProtocol,
        carrierHarness,
        authMode,
        baseUrl,
        apiKey,
        clearSavedApiKey,
        replaceCustomHeaders,
        customHeaders: customHeaders.map(({ key, value }) => ({ key, value })),
        models,
        manualModelInput,
        slotMapping,
        budgetPeriod,
        budgetMaxTokens,
        budgetMaxCostUsd,
        budgetWarnPercent,
        budgetAutoSwitch,
      }),
    [
      name,
      enabled,
      wireProtocol,
      carrierHarness,
      authMode,
      baseUrl,
      apiKey,
      clearSavedApiKey,
      replaceCustomHeaders,
      customHeaders,
      models,
      manualModelInput,
      slotMapping,
      budgetPeriod,
      budgetMaxTokens,
      budgetMaxCostUsd,
      budgetWarnPercent,
      budgetAutoSwitch,
    ],
  );

  const isFormDirty = formOpen && currentFormSnapshot !== initialSnapshotRef.current;

  useEffect(() => {
    onDirtyChange?.(isFormDirty);
  }, [isFormDirty, onDirtyChange]);

  useEffect(() => {
    return () => {
      onDirtyChange?.(false);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, [onDirtyChange]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (error && errorBannerRef.current) {
      errorBannerRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    }
  }, [error]);

  useEffect(() => {
    if (formOpen) {
      wasFormOpenRef.current = true;
      return;
    }
    if (!wasFormOpenRef.current) return;
    wasFormOpenRef.current = false;
    const trigger = lastFormTriggerRef.current;
    const openerSel = lastOpenerSelectorRef.current;
    lastFormTriggerRef.current = null;
    lastOpenerSelectorRef.current = null;
    if (trigger && trigger.isConnected) {
      trigger.focus();
      return;
    }
    if (openerSel && panelRef.current) {
      const fallback = panelRef.current.querySelector<HTMLElement>(openerSel);
      if (fallback && fallback.isConnected && !fallback.hasAttribute('disabled')) {
        fallback.focus();
        return;
      }
    }
    const defaultBtn = panelRef.current?.querySelector<HTMLButtonElement>(
      '.v3-channels-head button:not([disabled])',
    );
    if (defaultBtn && defaultBtn.isConnected) {
      defaultBtn.focus();
    }
  }, [formOpen]);

  function captureFormOpener(openerSelector: string) {
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    lastFormTriggerRef.current =
      active instanceof HTMLElement && active !== document.body && active !== document.documentElement
        ? active
        : null;
    lastOpenerSelectorRef.current = openerSelector;
  }

  function closeFormImmediately() {
    setDiscardConfirmOpen(false);
    setFormOpen(false);
    resetForm();
  }

  function requestCloseForm(): boolean {
    if (saving || savingRef.current || discardConfirmOpen) return false;
    if (isFormDirty) {
      setDiscardConfirmOpen(true);
      return false;
    }
    closeFormImmediately();
    return true;
  }

  useBackDismiss(formOpen, requestCloseForm, 'channel-form');

  useEffect(() => {
    if (!formOpen) return;
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape') return;
      const form = formCardRef.current;
      if (!isTopmostModalContainer(form)) return;
      if (hasActiveConfirmArm() || discardConfirmOpen) return;
      if (hasVisibleChildPopover({ container: form })) return;
      e.preventDefault();
      e.stopPropagation();
      requestCloseForm();
    };
    window.addEventListener('keydown', onKeyCapture, true);
    return () => window.removeEventListener('keydown', onKeyCapture, true);
  }, [formOpen, isFormDirty, saving, discardConfirmOpen]);

  function captureSnapshot(fields: {
    name: string;
    enabled: boolean;
    wireProtocol: ChannelWireProtocol;
    carrierHarness: CarrierHarnessKind;
    authMode: ChannelAuthMode;
    baseUrl: string;
    apiKey?: string;
    clearSavedApiKey?: boolean;
    replaceCustomHeaders?: boolean;
    customHeaders?: ChannelHeaderEntry[];
    models: ChannelModelDef[];
    slotMapping: ChannelSlotMappingDef;
    budgetPeriod: NonNullable<ChannelBudgetDef['period']>;
    budgetMaxTokens: string;
    budgetMaxCostUsd: string;
    budgetWarnPercent: string;
    budgetAutoSwitch: boolean;
  }) {
    initialSnapshotRef.current = JSON.stringify({
      name: fields.name,
      enabled: fields.enabled,
      wireProtocol: fields.wireProtocol,
      carrierHarness: fields.carrierHarness,
      authMode: fields.authMode,
      baseUrl: fields.baseUrl,
      apiKey: fields.apiKey ?? '',
      clearSavedApiKey: fields.clearSavedApiKey ?? false,
      replaceCustomHeaders: fields.replaceCustomHeaders ?? false,
      customHeaders: fields.customHeaders ?? [],
      models: fields.models,
      manualModelInput: '',
      slotMapping: fields.slotMapping,
      budgetPeriod: fields.budgetPeriod,
      budgetMaxTokens: fields.budgetMaxTokens,
      budgetMaxCostUsd: fields.budgetMaxCostUsd,
      budgetWarnPercent: fields.budgetWarnPercent,
      budgetAutoSwitch: fields.budgetAutoSwitch,
    });
  }

  function resetForm() {
    setEditingId(null);
    setLastAppliedPresetId(null);
    setName('');
    setEnabled(true);
    setWireProtocol('auto');
    setCarrierHarness('claude');
    setAuthMode('bearer');
    setBaseUrl('');
    setApiKey('');
    setShowApiKey(false);
    setClearSavedApiKey(false);
    setEditingHasKey(false);
    setEditingMaskedKey('');
    setEditingHeaderKeys([]);
    setReplaceCustomHeaders(false);
    setExplicitClearHeaders(false);
    setCustomHeaders([]);
    setShownHeaderIds({});
    setModels([]);
    setManualModelInput('');
    setManualModelHint(null);
    setPriceHint(null);
    setPresetNote(null);
    setSlotMapping({});
    setSlotMappingOpen(false);
    setBudgetOpen(false);
    setBudgetPeriod('monthly');
    setBudgetMaxTokens('');
    setBudgetMaxCostUsd('');
    setBudgetWarnPercent('80');
    setBudgetAutoSwitch(true);
    setProbeResult(null);
    setFormProbeError(null);
    setDiscoveredFilter('');
  }

  function openCreateWithPreset(preset?: ChannelPresetTemplate, openerSelector?: string) {
    captureFormOpener(
      openerSelector ?? (preset ? `[data-channel-opener="preset:${preset.id}"]` : '[data-channel-opener="create"]'),
    );
    resetForm();
    const initName = preset ? preset.name : '';
    const initProto: ChannelWireProtocol = preset ? preset.wireProtocol : 'auto';
    const initCarrier: CarrierHarnessKind = preset ? preset.carrierHarness : 'claude';
    const initAuth: ChannelAuthMode = preset ? preset.authMode : 'bearer';
    const initUrl = preset ? preset.baseUrl : '';
    const initModels = preset ? preset.models.map((m) => ({ ...m })) : [];
    if (preset) {
      setLastAppliedPresetId(preset.id);
      setName(initName);
      setWireProtocol(initProto);
      setCarrierHarness(initCarrier);
      setAuthMode(initAuth);
      setBaseUrl(initUrl);
      setModels(initModels);
    }
    captureSnapshot({
      name: initName,
      enabled: true,
      wireProtocol: initProto,
      carrierHarness: initCarrier,
      authMode: initAuth,
      baseUrl: initUrl,
      models: initModels,
      slotMapping: {},
      budgetPeriod: 'monthly',
      budgetMaxTokens: '',
      budgetMaxCostUsd: '',
      budgetWarnPercent: '80',
      budgetAutoSwitch: true,
    });
    setProbeHostId(onlineHosts[0]?.id ?? 'cloud');
    setError(null);
    setNotice(null);
    setFormOpen(true);
  }

  function openEditChannel(ch: ModelChannelItem) {
    captureFormOpener(`[data-channel-opener="edit:${ch.id}"]`);
    resetForm();
    const initModels = (ch.models ?? []).map((m) => ({ ...m }));
    const sm = { ...(ch.slotMapping ?? {}) };
    const initPeriod = ch.budget?.period ?? 'monthly';
    const initMaxTok = ch.budget?.maxTokens ? String(ch.budget.maxTokens) : '';
    const initMaxUsd = ch.budget?.maxCostUsd ? String(ch.budget.maxCostUsd) : '';
    const initWarn = String(ch.budget?.warnAtPercent ?? 80);
    const initAuto = ch.budget?.autoSwitchOnExceed ?? true;

    setEditingId(ch.id);
    setName(ch.name);
    setEnabled(ch.enabled);
    setWireProtocol(ch.wireProtocol);
    setCarrierHarness(ch.carrierHarness);
    setAuthMode(ch.authMode);
    setBaseUrl(ch.baseUrl);
    setEditingHasKey(Boolean(ch.hasApiKey));
    setEditingMaskedKey(ch.apiKeyMasked || '');
    setEditingHeaderKeys(ch.customHeaderKeys ?? []);
    setModels(initModels);
    setSlotMapping(sm);
    setSlotMappingOpen(Boolean(sm.opusModel || sm.sonnetModel || sm.haikuModel));
    setBudgetOpen(Boolean(ch.budget?.maxTokens || ch.budget?.maxCostUsd));
    setBudgetPeriod(initPeriod);
    setBudgetMaxTokens(initMaxTok);
    setBudgetMaxCostUsd(initMaxUsd);
    setBudgetWarnPercent(initWarn);
    setBudgetAutoSwitch(initAuto);
    captureSnapshot({
      name: ch.name,
      enabled: ch.enabled,
      wireProtocol: ch.wireProtocol,
      carrierHarness: ch.carrierHarness,
      authMode: ch.authMode,
      baseUrl: ch.baseUrl,
      models: initModels,
      slotMapping: sm,
      budgetPeriod: initPeriod,
      budgetMaxTokens: initMaxTok,
      budgetMaxCostUsd: initMaxUsd,
      budgetWarnPercent: initWarn,
      budgetAutoSwitch: initAuto,
    });
    setProbeHostId(onlineHosts[0]?.id ?? 'cloud');
    setError(null);
    setNotice(null);
    setFormOpen(true);
  }

  function openCreateFactoryDroidAccount() {
    openCreateWithPreset(
      {
        ...FACTORY_DROID_SUBSCRIPTION_PRESET,
        name: `Droid 订阅账号 ${existingFactorySubCount + 1}`,
      },
      '[data-channel-opener="factory-droid"]',
    );
  }

  function applyPresetToCurrentForm(preset: ChannelPresetTemplate) {
    const prevPreset = lastAppliedPresetId
      ? CHANNEL_PRESETS.find((p) => p.id === lastAppliedPresetId) ?? null
      : null;
    const isNameFromPrevPreset =
      !name.trim() ||
      Boolean(prevPreset && (name === prevPreset.name || name.startsWith('Droid 订阅账号 ')));
    const isModelsFromPrevPreset =
      models.length === 0 ||
      Boolean(
        prevPreset &&
          models.length === prevPreset.models.length &&
          models.every((m, idx) => m.id === prevPreset.models[idx]?.id),
      );

    const overrodeFactoryPreset =
      preset.wireProtocol === 'factory_subscription' && (!isNameFromPrevPreset || !isModelsFromPrevPreset);
    if (isNameFromPrevPreset || preset.wireProtocol === 'factory_subscription') {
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
    if (isModelsFromPrevPreset || preset.wireProtocol === 'factory_subscription') {
      setModels(preset.models.map((m) => ({ ...m })));
    }
    setPresetNote(
      overrodeFactoryPreset
        ? '已切换为 Factory Droid 官方订阅预设，名称与默认模型清单已按官方双池配置更新。'
        : null,
    );
    setLastAppliedPresetId(preset.id);
    setProbeResult(null);
    setFormProbeError(null);
  }

  function addManualModel() {
    const cleanId = manualModelInput.trim();
    if (!cleanId) {
      setManualModelHint('请输入模型 ID 后再点击「添加模型」');
      return;
    }
    if (models.some((m) => m.id === cleanId)) {
      setManualModelHint(`模型「${cleanId}」已在列表中`);
      return;
    }
    setManualModelHint(null);
    setModels((prev) => {
      const isFirst = prev.length === 0;
      return [...prev, { id: cleanId, displayName: cleanId, isDefault: isFirst }];
    });
    setManualModelInput('');
  }

  function toggleDiscoveredModel(id: string, displayName?: string) {
    setModels((prev) => {
      if (prev.some((m) => m.id === id)) {
        const filtered = prev.filter((m) => m.id !== id);
        if (filtered.length > 0 && !filtered.some((m) => m.isDefault)) {
          filtered[0] = { ...filtered[0]!, isDefault: true };
        }
        return filtered;
      }
      const isFirst = prev.length === 0;
      return [...prev, { id, displayName: displayName || id, isDefault: isFirst }];
    });
  }

  function importAllFilteredDiscovered(entries: Array<{ id: string; displayName?: string }>) {
    if (entries.length === 0) return;
    let truncated = false;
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
      if (next.length > 200) {
        truncated = true;
        return next.slice(0, 200);
      }
      return next;
    });
    if (truncated) {
      setManualModelHint('单渠道最多导入 200 个模型，已保留前 200 个');
    }
  }

  function markDefaultModel(modelId: string) {
    setModels((prev) => prev.map((m) => ({ ...m, isDefault: m.id === modelId })));
  }

  function updateModelPrice(modelId: string, field: 'inputPricePer1M' | 'outputPricePer1M', raw: string) {
    const trimmed = raw.trim();
    const parsed = trimmed === '' ? undefined : Number(trimmed);
    if (trimmed !== '' && (!Number.isFinite(parsed) || (parsed ?? 0) < 0)) {
      setPriceHint('单价必须为大于等于 0 的数字（USD / 百万 Token）');
      return;
    }
    setPriceHint(null);
    setModels((prev) =>
      prev.map((m) =>
        m.id === modelId
          ? {
              ...m,
              [field]: parsed,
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

  function validateHttpUrl(raw: string): string | null {
    const trimmed = raw.trim().replace(/\/+$/, '');
    if (!trimmed) return null;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      return trimmed;
    } catch {
      return null;
    }
  }

  async function handleProbeForm() {
    const isFactorySub = wireProtocol === 'factory_subscription';
    const rawUrl = baseUrl.trim() || (isFactorySub ? 'https://api.factory.ai' : '');
    const normalizedUrl = validateHttpUrl(rawUrl);
    if (!normalizedUrl) {
      setFormProbeError('请填写以 http:// 或 https:// 开头的有效 Base URL');
      return;
    }
    if (isFactorySub && !editingId && !apiKey.trim()) {
      setFormProbeError('请先粘贴 fk-... 订阅密钥再执行验证');
      return;
    }
    setFormProbeBusy(true);
    setError(null);
    setFormProbeError(null);
    setProbeResult(null);
    try {
      const validHeaders = customHeaders
        .map(({ key, value }) => ({ key: key.trim(), value }))
        .filter((h) => h.key.length > 0);
      const primaryModel =
        models.find((m) => m.isDefault)?.id || models[0]?.id || manualModelInput.trim() || undefined;
      const rawRes = await modelChannelsApi.probe({
        ...(editingId ? { channelId: editingId } : {}),
        preferredHostId: probeHostId || undefined,
        wireProtocol,
        carrierHarness,
        authMode,
        baseUrl: normalizedUrl,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        ...(validHeaders.length > 0 ? { customHeaders: validHeaders } : {}),
        testModel: primaryModel,
        verifyInference,
      });
      const discovered = Array.isArray(rawRes?.discoveredModels) ? rawRes.discoveredModels : [];
      const res: ChannelProbeResult = { ...rawRes, discoveredModels: discovered };
      setProbeResult(res);
      if (res.ok && discovered.length > 0) {
        if (models.length === 0) {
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
        } else if (wireProtocol === 'factory_subscription') {
          setModels((prev) => {
            const existingIds = new Set(prev.map((m) => m.id));
            const additions = discovered
              .filter((m) => !existingIds.has(m.id))
              .map((m) => ({
                id: m.id,
                displayName: m.displayName || m.id,
                efforts: m.efforts,
                defaultEffort: m.defaultEffort,
                supportsImageInput: m.supportsImageInput,
                isDefault: false,
              }));
            return [...prev, ...additions].slice(0, 60);
          });
        }
      }
    } catch (err) {
      setFormProbeError(formatUiError(err, '渠道探测失败'));
    } finally {
      setFormProbeBusy(false);
    }
  }

  async function handleQuickProbeCard(ch: ModelChannelItem) {
    if (probingIds.has(ch.id)) return;
    setProbingIds((prev) => new Set(prev).add(ch.id));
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
        setProbeLatencyById((prev) => ({ ...prev, [ch.id]: res.latencyMs }));
        const msg =
          ch.wireProtocol === 'factory_subscription'
            ? `账号「${ch.name}」密钥有效 · 耗时 ${res.latencyMs}ms${res.inferencePreview ? ` · ${res.inferencePreview}` : ''}`
            : `渠道「${ch.name}」连通正常 · 耗时 ${res.latencyMs}ms · 发现 ${discovered.length} 个模型${res.inferenceOk ? ' · 1-token 推理握手通过' : ''}`;
        setNotice(msg);
        onToast?.(msg);
      } else {
        setError(
          `渠道「${ch.name}」探测未通过：${formatUiError(
            res.error,
            '请检查 Base URL、API Key、模型 ID 与网络连通性后重试',
          )}`,
        );
      }
      await onChanged();
    } catch (err) {
      setError(
        `渠道「${ch.name}」探测失败：${formatUiError(
          err,
          '请检查网络连接与宿主机在线状态后重试',
        )}`,
      );
    } finally {
      setProbingIds((prev) => {
        const next = new Set(prev);
        next.delete(ch.id);
        return next;
      });
    }
  }

  async function handleToggleChannelEnabled(ch: ModelChannelItem) {
    if (togglingIds.has(ch.id)) return;
    setTogglingIds((prev) => new Set(prev).add(ch.id));
    setError(null);
    try {
      await modelChannelsApi.update(ch.id, { enabled: !ch.enabled });
      const msg = `已${!ch.enabled ? '启用' : '停用'}渠道「${ch.name}」`;
      setNotice(msg);
      onToast?.(msg);
      await onChanged();
    } catch (err) {
      setError(
        `更新渠道「${ch.name}」状态失败：${formatUiError(err, '请稍后重试或确认宿主机在线')}`,
      );
    } finally {
      setTogglingIds((prev) => {
        const next = new Set(prev);
        next.delete(ch.id);
        return next;
      });
    }
  }

  async function handleSaveForm(e: FormEvent) {
    e.preventDefault();
    if (saving || savingRef.current) return;
    const isFactorySub = wireProtocol === 'factory_subscription';
    const rawUrl = baseUrl.trim() || (isFactorySub ? 'https://api.factory.ai' : '');
    if (!name.trim()) {
      setError('请填写渠道显示名称');
      return;
    }
    const effectiveBaseUrl = validateHttpUrl(rawUrl);
    if (!effectiveBaseUrl) {
      setError('Base URL 格式不正确，必须以 http:// 或 https:// 开头（例如 https://api.example.com/v1）');
      return;
    }
    if (isFactorySub && (!editingId || !editingHasKey) && !apiKey.trim()) {
      setError('请粘贴该 Droid 订阅账号的 Factory API Key (fk-...)');
      return;
    }
    if (!isFactorySub && authMode !== 'none' && (!editingId || !editingHasKey || clearSavedApiKey) && !apiKey.trim()) {
      setError(
        clearSavedApiKey
          ? '已勾选清空原密钥，如需保留鉴权模式请填写新的 API Key，或将鉴权模式切换为「免鉴权」'
          : '当前鉴权模式需要填写 API Key；如为本地免鉴权网关，请将鉴权模式切换为「免鉴权」',
      );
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
    if (maxTokNum !== null && (!Number.isFinite(maxTokNum) || maxTokNum < 1)) {
      setError('周期 Token 上限必须是大于等于 1 的有效数字');
      return;
    }
    const maxUsdNum = budgetMaxCostUsd.trim() ? Number(budgetMaxCostUsd.trim()) : null;
    if (maxUsdNum !== null && (!Number.isFinite(maxUsdNum) || maxUsdNum < 0.01)) {
      setError('周期预估金额上限 (USD) 必须是大于等于 0.01 的有效数字');
      return;
    }
    const warnNum = Number(budgetWarnPercent.trim() || '80');
    if (!Number.isFinite(warnNum) || warnNum < 1 || warnNum > 100) {
      setError('预警百分比必须在 1 到 100 之间');
      return;
    }

    const budget: ChannelBudgetDef = {
      period: budgetPeriod,
      maxTokens: maxTokNum ? Math.round(maxTokNum) : null,
      maxCostUsd: maxUsdNum ?? null,
      warnAtPercent: Math.min(100, Math.max(1, Math.round(warnNum))),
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
      if ((isFactorySub || authMode !== 'none') && apiKey.trim()) {
        payload.apiKey = apiKey.trim();
      }
      if (validHeaders.length > 0) {
        payload.customHeaders = validHeaders;
      }
    } else {
      if (!isFactorySub && (authMode === 'none' || clearSavedApiKey)) {
        payload.apiKey = null;
      } else if (apiKey.trim()) {
        payload.apiKey = apiKey.trim();
      }
      if (replaceCustomHeaders || validHeaders.length > 0) {
        payload.customHeaders = validHeaders;
      }
    }

    savingRef.current = true;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      if (editingId) {
        await modelChannelsApi.update(editingId, payload);
        const msg = `已更新自定义模型渠道「${name.trim()}」`;
        setNotice(msg);
        onToast?.(msg);
      } else {
        await modelChannelsApi.create(payload as ModelChannelInput);
        const msg = `已添加自定义模型渠道「${name.trim()}」，可在输入框模型选择器左侧切换使用`;
        setNotice(msg);
        onToast?.(msg);
      }
      closeFormImmediately();
      await onChanged();
    } catch (err) {
      setError(formatUiError(err, '保存模型渠道失败，请检查必填项与网络连接后重试'));
    } finally {
      savingRef.current = false;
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
      parts.push(`5h 余 ${calcRemainingPctSafe(pool.fiveHourUsedPct)}%`);
    }
    if (pool.weeklyUsedPct !== null) {
      parts.push(`周余 ${calcRemainingPctSafe(pool.weeklyUsedPct)}%`);
    }
    if (pool.monthlyUsedPct !== null) {
      parts.push(`月余 ${calcRemainingPctSafe(pool.monthlyUsedPct)}%`);
    }
    const cd = formatQuotaCountdown(pool.primaryResetAt, nowMs);
    const remainFill = pool.exhausted ? 0 : Math.min(100, Math.max(2, pool.effectiveRemainingPct));
    return (
      <div key={label} style={{ display: 'grid', gap: 3 }}>
        <div className="v3-channel-budget-meta mono">
          <span>
            <strong>{label}</strong>
            {parts.length > 0 ? ` · ${parts.join(' · ')}` : ''}
            {cd ? (cd === '即将重置' ? ' · 即将重置' : ` · ${cd}后重置`) : ''}
          </span>
          <span style={{ color: tone, fontWeight: 600 }}>
            {pool.exhausted ? '已耗尽' : `剩余 ${pool.effectiveRemainingPct}%`}
          </span>
        </div>
        <div
          role="progressbar"
          aria-label={`${label} 剩余配额`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pool.exhausted ? 0 : pool.effectiveRemainingPct}
          className="v3-channel-budget-bar"
          style={
            pool.exhausted
              ? { background: 'var(--redwash)', border: '1px solid var(--redline)' }
              : undefined
          }
        >
          {!pool.exhausted && (
            <div
              style={{
                width: `${remainFill}%`,
                height: '100%',
                background: tone,
              }}
            />
          )}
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

  const filteredChannels = useMemo(() => {
    const q = listFilter.trim().toLowerCase();
    return channels.filter((ch) => {
      if (listStatusFilter === 'enabled' && !ch.enabled) return false;
      if (listStatusFilter === 'droid' && ch.wireProtocol !== 'factory_subscription') return false;
      if (listStatusFilter === 'alert') {
        const isAlert =
          ch.lastProbeOk === false ||
          ch.usageSummary?.status === 'exhausted' ||
          ch.usageSummary?.status === 'warning' ||
          Boolean(ch.usageSummary?.factoryPools?.standard.exhausted) ||
          Boolean(ch.usageSummary?.factoryPools?.standard.warning);
        if (!isAlert) return false;
      }
      if (!q) return true;
      return (
        ch.name.toLowerCase().includes(q) ||
        ch.baseUrl.toLowerCase().includes(q) ||
        ch.models.some((m) => m.id.toLowerCase().includes(q))
      );
    });
  }, [channels, listFilter, listStatusFilter]);

  const combinedLegacyHosts = useMemo(() => {
    const map = new Map<string, HostItem>();
    for (const h of legacyOnlineHosts) map.set(h.id, h);
    if (existingFactorySubCount > 0 || isFactorySubForm) {
      for (const h of legacyFactorySubOnlineHosts) map.set(h.id, h);
    }
    return Array.from(map.values());
  }, [legacyOnlineHosts, legacyFactorySubOnlineHosts, existingFactorySubCount, isFactorySubForm]);

  const visibleChannels = filteredChannels.slice(0, visibleChannelCount);
  const remainingChannels = filteredChannels.length - visibleChannels.length;

  const preventFormSubmitOnEnter = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || ((e.nativeEvent.isComposing || e.keyCode === 229) && e.key === 'Enter')) {
      e.preventDefault();
    }
  };

  const preventImeSubmitOnEnter = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if ((e.nativeEvent.isComposing || e.keyCode === 229) && e.key === 'Enter') {
      e.preventDefault();
    }
  };

  return (
    <div ref={panelRef} className="v3-channels-panel cc-set-section-stack">
      <div className="v3-channels-head">
        <div>
          <h3 className="cc-set-section-title">自定义模型渠道</h3>
          <span className="cc-set-section-sub">
            BYOK 订阅、第三方中转与本地网关 · 密钥 AES-256-GCM 加密存储
          </span>
        </div>
        {!formOpen && (
          <div className="cc-set-toolbar-actions">
            <Button
              type="button"
              size="sm"
              variant="default"
              data-channel-opener="factory-droid"
              onClick={openCreateFactoryDroidAccount}
            >
              <span>
                + <span className="cc-sr-only">添加 </span>Droid <span className="cc-sr-only">订阅</span>账号
              </span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="primary"
              data-channel-opener="create"
              onClick={() => openCreateWithPreset()}
            >
              <span>
                + 添加<span className="cc-sr-only">自定义</span>渠道
              </span>
            </Button>
          </div>
        )}
      </div>

      {combinedLegacyHosts.length > 0 && (
        <div className="cc-set-quiet-notice">
          <div className="cc-set-quiet-notice-head">
            <div className="cc-set-notice-lead">
              <span className="cc-set-sig is-warn" aria-hidden="true">▲</span>
              <span>
                {combinedLegacyHosts.length} 台在线主机（{combinedLegacyHosts.map((h) => h.name).join('、')}）需升级至 v0.4.15+ 以支持自定义渠道与双池派发
              </span>
            </div>
            <button
              type="button"
              className="cc-set-act-btn"
              aria-expanded={legacyNoticeOpen}
              onClick={() => setLegacyNoticeOpen((v) => !v)}
            >
              {legacyNoticeOpen ? '收起说明' : '升级说明'}
            </button>
          </div>
          {legacyNoticeOpen && (
            <div className="cc-set-dir-meta">
              密钥保存与 Standard / Droid Core 双池配额监控立即可用；前往「设置 → 宿主机与连接」复制一键升级命令即可派发会话。
            </div>
          )}
        </div>
      )}

      {!formOpen && error && (
        <div ref={errorBannerRef}>
          <Banner tone="error" onDismiss={() => setError(null)}>
            {error}
          </Banner>
        </div>
      )}
      {notice && (
        <Banner tone="green" onDismiss={() => setNotice(null)}>
          {notice}
        </Banner>
      )}

      {!formOpen && channels.length >= 4 && (
        <div className="cc-set-filter-bar">
          <input
            className="cc-set-search-input"
            aria-label="筛选自定义模型渠道"
            placeholder={`筛选 ${channels.length} 个渠道（名称、域名或模型）…`}
            value={listFilter}
            onChange={(e) => {
              setListFilter(e.target.value);
              setVisibleChannelCount(10);
            }}
          />
          <div className="cc-set-filter-pills" role="group" aria-label="按渠道状态筛选">
            {(
              [
                ['all', '全部'],
                ['enabled', '已启用'],
                ['alert', '异常/预警'],
                ['droid', 'Droid 双池'],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                className={`cc-set-pill-btn${listStatusFilter === k ? ' is-active' : ''}`}
                aria-pressed={listStatusFilter === k}
                onClick={() => {
                  setListStatusFilter(k);
                  setVisibleChannelCount(10);
                }}
              >
                {lbl}
              </button>
            ))}
          </div>
          {listFilter.trim() || listStatusFilter !== 'all' ? (
            <button
              type="button"
              className="cc-set-act-btn"
              onClick={() => {
                setListFilter('');
                setListStatusFilter('all');
                setVisibleChannelCount(10);
              }}
            >
              重置筛选
            </button>
          ) : (
            <span className="cc-set-count-meta mono" aria-live="polite">
              {filteredChannels.length} 项
            </span>
          )}
        </div>
      )}

      {!formOpen && channels.length === 0 && (
        <div className="cc-set-section-stack">
          <div className="cc-set-section-sub">
            尚未添加自定义模型渠道。选择下方常用预设模板可一键带入协议与推荐配置：
          </div>
          <div className="v3-channel-preset-grid cc-set-preset-grid">
            {CHANNEL_PRESETS.map((p) => (
              <button
                key={p.id}
                type="button"
                className="v3-channel-preset-card"
                data-channel-opener={`preset:${p.id}`}
                onClick={() => openCreateWithPreset(p)}
              >
                <span className="v3-channel-preset-title">{p.label}</span>
                <span className="v3-channel-preset-sub">{p.subtitle}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Existing Channels Directory List (Plan A: calm 2–3 line rows, details folded on demand, paginated <= 10) */}
      {!formOpen && channels.length > 0 && (
        <div className="cc-set-section-stack">
          <div className="v3-channel-card-list cc-set-dir-surface">
            {filteredChannels.length === 0 ? (
              <div className="cc-set-dir-row">
                <span className="cc-set-dir-meta">
                  未找到匹配「{listFilter.trim() || '当前筛选'}」的渠道。
                </span>
              </div>
            ) : null}
            {visibleChannels.map((ch) => {
              const routing = describeChannelRouting(
                ch.wireProtocol,
                ch.carrierHarness,
                ch.authMode,
                ch.customHeaderKeys.length > 0,
              );
              const defaultModel = ch.models.find((m) => m.isDefault)?.id || ch.models[0]?.id || '未配置模型';
              const hasSoftBudget = Boolean(ch.budget?.maxTokens || ch.budget?.maxCostUsd);
              const budgetPct = ch.usageSummary?.budgetUsedPercent;
              const fp = ch.usageSummary?.factoryPools;
              const isAlert =
                ch.lastProbeOk === false ||
                ch.usageSummary?.status === 'exhausted' ||
                Boolean(fp?.standard.exhausted);
              const isWarn =
                !isAlert &&
                (ch.usageSummary?.status === 'warning' || Boolean(fp?.standard.warning));
              const healthTone = !ch.enabled ? 'soft' : isAlert ? 'alert' : isWarn ? 'warn' : 'ok';
              const diag = ch.lastProbeOk === false && ch.lastProbeError
                ? summarizeSettingsDiagnostic(ch.lastProbeError)
                : null;
              const metricSummary =
                ch.wireProtocol === 'factory_subscription' && fp
                  ? `${fp.standard.exhausted ? 'Std 耗尽' : `Std 余 ${fp.standard.effectiveRemainingPct}%`} · ${fp.core.exhausted ? 'Core 耗尽' : `Core 余 ${fp.core.effectiveRemainingPct}%`}`
                  : budgetPct !== null && budgetPct !== undefined
                    ? `软预算已用 ${Math.round(budgetPct)}%`
                    : `${ch.models.length} 模型`;
              const hasDetails = Boolean(
                diag ||
                (ch.wireProtocol === 'factory_subscription' && fp) ||
                hasSoftBudget ||
                (ch.usageSummary && ch.usageSummary.sessions > 0),
              );

              return (
                <div
                  key={ch.id}
                  className={`v3-channel-card cc-set-dir-row${!ch.enabled ? ' is-disabled' : ''}`}
                  data-testid={`channel-card-${ch.slug}`}
                >
                  <div className="cc-set-dir-row-top">
                    <div className="cc-set-dir-lead">
                      <span className={`cc-set-sig is-${healthTone}`} aria-hidden="true">
                        {healthTone === 'alert' ? '!' : healthTone === 'warn' ? '▲' : healthTone === 'soft' ? '○' : '●'}
                      </span>
                      <div className="cc-set-dir-body">
                        <div className="cc-set-dir-title-line">
                          <strong className="cc-set-dir-title">{ch.name}</strong>
                          <span className="cc-set-dir-identity">
                            {SETTINGS_HARNESS_LABELS[ch.carrierHarness] ?? ch.carrierHarness} · {WIRE_PROTOCOL_SHORT[ch.wireProtocol]}
                          </span>
                          {!ch.enabled && <span className="cc-set-status-word is-soft">已停用</span>}
                          {ch.enabled && isAlert && <span className="cc-set-status-word is-alert">异常</span>}
                          {ch.enabled && isWarn && <span className="cc-set-status-word is-warn">预警</span>}
                        </div>
                        <div className="cc-set-dir-meta">
                          <span className="cc-set-dir-meta-url mono" title={ch.baseUrl}>
                            {formatCompactEndpoint(ch.baseUrl)}
                          </span>
                          <span>·</span>
                          <span className="cc-set-dir-meta-num mono">{metricSummary}</span>
                          {diag && (
                            <>
                              <span>·</span>
                              <span className="cc-set-diag-headline">{diag.headline}</span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="v3-channel-card-actions cc-set-row-actions">
                      <button
                        type="button"
                        className="cc-set-act-btn v3-channel-url-copy-btn"
                        aria-label={`复制 ${ch.name} Base URL`}
                        title="复制 Base URL"
                        onClick={async () => {
                          const ok = await copyTextToClipboard(ch.baseUrl);
                          if (ok) {
                            setCopiedUrlId(ch.id);
                            onToast?.('已复制 Base URL');
                            if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
                            copyTimerRef.current = window.setTimeout(() => {
                              setCopiedUrlId(null);
                              copyTimerRef.current = null;
                            }, 1600);
                          } else {
                            setError('复制 Base URL 失败，请手动选中复制');
                          }
                        }}
                      >
                        {copiedUrlId === ch.id ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                      </button>
                      <button
                        type="button"
                        className="cc-set-act-btn"
                        disabled={togglingIds.has(ch.id) || deletingId === ch.id}
                        onClick={() => void handleToggleChannelEnabled(ch)}
                      >
                        {togglingIds.has(ch.id) ? '处理中…' : ch.enabled ? '停用' : '启用'}
                      </button>
                      <button
                        type="button"
                        className="cc-set-act-btn"
                        disabled={probingIds.has(ch.id) || deletingId === ch.id}
                        onClick={() => void handleQuickProbeCard(ch)}
                      >
                        <RefreshIcon size={11} className={probingIds.has(ch.id) ? 'v3-spin-icon' : ''} />{' '}
                        {probingIds.has(ch.id) ? (
                          '探测中…'
                        ) : (
                          <span>
                            测试<span className="cc-sr-only">连通</span>
                          </span>
                        )}
                      </button>
                      <button
                        type="button"
                        className="cc-set-act-btn"
                        data-channel-opener={`edit:${ch.id}`}
                        disabled={deletingId === ch.id}
                        onClick={() => openEditChannel(ch)}
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        disabled={deletingId === ch.id}
                        className={`cc-set-act-btn ${deleteConfirm.armedKey === ch.id ? 'v3-inline-confirm-danger is-armed' : 'is-danger'}`}
                        onClick={() =>
                          deleteConfirm.trigger(ch.id, async () => {
                            setDeletingId(ch.id);
                            setError(null);
                            try {
                              await modelChannelsApi.remove(ch.id);
                              const msg = `已删除渠道「${ch.name}」`;
                              setNotice(msg);
                              onToast?.(msg);
                              if (editingId === ch.id) {
                                closeFormImmediately();
                              }
                              await onChanged();
                            } catch (err) {
                              setError(
                                `删除渠道「${ch.name}」失败：${formatUiError(
                                  err,
                                  '请确认宿主机在线与权限后重试',
                                )}`,
                              );
                            } finally {
                              setDeletingId((cur) => (cur === ch.id ? null : cur));
                            }
                          })
                        }
                      >
                        {deletingId === ch.id
                          ? '删除中…'
                          : deleteConfirm.armedKey === ch.id
                            ? '确认删除？'
                            : '删除'}
                      </button>
                    </div>
                  </div>

                  {hasDetails && (
                    <details className="cc-set-details-inline" data-visual-diagnostic="1">
                      <summary>
                        {diag ? '诊断与配额明细' : fp ? '展开双池进度' : '展开用量与端点明细'}
                      </summary>
                      <div className="cc-set-details-body">
                        <div className="cc-set-dir-meta mono">
                          <span>{ch.baseUrl}</span>
                          <span>·</span>
                          <span>
                            {ch.authMode === 'none'
                              ? '免鉴权'
                              : ch.hasApiKey
                                ? `密钥 ${ch.apiKeyMasked}`
                                : '未配置密钥'}
                          </span>
                          <span>·</span>
                          <span>{routing.label}</span>
                          {ch.customHeaderKeys.length > 0 && (
                            <>
                              <span>·</span>
                              <span>请求头 {ch.customHeaderKeys.join(', ')}</span>
                            </>
                          )}
                          <span>·</span>
                          <span>默认 {defaultModel}</span>
                          {ch.lastProbedAt && (
                            <>
                              <span>·</span>
                              <span>
                                探测于{' '}
                                {new Date(ch.lastProbedAt).toLocaleTimeString('zh-CN', {
                                  hour: '2-digit',
                                  minute: '2-digit',
                                  hour12: false,
                                })}
                                {probeLatencyById[ch.id] !== undefined ? ` (${probeLatencyById[ch.id]}ms)` : ''}
                              </span>
                            </>
                          )}
                        </div>

                        {ch.wireProtocol === 'factory_subscription' && fp && (
                          <div style={{ display: 'grid', gap: 6 }}>
                            {(fp.accountEmail || fp.sampledAt) && (
                              <div className="cc-set-dir-meta mono">
                                <span>
                                  {fp.accountEmail
                                    ? `绑定账号：${fp.accountEmail}${fp.orgName ? ` (${fp.orgName})` : ''}`
                                    : 'Droid 官方订阅双池'}
                                </span>
                                {fp.sampledAt && (
                                  <span>
                                    · 同步于{' '}
                                    {new Date(fp.sampledAt).toLocaleTimeString('zh-CN', {
                                      hour: '2-digit',
                                      minute: '2-digit',
                                      hour12: false,
                                    })}
                                  </span>
                                )}
                              </div>
                            )}
                            {renderFactoryPoolRow('Standard 池 (Claude/GPT)', fp.standard)}
                            {renderFactoryPoolRow('Droid Core 池 (DeepSeek/Qwen)', fp.core)}
                          </div>
                        )}

                        {(hasSoftBudget || (ch.usageSummary && ch.usageSummary.sessions > 0)) && (
                          <div style={{ display: 'grid', gap: 4 }}>
                            <div className="cc-set-meter-row">
                              <span className="cc-set-dir-meta-num mono">
                                {PERIOD_LABELS[ch.usageSummary.period] ?? '周期'}用量：{ch.usageSummary.sessions} 会话 ·{' '}
                                {ch.usageSummary.totalTokens.toLocaleString()} tokens
                                {ch.usageSummary.estimatedCostUsd > 0
                                  ? ` · 预估 $${ch.usageSummary.estimatedCostUsd.toFixed(4)}`
                                  : ''}
                              </span>
                              {budgetPct !== null && (
                                <span
                                  className={`cc-set-status-word mono ${
                                    ch.usageSummary?.status === 'exhausted'
                                      ? 'is-alert'
                                      : ch.usageSummary?.status === 'warning'
                                        ? 'is-warn'
                                        : 'is-ok'
                                  }`}
                                >
                                  已用 {Math.round(budgetPct)}%
                                </span>
                              )}
                            </div>
                            {budgetPct !== null && (
                              <div
                                className="cc-set-meter-track"
                                role="progressbar"
                                aria-label={`${ch.name} 软预算已用比例`}
                                aria-valuemin={0}
                                aria-valuemax={100}
                                aria-valuenow={Math.min(100, Math.max(0, Math.round(budgetPct)))}
                              >
                                <div
                                  className={`cc-set-meter-fill ${
                                    ch.usageSummary?.status === 'exhausted'
                                      ? 'is-alert'
                                      : ch.usageSummary?.status === 'warning'
                                        ? 'is-warn'
                                        : ''
                                  }`}
                                  style={{
                                    width: `${Math.min(100, Math.max(2, budgetPct))}%`,
                                  }}
                                />
                              </div>
                            )}
                          </div>
                        )}

                        {ch.lastProbeOk === false && ch.lastProbeError && (
                          <div className="v3-channel-probe-error cc-set-diag-raw mono">
                            上次探测失败：{ch.lastProbeError}
                          </div>
                        )}
                      </div>
                    </details>
                  )}
                </div>
              );
            })}
          </div>

          {remainingChannels > 0 && (
            <div className="cc-set-pager">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setVisibleChannelCount((c) => c + 10)}
              >
                显示更多（剩余 {remainingChannels} 条）
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Add / Edit Channel Form */}
      {formOpen && (
        <form
          ref={formCardRef}
          className="v3-channel-form-card cc-set-form"
          data-escape-trap="true"
          noValidate
          onSubmit={(e) => void handleSaveForm(e)}
        >
          <div className="v3-channel-form-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <strong style={{ fontSize: 14, color: 'var(--ink)' }}>
                {editingId ? '编辑自定义模型渠道' : '新建自定义模型渠道'}
              </strong>
              {isFormDirty && <Badge tone="amber">未保存修改</Badge>}
            </div>
            <button
              type="button"
              className="cc-mini-btn"
              disabled={saving}
              onClick={() => {
                requestCloseForm();
              }}
            >
              ← 返回渠道列表
            </button>
          </div>

          {/* Preset Quick-Fill Strip (create mode only — avoids overwriting edited channels accidentally) */}
          {!editingId && (
            <div>
              <div className="cc-label" style={{ marginBottom: 6 }}>
                一键套用预设模板
              </div>
              <div className="v3-channel-preset-chips">
                {CHANNEL_PRESETS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className={`cc-mini-btn ${lastAppliedPresetId === p.id ? 'active' : ''}`}
                    onClick={() => applyPresetToCurrentForm(p)}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
              {presetNote && <FieldHint tone="warn">{presetNote}</FieldHint>}
            </div>
          )}

          <div className="v3-channel-form-grid-2">
            <label className="cc-field">
              <span className="cc-label">
                {isFactorySubForm ? '订阅账号名称' : '渠道显示名称'}
              </span>
              <input
                className="cc-input"
                required
                value={name}
                onKeyDown={preventImeSubmitOnEnter}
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
                onKeyDown={preventImeSubmitOnEnter}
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
              前往{' '}
              <a
                href="https://app.factory.ai/settings/api-keys"
                target="_blank"
                rel="noopener noreferrer"
                className="mono"
                style={{ color: 'var(--blue)', textDecoration: 'underline', wordBreak: 'break-all' }}
              >
                https://app.factory.ai/settings/api-keys
              </a>{' '}
              为每个 Droid 订阅账号生成一个 <code className="mono">fk-...</code> 密钥并粘贴到下方。添加 2 个账号后，不仅可在模型选择器随时免 Handoff 秒切，Standard 耗尽时还会自动按「账号 2 Standard → Droid Core 开源池」顺序容灾。
            </Banner>
          )}

          <div className="v3-channel-form-grid-2">
            {(isFactorySubForm || authMode !== 'none') && (
              <label className="cc-field">
                <span className="cc-label">
                  {isFactorySubForm ? 'Factory API Key (fk-...)' : 'API Key'}
                  {editingId && editingMaskedKey && !clearSavedApiKey
                    ? `（已加密保存 ${editingMaskedKey}，留空保持不变）`
                    : ''}
                </span>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <input
                    type={showApiKey ? 'text' : 'password'}
                    autoComplete="new-password"
                    className="cc-input mono"
                    style={{ flex: 1, minWidth: 0 }}
                    value={apiKey}
                    disabled={!isFactorySubForm && clearSavedApiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    onKeyDown={preventFormSubmitOnEnter}
                    placeholder={
                      editingId && editingMaskedKey
                        ? `已保存 ${editingMaskedKey} · 输入新密钥可覆盖`
                        : isFactorySubForm
                          ? '粘贴 fk-... 订阅密钥（仅 AES-256-GCM 加密落库）'
                          : '输入上游订阅或 API Key（仅加密落库）'
                    }
                  />
                  <button
                    type="button"
                    className="cc-mini-btn v3-channel-key-toggle-btn"
                    aria-pressed={showApiKey}
                    aria-label={showApiKey ? '隐藏 API Key' : '显示 API Key'}
                    title={
                      editingId && editingMaskedKey && !apiKey
                        ? '云端仅保存加密摘要，无法还原原密钥明文；输入新密钥后可预览'
                        : showApiKey
                          ? '隐藏输入明文'
                          : '显示输入明文'
                    }
                    onClick={() => setShowApiKey((v) => !v)}
                  >
                    {showApiKey ? '隐藏' : '显示'}
                  </button>
                </div>
                {!isFactorySubForm && clearSavedApiKey && (
                  <FieldHint tone="warn">已勾选「清空已保存的 API Key」，取消勾选后可重新输入新密钥。</FieldHint>
                )}
              </label>
            )}

            <div className="cc-field" style={{ justifyContent: 'flex-end' }}>
              <label className="v3-channel-checkbox-field" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12, minHeight: 36 }}>
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                />
                <span>立即在模型选择器中启用此渠道</span>
              </label>
              {!isFactorySubForm && authMode !== 'none' && editingId && editingMaskedKey && (
                <label className="v3-channel-checkbox-field" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--dim)' }}>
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

          {/* Custom HTTP Headers (hidden for Factory official subscriptions) */}
          {!isFactorySubForm && (
          <div className="v3-channel-subbox">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <div>
                <div className="cc-label">自定义请求头（可选 · 如 HTTP-Referer / X-Title / CF-Access-Client-Id）</div>
                {editingId && editingHeaderKeys.length > 0 && !replaceCustomHeaders && customHeaders.length === 0 && (
                  <div style={{ fontSize: 11.5, color: 'var(--dim)', marginTop: 2 }}>
                    已加密保存请求头：<span className="mono">{editingHeaderKeys.join(', ')}</span>（不改动将继续保留）
                  </div>
                )}
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {editingId && editingHeaderKeys.length > 0 && !replaceCustomHeaders && (
                  <button
                    type="button"
                    className="cc-mini-btn"
                    onClick={() => {
                      setReplaceCustomHeaders(true);
                      setExplicitClearHeaders(true);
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
                    setExplicitClearHeaders(false);
                    const id = `hdr-${nextHeaderRowIdRef.current++}`;
                    setCustomHeaders((prev) => [...prev, { id, key: '', value: '' }]);
                  }}
                >
                  + 添加请求头
                </button>
              </div>
            </div>

            {editingId && editingHeaderKeys.length > 0 && replaceCustomHeaders && (
              <div
                className="cc-banner cc-banner-amber"
                style={{ marginTop: 8, display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}
              >
                <span>
                  {customHeaders.length === 0
                    ? `保存后将清空已存请求头：${editingHeaderKeys.join(', ')}`
                    : `保存后将用下方列表替换原有请求头：${editingHeaderKeys.join(', ')}`}
                </span>
                <button
                  type="button"
                  className="cc-mini-btn"
                  onClick={() => {
                    setReplaceCustomHeaders(false);
                    setExplicitClearHeaders(false);
                    setCustomHeaders([]);
                    setShownHeaderIds({});
                  }}
                >
                  撤销并保留原请求头
                </button>
              </div>
            )}

            {customHeaders.length > 0 && (
              <div style={{ display: 'grid', gap: 6, marginTop: 8 }}>
                {customHeaders.map((hdr) => {
                  const isShown = Boolean(shownHeaderIds[hdr.id]);
                  return (
                    <div key={hdr.id} className="v3-channel-header-row">
                      <input
                        className="cc-input mono"
                        placeholder="Header 名称 (如 X-Title)"
                        value={hdr.key}
                        onKeyDown={preventFormSubmitOnEnter}
                        onChange={(e) =>
                          setCustomHeaders((prev) =>
                            prev.map((item) => (item.id === hdr.id ? { ...item, key: e.target.value } : item)),
                          )
                        }
                      />
                      <div style={{ display: 'flex', gap: 4, alignItems: 'center', minWidth: 0 }}>
                        <input
                          type={isShown ? 'text' : 'password'}
                          autoComplete="new-password"
                          className="cc-input mono"
                          style={{ flex: 1, minWidth: 0 }}
                          placeholder="Header 值（加密保存并自动日志脱敏）"
                          value={hdr.value}
                          onKeyDown={preventFormSubmitOnEnter}
                          onChange={(e) =>
                            setCustomHeaders((prev) =>
                              prev.map((item) => (item.id === hdr.id ? { ...item, value: e.target.value } : item)),
                            )
                          }
                        />
                        <button
                          type="button"
                          className="cc-mini-btn v3-channel-key-toggle-btn"
                          aria-pressed={isShown}
                          aria-label={isShown ? '隐藏请求头值' : '显示请求头值'}
                          title={isShown ? '隐藏请求头明文' : '显示请求头明文'}
                          onClick={() =>
                            setShownHeaderIds((prev) => ({ ...prev, [hdr.id]: !prev[hdr.id] }))
                          }
                        >
                          {isShown ? '隐藏' : '显示'}
                        </button>
                      </div>
                      <button
                        type="button"
                        className="cc-mini-btn"
                        aria-label="移除该请求头"
                        onClick={() => {
                          setShownHeaderIds((prev) => {
                            if (!(hdr.id in prev)) return prev;
                            const next = { ...prev };
                            delete next[hdr.id];
                            return next;
                          });
                          setCustomHeaders((prev) => {
                            const next = prev.filter((item) => item.id !== hdr.id);
                            if (next.length === 0 && editingHeaderKeys.length > 0 && !explicitClearHeaders) {
                              setReplaceCustomHeaders(false);
                            }
                            return next;
                          });
                        }}
                      >
                        ×
                      </button>
                    </div>
                  );
                })}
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
                    <label className="v3-channel-checkbox-field" style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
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
                  disabled={
                    formProbeBusy ||
                    (isFactorySubForm
                      ? (!editingId || !editingHasKey) && !apiKey.trim()
                      : !baseUrl.trim())
                  }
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
            {(isFactorySubForm ? (!editingId || !editingHasKey) && !apiKey.trim() : !baseUrl.trim()) && (
              <FieldHint>
                {isFactorySubForm
                  ? '请先在上方粘贴 fk-... 密钥后再执行验证。'
                  : '请先填写有效 Base URL 后再测试连通性。'}
              </FieldHint>
            )}

            {formProbeError && (
              <div style={{ marginTop: 8 }}>
                <Banner tone="error" onDismiss={() => setFormProbeError(null)}>
                  {formProbeError}
                </Banner>
              </div>
            )}

            {probeResult && (
              <div style={{ marginTop: 8, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8, minWidth: 0 }}>
                <Banner tone={probeResult.ok ? 'green' : 'error'}>
                  {probeResult.ok ? (
                    isFactorySubForm ? (
                      <>
                        <CheckIcon size={12} /> 密钥校验通过 · 双池配额已同步（耗时 {probeResult.latencyMs}ms · 发现 {probeDiscoveredModels.length} 个模型
                        {probeResult.inferencePreview ? ` · ${probeResult.inferencePreview}` : ''}）
                      </>
                    ) : (
                      <>
                        <CheckIcon size={12} /> 连通成功（执行节点：<code className="mono">{probeResult.executedVia}</code> ·{' '}
                        {probeResult.latencyMs}ms）· 发现 {probeDiscoveredModels.length} 个模型
                        {probeResult.inferenceOk
                          ? ` · 1-token 推理握手通过${probeResult.inferencePreview ? ` (${probeResult.inferencePreview})` : ''}`
                          : probeResult.error
                            ? ` · 提示：${probeResult.error}`
                            : ''}
                      </>
                    )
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
                        enterKeyHint="search"
                        style={{ flex: '1 1 180px', maxWidth: 260, minWidth: 0, minHeight: 32, fontSize: 12 }}
                        value={discoveredFilter}
                        onKeyDown={preventFormSubmitOnEnter}
                        onChange={(e) => setDiscoveredFilter(e.target.value)}
                        placeholder={`筛选发现的 ${probeDiscoveredModels.length} 个模型…`}
                      />
                      <button
                        type="button"
                        className="cc-mini-btn"
                        onClick={() => importAllFilteredDiscovered(filteredDiscovered)}
                      >
                        导入当前全部 ({filteredDiscovered.length}
                        {filteredDiscovered.length + models.length > 200 ? ' · 上限 200' : ''})
                      </button>
                    </div>
                    <div className="v3-channel-discovered-chips">
                      {filteredDiscovered.slice(0, 60).map((m) => {
                        const added = models.some((x) => x.id === m.id);
                        return (
                          <button
                            key={m.id}
                            type="button"
                            aria-pressed={added}
                            title={added ? `点击移出「${m.id}」` : `点击加入「${m.id}」`}
                            className={`cc-mini-btn mono ${added ? 'active' : ''}`}
                            onClick={() => toggleDiscoveredModel(m.id, m.displayName)}
                          >
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
                              {added ? '✓ ' : '+ '}
                              {m.id}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                    {filteredDiscovered.length > 60 && (
                      <div style={{ fontSize: 11.5, color: 'var(--dim)', marginTop: 4 }}>
                        当前仅展示前 60 / {filteredDiscovered.length} 个模型，请使用上方筛选框快速定位。
                      </div>
                    )}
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
                onChange={(e) => {
                  setManualModelInput(e.target.value);
                  if (manualModelHint) setManualModelHint(null);
                }}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter') return;
                  e.preventDefault();
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  addManualModel();
                }}
                placeholder="手动输入模型 ID（如 claude-sonnet-4-6 / gpt-5.4 / deepseek-reasoner）并按添加"
              />
              <Button type="button" size="sm" onClick={addManualModel}>
                添加模型
              </Button>
            </div>
            {manualModelHint && (
              <div style={{ fontSize: 11.5, color: 'var(--amber)', marginBottom: 6 }} role="status">
                {manualModelHint}
              </div>
            )}
            {priceHint && (
              <div style={{ fontSize: 11.5, color: 'var(--red)', marginBottom: 6 }} role="alert">
                {priceHint}
              </div>
            )}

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
                          step="any"
                          min="0"
                          className="cc-input mono"
                          placeholder="In $/1M"
                          aria-label={`${m.id} 输入百万 Token 单价`}
                          value={m.inputPricePer1M ?? ''}
                          onKeyDown={preventFormSubmitOnEnter}
                          onChange={(e) => updateModelPrice(m.id, 'inputPricePer1M', e.target.value)}
                        />
                        <input
                          type="number"
                          step="any"
                          min="0"
                          className="cc-input mono"
                          placeholder="Out $/1M"
                          aria-label={`${m.id} 输出百万 Token 单价`}
                          value={m.outputPricePer1M ?? ''}
                          onKeyDown={preventFormSubmitOnEnter}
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
                <span className="cc-set-collapse-toggle mono">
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
                        onKeyDown={preventFormSubmitOnEnter}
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
                        onKeyDown={preventFormSubmitOnEnter}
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
                        onKeyDown={preventFormSubmitOnEnter}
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
              <span className="cc-set-collapse-toggle mono">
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
                      min="1"
                      step="1"
                      className="cc-input mono"
                      value={budgetMaxTokens}
                      onKeyDown={preventFormSubmitOnEnter}
                      onChange={(e) => setBudgetMaxTokens(e.target.value)}
                      placeholder="不限（如 10000000）"
                    />
                  </label>
                  <label className="cc-field">
                    <span className="cc-label">周期预估金额上限 (USD)</span>
                    <input
                      type="number"
                      min="0.01"
                      step="any"
                      className="cc-input mono"
                      value={budgetMaxCostUsd}
                      onKeyDown={preventFormSubmitOnEnter}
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
                      step="1"
                      className="cc-input mono"
                      value={budgetWarnPercent}
                      onKeyDown={preventFormSubmitOnEnter}
                      onChange={(e) => setBudgetWarnPercent(e.target.value)}
                    />
                  </label>
                  <label className="v3-channel-checkbox-field" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12, paddingTop: 16 }}>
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

          {error && (
            <div ref={errorBannerRef}>
              <Banner tone="error" onDismiss={() => setError(null)}>
                {error}
              </Banner>
            </div>
          )}

          <div className="v3-channel-form-footer cc-set-form-footer">
            <Button
              type="button"
              variant="ghost"
              disabled={saving}
              onClick={() => {
                requestCloseForm();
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

      <ConfirmModal
        open={discardConfirmOpen}
        title="放弃未保存的渠道修改？"
        description="当前渠道配置包含尚未保存的改动，返回列表将丢失这些编辑内容。"
        confirmLabel="放弃并返回"
        cancelLabel="继续编辑"
        danger={false}
        onCancel={() => setDiscardConfirmOpen(false)}
        onConfirm={closeFormImmediately}
      />
    </div>
  );
}
