import { useCallback, useEffect, useState } from 'react';
import { tasksApi, type TaskItem, type TaskTimelineResponse } from '../../lib/api';
import { Badge, Banner, Button, Card, StudioSelect } from '../../components/ui/primitives';

interface TaskTimelinePageProps {
  task: TaskItem;
  onBack?: () => void;
  onOpenSubtask: (taskId: string) => void;
}

const ACTION_LABELS: Record<string, string> = {
  post_note: '记录进度笔记',
  request_changes: '发出纠偏意见',
  pause_task: '暂停异常任务',
  escalate: '升级告警给用户',
  approve_milestone: '确认阶段里程碑',
};

export function TaskTimelinePage({ task, onBack, onOpenSubtask }: TaskTimelinePageProps) {
  const [timeline, setTimeline] = useState<TaskTimelineResponse | null>(null);
  const [action, setAction] = useState<'post_note' | 'request_changes' | 'pause_task' | 'escalate' | 'approve_milestone'>('post_note');
  const [targetRole, setTargetRole] = useState('implementer');
  const [summary, setSummary] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await tasksApi.getTimeline(task.id);
      setTimeline(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载任务时间线失败');
    } finally {
      setLoading(false);
    }
  }, [task.id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleWakeSupervisor() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await tasksApi.wakeSupervisor(task.id, 'manual');
      setNotice(
        res.skippedByQuotaProtection
          ? '已触发共享额度保护，跳过低优先级唤醒并同步 supervisor.md'
          : '已唤醒独立只读监督者并更新 .agents/task/supervisor.md',
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : '唤醒监督者失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleAddNote() {
    if (!summary.trim()) {
      setError('请输入监督笔记或纠偏内容');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await tasksApi.addSupervisorNote(task.id, {
        action,
        summary: summary.trim(),
        targetRole: action === 'request_changes' ? targetRole : undefined,
      });
      setSummary('');
      setNotice(`已执行监督动作 ${action} 并同步 .agents/task/supervisor.md`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : '写入监督笔记失败');
    } finally {
      setBusy(false);
    }
  }

  const pct =
    timeline && timeline.progress.totalSteps > 0
      ? Math.round((timeline.progress.completedSteps / timeline.progress.totalSteps) * 100)
      : 0;

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10, minWidth: 0, flex: '1 1 220px' }}>
          {onBack && (
            <Button type="button" size="sm" variant="ghost" onClick={onBack}>
              ← 返回工作台
            </Button>
          )}
          <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
            <h1 style={{ margin: 0, fontSize: 18, color: 'var(--ink)' }}>任务时间线与监督者视图</h1>
            <p style={{ margin: '2px 0 0', fontSize: 12, color: 'var(--dim)' }}>
              {task.title} · 独立只读监督者 · 精简摘要注入 · 共享额度自动保护
            </p>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <Button type="button" size="sm" onClick={() => void load()}>
            刷新
          </Button>
          <Button type="button" size="sm" variant="primary" disabled={busy} onClick={() => void handleWakeSupervisor()}>
            {busy ? '巡检中…' : '立即唤醒监督者'}
          </Button>
        </div>
      </div>

      {error && <Banner tone="error">{error}</Banner>}
      {notice && <Banner tone="green">{notice}</Banner>}

      {loading || !timeline ? (
        <Card title="正在加载时间线…">
          <div style={{ fontSize: 12.5, color: 'var(--dim)' }}>汇总计划、子任务、执行器切换与监督笔记…</div>
        </Card>
      ) : (
        <div className="cc-timeline-grid">
          <Card title={`任务时间线 (${timeline.items.length})`}>
            {timeline.items.length === 0 ? (
              <div style={{ fontSize: 12.5, color: 'var(--dim)', padding: '12px 0' }}>
                暂无时间线记录，点击右上角「立即唤醒监督者」或等待子任务流转后自动生成。
              </div>
            ) : (
              <div style={{ display: 'grid', gap: 10 }}>
                {timeline.items.map((item) => {
                  const subtaskId = typeof item.meta?.subtaskId === 'string' ? item.meta.subtaskId : null;
                  return (
                    <div
                      key={item.id}
                      style={{
                        display: 'grid',
                        gap: 4,
                        padding: '10px 12px',
                        borderRadius: 10,
                        background: 'var(--well)',
                        border: '1px solid var(--hair)',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, minWidth: 0, flex: '1 1 160px' }}>
                          <Badge tone={item.tone}>{item.kind}</Badge>
                          <strong style={{ fontSize: 13, color: 'var(--ink)', overflowWrap: 'anywhere' }}>{item.title}</strong>
                        </div>
                        <span className="mono" style={{ fontSize: 11, color: 'var(--quiet)', flexShrink: 0 }}>
                          {new Date(item.ts).toLocaleTimeString()}
                        </span>
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--text)', lineHeight: 1.45, overflowWrap: 'anywhere' }}>{item.detail}</div>
                      {subtaskId && (
                        <div>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            title={subtaskId}
                            onClick={() => onOpenSubtask(subtaskId)}
                          >
                            打开子任务 {subtaskId.slice(0, 10)} →
                          </Button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </Card>

          <div className="cc-timeline-sidebar">
            <Card
              title="监督者状态卡片"
              subtitle={`计划进度：${timeline.progress.completedSteps} / ${timeline.progress.totalSteps} 步 (${pct}%)`}
              action={
                timeline.sharedQuotaProtection.active ? (
                  <Badge tone="amber">共享额度保护已触发</Badge>
                ) : (
                  <Badge tone="green">额度正常</Badge>
                )
              }
            >
              <div style={{ display: 'grid', gap: 10 }}>
                <div style={{ height: 8, borderRadius: 999, background: 'var(--well)', overflow: 'hidden', border: '1px solid var(--hair)' }}>
                  <div style={{ width: `${pct}%`, height: '100%', background: 'var(--blue)', transition: 'width 0.2s ease' }} />
                </div>
                <div style={{ fontSize: 12, color: 'var(--dim)' }}>
                  {timeline.sharedQuotaProtection.reason}
                </div>
                <details>
                  <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--blue)' }}>
                    查看 <code className="mono">.agents/task/supervisor.md</code> 精简摘要
                  </summary>
                  <pre className="cc-code-block" style={{ marginTop: 6, maxHeight: 220, overflowY: 'auto', whiteSpace: 'pre-wrap' }}>
                    {timeline.supervisorMarkdown}
                  </pre>
                </details>
              </div>
            </Card>

            <Card title="添加监督笔记 / 干预">
              <div style={{ display: 'grid', gap: 8 }}>
                <div className="cc-field">
                  <span className="cc-label">监督动作</span>
                  <StudioSelect
                    ariaLabel="选择监督动作"
                    value={action}
                    onChange={(val) =>
                      setAction(
                        val as
                          | 'post_note'
                          | 'request_changes'
                          | 'pause_task'
                          | 'escalate'
                          | 'approve_milestone',
                      )
                    }
                    options={Object.entries(ACTION_LABELS).map(([k, label]) => ({
                      value: k,
                      label,
                    }))}
                  />
                </div>

                {action === 'request_changes' && (
                  <div className="cc-field">
                    <span className="cc-label">目标角色</span>
                    <StudioSelect
                      ariaLabel="选择目标角色"
                      value={targetRole}
                      onChange={setTargetRole}
                      options={[
                        { value: 'implementer', label: '实施者' },
                        { value: 'designer', label: '设计者' },
                        { value: 'orchestrator', label: '编排者' },
                        { value: 'reviewer', label: '审查者' },
                      ]}
                    />
                  </div>
                )}

                <label className="cc-field">
                  <span className="cc-label">监督说明</span>
                  <textarea
                    className="cc-input"
                    style={{ minHeight: 78, padding: 8, resize: 'vertical' }}
                    value={summary}
                    onChange={(e) => setSummary(e.target.value)}
                    placeholder="例如：请实施者补齐响应式断点测试并复核设计稿间距…"
                  />
                </label>

                <Button
                  type="button"
                  variant="primary"
                  block
                  disabled={busy || !summary.trim()}
                  onClick={() => void handleAddNote()}
                >
                  提交监督动作
                </Button>
              </div>
            </Card>
          </div>
        </div>
      )}
    </div>
  );
}
