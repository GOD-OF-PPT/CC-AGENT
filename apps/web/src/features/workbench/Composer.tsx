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
  FileTextIcon,
  FolderIcon,
  GitBranchIcon,
  MicIcon,
  PaperclipIcon,
  PlanChecksIcon,
  PlusIcon,
  QueueAddIcon,
  RefreshIcon,
  SignalBarsIcon,
  SlashBoxIcon,
  StopSquareIcon,
  ZapIcon,
} from '../../components/ui/icons';
import { getEffortSignalLevel } from '../../components/ui/IconFirst';
import { Button } from '../../components/ui/primitives';
import { useConfirmArm } from '../../components/ui/ConfirmArm';
import {
  DockedQuestionTray,
  type DockedQuestionDescriptor,
} from './composer/DockedQuestionTray';
import type { StructuredQuestionAnswerPayload } from './timeline/StructuredCards';
import { extractQuestionsFromApproval } from './timeline/structuredTools';
import {
  projectsApi,
  skillsApi,
  tasksApi,
  type ComposerChipItem,
  type FileSearchMatch,
  type HostItem,
  type ModelChannelItem,
  type QuotaStateItem,
  type SkillCatalogItem,
  type StoredHarnessCatalogItem,
  type TaskDetailResponse,
  type TaskItem,
  type ThreadQueueItem,
} from '../../lib/api';
import {
  EFFORT_LABELS,
  resolveChannelModels,
  resolveHarnessModels,
} from '../../lib/modelCatalog';
import {
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  isFinePointerDevice,
  useBackDismiss,
  useIsMobileTouch,
} from '../../lib/mobileTouch';
import { BaseBranchPicker } from './composer/BaseBranchPicker';
import {
  ContextUsageRing,
  type ContextUsageSummary,
} from './composer/ContextUsageRing';
import {
  detectTriggerAtCaret,
  extractFolderCandidates,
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
import { QueueTray } from './composer/QueueTray';
import {
  clearAllThreadStashes,
  deleteThreadStashById,
  listThreadStashes,
  popLatestThreadStash,
  pushThreadStash,
  takeThreadStashById,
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

export interface ThreadStashPayload {
  prompt: string;
  chips: ComposerChipItem[];
  savedAt: number;
}

export interface ComposerHandle {
  focus: () => void;
  ingestPaste: (dataTransfer: DataTransfer | null) => void;
  ingestFiles: (files: File[]) => void;
  openModelPicker: () => void;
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
  auto_in_worktree: 'Worktree 自动',
  approve_writes: '写操作需审批',
  read_only: '只读模式',
  full_auto: '完全放开',
};

interface WorkbenchSlashAction {
  trigger: string;
  name: string;
  description: string;
  source: 'workbench';
  action: 'compact' | 'clear' | 'fork' | 'model' | 'diff' | 'handoff' | 'draft-clear';
  taskOnly?: boolean;
}

const WORKBENCH_SLASH_ACTIONS: ReadonlyArray<WorkbenchSlashAction> = [
  {
    trigger: '/compact',
    name: 'compact',
    description: '压缩上下文并开启携带 Portable Handoff 的新会话',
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
    trigger: '/handoff',
    name: 'handoff',
    description: '打开同 worktree 执行器切换与交接面板',
    source: 'workbench',
    action: 'handoff',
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
  kind: 'file' | 'folder' | 'thread';
  label: string;
  value: string;
  sublabel?: string;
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

function formatShortBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function fileToAttachment(file: File): Promise<ComposerAttachment> {
  const buf = await file.arrayBuffer();
  const dataBase64 = bytesToBase64(new Uint8Array(buf));
  const mimeType = file.type || 'application/octet-stream';
  const isImg = mimeType.toLowerCase().startsWith('image/');
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: file.name || (isImg ? `pasted-${Date.now()}.png` : 'attachment'),
    mimeType,
    size: file.size,
    dataBase64,
    previewUrl: isImg ? `data:${mimeType};base64,${dataBase64}` : undefined,
  };
}

function skillSourceLabel(source: string): string {
  if (source === 'project_skill') return '项目';
  if (source === 'global_skill') return '全局';
  if (source === 'workbench') return '工作台';
  return '内置';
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
  draftMode: WorktreeMode;
  draftBaseBranch?: string;
  onChangeDraftBaseBranch?: (branch: string) => void;
  parallelChoices?: ParallelModelChoice[];
  onChangeParallelChoices?: (next: ParallelModelChoice[]) => void;
  contextUsage?: ContextUsageSummary | null;
  planMode?: boolean;
  onTogglePlanMode?: () => void;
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
  onUpdateQueueItem?: (itemId: string, nextPrompt: string) => Promise<void>;
  onReorderQueueItems?: (index: number, direction: 'up' | 'down') => Promise<void>;
  onMergeQueueItems?: () => Promise<void>;
  onClearQueueItems?: () => Promise<void>;
  onDeleteQueueItem: (itemId: string) => Promise<void>;
  onPromoteQueueItem: (itemId: string) => Promise<void>;
  onResumeQueue: () => Promise<void>;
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
    targetHarness?: HarnessKind;
    targetChannelId?: string | null;
    targetModel?: string;
    targetEffort?: string;
  }) => Promise<void>;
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
  onOpenSwitchStrip: () => void;
  onZoomImage: (src: string, alt?: string) => void;
  onError: (msg: string | null) => void;
  onNotice: (msg: string | null) => void;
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
    draftMode,
    draftBaseBranch = '',
    onChangeDraftBaseBranch,
    parallelChoices = [],
    onChangeParallelChoices,
    contextUsage = null,
    planMode = false,
    onTogglePlanMode,
    onChangeDraftHarness,
    onChangeModel,
    onChangeEffort,
    onChangePerm,
    onChangeDraftMode,
    prompt,
    onChangePrompt,
    chips,
    onChangeChips,
    attachments,
    onChangeAttachments,
    queueItems,
    onUpdateQueueItem,
    onReorderQueueItems,
    onMergeQueueItems,
    onClearQueueItems,
    onDeleteQueueItem,
    onPromoteQueueItem,
    onResumeQueue,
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
    onImmediateSwitchHarness,
    onImmediateResumeHarness,
    onInterrupt,
    onOpenDiff,
    onOpenSwitchStrip,
    onZoomImage,
    onError,
    onNotice,
    topBannerSlot,
  },
  ref,
) {
  const [compactLongText, setCompactLongText] = useState(false);
  const [approvalBusyId, setApprovalBusyId] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [popoverIdx, setPopoverIdx] = useState(0);
  const [caretPos, setCaretPos] = useState<number>(prompt.length);
  const [dismissedTriggerKey, setDismissedTriggerKey] = useState<string | null>(null);
  const [skills, setSkills] = useState<SkillCatalogItem[]>([]);
  const [skillsRefreshing, setSkillsRefreshing] = useState(false);
  const [remoteFileHits, setRemoteFileHits] = useState<FileSearchMatch[] | null>(null);
  const [stashes, setStashes] = useState<ThreadStashEntry[]>(() => listThreadStashes(threadKey));
  const [stashMenuOpen, setStashMenuOpen] = useState(false);
  const [runningEnterMode, setRunningEnterMode] = useState<RunningEnterMode>(loadRunningEnterMode);
  const [pendingContextConfirm, setPendingContextConfirm] = useState<'compact' | 'clear' | null>(null);
  const [isDictating, setIsDictating] = useState(false);
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [planStripExpanded, setPlanStripExpanded] = useState(false);
  const [textPreview, setTextPreview] = useState<TextPreviewTarget | null>(null);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [approvalExpanded, setApprovalExpanded] = useState(false);
  const [barWidth, setBarWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? Math.max(280, Math.min(960, window.innerWidth - 28)) : 960,
  );
  const isMobileTouch = useIsMobileTouch(860);
  const interruptConfirm = useConfirmArm(3500);
  const clearDraftConfirm = useConfirmArm(3500);
  const clearStashConfirm = useConfirmArm(3500);

  const speechRecRef = useRef<SpeechRecognitionLike | null>(null);
  const composerRootRef = useRef<HTMLDivElement | null>(null);
  const stashWrapRef = useRef<HTMLDivElement | null>(null);
  const stashPopoverRef = useRef<HTMLDivElement | null>(null);
  const stashBackdropRef = useRef<HTMLDivElement | null>(null);
  const overflowPopoverRef = useRef<HTMLDivElement | null>(null);
  const overflowBackdropRef = useRef<HTMLDivElement | null>(null);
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

  // Reset cross-harness staging, history recall, queue edit & reload stash stack on thread switch
  useEffect(() => {
    setPendingHarness(null);
    setPendingChannelId(undefined);
    setPendingModel('');
    setPendingEffort('');
    setStashes(listThreadStashes(threadKey));
    setStashMenuOpen(false);
    setPendingContextConfirm(null);
    setCompactLongText(false);
    setHistoryIdx(null);
    setEditingQueueId(null);
    setDismissedTriggerKey(null);
    setModelPickerOpen(false);
    setOverflowOpen(false);
  }, [threadKey, activeTask?.id, activeTask?.harness, activeTask?.channelId, currentHarness]);

  // Single consolidated auto-grow textarea effect reading computed CSS minHeight/maxHeight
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
    const minH = Number.isFinite(cssMin) && cssMin > 0 ? cssMin : 38;
    const maxH = 200;
    const nextH = Math.min(maxH, Math.max(minH, el.scrollHeight));
    el.style.height = `${nextH}px`;
  }, [prompt, compactLongText]);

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

  const stashUseSheet = isMobileTouch || barWidth < 820;
  useBackDismiss(stashMenuOpen && stashUseSheet, () => setStashMenuOpen(false), 'stash-sheet');

  // Close multi-slot stash popover/sheet on outside pointerdown or Escape (iOS Safari compatible)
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
      setStashMenuOpen(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setStashMenuOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    const detachTouch = stashPopoverRef.current
      ? attachTouchScrollGuard(stashPopoverRef.current, {
          verticalScrollSelectors: ['.v3-stash-popover-list'],
        })
      : undefined;
    const detachBackdrop = stashBackdropRef.current
      ? attachBackdropTouchLock(stashBackdropRef.current)
      : undefined;
    if (stashUseSheet && typeof document !== 'undefined') {
      document.body.classList.add('v3-model-sheet-open');
    }
    return () => {
      document.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
      detachTouch?.();
      detachBackdrop?.();
      if (stashUseSheet && typeof document !== 'undefined') {
        document.body.classList.remove('v3-model-sheet-open');
      }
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

  useBackDismiss(overflowOpen && isMobileTouch, () => setOverflowOpen(false), 'composer-deck-sheet');

  // Close narrow overflow popover/sheet on outside pointerdown or Escape (iOS Safari compatible)
  useEffect(() => {
    if (!overflowOpen) return;
    if (isMobileTouch && typeof document !== 'undefined') {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      document.body.classList.add('v3-model-sheet-open');
    }
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (overflowPopoverRef.current && target && overflowPopoverRef.current.contains(target)) {
        return;
      }
      if (overflowWrapRef.current && target && overflowWrapRef.current.contains(target)) {
        return;
      }
      // Keep overflow open if user is interacting with a portaled mobile child sheet (e.g. BaseBranchPicker)
      if (
        target?.closest(
          '.v3-branch-popover.is-mobile-sheet, .v3-model-popover.is-mobile-sheet, .v3-stash-popover.is-mobile-sheet, .v3-model-sheet-backdrop.is-child-sheet, .v5-composer-deck-sheet',
        )
      ) {
        return;
      }
      setOverflowOpen(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setOverflowOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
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
      document.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
      detachBackdrop?.();
      detachTouch?.();
      if (isMobileTouch && typeof document !== 'undefined') {
        document.body.classList.remove('v3-model-sheet-open');
      }
    };
  }, [overflowOpen, isMobileTouch]);

  // Keep caretPos within bounds if prompt changes externally (e.g. thread switch / rewind / clear)
  useEffect(() => {
    setCaretPos((prev) => Math.min(prev, prompt.length));
  }, [prompt]);

  // Fetch dynamic local skills for current host + project
  useEffect(() => {
    let cancelled = false;
    skillsApi
      .list({ hostId: activeHost?.id ?? null, projectId: activeProjectId })
      .then((res) => {
        if (!cancelled && Array.isArray(res.items)) {
          setSkills(res.items);
        }
      })
      .catch(() => {
        // fallback cleanly to built-in workbench actions
      });
    return () => {
      cancelled = true;
    };
  }, [activeHost?.id, activeProjectId]);

  async function handleRefreshSkills() {
    setSkillsRefreshing(true);
    try {
      const res = await skillsApi.refresh({
        hostId: activeHost?.id ?? null,
        projectId: activeProjectId,
        harness: effectiveHarness,
      });
      if (Array.isArray(res.items)) {
        setSkills(res.items);
      }
      onNotice(`已刷新 ${res.items?.length ?? 0} 项本地 Skills`);
    } catch (err) {
      onError(err instanceof Error ? err.message : '刷新本地 Skills 失败');
    } finally {
      setSkillsRefreshing(false);
    }
  }

  const resolvedModelCatalog = useMemo(() => {
    if (effectiveChannelId) {
      const ch = modelChannels.find((c) => c.id === effectiveChannelId);
      return resolveChannelModels(ch, effectiveModel);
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
    return base.includes(currentPerm) ? base : [currentPerm, ...base];
  }, [activeHost, effectiveHarness, currentPerm]);

  function syncPromptAndCaret(nextText: string, nextCaret: number) {
    onChangePrompt(nextText);
    setCaretPos(nextCaret);
    setDismissedTriggerKey(null);
    // Focus synchronously inside click/tap gesture so iOS Safari can open keyboard cleanly
    const elNow = textareaRef.current;
    if (elNow) {
      elNow.focus();
    }
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.setSelectionRange(nextCaret, nextCaret);
      }
    });
  }

  // Caret-aware trigger detection (`@`, `/`, `$`)
  const rawTrigger = useMemo(() => detectTriggerAtCaret(prompt, caretPos), [prompt, caretPos]);
  const triggerKey = rawTrigger
    ? `${rawTrigger.trigger}:${rawTrigger.start}:${rawTrigger.query}`
    : null;
  const activeTrigger =
    rawTrigger && triggerKey !== dismissedTriggerKey ? rawTrigger : null;

  // Dynamic `/` Slash Skills + Workbench Commands Popover
  const slashMatches = useMemo<CombinedSlashEntry[]>(() => {
    if (!activeTrigger || activeTrigger.trigger !== '/') return [];
    const q = activeTrigger.query.toLowerCase();
    const byTrigger = new Map<string, CombinedSlashEntry>();
    for (const s of skills) {
      const trig = s.trigger.startsWith('/') ? s.trigger : `/${s.trigger}`;
      // `/compact` is owned by the workbench action in task mode and unavailable in non-task mode
      if (trig.toLowerCase() === '/compact') continue;
      byTrigger.set(trig.toLowerCase(), { ...s, trigger: trig });
    }
    for (const w of WORKBENCH_SLASH_ACTIONS) {
      if (w.taskOnly && composerMode !== 'task') continue;
      byTrigger.set(w.trigger.toLowerCase(), w);
    }
    const all = Array.from(byTrigger.values());
    return all
      .filter((item) => {
        if (!q) return true;
        const trigNoSlash = item.trigger.slice(1).toLowerCase();
        return trigNoSlash.startsWith(q) || item.name.toLowerCase().includes(q);
      })
      .slice(0, 12);
  }, [activeTrigger, skills, composerMode]);

  // Dynamic `$` Skill-only Popover (mid-sentence or start)
  const dollarSkillMatches = useMemo<SkillCatalogItem[]>(() => {
    if (!activeTrigger || activeTrigger.trigger !== '$') return [];
    const q = activeTrigger.query.toLowerCase();
    const seen = new Set<string>();
    const list: SkillCatalogItem[] = [];
    for (const s of skills) {
      const cleanName = (s.name || s.trigger.replace(/^[/\$]+/, '')).trim();
      if (!cleanName || cleanName.toLowerCase() === 'compact') continue;
      const key = cleanName.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (!q || key.includes(q) || s.description.toLowerCase().includes(q)) {
        list.push({ ...s, name: cleanName, trigger: `$${cleanName}` });
      }
    }
    return list.slice(0, 12);
  }, [activeTrigger, skills]);

  // Active `@query` token at caret (works mid-sentence)
  const atToken = activeTrigger?.trigger === '@' ? activeTrigger : null;

  // Debounced live `@` file search against Cloud/Host
  useEffect(() => {
    if (!atToken) {
      setRemoteFileHits(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      const req =
        composerMode === 'task' && activeTask
          ? tasksApi.searchFiles(activeTask.id, atToken.query, 16)
          : activeProjectId
            ? projectsApi.searchFiles(activeProjectId, atToken.query, 16)
            : null;
      if (!req) return;
      req
        .then((res) => {
          if (!cancelled && Array.isArray(res.items)) {
            setRemoteFileHits(res.items);
          }
        })
        .catch(() => {
          // keep local fallback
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

    // 1. Folders (explicit `isDir` hits + unique parent directories)
    const folderHits = extractFolderCandidates(workspaceFiles, remoteFileHits, atToken.query, 4);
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
      remoteFileHits && remoteFileHits.length > 0
        ? remoteFileHits.filter((m) => !m.isDir).map((m) => m.path)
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

    // 3. Recent threads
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
        sublabel: `${HARNESS_DISPLAY[t.harness] ?? t.harness} · ${t.id}`,
      });
    }
    return items;
  }, [atToken, remoteFileHits, workspaceFiles, recentTasks, activeTask]);

  const hasCompletionPopover =
    slashMatches.length > 0 || dollarSkillMatches.length > 0 || Boolean(atToken && atItems.length > 0);

  // Isolate touch scrolling inside `/`, `$`, `@` completion popovers so overscroll never moves the history timeline
  useEffect(() => {
    if (!hasCompletionPopover) return;
    const el = completionPopoverRef.current;
    if (!el) return;
    return attachTouchScrollGuard(el, { allowSelfVerticalScroll: true });
  }, [hasCompletionPopover, slashMatches.length, dollarSkillMatches.length, atItems.length]);

  useEffect(() => {
    setPopoverIdx(0);
  }, [slashMatches.length, dollarSkillMatches.length, atToken?.query, atItems.length]);

  function addChipUnique(chip: ComposerChipItem) {
    onChangeChips((prev) => {
      if (prev.some((c) => c.kind === chip.kind && c.value === chip.value)) {
        return prev;
      }
      return [...prev, chip].slice(0, 12);
    });
  }

  function openModelPickerInternal() {
    setModelPickerOpen(true);
  }

  function applySkillChip(entry: SkillCatalogItem) {
    const rawName = (entry.name || entry.trigger.replace(/^[/\$]+/, '')).trim();
    if (!rawName) return;
    addChipUnique({
      id: `skill::${rawName}`,
      kind: 'skill',
      label: rawName,
      value: rawName,
    });
    if (activeTrigger) {
      const next = replaceRange(prompt, activeTrigger.start, activeTrigger.end, '');
      syncPromptAndCaret(next.text, next.caret);
    } else {
      textareaRef.current?.focus();
    }
  }

  function applySlashEntry(entry: CombinedSlashEntry) {
    if (entry.source === 'workbench') {
      const stripTrigger = () => {
        if (activeTrigger) {
          const next = replaceRange(prompt, activeTrigger.start, activeTrigger.end, '');
          syncPromptAndCaret(next.text, next.caret);
        } else {
          syncPromptAndCaret('', 0);
        }
      };

      if (entry.action === 'draft-clear') {
        syncPromptAndCaret('', 0);
        onChangeChips([]);
        onChangeAttachments([]);
        setCompactLongText(false);
      } else if (entry.action === 'diff') {
        stripTrigger();
        onOpenDiff();
      } else if (entry.action === 'handoff') {
        stripTrigger();
        onOpenSwitchStrip();
      } else if (entry.action === 'model') {
        stripTrigger();
        openModelPickerInternal();
      } else if (entry.action === 'fork') {
        stripTrigger();
        void onForkSession?.();
      } else if (entry.action === 'compact') {
        stripTrigger();
        armContextConfirm('compact');
      } else if (entry.action === 'clear') {
        stripTrigger();
        armContextConfirm('clear');
      }
      return;
    }

    // Skill selected via `/` -> add `kind: 'skill'` chip and strip trigger token
    applySkillChip(entry);
  }

  function applyAtMention(item: AtMentionItem) {
    if (!atToken) return;
    addChipUnique({
      id: `chip-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      kind: item.kind,
      label: item.label,
      value: item.value,
    });
    const next = replaceRange(prompt, atToken.start, atToken.end, '');
    syncPromptAndCaret(next.text, next.caret);
  }

  async function addFilesToComposer(files: File[]) {
    if (files.length === 0) return;
    onError(null);
    const added: ComposerAttachment[] = [];
    for (const f of files.slice(0, 8)) {
      if (f.size > 10 * 1024 * 1024) {
        onError(`文件 ${f.name} 超过 10MB 限制`);
        continue;
      }
      added.push(await fileToAttachment(f));
    }
    if (added.length > 0) {
      onChangeAttachments((prev) => [...prev, ...added].slice(0, 8));
    }
  }

  async function handleAttachFile(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    await addFilesToComposer(files);
    e.target.value = '';
  }

  function processClipboardData(dataTransfer: DataTransfer | null, isGlobalPaste: boolean): boolean {
    if (!dataTransfer) return false;
    const forceInline = Date.now() <= forceInlinePasteUntilRef.current;
    forceInlinePasteUntilRef.current = 0;

    const items = Array.from(dataTransfer.items ?? []);
    const pastedFiles: File[] = [];
    for (const item of items) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f && (item.type.startsWith('image/') || isGlobalPaste)) {
          pastedFiles.push(f);
        }
      }
    }
    if (pastedFiles.length > 0) {
      const plainText = dataTransfer.getData('text/plain');
      void addFilesToComposer(pastedFiles);
      if (isGlobalPaste) {
        textareaRef.current?.focus();
      }
      return !plainText || isGlobalPaste;
    }

    const plainText = dataTransfer.getData('text/plain') ?? '';
    if (!plainText) return false;

    if (shouldConvertPasteToAttachment(plainText)) {
      if (!forceInline) {
        const att = textToAttachment(plainText);
        onChangeAttachments((prev) => [...prev, att].slice(0, 8));
        onNotice(`超长文本（${formatShortBytes(att.size)} ≥ 32 KiB）已自动转为附件 ${att.name}（按 ⌘⇧V 可按纯文本粘贴）`);
        if (isGlobalPaste) {
          textareaRef.current?.focus();
        }
        return true;
      }
      onNotice('已按纯文本粘贴（跳过 ≥32 KiB 自动转附件）');
    }

    if (isGlobalPaste) {
      const start = textareaRef.current?.selectionStart ?? prompt.length;
      const end = textareaRef.current?.selectionEnd ?? start;
      const next = replaceRange(prompt, start, end, plainText);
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

  useImperativeHandle(
    ref,
    () => ({
      focus() {
        textareaRef.current?.focus();
      },
      ingestPaste(dataTransfer: DataTransfer | null) {
        processClipboardData(dataTransfer, true);
      },
      ingestFiles(files: File[]) {
        if (files.length > 0) {
          void addFilesToComposer(files);
          textareaRef.current?.focus();
        }
      },
      openModelPicker() {
        openModelPickerInternal();
      },
    }),
    [prompt, onChangeAttachments, onNotice, onError],
  );

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragOver(false);
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length > 0) {
      void addFilesToComposer(files);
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

  function toggleRunningEnterMode() {
    setRunningEnterMode((prev) => {
      const next: RunningEnterMode = prev === 'queue' ? 'steer' : 'queue';
      try {
        localStorage.setItem(RUNNING_ENTER_MODE_KEY, next);
      } catch {
        // ignore
      }
      onNotice(
        next === 'steer'
          ? '运行中按 Enter 将立即 Steer 纠偏（⌘Enter 加入排队）'
          : '运行中按 Enter 将加入排队（⌘Enter 立即 Steer 纠偏）',
      );
      return next;
    });
  }

  function toggleVoiceDictation() {
    if (isDictating) {
      try {
        speechRecRef.current?.stop();
      } catch {
        // ignore
      }
      speechRecRef.current = null;
      setIsDictating(false);
      return;
    }
    const win = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionLike;
      webkitSpeechRecognition?: new () => SpeechRecognitionLike;
    };
    const SpeechCtor = win.SpeechRecognition || win.webkitSpeechRecognition;
    if (!SpeechCtor) {
      onNotice('当前浏览器不支持 Web Speech API 语音听写（推荐使用 Chrome / Edge）');
      return;
    }
    try {
      const rec = new SpeechCtor();
      rec.lang = 'zh-CN';
      rec.continuous = true;
      rec.interimResults = false;
      rec.onresult = (ev) => {
        let added = '';
        for (let i = ev.resultIndex; i < ev.results.length; i++) {
          const item = ev.results[i];
          const text = item?.[0]?.transcript?.trim();
          if (text) added += (added ? ' ' : '') + text;
        }
        if (added) {
          onChangePrompt((prev) => (prev.trim() ? `${prev.trimEnd()} ${added}` : added));
        }
      };
      rec.onerror = (ev) => {
        setIsDictating(false);
        speechRecRef.current = null;
        if (ev?.error && ev.error !== 'no-speech' && ev.error !== 'aborted') {
          onNotice(`语音听写中断：${ev.error}`);
        }
      };
      rec.onend = () => {
        setIsDictating(false);
        speechRecRef.current = null;
      };
      speechRecRef.current = rec;
      rec.start();
      setIsDictating(true);
      onNotice('语音听写已开启（再次点击或按 ⌘⇧D 停止）');
    } catch {
      setIsDictating(false);
      speechRecRef.current = null;
      onNotice('无法启动语音听写，请检查麦克风权限');
    }
  }

  function restoreStashEntry(entry: ThreadStashEntry) {
    onChangePrompt(entry.prompt);
    onChangeChips(entry.chips);
    setStashes(listThreadStashes(threadKey));
    setStashMenuOpen(false);
    setHistoryIdx(null);
    onNotice('已恢复暂存草稿');
    textareaRef.current?.focus();
  }

  function toggleDraftStash() {
    const hasCurrent = Boolean(prompt.trim() || chips.length > 0);
    if (hasCurrent) {
      const next = pushThreadStash(threadKey, { prompt, chips });
      setStashes(next);
      onChangePrompt('');
      onChangeChips([]);
      setCompactLongText(false);
      setHistoryIdx(null);
      onNotice(`当前草稿已压入暂存栈（共 ${next.length} 条 · 按 ⌘S 恢复最近一条）`);
    } else if (stashes.length > 0) {
      const popped = popLatestThreadStash(threadKey);
      if (popped) {
        restoreStashEntry(popped);
      }
    }
  }

  async function dispatchSubmit(explicitMode?: 'auto' | 'queue' | 'steer') {
    const dispatchMode =
      explicitMode ??
      resolveSubmitDispatchMode({
        composerMode,
        isRunning,
        isModEnter: false,
        pendingCrossHarness,
        runningEnterMode,
      });

    const submittedPrompt = prompt.trim();
    const submittedChips = [...chips];

    await onSubmit({
      dispatchMode,
      ...(pendingCrossHarness && pendingHarness
        ? {
            targetHarness: pendingHarness,
            targetChannelId: pendingChannelId ?? null,
            targetModel: pendingModel || undefined,
            targetEffort: pendingEffort || undefined,
          }
        : {}),
    });

    if (submittedPrompt || submittedChips.length > 0) {
      recordPromptHistory({
        threadKey,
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

  function handleComposerKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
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
      setModelPickerOpen((v) => !v);
      return;
    }

    // 1c. Mod+Shift+D: toggle voice dictation
    if (mod && e.shiftKey && e.key.toLowerCase() === 'd') {
      e.preventDefault();
      toggleVoiceDictation();
      return;
    }

    // 2. Cmd+S / Ctrl+S draft stash / restore
    if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      toggleDraftStash();
      return;
    }

    // 3. Popover navigation: `/` Slash & Skills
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
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        applySlashEntry(slashMatches[popoverIdx] ?? slashMatches[0]!);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setDismissedTriggerKey(triggerKey);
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
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        applySkillChip(dollarSkillMatches[popoverIdx] ?? dollarSkillMatches[0]!);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setDismissedTriggerKey(triggerKey);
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
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        applyAtMention(atItems[popoverIdx] ?? atItems[0]!);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setDismissedTriggerKey(triggerKey);
        setRemoteFileHits(null);
        return;
      }
    }

    // 4. Alt+ArrowUp (⌥↑) opens inline non-destructive editor on latest queued follow-up
    if (e.altKey && e.key === 'ArrowUp' && composerMode === 'task' && queueItems.length > 0) {
      e.preventDefault();
      const latest = queueItems[queueItems.length - 1];
      if (latest) {
        setEditingQueueId(latest.id);
      }
      return;
    }

    // 5. Prompt history recall (`ArrowUp` / `ArrowDown` / `Escape`)
    const selStart = e.currentTarget.selectionStart ?? 0;
    const selEnd = e.currentTarget.selectionEnd ?? 0;
    const noSelection = selStart === selEnd;
    if (!e.altKey && !e.shiftKey && !mod && noSelection) {
      if (e.key === 'ArrowUp' && (!prompt.trim() || (historyIdx !== null && selStart === 0))) {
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
            onChangePrompt(target.prompt);
            onChangeChips(target.chips);
            setCaretPos(0);
            window.requestAnimationFrame(() => {
              textareaRef.current?.setSelectionRange(0, 0);
            });
          }
          return;
        }
      }

      if (
        e.key === 'ArrowDown' &&
        historyIdx !== null &&
        (selStart === 0 || selStart === prompt.length)
      ) {
        const entries = getHistoryForThread(threadKey);
        e.preventDefault();
        const nextIdx = stepHistoryIndex(historyIdx, 'down', entries.length);
        if (nextIdx === null) {
          const restored = preRecallDraftRef.current;
          setHistoryIdx(null);
          onChangePrompt(restored.prompt);
          onChangeChips(restored.chips);
          setCaretPos(restored.prompt.length);
          window.requestAnimationFrame(() => {
            textareaRef.current?.setSelectionRange(restored.prompt.length, restored.prompt.length);
          });
        } else if (entries[nextIdx]) {
          const target = entries[nextIdx]!;
          setHistoryIdx(nextIdx);
          onChangePrompt(target.prompt);
          onChangeChips(target.chips);
          setCaretPos(0);
          window.requestAnimationFrame(() => {
            textareaRef.current?.setSelectionRange(0, 0);
          });
        }
        return;
      }

      if (e.key === 'Escape' && historyIdx !== null) {
        e.preventDefault();
        const restored = preRecallDraftRef.current;
        setHistoryIdx(null);
        onChangePrompt(restored.prompt);
        onChangeChips(restored.chips);
        setCaretPos(restored.prompt.length);
        return;
      }
    }

    // 6. Enter / Mod+Enter submit
    // On touch/coarse-pointer devices, plain Enter inserts a newline (soft keyboards have no Shift key).
    const finePointer = isFinePointerDevice();
    const isModEnter = mod && e.key === 'Enter';
    const isPlainEnter = finePointer && e.key === 'Enter' && !e.shiftKey && !mod;
    if (isPlainEnter || isModEnter) {
      e.preventDefault();
      const dispatchMode = resolveSubmitDispatchMode({
        composerMode,
        isRunning,
        isModEnter,
        pendingCrossHarness,
        runningEnterMode,
      });
      void dispatchSubmit(dispatchMode);
    }
  }

  function handleModelPickerSelect(
    nextHarness: HarnessKind,
    nextModel: string,
    nextEffort: string,
    nextChannelId?: string | null,
  ) {
    const normChannelId = nextChannelId ?? null;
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
      } else if (!isRunning) {
        setPendingHarness(null);
        setPendingChannelId(undefined);
        setPendingModel('');
        setPendingEffort('');
        void onImmediateSwitchHarness(nextHarness, nextModel, nextEffort, normChannelId);
      } else {
        setPendingHarness(nextHarness);
        setPendingChannelId(normChannelId);
        setPendingModel(nextModel);
        setPendingEffort(nextEffort);
      }
      return;
    }
    onChangeModel(nextModel, nextEffort);
  }

  const isCompactBar = barWidth < 680;
  const isNarrowBar = barWidth < 560;
  const moveCtxRingToOverflow = (isNarrowBar && isRunning) || barWidth < 360;
  const isMultiParallel = composerMode === 'new' && parallelChoices.length > 1;
  const showBaseBranch =
    composerMode === 'new' &&
    Boolean(activeProjectId) &&
    (draftMode === 'worktree' || isMultiParallel) &&
    Boolean(onChangeDraftBaseBranch);
  const toolsInOverflow =
    isMobileTouch ||
    isNarrowBar ||
    (composerMode === 'new'
      ? showBaseBranch
        ? barWidth < 690
        : barWidth < 600
      : isRunning
        ? barWidth < 640
        : barWidth < 520);

  const secondaryControls = (
    <>
      {/* Capability-Driven Permission Selector (Effort lives inside ModelPicker) */}
      <select
        className="cc-inline-select"
        value={currentPerm}
        aria-label="切换权限档位"
        onChange={(e) => onChangePerm(e.target.value as PermissionLevel)}
      >
        {supportedPermModes.map((perm) => (
          <option key={perm} value={perm}>
            {PERM_LABELS[perm] ?? perm}
          </option>
        ))}
      </select>

      {composerMode === 'new' && Boolean(activeProjectId) && (
        <select
          className="cc-inline-select"
          value={isMultiParallel ? 'worktree' : draftMode}
          disabled={isMultiParallel}
          onChange={(e) => onChangeDraftMode(e.target.value as WorktreeMode)}
          aria-label="目录模式"
          title={isMultiParallel ? '并行多模型模式固定使用隔离 Worktree' : '选择目录模式'}
        >
          <option value="worktree">隔离 Worktree</option>
          <option value="main_dir">主目录直写</option>
        </select>
      )}

      {showBaseBranch && onChangeDraftBaseBranch && (
        <BaseBranchPicker
          projectId={activeProjectId}
          value={draftBaseBranch}
          onChange={onChangeDraftBaseBranch}
        />
      )}

      {onTogglePlanMode && (
        <button
          type="button"
          className={`cc-mini-btn v3-plan-mode-btn v5-icon-pill-btn ${planMode ? 'active' : ''}`}
          aria-pressed={planMode}
          aria-label={planMode ? '关闭计划模式' : '开启计划模式'}
          data-tip={planMode ? '计划模式已开启（点击关闭）' : '开启计划模式（先规划后改）'}
          onClick={onTogglePlanMode}
        >
          <PlanChecksIcon size={14} />
        </button>
      )}
    </>
  );

  const inlineToolButtons = (
    <>
      <button
        type="button"
        className="cc-mini-btn v5-icon-pill-btn"
        aria-label="引用目录、文件与会话"
        data-tip="引用文件 / 目录 / 会话"
        data-kbd="@"
        onClick={() => {
          const pos = textareaRef.current?.selectionStart ?? prompt.length;
          const needsSpace = pos > 0 && !/\s/.test(prompt[pos - 1]!);
          const ins = needsSpace ? ' @' : '@';
          const next = replaceRange(prompt, pos, pos, ins);
          syncPromptAndCaret(next.text, next.caret);
          setOverflowOpen(false);
        }}
      >
        <AtSignIcon size={13} />
      </button>
      <button
        type="button"
        className="cc-mini-btn v5-icon-pill-btn"
        aria-label="打开斜杠技能命令"
        data-tip="技能与斜杠命令"
        data-kbd="/"
        onClick={() => {
          if (!prompt.trim()) {
            syncPromptAndCaret('/', 1);
          } else {
            const prefix = prompt.endsWith('\n') ? '' : '\n';
            const nextText = `${prompt}${prefix}/`;
            syncPromptAndCaret(nextText, nextText.length);
          }
          setOverflowOpen(false);
        }}
      >
        <SlashBoxIcon size={13} />
      </button>
      <button
        type="button"
        className={`cc-mini-btn v5-icon-pill-btn v3-mic-btn ${isDictating ? 'recording' : ''}`}
        aria-pressed={isDictating}
        data-tip={isDictating ? '停止语音听写' : '语音听写输入'}
        data-kbd="⌘⇧D"
        aria-label={isDictating ? '停止语音听写' : '开启语音听写'}
        onClick={() => {
          toggleVoiceDictation();
          setOverflowOpen(false);
        }}
      >
        <MicIcon size={13} />
      </button>
      <div className="v3-stash-wrap" ref={stashWrapRef}>
        <button
          type="button"
          className={`cc-mini-btn v5-icon-pill-btn ${stashes.length > 0 ? 'has-stash' : ''}`}
          aria-label="暂存草稿"
          data-tip={
            prompt.trim() || chips.length > 0
              ? '暂存当前草稿'
              : stashes.length > 0
                ? `已暂存 ${stashes.length} 条草稿`
                : '暂存草稿'
          }
          data-kbd="⌘S"
          onClick={() => {
            if (prompt.trim() || chips.length > 0) {
              toggleDraftStash();
              setOverflowOpen(false);
            } else if (stashes.length > 0) {
              if (stashUseSheet) setOverflowOpen(false);
              setStashMenuOpen((v) => !v);
            } else {
              onNotice('输入框为空，暂无可暂存内容');
            }
          }}
        >
          <ArchiveIcon size={13} />
          {stashes.length > 0 && <span className="v5-stash-count mono">{stashes.length}</span>}
        </button>
        {stashMenuOpen && stashes.length > 0 && !stashUseSheet && (
          <div ref={stashPopoverRef} className="v3-stash-popover" role="dialog" aria-label="多槽位草稿暂存栈">
            <div className="v3-stash-popover-head">
              <span>暂存草稿栈 ({stashes.length})</span>
              <button
                type="button"
                className={`cc-mini-btn ${clearStashConfirm.armed ? 'v3-inline-confirm-danger' : ''}`}
                onClick={() =>
                  clearStashConfirm.trigger(() => {
                    clearAllThreadStashes(threadKey);
                    setStashes([]);
                    setStashMenuOpen(false);
                  })
                }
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
                    onClick={() => {
                      const taken = takeThreadStashById(threadKey, entry.id);
                      if (taken) restoreStashEntry(taken);
                    }}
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
                      if (next.length === 0) setStashMenuOpen(false);
                    }}
                  >
                    <CloseIcon size={11} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
      {isMobileTouch && (
        <button
          type="button"
          className="cc-mini-btn"
          title="填充上一条历史提示词"
          onClick={() => {
            const history = getHistoryForThread(threadKey);
            if (history.length === 0) {
              onNotice('当前会话暂无历史提示词');
              return;
            }
            if (historyIdx === null) {
              preRecallDraftRef.current = { prompt, chips };
            }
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
      {composerMode === 'task' && (
        <button
          type="button"
          className={`cc-mini-btn v5-icon-pill-btn ${runningEnterMode === 'steer' ? 'active' : ''}`}
          aria-label={`运行中默认回车：${runningEnterMode === 'steer' ? '立即插队 Steer' : '加入排队'}`}
          data-tip={`运行中回车策略：${runningEnterMode === 'steer' ? '立即插队 Steer' : '加入排队'}（点击切换）`}
          onClick={toggleRunningEnterMode}
        >
          {runningEnterMode === 'steer' ? <ZapIcon size={13} /> : <QueueAddIcon size={13} />}
        </button>
      )}
    </>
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

  return (
    <div
      ref={composerRootRef}
      className={`cc-ide-composer ${dragOver ? 'drag-over' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
    >
      {/* Floating Dynamic `/` Slash Commands & Local Skills Popover */}
      {slashMatches.length > 0 && (
        <div
          ref={completionPopoverRef}
          className="cc-composer-popover"
          role="listbox"
          aria-label="斜杠命令与本地 Skills"
        >
          <div className="cc-popover-head v3-popover-head-bar">
            <span>
              斜杠命令与本地 Skills ({slashMatches.length})
              {!isMobileTouch && ' · Enter / Tab 确认'}
            </span>
              <button
                type="button"
                className="cc-mini-btn"
                disabled={skillsRefreshing}
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => {
                  void handleRefreshSkills();
                }}
              >
                <RefreshIcon size={11} className={skillsRefreshing ? 'v3-spin-icon' : ''} />{' '}
                {skillsRefreshing ? '扫描中…' : '刷新 Skills'}
              </button>
          </div>
          {slashMatches.map((item, idx) => (
            <button
              key={`${item.source}:${item.trigger}`}
              type="button"
              className={`cc-popover-row ${!isMobileTouch && idx === popoverIdx ? 'active' : ''}`}
              onPointerDown={(e) => e.preventDefault()}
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
              </span>
              <span className="v3-popover-desc">{item.description}</span>
            </button>
          ))}
        </div>
      )}

      {/* Floating Dynamic `$` Skills Popover (mid-sentence or start) */}
      {dollarSkillMatches.length > 0 && (
        <div
          ref={completionPopoverRef}
          className="cc-composer-popover"
          role="listbox"
          aria-label="插入 Skill Chip"
        >
          <div className="cc-popover-head v3-popover-head-bar">
            <span>
              $ 插入本地 Skill ({dollarSkillMatches.length})
              {!isMobileTouch && ' · Enter / Tab 插入 Chip'}
            </span>
              <button
                type="button"
                className="cc-mini-btn"
                disabled={skillsRefreshing}
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => {
                  void handleRefreshSkills();
                }}
              >
                <RefreshIcon size={11} className={skillsRefreshing ? 'v3-spin-icon' : ''} />{' '}
                {skillsRefreshing ? '扫描中…' : '刷新 Skills'}
              </button>
          </div>
          {dollarSkillMatches.map((item, idx) => (
            <button
              key={`dollar:${item.source}:${item.name}`}
              type="button"
              className={`cc-popover-row ${!isMobileTouch && idx === popoverIdx ? 'active' : ''}`}
              onPointerDown={(e) => e.preventDefault()}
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
              </span>
              <span className="v3-popover-desc">{item.description}</span>
            </button>
          ))}
        </div>
      )}

      {/* Floating Live `@` Workspace Folders, Files & Recent Threads Popover */}
      {atToken && atItems.length > 0 && (
        <div
          ref={completionPopoverRef}
          className="cc-composer-popover"
          role="listbox"
          aria-label="检索工作区目录、文件与会话"
        >
          <div className="cc-popover-head">
            @ 引用目录、文件与会话 ({atItems.length})
            {!isMobileTouch && ' · Enter / Tab 插入 Chip'}
          </div>
          {atItems.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              className={`cc-popover-row ${!isMobileTouch && idx === popoverIdx ? 'active' : ''}`}
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => {
                applyAtMention(item);
              }}
            >
              <span className="v3-popover-left">
                <span className="v3-skill-src-tag">
                  {item.kind === 'folder' ? '目录' : item.kind === 'file' ? '文件' : '会话'}
                </span>
                <span className="mono" style={{ color: 'var(--ink)' }}>
                  {item.kind === 'folder'
                    ? `${item.value}/`
                    : item.kind === 'file'
                      ? item.value
                      : item.label}
                </span>
              </span>
              {item.kind === 'thread' && item.sublabel && (
                <span className="v3-popover-desc mono">{item.sublabel}</span>
              )}
            </button>
          ))}
        </div>
      )}

      {/* Integrated Top Lips docked seamlessly above Composer Pod */}
      <div className="cc-composer-lips">
      {topBannerSlot}
      {/* Codex-style Docked Interactive Question Card (replaces generic Allow/Deny strip for user_question) */}
      {dockedQuestion && onSubmitDockedQuestion && (
        <DockedQuestionTray
          question={dockedQuestion}
          focusSignal={dockedQuestionFocusSignal}
          onSubmit={onSubmitDockedQuestion}
          onSkip={onSkipDockedQuestion}
          onOpenFilePath={onOpenFilePath}
          onJumpToBlock={onJumpToBlock}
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
          (ap) => ap.category !== 'user_question' && !extractQuestionsFromApproval(ap.rawInputJson),
        );
        if (composerMode !== 'task' || actionPendingApprovals.length === 0) return null;
        const firstAp = actionPendingApprovals[0]!;
        return (
          <div
            className={`v3-pending-approval-bar v3-security-surface ${approvalExpanded ? 'is-expanded' : ''}`}
            data-security-surface="true"
            role="region"
            aria-label="待审批快捷条"
          >
            <button
              type="button"
              className="v3-pending-approval-text-btn"
              aria-expanded={approvalExpanded}
              title={firstAp.title}
              onClick={() => setApprovalExpanded((v) => !v)}
            >
              <AlertCircleIcon size={13} style={{ flexShrink: 0 }} />
              <span className="v3-pending-approval-text">
                待审批 ({actionPendingApprovals.length})：{firstAp.title}
              </span>
            </button>
            {approvalExpanded && (firstAp.commandText || firstAp.filePath) && (
              <pre className="v3-pending-approval-preview mono">
                {firstAp.commandText || firstAp.filePath}
              </pre>
            )}
            <div className="v3-pending-approval-actions">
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
                    disabled={approvalBusyId === firstAp.id}
                    onClick={async () => {
                      setApprovalBusyId(firstAp.id);
                      try {
                        await onDecideApproval(firstAp.id, 'allow_once');
                        setApprovalExpanded(false);
                      } finally {
                        setApprovalBusyId(null);
                      }
                    }}
                  >
                    允许本次
                  </Button>
                )
              )}
              {onDecideApproval && (
                <Button
                  type="button"
                  size="sm"
                  variant="danger"
                  disabled={approvalBusyId === firstAp.id}
                  onClick={async () => {
                    setApprovalBusyId(firstAp.id);
                    try {
                      await onDecideApproval(firstAp.id, 'deny');
                      setApprovalExpanded(false);
                    } finally {
                      setApprovalBusyId(null);
                    }
                  }}
                >
                  拒绝
                </Button>
              )}
              {onJumpToBlock && (!isMobileTouch || approvalExpanded) && (
                <button
                  type="button"
                  className="cc-mini-btn"
                  onClick={() => onJumpToBlock(`ap-${firstAp.id}`)}
                >
                  定位
                </button>
              )}
            </div>
          </div>
        );
      })()}

      {/* Follow-up Queue Tray above Composer (Stage 5 non-destructive inline edit + reorder/merge/clear) */}
      {composerMode === 'task' && queueItems.length > 0 && (
        <QueueTray
          items={queueItems}
          busy={busy}
          editingItemId={editingQueueId}
          onStartEdit={setEditingQueueId}
          onSaveEdit={async (itemId, nextPrompt) => {
            await onUpdateQueueItem?.(itemId, nextPrompt);
          }}
          onReorder={async (idx, dir) => {
            await onReorderQueueItems?.(idx, dir);
          }}
          onMergeAll={async () => {
            await onMergeQueueItems?.();
          }}
          onClearAll={async () => {
            await onClearQueueItems?.();
          }}
          onPromote={onPromoteQueueItem}
          onDelete={onDeleteQueueItem}
          onResume={onResumeQueue}
        />
      )}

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
                disabled={busy}
                onClick={async () => {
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
                }}
              >
                中断并从断点继续执行
              </button>
            )}
            <button
              type="button"
              className="cc-mini-btn"
              disabled={busy}
              onClick={async () => {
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
              }}
            >
              中断并进入待命
            </button>
            <button
              type="button"
              className="cc-mini-btn"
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
              onClick={() => {
                const act = pendingContextConfirm;
                setPendingContextConfirm(null);
                void onResetContext?.(act);
              }}
            >
              {pendingContextConfirm === 'compact' ? '确认压缩' : '确认清空'}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setPendingContextConfirm(null)}
            >
              取消
            </Button>
          </div>
        </div>
      )}

      {/* Multi-slot Stashed Draft Quick-Restore Pill (`Cmd+S` restore) */}
      {stashes.length > 0 && !prompt.trim() && chips.length === 0 && (
        <div className="v3-stash-pill">
          <span className="v3-stash-label" style={{ minWidth: 0, flex: '1 1 160px' }}>
            <ArchiveIcon size={12} style={{ flexShrink: 0 }} />
            <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              已暂存 {stashes.length} 条草稿（最新：{stashes[0]!.prompt.slice(0, 38)}
              {stashes[0]!.prompt.length > 38 ? '…' : ''}
              {stashes[0]!.chips.length > 0 ? ` · ${stashes[0]!.chips.length} 引用` : ''}）
            </span>
          </span>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="cc-mini-btn" onClick={toggleDraftStash}>
              {isMobileTouch ? '恢复最新' : '恢复最新 (⌘S)'}
            </button>
            {stashes.length > 1 && (
              <button
                type="button"
                className="cc-mini-btn"
                onClick={() => {
                  if (stashUseSheet) setOverflowOpen(false);
                  setStashMenuOpen((v) => !v);
                }}
              >
                全部 ({stashes.length})
              </button>
            )}
            <button
              type="button"
              className={`cc-mini-btn ${clearStashConfirm.armed ? 'v3-inline-confirm-danger' : ''}`}
              onClick={() =>
                clearStashConfirm.trigger(() => {
                  clearAllThreadStashes(threadKey);
                  setStashes([]);
                  setStashMenuOpen(false);
                })
              }
            >
              {clearStashConfirm.armed ? '确认清空？' : '清空'}
            </button>
          </div>
        </div>
      )}
      </div>

      {/* Unified Seamless Floating Composer Pod */}
      <div className="cc-composer-pod">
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
            return (
              <span
                key={chip.id}
                className={`v3-ctx-chip kind-${chip.kind}`}
                title={jumpBlockId ? `${chip.value || chip.label}\n（点击跳回原消息）` : chip.value || chip.label}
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
                <button
                  type="button"
                  className="v3-ctx-chip-remove"
                  aria-label={`移除引用 ${chip.label}`}
                  onClick={() => onChangeChips((prev) => prev.filter((c) => c.id !== chip.id))}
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
                  <button
                    type="button"
                    className="cc-att-thumb-btn"
                    onClick={() => onZoomImage(att.previewUrl!, att.name)}
                    title={`点击预览：${att.name}`}
                  >
                    <img src={att.previewUrl} alt={att.name} className="cc-att-thumb" />
                  </button>
                ) : canPreviewText ? (
                  <button
                    type="button"
                    className="cc-att-text-trigger"
                    title={`点击预览文本附件：${att.name}`}
                    onClick={() => {
                      const decoded = decodeBase64Utf8(att.dataBase64);
                      setTextPreview({
                        name: att.name,
                        content: decoded,
                        onInsertInline: () => {
                          onChangeAttachments((prev) => prev.filter((x) => x.id !== att.id));
                          const next = prompt ? `${prompt}\n${decoded}` : decoded;
                          syncPromptAndCaret(next, next.length);
                        },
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
                      <span className="mono cc-att-size">{formatShortBytes(att.size)}</span>
                    </div>
                  </>
                )}
                {att.previewUrl && (
                  <div className="cc-att-meta">
                    <span className="mono cc-att-name" title={att.name}>
                      {att.name}
                    </span>
                    <span className="mono cc-att-size">{formatShortBytes(att.size)}</span>
                  </div>
                )}
                <button
                  type="button"
                  className="cc-att-remove"
                  aria-label={`移除 ${att.name}`}
                  onClick={() => onChangeAttachments((prev) => prev.filter((x) => x.id !== att.id))}
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* Plan Mode Active Indicator Strip (Stage 7) */}
      {planMode && (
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

      {/* Textarea (ALWAYS first textarea in Workbench DOM when queue isn't inline-editing!) */}
      <textarea
        ref={textareaRef}
        className={`cc-composer-input ${compactLongText ? 'compact' : ''}`}
        enterKeyHint={isMobileTouch ? 'enter' : 'send'}
        value={prompt}
        onChange={(e) => {
          setHistoryIdx(null);
          setDismissedTriggerKey(null);
          onChangePrompt(e.target.value);
          setCaretPos(e.target.selectionStart ?? e.target.value.length);
        }}
        onSelect={(e) => {
          setCaretPos(e.currentTarget.selectionStart ?? prompt.length);
        }}
        onClick={(e) => {
          setCaretPos(e.currentTarget.selectionStart ?? prompt.length);
        }}
        onKeyUp={(e) => {
          setCaretPos(e.currentTarget.selectionStart ?? prompt.length);
        }}
        onPaste={handlePaste}
        onKeyDown={handleComposerKeyDown}
        placeholder={
          isNarrowBar || isMobileTouch
            ? isRunning && !pendingCrossHarness
              ? 'AI 正在运行：输入排队或纠偏指令…'
              : composerMode === 'external'
                ? `向 ${effectiveHarness} 历史会话发送指令（支持 / 与 @）…`
                : `向 ${effectiveHarness} 发送指令（支持 / 命令与 @ 引用）…`
            : isRunning && !pendingCrossHarness
              ? runningEnterMode === 'steer'
                ? `AI 正在运行：⏎ 立即 Steer 纠偏 · ⌘⏎ 加入排队 · ⌥↑ 行内编辑末条 · ⌘⇧D 语音…`
                : `AI 正在运行：⏎ 加入排队 · ⌘⏎ Steer 纠偏 · ⌥↑ 行内编辑末条 · ⌘⇧D 语音…`
              : composerMode === 'external'
                ? `向 ${effectiveHarness} 历史会话发送指令（支持 / 命令、$ Skill、@ 句中引用文件与目录、↑ 历史、⌘⇧D 语音）…`
                : `向 ${effectiveHarness} 发送指令（支持 / 命令、$ Skill、@ 句中引用文件/目录/会话、↑ 历史、⌘S 暂存、⌘⇧D 语音）…`
        }
      />

      {/* Bottom Control Bar: ModelPicker + Responsive Secondary Controls + Context Ring + Queue/Steer/Send */}
      <div
        ref={composerBarRef}
        className={`cc-composer-bar ${isCompactBar ? 'is-compact' : ''} ${isNarrowBar ? 'is-narrow' : ''}`}
      >
        <div className="cc-composer-left">
          <ModelPicker
            open={modelPickerOpen}
            onOpenChange={setModelPickerOpen}
            composerMode={composerMode}
            activeHost={activeHost}
            modelCatalogs={modelCatalogs}
            modelChannels={modelChannels}
            quotas={quotas}
            modelsRefreshing={modelsRefreshing}
            onRefreshModels={onRefreshModels}
            onProbeChannelModels={onProbeChannelModels}
            onOpenChannelSettings={onOpenChannelSettings}
            effectiveHarness={effectiveHarness}
            effectiveChannelId={effectiveChannelId}
            effectiveModel={effectiveModel}
            effectiveEffort={effectiveEffort}
            pendingCrossHarness={pendingCrossHarness}
            parallelChoices={parallelChoices}
            onChangeParallelChoices={(next) => onChangeParallelChoices?.(next)}
            onSelectModel={handleModelPickerSelect}
            onChangeEffort={(nextEffort) => {
              if (pendingCrossHarness) {
                setPendingEffort(nextEffort);
              } else {
                onChangeEffort(nextEffort);
              }
            }}
          />

          {!(isNarrowBar || isMobileTouch) && secondaryControls}

          {/* File Attach (always directly accessible) */}
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*,.txt,.md,.json,.ts,.tsx,.js,.py,.go,.log,.csv,.pdf"
            multiple
            style={{ display: 'none' }}
            onChange={handleAttachFile}
          />
          <button
            type="button"
            className="cc-mini-btn v5-icon-pill-btn"
            data-tip="上传截图或文件"
            data-kbd="⌘V"
            aria-label="添加附件"
            onClick={() => fileInputRef.current?.click()}
          >
            <PaperclipIcon size={13} />
          </button>

          {!toolsInOverflow && inlineToolButtons}

          {/* Overflow Trigger: Desktop compact popover OR Mobile Portaled Visual Control-Deck Bottom Sheet */}
          {toolsInOverflow && (
            <div ref={overflowWrapRef} className="v3-overflow-wrap">
              <button
                type="button"
                className={`cc-mini-btn v5-icon-pill-btn v3-overflow-trigger ${isNarrowBar && planMode ? 'has-badge' : ''}`}
                aria-haspopup="dialog"
                aria-expanded={overflowOpen}
                aria-label="更多发送选项"
                data-tip="更多选项与工具"
                onClick={() => setOverflowOpen((v) => !v)}
              >
                <PlusIcon size={14} />
              </button>
              {overflowOpen && !isMobileTouch && (
                <div ref={overflowPopoverRef} className="v3-overflow-popover" role="dialog" aria-label="更多发送选项">
                  {isNarrowBar && <div className="v3-overflow-grid">{secondaryControls}</div>}
                  <div className={isNarrowBar ? 'v3-overflow-tools' : 'v3-overflow-tools no-border'}>
                    {inlineToolButtons}
                    {moveCtxRingToOverflow && composerMode === 'task' && contextUsage && (
                      <ContextUsageRing
                        usage={contextUsage}
                        busy={busy}
                        onCompact={onResetContext ? () => void onResetContext('compact') : undefined}
                      />
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="cc-composer-right">
          {composerMode === 'task' && contextUsage && !moveCtxRingToOverflow && (
            <ContextUsageRing
              usage={contextUsage}
              busy={busy}
              onCompact={onResetContext ? () => void onResetContext('compact') : undefined}
            />
          )}
          {historyIdx !== null && !isNarrowBar && (
            <span className="mono v3-history-badge" data-tip="使用 ↑/↓ 浏览历史，Esc 恢复当前草稿">
              #{historyIdx + 1}
            </span>
          )}

          {(() => {
            const hasDraftContent = Boolean(prompt.trim() || attachments.length > 0 || chips.length > 0);
            const showMobileStopOnly = isMobileTouch && isRunning && !pendingCrossHarness && !hasDraftContent;

            if (composerMode === 'task' && isRunning && !pendingCrossHarness) {
              return (
                <>
                  <button
                    type="button"
                    className={`v5-composer-icon-cta danger ${showMobileStopOnly ? 'round' : ''} ${interruptConfirm.armed ? 'is-armed' : ''}`}
                    disabled={busy}
                    aria-label={interruptConfirm.armed ? '确认中断当前运行' : '中断当前运行'}
                    data-tip={interruptConfirm.armed ? '再次点击确认中断' : '中断运行'}
                    onClick={() => {
                      if (!isFinePointerDevice()) {
                        interruptConfirm.trigger(() => onInterrupt());
                      } else {
                        void onInterrupt();
                      }
                    }}
                  >
                    <StopSquareIcon size={12} />
                    {interruptConfirm.armed && <span className="v5-arm-micro">确认?</span>}
                  </button>
                  {!showMobileStopOnly && (
                    <>
                      <button
                        type="button"
                        className={`v5-composer-icon-cta ${runningEnterMode === 'queue' ? 'primary' : 'soft'}`}
                        disabled={busy || !hasDraftContent}
                        onPointerDown={(e) => e.preventDefault()}
                        onClick={() => void dispatchSubmit('queue')}
                        aria-label="加入排队"
                        data-tip="加入排队"
                        data-kbd={runningEnterMode === 'queue' ? '⏎' : '⌘⏎'}
                      >
                        <QueueAddIcon size={15} />
                      </button>
                      <button
                        type="button"
                        className={`v5-composer-icon-cta ${runningEnterMode === 'steer' ? 'primary' : 'soft'}`}
                        disabled={busy || !hasDraftContent}
                        onPointerDown={(e) => e.preventDefault()}
                        onClick={() => void dispatchSubmit('steer')}
                        aria-label="立即插队 Steer"
                        data-tip="立即插队 Steer"
                        data-kbd={runningEnterMode === 'steer' ? '⏎' : '⌘⏎'}
                      >
                        <ZapIcon size={14} />
                      </button>
                    </>
                  )}
                </>
              );
            }

            const sendDisabled = busy || (composerMode === 'new' && !canCreateNew);
            const sendTip =
              composerMode === 'new'
                ? isMultiParallel
                  ? `并行创建 (${parallelChoices.length})`
                  : '创建并发送'
                : pendingCrossHarness
                  ? '跨引擎交接并发送'
                  : '发送';

            return (
              <button
                type="button"
                className={`v5-composer-icon-cta primary round ${busy ? 'is-busy' : ''}`}
                disabled={sendDisabled}
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => void dispatchSubmit('auto')}
                aria-label={sendTip}
                data-tip={sendTip}
                data-kbd={isMobileTouch ? undefined : '⏎'}
              >
                {isMultiParallel ? (
                  <span className="mono" style={{ fontSize: 11, fontWeight: 700 }}>
                    {parallelChoices.length}↑
                  </span>
                ) : (
                  <ArrowUpIcon size={16} />
                )}
              </button>
            );
          })()}
        </div>
      </div>
      </div>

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
              onClick={() => setOverflowOpen(false)}
            />
            <div
              ref={overflowPopoverRef}
              className="v5-mobile-control-sheet v5-composer-deck-sheet"
              role="dialog"
              aria-modal="true"
              aria-label="输入与执行参数控制板"
            >
              <div className="v5-sheet-grabber" aria-hidden="true" />

              {/* Top Row: 4 Quick-Insert Icon Buttons + Close */}
              <div className="v5-deck-top-strip">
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
                    if (!prompt.trim()) {
                      syncPromptAndCaret('/', 1);
                    } else {
                      const prefix = prompt.endsWith('\n') ? '' : '\n';
                      const nextText = `${prompt}${prefix}/`;
                      syncPromptAndCaret(nextText, nextText.length);
                    }
                    setOverflowOpen(false);
                  }}
                >
                  <SlashBoxIcon size={16} />
                  <span>技能</span>
                </button>
                <button
                  type="button"
                  className={`v5-cc-tile compact ${stashes.length > 0 ? 'accent' : ''}`}
                  onClick={() => {
                    if (prompt.trim() || chips.length > 0) {
                      toggleDraftStash();
                      setOverflowOpen(false);
                    } else if (stashes.length > 0) {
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
                <button
                  type="button"
                  className="v3-modal-close-btn"
                  aria-label="关闭控制板"
                  onClick={() => setOverflowOpen(false)}
                >
                  <CloseIcon size={15} />
                </button>
              </div>

              {/* 2x2 Visual Control-Center Deck */}
              <div className="v5-deck-grid-2">
                {/* 1. Reasoning Effort Cycle Tile */}
                <button
                  type="button"
                  className="v5-deck-tile"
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
                      <span className="v5-deck-sub">推理</span>
                    </span>
                  </span>
                  <SignalBarsIcon level={getEffortSignalLevel(effectiveEffort)} size={13} />
                </button>

                {/* 2. Permission / Worktree Mode Tile */}
                <div className="v5-deck-tile">
                  <span className="v5-deck-left">
                    <span className="v5-deck-ic-box">
                      <GitBranchIcon size={17} />
                    </span>
                    <span className="v5-deck-txt">
                      <select
                        className="v5-deck-select"
                        value={currentPerm}
                        aria-label="切换权限档位"
                        onChange={(e) => onChangePerm(e.target.value as PermissionLevel)}
                      >
                        {supportedPermModes.map((perm) => (
                          <option key={perm} value={perm}>
                            {PERM_LABELS[perm] ?? perm}
                          </option>
                        ))}
                      </select>
                      <span className="v5-deck-sub">权限</span>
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

                {/* 4. Context Ring & Compact OR Voice Dictation */}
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
                        <strong className="v5-deck-val">上下文</strong>
                        <span className="v5-deck-sub mono">
                          {Math.round(contextUsage.percent ?? 0)}%
                          {contextUsage.isWarning ? ' · 建议压缩' : ''}
                        </span>
                      </span>
                    </span>
                    {onResetContext && (
                      <button
                        type="button"
                        className="v4-rail-icon-btn"
                        aria-label="压缩上下文"
                        onClick={() => {
                          setOverflowOpen(false);
                          void onResetContext('compact');
                        }}
                      >
                        <CompressIcon size={14} />
                      </button>
                    )}
                  </div>
                ) : (
                  <button
                    type="button"
                    className={`v5-deck-tile ${isDictating ? 'active' : ''}`}
                    onClick={() => {
                      toggleVoiceDictation();
                      setOverflowOpen(false);
                    }}
                  >
                    <span className="v5-deck-left">
                      <span className="v5-deck-ic-box">
                        <MicIcon size={17} />
                      </span>
                      <span className="v5-deck-txt">
                        <strong className="v5-deck-val">语音</strong>
                        <span className="v5-deck-sub">{isDictating ? '录音中' : '听写'}</span>
                      </span>
                    </span>
                  </button>
                )}
              </div>

              {/* Extra New-Mode Worktree / Base Branch / History Row */}
              {(composerMode === 'new' || composerMode === 'task') && (
                <div className="v5-deck-extra-row">
                  {composerMode === 'new' && Boolean(activeProjectId) && (
                    <select
                      className="cc-inline-select"
                      value={isMultiParallel ? 'worktree' : draftMode}
                      disabled={isMultiParallel}
                      onChange={(e) => onChangeDraftMode(e.target.value as WorktreeMode)}
                      aria-label="目录模式"
                    >
                      <option value="worktree">隔离 Worktree</option>
                      <option value="main_dir">主目录直写</option>
                    </select>
                  )}
                  {showBaseBranch && onChangeDraftBaseBranch && (
                    <BaseBranchPicker
                      projectId={activeProjectId}
                      value={draftBaseBranch}
                      onChange={onChangeDraftBaseBranch}
                    />
                  )}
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
                  {composerMode === 'task' && (
                    <button
                      type="button"
                      className="cc-mini-btn"
                      onClick={toggleRunningEnterMode}
                    >
                      {runningEnterMode === 'steer' ? <ZapIcon size={13} /> : <QueueAddIcon size={13} />}
                      <span>回车：{runningEnterMode === 'steer' ? '插队 Steer' : '排队'}</span>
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
              onClick={() => setStashMenuOpen(false)}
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
                      onClick={() =>
                        clearStashConfirm.trigger(() => {
                          clearAllThreadStashes(threadKey);
                          setStashes([]);
                          setStashMenuOpen(false);
                        })
                      }
                    >
                      {clearStashConfirm.armed ? '确认清空？' : '清空全部'}
                    </button>
                    <button
                      type="button"
                      className="v3-model-sheet-close"
                      aria-label="关闭暂存草稿栈"
                      onClick={() => setStashMenuOpen(false)}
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
                      onClick={() => {
                        const taken = takeThreadStashById(threadKey, entry.id);
                        if (taken) restoreStashEntry(taken);
                      }}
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
                      className="v3-stash-slot-del"
                      aria-label="删除该暂存草稿"
                      title="删除此条暂存"
                      onClick={() => {
                        const next = deleteThreadStashById(threadKey, entry.id);
                        setStashes(next);
                        if (next.length === 0) setStashMenuOpen(false);
                      }}
                    >
                      <CloseIcon size={13} />
                    </button>
                  </div>
                ))}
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
