import { CloseIcon } from '../../../components/ui/icons';
import '../../../features/quotas/quotas-dashboard.css';
import type { FixtureModule, FixtureState } from '../registry';
import { WorkflowRunsABProposal } from './WorkflowRunsABProposals';
import './workflow-fixture.css';
import './workflow-runs-ab.css';

interface WorkflowRunsABScenario {
  id: string;
  title: string;
  dataset: 'ready' | 'stress' | 'no-error' | 'empty';
  initialFilter?: 'all' | 'active' | 'completed' | 'ended_error';
  constrained?: boolean;
  stress?: boolean;
  viewport?: 'desktop' | 'mobile' | 'both';
}

const WORKFLOW_RUNS_AB_SCENARIOS: WorkflowRunsABScenario[] = [
  {
    id: 'runs-ready',
    title: '执行记录 · 常规多态就绪（运行 / 待复核 / 暂停 / 完成 / 失败）',
    dataset: 'ready',
  },
  {
    id: 'runs-stress',
    title: '执行记录 · 高熵压力（26 条记录 + 原始诊断/枚举清洗 + 多步循环）',
    dataset: 'stress',
    stress: true,
  },
  {
    id: 'runs-filter-active',
    title: '执行记录 · 筛选进行中/暂停（多待处理高熵）',
    dataset: 'stress',
    initialFilter: 'active',
    stress: true,
  },
  {
    id: 'runs-filter-empty',
    title: '执行记录 · 筛选结果为空（失败/终止无匹配）',
    dataset: 'no-error',
    initialFilter: 'ended_error',
  },
  {
    id: 'runs-constrained-stress',
    title: '受限容器 (744px) · 执行记录高熵压力',
    dataset: 'stress',
    stress: true,
    constrained: true,
    viewport: 'desktop',
  },
  {
    id: 'runs-empty',
    title: '执行记录 · 首次无执行记录引导空态',
    dataset: 'empty',
  },
];

function WorkflowRunsProposalShell({
  variant,
  scenario,
}: {
  variant: 'a' | 'b';
  scenario: WorkflowRunsABScenario;
}) {
  return (
    <div className={`workflow-fixture-stage${scenario.constrained ? ' is-constrained' : ''}`}>
      <div className="v3-modal-backdrop" role="dialog" aria-modal="true" aria-label="二级视图">
        <div className="v3-modal-card xl cc-sec-modal-card">
          <div className="v3-modal-head cc-sec-modal-head">
            <div className="cc-sec-tabs-scroll">
              <div className="v3-segmented cc-secondary-tabs cc-sec-tabs" role="tablist" aria-label="工作台视图">
                <button type="button" role="tab" aria-selected={false} tabIndex={-1}>
                  定时自动化
                </button>
                <button type="button" role="tab" aria-selected={true} tabIndex={0} className="active">
                  工作流
                </button>
                <button type="button" role="tab" aria-selected={false} tabIndex={-1}>
                  订阅额度
                </button>
                <button type="button" role="tab" aria-selected={false} tabIndex={-1}>
                  用量统计
                </button>
              </div>
            </div>
            <button
              type="button"
              className="v3-modal-close-btn cc-sec-close-btn"
              title="关闭 (Esc)"
              aria-label="关闭"
            >
              <CloseIcon size={15} />
            </button>
          </div>
          <div className="v3-secondary-modal-body">
            <WorkflowRunsABProposal
              variant={variant}
              dataset={scenario.dataset}
              initialFilter={scenario.initialFilter}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

function buildStates(variant: 'a' | 'b'): FixtureState[] {
  return WORKFLOW_RUNS_AB_SCENARIOS.map((scenario) => ({
    id: scenario.id,
    title: scenario.title,
    stress: Boolean(scenario.stress),
    viewport: scenario.viewport ?? 'both',
    frameStyle: scenario.constrained ? { maxWidth: 744, marginInline: 'auto' } : undefined,
    render: () => (
      <WorkflowRunsProposalShell key={`${variant}-${scenario.id}`} variant={variant} scenario={scenario} />
    ),
  }));
}

export const fixtures: FixtureModule[] = [
  {
    fixtureId: 'workflow-runs-proposal-a',
    title: 'Batch 3.2 方案 A · 单栏「需关注焦点 + 冷静历史账本」',
    description:
      '全宽双段单栏流：去重顶栏活跃条，上方聚合进行中/待复核任务与精简步骤进度，下方 2 行历史账本默认折起步骤明细与原始诊断（H13/H19/H20/H22），严格 12 条分页。',
    kind: 'ab-proposal',
    auditRootSelector: '.v3-modal-card',
    states: buildStates('a'),
  },
  {
    fixtureId: 'workflow-runs-proposal-b',
    title: 'Batch 3.2 方案 B · 双栏「左目录轨 × 右步骤轨迹检视台」',
    description:
      '延续 Batch 2 与 Batch 3.1 的左轨右画布专业工作台家族：左 336px Sticky 限高目录轨（H16/H17）快速点选，右宽检视台聚焦单条运行记录、唯一 Primary CTA 与纵向步骤时间线，< 900px 自动单栏回退。',
    kind: 'ab-proposal',
    auditRootSelector: '.v3-modal-card',
    states: buildStates('b'),
  },
];
