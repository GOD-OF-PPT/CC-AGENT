import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { CloseIcon } from '../../../components/ui/icons';
import '../../../features/quotas/quotas-dashboard.css';
import { WorkflowPage } from '../../../features/workflows/WorkflowPage';
import { fixtureCatalogs } from '../automations/automationsFixtureData';
import type { FixtureInteraction, FixtureModule } from '../registry';
import {
  readyTeamTemplates,
  readyWorkflows,
  workflowFixtureChannels,
  workflowFixtureHosts,
  workflowFixtureProjects,
  workflowFixtureQuotas,
  workflowSubscriptionCards,
} from './workflowFixtureData';
import { runsNoErrorDataset, runsReadyDataset, runsStressDataset } from './workflowRunsFixtureData';
import './workflow-fixture.css';

interface WorkflowRunsBaselineScenario {
  id: string;
  title: string;
  mode: 'ready' | 'stress' | 'no-error' | 'empty' | 'loading' | 'error';
  internalView?: 'launch' | 'runs' | 'library';
  runFilterLabel?: string;
  constrained?: boolean;
  stress?: boolean;
  viewport?: 'desktop' | 'mobile' | 'both';
}

const WORKFLOW_RUNS_SCENARIOS: WorkflowRunsBaselineScenario[] = [
  {
    id: 'runs-ready',
    title: '执行记录 · 常规多态就绪（运行 / 待复核 / 暂停 / 完成 / 失败）',
    mode: 'ready',
    internalView: 'runs',
  },
  {
    id: 'runs-stress',
    title: '执行记录 · 高熵压力（26 条记录 + 原始诊断/枚举 + 多步循环轨迹）',
    mode: 'stress',
    internalView: 'runs',
    stress: true,
  },
  {
    id: 'runs-filter-active',
    title: '执行记录 · 筛选进行中/暂停（高熵多暂停态）',
    mode: 'stress',
    internalView: 'runs',
    runFilterLabel: '进行中/暂停',
    stress: true,
  },
  {
    id: 'runs-filter-empty',
    title: '执行记录 · 筛选结果为空（失败/终止无匹配）',
    mode: 'no-error',
    internalView: 'runs',
    runFilterLabel: '失败/终止',
  },
  {
    id: 'runs-empty',
    title: '执行记录 · 首次无执行记录引导空态',
    mode: 'empty',
    internalView: 'runs',
  },
  {
    id: 'runs-loading',
    title: '执行记录 · 初始加载态',
    mode: 'loading',
    internalView: 'runs',
  },
  {
    id: 'runs-error',
    title: '执行记录 · 加载失败可恢复重试态',
    mode: 'error',
    internalView: 'runs',
  },
  {
    id: 'runs-constrained-stress',
    title: '受限容器 (744px) · 执行记录高熵压力',
    mode: 'stress',
    internalView: 'runs',
    stress: true,
    constrained: true,
    viewport: 'desktop',
  },
  {
    id: 'sibling-launch',
    title: '同容器兄弟分区 · 启动流水线（Batch 3.1 已达标回归锁）',
    mode: 'ready',
    internalView: 'launch',
  },
  {
    id: 'sibling-library',
    title: '同容器兄弟分区 · 团队与流水线库（Batch 3.3 基线）',
    mode: 'ready',
    internalView: 'library',
  },
];

let activeRunsMode: WorkflowRunsBaselineScenario['mode'] = 'ready';
let runsFetchInstalled = false;
let origFetch: typeof window.fetch | null = null;

function jsonResp(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function installRunsFetchMock(mode: WorkflowRunsBaselineScenario['mode']) {
  activeRunsMode = mode;
  if (typeof window === 'undefined' || runsFetchInstalled) return;
  origFetch = window.fetch.bind(window);
  runsFetchInstalled = true;

  window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl, window.location.origin);
    const p = url.pathname;
    if (!p.startsWith('/api/')) {
      return origFetch!(input, init);
    }

    const cur = activeRunsMode;
    if (p === '/api/workflows') {
      if (cur === 'loading') return new Promise<Response>(() => {});
      if (cur === 'error') {
        return Promise.resolve(jsonResp({ error: '工作流服务暂不可用（HTTP 503），请重试。' }, 503));
      }
      return Promise.resolve(jsonResp({ items: readyWorkflows }));
    }
    if (p === '/api/workflows/runs') {
      if (cur === 'loading') return new Promise<Response>(() => {});
      if (cur === 'error') {
        return Promise.resolve(jsonResp({ error: '工作流执行记录服务暂不可用（HTTP 503）' }, 503));
      }
      if (cur === 'empty') return Promise.resolve(jsonResp({ items: [] }));
      if (cur === 'no-error') return Promise.resolve(jsonResp({ items: runsNoErrorDataset }));
      return Promise.resolve(jsonResp({ items: cur === 'stress' ? runsStressDataset : runsReadyDataset }));
    }
    if (p === '/api/team-templates') {
      if (cur === 'loading') return new Promise<Response>(() => {});
      if (cur === 'error') {
        return Promise.resolve(jsonResp({ error: '团队预设服务暂不可用（HTTP 503）' }, 503));
      }
      return Promise.resolve(jsonResp({ items: readyTeamTemplates }));
    }
    if (p.startsWith('/api/usage/subscriptions')) {
      return Promise.resolve(jsonResp(workflowSubscriptionCards));
    }
    if (p.endsWith('/cancel') || p.endsWith('/resume') || p.endsWith('/approve')) {
      return Promise.resolve(jsonResp({ ok: true, stepIndex: 1, harness: 'claude', model: 'claude-opus-4-6' }));
    }
    return origFetch!(input, init);
  };
}

function WorkflowRunsBaselineStage({ scenario }: { scenario: WorkflowRunsBaselineScenario }) {
  installRunsFetchMock(scenario.mode);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [noticeCount, setNoticeCount] = useState(0);

  useEffect(() => {
    if (scenario.mode === 'loading' || scenario.mode === 'error') return;
    if (scenario.internalView === 'launch') return;

    let cancelled = false;
    let attempts = 0;
    let viewDone = !scenario.internalView;
    let filterDone = !scenario.runFilterLabel;

    const applyInteractions = () => {
      if (cancelled) return;
      const root = stageRef.current;
      if (!root) return;

      const hasLoaded = Boolean(
        root.querySelector('.cc-wf-mode-switch, .cc-wf-run-card, .cc-wf-team-grid, .cc-state-panel'),
      );
      if (!hasLoaded) {
        if (++attempts < 45) window.setTimeout(applyInteractions, 25);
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

      if (viewDone && !filterDone && scenario.runFilterLabel) {
        const filterTab = Array.from(
          root.querySelectorAll<HTMLButtonElement>('[aria-label="筛选执行记录状态"] [role="tab"]'),
        ).find((b) => b.textContent?.includes(scenario.runFilterLabel!));
        if (filterTab) {
          if (filterTab.getAttribute('aria-selected') !== 'true') {
            flushSync(() => filterTab.click());
          }
          filterDone = true;
        }
      }

      if ((!viewDone || !filterDone) && ++attempts < 45) {
        window.setTimeout(applyInteractions, 25);
      }
    };

    const timer = window.setTimeout(applyInteractions, 25);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [scenario.mode, scenario.internalView, scenario.runFilterLabel]);

  return (
    <div
      ref={stageRef}
      className={`workflow-fixture-stage${scenario.constrained ? ' is-constrained' : ''}`}
      data-workflow-runs-baseline={scenario.id}
      data-open-count={noticeCount}
    >
      <div className="v3-modal-backdrop" role="dialog" aria-modal="true" aria-label="二级视图">
        <div className="v3-modal-card xl cc-sec-modal-card">
          <div className="v3-modal-head cc-sec-modal-head">
            <div className="cc-sec-tabs-scroll">
              <div className="v3-segmented cc-secondary-tabs cc-sec-tabs" role="tablist" aria-label="工作台视图">
                <button type="button" role="tab" aria-selected={false} tabIndex={-1}>
                  定时自动化
                </button>
                <button type="button" role="tab" aria-selected={true} tabIndex={0} className="active">
                  工作流
                </button>
                <button type="button" role="tab" aria-selected={false} tabIndex={-1}>
                  订阅额度
                </button>
                <button type="button" role="tab" aria-selected={false} tabIndex={-1}>
                  用量统计
                </button>
              </div>
            </div>
            <button
              type="button"
              className="v3-modal-close-btn cc-sec-close-btn"
              title="关闭 (Esc)"
              aria-label="关闭"
            >
              <CloseIcon size={15} />
            </button>
          </div>
          <div className="v3-secondary-modal-body">
            <WorkflowPage
              projects={workflowFixtureProjects}
              hosts={workflowFixtureHosts}
              quotas={workflowFixtureQuotas}
              modelCatalogs={fixtureCatalogs}
              modelChannels={workflowFixtureChannels}
              onRefreshModels={async () => {}}
              onOpenAddProject={() => {}}
              onWorkflowStarted={() => {}}
              onOpenTask={() => setNoticeCount((c) => c + 1)}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

const runsBaselineInteractions: FixtureInteraction[] = [
  {
    id: 'filter-active-runs',
    title: '筛选进行中与暂停执行记录',
    stateId: 'runs-ready',
    action: 'click',
    selector: '[aria-label="筛选执行记录状态"] [role="tab"]:nth-child(2)',
  },
  {
    id: 'arm-cancel-run',
    title: '触发运行中工作流两步确认终止态',
    stateId: 'runs-ready',
    action: 'click',
    selector: '.cc-wf-run-card .cc-wf-run-actions button.cc-btn-danger',
  },
  {
    id: 'mobile-filter-completed',
    title: '320px 移动端切换执行记录筛选至已完成',
    stateId: 'runs-ready',
    action: 'click',
    selector: '[aria-label="筛选执行记录状态"] [role="tab"]:nth-child(3)',
    viewport: '320',
  },
];

export const fixture: FixtureModule = {
  fixtureId: 'workflow-runs-baseline',
  title: '设置 › 额度（Batch 3.2 · 工作流执行记录）Before 基线',
  description:
    '直驱当前生产 WorkflowPage 的「执行记录」分区，覆盖 26 条高熵运行/待复核/额度暂停/原始 CLI 诊断失败记录、筛选态与筛选空态、7 态、744px 受限容器及同容器兄弟分区（启动流水线/库）回归锁。',
  auditRootSelector: '.v3-modal-card',
  states: WORKFLOW_RUNS_SCENARIOS.map((scenario) => ({
    id: scenario.id,
    title: scenario.title,
    stress: Boolean(scenario.stress),
    viewport: scenario.viewport ?? 'both',
    frameStyle: scenario.constrained ? { maxWidth: 744, marginInline: 'auto' } : undefined,
    render: () => <WorkflowRunsBaselineStage key={scenario.id} scenario={scenario} />,
  })),
  interactions: runsBaselineInteractions,
};
