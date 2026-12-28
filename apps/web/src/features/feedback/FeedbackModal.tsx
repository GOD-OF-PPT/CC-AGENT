import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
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
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  isFinePointerDevice,
  useBackDismiss,
} from '../../lib/mobileTouch';
import { formatShortcutForOs } from '../../lib/shortcuts';
import { formatUiError } from '../../lib/uiError';
import { useModalFocus } from '../../lib/useModalFocus';
import {
  canCaptureDisplayScreenshot,
  captureDisplayScreenshot,
  formatFeedbackBytes,
  MAX_FEEDBACK_SCREENSHOTS,
  processFeedbackImageFiles,
  type LocalFeedbackScreenshot,
} from './feedbackImageUtils';

const DRAFT_STORAGE_KEY = 'cc_feedback_modal_draft_v1';
const MAX_MESSAGE_CHARS = 10_000;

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
  const [activeTab, setActiveTab] = useState<'submit' | 'history'>(initialTab);
  const [draft, setDraft] = useState<StoredFeedbackDraft>(() => loadDraft());
  const [screenshots, setScreenshots] = useState<LocalFeedbackScreenshot[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [capturingScreen, setCapturingScreen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formNotice, setFormNotice] = useState<string | null>(null);

  const [historyFilter, setHistoryFilter] = useState<'all' | 'active' | 'review' | 'done'>('all');
  const [busyFeedbackId, setBusyFeedbackId] = useState<string | null>(null);
  const [expandedDiffRunId, setExpandedDiffRunId] = useState<string | null>(null);
  const [diffByRunId, setDiffByRunId] = useState<Record<string, ProjectOptimizationRunDiffResponse>>(
    {},
  );
  const [loadingDiffRunId, setLoadingDiffRunId] = useState<string | null>(null);
  const [diffErrorByRunId, setDiffErrorByRunId] = useState<Record<string, string>>({});
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [rejectNote, setRejectNote] = useState('');
  const [lightbox, setLightbox] = useState<{ url: string; title: string } | null>(null);
  const [lightboxImgError, setLightboxImgError] = useState(false);
  const [brokenAttachmentIds, setBrokenAttachmentIds] = useState<Record<string, boolean>>({});
  const [refreshingList, setRefreshingList] = useState(false);

  const backdropRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const scrollBodyRef = useRef<HTMLDivElement | null>(null);
  const lightboxCardRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const screenshotsRef = useRef<LocalFeedbackScreenshot[]>(screenshots);
  screenshotsRef.current = screenshots;

  const supportsScreenCapture = useMemo(() => canCaptureDisplayScreenshot(), []);
  const submitShortcutLabel = useMemo(() => formatShortcutForOs('⌘⏎'), []);
  const pasteShortcutLabel = useMemo(() => formatShortcutForOs('⌘V'), []);

  // Sync tab when reopened and clean stale transient sub-states on close
  useEffect(() => {
    if (!open) {
      setRejectingId(null);
      setRejectNote('');
      setLightbox(null);
      setLightboxImgError(false);
      setBrokenAttachmentIds({});
      return;
    }
    setActiveTab(initialTab);
    if (highlightFeedbackId) {
      setHistoryFilter('all');
    }
    setFormError(null);
    setFormNotice(null);
  }, [open, initialTab, highlightFeedbackId]);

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
    const cardEl = cardRef.current?.querySelector<HTMLElement>(
      `[data-testid="feedback-item-${highlightFeedbackId}"]`,
    );
    if (cardEl && typeof cardEl.scrollIntoView === 'function') {
      cardEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [open, activeTab, highlightFeedbackId, feedbacks.length]);

  // Persist text/option draft automatically
  useEffect(() => {
    saveDraft(draft);
  }, [draft]);

  // Lock background touch scrolling and isolate inner scroll body
  useEffect(() => {
    if (!open) return;
    const detachBackdrop = backdropRef.current
      ? attachBackdropTouchLock(backdropRef.current)
      : undefined;
    const detachCard = cardRef.current
      ? attachTouchScrollGuard(cardRef.current, {
          verticalScrollSelectors: ['.v3-modal-scroll-body'],
        })
      : undefined;
    return () => {
      detachBackdrop?.();
      detachCard?.();
    };
  }, [open]);

  // Capture Escape inside Lightbox or Reject-note inline editor without closing parent FeedbackModal
  useEffect(() => {
    if (!open || (!lightbox && !rejectingId)) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (lightbox) {
          setLightbox(null);
        } else if (rejectingId) {
          setRejectingId(null);
          setRejectNote('');
        }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, lightbox, rejectingId]);

  const isModalBusy = submitting || capturingScreen;
  const canDismissModalOnEscape = !isModalBusy && !lightbox && !rejectingId;

  useBackDismiss(open && !isModalBusy, onClose, 'feedback-modal');
  useBackDismiss(
    open && Boolean(rejectingId),
    () => {
      setRejectingId(null);
      setRejectNote('');
    },
    'feedback-reject-box',
  );
  useBackDismiss(
    open && Boolean(lightbox),
    () => {
      setLightbox(null);
      setLightboxImgError(false);
    },
    'feedback-lightbox',
  );
  // Keep initialFocusSelector stable across tab switches so useModalFocus never tears down mid-modal
  const stableInitialFocusSelector = isFinePointerDevice() ? '.cc-feedback-textarea' : undefined;
  useModalFocus({
    open,
    containerRef: cardRef,
    onClose,
    canClose: canDismissModalOnEscape,
    initialFocusSelector: stableInitialFocusSelector,
  });
  useModalFocus({
    open: open && Boolean(lightbox),
    containerRef: lightboxCardRef,
    onClose: () => {
      setLightbox(null);
      setLightboxImgError(false);
    },
    handleEscape: false,
  });

  const handleAddFiles = useCallback(async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    setFormError(null);
    const { added, errors } = await processFeedbackImageFiles(list, screenshotsRef.current);
    if (added.length > 0) {
      setScreenshots((prev) => {
        const next = [...prev, ...added].slice(0, MAX_FEEDBACK_SCREENSHOTS);
        screenshotsRef.current = next;
        return next;
      });
    }
    if (errors.length > 0) {
      setFormError(errors[0] ?? '部分截图未能添加');
    }
  }, []);

  const handlePaste = useCallback(
    (e: ReactClipboardEvent<HTMLElement>) => {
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
    [handleAddFiles],
  );

  const handleDrop = useCallback(
    (e: ReactDragEvent<HTMLElement>) => {
      e.preventDefault();
      e.stopPropagation();
      setDragOver(false);
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        void handleAddFiles(e.dataTransfer.files);
      }
    },
    [handleAddFiles],
  );

  const handleCaptureScreen = async () => {
    if (capturingScreen || submitting) return;
    if (screenshots.length >= MAX_FEEDBACK_SCREENSHOTS) {
      setFormError(`已达 ${MAX_FEEDBACK_SCREENSHOTS} 张截图上限，请先移除已有截图`);
      return;
    }
    setFormError(null);
    setCapturingScreen(true);
    try {
      const existingBytes = screenshots.reduce((sum, s) => sum + s.sizeBytes, 0);
      const shot = await captureDisplayScreenshot({ existingBytes });
      if (shot) {
        setScreenshots((prev) => [...prev, shot].slice(0, MAX_FEEDBACK_SCREENSHOTS));
        setFormNotice(`已截取当前画面（${formatFeedbackBytes(shot.sizeBytes)}）`);
      }
    } catch (err) {
      setFormError(formatUiError(err, '截取当前画面失败，请尝试粘贴或上传系统截图'));
    } finally {
      setCapturingScreen(false);
    }
  };

  const handleSubmit = async () => {
    const trimmed = draft.message.trim();
    if (!trimmed) {
      setFormError('请填写遇到的问题或期望优化的点');
      textareaRef.current?.focus();
      return;
    }
    if (submitting) return;
    setSubmitting(true);
    setFormError(null);
    setFormNotice(null);
    try {
      const res = await learningsApi.submitFeedback({
        message: trimmed,
        kind: draft.kind,
        executionMode: draft.executionMode,
        attachments: screenshots.map((s) => ({
          name: s.name,
          mimeType: s.mimeType,
          dataBase64: s.dataBase64,
        })),
        context: draft.includeContext ? contextSnapshot : null,
        fromTaskId: contextSnapshot.activeTaskId ?? null,
      });
      onFeedbackChanged(res.feedback);
      setDraft({
        kind: draft.kind,
        executionMode: draft.executionMode,
        message: '',
        includeContext: draft.includeContext,
      });
      setScreenshots([]);
      setActiveTab('history');
      onToast(
        res.delivery === 'queued'
          ? '反馈已持久记录并进入 CC-AGENT 自优化队列，空出沙箱/宿主机在线后自动修复'
          : draft.executionMode === 'resident_session'
            ? '反馈已投递至 CC-AGENT 常驻自优化管家，正在定位修复…'
            : '反馈已启动 CC-AGENT 6 角色隔离自优化流水线，完成后将主动通知您',
        { tone: 'success' },
      );
      void onRefreshList().catch(() => {});
    } catch (err) {
      setFormError(formatUiError(err, '提交反馈失败，您的文字与截图已保留，请重试'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleTextareaKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void handleSubmit();
    }
  };

  const fetchDiffForRun = async (runId: string, opts?: { force?: boolean }) => {
    if (loadingDiffRunId === runId) return;
    if (!opts?.force && diffByRunId[runId]) return;
    setLoadingDiffRunId(runId);
    setDiffErrorByRunId((prev) => {
      const next = { ...prev };
      delete next[runId];
      return next;
    });
    try {
      const diff = await learningsApi.getOptimizationRunDiff(runId);
      setDiffByRunId((prev) => ({ ...prev, [runId]: diff }));
    } catch (err) {
      setDiffErrorByRunId((prev) => ({
        ...prev,
        [runId]: formatUiError(err, '加载变更 Diff 失败'),
      }));
    } finally {
      setLoadingDiffRunId(null);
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
    if (busyFeedbackId) return;
    setBusyFeedbackId(item.id);
    try {
      const res = await learningsApi.disposeFeedback(item.id, {
        action,
        ...(note?.trim() ? { note: note.trim() } : {}),
      });
      onFeedbackChanged(res.feedback);
      setRejectingId(null);
      setRejectNote('');
      onToast(
        action === 'merge'
          ? '已批准并将自优化修复合入主分支'
          : '已驳回该自优化提案并清理隔离沙箱',
        { tone: action === 'merge' ? 'success' : 'info' },
      );
      void onRefreshList().catch(() => {});
    } catch (err) {
      onToast(
        formatUiError(err, action === 'merge' ? '合入自优化提案失败' : '驳回提案失败'),
        { tone: 'error' },
      );
    } finally {
      setBusyFeedbackId(null);
    }
  };

  const handleRetry = async (
    item: FeedbackReportItem,
    executionMode?: FeedbackExecutionMode,
  ) => {
    if (busyFeedbackId) return;
    setBusyFeedbackId(item.id);
    try {
      const res = await learningsApi.retryFeedback(
        item.id,
        executionMode ? { executionMode } : undefined,
      );
      onFeedbackChanged(res.feedback);
      onToast(
        res.delivery === 'queued'
          ? '已重新排入 CC-AGENT 自优化队列'
          : executionMode === 'resident_session'
            ? '已转交 CC-AGENT 常驻自优化管家会话处理'
            : '已重新启动 CC-AGENT 6 角色自优化流水线',
        { tone: 'success' },
      );
      void onRefreshList().catch(() => {});
    } catch (err) {
      onToast(formatUiError(err, '重新发起自优化失败'), { tone: 'error' });
    } finally {
      setBusyFeedbackId(null);
    }
  };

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

  if (!open) return null;

  const contextPreviewText = formatContextPreview(contextSnapshot);
  const reviewCount = summary?.reviewReady ?? 0;
  const activeCount = (summary?.running ?? 0) + (summary?.queued ?? 0);

  return (
    <div
      ref={backdropRef}
      role="dialog"
      aria-modal="true"
      aria-label="CC-AGENT 问题反馈与自优化"
      className={`v3-modal-backdrop cc-feedback-backdrop${capturingScreen ? ' is-capturing' : ''}`}
      data-testid="feedback-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isModalBusy) onClose();
      }}
    >
      <div
        ref={cardRef}
        className={`v3-modal-card cc-feedback-modal-card${dragOver ? ' is-drag-over' : ''}`}
        data-testid="feedback-modal-card"
        onPaste={handlePaste}
        onDragOver={(e) => {
          if (activeTab !== 'submit') return;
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
            <div>
              <strong>问题反馈与 CC-AGENT 自优化</strong>
              <span className="cc-feedback-head-sub">
                支持文字与截图，提交后自动接入自优化流程修复并回传进度
              </span>
            </div>
          </div>
          <button
            type="button"
            className="v3-modal-close-btn"
            aria-label="关闭反馈弹窗"
            disabled={isModalBusy}
            onClick={onClose}
          >
            <CloseIcon size={15} />
          </button>
        </div>

        <div className="cc-feedback-tabs" role="tablist" aria-label="反馈功能页签">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'submit'}
            className={`cc-feedback-tab${activeTab === 'submit' ? ' active' : ''}`}
            onClick={() => setActiveTab('submit')}
          >
            提交反馈
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'history'}
            className={`cc-feedback-tab${activeTab === 'history' ? ' active' : ''}`}
            onClick={() => {
              setActiveTab('history');
              void onRefreshList().catch(() => {});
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
            <div className="cc-feedback-form" data-testid="feedback-submit-panel">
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
                <div className="cc-feedback-kind-group" role="radiogroup" aria-label="反馈类型">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={draft.kind === 'bug'}
                    className={`cc-feedback-kind-btn${draft.kind === 'bug' ? ' active' : ''}`}
                    onClick={() => setDraft((prev) => ({ ...prev, kind: 'bug' }))}
                  >
                    <BugIcon size={15} />
                    <span>问题修复</span>
                    <small>报错、样式错位、卡死或交互异常</small>
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={draft.kind === 'optimization'}
                    className={`cc-feedback-kind-btn${draft.kind === 'optimization' ? ' active' : ''}`}
                    onClick={() => setDraft((prev) => ({ ...prev, kind: 'optimization' }))}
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
                    {(draft.message.trim().length > 0 || screenshots.length > 0) && (
                      <button
                        type="button"
                        className="cc-feedback-clear-link"
                        disabled={submitting}
                        onClick={() => {
                          setDraft((prev) => ({ ...prev, message: '' }));
                          setScreenshots([]);
                          setFormError(null);
                          setFormNotice(null);
                        }}
                      >
                        清空草稿
                      </button>
                    )}
                    <span className="cc-feedback-char-count">
                      {draft.message.length} / {MAX_MESSAGE_CHARS}
                    </span>
                  </div>
                </div>
                <textarea
                  id="cc-feedback-msg-input"
                  ref={textareaRef}
                  className="cc-input cc-feedback-textarea"
                  rows={5}
                  maxLength={MAX_MESSAGE_CHARS}
                  value={draft.message}
                  disabled={submitting}
                  onChange={(e) => setDraft((prev) => ({ ...prev, message: e.target.value }))}
                  onKeyDown={handleTextareaKeyDown}
                  placeholder={
                    draft.kind === 'bug'
                      ? `描述遇到的问题与复现步骤，支持直接 ${pasteShortcutLabel} 粘贴截图…`
                      : `描述希望优化的体验点或理想交互，支持直接 ${pasteShortcutLabel} 粘贴截图…`
                  }
                />
                <FieldHint>
                  按 {submitShortcutLabel} 快捷提交；草稿会自动暂存，支持直接粘贴或拖入截图。
                </FieldHint>
              </div>

              {/* Screenshots Zone */}
              <div className="cc-feedback-section">
                <div className="cc-feedback-label-row">
                  <span className="cc-feedback-label">
                    附带截图（可选 · {screenshots.length}/{MAX_FEEDBACK_SCREENSHOTS}）
                  </span>
                  <div className="cc-feedback-shot-actions">
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif"
                      multiple
                      className="sr-only"
                      tabIndex={-1}
                      aria-label="选择截图图片文件"
                      onChange={(e) => {
                        if (e.target.files) {
                          void handleAddFiles(e.target.files);
                        }
                        e.target.value = '';
                      }}
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={submitting || screenshots.length >= MAX_FEEDBACK_SCREENSHOTS}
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
                        disabled={submitting || screenshots.length >= MAX_FEEDBACK_SCREENSHOTS}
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
                    className={`cc-feedback-dropzone${dragOver ? ' is-drag-over' : ''}`}
                    role="button"
                    tabIndex={0}
                    aria-label="点击选择截图、拖拽图片或直接粘贴截图"
                    onClick={() => fileInputRef.current?.click()}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        fileInputRef.current?.click();
                      }
                    }}
                  >
                    <span>
                      点击选图、拖拽图片到此，或按 <kbd>{pasteShortcutLabel}</kbd> 直接粘贴截图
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
                          onClick={() => {
                            setLightboxImgError(false);
                            setLightbox({ url: shot.previewUrl, title: shot.name });
                          }}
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
                          disabled={submitting}
                          onClick={() =>
                            setScreenshots((prev) => prev.filter((item) => item.id !== shot.id))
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
                <div className="cc-feedback-mode-grid" role="radiogroup" aria-label="执行方式">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={draft.executionMode === 'self_optimize_pipeline'}
                    className={`cc-feedback-mode-btn${
                      draft.executionMode === 'self_optimize_pipeline' ? ' active' : ''
                    }`}
                    onClick={() =>
                      setDraft((prev) => ({ ...prev, executionMode: 'self_optimize_pipeline' }))
                    }
                  >
                    <strong>6 角色隔离自优化流水线（推荐）</strong>
                    <small>
                      隔离 Worktree 自动诊断、设计、修复、盲审、定向测试并回传 Diff 与结果
                    </small>
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={draft.executionMode === 'resident_session'}
                    className={`cc-feedback-mode-btn${
                      draft.executionMode === 'resident_session' ? ' active' : ''
                    }`}
                    onClick={() =>
                      setDraft((prev) => ({ ...prev, executionMode: 'resident_session' }))
                    }
                  >
                    <strong>常驻自优化管家会话</strong>
                    <small>直接投递至常驻自进化对话，可随时插话实时交互跟进</small>
                  </button>
                </div>
              </div>

              {contextPreviewText && (
                <label className="cc-feedback-context-toggle">
                  <input
                    type="checkbox"
                    checked={draft.includeContext}
                    disabled={submitting}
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
                <Button type="button" variant="ghost" disabled={submitting} onClick={onClose}>
                  取消
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  loading={submitting}
                  loadingLabel="正在启动自优化…"
                  disabled={!draft.message.trim() || submitting}
                  data-testid="feedback-submit-btn"
                  onClick={() => void handleSubmit()}
                >
                  提交并启动自优化
                </Button>
              </div>
            </div>
          ) : (
            <div className="cc-feedback-history" data-testid="feedback-history-panel">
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
                      className={`cc-feedback-filter-pill${
                        historyFilter === pill.key ? ' active' : ''
                      }`}
                      onClick={() => setHistoryFilter(pill.key)}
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
                    onClick={() => {
                      onClose();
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
                    onClick={async () => {
                      setRefreshingList(true);
                      setBrokenAttachmentIds({});
                      try {
                        await onRefreshList();
                      } finally {
                        setRefreshingList(false);
                      }
                    }}
                  >
                    <RefreshIcon size={13} />
                    刷新
                  </Button>
                </div>
              </div>

              {loadingList && feedbacks.length === 0 ? (
                <StatePanel variant="loading" title="正在加载反馈与自优化记录…" compact />
              ) : listError && feedbacks.length === 0 ? (
                <StatePanel
                  variant="error"
                  title="加载反馈记录失败"
                  description={listError}
                  actionLabel="重试加载"
                  onAction={() => void onRefreshList()}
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
                    else setHistoryFilter('all');
                  }}
                  compact
                />
              ) : (
                <div className="cc-feedback-card-list">
                  {filteredFeedbacks.map((item) => {
                    const statusMeta = formatFeedbackStatusMeta(item.status);
                    const isHighlighted = highlightFeedbackId === item.id;
                    const isItemBusy = busyFeedbackId === item.id;
                    const runDiff = item.optimizationRunId
                      ? diffByRunId[item.optimizationRunId]
                      : undefined;
                    const diffOpen =
                      Boolean(item.optimizationRunId) &&
                      expandedDiffRunId === item.optimizationRunId;
                    const diffErr = item.optimizationRunId
                      ? diffErrorByRunId[item.optimizationRunId]
                      : undefined;
                    const stageByRole = new Map(item.stages.map((s) => [s.role, s]));
                    const ctxSummary = formatContextPreview(item.context);

                    return (
                      <article
                        key={item.id}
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

                        <p className="cc-feedback-item-message">{item.message}</p>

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
                                  onClick={() => {
                                    setLightboxImgError(false);
                                    setLightbox({ url: att.dataUrl, title: att.name });
                                  }}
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
                          <div className="cc-feedback-item-context">{ctxSummary}</div>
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
                                  const tipParts = [
                                    `${st.short} · ${formatStageStatusText(st.stStatus)}`,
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

                        {(item.resolutionSummary || item.deliveryNote || item.lastError) && (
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
                            <p>
                              {item.resolutionSummary || item.deliveryNote || item.lastError}
                            </p>
                            {(item.touchedFiles.length > 0 ||
                              item.additions > 0 ||
                              item.deletions > 0) && (
                              <div className="cc-feedback-diff-summary">
                                <span>
                                  改动 {item.touchedFiles.length} 个文件（+{item.additions} / -
                                  {item.deletions}）
                                </span>
                                {item.touchedFiles.slice(0, 4).map((fp) => (
                                  <code key={fp} className="cc-feedback-file-chip">
                                    {fp}
                                  </code>
                                ))}
                                {item.touchedFiles.length > 4 && (
                                  <span className="cc-feedback-more-files">
                                    +{item.touchedFiles.length - 4}
                                  </span>
                                )}
                              </div>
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
                                variant="primary"
                                loading={isItemBusy}
                                loadingLabel="合入中…"
                                disabled={Boolean(busyFeedbackId)}
                                onClick={() => void handleDispose(item, 'merge')}
                              >
                                批准并合入主分支
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="danger"
                                disabled={Boolean(busyFeedbackId)}
                                onClick={() => {
                                  setRejectingId(rejectingId === item.id ? null : item.id);
                                  setRejectNote('');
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
                              loading={isItemBusy}
                              loadingLabel="启动中…"
                              disabled={Boolean(busyFeedbackId)}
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
                              disabled={Boolean(busyFeedbackId)}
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
                              onClick={() => {
                                onClose();
                                onOpenTask(item.residentTaskId!);
                              }}
                            >
                              查看执行会话
                            </Button>
                          )}
                        </div>

                        {/* Inline Reject Note Form */}
                        {rejectingId === item.id && (
                          <div className="cc-feedback-reject-box">
                            <input
                              type="text"
                              className="cc-input"
                              value={rejectNote}
                              placeholder="可选：填写驳回原因（将沉淀为后续自优化防复发信号）"
                              aria-label="驳回自优化提案原因"
                              onChange={(e) => setRejectNote(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  void handleDispose(item, 'discard', rejectNote);
                                }
                              }}
                            />
                            <div className="cc-feedback-reject-actions">
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={() => {
                                  setRejectingId(null);
                                  setRejectNote('');
                                }}
                              >
                                取消
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="danger"
                                loading={isItemBusy}
                                loadingLabel="驳回中…"
                                onClick={() => void handleDispose(item, 'discard', rejectNote)}
                              >
                                确认驳回
                              </Button>
                            </div>
                          </div>
                        )}

                        {/* Inline Unified Diff Viewer */}
                        {diffOpen && item.optimizationRunId && (
                          <div className="cc-feedback-diff-drawer">
                            {loadingDiffRunId === item.optimizationRunId ? (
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
                                            onClick={() => {
                                              onClose();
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
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* In-modal Screenshot Lightbox (consumes Escape without closing FeedbackModal) */}
      {lightbox && (
        <div
          className="cc-feedback-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={`截图放大预览：${lightbox.title}`}
          data-testid="feedback-lightbox"
          onClick={() => setLightbox(null)}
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
                onClick={() => setLightbox(null)}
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
    </div>
  );
}
