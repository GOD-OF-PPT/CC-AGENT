import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  ConfirmModal,
  hasActiveConfirmArm,
  useConfirmArm,
  useKeyedConfirmArm,
} from '../../components/ui/ConfirmArm';
import {
  BugIcon,
  CameraIcon,
  CheckCircleIcon,
  CloseIcon,
  DiffIcon,
  FeedbackIcon,
  RefreshIcon,
  SparkleIcon,
  TrashIcon,
  UploadIcon,
} from '../../components/ui/icons';
import { Badge, Banner, Button, FieldHint, StatePanel } from '../../components/ui/primitives';
import {
  learningsApi,
  type FeedbackClientContext,
  type FeedbackExecutionMode,
  type FeedbackKind,
  type FeedbackReportItem,
  type FeedbackStatus,
  type FeedbackSummaryCounts,
  type OptimizationStageRecord,
  type ProjectOptimizationRunDiffResponse,
} from '../../lib/api';
import {
  acquireModelSheetBodyLock,
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  isFinePointerDevice,
  useBackDismiss,
} from '../../lib/mobileTouch';
import { formatShortcutForOs } from '../../lib/shortcuts';
import { formatUiError } from '../../lib/uiError';
import {
  hasVisibleChildPopover,
  isTopmostModalContainer,
  useModalFocus,
} from '../../lib/useModalFocus';
import {
  canCaptureDisplayScreenshot,
  captureDisplayScreenshot,
  formatFeedbackBytes,
  MAX_FEEDBACK_SCREENSHOTS,
  processFeedbackImageFiles,
  type LocalFeedbackScreenshot,
} from './feedbackImageUtils';
import { hasRawMachineDiagnostic } from '../automations/automationDiagnostics';
import './feedback.css';

const DRAFT_STORAGE_KEY = 'cc_feedback_modal_draft_v1';
const MAX_MESSAGE_CHARS = 10_000;
const HISTORY_PAGE_SIZE = 12;

interface StoredFeedbackDraft {
  kind: FeedbackKind;
  executionMode: FeedbackExecutionMode;
  message: string;
  includeContext: boolean;
}

function loadDraft(): StoredFeedbackDraft {
  try {
    const raw = localStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) {
      return {
        kind: 'bug',
        executionMode: 'self_optimize_pipeline',
        message: '',
        includeContext: true,
      };
    }
    const parsed = JSON.parse(raw) as Partial<StoredFeedbackDraft>;
    return {
      kind: parsed.kind === 'optimization' ? 'optimization' : 'bug',
      executionMode:
        parsed.executionMode === 'resident_session' ? 'resident_session' : 'self_optimize_pipeline',
      message: typeof parsed.message === 'string' ? parsed.message.slice(0, MAX_MESSAGE_CHARS) : '',
      includeContext: parsed.includeContext !== false,
    };
  } catch {
    return {
      kind: 'bug',
      executionMode: 'self_optimize_pipeline',
      message: '',
      includeContext: true,
    };
  }
}

function saveDraft(draft: StoredFeedbackDraft): void {
  try {
    if (
      !draft.message.trim() &&
      draft.kind === 'bug' &&
      draft.executionMode === 'self_optimize_pipeline' &&
      draft.includeContext
    ) {
      localStorage.removeItem(DRAFT_STORAGE_KEY);
      return;
    }
    localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft));
  } catch {
    // ignore storage errors
  }
}

const STAGE_META: ReadonlyArray<{
  role: OptimizationStageRecord['role'];
  short: string;
}> = [
  { role: 'scanner', short: '① 扫描' },
  { role: 'architect', short: '② 方案' },
  { role: 'implementer', short: '③ 修复' },
  { role: 'reviewer', short: '④ 审核' },
  { role: 'tester', short: '⑤ 测试' },
  { role: 'evolver', short: '⑥ 沉淀' },
];

const MAX_INLINE_PATCH_CHARS = 6000;

function normalizeFeedbackStageStatus(
  status: OptimizationStageRecord['status'],
  feedbackStatus: FeedbackStatus,
): OptimizationStageRecord['status'] {
  if (feedbackStatus === 'running' || feedbackStatus === 'queued') {
    return status;
  }
  if (status === 'running') {
    return feedbackStatus === 'failed' ? 'failed' : 'passed';
  }
  if (status === 'pending') {
    return 'skipped';
  }
  return status;
}

function formatStageGlyph(status: OptimizationStageRecord['status']): string {
  switch (status) {
    case 'passed':
      return '✓';
    case 'running':
      return '●';
    case 'rework':
      return '↺';
    case 'failed':
      return '✗';
    case 'skipped':
      return '–';
    default:
      return '○';
  }
}

function formatStageStatusText(status: OptimizationStageRecord['status']): string {
  switch (status) {
    case 'passed':
      return '已通过';
    case 'running':
      return '执行中';
    case 'rework':
      return '返工中';
    case 'failed':
      return '失败';
    case 'skipped':
      return '已跳过';
    default:
      return '待执行';
  }
}

function formatStageDuration(ms?: number | null): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '';
  if (ms < 1000) return `${ms}ms`;
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m${sec % 60}s`;
}

function classifyDiffLine(line: string): 'hunk' | 'meta' | 'add' | 'del' | 'ctx' {
  if (line.startsWith('@@')) return 'hunk';
  if (line.startsWith('+++') || line.startsWith('---')) return 'meta';
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'del';
  return 'ctx';
}

function formatFeedbackStatusMeta(status: FeedbackStatus): {
  label: string;
  tone: 'default' | 'blue' | 'green' | 'amber' | 'red' | 'purple';
} {
  switch (status) {
    case 'queued':
      return { label: '排队等待优化', tone: 'amber' };
    case 'running':
      return { label: '自优化执行中', tone: 'blue' };
    case 'review_ready':
      return { label: '待确认合入', tone: 'purple' };
    case 'completed':
      return { label: '已优化反馈', tone: 'green' };
    case 'discarded':
      return { label: '已驳回丢弃', tone: 'default' };
    case 'failed':
      return { label: '需人工介入', tone: 'red' };
  }
}

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatContextPreview(ctx: FeedbackClientContext): string {
  const parts: string[] = [];
  if (ctx.view) parts.push(ctx.view);
  if (ctx.viewportWidth && ctx.viewportHeight) {
    parts.push(`${ctx.viewportWidth}×${ctx.viewportHeight}`);
  }
  if (ctx.themePreset || ctx.themeMode) {
    parts.push([ctx.themePreset, ctx.themeMode].filter(Boolean).join('/'));
  }
  if (ctx.activeProjectName) parts.push(ctx.activeProjectName);
  if (ctx.activeTaskId) parts.push(`会话 ${ctx.activeTaskId.slice(0, 12)}`);
  return parts.join(' · ');
}

function FeedbackText({ text, diagnostic = false }: { text: string; diagnostic?: boolean }) {
  const firstLine = text.split('\n', 1)[0]?.trim() || '';
  const diagnosticOnly =
    diagnostic || hasRawMachineDiagnostic(firstLine) || firstLine.startsWith('```');
  const characters = Array.from(firstLine);
  if (!diagnosticOnly && firstLine === text && characters.length <= 45) {
    return <p className="cc-feedback-item-message">{text}</p>;
  }
  const preview = diagnosticOnly ? '' : characters.slice(0, 44).join('').trim();
  return (
    <details className="cc-feedback-full-text">
      <summary tabIndex={0}>
        {preview && (
          <span>
            {preview}
            {preview.length < firstLine.length && '…'}
          </span>
        )}
        <strong>{diagnosticOnly ? '查看诊断' : '查看全文'}</strong>
      </summary>
      <p className="cc-feedback-item-message">{text}</p>
    </details>
  );
}

export interface FeedbackModalProps {
  open: boolean;
  initialTab?: 'submit' | 'history';
  highlightFeedbackId?: string | null;
  feedbacks: FeedbackReportItem[];
  summary: FeedbackSummaryCounts | null;
  loadingList?: boolean;
  listError?: string | null;
  contextSnapshot: FeedbackClientContext;
  onClose: () => void;
  onRefreshList: () => Promise<void>;
  onFeedbackChanged: (item: FeedbackReportItem) => void;
  onOpenSelfOptimizeConsole: () => void;
  onOpenTask: (taskId: string) => void;
  onToast: (
    message: string,
    opts?: { tone?: 'info' | 'success' | 'warning' | 'error' },
  ) => void;
}

export function FeedbackModal({
  open,
  initialTab = 'submit',
  highlightFeedbackId = null,
  feedbacks,
  summary,
  loadingList = false,
  listError = null,
  contextSnapshot,
  onClose,
  onRefreshList,
  onFeedbackChanged,
  onOpenSelfOptimizeConsole,
  onOpenTask,
  onToast,
}: FeedbackModalProps) {
  const idPrefix = useId();
  const [activeTab, setActiveTab] = useState<'submit' | 'history'>(initialTab);
  const [draft, setDraft] = useState<StoredFeedbackDraft>(() => loadDraft());
  const [screenshots, setScreenshots] = useState<LocalFeedbackScreenshot[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [capturingScreen, setCapturingScreen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formNotice, setFormNotice] = useState<string | null>(null);

  const [historyLimit, setHistoryLimit] = useState(HISTORY_PAGE_SIZE);
  const [historyFilter, setHistoryFilter] = useState<'all' | 'active' | 'review' | 'done'>('all');
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [expandedDiffRunId, setExpandedDiffRunId] = useState<string | null>(null);
  const [diffByRunId, setDiffByRunId] = useState<Record<string, ProjectOptimizationRunDiffResponse>>(
    {},
  );
  const [loadingDiffRunIds, setLoadingDiffRunIds] = useState<Record<string, boolean>>({});
  const [diffErrorByRunId, setDiffErrorByRunId] = useState<Record<string, string>>({});
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [rejectNotesById, setRejectNotesById] = useState<Record<string, string>>({});
  const [lightbox, setLightbox] = useState<{ url: string; title: string } | null>(null);
  const [lightboxImgError, setLightboxImgError] = useState(false);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [brokenAttachmentIds, setBrokenAttachmentIds] = useState<Record<string, boolean>>({});
  const [refreshingList, setRefreshingList] = useState(false);

  const mergeConfirm = useKeyedConfirmArm(4000);
  const clearDraftConfirm = useConfirmArm(3500);
  const { armedKey: mergeArmedKey, disarm: disarmMerge } = mergeConfirm;
  const { armed: clearDraftArmed, disarm: disarmClearDraft } = clearDraftConfirm;

  const backdropRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const guideRef = useRef<HTMLDetailsElement>(null);
  const pendingFocusId = useRef<string | null>(null);
  const scrollBodyRef = useRef<HTMLDivElement | null>(null);
  const lightboxBackdropRef = useRef<HTMLDivElement | null>(null);
  const lightboxCardRef = useRef<HTMLDivElement | null>(null);
  const lightboxTriggerRef = useRef<HTMLElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const rejectInputRef = useRef<HTMLInputElement | null>(null);
  const prevRejectingIdRef = useRef<string | null>(null);
  const submitTabRef = useRef<HTMLButtonElement | null>(null);
  const historyTabRef = useRef<HTMLButtonElement | null>(null);
  const kindRadioRefs = useRef<Record<FeedbackKind, HTMLButtonElement | null>>({
    bug: null,
    optimization: null,
  });
  const modeRadioRefs = useRef<Record<FeedbackExecutionMode, HTMLButtonElement | null>>({
    self_optimize_pipeline: null,
    resident_session: null,
  });

  const screenshotsRef = useRef<LocalFeedbackScreenshot[]>(screenshots);
  screenshotsRef.current = screenshots;

  const submitInFlightRef = useRef(false);
  const captureInFlightRef = useRef(false);
  const actionInFlightRef = useRef(false);
  const refreshInFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const openGenRef = useRef(0);
  const draftEpochRef = useRef(0);
  const loadingDiffRunIdsRef = useRef<Record<string, boolean>>({});

  const isSubmitFormLocked = submitting || capturingScreen;
  const isModalBusy = isSubmitFormLocked || Boolean(busyActionKey);
  const hasDraftContent = draft.message.trim().length > 0 || screenshots.length > 0;
  const hasUnsavedRejectNote = useMemo(
    () => Object.values(rejectNotesById).some((v) => v.trim().length > 0),
    [rejectNotesById],
  );

  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const isModalBusyRef = useRef(isModalBusy);
  isModalBusyRef.current = isModalBusy;
  const discardConfirmOpenRef = useRef(discardConfirmOpen);
  discardConfirmOpenRef.current = discardConfirmOpen;
  const hasUnsavedRejectNoteRef = useRef(hasUnsavedRejectNote);
  hasUnsavedRejectNoteRef.current = hasUnsavedRejectNote;
  const rejectingIdRef = useRef(rejectingId);
  rejectingIdRef.current = rejectingId;
  const busyActionKeyRef = useRef(busyActionKey);
  busyActionKeyRef.current = busyActionKey;
  const lightboxRef = useRef(lightbox);
  lightboxRef.current = lightbox;
  const mergeArmedRef = useRef(mergeArmedKey !== null);
  mergeArmedRef.current = mergeArmedKey !== null;
  const clearDraftArmedRef = useRef(clearDraftArmed);
  clearDraftArmedRef.current = clearDraftArmed;

  const filteredFeedbacks = useMemo(() => {
    if (historyFilter === 'active') {
      return feedbacks.filter((f) => f.status === 'running' || f.status === 'queued');
    }
    if (historyFilter === 'review') {
      return feedbacks.filter((f) => f.status === 'review_ready');
    }
    if (historyFilter === 'done') {
      return feedbacks.filter(
        (f) => f.status === 'completed' || f.status === 'failed' || f.status === 'discarded',
      );
    }
    return feedbacks;
  }, [feedbacks, historyFilter]);

  // A notification can point beyond the first page, including during a refresh.
  const highlightedIndex =
    activeTab === 'history' && highlightFeedbackId
      ? filteredFeedbacks.findIndex((item) => item.id === highlightFeedbackId)
      : -1;
  const visibleFeedbacks = filteredFeedbacks.slice(
    0,
    Math.max(historyLimit, highlightedIndex + 1),
  );
  const remaining = filteredFeedbacks.length - visibleFeedbacks.length;

  const supportsScreenCapture = useMemo(() => canCaptureDisplayScreenshot(), []);
  const submitShortcutLabel = useMemo(() => formatShortcutForOs('⌘⏎'), []);
  const pasteShortcutLabel = useMemo(() => formatShortcutForOs('⌘V'), []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const openLightbox = useCallback(
    (url: string, title: string, triggerEl?: HTMLElement | null) => {
      lightboxTriggerRef.current =
        triggerEl ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      setLightboxImgError(false);
      setLightbox({ url, title });
    },
    [],
  );

  const closeLightbox = useCallback((restoreFocus = true) => {
    const trigger = lightboxTriggerRef.current;
    lightboxTriggerRef.current = null;
    setLightbox(null);
    setLightboxImgError(false);
    if (restoreFocus) {
      window.requestAnimationFrame(() => {
        const target = trigger && trigger.isConnected ? trigger : cardRef.current;
        if (target && target.isConnected) {
          target.focus();
        }
      });
    }
  }, []);

  const closeRejectBox = useCallback((restoreFocus = false) => {
    const closingId = rejectingIdRef.current;
    if (!closingId) return;
    if (busyActionKeyRef.current === `${closingId}:discard`) return;
    setRejectingId(null);
    if (restoreFocus) {
      window.requestAnimationFrame(() => {
        const trigger = Array.from(
          cardRef.current?.querySelectorAll<HTMLButtonElement>(
            'button[data-feedback-reject-trigger]',
          ) ?? [],
        ).find((el) => el.getAttribute('data-feedback-reject-trigger') === closingId);
        if (trigger && trigger.isConnected && !trigger.disabled) {
          trigger.focus();
        }
      });
    }
  }, []);

  const closeCleanly = useCallback(() => {
    draftEpochRef.current += 1;
    screenshotsRef.current = [];
    setScreenshots([]);
    setRejectNotesById({});
    setRejectingId(null);
    lightboxTriggerRef.current = null;
    setLightbox(null);
    setLightboxImgError(false);
    setDiscardConfirmOpen(false);
    disarmMerge();
    disarmClearDraft();
    onClose();
  }, [disarmMerge, disarmClearDraft, onClose]);

  const handleClearDraft = useCallback(() => {
    draftEpochRef.current += 1;
    setDraft((prev) => ({ ...prev, message: '' }));
    screenshotsRef.current = [];
    setScreenshots([]);
    setFormError(null);
    setFormNotice(null);
  }, []);

  const dismissGuide = useCallback(() => {
    const guide = guideRef.current;
    if (!guide?.open) return false;
    guide.open = false;
    guide.querySelector('summary')?.focus();
    return true;
  }, []);

  const requestClose = useCallback(() => {
    if (isModalBusyRef.current || discardConfirmOpenRef.current) return;
    if (screenshotsRef.current.length > 0 || hasUnsavedRejectNoteRef.current) {
      setDiscardConfirmOpen(true);
      return;
    }
    closeCleanly();
  }, [closeCleanly]);

  // Sync tab when reopened and clean stale transient sub-states on close
  useEffect(() => {
    openGenRef.current += 1;
    if (!open) {
      setRejectingId(null);
      setRejectNotesById({});
      lightboxTriggerRef.current = null;
      setLightbox(null);
      setLightboxImgError(false);
      setDiscardConfirmOpen(false);
      setDragOver(false);
      setBrokenAttachmentIds({});
      disarmMerge();
      disarmClearDraft();
      return;
    }
    setHistoryLimit(HISTORY_PAGE_SIZE);
    setActiveTab(initialTab);
    if (highlightFeedbackId) {
      setHistoryFilter('all');
    }
    setFormError(null);
    setFormNotice(null);
    setDiscardConfirmOpen(false);
  }, [open, initialTab, highlightFeedbackId, disarmMerge, disarmClearDraft]);

  // Auto-disarm two-step ConfirmArm guards when context changes or target leaves view
  useEffect(() => {
    disarmMerge();
  }, [historyFilter, disarmMerge]);

  useEffect(() => {
    if (!mergeArmedKey) return;
    if (!open || activeTab !== 'history' || Boolean(busyActionKey)) {
      disarmMerge();
      return;
    }
    const target = filteredFeedbacks.find((f) => f.id === mergeArmedKey);
    if (!target || target.status !== 'review_ready') {
      disarmMerge();
    }
  }, [open, activeTab, busyActionKey, filteredFeedbacks, mergeArmedKey, disarmMerge]);

  useEffect(() => {
    if (!clearDraftArmed) return;
    if (!open || activeTab !== 'submit' || isSubmitFormLocked || !hasDraftContent) {
      disarmClearDraft();
    }
  }, [open, activeTab, isSubmitFormLocked, hasDraftContent, clearDraftArmed, disarmClearDraft]);

  // Auto-clear rejectingId on close, tab switch, filter change, or status transition
  // (keep rejectNotesById draft text intact so unsaved notes are not silently lost)
  useEffect(() => {
    if (!rejectingId) return;
    if (
      !open ||
      activeTab !== 'history' ||
      !filteredFeedbacks.some((f) => f.id === rejectingId && f.status === 'review_ready')
    ) {
      setRejectingId(null);
    }
  }, [open, activeTab, filteredFeedbacks, rejectingId]);

  // One-shot focus onto reject input only when transitioning into rejectingId
  useEffect(() => {
    if (rejectingId && rejectingId !== prevRejectingIdRef.current) {
      const raf = window.requestAnimationFrame(() => {
        rejectInputRef.current?.focus();
      });
      prevRejectingIdRef.current = rejectingId;
      return () => window.cancelAnimationFrame(raf);
    }
    prevRejectingIdRef.current = rejectingId;
  }, [rejectingId]);

  // Restore the reading position when the last "more" button leaves the DOM.
  useEffect(() => {
    const id = pendingFocusId.current;
    if (!id) return;
    pendingFocusId.current = null;
    const cards = cardRef.current?.querySelectorAll<HTMLElement>('.cc-feedback-item-card');
    Array.from(cards ?? []).find((el) => el.dataset.testid === 'feedback-item-' + id)?.focus();
  }, [historyLimit]);

  // Reset modal inner scroll offset when switching tabs (PWA hierarchy invariant)
  useEffect(() => {
    if (!open) return;
    if (scrollBodyRef.current) {
      scrollBodyRef.current.scrollTop = 0;
    }
  }, [open, activeTab]);

  // Auto-scroll highlighted feedback card into view (e.g. from Push deep-link)
  useEffect(() => {
    if (!open || activeTab !== 'history' || !highlightFeedbackId) return;
    if (highlightedIndex < 0) return;
    const cardEl = cardRef.current?.querySelectorAll<HTMLElement>(
      '.cc-feedback-item-card',
    )[highlightedIndex];
    if (cardEl && typeof cardEl.scrollIntoView === 'function') {
      cardEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [open, activeTab, highlightFeedbackId, highlightedIndex, feedbacks.length]);

  // Persist text/option draft automatically
  useEffect(() => {
    saveDraft(draft);
  }, [draft]);

  // Acquire ref-counted body sheet lock while FeedbackModal is open
  useEffect(() => {
    if (!open) return;
    return acquireModelSheetBodyLock();
  }, [open]);

  // Lock background touch scrolling and isolate inner scroll bodies (including diff patch scroll)
  useEffect(() => {
    if (!open) return;
    const detachBackdrop = backdropRef.current
      ? attachBackdropTouchLock(backdropRef.current)
      : undefined;
    const detachCard = cardRef.current
      ? attachTouchScrollGuard(cardRef.current, {
          verticalScrollSelectors: ['.cc-feedback-diff-patch', '.v3-modal-scroll-body'],
          horizontalScrollSelectors: ['.cc-feedback-diff-patch'],
        })
      : undefined;
    return () => {
      detachBackdrop?.();
      detachCard?.();
    };
  }, [open]);

  // Lock Lightbox backdrop and card touch scroll when open
  useEffect(() => {
    if (!open || !lightbox) return;
    const detachBackdrop = lightboxBackdropRef.current
      ? attachBackdropTouchLock(lightboxBackdropRef.current)
      : undefined;
    const detachCard = lightboxCardRef.current
      ? attachTouchScrollGuard(lightboxCardRef.current)
      : undefined;
    return () => {
      detachBackdrop?.();
      detachCard?.();
    };
  }, [open, lightbox]);

  // Dismiss the explanation when focus moves, including non-focusable pointer targets.
  useEffect(() => {
    if (!open) return;
    const dismissOutside = (event: Event) => {
      const guide = guideRef.current;
      if (guide?.open && event.target instanceof Node && !guide.contains(event.target)) {
        guide.open = false;
      }
    };
    document.addEventListener('pointerdown', dismissOutside, true);
    document.addEventListener('focusin', dismissOutside, true);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true);
      document.removeEventListener('focusin', dismissOutside, true);
    };
  }, [open]);

  // Escape belongs to the innermost feedback surface.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (discardConfirmOpenRef.current) return;
      if (
        guideRef.current?.open &&
        cardRef.current &&
        isTopmostModalContainer(cardRef.current)
      ) {
        e.preventDefault();
        e.stopPropagation();
        dismissGuide();
        return;
      }
      if (hasActiveConfirmArm()) return;

      if (lightbox) {
        if (!isTopmostModalContainer(lightboxCardRef.current)) return;
        e.preventDefault();
        e.stopPropagation();
        closeLightbox(true);
        return;
      }

      if (
        rejectingId &&
        activeTab === 'history' &&
        Boolean(cardRef.current?.querySelector('.cc-feedback-reject-box[data-escape-trap="true"]'))
      ) {
        if (!isTopmostModalContainer(cardRef.current)) return;
        if (hasVisibleChildPopover({ container: cardRef.current })) return;
        e.preventDefault();
        e.stopPropagation();
        if (busyActionKeyRef.current === `${rejectingId}:discard`) return;
        closeRejectBox(true);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, activeTab, lightbox, rejectingId, closeLightbox, closeRejectBox, dismissGuide]);

  // Single stable LIFO back-gesture dismissal handler
  useBackDismiss(
    open,
    () => {
      if (discardConfirmOpenRef.current) {
        return false;
      }
      if (lightboxRef.current) {
        closeLightbox(true);
        return false;
      }
      if (dismissGuide()) return false;
      if (isModalBusyRef.current) {
        return false;
      }
      if (mergeArmedRef.current || clearDraftArmedRef.current) {
        disarmMerge();
        disarmClearDraft();
        return false;
      }
      if (
        rejectingIdRef.current &&
        activeTabRef.current === 'history' &&
        Boolean(cardRef.current?.querySelector('.cc-feedback-reject-box[data-escape-trap="true"]'))
      ) {
        if (busyActionKeyRef.current === `${rejectingIdRef.current}:discard`) {
          return false;
        }
        closeRejectBox(true);
        return false;
      }
      if (screenshotsRef.current.length > 0 || hasUnsavedRejectNoteRef.current) {
        setDiscardConfirmOpen(true);
        return false;
      }
      closeCleanly();
      return true;
    },
    'feedback-modal',
  );

  // Pin initialFocusSelector at mount so viewport resizes across 860px never tear down useModalFocus
  const [stableInitialFocusSelector] = useState<string>(() =>
    isFinePointerDevice() ? '.cc-feedback-textarea' : '.v3-modal-close-btn',
  );
  useModalFocus({
    open,
    containerRef: cardRef,
    onClose: requestClose,
    canClose: !isModalBusy && !discardConfirmOpen,
    initialFocusSelector: stableInitialFocusSelector,
  });
  useModalFocus({
    open: open && Boolean(lightbox),
    containerRef: lightboxCardRef,
    onClose: () => closeLightbox(true),
    handleEscape: false,
    restoreFocus: false,
  });

  const handleRefreshList = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (refreshInFlightRef.current) return;
      refreshInFlightRef.current = true;
      if (!opts?.silent) {
        setRefreshingList(true);
        setBrokenAttachmentIds({});
      }
      try {
        await onRefreshList();
      } catch (err) {
        if (!opts?.silent && mountedRef.current) {
          onToast(formatUiError(err, '刷新反馈列表失败，请重试'), { tone: 'error' });
        }
      } finally {
        refreshInFlightRef.current = false;
        if (mountedRef.current && !opts?.silent) {
          setRefreshingList(false);
        }
      }
    },
    [onRefreshList, onToast],
  );

  const handleAddFiles = useCallback(async (files: FileList | File[]) => {
    if (submitInFlightRef.current || captureInFlightRef.current) return;
    const list = Array.from(files);
    if (list.length === 0) return;
    const gen = openGenRef.current;
    const draftEpoch = draftEpochRef.current;
    setFormError(null);
    const { added, errors } = await processFeedbackImageFiles(list, screenshotsRef.current);
    if (!mountedRef.current || openGenRef.current !== gen || draftEpochRef.current !== draftEpoch) {
      return;
    }
    if (added.length > 0) {
      setScreenshots((prev) => {
        const next = [...prev, ...added].slice(0, MAX_FEEDBACK_SCREENSHOTS);
        screenshotsRef.current = next;
        return next;
      });
    }
    if (errors.length > 0) {
      setFormError(
        errors.length === 1
          ? (errors[0] ?? '部分截图未能添加')
          : `${errors[0]}（另有 ${errors.length - 1} 张未通过）`,
      );
    }
  }, []);

  const handlePaste = useCallback(
    (e: ReactClipboardEvent<HTMLElement>) => {
      if (activeTab !== 'submit' || isSubmitFormLocked) return;
      const items = e.clipboardData?.items;
      if (!items || items.length === 0) return;
      const imageFiles: File[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (!item || item.kind !== 'file') continue;
        const file = item.getAsFile();
        if (file && (file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(file.name))) {
          imageFiles.push(file);
        }
      }
      if (imageFiles.length > 0) {
        e.preventDefault();
        void handleAddFiles(imageFiles);
      }
    },
    [activeTab, isSubmitFormLocked, handleAddFiles],
  );

  const handleDrop = useCallback(
    (e: ReactDragEvent<HTMLElement>) => {
      e.preventDefault();
      e.stopPropagation();
      setDragOver(false);
      if (activeTab !== 'submit' || isSubmitFormLocked) return;
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        void handleAddFiles(e.dataTransfer.files);
      }
    },
    [activeTab, isSubmitFormLocked, handleAddFiles],
  );

  const handleCaptureScreen = async () => {
    if (captureInFlightRef.current || submitInFlightRef.current || capturingScreen || submitting) {
      return;
    }
    if (screenshotsRef.current.length >= MAX_FEEDBACK_SCREENSHOTS) {
      setFormError(`已达 ${MAX_FEEDBACK_SCREENSHOTS} 张截图上限，请先移除已有截图`);
      return;
    }
    const gen = openGenRef.current;
    const draftEpoch = draftEpochRef.current;
    captureInFlightRef.current = true;
    setFormError(null);
    setCapturingScreen(true);
    try {
      const existingBytes = screenshotsRef.current.reduce((sum, s) => sum + s.sizeBytes, 0);
      const shot = await captureDisplayScreenshot({ existingBytes });
      if (!mountedRef.current || openGenRef.current !== gen || draftEpochRef.current !== draftEpoch) {
        return;
      }
      if (shot) {
        setScreenshots((prev) => {
          const next = [...prev, shot].slice(0, MAX_FEEDBACK_SCREENSHOTS);
          screenshotsRef.current = next;
          return next;
        });
        setFormNotice(`已截取当前画面（${formatFeedbackBytes(shot.sizeBytes)}）`);
      }
    } catch (err) {
      if (!mountedRef.current || openGenRef.current !== gen || draftEpochRef.current !== draftEpoch) {
        return;
      }
      setFormError(formatUiError(err, '截取当前画面失败，请尝试粘贴或上传系统截图'));
    } finally {
      captureInFlightRef.current = false;
      if (mountedRef.current) {
        setCapturingScreen(false);
      }
    }
  };

  const handleSubmit = async () => {
    if (submitInFlightRef.current || captureInFlightRef.current || submitting || capturingScreen) {
      return;
    }
    const trimmed = draft.message.trim();
    if (!trimmed) {
      setFormError('请填写遇到的问题或期望优化的点');
      textareaRef.current?.focus();
      return;
    }
    submitInFlightRef.current = true;
    setSubmitting(true);
    setFormError(null);
    setFormNotice(null);
    try {
      const res = await learningsApi.submitFeedback({
        message: trimmed,
        kind: draft.kind,
        executionMode: draft.executionMode,
        attachments: screenshotsRef.current.map((s) => ({
          name: s.name,
          mimeType: s.mimeType,
          dataBase64: s.dataBase64,
        })),
        context: draft.includeContext ? contextSnapshot : null,
        fromTaskId: contextSnapshot.activeTaskId ?? null,
      });
      if (!mountedRef.current) return;
      onFeedbackChanged(res.feedback);
      draftEpochRef.current += 1;
      setDraft({
        kind: draft.kind,
        executionMode: draft.executionMode,
        message: '',
        includeContext: draft.includeContext,
      });
      screenshotsRef.current = [];
      setScreenshots([]);
      disarmClearDraft();
      setActiveTab('history');
      onToast(
        res.delivery === 'queued'
          ? '反馈已持久记录并进入 CC-AGENT 自优化队列，空出沙箱/宿主机在线后自动修复'
          : draft.executionMode === 'resident_session'
            ? '反馈已投递至 CC-AGENT 常驻自优化管家，正在定位修复…'
            : '反馈已启动 CC-AGENT 6 角色隔离自优化流水线，完成后将主动通知您',
        { tone: 'success' },
      );
      void handleRefreshList({ silent: true });
    } catch (err) {
      if (!mountedRef.current) return;
      setFormError(formatUiError(err, '提交反馈失败，您的文字与截图已保留，请重试'));
    } finally {
      submitInFlightRef.current = false;
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  const handleTextareaKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || isSubmitFormLocked) return;
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void handleSubmit();
    }
  };

  const handleTabsKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    let nextTab: 'submit' | 'history' | null = null;
    if (e.key === 'Home') {
      nextTab = 'submit';
    } else if (e.key === 'End') {
      nextTab = 'history';
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      nextTab = activeTab === 'submit' ? 'history' : 'submit';
    }
    if (!nextTab) return;
    e.preventDefault();
    setActiveTab(nextTab);
    if (nextTab === 'history') {
      void handleRefreshList({ silent: true });
    }
    (nextTab === 'submit' ? submitTabRef : historyTabRef).current?.focus();
  };

  const handleKindRadioKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || isSubmitFormLocked) return;
    let nextKind: FeedbackKind | null = null;
    if (e.key === 'Home') {
      nextKind = 'bug';
    } else if (e.key === 'End') {
      nextKind = 'optimization';
    } else if (
      e.key === 'ArrowLeft' ||
      e.key === 'ArrowUp' ||
      e.key === 'ArrowRight' ||
      e.key === 'ArrowDown'
    ) {
      nextKind = draft.kind === 'bug' ? 'optimization' : 'bug';
    }
    if (!nextKind) return;
    e.preventDefault();
    setDraft((prev) => ({ ...prev, kind: nextKind }));
    kindRadioRefs.current[nextKind]?.focus();
  };

  const handleModeRadioKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || isSubmitFormLocked) return;
    let nextMode: FeedbackExecutionMode | null = null;
    if (e.key === 'Home') {
      nextMode = 'self_optimize_pipeline';
    } else if (e.key === 'End') {
      nextMode = 'resident_session';
    } else if (
      e.key === 'ArrowLeft' ||
      e.key === 'ArrowUp' ||
      e.key === 'ArrowRight' ||
      e.key === 'ArrowDown'
    ) {
      nextMode =
        draft.executionMode === 'self_optimize_pipeline'
          ? 'resident_session'
          : 'self_optimize_pipeline';
    }
    if (!nextMode) return;
    e.preventDefault();
    setDraft((prev) => ({ ...prev, executionMode: nextMode }));
    modeRadioRefs.current[nextMode]?.focus();
  };

  const fetchDiffForRun = async (runId: string, opts?: { force?: boolean }) => {
    if (loadingDiffRunIdsRef.current[runId]) return;
    if (!opts?.force && diffByRunId[runId]) return;
    loadingDiffRunIdsRef.current = { ...loadingDiffRunIdsRef.current, [runId]: true };
    setLoadingDiffRunIds((prev) => ({ ...prev, [runId]: true }));
    setDiffErrorByRunId((prev) => {
      if (!(runId in prev)) return prev;
      const next = { ...prev };
      delete next[runId];
      return next;
    });
    try {
      const diff = await learningsApi.getOptimizationRunDiff(runId);
      if (!mountedRef.current) return;
      setDiffByRunId((prev) => ({ ...prev, [runId]: diff }));
    } catch (err) {
      if (!mountedRef.current) return;
      setDiffErrorByRunId((prev) => ({
        ...prev,
        [runId]: formatUiError(err, '加载变更 Diff 失败'),
      }));
    } finally {
      const nextRef = { ...loadingDiffRunIdsRef.current };
      delete nextRef[runId];
      loadingDiffRunIdsRef.current = nextRef;
      if (mountedRef.current) {
        setLoadingDiffRunIds((prev) => {
          const next = { ...prev };
          delete next[runId];
          return next;
        });
      }
    }
  };

  const handleToggleDiff = async (runId: string) => {
    if (expandedDiffRunId === runId) {
      setExpandedDiffRunId(null);
      return;
    }
    setExpandedDiffRunId(runId);
    await fetchDiffForRun(runId);
  };

  const handleDispose = async (
    item: FeedbackReportItem,
    action: 'merge' | 'discard',
    note?: string,
  ) => {
    if (actionInFlightRef.current || busyActionKey) return;
    const key = `${item.id}:${action}`;
    actionInFlightRef.current = true;
    setBusyActionKey(key);
    try {
      const res = await learningsApi.disposeFeedback(item.id, {
        action,
        ...(note?.trim() ? { note: note.trim() } : {}),
      });
      if (!mountedRef.current) return;
      onFeedbackChanged(res.feedback);
      setRejectingId((prev) => (prev === item.id ? null : prev));
      setRejectNotesById((prev) => {
        if (!(item.id in prev)) return prev;
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      disarmMerge();
      onToast(
        action === 'merge'
          ? '已批准并将自优化修复合入主分支'
          : '已驳回该自优化提案并清理隔离沙箱',
        { tone: action === 'merge' ? 'success' : 'info' },
      );
      void handleRefreshList({ silent: true });
    } catch (err) {
      if (!mountedRef.current) return;
      onToast(
        formatUiError(err, action === 'merge' ? '合入自优化提案失败' : '驳回提案失败'),
        { tone: 'error' },
      );
    } finally {
      actionInFlightRef.current = false;
      if (mountedRef.current) {
        setBusyActionKey(null);
      }
    }
  };

  const handleRetry = async (
    item: FeedbackReportItem,
    executionMode?: FeedbackExecutionMode,
  ) => {
    if (actionInFlightRef.current || busyActionKey) return;
    const key =
      executionMode === 'resident_session'
        ? `${item.id}:retry_resident`
        : `${item.id}:retry_pipeline`;
    actionInFlightRef.current = true;
    setBusyActionKey(key);
    try {
      const res = await learningsApi.retryFeedback(
        item.id,
        executionMode ? { executionMode } : undefined,
      );
      if (!mountedRef.current) return;
      onFeedbackChanged(res.feedback);
      onToast(
        res.delivery === 'queued'
          ? '已重新排入 CC-AGENT 自优化队列'
          : executionMode === 'resident_session'
            ? '已转交 CC-AGENT 常驻自优化管家会话处理'
            : '已重新启动 CC-AGENT 6 角色自优化流水线',
        { tone: 'success' },
      );
      void handleRefreshList({ silent: true });
    } catch (err) {
      if (!mountedRef.current) return;
      onToast(formatUiError(err, '重新发起自优化失败'), { tone: 'error' });
    } finally {
      actionInFlightRef.current = false;
      if (mountedRef.current) {
        setBusyActionKey(null);
      }
    }
  };

  if (!open) return null;

  const contextPreviewText = formatContextPreview(contextSnapshot);
  const reviewCount = summary?.reviewReady ?? 0;
  const activeCount = (summary?.running ?? 0) + (summary?.queued ?? 0);
  const submitTabId = `${idPrefix}-tab-submit`;
  const historyTabId = `${idPrefix}-tab-history`;
  const submitPanelId = `${idPrefix}-panel-submit`;
  const historyPanelId = `${idPrefix}-panel-history`;

  return (
    <div
      ref={backdropRef}
      role="dialog"
      aria-modal="true"
      aria-label="CC-AGENT 问题反馈与自优化"
      className={`v3-modal-backdrop cc-feedback-backdrop${capturingScreen ? ' is-capturing' : ''}`}
      data-testid="feedback-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <div
        ref={cardRef}
        tabIndex={-1}
        className={`v3-modal-card cc-feedback-modal-card${dragOver && !isSubmitFormLocked ? ' is-drag-over' : ''}`}
        data-testid="feedback-modal-card"
        onPaste={handlePaste}
        onDragOver={(e) => {
          if (activeTab !== 'submit' || isSubmitFormLocked) return;
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          setDragOver(false);
        }}
        onDrop={activeTab === 'submit' ? handleDrop : undefined}
      >
        <div className="v3-modal-header cc-feedback-modal-head">
          <div className="cc-feedback-head-title">
            <span className="cc-feedback-head-icon" aria-hidden="true">
              <FeedbackIcon size={17} />
            </span>
            <strong>
              问题反馈与 <span className="cc-feedback-brand">CC-AGENT </span>自优化
            </strong>
            <details className="cc-feedback-guide" ref={guideRef}>
              <summary tabIndex={0} aria-label="反馈说明">说明</summary>
              <div>
                <p><strong>问题修复</strong> 适合报错、错位、卡死或交互异常。</p>
                <p><strong>体验优化</strong> 适合交互、信息层级或功能建议。</p>
                <p>支持文字与截图，提交后自动接入自优化流程修复并回传进度</p>
              </div>
            </details>
          </div>
          <button
            type="button"
            className="v3-modal-close-btn"
            aria-label="关闭反馈弹窗"
            disabled={isModalBusy}
            onClick={requestClose}
          >
            <CloseIcon size={15} />
          </button>
        </div>

        <div
          className="cc-feedback-tabs"
          role="tablist"
          aria-label="反馈功能页签"
          onKeyDown={handleTabsKeyDown}
        >
          <button
            ref={submitTabRef}
            id={submitTabId}
            type="button"
            role="tab"
            tabIndex={activeTab === 'submit' ? 0 : -1}
            aria-selected={activeTab === 'submit'}
            aria-controls={submitPanelId}
            className={`cc-feedback-tab${activeTab === 'submit' ? ' active' : ''}`}
            onClick={() => setActiveTab('submit')}
          >
            提交反馈
          </button>
          <button
            ref={historyTabRef}
            id={historyTabId}
            type="button"
            role="tab"
            tabIndex={activeTab === 'history' ? 0 : -1}
            aria-selected={activeTab === 'history'}
            aria-controls={historyPanelId}
            className={`cc-feedback-tab${activeTab === 'history' ? ' active' : ''}`}
            onClick={() => {
              setActiveTab('history');
              void handleRefreshList({ silent: true });
            }}
          >
            优化进度与回执
            {feedbacks.length > 0 && (
              <span className="cc-feedback-tab-count">{feedbacks.length}</span>
            )}
            {reviewCount > 0 && (
              <span className="cc-feedback-tab-pill is-review">{reviewCount} 待确认</span>
            )}
            {reviewCount === 0 && activeCount > 0 && (
              <span className="cc-feedback-tab-pill is-active">{activeCount} 进行中</span>
            )}
          </button>
        </div>

        <div ref={scrollBodyRef} className="v3-modal-scroll-body cc-feedback-body">
          {activeTab === 'submit' ? (
            <div
              className="cc-feedback-form"
              aria-busy={isSubmitFormLocked}
              role="tabpanel"
              id={submitPanelId}
              aria-labelledby={submitTabId}
              data-testid="feedback-submit-panel"
            >
              {formError && (
                <Banner tone="error" onDismiss={() => setFormError(null)}>
                  {formError}
                </Banner>
              )}
              {formNotice && (
                <Banner tone="green" onDismiss={() => setFormNotice(null)}>
                  {formNotice}
                </Banner>
              )}

              {/* Kind Selector */}
              <div className="cc-feedback-section">
                <span className="cc-feedback-label">反馈类型</span>
                <div
                  className="cc-feedback-kind-group"
                  role="radiogroup"
                  aria-label="反馈类型"
                  onKeyDown={handleKindRadioKeyDown}
                >
                  <button
                    ref={(el) => {
                      kindRadioRefs.current.bug = el;
                    }}
                    type="button"
                    role="radio"
                    tabIndex={draft.kind === 'bug' ? 0 : -1}
                    aria-checked={draft.kind === 'bug'}
                    disabled={isSubmitFormLocked}
                    className={`cc-feedback-kind-btn${draft.kind === 'bug' ? ' active' : ''}`}
                    onClick={() => {
                      if (isSubmitFormLocked) return;
                      setDraft((prev) => ({ ...prev, kind: 'bug' }));
                    }}
                  >
                    <BugIcon size={15} />
                    <span>问题修复</span>
                    <small>报错、样式错位、卡死或交互异常</small>
                  </button>
                  <button
                    ref={(el) => {
                      kindRadioRefs.current.optimization = el;
                    }}
                    type="button"
                    role="radio"
                    tabIndex={draft.kind === 'optimization' ? 0 : -1}
                    aria-checked={draft.kind === 'optimization'}
                    disabled={isSubmitFormLocked}
                    className={`cc-feedback-kind-btn${draft.kind === 'optimization' ? ' active' : ''}`}
                    onClick={() => {
                      if (isSubmitFormLocked) return;
                      setDraft((prev) => ({ ...prev, kind: 'optimization' }));
                    }}
                  >
                    <SparkleIcon size={15} />
                    <span>体验优化</span>
                    <small>交互改进、信息层级或功能建议</small>
                  </button>
                </div>
              </div>

              {/* Message Input */}
              <div className="cc-feedback-section">
                <div className="cc-feedback-label-row">
                  <label htmlFor="cc-feedback-msg-input" className="cc-feedback-label">
                    详细描述
                  </label>
                  <div className="cc-feedback-label-meta">
                    {hasDraftContent && (
                      <button
                        type="button"
                        className={`cc-feedback-clear-link${clearDraftConfirm.armed ? ' is-armed' : ''}`}
                        disabled={isSubmitFormLocked}
                        data-tip={
                          clearDraftConfirm.armed
                            ? '再次点击将清空当前文字草稿与已选截图，按 Esc 取消'
                            : undefined
                        }
                        onClick={() => clearDraftConfirm.trigger(handleClearDraft)}
                      >
                        {clearDraftConfirm.armed ? '确认清空？' : '清空草稿'}
                      </button>
                    )}
                    <span className="cc-feedback-char-count">
                      {draft.message.length} / {MAX_MESSAGE_CHARS}
                    </span>
                  </div>
                </div>
                <textarea
                  id="cc-feedback-msg-input"
                  aria-describedby={`${idPrefix}-draft-hint`}
                  ref={textareaRef}
                  className="cc-input cc-feedback-textarea"
                  rows={5}
                  maxLength={MAX_MESSAGE_CHARS}
                  value={draft.message}
                  disabled={isSubmitFormLocked}
                  onChange={(e) => setDraft((prev) => ({ ...prev, message: e.target.value }))}
                  onKeyDown={handleTextareaKeyDown}
                  placeholder={
                    draft.kind === 'bug'
                      ? '描述遇到的问题与复现步骤，可附带截图帮助定位…'
                      : '描述希望优化的体验点或理想交互，可附带截图说明…'
                  }
                />
                <FieldHint>
                  <span id={`${idPrefix}-draft-hint`}>
                    <span className="v3-kbd-only">按 {submitShortcutLabel} 快捷提交；</span>
                    草稿会自动暂存，支持选图、粘贴或拖入截图。
                  </span>
                </FieldHint>
              </div>

              {/* Screenshots */}
              <div className="cc-feedback-section">
                <div className="cc-feedback-label-row">
                  <span className="cc-feedback-label">
                    附带截图（可选 · {screenshots.length}/{MAX_FEEDBACK_SCREENSHOTS}）
                  </span>
                  <div className="cc-feedback-shot-actions">
                    <input
                      ref={fileInputRef}
                      type="file"
                      hidden
                      accept="image/png,image/jpeg,image/webp,image/gif"
                      multiple
                      disabled={isSubmitFormLocked}
                      tabIndex={-1}
                      aria-label="选择截图图片文件"
                      onChange={(e) => {
                        if (!isSubmitFormLocked && e.target.files) {
                          void handleAddFiles(e.target.files);
                        }
                        e.target.value = '';
                      }}
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={isSubmitFormLocked || screenshots.length >= MAX_FEEDBACK_SCREENSHOTS}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <UploadIcon size={14} />
                      添加图片
                    </Button>
                    {supportsScreenCapture && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        loading={capturingScreen}
                        loadingLabel="截取中…"
                        disabled={
                          isSubmitFormLocked || screenshots.length >= MAX_FEEDBACK_SCREENSHOTS
                        }
                        onClick={() => void handleCaptureScreen()}
                      >
                        <CameraIcon size={14} />
                        截取当前画面
                      </Button>
                    )}
                  </div>
                </div>

                {screenshots.length === 0 ? (
                  <div
                    className={`cc-feedback-dropzone${dragOver && !isSubmitFormLocked ? ' is-drag-over' : ''}${isSubmitFormLocked ? ' is-disabled' : ''}`}
                    role="button"
                    tabIndex={isSubmitFormLocked ? -1 : 0}
                    aria-disabled={isSubmitFormLocked || undefined}
                    aria-label="点击选择截图、拖拽图片或直接粘贴截图"
                    onClick={() => {
                      if (isSubmitFormLocked) return;
                      fileInputRef.current?.click();
                    }}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229 || isSubmitFormLocked) {
                        return;
                      }
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        fileInputRef.current?.click();
                      }
                    }}
                  >
                    <span>
                      点击选图或拖拽图片到此
                      <span className="v3-kbd-only">
                        ，或按 <kbd>{pasteShortcutLabel}</kbd> 直接粘贴截图
                      </span>
                    </span>
                    <small>PNG / JPEG / WebP / GIF · 单图最大 4 MB（大图自动压缩）</small>
                  </div>
                ) : (
                  <div className="cc-feedback-thumb-grid">
                    {screenshots.map((shot) => (
                      <div key={shot.id} className="cc-feedback-thumb-card">
                        <button
                          type="button"
                          className="cc-feedback-thumb-preview"
                          aria-label={`放大预览截图 ${shot.name}`}
                          onClick={(e) => openLightbox(shot.previewUrl, shot.name, e.currentTarget)}
                        >
                          <img src={shot.previewUrl} alt={shot.name} />
                        </button>
                        <div className="cc-feedback-thumb-meta">
                          <span className="cc-feedback-thumb-name">{shot.name}</span>
                          <span className="cc-feedback-thumb-size">
                            {formatFeedbackBytes(shot.sizeBytes)}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="cc-feedback-thumb-remove"
                          aria-label={`移除截图 ${shot.name}`}
                          disabled={isSubmitFormLocked}
                          onClick={() =>
                            setScreenshots((prev) => {
                              const next = prev.filter((item) => item.id !== shot.id);
                              screenshotsRef.current = next;
                              return next;
                            })
                          }
                        >
                          <TrashIcon size={13} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Execution Mode & Auto Context */}
              <div className="cc-feedback-section">
                <span className="cc-feedback-label">CC-AGENT 自优化执行方式</span>
                <div
                  className="cc-feedback-mode-grid"
                  role="radiogroup"
                  aria-label="执行方式"
                  onKeyDown={handleModeRadioKeyDown}
                >
                  <button
                    ref={(el) => {
                      modeRadioRefs.current.self_optimize_pipeline = el;
                    }}
                    type="button"
                    role="radio"
                    tabIndex={draft.executionMode === 'self_optimize_pipeline' ? 0 : -1}
                    aria-checked={draft.executionMode === 'self_optimize_pipeline'}
                    disabled={isSubmitFormLocked}
                    className={`cc-feedback-mode-btn${
                      draft.executionMode === 'self_optimize_pipeline' ? ' active' : ''
                    }`}
                    onClick={() => {
                      if (isSubmitFormLocked) return;
                      setDraft((prev) => ({ ...prev, executionMode: 'self_optimize_pipeline' }));
                    }}
                  >
                    <strong>6 角色隔离自优化流水线（推荐）</strong>
                    <small>
                      隔离 Worktree 自动诊断、设计、修复、盲审、定向测试并回传 Diff 与结果
                    </small>
                  </button>
                  <button
                    ref={(el) => {
                      modeRadioRefs.current.resident_session = el;
                    }}
                    type="button"
                    role="radio"
                    tabIndex={draft.executionMode === 'resident_session' ? 0 : -1}
                    aria-checked={draft.executionMode === 'resident_session'}
                    disabled={isSubmitFormLocked}
                    className={`cc-feedback-mode-btn${
                      draft.executionMode === 'resident_session' ? ' active' : ''
                    }`}
                    onClick={() => {
                      if (isSubmitFormLocked) return;
                      setDraft((prev) => ({ ...prev, executionMode: 'resident_session' }));
                    }}
                  >
                    <strong>常驻自优化管家会话</strong>
                    <small>直接投递至常驻自进化对话，可随时插话实时交互跟进</small>
                  </button>
                </div>
              </div>

              {contextPreviewText && (
                <label
                  className={`cc-feedback-context-toggle${isSubmitFormLocked ? ' is-disabled' : ''}`}
                >
                  <input
                    type="checkbox"
                    checked={draft.includeContext}
                    disabled={isSubmitFormLocked}
                    onChange={(e) =>
                      setDraft((prev) => ({ ...prev, includeContext: e.target.checked }))
                    }
                  />
                  <span>
                    <strong>附带脱敏页面上下文</strong>
                    <small>{contextPreviewText}</small>
                  </span>
                </label>
              )}

              <div className="cc-feedback-submit-bar">
                <Button type="button" variant="ghost" disabled={isModalBusy} onClick={requestClose}>
                  取消
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  loading={submitting}
                  loadingLabel="正在启动自优化…"
                  disabled={!draft.message.trim() || isSubmitFormLocked}
                  data-testid="feedback-submit-btn"
                  onClick={() => void handleSubmit()}
                >
                  提交并启动自优化
                </Button>
              </div>
            </div>
          ) : (
            <div
              className="cc-feedback-history"
              aria-busy={loadingList || refreshingList}
              role="tabpanel"
              id={historyPanelId}
              aria-labelledby={historyTabId}
              data-testid="feedback-history-panel"
            >
              <div className="cc-feedback-history-toolbar">
                <div className="cc-feedback-filter-pills" role="group" aria-label="按状态筛选反馈">
                  {(
                    [
                      { key: 'all', label: `全部 (${feedbacks.length})` },
                      { key: 'active', label: `进行中 (${activeCount})` },
                      { key: 'review', label: `待确认 (${reviewCount})` },
                      {
                        key: 'done',
                        label: `已结束 (${
                          (summary?.completed ?? 0) +
                          (summary?.failed ?? 0) +
                          (summary?.discarded ?? 0)
                        })`,
                      },
                    ] as const
                  ).map((pill) => (
                    <button
                      key={pill.key}
                      type="button"
                      aria-pressed={historyFilter === pill.key}
                      className={`cc-feedback-filter-pill${
                        historyFilter === pill.key ? ' active' : ''
                      }`}
                      onClick={() => {
                        if (pill.key !== historyFilter) setHistoryLimit(HISTORY_PAGE_SIZE);
                        setHistoryFilter(pill.key);
                      }}
                    >
                      {pill.label}
                    </button>
                  ))}
                </div>
                <div className="cc-feedback-history-actions">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={isModalBusy}
                    onClick={() => {
                      closeCleanly();
                      onOpenSelfOptimizeConsole();
                    }}
                  >
                    自优化控制台
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    loading={refreshingList}
                    loadingLabel="刷新中…"
                    onClick={() => void handleRefreshList()}
                  >
                    <RefreshIcon size={13} />
                    刷新
                  </Button>
                </div>
              </div>

              {listError && feedbacks.length > 0 && (
                <Banner
                  tone="error"
                  action={
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      loading={refreshingList}
                      loadingLabel="重试中…"
                      onClick={() => void handleRefreshList()}
                    >
                      重试
                    </Button>
                  }
                >
                  刷新反馈列表失败：{listError}
                </Banner>
              )}

              {loadingList && feedbacks.length === 0 ? (
                <StatePanel variant="loading" title="正在加载反馈与自优化记录…" compact />
              ) : listError && feedbacks.length === 0 ? (
                <StatePanel
                  variant="error"
                  title="加载反馈记录失败"
                  description={listError}
                  actionLabel="重试加载"
                  onAction={() => void handleRefreshList()}
                  compact
                />
              ) : filteredFeedbacks.length === 0 ? (
                <StatePanel
                  variant={feedbacks.length === 0 ? 'empty' : 'filtered-empty'}
                  title={
                    feedbacks.length === 0 ? '还没有提交过反馈' : '当前筛选下没有匹配的反馈记录'
                  }
                  description={
                    feedbacks.length === 0
                      ? '遇到任何体验痛点或异常，可随时切回「提交反馈」附带文字与截图交由 CC-AGENT 自动优化。'
                      : '尝试切换状态筛选查看全部记录。'
                  }
                  actionLabel={feedbacks.length === 0 ? '立即提交反馈' : '查看全部'}
                  onAction={() => {
                    if (feedbacks.length === 0) setActiveTab('submit');
                    else {
                      setHistoryFilter('all');
                      setHistoryLimit(HISTORY_PAGE_SIZE);
                    }
                  }}
                  compact
                />
              ) : (
                <div className="cc-feedback-card-list">
                  {visibleFeedbacks.map((item) => {
                    const statusMeta = formatFeedbackStatusMeta(item.status);
                    const isHighlighted = highlightFeedbackId === item.id;
                    const isMergeArmed = mergeConfirm.armedKey === item.id;
                    const isMerging = busyActionKey === `${item.id}:merge`;
                    const isDiscarding = busyActionKey === `${item.id}:discard`;
                    const isRetryingPipeline = busyActionKey === `${item.id}:retry_pipeline`;
                    const isRetryingResident = busyActionKey === `${item.id}:retry_resident`;
                    const runDiff = item.optimizationRunId
                      ? diffByRunId[item.optimizationRunId]
                      : undefined;
                    const diffOpen =
                      Boolean(item.optimizationRunId) &&
                      expandedDiffRunId === item.optimizationRunId;
                    const diffDrawerId = `${idPrefix}-diff-${item.id}`;
                    const rejectBoxId = `${idPrefix}-reject-${item.id}`;
                    const diffErr = item.optimizationRunId
                      ? diffErrorByRunId[item.optimizationRunId]
                      : undefined;
                    const isDiffLoading = Boolean(
                      item.optimizationRunId && loadingDiffRunIds[item.optimizationRunId],
                    );
                    const stageByRole = new Map(item.stages.map((s) => [s.role, s]));
                    const ctxSummary = formatContextPreview(item.context);
                    const receipt = item.resolutionSummary || item.deliveryNote;
                    const currentRejectNote = rejectNotesById[item.id] ?? '';

                    return (
                      <article
                        key={item.id}
                        tabIndex={-1}
                        className={`cc-feedback-item-card${isHighlighted ? ' is-highlighted' : ''}`}
                        data-testid={`feedback-item-${item.id}`}
                      >
                        <div className="cc-feedback-item-head">
                          <div className="cc-feedback-item-badges">
                            <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
                            <Badge tone="default">
                              {item.kind === 'optimization' ? '体验优化' : '问题修复'}
                            </Badge>
                            <span className="cc-feedback-mode-tag">
                              {item.executionMode === 'resident_session'
                                ? '常驻管家会话'
                                : '6 角色隔离流水线'}
                            </span>
                          </div>
                          <span className="cc-feedback-item-time">
                            {formatRelativeTime(item.createdAt)}
                          </span>
                        </div>

                        <FeedbackText text={item.message} />

                        {item.attachments.length > 0 && (
                          <div className="cc-feedback-item-thumbs">
                            {item.attachments.map((att) => {
                              const isBroken = Boolean(brokenAttachmentIds[att.id]);
                              return isBroken ? (
                                <span
                                  key={att.id}
                                  className="cc-feedback-mini-thumb is-broken"
                                  data-tip={`截图「${att.name}」暂不可用`}
                                  aria-label={`截图 ${att.name} 加载失败`}
                                >
                                  图片不可用
                                </span>
                              ) : (
                                <button
                                  key={att.id}
                                  type="button"
                                  className="cc-feedback-mini-thumb"
                                  aria-label={`查看截图 ${att.name}`}
                                  onClick={(e) => openLightbox(att.dataUrl, att.name, e.currentTarget)}
                                >
                                  <img
                                    src={att.dataUrl}
                                    alt={att.name}
                                    onError={() =>
                                      setBrokenAttachmentIds((prev) => ({
                                        ...prev,
                                        [att.id]: true,
                                      }))
                                    }
                                  />
                                </button>
                              );
                            })}
                          </div>
                        )}

                        {ctxSummary && (
                          <details className="cc-feedback-item-context">
                            <summary tabIndex={0}>页面上下文</summary>
                            <div>{ctxSummary}</div>
                          </details>
                        )}

                        {item.stages.length > 0 && (() => {
                          const normalizedStages = STAGE_META.map((st) => {
                            const rec = stageByRole.get(st.role);
                            const stStatus = normalizeFeedbackStageStatus(
                              rec?.status ?? 'pending',
                              item.status,
                            );
                            return { ...st, rec, stStatus };
                          });
                          const spotlightStage =
                            normalizedStages.find((s) => s.stStatus === 'running') ??
                            normalizedStages.find((s) => s.stStatus === 'rework') ??
                            normalizedStages.find((s) => s.stStatus === 'failed' && s.rec?.summary);
                          return (
                            <div className="cc-feedback-stage-block">
                              <div className="cc-feedback-stage-strip" aria-label="6 角色流水线阶段进度">
                                {normalizedStages.map((st) => {
                                  const dur = formatStageDuration(st.rec?.durationMs);
                                  const statusText = formatStageStatusText(st.stStatus);
                                  const tipParts = [
                                    `${st.short} · ${statusText}`,
                                    st.rec?.model ? st.rec.model : '',
                                    dur ? `耗时 ${dur}` : '',
                                    st.rec?.summary ? st.rec.summary.slice(0, 120) : '',
                                  ].filter(Boolean);
                                  return (
                                    <span
                                      key={st.role}
                                      className={`cc-feedback-stage-chip is-${st.stStatus}`}
                                      data-tip={tipParts.join(' · ')}
                                    >
                                      <span className="cc-feedback-stage-glyph" aria-hidden="true">
                                        {formatStageGlyph(st.stStatus)}
                                      </span>
                                      <span>{st.short}</span>
                                      <span className="sr-only">（{statusText}）</span>
                                    </span>
                                  );
                                })}
                              </div>
                              {spotlightStage && (
                                <div
                                  className={`cc-feedback-stage-live-hint is-${spotlightStage.stStatus}`}
                                  data-testid={`feedback-stage-live-hint-${item.id}`}
                                >
                                  <strong>
                                    {spotlightStage.stStatus === 'running'
                                      ? `当前阶段 ${spotlightStage.short}`
                                      : spotlightStage.stStatus === 'rework'
                                        ? `返工阶段 ${spotlightStage.short}`
                                        : `遇阻阶段 ${spotlightStage.short}`}
                                  </strong>
                                  {spotlightStage.rec?.model && (
                                    <code>{spotlightStage.rec.model}</code>
                                  )}
                                  {spotlightStage.rec?.summary && (
                                    <span>{spotlightStage.rec.summary.slice(0, 160)}</span>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })()}

                        {(receipt || item.lastError) && (
                          <div
                            className={`cc-feedback-receipt is-${item.status}`}
                            data-testid={`feedback-receipt-${item.id}`}
                          >
                            <div className="cc-feedback-receipt-head">
                              {item.status === 'completed' && <CheckCircleIcon size={14} />}
                              <strong>
                                {item.status === 'completed'
                                  ? '自优化完成回执'
                                  : item.status === 'review_ready'
                                    ? '修复提案已就绪（待确认合入）'
                                    : item.status === 'failed'
                                      ? '自优化异常回执'
                                      : item.status === 'discarded'
                                        ? '已驳回回执'
                                        : '当前处理进度'}
                              </strong>
                              {item.mergedCommitSha && (
                                <code className="cc-feedback-commit-sha">
                                  {item.mergedCommitSha.slice(0, 7)}
                                </code>
                              )}
                            </div>
                            {receipt && <FeedbackText text={receipt} />}
                            {item.lastError && item.lastError !== receipt && (
                              <FeedbackText text={item.lastError} diagnostic />
                            )}
                            {(item.touchedFiles.length > 0 ||
                              item.additions > 0 ||
                              item.deletions > 0) && (
                              <details className="cc-feedback-file-list">
                                <summary tabIndex={0}>
                                  改动 {item.touchedFiles.length} 个文件（+{item.additions} / -{item.deletions}）
                                </summary>
                                <div className="cc-feedback-diff-summary">
                                  {item.touchedFiles.map((fp) => (
                                    <code key={fp} className="cc-feedback-file-chip">{fp}</code>
                                  ))}
                                </div>
                              </details>
                            )}
                          </div>
                        )}

                        {/* Action Bar */}
                        <div className="cc-feedback-item-actions">
                          {item.optimizationRunId &&
                            (item.status === 'review_ready' || item.status === 'completed') && (
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                aria-expanded={diffOpen}
                                aria-controls={diffOpen ? diffDrawerId : undefined}
                                onClick={() => void handleToggleDiff(item.optimizationRunId!)}
                              >
                                <DiffIcon size={14} />
                                {diffOpen ? '收起 Diff' : '查看 Diff'}
                              </Button>
                            )}

                          {item.status === 'review_ready' && item.optimizationRunId && (
                            <>
                              <Button
                                type="button"
                                size="sm"
                                variant={isMergeArmed ? 'danger' : 'default'}
                                loading={isMerging}
                                loadingLabel="合入中…"
                                disabled={Boolean(busyActionKey)}
                                data-tip={
                                  isMergeArmed
                                    ? '再次点击将立即把该自优化分支合入主分支，按 Esc 取消'
                                    : undefined
                                }
                                onClick={() =>
                                  mergeConfirm.trigger(item.id, () => {
                                    void handleDispose(item, 'merge');
                                  })
                                }
                              >
                                {isMergeArmed ? '确认合入主分支？' : '批准并合入主分支'}
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="danger"
                                disabled={Boolean(busyActionKey)}
                                data-feedback-reject-trigger={item.id}
                                aria-expanded={rejectingId === item.id}
                                aria-controls={rejectingId === item.id ? rejectBoxId : undefined}
                                onClick={() => {
                                  disarmMerge();
                                  setRejectingId(rejectingId === item.id ? null : item.id);
                                }}
                              >
                                驳回
                              </Button>
                            </>
                          )}

                          {(item.status === 'failed' ||
                            item.status === 'discarded' ||
                            item.status === 'queued') && (
                            <Button
                              type="button"
                              size="sm"
                              variant="default"
                              loading={isRetryingPipeline}
                              loadingLabel="启动中…"
                              disabled={Boolean(busyActionKey)}
                              onClick={() => void handleRetry(item, 'self_optimize_pipeline')}
                            >
                              {item.status === 'queued' ? '立即尝试启动' : '重新发起自优化'}
                            </Button>
                          )}

                          {(item.status === 'failed' || item.status === 'discarded') && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              loading={isRetryingResident}
                              loadingLabel="转交中…"
                              disabled={Boolean(busyActionKey)}
                              onClick={() => void handleRetry(item, 'resident_session')}
                            >
                              转交管家会话
                            </Button>
                          )}

                          {item.residentTaskId && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={isModalBusy}
                              onClick={() => {
                                closeCleanly();
                                onOpenTask(item.residentTaskId!);
                              }}
                            >
                              查看执行会话
                            </Button>
                          )}
                        </div>

                        {/* Inline Reject Note Form */}
                        {rejectingId === item.id && (
                          <div
                            id={rejectBoxId}
                            className="cc-feedback-reject-box"
                            data-escape-trap="true"
                          >
                            <input
                              ref={rejectInputRef}
                              type="text"
                              className="cc-input"
                              value={currentRejectNote}
                              disabled={Boolean(busyActionKey)}
                              placeholder="可选：填写驳回原因（将沉淀为后续自优化防复发信号）"
                              aria-label="驳回自优化提案原因"
                              onChange={(e) => {
                                const val = e.target.value;
                                setRejectNotesById((prev) => ({ ...prev, [item.id]: val }));
                              }}
                              onKeyDown={(e) => {
                                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  if (!actionInFlightRef.current && !busyActionKey) {
                                    void handleDispose(item, 'discard', currentRejectNote);
                                  }
                                }
                              }}
                            />
                            <div className="cc-feedback-reject-actions">
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                disabled={isDiscarding}
                                onClick={() => closeRejectBox(true)}
                              >
                                取消
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="danger"
                                loading={isDiscarding}
                                loadingLabel="驳回中…"
                                disabled={Boolean(busyActionKey)}
                                onClick={() => void handleDispose(item, 'discard', currentRejectNote)}
                              >
                                确认驳回
                              </Button>
                            </div>
                          </div>
                        )}

                        {/* Inline Unified Diff Viewer */}
                        {diffOpen && item.optimizationRunId && (
                          <div id={diffDrawerId} className="cc-feedback-diff-drawer">
                            {isDiffLoading ? (
                              <StatePanel variant="loading" title="正在加载变更 Diff…" compact />
                            ) : diffErr ? (
                              <StatePanel
                                variant="error"
                                title="加载 Diff 失败"
                                description={diffErr}
                                actionLabel="重试"
                                onAction={() => {
                                  void fetchDiffForRun(item.optimizationRunId!, { force: true });
                                }}
                                compact
                              />
                            ) : runDiff && runDiff.files.length > 0 ? (
                              <div className="cc-feedback-diff-files">
                                {runDiff.files.map((f) => {
                                  const rawPatch = f.patch || '';
                                  const isTruncated = rawPatch.length > MAX_INLINE_PATCH_CHARS;
                                  const displayPatch = isTruncated
                                    ? rawPatch.slice(0, MAX_INLINE_PATCH_CHARS)
                                    : rawPatch;
                                  const patchLines = displayPatch ? displayPatch.split('\n') : [];
                                  return (
                                    <div key={f.path} className="cc-feedback-diff-file">
                                      <div className="cc-feedback-diff-file-head">
                                        <code>{f.path}</code>
                                        <span className="cc-feedback-diff-file-stats">
                                          <span className="is-add">+{f.additions}</span>
                                          {' / '}
                                          <span className="is-del">-{f.deletions}</span>
                                        </span>
                                      </div>
                                      {patchLines.length > 0 && (
                                        <pre className="cc-feedback-diff-patch">
                                          {patchLines.map((line, idx) => (
                                            <span
                                              key={idx}
                                              className={`cc-feedback-diff-line is-${classifyDiffLine(line)}`}
                                            >
                                              {line}
                                              {idx < patchLines.length - 1 ? '\n' : ''}
                                            </span>
                                          ))}
                                        </pre>
                                      )}
                                      {isTruncated && (
                                        <div className="cc-feedback-diff-truncated">
                                          <span>
                                            已截断展示前 {MAX_INLINE_PATCH_CHARS.toLocaleString()} 字符（共{' '}
                                            {rawPatch.length.toLocaleString()} 字符）
                                          </span>
                                          <button
                                            type="button"
                                            className="cc-feedback-diff-console-link"
                                            disabled={isModalBusy}
                                            onClick={() => {
                                              closeCleanly();
                                              onOpenSelfOptimizeConsole();
                                            }}
                                          >
                                            前往自优化控制台查看完整 Diff →
                                          </button>
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            ) : (
                              <div className="cc-feedback-diff-empty">
                                该优化记录暂无可展示的 Diff（沙箱已清理或未产生文件变更）。
                              </div>
                            )}
                          </div>
                        )}
                      </article>
                    );
                  })}
                  {remaining > 0 && (
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() => {
                        pendingFocusId.current = filteredFeedbacks[visibleFeedbacks.length]?.id ?? null;
                        setHistoryLimit(visibleFeedbacks.length + HISTORY_PAGE_SIZE);
                      }}
                    >
                      显示更多（剩余 {remaining} 条）
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* In-modal Screenshot Lightbox (consumes Escape without closing FeedbackModal) */}
      {lightbox && (
        <div
          ref={lightboxBackdropRef}
          className="cc-feedback-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={`截图放大预览：${lightbox.title}`}
          data-testid="feedback-lightbox"
          onClick={() => closeLightbox(true)}
        >
          <div
            ref={lightboxCardRef}
            className="cc-feedback-lightbox-inner"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="cc-feedback-lightbox-head">
              <span>{lightbox.title}</span>
              <button
                type="button"
                className="v3-modal-close-btn"
                aria-label="关闭截图预览"
                onClick={() => closeLightbox(true)}
              >
                <CloseIcon size={15} />
              </button>
            </div>
            {lightboxImgError ? (
              <StatePanel
                variant="error"
                title="截图加载失败"
                description="原图可能已被清理或当前网络不可达，请刷新反馈列表后重试。"
                compact
              />
            ) : (
              <img
                src={lightbox.url}
                alt={lightbox.title}
                onError={() => setLightboxImgError(true)}
              />
            )}
          </div>
        </div>
      )}

      <ConfirmModal
        open={open && discardConfirmOpen}
        title="放弃未保存内容并关闭？"
        description={
          screenshots.length > 0 && hasUnsavedRejectNote
            ? `关闭后将丢失已附加的 ${screenshots.length} 张截图与尚未提交的驳回原因（文字草稿仍会自动保留）。`
            : screenshots.length > 0
              ? `关闭后将丢失已附加的 ${screenshots.length} 张截图（文字草稿仍会自动保留）。`
              : '关闭后将丢失尚未提交的驳回原因。'
        }
        confirmLabel="确认放弃并关闭"
        cancelLabel="继续编辑"
        danger={true}
        onCancel={() => setDiscardConfirmOpen(false)}
        onConfirm={closeCleanly}
      />
    </div>
  );
}
