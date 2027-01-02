// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { teamsApi, usageApi, workflowsApi } from '../../lib/api';
import { fixtureCatalogs } from '../../dev/fixtures/automations/automationsFixtureData';
import {
  readyWorkflowRuns,
  workflowFixtureChannels,
  workflowFixtureHosts,
  workflowFixtureProjects,
  workflowFixtureQuotas,
  workflowSubscriptionCards,
} from '../../dev/fixtures/workflows/workflowFixtureData';
import {
  libraryStressTeams,
  libraryStressWorkflows,
} from '../../dev/fixtures/workflows/workflowLibraryFixtureData';
import { WorkflowPage } from './WorkflowPage';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Workflow Studio Batch 3.3 design & interaction boundaries (Plan B · Master-Detail Library Studio)', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    vi.spyOn(workflowsApi, 'list').mockResolvedValue({ items: libraryStressWorkflows });
    vi.spyOn(workflowsApi, 'listRuns').mockResolvedValue({ items: readyWorkflowRuns });
    vi.spyOn(teamsApi, 'list').mockResolvedValue({ items: libraryStressTeams });
    vi.spyOn(usageApi, 'subscriptions').mockResolvedValue(workflowSubscriptionCards);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    container.remove();
  });

  it('folds >12 teams and >12 templates into closed <details> (H9), keeps <=1 solid Primary CTA when builder opens, and supports roving tablist nav with IME 229 guard', async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <WorkflowPage
          projects={workflowFixtureProjects}
          hosts={workflowFixtureHosts}
          quotas={workflowFixtureQuotas}
          modelCatalogs={fixtureCatalogs}
          modelChannels={workflowFixtureChannels}
          onRefreshModels={vi.fn(async () => {})}
          onOpenAddProject={vi.fn()}
          onWorkflowStarted={vi.fn()}
          onOpenTask={vi.fn()}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Switch to 团队与流水线库 tab
    const libTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[aria-label="工作流分区导航"] [role="tab"]'),
    ).find((b) => b.textContent?.includes('团队与流水线库'))!;
    await act(async () => {
      libTab.click();
    });

    // 1. Teams rail renders 12 direct visible items + remaining teams inside closed <details> (all in DOM!)
    const teamTabsList = container.querySelector<HTMLDivElement>('[aria-label="选择团队模板"]')!;
    expect(teamTabsList).toBeTruthy();
    const directTeamButtons = Array.from(teamTabsList.children).filter(
      (el) => el.tagName === 'BUTTON',
    );
    expect(directTeamButtons.length).toBe(12);
    const moreTeamsDetails = teamTabsList.querySelector<HTMLDetailsElement>('details.cc-wfs-lib-more')!;
    expect(moreTeamsDetails).toBeTruthy();
    expect(moreTeamsDetails.open).toBe(false);
    expect(teamTabsList.querySelectorAll('[role="tab"]').length).toBe(libraryStressTeams.length);

    // 2. Roving keyboard navigation on 预设库子分区 + IME 229 guard
    const subtabs = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[aria-label="预设库子分区"] [role="tab"]'),
    );
    expect(subtabs.length).toBe(2);
    subtabs[0]!.focus();
    await act(async () => {
      subtabs[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', keyCode: 229, bubbles: true }),
      );
    });
    expect(subtabs[0]!.getAttribute('aria-selected')).toBe('true');

    await act(async () => {
      subtabs[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(subtabs[1]!.getAttribute('aria-selected')).toBe('true');

    // 3. Workflow template rail paginates to 12 direct items + folded <details> (H9)
    const wfRailList = container.querySelector<HTMLDivElement>('[aria-label="流水线模板目录"] .cc-wfs-lib-rail-list')!;
    const directWfButtons = Array.from(wfRailList.children).filter((el) => el.tagName === 'BUTTON');
    expect(directWfButtons.length).toBe(12);
    expect(container.querySelectorAll('.cc-btn-primary').length).toBe(1);

    // 4. Open custom pipeline builder -> still strictly <= 1 solid Primary CTA!
    const createBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('新建自定义流水线'),
    )!;
    await act(async () => {
      createBtn.click();
    });
    const builderPrimaryCtas = container.querySelectorAll('.cc-btn-primary');
    expect(builderPrimaryCtas.length).toBe(1);
    expect(builderPrimaryCtas[0]?.textContent).toContain('创建流水线');

    act(() => root.unmount());
  });

  it('keeps WorkflowPage.tsx and workflow-studio.css free of INV-7 blockers (no fontSize: 11, no hex, no important)', () => {
    const tsxPath = resolve(process.cwd(), 'src/features/workflows/WorkflowPage.tsx');
    const tsx = readFileSync(tsxPath, 'utf8');
    expect(tsx).not.toMatch(/fontSize\s*:\s*11(?!\.\d)\b/);
    const cssPath = resolve(process.cwd(), 'src/features/workflows/workflow-studio.css');
    const css = readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).not.toMatch(/!important/i);
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});
