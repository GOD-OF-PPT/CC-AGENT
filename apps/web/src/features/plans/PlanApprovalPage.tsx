import type { HarnessKind } from '@cc-agent/protocol';
import { useCallback, useEffect, useState } from 'react';
import {
  tasksApi,
  type PlanStepItem,
  type StandardRole,
  type TaskItem,
  type TaskPlanResponse,
} from '../../lib/api';
import { Badge, Banner, Button, Card, HarnessBadge, StudioSelect } from '../../components/ui/primitives';
import { ROLE_META } from '../board/KanbanBoardPage';

const STEP_STATUS_LABELS: Record<string, string> = {
  pending: '待派发',
  dispatched: '已派发',
  running: '运行中',
  completed: '已完成',
  failed: '失败',
};

interface PlanApprovalPageProps {
  task: TaskItem;
  onBack?: () => void;
  onOpenSubtask: (taskId: string) => void;
  onPlanChanged: () => Promise<void>;
}

export function PlanApprovalPage({
  task,
  onBack,
  onOpenSubtask,
  onPlanChanged,
}: PlanApprovalPageProps) {
  const [data, setData] = useState<TaskPlanResponse | null>(null);
  const [steps, setSteps] = useState<PlanStepItem[]>([]);
  const [depDrafts, setDepDrafts] = useState<Record<number, string>>({});
  const [feedback, setFeedback] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await tasksApi.getPlan(task.id);
      setData(res);
      const nextSteps = res.plan?.steps ?? [];
      setSteps(nextSteps);
      const drafts: Record<number, string> = {};
      nextSteps.forEach((st, idx) => {
        drafts[idx] = st.dependsOn.join(', ');
      });
      setDepDrafts(drafts);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载任务计划失败');
    } finally {
      setLoading(false);
    }
  }, [task.id]);

  useEffect(() => {
    void load();
  }, [load]);

  function parseDependsOn(raw: string, stepNo: number): number[] {
    const seen = new Set<number>();
    const out: number[] = [];
    for (const part of raw.split(/[,，\s]+/)) {
      const n = Number(part.trim());
      if (Number.isInteger(n) && n > 0 && n !== stepNo && !seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
    return out;
  }

  function updateStep(index: number, patch: Partial<PlanStepItem>) {
    setSteps((prev) => prev.map((st, idx) => (idx === index ? { ...st, ...patch } : st)));
  }

  async function handleSave() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await tasksApi.updatePlan(task.id, steps);
      setNotice('已保存计划步骤修改');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存计划失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleApprove() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await tasksApi.updatePlan(task.id, steps);
      const res = await tasksApi.approvePlan(task.id);
      setNotice(`计划已确认！已并行派发 ${res.dispatchedSubtaskIds.length} 个就绪子任务，并已唤醒编排者。`);
      await load();
      await onPlanChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : '确认派发失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleReject() {
    if (!feedback.trim()) {
      setError('请填写退回修改意见，以便编排者重拟计划');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await tasksApi.rejectPlan(task.id, feedback.trim());
      setNotice('已将修改意见发回编排者重拟计划');
      setFeedback('');
      await load();
      await onPlanChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : '退回修改失败');
    } finally {
      setBusy(false);
    }
  }

  const plan = data?.plan ?? null;
  const editable = plan?.status === 'pending_review' || plan?.status === 'rejected';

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
            <h1 style={{ margin: 0, fontSize: 18, color: 'var(--ink)' }}>经理计划确认 · {task.title}</h1>
            <p style={{ margin: '2px 0 0', fontSize: 12, color: 'var(--dim)' }}>
              审批并按需调整子任务角色、执行器与前置依赖后，系统将并行派发就绪子任务并在完成时自动唤醒编排者
            </p>
          </div>
        </div>
        {plan && (
          <Badge
            tone={
              plan.status === 'approved'
                ? 'green'
                : plan.status === 'rejected'
                  ? 'red'
                  : 'purple'
            }
          >
            {plan.status === 'pending_review'
              ? '计划待确认'
              : plan.status === 'approved'
                ? '已确认派发'
                : '已退回修改'}
          </Badge>
        )}
      </div>

      {error && <Banner tone="error">{error}</Banner>}
      {notice && <Banner tone="green">{notice}</Banner>}

      {loading ? (
        <Card title="正在加载拆解计划…">
          <div style={{ fontSize: 12.5, color: 'var(--dim)' }}>读取步骤清单与子任务依赖…</div>
        </Card>
      ) : !plan ? (
        <Card title="暂无待确认计划">
          <div style={{ fontSize: 12.5, color: 'var(--dim)' }}>
            当编排者调用平台 MCP 工具 <code className="mono">submit_plan</code> 后，拆解后的子任务计划会在此展示等待您确认。
          </div>
        </Card>
      ) : (
        <div className="cc-plan-grid">
          <div style={{ display: 'grid', gap: 10, minWidth: 0 }}>
            {steps.map((st, idx) => {
              const meta = ROLE_META[st.role] ?? ROLE_META.implementer;
              return (
                <Card
                  key={`${st.stepNo}-${idx}`}
                  title={`${String(st.stepNo).padStart(2, '0')} · ${st.title}`}
                  action={
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span className={`cc-role-avatar ${meta.className}`}>
                        {meta.short}
                      </span>
                      <Badge
                        tone={
                          st.status === 'completed'
                            ? 'green'
                            : st.status === 'failed'
                              ? 'red'
                              : st.status === 'dispatched'
                                ? 'blue'
                                : 'default'
                        }
                      >
                        {STEP_STATUS_LABELS[st.status || 'pending'] ?? st.status ?? '待派发'}
                      </Badge>
                      {st.harness && <HarnessBadge kind={st.harness} />}
                    </div>
                  }
                >
                  <div style={{ display: 'grid', gap: 8 }}>
                    <div className="cc-step-fields">
                      <label className="cc-field">
                        <span className="cc-label">步骤标题</span>
                        <input
                          className="cc-input"
                          disabled={!editable}
                          value={st.title}
                          onChange={(e) => updateStep(idx, { title: e.target.value })}
                        />
                      </label>
                      <div className="cc-field">
                        <span className="cc-label">角色</span>
                        <StudioSelect
                          ariaLabel={`步骤 ${st.stepNo} 角色`}
                          disabled={!editable}
                          value={st.role}
                          onChange={(val) => updateStep(idx, { role: val as StandardRole })}
                          options={(Object.keys(ROLE_META) as StandardRole[]).map((rk) => ({
                            value: rk,
                            label: ROLE_META[rk].label,
                          }))}
                        />
                      </div>
                      <div className="cc-field">
                        <span className="cc-label">执行器</span>
                        <StudioSelect
                          ariaLabel={`步骤 ${st.stepNo} 执行器`}
                          disabled={!editable}
                          value={st.harness || 'codex'}
                          onChange={(val) => updateStep(idx, { harness: val as HarnessKind })}
                          options={[
                            { value: 'claude', label: 'Claude Code' },
                            { value: 'codex', label: 'Codex' },
                            { value: 'droid', label: 'Factory Droid' },
                            { value: 'antigravity', label: 'Antigravity' },
                            { value: 'dsh', label: 'DeepSeek (dsh)' },
                          ]}
                        />
                      </div>
                      <label className="cc-field">
                        <span className="cc-label">模型</span>
                        <input
                          className="cc-input mono"
                          disabled={!editable}
                          value={st.model || ''}
                          onChange={(e) => updateStep(idx, { model: e.target.value })}
                        />
                      </label>
                    </div>

                    <label className="cc-field">
                      <span className="cc-label">执行目标</span>
                      <textarea
                        className="cc-input"
                        disabled={!editable}
                        style={{ minHeight: 62, padding: 8, resize: 'vertical' }}
                        value={st.goal}
                        onChange={(e) => updateStep(idx, { goal: e.target.value })}
                      />
                    </label>

                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                      <label style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, fontSize: 12, color: 'var(--dim)' }}>
                        <span>前置依赖步骤编号 (逗号分隔)：</span>
                        <input
                          className="cc-input mono"
                          disabled={!editable}
                          inputMode="text"
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          placeholder="如 1, 2"
                          style={{ width: 132 }}
                          value={depDrafts[idx] ?? st.dependsOn.join(', ')}
                          onChange={(e) => {
                            const raw = e.target.value;
                            setDepDrafts((prev) => ({ ...prev, [idx]: raw }));
                            const deps = parseDependsOn(raw, st.stepNo);
                            updateStep(idx, { dependsOn: deps });
                          }}
                          onBlur={() => {
                            const deps = parseDependsOn(depDrafts[idx] ?? '', st.stepNo);
                            updateStep(idx, { dependsOn: deps });
                            setDepDrafts((prev) => ({ ...prev, [idx]: deps.join(', ') }));
                          }}
                        />
                      </label>
                      {st.subtaskId && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          title={st.subtaskId}
                          onClick={() => onOpenSubtask(st.subtaskId!)}
                        >
                          查看子任务 {st.subtaskId.slice(0, 10)} →
                        </Button>
                      )}
                    </div>
                  </div>
                </Card>
              );
            })}
          </div>

          <div className="cc-plan-sidebar">
            <Card title="依赖与派发概览" subtitle={`共 ${steps.length} 个子任务步骤`}>
              <div style={{ display: 'grid', gap: 6, fontSize: 12, color: 'var(--text)' }}>
                <div>
                  立即并行派发：{steps.filter((s) => s.dependsOn.length === 0).length} 步
                </div>
                <div>
                  依赖等待派发：{steps.filter((s) => s.dependsOn.length > 0).length} 步
                </div>
                <div>
                  已完成步骤：{steps.filter((s) => s.status === 'completed').length} / {steps.length}
                </div>
              </div>
              {editable && (
                <div style={{ display: 'grid', gap: 8, marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--hair)' }}>
                  <Button type="button" variant="primary" block disabled={busy} onClick={() => void handleApprove()}>
                    {busy ? '正在确认并派发…' : '确认并派发'}
                  </Button>
                  <Button type="button" block disabled={busy} onClick={() => void handleSave()}>
                    仅保存修改
                  </Button>
                </div>
              )}
            </Card>

            {editable && (
              <Card title="退回修改意见">
                <div style={{ display: 'grid', gap: 8 }}>
                  <textarea
                    className="cc-input"
                    style={{ minHeight: 76, padding: 8, resize: 'vertical' }}
                    value={feedback}
                    onChange={(e) => setFeedback(e.target.value)}
                    placeholder="指出需要拆分、合并或调整执行器的步骤，编排者将自动重拟…"
                  />
                  <Button
                    type="button"
                    variant="danger"
                    size="sm"
                    disabled={busy || !feedback.trim()}
                    onClick={() => void handleReject()}
                  >
                    退回修改
                  </Button>
                </div>
              </Card>
            )}
          </div>
        </div>
      )}
      {plan && editable && (
        <div className="cc-plan-mobile-sticky-bar">
          <Button type="button" size="sm" disabled={busy} onClick={() => void handleSave()}>
            保存修改
          </Button>
          <Button type="button" variant="primary" size="sm" disabled={busy} onClick={() => void handleApprove()}>
            {busy ? '正在派发…' : '确认并派发'}
          </Button>
        </div>
      )}
    </div>
  );
}
