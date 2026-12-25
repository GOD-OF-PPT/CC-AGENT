// @vitest-environment jsdom
import type { GitDiffFile } from '@cc-agent/protocol';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, tasksApi, type TaskItem } from '../../lib/api';
import { DiffReviewView } from './DiffReviewView';

const NOW_ISO = '2026-12-25T10:00:00.000Z';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeTask(overrides: Partial<TaskItem> = {}): TaskItem {
  return {
    id: 'task_diff_1', hostId: 'h1', projectId: 'p1', parentTaskId: null, role: 'implementer',
    title: 'Diff 审查错误态与草稿保护回归', description: 'test', harness: 'codex', model: 'gpt-5.4',
    effort: 'high', mode: 'worktree', worktreePath: '/repo/wt', branchName: 'feat/diff-ux',
    baseBranch: 'main', permissionLevel: 'auto_in_worktree', status: 'review', queueOrder: 0,
    queuedOffline: false, createdAt: NOW_ISO, updatedAt: NOW_ISO, ...overrides,
  };
}

const SAMPLE_FILES: GitDiffFile[] = [
  {
    path: 'src/alpha.ts', status: 'modified', additions: 2, deletions: 0,
    lines: [
      { kind: 'context', oldLine: 1, newLine: 1, text: 'export const a = 1;' },
      { kind: 'add', oldLine: 0, newLine: 2, text: 'export const b = 2;' },
    ],
  },
  {
    path: 'src/beta.ts', status: 'modified', additions: 1, deletions: 0,
    lines: [{ kind: 'add', oldLine: 0, newLine: 1, text: 'export const beta = true;' }],
  },
];

function setTextareaValue(el: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function findButton(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll('button')).find((b) => b.textContent?.includes(text));
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('DiffReviewView load-error StatePanel & unsaved draft protection', () => {
  it('renders error StatePanel instead of misleading empty state on loadDiff failure, supports retry, and preserves loaded files on refresh failure', async () => {
    const diffSpy = vi
      .spyOn(tasksApi, 'diff')
      .mockRejectedValueOnce(new ApiError(503, 'Host offline'))
      .mockResolvedValueOnce({ files: [], totalAdditions: 0, totalDeletions: 0 })
      .mockResolvedValueOnce({ files: SAMPLE_FILES, totalAdditions: 3, totalDeletions: 0 })
      .mockRejectedValueOnce(new ApiError(408, 'Request timed out', undefined, { isTimeout: true }));

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<DiffReviewView task={makeTask()} comments={[]} onRefresh={vi.fn(async () => {})} onBack={vi.fn()} />);
      await Promise.resolve();
    });

    expect(container.textContent).toContain('无法加载 worktree Diff');
    expect(container.textContent).toContain('离线');
    expect(container.textContent).toContain('Diff 加载失败');
    expect(container.textContent).not.toContain('当前 worktree 无未合并变更');
    const mergeBtn = findButton(container, '合并到 main');
    expect(mergeBtn?.disabled).toBe(true);
    expect(mergeBtn?.getAttribute('title')).toContain('Diff 加载失败');

    await act(async () => {
      findButton(container, '重试加载')!.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('当前 worktree 无未合并变更');
    expect(container.textContent).not.toContain('无法加载 worktree Diff');

    await act(async () => {
      findButton(container, '重新检查')!.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('export const b = 2;');

    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="在第 2 行添加批注"]')!.click());
    act(() => setTextareaValue(container.querySelector('textarea.cc-input')!, '刷新失败也不能丢失的草稿'));

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="刷新 Diff"]')!.click();
      await Promise.resolve();
    });
    expect(diffSpy).toHaveBeenCalledTimes(4);
    expect(container.textContent).toContain('超时');
    expect(container.textContent).toContain('export const b = 2;');
    expect(container.querySelector<HTMLTextAreaElement>('textarea.cc-input')?.value).toBe('刷新失败也不能丢失的草稿');

    act(() => root.unmount());
  });

  it('guards top 返回工作台 button with two-step confirmation when draftText is non-empty, respects IME composition, and syncs onUnsavedDraftChange', async () => {
    vi.spyOn(tasksApi, 'diff').mockResolvedValue({ files: SAMPLE_FILES, totalAdditions: 3, totalDeletions: 0 });
    const addCommentSpy = vi.spyOn(tasksApi, 'addComment').mockResolvedValue({} as never);
    const onBack = vi.fn();
    const onUnsavedDraftChange = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <DiffReviewView task={makeTask()} comments={[]} onRefresh={vi.fn(async () => {})} onBack={onBack} onUnsavedDraftChange={onUnsavedDraftChange} />,
      );
      await Promise.resolve();
    });

    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="在第 2 行添加批注"]')!.click());
    act(() => setTextareaValue(container.querySelector('textarea.cc-input')!, '   '));
    act(() => findButton(container, '返回工作台')!.click());
    expect(onBack).toHaveBeenCalledTimes(1);

    onBack.mockClear();
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="在第 2 行添加批注"]')!.click());
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea.cc-input')!;
    act(() => setTextareaValue(textarea, '需要补充空值校验'));
    expect(onUnsavedDraftChange).toHaveBeenLastCalledWith(true);
    expect(container.querySelector('.cc-diff-draft-pill')?.textContent).toContain('alpha.ts:L2');

    act(() => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true, bubbles: true }));
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }));
    });
    expect(addCommentSpy).not.toHaveBeenCalled();
    expect(container.querySelector('textarea.cc-input')).toBeTruthy();

    const backBtn = container.querySelector<HTMLButtonElement>('.cc-diff-back-btn')!;
    act(() => backBtn.click());
    expect(onBack).not.toHaveBeenCalled();
    expect(backBtn.textContent).toContain('确认放弃并返回');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(backBtn.textContent).toContain('← 返回工作台');
    expect(onBack).not.toHaveBeenCalled();

    act(() => backBtn.click());
    expect(onBack).not.toHaveBeenCalled();
    act(() => backBtn.click());
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(onUnsavedDraftChange).toHaveBeenLastCalledWith(false);

    act(() => root.unmount());
  });

  it('intercepts file switching when draftText is unsaved, isolates Escape, and supports Keep Draft, Save & Switch, and Discard & Switch', async () => {
    vi.spyOn(tasksApi, 'diff').mockResolvedValue({ files: SAMPLE_FILES, totalAdditions: 3, totalDeletions: 0 });
    const addCommentSpy = vi
      .spyOn(tasksApi, 'addComment')
      .mockRejectedValueOnce(new ApiError(500, '保存超时'))
      .mockResolvedValueOnce({} as never);

    const parentEscapeSpy = vi.fn();
    const onParentEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) parentEscapeSpy();
    };
    window.addEventListener('keydown', onParentEscape);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<DiffReviewView task={makeTask()} comments={[]} onRefresh={vi.fn(async () => {})} />);
        await Promise.resolve();
      });

      act(() => container.querySelector<HTMLButtonElement>('button[aria-label="在第 2 行添加批注"]')!.click());
      act(() => setTextareaValue(container.querySelector('textarea.cc-input')!, '切文件草稿保护验证'));

      const clickFile = (name: string) => {
        const btn = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-nav-item')).find((b) => b.textContent?.includes(name))!;
        act(() => btn.click());
      };
      clickFile('beta.ts');
      expect(document.querySelector('[aria-label="未保存的行内批注草稿"]')).toBeTruthy();
      expect(container.textContent).toContain('export const b = 2;');

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(document.querySelector('[aria-label="未保存的行内批注草稿"]')).toBeNull();
      expect(parentEscapeSpy).not.toHaveBeenCalled();
      expect(container.querySelector<HTMLTextAreaElement>('textarea.cc-input')?.value).toBe('切文件草稿保护验证');

      clickFile('beta.ts');
      act(() => findButton(document.body, '保留草稿并切换')!.click());
      expect(container.textContent).toContain('export const beta = true;');
      expect(container.querySelector('.cc-diff-retained-draft-bar')?.textContent).toContain('src/alpha.ts:L2');

      act(() => container.querySelector<HTMLButtonElement>('button[aria-label="在第 1 行添加批注"]')!.click());
      expect(container.textContent).toContain('当前仍保留着 src/alpha.ts 的未保存批注草稿');

      act(() => findButton(container, '定位到草稿')!.click());
      expect(container.textContent).toContain('export const b = 2;');

      clickFile('beta.ts');
      await act(async () => {
        findButton(document.body, '保存批注并切换')!.click();
        await Promise.resolve();
      });
      expect(addCommentSpy).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain('保存超时');
      expect(container.querySelector<HTMLTextAreaElement>('textarea.cc-input')?.value).toBe('切文件草稿保护验证');

      clickFile('beta.ts');
      await act(async () => {
        findButton(document.body, '保存批注并切换')!.click();
        await Promise.resolve();
      });
      expect(addCommentSpy).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain('export const beta = true;');
      expect(container.querySelector('.cc-diff-retained-draft-bar')).toBeNull();

      act(() => container.querySelector<HTMLButtonElement>('button[aria-label="在第 1 行添加批注"]')!.click());
      act(() => setTextareaValue(container.querySelector('textarea.cc-input')!, '待丢弃草稿'));
      clickFile('alpha.ts');
      act(() => findButton(document.body, '丢弃草稿并切换')!.click());
      expect(container.textContent).toContain('export const b = 2;');
      expect(container.querySelector('textarea.cc-input')).toBeNull();
    } finally {
      window.removeEventListener('keydown', onParentEscape);
      act(() => root.unmount());
    }
  });
});
