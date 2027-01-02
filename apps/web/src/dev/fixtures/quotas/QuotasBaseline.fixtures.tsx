import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { flushSync } from 'react-dom';
import { CloseIcon } from '../../../components/ui/icons';
import { AutomationsUsagePage } from '../../../features/automations/AutomationsUsagePage';
import { CodexQuotaInfoButton } from '../../../features/quotas/CodexQuotaInfoPopover';
import { SubscriptionQuotaDashboard } from '../../../features/quotas/SubscriptionQuotaDashboard';
import '../../../features/quotas/quotas-dashboard.css';
import { resolveQuotaDisplay } from '../../../lib/quotaDisplay';
import {
  fixtureAllLearnings,
  fixtureCatalogs,
  fixtureChannels,
  fixtureHosts as autoFixtureHosts,
  fixtureProjects,
  fixtureSelfOptStatus,
  fixtureTasks,
  fixtureUsageSummary,
  readyAutomations,
  readyRuns,
  stressEpisodes,
  stressFoundationStatus,
} from '../automations/automationsFixtureData';
import type { FixtureInteraction, FixtureModule } from '../registry';
import {
  QUOTA_FIXTURE_NOW_MS,
  codexQuotaCustomMismatchItem,
  codexQuotaFullItem,
  emptyDashboardData,
  quotaFixtureHosts,
  readyDashboardData,
  readyLiveTpsByTaskId,
  stressDashboardData,
  stressQuotaHosts,
} from './quotasFixtureData';
import './quotas-fixture.css';

type SecondaryTabKey = 'automations' | 'workflows' | 'subscriptions' | 'usage';

interface QuotasBaselineScenario {
  id: string;
  title: string;
  tab: SecondaryTabKey;
  mode: 'ready' | 'stress' | 'empty' | 'loading' | 'error';
  openCustomEditor?: boolean;
  constrained?: boolean;
  stress?: boolean;
  viewport?: 'desktop' | 'mobile' | 'both';
}

const QUOTA_BASELINE_SCENARIOS: QuotasBaselineScenario[] = [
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

let activeQuotaMode: QuotasBaselineScenario['mode'] = 'ready';
let fetchMockInstalled = false;
let origFetch: typeof window.fetch | null = null;

function jsonResp(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function installQuotasFetchMock(mode: QuotasBaselineScenario['mode']) {
  activeQuotaMode = mode;
  if (typeof window === 'undefined' || fetchMockInstalled) return;
  origFetch = window.fetch.bind(window);
  fetchMockInstalled = true;

  window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl, window.location.origin);
    const p = url.pathname;
    if (!p.startsWith('/api/')) {
      return origFetch!(input, init);
    }

    const currentMode = activeQuotaMode;
    if (p.startsWith('/api/usage/subscriptions/plan')) {
      return Promise.resolve(jsonResp({ ok: true, config: {} }));
    }
    if (p.startsWith('/api/usage/subscriptions')) {
      if (currentMode === 'loading') {
        return new Promise<Response>(() => {});
      }
      if (currentMode === 'error') {
        return Promise.resolve(
          jsonResp({ error: '后端订阅配额聚合服务暂不可用（HTTP 503），请稍后重试。' }, 503),
        );
      }
      if (currentMode === 'empty') {
        return Promise.resolve(jsonResp(emptyDashboardData));
      }
      const base = currentMode === 'stress' ? stressDashboardData : readyDashboardData;
      const hostFilter = url.searchParams.get('hostId');
      if (hostFilter) {
        const filteredItems = base.items.filter((it) => it.hostId === hostFilter);
        return Promise.resolve(
          jsonResp({
            ...base,
            summary: { ...base.summary, activeSubscriptions: filteredItems.length },
            items: filteredItems,
          }),
        );
      }
      return Promise.resolve(jsonResp(base));
    }
    if (p === '/api/quotas/refresh') {
      return Promise.resolve(jsonResp({ ok: true, polledHosts: 2 }));
    }
    // Sibling Automations tab endpoints
    if (p === '/api/automations') {
      return Promise.resolve(jsonResp({ items: readyAutomations, recentRuns: readyRuns }));
    }
    if (p === '/api/usage/summary') {
      return Promise.resolve(jsonResp(fixtureUsageSummary));
    }
    if (p === '/api/learnings') {
      return Promise.resolve(
        jsonResp({
          items: fixtureAllLearnings,
          foundation: stressFoundationStatus,
          resident: {
            provisioned: true,
            project: fixtureSelfOptStatus.project,
            task: fixtureSelfOptStatus.task,
            automation: fixtureSelfOptStatus.automation,
            rotationChain: stressFoundationStatus.rotationChain,
            nextAuditDimension: fixtureSelfOptStatus.nextAuditDimension,
          },
        }),
      );
    }
    if (p === '/api/learnings/episodes') {
      return Promise.resolve(
        jsonResp({ items: stressEpisodes, counts: { pending: 8, distilled: 10, skipped: 6, total: 24 } }),
      );
    }
    if (p === '/api/learnings/self-optimization') {
      return Promise.resolve(jsonResp(fixtureSelfOptStatus));
    }
    if (p === '/api/models') {
      return Promise.resolve(jsonResp({ items: fixtureCatalogs }));
    }
    if (p === '/api/model-channels') {
      return Promise.resolve(jsonResp({ items: fixtureChannels }));
    }
    return Promise.resolve(jsonResp({ ok: true, items: [] }));
  };
}

function QuotasBaselineStage({ scenario }: { scenario: QuotasBaselineScenario }) {
  installQuotasFetchMock(scenario.mode);
  const [activeTab, setActiveTab] = useState<SecondaryTabKey>(scenario.tab);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const secondaryTabsRef = useRef<HTMLDivElement | null>(null);

  const handleSecondaryTabKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const buttons = secondaryTabsRef.current
      ? Array.from(secondaryTabsRef.current.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      : [];
    if (buttons.length === 0) return;
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (idx < 0) return;
    e.preventDefault();
    const nextIdx =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? buttons.length - 1
          : (idx + (e.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
    buttons[nextIdx]?.focus();
    buttons[nextIdx]?.click();
  };

  useEffect(() => {
    if (!scenario.openCustomEditor) return;
    let cancelled = false;
    let attempts = 0;
    const tryOpen = () => {
      if (cancelled) return;
      const root = stageRef.current;
      if (!root) return;
      if (root.querySelector('.cc-sub-custom-editor')) return;
      const editBudgetBtn = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('调预算'),
      );
      if (editBudgetBtn) {
        flushSync(() => editBudgetBtn.click());
        return;
      }
      if (++attempts < 30) window.setTimeout(tryOpen, 25);
    };
    const timer = window.setTimeout(tryOpen, 25);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [scenario.openCustomEditor]);

  const hosts = scenario.mode === 'stress' ? stressQuotaHosts : quotaFixtureHosts;

  return (
    <div
      ref={stageRef}
      className={`quotas-fixture-stage${scenario.constrained ? ' is-constrained' : ''}`}
      data-quotas-baseline={scenario.id}
    >
      <div className="v3-modal-backdrop" role="dialog" aria-modal="true" aria-label="二级视图">
        <div className="v3-modal-card xl cc-sec-modal-card">
          <div className="v3-modal-head cc-sec-modal-head">
            <div className="cc-sec-tabs-scroll">
              <div
                ref={secondaryTabsRef}
                className="v3-segmented cc-secondary-tabs cc-sec-tabs"
                role="tablist"
                aria-label="工作台视图"
                onKeyDown={handleSecondaryTabKeyDown}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'automations'}
                  tabIndex={activeTab === 'automations' ? 0 : -1}
                  className={activeTab === 'automations' ? 'active' : ''}
                  onClick={() => setActiveTab('automations')}
                >
                  定时自动化
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'workflows'}
                  tabIndex={activeTab === 'workflows' ? 0 : -1}
                  className={activeTab === 'workflows' ? 'active' : ''}
                  onClick={() => setActiveTab('workflows')}
                >
                  工作流
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'subscriptions'}
                  tabIndex={activeTab === 'subscriptions' ? 0 : -1}
                  className={activeTab === 'subscriptions' ? 'active' : ''}
                  onClick={() => setActiveTab('subscriptions')}
                >
                  订阅额度
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'usage'}
                  tabIndex={activeTab === 'usage' ? 0 : -1}
                  className={activeTab === 'usage' ? 'active' : ''}
                  onClick={() => setActiveTab('usage')}
                >
                  用量统计
                </button>
              </div>
            </div>
            <button
              type="button"
              className="v3-modal-close-btn cc-sec-close-btn"
              title="关闭 (Esc)"
              aria-label="关闭"
              onClick={() => {}}
            >
              <CloseIcon size={15} />
            </button>
          </div>
          <div className="v3-secondary-modal-body">
            {activeTab === 'subscriptions' ? (
              <SubscriptionQuotaDashboard
                embedded
                hosts={hosts}
                sessionTpsByTaskId={scenario.mode === 'ready' ? readyLiveTpsByTaskId : {}}
                selectedHostId={hosts[0]?.id ?? null}
                onOpenUsageAnalytics={() => setActiveTab('usage')}
                onOpenQuotaSettings={() => {}}
              />
            ) : activeTab === 'automations' ? (
              <AutomationsUsagePage
                projects={fixtureProjects}
                hosts={autoFixtureHosts}
                tasks={fixtureTasks}
                modelChannels={fixtureChannels}
                modelCatalogs={fixtureCatalogs}
                initialTab="schedules"
                embeddedInSecondaryModal
                onOpenTask={() => {}}
              />
            ) : (
              <div style={{ padding: 16, fontSize: 12, color: 'var(--text-2)' }}>
                {activeTab === 'usage' ? '用量统计视图（Batch 2 范围）' : '工作流视图（Batch 3 范围）'}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function CodexPopoverBaselineStage({ variant }: { variant: 'full' | 'stress-custom' }) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const item = variant === 'full' ? codexQuotaFullItem : codexQuotaCustomMismatchItem;
  const disp = resolveQuotaDisplay(item, QUOTA_FIXTURE_NOW_MS);

  useEffect(() => {
    let cancelled = false;
    let attempts = 0;
    const tryOpen = () => {
      if (cancelled) return;
      if (document.body.querySelector('.v4-quota-info-popover')) return;
      const btn = stageRef.current?.querySelector<HTMLButtonElement>('.v4-quota-info-btn');
      if (btn) {
        flushSync(() => btn.click());
        return;
      }
      if (++attempts < 20) window.setTimeout(tryOpen, 20);
    };
    const timer = window.setTimeout(tryOpen, 20);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [variant]);

  return (
    <div ref={stageRef} className="quotas-popover-stage">
      <div className="quotas-popover-anchor-row">
        <span>OpenAI Codex · {variant === 'full' ? 'DESKTOP-Q6CO5U9' : 'gpu-worker-asia-northeast-01-prod'}</span>
        <CodexQuotaInfoButton
          disp={disp}
          hostName={variant === 'full' ? 'DESKTOP-Q6CO5U9' : 'gpu-worker-asia-northeast-01-prod'}
          hostVersion={variant === 'full' ? '0.4.25' : '0.3.8'}
          hostCapabilities={variant === 'full' ? ['quota.codex_meta'] : []}
          onRefresh={async () => ({ ok: true, polledHosts: 1 })}
        />
      </div>
    </div>
  );
}

const baselineInteractions: FixtureInteraction[] = [
  {
    id: 'tap-timeline-bar',
    title: '点击 5h 消耗柱状图分桶',
    stateId: 'subscriptions-ready',
    action: 'click',
    selector: '.cc-sub-bar-col:first-child',
  },
  {
    id: 'open-plan-picker',
    title: '打开订阅档位选择器',
    stateId: 'subscriptions-ready',
    action: 'click',
    selector: '.cc-sub-plan-select',
  },
  {
    id: 'mobile-switch-tab',
    title: '320px 移动端切换二级弹窗兄弟页签',
    stateId: 'subscriptions-ready',
    action: 'click',
    selector: '.cc-secondary-tabs button:first-child',
    viewport: '320',
  },
];

export const fixtures: FixtureModule[] = [
  {
    fixtureId: 'quotas-baseline',
    title: '设置 › 额度 · Before 基线（二级弹窗外壳 + 订阅额度 7 态/24 高熵 + 兄弟 Tab 联动）',
    description:
      '直驱未改动生产 SubscriptionQuotaDashboard 与二级视图弹窗壳体，覆盖 7 态、24 订阅高熵 Fuzz 压力、744px 受限容器及已达标兄弟 Tab 定时自动化。',
    auditRootSelector: '.v3-modal-card',
    states: QUOTA_BASELINE_SCENARIOS.map((scenario) => ({
      id: scenario.id,
      title: scenario.title,
      stress: Boolean(scenario.stress),
      viewport: scenario.viewport ?? 'both',
      frameStyle: scenario.constrained ? { maxWidth: 744, marginInline: 'auto' } : undefined,
      render: () => <QuotasBaselineStage key={scenario.id} scenario={scenario} />,
    })),
    interactions: baselineInteractions,
  },
  {
    fixtureId: 'codex-popover-baseline',
    title: '设置 › 额度 · Codex 订阅账户与重置卡弹层 Before 基线',
    description: '直驱未改动生产 CodexQuotaInfoButton 弹层（含全量重置卡/积分/自定义网关冲突高熵压力）。',
    auditRootSelector: '.v4-quota-info-popover',
    states: [
      {
        id: 'codex-popover-full',
        title: 'Codex 订阅详情 · 全量账户与重置卡',
        render: () => <CodexPopoverBaselineStage key="full" variant="full" />,
      },
      {
        id: 'codex-popover-stress-custom',
        title: 'Codex 订阅详情 · 自定义通道与冲突拦截高熵',
        stress: true,
        render: () => <CodexPopoverBaselineStage key="stress-custom" variant="stress-custom" />,
      },
    ],
  },
];
