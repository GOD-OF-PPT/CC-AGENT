import { useRef, useState } from 'react';
import { Badge, Button } from '../../../components/ui/primitives';
import type {
  CcAgentSelfOptimizationStatus,
  OptimizationFindingSurface,
  ProjectFeatureDomainItem,
  ProjectFeatureNodeItem,
  ProjectOptimizationFindingItem,
  ProjectOptimizationRunItem,
} from '../../../lib/api';
import { FeatureTreePanel } from '../FeatureTreePipelinePanels';
import {
  formatFindingSeverityMeta,
  formatFindingSurfaceMeta,
  type SelfOptBusyScopes,
} from './types';

export interface SelfOptTreeAndBacklogProps {
  selfOptStatus: CcAgentSelfOptimizationStatus | null;
  latestRun: ProjectOptimizationRunItem | null;
  optimizationFindings: ProjectOptimizationFindingItem[];
  findingStatusFilter: 'open' | 'in_progress' | 'resolved' | 'dismissed' | 'all';
  findingSurfaceFilter: 'all' | OptimizationFindingSurface;
  showAllFindings: boolean;
  hasActiveOptRun: boolean;
  hostOffline: boolean;
  activeProjectId: string | null;
  busyScopes: SelfOptBusyScopes;
  onChangeFindingStatusFilter: (next: 'open' | 'in_progress' | 'resolved' | 'dismissed' | 'all') => void;
  onChangeFindingSurfaceFilter: (next: 'all' | OptimizationFindingSurface) => void;
  onToggleShowAllFindings: () => void;
  onRunFeatureTree: (opts?: { node?: ProjectFeatureNodeItem; domain?: ProjectFeatureDomainItem }) => Promise<void>;
  onSyncFeatureTree: () => Promise<void>;
  onTriggerBroadDiscovery: () => Promise<void>;
  onRepairFindings: (findingIds: string[], auditDimensionSlug?: string | null) => Promise<void>;
  onUpdateFindingStatus: (finding: ProjectOptimizationFindingItem, nextStatus: 'open' | 'dismissed') => Promise<void>;
  onTriggerDimensionScan: (slug: string, title: string, index: number, total: number) => Promise<void>;
}

export function SelfOptTreeAndBacklog({
  selfOptStatus,
  latestRun,
  optimizationFindings,
  findingStatusFilter,
  findingSurfaceFilter,
  showAllFindings,
  hasActiveOptRun,
  hostOffline,
  activeProjectId,
  busyScopes,
  onChangeFindingStatusFilter,
  onChangeFindingSurfaceFilter,
  onToggleShowAllFindings,
  onRunFeatureTree,
  onSyncFeatureTree,
  onTriggerBroadDiscovery,
  onRepairFindings,
  onUpdateFindingStatus,
  onTriggerDimensionScan,
}: SelfOptTreeAndBacklogProps) {
  const [nodeFilterKey, setNodeFilterKey] = useState<string | null>(null);
  const backlogRef = useRef<HTMLDivElement | null>(null);
  const findingsSummary = selfOptStatus?.findingsSummary ?? null;

  const filteredFindings = optimizationFindings.filter((f) => {
    if (findingStatusFilter !== 'all' && f.status !== findingStatusFilter) return false;
    if (findingSurfaceFilter !== 'all' && f.surface !== findingSurfaceFilter) return false;
    if (nodeFilterKey && f.featureNodeKey !== nodeFilterKey) return false;
    return true;
  });

  const sandboxBlocked = Boolean(busyScopes.sandboxRun) || hasActiveOptRun || hostOffline || !activeProjectId;
  const sandboxBlockedTip = hostOffline
    ? '宿主机当前离线，暂不可启动沙箱修复'
    : hasActiveOptRun
      ? '单飞保护：已有隔离沙箱运行中，完成后可再次启动'
      : busyScopes.sandboxRun
        ? '操作处理中，请稍候…'
        : !activeProjectId
          ? '请先选择目标项目'
          : undefined;

  const auditDimensions = selfOptStatus?.auditDimensions ?? [];
  const nextDim = auditDimensions.find((d) => d.isNext) ?? auditDimensions[0] ?? null;

  return (
    <div className="cc-so-stack">
      {/* 3-Level Feature Tree */}
      {selfOptStatus?.featureTree && selfOptStatus.featureTree.domains.length > 0 && (
        <FeatureTreePanel
          featureTree={selfOptStatus.featureTree}
          latestRun={latestRun}
          busyKey={busyScopes.sandboxRun}
          hasActiveRun={hasActiveOptRun}
          hostOffline={hostOffline}
          onRunNextAuto={() => onRunFeatureTree()}
          onRunDomain={(dom) => onRunFeatureTree({ domain: dom })}
          onRunNode={(node) => onRunFeatureTree({ node })}
          onSyncTree={onSyncFeatureTree}
          onJumpToFindings={(nodeKey) => {
            setNodeFilterKey(nodeKey);
            onChangeFindingStatusFilter('open');
            onChangeFindingSurfaceFilter('all');
            backlogRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
          }}
        />
      )}

      {/* Findings Backlog */}
      <div
        ref={backlogRef}
        className="cc-so-panel"
        data-testid="optimization-findings-backlog"
      >
        <div className="cc-so-flex-between">
          <div className="cc-so-flex-wrap">
            <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--ink)' }}>
              待优化问题池（扫修分离 Backlog）
            </span>
            <Badge tone={(findingsSummary?.open ?? 0) > 0 ? 'purple' : 'default'}>
              待修 {findingsSummary?.open ?? 0}
            </Badge>
            {(findingsSummary?.openBySurface?.ui_ux ?? 0) > 0 && (
              <Badge tone="purple">🎨 界面/交互 {findingsSummary!.openBySurface.ui_ux}</Badge>
            )}
            {(findingsSummary?.inProgress ?? 0) > 0 && (
              <Badge tone="amber">修复中 {findingsSummary!.inProgress}</Badge>
            )}
            {(findingsSummary?.resolved ?? 0) > 0 && (
              <Badge tone="green">已解决 {findingsSummary!.resolved}</Badge>
            )}
          </div>
          <div className="cc-so-flex-wrap">
            {optimizationFindings.length === 0 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-tip={sandboxBlocked ? sandboxBlockedTip : undefined}
                loading={busyScopes.sandboxRun === 'broad-discovery'}
                loadingLabel="扫描入池中…"
                disabled={sandboxBlocked}
                onClick={() => void onTriggerBroadDiscovery()}
              >
                全仓深度扫描入池
              </Button>
            )}
            {(findingsSummary?.open ?? 0) > 0 && (
              <Button
                type="button"
                size="sm"
                variant="primary"
                data-tip={sandboxBlocked ? sandboxBlockedTip : undefined}
                loading={Boolean(busyScopes.sandboxRun && busyScopes.sandboxRun.startsWith('repair-finding:'))}
                loadingLabel="沙箱启动中…"
                disabled={sandboxBlocked}
                onClick={() => {
                  const openPool = optimizationFindings.filter((f) => f.status === 'open');
                  const topLead = openPool[0];
                  if (!topLead) return;
                  const batchIds = openPool
                    .filter((f) => f.disposalTrack === topLead.disposalTrack)
                    .slice(0, 2)
                    .map((f) => f.id);
                  void onRepairFindings(batchIds, topLead.auditDimension);
                }}
              >
                按优先级沙箱修复下一批
              </Button>
            )}
          </div>
        </div>

        {nodeFilterKey && (
          <div className="cc-so-flex-between" style={{ padding: '5px 8px', borderRadius: 6, background: 'var(--well)' }}>
            <span style={{ fontSize: 11.5, color: 'var(--ink)' }}>
              已联动筛选节点：<code className="mono">{nodeFilterKey}</code>
            </span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setNodeFilterKey(null)}
            >
              清除节点筛选
            </Button>
          </div>
        )}

        {optimizationFindings.length > 0 && (
          <div className="cc-so-flex-wrap">
            {(
              [
                { key: 'open', label: `待修复 (${findingsSummary?.open ?? 0})` },
                { key: 'in_progress', label: `修复中 (${findingsSummary?.inProgress ?? 0})` },
                { key: 'resolved', label: `已解决 (${findingsSummary?.resolved ?? 0})` },
                { key: 'dismissed', label: `已忽略 (${findingsSummary?.dismissed ?? 0})` },
                { key: 'all', label: `全部 (${findingsSummary?.total ?? optimizationFindings.length})` },
              ] as const
            ).map((st) => (
              <Button
                key={st.key}
                type="button"
                size="sm"
                variant={findingStatusFilter === st.key ? 'primary' : 'ghost'}
                onClick={() => onChangeFindingStatusFilter(st.key)}
              >
                {st.label}
              </Button>
            ))}
            <span style={{ color: 'var(--hair)' }}>|</span>
            {(
              [
                { key: 'all', label: '全维度' },
                { key: 'ui_ux', label: '🎨 界面/交互' },
                { key: 'cloud', label: '☁️ Cloud' },
                { key: 'host', label: '⚙️ Go Host' },
                { key: 'boundary', label: '🛡️ 六维边界' },
                { key: 'tests', label: '🧪 测试缺口' },
              ] as const
            ).map((sf) => (
              <Button
                key={sf.key}
                type="button"
                size="sm"
                variant={findingSurfaceFilter === sf.key ? 'primary' : 'ghost'}
                onClick={() => onChangeFindingSurfaceFilter(sf.key)}
              >
                {sf.label}
              </Button>
            ))}
          </div>
        )}

        {filteredFindings.length === 0 ? (
          <div style={{ fontSize: 11.5, color: 'var(--dim)', padding: '4px 2px', lineHeight: 1.5 }}>
            {optimizationFindings.length === 0
              ? '问题池暂无沉淀条目。可通过顶部「一键启动巡检 ▾ → 全仓深度扫描入池」一次性扫描出带源码实证的待修问题，随后分批进隔离沙箱闭环修复。'
              : '当前筛选条件下暂无匹配问题条目。'}
          </div>
        ) : (
          <div className="cc-so-stack" style={{ gap: 6 }}>
            {(showAllFindings ? filteredFindings : filteredFindings.slice(0, 12)).map((finding) => {
              const surfaceMeta = formatFindingSurfaceMeta(finding.surface);
              const sevMeta = formatFindingSeverityMeta(finding.severity);
              const isFindingBusy = busyScopes.findingOp === finding.id;
              return (
                <div
                  key={finding.id}
                  data-testid={`opt-finding-${finding.id}`}
                  className="cc-so-well"
                  style={{ gap: 5 }}
                >
                  <div className="cc-so-flex-between">
                    <div className="cc-so-flex-wrap">
                      <Badge tone={sevMeta.tone}>{sevMeta.label}</Badge>
                      <Badge tone={surfaceMeta.tone}>{surfaceMeta.label}</Badge>
                      <Badge tone={finding.disposalTrack === 'ui_review_card' ? 'purple' : 'green'}>
                        {finding.disposalTrack === 'ui_review_card' ? '预览确认合入' : '全绿自动合入'}
                      </Badge>
                      {finding.status === 'in_progress' && <Badge tone="amber">沙箱修复中</Badge>}
                      {finding.status === 'resolved' && (
                        <Badge tone="green">
                          已解决{finding.resolvedCommitSha ? ` #${finding.resolvedCommitSha.slice(0, 8)}` : ''}
                        </Badge>
                      )}
                      {finding.status === 'dismissed' && <Badge tone="default">已忽略</Badge>}
                      {finding.attemptCount >= 3 && finding.status === 'open' && (
                        <Badge tone="red">多次门禁未过 · 建议人工审查</Badge>
                      )}
                    </div>
                    <div className="cc-so-flex-wrap">
                      {finding.status === 'open' && (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            variant="primary"
                            data-tip={sandboxBlocked ? sandboxBlockedTip : undefined}
                            loading={busyScopes.sandboxRun === `repair-finding:${finding.id}`}
                            loadingLabel="启动沙箱…"
                            disabled={sandboxBlocked}
                            onClick={() => void onRepairFindings([finding.id], finding.auditDimension)}
                          >
                            立即沙箱修复
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            loading={isFindingBusy}
                            disabled={Boolean(busyScopes.findingOp)}
                            onClick={() => void onUpdateFindingStatus(finding, 'dismissed')}
                          >
                            忽略
                          </Button>
                        </>
                      )}
                      {finding.status === 'dismissed' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          loading={isFindingBusy}
                          disabled={Boolean(busyScopes.findingOp)}
                          onClick={() => void onUpdateFindingStatus(finding, 'open')}
                        >
                          重新打开
                        </Button>
                      )}
                    </div>
                  </div>
                  <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--ink)' }} className="cc-so-wrap">
                    {finding.title}
                  </div>
                  {finding.description && finding.description !== finding.title && (
                    <div style={{ fontSize: 11.5, color: 'var(--text)', lineHeight: 1.48 }} className="cc-so-wrap">
                      {finding.description}
                    </div>
                  )}
                  {finding.evidence && (
                    <div style={{ fontSize: 11, color: 'var(--dim)' }} className="cc-so-wrap">
                      源码实证：{finding.evidence}
                    </div>
                  )}
                  {finding.lastError && finding.status === 'open' && (
                    <div style={{ fontSize: 11, color: 'var(--red)' }} className="cc-so-wrap">
                      上次未合入原因：{finding.lastError}
                    </div>
                  )}
                  {finding.filePaths.length > 0 && (
                    <div className="cc-so-flex-wrap">
                      {finding.filePaths.slice(0, 6).map((fp) => (
                        <code key={fp} className="mono cc-so-code-chip-panel">
                          {fp}
                        </code>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
            {filteredFindings.length > 12 && (
              <div className="cc-so-flex-between" style={{ paddingTop: 2 }}>
                <span style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                  {showAllFindings
                    ? `已显示全部 ${filteredFindings.length} 条问题`
                    : `当前显示前 12 条（共 ${filteredFindings.length} 条匹配问题）`}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={onToggleShowAllFindings}
                >
                  {showAllFindings ? '收起问题列表' : `展开全部 (${filteredFindings.length})`}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Collapsible 6-Dimension Wheel */}
      {auditDimensions.length > 0 && (
        <details
          className="cc-so-panel"
          open={!(selfOptStatus?.featureTree?.domains?.length)}
        >
          <summary style={{ cursor: 'pointer', fontSize: 12, fontWeight: 600, color: 'var(--ink)' }}>
            全局 {auditDimensions.length} 维轮巡定向入口
            {nextDim ? `（下一轮重点：维度 ${nextDim.index + 1}/${auditDimensions.length} · ${nextDim.title}）` : ''}
          </summary>
          <div className="cc-so-grid-dims" style={{ marginTop: 8 }}>
            {auditDimensions.map((dim) => (
              <div
                key={dim.slug}
                style={{
                  padding: '8px 10px',
                  borderRadius: 6,
                  background: dim.isNext ? 'var(--well)' : 'var(--panel)',
                  border: dim.isNext ? '1px solid var(--accent, var(--ink))' : '1px solid var(--hair)',
                  display: 'grid',
                  gridTemplateColumns: 'minmax(0, 1fr)',
                  gap: 4,
                  minWidth: 0,
                }}
              >
                <div className="cc-so-flex-between">
                  <span style={{ fontSize: 11, color: 'var(--dim)' }}>
                    维度 {dim.index + 1}/{auditDimensions.length}
                  </span>
                  <div className="cc-so-flex-wrap">
                    {dim.isNext && <Badge tone="purple">下一轮重点</Badge>}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      data-tip={sandboxBlocked ? sandboxBlockedTip : undefined}
                      loading={busyScopes.sandboxRun === `dim-scan:${dim.slug}`}
                      loadingLabel="启动中…"
                      disabled={sandboxBlocked}
                      onClick={() =>
                        void onTriggerDimensionScan(dim.slug, dim.title, dim.index, auditDimensions.length)
                      }
                    >
                      定向扫描
                    </Button>
                  </div>
                </div>
                <strong style={{ fontSize: 12, color: 'var(--ink)' }}>{dim.title}</strong>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
