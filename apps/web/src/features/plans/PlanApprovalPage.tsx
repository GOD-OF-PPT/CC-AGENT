import type { HarnessKind } from '@cc-agent/protocol';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError,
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
import { useKeyedConfirmArm } from '../../components/ui/ConfirmArm';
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
  dispatching: '派发中',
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
  onPlanChanged: (reads: readonly PlanWorkspaceRead[]) => Promise<void | PlanWorkspaceReadResult[]>;
  onWorkspaceSyncPendingChange?: (pending: boolean) => void;
  onUnsavedDraftChange?: (dirty: boolean) => void;
  onBusyChange?: (busy: boolean) => void;
  discardPromptOpen?: boolean;
}

type PlanWorkspaceRead = 'list' | 'detail';
type PlanWorkspaceReadResult = { read: PlanWorkspaceRead; error: string | null };
const planWorkspaceReads: readonly PlanWorkspaceRead[] = ['list', 'detail'];

// A retry resumes at the failed request, including reads after a successful write.
const actionErrors = {
  load: '加载任务计划失败',
  save: '保存计划失败',
  approve: '保存步骤修改失败（尚未派发）',
  dispatch: '步骤修改已保存，但确认派发失败',
  reject: '退回修改失败',
  reload: '步骤已保存，刷新计划失败',
  sync_saved: '步骤已保存，刷新计划失败',
  sync: '审批已提交，刷新计划失败',
  notify: '审批已提交，刷新工作台失败',
};
type PlanAction = keyof typeof actionErrors;

export function PlanApprovalPage(props: PlanApprovalPageProps) {
  return <TaskPlanApproval key={props.task.id} {...props} />;
}

function TaskPlanApproval({
  task,
  hosts = [],
  quotas = [],
  modelCatalogs = [],
  modelChannels = [],
  onBack,
  onDirtyChange,
  onOpenSubtask,
  onPlanChanged,
  onWorkspaceSyncPendingChange,
  onUnsavedDraftChange,
  onBusyChange,
  discardPromptOpen,
}: PlanApprovalPageProps) {
  const [data, setData] = useState<TaskPlanResponse | null>(null);
  const [steps, setSteps] = useState<PlanStepItem[]>([]);
  const [savedStepsBaseline, setSavedStepsBaseline] = useState<PlanStepItem[]>([]);
  const [subscriptionCards, setSubscriptionCards] = useState<SubscriptionQuotaCardItem[]>([]);
  const [depDrafts, setDepDrafts] = useState<string[]>([]);
  const version = useRef('');
  const feedbackRef = useRef<HTMLTextAreaElement>(null);
  const [feedback, setFeedback] = useState('');
  const [activeAction, setActiveAction] = useState<PlanAction | null>(null);
  const [showLoading, setShowLoading] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [error, setError] = useState<{ message: string; retry: PlanAction } | null>(null);
  const [savedSnapshot, setSavedSnapshot] = useState('[]');
  const [copiedSubtaskId, setCopiedSubtaskId] = useState<string | null>(null);
  const inFlightActionRef = useRef<symbol | null>(null);
  const callbacks = useRef({ onPlanChanged, onWorkspaceSyncPendingChange, onDirtyChange, onUnsavedDraftChange, onBusyChange });
  const pendingWorkspaceReads = useRef(planWorkspaceReads);
  callbacks.current = { onPlanChanged, onWorkspaceSyncPendingChange, onDirtyChange, onUnsavedDraftChange, onBusyChange };
  const confirm = useKeyedConfirmArm(4000);
  const { disarm } = confirm;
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

  useLayoutEffect(() => () => {
    inFlightActionRef.current = null;
    callbacks.current.onBusyChange?.(false);
    callbacks.current.onDirtyChange?.(false);
    callbacks.current.onUnsavedDraftChange?.(false);
  }, []);

  function normalizeStepsForSubmit(rawSteps: readonly PlanStepItem[]): PlanStepItem[] {
    return rawSteps.map((s) => ({
      ...s,
      harness: s.harness || 'codex',
      channelId: s.channelId?.trim() ? s.channelId.trim() : null,
      model: s.model?.trim() || undefined,
      effort: s.effort || 'high',
    }));
  }

  const runAction = useCallback(async (
    action: PlanAction,
    draft?: {
      steps: PlanStepItem[];
      feedback: string;
      planStatus?: string | null;
      baselineSteps?: PlanStepItem[];
    },
  ) => {
    if (inFlightActionRef.current) return;
    const request = Symbol(action);
    inFlightActionRef.current = request;
    callbacks.current.onBusyChange?.(true);
    setActiveAction(action);
    setError(null);
    if (action !== 'reload' && action !== 'sync_saved' && action !== 'sync' && action !== 'notify') {
      setNotice(null);
      setSavedMsg(null);
    }
    const timer = window.setTimeout(() => {
      if (inFlightActionRef.current === request) setShowLoading(true);
    }, 150);

    let phase = action;
    try {
      if (draft && (action === 'save' || action === 'approve')) {
        const cleanSteps = normalizeStepsForSubmit(draft.steps);
        const updateRes = await tasksApi.updatePlan(task.id, cleanSteps, version.current);
        if (inFlightActionRef.current !== request) return;
        version.current = updateRes?.updatedAt ?? version.current;

        // If plan is already approved and any already-dispatched/failed subtask had its subscription/model modified,
        // synchronize that child subtask immediately (and auto-resume/retry if it failed)!
        let syncedSubtaskCount = 0;
        if (action === 'save' && draft.planStatus === 'approved') {
          const prevByStepNo = new Map((draft.baselineSteps ?? []).map((s) => [s.stepNo, s]));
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
              if (inFlightActionRef.current !== request) return;
              if (st.status === 'failed') {
                await tasksApi.sendMessage(
                  st.subtaskId,
                  st.goal.trim() || '请基于当前任务目标与上下文继续执行。',
                );
                if (inFlightActionRef.current !== request) return;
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
              if (inFlightActionRef.current !== request) return;
            }
            syncedSubtaskCount++;
          }
        }

        const persistedSteps =
          Array.isArray((updateRes as { steps?: PlanStepItem[] } | null | undefined)?.steps) &&
          (updateRes as { steps: PlanStepItem[] }).steps.length > 0
            ? (updateRes as { steps: PlanStepItem[] }).steps
            : cleanSteps;
        setData((prev) =>
          prev?.plan
            ? {
                ...prev,
                plan: {
                  ...prev.plan,
                  updatedAt: version.current || prev.plan.updatedAt,
                  steps: persistedSteps,
                },
              }
            : prev,
        );
        setSteps(persistedSteps);
        setSavedStepsBaseline(persistedSteps.map((s) => ({ ...s, dependsOn: [...s.dependsOn] })));
        setSavedSnapshot(serializePlanStepsForDiff(persistedSteps));
        if (action === 'save') {
          setSavedMsg('已保存');
          setNotice(
            syncedSubtaskCount > 0
              ? `已保存计划步骤修改，并已同步更新 ${syncedSubtaskCount} 个关联子任务的执行模型`
              : '已保存计划步骤修改',
          );
          phase = syncedSubtaskCount > 0 ? 'sync_saved' : 'reload';
        } else {
          phase = 'dispatch';
        }
      }
      if (phase === 'dispatch') {
        const res = await tasksApi.approvePlan(task.id, version.current);
        if (inFlightActionRef.current !== request) return;
        setNotice(res.dispatchFailedSteps?.length
          ? `步骤 ${res.dispatchFailedSteps.join("、")} 派发失败，可在计划中重试。`
          : `计划已确认！已并行派发 ${res.dispatchedSubtaskIds.length} 个就绪子任务，并已唤醒编排者。`);
        phase = 'sync';
      }
      if (phase === 'reject' && draft) {
        await tasksApi.rejectPlan(task.id, draft.feedback.trim(), version.current);
        if (inFlightActionRef.current !== request) return;
        setNotice('已将修改意见发回编排者重拟计划');
        phase = 'sync';
      }
      if (phase === 'load' || phase === 'reload' || phase === 'sync_saved' || phase === 'sync') {
        const [res, subDashRes] = await Promise.all([
          tasksApi.getPlan(task.id),
          usageApi.subscriptions().catch(() => null),
        ]);
        if (inFlightActionRef.current !== request) return;
        if (subDashRes && Array.isArray(subDashRes.items)) {
          setSubscriptionCards(subDashRes.items);
        }
        const changed = version.current !== res.plan?.updatedAt;
        version.current = res.plan?.updatedAt ?? '';
        const nextSteps = res.plan?.steps ?? [];
        setData(res);
        setSteps(nextSteps);
        setSavedStepsBaseline(nextSteps.map((s) => ({ ...s, dependsOn: [...s.dependsOn] })));
        setSavedSnapshot(serializePlanStepsForDiff(nextSteps));
        setDepDrafts(nextSteps.map((st) => st.dependsOn.join(', ')));
        if (changed) disarm();
        if (phase !== 'reload' && phase !== 'sync_saved') setFeedback('');
        if (phase === 'sync' || phase === 'sync_saved') {
          pendingWorkspaceReads.current = planWorkspaceReads;
          phase = 'notify';
        }
      }
      if (phase === 'notify') {
        callbacks.current.onWorkspaceSyncPendingChange?.(true);
        const results = await callbacks.current.onPlanChanged(pendingWorkspaceReads.current);
        if (inFlightActionRef.current !== request) return;
        const failures = results?.filter((result) => result.error) ?? [];
        pendingWorkspaceReads.current = failures.map(({ read }) => read);
        if (failures.length > 0) {
          throw new Error(failures.map(({ read, error }) => `${read === 'list' ? '列表' : '会话详情'}：${error}`).join('；'));
        }
        callbacks.current.onWorkspaceSyncPendingChange?.(false);
      }
    } catch (err) {
      if (inFlightActionRef.current !== request) return;
      if (phase !== 'notify' && err instanceof ApiError && err.status === 409) {
        setError({ message: '计划已变更，刷新后核对新版步骤再操作。', retry: 'load' });
        return;
      }
      const reason = formatUiError(err, '请重试');
      setError({ message: `${actionErrors[phase]}：${reason}`, retry: phase });
    } finally {
      window.clearTimeout(timer);
      if (inFlightActionRef.current === request) {
        inFlightActionRef.current = null;
        setActiveAction(null);
        setShowLoading(false);
        callbacks.current.onBusyChange?.(false);
      }
    }
  }, [task.id, disarm]);

  useLayoutEffect(() => {
    void runAction('load');
  }, [runAction]);

  useLayoutEffect(() => {
    if (discardPromptOpen) disarm();
  }, [discardPromptOpen, disarm]);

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
    const seen = new Set<number>();
    for (const part of raw.split(/[,，\s]+/)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const n = Number(trimmed);
      if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(n) || seen.has(n) || n <= 0) {
        invalidTokens.push(trimmed);
      } else if (n === stepNo) {
        selfRefs.push(trimmed);
      } else if (!validStepNos.has(n)) {
        outOfRange.push(trimmed);
      }
      seen.add(n);
    }
    const msgs: string[] = [];
    if (invalidTokens.length > 0) msgs.push(`编号非法或重复：${invalidTokens.join('、')}`);
    if (selfRefs.length > 0) msgs.push(`不能依赖当前步骤自身 (${stepNo})`);
    if (outOfRange.length > 0) msgs.push(`步骤编号不存在：${outOfRange.join('、')}`);
    return msgs.length > 0 ? msgs.join('；') : null;
  }

  const dependencyCycle = useMemo(() => findDependencyCycle(steps), [steps]);

  function beginEdit() {
    if (inFlightActionRef.current) return false;
    setSavedMsg(null);
    disarm();
    // A new edit invalidates permission to replace the previous draft or dispatch it.
    if (
      error?.retry === 'load' ||
      error?.retry === 'reload' ||
      error?.retry === 'sync_saved' ||
      error?.retry === 'dispatch' ||
      error?.retry === 'approve'
    ) {
      setError(null);
    }
    return true;
  }

  function updateStep(index: number, patch: Partial<PlanStepItem>, rawDependency?: string) {
    if (!beginEdit()) return;
    if (rawDependency !== undefined) {
      setDepDrafts((prev) => prev.map((raw, idx) => (idx === index ? rawDependency : raw)));
    }
    setSteps((prev) => prev.map((st, idx) => (idx === index ? { ...st, ...patch } : st)));
  }

  const plan = data?.plan ?? null;
  const editable = plan?.status === 'pending_review';
  const invalidSteps = validStepNos.size !== steps.length || steps.some((s, idx) =>
    !Number.isSafeInteger(s.stepNo) || s.stepNo <= 0 ||
    diagnoseDepInput(depDrafts[idx] ?? s.dependsOn.join(', '), s.stepNo) !== null);
  const canEditModelsPostApproval =
    plan?.status === 'approved' && steps.some((s) => s.status !== 'completed');
  const canSaveSteps = Boolean(plan && (editable || canEditModelsPostApproval));
  const busy = activeAction !== null;
  const locked = busy || (error?.retry === 'load' && Boolean(data)) || error?.retry === 'sync' || Boolean(discardPromptOpen);
  const isDirty = Boolean(
    canSaveSteps &&
    plan &&
    (serializePlanStepsForDiff(steps) !== savedSnapshot ||
      (editable && plan.steps.some((st, idx) => (depDrafts[idx] ?? st.dependsOn.join(', ')) !== st.dependsOn.join(', ')))),
  );
  const hasUnsavedWork = isDirty || (editable && feedback.length > 0);
  const readyCount = steps.filter((s) => s.dependsOn.length === 0).length;

  // Revisions can arrive while this modal stays mounted on the same task.
  useEffect(() => {
    if (!(data?.plan?.status === 'rejected' || data?.plan?.status === 'approved') || discardPromptOpen || hasUnsavedWork) return;
    const timer = window.setInterval(() => {
      if (!inFlightActionRef.current) void tasksApi.getPlan(task.id).then((res) => {
        if (res.plan?.updatedAt !== version.current && !inFlightActionRef.current) void runAction('load');
      }).catch(() => {});
    }, 4000);
    return () => window.clearInterval(timer);
  }, [data?.plan?.status, discardPromptOpen, hasUnsavedWork, runAction, task.id]);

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

  const canSubmitSteps = editable && !locked && steps.length > 0 && !dependencyCycle && !invalidSteps && !hasValidationError;
  const canSaveNow = canSaveSteps && !locked && steps.length > 0 && !dependencyCycle && (!editable || !invalidSteps) && !hasValidationError;
  const canReject = editable && !locked && Boolean(feedback.trim());

  useLayoutEffect(() => {
    callbacks.current.onDirtyChange?.(hasUnsavedWork);
    callbacks.current.onUnsavedDraftChange?.(hasUnsavedWork);
  }, [hasUnsavedWork]);

  function submit(action: PlanAction) {
    if (inFlightActionRef.current) return;
    if (action === 'save' && !canSaveNow) return;
    if ((action === 'approve' || action === 'dispatch') && !canSubmitSteps) return;
    if (action === 'reject' && !canReject) return;
    disarm();
    void runAction(action, {
      steps,
      feedback,
      planStatus: plan?.status ?? null,
      baselineSteps: savedStepsBaseline,
    });
  }

  useEffect(() => {
    if (!isDirty || !canSaveNow) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        submit('save');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  function requestDiscard(key: string, proceed: () => void) {
    if (inFlightActionRef.current) return;
    if (hasUnsavedWork) confirm.trigger(key, proceed);
    else proceed();
  }

  function requestApprove() {
    if (!inFlightActionRef.current && canSubmitSteps) {
      confirm.trigger('approve', () => submit(error?.retry === 'dispatch' ? 'dispatch' : 'approve'));
    }
  }

  const approveArmed = confirm.armedKey === 'approve';
  const saving = showLoading && activeAction === 'save';
  const approving = showLoading && (activeAction === 'approve' || activeAction === 'dispatch');
  const refreshing = showLoading && (
    activeAction === 'load' || activeAction === 'reload' || activeAction === 'sync_saved' || activeAction === 'sync'
  );
  const statusMeta = plan
    ? PLAN_STATUS_LABELS[plan.status] ?? { label: plan.status, tone: 'default' as const }
    : null;

  return (
    <div aria-busy={showLoading} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14, overflowWrap: 'anywhere' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10, minWidth: 0, flex: '1 1 220px' }}>
          {onBack && (
            <Button
              type="button"
              size="sm"
              variant={confirm.armedKey === 'back' ? 'danger' : 'ghost'}
              disabled={busy || discardPromptOpen}
              style={{ whiteSpace: 'normal', height: 'auto', minHeight: 27, maxWidth: '100%' }}
              onClick={() => requestDiscard('back', onBack)}
            >
              {confirm.armedKey === 'back' ? '确认放弃未保存修改并返回？' : '← 返回工作台'}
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
          {hasUnsavedWork ? (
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
              loading={saving}
              loadingLabel="保存中…"
              disabled={!canSaveNow}
              onClick={() => submit('save')}
              title={`保存当前步骤订阅与模型修改（${formatShortcutForOs('⌘S')}）`}
            >
              <CheckIcon size={12} />
              保存步骤修改
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant={confirm.armedKey === 'refresh' ? 'danger' : 'ghost'}
            disabled={locked}
            style={{ whiteSpace: 'normal', height: 'auto', minHeight: 27, maxWidth: '100%' }}
            onClick={() => requestDiscard('refresh', () => submit('load'))}
          >
            <RefreshIcon size={12} className={refreshing ? 'v3-spin-icon' : ''} />
            {refreshing ? '刷新中…' : confirm.armedKey === 'refresh' ? '确认放弃修改并刷新？' : '刷新'}
          </Button>
        </div>
      </div>

      {error && data && (
        <Banner
          tone="error"
          onDismiss={error.retry === 'sync' || error.retry === 'notify' ? undefined : () => setError(null)}
          action={<Button type="button" size="sm" disabled={busy || discardPromptOpen} onClick={() => submit(error.retry)}>重试</Button>}
        >
          {error.message}
        </Banner>
      )}
      {showLoading && activeAction === 'notify' && <Banner>正在刷新工作台…</Banner>}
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
      {invalidSteps && <Banner tone="error">请修正重复或非法的步骤编号和前置依赖后再保存或派发。</Banner>}
      {plan?.status === 'approved' && steps.some(s => s.dispatchError || s.status === 'dispatching' ||
        (s.status === 'pending' && s.dependsOn.every(d => steps.some(dep => dep.stepNo === d && dep.status === 'completed')))) && (
        <Banner tone="error" action={
          <Button type="button" size="sm" disabled={locked} onClick={() => void runAction('dispatch')}>重试未派发步骤</Button>
        }>
          {steps.filter(s => s.dispatchError).map(s => '步骤 ' + s.stepNo + '：' + s.dispatchError).join('；') || '派发回执待确认，请刷新查看进度。'}
        </Banner>
      )}
      {plan && !editable && statusMeta && (
        <Banner tone="info">
          当前计划状态为「{statusMeta.label}」，步骤配置仅支持只读查看
          {canEditModelsPostApproval ? '（待派发或失败步骤仍可直接切换订阅与模型并保存生效）。' : '。'}
        </Banner>
      )}

      {!data ? (
        error ? (
          <StatePanel
            variant="error"
            title="加载任务计划失败"
            description={error.message}
            actionLabel="重试加载"
            onAction={() => submit('load')}
          />
        ) : showLoading ? (
          <Card title="正在加载拆解计划…">
            <div style={{ fontSize: 12.5, color: 'var(--dim)' }}>读取步骤清单与子任务依赖…</div>
          </Card>
        ) : null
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
                description={editable ? '当前计划未包含任何可执行步骤，请填写修改意见退回编排者补充。' : '当前计划没有可执行步骤。'}
              />
            ) : (
              steps.map((st, idx) => {
                const meta = ROLE_META[st.role] ?? ROLE_META.implementer;
                const rawDep = depDrafts[idx] ?? st.dependsOn.join(', ');
                const depWarning = editable ? diagnoseDepInput(rawDep, st.stepNo) : null;
                const stepErr = stepValidationErrors.get(idx);
                const stepChannel = st.channelId ? channelById.get(st.channelId) ?? null : null;
                const stepModelEditable = editable || st.status !== 'completed';
                const subtaskKey = `subtask:${st.subtaskId}`;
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
                    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
                      <div className="cc-step-fields">
                        <label className="cc-field">
                          <span className="cc-label">步骤标题</span>
                          <input
                            className="cc-input"
                            disabled={!editable || locked}
                            value={st.title}
                            onChange={(e) => updateStep(idx, { title: e.target.value })}
                          />
                          {stepErr?.title && <FieldHint tone="error">{stepErr.title}</FieldHint>}
                        </label>
                        <div className="cc-field">
                          <span className="cc-label">角色</span>
                          <StudioSelect
                            ariaLabel={`步骤 ${st.stepNo} 角色`}
                            disabled={!editable || locked}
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
                          disabled={!stepModelEditable || locked}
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
                          disabled={!editable || locked}
                          style={{ minHeight: 62, padding: 8, resize: 'vertical' }}
                          value={st.goal}
                          onChange={(e) => updateStep(idx, { goal: e.target.value })}
                        />
                        {stepErr?.goal && <FieldHint tone="error">{stepErr.goal}</FieldHint>}
                      </label>

                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 4, minWidth: 0, flex: '1 1 220px' }}>
                          <label className="cc-plan-dep-label">
                            <span>前置依赖步骤编号 (逗号分隔)：</span>
                            <input
                              className="cc-input mono cc-plan-dep-input"
                              disabled={!editable || locked}
                              inputMode="text"
                              autoCapitalize="none"
                              autoCorrect="off"
                              spellCheck={false}
                              placeholder="如 1, 2"
                              value={rawDep}
                              onChange={(e) => {
                                const raw = e.target.value;
                                updateStep(idx, { dependsOn: parseDependsOn(raw, st.stepNo) }, raw);
                              }}
                            />
                          </label>
                          {depWarning && <FieldHint tone="error">{depWarning}</FieldHint>}
                        </div>
                        {st.subtaskId && (
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
                            <Button
                              type="button"
                              size="sm"
                              variant={confirm.armedKey === subtaskKey ? 'danger' : 'ghost'}
                              disabled={busy || discardPromptOpen}
                              title={st.subtaskId}
                              style={{ whiteSpace: 'normal', height: 'auto', minHeight: 27, minWidth: 0 }}
                              onClick={() => requestDiscard(subtaskKey, () => onOpenSubtask(st.subtaskId!))}
                            >
                              {confirm.armedKey === subtaskKey
                                ? '确认放弃未保存修改并查看子任务？'
                                : `查看子任务 ${st.subtaskId.slice(0, 10)} →`}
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
                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8, marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--hair)' }}>
                  <Button
                    type="button"
                    variant="primary"
                    block
                    loading={approving}
                    loadingLabel="正在确认并派发…"
                    disabled={!canSubmitSteps}
                    onClick={requestApprove}
                  >
                    {approveArmed
                      ? `再次点击确认派发 ${readyCount} 个就绪子任务`
                      : '确认并派发'}
                  </Button>
                  {steps.length === 0 && <FieldHint>暂无步骤，无法派发</FieldHint>}
                  <Button
                    type="button"
                    block
                    variant={isDirty ? 'default' : 'ghost'}
                    loading={saving}
                    loadingLabel="保存中…"
                    disabled={!canSaveNow}
                    onClick={() => submit('save')}
                  >
                    仅保存修改
                  </Button>
                </div>
              ) : canEditModelsPostApproval ? (
                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8, marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--hair)' }}>
                  <Button
                    type="button"
                    variant={isDirty ? 'primary' : 'default'}
                    block
                    loading={saving}
                    loadingLabel="保存中…"
                    disabled={!isDirty || !canSaveNow}
                    onClick={() => submit('save')}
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
                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
                  <textarea
                    ref={feedbackRef}
                    className="cc-input"
                    aria-label="退回修改意见"
                    style={{ minHeight: 76, padding: 8, resize: 'vertical' }}
                    disabled={locked}
                    value={feedback}
                    onChange={(e) => {
                      if (beginEdit()) setFeedback(e.target.value);
                    }}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === 'Enter' && canReject) {
                        e.preventDefault();
                        submit('reject');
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
                    loading={showLoading && activeAction === 'reject'}
                    loadingLabel="退回中…"
                    disabled={!canReject}
                    onClick={() => submit('reject')}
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
        <div className="cc-plan-mobile-sticky-bar" style={{ flexWrap: 'wrap' }}>
          <span
            className={`cc-plan-mobile-sticky-status${
              dependencyCycle || (editable && invalidSteps) || hasValidationError
                ? ' is-error'
                : hasUnsavedWork
                  ? ' is-warn'
                  : ''
            }`}
          >
            {steps.length === 0
              ? '暂无步骤'
              : editable && invalidSteps
                ? '依赖编号有误'
                : dependencyCycle
                  ? '存在循环依赖'
                  : hasValidationError
                    ? '存在空白步骤字段'
                    : hasUnsavedWork
                      ? '有未保存修改'
                      : `可立即派发 ${readyCount} 步`}
          </span>
          <div className="cc-plan-mobile-sticky-actions">
            {editable && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={locked}
                style={{ minWidth: 0, whiteSpace: 'normal', height: 'auto' }}
                onClick={() => {
                  feedbackRef.current?.scrollIntoView?.({ block: 'center' });
                  feedbackRef.current?.focus();
                }}
              >
                退回意见
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant={!editable ? 'primary' : 'default'}
              loading={saving}
              loadingLabel="保存中…"
              disabled={!canSaveNow}
              style={{ minWidth: 0, whiteSpace: 'normal', height: 'auto' }}
              onClick={() => submit('save')}
            >
              保存修改
            </Button>
            {editable && (
              <Button
                type="button"
                variant="primary"
                size="sm"
                loading={approving}
                loadingLabel="正在派发…"
                disabled={!canSubmitSteps}
                style={{ minWidth: 0, whiteSpace: 'normal', height: 'auto' }}
                onClick={requestApprove}
              >
                {approveArmed ? `确认派发(${readyCount})` : '确认并派发'}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
