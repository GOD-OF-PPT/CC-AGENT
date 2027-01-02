import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { flushSync } from 'react-dom';
import { CloseIcon } from '../../../components/ui/icons';
import '../../../features/quotas/quotas-dashboard.css';
import { UsageAnalyticsPage } from '../../../features/usage/UsageAnalyticsPage';
import { WorkflowPage } from '../../../features/workflows/WorkflowPage';
import { fixtureCatalogs } from '../automations/automationsFixtureData';
import type { FixtureInteraction, FixtureModule } from '../registry';
import {
  fixturePricingCatalog,
  readyUsageAnalytics,
  usageFixtureChannels,
  usageFixtureHosts,
  usageFixtureProjects,
} from '../usage/usageFixtureData';
import {
  readyTeamTemplates,
  readyWorkflowRuns,
  readyWorkflows,
  stressTeamTemplates,
  stressWorkflowQuotas,
  stressWorkflowRuns,
  stressWorkflows,
  workflowFixtureChannels,
  workflowFixtureHosts,
  workflowFixtureProjects,
  workflowFixtureQuotas,
  workflowSubscriptionCards,
} from './workflowFixtureData';
import './workflow-fixture.css';

type SecondaryTabKey = 'automations' | 'workflows' | 'subscriptions' | 'usage';

interface WorkflowBaselineScenario {
  id: string;
  title: string;
  tab: SecondaryTabKey;
  mode: 'ready' | 'stress' | 'empty' | 'loading' | 'error';
  internalView?: 'launch' | 'runs' | 'library';
  launchMode?: 'pipeline' | 'orchestrator';
  constrained?: boolean;
  stress?: boolean;
  viewport?: 'desktop' | 'mobile' | 'both';
}

const WORKFLOW_BASELINE_SCENARIOS: WorkflowBaselineScenario[] = [
  {
    id: 'launch-pipeline-ready',
    title: '启动流水线 · 全自动按步模式就绪态',
    tab: 'workflows',
    mode: 'ready',
    internalView: 'launch',
    launchMode: 'pipeline',
  },
  {
    id: 'launch-pipeline-stress',
    title: '启动流水线 · 高熵压力（24 场景 + 超长模型与额度告警）',
    tab: 'workflows',
    mode: 'stress',
    internalView: 'launch',
    launchMode: 'pipeline',
    stress: true,
  },
  {
    id: 'launch-orchestrator-ready',
    title: '启动流水线 · 总控沟通会话（5 角色分工）',
    tab: 'workflows',
    mode: 'ready',
    internalView: 'launch',
    launchMode: 'orchestrator',
  },
  {
    id: 'launch-orchestrator-stress',
    title: '总控沟通会话 · 高熵压力（额度耗尽 + 超长模型名）',
    tab: 'workflows',
    mode: 'stress',
    internalView: 'launch',
    launchMode: 'orchestrator',
    stress: true,
  },
  {
    id: 'launch-loading',
    title: '工作流 · 初始加载态',
    tab: 'workflows',
    mode: 'loading',
  },
  {
    id: 'launch-error',
    title: '工作流 · 加载失败可恢复重试态',
    tab: 'workflows',
    mode: 'error',
  },
  {
    id: 'launch-empty',
    title: '工作流 · 空模板引导态',
    tab: 'workflows',
    mode: 'empty',
  },
  {
    id: 'launch-constrained-stress',
    title: '受限容器 (744px) · 启动流水线高熵压力',
    tab: 'workflows',
    mode: 'stress',
    internalView: 'launch',
    launchMode: 'pipeline',
    stress: true,
    constrained: true,
    viewport: 'desktop',
  },
  {
    id: 'sibling-runs',
    title: '同容器内部兄弟分区 · 执行记录（Batch 3.2 基线）',
    tab: 'workflows',
    mode: 'ready',
    internalView: 'runs',
  },
  {
    id: 'sibling-library',
    title: '同容器内部兄弟分区 · 团队与流水线库（Batch 3.3 基线）',
    tab: 'workflows',
    mode: 'ready',
    internalView: 'library',
  },
  {
    id: 'sibling-usage',
    title: '同二级弹窗兄弟 Tab · 用量统计（Batch 2 已达标回归锁）',
    tab: 'usage',
    mode: 'ready',
  },
];

let activeWorkflowMode: WorkflowBaselineScenario['mode'] = 'ready';
let workflowFetchInstalled = false;
let prevFetch: typeof window.fetch | null = null;

function jsonResp(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function installWorkflowFetchMock(mode: WorkflowBaselineScenario['mode']) {
  activeWorkflowMode = mode;
  if (typeof window === 'undefined' || workflowFetchInstalled) return;
  prevFetch = window.fetch.bind(window);
  workflowFetchInstalled = true;

  window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl, window.location.origin);
    const p = url.pathname;
    if (!p.startsWith('/api/')) {
      return prevFetch!(input, init);
    }

    const cur = activeWorkflowMode;
    if (p === '/api/workflows') {
      if (cur === 'loading') return new Promise<Response>(() => {});
      if (cur === 'error') {
        return Promise.resolve(jsonResp({ error: '工作流服务暂不可用（HTTP 503），请重试。' }, 503));
      }
      if (cur === 'empty') return Promise.resolve(jsonResp({ items: [] }));
      return Promise.resolve(jsonResp({ items: cur === 'stress' ? stressWorkflows : readyWorkflows }));
    }
    if (p === '/api/workflows/runs') {
      if (cur === 'loading') return new Promise<Response>(() => {});
      if (cur === 'error') {
        return Promise.resolve(jsonResp({ error: '工作流记录服务暂不可用（HTTP 503）' }, 503));
      }
      if (cur === 'empty') return Promise.resolve(jsonResp({ items: [] }));
      return Promise.resolve(jsonResp({ items: cur === 'stress' ? stressWorkflowRuns : readyWorkflowRuns }));
    }
    if (p === '/api/team-templates') {
      if (cur === 'loading') return new Promise<Response>(() => {});
      if (cur === 'error') {
        return Promise.resolve(jsonResp({ error: '团队预设服务暂不可用（HTTP 503）' }, 503));
      }
      if (cur === 'empty') return Promise.resolve(jsonResp({ items: [] }));
      return Promise.resolve(
        jsonResp({ items: cur === 'stress' ? stressTeamTemplates : readyTeamTemplates }),
      );
    }
    if (p.startsWith('/api/usage/subscriptions')) {
      return Promise.resolve(jsonResp(workflowSubscriptionCards));
    }
    if (p.startsWith('/api/usage/analytics')) {
      return Promise.resolve(jsonResp(readyUsageAnalytics));
    }
    if (p.startsWith('/api/usage/pricing')) {
      return Promise.resolve(jsonResp(fixturePricingCatalog));
    }
    return prevFetch!(input, init);
  };
}

function WorkflowBaselineStage({ scenario }: { scenario: WorkflowBaselineScenario }) {
  installWorkflowFetchMock(scenario.mode);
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
    if (scenario.tab !== 'workflows') return;
    if (!scenario.internalView && !scenario.launchMode) return;
    if (scenario.internalView === 'launch' && scenario.launchMode === 'pipeline') return;

    let cancelled = false;
    let attempts = 0;
    let viewDone = !scenario.internalView || scenario.internalView === 'launch';
    let modeDone = !scenario.launchMode || scenario.launchMode === 'pipeline';

    const applyInteractions = () => {
      if (cancelled) return;
      const root = stageRef.current;
      if (!root) return;

      const hasLoaded = Boolean(root.querySelector('.cc-wf-mode-switch, .cc-wf-run-card, .cc-wf-team-grid'));
      if (!hasLoaded) {
        if (++attempts < 40) window.setTimeout(applyInteractions, 25);
        return;
      }

      if (!viewDone && scenario.internalView && scenario.internalView !== 'launch') {
        const matcher = scenario.internalView === 'runs' ? '执行记录' : '团队与流水线库';
        const navTab = Array.from(
          root.querySelectorAll<HTMLButtonElement>('[aria-label="工作流分区导航"] [role="tab"]'),
        ).find((b) => b.textContent?.includes(matcher));
        if (navTab) {
          if (navTab.getAttribute('aria-selected') !== 'true') {
            flushSync(() => navTab.click());
          }
          viewDone = true;
        }
      }

      if (!modeDone && scenario.launchMode === 'orchestrator') {
        const orchBtn = Array.from(
          root.querySelectorAll<HTMLButtonElement>('[aria-label="选择多 Agent 协作模式"] [role="tab"]'),
        ).find((b) => b.textContent?.includes('总控沟通会话'));
        if (orchBtn) {
          if (orchBtn.getAttribute('aria-selected') !== 'true') {
            flushSync(() => orchBtn.click());
          }
          modeDone = true;
        }
      }

      if ((!viewDone || !modeDone) && ++attempts < 40) {
        window.setTimeout(applyInteractions, 25);
      }
    };

    const timer = window.setTimeout(applyInteractions, 25);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [scenario.tab, scenario.internalView, scenario.launchMode]);

  return (
    <div
      ref={stageRef}
      className={`workflow-fixture-stage${scenario.constrained ? ' is-constrained' : ''}`}
      data-workflow-baseline={scenario.id}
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
            {activeTab === 'workflows' ? (
              <WorkflowPage
                projects={workflowFixtureProjects}
                hosts={workflowFixtureHosts}
                quotas={scenario.mode === 'stress' ? stressWorkflowQuotas : workflowFixtureQuotas}
                modelCatalogs={fixtureCatalogs}
                modelChannels={workflowFixtureChannels}
                onRefreshModels={async () => {}}
                onOpenAddProject={() => {}}
                onWorkflowStarted={() => {}}
                onOpenTask={() => {}}
              />
            ) : activeTab === 'usage' ? (
              <UsageAnalyticsPage
                projects={usageFixtureProjects}
                hosts={usageFixtureHosts}
                modelChannels={usageFixtureChannels}
                onOpenSubscriptionBoard={() => setActiveTab('subscriptions')}
                onOpenTask={() => {}}
              />
            ) : (
              <div className="workflow-fixture-placeholder">
                {activeTab === 'automations' ? '定时自动化视图（已达标）' : '订阅额度视图（已达标）'}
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
    id: 'switch-to-orchestrator',
    title: '切换协作模式至总控沟通会话',
    stateId: 'launch-pipeline-ready',
    action: 'click',
    selector: '[aria-label="选择多 Agent 协作模式"] [role="tab"]:nth-child(2)',
  },
  {
    id: 'expand-step-advanced',
    title: '展开步骤卡高级配置',
    stateId: 'launch-pipeline-ready',
    action: 'click',
    selector: '[data-testid="workflow-step-0"] button[aria-expanded]',
  },
  {
    id: 'mobile-switch-runs',
    title: '320px 移动端切换工作流分区至执行记录',
    stateId: 'launch-pipeline-ready',
    action: 'click',
    selector: '[aria-label="工作流分区导航"] [role="tab"]:nth-child(2)',
    viewport: '320',
  },
];

export const fixture: FixtureModule = {
  fixtureId: 'workflow-baseline',
  title: '设置 › 额度（Batch 3.1 · 工作流启动与公共骨架）Before 基线',
  description:
    '直驱未改动生产 WorkflowPage（与 App.tsx 二级视图弹窗完全一致），覆盖 Slice 0 公共顶栏/活跃条/宿主机栏、启动流水线（全自动+总控双模式）、24 场景高熵压力、7 态、744px 受限容器，以及内部兄弟分区（执行记录/库）与已达标兄弟 Tab 用量统计。',
  auditRootSelector: '.v3-modal-card',
  states: WORKFLOW_BASELINE_SCENARIOS.map((scenario) => ({
    id: scenario.id,
    title: scenario.title,
    stress: Boolean(scenario.stress),
    viewport: scenario.viewport ?? 'both',
    frameStyle: scenario.constrained ? { maxWidth: 744, marginInline: 'auto' } : undefined,
    render: () => <WorkflowBaselineStage key={scenario.id} scenario={scenario} />,
  })),
  interactions: baselineInteractions,
};
