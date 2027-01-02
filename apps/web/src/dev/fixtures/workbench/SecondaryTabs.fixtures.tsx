import { useLayoutEffect, useState } from 'react';
import { SecondaryTabs, type SecondaryTab } from '../../../components/ui/SecondaryTabs';
import { AutomationsUsagePage } from '../../../features/automations/AutomationsUsagePage';
import { SubscriptionQuotaDashboard } from '../../../features/quotas/SubscriptionQuotaDashboard';
import { UsageAnalyticsPage } from '../../../features/usage/UsageAnalyticsPage';
import { WorkflowPage } from '../../../features/workflows/WorkflowPage';
import type { SubscriptionQuotaDashboardResponse, UsageAnalyticsResponse } from '../../../lib/api';
import type { FixtureModule } from '../registry';
import {
  fixtureHosts, fixtureProjects, fixtureTasks, fixtureUsageSummary, stressAutomations, stressRuns,
} from '../automations/automationsFixtureData';
import { installWorkflowFetchMock } from '../workflows/Workflow.fixtures';
import { workflowCatalogs, workflowHosts, workflowProjects } from '../workflows/workflowFixtureData';

type View = SecondaryTab;
const views: View[] = ['automations', 'workflows', 'subscriptions', 'usage'];
const generatedAt = '2027-01-01T00:00:00Z';
const dashboard: SubscriptionQuotaDashboardResponse = {
  generatedAt,
  summary: {
    activeSubscriptions: 0, constrainedCount: 0, fastBurnCount: 0,
    tightest5h: null, tightestWeekly: null, earliestProjectedExhaustion: null,
    window5hTotalEquivalentUsd: 0, window5hTotalTokens: 0, weeklyTotalEquivalentUsd: 0, weeklyTotalTokens: 0,
    overallAvgDecodeTps: null, overallPeakDecodeTps: null, overallAvgTtftMs: null,
    estimatedMonthlySubscriptionFeeUsd: 0, projectedMonthlyEquivalentUsd: 0, valueRoiMultiplier: null,
    totalPlanWeeklyCapacityUsd: 0, totalPlanWeeklyRemainingUsd: 0,
  },
  items: [], hourly5hTimeline: [], daily7dTimeline: [], planCatalog: [],
};
const analytics: UsageAnalyticsResponse = {
  disclaimer: '当前时段暂无用量记录',
  range: { from: '2026-12-01T00:00:00Z', to: generatedAt, granularity: 'day' },
  totals: {
    tasks: 0, sessions: 0, turns: 0, exactTurns: 0, estimatedTurns: 0, avgTokensPerTurn: 0,
    rateLimits: 0, imageCalls: 0, uncachedInputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0,
    inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0, cacheHitRate: 0,
    actualCostUsd: 0, subscriptionEquivalentUsd: 0, equivalentCostUsd: 0,
  },
  series: [], byHarness: [], byChannel: [], byModel: [], byProject: [], byHost: [],
  byOrchestration: [], byRole: [], topTasks: [],
};

function SecondaryTabsScene({ initial }: { initial: View }) {
  const [active, setActive] = useState(initial);
  const [open, setOpen] = useState(true);
  const [notice, setNotice] = useState('');
  useLayoutEffect(() => {
    const restore = installWorkflowFetchMock('stress');
    const workflowFetch = window.fetch;
    const responses = new Map<string, unknown>([
      ['/api/automations', { items: stressAutomations, recentRuns: stressRuns }],
      ['/api/usage/summary', fixtureUsageSummary],
      ['/api/usage/analytics', analytics],
      ['/api/usage/subscriptions', dashboard],
      ['/api/usage/pricing', { publicPresets: [], overrides: [] }],
      ['/api/learnings', { items: [] }],
      ['/api/learnings/episodes', { items: [], counts: { pending: 0, distilled: 0, skipped: 0, total: 0 } }],
    ]);
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href);
      if (responses.has(url.pathname)) return Response.json(responses.get(url.pathname));
      return workflowFetch(input, init);
    };
    return restore;
  }, []);

  const openTask = (id: string) => setNotice('预览会话 · ' + id);
  if (!open) return <button type="button" onClick={() => setOpen(true)}>重新打开</button>;
  return (
    <div className="v3-modal-backdrop" role="dialog" aria-modal="true" aria-label="二级视图">
      <div className="v3-modal-card xl">
        <div className="v3-modal-head">
          <div style={{ display: 'flex', gap: 10, flex: '1 1 0%', minWidth: 0, overflowX: 'auto' }}>
            <SecondaryTabs active={active} onSelect={setActive} />
          </div>
          <button type="button" className="v3-modal-close-btn" aria-label="关闭" onClick={() => setOpen(false)}>×</button>
        </div>
        <div className="v3-secondary-modal-body">
          {notice && <div role="status">{notice}</div>}
          {active === 'workflows' && <WorkflowPage projects={workflowProjects} hosts={workflowHosts}
            modelCatalogs={workflowCatalogs} onOpenTask={openTask} onRefreshModels={() => setNotice('已加载模型目录')} />}
          {active === 'automations' && <AutomationsUsagePage projects={fixtureProjects} hosts={fixtureHosts}
            tasks={fixtureTasks} embeddedInSecondaryModal onOpenTask={openTask} />}
          {active === 'subscriptions' && <SubscriptionQuotaDashboard hosts={fixtureHosts}
            onOpenUsageAnalytics={() => setActive('usage')} onOpenQuotaSettings={() => setNotice('预览额度设置')} />}
          {active === 'usage' && <UsageAnalyticsPage projects={fixtureProjects} hosts={fixtureHosts}
            onOpenTask={openTask} onOpenSubscriptionBoard={() => setActive('subscriptions')} />}
        </div>
      </div>
    </div>
  );
}

export const fixture: FixtureModule = {
  fixtureId: 'workbench-secondary-tabs',
  title: '工作台视图 · 四个实际视图',
  states: views.map((view) => ({
    id: 'secondary-' + view + '-stress',
    title: { automations: '定时自动化', workflows: '工作流', subscriptions: '订阅额度', usage: '用量统计' }[view],
    stress: view === 'automations' || view === 'workflows',
    render: () => <SecondaryTabsScene key={view} initial={view} />,
  })),
};
