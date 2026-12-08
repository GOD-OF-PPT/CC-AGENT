import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { projectsApi, type GitBranchListItem } from '../../../lib/api';

export interface BaseBranchPickerProps {
  projectId: string | null;
  value: string;
  onChange: (branch: string) => void;
}

export function BaseBranchPicker({ projectId, value, onChange }: BaseBranchPickerProps) {
  const [open, setOpen] = useState(false);
  const [branches, setBranches] = useState<GitBranchListItem[]>([]);
  const [source, setSource] = useState<'live' | 'fallback' | null>(null);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState('');
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const loadBranches = useCallback(async () => {
    if (!projectId) {
      setBranches([]);
      setSource(null);
      return;
    }
    setLoading(true);
    try {
      const res = await projectsApi.branches(projectId);
      setBranches(Array.isArray(res.branches) ? res.branches : []);
      setSource(res.source ?? 'fallback');
    } catch {
      setBranches([]);
      setSource('fallback');
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void loadBranches();
  }, [loadBranches]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    window.setTimeout(() => searchRef.current?.focus(), 0);
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const defaultBranch = useMemo(
    () =>
      branches.find((b) => b.isCurrent)?.name ||
      branches.find((b) => !b.isRemote)?.name ||
      branches[0]?.name ||
      'main',
    [branches],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return branches;
    return branches.filter((b) => b.name.toLowerCase().includes(q));
  }, [branches, query]);

  if (!projectId) return null;

  const displayBranch = value || defaultBranch;

  return (
    <div ref={wrapRef} className="v3-branch-picker-wrap">
      <button
        type="button"
        className="cc-inline-select v3-branch-trigger mono"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="选择 Worktree 基础分支"
        title={`Worktree 基础分支：${displayBranch}（来源：${source === 'live' ? '宿主机实时' : '项目默认回退'}）`}
        onClick={() => setOpen((v) => !v)}
      >
        <span>⑂ {displayBranch}</span>
        {source && (
          <span className={`v3-branch-src-tag ${source}`}>
            {source === 'live' ? '实时' : '回退'}
          </span>
        )}
      </button>

      {open && (
        <div className="v3-branch-popover" role="dialog" aria-label="选择基础分支">
          <div className="v3-model-search-bar">
            <input
              ref={searchRef}
              type="text"
              className="v3-model-search-input"
              value={query}
              placeholder="筛选分支名…"
              onChange={(e) => setQuery(e.target.value)}
            />
            <button
              type="button"
              className="cc-mini-btn"
              disabled={loading}
              title="重新从宿主机读取分支列表"
              onClick={() => void loadBranches()}
            >
              {loading ? '…' : '↻'}
            </button>
          </div>

          <div className="v3-branch-list" role="listbox">
            {filtered.length === 0 ? (
              <div className="v3-model-empty">{loading ? '读取分支中…' : '无匹配分支'}</div>
            ) : (
              filtered.map((b) => {
                const isSelected = displayBranch === b.name;
                return (
                  <button
                    key={b.name}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`v3-model-row ${isSelected ? 'selected' : ''}`}
                    onClick={() => {
                      onChange(b.name);
                      setOpen(false);
                    }}
                  >
                    <span className="v3-model-row-check mono" aria-hidden="true">
                      {isSelected ? '✓' : ' '}
                    </span>
                    <span className="v3-model-row-label mono">{b.name}</span>
                    {b.isCurrent && <span className="v3-model-default-tag">当前</span>}
                    {b.isRemote && <span className="v3-branch-remote-tag">remote</span>}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
