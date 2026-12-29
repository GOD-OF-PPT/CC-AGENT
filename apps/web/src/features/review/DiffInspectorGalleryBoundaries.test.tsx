// @vitest-environment jsdom
import type { GitDiffFile } from '@cc-agent/protocol';
import fs from 'node:fs';
import path from 'node:path';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  projectsApi,
  tasksApi,
  type DiffCommentItem,
  type ProjectItem,
  type TaskDetailResponse,
  type TaskItem,
  type ThreadCheckpointItem,
} from '../../lib/api';
import { DesignGalleryView } from '../artifacts/DesignGalleryView';
import {
  RightInspectorDock,
  type InspectorTab,
  type InspectorTarget,
} from '../workbench/RightInspectorDock';
import { DiffReviewView } from './DiffReviewView';

const NOW_ISO = '2026-12-28T12:00:00.000Z';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const THEME_CSS_PATH = path.resolve(process.cwd(), 'src/styles/theme.css');

function readThemeCss(): string {
  return fs.readFileSync(THEME_CSS_PATH, 'utf8');
}

function extractMediaBlocks(css: string, headerSubstring: string): string[] {
  const blocks: string[] = [];
  let idx = 0;
  while (idx < css.length) {
    const start = css.indexOf(headerSubstring, idx);
    if (start < 0) break;
    const openBrace = css.indexOf('{', start);
    if (openBrace < 0) break;
    let depth = 1;
    let pos = openBrace + 1;
    while (pos < css.length && depth > 0) {
      const ch = css[pos];
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      pos += 1;
    }
    blocks.push(css.slice(start, pos));
    idx = pos;
  }
  return blocks;
}

function createDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mockViewport(width: number, pointer: 'fine' | 'coarse', height = 844): () => void {
  const origWidthDesc = Object.getOwnPropertyDescriptor(window, 'innerWidth');
  const origHeightDesc = Object.getOwnPropertyDescriptor(window, 'innerHeight');
  const origMatchMediaDesc = Object.getOwnPropertyDescriptor(window, 'matchMedia');

  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, 'innerHeight', {
    configurable: true,
    writable: true,
    value: height,
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => {
      const maxWidthMatch = query.match(/max-width:\s*(\d+)px/);
      let matches: boolean;
      if (maxWidthMatch) {
        matches = width <= Number(maxWidthMatch[1]);
      } else if (pointer === 'fine') {
        matches = query.includes('pointer: fine') || query.includes('hover: hover');
      } else {
        matches = query.includes('pointer: coarse') || query.includes('hover: none');
      }
      return {
        matches,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      };
    },
  });

  return () => {
    if (origWidthDesc) Object.defineProperty(window, 'innerWidth', origWidthDesc);
    if (origHeightDesc) Object.defineProperty(window, 'innerHeight', origHeightDesc);
    if (origMatchMediaDesc) Object.defineProperty(window, 'matchMedia', origMatchMediaDesc);
  };
}

function setInputValue(el: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function setTextareaValue(el: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function findBtn(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
    b.textContent?.includes(text),
  );
}

async function flushMicrotasks(turns = 4) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function makeProject(overrides: Partial<ProjectItem> = {}): ProjectItem {
  return {
    id: 'prj_r9',
    hostId: 'host_r9',
    name: 'cc-agent',
    repoPath: '/Users/dev/cc-agent',
    defaultBranch: 'main',
    safeCommands: [],
    createdAt: NOW_ISO,
    ...overrides,
  };
}

function makeTask(overrides: Partial<TaskItem> = {}): TaskItem {
  return {
    id: 'task_r9_1',
    hostId: 'host_r9',
    projectId: 'prj_r9',
    parentTaskId: null,
    role: 'implementer',
    title: 'Round 9 Diff & Inspector Boundary Audit',
    description: 'Initial objective',
    harness: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    mode: 'worktree',
    worktreePath: '/Users/dev/wt-r9',
    branchName: 'feat/r9-audit',
    baseBranch: 'main',
    permissionLevel: 'auto_in_worktree',
    status: 'review',
    queueOrder: 0,
    queuedOffline: false,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makeDetail(
  task: TaskItem,
  overrides: Partial<TaskDetailResponse> = {},
): TaskDetailResponse {
  return {
    task,
    sessions: [],
    events: [],
    approvals: [],
    artifacts: [],
    comments: [],
    switches: [],
    checkpoints: [],
    ...overrides,
  };
}

function makeCheckpoint(overrides: Partial<ThreadCheckpointItem> = {}): ThreadCheckpointItem {
  return {
    id: 'ck_r9_1',
    taskId: 'task_r9_1',
    sessionId: 'ses_r9_1',
    turnSeq: 1,
    refName: 'refs/cc-agent/checkpoints/task_r9_1/1',
    baseCommit: 'abc1234',
    status: 'captured',
    label: '实现边界修复',
    authoredFiles: ['src/alpha.ts'],
    additions: 3,
    deletions: 1,
    createdAt: NOW_ISO,
    ...overrides,
  };
}

const SAMPLE_DIFF_FILES: GitDiffFile[] = [
  {
    path: 'src/alpha.ts',
    status: 'modified',
    additions: 2,
    deletions: 1,
    lines: [
      { kind: 'context', oldLine: 1, newLine: 1, text: 'export const alpha = 1;' },
      { kind: 'del', oldLine: 2, newLine: 0, text: 'export const legacy = false;' },
      { kind: 'add', oldLine: 0, newLine: 2, text: 'export const modern = true;' },
      { kind: 'add', oldLine: 0, newLine: 3, text: 'export const ready = true;' },
    ],
  },
  {
    path: 'src/beta.ts',
    status: 'modified',
    additions: 1,
    deletions: 0,
    lines: [{ kind: 'add', oldLine: 0, newLine: 1, text: 'export const beta = true;' }],
  },
];

const SAMPLE_COMMENTS: DiffCommentItem[] = [
  {
    id: 'cmt_r9_1',
    taskId: 'task_r9_1',
    filePath: 'src/alpha.ts',
    lineNumber: 2,
    side: 'new',
    body: '请补充空值守卫',
    sentToAgent: false,
    resolvedAt: null,
    createdAt: NOW_ISO,
  },
];

const SAMPLE_IMAGE_ARTIFACTS: TaskDetailResponse['artifacts'] = [
  {
    id: 'art_img_1',
    kind: 'image',
    title: '方案甲暗色面板',
    filePath: 'design/a.png',
    mimeType: 'image/png',
    contentText: '极简暗色栅格方案 A',
    metaJson: { dataBase64: 'iVBORw0KGgo=', prompt: '极简暗色栅格方案 A', status: 'candidate' },
    createdAt: NOW_ISO,
  },
  {
    id: 'art_img_2',
    kind: 'image',
    title: '方案乙浅色面板',
    filePath: 'design/b.png',
    mimeType: 'image/png',
    contentText: '清透浅色栅格方案 B',
    metaJson: { dataBase64: 'iVBORw0KGgo=', prompt: '清透浅色栅格方案 B', status: 'candidate' },
    createdAt: NOW_ISO,
  },
];

describe('Round 9 DiffReviewView, RightInspectorDock & DesignGalleryView Boundary Regressions', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let restoreViewport: (() => void) | null = null;

  function mountContainer(): Root {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    return root;
  }

  beforeEach(() => {
    restoreViewport = mockViewport(1280, 'fine', 900);
    document.body.innerHTML = '';
    document.body.className = '';
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    vi.restoreAllMocks();
    vi.useRealTimers();
    restoreViewport?.();
    restoreViewport = null;
    document.body.innerHTML = '';
    document.body.className = '';
  });

  /* ── WS1: DiffReviewView Split Range Highlight, Sticky Direct Children & Touch CSS ── */

  describe('WS1: DiffReviewView split highlight, direct sticky children & touch CSS contracts', () => {
    it('renders unified rows, comment cards, and inline draft cards as direct children of .cc-diff-table (B2) and applies side-matched v3-diff-row-selected in split diff', async () => {
      vi.spyOn(tasksApi, 'diff').mockResolvedValue({
        files: SAMPLE_DIFF_FILES,
        totalAdditions: 3,
        totalDeletions: 1,
      });

      const r = mountContainer();
      await act(async () => {
        r.render(
          <DiffReviewView
            task={makeTask()}
            comments={SAMPLE_COMMENTS}
            onRefresh={vi.fn(async () => {})}
          />,
        );
        await flushMicrotasks();
      });

      // Unified mode: rows, comment cards, and draft card must be DIRECT children of .cc-diff-table (no wrapper <div>)
      const unifiedTable = container.querySelector<HTMLDivElement>('.cc-diff-table')!;
      expect(unifiedTable).toBeTruthy();
      expect(unifiedTable.classList.contains('is-split')).toBe(false);

      act(() => {
        container.querySelector<HTMLButtonElement>('button[aria-label="在第 2 行添加批注"]')!.click();
      });

      const directChildren = Array.from(unifiedTable.children);
      expect(directChildren.some((el) => el.classList.contains('cc-diff-row'))).toBe(true);
      expect(directChildren.some((el) => el.classList.contains('v3-inline-draft-card'))).toBe(true);
      expect(directChildren.some((el) => el.classList.contains('cc-comment-card'))).toBe(true);
      expect(
        unifiedTable.querySelector('.v3-inline-draft-card')?.parentElement,
      ).toBe(unifiedTable);
      expect(
        unifiedTable.querySelector('.cc-comment-card')?.parentElement,
      ).toBe(unifiedTable);

      // Switch to Split diff mode
      act(() => {
        findBtn(container, '分栏')!.click();
      });
      const splitTable = container.querySelector<HTMLDivElement>('.cc-diff-table.is-split')!;
      expect(splitTable).toBeTruthy();

      // Click right-side new line 1 then Shift+Click right-side new line 3 -> range 1..3 selected on right side only
      const rightBtnL1 = splitTable.querySelector<HTMLButtonElement>(
        'button[aria-label="在第 1 行添加评论"]',
      )!;
      const rightBtnL3 = splitTable.querySelector<HTMLButtonElement>(
        'button[aria-label="在第 3 行添加评论"]',
      )!;
      act(() => {
        rightBtnL1.click();
      });
      act(() => {
        rightBtnL3.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
      });

      const pairs = Array.from(splitTable.querySelectorAll('.cc-diff-split-pair'));
      const leftSelected = pairs
        .map((p) => p.children[0]?.querySelector('.cc-diff-row.v3-diff-row-selected'))
        .filter(Boolean);
      const rightSelected = pairs
        .map((p) => p.children[1]?.querySelector('.cc-diff-row.v3-diff-row-selected'))
        .filter(Boolean);
      expect(leftSelected).toHaveLength(0);
      expect(rightSelected).toHaveLength(3);

      // Select left-side old line 2 -> only matching old-side row gets v3-diff-row-selected
      const leftBtnL2 = splitTable.querySelector<HTMLButtonElement>(
        'button[aria-label="在旧第 2 行添加评论"]',
      )!;
      act(() => {
        leftBtnL2.click();
      });
      const leftSelectedOld = pairs
        .map((p) => p.children[0]?.querySelector('.cc-diff-row.v3-diff-row-selected'))
        .filter(Boolean);
      const rightSelectedOld = pairs
        .map((p) => p.children[1]?.querySelector('.cc-diff-row.v3-diff-row-selected'))
        .filter(Boolean);
      expect(leftSelectedOld).toHaveLength(1);
      expect(rightSelectedOld).toHaveLength(0);
    });

    it('enforces touch CSS contracts: visible coarse .cc-diff-cmt-btn with -4px hit-area, keyboard-open static footer, and coarse horizontal diff scroll', () => {
      const css = readThemeCss();

      const coarseBlocks = extractMediaBlocks(css, '@media (hover: none), (pointer: coarse)');
      expect(coarseBlocks.length).toBeGreaterThan(0);
      const touchDiffBlock = coarseBlocks.find((b) => b.includes('.cc-diff-cmt-btn'));
      expect(touchDiffBlock).toBeTruthy();

      // .cc-diff-cmt-btn must stay visible (inline-flex, sticky) and NOT display: none on coarse pointers
      const cmtBtnMatch = touchDiffBlock!.match(/\.cc-diff-cmt-btn\s*\{[^}]+\}/);
      expect(cmtBtnMatch).toBeTruthy();
      expect(cmtBtnMatch![0]).toContain('display: inline-flex;');
      expect(cmtBtnMatch![0]).not.toMatch(/display:\s*none/);
      // Verify no coarse block hides .cc-diff-cmt-btn
      for (const block of coarseBlocks) {
        const m = block.match(/\.cc-diff-cmt-btn\s*\{[^}]+\}/);
        if (m) expect(m[0]).not.toMatch(/display:\s*none/);
      }

      // Non-overlapping -4px vertical hit-area expansion paired with .cc-diff-row { padding: 5px 8px }
      const cmtAfterMatch = touchDiffBlock!.match(/\.cc-diff-cmt-btn::after\s*\{[^}]+\}/);
      expect(cmtAfterMatch).toBeTruthy();
      expect(cmtAfterMatch![0]).toContain('inset: -4px -5px;');

      const diffRowMatch = touchDiffBlock!.match(/\.cc-diff-row\s*\{[^}]+\}/);
      expect(diffRowMatch).toBeTruthy();
      expect(diffRowMatch![0]).toContain('padding: 5px 8px;');

      // Keyboard open unsticks diff footer bar
      expect(css).toMatch(/html\[data-kb-open='1'\]\s+\.cc-diff-footer-bar\s*\{[^}]*position:\s*static;/);

      // Horizontal diff scroll + sticky inline cards cover coarse-pointer viewports (not just <=768px)
      const diffScrollBlocks = extractMediaBlocks(
        css,
        '@media (max-width: 768px), (hover: none), (pointer: coarse)',
      );
      const diffScrollBlock = diffScrollBlocks.find((b) =>
        b.includes('.cc-diff-review-root .cc-diff-table'),
      );
      expect(diffScrollBlock).toBeTruthy();
      expect(diffScrollBlock!).toContain('overflow-x: auto;');
      expect(diffScrollBlock!).toContain('.cc-diff-review-root .cc-diff-table.is-split .cc-diff-split-cell');
      expect(diffScrollBlock!).toContain('.cc-diff-review-root .v3-inline-draft-card');
      expect(diffScrollBlock!).toContain('position: sticky;');
    });
  });

  /* ── WS2 + B1 + B4: RightInspectorDock Escape Arbitration & Unsaved Draft Guard ── */

  describe('WS2 + B1 + B4: RightInspectorDock Escape arbitration, ghost Escape prevention & unsaved draft guard', () => {
    function renderDock(
      r: Root,
      overrides: {
        activeTab?: InspectorTab;
        hidden?: boolean;
        rewindDrawerRequestSeq?: number;
        dockWide?: boolean;
        target?: InspectorTarget;
        checkpoints?: ThreadCheckpointItem[];
        onTabChange?: (tab: InspectorTab) => void;
      } = {},
    ) {
      const task = makeTask();
      const project = makeProject();
      const detail = makeDetail(task, {
        checkpoints: overrides.checkpoints ?? [makeCheckpoint()],
      });
      r.render(
        <RightInspectorDock
          activeTab={overrides.activeTab ?? 'diff'}
          onTabChange={overrides.onTabChange ?? vi.fn()}
          onCollapse={vi.fn()}
          hidden={overrides.hidden ?? false}
          dockWide={overrides.dockWide ?? false}
          rewindDrawerRequestSeq={overrides.rewindDrawerRequestSeq ?? 0}
          target={overrides.target ?? { kind: 'task', task, detail, project }}
          hosts={[]}
          selectedHostId="host_r9"
          tasks={[task]}
          ws={null}
          theme="dark"
          onSelectHost={vi.fn()}
          onRefreshDetail={vi.fn(async () => {})}
          onOpenFullDiff={vi.fn()}
          onSelectTask={vi.fn()}
        />,
      );
    }

    it('yields Escape to higher blocking overlays and focused sibling [data-escape-trap="true"], and closes idle gitMenu/confirmRewind on overlay focusin', async () => {
      vi.spyOn(tasksApi, 'diff').mockResolvedValue({
        files: SAMPLE_DIFF_FILES,
        totalAdditions: 3,
        totalDeletions: 1,
      });

      const r = mountContainer();
      await act(async () => {
        renderDock(r, { activeTab: 'diff', rewindDrawerRequestSeq: 0 });
        await flushMicrotasks();
      });
      await act(async () => {
        renderDock(r, { activeTab: 'diff', rewindDrawerRequestSeq: 1 });
        await flushMicrotasks();
      });

      // Open Git menu
      const gitBtn = container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
      act(() => gitBtn.click());
      expect(container.querySelector('.v3-diff-git-popover')).toBeTruthy();

      // Higher .v3-modal-backdrop blocks Escape from closing gitMenuOpen
      const modalBackdrop = document.createElement('div');
      modalBackdrop.className = 'v3-modal-backdrop';
      const modalInput = document.createElement('input');
      modalBackdrop.appendChild(modalInput);
      document.body.appendChild(modalBackdrop);

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(container.querySelector('.v3-diff-git-popover')).toBeTruthy();

      // Switch backdrop to .cc-feedback-backdrop -> still blocks Escape
      modalBackdrop.className = 'cc-feedback-backdrop';
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(container.querySelector('.v3-diff-git-popover')).toBeTruthy();

      // focusin inside blocking overlay closes idle gitMenuOpen
      act(() => {
        modalInput.focus();
      });
      expect(container.querySelector('.v3-diff-git-popover')).toBeNull();
      modalBackdrop.remove();

      // Open confirmRewindTarget inside Rewind drawer
      const rewindBtn = container.querySelector<HTMLButtonElement>('.v3-rewind-trigger-btn')!;
      act(() => rewindBtn.click());
      expect(container.querySelector('.v3-rewind-confirm')).toBeTruthy();

      // Higher .v3-modal-backdrop blocks Escape on confirmRewindTarget; focusin closes idle confirmRewindTarget
      const backdrop2 = document.createElement('div');
      backdrop2.className = 'v3-modal-backdrop';
      const backdrop2Btn = document.createElement('button');
      backdrop2.appendChild(backdrop2Btn);
      document.body.appendChild(backdrop2);

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(container.querySelector('.v3-rewind-confirm')).toBeTruthy();

      act(() => {
        backdrop2Btn.focus();
      });
      expect(container.querySelector('.v3-rewind-confirm')).toBeNull();
      backdrop2.remove();

      // Focused sibling [data-escape-trap="true"] blocks Escape across draftRange, confirmRewindTarget, and gitMenuOpen
      const siblingTrap = document.createElement('div');
      siblingTrap.setAttribute('data-escape-trap', 'true');
      const siblingInput = document.createElement('input');
      siblingTrap.appendChild(siblingInput);
      document.body.appendChild(siblingTrap);

      // 1) draftRange yields to focused sibling escape trap
      act(() => {
        container.querySelector<HTMLButtonElement>('button[aria-label="在 src/alpha.ts 第 2 行添加批注"]')!.click();
      });
      expect(container.querySelector('.v3-diff-draft-box')).toBeTruthy();
      act(() => {
        siblingInput.focus();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(container.querySelector('.v3-diff-draft-box')).toBeTruthy();

      // 2) confirmRewindTarget yields to focused sibling escape trap
      act(() => rewindBtn.click());
      expect(container.querySelector('.v3-rewind-confirm')).toBeTruthy();
      act(() => {
        siblingInput.focus();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(container.querySelector('.v3-rewind-confirm')).toBeTruthy();

      // 3) gitMenuOpen yields to focused sibling escape trap
      act(() => gitBtn.click());
      expect(container.querySelector('.v3-diff-git-popover')).toBeTruthy();
      act(() => {
        siblingInput.focus();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(container.querySelector('.v3-diff-git-popover')).toBeTruthy();

      // Remove sibling trap & verify Escape dismisses gitMenuOpen cleanly
      siblingTrap.remove();
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(container.querySelector('.v3-diff-git-popover')).toBeNull();
    });

    it('B1: auto-clears gitMenuOpen and idle confirmRewindTarget when switching tab away from diff, setting hidden=true, or closing Rewind drawer (!rewindOpen)', async () => {
      vi.spyOn(tasksApi, 'diff').mockResolvedValue({
        files: SAMPLE_DIFF_FILES,
        totalAdditions: 3,
        totalDeletions: 1,
      });
      vi.spyOn(tasksApi, 'files').mockResolvedValue({
        items: [],
      });

      const r = mountContainer();
      await act(async () => {
        renderDock(r, { activeTab: 'diff', rewindDrawerRequestSeq: 0 });
        await flushMicrotasks();
      });
      await act(async () => {
        renderDock(r, { activeTab: 'diff', rewindDrawerRequestSeq: 1 });
        await flushMicrotasks();
      });

      // Open gitMenuOpen, then switch activeTab to 'files' -> auto-cleared & no ghost Escape swallow
      act(() => {
        container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click();
      });
      expect(container.querySelector('.v3-diff-git-popover')).toBeTruthy();

      await act(async () => {
        renderDock(r, { activeTab: 'files', rewindDrawerRequestSeq: 1 });
        await flushMicrotasks();
      });
      const escWhileFiles = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      act(() => {
        window.dispatchEvent(escWhileFiles);
      });
      expect(escWhileFiles.defaultPrevented).toBe(false);

      await act(async () => {
        renderDock(r, { activeTab: 'diff', rewindDrawerRequestSeq: 1 });
        await flushMicrotasks();
      });
      expect(container.querySelector('.v3-diff-git-popover')).toBeNull();

      // Open gitMenuOpen, then set hidden={true} -> auto-cleared & no ghost Escape swallow
      act(() => {
        container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click();
      });
      expect(container.querySelector('.v3-diff-git-popover')).toBeTruthy();
      act(() => {
        renderDock(r, { activeTab: 'diff', hidden: true, rewindDrawerRequestSeq: 1 });
      });
      const escWhileHidden = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      act(() => {
        window.dispatchEvent(escWhileHidden);
      });
      expect(escWhileHidden.defaultPrevented).toBe(false);

      act(() => {
        renderDock(r, { activeTab: 'diff', hidden: false, rewindDrawerRequestSeq: 1 });
      });
      expect(container.querySelector('.v3-diff-git-popover')).toBeNull();

      // Open confirmRewindTarget, then close Rewind drawer (!rewindOpen) -> clears idle confirmRewindTarget (B1)
      act(() => {
        container.querySelector<HTMLButtonElement>('.v3-rewind-trigger-btn')!.click();
      });
      expect(container.querySelector('.v3-rewind-confirm')).toBeTruthy();
      const closeRewindBtn = findBtn(container.querySelector('.v3-rewind-panel')!, '收起')!;
      act(() => closeRewindBtn.click());
      expect(container.querySelector('.v3-rewind-panel')).toBeNull();

      const escAfterCloseRewind = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        window.dispatchEvent(escAfterCloseRewind);
      });
      expect(escAfterCloseRewind.defaultPrevented).toBe(false);

      // Reopen Rewind drawer -> confirm panel must NOT reappear as stale state
      act(() => {
        container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click();
      });
      act(() => {
        findBtn(container.querySelector('.v3-diff-git-popover')!, '检查点与回退')!.click();
      });
      expect(container.querySelector('.v3-rewind-panel')).toBeTruthy();
      expect(container.querySelector('.v3-rewind-confirm')).toBeNull();
    });

    it('B4: clears empty draftRange immediately on collapse/mark-viewed (no ghost Escape), guards non-empty draftCommentBody with two-step draftCancelConfirm across collapse/viewed/cancel/line-switch, disarms on typing, and ignores line clicks with active text selection', async () => {
      vi.spyOn(tasksApi, 'diff').mockResolvedValue({
        files: SAMPLE_DIFF_FILES,
        totalAdditions: 3,
        totalDeletions: 1,
      });

      const r = mountContainer();
      await act(async () => {
        renderDock(r, { activeTab: 'diff' });
        await flushMicrotasks();
      });

      const alphaCard = () => container.querySelectorAll<HTMLDivElement>('.v3-diff-file-card')[0]!;
      const collapseToggle = () => alphaCard().querySelector<HTMLButtonElement>('.v3-diff-file-toggle')!;
      const viewedToggle = () => alphaCard().querySelector<HTMLButtonElement>('.v3-diff-viewed-btn')!;

      // 1) Empty draftCommentBody + collapse clears draftRange immediately (no ghost Escape swallow)
      act(() => {
        alphaCard().querySelector<HTMLButtonElement>('button[aria-label="在 src/alpha.ts 第 1 行添加批注"]')!.click();
      });
      expect(container.querySelector('.v3-diff-draft-box')).toBeTruthy();
      act(() => collapseToggle().click());
      expect(collapseToggle().getAttribute('aria-expanded')).toBe('false');
      expect(container.querySelector('.v3-diff-draft-box')).toBeNull();

      const escAfterCollapse = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      act(() => window.dispatchEvent(escAfterCollapse));
      expect(escAfterCollapse.defaultPrevented).toBe(false);

      // Expand -> empty draftCommentBody + mark viewed clears draftRange immediately
      act(() => collapseToggle().click());
      expect(container.querySelector('.v3-diff-draft-box')).toBeNull();
      act(() => {
        alphaCard().querySelector<HTMLButtonElement>('button[aria-label="在 src/alpha.ts 第 1 行添加批注"]')!.click();
      });
      expect(container.querySelector('.v3-diff-draft-box')).toBeTruthy();
      act(() => viewedToggle().click());
      expect(viewedToggle().getAttribute('aria-pressed')).toBe('true');
      expect(container.querySelector('.v3-diff-draft-box')).toBeNull();
      const escAfterViewed = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      act(() => window.dispatchEvent(escAfterViewed));
      expect(escAfterViewed.defaultPrevented).toBe(false);

      // Unmark viewed so file is expanded again
      act(() => viewedToggle().click());

      // 2) Non-empty draftCommentBody arms draftCancelConfirm instead of silently wiping typed text
      act(() => {
        alphaCard().querySelector<HTMLButtonElement>('button[aria-label="在 src/alpha.ts 第 1 行添加批注"]')!.click();
      });
      const draftInput = () =>
        container.querySelector<HTMLInputElement>('input[aria-label="行内批注内容"]')!;
      act(() => setInputValue(draftInput(), '重要评审意见不能丢'));

      // 2a) Clicking Cancel arms confirmation
      act(() => findBtn(container.querySelector('.v3-diff-draft-box')!, '取消')!.click());
      expect(container.querySelector('.v3-diff-draft-box')?.textContent).toContain('确认放弃草稿？');
      expect(draftInput().value).toBe('重要评审意见不能丢');

      // Typing disarms confirmation
      act(() => setInputValue(draftInput(), '重要评审意见不能丢！'));
      expect(container.querySelector('.v3-diff-draft-box')?.textContent).not.toContain('确认放弃草稿？');

      // 2b) Clicking collapse arms confirmation without collapsing
      act(() => collapseToggle().click());
      expect(collapseToggle().getAttribute('aria-expanded')).toBe('true');
      expect(container.querySelector('.v3-diff-draft-box')?.textContent).toContain('确认放弃草稿？');
      expect(draftInput().value).toBe('重要评审意见不能丢！');

      // Disarm via typing
      act(() => setInputValue(draftInput(), '重要评审意见不能丢!!'));
      expect(container.querySelector('.v3-diff-draft-box')?.textContent).not.toContain('确认放弃草稿？');

      // 2c) Clicking mark-viewed arms confirmation without marking viewed
      act(() => viewedToggle().click());
      expect(viewedToggle().getAttribute('aria-pressed')).toBe('false');
      expect(container.querySelector('.v3-diff-draft-box')?.textContent).toContain('确认放弃草稿？');

      // Disarm via typing
      act(() => setInputValue(draftInput(), '重要评审意见不能丢!!!'));
      expect(container.querySelector('.v3-diff-draft-box')?.textContent).not.toContain('确认放弃草稿？');

      // 2d) Clicking another diff line arms confirmation first, then second click moves draft to new line
      const line3Btn = alphaCard().querySelector<HTMLButtonElement>(
        'button[aria-label="在 src/alpha.ts 第 3 行添加批注"]',
      )!;
      act(() => line3Btn.click());
      expect(container.querySelector('.v3-diff-draft-box')?.textContent).toContain('确认放弃草稿？');
      expect(container.querySelector('.v3-diff-draft-box')?.textContent).toContain('单行批注 L1');
      expect(draftInput().value).toBe('重要评审意见不能丢!!!');

      act(() => line3Btn.click());
      expect(container.querySelector('.v3-diff-draft-box')?.textContent).toContain('单行批注 L3');
      expect(draftInput().value).toBe('');

      // 3) Non-empty window.getSelection() blocks accidental line clicks
      const selSpy = vi.spyOn(window, 'getSelection').mockReturnValue({
        toString: () => 'export const alpha = 1;',
        removeAllRanges: vi.fn(),
      } as unknown as Selection);
      act(() => {
        alphaCard().querySelector<HTMLButtonElement>('button[aria-label="在 src/alpha.ts 第 1 行添加批注"]')!.click();
      });
      expect(container.querySelector('.v3-diff-draft-box')?.textContent).toContain('单行批注 L3');
      selSpy.mockRestore();
    });
  });

  /* ── WS3: useBackDismiss Boolean Contracts & Higher-Overlay Shortcut Guards ── */

  describe('WS3: useBackDismiss boolean contracts & higher-overlay shortcut guards', () => {
    it('DiffReviewView: returns false & retains sentinel on dirty/busy PR modal Back and busy pendingFileSwitch Back, and yields ⌘F / Alt+ArrowDown to higher overlays & editable inputs', async () => {
      vi.spyOn(tasksApi, 'diff').mockResolvedValue({
        files: SAMPLE_DIFF_FILES,
        totalAdditions: 3,
        totalDeletions: 1,
      });
      vi.spyOn(tasksApi, 'draftPr').mockResolvedValue({
        title: 'feat: initial pr title',
        body: 'initial body',
      });
      const createPrDeferred = createDeferred<{
        ok: true;
        number: number;
        url: string;
        title: string;
        branchName: string;
      }>();
      vi.spyOn(tasksApi, 'createPr').mockImplementationOnce(() => createPrDeferred.promise);
      const addCommentDeferred = createDeferred<DiffCommentItem>();
      vi.spyOn(tasksApi, 'addComment').mockImplementationOnce(() => addCommentDeferred.promise);

      const pushSpy = vi.spyOn(window.history, 'pushState');
      vi.spyOn(window.history, 'back').mockImplementation(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });

      const r = mountContainer();
      // Mobile coarse viewport so useBackDismiss registers history sentinel
      restoreViewport?.();
      restoreViewport = mockViewport(390, 'coarse', 780);

      await act(async () => {
        r.render(
          <DiffReviewView
            task={makeTask()}
            comments={[]}
            onRefresh={vi.fn(async () => {})}
          />,
        );
        await flushMicrotasks();
      });

      // 1) Open PR modal, dirty title, then Back #1 returns false (arms prCloseConfirm & re-arms sentinel)
      await act(async () => {
        findBtn(container, '推送并建 PR')!.click();
        await flushMicrotasks();
      });
      const prDialog = () => document.querySelector('[aria-label="创建 GitHub Pull Request"]');
      expect(prDialog()).toBeTruthy();

      const prTitleInput = prDialog()!.querySelector<HTMLInputElement>('input.cc-input')!;
      act(() => setInputValue(prTitleInput, 'feat: edited dirty title'));

      const pushBeforeDirtyBack = pushSpy.mock.calls.length;
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(prDialog()).toBeTruthy();
      expect(prDialog()!.textContent).toContain('确认放弃修改？');
      expect(pushSpy.mock.calls.length).toBe(pushBeforeDirtyBack + 1);

      // Back #2 while armed confirms discard & closes PR modal (returns true, no re-arm pushState)
      const pushBeforeConfirmBack = pushSpy.mock.calls.length;
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(prDialog()).toBeNull();
      expect(pushSpy.mock.calls.length).toBe(pushBeforeConfirmBack);

      // 2) Re-open PR modal, start createPr (busy) -> Back returns false & retains sentinel; after settle Back closes
      await act(async () => {
        findBtn(container, '推送并建 PR')!.click();
        await flushMicrotasks();
      });
      expect(prDialog()).toBeTruthy();
      act(() => {
        findBtn(prDialog()!, '确认创建 PR')!.click();
      });
      const pushBeforeBusyPrBack = pushSpy.mock.calls.length;
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(prDialog()).toBeTruthy();
      expect(pushSpy.mock.calls.length).toBe(pushBeforeBusyPrBack + 1);

      // Reject createPr so modal remains open & non-busy, then Back dismisses cleanly
      await act(async () => {
        createPrDeferred.reject(new ApiError(500, 'gh failed'));
        await flushMicrotasks();
      });
      expect(prDialog()).toBeTruthy();
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(prDialog()).toBeNull();

      // 3) pendingFileSwitch busy Back returns false & retains sentinel
      act(() => {
        container.querySelector<HTMLButtonElement>('button[aria-label="在第 2 行添加批注"]')!.click();
      });
      act(() => {
        setTextareaValue(container.querySelector<HTMLTextAreaElement>('textarea.cc-input')!, '待保存批注');
      });
      const treeDetails = container.querySelector<HTMLDetailsElement>('.cc-review-tree-disclosure');
      if (treeDetails) {
        act(() => {
          treeDetails.open = true;
          treeDetails.dispatchEvent(new Event('toggle'));
        });
      }
      const betaNavBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-nav-item')).find(
        (b) => b.textContent?.includes('beta.ts'),
      )!;
      act(() => betaNavBtn.click());
      const draftGuardDialog = () => document.querySelector('[aria-label="未保存的行内批注草稿"]');
      expect(draftGuardDialog()).toBeTruthy();

      act(() => {
        findBtn(draftGuardDialog()!, '保存批注并切换')!.click();
      });
      const pushBeforeBusySwitchBack = pushSpy.mock.calls.length;
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(draftGuardDialog()).toBeTruthy();
      expect(pushSpy.mock.calls.length).toBe(pushBeforeBusySwitchBack + 1);

      await act(async () => {
        addCommentDeferred.resolve(SAMPLE_COMMENTS[0]!);
        await flushMicrotasks();
      });
      expect(draftGuardDialog()).toBeNull();
      expect(container.textContent).toContain('export const beta = true;');

      // 4) ⌘F & Alt+ArrowDown yield when higher .cc-feedback-backdrop is open, and Alt+ArrowDown yields inside inputs
      const feedbackOverlay = document.createElement('div');
      feedbackOverlay.className = 'cc-feedback-backdrop';
      document.body.appendChild(feedbackOverlay);

      const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="筛选变更文件"]')!;
      const cmdFBlocked = new KeyboardEvent('keydown', {
        key: 'f',
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      const altDownBlocked = new KeyboardEvent('keydown', {
        key: 'ArrowDown',
        altKey: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        window.dispatchEvent(cmdFBlocked);
        window.dispatchEvent(altDownBlocked);
      });
      expect(cmdFBlocked.defaultPrevented).toBe(false);
      expect(altDownBlocked.defaultPrevented).toBe(false);
      expect(document.activeElement).not.toBe(searchInput);
      expect(container.textContent).toContain('export const beta = true;');
      feedbackOverlay.remove();

      // Focus inside editable search input -> Alt+ArrowDown yields
      act(() => {
        if (treeDetails) {
          treeDetails.open = true;
          treeDetails.dispatchEvent(new Event('toggle'));
        }
        searchInput.focus();
      });
      const altDownInInput = new KeyboardEvent('keydown', {
        key: 'ArrowDown',
        altKey: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        window.dispatchEvent(altDownInInput);
      });
      expect(altDownInInput.defaultPrevented).toBe(false);
      expect(container.textContent).toContain('export const beta = true;');

      // Blur input -> Alt+ArrowDown steps to alpha.ts
      act(() => {
        searchInput.blur();
      });
      const altDownActive = new KeyboardEvent('keydown', {
        key: 'ArrowDown',
        altKey: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        window.dispatchEvent(altDownActive);
      });
      expect(altDownActive.defaultPrevented).toBe(true);
      expect(container.textContent).toContain('export const modern = true;');

      // Flush mobileTouch.ts 60ms sentinel cleanup timer cleanly before next test
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 80));
      });
    });

    it('DesignGalleryView: useBackDismiss returns false while busy and fullscreen ArrowLeft/ArrowRight yield to busy, modifiers, open menus/overlays, and inputs', async () => {
      restoreViewport?.();
      restoreViewport = mockViewport(390, 'coarse', 780);
      const adoptDeferred = createDeferred<{ ok: true; id: string; status: 'adopted' }>();
      vi.spyOn(tasksApi, 'adoptArtifact').mockImplementationOnce(() => adoptDeferred.promise);
      const pushSpy = vi.spyOn(window.history, 'pushState');
      vi.spyOn(window.history, 'back').mockImplementation(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });

      const r = mountContainer();
      await act(async () => {
        r.render(
          <DesignGalleryView
            taskId="task_r9_art"
            artifacts={SAMPLE_IMAGE_ARTIFACTS}
            onRefresh={vi.fn(async () => {})}
          />,
        );
      });

      const dialog = () => document.querySelector('[aria-label="设计稿全屏预览"]');
      act(() => {
        findBtn(container, '方案 A')!.click();
      });
      expect(dialog()?.textContent).toContain('方案甲暗色面板 (1/2)');

      // Plain ArrowRight / ArrowLeft cycle works when topmost and idle
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      });
      expect(dialog()?.textContent).toContain('方案乙浅色面板 (2/2)');
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
      });
      expect(dialog()?.textContent).toContain('方案甲暗色面板 (1/2)');

      // Modifier keys must yield
      for (const mods of [
        { ctrlKey: true },
        { metaKey: true },
        { altKey: true },
        { shiftKey: true },
      ]) {
        act(() => {
          window.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true, ...mods }),
          );
        });
        expect(dialog()?.textContent).toContain('方案甲暗色面板 (1/2)');
      }

      // Open .cc-studio-select-menu yields ArrowRight
      const menuEl = document.createElement('div');
      menuEl.className = 'cc-studio-select-menu';
      document.body.appendChild(menuEl);
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      });
      expect(dialog()?.textContent).toContain('方案甲暗色面板 (1/2)');
      menuEl.remove();

      // Open .cc-feedback-backdrop yields ArrowRight
      const fbEl = document.createElement('div');
      fbEl.className = 'cc-feedback-backdrop';
      document.body.appendChild(fbEl);
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      });
      expect(dialog()?.textContent).toContain('方案甲暗色面板 (1/2)');
      fbEl.remove();

      // ArrowRight targeting an editable <input> yields
      const dummyInput = document.createElement('input');
      dialog()!.appendChild(dummyInput);
      act(() => {
        dummyInput.focus();
        dummyInput.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
        );
      });
      expect(dialog()?.textContent).toContain('方案甲暗色面板 (1/2)');
      dummyInput.remove();

      // While busy: ArrowRight yields AND useBackDismiss returns false (retains sentinel)
      act(() => {
        findBtn(dialog()!, '采用')!.click();
      });
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      });
      expect(dialog()?.textContent).toContain('方案甲暗色面板 (1/2)');

      const pushBeforeBusyBack = pushSpy.mock.calls.length;
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(dialog()).toBeTruthy();
      expect(pushSpy.mock.calls.length).toBe(pushBeforeBusyBack + 1);

      // Once busy settles (reject so dialog remains open), next Back closes dialog cleanly
      await act(async () => {
        adoptDeferred.reject(new ApiError(500, 'save failed'));
        await flushMicrotasks();
      });
      expect(dialog()).toBeTruthy();
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(dialog()).toBeNull();
    });
  });

  /* ── WS4: RightInspectorDock Streaming [target] Stability, main_dir Nav, Reset & Artifacts Guards ── */

  describe('WS4: RightInspectorDock target stability, main_dir subfolder nav, target reset & Artifacts/Copy guards', () => {
    it('avoids re-fetching files/search on identical-ID target rerenders, navigates main_dir subfolders via projectsApi.files, and resets ledgerGoal/gitMenu/mobileFileView on target switch', async () => {
      vi.useFakeTimers();
      const taskFilesSpy = vi.spyOn(tasksApi, 'files').mockResolvedValue({
        items: [{ path: 'src/alpha.ts', isDir: false, size: 64 }],
      });
      const taskSearchSpy = vi.spyOn(tasksApi, 'searchFiles').mockResolvedValue({
        items: [{ path: 'src/alpha.ts' }],
      });
      vi.spyOn(tasksApi, 'diff').mockResolvedValue({
        files: SAMPLE_DIFF_FILES,
        totalAdditions: 3,
        totalDeletions: 1,
      });
      vi.spyOn(tasksApi, 'readFile').mockResolvedValue({
        path: 'src/alpha.ts',
        content: 'export const alpha = 1;\n',
        size: 24,
        truncated: false,
      });

      const task1 = makeTask();
      const project1 = makeProject();
      const detail1 = makeDetail(task1);

      const r = mountContainer();
      const renderWith = (props: {
        activeTab: InspectorTab;
        target: InspectorTarget;
      }) => {
        r.render(
          <RightInspectorDock
            activeTab={props.activeTab}
            onTabChange={vi.fn()}
            onCollapse={vi.fn()}
            target={props.target}
            hosts={[]}
            selectedHostId="host_r9"
            tasks={[task1]}
            ws={null}
            theme="dark"
            onSelectHost={vi.fn()}
            onRefreshDetail={vi.fn(async () => {})}
            onOpenFullDiff={vi.fn()}
            onSelectTask={vi.fn()}
          />,
        );
      };

      await act(async () => {
        renderWith({
          activeTab: 'files',
          target: { kind: 'task', task: task1, detail: detail1, project: project1 },
        });
        await flushMicrotasks();
      });
      const filesCallsAfterMount = taskFilesSpy.mock.calls.length;
      expect(filesCallsAfterMount).toBeGreaterThanOrEqual(1);

      // Trigger debounced repo-wide search
      const filterInput = container.querySelector<HTMLInputElement>('input[aria-label="搜索仓库文件"]')!;
      act(() => setInputValue(filterInput, 'alpha'));
      await act(async () => {
        vi.advanceTimersByTime(260);
        await flushMicrotasks();
      });
      expect(taskSearchSpy).toHaveBeenCalledTimes(1);

      // Rerender with brand-new target object references having identical primitive IDs (simulating streaming events)
      await act(async () => {
        renderWith({
          activeTab: 'files',
          target: {
            kind: 'task',
            task: { ...task1, updatedAt: '2026-12-28T12:05:00.000Z' },
            detail: { ...detail1, events: [] },
            project: { ...project1 },
          },
        });
        vi.advanceTimersByTime(300);
        await flushMicrotasks();
      });
      expect(taskFilesSpy).toHaveBeenCalledTimes(filesCallsAfterMount);
      expect(taskSearchSpy).toHaveBeenCalledTimes(1);

      // main_dir task (worktreePath: null) subfolder navigation invokes projectsApi.files(project.id, subPath)
      const projFilesSpy = vi.spyOn(projectsApi, 'files').mockImplementation(async (pid, sub) => {
        if (sub === 'packages') {
          return {
            projectId: pid,
            repoPath: project1.repoPath,
            subPath: 'packages',
            items: [{ path: 'protocol.ts', isDir: false, size: 128 }],
          };
        }
        return {
          projectId: pid,
          repoPath: project1.repoPath,
          subPath: '',
          items: [{ path: 'packages', isDir: true, size: 0 }],
        };
      });

      const mainDirTask = makeTask({
        id: 'task_main_dir',
        mode: 'main_dir',
        worktreePath: null,
      });
      const mainDirTarget: InspectorTarget = {
        kind: 'task',
        task: mainDirTask,
        detail: makeDetail(mainDirTask),
        project: project1,
      };
      await act(async () => {
        renderWith({ activeTab: 'files', target: mainDirTarget });
        await flushMicrotasks();
      });
      expect(projFilesSpy).toHaveBeenCalledWith(project1.id, undefined);
      const packagesBtn = findBtn(container, 'packages')!;
      expect(packagesBtn).toBeTruthy();

      await act(async () => {
        packagesBtn.click();
        await flushMicrotasks();
      });
      expect(projFilesSpy).toHaveBeenCalledWith(project1.id, 'packages');
      expect(container.textContent).toContain('protocol.ts');

      // Verify target switch resets ledgerGoalOpen, ledgerGoalDraft, gitMenuOpen, and mobileFileView
      vi.useRealTimers();
      restoreViewport?.();
      restoreViewport = mockViewport(375, 'coarse', 780);
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });

      await act(async () => {
        renderWith({ activeTab: 'artifacts', target: mainDirTarget });
        await flushMicrotasks();
      });
      act(() => findBtn(container, '编辑目标')!.click());
      const goalTextarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="任务目标与验收标准"]')!;
      expect(goalTextarea).toBeTruthy();
      act(() => setTextareaValue(goalTextarea, '未保存的目标草稿'));

      await act(async () => {
        renderWith({ activeTab: 'diff', target: mainDirTarget });
        await flushMicrotasks();
      });
      act(() => container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click());
      expect(container.querySelector('.v3-diff-git-popover')).toBeTruthy();

      // Switch to mobile files & drill into detail view
      await act(async () => {
        renderWith({ activeTab: 'files', target: mainDirTarget });
        await flushMicrotasks();
      });
      await act(async () => {
        findBtn(container, 'protocol.ts')!.click();
        await flushMicrotasks();
      });
      expect(container.querySelector('aside.is-mobile-detail')).toBeTruthy();

      // Switch target to task_r9_2 -> resets mobileFileView, gitMenuOpen, ledgerGoalOpen & ledgerGoalDraft
      const task2 = makeTask({ id: 'task_r9_2', description: 'Task 2 description' });
      const target2: InspectorTarget = {
        kind: 'task',
        task: task2,
        detail: makeDetail(task2),
        project: project1,
      };
      await act(async () => {
        renderWith({ activeTab: 'files', target: target2 });
        await flushMicrotasks();
      });
      expect(container.querySelector('aside.is-mobile-detail')).toBeNull();

      await act(async () => {
        renderWith({ activeTab: 'diff', target: target2 });
        await flushMicrotasks();
      });
      expect(container.querySelector('.v3-diff-git-popover')).toBeNull();

      await act(async () => {
        renderWith({ activeTab: 'artifacts', target: target2 });
        await flushMicrotasks();
      });
      expect(container.querySelector('textarea[aria-label="任务目标与验收标准"]')).toBeNull();
      // Opening editor on task2 loads task2's description, not task1's stale draft
      act(() => findBtn(container, '编辑目标')!.click());
      expect(
        container.querySelector<HTMLTextAreaElement>('textarea[aria-label="任务目标与验收标准"]')?.value,
      ).toBe('Task 2 description');
    });

    it('catches tasksApi.updateGoal rejection cleanly, blocks synchronous double-click via artBusyRef, and shows copy failure feedback (is-fail / 复制失败)', async () => {
      const updateGoalSpy = vi
        .spyOn(tasksApi, 'updateGoal')
        .mockRejectedValueOnce(new ApiError(503, 'Host offline'));
      const ledgerDeferred = createDeferred<{
        markdown: string;
        preservedNotes: string;
        completedCount: number;
        pendingCount: number;
        changedFileCount: number;
        turnCount: number;
        estimatedTokens: number;
        artifactId: string;
        writtenToDisk: boolean;
      }>();
      const refreshLedgerSpy = vi
        .spyOn(tasksApi, 'refreshLedger')
        .mockImplementationOnce(() => ledgerDeferred.promise);
      vi.spyOn(tasksApi, 'files').mockResolvedValue({
        items: [{ path: 'README.md', isDir: false, size: 32 }],
      });
      vi.spyOn(tasksApi, 'readFile').mockResolvedValue({
        path: 'README.md',
        content: '# Hello CC-AGENT',
        size: 16,
        truncated: false,
      });

      const taskWithGoal = makeTask({
        id: 'task_goal_1',
        goal: {
          version: 2,
          status: 'active',
          objective: '完成全部回归测试',
          acceptanceCriteria: [{ id: 'ac_1', title: '全部通过', passes: false }],
          verifyCommand: 'pnpm test',
          completionPromise: 'ALL_DONE',
          maxIterations: 5,
          currentIteration: 1,
          autoRotateContext: false,
          contextRotatePercent: 80,
          consecutiveNoProgress: 0,
          history: [],
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
      });
      const target: InspectorTarget = {
        kind: 'task',
        task: taskWithGoal,
        detail: makeDetail(taskWithGoal),
        project: makeProject(),
      };

      const r = mountContainer();
      const renderTab = (tab: InspectorTab) =>
        r.render(
          <RightInspectorDock
            activeTab={tab}
            onTabChange={vi.fn()}
            onCollapse={vi.fn()}
            target={target}
            hosts={[]}
            selectedHostId="host_r9"
            tasks={[taskWithGoal]}
            ws={null}
            theme="dark"
            onSelectHost={vi.fn()}
            onRefreshDetail={vi.fn(async () => {})}
            onOpenFullDiff={vi.fn()}
            onSelectTask={vi.fn()}
          />,
        );

      await act(async () => {
        renderTab('artifacts');
        await flushMicrotasks();
      });

      // 1) updateGoal rejection is caught cleanly & shows formatted error
      const pauseBtn = findBtn(container, '暂停')!;
      await act(async () => {
        pauseBtn.click();
        await flushMicrotasks();
      });
      expect(updateGoalSpy).toHaveBeenCalledTimes(1);
      expect(container.querySelector('.cc-banner-error')?.textContent).toContain('离线');
      expect(pauseBtn.disabled).toBe(false);

      // 2) Rapid synchronous double-click on Artifacts action blocked by artBusyRef
      const genLedgerBtn = findBtn(container, '生成账本')!;
      act(() => {
        genLedgerBtn.click();
        genLedgerBtn.click();
      });
      expect(refreshLedgerSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        ledgerDeferred.resolve({
          markdown: '# Ledger',
          preservedNotes: '',
          completedCount: 2,
          pendingCount: 1,
          changedFileCount: 1,
          turnCount: 1,
          estimatedTokens: 420,
          artifactId: 'art_ledger_1',
          writtenToDisk: true,
        });
        await flushMicrotasks();
      });
      expect(container.textContent).toContain('已刷新 .agents/task/ledger.md');

      // 3) File copy failure shows is-fail & '复制失败' via useCopyFeedback
      const origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      const origExecCommand = document.execCommand;
      try {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: vi.fn().mockRejectedValue(new Error('Clipboard blocked')) },
        });
        document.execCommand = vi.fn().mockReturnValue(false);

        await act(async () => {
          renderTab('files');
          await flushMicrotasks();
        });
        await act(async () => {
          findBtn(container, 'README.md')!.click();
          await flushMicrotasks();
        });

        const copyBtn = container.querySelector<HTMLButtonElement>('button[aria-label="复制文件内容"]')!;
        expect(copyBtn).toBeTruthy();
        await act(async () => {
          copyBtn.click();
          await flushMicrotasks();
        });

        const failedCopyBtn = container.querySelector<HTMLButtonElement>('button.is-fail')!;
        expect(failedCopyBtn).toBeTruthy();
        expect(failedCopyBtn.textContent).toContain('复制失败');
        expect(failedCopyBtn.getAttribute('aria-label')).toBe('复制失败');
      } finally {
        if (origClipboard) Object.defineProperty(navigator, 'clipboard', origClipboard);
        else delete (navigator as { clipboard?: unknown }).clipboard;
        document.execCommand = origExecCommand;
      }
    });
  });

  /* ── WS5: Narrow-Desktop tree-only, Clamped Git Popover & CSS Tab/Select Borders ── */

  describe('WS5: Narrow-desktop tree-only, clamped Git popover & CSS tab/select rules', () => {
    it('applies .cc-dock-files-split.tree-only on narrow desktop when reopening tree with selectedFile, and clamps .v3-diff-git-popover inside wrap at 320px left edge', async () => {
      vi.spyOn(tasksApi, 'files').mockResolvedValue({
        items: [{ path: 'app.ts', isDir: false, size: 120 }],
      });
      vi.spyOn(tasksApi, 'readFile').mockResolvedValue({
        path: 'app.ts',
        content: 'export const app = 1;',
        size: 21,
        truncated: false,
      });
      vi.spyOn(tasksApi, 'diff').mockResolvedValue({
        files: SAMPLE_DIFF_FILES,
        totalAdditions: 3,
        totalDeletions: 1,
      });

      const task = makeTask();
      const target: InspectorTarget = {
        kind: 'task',
        task,
        detail: makeDetail(task),
        project: makeProject(),
      };

      const r = mountContainer();
      const renderDock = (tab: InspectorTab, dockWide = false) =>
        r.render(
          <RightInspectorDock
            activeTab={tab}
            onTabChange={vi.fn()}
            onCollapse={vi.fn()}
            dockWide={dockWide}
            target={target}
            hosts={[]}
            selectedHostId="host_r9"
            tasks={[task]}
            ws={null}
            theme="dark"
            onSelectHost={vi.fn()}
            onRefreshDetail={vi.fn(async () => {})}
            onOpenFullDiff={vi.fn()}
            onSelectTask={vi.fn()}
          />,
        );

      // Part A: narrow desktop (dockWide=false) drill into file, then click '< 目录' -> .tree-only with no blank viewer
      await act(async () => {
        renderDock('files', false);
        await flushMicrotasks();
      });
      await act(async () => {
        findBtn(container, 'app.ts')!.click();
        await flushMicrotasks();
      });
      expect(container.querySelector('.cc-dock-viewer')).toBeTruthy();

      const backToTreeBtn = container.querySelector<HTMLButtonElement>('.v3-file-back-btn')!;
      expect(backToTreeBtn).toBeTruthy();
      act(() => backToTreeBtn.click());

      const splitEl = container.querySelector('.cc-dock-files-split')!;
      expect(splitEl.classList.contains('tree-only')).toBe(true);
      expect(container.querySelector('.cc-dock-viewer')).toBeNull();

      // Part B: 320px viewport Git popover near left edge stays inside .v3-diff-git-menu-wrap with .is-fixed-clamped
      restoreViewport?.();
      restoreViewport = mockViewport(320, 'coarse', 640);

      await act(async () => {
        renderDock('diff', false);
        await flushMicrotasks();
      });

      const gitWrap = container.querySelector<HTMLDivElement>('.v3-diff-git-menu-wrap')!;
      const gitBtn = gitWrap.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
      const origRect = HTMLElement.prototype.getBoundingClientRect;
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement,
      ) {
        if (this === gitBtn) {
          return {
            x: 10,
            y: 80,
            left: 10,
            top: 80,
            right: 56,
            bottom: 112,
            width: 46,
            height: 32,
            toJSON: () => ({}),
          } as DOMRect;
        }
        if (this.classList.contains('v3-diff-git-popover')) {
          return {
            x: 0,
            y: 116,
            left: 0,
            top: 116,
            right: 184,
            bottom: 336,
            width: 184,
            height: 220,
            toJSON: () => ({}),
          } as DOMRect;
        }
        return origRect.call(this);
      });

      act(() => gitBtn.click());
      const popover = gitWrap.querySelector<HTMLDivElement>('.v3-diff-git-popover')!;
      expect(popover).toBeTruthy();
      expect(gitWrap.contains(popover)).toBe(true);
      expect(popover.classList.contains('is-fixed-clamped')).toBe(true);
      // 56 - 184 = -128 -> clamped to safe left margin 8px
      expect(popover.style.left).toBe('8px');
      expect(Number.parseFloat(popover.style.top)).toBeGreaterThanOrEqual(112);
    });

    it('enforces WS5 CSS contracts: .v5-dock-tab-micro mobile styling (zero .v5-dock-tab-mob-label), desktop .cc-dock-tabs border, (0,3,0) compact select specificity (B3), and coarse .v3-diff-filter-input-wrap height: auto', () => {
      const css = readThemeCss();

      expect(css).not.toContain('.v5-dock-tab-mob-label');
      expect(css).toMatch(/\.cc-dock\s+\.v5-dock-icon-tab\s+\.v5-dock-tab-micro\s*\{[^}]*display:\s*inline;/);

      expect(css).toMatch(
        /\.cc-dock-header\s+\.cc-dock-tabs:not\(\.v5-dock-icon-tabs\)\s*\{[^}]*border-bottom:\s*0;/,
      );
      expect(css).toMatch(
        /\.cc-dock-header\s+\.cc-dock-tabs\.v5-dock-icon-tabs\s*\{[^}]*border:\s*1px solid var\(--hair\);/,
      );

      // B3: (0,3,0) specificity in base and mobile/coarse rules
      expect(css).toContain('.cc-studio-select.is-input.v3-dock-compact-select {');
      expect(css).toMatch(
        /@media\s*\(max-width:\s*860px\),\s*\(hover:\s*none\),\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?\.cc-studio-select\.is-input\.v3-dock-compact-select\s*\{[^}]*min-height:\s*40px;[^}]*height:\s*auto;/,
      );

      const coarseBlocks = extractMediaBlocks(css, '@media (hover: none), (pointer: coarse)');
      const filterCoarseBlock = coarseBlocks.find((b) =>
        b.includes('.v3-diff-filter-input-wrap'),
      );
      expect(filterCoarseBlock).toBeTruthy();
      expect(filterCoarseBlock!).toMatch(/\.v3-diff-filter-input-wrap\s*\{[^}]*height:\s*auto;/);
    });
  });

  /* ── WS6: Concurrency Locks, Stale Task Resets & IME Guard ── */

  describe('WS6: DesignGalleryView & DiffReviewView concurrency locks, stale task resets & IME guard', () => {
    it('DesignGalleryView: locks synchronous double-click on Generate/Adopt/Implement, guards IME Enter, resets & ignores stale task responses, and shows partial-refresh notice on onRefresh failure', async () => {
      const onRefresh = vi.fn().mockRejectedValue(new ApiError(503, 'Host offline'));
      const genDeferred = createDeferred<{ ok: true; sessionId: string; backend: 'codex' }>();
      const adoptDeferred = createDeferred<{ ok: true; id: string; status: 'adopted' }>();
      const implDeferred = createDeferred<{ ok: true; sessionId: string; harness: 'antigravity' }>();
      const staleAdoptDeferred = createDeferred<{ ok: true; id: string; status: 'adopted' }>();

      const genSpy = vi.spyOn(tasksApi, 'generateImage').mockImplementationOnce(() => genDeferred.promise);
      const adoptSpy = vi
        .spyOn(tasksApi, 'adoptArtifact')
        .mockImplementationOnce(() => adoptDeferred.promise)
        .mockImplementationOnce(() => staleAdoptDeferred.promise);
      const implSpy = vi.spyOn(tasksApi, 'implementArtifact').mockImplementationOnce(() => implDeferred.promise);

      const r = mountContainer();
      await act(async () => {
        r.render(
          <DesignGalleryView
            taskId="task_gal_1"
            artifacts={SAMPLE_IMAGE_ARTIFACTS}
            onRefresh={onRefresh}
          />,
        );
      });

      // 1) IME composition Enter (isComposing & keyCode 229) calls preventDefault and does NOT submit
      const promptInput = container.querySelector<HTMLInputElement>('input[aria-label="设计稿提示词"]')!;
      act(() => setInputValue(promptInput, '霓虹数据看板'));

      const imeCompEvent = new KeyboardEvent('keydown', {
        key: 'Enter',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      });
      const ime229Event = new KeyboardEvent('keydown', {
        key: 'Enter',
        keyCode: 229,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        promptInput.dispatchEvent(imeCompEvent);
        promptInput.dispatchEvent(ime229Event);
      });
      expect(imeCompEvent.defaultPrevented).toBe(true);
      expect(ime229Event.defaultPrevented).toBe(true);
      expect(genSpy).not.toHaveBeenCalled();

      // 2) Synchronous double-click on Generate -> 1 API call; onRefresh failure surfaces partial notice without error banner
      const genBtn = findBtn(container, '生成')!;
      act(() => {
        genBtn.click();
        genBtn.click();
      });
      expect(genSpy).toHaveBeenCalledTimes(1);
      await act(async () => {
        genDeferred.resolve({ ok: true, sessionId: 'ses_1', backend: 'codex' });
        await flushMicrotasks();
      });
      expect(container.querySelector('.cc-banner-error')).toBeNull();
      expect(container.textContent).toContain('刷新列表失败');

      // 3) Synchronous double-click on Adopt -> 1 API call; partial-refresh notice preserved
      act(() => findBtn(container, '方案 A')!.click());
      const dialog = () => document.querySelector('[aria-label="设计稿全屏预览"]');
      const adoptBtn = findBtn(dialog()!, '采用')!;
      act(() => {
        adoptBtn.click();
        adoptBtn.click();
      });
      expect(adoptSpy).toHaveBeenCalledTimes(1);
      await act(async () => {
        adoptDeferred.resolve({ ok: true, id: 'art_img_1', status: 'adopted' });
        await flushMicrotasks();
      });
      expect(dialog()!.querySelector('.cc-banner-error')).toBeNull();
      expect(dialog()!.textContent).toContain('已标记采用该设计稿，但刷新列表失败');

      // 4) Synchronous double-click on Implement -> 1 API call; partial-refresh notice preserved
      const implBtn = findBtn(dialog()!, '派发实施')!;
      act(() => {
        implBtn.click();
        implBtn.click();
      });
      expect(implSpy).toHaveBeenCalledTimes(1);
      await act(async () => {
        implDeferred.resolve({ ok: true, sessionId: 'ses_2', harness: 'antigravity' });
        await flushMicrotasks();
      });
      expect(dialog()).toBeNull();
      expect(container.querySelector('.cc-banner-error')).toBeNull();
      expect(container.textContent).toContain('但刷新列表失败');

      // 5) Switching taskId resets preview/busy/notice and ignores stale in-flight response
      act(() => findBtn(container, '方案 B')!.click());
      expect(dialog()).toBeTruthy();
      act(() => findBtn(dialog()!, '采用')!.click());
      expect(adoptSpy).toHaveBeenCalledTimes(2);

      await act(async () => {
        r.render(
          <DesignGalleryView
            taskId="task_gal_2"
            artifacts={SAMPLE_IMAGE_ARTIFACTS}
            onRefresh={onRefresh}
          />,
        );
        await flushMicrotasks();
      });
      expect(dialog()).toBeNull();

      await act(async () => {
        staleAdoptDeferred.resolve({ ok: true, id: 'art_img_2', status: 'adopted' });
        await flushMicrotasks();
      });
      expect(container.querySelector('.cc-banner-green')).toBeNull();
      expect(container.querySelector('.cc-banner-error')).toBeNull();
    });

    it('DiffReviewView: locks synchronous double-click on Send/Finish/CreatePR, resets modals & confirm arms on task.id switch, and preserves succeeded notice on onRefresh failure', async () => {
      vi.spyOn(tasksApi, 'diff').mockResolvedValue({
        files: SAMPLE_DIFF_FILES,
        totalAdditions: 3,
        totalDeletions: 1,
      });
      const onRefresh = vi.fn().mockRejectedValue(new ApiError(503, 'Host offline'));

      const sendDeferred = createDeferred<{ ok: true; sentCount: number }>();
      const sendSpy = vi.spyOn(tasksApi, 'sendComments').mockImplementationOnce(() => sendDeferred.promise);

      vi.spyOn(tasksApi, 'draftPr').mockResolvedValue({
        title: 'feat: r9 pr',
        body: 'details',
      });
      const createPrDeferred = createDeferred<{
        ok: true;
        number: number;
        url: string;
        title: string;
        branchName: string;
      }>();
      const createPrSpy = vi.spyOn(tasksApi, 'createPr').mockImplementationOnce(() => createPrDeferred.promise);

      const finishDeferred = createDeferred<{ ok: true; status: string }>();
      const finishSpy = vi.spyOn(tasksApi, 'finish').mockImplementationOnce(() => finishDeferred.promise);

      const r = mountContainer();
      const task1 = makeTask({ id: 'task_diff_r9_1' });
      await act(async () => {
        r.render(
          <DiffReviewView task={task1} comments={SAMPLE_COMMENTS} onRefresh={onRefresh} />,
        );
        await flushMicrotasks();
      });

      // 1) Synchronous double-click on Send -> 1 API call; onRefresh failure does not contradict success
      const sendBtn = findBtn(container, '发回批注 (1)')!;
      act(() => {
        sendBtn.click();
        sendBtn.click();
      });
      expect(sendSpy).toHaveBeenCalledTimes(1);
      await act(async () => {
        sendDeferred.resolve({ ok: true, sentCount: 1 });
        await flushMicrotasks();
      });
      expect(container.querySelector('.cc-banner-error')).toBeNull();
      expect(container.textContent).toContain('已打包 1 条行内评论发回');
      expect(container.textContent).toContain('刷新详情失败');

      // 2) Synchronous double-click on CreatePR -> 1 API call; IME Enter guarded; onRefresh failure does not contradict
      await act(async () => {
        findBtn(container, '推送并建 PR')!.click();
        await flushMicrotasks();
      });
      const prDialog = () => document.querySelector('[aria-label="创建 GitHub Pull Request"]');
      const prTitleInput = prDialog()!.querySelector<HTMLInputElement>('input.cc-input')!;
      const imePrEnter = new KeyboardEvent('keydown', {
        key: 'Enter',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => prTitleInput.dispatchEvent(imePrEnter));
      expect(imePrEnter.defaultPrevented).toBe(true);

      const confirmPrBtn = findBtn(prDialog()!, '确认创建 PR')!;
      act(() => {
        confirmPrBtn.click();
        confirmPrBtn.click();
      });
      expect(createPrSpy).toHaveBeenCalledTimes(1);
      await act(async () => {
        createPrDeferred.resolve({
          ok: true,
          number: 42,
          url: 'https://github.com/org/repo/pull/42',
          title: 'feat: r9 pr',
          branchName: 'feat/r9-audit',
        });
        await flushMicrotasks();
      });
      expect(prDialog()).toBeNull();
      expect(container.querySelector('.cc-banner-error')).toBeNull();
      expect(container.textContent).toContain('PR #42');
      expect(container.textContent).toContain('刷新状态失败');

      // 3) Synchronous double-click on Finish (merge) after arming -> 1 API call; partial-refresh notice preserved
      const mergeBtn = findBtn(container, '合并到 main')!;
      act(() => mergeBtn.click()); // arm mergeConfirm
      expect(mergeBtn.textContent).toContain('确认合并？');
      act(() => {
        mergeBtn.click();
        mergeBtn.click();
      });
      expect(finishSpy).toHaveBeenCalledTimes(1);
      await act(async () => {
        finishDeferred.resolve({ ok: true, status: 'done' });
        await flushMicrotasks();
      });
      expect(container.querySelector('.cc-banner-error')).toBeNull();
      expect(container.textContent).toContain('已合并');
      expect(container.textContent).toContain('刷新任务详情失败');

      // 4) Switching task.id resets open prDraftOpen, discardModalOpen, and armed mergeConfirm
      act(() => findBtn(container, '合并到 main')!.click()); // arm again
      expect(container.textContent).toContain('确认合并？');
      await act(async () => {
        findBtn(container, '推送并建 PR')!.click();
        await flushMicrotasks();
      });
      expect(prDialog()).toBeTruthy();

      const task2 = makeTask({ id: 'task_diff_r9_2', title: 'Task Two' });
      await act(async () => {
        r.render(<DiffReviewView task={task2} comments={[]} onRefresh={onRefresh} />);
        await flushMicrotasks();
      });
      expect(prDialog()).toBeNull();
      expect(container.textContent).not.toContain('确认合并？');
      expect(findBtn(container, '合并到 main')).toBeTruthy();

      // Open discardModalOpen on task2, then switch to task3 -> discardModalOpen resets
      act(() => findBtn(container, '丢弃 worktree')!.click());
      expect(document.querySelector('[aria-label="确认丢弃并清理 worktree"]')).toBeTruthy();
      const task3 = makeTask({ id: 'task_diff_r9_3', title: 'Task Three' });
      await act(async () => {
        r.render(<DiffReviewView task={task3} comments={[]} onRefresh={onRefresh} />);
        await flushMicrotasks();
      });
      expect(document.querySelector('[aria-label="确认丢弃并清理 worktree"]')).toBeNull();
    });
  });

  /* ── WS7: Roving Keyboard Nav, File Filter IME Escape, ARIA & Theme CSS Contracts ── */

  describe('WS7: Roving keyboard nav, file filter clear/IME Escape, ARIA & theme CSS contracts', () => {
    it('supports roving Arrow/Home/End on RightInspectorDock tablist & Git menu (with initial focus), IME-safe file filter clear, and DiffReviewView role=group/aria-pressed/OS shortcuts', async () => {
      vi.spyOn(tasksApi, 'diff').mockResolvedValue({
        files: SAMPLE_DIFF_FILES,
        totalAdditions: 3,
        totalDeletions: 1,
      });
      vi.spyOn(tasksApi, 'files').mockResolvedValue({
        items: [{ path: 'src/alpha.ts', isDir: false, size: 64 }],
      });

      const task = makeTask();
      const target: InspectorTarget = {
        kind: 'task',
        task,
        detail: makeDetail(task, { checkpoints: [makeCheckpoint()] }),
        project: makeProject(),
      };

      function DockTabHost() {
        const [tab, setTab] = useState<InspectorTab>('diff');
        return (
          <RightInspectorDock
            activeTab={tab}
            onTabChange={setTab}
            onCollapse={vi.fn()}
            target={target}
            hosts={[]}
            selectedHostId="host_r9"
            tasks={[task]}
            ws={null}
            theme="dark"
            onSelectHost={vi.fn()}
            onRefreshDetail={vi.fn(async () => {})}
            onOpenFullDiff={vi.fn()}
            onSelectTask={vi.fn()}
          />
        );
      }

      const r = mountContainer();
      await act(async () => {
        r.render(<DockTabHost />);
        await flushMicrotasks();
      });

      // 1) Roving tablist keyboard nav: ArrowRight / End / Home / ArrowLeft + IME guard
      const tablist = container.querySelector<HTMLDivElement>('[role="tablist"]')!;
      const tabs = () => Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
      expect(tabs()[0]!.getAttribute('aria-selected')).toBe('true');
      expect(tabs()[0]!.tabIndex).toBe(0);
      expect(tabs()[1]!.tabIndex).toBe(-1);

      act(() => {
        tabs()[0]!.focus();
        tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', isComposing: true, bubbles: true }));
      });
      expect(tabs()[0]!.getAttribute('aria-selected')).toBe('true');

      act(() => {
        tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      });
      expect(tabs()[1]!.getAttribute('aria-selected')).toBe('true');
      expect(document.activeElement).toBe(tabs()[1]);

      act(() => {
        tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
      });
      const lastIdx = tabs().length - 1;
      expect(tabs()[lastIdx]!.getAttribute('aria-selected')).toBe('true');
      expect(document.activeElement).toBe(tabs()[lastIdx]);

      act(() => {
        tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
      });
      expect(tabs()[0]!.getAttribute('aria-selected')).toBe('true');
      expect(document.activeElement).toBe(tabs()[0]);

      act(() => {
        tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
      });
      expect(tabs()[lastIdx]!.getAttribute('aria-selected')).toBe('true');
      expect(document.activeElement).toBe(tabs()[lastIdx]);

      // Back to diff tab -> open Git popover & verify initial focus + ArrowDown / ArrowUp / Home / End
      act(() => {
        tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
      });
      const gitBtn = container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
      act(() => gitBtn.click());
      const menu = container.querySelector<HTMLDivElement>('.v3-diff-git-popover[role="menu"]')!;
      const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
      expect(items.length).toBeGreaterThanOrEqual(4);
      expect(document.activeElement).toBe(items[0]);

      act(() => {
        menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      });
      expect(document.activeElement).toBe(items[1]);

      act(() => {
        menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
      });
      expect(document.activeElement).toBe(items[items.length - 1]);

      act(() => {
        menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
      });
      expect(document.activeElement).toBe(items[0]);

      act(() => {
        menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
      });
      expect(document.activeElement).toBe(items[items.length - 1]);

      // 2) File filter clear button & IME-safe Escape-to-clear
      await act(async () => {
        tabs()[1]!.click();
        await flushMicrotasks();
      });
      const filterInput = container.querySelector<HTMLInputElement>('input[aria-label="搜索仓库文件"]')!;
      act(() => setInputValue(filterInput, 'alpha'));
      expect(container.querySelector('button[aria-label="清空文件搜索"]')).toBeTruthy();

      act(() => {
        filterInput.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }),
        );
      });
      expect(filterInput.value).toBe('alpha');

      const escClear = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      act(() => filterInput.dispatchEvent(escClear));
      expect(escClear.defaultPrevented).toBe(true);
      expect(filterInput.value).toBe('');

      act(() => setInputValue(filterInput, 'beta'));
      act(() => {
        container.querySelector<HTMLButtonElement>('button[aria-label="清空文件搜索"]')!.click();
      });
      expect(filterInput.value).toBe('');

      // 3) DiffReviewView role="group" + aria-pressed on mode toggle & viewed toggle + Windows OS shortcuts
      const origPlatform = Object.getOwnPropertyDescriptor(Navigator.prototype, 'platform');
      try {
        Object.defineProperty(Navigator.prototype, 'platform', {
          configurable: true,
          get: () => 'Win32',
        });

        await act(async () => {
          r.render(
            <DiffReviewView
              task={task}
              comments={[]}
              onRefresh={vi.fn(async () => {})}
            />,
          );
          await flushMicrotasks();
        });

        const modeGroup = container.querySelector<HTMLDivElement>('.cc-diff-mode-seg[role="group"]')!;
        expect(modeGroup).toBeTruthy();
        const unifiedBtn = findBtn(modeGroup, '统一')!;
        const splitBtn = findBtn(modeGroup, '分栏')!;
        expect(unifiedBtn.getAttribute('aria-pressed')).toBe('true');
        expect(splitBtn.getAttribute('aria-pressed')).toBe('false');

        act(() => splitBtn.click());
        expect(unifiedBtn.getAttribute('aria-pressed')).toBe('false');
        expect(splitBtn.getAttribute('aria-pressed')).toBe('true');

        const viewedBtn = container.querySelector<HTMLButtonElement>('.v3-diff-viewed-btn')!;
        expect(viewedBtn.getAttribute('aria-pressed')).toBe('false');
        act(() => viewedBtn.click());
        // With 2 files, marking alpha viewed advances to beta; check alpha nav item is-viewed-file or toggle on beta
        const viewedBtnAfter = container.querySelector<HTMLButtonElement>('.v3-diff-viewed-btn')!;
        act(() => viewedBtnAfter.click());
        expect(viewedBtnAfter.getAttribute('aria-pressed')).toBe('true');

        // Windows OS-adapted shortcut labels (Ctrl+F, Ctrl+Enter)
        const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="筛选变更文件"]')!;
        expect(searchInput.placeholder).toContain('Ctrl+F');
        act(() => {
          container.querySelector<HTMLButtonElement>('button[aria-label="在第 1 行添加评论"]')!.click();
        });
        const draftTa = container.querySelector<HTMLTextAreaElement>('textarea.cc-input')!;
        expect(draftTa.placeholder).toContain('Ctrl+Enter');
      } finally {
        if (origPlatform) Object.defineProperty(Navigator.prototype, 'platform', origPlatform);
      }
    });

    it('enforces WS7 CSS contracts: .v3-session-more-item.danger + coarse :not(.danger):hover, Dark Song Zen #a5b4fc scoping, (0,4,0) is-ok/is-fail hover, and inset -2px :focus-visible', () => {
      const css = readThemeCss();

      // Danger menu item token & coarse hover exclusion
      expect(css).toMatch(
        /\.v3-session-more-item\.danger\s*\{[^}]*color:\s*var\(--red\);[^}]*background:\s*var\(--redwash\);/,
      );
      expect(css).toContain('.v3-session-more-item:not(.danger):hover,');

      // Dark Song Zen #a5b4fc active dock tab & badge excludes light, classic, and monochrome
      expect(css).toContain(
        ":root:not([data-theme='light']):not([data-theme-preset='classic']):not([data-theme-preset='monochrome']) .v5-dock-icon-tab.active,",
      );
      expect(css).toContain(
        ":root:not([data-theme='light']):not([data-theme-preset='classic']):not([data-theme-preset='monochrome']) .cc-dock .v5-dock-icon-tab .v5-dock-tab-badge {",
      );
      const songZenIdx = css.indexOf(
        ":root:not([data-theme='light']):not([data-theme-preset='classic']):not([data-theme-preset='monochrome']) .v5-dock-icon-tab.active,",
      );
      expect(css.slice(songZenIdx, songZenIdx + 360)).toContain('color: #a5b4fc !important;');

      // (0,4,0) .is-ok / .is-fail hover rules
      expect(css).toMatch(/\.cc-mini-btn\.v5-icon-pill-btn\.is-ok:hover:not\(:disabled\)\s*\{[^}]*color:\s*var\(--green/);
      expect(css).toMatch(/\.cc-mini-btn\.v5-icon-pill-btn\.is-fail:hover:not\(:disabled\)\s*\{[^}]*color:\s*var\(--red\)/);

      // WS7 consolidated inset -2px :focus-visible
      const ws7FocusIdx = css.indexOf('/* WS7: Consolidated :focus-visible');
      expect(ws7FocusIdx).toBeGreaterThan(-1);
      const ws7FocusBlock = css.slice(ws7FocusIdx, ws7FocusIdx + 460);
      expect(ws7FocusBlock).toContain('.v5-dock-icon-tab:focus-visible');
      expect(ws7FocusBlock).toContain('.cc-tree-row:focus-visible');
      expect(ws7FocusBlock).toContain('.v3-diff-file-toggle:focus-visible');
      expect(ws7FocusBlock).toContain('.v3-diff-git-popover .v3-session-more-item:focus-visible');
      expect(ws7FocusBlock).toContain('.v3-design-card:focus-visible');
      expect(ws7FocusBlock).toContain('outline: 2px solid var(--accent);');
      expect(ws7FocusBlock).toContain('outline-offset: -2px;');
    });
  });
});
