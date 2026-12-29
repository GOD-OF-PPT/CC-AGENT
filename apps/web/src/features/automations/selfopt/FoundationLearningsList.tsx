import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Badge, Button, StatePanel } from '../../../components/ui/primitives';
import { useConfirmArm } from '../../../components/ui/ConfirmArm';
import type { LearningItem } from '../../../lib/api';
import { extractLearningPreview, formatLearningImpactText } from './learningHelpers';

export type FoundationFilter =
  | 'all'
  | 'proposed'
  | 'persona_style'
  | 'expression_defect'
  | 'defect_guardrail'
  | 'portable_skill';

export interface FoundationLearningsListProps {
  learnings: LearningItem[];
  filter: FoundationFilter;
  busyKey: string | null;
  onChangeFilter: (next: FoundationFilter) => void;
  onApplySingle: (item: LearningItem) => Promise<void>;
  onBatchAction: (ids: string[], action: 'apply' | 'archive') => Promise<boolean>;
  renderArchiveButton: (item: LearningItem) => ReactNode;
  renderRevisionsSection: (item: LearningItem) => ReactNode;
}

function categoryLabel(item: LearningItem): string {
  switch (item.category) {
    case 'persona_style':
      return '个人风格';
    case 'expression_defect':
      return '表达缺陷转译';
    case 'defect_guardrail':
      return '工程盲区护栏';
    case 'portable_skill':
      return '跨项目技能';
    default:
      return item.kind === 'skill' ? '全局技能' : '全局规则';
  }
}

export function FoundationLearningsList({
  learnings,
  filter,
  busyKey,
  onChangeFilter,
  onApplySingle,
  onBatchAction,
  renderArchiveButton,
  renderRevisionsSection,
}: FoundationLearningsListProps) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const batchArchiveConfirm = useConfirmArm(3500);

  const globalActiveLearnings = useMemo(
    () => learnings.filter((l) => l.status !== 'archived' && l.scope === 'global'),
    [learnings],
  );
  const globalProposedCount = useMemo(
    () => globalActiveLearnings.filter((l) => l.status === 'proposed').length,
    [globalActiveLearnings],
  );
  const visibleLearnings = useMemo(
    () =>
      globalActiveLearnings
        .filter((l) => {
          if (filter === 'all') return true;
          if (filter === 'proposed') return l.status === 'proposed';
          return l.category === filter;
        })
        .sort((a, b) => {
          if (a.status === 'proposed' && b.status !== 'proposed') return -1;
          if (a.status !== 'proposed' && b.status === 'proposed') return 1;
          return 0;
        }),
    [globalActiveLearnings, filter],
  );

  // Prune stale IDs whenever learnings refresh
  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const validIds = new Set(globalActiveLearnings.map((l) => l.id));
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [globalActiveLearnings]);

  const learningById = useMemo(
    () => new Map(globalActiveLearnings.map((l) => [l.id, l])),
    [globalActiveLearnings],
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
  const anyBusy = Boolean(busyKey);

  // Auto-disarm stale batchArchiveConfirm when selection empties, list empties, or busy
  useEffect(() => {
    if (
      batchArchiveConfirm.armed &&
      (selectedAllIds.length === 0 || visibleLearnings.length === 0 || anyBusy)
    ) {
      batchArchiveConfirm.disarm();
    }
  }, [
    batchArchiveConfirm.armed,
    batchArchiveConfirm.disarm,
    selectedAllIds.length,
    visibleLearnings.length,
    anyBusy,
  ]);

  // Disarm pending batch archive confirmation on filter switch
  useEffect(() => {
    batchArchiveConfirm.disarm();
  }, [filter, batchArchiveConfirm.disarm]);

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

  async function handleBatch(ids: string[], action: 'apply' | 'archive') {
    if (anyBusy) return;
    if (ids.length === 0) return;
    const ok = await onBatchAction(ids, action);
    if (ok) clearSelection();
  }

  return (
    <div className="cc-so-root cc-so-stack">
      <div className="cc-so-flex-between">
        <span style={{ fontSize: 12, color: 'var(--dim)' }}>
          全局个人助手基座自动注入所有项目首轮会话；L5 后台洗炼与跨项目晋升默认进入待审批，人工确认后生效并同步至宿主机 <code className="mono">~/.agents/</code>
        </span>
        <div className="v3-segmented cc-so-subtabs" role="group" aria-label="筛选底座记忆分类" style={{ flexWrap: 'wrap' }}>
          <button
            type="button"
            className={filter === 'all' ? 'active' : ''}
            aria-pressed={filter === 'all'}
            onClick={() => onChangeFilter('all')}
          >
            全部底座
          </button>
          <button
            type="button"
            className={filter === 'proposed' ? 'active' : ''}
            aria-pressed={filter === 'proposed'}
            onClick={() => onChangeFilter('proposed')}
          >
            待审批 ({globalProposedCount})
          </button>
          <button
            type="button"
            className={filter === 'persona_style' ? 'active' : ''}
            aria-pressed={filter === 'persona_style'}
            onClick={() => onChangeFilter('persona_style')}
          >
            个人风格
          </button>
          <button
            type="button"
            className={filter === 'expression_defect' ? 'active' : ''}
            aria-pressed={filter === 'expression_defect'}
            onClick={() => onChangeFilter('expression_defect')}
          >
            表达缺陷转译
          </button>
          <button
            type="button"
            className={filter === 'defect_guardrail' ? 'active' : ''}
            aria-pressed={filter === 'defect_guardrail'}
            onClick={() => onChangeFilter('defect_guardrail')}
          >
            工程盲区护栏
          </button>
          <button
            type="button"
            className={filter === 'portable_skill' ? 'active' : ''}
            aria-pressed={filter === 'portable_skill'}
            onClick={() => onChangeFilter('portable_skill')}
          >
            跨项目技能
          </button>
        </div>
      </div>

      {globalProposedCount > 0 && (
        <div className="cc-so-triage-banner is-amber" data-testid="foundation-learnings-triage-banner">
          <div className="cc-so-flex-between">
            <span style={{ fontSize: 12, color: 'var(--ink)' }}>
              有 <strong>{globalProposedCount}</strong> 条 L5 自进化提案等待人工审批（未审批前不会自动注入或改写宿主机规则）。
            </span>
            {filter !== 'proposed' && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => onChangeFilter('proposed')}
              >
                仅看待审批 ({globalProposedCount})
              </Button>
            )}
          </div>
          <div className="cc-so-triage-guide">
            每张卡片已直出「<strong>现象/问题 → 拟写入规则 → 全局影响</strong>」，勾选后可一键<strong>批量全局生效</strong>或<strong>批量归档</strong>。
          </div>
        </div>
      )}

      {visibleLearnings.length > 0 && (
        <div
          className={`cc-so-batch-bar${selectedAllIds.length > 0 ? ' is-active' : ''}`}
          data-testid="foundation-learnings-batch-bar"
        >
          <div className="cc-so-batch-select-strip">
            <label className="cc-so-check-label">
              <input
                type="checkbox"
                className="cc-so-checkbox"
                aria-label="全选当前底座记忆列表"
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
              <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--ink)' }}>
                已选 {selectedAllIds.length} 条
                {hiddenSelectedCount > 0 ? `（含其他筛选 ${hiddenSelectedCount} 条）` : ''}
              </span>
              {selectedProposedIds.length > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  loading={busyKey === 'batch:apply'}
                  loadingLabel="批量生效中…"
                  disabled={anyBusy}
                  onClick={() => void handleBatch(selectedProposedIds, 'apply')}
                >
                  批量全局生效 ({selectedProposedIds.length})
                </Button>
              )}
              {selectedAllIds.length > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant={batchArchiveConfirm.armed ? 'danger' : 'ghost'}
                  data-tip={
                    batchArchiveConfirm.armed
                      ? '3.5 秒内再次点击确认批量归档，按 Esc 取消'
                      : undefined
                  }
                  loading={busyKey === 'batch:archive'}
                  loadingLabel="批量归档中…"
                  disabled={anyBusy}
                  onClick={() =>
                    batchArchiveConfirm.trigger(() => handleBatch(selectedAllIds, 'archive'))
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
        globalActiveLearnings.length > 0 && filter !== 'all' ? (
          <StatePanel
            variant="filtered-empty"
            title={filter === 'proposed' ? '当前没有待审批的底座提案' : '当前分类下暂无匹配底座记忆'}
            description={
              filter === 'proposed'
                ? '所有 L5 底座自进化提案均已审批或归档，可切换查看全部底座记忆。'
                : '可切换查看全部底座以检视其他分类的记忆沉淀。'
            }
            actionLabel="查看全部底座"
            onAction={() => onChangeFilter('all')}
          />
        ) : (
          <StatePanel
            variant="empty"
            title={filter === 'proposed' ? '当前没有待审批的底座提案' : '暂无匹配底座记忆'}
            description={
              filter === 'proposed'
                ? '所有 L5 底座自进化提案均已审批或归档。'
                : '点击上方「运行历史清洗洗炼」或「AI 模型洗炼」，即可持续沉淀个人风格与人类表达转译规则。'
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
                data-testid={`foundation-learning-card-${item.id}`}
                className={`cc-so-well cc-so-triage-card${checked ? ' is-selected' : ''}`}
              >
                {/* Row 1: Checkbox + Title + Status + Actions */}
                <div className="cc-so-triage-card-head">
                  <div className="cc-so-triage-title-wrap">
                    <label className="cc-so-check-hit">
                      <input
                        type="checkbox"
                        className="cc-so-checkbox"
                        aria-label={`选择底座记忆 ${item.title}`}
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
                        loading={busyKey === `apply:${item.id}`}
                        loadingLabel="应用中…"
                        disabled={anyBusy}
                        onClick={() => void onApplySingle(item)}
                      >
                        全局生效
                      </Button>
                    )}
                    {renderArchiveButton(item)}
                  </div>
                </div>

                {/* Row 2: Structured 3-Part Decision Summary */}
                <div className="cc-so-decision-grid">
                  {problemText && (
                    <div className="cc-so-decision-row">
                      <span className="cc-so-decision-label">现象</span>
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
                      {preview && <pre className="mono cc-so-rule-preview">{preview}</pre>}
                    </div>
                  </div>

                  <div className="cc-so-decision-row">
                    <span className="cc-so-decision-label">影响</span>
                    <div className="cc-so-decision-val cc-so-flex-wrap">
                      <Badge tone="purple">自进化底座</Badge>
                      <Badge
                        tone={
                          item.category === 'expression_defect'
                            ? 'blue'
                            : item.category === 'defect_guardrail'
                              ? 'amber'
                              : 'default'
                        }
                      >
                        {categoryLabel(item)}
                      </Badge>
                      {impact.hasGate && <Badge tone="green">可执行门禁</Badge>}
                      <span style={{ color: 'var(--dim)' }}>{impact.impactNote}</span>
                    </div>
                  </div>
                </div>

                {/* Row 3: Quiet Meta Strip */}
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
                  <details style={{ fontSize: 11.5, color: 'var(--dim)' }}>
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
                            fontSize: 11.5,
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
                  <details style={{ fontSize: 11.5, color: 'var(--dim)' }}>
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
                        fontSize: 11,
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
  );
}
