import type { HarnessKind } from '@cc-agent/protocol';
import { createContext, Fragment, useContext, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useConfirmArm } from '../../components/ui/ConfirmArm';
import { Badge, Banner, Button, StudioSelect } from '../../components/ui/primitives';
import type {
  ExecutorFallbackSlot,
  FeatureMicroSpecCardItem,
  ModelChannelItem,
  OptimizationAgentRole,
  OptimizationBaselineSyncInfo,
  OptimizationStageRecord,
  ProjectFeatureDomainItem,
  ProjectFeatureNodeItem,
  ProjectFeatureTreeView,
  ProjectOptimizationConfigItem,
  ProjectOptimizationRunItem,
  RoleExecutorOverrides,
  StoredHarnessCatalogItem,
} from '../../lib/api';
import { formatDateTimeSafe, formatOptRunStatus } from './selfopt/types';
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

function renderSlashBreakablePath(fp: string) {
  const parts = fp.split('/');
  return parts.map((seg, idx) =>
    idx === 0 ? (
      <Fragment key={idx}>{seg}</Fragment>
    ) : (
      <Fragment key={idx}>
        /<wbr />
        {seg}
      </Fragment>
    ),
  );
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

const SEVEN_STATE_LABELS: ReadonlyArray<{
  key: keyof FeatureMicroSpecCardItem['sevenStateMatrix'];
  label: string;
}> = [
  { key: 'empty', label: 'Empty 空态' },
  { key: 'loading', label: 'Loading 加载' },
  { key: 'ready', label: 'Ready 稳态' },
  { key: 'streaming', label: 'Streaming 并发' },
  { key: 'offlineQueued', label: 'Offline 离线' },
  { key: 'errorRecoverable', label: 'Error 可恢复' },
  { key: 'guardedDisabled', label: 'Guarded 护栏' },
];

function MicroSpecCardBody({
  card,
  sliceNode,
  busyKey,
  hasActiveRun,
  disabledTip,
  onRunSlice,
}: {
  card: FeatureMicroSpecCardItem;
  sliceNode?: ProjectFeatureNodeItem | null;
  busyKey?: string | null;
  hasActiveRun?: boolean;
  disabledTip?: string;
  onRunSlice?: (node: ProjectFeatureNodeItem) => Promise<void>;
}) {
  const isVerified =
    Boolean(card.verifiedAt || card.lastVerifiedRunId) ||
    sliceNode?.healthStatus === 'healthy_cooldown' ||
    ((sliceNode?.repairCount ?? 0) > 0 && (sliceNode?.healthScore ?? 0) >= 85);
  const surfaceLabel =
    card.surfaceKind === 'fullstack_ui'
      ? '全栈 UI 七态'
      : card.surfaceKind === 'host_runtime'
        ? 'Host 运行时'
        : '后端状态机';

  return (
    <div
      data-testid={`micro-spec-card-${card.cardId}`}
      className="cc-so-micro-spec-card"
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 5,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap', minWidth: 0 }}>
          <Badge tone="purple">{card.cardId}</Badge>
          <strong style={{ fontSize: 'var(--fs-meta)', color: 'var(--ink)', overflowWrap: 'anywhere' }}>
            {card.title}
          </strong>
          <Badge tone="default">{surfaceLabel}</Badge>
          <Badge tone={isVerified ? 'green' : sliceNode?.healthStatus === 'running' ? 'blue' : 'default'}>
            {isVerified ? '已验 ✓' : sliceNode?.healthStatus === 'running' ? '执行中 ●' : '待验'}
          </Badge>
        </div>
        {sliceNode && onRunSlice && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid={`run-micro-spec-${sliceNode.nodeKey}`}
            data-tip={Boolean(busyKey) || Boolean(hasActiveRun) ? disabledTip : undefined}
            loading={busyKey === `feature-node:${sliceNode.nodeKey}`}
            loadingLabel="启动中…"
            disabled={Boolean(busyKey) || Boolean(hasActiveRun)}
            onClick={() => void onRunSlice(sliceNode)}
          >
            执行此规格卡
          </Button>
        )}
      </div>

      {card.scenarios.length > 0 && (
        <div style={{ color: 'var(--text)', lineHeight: 1.45, overflowWrap: 'anywhere' }}>
          <strong style={{ color: 'var(--ink)' }}>场景 (UC)：</strong>
          {card.scenarios.join('；')}
        </div>
      )}

      {card.nonGoals.length > 0 && (
        <div style={{ color: 'var(--dim)', lineHeight: 1.45, overflowWrap: 'anywhere' }}>
          <strong style={{ color: 'var(--ink)' }}>不做红线 (B)：</strong>
          {card.nonGoals.join('；')}
        </div>
      )}

      {card.thresholdsAndErrors.length > 0 && (
        <div style={{ color: 'var(--text)', lineHeight: 1.45, overflowWrap: 'anywhere' }}>
          <strong style={{ color: 'var(--ink)' }}>阈值与错误恢复 (FD)：</strong>
          {card.thresholdsAndErrors.join('；')}
        </div>
      )}

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 170px), 1fr))',
          gap: 4,
          padding: '6px 8px',
          borderRadius: 6,
          background: 'var(--well)',
          border: '1px solid var(--hair)',
          minWidth: 0,
        }}
      >
        {SEVEN_STATE_LABELS.map(({ key, label }) => (
          <div key={key} style={{ fontSize: 'var(--fs-meta)', lineHeight: 1.4, overflowWrap: 'anywhere', minWidth: 0 }}>
            <span style={{ fontWeight: 600, color: 'var(--ink)' }}>{label}：</span>
            <span style={{ color: 'var(--dim)' }}>{card.sevenStateMatrix[key]}</span>
          </div>
        ))}
      </div>

      {card.zeroStubControls.length > 0 && (
        <div style={{ color: 'var(--dim)', lineHeight: 1.4, overflowWrap: 'anywhere' }}>
          <strong style={{ color: 'var(--ink)' }}>Zero-Stub 控件契约：</strong>
          {card.zeroStubControls.join('；')}
        </div>
      )}

      {card.siblingInvariants.length > 0 && (
        <div style={{ color: 'var(--dim)', lineHeight: 1.4, overflowWrap: 'anywhere' }}>
          <strong style={{ color: 'var(--ink)' }}>同批邻卡护栏：</strong>
          {card.siblingInvariants.slice(0, 2).join(' ｜ ')}
        </div>
      )}

      {card.tier1VerifyCommands.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
          <span style={{ fontSize: 'var(--fs-meta)', fontWeight: 600, color: 'var(--ink)' }}>Tier-1 快测 (&lt;10s)：</span>
          {card.tier1VerifyCommands.map((cmd, idx) => (
            <code
              key={idx}
              className="mono"
              style={{
                fontSize: 'var(--fs-meta)',
                padding: '1px 5px',
                borderRadius: 4,
                background: 'var(--well)',
                border: '1px solid var(--hair)',
                color: 'var(--quiet)',
                overflowWrap: 'anywhere',
              }}
            >
              {cmd}
            </code>
          ))}
        </div>
      )}
    </div>
  );
}

export function SixRoleMiniBadges({
  stages,
  reworkRound,
  runStatus,
  compact = false,
}: {
  stages?: OptimizationStageRecord[];
  reworkRound?: number;
  runStatus?: string | null;
  compact?: boolean;
}) {
  if (!stages || stages.length === 0) return null;
  const stageMap = new Map(stages.map((s) => [s.role, s]));
  if (compact) {
    const normalized = SIX_ROLE_ORDER.map((role) => ({
      role,
      status: normalizeDisplayStageStatus(stageMap.get(role)?.status ?? 'pending', runStatus),
    }));
    const allPassed = normalized.every((s) => s.status === 'passed');
    const activeOrFailed =
      normalized.find((s) => s.status === 'running' || s.status === 'failed' || s.status === 'rework') ??
      null;
    const summaryLabel = allPassed
      ? '✓ 6 角色全通'
      : activeOrFailed
        ? `${formatStageGlyph(activeOrFailed.status)} ${SIX_ROLE_DISPLAY[activeOrFailed.role].shortLabel}`
        : `6 角色 ${normalized.filter((s) => s.status === 'passed').length}/6`;
    const tone = allPassed
      ? 'green'
      : activeOrFailed
        ? formatStageTone(activeOrFailed.status)
        : 'default';
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <Badge tone={tone}>{summaryLabel}</Badge>
        {(reworkRound ?? 0) > 0 && <Badge tone="amber">返工 {reworkRound}/2</Badge>}
        <span className="cc-sr-only">
          {normalized
            .map((s) => `${formatStageGlyph(s.status)} ${SIX_ROLE_DISPLAY[s.role].shortLabel}`)
            .join(' ')}
        </span>
      </span>
    );
  }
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
  projectConfig,
  onOpenTask,
  onOpenConfig,
}: {
  run: ProjectOptimizationRunItem;
  projectConfig?: ProjectOptimizationConfigItem | null;
  onOpenTask?: (taskId: string) => void;
  onOpenConfig?: () => void;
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
  const stepBtnRefs = useRef<Partial<Record<OptimizationAgentRole, HTMLButtonElement | null>>>({});

  useEffect(() => {
    setSelectedRole(defaultRole);
  }, [run.id, run.pipelineStage, run.reworkRound]);

  if (stages.length === 0) return null;

  const activeRec = stageMap.get(selectedRole) ?? null;
  const baselineBadge = formatBaselineBadge(run.baselineSync);
  const isLiveRun = run.status === 'running' || run.status === 'verifying';
  const runStatusMeta = formatOptRunStatus(run.status, run.runKind);
  const runCreatedText = formatDateTimeSafe(run.createdAt);
  const isHealthyEarlyStop =
    run.status === 'clean_noop' &&
    stageMap.get('scanner')?.verdict === 'HEALTHY_NOOP';
  const anyStageUsedFallback =
    Boolean(run.usedFallback) || stages.some((s) => Boolean(s.usedFallback));
  const epicSlices = Array.isArray(run.epicSliceReceipts) && run.epicSliceReceipts.length >= 2
    ? run.epicSliceReceipts
    : Array.isArray(run.gateReport?.epicSliceReceipts) &&
        (run.gateReport!.epicSliceReceipts as unknown[]).length >= 2
      ? (run.gateReport!.epicSliceReceipts as NonNullable<ProjectOptimizationRunItem['epicSliceReceipts']>)
      : [];
  const passedEpicCount = epicSlices.filter((s) => s.status === 'passed').length;
  const megaBatch =
    run.megaBatch?.enabled
      ? run.megaBatch
      : run.gateReport?.megaBatch &&
          typeof run.gateReport.megaBatch === 'object' &&
          (run.gateReport.megaBatch as { enabled?: unknown }).enabled === true
        ? (run.gateReport.megaBatch as NonNullable<ProjectOptimizationRunItem['megaBatch']>)
        : null;
  const megaShards =
    Array.isArray(run.megaBatchShards) && run.megaBatchShards.length > 0
      ? run.megaBatchShards
      : Array.isArray(run.gateReport?.megaBatchShards) &&
          (run.gateReport!.megaBatchShards as unknown[]).length > 0
        ? (run.gateReport!.megaBatchShards as NonNullable<ProjectOptimizationRunItem['megaBatchShards']>)
        : [];
  const passedMegaCount = megaShards.filter((s) => s.status === 'passed').length;
  const runningMegaCount = megaShards.filter((s) => s.status === 'running').length;

  // Resolve current saved 6-role configuration (for honest comparison when showing a historical snapshot)
  const configuredRoleModels = SIX_ROLE_ORDER.map((role) => {
    const slot = projectConfig?.roleExecutors?.[role] ?? projectConfig?.primaryExecutor ?? null;
    return {
      role,
      harness: slot?.harness ?? null,
      model: slot?.model ?? null,
      label: slot?.model ? `${slot.harness}/${slot.model}` : null,
    };
  });
  const hasSavedConfig = configuredRoleModels.some((c) => Boolean(c.label));
  const runCreatedMs = Date.parse(run.createdAt);
  const configUpdatedMs = projectConfig?.updatedAt ? Date.parse(projectConfig.updatedAt) : Number.NaN;
  const configUpdatedAfterRun =
    !isLiveRun &&
    Number.isFinite(runCreatedMs) &&
    Number.isFinite(configUpdatedMs) &&
    configUpdatedMs > runCreatedMs + 2_000;
  const hasModelDiffFromSavedConfig =
    hasSavedConfig &&
    configuredRoleModels.some((cfgRole) => {
      const rec = stageMap.get(cfgRole.role);
      if (!rec?.model || !cfgRole.model) return false;
      return (
        (rec.harness || '').toLowerCase() !== (cfgRole.harness || '').toLowerCase() ||
        rec.model.toLowerCase() !== cfgRole.model.toLowerCase()
      );
    });
  const showCurrentConfigDiffStrip =
    !isLiveRun && hasSavedConfig && (hasModelDiffFromSavedConfig || configUpdatedAfterRun);

  return (
    <div
      data-testid="optimization-six-role-pipeline"
      className="cc-so-panel cc-so-pipeline-card"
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
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>
          <span style={{ fontSize: 'var(--fs-body)', fontWeight: 600, color: 'var(--ink)' }}>
            6 角色多 Agent 关注点分离流水线
          </span>
          {isLiveRun ? (
            <Badge tone="purple">实时运行中</Badge>
          ) : (
            <Badge tone={runStatusMeta.tone}>
              上次运行快照 · {runCreatedText} · {runStatusMeta.label}
            </Badge>
          )}
          {anyStageUsedFallback && (
            <Badge tone="amber">含配额/异常回退</Badge>
          )}
          {megaBatch && (
            <Badge tone="purple">
              大问题合并 {megaBatch.findingCount} 项
              {megaBatch.batchIndex && megaBatch.totalPlannedBatches
                ? ` · 第 ${megaBatch.batchIndex}/${megaBatch.totalPlannedBatches} 轮`
                : ''}
            </Badge>
          )}
          {epicSlices.length >= 2 && (
            <Badge tone="purple">
              完整功能拆链 {passedEpicCount}/{epicSlices.length} 子功能
            </Badge>
          )}
          {isHealthyEarlyStop && (
            <Badge tone="green">健康秒停 · 跳过后 4 角色</Badge>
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

      {(run.featureNodeTitle ||
        run.microSpecCard ||
        run.changeKind ||
        (run.reworkRound ?? 0) > 0 ||
        baselineBadge) && (
        <div className="cc-so-pipeline-submeta">
          {run.featureNodeTitle && <span>{run.featureNodeTitle}</span>}
          {run.microSpecCard && <span>微规格卡 {run.microSpecCard.cardId}</span>}
          {run.changeKind && (
            <span>
              {run.changeKind === 'ui_ux'
                ? '显性 UI 升级'
                : run.changeKind === 'arch_consolidation'
                  ? '架构收敛重构'
                  : run.changeKind === 'test_gap'
                    ? '定向测试补齐'
                    : '底层缺陷边界'}
            </span>
          )}
          {(run.reworkRound ?? 0) > 0 && <span>审测返工 {run.reworkRound}/2</span>}
          {baselineBadge && (
            <Badge tone={baselineBadge.tone}>{baselineBadge.label}</Badge>
          )}
        </div>
      )}

      {/* Honest Config-vs-Snapshot Notice — compact 1-line disclosure by default (H14) */}
      {showCurrentConfigDiffStrip && (
        <div className="cc-so-config-diff-bar" data-testid="six-role-current-config-diff">
          <details className="cc-so-config-diff-details">
            <summary>
              当前已保存 6 角色配置（下轮运行生效） · 展开配置明细
            </summary>
            <div className="cc-so-config-diff-body">
              <span>
                {configUpdatedAfterRun && anyStageUsedFallback
                  ? `下方为 ${runCreatedText} 历史快照（当时曾触发额度/异常回退）；你在 ${formatDateTimeSafe(projectConfig?.updatedAt)} 保存的最新配置将在下一次沙箱运行生效。`
                  : configUpdatedAfterRun
                    ? `下方为 ${runCreatedText} 历史快照；你在 ${formatDateTimeSafe(projectConfig?.updatedAt)} 保存的最新配置将在下一次运行生效。`
                    : `下方历史运行曾因额度耗尽或启动异常自动回退至备选模型，并非配置失效；下轮运行将优先使用以下最新配置：`}
              </span>
              <div className="cc-so-pipeline-role-chips">
                {configuredRoleModels.map((cfgRole) => (
                  <span key={cfgRole.role} className="cc-so-pipeline-role-chip">
                    <span style={{ color: 'var(--quiet)' }}>{SIX_ROLE_DISPLAY[cfgRole.role].shortLabel}</span>
                    <code className="mono">{cfgRole.label || '继承主模型'}</code>
                  </span>
                ))}
              </div>
            </div>
          </details>
          {onOpenConfig && (
            <Button type="button" size="sm" variant="ghost" onClick={onOpenConfig}>
              调整策略与模型 →
            </Button>
          )}
        </div>
      )}

      {/* Mega-Batch Single-Worktree Parallel Shard Progress Strip — collapsed to 1-line summary when 100% passed & settled (H14) */}
      {megaBatch && megaShards.length > 0 && (
        <details
          data-testid="six-role-mega-shards-strip"
          className="cc-so-fold-strip"
          open={isLiveRun || megaShards.some((sh) => sh.status !== 'passed')}
        >
          <summary>
            <span>
              单 Worktree 同沙箱并行修复分片（合并 {megaBatch.findingCount} 项 · 并行 {megaBatch.inWorktreeConcurrency} 路 · 已完成 {passedMegaCount}/{megaShards.length} 片）
            </span>
            {isLiveRun && runningMegaCount > 0 && (
              <Badge tone="purple">
                在跑 {runningMegaCount}/{megaBatch.inWorktreeConcurrency} 路
              </Badge>
            )}
          </summary>
          <div className="cc-so-fold-strip-grid">
            {megaShards.map((sh) => {
              const tone =
                sh.status === 'passed'
                  ? 'green'
                  : sh.status === 'running'
                    ? 'purple'
                    : sh.status === 'failed'
                      ? 'amber'
                      : 'default';
              const statusText =
                sh.status === 'passed'
                  ? '✓ 已完成'
                  : sh.status === 'running'
                    ? `⚡ 并行中${sh.workerSlot ? ` #${sh.workerSlot}` : ''}`
                    : sh.status === 'failed'
                      ? '⚠ 失败已保留其余'
                      : '待波次';
              return (
                <div
                  key={sh.shardId}
                  data-testid={`six-role-mega-shard-${sh.shardId}`}
                  className={`cc-so-mega-shard-card${
                    sh.status === 'running'
                      ? ' is-running'
                      : sh.status === 'failed'
                        ? ' is-failed'
                        : ''
                  }`}
                >
                  <div className="cc-so-flex-between">
                    <div className="cc-so-flex-wrap">
                      <Badge tone={tone}>{statusText}</Badge>
                      <code className="mono" style={{ fontSize: 'var(--fs-meta)', color: 'var(--dim)' }}>
                        {sh.shardId}
                      </code>
                    </div>
                    <span style={{ fontSize: 'var(--fs-meta)', color: 'var(--quiet)' }}>
                      {sh.findingIds.length} 项
                    </span>
                  </div>
                  <div
                    style={{
                      fontSize: 'var(--fs-meta)',
                      fontWeight: 600,
                      color: 'var(--ink)',
                      overflowWrap: 'break-word',
                    }}
                  >
                    {sh.title}
                  </div>
                  {sh.allowedFiles.length > 0 && (
                    <div className="mono cc-so-shard-files">
                      {sh.allowedFiles.slice(0, 3).map((fp, idx) => (
                        <Fragment key={fp}>
                          {idx > 0 ? ', ' : null}
                          {renderSlashBreakablePath(fp)}
                        </Fragment>
                      ))}
                      {sh.allowedFiles.length > 3 ? ` +${sh.allowedFiles.length - 3}` : ''}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </details>
      )}

      {/* Multi-Slice Epic Progress Strip — collapsed when settled & 100% passed */}
      {epicSlices.length >= 2 && (
        <details
          data-testid="six-role-epic-slices-strip"
          className="cc-so-fold-strip"
          open={isLiveRun || epicSlices.some((sl) => sl.status !== 'passed')}
        >
          <summary>
            <span>
              同沙箱子功能纵深交付链（已完成 {passedEpicCount}/{epicSlices.length} 片 · 汇总生成单张完整验收卡）
            </span>
            {typeof run.activeEpicSliceIndex === 'number' && isLiveRun && (
              <Badge tone="purple">
                当前切片 S{run.activeEpicSliceIndex + 1}/{epicSlices.length}
              </Badge>
            )}
          </summary>
          <div className="cc-so-fold-strip-grid">
            {epicSlices.map((sl) => {
              const tone =
                sl.status === 'passed'
                  ? 'green'
                  : sl.status === 'running'
                    ? 'purple'
                    : sl.status === 'blocked'
                      ? 'amber'
                      : 'default';
              const statusText =
                sl.status === 'passed'
                  ? '✓ 已通过'
                  : sl.status === 'running'
                    ? '⚡ 执行中'
                    : sl.status === 'blocked'
                      ? '⚠ 遇阻待检视'
                      : '待接续';
              return (
                <div
                  key={sl.sliceId}
                  data-testid={`six-role-epic-slice-${sl.sliceId}`}
                  className={`cc-so-epic-slice-card${
                    sl.status === 'running'
                      ? ' is-running'
                      : sl.status === 'blocked'
                        ? ' is-blocked'
                        : ''
                  }`}
                >
                  <div className="cc-so-flex-between">
                    <div className="cc-so-flex-wrap">
                      <Badge tone={tone}>{statusText}</Badge>
                      <code className="mono" style={{ fontSize: 'var(--fs-meta)', fontWeight: 600, color: 'var(--ink)' }}>
                        {sl.sliceId}
                      </code>
                    </div>
                    {(sl.additions > 0 || sl.deletions > 0) && (
                      <span className="mono" style={{ fontSize: 'var(--fs-meta)', color: 'var(--dim)' }}>
                        <span style={{ color: 'var(--green)' }}>+{sl.additions}</span>/
                        <span style={{ color: 'var(--red)' }}>-{sl.deletions}</span>
                      </span>
                    )}
                  </div>
                  <div
                    className="cc-so-wrap"
                    style={{ fontSize: 'var(--fs-meta)', fontWeight: 500, color: 'var(--text)', lineHeight: 1.4 }}
                  >
                    {sl.title}
                  </div>
                  {sl.coreLoopChecklist.length > 0 && (
                    <div
                      className="cc-so-wrap"
                      style={{ fontSize: 'var(--fs-meta)', color: 'var(--quiet)', lineHeight: 1.35 }}
                    >
                      主闭环：{sl.coreLoopChecklist.slice(0, 2).join('；')}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </details>
      )}

      <div
        role="group"
        aria-label="6 角色流水线阶段"
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 126px), 1fr))',
          gap: 6,
          minWidth: 0,
        }}
      >
        {SIX_ROLE_ORDER.map((role, roleIdx) => {
          const rec = stageMap.get(role);
          const st = rec?.status ?? 'pending';
          const isSelected = selectedRole === role;
          const dur = formatDurationShort(rec?.durationMs);
          return (
            <button
              key={role}
              ref={(el) => {
                stepBtnRefs.current[role] = el;
              }}
              type="button"
              data-testid={`six-role-step-${role}`}
              aria-pressed={isSelected}
              tabIndex={isSelected ? 0 : -1}
              data-tip={
                rec?.usedFallback
                  ? rec.fallbackReason || '原选模型配额耗尽或不可用，已按轮转链自动回退'
                  : undefined
              }
              className={`cc-so-six-role-step${isSelected ? ' is-selected' : ''}${
                st === 'running'
                  ? ' is-running'
                  : st === 'rework'
                    ? ' is-rework'
                    : st === 'failed'
                      ? ' is-failed'
                      : ''
              }`}
              onClick={() => setSelectedRole(role)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                let nextRole: OptimizationAgentRole | null = null;
                if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                  nextRole = SIX_ROLE_ORDER[(roleIdx + 1) % SIX_ROLE_ORDER.length]!;
                } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                  nextRole = SIX_ROLE_ORDER[(roleIdx - 1 + SIX_ROLE_ORDER.length) % SIX_ROLE_ORDER.length]!;
                } else if (e.key === 'Home') {
                  nextRole = SIX_ROLE_ORDER[0]!;
                } else if (e.key === 'End') {
                  nextRole = SIX_ROLE_ORDER[SIX_ROLE_ORDER.length - 1]!;
                }
                if (!nextRole) return;
                e.preventDefault();
                setSelectedRole(nextRole);
                stepBtnRefs.current[nextRole]?.focus();
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                <span style={{ fontSize: 'var(--fs-meta)', fontWeight: 600, color: 'var(--ink)' }}>
                  {formatStageGlyph(st)} {SIX_ROLE_DISPLAY[role].shortLabel}
                </span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  {rec?.usedFallback && (
                    <span className="cc-so-fallback-pill">回退</span>
                  )}
                  {dur && (
                    <span className="mono" style={{ fontSize: 'var(--fs-meta)', color: 'var(--quiet)' }}>
                      {dur}
                    </span>
                  )}
                </span>
              </div>
              <div
                className="mono"
                style={{
                  fontSize: 'var(--fs-meta)',
                  color: 'var(--dim)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {rec?.model ? `${rec.harness || ''}/${rec.model}` : st === 'skipped' ? '已跳过' : '待执行'}
              </div>
              {rec?.verdict && (
                <div style={{ fontSize: 'var(--fs-meta)', color: 'var(--quiet)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {rec.verdict}
                </div>
              )}
            </button>
          );
        })}
      </div>

      {run.microSpecCard && (
        <details
          data-testid="pipeline-active-micro-spec"
          style={{
            padding: '6px 8px',
            borderRadius: 6,
            background: 'var(--well)',
            border: '1px solid var(--hair)',
            fontSize: 'var(--fs-meta)',
          }}
        >
          <summary style={{ cursor: 'pointer', fontWeight: 600, color: 'var(--ink)' }}>
            查看本轮锚定微规格卡（{run.microSpecCard.cardId} · {run.microSpecCard.title}）
          </summary>
          <div style={{ marginTop: 6 }}>
            <MicroSpecCardBody card={run.microSpecCard} />
          </div>
        </details>
      )}

      {activeRec && (
        <div
          data-testid="six-role-stage-detail"
          className="cc-so-stage-detail"
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <strong style={{ color: 'var(--ink)' }}>{SIX_ROLE_DISPLAY[selectedRole].fullLabel}</strong>
              <Badge tone={formatStageTone(activeRec.status)}>{activeRec.verdict || activeRec.status}</Badge>
              {activeRec.model && (
                <code className="mono" style={{ fontSize: 'var(--fs-meta)', color: 'var(--quiet)' }}>
                  {activeRec.harness}/{activeRec.model}
                  {activeRec.usedFallback ? ' · 备选兜底' : ''}
                </code>
              )}
            </div>
            <span style={{ fontSize: 'var(--fs-meta)', color: 'var(--dim)' }}>
              {SIX_ROLE_DISPLAY[selectedRole].hint}
            </span>
          </div>
          {activeRec.usedFallback && (
            <div className="cc-so-triage-warn">
              回退原因：{activeRec.fallbackReason || '当时配置的主模型/角色模型额度耗尽或启动异常，已按轮转备选链自动切换'}
            </div>
          )}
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
              <summary style={{ cursor: 'pointer', fontSize: 'var(--fs-meta)', color: 'var(--dim)' }}>
                展开结构化角色产物 JSON
              </summary>
              <pre
                className="mono"
                style={{
                  margin: '6px 0 0',
                  padding: '6px 8px',
                  borderRadius: 5,
                  background: 'var(--raised)',
                  border: '1px solid var(--hair)',
                  fontSize: 'var(--fs-meta)',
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

type ModuleExpansion = Record<string, Record<string, boolean>>;

export const FeatureModuleExpansionContext = createContext<
  [ModuleExpansion, Dispatch<SetStateAction<ModuleExpansion>>] | null
>(null);

export function FeatureTreePanel({
  featureTree,
  latestRun,
  busyKey,
  hasActiveRun,
  hostOffline = false,
  onRunNextAuto,
  onRunDomain,
  onRunNode,
  onSyncTree,
  onJumpToFindings,
}: {
  featureTree: ProjectFeatureTreeView;
  latestRun?: ProjectOptimizationRunItem | null;
  busyKey: string | null;
  hasActiveRun: boolean;
  hostOffline?: boolean;
  onRunNextAuto: () => Promise<void>;
  onRunDomain: (domain: ProjectFeatureDomainItem) => Promise<void>;
  onRunNode: (node: ProjectFeatureNodeItem) => Promise<void>;
  onSyncTree: () => Promise<void>;
  onJumpToFindings?: (nodeKey: string) => void;
}) {
  const [expandedDomains, setExpandedDomains] = useState<Record<string, boolean>>({});
  const [expandedNodes, setExpandedNodes] = useState<Record<string, boolean>>({});
  const localModuleExpansion = useState<ModuleExpansion>({});
  const [moduleExpansion, setModuleExpansion] =
    useContext(FeatureModuleExpansionContext) ?? localModuleExpansion;
  const { projectId } = featureTree;
  const expandedModules = moduleExpansion[projectId];
  const [expandedSpecBatches, setExpandedSpecBatches] = useState<Record<string, boolean>>({});
  const [expandedSliceSpecs, setExpandedSliceSpecs] = useState<Record<string, boolean>>({});
  const [treeSearch, setTreeSearch] = useState('');
  const [treeSearchFocused, setTreeSearchFocused] = useState(false);
  const [treeStatusFilter, setTreeStatusFilter] = useState<
    'all' | 'unscanned' | 'needs_attention' | 'consolidate_arch' | 'healthy_cooldown'
  >('all');
  const treeSearchInputRef = useRef<HTMLInputElement | null>(null);
  const lastProjectIdRef = useRef<string>(featureTree.projectId);
  const summary = featureTree.summary;
  const baselineBadge = formatBaselineBadge(latestRun?.baselineSync);
  const hasThreeLevels =
    typeof summary.totalModules === 'number' && summary.totalNodes > summary.totalModules;
  const totalMicroSpecs = summary.totalMicroSpecs ?? 0;
  const verifiedMicroSpecs = summary.verifiedMicroSpecs ?? 0;
  const runBlocked = Boolean(busyKey) || hasActiveRun || hostOffline;
  const runDisabledTip = hostOffline
    ? '宿主机当前离线，暂不可启动沙箱巡检'
    : hasActiveRun
      ? '单飞保护：已有隔离沙箱运行中，完成后可再次启动'
      : busyKey
        ? '操作处理中，请稍候…'
        : undefined;

  useEffect(() => {
    const getPriorityDomainMap = (): Record<string, boolean> => {
      const priorityDom =
        featureTree.domains.find((d) => d.runningNodes > 0) ??
        featureTree.domains.find((d) => d.consolidateArchNodes > 0) ??
        featureTree.domains.find((d) => d.domainOrder === 1) ??
        featureTree.domains[0];
      return priorityDom ? { [priorityDom.domainKey]: true } : {};
    };

    if (lastProjectIdRef.current !== featureTree.projectId) {
      lastProjectIdRef.current = featureTree.projectId;
      setTreeSearch('');
      setTreeSearchFocused(false);
      setTreeStatusFilter('all');
      setExpandedNodes({});
      setExpandedSpecBatches({});
      setExpandedSliceSpecs({});
      setExpandedDomains(getPriorityDomainMap());
      return;
    }

    setExpandedDomains((prev) => {
      if (Object.keys(prev).length > 0) return prev;
      return getPriorityDomainMap();
    });
  }, [featureTree.projectId, featureTree.domains]);

  const filteredDomains = useMemo(() => {
    const q = treeSearch.trim().toLowerCase();
    const matchNode = (n: ProjectFeatureNodeItem): boolean => {
      if (treeStatusFilter !== 'all') {
        if (treeStatusFilter === 'unscanned' && !(n.scanCount === 0 || n.healthStatus === 'unscanned')) {
          return false;
        }
        if (
          treeStatusFilter === 'needs_attention' &&
          !(n.healthStatus === 'needs_attention' || n.openFindingsCount > 0 || n.recentErrorSignals > 0)
        ) {
          return false;
        }
        if (
          treeStatusFilter === 'consolidate_arch' &&
          !(n.healthStatus === 'consolidate_arch' || n.consecPatchCount >= 3)
        ) {
          return false;
        }
        if (
          treeStatusFilter === 'healthy_cooldown' &&
          !(n.healthStatus === 'healthy_cooldown' && n.inCooldown)
        ) {
          return false;
        }
      }
      if (!q) return true;
      const hay = [
        n.nodeKey,
        n.title,
        n.description,
        ...n.webPaths,
        ...n.cloudPaths,
        ...n.hostPaths,
        ...(n.microSpec ? [n.microSpec.cardId, n.microSpec.title] : []),
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    };

    if (!q && treeStatusFilter === 'all') return featureTree.domains;
    return featureTree.domains
      .map((dom) => {
        const domainTitleHit = q ? dom.domainTitle.toLowerCase().includes(q) : false;
        const nodes = dom.nodes.filter((mod) => {
          if (domainTitleHit && treeStatusFilter === 'all') return true;
          if (matchNode(mod)) return true;
          return (mod.children ?? []).some((ch) => matchNode(ch));
        });
        return { ...dom, nodes };
      })
      .filter((dom) => dom.nodes.length > 0);
  }, [featureTree.domains, treeSearch, treeStatusFilter]);

  useEffect(() => {
    setModuleExpansion((prev) => {
      const current = prev[projectId];
      let next: Record<string, boolean> | undefined;
      for (const dom of featureTree.domains) {
        for (const mod of dom.nodes) {
          const children = mod.children ?? [];
          if (
            children.length > 0 &&
            children.some((c) => c.healthStatus === 'running' || c.healthStatus === 'consolidate_arch') &&
            current?.[mod.nodeKey] === undefined
          ) {
            next ??= { ...current };
            next[mod.nodeKey] = true;
          }
        }
      }
      return next ? { ...prev, [projectId]: next } : prev;
    });
  }, [featureTree.domains, projectId, setModuleExpansion]);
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
      className="cc-so-panel cc-so-tree-panel"
    >
      <div className="cc-so-tree-head-stack">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>
          <h3 className="cc-so-tree-heading">功能树</h3>
          <span className="cc-sr-only">
            {hasThreeLevels
              ? summary.sourceKind === 'builtin'
                ? `全栈三级功能树与整批微规格卡入口（${summary.totalDomains} 大域 · ${summary.totalModules} 模块 · ${summary.totalNodes} 原子切片）`
                : `自动推导三级功能树与微规格卡（${summary.totalDomains} 大域 · ${summary.totalModules} 模块 · ${summary.totalNodes} 原子切片）`
              : summary.sourceKind === 'builtin'
                ? `全栈功能树扫描入口（${summary.totalDomains} 大域 · ${summary.totalNodes} 垂直功能节点）`
                : `自动推导项目功能树（${summary.totalDomains} 大域 · ${summary.totalNodes} 模块节点）`}
          </span>
          <Badge tone="blue">
            覆盖率 {summary.coveredNodes}/{summary.totalNodes} ({summary.coveragePercent}%)
          </Badge>
          {summary.needsAttentionNodes > 0 ? (
            <Badge tone="amber">待优化 {summary.needsAttentionNodes}</Badge>
          ) : (
            <Badge tone="default">冷区 {summary.unscannedNodes}</Badge>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
          <Button
            type="button"
            size="sm"
            variant="primary"
            data-tip={runBlocked ? runDisabledTip : '按功能树冷区与报错权重自动启动下一项 6 角色巡检'}
            loading={busyKey === 'feature-tree-auto'}
            loadingLabel="启动 6-Agent…"
            disabled={runBlocked}
            onClick={() => void onRunNextAuto()}
          >
            巡检下一冷区
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-expanded={allExpanded}
            onClick={toggleAllDomains}
          >
            {allExpanded ? '收起全部域' : '展开全部域'}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-tip={hostOffline ? '宿主机当前离线，暂不可同步仓库功能树' : undefined}
            loading={busyKey === 'sync-feature-tree'}
            loadingLabel="同步中…"
            disabled={Boolean(busyKey) || hostOffline}
            onClick={() => void onSyncTree()}
          >
            同步功能树
          </Button>
        </div>

        <details className="cc-so-tree-more">
          <summary>
            更多指标与轮巡推荐
            {baselineBadge?.tone === 'red' ? ' · 含基线分叉提示' : ''}
          </summary>
          <div className="cc-so-tree-more-body">
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
              {totalMicroSpecs > 0 && (
                <Badge tone="purple">
                  七态微规格卡 {verifiedMicroSpecs}/{totalMicroSpecs} 已验
                </Badge>
              )}
              <Badge tone="default">未扫冷区 {summary.unscannedNodes}</Badge>
              {summary.healthyCooldownNodes > 0 && (
                <Badge tone="green">健康冷却 {summary.healthyCooldownNodes}</Badge>
              )}
              {summary.consolidateArchNodes > 0 && (
                <Badge tone="purple">需架构收敛 {summary.consolidateArchNodes}</Badge>
              )}
              {baselineBadge && (
                <Badge tone={baselineBadge.tone}>{baselineBadge.label}</Badge>
              )}
            </div>
            {summary.recommendedNextNodeTitle && (
              <div style={{ fontSize: 'var(--fs-meta)', color: 'var(--dim)', overflowWrap: 'anywhere' }}>
                下一自动轮巡推荐：<strong style={{ color: 'var(--ink)' }}>{summary.recommendedNextNodeTitle}</strong>
                {summary.recommendedReason ? `（${summary.recommendedReason}）` : ''}
              </div>
            )}
          </div>
        </details>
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

      {/* Search & health status filter toolbar */}
      {featureTree.domains.length > 1 && (
        <div className="cc-so-tree-toolbar">
          <div className="cc-so-search-wrap">
            <input
              ref={treeSearchInputRef}
              className="cc-input cc-so-tree-search cc-so-tree-search-input"
              type="search"
              aria-label="搜索功能树节点、路径或规格卡"
              data-escape-trap={treeSearchFocused && Boolean(treeSearch) ? 'true' : undefined}
              value={treeSearch}
              onFocus={() => setTreeSearchFocused(true)}
              onBlur={() => setTreeSearchFocused(false)}
              onChange={(e) => setTreeSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Escape' && treeSearch) {
                  e.preventDefault();
                  e.stopPropagation();
                  setTreeSearch('');
                }
              }}
              placeholder="搜索功能域、模块或规格卡…"
            />
            {treeSearch && (
              <button
                type="button"
                className="cc-so-tree-search-clear"
                aria-label="清空功能树搜索"
                onClick={() => {
                  setTreeSearch('');
                  treeSearchInputRef.current?.focus();
                }}
              >
                ×
              </button>
            )}
          </div>
          <div className="cc-so-flex-wrap">
            {(
              [
                { key: 'all', label: '全部' },
                { key: 'unscanned', label: `冷区 (${summary.unscannedNodes})` },
                { key: 'needs_attention', label: `待优化 (${summary.needsAttentionNodes})` },
                { key: 'consolidate_arch', label: `架构收敛 (${summary.consolidateArchNodes})` },
                { key: 'healthy_cooldown', label: `冷却中 (${summary.healthyCooldownNodes})` },
              ] as const
            ).map((st) => (
              <Button
                key={st.key}
                type="button"
                size="sm"
                variant={treeStatusFilter === st.key ? 'primary' : 'ghost'}
                aria-pressed={treeStatusFilter === st.key}
                onClick={() => setTreeStatusFilter(st.key)}
              >
                {st.label}
              </Button>
            ))}
          </div>
        </div>
      )}

      <div className="cc-so-tree-domains-list">
        {filteredDomains.length === 0 ? (
          <div style={{ fontSize: 'var(--fs-meta)', color: 'var(--dim)', padding: '8px 4px' }}>
            当前筛选条件下无匹配功能节点，可清空关键词或切回「全部」。
          </div>
        ) : (
          filteredDomains.map((dom) => {
            const isOpen =
              Boolean(treeSearch.trim()) ||
              treeStatusFilter !== 'all' ||
              Boolean(expandedDomains[dom.domainKey]);
            return (
              <div
                key={dom.domainKey}
                data-testid={`feature-domain-${dom.domainKey}`}
                className="cc-so-tree-domain"
              >
                <div className="cc-so-domain-head">
                  <button
                    type="button"
                    className="cc-so-domain-toggle"
                    aria-expanded={isOpen}
                    onClick={() =>
                      setExpandedDomains((prev) => ({
                        ...prev,
                        [dom.domainKey]: !prev[dom.domainKey],
                      }))
                    }
                  >
                    <span className="cc-so-domain-chevron" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
                    <span className="cc-so-domain-label-wrap">
                      <strong className="cc-so-domain-title">{dom.domainTitle}</strong>
                      <span className="cc-so-domain-meta">
                        <span className="cc-sr-only">已覆盖 </span>
                        {dom.coveredNodes}/{dom.totalNodes}
                        {dom.runningNodes > 0 ? (
                          <span className="cc-so-domain-live"> · 运行中 {dom.runningNodes}</span>
                        ) : dom.openFindingsCount > 0 ? (
                          <span className="cc-so-domain-ask"> · 待修 {dom.openFindingsCount}</span>
                        ) : dom.recentErrorSignals > 0 ? (
                          <span className="cc-so-domain-ask"> · 报错 {dom.recentErrorSignals}</span>
                        ) : null}
                      </span>
                    </span>
                  </button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="cc-so-domain-run-btn"
                    data-tip={runBlocked ? runDisabledTip : `巡检功能域：${dom.domainTitle}`}
                    loading={busyKey === `feature-domain:${dom.domainKey}`}
                    loadingLabel="启动…"
                    disabled={runBlocked}
                    onClick={() => void onRunDomain(dom)}
                  >
                    巡检<span className="cc-sr-only">此功能域</span>
                  </Button>
                </div>

                {isOpen && (
                  <div className="cc-so-tree-nodes">
                    {dom.nodes.map((node) => {
                      const healthMeta = formatNodeHealthMeta(node);
                      const children = node.children ?? [];
                      const specBatch = node.microSpecBatch ?? (node.microSpec ? [node.microSpec] : []);
                      const hasChildren = children.length > 0;
                      const slicesOpen = Boolean(expandedModules?.[node.nodeKey]);
                      const batchOpen = Boolean(expandedSpecBatches[node.nodeKey]);
                      const anyChildRunning = children.some((c) => c.healthStatus === 'running');
                      const isNodeRunning = node.healthStatus === 'running' || anyChildRunning;
                      const isNodeDetailOpen =
                        Boolean(expandedNodes[node.nodeKey]) || batchOpen;
                      const childByKey = new Map(children.map((c) => [c.nodeKey, c]));
                      const signalTone = isNodeRunning
                        ? 'live'
                        : node.healthStatus === 'consolidate_arch' || node.consecPatchCount >= 3
                          ? 'alert'
                          : node.healthStatus === 'needs_attention' ||
                              node.openFindingsCount > 0 ||
                              node.recentErrorSignals > 0
                            ? 'ask'
                            : node.healthStatus === 'healthy_cooldown' && node.inCooldown
                              ? 'ok'
                              : 'soft';

                      return (
                        <div
                          key={node.nodeKey}
                          data-testid={`feature-node-${node.nodeKey}`}
                          className="cc-so-tree-node"
                          data-running={isNodeRunning}
                          data-expanded={isNodeDetailOpen}
                        >
                          <details
                            className="cc-so-tree-node-details"
                            open={isNodeDetailOpen}
                          >
                            <summary
                              className="cc-so-tree-node-summary"
                              onClick={(e) => {
                                if ((e.target as HTMLElement).closest('button')) return;
                                e.preventDefault();
                                const nextOpen = !isNodeDetailOpen;
                                setExpandedNodes((prev) => ({
                                  ...prev,
                                  [node.nodeKey]: nextOpen,
                                }));
                                if (!nextOpen) {
                                  setExpandedSpecBatches((prev) => ({
                                    ...prev,
                                    [node.nodeKey]: false,
                                  }));
                                  setModuleExpansion((prev) => ({
                                    ...prev,
                                    [projectId]: {
                                      ...prev[projectId],
                                      [node.nodeKey]: false,
                                    },
                                  }));
                                }
                              }}
                            >
                              <span
                                className="cc-so-tree-node-dot"
                                data-tone={signalTone}
                                aria-hidden="true"
                              />
                              <strong className="cc-so-tree-node-title">{node.title}</strong>
                              <span className="cc-so-tree-node-tail">
                                {isNodeRunning ? (
                                  <span className="cc-so-node-pill is-live">运行中</span>
                                ) : node.openFindingsCount > 0 ? (
                                  onJumpToFindings ? (
                                    <button
                                      type="button"
                                      className="cc-badge cc-badge-purple cc-so-node-jump-btn"
                                      data-tip="点击筛选查看该节点在问题池中的待修条目"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onJumpToFindings(node.nodeKey);
                                      }}
                                    >
                                      待修 {node.openFindingsCount}
                                    </button>
                                  ) : (
                                    <span className="cc-so-node-pill is-ask">
                                      待修 {node.openFindingsCount}
                                    </span>
                                  )
                                ) : (
                                  <span className="cc-so-node-chevron" aria-hidden="true">
                                    {isNodeDetailOpen ? '▾' : '▸'}
                                  </span>
                                )}
                              </span>
                            </summary>

                            <div className="cc-so-tree-node-body">
                              <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap', minWidth: 0 }}>
                                <Badge tone={healthMeta.tone}>{healthMeta.label}</Badge>
                                <Badge tone={node.defaultTrack === 'ui_review_card' ? 'purple' : 'default'}>
                                  {node.defaultTrack === 'ui_review_card' ? 'UI 预览卡' : '底层自动合入'}
                                </Badge>
                                {hasChildren && (
                                  <Badge tone="blue">
                                    子切片 {node.coveredLeaves ?? 0}/{node.totalLeaves ?? children.length}
                                  </Badge>
                                )}
                                {node.recentErrorSignals > 0 && (
                                  <Badge tone="amber">⚡ 报错信号 {node.recentErrorSignals}</Badge>
                                )}
                              </div>

                              {node.description && (
                                <div style={{ fontSize: 'var(--fs-meta)', color: 'var(--text)', lineHeight: 1.45, overflowWrap: 'anywhere' }}>
                                  {node.description}
                                </div>
                              )}

                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 'var(--fs-meta)', color: 'var(--dim)' }}>
                                <code className="mono">{node.nodeKey}</code>
                                <span>
                                  Web {node.webPaths.length} · Cloud {node.cloudPaths.length} · Host {node.hostPaths.length} · 单测 {node.testSuites.length}
                                </span>
                                <span>
                                  历史扫描 {node.scanCount} · 修复 {node.repairCount}
                                </span>
                              </div>

                              {node.lastSummary && (
                                <div className="cc-so-node-last-summary" title={undefined}>
                                  最近结论：{node.lastSummary}
                                </div>
                              )}

                              <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  data-tip={runBlocked ? runDisabledTip : undefined}
                                  loading={busyKey === `feature-node:${node.nodeKey}`}
                                  loadingLabel="启动中…"
                                  disabled={runBlocked}
                                  onClick={() => void onRunNode(node)}
                                >
                                  {hasChildren ? '巡检此模块' : '扫描优化此功能'}
                                </Button>
                                {specBatch.length > 0 && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    aria-expanded={batchOpen}
                                    data-testid={`toggle-micro-spec-batch-${node.nodeKey}`}
                                    onClick={() =>
                                      setExpandedSpecBatches((prev) => ({
                                        ...prev,
                                        [node.nodeKey]: !prev[node.nodeKey],
                                      }))
                                    }
                                  >
                                    {batchOpen ? '收起微规格卡' : `整批微规格卡 (${specBatch.length} 张)`}
                                  </Button>
                                )}
                                {hasChildren && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    aria-expanded={slicesOpen}
                                    data-testid={`toggle-sub-slices-${node.nodeKey}`}
                                    onClick={() => {
                                      const nextSlicesOpen = !slicesOpen;
                                      if (nextSlicesOpen) {
                                        setExpandedNodes((prev) => ({
                                          ...prev,
                                          [node.nodeKey]: true,
                                        }));
                                      }
                                      setModuleExpansion((prev) => ({
                                        ...prev,
                                        [projectId]: {
                                          ...prev[projectId],
                                          [node.nodeKey]: nextSlicesOpen,
                                        },
                                      }));
                                    }}
                                  >
                                    {slicesOpen ? '收起 L3 切片' : `展开 L3 切片 (${children.length})`}
                                  </Button>
                                )}
                              </div>

                        {batchOpen && specBatch.length > 0 && (
                          <div
                            data-testid={`micro-spec-batch-${node.nodeKey}`}
                            style={{
                              display: 'grid',
                              gap: 8,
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
                              <span style={{ fontSize: 'var(--fs-meta)', fontWeight: 600, color: 'var(--ink)' }}>
                                整批七态 Zero-Stub 微规格卡（{specBatch.length} 张 · 先对齐跨卡边界再逐切片快测推进 · 禁逐卡慢速浏览器 E2E）
                              </span>
                            </div>
                            <div
                              style={{
                                display: 'grid',
                                gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))',
                                gap: 8,
                                minWidth: 0,
                              }}
                            >
                              {specBatch.map((card) => (
                                <MicroSpecCardBody
                                  key={card.cardId}
                                  card={card}
                                  sliceNode={childByKey.get(card.sliceNodeKey) ?? (hasChildren ? null : node)}
                                  busyKey={busyKey}
                                  hasActiveRun={hasActiveRun || hostOffline}
                                  disabledTip={runDisabledTip}
                                  onRunSlice={onRunNode}
                                />
                              ))}
                            </div>
                          </div>
                        )}

                        {isNodeDetailOpen && hasChildren && slicesOpen && (
                          <div
                            data-testid={`feature-sub-slices-${node.nodeKey}`}
                            style={{
                              display: 'grid',
                              gap: 6,
                              paddingLeft: 10,
                              borderLeft: '2px solid var(--hair)',
                              marginTop: 2,
                              minWidth: 0,
                            }}
                          >
                            {children.map((child) => {
                              const childHealth = formatNodeHealthMeta(child);
                              const sliceSpecOpen = Boolean(expandedSliceSpecs[child.nodeKey]);
                              return (
                                <div
                                  key={child.nodeKey}
                                  data-testid={`feature-slice-${child.nodeKey}`}
                                  style={{
                                    display: 'grid',
                                    gap: 5,
                                    padding: '7px 9px',
                                    borderRadius: 6,
                                    background: 'var(--well)',
                                    border:
                                      child.healthStatus === 'running'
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
                                      gap: 5,
                                    }}
                                  >
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap', minWidth: 0 }}>
                                      {child.microSpec && (
                                        <Badge tone="purple">{child.microSpec.cardId}</Badge>
                                      )}
                                      <strong style={{ fontSize: 'var(--fs-meta)', color: 'var(--ink)' }}>
                                        {child.title}
                                      </strong>
                                      <Badge tone={childHealth.tone}>{childHealth.label}</Badge>
                                      {child.openFindingsCount > 0 && (
                                        <Badge tone="purple">📌 待修 {child.openFindingsCount}</Badge>
                                      )}
                                    </div>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                                      {child.microSpec && (
                                        <Button
                                          type="button"
                                          size="sm"
                                          variant="ghost"
                                          aria-expanded={sliceSpecOpen}
                                          data-testid={`toggle-slice-spec-${child.nodeKey}`}
                                          onClick={() =>
                                            setExpandedSliceSpecs((prev) => ({
                                              ...prev,
                                              [child.nodeKey]: !prev[child.nodeKey],
                                            }))
                                          }
                                        >
                                          {sliceSpecOpen ? '收起规格卡' : '查看规格卡'}
                                        </Button>
                                      )}
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="ghost"
                                        data-testid={`run-feature-slice-${child.nodeKey}`}
                                        data-tip={runBlocked ? runDisabledTip : undefined}
                                        loading={busyKey === `feature-node:${child.nodeKey}`}
                                        loadingLabel="启动中…"
                                        disabled={runBlocked}
                                        onClick={() => void onRunNode(child)}
                                      >
                                        扫描优化此切片
                                      </Button>
                                    </div>
                                  </div>
                                  <div style={{ fontSize: 'var(--fs-meta)', color: 'var(--dim)', overflowWrap: 'anywhere' }}>
                                    <code className="mono">{child.nodeKey}</code>
                                    {' · '}
                                    Web {child.webPaths.length} · Cloud {child.cloudPaths.length} · Host {child.hostPaths.length} · 单测 {child.testSuites.length}
                                    {' · '}扫描 {child.scanCount} · 修复 {child.repairCount}
                                  </div>
                                  {sliceSpecOpen && child.microSpec && (
                                    <MicroSpecCardBody
                                      card={child.microSpec}
                                      sliceNode={child}
                                      busyKey={busyKey}
                                      hasActiveRun={hasActiveRun || hostOffline}
                                      disabledTip={runDisabledTip}
                                      onRunSlice={onRunNode}
                                    />
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                            </div>
                          </details>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

const VALID_ROLE_HARNESSES: readonly HarnessKind[] = [
  'codex',
  'claude',
  'droid',
  'antigravity',
  'dsh',
];

function sanitizeRoleHarness(raw: unknown): {
  harness: HarnessKind;
  corrupted: boolean;
  recoveredChannelId: string | null;
} {
  const str = typeof raw === 'string' ? raw.trim() : '';
  if (str.startsWith('channel:')) {
    return {
      harness: 'codex',
      corrupted: true,
      recoveredChannelId: str.slice('channel:'.length).trim() || null,
    };
  }
  if (str.startsWith('ch:')) {
    return {
      harness: 'codex',
      corrupted: true,
      recoveredChannelId: str.slice('ch:'.length).trim() || null,
    };
  }
  const stripped = str.replace(/^(?::?builtin:|native:)+/, '');
  const valid = (VALID_ROLE_HARNESSES as readonly string[]).includes(stripped)
    ? (stripped as HarnessKind)
    : 'codex';
  return {
    harness: valid,
    corrupted: stripped !== str || valid !== str,
    recoveredChannelId: null,
  };
}

export function parseRoleExecutorSelectValue(
  raw: string,
  fallbackHostId: string,
):
  | { kind: 'channel'; channelId: string }
  | { kind: 'native'; hostId: string; harness: HarnessKind } {
  const trimmed = raw.trim();
  if (trimmed.startsWith('channel:')) {
    return { kind: 'channel', channelId: trimmed.slice('channel:'.length) };
  }
  if (trimmed.startsWith('ch:')) {
    return { kind: 'channel', channelId: trimmed.slice('ch:'.length) };
  }
  if (trimmed.startsWith('host:')) {
    const marker = '::builtin:';
    const markerIdx = trimmed.indexOf(marker);
    if (markerIdx > 'host:'.length) {
      const hostId = trimmed.slice('host:'.length, markerIdx) || fallbackHostId;
      const harness = sanitizeRoleHarness(trimmed.slice(markerIdx + marker.length)).harness;
      return { kind: 'native', hostId, harness };
    }
    const rest = trimmed.slice('host:'.length);
    const sep = rest.indexOf(':');
    if (sep > 0) {
      const hostId = rest.slice(0, sep) || fallbackHostId;
      const harness = sanitizeRoleHarness(rest.slice(sep + 1)).harness;
      return { kind: 'native', hostId, harness };
    }
  }
  return {
    kind: 'native',
    hostId: fallbackHostId,
    harness: sanitizeRoleHarness(trimmed).harness,
  };
}

export function formatRoleExecutorSelectValue(
  slot: ExecutorFallbackSlot,
  subOptions: ReadonlyArray<{ value: string }>,
  defaultHostId: string,
): string {
  const { harness: cleanHarness, recoveredChannelId } = sanitizeRoleHarness(slot.harness);
  const channelId = slot.channelId?.trim() || recoveredChannelId;
  if (channelId) {
    const modernChannel = `channel:${channelId}`;
    if (subOptions.some((o) => o.value === modernChannel)) return modernChannel;
    const legacyChannel = `ch:${channelId}`;
    if (subOptions.some((o) => o.value === legacyChannel)) return legacyChannel;
    return modernChannel;
  }
  const hostKey = slot.hostId?.trim() || defaultHostId;
  const candidates = [
    ...(hostKey ? [`host:${hostKey}::builtin:${cleanHarness}`, `host:${hostKey}:${cleanHarness}`] : []),
    `builtin:${cleanHarness}`,
    `native:${cleanHarness}`,
  ];
  for (const candidate of candidates) {
    if (subOptions.some((o) => o.value === candidate)) return candidate;
  }
  return hostKey ? `host:${hostKey}::builtin:${cleanHarness}` : `builtin:${cleanHarness}`;
}

export function normalizeRoleExecutorSlot(
  slot: ExecutorFallbackSlot | null | undefined,
  fallbackHostId: string,
  effectiveCatalogs: StoredHarnessCatalogItem[] = [],
  channelById?: Map<string, ModelChannelItem>,
): ExecutorFallbackSlot | null {
  if (!slot || typeof slot.model !== 'string' || !slot.model.trim()) return null;
  const { harness: parsedHarness, corrupted, recoveredChannelId } = sanitizeRoleHarness(slot.harness);
  const channelId = slot.channelId?.trim() || recoveredChannelId || null;
  const ch = channelId ? channelById?.get(channelId) : undefined;
  const harness: HarnessKind = ch ? ch.carrierHarness : parsedHarness;
  const hostId = channelId ? null : (slot.hostId?.trim() || fallbackHostId || null);
  let model = slot.model.trim();
  let effort = typeof slot.effort === 'string' && slot.effort.trim() ? slot.effort.trim() : 'high';

  const isStaleCorruptedStub =
    (corrupted || Boolean(recoveredChannelId)) && model === 'gpt-6.2-sol';
  const isCrossHarnessStub = !channelId && harness !== 'codex' && model === 'gpt-6.2-sol';
  if (isStaleCorruptedStub || isCrossHarnessStub) {
    const resolved = ch
      ? resolveChannelModels(ch, undefined, effectiveCatalogs, fallbackHostId)
      : resolveHarnessModels(effectiveCatalogs, hostId || fallbackHostId, harness);
    if (resolved.defaultModel && (resolved.defaultModel !== 'gpt-6.2-sol' || harness === 'codex')) {
      model = resolved.defaultModel;
      const effs = resolved.effortsForModel(model);
      if (effs.length > 0 && !effs.includes(effort)) {
        effort = effs.includes(resolved.defaultEffort)
          ? resolved.defaultEffort
          : effs.includes('high')
            ? 'high'
            : effs[effs.length - 1] || 'high';
      }
    }
  }

  return {
    ...slot,
    hostId,
    harness,
    channelId,
    channelName: channelId ? (slot.channelName ?? ch?.name ?? null) : null,
    model,
    effort,
  };
}

export function normalizeRoleExecutorsMap(
  raw: RoleExecutorOverrides | undefined,
  fallbackHostId: string,
  effectiveCatalogs: StoredHarnessCatalogItem[] = [],
  channelById?: Map<string, ModelChannelItem>,
): RoleExecutorOverrides {
  const out: RoleExecutorOverrides = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const role of SIX_ROLE_ORDER) {
    const normalized = normalizeRoleExecutorSlot(
      raw[role],
      fallbackHostId,
      effectiveCatalogs,
      channelById,
    );
    if (normalized) {
      out[role] = normalized;
    }
  }
  return out;
}

function serializeRoleOverridesForDiff(map: RoleExecutorOverrides): string {
  return JSON.stringify(
    SIX_ROLE_ORDER.map((role) => {
      const s = map[role];
      if (!s || !s.model?.trim()) return null;
      return {
        hostId: s.channelId ? null : (s.hostId ?? null),
        harness: s.harness,
        channelId: s.channelId ?? null,
        model: s.model.trim(),
        effort: s.effort || 'high',
      };
    }),
  );
}

export function RoleExecutorsOverridePanel({
  roleExecutors,
  subOptions,
  effectiveCatalogs,
  channelById,
  defaultHostId,
  busy,
  syncingModels = false,
  onSyncModels,
  onDirtyChange,
  onSave,
}: {
  roleExecutors?: RoleExecutorOverrides;
  subOptions: Array<{ value: string; label: string; group?: string }>;
  effectiveCatalogs: StoredHarnessCatalogItem[];
  channelById: Map<string, ModelChannelItem>;
  defaultHostId: string;
  busy: boolean;
  syncingModels?: boolean;
  onSyncModels?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onSave: (next: RoleExecutorOverrides) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const resetAllConfirm = useConfirmArm(3500);
  const roleExecutorsKey = JSON.stringify(roleExecutors ?? {});
  const persistedNormalized = useMemo(
    () => normalizeRoleExecutorsMap(roleExecutors, defaultHostId, effectiveCatalogs, channelById),
    [roleExecutorsKey, defaultHostId, effectiveCatalogs, channelById],
  );
  const [draft, setDraft] = useState<RoleExecutorOverrides>(() => persistedNormalized);

  useEffect(() => {
    setDraft(persistedNormalized);
    resetAllConfirm.disarm();
  }, [roleExecutorsKey, defaultHostId, resetAllConfirm.disarm]);

  const normalizedDraft = useMemo(
    () => normalizeRoleExecutorsMap(draft, defaultHostId, effectiveCatalogs, channelById),
    [draft, defaultHostId, effectiveCatalogs, channelById],
  );

  const isDirty = useMemo(
    () =>
      serializeRoleOverridesForDiff(normalizedDraft) !==
      serializeRoleOverridesForDiff(persistedNormalized),
    [normalizedDraft, persistedNormalized],
  );

  useEffect(() => {
    onDirtyChange?.(isDirty);
    return () => {
      onDirtyChange?.(false);
    };
  }, [isDirty, onDirtyChange]);

  const customCount = SIX_ROLE_ORDER.filter((r) => Boolean(draft[r]?.model)).length;

  useEffect(() => {
    if (!open || customCount === 0 || busy) {
      resetAllConfirm.disarm();
    }
  }, [open, customCount, busy, resetAllConfirm.disarm]);

  return (
    <div
      data-testid="optimization-role-executors"
      style={{
        display: 'grid',
        gridTemplateColumns: 'minmax(0, 1fr)',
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
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
          <span style={{ fontSize: 'var(--fs-meta)', fontWeight: 600, color: 'var(--ink)' }}>
            按角色单独指定模型（6 角色关注点分离）
          </span>
          <Badge tone={customCount > 0 ? 'purple' : 'default'}>
            {customCount > 0 ? `已自定义 ${customCount}/6 角色` : '全部继承主/备轮转链'}
          </Badge>
          {isDirty && (
            <Badge tone="amber">有未保存修改</Badge>
          )}
          <span style={{ fontSize: 'var(--fs-meta)', color: 'var(--dim)' }}>
            修改需点击「保存 6 角色模型分配」生效；未指定角色继续继承主/备轮转链并在 429 时自动兜底
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {open && onSyncModels && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              loading={syncingModels}
              loadingLabel="同步中…"
              disabled={busy || syncingModels}
              onClick={onSyncModels}
            >
              同步订阅模型
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? '收起角色模型配置' : '展开按角色配置'}
          </Button>
        </div>
      </div>

      {open && (
        <div style={{ display: 'grid', gap: 8 }}>
          {SIX_ROLE_ORDER.map((role) => {
            const rawSlot = draft[role] ?? null;
            const slot = rawSlot
              ? normalizeRoleExecutorSlot(rawSlot, defaultHostId, effectiveCatalogs, channelById)
              : null;
            const isCustom = Boolean(slot?.model);
            const execVal = slot
              ? formatRoleExecutorSelectValue(slot, subOptions, defaultHostId)
              : '__inherit__';
            const cat = slot
              ? slot.channelId && channelById.get(slot.channelId)
                ? resolveChannelModels(
                    channelById.get(slot.channelId)!,
                    slot.model,
                    effectiveCatalogs,
                    slot.hostId || defaultHostId,
                  )
                : resolveHarnessModels(
                    effectiveCatalogs,
                    slot.hostId || defaultHostId,
                    slot.harness,
                    slot.model === 'gpt-6.2-sol' && slot.harness !== 'codex'
                      ? undefined
                      : slot.model,
                  )
              : null;
            const modelOpts = cat
              ? cat.models.map((m) => ({
                  value: m.id,
                  label: formatModelOptionLabel(m),
                }))
              : [];
            if (slot?.model && !modelOpts.some((o) => o.value === slot.model)) {
              modelOpts.unshift({ value: slot.model, label: `◎ ${slot.model}` });
            }
            const effList = cat && slot ? cat.effortsForModel(slot.model || cat.defaultModel) : ['high'];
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
                  background: 'var(--raised)',
                  border: '1px solid var(--hair)',
                  minWidth: 0,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 'var(--fs-num)', color: 'var(--ink)' }}>
                      {SIX_ROLE_DISPLAY[role].fullLabel}
                    </strong>
                    <span style={{ fontSize: 'var(--fs-meta)', color: 'var(--dim)' }}>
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
                    gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 145px), 1fr))',
                    gap: 6,
                    minWidth: 0,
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
                      const parsed = parseRoleExecutorSelectValue(raw, defaultHostId);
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
                            hostId: null,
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
                            hostId: parsed.hostId || null,
                            harness: parsed.harness,
                            channelId: null,
                            channelName: null,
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

          {isDirty && (
            <div className="cc-so-dirty-bar" data-testid="role-executors-dirty-bar">
              <span style={{ fontSize: 'var(--fs-num)', color: 'var(--ink)', fontWeight: 500 }}>
                6 角色模型分配有未保存修改（与上方主模型/备选链不同，需点击右侧按钮显式保存生效）
              </span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  resetAllConfirm.disarm();
                  setDraft(persistedNormalized);
                }}
              >
                放弃未保存修改
              </Button>
            </div>
          )}

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6, flexWrap: 'wrap' }}>
            <Button
              type="button"
              size="sm"
              variant={resetAllConfirm.armed ? 'danger' : 'ghost'}
              data-tip={
                resetAllConfirm.armed
                  ? '3.5 秒内再次点击确认清空全部角色覆盖，按 Esc 取消'
                  : undefined
              }
              disabled={busy || customCount === 0}
              onClick={() =>
                resetAllConfirm.trigger(() => {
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
                })
              }
            >
              {resetAllConfirm.armed
                ? `确认清空 ${customCount} 项角色覆盖？`
                : '全部恢复默认继承'}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="primary"
              loading={busy}
              loadingLabel="保存中…"
              disabled={busy}
              onClick={() => {
                resetAllConfirm.disarm();
                void onSave(normalizedDraft);
              }}
            >
              保存 6 角色模型分配
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
