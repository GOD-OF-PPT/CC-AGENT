import type { HarnessKind, PermissionLevel } from '@cc-agent/protocol';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  teamsApi,
  workflowsApi,
  type HostItem,
  type ModelChannelItem,
  type ProjectItem,
  type RoleBindingItem,
  type StandardRole,
  type StoredHarnessCatalogItem,
  type TeamTemplateItem,
  type WorkflowItem,
  type WorkflowRunItem,
  type WorkflowStepDef,
} from '../../lib/api';
import { useKeyedConfirmArm } from '../../components/ui/ConfirmArm';
import {
  AlertCircleIcon,
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClockIcon,
  CloseIcon,
  CopyIcon,
  EditPenIcon,
  FolderIcon,
  GitForkIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  SlidersIcon,
  StopSquareIcon,
  WorkflowIcon,
} from '../../components/ui/icons';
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
import { formatUiError } from '../../lib/uiError';
import { ROLE_META } from '../board/KanbanBoardPage';

const WORKFLOW_PERMISSION_LABELS: Record<string, string> = {
  read_only: '只读独立会话',
  approve_writes: '写操作需审批',
  approve_each: '逐项审批',
  auto_in_worktree: 'Worktree 自动',
  full_auto: '全自动',
};

const WORKFLOW_PERMISSION_OPTIONS: StudioSelectOption[] = [
  { value: 'read_only', label: '只读独立会话' },
  { value: 'auto_in_worktree', label: 'Worktree 自动' },
  { value: 'approve_writes', label: '写操作需审批' },
  { value: 'approve_each', label: '逐项审批' },
  { value: 'full_auto', label: '全自动' },
];

const WORKFLOW_RUN_STATUS_LABELS: Record<string, string> = {
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已终止',
  paused: '已暂停',
  queued: '排队中',
};

const BUILTIN_HARNESS_OPTIONS: Array<{ kind: HarnessKind; label: string }> = [
  { kind: 'claude', label: 'Claude Code' },
  { kind: 'codex', label: 'Codex' },
  { kind: 'droid', label: 'Factory Droid' },
  { kind: 'antigravity', label: 'Antigravity' },
  { kind: 'dsh', label: 'DeepSeek (dsh)' },
];

const ROLE_OPTIONS: StudioSelectOption[] = [
  { value: '', label: '不绑定团队角色' },
  { value: 'orchestrator', label: '编排者 (orchestrator)' },
  { value: 'designer', label: '设计者 (designer)' },
  { value: 'implementer', label: '实施者 (implementer)' },
  { value: 'reviewer', label: '审查者 (reviewer)' },
  { value: 'supervisor', label: '监督者 (supervisor)' },
];

const MAX_LOOPS_OPTIONS: StudioSelectOption[] = [
  { value: '1', label: '最多 1 轮' },
  { value: '2', label: '最多 2 轮' },
  { value: '3', label: '最多 3 轮（推荐）' },
  { value: '5', label: '最多 5 轮' },
  { value: '10', label: '最多 10 轮' },
  { value: 'unlimited', label: '不限轮次（慎用）' },
];

const PROMPT_VARIABLES = [
  { token: '{{task_title}}', label: '任务标题' },
  { token: '{{task_goal}}', label: '任务目标' },
  { token: '{{plan}}', label: '规划产物' },
  { token: '{{diff_summary}}', label: '变更 Diff' },
  { token: '{{review}}', label: '审查报告' },
];

const CUSTOM_MODEL_SENTINEL = '__custom__';

interface StepReadinessIssue {
  severity: 'error' | 'warn';
  message: string;
  fixable: boolean;
}

function isHarnessInstalledOnHost(host: HostItem | null, harness: string): boolean {
  if (!host || !Array.isArray(host.clis) || host.clis.length === 0) return true;
  const hit = host.clis.find((c) => c.kind.toLowerCase() === harness.toLowerCase());
  if (!hit) return true;
  return hit.installed !== false;
}

function getStepReadinessIssue(
  step: { harness: HarnessKind; channelId?: string | null; model?: string },
  targetHost: HostItem | null,
  channelById: Map<string, ModelChannelItem>,
): StepReadinessIssue | null {
  const cid = step.channelId?.trim() ? step.channelId.trim() : null;
  if (cid) {
    const ch = channelById.get(cid);
    if (!ch) {
      return { severity: 'error', message: `自定义渠道 (${cid.slice(0, 8)}) 已删除`, fixable: true };
    }
    if (!ch.enabled) {
      return { severity: 'error', message: `自定义渠道「${ch.name}」已停用`, fixable: true };
    }
    if (ch.wireProtocol !== 'factory_subscription' && !ch.hasApiKey) {
      return { severity: 'error', message: `渠道「${ch.name}」未配置 API Key`, fixable: true };
    }
    if (
      targetHost?.online &&
      Array.isArray(targetHost.capabilities) &&
      !targetHost.capabilities.includes('channels.custom')
    ) {
      return {
        severity: 'error',
        message: `宿主机「${targetHost.name}」不支持自定义渠道（需升级 cc-host v0.4.0+）`,
        fixable: true,
      };
    }
    if (!isHarnessInstalledOnHost(targetHost, ch.carrierHarness)) {
      return {
        severity: 'error',
        message: `宿主机未安装承载 CLI (${ch.carrierHarness.toUpperCase()})`,
        fixable: true,
      };
    }
    if (!step.model?.trim()) {
      return { severity: 'error', message: `渠道「${ch.name}」尚未选择模型`, fixable: false };
    }
    return null;
  }

  if (!isHarnessInstalledOnHost(targetHost, step.harness)) {
    return {
      severity: 'error',
      message: `宿主机「${targetHost?.name ?? '目标主机'}」未安装 ${step.harness.toUpperCase()} CLI`,
      fixable: true,
    };
  }
  return null;
}

function pickAvailableBuiltinTarget(
  targetHost: HostItem | null,
  modelCatalogs: StoredHarnessCatalogItem[],
): { harness: HarnessKind; channelId: null; model: string; effort: string } | null {
  const preferredOrder: HarnessKind[] = ['claude', 'codex', 'droid', 'antigravity', 'dsh'];
  const chosen = preferredOrder.find((h) => isHarnessInstalledOnHost(targetHost, h));
  if (!chosen) return null;
  const cat = resolveHarnessModels(modelCatalogs, targetHost?.id ?? null, chosen);
  return {
    harness: chosen,
    channelId: null,
    model: cat.defaultModel,
    effort: cat.defaultEffort || 'high',
  };
}

function buildEffectiveLaunchSteps(
  wf: WorkflowItem | null,
  useTeamBindings: boolean,
  teamRoles: RoleBindingItem[],
  modelCatalogs: StoredHarnessCatalogItem[],
  targetHostId: string | null,
  channelById: Map<string, ModelChannelItem>,
): WorkflowStepDef[] {
  if (!wf) return [];
  const roleByKey = new Map(teamRoles.map((r) => [r.role, r]));
  return wf.steps.map((step) => {
    const roleBind =
      useTeamBindings && step.role && !step.channelId
        ? roleByKey.get(step.role as StandardRole)
        : undefined;
    const harness = (roleBind?.harness ?? step.harness) as HarnessKind;
    const channelId = roleBind ? (roleBind.channelId ?? null) : (step.channelId ?? null);
    const rawModel = roleBind?.model || step.model || '';
    const ch = channelId ? channelById.get(channelId) : undefined;
    const catalog = ch
      ? resolveChannelModels(ch, rawModel)
      : resolveHarnessModels(modelCatalogs, targetHostId, harness, rawModel);
    const model = rawModel || catalog.defaultModel;
    const supportedEfforts = catalog.effortsForModel(model);
    const rawEffort = roleBind?.effort || step.effort || catalog.defaultEffort || 'high';
    const effort = supportedEfforts.includes(rawEffort)
      ? rawEffort
      : (catalog.defaultEffort || supportedEfforts[0] || 'high');
    return {
      ...step,
      harness,
      channelId,
      model,
      effort,
      permissionLevel: step.permissionLevel ?? roleBind?.permissionLevel ?? 'auto_in_worktree',
    };
  });
}

function formatDateTimeShort(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatDurationShort(startIso: string | null | undefined, endIso: string | null | undefined): string {
  if (!startIso) return '';
  const s = Date.parse(startIso);
  if (!Number.isFinite(s)) return '';
  const e = endIso ? Date.parse(endIso) : Date.now();
  const diffSec = Math.max(0, Math.round((e - s) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const rem = diffSec % 60;
  if (mins < 60) return `${mins}m${rem > 0 ? `${rem}s` : ''}`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h${mins % 60}m`;
}

function slugifyCustomName(prefix: string, name: string): string {
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const rand = Math.random().toString(36).slice(2, 7);
  return `${prefix}-${ascii || 'custom'}-${rand}`;
}

interface ExecutorModelEffortPickerProps {
  harness: HarnessKind;
  channelId?: string | null;
  model: string;
  effort: string;
  targetHost: HostItem | null;
  modelCatalogs: StoredHarnessCatalogItem[];
  enabledChannels: ModelChannelItem[];
  channelById: Map<string, ModelChannelItem>;
  ariaPrefix: string;
  compact?: boolean;
  onChange: (patch: { harness?: HarnessKind; channelId?: string | null; model?: string; effort?: string }) => void;
}

function ExecutorModelEffortPicker({
  harness,
  channelId,
  model,
  effort,
  targetHost,
  modelCatalogs,
  enabledChannels,
  channelById,
  ariaPrefix,
  compact = false,
  onChange,
}: ExecutorModelEffortPickerProps) {
  const [customModelOpen, setCustomModelOpen] = useState(false);
  const [customModelDraft, setCustomModelDraft] = useState(model);

  const selectedChannel = channelId ? channelById.get(channelId) ?? null : null;
  const resolvedCatalog = useMemo(
    () =>
      selectedChannel
        ? resolveChannelModels(selectedChannel, model)
        : resolveHarnessModels(modelCatalogs, targetHost?.id ?? null, harness, model),
    [selectedChannel, modelCatalogs, targetHost?.id, harness, model],
  );
  const supportedEfforts = useMemo(
    () => resolvedCatalog.effortsForModel(model),
    [resolvedCatalog, model],
  );

  const sourceOptions = useMemo<StudioSelectOption[]>(() => {
    const opts: StudioSelectOption[] = BUILTIN_HARNESS_OPTIONS.map((item) => {
      const installed = isHarnessInstalledOnHost(targetHost, item.kind);
      return {
        value: `builtin:${item.kind}`,
        label: installed ? item.label : `${item.label} · 未安装`,
        group: '内置订阅 CLI',
      };
    });
    for (const ch of enabledChannels) {
      opts.push({
        value: `channel:${ch.id}`,
        label: `${ch.name} (${ch.carrierHarness})`,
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
    return opts;
  }, [targetHost, enabledChannels, channelId, selectedChannel]);

  const modelOptions = useMemo<StudioSelectOption[]>(() => {
    const opts: StudioSelectOption[] = resolvedCatalog.models.map((m) => ({
      value: m.id,
      label: formatModelOptionLabel(m),
      mono: true,
    }));
    opts.push({
      value: CUSTOM_MODEL_SENTINEL,
      label: '✎ 手动输入模型 ID…',
      group: '自定义',
    });
    return opts;
  }, [resolvedCatalog.models]);

  const effortOptions = useMemo<StudioSelectOption[]>(() => {
    const base = supportedEfforts.length > 0 ? supportedEfforts : ['low', 'medium', 'high', 'xhigh'];
    const list = effort && !base.includes(effort) ? [effort, ...base] : base;
    return list.map((e) => ({
      value: e,
      label: EFFORT_LABELS[e] ?? e,
    }));
  }, [supportedEfforts, effort]);

  function handleSourceChange(raw: string) {
    setCustomModelOpen(false);
    if (raw.startsWith('channel:')) {
      const cid = raw.slice('channel:'.length);
      const ch = channelById.get(cid);
      if (!ch) return;
      const cat = resolveChannelModels(ch);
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
      const nextH = (raw.replace(/^builtin:/, '') || 'claude') as HarnessKind;
      const cat = resolveHarnessModels(modelCatalogs, targetHost?.id ?? null, nextH);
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
    const nextEffort = effs.includes(effort)
      ? effort
      : (resolvedCatalog.models.find((x) => x.id === nextVal)?.defaultEffort || effs[0] || 'high');
    onChange({ model: nextVal, effort: nextEffort });
  }

  function commitCustomModel() {
    const trimmed = customModelDraft.trim();
    if (trimmed) {
      onChange({ model: trimmed });
    }
    setCustomModelOpen(false);
  }

  return (
    <div className={`cc-wf-exec-picker${compact ? ' is-compact' : ''}`}>
      <StudioSelect
        ariaLabel={`${ariaPrefix}执行器或渠道`}
        value={channelId ? `channel:${channelId}` : `builtin:${harness}`}
        onChange={handleSourceChange}
        options={sourceOptions}
      />
      {customModelOpen ? (
        <div className="cc-wf-custom-model-row">
          <input
            className="cc-input mono"
            aria-label={`${ariaPrefix}自定义模型 ID`}
            value={customModelDraft}
            autoFocus
            placeholder="输入完整模型 ID…"
            onChange={(e) => setCustomModelDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                commitCustomModel();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setCustomModelOpen(false);
              }
            }}
          />
          <Button type="button" size="sm" variant="primary" onClick={commitCustomModel}>
            确定
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setCustomModelOpen(false)}>
            取消
          </Button>
        </div>
      ) : (
        <StudioSelect
          ariaLabel={`${ariaPrefix}模型`}
          mono
          value={model}
          placeholder="选择模型…"
          onChange={handleModelChange}
          options={modelOptions}
        />
      )}
      <StudioSelect
        ariaLabel={`${ariaPrefix}推理强度`}
        value={effort || 'high'}
        onChange={(nextEff) => onChange({ effort: nextEff })}
        options={effortOptions}
      />
    </div>
  );
}

interface WorkflowPageProps {
  projects: ProjectItem[];
  hosts?: HostItem[];
  modelCatalogs?: StoredHarnessCatalogItem[];
  modelChannels?: ModelChannelItem[];
  modelsRefreshing?: boolean;
  onRefreshModels?: (hostId?: string | null, harness?: HarnessKind) => Promise<void> | void;
  defaultProjectId?: string | null;
  onOpenAddProject?: (hostId?: string | null) => void;
  onWorkflowStarted?: (taskId: string, autoJump: boolean) => void;
  onOpenTask: (taskId: string) => void;
}

export function WorkflowPage({
  projects,
  hosts = [],
  modelCatalogs = [],
  modelChannels = [],
  modelsRefreshing = false,
  onRefreshModels,
  defaultProjectId = null,
  onOpenAddProject,
  onWorkflowStarted,
  onOpenTask,
}: WorkflowPageProps) {
  const realProjects = useMemo(
    () => projects.filter((p) => !p.id.startsWith('proj_chat_')),
    [projects],
  );
  const hostById = useMemo(() => new Map(hosts.map((h) => [h.id, h])), [hosts]);
  const enabledChannels = useMemo(() => modelChannels.filter((c) => c.enabled), [modelChannels]);
  const channelById = useMemo(() => new Map(modelChannels.map((c) => [c.id, c])), [modelChannels]);

  const pickInitialProjectId = (): string => {
    if (defaultProjectId && realProjects.some((p) => p.id === defaultProjectId)) {
      return defaultProjectId;
    }
    const onlineProj = realProjects.find((p) => hostById.get(p.hostId)?.online);
    return onlineProj?.id ?? realProjects[0]?.id ?? '';
  };

  // Top-level navigation
  const [activeView, setActiveView] = useState<'launch' | 'runs' | 'library'>('launch');
  const [librarySubtab, setLibrarySubtab] = useState<'teams' | 'workflows'>('teams');

  // Server data
  const [items, setItems] = useState<WorkflowItem[]>([]);
  const [runs, setRuns] = useState<WorkflowRunItem[]>([]);
  const [teamTemplates, setTeamTemplates] = useState<TeamTemplateItem[]>([]);
  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);

  // Launchpad state
  const [selectedWfId, setSelectedWfId] = useState<string>('');
  const [selectedTeamId, setSelectedTeamId] = useState<string>('');
  const [useTeamBindings, setUseTeamBindings] = useState(true);
  const [launchSteps, setLaunchSteps] = useState<WorkflowStepDef[]>([]);
  const [stepsCustomized, setStepsCustomized] = useState(false);
  const [expandedStepIdx, setExpandedStepIdx] = useState<number | null>(null);
  const [projectId, setProjectId] = useState<string>(pickInitialProjectId);
  const [isolationMode, setIsolationMode] = useState<'worktree' | 'main_dir'>('worktree');
  const [isolationTouched, setIsolationTouched] = useState(false);
  const [maxLoopsChoice, setMaxLoopsChoice] = useState<string>('3');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [autoSwitch, setAutoSwitch] = useState(true);
  const [safeReturn, setSafeReturn] = useState(true);
  const [autoJumpOnStart, setAutoJumpOnStart] = useState(true);
  const [runningWf, setRunningWf] = useState(false);
  const [lastStartedTaskId, setLastStartedTaskId] = useState<string | null>(null);
  const [saveAsTeamOpen, setSaveAsTeamOpen] = useState(false);
  const [saveAsTeamName, setSaveAsTeamName] = useState('');
  const [savingAsTeam, setSavingAsTeam] = useState(false);
  const goalTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Runs view state
  const [runFilter, setRunFilter] = useState<'all' | 'active' | 'completed' | 'ended_error'>('all');
  const [showAllRuns, setShowAllRuns] = useState(false);
  const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);

  // Team library editor state
  const [editingRoles, setEditingRoles] = useState<RoleBindingItem[] | null>(null);
  const [savingTeam, setSavingTeam] = useState(false);
  const [teamSavedMsg, setTeamSavedMsg] = useState<string | null>(null);
  const [newTeamOpen, setNewTeamOpen] = useState(false);
  const [newTeamName, setNewTeamName] = useState('');
  const [creatingTeam, setCreatingTeam] = useState(false);
  const [addingFallbackRoleIdx, setAddingFallbackRoleIdx] = useState<number | null>(null);
  const [fallbackDraft, setFallbackDraft] = useState<{
    harness: HarnessKind;
    channelId: string | null;
    model: string;
    effort: string;
  }>({ harness: 'codex', channelId: null, model: '', effort: 'high' });

  // Custom workflow builder state
  const [wfEditorOpen, setWfEditorOpen] = useState(false);
  const [editingWfId, setEditingWfId] = useState<string | null>(null);
  const [wfDraftName, setWfDraftName] = useState('');
  const [wfDraftDesc, setWfDraftDesc] = useState('');
  const [wfDraftSteps, setWfDraftSteps] = useState<WorkflowStepDef[]>([]);
  const [savingWf, setSavingWf] = useState(false);

  // Feedback & confirmation arms
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const teamSwitchConfirm = useKeyedConfirmArm(3500);
  const cancelRunConfirm = useKeyedConfirmArm(3500);
  const deleteTeamConfirm = useKeyedConfirmArm(3500);
  const deleteWfConfirm = useKeyedConfirmArm(3500);

  async function refresh(isInitial = false) {
    if (isInitial) {
      setInitialLoading(true);
    } else {
      setRefreshing(true);
    }
    setError(null);
    setLoadFailed(false);
    try {
      const [wfRes, runRes, teamRes] = await Promise.all([
        workflowsApi.list(),
        workflowsApi.listRuns(),
        teamsApi.list(),
      ]);
      setItems(wfRes.items);
      setRuns(runRes.items);
      setTeamTemplates(teamRes.items);
      setSelectedWfId((prev) =>
        prev && wfRes.items.some((w) => w.id === prev) ? prev : (wfRes.items[0]?.id ?? ''),
      );
      setSelectedTeamId((prev) => {
        const nextId =
          prev && teamRes.items.some((t) => t.id === prev) ? prev : (teamRes.items[0]?.id ?? '');
        const found = teamRes.items.find((t) => t.id === nextId);
        if (found) {
          setEditingRoles((cur) =>
            cur ? cur : found.roles.map((r) => ({ ...r, fallbacks: [...(r.fallbacks ?? [])] })),
          );
        }
        return nextId;
      });
    } catch (err) {
      setLoadFailed(true);
      setError(formatUiError(err, '加载工作流失败'));
    } finally {
      setInitialLoading(false);
      setRefreshing(false);
    }
  }

  useEffect(() => {
    void refresh(true);
  }, []);

  useEffect(() => {
    if (projectId && realProjects.some((p) => p.id === projectId)) return;
    const next = pickInitialProjectId();
    if (next) setProjectId(next);
  }, [realProjects, defaultProjectId, projectId]);

  const activeWf = useMemo(
    () => items.find((w) => w.id === selectedWfId) ?? items[0] ?? null,
    [items, selectedWfId],
  );
  const activeTeam = useMemo(
    () => teamTemplates.find((t) => t.id === selectedTeamId) ?? teamTemplates[0] ?? null,
    [teamTemplates, selectedTeamId],
  );
  const rolesDraft = useMemo(
    () => editingRoles ?? activeTeam?.roles ?? [],
    [editingRoles, activeTeam],
  );
  const isRolesDirty = useMemo(() => {
    if (!activeTeam || !editingRoles) return false;
    return JSON.stringify(editingRoles) !== JSON.stringify(activeTeam.roles);
  }, [activeTeam, editingRoles]);

  const selectedProject = useMemo(
    () => realProjects.find((p) => p.id === projectId) ?? realProjects[0] ?? null,
    [realProjects, projectId],
  );
  const targetHostId =
    selectedProject?.hostId ?? hosts.find((h) => h.online && !h.revokedAt)?.id ?? null;
  const targetHost = targetHostId ? (hostById.get(targetHostId) ?? null) : null;
  const hostOffline = Boolean(targetHost && !targetHost.online);
  const hostNeedsMcpUpgrade =
    Boolean(targetHost?.online) &&
    Array.isArray(targetHost?.capabilities) &&
    !targetHost!.capabilities!.includes('mcp.inject');

  // Recompute launchSteps when workflow / team selection / team draft changes (unless customized directly on launch cards)
  useEffect(() => {
    if (!activeWf) {
      setLaunchSteps([]);
      return;
    }
    if (stepsCustomized) return;
    setLaunchSteps(
      buildEffectiveLaunchSteps(
        activeWf,
        useTeamBindings,
        rolesDraft,
        modelCatalogs,
        targetHostId,
        channelById,
      ),
    );
  }, [activeWf, useTeamBindings, rolesDraft, modelCatalogs, targetHostId, channelById, stepsCustomized]);

  // Sync default isolation mode & maxLoops when switching workflow template
  useEffect(() => {
    if (!activeWf) return;
    if (!isolationTouched) {
      const allReadOnly =
        activeWf.steps.length > 0 && activeWf.steps.every((s) => s.permissionLevel === 'read_only');
      setIsolationMode(allReadOnly ? 'main_dir' : 'worktree');
    }
    const loopStep = activeWf.steps.find((s) => typeof s.loopBackToStep === 'number');
    if (loopStep) {
      if (typeof loopStep.maxLoops === 'number' && loopStep.maxLoops >= 1) {
        setMaxLoopsChoice(String(loopStep.maxLoops));
      } else {
        setMaxLoopsChoice('3');
      }
    }
  }, [activeWf?.id]);

  const hasLoopStep = useMemo(
    () => launchSteps.some((s) => typeof s.loopBackToStep === 'number'),
    [launchSteps],
  );
  const stepIssues = useMemo(
    () => launchSteps.map((s) => getStepReadinessIssue(s, targetHost, channelById)),
    [launchSteps, targetHost, channelById],
  );
  const blockingStepIssues = useMemo(
    () =>
      stepIssues
        .map((issue, idx) => (issue?.severity === 'error' ? { idx, step: launchSteps[idx], issue } : null))
        .filter((x): x is { idx: number; step: WorkflowStepDef; issue: StepReadinessIssue } => Boolean(x)),
    [stepIssues, launchSteps],
  );
  const activeRuns = useMemo(
    () => runs.filter((r) => r.status === 'running' || r.status === 'queued'),
    [runs],
  );

  function selectWorkflowForLaunch(wfId: string) {
    setSelectedWfId(wfId);
    setStepsCustomized(false);
    setIsolationTouched(false);
    setExpandedStepIdx(null);
    setFormError(null);
  }

  function updateLaunchStep(idx: number, patch: Partial<WorkflowStepDef>) {
    setStepsCustomized(true);
    setFormError(null);
    setLaunchSteps((prev) => prev.map((s, i) => (i === idx ? { ...s, ...patch } : s)));
  }

  function resetLaunchStepsToPreset() {
    setStepsCustomized(false);
    setExpandedStepIdx(null);
    setFormError(null);
    if (activeWf) {
      setLaunchSteps(
        buildEffectiveLaunchSteps(
          activeWf,
          useTeamBindings,
          rolesDraft,
          modelCatalogs,
          targetHostId,
          channelById,
        ),
      );
    }
  }

  function handleAutoFixStep(idx: number) {
    const avail = pickAvailableBuiltinTarget(targetHost, modelCatalogs);
    if (!avail) {
      setFormError('当前宿主机未检测到已安装的可用 CLI，请切换目标项目或先在宿主机安装 CLI');
      return;
    }
    updateLaunchStep(idx, avail);
  }

  async function handleSaveStepsAsNewTeam() {
    const trimmed = saveAsTeamName.trim();
    if (!trimmed) {
      setError('请填写新团队预设名称');
      return;
    }
    const baseRoles: RoleBindingItem[] = (activeTeam?.roles ?? []).map((r) => ({
      ...r,
      fallbacks: [...(r.fallbacks ?? [])],
    }));
    const updatedRoles = baseRoles.map((rb) => {
      const matchedStep = launchSteps.find((s) => s.role === rb.role);
      if (!matchedStep) return rb;
      return {
        ...rb,
        harness: matchedStep.harness,
        channelId: matchedStep.channelId ?? null,
        model: matchedStep.model,
        effort: matchedStep.effort || rb.effort || 'high',
        permissionLevel: matchedStep.permissionLevel || rb.permissionLevel,
      };
    });
    setSavingAsTeam(true);
    setError(null);
    try {
      const created = await teamsApi.create({
        slug: slugifyCustomName('team', trimmed),
        name: trimmed,
        description: `基于工作流「${activeWf?.name ?? '自定义'}」微调保存`,
        roles: updatedRoles,
      });
      setSaveAsTeamOpen(false);
      setSaveAsTeamName('');
      setSelectedTeamId(created.id);
      setEditingRoles(created.roles.map((r) => ({ ...r, fallbacks: [...(r.fallbacks ?? [])] })));
      setUseTeamBindings(true);
      setStepsCustomized(false);
      setNotice(`已另存为团队预设「${created.name}」并设为当前套用预设`);
      await refresh();
    } catch (err) {
      setError(formatUiError(err, '另存为团队预设失败'));
    } finally {
      setSavingAsTeam(false);
    }
  }

  async function handleRunWorkflow() {
    if (!activeWf) return;
    setFormError(null);
    setError(null);
    setNotice(null);
    setLastStartedTaskId(null);

    if (!selectedProject) {
      setFormError('暂无已登记项目，请先点击「+ 新建项目」登记目标代码仓');
      return;
    }
    if (hostOffline && targetHost) {
      setFormError(`目标项目所属宿主机「${targetHost.name}」当前离线，请等待宿主机上线或切换在线项目`);
      return;
    }
    if (blockingStepIssues.length > 0) {
      const first = blockingStepIssues[0]!;
      setFormError(`步骤 ${String(first.idx + 1).padStart(2, '0')}「${first.step.name}」不可用：${first.issue.message}`);
      return;
    }
    if (!description.trim() && !title.trim()) {
      setFormError('请填写任务目标后再启动工作流');
      goalTextareaRef.current?.focus();
      return;
    }

    const derivedTitle =
      title.trim() ||
      description
        .trim()
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0)
        ?.slice(0, 64) ||
      `${activeWf.name} 任务`;
    const derivedDesc = description.trim() || title.trim();
    const resolvedMaxLoops =
      maxLoopsChoice === 'unlimited' ? null : Math.max(1, Number.parseInt(maxLoopsChoice, 10) || 3);
    const effectiveStepsPayload = launchSteps.map((s) =>
      typeof s.loopBackToStep === 'number' ? { ...s, maxLoops: resolvedMaxLoops } : s,
    );

    setRunningWf(true);
    try {
      const res = await workflowsApi.run(activeWf.id, {
        projectId: selectedProject.id,
        title: derivedTitle,
        description: derivedDesc,
        teamTemplateId: useTeamBindings && activeTeam ? activeTeam.id : null,
        mode: isolationMode,
        ...(hasLoopStep ? { maxLoops: resolvedMaxLoops } : {}),
        stepsOverride: effectiveStepsPayload,
        autoSwitchEnabled: autoSwitch,
        safeReturnEnabled: safeReturn,
      });
      setLastStartedTaskId(res.taskId);
      setTitle('');
      setDescription('');
      setNotice(
        `已启动工作流「${activeWf.name}」（任务 ${res.taskId}，${isolationMode === 'main_dir' ? '当前目录原地执行' : 'Worktree 独立分支'}）`,
      );
      if (onWorkflowStarted) {
        onWorkflowStarted(res.taskId, autoJumpOnStart);
      }
      await refresh();
    } catch (err) {
      setError(formatUiError(err, '启动工作流失败'));
    } finally {
      setRunningWf(false);
    }
  }

  async function handleCancelRun(runId: string) {
    setCancellingRunId(runId);
    setError(null);
    try {
      await workflowsApi.cancelRun(runId);
      setNotice(`已终止工作流运行 ${runId}`);
      await refresh();
    } catch (err) {
      setError(formatUiError(err, '终止工作流失败'));
    } finally {
      setCancellingRunId(null);
    }
  }

  function handleRerunFromHistory(run: WorkflowRunItem) {
    if (items.some((w) => w.id === run.workflowId)) {
      selectWorkflowForLaunch(run.workflowId);
    }
    if (run.projectId && realProjects.some((p) => p.id === run.projectId)) {
      setProjectId(run.projectId);
    }
    if (run.taskTitle) {
      setTitle(run.taskTitle);
      setDescription(run.taskTitle);
    }
    setActiveView('launch');
    setNotice('已回填历史任务上下文，可确认步骤模型后直接重新运行');
  }

  // Team Library handlers
  function applyTeamSelection(tpl: TeamTemplateItem) {
    setSelectedTeamId(tpl.id);
    setEditingRoles(tpl.roles.map((r) => ({ ...r, fallbacks: [...(r.fallbacks ?? [])] })));
    setTeamSavedMsg(null);
    setAddingFallbackRoleIdx(null);
  }

  function handleSelectTeam(tpl: TeamTemplateItem) {
    if (tpl.id === activeTeam?.id) return;
    if (isRolesDirty) {
      teamSwitchConfirm.trigger(tpl.id, () => applyTeamSelection(tpl));
      return;
    }
    applyTeamSelection(tpl);
  }

  function updateRoleField(idx: number, patch: Partial<RoleBindingItem>) {
    setTeamSavedMsg(null);
    setEditingRoles((prev) => {
      const base = prev ?? activeTeam?.roles ?? [];
      return base.map((r, i) => (i === idx ? { ...r, ...patch } : r));
    });
  }

  function removeRoleFallback(roleIdx: number, fbIdx: number) {
    setTeamSavedMsg(null);
    setEditingRoles((prev) => {
      const base = prev ?? activeTeam?.roles ?? [];
      return base.map((r, i) =>
        i === roleIdx
          ? { ...r, fallbacks: (r.fallbacks ?? []).filter((_, j) => j !== fbIdx) }
          : r,
      );
    });
  }

  function openAddRoleFallback(roleIdx: number) {
    const rb = rolesDraft[roleIdx];
    const fallbackH: HarnessKind = rb?.harness === 'codex' ? 'claude' : 'codex';
    const cat = resolveHarnessModels(modelCatalogs, targetHostId, fallbackH);
    setFallbackDraft({
      harness: fallbackH,
      channelId: null,
      model: cat.defaultModel,
      effort: cat.defaultEffort || 'high',
    });
    setAddingFallbackRoleIdx(roleIdx);
  }

  function commitAddRoleFallback(roleIdx: number) {
    const rb = rolesDraft[roleIdx];
    if (!rb) return;
    if (!fallbackDraft.model.trim()) {
      setError('请先为备选执行器选择模型');
      return;
    }
    const targetKey = `${fallbackDraft.harness}::${fallbackDraft.channelId ?? ''}::${fallbackDraft.model.trim().toLowerCase()}`;
    const primaryKey = `${rb.harness}::${rb.channelId ?? ''}::${rb.model.trim().toLowerCase()}`;
    if (targetKey === primaryKey) {
      setError('备选执行器不能与当前主执行器完全相同');
      return;
    }
    const dup = (rb.fallbacks ?? []).some(
      (f) => `${f.harness}::${f.channelId ?? ''}::${f.model.trim().toLowerCase()}` === targetKey,
    );
    if (dup) {
      setError('该备选执行器已在降级链中');
      return;
    }
    setError(null);
    updateRoleField(roleIdx, {
      fallbacks: [
        ...(rb.fallbacks ?? []),
        {
          harness: fallbackDraft.harness,
          channelId: fallbackDraft.channelId ?? null,
          model: fallbackDraft.model.trim(),
          effort: fallbackDraft.effort || 'high',
        },
      ],
    });
    setAddingFallbackRoleIdx(null);
  }

  async function handleSaveTeamTemplate() {
    if (!activeTeam) return;
    setSavingTeam(true);
    setError(null);
    setNotice(null);
    setTeamSavedMsg(null);
    try {
      await teamsApi.update(activeTeam.id, { roles: rolesDraft });
      setNotice(`已更新团队模板「${activeTeam.name}」的 5 角色执行器与降级链配置`);
      setTeamSavedMsg('已保存');
      await refresh();
    } catch (err) {
      setError(formatUiError(err, '保存团队模板失败'));
    } finally {
      setSavingTeam(false);
    }
  }

  async function handleCreateTeamTemplate() {
    const trimmed = newTeamName.trim();
    if (!trimmed) {
      setError('请填写新团队模板名称');
      return;
    }
    setCreatingTeam(true);
    setError(null);
    try {
      const created = await teamsApi.create({
        slug: slugifyCustomName('team', trimmed),
        name: trimmed,
        description: `基于「${activeTeam?.name ?? '默认编码团队'}」创建`,
        roles: rolesDraft.map((r) => ({ ...r, fallbacks: [...(r.fallbacks ?? [])] })),
      });
      setNewTeamOpen(false);
      setNewTeamName('');
      setSelectedTeamId(created.id);
      setEditingRoles(created.roles.map((r) => ({ ...r, fallbacks: [...(r.fallbacks ?? [])] })));
      setNotice(`已新建团队模板「${created.name}」`);
      await refresh();
    } catch (err) {
      setError(formatUiError(err, '创建团队模板失败'));
    } finally {
      setCreatingTeam(false);
    }
  }

  async function handleDeleteTeamTemplate(tpl: TeamTemplateItem) {
    setError(null);
    try {
      await teamsApi.delete(tpl.id);
      setNotice(`已删除团队模板「${tpl.name}」`);
      setEditingRoles(null);
      await refresh();
    } catch (err) {
      setError(formatUiError(err, '删除团队模板失败'));
    }
  }

  // Custom Workflow Builder handlers
  function openWorkflowEditorFromTemplate(wf: WorkflowItem | null, asClone: boolean) {
    setActiveView('library');
    setLibrarySubtab('workflows');
    setWfEditorOpen(true);
    if (wf && !asClone && !wf.isBuiltin) {
      setEditingWfId(wf.id);
      setWfDraftName(wf.name);
      setWfDraftDesc(wf.description);
      setWfDraftSteps(wf.steps.map((s) => ({ ...s })));
    } else if (wf) {
      setEditingWfId(null);
      setWfDraftName(`${wf.name}（副本）`);
      setWfDraftDesc(wf.description);
      setWfDraftSteps(wf.steps.map((s) => ({ ...s })));
    } else {
      const fallback = pickAvailableBuiltinTarget(targetHost, modelCatalogs) ?? {
        harness: 'claude' as HarnessKind,
        channelId: null,
        model: 'opus',
        effort: 'high',
      };
      setEditingWfId(null);
      setWfDraftName('');
      setWfDraftDesc('');
      setWfDraftSteps([
        {
          name: '分析规划',
          role: 'orchestrator',
          harness: fallback.harness,
          channelId: fallback.channelId,
          model: fallback.model,
          effort: fallback.effort,
          permissionLevel: 'read_only',
          promptTemplate: '请分析任务「{{task_title}}」并输出实施计划：\n\n{{task_goal}}',
          outputArtifact: 'plan.md',
        },
        {
          name: '实施验证',
          role: 'implementer',
          harness: fallback.harness,
          channelId: fallback.channelId,
          model: fallback.model,
          effort: fallback.effort,
          permissionLevel: 'auto_in_worktree',
          promptTemplate: '请按以下方案完成代码与测试：\n\n{{plan}}',
        },
      ]);
    }
  }

  function updateDraftStep(idx: number, patch: Partial<WorkflowStepDef>) {
    setWfDraftSteps((prev) => prev.map((s, i) => (i === idx ? { ...s, ...patch } : s)));
  }

  function addDraftStep() {
    const fallback = pickAvailableBuiltinTarget(targetHost, modelCatalogs) ?? {
      harness: 'codex' as HarnessKind,
      channelId: null,
      model: 'gpt-6.2-sol',
      effort: 'high',
    };
    setWfDraftSteps((prev) => [
      ...prev,
      {
        name: `步骤 ${prev.length + 1}`,
        role: 'implementer',
        harness: fallback.harness,
        channelId: fallback.channelId,
        model: fallback.model,
        effort: fallback.effort,
        permissionLevel: 'auto_in_worktree',
        promptTemplate: '请基于上下文继续推进任务「{{task_title}}」：\n\n{{task_goal}}',
      },
    ]);
  }

  function moveDraftStep(idx: number, dir: -1 | 1) {
    const nextIdx = idx + dir;
    if (nextIdx < 0 || nextIdx >= wfDraftSteps.length) return;
    setWfDraftSteps((prev) => {
      const next = [...prev];
      const [item] = next.splice(idx, 1);
      next.splice(nextIdx, 0, item!);
      return next.map((s, i) =>
        typeof s.loopBackToStep === 'number' && s.loopBackToStep >= i
          ? { ...s, loopBackToStep: undefined }
          : s,
      );
    });
  }

  function removeDraftStep(idx: number) {
    if (wfDraftSteps.length <= 1) return;
    setWfDraftSteps((prev) =>
      prev
        .filter((_, i) => i !== idx)
        .map((s, i) =>
          typeof s.loopBackToStep === 'number' && s.loopBackToStep >= i
            ? { ...s, loopBackToStep: undefined }
            : s,
        ),
    );
  }

  async function handleSaveCustomWorkflow() {
    const nameTrim = wfDraftName.trim();
    if (!nameTrim) {
      setError('请填写工作流名称');
      return;
    }
    if (wfDraftSteps.length === 0) {
      setError('工作流至少需要 1 个步骤');
      return;
    }
    for (let i = 0; i < wfDraftSteps.length; i++) {
      const s = wfDraftSteps[i]!;
      if (!s.name.trim()) {
        setError(`第 ${i + 1} 步缺少名称`);
        return;
      }
      if (!s.promptTemplate.trim()) {
        setError(`步骤「${s.name}」缺少 Prompt 模板`);
        return;
      }
      if (typeof s.loopBackToStep === 'number' && (s.loopBackToStep < 0 || s.loopBackToStep >= i)) {
        setError(`步骤「${s.name}」的回跳目标必须指向更早的步骤`);
        return;
      }
    }
    setSavingWf(true);
    setError(null);
    try {
      const cleanSteps: WorkflowStepDef[] = wfDraftSteps.map((s) => ({
        name: s.name.trim(),
        ...(s.role ? { role: s.role } : {}),
        harness: s.harness,
        ...(s.channelId ? { channelId: s.channelId } : { channelId: null }),
        model: s.model.trim(),
        effort: s.effort || 'high',
        permissionLevel: s.permissionLevel,
        promptTemplate: s.promptTemplate.trim(),
        ...(s.outputArtifact?.trim() ? { outputArtifact: s.outputArtifact.trim() } : {}),
        ...(s.reviewGate ? { reviewGate: true } : {}),
        ...(typeof s.loopBackToStep === 'number'
          ? { loopBackToStep: s.loopBackToStep, maxLoops: s.maxLoops ?? 3 }
          : {}),
      }));

      if (editingWfId) {
        const updated = await workflowsApi.update(editingWfId, {
          name: nameTrim,
          description: wfDraftDesc.trim(),
          steps: cleanSteps,
        });
        setNotice(`已保存自定义工作流「${updated.name}」`);
        setSelectedWfId(updated.id);
      } else {
        const created = await workflowsApi.create({
          slug: slugifyCustomName('wf', nameTrim),
          name: nameTrim,
          description: wfDraftDesc.trim(),
          steps: cleanSteps,
        });
        setNotice(`已创建自定义工作流「${created.name}」`);
        setSelectedWfId(created.id);
      }
      setWfEditorOpen(false);
      setEditingWfId(null);
      setStepsCustomized(false);
      await refresh();
    } catch (err) {
      setError(formatUiError(err, '保存工作流失败'));
    } finally {
      setSavingWf(false);
    }
  }

  async function handleDeleteCustomWorkflow(wf: WorkflowItem) {
    setError(null);
    try {
      await workflowsApi.delete(wf.id);
      setNotice(`已删除自定义工作流「${wf.name}」`);
      if (selectedWfId === wf.id) {
        setSelectedWfId('');
        setStepsCustomized(false);
      }
      await refresh();
    } catch (err) {
      setError(formatUiError(err, '删除工作流失败'));
    }
  }

  const filteredRuns = useMemo(() => {
    if (runFilter === 'active') return runs.filter((r) => r.status === 'running' || r.status === 'queued');
    if (runFilter === 'completed') return runs.filter((r) => r.status === 'completed');
    if (runFilter === 'ended_error') return runs.filter((r) => r.status === 'failed' || r.status === 'cancelled');
    return runs;
  }, [runs, runFilter]);
  const visibleRuns = showAllRuns ? filteredRuns : filteredRuns.slice(0, 20);

  return (
    <div className="cc-wf-shell">
      {/* Top Studio Header & 3-View Navigation */}
      <div className="cc-wf-topbar">
        <div className="cc-wf-heading">
          <h1 className="cc-wf-title">多 Agent 确定性工作流</h1>
          <p className="cc-wf-sub">
            步骤卡直选模型与推理强度 · 共享 Worktree 审查修复闭环 · 宿主机与循环上限启动前预检
          </p>
        </div>
        <div className="cc-wf-top-actions">
          <div className="v3-segmented" role="tablist" aria-label="工作流分区导航">
            <button
              type="button"
              role="tab"
              aria-selected={activeView === 'launch'}
              className={activeView === 'launch' ? 'active' : ''}
              onClick={() => setActiveView('launch')}
            >
              <PlayIcon size={12} />
              <span>启动流水线</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeView === 'runs'}
              className={activeView === 'runs' ? 'active' : ''}
              onClick={() => setActiveView('runs')}
            >
              <ClockIcon size={12} />
              <span>
                执行记录 ({activeRuns.length > 0 ? `${activeRuns.length} 运行中 / ` : ''}
                {runs.length})
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeView === 'library'}
              className={activeView === 'library' ? 'active' : ''}
              onClick={() => setActiveView('library')}
            >
              <SlidersIcon size={12} />
              <span>团队与流水线库{isRolesDirty ? ' · 未保存' : ''}</span>
            </button>
          </div>
          {onRefreshModels && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={modelsRefreshing}
              onClick={() => void onRefreshModels(targetHostId)}
              title="从宿主机刷新实时可选模型目录"
            >
              <RefreshIcon size={12} className={modelsRefreshing ? 'v3-spin-icon' : ''} />
              {modelsRefreshing ? '刷新模型…' : '刷新模型'}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            disabled={refreshing || initialLoading}
            onClick={() => void refresh()}
          >
            <RefreshIcon size={12} className={refreshing ? 'v3-spin-icon' : ''} />
            {refreshing ? '刷新中…' : '刷新列表'}
          </Button>
        </div>
      </div>

      {/* Global Alerts */}
      {error && (
        <Banner tone="error" onDismiss={() => setError(null)}>
          {error}
        </Banner>
      )}
      {notice && (
        <Banner
          tone="green"
          onDismiss={() => {
            setNotice(null);
            setLastStartedTaskId(null);
          }}
          action={
            lastStartedTaskId ? (
              <Button type="button" size="sm" variant="primary" onClick={() => onOpenTask(lastStartedTaskId)}>
                查看任务 →
              </Button>
            ) : undefined
          }
        >
          {notice}
        </Banner>
      )}
      {hostNeedsMcpUpgrade && targetHost && (
        <Banner tone="amber">
          宿主机「{targetHost.name}」当前版本（v{targetHost.version}）尚未启用{' '}
          <code className="mono">mcp.inject</code> 自动注入，升级至 <code className="mono">cc-host v0.4.1+</code>{' '}
          后所有 CLI（Claude / Codex / Droid / Antigravity）将自动挂载 <code className="mono">cc_agent</code> MCP 编排与只读监督工具。
        </Banner>
      )}

      {/* Pinned Active Run Live Strip (visible on Launch view when workflows are actively running) */}
      {activeView === 'launch' && activeRuns.length > 0 && (
        <div className="cc-wf-active-strip" role="status" aria-label="运行中的工作流">
          {activeRuns.slice(0, 2).map((r) => {
            const wfName = r.workflowName || items.find((w) => w.id === r.workflowId)?.name || '工作流';
            const total = r.totalSteps || items.find((w) => w.id === r.workflowId)?.steps.length || 0;
            const armed = cancelRunConfirm.armedKey === r.id;
            return (
              <div key={r.id} className="cc-wf-active-strip-row">
                <div className="cc-wf-active-strip-meta">
                  <Badge tone="blue">{WORKFLOW_RUN_STATUS_LABELS[r.status] ?? r.status}</Badge>
                  <strong className="cc-wf-active-strip-title">{r.taskTitle || wfName}</strong>
                  <span className="cc-wf-active-strip-sub">
                    {wfName} · 步骤 {r.currentStepIndex + 1}
                    {total > 0 ? `/${total}` : ''}
                    {r.loopCount > 0 ? ` · 第 ${r.loopCount} 轮修复` : ''}
                  </span>
                </div>
                <div className="cc-wf-active-strip-actions">
                  <Button type="button" size="sm" variant="ghost" onClick={() => onOpenTask(r.taskId)}>
                    查看会话 →
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="danger"
                    loading={cancellingRunId === r.id}
                    loadingLabel="终止中…"
                    onClick={() => cancelRunConfirm.trigger(r.id, () => void handleCancelRun(r.id))}
                  >
                    <StopSquareIcon size={11} />
                    {armed ? '再次点击确认终止' : '终止工作流'}
                  </Button>
                </div>
              </div>
            );
          })}
          {activeRuns.length > 2 && (
            <button
              type="button"
              className="cc-mini-btn"
              onClick={() => {
                setRunFilter('active');
                setActiveView('runs');
              }}
            >
              查看全部 {activeRuns.length} 个运行中工作流 →
            </button>
          )}
        </div>
      )}

      {/* Initial Loading / Error / Empty States */}
      {initialLoading ? (
        <Card title="正在加载工作流与团队预设…">
          <div style={{ fontSize: 12.5, color: 'var(--dim)' }}>读取场景流水线、执行记录与 5 角色绑定…</div>
        </Card>
      ) : !activeWf && loadFailed ? (
        <StatePanel
          variant="error"
          title="加载工作流模板失败"
          description={error || '网络异常或服务暂不可用，请重试。'}
          actionLabel="重试加载"
          onAction={() => void refresh(true)}
        />
      ) : !activeWf ? (
        <StatePanel
          variant="empty"
          title="暂无可用工作流模板"
          description="云端尚未初始化工作流模板，请点击右上角「刷新列表」或新建一条自定义流水线。"
          actionLabel="新建自定义流水线"
          onAction={() => openWorkflowEditorFromTemplate(null, false)}
        />
      ) : activeView === 'launch' ? (
        /* ==================== VIEW 1: LAUNCH STUDIO ==================== */
        <div className="cc-wf-launch-stack">
          {/* Layer 1: Scenario Pipeline Selector + Quick Team Preset */}
          <Card
            title="1. 选择场景流水线与团队预设"
            subtitle={activeWf.description || '选择最契合当前研发任务的流水线，并在下方步骤卡中直接微调每一步模型。'}
            action={
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => openWorkflowEditorFromTemplate(activeWf, true)}
                >
                  <CopyIcon size={12} />
                  复制改编
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  onClick={() => openWorkflowEditorFromTemplate(null, false)}
                >
                  <PlusIcon size={12} />
                  自定义流水线
                </Button>
              </div>
            }
          >
            <div className="cc-wf-scenario-grid" role="tablist" aria-label="切换工作流场景模板">
              {items.map((wf) => {
                const selected = wf.id === activeWf.id;
                const wfHasLoop = wf.steps.some((s) => typeof s.loopBackToStep === 'number');
                const wfReadOnly = wf.steps.length > 0 && wf.steps.every((s) => s.permissionLevel === 'read_only');
                return (
                  <button
                    key={wf.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={`cc-wf-scenario-card${selected ? ' active' : ''}`}
                    onClick={() => selectWorkflowForLaunch(wf.id)}
                  >
                    <div className="cc-wf-scenario-head">
                      <span className="cc-wf-scenario-name">{wf.name}</span>
                      {wf.isBuiltin ? <Badge tone="purple">内置</Badge> : <Badge tone="default">自定义</Badge>}
                    </div>
                    <div className="cc-wf-scenario-meta">
                      <span>{wf.steps.length} 步</span>
                      {wfHasLoop && <span>· 审查修复循环</span>}
                      {wfReadOnly && <span>· 纯只读原地</span>}
                    </div>
                  </button>
                );
              })}
            </div>

            <div className="cc-wf-preset-bar">
              <div className="cc-wf-preset-left">
                <span className="cc-wf-preset-label">批量套用团队预设</span>
                <div style={{ minWidth: 210, maxWidth: 320, flex: '1 1 210px' }}>
                  <StudioSelect
                    ariaLabel="选择团队预设"
                    value={useTeamBindings && activeTeam ? activeTeam.id : '__none__'}
                    onChange={(val) => {
                      if (val === '__none__') {
                        setUseTeamBindings(false);
                        setStepsCustomized(false);
                      } else {
                        const found = teamTemplates.find((t) => t.id === val);
                        if (found) {
                          setSelectedTeamId(found.id);
                          setEditingRoles(found.roles.map((r) => ({ ...r, fallbacks: [...(r.fallbacks ?? [])] })));
                        }
                        setUseTeamBindings(true);
                        setStepsCustomized(false);
                      }
                    }}
                    options={[
                      ...teamTemplates.map((t) => ({
                        value: t.id,
                        label: `套用：${t.name}${t.isDefault ? '（默认）' : ''}`,
                      })),
                      { value: '__none__', label: '不套用预设（按流水线步骤默认）' },
                    ]}
                  />
                </div>
              </div>
              <div className="cc-wf-preset-right">
                {stepsCustomized && (
                  <>
                    <Badge tone="amber">已单步微调</Badge>
                    <Button type="button" size="sm" variant="ghost" onClick={resetLaunchStepsToPreset}>
                      恢复预设
                    </Button>
                    {!saveAsTeamOpen && (
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        onClick={() => {
                          setSaveAsTeamName(`${activeTeam?.name ?? '编码团队'} · 自定义`);
                          setSaveAsTeamOpen(true);
                        }}
                      >
                        另存为团队预设
                      </Button>
                    )}
                  </>
                )}
                {!stepsCustomized && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setLibrarySubtab('teams');
                      setActiveView('library');
                    }}
                  >
                    管理 5 角色与降级链 →
                  </Button>
                )}
              </div>
            </div>

            {saveAsTeamOpen && (
              <div className="cc-wf-inline-creator">
                <input
                  className="cc-input"
                  aria-label="新团队预设名称"
                  value={saveAsTeamName}
                  placeholder="例如：Codex 主力 + DeepSeek 审查队"
                  onChange={(e) => setSaveAsTeamName(e.target.value)}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  loading={savingAsTeam}
                  loadingLabel="保存中…"
                  onClick={() => void handleSaveStepsAsNewTeam()}
                >
                  保存新预设
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setSaveAsTeamOpen(false)}>
                  取消
                </Button>
              </div>
            )}
          </Card>

          {/* Layer 2: Interactive Per-Step Model Selection Pipeline */}
          <Card
            title="2. 步骤模型编排（所见即所跑）"
            subtitle="每一张步骤卡均可直接切换 CLI / 自定义渠道、实时模型与推理强度；点击「高级」可微调单步权限与 Prompt。"
          >
            <div className="cc-wf-steps-grid">
              {launchSteps.map((step, idx) => {
                const issue = stepIssues[idx];
                const roleMeta = step.role ? ROLE_META[step.role as StandardRole] : null;
                const effCh = step.channelId ? channelById.get(step.channelId) : null;
                const isExpanded = expandedStepIdx === idx;
                return (
                  <div
                    key={`${step.name}-${idx}`}
                    data-testid={`workflow-step-${idx}`}
                    className={`cc-wf-step-editor-card${issue?.severity === 'error' ? ' is-error' : ''}`}
                  >
                    <div className="cc-wf-step-card-top">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                        <span className="cc-wf-step-num mono">{String(idx + 1).padStart(2, '0')}</span>
                        <strong className="cc-wf-step-name">{step.name}</strong>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                        {step.reviewGate && <Badge tone="blue">审查门禁</Badge>}
                        {typeof step.loopBackToStep === 'number' && (
                          <Badge tone="amber">↺ 回到 {String(step.loopBackToStep + 1).padStart(2, '0')}</Badge>
                        )}
                        <button
                          type="button"
                          className="cc-mini-btn"
                          aria-expanded={isExpanded}
                          onClick={() => setExpandedStepIdx(isExpanded ? null : idx)}
                        >
                          {isExpanded ? '收起' : '高级'}
                        </button>
                      </div>
                    </div>

                    <div className="cc-wf-step-badges">
                      <HarnessBadge kind={step.harness} />
                      {effCh && <Badge tone="purple">{effCh.name}</Badge>}
                      {roleMeta && <span className="cc-wf-role-chip">{roleMeta.label}</span>}
                      <span className="cc-wf-perm-chip">
                        {WORKFLOW_PERMISSION_LABELS[step.permissionLevel] ?? step.permissionLevel}
                      </span>
                    </div>

                    <ExecutorModelEffortPicker
                      harness={step.harness}
                      channelId={step.channelId ?? null}
                      model={step.model}
                      effort={step.effort}
                      targetHost={targetHost}
                      modelCatalogs={modelCatalogs}
                      enabledChannels={enabledChannels}
                      channelById={channelById}
                      ariaPrefix={`步骤 ${idx + 1} ${step.name} `}
                      compact
                      onChange={(patch) => updateLaunchStep(idx, patch)}
                    />

                    {issue && (
                      <div className="cc-wf-step-alert" role="alert">
                        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 5 }}>
                          <AlertCircleIcon size={13} style={{ flexShrink: 0, marginTop: 1 }} />
                          <span>{issue.message}</span>
                        </div>
                        {issue.fixable && (
                          <button
                            type="button"
                            className="cc-mini-btn"
                            onClick={() => handleAutoFixStep(idx)}
                          >
                            一键替换为可用 CLI
                          </button>
                        )}
                      </div>
                    )}

                    <div className="cc-wf-step-foot-note">
                      {step.outputArtifact
                        ? `产物：.agents/task/${step.outputArtifact}`
                        : typeof step.loopBackToStep === 'number'
                          ? `未通过则循环至步骤 ${String(step.loopBackToStep + 1).padStart(2, '0')}`
                          : '承接上一步产物继续推进'}
                    </div>

                    {isExpanded && (
                      <div className="cc-wf-step-advanced">
                        <div className="cc-field">
                          <span className="cc-label">单步权限级别</span>
                          <StudioSelect
                            ariaLabel={`步骤 ${idx + 1} 权限级别`}
                            value={step.permissionLevel}
                            onChange={(v) => updateLaunchStep(idx, { permissionLevel: v as PermissionLevel })}
                            options={WORKFLOW_PERMISSION_OPTIONS}
                          />
                        </div>
                        <label className="cc-field">
                          <span className="cc-label">步骤 Prompt 模板</span>
                          <textarea
                            className="cc-input mono"
                            style={{ minHeight: 72, fontSize: 11.5, padding: 8, resize: 'vertical' }}
                            value={step.promptTemplate}
                            onChange={(e) => updateLaunchStep(idx, { promptTemplate: e.target.value })}
                          />
                        </label>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {hasLoopStep && (
              <div className="cc-wf-loop-hint">
                ↺ 审查门禁命中 <code className="mono">VERDICT: PASS</code> 自动结束；超过设定循环上限仍未通过时，将自动停止并交由人工复核（避免无限烧钱）。
              </div>
            )}
          </Card>

          {/* Layer 3: Target Context, Guardrails & Launchpad */}
          <Card title="3. 绑定项目、护栏与任务目标">
            <div style={{ display: 'grid', gap: 12 }}>
              <div className="cc-wf-context-grid">
                <div className="cc-field">
                  <div className="cc-wf-label-row">
                    <span className="cc-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <FolderIcon size={12} />
                      <span>目标项目</span>
                    </span>
                    {onOpenAddProject && (
                      <button
                        type="button"
                        className="cc-mini-btn"
                        onClick={() => onOpenAddProject(targetHostId)}
                      >
                        <PlusIcon size={11} />
                        <span>新建项目</span>
                      </button>
                    )}
                  </div>
                  <StudioSelect
                    ariaLabel="选择目标项目"
                    value={selectedProject?.id ?? ''}
                    onChange={(pid) => {
                      setProjectId(pid);
                      setFormError(null);
                    }}
                    placeholder="暂无已登记项目（请先新建项目）"
                    options={realProjects.map((p) => {
                      const h = hostById.get(p.hostId);
                      const statusSuffix = h ? ` · ${h.name} (${h.online ? '在线' : '离线'})` : '';
                      return { value: p.id, label: `${p.name}${statusSuffix}` };
                    })}
                  />
                </div>

                <div className="cc-field">
                  <span className="cc-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <GitForkIcon size={12} />
                    <span>执行隔离模式</span>
                  </span>
                  <StudioSelect
                    ariaLabel="选择执行隔离模式"
                    value={isolationMode}
                    onChange={(v) => {
                      setIsolationTouched(true);
                      setIsolationMode(v as 'worktree' | 'main_dir');
                    }}
                    options={[
                      { value: 'worktree', label: 'Worktree 独立分支（推荐，不污染主目录）' },
                      { value: 'main_dir', label: '当前目录原地执行（适合只读审查 / 非 Git 目录）' },
                    ]}
                  />
                </div>

                {hasLoopStep && (
                  <div className="cc-field">
                    <span className="cc-label">审查修复循环上限</span>
                    <StudioSelect
                      ariaLabel="选择审查修复循环上限"
                      value={maxLoopsChoice}
                      onChange={setMaxLoopsChoice}
                      options={MAX_LOOPS_OPTIONS}
                    />
                  </div>
                )}
              </div>

              {realProjects.length === 0 && (
                <Banner
                  tone="amber"
                  action={
                    onOpenAddProject ? (
                      <Button type="button" size="sm" variant="primary" onClick={() => onOpenAddProject(targetHostId)}>
                        + 新建项目
                      </Button>
                    ) : undefined
                  }
                >
                  当前尚无已登记的真实项目目录（已自动排除临时自由对话工作区），请先登记至少一个项目后再启动多步工作流。
                </Banner>
              )}

              {hostOffline && targetHost && (
                <Banner tone="error">
                  项目「{selectedProject?.name}」所属宿主机「{targetHost.name}」当前离线。为防止产生无法推进的僵尸工作流，请等待宿主机重连或切换至在线宿主机上的项目。
                </Banner>
              )}

              <label className="cc-field">
                <span className="cc-label cc-wf-label-row">
                  <span>任务目标（必填 · 将注入 <code className="mono">{'{{task_goal}}'}</code>）</span>
                  <span style={{ fontSize: 11, color: 'var(--quiet)' }}>⌘ / Ctrl + Enter 快捷启动</span>
                </span>
                <textarea
                  ref={goalTextareaRef}
                  className="cc-input"
                  aria-label="工作流任务目标"
                  style={{ minHeight: 88, padding: 10, resize: 'vertical' }}
                  value={description}
                  onChange={(e) => {
                    setDescription(e.target.value);
                    if (formError) setFormError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !runningWf) {
                      e.preventDefault();
                      void handleRunWorkflow();
                    }
                  }}
                  placeholder="详细描述需求背景、验收标准、需要关注的边界或限制条件…"
                />
              </label>

              <label className="cc-field">
                <span className="cc-label">任务标题（选填 · 留空自动提取任务目标首行）</span>
                <input
                  className="cc-input"
                  aria-label="工作流任务标题"
                  value={title}
                  onChange={(e) => {
                    setTitle(e.target.value);
                    if (formError) setFormError(null);
                  }}
                  placeholder="例如：重构通知中心分页并补充边界单元测试"
                />
              </label>

              {formError && <FieldHint tone="error">{formError}</FieldHint>}

              <div className="cc-wf-launch-footer">
                <div className="cc-wf-policy-checks">
                  <label className="cc-wf-check-label">
                    <input type="checkbox" checked={autoSwitch} onChange={(e) => setAutoSwitch(e.target.checked)} />
                    <span>限流/故障自动切换执行器</span>
                  </label>
                  <label className="cc-wf-check-label">
                    <input type="checkbox" checked={safeReturn} onChange={(e) => setSafeReturn(e.target.checked)} />
                    <span>额度恢复后安全点切回</span>
                  </label>
                  <label className="cc-wf-check-label">
                    <input
                      type="checkbox"
                      checked={autoJumpOnStart}
                      onChange={(e) => setAutoJumpOnStart(e.target.checked)}
                    />
                    <span>启动后立即进入会话</span>
                  </label>
                </div>

                <div className="cc-wf-launch-cta">
                  {blockingStepIssues.length > 0 && (
                    <span className="cc-wf-blocker-hint">
                      有 {blockingStepIssues.length} 个步骤需要切换可用执行器/渠道
                    </span>
                  )}
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    loading={runningWf}
                    loadingLabel="正在启动…"
                    disabled={runningWf || realProjects.length === 0 || hostOffline || blockingStepIssues.length > 0}
                    onClick={() => void handleRunWorkflow()}
                  >
                    <PlayIcon size={12} />
                    运行此工作流
                  </Button>
                </div>
              </div>
            </div>
          </Card>
        </div>
      ) : activeView === 'runs' ? (
        /* ==================== VIEW 2: EXECUTION HISTORY & LIVE MONITOR ==================== */
        <Card
          title={`工作流执行记录 (${filteredRuns.length})`}
          subtitle="实时追踪步骤推进、审查结论与循环次数；运行中的工作流可随时安全终止。"
          action={
            <div className="v3-segmented" role="tablist" aria-label="筛选执行记录状态">
              {(
                [
                  ['all', `全部 (${runs.length})`],
                  ['active', `运行中 (${activeRuns.length})`],
                  ['completed', '已完成'],
                  ['ended_error', '失败/终止'],
                ] as const
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  role="tab"
                  aria-selected={runFilter === k}
                  className={runFilter === k ? 'active' : ''}
                  onClick={() => setRunFilter(k)}
                >
                  {lbl}
                </button>
              ))}
            </div>
          }
        >
          {filteredRuns.length === 0 ? (
            <StatePanel
              compact
              variant="empty"
              title={runs.length === 0 ? '尚未运行过工作流' : '当前筛选下无执行记录'}
              description={
                runs.length === 0
                  ? '切回「启动流水线」选择场景模板与每步模型即可发起首次多 Agent 协作任务。'
                  : '可切换其他状态筛选查看历史记录。'
              }
              actionLabel={runs.length === 0 ? '去启动工作流' : undefined}
              onAction={runs.length === 0 ? () => setActiveView('launch') : undefined}
            />
          ) : (
            <div style={{ display: 'grid', gap: 10 }}>
              {visibleRuns.map((r) => {
                const wfName = r.workflowName || items.find((w) => w.id === r.workflowId)?.name || '工作流';
                const projName = r.projectId ? projects.find((p) => p.id === r.projectId)?.name : null;
                const totalSteps = r.totalSteps || items.find((w) => w.id === r.workflowId)?.steps.length || 0;
                const isActiveRun = r.status === 'running' || r.status === 'queued';
                const armed = cancelRunConfirm.armedKey === r.id;
                const stepList = r.steps ?? [];
                const statusTone =
                  r.status === 'completed'
                    ? 'green'
                    : r.status === 'failed'
                      ? 'red'
                      : r.status === 'cancelled'
                        ? 'amber'
                        : 'blue';
                return (
                  <div key={r.id} className="cc-wf-run-card">
                    <div className="cc-wf-run-head">
                      <div className="cc-wf-run-title-wrap">
                        <Badge tone={statusTone}>{WORKFLOW_RUN_STATUS_LABELS[r.status] ?? r.status}</Badge>
                        <strong className="cc-wf-run-task-title">{r.taskTitle || wfName}</strong>
                        {projName && <Badge tone="default">{projName}</Badge>}
                      </div>
                      <div className="cc-wf-run-actions">
                        {isActiveRun && (
                          <Button
                            type="button"
                            size="sm"
                            variant="danger"
                            loading={cancellingRunId === r.id}
                            loadingLabel="终止中…"
                            onClick={() => cancelRunConfirm.trigger(r.id, () => void handleCancelRun(r.id))}
                          >
                            <StopSquareIcon size={11} />
                            {armed ? '确认终止？' : '终止工作流'}
                          </Button>
                        )}
                        <Button type="button" size="sm" variant="ghost" onClick={() => handleRerunFromHistory(r)}>
                          套用重跑
                        </Button>
                        <Button type="button" size="sm" variant="default" onClick={() => onOpenTask(r.taskId)}>
                          查看任务 →
                        </Button>
                      </div>
                    </div>

                    <div className="cc-wf-run-meta">
                      <span>{wfName}</span>
                      <span>
                        · 步骤 {r.currentStepIndex + 1}
                        {totalSteps > 0 ? `/${totalSteps}` : ''}
                      </span>
                      <span>· 修复循环 {r.loopCount} 次</span>
                      <span>· 开始 {formatDateTimeShort(r.startedAt)}</span>
                      <span>· 耗时 {formatDurationShort(r.startedAt, r.endedAt)}</span>
                      <span className="mono" style={{ color: 'var(--quiet)' }}>
                        {r.id}
                      </span>
                    </div>

                    {stepList.length > 0 && (
                      <div className="cc-wf-run-trace">
                        {stepList.map((sr, sIdx) => (
                          <div key={sr.id} className="cc-wf-run-trace-item">
                            {sIdx > 0 && <ArrowRightIcon size={10} style={{ color: 'var(--quiet)', flexShrink: 0 }} />}
                            <span
                              className={`cc-wf-trace-pill is-${sr.status}`}
                              title={`${sr.stepName} · ${sr.harness}/${sr.model}${sr.verdict ? ` · ${sr.verdict}` : ''}`}
                            >
                              {sr.status === 'completed' ? (
                                <CheckIcon size={10} />
                              ) : sr.status === 'failed' || sr.status === 'cancelled' ? (
                                <CloseIcon size={10} />
                              ) : (
                                <span className="cc-wf-trace-dot" />
                              )}
                              <span>
                                {sr.stepName}
                                {sr.iteration > 1 ? ` #${sr.iteration}` : ''}
                              </span>
                              <span className="mono cc-wf-trace-model">{sr.model || sr.harness}</span>
                              {sr.verdict && (
                                <span
                                  className={`cc-wf-verdict-tag ${
                                    sr.verdict === 'PASS' ? 'is-pass' : 'is-warn'
                                  }`}
                                >
                                  {sr.verdict === 'PASS'
                                    ? 'PASS'
                                    : sr.verdict === 'MAX_LOOPS_REACHED'
                                      ? '达上限转复核'
                                      : '打回修复'}
                                </span>
                              )}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}

              {filteredRuns.length > 20 && (
                <button
                  type="button"
                  className="cc-mini-btn"
                  style={{ justifySelf: 'center', marginTop: 4 }}
                  onClick={() => setShowAllRuns((v) => !v)}
                >
                  {showAllRuns ? '仅展示最近 20 条' : `展开其余 ${filteredRuns.length - 20} 条执行记录`}
                </button>
              )}
            </div>
          )}
        </Card>
      ) : (
        /* ==================== VIEW 3: TEAM PRESETS & CUSTOM WORKFLOW LIBRARY ==================== */
        <div style={{ display: 'grid', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div className="v3-segmented" role="tablist" aria-label="预设库子分区">
              <button
                type="button"
                role="tab"
                aria-selected={librarySubtab === 'teams'}
                className={librarySubtab === 'teams' ? 'active' : ''}
                onClick={() => setLibrarySubtab('teams')}
              >
                5 角色团队预设 ({teamTemplates.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={librarySubtab === 'workflows'}
                className={librarySubtab === 'workflows' ? 'active' : ''}
                onClick={() => setLibrarySubtab('workflows')}
              >
                流水线模板库 ({items.length})
              </button>
            </div>
          </div>

          {librarySubtab === 'teams' && activeTeam ? (
            <Card
              title={`5 角色团队预设 · ${activeTeam.name}`}
              subtitle="为编排 / 设计 / 实施 / 审查 / 监督角色配置默认执行器、模型、推理强度、权限及可视化备选降级链。"
              action={
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  {isRolesDirty && <Badge tone="amber">未保存修改</Badge>}
                  {teamSavedMsg && !isRolesDirty && (
                    <span style={{ fontSize: 12, color: 'var(--green)' }}>{teamSavedMsg}</span>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setNewTeamName(`${activeTeam.name} · 副本`);
                      setNewTeamOpen((v) => !v);
                    }}
                  >
                    <PlusIcon size={12} />
                    新建团队
                  </Button>
                  {!activeTeam.isDefault && (
                    <Button
                      type="button"
                      size="sm"
                      variant="danger"
                      onClick={() =>
                        deleteTeamConfirm.trigger(activeTeam.id, () => void handleDeleteTeamTemplate(activeTeam))
                      }
                    >
                      {deleteTeamConfirm.armedKey === activeTeam.id ? '确认删除？' : '删除团队'}
                    </Button>
                  )}
                  {isRolesDirty && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={savingTeam}
                      onClick={() => applyTeamSelection(activeTeam)}
                    >
                      重置
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant={isRolesDirty ? 'primary' : 'default'}
                    loading={savingTeam}
                    loadingLabel="保存中…"
                    disabled={savingTeam}
                    onClick={() => void handleSaveTeamTemplate()}
                  >
                    保存角色绑定
                  </Button>
                </div>
              }
            >
              <div style={{ display: 'grid', gap: 12 }}>
                {teamTemplates.length > 1 && (
                  <div className="v3-segmented" role="tablist" aria-label="选择团队模板" style={{ justifySelf: 'start' }}>
                    {teamTemplates.map((tpl) => {
                      const armed = teamSwitchConfirm.armedKey === tpl.id;
                      return (
                        <button
                          key={tpl.id}
                          type="button"
                          role="tab"
                          aria-selected={tpl.id === activeTeam.id}
                          className={tpl.id === activeTeam.id ? 'active' : ''}
                          onClick={() => handleSelectTeam(tpl)}
                        >
                          {armed ? `确认放弃修改并切至 ${tpl.name}？` : tpl.name}
                        </button>
                      );
                    })}
                  </div>
                )}

                {newTeamOpen && (
                  <div className="cc-wf-inline-creator">
                    <input
                      className="cc-input"
                      aria-label="新建团队模板名称"
                      value={newTeamName}
                      placeholder="例如：夜间 BYOK 省钱团队"
                      onChange={(e) => setNewTeamName(e.target.value)}
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      loading={creatingTeam}
                      loadingLabel="创建中…"
                      onClick={() => void handleCreateTeamTemplate()}
                    >
                      创建并切换
                    </Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setNewTeamOpen(false)}>
                      取消
                    </Button>
                  </div>
                )}

                <div className="cc-wf-team-grid">
                  {rolesDraft.map((rb, idx) => {
                    const meta = ROLE_META[rb.role];
                    const roleIssue = getStepReadinessIssue(rb, targetHost, channelById);
                    const fallbacks = rb.fallbacks ?? [];
                    return (
                      <div
                        key={rb.role}
                        data-testid={`team-role-card-${rb.role}`}
                        className={`cc-wf-role-card${roleIssue?.severity === 'error' ? ' is-error' : ''}`}
                      >
                        <div className="cc-wf-role-card-head">
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                            <span
                              className={`cc-role-avatar ${meta.className}`}
                              aria-label={meta.label}
                              title={meta.label}
                            >
                              {meta.short}
                            </span>
                            <strong style={{ fontSize: 13, color: 'var(--ink)' }}>{rb.label || meta.label}</strong>
                          </div>
                          <div style={{ minWidth: 122 }}>
                            <StudioSelect
                              ariaLabel={`${rb.label || meta.label} 权限级别`}
                              variant="inline"
                              value={rb.permissionLevel}
                              onChange={(v) => updateRoleField(idx, { permissionLevel: v as PermissionLevel })}
                              options={WORKFLOW_PERMISSION_OPTIONS}
                            />
                          </div>
                        </div>

                        <ExecutorModelEffortPicker
                          harness={rb.harness}
                          channelId={rb.channelId ?? null}
                          model={rb.model}
                          effort={rb.effort}
                          targetHost={targetHost}
                          modelCatalogs={modelCatalogs}
                          enabledChannels={enabledChannels}
                          channelById={channelById}
                          ariaPrefix={`${rb.label || meta.label} `}
                          compact
                          onChange={(patch) => updateRoleField(idx, patch)}
                        />

                        {roleIssue && (
                          <div className="cc-wf-step-alert">
                            <AlertCircleIcon size={12} style={{ flexShrink: 0 }} />
                            <span>{roleIssue.message}</span>
                          </div>
                        )}

                        <div className="cc-wf-fallback-box">
                          <div className="cc-wf-fallback-head">
                            <span>备选降级链 ({fallbacks.length})</span>
                            <button
                              type="button"
                              className="cc-mini-btn"
                              onClick={() =>
                                addingFallbackRoleIdx === idx
                                  ? setAddingFallbackRoleIdx(null)
                                  : openAddRoleFallback(idx)
                              }
                            >
                              {addingFallbackRoleIdx === idx ? '取消' : '+ 添加备选'}
                            </button>
                          </div>

                          {fallbacks.length === 0 ? (
                            <div style={{ fontSize: 11, color: 'var(--quiet)' }}>
                              未单独指定，限流时沿用全局等效/兜底模型组
                            </div>
                          ) : (
                            <div className="cc-wf-fallback-chips">
                              {fallbacks.map((fb, fbIdx) => {
                                const fbCh = fb.channelId ? channelById.get(fb.channelId) : null;
                                return (
                                  <span key={`${fb.harness}-${fb.channelId ?? ''}-${fb.model}-${fbIdx}`} className="cc-wf-fallback-chip">
                                    <span className="mono">
                                      #{fbIdx + 1} {fbCh ? fbCh.name : fb.harness} / {fb.model}
                                    </span>
                                    <button
                                      type="button"
                                      className="cc-wf-fallback-del"
                                      aria-label={`移除备选 ${fb.model}`}
                                      onClick={() => removeRoleFallback(idx, fbIdx)}
                                    >
                                      <CloseIcon size={10} />
                                    </button>
                                  </span>
                                );
                              })}
                            </div>
                          )}

                          {addingFallbackRoleIdx === idx && (
                            <div className="cc-wf-fallback-adder">
                              <ExecutorModelEffortPicker
                                harness={fallbackDraft.harness}
                                channelId={fallbackDraft.channelId}
                                model={fallbackDraft.model}
                                effort={fallbackDraft.effort}
                                targetHost={targetHost}
                                modelCatalogs={modelCatalogs}
                                enabledChannels={enabledChannels}
                                channelById={channelById}
                                ariaPrefix={`${rb.label || meta.label} 新增备选 `}
                                compact
                                onChange={(patch) => setFallbackDraft((prev) => ({ ...prev, ...patch }))}
                              />
                              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="primary"
                                  onClick={() => commitAddRoleFallback(idx)}
                                >
                                  添加到降级链
                                </Button>
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </Card>
          ) : (
            /* Custom Workflow Library + Step Builder */
            <div style={{ display: 'grid', gap: 12 }}>
              <Card
                title="工作流模板管理"
                subtitle="内置模板不可删除但可一键复制改编；自定义流水线支持自由编排步骤、角色、模型、审查门禁与循环上限。"
                action={
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    onClick={() => openWorkflowEditorFromTemplate(null, false)}
                  >
                    <PlusIcon size={12} />
                    新建自定义流水线
                  </Button>
                }
              >
                <div style={{ display: 'grid', gap: 8 }}>
                  {items.map((wf) => {
                    const armed = deleteWfConfirm.armedKey === wf.id;
                    return (
                      <div key={wf.id} className="cc-wf-lib-row">
                        <div style={{ minWidth: 0, flex: '1 1 260px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <WorkflowIcon size={13} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                            <strong style={{ fontSize: 13, color: 'var(--ink)' }}>{wf.name}</strong>
                            {wf.isBuiltin ? <Badge tone="purple">内置模板</Badge> : <Badge>自定义</Badge>}
                            <span style={{ fontSize: 11.5, color: 'var(--dim)' }}>{wf.steps.length} 步</span>
                          </div>
                          {wf.description && (
                            <p style={{ margin: '3px 0 0', fontSize: 12, color: 'var(--dim)' }}>{wf.description}</p>
                          )}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <Button
                            type="button"
                            size="sm"
                            variant="default"
                            onClick={() => {
                              selectWorkflowForLaunch(wf.id);
                              setActiveView('launch');
                            }}
                          >
                            去启动
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            onClick={() => openWorkflowEditorFromTemplate(wf, true)}
                          >
                            <CopyIcon size={12} />
                            复制改编
                          </Button>
                          {!wf.isBuiltin && (
                            <>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={() => openWorkflowEditorFromTemplate(wf, false)}
                              >
                                <EditPenIcon size={12} />
                                编辑
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="danger"
                                onClick={() =>
                                  deleteWfConfirm.trigger(wf.id, () => void handleDeleteCustomWorkflow(wf))
                                }
                              >
                                {armed ? '确认删除？' : '删除'}
                              </Button>
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </Card>

              {wfEditorOpen && (
                <Card
                  title={editingWfId ? '编辑自定义流水线' : '新建自定义流水线'}
                  subtitle="支持顺序步骤、审查门禁（VERDICT: PASS）与回跳修复循环；循环目标只能指向更早步骤以防止拓扑死环。"
                  action={
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <Button type="button" size="sm" variant="ghost" onClick={() => setWfEditorOpen(false)}>
                        取消
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        loading={savingWf}
                        loadingLabel="保存中…"
                        onClick={() => void handleSaveCustomWorkflow()}
                      >
                        {editingWfId ? '保存修改' : '创建流水线'}
                      </Button>
                    </div>
                  }
                >
                  <div style={{ display: 'grid', gap: 12 }}>
                    <div className="cc-wf-launch-grid">
                      <label className="cc-field">
                        <span className="cc-label">流水线名称（必填）</span>
                        <input
                          className="cc-input"
                          aria-label="自定义流水线名称"
                          value={wfDraftName}
                          onChange={(e) => setWfDraftName(e.target.value)}
                          placeholder="例如：API 设计 → 实现 → 安全审查"
                        />
                      </label>
                      <label className="cc-field">
                        <span className="cc-label">场景说明</span>
                        <input
                          className="cc-input"
                          aria-label="自定义流水线说明"
                          value={wfDraftDesc}
                          onChange={(e) => setWfDraftDesc(e.target.value)}
                          placeholder="简述该流水线适用场景与产出…"
                        />
                      </label>
                    </div>

                    <div style={{ display: 'grid', gap: 10 }}>
                      {wfDraftSteps.map((s, idx) => {
                        const earlierLoopOptions: StudioSelectOption[] = [
                          { value: 'none', label: '不回跳（顺序推进）' },
                          ...wfDraftSteps.slice(0, idx).map((prevStep, pIdx) => ({
                            value: String(pIdx),
                            label: `回跳至步骤 ${String(pIdx + 1).padStart(2, '0')} (${prevStep.name || '未命名'})`,
                          })),
                        ];
                        return (
                          <div key={`draft-step-${idx}`} className="cc-wf-builder-step">
                            <div className="cc-wf-builder-step-head">
                              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: '1 1 180px' }}>
                                <span className="cc-wf-step-num mono">{String(idx + 1).padStart(2, '0')}</span>
                                <input
                                  className="cc-input"
                                  aria-label={`步骤 ${idx + 1} 名称`}
                                  value={s.name}
                                  placeholder="步骤名称，如 规划 / 实现 / 审查"
                                  onChange={(e) => updateDraftStep(idx, { name: e.target.value })}
                                />
                              </div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                                <button
                                  type="button"
                                  className="cc-mini-btn"
                                  disabled={idx === 0}
                                  aria-label={`上移步骤 ${idx + 1}`}
                                  onClick={() => moveDraftStep(idx, -1)}
                                >
                                  <ChevronUpIcon size={12} />
                                </button>
                                <button
                                  type="button"
                                  className="cc-mini-btn"
                                  disabled={idx === wfDraftSteps.length - 1}
                                  aria-label={`下移步骤 ${idx + 1}`}
                                  onClick={() => moveDraftStep(idx, 1)}
                                >
                                  <ChevronDownIcon size={12} />
                                </button>
                                <button
                                  type="button"
                                  className="cc-mini-btn"
                                  disabled={wfDraftSteps.length <= 1}
                                  aria-label={`删除步骤 ${idx + 1}`}
                                  onClick={() => removeDraftStep(idx)}
                                >
                                  <CloseIcon size={12} />
                                </button>
                              </div>
                            </div>

                            <div className="cc-wf-builder-row">
                              <div className="cc-field">
                                <span className="cc-label">默认执行器 / 模型 / 推理强度</span>
                                <ExecutorModelEffortPicker
                                  harness={s.harness}
                                  channelId={s.channelId ?? null}
                                  model={s.model}
                                  effort={s.effort}
                                  targetHost={targetHost}
                                  modelCatalogs={modelCatalogs}
                                  enabledChannels={enabledChannels}
                                  channelById={channelById}
                                  ariaPrefix={`模板步骤 ${idx + 1} `}
                                  compact
                                  onChange={(patch) => updateDraftStep(idx, patch)}
                                />
                              </div>
                              <div className="cc-wf-builder-meta-grid">
                                <div className="cc-field">
                                  <span className="cc-label">绑定团队角色</span>
                                  <StudioSelect
                                    ariaLabel={`模板步骤 ${idx + 1} 绑定角色`}
                                    value={s.role ?? ''}
                                    onChange={(v) => updateDraftStep(idx, { role: v || undefined })}
                                    options={ROLE_OPTIONS}
                                  />
                                </div>
                                <div className="cc-field">
                                  <span className="cc-label">权限级别</span>
                                  <StudioSelect
                                    ariaLabel={`模板步骤 ${idx + 1} 权限级别`}
                                    value={s.permissionLevel}
                                    onChange={(v) => updateDraftStep(idx, { permissionLevel: v as PermissionLevel })}
                                    options={WORKFLOW_PERMISSION_OPTIONS}
                                  />
                                </div>
                                <label className="cc-field">
                                  <span className="cc-label">输出产物（选填）</span>
                                  <input
                                    className="cc-input mono"
                                    value={s.outputArtifact ?? ''}
                                    placeholder="如 plan.md / review.md"
                                    onChange={(e) =>
                                      updateDraftStep(idx, { outputArtifact: e.target.value || undefined })
                                    }
                                  />
                                </label>
                                <div className="cc-field">
                                  <span className="cc-label">循环回跳目标</span>
                                  <StudioSelect
                                    ariaLabel={`模板步骤 ${idx + 1} 回跳目标`}
                                    value={typeof s.loopBackToStep === 'number' ? String(s.loopBackToStep) : 'none'}
                                    onChange={(v) =>
                                      updateDraftStep(
                                        idx,
                                        v === 'none'
                                          ? { loopBackToStep: undefined, maxLoops: undefined }
                                          : { loopBackToStep: Number(v), maxLoops: s.maxLoops ?? 3 },
                                      )
                                    }
                                    options={earlierLoopOptions}
                                  />
                                </div>
                                {typeof s.loopBackToStep === 'number' && (
                                  <div className="cc-field">
                                    <span className="cc-label">默认循环上限</span>
                                    <StudioSelect
                                      ariaLabel={`模板步骤 ${idx + 1} 循环上限`}
                                      value={s.maxLoops == null ? 'unlimited' : String(s.maxLoops)}
                                      onChange={(v) =>
                                        updateDraftStep(idx, {
                                          maxLoops: v === 'unlimited' ? null : Number(v),
                                        })
                                      }
                                      options={MAX_LOOPS_OPTIONS}
                                    />
                                  </div>
                                )}
                                <label className="cc-wf-check-label" style={{ alignSelf: 'end', paddingBottom: 6 }}>
                                  <input
                                    type="checkbox"
                                    checked={Boolean(s.reviewGate)}
                                    onChange={(e) => updateDraftStep(idx, { reviewGate: e.target.checked })}
                                  />
                                  <span>设为审查门禁（VERDICT: PASS）</span>
                                </label>
                              </div>
                            </div>

                            <div className="cc-field">
                              <div className="cc-wf-label-row">
                                <span className="cc-label">Prompt 模板（必填）</span>
                                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                                  {PROMPT_VARIABLES.map((v) => (
                                    <button
                                      key={v.token}
                                      type="button"
                                      className="cc-mini-btn mono"
                                      title={`插入 ${v.label}`}
                                      onClick={() =>
                                        updateDraftStep(idx, {
                                          promptTemplate: `${s.promptTemplate}${s.promptTemplate ? '\n' : ''}${v.token}`,
                                        })
                                      }
                                    >
                                      + {v.token}
                                    </button>
                                  ))}
                                </div>
                              </div>
                              <textarea
                                className="cc-input mono"
                                style={{ minHeight: 74, padding: 8, fontSize: 12, resize: 'vertical' }}
                                value={s.promptTemplate}
                                onChange={(e) => updateDraftStep(idx, { promptTemplate: e.target.value })}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        disabled={wfDraftSteps.length >= 12}
                        onClick={addDraftStep}
                      >
                        <PlusIcon size={12} />
                        添加步骤 ({wfDraftSteps.length}/12)
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        loading={savingWf}
                        loadingLabel="保存中…"
                        onClick={() => void handleSaveCustomWorkflow()}
                      >
                        {editingWfId ? '保存修改' : '创建流水线'}
                      </Button>
                    </div>
                  </div>
                </Card>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
