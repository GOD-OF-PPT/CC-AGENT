// @vitest-environment jsdom
import type { GitDiffFile } from '@cc-agent/protocol';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, tasksApi, type TaskItem } from '../../lib/api';
import { getDiffPreview } from './diffPreviewBudget';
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

function setInputValue(el: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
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

function findButton(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll('button')).find((b) => b.textContent?.includes(text));
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('DiffReviewView load-error StatePanel & unsaved draft protection', () => {
  it('keeps the configured row limit and shares one character budget across rows', () => {
    const lines = Array.from({ length: 1600 }, (_, i) => ({ kind: 'add', oldLine: 0, newLine: i + 1, text: 'x' }));
    expect(getDiffPreview(lines, 1500).hiddenLineCount).toBe(100);
    expect(getDiffPreview(lines, 300).hiddenLineCount).toBe(1300);

    const prefix = { ...lines[0]!, text: 'x'.repeat(3598) };
    const last = { ...lines[1]!, text: 'x🌿y' };
    const preview = getDiffPreview([prefix, last], 300);
    expect(preview.lines).toEqual([prefix, { ...last, text: 'x' }]);
    expect(preview.hiddenLineCount).toBe(0);
    expect(preview.clippedLine).toEqual({ ...last, text: 'x' });
  });

  it('bounds rendered code in unified and split previews and keeps the clipped line anchor', async () => {
    const text = 'export '.repeat(600);
    const file = {
      ...SAMPLE_FILES[0]!,
      lines: [{ kind: 'context' as const, oldLine: 15, newLine: 27, text }],
    };
    vi.spyOn(tasksApi, 'diff').mockResolvedValue({ files: [file], totalAdditions: 0, totalDeletions: 0 });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const renderedCode = () => Array.from(container.querySelectorAll('.cc-diff-code'), (el) => el.textContent);

    try {
      await act(async () => {
        root.render(<DiffReviewView task={makeTask()} comments={[]} onRefresh={async () => {}} />);
      });
      expect(renderedCode().map((line) => line?.length)).toEqual([3600]);
      act(() => findButton(container, '分栏')!.click());
      expect(renderedCode().map((line) => line?.length)).toEqual([1800, 1800]);

      act(() => container.querySelector<HTMLButtonElement>('[aria-label="在旧第 15 行添加评论"]')!.click());
      const draft = container.querySelector<HTMLTextAreaElement>('textarea.cc-input')!;
      act(() => setTextareaValue(draft, '保留原行批注'));
      act(() => findButton(container, '展开完整 Diff')!.click());
      expect(renderedCode()).toEqual([text, text]);
      expect(container.querySelector<HTMLTextAreaElement>('textarea.cc-input')?.value).toBe('保留原行批注');
      expect(file.lines[0]?.text).toBe(text);
    } finally {
      act(() => root.unmount());
    }
  });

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

  it('locks the inline draft input during save, clears only the submitted snapshot, and unlocks with the draft intact on failure', async () => {
    vi.spyOn(tasksApi, 'diff').mockResolvedValue({ files: SAMPLE_FILES, totalAdditions: 3, totalDeletions: 0 });
    const saveDeferred = createDeferred<unknown>();
    const addCommentSpy = vi
      .spyOn(tasksApi, 'addComment')
      .mockImplementationOnce(() => saveDeferred.promise as never);
    const onRefresh = vi.fn(async () => {});

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<DiffReviewView task={makeTask()} comments={[]} onRefresh={onRefresh} />);
      await Promise.resolve();
    });

    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="在第 2 行添加批注"]')!.click());
    act(() => setTextareaValue(container.querySelector('textarea.cc-input')!, '第一版批注'));
    act(() => findButton(container, '保存批注')!.click());

    expect(addCommentSpy).toHaveBeenCalledTimes(1);
    expect(addCommentSpy).toHaveBeenCalledWith('task_diff_1', {
      filePath: 'src/alpha.ts',
      lineNumber: 2,
      side: 'new',
      body: '第一版批注',
    });
    const pendingTextarea = container.querySelector<HTMLTextAreaElement>('textarea.cc-input')!;
    expect(pendingTextarea.disabled).toBe(true);
    expect(findButton(container, '保存中')?.disabled).toBe(true);

    // Simulate text appended during the slow request: only the submitted snapshot may be cleared.
    act(() => setTextareaValue(pendingTextarea, '第一版批注补充说明'));

    await act(async () => {
      saveDeferred.resolve({} as never);
      await Promise.resolve();
      await Promise.resolve();
    });
    const remainingTextarea = container.querySelector<HTMLTextAreaElement>('textarea.cc-input');
    expect(remainingTextarea?.value).toBe('补充说明');
    expect(remainingTextarea?.disabled).toBe(false);
    expect(container.textContent).toContain('保存期间补写的文本已保留在草稿中');

    // Save failure keeps the edited draft and unlocks input for retry.
    act(() => setTextareaValue(remainingTextarea!, '失败保留草稿'));
    addCommentSpy.mockRejectedValueOnce(new ApiError(500, '保存超时'));
    await act(async () => {
      findButton(container, '保存批注')!.click();
      await Promise.resolve();
    });
    const failedTextarea = container.querySelector<HTMLTextAreaElement>('textarea.cc-input');
    expect(failedTextarea?.disabled).toBe(false);
    expect(failedTextarea?.value).toBe('失败保留草稿');
    expect(container.textContent).toContain('保存超时');

    act(() => root.unmount());
  });

  it('does not let file filtering silently switch away from an unsaved draft and guards switching to the filtered file with an editable retained draft bar', async () => {
    vi.spyOn(tasksApi, 'diff').mockResolvedValue({ files: SAMPLE_FILES, totalAdditions: 3, totalDeletions: 0 });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<DiffReviewView task={makeTask()} comments={[]} onRefresh={vi.fn(async () => {})} />);
      await Promise.resolve();
    });

    // Filtering without a draft still jumps to the matching file.
    const filterInput = container.querySelector<HTMLInputElement>('input[aria-label="筛选变更文件"]')!;
    act(() => setInputValue(filterInput, 'beta'));
    expect(container.textContent).toContain('export const beta = true;');
    act(() => setInputValue(filterInput, ''));
    expect(container.textContent).toContain('export const beta = true;');

    const clickFile = (name: string) => {
      const btn = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-nav-item')).find((b) =>
        b.textContent?.includes(name),
      )!;
      act(() => btn.click());
    };
    clickFile('alpha.ts');
    expect(container.textContent).toContain('export const b = 2;');
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="在第 2 行添加批注"]')!.click());
    act(() => setTextareaValue(container.querySelector('textarea.cc-input')!, 'alpha 未保存草稿'));

    // Filtering hides alpha from the file list but must not swap the active file or drop the draft.
    act(() => setInputValue(filterInput, 'beta'));
    expect(container.textContent).toContain('export const b = 2;');
    expect(container.textContent).not.toContain('export const beta = true;');
    expect(container.querySelector<HTMLTextAreaElement>('textarea.cc-input')?.value).toBe('alpha 未保存草稿');

    // Explicitly picking the filtered file goes through the unified draft guard modal.
    const betaBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-nav-item')).find((b) =>
      b.textContent?.includes('beta.ts'),
    )!;
    act(() => betaBtn.click());
    const guard = document.querySelector('[aria-label="未保存的行内批注草稿"]');
    expect(guard).toBeTruthy();
    expect(guard?.textContent).toContain('src/beta.ts');

    act(() => findButton(document.body, '保留草稿并切换')!.click());
    expect(container.textContent).toContain('export const beta = true;');
    const retainedBar = container.querySelector('.cc-diff-retained-draft-bar')!;
    expect(retainedBar.textContent).toContain('src/alpha.ts:L2');
    const retainedTextarea = retainedBar.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="编辑保留的批注草稿"]',
    )!;
    expect(retainedTextarea.value).toBe('alpha 未保存草稿');

    // The retained bar stays editable even while another file is active.
    act(() => setTextareaValue(retainedTextarea, 'alpha 保留条继续编辑'));
    act(() => findButton(retainedBar, '定位到草稿')!.click());
    expect(container.textContent).toContain('export const b = 2;');
    expect(container.querySelector<HTMLTextAreaElement>('textarea.cc-input')?.value).toBe(
      'alpha 保留条继续编辑',
    );

    act(() => root.unmount());
  });

  it('keeps an editable retained draft bar when refresh returns zero files and supports editing then direct save', async () => {
    const diffSpy = vi
      .spyOn(tasksApi, 'diff')
      .mockResolvedValueOnce({ files: SAMPLE_FILES, totalAdditions: 3, totalDeletions: 0 })
      .mockResolvedValueOnce({ files: [], totalAdditions: 0, totalDeletions: 0 });
    const addCommentSpy = vi.spyOn(tasksApi, 'addComment').mockResolvedValue({} as never);
    const onRefresh = vi.fn(async () => {});

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<DiffReviewView task={makeTask()} comments={[]} onRefresh={onRefresh} />);
      await Promise.resolve();
    });

    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="在第 2 行添加批注"]')!.click());
    act(() => setTextareaValue(container.querySelector('textarea.cc-input')!, '刷新到零文件也要保留'));

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="刷新 Diff"]')!.click();
      await Promise.resolve();
    });
    expect(diffSpy).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('当前 worktree 无未合并变更');
    const retainedBar = container.querySelector('.cc-diff-retained-draft-bar')!;
    expect(retainedBar).toBeTruthy();
    expect(retainedBar.textContent).toContain('原文件已不在当前 Diff 中');
    expect(retainedBar.textContent).toContain('src/alpha.ts:L2');
    const retainedTextarea = retainedBar.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="编辑保留的批注草稿"]',
    )!;
    expect(retainedTextarea.value).toBe('刷新到零文件也要保留');
    expect(retainedTextarea.disabled).toBe(false);

    act(() => setTextareaValue(retainedTextarea, '零文件状态下继续编辑并保存'));
    await act(async () => {
      findButton(retainedBar, '直接保存')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(addCommentSpy).toHaveBeenCalledWith('task_diff_1', {
      filePath: 'src/alpha.ts',
      lineNumber: 2,
      side: 'new',
      body: '零文件状态下继续编辑并保存',
    });
    expect(container.querySelector('.cc-diff-retained-draft-bar')).toBeNull();
    expect(container.textContent).toContain('当前 worktree 无未合并变更');

    act(() => root.unmount());
  });

  it('retains draft editability and guards file switches when the original draft file disappears after refresh', async () => {
    vi.spyOn(tasksApi, 'diff')
      .mockResolvedValueOnce({ files: SAMPLE_FILES, totalAdditions: 3, totalDeletions: 0 })
      .mockResolvedValueOnce({
        files: [SAMPLE_FILES[1]!],
        totalAdditions: 1,
        totalDeletions: 0,
      });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<DiffReviewView task={makeTask()} comments={[]} onRefresh={vi.fn(async () => {})} />);
      await Promise.resolve();
    });

    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="在第 2 行添加批注"]')!.click());
    act(() => setTextareaValue(container.querySelector('textarea.cc-input')!, '原文件消失后的草稿'));

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="刷新 Diff"]')!.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('原文件已不在当前 Diff 中');
    const retainedBar = container.querySelector('.cc-diff-retained-draft-bar')!;
    expect(retainedBar).toBeTruthy();
    const retainedTextarea = retainedBar.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="编辑保留的批注草稿"]',
    )!;
    expect(retainedTextarea.value).toBe('原文件消失后的草稿');
    expect(retainedTextarea.disabled).toBe(false);
    act(() => setTextareaValue(retainedTextarea, '文件消失后仍可继续编辑'));

    // Header draft pill and retained locate action remain safe when the file cannot be located inline.
    act(() => container.querySelector<HTMLButtonElement>('.cc-diff-draft-pill')!.click());
    expect(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="编辑保留的批注草稿"]')?.value).toBe(
      '文件消失后仍可继续编辑',
    );
    act(() => findButton(retainedBar, '定位到草稿')!.click());
    expect(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="编辑保留的批注草稿"]')?.value).toBe(
      '文件消失后仍可继续编辑',
    );

    // Selecting the remaining file from the missing-file state goes through the guard modal.
    const viewFirstBtn = findButton(container, '查看 src/beta.ts')!;
    act(() => viewFirstBtn.click());
    expect(document.querySelector('[aria-label="未保存的行内批注草稿"]')).toBeTruthy();
    act(() => findButton(document.body, '保留草稿并切换')!.click());
    expect(container.textContent).toContain('export const beta = true;');
    expect(container.querySelector('.cc-diff-retained-draft-bar')?.textContent).toContain('src/alpha.ts:L2');

    act(() => root.unmount());
  });
});
