import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { WorkflowPage } from '../../../features/workflows/WorkflowPage';
import type { FixtureInteraction, FixtureModule } from '../registry';
import {
  stressWorkflowItems,
  stressWorkflowRuns,
  stressWorkflowTeams,
  workflowCatalogs,
  workflowChannels,
  workflowHosts,
  workflowItems,
  workflowProjects,
  workflowRuns,
  workflowTeams,
} from './workflowFixtureData';

type WorkflowFixtureMode = 'ready' | 'stress' | 'empty' | 'loading' | 'error' | 'offline' | 'disabled' | 'refreshing';
type WorkflowFixtureView = 'launch' | 'runs' | 'library';

interface WorkflowFixtureScenario {
  id: string;
  title: string;
  mode: WorkflowFixtureMode;
  initialView: WorkflowFixtureView;
  stress?: boolean;
  constrained?: boolean;
}

const scenarios: WorkflowFixtureScenario[] = [
  { id: 'workflow-refreshing', title: '刷新中 · 保留已加载内容', mode: 'refreshing', initialView: 'launch' },
  { id: 'workflow-orchestrator-stress', title: '总控沟通 · 24 个团队', mode: 'stress', initialView: 'launch', stress: true },
  { id: 'workflow-templates-stress', title: '流水线模板库 · 长标题与诊断', mode: 'stress', initialView: 'library', stress: true },
  { id: 'workflow-launch-inset', title: '启动流水线 · 受限容器', mode: 'stress', initialView: 'launch', stress: true, constrained: true },
  { id: 'workflow-launch-ready', title: '启动流水线 · 就绪与运行中条带', mode: 'ready', initialView: 'launch' },
  { id: 'workflow-launch-empty', title: '启动流水线 · 空态引导', mode: 'empty', initialView: 'launch' },
  { id: 'workflow-launch-loading', title: '启动流水线 · 初始加载', mode: 'loading', initialView: 'launch' },
  { id: 'workflow-launch-error', title: '启动流水线 · 可恢复加载错误', mode: 'error', initialView: 'launch' },
  { id: 'workflow-launch-offline', title: '启动流水线 · 宿主机离线', mode: 'offline', initialView: 'launch' },
  { id: 'workflow-launch-disabled', title: '启动流水线 · 无项目禁用运行', mode: 'disabled', initialView: 'launch' },
  {
    id: 'workflow-launch-stress',
    title: '启动流水线 · 高熵 24 条模板与长模型标识',
    mode: 'stress',
    initialView: 'launch',
    stress: true,
  },
  { id: 'workflow-runs-ready', title: '执行记录 · 多状态筛选', mode: 'ready', initialView: 'runs' },
  {
    id: 'workflow-runs-stress',
    title: '执行记录 · 高熵 30 条运行与失败诊断',
    mode: 'stress',
    initialView: 'runs',
    stress: true,
  },
  { id: 'workflow-library-ready', title: '团队与流水线库 · 团队预设', mode: 'ready', initialView: 'library' },
  {
    id: 'workflow-library-stress',
    title: '团队与流水线库 · 高熵 24 个团队与流水线',
    mode: 'stress',
    initialView: 'library',
    stress: true,
    constrained: true,
  },
];

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function installWorkflowFetchMock(config: WorkflowFixtureMode) {
  const originalFetch = window.fetch;
  let loaded = false;
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const pathname = new URL(rawUrl, window.location.origin).pathname;
    if (!pathname.startsWith('/api/')) return originalFetch.call(window, input, init);

    const requestMethod = (init?.method || 'GET').toUpperCase();
    if (config === 'loading' && requestMethod === 'GET') {
      return new Promise<Response>(() => {
        // Keep the production loading branch visible in the gallery.
      });
    }
    if (config === 'error' && pathname === '/api/workflows' && requestMethod === 'GET') {
      return jsonResponse({ error: '工作流服务暂时不可用（503 Service Unavailable）' }, 503);
    }

    const stress = config === 'stress';
    const empty = config === 'empty';
    const items = empty ? [] : stress ? stressWorkflowItems : workflowItems;
    const runs = empty ? [] : stress ? stressWorkflowRuns : workflowRuns;
    const teams = empty ? [] : stress ? stressWorkflowTeams : workflowTeams;

    if (pathname === '/api/workflows' && requestMethod === 'GET') {
      if (config === 'refreshing' && loaded) return new Promise<Response>(() => {});
      loaded = true;
      return jsonResponse({ items });
    }
    if (pathname === '/api/workflows/runs' && requestMethod === 'GET') return jsonResponse({ items: runs });
    if (pathname === '/api/team-templates' && requestMethod === 'GET') return jsonResponse({ items: teams });
    if (pathname === '/api/usage/subscriptions' && requestMethod === 'GET') return jsonResponse({ items: [] });
    if (pathname.endsWith('/run') && requestMethod === 'POST') {
      return jsonResponse({
        runId: 'run-fixture-created',
        taskId: 'task-fixture-created',
        workflowId: items[0]?.id ?? 'wf-pirf',
        status: 'running',
      });
    }
    if (pathname.endsWith('/cancel') && requestMethod === 'POST') {
      return jsonResponse({ ok: true, id: 'run-fixture', status: 'cancelled' });
    }
    if (pathname.endsWith('/resume') && requestMethod === 'POST') {
      return jsonResponse({
        runId: 'run-fixture',
        taskId: 'task-fixture',
        workflowId: items[0]?.id ?? 'wf-pirf',
        status: 'running',
        stepIndex: 0,
        harness: 'codex',
        model: 'gpt-5.4',
      });
    }
    if (pathname.includes('/approve') && requestMethod === 'POST') return jsonResponse({ ok: true });
    if (pathname.includes('/team-templates') && requestMethod !== 'GET') return jsonResponse({ ...teams[0], id: 'team-fixture-updated' });
    if (pathname.includes('/workflows/') && requestMethod !== 'GET') return jsonResponse({ ...items[0], id: 'wf-fixture-updated' });
    return jsonResponse({ ok: true });
  };
  return () => { window.fetch = originalFetch; };
}

function WorkflowFixtureStage({ scenario }: { scenario: WorkflowFixtureScenario }) {
  useLayoutEffect(() => installWorkflowFetchMock(scenario.mode), [scenario.mode]);
  const stageRef = useRef<HTMLDivElement>(null);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const root = stageRef.current!;
    const actions: string[] = [];
    if (scenario.initialView === 'runs') actions.push('.cc-wf-top-actions [role="tab"]:nth-child(2)');
    if (scenario.initialView === 'library') actions.push('.cc-wf-top-actions [role="tab"]:nth-child(3)');
    if (scenario.id === 'workflow-templates-stress') actions.push('[aria-label="预设库子分区"] button:nth-child(2)');
    if (scenario.id === 'workflow-orchestrator-stress') actions.push('.cc-wf-mode-switch button:nth-child(2)');
    if (scenario.mode === 'refreshing') actions.push('.cc-wf-top-actions > button:last-child:not(:disabled)');
    if (!actions.length) return;
    const observer = new MutationObserver(() => {
      const button = root.querySelector<HTMLButtonElement>(actions[0]!);
      if (!button) return;
      actions.shift();
      if (!actions.length) observer.disconnect();
      button.click();
    });
    observer.observe(root, { childList: true, subtree: true, attributes: true });
    return () => observer.disconnect();
  }, [scenario]);

  const hosts = scenario.mode === 'offline'
    ? workflowHosts.map((host) => ({ ...host, online: false }))
    : workflowHosts;
  const projects = scenario.mode === 'disabled'
    ? []
    : scenario.mode === 'offline'
      ? [workflowProjects[1]!]
      : workflowProjects;

  return (
    <div
      ref={stageRef}
      data-workflow-fixture={scenario.id}
      style={{
        padding: 14,
        minWidth: 0,
        maxWidth: '100%',
        overflow: 'visible',
        background: 'var(--bg)',
      }}
    >
      <WorkflowPage
        projects={projects}
        hosts={hosts}
        modelCatalogs={workflowCatalogs}
        modelChannels={workflowChannels}
        onRefreshModels={() => setNotice('已读取预览模型目录')}
        onOpenAddProject={() => setNotice('预览目标 · 新建项目')}
        onWorkflowStarted={(taskId) => setNotice('预览任务 · ' + taskId)}
        onDirtyChange={() => undefined}
        onOpenTask={(taskId) => setNotice('预览会话 · ' + taskId)}
      />
      {notice && <div role="status">{notice}</div>}
    </div>
  );
}

const workflowInteractions: FixtureInteraction[] = [
  {
    id: 'workflow-tab-arrow',
    title: '键盘方向键切换工作流兄弟 Tab',
    stateId: 'workflow-launch-ready',
    action: 'keydown',
    selector: '.cc-wf-top-actions [role="tab"][aria-selected="true"]',
    key: 'ArrowRight',
  },
  {
    id: 'workflow-runs-tab',
    title: '打开执行记录 Tab',
    stateId: 'workflow-launch-ready',
    action: 'click',
    selector: '.cc-wf-top-actions [role="tab"]:nth-child(2)',
  },
  {
    id: 'workflow-library-tab',
    title: '打开团队与流水线库 Tab',
    stateId: 'workflow-launch-ready',
    action: 'click',
    selector: '.cc-wf-top-actions [role="tab"]:nth-child(3)',
  },
  {
    id: 'workflow-mobile-template',
    title: '320px 切换流水线模板',
    stateId: 'workflow-launch-stress',
    action: 'click',
    selector: '.cc-wf-scenario-grid [role="tab"]:nth-child(2)',
    viewport: '320',
  },
];

export const fixture: FixtureModule = {
  fixtureId: 'workflow',
  title: '工作流 · 启动、执行记录、团队与流水线库',
  description: '真实 WorkflowPage，包含受限容器、异常状态和 24+ 条高熵数据。',
  kind: 'component',
  auditRootSelector: '.cc-wf-shell',
  states: scenarios.map((scenario) => ({
    id: scenario.id,
    title: scenario.title,
    stress: Boolean(scenario.stress),
    viewport: 'both',
    frameStyle: scenario.constrained ? { maxWidth: 744, marginInline: 'auto' } : undefined,
    render: () => <WorkflowFixtureStage key={scenario.id} scenario={scenario} />,
  })),
  interactions: workflowInteractions,
};
