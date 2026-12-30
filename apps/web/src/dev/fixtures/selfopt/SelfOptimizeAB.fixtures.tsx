import type { FixtureInteraction, FixtureModule } from '../registry';
import { workspaceInteractions } from './SelfOptimizeBaseline.fixtures';
import { scenarios, SelfOptimizeFixture, type SelfOptimizeScenario } from './SelfOptimizeFixture';

const productionScenarios: SelfOptimizeScenario[] = [
  ...scenarios,
  { id: 'filters-open', title: '展开 · 筛选、并发与批量操作', view: 'explore', startWith: 'filters' },
  { id: 'tree-open', title: '展开 · 功能树与问题池联动', view: 'explore', startWith: 'tree' },
  { id: 'dense-panel', title: '受限容器 · 长状态与清池等待', view: 'explore', paused: true, denseRun: true, startWith: 'tree' },
];

const interactions: FixtureInteraction[] = [
  ...workspaceInteractions
    .filter(({ id }) => id !== 'tree-domain')
    .map((entry) => ({ ...entry, id: 'b-' + entry.id, stateId: 'b-' + entry.stateId })),
  { id: 'b-filters', title: '触屏展开筛选', stateId: 'b-explore', action: 'click', selector: '.cc-so-filter-toggle', viewport: '320' },
  { id: 'b-filter-escape', title: 'Esc 收起筛选并还焦', stateId: 'b-filters-open', action: 'keydown', selector: '.cc-so-filter-toggle', key: 'Escape' },
  { id: 'b-detail', title: '320px 问题详情', stateId: 'b-explore', action: 'click', selector: '.cc-so-finding-more', viewport: '320' },
  { id: 'b-context', title: '桌面问题详情', stateId: 'b-explore', action: 'contextMenu', selector: '.cc-so-triage-title' },
  { id: 'b-tree-domain', title: '查看功能域节点', stateId: 'b-tree-open', action: 'click', selector: '[data-testid="feature-domain-ui"] .cc-so-domain-toggle' },
];

export const fixture: FixtureModule = {
  fixtureId: 'self-optimize-b-refined',
  title: 'CC-AGENT 自优化 · B 正式工作区',
  description: '以选稿时相同的本地业务数据驱动生产组件与操作。',
  states: productionScenarios.map((scenario) => ({
    id: 'b-' + scenario.id,
    title: scenario.title,
    stress: Boolean(scenario.highEntropy || scenario.settledHighEntropy || scenario.denseRun),
    frameStyle: scenario.id === 'dense-panel' ? { maxWidth: 744, marginInline: 'auto' } : undefined,
    render: () => <SelfOptimizeFixture key={scenario.id} scenario={scenario} />,
  })),
  interactions,
};
