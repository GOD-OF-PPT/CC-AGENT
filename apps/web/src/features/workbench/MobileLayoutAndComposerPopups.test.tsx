// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { skillsApi, type HostItem, type SkillCatalogItem } from '../../lib/api';
import { Composer } from './Composer';
import { detectTriggerAtCaret } from './composer/composerTriggers';

const NOW_ISO = '2026-12-19T00:00:00.000Z';

const MOCK_HOST: HostItem = {
  id: 'h_mac',
  name: 'MAC-DEV',
  os: 'darwin',
  arch: 'arm64',
  version: '0.4.18',
  online: true,
  lastSeenAt: NOW_ISO,
  lastAckSeq: 1,
  metrics: {},
  clis: [{ kind: 'codex', installed: true, version: '0.171.0' }],
  cloneRoot: '~/githome',
  revokedAt: null,
  createdAt: NOW_ISO,
};

function mockViewport(width: number, coarse: boolean) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  });
  window.matchMedia = vi.fn((q: string) => {
    const matchesMax = (() => {
      const m = q.match(/max-width:\s*(\d+)px/);
      return m ? width <= Number(m[1]) : false;
    })();
    const matchesPointer = coarse
      ? q.includes('coarse') || q.includes('hover: none')
      : q.includes('hover: hover') && q.includes('pointer: fine');
    return {
      matches: matchesMax || matchesPointer,
      media: q,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    };
  }) as unknown as typeof window.matchMedia;
}

function makeManyGlobalSkills(count: number): SkillCatalogItem[] {
  const list: SkillCatalogItem[] = [];
  for (let i = 0; i < count; i++) {
    const slug = `aaa-global-${String(i).padStart(2, '0')}`;
    list.push({
      trigger: `/${slug}`,
      name: slug,
      description: i === 0 ? '>-' : `Global skill ${i}`,
      source: 'global_skill',
    });
  }
  list.push({
    trigger: '/mobile-audit',
    name: 'mobile-audit',
    description: 'Project local mobile audit skill',
    source: 'project_skill',
  });
  return list;
}

describe('Mobile Layout Regression & Composer Skills / Built-in Commands Popups', () => {
  const origInnerWidth = window.innerWidth;
  const origMatchMedia = window.matchMedia;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: origInnerWidth,
    });
    window.matchMedia = origMatchMedia;
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    localStorage.clear();
  });

  it('supports full-width IME triggers (／, ￥, ＠) while preserving mid-line Unix path safety', () => {
    expect(detectTriggerAtCaret('／comp', 5)).toEqual({
      trigger: '/',
      query: 'comp',
      start: 0,
      end: 5,
    });
    expect(detectTriggerAtCaret('请使用 ￥tdd', 8)).toEqual({
      trigger: '$',
      query: 'tdd',
      start: 4,
      end: 8,
    });
    expect(detectTriggerAtCaret('检查 ＠src', 7)).toEqual({
      trigger: '@',
      query: 'src',
      start: 3,
      end: 7,
    });
    expect(detectTriggerAtCaret('see /etc/hosts', 14)).toBeNull();
  });

  it('pins built-in workbench commands & project skills ahead of 30+ global skills on `/` and sanitizes `>-` YAML descriptions', async () => {
    mockViewport(1440, false);
    vi.spyOn(skillsApi, 'list').mockResolvedValue({ items: makeManyGlobalSkills(30) });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    let prompt = '/';
    const renderComposer = async () => {
      await act(async () => {
        root.render(
          <Composer
            composerMode="task"
            threadKey="task:t1"
            activeTask={{
              id: 't1',
              projectId: 'p1',
              hostId: 'h_mac',
              title: 'Task 1',
              description: '',
              status: 'review',
              mode: 'worktree',
              branchName: 'feat/test',
              worktreePath: '/tmp/wt',
              baseBranch: 'main',
              harness: 'codex',
              model: 'gpt-5',
              effort: 'high',
              permissionLevel: 'auto_in_worktree',
              queueOrder: 0,
              queuedOffline: false,
              lifecycleState: 'active',
              createdAt: NOW_ISO,
              updatedAt: NOW_ISO,
            }}
            activeTaskPriorHarnesses={[]}
            activeHost={MOCK_HOST}
            activeProjectId="p1"
            modelCatalogs={[]}
            currentHarness="codex"
            currentModel="gpt-5"
            currentEffort="high"
            currentPerm="auto_in_worktree"
            draftMode="worktree"
            onChangeDraftHarness={vi.fn()}
            onChangeModel={vi.fn()}
            onChangeEffort={vi.fn()}
            onChangePerm={vi.fn()}
            onChangeDraftMode={vi.fn()}
            prompt={prompt}
            onChangePrompt={(next) => {
              prompt = typeof next === 'function' ? next(prompt) : next;
            }}
            chips={[]}
            onChangeChips={vi.fn()}
            attachments={[]}
            onChangeAttachments={vi.fn()}
            queueItems={[]}
            onDeleteQueueItem={vi.fn(async () => {})}
            onPromoteQueueItem={vi.fn(async () => {})}
            onResumeQueue={vi.fn(async () => {})}
            workspaceFiles={[]}
            recentTasks={[]}
            busy={false}
            canCreateNew={true}
            onSubmit={vi.fn(async () => {})}
            onImmediateSwitchHarness={vi.fn(async () => {})}
            onInterrupt={vi.fn(async () => {})}
            onOpenDiff={vi.fn()}
            onOpenSwitchStrip={vi.fn()}
            onZoomImage={vi.fn()}
            onError={vi.fn()}
            onNotice={vi.fn()}
          />,
        );
      });
    };

    await renderComposer();

    const pop = container.querySelector('.cc-composer-popover') as HTMLElement;
    expect(pop).toBeTruthy();
    const rows = Array.from(pop.querySelectorAll('.cc-popover-row')).map((r) => r.textContent ?? '');
    // Built-in workbench functions must be pinned at the very top, NEVER truncated away
    expect(rows.some((r) => r.includes('/compact'))).toBe(true);
    expect(rows.some((r) => r.includes('/clear'))).toBe(true);
    expect(rows.some((r) => r.includes('/model'))).toBe(true);
    expect(rows.some((r) => r.includes('/mobile-audit'))).toBe(true);
    // Raw YAML block scalar `>-` must be sanitized
    expect(rows.some((r) => r.includes('>-'))).toBe(false);

    await act(async () => root.unmount());
  });

  it('shows interactive empty-state + refresh affordance on `$` when skills list is empty, and opens dedicated mobile sheet on 1-tap icon', async () => {
    mockViewport(390, true);
    vi.spyOn(skillsApi, 'list').mockResolvedValue({ items: [] });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <Composer
          composerMode="task"
          threadKey="task:t2"
          activeTask={null}
          activeTaskPriorHarnesses={[]}
          activeHost={MOCK_HOST}
          activeProjectId="p1"
          modelCatalogs={[]}
          currentHarness="codex"
          currentModel="gpt-5"
          currentEffort="high"
          currentPerm="auto_in_worktree"
          draftMode="worktree"
          onChangeDraftHarness={vi.fn()}
          onChangeModel={vi.fn()}
          onChangeEffort={vi.fn()}
          onChangePerm={vi.fn()}
          onChangeDraftMode={vi.fn()}
          prompt="$"
          onChangePrompt={vi.fn()}
          chips={[]}
          onChangeChips={vi.fn()}
          attachments={[]}
          onChangeAttachments={vi.fn()}
          queueItems={[]}
          onDeleteQueueItem={vi.fn(async () => {})}
          onPromoteQueueItem={vi.fn(async () => {})}
          onResumeQueue={vi.fn(async () => {})}
          workspaceFiles={[]}
          recentTasks={[]}
          busy={false}
          canCreateNew={true}
          onSubmit={vi.fn(async () => {})}
          onImmediateSwitchHarness={vi.fn(async () => {})}
          onInterrupt={vi.fn(async () => {})}
          onOpenDiff={vi.fn()}
          onOpenSwitchStrip={vi.fn()}
          onZoomImage={vi.fn()}
          onError={vi.fn()}
          onNotice={vi.fn()}
        />,
      );
    });

    // Even with 0 skills loaded, `$` pops up with explicit scan affordance
    const pop = container.querySelector('.cc-composer-popover') as HTMLElement;
    expect(pop).toBeTruthy();
    expect(pop.textContent).toContain('立即扫描 Skills');

    // Mobile 1-tap slash/skills button opens searchable bottom sheet
    const quickBtn = container.querySelector('button[aria-label="打开内置功能与技能面板"]') as HTMLButtonElement;
    expect(quickBtn).toBeTruthy();
    await act(async () => {
      quickBtn.click();
    });

    const sheet = document.querySelector('.cc-quick-picker-sheet') as HTMLElement;
    expect(sheet).toBeTruthy();
    expect(sheet.textContent).toContain('/model');
    expect(sheet.textContent).toContain('/diff');

    await act(async () => root.unmount());
  });

  it('guards CSS fixes for settings/modal flex-basis mobile traps and desktop tools menu width', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');
    expect(css).toContain('.v3-overflow-popover.cc-tools-menu-popover');
    expect(css).toContain('width: 296px;');
    expect(css).toContain('.cc-settings-pane-copy {\n    flex: 0 0 auto !important;');
    expect(css).toContain('.cc-ap-confirm-fields {\n    flex: 0 0 auto !important;');
    expect(css).toContain('.cc-nt-sticky-footer .cc-new-model-summary {\n    flex: 0 0 auto !important;');
    expect(css).toContain('.cc-new-harness-pills {\n    flex: 0 0 auto !important;');
  });
});
