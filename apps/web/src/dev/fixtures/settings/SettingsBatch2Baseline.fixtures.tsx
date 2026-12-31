import type { FixtureInteraction, FixtureModule } from '../registry';
import {
  SettingsModalFixtureHarness,
  type SettingsScenario,
} from './SettingsModalFixtureHarness';

export const batch2HostsScenarios: SettingsScenario[] = [
  {
    id: 'hosts-ready',
    title: '宿主机与连接 · 就绪（3 台主机 + WS 在线 + 偏好）',
    initialTab: 'hosts',
  },
  {
    id: 'hosts-empty',
    title: '宿主机与连接 · 空态（0 台主机，自动展开配对引导）',
    initialTab: 'hosts',
    emptyHosts: true,
  },
  {
    id: 'hosts-pairing',
    title: '宿主机与连接 · 配对码激活态（倒计时 + 命令复制）',
    initialTab: 'hosts',
    openPairingWithCode: true,
  },
  {
    id: 'hosts-offline',
    title: '宿主机与连接 · 离线与断连恢复态',
    initialTab: 'hosts',
    offline: true,
  },
  {
    id: 'hosts-prefs',
    title: '宿主机与连接 · 权限与免打扰子页签',
    initialTab: 'hosts',
    openHostsPrefs: true,
  },
  {
    id: 'hosts-worktree-open',
    title: '宿主机与连接 · Worktree Setup 哈希待审批展开态',
    initialTab: 'hosts',
    openWorktreePanel: true,
  },
  {
    id: 'stress-hosts',
    title: '高熵压力 · 24 台宿主机（超长主机名/旧版待升级/已停/吊销/5 CLI）',
    initialTab: 'hosts',
    stressHostsCount24: true,
    stress: true,
  },
  {
    id: 'constrained-hosts',
    title: '受限容器 (744px) · 24 台高熵宿主机防溢出',
    initialTab: 'hosts',
    stressHostsCount24: true,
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
    id: 'sibling-appearance',
    title: '同级回归 · Tab 3 外观与偏好',
    initialTab: 'appearance',
  },
  {
    id: 'sibling-security',
    title: '同级回归 · Tab 4 安全与审计',
    initialTab: 'security',
  },
];

export const batch2HostsInteractions: FixtureInteraction[] = [
  {
    id: 'hosts-toggle-pairing',
    title: '点击配对新主机展开配对面板',
    stateId: 'hosts-ready',
    action: 'click',
    selector: '.cc-host-pair-trigger, button',
  },
  {
    id: 'hosts-expand-worktree',
    title: '展开 Worktree 高级配置与哈希审批',
    stateId: 'hosts-ready',
    action: 'click',
    selector: '.cc-settings-disclosure-head',
  },
];

export const fixture: FixtureModule = {
  fixtureId: 'settings-batch2-hosts',
  title: '设置中心 Batch 2 · 宿主机与连接（全态 + 24 主机高熵压力 + 兄弟回归）',
  description: '直驱生产 SettingsModal + SettingsPage(section="hosts")，用于 S1 Before 基线与 S5 验收。',
  auditRootSelector: '.v3-modal-card',
  states: batch2HostsScenarios.map((scenario) => ({
    id: scenario.id,
    title: scenario.title,
    stress: Boolean(scenario.stress),
    viewport: scenario.viewport ?? 'both',
    frameStyle: scenario.constrained ? { maxWidth: 744, marginInline: 'auto' } : undefined,
    render: () => <SettingsModalFixtureHarness key={scenario.id} scenario={scenario} />,
  })),
  interactions: batch2HostsInteractions,
};
