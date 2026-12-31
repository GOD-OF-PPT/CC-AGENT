import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { AutomationsUsagePage } from '../../../features/automations/AutomationsUsagePage';
import type { FixtureInteraction, FixtureModule } from '../registry';
import {
  fixtureAllLearnings,
  fixtureCatalogs,
  fixtureChannels,
  fixtureHosts,
  fixtureProjects,
  fixtureSelfOptStatus,
  fixtureTasks,
  fixtureUsageSummary,
  readyAutomations,
  readyRuns,
  stressAutomations,
  stressEpisodes,
  stressFoundationStatus,
  stressRuns,
} from './automationsFixtureData';

interface AutomationsWorkspaceScenario {
  id: string;
  title: string;
  initialTab: 'schedules' | 'evolution' | 'self_optimize';
  stress?: boolean;
  mode: 'ready' | 'stress' | 'empty' | 'loading' | 'error';
  openCreate?: boolean;
  openEditFirst?: boolean;
  narrowContainer?: boolean;
}

const WORKSPACE_SCENARIOS: AutomationsWorkspaceScenario[] = [
  {
    id: 'schedules-ready',
    title: '定时任务 · 就绪（5 模式与离线主机）',
    initialTab: 'schedules',
    mode: 'ready',
  },
  {
    id: 'schedules-stress',
    title: '定时任务 · 高熵压力（26 任务 + 28 触发记录）',
    initialTab: 'schedules',
    stress: true,
    mode: 'stress',
  },
  {
    id: 'schedules-create-open',
    title: '定时任务 · 新建配置表单展开',
    initialTab: 'schedules',
    mode: 'ready',
    openCreate: true,
  },
  {
    id: 'schedules-editing',
    title: '定时任务 · 行内编辑定时规则',
    initialTab: 'schedules',
    mode: 'ready',
    openEditFirst: true,
  },
  {
    id: 'schedules-empty',
    title: '定时任务 · 空态引导',
    initialTab: 'schedules',
    mode: 'empty',
  },
  {
    id: 'schedules-loading',
    title: '定时任务 · 初始加载态',
    initialTab: 'schedules',
    mode: 'loading',
  },
  {
    id: 'schedules-error',
    title: '定时任务 · 可恢复错误与重试',
    initialTab: 'schedules',
    mode: 'error',
  },
  {
    id: 'schedules-narrow-stress',
    title: '定时任务 · 受限容器（744px）高熵压力',
    initialTab: 'schedules',
    stress: true,
    mode: 'stress',
    narrowContainer: true,
  },
  {
    id: 'sibling-evolution-stress',
    title: '兄弟 Tab · 自进化记忆（高熵 24 记忆 + 24 物料 + 3 顺位轮转）',
    initialTab: 'evolution',
    stress: true,
    mode: 'stress',
  },
  {
    id: 'sibling-self-optimize',
    title: '兄弟 Tab · CC-AGENT 自优化（联动回归）',
    initialTab: 'self_optimize',
    mode: 'ready',
  },
];

type MockScenarioConfig = {
  mode: AutomationsWorkspaceScenario['mode'];
};

let activeScenarioConfig: MockScenarioConfig = { mode: 'ready' };
let fetchPatched = false;
let originalFetch: typeof window.fetch | null = null;

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function installAutomationsFetchMock(config: MockScenarioConfig) {
  activeScenarioConfig = config;
  if (typeof window === 'undefined' || fetchPatched) return;
  originalFetch = window.fetch.bind(window);
  fetchPatched = true;

  window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl, window.location.origin);
    const p = url.pathname;
    if (!p.startsWith('/api/')) {
      return originalFetch!(input, init);
    }

    const cfg = activeScenarioConfig;
    if (cfg.mode === 'loading') {
      return new Promise<Response>(() => {});
    }
    if (cfg.mode === 'error') {
      return Promise.resolve(
        jsonResponse({ error: '后端定时调度服务暂时不可用（HTTP 503），请稍后重试。' }, 503),
      );
    }

    const isStress = cfg.mode === 'stress';
    const isEmpty = cfg.mode === 'empty';

    if (p === '/api/automations' && (!init?.method || init.method.toUpperCase() === 'GET')) {
      return Promise.resolve(
        jsonResponse({
          items: isEmpty ? [] : isStress ? stressAutomations : readyAutomations,
          recentRuns: isEmpty ? [] : isStress ? stressRuns : readyRuns,
        }),
      );
    }
    if (p === '/api/usage/summary') {
      return Promise.resolve(jsonResponse(fixtureUsageSummary));
    }
    if (p === '/api/usage/subscriptions') {
      return Promise.resolve(jsonResponse({ items: [] }));
    }
    if (p === '/api/learnings') {
      return Promise.resolve(
        jsonResponse({
          items: isEmpty ? [] : fixtureAllLearnings,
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
        jsonResponse({
          items: isEmpty ? [] : stressEpisodes,
          counts: isEmpty
            ? { pending: 0, distilled: 0, skipped: 0, total: 0 }
            : { pending: 8, distilled: 10, skipped: 6, total: 24 },
        }),
      );
    }
    if (p === '/api/learnings/self-optimization') {
      return Promise.resolve(jsonResponse(fixtureSelfOptStatus));
    }
    if (p === '/api/models') {
      return Promise.resolve(jsonResponse({ items: fixtureCatalogs }));
    }
    if (p === '/api/model-channels') {
      return Promise.resolve(jsonResponse({ items: fixtureChannels }));
    }
    if (p.startsWith('/api/automations/') && p.endsWith('/trigger')) {
      return Promise.resolve(jsonResponse({ ok: true, status: 'dispatched' }));
    }
    return Promise.resolve(jsonResponse({ ok: true }));
  };
}

function AutomationsWorkspaceStage({ scenario }: { scenario: AutomationsWorkspaceScenario }) {
  installAutomationsFetchMock({ mode: scenario.mode });
  const stageRef = useRef<HTMLDivElement>(null);
  const [openedTask, setOpenedTask] = useState<string | null>(null);

  useEffect(() => {
    if (!scenario.openCreate && !scenario.openEditFirst) return;
    let cancelled = false;
    let attempts = 0;

    const tryTrigger = () => {
      if (cancelled) return;
      const root = stageRef.current;
      if (!root) return;

      if (scenario.openCreate) {
        const alreadyOpen = root.querySelector('.cc-auto-create-details[open]');
        if (alreadyOpen) return;
        const headerCreateBtn = Array.from(
          root.querySelectorAll<HTMLButtonElement>('.cc-auto-header button'),
        ).find((b) => b.textContent?.includes('新建任务'));
        if (headerCreateBtn) {
          flushSync(() => headerCreateBtn.click());
          return;
        }
      }

      if (scenario.openEditFirst) {
        const alreadyEditing = root.querySelector('form[aria-label^="编辑定时规则"]');
        if (alreadyEditing) return;
        const editBtn = root.querySelector<HTMLButtonElement>('button[aria-label^="编辑定时规则"]');
        if (editBtn) {
          flushSync(() => editBtn.click());
          return;
        }
      }

      if (++attempts < 25) {
        window.setTimeout(tryTrigger, 20);
      }
    };

    const timer = window.setTimeout(tryTrigger, 20);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [scenario.openCreate, scenario.openEditFirst]);

  return (
    <div
      ref={stageRef}
      style={{
        padding: 14,
        minWidth: 0,
        maxWidth: '100%',
        overflow: 'visible',
        background: 'var(--bg)',
      }}
      data-automations-workspace={scenario.id}
    >
      <AutomationsUsagePage
        projects={fixtureProjects}
        hosts={fixtureHosts}
        tasks={fixtureTasks}
        modelChannels={fixtureChannels}
        modelCatalogs={fixtureCatalogs}
        initialTab={scenario.initialTab}
        embeddedInSecondaryModal
        onOpenTask={(tid) => setOpenedTask(tid)}
      />
      {openedTask && (
        <div role="status" style={{ fontSize: 12, color: 'var(--dim)', marginTop: 8 }}>
          已打开目标会话：{openedTask}
        </div>
      )}
    </div>
  );
}

const workspaceInteractions: FixtureInteraction[] = [
  {
    id: 'tab-switch-arrow',
    title: '键盘方向键切换同容器兄弟 Tab',
    stateId: 'schedules-ready',
    action: 'keydown',
    selector: '[role="tab"][aria-selected="true"]',
    key: 'ArrowRight',
  },
  {
    id: 'filter-toggle',
    title: '目录轨筛选面板展开',
    stateId: 'schedules-ready',
    action: 'click',
    selector: '.cc-auto-rail-controls button[aria-expanded]',
  },
  {
    id: 'delete-arm',
    title: '删除两步确认（ConfirmArm）',
    stateId: 'schedules-ready',
    action: 'click',
    selector: 'button[aria-label^="删除 "]',
  },
  {
    id: 'desktop-edit-open',
    title: '展开行内定时规则编辑',
    stateId: 'schedules-ready',
    action: 'click',
    selector: 'button[aria-label^="编辑定时规则"]',
  },
  {
    id: 'mobile-pane-detail',
    title: '320px 点击目录项切换至当前详情',
    stateId: 'schedules-ready',
    action: 'click',
    selector: '.cc-auto-dir-row',
    viewport: '320',
  },
  {
    id: 'mobile-filter-toggle',
    title: '320px 展开目录筛选条件',
    stateId: 'schedules-ready',
    action: 'click',
    selector: '.cc-auto-rail-controls button[aria-expanded]',
    viewport: '320',
  },
  {
    id: 'evolution-filter-rail',
    title: '自进化记忆左轨切换待审批视图',
    stateId: 'sibling-evolution-stress',
    action: 'click',
    selector: '.cc-auto-evo-nav button:nth-child(2)',
  },
];

export const fixture: FixtureModule = {
  fixtureId: 'automations-b-refined',
  title: '设置 › 自动化 · B 正式工作区（主从双栏调度台）',
  description:
    '挂载生产组件 AutomationsUsagePage（方案 B 落地），覆盖定时任务 7 态、26+ 高熵 Fuzz 压力、744px 受限容器及同容器兄弟 Tab（自进化记忆 / CC-AGENT 自优化）。',
  states: WORKSPACE_SCENARIOS.map((scenario) => ({
    id: scenario.id,
    title: scenario.title,
    stress: Boolean(scenario.stress),
    frameStyle: scenario.narrowContainer ? { maxWidth: 744, marginInline: 'auto' } : undefined,
    render: () => <AutomationsWorkspaceStage key={scenario.id} scenario={scenario} />,
  })),
  interactions: workspaceInteractions,
};
