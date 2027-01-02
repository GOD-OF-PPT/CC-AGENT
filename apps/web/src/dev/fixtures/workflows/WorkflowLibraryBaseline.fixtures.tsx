import { useEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import { CloseIcon } from '../../../components/ui/icons';
import '../../../features/quotas/quotas-dashboard.css';
import { WorkflowPage } from '../../../features/workflows/WorkflowPage';
import { fixtureCatalogs } from '../automations/automationsFixtureData';
import type { FixtureInteraction, FixtureModule } from '../registry';
import {
  readyWorkflowRuns,
  stressWorkflowQuotas,
  workflowFixtureChannels,
  workflowFixtureHosts,
  workflowFixtureProjects,
  workflowFixtureQuotas,
  workflowSubscriptionCards,
} from './workflowFixtureData';
import {
  libraryReadyTeams,
  libraryReadyWorkflows,
  libraryStressTeams,
  libraryStressWorkflows,
} from './workflowLibraryFixtureData';
import './workflow-fixture.css';

interface WorkflowLibraryBaselineScenario {
  id: string;
  title: string;
  mode: 'ready' | 'stress' | 'empty' | 'loading' | 'error';
  internalView?: 'launch' | 'runs' | 'library';
  librarySubtab?: 'teams' | 'workflows';
  openBuilder?: boolean;
  constrained?: boolean;
  stress?: boolean;
  viewport?: 'desktop' | 'mobile' | 'both';
}

const WORKFLOW_LIBRARY_SCENARIOS: WorkflowLibraryBaselineScenario[] = [
  {
    id: 'lib-teams-ready',
    title: '团队与流水线库 · 5 角色团队预设就绪态',
    mode: 'ready',
    internalView: 'library',
    librarySubtab: 'teams',
  },
  {
    id: 'lib-teams-stress',
    title: '团队与流水线库 · 5 角色团队预设高熵压力（24 团队 + 额度耗尽 + 超长模型）',
    mode: 'stress',
    internalView: 'library',
    librarySubtab: 'teams',
    stress: true,
  },
  {
    id: 'lib-workflows-ready',
    title: '团队与流水线库 · 流水线模板库就绪态',
    mode: 'ready',
    internalView: 'library',
    librarySubtab: 'workflows',
  },
  {
    id: 'lib-workflows-stress',
    title: '团队与流水线库 · 流水线模板库高熵压力（24 模板 + 超长描述）',
    mode: 'stress',
    internalView: 'library',
    librarySubtab: 'workflows',
    stress: true,
  },
  {
    id: 'lib-workflows-editor',
    title: '团队与流水线库 · 自定义流水线步骤构建器展开态',
    mode: 'ready',
    internalView: 'library',
    librarySubtab: 'workflows',
    openBuilder: true,
  },
  {
    id: 'lib-empty',
    title: '团队与流水线库 · 空团队与空模板引导态',
    mode: 'empty',
    internalView: 'library',
    librarySubtab: 'teams',
  },
  {
    id: 'lib-loading',
    title: '团队与流水线库 · 初始加载态',
    mode: 'loading',
    internalView: 'library',
  },
  {
    id: 'lib-error',
    title: '团队与流水线库 · 加载失败可恢复重试态',
    mode: 'error',
    internalView: 'library',
  },
  {
    id: 'lib-constrained-stress',
    title: '受限容器 (744px) · 5 角色团队预设高熵压力',
    mode: 'stress',
    internalView: 'library',
    librarySubtab: 'teams',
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
    id: 'sibling-runs',
    title: '同容器兄弟分区 · 执行记录（Batch 3.2 已达标回归锁）',
    mode: 'ready',
    internalView: 'runs',
  },
];

let activeLibraryMode: WorkflowLibraryBaselineScenario['mode'] = 'ready';
let libraryFetchInstalled = false;
let origFetch: typeof window.fetch | null = null;

function jsonResp(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function installLibraryFetchMock(mode: WorkflowLibraryBaselineScenario['mode']) {
  activeLibraryMode = mode;
  if (typeof window === 'undefined' || libraryFetchInstalled) return;
  origFetch = window.fetch.bind(window);
  libraryFetchInstalled = true;

  window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl, window.location.origin);
    const p = url.pathname;
    if (!p.startsWith('/api/')) {
      return origFetch!(input, init);
    }

    const cur = activeLibraryMode;
    if (p === '/api/workflows') {
      if (cur === 'loading') return new Promise<Response>(() => {});
      if (cur === 'error') {
        return Promise.resolve(jsonResp({ error: '工作流模板服务暂不可用（HTTP 503），请重试。' }, 503));
      }
      if (cur === 'empty') return Promise.resolve(jsonResp({ items: [] }));
      return Promise.resolve(
        jsonResp({ items: cur === 'stress' ? libraryStressWorkflows : libraryReadyWorkflows }),
      );
    }
    if (p === '/api/workflows/runs') {
      if (cur === 'loading') return new Promise<Response>(() => {});
      if (cur === 'error') {
        return Promise.resolve(jsonResp({ error: '工作流记录服务暂不可用（HTTP 503）' }, 503));
      }
      if (cur === 'empty') return Promise.resolve(jsonResp({ items: [] }));
      return Promise.resolve(jsonResp({ items: readyWorkflowRuns }));
    }
    if (p === '/api/team-templates') {
      if (cur === 'loading') return new Promise<Response>(() => {});
      if (cur === 'error') {
        return Promise.resolve(jsonResp({ error: '团队预设服务暂不可用（HTTP 503）' }, 503));
      }
      if (cur === 'empty') return Promise.resolve(jsonResp({ items: [] }));
      return Promise.resolve(
        jsonResp({ items: cur === 'stress' ? libraryStressTeams : libraryReadyTeams }),
      );
    }
    if (p.startsWith('/api/usage/subscriptions')) {
      return Promise.resolve(jsonResp(workflowSubscriptionCards));
    }
    return origFetch!(input, init);
  };
}

function WorkflowLibraryBaselineStage({ scenario }: { scenario: WorkflowLibraryBaselineScenario }) {
  installLibraryFetchMock(scenario.mode);
  const stageRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (scenario.mode === 'loading' || scenario.mode === 'error') return;
    if (scenario.internalView === 'launch') return;

    let cancelled = false;
    let attempts = 0;
    let viewDone = !scenario.internalView;
    let subtabDone = !scenario.librarySubtab || scenario.librarySubtab === 'teams';
    let builderDone = !scenario.openBuilder;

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

      if (!viewDone && scenario.internalView) {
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

      if (viewDone && !subtabDone && scenario.librarySubtab === 'workflows') {
        const subBtn = Array.from(
          root.querySelectorAll<HTMLButtonElement>('[aria-label="预设库子分区"] [role="tab"]'),
        ).find((b) => b.textContent?.includes('流水线模板库'));
        if (subBtn) {
          if (subBtn.getAttribute('aria-selected') !== 'true') {
            flushSync(() => subBtn.click());
          }
          subtabDone = true;
        }
      }

      if (viewDone && subtabDone && !builderDone && scenario.openBuilder) {
        const createBtn = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
          b.textContent?.includes('新建自定义流水线'),
        );
        if (createBtn) {
          flushSync(() => createBtn.click());
          builderDone = true;
        }
      }

      if ((!viewDone || !subtabDone || !builderDone) && ++attempts < 45) {
        window.setTimeout(applyInteractions, 25);
      }
    };

    const timer = window.setTimeout(applyInteractions, 25);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [scenario.mode, scenario.internalView, scenario.librarySubtab, scenario.openBuilder]);

  return (
    <div
      ref={stageRef}
      className={`workflow-fixture-stage${scenario.constrained ? ' is-constrained' : ''}`}
      data-workflow-library-baseline={scenario.id}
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
              quotas={scenario.mode === 'stress' ? stressWorkflowQuotas : workflowFixtureQuotas}
              modelCatalogs={fixtureCatalogs}
              modelChannels={workflowFixtureChannels}
              onRefreshModels={async () => {}}
              onOpenAddProject={() => {}}
              onWorkflowStarted={() => {}}
              onOpenTask={() => {}}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

const libraryBaselineInteractions: FixtureInteraction[] = [
  {
    id: 'switch-to-workflow-templates',
    title: '切换至流水线模板库子分区',
    stateId: 'lib-teams-ready',
    action: 'click',
    selector: '[aria-label="预设库子分区"] [role="tab"]:nth-child(2)',
  },
  {
    id: 'open-role-fallback-adder',
    title: '展开编排者角色备选降级链添加表单',
    stateId: 'lib-teams-ready',
    action: 'click',
    selector: '[data-testid="team-role-card-orchestrator"] .cc-wf-fallback-head button',
  },
  {
    id: 'mobile-switch-workflows-subtab',
    title: '320px 移动端切换预设库至流水线模板库',
    stateId: 'lib-teams-ready',
    action: 'click',
    selector: '[aria-label="预设库子分区"] [role="tab"]:nth-child(2)',
    viewport: '320',
  },
];

export const fixture: FixtureModule = {
  fixtureId: 'workflow-library-baseline',
  title: '设置 › 额度（Batch 3.3 · 工作流团队与流水线库）Before 基线',
  description:
    '直驱当前生产 WorkflowPage 的「团队与流水线库」分区，覆盖 24 团队高熵压力、24 流水线模板库、步骤构建器展开态、7 态、744px 受限容器及同容器兄弟分区（启动流水线/执行记录）回归锁。',
  auditRootSelector: '.v3-modal-card',
  states: WORKFLOW_LIBRARY_SCENARIOS.map((scenario) => ({
    id: scenario.id,
    title: scenario.title,
    stress: Boolean(scenario.stress),
    viewport: scenario.viewport ?? 'both',
    frameStyle: scenario.constrained ? { maxWidth: 744, marginInline: 'auto' } : undefined,
    render: () => <WorkflowLibraryBaselineStage key={scenario.id} scenario={scenario} />,
  })),
  interactions: libraryBaselineInteractions,
};
