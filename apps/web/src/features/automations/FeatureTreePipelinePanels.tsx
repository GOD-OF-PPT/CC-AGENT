import type { HarnessKind } from '@cc-agent/protocol';
import { useEffect, useState } from 'react';
import { Badge, Banner, Button, StudioSelect } from '../../components/ui/primitives';
import type {
  ExecutorFallbackSlot,
  ModelChannelItem,
  OptimizationAgentRole,
  OptimizationBaselineSyncInfo,
  OptimizationStageRecord,
  ProjectFeatureDomainItem,
  ProjectFeatureNodeItem,
  ProjectFeatureTreeView,
  ProjectOptimizationRunItem,
  RoleExecutorOverrides,
  StoredHarnessCatalogItem,
} from '../../lib/api';
import {
  EFFORT_LABELS,
  formatModelOptionLabel,
  resolveChannelModels,
  resolveHarnessModels,
} from '../../lib/modelCatalog';

export const SIX_ROLE_ORDER: readonly OptimizationAgentRole[] = [
  'scanner',
  'architect',
  'implementer',
  'reviewer',
  'tester',
  'evolver',
] as const;

export const SIX_ROLE_DISPLAY: Record<
  OptimizationAgentRole,
  { index: number; shortLabel: string; fullLabel: string; hint: string }
> = {
  scanner: {
    index: 1,
    shortLabel: '① 扫描',
    fullLabel: '① 扫描 Agent (Scanner)',
    hint: '只读穿透端到端链路，健康即秒停置入冷却期',
  },
  architect: {
    index: 2,
    shortLabel: '② 方案',
    fullLabel: '② 方案 Agent (Architect)',
    hint: '确定根因改动契约、文件白名单与反微补丁检查（可配高推理模型）',
  },
  implementer: {
    index: 3,
    shortLabel: '③ 修复',
    fullLabel: '③ 修复 Agent (Implementer)',
    hint: '严格在白名单内实施代码改动并承接审核/测试返工',
  },
  reviewer: {
    index: 4,
    shortLabel: '④ 审核',
    fullLabel: '④ 审核 Agent (Reviewer)',
    hint: '独立上下文双轴盲审 Diff 与不变量（可配高推理模型）',
  },
  tester: {
    index: 5,
    shortLabel: '⑤ 测试',
    fullLabel: '⑤ 测试 Agent (Tester)',
    hint: '模块定向单测/假时钟组件内环 + 四重硬门禁',
  },
  evolver: {
    index: 6,
    shortLabel: '⑥ 反馈',
    fullLabel: '⑥ 反馈 Agent (Evolver)',
    hint: '更新节点健康度与冷却期、沉淀经验到记忆底座并执行合入处置',
  },
};

function formatBaselineBadge(sync: OptimizationBaselineSyncInfo | null | undefined): {
  tone: 'green' | 'blue' | 'amber' | 'red' | 'default';
  label: string;
} | null {
  if (!sync) return null;
  switch (sync.status) {
    case 'synced':
      return { tone: 'green', label: `远端基线已对齐${sync.headSha ? ` #${sync.headSha}` : ''}` };
    case 'fast_forwarded':
      return {
        tone: 'green',
        label: `开跑前已自动快进对齐 origin (+${sync.remoteAhead})${sync.headSha ? ` #${sync.headSha}` : ''}`,
      };
    case 'branched_from_origin':
      return {
        tone: 'blue',
        label: `主目录有未提交改动，已安全基于 origin 分支开跑 (+${sync.remoteAhead})`,
      };
    case 'local_ahead':
      return {
        tone: 'amber',
        label: `本地领先 origin ${sync.localAhead} 个提交待推送`,
      };
    case 'diverged':
      return {
        tone: 'red',
        label: `本地与 origin 分叉（领先 ${sync.localAhead} / 落后 ${sync.remoteAhead} · 已转为预览确认）`,
      };
    default:
      return { tone: 'default', label: '离线/无远端基线（使用本地主分支）' };
  }
}

function formatNodeHealthMeta(node: ProjectFeatureNodeItem): {
  tone: 'default' | 'green' | 'amber' | 'purple' | 'blue';
  label: string;
} {
  if (node.healthStatus === 'running') {
    return { tone: 'blue', label: '6-Agent 运行中' };
  }
  if (node.healthStatus === 'consolidate_arch' || node.consecPatchCount >= 3) {
    return { tone: 'purple', label: `需架构收敛 (连修 ${node.consecPatchCount} 次)` };
  }
  if (node.healthStatus === 'healthy_cooldown' && node.inCooldown) {
    const until = node.cooldownUntil ? new Date(node.cooldownUntil) : null;
    const hhmm =
      until && !Number.isNaN(until.getTime())
        ? `${String(until.getHours()).padStart(2, '0')}:${String(until.getMinutes()).padStart(2, '0')}`
        : '';
    return { tone: 'green', label: hhmm ? `健康冷却至 ${hhmm}` : '健康冷却中' };
  }
  if (node.healthStatus === 'needs_attention' || node.openFindingsCount > 0 || node.recentErrorSignals > 0) {
    return { tone: 'amber', label: '待优化' };
  }
  if (node.scanCount === 0 || node.healthStatus === 'unscanned') {
    return { tone: 'default', label: '未扫冷区' };
  }
  return { tone: 'green', label: `健康 (${node.healthScore}分)` };
}

function formatStageTone(status: OptimizationStageRecord['status']): 'default' | 'green' | 'amber' | 'purple' | 'red' | 'blue' {
  if (status === 'passed') return 'green';
  if (status === 'running') return 'purple';
  if (status === 'rework') return 'amber';
  if (status === 'failed') return 'red';
  return 'default';
}

function formatStageGlyph(status: OptimizationStageRecord['status']): string {
  if (status === 'passed') return '✓';
  if (status === 'running') return '●';
  if (status === 'rework') return '↺';
  if (status === 'failed') return '✗';
  if (status === 'skipped') return '–';
  return '○';
}

function formatDurationShort(ms?: number | null): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '';
  if (ms < 1000) return `${ms}ms`;
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m${sec % 60}s`;
}

export function normalizeDisplayStageStatus(
  status: OptimizationStageRecord['status'],
  runStatus?: string | null,
): OptimizationStageRecord['status'] {
  if (!runStatus || runStatus === 'running' || runStatus === 'verifying') {
    return status;
  }
  if (status === 'running') {
    return runStatus === 'gate_failed' ? 'failed' : 'passed';
  }
  if (status === 'pending') {
    return 'skipped';
  }
  return status;
}

export function SixRoleMiniBadges({
  stages,
  reworkRound,
  runStatus,
}: {
  stages?: OptimizationStageRecord[];
  reworkRound?: number;
  runStatus?: string | null;
}) {
  if (!stages || stages.length === 0) return null;
  const stageMap = new Map(stages.map((s) => [s.role, s]));
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
      {SIX_ROLE_ORDER.map((role) => {
        const rec = stageMap.get(role);
        const st = normalizeDisplayStageStatus(rec?.status ?? 'pending', runStatus);
        return (
          <Badge key={role} tone={formatStageTone(st)}>
            {formatStageGlyph(st)} {SIX_ROLE_DISPLAY[role].shortLabel}
          </Badge>
        );
      })}
      {(reworkRound ?? 0) > 0 && <Badge tone="amber">返工 {reworkRound}/2</Badge>}
    </div>
  );
}

export function SixRolePipelinePanel({
  run,
  onOpenTask,
}: {
  run: ProjectOptimizationRunItem;
  onOpenTask?: (taskId: string) => void;
}) {
  const stages = (run.stages ?? []).map((s) => ({
    ...s,
    status: normalizeDisplayStageStatus(s.status, run.status),
  }));
  const stageMap = new Map(stages.map((s) => [s.role, s]));
  const defaultRole: OptimizationAgentRole =
    stages.find((s) => s.status === 'running')?.role ??
    stages.find((s) => s.status === 'rework' || s.status === 'failed')?.role ??
    [...stages].reverse().find((s) => s.status === 'passed')?.role ??
    'scanner';
  const [selectedRole, setSelectedRole] = useState<OptimizationAgentRole>(defaultRole);

  useEffect(() => {
    setSelectedRole(defaultRole);
  }, [run.id, run.pipelineStage, run.reworkRound]);

  if (stages.length === 0) return null;

  const activeRec = stageMap.get(selectedRole) ?? null;
  const baselineBadge = formatBaselineBadge(run.baselineSync);
  const isHealthyEarlyStop =
    run.status === 'clean_noop' &&
    stageMap.get('scanner')?.verdict === 'HEALTHY_NOOP';

  return (
    <div
      data-testid="optimization-six-role-pipeline"
      style={{
        display: 'grid',
        gap: 8,
        padding: '10px 12px',
        borderRadius: 8,
        background: 'var(--panel)',
        border: '1px solid var(--hair)',
        minWidth: 0,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 6,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
          <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--ink)' }}>
            6 角色多 Agent 关注点分离流水线
          </span>
          {run.featureNodeTitle && (
            <Badge tone="blue">{run.featureNodeTitle}</Badge>
          )}
          {run.changeKind && (
            <Badge tone={run.changeKind === 'ui_ux' || run.changeKind === 'arch_consolidation' ? 'purple' : 'default'}>
              {run.changeKind === 'ui_ux'
                ? '显性 UI 升级'
                : run.changeKind === 'arch_consolidation'
                  ? '架构收敛重构'
                  : run.changeKind === 'test_gap'
                    ? '定向测试补齐'
                    : '底层缺陷边界'}
            </Badge>
          )}
          {(run.reworkRound ?? 0) > 0 && (
            <Badge tone="amber">审测返工 {run.reworkRound}/2</Badge>
          )}
          {isHealthyEarlyStop && (
            <Badge tone="green">健康秒停 · 跳过后 4 角色</Badge>
          )}
          {baselineBadge && (
            <Badge tone={baselineBadge.tone}>{baselineBadge.label}</Badge>
          )}
        </div>
        {run.candidateTaskId && onOpenTask && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => onOpenTask(run.candidateTaskId!)}
          >
            查看沙箱完整日志 →
          </Button>
        )}
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(126px, 1fr))',
          gap: 6,
        }}
      >
        {SIX_ROLE_ORDER.map((role) => {
          const rec = stageMap.get(role);
          const st = rec?.status ?? 'pending';
          const isSelected = selectedRole === role;
          const dur = formatDurationShort(rec?.durationMs);
          return (
            <button
              key={role}
              type="button"
              data-testid={`six-role-step-${role}`}
              aria-pressed={isSelected}
              onClick={() => setSelectedRole(role)}
              style={{
                textAlign: 'left',
                display: 'grid',
                gap: 3,
                padding: '7px 8px',
                borderRadius: 7,
                background: isSelected ? 'var(--well)' : 'transparent',
                border: isSelected
                  ? '1.5px solid var(--accent)'
                  : st === 'running'
                    ? '1px solid var(--accent)'
                    : '1px solid var(--hair)',
                cursor: 'pointer',
                minWidth: 0,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--ink)' }}>
                  {formatStageGlyph(st)} {SIX_ROLE_DISPLAY[role].shortLabel}
                </span>
                {dur && (
                  <span className="mono" style={{ fontSize: 10, color: 'var(--quiet)' }}>
                    {dur}
                  </span>
                )}
              </div>
              <div
                className="mono"
                style={{
                  fontSize: 10,
                  color: 'var(--dim)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {rec?.model ? `${rec.harness || ''}/${rec.model}` : st === 'skipped' ? '已跳过' : '待执行'}
              </div>
              {rec?.verdict && (
                <div style={{ fontSize: 10, color: 'var(--quiet)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {rec.verdict}
                </div>
              )}
            </button>
          );
        })}
      </div>

      {activeRec && (
        <div
          data-testid="six-role-stage-detail"
          style={{
            display: 'grid',
            gap: 5,
            padding: '8px 10px',
            borderRadius: 6,
            background: 'var(--well)',
            border: '1px solid var(--hair)',
            fontSize: 11.5,
            minWidth: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <strong style={{ color: 'var(--ink)' }}>{SIX_ROLE_DISPLAY[selectedRole].fullLabel}</strong>
              <Badge tone={formatStageTone(activeRec.status)}>{activeRec.verdict || activeRec.status}</Badge>
              {activeRec.model && (
                <code className="mono" style={{ fontSize: 10.5, color: 'var(--quiet)' }}>
                  {activeRec.harness}/{activeRec.model}
                  {activeRec.usedFallback ? ' · 备选兜底' : ''}
                </code>
              )}
            </div>
            <span style={{ fontSize: 11, color: 'var(--dim)' }}>
              {SIX_ROLE_DISPLAY[selectedRole].hint}
            </span>
          </div>
          <div style={{ color: 'var(--text)', lineHeight: 1.5, overflowWrap: 'anywhere' }}>
            {activeRec.summary ||
              (activeRec.status === 'running'
                ? '该角色正在独立上下文中执行…'
                : activeRec.status === 'pending'
                  ? '等待前置角色流转'
                  : '无额外摘要')}
          </div>
          {activeRec.artifactJson && Object.keys(activeRec.artifactJson).length > 0 && (
            <details style={{ marginTop: 2 }}>
              <summary style={{ cursor: 'pointer', fontSize: 11, color: 'var(--dim)' }}>
                展开结构化角色产物 JSON
              </summary>
              <pre
                className="mono"
                style={{
                  margin: '6px 0 0',
                  padding: '6px 8px',
                  borderRadius: 5,
                  background: 'var(--panel)',
                  border: '1px solid var(--hair)',
                  fontSize: 10.5,
                  lineHeight: 1.45,
                  maxHeight: 200,
                  overflow: 'auto',
                  whiteSpace: 'pre-wrap',
                  overflowWrap: 'anywhere',
                }}
              >
                {JSON.stringify(activeRec.artifactJson, null, 2)}
              </pre>
            </details>
          )}
        </div>
      )}
    </div>
  );
}

export function FeatureTreePanel({
  featureTree,
  latestRun,
  busyKey,
  hasActiveRun,
  onRunNextAuto,
  onRunDomain,
  onRunNode,
  onSyncTree,
}: {
  featureTree: ProjectFeatureTreeView;
  latestRun?: ProjectOptimizationRunItem | null;
  busyKey: string | null;
  hasActiveRun: boolean;
  onRunNextAuto: () => Promise<void>;
  onRunDomain: (domain: ProjectFeatureDomainItem) => Promise<void>;
  onRunNode: (node: ProjectFeatureNodeItem) => Promise<void>;
  onSyncTree: () => Promise<void>;
}) {
  const [expandedDomains, setExpandedDomains] = useState<Record<string, boolean>>({});
  const summary = featureTree.summary;
  const baselineBadge = formatBaselineBadge(latestRun?.baselineSync);

  useEffect(() => {
    setExpandedDomains((prev) => {
      if (Object.keys(prev).length > 0) return prev;
      const initial: Record<string, boolean> = {};
      for (const dom of featureTree.domains) {
        if (
          dom.runningNodes > 0 ||
          dom.consolidateArchNodes > 0 ||
          dom.recentErrorSignals > 0 ||
          dom.domainOrder === 1
        ) {
          initial[dom.domainKey] = true;
        }
      }
      return initial;
    });
  }, [featureTree.projectId, featureTree.domains.length]);

  const allExpanded =
    featureTree.domains.length > 0 &&
    featureTree.domains.every((d) => Boolean(expandedDomains[d.domainKey]));

  const toggleAllDomains = () => {
    const next: Record<string, boolean> = {};
    const target = !allExpanded;
    for (const d of featureTree.domains) next[d.domainKey] = target;
    setExpandedDomains(next);
  };

  return (
    <div
      data-testid="optimization-feature-tree"
      style={{
        display: 'grid',
        gap: 10,
        padding: '10px 12px',
        borderRadius: 8,
        background: 'var(--panel)',
        border: '1px solid var(--hair)',
        minWidth: 0,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 8,
        }}
      >
        <div style={{ display: 'grid', gap: 4, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: 12.5, color: 'var(--ink)' }}>
              {summary.sourceKind === 'builtin'
                ? `全栈功能树扫描入口（${summary.totalDomains} 大域 · ${summary.totalNodes} 垂直功能节点）`
                : `自动推导项目功能树（${summary.totalDomains} 大域 · ${summary.totalNodes} 模块节点）`}
            </strong>
            <Badge tone="blue">
              覆盖率 {summary.coveredNodes}/{summary.totalNodes} ({summary.coveragePercent}%)
            </Badge>
            <Badge tone="default">未扫冷区 {summary.unscannedNodes}</Badge>
            {summary.healthyCooldownNodes > 0 && (
              <Badge tone="green">健康冷却 {summary.healthyCooldownNodes}</Badge>
            )}
            {summary.needsAttentionNodes > 0 && (
              <Badge tone="amber">待优化 {summary.needsAttentionNodes}</Badge>
            )}
            {summary.consolidateArchNodes > 0 && (
              <Badge tone="purple">需架构收敛 {summary.consolidateArchNodes}</Badge>
            )}
            {baselineBadge && (
              <Badge tone={baselineBadge.tone}>{baselineBadge.label}</Badge>
            )}
          </div>
          {summary.recommendedNextNodeTitle && (
            <div style={{ fontSize: 11.5, color: 'var(--dim)', overflowWrap: 'anywhere' }}>
              下一自动轮巡推荐：<strong style={{ color: 'var(--ink)' }}>{summary.recommendedNextNodeTitle}</strong>
              {summary.recommendedReason ? `（${summary.recommendedReason}）` : ''}
            </div>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={toggleAllDomains}
          >
            {allExpanded ? '收起全部域' : '展开全部域'}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            loading={busyKey === 'sync-feature-tree'}
            loadingLabel="同步中…"
            disabled={Boolean(busyKey)}
            onClick={() => void onSyncTree()}
          >
            同步功能树
          </Button>
          <Button
            type="button"
            size="sm"
            variant="primary"
            loading={busyKey === 'feature-tree-auto'}
            loadingLabel="启动 6-Agent…"
            disabled={Boolean(busyKey) || hasActiveRun}
            onClick={() => void onRunNextAuto()}
          >
            按功能树冷区自动巡检下一项
          </Button>
        </div>
      </div>

      {/* Coverage progress bar */}
      <div
        style={{
          height: 6,
          borderRadius: 999,
          background: 'var(--well)',
          overflow: 'hidden',
          border: '1px solid var(--hair)',
        }}
      >
        <div
          style={{
            height: '100%',
            width: `${Math.max(0, Math.min(100, summary.coveragePercent))}%`,
            background: 'var(--accent)',
            transition: 'width 0.25s ease',
          }}
        />
      </div>

      <div style={{ display: 'grid', gap: 8 }}>
        {featureTree.domains.map((dom) => {
          const isOpen = Boolean(expandedDomains[dom.domainKey]);
          return (
            <div
              key={dom.domainKey}
              data-testid={`feature-domain-${dom.domainKey}`}
              style={{
                display: 'grid',
                gap: 6,
                padding: '8px 10px',
                borderRadius: 7,
                background: 'var(--well)',
                border: '1px solid var(--hair)',
                minWidth: 0,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 6,
                }}
              >
                <button
                  type="button"
                  onClick={() =>
                    setExpandedDomains((prev) => ({
                      ...prev,
                      [dom.domainKey]: !prev[dom.domainKey],
                    }))
                  }
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    flexWrap: 'wrap',
                    background: 'transparent',
                    border: 'none',
                    padding: 0,
                    cursor: 'pointer',
                    textAlign: 'left',
                    minWidth: 0,
                  }}
                >
                  <span style={{ fontSize: 11, color: 'var(--dim)' }}>{isOpen ? '▾' : '▸'}</span>
                  <strong style={{ fontSize: 12, color: 'var(--ink)' }}>{dom.domainTitle}</strong>
                  <Badge tone="default">
                    已覆盖 {dom.coveredNodes}/{dom.totalNodes}
                  </Badge>
                  {dom.runningNodes > 0 && <Badge tone="blue">运行中 {dom.runningNodes}</Badge>}
                  {dom.recentErrorSignals > 0 && (
                    <Badge tone="amber">报错信号 {dom.recentErrorSignals}</Badge>
                  )}
                  {dom.openFindingsCount > 0 && (
                    <Badge tone="purple">待修 {dom.openFindingsCount}</Badge>
                  )}
                </button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  loading={busyKey === `feature-domain:${dom.domainKey}`}
                  loadingLabel="启动中…"
                  disabled={Boolean(busyKey) || hasActiveRun}
                  onClick={() => void onRunDomain(dom)}
                >
                  巡检此功能域
                </Button>
              </div>

              {isOpen && (
                <div style={{ display: 'grid', gap: 6, paddingTop: 2 }}>
                  {dom.nodes.map((node) => {
                    const healthMeta = formatNodeHealthMeta(node);
                    return (
                      <div
                        key={node.nodeKey}
                        data-testid={`feature-node-${node.nodeKey}`}
                        style={{
                          display: 'grid',
                          gap: 4,
                          padding: '8px 10px',
                          borderRadius: 6,
                          background: 'var(--panel)',
                          border:
                            node.healthStatus === 'running'
                              ? '1.5px solid var(--accent)'
                              : '1px solid var(--hair)',
                          minWidth: 0,
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            flexWrap: 'wrap',
                            gap: 6,
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap', minWidth: 0 }}>
                            <strong style={{ fontSize: 12, color: 'var(--ink)' }}>{node.title}</strong>
                            <Badge tone={healthMeta.tone}>{healthMeta.label}</Badge>
                            <Badge tone={node.defaultTrack === 'ui_review_card' ? 'purple' : 'default'}>
                              {node.defaultTrack === 'ui_review_card' ? 'UI 预览卡' : '底层自动合入'}
                            </Badge>
                            {node.recentErrorSignals > 0 && (
                              <Badge tone="amber">⚡ 报错信号 {node.recentErrorSignals}</Badge>
                            )}
                            {node.openFindingsCount > 0 && (
                              <Badge tone="purple">📌 待修 {node.openFindingsCount}</Badge>
                            )}
                          </div>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            loading={busyKey === `feature-node:${node.nodeKey}`}
                            loadingLabel="启动中…"
                            disabled={Boolean(busyKey) || hasActiveRun}
                            onClick={() => void onRunNode(node)}
                          >
                            扫描优化此功能
                          </Button>
                        </div>

                        {node.description && (
                          <div style={{ fontSize: 11.5, color: 'var(--text)', lineHeight: 1.45, overflowWrap: 'anywhere' }}>
                            {node.description}
                          </div>
                        )}

                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 10.5, color: 'var(--dim)' }}>
                          <code className="mono">{node.nodeKey}</code>
                          <span>
                            Web {node.webPaths.length} · Cloud {node.cloudPaths.length} · Host {node.hostPaths.length} · 单测 {node.testSuites.length}
                          </span>
                          <span>
                            历史扫描 {node.scanCount} · 修复 {node.repairCount}
                          </span>
                        </div>

                        {node.lastSummary && (
                          <div style={{ fontSize: 11, color: 'var(--dim)', overflowWrap: 'anywhere' }}>
                            最近结论：{node.lastSummary}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function RoleExecutorsOverridePanel({
  roleExecutors,
  subOptions,
  effectiveCatalogs,
  channelById,
  defaultHostId,
  busy,
  onSave,
}: {
  roleExecutors?: RoleExecutorOverrides;
  subOptions: Array<{ value: string; label: string }>;
  effectiveCatalogs: StoredHarnessCatalogItem[];
  channelById: Map<string, ModelChannelItem>;
  defaultHostId: string;
  busy: boolean;
  onSave: (next: RoleExecutorOverrides) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<RoleExecutorOverrides>(roleExecutors ?? {});

  useEffect(() => {
    setDraft(roleExecutors ?? {});
  }, [JSON.stringify(roleExecutors ?? {})]);

  const customCount = SIX_ROLE_ORDER.filter((r) => Boolean(draft[r]?.model)).length;

  const parseExecKey = (raw: string): { kind: 'channel'; channelId: string } | { kind: 'native'; hostId: string; harness: HarnessKind } => {
    if (raw.startsWith('ch:')) {
      return { kind: 'channel', channelId: raw.slice(3) };
    }
    if (raw.startsWith('host:')) {
      const rest = raw.slice(5);
      const sep = rest.indexOf(':');
      if (sep > 0) {
        return {
          kind: 'native',
          hostId: rest.slice(0, sep),
          harness: rest.slice(sep + 1) as HarnessKind,
        };
      }
    }
    return { kind: 'native', hostId: defaultHostId, harness: (raw.replace(/^native:/, '') || 'codex') as HarnessKind };
  };

  const formatExecKey = (slot: ExecutorFallbackSlot): string => {
    if (slot.channelId) return `ch:${slot.channelId}`;
    const hostKey = slot.hostId || defaultHostId;
    const perHostCandidate = `host:${hostKey}:${slot.harness}`;
    if (subOptions.some((o) => o.value === perHostCandidate)) return perHostCandidate;
    return `native:${slot.harness}`;
  };

  return (
    <div
      data-testid="optimization-role-executors"
      style={{
        display: 'grid',
        gap: 8,
        paddingTop: 8,
        borderTop: '1px dashed var(--hair)',
        minWidth: 0,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 6,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--ink)' }}>
            按角色单独指定模型（6 角色关注点分离）
          </span>
          <Badge tone={customCount > 0 ? 'purple' : 'default'}>
            {customCount > 0 ? `已自定义 ${customCount}/6 角色` : '全部继承主/备轮转链'}
          </Badge>
          <span style={{ fontSize: 11, color: 'var(--dim)' }}>
            如方案/审核可指定高推理旗舰，修复/测试用高吞吐模型；任一角色遇 429 自动走备选池兜底
          </span>
        </div>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => setOpen((v) => !v)}
        >
          {open ? '收起角色模型配置' : '展开按角色配置'}
        </Button>
      </div>

      {open && (
        <div style={{ display: 'grid', gap: 8 }}>
          {SIX_ROLE_ORDER.map((role) => {
            const slot = draft[role] ?? null;
            const isCustom = Boolean(slot?.model);
            const execVal = slot ? formatExecKey(slot) : '__inherit__';
            const cat = slot
              ? slot.channelId && channelById.get(slot.channelId)
                ? resolveChannelModels(
                    channelById.get(slot.channelId)!,
                    undefined,
                    effectiveCatalogs,
                    slot.hostId || defaultHostId,
                  )
                : resolveHarnessModels(
                    effectiveCatalogs,
                    slot.hostId || defaultHostId,
                    slot.harness,
                  )
              : null;
            const modelOpts = cat
              ? cat.models.map((m) => ({
                  value: m.id,
                  label: formatModelOptionLabel(m),
                }))
              : [];
            if (slot?.model && !modelOpts.some((o) => o.value === slot.model)) {
              modelOpts.unshift({ value: slot.model, label: slot.model });
            }
            const effList = cat && slot ? cat.effortsForModel(slot.model) : ['high'];
            const effOpts = (effList.length > 0 ? effList : ['high']).map((e) => ({
              value: e,
              label: EFFORT_LABELS[e] ?? e,
            }));

            return (
              <div
                key={role}
                data-testid={`role-executor-row-${role}`}
                style={{
                  display: 'grid',
                  gap: 6,
                  padding: '8px 10px',
                  borderRadius: 6,
                  background: 'var(--panel)',
                  border: '1px solid var(--hair)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 11.5, color: 'var(--ink)' }}>
                      {SIX_ROLE_DISPLAY[role].fullLabel}
                    </strong>
                    <span style={{ fontSize: 11, color: 'var(--dim)' }}>
                      {SIX_ROLE_DISPLAY[role].hint}
                    </span>
                  </div>
                  {isCustom && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() =>
                        setDraft((prev) => ({
                          ...prev,
                          [role]: null,
                        }))
                      }
                    >
                      恢复继承
                    </Button>
                  )}
                </div>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))',
                    gap: 6,
                  }}
                >
                  <StudioSelect
                    ariaLabel={`选择 ${SIX_ROLE_DISPLAY[role].shortLabel} 执行器`}
                    value={execVal}
                    disabled={busy}
                    searchable
                    searchPlaceholder="搜索订阅或选择继承主模型…"
                    onChange={(raw) => {
                      if (raw === '__inherit__') {
                        setDraft((prev) => ({ ...prev, [role]: null }));
                        return;
                      }
                      const parsed = parseExecKey(raw);
                      if (parsed.kind === 'channel') {
                        const ch = channelById.get(parsed.channelId);
                        if (!ch) return;
                        const resolved = resolveChannelModels(
                          ch,
                          undefined,
                          effectiveCatalogs,
                          defaultHostId,
                        );
                        setDraft((prev) => ({
                          ...prev,
                          [role]: {
                            hostId: defaultHostId,
                            harness: ch.carrierHarness,
                            channelId: ch.id,
                            channelName: ch.name,
                            model: resolved.defaultModel || 'gpt-5.4',
                            effort: resolved.defaultEffort || 'high',
                          },
                        }));
                      } else {
                        const resolved = resolveHarnessModels(
                          effectiveCatalogs,
                          parsed.hostId,
                          parsed.harness,
                        );
                        setDraft((prev) => ({
                          ...prev,
                          [role]: {
                            hostId: parsed.hostId,
                            harness: parsed.harness,
                            channelId: null,
                            model: resolved.defaultModel || 'gpt-5.4',
                            effort: resolved.defaultEffort || 'high',
                          },
                        }));
                      }
                    }}
                    options={[
                      { value: '__inherit__', label: '继承主模型与轮转备选链（默认）' },
                      ...subOptions,
                    ]}
                  />
                  {isCustom && slot && (
                    <>
                      <StudioSelect
                        ariaLabel={`选择 ${SIX_ROLE_DISPLAY[role].shortLabel} 模型`}
                        value={slot.model}
                        disabled={busy}
                        searchable
                        allowCustomValue
                        searchPlaceholder="搜索或输入模型 ID…"
                        onChange={(nextModel) => {
                          const nextEffs = cat ? cat.effortsForModel(nextModel) : ['high'];
                          const nextEff = nextEffs.includes(slot.effort)
                            ? slot.effort
                            : nextEffs.includes('high')
                              ? 'high'
                              : nextEffs[nextEffs.length - 1] || 'high';
                          setDraft((prev) => ({
                            ...prev,
                            [role]: { ...slot, model: nextModel, effort: nextEff },
                          }));
                        }}
                        options={modelOpts}
                      />
                      <StudioSelect
                        ariaLabel={`选择 ${SIX_ROLE_DISPLAY[role].shortLabel} 思考档位`}
                        value={effOpts.some((o) => o.value === slot.effort) ? slot.effort : effOpts[0]?.value || 'high'}
                        disabled={busy || effOpts.length <= 1}
                        onChange={(nextEffort) => {
                          setDraft((prev) => ({
                            ...prev,
                            [role]: { ...slot, effort: nextEffort },
                          }));
                        }}
                        options={effOpts}
                      />
                    </>
                  )}
                </div>
              </div>
            );
          })}

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6, flexWrap: 'wrap' }}>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy || customCount === 0}
              onClick={() => {
                const cleared: RoleExecutorOverrides = {
                  scanner: null,
                  architect: null,
                  implementer: null,
                  reviewer: null,
                  tester: null,
                  evolver: null,
                };
                setDraft(cleared);
                void onSave(cleared);
              }}
            >
              全部恢复默认继承
            </Button>
            <Button
              type="button"
              size="sm"
              variant="primary"
              loading={busy}
              loadingLabel="保存中…"
              disabled={busy}
              onClick={() => void onSave(draft)}
            >
              保存 6 角色模型分配
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
