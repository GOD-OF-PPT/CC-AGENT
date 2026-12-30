import type { GitDiffFile } from '@cc-agent/protocol';
import { Fragment, useEffect, useMemo, useRef, useState, type TouchEvent as ReactTouchEvent } from 'react';
import { createPortal } from 'react-dom';
import { tasksApi, type DiffCommentItem, type TaskItem } from '../../lib/api';
import { CheckIcon, CloseIcon, RefreshIcon, SearchIcon } from '../../components/ui/icons';
import { Badge, Banner, Button, Card, FieldHint, StatePanel } from '../../components/ui/primitives';
import { ConfirmModal, useConfirmArm } from '../../components/ui/ConfirmArm';
import { isNoiseDiffFile, normalizeLineRange } from '../workbench/RightInspectorDock';
import {
  acquireModelSheetBodyLock,
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  isFinePointerDevice,
  useBackDismiss,
  useIsMobileTouch,
} from '../../lib/mobileTouch';
import { formatShortcutForOs } from '../../lib/shortcuts';
import { formatUiError } from '../../lib/uiError';
import { isTopmostModalContainer, useModalFocus } from '../../lib/useModalFocus';
import { clippedDiffCodeStyle, clippedDiffRowStyle, getDiffPreview } from './diffPreviewBudget';

const MAX_DIFF_LINES_INITIAL = 1500;

const DIFF_OVERLAY_LAYER_SELECTOR = [
  '.v3-modal-backdrop',
  '.v3-approval-sheet-backdrop',
  '.v3-confirm-modal-backdrop',
  '.v3-takeover-backdrop',
  '.v3-switch-preflight-backdrop',
  '.cc-ap-backdrop',
  '.v3-jump-backdrop',
  '.v3-shortcuts-backdrop',
  '.v3-text-modal-backdrop',
  '.cc-lightbox-backdrop',
  '.cc-feedback-lightbox',
  '.cc-feedback-backdrop',
  '.v4-quota-info-sheet-backdrop',
  '.v5-mobile-control-sheet',
  '.v3-stash-popover.is-mobile-sheet',
  '.v3-mobile-sheet-backdrop',
  '.v3-model-sheet-backdrop',
].join(', ');

function isVisibleOverlayElement(el: Element): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.getAttribute('aria-hidden') === 'true') return false;
  const style = window.getComputedStyle(el);
  return style.display !== 'none' && style.visibility !== 'hidden';
}

function isBlockedByHigherOverlay(rootEl: HTMLElement | null): boolean {
  if (!rootEl || typeof document === 'undefined' || typeof window === 'undefined') return false;
  const feedbackBackdrops = Array.from(document.querySelectorAll('.cc-feedback-backdrop')).filter(
    isVisibleOverlayElement,
  );
  if (feedbackBackdrops.some((el) => !el.contains(rootEl))) return true;
  const ownLayer = rootEl.closest(DIFF_OVERLAY_LAYER_SELECTOR);
  const visibleLayers = Array.from(document.querySelectorAll(DIFF_OVERLAY_LAYER_SELECTOR)).filter(
    isVisibleOverlayElement,
  );
  if (visibleLayers.length === 0) return false;
  if (!ownLayer) return true;
  return !isTopmostModalContainer(rootEl);
}

type SplitDiffPair = {
  left: GitDiffFile['lines'][number] | null;
  right: GitDiffFile['lines'][number] | null;
};

type DraftAnchor = {
  filePath: string;
  lineNumber: number;
  endLine?: number;
  side: 'old' | 'new';
};

function isSameDraftAnchor(a: DraftAnchor | null, b: DraftAnchor | null): boolean {
  if (!a || !b) return false;
  return (
    a.filePath === b.filePath &&
    a.lineNumber === b.lineNumber &&
    (a.endLine ?? null) === (b.endLine ?? null) &&
    a.side === b.side
  );
}

function buildSplitDiffRows(lines: GitDiffFile['lines'] | undefined): SplitDiffPair[] {
  const safeLines = Array.isArray(lines) ? lines : [];
  const out: SplitDiffPair[] = [];
  let i = 0;
  while (i < safeLines.length) {
    const cur = safeLines[i]!;
    if (cur.kind === 'del') {
      const dels: GitDiffFile['lines'] = [];
      const adds: GitDiffFile['lines'] = [];
      while (i < safeLines.length && safeLines[i]!.kind === 'del') {
        dels.push(safeLines[i]!);
        i++;
      }
      while (i < safeLines.length && safeLines[i]!.kind === 'add') {
        adds.push(safeLines[i]!);
        i++;
      }
      const maxLen = Math.max(dels.length, adds.length);
      for (let k = 0; k < maxLen; k++) {
        out.push({ left: dels[k] ?? null, right: adds[k] ?? null });
      }
      continue;
    }
    if (cur.kind === 'add') {
      out.push({ left: null, right: cur });
      i++;
      continue;
    }
    out.push({ left: cur, right: cur });
    i++;
  }
  return out;
}

interface DiffReviewViewProps {
  task: TaskItem;
  comments: DiffCommentItem[];
  onRefresh: () => Promise<void>;
  onBack?: () => void;
  onAttachToComposer?: () => void;
  onUnsavedDraftChange?: (hasUnsavedDraft: boolean) => void;
}

export function DiffReviewView({
  task,
  comments,
  onRefresh,
  onBack,
  onAttachToComposer,
  onUnsavedDraftChange,
}: DiffReviewViewProps) {
  const isNarrowSplit = useIsMobileTouch(768);
  const isCompactTree = useIsMobileTouch(980);
  const [files, setFiles] = useState<GitDiffFile[]>([]);
  const [totals, setTotals] = useState({ add: 0, del: 0 });
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [mode, setMode] = useState<'unified' | 'split'>('unified');
  const effectiveMode = isNarrowSplit ? 'unified' : mode;
  const [fileQuery, setFileQuery] = useState('');
  const [hideNoise, setHideNoise] = useState(false);
  const [treeOpen, setTreeOpen] = useState(false);
  const [expandedLargeFiles, setExpandedLargeFiles] = useState<Record<string, boolean>>({});
  const [viewedFiles, setViewedFiles] = useState<Record<string, boolean>>({});
  const [draftLine, setDraftLine] = useState<{
    filePath: string;
    lineNumber: number;
    endLine?: number;
    side: 'old' | 'new';
  } | null>(null);
  const [draftText, setDraftText] = useState('');
  const [loading, setLoading] = useState(true);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [prDraftOpen, setPrDraftOpen] = useState(false);
  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  const [prInitialSnapshot, setPrInitialSnapshot] = useState('');
  const [prError, setPrError] = useState<string | null>(null);
  const [discardModalOpen, setDiscardModalOpen] = useState(false);
  const [pendingFileSwitch, setPendingFileSwitch] = useState<{
    path: string;
    fromCompactTree: boolean;
  } | null>(null);
  const loadSeqRef = useRef(0);
  const actionSeqRef = useRef(0);
  const busyRef = useRef(false);
  const taskIdRef = useRef(task.id);
  taskIdRef.current = task.id;
  const hasLoadedOnceRef = useRef(false);
  hasLoadedOnceRef.current = hasLoadedOnce;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const draftLineRef = useRef(draftLine);
  draftLineRef.current = draftLine;
  const draftTextRef = useRef(draftText);
  draftTextRef.current = draftText;
  const draftSaveInFlightRef = useRef(false);
  const mergeConfirm = useConfirmArm(3500);
  const prCloseConfirm = useConfirmArm(3500);
  const draftCancelConfirm = useConfirmArm(3000);
  const backConfirm = useConfirmArm(3500);
  const attachConfirm = useConfirmArm(3500);
  const retainedDiscardConfirm = useConfirmArm(3000);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressOriginRef = useRef<{ x: number; y: number } | null>(null);
  const draftCardRef = useRef<HTMLDivElement | null>(null);
  const draftTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const retainedDraftBarRef = useRef<HTMLDivElement | null>(null);
  const retainedDraftTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const draftGuardBackdropRef = useRef<HTMLDivElement | null>(null);
  const draftGuardCardRef = useRef<HTMLDivElement | null>(null);
  const fileSearchRef = useRef<HTMLInputElement | null>(null);
  const bannerAnchorRef = useRef<HTMLDivElement | null>(null);
  const prBackdropRef = useRef<HTMLDivElement | null>(null);
  const prCardRef = useRef<HTMLDivElement | null>(null);
  const onUnsavedDraftChangeRef = useRef(onUnsavedDraftChange);
  onUnsavedDraftChangeRef.current = onUnsavedDraftChange;

  const hasUnsavedDraft = Boolean(draftLine && draftText.trim().length > 0);

  useEffect(() => { onUnsavedDraftChangeRef.current?.(hasUnsavedDraft); }, [hasUnsavedDraft]);
  useEffect(() => () => { onUnsavedDraftChangeRef.current?.(false); }, []);

  const isPrDirty = prDraftOpen && `${prTitle}\n${prBody}` !== prInitialSnapshot;

  function requestClosePrModal(): boolean {
    if (busy || busyRef.current) return false;
    if (isPrDirty) {
      if (!prCloseConfirm.armed) {
        prCloseConfirm.arm();
        return false;
      }
      prCloseConfirm.disarm();
      setPrDraftOpen(false);
      setPrError(null);
      return true;
    }
    prCloseConfirm.disarm();
    setPrDraftOpen(false);
    setPrError(null);
    return true;
  }

  useBackDismiss(prDraftOpen, requestClosePrModal, 'diff-pr-modal');
  useModalFocus({
    open: prDraftOpen,
    containerRef: prCardRef,
    canClose: !busy,
    onClose: requestClosePrModal,
  });

  function cancelPendingFileSwitch(): boolean {
    if (busy || busyRef.current) return false;
    setPendingFileSwitch(null);
    window.requestAnimationFrame(() => {
      draftTextareaRef.current?.focus();
    });
    return true;
  }

  useBackDismiss(pendingFileSwitch !== null, cancelPendingFileSwitch, 'diff-draft-guard-modal');
  useModalFocus({
    open: pendingFileSwitch !== null,
    containerRef: draftGuardCardRef,
    canClose: !busy,
    onClose: cancelPendingFileSwitch,
  });

  useEffect(() => {
    if (pendingFileSwitch === null) return;
    const cleanups: Array<() => void> = [acquireModelSheetBodyLock()];
    if (draftGuardBackdropRef.current) {
      cleanups.push(attachBackdropTouchLock(draftGuardBackdropRef.current));
    }
    if (draftGuardCardRef.current) {
      cleanups.push(
        attachTouchScrollGuard(draftGuardCardRef.current, {
          verticalScrollSelectors: ['.v3-confirm-modal-body'],
        }),
      );
    }
    return () => {
      for (const fn of cleanups) fn();
    };
  }, [pendingFileSwitch !== null]);

  useEffect(() => {
    if ((error || notice) && bannerAnchorRef.current) {
      bannerAnchorRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    }
  }, [error, notice]);

  useEffect(() => {
    if (!prDraftOpen) return;
    const cleanups: Array<() => void> = [acquireModelSheetBodyLock()];
    if (prBackdropRef.current) cleanups.push(attachBackdropTouchLock(prBackdropRef.current));
    if (prCardRef.current) {
      cleanups.push(
        attachTouchScrollGuard(prCardRef.current, {
          verticalScrollSelectors: ['.v3-pr-modal-body'],
        }),
      );
    }
    return () => {
      for (const fn of cleanups) fn();
    };
  }, [prDraftOpen]);

  useEffect(() => {
    if (!draftLine) return;
    const id = window.requestAnimationFrame(() => {
      draftCardRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    });
    return () => window.cancelAnimationFrame(id);
  }, [draftLine]);

  useEffect(() => {
    return () => {
      if (longPressTimerRef.current) window.clearTimeout(longPressTimerRef.current);
    };
  }, []);

  async function loadDiff() {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    setLoadFailed(false);
    setLoadError(null);
    try {
      const res = await tasksApi.diff(task.id);
      if (seq !== loadSeqRef.current) return;
      const nextFiles = res.files ?? [];
      setFiles(nextFiles);
      setSelectedPath((current) => {
        if (current && nextFiles.some((f) => f.path === current)) return current;
        if (current && draftLineRef.current?.filePath === current) return current;
        return nextFiles[0]?.path ?? null;
      });
      setTotals({ add: res.totalAdditions ?? 0, del: res.totalDeletions ?? 0 });
      setHasLoadedOnce(true);
      setLoadFailed(false);
      setLoadError(null);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      const msg = formatUiError(err, '无法加载 Diff');
      setLoadFailed(true);
      setLoadError(msg);
      if (hasLoadedOnceRef.current) {
        setError(msg);
      }
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }

  useEffect(() => {
    actionSeqRef.current += 1;
    busyRef.current = false;
    setBusy(false);
    setFiles([]);
    setTotals({ add: 0, del: 0 });
    setHasLoadedOnce(false);
    hasLoadedOnceRef.current = false;
    setLoadFailed(false);
    setLoadError(null);
    setError(null);
    setNotice(null);
    setFileQuery('');
    setHideNoise(false);
    setViewedFiles({});
    setExpandedLargeFiles({});
    setSelectedPath(null);
    setPendingFileSwitch(null);
    setTreeOpen(false);
    setPrDraftOpen(false);
    setPrTitle('');
    setPrBody('');
    setPrInitialSnapshot('');
    setPrError(null);
    setDiscardModalOpen(false);
    mergeConfirm.disarm();
    prCloseConfirm.disarm();
    draftSaveInFlightRef.current = false;
    clearDraftState();
    void loadDiff();
  }, [task.id]);

  const noiseCount = useMemo(() => files.filter((f) => isNoiseDiffFile(f.path)).length, [files]);
  const filteredFiles = useMemo(() => {
    const q = fileQuery.trim().toLowerCase();
    return files.filter((f) => {
      if (hideNoise && isNoiseDiffFile(f.path)) return false;
      if (q && !f.path.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [files, hideNoise, fileQuery]);

  useEffect(() => {
    if (!pendingFileSwitch) return;
    if (!files.some((f) => f.path === pendingFileSwitch.path)) {
      setPendingFileSwitch(null);
    }
  }, [pendingFileSwitch, files]);

  const selectedFileInDiff = useMemo(
    () => (selectedPath ? files.find((f) => f.path === selectedPath) ?? null : null),
    [files, selectedPath],
  );
  const filteredSelectedFile = selectedPath
    ? filteredFiles.find((f) => f.path === selectedPath) ?? null
    : null;
  const draftFileMissing = Boolean(
    selectedPath && !selectedFileInDiff && hasUnsavedDraft && draftLine?.filePath === selectedPath,
  );
  const activeFile = draftFileMissing
    ? null
    : filteredSelectedFile ??
      (hasUnsavedDraft
        ? (selectedFileInDiff ?? filteredFiles[0] ?? files[0] ?? null)
        : (filteredFiles[0] ?? null));
  const activeFilteredIdx = activeFile
    ? filteredFiles.findIndex((f) => f.path === activeFile.path)
    : -1;

  useEffect(() => {
    if (!hasUnsavedDraft && activeFile && selectedPath !== activeFile.path) {
      setSelectedPath(activeFile.path);
    }
  }, [activeFile, hasUnsavedDraft, selectedPath]);

  function clearDraftState() {
    setDraftLine(null);
    setDraftText('');
    draftCancelConfirm.disarm();
    backConfirm.disarm();
    attachConfirm.disarm();
    retainedDiscardConfirm.disarm();
  }

  function focusDraftSoon() {
    window.requestAnimationFrame(() => {
      draftCardRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
      draftTextareaRef.current?.focus();
    });
  }

  function focusRetainedDraftSoon() {
    window.requestAnimationFrame(() => {
      retainedDraftBarRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
      retainedDraftTextareaRef.current?.focus();
    });
  }

  function requestSelectFile(nextPath: string, fromCompactTree = false) {
    if (busy) return;
    const target = files.find((f) => f.path === nextPath);
    if (!target) return;
    if (target.path === activeFile?.path) {
      if (!hasUnsavedDraft && selectedPath !== target.path) setSelectedPath(target.path);
      if (fromCompactTree) setTreeOpen(false);
      return;
    }
    if (!hasUnsavedDraft) {
      if (draftLine !== null) clearDraftState();
      setSelectedPath(target.path);
      if (fromCompactTree) setTreeOpen(false);
      return;
    }
    if (target.path === draftLine?.filePath) {
      setSelectedPath(target.path);
      if (fromCompactTree) setTreeOpen(false);
      focusDraftSoon();
      return;
    }
    setPendingFileSwitch({ path: target.path, fromCompactTree });
  }

  function requestStepFile(delta: number) {
    if (filteredFiles.length === 0) return;
    const currentPos = activeFile
      ? filteredFiles.findIndex((f) => f.path === activeFile.path)
      : -1;
    const nextPos =
      currentPos < 0
        ? delta > 0
          ? 0
          : filteredFiles.length - 1
        : (currentPos + delta + filteredFiles.length) % filteredFiles.length;
    const target = filteredFiles[nextPos];
    if (target) requestSelectFile(target.path);
  }

  function jumpToDraftLine() {
    if (!draftLine || busy) return;
    const targetPath = draftLine.filePath;
    if (!files.some((f) => f.path === targetPath)) {
      setTreeOpen(false);
      focusRetainedDraftSoon();
      return;
    }
    if (!filteredFiles.some((f) => f.path === targetPath)) {
      if (fileQuery) setFileQuery('');
      if (hideNoise && isNoiseDiffFile(targetPath)) setHideNoise(false);
    }
    setSelectedPath(targetPath);
    setTreeOpen(false);
    focusDraftSoon();
  }

  function confirmGuardOrRun(arm: ReturnType<typeof useConfirmArm>, fn?: () => void) {
    if (!fn || busy) return;
    if (hasUnsavedDraft) {
      arm.trigger(() => {
        clearDraftState();
        onUnsavedDraftChangeRef.current?.(false);
        fn();
      });
      return;
    }
    clearDraftState();
    fn();
  }

  const handleRequestBack = () => confirmGuardOrRun(backConfirm, onBack);
  const handleRequestAttachToComposer = () => confirmGuardOrRun(attachConfirm, onAttachToComposer);

  // T3 Code Diff shortcuts: ⌘F focuses file filter; Alt+ArrowUp/Down steps files
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (prDraftOpen || discardModalOpen || pendingFileSwitch !== null) return;
      if (isBlockedByHigherOverlay(rootRef.current)) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        if (isCompactTree) setTreeOpen(true);
        window.requestAnimationFrame(() => {
          fileSearchRef.current?.focus();
          fileSearchRef.current?.select();
        });
        return;
      }
      if (e.altKey && !e.metaKey && !e.ctrlKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        const active = document.activeElement;
        if (
          active instanceof HTMLElement &&
          (active.tagName === 'TEXTAREA' ||
            active.tagName === 'INPUT' ||
            active.tagName === 'SELECT' ||
            active.isContentEditable ||
            Boolean(active.closest('[contenteditable="true"]')))
        ) {
          return;
        }
        if (filteredFiles.length <= 1) return;
        e.preventDefault();
        requestStepFile(e.key === 'ArrowDown' ? 1 : -1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    filteredFiles,
    activeFile,
    files,
    busy,
    hasUnsavedDraft,
    draftLine,
    prDraftOpen,
    discardModalOpen,
    pendingFileSwitch,
    isCompactTree,
  ]);

  const viewedCount = useMemo(
    () => files.filter((f) => Boolean(viewedFiles[f.path])).length,
    [files, viewedFiles],
  );
  const unsentCount = comments.filter((c) => !c.sentToAgent).length;

  const commentsByAnchorKey = useMemo(() => {
    const map = new Map<string, DiffCommentItem[]>();
    for (const c of comments) {
      const side = c.side === 'old' ? 'old' : 'new';
      const anchorLine = c.endLine ?? c.lineNumber;
      const key = `${c.filePath}::${side}::${anchorLine}`;
      const list = map.get(key);
      if (list) list.push(c);
      else map.set(key, [c]);
    }
    return map;
  }, [comments]);

  const activeFileOrphanedComments = useMemo(() => {
    if (!activeFile) return [];
    const safeLines = Array.isArray(activeFile.lines) ? activeFile.lines : [];
    const validOld = new Set<number>();
    const validNew = new Set<number>();
    for (const line of safeLines) {
      if (line.oldLine > 0) validOld.add(line.oldLine);
      if (line.newLine > 0) validNew.add(line.newLine);
    }
    return comments.filter((c) => {
      if (c.filePath !== activeFile.path) return false;
      const anchorLine = c.endLine ?? c.lineNumber;
      return c.side === 'old' ? !validOld.has(anchorLine) : !validNew.has(anchorLine);
    });
  }, [activeFile, comments]);

  const otherFilesOrphanedComments = useMemo(() => {
    const fileSet = new Set(files.map((f) => f.path));
    return comments.filter((c) => !fileSet.has(c.filePath));
  }, [files, comments]);

  async function handleSaveComment(): Promise<boolean> {
    if (!draftLine || !draftText.trim() || busyRef.current || draftSaveInFlightRef.current) return false;
    const reqTaskId = task.id;
    const seq = ++actionSeqRef.current;
    const submittedLine: DraftAnchor = { ...draftLine };
    const submittedRaw = draftText;
    const submittedText = submittedRaw.trim();
    busyRef.current = true;
    draftSaveInFlightRef.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    let keptNewerDraft = false;
    try {
      await tasksApi.addComment(reqTaskId, {
        filePath: submittedLine.filePath,
        lineNumber: submittedLine.lineNumber,
        ...(submittedLine.endLine && submittedLine.endLine > submittedLine.lineNumber
          ? { endLine: submittedLine.endLine }
          : {}),
        side: submittedLine.side,
        body: submittedText,
      });
      if (taskIdRef.current !== reqTaskId) return false;
      const currentLine = draftLineRef.current;
      const currentRaw = draftTextRef.current;
      if (currentLine && isSameDraftAnchor(currentLine, submittedLine)) {
        if (currentRaw.trim() === submittedText) {
          clearDraftState();
        } else if (submittedRaw && currentRaw.startsWith(submittedRaw)) {
          const remainder = currentRaw.slice(submittedRaw.length);
          if (remainder.trim()) {
            setDraftText(remainder);
            keptNewerDraft = true;
          } else {
            clearDraftState();
          }
        } else {
          keptNewerDraft = true;
        }
      } else if (currentLine) {
        keptNewerDraft = true;
      }
      setNotice(
        keptNewerDraft
          ? '已保存提交时的批注内容，保存期间补写的文本已保留在草稿中'
          : '已保存行内批注，可继续添加或点击底部「发回批注」打包提交',
      );
      try {
        await onRefresh();
      } catch {
        if (taskIdRef.current === reqTaskId) {
          setNotice(
            keptNewerDraft
              ? '已保存提交时的批注内容，但刷新批注列表失败，请稍后点击刷新'
              : '已保存行内批注，但刷新批注列表失败，请稍后点击刷新',
          );
        }
      }
      return true;
    } catch (err) {
      if (taskIdRef.current === reqTaskId) {
        setError(formatUiError(err, '添加批注失败'));
      }
      return false;
    } finally {
      if (actionSeqRef.current === seq) {
        busyRef.current = false;
        draftSaveInFlightRef.current = false;
        setBusy(false);
      }
    }
  }

  function commitPendingSwitch(discard: boolean) {
    if (!pendingFileSwitch || busy || busyRef.current) return;
    const target = pendingFileSwitch;
    setPendingFileSwitch(null);
    if (discard) clearDraftState();
    if (files.some((f) => f.path === target.path)) {
      setSelectedPath(target.path);
    }
    if (target.fromCompactTree) setTreeOpen(false);
  }

  async function saveDraftAndSwitchFile() {
    if (!pendingFileSwitch || busy || busyRef.current) return;
    const target = pendingFileSwitch;
    const ok = await handleSaveComment();
    setPendingFileSwitch(null);
    if (!ok) return;
    if (files.some((f) => f.path === target.path)) {
      setSelectedPath(target.path);
    }
    if (target.fromCompactTree) setTreeOpen(false);
  }

  async function handleSendComments() {
    if (busyRef.current) return;
    const reqTaskId = task.id;
    const harness = task.harness;
    const seq = ++actionSeqRef.current;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await tasksApi.sendComments(reqTaskId);
      if (taskIdRef.current !== reqTaskId) return;
      setNotice(`已打包 ${res.sentCount} 条行内评论发回 ${harness} 继续修改`);
      try {
        await onRefresh();
      } catch {
        if (taskIdRef.current === reqTaskId) {
          setNotice(`已打包 ${res.sentCount} 条行内评论发回 ${harness}，但刷新详情失败，请稍后点击刷新`);
        }
      }
    } catch (err) {
      if (taskIdRef.current === reqTaskId) {
        setError(formatUiError(err, '发送批注失败'));
      }
    } finally {
      if (actionSeqRef.current === seq) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }

  async function handleOpenPrDraft() {
    if (busyRef.current) return;
    const reqTaskId = task.id;
    const seq = ++actionSeqRef.current;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setPrError(null);
    try {
      const draft = await tasksApi.draftPr(reqTaskId);
      if (taskIdRef.current !== reqTaskId) return;
      setPrTitle(draft.title);
      setPrBody(draft.body);
      setPrInitialSnapshot(`${draft.title}\n${draft.body}`);
      prCloseConfirm.disarm();
      setPrDraftOpen(true);
    } catch (err) {
      if (taskIdRef.current === reqTaskId) {
        setError(formatUiError(err, '生成 PR 草稿失败'));
      }
    } finally {
      if (actionSeqRef.current === seq) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }

  async function handleCreatePr() {
    if (!prTitle.trim() || busyRef.current) return;
    const reqTaskId = task.id;
    const seq = ++actionSeqRef.current;
    busyRef.current = true;
    setBusy(true);
    setPrError(null);
    setNotice(null);
    try {
      const res = await tasksApi.createPr(reqTaskId, {
        title: prTitle.trim(),
        body: prBody,
      });
      if (taskIdRef.current !== reqTaskId) return;
      setPrDraftOpen(false);
      setNotice(`已推送分支并创建 PR #${res.number}：${res.url}`);
      try {
        await onRefresh();
      } catch {
        if (taskIdRef.current === reqTaskId) {
          setNotice(`已推送分支并创建 PR #${res.number}：${res.url}（刷新状态失败，请稍后刷新）`);
        }
      }
    } catch (err) {
      if (taskIdRef.current === reqTaskId) {
        setPrError(formatUiError(err, '推送并创建 PR 失败'));
      }
    } finally {
      if (actionSeqRef.current === seq) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }

  async function handleFinish(action: 'merge' | 'discard' | 'commit') {
    if (busyRef.current) return;
    const reqTaskId = task.id;
    const branchName = task.branchName;
    const baseBranch = task.baseBranch;
    const seq = ++actionSeqRef.current;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await tasksApi.finish(reqTaskId, action);
      if (taskIdRef.current !== reqTaskId) return;
      const baseMsg =
        action === 'merge'
          ? `已合并 ${branchName} 到 ${baseBranch} 并清理 worktree`
          : action === 'discard'
            ? '已丢弃变更并清理 worktree'
            : '已提交 worktree 变更';
      setNotice(baseMsg);
      if (action === 'discard') {
        setFiles([]);
        setTotals({ add: 0, del: 0 });
        try {
          await onRefresh();
        } catch {
          if (taskIdRef.current === reqTaskId) {
            setNotice(`${baseMsg}，但刷新任务列表失败，请稍后刷新`);
          }
        }
      } else {
        let refreshFailed = false;
        try {
          await onRefresh();
        } catch {
          refreshFailed = true;
        }
        if (taskIdRef.current !== reqTaskId) return;
        await loadDiff();
        if (refreshFailed && taskIdRef.current === reqTaskId) {
          setNotice(`${baseMsg}，但刷新任务详情失败，请稍后刷新`);
        }
      }
    } catch (err) {
      if (taskIdRef.current === reqTaskId) {
        setError(formatUiError(err, '收尾操作失败'));
      }
    } finally {
      if (actionSeqRef.current === seq) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }

  function startLongPress(
    e: ReactTouchEvent,
    filePath: string,
    lineNumber: number,
    side: 'old' | 'new',
  ) {
    if (longPressTimerRef.current) window.clearTimeout(longPressTimerRef.current);
    const t = e.touches[0];
    longPressOriginRef.current = t ? { x: t.clientX, y: t.clientY } : null;
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTimerRef.current = null;
      try {
        navigator.vibrate?.(10);
      } catch {
        // ignore
      }
      selectCommentLine(filePath, lineNumber, side, false);
    }, 340);
  }

  function handleLongPressMove(e: ReactTouchEvent) {
    if (!longPressTimerRef.current || !longPressOriginRef.current) return;
    const t = e.touches[0];
    if (!t) return;
    const dx = t.clientX - longPressOriginRef.current.x;
    const dy = t.clientY - longPressOriginRef.current.y;
    if (Math.hypot(dx, dy) > 12) {
      cancelLongPress();
    }
  }

  function cancelLongPress() {
    longPressOriginRef.current = null;
    if (longPressTimerRef.current) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }

  function selectCommentLine(
    filePath: string,
    lineNumber: number,
    side: 'old' | 'new',
    shiftKey: boolean,
  ) {
    if (lineNumber <= 0 || busy) return;
    if (hasUnsavedDraft && draftLine && draftLine.filePath !== filePath) {
      setError(
        `当前仍保留着 ${draftLine.filePath} 的未保存批注草稿，请先在上方草稿保留条中保存或丢弃后再在当前文件新建批注。`,
      );
      retainedDraftBarRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
      return;
    }
    if (shiftKey && draftLine && draftLine.filePath === filePath && draftLine.side === side) {
      if (typeof window !== 'undefined') {
        window.getSelection()?.removeAllRanges();
      }
      const range = normalizeLineRange(draftLine.lineNumber, lineNumber);
      setDraftLine({
        filePath,
        lineNumber: range.startLine,
        endLine: range.endLine,
        side,
      });
      return;
    }
    if (hasUnsavedDraft && draftLine) {
      if (
        draftLine.filePath === filePath &&
        draftLine.lineNumber === lineNumber &&
        draftLine.side === side &&
        !draftLine.endLine
      ) {
        focusDraftSoon();
        return;
      }
      setError(
        `当前在 ${draftLine.filePath}:${formatDraftRangeLabel(draftLine)} 已输入未保存批注，请先保存或取消草稿后再切换批注行，避免草稿错位。`,
      );
      focusDraftSoon();
      return;
    }
    setDraftLine({ filePath, lineNumber, side });
  }

  function handleRowClickComment(
    e: React.MouseEvent,
    filePath: string,
    lineNumber: number,
    side: 'old' | 'new',
  ) {
    if (!isFinePointerDevice()) return;
    if (lineNumber <= 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, textarea, input, a')) return;
    if (!e.shiftKey) {
      const sel = typeof window !== 'undefined' ? window.getSelection()?.toString().trim() : '';
      if (sel) return;
    }
    selectCommentLine(filePath, lineNumber, side, e.shiftKey);
  }

  function cancelDraftComment() {
    if (busy) return;
    if (draftText.trim()) {
      draftCancelConfirm.trigger(() => {
        clearDraftState();
      });
      return;
    }
    clearDraftState();
  }

  function formatDraftRangeLabel(target: NonNullable<typeof draftLine>): string {
    return target.endLine && target.endLine > target.lineNumber
      ? `L${target.lineNumber}–L${target.endLine}`
      : `L${target.lineNumber}`;
  }

  function renderInlineDraftCard() {
    if (!draftLine) return null;
    const fine = isFinePointerDevice();
    const rangeStr = formatDraftRangeLabel(draftLine);
    return (
      <div ref={draftCardRef} className="cc-comment-card v3-inline-draft-card" style={{ margin: '6px 8px' }}>
        <div style={{ fontSize: 12, color: 'var(--blue)', marginBottom: 6 }} className="mono">
          添加行内批注：{draftLine.filePath}:{rangeStr} ({draftLine.side === 'old' ? '旧' : '新'}
          {fine ? ' · Shift+点击其他行可扩展多行范围' : ''})
        </div>
        <textarea
          ref={draftTextareaRef}
          autoFocus
          disabled={busy}
          aria-busy={busy || undefined}
          className="cc-input"
          style={{ height: 68, padding: 8, resize: 'vertical' }}
          value={draftText}
          onChange={(e) => {
            setDraftText(e.target.value);
            if (draftCancelConfirm.armed) draftCancelConfirm.disarm();
            if (backConfirm.armed) backConfirm.disarm();
            if (attachConfirm.armed) attachConfirm.disarm();
            if (retainedDiscardConfirm.armed) retainedDiscardConfirm.disarm();
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !busy && draftText.trim()) {
              e.preventDefault();
              void handleSaveComment();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              cancelDraftComment();
            }
          }}
          placeholder={`输入审查批注（${formatShortcutForOs('⌘⏎')} 保存，Esc 取消）…`}
        />
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 }}>
          <Button
            type="button"
            size="sm"
            variant={draftCancelConfirm.armed ? 'danger' : 'ghost'}
            disabled={busy}
            onClick={cancelDraftComment}
          >
            {draftCancelConfirm.armed ? '确认丢弃草稿？' : '取消'}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            loading={busy}
            loadingLabel="保存中…"
            disabled={busy || !draftText.trim()}
            onClick={() => void handleSaveComment()}
          >
            保存批注
          </Button>
        </div>
      </div>
    );
  }

  function renderRetainedDraftBar() {
    if (!hasUnsavedDraft || !draftLine) return null;
    if (activeFile && draftLine.filePath === activeFile.path) return null;
    const draftFileExists = files.some((f) => f.path === draftLine.filePath);
    const rangeStr = formatDraftRangeLabel(draftLine);
    return (
      <div ref={retainedDraftBarRef} className="cc-diff-retained-draft-bar" role="status">
        <div className="cc-diff-retained-draft-info">
          <span className="cc-diff-retained-draft-title mono">
            已保留未保存批注草稿 · {draftLine.filePath}:{rangeStr} ({draftLine.side === 'old' ? '旧' : '新'})
          </span>
          {!draftFileExists && (
            <span style={{ fontSize: 11.5, color: 'var(--amber)' }}>
              原文件已不在当前 Diff 中，仍可在此继续编辑并直接保存。
            </span>
          )}
          <textarea
            ref={retainedDraftTextareaRef}
            className="cc-input"
            aria-label="编辑保留的批注草稿"
            style={{ minHeight: 52, fontSize: 12, padding: 6, resize: 'vertical', marginTop: 4 }}
            value={draftText}
            disabled={busy}
            aria-busy={busy || undefined}
            onChange={(e) => {
              setDraftText(e.target.value);
              if (draftCancelConfirm.armed) draftCancelConfirm.disarm();
              if (backConfirm.armed) backConfirm.disarm();
              if (attachConfirm.armed) attachConfirm.disarm();
              if (retainedDiscardConfirm.armed) retainedDiscardConfirm.disarm();
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !busy && draftText.trim()) {
                e.preventDefault();
                void handleSaveComment();
              } else if (e.key === 'Escape' && retainedDiscardConfirm.armed) {
                e.preventDefault();
                e.stopPropagation();
                retainedDiscardConfirm.disarm();
              }
            }}
            placeholder={`继续编辑草稿（${formatShortcutForOs('⌘⏎')} 保存）…`}
          />
        </div>
        <div className="cc-diff-retained-draft-actions">
          <Button type="button" size="sm" disabled={busy} onClick={jumpToDraftLine}>
            定位到草稿
          </Button>
          <Button
            type="button"
            size="sm"
            variant="primary"
            loading={busy}
            loadingLabel="保存中…"
            disabled={busy || !draftText.trim()}
            onClick={() => void handleSaveComment()}
          >
            直接保存
          </Button>
          <Button
            type="button"
            size="sm"
            variant={retainedDiscardConfirm.armed ? 'danger' : 'ghost'}
            disabled={busy}
            onClick={() => retainedDiscardConfirm.trigger(clearDraftState)}
          >
            {retainedDiscardConfirm.armed ? '确认丢弃？' : '丢弃'}
          </Button>
        </div>
      </div>
    );
  }

  const initialLoading = loading && !hasLoadedOnce;
  const isInitialLoadFailed = !loading && loadFailed && !hasLoadedOnce;
  const mergeOrPrDisabledReason = isInitialLoadFailed
    ? 'Diff 加载失败，请先重试加载'
    : files.length === 0
      ? '当前没有未合并代码改动'
      : undefined;
  const pendingTargetFile = pendingFileSwitch
    ? files.find((f) => f.path === pendingFileSwitch.path) ?? null
    : null;

  return (
    <div ref={rootRef} className="cc-diff-review-root" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, minWidth: 0 }}>
      <div className="cc-diff-review-head">
        <div className="cc-diff-review-title-col">
          <div className="cc-diff-review-title-row">
            {onBack && (
              <Button type="button" size="sm" variant={backConfirm.armed ? 'danger' : 'default'} className="cc-diff-back-btn" disabled={busy} onClick={handleRequestBack}>
                {backConfirm.armed ? '草稿未保存，确认放弃并返回？' : '← 返回工作台'}
              </Button>
            )}
            <strong className="cc-diff-review-title">{task.title}</strong>
          </div>
          <div className="cc-diff-review-meta mono">
            <span>{task.branchName || 'main'} → {task.baseBranch}</span>
            {initialLoading ? (
              <span>· 正在读取变更…</span>
            ) : isInitialLoadFailed ? (
              <span style={{ color: 'var(--red)' }}>· Diff 加载失败</span>
            ) : (
              <>
                <span>· {files.length} 文件</span>
                <span style={{ color: 'var(--green)' }}>+{totals.add}</span>
                <span style={{ color: 'var(--red)' }}>-{totals.del}</span>
              </>
            )}
            {unsentCount > 0 && <span>· {unsentCount} 批注</span>}
            {hasUnsavedDraft && draftLine && (
              <button type="button" className="cc-diff-draft-pill" title="点击定位到当前未保存的行内批注草稿" onClick={jumpToDraftLine}>
                ● 未存草稿 {draftLine.filePath.split('/').pop() || draftLine.filePath}:{formatDraftRangeLabel(draftLine)}
              </button>
            )}
          </div>
        </div>

        <div className="cc-diff-review-controls">
          {noiseCount > 0 && isCompactTree && (
            <button
              type="button"
              className={`cc-mini-btn ${hideNoise ? 'active' : ''}`}
              aria-pressed={hideNoise}
              onClick={() => setHideNoise((v) => !v)}
            >
              {hideNoise ? `已滤噪 (${noiseCount})` : `滤噪 (${noiseCount})`}
            </button>
          )}
          {!isNarrowSplit && (
            <div className="cc-segment cc-diff-mode-seg" role="group" aria-label="Diff 展示模式">
              <button
                type="button"
                className={effectiveMode === 'unified' ? 'active' : ''}
                aria-pressed={effectiveMode === 'unified'}
                onClick={() => setMode('unified')}
              >
                统一
              </button>
              <button
                type="button"
                className={effectiveMode === 'split' ? 'active' : ''}
                aria-pressed={effectiveMode === 'split'}
                onClick={() => setMode('split')}
              >
                分栏
              </button>
            </div>
          )}
          <Button type="button" size="sm" aria-label="刷新 Diff" title="刷新 Diff" disabled={loading} onClick={() => void loadDiff()}>
            <RefreshIcon size={13} className={loading ? 'v3-spin-icon' : ''} />
            <span className="cc-diff-btn-label">{loading ? '刷新中…' : '刷新'}</span>
          </Button>
        </div>
      </div>

      <div ref={bannerAnchorRef}>
        {error && (
          <Banner
            tone="error"
            onDismiss={() => setError(null)}
            action={loadFailed && hasLoadedOnce ? <Button type="button" size="sm" disabled={loading} onClick={() => void loadDiff()}>重试</Button> : undefined}
          >
            {error}
          </Banner>
        )}
        {notice && <Banner tone="green" onDismiss={() => setNotice(null)}>{notice}</Banner>}
      </div>

      {initialLoading ? (
        <StatePanel variant="loading" title="正在计算 worktree Diff…" description="正在从宿主机读取分支改动与逐行差异，请稍候。" />
      ) : isInitialLoadFailed ? (
        <StatePanel
          variant="error"
          title="无法加载 worktree Diff"
          description={loadError || '宿主机离线、请求超时或 worktree 暂不可访问，请确认宿主机在线后重试。'}
          actionLabel="重试加载"
          onAction={() => void loadDiff()}
          secondaryActionLabel={onBack ? (backConfirm.armed ? '确认放弃草稿并返回？' : '返回工作台') : undefined}
          onSecondaryAction={onBack ? handleRequestBack : undefined}
        />
      ) : files.length === 0 ? (
        <div style={{ display: 'grid', gap: 12, minWidth: 0 }}>
          <StatePanel
            variant="empty"
            title="当前 worktree 无未合并变更"
            description="Agent 修改代码后将自动显示在此处（支持桌面点击与移动端长按 340ms 行内评论）。"
            actionLabel="重新检查"
            onAction={() => void loadDiff()}
          />
          {renderRetainedDraftBar()}
        </div>
      ) : (
        <div className="cc-review-grid">
          {isCompactTree ? (
            <details
              className="cc-card cc-review-tree cc-review-tree-disclosure"
              open={treeOpen}
              onToggle={(e) => setTreeOpen((e.currentTarget as HTMLDetailsElement).open)}
            >
              <summary className="cc-review-tree-summary">
                <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, flex: 1 }}>
                  {activeFile ? activeFile.path.split('/').pop() || activeFile.path : `变更文件 (${filteredFiles.length})`}
                </span>
                <span className="mono" style={{ fontSize: 11, color: 'var(--dim)', flexShrink: 0 }}>
                  {filteredFiles.length > 0
                    ? `${activeFilteredIdx >= 0 ? activeFilteredIdx + 1 : '–'}/${filteredFiles.length}`
                    : '0'}{' '}
                  · {treeOpen ? '收起' : '切换文件'}
                </span>
              </summary>
              <div style={{ display: 'grid', gap: 8, marginTop: 10 }}>
                <div className="v3-diff-filter-input-wrap">
                  <SearchIcon size={12} style={{ color: 'var(--quiet)', flexShrink: 0 }} />
                  <input
                    ref={fileSearchRef}
                    value={fileQuery}
                    onChange={(e) => setFileQuery(e.target.value)}
                    placeholder="筛选变更文件…"
                    aria-label="筛选变更文件"
                  />
                  {fileQuery && (
                    <button
                      type="button"
                      className="v4-search-clear-btn"
                      aria-label="清空文件筛选"
                      onClick={() => setFileQuery('')}
                    >
                      <CloseIcon size={10} />
                    </button>
                  )}
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 4, maxHeight: 220, overflowY: 'auto' }}>
                  {filteredFiles.length === 0 ? (
                    <div style={{ padding: '8px 6px', fontSize: 12, color: 'var(--quiet)' }}>
                      无匹配变更文件
                    </div>
                  ) : (
                    filteredFiles.map((f) => {
                      const isViewed = Boolean(viewedFiles[f.path]);
                      return (
                        <button
                          key={f.path}
                          type="button"
                          className={`cc-nav-item ${f.path === activeFile?.path ? 'active' : ''} ${isViewed ? 'is-viewed-file' : ''}`}
                          onClick={() => requestSelectFile(f.path, true)}
                          style={{ justifyContent: 'space-between', minWidth: 0 }}
                        >
                          <span className="mono" style={{ minWidth: 0, flex: 1, display: 'inline-flex', alignItems: 'center', gap: 5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12 }}>
                            {isViewed && <CheckIcon size={11} style={{ color: 'var(--green)', flexShrink: 0 }} />}
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.path}</span>
                          </span>
                          <span className="mono" style={{ fontSize: 11, flexShrink: 0 }}>
                            <span style={{ color: 'var(--green)' }}>+{f.additions}</span>{' '}
                            <span style={{ color: 'var(--red)' }}>-{f.deletions}</span>
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            </details>
          ) : (
          <Card
            title={`变更文件 (${filteredFiles.length}/${files.length})`}
            action={<span className="mono" style={{ fontSize: 11, color: 'var(--dim)' }}>已阅 {viewedCount}/{files.length}</span>}
            className="cc-review-tree"
          >
            <div style={{ display: 'grid', gap: 8, marginBottom: 8 }}>
              <div className="v3-diff-filter-input-wrap">
                <SearchIcon size={12} style={{ color: 'var(--quiet)', flexShrink: 0 }} />
                <input
                  ref={fileSearchRef}
                  value={fileQuery}
                  onChange={(e) => setFileQuery(e.target.value)}
                  placeholder={`筛选变更文件 (${formatShortcutForOs('⌘F')})…`}
                  aria-label="筛选变更文件"
                />
                {fileQuery && (
                  <button
                    type="button"
                    className="v4-search-clear-btn"
                    aria-label="清空文件筛选"
                    onClick={() => setFileQuery('')}
                  >
                    <CloseIcon size={10} />
                  </button>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                {noiseCount > 0 ? (
                  <button
                    type="button"
                    className={`cc-mini-btn ${hideNoise ? 'active' : ''}`}
                    onClick={() => setHideNoise((v) => !v)}
                  >
                    {hideNoise ? `已隐藏测试/锁 (${noiseCount})` : `隐藏测试/锁 (${noiseCount})`}
                  </button>
                ) : (
                  <span />
                )}
                {filteredFiles.length > 1 && (
                  <div style={{ display: 'flex', gap: 4 }}>
                    <button
                      type="button"
                      className="cc-mini-btn"
                      title={`上一文件 (${formatShortcutForOs('⌥↑')})`}
                      onClick={() => requestStepFile(-1)}
                    >
                      ↑ 上一
                    </button>
                    <button
                      type="button"
                      className="cc-mini-btn"
                      title={`下一文件 (${formatShortcutForOs('⌥↓')})`}
                      onClick={() => requestStepFile(1)}
                    >
                      ↓ 下一
                    </button>
                  </div>
                )}
              </div>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 4, minWidth: 0 }}>
              {filteredFiles.length === 0 ? (
                <div style={{ padding: '10px 6px', fontSize: 12, color: 'var(--quiet)' }}>
                  无匹配变更文件
                </div>
              ) : (
                filteredFiles.map((f) => {
                  const isViewed = Boolean(viewedFiles[f.path]);
                  const baseName = f.path.split('/').pop() || f.path;
                  const dirPrefix = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
                  return (
                    <button
                      key={f.path}
                      type="button"
                      title={f.path}
                      className={`cc-nav-item ${f.path === activeFile?.path ? 'active' : ''} ${isViewed ? 'is-viewed-file' : ''}`}
                      onClick={() => requestSelectFile(f.path)}
                      style={{ justifyContent: 'space-between', alignItems: 'flex-start', minWidth: 0 }}
                    >
                      <span
                        className="mono"
                        style={{
                          minWidth: 0,
                          flex: 1,
                          display: 'grid',
                          gap: 1,
                          textAlign: 'left',
                        }}
                      >
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
                          {isViewed && <CheckIcon size={11} style={{ color: 'var(--green)', flexShrink: 0 }} />}
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12, fontWeight: 550 }}>
                            {baseName}
                          </span>
                        </span>
                        {dirPrefix && (
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 10.5, color: 'var(--quiet)' }}>
                            {dirPrefix}
                          </span>
                        )}
                      </span>
                      <span className="mono" style={{ fontSize: 11, flexShrink: 0 }}>
                        <span style={{ color: 'var(--green)' }}>+{f.additions}</span>{' '}
                        <span style={{ color: 'var(--red)' }}>-{f.deletions}</span>
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </Card>
          )}

          <Card
            title={activeFile ? (isNarrowSplit ? activeFile.path.split('/').pop() || activeFile.path : activeFile.path) : ''}
            subtitle={isFinePointerDevice() ? '点击代码行或 + 添加批注（Shift+点击框选多行）' : '长按代码行 340ms 或点 + 添加批注'}
            action={
              activeFile ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <button
                    type="button"
                    className={`v3-diff-viewed-btn ${viewedFiles[activeFile.path] ? 'active' : ''}`}
                    aria-pressed={Boolean(viewedFiles[activeFile.path])}
                    onClick={() => {
                      const nextVal = !viewedFiles[activeFile.path];
                      setViewedFiles((prev) => ({ ...prev, [activeFile.path]: nextVal }));
                      if (nextVal && filteredFiles.length > 1) {
                        const currentFilteredIdx = filteredFiles.findIndex(
                          (f) => f.path === activeFile.path,
                        );
                        const nextUnviewed = filteredFiles.find(
                          (f, i) => i !== currentFilteredIdx && !viewedFiles[f.path],
                        );
                        if (nextUnviewed) requestSelectFile(nextUnviewed.path);
                      }
                    }}
                  >
                    <CheckIcon size={11} />
                    <span>{viewedFiles[activeFile.path] ? '已阅' : '标为已阅'}</span>
                  </button>
                  <Badge>{activeFile.status}</Badge>
                </div>
              ) : null
            }
          >
            {renderRetainedDraftBar()}

            {!activeFile && (
              <StatePanel
                variant={filteredFiles.length === 0 ? 'filtered-empty' : 'empty'}
                compact
                title={
                  draftFileMissing
                    ? '原文件已不在当前 Diff 中'
                    : filteredFiles.length === 0
                      ? '当前筛选条件下无匹配变更文件'
                      : '请选择变更文件'
                }
                description={
                  draftFileMissing
                    ? '可在上方草稿保留条中继续编辑、直接保存或丢弃草稿；也可从左侧选择其他变更文件。'
                    : '可清空文件名搜索词或取消隐藏测试/锁文件以恢复查看。'
                }
                actionLabel={
                  draftFileMissing && filteredFiles.length > 0
                    ? `查看 ${filteredFiles[0]!.path}`
                    : '重置筛选'
                }
                onAction={
                  draftFileMissing && filteredFiles.length > 0
                    ? () => requestSelectFile(filteredFiles[0]!.path)
                    : () => {
                        setFileQuery('');
                        setHideNoise(false);
                      }
                }
              />
            )}

            {activeFile && (() => {
              const rawLines = Array.isArray(activeFile.lines) ? activeFile.lines : [];
              const { lines: displayLines, clippedLine, hiddenLineCount } = getDiffPreview(rawLines, MAX_DIFF_LINES_INITIAL, {
                expanded: expandedLargeFiles[activeFile.path],
                split: effectiveMode === 'split',
              });
              const draftAnchorEnd = draftLine ? (draftLine.endLine ?? draftLine.lineNumber) : 0;
              const isDraftOnActiveFile = Boolean(draftLine && draftLine.filePath === activeFile.path);
              const isDraftVisibleInline =
                isDraftOnActiveFile &&
                draftLine !== null &&
                displayLines.some((line) =>
                  effectiveMode === 'split'
                    ? draftLine.side === 'old'
                      ? line.oldLine === draftAnchorEnd
                      : line.newLine === draftAnchorEnd
                    : (line.newLine > 0 ? 'new' : 'old') === draftLine.side &&
                      (line.newLine || line.oldLine) === draftAnchorEnd,
                );
              if (rawLines.length === 0) {
                return (
                  <>
                    {isDraftOnActiveFile && renderInlineDraftCard()}
                    <div style={{ padding: '18px 12px', fontSize: 12.5, color: 'var(--dim)' }}>
                      该文件暂无逐行文本 Diff（可能为二进制文件、空文件、权限变更或纯重命名）。
                    </div>
                  </>
                );
              }
              return (
              <>
              {isDraftOnActiveFile && !isDraftVisibleInline && renderInlineDraftCard()}
              {(hiddenLineCount > 0 || clippedLine) && (
                <div style={{ padding: '10px 12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 12, color: 'var(--dim)' }}>
                    当前预览 {displayLines.length}/{rawLines.length} 行{clippedLine ? '，末行正文已截断' : ''}
                  </span>
                  <button
                    type="button"
                    className="cc-mini-btn"
                    onClick={() => setExpandedLargeFiles((prev) => ({ ...prev, [activeFile.path]: true }))}
                  >
                    展开完整 Diff
                  </button>
                </div>
              )}
              <div
                className={`cc-diff-table ${effectiveMode === 'split' ? 'is-split' : ''}`}
                style={
                  effectiveMode === 'split'
                    ? {
                        display: 'grid',
                        gridTemplateColumns: 'minmax(0, 1fr)',
                        background: 'var(--surface)',
                        overflowX: 'auto',
                      }
                    : undefined
                }
              >
                {effectiveMode === 'split' ? (
                  buildSplitDiffRows(displayLines).map((pair, i) => {
                    const leftLine = pair.left;
                    const rightLine = pair.right;
                    const anchorEnd = draftLine?.endLine ?? draftLine?.lineNumber;
                    const leftComments =
                      leftLine && leftLine.oldLine > 0
                        ? commentsByAnchorKey.get(`${activeFile.path}::old::${leftLine.oldLine}`) ?? []
                        : [];
                    const rightComments =
                      rightLine && rightLine.newLine > 0
                        ? commentsByAnchorKey.get(`${activeFile.path}::new::${rightLine.newLine}`) ?? []
                        : [];
                    const leftInSelectedRange = Boolean(
                      leftLine &&
                        leftLine.oldLine > 0 &&
                        draftLine &&
                        draftLine.filePath === activeFile.path &&
                        draftLine.side === 'old' &&
                        leftLine.oldLine >= draftLine.lineNumber &&
                        leftLine.oldLine <= (anchorEnd ?? draftLine.lineNumber),
                    );
                    const rightInSelectedRange = Boolean(
                      rightLine &&
                        rightLine.newLine > 0 &&
                        draftLine &&
                        draftLine.filePath === activeFile.path &&
                        draftLine.side === 'new' &&
                        rightLine.newLine >= draftLine.lineNumber &&
                        rightLine.newLine <= (anchorEnd ?? draftLine.lineNumber),
                    );
                    const isLeftDraft = Boolean(
                      leftLine &&
                        draftLine &&
                        draftLine.filePath === activeFile.path &&
                        draftLine.side === 'old' &&
                        anchorEnd === leftLine.oldLine,
                    );
                    const isRightDraft = Boolean(
                      rightLine &&
                        draftLine &&
                        draftLine.filePath === activeFile.path &&
                        draftLine.side === 'new' &&
                        anchorEnd === rightLine.newLine,
                    );
                    return (
                      <div key={`sp-${i}`} className="cc-diff-split-pair">
                        <div className="cc-diff-split-cell">
                          {leftLine ? (
                            <div
                              className={`cc-diff-row ${leftLine.kind} ${leftInSelectedRange ? 'v3-diff-row-selected' : ''}`}
                              style={leftLine === clippedLine ? clippedDiffRowStyle : undefined}
                              onClick={(e) => handleRowClickComment(e, activeFile.path, leftLine.oldLine, 'old')}
                              onTouchStart={(e) => leftLine.oldLine > 0 && startLongPress(e, activeFile.path, leftLine.oldLine, 'old')}
                              onTouchMove={handleLongPressMove}
                              onTouchEnd={cancelLongPress}
                              onTouchCancel={cancelLongPress}
                              onContextMenu={(e) => {
                                if (!isFinePointerDevice()) e.preventDefault();
                              }}
                            >
                              <span className="cc-diff-ln">{leftLine.oldLine || ''}</span>
                              <span className="cc-diff-sig">{leftLine.kind === 'del' ? '−' : ' '}</span>
                              <span className="cc-diff-code" style={leftLine === clippedLine ? clippedDiffCodeStyle : undefined}>{leftLine.text}</span>
                              {leftLine.oldLine > 0 && (
                                <button
                                  type="button"
                                  className="cc-diff-cmt-btn"
                                  title="添加行内评论"
                                  aria-label={`在旧第 ${leftLine.oldLine} 行添加评论`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    selectCommentLine(activeFile.path, leftLine.oldLine, 'old', e.shiftKey);
                                  }}
                                >
                                  +
                                </button>
                              )}
                            </div>
                          ) : (
                            <div className="cc-diff-row cc-diff-row-filler" />
                          )}
                          {isLeftDraft && renderInlineDraftCard()}
                          {leftComments.map((cm) => (
                            <div key={cm.id} className="cc-comment-card">
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                <strong style={{ color: 'var(--ink)' }}>
                                  你 · 旧行 {cm.endLine && cm.endLine > cm.lineNumber ? `${cm.lineNumber}–${cm.endLine}` : cm.lineNumber}
                                </strong>
                                <Badge tone={cm.resolvedAt ? 'default' : cm.sentToAgent ? 'green' : 'blue'}>
                                  {cm.resolvedAt ? '已解决' : cm.sentToAgent ? '已发回' : '待发回'}
                                </Badge>
                              </div>
                              <p style={{ margin: '4px 0 0', color: 'var(--text)' }}>{cm.body}</p>
                            </div>
                          ))}
                        </div>
                        <div className="cc-diff-split-cell">
                          {rightLine ? (
                            <div
                              className={`cc-diff-row ${rightLine.kind} ${rightInSelectedRange ? 'v3-diff-row-selected' : ''}`}
                              style={rightLine === clippedLine ? clippedDiffRowStyle : undefined}
                              onClick={(e) => handleRowClickComment(e, activeFile.path, rightLine.newLine, 'new')}
                              onTouchStart={(e) => rightLine.newLine > 0 && startLongPress(e, activeFile.path, rightLine.newLine, 'new')}
                              onTouchMove={handleLongPressMove}
                              onTouchEnd={cancelLongPress}
                              onTouchCancel={cancelLongPress}
                              onContextMenu={(e) => {
                                if (!isFinePointerDevice()) e.preventDefault();
                              }}
                            >
                              <span className="cc-diff-ln">{rightLine.newLine || ''}</span>
                              <span className="cc-diff-sig">{rightLine.kind === 'add' ? '+' : ' '}</span>
                              <span className="cc-diff-code" style={rightLine === clippedLine ? clippedDiffCodeStyle : undefined}>{rightLine.text}</span>
                              {rightLine.newLine > 0 && (
                                <button
                                  type="button"
                                  className="cc-diff-cmt-btn"
                                  title="添加行内评论"
                                  aria-label={`在第 ${rightLine.newLine} 行添加评论`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    selectCommentLine(activeFile.path, rightLine.newLine, 'new', e.shiftKey);
                                  }}
                                >
                                  +
                                </button>
                              )}
                            </div>
                          ) : (
                            <div className="cc-diff-row cc-diff-row-filler" />
                          )}
                          {isRightDraft && renderInlineDraftCard()}
                          {rightComments.map((cm) => (
                            <div key={cm.id} className="cc-comment-card">
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                <strong style={{ color: 'var(--ink)' }}>
                                  你 · 行 {cm.endLine && cm.endLine > cm.lineNumber ? `${cm.lineNumber}–${cm.endLine}` : cm.lineNumber}
                                </strong>
                                <Badge tone={cm.resolvedAt ? 'default' : cm.sentToAgent ? 'green' : 'blue'}>
                                  {cm.resolvedAt ? '已解决' : cm.sentToAgent ? '已发回' : '待发回'}
                                </Badge>
                              </div>
                              <p style={{ margin: '4px 0 0', color: 'var(--text)' }}>{cm.body}</p>
                            </div>
                          ))}
                        </div>
                      </div>
                    );
                  })
                ) : (
                  displayLines.map((line, i) => {
                    const lineNum = line.newLine || line.oldLine;
                    const side: 'old' | 'new' = line.newLine > 0 ? 'new' : 'old';
                    const lineComments =
                      lineNum > 0
                        ? commentsByAnchorKey.get(`${activeFile.path}::${side}::${lineNum}`) ?? []
                        : [];
                    const anchorEnd = draftLine?.endLine ?? draftLine?.lineNumber;
                    const inSelectedRange = Boolean(
                      draftLine &&
                        draftLine.filePath === activeFile.path &&
                        draftLine.side === side &&
                        lineNum >= draftLine.lineNumber &&
                        lineNum <= (anchorEnd ?? draftLine.lineNumber),
                    );
                    const isDraftHere = Boolean(
                      draftLine &&
                        draftLine.filePath === activeFile.path &&
                        draftLine.side === side &&
                        anchorEnd === lineNum,
                    );
                    return (
                      <Fragment key={i}>
                        <div
                          className={`cc-diff-row ${line.kind} ${inSelectedRange ? 'v3-diff-row-selected' : ''}`}
                          style={line === clippedLine ? clippedDiffRowStyle : undefined}
                          onClick={(e) => handleRowClickComment(e, activeFile.path, lineNum, side)}
                          onTouchStart={(e) => lineNum > 0 && startLongPress(e, activeFile.path, lineNum, side)}
                          onTouchMove={handleLongPressMove}
                          onTouchEnd={cancelLongPress}
                          onTouchCancel={cancelLongPress}
                          onContextMenu={(e) => {
                            if (!isFinePointerDevice()) e.preventDefault();
                          }}
                        >
                          {isNarrowSplit ? (
                            <span className="cc-diff-ln">{line.newLine || line.oldLine || ''}</span>
                          ) : (
                            <>
                              <span className="cc-diff-ln">{line.oldLine || ''}</span>
                              <span className="cc-diff-ln">{line.newLine || ''}</span>
                            </>
                          )}
                          <span className="cc-diff-sig">
                            {line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '}
                          </span>
                          <span className="cc-diff-code" style={line === clippedLine ? clippedDiffCodeStyle : undefined}>{line.text}</span>
                          {lineNum > 0 && (
                            <button
                              type="button"
                              className="cc-diff-cmt-btn"
                              title="添加行内批注"
                              aria-label={`在第 ${lineNum} 行添加批注`}
                              onClick={(e) => {
                                e.stopPropagation();
                                selectCommentLine(activeFile.path, lineNum, side, e.shiftKey);
                              }}
                            >
                              +
                            </button>
                          )}
                        </div>
                        {isDraftHere && renderInlineDraftCard()}
                        {lineComments.map((cm) => (
                          <div key={cm.id} className="cc-comment-card">
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                              <strong style={{ color: 'var(--ink)' }}>
                                你 · {cm.side === 'old' ? '旧行' : '行'}{' '}
                                {cm.endLine && cm.endLine > cm.lineNumber ? `${cm.lineNumber}–${cm.endLine}` : cm.lineNumber}
                              </strong>
                              <Badge tone={cm.resolvedAt ? 'default' : cm.sentToAgent ? 'green' : 'blue'}>
                                {cm.resolvedAt ? '已解决' : cm.sentToAgent ? '已发回' : '待发回'}
                              </Badge>
                            </div>
                            <p style={{ margin: '4px 0 0', color: 'var(--text)' }}>{cm.body}</p>
                          </div>
                        ))}
                      </Fragment>
                    );
                  })
                )}
              </div>
              </>
              );
            })()}

            {(activeFileOrphanedComments.length > 0 || otherFilesOrphanedComments.length > 0) && (
              <details style={{ marginTop: 10 }}>
                <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--amber)' }}>
                  查看已变动或未在当前 Diff 块中的历史批注 ({activeFileOrphanedComments.length + otherFilesOrphanedComments.length})
                </summary>
                <div style={{ display: 'grid', gap: 6, marginTop: 8 }}>
                  {[...activeFileOrphanedComments, ...otherFilesOrphanedComments].map((cm) => (
                    <div key={cm.id} className="cc-comment-card">
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <strong className="mono" style={{ fontSize: 11.5, color: 'var(--ink)' }}>
                          {cm.filePath}:{cm.endLine && cm.endLine > cm.lineNumber ? `${cm.lineNumber}–${cm.endLine}` : cm.lineNumber}
                        </strong>
                        <Badge tone={cm.resolvedAt ? 'default' : cm.sentToAgent ? 'green' : 'blue'}>
                          {cm.resolvedAt ? '已解决' : cm.sentToAgent ? '已发回' : '待发回'}
                        </Badge>
                      </div>
                      <p style={{ margin: '4px 0 0', color: 'var(--text)' }}>{cm.body}</p>
                    </div>
                  ))}
                </div>
              </details>
            )}
          </Card>
        </div>
      )}

      <div className="cc-card cc-diff-footer-bar">
        <div className="cc-diff-footer-secondary">
          <Button
            type="button"
            variant="danger"
            size="sm"
            disabled={busy || loading}
            onClick={() => setDiscardModalOpen(true)}
          >
            丢弃 worktree
          </Button>
          <span className="cc-diff-footer-count">
            待发批注：{unsentCount} 条
          </span>
        </div>
        <div className="cc-diff-footer-primary">
          {unsentCount > 0 && (
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={handleSendComments}
            >
              发回批注 ({unsentCount})
            </Button>
          )}
          {onAttachToComposer && unsentCount > 0 && (
            <Button
              type="button"
              size="sm"
              variant={attachConfirm.armed ? 'danger' : 'ghost'}
              disabled={busy}
              title="关闭全屏 Diff 并将待发批注作为 Chip 挂入底部输入框，方便补充指示后再发"
              onClick={handleRequestAttachToComposer}
            >
              {attachConfirm.armed ? '草稿未存，确认仅挂入已存批注？' : `挂入输入框 (${unsentCount})`}
            </Button>
          )}
          <Button
            type="button"
            variant={mergeConfirm.armed ? 'danger' : 'default'}
            size="sm"
            disabled={busy || initialLoading || isInitialLoadFailed || files.length === 0}
            title={mergeOrPrDisabledReason}
            onClick={() => mergeConfirm.trigger(() => handleFinish('merge'))}
          >
            {mergeConfirm.armed ? `确认合并？` : `合并到 ${task.baseBranch}`}
          </Button>
          {task.prUrl ? (
            <a
              href={task.prUrl}
              target="_blank"
              rel="noreferrer"
              className="cc-btn cc-btn-primary cc-btn-sm"
              style={{ textDecoration: 'none' }}
            >
              PR #{task.prNumber || ''} ↗
            </a>
          ) : (
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={busy || initialLoading || isInitialLoadFailed || files.length === 0}
              title={mergeOrPrDisabledReason}
              onClick={() => void handleOpenPrDraft()}
            >
              推送并建 PR
            </Button>
          )}
        </div>
      </div>

      <ConfirmModal
        open={discardModalOpen}
        title="确认丢弃并清理 worktree"
        description={`将彻底删除任务「${task.title}」的 worktree 及所有未合并的代码改动（分支 ${task.branchName || 'worktree'}）。`}
        warning="此操作不可撤销，所有未提交和未合并的改动将永久丢失。"
        confirmLabel="确认丢弃"
        danger
        busy={busy}
        onCancel={() => setDiscardModalOpen(false)}
        onConfirm={async () => {
          setDiscardModalOpen(false);
          await handleFinish('discard');
        }}
      />

      {pendingFileSwitch !== null &&
        draftLine &&
        (() => {
          const modalNode = (
            <div
              ref={draftGuardBackdropRef}
              role="dialog"
              aria-modal="true"
              aria-label="未保存的行内批注草稿"
              className="v3-modal-backdrop v3-confirm-modal-backdrop"
              onClick={(e) => {
                if (e.target === e.currentTarget && !busy) cancelPendingFileSwitch();
              }}
            >
              <div
                ref={draftGuardCardRef}
                tabIndex={-1}
                className="v3-modal-card v3-confirm-modal-card v3-diff-draft-guard-card"
              >
                <div className="v3-modal-head">
                  <strong style={{ fontSize: 14, color: 'var(--ink)' }}>未保存的行内批注草稿</strong>
                  <button
                    type="button"
                    className="v3-modal-close-btn"
                    aria-label="关闭草稿提示框"
                    title="继续编辑 (Esc)"
                    disabled={busy}
                    onClick={cancelPendingFileSwitch}
                  >
                    <CloseIcon size={15} />
                  </button>
                </div>
                <div className="v3-confirm-modal-body">
                  <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.55, color: 'var(--ink)' }}>
                    当前在 <code className="mono">{draftLine.filePath}:{formatDraftRangeLabel(draftLine)}</code> 输入的行内批注尚未保存
                    {pendingTargetFile ? <>，即将切换至 <code className="mono">{pendingTargetFile.path}</code></> : null}
                    。请选择保存批注、保留草稿跨文件查看或丢弃草稿：
                  </p>
                  <div className="cc-diff-draft-preview mono">{draftText.trim()}</div>
                </div>
                <div className="v3-confirm-modal-foot cc-diff-draft-guard-foot">
                  <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={cancelPendingFileSwitch}>
                    继续编辑
                  </Button>
                  <div className="cc-diff-draft-guard-foot-right">
                    <Button type="button" size="sm" variant="danger" disabled={busy} onClick={() => commitPendingSwitch(true)}>
                      丢弃草稿并切换
                    </Button>
                    <Button type="button" size="sm" disabled={busy} onClick={() => commitPendingSwitch(false)}>
                      保留草稿并切换
                    </Button>
                    <Button type="button" size="sm" variant="primary" loading={busy} loadingLabel="保存中…" disabled={busy} onClick={() => void saveDraftAndSwitchFile()}>
                      保存批注并切换
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          );
          return typeof document !== 'undefined' ? createPortal(modalNode, document.body) : modalNode;
        })()}

      {prDraftOpen && (
        <div
          ref={prBackdropRef}
          role="dialog"
          aria-modal="true"
          aria-label="创建 GitHub Pull Request"
          className="v3-modal-backdrop v3-pr-modal-backdrop"
          style={{ zIndex: 130 }}
          onClick={(e) => {
            if (e.target === e.currentTarget && !busy) requestClosePrModal();
          }}
        >
          <div ref={prCardRef} className="v3-modal-card v3-pr-modal-card" tabIndex={-1}>
            <div className="v3-modal-head">
              <div style={{ minWidth: 0 }}>
                <h3 className="cc-card-title" style={{ margin: 0 }}>推送分支并创建 Pull Request</h3>
                <p className="cc-card-subtitle mono" style={{ margin: '2px 0 0' }}>
                  {task.branchName || 'HEAD'} → {task.baseBranch}
                </p>
              </div>
              <button
                type="button"
                className="v3-modal-close-btn"
                title="关闭 (Esc)"
                aria-label="关闭"
                disabled={busy}
                onClick={requestClosePrModal}
              >
                <CloseIcon size={15} />
              </button>
            </div>
            <form
              noValidate
              className="v3-pr-modal-form"
              onSubmit={(e) => {
                e.preventDefault();
                void handleCreatePr();
              }}
            >
              <div className="v3-pr-modal-body">
                {prError && (
                  <Banner tone="error" onDismiss={() => setPrError(null)}>
                    {prError}
                  </Banner>
                )}
                <label className="cc-field">
                  <span className="cc-label">PR 标题</span>
                  <input
                    className="cc-input"
                    value={prTitle}
                    disabled={busy}
                    onKeyDown={(e) => {
                      if ((e.nativeEvent.isComposing || e.keyCode === 229) && e.key === 'Enter') {
                        e.preventDefault();
                      }
                    }}
                    onChange={(e) => {
                      setPrTitle(e.target.value);
                      if (prCloseConfirm.armed) prCloseConfirm.disarm();
                    }}
                  />
                  {!prTitle.trim() && <FieldHint tone="error">请填写 PR 标题后再创建</FieldHint>}
                </label>
                <label className="cc-field">
                  <span className="cc-label">PR 描述（已依据任务目标与实际 Diff 自动草拟，可编辑）</span>
                  <textarea
                    className="cc-input mono"
                    disabled={busy}
                    style={{ minHeight: 160, padding: 10, resize: 'vertical' }}
                    value={prBody}
                    onChange={(e) => {
                      setPrBody(e.target.value);
                      if (prCloseConfirm.armed) prCloseConfirm.disarm();
                    }}
                  />
                </label>
              </div>
              <div className="v3-pr-modal-foot">
                <Button
                  type="button"
                  size="sm"
                  variant={prCloseConfirm.armed ? 'danger' : 'ghost'}
                  disabled={busy}
                  onClick={requestClosePrModal}
                >
                  {prCloseConfirm.armed ? '确认放弃修改？' : '取消'}
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  loading={busy}
                  loadingLabel="正在推送并创建…"
                  disabled={busy || !prTitle.trim()}
                >
                  确认创建 PR
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
