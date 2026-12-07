import { useMemo, useState } from 'react';
import type { HostItem, ProjectItem, StandardRole, TaskItem } from '../../lib/api';
import { Badge, Button, HarnessBadge } from '../../components/ui/primitives';

interface KanbanBoardPageProps {
  hosts: HostItem[];
  projects: ProjectItem[];
  tasks: TaskItem[];
  onOpenTask: (taskId: string) => void;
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
  onOpenTask,
  onOpenNewTask,
}: KanbanBoardPageProps) {
  const [projectFilter, setProjectFilter] = useState('');
  const [hostFilter, setHostFilter] = useState('');
  const [roleFilter, setRoleFilter] = useState('');

  const filteredTasks = useMemo(() => {
    return tasks.filter((t) => {
      if (projectFilter && t.projectId !== projectFilter) return false;
      if (hostFilter && t.hostId !== hostFilter) return false;
      if (roleFilter && t.role !== roleFilter) return false;
      return true;
    });
  }, [tasks, projectFilter, hostFilter, roleFilter]);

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

  return (
    <div style={{ display: 'grid', gap: 14 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 18, color: 'var(--ink)' }}>并行任务看板</h1>
          <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--dim)' }}>
            7 列全生命周期状态流转 · 每个任务独立 Git worktree 并发运行 · 支持按项目 / 主机 / 角色筛选
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <select
            aria-label="按项目筛选"
            className="cc-input"
            style={{ width: 150, height: 32 }}
            value={projectFilter}
            onChange={(e) => setProjectFilter(e.target.value)}
          >
            <option value="">全部项目</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <select
            aria-label="按主机筛选"
            className="cc-input"
            style={{ width: 140, height: 32 }}
            value={hostFilter}
            onChange={(e) => setHostFilter(e.target.value)}
          >
            <option value="">全部主机</option>
            {hosts
              .filter((h) => !h.revokedAt)
              .map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}
                </option>
              ))}
          </select>
          <select
            aria-label="按角色筛选"
            className="cc-input"
            style={{ width: 130, height: 32 }}
            value={roleFilter}
            onChange={(e) => setRoleFilter(e.target.value)}
          >
            <option value="">全部角色</option>
            {(Object.keys(ROLE_META) as StandardRole[]).map((rk) => (
              <option key={rk} value={rk}>
                {ROLE_META[rk].label}
              </option>
            ))}
          </select>
          <Button type="button" variant="primary" size="sm" onClick={onOpenNewTask}>
            + 新建任务
          </Button>
        </div>
      </div>

      <div className="cc-kanban-grid" data-testid="kanban-board">
        {KANBAN_COLUMNS.map((col) => {
          const colTasks = filteredTasks.filter((t) => col.match(t.status));
          return (
            <section key={col.key} className="cc-kanban-col" data-testid={`kanban-col-${col.key}`}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '2px 2px 6px', borderBottom: '1px solid var(--hair)' }}>
                <Badge tone={col.tone}>{col.label}</Badge>
                <span className="mono" style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                  {colTasks.length}
                </span>
              </div>

              {colTasks.length === 0 ? (
                <div style={{ fontSize: 11.5, color: 'var(--quiet)', padding: '12px 4px', textAlign: 'center' }}>
                  暂无任务
                </div>
              ) : (
                colTasks.map((t) => {
                  const roleInfo = t.role ? ROLE_META[t.role] : null;
                  const childCount = subtaskCountByParent.get(t.id) ?? 0;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      className="cc-kanban-card"
                      onClick={() => onOpenTask(t.id)}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        {roleInfo && (
                          <span
                            className="cc-role-avatar"
                            title={roleInfo.label}
                            style={{ background: roleInfo.bg, color: roleInfo.fg }}
                          >
                            {roleInfo.short}
                          </span>
                        )}
                        <strong
                          style={{
                            fontSize: 12.5,
                            color: 'var(--ink)',
                            lineHeight: 1.35,
                            flex: 1,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            display: '-webkit-box',
                            WebkitLineClamp: 2,
                            WebkitBoxOrient: 'vertical',
                          }}
                        >
                          {t.title}
                        </strong>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                        <HarnessBadge kind={t.harness} />
                        {t.teamTemplateId && <Badge tone="purple">团队</Badge>}
                        {t.queuedOffline && <Badge tone="amber">离线排队</Badge>}
                        {childCount > 0 && <Badge tone="blue">{childCount} 子任务</Badge>}
                        {t.parentTaskId && <Badge>子任务</Badge>}
                      </div>

                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          fontSize: 11,
                          color: 'var(--quiet)',
                        }}
                      >
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 110 }}>
                          {projectNameById.get(t.projectId) || t.projectId}
                        </span>
                        <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 95 }}>
                          {t.branchName || t.model || t.id}
                        </span>
                      </div>
                    </button>
                  );
                })
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
