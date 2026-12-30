import {
  type ApprovalDecisionKind,
  type HarnessKind,
  type PermissionLevel,
  type ToolTodoItem,
  type WorktreeMode,
} from '@cc-agent/protocol';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircleIcon,
  ArchiveIcon,
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClockIcon,
  CloseIcon,
  DiffIcon,
  DownloadIcon,
  EditPenIcon,
  EyeOffIcon,
  FileTextIcon,
  FolderIcon,
  GitBranchIcon,
  GitForkIcon,
  LayersIcon,
  LotusIcon,
  MoreHorizontalIcon,
  NewChatIcon,
  PanelRightIcon,
  PinIcon,
  PlusIcon,
  RefreshIcon,
  ReplyIcon,
  RewindIcon,
  SearchIcon,
  ServerIcon,
  ShieldAlertIcon,
  ShieldIcon,
  TerminalIcon,
  UnlockIcon,
} from '../../components/ui/icons';
import { HarnessBadge as V5HarnessBadge } from '../../components/ui/IconFirst';
import { IMAGE_FILE_EXT_RE, isImageFilePath } from '../../components/ui/MarkdownContent';
import {
  acquireModelSheetBodyLock,
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  copyTextToClipboard,
  isMobileTouchViewport,
  useBackDismiss,
  useIsMobileTouch,
} from '../../lib/mobileTouch';
import { DharmaLotusBuddhaBackdrop } from '../../components/dharma/DharmaLotusBuddhaBackdrop';
import { DharmaWoodenFishWidget } from '../../components/dharma/DharmaWoodenFishWidget';
import { Banner, Badge, Button, StatePanel, StatusDot, StudioSelect } from '../../components/ui/primitives';
import { hasActiveConfirmArm, useConfirmArm } from '../../components/ui/ConfirmArm';
import { formatUiError } from '../../lib/uiError';
import {
  hasVisibleChildPopover,
  isTopmostModalContainer,
  useModalFocus,
} from '../../lib/useModalFocus';
import {
  getDharmaVariant,
  isDharmaLightTheme,
  type ThemePreset,
} from '../../lib/theme';
import {
  ApiError,
  authApi,
  externalApi,
  formatHostOsShort,
  isScratchChatProject,
  projectsApi,
  tasksApi,
  teamsApi,
  type AuthUser,
  type ComposerChipItem,
  type ExternalPreviewMessage,
  type ExternalSessionItem,
  type GoalActionPayload,
  type GoalConfigInput,
  type HostItem,
  type ModelChannelItem,
  type ProjectItem,
  type QueueItemContent,
  type QueuePromotionIntent,
  type QueueRemovalReceipt,
  type SteerIntent,
  type QuotaStateItem,
  type StoredHarnessCatalogItem,
  type SwitchPreflightResponse,
  type TaskDetailResponse,
  type TaskHistoryPageResponse,
  type TaskItem,
  type ThreadCheckpointItem,
  type ThreadQueueItem,
  type WorktreeSetupProgressItem,
} from '../../lib/api';
import {
  EMERGENCY_BASELINES,
  isLegacyBootstrapNoise,
  resolveChannelModels,
  resolveHarnessModels,
} from '../../lib/modelCatalog';
import {
  type CloudWSClient,
  type WsPhaseSnapshot,
} from '../../lib/ws';
import {
  createIdleSessionTpsSnapshot,
  extractExternalPreviewTurnTps,
  formatTpsNumber,
  type ModelTpsSnapshot,
} from '../../lib/modelTps';
import { useLiveModelTps } from '../../lib/useLiveModelTps';
import {
  getLocalPermissionLabel,
  resolveEffectivePermissionDefault,
} from '../../lib/localPermissions';
import type { ApprovalItem } from '../approvals/ApprovalSheet';
import {
  buildGoalConfigFromDraft,
  DEFAULT_DRAFT_GOAL_STATE,
  type DraftGoalState,
} from './composer/GoalHudPanel';
import { Composer, type ComposerAttachment, type ComposerHandle } from './Composer';
import {
  buildPromptCandidates,
  clearSendMarker,
  collectBaselineUserEvents,
  isSendInFlightInTab,
  matchesPersistedQueueItem,
  matchesPersistedUserEvent,
  readSendMarker,
  writeSendMarker,
  type SendMarkerPayload,
} from './composer/sendReceipt';
import {
  areQueueItemsEqual,
  isSystemQueueItem,
  readQueueRevision,
  reconcileQueueMutationSnapshot,
  type QueueSyncRecord,
} from './composer/QueueTray';
import { ModelTpsBadge } from './composer/ModelTpsBadge';
import { PreparedHandoffBanner, StagedSwitchBanner, SwitchPreflightModal } from './SwitchPreflightUI';
import { formatPromptWithChips } from './composer/composerFormat';
import { getHistoryForThread, hydrateThreadPromptHistory } from './composer/promptHistory';
import {
  buildTurnDirectoryEntries,
  SupervisorInspectionSheet,
  TurnDirectorySheet,
  type TurnDirectoryEntry,
} from './timeline/TurnDirectorySheet';
import { extractLatestContextUsage } from './composer/ContextUsageRing';
import { findPrecedingCheckpoint } from './timeline/MessageActions';
import type { DockedQuestionDescriptor } from './composer/DockedQuestionTray';
import type { ParallelModelChoice } from './composer/ModelPicker';
import {
  isOriginalExecutorQuotaRecovered,
  isTaskOnFallbackExecutor,
  selectHostQuotasByHarness,
} from '../../lib/quotaDisplay';
import type {
  ErrorQuickFallbackOption,
  StructuredQuestionAnswerPayload,
} from './timeline/StructuredCards';
import {
  extractQuestionsFromApproval,
  formatCodexAsyncQuestionReply,
} from './timeline/structuredTools';
import {
  loadThreadAttachments,
  loadThreadTextAndChips,
  readThreadAttachmentsSnapshot,
  saveThreadAttachmentsDebounced,
  saveThreadAttachmentsImmediate,
  saveThreadTextAndChips,
} from './composer/composerDraftStore';
import {
  buildTimelineBlocks,
  ConversationTimeline,
  isGoalContinueText,
  isSupervisorWakeText,
  TIMELINE_VIEW_OPTIONS,
  type TimelineBlock,
  type TimelineViewMode,
} from './ConversationTimeline';
import type { TimelinePosition } from './timeline/useTimelineFollow';
import { prependExternalHistory, refreshExternalHistory, type ExternalHistory } from './timeline/externalHistory';
import {
  matchExternalToProject,
  type UnifiedSessionItem,
  type WorkbenchSelection,
} from './sessionGrouping';
import { ResidentLifecycleHint, residentLifecycleControls } from './ThreadSidebar';
import {
  formatFileRangeChip,
  WorkspaceInspectorDock,
  type InspectorTab,
  type InspectorTarget,
} from './WorkspaceInspectorDock';

const DOCK_WIDTH_STORAGE_KEY = 'cc_dock_w_v3';
const EMPTY_MODEL_CHANNELS: ModelChannelItem[] = [];

const DATA_IMAGE_MIME_EXT: Record<string, string> = {
  'image/svg+xml': '.svg',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/x-icon': '.ico',
  'image/vnd.microsoft.icon': '.ico',
};

export interface InternalSystemUserBlockInput {
  type?: TimelineBlock['type'];
  role?: 'user' | 'assistant';
  text?: string;
  isDelegated?: boolean;
  crossSession?: unknown;
}

/**
 * Identifies synthetic / internal user-role timeline blocks (supervisor wakes, goal auto-continues,
 * delegated subagent prompts, cross-session relay envelopes, or system queue markers) so
 * "Retry last turn" and "Edit last user message" skip them instead of replaying internal payloads.
 */
export function isInternalSystemUserBlock(
  block: TimelineBlock | InternalSystemUserBlockInput | null | undefined,
): boolean {
  if (!block) return false;
  if ('type' in block && block.type !== undefined && block.type !== 'message') {
    return false;
  }
  const candidate = block as InternalSystemUserBlockInput;
  if (candidate.role !== 'user') return false;
  if (candidate.isDelegated || candidate.crossSession) return true;
  const text = typeof candidate.text === 'string' ? candidate.text : '';
  if (!text.trim()) return false;
  return (
    isSupervisorWakeText(text) ||
    isGoalContinueText(text) ||
    isSystemQueueItem({ prompt: text })
  );
}

/**
 * Returns `src` unchanged for inline `data:` / `blob:` URLs; otherwise appends or replaces
 * the `_r=<retryToken>` cache-busting query parameter while preserving any hash fragment.
 */
export function buildLightboxRetrySrc(
  src: string,
  retryToken: string | number = Date.now(),
): string {
  if (!src || /^(?:data:|blob:)/i.test(src.trim())) {
    return src;
  }
  const hashIdx = src.indexOf('#');
  const withoutHash = hashIdx >= 0 ? src.slice(0, hashIdx) : src;
  const hashPart = hashIdx >= 0 ? src.slice(hashIdx) : '';
  const queryIdx = withoutHash.indexOf('?');
  const basePath = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;
  const rawQuery = queryIdx >= 0 ? withoutHash.slice(queryIdx + 1) : '';
  const keptParams = rawQuery
    .split('&')
    .filter((part) => part.length > 0 && !/^_r(?:=|$)/.test(part));
  keptParams.push(`_r=${encodeURIComponent(String(retryToken))}`);
  return `${basePath}?${keptParams.join('&')}${hashPart}`;
}

/**
 * Resolves a safe download filename with an accurate image extension (e.g. `.svg` for
 * `data:image/svg+xml` Mermaid exports or MIME-matched extensions for inline `data:image/*` URLs).
 */
export function resolveLightboxDownloadName(src: string, fallbackLabel?: string): string {
  const trimmedSrc = (src ?? '').trim();
  const mimeMatch = trimmedSrc.match(/^data:(image\/[a-z0-9.+-]+)[;,]/i);
  const mimeExt = mimeMatch
    ? (DATA_IMAGE_MIME_EXT[mimeMatch[1]!.toLowerCase()] ?? '.png')
    : null;

  const srcBasename =
    !trimmedSrc || /^(?:data:|blob:)/i.test(trimmedSrc)
      ? ''
      : (trimmedSrc
          .replace(/[?#].*$/, '')
          .replace(/\\/g, '/')
          .split('/')
          .filter(Boolean)
          .pop() ?? '');
  const srcExtMatch = srcBasename.match(IMAGE_FILE_EXT_RE);
  const srcExt = srcExtMatch ? srcExtMatch[0].toLowerCase() : null;

  const rawBase = (fallbackLabel ?? '')
    .trim()
    .replace(/[?#].*$/, '')
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .pop()
    ?.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '-')
    .trim() ?? '';

  if (!rawBase) {
    if (srcBasename && IMAGE_FILE_EXT_RE.test(srcBasename)) {
      return srcBasename;
    }
    return `image${mimeExt ?? srcExt ?? '.png'}`;
  }

  if (mimeExt === '.svg' && !/\.svg$/i.test(rawBase)) {
    return IMAGE_FILE_EXT_RE.test(rawBase)
      ? rawBase.replace(IMAGE_FILE_EXT_RE, '.svg')
      : `${rawBase}.svg`;
  }

  if (IMAGE_FILE_EXT_RE.test(rawBase)) {
    return rawBase;
  }

  return `${rawBase}${mimeExt ?? srcExt ?? '.png'}`;
}

const TASK_STATUS_LABEL: Record<string, string> = {
  running: '执行中',
  waiting_approval: '待审批',
  plan_review: '计划待确认',
  review: '待审查',
  completed: '已完成',
  failed: '失败',
  queued: '排队中',
  cancelled: '已取消',
};

function loadSavedDockWidth(): number {
  try {
    const raw = localStorage.getItem(DOCK_WIDTH_STORAGE_KEY);
    const n = raw ? Number(raw) : NaN;
    if (Number.isFinite(n) && n >= 320 && n <= 780) return Math.round(n);
  } catch {
    // ignore
  }
  return 396;
}

const TIMELINE_VIS_STORAGE_KEY = 'cc_v3_timeline_vis';
const PLAN_MODE_STORAGE_PREFIX = 'cc_plan_mode_v1:';
const DRAFT_GOAL_STORAGE_PREFIX = 'cc_draft_goal_v1:';
const DRAFT_WATCHDOG_STORAGE_PREFIX = 'cc_draft_wd_v1:';
const PLAN_MODE_PROMPT_PREFIX =
  '【计划模式】请先只读调研并输出分步实施计划（含改动文件与验收方式），在我确认前不要修改任何文件或执行有副作用的命令。\n\n';

function loadThreadPlanMode(threadKey: string): boolean {
  try {
    return localStorage.getItem(`${PLAN_MODE_STORAGE_PREFIX}${threadKey}`) === '1';
  } catch {
    return false;
  }
}

function saveThreadPlanMode(threadKey: string, enabled: boolean): void {
  try {
    if (enabled) {
      localStorage.setItem(`${PLAN_MODE_STORAGE_PREFIX}${threadKey}`, '1');
    } else {
      localStorage.removeItem(`${PLAN_MODE_STORAGE_PREFIX}${threadKey}`);
    }
  } catch {
    // ignore storage quota errors
  }
}

function loadThreadDraftGoalState(threadKey: string): DraftGoalState {
  try {
    const raw = localStorage.getItem(`${DRAFT_GOAL_STORAGE_PREFIX}v2:${threadKey}`);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<DraftGoalState>;
      return {
        ...DEFAULT_DRAFT_GOAL_STATE,
        ...parsed,
        acceptanceCriteria: Array.isArray(parsed.acceptanceCriteria) ? parsed.acceptanceCriteria : [],
      };
    }
    const legacy = localStorage.getItem(`${DRAFT_GOAL_STORAGE_PREFIX}${threadKey}`) ?? '';
    if (legacy.trim()) {
      return {
        ...DEFAULT_DRAFT_GOAL_STATE,
        enabled: true,
        objective: legacy.trim(),
      };
    }
    return { ...DEFAULT_DRAFT_GOAL_STATE };
  } catch {
    return { ...DEFAULT_DRAFT_GOAL_STATE };
  }
}

function saveThreadDraftGoalState(threadKey: string, state: DraftGoalState): void {
  try {
    if (state.enabled || state.objective.trim() || state.verifyCommand.trim() || state.acceptanceCriteria.length > 0) {
      localStorage.setItem(`${DRAFT_GOAL_STORAGE_PREFIX}v2:${threadKey}`, JSON.stringify(state));
    } else {
      localStorage.removeItem(`${DRAFT_GOAL_STORAGE_PREFIX}v2:${threadKey}`);
      localStorage.removeItem(`${DRAFT_GOAL_STORAGE_PREFIX}${threadKey}`);
      localStorage.removeItem(`${DRAFT_WATCHDOG_STORAGE_PREFIX}${threadKey}`);
    }
  } catch {
    // ignore
  }
}

function loadStoredTimelineMode(): TimelineViewMode {
  try {
    const raw = localStorage.getItem(TIMELINE_VIS_STORAGE_KEY);
    if (raw === 'showAll' || raw === 'hideSuccessful' || raw === 'hideAll' || raw === 'zen') {
      return raw;
    }
  } catch {
    // ignore storage errors
  }
  return 'showAll';
}

function mergePrependExternalMessages(
  older: readonly ExternalPreviewMessage[],
  existing: readonly ExternalPreviewMessage[],
): ExternalPreviewMessage[] {
  if (older.length === 0) return [...existing];
  const seenIds = new Set<string>();
  for (const m of existing) {
    if (m.id) seenIds.add(m.id);
  }
  const uniqueOlder = older.filter((m) => !m.id || !seenIds.has(m.id));
  if (uniqueOlder.length === 0) return [...existing];
  return [...uniqueOlder, ...existing];
}

function batchHasVisibleItemsForMode(
  items: ReadonlyArray<{
    role?: string;
    eventType?: string;
    toolMeta?: { isError?: boolean };
    payload?: Record<string, unknown>;
  }>,
  mode: TimelineViewMode,
): boolean {
  if (mode === 'showAll') return items.length > 0;
  return items.some((it) => {
    if (it.role === 'user' || it.role === 'assistant') return true;
    if (it.toolMeta?.isError) return true;
    if (it.eventType === 'message') return true;
    if (it.eventType === 'error') {
      return !(it.payload?.willRetry === true || it.payload?.will_retry === true);
    }
    if (it.eventType === 'tool_call' || it.eventType === 'tool_result') {
      return Boolean(it.payload?.isError);
    }
    return false;
  });
}

const QUICK_PROMPTS = [
  '梳理当前项目的整体目录架构、核心入口与构建脚本',
  '检查当前仓库的未提交改动与潜在问题，给出改进建议',
  '运行当前项目的测试套件，分析并修复存在的错误',
];

const FREE_CHAT_QUICK_PROMPTS = [
  '帮我一起梳理一个想法的方案思路与关键权衡',
  '把接下来的需求拆分成清晰可执行的阶段与任务清单',
  '帮我审阅一段文案或技术设计，指出潜在盲点',
];

function isEditableOrModalContext(target: EventTarget | null): boolean {
  const check = (el: Element | null): boolean => {
    if (!el) return false;
    return Boolean(
      el.closest(
        'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="dialog"], .xterm',
      ),
    );
  };
  if (target instanceof Element && check(target)) return true;
  if (typeof document !== 'undefined') {
    if (document.activeElement instanceof Element && check(document.activeElement)) return true;
    if (document.querySelector('[role="dialog"]')) return true;
  }
  return false;
}

export interface TakeoverSubmitOptions {
  initialPrompt?: string;
  resumeInterrupted?: boolean;
  targetHarness?: HarnessKind;
  targetChannelId?: string | null;
  model?: string;
  effort?: string;
  permissionLevel?: PermissionLevel;
  collaborationMode?: 'plan' | 'default';
  bridgeMcpNames?: string[];
  bridgeSkillSlugs?: string[];
  attachments?: Array<{ name: string; mimeType: string; dataBase64: string }>;
}

export type WorkspaceCommandRequest =
  | { kind: 'open_file'; path: string; line?: number; seq: number }
  | { kind: 'toggle_inspector'; seq: number }
  | { kind: 'open_diff_inspector'; seq: number }
  | { kind: 'open_terminal'; seq: number }
  | { kind: 'attach_review_comments'; seq: number }
  | { kind: 'focus_composer'; seq: number }
  | { kind: 'timeline_mode'; mode: 'showAll' | 'zen'; seq: number }
  | { kind: 'seed_new_prompt'; prompt: string; seq: number };

function managedQuestionKey(taskId: string, question: Extract<TimelineBlock, { type: 'question' }>) {
  return JSON.stringify(['taskq', taskId, question.sessionId ?? null, question.callId ?? question.id]);
}

interface WorkbenchPageProps {
  user?: AuthUser | null;
  onUserUpdated?: (user: AuthUser) => void;
  onOpenPermissionSettings?: () => void;
  onAllowAndUpgradeFullAuto?: (approval: ApprovalItem) => Promise<void>;
  selection: WorkbenchSelection;
  detail: TaskDetailResponse | null;
  detailLoading?: boolean;
  detailError?: string | null;
  workspaceError?: string | null;
  authExpiredNotice?: boolean;
  onRelogin?: () => void;
  hosts: HostItem[];
  projects: ProjectItem[];
  tasks: TaskItem[];
  externalSessions: ExternalSessionItem[];
  modelCatalogs?: StoredHarnessCatalogItem[];
  modelChannels?: ModelChannelItem[];
  modelsRefreshing?: boolean;
  quotas?: QuotaStateItem[];
  customTitlesByKey?: Record<string, string>;
  droppedFilesRequest?: { files: File[]; seq: number } | null;
  onConsumeDroppedFiles?: () => void;
  workspaceCommandRequest?: WorkspaceCommandRequest | null;
  onConsumeWorkspaceCommand?: () => void;
  onRenameSession?: (
    item: { kind: 'task' | 'external'; id: string; key: string; title: string },
    nextTitle: string,
  ) => void;
  activeSessionItem?: UnifiedSessionItem | null;
  onTogglePinSession?: (item: UnifiedSessionItem) => void;
  onToggleSettleSession?: (item: UnifiedSessionItem) => void;
  onSnoozeSession?: (item: UnifiedSessionItem, untilMs: number | null) => void;
  worktreeProgressByTask?: Record<string, WorktreeSetupProgressItem>;
  onClearWorktreeProgress?: (taskId: string) => void;
  selectedHostId: string | null;
  ws: CloudWSClient | null;
  wsSnapshot?: WsPhaseSnapshot;
  activeSessionTps?: ModelTpsSnapshot | null;
  onForceReconnectWs?: () => void;
  theme: 'dark' | 'light';
  themePreset?: ThemePreset;
  onSelectHost: (hostId: string) => void;
  onRefreshModels?: (hostId?: string | null, harness?: HarnessKind) => Promise<void>;
  onProbeChannelModels?: (channelId: string) => Promise<void>;
  onOpenChannelSettings?: () => void;
  onSelectSession: (next: WorkbenchSelection) => void;
  onRefreshWorkspace: () => Promise<void>;
  onRefreshDetail: () => Promise<void>;
  onSyncTaskQueue?: (
    taskId: string,
    items: ThreadQueueItem[],
    queueRevision: number | null,
  ) => void;
  onPrependTaskHistory?: (
    taskId: string,
    page: TaskHistoryPageResponse,
    meta?: { fillGapId?: string },
  ) => void;
  onDecideApproval: (id: string, decision: ApprovalDecisionKind, note?: string) => Promise<void>;
  onRefreshApproval?: (id: string, taskId: string) => Promise<void>;
  onTakeoverExternal: (
    ext: ExternalSessionItem,
    opts?: TakeoverSubmitOptions,
    onConfirmed?: () => void,
  ) => Promise<boolean | void>;
  onTaskCreated: (task: TaskItem) => void;
  onTaskCreatedInBackground?: (tasks: TaskItem[]) => void;
  onOpenDiffReview: () => void;
  onOpenPlanApproval?: () => void;
  onOpenTimeline?: () => void;
  onOpenUsageAnalytics?: () => void;
  onOpenResidentFeedback?: (feedbackPrompt?: string) => Promise<void> | void;
  onOpenNewTask: (projectId?: string | null) => void;
  onOpenAddProject?: (hostId?: string | null) => void;
  onOpenJumpPalette?: () => void;
  onCollapseSidebarForInspector?: () => void;
}

export function WorkbenchPage({
  user = null,
  onUserUpdated,
  onOpenPermissionSettings,
  onAllowAndUpgradeFullAuto,
  selection,
  detail,
  detailLoading = false,
  detailError = null,
  workspaceError = null,
  authExpiredNotice = false,
  onRelogin,
  hosts,
  projects,
  tasks,
  externalSessions,
  modelCatalogs = [],
  modelChannels = EMPTY_MODEL_CHANNELS,
  modelsRefreshing = false,
  quotas = [],
  customTitlesByKey = {},
  droppedFilesRequest = null,
  onConsumeDroppedFiles,
  workspaceCommandRequest = null,
  onConsumeWorkspaceCommand,
  onRenameSession,
  activeSessionItem = null,
  onTogglePinSession,
  onToggleSettleSession,
  onSnoozeSession,
  worktreeProgressByTask = {},
  onClearWorktreeProgress,
  selectedHostId,
  ws,
  wsSnapshot,
  activeSessionTps: externalActiveSessionTps,
  onForceReconnectWs,
  theme,
  themePreset = 'song_zen',
  onSelectHost,
  onRefreshModels,
  onProbeChannelModels,
  onOpenChannelSettings,
  onSelectSession,
  onRefreshWorkspace,
  onRefreshDetail,
  onSyncTaskQueue,
  onPrependTaskHistory,
  onDecideApproval,
  onRefreshApproval,
  onTakeoverExternal,
  onTaskCreated,
  onTaskCreatedInBackground,
  onOpenDiffReview,
  onOpenPlanApproval,
  onOpenTimeline,
  onOpenUsageAnalytics,
  onOpenResidentFeedback,
  onOpenNewTask,
  onOpenAddProject,
  onOpenJumpPalette,
  onCollapseSidebarForInspector,
}: WorkbenchPageProps) {
  const lifecycleControls = residentLifecycleControls(activeSessionItem);
  const [prompt, setPrompt] = useState('');
  const [chips, setChips] = useState<ComposerChipItem[]>([]);
  const promptRef = useRef(prompt);
  promptRef.current = prompt;
  const chipsRef = useRef(chips);
  chipsRef.current = chips;
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [queueItems, setQueueItems] = useState<ThreadQueueItem[]>([]);
  const queueItemsRef = useRef<ThreadQueueItem[]>(queueItems);
  queueItemsRef.current = queueItems;
  const queueSyncByTaskRef = useRef<Map<string, QueueSyncRecord>>(new Map());
  const inFlightQueueMutationsByTaskRef = useRef<Map<string, number>>(new Map());
  const activeTaskIdRef = useRef<string | null>(null);
  const prevQueueSyncTaskIdRef = useRef<string | null>(null);
  const [undoQueueBatch, setUndoQueueBatch] = useState<{
    taskId: string;
    receipt: QueueRemovalReceipt;
    deadline: number;
  } | null>(null);
  const undoQueueTimerRef = useRef<number | null>(null);
  const [checkpoints, setCheckpoints] = useState<ThreadCheckpointItem[]>([]);
  const [rewindRequestSeq, setRewindRequestSeq] = useState(0);
  const [requestedTurnSeq, setRequestedTurnSeq] = useState<{ turnSeq: number; seq: number } | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inlinePlanPreview, setInlinePlanPreview] = useState<{
    taskId: string;
    feedbackNote?: string | null;
    steps: Array<{ role: string; goal: string }>;
  } | null>(null);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('files');
  const [dockWidth, setDockWidth] = useState<number>(loadSavedDockWidth);
  const [dockWide, setDockWide] = useState(false);
  const [liveDiffSummary, setLiveDiffSummary] = useState<{
    taskId: string;
    files: number;
    add: number;
    del: number;
  } | null>(null);
  const [pendingTerminalCommand, setPendingTerminalCommand] = useState<{
    text: string;
    seq: number;
  } | null>(null);
  const [timelineMode, setTimelineMode] = useState<TimelineViewMode>(loadStoredTimelineMode);
  const [requestedPreview, setRequestedPreview] = useState<{ path: string; line?: number } | null>(null);
  const [workspaceFiles, setWorkspaceFiles] = useState<string[]>([]);
  const [headerMoreOpen, setHeaderMoreOpen] = useState(false);
  const [viewFilterOpen, setViewFilterOpen] = useState(false);
  const [mobileSessionSheetOpen, setMobileSessionSheetOpen] = useState(false);
  const [timelineFindOpen, setTimelineFindOpen] = useState(false);
  const [extStaleError, setExtStaleError] = useState<string | null>(null);
  const [approvingSetupTaskId, setApprovingSetupTaskId] = useState<string | null>(null);
  const [mobileRenameModal, setMobileRenameModal] = useState<{
    item: { kind: 'task' | 'external'; id: string; key: string; title: string };
    value: string;
    error: string | null;
  } | null>(null);
  const mobileRenameBackdropRef = useRef<HTMLDivElement | null>(null);
  const mobileRenameCardRef = useRef<HTMLDivElement | null>(null);
  const cancelContractConfirm = useConfirmArm(3500);
  const quickPromptReplaceConfirm = useConfirmArm(3500);
  const [pendingQuickPrompt, setPendingQuickPrompt] = useState<string | null>(null);
  const isMobileTouch = useIsMobileTouch();

  useModalFocus({
    open: Boolean(mobileRenameModal),
    containerRef: mobileRenameCardRef,
    onClose: () => setMobileRenameModal(null),
  });
  useBackDismiss(Boolean(mobileRenameModal), () => setMobileRenameModal(null), 'mobile-rename-modal');
  useEffect(() => {
    if (!mobileRenameModal) return;
    const detachBackdrop = mobileRenameBackdropRef.current
      ? attachBackdropTouchLock(mobileRenameBackdropRef.current)
      : undefined;
    const detachCard = mobileRenameCardRef.current
      ? attachTouchScrollGuard(mobileRenameCardRef.current)
      : undefined;
    return () => {
      detachBackdrop?.();
      detachCard?.();
    };
  }, [Boolean(mobileRenameModal)]);
  const [isMobileDockViewport, setIsMobileDockViewport] = useState<boolean>(
    () => typeof window !== 'undefined' && window.innerWidth <= 920,
  );
  const lightboxBackdropRef = useRef<HTMLDivElement | null>(null);
  const lightboxCardRef = useRef<HTMLDivElement | null>(null);
  const sessionSheetBackdropRef = useRef<HTMLDivElement | null>(null);
  const sessionSheetCardRef = useRef<HTMLDivElement | null>(null);
  const [editingHeaderTitle, setEditingHeaderTitle] = useState(false);
  const [headerTitleDraft, setHeaderTitleDraft] = useState('');
  const headerRenameSkipBlurRef = useRef(false);
  const [optimisticTurn, setOptimisticTurn] = useState<{
    taskId: string;
    id: string;
    text: string;
    chips?: ComposerChipItem[];
    timestamp: string;
  } | null>(null);
  const [confirmedSendSignal, setConfirmedSendSignal] = useState<{
    threadKey: string;
    seq: number;
  } | null>(null);
  const pendingTaskSendRef = useRef<
    Map<
      string,
      {
        threadKey: string;
        taskId: string;
        sentAt: number;
        promptCandidates: string[];
        attachmentNames: string[];
        attachmentCount: number;
        dispatchMode: 'auto' | 'queue' | 'steer';
        baselineUserEventIds: Set<string>;
        baselineQueueIds: Set<string>;
        clearDraftOnce: () => void;
        confirmed: boolean;
      }
    >
  >(new Map());
  const matchedDetailRef = useRef<TaskDetailResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [submitBusyLabel, setSubmitBusyLabel] = useState<string | null>(null);
  const [settingsNotice, setSettingsNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{
    src: string;
    alt?: string;
    filePath?: string;
    loadError?: boolean;
  } | null>(null);
  const lightboxOpen = Boolean(lightbox);
  const [centerWidthBand, setCenterWidthBand] = useState<'normal' | 'compact' | 'tight'>(() => {
    if (typeof window === 'undefined') return 'normal';
    if (window.innerWidth <= 560) return 'tight';
    if (window.innerWidth <= 760) return 'compact';
    return 'normal';
  });

  const [dharmaCornerMode, setDharmaCornerMode] = useState<'bottom-right' | 'tight-corner' | 'lifted'>(() => {
    if (typeof window === 'undefined') return 'bottom-right';
    return window.innerWidth < 940 ? 'lifted' : 'bottom-right';
  });
  const isDharmaLight = isDharmaLightTheme(theme, themePreset);
  const dharmaVariant = getDharmaVariant(themePreset);

  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const centerPaneRef = useRef<HTMLElement | null>(null);
  const composerAreaRef = useRef<HTMLDivElement | null>(null);
  const mobileDockScrimRef = useRef<HTMLDivElement | null>(null);
  const feedEndRef = useRef<HTMLDivElement | null>(null);
  const timelineScrollRef = useRef<HTMLDivElement | null>(null);
  const readingPositions = useRef(new Map<string, TimelinePosition>());
  const composerApiRef = useRef<ComposerHandle | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const headerMoreRef = useRef<HTMLDivElement | null>(null);
  const viewFilterRef = useRef<HTMLDivElement | null>(null);

  const showTransientNotice = useCallback((msg: string | null) => {
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    setSettingsNotice(msg);
    if (msg) {
      noticeTimerRef.current = window.setTimeout(() => {
        setSettingsNotice(null);
        noticeTimerRef.current = null;
      }, 2800);
    }
  }, []);

  // Inline new-session & external-resume composer controls
  const [draftProjectId, setDraftProjectId] = useState<string>('');
  const [draftHarness, setDraftHarness] = useState<HarnessKind>('codex');
  const [draftChannelId, setDraftChannelId] = useState<string | null>(null);
  const [draftModel, setDraftModel] = useState(EMERGENCY_BASELINES.codex.model);
  const [draftEffort, setDraftEffort] = useState(EMERGENCY_BASELINES.codex.effort);
  const [draftMode, setDraftMode] = useState<WorktreeMode>('worktree');
  const [draftBaseBranch, setDraftBaseBranch] = useState('');
  const [draftPerm, setDraftPerm] = useState<PermissionLevel>('auto_in_worktree');
  const draftPermTouchedRef = useRef(false);
  const [optimisticTaskPerm, setOptimisticTaskPerm] = useState<{
    taskId: string;
    level: PermissionLevel;
  } | null>(null);
  const permPatchInFlightRef = useRef(false);
  const [parallelChoices, setParallelChoices] = useState<ParallelModelChoice[]>([]);

  const [resumeModel, setResumeModel] = useState(EMERGENCY_BASELINES.codex.model);
  const [resumeEffort, setResumeEffort] = useState(EMERGENCY_BASELINES.codex.effort);
  const [resumePerm, setResumePerm] = useState<PermissionLevel>('auto_in_worktree');
  const resumeModelTouchedRef = useRef(false);
  const resumeEffortTouchedRef = useRef(false);
  const resumePermTouchedRef = useRef(false);

  // External session live preview state (LRU cached + request sequence guarded + backward pagination)
  const [preview, setExtPreview] = useState<ExternalHistory | null>(null);
  const extHistory = selection.kind === 'external' && preview?.preview.item.id === selection.id ? preview : null;
  const extPreview = extHistory?.preview ?? null;
  const [extLoading, setExtLoading] = useState(false);
  const [extError, setExtError] = useState<string | null>(null);
  const [extLoadingMore, setExtLoadingMore] = useState(false);
  const [extHistoryError, setExtHistoryError] = useState<string | null>(null);
  const [extLoadedOlderCount, setExtLoadedOlderCount] = useState(0);
  const extPreviewCacheRef = useRef(new Map<string, ExternalHistory>());
  const extReqSeqRef = useRef(0);
  const extPageSeqRef = useRef(0);
  const extPageBusyRef = useRef(false);

  // Task history backward pagination state (both older live host_events and pre-takeover imported messages)
  const [taskLoadingMore, setTaskLoadingMore] = useState(false);
  const [taskHistoryError, setTaskHistoryError] = useState<string | null>(null);
  const [taskLoadedOlderByTaskId, setTaskLoadedOlderByTaskId] = useState<Record<string, number>>({});
  const [olderTaskImportedByTaskId, setOlderTaskImportedByTaskId] = useState<
    Record<string, ExternalPreviewMessage[]>
  >({});
  const taskHistoryReqSeqRef = useRef(0);
  const taskPageBusyRef = useRef(false);

  const threadDraftKey =
    selection.kind === 'task'
      ? `task:${selection.id}`
      : selection.kind === 'external'
        ? `ext:${selection.id}`
        : `new:${selection.projectId ?? 'default'}`;

  const [draftOwnerKey, setDraftOwnerKey] = useState<string | null>(null);
  const [attachmentsOwnerKey, setAttachmentsOwnerKey] = useState<string | null>(null);
  const [planMode, setPlanMode] = useState<boolean>(() => loadThreadPlanMode(threadDraftKey));
  const [draftGoalState, setDraftGoalState] = useState<DraftGoalState>(() =>
    loadThreadDraftGoalState(threadDraftKey),
  );
  const updateDraftGoalState = useCallback(
    (next: DraftGoalState) => {
      setDraftGoalState(next);
      saveThreadDraftGoalState(threadDraftKey, next);
    },
    [threadDraftKey],
  );

  const prevDraftKeyRef = useRef<string | null>(null);
  const liveDraftRef = useRef<{
    prompt: string;
    chips: ComposerChipItem[];
    attachments: ComposerAttachment[];
  }>({ prompt: '', chips: [], attachments: [] });
  liveDraftRef.current = { prompt, chips, attachments };

  const attachmentsOwnerKeyRef = useRef<string | null>(null);
  attachmentsOwnerKeyRef.current = attachmentsOwnerKey;

  // Per-thread isolated draft load/save (prompt + chips in localStorage, attachments in IndexedDB)
  useEffect(() => {
    const prevKey = prevDraftKeyRef.current;
    if (prevKey && prevKey !== threadDraftKey) {
      saveThreadTextAndChips(prevKey, liveDraftRef.current.prompt, liveDraftRef.current.chips);
      if (attachmentsOwnerKeyRef.current === prevKey) {
        saveThreadAttachmentsImmediate(prevKey, liveDraftRef.current.attachments);
      }
    }
    prevDraftKeyRef.current = threadDraftKey;

    const loaded = loadThreadTextAndChips(threadDraftKey);
    setPrompt(loaded.prompt);
    setChips(loaded.chips);
    setDraftOwnerKey(threadDraftKey);
    setPlanMode(loadThreadPlanMode(threadDraftKey));
    setDraftGoalState(loadThreadDraftGoalState(threadDraftKey));
    if (!threadDraftKey.startsWith('new:')) {
      setParallelChoices([]);
    }
    setAttachments([]);
    attachmentsOwnerKeyRef.current = null;
    setAttachmentsOwnerKey(null);
    setError(null);
    setExtStaleError(null);
    setPendingQuickPrompt(null);
    quickPromptReplaceConfirm.disarm();
    cancelContractConfirm.disarm();
    setHeaderMoreOpen(false);
    setViewFilterOpen(false);
    setTimelineFindOpen(false);
    setLightbox(null);
    setEditingHeaderTitle(false);
    if (typeof window !== 'undefined' && window.innerWidth <= 920) {
      setInspectorOpen(false);
    }

    let cancelled = false;
    void loadThreadAttachments(threadDraftKey).then((atts) => {
      if (!cancelled) {
        attachmentsOwnerKeyRef.current = threadDraftKey;
        setAttachments(atts);
        setAttachmentsOwnerKey(threadDraftKey);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [threadDraftKey]);

  useEffect(() => {
    if (draftOwnerKey !== threadDraftKey) return;
    saveThreadTextAndChips(threadDraftKey, prompt, chips);
  }, [draftOwnerKey, threadDraftKey, prompt, chips]);

  useEffect(() => {
    if (attachmentsOwnerKey !== threadDraftKey) return;
    saveThreadAttachmentsDebounced(threadDraftKey, attachments);
  }, [attachmentsOwnerKey, threadDraftKey, attachments]);

  // Consume files dropped onto a sidebar thread row once that thread's attachments have loaded
  useEffect(() => {
    if (!droppedFilesRequest || droppedFilesRequest.files.length === 0) return;
    if (attachmentsOwnerKey !== threadDraftKey) return;
    composerApiRef.current?.ingestFiles(droppedFilesRequest.files);
    composerApiRef.current?.focus();
    onConsumeDroppedFiles?.();
  }, [droppedFilesRequest, attachmentsOwnerKey, threadDraftKey, onConsumeDroppedFiles]);

  const attachPendingCommentsRef = useRef<() => void>(() => {});
  const toggleTerminalRef = useRef<() => void>(() => {});
  const copyLatestAssistantRef = useRef<() => void>(() => {});

  // Consume global JumpPalette workbench commands (⌘P file:line jump, dock/terminal/diff/zen/seed prompt)
  useEffect(() => {
    if (!workspaceCommandRequest) return;
    if (workspaceCommandRequest.kind === 'seed_new_prompt') {
      if (!threadDraftKey.startsWith('new:') || draftOwnerKey !== threadDraftKey) return;
      setPrompt(workspaceCommandRequest.prompt);
      composerApiRef.current?.focus();
      onConsumeWorkspaceCommand?.();
      return;
    }
    if (workspaceCommandRequest.kind === 'focus_composer') {
      window.setTimeout(() => composerApiRef.current?.focus(), 0);
      onConsumeWorkspaceCommand?.();
      return;
    }
    if (workspaceCommandRequest.kind === 'attach_review_comments') {
      attachPendingCommentsRef.current();
      onConsumeWorkspaceCommand?.();
      return;
    }
    if (workspaceCommandRequest.kind === 'open_file') {
      setInspectorOpen(true);
      setInspectorTab('files');
      setRequestedPreview(
        workspaceCommandRequest.line
          ? { path: workspaceCommandRequest.path, line: workspaceCommandRequest.line }
          : { path: workspaceCommandRequest.path },
      );
    } else if (workspaceCommandRequest.kind === 'toggle_inspector') {
      setInspectorOpen((v) => !v);
    } else if (workspaceCommandRequest.kind === 'open_diff_inspector') {
      setInspectorOpen(true);
      setInspectorTab('diff');
    } else if (workspaceCommandRequest.kind === 'open_terminal') {
      toggleTerminalRef.current();
    } else if (workspaceCommandRequest.kind === 'timeline_mode') {
      setTimelineMode(workspaceCommandRequest.mode);
      try {
        localStorage.setItem(TIMELINE_VIS_STORAGE_KEY, workspaceCommandRequest.mode);
      } catch {
        // ignore
      }
    }
    onConsumeWorkspaceCommand?.();
  }, [workspaceCommandRequest, threadDraftKey, draftOwnerKey, onConsumeWorkspaceCommand]);

  // Close session header popovers on outside pointerdown or Escape (iOS Safari compatible)
  useEffect(() => {
    if (!headerMoreOpen && !viewFilterOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (headerMoreOpen && headerMoreRef.current && !headerMoreRef.current.contains(e.target as Node)) {
        setHeaderMoreOpen(false);
      }
      if (viewFilterOpen && viewFilterRef.current && !viewFilterRef.current.contains(e.target as Node)) {
        setViewFilterOpen(false);
      }
    };
    const onKeyCapture = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (e.defaultPrevented || hasActiveConfirmArm()) return;
        const popover = headerMoreOpen ? headerMoreRef.current : viewFilterRef.current;
        if (popover && !isTopmostModalContainer(popover)) return;
        if (hasVisibleChildPopover({ exclude: popover })) return;
        e.preventDefault();
        e.stopPropagation();
        popover?.querySelector<HTMLButtonElement>('[aria-expanded]')?.focus();
        setHeaderMoreOpen(false);
        setViewFilterOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyCapture, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyCapture, true);
    };
  }, [headerMoreOpen, viewFilterOpen]);

  // Track mobile slide-over Inspector Dock breakpoint reactively (handles device rotation across 920px)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () => setIsMobileDockViewport(window.innerWidth <= 920);
    sync();
    window.addEventListener('resize', sync);
    const mq =
      typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 920px)') : null;
    mq?.addEventListener?.('change', sync);
    return () => {
      window.removeEventListener('resize', sync);
      mq?.removeEventListener?.('change', sync);
    };
  }, []);

  useBackDismiss(isMobileDockViewport && inspectorOpen, () => setInspectorOpen(false), 'inspector-dock');
  useBackDismiss(
    lightboxOpen,
    () => {
      setLightbox(null);
      return true;
    },
    'image-lightbox',
  );

  useModalFocus({
    open: lightboxOpen,
    containerRef: lightboxCardRef,
    onClose: () => setLightbox(null),
  });

  // Lock background timeline touch scrolling & handle Escape when mobile slide-over Inspector Dock is open (<= 920px)
  useEffect(() => {
    if (!inspectorOpen || !isMobileDockViewport || typeof document === 'undefined') return;
    document.body.classList.add('v3-mobile-dock-open');
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented || hasActiveConfirmArm()) return;
      if (
        e.key === 'Escape' &&
        isTopmostModalContainer(workspaceRef.current) &&
        !hasVisibleChildPopover() &&
        !document.querySelector('.v3-terminal-shell.is-fullscreen')
      ) {
        e.preventDefault();
        setInspectorOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    const detachScrim = mobileDockScrimRef.current
      ? attachBackdropTouchLock(mobileDockScrimRef.current)
      : undefined;
    return () => {
      document.body.classList.remove('v3-mobile-dock-open');
      window.removeEventListener('keydown', onKey);
      detachScrim?.();
    };
  }, [inspectorOpen, isMobileDockViewport]);

  // Lock body scroll & touch gestures while the full-screen image/diagram lightbox is open
  useEffect(() => {
    if (!lightboxOpen) return;
    const releaseBodyLock = acquireModelSheetBodyLock();
    const detachBackdrop = lightboxBackdropRef.current
      ? attachBackdropTouchLock(lightboxBackdropRef.current)
      : undefined;
    const detachCardGuard = lightboxCardRef.current
      ? attachTouchScrollGuard(lightboxCardRef.current, {
          verticalScrollSelectors: ['.cc-lightbox-error'],
          allowSelfVerticalScroll: true,
        })
      : undefined;
    return () => {
      detachCardGuard?.();
      detachBackdrop?.();
      releaseBodyLock();
    };
  }, [lightboxOpen]);

  const selectedExternal = useMemo(
    () =>
      selection.kind === 'external'
        ? externalSessions.find((e) => e.id === selection.id) ?? null
        : null,
    [selection, externalSessions],
  );

  const activeHosts = useMemo(() => hosts.filter((h) => !h.revokedAt), [hosts]);
  const hostNameById = useMemo(
    () => new Map(activeHosts.map((h) => [h.id, h.name])),
    [activeHosts],
  );
  const hasMultiHost = activeHosts.length > 1;
  const preferredNewHostId =
    selectedHostId ?? activeHosts.find((h) => h.online)?.id ?? activeHosts[0]?.id ?? null;

  const selectableProjects = useMemo(() => {
    const list = projects.filter((p) => !isScratchChatProject(p));
    if (!preferredNewHostId || activeHosts.length <= 1) return list;
    return [...list].sort((a, b) => {
      const aMatch = a.hostId === preferredNewHostId ? 0 : 1;
      const bMatch = b.hostId === preferredNewHostId ? 0 : 1;
      return aMatch - bMatch;
    });
  }, [projects, preferredNewHostId, activeHosts.length]);

  const formatProjectOptionLabel = useCallback(
    (p: ProjectItem) => {
      if (!hasMultiHost) return p.name;
      const hName = hostNameById.get(p.hostId);
      return hName ? `${p.name} · ${hName}` : p.name;
    },
    [hasMultiHost, hostNameById],
  );

  const handleSelectDraftProject = useCallback(
    (val: string) => {
      setDraftProjectId(val);
      onSelectSession({ kind: 'new', projectId: val || null });
      if (val) {
        const hit = selectableProjects.find((p) => p.id === val);
        if (hit && hit.hostId && hit.hostId !== selectedHostId) {
          onSelectHost(hit.hostId);
        }
      }
    },
    [selectableProjects, selectedHostId, onSelectHost, onSelectSession],
  );

  // Sync draftProjectId when selection is 'new': keep free-chat ('') when projectId is null
  useEffect(() => {
    if (selection.kind === 'new') {
      if (selection.projectId && selectableProjects.some((p) => p.id === selection.projectId)) {
        setDraftProjectId(selection.projectId);
      } else {
        setDraftProjectId('');
      }
    }
  }, [selection, selectableProjects]);

  // Reset draftBaseBranch & untouched draftPerm override when selected new-session project changes
  useEffect(() => {
    setDraftBaseBranch('');
    draftPermTouchedRef.current = false;
  }, [draftProjectId]);

  // Sync external resume model/effort defaults from detected transcript metadata first,
  // falling back to live catalog defaults only when transcript metadata is unavailable.
  useEffect(() => {
    resumeModelTouchedRef.current = false;
    resumeEffortTouchedRef.current = false;
    resumePermTouchedRef.current = false;
    if (selectedExternal) {
      const resolved = resolveHarnessModels(
        modelCatalogs,
        selectedExternal.hostId,
        selectedExternal.harness,
        selectedExternal.detectedModel ?? undefined,
      );
      setResumeModel(selectedExternal.detectedModel || resolved.defaultModel);
      setResumeEffort(selectedExternal.detectedEffort || resolved.defaultEffort);
    }
  }, [selectedExternal?.id, selectedExternal?.harness, selectedExternal?.hostId]);

  useEffect(() => {
    if (!selectedExternal) return;
    if (selectedExternal.detectedModel && !resumeModelTouchedRef.current) {
      setResumeModel(selectedExternal.detectedModel);
    }
    if (selectedExternal.detectedEffort && !resumeEffortTouchedRef.current) {
      setResumeEffort(selectedExternal.detectedEffort);
    }
  }, [selectedExternal?.id, selectedExternal?.detectedModel, selectedExternal?.detectedEffort]);

  useEffect(() => {
    if (!selectedExternal || extPreview?.item?.id !== selectedExternal.id) return;
    const detModel = extPreview?.contextMeta?.detectedModel || extPreview?.item?.detectedModel;
    const detEffort = extPreview?.contextMeta?.detectedEffort || extPreview?.item?.detectedEffort;
    if (detModel && !resumeModelTouchedRef.current) setResumeModel(detModel);
    if (detEffort && !resumeEffortTouchedRef.current) setResumeEffort(detEffort);
  }, [
    selectedExternal?.id,
    extPreview?.item?.id,
    extPreview?.item?.detectedModel,
    extPreview?.item?.detectedEffort,
    extPreview?.contextMeta?.detectedModel,
    extPreview?.contextMeta?.detectedEffort,
  ]);

  // Staged standby cross-harness switch for external session preview (待命模式)
  const [stagedExternalSwitch, setStagedExternalSwitch] = useState<{
    targetHarness: HarnessKind;
    targetChannelId: string | null;
    targetModel: string;
    targetEffort: string;
    bridgeMcpNames: string[];
    bridgeSkillSlugs: string[];
  } | null>(null);

  // Pre-flight confirmation dialog state (shown ONLY when warnings exist)
  const [preflightPrompt, setPreflightPrompt] = useState<{
    preflight: SwitchPreflightResponse;
    intent: 'stage' | 'resume_interrupted';
    mode: 'task' | 'external';
    targetHarness: HarnessKind;
    targetModel: string;
    targetEffort: string;
    targetChannelId?: string | null;
  } | null>(null);

  // Interactive loading & inline recovery state for StagedSwitchBanner "立即从断点继续执行"
  const [stagedResuming, setStagedResuming] = useState(false);
  const [stagedResumeError, setStagedResumeError] = useState<string | null>(null);

  useEffect(() => {
    setStagedExternalSwitch(null);
    setPreflightPrompt(null);
    setStagedResuming(false);
    setStagedResumeError(null);
  }, [selectedExternal?.id, selection.kind, selection.kind === 'task' ? selection.id : null]);

  // Global focus-on-type, Cmd/Ctrl+\ right dock toggle, Ctrl+J / ⌘⇧J terminal toggle,
  // ⌘⇧M model picker, ⌘⇧E effort cycle, ⌘⇧A permission cycle, Ctrl+O copy latest reply & paste-anywhere forwarding
  useEffect(() => {
    const onGlobalKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      const hasDialog = Boolean(document.querySelector('[role="dialog"]'));
      const inTerminal = Boolean(
        document.activeElement instanceof Element && document.activeElement.closest('.xterm'),
      );

      if (mod && !e.shiftKey && !e.altKey && e.key === '\\') {
        if (!hasDialog) {
          e.preventDefault();
          setInspectorOpen((v) => !v);
        }
        return;
      }
      if (
        ((e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && key === 'j') ||
          (mod && e.shiftKey && !e.altKey && key === 'j')) &&
        !hasDialog
      ) {
        e.preventDefault();
        toggleTerminalRef.current();
        return;
      }
      if (mod && e.shiftKey && !e.altKey && key === 'm') {
        if (!hasDialog) {
          e.preventDefault();
          composerApiRef.current?.openModelPicker();
        }
        return;
      }
      if (mod && e.shiftKey && !e.altKey && key === 'e') {
        if (!hasDialog && !inTerminal) {
          e.preventDefault();
          composerApiRef.current?.cycleEffort();
        }
        return;
      }
      if (mod && e.shiftKey && !e.altKey && key === 'a') {
        if (!hasDialog && !inTerminal) {
          e.preventDefault();
          composerApiRef.current?.cyclePermission();
        }
        return;
      }
      if (e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && key === 'o') {
        if (!hasDialog && !inTerminal) {
          e.preventDefault();
          copyLatestAssistantRef.current();
        }
        return;
      }
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      if (e.key.length !== 1 || e.key === ' ') return;
      if (isEditableOrModalContext(e.target)) return;
      if (
        (e.target instanceof Element &&
          e.target.closest('button, a, [role="button"], .v3-question-card, .v3-docked-question-tray')) ||
        (document.activeElement instanceof Element &&
          document.activeElement.closest('button, a, [role="button"], .v3-question-card, .v3-docked-question-tray'))
      ) {
        return;
      }
      composerApiRef.current?.focus();
    };
    const onGlobalPaste = (e: globalThis.ClipboardEvent) => {
      if (e.defaultPrevented) return;
      if (isEditableOrModalContext(e.target)) return;
      const dt = e.clipboardData;
      if (!dt) return;
      const hasFiles = Array.from(dt.items ?? []).some((item) => item.kind === 'file');
      const hasText = Boolean(dt.getData('text/plain'));
      if (!hasFiles && !hasText) return;
      e.preventDefault();
      composerApiRef.current?.ingestPaste(dt);
    };
    window.addEventListener('keydown', onGlobalKeyDown);
    window.addEventListener('paste', onGlobalPaste);
    return () => {
      window.removeEventListener('keydown', onGlobalKeyDown);
      window.removeEventListener('paste', onGlobalPaste);
    };
  }, []);

  const loadExternalPreview = useCallback(async (extId: string) => {
    const reqSeq = ++extReqSeqRef.current;
    const cached = extPreviewCacheRef.current.get(extId) ?? null;
    if (cached) {
      setExtPreview(cached);
      setExtLoading(false);
    } else {
      setExtPreview(null);
      setExtLoading(true);
    }
    setExtError(null);
    try {
      const res = await externalApi.preview(extId, {
        limit: isMobileTouchViewport() ? 40 : 80,
      });
      if (extReqSeqRef.current !== reqSeq || res.item.id !== extId) return;
      const cache = extPreviewCacheRef.current;
      const mergedRes = refreshExternalHistory(cache.get(extId), res);
      cache.delete(extId);
      cache.set(extId, mergedRes);
      const maxCached = isMobileTouchViewport() ? 4 : 24;
      while (cache.size > maxCached) {
        const oldestKey = cache.keys().next().value;
        if (!oldestKey) break;
        cache.delete(oldestKey);
      }
      setExtPreview(mergedRes);
      setExtStaleError(null);
    } catch (err) {
      if (extReqSeqRef.current === reqSeq) {
        const msg = formatUiError(err, '无法加载外部会话记录');
        if (!cached) {
          setExtError(msg);
        } else {
          setExtStaleError(msg);
        }
      }
    } finally {
      if (extReqSeqRef.current === reqSeq) {
        setExtLoading(false);
      }
    }
  }, []);

  const handleLoadMoreExternalHistory = useCallback(async (windowKey?: string): Promise<boolean> => {
    if (selection.kind !== 'external' || extPageBusyRef.current) return false;
    const extId = selection.id;
    const cache = extPreviewCacheRef.current;
    const history = cache.get(extId);
    const target = windowKey ? history?.windows.find((window) => window.key === windowKey) : history?.windows[0];
    if (!target?.nextCursor) return false;
    const request = ++extPageSeqRef.current;
    extPageBusyRef.current = true;
    setExtLoadingMore(true);
    try {
      let cursor: string | null = target.nextCursor;
      const seenCursors = new Set(target.cursors);
      let truncated = target.truncated;
      let collected: ExternalPreviewMessage[] = [];
      for (let hop = 0; hop < 3 && cursor; hop++) {
        seenCursors.add(cursor);
        const page = await externalApi.preview(extId, { before: cursor, limit: 80 });
        if (extPageSeqRef.current !== request || page.item.id !== extId) return false;
        truncated ||= Boolean(page.historyTruncatedByHost);
        const next = page.nextCursor ?? null;
        cursor = page.hasMore && page.messages.length && next && !seenCursors.has(next) ? next : null;
        collected = mergePrependExternalMessages(page.messages, collected);
        if (batchHasVisibleItemsForMode(collected, timelineMode)) break;
      }
      const latest = cache.get(extId);
      if (!latest || extPageSeqRef.current !== request) return false;
      const merged = prependExternalHistory(latest, target.key, {
        messages: collected, nextCursor: cursor, truncated, cursors: seenCursors,
      });
      cache.set(extId, merged);
      setExtPreview(merged);
      setExtHistoryError(null);
      if (!windowKey) setExtLoadedOlderCount((n) => n + Math.max(1, collected.length));
      return collected.length > 0;
    } catch (err) {
      if (extPageSeqRef.current === request) {
        setExtHistoryError(formatUiError(err, '加载更早的历史消息失败'));
      }
      return false;
    } finally {
      if (extPageSeqRef.current === request) {
        extPageBusyRef.current = false;
        setExtLoadingMore(false);
      }
    }
  }, [selection, timelineMode]);

  useEffect(() => {
    extPageSeqRef.current++;
    extPageBusyRef.current = false;
    setExtLoadingMore(false);
    setExtHistoryError(null);
    setExtLoadedOlderCount(0);
    if (selection.kind !== 'external') {
      extReqSeqRef.current++;
      setExtPreview(null);
      setExtLoading(false);
      setExtError(null);
      return;
    }
    setError(null);
    void loadExternalPreview(selection.id);
  }, [selection.kind, selection.kind === 'external' ? selection.id : null, loadExternalPreview]);

  useEffect(() => {
    taskHistoryReqSeqRef.current++;
    taskPageBusyRef.current = false;
    setTaskLoadingMore(false);
    setTaskHistoryError(null);
  }, [selection.kind, selection.kind === 'task' ? selection.id : null]);

  const matchedDetail =
    selection.kind === 'task' && detail?.task.id === selection.id ? detail : null;
  matchedDetailRef.current = matchedDetail;
  const activeTask =
    selection.kind === 'task'
      ? matchedDetail?.task ?? tasks.find((t) => t.id === selection.id) ?? null
      : null;
  activeTaskIdRef.current = activeTask?.id ?? null;
  const renderedQueueRevision = activeTask ? queueSyncByTaskRef.current.get(activeTask.id)?.revision ?? null : null;

  useEffect(() => {
    setStagedResumeError(null);
  }, [activeTask?.stagedSwitch?.targetHarness, activeTask?.stagedSwitch?.targetChannelId]);
  const activeTaskProject = activeTask
    ? projects.find((p) => p.id === activeTask.projectId) ?? null
    : null;

  // Derived active composer mode (must be declared before callbacks referencing it)
  const composerMode: 'task' | 'external' | 'new' =
    selection.kind === 'task' && activeTask
      ? 'task'
      : selection.kind === 'external' && selectedExternal
        ? 'external'
        : 'new';

  const setQueueItemsIfChanged = useCallback((next: ThreadQueueItem[]) => {
    setQueueItems((prev) => (areQueueItemsEqual(prev, next) ? prev : next));
  }, []);

  const storeQueueSyncRecord = useCallback((taskId: string, record: QueueSyncRecord) => {
    const map = queueSyncByTaskRef.current;
    map.delete(taskId);
    map.set(taskId, record);
    if (map.size > 64) {
      const oldestKey = map.keys().next().value;
      if (oldestKey) map.delete(oldestKey);
    }
  }, []);

  const adjustInFlightQueueMutations = useCallback((taskId: string, delta: 1 | -1) => {
    const next = (inFlightQueueMutationsByTaskRef.current.get(taskId) ?? 0) + delta;
    if (next <= 0) {
      inFlightQueueMutationsByTaskRef.current.delete(taskId);
    } else {
      inFlightQueueMutationsByTaskRef.current.set(taskId, next);
    }
  }, []);

  const applyOptimisticQueueItems = useCallback(
    (taskId: string, next: ThreadQueueItem[]) => {
      if (activeTaskIdRef.current !== taskId) return;
      setQueueItemsIfChanged(next);
    },
    [setQueueItemsIfChanged],
  );

  const rollbackOptimisticQueueItems = useCallback(
    (taskId: string, snapshot: ThreadQueueItem[], startRev: number | null) => {
      const curRev = queueSyncByTaskRef.current.get(taskId)?.revision ?? null;
      const supersededByServer = curRev !== null && (startRev === null || curRev > startRev);
      if (supersededByServer) return;
      if (activeTaskIdRef.current !== taskId) return;
      setQueueItemsIfChanged(snapshot);
    },
    [setQueueItemsIfChanged],
  );

  const applyAuthoritativeQueueSnapshot = useCallback(
    (
      taskId: string,
      next: ThreadQueueItem[],
      incomingRevision: number | null,
      opts?: { notifyParent?: boolean },
    ): boolean => {
      const { accepted, record } = reconcileQueueMutationSnapshot(
        queueSyncByTaskRef.current.get(taskId),
        next,
        incomingRevision,
      );
      if (!accepted) return false;
      storeQueueSyncRecord(taskId, record);
      const authoritativeItems = record.items ?? next;
      if (opts?.notifyParent !== false) {
        onSyncTaskQueue?.(taskId, authoritativeItems, record.revision);
      }
      if (activeTaskIdRef.current === taskId) {
        setQueueItemsIfChanged(authoritativeItems);
      }
      return true;
    },
    [onSyncTaskQueue, setQueueItemsIfChanged, storeQueueSyncRecord],
  );

  const clearUndoQueueBatch = useCallback(() => {
    if (undoQueueTimerRef.current !== null) {
      window.clearTimeout(undoQueueTimerRef.current);
      undoQueueTimerRef.current = null;
    }
    setUndoQueueBatch(null);
  }, []);

  const armUndoQueueBatch = useCallback((taskId: string, receipt: QueueRemovalReceipt, startedAt: number) => {
    if (activeTaskIdRef.current !== taskId) return;
    const now = performance.now();
    // The response's clock is authoritative. Charge the round trip conservatively to cover transit.
    const remaining = Math.min(5500, receipt.remainingMs ?? receipt.expiresAt - Date.now()) -
      (now - startedAt);
    if (!Number.isFinite(remaining) || remaining <= 0) return;
    if (undoQueueTimerRef.current !== null) window.clearTimeout(undoQueueTimerRef.current);
    setUndoQueueBatch({ taskId, receipt, deadline: now + remaining });
    undoQueueTimerRef.current = window.setTimeout(() => {
      undoQueueTimerRef.current = null;
      setUndoQueueBatch(null);
    }, remaining);
  }, []);

  useEffect(() => {
    clearUndoQueueBatch();
  }, [activeTask?.id, clearUndoQueueBatch]);

  useEffect(() => {
    return () => {
      if (undoQueueTimerRef.current !== null) {
        window.clearTimeout(undoQueueTimerRef.current);
        undoQueueTimerRef.current = null;
      }
    };
  }, []);

  const hasMatchedDetail = matchedDetail !== null;
  const matchedQueueItems = matchedDetail?.queueItems;
  const matchedQueueRevision = readQueueRevision(matchedDetail);
  const matchedCheckpoints = matchedDetail?.checkpoints;

  // Sync queue tray & checkpoints from task snapshot using monotonic revision guard (never 5s blind drop)
  useEffect(() => {
    if (!activeTask) {
      prevQueueSyncTaskIdRef.current = null;
      setQueueItems([]);
      setCheckpoints([]);
      return;
    }
    const taskId = activeTask.id;
    const taskChanged = prevQueueSyncTaskIdRef.current !== taskId;
    if (taskChanged) {
      prevQueueSyncTaskIdRef.current = taskId;
    }
    if (!hasMatchedDetail) {
      if (taskChanged) {
        const known = queueSyncByTaskRef.current.get(taskId);
        setQueueItemsIfChanged(known?.items ?? []);
        setCheckpoints([]);
      }
      return;
    }
    const detailItems = Array.isArray(matchedQueueItems) ? matchedQueueItems : [];
    const curRec = queueSyncByTaskRef.current.get(taskId);
    const curRev = curRec?.revision ?? null;
    const inFlight = inFlightQueueMutationsByTaskRef.current.get(taskId) ?? 0;

    if (taskChanged) {
      if (matchedQueueRevision !== null && curRev !== null && matchedQueueRevision < curRev) {
        setQueueItemsIfChanged(curRec?.items ?? detailItems);
      } else {
        const nextRev =
          matchedQueueRevision !== null && (curRev === null || matchedQueueRevision > curRev)
            ? matchedQueueRevision
            : curRev;
        storeQueueSyncRecord(taskId, {
          revision: nextRev,
          epoch: (curRec?.epoch ?? 0) + (nextRev !== curRev ? 1 : 0),
          items: detailItems,
        });
        setQueueItemsIfChanged(detailItems);
      }
    } else if (matchedQueueRevision !== null) {
      if (curRev === null || matchedQueueRevision > curRev) {
        storeQueueSyncRecord(taskId, {
          revision: matchedQueueRevision,
          epoch: (curRec?.epoch ?? 0) + 1,
          items: detailItems,
        });
        setQueueItemsIfChanged(detailItems);
      } else if (matchedQueueRevision === curRev && inFlight === 0) {
        storeQueueSyncRecord(taskId, {
          revision: curRev,
          epoch: curRec?.epoch ?? 0,
          items: detailItems,
        });
        setQueueItemsIfChanged(detailItems);
      }
    } else if (inFlight === 0 && curRev === null) {
      storeQueueSyncRecord(taskId, {
        revision: null,
        epoch: curRec?.epoch ?? 0,
        items: detailItems,
      });
      setQueueItemsIfChanged(detailItems);
    }
    setCheckpoints(Array.isArray(matchedCheckpoints) ? matchedCheckpoints : []);
  }, [
    activeTask?.id,
    hasMatchedDetail,
    matchedQueueItems,
    matchedQueueRevision,
    matchedCheckpoints,
    setQueueItemsIfChanged,
    storeQueueSyncRecord,
  ]);

  useEffect(() => {
    if (!ws || !activeTask?.id) return;
    const taskId = activeTask.id;
    return ws.onFrame((frame) => {
      if (frame.type === 'thread.queue.updated') {
        const p = (frame.payload ?? {}) as {
          taskId?: string;
          items?: ThreadQueueItem[];
          revision?: number;
          queueRevision?: number;
        };
        if (p.taskId === taskId && Array.isArray(p.items)) {
          applyAuthoritativeQueueSnapshot(taskId, p.items, readQueueRevision(p), {
            notifyParent: false,
          });
        }
      } else if (frame.type === 'thread.checkpoint.created') {
        const p = (frame.payload ?? {}) as { taskId?: string; checkpoint?: ThreadCheckpointItem };
        if (p.taskId === taskId && p.checkpoint) {
          setCheckpoints((prev) => {
            const idx = prev.findIndex((c) => c.turnSeq === p.checkpoint!.turnSeq);
            if (idx >= 0) {
              const copy = [...prev];
              copy[idx] = p.checkpoint!;
              return copy;
            }
            return [...prev, p.checkpoint!].sort((a, b) => a.turnSeq - b.turnSeq);
          });
        }
      }
    });
  }, [ws, activeTask?.id, applyAuthoritativeQueueSnapshot]);

  const activeTaskPriorHarnesses = useMemo<HarnessKind[]>(() => {
    if (!detail?.sessions) return [];
    return Array.from(new Set(detail.sessions.map((s) => s.harness)));
  }, [detail?.sessions]);

  const [releasingLock, setReleasingLock] = useState(false);
  const [togglingWatchdog, setTogglingWatchdog] = useState(false);

  const codexLockState = useMemo<'none' | 'held_idle' | 'held_running' | 'released'>(() => {
    if (!activeTask || activeTask.harness !== 'codex') return 'none';
    const list = matchedDetail?.sessions ?? [];
    let latest: (typeof list)[number] | null = null;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].role !== 'supervisor') {
        latest = list[i];
        break;
      }
    }
    if (!latest) return 'none';
    if (latest.status === 'released') return 'released';
    if (latest.endedAt) return 'none';
    if (
      latest.status === 'running' ||
      latest.status === 'starting' ||
      activeTask.status === 'running' ||
      activeTask.status === 'waiting_approval'
    ) {
      return 'held_running';
    }
    if (latest.status === 'idle') return 'held_idle';
    return 'none';
  }, [activeTask, matchedDetail?.sessions]);

  const handleReleaseCodexLock = useCallback(async () => {
    if (!activeTask || releasingLock) return;
    setReleasingLock(true);
    setError(null);
    try {
      const res = await tasksApi.releaseLock(activeTask.id);
      await onRefreshDetail();
      showTransientNotice(
        res.released
          ? '已释放本地 Codex 写锁，现在可直接在 Codex Desktop 点击「重试」继续（再次在此发消息将自动重新接管）'
          : '该会话已交还给本地 Codex，无需重复释放',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '释放会话锁失败');
    } finally {
      setReleasingLock(false);
    }
  }, [activeTask, releasingLock, onRefreshDetail, showTransientNotice]);

  const handleToggleTaskWatchdog = useCallback(async () => {
    if (!activeTask || togglingWatchdog) return;
    const nextEnabled = !activeTask.watchdogEnabled;
    setTogglingWatchdog(true);
    setError(null);
    try {
      await tasksApi.setWatchdog(activeTask.id, {
        enabled: nextEnabled,
        reviveNow: nextEnabled,
      });
      await onRefreshDetail();
      onRefreshWorkspace?.();
      showTransientNotice(
        nextEnabled
          ? '已开启云端 24h 防停守护（每 3 分钟巡检，停在 review 将自动续跑直至输出 [WATCHDOG_DONE]）'
          : '已关闭该会话的云端防停守护',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换防停守护失败');
    } finally {
      setTogglingWatchdog(false);
    }
  }, [activeTask, togglingWatchdog, onRefreshDetail, onRefreshWorkspace, showTransientNotice]);

  const handleGoalAction = useCallback(
    async (payload: GoalActionPayload) => {
      if (!activeTask) return;
      setError(null);
      try {
        const res = await tasksApi.updateGoal(activeTask.id, payload);
        await onRefreshDetail();
        onRefreshWorkspace?.();
        if (payload.action === 'pause') {
          showTransientNotice('目标模式已暂停，可随时一键恢复推进');
        } else if (payload.action === 'resume') {
          showTransientNotice('目标模式已恢复，正在继续自治推进');
        } else if (payload.action === 'stop') {
          showTransientNotice('已退出目标模式');
        } else if (payload.action === 'verify_now') {
          const ok = res.verifyResult?.ok && res.verifyResult?.exitCode === 0;
          showTransientNotice(
            ok
              ? '硬验证门禁命令执行通过（exit 0）'
              : `硬验证门禁命令失败（exit ${res.verifyResult?.exitCode ?? 1}），请展开查看输出`,
          );
        } else if (payload.action === 'arm') {
          showTransientNotice('已启动目标模式 2.0（结构化验收清单 + 0 延迟续跑）');
        } else {
          showTransientNotice('已更新目标契约与 .agents/task/goal.json');
        }
      } catch (err) {
        setError(formatUiError(err, '目标模式操作失败'));
        throw err;
      }
    },
    [activeTask, onRefreshDetail, onRefreshWorkspace, showTransientNotice],
  );

  const activeExternalProject = useMemo(() => {
    if (!selectedExternal) return null;
    if (extPreview?.projectId) {
      const hit = projects.find((p) => p.id === extPreview.projectId);
      if (hit) return hit;
    }
    return matchExternalToProject(selectedExternal, projects).project;
  }, [selectedExternal, extPreview?.projectId, projects]);

  const draftProject = draftProjectId
    ? (selectableProjects.find((p) => p.id === draftProjectId) ?? null)
    : null;

  const effectiveContextPermDefault = useMemo(() => {
    const projectDefault =
      composerMode === 'task'
        ? activeTaskProject?.defaultPermissionLevel
        : composerMode === 'external'
          ? activeExternalProject?.defaultPermissionLevel
          : draftProject?.defaultPermissionLevel;
    const externalDetected =
      composerMode === 'external'
        ? (extPreview?.contextMeta?.detectedPermissionLevel ??
          extPreview?.item?.detectedPermissionLevel ??
          selectedExternal?.detectedPermissionLevel)
        : null;
    return resolveEffectivePermissionDefault({
      projectDefault,
      userDefault: user?.preferences?.defaultPermissionLevel,
      externalDetected,
    });
  }, [
    composerMode,
    activeTaskProject?.defaultPermissionLevel,
    activeExternalProject?.defaultPermissionLevel,
    draftProject?.defaultPermissionLevel,
    user?.preferences?.defaultPermissionLevel,
    extPreview?.item?.detectedPermissionLevel,
    selectedExternal?.detectedPermissionLevel,
  ]);

  useEffect(() => {
    if (composerMode !== 'new' || draftPermTouchedRef.current) return;
    setDraftPerm(effectiveContextPermDefault.level);
  }, [composerMode, draftProject?.id, effectiveContextPermDefault.level]);

  useEffect(() => {
    if (composerMode !== 'external' || resumePermTouchedRef.current) return;
    setResumePerm(effectiveContextPermDefault.level);
  }, [composerMode, selectedExternal?.id, effectiveContextPermDefault.level]);

  const handleSaveGlobalDefaultPerm = useCallback(
    async (nextPerm: PermissionLevel) => {
      const res = await authApi.updatePreferences({ defaultPermissionLevel: nextPerm });
      if (user && onUserUpdated) {
        onUserUpdated({
          ...user,
          preferences: {
            ...user.preferences,
            ...(res.preferences ?? {}),
            defaultPermissionLevel: nextPerm,
          },
        });
      }
      if (!draftPermTouchedRef.current && !draftProject?.defaultPermissionLevel) {
        setDraftPerm(nextPerm);
      }
      showTransientNotice(`已将全局默认本地权限设为「${getLocalPermissionLabel(nextPerm)}」`);
    },
    [user, onUserUpdated, draftProject?.defaultPermissionLevel, showTransientNotice],
  );

  const inspectorTarget: InspectorTarget = useMemo(() => {
    if (selection.kind === 'task' && activeTask) {
      return { kind: 'task', task: activeTask, detail: matchedDetail, project: activeTaskProject };
    }
    if (selection.kind === 'external' && selectedExternal) {
      return {
        kind: 'external',
        session: extPreview?.item ?? selectedExternal,
        project: activeExternalProject,
      };
    }
    return { kind: 'project', project: draftProject };
  }, [
    selection.kind,
    matchedDetail,
    activeTask,
    activeTaskProject,
    selectedExternal,
    extPreview?.item,
    activeExternalProject,
    draftProject,
  ]);

  const handleFilesLoaded = useCallback((paths: string[]) => {
    setWorkspaceFiles(paths);
  }, []);

  const resolveLocalImageUrl = useCallback(
    (filePath: string): string | null => {
      if (!filePath.trim()) return null;
      if (selection.kind === 'task' && activeTask) {
        return tasksApi.rawFileUrl(activeTask.id, filePath);
      }
      if (selection.kind === 'external' && selectedExternal) {
        return externalApi.rawFileUrl(selectedExternal.id, filePath);
      }
      if (draftProject) {
        return projectsApi.rawFileUrl(draftProject.id, filePath);
      }
      return null;
    },
    [selection.kind, activeTask?.id, selectedExternal?.id, draftProject?.id],
  );

  const handleOpenFileInInspector = useCallback((filePath: string, line?: number) => {
    setInspectorOpen(true);
    setInspectorTab('files');
    setRequestedPreview(line ? { path: filePath, line } : { path: filePath });
  }, []);

  const handleClearRequestedPreview = useCallback(() => {
    setRequestedPreview(null);
  }, []);

  const handleOpenFileFromChat = useCallback(
    (filePath: string, line?: number) => {
      if (!line && isImageFilePath(filePath)) {
        const rawUrl = resolveLocalImageUrl(filePath);
        if (rawUrl) {
          setLightbox({ src: rawUrl, alt: filePath, filePath, loadError: false });
          return;
        }
      }
      handleOpenFileInInspector(filePath, line);
    },
    [resolveLocalImageUrl, handleOpenFileInInspector],
  );

  const [turnDirectoryOpen, setTurnDirectoryOpen] = useState(false);
  const [supervisorSheetOpen, setSupervisorSheetOpen] = useState(false);
  const [jumpingTurnId, setJumpingTurnId] = useState<string | null>(null);

  const flashTimelineBlockElement = useCallback((blockId: string): boolean => {
    const root = timelineScrollRef.current;
    if (!root) return false;
    const esc = (v: string) =>
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(v) : v;
    const target =
      root.querySelector<HTMLElement>(`[data-block-id="${esc(blockId)}"]`) ??
      root.querySelector<HTMLElement>(`[data-block-id="${esc(`hist-m-${blockId}`)}"]`);
    if (!target) return false;
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    target.classList.add('v3-block-flash');
    window.setTimeout(() => target.classList.remove('v3-block-flash'), 1800);
    return true;
  }, []);

  const handleJumpToBlock = useCallback(
    (blockId: string) => {
      if (flashTimelineBlockElement(blockId)) {
        setTurnDirectoryOpen(false);
        return;
      }
      if (!activeTask || selection.kind !== 'task') return;
      const taskId = activeTask.id;
      const matchedTurn = matchedDetail?.turnIndex?.find(
        (t) => t.id === blockId || `hist-m-${t.id}` === blockId,
      );
      if (blockId.startsWith('hist-m-') || matchedTurn?.source === 'imported') {
        setJumpingTurnId(blockId);
        void (async () => {
          try {
            let cursor = matchedDetail?.eventsPagination?.nextCursor ?? null;
            let hasMore = Boolean(matchedDetail?.eventsPagination?.hasMore);
            for (let hop = 0; hop < 8 && hasMore && cursor; hop++) {
              const page = await tasksApi.history(taskId, {
                before: cursor,
                limit: 120,
                minTurns: 6,
              });
              onPrependTaskHistory?.(taskId, page);
              if (page.kind === 'imported' && page.messages.length > 0) {
                setOlderTaskImportedByTaskId((prev) => ({
                  ...prev,
                  [taskId]: mergePrependExternalMessages(page.messages, prev[taskId] ?? []),
                }));
              }
              hasMore = Boolean(page.hasMore && page.nextCursor && page.nextCursor !== cursor);
              cursor = hasMore ? page.nextCursor : null;
              await new Promise<void>((r) => window.requestAnimationFrame(() => r()));
              if (flashTimelineBlockElement(blockId)) break;
            }
            window.requestAnimationFrame(() => {
              flashTimelineBlockElement(blockId);
            });
            setTurnDirectoryOpen(false);
          } catch (err) {
            showTransientNotice(formatUiError(err, '加载该轮历史消息失败'));
          } finally {
            setJumpingTurnId(null);
          }
        })();
        return;
      }

      const rawEventId = blockId.startsWith('ev:') ? blockId.slice(3) : blockId;
      setJumpingTurnId(blockId);
      void (async () => {
        try {
          const page = await tasksApi.history(taskId, {
            anchor: `ev:${rawEventId}`,
            limit: 80,
            minTurns: 4,
          });
          onPrependTaskHistory?.(taskId, page);
          const resolvedId =
            page.kind === 'events' && page.anchorEventId ? page.anchorEventId : rawEventId;
          window.requestAnimationFrame(() => {
            window.requestAnimationFrame(() => {
              if (!flashTimelineBlockElement(resolvedId)) {
                flashTimelineBlockElement(blockId);
              }
            });
          });
          setTurnDirectoryOpen(false);
        } catch (err) {
          showTransientNotice(formatUiError(err, '按需加载并跳转该轮对话失败'));
        } finally {
          setJumpingTurnId(null);
        }
      })();
    },
    [
      activeTask,
      selection.kind,
      matchedDetail?.turnIndex,
      matchedDetail?.eventsPagination,
      onPrependTaskHistory,
      flashTimelineBlockElement,
      showTransientNotice,
    ],
  );

  const handleZoomImage = useCallback((src: string, alt?: string, filePath?: string) => {
    setLightbox({ src, alt, filePath, loadError: false });
  }, []);

  const handleQuoteText = useCallback(
    (snippet: string, blockId?: string) => {
      const trimmed = snippet.trim();
      if (!trimmed) return;
      const rand = Math.random().toString(36).slice(2, 7);
      const id = blockId ? `quote::${blockId}::${rand}` : `quote-${Date.now()}-${rand}`;
      setChips((prev) =>
        [
          ...prev,
          {
            id,
            kind: 'quote' as const,
            label: trimmed.length > 36 ? `${trimmed.slice(0, 36)}…` : trimmed,
            value: trimmed.slice(0, 3800),
          },
        ].slice(0, 12),
      );
      showTransientNotice('已将选中文本作为引用 Chip 插入输入框');
      composerApiRef.current?.focus();
    },
    [showTransientNotice],
  );

  const handleReplyMessage = useCallback(
    (blockId: string, text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      const rand = Math.random().toString(36).slice(2, 7);
      const preview = trimmed.replace(/\s+/g, ' ').slice(0, 30);
      setChips((prev) =>
        [
          ...prev,
          {
            id: `reply::${blockId}::${rand}`,
            kind: 'reply' as const,
            label: `回复: ${preview}${trimmed.length > 30 ? '…' : ''}`,
            value: trimmed.slice(0, 1600),
          },
        ].slice(0, 12),
      );
      showTransientNotice('已添加消息回复引用（点击 Chip 可跳回原消息）');
      composerApiRef.current?.focus();
    },
    [showTransientNotice],
  );

  const handleRewindAndEdit = useCallback(
    async (
      turnSeq: number,
      restoreFiles: boolean,
      restoreDraft: { text: string; chips?: ComposerChipItem[] },
    ) => {
      if (!activeTask) return;
      setBusy(true);
      setError(null);
      try {
        const res = await tasksApi.rewind(activeTask.id, { turnSeq, restoreFiles });
        setPrompt(restoreDraft.text);
        setChips(Array.isArray(restoreDraft.chips) ? restoreDraft.chips : []);
        showTransientNotice(
          restoreFiles
            ? `已回退至检查点 #${res.turnSeq}（恢复 ${res.restoredFiles} 个文件），原指令已回填输入框`
            : `已仅回退对话至检查点 #${res.turnSeq}，原指令已回填输入框`,
        );
        composerApiRef.current?.focus();
        await onRefreshDetail();
        await onRefreshWorkspace();
      } catch (err) {
        setError(err instanceof Error ? err.message : '回退重编失败');
      } finally {
        setBusy(false);
      }
    },
    [activeTask, onRefreshDetail, onRefreshWorkspace, showTransientNotice],
  );

  const handleForkFromEvent = useCallback(
    async (eventId?: string) => {
      if (!activeTask) return;
      setBusy(true);
      setError(null);
      try {
        const forked = await tasksApi.fork(activeTask.id, eventId ? { fromEventId: eventId } : {});
        showTransientNotice(`已从当前节点分叉出独立 Worktree 会话「${forked.title}」`);
        onTaskCreated(forked);
        await onRefreshWorkspace();
      } catch (err) {
        setError(err instanceof Error ? err.message : '分叉会话失败');
      } finally {
        setBusy(false);
      }
    },
    [activeTask, onTaskCreated, onRefreshWorkspace, showTransientNotice],
  );

  function stripAttachmentsForApi() {
    return attachments.length > 0
      ? attachments.map(({ name, mimeType, dataBase64 }) => ({ name, mimeType, dataBase64 }))
      : undefined;
  }

  async function handleLiveTaskSettingPatch(patch: {
    model?: string;
    effort?: string;
    permissionLevel?: PermissionLevel;
  }) {
    if (!activeTask) return;
    if (patch.permissionLevel && permPatchInFlightRef.current) return;
    const taskId = activeTask.id;
    setError(null);
    if (patch.permissionLevel) {
      permPatchInFlightRef.current = true;
      setOptimisticTaskPerm({ taskId, level: patch.permissionLevel });
    }
    try {
      await tasksApi.updateSettings(taskId, patch);
      if (patch.permissionLevel) {
        showTransientNotice(`本地权限已切换为：${getLocalPermissionLabel(patch.permissionLevel)}`);
      }
      await onRefreshDetail();
      await onRefreshWorkspace();
    } catch (err) {
      if (patch.permissionLevel) {
        setOptimisticTaskPerm((cur) => (cur?.taskId === taskId ? null : cur));
      }
      setError(
        formatUiError(err, patch.permissionLevel ? '更新本地权限失败' : '更新会话配置失败'),
      );
    } finally {
      if (patch.permissionLevel) {
        permPatchInFlightRef.current = false;
      }
    }
  }

  async function handleComposerSubmit(opts: {
    dispatchMode: 'auto' | 'queue' | 'steer';
    steerIntent?: SteerIntent;
    backgroundLaunch?: boolean;
    promptOverride?: string;
    goalOverride?: GoalConfigInput;
    targetHarness?: HarnessKind;
    targetChannelId?: string | null;
    targetModel?: string;
    targetEffort?: string;
  }): Promise<boolean> {
    const submitThreadKey = threadDraftKey;
    const isStillOnSubmitThread = () => prevDraftKeyRef.current === submitThreadKey;
    const currentPrompt = opts.promptOverride ?? prompt;
    const currentDraft = () => {
      if (isStillOnSubmitThread() && attachmentsOwnerKeyRef.current === submitThreadKey) return liveDraftRef.current;
      return {
        ...loadThreadTextAndChips(submitThreadKey),
        attachments: readThreadAttachmentsSnapshot(submitThreadKey),
      };
    };
    let draftCleared = false;
    const clearDraftOnce = () => {
      if (draftCleared) return;
      draftCleared = true;
      clearSubmittedDraft();
    };
    const clearSubmittedDraft = () => {
      const current = currentDraft();
      const clearText = current.prompt === prompt || current.prompt === currentPrompt;
      const clearChips = JSON.stringify(current.chips) === JSON.stringify(chips);
      if (clearText || clearChips) {
        saveThreadTextAndChips(submitThreadKey, clearText ? '' : current.prompt, clearChips ? [] : current.chips);
        if (isStillOnSubmitThread()) {
          if (clearText) setPrompt('');
          if (clearChips) setChips([]);
        }
      }

      if (!current.attachments?.length || !attachments.length) return;
      const submitted = new Map(attachments.map((file) => [file.id, file]));
      const remaining = current.attachments.filter((file) => {
        const sent = submitted.get(file.id);
        return !sent || file.name !== sent.name || file.mimeType !== sent.mimeType ||
          file.dataBase64 !== sent.dataBase64;
      });
      if (remaining.length === current.attachments.length) return;
      saveThreadAttachmentsImmediate(submitThreadKey, remaining);
      if (attachmentsOwnerKeyRef.current === submitThreadKey) setAttachments(remaining);
    };
    const applyPlanForHarness = (
      text: string,
      targetHarness: HarnessKind,
    ): { text: string; collaborationMode?: 'plan' } => {
      if (!planMode) return { text };
      if (targetHarness === 'codex') {
        return { text, collaborationMode: 'plan' };
      }
      return { text: text ? `${PLAN_MODE_PROMPT_PREFIX}${text}` : text };
    };

    if (selection.kind === 'task' && !activeTask) {
      setError('当前会话详情正在加载中，请稍候再试。');
      return false;
    }
    if (selection.kind === 'external' && !selectedExternal) {
      setError('正在同步宿主机历史会话，请稍候再试。');
      return false;
    }
    if (attachmentsOwnerKeyRef.current !== submitThreadKey) {
      showTransientNotice('正在恢复本会话草稿附件，请稍候再试…');
      return false;
    }

    if (composerMode === 'task' && activeTask) {
      if (!currentPrompt.trim() && attachments.length === 0 && chips.length === 0) {
        showTransientNotice('请先输入消息、添加 @ 引用或粘贴附件后再发送');
        return false;
      }
      setError(null);
      const savedChips = [...chips];
      const basePrompt =
        currentPrompt.trim() || (chips.length > 0 ? '请结合以上引用上下文处理' : '请查看附件图片/文件');
      const effectiveTargetHarness = (opts.targetHarness ?? activeTask.harness) as HarnessKind;
      const { text: finalSendText, collaborationMode } = applyPlanForHarness(
        basePrompt,
        effectiveTargetHarness,
      );
      const apiAtts = stripAttachmentsForApi();
      const sameTargetChannel =
        opts.targetChannelId === undefined ||
        (opts.targetChannelId ?? null) === (activeTask.channelId ?? null);
      const isCrossExecutorSubmit = Boolean(
        (opts.targetHarness && opts.targetHarness !== activeTask.harness) || !sameTargetChannel,
      );
      const useOptimisticQueue = opts.dispatchMode === 'queue' && !isCrossExecutorSubmit;
      if (!useOptimisticQueue) {
        setBusy(true);
      }
      if (isCrossExecutorSubmit) {
        setSubmitBusyLabel('正在发送…');
      } else if (opts.dispatchMode === 'steer') {
        setSubmitBusyLabel('正在下发 Steer 纠偏指令…');
      }
      if (isCrossExecutorSubmit && opts.targetHarness) {
        let pf: SwitchPreflightResponse | null = null;
        try {
          pf = await tasksApi.switchPreflight(activeTask.id, {
            targetHarness: opts.targetHarness,
            targetChannelId: opts.targetChannelId ?? null,
            targetModel: opts.targetModel || undefined,
          });
        } catch (pfErr) {
          const isUnsupported =
            pfErr && typeof pfErr === 'object' && 'status' in pfErr && (pfErr as { status: number }).status === 404;
          if (!isUnsupported) {
            setError(formatUiError(pfErr, '切换模型失败'));
            setSubmitBusyLabel(null);
            setBusy(false);
            return false;
          }
        }
        if (pf?.status === 'blocked') {
          setError(pf.blockReason || '当前无法切换至该目标引擎');
          setSubmitBusyLabel(null);
          setBusy(false);
          return false;
        }
      }
      const submitTaskId = activeTask.id;
      const submitSentAt = Date.now();
      const baselineUsers =
        matchedDetailRef.current?.task.id === submitTaskId
          ? collectBaselineUserEvents(matchedDetailRef.current.events)
          : { ids: new Set<string>(), lastId: null };
      const baselineQueueIds = new Set(
        queueItemsRef.current
          .filter((it) => !it.id.startsWith('opt_q_'))
          .map((it) => it.id),
      );
      const submitAttachmentNames = attachments.map((file) => file.name);
      const submitPromptCandidates = buildPromptCandidates([
        currentPrompt,
        basePrompt,
        finalSendText,
      ]);
      const pendingSendRecord = {
        threadKey: submitThreadKey,
        taskId: submitTaskId,
        sentAt: submitSentAt,
        promptCandidates: submitPromptCandidates,
        attachmentNames: submitAttachmentNames,
        attachmentCount: attachments.length,
        dispatchMode: opts.dispatchMode,
        baselineUserEventIds: baselineUsers.ids,
        baselineQueueIds,
        clearDraftOnce,
        confirmed: false,
      };
      pendingTaskSendRef.current.set(submitTaskId, pendingSendRecord);
      writeSendMarker(submitThreadKey, {
        sentAt: submitSentAt,
        promptCandidates: submitPromptCandidates,
        attachmentNames: submitAttachmentNames,
        attachmentCount: attachments.length,
        dispatchMode: opts.dispatchMode,
        baselineLastUserEventId: baselineUsers.lastId,
      });

      const useOptimistic =
        opts.dispatchMode !== 'queue' &&
        (!opts.targetHarness || opts.targetHarness === activeTask.harness) &&
        sameTargetChannel;
      const optimisticId = `opt-${Date.now()}`;
      const optimisticQueueId = useOptimisticQueue
        ? `opt_q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
        : null;
      if (useOptimisticQueue && optimisticQueueId) {
        const prevSnapshot = queueItemsRef.current;
        const nextPos = prevSnapshot.reduce((m, it) => Math.max(m, it.position), 0) + 1;
        const optimisticQueueItem: ThreadQueueItem = {
          id: optimisticQueueId,
          taskId: submitTaskId,
          position: nextPos,
          prompt: finalSendText,
          status: prevSnapshot.some((it) => !isSystemQueueItem(it) && it.status === 'paused')
            ? 'paused'
            : 'queued',
          chips: savedChips.length > 0 ? savedChips : undefined,
          attachmentCount: apiAtts?.length ?? 0,
          createdAt: new Date().toISOString(),
        };
        adjustInFlightQueueMutations(submitTaskId, 1);
        applyOptimisticQueueItems(submitTaskId, [...prevSnapshot, optimisticQueueItem]);
      } else if (useOptimistic) {
        setOptimisticTurn({
          taskId: submitTaskId,
          id: optimisticId,
          text: finalSendText,
          chips: savedChips.length > 0 ? savedChips : undefined,
          timestamp: new Date().toISOString(),
        });
      }
      try {
        const acceptChip = savedChips.find(
          (c) => c.kind === 'thread' && c.snippet === 'handoff:accept',
        );
        const handoffContract = acceptChip
          ? {
              reviewerTaskId:
                !acceptChip.value || acceptChip.value === 'auto' ? null : acceptChip.value,
              triggerMode: 'on_turn_settle' as const,
            }
          : undefined;

        const effectiveGoalForSend =
          opts.goalOverride ??
          (draftGoalState.enabled ? buildGoalConfigFromDraft(draftGoalState, finalSendText) : undefined);

        const res = await tasksApi.sendMessage(
          submitTaskId,
          finalSendText,
          apiAtts,
          {
            chips: savedChips.length > 0 ? savedChips : undefined,
            dispatchMode: opts.dispatchMode,
            steerIntent: opts.steerIntent,
            targetHarness: opts.targetHarness,
            ...(opts.targetChannelId !== undefined ? { targetChannelId: opts.targetChannelId } : {}),
            targetModel: opts.targetModel,
            targetEffort: opts.targetEffort,
            collaborationMode,
            ...(handoffContract ? { handoffContract } : {}),
            ...(effectiveGoalForSend ? { goal: effectiveGoalForSend } : {}),
          },
        );
        if (effectiveGoalForSend) {
          saveThreadDraftGoalState(submitThreadKey, DEFAULT_DRAFT_GOAL_STATE);
          if (isStillOnSubmitThread()) setDraftGoalState(DEFAULT_DRAFT_GOAL_STATE);
          showTransientNotice('🎯 目标模式已启动：未达验收标准将 0 延迟自动续跑');
        }
        if (handoffContract) {
          showTransientNotice(
            '已登记完工验收契约：本轮完成后自动移交独立验收，通过即提交合并推送部署（最多 5 轮自动返工）',
          );
        }
        if (Array.isArray(res.items)) {
          applyAuthoritativeQueueSnapshot(submitTaskId, res.items, readQueueRevision(res), {
            notifyParent: true,
          });
        } else if (useOptimisticQueue && optimisticQueueId) {
          applyOptimisticQueueItems(
            submitTaskId,
            queueItemsRef.current.filter((it) => it.id !== optimisticQueueId),
          );
        }
        if (!res.switched && (opts.dispatchMode === 'steer' || res.steered)) {
          showTransientNotice(
            res.recordingIncomplete
              ? '宿主机已接收，时间线记录暂未完成'
              : res.mode === 'native' ? '已无损插队' : '已中断当前回合并发送',
          );
        }
        const sentReviewIds = savedChips
          .filter((c) => c.kind === 'review_comment' && c.id.startsWith('review::'))
          .map((c) => c.id.slice('review::'.length))
          .filter(Boolean);
        if (sentReviewIds.length > 0) {
          const resolveResults = await Promise.allSettled(
            sentReviewIds.map((cid) => tasksApi.resolveComment(submitTaskId, cid, true)),
          );
          const failedCount = resolveResults.filter((r) => r.status === 'rejected').length;
          if (failedCount > 0) {
            showTransientNotice(
              `指令已发送，但 ${failedCount}/${sentReviewIds.length} 条批注自动标记已解决失败，请在 Diff 面板手动确认`,
            );
          }
        }
        pendingSendRecord.confirmed = true;
        if (pendingTaskSendRef.current.get(submitTaskId) === pendingSendRecord) {
          pendingTaskSendRef.current.delete(submitTaskId);
        }
        clearSendMarker(submitThreadKey);
        clearDraftOnce();
        if (res.queued && isStillOnSubmitThread()) {
          showTransientNotice(activeHost?.online === false ? '已排队，等待宿主机上线' : '已加入排队');
        }
        const wasQueuedOnly =
          opts.dispatchMode === 'queue' || Boolean(res.queued);
        if (!useOptimisticQueue) {
          setSubmitBusyLabel(null);
          setBusy(false);
        }
        if (!wasQueuedOnly) {
          void (async () => {
            try {
              await onRefreshDetail();
              if (res.switched) {
                await onRefreshWorkspace();
              }
            } catch {
              showTransientNotice('指令已成功送达，但最新状态刷新失败，请稍后手动刷新');
            } finally {
              setOptimisticTurn((cur) => (cur?.id === optimisticId ? null : cur));
            }
          })();
        } else {
          setOptimisticTurn((cur) => (cur?.id === optimisticId ? null : cur));
        }
        return true;
      } catch (err) {
        if (useOptimisticQueue && optimisticQueueId) {
          applyOptimisticQueueItems(
            submitTaskId,
            queueItemsRef.current.filter((it) => it.id !== optimisticQueueId),
          );
        } else if (useOptimistic) {
          setOptimisticTurn((cur) => (cur?.id === optimisticId ? null : cur));
        }
        const alreadyPersisted =
          pendingSendRecord.confirmed ||
          (matchedDetailRef.current?.task.id === submitTaskId &&
            matchesPersistedUserEvent(matchedDetailRef.current.events, pendingSendRecord)) ||
          matchesPersistedQueueItem(queueItemsRef.current, pendingSendRecord);
        if (alreadyPersisted) {
          pendingSendRecord.confirmed = true;
          clearDraftOnce();
          clearSendMarker(submitThreadKey);
          if (pendingTaskSendRef.current.get(submitTaskId) === pendingSendRecord) {
            pendingTaskSendRef.current.delete(submitTaskId);
          }
          setConfirmedSendSignal((prev) => ({ threadKey: submitThreadKey, seq: (prev?.seq ?? 0) + 1 }));
          if (err instanceof ApiError && [0, 408, 502, 503, 504].includes(err.status)) {
            void onRefreshDetail().catch(() => {});
            return true;
          }
          if (isStillOnSubmitThread()) setError(formatUiError(err, '发送指令失败'));
          return false;
        }
        if (err instanceof ApiError && ([0, 408, 429, 502, 503, 504].includes(err.status))) {
          if (err.status === 429 && pendingTaskSendRef.current.get(submitTaskId) === pendingSendRecord) {
            pendingTaskSendRef.current.delete(submitTaskId);
            clearSendMarker(submitThreadKey);
          }
          throw err;
        }
        if (pendingTaskSendRef.current.get(submitTaskId) === pendingSendRecord) {
          pendingTaskSendRef.current.delete(submitTaskId);
        }
        clearSendMarker(submitThreadKey);
        if (isStillOnSubmitThread()) setError(formatUiError(err, '发送指令失败'));
        return false;
      } finally {
        if (useOptimisticQueue) {
          adjustInFlightQueueMutations(submitTaskId, -1);
        } else {
          setSubmitBusyLabel(null);
          setBusy(false);
        }
      }
    }

    if (composerMode === 'external' && selectedExternal) {
      if (!currentPrompt.trim() && attachments.length === 0 && chips.length === 0) {
        showTransientNotice('请先输入消息、添加 @ 引用或粘贴附件后再发送');
        return false;
      }
      setBusy(true);
      setSubmitBusyLabel('正在唤醒本地会话并下发指令…');
      setError(null);
      try {
        const effTargetHarnessInput = opts.targetHarness ?? stagedExternalSwitch?.targetHarness;
        const effTargetChannelInput =
          opts.targetChannelId !== undefined
            ? opts.targetChannelId
            : (stagedExternalSwitch?.targetChannelId ?? undefined);
        const effTargetModelInput = opts.targetModel ?? stagedExternalSwitch?.targetModel;
        const effTargetEffortInput = opts.targetEffort ?? stagedExternalSwitch?.targetEffort;
        const isCrossHarness = Boolean(
          (effTargetHarnessInput && effTargetHarnessInput !== selectedExternal.harness) ||
            effTargetChannelInput,
        );
        const effectiveTargetHarness = isCrossHarness
          ? ((effTargetHarnessInput ?? selectedExternal.harness) as HarnessKind)
          : selectedExternal.harness;
        const { text: finalPrompt, collaborationMode } = applyPlanForHarness(
          formatPromptWithChips(currentPrompt.trim(), chips, effectiveTargetHarness),
          effectiveTargetHarness,
        );
        const resolvedResumeCatalog = effTargetChannelInput
          ? resolveChannelModels(
              modelChannels.find((c) => c.id === effTargetChannelInput),
              effTargetModelInput,
            )
          : resolveHarnessModels(
              modelCatalogs,
              selectedExternal.hostId,
              effectiveTargetHarness,
              isCrossHarness ? effTargetModelInput : resumeModel,
            );
        const shouldSendExplicitModel =
          isCrossHarness ||
          resumeModelTouchedRef.current ||
          Boolean(extPreview?.contextMeta?.detectedModel || selectedExternal.detectedModel) ||
          resolvedResumeCatalog.source === 'live_rpc';
        const shouldSendExplicitEffort =
          isCrossHarness ||
          resumeEffortTouchedRef.current ||
          Boolean(extPreview?.contextMeta?.detectedEffort || selectedExternal.detectedEffort);
        const chosenModel = isCrossHarness
          ? (effTargetModelInput || resolvedResumeCatalog.defaultModel || undefined)
          : (shouldSendExplicitModel ? resumeModel : undefined);
        const chosenEffort = isCrossHarness
          ? (effTargetEffortInput || resolvedResumeCatalog.defaultEffort || undefined)
          : (shouldSendExplicitEffort ? resumeEffort : undefined);
        const confirmed = await onTakeoverExternal(extPreview?.item ?? selectedExternal, {
          initialPrompt: finalPrompt || undefined,
          ...(isCrossHarness ? { targetHarness: effectiveTargetHarness } : {}),
          ...(effTargetChannelInput !== undefined ? { targetChannelId: effTargetChannelInput } : {}),
          model: chosenModel,
          effort: chosenEffort,
          permissionLevel: resumePerm,
          collaborationMode,
          ...(stagedExternalSwitch
            ? {
                bridgeMcpNames: stagedExternalSwitch.bridgeMcpNames,
                bridgeSkillSlugs: stagedExternalSwitch.bridgeSkillSlugs,
              }
            : {}),
          attachments: stripAttachmentsForApi(),
        }, clearSubmittedDraft);
        if (confirmed === false) return false;
        setStagedExternalSwitch(null);
        if (confirmed === undefined) clearSubmittedDraft();
        return true;
      } catch (err) {
        setError(err instanceof Error ? err.message : '原生续聊启动失败');
        return false;
      } finally {
        setSubmitBusyLabel(null);
        setBusy(false);
      }
    }

    const pid = draftProject?.id ?? null;
    const isFreeChat = !pid;
    if (isFreeChat && !activeHost) {
      setError('暂无已配对的宿主机，请先在设置中配对一台在线主机。');
      return false;
    }
    const baseTitle = (
      currentPrompt.trim().split(/\r?\n/)[0]?.trim() ||
      attachments[0]?.name ||
      (isFreeChat ? '自由对话' : '新会话')
    ).slice(0, 56);
    const hasParallel = parallelChoices.length > 1;
    const sampleText = formatPromptWithChips(currentPrompt.trim(), chips, draftHarness);
    if (!sampleText && attachments.length === 0) {
      setError('请先输入指令或粘贴截图。');
      return false;
    }
    setBusy(true);
    setSubmitBusyLabel(
      hasParallel
        ? `正在并行创建 ${parallelChoices.length} 个独立会话…`
        : !isFreeChat && draftMode === 'worktree'
          ? '正在准备 Worktree 并启动会话…'
          : '正在启动新会话…',
    );
    setError(null);
    try {
      const apiAtts = stripAttachmentsForApi();
      if (hasParallel) {
        const createdList: TaskItem[] = [];
        let attachmentWarnCount = 0;
        for (const choice of parallelChoices) {
          const { text: perHarnessText, collaborationMode } = applyPlanForHarness(
            formatPromptWithChips(currentPrompt.trim(), chips, choice.harness) || '请查看附件图片/文件',
            choice.harness,
          );
          const parallelGoal =
            opts.goalOverride ??
            (draftGoalState.enabled ? buildGoalConfigFromDraft(draftGoalState, perHarnessText) : undefined);
          const created = await tasksApi.create({
            ...(pid ? { projectId: pid } : { hostId: activeHost!.id, chatOnly: true }),
            title: `${baseTitle.slice(0, 42)} · ${choice.model}`.slice(0, 64),
            description: perHarnessText,
            mode: isFreeChat ? 'main_dir' : 'worktree',
            ...(!isFreeChat && draftBaseBranch ? { baseBranch: draftBaseBranch } : {}),
            harness: choice.harness,
            ...(choice.channelId ? { channelId: choice.channelId } : {}),
            model: choice.model,
            effort: choice.effort,
            permissionLevel: draftPerm,
            ...(parallelGoal ? { goal: parallelGoal } : {}),
            collaborationMode,
          });
          if (apiAtts && apiAtts.length > 0) {
            try {
              await tasksApi.sendMessage(created.id, perHarnessText, apiAtts, { collaborationMode });
            } catch {
              attachmentWarnCount += 1;
            }
          }
          createdList.push(created);
        }
        clearSubmittedDraft();
        if (isStillOnSubmitThread()) setParallelChoices([]);
        if (attachmentWarnCount > 0) {
          setError(`会话已创建，但有 ${attachmentWarnCount} 个会话的附件发送失败，请在对应会话中重新粘贴发送。`);
        }
        if (opts.backgroundLaunch && onTaskCreatedInBackground) {
          onTaskCreatedInBackground(createdList);
          window.setTimeout(() => composerApiRef.current?.focus(), 0);
        } else {
          if (createdList[0]) {
            onTaskCreated(createdList[0]);
          }
          showTransientNotice(
            isFreeChat
              ? `已并行开启 ${createdList.length} 个自由对话会话`
              : `已并行创建 ${createdList.length} 个独立 Worktree 会话`,
          );
          await onRefreshWorkspace();
        }
        return true;
      }

      const { text, collaborationMode } = applyPlanForHarness(sampleText, draftHarness);
      const acceptChip = chips.find(
        (c) => c.kind === 'thread' && c.snippet === 'handoff:accept',
      );
      const handoffContract = acceptChip
        ? {
            reviewerTaskId:
              !acceptChip.value || acceptChip.value === 'auto' ? null : acceptChip.value,
            triggerMode: 'on_turn_settle' as const,
          }
        : undefined;
      const hasFollowupAtts = Boolean(apiAtts && apiAtts.length > 0);
      const firstMessageText = text || '请查看附件图片/文件';
      const effectiveGoalForCreate =
        opts.goalOverride ??
        (draftGoalState.enabled ? buildGoalConfigFromDraft(draftGoalState, firstMessageText) : undefined);
      const created = await tasksApi.create({
        ...(pid ? { projectId: pid } : { hostId: activeHost!.id, chatOnly: true }),
        title: baseTitle,
        description: firstMessageText,
        mode: isFreeChat ? 'main_dir' : draftMode,
        ...(!isFreeChat && draftMode === 'worktree' && draftBaseBranch ? { baseBranch: draftBaseBranch } : {}),
        harness: draftHarness,
        ...(draftChannelId ? { channelId: draftChannelId } : {}),
        model: draftModel,
        effort: draftEffort,
        permissionLevel: draftPerm,
        ...(effectiveGoalForCreate ? { goal: effectiveGoalForCreate } : {}),
        collaborationMode,
        ...(handoffContract ? { handoffContract } : {}),
        ...(!hasFollowupAtts ? { asyncStart: true } : {}),
      });
      if (draftGoalState.enabled || draftGoalState.objective.trim() || draftGoalState.verifyCommand.trim()) {
        saveThreadDraftGoalState(submitThreadKey, DEFAULT_DRAFT_GOAL_STATE);
        if (isStillOnSubmitThread()) {
          setDraftGoalState(DEFAULT_DRAFT_GOAL_STATE);
        }
      }
      if (hasFollowupAtts) {
        try {
          await tasksApi.sendMessage(created.id, text || '请查看附件图片/文件', apiAtts, {
            collaborationMode,
          });
        } catch (attErr) {
          setError(
            `会话已创建，但附件发送失败：${attErr instanceof Error ? attErr.message : '未知错误'}`,
          );
        }
      }
      clearSubmittedDraft();
      if (opts.backgroundLaunch && onTaskCreatedInBackground) {
        onTaskCreatedInBackground([created]);
        window.setTimeout(() => composerApiRef.current?.focus(), 0);
      } else {
        onTaskCreated(created);
        void onRefreshWorkspace();
      }
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建任务失败');
      return false;
    } finally {
      setSubmitBusyLabel(null);
      setBusy(false);
    }
  }

  function shouldAutoContinueTaskOnModelSwitch(): boolean {
    if (!activeTask || !activeTask.worktreePath) return false;
    const sessList = matchedDetail?.sessions ?? [];
    let latestPrimary: (typeof sessList)[number] | null = null;
    for (let i = sessList.length - 1; i >= 0; i--) {
      const role = sessList[i]?.role;
      if (role !== 'supervisor' && role !== 'cross_reviewer' && role !== 'learning_distiller') {
        latestPrimary = sessList[i] ?? null;
        break;
      }
    }
    const activelyRunning =
      activeTask.status === 'running' ||
      activeTask.status === 'waiting_approval' ||
      activeTask.status === 'queued' ||
      latestPrimary?.status === 'running' ||
      latestPrimary?.status === 'starting' ||
      latestPrimary?.status === 'waiting_approval';
    if (activelyRunning) return true;

    const hasUnsentDraft = Boolean(
      prompt.trim() || attachments.length > 0 || chips.length > 0,
    );
    if (hasUnsentDraft) return false;

    if (
      activeTask.status === 'failed' ||
      latestPrimary?.status === 'failed' ||
      latestPrimary?.status === 'interrupted' ||
      activeTask.stagedSwitch?.wasPausedFromRunning ||
      activeTask.goal?.status === 'active' ||
      activeTask.goal?.status === 'verifying'
    ) {
      return true;
    }

    for (let i = taskTimelineBlocks.length - 1; i >= 0; i--) {
      const b = taskTimelineBlocks[i];
      if (!b || b.type === 'divider') continue;
      if (b.type === 'error') return true;
      if (b.type === 'message') return b.role === 'user';
      break;
    }
    return false;
  }

  async function commitCrossHarnessAction(params: {
    mode: 'task' | 'external';
    intent: 'stage' | 'resume_interrupted';
    targetHarness: HarnessKind;
    targetModel: string;
    targetEffort: string;
    targetChannelId?: string | null;
    bridgeMcpNames: string[];
    bridgeSkillSlugs: string[];
    interruptConflictingTasks?: boolean;
    forceFreshSession?: boolean;
  }) {
    if (params.mode === 'external' && selectedExternal) {
      if (params.intent === 'stage') {
        setStagedExternalSwitch({
          targetHarness: params.targetHarness,
          targetChannelId: params.targetChannelId ?? null,
          targetModel: params.targetModel,
          targetEffort: params.targetEffort,
          bridgeMcpNames: params.bridgeMcpNames,
          bridgeSkillSlugs: params.bridgeSkillSlugs,
        });
        return;
      }
      setBusy(true);
      setStagedResuming(true);
      setStagedResumeError(null);
      setSubmitBusyLabel('正在切换模型并继续…');
      setError(null);
      try {
        const confirmed = await onTakeoverExternal(extPreview?.item ?? selectedExternal, {
          targetHarness: params.targetHarness,
          ...(params.targetChannelId !== undefined ? { targetChannelId: params.targetChannelId } : {}),
          model: params.targetModel || undefined,
          effort: params.targetEffort || undefined,
          permissionLevel: resumePerm,
          collaborationMode: planMode ? 'plan' : 'default',
          resumeInterrupted: true,
          bridgeMcpNames: params.bridgeMcpNames,
          bridgeSkillSlugs: params.bridgeSkillSlugs,
        });
        if (confirmed === false) return;
        setStagedExternalSwitch(null);
      } catch (err) {
        const msg = err instanceof Error ? err.message : '切换模型失败';
        setError(msg);
        setStagedResumeError(msg);
      } finally {
        setSubmitBusyLabel(null);
        setStagedResuming(false);
        setBusy(false);
      }
      return;
    }

    if (!activeTask) return;
    const isResume = params.intent === 'resume_interrupted';
    setBusy(true);
    if (isResume) {
      setStagedResuming(true);
      setStagedResumeError(null);
      setSubmitBusyLabel('正在切换模型并继续…');
    }
    setError(null);
    try {
      await tasksApi.switchExecutor(activeTask.id, {
        targetHarness: params.targetHarness,
        ...(params.targetChannelId !== undefined ? { targetChannelId: params.targetChannelId } : {}),
        targetModel: params.targetModel || undefined,
        targetEffort: params.targetEffort || undefined,
        executionMode: params.intent,
        collaborationMode: planMode ? 'plan' : 'default',
        bridgeMcpNames: params.bridgeMcpNames,
        bridgeSkillSlugs: params.bridgeSkillSlugs,
        ...(params.interruptConflictingTasks ? { interruptConflictingTasks: true } : {}),
        ...(params.forceFreshSession !== undefined ? { forceFreshSession: params.forceFreshSession } : {}),
        reason:
          params.intent === 'stage'
            ? '会话内切换模型'
            : '会话内无感切换模型并继续执行',
      });
      setStagedResumeError(null);
      await onRefreshDetail();
      await onRefreshWorkspace();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '切换模型失败';
      setError(msg);
      if (isResume) {
        setStagedResumeError(msg);
      }
      await onRefreshDetail().catch(() => {});
      await onRefreshWorkspace().catch(() => {});
    } finally {
      if (isResume) {
        setSubmitBusyLabel(null);
        setStagedResuming(false);
      }
      setBusy(false);
    }
  }

  async function runPreflightAndSwitch(params: {
    mode: 'task' | 'external';
    intent: 'stage' | 'resume_interrupted';
    targetHarness: HarnessKind;
    targetModel: string;
    targetEffort: string;
    targetChannelId?: string | null;
    forceFreshSession?: boolean;
  }) {
    setBusy(true);
    setError(null);
    try {
      let preflight: SwitchPreflightResponse | null = null;
      if (params.mode === 'task' && activeTask) {
        preflight = await tasksApi
          .switchPreflight(activeTask.id, {
            targetHarness: params.targetHarness,
            targetChannelId: params.targetChannelId ?? null,
            targetModel: params.targetModel || undefined,
          })
          .catch(() => null);
      } else if (params.mode === 'external' && selectedExternal) {
        preflight = await externalApi
          .switchPreflight(selectedExternal.id, {
            targetHarness: params.targetHarness,
            targetChannelId: params.targetChannelId ?? null,
            targetModel: params.targetModel || undefined,
          })
          .catch(() => null);
      }

      if (preflight?.status === 'blocked') {
        setError(preflight.blockReason || '当前无法切换至该模型');
        return;
      }
      const hasDirectoryConflict = Boolean(
        preflight?.warnings.some((w) => w.kind === 'directory_occupied'),
      );
      if (preflight && hasDirectoryConflict) {
        setPreflightPrompt({
          preflight,
          intent: params.intent,
          mode: params.mode,
          targetHarness: params.targetHarness,
          targetModel: params.targetModel,
          targetEffort: params.targetEffort,
          targetChannelId: params.targetChannelId,
        });
        return;
      }

      await commitCrossHarnessAction({
        ...params,
        bridgeMcpNames: preflight?.autoBridgeMcps ?? [],
        bridgeSkillSlugs: preflight?.autoBridgeSkills ?? [],
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换模型失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleImmediateSwitchHarness(
    targetHarness: HarnessKind,
    targetModel: string,
    targetEffort: string,
    targetChannelId?: string | null,
  ) {
    if (composerMode === 'external' && selectedExternal) {
      if (targetHarness === selectedExternal.harness && !targetChannelId) {
        setStagedExternalSwitch(null);
        if (targetModel) {
          resumeModelTouchedRef.current = true;
          setResumeModel(targetModel);
        }
        if (targetEffort) {
          resumeEffortTouchedRef.current = true;
          setResumeEffort(targetEffort);
        }
        return;
      }
      await runPreflightAndSwitch({
        mode: 'external',
        intent: 'stage',
        targetHarness,
        targetModel,
        targetEffort,
        targetChannelId,
      });
      return;
    }
    if (!activeTask) return;
    if (!activeTask.worktreePath) {
      await tasksApi.updateSettings(activeTask.id, {
        harness: targetHarness,
        channelId: targetChannelId ?? null,
        ...(targetModel ? { model: targetModel } : {}),
        ...(targetEffort ? { effort: targetEffort } : {}),
      });
      await onRefreshDetail();
      await onRefreshWorkspace();
      return;
    }
    const autoContinue = shouldAutoContinueTaskOnModelSwitch();
    const staged = activeTask.stagedSwitch;
    if (
      !autoContinue &&
      staged &&
      targetHarness === (staged.fromHarness as HarnessKind) &&
      (targetChannelId ?? null) === (staged.fromChannelId ?? null)
    ) {
      setBusy(true);
      setError(null);
      try {
        await tasksApi.switchExecutor(activeTask.id, {
          targetHarness,
          targetChannelId: targetChannelId ?? null,
          targetModel: targetModel || staged.fromModel || undefined,
          targetEffort: targetEffort || staged.fromEffort || undefined,
          executionMode: 'stage',
          reason: '恢复原模型设置',
        });
        await onRefreshDetail();
        await onRefreshWorkspace();
      } catch (err) {
        setError(err instanceof Error ? err.message : '切换模型失败');
      } finally {
        setBusy(false);
      }
      return;
    }
    const sameAsActiveOrigin =
      targetHarness === activeTask.harness &&
      (targetChannelId ?? null) === (activeTask.channelId ?? null) &&
      !staged;
    await runPreflightAndSwitch({
      mode: 'task',
      intent: autoContinue ? 'resume_interrupted' : 'stage',
      targetHarness,
      targetModel,
      targetEffort,
      targetChannelId,
      ...(sameAsActiveOrigin ? { forceFreshSession: false } : {}),
    });
  }

  async function handleImmediateResumeHarness(
    targetHarness: HarnessKind,
    targetModel: string,
    targetEffort: string,
    targetChannelId?: string | null,
  ) {
    if (composerMode === 'external' && selectedExternal) {
      await runPreflightAndSwitch({
        mode: 'external',
        intent: 'resume_interrupted',
        targetHarness,
        targetModel,
        targetEffort,
        targetChannelId,
      });
      return;
    }
    if (!activeTask) return;
    await runPreflightAndSwitch({
      mode: 'task',
      intent: 'resume_interrupted',
      targetHarness,
      targetModel,
      targetEffort,
      targetChannelId,
    });
  }

  function clearDraftMatchingSendMarker(targetThreadKey: string, marker: SendMarkerPayload) {
    const isCurrentThread = prevDraftKeyRef.current === targetThreadKey;
    const current =
      isCurrentThread && attachmentsOwnerKeyRef.current === targetThreadKey
        ? liveDraftRef.current
        : {
            ...loadThreadTextAndChips(targetThreadKey),
            attachments: readThreadAttachmentsSnapshot(targetThreadKey),
          };
    const trimmedPrompt = current.prompt.trim();
    const shouldClearText =
      trimmedPrompt.length > 0 &&
      (marker.promptCandidates.includes(trimmedPrompt) ||
        marker.promptCandidates.some((c) => c.length > 0 && c === trimmedPrompt));
    if (shouldClearText) {
      saveThreadTextAndChips(targetThreadKey, '', []);
      if (isCurrentThread) {
        setPrompt('');
        setChips([]);
      }
    }
    if (marker.attachmentCount > 0 && current.attachments?.length) {
      const remainingNames = new Set(marker.attachmentNames);
      const remaining =
        remainingNames.size > 0
          ? current.attachments.filter((file) => !remainingNames.has(file.name))
          : [];
      if (remaining.length !== current.attachments.length) {
        saveThreadAttachmentsImmediate(targetThreadKey, remaining);
        if (attachmentsOwnerKeyRef.current === targetThreadKey) {
          setAttachments(remaining);
        }
      }
    }
  }

  // Real-time auto-confirmation: the instant Cloud persists & broadcasts the user message
  // (or real queue item), clear the submitted draft and suppress any "checking send status" banner
  // even while a slow session.start/session.send RPC is still in-flight.
  useEffect(() => {
    if (!activeTask) return;
    const taskId = activeTask.id;
    const tKey = `task:${taskId}`;
    const events = matchedDetail?.task.id === taskId ? matchedDetail.events : undefined;
    const pending = pendingTaskSendRef.current.get(taskId);
    if (pending && !pending.confirmed) {
      const matched =
        matchesPersistedUserEvent(events, pending) ||
        matchesPersistedQueueItem(queueItems, pending);
      if (matched) {
        pending.confirmed = true;
        pending.clearDraftOnce();
        clearSendMarker(tKey);
        if (!isSendInFlightInTab(tKey) && pendingTaskSendRef.current.get(taskId) === pending) {
          pendingTaskSendRef.current.delete(taskId);
        }
        setConfirmedSendSignal((prev) => ({ threadKey: tKey, seq: (prev?.seq ?? 0) + 1 }));
        setOptimisticTurn((cur) => (cur?.taskId === taskId ? null : cur));
      }
      return;
    }
    if (!pending && !isSendInFlightInTab(tKey)) {
      const marker = readSendMarker(tKey);
      if (
        marker &&
        (matchesPersistedUserEvent(events, marker) || matchesPersistedQueueItem(queueItems, marker))
      ) {
        clearDraftMatchingSendMarker(tKey, marker);
        clearSendMarker(tKey);
        setConfirmedSendSignal((prev) => ({ threadKey: tKey, seq: (prev?.seq ?? 0) + 1 }));
      }
    }
  }, [activeTask?.id, matchedDetail, queueItems]);

  async function handleReconcileComposerSendStatus(
    targetThreadKey?: string,
  ): Promise<'confirmed' | 'not_found' | 'error'> {
    const taskId = targetThreadKey?.startsWith('task:')
      ? targetThreadKey.slice('task:'.length)
      : activeTask?.id;
    if (!taskId) return 'not_found';
    const tKey = `task:${taskId}`;
    const pending = pendingTaskSendRef.current.get(taskId);
    const marker = pending ? null : readSendMarker(tKey);
    const criteria = pending ?? marker;
    const checkMatch = (
      events: TaskDetailResponse['events'] | undefined,
      qItems: ThreadQueueItem[] | undefined,
    ) => {
      if (!criteria) return false;
      return matchesPersistedUserEvent(events, criteria) || matchesPersistedQueueItem(qItems, criteria);
    };
    const confirmNow = () => {
      if (pending) {
        pending.confirmed = true;
        pending.clearDraftOnce();
        pendingTaskSendRef.current.delete(taskId);
      } else if (marker) {
        clearDraftMatchingSendMarker(tKey, marker);
      }
      clearSendMarker(tKey);
      setConfirmedSendSignal((prev) => ({ threadKey: tKey, seq: (prev?.seq ?? 0) + 1 }));
      setOptimisticTurn((cur) => (cur?.taskId === taskId ? null : cur));
    };

    if (
      matchedDetailRef.current?.task.id === taskId &&
      checkMatch(matchedDetailRef.current.events, queueItemsRef.current)
    ) {
      confirmNow();
      return 'confirmed';
    }

    try {
      const [freshDetail, freshQueue] = await Promise.all([
        tasksApi.detail(taskId),
        tasksApi.listQueue(taskId).catch(() => null),
      ]);
      if (freshQueue) {
        applyAuthoritativeQueueSnapshot(taskId, freshQueue.items, readQueueRevision(freshQueue), {
          notifyParent: true,
        });
      }
      const latestQueue =
        freshQueue?.items ??
        (Array.isArray(freshDetail.queueItems) ? freshDetail.queueItems : queueItemsRef.current);
      if (checkMatch(freshDetail.events, latestQueue)) {
        confirmNow();
        if (activeTaskIdRef.current === taskId) {
          void onRefreshDetail().catch(() => {});
        }
        return 'confirmed';
      }
      return 'not_found';
    } catch {
      return 'error';
    }
  }

  async function handleRefreshComposerQueue(): Promise<ThreadQueueItem[]> {
    if (!activeTask) return [];
    const taskId = activeTask.id;
    const snapshot = await tasksApi.listQueue(taskId);
    applyAuthoritativeQueueSnapshot(taskId, snapshot.items, readQueueRevision(snapshot), {
      notifyParent: true,
    });
    return queueSyncByTaskRef.current.get(taskId)?.items ?? snapshot.items;
  }

  async function handleUpdateQueueItem(
    itemId: string,
    nextPrompt: string,
    nextChips?: ComposerChipItem[],
    expectedContent?: QueueItemContent,
  ) {
    if (!activeTask) throw new Error('会话已切换');
    const taskId = activeTask.id;
    adjustInFlightQueueMutations(taskId, 1);
    try {
      const res = await tasksApi.updateQueueItem(taskId, itemId, {
        prompt: nextPrompt,
        ...(nextChips !== undefined ? { chips: nextChips } : {}),
        ...(expectedContent ? { expectedContent } : {}),
      });
      applyAuthoritativeQueueSnapshot(taskId, res.items, readQueueRevision(res), {
        notifyParent: true,
      });
      if (res.item === null || (res.item === undefined && !res.items.some((item) => item.id === itemId))) {
        throw new ApiError(409, '这条消息已离开队列');
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        await handleRefreshComposerQueue().catch(() => {});
      }
      throw err;
    } finally {
      adjustInFlightQueueMutations(taskId, -1);
    }
  }

  async function handleReorderQueueIds(orderedIds: string[]) {
    if (!activeTask || orderedIds.length < 2) return;
    const taskId = activeTask.id;
    const startRev = queueSyncByTaskRef.current.get(taskId)?.revision ?? null;
    if (startRev !== renderedQueueRevision) {
      throw new Error('队列已有更新，请核对最新顺序');
    }
    const snapshot = queueItemsRef.current;
    const byId = new Map(snapshot.map((it) => [it.id, it]));
    const reorderedUser: ThreadQueueItem[] = [];
    const used = new Set<string>();
    for (const id of orderedIds) {
      const found = byId.get(id);
      if (found && !isSystemQueueItem(found) && found.status !== 'promotion_pending') {
        reorderedUser.push(found);
        used.add(id);
      }
    }
    for (const it of snapshot) {
      if (!isSystemQueueItem(it) && it.status !== 'promotion_pending' && !used.has(it.id)) {
        reorderedUser.push(it);
      }
    }
    const systemItems = snapshot.filter((it) => isSystemQueueItem(it) || it.status === 'promotion_pending');
    const optimistic = [
      ...reorderedUser.map((it, idx) => ({ ...it, position: idx + 1 })),
      ...systemItems,
    ];
    adjustInFlightQueueMutations(taskId, 1);
    setError(null);
    applyOptimisticQueueItems(taskId, optimistic);
    try {
      const res = await tasksApi.reorderQueue(taskId, orderedIds, startRev ?? undefined);
      applyAuthoritativeQueueSnapshot(taskId, res.items, readQueueRevision(res), {
        notifyParent: true,
      });
    } catch (err) {
      rollbackOptimisticQueueItems(taskId, snapshot, startRev);
      if (err instanceof ApiError && err.status === 409) await handleRefreshComposerQueue().catch(() => {});
      setError(err instanceof Error ? err.message : '调整队列顺序失败');
      throw err;
    } finally {
      adjustInFlightQueueMutations(taskId, -1);
    }
  }

  async function handleMergeQueueItems() {
    if (!activeTask) return;
    const taskId = activeTask.id;
    const startRev = queueSyncByTaskRef.current.get(taskId)?.revision ?? null;
    const snapshot = queueItemsRef.current;
    const userQueue = snapshot.filter((q) => !isSystemQueueItem(q) && q.status !== 'promotion_pending');
    if (userQueue.length < 2) return;
    adjustInFlightQueueMutations(taskId, 1);
    setError(null);
    let latestItems: ThreadQueueItem[] | null = null;
    let latestRev: number | null = null;
    try {
      const [first, ...rest] = userQueue;
      const mergedPrompt = userQueue
        .map((q) => q.prompt.trim())
        .filter(Boolean)
        .join('\n\n---\n\n');
      const seenChipKey = new Set<string>();
      const mergedChips: ComposerChipItem[] = [];
      for (const q of userQueue) {
        for (const ch of q.chips ?? []) {
          const key = `${ch.kind}::${ch.value ?? ch.label}`;
          if (seenChipKey.has(key)) continue;
          seenChipKey.add(key);
          mergedChips.push(ch);
          if (mergedChips.length >= 24) break;
        }
      }
      const optimisticMerged: ThreadQueueItem[] = [
        { ...first!, prompt: mergedPrompt, chips: mergedChips },
        ...snapshot.filter((q) => isSystemQueueItem(q) || q.status === 'promotion_pending'),
      ];
      applyOptimisticQueueItems(taskId, optimisticMerged);
      const firstRes = await tasksApi.updateQueueItem(taskId, first!.id, {
        prompt: mergedPrompt,
        chips: mergedChips,
      });
      latestItems = firstRes.items;
      latestRev = readQueueRevision(firstRes);
      for (const item of rest) {
        const res = await tasksApi.deleteQueueItem(taskId, item.id);
        latestItems = res.items;
        latestRev = readQueueRevision(res);
      }
      applyAuthoritativeQueueSnapshot(taskId, latestItems, latestRev, { notifyParent: true });
      showTransientNotice(`已将 ${userQueue.length} 条排队指令合并为 1 条`);
    } catch (err) {
      if (latestItems !== null) {
        applyAuthoritativeQueueSnapshot(taskId, latestItems, latestRev, { notifyParent: true });
      } else {
        rollbackOptimisticQueueItems(taskId, snapshot, startRev);
      }
      setError(err instanceof Error ? err.message : '合并队列失败');
      throw err;
    } finally {
      adjustInFlightQueueMutations(taskId, -1);
    }
  }

  async function handleClearQueueItems() {
    if (!activeTask) return;
    const taskId = activeTask.id;
    const startRev = queueSyncByTaskRef.current.get(taskId)?.revision ?? null;
    const snapshot = queueItemsRef.current;
    const userQueue = snapshot.filter((q) => !isSystemQueueItem(q) && q.status !== 'promotion_pending');
    if (userQueue.length === 0) return;
    const remaining = snapshot.filter((q) => isSystemQueueItem(q) || q.status === 'promotion_pending');
    adjustInFlightQueueMutations(taskId, 1);
    setError(null);
    applyOptimisticQueueItems(taskId, remaining);
    try {
      const startedAt = performance.now();
      const res = await tasksApi.clearQueue(taskId);
      if (res.undo) armUndoQueueBatch(taskId, res.undo, startedAt);
      applyAuthoritativeQueueSnapshot(taskId, res.items, readQueueRevision(res), {
        notifyParent: true,
      });
    } catch (err) {
      rollbackOptimisticQueueItems(taskId, snapshot, startRev);
      setError(err instanceof Error ? err.message : '清空队列失败');
      throw err;
    } finally {
      adjustInFlightQueueMutations(taskId, -1);
    }
  }

  async function handleUndoQueueRemove() {
    if (!activeTask || !undoQueueBatch || undoQueueBatch.taskId !== activeTask.id) return;
    const { taskId, receipt, deadline } = undoQueueBatch;
    if (performance.now() >= deadline) {
      clearUndoQueueBatch();
      showTransientNotice('该次移除已超过撤销时间');
      return;
    }
    adjustInFlightQueueMutations(taskId, 1);
    setError(null);
    try {
      const res = await tasksApi.undoQueueRemoval(taskId, receipt.id);
      applyAuthoritativeQueueSnapshot(taskId, res.items, readQueueRevision(res), { notifyParent: true });
      if (activeTaskIdRef.current === taskId) {
        clearUndoQueueBatch();
        showTransientNotice(`已恢复 ${res.restored} 条排队消息`);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        if (activeTaskIdRef.current === taskId) clearUndoQueueBatch();
        await handleRefreshComposerQueue().catch(() => {});
      }
      throw err;
    } finally {
      adjustInFlightQueueMutations(taskId, -1);
    }
  }

  const handleSendDirect = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      if (activeTask) {
        setBusy(true);
        setError(null);
        try {
          const dispatchMode = activeTask.status === 'running' ? 'steer' : 'auto';
          await tasksApi.sendMessage(activeTask.id, trimmed, undefined, { dispatchMode });
          showTransientNotice(
            dispatchMode === 'steer' ? '已作为 Steer 指令发送回答/指令' : '已发送指令',
          );
          try {
            await onRefreshDetail();
          } catch {
            showTransientNotice('指令已发送，但刷新会话状态失败，稍后将自动同步');
          }
        } catch (err) {
          setError(formatUiError(err, '发送指令失败'));
          throw err;
        } finally {
          setBusy(false);
        }
        return;
      }
      if (composerMode === 'external' && selectedExternal) {
        setBusy(true);
        setError(null);
        try {
          const resolvedResumeCatalog = resolveHarnessModels(
            modelCatalogs,
            selectedExternal.hostId,
            selectedExternal.harness,
            resumeModel,
          );
          const shouldSendExplicitModel =
            resumeModelTouchedRef.current ||
            Boolean(extPreview?.contextMeta?.detectedModel || selectedExternal.detectedModel) ||
            resolvedResumeCatalog.source === 'live_rpc';
          const shouldSendExplicitEffort =
            resumeEffortTouchedRef.current ||
            Boolean(extPreview?.contextMeta?.detectedEffort || selectedExternal.detectedEffort);
          const confirmed = await onTakeoverExternal(extPreview?.item ?? selectedExternal, {
            initialPrompt: trimmed,
            model: shouldSendExplicitModel ? resumeModel : undefined,
            effort: shouldSendExplicitEffort ? resumeEffort : undefined,
            permissionLevel: resumePerm,
          });
          if (confirmed === false) return;
          showTransientNotice('已发送回答并原地续聊');
        } catch (err) {
          setError(formatUiError(err, '发送指令失败'));
          throw err;
        } finally {
          setBusy(false);
        }
        return;
      }
      const inactiveErr = new Error('当前会话未选中或已关闭，无法发送指令');
      setError(formatUiError(inactiveErr, '发送指令失败'));
      throw inactiveErr;
    },
    [
      activeTask,
      composerMode,
      extPreview,
      modelCatalogs,
      onRefreshDetail,
      onTakeoverExternal,
      resumeEffort,
      resumeModel,
      resumePerm,
      selectedExternal,
      showTransientNotice,
    ],
  );

  const handleAttachReviewComments = useCallback(
    (comments: TaskDetailResponse['comments']) => {
      if (comments.length === 0) return;
      setChips((prev) => {
        const existingIds = new Set(prev.map((c) => c.id));
        const added: ComposerChipItem[] = [];
        for (const c of comments) {
          const id = `review::${c.id}`;
          if (existingIds.has(id)) continue;
          existingIds.add(id);
          const base = c.filePath.split('/').pop() || c.filePath;
          const rangeLabel =
            c.endLine && c.endLine > c.lineNumber
              ? `L${c.lineNumber}–L${c.endLine}`
              : `L${c.lineNumber}`;
          const rangeVal =
            c.endLine && c.endLine > c.lineNumber
              ? `${c.filePath}:${c.lineNumber}-${c.endLine}`
              : `${c.filePath}:${c.lineNumber}`;
          added.push({
            id,
            kind: 'review_comment',
            label: `${base} ${rangeLabel}`,
            value: `${rangeVal}\n${c.body}`,
          });
        }
        return [...prev, ...added].slice(0, 12);
      });
      showTransientNotice(`已将 ${comments.length} 条未发送批注挂入输入框`);
      composerApiRef.current?.focus();
    },
    [showTransientNotice],
  );

  async function handleResetContext(action: 'compact' | 'clear') {
    if (!activeTask) return;
    setBusy(true);
    setError(null);
    try {
      const res = await tasksApi.resetContext(activeTask.id, action);
      showTransientNotice(
        action === 'compact'
          ? `上下文已压缩并生成交接摘要${res.estimatedTokens ? `（约 ${res.estimatedTokens} tokens）` : ''}`
          : '已清空模型上下文，开启全新空白会话（历史记录已保留）',
      );
      await onRefreshDetail();
      await onRefreshWorkspace();
    } catch (err) {
      setError(err instanceof Error ? err.message : `执行 /${action} 失败`);
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteQueueItem(itemId: string) {
    if (!activeTask) return;
    const taskId = activeTask.id;
    const startRev = queueSyncByTaskRef.current.get(taskId)?.revision ?? null;
    const snapshot = queueItemsRef.current;
    const removed = snapshot.find((it) => it.id === itemId);
    if (!removed || removed.status === 'promotion_pending') return;
    const optimistic = snapshot.filter((it) => it.id !== itemId);
    adjustInFlightQueueMutations(taskId, 1);
    setError(null);
    applyOptimisticQueueItems(taskId, optimistic);
    try {
      const startedAt = performance.now();
      const res = await tasksApi.deleteQueueItem(taskId, itemId);
      if (res.undo) armUndoQueueBatch(taskId, res.undo, startedAt);
      applyAuthoritativeQueueSnapshot(taskId, res.items, readQueueRevision(res), {
        notifyParent: true,
      });
    } catch (err) {
      rollbackOptimisticQueueItems(taskId, snapshot, startRev);
      setError(err instanceof Error ? err.message : '移除排队项失败');
      throw err;
    } finally {
      adjustInFlightQueueMutations(taskId, -1);
    }
  }

  async function handlePromoteQueueItem(itemId: string, intent: QueuePromotionIntent, expectedContent?: QueueItemContent) {
    if (!activeTask) return;
    const taskId = activeTask.id;
    adjustInFlightQueueMutations(taskId, 1);
    setBusy(true);
    setError(null);
    try {
      const res = await tasksApi.promoteQueueItem(taskId, itemId, intent, expectedContent);
      if (res.items) applyAuthoritativeQueueSnapshot(taskId, res.items, readQueueRevision(res), {
        notifyParent: true,
      });
      if (activeTaskIdRef.current === taskId) showTransientNotice(
        res.recordingIncomplete ? '宿主机已接收，队列或时间线记录暂未完成'
          : res.mode === 'native'
          ? '已无损插队注入当前回合'
          : res.mode === 'send'
            ? '已立即发送该排队指令'
            : '已中断当前回合并立即发送该指令',
      );
      void onRefreshDetail().catch(() => {});
    } catch (err) {
      if (err instanceof ApiError && [0, 408, 502, 503, 504].includes(err.status)) {
        await handleRefreshComposerQueue().catch(() => {});
      }
      if (!expectedContent && activeTaskIdRef.current === taskId) setError(err instanceof Error ? err.message : '插队执行失败');
      throw err;
    } finally {
      setBusy(false);
      adjustInFlightQueueMutations(taskId, -1);
    }
  }

  async function handleCloseUnconfirmedQueueItem(itemId: string) {
    if (!activeTask) return;
    const taskId = activeTask.id;
    adjustInFlightQueueMutations(taskId, 1);
    try {
      const res = await tasksApi.closeUnconfirmedPromotion(taskId, itemId);
      applyAuthoritativeQueueSnapshot(taskId, res.items, readQueueRevision(res), { notifyParent: true });
      if (activeTaskIdRef.current === taskId) showTransientNotice('待核对已关闭，接收结果仍为未知');
    } catch (err) {
      await handleRefreshComposerQueue().catch(() => {});
      throw err;
    } finally {
      adjustInFlightQueueMutations(taskId, -1);
    }
  }

  async function handleResumeQueue() {
    if (!activeTask) return;
    const taskId = activeTask.id;
    adjustInFlightQueueMutations(taskId, 1);
    setBusy(true);
    setError(null);
    try {
      const res = await tasksApi.resumeQueue(taskId);
      applyAuthoritativeQueueSnapshot(taskId, res.items, readQueueRevision(res), {
        notifyParent: true,
      });
      showTransientNotice(res.dispatched ? '已恢复队列并派发下一条指令' : '队列已解除暂停');
      void onRefreshDetail().catch(() => {
        showTransientNotice('队列已恢复，但刷新会话状态失败');
      });
    } catch (err) {
      setError(formatUiError(err, '恢复队列失败'));
      throw err;
    } finally {
      setBusy(false);
      adjustInFlightQueueMutations(taskId, -1);
    }
  }

  async function handleInterrupt() {
    if (!activeTask) return;
    setBusy(true);
    setError(null);
    setSubmitBusyLabel('正在向宿主机发送中断信号…');
    try {
      await tasksApi.interrupt(activeTask.id);
      showTransientNotice('已发送中断信号，等待当前回合安全停止');
      void onRefreshDetail().catch(() => {
        showTransientNotice('中断信号已送达，但状态刷新失败，请稍后刷新');
      });
    } catch (err) {
      const msg = formatUiError(err, '中断任务失败，请检查网络或宿主机在线状态');
      setError(msg);
      throw err;
    } finally {
      setSubmitBusyLabel(null);
      setBusy(false);
    }
  }

  function handleChangeTimelineMode(next: TimelineViewMode) {
    setTimelineMode(next);
    try {
      localStorage.setItem(TIMELINE_VIS_STORAGE_KEY, next);
    } catch {
      // ignore
    }
  }

  // Imported local history preserved above resumed turns after external takeover (filtered free of bootstrap noise)
  const importedHistory = useMemo<ExternalPreviewMessage[]>(() => {
    const baseRaw =
      activeTask?.sourceRef && Array.isArray((activeTask.sourceRef as Record<string, unknown>).importedMessages)
        ? ((activeTask.sourceRef as Record<string, unknown>).importedMessages as ExternalPreviewMessage[])
        : [];
    const baseClean = baseRaw.filter((m) => !isLegacyBootstrapNoise(m));
    const olderClean = activeTask
      ? (olderTaskImportedByTaskId[activeTask.id] ?? []).filter((m) => !isLegacyBootstrapNoise(m))
      : [];
    return mergePrependExternalMessages(olderClean, baseClean);
  }, [activeTask, olderTaskImportedByTaskId]);

  const handleLoadMoreTaskHistory = useCallback(async (): Promise<boolean> => {
    const pagination = matchedDetail?.eventsPagination;
    if (taskPageBusyRef.current || !activeTask || !pagination?.hasMore || !pagination.nextCursor) {
      return false;
    }
    const taskId = activeTask.id;
    const cursor = pagination.nextCursor;
    const reqSeq = ++taskHistoryReqSeqRef.current;
    taskPageBusyRef.current = true;
    setTaskLoadingMore(true);
    try {
      // One user load operation performs exactly one bounded history page request (guaranteeing >= 4 user turns).
      const response = await tasksApi.history(taskId, {
        before: cursor,
        limit: 120,
        minTurns: 4,
      });
      if (taskHistoryReqSeqRef.current !== reqSeq) return false;
      setTaskHistoryError(null);
      const count = response.kind === 'events' ? response.events.length : response.messages.length;
      const hasMore = Boolean(response.hasMore && response.nextCursor && response.nextCursor !== cursor && count);
      const page = hasMore ? response : { ...response, hasMore: false, nextCursor: null };
      onPrependTaskHistory?.(taskId, page);

      let addedAny = false;
      let sawVisible = false;
      if (page.kind === 'events') {
        if (page.events.length > 0) {
          addedAny = true;
          sawVisible = batchHasVisibleItemsForMode(page.events, timelineMode);
        }
      } else if (page.messages.length > 0) {
        addedAny = true;
        setOlderTaskImportedByTaskId((prev) => ({
          ...prev,
          [taskId]: mergePrependExternalMessages(page.messages, prev[taskId] ?? []),
        }));
        sawVisible = batchHasVisibleItemsForMode(page.messages, timelineMode);
      }

      setTaskLoadedOlderByTaskId((prev) => ({
        ...prev,
        [taskId]: (prev[taskId] ?? 0) + 1,
      }));
      return addedAny && sawVisible;
    } catch (err) {
      if (taskHistoryReqSeqRef.current === reqSeq) {
        setTaskHistoryError(formatUiError(err, '加载更早的历史消息失败'));
      }
      return false;
    } finally {
      if (taskHistoryReqSeqRef.current === reqSeq) {
        taskPageBusyRef.current = false;
        setTaskLoadingMore(false);
      }
    }
  }, [activeTask, matchedDetail?.eventsPagination, onPrependTaskHistory, timelineMode]);

  const handleLoadTaskHistoryGap = useCallback(
    async (gapId: string): Promise<boolean> => {
      if (taskPageBusyRef.current || !activeTask) return false;
      const gap = matchedDetail?.eventGaps?.find((g) => g.id === gapId);
      if (!gap) return false;
      const taskId = activeTask.id;
      const reqSeq = ++taskHistoryReqSeqRef.current;
      taskPageBusyRef.current = true;
      setTaskLoadingMore(true);
      try {
        const response = await tasksApi.history(taskId, {
          before: gap.cursor,
          after: `ev:${gap.afterEventId}`,
          limit: 160,
          minTurns: 6,
        });
        if (taskHistoryReqSeqRef.current !== reqSeq) return false;
        setTaskHistoryError(null);
        onPrependTaskHistory?.(taskId, response, { fillGapId: gap.id });
        return response.kind === 'events' ? response.events.length > 0 : response.messages.length > 0;
      } catch (err) {
        if (taskHistoryReqSeqRef.current === reqSeq) {
          setTaskHistoryError(formatUiError(err, '补齐中间历史消息失败'));
        }
        return false;
      } finally {
        if (taskHistoryReqSeqRef.current === reqSeq) {
          taskPageBusyRef.current = false;
          setTaskLoadingMore(false);
        }
      }
    },
    [activeTask, matchedDetail?.eventGaps, onPrependTaskHistory],
  );

  const channelNameById = useMemo(
    () => new Map(modelChannels.map((c) => [c.id, c.name])),
    [modelChannels],
  );
  const [switchingErrorBlockId, setSwitchingErrorBlockId] = useState<string | null>(null);
  const [recoveryStatusByBlockId, setRecoveryStatusByBlockId] = useState<Record<string, string>>(
    {},
  );

  const taskTimelineBlocks = useMemo(() => {
    if (!activeTask || selection.kind !== 'task') return [];
    const liveEvents = matchedDetail?.events ?? [];
    const blocks = buildTimelineBlocks({
      importedHistory,
      liveEvents,
      eventGaps: matchedDetail?.eventGaps,
      sessions: matchedDetail?.sessions ?? [],
      activeTaskRole: activeTask.role ?? null,
      isRunning: activeTask.status === 'running',
      channelNameById,
      approvals: matchedDetail?.approvals ?? [],
      switches: [],
      checkpoints,
      harness: activeTask.harness,
      model: activeTask.model,
      showHistoryDivider: importedHistory.length > 0 && liveEvents.length > 0,
    });
    if (optimisticTurn && optimisticTurn.taskId === activeTask.id) {
      const optMs = Date.parse(optimisticTurn.timestamp) || 0;
      const alreadySynced = blocks.some(
        (b) =>
          b.type === 'message' &&
          b.role === 'user' &&
          b.text.trim() === optimisticTurn.text.trim() &&
          (Date.parse(b.timestamp ?? '') || 0) >= optMs - 5_000,
      );
      if (!alreadySynced) {
        blocks.push({
          type: 'message',
          id: optimisticTurn.id,
          role: 'user',
          text: optimisticTurn.text,
          chips: optimisticTurn.chips,
          timestamp: optimisticTurn.timestamp,
        });
      }
    }
    return blocks;
  }, [
    matchedDetail,
    activeTask,
    selection.kind,
    importedHistory,
    checkpoints,
    optimisticTurn,
    channelNameById,
  ]);

  const pendingApprovals = useMemo(
    () => (matchedDetail?.approvals ?? []).filter((a) => a.status === 'pending'),
    [matchedDetail?.approvals],
  );

  const latestTodoItems = useMemo<ToolTodoItem[]>(() => {
    for (let i = taskTimelineBlocks.length - 1; i >= 0; i--) {
      const b = taskTimelineBlocks[i];
      if (b?.type === 'todo') return b.todos;
    }
    return [];
  }, [taskTimelineBlocks]);

  const latestContextUsage = useMemo(
    () => (activeTask ? extractLatestContextUsage(matchedDetail?.events, activeTask.harness) : null),
    [matchedDetail?.events, activeTask?.harness],
  );

  const { activeSessionTps: localActiveSessionTps } = useLiveModelTps({
    ws,
    tasks,
    activeTask,
    detail: matchedDetail,
    enabled: externalActiveSessionTps === undefined,
  });

  const resolvedActiveSessionTps: ModelTpsSnapshot | null = useMemo(() => {
    if (externalActiveSessionTps !== undefined) return externalActiveSessionTps;
    return localActiveSessionTps;
  }, [externalActiveSessionTps, localActiveSessionTps]);

  const externalSessionTps: ModelTpsSnapshot | null = useMemo(() => {
    if (!selectedExternal || selection.kind !== 'external') return null;
    const extItem = extPreview?.item ?? selectedExternal;
    const extModel = stagedExternalSwitch?.targetModel || resumeModel || '';
    const hist = extractExternalPreviewTurnTps(
      extPreview?.messages,
      extItem.harness,
      extModel,
      `ext:${selectedExternal.id}`,
    );
    if (hist) {
      return {
        ...hist,
        phase: extItem.activeWriting ? 'waiting' : 'idle',
      };
    }
    return createIdleSessionTpsSnapshot({
      taskId: `ext:${selectedExternal.id}`,
      harness: extItem.harness,
      model: extModel,
      phase: extItem.activeWriting ? 'waiting' : 'idle',
    });
  }, [
    selectedExternal,
    selection.kind,
    extPreview?.item,
    extPreview?.messages,
    stagedExternalSwitch?.targetModel,
    resumeModel,
  ]);

  const externalTimelineBlocks = useMemo(() => {
    if (!selectedExternal || !extHistory) return [];
    return extHistory.windows.flatMap((window, index) => {
      const blocks = buildTimelineBlocks({
        importedHistory: window.messages.filter((message) => !isLegacyBootstrapNoise(message)),
        harness: selectedExternal.harness,
      });
      if (index > 0) {
        blocks.unshift({
          type: 'divider',
          id: `external-gap:${window.key}`,
          label: window.truncated ? '历史缺页 · 宿主机读取已截断' : '历史缺页 · 下方为最新记录',
          gapKey: window.key,
          canLoadGap: Boolean(window.nextCursor),
        });
      }
      return blocks;
    });
  }, [selectedExternal, extHistory]);

  // Hydrate Composer prompt history from full server turnIndex (or external preview turns)
  useEffect(() => {
    if (composerMode === 'task' && activeTask && matchedDetail?.turnIndex) {
      hydrateThreadPromptHistory(`task:${activeTask.id}`, matchedDetail.turnIndex);
    } else if (composerMode === 'external' && selectedExternal) {
      const extTurns = externalTimelineBlocks
        .filter(
          (b): b is Extract<TimelineBlock, { type: 'message' }> =>
            b.type === 'message' &&
            b.role === 'user' &&
            !isInternalSystemUserBlock(b) &&
            Boolean(b.text.trim()),
        )
        .map((b) => ({ text: b.text, timestamp: b.timestamp ?? '' }));
      if (extTurns.length > 0) {
        hydrateThreadPromptHistory(`ext:${selectedExternal.id}`, extTurns);
      }
    }
  }, [composerMode, activeTask, matchedDetail?.turnIndex, selectedExternal, externalTimelineBlocks]);

  const turnDirectoryEntries = useMemo<TurnDirectoryEntry[]>(() => {
    const activeBlocks = composerMode === 'task' ? taskTimelineBlocks : composerMode === 'external' ? externalTimelineBlocks : [];
    const loadedUserIds = new Set<string>();
    const fallbackUsers: Array<{ id: string; text: string; timestamp?: string }> = [];
    for (const b of activeBlocks) {
      if (b.type === 'message' && b.role === 'user' && !isInternalSystemUserBlock(b)) {
        loadedUserIds.add(b.id);
        fallbackUsers.push({ id: b.id, text: b.text, timestamp: b.timestamp });
      }
    }
    return buildTurnDirectoryEntries({
      turnIndex: composerMode === 'task' ? matchedDetail?.turnIndex : undefined,
      loadedUserBlockIds: loadedUserIds,
      fallbackUserBlocks: fallbackUsers,
    });
  }, [composerMode, taskTimelineBlocks, externalTimelineBlocks, matchedDetail?.turnIndex]);

  const supervisorWakeCount =
    composerMode === 'task' && activeTask?.role !== 'supervisor'
      ? (matchedDetail?.supervisorSummary?.wakeCount ?? 0)
      : 0;

  const [dismissedQuestionKeys, setDismissedQuestionKeys] = useState<Record<string, true>>({});
  const [dockedQuestionFocusSignal, setDockedQuestionFocusSignal] = useState(0);

  const activeDockedQuestion = useMemo<DockedQuestionDescriptor | null>(() => {
    // Priority 1: Blocking user_question approval in managed task mode
    if (composerMode === 'task' && activeTask) {
      for (const ap of pendingApprovals) {
        const qs = extractQuestionsFromApproval(ap.rawInputJson);
        if (qs && qs.length > 0) {
          return {
            key: `ap:${ap.id}`,
            blockId: `ap-${ap.id}`,
            source: 'approval',
            approvalId: ap.id,
            harness: ap.harness,
            title: ap.title,
            questions: qs,
            onRefreshApproval: onRefreshApproval ? () => onRefreshApproval(ap.id, ap.taskId) : undefined,
          };
        }
      }
      // Priority 2: Latest unanswered native async/tool question in managed task mode
      for (let i = taskTimelineBlocks.length - 1; i >= 0; i--) {
        const b = taskTimelineBlocks[i]!;
        if (b.type === 'message' && b.role === 'user') break;
        if (
          b.type === 'question' &&
          b.source === 'native' &&
          (!b.resolvedAnswers || b.resolvedAnswers.length === 0)
        ) {
          const key = managedQuestionKey(activeTask.id, b);
          if (dismissedQuestionKeys[key]) continue;
          return {
            key,
            blockId: b.id,
            source: 'managed_async',
            callId: b.callId,
            harness: activeTask.harness,
            questions: b.questions,
            isRunning: activeTask.status === 'running',
          };
        }
      }
      return null;
    }

    // Priority 3: Latest unanswered native question in external Codex/CLI session
    if (composerMode === 'external' && selectedExternal) {
      for (let i = externalTimelineBlocks.length - 1; i >= 0; i--) {
        const b = externalTimelineBlocks[i]!;
        if (b.type === 'message' && b.role === 'user') break;
        if (
          b.type === 'question' &&
          b.source === 'native' &&
          (!b.resolvedAnswers || b.resolvedAnswers.length === 0)
        ) {
          const key = `extq:${selectedExternal.id}:${b.callId || b.id}`;
          if (dismissedQuestionKeys[key]) continue;
          return {
            key,
            blockId: b.id,
            source: 'external_async',
            callId: b.callId,
            harness: selectedExternal.harness,
            questions: b.questions,
            externalActiveWriting: Boolean(extPreview?.item?.activeWriting ?? selectedExternal.activeWriting),
          };
        }
      }
    }

    return null;
  }, [
    composerMode,
    activeTask,
    pendingApprovals,
    onRefreshApproval,
    taskTimelineBlocks,
    externalTimelineBlocks,
    selectedExternal,
    extPreview?.item?.activeWriting,
    dismissedQuestionKeys,
  ]);

  const skippedQuestionBlockIds = useMemo<readonly string[]>(() => {
    const ids: string[] = [];
    if (composerMode === 'task' && activeTask) {
      for (const b of taskTimelineBlocks) {
        if (b.type !== 'question') continue;
        if (dismissedQuestionKeys[managedQuestionKey(activeTask.id, b)]) ids.push(b.id);
      }
    } else if (composerMode === 'external' && selectedExternal) {
      const prefix = `extq:${selectedExternal.id}:`;
      for (const b of externalTimelineBlocks) {
        if (b.type !== 'question') continue;
        if (dismissedQuestionKeys[`${prefix}${b.callId || b.id}`]) ids.push(b.id);
      }
    }
    return ids;
  }, [
    composerMode,
    activeTask,
    selectedExternal,
    taskTimelineBlocks,
    externalTimelineBlocks,
    dismissedQuestionKeys,
  ]);

  const handleSubmitDockedQuestion = useCallback(
    async (desc: DockedQuestionDescriptor, payload: StructuredQuestionAnswerPayload) => {
      if (desc.source === 'approval' && desc.approvalId) {
        await onDecideApproval(desc.approvalId, 'allow_once', JSON.stringify(payload));
        showTransientNotice('已提交提问回答');
        return;
      }

      const hasSecretAnswer = payload.answersByIndex.some(
        (row) =>
          row.answers.some((ans) => ans.trim().length > 0 && ans.trim() !== '••••••') &&
          Boolean(row.isSecret || desc.questions[row.index]?.isSecret),
      );
      const rawWireText =
        desc.harness === 'codex'
          ? formatCodexAsyncQuestionReply(desc.callId, desc.questions, payload.answersByIndex)
          : payload.summary;
      // Persist/broadcast only the redacted visible reply; raw secret answers travel solely
      // through the Host wire override for Codex async question replies.
      const wireText =
        desc.harness === 'codex' && hasSecretAnswer
          ? formatCodexAsyncQuestionReply(desc.callId, desc.questions, payload.answersByIndex, {
              redactSecrets: true,
            })
          : rawWireText;

      const safePreviewAnswers = payload.answersByIndex
        .map((row) =>
          row.answers.length > 0 ? (row.isSecret ? '••••••' : row.answers.join('、')) : '',
        )
        .filter(Boolean);
      const cleanPreview =
        safePreviewAnswers.length === 1
          ? `已回答提问：${safePreviewAnswers[0]}`
          : safePreviewAnswers.length > 1
            ? `已回答提问：\n${safePreviewAnswers.map((a, i) => `${i + 1}. ${a}`).join('\n')}`
            : payload.summary;

      if (desc.source === 'managed_async' && activeTask) {
        setBusy(true);
        setError(null);
        const optimisticId = `opt-q-${Date.now()}`;
        setOptimisticTurn({
          taskId: activeTask.id,
          id: optimisticId,
          text: cleanPreview,
          timestamp: new Date().toISOString(),
        });
        try {
          const dispatchMode = activeTask.status === 'running' ? 'steer' : 'auto';
          await tasksApi.sendMessage(activeTask.id, wireText, undefined, {
            dispatchMode,
            ...(desc.harness === 'codex' && hasSecretAnswer
              ? { wirePromptOverride: rawWireText }
              : {}),
          });
          showTransientNotice(
            dispatchMode === 'steer' ? '已实时插入提问回答' : '已提交提问回答',
          );
          await onRefreshDetail();
          setOptimisticTurn((cur) => (cur?.id === optimisticId ? null : cur));
        } catch (err) {
          setOptimisticTurn((cur) => (cur?.id === optimisticId ? null : cur));
          setError(err instanceof Error ? err.message : '提交提问回答失败');
          throw err;
        } finally {
          setBusy(false);
        }
        return;
      }

      if (desc.source === 'external_async' && selectedExternal) {
        setBusy(true);
        setError(null);
        try {
          const resolvedResumeCatalog = resolveHarnessModels(
            modelCatalogs,
            selectedExternal.hostId,
            selectedExternal.harness,
            resumeModel,
          );
          const shouldSendExplicitModel =
            resumeModelTouchedRef.current ||
            Boolean(extPreview?.contextMeta?.detectedModel || selectedExternal.detectedModel) ||
            resolvedResumeCatalog.source === 'live_rpc';
          const shouldSendExplicitEffort =
            resumeEffortTouchedRef.current ||
            Boolean(extPreview?.contextMeta?.detectedEffort || selectedExternal.detectedEffort);
          const confirmed = await onTakeoverExternal(extPreview?.item ?? selectedExternal, {
            initialPrompt: rawWireText,
            model: shouldSendExplicitModel ? resumeModel : undefined,
            effort: shouldSendExplicitEffort ? resumeEffort : undefined,
            permissionLevel: resumePerm,
          });
          if (confirmed === false) throw new Error('等待确认续聊，回答已保留。');
          showTransientNotice('已提交提问回答并接管续聊');
        } catch (err) {
          setError(err instanceof Error ? err.message : '提交外部会话提问回答失败');
          throw err;
        } finally {
          setBusy(false);
        }
      }
    },
    [
      activeTask,
      extPreview,
      modelCatalogs,
      onDecideApproval,
      onRefreshDetail,
      onTakeoverExternal,
      resumeEffort,
      resumeModel,
      resumePerm,
      selectedExternal,
      showTransientNotice,
    ],
  );

  const handleSkipDockedQuestion = useCallback(
    async (desc: DockedQuestionDescriptor) => {
      if (desc.source === 'approval' && desc.approvalId) {
        await onDecideApproval(desc.approvalId, 'deny', '用户跳过提问');
        showTransientNotice('已跳过提问');
        return;
      }
      setDismissedQuestionKeys((prev) => ({ ...prev, [desc.key]: true }));
      showTransientNotice('已跳过该提问（对话流中显示为已跳过）');
    },
    [onDecideApproval, showTransientNotice],
  );

  const handleFocusDockedQuestion = useCallback(() => {
    setDockedQuestionFocusSignal((n) => n + 1);
  }, []);

  const resolveRetryPromptForBlocks = useCallback(
    (
      blocks: TimelineBlock[],
      beforeBlockId?: string | null,
    ): string | null => {
      const errIdx = beforeBlockId ? blocks.findIndex((b) => b.id === beforeBlockId) : -1;
      const startIdx = errIdx > 0 ? errIdx - 1 : blocks.length - 1;
      for (let i = startIdx; i >= 0; i--) {
        const b = blocks[i];
        if (
          b?.type === 'message' &&
          b.role === 'user' &&
          b.text.trim() &&
          !isInternalSystemUserBlock(b)
        ) {
          return b.text.trim();
        }
      }
      // Fallback for delegated role subtasks (designer/implementer/reviewer) whose initial prompt is marked delegated/crossSession
      for (let i = startIdx; i >= 0; i--) {
        const b = blocks[i];
        if (
          b?.type === 'message' &&
          b.role === 'user' &&
          b.text.trim() &&
          !isSupervisorWakeText(b.text)
        ) {
          return b.text.trim();
        }
      }
      if (composerMode === 'task' && activeTask?.description?.trim()) {
        return activeTask.description.trim();
      }
      return null;
    },
    [composerMode, activeTask],
  );

  const handleRetryLastTurn = useCallback(
    async (failedBlock?: Extract<TimelineBlock, { type: 'error' }>) => {
      const fs = failedBlock?.failedSession ?? null;
      if (composerMode === 'task' && activeTask && fs?.isAuxiliaryRole && fs.role === 'supervisor') {
        setBusy(true);
        setError(null);
        try {
          await tasksApi.wakeSupervisor(activeTask.id, 'manual');
          if (failedBlock) {
            setRecoveryStatusByBlockId((prev) => ({
              ...prev,
              [failedBlock.id]: `已重新唤醒「${fs.roleLabel || '监督者'}」执行巡检`,
            }));
          }
          showTransientNotice(`已重新唤醒「${fs.roleLabel || '监督者'}」执行巡检`);
          await onRefreshDetail();
        } finally {
          setBusy(false);
        }
        return;
      }

      const blocks = composerMode === 'task' ? taskTimelineBlocks : externalTimelineBlocks;
      const retryPrompt = resolveRetryPromptForBlocks(blocks, failedBlock?.id);
      if (retryPrompt) {
        await handleSendDirect(retryPrompt);
        return;
      }
      if (composerMode === 'task' && activeTask) {
        await handleSendDirect('请基于当前任务目标与上下文继续执行。');
        return;
      }
      showTransientNotice('未找到可重试的上一条用户指令');
    },
    [
      composerMode,
      activeTask,
      taskTimelineBlocks,
      externalTimelineBlocks,
      resolveRetryPromptForBlocks,
      handleSendDirect,
      onRefreshDetail,
      showTransientNotice,
    ],
  );

  const switchAuxiliarySupervisorRoleAndWake = useCallback(
    async (
      failedBlock: Extract<TimelineBlock, { type: 'error' }>,
      targetHarness: HarnessKind,
      targetModel: string,
      targetEffort: string,
      targetChannelId?: string | null,
    ) => {
      if (!activeTask) return;
      const roleLabel = failedBlock.failedSession?.roleLabel || '监督者';
      const chName = targetChannelId ? channelNameById.get(targetChannelId) : null;
      const targetDesc = `${chName || targetHarness} / ${targetModel}`;
      setSwitchingErrorBlockId(failedBlock.id);
      setError(null);
      setRecoveryStatusByBlockId((prev) => ({
        ...prev,
        [failedBlock.id]: `正在将「${roleLabel}」切换至 ${targetDesc} 并重新唤醒…`,
      }));
      try {
        const tplId = activeTask.teamTemplateId || 'tpl_default_coding_team';
        const teamRes = await teamsApi.list();
        const tpl =
          teamRes.items.find((t) => t.id === tplId) ??
          teamRes.items.find((t) => t.isDefault) ??
          teamRes.items[0] ??
          null;
        if (tpl) {
          const nextRoles = tpl.roles.map((r) =>
            r.role === 'supervisor'
              ? {
                  ...r,
                  hostId: null,
                  harness: targetHarness,
                  channelId: targetChannelId ?? null,
                  model: targetModel,
                  effort: targetEffort || r.effort || 'high',
                }
              : r,
          );
          await teamsApi.update(tpl.id, { roles: nextRoles });
        }
        await tasksApi.wakeSupervisor(activeTask.id, 'manual');
        const okMsg = `已将「${roleLabel}」切换至 ${targetDesc} 并重新唤醒执行`;
        setRecoveryStatusByBlockId((prev) => ({
          ...prev,
          [failedBlock.id]: okMsg,
        }));
        showTransientNotice(okMsg);
        await onRefreshDetail();
        await onRefreshWorkspace();
      } catch (err) {
        const errMsg = formatUiError(err, `切换「${roleLabel}」模型失败`);
        setError(errMsg);
        setRecoveryStatusByBlockId((prev) => ({
          ...prev,
          [failedBlock.id]: errMsg,
        }));
      } finally {
        setSwitchingErrorBlockId((cur) => (cur === failedBlock.id ? null : cur));
      }
    },
    [activeTask, channelNameById, onRefreshDetail, onRefreshWorkspace, showTransientNotice],
  );

  const handleRequestModelSwitch = useCallback(
    (
      failedBlock?: Extract<TimelineBlock, { type: 'error' }>,
      anchorEl?: HTMLButtonElement | null,
    ) => {
      if (!failedBlock) {
        composerApiRef.current?.openModelPicker();
        return;
      }

      const fs = failedBlock.failedSession ?? null;
      const isAuxSupervisor = Boolean(
        composerMode === 'task' && activeTask && fs?.isAuxiliaryRole && fs.role === 'supervisor',
      );
      const fallbackExtHarness: HarnessKind =
        composerMode === 'external' && selectedExternal
          ? (stagedExternalSwitch?.targetHarness ?? selectedExternal.harness)
          : draftHarness;
      const fallbackExtChannelId: string | null =
        composerMode === 'external'
          ? (stagedExternalSwitch?.targetChannelId ?? null)
          : draftChannelId;
      const fallbackExtModel =
        composerMode === 'external'
          ? (stagedExternalSwitch?.targetModel || resumeModel)
          : draftModel;
      const fallbackExtEffort =
        composerMode === 'external'
          ? (stagedExternalSwitch?.targetEffort || resumeEffort)
          : draftEffort;

      const curHarness = isAuxSupervisor && fs
        ? fs.harness
        : composerMode === 'task' && activeTask
          ? activeTask.harness
          : fallbackExtHarness;
      const curChannelId = isAuxSupervisor && fs
        ? (fs.channelId ?? null)
        : composerMode === 'task' && activeTask
          ? (activeTask.channelId ?? null)
          : fallbackExtChannelId;
      const curModel = isAuxSupervisor && fs
        ? fs.model
        : composerMode === 'task' && activeTask
          ? activeTask.model
          : fallbackExtModel;
      const curEffort = isAuxSupervisor && fs
        ? fs.effort
        : composerMode === 'task' && activeTask
          ? (activeTask.effort || 'high')
          : fallbackExtEffort;
      const roleTag = fs?.roleLabel ? `角色「${fs.roleLabel}」` : '当前会话';

      composerApiRef.current?.openModelPicker({
        harness: curHarness,
        channelId: curChannelId,
        model: curModel,
        effort: curEffort,
        anchorEl: anchorEl ?? null,
        bannerText: isAuxSupervisor
          ? `为${roleTag}选择模型并继续`
          : '选择模型并继续执行',
        onPicked: async (nextHarness, nextModel, nextEffort, nextChannelId) => {
          const normChannelId = nextChannelId ?? null;
          if (isAuxSupervisor) {
            await switchAuxiliarySupervisorRoleAndWake(
              failedBlock,
              nextHarness,
              nextModel,
              nextEffort,
              normChannelId,
            );
            return;
          }

          setSwitchingErrorBlockId(failedBlock.id);
          setRecoveryStatusByBlockId((prev) => ({
            ...prev,
            [failedBlock.id]: '正在切换并继续…',
          }));
          try {
            if (composerMode === 'task' && activeTask) {
              const sameExec =
                nextHarness === activeTask.harness &&
                normChannelId === (activeTask.channelId ?? null);
              if (sameExec && !activeTask.stagedSwitch) {
                await tasksApi.updateSettings(activeTask.id, {
                  model: nextModel,
                  ...(nextEffort ? { effort: nextEffort } : {}),
                });
                const retryPrompt =
                  resolveRetryPromptForBlocks(taskTimelineBlocks, failedBlock.id) ||
                  '请基于当前任务目标与上下文继续执行。';
                const dispatchMode = activeTask.status === 'running' ? 'steer' : 'auto';
                await tasksApi.sendMessage(activeTask.id, retryPrompt, undefined, {
                  dispatchMode,
                });
                setRecoveryStatusByBlockId((prev) => ({
                  ...prev,
                  [failedBlock.id]: '已切换并继续执行',
                }));
                await onRefreshDetail();
                await onRefreshWorkspace();
              } else {
                await runPreflightAndSwitch({
                  mode: 'task',
                  intent: 'resume_interrupted',
                  targetHarness: nextHarness,
                  targetModel: nextModel,
                  targetEffort: nextEffort,
                  targetChannelId: normChannelId,
                });
                setRecoveryStatusByBlockId((prev) => ({
                  ...prev,
                  [failedBlock.id]: '已切换并继续执行',
                }));
              }
              return;
            }

            if (composerMode === 'external' && selectedExternal) {
              if (nextHarness === selectedExternal.harness && !normChannelId) {
                resumeModelTouchedRef.current = true;
                setResumeModel(nextModel);
                if (nextEffort) {
                  resumeEffortTouchedRef.current = true;
                  setResumeEffort(nextEffort);
                }
                const retryPrompt = resolveRetryPromptForBlocks(
                  externalTimelineBlocks,
                  failedBlock.id,
                );
                if (retryPrompt) {
                  await onTakeoverExternal(extPreview?.item ?? selectedExternal, {
                    initialPrompt: retryPrompt,
                    model: nextModel,
                    effort: nextEffort || undefined,
                    permissionLevel: resumePerm,
                  });
                }
                setRecoveryStatusByBlockId((prev) => ({
                  ...prev,
                  [failedBlock.id]: '已切换并继续执行',
                }));
              } else {
                await runPreflightAndSwitch({
                  mode: 'external',
                  intent: 'resume_interrupted',
                  targetHarness: nextHarness,
                  targetModel: nextModel,
                  targetEffort: nextEffort,
                  targetChannelId: normChannelId,
                });
                setRecoveryStatusByBlockId((prev) => ({
                  ...prev,
                  [failedBlock.id]: '已切换并继续执行',
                }));
              }
            }
          } catch (err) {
            const errMsg = formatUiError(err, '切换模型并重试失败');
            setError(errMsg);
            setRecoveryStatusByBlockId((prev) => ({ ...prev, [failedBlock.id]: errMsg }));
          } finally {
            setSwitchingErrorBlockId((cur) => (cur === failedBlock.id ? null : cur));
          }
        },
      });
    },
    [
      composerMode,
      activeTask,
      stagedExternalSwitch,
      draftHarness,
      draftChannelId,
      draftModel,
      draftEffort,
      resumeModel,
      resumeEffort,
      channelNameById,
      switchAuxiliarySupervisorRoleAndWake,
      resolveRetryPromptForBlocks,
      taskTimelineBlocks,
      externalTimelineBlocks,
      selectedExternal,
      extPreview,
      resumePerm,
      onTakeoverExternal,
      onRefreshDetail,
      onRefreshWorkspace,
      showTransientNotice,
    ],
  );

  const toggleInspectorTab = useCallback(
    (tab: InspectorTab) => {
      if (inspectorOpen && inspectorTab === tab) {
        setInspectorOpen(false);
      } else {
        setInspectorOpen(true);
        setInspectorTab(tab);
      }
    },
    [inspectorOpen, inspectorTab],
  );
  toggleTerminalRef.current = () => toggleInspectorTab('terminal');

  attachPendingCommentsRef.current = () => {
    const pending = (matchedDetail?.comments ?? []).filter((c) => !c.sentToAgent && !c.resolvedAt);
    if (pending.length > 0) {
      handleAttachReviewComments(pending);
    }
  };

  const handleEditLastUserMessage = useCallback(() => {
    const blocks = composerMode === 'task' ? taskTimelineBlocks : externalTimelineBlocks;
    let lastUser: Extract<(typeof blocks)[number], { type: 'message' }> | null = null;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (
        b?.type === 'message' &&
        b.role === 'user' &&
        b.text.trim() &&
        !isInternalSystemUserBlock(b)
      ) {
        lastUser = b;
        break;
      }
    }
    const history = getHistoryForThread(threadDraftKey);
    const latestHist = history[history.length - 1];
    if (latestHist && latestHist.prompt.trim()) {
      setPrompt(latestHist.prompt);
      setChips(latestHist.chips);
      composerApiRef.current?.focus();
      showTransientNotice('已回填上一条指令草稿（Esc×2；如需回退服务端历史，请点击消息旁的「回退重编」）');
      return;
    }
    if (lastUser) {
      setPrompt(lastUser.text);
      if (Array.isArray(lastUser.chips)) setChips(lastUser.chips);
      composerApiRef.current?.focus();
      showTransientNotice('已回填上一条用户消息（Esc×2；如需回退服务端历史，请点击消息旁的「回退重编」）');
      return;
    }
    showTransientNotice('当前会话暂无可重编的上一条用户消息');
  }, [
    composerMode,
    taskTimelineBlocks,
    externalTimelineBlocks,
    threadDraftKey,
    showTransientNotice,
  ]);

  copyLatestAssistantRef.current = () => {
    const blocks = composerMode === 'task' ? taskTimelineBlocks : externalTimelineBlocks;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (b?.type === 'message' && b.role === 'assistant' && b.text.trim()) {
        void copyTextToClipboard(b.text).then((ok) => {
          showTransientNotice(ok ? '已复制最新 AI 回复 (⌃O)' : '复制失败，请检查剪贴板权限');
        });
        return;
      }
    }
    showTransientNotice('当前会话暂无可复制的 AI 回复');
  };

  const handleExportMarkdown = useCallback(() => {
    const blocks = composerMode === 'task' ? taskTimelineBlocks : externalTimelineBlocks;
    const messageBlocks = blocks.filter((b) => b.type === 'message' || b.type === 'error');
    if (messageBlocks.length === 0) {
      showTransientNotice('当前会话暂无可导出的对话记录');
      return;
    }
    const title =
      composerMode === 'task' && activeTask
        ? activeTask.title
        : composerMode === 'external' && selectedExternal
          ? (customTitlesByKey[`ext:${selectedExternal.id}`] ?? selectedExternal.title)
          : 'session';
    const lines: string[] = [`# ${title}`, ''];
    for (const b of blocks) {
      if (b.type === 'message') {
        lines.push(`## ${b.role === 'user' ? 'User' : 'Assistant'}`);
        lines.push('');
        lines.push(b.text);
        lines.push('');
      } else if (b.type === 'error') {
        lines.push(`> **Error**: ${b.text}`);
        lines.push('');
      }
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${title.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60) || 'session'}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    showTransientNotice('已导出当前会话为 Markdown 文件');
  }, [
    composerMode,
    taskTimelineBlocks,
    externalTimelineBlocks,
    activeTask,
    selectedExternal,
    customTitlesByKey,
    showTransientNotice,
  ]);

  const handleRunCommandInTerminal = useCallback(
    (command: string) => {
      const clean = command.trim();
      if (!clean) return;
      setInspectorOpen(true);
      setInspectorTab('terminal');
      setPendingTerminalCommand((prev) => ({ text: clean, seq: (prev?.seq ?? 0) + 1 }));
      void copyTextToClipboard(clean).then((ok) => {
        showTransientNotice(
          ok
            ? '已在右侧终端载入命令确认条（同时已复制到剪贴板）'
            : '已在右侧终端载入命令确认条（剪贴板复制未获授权）',
        );
      });
    },
    [showTransientNotice],
  );

  const handleChangeDockWidth = useCallback((nextWidth: number) => {
    const clamped = Math.max(320, Math.min(780, Math.round(nextWidth)));
    setDockWidth(clamped);
    try {
      localStorage.setItem(DOCK_WIDTH_STORAGE_KEY, String(clamped));
    } catch {
      // ignore
    }
  }, []);

  const handleCiteFileRange = useCallback(
    (payload: { filePath: string; startLine: number; endLine?: number; snippet: string }) => {
      const info = formatFileRangeChip(payload.filePath, payload.startLine, payload.endLine);
      const rand = Math.random().toString(36).slice(2, 7);
      const chipValue = payload.snippet.trim()
        ? `${info.citation}\n\`\`\`\n${payload.snippet}\n\`\`\``
        : info.citation;
      setChips((prev) =>
        [
          ...prev,
          {
            id: `cite-${Date.now()}-${rand}`,
            kind: 'file' as const,
            label: info.label,
            value: chipValue.slice(0, 3800),
          },
        ].slice(0, 12),
      );
      showTransientNotice(`已引用 ${info.label} 到输入框`);
      composerApiRef.current?.focus();
    },
    [showTransientNotice],
  );

  const activeHost =
    hosts.find(
      (h) =>
        h.id ===
        (activeTask?.hostId ?? selectedExternal?.hostId ?? draftProject?.hostId ?? selectedHostId),
    ) ??
    hosts.find((h) => !h.revokedAt && h.online) ??
    hosts.find((h) => !h.revokedAt) ??
    null;

  const quickFallbackOption = useMemo<ErrorQuickFallbackOption | null>(() => {
    const activeHarness =
      composerMode === 'task' && activeTask
        ? activeTask.harness
        : composerMode === 'external' && selectedExternal
          ? selectedExternal.harness
          : null;
    const hostId =
      composerMode === 'task' && activeTask
        ? activeTask.hostId
        : composerMode === 'external' && selectedExternal
          ? selectedExternal.hostId
          : activeHost?.id;
    if (!activeHarness || !hostId) return null;

    const targetHost = hosts.find((h) => h.id === hostId) ?? activeHost;
    const quotaList = selectHostQuotasByHarness(quotas, hostId);
    const quotaByHarness = new Map(quotaList.map((d) => [d.quota.harness, d]));
    const labelMap: Record<HarnessKind, string> = {
      antigravity: 'Antigravity',
      droid: 'Droid',
      codex: 'Codex',
      claude: 'Claude Code',
      dsh: 'DSH',
      pty: 'Terminal',
    };
    const candidates: HarnessKind[] = ['antigravity', 'droid', 'codex', 'claude', 'dsh'];
    type ScoredCand = {
      harness: HarnessKind;
      model: string;
      effort: string;
      remainingPct: number;
      remainingBadge?: string;
      priority: number;
    };
    const scored: ScoredCand[] = [];
    candidates.forEach((h, idx) => {
      if (h === activeHarness) return;
      const cli = targetHost?.clis?.find((c) => c.kind === h);
      if (cli && cli.installed === false) return;
      const qDisp = quotaByHarness.get(h);
      if (qDisp?.exhausted) return;
      const cat = resolveHarnessModels(modelCatalogs, hostId, h);
      if (!cat.installed && cli?.installed !== true) return;
      const rem = qDisp?.effectiveRemainingPct ?? 50;
      scored.push({
        harness: h,
        model: cat.defaultModel,
        effort: cat.defaultEffort,
        remainingPct: rem,
        remainingBadge:
          qDisp && qDisp.effectiveRemainingPct !== null ? qDisp.shortBadgeText : undefined,
        priority: idx,
      });
    });
    if (scored.length === 0) return null;
    scored.sort((a, b) => {
      if (b.remainingPct !== a.remainingPct) return b.remainingPct - a.remainingPct;
      return a.priority - b.priority;
    });
    const best = scored[0]!;
    return {
      harness: best.harness,
      label: labelMap[best.harness] ?? best.harness,
      model: best.model,
      effort: best.effort,
      remainingBadge: best.remainingBadge,
      onSwitchAndContinue: async () => {
        if (composerMode === 'task' && activeTask) {
          await runPreflightAndSwitch({
            mode: 'task',
            intent: 'resume_interrupted',
            targetHarness: best.harness,
            targetModel: best.model,
            targetEffort: best.effort,
          });
        } else if (composerMode === 'external' && selectedExternal) {
          await runPreflightAndSwitch({
            mode: 'external',
            intent: 'resume_interrupted',
            targetHarness: best.harness,
            targetModel: best.model,
            targetEffort: best.effort,
          });
        }
      },
    };
  }, [
    activeHost,
    activeTask,
    composerMode,
    extPreview,
    externalTimelineBlocks,
    hosts,
    modelCatalogs,
    onRefreshDetail,
    onRefreshWorkspace,
    onTakeoverExternal,
    quotas,
    resumePerm,
    selectedExternal,
    showTransientNotice,
    taskTimelineBlocks,
  ]);

  // Derived active composer parameters across all 3 modes
  const currentHarness: HarnessKind =
    composerMode === 'task' && activeTask
      ? activeTask.harness
      : composerMode === 'external' && selectedExternal
        ? (stagedExternalSwitch?.targetHarness ?? selectedExternal.harness)
        : draftHarness;

  const currentChannelId: string | null =
    composerMode === 'task' && activeTask
      ? (activeTask.channelId ?? null)
      : composerMode === 'external'
        ? (stagedExternalSwitch?.targetChannelId ?? null)
        : draftChannelId;

  const currentModel =
    composerMode === 'task' && activeTask
      ? activeTask.model
      : composerMode === 'external'
        ? (stagedExternalSwitch?.targetModel || resumeModel)
        : draftModel;

  const currentEffort =
    composerMode === 'task' && activeTask
      ? activeTask.effort || 'high'
      : composerMode === 'external'
        ? (stagedExternalSwitch?.targetEffort || resumeEffort)
        : draftEffort;

  useEffect(() => {
    if (!optimisticTaskPerm) return;
    if (!activeTask || activeTask.id !== optimisticTaskPerm.taskId) {
      setOptimisticTaskPerm(null);
      return;
    }
    if (activeTask.permissionLevel === optimisticTaskPerm.level) {
      setOptimisticTaskPerm(null);
    }
  }, [activeTask?.id, activeTask?.permissionLevel, optimisticTaskPerm]);

  const currentPerm: PermissionLevel =
    composerMode === 'task' && activeTask
      ? optimisticTaskPerm && optimisticTaskPerm.taskId === activeTask.id
        ? optimisticTaskPerm.level
        : activeTask.permissionLevel
      : composerMode === 'external'
        ? resumePerm
        : draftPerm;

  const resolvedModelCatalog = useMemo(() => {
    if (currentChannelId) {
      return resolveChannelModels(
        modelChannels.find((c) => c.id === currentChannelId),
        currentModel,
      );
    }
    return resolveHarnessModels(modelCatalogs, activeHost?.id, currentHarness, currentModel);
  }, [currentChannelId, modelChannels, modelCatalogs, activeHost?.id, currentHarness, currentModel]);

  // Reset draftChannelId cleanly if the selected custom channel was deleted or disabled
  useEffect(() => {
    if (!draftChannelId) return;
    if (!modelChannels.some((c) => c.id === draftChannelId && c.enabled)) {
      setDraftChannelId(null);
    }
  }, [draftChannelId, modelChannels]);

  // Keep draftModel aligned when live catalogs arrive for the first time
  useEffect(() => {
    if (composerMode === 'new' && resolvedModelCatalog.models.length > 0) {
      if (!resolvedModelCatalog.models.some((m) => m.id === draftModel)) {
        setDraftModel(resolvedModelCatalog.defaultModel);
        setDraftEffort(resolvedModelCatalog.defaultEffort);
      }
    }
  }, [composerMode, resolvedModelCatalog.defaultModel, resolvedModelCatalog.defaultEffort, resolvedModelCatalog.models.length]);

  const mobileSessionSheetVisible = mobileSessionSheetOpen && Boolean(activeTask || selectedExternal);
  const currentExternal = extPreview?.item ?? selectedExternal;
  const externalOnline = currentExternal
    ? hosts.find((host) => host.id === currentExternal.hostId)?.online ?? extPreview?.online ?? true
    : false;
  const currentStatus = activeSessionItem?.lifecycleState === 'settled' || activeTask?.lifecycleState === 'settled'
    ? '已结案'
    : activeTask
      ? TASK_STATUS_LABEL[activeTask.status]
      : !externalOnline ? '离线' : currentExternal?.activeWriting ? '写入中' : '本地历史';
  const currentTps = (activeTask ? resolvedActiveSessionTps : externalSessionTps)?.currentTps;

  useBackDismiss(mobileSessionSheetVisible, () => setMobileSessionSheetOpen(false), 'mobile-session-sheet');

  useModalFocus({
    open: mobileSessionSheetVisible,
    containerRef: sessionSheetCardRef,
    onClose: () => setMobileSessionSheetOpen(false),
  });

  useEffect(() => {
    if (!mobileSessionSheetVisible) return;
    const detachBg = sessionSheetBackdropRef.current
      ? attachBackdropTouchLock(sessionSheetBackdropRef.current)
      : undefined;
    const detachCard = sessionSheetCardRef.current
      ? attachTouchScrollGuard(sessionSheetCardRef.current, { allowSelfVerticalScroll: true })
      : undefined;
    return () => {
      detachBg?.();
      detachCard?.();
    };
  }, [mobileSessionSheetVisible]);

  // Close mobile session sheet when switching threads
  useEffect(() => {
    setMobileSessionSheetOpen(false);
  }, [threadDraftKey]);

  const otherPendingApprovalTask = useMemo(() => {
    return (
      tasks.find(
        (t) =>
          (t.status === 'waiting_approval' || t.status === 'plan_review') &&
          t.id !== activeTask?.id,
      ) ?? null
    );
  }, [tasks, activeTask?.id]);

  function renderTimelineFilterBar() {
    const viewIcons: Record<TimelineViewMode, { icon: ReactNode; tip: string; short: string }> = {
      showAll: { icon: <LayersIcon size={13} />, tip: '全部消息', short: '全部' },
      hideSuccessful: { icon: <AlertCircleIcon size={13} />, tip: '仅看异常与待办', short: '异常' },
      hideAll: { icon: <EyeOffIcon size={13} />, tip: '隐藏工具过程', short: '精简' },
      zen: { icon: <LotusIcon size={13} />, tip: '禅意精简阅读', short: '禅意' },
    };
    const activeMeta = viewIcons[timelineMode] ?? viewIcons.showAll;
    return (
      <div className="v4-view-filter-wrap" ref={viewFilterRef}>
        <button
          type="button"
          className={`v4-header-ghost-btn v5-view-filter-trigger ${timelineMode !== 'showAll' ? 'is-active' : ''}`}
          aria-haspopup="menu"
          aria-expanded={viewFilterOpen}
          aria-label={`对话降噪视图：${activeMeta.tip}`}
          data-tip={`视图：${activeMeta.tip}（点击切换）`}
          onClick={() => setViewFilterOpen((v) => !v)}
        >
          {activeMeta.icon}
          {timelineMode !== 'showAll' && centerWidthBand === 'normal' && <span>{activeMeta.short}</span>}
        </button>
        {viewFilterOpen && (
          <div className="v4-view-filter-menu" role="menu" aria-label="对话降噪视图">
            {TIMELINE_VIEW_OPTIONS.map((opt) => {
              const meta = viewIcons[opt.id];
              const isActive = timelineMode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={isActive}
                  className={`v3-session-more-item ${isActive ? 'active' : ''}`}
                  onClick={() => {
                    handleChangeTimelineMode(opt.id);
                    setViewFilterOpen(false);
                  }}
                >
                  {meta.icon}
                  <span>{meta.tip}</span>
                  {isActive && <CheckIcon size={12} style={{ marginLeft: 'auto' }} />}
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  // Quietly sync live uncommitted Diff summary for the active task so desktop topbar Diff pill shows +add / -del.
  // Skip automatic full-diff pulls on mobile/touch viewports to prevent background payload & heap spikes on session click.
  useEffect(() => {
    if (!activeTask || !activeHost?.online || isMobileTouch) {
      setLiveDiffSummary(null);
      return;
    }
    const taskId = activeTask.id;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void tasksApi
        .diff(taskId)
        .then((res) => {
          if (cancelled) return;
          setLiveDiffSummary({
            taskId,
            files: Array.isArray(res.files) ? res.files.length : 0,
            add: res.totalAdditions ?? 0,
            del: res.totalDeletions ?? 0,
          });
        })
        .catch(() => {
          // keep quiet on transient offline/non-git repo errors
        });
    }, 240);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeTask?.id, activeTask?.status, checkpoints.length, activeHost?.online, isMobileTouch]);

  const handleDockDiffStatsChange = useCallback(
    (stats: { files: number; add: number; del: number } | null) => {
      const tid = activeTask?.id ?? null;
      if (!tid || !stats) {
        setLiveDiffSummary((prev) => (prev === null ? prev : null));
        return;
      }
      setLiveDiffSummary((prev) =>
        prev &&
        prev.taskId === tid &&
        prev.files === stats.files &&
        prev.add === stats.add &&
        prev.del === stats.del
          ? prev
          : { taskId: tid, ...stats },
      );
    },
    [activeTask?.id],
  );

  const activeDiffSummary =
    activeTask && liveDiffSummary?.taskId === activeTask.id ? liveDiffSummary : null;

  useEffect(() => {
    if (inspectorOpen && !isMobileDockViewport && typeof window !== 'undefined' && window.innerWidth < 1260) {
      onCollapseSidebarForInspector?.();
    }
  }, [inspectorOpen, isMobileDockViewport, onCollapseSidebarForInspector]);

  useEffect(() => {
    if (!activeTask || activeTask.status !== 'plan_review') {
      setInlinePlanPreview(null);
      return;
    }
    let cancelled = false;
    tasksApi
      .getPlan(activeTask.id)
      .then((res) => {
        if (cancelled) return;
        setInlinePlanPreview({
          taskId: activeTask.id,
          feedbackNote: res.plan?.feedbackNote ?? null,
          steps: (res.plan?.steps ?? []).map((s) => ({
            role: s.role,
            goal: s.goal,
          })),
        });
      })
      .catch(() => {
        if (!cancelled) {
          setInlinePlanPreview({ taskId: activeTask.id, feedbackNote: null, steps: [] });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeTask?.id, activeTask?.status]);

  function renderDockSegTrigger() {
    // Avoid duplicating the 3-button Inspector switcher right beside the open Dock's own tab bar
    if (inspectorOpen && !isMobileTouch) {
      return null;
    }
    const toggleTab = (tab: InspectorTab) => {
      if (inspectorOpen && inspectorTab === tab) {
        setInspectorOpen(false);
      } else {
        setInspectorTab(tab);
        setInspectorOpen(true);
      }
    };
    const hasDiffStats = Boolean(
      activeDiffSummary &&
        (activeDiffSummary.files > 0 || activeDiffSummary.add > 0 || activeDiffSummary.del > 0),
    );
    return (
      <div className="v5-top-icon-seg" role="group" aria-label="右侧检视面板">
        <button
          type="button"
          className={`v5-seg-icon-btn ${inspectorOpen && inspectorTab === 'files' ? 'active' : ''}`}
          aria-pressed={inspectorOpen && inspectorTab === 'files'}
          aria-label="文件目录"
          data-tip="文件目录"
          data-kbd="⌘\"
          onClick={() => toggleTab('files')}
        >
          <FolderIcon size={13} />
        </button>
        <button
          type="button"
          className={`v5-seg-icon-btn ${hasDiffStats ? 'v5-topbar-diff-pill' : ''} ${inspectorOpen && inspectorTab === 'diff' ? 'active' : ''}`}
          aria-pressed={inspectorOpen && inspectorTab === 'diff'}
          aria-label={
            hasDiffStats && activeDiffSummary
              ? `代码 Diff 检视（${activeDiffSummary.files} 文件，+${activeDiffSummary.add} -${activeDiffSummary.del}）`
              : '代码 Diff 检视'
          }
          data-tip={
            hasDiffStats && activeDiffSummary
              ? `展开 Diff 检视（${activeDiffSummary.files} 文件）`
              : '展开 Diff 检视'
          }
          data-kbd="⌘\"
          onClick={() => toggleTab('diff')}
        >
          <DiffIcon size={13} />
          {hasDiffStats && activeDiffSummary && (
            <span className="v5-topbar-diff-counts mono">
              <span className="add">+{activeDiffSummary.add}</span>
              <span className="del">-{activeDiffSummary.del}</span>
            </span>
          )}
        </button>
        <button
          type="button"
          className={`v5-seg-icon-btn ${inspectorOpen && inspectorTab === 'terminal' ? 'active' : ''}`}
          aria-pressed={inspectorOpen && inspectorTab === 'terminal'}
          aria-label="宿主机终端"
          data-tip="宿主机终端"
          data-kbd="⌃J"
          onClick={() => toggleTab('terminal')}
        >
          <TerminalIcon size={13} />
        </button>
      </div>
    );
  }

  function renderMobileAttentionStrip() {
    if (!isMobileTouch) return null;
    if (composerMode === 'task' && activeTask?.status === 'plan_review' && onOpenPlanApproval) {
      return (
        <button
          type="button"
          className="v5-mobile-attention-strip is-plan-review"
          onClick={onOpenPlanApproval}
          aria-label="审阅并确认当前任务的执行计划"
        >
          <span className="v5-attn-left">
            <ShieldAlertIcon size={14} className="v5-attn-ic" />
            <span className="v5-attn-title">经理执行计划待确认 · 点击审阅并派发</span>
          </span>
          <span className="v5-attn-go" aria-hidden="true">
            <ArrowRightIcon size={13} />
          </span>
        </button>
      );
    }
    if (!otherPendingApprovalTask) return null;
    return (
      <button
        type="button"
        className="v5-mobile-attention-strip"
        onClick={() => onSelectSession({ kind: 'task', id: otherPendingApprovalTask.id })}
        aria-label={`跳转处理待审批会话：${otherPendingApprovalTask.title}`}
      >
        <span className="v5-attn-left">
          <ShieldAlertIcon size={14} className="v5-attn-ic" />
          <span className="v5-attn-title">{otherPendingApprovalTask.title}</span>
        </span>
        <span className="v5-attn-go" aria-hidden="true">
          <ArrowRightIcon size={13} />
        </span>
      </button>
    );
  }

  function renderMobileSessionBar(opts: {
    title: string;
    harness: HarnessKind;
    repoLabel?: string;
    branchLabel?: string | null;
    statusTone?: 'accent' | 'amber' | 'green' | 'red' | 'muted';
    sessionTps?: ModelTpsSnapshot | null;
  }) {
    return (
      <header className="cc-session-bar v5-mobile-single-bar">
        <button
          type="button"
          className={`v5-mob-title-trigger ${mobileSessionSheetOpen ? 'open' : ''}`}
          aria-haspopup="dialog"
          aria-expanded={mobileSessionSheetOpen}
          onClick={() => setMobileSessionSheetOpen((v) => !v)}
        >
          <span className="v5-mob-title-row">
            <span className="v5-mob-title-text">{opts.title}</span>
            {mobileSessionSheetOpen ? (
              <ChevronUpIcon size={13} className="v5-mob-title-chev" />
            ) : (
              <ChevronDownIcon size={13} className="v5-mob-title-chev" />
            )}
          </span>
          <span className="v5-mob-sub-row">
            {opts.statusTone && opts.statusTone !== 'muted' && (
              <span className={`v4-status-dot tone-${opts.statusTone}`} />
            )}
            <span className="v5-status-dot-text">{currentStatus}</span>
            <V5HarnessBadge harness={opts.harness} size="xs" />
            {opts.sessionTps && (opts.sessionTps.currentTps ?? 0) > 0 && (
              <span
                className={`v5-mob-tps mono ${
                  opts.sessionTps.phase === 'streaming'
                    ? 'is-streaming'
                    : opts.sessionTps.phase === 'waiting' || opts.sessionTps.phase === 'tool'
                      ? 'is-active'
                      : ''
                }`}
              >
                TPS {formatTpsNumber(opts.sessionTps.currentTps)}
              </span>
            )}
            {opts.repoLabel && (
              <span className="v5-mob-meta mono">
                <span>{opts.repoLabel}</span>
              </span>
            )}
            {opts.branchLabel && (
              <span className="v5-mob-meta mono">
                <GitBranchIcon size={10} style={{ flexShrink: 0 }} />
                <span>{opts.branchLabel}</span>
              </span>
            )}
          </span>
        </button>
        <div className="v5-mob-bar-right">
          {onOpenJumpPalette && (
            <button
              type="button"
              className="v5-mob-icon-btn"
              aria-label="快速跳转会话、文件或命令"
              title="快速跳转"
              onClick={onOpenJumpPalette}
            >
              <SearchIcon size={16} />
            </button>
          )}
          <button
            type="button"
            className={`v5-mob-icon-btn ${inspectorOpen ? 'active' : ''}`}
            aria-label="展开右侧检视面板"
            aria-pressed={inspectorOpen}
            onClick={() => setInspectorOpen((v) => !v)}
          >
            <PanelRightIcon size={17} />
          </button>
          <button
            type="button"
            className="v5-mob-icon-btn"
            aria-label="新建会话"
            onClick={() => {
              const inheritPid =
                activeTask && activeTaskProject && !isScratchChatProject(activeTaskProject)
                  ? activeTaskProject.id
                  : activeExternalProject?.id ?? null;
              onOpenNewTask(inheritPid);
            }}
          >
            <NewChatIcon size={16} />
          </button>
        </div>
      </header>
    );
  }

  useEffect(() => {
    const el = centerPaneRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const syncBand = (w: number) => {
      const next: 'normal' | 'compact' | 'tight' =
        w > 0 && w < 580 ? 'tight' : w > 0 && w < 760 ? 'compact' : 'normal';
      setCenterWidthBand((cur) => (cur === next ? cur : next));
    };
    syncBand(el.getBoundingClientRect().width);
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect) syncBand(rect.width);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Anchor Dharma wooden fish to bottom-right of the CENTER pane (never floating over Right Inspector Dock),
  // lifting cleanly above the composer whenever center pane width cannot comfortably hold both the 752px composer pod and the monk.
  useEffect(() => {
    const targetEl = centerPaneRef.current ?? workspaceRef.current;
    if (!targetEl) return;
    const syncCorner = (w: number) => {
      let next: 'bottom-right' | 'tight-corner' | 'lifted' = 'bottom-right';
      if (w > 0 && w < 1030) {
        next = 'lifted';
      } else if (w >= 1030 && w < 1150) {
        next = 'tight-corner';
      }
      setDharmaCornerMode((cur) => (cur === next ? cur : next));
    };
    syncCorner(targetEl.getBoundingClientRect().width);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect) syncCorner(rect.width);
    });
    ro.observe(targetEl);
    return () => ro.disconnect();
  }, [inspectorOpen]);

  // Measure live composer area height for narrow/mobile lifted Dharma wooden fish placement
  useEffect(() => {
    const wsEl = workspaceRef.current;
    const cpEl = centerPaneRef.current;
    const compEl = composerAreaRef.current;
    if (!isDharmaLight || !compEl || (!wsEl && !cpEl)) return;
    const syncComposerH = () => {
      const h = Math.round(compEl.getBoundingClientRect().height);
      if (h > 0) {
        wsEl?.style.setProperty('--dharma-composer-h', `${h}px`);
        cpEl?.style.setProperty('--dharma-composer-h', `${h}px`);
      }
    };
    syncComposerH();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(syncComposerH);
    ro.observe(compEl);
    return () => {
      ro.disconnect();
      wsEl?.style.removeProperty('--dharma-composer-h');
      cpEl?.style.removeProperty('--dharma-composer-h');
    };
  }, [isDharmaLight]);

  const workspaceStyle = useMemo<CSSProperties | undefined>(() => {
    if (!inspectorOpen) return undefined;
    return {
      '--cc-dock-w': dockWide
        ? 'clamp(300px, 50%, min(840px, calc(100% - 420px)))'
        : `clamp(300px, ${dockWidth}px, calc(100% - 420px))`,
    } as CSSProperties;
  }, [inspectorOpen, dockWide, dockWidth]);

  return (
    <div
      ref={workspaceRef}
      className={`cc-ide-workspace ${inspectorOpen ? '' : 'dock-collapsed'}`}
      style={workspaceStyle}
    >
      {/* CENTER COLUMN: Unified Session Header + Rich Markdown Feed + Full Bottom Composer */}
      <section
        ref={centerPaneRef}
        className={`cc-center-pane${centerWidthBand !== 'normal' ? ' is-pane-compact' : ''}${centerWidthBand === 'tight' ? ' is-pane-tight' : ''}`}
      >
        {isDharmaLight && (
          <DharmaLotusBuddhaBackdrop variant={dharmaVariant} emphasized={composerMode === 'new'} />
        )}
        {authExpiredNotice && (
          <div style={{ padding: '8px 14px 0' }}>
            <Banner
              tone="error"
              action={
                onRelogin ? (
                  <Button type="button" size="sm" variant="primary" onClick={onRelogin}>
                    重新登录
                  </Button>
                ) : undefined
              }
            >
              登录会话已过期，部分操作将被拒绝；请重新登录后继续使用。
            </Banner>
          </div>
        )}
        {workspaceError && (
          <div style={{ padding: '8px 14px 0' }}>
            <Banner
              tone="error"
              action={
                <Button type="button" size="sm" onClick={() => void onRefreshWorkspace()}>
                  重试同步
                </Button>
              }
            >
              {workspaceError}
            </Banner>
          </div>
        )}
        {wsSnapshot?.degraded && (
          <div className="v3-net-banner offline" role="status" aria-live="polite">
            <span>
              {typeof navigator !== 'undefined' && navigator.onLine === false
                ? '设备当前似乎处于离线状态，恢复联网后将自动重连（草稿已落盘保护）'
                : `与云端连接中断，正在自动重连${wsSnapshot.attempt > 0 ? `（第 ${wsSnapshot.attempt} 次尝试）` : ''}（草稿已落盘保护）`}
            </span>
            {onForceReconnectWs && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={wsSnapshot.phase === 'connecting'}
                onClick={onForceReconnectWs}
              >
                {wsSnapshot.phase === 'connecting' ? '重连中…' : '立即重连'}
              </Button>
            )}
          </div>
        )}

        {composerMode === 'task' && activeTask ? (
          <>
            {isMobileTouch ? (
              <>
                {renderMobileSessionBar({
                  title: activeTask.title,
                  harness: activeTask.harness,
                  repoLabel: activeTaskProject?.name || undefined,
                  branchLabel: activeTask.branchName,
                  sessionTps: resolvedActiveSessionTps,
                  statusTone:
                    activeTask.status === 'waiting_approval' || activeTask.status === 'plan_review'
                      ? 'amber'
                      : activeTask.status === 'running'
                        ? 'accent'
                        : activeTask.status === 'completed'
                          ? 'green'
                          : activeTask.status === 'failed'
                            ? 'red'
                            : 'muted',
                })}
                {renderMobileAttentionStrip()}
              </>
            ) : (
            <header className="cc-session-bar">
              <div className="cc-session-bar-left">
                <V5HarnessBadge harness={activeTask.harness} size="md" />
                {editingHeaderTitle ? (
                  <input
                    className="v3-session-title-input"
                    value={headerTitleDraft}
                    autoFocus
                    maxLength={160}
                    onChange={(e) => setHeaderTitleDraft(e.target.value)}
                    onBlur={() => {
                      if (headerRenameSkipBlurRef.current) {
                        headerRenameSkipBlurRef.current = false;
                        return;
                      }
                      const next = headerTitleDraft.trim();
                      setEditingHeaderTitle(false);
                      if (next && next !== activeTask.title) {
                        onRenameSession?.(
                          {
                            kind: 'task',
                            id: activeTask.id,
                            key: `task:${activeTask.id}`,
                            title: activeTask.title,
                          },
                          next,
                        );
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        headerRenameSkipBlurRef.current = true;
                        const next = headerTitleDraft.trim();
                        setEditingHeaderTitle(false);
                        if (next && next !== activeTask.title) {
                          onRenameSession?.(
                            {
                              kind: 'task',
                              id: activeTask.id,
                              key: `task:${activeTask.id}`,
                              title: activeTask.title,
                            },
                            next,
                          );
                        }
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        headerRenameSkipBlurRef.current = true;
                        setEditingHeaderTitle(false);
                      }
                    }}
                  />
                ) : (
                  <div className="v3-session-title-wrap">
                    <h1
                      className="cc-session-title"
                      title={`${activeTask.title}（双击重命名）`}
                      onDoubleClick={() => {
                        if (!onRenameSession) return;
                        setHeaderTitleDraft(activeTask.title);
                        setEditingHeaderTitle(true);
                      }}
                    >
                      {activeTask.title}
                    </h1>
                    {onRenameSession && (
                      <button
                        type="button"
                        className="v3-title-edit-btn"
                        title="重命名会话"
                        aria-label="重命名会话"
                        onClick={() => {
                          setHeaderTitleDraft(activeTask.title);
                          setEditingHeaderTitle(true);
                        }}
                      >
                        <EditPenIcon size={12} />
                      </button>
                    )}
                  </div>
                )}
                {(activeTask.worktreePath || activeTaskProject?.repoPath) && (
                  <button
                    type="button"
                    className="cc-path-pill mono"
                    title={activeTask.worktreePath || activeTaskProject?.repoPath || '工作区目录'}
                    onClick={() => {
                      setInspectorOpen(true);
                      setInspectorTab('files');
                    }}
                  >
                    <FolderIcon size={12} />
                    <span>
                      {activeTaskProject?.name || '工作区'}
                      {activeTask.branchName ? ` · ${activeTask.branchName}` : ''}
                    </span>
                  </button>
                )}
                {(() => {
                  const forkedFrom = (
                    activeTask.sourceRef as { forkedFrom?: { taskId?: string; title?: string } } | undefined
                  )?.forkedFrom;
                  if (!forkedFrom?.taskId) return null;
                  return (
                    <button
                      type="button"
                      className="v3-fork-origin-pill"
                      title={`点击跳转到源会话：${forkedFrom.title || forkedFrom.taskId}`}
                      onClick={() => onSelectSession({ kind: 'task', id: forkedFrom.taskId! })}
                    >
                      <GitForkIcon size={11} />
                      <span>分叉自 {(forkedFrom.title || forkedFrom.taskId).slice(0, 22)}</span>
                    </button>
                  );
                })()}
                <span
                  className={`v5-status-dot-pill tone-${
                    activeTask.status === 'waiting_approval' || activeTask.status === 'plan_review'
                      ? 'amber'
                      : activeTask.status === 'running'
                        ? 'accent'
                        : activeTask.status === 'completed'
                          ? 'green'
                          : activeTask.status === 'failed'
                            ? 'red'
                            : 'muted'
                  }`}
                  data-tip={`状态：${currentStatus}`}
                  aria-label={`状态：${currentStatus}`}
                >
                  <span className="v4-status-dot" />
                  <span className="v5-status-dot-text">
                    {currentStatus}
                  </span>
                </span>
                <ModelTpsBadge
                  tps={resolvedActiveSessionTps}
                  alwaysVisible
                  showLabel
                  compact={centerWidthBand !== 'normal'}
                />
                {codexLockState === 'released' && (
                  <span
                    className="v4-lock-released-pill"
                    data-tip="已释放宿主机 Codex 写入锁：可直接在本地 Codex Desktop 继续对话；在此发消息将自动重新接管"
                  >
                    <UnlockIcon size={11} />
                    <span>已交还本地</span>
                  </span>
                )}
                {activeTask.channelId && (
                  <Badge tone="purple">
                    {modelChannels.find((c) => c.id === activeTask.channelId)?.name ??
                      `自定义渠道`}
                  </Badge>
                )}
              </div>
              <div className="cc-session-bar-right">
                {codexLockState === 'held_idle' && (
                  <button
                    type="button"
                    className="v4-header-ghost-btn v4-release-lock-btn"
                    disabled={releasingLock}
                    title="释放宿主机 Codex 写入锁，立即在本地 Codex Desktop 继续（空闲 90 秒也会自动释放）"
                    aria-label="释放 Codex 本地会话锁"
                    onClick={() => void handleReleaseCodexLock()}
                  >
                    <UnlockIcon size={12} />
                    <span>{releasingLock ? '释放中…' : '交还本地'}</span>
                  </button>
                )}
                {checkpoints.length > 0 && centerWidthBand === 'normal' && (
                  <button
                    type="button"
                    className="v4-header-ghost-btn v5-cp-icon-btn mono"
                    data-tip={`检查点与原子回退 (${checkpoints.length})`}
                    aria-label="打开检查点与原子回退 (Rewind)"
                    onClick={() => {
                      setInspectorOpen(true);
                      setInspectorTab('diff');
                      setRewindRequestSeq((n) => n + 1);
                    }}
                  >
                    <RewindIcon size={13} />
                    <span>{checkpoints.length}</span>
                  </button>
                )}
                {turnDirectoryEntries.length > 0 && (
                  <button
                    type="button"
                    className={`v4-header-ghost-btn mono ${turnDirectoryOpen ? 'is-active' : ''}`}
                    data-tip={`提问历史目录（共 ${turnDirectoryEntries.length} 轮，点击一键跳转或复用提问）`}
                    aria-label={`打开提问历史目录（共 ${turnDirectoryEntries.length} 轮）`}
                    onClick={() => setTurnDirectoryOpen(true)}
                  >
                    <ClockIcon size={12} />
                    <span>{centerWidthBand === 'tight' ? turnDirectoryEntries.length : `提问 ${turnDirectoryEntries.length}`}</span>
                  </button>
                )}
                {supervisorWakeCount > 0 && (
                  <button
                    type="button"
                    className={`v4-header-ghost-btn mono ${supervisorSheetOpen ? 'is-active' : ''}`}
                    data-tip={`查看已从主对话流剥离的独立督导巡检记录（${supervisorWakeCount} 次）`}
                    aria-label={`查看独立督导巡检记录（${supervisorWakeCount} 次）`}
                    onClick={() => setSupervisorSheetOpen(true)}
                  >
                    <ShieldIcon size={12} />
                    {centerWidthBand === 'normal' ? (
                      <span>督导 {supervisorWakeCount}</span>
                    ) : (
                      <span>{supervisorWakeCount}</span>
                    )}
                  </button>
                )}
                {activeTask.watchdogEnabled && (
                  <button
                    type="button"
                    className="v4-header-ghost-btn cc-watchdog-toggle-btn is-active"
                    disabled={togglingWatchdog}
                    aria-pressed={true}
                    data-tip="云端 24h 防停守护已开启（每 3 分钟巡检，点击关闭）"
                    aria-label="关闭云端防停守护"
                    onClick={() => void handleToggleTaskWatchdog()}
                  >
                    <ShieldIcon size={12} />
                    {centerWidthBand === 'normal' && <span>守护中</span>}
                  </button>
                )}
                {renderTimelineFilterBar()}
                {onOpenPlanApproval && activeTask.status === 'plan_review' && (
                  <Button type="button" size="sm" variant="primary" onClick={onOpenPlanApproval}>
                    确认计划
                  </Button>
                )}
                {activeSessionItem &&
                  !activeSessionItem.isResident &&
                  onToggleSettleSession &&
                  (activeTask.status === 'review' ||
                    activeTask.status === 'completed' ||
                    activeSessionItem.lifecycleState === 'settled') && (
                    <button
                      type="button"
                      className={`v4-header-ghost-btn v5-topbar-settle-btn ${activeSessionItem.lifecycleState === 'settled' ? 'is-settled' : ''}`}
                      data-tip={
                        activeSessionItem.lifecycleState === 'settled'
                          ? '恢复到活跃列表 (5s 可 ⌘Z 撤销)'
                          : '审阅完成，一键结案归档 (5s 可 ⌘Z 撤销)'
                      }
                      aria-label={activeSessionItem.lifecycleState === 'settled' ? '恢复到活跃' : '结案归档'}
                      onClick={() => onToggleSettleSession(activeSessionItem)}
                    >
                      {activeSessionItem.lifecycleState === 'settled' ? (
                        <>
                          <ReplyIcon size={12} />
                          <span>恢复</span>
                        </>
                      ) : (
                        <>
                          <CheckIcon size={12} />
                          <span>结案</span>
                        </>
                      )}
                    </button>
                  )}
                {renderDockSegTrigger()}
                <div className="v3-session-more-wrap" ref={headerMoreRef}>
                  <button
                    type="button"
                    className={`v3-session-more-btn ${headerMoreOpen ? 'active' : ''}`}
                    data-tip="更多会话操作"
                    aria-label="更多会话操作"
                    aria-expanded={headerMoreOpen}
                    onClick={() => setHeaderMoreOpen((v) => !v)}
                  >
                    <MoreHorizontalIcon size={15} />
                  </button>
                  {headerMoreOpen && (
                    <div className="v3-session-more-menu" role="menu">
                      {activeSessionItem?.isResident && <ResidentLifecycleHint />}
                      {!(activeTask.status === 'cancelled' && !activeTask.watchdogEnabled) && (
                        <button
                          type="button"
                          className="v3-session-more-item"
                          role="menuitem"
                          disabled={togglingWatchdog}
                          onClick={() => {
                            setHeaderMoreOpen(false);
                            void handleToggleTaskWatchdog();
                          }}
                        >
                          <ShieldIcon size={13} />
                          <span>{activeTask.watchdogEnabled ? '关闭 24h 防停守护' : '开启 24h 防停守护'}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="v3-session-more-item"
                        role="menuitem"
                        onClick={() => {
                          setHeaderMoreOpen(false);
                          composerApiRef.current?.openGoalEditor();
                        }}
                      >
                        <EditPenIcon size={13} />
                        <span>{activeTask.description?.trim() ? '编辑会话目标' : '设置会话目标'}</span>
                      </button>
                      {onRenameSession && (
                        <button
                          type="button"
                          className="v3-session-more-item"
                          role="menuitem"
                          onClick={() => {
                            setHeaderMoreOpen(false);
                            setHeaderTitleDraft(activeTask.title);
                            setEditingHeaderTitle(true);
                          }}
                        >
                          <EditPenIcon size={13} />
                          <span>重命名会话</span>
                        </button>
                      )}
                      {activeSessionItem && onTogglePinSession && (
                        <button
                          type="button"
                          className="v3-session-more-item"
                          role="menuitem"
                          {...lifecycleControls.pin}
                          onClick={() => {
                            setHeaderMoreOpen(false);
                            onTogglePinSession(activeSessionItem);
                          }}
                        >
                          <PinIcon size={13} filled={activeSessionItem.pinned} />
                          <span>{activeSessionItem.pinned ? '取消置顶' : '置顶会话'}</span>
                        </button>
                      )}
                      {activeSessionItem &&
                        onSnoozeSession &&
                        activeSessionItem.lifecycleState !== 'settled' && (
                          <button
                            type="button"
                            className="v3-session-more-item"
                            role="menuitem"
                            onClick={() => {
                              setHeaderMoreOpen(false);
                              const isSnoozed =
                                activeSessionItem.snoozedUntil != null &&
                                (activeSessionItem.snoozedUntil === 0 ||
                                  activeSessionItem.snoozedUntil > Date.now());
                              onSnoozeSession(
                                activeSessionItem,
                                isSnoozed ? null : Date.now() + 60 * 60 * 1000,
                              );
                            }}
                          >
                            <ClockIcon size={13} />
                            <span>
                              {activeSessionItem.snoozedUntil != null &&
                              (activeSessionItem.snoozedUntil === 0 ||
                                activeSessionItem.snoozedUntil > Date.now())
                                ? '取消延后提醒'
                                : '延后提醒 1 小时'}
                            </span>
                          </button>
                        )}
                      {activeSessionItem && onToggleSettleSession && (
                        <button
                          type="button"
                          className="v3-session-more-item"
                          role="menuitem"
                          {...lifecycleControls.settle}
                          onClick={() => {
                            setHeaderMoreOpen(false);
                            onToggleSettleSession(activeSessionItem);
                          }}
                        >
                          {activeSessionItem.lifecycleState === 'settled' ? (
                            <ReplyIcon size={13} />
                          ) : (
                            <CheckIcon size={13} />
                          )}
                          <span>
                            {activeSessionItem.lifecycleState === 'settled' ? '恢复到活跃' : '结案归档'}
                          </span>
                        </button>
                      )}
                      {(codexLockState === 'held_idle' || codexLockState === 'held_running') && (
                        <button
                          type="button"
                          className="v3-session-more-item"
                          role="menuitem"
                          disabled={releasingLock || codexLockState === 'held_running'}
                          title={
                            codexLockState === 'held_running'
                              ? '当前回复正在生成中，请先中断后再释放锁'
                              : '释放宿主机 Codex 写锁，立即在本地 Codex Desktop 继续'
                          }
                          onClick={() => {
                            setHeaderMoreOpen(false);
                            void handleReleaseCodexLock();
                          }}
                        >
                          <UnlockIcon size={13} />
                          <span>
                            {codexLockState === 'held_running'
                              ? '释放会话锁（生成中不可用）'
                              : '释放会话锁（交还本地 Codex）'}
                          </span>
                        </button>
                      )}
                      {(onRenameSession || (activeSessionItem && (onTogglePinSession || onToggleSettleSession))) && (
                        <div className="v3-session-more-sep" />
                      )}
                      <button
                        type="button"
                        className="v3-session-more-item"
                        role="menuitem"
                        onClick={() => {
                          setHeaderMoreOpen(false);
                          setTimelineFindOpen(true);
                        }}
                      >
                        <SearchIcon size={13} />
                        <span>在对话中搜索</span>
                        <span className="v3-kbd">⌘F</span>
                      </button>
                      <button
                        type="button"
                        className="v3-session-more-item"
                        role="menuitem"
                        onClick={() => {
                          setHeaderMoreOpen(false);
                          composerApiRef.current?.openModelPicker();
                        }}
                      >
                        <LayersIcon size={13} />
                        <span>切换执行器 / 模型</span>
                        <span className="v3-kbd">⌘⇧M</span>
                      </button>
                      <button
                        type="button"
                        className="v3-session-more-item"
                        role="menuitem"
                        onClick={() => {
                          setHeaderMoreOpen(false);
                          setInspectorOpen(true);
                          setInspectorTab('diff');
                          setRewindRequestSeq((n) => n + 1);
                        }}
                      >
                        <RewindIcon size={13} />
                        <span>检查点与回退 Rewind{checkpoints.length > 0 ? ` (${checkpoints.length})` : ''}</span>
                      </button>
                      <button
                        type="button"
                        className="v3-session-more-item"
                        role="menuitem"
                        onClick={() => {
                          setHeaderMoreOpen(false);
                          onOpenDiffReview();
                        }}
                      >
                        <FileTextIcon size={13} />
                        <span>完整 Diff 审查与 PR</span>
                      </button>
                      <button
                        type="button"
                        className="v3-session-more-item"
                        role="menuitem"
                        onClick={() => {
                          setHeaderMoreOpen(false);
                          handleExportMarkdown();
                        }}
                      >
                        <FileTextIcon size={13} />
                        <span>导出会话 Markdown</span>
                      </button>
                      {onOpenPlanApproval && activeTask.teamTemplateId && (
                        <button
                          type="button"
                          className="v3-session-more-item"
                          role="menuitem"
                          onClick={() => {
                            setHeaderMoreOpen(false);
                            onOpenPlanApproval();
                          }}
                        >
                          <LayersIcon size={13} />
                          <span>经理执行计划</span>
                        </button>
                      )}
                      {onOpenTimeline && (
                        <button
                          type="button"
                          className="v3-session-more-item"
                          role="menuitem"
                          onClick={() => {
                            setHeaderMoreOpen(false);
                            onOpenTimeline();
                          }}
                        >
                          <TerminalIcon size={13} />
                          <span>任务时间线与监督者</span>
                        </button>
                      )}
                      <div className="v3-session-more-sep" />
                      <button
                        type="button"
                        className="v3-session-more-item"
                        role="menuitem"
                        onClick={() => {
                          setHeaderMoreOpen(false);
                          setInspectorOpen((v) => !v);
                        }}
                      >
                        <PanelRightIcon size={13} />
                        <span>{inspectorOpen ? '收起右侧面板' : '展开右侧面板'}</span>
                        <span className="v3-kbd">⌘\</span>
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </header>
            )}

            {activeTask && worktreeProgressByTask[activeTask.id]?.requiresApproval && (() => {
              const prog = worktreeProgressByTask[activeTask.id]!;
              const fullHash = prog.setupHash ?? '';
              const isApproving = approvingSetupTaskId === activeTask.id;
              return (
                <div className="v3-setup-gate-banner v3-security-surface" data-security-surface="true">
                  <span style={{ minWidth: 0, overflowWrap: 'anywhere', flex: '1 1 180px' }}>
                    {prog.message}
                    {fullHash && (
                      <button
                        type="button"
                        className="cc-mini-btn mono"
                        style={{ marginLeft: 6, fontSize: 10.5 }}
                        title={`点击复制完整 SHA-256：${fullHash}`}
                        onClick={() => {
                          void copyTextToClipboard(fullHash).then((ok) => {
                            showTransientNotice(ok ? `已复制完整 SHA-256：${fullHash.slice(0, 16)}…` : '复制 SHA-256 失败');
                          });
                        }}
                      >
                        SHA-256 {fullHash.slice(0, 12)}…（点击复制全文）
                      </button>
                    )}
                  </span>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {fullHash && (
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        loading={isApproving}
                        loadingLabel="批准中…"
                        disabled={isApproving}
                        onClick={async () => {
                          setApprovingSetupTaskId(activeTask.id);
                          try {
                            await projectsApi.approveWorktreeSetup(activeTask.projectId, fullHash);
                            onClearWorktreeProgress?.(activeTask.id);
                            showTransientNotice('已批准该仓库 Worktree Setup 脚本 SHA-256 哈希');
                          } catch (err) {
                            setError(formatUiError(err, '批准 Setup 脚本失败'));
                          } finally {
                            setApprovingSetupTaskId(null);
                          }
                        }}
                      >
                        批准脚本哈希
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={isApproving}
                      onClick={() => onClearWorktreeProgress?.(activeTask.id)}
                    >
                      忽略
                    </Button>
                  </div>
                </div>
              );
            })()}

            {(() => {
              const activeContract = matchedDetail?.handoffOverview?.asSource?.find(
                (c) =>
                  c.status === 'delivery_failed' ||
                  c.status === 'dispatching' ||
                  c.status === 'armed' ||
                  c.status === 'in_review' ||
                  c.status === 'approved' ||
                  c.status === 'disposed' ||
                  c.status === 'escalated',
              );
              const reviewerContract = matchedDetail?.handoffOverview?.asReviewer?.find(
                (c) => c.status === 'in_review',
              );
              if (!activeContract && !reviewerContract) return null;
              const c = activeContract ?? reviewerContract!;
              const isReviewerView = !activeContract && Boolean(reviewerContract);
              const peerId = isReviewerView ? c.sourceTaskId : c.reviewerTaskId;
              const peerTitle = isReviewerView
                ? c.sourceTitle || c.sourceTaskId
                : c.reviewerTitle || c.reviewerTaskId;
              const statusLabel =
                c.status === 'delivery_failed'
                  ? `送审失败（已完成 ${c.currentRound}/${c.maxRounds} 轮）：${c.deliveryError || '验收会话未收到请求'}`
                  : c.status === 'dispatching' ? '正在投递验收请求…'
                  : c.status === 'approved' && c.pendingApprovalId
                    ? '验收已通过，等待人工确认提交、合并、推送及部署'
                    : c.status === 'armed'
                  ? `已挂载完工自动验收契约（上限 ${c.maxRounds} 轮）`
                  : c.status === 'in_review'
                    ? isReviewerView
                      ? `正在独立验收源任务（第 ${c.currentRound}/${c.maxRounds} 轮）`
                      : `已移交独立验收中（第 ${c.currentRound}/${c.maxRounds} 轮）`
                    : c.status === 'disposed'
                      ? `验收已通过并完成自动处置（${c.disposalPolicy}）`
                      : c.status === 'escalated'
                        ? `跨会话验收已触发熔断升级（${c.currentRound}/${c.maxRounds} 轮）`
                        : '跨会话验收已通过（待人工确认）';
              const toneClass =
                c.status === 'disposed'
                  ? 'is-disposed'
                  : c.status === 'escalated'
                    ? 'is-escalated'
                    : 'is-active';

              return (
                <div className={`v3-handoff-contract-bar ${toneClass}`} role="status">
                  <div className="v3-handoff-contract-info">
                    <span className="v3-handoff-contract-badge">⇄ 跨会话验收</span>
                    <span className="v3-handoff-contract-status">{statusLabel}</span>
                    {peerId && (
                      <button
                        type="button"
                        className="v3-handoff-peer-link"
                        onClick={() => onSelectSession({ kind: 'task', id: peerId })}
                      >
                        {isReviewerView ? `源会话：「${peerTitle}」→` : `验收会话：「${peerTitle}」→`}
                      </button>
                    )}
                  </div>
                  {!isReviewerView && c.status === 'delivery_failed' && (
                    <button
                      type="button"
                      className="v3-mini-btn"
                      onClick={async () => {
                        try {
                          await tasksApi.createHandoffContract(activeTask.id, {
                            retryContractId: c.id, reviewerTaskId: c.reviewerTaskId, triggerMode: 'immediate',
                          });
                          await onRefreshDetail();
                        } catch (err) {
                          setError(formatUiError(err, '重试送审失败'));
                        }
                      }}
                    >
                      重试送审
                    </button>
                  )}
                  {!isReviewerView && (c.status === 'armed' || c.status === 'in_review') && (
                    <button
                      type="button"
                      className={`cc-mini-btn${cancelContractConfirm.armed ? ' v3-inline-confirm-danger' : ''}`}
                      onClick={() =>
                        cancelContractConfirm.trigger(async () => {
                          try {
                            await tasksApi.cancelHandoffContract(activeTask.id, c.id);
                            showTransientNotice('已取消当前完工移交验收契约');
                            try {
                              await onRefreshDetail();
                            } catch {
                              showTransientNotice('契约已取消，但刷新详情失败');
                            }
                          } catch (err) {
                            setError(formatUiError(err, '取消契约失败'));
                          }
                        })
                      }
                    >
                      {cancelContractConfirm.armed ? '确认取消移交？' : '取消移交'}
                    </button>
                  )}
                </div>
              );
            })()}

            {activeTask.status === 'plan_review' && (
              <div className="cc-inline-plan-review-card" role="region" aria-label="经理执行计划待确认">
                <div className="cc-inline-plan-review-head">
                  <div style={{ minWidth: 0 }}>
                    <div className="cc-inline-plan-review-title">
                      <Badge tone="amber">计划待确认</Badge>
                      <strong>
                        经理执行计划
                        {inlinePlanPreview?.taskId === activeTask.id && inlinePlanPreview.steps.length > 0
                          ? ` · ${inlinePlanPreview.steps.length} 个步骤`
                          : ''}
                      </strong>
                    </div>
                    {inlinePlanPreview?.taskId === activeTask.id && inlinePlanPreview.feedbackNote && (
                      <p className="cc-inline-plan-review-sub">{inlinePlanPreview.feedbackNote}</p>
                    )}
                  </div>
                  {onOpenPlanApproval && (
                    <Button type="button" size="sm" variant="primary" onClick={onOpenPlanApproval}>
                      审阅并确认派发
                    </Button>
                  )}
                </div>
                {inlinePlanPreview?.taskId === activeTask.id && inlinePlanPreview.steps.length > 0 && (
                  <ol className="cc-inline-plan-steps">
                    {inlinePlanPreview.steps.slice(0, 4).map((st, idx) => (
                      <li key={idx} className="cc-inline-plan-step">
                        <span className="cc-inline-plan-step-idx mono">0{idx + 1}</span>
                        <span className="cc-inline-plan-step-role">{st.role}</span>
                        <span className="cc-inline-plan-step-goal">{st.goal}</span>
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            )}

            {/* Task Conversation Timeline (Semantic Tool Groups + Lazy Detail + 4-Tier Zen) */}
            <div className="v3-timeline-area" data-workspace-area="timeline">
              <ConversationTimeline
                blocks={taskTimelineBlocks}
                turnIndex={matchedDetail?.turnIndex}
                viewMode={timelineMode}
                threadKey={threadDraftKey}
                positions={readingPositions.current}
                taskId={activeTask.id}
                taskMode={activeTask.mode}
                checkpoints={checkpoints}
                harness={activeTask.harness}
                isRunning={activeTask.status === 'running'}
                liveTps={resolvedActiveSessionTps}
                sessionTps={resolvedActiveSessionTps}
                loading={!matchedDetail && (Boolean(detailLoading) || importedHistory.length === 0)}
                loadingText="正在加载会话记录…"
                hasMoreHistory={Boolean(matchedDetail?.eventsPagination?.hasMore)}
                loadingMoreHistory={taskLoadingMore}
                historyError={taskHistoryError}
                historyTruncatedByHost={Boolean(matchedDetail?.eventsPagination?.historyTruncatedByHost)}
                hasLoadedOlderHistory={(taskLoadedOlderByTaskId[activeTask.id] ?? 0) > 0}
                onLoadMoreHistory={handleLoadMoreTaskHistory}
                onLoadHistoryGap={handleLoadTaskHistoryGap}
                ws={ws}
                emptyText={`任务已就绪（${activeTask.branchName || activeTask.mode}），在下方输入指令即可继续对话。`}
                onDecideApproval={onDecideApproval}
                onRefreshApproval={onRefreshApproval}
                onAllowAndUpgradeFullAuto={onAllowAndUpgradeFullAuto}
                canUpgradeToFullAuto={activeTask.permissionLevel !== 'full_auto'}
                onOpenFilePath={handleOpenFileFromChat}
                onSelectThread={(tid) => onSelectSession({ kind: 'task', id: tid })}
                onOpenTurnDiff={(turnSeq) => {
                  setInspectorOpen(true);
                  setInspectorTab('diff');
                  setRequestedTurnSeq((prev) => ({ turnSeq, seq: (prev?.seq ?? 0) + 1 }));
                }}
                onZoomImage={handleZoomImage}
                resolveLocalImageUrl={resolveLocalImageUrl}
                onQuoteText={handleQuoteText}
                onReplyMessage={handleReplyMessage}
                onRewindAndEdit={handleRewindAndEdit}
                onForkFromEvent={(eventId) => handleForkFromEvent(eventId)}
                onSendDirect={handleSendDirect}
                onRetryLastTurn={handleRetryLastTurn}
                onRequestModelSwitch={handleRequestModelSwitch}
                quickFallback={quickFallbackOption}
                resolveQuickFallback={(failedBlock) => {
                  const fs = failedBlock.failedSession ?? null;
                  if (fs?.isAuxiliaryRole && fs.role === 'supervisor' && activeTask) {
                    const hostId = activeTask.hostId;
                    const targetHost = hosts.find((h) => h.id === hostId) ?? activeHost;
                    const candidates: HarnessKind[] = ['codex', 'claude', 'antigravity', 'droid', 'dsh'];
                    const labelMap: Record<HarnessKind, string> = {
                      antigravity: 'Antigravity',
                      droid: 'Droid',
                      codex: 'Codex',
                      claude: 'Claude Code',
                      dsh: 'DSH',
                      pty: 'Terminal',
                    };
                    for (const h of candidates) {
                      if (h === fs.harness) continue;
                      const cli = targetHost?.clis?.find((c) => c.kind === h);
                      if (cli && cli.installed === false) continue;
                      const cat = resolveHarnessModels(modelCatalogs, hostId, h);
                      if (!cat.installed && cli?.installed !== true) continue;
                      return {
                        harness: h,
                        label: labelMap[h] ?? h,
                        model: cat.defaultModel,
                        effort: cat.defaultEffort,
                        onSwitchAndContinue: async () => {
                          await switchAuxiliarySupervisorRoleAndWake(
                            failedBlock,
                            h,
                            cat.defaultModel,
                            cat.defaultEffort,
                            null,
                          );
                        },
                      };
                    }
                  }
                  return quickFallbackOption;
                }}
                switchingErrorBlockId={switchingErrorBlockId}
                recoveryStatusByBlockId={recoveryStatusByBlockId}
                onRunCommandInTerminal={handleRunCommandInTerminal}
                onJumpToBlock={handleJumpToBlock}
                activeDockedQuestionBlockId={activeDockedQuestion?.blockId ?? null}
                skippedQuestionBlockIds={skippedQuestionBlockIds}
                onFocusDockedQuestion={handleFocusDockedQuestion}
                findOpen={timelineFindOpen}
                onFindOpenChange={setTimelineFindOpen}
                scrollRef={timelineScrollRef}
                feedEndRef={feedEndRef}
              />
            </div>
          </>
        ) : composerMode === 'external' && selectedExternal ? (
          <>
            {(() => {
              const extItem = extPreview?.item ?? selectedExternal;
              const extHostOnline = externalOnline;
              const displayTitle = customTitlesByKey[`ext:${selectedExternal.id}`] ?? extItem.title;
              return isMobileTouch ? (
                <>
                  {renderMobileSessionBar({
                    title: displayTitle,
                    harness: extItem.harness,
                    repoLabel: activeExternalProject?.name || undefined,
                    sessionTps: externalSessionTps,
                    statusTone: extItem.activeWriting && extHostOnline ? 'amber' : 'muted',
                  })}
                  {renderMobileAttentionStrip()}
                </>
              ) : (
                <header className="cc-session-bar">
                  <div className="cc-session-bar-left">
                    <V5HarnessBadge harness={extItem.harness} size="md" />
                    {editingHeaderTitle ? (
                      <input
                        className="v3-session-title-input"
                        value={headerTitleDraft}
                        autoFocus
                        maxLength={160}
                        onChange={(e) => setHeaderTitleDraft(e.target.value)}
                        onBlur={() => {
                          if (headerRenameSkipBlurRef.current) {
                            headerRenameSkipBlurRef.current = false;
                            return;
                          }
                          const next = headerTitleDraft.trim();
                          setEditingHeaderTitle(false);
                          if (next && next !== displayTitle) {
                            onRenameSession?.(
                              {
                                kind: 'external',
                                id: selectedExternal.id,
                                key: `ext:${selectedExternal.id}`,
                                title: displayTitle,
                              },
                              next,
                            );
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            headerRenameSkipBlurRef.current = true;
                            const next = headerTitleDraft.trim();
                            setEditingHeaderTitle(false);
                            if (next && next !== displayTitle) {
                              onRenameSession?.(
                                {
                                  kind: 'external',
                                  id: selectedExternal.id,
                                  key: `ext:${selectedExternal.id}`,
                                  title: displayTitle,
                                },
                                next,
                              );
                            }
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            headerRenameSkipBlurRef.current = true;
                            setEditingHeaderTitle(false);
                          }
                        }}
                      />
                    ) : (
                      <div className="v3-session-title-wrap">
                        <h1
                          className="cc-session-title"
                          title={`${displayTitle}（双击重命名）`}
                          onDoubleClick={() => {
                            if (!onRenameSession) return;
                            setHeaderTitleDraft(displayTitle);
                            setEditingHeaderTitle(true);
                          }}
                        >
                          {displayTitle}
                        </h1>
                        {onRenameSession && (
                          <button
                            type="button"
                            className="v3-title-edit-btn"
                            title="重命名会话"
                            aria-label="重命名会话"
                            onClick={() => {
                              setHeaderTitleDraft(displayTitle);
                              setEditingHeaderTitle(true);
                            }}
                          >
                            <EditPenIcon size={12} />
                          </button>
                        )}
                      </div>
                    )}
                    {(extItem.cwd || activeExternalProject?.repoPath) && (
                      <button
                        type="button"
                        className="cc-path-pill mono"
                        data-tip={extItem.cwd || activeExternalProject?.repoPath}
                        onClick={() => {
                          setInspectorOpen(true);
                          setInspectorTab('files');
                        }}
                      >
                        <FolderIcon size={12} />
                        <span>{activeExternalProject?.name || extItem.cwd}</span>
                      </button>
                    )}
                    <span className="v5-status-dot-pill">
                      <span className="v5-status-dot-text">
                        {currentStatus}
                      </span>
                    </span>
                    <ModelTpsBadge
                      tps={externalSessionTps}
                      alwaysVisible
                      showLabel
                      compact={centerWidthBand !== 'normal'}
                    />
                  </div>
                  <div className="cc-session-bar-right">
                    {turnDirectoryEntries.length > 0 && (
                      <button
                        type="button"
                        className={`v4-header-ghost-btn mono ${turnDirectoryOpen ? 'is-active' : ''}`}
                        data-tip={`提问历史目录（共 ${turnDirectoryEntries.length} 轮，点击跳转或复用提问）`}
                        aria-label={`打开提问历史目录（共 ${turnDirectoryEntries.length} 轮）`}
                        onClick={() => setTurnDirectoryOpen(true)}
                      >
                        <ClockIcon size={12} />
                        <span>{centerWidthBand === 'tight' ? turnDirectoryEntries.length : `提问 ${turnDirectoryEntries.length}`}</span>
                      </button>
                    )}
                    {renderTimelineFilterBar()}
                    {renderDockSegTrigger()}
                    <button
                      type="button"
                      className="v3-session-more-btn"
                      data-tip="重新同步本地会话历史"
                      aria-label="刷新外部会话"
                      disabled={extLoading}
                      onClick={() => void loadExternalPreview(selectedExternal.id)}
                    >
                      <RefreshIcon size={13} className={extLoading ? 'v3-spin-icon' : ''} />
                    </button>
                    <div className="v3-session-more-wrap" ref={headerMoreRef}>
                      <button
                        type="button"
                        className={`v3-session-more-btn ${headerMoreOpen ? 'active' : ''}`}
                        data-tip="更多会话操作"
                        aria-label="更多会话操作"
                        aria-expanded={headerMoreOpen}
                        onClick={() => setHeaderMoreOpen((v) => !v)}
                      >
                        <MoreHorizontalIcon size={15} />
                      </button>
                      {headerMoreOpen && (
                        <div className="v3-session-more-menu" role="menu">
                          {activeSessionItem?.isResident && <ResidentLifecycleHint />}
                          {onRenameSession && (
                            <button
                              type="button"
                              className="v3-session-more-item"
                              role="menuitem"
                              onClick={() => {
                                setHeaderMoreOpen(false);
                                setHeaderTitleDraft(displayTitle);
                                setEditingHeaderTitle(true);
                              }}
                            >
                              <EditPenIcon size={13} />
                              <span>重命名会话</span>
                            </button>
                          )}
                          {activeSessionItem && onTogglePinSession && (
                            <button
                              type="button"
                              className="v3-session-more-item"
                              role="menuitem"
                              {...lifecycleControls.pin}
                              onClick={() => {
                                setHeaderMoreOpen(false);
                                onTogglePinSession(activeSessionItem);
                              }}
                            >
                              <PinIcon size={13} filled={activeSessionItem.pinned} />
                              <span>{activeSessionItem.pinned ? '取消置顶' : '置顶会话'}</span>
                            </button>
                          )}
                          {activeSessionItem &&
                            onSnoozeSession &&
                            activeSessionItem.lifecycleState !== 'settled' && (
                              <button
                                type="button"
                                className="v3-session-more-item"
                                role="menuitem"
                                onClick={() => {
                                  setHeaderMoreOpen(false);
                                  const isSnoozed =
                                    activeSessionItem.snoozedUntil != null &&
                                    (activeSessionItem.snoozedUntil === 0 ||
                                      activeSessionItem.snoozedUntil > Date.now());
                                  onSnoozeSession(
                                    activeSessionItem,
                                    isSnoozed ? null : Date.now() + 60 * 60 * 1000,
                                  );
                                }}
                              >
                                <ClockIcon size={13} />
                                <span>
                                  {activeSessionItem.snoozedUntil != null &&
                                  (activeSessionItem.snoozedUntil === 0 ||
                                    activeSessionItem.snoozedUntil > Date.now())
                                    ? '取消延后提醒'
                                    : '延后提醒 1 小时'}
                                </span>
                              </button>
                            )}
                          {activeSessionItem && onToggleSettleSession && (
                            <button
                              type="button"
                              className="v3-session-more-item"
                              role="menuitem"
                              {...lifecycleControls.settle}
                              onClick={() => {
                                setHeaderMoreOpen(false);
                                onToggleSettleSession(activeSessionItem);
                              }}
                            >
                              {activeSessionItem.lifecycleState === 'settled' ? (
                                <ReplyIcon size={13} />
                              ) : (
                                <CheckIcon size={13} />
                              )}
                              <span>
                                {activeSessionItem.lifecycleState === 'settled' ? '恢复到活跃' : '结案归档'}
                              </span>
                            </button>
                          )}
                          {(onRenameSession || (activeSessionItem && (onTogglePinSession || onToggleSettleSession))) && (
                            <div className="v3-session-more-sep" />
                          )}
                          <button
                            type="button"
                            className="v3-session-more-item"
                            role="menuitem"
                            onClick={() => {
                              setHeaderMoreOpen(false);
                              setTimelineFindOpen(true);
                            }}
                          >
                            <SearchIcon size={13} />
                            <span>在对话中搜索</span>
                            <span className="v3-kbd">⌘F</span>
                          </button>
                          <button
                            type="button"
                            className="v3-session-more-item"
                            role="menuitem"
                            onClick={() => {
                              setHeaderMoreOpen(false);
                              composerApiRef.current?.openModelPicker();
                            }}
                          >
                            <LayersIcon size={13} />
                            <span>切换模型 / 推理强度</span>
                            <span className="v3-kbd">⌘⇧M</span>
                          </button>
                          <button
                            type="button"
                            className="v3-session-more-item"
                            role="menuitem"
                            onClick={() => {
                              setHeaderMoreOpen(false);
                              handleExportMarkdown();
                            }}
                          >
                            <FileTextIcon size={13} />
                            <span>导出会话 Markdown</span>
                          </button>
                          <div className="v3-session-more-sep" />
                          <button
                            type="button"
                            className="v3-session-more-item"
                            role="menuitem"
                            onClick={() => {
                              setHeaderMoreOpen(false);
                              setInspectorOpen((v) => !v);
                            }}
                          >
                            <PanelRightIcon size={13} />
                            <span>{inspectorOpen ? '收起右侧面板' : '展开右侧面板'}</span>
                            <span className="v3-kbd">⌘\</span>
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </header>
              );
            })()}

            {extError && (
              <div style={{ padding: '8px 16px 0' }}>
                <Banner
                  tone="error"
                  onDismiss={() => setExtError(null)}
                  action={
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => void loadExternalPreview(selectedExternal.id)}
                    >
                      重试加载
                    </Button>
                  }
                >
                  {extError}
                </Banner>
              </div>
            )}

            {extStaleError && !extError && (
              <div style={{ padding: '8px 16px 0' }}>
                <Banner
                  tone="amber"
                  onDismiss={() => setExtStaleError(null)}
                  action={
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => void loadExternalPreview(selectedExternal.id)}
                    >
                      重试同步
                    </Button>
                  }
                >
                  当前显示本地缓存记录，最新同步失败：{extStaleError}
                </Banner>
              </div>
            )}

            {(() => {
              const extHostOnline = hosts.find((h) => h.id === selectedExternal.hostId)?.online ?? true;
              return (
                <div className="cc-external-session-notice" role="status">
                  <span className={`cc-dot ${extHostOnline ? 'online' : 'offline'}`} aria-hidden="true" />
                  <span>
                    {extHostOnline
                      ? `本地 ${selectedExternal.harness.toUpperCase()} 原生会话只读预览 · 在下方输入新指令将通过原生 Resume 原地接管续聊`
                      : `本地 ${selectedExternal.harness.toUpperCase()} 会话缓存预览 · 宿主机当前离线，仅可查阅缓存，恢复在线后可续聊`}
                  </span>
                </div>
              );
            })()}

            <div className="v3-timeline-area" data-workspace-area="timeline">
              <ConversationTimeline
                blocks={externalTimelineBlocks}
                viewMode={timelineMode}
                threadKey={threadDraftKey}
                positions={readingPositions.current}
                harness={selectedExternal.harness}
                sessionTps={externalSessionTps}
                loading={extLoading || (!extPreview && !extError)}
                loadingText="正在从宿主机实时解析历史对话记录…"
                hasMoreHistory={Boolean(extPreview?.hasMore)}
                loadingMoreHistory={extLoadingMore}
                historyError={extHistoryError}
                historyTruncatedByHost={Boolean(extPreview?.historyTruncatedByHost)}
                hasLoadedOlderHistory={extLoadedOlderCount > 0}
                onLoadMoreHistory={handleLoadMoreExternalHistory}
                onLoadHistoryGap={handleLoadMoreExternalHistory}
                onRefreshHistory={() => void loadExternalPreview(selectedExternal.id)}
                emptyText="暂未解析到可读历史消息（可能因本地会话尚无对话或宿主机离线）。你可以直接在下方输入框发送新指令，通过原生 Resume 原地续聊。"
                onOpenFilePath={handleOpenFileFromChat}
                onSelectThread={(tid) => onSelectSession({ kind: 'task', id: tid })}
                onZoomImage={handleZoomImage}
                resolveLocalImageUrl={resolveLocalImageUrl}
                onQuoteText={handleQuoteText}
                onReplyMessage={handleReplyMessage}
                onSendDirect={handleSendDirect}
                onRetryLastTurn={handleRetryLastTurn}
                onRequestModelSwitch={handleRequestModelSwitch}
                quickFallback={quickFallbackOption}
                resolveQuickFallback={(failedBlock) => {
                  const fs = failedBlock.failedSession ?? null;
                  if (fs?.isAuxiliaryRole && fs.role === 'supervisor' && activeTask) {
                    const hostId = activeTask.hostId;
                    const targetHost = hosts.find((h) => h.id === hostId) ?? activeHost;
                    const candidates: HarnessKind[] = ['codex', 'claude', 'antigravity', 'droid', 'dsh'];
                    const labelMap: Record<HarnessKind, string> = {
                      antigravity: 'Antigravity',
                      droid: 'Droid',
                      codex: 'Codex',
                      claude: 'Claude Code',
                      dsh: 'DSH',
                      pty: 'Terminal',
                    };
                    for (const h of candidates) {
                      if (h === fs.harness) continue;
                      const cli = targetHost?.clis?.find((c) => c.kind === h);
                      if (cli && cli.installed === false) continue;
                      const cat = resolveHarnessModels(modelCatalogs, hostId, h);
                      if (!cat.installed && cli?.installed !== true) continue;
                      return {
                        harness: h,
                        label: labelMap[h] ?? h,
                        model: cat.defaultModel,
                        effort: cat.defaultEffort,
                        onSwitchAndContinue: async () => {
                          await switchAuxiliarySupervisorRoleAndWake(
                            failedBlock,
                            h,
                            cat.defaultModel,
                            cat.defaultEffort,
                            null,
                          );
                        },
                      };
                    }
                  }
                  return quickFallbackOption;
                }}
                switchingErrorBlockId={switchingErrorBlockId}
                recoveryStatusByBlockId={recoveryStatusByBlockId}
                onRunCommandInTerminal={handleRunCommandInTerminal}
                onJumpToBlock={handleJumpToBlock}
                activeDockedQuestionBlockId={activeDockedQuestion?.blockId ?? null}
                skippedQuestionBlockIds={skippedQuestionBlockIds}
                onFocusDockedQuestion={handleFocusDockedQuestion}
                findOpen={timelineFindOpen}
                onFindOpenChange={setTimelineFindOpen}
                scrollRef={timelineScrollRef}
              />
            </div>
          </>
        ) : selection.kind !== 'new' ? (
          <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
            {detailLoading ? (
              <StatePanel
                variant="loading"
                title="正在加载会话详情…"
                description="请稍候，正在同步会话上下文与历史记录。"
              />
            ) : detailError ? (
              <StatePanel
                variant="error"
                title="会话详情加载失败"
                description={detailError}
                actionLabel="重试加载"
                onAction={() => void onRefreshDetail()}
                secondaryActionLabel="返回新建会话"
                onSecondaryAction={() => onSelectSession({ kind: 'new', projectId: null })}
              />
            ) : (
              <StatePanel
                variant="empty"
                title="未找到该会话"
                description="该会话可能已被删除、移出列表或尚未完成同步。"
                actionLabel="刷新工作区"
                onAction={() => void onRefreshWorkspace()}
                secondaryActionLabel="新建会话"
                onSecondaryAction={() => onSelectSession({ kind: 'new', projectId: null })}
              />
            )}
          </div>
        ) : (
          <>
            {isMobileTouch ? (
              <>
                <header className="cc-session-bar v5-mobile-single-bar">
                  <div className="v5-mob-new-select-wrap">
                    <StudioSelect
                      variant="inline"
                      className="v5-mob-project-select"
                      value={draftProject?.id ?? ''}
                      onChange={handleSelectDraftProject}
                      ariaLabel="选择对话上下文或项目"
                      options={[
                        {
                          value: '',
                          label: activeHost && hasMultiHost
                            ? `自由对话 · ${activeHost.name}`
                            : '自由对话（不绑定项目）',
                        },
                        ...selectableProjects.map((p) => ({
                          value: p.id,
                          label: formatProjectOptionLabel(p),
                        })),
                      ]}
                    />
                  </div>
                  <div className="v5-mob-bar-right">
                    {onOpenAddProject && (
                      <button
                        type="button"
                        className="v5-mob-icon-btn"
                        aria-label="新建项目"
                        onClick={() => onOpenAddProject(activeHost?.id ?? null)}
                      >
                        <PlusIcon size={17} />
                      </button>
                    )}
                    <button
                      type="button"
                      className={`v5-mob-icon-btn ${inspectorOpen ? 'active' : ''}`}
                      aria-label="展开右侧检视面板"
                      onClick={() => setInspectorOpen((v) => !v)}
                    >
                      <PanelRightIcon size={17} />
                    </button>
                  </div>
                </header>
                {renderMobileAttentionStrip()}
              </>
            ) : (
            <header className="cc-session-bar">
              <div className="cc-session-bar-left">
                <strong style={{ color: 'var(--ink)', fontSize: 13.5, whiteSpace: 'nowrap', flexShrink: 0 }}>
                  新建会话
                </strong>
                <StudioSelect
                  variant="inline"
                  style={{ maxWidth: 248 }}
                  value={draftProject?.id ?? ''}
                  onChange={handleSelectDraftProject}
                  ariaLabel="选择对话上下文或项目"
                  options={[
                    {
                      value: '',
                      label: activeHost && hasMultiHost
                        ? `自由对话 · ${activeHost.name}`
                        : '自由对话（暂不绑定项目）',
                    },
                    ...selectableProjects.map((p) => ({
                      value: p.id,
                      label: formatProjectOptionLabel(p),
                    })),
                  ]}
                />
                {hasMultiHost && !draftProject && activeHost && (
                  <StudioSelect
                    variant="inline"
                    style={{ maxWidth: 176 }}
                    value={activeHost.id}
                    onChange={(nextHostId) => {
                      onSelectHost(nextHostId);
                      if (!draftChannelId) {
                        const cat = resolveHarnessModels(modelCatalogs, nextHostId, draftHarness);
                        setDraftModel(cat.defaultModel);
                        setDraftEffort(cat.defaultEffort);
                      }
                    }}
                    ariaLabel="选择落盘宿主机"
                    options={activeHosts.map((h) => ({
                      value: h.id,
                      label: `${h.name}${h.online ? '' : ' (离线)'}`,
                    }))}
                  />
                )}
                {draftProject && (
                  <>
                    {hasMultiHost && activeHost && (
                      <span className="cc-new-header-host-tag mono">
                        <ServerIcon size={11} />
                        <span>{activeHost.name}</span>
                      </span>
                    )}
                    <span
                      className="mono"
                      title={draftProject.repoPath}
                      style={{
                        fontSize: 11.5,
                        color: 'var(--dim)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {draftProject.repoPath}
                    </span>
                  </>
                )}
              </div>
              <div className="cc-session-bar-right">
                {onOpenAddProject && (
                  <button
                    type="button"
                    className="v4-header-ghost-btn"
                    data-tip="新建项目（浏览目录 / 扫描 / 克隆）"
                    aria-label="新建项目"
                    onClick={() => onOpenAddProject(activeHost?.id ?? null)}
                  >
                    <FolderIcon size={13} />
                  </button>
                )}
                <button
                  type="button"
                  className="v4-header-ghost-btn"
                  data-tip="新建会话弹窗"
                  aria-label="打开新建会话弹窗"
                  onClick={() => onOpenNewTask(draftProject?.id ?? null)}
                >
                  <NewChatIcon size={13} />
                </button>
                {renderDockSegTrigger()}
              </div>
            </header>
            )}

            <div className="cc-feed cc-ide-feed cc-new-hero" data-workspace-area="timeline">
              <div className={`cc-new-hero-card ${isMobileTouch ? 'is-mobile-compact' : ''}`}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <StatusDot status={activeHost?.online ? 'online' : 'offline'} />
                  <strong style={{ fontSize: isMobileTouch ? 14.5 : 15, color: 'var(--ink)' }}>
                    {draftProject
                      ? `${hasMultiHost && activeHost ? `${activeHost.name} · ` : ''}${draftProject.name}`
                      : activeHost
                        ? `自由对话 · 落盘至 ${activeHost.name}`
                        : '自由对话 · 随时开始讨论'}
                  </strong>
                </div>
                  <p className="cc-new-hero-desc" style={{ margin: 0, fontSize: 12.5, color: 'var(--dim)' }}>
                    {isMobileTouch
                      ? draftProject
                        ? `${activeHost?.name ?? '宿主机'} · ${draftMode === 'worktree' ? '隔离 Worktree' : '主目录直写'}`
                        : activeHost
                          ? `无需绑定 Git 仓库，直接开聊（顶部可切换项目）`
                          : '请先在设置中配对宿主机后开始对话'
                      : draftProject
                        ? `将落盘在 ${activeHost?.name ?? '目标主机'} 的 ${draftProject.repoPath}；支持 ⌘⏎ 后台并发派发、! 终端命令、@ 引用文件与 $ Skill。`
                        : activeHost
                          ? `无需提前绑定 Git 仓库，当前将落盘到 ${activeHost.name}${activeHost.cloneRoot ? `（${activeHost.cloneRoot}）` : ''}。`
                          : '请先在左侧「设置」中配对一台宿主机，配对后即可直接开始自由对话或绑定本地仓库。'}
                  </p>

                  {/* Codex Desktop-style 1-Click Project / Free-Chat Context Switcher */}
                  <div className="cc-new-project-strip" role="group" aria-label="快速切换项目上下文">
                    <button
                      type="button"
                      className={`cc-new-project-pill ${!draftProject ? 'active' : ''}`}
                      aria-pressed={!draftProject}
                      onClick={() => {
                        setDraftProjectId('');
                        onSelectSession({ kind: 'new', projectId: null });
                        composerApiRef.current?.focus();
                      }}
                    >
                      <span>自由对话</span>
                    </button>
                    {selectableProjects.slice(0, isMobileTouch ? 4 : 6).map((p) => {
                      const isSel = draftProject?.id === p.id;
                      const pHostName = hasMultiHost ? hostNameById.get(p.hostId) : undefined;
                      const isOtherHost = Boolean(hasMultiHost && activeHost && p.hostId !== activeHost.id);
                      return (
                        <button
                          key={p.id}
                          type="button"
                          className={`cc-new-project-pill ${isSel ? 'active' : ''}`}
                          aria-pressed={isSel}
                          title={pHostName ? `[${pHostName}] ${p.repoPath}` : p.repoPath}
                          onClick={() => {
                            handleSelectDraftProject(p.id);
                            composerApiRef.current?.focus();
                          }}
                        >
                          <FolderIcon size={11} />
                          <span className="cc-new-proj-pill-name">{p.name}</span>
                          {pHostName && (
                            <span className={`cc-new-proj-host-tag ${isOtherHost ? 'is-other' : ''}`}>
                              {pHostName}
                            </span>
                          )}
                        </button>
                      );
                    })}
                    {!isMobileTouch && (
                      <button
                        type="button"
                        className="cc-new-project-pill is-add"
                        onClick={() =>
                          onOpenAddProject
                            ? onOpenAddProject(activeHost?.id ?? null)
                            : onOpenNewTask(draftProject?.id ?? null)
                        }
                      >
                        <PlusIcon size={11} />
                        <span>新建项目</span>
                      </button>
                    )}
                  </div>

                {/* Multi-Host Context Picker only (Model/Channel selection lives cleanly in bottom Composer to avoid duplication) */}
                {hasMultiHost && (() => {
                  const enabledCustomChannels = modelChannels.filter((c) => c.enabled);
                  const activeDraftCh = draftChannelId
                    ? enabledCustomChannels.find((c) => c.id === draftChannelId) ?? null
                    : null;
                  const selectedHostCli = !activeDraftCh
                    ? (activeHost?.clis ?? []).find((c) => c.kind === draftHarness)
                    : undefined;
                  const selectedHostMissingCli = Boolean(selectedHostCli && !selectedHostCli.installed);
                  return (
                    <div className="cc-new-harness-panel is-host-only">
                      <div className="cc-new-harness-row">
                        <span className="cc-new-harness-label">落盘宿主机</span>
                        <div className="cc-new-harness-pills" role="group" aria-label="选择会话落盘宿主机">
                          {activeHosts.map((h) => {
                            const isTarget = activeHost?.id === h.id;
                            const isLockedByProject = Boolean(
                              draftProject && draftProject.hostId !== h.id,
                            );
                            const hCli = !activeDraftCh
                              ? (h.clis ?? []).find((c) => c.kind === draftHarness)
                              : undefined;
                            const missingCli =
                              !isLockedByProject && Boolean(hCli && !hCli.installed);
                            const osShort = formatHostOsShort(h.os);
                            return (
                              <button
                                key={h.id}
                                type="button"
                                disabled={isLockedByProject}
                                className={`cc-new-harness-pill ${isTarget ? 'active' : ''}${isLockedByProject ? ' is-locked' : ''}`}
                                aria-pressed={isTarget}
                                title={
                                  isLockedByProject
                                    ? `${h.name} (${h.os}/${h.arch}) · 已锁定：当前项目「${draftProject!.name}」绑定在 ${activeHost?.name ?? draftProject!.hostId}，请先切回「自由对话」后再切换宿主机`
                                    : `${h.name} (${h.os}/${h.arch}) · ${h.online ? '在线' : '离线'}${h.cloneRoot ? ` · ${h.cloneRoot}` : ''}`
                                }
                                onClick={() => {
                                  if (isLockedByProject) return;
                                  onSelectHost(h.id);
                                  if (!draftChannelId) {
                                    const cat = resolveHarnessModels(modelCatalogs, h.id, draftHarness);
                                    setDraftModel(cat.defaultModel);
                                    setDraftEffort(cat.defaultEffort);
                                  }
                                }}
                              >
                                <span className={`cc-dot ${h.online ? 'online' : 'offline'}`} />
                                <span>{h.name}</span>
                                <span className="cc-new-host-os mono">{osShort}</span>
                                {isLockedByProject && <span className="cc-new-host-lock">已锁定</span>}
                                {missingCli && <span className="cc-new-host-warn">未装CLI</span>}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                      <div className="cc-new-harness-footer">
                        <span className="mono cc-new-model-summary">
                          落盘：{activeHost?.name ?? '未选宿主机'}
                          {draftProject ? ` / ${draftProject.name}` : '（自由对话）'}
                          {' · '}
                          {activeDraftCh ? `${activeDraftCh.name} → ${draftHarness.toUpperCase()}` : draftHarness.toUpperCase()}
                        </span>
                        {draftProject && (
                          <span className="cc-new-host-lock-note">
                            已随项目锁定宿主机；先点上方「自由对话」即可切换机器
                          </span>
                        )}
                      </div>
                      {selectedHostMissingCli && activeHost && (
                        <div className="cc-new-host-cli-alert">
                          目标宿主机 {activeHost.name} 未检测到 {draftHarness.toUpperCase()} CLI，发送前请切换宿主机或在下方切换模型来源。
                        </div>
                      )}
                    </div>
                  );
                })()}
                <div className="cc-quick-prompts">
                  {(draftProject ? QUICK_PROMPTS : FREE_CHAT_QUICK_PROMPTS).map((qp) => {
                    const isArmedReplace = quickPromptReplaceConfirm.armed && pendingQuickPrompt === qp;
                    return (
                      <button
                        key={qp}
                        type="button"
                        className={`cc-quick-chip${isArmedReplace ? ' v3-inline-confirm-danger' : ''}`}
                        onClick={() => {
                          if (prompt.trim() && prompt.trim() !== qp) {
                            if (isArmedReplace) {
                              quickPromptReplaceConfirm.disarm();
                              setPendingQuickPrompt(null);
                              setPrompt(qp);
                            } else {
                              setPendingQuickPrompt(qp);
                              quickPromptReplaceConfirm.arm();
                              showTransientNotice('当前输入框已有草稿，再次点击该快捷模板将替换现有内容');
                            }
                            return;
                          }
                          setPrompt(qp);
                        }}
                      >
                        {isArmedReplace ? '确认替换当前草稿？' : qp}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </>
        )}

        {/* UNIFIED M3 HIGH-PRODUCTIVITY COMPOSER (Queue/Steer, @/$/Skills, Chips, Stash & Handoff) */}
        <div ref={composerAreaRef} className="v3-composer-area" data-workspace-area="composer">
        <Composer
          ref={composerApiRef}
          topBannerSlot={(() => {
            if (composerMode === 'task' && activeTask?.stagedSwitch && stagedResumeError) {
              const st = activeTask.stagedSwitch;
              return (
                <StagedSwitchBanner
                  fromHarness={st.fromHarness}
                  targetHarness={st.targetHarness}
                  targetModel={st.targetModel}
                  bridgeMcpNames={st.bridgeMcpNames}
                  bridgeSkillSlugs={st.bridgeSkillSlugs}
                  handoffSource={st.handoffSource}
                  wasPausedFromRunning={st.wasPausedFromRunning}
                  busy={busy}
                  resuming={stagedResuming}
                  resumeError={stagedResumeError}
                  onClearError={() => setStagedResumeError(null)}
                  onResumeNow={() => {
                    void commitCrossHarnessAction({
                      mode: 'task',
                      intent: 'resume_interrupted',
                      targetHarness: st.targetHarness,
                      targetChannelId: st.targetChannelId,
                      targetModel: st.targetModel,
                      targetEffort: st.targetEffort,
                      bridgeMcpNames: st.bridgeMcpNames,
                      bridgeSkillSlugs: st.bridgeSkillSlugs,
                      forceFreshSession: st.forceFreshSession ?? true,
                    });
                  }}
                  onForceFreshResume={() => {
                    void commitCrossHarnessAction({
                      mode: 'task',
                      intent: 'resume_interrupted',
                      targetHarness: st.targetHarness,
                      targetChannelId: st.targetChannelId,
                      targetModel: st.targetModel,
                      targetEffort: st.targetEffort,
                      bridgeMcpNames: st.bridgeMcpNames,
                      bridgeSkillSlugs: st.bridgeSkillSlugs,
                      forceFreshSession: true,
                    });
                  }}
                  onCancel={() => {
                    setStagedResumeError(null);
                    void handleImmediateSwitchHarness(
                      st.fromHarness as HarnessKind,
                      st.fromModel || '',
                      st.fromEffort || activeTask.effort,
                      st.fromChannelId ?? null,
                    );
                  }}
                />
              );
            }
            if (
              composerMode === 'task' &&
              activeTask?.preparedHandoff?.source === 'explicit_skill' &&
              !activeTask.stagedSwitch
            ) {
              const ph = activeTask.preparedHandoff;
              return (
                <PreparedHandoffBanner
                  fromHarness={ph.fromHarness}
                  focusArgs={ph.focusArgs}
                  tempPath={ph.tempPath}
                  path={ph.path}
                  busy={busy}
                  onOpenSwitcher={() => composerApiRef.current?.openModelPicker()}
                />
              );
            }
            if (
              composerMode === 'task' &&
              activeTask &&
              !activeTask.stagedSwitch &&
              isTaskOnFallbackExecutor(activeTask)
            ) {
              if (!isOriginalExecutorQuotaRecovered(activeTask, quotas)) return null;
              const origH = activeTask.originalHarness!;
              const origCh = activeTask.originalChannelId ?? null;
              const rawOrigModel = activeTask.originalModel?.trim() || '';
              const origModelCompatible =
                !rawOrigModel ||
                Boolean(origCh) ||
                !(
                  (origH === 'codex' && /^(gemini-|claude-|deepseek-)/i.test(rawOrigModel)) ||
                  (origH === 'antigravity' && /^gpt-(?!oss)/i.test(rawOrigModel)) ||
                  (origH === 'claude' && /^(gpt-|gemini-)/i.test(rawOrigModel))
                );
              const safeOrigModel = origModelCompatible ? rawOrigModel : '';
              return (
                <div className="cc-quota-return-chip" role="status">
                  <span>
                    首选引擎 <strong>{origH}</strong>
                    {safeOrigModel ? ` (${safeOrigModel})` : ''} 额度已恢复
                  </span>
                  <button
                    type="button"
                    className="cc-mini-btn"
                    disabled={busy}
                    onClick={() =>
                      void handleImmediateSwitchHarness(
                        origH as HarnessKind,
                        safeOrigModel,
                        activeTask.effort,
                        origCh,
                      )
                    }
                  >
                    切回
                  </button>
                </div>
              );
            }
            if (composerMode === 'external' && selectedExternal && stagedExternalSwitch && stagedResumeError) {
              return (
                <StagedSwitchBanner
                  fromHarness={selectedExternal.harness}
                  targetHarness={stagedExternalSwitch.targetHarness}
                  targetModel={stagedExternalSwitch.targetModel}
                  bridgeMcpNames={stagedExternalSwitch.bridgeMcpNames}
                  bridgeSkillSlugs={stagedExternalSwitch.bridgeSkillSlugs}
                  willResumeNativeThread={false}
                  busy={busy}
                  resuming={stagedResuming}
                  resumeError={stagedResumeError}
                  onClearError={() => setStagedResumeError(null)}
                  onResumeNow={() => {
                    void commitCrossHarnessAction({
                      mode: 'external',
                      intent: 'resume_interrupted',
                      targetHarness: stagedExternalSwitch.targetHarness,
                      targetChannelId: stagedExternalSwitch.targetChannelId,
                      targetModel: stagedExternalSwitch.targetModel,
                      targetEffort: stagedExternalSwitch.targetEffort,
                      bridgeMcpNames: stagedExternalSwitch.bridgeMcpNames,
                      bridgeSkillSlugs: stagedExternalSwitch.bridgeSkillSlugs,
                    });
                  }}
                  onCancel={() => {
                    setStagedResumeError(null);
                    setStagedExternalSwitch(null);
                  }}
                />
              );
            }
            return null;
          })()}
          composerMode={composerMode}
          threadKey={threadDraftKey}
          activeTask={activeTask}
          activeTaskPriorHarnesses={activeTaskPriorHarnesses}
          activeHost={activeHost}
          activeProjectId={
            composerMode === 'task'
              ? (activeTask?.projectId ?? null)
              : composerMode === 'external'
                ? (activeExternalProject?.id ?? null)
                : (draftProject?.id ?? null)
          }
          modelCatalogs={modelCatalogs}
          modelChannels={modelChannels}
          quotas={quotas}
          modelsRefreshing={modelsRefreshing}
          onRefreshModels={onRefreshModels}
          onProbeChannelModels={onProbeChannelModels}
          onOpenChannelSettings={onOpenChannelSettings}
          currentHarness={currentHarness}
          currentChannelId={currentChannelId}
          currentModel={currentModel}
          currentEffort={currentEffort}
          currentPerm={currentPerm}
          defaultSettingPerm={effectiveContextPermDefault.settingLevel}
          defaultSettingSource={effectiveContextPermDefault.settingSource}
          userGlobalDefaultPerm={user?.preferences?.defaultPermissionLevel ?? 'auto_in_worktree'}
          onSaveGlobalDefaultPerm={
            user && onUserUpdated ? handleSaveGlobalDefaultPerm : undefined
          }
          onOpenPermissionSettings={onOpenPermissionSettings}
          draftMode={draftMode}
          draftBaseBranch={draftBaseBranch}
          onChangeDraftBaseBranch={setDraftBaseBranch}
          parallelChoices={parallelChoices}
          onChangeParallelChoices={setParallelChoices}
          contextUsage={latestContextUsage}
          planMode={planMode}
          onTogglePlanMode={() => {
            setPlanMode((prev) => {
              const next = !prev;
              saveThreadPlanMode(threadDraftKey, next);
              return next;
            });
          }}
          draftGoal={draftGoalState}
          onChangeDraftGoal={updateDraftGoalState}
          onGoalAction={handleGoalAction}
          onOpenUsageAnalytics={onOpenUsageAnalytics}
          onOpenResidentFeedback={onOpenResidentFeedback}
          onChangeDraftHarness={(next, defaultModel, defaultEffort, channelId) => {
            setDraftHarness(next);
            setDraftChannelId(channelId ?? null);
            setDraftModel(defaultModel);
            setDraftEffort(defaultEffort);
          }}
          onChangeModel={(nextModel, nextEffort) => {
            if (composerMode === 'task') {
              if (activeTask?.stagedSwitch) {
                void handleImmediateSwitchHarness(
                  activeTask.harness,
                  nextModel,
                  nextEffort || activeTask.effort,
                  activeTask.channelId ?? null,
                );
                return;
              }
              if (activeTask && nextModel !== activeTask.model && shouldAutoContinueTaskOnModelSwitch()) {
                void commitCrossHarnessAction({
                  mode: 'task',
                  intent: 'resume_interrupted',
                  targetHarness: activeTask.harness,
                  targetChannelId: activeTask.channelId ?? null,
                  targetModel: nextModel,
                  targetEffort: nextEffort || activeTask.effort,
                  bridgeMcpNames: [],
                  bridgeSkillSlugs: [],
                  forceFreshSession: false,
                });
                return;
              }
              if (
                activeTask &&
                nextModel === activeTask.model &&
                (!nextEffort || nextEffort === activeTask.effort)
              ) {
                return;
              }
              void handleLiveTaskSettingPatch({
                ...(nextModel !== activeTask?.model ? { model: nextModel } : {}),
                ...(nextEffort && nextEffort !== activeTask?.effort ? { effort: nextEffort } : {}),
              });
            } else if (composerMode === 'external') {
              if (stagedExternalSwitch) {
                void handleImmediateSwitchHarness(
                  stagedExternalSwitch.targetHarness,
                  nextModel,
                  nextEffort || stagedExternalSwitch.targetEffort,
                  stagedExternalSwitch.targetChannelId,
                );
                return;
              }
              resumeModelTouchedRef.current = true;
              setResumeModel(nextModel);
              if (nextEffort) {
                resumeEffortTouchedRef.current = true;
                setResumeEffort(nextEffort);
              }
            } else {
              setDraftModel(nextModel);
              if (nextEffort) setDraftEffort(nextEffort);
            }
          }}
          onChangeEffort={(nextEffort) => {
            if (composerMode === 'task') {
              void handleLiveTaskSettingPatch({ effort: nextEffort });
            } else if (composerMode === 'external') {
              resumeEffortTouchedRef.current = true;
              setResumeEffort(nextEffort);
              if (stagedExternalSwitch) {
                setStagedExternalSwitch((prev) => (prev ? { ...prev, targetEffort: nextEffort } : null));
              }
            } else {
              setDraftEffort(nextEffort);
            }
          }}
          onChangePerm={(nextPerm) => {
            if (composerMode === 'task') {
              void handleLiveTaskSettingPatch({ permissionLevel: nextPerm });
            } else if (composerMode === 'external') {
              resumePermTouchedRef.current = true;
              setResumePerm(nextPerm);
            } else {
              draftPermTouchedRef.current = true;
              setDraftPerm(nextPerm);
            }
          }}
          onChangeDraftMode={setDraftMode}
          prompt={prompt}
          onChangePrompt={setPrompt}
          chips={chips}
          onChangeChips={setChips}
          attachments={attachments}
          onChangeAttachments={setAttachments}
          queueItems={prevQueueSyncTaskIdRef.current === activeTask?.id ? queueItems : []}
          queueReady={hasMatchedDetail}
          onRefreshQueue={activeTask ? handleRefreshComposerQueue : undefined}
          onReconcileSendStatus={activeTask ? handleReconcileComposerSendStatus : undefined}
          confirmedSendSignal={confirmedSendSignal}
          onUpdateQueueItem={handleUpdateQueueItem}
          onReorderQueueIds={handleReorderQueueIds}
          onMergeQueueItems={handleMergeQueueItems}
          onClearQueueItems={handleClearQueueItems}
          onDeleteQueueItem={handleDeleteQueueItem}
          onPromoteQueueItem={handlePromoteQueueItem}
          onCloseUnconfirmedQueueItem={handleCloseUnconfirmedQueueItem}
          onResumeQueue={handleResumeQueue}
          undoQueueCount={
            undoQueueBatch && activeTask && undoQueueBatch.taskId === activeTask.id
              ? undoQueueBatch.receipt.count
              : 0
          }
          onUndoQueueRemove={handleUndoQueueRemove}
          onResetContext={handleResetContext}
          onForkSession={() => handleForkFromEvent()}
          pendingApprovals={pendingApprovals}
          activeTodos={latestTodoItems}
          dockedQuestion={activeDockedQuestion}
          dockedQuestionFocusSignal={dockedQuestionFocusSignal}
          onSubmitDockedQuestion={handleSubmitDockedQuestion}
          onSkipDockedQuestion={handleSkipDockedQuestion}
          onOpenFilePath={handleOpenFileFromChat}
          onDecideApproval={onDecideApproval}
          onJumpToBlock={handleJumpToBlock}
          workspaceFiles={workspaceFiles}
          recentTasks={tasks}
          busy={busy}
          canCreateNew={Boolean(draftProject || activeHost)}
          onSubmit={handleComposerSubmit}
          onRunShellCommand={handleRunCommandInTerminal}
          onEditLastUserMessage={handleEditLastUserMessage}
          onImmediateSwitchHarness={handleImmediateSwitchHarness}
          onImmediateResumeHarness={handleImmediateResumeHarness}
          onInterrupt={handleInterrupt}
          onOpenDiff={() => {
            setMobileSessionSheetOpen(false);
            if (activeTask) {
              onOpenDiffReview();
            } else {
              setInspectorOpen(true);
              setInspectorTab('diff');
            }
          }}
          onOpenPlanApproval={onOpenPlanApproval}
          onOpenSwitchStrip={() => {
            composerApiRef.current?.openModelPicker();
          }}
          onZoomImage={handleZoomImage}
          onError={setError}
          onNotice={showTransientNotice}
          feedbackError={error}
          feedbackNotice={settingsNotice}
          busyLabel={submitBusyLabel}
          onDismissFeedbackError={() => setError(null)}
        />
        </div>
        {isDharmaLight && (
          <DharmaWoodenFishWidget
            variant={dharmaVariant}
            isCompactPane={dharmaCornerMode === 'lifted'}
            isTightCorner={dharmaCornerMode === 'tight-corner'}
          />
        )}
      </section>

      {/* Mobile Slide-Over Backdrop Scrim for Right Inspector Dock */}
      {inspectorOpen && (
        <div
          ref={mobileDockScrimRef}
          className="v4-mobile-dock-scrim"
          aria-hidden="true"
          onClick={() => setInspectorOpen(false)}
        />
      )}

      {/* RIGHT COLUMN: Contextual Multi-Tab Inspector Dock (stays mounted so live PTY survives collapse) */}
      <WorkspaceInspectorDock
        hidden={!inspectorOpen}
        activeTab={inspectorTab}
        onTabChange={setInspectorTab}
        onCollapse={() => setInspectorOpen(false)}
        dockWidth={dockWidth}
        dockWide={dockWide}
        onChangeDockWidth={handleChangeDockWidth}
        onToggleDockWide={() => setDockWide((v) => !v)}
        target={inspectorTarget}
        checkpoints={checkpoints}
        rewindDrawerRequestSeq={rewindRequestSeq}
        requestedTurnSeq={requestedTurnSeq}
        requestedPreview={requestedPreview}
        onClearRequestedPreview={handleClearRequestedPreview}
        pendingTerminalCommand={pendingTerminalCommand}
        onConsumePendingTerminalCommand={() => setPendingTerminalCommand(null)}
        onCiteFileRange={handleCiteFileRange}
        onQuoteTerminalOutput={(text) => handleQuoteText(text)}
        onAttachReviewComments={handleAttachReviewComments}
        onFilesLoaded={handleFilesLoaded}
        onDiffStatsChange={handleDockDiffStatsChange}
        onZoomImage={handleZoomImage}
        hosts={hosts}
        selectedHostId={selectedHostId}
        tasks={tasks}
        ws={ws}
        theme={theme}
        themePreset={themePreset}
        onSelectHost={onSelectHost}
        onRefreshDetail={onRefreshDetail}
        onOpenFullDiff={() => {
          setMobileSessionSheetOpen(false);
          onOpenDiffReview();
        }}
        onOpenPlanApproval={onOpenPlanApproval}
        onOpenTimeline={onOpenTimeline}
        onSelectTask={(tid) => onSelectSession({ kind: 'task', id: tid })}
      />

      {/* Portaled Mobile Control-Center Session Sheet */}
      {mobileSessionSheetOpen &&
        (activeTask || selectedExternal) &&
        typeof document !== 'undefined' &&
        createPortal(
          <>
            <div
              ref={sessionSheetBackdropRef}
              className="v3-model-sheet-backdrop"
              aria-hidden="true"
              onClick={() => setMobileSessionSheetOpen(false)}
            />
            <div
              ref={sessionSheetCardRef}
              className="v5-mobile-control-sheet"
              role="dialog"
              aria-modal="true"
              aria-label="会话快捷控制板"
            >
              <div className="v5-sheet-grabber" aria-hidden="true" />
              <div className="v5-sheet-head">
                <div className="v5-sheet-title-col">
                  <strong className="v5-sheet-title">
                    {activeTask
                      ? activeTask.title
                      : customTitlesByKey[`ext:${selectedExternal!.id}`] ?? selectedExternal!.title}
                  </strong>
                  <div className="v5-sheet-sub mono">
                    <V5HarnessBadge
                      harness={activeTask ? activeTask.harness : selectedExternal!.harness}
                      size="xs"
                    />
                    <span>
                      {activeTask
                        ? activeTaskProject?.name || activeTask.mode
                        : activeExternalProject?.name || selectedExternal!.cwd || '本地会话'}
                    </span>
                    {activeTask?.branchName && (
                      <span className="v5-sheet-branch">
                        <GitBranchIcon size={10} />
                        {activeTask.branchName}
                      </span>
                    )}
                  </div>
                  <div className="v5-sheet-status">
                    <span>{currentStatus}</span>
                    {currentTps != null && currentTps > 0 && (
                      <span className="mono">TPS {formatTpsNumber(currentTps)} tok/s</span>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  className="v3-modal-close-btn"
                  aria-label="关闭会话控制板"
                  onClick={() => setMobileSessionSheetOpen(false)}
                >
                  <CloseIcon size={15} />
                </button>
              </div>

              {/* 4-Icon View Mode Segmented Strip */}
              <div className="v5-sheet-seg-4" role="radiogroup" aria-label="对话降噪视图">
                {(
                  [
                    { id: 'showAll', label: '全部', icon: <LayersIcon size={16} /> },
                    { id: 'hideSuccessful', label: '异常', icon: <AlertCircleIcon size={16} /> },
                    { id: 'hideAll', label: '精简', icon: <EyeOffIcon size={16} /> },
                    { id: 'zen', label: '禅', icon: <LotusIcon size={16} /> },
                  ] as const
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    role="radio"
                    aria-checked={timelineMode === m.id}
                    className={`v5-sheet-seg-btn ${timelineMode === m.id ? 'active' : ''}`}
                    onClick={() => {
                      handleChangeTimelineMode(m.id);
                      setMobileSessionSheetOpen(false);
                    }}
                  >
                    {m.icon}
                    <span>{m.label}</span>
                  </button>
                ))}
              </div>

              {activeTask && activeTask.status === 'plan_review' && onOpenPlanApproval && (
                <button
                  type="button"
                  className="cc-mobile-watchdog-bar is-active"
                  onClick={() => {
                    setMobileSessionSheetOpen(false);
                    onOpenPlanApproval();
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <ShieldAlertIcon size={15} />
                    <span>经理执行计划待确认</span>
                  </span>
                  <span className="mono" style={{ fontSize: 11.5 }}>
                    立即审阅 →
                  </span>
                </button>
              )}

              {activeTask && codexLockState === 'held_idle' && (
                <button
                  type="button"
                  className="cc-mobile-watchdog-bar"
                  disabled={releasingLock}
                  onClick={() => {
                    setMobileSessionSheetOpen(false);
                    void handleReleaseCodexLock();
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <UnlockIcon size={15} />
                    <span>交还本地 Codex 写入锁</span>
                  </span>
                  <span className="mono" style={{ fontSize: 11.5 }}>
                    {releasingLock ? '释放中…' : '立即释放'}
                  </span>
                </button>
              )}

              {activeTask && !(activeTask.status === 'cancelled' && !activeTask.watchdogEnabled) && (
                <button
                  type="button"
                  className={`cc-mobile-watchdog-bar ${activeTask.watchdogEnabled ? 'is-active' : ''}`}
                  disabled={togglingWatchdog}
                  aria-pressed={Boolean(activeTask.watchdogEnabled)}
                  onClick={() => {
                    void handleToggleTaskWatchdog();
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <ShieldIcon size={15} />
                    <span>云端 24h 防停守护</span>
                  </span>
                  <span className="mono" style={{ fontSize: 11.5 }}>
                    {activeTask.watchdogEnabled ? '守护中 · 点击关闭' : '点击开启'}
                  </span>
                </button>
              )}

              {activeTask && (
                <button
                  type="button"
                  className="cc-mobile-watchdog-bar"
                  onClick={() => {
                    setMobileSessionSheetOpen(false);
                    composerApiRef.current?.openGoalEditor();
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <EditPenIcon size={15} />
                    <span>{activeTask.description?.trim() ? '编辑会话目标' : '设置会话目标'}</span>
                  </span>
                  <span className="mono" style={{ fontSize: 11.5 }}>
                    /goal →
                  </span>
                </button>
              )}

              {turnDirectoryEntries.length > 0 && (
                <button
                  type="button"
                  className="cc-mobile-watchdog-bar"
                  onClick={() => {
                    setMobileSessionSheetOpen(false);
                    setTurnDirectoryOpen(true);
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <ClockIcon size={15} />
                    <span>提问历史目录</span>
                  </span>
                  <span className="mono" style={{ fontSize: 11.5 }}>
                    共 {turnDirectoryEntries.length} 轮 →
                  </span>
                </button>
              )}

              {supervisorWakeCount > 0 && (
                <button
                  type="button"
                  className="cc-mobile-watchdog-bar"
                  onClick={() => {
                    setMobileSessionSheetOpen(false);
                    setSupervisorSheetOpen(true);
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <ShieldIcon size={15} />
                    <span>独立督导巡检记录</span>
                  </span>
                  <span className="mono" style={{ fontSize: 11.5 }}>
                    {supervisorWakeCount} 次 →
                  </span>
                </button>
              )}

              {/* 2x4 Control-Center Icon Grid */}
              {activeSessionItem?.isResident && <ResidentLifecycleHint />}
              <div className="v5-sheet-tile-grid-4">
                <button
                  type="button"
                  className="v5-cc-tile"
                  onClick={() => {
                    setMobileSessionSheetOpen(false);
                    setTimelineFindOpen(true);
                  }}
                >
                  <SearchIcon size={18} />
                  <span>搜索</span>
                </button>

                <button
                  type="button"
                  className={`v5-cc-tile ${checkpoints.length > 0 ? 'accent' : ''}`}
                  disabled={!activeTask}
                  onClick={() => {
                    setMobileSessionSheetOpen(false);
                    setInspectorOpen(true);
                    setInspectorTab('diff');
                    setRewindRequestSeq((n) => n + 1);
                  }}
                >
                  {checkpoints.length > 0 && (
                    <span className="v5-cc-tile-count mono">{checkpoints.length}</span>
                  )}
                  <RewindIcon size={18} />
                  <span>回退</span>
                </button>

                <button
                  type="button"
                  className="v5-cc-tile"
                  onClick={() => {
                    setMobileSessionSheetOpen(false);
                    if (selectedExternal) {
                      void loadExternalPreview(selectedExternal.id);
                    } else {
                      void onRefreshDetail();
                    }
                  }}
                >
                  <RefreshIcon size={18} />
                  <span>同步</span>
                </button>

                <button
                  type="button"
                  className={`v5-cc-tile ${activeSessionItem?.pinned ? 'accent' : ''}`}
                  disabled={!activeSessionItem || !onTogglePinSession}
                  {...lifecycleControls.pin}
                  onClick={() => {
                    setMobileSessionSheetOpen(false);
                    if (activeSessionItem && onTogglePinSession) {
                      onTogglePinSession(activeSessionItem);
                    }
                  }}
                >
                  <PinIcon size={18} filled={activeSessionItem?.pinned} />
                  <span>{activeSessionItem?.pinned ? '取消置顶' : '置顶'}</span>
                </button>

                <button
                  type="button"
                  className="v5-cc-tile"
                  disabled={!onRenameSession}
                  onClick={() => {
                    setMobileSessionSheetOpen(false);
                    const curTitle = activeTask
                      ? activeTask.title
                      : customTitlesByKey[`ext:${selectedExternal!.id}`] ?? selectedExternal!.title;
                    setMobileRenameModal({
                      item: activeTask
                        ? { kind: 'task', id: activeTask.id, key: `task:${activeTask.id}`, title: curTitle }
                        : {
                            kind: 'external',
                            id: selectedExternal!.id,
                            key: `ext:${selectedExternal!.id}`,
                            title: curTitle,
                          },
                      value: curTitle,
                      error: null,
                    });
                  }}
                >
                  <EditPenIcon size={18} />
                  <span>改名</span>
                </button>

                <button
                  type="button"
                  className="v5-cc-tile"
                  onClick={() => {
                    setMobileSessionSheetOpen(false);
                    handleExportMarkdown();
                  }}
                >
                  <DownloadIcon size={18} />
                  <span>导出</span>
                </button>

                <button
                  type="button"
                  className="v5-cc-tile"
                  disabled={!activeSessionItem || !onToggleSettleSession}
                  {...lifecycleControls.settle}
                  onClick={() => {
                    setMobileSessionSheetOpen(false);
                    if (activeSessionItem && onToggleSettleSession) {
                      onToggleSettleSession(activeSessionItem);
                    }
                  }}
                >
                  <ArchiveIcon size={18} />
                  <span>{activeSessionItem?.lifecycleState === 'settled' ? '恢复' : '归档'}</span>
                </button>

                <button
                  type="button"
                  className="v5-cc-tile"
                  onClick={() => {
                    setMobileSessionSheetOpen(false);
                    if (activeTask) {
                      void handleForkFromEvent();
                    } else {
                      setInspectorOpen(true);
                      setInspectorTab('diff');
                    }
                  }}
                >
                  {activeTask ? <GitForkIcon size={18} /> : <DiffIcon size={18} />}
                  <span>{activeTask ? '分叉' : 'Diff'}</span>
                </button>
              </div>
            </div>
          </>,
          document.body,
        )}

      {/* Full-Screen Image Lightbox Modal */}
      {lightbox &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={lightboxBackdropRef}
            className="cc-lightbox-backdrop"
            onClick={() => setLightbox(null)}
          >
            <div
              ref={lightboxCardRef}
              role="dialog"
              aria-modal="true"
              aria-label="图片放大预览"
              tabIndex={-1}
              className="cc-lightbox-inner"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="cc-lightbox-bar">
                <span
                  className="mono"
                  style={{
                    fontSize: 12,
                    color: 'var(--ink)',
                    flex: 1,
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                  title={lightbox.alt || '图片预览'}
                >
                  {lightbox.alt || '图片预览'}
                </span>
                <div className="cc-lightbox-actions">
                  {lightbox.filePath && (
                    <button
                      type="button"
                      className="cc-mini-btn"
                      title="在右侧文件面板打开"
                      onClick={() => {
                        const fp = lightbox.filePath!;
                        setLightbox(null);
                        handleOpenFileInInspector(fp);
                      }}
                    >
                      <PanelRightIcon size={13} />
                      <span>右侧打开</span>
                    </button>
                  )}
                  {!lightbox.loadError && (
                    <a
                      href={lightbox.src}
                      download={resolveLightboxDownloadName(
                        lightbox.src,
                        lightbox.filePath || lightbox.alt,
                      )}
                      className="cc-mini-btn"
                      title="下载原图"
                    >
                      <DownloadIcon size={13} />
                      <span>下载</span>
                    </a>
                  )}
                  <button
                    type="button"
                    className="v3-modal-close-btn"
                    title="关闭 (Esc)"
                    aria-label="关闭"
                    onClick={() => setLightbox(null)}
                  >
                    <CloseIcon size={15} />
                  </button>
                </div>
              </div>
              {lightbox.loadError ? (
                <div className="cc-lightbox-error">
                  <div style={{ fontSize: 13, color: 'var(--ink)', fontWeight: 500 }}>
                    图片暂时无法加载（文件可能不在当前宿主机、已被移动或超出允许预览目录）
                  </div>
                  <div className="mono" style={{ fontSize: 11.5, color: 'var(--dim)', wordBreak: 'break-all' }}>
                    {lightbox.filePath || lightbox.alt || lightbox.src}
                  </div>
                  {(!/^(?:data:|blob:)/i.test(lightbox.src.trim()) || lightbox.filePath) && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 8, marginTop: 4 }}>
                      {!/^(?:data:|blob:)/i.test(lightbox.src.trim()) && (
                        <button
                          type="button"
                          className="cc-mini-btn"
                          onClick={() =>
                            setLightbox((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    loadError: false,
                                    src: buildLightboxRetrySrc(prev.src, Date.now()),
                                  }
                                : null,
                            )
                          }
                        >
                          <RefreshIcon size={12} /> 重试
                        </button>
                      )}
                      {lightbox.filePath && (
                        <button
                          type="button"
                          className="cc-mini-btn"
                          onClick={() => {
                            const fp = lightbox.filePath!;
                            setLightbox(null);
                            handleOpenFileInInspector(fp);
                          }}
                        >
                          <PanelRightIcon size={12} /> 在右侧查看详情
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <img
                  src={lightbox.src}
                  alt={lightbox.alt || 'preview'}
                  className="cc-lightbox-img"
                  onError={() =>
                    setLightbox((prev) => (prev ? { ...prev, loadError: true } : null))
                  }
                />
              )}
            </div>
          </div>,
          document.body,
        )}

      {preflightPrompt && (
        <SwitchPreflightModal
          preflight={preflightPrompt.preflight}
          actionLabel={preflightPrompt.intent === 'stage' ? '确认切换' : '切换并继续执行'}
          busy={busy}
          onClose={() => setPreflightPrompt(null)}
          onConfirmProceed={() => {
            const cur = preflightPrompt;
            const hasDirConflict = cur.preflight.warnings.some((w) => w.kind === 'directory_occupied');
            setPreflightPrompt(null);
            void commitCrossHarnessAction({
              mode: cur.mode,
              intent: cur.intent,
              targetHarness: cur.targetHarness,
              targetModel: cur.targetModel,
              targetEffort: cur.targetEffort,
              targetChannelId: cur.targetChannelId,
              bridgeMcpNames: cur.preflight.autoBridgeMcps,
              bridgeSkillSlugs: cur.preflight.autoBridgeSkills,
              interruptConflictingTasks: hasDirConflict,
            });
          }}
          onForkToWorktree={
            preflightPrompt.mode === 'task' && activeTask
              ? () => {
                  const cur = preflightPrompt;
                  const srcTaskId = activeTask.id;
                  setPreflightPrompt(null);
                  setBusy(true);
                  setError(null);
                  void (async () => {
                    try {
                      const forked = await tasksApi.fork(srcTaskId);
                      await tasksApi.switchExecutor(forked.id, {
                        targetHarness: cur.targetHarness,
                        ...(cur.targetChannelId !== undefined ? { targetChannelId: cur.targetChannelId } : {}),
                        targetModel: cur.targetModel || undefined,
                        targetEffort: cur.targetEffort || undefined,
                        executionMode: cur.intent,
                        collaborationMode: planMode ? 'plan' : 'default',
                        bridgeMcpNames: cur.preflight.autoBridgeMcps,
                        bridgeSkillSlugs: cur.preflight.autoBridgeSkills,
                        reason: '同目录被占用，分叉至独立 Worktree 切换继续',
                      });
                      onTaskCreated(forked);
                      await onRefreshWorkspace();
                      showTransientNotice('已分叉至独立 Worktree 并切换目标引擎');
                    } catch (err) {
                      setError(err instanceof Error ? err.message : '分叉独立 Worktree 失败');
                    } finally {
                      setBusy(false);
                    }
                  })();
                }
              : undefined
          }
          onSelectAlternative={(alt) => {
            const cur = preflightPrompt;
            setPreflightPrompt(null);
            void runPreflightAndSwitch({
              mode: cur.mode,
              intent: cur.intent,
              targetHarness: alt.harness,
              targetModel: alt.model,
              targetEffort: alt.effort,
              targetChannelId: null,
            });
          }}
        />
      )}

      {mobileRenameModal &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={mobileRenameBackdropRef}
            role="dialog"
            aria-modal="true"
            aria-label="重命名会话"
            className="v3-modal-backdrop"
            style={{ zIndex: 150 }}
            onClick={(e) => {
              if (e.target === e.currentTarget) setMobileRenameModal(null);
            }}
          >
            <div
              ref={mobileRenameCardRef}
              className="v3-modal-card"
              style={{ maxWidth: 400, padding: 16, display: 'grid', gap: 12 }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <strong style={{ fontSize: 14, color: 'var(--ink)' }}>重命名会话</strong>
                <button
                  type="button"
                  className="v3-modal-close-btn"
                  aria-label="关闭重命名对话框"
                  onClick={() => setMobileRenameModal(null)}
                >
                  <CloseIcon size={15} />
                </button>
              </div>
              <form
                style={{ display: 'grid', gap: 10 }}
                onSubmit={(e) => {
                  e.preventDefault();
                  const next = mobileRenameModal.value.trim().slice(0, 160);
                  if (!next) {
                    setMobileRenameModal((cur) => (cur ? { ...cur, error: '会话名称不能为空' } : cur));
                    return;
                  }
                  if (next !== mobileRenameModal.item.title && onRenameSession) {
                    onRenameSession(mobileRenameModal.item, next);
                  }
                  setMobileRenameModal(null);
                }}
              >
                <input
                  className="cc-input"
                  aria-label="新会话名称"
                  maxLength={160}
                  value={mobileRenameModal.value}
                  onChange={(e) =>
                    setMobileRenameModal((cur) => (cur ? { ...cur, value: e.target.value, error: null } : cur))
                  }
                  placeholder="输入新的会话名称（最多 160 字）"
                />
                {mobileRenameModal.error && (
                  <div style={{ fontSize: 12, color: 'var(--red)' }} role="alert">
                    {mobileRenameModal.error}
                  </div>
                )}
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                  <Button type="button" size="sm" variant="ghost" onClick={() => setMobileRenameModal(null)}>
                    取消
                  </Button>
                  <Button type="submit" size="sm" variant="primary" disabled={!mobileRenameModal.value.trim()}>
                    保存名称
                  </Button>
                </div>
              </form>
            </div>
          </div>,
          document.body,
        )}
      <TurnDirectorySheet
        open={turnDirectoryOpen}
        onClose={() => setTurnDirectoryOpen(false)}
        items={turnDirectoryEntries}
        loading={Boolean(detailLoading && !matchedDetail)}
        jumpingTurnId={jumpingTurnId}
        isMobileTouch={isMobileTouch}
        onJumpToTurn={(turn) => handleJumpToBlock(turn.id)}
        onReusePrompt={(text) => {
          setPrompt(text);
          window.requestAnimationFrame(() => {
            composerApiRef.current?.focus();
          });
          showTransientNotice('已将所选历史提问填入输入框');
        }}
      />

      <SupervisorInspectionSheet
        open={supervisorSheetOpen}
        onClose={() => setSupervisorSheetOpen(false)}
        taskId={activeTask?.id ?? null}
        wakeCount={supervisorWakeCount}
        isMobileTouch={isMobileTouch}
      />
    </div>
  );
}
