import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { flushSync } from 'react-dom';
import { CloseIcon } from '../../../components/ui/icons';
import { SubscriptionQuotaDashboard } from '../../../features/quotas/SubscriptionQuotaDashboard';
import '../../../features/quotas/quotas-dashboard.css';
import { UsageAnalyticsPage } from '../../../features/usage/UsageAnalyticsPage';
import {
  quotaFixtureHosts,
  readyDashboardData,
  readyLiveTpsByTaskId,
} from '../quotas/quotasFixtureData';
import type { FixtureInteraction, FixtureModule } from '../registry';
import {
  emptyUsageAnalytics,
  fixturePricingCatalog,
  readyUsageAnalytics,
  stressUsageAnalytics,
  usageFixtureChannels,
  usageFixtureHosts,
  usageFixtureProjects,
} from './usageFixtureData';
import './usage-fixture.css';

type SecondaryTabKey = 'automations' | 'workflows' | 'subscriptions' | 'usage';
type UsageTabMatcher = '引擎与渠道' | '模型与强度' | '项目与主机' | '编排与角色' | 'Top 高消耗';

interface UsageBaselineScenario {
  id: string;
  title: string;
  tab: SecondaryTabKey;
  mode: 'ready' | 'stress' | 'empty' | 'loading' | 'error';
  breakdownTab?: UsageTabMatcher;
  openPricing?: boolean;
  triggerReversedCustomDate?: boolean;
  stackModeLabel?: '按执行引擎' | '按编排来源';
  constrained?: boolean;
  stress?: boolean;
  viewport?: 'desktop' | 'mobile' | 'both';
}

const USAGE_BASELINE_SCENARIOS: UsageBaselineScenario[] = [
  {
    id: 'usage-ready',
    title: '用量统计 · 就绪态（14天趋势 + 引擎与渠道）',
    tab: 'usage',
    mode: 'ready',
  },
  {
    id: 'usage-stress-channels',
    title: '用量统计 · 高熵压力（24 渠道 + 30天高密柱图）',
    tab: 'usage',
    mode: 'stress',
    stress: true,
  },
  {
    id: 'usage-stress-models',
    title: '用量统计 · 高熵压力 · 模型与强度（24 长模型名）',
    tab: 'usage',
    mode: 'stress',
    breakdownTab: '模型与强度',
    stress: true,
  },
  {
    id: 'usage-project-custom-date',
    title: '用量统计 · 项目与主机 + 自定义日期反序告警',
    tab: 'usage',
    mode: 'ready',
    breakdownTab: '项目与主机',
    triggerReversedCustomDate: true,
  },
  {
    id: 'usage-orchestration-role',
    title: '用量统计 · 编排与角色 + 按编排来源堆叠',
    tab: 'usage',
    mode: 'stress',
    breakdownTab: '编排与角色',
    stackModeLabel: '按编排来源',
  },
  {
    id: 'usage-stress-top-tasks',
    title: '用量统计 · 高熵压力 · Top 高消耗（24 接力任务）',
    tab: 'usage',
    mode: 'stress',
    breakdownTab: 'Top 高消耗',
    stress: true,
  },
  {
    id: 'usage-pricing-open',
    title: '用量统计 · 模型单价覆盖与公开参考价展开态',
    tab: 'usage',
    mode: 'ready',
    openPricing: true,
  },
  {
    id: 'usage-empty',
    title: '用量统计 · 空数据筛选态',
    tab: 'usage',
    mode: 'empty',
  },
  {
    id: 'usage-loading',
    title: '用量统计 · 初始加载态',
    tab: 'usage',
    mode: 'loading',
  },
  {
    id: 'usage-error',
    title: '用量统计 · 可恢复错误与重试',
    tab: 'usage',
    mode: 'error',
  },
  {
    id: 'usage-constrained-stress',
    title: '受限容器 (744px) · 高熵 24 渠道与 30 天趋势',
    tab: 'usage',
    mode: 'stress',
    stress: true,
    constrained: true,
    viewport: 'desktop',
  },
  {
    id: 'sibling-subscriptions',
    title: '同容器兄弟 Tab · 订阅额度（Batch 1 已达标联动回归）',
    tab: 'subscriptions',
    mode: 'ready',
  },
];

let activeUsageMode: UsageBaselineScenario['mode'] = 'ready';
let usageFetchInstalled = false;
let prevFetch: typeof window.fetch | null = null;

function jsonResp(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function setNativeInputValue(el: HTMLInputElement, val: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(el, val);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

export function installUsageFetchMock(mode: UsageBaselineScenario['mode']) {
  activeUsageMode = mode;
  if (typeof window === 'undefined' || usageFetchInstalled) return;
  prevFetch = window.fetch.bind(window);
  usageFetchInstalled = true;

  window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl, window.location.origin);
    const p = url.pathname;
    if (!p.startsWith('/api/')) {
      return prevFetch!(input, init);
    }

    const cur = activeUsageMode;
    if (p.startsWith('/api/usage/analytics')) {
      if (cur === 'loading') {
        return new Promise<Response>(() => {});
      }
      if (cur === 'error') {
        return Promise.resolve(
          jsonResp({ error: 'Token 用量聚合服务暂不可用（HTTP 503），请稍后重试。' }, 503),
        );
      }
      if (cur === 'empty') {
        return Promise.resolve(jsonResp(emptyUsageAnalytics));
      }
      return Promise.resolve(jsonResp(cur === 'stress' ? stressUsageAnalytics : readyUsageAnalytics));
    }
    if (p.startsWith('/api/usage/pricing')) {
      if (init?.method === 'DELETE') {
        return Promise.resolve(jsonResp({ ok: true }));
      }
      if (init?.method === 'PUT') {
        return Promise.resolve(jsonResp({ ok: true, item: fixturePricingCatalog.overrides[0] }));
      }
      return Promise.resolve(jsonResp(fixturePricingCatalog));
    }
    if (p.startsWith('/api/usage/subscriptions/plan')) {
      return Promise.resolve(jsonResp({ ok: true, config: {} }));
    }
    if (p.startsWith('/api/usage/subscriptions')) {
      return Promise.resolve(jsonResp(readyDashboardData));
    }
    if (p === '/api/quotas/refresh') {
      return Promise.resolve(jsonResp({ ok: true, polledHosts: 2 }));
    }
    return prevFetch!(input, init);
  };
}

function UsageBaselineStage({ scenario }: { scenario: UsageBaselineScenario }) {
  installUsageFetchMock(scenario.mode);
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
    if (
      !scenario.breakdownTab &&
      !scenario.openPricing &&
      !scenario.triggerReversedCustomDate &&
      !scenario.stackModeLabel
    ) {
      return;
    }
    let cancelled = false;
    let attempts = 0;
    let pricingDone = !scenario.openPricing;
    let tabDone = !scenario.breakdownTab;
    let stackDone = !scenario.stackModeLabel;
    let dateDone = !scenario.triggerReversedCustomDate;

    const applyScenarioInteractions = () => {
      if (cancelled) return;
      const root = stageRef.current;
      if (!root) return;

      // Wait until analytics content is rendered
      const hasContent = Boolean(root.querySelector('.cc-usage-kpi-grid'));
      if (!hasContent) {
        if (++attempts < 40) window.setTimeout(applyScenarioInteractions, 25);
        return;
      }

      if (!pricingDone) {
        if (root.querySelector('.cc-usage-pricing-panel')) {
          pricingDone = true;
        } else {
          const btn = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
            (b) => b.textContent?.includes('单价配置') || b.textContent?.trim() === '单价',
          );
          if (btn) {
            flushSync(() => btn.click());
            pricingDone = true;
          }
        }
      }

      if (!tabDone && scenario.breakdownTab) {
        const targetTab = Array.from(
          root.querySelectorAll<HTMLButtonElement>('.cc-usage-shell [role="tab"]'),
        ).find((b) => b.textContent?.includes(scenario.breakdownTab!));
        if (targetTab) {
          if (targetTab.getAttribute('aria-selected') !== 'true') {
            flushSync(() => targetTab.click());
          }
          tabDone = true;
        }
      }

      if (!stackDone && scenario.stackModeLabel) {
        const modeBtn = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
          (b) => b.textContent?.trim() === scenario.stackModeLabel,
        );
        if (modeBtn) {
          if (modeBtn.getAttribute('aria-pressed') !== 'true') {
            flushSync(() => modeBtn.click());
          }
          stackDone = true;
        }
      }

      if (!dateDone) {
        const startInput = root.querySelector<HTMLInputElement>('input[aria-label="开始日期"]');
        const endInput = root.querySelector<HTMLInputElement>('input[aria-label="结束日期"]');
        if (!startInput || !endInput) {
          const customBtn = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
            (b) => b.textContent?.trim() === '自定义',
          );
          if (customBtn) {
            flushSync(() => customBtn.click());
          }
        } else {
          flushSync(() => {
            setNativeInputValue(startInput, '2026-12-28');
            setNativeInputValue(endInput, '2026-12-10');
          });
          dateDone = true;
        }
      }

      if ((!pricingDone || !tabDone || !stackDone || !dateDone) && ++attempts < 40) {
        window.setTimeout(applyScenarioInteractions, 25);
      }
    };

    const timer = window.setTimeout(applyScenarioInteractions, 25);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    scenario.breakdownTab,
    scenario.openPricing,
    scenario.triggerReversedCustomDate,
    scenario.stackModeLabel,
  ]);

  return (
    <div
      ref={stageRef}
      className={`usage-fixture-stage${scenario.constrained ? ' is-constrained' : ''}`}
      data-usage-baseline={scenario.id}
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
            {activeTab === 'usage' ? (
              <UsageAnalyticsPage
                projects={usageFixtureProjects}
                hosts={usageFixtureHosts}
                modelChannels={usageFixtureChannels}
                onOpenSubscriptionBoard={() => setActiveTab('subscriptions')}
                onOpenTask={() => {}}
              />
            ) : activeTab === 'subscriptions' ? (
              <SubscriptionQuotaDashboard
                embedded
                hosts={quotaFixtureHosts}
                sessionTpsByTaskId={readyLiveTpsByTaskId}
                selectedHostId={quotaFixtureHosts[0]?.id ?? null}
                onOpenUsageAnalytics={() => setActiveTab('usage')}
                onOpenQuotaSettings={() => {}}
              />
            ) : (
              <div className="usage-fixture-placeholder">
                {activeTab === 'automations' ? '定时自动化视图（已达标）' : '工作流视图（Batch 3 范围）'}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

const baselineInteractions: FixtureInteraction[] = [
  {
    id: 'tap-trend-bar',
    title: '点击趋势堆叠图分桶',
    stateId: 'usage-ready',
    action: 'click',
    selector: '.cc-usage-bar-col:first-child',
  },
  {
    id: 'switch-breakdown-tab',
    title: '切换明细页签至模型与强度',
    stateId: 'usage-ready',
    action: 'click',
    selector: '.cc-usage-shell [role="tab"]:nth-child(2)',
  },
  {
    id: 'mobile-switch-sibling',
    title: '320px 移动端切换二级弹窗至订阅额度',
    stateId: 'usage-ready',
    action: 'click',
    selector: '.cc-secondary-tabs button:nth-child(3)',
    viewport: '320',
  },
];

export const fixture: FixtureModule = {
  fixtureId: 'usage-baseline',
  title: '设置 › 额度（Batch 2 · 用量统计）Before 基线（5 维下钻 + 24 高熵 + 7 态 + 订阅额度兄弟联动）',
  description:
    '直驱未改动生产 UsageAnalyticsPage（与 App.tsx 二级视图弹窗完全一致），覆盖 5 大分析维度、单价覆盖、自定义日期校验、7 态、24 项高熵 Fuzz 压力、744px 受限容器及已达标兄弟 Tab 订阅额度。',
  auditRootSelector: '.v3-modal-card',
  states: USAGE_BASELINE_SCENARIOS.map((scenario) => ({
    id: scenario.id,
    title: scenario.title,
    stress: Boolean(scenario.stress),
    viewport: scenario.viewport ?? 'both',
    frameStyle: scenario.constrained ? { maxWidth: 744, marginInline: 'auto' } : undefined,
    render: () => <UsageBaselineStage key={scenario.id} scenario={scenario} />,
  })),
  interactions: baselineInteractions,
};
