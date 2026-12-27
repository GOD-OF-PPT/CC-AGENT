import { useState, type ReactNode } from 'react';
import { Badge, Button, Card, StatePanel } from '../../../components/ui/primitives';
import type { LearningItem } from '../../../lib/api';
import type { SelfOptBusyScopes } from './types';

export interface SelfOptProjectLearningsProps {
  learnings: LearningItem[];
  currentProjectId: string | null;
  currentProjectName: string;
  filter: 'all' | 'proposed' | 'project_rule' | 'project_skill';
  busyScopes: SelfOptBusyScopes;
  onChangeFilter: (next: 'all' | 'proposed' | 'project_rule' | 'project_skill') => void;
  onApplyLearning: (item: LearningItem) => void;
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
  renderArchiveButton,
  renderRevisionsSection,
}: SelfOptProjectLearningsProps) {
  const [scopeMode, setScopeMode] = useState<'current_project' | 'all_projects'>('current_project');

  const allProjectLearnings = learnings.filter(
    (l) => l.status !== 'archived' && l.scope !== 'global',
  );
  const currentProjectLearnings = allProjectLearnings.filter(
    (l) => !currentProjectId || !l.projectId || l.projectId === currentProjectId,
  );
  const hasOtherProjectLearnings =
    Boolean(currentProjectId) && allProjectLearnings.length > currentProjectLearnings.length;

  const activeLearnings =
    scopeMode === 'current_project' && hasOtherProjectLearnings
      ? currentProjectLearnings
      : allProjectLearnings;

  const proposedCount = activeLearnings.filter((l) => l.status === 'proposed').length;
  const visibleLearnings = activeLearnings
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
    });

  return (
    <Card
      title={`${currentProjectName} 平台自优化规范与专属诊断技能库 (${activeLearnings.length})`}
    >
      <div className="cc-so-stack">
        <div className="cc-so-flex-between">
          <span style={{ fontSize: 12, color: 'var(--dim)' }}>
            沉淀于仓库自身的工程规范（<code className="mono">AGENTS.md / .agents/rules/</code>，同步 CLAUDE/GEMINI）与专属诊断技能
          </span>
          <div className="cc-so-flex-wrap">
            {hasOtherProjectLearnings && (
              <div className="v3-segmented" role="group" aria-label="项目范围切换">
                <button
                  type="button"
                  className={scopeMode === 'current_project' ? 'active' : ''}
                  onClick={() => setScopeMode('current_project')}
                >
                  仅当前项目 ({currentProjectLearnings.length})
                </button>
                <button
                  type="button"
                  className={scopeMode === 'all_projects' ? 'active' : ''}
                  onClick={() => setScopeMode('all_projects')}
                >
                  全部项目 ({allProjectLearnings.length})
                </button>
              </div>
            )}
            <div className="v3-segmented" role="group" aria-label="筛选 CC-AGENT 项目沉淀" style={{ flexWrap: 'wrap' }}>
              <button
                type="button"
                className={filter === 'all' ? 'active' : ''}
                onClick={() => onChangeFilter('all')}
              >
                全部项目沉淀
              </button>
              <button
                type="button"
                className={filter === 'proposed' ? 'active' : ''}
                onClick={() => onChangeFilter('proposed')}
              >
                待审批 ({proposedCount})
              </button>
              <button
                type="button"
                className={filter === 'project_rule' ? 'active' : ''}
                onClick={() => onChangeFilter('project_rule')}
              >
                架构与交互规范
              </button>
              <button
                type="button"
                className={filter === 'project_skill' ? 'active' : ''}
                onClick={() => onChangeFilter('project_skill')}
              >
                专属诊断技能
              </button>
            </div>
          </div>
        </div>

        {proposedCount > 0 && filter !== 'proposed' && (
          <div
            className="cc-so-flex-between"
            style={{
              padding: '8px 10px',
              borderRadius: 8,
              background: 'var(--well)',
              border: '1px solid var(--amber)',
            }}
          >
            <span style={{ fontSize: 12, color: 'var(--ink)' }}>
              有 <strong>{proposedCount}</strong> 条项目规范提案等待审批（L5 后台巡检默认只提议，经确认后写入仓库）。
            </span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => onChangeFilter('proposed')}
            >
              仅看待审批 ({proposedCount})
            </Button>
          </div>
        )}

        {visibleLearnings.length === 0 ? (
          <StatePanel
            variant="empty"
            title={filter === 'proposed' ? '当前没有待审批的项目规范提案' : '暂无项目自优化规范'}
            description={
              filter === 'proposed'
                ? '所有项目规范提案均已审批或归档。'
                : '启动巡检或向管家提报问题，修复后将自动沉淀至本库。'
            }
          />
        ) : (
          <div className="cc-so-stack" style={{ gap: 8 }}>
            {visibleLearnings.map((item) => (
              <div key={item.id} className="cc-so-well">
                <div className="cc-so-flex-between">
                  <div className="cc-so-flex-wrap">
                    <Badge tone={item.status === 'applied' ? 'green' : 'amber'}>
                      {item.status === 'applied' ? '已生效' : '待确认'}
                    </Badge>
                    <Badge tone="blue">
                      {item.category === 'project_skill' || item.kind === 'skill' ? '专属技能' : '项目规范'}
                    </Badge>
                    {item.declarativeCheck && Object.keys(item.declarativeCheck).length > 0 && (
                      <Badge tone="green">可执行门禁</Badge>
                    )}
                    <strong style={{ fontSize: 13, color: 'var(--ink)' }} className="cc-so-wrap">
                      {item.title}
                    </strong>
                  </div>
                  <div className="cc-so-flex-wrap">
                    {item.status === 'proposed' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        loading={busyScopes.learningOp === `apply:${item.id}`}
                        loadingLabel="应用中…"
                        disabled={Boolean(busyScopes.learningOp)}
                        onClick={() => onApplyLearning(item)}
                      >
                        应用到仓库
                      </Button>
                    )}
                    {renderArchiveButton(item)}
                  </div>
                </div>

                {/* De-noised metadata strip */}
                <div className="cc-so-meta-strip">
                  <code className="mono" style={{ fontSize: 11, color: 'var(--quiet)' }}>
                    {item.targetPath}
                  </code>
                  <span>
                    层级：{item.injectionTier === 'domain_triggered'
                      ? '按需挂载'
                      : item.injectionTier === 'on_demand_skill'
                        ? '按需技能'
                        : '首轮核心'}
                  </span>
                  <span>
                    效用 {Math.round((item.utilityScore ?? 0.6) * 100)}%
                    {(item.exposureCount ?? 0) > 0 ? ` · 曝光 ${item.exposureCount}` : ''}
                  </span>
                  {typeof item.hitCount === 'number' && item.hitCount > 1 && (
                    <span>关联强化 ×{item.hitCount}</span>
                  )}
                  {typeof item.confidence === 'number' && <span>置信度 {item.confidence}%</span>}
                </div>

                {(item.problemSummary || item.rootCause || item.fixSummary) && (
                  <div className="cc-so-stack" style={{ gap: 2, fontSize: 12, color: 'var(--text)' }}>
                    {item.problemSummary && <div>问题：{item.problemSummary}</div>}
                    {item.rootCause && <div style={{ color: 'var(--dim)' }}>根因：{item.rootCause}</div>}
                    {item.fixSummary && <div style={{ color: 'var(--dim)' }}>防复发约定：{item.fixSummary}</div>}
                  </div>
                )}

                {Array.isArray(item.evidence) && item.evidence.length > 0 && (
                  <details style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                    <summary style={{ cursor: 'pointer' }}>
                      关联实证摘录 ({item.evidence.length} 条真实历史操作弧)
                    </summary>
                    <div className="cc-so-stack" style={{ gap: 4, marginTop: 6 }}>
                      {item.evidence.map((ev, idx) => (
                        <div
                          key={`${ev.arcId}_${idx}`}
                          style={{
                            padding: '6px 8px',
                            borderRadius: 6,
                            background: 'var(--panel)',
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
                    <summary style={{ cursor: 'pointer' }}>查看沉淀正文</summary>
                    <pre
                      className="mono"
                      style={{
                        margin: '6px 0 0',
                        padding: 8,
                        borderRadius: 6,
                        background: 'var(--panel)',
                        overflowX: 'auto',
                        whiteSpace: 'pre-wrap',
                        fontSize: 11,
                      }}
                    >
                      {item.contentMarkdown}
                    </pre>
                  </details>
                )}

                {renderRevisionsSection(item)}
              </div>
            ))}
          </div>
        )}
      </div>
    </Card>
  );
}
