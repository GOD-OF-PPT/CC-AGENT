// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { teamsApi, usageApi, workflowsApi } from '../../lib/api';
import { fixtureCatalogs } from '../../dev/fixtures/automations/automationsFixtureData';
import {
  readyTeamTemplates,
  readyWorkflowRuns,
  stressWorkflows,
  workflowFixtureChannels,
  workflowFixtureHosts,
  workflowFixtureProjects,
  workflowFixtureQuotas,
  workflowSubscriptionCards,
} from '../../dev/fixtures/workflows/workflowFixtureData';
import { WorkflowPage } from './WorkflowPage';

describe('Workflow Batch 3.1 (Slice 0 + Plan B Launch Workbench) Design Boundaries', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('renders Plan B split launchpad, folds >6 scenarios into closed <details> (H9), keeps <=1 solid Primary CTA even with paused runs, and supports roving tablist nav with IME 229 guard', async () => {
    vi.spyOn(workflowsApi, 'list').mockResolvedValue({ items: stressWorkflows });
    vi.spyOn(workflowsApi, 'listRuns').mockResolvedValue({ items: readyWorkflowRuns });
    vi.spyOn(teamsApi, 'list').mockResolvedValue({ items: readyTeamTemplates });
    vi.spyOn(usageApi, 'subscriptions').mockResolvedValue(workflowSubscriptionCards);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <WorkflowPage
          projects={workflowFixtureProjects}
          hosts={workflowFixtureHosts}
          quotas={workflowFixtureQuotas}
          modelCatalogs={fixtureCatalogs}
          modelChannels={workflowFixtureChannels}
          onOpenTask={vi.fn()}
        />,
      );
    });

    // 1. Plan B split workbench shell present
    expect(container.querySelector('.cc-wfs-b-shell')).toBeTruthy();
    expect(container.querySelector('aside.cc-wfs-b-launch')).toBeTruthy();
    expect(container.querySelector('.cc-wfs-b-orch')).toBeTruthy();

    // 2. H9 scenario folding: first 6 visible + remaining 18 inside closed <details> (all 24 preserved in DOM)
    const allScenarioTabs = container.querySelectorAll('button.cc-wf-scenario-card');
    expect(allScenarioTabs).toHaveLength(24);
    const moreDetails = container.querySelector<HTMLDetailsElement>('details.cc-wfs-more-scenarios')!;
    expect(moreDetails).toBeTruthy();
    expect(moreDetails.open).toBe(false);
    expect(moreDetails.querySelectorAll('button.cc-wf-scenario-card')).toHaveLength(18);
    expect(moreDetails.textContent).toContain('显示其余 18 个场景模板');

    // 3. Unique solid Primary CTA (even with paused run in active strip having 继续运行)
    const primaryBtns = container.querySelectorAll('.cc-btn-primary');
    expect(primaryBtns).toHaveLength(1);
    expect(primaryBtns[0]!.textContent).toContain('运行此工作流');
    const resumeBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('继续运行'),
    )!;
    expect(resumeBtn).toBeTruthy();
    expect(resumeBtn.classList.contains('cc-btn-primary')).toBe(false);

    // 4. Switching to Orchestrator mode preserves sole Primary CTA inside left launchpad
    const orchTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[aria-label="选择多 Agent 协作模式"] [role="tab"]'),
    ).find((b) => b.textContent?.includes('总控沟通会话'))!;
    act(() => orchTab.click());
    const orchPrimaryBtns = container.querySelectorAll('.cc-btn-primary');
    expect(orchPrimaryBtns).toHaveLength(1);
    expect(orchPrimaryBtns[0]!.textContent).toContain('创建并进入总控会话');

    // 5. Roving keyboard navigation on top 3-partition nav with IME 229 guard
    const navTabs = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[aria-label="工作流分区导航"] [role="tab"]'),
    );
    expect(navTabs).toHaveLength(3);
    navTabs[0]!.focus();

    // IME keyCode 229 must be ignored
    act(() => {
      navTabs[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', keyCode: 229, bubbles: true, cancelable: true }),
      );
    });
    expect(navTabs[0]!.getAttribute('aria-selected')).toBe('true');

    // Regular ArrowRight advances to Runs tab
    act(() => {
      navTabs[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
      );
    });
    expect(navTabs[1]!.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(navTabs[1]);

    // End jumps to Library tab
    act(() => {
      navTabs[1]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }),
      );
    });
    expect(navTabs[2]!.getAttribute('aria-selected')).toBe('true');

    act(() => root.unmount());
  });

  it('enforces Design Language v0.5 CSS invariants in workflow-studio.css (0 !important, 0 #hex, H16 rail, H21 nowrap, 44px touch floor)', () => {
    const rawCss = readFileSync(resolve(__dirname, './workflow-studio.css'), 'utf8');
    const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).not.toMatch(/!important/);
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).toMatch(/container-type:\s*inline-size/);
    expect(css).toMatch(/max-height:\s*min\(680px/);
    expect(css).toMatch(/\.cc-wf-fallback-status[\s\S]*?white-space:\s*nowrap/);
    expect(css).toMatch(/var\(--hit-touch\)/);
  });
});
