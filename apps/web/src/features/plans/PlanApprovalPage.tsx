import type { HarnessKind } from '@cc-agent/protocol';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  tasksApi,
  type PlanStepItem,
  type StandardRole,
  type TaskItem,
  type TaskPlanResponse,
} from '../../lib/api';
import { useConfirmArm } from '../../components/ui/ConfirmArm';
import { RefreshIcon } from '../../components/ui/icons';
import {
  Badge,
  Banner,
  Button,
  Card,
  FieldHint,
  HarnessBadge,
  StatePanel,
  StudioSelect,
} from '../../components/ui/primitives';
import { useCopyFeedback } from '../../lib/shortcuts';
import { formatUiError } from '../../lib/uiError';
import { ROLE_META } from '../board/KanbanBoardPage';

const STEP_STATUS_LABELS: Record<string, string> = {
  pending: '待派发',
  dispatched: '已派发',
  running: '运行中',
  completed: '已完成',
  failed: '失败',
};

const PLAN_STATUS_LABELS: Record<string, { label: string; tone: 'purple' | 'green' | 'red' | 'default' }> = {
  pending_review: { label: '计划待确认', tone: 'purple' },
  approved: { label: '已确认派发', tone: 'green' },
  rejected: { label: '已退回修改', tone: 'red' },
};

function findDependencyCycle(steps: PlanStepItem[]): number[] | null {
  const map = new Map<number, number[]>();
  for (const st of steps) map.set(st.stepNo, st.dependsOn);
  const state = new Map<number, 0 | 1 | 2>();
  const stack: number[] = [];

  function dfs(node: number): number[] | null {
    state.set(node, 1);
    stack.push(node);
    for (const dep of map.get(node) ?? []) {
      if (!map.has(dep)) continue;
      const depState = state.get(dep) ?? 0;
      if (depState === 1) {
        const start = stack.indexOf(dep);
        return [...stack.slice(start), dep];
      }
      if (depState === 0) {
        const cyc = dfs(dep);
        if (cyc) return cyc;
      }
    }
    stack.pop();
    state.set(node, 2);
    return null;
  }

  for (const st of steps) {
    if ((state.get(st.stepNo) ?? 0) === 0) {
      const cyc = dfs(st.stepNo);
      if (cyc) return cyc;
    }
  }
  return null;
}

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
  const [loadFailed, setLoadFailed] = useState(false);
  const [activeAction, setActiveAction] = useState<'save' | 'approve' | 'reject' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedSnapshot, setSavedSnapshot] = useState('[]');
  const [copiedSubtaskId, setCopiedSubtaskId] = useState<string | null>(null);
  const loadSeqRef = useRef(0);
  const backConfirm = useConfirmArm(3500);
  const approveConfirm = useConfirmArm(4000);
  const copyFb = useCopyFeedback(1600);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    setLoadFailed(false);
    try {
      const res = await tasksApi.getPlan(task.id);
      if (seq !== loadSeqRef.current) return;
      setData(res);
      const nextSteps = res.plan?.steps ?? [];
      setSteps(nextSteps);
      setSavedSnapshot(JSON.stringify(nextSteps));
      const drafts: Record<number, string> = {};
      nextSteps.forEach((st, idx) => {
        drafts[idx] = st.dependsOn.join(', ');
      });
      setDepDrafts(drafts);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setLoadFailed(true);
      setError(formatUiError(err, '加载任务计划失败'));
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [task.id]);

  useEffect(() => {
    setData(null);
    setSteps([]);
    setDepDrafts({});
    setFeedback('');
    setNotice(null);
    setError(null);
    setLoadFailed(false);
    setSavedSnapshot('[]');
    void load();
  }, [task.id, load]);

  const validStepNos = useMemo(() => new Set(steps.map((s) => s.stepNo)), [steps]);

  function parseDependsOn(raw: string, stepNo: number): number[] {
    const seen = new Set<number>();
    const out: number[] = [];
    for (const part of raw.split(/[,，\s]+/)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const n = Number(trimmed);
      if (Number.isInteger(n) && n > 0 && n !== stepNo && validStepNos.has(n) && !seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
    return out;
  }

  function diagnoseDepInput(raw: string, stepNo: number): string | null {
    const invalidTokens: string[] = [];
    const selfRefs: string[] = [];
    const outOfRange: string[] = [];
    for (const part of raw.split(/[,，\s]+/)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const n = Number(trimmed);
      if (!Number.isInteger(n) || n <= 0) {
        invalidTokens.push(trimmed);
      } else if (n === stepNo) {
        selfRefs.push(trimmed);
      } else if (!validStepNos.has(n)) {
        outOfRange.push(trimmed);
      }
    }
    const msgs: string[] = [];
    if (invalidTokens.length > 0) msgs.push(`忽略非数字项：${invalidTokens.join('、')}`);
    if (selfRefs.length > 0) msgs.push(`不能依赖当前步骤自身 (${stepNo})`);
    if (outOfRange.length > 0) msgs.push(`步骤编号不存在：${outOfRange.join('、')}`);
    return msgs.length > 0 ? msgs.join('；') : null;
  }

  const dependencyCycle = useMemo(() => findDependencyCycle(steps), [steps]);

  function updateStep(index: number, patch: Partial<PlanStepItem>) {
    setSteps((prev) => prev.map((st, idx) => (idx === index ? { ...st, ...patch } : st)));
  }

  const plan = data?.plan ?? null;
  const editable = plan?.status === 'pending_review' || plan?.status === 'rejected';
  const busy = activeAction !== null;
  const isDirty = editable && JSON.stringify(steps) !== savedSnapshot;
  const hasUnsavedWork = isDirty || Boolean(feedback.trim());
  const readyCount = steps.filter((s) => s.dependsOn.length === 0).length;

  async function handleSave() {
    if (dependencyCycle) {
      setError(`检测到循环依赖（${dependencyCycle.join(' → ')}），请先解除后再保存`);
      return;
    }
    setActiveAction('save');
    setError(null);
    setNotice(null);
    try {
      await tasksApi.updatePlan(task.id, steps);
      setSavedSnapshot(JSON.stringify(steps));
      setNotice('已保存计划步骤修改');
      await load();
    } catch (err) {
      setError(formatUiError(err, '保存计划失败'));
    } finally {
      setActiveAction(null);
    }
  }

  async function executeApprove() {
    if (steps.length === 0) {
      setError('当前计划没有可执行步骤，无法确认派发');
      return;
    }
    if (dependencyCycle) {
      setError(`检测到循环依赖（${dependencyCycle.join(' → ')}），请先修正前置依赖`);
      return;
    }
    setActiveAction('approve');
    setError(null);
    setNotice(null);
    try {
      await tasksApi.updatePlan(task.id, steps);
      setSavedSnapshot(JSON.stringify(steps));
    } catch (err) {
      setError(`保存步骤修改失败（尚未派发）：${formatUiError(err, '请重试')}`);
      setActiveAction(null);
      return;
    }
    try {
      const res = await tasksApi.approvePlan(task.id);
      setNotice(`计划已确认！已并行派发 ${res.dispatchedSubtaskIds.length} 个就绪子任务，并已唤醒编排者。`);
      await load();
      await onPlanChanged();
    } catch (err) {
      setError(`步骤修改已保存，但确认派发失败：${formatUiError(err, '请重试确认派发')}`);
    } finally {
      setActiveAction(null);
    }
  }

  async function handleReject() {
    if (!feedback.trim()) {
      setError('请填写退回修改意见，以便编排者重拟计划');
      return;
    }
    setActiveAction('reject');
    setError(null);
    setNotice(null);
    try {
      await tasksApi.rejectPlan(task.id, feedback.trim());
      setNotice('已将修改意见发回编排者重拟计划');
      setFeedback('');
      await load();
      await onPlanChanged();
    } catch (err) {
      setError(formatUiError(err, '退回修改失败'));
    } finally {
      setActiveAction(null);
    }
  }

  const initialLoading = loading && data === null;
  const refreshing = loading && data !== null;
  const statusMeta = plan
    ? PLAN_STATUS_LABELS[plan.status] ?? { label: plan.status, tone: 'default' as const }
    : null;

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
                if (hasUnsavedWork) {
                  backConfirm.trigger(onBack);
                } else {
                  onBack();
                }
              }}
            >
              {backConfirm.armed ? '确认放弃未保存修改并返回？' : '← 返回工作台'}
            </Button>
          )}
          <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
            <h1 style={{ margin: 0, fontSize: 18, color: 'var(--ink)' }}>经理计划确认 · {task.title}</h1>
            <p style={{ margin: '2px 0 0', fontSize: 12, color: 'var(--dim)' }}>
              审批并按需调整子任务角色、执行器与前置依赖后，系统将并行派发就绪子任务并在完成时自动唤醒编排者
            </p>
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {isDirty && <Badge tone="amber">有未保存修改</Badge>}
          {statusMeta && <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={loading || busy}
            onClick={() => void load()}
          >
            <RefreshIcon size={12} className={refreshing ? 'v3-spin-icon' : ''} />
            {refreshing ? '刷新中…' : '刷新'}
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
      {dependencyCycle && (
        <Banner tone="error">
          检测到循环依赖：{dependencyCycle.join(' → ')}，请调整前置依赖编号后再保存或派发。
        </Banner>
      )}
      {plan && !editable && statusMeta && (
        <Banner tone="info">
          当前计划状态为「{statusMeta.label}」，步骤配置仅支持只读查看。
        </Banner>
      )}

      {initialLoading ? (
        <Card title="正在加载拆解计划…">
          <div style={{ fontSize: 12.5, color: 'var(--dim)' }}>读取步骤清单与子任务依赖…</div>
        </Card>
      ) : loadFailed && !data ? (
        <StatePanel
          variant="error"
          title="加载任务计划失败"
          description={error || '网络异常或服务暂不可用，请重试。'}
          actionLabel="重试加载"
          onAction={() => void load()}
        />
      ) : !plan ? (
        <Card title="暂无待确认计划">
          <div style={{ fontSize: 12.5, color: 'var(--dim)' }}>
            当编排者调用平台 MCP 工具 <code className="mono">submit_plan</code> 后，拆解后的子任务计划会在此展示等待您确认。
          </div>
        </Card>
      ) : (
        <div className="cc-plan-grid">
          <div style={{ display: 'grid', gap: 10, minWidth: 0 }}>
            {steps.length === 0 ? (
              <StatePanel
                variant="empty"
                title="计划步骤为空"
                description="当前计划未包含任何可执行步骤，请在右侧填写修改意见退回编排者补充。"
              />
            ) : (
              steps.map((st, idx) => {
                const meta = ROLE_META[st.role] ?? ROLE_META.implementer;
                const rawDep = depDrafts[idx] ?? st.dependsOn.join(', ');
                const depWarning = editable ? diagnoseDepInput(rawDep, st.stepNo) : null;
                return (
                  <Card
                    key={`${st.stepNo}-${idx}`}
                    title={`${String(st.stepNo).padStart(2, '0')} · ${st.title}`}
                    action={
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span className={`cc-role-avatar ${meta.className}`} aria-label={meta.label} title={meta.label}>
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
                        <div style={{ display: 'grid', gap: 4 }}>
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
                              value={rawDep}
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
                          {depWarning && <FieldHint tone="error">{depWarning}</FieldHint>}
                        </div>
                        {st.subtaskId && (
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              title={st.subtaskId}
                              onClick={() => onOpenSubtask(st.subtaskId!)}
                            >
                              查看子任务 {st.subtaskId.slice(0, 10)} →
                            </Button>
                            <button
                              type="button"
                              className={`cc-mini-btn${copiedSubtaskId === st.subtaskId && copyFb.state === 'ok' ? ' is-ok' : copiedSubtaskId === st.subtaskId && copyFb.state === 'fail' ? ' is-fail' : ''}`}
                              title={`复制完整子任务 ID：${st.subtaskId}`}
                              onClick={() => {
                                setCopiedSubtaskId(st.subtaskId!);
                                void copyFb.copy(st.subtaskId!);
                              }}
                            >
                              {copiedSubtaskId === st.subtaskId && copyFb.state === 'ok'
                                ? '已复制 ID'
                                : copiedSubtaskId === st.subtaskId && copyFb.state === 'fail'
                                  ? '复制失败'
                                  : '复制 ID'}
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  </Card>
                );
              })
            )}
          </div>

          <div className="cc-plan-sidebar">
            <Card title="依赖与派发概览" subtitle={`共 ${steps.length} 个子任务步骤`}>
              <div style={{ display: 'grid', gap: 6, fontSize: 12, color: 'var(--text)' }}>
                <div>立即并行派发：{readyCount} 步</div>
                <div>依赖等待派发：{steps.length - readyCount} 步</div>
                <div>
                  已完成步骤：{steps.filter((s) => s.status === 'completed').length} / {steps.length}
                </div>
              </div>
              {editable && (
                <div style={{ display: 'grid', gap: 8, marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--hair)' }}>
                  <Button
                    type="button"
                    variant="primary"
                    block
                    loading={activeAction === 'approve'}
                    loadingLabel="正在确认并派发…"
                    disabled={busy || steps.length === 0 || Boolean(dependencyCycle)}
                    onClick={() => approveConfirm.trigger(() => void executeApprove())}
                  >
                    {approveConfirm.armed
                      ? `再次点击确认派发 ${readyCount} 个就绪子任务`
                      : '确认并派发'}
                  </Button>
                  {steps.length === 0 && <FieldHint>暂无步骤，无法派发</FieldHint>}
                  <Button
                    type="button"
                    block
                    loading={activeAction === 'save'}
                    loadingLabel="保存中…"
                    disabled={busy || Boolean(dependencyCycle)}
                    onClick={() => void handleSave()}
                  >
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
                    loading={activeAction === 'reject'}
                    loadingLabel="退回中…"
                    disabled={busy || !feedback.trim()}
                    onClick={() => void handleReject()}
                  >
                    退回修改
                  </Button>
                  {!feedback.trim() && <FieldHint>填写具体修改意见后即可退回编排者重拟</FieldHint>}
                </div>
              </Card>
            )}
          </div>
        </div>
      )}
      {plan && editable && (
        <div className="cc-plan-mobile-sticky-bar">
          <span
            style={{
              fontSize: 11.5,
              color: dependencyCycle ? 'var(--red)' : isDirty ? 'var(--amber)' : 'var(--dim)',
              marginRight: 'auto',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {dependencyCycle ? '存在循环依赖' : isDirty ? '有未保存修改' : `可立即派发 ${readyCount} 步`}
          </span>
          <Button
            type="button"
            size="sm"
            loading={activeAction === 'save'}
            loadingLabel="保存中…"
            disabled={busy || Boolean(dependencyCycle)}
            onClick={() => void handleSave()}
          >
            保存修改
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            loading={activeAction === 'approve'}
            loadingLabel="正在派发…"
            disabled={busy || steps.length === 0 || Boolean(dependencyCycle)}
            onClick={() => approveConfirm.trigger(() => void executeApprove())}
          >
            {approveConfirm.armed ? `确认派发(${readyCount})` : '确认并派发'}
          </Button>
        </div>
      )}
    </div>
  );
}
