import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Badge, Button, StatePanel } from '../../../components/ui/primitives';
import { useConfirmArm } from '../../../components/ui/ConfirmArm';
import type { LearningItem } from '../../../lib/api';
import { formatLearningImpactText } from './learningHelpers';
import type { SelfOptBusyScopes } from './types';

export interface SelfOptProjectLearningsProps {
  learnings: LearningItem[];
  currentProjectId: string | null;
  currentProjectName: string;
  filter: 'all' | 'proposed' | 'project_rule' | 'project_skill';
  busyScopes: SelfOptBusyScopes;
  onChangeFilter: (next: 'all' | 'proposed' | 'project_rule' | 'project_skill') => void;
  onApplyLearning: (item: LearningItem) => void;
  onBatchLearningAction?: (ids: string[], action: 'apply' | 'archive') => Promise<boolean>;
  onOpenResidentSession?: () => void;
  renderArchiveButton: (item: LearningItem) => ReactNode;
  renderRevisionsSection: (item: LearningItem) => ReactNode;
}

const DEFAULT_PAGE_SIZE = 12;

export function SelfOptProjectLearnings({
  learnings,
  currentProjectId,
  filter,
  busyScopes,
  onChangeFilter,
  onApplyLearning,
  onBatchLearningAction,
  onOpenResidentSession,
  renderArchiveButton,
  renderRevisionsSection,
}: SelfOptProjectLearningsProps) {
  const [scopeMode, setScopeMode] = useState<'current_project' | 'all_projects'>('current_project');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [showAll, setShowAll] = useState(false);
  const batchArchiveConfirm = useConfirmArm(3500);

  const allProjectLearnings = useMemo(
    () => learnings.filter((l) => l.status !== 'archived' && l.scope !== 'global'),
    [learnings],
  );
  const currentProjectLearnings = useMemo(
    () =>
      allProjectLearnings.filter(
        (l) => !currentProjectId || !l.projectId || l.projectId === currentProjectId,
      ),
    [allProjectLearnings, currentProjectId],
  );
  const hasOtherProjectLearnings =
    Boolean(currentProjectId) && allProjectLearnings.length > currentProjectLearnings.length;

  const activeLearnings =
    scopeMode === 'current_project' && hasOtherProjectLearnings
      ? currentProjectLearnings
      : allProjectLearnings;

  const proposedCount = useMemo(
    () => activeLearnings.filter((l) => l.status === 'proposed').length,
    [activeLearnings],
  );

  const visibleLearnings = useMemo(
    () =>
      activeLearnings
        .filter((l) => {
          if (filter === 'all') return true;
          if (filter === 'proposed') return l.status === 'proposed';
          if (filter === 'project_skill') {
            return l.category === 'project_skill' || l.kind === 'skill';
          }
          return l.category !== 'project_skill' && l.kind !== 'skill';
        })
        .sort((a, b) => {
          if (a.status === 'proposed' && b.status !== 'proposed') return -1;
          if (a.status !== 'proposed' && b.status === 'proposed') return 1;
          return 0;
        }),
    [activeLearnings, filter],
  );

  const pagedLearnings = showAll
    ? visibleLearnings
    : visibleLearnings.slice(0, DEFAULT_PAGE_SIZE);

  // Clear selection & pagination when switching project
  useEffect(() => {
    setSelectedIds(new Set());
    setShowAll(false);
    batchArchiveConfirm.disarm();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentProjectId]);

  // Prune stale IDs whenever activeLearnings changes
  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const validIds = new Set(activeLearnings.map((l) => l.id));
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [activeLearnings]);

  const learningById = useMemo(
    () => new Map(activeLearnings.map((l) => [l.id, l])),
    [activeLearnings],
  );

  const visibleProposedIds = useMemo(
    () => visibleLearnings.filter((l) => l.status === 'proposed').map((l) => l.id),
    [visibleLearnings],
  );
  const visibleGateProposedIds = useMemo(
    () =>
      visibleLearnings
        .filter(
          (l) =>
            l.status === 'proposed' &&
            l.declarativeCheck &&
            Object.keys(l.declarativeCheck).length > 0,
        )
        .map((l) => l.id),
    [visibleLearnings],
  );
  const visibleHighConfProposedIds = useMemo(
    () =>
      visibleLearnings
        .filter((l) => l.status === 'proposed' && (l.confidence ?? 0) >= 85)
        .map((l) => l.id),
    [visibleLearnings],
  );

  const selectedItems = useMemo(
    () =>
      Array.from(selectedIds)
        .map((id) => learningById.get(id))
        .filter((item): item is LearningItem => Boolean(item)),
    [selectedIds, learningById],
  );
  const selectedProposedIds = useMemo(
    () => selectedItems.filter((l) => l.status === 'proposed').map((l) => l.id),
    [selectedItems],
  );
  const selectedAllIds = useMemo(() => selectedItems.map((l) => l.id), [selectedItems]);
  const visibleIdSet = useMemo(
    () => new Set(visibleLearnings.map((l) => l.id)),
    [visibleLearnings],
  );
  const hiddenSelectedCount = useMemo(
    () => selectedAllIds.filter((id) => !visibleIdSet.has(id)).length,
    [selectedAllIds, visibleIdSet],
  );

  const allVisibleSelected =
    visibleLearnings.length > 0 && visibleLearnings.every((l) => selectedIds.has(l.id));
  const anyLearningBusy = Boolean(busyScopes.learningOp);

  // Auto-disarm stale batchArchiveConfirm when selection empties, list empties, or busy
  useEffect(() => {
    if (
      batchArchiveConfirm.armed &&
      (selectedAllIds.length === 0 || visibleLearnings.length === 0 || anyLearningBusy)
    ) {
      batchArchiveConfirm.disarm();
    }
  }, [
    batchArchiveConfirm.armed,
    batchArchiveConfirm.disarm,
    selectedAllIds.length,
    visibleLearnings.length,
    anyLearningBusy,
  ]);

  // Disarm pending batch archive confirmation on scope or filter switch
  useEffect(() => {
    batchArchiveConfirm.disarm();
  }, [scopeMode, filter, batchArchiveConfirm.disarm]);

  function toggleSelectOne(id: string) {
    batchArchiveConfirm.disarm();
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleSelectAllVisible() {
    batchArchiveConfirm.disarm();
    if (allVisibleSelected) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const item of visibleLearnings) next.delete(item.id);
        return next;
      });
    } else {
      setSelectedIds(new Set(visibleLearnings.map((item) => item.id)));
    }
  }

  function selectSpecific(ids: string[]) {
    batchArchiveConfirm.disarm();
    setSelectedIds(new Set(ids));
  }

  function clearSelection() {
    batchArchiveConfirm.disarm();
    setSelectedIds(new Set());
  }

  async function handleBatchAction(ids: string[], action: 'apply' | 'archive') {
    if (anyLearningBusy) return;
    if (ids.length === 0) return;
    if (onBatchLearningAction) {
      const ok = await onBatchLearningAction(ids, action);
      if (ok) clearSelection();
      return;
    }
    if (action === 'apply') {
      for (const id of ids) {
        const item = learningById.get(id);
        if (item) onApplyLearning(item);
      }
      clearSelection();
    }
  }

  return (
    <div className="cc-so-panel cc-so-stack cc-so-learnings">
      {/* Row 1: Calm Single-Line Pill Filter Toolbar (H1 / H22) */}
      <div className="cc-so-learning-toolbar">
        <div
          className="cc-so-learning-filter-pills"
          role="group"
          aria-label="筛选 CC-AGENT 项目沉淀"
        >
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-pressed={filter === 'all'}
            onClick={() => onChangeFilter('all')}
          >
            全部 ({activeLearnings.length})
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-pressed={filter === 'proposed'}
            onClick={() => onChangeFilter('proposed')}
          >
            待审批 ({proposedCount})
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-pressed={filter === 'project_rule'}
            onClick={() => onChangeFilter('project_rule')}
          >
            规范<span className="cc-sr-only">（架构与交互规范）</span>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-pressed={filter === 'project_skill'}
            onClick={() => onChangeFilter('project_skill')}
          >
            技能<span className="cc-sr-only">（专属诊断技能）</span>
          </Button>
        </div>

        <div className="cc-so-learning-filter-pills">
          {hasOtherProjectLearnings && (
            <div
              className="cc-so-learning-filter-pills"
              role="group"
              aria-label="项目范围切换"
            >
              <Button
                type="button"
                size="sm"
                variant={scopeMode === 'current_project' ? 'default' : 'ghost'}
                aria-pressed={scopeMode === 'current_project'}
                onClick={() => setScopeMode('current_project')}
              >
                当前项目 ({currentProjectLearnings.length})
              </Button>
              <Button
                type="button"
                size="sm"
                variant={scopeMode === 'all_projects' ? 'default' : 'ghost'}
                aria-pressed={scopeMode === 'all_projects'}
                onClick={() => setScopeMode('all_projects')}
              >
                全部项目 ({allProjectLearnings.length})
              </Button>
            </div>
          )}
          {proposedCount > 0 && onOpenResidentSession && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={onOpenResidentSession}
            >
              去管家预审 →
            </Button>
          )}
        </div>
      </div>

      {/* Row 2: Quiet Selection Strip (transparent until active) */}
      {visibleLearnings.length > 0 && (
        <div
          className={`cc-so-batch-bar${selectedAllIds.length > 0 ? ' is-active' : ''}`}
          data-testid="project-learnings-batch-bar"
        >
          <div className="cc-so-batch-select-strip">
            <label className="cc-so-check-label">
              <input
                type="checkbox"
                className="cc-so-checkbox"
                aria-label="全选当前项目规范列表"
                checked={allVisibleSelected}
                onChange={toggleSelectAllVisible}
              />
              <span>
                {allVisibleSelected
                  ? `已全选 (${visibleLearnings.length})`
                  : `全选当前列表 (${visibleLearnings.length})`}
              </span>
            </label>
            {visibleProposedIds.length > 0 && visibleProposedIds.length < visibleLearnings.length && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => selectSpecific(visibleProposedIds)}
              >
                仅选待审 ({visibleProposedIds.length})
              </Button>
            )}
            {visibleGateProposedIds.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => selectSpecific(visibleGateProposedIds)}
              >
                选可执行门禁 ({visibleGateProposedIds.length})
              </Button>
            )}
            {visibleHighConfProposedIds.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => selectSpecific(visibleHighConfProposedIds)}
              >
                选高置信度 ≥85% ({visibleHighConfProposedIds.length})
              </Button>
            )}
            {selectedAllIds.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={clearSelection}
              >
                清空选择
              </Button>
            )}
          </div>

          {selectedAllIds.length > 0 && (
            <div className="cc-so-batch-actions">
              <span style={{ fontSize: 'var(--fs-meta)', fontWeight: 600, color: 'var(--ink)' }}>
                已选 {selectedAllIds.length} 条
                {hiddenSelectedCount > 0 ? `（含其他筛选 ${hiddenSelectedCount} 条）` : ''}
              </span>
              {selectedProposedIds.length > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  loading={busyScopes.learningOp === 'batch:apply'}
                  loadingLabel="批量应用中…"
                  disabled={anyLearningBusy}
                  onClick={() => void handleBatchAction(selectedProposedIds, 'apply')}
                >
                  批量应用到仓库 ({selectedProposedIds.length})
                </Button>
              )}
              {selectedAllIds.length > 0 && onBatchLearningAction && (
                <Button
                  type="button"
                  size="sm"
                  variant={batchArchiveConfirm.armed ? 'danger' : 'ghost'}
                  data-tip={
                    batchArchiveConfirm.armed
                      ? '3.5 秒内再次点击确认批量归档，按 Esc 取消'
                      : undefined
                  }
                  loading={busyScopes.learningOp === 'batch:archive'}
                  loadingLabel="批量归档中…"
                  disabled={anyLearningBusy}
                  onClick={() =>
                    batchArchiveConfirm.trigger(() =>
                      handleBatchAction(selectedAllIds, 'archive'),
                    )
                  }
                >
                  {batchArchiveConfirm.armed
                    ? `确认归档 ${selectedAllIds.length} 条？`
                    : `批量归档 (${selectedAllIds.length})`}
                </Button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Row 3: Compact 2-Line Scannable Review List + On-Demand Details */}
      {visibleLearnings.length === 0 ? (
        activeLearnings.length > 0 && filter !== 'all' ? (
          <StatePanel
            variant="filtered-empty"
            title={
              filter === 'proposed' ? '当前没有待审批的项目规范提案' : '当前筛选下暂无匹配的项目沉淀'
            }
            description={
              filter === 'proposed'
                ? '所有项目规范提案均已审批或归档，可切换查看全部项目沉淀。'
                : '可切换查看全部项目沉淀以检视已生效或待审批条目。'
            }
            actionLabel="查看全部项目沉淀"
            onAction={() => onChangeFilter('all')}
          />
        ) : (
          <StatePanel
            variant="empty"
            title={filter === 'proposed' ? '当前没有待审批的项目规范提案' : '暂无项目自优化规范'}
            description={
              filter === 'proposed'
                ? '所有项目规范提案均已审批或归档。'
                : '启动巡检或向管家提报问题，修复后将自动沉淀至本库。'
            }
          />
        )
      ) : (
        <div className="cc-so-learning-list">
          {pagedLearnings.map((item) => {
            const checked = selectedIds.has(item.id);
            const impact = formatLearningImpactText(item);
            const isSkill = item.category === 'project_skill' || item.kind === 'skill';
            const oneLineSummary = item.fixSummary || item.problemSummary || item.rootCause || '';
            const problemText = item.problemSummary || item.rootCause;

            return (
              <div
                key={item.id}
                data-testid={`project-learning-card-${item.id}`}
                className={`cc-so-learning-row${checked ? ' is-selected' : ''}`}
              >
                <label className="cc-so-check-hit">
                  <input
                    type="checkbox"
                    className="cc-so-checkbox"
                    aria-label={`选择规范 ${item.title}`}
                    checked={checked}
                    onChange={() => toggleSelectOne(item.id)}
                  />
                </label>

                <div className="cc-so-learning-body">
                  {/* Line 1: Full-width Title + Status + Subtle Outline Actions (zero primary CTA wall) */}
                  <div className="cc-so-learning-head">
                    <div className="cc-so-learning-title-group">
                      <strong className="cc-so-learning-title">{item.title}</strong>
                      <Badge tone={item.status === 'applied' ? 'default' : 'amber'}>
                        {item.status === 'applied' ? '已生效' : '待确认'}
                      </Badge>
                      {isSkill && <Badge tone="blue">技能</Badge>}
                      {impact.hasGate && <Badge tone="green">可执行门禁</Badge>}
                    </div>

                    <div className="cc-so-learning-actions">
                      {item.status === 'proposed' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="default"
                          loading={busyScopes.learningOp === `apply:${item.id}`}
                          loadingLabel="应用中…"
                          disabled={anyLearningBusy}
                          onClick={() => onApplyLearning(item)}
                        >
                          应用到仓库
                        </Button>
                      )}
                      {renderArchiveButton(item)}
                    </div>
                  </div>

                  {/* Line 2: 1-2 Line Concise Summary */}
                  {oneLineSummary && (
                    <div className="cc-so-learning-summary">{oneLineSummary}</div>
                  )}

                  {/* Line 3: Target Path + Confidence + On-Demand Inline Disclosures */}
                  <div className="cc-so-learning-sub">
                    <code className="mono cc-so-learning-path">{item.targetPath}</code>
                    {typeof item.confidence === 'number' && (
                      <span>置信度 {item.confidence}%</span>
                    )}

                    <details className="cc-so-inline-disclosure cc-so-learning-details">
                      <summary>提案详情</summary>
                      <div className="cc-so-learning-details-body">
                        {problemText && (
                          <div className="cc-so-wrap">
                            <strong style={{ color: 'var(--text-1)' }}>问题：</strong>
                            <span>{item.problemSummary || item.rootCause}</span>
                            {item.problemSummary && item.rootCause && (
                              <span style={{ color: 'var(--text-3)' }}>（根因：{item.rootCause}）</span>
                            )}
                          </div>
                        )}
                        {item.fixSummary && (
                          <div className="cc-so-wrap">
                            <strong style={{ color: 'var(--text-1)' }}>拟写入：</strong>
                            <span>{item.fixSummary}</span>
                          </div>
                        )}
                        {item.contentMarkdown && (
                          <pre className="mono cc-so-rule-preview">{item.contentMarkdown}</pre>
                        )}
                        <div className="cc-so-flex-wrap" style={{ color: 'var(--text-3)' }}>
                          <span>{impact.impactNote}</span>
                          <span>· 层级：{impact.tierLabel}</span>
                          <span>
                            · 效用 {Math.round((item.utilityScore ?? 0.6) * 100)}%
                            {(item.exposureCount ?? 0) > 0 ? ` · 曝光 ${item.exposureCount}` : ''}
                          </span>
                          {typeof item.hitCount === 'number' && item.hitCount > 1 && (
                            <span>· 关联强化 ×{item.hitCount}</span>
                          )}
                        </div>
                        {Array.isArray(item.evidence) && item.evidence.length > 0 && (
                          <div className="cc-so-stack" style={{ gap: 4 }}>
                            <span style={{ color: 'var(--text-3)' }}>
                              关联实证摘录 ({item.evidence.length} 条)
                            </span>
                            {item.evidence.map((ev, idx) => (
                              <div
                                key={`${ev.arcId}_${idx}`}
                                className="cc-so-wrap"
                                style={{
                                  padding: '5px 8px',
                                  borderRadius: 6,
                                  background: 'var(--surface)',
                                }}
                              >
                                <span style={{ color: 'var(--text-3)', marginRight: 6 }}>
                                  [{ev.projectName || ev.sourceKind}
                                  {ev.commitSha ? ` · ${ev.commitSha}` : ''}]
                                </span>
                                {ev.excerpt}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </details>

                    {renderRevisionsSection(item)}
                  </div>
                </div>
              </div>
            );
          })}

          {visibleLearnings.length > DEFAULT_PAGE_SIZE && (
            <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 4 }}>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-expanded={showAll}
                onClick={() => setShowAll((prev) => !prev)}
              >
                {showAll
                  ? '收起列表'
                  : `展开更多规范（共 ${visibleLearnings.length} 条）`}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
