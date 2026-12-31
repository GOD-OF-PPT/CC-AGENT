import type { FixtureModule } from '../registry';
import { Batch4PlanAModal, Batch4PlanBModal } from './SettingsBatch4ABProposals';
import {
  fixtureAuditLogs,
  fixtureCredentials,
  stressAuditLogs,
  stressCredentials,
} from './settingsFixtureData';
import './settings-fixture.css';

interface Batch4ABScenario {
  id: string;
  title: string;
  credentials: typeof fixtureCredentials;
  auditLogs: typeof fixtureAuditLogs;
  initialSubTab?: 'creds' | 'audit';
  stress?: boolean;
  constrained?: boolean;
  viewport?: 'desktop' | 'mobile' | 'both';
}

const scenarios: Batch4ABScenario[] = [
  {
    id: 'security-ready',
    title: '安全与审计 · 凭证与会话就绪态',
    credentials: fixtureCredentials,
    auditLogs: fixtureAuditLogs,
    initialSubTab: 'creds',
  },
  {
    id: 'stress-security',
    title: '高熵压力 · 12 条长名凭证 + 40 条审计日志',
    credentials: stressCredentials,
    auditLogs: stressAuditLogs,
    initialSubTab: 'audit',
    stress: true,
  },
  {
    id: 'stress-creds',
    title: '高熵压力 · 12 条长名 Passkey 凭证列表',
    credentials: stressCredentials,
    auditLogs: stressAuditLogs,
    initialSubTab: 'creds',
    stress: true,
  },
  {
    id: 'constrained-security',
    title: '受限容器 (744px) · 40 条审计日志与 IPv6 防溢出',
    credentials: stressCredentials,
    auditLogs: stressAuditLogs,
    initialSubTab: 'audit',
    stress: true,
    constrained: true,
    viewport: 'desktop',
  },
];

export const fixtures: FixtureModule[] = [
  {
    fixtureId: 'settings-batch4-proposal-a',
    title: 'Batch 4 方案 A · 对称双子页签安全控制台（凭证与会话 / 只读审计日志）',
    description: '4/4 主 Tab 全弹窗统一子页签语法，凭证与 40 条日志各享全宽呼吸空间。',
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
          <Batch4PlanAModal
            credentials={s.credentials}
            auditLogs={s.auditLogs}
            initialSubTab={s.initialSubTab}
          />
        </div>
      ),
    })),
  },
  {
    fixtureId: 'settings-batch4-proposal-b',
    title: 'Batch 4 方案 B · 全宽单页分层安全流（零子页签切换）',
    description: '单页全宽排布：顶栏登出直达 + 可折叠凭证目录 + 全宽审计检索流。',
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
          <Batch4PlanBModal credentials={s.credentials} auditLogs={s.auditLogs} />
        </div>
      ),
    })),
  },
];
