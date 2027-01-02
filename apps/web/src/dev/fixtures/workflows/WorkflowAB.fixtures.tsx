import { CloseIcon } from '../../../components/ui/icons';
import '../../../features/quotas/quotas-dashboard.css';
import type { FixtureModule, FixtureState } from '../registry';
import { WorkflowABProposal } from './WorkflowABProposals';
import './workflow-ab.css';
import './workflow-fixture.css';

interface WorkflowABScenario {
  id: string;
  title: string;
  dataset: 'ready' | 'stress' | 'empty';
  launchMode?: 'pipeline' | 'orchestrator';
  constrained?: boolean;
  stress?: boolean;
  viewport?: 'desktop' | 'mobile' | 'both';
}

const WORKFLOW_AB_SCENARIOS: WorkflowABScenario[] = [
  {
    id: 'pipeline-ready',
    title: '全自动按步流水线 · 就绪态',
    dataset: 'ready',
    launchMode: 'pipeline',
  },
  {
    id: 'pipeline-stress',
    title: '全自动按步流水线 · 高熵压力（24 场景 + 额度耗尽 + 不可用备选）',
    dataset: 'stress',
    launchMode: 'pipeline',
    stress: true,
  },
  {
    id: 'orchestrator-ready',
    title: '总控沟通会话 · 5 角色分工就绪态',
    dataset: 'ready',
    launchMode: 'orchestrator',
  },
  {
    id: 'orchestrator-stress',
    title: '总控沟通会话 · 高熵压力（编排者耗尽阻塞）',
    dataset: 'stress',
    launchMode: 'orchestrator',
    stress: true,
  },
  {
    id: 'constrained-stress',
    title: '受限容器 (744px) · 高熵流水线压力',
    dataset: 'stress',
    launchMode: 'pipeline',
    stress: true,
    constrained: true,
    viewport: 'desktop',
  },
  {
    id: 'empty',
    title: '无模板空态引导',
    dataset: 'empty',
  },
];

function WorkflowProposalShell({
  variant,
  scenario,
}: {
  variant: 'a' | 'b';
  scenario: WorkflowABScenario;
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
            <WorkflowABProposal
              variant={variant}
              dataset={scenario.dataset}
              initialLaunchMode={scenario.launchMode}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

function buildStates(variant: 'a' | 'b'): FixtureState[] {
  return WORKFLOW_AB_SCENARIOS.map((scenario) => ({
    id: scenario.id,
    title: scenario.title,
    stress: Boolean(scenario.stress),
    viewport: scenario.viewport ?? 'both',
    frameStyle: scenario.constrained ? { maxWidth: 744, marginInline: 'auto' } : undefined,
    render: () => <WorkflowProposalShell key={`${variant}-${scenario.id}`} variant={variant} scenario={scenario} />,
  }));
}

export const fixtures: FixtureModule[] = [
  {
    fixtureId: 'workflow-proposal-a',
    kind: 'ab-proposal',
    title: '方案 A · 三段式精简全宽编排流（场景分页 + 2 列宽步骤卡 + 起飞台）',
    description:
      '全宽顺序工作流画布：收紧顶部 5 层冗余外框，场景卡片防溢出且按 8 条分页，步骤/5 角色用 2 列宽幅扁平卡展示，彻底清零竖排挤压与多主钮污染。',
    auditRootSelector: '.v3-modal-card',
    states: buildStates('a'),
  },
  {
    fixtureId: 'workflow-proposal-b',
    kind: 'ab-proposal',
    title: '方案 B · 左右分屏「起飞台 × 编排流」双栏工作台（左 Sticky 起飞台 + 右步骤流）',
    description:
      '桌面端左侧 384px Sticky 限高起飞台让任务目标与唯一主按钮首屏即达；右侧以纵向宽步骤流呈现场景、三联模型选择器与备选降级链，改完即点左侧起飞。',
    auditRootSelector: '.v3-modal-card',
    states: buildStates('b'),
  },
];
