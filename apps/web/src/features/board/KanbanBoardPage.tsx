import { useMemo, useState } from 'react';
import { FilterFunnelIcon, PlusIcon } from '../../components/ui/icons';
import { Badge, Button, HarnessBadge, StudioSelect } from '../../components/ui/primitives';
import { useIsMobileTouch } from '../../lib/mobileTouch';
import type { HostItem, ProjectItem, StandardRole, TaskItem } from '../../lib/api';
import type { UnifiedSessionItem } from '../workbench/sessionGrouping';

interface KanbanBoardPageProps {
  hosts: HostItem[];
  projects: ProjectItem[];
  tasks: TaskItem[];
  unifiedSessions?: UnifiedSessionItem[];
  onOpenTask: (taskId: string) => void;
  onOpenExternal?: (extId: string) => void;
  onOpenNewTask: () => void;
}

interface ColumnDef {
  key: string;
  label: string;
  tone: 'default' | 'purple' | 'blue' | 'amber' | 'green' | 'red';
  match: (status: string) => boolean;
}

const KANBAN_COLUMNS: ColumnDef[] = [
  { key: 'queued', label: '待办', tone: 'default', match: (s) => s === 'queued' },
  { key: 'plan_review', label: '计划待确认', tone: 'purple', match: (s) => s === 'plan_review' },
  { key: 'running', label: '进行中', tone: 'blue', match: (s) => s === 'running' },
  { key: 'waiting_approval', label: '待审批', tone: 'amber', match: (s) => s === 'waiting_approval' },
  { key: 'review', label: '待审查', tone: 'blue', match: (s) => s === 'review' },
  { key: 'completed', label: '完成', tone: 'green', match: (s) => s === 'completed' },
  { key: 'failed', label: '失败', tone: 'red', match: (s) => s === 'failed' || s === 'cancelled' },
];

export const ROLE_META: Record<StandardRole, { short: string; label: string; bg: string; fg: string }> = {
  orchestrator: { short: '编', label: '编排者', bg: 'rgba(168,85,247,0.18)', fg: '#c084fc' },
  designer: { short: '设', label: '设计者', bg: 'rgba(236,72,153,0.18)', fg: '#f472b6' },
  implementer: { short: '实', label: '实施者', bg: 'rgba(59,130,246,0.18)', fg: '#60a5fa' },
  reviewer: { short: '审', label: '审查者', bg: 'rgba(16,185,129,0.18)', fg: '#34d399' },
  supervisor: { short: '监', label: '监督者', bg: 'rgba(245,158,11,0.18)', fg: '#fbbf24' },
};

export function KanbanBoardPage({
  hosts,
  projects,
  tasks,
  unifiedSessions = [],
  onOpenTask,
  onOpenExternal,
  onOpenNewTask,
}: KanbanBoardPageProps) {
  const isMobileTouch = useIsMobileTouch(640);
  const [projectFilter, setProjectFilter] = useState('');
  const [hostFilter, setHostFilter] = useState('');
  const [roleFilter, setRoleFilter] = useState('');
  const [hideEmptyCols, setHideEmptyCols] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 640 : false,
  );
  const [includeLocalExternal, setIncludeLocalExternal] = useState(false);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const activeFilterCount =
    (projectFilter ? 1 : 0) +
    (hostFilter ? 1 : 0) +
    (roleFilter ? 1 : 0) +
    (includeLocalExternal ? 1 : 0);

  const filteredTasks = useMemo(() => {
    return tasks.filter((t) => {
      if (t.lifecycleState === 'settled') return false;
      if (projectFilter && t.projectId !== projectFilter) return false;
      if (hostFilter && t.hostId !== hostFilter) return false;
      if (roleFilter && t.role !== roleFilter) return false;
      return true;
    });
  }, [tasks, projectFilter, hostFilter, roleFilter]);

  const externalOnlyItems = useMemo(() => {
    return unifiedSessions.filter((u) => {
      if (u.kind !== 'external') return false;
      if (u.lifecycleState === 'settled') return false;
      if (projectFilter && u.projectId !== projectFilter) return false;
      if (hostFilter && u.hostId !== hostFilter) return false;
      return true;
    });
  }, [unifiedSessions, projectFilter, hostFilter]);

  const subtaskCountByParent = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of tasks) {
      if (t.parentTaskId) {
        map.set(t.parentTaskId, (map.get(t.parentTaskId) ?? 0) + 1);
      }
    }
    return map;
  }, [tasks]);

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, p.name);
    return map;
  }, [projects]);

  const columnsWithItems = useMemo(() => {
    return KANBAN_COLUMNS.map((col) => {
      const colTasks = filteredTasks.filter((t) => col.match(t.status));
      const colExternal =
        includeLocalExternal && !roleFilter
          ? externalOnlyItems.filter((ext) =>
              col.key === 'running'
                ? Boolean(ext.activeWriting)
                : col.key === 'completed'
                  ? !ext.activeWriting
                  : false,
            )
          : [];
      return { col, colTasks, colExternal, totalCount: colTasks.length + colExternal.length };
    });
  }, [filteredTasks, externalOnlyItems, includeLocalExternal, roleFilter]);

  const visibleColumns = hideEmptyCols
    ? columnsWithItems.filter((c) => c.totalCount > 0)
    : columnsWithItems;
  const hiddenColCount = columnsWithItems.length - visibleColumns.length;

  return (
    <div className="v4-kanban-shell">
      <div className="v4-kanban-topbar">
        <div className="v4-kanban-head-row">
          <div className="v4-kanban-heading">
            <h1 className="v4-kanban-title">并行任务看板</h1>
            {!isMobileTouch && (
              <p className="v4-kanban-sub">
                7 列全生命周期状态流转 · 每个托管任务独立 Git Worktree 并发运行
              </p>
            )}
          </div>
          {isMobileTouch && (
            <div className="v4-kanban-mob-actions">
              <button
                type="button"
                className={`v5-mob-icon-btn cc-kanban-filter-toggle ${mobileFiltersOpen || activeFilterCount > 0 ? 'active' : ''}`}
                aria-expanded={mobileFiltersOpen}
                aria-label="筛选看板任务"
                onClick={() => setMobileFiltersOpen((v) => !v)}
              >
                <FilterFunnelIcon size={16} />
                {activeFilterCount > 0 && (
                  <span className="cc-icon-badge-dot mono">{activeFilterCount}</span>
                )}
              </button>
              <button
                type="button"
                className="v5-mob-icon-btn cc-kanban-add-icon"
                aria-label="新建任务"
                onClick={onOpenNewTask}
              >
                <PlusIcon size={17} />
              </button>
            </div>
          )}
        </div>
        {(!isMobileTouch || mobileFiltersOpen) && (
          <div className="v4-kanban-filters">
            <StudioSelect
              ariaLabel="按项目筛选"
              className="v4-kanban-select"
              value={projectFilter}
              onChange={setProjectFilter}
              options={[
                { value: '', label: '全部项目' },
                ...projects.map((p) => ({ value: p.id, label: p.name })),
              ]}
            />
            <StudioSelect
              ariaLabel="按主机筛选"
              className="v4-kanban-select"
              value={hostFilter}
              onChange={setHostFilter}
              options={[
                { value: '', label: '全部主机' },
                ...hosts
                  .filter((h) => !h.revokedAt)
                  .map((h) => ({ value: h.id, label: h.name })),
              ]}
            />
            <StudioSelect
              ariaLabel="按角色筛选"
              className="v4-kanban-select"
              value={roleFilter}
              onChange={setRoleFilter}
              options={[
                { value: '', label: '全部角色' },
                ...(Object.keys(ROLE_META) as StandardRole[]).map((rk) => ({
                  value: rk,
                  label: ROLE_META[rk].label,
                })),
              ]}
            />
            {externalOnlyItems.length > 0 && onOpenExternal && (
              <button
                type="button"
                className={`v4-kanban-filter-chip ${includeLocalExternal ? 'active' : ''}`}
                aria-pressed={includeLocalExternal}
                title="在看板中一并显示宿主机未接管的本地 CLI 历史会话"
                onClick={() => setIncludeLocalExternal((v) => !v)}
              >
                含本地会话 ({externalOnlyItems.length})
              </button>
            )}
            <button
              type="button"
              className={`v4-kanban-filter-chip ${hideEmptyCols ? 'active' : ''}`}
              aria-pressed={hideEmptyCols}
              title="隐藏当前没有任务的空列"
              onClick={() => setHideEmptyCols((v) => !v)}
            >
              隐藏空列{hideEmptyCols && hiddenColCount > 0 ? ` (${hiddenColCount})` : ''}
            </button>
            {!isMobileTouch && (
              <Button type="button" variant="primary" size="sm" onClick={onOpenNewTask}>
                <PlusIcon size={12} /> 新建任务
              </Button>
            )}
          </div>
        )}
      </div>

      <div
        className={`cc-kanban-grid ${visibleColumns.length > 0 && visibleColumns.length <= 3 ? 'is-compact-lanes' : ''}`}
        data-testid="kanban-board"
      >
        {hideEmptyCols && visibleColumns.length === 0 ? (
          <div className="v4-kanban-all-empty">
            <div>当前筛选条件下暂无活跃或托管任务</div>
            <div className="v4-kanban-all-empty-actions">
              {externalOnlyItems.length > 0 && onOpenExternal && !includeLocalExternal && (
                <button
                  type="button"
                  className="v4-kanban-filter-chip"
                  onClick={() => setIncludeLocalExternal(true)}
                >
                  显示本地会话 ({externalOnlyItems.length})
                </button>
              )}
              <button
                type="button"
                className="v4-kanban-filter-chip"
                onClick={() => setHideEmptyCols(false)}
              >
                显示全部 7 列
              </button>
            </div>
          </div>
        ) : (
          visibleColumns.map(
          ({ col, colTasks, colExternal, totalCount }) => (
            <section
              key={col.key}
              className={`cc-kanban-col ${totalCount === 0 ? 'is-empty' : 'has-items'}`}
              data-testid={`kanban-col-${col.key}`}
            >
              <div className="v4-kanban-col-head">
                <span className={`v4-kanban-dot tone-${col.tone}`} />
                <span className="v4-kanban-col-title">{col.label}</span>
                <span className="v4-kanban-col-count mono">{totalCount}</span>
              </div>

              <div className="v4-kanban-col-list">
                {totalCount === 0 ? (
                  <div className="v4-kanban-empty">暂无任务</div>
                ) : (
                  <>
                    {colTasks.map((t) => {
                      const roleInfo = t.role ? ROLE_META[t.role] : null;
                      const childCount = subtaskCountByParent.get(t.id) ?? 0;
                      const displayTitle = t.title.replace(/^\[接管\]\s*/, '');
                      return (
                        <button
                          key={t.id}
                          type="button"
                          className="cc-kanban-card"
                          onClick={() => onOpenTask(t.id)}
                        >
                          <div className="v4-kanban-card-top">
                            {roleInfo && (
                              <span
                                className="cc-role-avatar"
                                title={roleInfo.label}
                                style={{ background: roleInfo.bg, color: roleInfo.fg }}
                              >
                                {roleInfo.short}
                              </span>
                            )}
                            <strong className="v4-kanban-card-title">{displayTitle}</strong>
                          </div>

                          <div className="v4-kanban-card-tags">
                            <HarnessBadge kind={t.harness} />
                            {t.teamTemplateId && <Badge tone="purple">团队</Badge>}
                            {t.queuedOffline && <Badge tone="amber">离线排队</Badge>}
                            {childCount > 0 && <Badge tone="blue">{childCount} 子任务</Badge>}
                            {t.parentTaskId && <Badge>子任务</Badge>}
                          </div>

                          <div className="v4-kanban-card-foot">
                            <span className="v4-kanban-card-proj">
                              {projectNameById.get(t.projectId) || t.projectId}
                            </span>
                            <span className="v4-kanban-card-branch mono">
                              {t.branchName || t.model || t.id}
                            </span>
                          </div>
                        </button>
                      );
                    })}

                    {colExternal.slice(0, 30).map((ext) => (
                      <button
                        key={ext.key}
                        type="button"
                        className="cc-kanban-card is-external"
                        onClick={() => onOpenExternal?.(ext.id)}
                      >
                        <div className="v4-kanban-card-top">
                          <strong className="v4-kanban-card-title">{ext.title}</strong>
                        </div>
                        <div className="v4-kanban-card-tags">
                          <HarnessBadge kind={ext.harness} />
                          <span className="v3-origin-tag">本地续聊</span>
                        </div>
                        <div className="v4-kanban-card-foot">
                          <span className="v4-kanban-card-proj">{ext.projectLabel}</span>
                          <span className="v4-kanban-card-branch mono">{ext.subtitle}</span>
                        </div>
                      </button>
                    ))}
                  </>
                )}
              </div>
            </section>
          ))
        )}
      </div>
    </div>
  );
}
