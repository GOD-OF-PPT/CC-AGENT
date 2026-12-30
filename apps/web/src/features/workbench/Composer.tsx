import {
  PERMISSION_LEVELS,
  type ApprovalDecisionKind,
  type HarnessKind,
  type PermissionLevel,
  type ToolTodoItem,
  type WorktreeMode,
} from '@cc-agent/protocol';
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircleIcon,
  ArchiveIcon,
  ArrowUpIcon,
  AtSignIcon,
  BrainIcon,
  CheckIcon,
  ChevronRightIcon,
  ClockIcon,
  CloseIcon,
  CompressIcon,
  EditPenIcon,
  FileTextIcon,
  FolderIcon,
  GitBranchIcon,
  MicIcon,
  PaperclipIcon,
  MoreHorizontalIcon,
  PlanChecksIcon,
  QueueAddIcon,
  RefreshIcon,
  SignalBarsIcon,
  SlidersIcon,
  SlashBoxIcon,
  StopSquareIcon,
  TargetIcon,
  TerminalIcon,
  ZapIcon,
} from '../../components/ui/icons';
import { getEffortSignalLevel } from '../../components/ui/IconFirst';
import { Button, StudioSelect } from '../../components/ui/primitives';
import { hasActiveConfirmArm, useConfirmArm, useKeyedConfirmArm } from '../../components/ui/ConfirmArm';
import {
  CHILD_DISMISSIBLE_POPOVER_SELECTOR,
  isTopmostModalContainer,
  useModalFocus,
} from '../../lib/useModalFocus';
import { formatShortcutForOs } from '../../lib/shortcuts';
import { formatUiError } from '../../lib/uiError';
import { acceptanceDisposalCopy, isQuestionApproval } from '../approvals/ApprovalSheet';
import {
  LOCAL_PERMISSION_META,
  orderSupportedPermissionLevels,
} from '../../lib/localPermissions';
import { LocalPermissionPicker } from './composer/LocalPermissionPicker';
import {
  DockedQuestionTray,
  type DockedQuestionDescriptor,
} from './composer/DockedQuestionTray';
import type { StructuredQuestionAnswerPayload } from './timeline/StructuredCards';
import {
  ApiError,
  learningsApi,
  projectsApi,
  skillsApi,
  tasksApi,
  type ComposerChipItem,
  type FileSearchMatch,
  type GoalActionPayload,
  type GoalConfigInput,
  type HostItem,
  type ModelChannelItem,
  type QuotaStateItem,
  type QueueItemContent,
  type QueuePromotionIntent,
  type SteerIntent,
  type RoutingRecommendationItem,
  type SkillCatalogItem,
  type StoredHarnessCatalogItem,
  type TaskDetailResponse,
  type TaskItem,
  type ThreadQueueItem,
} from '../../lib/api';
import {
  buildPromptCandidates,
  clearSendMarker,
  isSendInFlightInTab,
  markSendInFlight,
  readSendMarker,
  unmarkSendInFlight,
  writeSendMarker,
} from './composer/sendReceipt';
import {
  buildGoalConfigFromDraft,
  DEFAULT_DRAFT_GOAL_STATE,
  GoalHudPanel,
  type DraftGoalState,
} from './composer/GoalHudPanel';
import {
  EFFORT_LABELS,
  resolveChannelModels,
  resolveHarnessModels,
} from '../../lib/modelCatalog';
import {
  acquireModelSheetBodyLock,
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  isFinePointerDevice,
  useBackDismiss,
  useIsMobileTouch,
  VISUAL_VIEWPORT_EVENT,
} from '../../lib/mobileTouch';
import { BaseBranchPicker } from './composer/BaseBranchPicker';
import {
  ContextUsageRing,
  formatTokensShort,
  type ContextUsageSummary,
} from './composer/ContextUsageRing';
import { loadQueueEditDraft, persistQueueEditDraft, queueItemMatches, type QueueEditDraft } from './composer/queueEditDraft';
import { willExceedIdbDraftLimit } from './composer/composerDraftStore';
import {
  detectTriggerAtCaret,
  extractFolderCandidates,
  parseLeadingShellCommand,
  replaceRange,
} from './composer/composerTriggers';
import {
  ModelPicker,
  type ParallelModelChoice,
} from './composer/ModelPicker';
import {
  getHistoryForThread,
  recordPromptHistory,
  stepHistoryIndex,
} from './composer/promptHistory';
import {
  getQueueSteerIntent,
  isNonSteerableSlashPrompt,
  isSystemQueueItem,
  QueueTray,
} from './composer/QueueTray';
import {
  clearAllThreadStashes,
  clearAllThreadStashesDetailed,
  deleteThreadStashById,
  listThreadStashes,
  popLatestThreadStashDetailed,
  pushThreadStash,
  pushThreadStashDetailed,
  swapThreadStashById,
  type ThreadStashEntry,
} from './composer/stashStore';
import { TextPreviewModal, type TextPreviewTarget } from './timeline/TextPreviewModal';

const PASTE_ATTACHMENT_BYTE_THRESHOLD_INTERNAL = 32 * 1024;
export const PASTE_ATTACHMENT_BYTE_THRESHOLD = PASTE_ATTACHMENT_BYTE_THRESHOLD_INTERNAL;
const EMPTY_MODEL_CHANNELS: ModelChannelItem[] = [];
const RUNNING_ENTER_MODE_KEY = 'cc_running_enter_v3';
const TEXT_ATTACHMENT_EXT_RE =
  /\.(?:txt|md|log|json|csv|ts|tsx|js|jsx|mjs|cjs|py|go|rs|yaml|yml|css|html|xml|sql|sh|zsh|bash|ps1|toml|ini|env|diff|patch)$/i;

export type RunningEnterMode = 'queue' | 'steer';

function loadRunningEnterMode(): RunningEnterMode {
  try {
    return localStorage.getItem(RUNNING_ENTER_MODE_KEY) === 'steer' ? 'steer' : 'queue';
  } catch {
    return 'queue';
  }
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: { resultIndex: number; results: ArrayLike<{ isFinal?: boolean; 0?: { transcript?: string } }> }) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

export interface ComposerAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  dataBase64: string;
  previewUrl?: string;
}

const EMPTY_EDIT_ATTACHMENTS: ComposerAttachment[] = [];

export interface ThreadStashPayload {
  prompt: string;
  chips: ComposerChipItem[];
  savedAt: number;
}

export interface RecoveryModelPickerOverride {
  harness: HarnessKind;
  channelId?: string | null;
  model: string;
  effort: string;
  anchorEl?: HTMLElement | null;
  bannerText?: string | null;
  onPicked: (
    nextHarness: HarnessKind,
    nextModel: string,
    nextEffort: string,
    nextChannelId?: string | null,
  ) => void | Promise<void>;
}

export interface ComposerHandle {
  focus: () => void;
  ingestPaste: (dataTransfer: DataTransfer | null) => void;
  ingestFiles: (files: File[]) => void;
  openModelPicker: (recoveryOverride?: RecoveryModelPickerOverride | null) => void;
  openGoalEditor: () => void;
  cycleEffort: () => void;
  cyclePermission: () => void;
}

const HARNESS_DISPLAY: Record<HarnessKind, string> = {
  codex: 'Codex',
  claude: 'Claude Code',
  droid: 'Factory Droid',
  antigravity: 'Antigravity',
  dsh: 'DeepSeek (dsh)',
  pty: 'Terminal',
};

const PERM_LABELS: Record<PermissionLevel, string> = {
  approve_writes: LOCAL_PERMISSION_META.approve_writes.label,
  auto_in_worktree: LOCAL_PERMISSION_META.auto_in_worktree.label,
  full_auto: LOCAL_PERMISSION_META.full_auto.label,
  read_only: LOCAL_PERMISSION_META.read_only.label,
};

interface WorkbenchSlashAction {
  trigger: string;
  name: string;
  description: string;
  argumentHint?: string;
  source: 'workbench';
  action: 'goal' | 'feedback' | 'compact' | 'clear' | 'fork' | 'model' | 'diff' | 'switch' | 'draft-clear';
  taskOnly?: boolean;
}

const WORKBENCH_SLASH_ACTIONS: ReadonlyArray<WorkbenchSlashAction> = [
  {
    trigger: '/goal',
    name: 'goal',
    description: '启动目标模式（Goal Mode 2.0）：输入目标即开始自治执行，未达验收标准 0 延迟续跑',
    argumentHint: '输入目标内容回车立即推进，或留空打开验收契约配置',
    source: 'workbench',
    action: 'goal',
  },
  {
    trigger: '/feedback',
    name: 'feedback',
    description: '直达 CC-AGENT 常驻问题反馈与自进化会话（输入问题直接派发修复并沉淀 /learn）',
    argumentHint: '描述使用中遇到的问题回车直达修复，或留空直接切换至常驻反馈会话',
    source: 'workbench',
    action: 'feedback',
  },
  {
    trigger: '/compact',
    name: 'compact',
    description: '压缩上下文并开启携带权威便携交接摘要的新会话',
    source: 'workbench',
    action: 'compact',
    taskOnly: true,
  },
  {
    trigger: '/clear',
    name: 'clear',
    description: '清空模型上下文并开启空白新会话（保留历史记录）',
    source: 'workbench',
    action: 'clear',
    taskOnly: true,
  },
  {
    trigger: '/fork',
    name: 'fork',
    description: '从当前节点分叉出独立 Worktree 新会话',
    source: 'workbench',
    action: 'fork',
    taskOnly: true,
  },
  {
    trigger: '/model',
    name: 'model',
    description: '打开并聚焦模型选择器',
    source: 'workbench',
    action: 'model',
  },
  {
    trigger: '/diff',
    name: 'diff',
    description: '打开右侧/全屏 Code Review Diff',
    source: 'workbench',
    action: 'diff',
  },
  {
    trigger: '/switch',
    name: 'switch',
    description: '打开同 worktree 执行器切换与模型面板',
    source: 'workbench',
    action: 'switch',
    taskOnly: true,
  },
  {
    trigger: '/draft-clear',
    name: 'draft-clear',
    description: '清空当前输入框文本、引用 Chips 与待发附件',
    source: 'workbench',
    action: 'draft-clear',
  },
];

type CombinedSlashEntry =
  | (SkillCatalogItem & { action?: undefined; taskOnly?: undefined })
  | WorkbenchSlashAction;

interface AtMentionItem {
  id: string;
  kind: 'agent' | 'file' | 'folder' | 'thread';
  label: string;
  value: string;
  sublabel?: string;
  snippet?: string;
}

export function getUtf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function shouldConvertPasteToAttachment(text: string): boolean {
  return getUtf8ByteLength(text) >= PASTE_ATTACHMENT_BYTE_THRESHOLD;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function decodeBase64Utf8(base64: string): string {
  try {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    return '';
  }
}

function isPreviewableTextAttachment(att: ComposerAttachment): boolean {
  if (att.previewUrl) return false;
  const mime = (att.mimeType || '').toLowerCase();
  if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml') {
    return true;
  }
  return TEXT_ATTACHMENT_EXT_RE.test(att.name || '');
}

export function textToAttachment(text: string): ComposerAttachment {
  const bytes = new TextEncoder().encode(text);
  const kb = (bytes.byteLength / 1024).toFixed(1);
  return {
    id: `paste-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: `pasted-text-${kb}KB.txt`,
    mimeType: 'text/plain',
    size: bytes.byteLength,
    dataBase64: bytesToBase64(bytes),
  };
}

export function saveThreadStash(
  threadKey: string,
  payload: { prompt: string; chips: ComposerChipItem[] },
): void {
  if (!threadKey) return;
  pushThreadStash(threadKey, payload);
}

export function loadThreadStash(threadKey: string): ThreadStashPayload | null {
  if (!threadKey) return null;
  const latest = listThreadStashes(threadKey)[0];
  if (!latest) return null;
  return {
    prompt: latest.prompt,
    chips: latest.chips,
    savedAt: latest.savedAt,
  };
}

export function clearThreadStash(threadKey: string): void {
  clearAllThreadStashes(threadKey);
}

export function resolveSubmitDispatchMode(params: {
  composerMode: 'task' | 'external' | 'new';
  isRunning: boolean;
  isModEnter: boolean;
  pendingCrossHarness: boolean;
  runningEnterMode?: RunningEnterMode;
}): 'auto' | 'queue' | 'steer' {
  if (params.composerMode !== 'task' || params.pendingCrossHarness || !params.isRunning) {
    return 'auto';
  }
  if (params.runningEnterMode === 'steer') {
    return params.isModEnter ? 'queue' : 'steer';
  }
  return params.isModEnter ? 'steer' : 'queue';
}

export function shouldBackgroundLaunchNewThread(params: {
  composerMode: 'task' | 'external' | 'new';
  isModEnter: boolean;
}): boolean {
  return params.composerMode === 'new' && params.isModEnter;
}

function formatShortBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function mimeToExtension(mimeType: string): string {
  const low = mimeType.toLowerCase();
  if (low.includes('jpeg') || low.includes('jpg')) return 'jpg';
  if (low.includes('webp')) return 'webp';
  if (low.includes('gif')) return 'gif';
  if (low.includes('svg')) return 'svg';
  if (low.includes('heic')) return 'heic';
  return 'png';
}

async function fileToAttachment(file: File): Promise<ComposerAttachment> {
  const buf = await file.arrayBuffer();
  const dataBase64 = bytesToBase64(new Uint8Array(buf));
  const mimeType = file.type || 'application/octet-stream';
  const isImg = mimeType.toLowerCase().startsWith('image/');
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: file.name || (isImg ? `pasted-${Date.now()}.${mimeToExtension(mimeType)}` : 'attachment'),
    mimeType,
    size: file.size,
    dataBase64,
    previewUrl: isImg ? `data:${mimeType};base64,${dataBase64}` : undefined,
  };
}

function skillSourceLabel(source: string): string {
  if (source === 'project_skill') return '项目';
  if (source === 'global_skill') return '全局';
  if (source === 'workbench') return '内置功能';
  return '内置指令';
}

function sanitizeSkillDescription(raw?: string | null): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || /^[>|][+-]?\d*$/.test(trimmed)) {
    return '点击插入该本地技能';
  }
  return trimmed.replace(/\s+/g, ' ');
}

function skillPriorityRank(source: string): number {
  if (source === 'workbench') return 0;
  if (source === 'project_skill') return 1;
  if (source === 'builtin') return 2;
  return 3;
}

export interface ComposerProps {
  composerMode: 'task' | 'external' | 'new';
  threadKey: string;
  activeTask: TaskItem | null;
  activeTaskPriorHarnesses: HarnessKind[];
  activeHost: HostItem | null;
  activeProjectId: string | null;
  modelCatalogs: StoredHarnessCatalogItem[];
  modelChannels?: ModelChannelItem[];
  quotas?: QuotaStateItem[];
  modelsRefreshing?: boolean;
  onRefreshModels?: (hostId?: string | null, harness?: HarnessKind) => Promise<void>;
  onProbeChannelModels?: (channelId: string) => Promise<void>;
  onOpenChannelSettings?: () => void;
  currentHarness: HarnessKind;
  currentChannelId?: string | null;
  currentModel: string;
  currentEffort: string;
  currentPerm: PermissionLevel;
  defaultSettingPerm?: PermissionLevel;
  defaultSettingSource?: 'settings' | 'project';
  userGlobalDefaultPerm?: PermissionLevel;
  onSaveGlobalDefaultPerm?: (nextPerm: PermissionLevel) => Promise<void>;
  onOpenPermissionSettings?: () => void;
  draftMode: WorktreeMode;
  draftBaseBranch?: string;
  onChangeDraftBaseBranch?: (branch: string) => void;
  parallelChoices?: ParallelModelChoice[];
  onChangeParallelChoices?: (next: ParallelModelChoice[]) => void;
  contextUsage?: ContextUsageSummary | null;
  planMode?: boolean;
  onTogglePlanMode?: () => void;
  draftGoal?: DraftGoalState;
  onChangeDraftGoal?: (next: DraftGoalState) => void;
  onGoalAction?: (payload: GoalActionPayload) => Promise<void>;
  sessionGoal?: string;
  watchdogEnabled?: boolean;
  onSaveGoal?: (goal: string, opts?: { enableWatchdog?: boolean }) => Promise<void> | void;
  onChangeDraftHarness: (
    next: HarnessKind,
    defaultModel: string,
    defaultEffort: string,
    channelId?: string | null,
  ) => void;
  onChangeModel: (nextModel: string, nextEffort?: string) => void;
  onChangeEffort: (nextEffort: string) => void;
  onChangePerm: (nextPerm: PermissionLevel) => void;
  onChangeDraftMode: (nextMode: WorktreeMode) => void;
  prompt: string;
  onChangePrompt: (next: string | ((prev: string) => string)) => void;
  chips: ComposerChipItem[];
  onChangeChips: (next: ComposerChipItem[] | ((prev: ComposerChipItem[]) => ComposerChipItem[])) => void;
  attachments: ComposerAttachment[];
  onChangeAttachments: (
    next: ComposerAttachment[] | ((prev: ComposerAttachment[]) => ComposerAttachment[]),
  ) => void;
  queueItems: ThreadQueueItem[];
  queueReady?: boolean;
  onRefreshQueue?: () => Promise<ThreadQueueItem[]>;
  onReconcileSendStatus?: (targetThreadKey?: string) => Promise<'confirmed' | 'not_found' | 'error'>;
  confirmedSendSignal?: { threadKey: string; seq: number } | null;
  onUpdateQueueItem?: (
    itemId: string,
    nextPrompt: string,
    nextChips?: ComposerChipItem[],
    expectedContent?: QueueItemContent,
  ) => Promise<void>;
  onReorderQueueIds?: (orderedIds: string[]) => Promise<void>;
  onReorderQueueItems?: (index: number, direction: 'up' | 'down') => Promise<void>;
  onMergeQueueItems?: () => Promise<void>;
  onClearQueueItems?: () => Promise<void>;
  onDeleteQueueItem: (itemId: string) => Promise<void>;
  onPromoteQueueItem: (itemId: string, intent: QueuePromotionIntent, expectedContent?: QueueItemContent) => Promise<void>;
  onCloseUnconfirmedQueueItem?: (itemId: string) => Promise<void>;
  onResumeQueue: () => Promise<void>;
  undoQueueCount?: number;
  onUndoQueueRemove?: () => Promise<void>;
  onResetContext?: (action: 'compact' | 'clear') => Promise<void>;
  onForkSession?: () => Promise<void>;
  pendingApprovals?: TaskDetailResponse['approvals'];
  activeTodos?: ToolTodoItem[];
  dockedQuestion?: DockedQuestionDescriptor | null;
  dockedQuestionFocusSignal?: number;
  onSubmitDockedQuestion?: (
    descriptor: DockedQuestionDescriptor,
    payload: StructuredQuestionAnswerPayload,
  ) => Promise<void>;
  onSkipDockedQuestion?: (descriptor: DockedQuestionDescriptor) => Promise<void>;
  onOpenFilePath?: (filePath: string, line?: number) => void;
  onDecideApproval?: (id: string, decision: ApprovalDecisionKind, note?: string) => Promise<void>;
  onJumpToBlock?: (blockId: string) => void;
  workspaceFiles: string[];
  recentTasks: TaskItem[];
  busy: boolean;
  canCreateNew: boolean;
  onSubmit: (opts: {
    dispatchMode: 'auto' | 'queue' | 'steer';
    steerIntent?: SteerIntent;
    backgroundLaunch?: boolean;
    promptOverride?: string;
    goalOverride?: GoalConfigInput;
    targetHarness?: HarnessKind;
    targetChannelId?: string | null;
    targetModel?: string;
    targetEffort?: string;
  }) => Promise<boolean | void>;
  onRunShellCommand?: (command: string) => void;
  onEditLastUserMessage?: () => void;
  onImmediateSwitchHarness: (
    targetHarness: HarnessKind,
    targetModel: string,
    targetEffort: string,
    targetChannelId?: string | null,
  ) => Promise<void>;
  onImmediateResumeHarness?: (
    targetHarness: HarnessKind,
    targetModel: string,
    targetEffort: string,
    targetChannelId?: string | null,
  ) => Promise<void>;
  onInterrupt: () => Promise<void>;
  onOpenDiff: () => void;
  onOpenPlanApproval?: () => void;
  onOpenUsageAnalytics?: () => void;
  onOpenResidentFeedback?: (feedbackPrompt?: string) => Promise<void> | void;
  onOpenSwitchStrip: () => void;
  onZoomImage: (src: string, alt?: string) => void;
  onError: (msg: string | null) => void;
  onNotice: (msg: string | null) => void;
  feedbackError?: string | null;
  feedbackNotice?: string | null;
  busyLabel?: string | null;
  onDismissFeedbackError?: () => void;
  topBannerSlot?: ReactNode;
}

export const Composer = forwardRef<ComposerHandle, ComposerProps>(function Composer(
  {
    composerMode,
    threadKey,
    activeTask,
    activeTaskPriorHarnesses,
    activeHost,
    activeProjectId,
    modelCatalogs,
    modelChannels = EMPTY_MODEL_CHANNELS,
    quotas = [],
    modelsRefreshing = false,
    onRefreshModels,
    onProbeChannelModels,
    onOpenChannelSettings,
    currentHarness,
    currentChannelId = null,
    currentModel,
    currentEffort,
    currentPerm,
    defaultSettingPerm = 'auto_in_worktree',
    defaultSettingSource = 'settings',
    userGlobalDefaultPerm = 'auto_in_worktree',
    onSaveGlobalDefaultPerm,
    onOpenPermissionSettings,
    draftMode,
    draftBaseBranch = '',
    onChangeDraftBaseBranch,
    parallelChoices = [],
    onChangeParallelChoices,
    contextUsage = null,
    planMode = false,
    onTogglePlanMode,
    draftGoal: draftGoalProp,
    onChangeDraftGoal,
    onGoalAction,
    sessionGoal: _sessionGoal = '',
    watchdogEnabled: _watchdogEnabled = false,
    onSaveGoal: _onSaveGoal,
    onChangeDraftHarness,
    onChangeModel,
    onChangeEffort,
    onChangePerm,
    onChangeDraftMode,
    prompt: originalPrompt,
    onChangePrompt: onChangeOriginalPrompt,
    chips: originalChips,
    onChangeChips: onChangeOriginalChips,
    attachments: originalAttachments,
    onChangeAttachments,
    queueItems,
    queueReady = true,
    onRefreshQueue,
    onReconcileSendStatus,
    confirmedSendSignal = null,
    onUpdateQueueItem,
    onReorderQueueIds,
    onReorderQueueItems,
    onMergeQueueItems,
    onClearQueueItems,
    onDeleteQueueItem,
    onPromoteQueueItem,
    onCloseUnconfirmedQueueItem,
    onResumeQueue,
    undoQueueCount = 0,
    onUndoQueueRemove,
    onResetContext,
    onForkSession,
    pendingApprovals = [],
    activeTodos = [],
    dockedQuestion = null,
    dockedQuestionFocusSignal = 0,
    onSubmitDockedQuestion,
    onSkipDockedQuestion,
    onOpenFilePath,
    onDecideApproval,
    onJumpToBlock,
    workspaceFiles,
    recentTasks,
    busy,
    canCreateNew,
    onSubmit,
    onRunShellCommand,
    onEditLastUserMessage,
    onImmediateSwitchHarness,
    onImmediateResumeHarness,
    onInterrupt,
    onOpenDiff,
    onOpenPlanApproval,
    onOpenUsageAnalytics,
    onOpenResidentFeedback,
    onOpenSwitchStrip,
    onZoomImage,
    onError,
    onNotice,
    feedbackError = null,
    feedbackNotice = null,
    busyLabel = null,
    onDismissFeedbackError,
    topBannerSlot,
  },
  ref,
) {
  const [queueDraft, setQueueDraft] = useState(() => loadQueueEditDraft(threadKey));
  const localQueueDraft = composerMode === 'task' && queueDraft?.threadKey === threadKey ? queueDraft : null;
  const activeQueueDraft = localQueueDraft?.suspended ? null : localQueueDraft;
  const editingQueueId = activeQueueDraft?.itemId ?? null;
  const prompt = activeQueueDraft?.prompt ?? originalPrompt;
  const chips = activeQueueDraft?.chips ?? originalChips;
  const attachments = activeQueueDraft ? EMPTY_EDIT_ATTACHMENTS : originalAttachments;
  const visibleThreadKeyRef = useRef(threadKey);
  visibleThreadKeyRef.current = threadKey;
  const editInFlightRef = useRef(new Set<string>());
  const [savingQueueThreads, setSavingQueueThreads] = useState<ReadonlySet<string>>(() => new Set());
  const savingQueueEdit = savingQueueThreads.has(threadKey);
  const [discardQueueEdit, setDiscardQueueEdit] = useState(false);
  const [browserOffline, setBrowserOffline] = useState(() => typeof navigator !== 'undefined' && navigator.onLine === false);
  const [queueReconnectRequired, setQueueReconnectRequired] = useState(browserOffline);
  const [queueChecking, setQueueChecking] = useState(false);
  const queueCheckLock = useRef(false);
  const [queueConflictThread, setQueueConflictThread] = useState<string | null>(null);
  const [partialQueueSends, setPartialQueueSends] = useState<Record<string, { itemId: string; saved: QueueItemContent }>>({});
  const [sendReceipt, setSendReceipt] = useState<Record<string, 'slow' | 'checking' | 'unknown' | 'checked' | 'rateLimited'>>({});
  const confirmedInFlightRef = useRef(new Set<string>());
  const reconcileSendStatusRef = useRef(onReconcileSendStatus);
  reconcileSendStatusRef.current = onReconcileSendStatus;
  const reconcileLockByThreadRef = useRef(new Set<string>());

  function setThreadSendReceiptForKey(
    targetKey: string,
    receipt?: 'slow' | 'checking' | 'unknown' | 'checked' | 'rateLimited',
  ) {
    if (!receipt || receipt === 'rateLimited' || receipt === 'checked') {
      clearSendMarker(targetKey);
    }
    setSendReceipt((previous) => {
      if (!receipt && !(targetKey in previous)) return previous;
      if (receipt && previous[targetKey] === receipt) return previous;
      const next = { ...previous };
      if (receipt) next[targetKey] = receipt;
      else delete next[targetKey];
      return next;
    });
  }

  async function reconcileSendReceipt(targetKey: string) {
    if (browserOffline || reconcileLockByThreadRef.current.has(targetKey)) return;
    const reconcileFn = reconcileSendStatusRef.current;
    if (!reconcileFn) {
      await checkQueue();
      return;
    }
    reconcileLockByThreadRef.current.add(targetKey);
    setQueueChecking(true);
    setThreadSendReceiptForKey(targetKey, 'checking');
    try {
      const outcome = await reconcileFn(targetKey);
      if (outcome === 'confirmed') {
        setThreadSendReceiptForKey(targetKey);
      } else if (outcome === 'not_found') {
        setThreadSendReceiptForKey(targetKey, 'checked');
      } else {
        setThreadSendReceiptForKey(targetKey, 'unknown');
      }
    } catch {
      setThreadSendReceiptForKey(targetKey, 'unknown');
    } finally {
      reconcileLockByThreadRef.current.delete(targetKey);
      setQueueChecking(false);
    }
  }

  useEffect(() => {
    if (!confirmedSendSignal) return;
    const { threadKey: confirmedKey } = confirmedSendSignal;
    if (isSendInFlightInTab(confirmedKey)) {
      confirmedInFlightRef.current.add(confirmedKey);
    }
    clearSendMarker(confirmedKey);
    setSendReceipt((previous) => {
      const cur = previous[confirmedKey];
      if (!cur || cur === 'rateLimited') return previous;
      const next = { ...previous };
      delete next[confirmedKey];
      return next;
    });
  }, [confirmedSendSignal]);

  useEffect(() => {
    if (isSendInFlightInTab(threadKey)) return;
    const marker = readSendMarker(threadKey);
    if (!marker) return;
    if (!browserOffline && reconcileSendStatusRef.current) {
      void reconcileSendReceipt(threadKey);
    } else {
      setSendReceipt((previous) => previous[threadKey] ? previous : { ...previous, [threadKey]: 'unknown' });
    }
  }, [threadKey, browserOffline]);

  const [rateLimitUntil, setRateLimitUntil] = useState<Record<string, number>>({});
  const [editWaitingThread, setEditWaitingThread] = useState<string | null>(null);
  const partialQueueSend = partialQueueSends[threadKey];
  const currentSendReceipt = sendReceipt[threadKey];
  const sendBlocked = browserOffline || (composerMode === 'task' && queueReconnectRequired) ||
    currentSendReceipt === 'checking' || currentSendReceipt === 'unknown' || currentSendReceipt === 'rateLimited';

  const queueDraftRef = useRef(activeQueueDraft);
  queueDraftRef.current = activeQueueDraft;

  function writeQueueDraft(next: QueueEditDraft | null) {
    persistQueueEditDraft(threadKey, next);
    if (visibleThreadKeyRef.current === threadKey) {
      queueDraftRef.current = next?.suspended ? null : next;
      setQueueDraft(next);
    }
  }

  const onChangePrompt: ComposerProps['onChangePrompt'] = (update) => {
    const current = queueDraftRef.current;
    if (!current) {
      onChangeOriginalPrompt(update);
      return;
    }
    writeQueueDraft({ ...current, prompt: typeof update === 'function' ? update(current.prompt) : update });
  };

  const onChangeChips: ComposerProps['onChangeChips'] = (update) => {
    const current = queueDraftRef.current;
    if (!current) {
      onChangeOriginalChips(update);
      return;
    }
    writeQueueDraft({ ...current, chips: typeof update === 'function' ? update(current.chips) : update });
  };

  const [compactLongText, setCompactLongText] = useState(false);
  const [isComposing, setIsComposing] = useState(false);
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef<number>(0);
  const [localSubmittingMode, setLocalSubmittingMode] = useState<'auto' | 'queue' | 'steer' | 'bg' | null>(null);
  const submitLockRef = useRef(false);
  const effectiveBusy = busy || localSubmittingMode !== null;
  const [approvalBusyId, setApprovalBusyId] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const dragDepthRef = useRef(0);
  const [popoverIdx, setPopoverIdx] = useState(0);
  const [caretPos, setCaretPos] = useState<number>(prompt.length);
  const [dismissedTriggerKey, setDismissedTriggerKey] = useState<string | null>(null);
  const [skills, setSkills] = useState<SkillCatalogItem[]>([]);
  const [skillsRefreshing, setSkillsRefreshing] = useState(false);
  const [routingRec, setRoutingRec] = useState<RoutingRecommendationItem | null>(null);
  const [routingRecDismissedKey, setRoutingRecDismissedKey] = useState<string>('');

  useEffect(() => {
    if (composerMode !== 'new' || !activeProjectId || typeof learningsApi?.getRoutingPriors !== 'function') {
      setRoutingRec(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void learningsApi
        .getRoutingPriors({
          hostId: activeHost?.id ?? null,
          prompt: prompt.trim().slice(0, 200) || null,
          currentHarness,
          currentModel,
        })
        .then((res) => {
          if (cancelled) return;
          const rec = res?.recommended ?? null;
          if (
            rec &&
            rec.sampleCount >= 2 &&
            rec.compositeScore >= 0.55 &&
            (rec.harness !== currentHarness || rec.model !== currentModel)
          ) {
            setRoutingRec(rec);
          } else {
            setRoutingRec(null);
          }
        })
        .catch(() => {
          if (!cancelled) setRoutingRec(null);
        });
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [composerMode, activeProjectId, activeHost?.id, prompt, currentHarness, currentModel]);

  const activeRoutingRec =
    routingRec &&
    `${routingRec.harness}:${routingRec.model}:${routingRec.taskDomain}` !== routingRecDismissedKey
      ? routingRec
      : null;
  const [remoteFileHits, setRemoteFileHits] = useState<FileSearchMatch[] | null>(null);
  const [searchingFiles, setSearchingFiles] = useState(false);
  const [stashes, setStashes] = useState<ThreadStashEntry[]>(() => listThreadStashes(threadKey));
  const [stashMenuOpen, setStashMenuOpen] = useState(false);
  const [preferredRunningEnterMode, setRunningEnterMode] = useState<RunningEnterMode>(loadRunningEnterMode);
  const [pendingContextConfirm, setPendingContextConfirm] = useState<'compact' | 'clear' | null>(null);
  const [isDictating, setIsDictating] = useState(false);
  const [interimVoiceText, setInterimVoiceText] = useState('');
  const userQueueItems = useMemo(
    () => queueItems.filter((it) => !isSystemQueueItem(it) && !it.id.startsWith('opt_q_') && it.status !== 'promotion_pending'),
    [queueItems],
  );
  const hasVisibleQueueTray = queueItems.some((it) => !isSystemQueueItem(it) || it.status === 'paused');
  const showDockedQueueTray =
    composerMode === 'task' && (hasVisibleQueueTray || undoQueueCount > 0);
  const editingQueueIndex = userQueueItems.findIndex((it) => it.id === editingQueueId);
  const currentQueueItem = userQueueItems[editingQueueIndex];
  const queueItemLeft = Boolean(activeQueueDraft && queueReady && !currentQueueItem &&
    !activeQueueDraft.pendingSave && !savingQueueEdit);
  const queueItemChanged = Boolean(activeQueueDraft && !activeQueueDraft.pendingSave && !savingQueueEdit &&
    (queueConflictThread === threadKey || (currentQueueItem && !queueItemMatches(currentQueueItem, activeQueueDraft.baseline))));
  const [planStripExpanded, setPlanStripExpanded] = useState(false);
  const [textPreview, setTextPreview] = useState<TextPreviewTarget | null>(null);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [recoveryPickerOverride, setRecoveryPickerOverride] =
    useState<RecoveryModelPickerOverride | null>(null);
  const [goalConfiguratorOpen, setGoalConfiguratorOpen] = useState(false);
  const [localDraftGoal, setLocalDraftGoal] = useState<DraftGoalState>(DEFAULT_DRAFT_GOAL_STATE);
  const effectiveDraftGoal = draftGoalProp ?? localDraftGoal;
  const setEffectiveDraftGoal = onChangeDraftGoal ?? setLocalDraftGoal;
  const activeTaskGoal = composerMode === 'task' ? (activeTask?.goal ?? null) : null;
  const isGoalModeHighlighted = Boolean(
    (activeTaskGoal && (activeTaskGoal.status === 'active' || activeTaskGoal.status === 'verifying')) ||
      effectiveDraftGoal.enabled,
  );
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [quickPickerMode, setQuickPickerMode] = useState<'slash' | 'skill' | null>(null);
  const [quickPickerQuery, setQuickPickerQuery] = useState('');
  const [approvalExpanded, setApprovalExpanded] = useState(false);
  const [shellModeBypassed, setShellModeBypassed] = useState(false);
  const lastEmptyEscAtRef = useRef<number>(0);
  const pendingCaretRef = useRef<{ text: string; caret: number; skipFocus?: boolean } | null>(null);
  const quickPickerSheetRef = useRef<HTMLDivElement | null>(null);
  const quickPickerBackdropRef = useRef<HTMLDivElement | null>(null);
  const mobilePermTileRef = useRef<HTMLDivElement | null>(null);
  const promptRef = useRef(prompt);
  promptRef.current = prompt;
  const caretPosRef = useRef(caretPos);
  caretPosRef.current = caretPos;
  const [barWidth, setBarWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? Math.max(280, Math.min(724, window.innerWidth - 28)) : 724,
  );
  const isMobileTouch = useIsMobileTouch(860);
  const interruptConfirm = useConfirmArm(3500);
  const interruptSendConfirm = useConfirmArm(3500);
  const interruptHeadIdRef = useRef<string | null>(null);
  const clearDraftConfirm = useConfirmArm(3500);
  const clearStashConfirm = useConfirmArm(3500);
  const [overflowDesktopPos, setOverflowDesktopPos] = useState<{
    left: number;
    bottom: number;
    maxHeight: number;
  } | null>(null);
  const [stashDesktopPos, setStashDesktopPos] = useState<{
    left: number;
    bottom: number;
    maxHeight: number;
  } | null>(null);

  const speechRecRef = useRef<SpeechRecognitionLike | null>(null);
  const composerRootRef = useRef<HTMLDivElement | null>(null);
  const stashWrapRef = useRef<HTMLDivElement | null>(null);
  const stashTriggerRef = useRef<HTMLButtonElement | null>(null);
  const stashPopoverRef = useRef<HTMLDivElement | null>(null);
  const stashBackdropRef = useRef<HTMLDivElement | null>(null);
  const overflowTriggerRef = useRef<HTMLButtonElement | null>(null);
  const overflowPopoverRef = useRef<HTMLDivElement | null>(null);
  const overflowBackdropRef = useRef<HTMLDivElement | null>(null);
  const quickSlashTriggerRef = useRef<HTMLButtonElement | null>(null);
  const completionPopoverRef = useRef<HTMLDivElement | null>(null);
  const contextConfirmTimerRef = useRef<number | null>(null);

  // Prompt history recall state
  const [historyIdx, setHistoryIdx] = useState<number | null>(null);
  const preRecallDraftRef = useRef<{ prompt: string; chips: ComposerChipItem[] }>({
    prompt: '',
    chips: [],
  });

  // Mod+Shift+V 1s force-inline paste bypass window
  const forceInlinePasteUntilRef = useRef<number>(0);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const chipsRef = useRef(chips);
  chipsRef.current = chips;
  const userStoppedVoiceRef = useRef(false);
  const [interrupting, setInterrupting] = useState(false);
  const [crossSwitchBusy, setCrossSwitchBusy] = useState<'resume' | 'standby' | null>(null);
  const [skillsError, setSkillsError] = useState<string | null>(null);
  const [fileSearchError, setFileSearchError] = useState<string | null>(null);
  const [quickPickerFeedback, setQuickPickerFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [brokenAttThumbIds, setBrokenAttThumbIds] = useState<Record<string, boolean>>({});
  const stashDeleteConfirm = useKeyedConfirmArm(3500);
  const draftClearConfirm = useConfirmArm(4000);
  const [unmatchedEnterWarnKey, setUnmatchedEnterWarnKey] = useState<string | null>(null);

  // Mid-thread cross-harness / cross-channel switch preview state (both task & external sessions)
  const [pendingHarness, setPendingHarness] = useState<HarnessKind | null>(null);
  const [pendingChannelId, setPendingChannelId] = useState<string | null | undefined>(undefined);
  const [pendingModel, setPendingModel] = useState('');
  const [pendingEffort, setPendingEffort] = useState('');

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composerBarRef = useRef<HTMLDivElement | null>(null);
  const overflowWrapRef = useRef<HTMLDivElement | null>(null);

  const isRunning = composerMode === 'task' && activeTask?.status === 'running';
  const isWaitingApproval = composerMode === 'task' && activeTask?.status === 'waiting_approval';
  const isPlanReview = composerMode === 'task' && activeTask?.status === 'plan_review';
  const isHostOffline = Boolean(activeHost && !activeHost.online);
  const pendingCrossHarness = Boolean(
    pendingHarness &&
      ((composerMode === 'task' &&
        activeTask &&
        (pendingHarness !== activeTask.harness ||
          (pendingChannelId ?? null) !== (activeTask.channelId ?? null))) ||
        (composerMode === 'external' &&
          (pendingHarness !== currentHarness || Boolean(pendingChannelId)))),
  );
  const effectiveHarness: HarnessKind =
    pendingCrossHarness && pendingHarness ? pendingHarness : currentHarness;
  const effectiveChannelId: string | null = pendingCrossHarness
    ? (pendingChannelId ?? null)
    : (currentChannelId ?? null);
  const effectiveModel = pendingCrossHarness ? pendingModel : currentModel;
  const effectiveEffort = pendingCrossHarness ? pendingEffort : currentEffort;
  const runningSteerIntent = getQueueSteerIntent(activeHost, effectiveHarness);
  const supportsNativeSteer = runningSteerIntent === 'native_only';
  const runningEnterMode: RunningEnterMode = runningSteerIntent ? preferredRunningEnterMode : 'queue';
  const queueOnlyHint = isHostOffline
    ? '宿主机离线，可先加入队列。'
    : '当前宿主机或执行器暂不支持插队，可先加入队列。';
  const steerVerb = supportsNativeSteer ? '插队' : '中断发送';

  useEffect(() => {
    setQueueDraft(loadQueueEditDraft(threadKey));
    pendingCaretRef.current = null;
    setDiscardQueueEdit(false);
  }, [threadKey]);

  const refreshQueueRef = useRef(onRefreshQueue);
  refreshQueueRef.current = onRefreshQueue;
  useEffect(() => {
    let reconnectGeneration = 0;
    const onOffline = () => {
      reconnectGeneration += 1;
      setBrowserOffline(true);
      setQueueReconnectRequired(true);
    };
    const onOnline = () => {
      setBrowserOffline(false);
      const generation = ++reconnectGeneration;
      const refresh = refreshQueueRef.current;
      if (!refresh) {
        setQueueReconnectRequired(false);
        return;
      }
      void refresh().then(() => {
        if (generation === reconnectGeneration) setQueueReconnectRequired(false);
      }).catch(() => {});
    };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    return () => {
      reconnectGeneration += 1;
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
    };
  }, []);

  // Reset view-local state when a session or executor changes.
  useEffect(() => {
    setPendingHarness(null);
    setPendingChannelId(undefined);
    setPendingModel('');
    setPendingEffort('');
    setStashes(listThreadStashes(threadKey));
    setStashMenuOpen(false);
    setPendingContextConfirm(null);
    if (contextConfirmTimerRef.current !== null) {
      window.clearTimeout(contextConfirmTimerRef.current);
      contextConfirmTimerRef.current = null;
    }
    setCompactLongText(false);
    setHistoryIdx(null);
    setDismissedTriggerKey(null);
    setModelPickerOpen(false);
    setRecoveryPickerOverride(null);
    setOverflowOpen(false);
    setQuickPickerMode(null);
    setQuickPickerQuery('');
    setQuickPickerFeedback(null);
    setShellModeBypassed(false);
    isComposingRef.current = false;
    setIsComposing(false);
    lastEmptyEscAtRef.current = 0;
    dragDepthRef.current = 0;
    setDragOver(false);
    interruptConfirm.disarm();
    interruptSendConfirm.disarm();
    interruptHeadIdRef.current = null;
    clearDraftConfirm.disarm();
    clearStashConfirm.disarm();
    stashDeleteConfirm.disarm();
    draftClearConfirm.disarm();
    if (speechRecRef.current) {
      try {
        speechRecRef.current.stop();
      } catch {
        // ignore
      }
      speechRecRef.current = null;
      setIsDictating(false);
      setInterimVoiceText('');
    }
  }, [threadKey, activeTask?.id, activeTask?.harness, activeTask?.channelId, currentHarness]);

  useEffect(() => {
    if (!prompt.startsWith('!') && !prompt.startsWith('！')) {
      setShellModeBypassed(false);
    }
  }, [prompt]);

  function beginEditQueueItem(item: ThreadQueueItem) {
    if (localQueueDraft || savingQueueEdit || isComposingRef.current || item.taskId !== activeTask?.id || !onUpdateQueueItem) return;
    const editor = textareaRef.current;
    if (editor && editor.value !== originalPrompt) onChangeOriginalPrompt(editor.value);
    const nextChips = item.chips ?? [];
    const draft: QueueEditDraft = {
      threadKey,
      itemId: item.id,
      position: userQueueItems.findIndex((entry) => entry.id === item.id) + 1,
      attachmentCount: item.attachmentCount ?? 0,
      baseline: { prompt: item.prompt, chips: nextChips },
      prompt: item.prompt,
      chips: nextChips,
      originalSelection: {
        start: editor?.selectionStart ?? originalPrompt.length,
        end: editor?.selectionEnd ?? originalPrompt.length,
        direction: editor?.selectionDirection ?? 'none',
      },
    };
    closeOverflowMenu(false);
    closeQuickPicker(false);
    closeStashMenu(false);
    if (isDictating) stopVoiceDictation();
    setModelPickerOpen(false);
    setHistoryIdx(null);
    setCaretPos(item.prompt.length);
    writeQueueDraft(draft);
    setQueueConflictThread(null);
    onError(null);
    window.requestAnimationFrame(() => {
      if (visibleThreadKeyRef.current !== threadKey || queueDraftRef.current?.itemId !== item.id) return;
      const el = textareaRef.current;
      el?.focus();
      el?.setSelectionRange(item.prompt.length, item.prompt.length);
    });
  }

  function restoreOriginalDraft(draft: QueueEditDraft, keepEdit = false) {
    writeQueueDraft(keepEdit ? { ...draft, suspended: true } : null);
    if (visibleThreadKeyRef.current !== draft.threadKey) return;
    setDiscardQueueEdit(false);
    setQueueConflictThread((current) => current === draft.threadKey ? null : current);
    setDismissedTriggerKey(null);
    const { start, end, direction } = draft.originalSelection;
    setCaretPos(start);
    window.requestAnimationFrame(() => {
      if (visibleThreadKeyRef.current !== draft.threadKey || (queueDraftRef.current && !queueDraftRef.current.suspended)) return;
      const el = textareaRef.current;
      el?.focus();
      el?.setSelectionRange(start, end, direction);
    });
  }

  function cancelEditQueueItem() {
    if (!activeQueueDraft || savingQueueEdit) return;
    const { baseline } = activeQueueDraft;
    if (prompt !== baseline.prompt || JSON.stringify(chips) !== JSON.stringify(baseline.chips)) {
      setDiscardQueueEdit(true);
      return;
    }
    restoreOriginalDraft(activeQueueDraft);
  }

  function stashQueueEdit() {
    if (!activeQueueDraft) return;
    const saved = pushThreadStashDetailed(threadKey, { prompt, chips });
    if (!saved.saved) {
      onError('暂存失败，修改仍在输入框中');
      return;
    }
    setStashes(saved.items);
    restoreOriginalDraft(activeQueueDraft);
    onNotice('修改已单独暂存，原草稿已恢复');
  }

  const savedPromotionPending = partialQueueSend && queueItems.some(
    (item) => item.id === partialQueueSend.itemId && item.status === 'promotion_pending',
  );
  const canSteerQueueEdit = isRunning && supportsNativeSteer && !isWaitingApproval && !isHostOffline && !busy;
  const canSteerCurrentQueueRef = useRef(canSteerQueueEdit);
  canSteerCurrentQueueRef.current = canSteerQueueEdit;

  function setThreadSendReceipt(receipt?: 'slow' | 'checking' | 'unknown' | 'checked' | 'rateLimited') {
    setThreadSendReceiptForKey(threadKey, receipt);
  }

  function deferForRateLimit(delay: number) {
    const targetKey = threadKey;
    setRateLimitUntil((previous) => ({ ...previous, [targetKey]: Date.now() + delay }));
    setThreadSendReceiptForKey(targetKey, 'rateLimited');
    window.setTimeout(() => setThreadSendReceiptForKey(targetKey), Math.min(delay, 2147483647));
  }

  function setPartialQueueSend(next?: { itemId: string; saved: QueueItemContent }) {
    setPartialQueueSends((previous) => {
      const updated = { ...previous };
      if (next) updated[threadKey] = next;
      else delete updated[threadKey];
      return updated;
    });
  }

  async function checkQueue() {
    if (browserOffline || queueCheckLock.current || !onRefreshQueue) return;
    queueCheckLock.current = true;
    setQueueChecking(true);
    try {
      const latest = await onRefreshQueue();
      if (visibleThreadKeyRef.current !== threadKey) return;
      setQueueReconnectRequired(false);
      if (currentSendReceipt === 'unknown') setThreadSendReceipt('checked');
      const draft = queueDraftRef.current;
      if (draft?.pendingSave && !editInFlightRef.current.has(threadKey)) {
        const current = latest.find((item) => item.id === draft.itemId);
        if (current && queueItemMatches(current, draft.pendingSave)) {
          const editorText = textareaRef.current?.value ?? draft.prompt;
          const editorContent = { prompt: editorText, chips: draft.chips };
          if (queueItemMatches(editorContent, draft.pendingEditorSnapshot ?? draft.pendingSave)) {
            restoreOriginalDraft(draft);
            onNotice('队列当前已保留这份修改，原草稿已恢复');
          } else {
            writeQueueDraft({
              ...draft,
              prompt: editorText,
              baseline: { prompt: current.prompt, chips: current.chips ?? [] },
              pendingSave: undefined,
              pendingEditorSnapshot: undefined,
            });
            onNotice('已核对上次保存，本次新修改仍在输入框中');
          }
        } else {
          writeQueueDraft({
            ...draft,
            prompt: textareaRef.current?.value ?? draft.prompt,
            pendingSave: undefined,
            pendingEditorSnapshot: undefined,
          });
        }
      }
    } catch (err) {
      if (visibleThreadKeyRef.current === threadKey) onError(formatUiError(err, '队列状态暂时无法核对'));
    } finally {
      queueCheckLock.current = false;
      setQueueChecking(false);
    }
  }

  async function retrySavedPromotion() {
    if (!partialQueueSend || !canSteerQueueEdit || sendBlocked || queueCheckLock.current || !onRefreshQueue) return;
    queueCheckLock.current = true;
    setQueueChecking(true);
    try {
      const current = (await onRefreshQueue()).find((item) => item.id === partialQueueSend.itemId);
      if (visibleThreadKeyRef.current !== threadKey || !canSteerCurrentQueueRef.current) return;
      if (current?.status === 'promotion_pending') {
        onNotice('宿主机接收状态待核对，请先查看时间线');
        return;
      }
      if (!current || !queueItemMatches(current, partialQueueSend.saved)) {
        setPartialQueueSend();
        onNotice('排队消息已变化，已保存的修改无需再提交。请查看当前队列。');
        return;
      }
      await onPromoteQueueItem(current.id, 'native_only', partialQueueSend.saved);
      setPartialQueueSend();
    } catch (err) {
      if (visibleThreadKeyRef.current === threadKey) onError(formatUiError(err, '插队暂未确认'));
    } finally {
      queueCheckLock.current = false;
      setQueueChecking(false);
    }
  }

  async function commitEditQueueItem(andSteer = false) {
    const draft = queueDraftRef.current;
    if (!draft || draft.pendingSave || !onUpdateQueueItem || !queueReady || queueItemLeft || queueItemChanged ||
        browserOffline || queueReconnectRequired || editInFlightRef.current.has(threadKey) || isComposingRef.current) return;
    if ((rateLimitUntil[threadKey] ?? 0) > Date.now()) return;
    const editorText = textareaRef.current?.value ?? draft.prompt;
    const trimmed = editorText.trim();
    if (!trimmed && draft.chips.length === 0) return;
    if (trimmed.length > 200_000 || draft.chips.length > 24) {
      onError('排队消息最多 200,000 字符和 24 条引用');
      return;
    }
    const content = { prompt: trimmed || '请结合以上引用上下文处理', chips: draft.chips };
    const promoteAfterSave = andSteer && canSteerQueueEdit && !isNonSteerableSlashPrompt(trimmed);
    const pending = {
      ...draft,
      prompt: editorText,
      pendingSave: content,
      pendingEditorSnapshot: { prompt: editorText, chips: draft.chips },
    };
    editInFlightRef.current.add(threadKey);
    setSavingQueueThreads(new Set(editInFlightRef.current));
    writeQueueDraft(pending);
    setDiscardQueueEdit(false);
    onError(null);
    const waitTimer = window.setTimeout(() => setEditWaitingThread(threadKey), 5000);
    try {
      await onUpdateQueueItem(draft.itemId, content.prompt, content.chips, draft.baseline);
    } catch (err) {
      const status = err instanceof ApiError ? err.status : undefined;
      if (status === 409 && visibleThreadKeyRef.current === threadKey) setQueueConflictThread(threadKey);
      if (status !== undefined && [0, 408, 502, 503, 504].includes(status) && onRefreshQueue) {
        if (visibleThreadKeyRef.current === threadKey) onNotice('保存回执待确认，请先查询队列');
      } else {
        writeQueueDraft(draft);
        if (err instanceof ApiError && status === 429 && err.retryAfterMs) {
          deferForRateLimit(err.retryAfterMs);
        } else if (visibleThreadKeyRef.current === threadKey && status !== 409) {
          onError(formatUiError(err, '保存排队修改失败'));
        }
      }
      return;
    } finally {
      window.clearTimeout(waitTimer);
      setEditWaitingThread((current) => current === threadKey ? null : current);
      editInFlightRef.current.delete(threadKey);
      setSavingQueueThreads(new Set(editInFlightRef.current));
    }

    restoreOriginalDraft(draft);
    if (!promoteAfterSave) {
      if (visibleThreadKeyRef.current === threadKey) onNotice('修改已保存，原草稿已恢复');
      return;
    }
    if (visibleThreadKeyRef.current !== threadKey || !canSteerCurrentQueueRef.current) {
      setPartialQueueSend({ itemId: draft.itemId, saved: content });
      return;
    }
    try {
      await onPromoteQueueItem(draft.itemId, 'native_only', content);
    } catch {
      setPartialQueueSend({ itemId: draft.itemId, saved: content });
    }
  }

  // Single consolidated auto-grow textarea effect reading computed CSS minHeight/maxHeight & reacting to width changes
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (compactLongText) {
      el.style.height = '38px';
      return;
    }
    el.style.height = 'auto';
    const cs = typeof window !== 'undefined' ? window.getComputedStyle(el) : null;
    const cssMin = cs ? Number.parseFloat(cs.minHeight) : NaN;
    const cssMax = cs ? Number.parseFloat(cs.maxHeight) : NaN;
    const minH = Number.isFinite(cssMin) && cssMin > 0 ? cssMin : 38;
    const maxH = Number.isFinite(cssMax) && cssMax > 0 ? cssMax : 200;
    const nextH = Math.min(maxH, Math.max(minH, el.scrollHeight));
    el.style.height = `${nextH}px`;
  }, [prompt, compactLongText, barWidth]);

  // Publish live composer height as --composer-h so Toast, offline banner & mobile Dharma pill never overlap it
  useEffect(() => {
    const el = composerRootRef.current;
    if (!el || typeof document === 'undefined') return;
    const sync = () => {
      const h = Math.ceil(el.getBoundingClientRect().height);
      if (h > 0) document.documentElement.style.setProperty('--composer-h', `${h}px`);
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Reset global drag overlay if drag exits browser window abruptly
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const resetDrag = () => {
      dragDepthRef.current = 0;
      setDragOver(false);
    };
    window.addEventListener('dragend', resetDrag);
    window.addEventListener('drop', resetDrag);
    return () => {
      window.removeEventListener('dragend', resetDrag);
      window.removeEventListener('drop', resetDrag);
    };
  }, []);

  // Cleanup speech recognition & confirm timers on unmount
  useEffect(() => {
    return () => {
      try {
        speechRecRef.current?.stop();
      } catch {
        // ignore
      }
      speechRecRef.current = null;
      if (contextConfirmTimerRef.current !== null) {
        window.clearTimeout(contextConfirmTimerRef.current);
      }
    };
  }, []);

  const stashUseSheet = isMobileTouch;
  const quickPickerOpen = Boolean(quickPickerMode);

  function closeStashMenu(restoreFocus = false, opts?: { skipStashTrigger?: boolean }) {
    clearStashConfirm.disarm();
    stashDeleteConfirm.disarm();
    setStashMenuOpen(false);
    if (restoreFocus) {
      const target =
        !opts?.skipStashTrigger && stashTriggerRef.current?.isConnected
          ? stashTriggerRef.current
          : overflowTriggerRef.current?.isConnected
            ? overflowTriggerRef.current
            : textareaRef.current;
      target?.focus();
    }
  }

  function closeOverflowMenu(restoreFocus = false) {
    setOverflowOpen(false);
    if (restoreFocus && overflowTriggerRef.current?.isConnected) {
      overflowTriggerRef.current.focus();
    }
  }

  function closeQuickPicker(restoreFocus = false) {
    setQuickPickerFeedback(null);
    setQuickPickerMode(null);
    if (restoreFocus) {
      const target = quickSlashTriggerRef.current?.isConnected
        ? quickSlashTriggerRef.current
        : overflowTriggerRef.current?.isConnected
          ? overflowTriggerRef.current
          : textareaRef.current;
      target?.focus();
    }
  }

  useEffect(() => {
    setQuickPickerFeedback(null);
  }, [quickPickerOpen]);

  useModalFocus({
    open: overflowOpen && isMobileTouch,
    containerRef: overflowPopoverRef,
    trapTab: true,
    handleEscape: false,
    restoreFocus: false,
  });

  useModalFocus({
    open: stashMenuOpen && stashes.length > 0 && stashUseSheet,
    containerRef: stashPopoverRef,
    trapTab: true,
    handleEscape: false,
    restoreFocus: false,
  });

  useModalFocus({
    open: quickPickerOpen,
    containerRef: quickPickerSheetRef,
    trapTab: true,
    handleEscape: false,
    restoreFocus: false,
  });

  useBackDismiss(stashMenuOpen && stashUseSheet, () => closeStashMenu(false), 'stash-sheet');

  // Compute viewport-clamped fixed desktop coordinates for '+' tools menu popover
  useLayoutEffect(() => {
    if (!overflowOpen || isMobileTouch || !overflowTriggerRef.current || typeof window === 'undefined') {
      setOverflowDesktopPos(null);
      return;
    }
    const update = () => {
      const el = overflowTriggerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        setOverflowDesktopPos((prev) => (prev === null ? prev : null));
        return;
      }
      const vv = window.visualViewport;
      const vw = vv ? Math.round(vv.width) : window.innerWidth || 1280;
      const vh = vv ? Math.round(vv.height) : window.innerHeight || 800;
      const offsetTop = vv ? Math.round(vv.offsetTop) : 0;
      const margin = 10;
      const popoverW = Math.min(296, Math.max(220, vw - margin * 2));
      const left = Math.max(margin, Math.min(rect.left, vw - popoverW - margin));
      const layoutH = window.innerHeight || vh;
      const rawBottom = layoutH - rect.top + 8;
      const bottom = Math.max(margin, Math.min(rawBottom, layoutH - margin - 120));
      const availableAbove = Math.max(120, rect.top - (offsetTop + margin) - 8);
      const maxHeight = Math.max(140, Math.min(vh - margin * 2, Math.floor(availableAbove)));
      setOverflowDesktopPos((prev) =>
        prev && prev.left === left && prev.bottom === bottom && prev.maxHeight === maxHeight
          ? prev
          : { left, bottom, maxHeight },
      );
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener(VISUAL_VIEWPORT_EVENT, update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener(VISUAL_VIEWPORT_EVENT, update);
      window.removeEventListener('scroll', update, true);
    };
  }, [overflowOpen, isMobileTouch]);

  // Compute viewport-clamped fixed desktop coordinates for multi-slot stash popover
  useLayoutEffect(() => {
    if (
      !stashMenuOpen ||
      stashes.length === 0 ||
      stashUseSheet ||
      typeof window === 'undefined'
    ) {
      setStashDesktopPos(null);
      return;
    }
    const update = () => {
      const el = stashTriggerRef.current ?? stashWrapRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        setStashDesktopPos((prev) => (prev === null ? prev : null));
        return;
      }
      const vv = window.visualViewport;
      const vw = vv ? Math.round(vv.width) : window.innerWidth || 1280;
      const vh = vv ? Math.round(vv.height) : window.innerHeight || 800;
      const offsetTop = vv ? Math.round(vv.offsetTop) : 0;
      const margin = 10;
      const popoverW = Math.min(320, Math.max(220, vw - margin * 2));
      const left = Math.max(margin, Math.min(rect.left, vw - popoverW - margin));
      const layoutH = window.innerHeight || vh;
      const rawBottom = layoutH - rect.top + 8;
      const bottom = Math.max(margin, Math.min(rawBottom, layoutH - margin - 120));
      const availableAbove = Math.max(120, rect.top - (offsetTop + margin) - 8);
      const maxHeight = Math.max(140, Math.min(vh - margin * 2, Math.floor(availableAbove)));
      setStashDesktopPos((prev) =>
        prev && prev.left === left && prev.bottom === bottom && prev.maxHeight === maxHeight
          ? prev
          : { left, bottom, maxHeight },
      );
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener(VISUAL_VIEWPORT_EVENT, update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener(VISUAL_VIEWPORT_EVENT, update);
      window.removeEventListener('scroll', update, true);
    };
  }, [stashMenuOpen, stashes.length, stashUseSheet]);

  // Close multi-slot stash popover/sheet on outside pointerdown or capture Escape (iOS Safari compatible)
  useEffect(() => {
    if (!stashMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (stashPopoverRef.current && target && stashPopoverRef.current.contains(target)) {
        return;
      }
      if (stashWrapRef.current && target && stashWrapRef.current.contains(target)) {
        return;
      }
      closeStashMenu(false);
    };
    const onKeyCapture = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (e.defaultPrevented || hasActiveConfirmArm()) return;
        const anchor = stashUseSheet
          ? stashPopoverRef.current
          : (stashWrapRef.current ?? stashPopoverRef.current);
        if (anchor && !isTopmostModalContainer(anchor)) return;
        e.preventDefault();
        e.stopPropagation();
        closeStashMenu(true);
      }
    };
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKeyCapture, true);
    const detachTouch = stashPopoverRef.current
      ? attachTouchScrollGuard(stashPopoverRef.current, {
          verticalScrollSelectors: ['.v3-stash-popover-list'],
        })
      : undefined;
    const detachBackdrop = stashBackdropRef.current
      ? attachBackdropTouchLock(stashBackdropRef.current)
      : undefined;
    const releaseSheetLock = stashUseSheet ? acquireModelSheetBodyLock() : undefined;
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKeyCapture, true);
      detachTouch?.();
      detachBackdrop?.();
      releaseSheetLock?.();
    };
  }, [stashMenuOpen, stashUseSheet]);

  // Observe Composer bottom bar width for responsive progressive disclosure
  useEffect(() => {
    const el = composerBarRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const w = el.getBoundingClientRect().width;
      if (w > 0) setBarWidth(w);
    };
    measure();
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 0) {
          setBarWidth(entry.contentRect.width);
        }
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useBackDismiss(overflowOpen && isMobileTouch, () => closeOverflowMenu(false), 'composer-deck-sheet');

  // Close narrow overflow popover/sheet on outside pointerdown or capture Escape (iOS Safari compatible)
  useEffect(() => {
    if (!overflowOpen) return;
    if (isMobileTouch && typeof document !== 'undefined') {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    }
    const releaseSheetLock = isMobileTouch ? acquireModelSheetBodyLock() : undefined;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (overflowPopoverRef.current && target && overflowPopoverRef.current.contains(target)) {
        return;
      }
      if (overflowWrapRef.current && target && overflowWrapRef.current.contains(target)) {
        return;
      }
      // Keep overflow open if user is interacting with a portaled child popover/sheet or StudioSelect menu
      if (
        target?.closest(
          '.v3-branch-popover, .v3-model-popover.is-mobile-sheet, .v3-stash-popover.is-mobile-sheet, .v3-model-sheet-backdrop.is-child-sheet, .v5-composer-deck-sheet, .cc-studio-select-menu, .v3-ctx-ring-popover, .cc-local-perm-popover, .v3-tps-popover, .v4-quota-info-popover',
        ) ||
        (target && target !== overflowBackdropRef.current && target.closest('.v3-model-sheet-backdrop'))
      ) {
        return;
      }
      closeOverflowMenu(false);
    };
    const onKeyCapture = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        const anchor = isMobileTouch
          ? overflowPopoverRef.current
          : (overflowWrapRef.current ?? overflowPopoverRef.current);
        if (
          e.defaultPrevented ||
          hasActiveConfirmArm() ||
          (anchor && !isTopmostModalContainer(anchor)) ||
          document.querySelector(
            `${CHILD_DISMISSIBLE_POPOVER_SELECTOR}, .v3-model-popover.is-mobile-sheet, .v3-stash-popover.is-mobile-sheet`,
          )
        ) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        closeOverflowMenu(true);
      }
    };
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKeyCapture, true);
    const detachBackdrop =
      isMobileTouch && overflowBackdropRef.current
        ? attachBackdropTouchLock(overflowBackdropRef.current)
        : undefined;
    const detachTouch = overflowPopoverRef.current
      ? attachTouchScrollGuard(overflowPopoverRef.current, {
          verticalScrollSelectors: ['.v3-stash-popover-list', '.v3-branch-list'],
          allowSelfVerticalScroll: true,
        })
      : undefined;
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKeyCapture, true);
      detachBackdrop?.();
      detachTouch?.();
      releaseSheetLock?.();
    };
  }, [overflowOpen, isMobileTouch]);

  useBackDismiss(Boolean(quickPickerMode) && isMobileTouch, () => closeQuickPicker(false), 'composer-quick-picker');

  useEffect(() => {
    if (!quickPickerMode) return;
    const releaseSheetLock = acquireModelSheetBodyLock();
    const onKeyCapture = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (
          e.defaultPrevented ||
          hasActiveConfirmArm() ||
          (quickPickerSheetRef.current && !isTopmostModalContainer(quickPickerSheetRef.current))
        ) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        closeQuickPicker(true);
      }
    };
    window.addEventListener('keydown', onKeyCapture, true);
    const detachBackdrop = quickPickerBackdropRef.current
      ? attachBackdropTouchLock(quickPickerBackdropRef.current)
      : undefined;
    const detachTouch = quickPickerSheetRef.current
      ? attachTouchScrollGuard(quickPickerSheetRef.current, {
          verticalScrollSelectors: ['.cc-quick-picker-list'],
          allowSelfVerticalScroll: true,
        })
      : undefined;
    return () => {
      window.removeEventListener('keydown', onKeyCapture, true);
      detachBackdrop?.();
      detachTouch?.();
      releaseSheetLock();
    };
  }, [quickPickerMode]);

  // Keep caretPos and DOM selection aligned after controlled prompt updates (including mid-sentence trigger replacements)
  useLayoutEffect(() => {
    const pending = pendingCaretRef.current;
    if (pending && pending.text === prompt) {
      pendingCaretRef.current = null;
      const safe = Math.max(0, Math.min(pending.caret, prompt.length));
      setCaretPos(safe);
      const el = textareaRef.current;
      if (el && el.value === prompt && (!pending.skipFocus || document.activeElement === el)) {
        el.setSelectionRange(safe, safe);
      }
      return;
    }
    setCaretPos((prev) => Math.min(prev, prompt.length));
  }, [prompt]);

  // Fetch dynamic local skills for current host + project
  useEffect(() => {
    let cancelled = false;
    setSkillsError(null);
    skillsApi
      .list({ hostId: activeHost?.id ?? null, projectId: activeProjectId })
      .then((res) => {
        if (!cancelled && Array.isArray(res.items)) {
          setSkills(res.items);
          setSkillsError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setSkillsError(formatUiError(err, '本地 Skills 加载失败'));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeHost?.id, activeProjectId]);

  async function handleRefreshSkills() {
    setSkillsRefreshing(true);
    setSkillsError(null);
    setQuickPickerFeedback(null);
    try {
      const res = await skillsApi.refresh({
        hostId: activeHost?.id ?? null,
        projectId: activeProjectId,
        harness: effectiveHarness,
      });
      if (Array.isArray(res.items)) {
        setSkills(res.items);
      }
      const msg = `已刷新 ${res.items?.length ?? 0} 项本地 Skills`;
      onNotice(msg);
      setQuickPickerFeedback({ tone: 'ok', text: msg });
    } catch (err) {
      const msg = formatUiError(err, '刷新本地 Skills 失败');
      setSkillsError(msg);
      onError(msg);
      setQuickPickerFeedback({ tone: 'err', text: msg });
    } finally {
      setSkillsRefreshing(false);
    }
  }

  const resolvedModelCatalog = useMemo(() => {
    if (effectiveChannelId) {
      const ch = modelChannels.find((c) => c.id === effectiveChannelId);
      return resolveChannelModels(ch, effectiveModel, modelCatalogs, activeHost?.id);
    }
    return resolveHarnessModels(modelCatalogs, activeHost?.id, effectiveHarness, effectiveModel);
  }, [
    effectiveChannelId,
    modelChannels,
    modelCatalogs,
    activeHost?.id,
    effectiveHarness,
    effectiveModel,
  ]);

  const supportedEfforts = useMemo(() => {
    const list = resolvedModelCatalog.effortsForModel(effectiveModel);
    return effectiveEffort && !list.includes(effectiveEffort)
      ? [effectiveEffort, ...list]
      : list;
  }, [resolvedModelCatalog, effectiveModel, effectiveEffort]);

  const supportedPermModes = useMemo<PermissionLevel[]>(() => {
    const cli = activeHost?.clis?.find((c) => c.kind === effectiveHarness);
    const caps = cli?.capabilities?.permissionModes;
    const base: PermissionLevel[] =
      Array.isArray(caps) && caps.length > 0 ? [...caps] : [...PERMISSION_LEVELS];
    return orderSupportedPermissionLevels(base, currentPerm);
  }, [activeHost, effectiveHarness, currentPerm]);

  function syncPromptAndCaret(
    nextText: string,
    nextCaret: number,
    options?: { skipFocus?: boolean; preserveUndo?: boolean },
  ) {
    const safeCaret = Math.max(0, Math.min(nextCaret, nextText.length));
    const pendingEntry = {
      text: nextText,
      caret: safeCaret,
      skipFocus: Boolean(options?.skipFocus),
    };
    pendingCaretRef.current = nextText === promptRef.current ? null : pendingEntry;
    setCaretPos(safeCaret);
    setDismissedTriggerKey(null);
    const elNow = textareaRef.current;
    let appliedViaNativeUndo = false;
    if (
      options?.preserveUndo !== false &&
      elNow &&
      !isComposingRef.current &&
      typeof document !== 'undefined' &&
      typeof document.execCommand === 'function'
    ) {
      const cur = elNow.value;
      if (cur !== nextText) {
        // Compute minimal diff span so browser native Undo (⌘Z) records the exact replacement cleanly
        let start = 0;
        const minLen = Math.min(cur.length, nextText.length);
        while (start < minLen && cur[start] === nextText[start]) start += 1;
        let curEnd = cur.length;
        let nextEnd = nextText.length;
        while (curEnd > start && nextEnd > start && cur[curEnd - 1] === nextText[nextEnd - 1]) {
          curEnd -= 1;
          nextEnd -= 1;
        }
        try {
          if (!options?.skipFocus) elNow.focus();
          elNow.setSelectionRange(start, curEnd);
          const inserted = nextText.slice(start, nextEnd);
          if (inserted.length > 0) {
            appliedViaNativeUndo = document.execCommand('insertText', false, inserted);
          } else {
            appliedViaNativeUndo = document.execCommand('delete', false);
          }
        } catch {
          appliedViaNativeUndo = false;
        }
      }
    }
    if (!appliedViaNativeUndo || elNow?.value !== nextText) {
      if (elNow && elNow.value !== nextText) {
        elNow.value = nextText;
      }
      onChangePrompt(nextText);
    } else {
      onChangePrompt(nextText);
    }
    if (elNow) {
      if (!options?.skipFocus) {
        elNow.focus();
      }
      if (elNow.value === nextText && (!options?.skipFocus || document.activeElement === elNow)) {
        elNow.setSelectionRange(safeCaret, safeCaret);
      }
    }
    if (pendingCaretRef.current === pendingEntry) {
      window.requestAnimationFrame(() => {
        if (pendingCaretRef.current !== pendingEntry) return;
        const el = textareaRef.current;
        if (el && el.value === pendingEntry.text) {
          const safe = Math.max(0, Math.min(pendingEntry.caret, el.value.length));
          if (!pendingEntry.skipFocus || document.activeElement === el) {
            el.setSelectionRange(safe, safe);
          }
          setCaretPos(safe);
        }
        pendingCaretRef.current = null;
      });
    }
  }

  // Caret-aware trigger detection (`@`, `/`, `$`) — suppressed during active IME composition
  const rawTrigger = useMemo(
    () => {
      const trigger = isComposing ? null : detectTriggerAtCaret(prompt, caretPos);
      return editingQueueId && trigger?.trigger !== '@' ? null : trigger;
    },
    [prompt, caretPos, isComposing, editingQueueId],
  );
  const triggerKey = rawTrigger
    ? `${rawTrigger.trigger}:${rawTrigger.start}:${prompt.slice(rawTrigger.start, rawTrigger.end)}`
    : null;
  const activeTrigger =
    rawTrigger && triggerKey !== dismissedTriggerKey ? rawTrigger : null;

  // All built-in & discovered slash commands / skills, cleanly prioritized:
  // 1) Workbench built-in actions -> 2) Project skills -> 3) Built-in prompt commands -> 4) Global skills
  const allSlashCatalog = useMemo<CombinedSlashEntry[]>(() => {
    const byTrigger = new Map<string, CombinedSlashEntry>();
    for (const w of WORKBENCH_SLASH_ACTIONS) {
      if (w.taskOnly && composerMode !== 'task') continue;
      byTrigger.set(w.trigger.toLowerCase(), w);
    }
    for (const s of skills) {
      const rawTrig = (s.trigger ?? '').trim();
      if (!rawTrig) continue;
      const trig = rawTrig.startsWith('/') ? rawTrig : `/${rawTrig}`;
      const low = trig.toLowerCase();
      if (low === '/compact' || byTrigger.has(low)) continue;
      byTrigger.set(low, {
        ...s,
        trigger: trig,
        description: sanitizeSkillDescription(s.description),
      });
    }
    return Array.from(byTrigger.values()).sort((a, b) => {
      const rankDiff = skillPriorityRank(a.source) - skillPriorityRank(b.source);
      if (rankDiff !== 0) return rankDiff;
      return a.trigger.localeCompare(b.trigger);
    });
  }, [skills, composerMode]);

  const allDollarSkillCatalog = useMemo<SkillCatalogItem[]>(() => {
    const seen = new Set<string>();
    const list: SkillCatalogItem[] = [];
    const sorted = [...skills].sort((a, b) => {
      const rankDiff = skillPriorityRank(a.source) - skillPriorityRank(b.source);
      if (rankDiff !== 0) return rankDiff;
      return (a.name || a.trigger).localeCompare(b.name || b.trigger);
    });
    for (const s of sorted) {
      const cleanName = (s.name || s.trigger.replace(/^[/\$]+/, '')).trim();
      if (!cleanName || cleanName.toLowerCase() === 'compact') continue;
      const key = cleanName.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({
        ...s,
        name: cleanName,
        trigger: `$${cleanName}`,
        description: sanitizeSkillDescription(s.description),
      });
    }
    return list;
  }, [skills]);

  // Dynamic `/` Slash Commands & Local Skills Popover (built-ins ALWAYS pinned at top, up to 48 scrollable)
  const slashMatches = useMemo<CombinedSlashEntry[]>(() => {
    if (!activeTrigger || activeTrigger.trigger !== '/') return [];
    const q = activeTrigger.query.trim().toLowerCase();
    return allSlashCatalog
      .filter((item) => {
        if (!q) return true;
        const trigNoSlash = item.trigger.slice(1).toLowerCase();
        return (
          trigNoSlash.includes(q) ||
          item.name.toLowerCase().includes(q) ||
          item.description.toLowerCase().includes(q)
        );
      })
      .slice(0, 48);
  }, [activeTrigger, allSlashCatalog]);

  // Dynamic `$` Skill-only Popover (project skills first, up to 48 scrollable)
  const dollarSkillMatches = useMemo<SkillCatalogItem[]>(() => {
    if (!activeTrigger || activeTrigger.trigger !== '$') return [];
    const q = activeTrigger.query.trim().toLowerCase();
    return allDollarSkillCatalog
      .filter((item) => {
        if (!q) return true;
        return (
          item.name.toLowerCase().includes(q) ||
          item.description.toLowerCase().includes(q)
        );
      })
      .slice(0, 48);
  }, [activeTrigger, allDollarSkillCatalog]);

  const showSlashPopover = activeTrigger?.trigger === '/';
  const showDollarPopover = activeTrigger?.trigger === '$';

  // Active `@query` token at caret (works mid-sentence)
  const atToken = activeTrigger?.trigger === '@' ? activeTrigger : null;

  // Debounced live `@` file search against Cloud/Host
  useEffect(() => {
    if (!atToken) {
      setRemoteFileHits(null);
      setSearchingFiles(false);
      return;
    }
    let cancelled = false;
    const req =
      composerMode === 'task' && activeTask
        ? () => tasksApi.searchFiles(activeTask.id, atToken.query, 16)
        : activeProjectId
          ? () => projectsApi.searchFiles(activeProjectId, atToken.query, 16)
          : null;
    if (!req) {
      setSearchingFiles(false);
      return;
    }
    setSearchingFiles(true);
    setFileSearchError(null);
    const timer = window.setTimeout(() => {
      req()
        .then((res) => {
          if (!cancelled && Array.isArray(res.items)) {
            setRemoteFileHits(res.items);
            setFileSearchError(null);
          }
        })
        .catch((err) => {
          if (!cancelled) {
            setRemoteFileHits(null);
            setFileSearchError(formatUiError(err, '宿主机文件检索失败'));
          }
        })
        .finally(() => {
          if (!cancelled) setSearchingFiles(false);
        });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [atToken?.query, composerMode, activeTask?.id, activeProjectId]);

  const atItems = useMemo<AtMentionItem[]>(() => {
    if (!atToken) return [];
    const qLow = atToken.query.toLowerCase();

    const items: AtMentionItem[] = [];
    const seen = new Set<string>();

    // 0. Specialist Visual Craft Agent (`@视觉` / `@visual` / `@ui`)
    const matchesVisualAgent =
      !qLow ||
      '视觉优化'.includes(qLow) ||
      '视觉重塑'.includes(qLow) ||
      'visual-craft'.includes(qLow) ||
      'ui'.includes(qLow) ||
      '排版'.includes(qLow) ||
      'design'.includes(qLow);
    if (matchesVisualAgent) {
      items.push({
        id: 'agent:visual-craft',
        kind: 'agent',
        label: '🎨 视觉优化 Agent (visual-craft)',
        value: 'visual-craft',
        sublabel: '设计语言 v0 · 信息分层与 7 态边界 · 功能级强制 A/B 双稿审查',
      });
    }

    // Filter remote hits client-side by current qLow so stale debounce results never slip in
    const matchingRemoteHits =
      remoteFileHits && remoteFileHits.length > 0
        ? remoteFileHits.filter((m) => !qLow || m.path.toLowerCase().includes(qLow))
        : null;

    // 1. Folders (explicit `isDir` hits + unique parent directories)
    const folderHits = extractFolderCandidates(workspaceFiles, matchingRemoteHits, atToken.query, 4);
    for (const dir of folderHits) {
      const key = `folder:${dir}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const base = dir.slice(dir.lastIndexOf('/') + 1) || dir;
      items.push({
        id: key,
        kind: 'folder',
        label: base,
        value: dir,
        sublabel: `${dir}/`,
      });
    }

    // 2. Files
    const filePaths =
      matchingRemoteHits && matchingRemoteHits.length > 0
        ? matchingRemoteHits.filter((m) => !m.isDir).map((m) => m.path)
        : workspaceFiles.filter((p) => !qLow || p.toLowerCase().includes(qLow));

    for (const p of filePaths.slice(0, 8)) {
      const key = `file:${p}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const base = p.slice(p.lastIndexOf('/') + 1) || p;
      items.push({
        id: key,
        kind: 'file',
        label: base,
        value: p,
        sublabel: p,
      });
    }

    // 3. Recent threads + one-tap auto-acceptance reviewer option
    const matchesAcceptKeyword =
      !qLow ||
      '验收处置'.includes(qLow) ||
      '独立验收'.includes(qLow) ||
      'accept'.includes(qLow) ||
      'review'.includes(qLow) ||
      'handoff'.includes(qLow);
    if (matchesAcceptKeyword) {
      items.push({
        id: 'thread:__auto_reviewer__',
        kind: 'thread',
        label: '独立验收会话 (自动新建)',
        value: 'auto',
        snippet: 'handoff:accept',
        sublabel: '完工自动移交跨模型验收 · 通过即提交合并推送部署 (5轮上限)',
      });
    }

    const threadHits = recentTasks
      .filter((t) => {
        if (activeTask && t.id === activeTask.id) return false;
        if (!qLow) return true;
        return t.title.toLowerCase().includes(qLow) || t.id.toLowerCase().includes(qLow);
      })
      .slice(0, 4);

    for (const t of threadHits) {
      items.push({
        id: `thread:${t.id}`,
        kind: 'thread',
        label: t.title.slice(0, 32),
        value: t.id,
        sublabel: `${HARNESS_DISPLAY[t.harness] ?? t.harness} · ${t.id}（选中后可切为完工验收方）`,
      });
    }
    return items;
  }, [atToken, remoteFileHits, workspaceFiles, recentTasks, activeTask]);

  const showAtPopover = Boolean(
    atToken && (atItems.length > 0 || searchingFiles || atToken.query.length > 0),
  );
  const hasCompletionPopover = showSlashPopover || showDollarPopover || showAtPopover;

  // Isolate touch scrolling inside `/`, `$`, `@` completion popovers, dismiss on outside click/tap,
  // and capture Escape so only the active popover closes and focus returns to the textarea.
  useEffect(() => {
    if (!hasCompletionPopover) return;
    const isAtTrigger = activeTrigger?.trigger === '@';
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (!target) return;
      if (
        completionPopoverRef.current?.contains(target) ||
        textareaRef.current?.contains(target) ||
        target.closest?.('.v3-ctx-chip-remove')
      ) {
        return;
      }
      if (triggerKey) setDismissedTriggerKey(triggerKey);
    };
    const onKeyCapture = (e: globalThis.KeyboardEvent) => {
      const recentlyEndedIme =
        e.key === 'Escape' &&
        lastCompositionEndAtRef.current > 0 &&
        performance.now() - lastCompositionEndAtRef.current < 50;
      if (e.isComposing || e.keyCode === 229 || isComposingRef.current || recentlyEndedIme) {
        return;
      }
      if (e.key === 'Escape') {
        const anchor = completionPopoverRef.current ?? textareaRef.current;
        if (
          e.defaultPrevented ||
          hasActiveConfirmArm() ||
          (anchor && !isTopmostModalContainer(anchor)) ||
          document.querySelector(`${CHILD_DISMISSIBLE_POPOVER_SELECTOR}, .v5-mobile-control-sheet`)
        ) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        if (triggerKey) setDismissedTriggerKey(triggerKey);
        if (isAtTrigger) setRemoteFileHits(null);
        if (textareaRef.current && document.activeElement !== textareaRef.current) {
          textareaRef.current.focus();
        }
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyCapture, true);
    const el = completionPopoverRef.current;
    const detachTouch = el ? attachTouchScrollGuard(el, { allowSelfVerticalScroll: true }) : undefined;
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyCapture, true);
      detachTouch?.();
    };
  }, [
    hasCompletionPopover,
    triggerKey,
    activeTrigger?.trigger,
    slashMatches.length,
    dollarSkillMatches.length,
    atItems.length,
  ]);

  useEffect(() => {
    setPopoverIdx(0);
  }, [activeTrigger?.trigger, activeTrigger?.query, slashMatches.length, dollarSkillMatches.length, atItems.length]);

  // Keep keyboard-highlighted completion row scrolled into view
  useEffect(() => {
    if (!hasCompletionPopover || !completionPopoverRef.current) return;
    completionPopoverRef.current
      .querySelector<HTMLElement>('.cc-popover-row.active')
      ?.scrollIntoView?.({ block: 'nearest' });
  }, [popoverIdx, hasCompletionPopover]);

  function addChipUnique(chip: ComposerChipItem): 'added' | 'duplicate' | 'limit' {
    const cur = chipsRef.current;
    if (cur.some((c) => c.kind === chip.kind && c.value === chip.value)) {
      onNotice(`已引用「${chip.label}」，无需重复添加`);
      return 'duplicate';
    }
    if (cur.length >= 12) {
      onError('最多可附加 12 个上下文引用（当前已达 12/12），请先移除部分引用');
      return 'limit';
    }
    onChangeChips((prev) => {
      if (prev.some((c) => c.kind === chip.kind && c.value === chip.value)) return prev;
      if (prev.length >= 12) return prev;
      return [...prev, chip];
    });
    return 'added';
  }

  function openModelPickerInternal(recoveryOverride?: RecoveryModelPickerOverride | null) {
    if (editingQueueId) return;
    if (recoveryOverride) {
      setRecoveryPickerOverride(recoveryOverride);
      setModelPickerOpen(true);
    } else {
      setRecoveryPickerOverride(null);
      setModelPickerOpen(true);
    }
  }

  function openGoalEditorInternal(initialText?: string) {
    if (editingQueueId) return;
    setOverflowOpen(false);
    setQuickPickerMode(null);
    if (initialText && !activeTaskGoal) {
      setEffectiveDraftGoal({
        ...effectiveDraftGoal,
        enabled: true,
        objective: initialText,
      });
    }
    setGoalConfiguratorOpen(true);
  }

  function handleGoalToolbarPillClick() {
    if (composerMode === 'task' && activeTaskGoal) {
      setGoalConfiguratorOpen((v) => !v);
      return;
    }
    const nextEnabled = !effectiveDraftGoal.enabled;
    setEffectiveDraftGoal({
      ...effectiveDraftGoal,
      enabled: nextEnabled,
    });
    if (nextEnabled) {
      onNotice('已开启目标模式：发送下一条指令将立即进入自治推进（未达验收标准 0 延迟续跑）');
    } else {
      setGoalConfiguratorOpen(false);
      onNotice('已关闭目标模式');
    }
  }

  function applySkillChip(entry: SkillCatalogItem, fromQuickPicker = false) {
    const rawName = (entry.name || entry.trigger.replace(/^[/\$]+/, '')).trim();
    if (!rawName) return;
    const status = addChipUnique({
      id: `skill::${rawName}`,
      kind: 'skill',
      label: rawName,
      value: rawName,
    });
    if (status === 'limit') return;
    if (!fromQuickPicker && activeTrigger && (activeTrigger.trigger === '$' || activeTrigger.trigger === '/')) {
      const next = replaceRange(prompt, activeTrigger.start, activeTrigger.end, '');
      syncPromptAndCaret(next.text, next.caret);
    } else {
      textareaRef.current?.focus();
    }
  }

  function applySlashEntry(entry: CombinedSlashEntry, fromQuickPicker = false) {
    if (entry.source === 'workbench') {
      const stripTrigger = (keepKeyboardClosed = false) => {
        if (!fromQuickPicker && activeTrigger && activeTrigger.trigger === '/') {
          const next = replaceRange(prompt, activeTrigger.start, activeTrigger.end, '');
          syncPromptAndCaret(next.text, next.caret, { skipFocus: keepKeyboardClosed });
        } else if (!fromQuickPicker && (prompt.trimStart().startsWith('/') || prompt.trimStart().startsWith('／'))) {
          syncPromptAndCaret('', 0, { skipFocus: keepKeyboardClosed });
        }
      };

      if (entry.action === 'draft-clear') {
        const hasRichDraft = attachmentsRef.current.length > 0 || chipsRef.current.length > 0 || prompt.trim().length > 60;
        const doClear = () => {
          syncPromptAndCaret('', 0);
          onChangeChips([]);
          onChangeAttachments([]);
          setCompactLongText(false);
          onNotice('已清空当前草稿、引用与附件');
        };
        if (hasRichDraft && !draftClearConfirm.armed) {
          draftClearConfirm.arm();
          onNotice('当前草稿包含附件或引用，再次选择 /draft-clear 确认清空（4 秒内有效）');
          return;
        }
        draftClearConfirm.disarm();
        doClear();
      } else if (entry.action === 'diff') {
        stripTrigger(fromQuickPicker);
        onOpenDiff();
      } else if (entry.action === 'switch') {
        stripTrigger(fromQuickPicker);
        onOpenSwitchStrip();
      } else if (entry.action === 'goal') {
        stripTrigger(fromQuickPicker);
        openGoalEditorInternal();
      } else if (entry.action === 'feedback') {
        if (!onOpenResidentFeedback) {
          onNotice('当前视图暂未挂载常驻问题反馈入口');
          return;
        }
        stripTrigger(fromQuickPicker);
        void Promise.resolve(onOpenResidentFeedback()).catch((err) => {
          onError(formatUiError(err, '打开常驻问题反馈会话失败'));
        });
      } else if (entry.action === 'model') {
        stripTrigger(fromQuickPicker);
        openModelPickerInternal();
      } else if (entry.action === 'fork') {
        if (!onForkSession) {
          onNotice('当前视图暂不支持分叉会话');
          return;
        }
        stripTrigger(fromQuickPicker);
        void Promise.resolve(onForkSession()).catch((err) => {
          onError(formatUiError(err, '分叉会话失败'));
        });
      } else if (entry.action === 'compact') {
        if (!onResetContext) {
          onNotice('当前会话暂不支持压缩上下文');
          return;
        }
        stripTrigger(fromQuickPicker);
        armContextConfirm('compact');
      } else if (entry.action === 'clear') {
        if (!onResetContext) {
          onNotice('当前会话暂不支持重置上下文');
          return;
        }
        stripTrigger(fromQuickPicker);
        armContextConfirm('clear');
      }
      return;
    }

    // Skill selected via `/` -> add `kind: 'skill'` chip and strip trigger token
    applySkillChip(entry, fromQuickPicker);
  }

  function applyAtMention(item: AtMentionItem) {
    if (!atToken) return;
    if (item.kind === 'agent') {
      const status = addChipUnique({
        id: `skill::${item.value}`,
        kind: 'skill',
        label: item.value,
        value: item.value,
      });
      if (status === 'limit') return;
      const next = replaceRange(prompt, atToken.start, atToken.end, '');
      syncPromptAndCaret(next.text, next.caret);
      return;
    }
    const status = addChipUnique({
      id: `chip-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      kind: item.kind,
      label: item.label,
      value: item.value,
      ...(item.snippet ? { snippet: item.snippet } : {}),
    });
    if (status === 'limit') return;
    const next = replaceRange(prompt, atToken.start, atToken.end, '');
    syncPromptAndCaret(next.text, next.caret);
  }

  async function addFilesToComposer(files: File[]) {
    if (files.length === 0 || queueDraftRef.current) return;
    onError(null);
    const currentAttachments = attachmentsRef.current;
    const remainingSlots = Math.max(0, 8 - currentAttachments.length);
    if (remainingSlots === 0) {
      onError('最多可添加 8 个附件（当前已满 8/8），请先移除部分附件后再添加');
      return;
    }
    const errors: string[] = [];
    if (files.length > remainingSlots) {
      errors.push(`单次最多保留 8 个附件，已忽略超出上限的 ${files.length - remainingSlots} 个文件`);
    }
    const added: ComposerAttachment[] = [];
    for (const f of files.slice(0, remainingSlots)) {
      if (f.size === 0) {
        errors.push(`文件 ${f.name || '（未命名）'} 为空文件（0 B），已跳过`);
        continue;
      }
      if (f.size > 10 * 1024 * 1024) {
        errors.push(`文件 ${f.name}（${formatShortBytes(f.size)}）超过单文件 10 MB 限制`);
        continue;
      }
      try {
        added.push(await fileToAttachment(f));
      } catch {
        errors.push(`无法读取文件 ${f.name || '（未知文件）'}，可能为文件夹或权限受限`);
      }
    }
    if (visibleThreadKeyRef.current !== threadKey || queueDraftRef.current) return;
    if (added.length > 0) {
      const latest = attachmentsRef.current;
      const nextList = [...latest, ...added].slice(0, 8);
      attachmentsRef.current = nextList;
      onChangeAttachments(nextList);
      if (willExceedIdbDraftLimit(nextList)) {
        onNotice('当前附件编码后超过浏览器本地草稿上限（约 18.5 MB 原始文件），刷新页面后附件无法保留，请及时发送');
      }
    }
    if (errors.length > 0) {
      onError(errors.join('；'));
    }
  }

  async function handleAttachFile(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    await addFilesToComposer(files);
    e.target.value = '';
  }

  function processClipboardData(dataTransfer: DataTransfer | null, isGlobalPaste: boolean): boolean {
    if (!dataTransfer) return false;
    if (queueDraftRef.current && Array.from(dataTransfer.items ?? []).some((item) => item.kind === 'file')) {
      onNotice('排队编辑只支持文字与引用，原附件随队列消息保留');
      return true;
    }
    const forceInline = Date.now() <= forceInlinePasteUntilRef.current;
    forceInlinePasteUntilRef.current = 0;

    const items = Array.from(dataTransfer.items ?? []);
    const pastedFiles: File[] = [];
    for (const item of items) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) {
          pastedFiles.push(f);
        }
      }
    }
    if (pastedFiles.length > 0) {
      const plainText = dataTransfer.getData('text/plain');
      void addFilesToComposer(pastedFiles);
      if (isGlobalPaste) {
        textareaRef.current?.focus();
        if (plainText && plainText.trim()) {
          onNotice(`已粘贴 ${pastedFiles.length} 个文件（剪贴板伴随的纯文本已跳过）`);
        }
      }
      return !plainText || isGlobalPaste;
    }

    const plainText = dataTransfer.getData('text/plain') ?? '';
    if (!plainText) return false;

    const pastePlainKey = formatShortcutForOs('⌘⇧V');
    if (!queueDraftRef.current && shouldConvertPasteToAttachment(plainText)) {
      if (!forceInline) {
        if (attachmentsRef.current.length >= 8) {
          onError(
            isMobileTouch
              ? '已达 8 个附件上限，无法将超长文本转为附件，请先移除部分附件'
              : `已达 8 个附件上限，无法将超长文本转为附件（请先移除附件，或按 ${pastePlainKey} 以纯文本粘贴）`,
          );
          return true;
        }
        const att = textToAttachment(plainText);
        const nextList = [...attachmentsRef.current, att].slice(0, 8);
        attachmentsRef.current = nextList;
        onChangeAttachments(nextList);
        onNotice(
          isMobileTouch
            ? `超长文本（${formatShortBytes(att.size)} ≥ 32 KiB）已自动转为附件 ${att.name}`
            : `超长文本（${formatShortBytes(att.size)} ≥ 32 KiB）已自动转为附件 ${att.name}（按 ${pastePlainKey} 可按纯文本粘贴）`,
        );
        if (isGlobalPaste) {
          textareaRef.current?.focus();
        }
        return true;
      }
      onNotice('已按纯文本粘贴（跳过 ≥32 KiB 自动转附件）');
    }

    if (isGlobalPaste) {
      const curPrompt = promptRef.current;
      const start = textareaRef.current?.selectionStart ?? curPrompt.length;
      const end = textareaRef.current?.selectionEnd ?? start;
      const next = replaceRange(curPrompt, start, end, plainText);
      setHistoryIdx(null);
      syncPromptAndCaret(next.text, next.caret);
      return true;
    }

    return false;
  }

  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const handled = processClipboardData(e.clipboardData, false);
    if (handled) {
      e.preventDefault();
    }
  }

  function cycleEffortInternal() {
    if (editingQueueId || supportedEfforts.length <= 1) return;
    const curIdx = supportedEfforts.indexOf(effectiveEffort);
    const nextEffort = supportedEfforts[(curIdx + 1) % supportedEfforts.length]!;
    if (pendingCrossHarness) {
      setPendingEffort(nextEffort);
    } else {
      onChangeEffort(nextEffort);
    }
    const label = EFFORT_LABELS[nextEffort] ?? nextEffort;
    onNotice(
      isMobileTouch
        ? `推理强度已切换：${label}`
        : `推理强度已切换：${label} (${formatShortcutForOs('⌘⇧E')})`,
    );
  }

  const activeTaskRole = activeTask?.role as string | null | undefined;
  const isReadOnlyRoleLocked = Boolean(
    composerMode === 'task' &&
      (activeTaskRole === 'supervisor' || activeTaskRole === 'learning_distiller'),
  );

  function cyclePermissionInternal() {
    if (editingQueueId) return;
    if (isReadOnlyRoleLocked || supportedPermModes.length <= 1) return;
    const curIdx = supportedPermModes.indexOf(currentPerm);
    const nextPerm = supportedPermModes[(curIdx + 1) % supportedPermModes.length]!;
    onChangePerm(nextPerm);
    if (composerMode !== 'task') {
      onNotice(
        isMobileTouch
          ? `本地权限已切换：${PERM_LABELS[nextPerm] ?? nextPerm}`
          : `本地权限已切换：${PERM_LABELS[nextPerm] ?? nextPerm} (${formatShortcutForOs('⌘⇧A')})`,
      );
    }
  }

  const imperativeHandlersRef = useRef({
    processClipboardData,
    addFilesToComposer,
    openModelPickerInternal,
    openGoalEditorInternal,
    cycleEffortInternal,
    cyclePermissionInternal,
  });
  imperativeHandlersRef.current = {
    processClipboardData,
    addFilesToComposer,
    openModelPickerInternal,
    openGoalEditorInternal,
    cycleEffortInternal,
    cyclePermissionInternal,
  };

  useImperativeHandle(
    ref,
    () => ({
      focus() {
        textareaRef.current?.focus();
      },
      ingestPaste(dataTransfer: DataTransfer | null) {
        imperativeHandlersRef.current.processClipboardData(dataTransfer, true);
      },
      ingestFiles(files: File[]) {
        if (files.length > 0) {
          void imperativeHandlersRef.current.addFilesToComposer(files);
          textareaRef.current?.focus();
        }
      },
      openModelPicker(recoveryOverride?: RecoveryModelPickerOverride | null) {
        imperativeHandlersRef.current.openModelPickerInternal(recoveryOverride);
      },
      openGoalEditor() {
        imperativeHandlersRef.current.openGoalEditorInternal();
      },
      cycleEffort() {
        imperativeHandlersRef.current.cycleEffortInternal();
      },
      cyclePermission() {
        imperativeHandlersRef.current.cyclePermissionInternal();
      },
    }),
    [],
  );

  function hasDraggedFiles(dt: DataTransfer | null): boolean {
    if (!dt) return false;
    return Array.from(dt.types ?? []).includes('Files');
  }

  function handleDragEnter(e: DragEvent<HTMLDivElement>) {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = attachmentsRef.current.length >= 8 ? 'none' : 'copy';
    }
    dragDepthRef.current += 1;
    setDragOver(true);
  }

  function handleDragOver(e: DragEvent<HTMLDivElement>) {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = attachmentsRef.current.length >= 8 ? 'none' : 'copy';
    }
    if (!dragOver) setDragOver(true);
  }

  function handleDragLeave(e: DragEvent<HTMLDivElement>) {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDragOver(false);
    }
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragOver(false);
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length > 0) {
      void addFilesToComposer(files);
    }
  }

  function clearContextConfirm() {
    setPendingContextConfirm(null);
    if (contextConfirmTimerRef.current !== null) {
      window.clearTimeout(contextConfirmTimerRef.current);
      contextConfirmTimerRef.current = null;
    }
  }

  function armContextConfirm(action: 'compact' | 'clear') {
    setPendingContextConfirm(action);
    if (contextConfirmTimerRef.current !== null) {
      window.clearTimeout(contextConfirmTimerRef.current);
    }
    contextConfirmTimerRef.current = window.setTimeout(() => {
      setPendingContextConfirm(null);
      contextConfirmTimerRef.current = null;
    }, 8000);
  }

  function selectRunningEnterMode(next: RunningEnterMode) {
    if (next === 'steer' && !runningSteerIntent) return;
    setRunningEnterMode(next);
    try {
      localStorage.setItem(RUNNING_ENTER_MODE_KEY, next);
    } catch {
      // ignore
    }
    const modEnter = formatShortcutForOs('⌘⏎');
    onNotice(
      next === 'steer'
        ? `运行中按 Enter 将立即${steerVerb}（${modEnter} 加入排队）`
        : runningSteerIntent ? `运行中按 Enter 将加入排队（${modEnter} 立即${steerVerb}）`
          : '运行中按 Enter 将加入排队',
    );
  }

  function toggleRunningEnterMode() {
    selectRunningEnterMode(runningEnterMode === 'queue' ? 'steer' : 'queue');
  }

  function insertTriggerAtCaret(token: '@' | '$' | '/') {
    if (token === '/') {
      if (!prompt.trim()) {
        syncPromptAndCaret('/', 1);
      } else {
        const prefix = prompt.endsWith('\n') ? '' : '\n';
        const nextText = `${prompt}${prefix}/`;
        syncPromptAndCaret(nextText, nextText.length);
      }
    } else {
      const pos = textareaRef.current?.selectionStart ?? prompt.length;
      const needsSpace = pos > 0 && !/\s/.test(prompt[pos - 1]!);
      const ins = needsSpace ? ` ${token}` : token;
      const next = replaceRange(prompt, pos, pos, ins);
      syncPromptAndCaret(next.text, next.caret);
    }
    setOverflowOpen(false);
  }

  function toggleShellCommandPrefix() {
    setShellModeBypassed(false);
    if (prompt.startsWith('!') || prompt.startsWith('！')) {
      const stripped = prompt.slice(1);
      syncPromptAndCaret(stripped, stripped.length);
    } else {
      const nextText = `!${prompt}`;
      syncPromptAndCaret(nextText, nextText.length);
    }
    setOverflowOpen(false);
  }

  function readLiveComposerDraft(): { prompt: string; chips: ComposerChipItem[] } {
    const domVal = textareaRef.current?.value;
    const livePrompt = typeof domVal === 'string' ? domVal : promptRef.current;
    if (livePrompt !== promptRef.current) {
      promptRef.current = livePrompt;
      onChangePrompt(livePrompt);
    }
    return {
      prompt: livePrompt,
      chips: [...chipsRef.current],
    };
  }

  function handleClearAllStashes() {
    const res = clearAllThreadStashesDetailed(threadKey);
    setStashes(listThreadStashes(threadKey));
    closeStashMenu(false);
    if (res.degradedToMemory) {
      onNotice('本地存储写入受限，已在当前会话内存中清空暂存草稿');
    }
  }

  function handleStashActionFromToolbar() {
    closeOverflowMenu(false);
    if (editingQueueId) {
      onNotice('正在编辑排队消息，请先保存或按 Esc 取消后再使用草稿暂存');
      return;
    }
    const liveDraft = readLiveComposerDraft();
    if (liveDraft.prompt.trim() || liveDraft.chips.length > 0) {
      toggleDraftStash();
    } else if (stashes.length > 0 || listThreadStashes(threadKey).length > 0) {
      setStashes(listThreadStashes(threadKey));
      if (stashMenuOpen) closeStashMenu(false);
      else setStashMenuOpen(true);
    } else {
      onNotice('输入框为空，暂无可暂存内容');
    }
  }

  function stopVoiceDictation() {
    if (!speechRecRef.current) return;
    userStoppedVoiceRef.current = true;
    try {
      speechRecRef.current.stop();
    } catch {
      // ignore
    }
    speechRecRef.current = null;
    setIsDictating(false);
    setInterimVoiceText('');
  }

  function toggleVoiceDictation() {
    if (editingQueueId) return;
    if (isDictating) {
      stopVoiceDictation();
      return;
    }
    if (typeof window !== 'undefined' && window.isSecureContext === false) {
      onError('语音听写需要在 HTTPS 或 localhost 安全上下文中使用，当前为非安全 HTTP 连接');
      return;
    }
    const win = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionLike;
      webkitSpeechRecognition?: new () => SpeechRecognitionLike;
    };
    const SpeechCtor = win.SpeechRecognition || win.webkitSpeechRecognition;
    if (!SpeechCtor) {
      onError('当前浏览器不支持 Web Speech API 语音听写（推荐使用 Chrome / Edge / Safari）');
      return;
    }
    try {
      const rec = new SpeechCtor();
      rec.lang = 'zh-CN';
      rec.continuous = true;
      rec.interimResults = true;
      rec.onresult = (ev) => {
        let finalAdded = '';
        let interimBuf = '';
        for (let i = ev.resultIndex; i < ev.results.length; i++) {
          const item = ev.results[i];
          const text = item?.[0]?.transcript?.trim();
          if (!text) continue;
          if (item?.isFinal === false) {
            interimBuf += (interimBuf ? ' ' : '') + text;
          } else {
            finalAdded += (finalAdded ? ' ' : '') + text;
          }
        }
        setInterimVoiceText(interimBuf);
        if (finalAdded) {
          const curPrompt = promptRef.current;
          const el = textareaRef.current;
          const rawStart = el ? (el.selectionStart ?? caretPosRef.current) : caretPosRef.current;
          const rawEnd = el ? (el.selectionEnd ?? rawStart) : rawStart;
          const start = Math.max(0, Math.min(rawStart, curPrompt.length));
          const end = Math.max(start, Math.min(rawEnd, curPrompt.length));
          const charBefore = start > 0 ? curPrompt[start - 1] : '';
          const needsLeadingSpace = Boolean(charBefore && !/[\s\n]/.test(charBefore) && /[A-Za-z0-9]/.test(charBefore) && /^[A-Za-z0-9]/.test(finalAdded));
          const ins = needsLeadingSpace ? ` ${finalAdded}` : finalAdded;
          const next = replaceRange(curPrompt, start, end, ins);
          syncPromptAndCaret(next.text, next.caret, { skipFocus: isMobileTouch });
        }
      };
      rec.onerror = (ev) => {
        setIsDictating(false);
        setInterimVoiceText('');
        speechRecRef.current = null;
        const code = ev?.error;
        if (code === 'aborted') return;
        if (code === 'no-speech') {
          onNotice('未检测到语音输入，已自动停止录音');
          return;
        }
        const errMap: Record<string, string> = {
          'not-allowed': '麦克风权限被拒绝，请在浏览器地址栏权限设置中允许麦克风访问',
          'service-not-allowed': '当前系统或浏览器不允许启用语音识别服务',
          'audio-capture': '未检测到可用麦克风设备，请检查音频输入设备',
          network: '语音识别网络连接失败，请检查网络或浏览器语音服务连通性',
        };
        onError(errMap[code ?? ''] ?? `语音听写中断：${code || '未知错误'}`);
      };
      rec.onend = () => {
        const endedUnexpectedly = !userStoppedVoiceRef.current && speechRecRef.current === rec;
        userStoppedVoiceRef.current = false;
        setIsDictating(false);
        setInterimVoiceText('');
        speechRecRef.current = null;
        if (endedUnexpectedly) {
          onNotice('语音听写已自动结束，如需继续请再次点击录音');
        }
      };
      userStoppedVoiceRef.current = false;
      speechRecRef.current = rec;
      rec.start();
      setIsDictating(true);
      setInterimVoiceText('');
      onNotice(
        isMobileTouch
          ? '语音听写已开启，点击「录音中」按钮即可停止'
          : `语音听写已开启（再次点击或按 ${formatShortcutForOs('⌘⇧D')} 停止）`,
      );
    } catch (err) {
      setIsDictating(false);
      setInterimVoiceText('');
      speechRecRef.current = null;
      onError(formatUiError(err, '无法启动语音听写，请检查麦克风权限或浏览器兼容性'));
    }
  }

  function restoreStashEntry(
    entry: ThreadStashEntry,
    opts?: {
      swappedPrev?: boolean;
      items?: ThreadStashEntry[];
      degradedToMemory?: boolean;
      evicted?: boolean;
    },
  ) {
    onChangeChips(entry.chips);
    setStashes(opts?.items ?? listThreadStashes(threadKey));
    closeStashMenu(false);
    setHistoryIdx(null);
    const evictNote = opts?.evicted ? '（超出 20 条上限，最早一条已淘汰）' : '';
    if (opts?.swappedPrev) {
      onNotice(
        opts.degradedToMemory
          ? `本地存储空间不足或受限，当前草稿已降级暂存至会话内存，并恢复所选草稿${evictNote}`
          : `当前草稿已自动暂存，并恢复所选草稿${evictNote}`,
      );
    } else {
      onNotice(
        opts?.degradedToMemory
          ? '已恢复暂存草稿（本地存储写入受限，当前会话内存已同步）'
          : '已恢复暂存草稿',
      );
    }
    syncPromptAndCaret(entry.prompt, entry.prompt.length);
  }

  function pickStashEntryById(entryId: string) {
    if (editingQueueId) {
      onNotice('正在编辑排队消息，请先保存或按 Esc 取消后再使用草稿暂存');
      return;
    }
    const liveDraft = readLiveComposerDraft();
    const hasUnsentCurrent = Boolean(liveDraft.prompt.trim() || liveDraft.chips.length > 0);
    const swapped = swapThreadStashById(
      threadKey,
      entryId,
      hasUnsentCurrent ? liveDraft : null,
    );
    if (!swapped.restored) {
      setStashes(swapped.items);
      return;
    }
    if (hasUnsentCurrent && !swapped.stashedCurrent) {
      onError('暂存当前未发草稿失败，已取消恢复以保护当前输入内容');
      return;
    }
    restoreStashEntry(swapped.restored, {
      swappedPrev: Boolean(swapped.stashedCurrent),
      items: swapped.items,
      degradedToMemory: swapped.degradedToMemory,
      evicted: swapped.evicted,
    });
  }

  function toggleDraftStash() {
    if (editingQueueId) {
      onNotice('正在编辑排队消息，请先保存或按 Esc 取消后再使用草稿暂存');
      return;
    }
    const liveDraft = readLiveComposerDraft();
    const hasCurrent = Boolean(liveDraft.prompt.trim() || liveDraft.chips.length > 0);
    if (hasCurrent) {
      const pushed = pushThreadStashDetailed(threadKey, liveDraft);
      if (!pushed.entry || !pushed.saved) {
        onError('草稿暂存失败，当前输入内容已完整保留在输入框中');
        return;
      }
      setStashes(pushed.items);
      syncPromptAndCaret('', 0);
      onChangeChips([]);
      setCompactLongText(false);
      setHistoryIdx(null);
      const attCount = attachmentsRef.current.length;
      const attNote = attCount > 0 ? `（当前 ${attCount} 个附件已保留）` : '';
      const evictNote = pushed.evicted ? '，最早一条已淘汰' : '';
      const stashShortcut = formatShortcutForOs('⌘S');
      if (pushed.degradedToMemory) {
        onNotice(
          `本地存储空间不足或受限，当前草稿已降级暂存至会话内存（共 ${pushed.items.length} 条${attNote}${evictNote} · 按 ${stashShortcut} 恢复）`,
        );
      } else {
        onNotice(
          `当前草稿已压入暂存栈（共 ${pushed.items.length} 条${attNote}${evictNote} · 按 ${stashShortcut} 恢复）`,
        );
      }
    } else if (stashes.length > 0 || listThreadStashes(threadKey).length > 0) {
      const popped = popLatestThreadStashDetailed(threadKey);
      if (popped.entry) {
        restoreStashEntry(popped.entry, {
          items: popped.items,
          degradedToMemory: popped.degradedToMemory,
        });
      } else {
        setStashes(popped.items);
      }
    }
  }

  const shellParsed = useMemo(() => parseLeadingShellCommand(prompt), [prompt]);
  const shellMode =
    !editingQueueId && !shellModeBypassed && Boolean(onRunShellCommand) && shellParsed.isShellMode;

  function handleSubmitCtaPointerDown(e: { pointerType?: string; preventDefault: () => void }) {
    // Keep desktop mouse clicks from blurring textarea, while letting touch/pen & active IME composition
    // flush candidate text cleanly on mobile Safari / Android Chrome.
    if (e.pointerType === 'mouse' && !isComposingRef.current) {
      e.preventDefault();
    }
  }

  async function dispatchSubmit(explicitMode?: 'auto' | 'queue' | 'steer', backgroundLaunch = false) {
    if (submitLockRef.current || busy || sendBlocked) {
      return;
    }
    if (editingQueueId) return;
    if (isDictating) {
      stopVoiceDictation();
    }

    const domVal = textareaRef.current?.value;
    const rawLivePrompt = typeof domVal === 'string' && domVal !== prompt ? domVal : prompt;
    if (rawLivePrompt !== prompt) {
      onChangePrompt(rawLivePrompt);
      setCaretPos(rawLivePrompt.length);
    }

    const liveShellParsed = parseLeadingShellCommand(rawLivePrompt);
    const liveShellMode = !shellModeBypassed && Boolean(onRunShellCommand) && liveShellParsed.isShellMode;

    if (liveShellMode && onRunShellCommand) {
      const cmd = liveShellParsed.command;
      if (!cmd) {
        onNotice('请输入要在宿主机终端执行的命令，例如 !git status');
        textareaRef.current?.focus();
        return;
      }
      recordPromptHistory({
        threadKey,
        prompt: `!${cmd}`,
        chips: [],
      });
      setHistoryIdx(null);
      onChangePrompt('');
      setShellModeBypassed(false);
      onRunShellCommand(cmd);
      return;
    }

    if (composerMode === 'new' && !canCreateNew) {
      onError('暂无已配对的宿主机，请先在设置中配对一台在线主机。');
      return;
    }

    const submittedPrompt = rawLivePrompt.trim();
    const submittedChips = [...chips];

    // Command-as-Launch `/feedback [issue]`: jump straight to CC-AGENT Resident Feedback & Self-Optimization Session
    const feedbackSlashMatch = submittedPrompt.match(/^[/／]feedback(?:\s+([\s\S]*))?$/i);
    if (feedbackSlashMatch && onOpenResidentFeedback) {
      const inlineFeedback = (feedbackSlashMatch[1] ?? '').trim();
      syncPromptAndCaret('', 0);
      try {
        await onOpenResidentFeedback(inlineFeedback || undefined);
      } catch (err) {
        onError(formatUiError(err, '跳转常驻问题反馈会话失败'));
      }
      return;
    }

    // Command-as-Launch `/goal <objective>`: arm Goal Mode AND immediately launch execution!
    // Bare `/goal` (empty arguments) opens the Goal Contract Configurator HUD.
    const goalSlashMatch = submittedPrompt.match(/^[/／]goal(?:\s+([\s\S]*))?$/i);
    let effectivePromptForSubmit = rawLivePrompt;
    let effectiveGoalOverride: GoalConfigInput | undefined;
    if (goalSlashMatch) {
      const inlineGoal = (goalSlashMatch[1] ?? '').trim();
      if (!inlineGoal && attachments.length === 0 && submittedChips.length === 0) {
        syncPromptAndCaret('', 0);
        openGoalEditorInternal();
        return;
      }
      if (inlineGoal) {
        effectivePromptForSubmit = inlineGoal;
        effectiveGoalOverride = {
          ...buildGoalConfigFromDraft(effectiveDraftGoal, inlineGoal),
          objective: inlineGoal,
        };
      }
    } else if (effectiveDraftGoal.enabled && submittedPrompt) {
      effectiveGoalOverride = buildGoalConfigFromDraft(effectiveDraftGoal, submittedPrompt);
    }

    if (!effectivePromptForSubmit.trim() && attachments.length === 0 && submittedChips.length === 0) {
      onNotice('请先输入消息、添加 @ 引用或粘贴附件后再发送');
      textareaRef.current?.focus();
      return;
    }

    const rawDispatchMode =
      explicitMode ??
      resolveSubmitDispatchMode({
        composerMode,
        isRunning,
        isModEnter: false,
        pendingCrossHarness,
        runningEnterMode,
      });
    const dispatchMode = isWaitingApproval ||
      (isRunning && rawDispatchMode === 'steer' && isNonSteerableSlashPrompt(effectivePromptForSubmit))
        ? 'queue'
        : rawDispatchMode;
    const steerIntent: SteerIntent | undefined =
      dispatchMode === 'steer' ? runningSteerIntent ?? undefined : undefined;
    if (dispatchMode === 'steer' && !steerIntent) {
      onNotice(queueOnlyHint);
      return;
    }
    if (steerIntent === 'interrupt_and_resume') {
      if (!interruptSendConfirm.armed || interruptHeadIdRef.current !== null) {
        interruptHeadIdRef.current = null;
        interruptSendConfirm.arm();
        onNotice('再次选择中断发送，确认结束当前回合并发送');
        return;
      }
      interruptSendConfirm.disarm();
    }

    const submitKey = threadKey;
    if (sendReceipt[submitKey] === 'checked') {
      setThreadSendReceiptForKey(submitKey);
    }
    submitLockRef.current = true;
    setLocalSubmittingMode(backgroundLaunch ? 'bg' : dispatchMode);
    confirmedInFlightRef.current.delete(submitKey);
    markSendInFlight(submitKey);
    if (onRefreshQueue) {
      writeSendMarker(submitKey, {
        sentAt: Date.now(),
        promptCandidates: buildPromptCandidates([effectivePromptForSubmit, submittedPrompt]),
        attachmentNames: attachments.map((att) => att.name),
        attachmentCount: attachments.length,
        dispatchMode,
      });
    }
    const receiptTimer = onRefreshQueue
      ? window.setTimeout(() => {
          if (!confirmedInFlightRef.current.has(submitKey)) {
            setThreadSendReceiptForKey(submitKey, 'slow');
          }
        }, 5000)
      : undefined;
    try {
      const result = await onSubmit({
        dispatchMode,
        ...(steerIntent ? { steerIntent } : {}),
        ...(backgroundLaunch ? { backgroundLaunch: true } : {}),
        promptOverride: effectivePromptForSubmit,
        ...(effectiveGoalOverride ? { goalOverride: effectiveGoalOverride } : {}),
        ...(pendingCrossHarness && pendingHarness
          ? {
              targetHarness: pendingHarness,
              targetChannelId: pendingChannelId ?? null,
              targetModel: pendingModel || undefined,
              targetEffort: pendingEffort || undefined,
            }
          : {}),
      });

      setThreadSendReceiptForKey(submitKey);
      if (result !== false) {
        if (submittedPrompt || submittedChips.length > 0) {
          recordPromptHistory({
            threadKey: submitKey,
            prompt: submittedPrompt,
            chips: submittedChips,
          });
        }
        setHistoryIdx(null);

        if (pendingCrossHarness) {
          setPendingHarness(null);
          setPendingChannelId(undefined);
          setPendingModel('');
          setPendingEffort('');
        }
      }
    } catch (err) {
      const status = err instanceof ApiError ? err.status : undefined;
      if (confirmedInFlightRef.current.has(submitKey)) {
        setThreadSendReceiptForKey(submitKey);
      } else if (onRefreshQueue && status !== undefined && [0, 408, 502, 503, 504].includes(status)) {
        if (!browserOffline && visibleThreadKeyRef.current === submitKey && reconcileSendStatusRef.current) {
          void reconcileSendReceipt(submitKey);
        } else {
          setThreadSendReceiptForKey(submitKey, 'unknown');
        }
      } else if (err instanceof ApiError && status === 429 && err.retryAfterMs) {
        deferForRateLimit(err.retryAfterMs);
      } else {
        setThreadSendReceiptForKey(submitKey);
        if (visibleThreadKeyRef.current === submitKey) onError(formatUiError(err, '发送失败，请检查网络连接后重试'));
      }
    } finally {
      if (receiptTimer !== undefined) window.clearTimeout(receiptTimer);
      unmarkSendInFlight(submitKey);
      confirmedInFlightRef.current.delete(submitKey);
      submitLockRef.current = false;
      setLocalSubmittingMode(null);
    }
  }

  function handleComposerKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    // Guard against both standard IME composition AND Safari's post-compositionend Enter/Esc/Tab burst
    const recentlyEndedIme =
      (e.key === 'Enter' || e.key === 'Escape' || e.key === 'Tab') &&
      lastCompositionEndAtRef.current > 0 &&
      performance.now() - lastCompositionEndAtRef.current < 50;
    if (e.nativeEvent.isComposing || e.keyCode === 229 || isComposingRef.current || recentlyEndedIme) {
      return;
    }
    const mod = e.metaKey || e.ctrlKey;

    // 1. Mod+Shift+V: arm 1s force-inline paste bypass (do NOT preventDefault so browser pastes)
    if (mod && e.shiftKey && e.key.toLowerCase() === 'v') {
      forceInlinePasteUntilRef.current = Date.now() + 1000;
      return;
    }

    // 1b. Mod+Shift+M: open / toggle ModelPicker
    if (mod && e.shiftKey && e.key.toLowerCase() === 'm') {
      e.preventDefault();
      e.stopPropagation();
      if (!editingQueueId) setModelPickerOpen((v) => !v);
      return;
    }

    // 1c. Mod+Shift+D: toggle voice dictation
    if (mod && e.shiftKey && e.key.toLowerCase() === 'd') {
      e.preventDefault();
      e.stopPropagation();
      toggleVoiceDictation();
      return;
    }

    // 1d. Mod+Shift+E: cycle reasoning effort (T3 Code shortcut)
    if (mod && e.shiftKey && e.key.toLowerCase() === 'e') {
      e.preventDefault();
      e.stopPropagation();
      cycleEffortInternal();
      return;
    }

    // 1e. Mod+Shift+A: cycle permission level (T3 Code shortcut)
    if (mod && e.shiftKey && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      e.stopPropagation();
      cyclePermissionInternal();
      return;
    }

    // 2. Cmd+S / Ctrl+S draft stash / restore
    if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      e.stopPropagation();
      toggleDraftStash();
      return;
    }

    // 3. Dismiss ANY open completion popover on Escape (even when match list is empty)
    if (e.key === 'Escape' && hasCompletionPopover && triggerKey) {
      e.preventDefault();
      e.stopPropagation();
      setDismissedTriggerKey(triggerKey);
      if (atToken) setRemoteFileHits(null);
      return;
    }

    // 3a-empty. Prevent accidental Enter submission on an unmatched `/` command typo
    if (
      activeTrigger?.trigger === '/' &&
      slashMatches.length === 0 &&
      e.key === 'Enter' &&
      !e.shiftKey &&
      !mod
    ) {
      const warnKey = `${activeTrigger.trigger}:${activeTrigger.query}`;
      if (unmatchedEnterWarnKey !== warnKey) {
        e.preventDefault();
        setUnmatchedEnterWarnKey(warnKey);
        onNotice(`未匹配到「/${activeTrigger.query}」命令；按 Esc 关闭补全，或再按一次回车直接作为普通消息发送`);
        return;
      }
      setUnmatchedEnterWarnKey(null);
    }

    // 3a. Popover navigation: `/` Slash & Skills
    if (slashMatches.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setPopoverIdx((i) => (i + 1) % slashMatches.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setPopoverIdx((i) => (i - 1 + slashMatches.length) % slashMatches.length);
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || (e.key === 'Tab' && !e.shiftKey)) {
        e.preventDefault();
        applySlashEntry(slashMatches[popoverIdx] ?? slashMatches[0]!);
        return;
      }
    }

    // 3b. Popover navigation: `$` Skills
    if (dollarSkillMatches.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setPopoverIdx((i) => (i + 1) % dollarSkillMatches.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setPopoverIdx((i) => (i - 1 + dollarSkillMatches.length) % dollarSkillMatches.length);
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || (e.key === 'Tab' && !e.shiftKey)) {
        e.preventDefault();
        applySkillChip(dollarSkillMatches[popoverIdx] ?? dollarSkillMatches[0]!);
        return;
      }
    }

    // 3c. Popover navigation: `@` folders / files / threads
    if (atItems.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setPopoverIdx((i) => (i + 1) % atItems.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setPopoverIdx((i) => (i - 1 + atItems.length) % atItems.length);
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || (e.key === 'Tab' && !e.shiftKey)) {
        e.preventDefault();
        applyAtMention(atItems[popoverIdx] ?? atItems[0]!);
        return;
      }
    }

    // 3c-edit. Pull-Into-Composer Queue Edit Mode shortcuts (Escape cancel, Enter save, Cmd/Ctrl+Enter save & steer)
    if (editingQueueId) {
      if (e.key === 'Escape' && !mod && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        if (discardQueueEdit) setDiscardQueueEdit(false);
        else cancelEditQueueItem();
        return;
      }
      const finePointerEdit = isFinePointerDevice();
      const isModEnterEdit = mod && e.key === 'Enter';
      const isPlainEnterEdit =
        finePointerEdit && e.key === 'Enter' && !e.shiftKey && !e.altKey && !mod;
      if (isModEnterEdit) {
        e.preventDefault();
        e.stopPropagation();
        const liveText = textareaRef.current?.value ?? promptRef.current;
        const canSteerEdited =
          canSteerQueueEdit && !isNonSteerableSlashPrompt(liveText);
        void commitEditQueueItem(canSteerEdited);
        return;
      }
      if (isPlainEnterEdit) {
        e.preventDefault();
        e.stopPropagation();
        void commitEditQueueItem(false);
        return;
      }
    }

    const getPromotableHead = () => {
      if (composerMode !== 'task' || editingQueueId || busy || isWaitingApproval || sendBlocked) return null;
      const head = userQueueItems[0];
      if (!head) return null;
      if (isRunning && isNonSteerableSlashPrompt(head.prompt)) return null;
      return head;
    };

    // 3d. Global Mod+Shift+Enter (or Mod+Enter on empty composer) immediately promotes queue head #1
    if (!editingQueueId && mod && e.key === 'Enter') {
      const composerEmpty = !prompt.trim() && chips.length === 0 && attachments.length === 0;
      if (e.shiftKey || composerEmpty) {
        const head = getPromotableHead();
        if (head) {
          e.preventDefault();
          e.stopPropagation();
          if (isHostOffline || (isRunning && !runningSteerIntent)) {
            onNotice(queueOnlyHint);
            return;
          }
          if (isRunning && runningSteerIntent === 'interrupt_and_resume') {
            if (!interruptSendConfirm.armed || interruptHeadIdRef.current !== head.id) {
              interruptHeadIdRef.current = head.id;
              interruptSendConfirm.arm();
              onNotice('再次按下快捷键，确认中断并发送队首');
              return;
            }
            interruptSendConfirm.disarm();
          }
          const intent = isRunning ? runningSteerIntent : 'send_when_idle';
          if (!intent) return;
          void onPromoteQueueItem(head.id, intent).catch((err) => onError(formatUiError(err, '发送队首失败')));
          return;
        }
      }
    }

    // 3e. Escape cancels pendingContextConfirm first, exits bare `!` shell mode, or triggers Esc×2 rewind
    if (e.key === 'Escape' && !mod && !e.altKey && !e.shiftKey) {
      if (pendingContextConfirm) {
        e.preventDefault();
        e.stopPropagation();
        clearContextConfirm();
        return;
      }
      if (shellMode && (prompt.trim() === '!' || prompt.trim() === '！')) {
        e.preventDefault();
        syncPromptAndCaret('', 0);
        return;
      }
      if (
        historyIdx === null &&
        !prompt &&
        chips.length === 0 &&
        attachments.length === 0 &&
        onEditLastUserMessage &&
        composerMode !== 'new'
      ) {
        const now = Date.now();
        if (now - lastEmptyEscAtRef.current <= 450) {
          e.preventDefault();
          lastEmptyEscAtRef.current = 0;
          onEditLastUserMessage();
          return;
        }
        lastEmptyEscAtRef.current = now;
        onNotice('再按一次 Esc 回退并重编上一条消息');
        return;
      }
    }

    const selStart = e.currentTarget.selectionStart ?? 0;
    const selEnd = e.currentTarget.selectionEnd ?? 0;
    const noSelection = selStart === selEnd;
    const caretAtStart = selStart === 0 && selEnd === 0;

    // 4. Alt+ArrowUp (⌥↑) ONLY at caret index 0 pulls latest queued follow-up into Composer (never hijacks mid-draft paragraph movement)
    if (
      !editingQueueId &&
      e.altKey &&
      !mod &&
      !e.shiftKey &&
      e.key === 'ArrowUp' &&
      composerMode === 'task' &&
      userQueueItems.length > 0 &&
      caretAtStart
    ) {
      e.preventDefault();
      const latest = userQueueItems[userQueueItems.length - 1];
      if (latest) {
        beginEditQueueItem(latest);
      }
      return;
    }

    // 5. Prompt history recall (`ArrowUp` on logical line 1 / `ArrowDown` on logical last line / `Escape`)
    if (!editingQueueId && !e.altKey && !e.shiftKey && !mod && noSelection) {
      const onFirstLine = !prompt.slice(0, selStart).includes('\n');
      const onLastLine = !prompt.slice(selStart).includes('\n');

      if (e.key === 'ArrowUp' && onFirstLine && (prompt.length === 0 || historyIdx !== null)) {
        const entries = getHistoryForThread(threadKey);
        if (entries.length > 0) {
          e.preventDefault();
          if (historyIdx === null) {
            preRecallDraftRef.current = { prompt, chips };
          }
          const nextIdx = stepHistoryIndex(historyIdx, 'up', entries.length);
          if (nextIdx !== null && entries[nextIdx]) {
            const target = entries[nextIdx]!;
            setHistoryIdx(nextIdx);
            onChangeChips(target.chips);
            syncPromptAndCaret(target.prompt, 0, { preserveUndo: false });
          }
          return;
        }
      }

      if (e.key === 'ArrowDown' && historyIdx !== null && onLastLine) {
        const entries = getHistoryForThread(threadKey);
        e.preventDefault();
        const nextIdx = stepHistoryIndex(historyIdx, 'down', entries.length);
        if (nextIdx === null) {
          const restored = preRecallDraftRef.current;
          setHistoryIdx(null);
          onChangeChips(restored.chips);
          syncPromptAndCaret(restored.prompt, restored.prompt.length, { preserveUndo: false });
        } else if (entries[nextIdx]) {
          const target = entries[nextIdx]!;
          setHistoryIdx(nextIdx);
          onChangeChips(target.chips);
          syncPromptAndCaret(target.prompt, target.prompt.length, { preserveUndo: false });
        }
        return;
      }

      if (e.key === 'Escape' && historyIdx !== null) {
        e.preventDefault();
        e.stopPropagation();
        const restored = preRecallDraftRef.current;
        setHistoryIdx(null);
        onChangeChips(restored.chips);
        syncPromptAndCaret(restored.prompt, restored.prompt.length, { preserveUndo: false });
        return;
      }
    }

    // 6. Enter / Mod+Enter submit
    // On touch/coarse-pointer devices, plain Enter inserts a newline (soft keyboards have no Shift key).
    const finePointer = isFinePointerDevice();
    const isModEnter = mod && !e.shiftKey && e.key === 'Enter';
    const isPlainEnter = finePointer && e.key === 'Enter' && !e.shiftKey && !e.altKey && !mod;
    if (isPlainEnter || isModEnter) {
      e.preventDefault();
      const dispatchMode = resolveSubmitDispatchMode({
        composerMode,
        isRunning,
        isModEnter,
        pendingCrossHarness,
        runningEnterMode,
      });
      const backgroundLaunch = shouldBackgroundLaunchNewThread({ composerMode, isModEnter });
      void dispatchSubmit(dispatchMode, backgroundLaunch);
    }
  }

  function handleModelPickerSelect(
    nextHarness: HarnessKind,
    nextModel: string,
    nextEffort: string,
    nextChannelId?: string | null,
  ) {
    const normChannelId = nextChannelId ?? null;
    if (recoveryPickerOverride) {
      const override = recoveryPickerOverride;
      setRecoveryPickerOverride(null);
      void override.onPicked(nextHarness, nextModel, nextEffort, normChannelId);
      return;
    }
    if (composerMode === 'new') {
      if (nextHarness !== currentHarness || normChannelId !== (currentChannelId ?? null)) {
        onChangeDraftHarness(nextHarness, nextModel, nextEffort, normChannelId);
      } else {
        onChangeModel(nextModel, nextEffort);
      }
      return;
    }
    if ((composerMode === 'task' && activeTask) || composerMode === 'external') {
      const baseHarness = composerMode === 'task' && activeTask ? activeTask.harness : currentHarness;
      const baseChannelId =
        composerMode === 'task' && activeTask
          ? (activeTask.channelId ?? null)
          : (currentChannelId ?? null);
      if (nextHarness === baseHarness && normChannelId === baseChannelId) {
        setPendingHarness(null);
        setPendingChannelId(undefined);
        setPendingModel('');
        setPendingEffort('');
        onChangeModel(nextModel, nextEffort);
      } else {
        // Unified Harness Switch (1.A): whether idle or running, immediately interrupt/pause + handoff
        // and enter clean Standby in the new harness waiting for the next task.
        setPendingHarness(null);
        setPendingChannelId(undefined);
        setPendingModel('');
        setPendingEffort('');
        void onImmediateSwitchHarness(nextHarness, nextModel, nextEffort, normChannelId);
      }
      return;
    }
    onChangeModel(nextModel, nextEffort);
  }

  const [dockedQuestionCollapsed, setDockedQuestionCollapsed] = useState(false);

  const hasDraftContent = Boolean(prompt.trim() || attachments.length > 0 || chips.length > 0);
  const showRunningActions =
    (isRunning || isWaitingApproval) && !editingQueueId && !pendingCrossHarness && !shellMode && (hasDraftContent || isComposing);
  const isCompactBar = barWidth < 680;
  const isNarrowBar = barWidth < 560;
  const showShortcutStrip = !isMobileTouch && !isNarrowBar;
  const useToolsForModes = isMobileTouch || isNarrowBar;
  const showDirectoryControls = composerMode === 'new' && Boolean(activeProjectId);
  const moveCtxRingToOverflow = !isMobileTouch && isNarrowBar && showRunningActions;
  const isMultiParallel = composerMode === 'new' && parallelChoices.length > 1;
  const showBaseBranch =
    composerMode === 'new' &&
    Boolean(activeProjectId) &&
    (draftMode === 'worktree' || isMultiParallel) &&
    Boolean(onChangeDraftBaseBranch);

  const attachControl = (
    <>
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*,.txt,.md,.json,.ts,.tsx,.js,.jsx,.mjs,.cjs,.py,.go,.rs,.yaml,.yml,.css,.html,.xml,.sql,.sh,.zsh,.bash,.ps1,.toml,.ini,.log,.csv,.diff,.patch,.pdf"
        multiple
        style={{ display: 'none' }}
        onChange={handleAttachFile}
      />
      <button
        type="button"
        className="cc-mini-btn v5-icon-pill-btn cc-add-attachment"
        data-tip="上传截图或文件"
        data-kbd={formatShortcutForOs('⌘V')}
        aria-label="添加附件"
        onClick={() => fileInputRef.current?.click()}
      >
        <PaperclipIcon size={16} />
      </button>
    </>
  );

  const directoryControls = (
    <>
      {showDirectoryControls && (
        <StudioSelect
          variant="inline"
          value={isMultiParallel ? 'worktree' : draftMode}
          disabled={isMultiParallel}
          onChange={(val) => onChangeDraftMode(val as WorktreeMode)}
          ariaLabel="目录模式"
          title={isMultiParallel ? '并行多模型模式固定使用隔离 Worktree' : '选择目录模式'}
          options={[
            { value: 'worktree', label: '隔离 Worktree' },
            { value: 'main_dir', label: '主目录直写' },
          ]}
        />
      )}

      {showBaseBranch && onChangeDraftBaseBranch && (
        <BaseBranchPicker
          projectId={activeProjectId}
          value={draftBaseBranch}
          onChange={onChangeDraftBaseBranch}
        />
      )}

    </>
  );

  const secondaryControls = (
    <>
      {onTogglePlanMode && (
        <button
          type="button"
          className={`cc-mini-btn v3-plan-mode-btn cc-composer-plan-pill ${planMode ? 'active' : ''}`}
          aria-pressed={planMode}
          aria-label={planMode ? '关闭计划模式' : '开启计划模式'}
          data-tip={planMode ? '计划模式已开启（点击关闭）' : '开启计划模式（先规划后改）'}
          disabled={Boolean(editingQueueId)}
          onClick={onTogglePlanMode}
        >
          <PlanChecksIcon size={15} />
          {!isCompactBar && <span>计划</span>}
        </button>
      )}

      <button
        type="button"
        className={`cc-mini-btn v3-goal-mode-btn cc-composer-goal-pill ${isGoalModeHighlighted ? 'active' : ''}`}
        aria-pressed={isGoalModeHighlighted}
        aria-label={isGoalModeHighlighted ? '目标模式已开启' : '开启目标模式'}
        data-tip={
          activeTaskGoal
            ? `目标模式（${activeTaskGoal.status} · 第 ${activeTaskGoal.currentIteration}/${activeTaskGoal.maxIterations} 轮）— 点击展开验收清单`
            : effectiveDraftGoal.enabled
              ? '目标模式已开启：发送指令后自动持续推进直至验证通过（点击关闭）'
              : '开启目标模式（Goal Mode 2.0：结构化验收清单 + 0 延迟续跑 + 硬验证门禁）'
        }
        disabled={Boolean(editingQueueId)}
        onClick={handleGoalToolbarPillClick}
      >
        <TargetIcon size={16} />
        {!isCompactBar && (
          <span>
            {activeTaskGoal
              ? `${activeTaskGoal.acceptanceCriteria.filter((c) => c.passes).length}/${activeTaskGoal.acceptanceCriteria.length}`
              : '目标'}
          </span>
        )}
      </button>
    </>
  );

  const renderDesktopStashPopover = () =>
    stashMenuOpen &&
    stashes.length > 0 &&
    !stashUseSheet && (
      <div
        ref={stashPopoverRef}
        className={`v3-stash-popover${stashDesktopPos ? ' is-fixed-clamped' : ''}`}
        style={
          stashDesktopPos
            ? {
                left: `${stashDesktopPos.left}px`,
                bottom: `${stashDesktopPos.bottom}px`,
                maxHeight: `${stashDesktopPos.maxHeight}px`,
              }
            : undefined
        }
        role="dialog"
        aria-label="多槽位草稿暂存栈"
      >
        <div className="v3-stash-popover-head">
          <span>暂存草稿栈 ({stashes.length})</span>
          <button
            type="button"
            className={`cc-mini-btn ${clearStashConfirm.armed ? 'v3-inline-confirm-danger' : ''}`}
            onClick={() => clearStashConfirm.trigger(handleClearAllStashes)}
          >
            {clearStashConfirm.armed ? '确认清空？' : '清空全部'}
          </button>
        </div>
        <div className="v3-stash-popover-list">
          {stashes.map((entry) => (
            <div key={entry.id} className="v3-stash-slot-row">
              <button
                type="button"
                className="v3-stash-slot-main"
                onClick={() => pickStashEntryById(entry.id)}
              >
                <span className="v3-stash-slot-preview">
                  {entry.prompt.trim().replace(/\s+/g, ' ').slice(0, 56) || '（仅引用 Chips）'}
                </span>
                <span className="v3-stash-slot-meta mono">
                  {entry.chips.length > 0 ? `${entry.chips.length} 引用 · ` : ''}
                  {new Date(entry.savedAt).toLocaleTimeString('zh-CN', {
                    hour: '2-digit',
                    minute: '2-digit',
                    hour12: false,
                  })}
                </span>
              </button>
              <button
                type="button"
                className="v3-stash-slot-del"
                aria-label="删除该暂存草稿"
                title="删除此条暂存"
                onClick={() => {
                  const next = deleteThreadStashById(threadKey, entry.id);
                  setStashes(next);
                  if (next.length === 0) closeStashMenu(true, { skipStashTrigger: true });
                }}
              >
                <CloseIcon size={11} />
              </button>
            </div>
          ))}
        </div>
      </div>
    );

  const promptLineCount = useMemo(() => (prompt ? prompt.split('\n').length : 0), [prompt]);
  const isLongPrompt = prompt.length >= 1200 || promptLineCount >= 25;
  const isDeltaReturn = Boolean(
    pendingCrossHarness &&
      pendingHarness &&
      !pendingChannelId &&
      !(activeTask?.channelId) &&
      activeTaskPriorHarnesses.includes(pendingHarness),
  );
  const pendingChannel = useMemo(
    () => (pendingChannelId ? modelChannels.find((c) => c.id === pendingChannelId) ?? null : null),
    [pendingChannelId, modelChannels],
  );

  const activePopoverOptionId =
    showSlashPopover && slashMatches.length > 0
      ? `cc-pop-opt-slash-${popoverIdx}`
      : showDollarPopover && dollarSkillMatches.length > 0
        ? `cc-pop-opt-dollar-${popoverIdx}`
        : showAtPopover && atItems.length > 0
          ? `cc-pop-opt-at-${popoverIdx}`
          : undefined;

  const completionPopoversNode = (
    <>
      {/* Floating Dynamic `/` Built-in Workbench Commands & Local Skills Popover */}
      {showSlashPopover && (
        <div
          ref={completionPopoverRef}
          className="cc-composer-popover"
          data-escape-trap="true"
          role="listbox"
          aria-label="斜杠命令与本地 Skills"
        >
          <div className="cc-popover-head v3-popover-head-bar">
            <span>
              内置功能与本地 Skills ({slashMatches.length})
              {!isMobileTouch && ' · Enter / Tab 确认'}
            </span>
            <button
              type="button"
              className="cc-mini-btn"
              disabled={skillsRefreshing}
              onPointerDown={handleSubmitCtaPointerDown}
              onClick={() => {
                void handleRefreshSkills();
              }}
            >
              <RefreshIcon size={11} className={skillsRefreshing ? 'v3-spin-icon' : ''} />{' '}
              {skillsRefreshing ? '扫描中…' : '刷新'}
            </button>
          </div>
          {slashMatches.length === 0 ? (
            <div className="cc-popover-empty">
              <span>未找到匹配的内置功能或本地 Skill</span>
              <button
                type="button"
                className="cc-mini-btn"
                disabled={skillsRefreshing}
                onPointerDown={handleSubmitCtaPointerDown}
                onClick={() => void handleRefreshSkills()}
              >
                重新扫描 Skills
              </button>
            </div>
          ) : (
            slashMatches.map((item, idx) => {
              const prevSource = idx > 0 ? slashMatches[idx - 1]?.source : null;
              const groupLabel =
                item.source !== prevSource
                  ? item.source === 'workbench'
                    ? '内置工作台功能'
                    : item.source === 'project_skill'
                      ? '项目 Skills'
                      : item.source === 'builtin'
                        ? '内置提示词指令'
                        : '全局 Skills'
                  : null;
              const isAct = !isMobileTouch && idx === popoverIdx;
              return (
                <div key={`${item.source}:${item.trigger}`} className="cc-popover-entry-wrap">
                  {groupLabel && <div className="cc-popover-group-label">{groupLabel}</div>}
                  <button
                    id={`cc-pop-opt-slash-${idx}`}
                    type="button"
                    role="option"
                    aria-selected={isAct}
                    className={`cc-popover-row ${isAct ? 'active' : ''}`}
                    onPointerEnter={(e) => {
                      if (e.pointerType === 'mouse') setPopoverIdx(idx);
                    }}
                    onPointerDown={handleSubmitCtaPointerDown}
                    onClick={() => {
                      applySlashEntry(item);
                    }}
                  >
                    <span className="v3-popover-left">
                      <span className="mono" style={{ color: 'var(--blue)', fontWeight: 600 }}>
                        {item.trigger}
                      </span>
                      <span className={`v3-skill-src-tag src-${item.source}`}>
                        {skillSourceLabel(item.source)}
                      </span>
                      {'argumentHint' in item && item.argumentHint && (
                        <span className="v3-popover-arghint" title={item.argumentHint}>
                          [{item.argumentHint}]
                        </span>
                      )}
                    </span>
                    <span className="v3-popover-desc">{item.description}</span>
                  </button>
                </div>
              );
            })
          )}
        </div>
      )}

      {/* Floating Dynamic `$` Skills Popover (mid-sentence or start — always gives empty/refresh affordance) */}
      {showDollarPopover && (
        <div
          ref={completionPopoverRef}
          className="cc-composer-popover"
          data-escape-trap="true"
          role="listbox"
          aria-label="插入 Skill Chip"
        >
          <div className="cc-popover-head v3-popover-head-bar">
            <span>
              $ 本地 Skills ({dollarSkillMatches.length})
              {!isMobileTouch && ' · Enter / Tab 插入'}
            </span>
            <button
              type="button"
              className="cc-mini-btn"
              disabled={skillsRefreshing}
              onPointerDown={handleSubmitCtaPointerDown}
              onClick={() => {
                void handleRefreshSkills();
              }}
            >
              <RefreshIcon size={11} className={skillsRefreshing ? 'v3-spin-icon' : ''} />{' '}
              {skillsRefreshing ? '扫描中…' : '刷新'}
            </button>
          </div>
          {dollarSkillMatches.length === 0 ? (
            <div className="cc-popover-empty">
              <span>
                {skills.length === 0
                  ? '暂未加载本地 Skills（可点击右侧扫描宿主机技能目录）'
                  : '未找到匹配的本地 Skill'}
              </span>
              <button
                type="button"
                className="cc-mini-btn"
                disabled={skillsRefreshing}
                onPointerDown={handleSubmitCtaPointerDown}
                onClick={() => void handleRefreshSkills()}
              >
                立即扫描 Skills
              </button>
            </div>
          ) : (
            dollarSkillMatches.map((item, idx) => {
              const prevSource = idx > 0 ? dollarSkillMatches[idx - 1]?.source : null;
              const groupLabel =
                item.source !== prevSource
                  ? item.source === 'project_skill'
                    ? '项目 Skills'
                    : item.source === 'builtin'
                      ? '内置技能'
                      : '全局 Skills'
                  : null;
              const isAct = !isMobileTouch && idx === popoverIdx;
              return (
                <div key={`dollar:${item.source}:${item.name}`} className="cc-popover-entry-wrap">
                  {groupLabel && <div className="cc-popover-group-label">{groupLabel}</div>}
                  <button
                    id={`cc-pop-opt-dollar-${idx}`}
                    type="button"
                    role="option"
                    aria-selected={isAct}
                    className={`cc-popover-row ${isAct ? 'active' : ''}`}
                    onPointerEnter={(e) => {
                      if (e.pointerType === 'mouse') setPopoverIdx(idx);
                    }}
                    onPointerDown={handleSubmitCtaPointerDown}
                    onClick={() => {
                      applySkillChip(item);
                    }}
                  >
                    <span className="v3-popover-left">
                      <span className="mono" style={{ color: 'var(--blue)', fontWeight: 600 }}>
                        ${item.name}
                      </span>
                      <span className={`v3-skill-src-tag src-${item.source}`}>
                        {skillSourceLabel(item.source)}
                      </span>
                      {item.argumentHint && (
                        <span className="v3-popover-arghint" title={item.argumentHint}>
                          [{item.argumentHint}]
                        </span>
                      )}
                    </span>
                    <span className="v3-popover-desc">{item.description}</span>
                  </button>
                </div>
              );
            })
          )}
        </div>
      )}

      {/* Floating Live `@` Workspace Folders, Files & Recent Threads Popover */}
      {showAtPopover && atToken && (
        <div
          ref={completionPopoverRef}
          className="cc-composer-popover"
          data-escape-trap="true"
          role="listbox"
          aria-label="检索工作区目录、文件与会话"
        >
          <div className="cc-popover-head v3-popover-head-bar">
            <span>
              @ 引用目录、文件与会话 ({atItems.length}) · 已选 {chips.length}/12
              {!isMobileTouch && ' · Enter / Tab 插入 Chip'}
            </span>
            {searchingFiles && (
              <span className="mono" style={{ fontSize: 10.5, color: 'var(--dim)' }}>
                检索中…
              </span>
            )}
          </div>
          {fileSearchError && (
            <div className="cc-popover-empty" role="alert" style={{ color: 'var(--amber)', padding: '6px 10px' }}>
              <span>{fileSearchError}（当前仅展示已缓存目录与会话）</span>
            </div>
          )}
          {atItems.length === 0 ? (
            <div className="cc-popover-empty">
              <span>
                {searchingFiles
                  ? `正在检索「${atToken.query}」…`
                  : `未找到匹配「${atToken.query}」的文件、目录或会话`}
              </span>
            </div>
          ) : (
            atItems.map((item, idx) => {
              const isAct = !isMobileTouch && idx === popoverIdx;
              return (
                <button
                  id={`cc-pop-opt-at-${idx}`}
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={isAct}
                  className={`cc-popover-row ${isAct ? 'active' : ''}`}
                  onPointerEnter={(e) => {
                    if (e.pointerType === 'mouse') setPopoverIdx(idx);
                  }}
                  onPointerDown={handleSubmitCtaPointerDown}
                  onClick={() => {
                    applyAtMention(item);
                  }}
                >
                  <span className="v3-popover-left">
                    <span className="v3-skill-src-tag">
                      {item.kind === 'agent'
                        ? '专项 Agent'
                        : item.kind === 'folder'
                          ? '目录'
                          : item.kind === 'file'
                            ? '文件'
                            : '会话'}
                    </span>
                    <span className="mono" style={{ color: 'var(--ink)' }}>
                      {item.kind === 'folder'
                        ? `${item.value}/`
                        : item.kind === 'file'
                          ? item.value
                          : item.label}
                    </span>
                  </span>
                  {(item.kind === 'thread' || item.kind === 'agent') && item.sublabel && (
                    <span className="v3-popover-desc mono">{item.sublabel}</span>
                  )}
                </button>
              );
            })
          )}
        </div>
      )}
    </>
  );

  const hidePodForMobileQuestion = Boolean(
    isMobileTouch && dockedQuestion && onSubmitDockedQuestion && !dockedQuestionCollapsed,
  );

  const showQueueReceipt = browserOffline || (composerMode === 'task' && queueReconnectRequired) ||
    Boolean(currentSendReceipt || partialQueueSend) || isWaitingApproval ||
    (composerMode === 'task' && !queueReady && !activeQueueDraft);
  const queueCapability = showRunningActions && !pendingCrossHarness && !runningSteerIntent &&
    !editingQueueId && !showQueueReceipt && !isHostOffline && !shellMode ? (
      <span className="cc-composer-capability" role="status" title={queueOnlyHint}>
        <span aria-hidden="true">仅支持排队</span>
        <span className="cc-sr-only">{queueOnlyHint}</span>
      </span>
    ) : null;
  const contextUsageControl = composerMode === 'task' && contextUsage && !editingQueueId && !moveCtxRingToOverflow ? (
    <ContextUsageRing
      usage={contextUsage}
      taskId={activeTask?.id}
      busy={busy}
      onOpenUsageAnalytics={onOpenUsageAnalytics}
      onCompact={onResetContext ? () => armContextConfirm('compact') : undefined}
    />
  ) : null;

  return (
    <div
      ref={composerRootRef}
      className={`cc-ide-composer ${dragOver ? 'drag-over' : ''}`}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Integrated Top Lips docked seamlessly above Composer Pod */}
      <div className="cc-composer-lips">
      {topBannerSlot}
      {isHostOffline && (
        <div className="cc-composer-feedback-strip is-warn" role="status" aria-live="polite">
          <span className="cc-composer-feedback-body">
            <AlertCircleIcon size={13} style={{ flexShrink: 0 }} />
            <span>
              宿主机「{activeHost?.name}」当前离线
              {composerMode === 'task'
                ? '，发送的指令将暂存离线队列，待主机重连后自动执行'
                : '，重连前无法实时启动新会话'}
            </span>
          </span>
        </div>
      )}
      {isPlanReview && (
        <div className="cc-composer-feedback-strip is-notice" role="status" aria-live="polite">
          <span className="cc-composer-feedback-body">
            <PlanChecksIcon size={13} style={{ flexShrink: 0 }} />
            <span>当前会话等待确认执行计划，或直接在下方输入修改意见。</span>
          </span>
          {onOpenPlanApproval && (
            <button
              type="button"
              className="cc-mini-btn"
              onClick={onOpenPlanApproval}
            >
              查看并确认计划
            </button>
          )}
        </div>
      )}
      {isDictating && interimVoiceText && (
        <div className="cc-composer-feedback-strip is-busy" role="status" aria-live="polite">
          <span className="cc-composer-feedback-body">
            <MicIcon size={12} style={{ flexShrink: 0 }} />
            <span>识别中：{interimVoiceText}</span>
          </span>
        </div>
      )}
      {isMobileTouch && historyIdx !== null && (
        <div className="cc-composer-feedback-strip is-notice" role="region" aria-label="历史提示词导航">
          <span className="cc-composer-feedback-body mono">
            <ClockIcon size={12} style={{ flexShrink: 0 }} />
            <span>历史 #{historyIdx + 1}</span>
          </span>
          <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
            <button
              type="button"
              className="cc-mini-btn"
              disabled={historyIdx <= 0}
              onClick={() => {
                const entries = getHistoryForThread(threadKey);
                const nextIdx = stepHistoryIndex(historyIdx, 'up', entries.length);
                if (nextIdx !== null && entries[nextIdx]) {
                  setHistoryIdx(nextIdx);
                  onChangeChips(entries[nextIdx]!.chips);
                  syncPromptAndCaret(entries[nextIdx]!.prompt, entries[nextIdx]!.prompt.length, {
                    skipFocus: true,
                    preserveUndo: false,
                  });
                }
              }}
            >
              ‹ 更早
            </button>
            <button
              type="button"
              className="cc-mini-btn"
              onClick={() => {
                const entries = getHistoryForThread(threadKey);
                const nextIdx = stepHistoryIndex(historyIdx, 'down', entries.length);
                if (nextIdx === null) {
                  const restored = preRecallDraftRef.current;
                  setHistoryIdx(null);
                  onChangeChips(restored.chips);
                  syncPromptAndCaret(restored.prompt, restored.prompt.length, {
                    skipFocus: true,
                    preserveUndo: false,
                  });
                } else if (entries[nextIdx]) {
                  setHistoryIdx(nextIdx);
                  onChangeChips(entries[nextIdx]!.chips);
                  syncPromptAndCaret(entries[nextIdx]!.prompt, entries[nextIdx]!.prompt.length, {
                    skipFocus: true,
                    preserveUndo: false,
                  });
                }
              }}
            >
              较新 ›
            </button>
            <button
              type="button"
              className="cc-mini-btn"
              onClick={() => {
                const restored = preRecallDraftRef.current;
                setHistoryIdx(null);
                onChangeChips(restored.chips);
                syncPromptAndCaret(restored.prompt, restored.prompt.length, {
                  skipFocus: true,
                  preserveUndo: false,
                });
              }}
            >
              恢复原草稿
            </button>
          </div>
        </div>
      )}
      {feedbackError && (
        <div
          className="cc-composer-feedback-strip is-error"
          role="alert"
          aria-live="assertive"
        >
          <span className="cc-composer-feedback-body">
            <AlertCircleIcon size={13} style={{ flexShrink: 0 }} />
            <span>{feedbackError}</span>
          </span>
          <button
            type="button"
            className="cc-composer-feedback-close"
            aria-label="关闭错误提示"
            onClick={() => {
              if (onDismissFeedbackError) onDismissFeedbackError();
              else onError(null);
              textareaRef.current?.focus();
            }}
          >
            <CloseIcon size={12} />
          </button>
        </div>
      )}
      {effectiveBusy && busyLabel && (
        <div
          className="cc-composer-feedback-strip is-busy"
          role="status"
          aria-live="polite"
        >
          <span className="cc-composer-feedback-body">
            <span className="v3-spinner" style={{ width: 12, height: 12, flexShrink: 0 }} aria-hidden="true" />
            <span>{busyLabel}</span>
          </span>
        </div>
      )}
      {feedbackNotice && (
        <div
          className="cc-composer-feedback-strip is-notice"
          role="status"
          aria-live="polite"
        >
          <span className="cc-composer-feedback-body">
            <CheckIcon size={12} style={{ flexShrink: 0 }} />
            <span>{feedbackNotice}</span>
          </span>
          <button
            type="button"
            className="cc-composer-feedback-close"
            aria-label="关闭提示"
            onClick={() => onNotice(null)}
          >
            <CloseIcon size={12} />
          </button>
        </div>
      )}
      {/* Codex-style Docked Interactive Question Card (replaces generic Allow/Deny strip for user_question) */}
      {dockedQuestion && onSubmitDockedQuestion && (
        <DockedQuestionTray
          question={dockedQuestion}
          focusSignal={dockedQuestionFocusSignal}
          onSubmit={onSubmitDockedQuestion}
          onSkip={onSkipDockedQuestion}
          onOpenFilePath={onOpenFilePath}
          onJumpToBlock={onJumpToBlock}
          onCollapsedChange={setDockedQuestionCollapsed}
        />
      )}

      {/* Current Plan / Todo Progress Strip above Composer (Stage 6) */}
      {composerMode === 'task' &&
        activeTodos.length > 0 &&
        (isRunning || activeTodos.some((t) => t.status !== 'completed')) && (
          <div className="v3-composer-plan-strip" role="region" aria-label="当前执行计划进度">
            <button
              type="button"
              className="v3-composer-plan-head"
              aria-expanded={planStripExpanded}
              onClick={() => setPlanStripExpanded((v) => !v)}
            >
              <ChevronRightIcon size={11} className={`v3-chev-svg ${planStripExpanded ? 'open' : ''}`} />
              <span className="v3-composer-plan-label">
                <CheckIcon size={11} /> 计划 {activeTodos.filter((t) => t.status === 'completed').length}/{activeTodos.length}
              </span>
              {(() => {
                const active =
                  activeTodos.find((t) => t.status === 'in_progress') ??
                  activeTodos.find((t) => t.status !== 'completed');
                if (!active) return null;
                return (
                  <span className="v3-composer-plan-cur">
                    · {active.activeForm || active.content}
                  </span>
                );
              })()}
            </button>
            {planStripExpanded && (
              <ul className="v3-todo-list v3-composer-plan-list">
                {activeTodos.map((item, idx) => (
                  <li key={idx} className={`v3-todo-row status-${item.status}`}>
                    <span className="v3-todo-glyph mono" aria-hidden="true">
                      {item.status === 'completed' ? '✓' : item.status === 'in_progress' ? '◐' : '○'}
                    </span>
                    <span className="v3-todo-text">{item.content}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

      {/* Pending Approval Quick-Action Strip above Composer (Stage 3 — strictly excludes user_question) */}
      {(() => {
        const actionPendingApprovals = pendingApprovals.filter(
          (ap) => !isQuestionApproval(ap),
        );
        if (composerMode !== 'task' || actionPendingApprovals.length === 0) return null;
        const firstAp = actionPendingApprovals[0]!;
        const disposal = acceptanceDisposalCopy(firstAp);
        const isOptMergeApproval = firstAp.category === 'optimization_review';
        const approvalLabel = disposal ? '待确认处置' : isOptMergeApproval ? '待确认合入' : '待审批';
        const approvalSummary = disposal?.scope ?? firstAp.title;
        return (
          <div
            className={`v3-pending-approval-bar v3-security-surface ${approvalExpanded || disposal ? 'is-expanded' : ''}`}
            data-security-surface="true"
            role="region"
            aria-label="待审批快捷条"
          >
            <button
              type="button"
              className="v3-pending-approval-text-btn"
              aria-expanded={approvalExpanded}
              title={approvalSummary}
              onClick={() => setApprovalExpanded((v) => !v)}
            >
              <AlertCircleIcon size={13} style={{ flexShrink: 0 }} />
              <span className="v3-pending-approval-text">
                {approvalLabel} ({actionPendingApprovals.length})：{approvalSummary}
              </span>
            </button>
            {disposal && <div style={{ flex: '1 0 100%', color: 'var(--dim)' }}>{disposal.denialEffect}</div>}
            {approvalExpanded && (firstAp.commandText || firstAp.filePath) && (
              <pre className="v3-pending-approval-preview mono">
                {firstAp.commandText || firstAp.filePath}
              </pre>
            )}
            <div className="v3-pending-approval-actions">
              {onJumpToBlock && (!isMobileTouch || approvalExpanded) && (
                <button
                  type="button"
                  className="cc-mini-btn"
                  onClick={() => onJumpToBlock(`ap-${firstAp.id}`)}
                >
                  定位
                </button>
              )}
              {onDecideApproval && (
                <Button
                  type="button"
                  size="sm"
                  variant="danger"
                  loading={approvalBusyId === `${firstAp.id}:deny`}
                  loadingLabel={disposal || isOptMergeApproval ? '驳回中…' : '拒绝中…'}
                  disabled={approvalBusyId !== null}
                  onClick={async () => {
                    setApprovalBusyId(`${firstAp.id}:deny`);
                    try {
                      await onDecideApproval(firstAp.id, 'deny');
                      setApprovalExpanded(false);
                    } catch (err) {
                      onError(formatUiError(err, disposal ? '驳回处置失败，请重试' : isOptMergeApproval ? '驳回合入提案失败，请重试' : '拒绝审批失败，请重试'));
                    } finally {
                      setApprovalBusyId(null);
                    }
                  }}
                >
                  {disposal?.deny ?? (isOptMergeApproval ? '驳回丢弃' : '拒绝')}
                </Button>
              )}
              {onJumpToBlock && isMobileTouch && !approvalExpanded ? (
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  onClick={() => onJumpToBlock(`ap-${firstAp.id}`)}
                >
                  查看并审批
                </Button>
              ) : (
                onDecideApproval && (
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    loading={approvalBusyId === `${firstAp.id}:allow`}
                    loadingLabel={disposal ? '处置中…' : isOptMergeApproval ? '合入中…' : '允许中…'}
                    disabled={approvalBusyId !== null}
                    onClick={async () => {
                      setApprovalBusyId(`${firstAp.id}:allow`);
                      try {
                        await onDecideApproval(firstAp.id, 'allow_once');
                        setApprovalExpanded(false);
                      } catch (err) {
                        onError(formatUiError(err, disposal ? '批准处置失败，请重试' : isOptMergeApproval ? '批准合入失败，请重试' : '允许审批失败，请重试'));
                      } finally {
                        setApprovalBusyId(null);
                      }
                    }}
                  >
                    {disposal?.allow ?? (isOptMergeApproval ? '批准合入' : '允许本次')}
                  </Button>
                )
              )}
            </div>
          </div>
        );
      })()}

      {/* Running-Turn Cross-Harness / Cross-Channel Switch Preview Strip */}
      {isRunning && pendingCrossHarness && pendingHarness && activeTask && (
        <div className="v3-handoff-strip" role="status">
          <span className="v3-handoff-text">
            ⇄ 当前回合仍在运行 · 已预选切换至{' '}
            <strong className="mono">
              {pendingChannel
                ? `${pendingChannel.name} (${HARNESS_DISPLAY[pendingHarness] ?? pendingHarness})`
                : HARNESS_DISPLAY[pendingHarness] ?? pendingHarness}
            </strong>
            {pendingModel ? <span className="mono"> ({pendingModel})</span> : null}
            {isDeltaReturn ? '（增量回切）' : ''}
          </span>
          <div className="v3-handoff-actions">
            {onImmediateResumeHarness && (
              <button
                type="button"
                className="cc-mini-btn v3-error-primary-btn"
                disabled={busy || crossSwitchBusy !== null}
                onClick={async () => {
                  setCrossSwitchBusy('resume');
                  try {
                    await onImmediateResumeHarness(
                      pendingHarness,
                      pendingModel || resolvedModelCatalog.defaultModel,
                      pendingEffort || resolvedModelCatalog.defaultEffort,
                      pendingChannelId ?? null,
                    );
                    setPendingHarness(null);
                    setPendingChannelId(undefined);
                    setPendingModel('');
                    setPendingEffort('');
                  } catch (err) {
                    onError(formatUiError(err, '跨引擎断点续跑切换失败'));
                  } finally {
                    setCrossSwitchBusy(null);
                  }
                }}
              >
                {crossSwitchBusy === 'resume' ? '切换续跑中…' : '中断并从断点继续执行'}
              </button>
            )}
            <button
              type="button"
              className="cc-mini-btn"
              disabled={busy || crossSwitchBusy !== null}
              onClick={async () => {
                setCrossSwitchBusy('standby');
                try {
                  await onImmediateSwitchHarness(
                    pendingHarness,
                    pendingModel || resolvedModelCatalog.defaultModel,
                    pendingEffort || resolvedModelCatalog.defaultEffort,
                    pendingChannelId ?? null,
                  );
                  setPendingHarness(null);
                  setPendingChannelId(undefined);
                  setPendingModel('');
                  setPendingEffort('');
                } catch (err) {
                  onError(formatUiError(err, '跨引擎切换待命失败'));
                } finally {
                  setCrossSwitchBusy(null);
                }
              }}
            >
              {crossSwitchBusy === 'standby' ? '切换中…' : '中断并进入待命'}
            </button>
            <button
              type="button"
              className="cc-mini-btn"
              disabled={busy || crossSwitchBusy !== null}
              onClick={() => {
                setPendingHarness(null);
                setPendingChannelId(undefined);
                setPendingModel('');
                setPendingEffort('');
              }}
            >
              恢复原引擎
            </button>
          </div>
        </div>
      )}

      {/* Non-blocking inline confirmation banner for /compact and /clear */}
      {pendingContextConfirm && (
        <div className="v3-context-confirm-bar v3-security-surface" data-security-surface="true" role="status">
          <span>
            {pendingContextConfirm === 'compact'
              ? '确认执行 /compact？将生成 Portable Handoff 摘要并开启压缩后的新上下文。'
              : '确认执行 /clear？将开启全新空白模型上下文（历史时间线记录会保留）。'}
          </span>
          <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
            <Button
              type="button"
              size="sm"
              variant="primary"
              loading={effectiveBusy}
              loadingLabel="处理中…"
              disabled={effectiveBusy}
              onClick={async () => {
                const act = pendingContextConfirm;
                try {
                  await onResetContext?.(act);
                  clearContextConfirm();
                } catch (err) {
                  onError(formatUiError(err, act === 'compact' ? '压缩上下文失败' : '清空上下文失败'));
                }
                textareaRef.current?.focus();
              }}
            >
              {pendingContextConfirm === 'compact' ? '确认压缩' : '确认清空'}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={effectiveBusy}
              onClick={() => {
                clearContextConfirm();
                textareaRef.current?.focus();
              }}
            >
              {isMobileTouch ? '取消' : '取消 (Esc)'}
            </Button>
          </div>
        </div>
      )}

      {/* Multi-slot Stashed Draft Quick-Restore Pill (`Cmd+S` restore) */}
      {!editingQueueId && stashes.length > 0 && !prompt.trim() && chips.length === 0 && (
        <div className="v3-stash-pill">
          <span className="v3-stash-label" style={{ minWidth: 0, flex: '1 1 160px' }}>
            <ArchiveIcon size={12} style={{ flexShrink: 0 }} />
            <span
              style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
              title={stashes[0]!.prompt.trim() || '（仅引用 Chips）'}
            >
              已暂存 {stashes.length} 条草稿（最新：
              {stashes[0]!.prompt.trim()
                ? `${stashes[0]!.prompt.trim().slice(0, 38)}${stashes[0]!.prompt.trim().length > 38 ? '…' : ''}`
                : '（仅引用 Chips）'}
              {stashes[0]!.chips.length > 0 ? ` · ${stashes[0]!.chips.length} 引用` : ''}）
            </span>
          </span>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="cc-mini-btn" onClick={toggleDraftStash}>
              {isMobileTouch ? '恢复最新' : `恢复最新 (${formatShortcutForOs('⌘S')})`}
            </button>
            <button
              type="button"
              className="cc-mini-btn"
              onClick={() => {
                readLiveComposerDraft();
                if (stashUseSheet) closeOverflowMenu(false);
                if (stashMenuOpen) closeStashMenu(false);
                else setStashMenuOpen(true);
              }}
            >
              {stashes.length > 1 ? `全部 (${stashes.length})` : '查看全文'}
            </button>
            <button
              type="button"
              className={`cc-mini-btn ${clearStashConfirm.armed ? 'v3-inline-confirm-danger' : ''}`}
              onClick={() => clearStashConfirm.trigger(handleClearAllStashes)}
            >
              {clearStashConfirm.armed ? '确认清空？' : '清空'}
            </button>
          </div>
        </div>
      )}
      </div>

      {showDockedQueueTray && (
        <QueueTray
          key={threadKey}
          items={queueItems}
          busy={busy}
          isRunning={isRunning}
          isWaitingApproval={isWaitingApproval}
          runningSteerIntent={runningSteerIntent}
          hostOffline={isHostOffline}
          offline={browserOffline || queueReconnectRequired}
          editingItemId={editingQueueId}
          onEditInComposer={beginEditQueueItem}
          onCancelEdit={cancelEditQueueItem}
          onReorderIds={async (orderedIds) => {
            if (onReorderQueueIds) {
              await onReorderQueueIds(orderedIds);
              return;
            }
            if (onReorderQueueItems) {
              const currentIds = userQueueItems.map((it) => it.id);
              for (let i = 0; i < currentIds.length; i++) {
                if (currentIds[i] !== orderedIds[i]) {
                  const targetIdx = orderedIds.indexOf(currentIds[i]!);
                  if (targetIdx === i + 1) {
                    await onReorderQueueItems(i, 'down');
                  } else if (targetIdx === i - 1) {
                    await onReorderQueueItems(i, 'up');
                  }
                  break;
                }
              }
            }
          }}
          onMergeAll={async () => {
            await onMergeQueueItems?.();
          }}
          onClearAll={async () => {
            await onClearQueueItems?.();
          }}
          onPromote={onPromoteQueueItem}
          onCloseUnconfirmed={onCloseUnconfirmedQueueItem && (async (itemId) => {
            await onCloseUnconfirmedQueueItem(itemId);
            setPartialQueueSends((previous) => {
              if (previous[threadKey]?.itemId !== itemId) return previous;
              const next = { ...previous };
              delete next[threadKey];
              return next;
            });
          })}
          onDelete={onDeleteQueueItem}
          onResume={onResumeQueue}
          undoCount={undoQueueCount}
          onUndoRemove={onUndoQueueRemove}
        />
      )}
      <div className={`cc-composer-deck${hidePodForMobileQuestion ? ' is-question-collapsed' : ''}`}>
      <div className={`cc-composer-bar cc-composer-parameters${isMobileTouch ? ' is-touch is-narrow' : ''}`}>
          <div className="cc-composer-exec-group">
            <ModelPicker
              open={modelPickerOpen && !editingQueueId}
              disabled={Boolean(editingQueueId)}
              onOpenChange={(nextOpen) => {
                setModelPickerOpen(nextOpen);
                if (!nextOpen) setRecoveryPickerOverride(null);
              }}
              composerMode={composerMode}
              activeHost={activeHost}
              modelCatalogs={modelCatalogs}
              modelChannels={modelChannels}
              quotas={quotas}
              modelsRefreshing={modelsRefreshing}
              onRefreshModels={onRefreshModels}
              onProbeChannelModels={onProbeChannelModels}
              onOpenChannelSettings={onOpenChannelSettings}
              effectiveHarness={
                modelPickerOpen && recoveryPickerOverride
                  ? recoveryPickerOverride.harness
                  : effectiveHarness
              }
              effectiveChannelId={
                modelPickerOpen && recoveryPickerOverride
                  ? (recoveryPickerOverride.channelId ?? null)
                  : effectiveChannelId
              }
              effectiveModel={
                modelPickerOpen && recoveryPickerOverride
                  ? recoveryPickerOverride.model
                  : effectiveModel
              }
              effectiveEffort={
                modelPickerOpen && recoveryPickerOverride
                  ? recoveryPickerOverride.effort
                  : effectiveEffort
              }
              anchorEl={modelPickerOpen && recoveryPickerOverride ? (recoveryPickerOverride.anchorEl ?? null) : null}
              recoveryBannerText={
                modelPickerOpen && recoveryPickerOverride
                  ? (recoveryPickerOverride.bannerText ?? null)
                  : null
              }
              disableMultiSelect={Boolean(modelPickerOpen && recoveryPickerOverride)}
              pendingCrossHarness={pendingCrossHarness}
              parallelChoices={parallelChoices}
              onChangeParallelChoices={(next) => onChangeParallelChoices?.(next)}
              onSelectModel={handleModelPickerSelect}
              onChangeEffort={(nextEffort) => {
                if (modelPickerOpen && recoveryPickerOverride) {
                  setRecoveryPickerOverride((prev) =>
                    prev ? { ...prev, effort: nextEffort } : null,
                  );
                } else if (pendingCrossHarness) {
                  setPendingEffort(nextEffort);
                } else {
                  onChangeEffort(nextEffort);
                }
              }}
            />

            {(() => {
              if (isMobileTouch && isDictating) return null;
              return (
                <LocalPermissionPicker
                  value={currentPerm}
                  supportedModes={supportedPermModes}
                  defaultSettingLevel={defaultSettingPerm}
                  defaultSettingSource={defaultSettingSource}
                  userGlobalDefault={userGlobalDefaultPerm}
                  compact={isNarrowBar || isMobileTouch}
                  ultraCompact={!isMobileTouch && barWidth < 380}
                  disabled={Boolean(editingQueueId) || isReadOnlyRoleLocked}
                  disabledReason={
                    isReadOnlyRoleLocked ? '只读监督/蒸馏角色固定使用只读权限' : undefined
                  }
                  onChange={onChangePerm}
                  onSaveGlobalDefault={onSaveGlobalDefaultPerm}
                  onOpenSettings={onOpenPermissionSettings}
                />
              );
            })()}

            {!useToolsForModes && (
              <div className="cc-composer-mode-group">{secondaryControls}</div>
            )}
            {isMobileTouch && contextUsageControl && (
              <div className="cc-composer-context">{contextUsageControl}</div>
            )}
          </div>
      </div>
      {activeQueueDraft && (
        <div className="v3-composer-queue-edit-bar" role="status">
          {activeQueueDraft.pendingSave && (!savingQueueEdit || editWaitingThread === threadKey) ? (
            <div className="cc-queue-recovery">
              <strong>正在核对保存状态</strong>
              <span>修改和原草稿均已保留。</span>
              <div>
                <button type="button" className="cc-mini-btn" disabled={browserOffline || queueChecking || !onRefreshQueue}
                  onClick={() => void checkQueue()}>查询队列</button>
              </div>
            </div>
          ) : queueItemLeft ? (
            <div className="cc-queue-recovery">
              <strong>这条消息已离开队列</strong>
              <span>原草稿和本次修改均已保留。</span>
              <div>
                <button type="button" className="cc-mini-btn" onClick={stashQueueEdit}>保留为草稿</button>
                <button type="button" className="cc-mini-btn" onClick={() => restoreOriginalDraft(activeQueueDraft, true)}>返回原草稿</button>
              </div>
            </div>
          ) : queueItemChanged ? (
            <div className="cc-queue-recovery">
              <strong>排队消息在另一端有更新</strong>
              {currentQueueItem && <span className="cc-queue-latest-content">最新内容：{currentQueueItem.prompt}</span>}
              {currentQueueItem?.chips?.length ? <span>最新引用：{currentQueueItem.chips.map((chip) => chip.label).join('、')}</span> : null}
              <span>你的修改仍在输入框中。</span>
              <div>
                {currentQueueItem && <button type="button" className="cc-mini-btn" onClick={() => {
                  writeQueueDraft({ ...activeQueueDraft, baseline: { prompt: currentQueueItem.prompt, chips: currentQueueItem.chips ?? [] } });
                  setQueueConflictThread(null);
                }}>以此版本继续</button>}
                <button type="button" className="cc-mini-btn" onClick={stashQueueEdit}>保留为草稿</button>
              </div>
            </div>
          ) : discardQueueEdit ? (
            <div className="cc-queue-recovery">
              <strong>放弃本次修改？</strong>
              <div>
                <button type="button" className="cc-mini-btn" onClick={() => { setDiscardQueueEdit(false); textareaRef.current?.focus(); }}>继续编辑</button>
                <button type="button" className="cc-mini-btn" onClick={() => restoreOriginalDraft(activeQueueDraft)}>放弃修改</button>
              </div>
            </div>
          ) : (
            <span className="v3-composer-queue-edit-label">
              <strong>编辑排队第 {editingQueueIndex >= 0 ? editingQueueIndex + 1 : activeQueueDraft.position} 条</strong>
              <span>{queueReady ? '原草稿已暂存 · 保存后保持队列位置' : '正在同步队列'}</span>
            </span>
          )}
        </div>
      )}
      {localQueueDraft?.suspended && (
        <div className="cc-composer-queue-receipt cc-queue-recovery" role="status">
          <span>排队修改草稿已保留</span>
          <button type="button" className="cc-mini-btn" onClick={() => writeQueueDraft({ ...localQueueDraft, suspended: false })}>
            恢复排队修改
          </button>
        </div>
      )}
      {showQueueReceipt && (
        <div className="cc-composer-queue-receipt cc-queue-recovery" role="status">
          {browserOffline ? (
            <><strong>浏览器已离线</strong><span>草稿保留在本机，联网后会核对队列。</span></>
          ) : queueReconnectRequired && composerMode === 'task' ? (
            <><strong>连接已恢复，等待核对队列</strong><button type="button" className="cc-mini-btn" disabled={queueChecking} onClick={() => void checkQueue()}>查询队列</button></>
          ) : currentSendReceipt === 'rateLimited' ? (
            <><strong>请求过于频繁，草稿已保留</strong><span>可在 {new Date(rateLimitUntil[threadKey] ?? 0).toLocaleTimeString()} 后重试。</span></>
          ) : currentSendReceipt === 'slow' ? (
            <span>发送较慢，正在等待服务端响应…</span>
          ) : currentSendReceipt === 'checking' ? (
            <span>正在核对发送状态…</span>
          ) : currentSendReceipt === 'checked' ? (
            <>
              <strong>未在时间线或队列中找到上一条消息</strong>
              <span>草稿已保留，可直接重新发送。</span>
              <div>
                <button type="button" className="cc-mini-btn" disabled={queueChecking} onClick={() => void reconcileSendReceipt(threadKey)}>重新核对</button>
                <button type="button" className="cc-mini-btn" onClick={() => setThreadSendReceipt()}>关闭</button>
              </div>
            </>
          ) : currentSendReceipt ? (
            <>
              <strong>上次发送未收到回执</strong>
              <span>草稿已保留。请核对时间线和队列，确认后再发送。</span>
              <div>
                <button type="button" className="cc-mini-btn" disabled={queueChecking} onClick={() => void reconcileSendReceipt(threadKey)}>重新核对</button>
                <button type="button" className="cc-mini-btn" onClick={() => setThreadSendReceipt()}>直接继续</button>
              </div>
            </>
          ) : partialQueueSend ? (
            <>
              <strong>修改已保存，插队暂未确认</strong>
              <span>{savedPromotionPending
                ? '原草稿已恢复。请核对时间线，再从队列关闭待核对记录。'
                : '原草稿已恢复。可以单独核对并重试插队。'}</span>
              <div>
                <button type="button" className="cc-mini-btn" disabled={queueChecking} onClick={() => void checkQueue()}>查询队列</button>
                {!savedPromotionPending && canSteerQueueEdit && (
                  <button type="button" className="cc-mini-btn" disabled={queueChecking}
                    onClick={() => void retrySavedPromotion()}>重试插队</button>
                )}
                <button type="button" className="cc-mini-btn" onClick={() => setPartialQueueSend()}>关闭回执</button>
              </div>
            </>
          ) : isWaitingApproval ? (
            <><strong>当前回合等待审批</strong><span>可以加入队列，审批完成后再插队。</span></>
          ) : (
            <span>正在同步队列…</span>
          )}
        </div>
      )}
      {dragOver && (
        <div
          role="status"
          aria-live="polite"
          style={{
            padding: '6px 12px',
            fontSize: 12,
            fontWeight: 600,
            color: attachments.length >= 8 ? 'var(--red)' : 'var(--accent, var(--ink))',
            textAlign: 'center',
            borderBottom: '1px dashed var(--line)',
          }}
        >
          {attachments.length >= 8
            ? '附件已满 8/8，请先移除部分附件后再拖入'
            : `释放以添加附件（剩余 ${8 - attachments.length} 个槽位 · 单文件 ≤ 10 MB）`}
        </div>
      )}
      {completionPopoversNode}
      {/* Codex Desktop-style Leading `!` Shell Command Banner */}
      {shellMode && (
        <div className="cc-shell-mode-banner" role="status">
          <span className="cc-shell-mode-label">
            <TerminalIcon size={12} />
            <span>终端命令模式：按 ⏎ 发送至宿主机终端确认执行</span>
          </span>
          <button
            type="button"
            className="cc-mini-btn"
            onClick={() => {
              setShellModeBypassed(true);
              textareaRef.current?.focus();
            }}
          >
            按普通对话发送
          </button>
        </div>
      )}
      {/* Plan Mode Active Indicator Strip (Stage 7) */}
      {planMode && !editingQueueId && (
        <div className="v3-plan-mode-banner" role="status">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <CheckIcon size={12} /> 计划模式已开启：发送时将自动附加只读调研与分步规划约束
          </span>
          {onTogglePlanMode && (
            <button type="button" className="cc-mini-btn" onClick={onTogglePlanMode}>
              关闭
            </button>
          )}
        </div>
      )}

      {/* Goal Mode 2.0 Live HUD & Interactive Acceptance Criteria Configurator */}
      <GoalHudPanel
        composerMode={composerMode}
        taskId={activeTask?.id ?? null}
        taskGoal={activeTaskGoal}
        draftGoal={effectiveDraftGoal}
        busy={effectiveBusy}
        openConfigurator={goalConfiguratorOpen}
        onCloseConfigurator={() => setGoalConfiguratorOpen(false)}
        onChangeDraftGoal={setEffectiveDraftGoal}
        onGoalAction={onGoalAction}
      />

      {/* Long-Text Paste Indicator Bar (< 32 KiB inline drafts) */}
      {isLongPrompt && (
        <div className="cc-longtext-bar">
          <span className="mono cc-longtext-label">
            <FileTextIcon size={12} /> 长文本草稿 · {promptLineCount} 行 · {prompt.length.toLocaleString()} 字符
          </span>
          <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
            <button
              type="button"
              className="cc-mini-btn"
              onClick={() => setCompactLongText((v) => !v)}
            >
              {compactLongText ? '展开编辑' : '折叠紧凑框'}
            </button>
            <button
              type="button"
              className={`cc-mini-btn ${clearDraftConfirm.armed ? 'v3-inline-confirm-danger' : ''}`}
              onClick={() =>
                clearDraftConfirm.trigger(() => {
                  syncPromptAndCaret('', 0);
                  setCompactLongText(false);
                })
              }
            >
              {clearDraftConfirm.armed ? '确认清空？' : '清空'}
            </button>
          </div>
        </div>
      )}

      <div className={`cc-composer-pod${shellMode ? ' is-shell-mode' : ''}${editingQueueId ? ' is-editing-queue' : ''}`}>
      {/* Structured Context Chips Strip (`@file`, `folder`, `@会话`, `引用`, `回复`, `/skill`) */}
      {chips.length > 0 && (
        <div className="v3-chip-strip" aria-label="已附加结构化上下文引用">
          {chips.map((chip) => {
            const jumpBlockId =
              (chip.kind === 'quote' || chip.kind === 'reply') && chip.id.includes('::')
                ? chip.id.split('::')[1]
                : undefined;
            const icon =
              chip.kind === 'file'
                ? '@'
                : chip.kind === 'folder'
                  ? <FolderIcon size={11} />
                  : chip.kind === 'thread'
                    ? '◈'
                    : chip.kind === 'skill'
                      ? effectiveHarness === 'codex'
                        ? '$'
                        : '/'
                      : chip.kind === 'review_comment'
                        ? '✎'
                        : chip.kind === 'reply'
                          ? '↩'
                          : '❝';
            const isAcceptHandoffChip =
              chip.kind === 'thread' && chip.snippet === 'handoff:accept';
            return (
              <span
                key={chip.id}
                className={`v3-ctx-chip kind-${chip.kind} ${isAcceptHandoffChip ? 'is-handoff-accept' : ''}`}
                title={
                  jumpBlockId
                    ? `${chip.value || chip.label}\n（点击跳回原消息）`
                    : isAcceptHandoffChip
                      ? `完工后自动移交「${chip.label}」验收处置（通过即提交推送部署 · 最多 5 轮返工）`
                      : chip.value || chip.label
                }
              >
                {jumpBlockId && onJumpToBlock ? (
                  <button
                    type="button"
                    className="v3-ctx-chip-jump"
                    onClick={() => onJumpToBlock(jumpBlockId)}
                  >
                    <span className="v3-ctx-chip-icon">{icon}</span>
                    <span className="v3-ctx-chip-label mono">{chip.label}</span>
                  </button>
                ) : (
                  <>
                    <span className="v3-ctx-chip-icon">{icon}</span>
                    <span className="v3-ctx-chip-label mono">{chip.label}</span>
                  </>
                )}
                {chip.kind === 'thread' && chip.value !== 'auto' && (
                  <button
                    type="button"
                    className={`v3-ctx-chip-mode-btn ${isAcceptHandoffChip ? 'is-active' : ''}`}
                    title={
                      isAcceptHandoffChip
                        ? '当前：本轮完成后自动移交该会话验收并提交推送部署（点击切回仅引用）'
                        : '点击设为本轮完成后的自动验收处置会话'
                    }
                    onClick={() =>
                      onChangeChips((prev) =>
                        prev.map((c) =>
                          c.id === chip.id
                            ? {
                                ...c,
                                snippet: c.snippet === 'handoff:accept' ? undefined : 'handoff:accept',
                              }
                            : c,
                        ),
                      )
                    }
                  >
                    {isAcceptHandoffChip ? '✓完工验收' : '设为验收'}
                  </button>
                )}
                {chip.kind === 'thread' && chip.value === 'auto' && (
                  <span className="v3-ctx-chip-mode-badge">✓完工验收·部署</span>
                )}
                <button
                  type="button"
                  className="v3-ctx-chip-remove"
                  aria-label={`移除引用 ${chip.label}`}
                  onClick={() => {
                    onChangeChips((prev) => prev.filter((c) => c.id !== chip.id));
                    if (feedbackError && /最多可附加 12 个上下文引用/.test(feedbackError)) {
                      onError(null);
                    }
                    textareaRef.current?.focus();
                  }}
                >
                  ×
                </button>
              </span>
            );
          })}
        </div>
      )}

      {/* Attachment Thumbnail & Clickable Text Preview Tray */}
      {attachments.length > 0 && (
        <div className="cc-att-tray" aria-label="已附加文件与图片">
          {attachments.map((att) => {
            const canPreviewText = isPreviewableTextAttachment(att);
            return (
              <div key={att.id} className="cc-att-chip">
                {att.previewUrl ? (
                  brokenAttThumbIds[att.id] ? (
                    <span className="cc-att-thumb-btn" title={`图片预览不可用：${att.name}`}>
                      <PaperclipIcon size={13} />
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="cc-att-thumb-btn"
                      onClick={() => onZoomImage(att.previewUrl!, att.name)}
                      title={`点击预览：${att.name}`}
                    >
                      <img
                        src={att.previewUrl}
                        alt={att.name}
                        className="cc-att-thumb"
                        onError={() =>
                          setBrokenAttThumbIds((prev) => ({ ...prev, [att.id]: true }))
                        }
                      />
                    </button>
                  )
                ) : canPreviewText ? (
                  <button
                    type="button"
                    className="cc-att-text-trigger"
                    title={`点击预览文本附件：${att.name}`}
                    onClick={() => {
                      const decoded = decodeBase64Utf8(att.dataBase64);
                      setTextPreview({
                        name: att.name,
                        content: decoded || (att.size > 0 ? '（文本解码失败，可能包含非 UTF-8 字节）' : '（空文本）'),
                        onInsertInline:
                          decoded.length > 0
                            ? () => {
                                if (decoded.length > 32 * 1024) {
                                  onNotice('已将大段文本内容插回输入框（内容较长，建议以附件形式发送）');
                                }
                                onChangeAttachments((prev) => prev.filter((x) => x.id !== att.id));
                                const next = prompt ? `${prompt}\n${decoded}` : decoded;
                                syncPromptAndCaret(next, next.length);
                              }
                            : undefined,
                      });
                    }}
                  >
                    <FileTextIcon size={13} />
                    <div className="cc-att-meta">
                      <span className="mono cc-att-name">{att.name}</span>
                      <span className="mono cc-att-size">{formatShortBytes(att.size)} · 预览</span>
                    </div>
                  </button>
                ) : (
                  <>
                    <PaperclipIcon size={13} />
                    <div className="cc-att-meta">
                      <span className="mono cc-att-name" title={att.name}>
                        {att.name}
                      </span>
                      <span className="mono cc-att-size">
                        {formatShortBytes(att.size)} · 仅发送
                      </span>
                    </div>
                  </>
                )}
                {att.previewUrl && (
                  <div className="cc-att-meta">
                    <span className="mono cc-att-name" title={att.name}>
                      {att.name}
                    </span>
                    <span className="mono cc-att-size">
                      {brokenAttThumbIds[att.id] ? '预览不可用' : formatShortBytes(att.size)}
                    </span>
                  </div>
                )}
                <button
                  type="button"
                  className="cc-att-remove"
                  data-tip={`移除 ${att.name}`}
                  aria-label={`移除 ${att.name}`}
                  onClick={() => {
                    onChangeAttachments((prev) => prev.filter((x) => x.id !== att.id));
                    textareaRef.current?.focus();
                  }}
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* Textarea (ALWAYS first textarea in Workbench DOM when queue isn't inline-editing!) */}
      <textarea
        ref={textareaRef}
        className={`cc-composer-input ${compactLongText ? 'compact' : ''}`}
        enterKeyHint={isFinePointerDevice() ? 'send' : 'enter'}
        aria-autocomplete={hasCompletionPopover ? 'list' : undefined}
        aria-expanded={hasCompletionPopover ? true : undefined}
        aria-activedescendant={activePopoverOptionId}
        value={prompt}
        readOnly={savingQueueEdit}
        onCompositionStart={() => {
          isComposingRef.current = true;
          setIsComposing(true);
        }}
        onCompositionEnd={(e) => {
          isComposingRef.current = false;
          lastCompositionEndAtRef.current = performance.now();
          setIsComposing(false);
          const nextVal = e.currentTarget.value;
          if (nextVal !== prompt) {
            setHistoryIdx(null);
            setDismissedTriggerKey(null);
            onChangePrompt(nextVal);
            setCaretPos(e.currentTarget.selectionStart ?? nextVal.length);
          }
        }}
        onChange={(e) => {
          setHistoryIdx(null);
          setDismissedTriggerKey(null);
          setUnmatchedEnterWarnKey(null);
          if (feedbackError && /请先输入|不能为空/.test(feedbackError)) {
            onError(null);
          }
          onChangePrompt(e.target.value);
          setCaretPos(e.target.selectionStart ?? e.target.value.length);
        }}
        onSelect={(e) => {
          if (pendingCaretRef.current) return;
          setCaretPos(e.currentTarget.selectionStart ?? prompt.length);
        }}
        onClick={(e) => {
          if (pendingCaretRef.current) return;
          setCaretPos(e.currentTarget.selectionStart ?? prompt.length);
        }}
        onKeyUp={(e) => {
          if (pendingCaretRef.current) return;
          setCaretPos(e.currentTarget.selectionStart ?? prompt.length);
        }}
        onPaste={handlePaste}
        onKeyDown={handleComposerKeyDown}
        placeholder={(() => {
          const activeSkillChip = chips.find((c) => c.kind === 'skill');
          if (activeSkillChip) {
            const matchedSkill = skills.find(
              (s) =>
                (s.name || s.trigger.replace(/^[/\$]+/, '')).toLowerCase() ===
                (activeSkillChip.value || activeSkillChip.label).toLowerCase(),
            );
            const skillKey = (activeSkillChip.value || activeSkillChip.label).toLowerCase();
            const hint =
              matchedSkill?.argumentHint ||
              (skillKey === 'handoff'
                ? '下一会话将聚焦什么目标？（选填）'
                : skillKey === 'learn'
                  ? '想沉淀哪条纠正经验、规范或排障流程？（选填，留空自动提炼本会话经验）'
                  : '');
            if (hint) {
              return `${activeSkillChip.label} 参数：${hint}（直接按 ⏎ 执行）`;
            }
          }
          if (editingQueueId) {
            return '修改排队指令内容（⏎ 保存修改 · Esc 取消）…';
          }
          if (composerMode === 'task' && activeTask?.stagedSwitch) {
            return `已切至 ${HARNESS_DISPLAY[activeTask.harness] ?? activeTask.harness}（携带当前 Worktree + Handoff），输入新任务回车继续…`;
          }
          if (isRunning && !pendingCrossHarness) {
            return 'AI 运行中：输入后续指令…';
          }
          return '描述你想做的事…';
        })()}
      />

      {activeQueueDraft && activeQueueDraft.attachmentCount > 0 && (
        <span className="cc-queue-attachment-note">已有 {activeQueueDraft.attachmentCount} 个附件 · 随原消息保留</span>
      )}
      </div>
      {isMobileTouch && queueCapability}
      <div
        ref={composerBarRef}
        className={`cc-composer-bar cc-composer-actions${isMobileTouch ? ' is-touch' : ''}${barWidth < 326 ? ' is-mini' : ''} ${isCompactBar ? 'is-compact' : ''} ${isNarrowBar ? 'is-narrow' : ''}${
          editingQueueId ? ' is-editing-queue-bar' : ''
        }${
          showRunningActions ? ' is-running-draft-bar' : ''
        }${isDictating ? ' is-dictating-bar' : ''}`}
      >
        <div className="cc-composer-left">
          <div className="cc-composer-tools-group">
            {!editingQueueId && attachControl}
            <button
              type="button"
              className={editingQueueId ? "cc-mini-btn cc-edit-reference" : "cc-mini-btn v5-icon-pill-btn"}
              aria-label="引用目录、文件与会话"
              disabled={savingQueueEdit}
              onClick={() => insertTriggerAtCaret('@')}
            >
              <AtSignIcon size={16} />
              {editingQueueId && <span>修改文本与引用</span>}
            </button>
            {!editingQueueId && <>
            <button
                ref={quickSlashTriggerRef}
                type="button"
                className={`cc-mini-btn v5-icon-pill-btn ${quickPickerMode ? 'active' : ''}`}
                aria-label="打开内置功能与技能面板"
                onClick={() => {
                  closeOverflowMenu(false);
                  setQuickPickerQuery('');
                  if (quickPickerMode) closeQuickPicker(false);
                  else if (isMobileTouch) setQuickPickerMode('slash');
                  else insertTriggerAtCaret('/');
                }}
              >
                <SlashBoxIcon size={16} />
            </button>

            {/* Active State Inline Indicators (never buried when active — visible on BOTH PC and Mobile!) */}
            {isDictating && (
              <button
                type="button"
                className="cc-mini-btn cc-composer-state-pill is-recording"
                aria-label="停止语音听写"
                onClick={toggleVoiceDictation}
              >
                <MicIcon size={12} />
                <span>录音中</span>
              </button>
            )}

            {/* Always-Available Structured '+' Tools Menu (Desktop structured popover / Mobile sheet) */}
            <div ref={overflowWrapRef} className="v3-overflow-wrap">
              <button
                ref={overflowTriggerRef}
                type="button"
                className={`cc-mini-btn ${isMobileTouch ? 'v5-icon-pill-btn' : ''} cc-composer-tools-trigger v3-overflow-trigger ${overflowOpen ? 'active' : ''} ${shellMode || isDictating || (useToolsForModes && (planMode || isGoalModeHighlighted)) ? 'has-badge' : ''}`}
                aria-haspopup="dialog"
                aria-expanded={overflowOpen}
                aria-label="更多发送选项"
                data-tip="插入工具与运行选项"
                onClick={() => {
                  readLiveComposerDraft();
                  closeQuickPicker(false);
                  if (overflowOpen) closeOverflowMenu(false);
                  else setOverflowOpen(true);
                }}
              >
                <MoreHorizontalIcon size={16} />
                <span>工具</span>
              </button>
              {overflowOpen && !isMobileTouch && (
                <div
                  ref={overflowPopoverRef}
                  className={`v3-overflow-popover cc-tools-menu-popover${overflowDesktopPos ? ' is-fixed-clamped' : ''}`}
                  style={
                    overflowDesktopPos
                      ? {
                          left: `${overflowDesktopPos.left}px`,
                          bottom: `${overflowDesktopPos.bottom}px`,
                          maxHeight: `${overflowDesktopPos.maxHeight}px`,
                        }
                      : undefined
                  }
                  role="dialog"
                  aria-label="更多发送选项"
                >
                  {(useToolsForModes || showDirectoryControls) && (
                    <div className="cc-tools-menu-section">
                      <div className="cc-tools-menu-label">执行参数</div>
                      <div className="v3-overflow-grid">
                        {directoryControls}
                        {useToolsForModes && secondaryControls}
                      </div>
                      {moveCtxRingToOverflow && composerMode === 'task' && contextUsage && (
                        <div style={{ marginTop: 6 }}>
                          <ContextUsageRing
                            usage={contextUsage}
                            taskId={activeTask?.id}
                            busy={busy}
                            onOpenUsageAnalytics={onOpenUsageAnalytics}
                            onCompact={
                              onResetContext
                                ? () => {
                                    setOverflowOpen(false);
                                    armContextConfirm('compact');
                                  }
                                : undefined
                            }
                          />
                        </div>
                      )}
                    </div>
                  )}

                  <div className="cc-tools-menu-section">
                    <div className="cc-tools-menu-label">插入与辅助工具</div>
                    {!showShortcutStrip && (
                      <>
                        <button
                          type="button"
                          className="cc-tools-menu-item"
                          onClick={() => insertTriggerAtCaret('@')}
                        >
                          <span className="cc-tools-menu-item-left">
                            <AtSignIcon size={14} />
                            <span>引用文件 / 目录 / 会话</span>
                          </span>
                          <span className="v3-kbd">@</span>
                        </button>
                        <button
                          type="button"
                          className="cc-tools-menu-item"
                          onClick={() => insertTriggerAtCaret('/')}
                        >
                          <span className="cc-tools-menu-item-left">
                            <SlashBoxIcon size={16} />
                            <span>斜杠命令与工作台动作</span>
                          </span>
                          <span className="v3-kbd">/</span>
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className={`cc-tools-menu-item ${isGoalModeHighlighted ? 'active' : ''}`}
                      onClick={() => openGoalEditorInternal()}
                    >
                      <span className="cc-tools-menu-item-left">
                        <TargetIcon size={13} />
                        <span>{activeTaskGoal ? '配置目标契约与验收清单' : '开启目标模式 (Goal Mode)'}</span>
                      </span>
                      <span className="cc-tools-menu-item-right">
                        {isGoalModeHighlighted && <span className="cc-tools-status-badge">进行中</span>}
                        <span className="v3-kbd">/goal</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="cc-tools-menu-item"
                      onClick={() => insertTriggerAtCaret('$')}
                    >
                      <span className="cc-tools-menu-item-left">
                        <span className="cc-tools-dollar mono">$</span>
                        <span>插入本地 Skill</span>
                      </span>
                      <span className="v3-kbd">$</span>
                    </button>
                    {onRunShellCommand && (
                      <button
                        type="button"
                        className={`cc-tools-menu-item ${shellMode ? 'active' : ''}`}
                        onClick={toggleShellCommandPrefix}
                      >
                        <span className="cc-tools-menu-item-left">
                          <TerminalIcon size={14} />
                          <span>宿主机终端命令模式</span>
                        </span>
                        <span className="cc-tools-menu-item-right">
                          {shellMode && <span className="cc-tools-status-badge">已开启</span>}
                          <span className="v3-kbd">!</span>
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      className={`cc-tools-menu-item ${isDictating ? 'active' : ''}`}
                      onClick={() => {
                        toggleVoiceDictation();
                        setOverflowOpen(false);
                      }}
                    >
                      <span className="cc-tools-menu-item-left">
                        <MicIcon size={14} />
                        <span>语音听写输入</span>
                      </span>
                      <span className="cc-tools-menu-item-right">
                        {isDictating && <span className="cc-tools-status-badge">录音中</span>}
                        <span className="v3-kbd">{formatShortcutForOs('⌘⇧D')}</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="cc-tools-menu-item"
                      onClick={handleStashActionFromToolbar}
                    >
                      <span className="cc-tools-menu-item-left">
                        <ArchiveIcon size={14} />
                        <span>
                          {(textareaRef.current?.value ?? prompt).trim() || chips.length > 0
                            ? '暂存当前草稿'
                            : stashes.length > 0
                              ? `查看暂存草稿栈 (${stashes.length})`
                              : '暂存当前草稿'}
                        </span>
                      </span>
                      <span className="v3-kbd">{formatShortcutForOs('⌘S')}</span>
                    </button>
                  </div>

                  {composerMode === 'task' && (
                    <div className="cc-tools-menu-section">
                      <div className="cc-tools-menu-label">运行中回车动作</div>
                      <div className="cc-enter-mode-row">
                        <span className="cc-enter-mode-caption">AI 运行时按 ⏎</span>
                        <div className="v3-segmented cc-enter-mode-seg" role="group" aria-label="运行中回车策略">
                          <button
                            type="button"
                            aria-pressed={runningEnterMode === 'queue'}
                            className={runningEnterMode === 'queue' ? 'active' : ''}
                            onClick={() => selectRunningEnterMode('queue')}
                          >
                            <QueueAddIcon size={12} />
                            <span>排队</span>
                          </button>
                          {runningSteerIntent && (
                            <button
                              type="button"
                              aria-pressed={runningEnterMode === 'steer'}
                              className={runningEnterMode === 'steer' ? 'active' : ''}
                              onClick={() => selectRunningEnterMode('steer')}
                            >
                              {supportsNativeSteer ? <ZapIcon size={12} /> : <StopSquareIcon size={10} />}
                              <span>{steerVerb}</span>
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
            {!isMobileTouch && stashes.length > 0 && (
              <div className="v3-stash-wrap" ref={stashWrapRef}>
                <button
                  ref={stashTriggerRef}
                  type="button"
                  className="cc-mini-btn v5-icon-pill-btn has-stash"
                  aria-label={`查看暂存草稿栈 (${stashes.length})`}
                  data-tip={`已暂存 ${stashes.length} 条草稿`}
                  data-kbd={formatShortcutForOs('⌘S')}
                  onClick={() => {
                    readLiveComposerDraft();
                    if (stashMenuOpen) closeStashMenu(false);
                    else setStashMenuOpen(true);
                  }}
                >
                  <ArchiveIcon size={13} />
                  <span>暂存 <span className="v5-stash-count mono">{stashes.length}</span></span>
                </button>
                {renderDesktopStashPopover()}
              </div>
            )}

            {!isMobileTouch && !isNarrowBar && stashes.length === 0 && (
              <button type="button" className="cc-mini-btn" onClick={handleStashActionFromToolbar}>
                <ArchiveIcon size={13} />
                <span>暂存</span>
              </button>
            )}
            </>}
          </div>
        </div>

        <div className="cc-composer-right">
          {!isMobileTouch && queueCapability}
          {!isMobileTouch && contextUsageControl}
          {historyIdx !== null && !isNarrowBar && (
            <span className="mono v3-history-badge" data-tip="使用 ↑/↓ 浏览历史，Esc 恢复当前草稿">
              #{historyIdx + 1}
            </span>
          )}

          {(() => {
            const showStopOnly =
              (isRunning || isWaitingApproval) && !pendingCrossHarness && !hasDraftContent && !isComposing;

            if (editingQueueId) {
              if (queueItemLeft) return null;
              const canSaveQueue = queueReady && !browserOffline && !queueReconnectRequired && !queueItemChanged &&
                !activeQueueDraft?.pendingSave && currentSendReceipt !== 'rateLimited' && !discardQueueEdit && Boolean(prompt.trim() || chips.length > 0);
              const canSaveAndSteer = canSteerQueueEdit && !isNonSteerableSlashPrompt(prompt);
              return (
                <>
                  <button
                    type="button"
                    className="v5-composer-icon-cta soft v5-composer-labeled-cta"
                    disabled={savingQueueEdit}
                    aria-label="取消编辑排队消息"
                    onClick={cancelEditQueueItem}
                  >
                    <span>取消</span>
                    {!isMobileTouch && !isNarrowBar && <span className="v3-kbd">Esc</span>}
                  </button>
                  {canSaveAndSteer && (isMobileTouch ? (
                    <details className="cc-queue-edit-more" onKeyDown={(event) => {
                      if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229 ||
                          !event.currentTarget.open) return;
                      event.stopPropagation();
                      event.preventDefault();
                      event.currentTarget.open = false;
                      event.currentTarget.querySelector('summary')?.focus();
                    }}>
                      <summary aria-label="排队修改操作">⋯</summary>
                      <button type="button" className="cc-mini-btn" disabled={savingQueueEdit || !canSaveQueue}
                        onClick={() => void commitEditQueueItem(true)}>保存后插队</button>
                    </details>
                  ) : (
                    <button
                      type="button"
                      className="v5-composer-icon-cta soft v5-composer-labeled-cta"
                      disabled={savingQueueEdit || !canSaveQueue}
                      aria-label="保存修改并插队"
                      onClick={() => void commitEditQueueItem(true)}
                    >
                      <SlidersIcon size={13} />
                      <span>保存后插队</span>
                      {barWidth >= 600 && <span className="v3-kbd">{formatShortcutForOs('⌘⏎')}</span>}
                    </button>
                  ))}
                  <button
                    type="button"
                    className={`v5-composer-icon-cta primary v5-composer-labeled-cta ${savingQueueEdit ? 'is-busy' : ''}`}
                    disabled={savingQueueEdit || !canSaveQueue}
                    aria-busy={savingQueueEdit ? 'true' : undefined}
                    aria-label="保存排队指令修改"
                    onClick={() => void commitEditQueueItem(false)}
                  >
                    {savingQueueEdit ? (
                      <span className="v3-spinner v5-cta-spinner" aria-hidden="true" />
                    ) : (
                      <CheckIcon size={13} />
                    )}
                    <span>{savingQueueEdit ? '保存中…' : '保存修改'}</span>
                    {!isMobileTouch && !isNarrowBar && <span className="v3-kbd">⏎</span>}
                  </button>
                </>
              );
            }

            if (composerMode === 'task' && (isRunning || isWaitingApproval) && !pendingCrossHarness && !shellMode) {
              const showRunKbds = !isMobileTouch && barWidth >= 600;
              const queueSubmitting = localSubmittingMode === 'queue';
              const steerSubmitting = localSubmittingMode === 'steer';
              return (
                <>
                  {!showStopOnly && (() => {
                    const slashBlocksSteer = isNonSteerableSlashPrompt(prompt);
                    return (
                    <>
                      <button
                        type="button"
                        className={`v5-composer-icon-cta v5-composer-labeled-cta ${runningEnterMode === 'queue' || slashBlocksSteer || isWaitingApproval || isHostOffline ? 'primary' : 'soft'} ${queueSubmitting ? 'is-busy' : ''}`}
                        disabled={effectiveBusy || sendBlocked || (!hasDraftContent && !isComposing)}
                        aria-busy={queueSubmitting ? 'true' : undefined}
                        onPointerDown={handleSubmitCtaPointerDown}
                        onClick={() => void dispatchSubmit('queue')}
                        aria-label="加入排队"
                        data-tip="加入排队（当前回合结束后按序发送）"
                        data-kbd={runningEnterMode === 'queue' || slashBlocksSteer || isWaitingApproval || isHostOffline ? '⏎' : formatShortcutForOs('⌘⏎')}
                      >
                        {queueSubmitting ? (
                          <span className="v3-spinner v5-cta-spinner" aria-hidden="true" />
                        ) : (
                          <ArchiveIcon size={14} />
                        )}
                        {(
                          <>
                            <span>{queueSubmitting ? '排队确认中…' : '排队'}</span>
                            {showRunKbds && (
                              <span className="v3-kbd">
                                {runningEnterMode === 'queue' || slashBlocksSteer || isWaitingApproval || isHostOffline ? '⏎' : formatShortcutForOs('⌘⏎')}
                              </span>
                            )}
                          </>
                        )}
                      </button>
                      {!isWaitingApproval && runningSteerIntent && !slashBlocksSteer && (
                      <button
                        type="button"
                        className={`v5-composer-icon-cta v5-composer-labeled-cta ${runningEnterMode === 'steer' && !slashBlocksSteer ? 'primary' : 'soft'} ${steerSubmitting ? 'is-busy' : ''}`}
                        disabled={effectiveBusy || sendBlocked || slashBlocksSteer || (!hasDraftContent && !isComposing)}
                        aria-busy={steerSubmitting ? 'true' : undefined}
                        onPointerDown={handleSubmitCtaPointerDown}
                        onClick={() => void dispatchSubmit('steer')}
                        aria-label={supportsNativeSteer ? '立即插队' : '中断当前回合并发送'}
                        data-tip={
                          slashBlocksSteer
                            ? '该斜杠命令需等待当前回合结束后执行，请加入排队'
                            : supportsNativeSteer
                              ? '不中断当前回合，在下一工具节点注入'
                              : '当前引擎不支持无损插队，将中断当前回合并立即发送'
                        }
                        data-kbd={runningEnterMode === 'steer' ? '⏎' : formatShortcutForOs('⌘⏎')}
                      >
                        {steerSubmitting ? (
                          <span className="v3-spinner v5-cta-spinner" aria-hidden="true" />
                        ) : supportsNativeSteer ? (
                          <SlidersIcon size={14} />
                        ) : (
                          <StopSquareIcon size={11} />
                        )}
                        {(
                          <>
                            <span>{!supportsNativeSteer && interruptSendConfirm.armed && !interruptHeadIdRef.current ? '确认中断' : steerVerb}</span>
                            {showRunKbds && !slashBlocksSteer && (
                              <span className="v3-kbd">
                                {runningEnterMode === 'steer' ? '⏎' : formatShortcutForOs('⌘⏎')}
                              </span>
                            )}
                          </>
                        )}
                      </button>
                      )}
                    </>
                    );
                  })()}
                  <button
                    type="button"
                    className={`v5-composer-icon-cta danger ${showStopOnly || isWaitingApproval ? 'round' : ''} ${interruptConfirm.armed ? 'is-armed' : ''}`}
                    disabled={interrupting}
                    aria-busy={interrupting ? 'true' : undefined}
                    aria-label={
                      interrupting
                        ? '正在中断运行'
                        : interruptConfirm.armed
                          ? '确认中断当前运行'
                          : '中断当前运行'
                    }
                    data-tip={
                      interrupting
                        ? '正在中断运行…'
                        : interruptConfirm.armed
                          ? '再次点击确认中断'
                          : isWaitingApproval
                            ? '中断等待审批的会话'
                            : '中断运行'
                    }
                    onClick={() => {
                      const runStop = async () => {
                        setInterrupting(true);
                        try {
                          await onInterrupt();
                        } catch (err) {
                          onError(formatUiError(err, '中断任务失败，请检查网络或宿主机状态'));
                        } finally {
                          setInterrupting(false);
                        }
                      };
                      if (!isFinePointerDevice()) {
                        interruptConfirm.trigger(runStop);
                      } else {
                        void runStop();
                      }
                    }}
                  >
                    {interrupting ? (
                      <span className="v3-spinner v5-cta-spinner" aria-hidden="true" />
                    ) : (
                      <StopSquareIcon size={12} />
                    )}
                    {interruptConfirm.armed && !interrupting && <span className="v5-arm-micro">确认?</span>}
                  </button>
                </>
              );
            }

            const bgDisabled =
              effectiveBusy || sendBlocked ||
              (shellMode ? !shellParsed.command : (!hasDraftContent && !isComposing) || (composerMode === 'new' && !canCreateNew));
            const visuallyEmpty = shellMode
              ? !shellParsed.command
              : (!hasDraftContent && !isComposing) || (composerMode === 'new' && !canCreateNew);
            const sendTip = effectiveBusy
              ? '正在发送…'
              : shellMode
                ? '发送到宿主机终端'
                : composerMode === 'new'
                  ? isMultiParallel
                    ? `并行创建 (${parallelChoices.length})`
                    : '创建并发送'
                  : pendingCrossHarness
                    ? '跨引擎交接并发送'
                    : '发送';
            const bgSubmitting = localSubmittingMode === 'bg';
            const mainSubmitting = effectiveBusy && !bgSubmitting;

            return (
              <>
                {composerMode === 'new' && !shellMode && !isMobileTouch && !isNarrowBar && (
                  <button
                    type="button"
                    className={`v5-composer-icon-cta soft v5-composer-labeled-cta v5-composer-bg-cta ${bgSubmitting ? 'is-busy' : ''}`}
                    disabled={bgDisabled}
                    aria-busy={bgSubmitting ? 'true' : undefined}
                    onPointerDown={handleSubmitCtaPointerDown}
                    onClick={() => void dispatchSubmit('auto', true)}
                    aria-label="后台创建并继续新建"
                    data-tip={
                      effectiveBusy
                        ? '正在发送…'
                        : !canCreateNew
                          ? '暂无已配对宿主机，请先在设置中配对'
                          : !hasDraftContent
                            ? '请先输入任务描述后再后台启动'
                            : '后台启动会话（保持当前新建面板，便于连续并发派发）'
                    }
                    data-kbd={formatShortcutForOs('⌘⏎')}
                  >
                    {bgSubmitting && (
                      <span className="v3-spinner v5-cta-spinner" aria-hidden="true" />
                    )}
                    <span>后台</span>
                    <span className="v3-kbd">{formatShortcutForOs('⌘⏎')}</span>
                  </button>
                )}
                <button
                  type="button"
                  className={`v5-composer-icon-cta primary v5-composer-labeled-cta ${mainSubmitting ? 'is-busy' : ''} ${!effectiveBusy && visuallyEmpty ? 'is-empty' : ''}`}
                  disabled={effectiveBusy || sendBlocked}
                  aria-disabled={effectiveBusy || sendBlocked || visuallyEmpty ? 'true' : undefined}
                  aria-busy={mainSubmitting ? 'true' : undefined}
                  onPointerDown={handleSubmitCtaPointerDown}
                  onClick={() => void dispatchSubmit('auto', false)}
                  aria-label={sendTip}
                  data-tip={sendTip}
                  data-kbd={isMobileTouch ? undefined : '⏎'}
                >
                  {mainSubmitting ? (
                    <span className="v3-spinner v5-cta-spinner" aria-hidden="true" />
                  ) : shellMode ? (
                    <TerminalIcon size={15} />
                  ) : isMultiParallel ? (
                    <span className="mono" style={{ fontSize: 11, fontWeight: 700 }}>
                      {parallelChoices.length}↑
                    </span>
                  ) : (
                    <ArrowUpIcon size={19} />
                  )}
                  <span>{mainSubmitting ? '发送中…' : isMultiParallel ? '创建' : '发送'}</span>
                </button>
              </>
            );
          })()}
        </div>
      </div>
      </div>

      {/* Non-intrusive Personal MGM Harness Routing Recommendation Chip (New Task Draft only) */}
      {composerMode === 'new' && activeRoutingRec && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 6,
            padding: '5px 10px',
            marginTop: 6,
            borderRadius: 8,
            background: 'var(--well)',
            border: '1px solid var(--hair)',
            fontSize: 11.5,
            color: 'var(--dim)',
          }}
        >
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
            推荐引擎：<strong className="mono" style={{ color: 'var(--ink)' }}>{activeRoutingRec.channelName ? `${activeRoutingRec.channelName} · ` : ''}{activeRoutingRec.harness}/{activeRoutingRec.model}</strong>
            {' · '}
            {activeRoutingRec.reason}
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              className="cc-btn cc-btn-sm"
              onClick={() => {
                onChangeDraftHarness(
                  activeRoutingRec.harness as HarnessKind,
                  activeRoutingRec.model,
                  currentEffort || 'high',
                  activeRoutingRec.channelId ?? null,
                );
                onChangeModel(activeRoutingRec.model);
                setRoutingRecDismissedKey(`${activeRoutingRec.harness}:${activeRoutingRec.model}:${activeRoutingRec.taskDomain}`);
              }}
            >
              一键采用
            </button>
            <button
              type="button"
              className="cc-btn cc-btn-sm cc-btn-ghost"
              aria-label="忽略推荐引擎"
              onClick={() =>
                setRoutingRecDismissedKey(`${activeRoutingRec.harness}:${activeRoutingRec.model}:${activeRoutingRec.taskDomain}`)
              }
            >
              忽略
            </button>
          </div>
        </div>
      )}

      {/* Subtle Desktop Trigger & Shortcut Hint Strip below Composer Pod */}
      {showShortcutStrip && (
        <div className="cc-composer-hint-strip" aria-label="输入快捷提示">
          <div className="cc-composer-hint-triggers">
            <button type="button" onClick={() => insertTriggerAtCaret('$')}>
              $ 技能
            </button>
            {onRunShellCommand && (
              <button
                type="button"
                className={shellMode ? 'active' : ''}
                onClick={toggleShellCommandPrefix}
              >
                ! 终端
              </button>
            )}
          </div>
          <span className="cc-composer-hint-kbd">
            {editingQueueId
              ? canSteerQueueEdit && !isNonSteerableSlashPrompt(prompt)
                ? `⏎ 保存修改 · ${formatShortcutForOs('⌘⏎')} 保存并插队 · Esc 取消`
                : '⏎ 保存修改 · Esc 取消'
              : isRunning && !pendingCrossHarness
                ? (
                  <>
                    <kbd>↵</kbd> {runningEnterMode === 'steer' ? steerVerb : '排队'}
                    {runningSteerIntent && <> · <kbd>{formatShortcutForOs('⌘⏎')}</kbd> {runningEnterMode === 'steer' ? '排队' : steerVerb}</>}
                    {' · '}
                    <kbd>⇧ ↵</kbd> 换行
                    {runningSteerIntent && userQueueItems.length > 0 && <> · <kbd>{formatShortcutForOs('⌘⇧⏎')}</kbd> 发队首</>}
                  </>
                )
                : composerMode === 'new'
                  ? `⏎ 启动 · ${formatShortcutForOs('⌘⏎')} 后台并发`
                  : (
                  <>
                    <kbd>↵</kbd> 发送 · <kbd>⇧ ↵</kbd> 换行 · <kbd>Esc ×2</kbd> 重编
                  </>
                )}
          </span>
        </div>
      )}

      {/* Portaled Mobile Visual Control-Deck Bottom Sheet for '+' Composer Options */}
      {overflowOpen &&
        isMobileTouch &&
        typeof document !== 'undefined' &&
        createPortal(
          <>
            <div
              ref={overflowBackdropRef}
              className="v3-model-sheet-backdrop"
              aria-hidden="true"
              onClick={() => closeOverflowMenu(false)}
            />
            <div
              ref={overflowPopoverRef}
              className="v5-mobile-control-sheet v5-composer-deck-sheet"
              role="dialog"
              aria-modal="true"
              aria-label="输入与执行参数控制板"
            >
              <div className="v5-sheet-grabber" aria-hidden="true" />
              <div className="v5-deck-sheet-head">
                <span className="v5-deck-sheet-title">快捷工具与执行参数</span>
                <button
                  type="button"
                  className="v3-modal-close-btn"
                  aria-label="关闭控制板"
                  onClick={() => closeOverflowMenu(true)}
                >
                  <CloseIcon size={15} />
                </button>
              </div>

              {/* Top 3x2 Grid: 6 Non-Duplicated Quick-Insert Icon Tiles (File / Skill / Terminal / Voice / Goal / Stash) */}
              <div className="v5-deck-top-strip">
                <button
                  type="button"
                  className="v5-cc-tile compact"
                  onClick={() => {
                    const pos = textareaRef.current?.selectionStart ?? prompt.length;
                    const needsSpace = pos > 0 && !/\s/.test(prompt[pos - 1]!);
                    const ins = needsSpace ? ' @' : '@';
                    const next = replaceRange(prompt, pos, pos, ins);
                    syncPromptAndCaret(next.text, next.caret);
                    setOverflowOpen(false);
                  }}
                >
                  <AtSignIcon size={16} />
                  <span>文件</span>
                </button>
                <button
                  type="button"
                  className="v5-cc-tile compact"
                  onClick={() => {
                    setOverflowOpen(false);
                    setQuickPickerQuery('');
                    setQuickPickerMode('skill');
                  }}
                >
                  <span className="mono" style={{ fontSize: 15, fontWeight: 700, lineHeight: 1 }}>$</span>
                  <span>Skill</span>
                </button>
                {onRunShellCommand ? (
                  <button
                    type="button"
                    className={`v5-cc-tile compact ${shellMode ? 'accent' : ''}`}
                    onClick={() => {
                      toggleShellCommandPrefix();
                      setOverflowOpen(false);
                    }}
                  >
                    <TerminalIcon size={16} />
                    <span>终端</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="v5-cc-tile compact"
                    onClick={() => {
                      setOverflowOpen(false);
                      fileInputRef.current?.click();
                    }}
                  >
                    <PaperclipIcon size={16} />
                    <span>附件</span>
                  </button>
                )}
                <button
                  type="button"
                  className={`v5-cc-tile compact ${isDictating ? 'accent' : ''}`}
                  onClick={() => {
                    toggleVoiceDictation();
                    setOverflowOpen(false);
                  }}
                >
                  <MicIcon size={16} />
                  <span>{isDictating ? '录音中' : '语音'}</span>
                </button>
                <button
                  type="button"
                  className={`v5-cc-tile compact ${isGoalModeHighlighted ? 'accent' : ''}`}
                  onClick={() => openGoalEditorInternal()}
                >
                  <TargetIcon size={15} />
                  <span>{activeTaskGoal ? '目标清单' : '目标模式'}</span>
                </button>
                <button
                  type="button"
                  className={`v5-cc-tile compact ${stashes.length > 0 ? 'accent' : ''}`}
                  onClick={() => {
                    if (editingQueueId) {
                      setOverflowOpen(false);
                      onNotice('正在编辑排队消息，请先保存或按 Esc 取消后再使用草稿暂存');
                      return;
                    }
                    const liveDraft = readLiveComposerDraft();
                    if (liveDraft.prompt.trim() || liveDraft.chips.length > 0) {
                      toggleDraftStash();
                      setOverflowOpen(false);
                    } else if (stashes.length > 0 || listThreadStashes(threadKey).length > 0) {
                      setStashes(listThreadStashes(threadKey));
                      setOverflowOpen(false);
                      setStashMenuOpen(true);
                    } else {
                      onNotice('输入框为空，暂无可暂存内容');
                    }
                  }}
                >
                  {stashes.length > 0 && <span className="v5-cc-tile-count mono">{stashes.length}</span>}
                  <ArchiveIcon size={16} />
                  <span>草稿</span>
                </button>
              </div>

              {/* 2x2 Visual Control-Center Deck */}
              <div className="v5-deck-grid-2">
                {/* 1. Reasoning Effort Cycle Tile */}
                <button
                  type="button"
                  className="v5-deck-tile"
                  disabled={supportedEfforts.length <= 1}
                  title={supportedEfforts.length <= 1 ? '当前模型仅支持默认推理强度' : '点击切换推理强度'}
                  onClick={() => {
                    if (supportedEfforts.length <= 1) return;
                    const curIdx = supportedEfforts.indexOf(effectiveEffort);
                    const nextEffort = supportedEfforts[(curIdx + 1) % supportedEfforts.length]!;
                    if (pendingCrossHarness) setPendingEffort(nextEffort);
                    else onChangeEffort(nextEffort);
                  }}
                >
                  <span className="v5-deck-left">
                    <span className="v5-deck-ic-box">
                      <BrainIcon size={17} />
                    </span>
                    <span className="v5-deck-txt">
                      <strong className="v5-deck-val">
                        {(EFFORT_LABELS[effectiveEffort] ?? effectiveEffort ?? '中').replace(/^推理\s*·\s*/, '')}
                      </strong>
                      <span className="v5-deck-sub">
                        {supportedEfforts.length <= 1 ? '推理（固定）' : '推理'}
                      </span>
                    </span>
                  </span>
                  <SignalBarsIcon level={getEffortSignalLevel(effectiveEffort)} size={13} />
                </button>

                {/* 2. Permission / Worktree Mode Tile — entire tile triggers StudioSelect */}
                <div
                  ref={mobilePermTileRef}
                  className="v5-deck-tile"
                  onClick={(e) => {
                    if ((e.target as HTMLElement | null)?.closest('.cc-studio-select')) return;
                    mobilePermTileRef.current?.querySelector<HTMLButtonElement>('.cc-studio-select')?.click();
                  }}
                >
                  <span className="v5-deck-left">
                    <span className="v5-deck-ic-box">
                      <GitBranchIcon size={17} />
                    </span>
                    <span className="v5-deck-txt">
                      <StudioSelect
                        variant="inline"
                        className="v5-deck-select"
                        disabled={isReadOnlyRoleLocked}
                        value={currentPerm}
                        ariaLabel="切换权限档位"
                        onChange={(val) => onChangePerm(val as PermissionLevel)}
                        options={supportedPermModes.map((perm) => ({
                          value: perm,
                          label: PERM_LABELS[perm] ?? perm,
                        }))}
                      />
                      <span className="v5-deck-sub">本地权限</span>
                    </span>
                  </span>
                </div>

                {/* 3. Plan Mode Toggle Tile */}
                {onTogglePlanMode && (
                  <button
                    type="button"
                    className={`v5-deck-tile ${planMode ? 'active' : ''}`}
                    aria-pressed={planMode}
                    onClick={onTogglePlanMode}
                  >
                    <span className="v5-deck-left">
                      <span className="v5-deck-ic-box">
                        <PlanChecksIcon size={17} />
                      </span>
                      <span className="v5-deck-txt">
                        <strong className="v5-deck-val">Plan</strong>
                        <span className="v5-deck-sub">{planMode ? '已开启' : '未开启'}</span>
                      </span>
                    </span>
                    <span className={`v5-toggle-pill ${planMode ? 'on' : ''}`} aria-hidden="true">
                      <span className="v5-toggle-knob" />
                    </span>
                  </button>
                )}

                {/* 4. Context Ring & Compact OR Prompt History (never duplicate Voice tile!) */}
                {composerMode === 'task' && contextUsage ? (
                  <div className="v5-deck-tile">
                    <span className="v5-deck-left">
                      <span
                        className="v5-deck-ic-box"
                        style={
                          contextUsage.isWarning
                            ? { color: 'var(--amber)', borderColor: 'var(--amberline)' }
                            : undefined
                        }
                        aria-hidden="true"
                      >
                        <svg width="18" height="18" viewBox="0 0 18 18">
                          <circle cx="9" cy="9" r="6.5" fill="none" stroke="var(--line)" strokeWidth="2.2" />
                          <circle
                            cx="9"
                            cy="9"
                            r="6.5"
                            fill="none"
                            stroke={contextUsage.isWarning ? 'var(--amber)' : 'currentColor'}
                            strokeWidth="2.2"
                            strokeDasharray={2 * Math.PI * 6.5}
                            strokeDashoffset={
                              2 * Math.PI * 6.5 * (1 - Math.max(0.02, Math.min(100, contextUsage.percent ?? 0) / 100))
                            }
                            strokeLinecap="round"
                            transform="rotate(-90 9 9)"
                          />
                        </svg>
                      </span>
                      <span className="v5-deck-txt">
                        <strong className="v5-deck-val">
                          上下文 {Math.round(contextUsage.percent ?? 0)}%
                        </strong>
                        <span className="v5-deck-sub mono">
                          {formatTokensShort(contextUsage.usedTokens)} / {formatTokensShort(contextUsage.windowTokens)}
                          {contextUsage.isWarning ? ' · 建议压缩' : ''}
                        </span>
                      </span>
                    </span>
                    {onResetContext && (
                      <button
                        type="button"
                        className="v4-rail-icon-btn"
                        disabled={busy}
                        aria-label={busy ? '任务运行中不可压缩上下文' : '压缩上下文'}
                        title={busy ? '任务运行中不可压缩上下文' : '压缩上下文 (/compact)'}
                        onClick={() => {
                          setOverflowOpen(false);
                          armContextConfirm('compact');
                        }}
                      >
                        <CompressIcon size={14} />
                      </button>
                    )}
                  </div>
                ) : (
                  <button
                    type="button"
                    className="v5-deck-tile"
                    onClick={() => {
                      const history = getHistoryForThread(threadKey);
                      if (history.length === 0) {
                        onNotice('当前会话暂无历史提示词');
                        return;
                      }
                      if (historyIdx === null) preRecallDraftRef.current = { prompt, chips };
                      const nextIdx = stepHistoryIndex(historyIdx, 'up', history.length);
                      if (nextIdx !== null && history[nextIdx]) {
                        const target = history[nextIdx]!;
                        setHistoryIdx(nextIdx);
                        onChangeChips(target.chips);
                        syncPromptAndCaret(target.prompt, target.prompt.length);
                        setOverflowOpen(false);
                      }
                    }}
                  >
                    <span className="v5-deck-left">
                      <span className="v5-deck-ic-box">
                        <ClockIcon size={17} />
                      </span>
                      <span className="v5-deck-txt">
                        <strong className="v5-deck-val">历史提示</strong>
                        <span className="v5-deck-sub">回填上条</span>
                      </span>
                    </span>
                  </button>
                )}
              </div>

              {/* Extra New-Mode Worktree / Base Branch / Stash / History Row */}
              {(composerMode === 'new' || composerMode === 'task' || stashes.length > 0) && (
                <div className="v5-deck-extra-row">
                  {composerMode === 'new' && Boolean(activeProjectId) && (
                    <StudioSelect
                      variant="inline"
                      value={isMultiParallel ? 'worktree' : draftMode}
                      disabled={isMultiParallel}
                      onChange={(val) => onChangeDraftMode(val as WorktreeMode)}
                      ariaLabel="目录模式"
                      options={[
                        { value: 'worktree', label: '隔离 Worktree' },
                        { value: 'main_dir', label: '主目录直写' },
                      ]}
                    />
                  )}
                  {showBaseBranch && onChangeDraftBaseBranch && (
                    <BaseBranchPicker
                      projectId={activeProjectId}
                      value={draftBaseBranch}
                      onChange={onChangeDraftBaseBranch}
                    />
                  )}
                  {stashes.length > 0 && Boolean((textareaRef.current?.value ?? prompt).trim() || chips.length > 0) && (
                    <button
                      type="button"
                      className="cc-mini-btn"
                      onClick={() => {
                        readLiveComposerDraft();
                        setOverflowOpen(false);
                        setStashMenuOpen(true);
                      }}
                    >
                      <ArchiveIcon size={12} /> 查看暂存 ({stashes.length})
                    </button>
                  )}
                  {composerMode === 'task' && contextUsage && (
                    <button
                      type="button"
                      className="cc-mini-btn"
                      onClick={() => {
                        const history = getHistoryForThread(threadKey);
                        if (history.length === 0) {
                          onNotice('当前会话暂无历史提示词');
                          return;
                        }
                        if (historyIdx === null) preRecallDraftRef.current = { prompt, chips };
                        const nextIdx = stepHistoryIndex(historyIdx, 'up', history.length);
                        if (nextIdx !== null && history[nextIdx]) {
                          const target = history[nextIdx]!;
                          setHistoryIdx(nextIdx);
                          onChangeChips(target.chips);
                          syncPromptAndCaret(target.prompt, target.prompt.length);
                          setOverflowOpen(false);
                        }
                      }}
                    >
                      <ClockIcon size={12} /> 历史
                    </button>
                  )}
                  {composerMode === 'task' && runningSteerIntent && (
                    <button
                      type="button"
                      className="cc-mini-btn"
                      onClick={toggleRunningEnterMode}
                    >
                      {runningEnterMode === 'steer' ? (
                        supportsNativeSteer ? <ZapIcon size={13} /> : <StopSquareIcon size={11} />
                      ) : (
                        <QueueAddIcon size={13} />
                      )}
                      <span>回车：{runningEnterMode === 'steer' ? steerVerb : '排队'}</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          </>,
          document.body,
        )}

      {/* Portaled Mobile Bottom Sheet for Stash Stack (never clipped by overflow menu!) */}
      {stashMenuOpen &&
        stashes.length > 0 &&
        stashUseSheet &&
        typeof document !== 'undefined' &&
        createPortal(
          <>
            <div
              ref={stashBackdropRef}
              className="v3-model-sheet-backdrop"
              aria-hidden="true"
              onClick={() => closeStashMenu(false)}
            />
            <div
              ref={stashPopoverRef}
              className="v3-stash-popover is-mobile-sheet"
              role="dialog"
              aria-modal="true"
              aria-label="多槽位草稿暂存栈"
            >
              <div className="v3-model-sheet-head">
                <span className="v3-model-sheet-grabber" aria-hidden="true" />
                <div className="v3-model-sheet-title-row">
                  <span className="v3-model-sheet-title">暂存草稿栈 ({stashes.length})</span>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <button
                      type="button"
                      className={`cc-mini-btn ${clearStashConfirm.armed ? 'v3-inline-confirm-danger' : ''}`}
                      onClick={() => clearStashConfirm.trigger(handleClearAllStashes)}
                    >
                      {clearStashConfirm.armed ? '确认清空？' : '清空全部'}
                    </button>
                    <button
                      type="button"
                      className="v3-model-sheet-close"
                      aria-label="关闭暂存草稿栈"
                      onClick={() => closeStashMenu(true)}
                    >
                      <CloseIcon size={14} />
                    </button>
                  </div>
                </div>
              </div>
              <div className="v3-stash-popover-list">
                {stashes.map((entry) => (
                  <div key={entry.id} className="v3-stash-slot-row">
                    <button
                      type="button"
                      className="v3-stash-slot-main"
                      onClick={() => pickStashEntryById(entry.id)}
                    >
                      <span className="v3-stash-slot-preview">
                        {entry.prompt.trim().replace(/\s+/g, ' ').slice(0, 80) || '（仅引用 Chips）'}
                      </span>
                      <span className="v3-stash-slot-meta mono">
                        {entry.chips.length > 0 ? `${entry.chips.length} 引用 · ` : ''}
                        {new Date(entry.savedAt).toLocaleTimeString('zh-CN', {
                          hour: '2-digit',
                          minute: '2-digit',
                          hour12: false,
                        })}
                      </span>
                    </button>
                    <button
                      type="button"
                      className={`v3-stash-slot-del${stashDeleteConfirm.armedKey === entry.id ? ' v3-inline-confirm-danger' : ''}`}
                      aria-label={stashDeleteConfirm.armedKey === entry.id ? '再次点击确认删除暂存' : '删除该暂存草稿'}
                      title={stashDeleteConfirm.armedKey === entry.id ? '再次点击确认删除' : '删除此条暂存'}
                      onClick={() =>
                        stashDeleteConfirm.trigger(entry.id, () => {
                          const next = deleteThreadStashById(threadKey, entry.id);
                          setStashes(next);
                          if (next.length === 0) closeStashMenu(true, { skipStashTrigger: true });
                        })
                      }
                    >
                      {stashDeleteConfirm.armedKey === entry.id ? (
                        <span style={{ fontSize: 10.5 }}>确认?</span>
                      ) : (
                        <CloseIcon size={13} />
                      )}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </>,
          document.body,
        )}

      {/* Portaled Mobile Searchable Skills & Built-in Commands Sheet */}
      {quickPickerMode &&
        typeof document !== 'undefined' &&
        createPortal(
          <>
            <div
              ref={quickPickerBackdropRef}
              className="v3-model-sheet-backdrop"
              aria-hidden="true"
              onClick={() => closeQuickPicker(false)}
            />
            <div
              ref={quickPickerSheetRef}
              className="v5-mobile-control-sheet cc-quick-picker-sheet"
              role="dialog"
              aria-modal="true"
              aria-label={quickPickerMode === 'skill' ? '选择本地 Skill' : '内置功能与斜杠命令'}
            >
              <div className="v5-sheet-grabber" aria-hidden="true" />
              <div className="v5-deck-sheet-head">
                <div className="v3-segmented cc-quick-picker-seg" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={quickPickerMode === 'slash'}
                    className={quickPickerMode === 'slash' ? 'active' : ''}
                    onClick={() => setQuickPickerMode('slash')}
                  >
                    / 内置功能
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={quickPickerMode === 'skill'}
                    className={quickPickerMode === 'skill' ? 'active' : ''}
                    onClick={() => setQuickPickerMode('skill')}
                  >
                    $ 技能 ({allDollarSkillCatalog.length})
                  </button>
                </div>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <button
                    type="button"
                    className="v3-modal-close-btn"
                    aria-label="刷新本地 Skills"
                    disabled={skillsRefreshing}
                    onClick={() => void handleRefreshSkills()}
                  >
                    <RefreshIcon size={14} className={skillsRefreshing ? 'v3-spin-icon' : ''} />
                  </button>
                  <button
                    type="button"
                    className="v3-modal-close-btn"
                    aria-label="关闭技能与命令面板"
                    onClick={() => closeQuickPicker(true)}
                  >
                    <CloseIcon size={15} />
                  </button>
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <input
                  className="cc-input cc-quick-picker-search"
                  style={{ flex: 1, minWidth: 0 }}
                  value={quickPickerQuery}
                  onChange={(e) => setQuickPickerQuery(e.target.value)}
                  placeholder={quickPickerMode === 'skill' ? '搜索技能名称或用途…' : '搜索内置功能、指令或技能…'}
                  aria-label="搜索内置功能或技能"
                />
                {quickPickerQuery && (
                  <button
                    type="button"
                    className="cc-mini-btn"
                    aria-label="清空搜索"
                    onClick={() => setQuickPickerQuery('')}
                  >
                    <CloseIcon size={12} />
                  </button>
                )}
              </div>

              {(quickPickerFeedback || skillsError) && (
                <div
                  role={quickPickerFeedback?.tone === 'err' || skillsError ? 'alert' : 'status'}
                  style={{
                    fontSize: 11.5,
                    padding: '4px 10px',
                    borderRadius: 6,
                    color: quickPickerFeedback?.tone === 'err' || skillsError ? 'var(--red)' : 'var(--green)',
                    background: 'var(--well)',
                  }}
                >
                  {quickPickerFeedback?.text || skillsError}
                </div>
              )}

              <div
                className="cc-quick-picker-list"
                role="listbox"
                aria-label={quickPickerMode === 'skill' ? '本地技能列表' : '内置功能与斜杠命令列表'}
              >
                {(() => {
                  const q = quickPickerQuery.trim().toLowerCase();
                  if (quickPickerMode === 'slash') {
                    const items = allSlashCatalog.filter(
                      (it) =>
                        !q ||
                        it.trigger.toLowerCase().includes(q) ||
                        it.name.toLowerCase().includes(q) ||
                        it.description.toLowerCase().includes(q),
                    );
                    if (items.length === 0) {
                      return (
                        <div className="cc-popover-empty" style={{ display: 'grid', gap: 8, justifyItems: 'center' }}>
                          <span>未找到匹配的内置功能或命令</span>
                          <div style={{ display: 'flex', gap: 6 }}>
                            {quickPickerQuery && (
                              <button type="button" className="cc-mini-btn" onClick={() => setQuickPickerQuery('')}>
                                清空搜索
                              </button>
                            )}
                            <button
                              type="button"
                              className="cc-mini-btn"
                              disabled={skillsRefreshing}
                              onClick={() => void handleRefreshSkills()}
                            >
                              {skillsRefreshing ? '扫描中…' : '重新扫描 Skills'}
                            </button>
                          </div>
                        </div>
                      );
                    }
                    return items.map((item, idx) => {
                      const prevSource = idx > 0 ? items[idx - 1]?.source : null;
                      const groupLabel =
                        item.source !== prevSource
                          ? item.source === 'workbench'
                            ? '内置工作台功能'
                            : item.source === 'project_skill'
                              ? '项目 Skills'
                              : item.source === 'builtin'
                                ? '内置提示词指令'
                                : '全局 Skills'
                          : null;
                      return (
                        <div key={`qp-s:${item.source}:${item.trigger}`} className="cc-popover-entry-wrap">
                          {groupLabel && <div className="cc-popover-group-label">{groupLabel}</div>}
                          <button
                            type="button"
                            role="option"
                            aria-selected={false}
                            className="cc-quick-picker-row"
                            onClick={() => {
                              closeQuickPicker(false);
                              applySlashEntry(item, true);
                            }}
                          >
                            <span className="cc-quick-picker-row-top">
                              <span className="mono cc-quick-picker-cmd">{item.trigger}</span>
                              <span className={`v3-skill-src-tag src-${item.source}`}>
                                {skillSourceLabel(item.source)}
                              </span>
                            </span>
                            <span className="cc-quick-picker-row-desc">{item.description}</span>
                          </button>
                        </div>
                      );
                    });
                  }

                  const items = allDollarSkillCatalog.filter(
                    (it) =>
                      !q ||
                      it.name.toLowerCase().includes(q) ||
                      it.description.toLowerCase().includes(q),
                  );
                  if (items.length === 0) {
                    return (
                      <div className="cc-popover-empty">
                        <span>暂未匹配到本地 Skills</span>
                        <button
                          type="button"
                          className="cc-mini-btn"
                          disabled={skillsRefreshing}
                          onClick={() => void handleRefreshSkills()}
                        >
                          立即扫描 Skills
                        </button>
                      </div>
                    );
                  }
                  return items.map((item, idx) => {
                    const prevSource = idx > 0 ? items[idx - 1]?.source : null;
                    const groupLabel =
                      item.source !== prevSource
                        ? item.source === 'project_skill'
                          ? '项目 Skills'
                          : item.source === 'builtin'
                            ? '内置技能'
                            : '全局 Skills'
                        : null;
                    return (
                      <div key={`qp-d:${item.source}:${item.name}`} className="cc-popover-entry-wrap">
                        {groupLabel && <div className="cc-popover-group-label">{groupLabel}</div>}
                        <button
                          type="button"
                          role="option"
                          aria-selected={false}
                          className="cc-quick-picker-row"
                          onClick={() => {
                            closeQuickPicker(false);
                            applySkillChip(item, true);
                          }}
                        >
                          <span className="cc-quick-picker-row-top">
                            <span className="mono cc-quick-picker-cmd">${item.name}</span>
                            <span className={`v3-skill-src-tag src-${item.source}`}>
                              {skillSourceLabel(item.source)}
                            </span>
                          </span>
                          <span className="cc-quick-picker-row-desc">{item.description}</span>
                        </button>
                      </div>
                    );
                  });
                })()}
              </div>
            </div>
          </>,
          document.body,
        )}

      {/* Pending Text Attachment Preview Modal */}
      <TextPreviewModal target={textPreview} onClose={() => setTextPreview(null)} />
    </div>
  );
});
