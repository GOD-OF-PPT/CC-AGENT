import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  CloseIcon,
  CommandIcon,
  FileCodeIcon,
  PlusIcon,
  SearchIcon,
} from '../../components/ui/icons';
import { projectsApi, tasksApi, type FileSearchMatch } from '../../lib/api';
import {
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  isFinePointerDevice,
  useBackDismiss,
} from '../../lib/mobileTouch';
import { formatShortcutForOs } from '../../lib/shortcuts';
import { formatUiError } from '../../lib/uiError';
import { isTopmostModalContainer } from '../../lib/useModalFocus';
import {
  getNextThemePreset,
  getThemePresetDefinition,
  type ThemePreset,
} from '../../lib/theme';
import {
  formatShortTime,
  rankThreadsForJumpPalette,
  type UnifiedSessionItem,
  type WorkbenchSelection,
} from '../workbench/sessionGrouping';

export type JumpPaletteMode = 'all' | 'files' | 'commands';

export interface JumpPaletteModalProps {
  open: boolean;
  initialMode?: JumpPaletteMode;
  unifiedSessions: UnifiedSessionItem[];
  activeTaskId?: string | null;
  activeProjectId?: string | null;
  onClose: () => void;
  onSelectSession: (next: WorkbenchSelection) => void;
  onOpenWorkspaceFile?: (filePath: string, line?: number) => void;
  onStartSessionWithPrompt?: (initialPrompt: string) => void;
  onOpenNewTask: () => void;
  onOpenFeedbackModal?: () => void;
  onOpenResidentFeedback?: () => void;
  onOpenAddProject?: () => void;
  onNewThreadInContext?: () => void;
  onOpenSettings: () => void;
  onOpenSecondaryView: (view: 'board' | 'automations' | 'workflows' | 'subscriptions' | 'usage') => void;
  onToggleSidebar?: () => void;
  onToggleInspector?: () => void;
  onOpenDiffInspector?: () => void;
  onOpenTerminal?: () => void;
  onOpenShortcutsHelp?: () => void;
  onSetTimelineMode?: (mode: 'showAll' | 'zen') => void;
  onRefreshModelsAndQuotas?: () => void;
  onToggleTheme: () => void;
  themePreset?: ThemePreset;
  onToggleThemePreset?: () => void;
  onSelectThemePreset?: (preset: ThemePreset) => void;
}

export function parsePaletteFileQuery(raw: string): { pathQuery: string; line?: number } {
  const trimmed = raw.trim();
  if (!trimmed) return { pathQuery: '' };
  const m = trimmed.match(/^(.+?):(\d+)$/);
  if (m) {
    const lineNum = Number(m[2]);
    if (Number.isFinite(lineNum) && lineNum > 0) {
      return { pathQuery: m[1]!.trim(), line: lineNum };
    }
  }
  return { pathQuery: trimmed };
}

/**
 * Resolve T3 Code / VS Code style query prefix overrides (`>` for commands, `@` for files).
 */
export function parsePaletteQueryMode(
  rawQuery: string,
  baseMode: JumpPaletteMode,
): { effectiveMode: JumpPaletteMode; cleanQuery: string } {
  const trimmedStart = rawQuery.trimStart();
  if (trimmedStart.startsWith('>')) {
    return {
      effectiveMode: 'commands',
      cleanQuery: trimmedStart.slice(1).trimStart(),
    };
  }
  if (trimmedStart.startsWith('@')) {
    return {
      effectiveMode: 'files',
      cleanQuery: trimmedStart.slice(1).trimStart(),
    };
  }
  return {
    effectiveMode: baseMode,
    cleanQuery: rawQuery,
  };
}

type JumpEntry =
  | { kind: 'thread'; key: string; item: UnifiedSessionItem }
  | { kind: 'file'; key: string; path: string; line?: number }
  | { kind: 'action'; key: string; label: string; hint: string; transfersFocus?: boolean; run: () => void }
  | { kind: 'create'; key: string; prompt: string; run: () => void };

const MODE_ORDER: JumpPaletteMode[] = ['all', 'files', 'commands'];

export function JumpPaletteModal({
  open,
  initialMode = 'all',
  unifiedSessions,
  activeTaskId = null,
  activeProjectId = null,
  onClose,
  onSelectSession,
  onOpenWorkspaceFile,
  onStartSessionWithPrompt,
  onOpenNewTask,
  onOpenFeedbackModal,
  onOpenResidentFeedback,
  onOpenAddProject,
  onNewThreadInContext,
  onOpenSettings,
  onOpenSecondaryView,
  onToggleSidebar,
  onToggleInspector,
  onOpenDiffInspector,
  onOpenTerminal,
  onOpenShortcutsHelp,
  onSetTimelineMode,
  onRefreshModelsAndQuotas,
  onToggleTheme,
  themePreset = 'song_zen',
  onToggleThemePreset,
  onSelectThemePreset,
}: JumpPaletteModalProps) {
  const [mode, setMode] = useState<JumpPaletteMode>(initialMode);
  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);
  // Freeze thread ordering when the palette opens so rows never shift under the cursor
  const [frozenThreads, setFrozenThreads] = useState<UnifiedSessionItem[]>([]);
  const [fileHits, setFileHits] = useState<FileSearchMatch[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [fileSearchError, setFileSearchError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const prevFocusedRef = useRef<HTMLElement | null>(null);
  const focusTimerRef = useRef<number | null>(null);
  const skipRestoreFocusRef = useRef(false);
  const unifiedSessionsRef = useRef(unifiedSessions);
  unifiedSessionsRef.current = unifiedSessions;

  useBackDismiss(open, onClose, 'jump-palette');

  useEffect(() => {
    if (!open) return;
    setMode(initialMode);
  }, [open, initialMode]);

  useEffect(() => {
    if (!open) return;
    skipRestoreFocusRef.current = false;
    prevFocusedRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setFrozenThreads(rankThreadsForJumpPalette(unifiedSessionsRef.current));
    setQuery('');
    setFileHits([]);
    setFileSearchError(null);
    setSelectedIdx(0);
    // Avoid surprising Android soft-keyboard popups / detached iOS focus on touch devices
    if (isFinePointerDevice()) {
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current);
      }
      focusTimerRef.current = window.setTimeout(() => {
        focusTimerRef.current = null;
        inputRef.current?.focus();
      }, 10);
    }
    return () => {
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current);
        focusTimerRef.current = null;
      }
      const opener = prevFocusedRef.current;
      const skipRestore = skipRestoreFocusRef.current;
      skipRestoreFocusRef.current = false;
      if (!skipRestore && opener && opener.isConnected) {
        const remainingDialogs = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]'));
        const blockedByOtherDialog =
          remainingDialogs.length > 0 &&
          !remainingDialogs.some((d) => d.contains(opener) && isTopmostModalContainer(d));
        if (!blockedByOtherDialog) {
          opener.focus();
        }
      }
    };
  }, [open]);

  const { effectiveMode, cleanQuery } = useMemo(
    () => parsePaletteQueryMode(query, mode),
    [query, mode],
  );
  const parsedFileQuery = useMemo(() => parsePaletteFileQuery(cleanQuery), [cleanQuery]);

  // Debounced workspace file search for `files` (⌘P / @ prefix) mode or path-like queries in `all` mode
  useEffect(() => {
    if (!open || !onOpenWorkspaceFile) return;
    const canSearchRepo = Boolean(activeTaskId || activeProjectId);
    if (!canSearchRepo) {
      setFileHits([]);
      return;
    }
    const pq = parsedFileQuery.pathQuery;
    const shouldSearch =
      effectiveMode === 'files' ||
      (effectiveMode === 'all' &&
        (pq.length >= 2 || pq.includes('/') || pq.includes('.') || parsedFileQuery.line !== undefined));

    if (!shouldSearch) {
      setFileHits([]);
      setFilesLoading(false);
      return;
    }

    let cancelled = false;
    setFilesLoading(true);
    setFileSearchError(null);
    const timer = window.setTimeout(async () => {
      try {
        const res = activeTaskId
          ? await tasksApi.searchFiles(activeTaskId, pq, effectiveMode === 'files' ? 24 : 8)
          : await projectsApi.searchFiles(activeProjectId!, pq, effectiveMode === 'files' ? 24 : 8);
        if (!cancelled) {
          setFileHits(Array.isArray(res.items) ? res.items.filter((m) => !m.isDir) : []);
          setFileSearchError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setFileHits([]);
          setFileSearchError(formatUiError(err, '搜索工作区文件失败'));
        }
      } finally {
        if (!cancelled) setFilesLoading(false);
      }
    }, 160);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    open,
    effectiveMode,
    parsedFileQuery.pathQuery,
    parsedFileQuery.line,
    activeTaskId,
    activeProjectId,
    onOpenWorkspaceFile,
  ]);

  const entries = useMemo<JumpEntry[]>(() => {
    const qRaw = cleanQuery.trim();
    const q = qRaw.toLowerCase();

    const matchedThreads: JumpEntry[] =
      effectiveMode === 'all'
        ? frozenThreads
            .filter((t) => {
              if (!q) return true;
              return `${t.title} ${t.projectLabel} ${t.subtitle} ${t.harness}`.toLowerCase().includes(q);
            })
            .slice(0, q ? 12 : 7)
            .map((item) => ({ kind: 'thread', key: item.key, item }))
        : [];

    const matchedFiles: JumpEntry[] =
      effectiveMode === 'files' || effectiveMode === 'all'
        ? fileHits.slice(0, effectiveMode === 'files' ? 24 : 6).map((hit) => ({
            kind: 'file',
            key: `file:${hit.path}`,
            path: hit.path,
            line: parsedFileQuery.line,
          }))
        : [];

    const allActions: JumpEntry[] = [
      ...(onNewThreadInContext
        ? [{ kind: 'action' as const, key: 'act:new-ctx', label: '+ 新建会话（独立弹窗）', hint: '⌘⇧O', transfersFocus: true, run: onNewThreadInContext }]
        : [{ kind: 'action' as const, key: 'act:new', label: '+ 新建会话（独立弹窗）', hint: '新建会话', transfersFocus: true, run: onOpenNewTask }]),
      ...(onOpenAddProject
        ? [{ kind: 'action' as const, key: 'act:new-project', label: '+ 新建项目（浏览目录 / 扫描 / GitHub 克隆）', hint: '新建项目', transfersFocus: true, run: onOpenAddProject }]
        : []),
      ...(onOpenFeedbackModal
        ? [{ kind: 'action' as const, key: 'act:feedback-modal', label: '提交使用反馈与截图 · 启动 CC-AGENT 自优化', hint: '反馈', transfersFocus: true, run: onOpenFeedbackModal }]
        : []),
      ...(onOpenResidentFeedback
        ? [{ kind: 'action' as const, key: 'act:resident-feedback', label: '问题反馈 · 打开常驻自进化会话（修复 + /learn）', hint: '/feedback', transfersFocus: true, run: onOpenResidentFeedback }]
        : []),
      ...(onToggleSidebar
        ? [{ kind: 'action' as const, key: 'act:sidebar', label: '展开 / 收起左侧会话栏', hint: '⌘B', run: onToggleSidebar }]
        : []),
      ...(onToggleInspector
        ? [{ kind: 'action' as const, key: 'act:inspector', label: '展开 / 收起右侧检查器面板', hint: '⌘\\', transfersFocus: true, run: onToggleInspector }]
        : []),
      ...(onOpenDiffInspector
        ? [{ kind: 'action' as const, key: 'act:diff', label: '展开右侧代码 Diff 检视', hint: 'Diff', transfersFocus: true, run: onOpenDiffInspector }]
        : []),
      ...(onOpenTerminal
        ? [{ kind: 'action' as const, key: 'act:terminal', label: '展开 / 收起宿主机终端', hint: '⌃J / ⌘⇧J', transfersFocus: true, run: onOpenTerminal }]
        : []),
      ...(onOpenShortcutsHelp
        ? [{ kind: 'action' as const, key: 'act:shortcuts', label: '打开快捷键与触发器速查表', hint: '⌘/', transfersFocus: true, run: onOpenShortcutsHelp }]
        : []),
      ...(onSetTimelineMode
        ? [
            { kind: 'action' as const, key: 'act:vis-zen', label: '对话流切换至 Zen 专注模式', hint: '降噪', run: () => onSetTimelineMode('zen') },
            { kind: 'action' as const, key: 'act:vis-all', label: '对话流切换至 全部消息', hint: '降噪', run: () => onSetTimelineMode('showAll') },
          ]
        : []),
      ...(onRefreshModelsAndQuotas
        ? [{ kind: 'action' as const, key: 'act:refresh-mq', label: '刷新宿主机实时模型与配额', hint: '同步', run: onRefreshModelsAndQuotas }]
        : []),
      { kind: 'action', key: 'act:board', label: '打开 7 列任务看板', hint: '二级视图', transfersFocus: true, run: () => onOpenSecondaryView('board') },
      { kind: 'action', key: 'act:auto', label: '打开定时自动化与用量', hint: '二级视图', transfersFocus: true, run: () => onOpenSecondaryView('automations') },
      { kind: 'action', key: 'act:wf', label: '打开多步骤工作流', hint: '二级视图', transfersFocus: true, run: () => onOpenSecondaryView('workflows') },
      { kind: 'action', key: 'act:subscriptions', label: '打开 5h / 周订阅额度与 TPS 看板', hint: '额度看板', transfersFocus: true, run: () => onOpenSecondaryView('subscriptions') },
      { kind: 'action', key: 'act:usage', label: '打开 Token 多维用量统计看板', hint: '用量分析', transfersFocus: true, run: () => onOpenSecondaryView('usage') },
      { kind: 'action', key: 'act:settings', label: '打开设置与宿主机弹窗', hint: '⌘,', transfersFocus: true, run: onOpenSettings },
      { kind: 'action', key: 'act:theme', label: '切换深色 / 浅色明暗模式', hint: '外观', run: onToggleTheme },
      ...(onToggleThemePreset
        ? [
            {
              kind: 'action' as const,
              key: 'act:theme-preset-toggle',
              label: `切换下一视觉风格：${getThemePresetDefinition(getNextThemePreset(themePreset)).name}`,
              hint: `当前：${getThemePresetDefinition(themePreset).name}`,
              run: onToggleThemePreset,
            },
          ]
        : []),
      ...(onSelectThemePreset && q && /主题|敦煌|宋韵|单色|佛|禅|theme|classic|zen|mono|preset|风格/i.test(q)
        ? [
            {
              kind: 'action' as const,
              key: 'act:theme-preset-classic',
              label: '使用「敦煌金泥（方案 A）」佛法主题 (Dunhuang Gilded Sutra)',
              hint: themePreset === 'classic' ? '当前使用中' : '方案 A',
              run: () => onSelectThemePreset('classic'),
            },
            {
              kind: 'action' as const,
              key: 'act:theme-preset-song-zen',
              label: '使用「宋韵禅院（方案 B）」水墨佛法主题 (Song Zen Ink)',
              hint: themePreset === 'song_zen' ? '当前使用中' : '方案 B',
              run: () => onSelectThemePreset('song_zen'),
            },
            {
              kind: 'action' as const,
              key: 'act:theme-preset-monochrome',
              label: '使用「精密单色」视觉主题 (Monochrome Precision)',
              hint: themePreset === 'monochrome' ? '当前使用中' : '极简单色',
              run: () => onSelectThemePreset('monochrome'),
            },
          ]
        : []),
    ];

    const matchedActions: JumpEntry[] =
      effectiveMode === 'commands' || effectiveMode === 'all'
        ? allActions.filter(
            (a) =>
              a.kind === 'action' &&
              (!q || `${a.label} ${a.hint} ${formatShortcutForOs(a.hint)}`.toLowerCase().includes(q)),
          )
        : [];

    const combined: JumpEntry[] =
      effectiveMode === 'files'
        ? [...matchedFiles]
        : effectiveMode === 'commands'
          ? [...matchedActions]
          : [...matchedThreads, ...matchedFiles, ...matchedActions];

    if (qRaw && onStartSessionWithPrompt && (effectiveMode !== 'files' || combined.length === 0) && !query.trimStart().startsWith('>')) {
      const createEntry: JumpEntry = {
        kind: 'create',
        key: `create:${qRaw}`,
        prompt: qRaw,
        run: () => onStartSessionWithPrompt(qRaw),
      };
      // Promote "start new session with query" to top on touch/mobile so virtual keyboard never hides it
      if (!isFinePointerDevice()) {
        combined.unshift(createEntry);
      } else {
        combined.push(createEntry);
      }
    }

    return combined;
  }, [
    effectiveMode,
    cleanQuery,
    query,
    frozenThreads,
    fileHits,
    parsedFileQuery.line,
    onOpenNewTask,
    onOpenFeedbackModal,
    onOpenResidentFeedback,
    onOpenAddProject,
    onNewThreadInContext,
    onToggleSidebar,
    onToggleInspector,
    onOpenDiffInspector,
    onOpenTerminal,
    onOpenShortcutsHelp,
    onSetTimelineMode,
    onRefreshModelsAndQuotas,
    onOpenSecondaryView,
    onOpenSettings,
    onToggleTheme,
    themePreset,
    onToggleThemePreset,
    onSelectThemePreset,
    onStartSessionWithPrompt,
  ]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [query, mode]);

  useEffect(() => {
    if (!open || !listRef.current) return;
    const activeEl = listRef.current.querySelector('.v3-jump-row.selected') as HTMLElement | null;
    activeEl?.scrollIntoView?.({ block: 'nearest' });
  }, [open, selectedIdx, entries.length]);

  function executeEntry(entry: JumpEntry | undefined) {
    if (!entry) return;
    if (entry.kind === 'thread') {
      skipRestoreFocusRef.current = true;
      onSelectSession(
        entry.item.kind === 'task'
          ? { kind: 'task', id: entry.item.id }
          : { kind: 'external', id: entry.item.id },
      );
      onClose();
    } else if (entry.kind === 'file') {
      skipRestoreFocusRef.current = true;
      onClose();
      onOpenWorkspaceFile?.(entry.path, entry.line);
    } else if (entry.kind === 'create') {
      skipRestoreFocusRef.current = true;
      onClose();
      entry.run();
    } else {
      if (entry.transfersFocus) {
        skipRestoreFocusRef.current = true;
      }
      onClose();
      entry.run();
    }
  }

  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const selectedIdxRef = useRef(selectedIdx);
  selectedIdxRef.current = selectedIdx;
  const queryRef = useRef(query);
  queryRef.current = query;
  const executeEntryRef = useRef(executeEntry);
  executeEntryRef.current = executeEntry;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.defaultPrevented || !isTopmostModalContainer(cardRef.current)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (queryRef.current) {
          setQuery('');
          inputRef.current?.focus();
          return;
        }
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        setMode((cur) => {
          const idx = MODE_ORDER.indexOf(cur);
          const nextIdx = e.shiftKey
            ? (idx - 1 + MODE_ORDER.length) % MODE_ORDER.length
            : (idx + 1) % MODE_ORDER.length;
          return MODE_ORDER[nextIdx]!;
        });
        return;
      }
      const currentEntries = entriesRef.current;
      if ((e.metaKey || e.ctrlKey) && e.key >= '1' && e.key <= '6') {
        const idx = Number(e.key) - 1;
        const target = currentEntries[idx];
        if (target) {
          e.preventDefault();
          executeEntryRef.current(target);
        }
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedIdx((i) => (currentEntries.length > 0 ? (i + 1) % currentEntries.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedIdx((i) => (currentEntries.length > 0 ? (i - 1 + currentEntries.length) % currentEntries.length : 0));
      } else if (e.key === 'Enter') {
        e.preventDefault();
        executeEntryRef.current(currentEntries[selectedIdxRef.current]);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const detachBackdrop = backdropRef.current
      ? attachBackdropTouchLock(backdropRef.current)
      : undefined;
    const detachCard = cardRef.current
      ? attachTouchScrollGuard(cardRef.current, {
          verticalScrollSelectors: ['.v3-jump-list'],
          horizontalScrollSelectors: ['.v3-jump-mode-bar'],
        })
      : undefined;
    return () => {
      detachBackdrop?.();
      detachCard?.();
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      ref={backdropRef}
      role="dialog"
      aria-modal="true"
      aria-label="跳转与命令面板"
      className="v3-modal-backdrop v3-jump-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div ref={cardRef} className="v3-modal-card v3-jump-card">
        <div className="v3-jump-input-wrap">
          <span style={{ color: 'var(--quiet)', display: 'inline-flex' }}>
            <SearchIcon size={14} />
          </span>
          <input
            ref={inputRef}
            role="combobox"
            aria-label="搜索会话、文件或命令"
            aria-expanded="true"
            aria-autocomplete="list"
            aria-controls="cc-jump-listbox"
            aria-activedescendant={entries[selectedIdx] ? `cc-jump-opt-${selectedIdx}` : undefined}
            value={query}
            enterKeyHint="go"
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              effectiveMode === 'files'
                ? '搜索工作区文件（支持 path:行号）…'
                : effectiveMode === 'commands'
                  ? '搜索工作台命令与视图操作…'
                  : '搜索会话、@ 文件或 > 命令…'
            }
          />
          {filesLoading && (
            <span className="v3-spinner" style={{ flexShrink: 0 }} title="正在检索工作区文件…" aria-label="检索文件中" />
          )}
          {query && (
            <button
              type="button"
              className="v4-search-clear-btn"
              title="清空输入"
              aria-label="清空搜索"
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
            >
              <CloseIcon size={11} />
            </button>
          )}
          <button
            type="button"
            className="v3-modal-close-btn"
            title="关闭 (Esc)"
            aria-label="关闭"
            onClick={onClose}
          >
            <CloseIcon size={15} />
          </button>
        </div>

        <div className="v3-jump-mode-bar" role="tablist" aria-label="面板筛选模式">
          <button
            type="button"
            role="tab"
            aria-selected={effectiveMode === 'all'}
            className={`v3-jump-mode-chip ${effectiveMode === 'all' ? 'active' : ''}`}
            onClick={() => setMode('all')}
          >
            全部
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={effectiveMode === 'files'}
            className={`v3-jump-mode-chip ${effectiveMode === 'files' ? 'active' : ''}`}
            onClick={() => setMode('files')}
          >
            文件 <span className="v3-kbd">{formatShortcutForOs('⌘P')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={effectiveMode === 'commands'}
            className={`v3-jump-mode-chip ${effectiveMode === 'commands' ? 'active' : ''}`}
            onClick={() => setMode('commands')}
          >
            命令 <span className="v3-kbd">{formatShortcutForOs('⌘⇧P')}</span>
          </button>
          <span className="v3-jump-mode-hint">输入 &gt; 搜命令 · @ 搜文件 · Tab 切换</span>
        </div>

        {fileSearchError && (effectiveMode === 'files' || effectiveMode === 'all') && (
          <div role="alert" style={{ padding: '6px 14px', fontSize: 11.5, color: 'var(--red)', background: 'var(--redwash)', borderBottom: '1px solid var(--redline)' }}>
            工作区文件检索失败：{fileSearchError}
          </div>
        )}

        <div ref={listRef} id="cc-jump-listbox" role="listbox" aria-label="跳转候选列表" className="v3-jump-list">
          {effectiveMode === 'files' && filesLoading && entries.length === 0 ? (
            <div style={{ padding: 14, color: 'var(--quiet)', fontSize: 12 }}>
              正在模糊检索工作区文件…
            </div>
          ) : entries.length === 0 ? (
            <div style={{ padding: 14, color: 'var(--quiet)', fontSize: 12, display: 'grid', gap: 8 }}>
              <span>
                {effectiveMode === 'files' && !activeTaskId && !activeProjectId
                  ? '请先选择或登记一个项目以搜索工作区文件'
                  : cleanQuery.trim()
                    ? `未找到与「${cleanQuery.trim()}」匹配的结果`
                    : '无匹配结果'}
              </span>
              {query && (
                <div>
                  <button
                    type="button"
                    className="cc-mini-btn"
                    onClick={() => {
                      setQuery('');
                      inputRef.current?.focus();
                    }}
                  >
                    清空搜索
                  </button>
                </div>
              )}
            </div>
          ) : (
            entries.map((entry, idx) => {
              const isActive = idx === selectedIdx;
              const prevKind = idx > 0 ? entries[idx - 1]?.kind : null;
              const showSectionHead =
                effectiveMode === 'all' &&
                entry.kind !== 'create' &&
                entry.kind !== prevKind;
              const sectionLabel =
                entry.kind === 'thread'
                  ? '最近会话'
                  : entry.kind === 'file'
                    ? '工作区文件'
                    : '常用命令';
              const quickBadge =
                idx < 6 ? <span className="v3-kbd">{formatShortcutForOs(`⌘${idx + 1}`)}</span> : null;
              let rowNode: ReactNode;
              if (entry.kind === 'thread') {
                const t = entry.item;
                rowNode = (
                  <button
                    id={`cc-jump-opt-${idx}`}
                    role="option"
                    aria-selected={isActive}
                    type="button"
                    className={`v3-jump-row ${isActive ? 'selected' : ''}`}
                    onPointerEnter={(e) => {
                      if (e.pointerType === 'mouse') setSelectedIdx(idx);
                    }}
                    onClick={() => executeEntry(entry)}
                  >
                    <span
                      className={`cc-htag ${
                        t.harness === 'claude'
                          ? 'cl'
                          : t.harness === 'droid'
                            ? 'dr'
                            : t.harness === 'antigravity'
                              ? 'an'
                              : t.harness === 'dsh'
                                ? 'ds'
                                : 'co'
                      }`}
                    >
                      {t.harness === 'antigravity' ? 'AGY' : t.harness.toUpperCase()}
                    </span>
                    <span
                      style={{
                        flex: 1,
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {t.title}
                    </span>
                    <span
                      className="mono"
                      style={{
                        fontSize: 11,
                        color: 'var(--quiet)',
                        maxWidth: '34%',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        flexShrink: 1,
                      }}
                    >
                      {t.projectLabel}
                    </span>
                    <span className="mono" style={{ fontSize: 10.5, color: 'var(--quiet)', flexShrink: 0 }}>
                      {formatShortTime(t.updatedAt)}
                    </span>
                    {quickBadge}
                  </button>
                );
              } else if (entry.kind === 'file') {
                rowNode = (
                  <button
                    id={`cc-jump-opt-${idx}`}
                    role="option"
                    aria-selected={isActive}
                    type="button"
                    className={`v3-jump-row ${isActive ? 'selected' : ''}`}
                    onPointerEnter={(e) => {
                      if (e.pointerType === 'mouse') setSelectedIdx(idx);
                    }}
                    onClick={() => executeEntry(entry)}
                  >
                    <span style={{ color: 'var(--dim)', display: 'inline-flex' }}>
                      <FileCodeIcon size={13} />
                    </span>
                    <span
                      className="mono"
                      style={{
                        flex: 1,
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        fontSize: 12,
                      }}
                    >
                      {entry.path}
                    </span>
                    {entry.line ? (
                      <span className="v3-meta-tag" style={{ color: 'var(--blue)' }}>
                        L{entry.line}
                      </span>
                    ) : (
                      quickBadge ?? <span className="v3-meta-tag">文件</span>
                    )}
                  </button>
                );
              } else if (entry.kind === 'create') {
                rowNode = (
                  <button
                    id={`cc-jump-opt-${idx}`}
                    role="option"
                    aria-selected={isActive}
                    type="button"
                    className={`v3-jump-row ${isActive ? 'selected' : ''}`}
                    onPointerEnter={(e) => {
                      if (e.pointerType === 'mouse') setSelectedIdx(idx);
                    }}
                    onClick={() => executeEntry(entry)}
                  >
                    <span style={{ color: 'var(--blue)', display: 'inline-flex' }}>
                      <PlusIcon size={13} />
                    </span>
                    <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                      以「{entry.prompt.slice(0, 42)}
                      {entry.prompt.length > 42 ? '…' : ''}」新建会话
                    </span>
                    <span className="v3-kbd">{formatShortcutForOs('⏎')}</span>
                  </button>
                );
              } else {
                rowNode = (
                  <button
                    id={`cc-jump-opt-${idx}`}
                    role="option"
                    aria-selected={isActive}
                    type="button"
                    className={`v3-jump-row ${isActive ? 'selected' : ''}`}
                    onPointerEnter={(e) => {
                      if (e.pointerType === 'mouse') setSelectedIdx(idx);
                    }}
                    onClick={() => executeEntry(entry)}
                  >
                    <span style={{ color: 'var(--quiet)', display: 'inline-flex' }}>
                      <CommandIcon size={12} />
                    </span>
                    <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{entry.label}</span>
                    {entry.hint ? (
                      <span className={/^[⌘⌥⇧⌃]|^Esc$|^⏎$/.test(entry.hint) ? 'v3-kbd' : 'v3-meta-tag'}>
                        {/^[⌘⌥⇧⌃]/.test(entry.hint) ? formatShortcutForOs(entry.hint) : entry.hint}
                      </span>
                    ) : (
                      quickBadge
                    )}
                  </button>
                );
              }
              return (
                <Fragment key={entry.key}>
                  {showSectionHead && (
                    <div className="v3-jump-section-head" role="presentation">
                      {sectionLabel}
                    </div>
                  )}
                  {rowNode}
                </Fragment>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
