import { useEffect, useMemo, useRef, useState } from 'react';
import {
  formatShortTime,
  rankThreadsForJumpPalette,
  type UnifiedSessionItem,
  type WorkbenchSelection,
} from '../workbench/sessionGrouping';

export interface JumpPaletteModalProps {
  open: boolean;
  unifiedSessions: UnifiedSessionItem[];
  onClose: () => void;
  onSelectSession: (next: WorkbenchSelection) => void;
  onOpenNewTask: () => void;
  onOpenSettings: () => void;
  onOpenSecondaryView: (view: 'board' | 'automations' | 'workflows') => void;
  onToggleTheme: () => void;
}

type JumpEntry =
  | { kind: 'thread'; key: string; item: UnifiedSessionItem }
  | { kind: 'action'; key: string; label: string; hint: string; run: () => void };

export function JumpPaletteModal({
  open,
  unifiedSessions,
  onClose,
  onSelectSession,
  onOpenNewTask,
  onOpenSettings,
  onOpenSecondaryView,
  onToggleTheme,
}: JumpPaletteModalProps) {
  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);
  // Freeze thread ordering when the palette opens so rows never shift under the cursor
  const [frozenThreads, setFrozenThreads] = useState<UnifiedSessionItem[]>([]);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setFrozenThreads(rankThreadsForJumpPalette(unifiedSessions));
      setQuery('');
      setSelectedIdx(0);
      window.setTimeout(() => inputRef.current?.focus(), 10);
    }
  }, [open]);

  const entries = useMemo<JumpEntry[]>(() => {
    const q = query.trim().toLowerCase();
    const matchedThreads: JumpEntry[] = frozenThreads
      .filter((t) => {
        if (!q) return true;
        return `${t.title} ${t.projectLabel} ${t.subtitle} ${t.harness}`.toLowerCase().includes(q);
      })
      .slice(0, q ? 18 : 8)
      .map((item) => ({ kind: 'thread', key: item.key, item }));

    const allActions: JumpEntry[] = [
      { kind: 'action', key: 'act:new', label: '+ 新建会话 / Worktree', hint: '新建任务', run: onOpenNewTask },
      { kind: 'action', key: 'act:board', label: '打开 7 列任务看板', hint: '二级视图', run: () => onOpenSecondaryView('board') },
      { kind: 'action', key: 'act:auto', label: '打开定时自动化与用量', hint: '二级视图', run: () => onOpenSecondaryView('automations') },
      { kind: 'action', key: 'act:wf', label: '打开多步骤工作流', hint: '二级视图', run: () => onOpenSecondaryView('workflows') },
      { kind: 'action', key: 'act:settings', label: '打开设置与宿主机弹窗', hint: '⌘,', run: onOpenSettings },
      { kind: 'action', key: 'act:theme', label: '切换深色 / 浅色单色主题', hint: '外观', run: onToggleTheme },
    ];
    const actions = allActions.filter(
      (a) => a.kind === 'action' && (!q || `${a.label} ${a.hint}`.toLowerCase().includes(q)),
    );

    return [...matchedThreads, ...actions];
  }, [frozenThreads, query, onOpenNewTask, onOpenSecondaryView, onOpenSettings, onToggleTheme]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [query]);

  function executeEntry(entry: JumpEntry | undefined) {
    if (!entry) return;
    if (entry.kind === 'thread') {
      onSelectSession(
        entry.item.kind === 'task'
          ? { kind: 'task', id: entry.item.id }
          : { kind: 'external', id: entry.item.id },
      );
      onClose();
    } else {
      onClose();
      entry.run();
    }
  }

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key >= '1' && e.key <= '6') {
        const idx = Number(e.key) - 1;
        const target = entries[idx];
        if (target) {
          e.preventDefault();
          executeEntry(target);
        }
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedIdx((i) => (entries.length > 0 ? (i + 1) % entries.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedIdx((i) => (entries.length > 0 ? (i - 1 + entries.length) % entries.length : 0));
      } else if (e.key === 'Enter') {
        e.preventDefault();
        executeEntry(entries[selectedIdx]);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, entries, selectedIdx]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-label="跳转面板"
      className="v3-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="v3-modal-card">
        <div className="v3-jump-input-wrap">
          <span style={{ color: 'var(--quiet)' }}>⌕</span>
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索会话、项目、分支或命令…（按 待审批 → 运行中 → 活跃 冻结排序）"
          />
          <span className="v3-kbd">ESC</span>
        </div>

        <div className="v3-jump-list">
          {entries.length === 0 ? (
            <div style={{ padding: 14, color: 'var(--quiet)', fontSize: 12 }}>无匹配会话或动作</div>
          ) : (
            entries.map((entry, idx) => {
              const isActive = idx === selectedIdx;
              if (entry.kind === 'thread') {
                const t = entry.item;
                return (
                  <button
                    key={entry.key}
                    type="button"
                    className={`v3-jump-row ${isActive ? 'selected' : ''}`}
                    onMouseEnter={() => setSelectedIdx(idx)}
                    onClick={() => executeEntry(entry)}
                  >
                    <span className={`cc-htag ${t.harness === 'claude' ? 'cl' : t.harness === 'droid' ? 'dr' : t.harness === 'antigravity' ? 'an' : 'co'}`}>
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
                    <span className="mono" style={{ fontSize: 11, color: 'var(--quiet)' }}>
                      {t.projectLabel}
                    </span>
                    <span className="mono" style={{ fontSize: 10.5, color: 'var(--quiet)' }}>
                      {formatShortTime(t.updatedAt)}
                    </span>
                    {idx < 6 && <span className="v3-kbd">⌘{idx + 1}</span>}
                  </button>
                );
              }
              return (
                <button
                  key={entry.key}
                  type="button"
                  className={`v3-jump-row ${isActive ? 'selected' : ''}`}
                  onMouseEnter={() => setSelectedIdx(idx)}
                  onClick={() => executeEntry(entry)}
                >
                  <span style={{ color: 'var(--quiet)', fontSize: 11 }}>⌘</span>
                  <span style={{ flex: 1 }}>{entry.label}</span>
                  <span className="v3-kbd">{entry.hint}</span>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
