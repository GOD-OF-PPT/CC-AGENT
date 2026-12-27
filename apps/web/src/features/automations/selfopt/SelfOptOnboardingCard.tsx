import { Badge, Button, StudioSelect } from '../../../components/ui/primitives';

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

  return (
    <div className="cc-so-onboarding" data-testid="self-opt-onboarding">
      <div className="cc-so-flex-between">
        <div className="cc-so-flex-wrap">
          <strong style={{ fontSize: 14, color: 'var(--ink)' }}>
            初始化「{projectName}」自优化管家
          </strong>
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

      <p style={{ margin: 0, fontSize: 12.5, color: 'var(--dim)', lineHeight: 1.55 }}>
        自优化系统会在隔离 Git Worktree 中按 6 角色流水线巡检代码、运行四重门禁并沉淀项目规范，绝不直接污染主工作目录。按以下 3 步即可启航：
      </p>

      <div className="cc-so-onboarding-steps">
        <div className="cc-so-onboarding-step">
          <div className="cc-so-flex-wrap">
            <Badge tone="blue">第 1 步</Badge>
            <strong style={{ fontSize: 12, color: 'var(--ink)' }}>确认目标仓库</strong>
          </div>
          <StudioSelect
            ariaLabel="选择自优化目标项目"
            value={selectedProjectId}
            disabled={anyBusy}
            searchable
            searchPlaceholder="搜索项目名称…"
            onChange={onSelectProject}
            options={projectOptions}
          />
          <span style={{ fontSize: 11, color: 'var(--dim)' }}>
            将自动同步该仓库的功能树切片与门禁验证命令。
          </span>
        </div>

        <div className="cc-so-onboarding-step">
          <div className="cc-so-flex-wrap">
            <Badge tone="blue">第 2 步</Badge>
            <strong style={{ fontSize: 12, color: 'var(--ink)' }}>选择合入安全级别</strong>
          </div>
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
          <span style={{ fontSize: 11, color: 'var(--dim)' }}>
            显性 UI 交互变更默认生成可视化 Diff 预览确认卡。
          </span>
        </div>

        <div className="cc-so-onboarding-step">
          <div className="cc-so-flex-wrap">
            <Badge tone="purple">第 3 步</Badge>
            <strong style={{ fontSize: 12, color: 'var(--ink)' }}>一键启动</strong>
          </div>
          <div className="cc-so-stack" style={{ gap: 6 }}>
            <Button
              type="button"
              size="sm"
              variant="primary"
              data-tip={hostOffline ? '宿主机离线，上线后可一键初始化常驻自优化管家' : undefined}
              loading={busyInit}
              loadingLabel="初始化中…"
              disabled={anyBusy || hostOffline}
              onClick={onBootstrapAndEnable}
            >
              立即初始化常驻会话并启用
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-tip={hostOffline ? '宿主机离线，暂不可执行全仓只读扫描' : undefined}
              loading={busyDiscovery}
              loadingLabel="全仓扫描中…"
              disabled={anyBusy || hostOffline || !selectedProjectId}
              onClick={onRunReadonlyDiscovery}
            >
              先只读全仓扫描入池（不改代码）
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
