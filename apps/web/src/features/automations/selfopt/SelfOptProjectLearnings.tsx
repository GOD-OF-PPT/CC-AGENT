import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Badge, Button, Card, StatePanel } from '../../../components/ui/primitives';
import { useConfirmArm } from '../../../components/ui/ConfirmArm';
import type { LearningItem } from '../../../lib/api';
import { extractLearningPreview, formatLearningImpactText } from './learningHelpers';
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

export function SelfOptProjectLearnings({
  learnings,
  currentProjectId,
  currentProjectName,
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

  // Clear selection when switching project
  useEffect(() => {
    setSelectedIds(new Set());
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
    <Card
      title={`${currentProjectName} 平台自优化规范与专属诊断技能库 (${activeLearnings.length})`}
    >
      <div className="cc-so-stack cc-so-learnings">
        <div className="cc-so-flex-between">
          <span style={{ fontSize: 'var(--fs-meta)', color: 'var(--dim)' }}>
            沉淀于仓库自身的工程规范（<code className="mono">AGENTS.md / .agents/rules/</code>，同步 CLAUDE/GEMINI）与专属诊断技能
          </span>
          <div className="cc-so-flex-wrap">
            {hasOtherProjectLearnings && (
              <div className="v3-segmented cc-so-subtabs" role="group" aria-label="项目范围切换">
                <button
                  type="button"
                  className={scopeMode === 'current_project' ? 'active' : ''}
                  aria-pressed={scopeMode === 'current_project'}
                  onClick={() => setScopeMode('current_project')}
                >
                  仅当前项目 ({currentProjectLearnings.length})
                </button>
                <button
                  type="button"
                  className={scopeMode === 'all_projects' ? 'active' : ''}
                  aria-pressed={scopeMode === 'all_projects'}
                  onClick={() => setScopeMode('all_projects')}
                >
                  全部项目 ({allProjectLearnings.length})
                </button>
              </div>
            )}
            <div className="v3-segmented cc-so-subtabs" role="group" aria-label="筛选 CC-AGENT 项目沉淀" style={{ flexWrap: 'wrap' }}>
              <button
                type="button"
                className={filter === 'all' ? 'active' : ''}
                aria-pressed={filter === 'all'}
                onClick={() => onChangeFilter('all')}
              >
                全部项目沉淀
              </button>
              <button
                type="button"
                className={filter === 'proposed' ? 'active' : ''}
                aria-pressed={filter === 'proposed'}
                onClick={() => onChangeFilter('proposed')}
              >
                待审批 ({proposedCount})
              </button>
              <button
                type="button"
                className={filter === 'project_rule' ? 'active' : ''}
                aria-pressed={filter === 'project_rule'}
                onClick={() => onChangeFilter('project_rule')}
              >
                架构与交互规范
              </button>
              <button
                type="button"
                className={filter === 'project_skill' ? 'active' : ''}
                aria-pressed={filter === 'project_skill'}
                onClick={() => onChangeFilter('project_skill')}
              >
                专属诊断技能
              </button>
            </div>
          </div>
        </div>

        {/* Pending Approval Guide Banner */}
        {proposedCount > 0 && (
          <div className="cc-so-triage-banner is-amber" data-testid="project-learnings-triage-banner">
            <div className="cc-so-flex-between">
              <span style={{ fontSize: 'var(--fs-meta)', color: 'var(--ink)' }}>
                有 <strong>{proposedCount}</strong> 条项目规范提案等待审批（L5 后台巡检默认只提议，经确认后写入仓库）。
              </span>
              <div className="cc-so-flex-wrap">
                {filter !== 'proposed' && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => onChangeFilter('proposed')}
                  >
                    仅看待审批 ({proposedCount})
                  </Button>
                )}
                {onOpenResidentSession && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={onOpenResidentSession}
                  >
                    去管家会话预审 →
                  </Button>
                )}
              </div>
            </div>
            <div className="cc-so-triage-guide">
              每张卡片已直出「<strong>什么问题 → 要写入什么内容 → 生效影响</strong>」，勾选后可一键<strong>批量应用到仓库</strong>（自动安全合并并保留回滚快照）或<strong>批量归档</strong>。
            </div>
          </div>
        )}

        {/* Quick-Select & Batch Action Bar */}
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
          <div className="cc-so-stack" style={{ gap: 8 }}>
            {visibleLearnings.map((item) => {
              const checked = selectedIds.has(item.id);
              const { preview, truncated } = extractLearningPreview(item.contentMarkdown, 3);
              const impact = formatLearningImpactText(item);
              const problemText = item.problemSummary || item.rootCause;
              return (
                <div
                  key={item.id}
                  data-testid={`project-learning-card-${item.id}`}
                  className={`cc-so-well cc-so-triage-card${checked ? ' is-selected' : ''}`}
                >
                  {/* Row 1: Checkbox + Title + Status + Actions */}
                  <div className="cc-so-triage-card-head">
                    <div className="cc-so-triage-title-wrap">
                      <label className="cc-so-check-hit">
                        <input
                          type="checkbox"
                          className="cc-so-checkbox"
                          aria-label={`选择规范 ${item.title}`}
                          checked={checked}
                          onChange={() => toggleSelectOne(item.id)}
                        />
                      </label>
                      <div className="cc-so-flex-wrap" style={{ flex: '1 1 0%', minWidth: 0 }}>
                        <strong className="cc-so-triage-title cc-so-wrap">{item.title}</strong>
                        <Badge tone={item.status === 'applied' ? 'green' : 'amber'}>
                          {item.status === 'applied' ? '已生效' : '待确认'}
                        </Badge>
                      </div>
                    </div>
                    <div className="cc-so-flex-wrap" style={{ flexShrink: 0 }}>
                      {item.status === 'proposed' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="primary"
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

                  {/* Row 2: Structured 3-Part Decision Summary (Problem -> Rule -> Impact) */}
                  <div className="cc-so-decision-grid">
                    {problemText && (
                      <div className="cc-so-decision-row">
                        <span className="cc-so-decision-label">问题</span>
                        <div className="cc-so-decision-val cc-so-wrap">
                          <span>{item.problemSummary || item.rootCause}</span>
                          {item.problemSummary && item.rootCause && (
                            <span style={{ color: 'var(--dim)' }}>（根因：{item.rootCause}）</span>
                          )}
                        </div>
                      </div>
                    )}

                    <div className="cc-so-decision-row">
                      <span className="cc-so-decision-label">拟写入</span>
                      <div className="cc-so-decision-val">
                        <div className="cc-so-flex-wrap">
                          <code className="mono cc-so-code-chip-panel">{item.targetPath}</code>
                          {item.fixSummary && (
                            <span className="cc-so-wrap" style={{ color: 'var(--text)' }}>
                              {item.fixSummary}
                            </span>
                          )}
                        </div>
                        {preview && (
                          <pre className="mono cc-so-rule-preview">{preview}</pre>
                        )}
                      </div>
                    </div>

                    <div className="cc-so-decision-row">
                      <span className="cc-so-decision-label">影响</span>
                      <div className="cc-so-decision-val cc-so-flex-wrap">
                        <Badge tone="blue">
                          {item.category === 'project_skill' || item.kind === 'skill' ? '专属技能' : '项目规范'}
                        </Badge>
                        {impact.hasGate && <Badge tone="green">可执行门禁</Badge>}
                        <span style={{ color: 'var(--dim)' }}>{impact.impactNote}</span>
                      </div>
                    </div>
                  </div>

                  {/* Row 3: Quiet Metadata Strip */}
                  <div className="cc-so-meta-strip">
                    <span>层级：{impact.tierLabel}</span>
                    <span>
                      效用 {Math.round((item.utilityScore ?? 0.6) * 100)}%
                      {(item.exposureCount ?? 0) > 0 ? ` · 曝光 ${item.exposureCount}` : ''}
                    </span>
                    {typeof item.hitCount === 'number' && item.hitCount > 1 && (
                      <span>关联强化 ×{item.hitCount}</span>
                    )}
                    {typeof item.confidence === 'number' && <span>置信度 {item.confidence}%</span>}
                  </div>

                  {Array.isArray(item.evidence) && item.evidence.length > 0 && (
                    <details style={{ fontSize: 'var(--fs-num)', color: 'var(--dim)' }}>
                      <summary style={{ cursor: 'pointer' }}>
                        关联实证摘录 ({item.evidence.length} 条真实历史操作弧)
                      </summary>
                      <div className="cc-so-stack" style={{ gap: 4, marginTop: 6 }}>
                        {item.evidence.map((ev, idx) => (
                          <div
                            key={`${ev.arcId}_${idx}`}
                            className="cc-so-wrap"
                            style={{
                              padding: '6px 8px',
                              borderRadius: 6,
                              background: 'var(--raised)',
                              border: '1px solid var(--hair)',
                              fontSize: 'var(--fs-num)',
                            }}
                          >
                            <span style={{ color: 'var(--quiet)', marginRight: 6 }}>
                              [{ev.projectName || ev.sourceKind}
                              {ev.commitSha ? ` · ${ev.commitSha}` : ''}]
                            </span>
                            {ev.excerpt}
                          </div>
                        ))}
                      </div>
                    </details>
                  )}

                  {item.contentMarkdown && (
                    <details style={{ fontSize: 'var(--fs-num)', color: 'var(--dim)' }}>
                      <summary style={{ cursor: 'pointer' }}>
                        {truncated ? '展开查看完整沉淀正文' : '查看沉淀正文'}
                      </summary>
                      <pre
                        className="mono"
                        style={{
                          margin: '6px 0 0',
                          padding: 8,
                          borderRadius: 6,
                          background: 'var(--raised)',
                          border: '1px solid var(--hair)',
                          overflowX: 'auto',
                          whiteSpace: 'pre-wrap',
                          overflowWrap: 'anywhere',
                          fontSize: 'var(--fs-meta)',
                        }}
                      >
                        {item.contentMarkdown}
                      </pre>
                    </details>
                  )}

                  {renderRevisionsSection(item)}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Card>
  );
}
