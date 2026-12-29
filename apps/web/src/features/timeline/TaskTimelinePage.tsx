import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { tasksApi, type TaskItem, type TaskTimelineResponse } from '../../lib/api';
import { hasActiveConfirmArm, useConfirmArm } from '../../components/ui/ConfirmArm';
import { CloseIcon, RefreshIcon, SearchIcon } from '../../components/ui/icons';
import { Badge, Banner, Button, Card, FieldHint, StatePanel, StudioSelect } from '../../components/ui/primitives';
import { formatShortcutForOs, useCopyFeedback } from '../../lib/shortcuts';
import { formatUiError } from '../../lib/uiError';

interface TaskTimelinePageProps {
  task: TaskItem;
  onBack?: () => void;
  onOpenSubtask: (taskId: string) => void;
}

type TimelineFilterKind = 'all' | 'errors' | 'supervisor' | 'execution' | 'milestones';
type TimelineItem = TaskTimelineResponse['items'][number];

const TIMELINE_FOLD_LIMIT = 25;
const DETAIL_FOLD_CHARS = 240;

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

const FILTER_CHIP_META: ReadonlyArray<{ key: TimelineFilterKind; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'errors', label: '异常/告警' },
  { key: 'supervisor', label: '监督/审批' },
  { key: 'execution', label: '计划与执行' },
  { key: 'milestones', label: '里程碑' },
];

function matchesTimelineFilter(item: TimelineItem, filter: TimelineFilterKind): boolean {
  if (filter === 'all') return true;
  if (filter === 'errors') {
    return item.kind === 'error' || item.kind === 'alert' || item.tone === 'red' || item.tone === 'amber';
  }
  if (filter === 'supervisor') {
    return item.kind === 'supervisor' || item.kind === 'note' || item.kind === 'approval';
  }
  if (filter === 'execution') {
    return (
      item.kind === 'plan' ||
      item.kind === 'subtask' ||
      item.kind === 'dispatch' ||
      item.kind === 'handoff' ||
      item.kind === 'switch' ||
      item.kind === 'status'
    );
  }
  return item.kind === 'milestone';
}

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
  const [action, setAction] = useState<
    'post_note' | 'request_changes' | 'pause_task' | 'escalate' | 'approve_milestone'
  >('post_note');
  const [targetRole, setTargetRole] = useState('implementer');
  const [summary, setSummary] = useState('');
  const [loading, setLoading] = useState(true);
  const [waking, setWaking] = useState(false);
  const [submittingNote, setSubmittingNote] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [kindFilter, setKindFilter] = useState<TimelineFilterKind>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const [showAllItems, setShowAllItems] = useState(false);
  const [expandedDetailIds, setExpandedDetailIds] = useState<Record<string, boolean>>({});

  const activeTaskIdRef = useRef(task.id);
  const loadSeqRef = useRef(0);
  const mutationSeqRef = useRef(0);
  const wakingRef = useRef(false);
  const submittingNoteRef = useRef(false);
  const backConfirm = useConfirmArm(3500);
  const dangerActionConfirm = useConfirmArm(4000);
  const copyMd = useCopyFeedback(1600);

  const load = useCallback(async () => {
    const targetTaskId = task.id;
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await tasksApi.getTimeline(targetTaskId);
      if (seq !== loadSeqRef.current || activeTaskIdRef.current !== targetTaskId) return;
      setTimeline(res);
    } catch (err) {
      if (seq !== loadSeqRef.current || activeTaskIdRef.current !== targetTaskId) return;
      setError(formatUiError(err, '加载任务时间线失败'));
    } finally {
      if (seq === loadSeqRef.current && activeTaskIdRef.current === targetTaskId) {
        setLoading(false);
      }
    }
  }, [task.id]);

  useEffect(() => {
    activeTaskIdRef.current = task.id;
    mutationSeqRef.current += 1;
    wakingRef.current = false;
    submittingNoteRef.current = false;
    setWaking(false);
    setSubmittingNote(false);
    setTimeline(null);
    setSummary('');
    setNotice(null);
    setError(null);
    setKindFilter('all');
    setSearchQuery('');
    setSearchFocused(false);
    setShowAllItems(false);
    setExpandedDetailIds({});
    backConfirm.disarm();
    dangerActionConfirm.disarm();
    copyMd.reset();
    void load();
    return () => {
      loadSeqRef.current += 1;
      mutationSeqRef.current += 1;
      wakingRef.current = false;
      submittingNoteRef.current = false;
    };
  }, [task.id, load, backConfirm.disarm, dangerActionConfirm.disarm, copyMd.reset]);

  useEffect(() => {
    if (!summary.trim()) {
      if (backConfirm.armed) backConfirm.disarm();
      if (dangerActionConfirm.armed) dangerActionConfirm.disarm();
    }
  }, [
    summary,
    backConfirm.armed,
    backConfirm.disarm,
    dangerActionConfirm.armed,
    dangerActionConfirm.disarm,
  ]);

  useEffect(() => {
    setShowAllItems(false);
  }, [kindFilter, searchQuery]);

  async function handleWakeSupervisor() {
    if (wakingRef.current || submittingNoteRef.current) return;
    const targetTaskId = task.id;
    const seq = ++mutationSeqRef.current;
    wakingRef.current = true;
    setWaking(true);
    setError(null);
    setNotice(null);
    try {
      const res = await tasksApi.wakeSupervisor(targetTaskId, 'manual');
      if (seq !== mutationSeqRef.current || activeTaskIdRef.current !== targetTaskId) return;
      setNotice(
        res.skippedByQuotaProtection
          ? '已触发共享额度保护，跳过低优先级唤醒并同步 supervisor.md'
          : '已唤醒独立只读监督者并更新 .agents/task/supervisor.md',
      );
      await load();
    } catch (err) {
      if (seq !== mutationSeqRef.current || activeTaskIdRef.current !== targetTaskId) return;
      setError(formatUiError(err, '唤醒监督者失败'));
    } finally {
      if (seq === mutationSeqRef.current && activeTaskIdRef.current === targetTaskId) {
        wakingRef.current = false;
        setWaking(false);
      }
    }
  }

  async function executeAddNote() {
    if (submittingNoteRef.current || wakingRef.current) return;
    const trimmed = summary.trim();
    if (!trimmed) {
      setError('请输入监督笔记或纠偏内容');
      return;
    }
    const targetTaskId = task.id;
    const targetAction = action;
    const targetRoleVal = targetAction === 'request_changes' ? targetRole : undefined;
    const seq = ++mutationSeqRef.current;
    submittingNoteRef.current = true;
    setSubmittingNote(true);
    setError(null);
    setNotice(null);
    try {
      await tasksApi.addSupervisorNote(targetTaskId, {
        action: targetAction,
        summary: trimmed,
        targetRole: targetRoleVal,
      });
      if (seq !== mutationSeqRef.current || activeTaskIdRef.current !== targetTaskId) return;
      setSummary('');
      const label = ACTION_LABELS[targetAction] ?? targetAction;
      setNotice(`已执行监督动作「${label}」并同步 .agents/task/supervisor.md`);
      await load();
    } catch (err) {
      if (seq !== mutationSeqRef.current || activeTaskIdRef.current !== targetTaskId) return;
      setError(formatUiError(err, '写入监督笔记失败'));
    } finally {
      if (seq === mutationSeqRef.current && activeTaskIdRef.current === targetTaskId) {
        submittingNoteRef.current = false;
        setSubmittingNote(false);
      }
    }
  }

  const allItems = timeline?.items ?? [];

  const filterCounts = useMemo<Record<TimelineFilterKind, number>>(() => {
    const counts: Record<TimelineFilterKind, number> = {
      all: allItems.length,
      errors: 0,
      supervisor: 0,
      execution: 0,
      milestones: 0,
    };
    for (const item of allItems) {
      if (matchesTimelineFilter(item, 'errors')) counts.errors += 1;
      if (matchesTimelineFilter(item, 'supervisor')) counts.supervisor += 1;
      if (matchesTimelineFilter(item, 'execution')) counts.execution += 1;
      if (matchesTimelineFilter(item, 'milestones')) counts.milestones += 1;
    }
    return counts;
  }, [allItems]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allItems.filter((item) => {
      if (!matchesTimelineFilter(item, kindFilter)) return false;
      if (!q) return true;
      const kindLabel = (TIMELINE_KIND_LABELS[item.kind] ?? item.kind).toLowerCase();
      const subtaskId = typeof item.meta?.subtaskId === 'string' ? item.meta.subtaskId.toLowerCase() : '';
      return (
        item.title.toLowerCase().includes(q) ||
        (item.detail || '').toLowerCase().includes(q) ||
        item.kind.toLowerCase().includes(q) ||
        kindLabel.includes(q) ||
        subtaskId.includes(q)
      );
    });
  }, [allItems, kindFilter, searchQuery]);

  const visibleItems =
    filteredItems.length > TIMELINE_FOLD_LIMIT && !showAllItems
      ? filteredItems.slice(0, TIMELINE_FOLD_LIMIT)
      : filteredItems;

  const hasActiveFilter = kindFilter !== 'all' || searchQuery.trim().length > 0;
  const resetFilters = () => {
    setKindFilter('all');
    setSearchQuery('');
    setSearchFocused(false);
    setShowAllItems(false);
  };

  const isDangerAction = action === 'pause_task' || action === 'escalate';
  const initialLoading = loading && !timeline;
  const refreshing = loading && Boolean(timeline);
  const submitShortcutLabel = formatShortcutForOs('⌘⏎ 提交');
  const pct =
    timeline && timeline.progress.totalSteps > 0
      ? Math.round((timeline.progress.completedSteps / timeline.progress.totalSteps) * 100)
      : 0;

  return (
    <div className="cc-timeline-shell">
      <div className="cc-timeline-header">
        <div className="cc-timeline-header-left">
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
          <div className="cc-timeline-heading">
            <h1 className="cc-timeline-title">任务时间线与监督者视图</h1>
            <p className="cc-timeline-subtitle">
              {task.title} · 独立只读监督者 · 精简摘要注入 · 共享额度自动保护
            </p>
          </div>
        </div>
        <div className="cc-timeline-header-actions">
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

      {error && timeline && (
        <Banner
          tone="error"
          onDismiss={() => setError(null)}
          action={
            <Button type="button" size="sm" disabled={loading} onClick={() => void load()}>
              重试
            </Button>
          }
        >
          {error}
        </Banner>
      )}
      {notice && (
        <Banner tone="green" onDismiss={() => setNotice(null)}>
          {notice}
        </Banner>
      )}

      {initialLoading ? (
        <StatePanel
          variant="loading"
          title="正在加载时间线…"
          description="汇总计划、子任务、执行器切换与监督笔记…"
        />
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
          <Card
            title={
              hasActiveFilter
                ? `任务时间线 (${filteredItems.length} / ${timeline.items.length})`
                : `任务时间线 (${timeline.items.length})`
            }
          >
            {timeline.items.length === 0 ? (
              <StatePanel
                variant="empty"
                compact
                title="暂无时间线记录"
                description="点击「立即唤醒监督者」或等待子任务流转后自动生成。"
                actionLabel="立即唤醒监督者"
                onAction={() => void handleWakeSupervisor()}
              />
            ) : (
              <div className="cc-timeline-main-body">
                <div className="cc-timeline-toolbar" role="region" aria-label="时间线筛选与搜索">
                  <div className="cc-timeline-filters" role="group" aria-label="按事件类型筛选">
                    {FILTER_CHIP_META.map(({ key, label }) => (
                      <button
                        key={key}
                        type="button"
                        aria-pressed={kindFilter === key}
                        className={`cc-timeline-filter-chip${kindFilter === key ? ' active' : ''}`}
                        onClick={() => setKindFilter(key)}
                      >
                        <span>{label}</span>
                        <span className="cc-timeline-filter-count mono">{filterCounts[key]}</span>
                      </button>
                    ))}
                  </div>
                  <div
                    className="cc-timeline-search-wrap"
                    data-escape-trap={searchFocused && Boolean(searchQuery) ? 'true' : undefined}
                  >
                    <SearchIcon size={12} className="cc-timeline-search-icon" />
                    <input
                      type="text"
                      aria-label="搜索时间线事件"
                      className="cc-input cc-timeline-search-input"
                      value={searchQuery}
                      onFocus={() => setSearchFocused(true)}
                      onBlur={() => setSearchFocused(false)}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === 'Escape' && !e.defaultPrevented && searchQuery && !hasActiveConfirmArm()) {
                          e.preventDefault();
                          e.stopPropagation();
                          setSearchQuery('');
                        }
                      }}
                      placeholder="搜索标题、详情或类型…"
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        className="cc-timeline-search-clear"
                        aria-label="清空时间线搜索"
                        onClick={() => setSearchQuery('')}
                      >
                        <CloseIcon size={12} />
                      </button>
                    )}
                  </div>
                </div>

                {filteredItems.length === 0 ? (
                  <StatePanel
                    variant="filtered-empty"
                    compact
                    title="未找到匹配的时间线事件"
                    description="当前筛选条件或关键词下无记录，可切换分类或重置筛选。"
                    actionLabel="重置筛选"
                    onAction={resetFilters}
                  />
                ) : (
                  <>
                    <div className="cc-timeline-list">
                      {visibleItems.map((item) => {
                        const subtaskId = typeof item.meta?.subtaskId === 'string' ? item.meta.subtaskId : null;
                        const tsInfo = formatTimelineTs(item.ts);
                        const kindLabel = TIMELINE_KIND_LABELS[item.kind] ?? item.kind;
                        const detailText = item.detail ?? '';
                        const isLongDetail = detailText.length > DETAIL_FOLD_CHARS;
                        const isDetailExpanded = Boolean(expandedDetailIds[item.id]);
                        const displayedDetail =
                          isLongDetail && !isDetailExpanded
                            ? `${detailText.slice(0, DETAIL_FOLD_CHARS)}…`
                            : detailText;
                        return (
                          <div key={item.id} className="cc-timeline-item">
                            <div className="cc-timeline-item-head">
                              <div className="cc-timeline-item-title-wrap">
                                <Badge tone={item.tone}>{kindLabel}</Badge>
                                <strong className="cc-timeline-item-title">{item.title}</strong>
                              </div>
                              <span className="mono cc-timeline-item-ts" title={tsInfo.full}>
                                {tsInfo.short}
                              </span>
                            </div>
                            <div className="cc-timeline-item-detail">{displayedDetail}</div>
                            {isLongDetail && (
                              <div className="cc-timeline-item-more-row">
                                <button
                                  type="button"
                                  className="cc-mini-btn cc-timeline-item-more-btn"
                                  aria-expanded={isDetailExpanded}
                                  onClick={() =>
                                    setExpandedDetailIds((prev) => ({
                                      ...prev,
                                      [item.id]: !prev[item.id],
                                    }))
                                  }
                                >
                                  {isDetailExpanded ? '收起' : '展开详情'}
                                </button>
                              </div>
                            )}
                            {subtaskId && (
                              <div className="cc-timeline-item-subtask">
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

                    {filteredItems.length > TIMELINE_FOLD_LIMIT && (
                      <div className="cc-timeline-fold-bar">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          aria-expanded={showAllItems}
                          onClick={() => setShowAllItems((v) => !v)}
                        >
                          {showAllItems
                            ? `收起至前 ${TIMELINE_FOLD_LIMIT} 条`
                            : `展开全部 (${filteredItems.length} 条)`}
                        </Button>
                      </div>
                    )}
                  </>
                )}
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
              <div className="cc-timeline-status-body">
                <div
                  role="progressbar"
                  aria-label="任务计划完成进度"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={pct}
                  className="cc-timeline-progress-track"
                >
                  <div className="cc-timeline-progress-fill" style={{ width: `${pct}%` }} />
                </div>
                <div className="cc-timeline-quota-reason">
                  {timeline.sharedQuotaProtection.reason}
                </div>
                <details className="cc-timeline-supervisor-details">
                  <summary className="cc-timeline-supervisor-summary">
                    查看 <code className="mono">.agents/task/supervisor.md</code> 精简摘要
                  </summary>
                  <div className="cc-timeline-supervisor-copy-row">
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
                    <pre className="cc-code-block cc-timeline-supervisor-md">
                      {timeline.supervisorMarkdown}
                    </pre>
                  ) : (
                    <div className="cc-timeline-supervisor-empty">
                      暂无 <code className="mono">supervisor.md</code> 摘要内容，唤醒监督者后自动生成。
                    </div>
                  )}
                </details>
              </div>
            </Card>

            <Card title="添加监督笔记 / 干预">
              <div className="cc-timeline-note-form">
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
                  <span className="cc-timeline-note-label-row">
                    <span className="cc-label">监督说明</span>
                    <span className="cc-timeline-kbd-hint mono">{submitShortcutLabel}</span>
                  </span>
                  <textarea
                    className="cc-input cc-timeline-note-textarea"
                    value={summary}
                    onChange={(e) => setSummary(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                        e.preventDefault();
                        if (submittingNoteRef.current || wakingRef.current || !summary.trim()) return;
                        if (isDangerAction) {
                          dangerActionConfirm.trigger(() => void executeAddNote());
                        } else {
                          void executeAddNote();
                        }
                      }
                    }}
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
