import { CloseIcon } from '../../../components/ui/icons';
import '../../../features/quotas/quotas-dashboard.css';
import type { FixtureModule, FixtureState } from '../registry';
import { UsageABProposal, type UsageProposalBreakdownTab } from './UsageABProposals';
import {
  emptyUsageAnalytics,
  readyUsageAnalytics,
  stressUsageAnalytics,
} from './usageFixtureData';
import './usage-ab.css';
import './usage-fixture.css';

interface ABScenario {
  id: string;
  title: string;
  dataset: 'ready' | 'stress' | 'empty';
  initialTab?: UsageProposalBreakdownTab;
  pricingOpen?: boolean;
  customReversed?: boolean;
  constrained?: boolean;
  stress?: boolean;
  viewport?: 'desktop' | 'mobile' | 'both';
}

const AB_SCENARIOS: ABScenario[] = [
  {
    id: 'ready',
    title: '常规就绪态（14天趋势 + 引擎与渠道）',
    dataset: 'ready',
  },
  {
    id: 'stress-channels',
    title: '高熵压力（24 渠道 + 30天密集趋势 + 诊断清洗）',
    dataset: 'stress',
    stress: true,
  },
  {
    id: 'stress-models',
    title: '高熵压力 · 模型与强度（24 长模型名）',
    dataset: 'stress',
    initialTab: 'model_effort',
    stress: true,
  },
  {
    id: 'stress-top-tasks',
    title: '高熵压力 · Top 高消耗（24 接力会话）',
    dataset: 'stress',
    initialTab: 'top_tasks',
    stress: true,
  },
  {
    id: 'pricing-open',
    title: '单价配置展开态（唯一主按钮退让）',
    dataset: 'ready',
    pricingOpen: true,
  },
  {
    id: 'custom-date-alert',
    title: '项目与主机 + 自定义日期反序校验',
    dataset: 'ready',
    initialTab: 'project_host',
    customReversed: true,
  },
  {
    id: 'constrained-stress',
    title: '受限容器 (744px) · 高熵 24 渠道压力',
    dataset: 'stress',
    stress: true,
    constrained: true,
    viewport: 'desktop',
  },
  {
    id: 'empty',
    title: '空数据筛选态与一键重置',
    dataset: 'empty',
  },
];

function ProposalShell({ variant, scenario }: { variant: 'a' | 'b'; scenario: ABScenario }) {
  const data =
    scenario.dataset === 'stress'
      ? stressUsageAnalytics
      : scenario.dataset === 'empty'
        ? emptyUsageAnalytics
        : readyUsageAnalytics;

  return (
    <div className={`usage-fixture-stage${scenario.constrained ? ' is-constrained' : ''}`}>
      <div className="v3-modal-backdrop" role="dialog" aria-modal="true" aria-label="二级视图">
        <div className="v3-modal-card xl cc-sec-modal-card">
          <div className="v3-modal-head cc-sec-modal-head">
            <div className="cc-sec-tabs-scroll">
              <div className="v3-segmented cc-secondary-tabs cc-sec-tabs" role="tablist" aria-label="工作台视图">
                <button type="button" role="tab" aria-selected={false} tabIndex={-1}>
                  定时自动化
                </button>
                <button type="button" role="tab" aria-selected={false} tabIndex={-1}>
                  工作流
                </button>
                <button type="button" role="tab" aria-selected={false} tabIndex={-1}>
                  订阅额度
                </button>
                <button type="button" role="tab" aria-selected={true} tabIndex={0} className="active">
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
            <UsageABProposal
              variant={variant}
              data={data}
              initialTab={scenario.initialTab}
              initialPricingOpen={scenario.pricingOpen}
              initialCustomReversed={scenario.customReversed}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

function buildStates(variant: 'a' | 'b'): FixtureState[] {
  return AB_SCENARIOS.map((scenario) => ({
    id: scenario.id,
    title: scenario.title,
    stress: Boolean(scenario.stress),
    viewport: scenario.viewport ?? 'both',
    frameStyle: scenario.constrained ? { maxWidth: 744, marginInline: 'auto' } : undefined,
    render: () => <ProposalShell key={`${variant}-${scenario.id}`} variant={variant} scenario={scenario} />,
  }));
}

export const fixtures: FixtureModule[] = [
  {
    fixtureId: 'usage-proposal-a',
    kind: 'ab-proposal',
    title: '方案 A · 全宽单栏分层分析流（H1 折叠筛选 + 无框 KPI + 10 条分页）',
    description:
      '与 Batch 1 订阅额度方案 A 视觉同构：单栏宽幅数据流、H1 单一折叠筛选抽屉、去彩虹化无框四格 KPI、稀疏刻度 30 天趋势图与全宽 5 维分页明细表。',
    auditRootSelector: '.v3-modal-card',
    states: buildStates('a'),
  },
  {
    fixtureId: 'usage-proposal-b',
    kind: 'ab-proposal',
    title: '方案 B · 主从双栏分析工作台（左 248px 限高维度筛选轨 + 右画布）',
    description:
      '与同弹窗兄弟 Tab 定时自动化/自优化共享双栏语法：桌面端左侧 248px Sticky 限高导航轨集中承载 5 维目录与筛选器，右侧首屏直达 KPI + 紧凑趋势 + 当前维度明细。',
    auditRootSelector: '.v3-modal-card',
    states: buildStates('b'),
  },
];
