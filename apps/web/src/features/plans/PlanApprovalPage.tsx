import type { HarnessKind } from '@cc-agent/protocol';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  tasksApi,
  usageApi,
  type HostItem,
  type ModelChannelItem,
  type PlanStepItem,
  type QuotaStateItem,
  type StandardRole,
  type StoredHarnessCatalogItem,
  type SubscriptionQuotaCardItem,
  type TaskItem,
  type TaskPlanResponse,
} from '../../lib/api';
import { useConfirmArm } from '../../components/ui/ConfirmArm';
import { CheckIcon, CloseIcon, RefreshIcon } from '../../components/ui/icons';
import {
  Badge,
  Banner,
  Button,
  Card,
  FieldHint,
  HarnessBadge,
  StatePanel,
  StudioSelect,
  type StudioSelectOption,
} from '../../components/ui/primitives';
import {
  EFFORT_LABELS,
  formatModelOptionLabel,
  resolveChannelModels,
  resolveHarnessModels,
} from '../../lib/modelCatalog';
import {
  extractFactoryDualPools,
  inferAntigravityPoolKeyForModel,
  isDroidCoreModel,
  selectAntigravityPoolQuotas,
  selectChannelQuotaDisplay,
  selectModelAwareHarnessQuota,
} from '../../lib/quotaDisplay';
import { formatShortcutForOs, useCopyFeedback } from '../../lib/shortcuts';
import { formatUiError } from '../../lib/uiError';
import { ROLE_META } from '../board/KanbanBoardPage';

const STEP_STATUS_LABELS: Record<string, string> = {
  pending: '待派发',
  dispatched: '已派发',
  running: '运行中',
  completed: '已完成',
  failed: '失败',
};

const PLAN_STATUS_LABELS: Record<string, { label: string; tone: 'purple' | 'green' | 'red' | 'default' }> = {
  pending_review: { label: '计划待确认', tone: 'purple' },
  approved: { label: '已确认派发', tone: 'green' },
  rejected: { label: '已退回修改', tone: 'red' },
};

const HARNESS_SUBSCRIPTION_ORDER: HarnessKind[] = ['claude', 'codex', 'antigravity', 'droid', 'dsh'];

const HARNESS_SUBSCRIPTION_LABELS: Record<HarnessKind, string> = {
  claude: 'Claude Code',
  codex: 'OpenAI Codex',
  antigravity: 'Google Antigravity',
  droid: 'Factory Droid',
  dsh: 'DeepSeek (dsh)',
  pty: 'Terminal',
};

const CUSTOM_MODEL_SENTINEL = '__custom_plan_step_model__';

function formatHostOsShort(os?: string | null): string {
  const low = (os ?? '').trim().toLowerCase();
  if (low === 'windows' || low === 'win32') return 'Windows';
  if (low === 'darwin' || low === 'macos') return 'macOS';
  if (low === 'linux') return 'Linux';
  return '';
}

function formatSubscriptionCardQuotaSuffix(card: SubscriptionQuotaCardItem): string {
  const pools = Array.isArray(card.pools) ? card.pools : [];
  if (pools.length > 1) {
    const parts: string[] = [];
    for (const p of pools) {
      const remPct =
        p.window5h?.remainingPercent ??
        p.windowWeekly?.remainingPercent ??
        p.windowMonthly?.remainingPercent ??
        (typeof p.window5h?.usedPercent === 'number'
          ? Math.max(0, Math.round(100 - p.window5h.usedPercent))
          : typeof p.windowWeekly?.usedPercent === 'number'
            ? Math.max(0, Math.round(100 - p.windowWeekly.usedPercent))
            : null);
      const shortName =
        p.key === 'gemini-models'
          ? 'Gem'
          : p.key === 'claude-gpt-models'
            ? 'C·G'
            : p.key === 'standard'
              ? 'Std'
              : p.key === 'core'
                ? 'Core'
                : p.label.replace(/模型池$/, '');
      if (p.status === 'exhausted') {
        parts.push(`${shortName} 已耗尽`);
      } else if (typeof remPct === 'number' && Number.isFinite(remPct)) {
        parts.push(`${shortName} ${Math.round(remPct)}%`);
      }
    }
    if (parts.length > 0) return parts.join(' / ');
  }
  if (card.window5h?.status === 'exhausted' || card.windowWeekly?.status === 'exhausted') {
    return '已耗尽';
  }
  const rem =
    card.window5h?.remainingPercent ??
    card.windowWeekly?.remainingPercent ??
    (typeof card.window5h?.usedPercent === 'number'
      ? Math.max(0, Math.round(100 - card.window5h.usedPercent))
      : typeof card.windowWeekly?.usedPercent === 'number'
        ? Math.max(0, Math.round(100 - card.windowWeekly.usedPercent))
        : null);
  if (typeof rem === 'number' && Number.isFinite(rem)) {
    return `剩余 ${Math.round(rem)}%`;
  }
  return '';
}

function serializePlanStepsForDiff(steps: readonly PlanStepItem[]): string {
  return JSON.stringify(
    steps.map((s, idx) => ({
      stepNo: typeof s.stepNo === 'number' && s.stepNo > 0 ? s.stepNo : idx + 1,
      title: (s.title ?? '').trim(),
      role: s.role,
      goal: (s.goal ?? '').trim(),
      harness: s.harness || 'codex',
      channelId: s.channelId?.trim() || null,
      model: (s.model ?? '').trim(),
      effort: s.effort || '',
      dependsOn: Array.isArray(s.dependsOn) ? [...s.dependsOn] : [],
      designArtifactId: s.designArtifactId ?? null,
    })),
  );
}

function findDependencyCycle(steps: PlanStepItem[]): number[] | null {
  const map = new Map<number, number[]>();
  for (const st of steps) map.set(st.stepNo, st.dependsOn);
  const state = new Map<number, 0 | 1 | 2>();
  const stack: number[] = [];

  function dfs(node: number): number[] | null {
    state.set(node, 1);
    stack.push(node);
    for (const dep of map.get(node) ?? []) {
      if (!map.has(dep)) continue;
      const depState = state.get(dep) ?? 0;
      if (depState === 1) {
        const start = stack.indexOf(dep);
        return [...stack.slice(start), dep];
      }
      if (depState === 0) {
        const cyc = dfs(dep);
        if (cyc) return cyc;
      }
    }
    stack.pop();
    state.set(node, 2);
    return null;
  }

  for (const st of steps) {
    if ((state.get(st.stepNo) ?? 0) === 0) {
      const cyc = dfs(st.stepNo);
      if (cyc) return cyc;
    }
  }
  return null;
}

interface PlanStepExecutorFieldsProps {
  stepNo: number;
  harness: HarnessKind;
  channelId: string | null;
  model: string;
  effort: string;
  disabled: boolean;
  targetHost: HostItem | null;
  subscriptionCards: SubscriptionQuotaCardItem[];
  quotas: QuotaStateItem[];
  modelCatalogs: StoredHarnessCatalogItem[];
  enabledChannels: ModelChannelItem[];
  channelById: Map<string, ModelChannelItem>;
  onChange: (patch: Partial<PlanStepItem>) => void;
}

function PlanStepExecutorFields({
  stepNo,
  harness,
  channelId,
  model,
  effort,
  disabled,
  targetHost,
  subscriptionCards,
  quotas,
  modelCatalogs,
  enabledChannels,
  channelById,
  onChange,
}: PlanStepExecutorFieldsProps) {
  const [customModelOpen, setCustomModelOpen] = useState(false);
  const [customModelDraft, setCustomModelDraft] = useState(model);
  const hostId = targetHost?.id ?? null;

  const selectedChannel = channelId ? channelById.get(channelId) ?? null : null;
  const resolvedCatalog = useMemo(
    () =>
      selectedChannel
        ? resolveChannelModels(selectedChannel, model, modelCatalogs, hostId)
        : resolveHarnessModels(modelCatalogs, hostId, harness, model),
    [selectedChannel, modelCatalogs, hostId, harness, model],
  );
  const supportedEfforts = useMemo(
    () => resolvedCatalog.effortsForModel(model || resolvedCatalog.defaultModel),
    [resolvedCatalog, model],
  );
  const agyPools = useMemo(() => selectAntigravityPoolQuotas(quotas, hostId), [quotas, hostId]);

  const sourceOptions = useMemo<StudioSelectOption[]>(() => {
    const nativeCardByKind = new Map<string, SubscriptionQuotaCardItem>();
    const channelCardById = new Map<string, SubscriptionQuotaCardItem>();
    for (const card of subscriptionCards) {
      if (card.channelId) {
        channelCardById.set(card.channelId, card);
      } else if (!hostId || card.hostId === hostId) {
        nativeCardByKind.set(card.harness, card);
      }
    }

    const formatChannelLabel = (ch: ModelChannelItem, isFactorySub: boolean): string => {
      const chQuota = selectChannelQuotaDisplay(quotas, ch.id, hostId);
      const card = channelCardById.get(ch.id);
      if (isFactorySub) {
        const prefix = `Factory Droid · ${ch.name}`;
        const fp = extractFactoryDualPools(chQuota?.quota ?? null, ch);
        if (fp) {
          if (fp.standard.exhausted && fp.core.exhausted) return `${prefix} · 已耗尽`;
          if (fp.standard.exhausted) {
            return `${prefix} · Std 已耗尽 / Core ${fp.core.effectiveRemainingPct}%`;
          }
          if (fp.core.exhausted) {
            return `${prefix} · Std ${fp.standard.effectiveRemainingPct}% / Core 已耗尽`;
          }
          return `${prefix} · Std ${fp.standard.effectiveRemainingPct}% / Core ${fp.core.effectiveRemainingPct}%`;
        }
        const cardSuffix = card ? formatSubscriptionCardQuotaSuffix(card) : '';
        if (cardSuffix) return `${prefix} · ${cardSuffix}`;
        if (chQuota?.exhausted) return `${prefix} · 已耗尽`;
        if (chQuota?.shortBadgeText) return `${prefix} · ${chQuota.shortBadgeText}`;
        return prefix;
      }
      const base = `${ch.name} (${ch.carrierHarness})`;
      const budgetPct = ch.usageSummary?.budgetUsedPercent ?? null;
      if (
        chQuota?.exhausted ||
        ch.usageSummary?.status === 'exhausted' ||
        (budgetPct !== null && budgetPct >= 100)
      ) {
        return `${base} · 已耗尽`;
      }
      if (budgetPct !== null) {
        return `${base} · 剩余 ${Math.max(0, Math.round(100 - budgetPct))}%`;
      }
      const cardSuffix = card ? formatSubscriptionCardQuotaSuffix(card) : '';
      if (cardSuffix) return `${base} · ${cardSuffix}`;
      if (chQuota?.shortBadgeText) return `${base} · ${chQuota.shortBadgeText}`;
      return base;
    };

    const factoryChannels = enabledChannels.filter(
      (ch) => ch.wireProtocol === 'factory_subscription',
    );
    const otherChannels = enabledChannels.filter(
      (ch) => ch.wireProtocol !== 'factory_subscription',
    );

    const opts: StudioSelectOption[] = [];
    const hostName = targetHost?.name ?? '';
    const osShort = formatHostOsShort(targetHost?.os);
    const nativeGroup = hostName
      ? `本机原生订阅 · ${hostName}${osShort ? ` (${osShort})` : ''}${targetHost && !targetHost.online ? ' · 离线' : ''}`
      : '内置订阅 CLI';

    for (const kind of HARNESS_SUBSCRIPTION_ORDER) {
      const card = nativeCardByKind.get(kind);
      const cliEntry = targetHost?.clis?.find((c) => c.kind.toLowerCase() === kind);
      const catEntry = hostId
        ? modelCatalogs.find((c) => c.hostId === hostId && c.harness === kind)
        : undefined;
      const isCurrent = !channelId && harness === kind;
      const hasExplicitCliList = Boolean(
        targetHost && Array.isArray(targetHost.clis) && targetHost.clis.length > 0,
      );
      const isInstalled = cliEntry
        ? cliEntry.installed !== false
        : catEntry
          ? catEntry.installed !== false
          : !hasExplicitCliList;

      if (targetHost && !card && !isCurrent && !isInstalled) {
        continue;
      }

      const baseTitle = HARNESS_SUBSCRIPTION_LABELS[kind] || kind;
      const hostPrefix = hostName ? `${baseTitle} · ${hostName}` : baseTitle;
      if (targetHost && cliEntry && cliEntry.installed === false) {
        opts.push({
          value: `builtin:${kind}`,
          label: `${hostPrefix} · 未安装`,
          group: nativeGroup,
        });
        continue;
      }

      let quotaSuffix = '';
      if (kind === 'antigravity' && agyPools.pools.length > 0) {
        const bothExhausted = agyPools.pools.every((p) => p.exhausted);
        if (bothExhausted) {
          quotaSuffix = ' · 已耗尽';
        } else {
          const parts: string[] = [];
          if (agyPools.gemini?.effectiveRemainingPct != null) {
            parts.push(`Gem ${agyPools.gemini.effectiveRemainingPct}%`);
          }
          if (agyPools.claudeGpt?.effectiveRemainingPct != null) {
            parts.push(`C/G ${agyPools.claudeGpt.effectiveRemainingPct}%`);
          }
          if (parts.length > 0) quotaSuffix = ` · ${parts.join(' / ')}`;
        }
      } else if (card) {
        const cardQ = formatSubscriptionCardQuotaSuffix(card);
        if (cardQ) quotaSuffix = ` · ${cardQ}`;
      }
      if (!quotaSuffix && hostId) {
        const qDisp = selectModelAwareHarnessQuota(quotas, kind, undefined, hostId);
        if (qDisp?.exhausted) {
          quotaSuffix = ' · 已耗尽';
        } else if (qDisp?.shortBadgeText) {
          quotaSuffix = ` · ${qDisp.shortBadgeText}`;
        }
      }
      const planTag =
        card &&
        card.planSource !== 'unconfigured' &&
        card.planLabel &&
        !card.planLabel.includes('待选') &&
        !card.planLabel.includes('直显')
          ? ` [${card.planLabel.split('(')[0]?.trim() || card.planLabel}]`
          : '';

      opts.push({
        value: `builtin:${kind}`,
        label: `${hostPrefix}${planTag}${quotaSuffix}`,
        group: nativeGroup,
      });
    }

    for (const ch of factoryChannels) {
      opts.push({
        value: `channel:${ch.id}`,
        label: formatChannelLabel(ch, true),
        group: '跨主机共享订阅渠道',
      });
    }
    for (const ch of otherChannels) {
      opts.push({
        value: `channel:${ch.id}`,
        label: formatChannelLabel(ch, false),
        group: '自定义模型渠道',
      });
    }
    if (channelId && !enabledChannels.some((c) => c.id === channelId)) {
      opts.push({
        value: `channel:${channelId}`,
        label: selectedChannel
          ? `${selectedChannel.name} · 已停用`
          : `已删除渠道 (${channelId.slice(0, 8)})`,
        group: '失效渠道',
      });
    }
    const expectedVal = channelId ? `channel:${channelId}` : `builtin:${harness}`;
    if (!opts.some((o) => o.value === expectedVal)) {
      opts.unshift({
        value: expectedVal,
        label: channelId
          ? `渠道 ${channelId}`
          : HARNESS_SUBSCRIPTION_LABELS[harness] || harness,
        group: nativeGroup,
      });
    }
    return opts;
  }, [
    subscriptionCards,
    hostId,
    quotas,
    enabledChannels,
    targetHost,
    modelCatalogs,
    channelId,
    harness,
    agyPools,
    selectedChannel,
  ]);

  const modelOptions = useMemo<StudioSelectOption[]>(() => {
    const chQuota = selectedChannel
      ? selectChannelQuotaDisplay(quotas, selectedChannel.id, hostId)
      : null;
    const chFactoryPools =
      selectedChannel?.wireProtocol === 'factory_subscription'
        ? extractFactoryDualPools(chQuota?.quota ?? null, selectedChannel)
        : null;

    const list: StudioSelectOption[] = resolvedCatalog.models.map((m) => {
      let poolExhausted = false;
      if (chFactoryPools) {
        poolExhausted = isDroidCoreModel(m.id)
          ? chFactoryPools.core.exhausted
          : chFactoryPools.standard.exhausted;
      } else if (!selectedChannel && harness === 'antigravity') {
        const poolKey = inferAntigravityPoolKeyForModel(m.id);
        poolExhausted =
          poolKey === 'claude-gpt-models'
            ? Boolean(agyPools.claudeGpt?.exhausted)
            : poolKey === 'gemini-models'
              ? Boolean(agyPools.gemini?.exhausted)
              : false;
      } else if (!selectedChannel && harness === 'droid' && hostId) {
        poolExhausted = Boolean(
          selectModelAwareHarnessQuota(quotas, 'droid', m.id, hostId)?.exhausted,
        );
      }
      const baseLabel = formatModelOptionLabel(m);
      return {
        value: m.id,
        label: poolExhausted ? `${baseLabel} [该模型池已耗尽]` : baseLabel,
        mono: true,
      };
    });
    if (model && !list.some((o) => o.value === model)) {
      list.unshift({ value: model, label: model, mono: true });
    }
    list.push({
      value: CUSTOM_MODEL_SENTINEL,
      label: '✎ 手动输入模型 ID…',
      group: '自定义',
    });
    return list;
  }, [resolvedCatalog.models, selectedChannel, quotas, hostId, harness, agyPools, model]);

  const effortOptions = useMemo<StudioSelectOption[]>(() => {
    if (supportedEfforts.length === 1) {
      const single = supportedEfforts[0]!;
      const isNoReasoning = single === 'none' || single === 'off';
      const cleanLabel = (EFFORT_LABELS[single] ?? single).replace(/^推理 · /, '');
      return [
        {
          value: single,
          label: isNoReasoning ? '不支持推理调节' : `固定 · ${cleanLabel}`,
        },
      ];
    }
    const base = supportedEfforts.length > 0 ? supportedEfforts : ['low', 'medium', 'high'];
    const list = effort && !base.includes(effort) ? [effort, ...base] : base;
    return list.map((e) => ({
      value: e,
      label: EFFORT_LABELS[e] ?? e,
    }));
  }, [supportedEfforts, effort]);

  const effectiveModelVal = model || resolvedCatalog.defaultModel || '';
  const effectiveEffortVal =
    effort ||
    resolvedCatalog.defaultEffort ||
    supportedEfforts[0] ||
    'high';

  function handleSourceChange(raw: string) {
    setCustomModelOpen(false);
    if (raw.startsWith('channel:')) {
      const cid = raw.slice('channel:'.length);
      const ch = channelById.get(cid);
      if (!ch) return;
      const cat = resolveChannelModels(ch, undefined, modelCatalogs, hostId);
      const nextModel = cat.defaultModel || '';
      const effs = cat.effortsForModel(nextModel);
      const nextEffort = effs.includes(cat.defaultEffort) ? cat.defaultEffort : (effs[0] || 'high');
      onChange({
        harness: ch.carrierHarness,
        channelId: ch.id,
        model: nextModel,
        effort: nextEffort,
      });
    } else {
      const nextH = (raw.replace(/^builtin:/, '') || 'codex') as HarnessKind;
      const cat = resolveHarnessModels(modelCatalogs, hostId, nextH);
      const nextModel = cat.defaultModel;
      const effs = cat.effortsForModel(nextModel);
      const nextEffort = effs.includes(cat.defaultEffort) ? cat.defaultEffort : (effs[0] || 'high');
      onChange({
        harness: nextH,
        channelId: null,
        model: nextModel,
        effort: nextEffort,
      });
    }
  }

  function handleModelChange(nextVal: string) {
    if (nextVal === CUSTOM_MODEL_SENTINEL) {
      setCustomModelDraft(model);
      setCustomModelOpen(true);
      return;
    }
    setCustomModelOpen(false);
    const effs = resolvedCatalog.effortsForModel(nextVal);
    const nextEffort = effs.includes(effectiveEffortVal)
      ? effectiveEffortVal
      : (effs.includes(resolvedCatalog.defaultEffort)
          ? resolvedCatalog.defaultEffort
          : (effs[0] || effectiveEffortVal));
    onChange({ model: nextVal, effort: nextEffort });
  }

  function commitCustomModel() {
    const trimmed = customModelDraft.trim();
    if (!trimmed) {
      setCustomModelOpen(false);
      return;
    }
    const effs = resolvedCatalog.effortsForModel(trimmed);
    const nextEffort = effs.includes(effectiveEffortVal) ? effectiveEffortVal : (effs[0] || 'high');
    onChange({ model: trimmed, effort: nextEffort });
    setCustomModelOpen(false);
  }

  return (
    <>
      <div className="cc-field">
        <span className="cc-label">订阅 / 执行器</span>
        <StudioSelect
          ariaLabel={`步骤 ${stepNo} 执行器`}
          disabled={disabled}
          value={channelId ? `channel:${channelId}` : `builtin:${harness}`}
          onChange={handleSourceChange}
          options={sourceOptions}
        />
      </div>
      <div className="cc-field">
        <span className="cc-label">模型与推理</span>
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1.45fr) minmax(0, 1fr)', gap: 6 }}>
          {customModelOpen ? (
            <div style={{ display: 'flex', gap: 4, gridColumn: '1 / -1' }} data-escape-trap="true">
              <input
                className="cc-input mono"
                aria-label={`步骤 ${stepNo} 自定义模型 ID`}
                autoFocus
                value={customModelDraft}
                placeholder="输入模型 ID"
                onChange={(e) => setCustomModelDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    e.stopPropagation();
                    commitCustomModel();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    setCustomModelOpen(false);
                  }
                }}
              />
              <Button type="button" size="sm" variant="primary" onClick={commitCustomModel}>
                确定
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label="取消自定义模型输入"
                onClick={() => setCustomModelOpen(false)}
              >
                <CloseIcon size={12} />
              </Button>
            </div>
          ) : (
            <>
              <StudioSelect
                ariaLabel={`步骤 ${stepNo} 模型`}
                disabled={disabled}
                value={effectiveModelVal}
                onChange={handleModelChange}
                options={modelOptions}
              />
              <StudioSelect
                ariaLabel={`步骤 ${stepNo} 推理强度`}
                disabled={disabled || supportedEfforts.length === 1}
                value={effectiveEffortVal}
                onChange={(nextEff) => onChange({ effort: nextEff })}
                options={effortOptions}
              />
            </>
          )}
        </div>
      </div>
    </>
  );
}

interface PlanApprovalPageProps {
  task: TaskItem;
  hosts?: HostItem[];
  quotas?: QuotaStateItem[];
  modelCatalogs?: StoredHarnessCatalogItem[];
  modelChannels?: ModelChannelItem[];
  onBack?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onOpenSubtask: (taskId: string) => void;
  onPlanChanged: () => Promise<void>;
}

export function PlanApprovalPage({
  task,
  hosts = [],
  quotas = [],
  modelCatalogs = [],
  modelChannels = [],
  onBack,
  onDirtyChange,
  onOpenSubtask,
  onPlanChanged,
}: PlanApprovalPageProps) {
  const [data, setData] = useState<TaskPlanResponse | null>(null);
  const [steps, setSteps] = useState<PlanStepItem[]>([]);
  const [savedStepsBaseline, setSavedStepsBaseline] = useState<PlanStepItem[]>([]);
  const [subscriptionCards, setSubscriptionCards] = useState<SubscriptionQuotaCardItem[]>([]);
  const [depDrafts, setDepDrafts] = useState<Record<number, string>>({});
  const [feedback, setFeedback] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [activeAction, setActiveAction] = useState<'save' | 'approve' | 'reject' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedSnapshot, setSavedSnapshot] = useState('[]');
  const [copiedSubtaskId, setCopiedSubtaskId] = useState<string | null>(null);
  const [depAdjustedNotes, setDepAdjustedNotes] = useState<Record<number, string>>({});
  const loadSeqRef = useRef(0);
  const inFlightRef = useRef(false);
  const backConfirm = useConfirmArm(3500);
  const approveConfirm = useConfirmArm(4000);
  const refreshConfirm = useConfirmArm(3500);
  const { disarm: disarmBack } = backConfirm;
  const { disarm: disarmApprove } = approveConfirm;
  const { disarm: disarmRefresh } = refreshConfirm;
  const copyFb = useCopyFeedback(1600);

  const targetHost = useMemo(
    () => hosts.find((h) => h.id === task.hostId) ?? null,
    [hosts, task.hostId],
  );
  const enabledChannels = useMemo(
    () => modelChannels.filter((c) => c.enabled),
    [modelChannels],
  );
  const channelById = useMemo(
    () => new Map(modelChannels.map((c) => [c.id, c])),
    [modelChannels],
  );

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    setLoadFailed(false);
    try {
      const [res, subDashRes] = await Promise.all([
        tasksApi.getPlan(task.id),
        usageApi.subscriptions().catch(() => null),
      ]);
      if (seq !== loadSeqRef.current) return;
      setData(res);
      if (subDashRes && Array.isArray(subDashRes.items)) {
        setSubscriptionCards(subDashRes.items);
      }
      const nextSteps = res.plan?.steps ?? [];
      setSteps(nextSteps);
      setSavedStepsBaseline(nextSteps.map((s) => ({ ...s, dependsOn: [...s.dependsOn] })));
      setSavedSnapshot(serializePlanStepsForDiff(nextSteps));
      const drafts: Record<number, string> = {};
      nextSteps.forEach((st, idx) => {
        drafts[idx] = st.dependsOn.join(', ');
      });
      setDepDrafts(drafts);
      setDepAdjustedNotes({});
      disarmRefresh();
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setLoadFailed(true);
      setError(formatUiError(err, '加载任务计划失败'));
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [task.id, disarmRefresh]);

  useEffect(() => {
    disarmBack();
    disarmApprove();
    disarmRefresh();
    inFlightRef.current = false;
    setActiveAction(null);
    setDepAdjustedNotes({});
    setCopiedSubtaskId(null);
    setData(null);
    setSteps([]);
    setSavedStepsBaseline([]);
    setDepDrafts({});
    setFeedback('');
    setNotice(null);
    setSavedMsg(null);
    setError(null);
    setLoadFailed(false);
    setSavedSnapshot('[]');
    void load();
  }, [task.id, load, disarmBack, disarmApprove, disarmRefresh]);

  const validStepNos = useMemo(() => new Set(steps.map((s) => s.stepNo)), [steps]);

  function parseDependsOn(raw: string, stepNo: number): number[] {
    const seen = new Set<number>();
    const out: number[] = [];
    for (const part of raw.split(/[,，\s]+/)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const n = Number(trimmed);
      if (Number.isInteger(n) && n > 0 && n !== stepNo && validStepNos.has(n) && !seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
    return out;
  }

  function diagnoseDepInput(raw: string, stepNo: number): string | null {
    const invalidTokens: string[] = [];
    const selfRefs: string[] = [];
    const outOfRange: string[] = [];
    for (const part of raw.split(/[,，\s]+/)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const n = Number(trimmed);
      if (!Number.isInteger(n) || n <= 0) {
        invalidTokens.push(trimmed);
      } else if (n === stepNo) {
        selfRefs.push(trimmed);
      } else if (!validStepNos.has(n)) {
        outOfRange.push(trimmed);
      }
    }
    const msgs: string[] = [];
    if (invalidTokens.length > 0) msgs.push(`忽略非数字项：${invalidTokens.join('、')}`);
    if (selfRefs.length > 0) msgs.push(`不能依赖当前步骤自身 (${stepNo})`);
    if (outOfRange.length > 0) msgs.push(`步骤编号不存在：${outOfRange.join('、')}`);
    return msgs.length > 0 ? msgs.join('；') : null;
  }

  const dependencyCycle = useMemo(() => findDependencyCycle(steps), [steps]);

  function updateStep(index: number, patch: Partial<PlanStepItem>) {
    setSavedMsg(null);
    setSteps((prev) => prev.map((st, idx) => (idx === index ? { ...st, ...patch } : st)));
  }

  const plan = data?.plan ?? null;
  const editable = plan?.status === 'pending_review' || plan?.status === 'rejected';
  const canEditModelsPostApproval =
    plan?.status === 'approved' && steps.some((s) => s.status !== 'completed');
  const canSaveSteps = Boolean(plan && (editable || canEditModelsPostApproval));
  const busy = activeAction !== null;
  const isDirty = canSaveSteps && serializePlanStepsForDiff(steps) !== savedSnapshot;
  const hasUnsavedWork = isDirty || (editable && Boolean(feedback.trim()));
  const readyCount = steps.filter((s) => s.dependsOn.length === 0).length;

  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  useEffect(() => {
    onDirtyChangeRef.current?.(hasUnsavedWork);
  }, [hasUnsavedWork]);
  useEffect(() => {
    return () => {
      onDirtyChangeRef.current?.(false);
    };
  }, []);

  const stepValidationErrors = useMemo(() => {
    const map = new Map<number, { title?: string; goal?: string }>();
    if (!editable) return map;
    steps.forEach((st, idx) => {
      const errs: { title?: string; goal?: string } = {};
      if (!st.title.trim()) errs.title = '步骤标题不能为空';
      if (!st.goal.trim()) errs.goal = '执行目标不能为空';
      if (errs.title || errs.goal) map.set(idx, errs);
    });
    return map;
  }, [editable, steps]);
  const hasValidationError = stepValidationErrors.size > 0;

  useEffect(() => {
    if (!hasUnsavedWork) {
      if (backConfirm.armed) disarmBack();
      if (refreshConfirm.armed) disarmRefresh();
    }
  }, [hasUnsavedWork, backConfirm.armed, refreshConfirm.armed, disarmBack, disarmRefresh]);

  function normalizeStepsForSubmit(rawSteps: readonly PlanStepItem[]): PlanStepItem[] {
    return rawSteps.map((s) => ({
      ...s,
      harness: s.harness || 'codex',
      channelId: s.channelId?.trim() ? s.channelId.trim() : null,
      model: s.model?.trim() || undefined,
      effort: s.effort || 'high',
    }));
  }

  async function handleSave() {
    if (inFlightRef.current || !canSaveSteps) return;
    if (hasValidationError) {
      setError('存在空白的步骤标题或执行目标，请补充完整后再保存');
      return;
    }
    if (dependencyCycle) {
      setError(`检测到循环依赖（${dependencyCycle.join(' → ')}），请先解除后再保存`);
      return;
    }
    inFlightRef.current = true;
    setActiveAction('save');
    setError(null);
    setNotice(null);
    setSavedMsg(null);
    try {
      const cleanSteps = normalizeStepsForSubmit(steps);
      const prevByStepNo = new Map(savedStepsBaseline.map((s) => [s.stepNo, s]));
      const updateRes = await tasksApi.updatePlan(task.id, cleanSteps);

      // If plan is already approved and any already-dispatched/failed subtask had its subscription/model modified,
      // synchronize that child subtask immediately (and auto-resume/retry if it failed)!
      let syncedSubtaskCount = 0;
      if (plan?.status === 'approved') {
        for (const st of cleanSteps) {
          if (!st.subtaskId || st.status === 'completed') continue;
          const prev = prevByStepNo.get(st.stepNo);
          if (!prev) continue;
          const prevH = prev.harness || 'codex';
          const nextH = st.harness || 'codex';
          const prevCid = prev.channelId?.trim() || null;
          const nextCid = st.channelId?.trim() || null;
          const prevM = (prev.model ?? '').trim();
          const nextM = (st.model ?? '').trim();
          const prevE = prev.effort || '';
          const nextE = st.effort || '';
          if (prevH === nextH && prevCid === nextCid && prevM === nextM && prevE === nextE) {
            continue;
          }
          if (prevH === nextH && prevCid === nextCid) {
            await tasksApi.updateSettings(st.subtaskId, {
              ...(nextM ? { model: nextM } : {}),
              ...(nextE ? { effort: nextE } : {}),
            });
            if (st.status === 'failed') {
              await tasksApi.sendMessage(
                st.subtaskId,
                st.goal.trim() || '请基于当前任务目标与上下文继续执行。',
              );
            }
          } else {
            await tasksApi.switchExecutor(st.subtaskId, {
              targetHarness: nextH,
              targetChannelId: nextCid,
              ...(nextM ? { targetModel: nextM } : {}),
              ...(nextE ? { targetEffort: nextE } : {}),
              executionMode: st.status === 'failed' ? 'resume_interrupted' : 'stage',
              reason: '经理执行计划调整子任务订阅与模型',
            });
          }
          syncedSubtaskCount++;
        }
      }

      const persistedSteps =
        Array.isArray((updateRes as { steps?: PlanStepItem[] })?.steps) &&
        (updateRes as { steps: PlanStepItem[] }).steps.length > 0
          ? (updateRes as { steps: PlanStepItem[] }).steps
          : cleanSteps;
      setSteps(persistedSteps);
      setSavedStepsBaseline(persistedSteps.map((s) => ({ ...s, dependsOn: [...s.dependsOn] })));
      setSavedSnapshot(serializePlanStepsForDiff(persistedSteps));
      setSavedMsg('已保存');
      setNotice(
        syncedSubtaskCount > 0
          ? `已保存计划步骤修改，并已同步更新 ${syncedSubtaskCount} 个关联子任务的执行模型`
          : '已保存计划步骤修改',
      );
      await load();
      if (syncedSubtaskCount > 0) {
        await onPlanChanged();
      }
    } catch (err) {
      setError(formatUiError(err, '保存计划失败'));
    } finally {
      inFlightRef.current = false;
      setActiveAction(null);
    }
  }

  useEffect(() => {
    if (!isDirty || busy) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  async function executeApprove() {
    if (inFlightRef.current) return;
    if (steps.length === 0) {
      setError('当前计划没有可执行步骤，无法确认派发');
      return;
    }
    if (hasValidationError) {
      setError('存在空白的步骤标题或执行目标，请补充完整后再确认派发');
      return;
    }
    if (dependencyCycle) {
      setError(`检测到循环依赖（${dependencyCycle.join(' → ')}），请先修正前置依赖`);
      return;
    }
    inFlightRef.current = true;
    setActiveAction('approve');
    setError(null);
    setNotice(null);
    setSavedMsg(null);
    try {
      const cleanSteps = normalizeStepsForSubmit(steps);
      try {
        await tasksApi.updatePlan(task.id, cleanSteps);
        setSteps(cleanSteps);
        setSavedStepsBaseline(cleanSteps.map((s) => ({ ...s, dependsOn: [...s.dependsOn] })));
        setSavedSnapshot(serializePlanStepsForDiff(cleanSteps));
      } catch (err) {
        setError(`保存步骤修改失败（尚未派发）：${formatUiError(err, '请重试')}`);
        return;
      }
      try {
        const res = await tasksApi.approvePlan(task.id);
        setNotice(`计划已确认！已并行派发 ${res.dispatchedSubtaskIds.length} 个就绪子任务，并已唤醒编排者。`);
        await load();
        await onPlanChanged();
      } catch (err) {
        setError(`步骤修改已保存，但确认派发失败：${formatUiError(err, '请重试确认派发')}`);
      }
    } finally {
      inFlightRef.current = false;
      setActiveAction(null);
    }
  }

  async function handleReject() {
    if (inFlightRef.current) return;
    if (!feedback.trim()) {
      setError('请填写退回修改意见，以便编排者重拟计划');
      return;
    }
    inFlightRef.current = true;
    setActiveAction('reject');
    setError(null);
    setNotice(null);
    try {
      await tasksApi.rejectPlan(task.id, feedback.trim());
      setNotice('已将修改意见发回编排者重拟计划');
      setFeedback('');
      await load();
      await onPlanChanged();
    } catch (err) {
      setError(formatUiError(err, '退回修改失败'));
    } finally {
      inFlightRef.current = false;
      setActiveAction(null);
    }
  }

  const initialLoading = loading && data === null;
  const refreshing = loading && data !== null;
  const statusMeta = plan
    ? PLAN_STATUS_LABELS[plan.status] ?? { label: plan.status, tone: 'default' as const }
    : null;

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10, minWidth: 0, flex: '1 1 220px' }}>
          {onBack && (
            <Button
              type="button"
              size="sm"
              variant={backConfirm.armed ? 'danger' : 'ghost'}
              onClick={() => {
                if (hasUnsavedWork) {
                  backConfirm.trigger(onBack);
                } else {
                  onBack();
                }
              }}
            >
              {backConfirm.armed ? '确认放弃未保存修改并返回？' : '← 返回工作台'}
            </Button>
          )}
          <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
            <h1 style={{ margin: 0, fontSize: 18, color: 'var(--ink)' }}>经理计划确认 · {task.title}</h1>
            <p style={{ margin: '2px 0 0', fontSize: 12, color: 'var(--dim)' }}>
              审批并按需调整每一步角色、订阅渠道、模型与前置依赖后，系统将并行派发就绪子任务并在完成时自动唤醒编排者
            </p>
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {isDirty ? (
            <Badge tone="amber">有未保存修改</Badge>
          ) : savedMsg ? (
            <span style={{ fontSize: 12, color: 'var(--green)' }} role="status">
              {savedMsg}
            </span>
          ) : null}
          {statusMeta && <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>}
          {canSaveSteps && isDirty && (
            <Button
              type="button"
              size="sm"
              variant="primary"
              loading={activeAction === 'save'}
              loadingLabel="保存中…"
              disabled={busy || Boolean(dependencyCycle) || hasValidationError}
              onClick={() => void handleSave()}
              title={`保存当前步骤订阅与模型修改（${formatShortcutForOs('⌘S')}）`}
            >
              <CheckIcon size={12} />
              保存步骤修改
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant={refreshConfirm.armed ? 'danger' : 'ghost'}
            disabled={loading || busy}
            onClick={() => {
              if (hasUnsavedWork) {
                refreshConfirm.trigger(() => void load());
              } else {
                void load();
              }
            }}
          >
            <RefreshIcon size={12} className={refreshing ? 'v3-spin-icon' : ''} />
            {refreshing ? '刷新中…' : refreshConfirm.armed ? '确认放弃修改并刷新？' : '刷新'}
          </Button>
        </div>
      </div>

      {error && !(loadFailed && !data) && (
        <Banner tone="error" onDismiss={() => setError(null)}>
          {error}
        </Banner>
      )}
      {notice && (
        <Banner tone="green" onDismiss={() => setNotice(null)}>
          {notice}
        </Banner>
      )}
      {dependencyCycle && (
        <Banner tone="error">
          检测到循环依赖：{dependencyCycle.join(' → ')}，请调整前置依赖编号后再保存或派发。
        </Banner>
      )}
      {plan && !editable && statusMeta && (
        <Banner tone="info">
          当前计划状态为「{statusMeta.label}」，步骤配置仅支持只读查看
          {canEditModelsPostApproval ? '（待派发或失败步骤仍可直接切换订阅与模型并保存生效）。' : '。'}
        </Banner>
      )}

      {initialLoading ? (
        <Card title="正在加载拆解计划…">
          <div style={{ fontSize: 12.5, color: 'var(--dim)' }}>读取步骤清单与子任务依赖…</div>
        </Card>
      ) : loadFailed && !data ? (
        <StatePanel
          variant="error"
          title="加载任务计划失败"
          description={error || '网络异常或服务暂不可用，请重试。'}
          actionLabel="重试加载"
          onAction={() => void load()}
        />
      ) : !plan ? (
        <Card title="暂无待确认计划">
          <div style={{ fontSize: 12.5, color: 'var(--dim)' }}>
            当编排者调用平台 MCP 工具 <code className="mono">submit_plan</code> 后，拆解后的子任务计划会在此展示等待您确认。
          </div>
        </Card>
      ) : (
        <div className="cc-plan-grid">
          <div style={{ display: 'grid', gap: 10, minWidth: 0 }}>
            {steps.length === 0 ? (
              <StatePanel
                variant="empty"
                title="计划步骤为空"
                description="当前计划未包含任何可执行步骤，请在右侧填写修改意见退回编排者补充。"
              />
            ) : (
              steps.map((st, idx) => {
                const meta = ROLE_META[st.role] ?? ROLE_META.implementer;
                const rawDep = depDrafts[idx] ?? st.dependsOn.join(', ');
                const depWarning = editable ? diagnoseDepInput(rawDep, st.stepNo) : null;
                const stepErr = stepValidationErrors.get(idx);
                const stepChannel = st.channelId ? channelById.get(st.channelId) ?? null : null;
                const stepModelEditable = editable || st.status !== 'completed';
                return (
                  <Card
                    key={`${st.stepNo}-${idx}`}
                    title={`${String(st.stepNo).padStart(2, '0')} · ${st.title}`}
                    action={
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span className={`cc-role-avatar ${meta.className}`} aria-label={meta.label} title={meta.label}>
                          {meta.short}
                        </span>
                        <Badge
                          tone={
                            st.status === 'completed'
                              ? 'green'
                              : st.status === 'failed'
                                ? 'red'
                                : st.status === 'dispatched'
                                  ? 'blue'
                                  : 'default'
                          }
                        >
                          {STEP_STATUS_LABELS[st.status || 'pending'] ?? st.status ?? '待派发'}
                        </Badge>
                        {st.harness && <HarnessBadge kind={st.harness} />}
                        {stepChannel && <Badge tone="purple">{stepChannel.name}</Badge>}
                      </div>
                    }
                  >
                    <div style={{ display: 'grid', gap: 8 }}>
                      <div className="cc-step-fields">
                        <label className="cc-field">
                          <span className="cc-label">步骤标题</span>
                          <input
                            className="cc-input"
                            disabled={!editable}
                            value={st.title}
                            onChange={(e) => updateStep(idx, { title: e.target.value })}
                          />
                          {stepErr?.title && <FieldHint tone="error">{stepErr.title}</FieldHint>}
                        </label>
                        <div className="cc-field">
                          <span className="cc-label">角色</span>
                          <StudioSelect
                            ariaLabel={`步骤 ${st.stepNo} 角色`}
                            disabled={!editable}
                            value={st.role}
                            onChange={(val) => updateStep(idx, { role: val as StandardRole })}
                            options={(Object.keys(ROLE_META) as StandardRole[]).map((rk) => ({
                              value: rk,
                              label: ROLE_META[rk].label,
                            }))}
                          />
                        </div>
                        <PlanStepExecutorFields
                          stepNo={st.stepNo}
                          harness={st.harness || 'codex'}
                          channelId={st.channelId ?? null}
                          model={st.model || ''}
                          effort={st.effort || 'high'}
                          disabled={!stepModelEditable}
                          targetHost={targetHost}
                          subscriptionCards={subscriptionCards}
                          quotas={quotas}
                          modelCatalogs={modelCatalogs}
                          enabledChannels={enabledChannels}
                          channelById={channelById}
                          onChange={(patch) => updateStep(idx, patch)}
                        />
                      </div>

                      <label className="cc-field">
                        <span className="cc-label">执行目标</span>
                        <textarea
                          className="cc-input"
                          disabled={!editable}
                          style={{ minHeight: 62, padding: 8, resize: 'vertical' }}
                          value={st.goal}
                          onChange={(e) => updateStep(idx, { goal: e.target.value })}
                        />
                        {stepErr?.goal && <FieldHint tone="error">{stepErr.goal}</FieldHint>}
                      </label>

                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                        <div style={{ display: 'grid', gap: 4, minWidth: 0, flex: '1 1 220px' }}>
                          <label className="cc-plan-dep-label">
                            <span>前置依赖步骤编号 (逗号分隔)：</span>
                            <input
                              className="cc-input mono cc-plan-dep-input"
                              disabled={!editable}
                              inputMode="text"
                              autoCapitalize="none"
                              autoCorrect="off"
                              spellCheck={false}
                              placeholder="如 1, 2"
                              value={rawDep}
                              onChange={(e) => {
                                const raw = e.target.value;
                                setDepDrafts((prev) => ({ ...prev, [idx]: raw }));
                                setDepAdjustedNotes((prev) => {
                                  if (!(idx in prev)) return prev;
                                  const next = { ...prev };
                                  delete next[idx];
                                  return next;
                                });
                                const deps = parseDependsOn(raw, st.stepNo);
                                updateStep(idx, { dependsOn: deps });
                              }}
                              onBlur={() => {
                                const currentRaw = depDrafts[idx] ?? '';
                                const diag = diagnoseDepInput(currentRaw, st.stepNo);
                                const deps = parseDependsOn(currentRaw, st.stepNo);
                                updateStep(idx, { dependsOn: deps });
                                setDepDrafts((prev) => ({ ...prev, [idx]: deps.join(', ') }));
                                if (diag) {
                                  setDepAdjustedNotes((prev) => ({
                                    ...prev,
                                    [idx]: `失焦已自动清理无效依赖项（${diag}）`,
                                  }));
                                }
                              }}
                            />
                          </label>
                          {depWarning && <FieldHint tone="error">{depWarning}</FieldHint>}
                          {!depWarning && depAdjustedNotes[idx] && (
                            <FieldHint tone="warn">{depAdjustedNotes[idx]}</FieldHint>
                          )}
                        </div>
                        {st.subtaskId && (
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              title={st.subtaskId}
                              onClick={() => onOpenSubtask(st.subtaskId!)}
                            >
                              查看子任务 {st.subtaskId.slice(0, 10)} →
                            </Button>
                            <button
                              type="button"
                              className={`cc-mini-btn${copiedSubtaskId === st.subtaskId && copyFb.state === 'ok' ? ' is-ok' : copiedSubtaskId === st.subtaskId && copyFb.state === 'fail' ? ' is-fail' : ''}`}
                              title={`复制完整子任务 ID：${st.subtaskId}`}
                              onClick={() => {
                                setCopiedSubtaskId(st.subtaskId!);
                                void copyFb.copy(st.subtaskId!);
                              }}
                            >
                              {copiedSubtaskId === st.subtaskId && copyFb.state === 'ok'
                                ? '已复制 ID'
                                : copiedSubtaskId === st.subtaskId && copyFb.state === 'fail'
                                  ? '复制失败'
                                  : '复制 ID'}
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  </Card>
                );
              })
            )}
          </div>

          <div className="cc-plan-sidebar">
            <Card title="依赖与派发概览" subtitle={`共 ${steps.length} 个子任务步骤`}>
              <div style={{ display: 'grid', gap: 6, fontSize: 12, color: 'var(--text)' }}>
                <div>立即并行派发：{readyCount} 步</div>
                <div>依赖等待派发：{steps.length - readyCount} 步</div>
                <div>
                  已完成步骤：{steps.filter((s) => s.status === 'completed').length} / {steps.length}
                </div>
              </div>
              {editable ? (
                <div style={{ display: 'grid', gap: 8, marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--hair)' }}>
                  <Button
                    type="button"
                    variant="primary"
                    block
                    loading={activeAction === 'approve'}
                    loadingLabel="正在确认并派发…"
                    disabled={busy || steps.length === 0 || Boolean(dependencyCycle) || hasValidationError}
                    onClick={() => approveConfirm.trigger(() => void executeApprove())}
                  >
                    {approveConfirm.armed
                      ? `再次点击确认派发 ${readyCount} 个就绪子任务`
                      : '确认并派发'}
                  </Button>
                  {steps.length === 0 && <FieldHint>暂无步骤，无法派发</FieldHint>}
                  <Button
                    type="button"
                    block
                    variant={isDirty ? 'default' : 'ghost'}
                    loading={activeAction === 'save'}
                    loadingLabel="保存中…"
                    disabled={busy || Boolean(dependencyCycle) || hasValidationError}
                    onClick={() => void handleSave()}
                  >
                    仅保存修改
                  </Button>
                </div>
              ) : canEditModelsPostApproval ? (
                <div style={{ display: 'grid', gap: 8, marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--hair)' }}>
                  <Button
                    type="button"
                    variant={isDirty ? 'primary' : 'default'}
                    block
                    loading={activeAction === 'save'}
                    loadingLabel="保存中…"
                    disabled={!isDirty || busy}
                    onClick={() => void handleSave()}
                  >
                    保存模型修改
                  </Button>
                  <FieldHint>
                    修改待派发步骤的订阅或模型将在前置步骤完成后生效；修改已派发/失败子任务将立即同步切换。
                  </FieldHint>
                </div>
              ) : null}
            </Card>

            {editable && (
              <Card title="退回修改意见">
                <div style={{ display: 'grid', gap: 8 }}>
                  <textarea
                    className="cc-input"
                    aria-label="退回修改意见"
                    style={{ minHeight: 76, padding: 8, resize: 'vertical' }}
                    value={feedback}
                    onChange={(e) => setFeedback(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === 'Enter' && !busy && feedback.trim()) {
                        e.preventDefault();
                        void handleReject();
                      }
                    }}
                    placeholder="指出需要拆分、合并或调整执行器的步骤，编排者将自动重拟…"
                  />
                  <div className="cc-plan-kbd-hint v3-kbd-only">
                    <span>{formatShortcutForOs('⌘⏎')} 快捷退回</span>
                  </div>
                  {isDirty && (
                    <FieldHint tone="warn">
                      退回修改将由编排者重拟计划，当前尚未保存的步骤修改会被覆盖。
                    </FieldHint>
                  )}
                  <Button
                    type="button"
                    variant="danger"
                    size="sm"
                    loading={activeAction === 'reject'}
                    loadingLabel="退回中…"
                    disabled={busy || !feedback.trim()}
                    onClick={() => void handleReject()}
                  >
                    退回修改
                  </Button>
                  {!feedback.trim() && <FieldHint>填写具体修改意见后即可退回编排者重拟</FieldHint>}
                </div>
              </Card>
            )}
          </div>
        </div>
      )}
      {plan && (editable || (canEditModelsPostApproval && isDirty)) && (
        <div className="cc-plan-mobile-sticky-bar">
          <span
            className={`cc-plan-mobile-sticky-status${
              dependencyCycle || hasValidationError ? ' is-error' : isDirty ? ' is-warn' : ''
            }`}
          >
            {dependencyCycle
              ? '存在循环依赖'
              : hasValidationError
                ? '存在空白步骤字段'
                : isDirty
                  ? '有未保存修改'
                  : `可立即派发 ${readyCount} 步`}
          </span>
          <div className="cc-plan-mobile-sticky-actions">
            <Button
              type="button"
              size="sm"
              variant={!editable ? 'primary' : 'default'}
              loading={activeAction === 'save'}
              loadingLabel="保存中…"
              disabled={busy || Boolean(dependencyCycle) || hasValidationError}
              onClick={() => void handleSave()}
            >
              保存修改
            </Button>
            {editable && (
              <Button
                type="button"
                variant="primary"
                size="sm"
                loading={activeAction === 'approve'}
                loadingLabel="正在派发…"
                disabled={busy || steps.length === 0 || Boolean(dependencyCycle) || hasValidationError}
                onClick={() => approveConfirm.trigger(() => void executeApprove())}
              >
                {approveConfirm.armed ? `确认派发(${readyCount})` : '确认并派发'}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
