import { CloseIcon } from '../../../components/ui/icons';
import '../../../features/quotas/quotas-dashboard.css';
import type { FixtureModule, FixtureState } from '../registry';
import { WorkflowLibraryABProposal } from './WorkflowLibraryABProposals';
import './workflow-fixture.css';
import './workflow-library-ab.css';

interface WorkflowLibraryABScenario {
  id: string;
  title: string;
  dataset: 'ready' | 'stress' | 'empty';
  subtab: 'teams' | 'workflows';
  builderOpen?: boolean;
  constrained?: boolean;
  stress?: boolean;
  viewport?: 'desktop' | 'mobile' | 'both';
}

const WORKFLOW_LIBRARY_AB_SCENARIOS: WorkflowLibraryABScenario[] = [
  {
    id: 'teams-ready',
    title: '5 角色团队预设 · 就绪态',
    dataset: 'ready',
    subtab: 'teams',
  },
  {
    id: 'teams-stress',
    title: '5 角色团队预设 · 高熵压力（24 团队 + 额度耗尽 + 超长模型）',
    dataset: 'stress',
    subtab: 'teams',
    stress: true,
  },
  {
    id: 'workflows-stress',
    title: '流水线模板库 · 高熵压力（24 模板 + 超长描述）',
    dataset: 'stress',
    subtab: 'workflows',
    stress: true,
  },
  {
    id: 'workflows-editor',
    title: '流水线模板库 · 自定义步骤构建器展开态',
    dataset: 'ready',
    subtab: 'workflows',
    builderOpen: true,
  },
  {
    id: 'constrained-stress',
    title: '受限容器 (744px) · 5 角色团队预设高熵压力',
    dataset: 'stress',
    subtab: 'teams',
    stress: true,
    constrained: true,
    viewport: 'desktop',
  },
  {
    id: 'empty',
    title: '空团队引导空态',
    dataset: 'empty',
    subtab: 'teams',
  },
];

function WorkflowLibraryProposalShell({
  variant,
  scenario,
}: {
  variant: 'a' | 'b';
  scenario: WorkflowLibraryABScenario;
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
            <WorkflowLibraryABProposal
              variant={variant}
              dataset={scenario.dataset}
              initialSubtab={scenario.subtab}
              initialBuilderOpen={scenario.builderOpen}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

function buildStates(variant: 'a' | 'b'): FixtureState[] {
  return WORKFLOW_LIBRARY_AB_SCENARIOS.map((scenario) => ({
    id: scenario.id,
    title: scenario.title,
    stress: Boolean(scenario.stress),
    viewport: scenario.viewport ?? 'both',
    frameStyle: scenario.constrained ? { maxWidth: 744, marginInline: 'auto' } : undefined,
    render: () => (
      <WorkflowLibraryProposalShell key={`${variant}-${scenario.id}`} variant={variant} scenario={scenario} />
    ),
  }));
}

export const fixtures: FixtureModule[] = [
  {
    fixtureId: 'workflow-library-proposal-a',
    title: 'Batch 3.3 方案 A · 单栏「顶置折叠选择器 + 全宽双列角色网格 / 平铺模板目录」',
    description:
      '全宽单栏布局：24 团队前 6 枚顶置其余折入无框 <details>（H9），5 角色双列同屏对比；模板库按 12 条分页平铺，自定义构建器仅保留 1 枚唯一 Primary CTA。',
    kind: 'ab-proposal',
    auditRootSelector: '.v3-modal-card',
    states: buildStates('a'),
  },
  {
    fixtureId: 'workflow-library-proposal-b',
    title: 'Batch 3.3 方案 B · 双栏「左资产目录轨 × 右宽配置与构建器画布」',
    description:
      '延续 Batch 2 / 3.1 / 3.2 的左轨右画布专业工作室家族：左 316px Sticky 限高目录轨（H16/H17）管理 24 团队与 24 流水线模板，右侧画布一键在 5 角色流 / 模板步骤预览 / 自定义构建器间无缝切换，< 900px 自动单栏置顶主画布。',
    kind: 'ab-proposal',
    auditRootSelector: '.v3-modal-card',
    states: buildStates('b'),
  },
];
