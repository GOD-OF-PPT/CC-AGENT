import type { FixtureInteraction, FixtureModule } from '../registry';
import {
  SettingsModalFixtureHarness,
  type SettingsScenario,
} from './SettingsModalFixtureHarness';

export const batch3AppearanceScenarios: SettingsScenario[] = [
  {
    id: 'appearance-ready',
    title: '外观与偏好 · 主题网格、明暗切换与快捷键',
    initialTab: 'appearance',
  },
  {
    id: 'appearance-pwa-open',
    title: '外观与偏好 · PWA 主屏幕安装指南展开态',
    initialTab: 'appearance',
    openPwaGuide: true,
  },
  {
    id: 'constrained-appearance',
    title: '受限容器 (744px) · 6 主题网格与 PWA 安装指南防溢出',
    initialTab: 'appearance',
    openPwaGuide: true,
    stress: true,
    constrained: true,
    viewport: 'desktop',
  },
  {
    id: 'sibling-models',
    title: '同级回归 · Tab 1 模型与配额（Batch 1 已达标）',
    initialTab: 'models',
    initialSubTab: 'channels',
  },
  {
    id: 'sibling-hosts',
    title: '同级回归 · Tab 2 宿主机与连接（Batch 2 已达标）',
    initialTab: 'hosts',
  },
  {
    id: 'sibling-security',
    title: '同级回归 · Tab 4 安全与审计',
    initialTab: 'security',
  },
];

export const batch3AppearanceInteractions: FixtureInteraction[] = [
  {
    id: 'appearance-switch-preset',
    title: '点击切换视觉主题预设卡片',
    stateId: 'appearance-ready',
    action: 'click',
    selector: '.v6-theme-card[role="radio"]:first-child',
  },
  {
    id: 'appearance-open-pwa',
    title: '展开 PWA 主屏幕安装指南',
    stateId: 'appearance-ready',
    action: 'click',
    selector: 'button.cc-settings-disclosure-head[aria-controls="cc-settings-pwa-panel"]',
  },
];

export const fixture: FixtureModule = {
  fixtureId: 'settings-batch3-appearance',
  title: '设置中心 Batch 3 · 外观与偏好（主题网格 + 快捷键 + PWA 指南 + 兄弟回归）',
  description: '直驱生产 SettingsModal(tab="appearance") + AddToHomeScreenGuide，用于 S1 Before 基线与 S5 验收。',
  auditRootSelector: '.v3-modal-card',
  states: batch3AppearanceScenarios.map((scenario) => ({
    id: scenario.id,
    title: scenario.title,
    stress: Boolean(scenario.stress),
    viewport: scenario.viewport ?? 'both',
    frameStyle: scenario.constrained ? { maxWidth: 744, marginInline: 'auto' } : undefined,
    render: () => <SettingsModalFixtureHarness key={scenario.id} scenario={scenario} />,
  })),
  interactions: batch3AppearanceInteractions,
};
