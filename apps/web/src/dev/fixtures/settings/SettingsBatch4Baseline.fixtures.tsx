import type { FixtureInteraction, FixtureModule } from '../registry';
import {
  SettingsModalFixtureHarness,
  type SettingsScenario,
} from './SettingsModalFixtureHarness';

export const batch4SecurityScenarios: SettingsScenario[] = [
  {
    id: 'security-ready',
    title: '安全与审计 · 就绪态（Passkey / TOTP / 审计日志 / 登出）',
    initialTab: 'security',
  },
  {
    id: 'security-loading',
    title: '安全与审计 · 初始加载态',
    initialTab: 'security',
    securityMode: 'loading',
  },
  {
    id: 'security-error',
    title: '安全与审计 · 加载失败可重试态',
    initialTab: 'security',
    securityMode: 'error',
  },
  {
    id: 'security-empty',
    title: '安全与审计 · 空态（0 凭证 & 0 日志）',
    initialTab: 'security',
    securityMode: 'empty',
  },
  {
    id: 'stress-security',
    title: '高熵压力 · 40 条审计日志（含 IPv6/长目标 ID/类别快筛）',
    initialTab: 'security',
    initialSecuritySubTab: 'audit',
    stressSecurity: true,
    stress: true,
  },
  {
    id: 'stress-creds',
    title: '高熵压力 · 12 条长名凭证（Passkey / TOTP / 低余量恢复码）',
    initialTab: 'security',
    initialSecuritySubTab: 'creds',
    stressSecurity: true,
    stress: true,
  },
  {
    id: 'constrained-security',
    title: '受限容器 (744px) · 高熵 40 条审计日志与 IPv6 防溢出',
    initialTab: 'security',
    initialSecuritySubTab: 'audit',
    stressSecurity: true,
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
    id: 'sibling-appearance',
    title: '同级回归 · Tab 3 外观与偏好（Batch 3 已达标）',
    initialTab: 'appearance',
  },
];

export const batch4SecurityInteractions: FixtureInteraction[] = [
  {
    id: 'security-switch-to-audit',
    title: '切换至只读审计日志子页签',
    stateId: 'security-ready',
    action: 'click',
    selector: '#cc-security-tab-audit',
  },
  {
    id: 'security-expand-audit-detail',
    title: '展开单条审计日志 JSON 详情',
    stateId: 'stress-security',
    action: 'click',
    selector: '.cc-audit-action-btn',
  },
];

export const fixture: FixtureModule = {
  fixtureId: 'settings-batch4-security',
  title: '设置中心 Batch 4 · 安全与审计（全态 + 40 条审计高熵压力 + 兄弟回归）',
  description: '直驱生产 SettingsModal(tab="security") + SettingsPage(section="security")，用于 S1 Before 基线与 S5 验收。',
  auditRootSelector: '.v3-modal-card',
  states: batch4SecurityScenarios.map((scenario) => ({
    id: scenario.id,
    title: scenario.title,
    stress: Boolean(scenario.stress),
    viewport: scenario.viewport ?? 'both',
    frameStyle: scenario.constrained ? { maxWidth: 744, marginInline: 'auto' } : undefined,
    render: () => <SettingsModalFixtureHarness key={scenario.id} scenario={scenario} />,
  })),
  interactions: batch4SecurityInteractions,
};
