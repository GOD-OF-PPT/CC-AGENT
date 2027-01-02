import type { FixtureModule } from '../registry';
import {
  CodexQuotaPopoverProposal,
  QuotasPlanADashboard,
  QuotasPlanBDashboard,
  QuotasProposalShell,
  type SecondaryProposalTab,
} from './QuotasABProposals';
import {
  codexQuotaCustomMismatchItem,
  codexQuotaFullItem,
  emptyDashboardData,
  quotaFixtureHosts,
  readyDashboardData,
  readyLiveTpsByTaskId,
  stressDashboardData,
  stressQuotaHosts,
} from './quotasFixtureData';

interface ABScenario {
  id: string;
  title: string;
  tab: SecondaryProposalTab;
  mode: 'ready' | 'stress' | 'empty' | 'loading' | 'error';
  openCustomEditor?: boolean;
  constrained?: boolean;
  stress?: boolean;
  viewport?: 'desktop' | 'mobile' | 'both';
}

const AB_SCENARIOS: ABScenario[] = [
  {
    id: 'subscriptions-ready',
    title: '订阅额度 · 就绪态（多机分池 + 实时 TPS）',
    tab: 'subscriptions',
    mode: 'ready',
  },
  {
    id: 'subscriptions-stress',
    title: '订阅额度 · 高熵压力（24 订阅卡 + 超长模型/诊断）',
    tab: 'subscriptions',
    mode: 'stress',
    stress: true,
  },
  {
    id: 'subscriptions-custom-editor',
    title: '订阅额度 · 行内自定义预算编辑态',
    tab: 'subscriptions',
    mode: 'ready',
    openCustomEditor: true,
  },
  {
    id: 'subscriptions-empty',
    title: '订阅额度 · 空态引导',
    tab: 'subscriptions',
    mode: 'empty',
  },
  {
    id: 'subscriptions-loading',
    title: '订阅额度 · 初始加载态',
    tab: 'subscriptions',
    mode: 'loading',
  },
  {
    id: 'subscriptions-error',
    title: '订阅额度 · 可恢复错误与重试',
    tab: 'subscriptions',
    mode: 'error',
  },
  {
    id: 'subscriptions-constrained-stress',
    title: '受限容器 (744px) · 高熵 24 订阅压力',
    tab: 'subscriptions',
    mode: 'stress',
    stress: true,
    constrained: true,
    viewport: 'desktop',
  },
  {
    id: 'sibling-automations',
    title: '同容器兄弟 Tab · 定时自动化（已达标联动回归）',
    tab: 'automations',
    mode: 'ready',
  },
];

function resolveScenarioData(mode: ABScenario['mode']) {
  if (mode === 'stress') return stressDashboardData;
  if (mode === 'empty') return emptyDashboardData;
  if (mode === 'ready') return readyDashboardData;
  return null;
}

export const fixtures: FixtureModule[] = [
  {
    fixtureId: 'quotas-proposal-a',
    title: '设置 › 额度 · 方案 A（全宽呼吸清单 · 紧凑分池目录 + 原位展开）',
    description:
      'Slice 0 统一二级弹窗顶栏 + 单列无框四格 KPI 条 + 可折叠双曲线 + 紧凑分池目录行（10 条分页、原位双微进度条、按需展开多池明细）。',
    kind: 'ab-proposal',
    auditRootSelector: '.v3-modal-card',
    states: AB_SCENARIOS.map((s) => ({
      id: s.id,
      title: s.title,
      stress: Boolean(s.stress),
      viewport: s.viewport ?? 'both',
      frameStyle: s.constrained ? { maxWidth: 744, marginInline: 'auto' } : undefined,
      render: () => (
        <QuotasProposalShell
          key={`a-${s.id}`}
          initialTab={s.tab}
          constrained={s.constrained}
          renderSubscriptions={(onOpenUsage) => (
            <QuotasPlanADashboard
              hosts={s.mode === 'stress' ? stressQuotaHosts : quotaFixtureHosts}
              data={resolveScenarioData(s.mode)}
              mode={s.mode}
              liveTpsByTaskId={s.mode === 'ready' ? readyLiveTpsByTaskId : {}}
              openCustomEditor={s.openCustomEditor}
              onOpenUsage={onOpenUsage}
            />
          )}
        />
      ),
    })),
  },
  {
    fixtureId: 'quotas-proposal-b',
    title: '设置 › 额度 · 方案 B（主从双栏监控台 · 左限高目录轨 + 右聚焦检视器）',
    description:
      'Slice 0 统一二级弹窗顶栏 + 左侧 288px sticky 限高目录轨（H16/H17，<=54px 极简条目）+ 右侧聚焦分池与消耗趋势检视器，与同弹窗定时自动化共享主从语法。',
    kind: 'ab-proposal',
    auditRootSelector: '.v3-modal-card',
    states: AB_SCENARIOS.map((s) => ({
      id: s.id,
      title: s.title,
      stress: Boolean(s.stress),
      viewport: s.viewport ?? 'both',
      frameStyle: s.constrained ? { maxWidth: 744, marginInline: 'auto' } : undefined,
      render: () => (
        <QuotasProposalShell
          key={`b-${s.id}`}
          initialTab={s.tab}
          constrained={s.constrained}
          renderSubscriptions={(onOpenUsage) => (
            <QuotasPlanBDashboard
              hosts={s.mode === 'stress' ? stressQuotaHosts : quotaFixtureHosts}
              data={resolveScenarioData(s.mode)}
              mode={s.mode}
              liveTpsByTaskId={s.mode === 'ready' ? readyLiveTpsByTaskId : {}}
              openCustomEditor={s.openCustomEditor}
              onOpenUsage={onOpenUsage}
            />
          )}
        />
      ),
    })),
  },
  {
    fixtureId: 'codex-popover-proposal',
    title: '设置 › 额度 · Codex 订阅详情弹层优化方案（S-2.4.1 收口）',
    description: 'v0.5 令牌对齐、边框层深 <= 2、降饱和语义色、移动端全 44px 触控热区。',
    kind: 'ab-proposal',
    auditRootSelector: '.cc-qab-popover',
    states: [
      {
        id: 'codex-popover-full',
        title: 'Codex 订阅详情 · 全量账户与重置卡',
        render: () => (
          <div className="quotas-popover-stage">
            <CodexQuotaPopoverProposal item={codexQuotaFullItem} hostName="DESKTOP-Q6CO5U9" />
          </div>
        ),
      },
      {
        id: 'codex-popover-stress-custom',
        title: 'Codex 订阅详情 · 自定义通道与冲突拦截高熵',
        stress: true,
        render: () => (
          <div className="quotas-popover-stage">
            <CodexQuotaPopoverProposal
              item={codexQuotaCustomMismatchItem}
              hostName="gpu-worker-asia-northeast-01-prod"
            />
          </div>
        ),
      },
    ],
  },
];
