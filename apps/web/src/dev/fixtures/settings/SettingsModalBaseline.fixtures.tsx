import type { FixtureInteraction, FixtureModule } from '../registry';
import { SettingsModalFixtureHarness, settingsScenarios } from './SettingsModalFixtureHarness';

export const settingsInteractions: FixtureInteraction[] = [
  {
    id: 'subtab-keyboard',
    title: '方向键切换模型与配额子页签',
    stateId: 'channels-ready',
    action: 'keydown',
    selector: '#cc-models-tab-channels',
    key: 'ArrowRight',
  },
  {
    id: 'channel-open-form',
    title: '打开渠道编辑表单',
    stateId: 'channels-ready',
    action: 'click',
    selector: '[data-channel-opener="edit:ch_openrouter"]',
  },
  {
    id: 'quota-codex-info',
    title: '展开 Codex 订阅账户与重置卡详情',
    stateId: 'quotas-ready',
    action: 'click',
    selector: '.v4-quota-info-btn',
  },
  {
    id: 'mobile-subtab-touch',
    title: '320px 触屏切换实时额度子页签',
    stateId: 'channels-ready',
    action: 'click',
    selector: '#cc-models-tab-quotas',
    viewport: '320',
  },
];

export const fixture: FixtureModule = {
  fixtureId: 'settings-modal-baseline',
  title: '设置中心 · Before 基线（全 4 主 Tab + 3 子页签 + 高熵压力）',
  description: '直驱未改动生产 SettingsModal，采集全视口 6 主题基线与 DOM 审计指标。',
  auditRootSelector: '.v3-modal-card',
  states: settingsScenarios.map((scenario) => ({
    id: scenario.id,
    title: scenario.title,
    stress: Boolean(scenario.stress),
    viewport: scenario.viewport ?? 'both',
    frameStyle: scenario.constrained ? { maxWidth: 744, marginInline: 'auto' } : undefined,
    render: () => <SettingsModalFixtureHarness key={scenario.id} scenario={scenario} />,
  })),
  interactions: settingsInteractions,
};
