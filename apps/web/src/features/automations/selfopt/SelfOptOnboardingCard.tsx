import { useEffect, useRef } from 'react';
import { Badge, Banner, Button, DisabledHint, StudioSelect } from '../../../components/ui/primitives';

export interface SelfOptOnboardingCardProps {
  projectName: string;
  hostName: string | null;
  hostOffline: boolean;
  projectOptions: Array<{ value: string; label: string }>;
  selectedProjectId: string;
  disposalPolicy: 'auto_merge_low_risk' | 'review_card';
  busyInit: boolean;
  busyDiscovery: boolean;
  busyPolicy: boolean;
  onSelectProject: (projectId: string) => void;
  onChangeDisposalPolicy: (policy: 'auto_merge_low_risk' | 'review_card') => void;
  onBootstrapAndEnable: () => void;
  onRunReadonlyDiscovery: () => void;
  onOpenAdvancedWorkspace: () => void;
}

export function SelfOptOnboardingCard({
  projectName,
  hostName,
  hostOffline,
  projectOptions,
  selectedProjectId,
  disposalPolicy,
  busyInit,
  busyDiscovery,
  busyPolicy,
  onSelectProject,
  onChangeDisposalPolicy,
  onBootstrapAndEnable,
  onRunReadonlyDiscovery,
  onOpenAdvancedWorkspace,
}: SelfOptOnboardingCardProps) {
  const anyBusy = busyInit || busyDiscovery || busyPolicy;
  const mountedRef = useRef(true);
  const actionInFlightRef = useRef(false);
  const actionSeqRef = useRef(0);
  const actionTimerRef = useRef<number | null>(null);
  const latestAnyBusyRef = useRef(anyBusy);
  latestAnyBusyRef.current = anyBusy;
  const prevAnyBusyRef = useRef(anyBusy);

  const clearActionTimer = () => {
    if (actionTimerRef.current !== null) {
      window.clearTimeout(actionTimerRef.current);
      actionTimerRef.current = null;
    }
  };

  const resetActionGuard = () => {
    actionSeqRef.current += 1;
    clearActionTimer();
    actionInFlightRef.current = false;
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      resetActionGuard();
    };
  }, []);

  useEffect(() => {
    if (prevAnyBusyRef.current && !anyBusy) {
      resetActionGuard();
    }
    prevAnyBusyRef.current = anyBusy;
  }, [anyBusy]);

  useEffect(() => {
    resetActionGuard();
  }, [selectedProjectId]);

  const runGuardedStep3Action = (disabled: boolean, fn: () => unknown) => {
    if (disabled || actionInFlightRef.current) return;
    clearActionTimer();
    const seq = ++actionSeqRef.current;
    actionInFlightRef.current = true;
    let res: unknown;
    try {
      res = fn();
    } catch {
      if (actionSeqRef.current === seq) {
        actionInFlightRef.current = false;
      }
      return;
    }
    if (
      res !== null &&
      (typeof res === 'object' || typeof res === 'function') &&
      typeof (res as PromiseLike<unknown>).then === 'function'
    ) {
      const release = () => {
        if (mountedRef.current && actionSeqRef.current === seq) {
          actionInFlightRef.current = false;
        }
      };
      void Promise.resolve(res).then(release, release);
    } else if (typeof window !== 'undefined') {
      actionTimerRef.current = window.setTimeout(() => {
        actionTimerRef.current = null;
        if (mountedRef.current && actionSeqRef.current === seq && !latestAnyBusyRef.current) {
          actionInFlightRef.current = false;
        }
      }, 0);
    } else if (actionSeqRef.current === seq) {
      actionInFlightRef.current = false;
    }
  };

  const initDisabled = anyBusy || hostOffline || !selectedProjectId;
  const initReason = !selectedProjectId
    ? '请先在第 1 步选择目标仓库'
    : hostOffline
      ? '宿主机离线，上线后可一键初始化常驻自优化管家'
      : anyBusy
        ? '操作进行中，请稍候…'
        : undefined;

  const discoveryDisabled = anyBusy || hostOffline || !selectedProjectId;
  const discoveryReason = !selectedProjectId
    ? '请先在第 1 步选择目标仓库'
    : hostOffline
      ? '宿主机离线，暂不可执行全仓只读扫描'
      : anyBusy
        ? '操作进行中，请稍候…'
        : undefined;

  return (
    <div
      className="cc-so-onboarding"
      data-testid="self-opt-onboarding"
      aria-busy={anyBusy || undefined}
    >
      <div className="cc-so-flex-between">
        <div className="cc-so-flex-wrap">
          <h3 className="cc-so-section-title">初始化「{projectName}」自优化管家</h3>
          <Badge tone="amber">待初始化</Badge>
          <Badge tone={hostOffline ? 'red' : 'green'}>
            {hostName ? `${hostName} · ${hostOffline ? '离线' : '在线'}` : hostOffline ? '宿主机离线' : '宿主机就绪'}
          </Badge>
        </div>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={onOpenAdvancedWorkspace}
        >
          展开完整高级控制台 →
        </Button>
      </div>

      {hostOffline && (
        <Banner tone="amber">
          {hostName ? `宿主机「${hostName}」当前离线` : '宿主机当前离线'}
          ，暂不可启动初始化或只读扫描；您仍可先调整配置，或点击右上角「展开完整高级控制台」查看历史记录与规则库。
        </Banner>
      )}

      <p style={{ margin: 0, fontSize: 'var(--fs-meta)', color: 'var(--dim)', lineHeight: 1.55 }}>
        自优化系统会在隔离 Git Worktree 中按 6 角色流水线巡检代码、运行四重门禁并沉淀项目规范，绝不直接污染主工作目录。按以下 3 步即可启航：
      </p>

      <ol className="cc-so-onboarding-steps">
        <li className="cc-so-onboarding-step">
          <div className="cc-so-flex-wrap">
            <Badge tone="blue">第 1 步</Badge>
            <strong style={{ fontSize: 'var(--fs-meta)', color: 'var(--ink)' }}>确认目标仓库</strong>
          </div>
          <DisabledHint
            disabled={projectOptions.length === 0 && !anyBusy}
            reason="暂无可用仓库，请先在工作台添加托管项目"
          >
            <StudioSelect
              ariaLabel="选择自优化目标项目"
              value={selectedProjectId}
              placeholder={projectOptions.length > 0 ? '请选择目标项目…' : '暂无可用仓库，请先添加项目'}
              disabled={anyBusy || projectOptions.length === 0}
              searchable
              searchPlaceholder="搜索项目名称…"
              onChange={onSelectProject}
              options={projectOptions}
            />
          </DisabledHint>
          <span style={{ fontSize: 'var(--fs-meta)', color: 'var(--dim)' }}>
            将自动同步该仓库的功能树切片与门禁验证命令。
          </span>
        </li>

        <li className="cc-so-onboarding-step">
          <div className="cc-so-flex-wrap">
            <Badge tone="blue">第 2 步</Badge>
            <strong style={{ fontSize: 'var(--fs-meta)', color: 'var(--ink)' }}>选择合入安全级别</strong>
          </div>
          <DisabledHint
            disabled={!selectedProjectId && !anyBusy}
            reason="请先在第 1 步选择目标仓库"
          >
            <StudioSelect
              ariaLabel="选择项目自优化合入策略"
              value={disposalPolicy}
              disabled={anyBusy || !selectedProjectId}
              onChange={(val) => onChangeDisposalPolicy(val as 'auto_merge_low_risk' | 'review_card')}
              options={[
                { value: 'review_card', label: '门禁通过待人工确认（推荐）' },
                { value: 'auto_merge_low_risk', label: '全绿自动合入（UI 仍需确认）' },
              ]}
            />
          </DisabledHint>
          <span style={{ fontSize: 'var(--fs-meta)', color: 'var(--dim)' }}>
            显性 UI 交互变更默认生成可视化 Diff 预览确认卡。
          </span>
        </li>

        <li className="cc-so-onboarding-step">
          <div className="cc-so-flex-wrap">
            <Badge tone="purple">第 3 步</Badge>
            <strong style={{ fontSize: 'var(--fs-meta)', color: 'var(--ink)' }}>一键启动</strong>
          </div>
          <div className="cc-so-stack" style={{ gap: 6 }}>
            <DisabledHint disabled={initDisabled} reason={initReason}>
              <Button
                type="button"
                size="sm"
                variant="primary"
                loading={busyInit}
                loadingLabel="初始化中…"
                disabled={initDisabled}
                onClick={() => runGuardedStep3Action(initDisabled, onBootstrapAndEnable)}
              >
                立即初始化常驻会话并启用
              </Button>
            </DisabledHint>
            <DisabledHint disabled={discoveryDisabled} reason={discoveryReason}>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                loading={busyDiscovery}
                loadingLabel="全仓扫描中…"
                disabled={discoveryDisabled}
                onClick={() => runGuardedStep3Action(discoveryDisabled, onRunReadonlyDiscovery)}
              >
                先只读全仓扫描入池（不改代码）
              </Button>
            </DisabledHint>
          </div>
        </li>
      </ol>

      {anyBusy && (
        <div className="cc-so-inline-status" role="status" aria-live="polite">
          {busyInit
            ? '正在初始化常驻自优化会话并同步配置…'
            : busyDiscovery
              ? '正在执行全仓只读扫描并将发现写入问题池…'
              : '正在保存项目自优化合入策略…'}
        </div>
      )}
    </div>
  );
}
