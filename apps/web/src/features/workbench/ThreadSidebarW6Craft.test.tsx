// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostItem, ProjectItem, TaskItem } from '../../lib/api';
import { getThemeColorMeta } from '../../lib/theme';
import { buildUnifiedSessions, type UnifiedSessionItem } from './sessionGrouping';
import { ThreadSidebar } from './ThreadSidebar';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW_ISO = '2026-12-30T12:00:00.000Z';

const HOST: HostItem = {
  id: 'h_mac',
  name: 'MAC-DEV',
  os: 'darwin',
  arch: 'arm64',
  version: '0.4.20',
  online: true,
  lastSeenAt: NOW_ISO,
  lastAckSeq: 1,
  metrics: {},
  clis: [{ kind: 'codex', installed: true, version: '0.171.0' }],
  cloneRoot: '~/githome',
  revokedAt: null,
  createdAt: NOW_ISO,
};

const PROJECT: ProjectItem = {
  id: 'prj_w6',
  hostId: 'h_mac',
  name: 'CC-AGENT W6',
  repoPath: '/Users/gordon/githome/CC-AGENT',
  defaultBranch: 'main',
  safeCommands: [],
  createdAt: NOW_ISO,
};

function makeTask(id: string, overrides: Partial<TaskItem> = {}): TaskItem {
  return {
    id,
    projectId: PROJECT.id,
    hostId: HOST.id,
    title: `会话 ${id}`,
    description: '',
    mode: 'worktree',
    harness: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    permissionLevel: 'auto_in_worktree',
    status: 'completed',
    lifecycleState: 'active',
    baseBranch: 'main',
    branchName: `agent/${id}`,
    worktreePath: `/tmp/wt-${id}`,
    queueOrder: 0,
    queuedOffline: false,
    createdAt: '2026-12-29T00:00:00.000Z',
    updatedAt: '2026-12-29T00:00:00.000Z',
    ...overrides,
  };
}

function renderSidebar(
  unifiedSessions: UnifiedSessionItem[],
  overrides: Partial<ComponentProps<typeof ThreadSidebar>> = {},
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const selectSpy = vi.fn();
  const pinSpy = vi.fn();
  const settleSpy = vi.fn();
  const restartSpy = vi.fn();
  act(() => {
    root.render(
      <ThreadSidebar
        collapsed={false}
        hosts={[HOST]}
        currentHost={HOST}
        projects={[PROJECT]}
        unifiedSessions={unifiedSessions}
        selection={{ kind: 'new', projectId: null }}
        onSelectSession={selectSpy}
        onTogglePin={pinSpy}
        onToggleSettle={settleSpy}
        onRestartThread={restartSpy}
        {...overrides}
      />,
    );
  });
  return { container, root, selectSpy, pinSpy, settleSpy, restartSpy };
}

describe('W6 sidebar project ordering, keyboard rows & six-theme CSS craft', () => {
  let roots: Root[] = [];

  beforeEach(() => {
    localStorage.clear();
    roots = [];
  });

  afterEach(() => {
    for (const root of roots) {
      act(() => root.unmount());
    }
    roots = [];
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  function mount(
    sessions: UnifiedSessionItem[],
    overrides: Partial<ComponentProps<typeof ThreadSidebar>> = {},
  ) {
    const result = renderSidebar(sessions, overrides);
    roots.push(result.root);
    return result;
  }

  it('pof_fdf02c876016: project view sorts pinned rows by pinOrder before running state and updatedAt', () => {
    localStorage.setItem('cc_sidebar_mode_v1', 'project');
    const tasks = [
      makeTask('pinned_late', {
        title: '置顶后位',
        pinnedAt: NOW_ISO,
        pinOrder: 2,
        updatedAt: '2026-12-29T01:00:00.000Z',
      }),
      makeTask('pinned_first', {
        title: '置顶首位',
        pinnedAt: NOW_ISO,
        pinOrder: 1,
        updatedAt: '2026-12-29T02:00:00.000Z',
      }),
      makeTask('running', {
        title: '运行中',
        status: 'running',
        updatedAt: '2026-12-29T09:00:00.000Z',
      }),
      makeTask('idle', { title: '最新空闲', updatedAt: '2026-12-29T08:00:00.000Z' }),
    ];
    const sessions = buildUnifiedSessions(tasks, [], [PROJECT]);
    const { container } = mount(sessions);

    const titles = () =>
      Array.from(container.querySelectorAll('.v3-rail-section .v3-thread-title')).map(
        (el) => el.textContent,
      );
    expect(titles()).toEqual(['置顶首位', '置顶后位', '运行中', '最新空闲']);

    // Pinning an idle row immediately promotes it into the pinned zone of its project group.
    const repinned = buildUnifiedSessions(
      tasks.map((task) =>
        task.id === 'idle' ? { ...task, pinnedAt: NOW_ISO, pinOrder: -1 } : task,
      ),
      [],
      [PROJECT],
    );
    act(() => {
      roots[0]!.render(
        <ThreadSidebar
          collapsed={false}
          hosts={[HOST]}
          currentHost={HOST}
          projects={[PROJECT]}
          unifiedSessions={repinned}
          selection={{ kind: 'new', projectId: null }}
          onSelectSession={vi.fn()}
          onTogglePin={vi.fn()}
          onToggleSettle={vi.fn()}
        />,
      );
    });
    expect(titles()).toEqual(['最新空闲', '置顶首位', '置顶后位', '运行中']);
  });

  it('pof_85a5fdfdaa3e: row Enter/Space selects while the explicit actions have independent targets', async () => {
    const task = makeTask('keyboard_task', {
      title: '键盘操作会话',
      status: 'failed',
      pinnedAt: NOW_ISO,
      pinOrder: 1,
    });
    const sessions = buildUnifiedSessions([task], [], [PROJECT]);
    const { container, selectSpy, pinSpy, settleSpy, restartSpy } = mount(sessions);
    const row = container.querySelector<HTMLElement>('.v3-thread-row');
    expect(row).toBeTruthy();
    const card = row!.parentElement!;
    act(() => card.querySelector<HTMLButtonElement>('.v3-thread-more-btn')!.click());
    const pinBtn = card.querySelector<HTMLButtonElement>('button[aria-label^="取消置顶会话"]');
    const settleBtn = card.querySelector<HTMLButtonElement>('button[aria-label^="结案会话"]');
    const restartBtn = card.querySelector<HTMLButtonElement>('.v3-restart-chip');
    expect(pinBtn).toBeTruthy();
    expect(settleBtn).toBeTruthy();
    expect(restartBtn).toBeTruthy();

    for (const [button, key] of [
      [pinBtn!, 'Enter'],
      [settleBtn!, ' '],
      [restartBtn!, 'Enter'],
    ] as const) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      act(() => {
        button.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(false);
    }
    expect(selectSpy).not.toHaveBeenCalled();

    await act(async () => {
      pinBtn!.click();
      settleBtn!.click();
      restartBtn!.click();
      await Promise.resolve();
    });
    expect(pinSpy).toHaveBeenCalledTimes(1);
    expect(settleSpy).toHaveBeenCalledTimes(1);
    expect(restartSpy).toHaveBeenCalledTimes(1);
    expect(selectSpy).not.toHaveBeenCalled();

    const rowEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    act(() => {
      row!.dispatchEvent(rowEnter);
    });
    expect(rowEnter.defaultPrevented).toBe(true);
    expect(selectSpy).toHaveBeenCalledWith({ kind: 'task', id: 'keyboard_task' });

    const rowSpace = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    act(() => {
      row!.dispatchEvent(rowSpace);
    });
    expect(selectSpy).toHaveBeenCalledTimes(2);
  });

  it('pof_8f3b71f7e85b: mobile drawer CTAs, close button, jump trigger, host chip & history retry meet 44px touch targets', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');

    expect(css).toMatch(/\.cc-sidebar-cta-row button\s*\{\s*min-height:\s*44px !important;/);
    expect(css).toMatch(
      /\.cc-sidebar-cta-row \.cc-sidebar-primary-cta\s*\{\s*height:\s*44px !important;\s*min-height:\s*44px !important;/,
    );
    expect(css).toMatch(
      /\.cc-sidebar-secondary-cta\s*\{[^}]*width:\s*auto !important;[^}]*min-width:\s*44px !important;[^}]*height:\s*44px !important;/s,
    );
    const railCss = fs.readFileSync(path.resolve(__dirname, '../../styles/session-rail.css'), 'utf8');
    expect(railCss).toMatch(/--session-hit:\s*var\(--hit-touch,\s*44px\)/);
    expect(railCss).toMatch(/--project-head-hit:\s*max\([^;]*var\(--session-hit\)\)/);
    expect(railCss).toMatch(
      /\.cc-sidebar-head-icon\s*\{[^}]*min-width:\s*var\(--project-head-hit\);[^}]*min-height:\s*var\(--project-head-hit\);/,
    );
    expect(railCss).toMatch(
      /\.cc-sidebar-filter-fields select\s*\{[^}]*min-height:\s*max\(34px, var\(--session-hit\)\);/,
    );
    expect(css).toMatch(/\.v5-host-chip\s*\{\s*min-height:\s*44px !important;\s*height:\s*44px !important;/);
    expect(css).not.toMatch(/\.v5-host-chip\s*\{\s*min-height:\s*34px !important;\s*height:\s*34px !important;/);
    expect(css).not.toMatch(/\.cc-sidebar-secondary-cta\s*\{\s*width:\s*38px !important;/);

    const closeBtnBlocks = Array.from(
      css.matchAll(/\.v5-rail-header-compact \.v4-brand-actions \.v4-rail-icon-btn\s*\{([^}]*)\}/gs),
    );
    expect(closeBtnBlocks.length).toBeGreaterThanOrEqual(1);
    for (const block of closeBtnBlocks) {
      expect(block[1]).toMatch(/width:\s*44px !important;/);
      expect(block[1]).toMatch(/height:\s*44px !important;/);
      expect(block[1]).not.toMatch(/\b34px\b/);
    }
  });

  it('pof_4ee4ca5aebcc: state controls use 6-theme semantic tokens instead of hardcoded rgba literals', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');

    expect(css).not.toContain('rgba(164, 59, 46');
    expect(css).not.toContain('rgba(239, 68, 68');
    expect(css).not.toContain('rgba(217, 119, 6');
    expect(css).not.toContain('var(--warn');
    expect(css).not.toContain('var(--ok');
    expect(css).not.toContain('var(--err');
    expect(css).not.toContain('var(--redborder');

    expect(css).toMatch(
      /\.v5-host-chip\.offline\s*\{[^}]*border-color:\s*var\(--redline\);[^}]*background:\s*var\(--redwash\);[^}]*color:\s*var\(--red\);/s,
    );
    expect(css).toMatch(
      /\.v5-quota-warn-strip\s*\{[^}]*border:\s*1px solid var\(--amberline\);[^}]*background:\s*var\(--amberwash\);/s,
    );
    expect(css).toMatch(
      /\.v5-quota-warn-strip\.is-danger\s*\{[^}]*border-color:\s*var\(--redline\);[^}]*background:\s*var\(--redwash\);/s,
    );
    expect(css).toMatch(
      /\.cc-composer-feedback-strip\.is-error\s*\{[^}]*background:\s*var\(--redwash\);[^}]*border-color:\s*var\(--redline\);[^}]*color:\s*var\(--red\);/s,
    );
    expect(css).toMatch(
      /\.v5-composer-icon-cta\.danger\s*\{[^}]*background:\s*var\(--redwash\);[^}]*border-color:\s*var\(--redline\);[^}]*color:\s*var\(--red\);/s,
    );
    expect(css).toMatch(
      /\.cc-composer-state-pill\.is-recording\s*\{[^}]*background:\s*var\(--redwash\) !important;[^}]*border-color:\s*var\(--redline\) !important;[^}]*color:\s*var\(--red\) !important;/s,
    );
    expect(css).toMatch(
      /\.v5-mobile-attention-strip\s*\{[^}]*border:\s*1px solid var\(--redline\);[^}]*border-left:\s*3px solid var\(--red\);[^}]*background:\s*var\(--redwash\);/s,
    );
    expect(css).toMatch(
      /\.v3-question-secret-tag\s*\{[^}]*background:\s*var\(--amberwash\);[^}]*border:\s*1px solid var\(--amberline\);[^}]*color:\s*var\(--amber\);/s,
    );
    expect(css).toMatch(
      /\.v3-working-tps\.is-streaming\s*\{[^}]*border-color:\s*color-mix\(in srgb, var\(--green\) 32%, transparent\);/s,
    );
    expect(css).toMatch(
      /\.v3-tps-pill-btn\.is-streaming\s*\{\s*border-color:\s*color-mix\(in srgb, var\(--green\) 34%, transparent\);/,
    );
    expect(css).toMatch(/\.v5-menu-host-pip\s*\{[^}]*background:\s*var\(--green\);/s);
    expect(css).toMatch(/\.v3-goal-hud-pill\.is-blocked\s*\{[^}]*color:\s*var\(--amber\);/s);
    expect(css).toMatch(/\.v3-goal-hud-pill\.is-completed\s*\{[^}]*color:\s*var\(--green\);/s);
  });

  it('pof_b6447640de0d: every theme.css :hover rule is gated behind @media (hover: hover)', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');
    const clean = css.replace(/\/\*[\s\S]*?\*\//g, (m) => ' '.repeat(m.length));

    const rules: Array<{ selector: string; media: string | null }> = [];
    const parse = (start: number, end: number, parentMedia: string | null) => {
      let i = start;
      while (i < end) {
        while (i < end && /\s/.test(clean[i]!)) i++;
        if (i >= end) break;
        if (clean[i] === '@') {
          const atStart = i;
          while (i < end && clean[i] !== '{' && clean[i] !== ';') i++;
          const header = clean.slice(atStart, i).trim().replace(/\s+/g, ' ');
          if (clean[i] === ';') {
            i++;
            continue;
          }
          const bodyStart = i + 1;
          let depth = 1;
          let q: string | null = null;
          let j = i + 1;
          while (j < end && depth > 0) {
            const ch = clean[j]!;
            if (q) {
              if (ch === q && clean[j - 1] !== '\\') q = null;
            } else if (ch === '"' || ch === "'") q = ch;
            else if (ch === '{') depth++;
            else if (ch === '}') depth--;
            j++;
          }
          if (/^@media\b/i.test(header) || /^@supports\b/i.test(header)) {
            const cond = /^@media\b/i.test(header) ? header.replace(/^@media\s*/i, '').trim() : header;
            const combined = parentMedia ? `${parentMedia} and ${cond}` : cond;
            parse(bodyStart, j - 1, combined);
          }
          i = j;
        } else {
          const selStart = i;
          let q: string | null = null;
          while (i < end && (q || clean[i] !== '{')) {
            const ch = clean[i]!;
            if (q) {
              if (ch === q && clean[i - 1] !== '\\') q = null;
            } else if (ch === '"' || ch === "'") q = ch;
            i++;
          }
          if (i >= end) break;
          const selector = clean.slice(selStart, i).trim().replace(/\s+/g, ' ');
          let depth = 1;
          q = null;
          let j = i + 1;
          while (j < end && depth > 0) {
            const ch = clean[j]!;
            if (q) {
              if (ch === q && clean[j - 1] !== '\\') q = null;
            } else if (ch === '"' || ch === "'") q = ch;
            else if (ch === '{') depth++;
            else if (ch === '}') depth--;
            j++;
          }
          rules.push({ selector, media: parentMedia });
          i = j;
        }
      }
    };
    parse(0, clean.length, null);

    // Exclude `:not(:hover)` negations and explicit coarse-pointer sticky-hover neutralization rules (`hover: none` / `pointer: coarse`).
    const hoverRules = rules.filter(
      (rule) => /:hover\b/.test(rule.selector.replace(/:not\([^)]*\)/g, '')),
    );
    expect(hoverRules.length).toBeGreaterThanOrEqual(190);
    const unwrapped = hoverRules.filter(
      (rule) => !(rule.media && /(?:hover:\s*(?:hover|none)|pointer:\s*coarse)/.test(rule.media)),
    );
    expect(unwrapped).toHaveLength(0);

    expect(css).toMatch(/@media \(hover: hover\) \{\s*\.cc-sidebar-primary-cta:hover \{/);
    expect(css).toMatch(/@media \(hover: hover\) \{\s*\.cc-sidebar-secondary-cta:hover \{/);
    expect(css).toMatch(/@media \(hover: hover\) \{\s*\.v3-history-btn:hover \{/);
    expect(css).toMatch(/@media \(hover: hover\) \{\s*\.v5-host-chip:hover \{/);
  });

  it('pof_6e45368c7a85: classic-dark defines warm --bg and matching browser theme-color', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');
    const block = css.match(/:root\[data-theme='dark'\]\[data-theme-preset='classic'\]\s*\{([^}]*)\}/s);
    expect(block).toBeTruthy();
    expect(block![1]).toMatch(/--bg:\s*#14120f;/);
    expect(block![1]).not.toContain('#15181f');
    expect(getThemeColorMeta('dark', 'classic')).toBe('#14120f');
    expect(getThemeColorMeta('dark', 'classic')).not.toBe('#111318');
  });

  it('pof_8c06487ed91e: history error text wraps safely at 320px and retry CTA meets touch height', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');

    expect(css).toMatch(
      /\.v3-history-bar\s*\{[^}]*flex-wrap:\s*wrap;[^}]*max-width:\s*100%;[^}]*min-width:\s*0;/s,
    );
    expect(css).toMatch(
      /\.v3-history-bar\.is-error > span\s*\{[^}]*flex:\s*1 1 140px;[^}]*min-width:\s*0;[^}]*max-width:\s*100%;[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;[^}]*word-break:\s*break-word;/s,
    );
    expect(css).toMatch(
      /\.v3-history-btn\s*\{[^}]*flex-shrink:\s*0;[^}]*min-height:\s*32px;[^}]*max-width:\s*100%;[^}]*white-space:\s*nowrap;/s,
    );
    expect(css).toMatch(/\.v5-host-chip,\s*\.v3-history-btn,\s*\.v3-thread-action-btn/);
    expect(css).toMatch(
      /\.v3-history-btn\s*\{\s*min-height:\s*44px !important;\s*padding:\s*8px 14px !important;/,
    );
  });
});
