import type { FixtureModule } from '../registry';
import { SettingsModalProposal } from './SettingsABProposals';
import {
  SettingsModalFixtureHarness,
  settingsScenarios,
} from './SettingsModalFixtureHarness';

const batch1Scenarios = settingsScenarios.filter((s) => !s.id.startsWith('sibling-'));

export const fixtures: FixtureModule[] = [
  {
    fixtureId: 'settings-modal-proposal-a',
    title: '设置中心 Batch 1 · 方案 A（左侧极简导航 + 单列呼吸目录流）',
    description: '保留经典左侧 184px 书签导航，统一页头与子页签，单列紧凑目录行 + 上下分层额度流 + 可折叠目录索引。',
    kind: 'ab-proposal',
    auditRootSelector: '.v3-modal-card',
    states: batch1Scenarios.map((scenario) => ({
      id: scenario.id,
      title: scenario.title,
      stress: Boolean(scenario.stress),
      viewport: scenario.viewport ?? 'both',
      frameStyle: scenario.constrained ? { maxWidth: 744, marginInline: 'auto' } : undefined,
      render: () => (
        <SettingsModalFixtureHarness
          key={`a-${scenario.id}`}
          scenario={scenario}
          renderModal={(p) => <SettingsModalProposal variant="A" props={p} />}
        />
      ),
    })),
  },
  {
    fixtureId: 'settings-modal-proposal-b',
    title: '设置中心 Batch 1 · 方案 B（顶栏分段 + 主从双栏控制台）',
    description: '顶栏水平 4 分组释放 +204px 宽幅，自定义渠道采用左轨右详情 Master-Detail，实时额度采用 56/44 宽屏对照双栏。',
    kind: 'ab-proposal',
    auditRootSelector: '.v3-modal-card',
    states: batch1Scenarios.map((scenario) => ({
      id: scenario.id,
      title: scenario.title,
      stress: Boolean(scenario.stress),
      viewport: scenario.viewport ?? 'both',
      frameStyle: scenario.constrained ? { maxWidth: 744, marginInline: 'auto' } : undefined,
      render: () => (
        <SettingsModalFixtureHarness
          key={`b-${scenario.id}`}
          scenario={scenario}
          renderModal={(p) => <SettingsModalProposal variant="B" props={p} />}
        />
      ),
    })),
  },
];
