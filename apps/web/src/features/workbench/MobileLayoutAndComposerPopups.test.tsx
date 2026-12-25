// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  skillsApi,
  tasksApi,
  type ComposerChipItem,
  type HostItem,
  type SkillCatalogItem,
  type TaskItem,
  type ThreadQueueItem,
} from '../../lib/api';
import { useModalFocus } from '../../lib/useModalFocus';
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

function makeTask(id: string): TaskItem {
  return {
    id,
    projectId: 'p1',
    hostId: 'h_mac',
    title: `Task ${id}`,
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
  };
}

async function mountControlledComposer(opts: {
  threadKey: string;
  initialPrompt: string;
  taskId?: string | null;
  workspaceFiles?: string[];
}) {
  let latestPrompt = opts.initialPrompt;
  let latestChips: ComposerChipItem[] = [];
  let setPromptState!: (next: string) => void;
  const activeTask = opts.taskId === null ? null : makeTask(opts.taskId ?? 't_controlled');

  function Harness() {
    const [prompt, setPrompt] = useState(opts.initialPrompt);
    const [chips, setChips] = useState<ComposerChipItem[]>([]);
    latestPrompt = prompt;
    latestChips = chips;
    setPromptState = setPrompt;

    return (
      <Composer
        composerMode="task"
        threadKey={opts.threadKey}
        activeTask={activeTask}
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
        onChangePrompt={setPrompt}
        chips={chips}
        onChangeChips={setChips}
        attachments={[]}
        onChangeAttachments={vi.fn()}
        queueItems={[]}
        onDeleteQueueItem={vi.fn(async () => {})}
        onPromoteQueueItem={vi.fn(async () => {})}
        onResumeQueue={vi.fn(async () => {})}
        workspaceFiles={opts.workspaceFiles ?? []}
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
      />
    );
  }

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<Harness />);
  });

  return {
    container,
    root,
    getPrompt: () => latestPrompt,
    getChips: () => latestChips,
    setPromptExternal: async (next: string) => {
      await act(async () => {
        setPromptState(next);
      });
    },
    getTextarea: () => container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input')!,
    setCaret: async (pos: number) => {
      await act(async () => {
        const ta = container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input')!;
        ta.focus();
        ta.setSelectionRange(pos, pos);
        ta.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true }));
      });
    },
  };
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
    vi.useRealTimers();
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

  it('guards CSS fixes for settings/modal flex-basis mobile traps, desktop tools menu width, and 320px popover margins', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');
    expect(css).toContain('.v3-overflow-popover.cc-tools-menu-popover');
    expect(css).toContain('width: 296px;');
    expect(css).toContain('.cc-settings-pane-copy {\n    flex: 0 0 auto !important;');
    expect(css).toContain('.cc-ap-confirm-fields {\n    flex: 0 0 auto !important;');
    expect(css).toContain('.cc-nt-sticky-footer .cc-new-model-summary {\n    flex: 0 0 auto !important;');
    expect(css).toContain('.cc-new-harness-pills {\n    flex: 0 0 auto !important;');
    expect(css).toContain('.cc-composer-popover {\n    left: 8px !important;\n    right: 8px !important;');
  });

  it('preserves trailing CJK punctuation & prose and restores exact caret across @, $, / skill, and /diff selections', async () => {
    mockViewport(1440, false);
    vi.spyOn(skillsApi, 'list').mockResolvedValue({
      items: [{ trigger: '/tdd', name: 'tdd', description: 'TDD workflow', source: 'project_skill' }],
    });
    vi.spyOn(tasksApi, 'searchFiles').mockResolvedValue({
      items: [{ path: 'apps/web/src/App.tsx', isDir: false, score: 100 }],
    });

    const onOpenDiff = vi.fn();
    let latestPrompt = '';
    let latestChips: ComposerChipItem[] = [];
    let setPromptExternal!: (next: string) => void;

    function ControlledHarness() {
      const [prompt, setPrompt] = useState('请看（@src/Ap），然后跑测试');
      const [chips, setChips] = useState<ComposerChipItem[]>([]);
      latestPrompt = prompt;
      latestChips = chips;
      setPromptExternal = setPrompt;
      return (
        <Composer
          composerMode="task"
          threadKey="task:t_cjk"
          activeTask={{
            id: 't_cjk',
            projectId: 'p1',
            hostId: 'h_mac',
            title: 'Task CJK',
            description: '',
            status: 'review',
            mode: 'worktree',
            branchName: 'feat/cjk',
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
          onChangePrompt={setPrompt}
          chips={chips}
          onChangeChips={setChips}
          attachments={[]}
          onChangeAttachments={vi.fn()}
          queueItems={[]}
          onDeleteQueueItem={vi.fn(async () => {})}
          onPromoteQueueItem={vi.fn(async () => {})}
          onResumeQueue={vi.fn(async () => {})}
          workspaceFiles={['apps/web/src/App.tsx']}
          recentTasks={[]}
          busy={false}
          canCreateNew={true}
          onSubmit={vi.fn(async () => {})}
          onImmediateSwitchHarness={vi.fn(async () => {})}
          onInterrupt={vi.fn(async () => {})}
          onOpenDiff={onOpenDiff}
          onOpenSwitchStrip={vi.fn()}
          onZoomImage={vi.fn()}
          onError={vi.fn()}
          onNotice={vi.fn()}
        />
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<ControlledHarness />);
    });

    const getTextarea = () => container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input')!;
    const setCaret = async (pos: number) => {
      await act(async () => {
        const ta = getTextarea();
        ta.focus();
        ta.setSelectionRange(pos, pos);
        ta.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true }));
      });
    };

    // 1. `@` file selection mid-sentence inside CJK parentheses preserves `），然后跑测试` and lands caret at 3
    await setCaret('请看（@src/Ap'.length);
    const atFileRow = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-popover-row')).find((btn) =>
      btn.textContent?.includes('apps/web/src/App.tsx'),
    );
    expect(atFileRow).toBeTruthy();
    await act(async () => {
      atFileRow!.click();
    });
    expect(latestPrompt).toBe('请看（），然后跑测试');
    expect(latestChips.some((c) => c.kind === 'file' && c.value === 'apps/web/src/App.tsx')).toBe(true);
    expect(getTextarea().selectionStart).toBe(3);
    expect(getTextarea().selectionEnd).toBe(3);

    // 2. `$` skill selection mid-sentence inside CJK brackets preserves `」补全单测` and lands caret at 3
    await act(async () => {
      setPromptExternal('请用「$td」补全单测');
    });
    await setCaret('请用「$td'.length);
    const dollarRow = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-popover-row')).find((btn) =>
      btn.textContent?.includes('$tdd'),
    );
    expect(dollarRow).toBeTruthy();
    await act(async () => {
      dollarRow!.click();
    });
    expect(latestPrompt).toBe('请用「」补全单测');
    expect(latestChips.some((c) => c.kind === 'skill' && c.value === 'tdd')).toBe(true);
    expect(getTextarea().selectionStart).toBe(3);

    // 3. `/` skill before CJK comma strips only `/td`, adds skill chip, and preserves `，补全单测`
    await act(async () => {
      setPromptExternal('/td，补全单测');
    });
    await setCaret('/td'.length);
    const slashSkillRow = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-popover-row')).find((btn) =>
      btn.textContent?.includes('/tdd'),
    );
    expect(slashSkillRow).toBeTruthy();
    await act(async () => {
      slashSkillRow!.click();
    });
    expect(latestPrompt).toBe('，补全单测');
    expect(getTextarea().selectionStart).toBe(0);

    // 4. `/` workbench `/diff` before CJK comma strips only `/diff`, preserves `，顺便看看`, and opens diff
    await act(async () => {
      setPromptExternal('/diff，顺便看看');
    });
    await setCaret('/diff'.length);
    const diffRow = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-popover-row')).find((btn) =>
      btn.textContent?.includes('/diff'),
    );
    expect(diffRow).toBeTruthy();
    await act(async () => {
      diffRow!.click();
    });
    expect(onOpenDiff).toHaveBeenCalledTimes(1);
    expect(latestPrompt).toBe('，顺便看看');
    expect(getTextarea().selectionStart).toBe(0);

    await act(async () => root.unmount());
  });

  it('handles offline queued drafts, 12-chip limit recovery, IME 229, parent modal Escape isolation, and fullwidth ！ shell bypass', async () => {
    mockViewport(1440, false);
    vi.spyOn(skillsApi, 'list').mockResolvedValue({ items: [] });

    const onModalClose = vi.fn();
    const onError = vi.fn();
    const offlineHost: HostItem = { ...MOCK_HOST, online: false };
    const queuedItems: ThreadQueueItem[] = [
      { id: 'q1', taskId: 't_off', prompt: '待发队列任务', status: 'queued', position: 0, createdAt: NOW_ISO },
    ];
    const initialTwelveChips: ComposerChipItem[] = Array.from({ length: 12 }, (_, idx) => ({
      id: `c-${idx}`,
      kind: 'file',
      label: `file-${idx}.ts`,
      value: `src/file-${idx}.ts`,
    }));

    let latestPrompt = '';
    let latestChips: ComposerChipItem[] = [];
    let setPromptExternal!: (next: string) => void;

    function ModalWrappedComposer() {
      const modalRef = useRef<HTMLDivElement | null>(null);
      useModalFocus({ open: true, containerRef: modalRef, onClose: onModalClose });
      const [prompt, setPrompt] = useState('离线检查@src/App，稍后继续');
      const [chips, setChips] = useState<ComposerChipItem[]>(initialTwelveChips);
      latestPrompt = prompt;
      latestChips = chips;
      setPromptExternal = setPrompt;

      return (
        <div className="v3-modal-backdrop">
          <div ref={modalRef} role="dialog" aria-modal="true">
            <Composer
              composerMode="task"
              threadKey="task:t_off"
              activeTask={{
                id: 't_off',
                projectId: 'p1',
                hostId: 'h_mac',
                title: 'Offline Task',
                description: '',
                status: 'review',
                mode: 'worktree',
                branchName: 'feat/off',
                worktreePath: '/tmp/wt',
                baseBranch: 'main',
                harness: 'codex',
                model: 'gpt-5',
                effort: 'high',
                permissionLevel: 'auto_in_worktree',
                queueOrder: 0,
                queuedOffline: true,
                lifecycleState: 'active',
                createdAt: NOW_ISO,
                updatedAt: NOW_ISO,
              }}
              activeTaskPriorHarnesses={[]}
              activeHost={offlineHost}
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
              onChangePrompt={setPrompt}
              chips={chips}
              onChangeChips={setChips}
              attachments={[]}
              onChangeAttachments={vi.fn()}
              queueItems={queuedItems}
              onDeleteQueueItem={vi.fn(async () => {})}
              onPromoteQueueItem={vi.fn(async () => {})}
              onResumeQueue={vi.fn(async () => {})}
              workspaceFiles={['apps/web/src/App.tsx']}
              recentTasks={[]}
              busy={false}
              canCreateNew={true}
              onSubmit={vi.fn(async () => {})}
              onRunShellCommand={vi.fn()}
              onImmediateSwitchHarness={vi.fn(async () => {})}
              onInterrupt={vi.fn(async () => {})}
              onOpenDiff={vi.fn()}
              onOpenSwitchStrip={vi.fn()}
              onZoomImage={vi.fn()}
              onError={onError}
              onNotice={vi.fn()}
            />
          </div>
        </div>
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<ModalWrappedComposer />);
    });

    const getTextarea = () => container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input')!;
    const caretIdx = '离线检查@src/App'.length;
    await act(async () => {
      const ta = getTextarea();
      ta.focus();
      ta.setSelectionRange(caretIdx, caretIdx);
      ta.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true }));
    });

    // Offline banner + queued item coexist with @ popover
    expect(container.textContent).toContain('离线');
    expect(container.querySelector('.cc-composer-popover')).not.toBeNull();

    // Error-Recoverable: at 12/12 limit, clicking candidate preserves text & caret
    const fileRow = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-popover-row')).find((btn) =>
        btn.textContent?.includes('apps/web/src/App.tsx'),
      );
    expect(fileRow()).toBeTruthy();
    await act(async () => {
      fileRow()!.click();
    });
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('12/12'));
    expect(latestPrompt).toBe('离线检查@src/App，稍后继续');
    expect(getTextarea().selectionStart).toBe(caretIdx);

    // Removing 1 chip keeps the @ popover open so re-selecting immediately succeeds while preserving trailing text
    const removeBtn = container.querySelector<HTMLButtonElement>('.v3-ctx-chip-remove')!;
    await act(async () => {
      removeBtn.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      removeBtn.click();
    });
    expect(latestChips).toHaveLength(11);
    expect(fileRow()).toBeTruthy();
    await act(async () => {
      fileRow()!.click();
    });
    expect(latestPrompt).toBe('离线检查，稍后继续');
    expect(latestChips).toHaveLength(12);
    expect(latestChips.some((c) => c.value === 'apps/web/src/App.tsx')).toBe(true);
    expect(getTextarea().selectionStart).toBe(4);

    // Guarded/Disabled: IME 229 Escape is ignored; real Escape closes ONLY popover, keeps parent modal open, and returns focus to textarea
    await act(async () => {
      setPromptExternal('测试@src，后文');
    });
    await act(async () => {
      const ta = getTextarea();
      ta.focus();
      ta.setSelectionRange('测试@src'.length, '测试@src'.length);
      ta.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true }));
    });
    const popRow = container.querySelector<HTMLButtonElement>('.cc-composer-popover .cc-popover-row')!;
    expect(popRow).toBeTruthy();
    await act(async () => {
      popRow.focus();
      const imeEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      Object.defineProperty(imeEsc, 'keyCode', { value: 229 });
      popRow.dispatchEvent(imeEsc);
    });
    expect(container.querySelector('.cc-composer-popover')).not.toBeNull();
    expect(onModalClose).not.toHaveBeenCalled();

    await act(async () => {
      popRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('.cc-composer-popover')).toBeNull();
    expect(onModalClose).not.toHaveBeenCalled();
    expect(latestPrompt).toBe('测试@src，后文');
    expect(document.activeElement).toBe(getTextarea());

    // Second Escape (now popover is closed) closes the parent modal
    await act(async () => {
      getTextarea().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onModalClose).toHaveBeenCalledTimes(1);

    // Fullwidth `！` shell mode bypass stays bypassed instead of resetting
    await act(async () => {
      setPromptExternal('！git status');
    });
    expect(container.querySelector('.cc-shell-mode-banner')).not.toBeNull();
    const bypassBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-shell-mode-banner button')).find((b) =>
      b.textContent?.includes('按普通对话发送'),
    );
    expect(bypassBtn).toBeTruthy();
    await act(async () => {
      bypassBtn!.click();
    });
    expect(container.querySelector('.cc-shell-mode-banner')).toBeNull();

    await act(async () => root.unmount());
  });

  it('supports ArrowDown/ArrowUp + Enter selection after CJK/fullwidth punctuation across @, $, and / popovers', async () => {
    mockViewport(1440, false);
    vi.spyOn(skillsApi, 'list').mockResolvedValue({
      items: [
        { trigger: '/tdd', name: 'tdd', description: 'TDD workflow', source: 'project_skill' },
        { trigger: '/tdd-review', name: 'tdd-review', description: 'TDD review', source: 'project_skill' },
      ],
    });
    vi.spyOn(tasksApi, 'searchFiles').mockResolvedValue({ items: [] });

    const h = await mountControlledComposer({
      threadKey: 'task:t_kbd_cjk',
      initialPrompt: '请看（@src/A），然后修复',
      workspaceFiles: ['apps/web/src/App.tsx', 'apps/web/src/AppShell.tsx'],
    });

    const pressKey = async (key: string) => {
      await act(async () => {
        h.getTextarea().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      });
    };
    const activeRowText = () =>
      h.container.querySelector('.cc-composer-popover .cc-popover-row.active')?.textContent ?? '';

    // 1. `@` after fullwidth `（` + CJK text: ArrowDown/ArrowUp wrap selection and Enter writes chip + exact caret
    await h.setCaret('请看（@src/A'.length);
    expect(h.container.querySelector('[aria-label="检索工作区目录、文件与会话"]')).not.toBeNull();
    expect(activeRowText()).toContain('App.tsx');
    await pressKey('ArrowDown');
    expect(activeRowText()).toContain('AppShell.tsx');
    await pressKey('ArrowUp');
    expect(activeRowText()).toContain('App.tsx');
    await pressKey('ArrowUp');
    expect(activeRowText()).toContain('AppShell.tsx');
    await pressKey('Enter');
    expect(h.getPrompt()).toBe('请看（），然后修复');
    expect(h.getChips().some((c) => c.kind === 'file' && c.value === 'apps/web/src/AppShell.tsx')).toBe(true);
    expect(h.getTextarea().selectionStart).toBe(3);

    // 2. Fullwidth `＄` inside CJK brackets: ArrowDown/ArrowUp wrap and Enter inserts chosen skill without swallowing `」补全单测`
    await h.setPromptExternal('请用「＄td」补全单测');
    await h.setCaret('请用「＄td'.length);
    expect(h.container.querySelector('[aria-label="插入 Skill Chip"]')).not.toBeNull();
    expect(activeRowText()).toContain('$tdd');
    await pressKey('ArrowDown');
    expect(activeRowText()).toContain('$tdd-review');
    await pressKey('ArrowDown');
    expect(activeRowText()).toContain('$tdd');
    await pressKey('ArrowUp');
    expect(activeRowText()).toContain('$tdd-review');
    await pressKey('Enter');
    expect(h.getPrompt()).toBe('请用「」补全单测');
    expect(h.getChips().some((c) => c.kind === 'skill' && c.value === 'tdd-review')).toBe(true);
    expect(h.getTextarea().selectionStart).toBe(3);

    // 3. `/` before CJK comma: ArrowDown + Enter selects project skill and preserves `，补全单测`
    await h.setPromptExternal('/td，补全单测');
    await h.setCaret('/td'.length);
    expect(h.container.querySelector('[aria-label="斜杠命令与本地 Skills"]')).not.toBeNull();
    expect(activeRowText()).toContain('/tdd');
    await pressKey('ArrowDown');
    expect(activeRowText()).toContain('/tdd-review');
    await pressKey('Enter');
    expect(h.getPrompt()).toBe('，补全单测');
    expect(h.getChips().some((c) => c.kind === 'skill' && c.value === 'tdd-review')).toBe(true);
    expect(h.getTextarea().selectionStart).toBe(0);

    await act(async () => h.root.unmount());
  });

  it('debounces @ search 150ms under fake timers, degrades inline on remote failure, and recovers remote hits without losing draft', async () => {
    vi.useFakeTimers();
    mockViewport(375, true);
    vi.spyOn(skillsApi, 'list').mockResolvedValue({ items: [] });

    let rejectFirst!: (err: unknown) => void;
    const firstSearch = new Promise<{ items: never[] }>((_, reject) => {
      rejectFirst = reject;
    });
    const searchSpy = vi
      .spyOn(tasksApi, 'searchFiles')
      .mockImplementationOnce(() => firstSearch)
      .mockResolvedValueOnce({
        items: [{ path: 'packages/protocol/src/index.ts', isDir: false, score: 99 }],
      });

    const h = await mountControlledComposer({
      threadKey: 'task:t_at_debounce',
      initialPrompt: '请看（@src/Ap），然后修复',
      taskId: 't_at_debounce',
      workspaceFiles: ['apps/web/src/App.tsx'],
    });

    try {
      await h.setCaret('请看（@src/Ap'.length);
      const getPopover = () =>
        h.container.querySelector<HTMLElement>('[aria-label="检索工作区目录、文件与会话"]');
      expect(getPopover()).not.toBeNull();
      expect(getPopover()!.textContent).toContain('检索中…');
      expect(searchSpy).not.toHaveBeenCalled();

      // 0-150ms silent debounce lock: no premature search RPC
      await act(async () => {
        vi.advanceTimersByTime(149);
      });
      expect(searchSpy).not.toHaveBeenCalled();
      expect(getPopover()!.textContent).toContain('检索中…');

      // At 150ms the remote search fires once with exact mid-sentence query
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(searchSpy).toHaveBeenCalledTimes(1);
      expect(searchSpy).toHaveBeenCalledWith('t_at_debounce', 'src/Ap', 16);

      // Error-Recoverable: failure clears loader, renders inline degraded alert, keeps cached local file & draft
      await act(async () => {
        rejectFirst(new ApiError(0, 'Failed to fetch', undefined, { isNetwork: true }));
        await Promise.resolve();
      });
      expect(getPopover()!.textContent).not.toContain('检索中…');
      const alertEl = getPopover()!.querySelector('[role="alert"]');
      expect(alertEl).not.toBeNull();
      expect(alertEl!.textContent).toContain('网络连接中断，请检查网络状态后重试');
      expect(alertEl!.textContent).toContain('当前仅展示已缓存目录与会话');
      expect(getPopover()!.textContent).toContain('apps/web/src/App.tsx');
      expect(h.getPrompt()).toBe('请看（@src/Ap），然后修复');

      // Fallback cached row remains selectable via Enter and preserves trailing `），然后修复`
      await act(async () => {
        h.getTextarea().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await vi.advanceTimersByTimeAsync(32);
      });
      expect(h.getPrompt()).toBe('请看（），然后修复');
      expect(h.getChips().some((c) => c.kind === 'file' && c.value === 'apps/web/src/App.tsx')).toBe(true);
      expect(h.getTextarea().selectionStart).toBe(3);

      // Recovery: fresh query clears alert and shows remote hit once network responds
      await h.setPromptExternal('请看（@proto），继续');
      await h.setCaret('请看（@proto'.length);
      expect(getPopover()!.textContent).toContain('检索中…');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(searchSpy).toHaveBeenCalledTimes(2);
      expect(searchSpy).toHaveBeenLastCalledWith('t_at_debounce', 'proto', 16);
      expect(getPopover()!.querySelector('[role="alert"]')).toBeNull();
      expect(getPopover()!.textContent).toContain('packages/protocol/src/index.ts');
      expect(getPopover()!.textContent).not.toContain('检索中…');
    } finally {
      await act(async () => h.root.unmount());
      vi.useRealTimers();
    }
  });

  it('shows inline degraded skills affordance on catalog failure at 320px and recovers after one-tap rescan without losing draft', async () => {
    mockViewport(320, true);
    vi.spyOn(skillsApi, 'list').mockRejectedValue(new ApiError(503, 'Host offline'));
    const refreshSpy = vi.spyOn(skillsApi, 'refresh').mockResolvedValue({
      items: [{ trigger: '/tdd', name: 'tdd', description: 'TDD workflow', source: 'project_skill' }],
    });

    const h = await mountControlledComposer({
      threadKey: 'task:t_skills_degrade',
      initialPrompt: '请用「$td」补全单测',
      taskId: 't_skills_degrade',
    });
    await act(async () => {
      await Promise.resolve();
    });

    await h.setCaret('请用「$td'.length);
    const getDollarPopover = () => h.container.querySelector<HTMLElement>('[aria-label="插入 Skill Chip"]');
    expect(getDollarPopover()).not.toBeNull();
    expect(getDollarPopover()!.textContent).toContain('暂未加载本地 Skills（可点击右侧扫描宿主机技能目录）');
    expect(getDollarPopover()!.querySelectorAll('.cc-popover-row').length).toBe(0);
    expect(h.getPrompt()).toBe('请用「$td」补全单测');

    const scanBtn = Array.from(getDollarPopover()!.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('立即扫描 Skills'),
    )!;
    expect(scanBtn).toBeTruthy();
    await act(async () => {
      scanBtn.click();
      await Promise.resolve();
    });
    expect(refreshSpy).toHaveBeenCalledWith({ hostId: 'h_mac', projectId: 'p1', harness: 'codex' });
    expect(getDollarPopover()!.textContent).toContain('$tdd');
    expect(getDollarPopover()!.textContent).toContain('TDD workflow');

    // Recovered skill selection via Enter writes chip and preserves trailing `」补全单测` with caret 3
    await act(async () => {
      h.getTextarea().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(h.getPrompt()).toBe('请用「」补全单测');
    expect(h.getChips().some((c) => c.kind === 'skill' && c.value === 'tdd')).toBe(true);
    expect(h.getTextarea().selectionStart).toBe(3);

    await act(async () => h.root.unmount());
  });
});
