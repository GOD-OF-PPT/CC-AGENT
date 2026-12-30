import type { HarnessKind } from '@cc-agent/protocol';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError,
  modelsApi,
  modelChannelsApi,
  type ModelChannelItem,
  type StoredHarnessCatalogItem,
  tasksApi,
  type PlanStepItem,
  type StandardRole,
  type TaskItem,
  type TaskPlanResponse,
} from '../../lib/api';
import { resolveChannelModels, resolveHarnessModels } from '../../lib/modelCatalog';
import { useKeyedConfirmArm } from '../../components/ui/ConfirmArm';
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
  onUnsavedDraftChange?: (dirty: boolean) => void;
  onBusyChange?: (busy: boolean) => void;
  discardPromptOpen?: boolean;
}

// A retry resumes at the failed request, including reads after a successful write.
const actionErrors = {
  load: '加载任务计划失败',
  save: '保存计划失败',
  approve: '保存步骤修改失败（尚未派发）',
  dispatch: '步骤修改已保存，但确认派发失败',
  reject: '退回修改失败',
  reload: '步骤已保存，刷新计划失败',
  sync: '审批已提交，刷新计划失败',
  notify: '审批已提交，刷新工作台失败',
};
type PlanAction = keyof typeof actionErrors;

export function PlanApprovalPage(props: PlanApprovalPageProps) {
  return <TaskPlanApproval key={props.task.id} {...props} />;
}

function TaskPlanApproval({
  task,
  onBack,
  onOpenSubtask,
  onPlanChanged,
  onUnsavedDraftChange,
  onBusyChange,
  discardPromptOpen,
}: PlanApprovalPageProps) {
  const [data, setData] = useState<TaskPlanResponse | null>(null);
  const [steps, setSteps] = useState<PlanStepItem[]>([]);
  const [depDrafts, setDepDrafts] = useState<string[]>([]);
  const version = useRef('');
  const feedbackRef = useRef<HTMLTextAreaElement>(null);
  const [catalogs, setCatalogs] = useState<StoredHarnessCatalogItem[]>([]);
  const [channels, setChannels] = useState<ModelChannelItem[]>([]);
  useEffect(() => {
    let live = true;
    void modelsApi.list(task.hostId).then(({ items }) => {
      if (live) setCatalogs(items.filter(c => c.hostId === task.hostId));
    }).catch(() => {});
    void modelChannelsApi.list().then(({ items }) => {
      if (live) setChannels(items.filter(c => c.enabled));
    }).catch(() => {});
    return () => { live = false; };
  }, [task.hostId]);
  const [feedback, setFeedback] = useState('');
  const [activeAction, setActiveAction] = useState<PlanAction | null>(null);
  const [showLoading, setShowLoading] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<{ message: string; retry: PlanAction } | null>(null);
  const [copiedSubtaskId, setCopiedSubtaskId] = useState<string | null>(null);
  const inFlightActionRef = useRef<symbol | null>(null);
  const callbacks = useRef({ onPlanChanged, onUnsavedDraftChange, onBusyChange });
  callbacks.current = { onPlanChanged, onUnsavedDraftChange, onBusyChange };
  const confirm = useKeyedConfirmArm(4000);
  const { disarm } = confirm;
  const copyFb = useCopyFeedback(1600);

  useLayoutEffect(() => () => {
    inFlightActionRef.current = null;
    callbacks.current.onBusyChange?.(false);
    callbacks.current.onUnsavedDraftChange?.(false);
  }, []);

  const runAction = useCallback(async (action: PlanAction, draft?: { steps: PlanStepItem[]; feedback: string }) => {
    if (inFlightActionRef.current) return;
    const request = Symbol(action);
    inFlightActionRef.current = request;
    callbacks.current.onBusyChange?.(true);
    setActiveAction(action);
    setError(null);
    if (action !== 'reload' && action !== 'sync' && action !== 'notify') setNotice(null);
    const timer = window.setTimeout(() => {
      if (inFlightActionRef.current === request) setShowLoading(true);
    }, 150);

    let phase = action;
    try {
      if (draft && (action === 'save' || action === 'approve')) {
        const saved = await tasksApi.updatePlan(task.id, draft.steps, version.current);
        if (inFlightActionRef.current !== request) return;
        version.current = saved.updatedAt ?? version.current;
        setData((prev) => prev?.plan ? { ...prev, plan: {
          ...prev.plan, updatedAt: version.current, steps: draft.steps,
        } } : prev);
        if (action === 'save') setNotice('已保存计划步骤修改');
        phase = action === 'save' ? 'reload' : 'dispatch';
      }
      if (phase === 'dispatch') {
        const res = await tasksApi.approvePlan(task.id, version.current);
        if (inFlightActionRef.current !== request) return;
        setNotice(res.dispatchFailedSteps?.length
          ? `步骤 ${res.dispatchFailedSteps.join("、")} 派发失败，可在计划中重试。`
          : `计划已确认！已并行派发 ${res.dispatchedSubtaskIds.length} 个就绪子任务，并已唤醒编排者。`);
        phase = 'sync';
      }
      if (phase === 'reject' && draft) {
        await tasksApi.rejectPlan(task.id, draft.feedback.trim(), version.current);
        if (inFlightActionRef.current !== request) return;
        setNotice('已将修改意见发回编排者重拟计划');
        phase = 'sync';
      }
      if (phase === 'load' || phase === 'reload' || phase === 'sync') {
        const res = await tasksApi.getPlan(task.id);
        if (inFlightActionRef.current !== request) return;
        const changed = version.current !== res.plan?.updatedAt;
        version.current = res.plan?.updatedAt ?? '';
        const nextSteps = res.plan?.steps ?? [];
        setData(res);
        setSteps(nextSteps);
        setDepDrafts(nextSteps.map((st) => st.dependsOn.join(', ')));
        if (changed) disarm();
        if (phase !== 'reload') setFeedback('');
        if (phase === 'sync') phase = 'notify';
      }
      if (phase === 'notify') await callbacks.current.onPlanChanged();
    } catch (err) {
      if (inFlightActionRef.current !== request) return;
      if (err instanceof ApiError && err.status === 409) {
        setError({ message: '计划已变更，刷新后核对新版步骤再操作。', retry: 'load' });
        return;
      }
      const reason = formatUiError(err, '请重试');
      setError({ message: `${actionErrors[phase]}：${reason}`, retry: phase });
    } finally {
      window.clearTimeout(timer);
      if (inFlightActionRef.current === request) {
        inFlightActionRef.current = null;
        setActiveAction(null);
        setShowLoading(false);
        callbacks.current.onBusyChange?.(false);
      }
    }
  }, [task.id]);

  useLayoutEffect(() => {
    void runAction('load');
  }, [runAction]);

  // Revisions can arrive while this modal stays mounted on the same task.
  useEffect(() => {
    if (!(data?.plan?.status === 'rejected' || data?.plan?.status === 'approved') || discardPromptOpen) return;
    const timer = window.setInterval(() => {
      if (!inFlightActionRef.current) void tasksApi.getPlan(task.id).then(res => {
        if (res.plan?.updatedAt !== version.current && !inFlightActionRef.current) void runAction('load');
      }).catch(() => {});
    }, 4000);
    return () => window.clearInterval(timer);
  }, [data?.plan?.status, discardPromptOpen, runAction, task.id]);

  useLayoutEffect(() => {
    if (discardPromptOpen) disarm();
  }, [discardPromptOpen, disarm]);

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
    const seen = new Set<number>();
    for (const part of raw.split(/[,，\s]+/)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const n = Number(trimmed);
      if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(n) || seen.has(n) || n <= 0) {
        invalidTokens.push(trimmed);
      } else if (n === stepNo) {
        selfRefs.push(trimmed);
      } else if (!validStepNos.has(n)) {
        outOfRange.push(trimmed);
      }
      seen.add(n);
    }
    const msgs: string[] = [];
    if (invalidTokens.length > 0) msgs.push(`编号非法或重复：${invalidTokens.join('、')}`);
    if (selfRefs.length > 0) msgs.push(`不能依赖当前步骤自身 (${stepNo})`);
    if (outOfRange.length > 0) msgs.push(`步骤编号不存在：${outOfRange.join('、')}`);
    return msgs.length > 0 ? msgs.join('；') : null;
  }

  const dependencyCycle = useMemo(() => findDependencyCycle(steps), [steps]);

  function beginEdit() {
    if (inFlightActionRef.current) return false;
    disarm();
    // A new edit invalidates permission to replace the previous draft or dispatch it.
    if (error?.retry === 'load' || error?.retry === 'reload' || error?.retry === 'dispatch' || error?.retry === 'approve') {
      setError(null);
    }
    return true;
  }

  function updateStep(index: number, patch: Partial<PlanStepItem>, rawDependency?: string) {
    if (!beginEdit()) return;
    if (rawDependency !== undefined) {
      setDepDrafts((prev) => prev.map((raw, idx) => idx === index ? rawDependency : raw));
    }
    setSteps((prev) => prev.map((st, idx) => (idx === index ? { ...st, ...patch } : st)));
  }

  const plan = data?.plan ?? null;
  const editable = plan?.status === 'pending_review';
  const invalidSteps = validStepNos.size !== steps.length || steps.some((s, idx) =>
    !Number.isSafeInteger(s.stepNo) || s.stepNo <= 0 ||
    diagnoseDepInput(depDrafts[idx] ?? s.dependsOn.join(', '), s.stepNo) !== null);
  const busy = activeAction !== null;
  const locked = busy || (error?.retry === 'load' && Boolean(data)) || error?.retry === 'sync' || discardPromptOpen;
  const isDirty = editable && (
    JSON.stringify(steps) !== JSON.stringify(plan.steps) ||
    plan.steps.some((st, idx) => depDrafts[idx] !== st.dependsOn.join(', '))
  );
  const hasUnsavedWork = isDirty || feedback.length > 0;
  const readyCount = steps.filter((s) => s.dependsOn.length === 0).length;
  const canSubmitSteps = editable && !locked && steps.length > 0 && !dependencyCycle && !invalidSteps;
  const canReject = editable && !locked && Boolean(feedback.trim());

  useLayoutEffect(() => {
    onUnsavedDraftChange?.(hasUnsavedWork);
  }, [hasUnsavedWork, onUnsavedDraftChange]);

  function submit(action: PlanAction) {
    if (inFlightActionRef.current) return;
    if ((action === 'save' || action === 'approve' || action === 'dispatch') && !canSubmitSteps) return;
    if (action === 'reject' && !canReject) return;
    disarm();
    void runAction(action, { steps, feedback });
  }

  function requestDiscard(key: string, proceed: () => void) {
    if (inFlightActionRef.current) return;
    if (hasUnsavedWork) confirm.trigger(key, proceed);
    else proceed();
  }

  function requestApprove() {
    if (!inFlightActionRef.current && canSubmitSteps) {
      confirm.trigger('approve', () => submit(error?.retry === 'dispatch' ? 'dispatch' : 'approve'));
    }
  }

  const approveArmed = confirm.armedKey === 'approve';
  const saving = showLoading && activeAction === 'save';
  const approving = showLoading && (activeAction === 'approve' || activeAction === 'dispatch');
  const refreshing = showLoading && (activeAction === 'load' || activeAction === 'reload' || activeAction === 'sync');
  const statusMeta = plan
    ? PLAN_STATUS_LABELS[plan.status] ?? { label: plan.status, tone: 'default' as const }
    : null;

  return (
    <div aria-busy={showLoading} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14, overflowWrap: 'anywhere' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10, minWidth: 0, flex: '1 1 220px' }}>
          {onBack && (
            <Button
              type="button"
              size="sm"
              variant={confirm.armedKey === 'back' ? 'danger' : 'ghost'}
              disabled={busy || discardPromptOpen}
              style={{ whiteSpace: 'normal', height: 'auto', minHeight: 27, maxWidth: '100%' }}
              onClick={() => requestDiscard('back', onBack)}
            >
              {confirm.armedKey === 'back' ? '确认放弃未保存修改并返回？' : '← 返回工作台'}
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
          {hasUnsavedWork && <Badge tone="amber">有未保存修改</Badge>}
          {statusMeta && <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>}
          <Button
            type="button"
            size="sm"
            variant={confirm.armedKey === 'refresh' ? 'danger' : 'ghost'}
            disabled={locked}
            style={{ whiteSpace: 'normal', height: 'auto', minHeight: 27, maxWidth: '100%' }}
            onClick={() => requestDiscard('refresh', () => submit('load'))}
          >
            <RefreshIcon size={12} className={refreshing ? 'v3-spin-icon' : ''} />
            {refreshing ? '刷新中…' : confirm.armedKey === 'refresh' ? '确认放弃未保存修改并刷新？' : '刷新'}
          </Button>
        </div>
      </div>

      {error && data && (
        <Banner
          tone="error"
          onDismiss={error.retry === 'sync' ? undefined : () => setError(null)}
          action={<Button type="button" size="sm" disabled={busy || discardPromptOpen} onClick={() => submit(error.retry)}>重试</Button>}
        >
          {error.message}
        </Banner>
      )}
      {showLoading && activeAction === 'notify' && <Banner>正在刷新工作台…</Banner>}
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
      {invalidSteps && <Banner tone="error">请修正重复或非法的步骤编号和前置依赖后再保存或派发。</Banner>}
      {plan?.status === 'approved' && steps.some(s => s.dispatchError || s.status === 'dispatching' ||
        (s.status === 'pending' && s.dependsOn.every(d => steps.some(dep => dep.stepNo === d && dep.status === 'completed')))) && (
        <Banner tone="error" action={
          <Button type="button" size="sm" disabled={locked} onClick={() => void runAction('dispatch')}>重试未派发步骤</Button>
        }>
          {steps.filter(s => s.dispatchError).map(s => '步骤 ' + s.stepNo + '：' + s.dispatchError).join('；') || '派发回执待确认，请刷新查看进度。'}
        </Banner>
      )}
      {plan && !editable && statusMeta && (
        <Banner tone="info">
          当前计划状态为「{statusMeta.label}」，步骤配置仅支持只读查看。
        </Banner>
      )}

      {!data ? (
        error ? (
          <StatePanel
            variant="error"
            title="加载任务计划失败"
            description={error.message}
            actionLabel="重试加载"
            onAction={() => submit('load')}
          />
        ) : showLoading ? (
          <Card title="正在加载拆解计划…">
            <div style={{ fontSize: 12.5, color: 'var(--dim)' }}>读取步骤清单与子任务依赖…</div>
          </Card>
        ) : null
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
                description={editable ? '当前计划未包含任何可执行步骤，请填写修改意见退回编排者补充。' : '当前计划没有可执行步骤。'}
              />
            ) : (
              steps.map((st, idx) => {
                const meta = ROLE_META[st.role] ?? ROLE_META.implementer;
                const rawDep = depDrafts[idx] ?? st.dependsOn.join(', ');
                const depWarning = editable ? diagnoseDepInput(rawDep, st.stepNo) : null;
                const subtaskKey = `subtask:${st.subtaskId}`;
                const harness = st.harness ?? 'codex';
                const channel = channels.find(c => c.id === st.channelId && c.carrierHarness === harness);
                const catalog = st.channelId
                  ? resolveChannelModels(channel ?? null, undefined, catalogs, task.hostId)
                  : resolveHarnessModels(catalogs, task.hostId, harness);
                const modelList = `plan-models-${task.id}-${idx}`;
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
                    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
                      <div className="cc-step-fields">
                        <label className="cc-field">
                          <span className="cc-label">步骤标题</span>
                          <input
                            className="cc-input"
                            disabled={!editable || locked}
                            value={st.title}
                            onChange={(e) => updateStep(idx, { title: e.target.value })}
                          />
                        </label>
                        <div className="cc-field">
                          <span className="cc-label">角色</span>
                          <StudioSelect
                            ariaLabel={`步骤 ${st.stepNo} 角色`}
                            disabled={!editable || locked}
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
                            disabled={!editable || locked}
                            value={st.harness || 'codex'}
                            onChange={(val) => {
                              const next = val as HarnessKind;
                              if (next === harness) return;
                              const defaults = resolveHarnessModels(catalogs, task.hostId, next);
                              updateStep(idx, { harness: next, channelId: null, model: defaults.defaultModel, effort: defaults.defaultEffort });
                            }}
                            options={[
                              { value: 'claude', label: 'Claude Code' },
                              { value: 'codex', label: 'Codex' },
                              { value: 'droid', label: 'Factory Droid' },
                              { value: 'antigravity', label: 'Antigravity' },
                              { value: 'dsh', label: 'DeepSeek (dsh)' },
                            ]}
                          />
                        </div>
                        <div className="cc-field">
                          <span className="cc-label">渠道</span>
                          <StudioSelect
                            ariaLabel={`步骤 ${st.stepNo} 渠道`}
                            disabled={!editable || locked}
                            value={st.channelId || 'native'}
                            options={[
                              { value: 'native', label: '原生订阅' },
                              ...channels.filter(c => c.carrierHarness === harness).map(c => ({ value: c.id, label: c.name })),
                            ]}
                            onChange={val => {
                              const selected = channels.find(c => c.id === val && c.carrierHarness === harness);
                              const next = selected
                                ? resolveChannelModels(selected, undefined, catalogs, task.hostId)
                                : resolveHarnessModels(catalogs, task.hostId, harness);
                              updateStep(idx, { channelId: selected?.id ?? null, model: next.defaultModel, effort: next.defaultEffort });
                            }}
                          />
                        </div>
                        <label className="cc-field">
                          <span className="cc-label">模型</span>
                          <input
                            className="cc-input mono"
                            disabled={!editable || locked}
                            list={modelList}
                            placeholder={catalog.defaultModel || '输入或选择模型'}
                            value={st.model || ''}
                            onChange={(e) => updateStep(idx, { model: e.target.value, effort: undefined })}
                          />
                          <datalist id={modelList}>
                            {catalog.models.map(m => <option key={m.id} value={m.id}>{m.displayName}</option>)}
                          </datalist>
                        </label>
                      </div>

                      <label className="cc-field">
                        <span className="cc-label">执行目标</span>
                        <textarea
                          className="cc-input"
                          disabled={!editable || locked}
                          style={{ minHeight: 62, padding: 8, resize: 'vertical' }}
                          value={st.goal}
                          onChange={(e) => updateStep(idx, { goal: e.target.value })}
                        />
                      </label>

                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', minWidth: 0, gap: 4 }}>
                          <label style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, fontSize: 12, color: 'var(--dim)' }}>
                            <span>前置依赖步骤编号 (逗号分隔)：</span>
                            <input
                              className="cc-input mono"
                              disabled={!editable || locked}
                              inputMode="text"
                              autoCapitalize="none"
                              autoCorrect="off"
                              spellCheck={false}
                              placeholder="如 1, 2"
                              style={{ width: 132, maxWidth: '100%' }}
                              value={rawDep}
                              onChange={(e) => {
                                const raw = e.target.value;
                                updateStep(idx, { dependsOn: parseDependsOn(raw, st.stepNo) }, raw);
                              }}

                            />
                          </label>
                          {depWarning && <FieldHint tone="error">{depWarning}</FieldHint>}
                        </div>
                        {st.subtaskId && (
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
                            <Button
                              type="button"
                              size="sm"
                              variant={confirm.armedKey === subtaskKey ? 'danger' : 'ghost'}
                              disabled={busy || discardPromptOpen}
                              title={st.subtaskId}
                              style={{ whiteSpace: 'normal', height: 'auto', minHeight: 27, minWidth: 0 }}
                              onClick={() => requestDiscard(subtaskKey, () => onOpenSubtask(st.subtaskId!))}
                            >
                              {confirm.armedKey === subtaskKey
                                ? '确认放弃未保存修改并查看子任务？'
                                : `查看子任务 ${st.subtaskId.slice(0, 10)} →`}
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
                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8, marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--hair)' }}>
                  <Button
                    type="button"
                    variant="primary"
                    block
                    loading={approving}
                    loadingLabel="正在确认并派发…"
                    disabled={!canSubmitSteps}
                    onClick={requestApprove}
                  >
                    {approveArmed
                      ? `再次点击确认派发 ${readyCount} 个就绪子任务`
                      : '确认并派发'}
                  </Button>
                  {steps.length === 0 && <FieldHint>暂无步骤，无法派发</FieldHint>}
                  <Button
                    type="button"
                    block
                    loading={saving}
                    loadingLabel="保存中…"
                    disabled={!canSubmitSteps}
                    onClick={() => submit('save')}
                  >
                    仅保存修改
                  </Button>
                </div>
              )}
            </Card>

            {editable && (
              <Card title="退回修改意见">
                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
                  <textarea
                    ref={feedbackRef}
                    className="cc-input"
                    style={{ minHeight: 76, padding: 8, resize: 'vertical' }}
                    disabled={locked}
                    value={feedback}
                    onChange={(e) => {
                      if (beginEdit()) setFeedback(e.target.value);
                    }}
                    placeholder="指出需要拆分、合并或调整执行器的步骤，编排者将自动重拟…"
                  />
                  <Button
                    type="button"
                    variant="danger"
                    size="sm"
                    loading={showLoading && activeAction === 'reject'}
                    loadingLabel="退回中…"
                    disabled={!canReject}
                    onClick={() => submit('reject')}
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
        <div className="cc-plan-mobile-sticky-bar" style={{ flexWrap: 'wrap' }}>
          <span
            style={{
              fontSize: 11.5,
              color: dependencyCycle ? 'var(--red)' : hasUnsavedWork ? 'var(--amber)' : 'var(--dim)',
              flex: '1 1 64px',
              minWidth: 0,
              marginRight: 'auto',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {steps.length === 0 ? '暂无步骤' : invalidSteps ? '依赖编号有误' : dependencyCycle ? '存在循环依赖' : hasUnsavedWork ? '有未保存修改' : `可立即派发 ${readyCount} 步`}
          </span>
          <Button type="button" size="sm" disabled={locked} onClick={() => {
            feedbackRef.current?.scrollIntoView?.({ block: 'center' });
            feedbackRef.current?.focus();
          }}>退回意见</Button>
          <Button
            type="button"
            size="sm"
            loading={saving}
            loadingLabel="保存中…"
            disabled={!canSubmitSteps}
            style={{ minWidth: 0, padding: '6px 4px', whiteSpace: 'normal', height: 'auto' }}
            onClick={() => submit('save')}
          >
            保存修改
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            loading={approving}
            loadingLabel="正在派发…"
            disabled={!canSubmitSteps}
            style={{ minWidth: 0, padding: '6px 4px', whiteSpace: 'normal', height: 'auto' }}
            onClick={requestApprove}
          >
            {approveArmed ? `确认派发(${readyCount})` : '确认并派发'}
          </Button>
        </div>
      )}
    </div>
  );
}
