import type { FixtureModule } from '../registry';
import { Batch2PlanAModal, Batch2PlanBModal } from './SettingsBatch2ABProposals';
import { baseHosts, offlineHosts, stressHosts24 } from './settingsFixtureData';
import './settings-fixture.css';

interface Batch2ABScenario {
  id: string;
  title: string;
  stress?: boolean;
  constrained?: boolean;
  viewport?: 'desktop' | 'mobile' | 'both';
  hosts: typeof baseHosts;
  offline?: boolean;
  openPairingWithCode?: boolean;
  openWorktreePanel?: boolean;
}

const abScenarios: Batch2ABScenario[] = [
  {
    id: 'hosts-ready',
    title: '宿主机与连接 · 就绪态（3 台主机 + 偏好 + Worktree）',
    hosts: baseHosts,
  },
  {
    id: 'hosts-empty',
    title: '宿主机与连接 · 空态（0 台主机，自动引导配对）',
    hosts: [],
  },
  {
    id: 'hosts-pairing',
    title: '宿主机与连接 · 配对码激活态',
    hosts: baseHosts,
    openPairingWithCode: true,
  },
  {
    id: 'hosts-offline',
    title: '宿主机与连接 · 离线与断连态',
    hosts: offlineHosts,
    offline: true,
  },
  {
    id: 'hosts-worktree-open',
    title: '宿主机与连接 · Worktree 哈希审批态',
    hosts: baseHosts,
    openWorktreePanel: true,
  },
  {
    id: 'stress-hosts',
    title: '高熵压力 · 24 台宿主机（超长主机名/待升级/已停/吊销）',
    hosts: stressHosts24,
    stress: true,
  },
  {
    id: 'constrained-hosts',
    title: '受限容器 (744px) · 24 台高熵宿主机',
    hosts: stressHosts24,
    stress: true,
    constrained: true,
    viewport: 'desktop',
  },
];

export const fixtures: FixtureModule[] = [
  {
    fixtureId: 'settings-batch2-proposal-a',
    title: 'Batch 2 方案 A · 单列呼吸目录流 + 顶部 WS 条 + 压平表单',
    description: '延续 Batch 1 单列全宽目录流语汇，彻底消除 50/50 挤压与 5 层嵌套边框。',
    kind: 'ab-proposal',
    auditRootSelector: '.v3-modal-card',
    states: abScenarios.map((s) => ({
      id: s.id,
      title: s.title,
      stress: Boolean(s.stress),
      viewport: s.viewport ?? 'both',
      frameStyle: s.constrained ? { maxWidth: 744, marginInline: 'auto' } : undefined,
      render: () => (
        <div className={`settings-fixture-stage${s.constrained ? ' is-constrained' : ''}`}>
          <Batch2PlanAModal
            hosts={s.hosts}
            offline={s.offline}
            openPairingWithCode={s.openPairingWithCode}
            openWorktreePanel={s.openWorktreePanel}
          />
        </div>
      ),
    })),
  },
  {
    fixtureId: 'settings-batch2-proposal-b',
    title: 'Batch 2 方案 B · 三子页签分治控制台 + 桌面主从双栏主机检视',
    description: '与 Tab 1 对称的三子页签工具条 + 桌面限高左轨/即时右检视器，配置与 Worktree 审批一键直达。',
    kind: 'ab-proposal',
    auditRootSelector: '.v3-modal-card',
    states: abScenarios.map((s) => ({
      id: s.id,
      title: s.title,
      stress: Boolean(s.stress),
      viewport: s.viewport ?? 'both',
      frameStyle: s.constrained ? { maxWidth: 744, marginInline: 'auto' } : undefined,
      render: () => (
        <div className={`settings-fixture-stage${s.constrained ? ' is-constrained' : ''}`}>
          <Batch2PlanBModal
            hosts={s.hosts}
            offline={s.offline}
            openPairingWithCode={s.openPairingWithCode}
            openWorktreePanel={s.openWorktreePanel}
          />
        </div>
      ),
    })),
  },
];
