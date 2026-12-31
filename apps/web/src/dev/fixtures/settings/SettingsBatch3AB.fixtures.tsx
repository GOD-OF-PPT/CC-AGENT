import type { FixtureModule } from '../registry';
import { Batch3PlanAModal, Batch3PlanBModal } from './SettingsBatch3ABProposals';
import './settings-fixture.css';

interface Batch3ABScenario {
  id: string;
  title: string;
  openPwaGuide?: boolean;
  constrained?: boolean;
  stress?: boolean;
  viewport?: 'desktop' | 'mobile' | 'both';
}

const scenarios: Batch3ABScenario[] = [
  {
    id: 'appearance-ready',
    title: '外观与偏好 · 主题与快捷键就绪态',
  },
  {
    id: 'appearance-pwa-open',
    title: '外观与偏好 · PWA 安装指南展开态',
    openPwaGuide: true,
  },
  {
    id: 'constrained-appearance',
    title: '受限容器 (744px) · 主题与 PWA 指南',
    openPwaGuide: true,
    constrained: true,
    stress: true,
    viewport: 'desktop',
  },
];

export const fixtures: FixtureModule[] = [
  {
    fixtureId: 'settings-batch3-proposal-a',
    title: 'Batch 3 方案 A · 单页微预览画廊 + 顶栏明暗快切 + 扁平快捷键',
    description: '3 列迷你双境画布主题卡 + 合并顶栏明暗切换 + 单容器快捷键表 + 扁平化底部 PWA 抽屉。',
    kind: 'ab-proposal',
    auditRootSelector: '.v3-modal-card',
    states: scenarios.map((s) => ({
      id: s.id,
      title: s.title,
      stress: Boolean(s.stress),
      viewport: s.viewport ?? 'both',
      frameStyle: s.constrained ? { maxWidth: 744, marginInline: 'auto' } : undefined,
      render: () => (
        <div className={`settings-fixture-stage${s.constrained ? ' is-constrained' : ''}`}>
          <Batch3PlanAModal openPwaGuide={s.openPwaGuide} />
        </div>
      ),
    })),
  },
  {
    fixtureId: 'settings-batch3-proposal-b',
    title: 'Batch 3 方案 B · 对称双子页签工作台 + 宽幅双境拼镜主题行',
    description: '与 Batch 1/2 对称的双子页签工具条 + 宽幅横向拼镜主题陈列 + PWA 一键直达子页。',
    kind: 'ab-proposal',
    auditRootSelector: '.v3-modal-card',
    states: scenarios.map((s) => ({
      id: s.id,
      title: s.title,
      stress: Boolean(s.stress),
      viewport: s.viewport ?? 'both',
      frameStyle: s.constrained ? { maxWidth: 744, marginInline: 'auto' } : undefined,
      render: () => (
        <div className={`settings-fixture-stage${s.constrained ? ' is-constrained' : ''}`}>
          <Batch3PlanBModal openPwaGuide={s.openPwaGuide} />
        </div>
      ),
    })),
  },
];
