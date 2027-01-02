import { useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { WorkflowRunItem, WorkflowStepRunSummary } from '../../../lib/api';
import {
  ArrowRightIcon,
  CheckIcon,
  ClockIcon,
  CloseIcon,
  PlayIcon,
  RefreshIcon,
  SlidersIcon,
  StopSquareIcon,
} from '../../../components/ui/icons';
import { Badge, Button, StatePanel } from '../../../components/ui/primitives';
import { workflowFixtureProjects } from './workflowFixtureData';
import { runsNoErrorDataset, runsReadyDataset, runsStressDataset } from './workflowRunsFixtureData';

type RunFilterKey = 'all' | 'active' | 'completed' | 'ended_error';

const REVIEW_REASONS: Record<string, string> = {
  INVALID_VERDICT: '缺少明确裁决',
  NEEDS_CHANGES: '需要修改',
  MAX_LOOPS_REACHED: '达到循环上限',
  SAFETY_LIMIT: '达到自动执行保护上限',
};

const VERDICT_LABELS: Record<string, string> = {
  PASS: '通过',
  MANUAL_PASS: '人工放行',
  EMPTY_OUTPUT: '输出为空',
  ARTIFACT_WRITE_FAILED: '产物写入失败',
  QUOTA_EXHAUSTED: '额度耗尽',
  INTERRUPTED: '连接中断',
  SWITCH_FAILED: '切换失败',
  START_FAILED: '启动失败',
  NEEDS_OPTIMIZATION: '待优化',
  INFRA_ERROR: '环境异常',
  HEALTHY_NOOP: '无需改动',
  REWORK_LIMIT: '达返工上限',
  NO_CHANGES: '无改动',
  ...REVIEW_REASONS,
};

const MACHINE_TOKEN_RE =
  /command_error:|\b(?:NEEDS_OPTIMIZATION|INFRA_ERROR|HEALTHY_NOOP|REWORK_LIMIT|NO_CHANGES)\b|\bTOUCHED_\d+_FILES\b|\b[a-z_]+:MEGA_\d+\b|\ballowedFiles\b|cc-ckpt-\d+/i;

function translateStepVerdict(verdict?: string | null): { label: string; tone: 'pass' | 'warn' | 'err' } | null {
  if (!verdict) return null;
  const known = VERDICT_LABELS[verdict];
  let label = known;
  if (!label) {
    if (/^TOUCHED_\d+_FILES$/i.test(verdict)) label = '改动文件过多';
    else if (/MEGA_\d+/i.test(verdict)) label = '边界异常';
    else if (/^[A-Z0-9_:-]+$/.test(verdict)) label = '待确认异常';
    else label = verdict;
  }
  const tone: 'pass' | 'warn' | 'err' =
    verdict === 'PASS' || verdict === 'MANUAL_PASS' || verdict === 'HEALTHY_NOOP'
      ? 'pass'
      : verdict === 'INFRA_ERROR' || verdict === 'ARTIFACT_WRITE_FAILED' || verdict === 'START_FAILED'
        ? 'err'
        : 'warn';
  return { label, tone };
}

function formatRunStatusLabel(run: WorkflowRunItem): string {
  if (run.status !== 'paused') {
    if (run.status === 'completed' && run.steps?.some((s) => s.verdict === 'MANUAL_PASS')) {
      return '已完成（人工放行）';
    }
    const map: Record<string, string> = {
      queued: '排队中',
      running: '运行中',
      completed: '已完成',
      failed: '执行失败',
      cancelled: '已终止',
    };
    return map[run.status] ?? run.status;
  }
  const latestPaused = [...(run.steps ?? [])].reverse().find((s) => s.status === 'paused');
  if (latestPaused?.verdict && REVIEW_REASONS[latestPaused.verdict]) {
    return `待复核 · ${REVIEW_REASONS[latestPaused.verdict]}`;
  }
  const v = translateStepVerdict(latestPaused?.verdict);
  return v ? `已暂停 · ${v.label}` : '已暂停';
}

function sanitizeRunHeadline(
  rawTitle: string | null | undefined,
  workflowName: string,
): { headline: string; hasRawDiagnostic: boolean; diagnosticSummary: string | null; rawText: string } {
  const raw = (rawTitle || workflowName).trim();
  if (!MACHINE_TOKEN_RE.test(raw)) {
    return {
      headline: raw,
      hasRawDiagnostic: false,
      diagnosticSummary: null,
      rawText: raw,
    };
  }
  const prefixToken = raw.split('·')[0]?.trim() ?? '';
  const translated = translateStepVerdict(prefixToken)?.label;
  let summary = '执行过程中触发环境或校验异常，原始诊断已折叠';
  if (/allowedFiles|cc-ckpt-/i.test(raw)) {
    summary = '存在白名单外改动或验证器环境异常（工作树已保留待复验）';
  } else if (/command_error:/i.test(raw)) {
    summary = '测试或验证命令执行失败，原始输出已收折';
  }
  const headline = translated ? `${workflowName}（${translated}）` : `${workflowName} · 诊断待复核`;
  return {
    headline,
    hasRawDiagnostic: true,
    diagnosticSummary: summary,
    rawText: raw,
  };
}

function canRetryRun(run: WorkflowRunItem): boolean {
  const last = run.steps?.[run.steps.length - 1];
  return last?.verdict !== 'SAFETY_LIMIT' && last?.verdict !== 'MAX_LOOPS_REACHED';
}

function needsManualApproval(run: WorkflowRunItem): WorkflowStepRunSummary | null {
  const last = run.steps?.[run.steps.length - 1];
  if (run.status === 'paused' && last?.status === 'paused' && last.verdict && REVIEW_REASONS[last.verdict]) {
    return last;
  }
  return null;
}

function formatShortTime(iso: string): string {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  return m ? `${m[2]}-${m[3]} ${m[4]}:${m[5]}` : iso;
}

function formatDuration(startedAt: string, endedAt: string | null): string {
  const start = Date.parse(startedAt);
  const end = endedAt ? Date.parse(endedAt) : Date.parse('2026-12-30T10:00:00Z');
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return '进行中';
  const mins = Math.max(1, Math.round((end - start) / 60000));
  if (mins < 60) return `${mins} 分钟`;
  const h = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${h}h ${rem}m` : `${h}h`;
}

function shortenModel(model: string): string {
  if (model.length <= 28) return model;
  return `${model.slice(0, 24)}…`;
}

function basenameOf(p: string): string {
  const idx = p.lastIndexOf('/');
  return idx >= 0 ? p.slice(idx + 1) : p;
}

function statusBucket(status: string): 'running' | 'paused' | 'completed' | 'failed' | 'cancelled' {
  if (status === 'running' || status === 'queued') return 'running';
  if (status === 'paused') return 'paused';
  if (status === 'completed') return 'completed';
  if (status === 'failed') return 'failed';
  return 'cancelled';
}

function statusBadgeTone(status: string): 'blue' | 'amber' | 'green' | 'red' | 'default' {
  if (status === 'running' || status === 'queued') return 'blue';
  if (status === 'paused') return 'amber';
  if (status === 'completed') return 'green';
  if (status === 'failed') return 'red';
  return 'default';
}

const PAGE_SIZE = 12;

export interface WorkflowRunsABProposalProps {
  variant: 'a' | 'b';
  dataset: 'ready' | 'stress' | 'no-error' | 'empty';
  initialFilter?: RunFilterKey;
}

export function WorkflowRunsABProposal({
  variant,
  dataset,
  initialFilter = 'all',
}: WorkflowRunsABProposalProps) {
  const runs = useMemo<WorkflowRunItem[]>(() => {
    if (dataset === 'empty') return [];
    if (dataset === 'no-error') return runsNoErrorDataset;
    if (dataset === 'stress') return runsStressDataset;
    return runsReadyDataset;
  }, [dataset]);

  const [runFilter, setRunFilter] = useState<RunFilterKey>(initialFilter);
  const [showAll, setShowAll] = useState(false);
  const [armedCancelId, setArmedCancelId] = useState<string | null>(null);
  const [armedApproveId, setArmedApproveId] = useState<string | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const filterTabsRef = useRef<HTMLDivElement | null>(null);

  const activeRuns = useMemo(
    () => runs.filter((r) => r.status === 'running' || r.status === 'queued' || r.status === 'paused'),
    [runs],
  );
  const runningCount = useMemo(
    () => runs.filter((r) => r.status === 'running' || r.status === 'queued').length,
    [runs],
  );
  const pausedCount = useMemo(() => runs.filter((r) => r.status === 'paused').length, [runs]);
  const completedCount = useMemo(() => runs.filter((r) => r.status === 'completed').length, [runs]);
  const errorCount = useMemo(
    () => runs.filter((r) => r.status === 'failed' || r.status === 'cancelled').length,
    [runs],
  );

  // Prioritize active/paused runs at the top so strict 12-item pagination never hides live runs or blows past 20
  const filteredRuns = useMemo(() => {
    const base =
      runFilter === 'active'
        ? activeRuns
        : runFilter === 'completed'
          ? runs.filter((r) => r.status === 'completed')
          : runFilter === 'ended_error'
            ? runs.filter((r) => r.status === 'failed' || r.status === 'cancelled')
            : runs;
    return [...base].sort((a, b) => {
      const rank = (s: string) => (s === 'paused' ? 0 : s === 'running' || s === 'queued' ? 1 : 2);
      const diff = rank(a.status) - rank(b.status);
      return diff !== 0 ? diff : b.startedAt.localeCompare(a.startedAt);
    });
  }, [runs, activeRuns, runFilter]);

  const visibleRuns = showAll ? filteredRuns : filteredRuns.slice(0, PAGE_SIZE);
  const selectedRun = useMemo(
    () => filteredRuns.find((r) => r.id === selectedRunId) ?? filteredRuns[0] ?? null,
    [filteredRuns, selectedRunId],
  );

  const projectMap = useMemo(
    () => new Map(workflowFixtureProjects.map((p) => [p.id, p.name])),
    [],
  );

  const handleFilterKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const tabs = filterTabsRef.current
      ? Array.from(filterTabsRef.current.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      : [];
    if (tabs.length === 0) return;
    const idx = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (idx < 0) return;
    e.preventDefault();
    const next =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? tabs.length - 1
          : (idx + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    tabs[next]?.focus();
    tabs[next]?.click();
  };

  const renderStepTimeline = (steps: WorkflowStepRunSummary[]) => (
    <div className="cc-wfr-timeline">
      {steps.map((sr, idx) => {
        const verdict = translateStepVerdict(sr.verdict);
        const bucket = statusBucket(sr.status);
        return (
          <div key={sr.id} className="cc-wfr-tl-step">
            <span className={`cc-wfr-tl-marker is-${bucket}`} aria-hidden="true">
              {sr.status === 'completed' ? (
                <CheckIcon size={11} />
              ) : sr.status === 'failed' || sr.status === 'cancelled' ? (
                <CloseIcon size={11} />
              ) : (
                idx + 1
              )}
            </span>
            <div className="cc-wfr-tl-body">
              <div className="cc-wfr-tl-top">
                <span className="cc-wfr-tl-name">
                  {sr.stepName}
                  {sr.iteration > 1 ? ` · 第 ${sr.iteration} 轮` : ''}
                </span>
                {verdict && (
                  <span className={`cc-wfr-verdict is-${verdict.tone}`}>{verdict.label}</span>
                )}
              </div>
              <div className="cc-wfr-tl-meta">
                <span className="cc-wfr-tl-model" title={`${sr.harness} / ${sr.model}`}>
                  {sr.harness} · {shortenModel(sr.model)}
                </span>
                <span>耗时 {formatDuration(sr.startedAt, sr.endedAt)}</span>
                {sr.outputArtifactPath && (
                  <span className="cc-wfr-tl-artifact" title={sr.outputArtifactPath}>
                    产物 {basenameOf(sr.outputArtifactPath)}
                  </span>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );

  const renderFilterToolbar = () => (
    <div className="cc-wfr-toolbar">
      <div
        ref={filterTabsRef}
        className="v3-segmented cc-wfr-filter-tabs"
        role="tablist"
        aria-label="筛选执行记录状态"
        onKeyDown={handleFilterKeyDown}
      >
        {(
          [
            ['all', `全部 (${runs.length})`],
            ['active', `进行中/暂停 (${activeRuns.length})`],
            ['completed', `已完成 (${completedCount})`],
            ['ended_error', `失败/终止 (${errorCount})`],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            tabIndex={runFilter === key ? 0 : -1}
            aria-selected={runFilter === key}
            className={runFilter === key ? 'active' : ''}
            onClick={() => {
              setRunFilter(key);
              setShowAll(false);
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="cc-wfr-kpis" aria-label="执行记录统计摘要">
        <span className="cc-wfr-kpi-item">
          运行中 <strong className="cc-wfr-kpi-val is-live">{runningCount}</strong>
        </span>
        <span className="cc-wfr-kpi-item">
          待处理 <strong className="cc-wfr-kpi-val is-ask">{pausedCount}</strong>
        </span>
        <span className="cc-wfr-kpi-item">
          已完成 <strong className="cc-wfr-kpi-val">{completedCount}</strong>
        </span>
        <span className="cc-wfr-kpi-item">
          异常 <strong className="cc-wfr-kpi-val is-alert">{errorCount}</strong>
        </span>
      </div>
    </div>
  );

  const renderEmptyState = () => (
    <StatePanel
      compact
      variant="empty"
      title={runs.length === 0 ? '尚未运行过工作流' : '当前筛选下无执行记录'}
      description={
        runs.length === 0
          ? '切回「启动流水线」选择场景模板与每步模型即可发起首次多 Agent 协作任务。'
          : '可切换其他状态筛选查看全部历史执行记录。'
      }
      actionLabel={runs.length === 0 ? '去启动工作流' : '查看全部记录'}
      onAction={() => {
        if (runs.length > 0) setRunFilter('all');
      }}
    />
  );

  const renderPlanA = () => {
    if (filteredRuns.length === 0) return renderEmptyState();
    const visibleActive = visibleRuns.filter(
      (r) => r.status === 'running' || r.status === 'queued' || r.status === 'paused',
    );
    const visibleSettled = visibleRuns.filter(
      (r) => r.status !== 'running' && r.status !== 'queued' && r.status !== 'paused',
    );

    return (
      <div className="cc-wfr-a-wrap">
        {visibleActive.length > 0 && (
          <section className="cc-wfr-a-section" aria-label="进行中与待处理工作流">
            <div className="cc-wfr-a-sec-head">
              <h3 className="cc-wfr-a-sec-title">进行中与待干预 ({visibleActive.length})</h3>
              <span className="cc-wfr-a-sec-sub">优先置顶待复核与额度暂停任务，可直接恢复或安全终止</span>
            </div>
            <div className="cc-wfr-a-active-list">
              {visibleActive.map((r) => {
                const wfName = r.workflowName || '工作流';
                const projName = r.projectId ? projectMap.get(r.projectId) : null;
                const { headline, hasRawDiagnostic, diagnosticSummary, rawText } = sanitizeRunHeadline(
                  r.taskTitle,
                  wfName,
                );
                const approvalStep = needsManualApproval(r);
                const steps = r.steps ?? [];
                const previewSteps = steps.length > 3 ? steps.slice(-3) : steps;
                const hiddenStepsCount = steps.length - previewSteps.length;
                const bucket = statusBucket(r.status);
                return (
                  <article key={r.id} className={`cc-wfr-a-active-row is-${bucket}`}>
                    <div className="cc-wfr-a-row-top">
                      <div className="cc-wfr-a-title-group">
                        <span className="cc-wfr-a-status-pill">
                          <span className={`cc-wfr-dot is-${bucket}`} aria-hidden="true" />
                          <span className={`cc-wfr-status-text is-${bucket}`}>{formatRunStatusLabel(r)}</span>
                        </span>
                        <span className="cc-wfr-a-headline" title={headline}>
                          {headline}
                        </span>
                      </div>
                      <div className="cc-wfr-a-actions">
                        {approvalStep && (
                          <Button
                            type="button"
                            size="sm"
                            variant="default"
                            className="cc-wfr-btn-accent"
                            onClick={() =>
                              setArmedApproveId((prev) => (prev === approvalStep.id ? null : approvalStep.id))
                            }
                          >
                            {armedApproveId === approvalStep.id ? '确认放行并结束？' : '人工放行'}
                          </Button>
                        )}
                        {r.status === 'paused' && canRetryRun(r) && (
                          <Button
                            type="button"
                            size="sm"
                            variant="default"
                            className="cc-wfr-btn-accent"
                            onClick={() => {}}
                          >
                            <PlayIcon size={11} />
                            继续运行
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="sm"
                          variant="danger"
                          onClick={() => setArmedCancelId((prev) => (prev === r.id ? null : r.id))}
                        >
                          <StopSquareIcon size={11} />
                          {armedCancelId === r.id ? '确认终止？' : '终止工作流'}
                        </Button>
                        <Button type="button" size="sm" variant="ghost" onClick={() => {}}>
                          套用重跑
                        </Button>
                        <Button type="button" size="sm" variant="default" onClick={() => {}}>
                          查看任务 →
                        </Button>
                      </div>
                    </div>

                    <div className="cc-wfr-a-meta">
                      {projName && (
                        <span className="cc-wfr-a-proj" title={projName}>
                          {projName}
                        </span>
                      )}
                      <span className="cc-wfr-a-meta-wf">{wfName}</span>
                      <span>
                        步骤 {r.currentStepIndex + 1}/{r.totalSteps || steps.length || 1}
                      </span>
                      <span>循环 {r.loopCount} 次</span>
                      <span>开始 {formatShortTime(r.startedAt)}</span>
                      <span>耗时 {formatDuration(r.startedAt, r.endedAt)}</span>
                    </div>

                    {previewSteps.length > 0 && (
                      <div className="cc-wfr-a-trace-inline">
                        {hiddenStepsCount > 0 && (
                          <span className="cc-wfr-a-proj">前 {hiddenStepsCount} 步已完成 →</span>
                        )}
                        {previewSteps.map((sr, sIdx) => {
                          const v = translateStepVerdict(sr.verdict);
                          const sb = statusBucket(sr.status);
                          return (
                            <span
                              key={sr.id}
                              className={`cc-wfr-step-chip is-${sb}`}
                              title={`${sr.stepName} · ${sr.harness}/${sr.model}${v ? ` · ${v.label}` : ''}`}
                            >
                              {sIdx > 0 && <ArrowRightIcon size={10} />}
                              <span className="cc-wfr-step-name">
                                {sr.stepName}
                                {sr.iteration > 1 ? ` #${sr.iteration}` : ''}
                              </span>
                              {v && <span className={`cc-wfr-verdict is-${v.tone}`}>{v.label}</span>}
                            </span>
                          );
                        })}
                      </div>
                    )}

                    {(hasRawDiagnostic || steps.length > 3) && (
                      <details className="cc-wfr-details">
                        <summary className="cc-wfr-details-summary">
                          {hasRawDiagnostic
                            ? `查看完整步骤 (${steps.length}) 与原始诊断`
                            : `展开全部 ${steps.length} 步明细与运行 ID`}
                        </summary>
                        <div className="cc-wfr-details-body" data-visual-diagnostic="true">
                          {diagnosticSummary && <div>{diagnosticSummary}</div>}
                          {renderStepTimeline(steps)}
                          <pre className="cc-wfr-raw-diag">
                            运行 ID: {r.id}
                            {hasRawDiagnostic ? `\n原始标题/诊断: ${rawText}` : ''}
                          </pre>
                        </div>
                      </details>
                    )}
                  </article>
                );
              })}
            </div>
          </section>
        )}

        {visibleSettled.length > 0 && (
          <section className="cc-wfr-a-section" aria-label="历史执行账本">
            <div className="cc-wfr-a-sec-head">
              <h3 className="cc-wfr-a-sec-title">历史执行记录 ({visibleSettled.length})</h3>
              <span className="cc-wfr-a-sec-sub">已结束记录默认收起步骤明细与原始诊断，按需展开核查</span>
            </div>
            <div className="cc-wfr-a-ledger">
              {visibleSettled.map((r) => {
                const wfName = r.workflowName || '工作流';
                const projName = r.projectId ? projectMap.get(r.projectId) : null;
                const { headline, hasRawDiagnostic, diagnosticSummary, rawText } = sanitizeRunHeadline(
                  r.taskTitle,
                  wfName,
                );
                const steps = r.steps ?? [];
                const bucket = statusBucket(r.status);
                return (
                  <article key={r.id} className="cc-wfr-a-ledger-row">
                    <div className="cc-wfr-a-row-top">
                      <div className="cc-wfr-a-title-group">
                        <span className="cc-wfr-a-status-pill">
                          <span className={`cc-wfr-dot is-${bucket}`} aria-hidden="true" />
                          <span className={`cc-wfr-status-text is-${bucket}`}>{formatRunStatusLabel(r)}</span>
                        </span>
                        <span className="cc-wfr-a-headline" title={headline}>
                          {headline}
                        </span>
                      </div>
                      <div className="cc-wfr-a-actions">
                        <Button type="button" size="sm" variant="ghost" onClick={() => {}}>
                          套用重跑
                        </Button>
                        <Button type="button" size="sm" variant="default" onClick={() => {}}>
                          查看任务 →
                        </Button>
                      </div>
                    </div>

                    <div className="cc-wfr-a-ledger-foot">
                      <div className="cc-wfr-a-meta">
                        {projName && (
                          <span className="cc-wfr-a-proj" title={projName}>
                            {projName}
                          </span>
                        )}
                        <span className="cc-wfr-a-meta-wf">{wfName}</span>
                        <span>
                          步骤 {r.currentStepIndex + 1}/{r.totalSteps || steps.length || 1}
                        </span>
                        <span>循环 {r.loopCount} 次</span>
                        <span>{formatShortTime(r.startedAt)}</span>
                        <span>耗时 {formatDuration(r.startedAt, r.endedAt)}</span>
                      </div>
                      <details className="cc-wfr-details">
                        <summary className="cc-wfr-details-summary">
                          {hasRawDiagnostic
                            ? `步骤轨迹 (${steps.length}) 与诊断详情`
                            : `步骤轨迹 (${steps.length})`}
                        </summary>
                        <div className="cc-wfr-details-body" data-visual-diagnostic="true">
                          {diagnosticSummary && <div>{diagnosticSummary}</div>}
                          {steps.length > 0 && renderStepTimeline(steps)}
                          <pre className="cc-wfr-raw-diag">
                            运行 ID: {r.id}
                            {hasRawDiagnostic ? `\n原始标题/诊断: ${rawText}` : ''}
                          </pre>
                        </div>
                      </details>
                    </div>
                  </article>
                );
              })}
            </div>
          </section>
        )}

        {filteredRuns.length > PAGE_SIZE && (
          <div className="cc-wfr-pager">
            <span>
              当前展示 {visibleRuns.length} / {filteredRuns.length} 条记录
            </span>
            <Button type="button" size="sm" variant="default" onClick={() => setShowAll((v) => !v)}>
              {showAll ? `仅展示最近 ${PAGE_SIZE} 条` : `展开其余 ${filteredRuns.length - PAGE_SIZE} 条执行记录`}
            </Button>
          </div>
        )}
      </div>
    );
  };

  const renderPlanB = () => {
    if (filteredRuns.length === 0) return renderEmptyState();
    const cur = selectedRun ?? filteredRuns[0]!;
    const wfName = cur.workflowName || '工作流';
    const projName = cur.projectId ? projectMap.get(cur.projectId) : null;
    const { headline, hasRawDiagnostic, diagnosticSummary, rawText } = sanitizeRunHeadline(
      cur.taskTitle,
      wfName,
    );
    const approvalStep = needsManualApproval(cur);
    const retryable = cur.status === 'paused' && canRetryRun(cur);
    const isActiveCur = cur.status === 'running' || cur.status === 'queued' || cur.status === 'paused';
    const curSteps = cur.steps ?? [];
    const isSettledCur = !isActiveCur;
    const shownSteps = isSettledCur && curSteps.length > 4 ? curSteps.slice(-3) : curSteps;
    const earlierSteps = isSettledCur && curSteps.length > 4 ? curSteps.slice(0, -3) : [];
    const curBucket = statusBucket(cur.status);

    return (
      <div className="cc-wfr-b-split">
        <aside className="cc-wfr-b-rail" aria-label="执行记录列表">
          <div className="cc-wfr-b-rail-head">
            <span>共 {filteredRuns.length} 条记录</span>
            <span>点选切换详情</span>
          </div>
          <div className="cc-wfr-b-rail-list">
            {visibleRuns.map((r) => {
              const rWf = r.workflowName || '工作流';
              const { headline: rTitle } = sanitizeRunHeadline(r.taskTitle, rWf);
              const bucket = statusBucket(r.status);
              const isSelected = r.id === cur.id;
              return (
                <button
                  key={r.id}
                  type="button"
                  className={`cc-wfr-b-item${isSelected ? ' is-selected' : ''}`}
                  aria-current={isSelected ? 'true' : undefined}
                  onClick={() => setSelectedRunId(r.id)}
                >
                  <div className="cc-wfr-b-item-top">
                    <span className={`cc-wfr-dot is-${bucket}`} aria-hidden="true" />
                    <span className="cc-wfr-b-item-title">{rTitle}</span>
                    <span className={`cc-wfr-status-text is-${bucket}`}>
                      {r.status === 'paused'
                        ? '待处理'
                        : r.status === 'running' || r.status === 'queued'
                          ? '运行中'
                          : r.status === 'completed'
                            ? '完成'
                            : r.status === 'failed'
                              ? '失败'
                              : '终止'}
                    </span>
                  </div>
                  <div className="cc-wfr-b-item-sub">
                    <span className="cc-wfr-b-item-wf">{rWf}</span>
                    <span className="cc-wfr-b-item-step">
                      {r.currentStepIndex + 1}/{r.totalSteps || r.steps?.length || 1} · {formatDuration(r.startedAt, r.endedAt)}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
          {filteredRuns.length > PAGE_SIZE && (
            <div className="cc-wfr-pager">
              <span>
                {visibleRuns.length}/{filteredRuns.length}
              </span>
              <Button type="button" size="sm" variant="ghost" onClick={() => setShowAll((v) => !v)}>
                {showAll ? `收起至 ${PAGE_SIZE} 条` : `展开其余 ${filteredRuns.length - PAGE_SIZE} 条`}
              </Button>
            </div>
          )}
        </aside>

        <section className="cc-wfr-b-inspector" aria-label="执行记录步骤轨迹检视器">
          <div className="cc-wfr-b-ins-head">
            <div className="cc-wfr-b-ins-badges">
              <Badge tone={statusBadgeTone(cur.status)}>{formatRunStatusLabel(cur)}</Badge>
              {projName && <Badge tone="default">{projName}</Badge>}
            </div>
            <h3 className="cc-wfr-b-ins-title">{headline}</h3>
            <div className="cc-wfr-a-meta">
              <span className="cc-wfr-a-meta-wf">{wfName}</span>
              <span>
                步骤 {cur.currentStepIndex + 1}/{cur.totalSteps || curSteps.length || 1}
              </span>
              <span>修复循环 {cur.loopCount} 次</span>
              <span>开始 {formatShortTime(cur.startedAt)}</span>
              <span>耗时 {formatDuration(cur.startedAt, cur.endedAt)}</span>
            </div>
            <div className="cc-wfr-b-ins-actions">
              {approvalStep && (
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  onClick={() =>
                    setArmedApproveId((prev) => (prev === approvalStep.id ? null : approvalStep.id))
                  }
                >
                  {armedApproveId === approvalStep.id ? '确认放行并结束？' : '人工放行'}
                </Button>
              )}
              {retryable && (
                <Button
                  type="button"
                  size="sm"
                  variant={approvalStep ? 'default' : 'primary'}
                  onClick={() => {}}
                >
                  <PlayIcon size={11} />
                  继续运行
                </Button>
              )}
              {isActiveCur && (
                <Button
                  type="button"
                  size="sm"
                  variant="danger"
                  onClick={() => setArmedCancelId((prev) => (prev === cur.id ? null : cur.id))}
                >
                  <StopSquareIcon size={11} />
                  {armedCancelId === cur.id ? '确认终止？' : '终止工作流'}
                </Button>
              )}
              <Button type="button" size="sm" variant="ghost" onClick={() => {}}>
                套用重跑
              </Button>
              <Button type="button" size="sm" variant="default" onClick={() => {}}>
                查看任务 →
              </Button>
            </div>
          </div>

          {(hasRawDiagnostic || cur.status === 'paused' || cur.status === 'failed') && (
            <div className={`cc-wfr-b-notice is-${curBucket}`}>
              <div>
                {diagnosticSummary
                  ? diagnosticSummary
                  : cur.status === 'paused'
                    ? '当前步骤已暂停，可直接点击上方恢复或人工放行，或前往任务会话检查完整上下文。'
                    : '执行未能通过全部门禁，可核对下方失败步骤后点击「套用重跑」复用配置。'}
              </div>
              <details className="cc-wfr-details">
                <summary className="cc-wfr-details-summary">查看运行 ID 与原始诊断</summary>
                <div className="cc-wfr-details-body" data-visual-diagnostic="true">
                  <pre className="cc-wfr-raw-diag">
                    运行 ID: {cur.id}
                    {hasRawDiagnostic ? `\n原始标题/诊断: ${rawText}` : ''}
                  </pre>
                </div>
              </details>
            </div>
          )}

          <div className="cc-wfr-timeline-head">
            <h4 className="cc-wfr-timeline-title">步骤执行轨迹 ({curSteps.length} 步)</h4>
            {!hasRawDiagnostic && cur.status === 'completed' && (
              <details className="cc-wfr-details">
                <summary className="cc-wfr-details-summary">运行 ID</summary>
                <div className="cc-wfr-details-body" data-visual-diagnostic="true">
                  <pre className="cc-wfr-raw-diag">运行 ID: {cur.id}</pre>
                </div>
              </details>
            )}
          </div>

          {earlierSteps.length > 0 && (
            <details className="cc-wfr-details">
              <summary className="cc-wfr-details-summary">
                展开更早的 {earlierSteps.length} 步历史轨迹
              </summary>
              <div className="cc-wfr-details-body">{renderStepTimeline(earlierSteps)}</div>
            </details>
          )}

          {shownSteps.length > 0 ? (
            renderStepTimeline(shownSteps)
          ) : (
            <div className="cc-wfr-a-sec-sub">当前暂无步骤明细记录。</div>
          )}
        </section>
      </div>
    );
  };

  return (
    <div className="cc-wfr-root" data-wfr-proposal={variant}>
      <div className="cc-wfr-topbar">
        <div className="cc-wfr-heading">
          <h2 className="cc-wfr-title">多 Agent 工作流与总控编排</h2>
        </div>
        <div className="cc-wfr-top-actions">
          <div className="v3-segmented" role="tablist" aria-label="工作流分区导航">
            <button type="button" role="tab" aria-selected={false} tabIndex={-1}>
              <PlayIcon size={12} />
              启动流水线
            </button>
            <button type="button" role="tab" aria-selected={true} tabIndex={0} className="active">
              <ClockIcon size={12} />
              执行记录 ({activeRuns.length} 运行中 / {runs.length})
            </button>
            <button type="button" role="tab" aria-selected={false} tabIndex={-1}>
              <SlidersIcon size={12} />
              团队与流水线库
            </button>
          </div>
          <Button type="button" size="sm" variant="ghost">
            <RefreshIcon size={12} />
            刷新模型
          </Button>
          <Button type="button" size="sm" variant="default">
            <RefreshIcon size={12} />
            刷新列表
          </Button>
        </div>
      </div>

      {renderFilterToolbar()}

      {variant === 'a' ? renderPlanA() : renderPlanB()}
    </div>
  );
}
