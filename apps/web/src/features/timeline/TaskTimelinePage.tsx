import { useCallback, useEffect, useRef, useState } from 'react';
import { tasksApi, type TaskItem, type TaskTimelineResponse } from '../../lib/api';
import { useConfirmArm } from '../../components/ui/ConfirmArm';
import { RefreshIcon } from '../../components/ui/icons';
import { Badge, Banner, Button, Card, FieldHint, StatePanel, StudioSelect } from '../../components/ui/primitives';
import { useCopyFeedback } from '../../lib/shortcuts';
import { formatUiError } from '../../lib/uiError';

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

const TIMELINE_KIND_LABELS: Record<string, string> = {
  plan: '计划',
  subtask: '子任务',
  dispatch: '派发',
  handoff: '执行器切换',
  switch: '执行器切换',
  supervisor: '监督',
  note: '监督笔记',
  approval: '审批',
  milestone: '里程碑',
  error: '异常',
  alert: '告警',
  status: '状态变更',
};

function formatTimelineTs(ts: string): { short: string; full: string } {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return { short: ts || '—', full: ts || '—' };
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hhmmss = d.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const short = sameDay
    ? hhmmss
    : `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hhmmss}`;
  return { short, full: d.toLocaleString('zh-CN', { hour12: false }) };
}

export function TaskTimelinePage({ task, onBack, onOpenSubtask }: TaskTimelinePageProps) {
  const [timeline, setTimeline] = useState<TaskTimelineResponse | null>(null);
  const [action, setAction] = useState<'post_note' | 'request_changes' | 'pause_task' | 'escalate' | 'approve_milestone'>('post_note');
  const [targetRole, setTargetRole] = useState('implementer');
  const [summary, setSummary] = useState('');
  const [loading, setLoading] = useState(true);
  const [waking, setWaking] = useState(false);
  const [submittingNote, setSubmittingNote] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadSeqRef = useRef(0);
  const backConfirm = useConfirmArm(3500);
  const dangerActionConfirm = useConfirmArm(4000);
  const copyMd = useCopyFeedback(1600);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await tasksApi.getTimeline(task.id);
      if (seq !== loadSeqRef.current) return;
      setTimeline(res);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(formatUiError(err, '加载任务时间线失败'));
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [task.id]);

  useEffect(() => {
    setTimeline(null);
    setSummary('');
    setNotice(null);
    setError(null);
    dangerActionConfirm.disarm();
    void load();
  }, [task.id, load]);

  async function handleWakeSupervisor() {
    setWaking(true);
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
      setError(formatUiError(err, '唤醒监督者失败'));
    } finally {
      setWaking(false);
    }
  }

  async function executeAddNote() {
    if (!summary.trim()) {
      setError('请输入监督笔记或纠偏内容');
      return;
    }
    setSubmittingNote(true);
    setError(null);
    setNotice(null);
    try {
      await tasksApi.addSupervisorNote(task.id, {
        action,
        summary: summary.trim(),
        targetRole: action === 'request_changes' ? targetRole : undefined,
      });
      setSummary('');
      const label = ACTION_LABELS[action] ?? action;
      setNotice(`已执行监督动作「${label}」并同步 .agents/task/supervisor.md`);
      await load();
    } catch (err) {
      setError(formatUiError(err, '写入监督笔记失败'));
    } finally {
      setSubmittingNote(false);
    }
  }

  const isDangerAction = action === 'pause_task' || action === 'escalate';
  const initialLoading = loading && !timeline;
  const refreshing = loading && Boolean(timeline);
  const pct =
    timeline && timeline.progress.totalSteps > 0
      ? Math.round((timeline.progress.completedSteps / timeline.progress.totalSteps) * 100)
      : 0;

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10, minWidth: 0, flex: '1 1 220px' }}>
          {onBack && (
            <Button
              type="button"
              size="sm"
              variant={backConfirm.armed ? 'danger' : 'ghost'}
              onClick={() => {
                if (summary.trim()) {
                  backConfirm.trigger(onBack);
                } else {
                  onBack();
                }
              }}
            >
              {backConfirm.armed ? '有未提交笔记，确认返回？' : '← 返回工作台'}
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
          <Button type="button" size="sm" disabled={loading} onClick={() => void load()}>
            <RefreshIcon size={12} className={refreshing ? 'v3-spin-icon' : ''} />
            {refreshing ? '刷新中…' : '刷新'}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="primary"
            loading={waking}
            loadingLabel="巡检中…"
            disabled={waking || submittingNote}
            onClick={() => void handleWakeSupervisor()}
          >
            立即唤醒监督者
          </Button>
        </div>
      </div>

      {error && (
        <Banner tone="error" onDismiss={() => setError(null)}>
          {error}
        </Banner>
      )}
      {notice && (
        <Banner tone="green" onDismiss={() => setNotice(null)}>
          {notice}
        </Banner>
      )}

      {initialLoading ? (
        <Card title="正在加载时间线…">
          <div style={{ fontSize: 12.5, color: 'var(--dim)' }}>汇总计划、子任务、执行器切换与监督笔记…</div>
        </Card>
      ) : !timeline ? (
        <StatePanel
          variant="error"
          title="加载任务时间线失败"
          description={error || '暂无法读取时间线数据，请稍后重试。'}
          actionLabel="重试加载"
          onAction={() => void load()}
        />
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
                  const tsInfo = formatTimelineTs(item.ts);
                  const kindLabel = TIMELINE_KIND_LABELS[item.kind] ?? item.kind;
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
                          <Badge tone={item.tone}>{kindLabel}</Badge>
                          <strong style={{ fontSize: 13, color: 'var(--ink)', overflowWrap: 'anywhere' }}>{item.title}</strong>
                        </div>
                        <span className="mono" style={{ fontSize: 11, color: 'var(--quiet)', flexShrink: 0 }} title={tsInfo.full}>
                          {tsInfo.short}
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
                <div
                  role="progressbar"
                  aria-label="任务计划完成进度"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={pct}
                  style={{ height: 8, borderRadius: 999, background: 'var(--well)', overflow: 'hidden', border: '1px solid var(--hair)' }}
                >
                  <div style={{ width: `${pct}%`, height: '100%', background: 'var(--blue)', transition: 'width 0.2s ease' }} />
                </div>
                <div style={{ fontSize: 12, color: 'var(--dim)' }}>
                  {timeline.sharedQuotaProtection.reason}
                </div>
                <details>
                  <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--blue)' }}>
                    查看 <code className="mono">.agents/task/supervisor.md</code> 精简摘要
                  </summary>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 6 }}>
                    <button
                      type="button"
                      className={`cc-mini-btn${copyMd.state === 'ok' ? ' is-ok' : copyMd.state === 'fail' ? ' is-fail' : ''}`}
                      disabled={!timeline.supervisorMarkdown?.trim()}
                      onClick={() => void copyMd.copy(timeline.supervisorMarkdown || '')}
                    >
                      {copyMd.state === 'ok' ? '已复制摘要' : copyMd.state === 'fail' ? '复制失败' : '复制摘要'}
                    </button>
                  </div>
                  {timeline.supervisorMarkdown?.trim() ? (
                    <pre className="cc-code-block" style={{ marginTop: 6, maxHeight: 220, overflowY: 'auto', whiteSpace: 'pre-wrap' }}>
                      {timeline.supervisorMarkdown}
                    </pre>
                  ) : (
                    <div style={{ marginTop: 6, fontSize: 12, color: 'var(--dim)' }}>
                      暂无 <code className="mono">supervisor.md</code> 摘要内容，唤醒监督者后自动生成。
                    </div>
                  )}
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
                    onChange={(val) => {
                      dangerActionConfirm.disarm();
                      setAction(
                        val as
                          | 'post_note'
                          | 'request_changes'
                          | 'pause_task'
                          | 'escalate'
                          | 'approve_milestone',
                      );
                    }}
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

                {isDangerAction && (
                  <FieldHint tone="warn">
                    {action === 'pause_task'
                      ? '此操作会暂停当前异常任务并中断自动派发，提交时需二次点击确认。'
                      : '此操作会将告警升级给用户并标记任务待人工介入，提交时需二次点击确认。'}
                  </FieldHint>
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
                  variant={isDangerAction ? 'danger' : 'primary'}
                  block
                  loading={submittingNote}
                  loadingLabel="提交中…"
                  disabled={submittingNote || waking || !summary.trim()}
                  onClick={() => {
                    if (isDangerAction) {
                      dangerActionConfirm.trigger(() => void executeAddNote());
                    } else {
                      void executeAddNote();
                    }
                  }}
                >
                  {dangerActionConfirm.armed
                    ? action === 'pause_task'
                      ? '再次点击确认暂停任务'
                      : '再次点击确认升级告警'
                    : isDangerAction
                      ? `执行：${ACTION_LABELS[action]}`
                      : '提交监督动作'}
                </Button>
                {!summary.trim() && <FieldHint>请输入监督笔记或干预说明后提交</FieldHint>}
              </div>
            </Card>
          </div>
        </div>
      )}
    </div>
  );
}
