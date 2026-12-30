import type { GitDiffFile } from '@cc-agent/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import {
  ApiError,
  externalApi,
  tasksApi,
  type ExternalSessionItem,
  type ProjectItem,
  type TaskDetailResponse,
  type TaskItem,
  type ThreadCheckpointItem,
} from '../../lib/api';
import { RightInspectorDock } from './RightInspectorDock';

function createDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const DEMO_PROJECT: ProjectItem = {
  id: 'prj_tuilan',
  hostId: 'host_win',
  name: 'tuilan-code-recall-poc',
  repoPath: 'E:\\githome\\tuilan-code-recall-poc',
  defaultBranch: 'main',
  safeCommands: [],
  createdAt: '2026-12-22T00:00:00Z',
};

const DEMO_EXTERNAL: ExternalSessionItem = {
  id: 'ext_tuilan',
  hostId: 'host_win',
  harness: 'codex',
  externalId: 'thread_123',
  cwd: 'E:\\githome\\tuilan-code-recall-poc',
  title: 'tuilan recall',
  updatedAt: '2026-12-22T04:00:00Z',
  activeWriting: false,
  syncedAt: '2026-12-22T04:00:00Z',
};

describe('RightInspectorDock external file preview & path isolation', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('rereads a broken task image in place and ignores the old decode and read results', async () => {
    const path = 'assets/chart.png';
    const reply = { path, content: 'YnJva2Vu', size: 6, truncated: false, isBase64: true, mimeType: 'image/png' };
    const oldRead = createDeferred<typeof reply>();
    const read = vi.spyOn(tasksApi, 'readFile')
      .mockResolvedValueOnce(reply)
      .mockReturnValueOnce(oldRead.promise)
      .mockResolvedValueOnce({ ...reply, content: 'bmV3' });
    vi.spyOn(tasksApi, 'files').mockResolvedValue({ items: [] });
    const render = (task: TaskItem) => root.render(
      <RightInspectorDock
        activeTab="files"
        onTabChange={vi.fn()}
        onCollapse={vi.fn()}
        target={{ kind: 'task', task, detail: makeDiffDetail(task), project: DEMO_PROJECT }}
        requestedPreview={{ path }}
        hosts={[]}
        selectedHostId="host_win"
        tasks={[]}
        ws={null}
        theme="light"
        onSelectHost={vi.fn()}
        onRefreshDetail={async () => {}}
        onOpenFullDiff={vi.fn()}
        onSelectTask={vi.fn()}
      />,
    );
    const taskA = makeDiffTask({ id: 'task_image_a' });
    const taskB = makeDiffTask({ id: 'task_image_b' });
    await act(async () => render(taskA));
    const broken = container.querySelector('img.cc-img-preview-el')!;
    act(() => broken.dispatchEvent(new Event('error')));
    expect(container.textContent).toContain('图片数据损坏');
    act(() => findBtn(container, '重新读取图片')!.click());
    expect(read).toHaveBeenNthCalledWith(2, taskA.id, path);
    expect(container.textContent).toContain('正在从宿主机读取文件');

    await act(async () => render(taskB));
    expect(read).toHaveBeenNthCalledWith(3, taskB.id, path);
    await act(async () => oldRead.resolve(reply));
    act(() => broken.dispatchEvent(new Event('error')));
    expect(container.querySelector('img.cc-img-preview-el')?.getAttribute('src')).toContain('bmV3');
    expect(container.textContent).not.toContain('图片数据损坏');
  });

  it('shows external parent directory immediately while loading, resists concurrent loadDirectory overwrite, preserves full external path on refresh, and restores workspace root on < 目录', async () => {
    const dirDeferred = createDeferred<{
      sessionId: string;
      rootPath: string;
      subPath: string;
      items: Array<{ path: string; isDir: boolean; size: number }>;
    }>();
    const fileDeferred = createDeferred<{
      sessionId: string;
      rootPath: string;
      path: string;
      content: string;
      size: number;
      truncated: boolean;
    }>();

    vi.spyOn(externalApi, 'files').mockImplementation(() => dirDeferred.promise);
    const readFileSpy = vi
      .spyOn(externalApi, 'readFile')
      .mockImplementationOnce(() => fileDeferred.promise)
      .mockResolvedValueOnce({
        sessionId: DEMO_EXTERNAL.id,
        rootPath: 'C:\\Users\\KSG\\.tuilan-qa\\device-preview-QmNUOq',
        path: 'pairing-code.txt',
        content: '99887766\n',
        size: 9,
        truncated: false,
      });

    const onTabChange = vi.fn();
    const onClearRequestedPreview = vi.fn();

    await act(async () => {
      root.render(
        <RightInspectorDock
          activeTab="files"
          onTabChange={onTabChange}
          onCollapse={() => {}}
          target={{ kind: 'external', session: DEMO_EXTERNAL, project: DEMO_PROJECT }}
          requestedPreview={{
            path: 'C:/Users/KSG/.tuilan-qa/device-preview-QmNUOq/pairing-code.txt',
          }}
          onClearRequestedPreview={onClearRequestedPreview}
          hosts={[]}
          selectedHostId="host_win"
          tasks={[]}
          ws={null}
          theme="light"
          onSelectHost={() => {}}
          onRefreshDetail={async () => {}}
          onOpenFullDiff={() => {}}
          onSelectTask={() => {}}
        />,
      );
    });

    // While loading: top bar must ALREADY show the external parent folder instead of E:\githome\tuilan-code-recall-poc
    const topPathEl = () => container.querySelector('.cc-dock-path')?.textContent?.trim();
    expect(topPathEl()).toBe('C:\\Users\\KSG\\.tuilan-qa\\device-preview-QmNUOq');
    expect(container.textContent).toContain('外部路径');
    expect(container.textContent).toContain('正在从宿主机读取文件');

    // Concurrent loadDirectory resolves with E:\githome\tuilan-code-recall-poc -> must NOT overwrite focused external file header!
    await act(async () => {
      dirDeferred.resolve({
        sessionId: DEMO_EXTERNAL.id,
        rootPath: 'E:\\githome\\tuilan-code-recall-poc',
        subPath: '',
        items: [{ path: 'config/index.ts', isDir: false, size: 120 }],
      });
      await Promise.resolve();
    });
    expect(topPathEl()).toBe('C:\\Users\\KSG\\.tuilan-qa\\device-preview-QmNUOq');

    // File finishes loading -> content appears & top bar remains external parent dir
    await act(async () => {
      fileDeferred.resolve({
        sessionId: DEMO_EXTERNAL.id,
        rootPath: 'C:\\Users\\KSG\\.tuilan-qa\\device-preview-QmNUOq',
        path: 'pairing-code.txt',
        content: '84920173\n',
        size: 9,
        truncated: false,
      });
      await Promise.resolve();
    });
    expect(container.textContent).toContain('84920173');
    expect(topPathEl()).toBe('C:\\Users\\KSG\\.tuilan-qa\\device-preview-QmNUOq');

    // Clicking top-right refresh must re-request the FULL absolute external path (not bare "pairing-code.txt")
    const refreshBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="重新读取文件"]',
    );
    expect(refreshBtn).not.toBeNull();
    await act(async () => {
      refreshBtn!.click();
      await Promise.resolve();
    });
    expect(readFileSpy).toHaveBeenCalledTimes(2);
    expect(readFileSpy).toHaveBeenNthCalledWith(
      2,
      DEMO_EXTERNAL.id,
      'C:\\Users\\KSG\\.tuilan-qa\\device-preview-QmNUOq\\pairing-code.txt',
    );
    expect(container.textContent).toContain('99887766');

    // Clicking "< 目录" restores the repository tree and workspace root path E:\githome\tuilan-code-recall-poc
    const backBtn = container.querySelector<HTMLButtonElement>('.v3-file-back-btn');
    expect(backBtn).not.toBeNull();
    await act(async () => {
      backBtn!.click();
    });
    expect(topPathEl()).toBe('E:\\githome\\tuilan-code-recall-poc');
  });

  it('shows degraded error banner with retry when preview read times out and recovers in place on retry', async () => {
    vi.spyOn(externalApi, 'files').mockResolvedValue({
      sessionId: DEMO_EXTERNAL.id,
      rootPath: 'C:\\Users\\KSG\\.tuilan-qa\\device-preview-QmNUOq',
      subPath: '',
      items: [{ path: 'pairing-code.txt', isDir: false, size: 9 }],
    });
    const readFileSpy = vi
      .spyOn(externalApi, 'readFile')
      .mockRejectedValueOnce(new ApiError(408, 'Request timed out', undefined, { isTimeout: true }))
      .mockResolvedValueOnce({
        sessionId: DEMO_EXTERNAL.id,
        rootPath: 'C:\\Users\\KSG\\.tuilan-qa\\device-preview-QmNUOq',
        path: 'pairing-code.txt',
        content: '55667788\n',
        size: 9,
        truncated: false,
      });

    await act(async () => {
      root.render(
        <RightInspectorDock
          activeTab="files"
          onTabChange={vi.fn()}
          onCollapse={vi.fn()}
          target={{ kind: 'external', session: DEMO_EXTERNAL, project: DEMO_PROJECT }}
          requestedPreview={{
            path: 'C:/Users/KSG/.tuilan-qa/device-preview-QmNUOq/pairing-code.txt',
          }}
          onClearRequestedPreview={vi.fn()}
          hosts={[]}
          selectedHostId="host_win"
          tasks={[]}
          ws={null}
          theme="light"
          onSelectHost={vi.fn()}
          onRefreshDetail={async () => {}}
          onOpenFullDiff={vi.fn()}
          onSelectTask={vi.fn()}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('.cc-banner-error')?.textContent).toContain('Request timed out');
    expect(container.textContent).not.toContain('正在从宿主机读取文件');
    expect(findBtn(container, '重试读取文件')).toBeTruthy();
    expect(container.querySelector('.cc-dock-path')?.textContent?.trim()).toBe(
      'C:\\Users\\KSG\\.tuilan-qa\\device-preview-QmNUOq',
    );

    await act(async () => {
      findBtn(container, '重试读取文件')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(readFileSpy).toHaveBeenCalledTimes(2);
    expect(readFileSpy).toHaveBeenNthCalledWith(
      2,
      DEMO_EXTERNAL.id,
      'C:\\Users\\KSG\\.tuilan-qa\\device-preview-QmNUOq\\pairing-code.txt',
    );
    expect(container.querySelector('.cc-banner-error')).toBeNull();
    expect(container.textContent).toContain('55667788');
  });
});

const DIFF_NOW_ISO = '2026-12-26T03:30:00.000Z';

function makeDiffTask(overrides: Partial<TaskItem> = {}): TaskItem {
  return {
    id: 'task_dock_diff_1',
    hostId: 'host_win',
    projectId: DEMO_PROJECT.id,
    parentTaskId: null,
    role: 'implementer',
    title: 'Inspector Diff 状态隔离回归',
    description: 'verify inspector diff error isolation',
    harness: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    mode: 'worktree',
    worktreePath: 'E:\\githome\\wt-diff',
    branchName: 'feat/dock-diff-isolation',
    baseBranch: 'main',
    permissionLevel: 'auto_in_worktree',
    status: 'review',
    queueOrder: 0,
    queuedOffline: false,
    createdAt: DIFF_NOW_ISO,
    updatedAt: DIFF_NOW_ISO,
    ...overrides,
  };
}

function makeDiffDetail(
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

const SAMPLE_CHECKPOINT: ThreadCheckpointItem = {
  id: 'ck_turn_2',
  taskId: 'task_dock_diff_1',
  sessionId: 'ses_1',
  turnSeq: 2,
  refName: 'refs/cc-agent/checkpoints/task_dock_diff_1/2',
  baseCommit: 'abc1234',
  label: '第二轮修改',
  authoredFiles: ['src/alpha.ts'],
  additions: 2,
  deletions: 0,
  status: 'captured',
  createdAt: DIFF_NOW_ISO,
};

const SAMPLE_DIFF_FILES: GitDiffFile[] = [
  {
    path: 'src/alpha.ts',
    status: 'modified',
    additions: 2,
    deletions: 0,
    lines: [
      { kind: 'ctx', oldLine: 1, newLine: 1, text: 'export const alpha = 1;' },
      { kind: 'add', oldLine: 0, newLine: 2, text: 'export const alphaGuard = true;' },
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

function setInputVal(el: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function setTextareaVal(el: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function findBtn(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll('button')).find((b) => b.textContent?.includes(text));
}

function mockMatchMedia(matchesFn: (query: string) => boolean) {
  const original = window.matchMedia;
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: matchesFn(query),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
  return () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: original,
    });
  };
}

describe('RightInspectorDock Diff load-error vs action-error isolation & guards', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('bounds an Inspector Diff line and keeps its original line and note after expansion', async () => {
    const task = makeDiffTask();
    const text = 'a'.repeat(3600) + 'hidden tail';
    const file = { ...SAMPLE_DIFF_FILES[0]!, lines: [{ kind: 'add', oldLine: 0, newLine: 44, text }] };
    vi.spyOn(tasksApi, 'diff').mockResolvedValue({ files: [file], totalAdditions: 1, totalDeletions: 0 });
    const detail = makeDiffDetail(task, { comments: [{
      id: 'comment-long-line', taskId: task.id, filePath: file.path, lineNumber: 44, side: 'new',
      body: '原行批注', sentToAgent: false, resolvedAt: null, createdAt: DIFF_NOW_ISO,
    }] });
    await act(async () => root.render(
      <RightInspectorDock
        activeTab="diff"
        onTabChange={vi.fn()}
        onCollapse={vi.fn()}
        target={{ kind: 'task', task, detail, project: DEMO_PROJECT }}
        hosts={[]}
        selectedHostId="host_win"
        tasks={[]}
        ws={null}
        theme="light"
        onSelectHost={vi.fn()}
        onRefreshDetail={async () => {}}
        onOpenFullDiff={vi.fn()}
        onSelectTask={vi.fn()}
      />,
    ));
    expect(container.querySelector('.cc-diff-code')?.textContent?.length).toBe(3600);
    expect(container.querySelector('.cc-diff-ln')?.textContent).toBe('44');
    expect(container.textContent).toContain('原行批注');
    act(() => findBtn(container, '展开完整 Diff')!.click());
    expect(container.querySelector('.cc-diff-code')?.textContent).toBe(text);
    expect(container.textContent).toContain('原行批注');
  });

  it('shows non-dismissable load error StatePanel instead of empty state for both working & turn scopes, deduplicates in-flight same-scope refresh, and recovers on retry', async () => {
    const workingRetryDeferred = createDeferred<{
      files: GitDiffFile[];
      totalAdditions: number;
      totalDeletions: number;
    }>();
    const diffSpy = vi
      .spyOn(tasksApi, 'diff')
      .mockRejectedValueOnce(new ApiError(503, 'Host offline'))
      .mockImplementationOnce(() => workingRetryDeferred.promise);
    const ckDiffSpy = vi
      .spyOn(tasksApi, 'checkpointDiff')
      .mockRejectedValueOnce(new ApiError(408, 'Request timed out', undefined, { isTimeout: true }))
      .mockResolvedValueOnce({
        files: [SAMPLE_DIFF_FILES[0]!],
        totalAdditions: 2,
        totalDeletions: 0,
      });

    const task = makeDiffTask();
    await act(async () => {
      root.render(
        <RightInspectorDock
          activeTab="diff"
          onTabChange={vi.fn()}
          onCollapse={vi.fn()}
          checkpoints={[SAMPLE_CHECKPOINT]}
          target={{ kind: 'task', task, detail: makeDiffDetail(task, { checkpoints: [SAMPLE_CHECKPOINT] }), project: DEMO_PROJECT }}
          hosts={[]}
          selectedHostId="host_win"
          tasks={[]}
          ws={null}
          theme="light"
          onSelectHost={vi.fn()}
          onRefreshDetail={async () => {}}
          onOpenFullDiff={vi.fn()}
          onSelectTask={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    // Initial working load failure: dedicated StatePanel with Retry, NO close button, NO misleading empty text
    expect(container.querySelector('.cc-state-panel.is-error')).not.toBeNull();
    expect(container.textContent).toContain('无法加载实时 Git Diff');
    expect(container.textContent).toContain('离线');
    expect(container.textContent).toContain('加载失败');
    expect(container.textContent).not.toContain('当前 worktree 暂无未提交改动');
    expect(container.querySelector('button[aria-label="关闭提示"]')).toBeNull();

    // Retry starts deferred request; Git menu refresh must be disabled & duplicate same-scope calls blocked
    act(() => {
      findBtn(container, '重试加载')!.click();
    });
    expect(diffSpy).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('正在计算实时 Git Diff');

    const gitBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-haspopup') === 'menu' && b.textContent?.includes('Git'),
    ) as HTMLButtonElement;
    act(() => {
      gitBtn.click();
    });
    const gitRefreshItem = findBtn(container, '刷新实时 Diff')!;
    expect(gitRefreshItem.disabled).toBe(true);
    act(() => {
      gitRefreshItem.click();
    });
    expect(diffSpy).toHaveBeenCalledTimes(2);

    // Resolve retry with genuine empty working tree
    await act(async () => {
      workingRetryDeferred.resolve({ files: [], totalAdditions: 0, totalDeletions: 0 });
      await Promise.resolve();
    });
    expect(container.querySelector('.cc-state-panel.is-error')).toBeNull();
    expect(container.textContent).toContain('当前 worktree 暂无未提交改动');

    // Switch to turn scope -> fails with timeout -> non-dismissable error StatePanel (not turn empty state)
    await act(async () => {
      findBtn(container, '本轮 Turn')!.click();
      await Promise.resolve();
    });
    expect(ckDiffSpy).toHaveBeenCalledWith(task.id, 2, 'turn');
    expect(container.querySelector('.cc-state-panel.is-error')).not.toBeNull();
    expect(container.textContent).toContain('无法加载本轮回合 Diff');
    expect(container.textContent).toContain('超时');
    expect(container.textContent).not.toContain('该检查点本轮无新增文件改动');
    expect(container.querySelector('button[aria-label="关闭提示"]')).toBeNull();

    // Retry turn diff -> succeeds via tasksApi.checkpointDiff(taskId, 2, 'turn')
    await act(async () => {
      findBtn(container, '重试加载')!.click();
      await Promise.resolve();
    });
    expect(ckDiffSpy).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('export const alphaGuard = true;');
  });

  it('keeps loaded Diff and multi-line draft mounted on addComment error, locks Enter/Escape/save while busy, respects IME 229, and only clears draft after save succeeds', async () => {
    const restoreMedia = mockMatchMedia((q) => q.includes('pointer: fine') || q.includes('hover: hover'));
    const firstSaveDeferred = createDeferred<unknown>();
    const diffSpy = vi.spyOn(tasksApi, 'diff').mockResolvedValue({
      files: SAMPLE_DIFF_FILES,
      totalAdditions: 3,
      totalDeletions: 0,
    });
    const addCommentSpy = vi
      .spyOn(tasksApi, 'addComment')
      .mockImplementationOnce(() => firstSaveDeferred.promise as never)
      .mockResolvedValueOnce({} as never);
    const onRefreshDetail = vi.fn().mockRejectedValueOnce(new Error('detail refresh failed'));

    const parentEscapeSpy = vi.fn();
    const onParentEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing && e.keyCode !== 229) {
        parentEscapeSpy();
      }
    };
    window.addEventListener('keydown', onParentEscape);

    const task = makeDiffTask();
    const renderDock = (detailOverride?: TaskDetailResponse) =>
      root.render(
        <RightInspectorDock
          activeTab="diff"
          onTabChange={vi.fn()}
          onCollapse={vi.fn()}
          target={{ kind: 'task', task: { ...task }, detail: detailOverride ?? makeDiffDetail(task), project: DEMO_PROJECT }}
          hosts={[]}
          selectedHostId="host_win"
          tasks={[]}
          ws={null}
          theme="dark"
          onSelectHost={vi.fn()}
          onRefreshDetail={onRefreshDetail}
          onOpenFullDiff={vi.fn()}
          onSelectTask={vi.fn()}
        />,
      );

    try {
      await act(async () => {
        renderDock();
        await Promise.resolve();
      });
      expect(diffSpy).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain('export const alphaGuard = true;');

      // Re-rendering with a new target wrapper (streaming event) must NOT re-fetch diff
      await act(async () => {
        renderDock(makeDiffDetail(task));
        await Promise.resolve();
      });
      expect(diffSpy).toHaveBeenCalledTimes(1);

      // Click L1 then Shift+click L2 -> multi-line draft range L1–L2
      const alphaRows = Array.from(container.querySelectorAll<HTMLDivElement>('.cc-diff-row'));
      act(() => {
        alphaRows[0]!.click();
      });
      act(() => {
        alphaRows[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
      });
      expect(container.textContent).toContain('多行批注范围 L1–L2');

      const draftInput = container.querySelector<HTMLInputElement>('.v3-diff-draft-box input.cc-input')!;
      act(() => {
        setInputVal(draftInput, '请补充边界空值校验');
      });

      // IME 229 / isComposing must not trigger Enter save or Escape cancel
      act(() => {
        draftInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
        draftInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true }));
      });
      expect(addCommentSpy).not.toHaveBeenCalled();
      expect(container.querySelector('.v3-diff-draft-box')).not.toBeNull();

      // Trigger save via Enter -> enters busy state
      act(() => {
        draftInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      });
      expect(addCommentSpy).toHaveBeenCalledTimes(1);

      // Re-entry while busy: second Enter, line click and Escape must be locked
      act(() => {
        draftInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        draftInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        alphaRows[0]!.click();
      });
      expect(addCommentSpy).toHaveBeenCalledTimes(1);
      expect(parentEscapeSpy).not.toHaveBeenCalled();
      expect(container.querySelector('.v3-diff-draft-box')).not.toBeNull();
      expect(container.textContent).toContain('多行批注范围 L1–L2');
      expect(container.querySelector<HTMLInputElement>('.v3-diff-draft-box input.cc-input')?.value).toBe('请补充边界空值校验');
      expect(findBtn(container.querySelector('.v3-diff-draft-box')!, '取消')?.disabled).toBe(true);
      expect(findBtn(container.querySelector('.v3-diff-draft-box')!, '保存中')?.disabled).toBe(true);

      // Reject with 429 quota/rate-limit -> independent close-only error banner, diff & draft stay mounted!
      await act(async () => {
        firstSaveDeferred.reject(new ApiError(429, 'HTTP 429'));
        await Promise.resolve();
      });
      const actionBanner = container.querySelector('.cc-banner-error')!;
      expect(actionBanner).not.toBeNull();
      expect(actionBanner.textContent).toContain('配额');
      expect(findBtn(actionBanner, '重试')).toBeUndefined();
      expect(actionBanner.querySelector('button[aria-label="关闭提示"]')).not.toBeNull();
      expect(container.textContent).toContain('export const alphaGuard = true;');
      expect(container.textContent).toContain('export const beta = true;');
      expect(container.querySelector<HTMLInputElement>('.v3-diff-draft-box input.cc-input')?.value).toBe('请补充边界空值校验');
      expect(container.textContent).toContain('多行批注范围 L1–L2');

      // Dismissing action error banner MUST NOT show empty state or wipe diff/draft
      act(() => {
        actionBanner.querySelector<HTMLButtonElement>('button[aria-label="关闭提示"]')!.click();
      });
      expect(container.querySelector('.cc-banner-error')).toBeNull();
      expect(container.textContent).not.toContain('当前 worktree 暂无未提交改动');
      expect(container.textContent).toContain('export const alphaGuard = true;');
      expect(container.querySelector<HTMLInputElement>('.v3-diff-draft-box input.cc-input')?.value).toBe('请补充边界空值校验');

      // Retry via original "保存批注" button -> succeeds with preserved range & text; detail refresh fails -> shows honest notice and clears draft
      await act(async () => {
        findBtn(container.querySelector('.v3-diff-draft-box')!, '保存批注')!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(addCommentSpy).toHaveBeenNthCalledWith(2, task.id, {
        filePath: 'src/alpha.ts',
        lineNumber: 1,
        endLine: 2,
        side: 'new',
        body: '请补充边界空值校验',
      });
      expect(container.querySelector('.v3-diff-draft-box')).toBeNull();
      expect(container.textContent).toContain('批注已保存，但刷新详情失败');

      // Idle Escape closes a freshly opened draft box in capture phase without leaking to parent Escape handler
      act(() => {
        container.querySelectorAll<HTMLDivElement>('.cc-diff-row')[0]!.click();
      });
      expect(container.querySelector('.v3-diff-draft-box')).not.toBeNull();
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(container.querySelector('.v3-diff-draft-box')).toBeNull();
      expect(parentEscapeSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', onParentEscape);
      restoreMedia();
    }
  });

  it('preserves loaded Diff on refresh failure and across sendComments, resolve/delete comment, commit, merge, and mobile refresh actions', async () => {
    const restoreMedia = mockMatchMedia((q) => q.includes('max-width: 920px') || q.includes('pointer: coarse'));
    const mobileRefreshDeferred = createDeferred<{
      files: GitDiffFile[];
      totalAdditions: number;
      totalDeletions: number;
    }>();
    const diffSpy = vi
      .spyOn(tasksApi, 'diff')
      .mockResolvedValueOnce({ files: SAMPLE_DIFF_FILES, totalAdditions: 3, totalDeletions: 0 })
      .mockImplementationOnce(() => mobileRefreshDeferred.promise)
      .mockResolvedValueOnce({ files: [], totalAdditions: 0, totalDeletions: 0 });
    const sendSpy = vi.spyOn(tasksApi, 'sendComments').mockRejectedValueOnce(new ApiError(403, 'Forbidden'));
    const resolveSpy = vi.spyOn(tasksApi, 'resolveComment').mockRejectedValueOnce(new ApiError(500, '解决失败'));
    const deleteSpy = vi.spyOn(tasksApi, 'deleteComment').mockRejectedValueOnce(new ApiError(500, '删除失败'));
    const finishSpy = vi
      .spyOn(tasksApi, 'finish')
      .mockRejectedValueOnce(new ApiError(500, '提交冲突'))
      .mockRejectedValueOnce(new ApiError(409, '合并冲突'))
      .mockResolvedValueOnce({ ok: true } as never);
    const draftPrSpy = vi
      .spyOn(tasksApi, 'draftPr')
      .mockResolvedValueOnce({ title: 'feat: dock diff', body: 'details', baseBranch: 'main', branchName: 'feat/dock-diff-isolation' } as never);
    const createPrSpy = vi.spyOn(tasksApi, 'createPr').mockRejectedValueOnce(new ApiError(500, '创建 PR 异常'));
    const captureCkSpy = vi.spyOn(tasksApi, 'captureCheckpoint').mockRejectedValueOnce(new ApiError(500, '打点失败'));
    const onRefreshDetail = vi.fn().mockRejectedValueOnce(new Error('detail sync error'));

    const task = makeDiffTask();
    const existingComment = {
      id: 'cmt_1',
      taskId: task.id,
      filePath: 'src/alpha.ts',
      lineNumber: 2,
      endLine: null,
      side: 'new' as const,
      body: '现有待发批注',
      sentToAgent: false,
      resolvedAt: null,
      createdAt: DIFF_NOW_ISO,
    };

    try {
      await act(async () => {
        root.render(
          <RightInspectorDock
            activeTab="diff"
            onTabChange={vi.fn()}
            onCollapse={vi.fn()}
            checkpoints={[SAMPLE_CHECKPOINT]}
            target={{
              kind: 'task',
              task,
              detail: makeDiffDetail(task, { comments: [existingComment], checkpoints: [SAMPLE_CHECKPOINT] }),
              project: DEMO_PROJECT,
            }}
            hosts={[]}
            selectedHostId="host_win"
            tasks={[]}
            ws={null}
            theme="light"
            onSelectHost={vi.fn()}
            onRefreshDetail={onRefreshDetail}
            onOpenFullDiff={vi.fn()}
            onSelectTask={vi.fn()}
          />,
        );
        await Promise.resolve();
      });

      // 1. Mobile refresh button locks while in-flight and preserves loaded Diff on refresh failure
      const mobileRefreshBtn = container.querySelector<HTMLButtonElement>('button[aria-label="刷新"]')!;
      expect(mobileRefreshBtn.disabled).toBe(false);
      act(() => {
        mobileRefreshBtn.click();
      });
      expect(diffSpy).toHaveBeenCalledTimes(2);
      expect(mobileRefreshBtn.disabled).toBe(true);
      expect(container.textContent).toContain('export const alphaGuard = true;');
      act(() => {
        mobileRefreshBtn.click();
      });
      expect(diffSpy).toHaveBeenCalledTimes(2);

      await act(async () => {
        mobileRefreshDeferred.reject(new ApiError(408, 'Request timed out', undefined, { isTimeout: true }));
        await Promise.resolve();
      });
      expect(mobileRefreshBtn.disabled).toBe(false);
      expect(container.textContent).toContain('超时');
      expect(container.textContent).toContain('export const alphaGuard = true;');
      // Dismiss refresh error banner -> preserved Diff files stay visible (never empty state)
      act(() => {
        container.querySelector<HTMLButtonElement>('.cc-banner-error button[aria-label="关闭提示"]')!.click();
      });
      expect(container.textContent).toContain('export const alphaGuard = true;');
      expect(container.textContent).not.toContain('当前 worktree 暂无未提交改动');

      // 2. sendComments 403 permission failure -> close-only banner, loaded Diff intact
      await act(async () => {
        findBtn(container, '发回 1 条批注')!.click();
        await Promise.resolve();
      });
      expect(sendSpy).toHaveBeenCalledWith(task.id);
      expect(container.querySelector('.cc-banner-error')?.textContent).toContain('无权');
      expect(findBtn(container.querySelector('.cc-banner-error')!, '重试')).toBeUndefined();
      expect(container.textContent).toContain('export const alphaGuard = true;');

      // 3. resolveComment failure -> loaded Diff & note intact
      await act(async () => {
        findBtn(container.querySelector('.v3-diff-note')!, '解决')!.click();
        await Promise.resolve();
      });
      expect(resolveSpy).toHaveBeenCalledWith(task.id, 'cmt_1', true);
      expect(container.querySelector('.cc-banner-error')?.textContent).toContain('解决失败');
      expect(container.textContent).toContain('现有待发批注');

      // 4. deleteComment requires two-step arm confirmation and preserves Diff on failure
      const delBtn = container.querySelector<HTMLButtonElement>('button[aria-label="删除批注 L2"]')!;
      act(() => {
        delBtn.click();
      });
      expect(deleteSpy).not.toHaveBeenCalled();
      expect(delBtn.textContent).toContain('确认删除');
      await act(async () => {
        delBtn.click();
        await Promise.resolve();
      });
      expect(deleteSpy).toHaveBeenCalledWith(task.id, 'cmt_1');
      expect(container.querySelector('.cc-banner-error')?.textContent).toContain('删除失败');
      expect(container.textContent).toContain('export const alphaGuard = true;');

      // 5. Commit failure keeps Commit drawer & input intact; subsequent commit success refreshes diff even if onRefreshDetail rejects
      const gitBtn = Array.from(container.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-haspopup') === 'menu' && b.textContent?.includes('Git'),
      ) as HTMLButtonElement;
      act(() => {
        gitBtn.click();
      });
      act(() => {
        findBtn(container, '提交 Commit')!.click();
      });
      const commitInput = container.querySelector<HTMLInputElement>('.v3-diff-subcard input.cc-input')!;
      act(() => {
        setInputVal(commitInput, 'fix: keep diff mounted');
      });
      await act(async () => {
        findBtn(container, '确认 Commit')!.click();
        await Promise.resolve();
      });
      expect(finishSpy).toHaveBeenNthCalledWith(1, task.id, 'commit', 'fix: keep diff mounted');
      expect(container.querySelector('.cc-banner-error')?.textContent).toContain('提交冲突');
      expect(container.querySelector<HTMLInputElement>('.v3-diff-subcard input.cc-input')?.value).toBe('fix: keep diff mounted');
      expect(container.textContent).toContain('export const alphaGuard = true;');

      // 6. Merge two-step arm confirmation & error keeps loaded Diff mounted
      act(() => {
        gitBtn.click();
      });
      const mergeItem = findBtn(container, '合并回 main')!;
      act(() => {
        mergeItem.click();
      });
      expect(finishSpy).toHaveBeenCalledTimes(1);
      expect(mergeItem.textContent).toContain('再次点击确认合并回 main');
      await act(async () => {
        mergeItem.click();
        await Promise.resolve();
      });
      expect(finishSpy).toHaveBeenNthCalledWith(2, task.id, 'merge');
      expect(container.querySelector('.cc-banner-error')?.textContent).toContain('合并冲突');
      expect(container.textContent).toContain('export const alphaGuard = true;');

      // 7. PR create failure keeps PR drawer & title intact; checkpoint capture failure keeps Rewind drawer & Diff intact
      act(() => {
        gitBtn.click();
      });
      await act(async () => {
        findBtn(container, '生成 PR')!.click();
        await Promise.resolve();
      });
      expect(draftPrSpy).toHaveBeenCalledWith(task.id);
      await act(async () => {
        findBtn(container, '确认创建 PR')!.click();
        await Promise.resolve();
      });
      expect(createPrSpy).toHaveBeenCalledWith(task.id, { title: 'feat: dock diff', body: 'details' });
      expect(container.querySelector('.cc-banner-error')?.textContent).toContain('创建 PR 异常');
      expect(container.textContent).toContain('推送分支并创建 GitHub PR');
      expect(container.textContent).toContain('export const alphaGuard = true;');

      act(() => {
        gitBtn.click();
      });
      act(() => {
        findBtn(container, '检查点与回退')!.click();
      });
      await act(async () => {
        findBtn(container, '+ 手动打点')!.click();
        await Promise.resolve();
      });
      expect(captureCkSpy).toHaveBeenCalledWith(task.id, '手动快照');
      expect(container.querySelector('.cc-banner-error')?.textContent).toContain('打点失败');
      expect(container.textContent).toContain('export const alphaGuard = true;');

      // 8. Subsequent commit success refreshes diff even if onRefreshDetail rejects
      await act(async () => {
        findBtn(container, '确认 Commit')!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(finishSpy).toHaveBeenNthCalledWith(3, task.id, 'commit', 'fix: keep diff mounted');
      expect(diffSpy).toHaveBeenCalledTimes(3);
      expect(container.textContent).toContain('已提交当前工作区变更，但刷新最新 Diff 失败');
    } finally {
      restoreMedia();
    }
  });

  it('recovers Diff loading cleanly after leaving turn scope via files tab, external/project target, or direct task switch (no stuck loading state)', async () => {
    const taskA = makeDiffTask({ id: 'task_turn_a', title: 'Task A' });
    const taskB = makeDiffTask({ id: 'task_turn_b', title: 'Task B' });
    const ckA: ThreadCheckpointItem = {
      ...SAMPLE_CHECKPOINT,
      id: 'ck_a_2',
      taskId: taskA.id,
      turnSeq: 2,
    };
    const ckB: ThreadCheckpointItem = {
      ...SAMPLE_CHECKPOINT,
      id: 'ck_b_5',
      taskId: taskB.id,
      turnSeq: 5,
    };

    const diffSpy = vi.spyOn(tasksApi, 'diff').mockImplementation(async (taskId) => ({
      files: [
        {
          path: `src/${taskId}.ts`,
          status: 'modified',
          additions: 1,
          deletions: 0,
          lines: [{ kind: 'add', oldLine: 0, newLine: 1, text: `export const id = '${taskId}';` }],
        },
      ],
      totalAdditions: 1,
      totalDeletions: 0,
    }));
    const ckDiffSpy = vi.spyOn(tasksApi, 'checkpointDiff').mockImplementation(async (taskId, turnSeq) => ({
      files: [
        {
          path: `src/${taskId}-turn-${turnSeq}.ts`,
          status: 'modified',
          additions: 1,
          deletions: 0,
          lines: [{ kind: 'add', oldLine: 0, newLine: 1, text: `export const turn = '${taskId}#${turnSeq}';` }],
        },
      ],
      totalAdditions: 1,
      totalDeletions: 0,
    }));
    vi.spyOn(tasksApi, 'files').mockResolvedValue({
      items: [{ path: 'README.md', isDir: false, size: 10 }],
    });

    const renderState = async (
      activeTab: 'diff' | 'files',
      target:
        | { kind: 'task'; task: TaskItem; detail: TaskDetailResponse; project: ProjectItem }
        | { kind: 'external'; session: ExternalSessionItem; project: ProjectItem }
        | { kind: 'project'; project: ProjectItem },
      checkpoints?: ThreadCheckpointItem[],
    ) => {
      await act(async () => {
        root.render(
          <RightInspectorDock
            activeTab={activeTab}
            onTabChange={vi.fn()}
            onCollapse={vi.fn()}
            checkpoints={checkpoints}
            target={target}
            hosts={[]}
            selectedHostId="host_win"
            tasks={[]}
            ws={null}
            theme="light"
            onSelectHost={vi.fn()}
            onRefreshDetail={async () => {}}
            onOpenFullDiff={vi.fn()}
            onSelectTask={vi.fn()}
          />,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    // Start on Task A in diff tab -> switch to turn scope
    await renderState('diff', { kind: 'task', task: taskA, detail: makeDiffDetail(taskA, { checkpoints: [ckA] }), project: DEMO_PROJECT }, [ckA]);
    expect(container.textContent).toContain(`export const id = '${taskA.id}';`);
    await act(async () => {
      findBtn(container, '本轮 Turn')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ckDiffSpy).toHaveBeenCalledWith(taskA.id, 2, 'turn');
    expect(container.textContent).toContain(`export const turn = '${taskA.id}#2';`);

    // Scenario A: Switch to files tab -> switch to Task B -> switch back to diff tab
    await renderState('files', { kind: 'task', task: taskA, detail: makeDiffDetail(taskA, { checkpoints: [ckA] }), project: DEMO_PROJECT }, [ckA]);
    await renderState('files', { kind: 'task', task: taskB, detail: makeDiffDetail(taskB, { checkpoints: [ckB] }), project: DEMO_PROJECT }, [ckB]);
    diffSpy.mockClear();
    ckDiffSpy.mockClear();
    await renderState('diff', { kind: 'task', task: taskB, detail: makeDiffDetail(taskB, { checkpoints: [ckB] }), project: DEMO_PROJECT }, [ckB]);
    expect(diffSpy).toHaveBeenCalledTimes(1);
    expect(diffSpy).toHaveBeenCalledWith(taskB.id);
    expect(ckDiffSpy).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('正在计算实时 Git Diff');
    expect(container.textContent).toContain(`export const id = '${taskB.id}';`);

    // Scenario B1: On Task B in turn scope -> switch to external target (activeTaskId===null) -> switch back to Task A
    await act(async () => {
      findBtn(container, '本轮 Turn')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ckDiffSpy).toHaveBeenCalledWith(taskB.id, 5, 'turn');
    await renderState('diff', { kind: 'external', session: DEMO_EXTERNAL, project: DEMO_PROJECT }, []);
    diffSpy.mockClear();
    ckDiffSpy.mockClear();
    await renderState('diff', { kind: 'task', task: taskA, detail: makeDiffDetail(taskA, { checkpoints: [ckA] }), project: DEMO_PROJECT }, [ckA]);
    expect(diffSpy).toHaveBeenCalledTimes(1);
    expect(diffSpy).toHaveBeenCalledWith(taskA.id);
    expect(ckDiffSpy).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('正在计算实时 Git Diff');
    expect(container.textContent).toContain(`export const id = '${taskA.id}';`);

    // Scenario B2: On Task A in turn scope -> switch to project target (activeTaskId===null) -> switch back to Task B
    await act(async () => {
      findBtn(container, '本轮 Turn')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ckDiffSpy).toHaveBeenCalledWith(taskA.id, 2, 'turn');
    await renderState('diff', { kind: 'project', project: DEMO_PROJECT }, []);
    diffSpy.mockClear();
    ckDiffSpy.mockClear();
    await renderState('diff', { kind: 'task', task: taskB, detail: makeDiffDetail(taskB, { checkpoints: [ckB] }), project: DEMO_PROJECT }, [ckB]);
    expect(diffSpy).toHaveBeenCalledTimes(1);
    expect(diffSpy).toHaveBeenCalledWith(taskB.id);
    expect(ckDiffSpy).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('正在计算实时 Git Diff');
    expect(container.textContent).toContain(`export const id = '${taskB.id}';`);

    // Scenario C: Direct task switch from turn scope stays clean with zero stale checkpointDiff call
    await act(async () => {
      findBtn(container, '本轮 Turn')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ckDiffSpy).toHaveBeenCalledWith(taskB.id, 5, 'turn');
    diffSpy.mockClear();
    ckDiffSpy.mockClear();
    await renderState('diff', { kind: 'task', task: taskA, detail: makeDiffDetail(taskA, { checkpoints: [ckA] }), project: DEMO_PROJECT }, [ckA]);
    expect(diffSpy).toHaveBeenCalledTimes(1);
    expect(diffSpy).toHaveBeenCalledWith(taskA.id);
    expect(ckDiffSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain(`export const id = '${taskA.id}';`);
  });

  it('yields Escape to armed deleteNoteConfirm and mergeConfirm before closing draftRange or Git menu without leaking to parent Escape', async () => {
    const restoreMedia = mockMatchMedia((q) => q.includes('pointer: fine') || q.includes('hover: hover'));
    vi.spyOn(tasksApi, 'diff').mockResolvedValue({
      files: SAMPLE_DIFF_FILES,
      totalAdditions: 3,
      totalDeletions: 0,
    });
    const deleteSpy = vi.spyOn(tasksApi, 'deleteComment').mockResolvedValue({} as never);
    const finishSpy = vi.spyOn(tasksApi, 'finish').mockResolvedValue({ ok: true } as never);

    const parentEscapeSpy = vi.fn();
    const onParentEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing && e.keyCode !== 229) {
        parentEscapeSpy();
      }
    };
    window.addEventListener('keydown', onParentEscape);

    const task = makeDiffTask();
    const existingComment = {
      id: 'cmt_esc_1',
      taskId: task.id,
      filePath: 'src/alpha.ts',
      lineNumber: 2,
      endLine: null,
      side: 'new' as const,
      body: '待删除的已有批注',
      sentToAgent: false,
      resolvedAt: null,
      createdAt: DIFF_NOW_ISO,
    };

    try {
      await act(async () => {
        root.render(
          <RightInspectorDock
            activeTab="diff"
            onTabChange={vi.fn()}
            onCollapse={vi.fn()}
            target={{
              kind: 'task',
              task,
              detail: makeDiffDetail(task, { comments: [existingComment] }),
              project: DEMO_PROJECT,
            }}
            hosts={[]}
            selectedHostId="host_win"
            tasks={[]}
            ws={null}
            theme="dark"
            onSelectHost={vi.fn()}
            onRefreshDetail={async () => {}}
            onOpenFullDiff={vi.fn()}
            onSelectTask={vi.fn()}
          />,
        );
        await Promise.resolve();
      });

      // 1. Open draft comment box and type unsaved text
      act(() => {
        container.querySelectorAll<HTMLDivElement>('.cc-diff-row')[0]!.click();
      });
      const draftInput = () => container.querySelector<HTMLInputElement>('.v3-diff-draft-box input.cc-input');
      expect(draftInput()).not.toBeNull();
      act(() => {
        setInputVal(draftInput()!, '保留这段未保存草稿');
      });

      // 2. Arm deleteNoteConfirm on an existing note
      const delBtn = container.querySelector<HTMLButtonElement>('button[aria-label="删除批注 L2"]')!;
      act(() => {
        delBtn.click();
      });
      expect(delBtn.textContent).toContain('确认删除');
      expect(deleteSpy).not.toHaveBeenCalled();

      // 3. First Escape disarms deleteNoteConfirm ONLY -> draftRange & draftCommentBody stay intact!
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(delBtn.textContent).toBe('×');
      expect(draftInput()).not.toBeNull();
      expect(draftInput()!.value).toBe('保留这段未保存草稿');
      expect(parentEscapeSpy).not.toHaveBeenCalled();

      // 4. Arm deleteNoteConfirm again and dispatch Escape from inside draft input -> still disarms deleteNoteConfirm first
      act(() => {
        delBtn.click();
      });
      expect(delBtn.textContent).toContain('确认删除');
      act(() => {
        draftInput()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(delBtn.textContent).toBe('×');
      expect(draftInput()).not.toBeNull();
      expect(draftInput()!.value).toBe('保留这段未保存草稿');
      expect(parentEscapeSpy).not.toHaveBeenCalled();

      // 5. Next Escape (with no confirm armed) dismisses draftRange & clears body without leaking to parent
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(draftInput()).toBeNull();
      expect(parentEscapeSpy).not.toHaveBeenCalled();

      // 6. Git menu yields first Escape to armed mergeConfirm, then closes menu on second Escape
      const gitBtn = Array.from(container.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-haspopup') === 'menu' && b.textContent?.includes('Git'),
      ) as HTMLButtonElement;
      act(() => {
        gitBtn.click();
      });
      const mergeItem = () => findBtn(container, '合并回 main');
      act(() => {
        mergeItem()!.click();
      });
      expect(mergeItem()!.textContent).toContain('再次点击确认合并回 main');
      expect(finishSpy).not.toHaveBeenCalled();

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(container.querySelector('.v3-diff-git-popover')).not.toBeNull();
      expect(mergeItem()!.textContent).toBe('合并回 main');
      expect(parentEscapeSpy).not.toHaveBeenCalled();

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(container.querySelector('.v3-diff-git-popover')).toBeNull();
      expect(parentEscapeSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', onParentEscape);
      restoreMedia();
    }
  });

  it('keeps preserved Diff mounted during refresh failure with inline status, retry banner recovery for both working and turn scopes', async () => {
    const restoreMedia = mockMatchMedia((q) => q.includes('max-width: 920px') || q.includes('pointer: coarse'));
    const workingRefreshDeferred = createDeferred<{
      files: GitDiffFile[];
      totalAdditions: number;
      totalDeletions: number;
    }>();
    const turnRefreshDeferred = createDeferred<{
      files: GitDiffFile[];
      totalAdditions: number;
      totalDeletions: number;
    }>();
    const diffSpy = vi
      .spyOn(tasksApi, 'diff')
      .mockResolvedValueOnce({ files: SAMPLE_DIFF_FILES, totalAdditions: 3, totalDeletions: 0 })
      .mockImplementationOnce(() => workingRefreshDeferred.promise)
      .mockResolvedValueOnce({
        files: [
          {
            path: 'src/gamma.ts',
            status: 'modified',
            additions: 1,
            deletions: 0,
            lines: [{ kind: 'add', oldLine: 0, newLine: 1, text: 'export const gamma = 3;' }],
          },
        ],
        totalAdditions: 1,
        totalDeletions: 0,
      });
    const ckDiffSpy = vi
      .spyOn(tasksApi, 'checkpointDiff')
      .mockResolvedValueOnce({
        files: [
          {
            path: 'src/turn-one.ts',
            status: 'modified',
            additions: 1,
            deletions: 0,
            lines: [{ kind: 'add', oldLine: 0, newLine: 1, text: 'export const turnOne = 1;' }],
          },
        ],
        totalAdditions: 1,
        totalDeletions: 0,
      })
      .mockImplementationOnce(() => turnRefreshDeferred.promise)
      .mockResolvedValueOnce({
        files: [
          {
            path: 'src/turn-two.ts',
            status: 'modified',
            additions: 1,
            deletions: 0,
            lines: [{ kind: 'add', oldLine: 0, newLine: 1, text: 'export const turnTwo = 2;' }],
          },
        ],
        totalAdditions: 1,
        totalDeletions: 0,
      });

    const task = makeDiffTask();
    const mobileRefresh = () => container.querySelector<HTMLButtonElement>('button[aria-label="刷新"]')!;
    try {
      await act(async () => {
        root.render(
          <RightInspectorDock
            activeTab="diff"
            onTabChange={vi.fn()}
            onCollapse={vi.fn()}
            checkpoints={[SAMPLE_CHECKPOINT]}
            target={{
              kind: 'task',
              task,
              detail: makeDiffDetail(task, { checkpoints: [SAMPLE_CHECKPOINT] }),
              project: DEMO_PROJECT,
            }}
            hosts={[]}
            selectedHostId="host_win"
            tasks={[]}
            ws={null}
            theme="light"
            onSelectHost={vi.fn()}
            onRefreshDetail={async () => {}}
            onOpenFullDiff={vi.fn()}
            onSelectTask={vi.fn()}
          />,
        );
        await Promise.resolve();
      });
      expect(diffSpy).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain('export const alphaGuard = true;');

      // In-flight refresh: preserved files + filter row remain mounted, inline status replaces blocking loading
      act(() => {
        mobileRefresh().click();
      });
      expect(diffSpy).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain('正在刷新实时 Git Diff…');
      expect(container.textContent).toContain('export const alphaGuard = true;');
      expect(container.querySelector('.v3-diff-filter-row')).not.toBeNull();
      expect(container.querySelector('.cc-state-panel.is-error')).toBeNull();
      expect(mobileRefresh().disabled).toBe(true);

      // Refresh failure: non-blocking retry banner, never unmounts loaded Diff or shows empty state
      await act(async () => {
        workingRefreshDeferred.reject(
          new ApiError(408, 'Request timed out', undefined, { isTimeout: true }),
        );
        await Promise.resolve();
      });
      expect(container.querySelector('.cc-state-panel.is-error')).toBeNull();
      expect(container.querySelector('.cc-banner-error')?.textContent).toContain('超时');
      expect(container.textContent).toContain('export const alphaGuard = true;');
      expect(container.textContent).not.toContain('当前 worktree 暂无未提交改动');
      expect(mobileRefresh().disabled).toBe(false);

      // Retry from banner clears the error, shows inline refresh status, and swaps in fresh files
      act(() => {
        findBtn(container.querySelector('.cc-banner-error')!, '重试')!.click();
      });
      expect(diffSpy).toHaveBeenCalledTimes(3);
      expect(container.textContent).toContain('正在刷新实时 Git Diff…');
      expect(container.querySelector('.cc-banner-error')).toBeNull();
      await act(async () => {
        workingRefreshDeferred.resolve({
          files: [
            {
              path: 'src/gamma.ts',
              status: 'modified',
              additions: 1,
              deletions: 0,
              lines: [{ kind: 'add', oldLine: 0, newLine: 1, text: 'export const gamma = 3;' }],
            },
          ],
          totalAdditions: 1,
          totalDeletions: 0,
        });
        await Promise.resolve();
      });
      expect(container.textContent).toContain('export const gamma = 3;');
      expect(container.textContent).not.toContain('export const alphaGuard = true;');
      expect(container.querySelector('.cc-banner-error')).toBeNull();
      expect(container.textContent).not.toContain('正在刷新实时 Git Diff…');

      // Turn scope: same preserved-diff refresh failure + retry recovery path
      await act(async () => {
        findBtn(container, '本轮 Turn')!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(ckDiffSpy).toHaveBeenCalledWith(task.id, 2, 'turn');
      expect(container.textContent).toContain('export const turnOne = 1;');
      act(() => {
        mobileRefresh().click();
      });
      expect(ckDiffSpy).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain('正在刷新本轮回合 Diff…');
      expect(container.textContent).toContain('export const turnOne = 1;');
      expect(container.querySelector('.cc-state-panel.is-error')).toBeNull();
      await act(async () => {
        turnRefreshDeferred.reject(
          new ApiError(408, 'Request timed out', undefined, { isTimeout: true }),
        );
        await Promise.resolve();
      });
      expect(container.querySelector('.cc-state-panel.is-error')).toBeNull();
      expect(container.querySelector('.cc-banner-error')?.textContent).toContain('超时');
      expect(container.textContent).toContain('export const turnOne = 1;');
      expect(container.textContent).not.toContain('该检查点本轮无新增文件改动');
      act(() => {
        findBtn(container.querySelector('.cc-banner-error')!, '重试')!.click();
      });
      expect(ckDiffSpy).toHaveBeenCalledTimes(3);
      expect(container.textContent).toContain('正在刷新本轮回合 Diff…');
      await act(async () => {
        turnRefreshDeferred.resolve({
          files: [
            {
              path: 'src/turn-two.ts',
              status: 'modified',
              additions: 1,
              deletions: 0,
              lines: [{ kind: 'add', oldLine: 0, newLine: 1, text: 'export const turnTwo = 2;' }],
            },
          ],
          totalAdditions: 1,
          totalDeletions: 0,
        });
        await Promise.resolve();
      });
      expect(container.textContent).toContain('export const turnTwo = 2;');
      expect(container.textContent).not.toContain('export const turnOne = 1;');
      expect(container.querySelector('.cc-banner-error')).toBeNull();
    } finally {
      restoreMedia();
    }
  });

  it('drops stale in-flight addComment failure after switching tasks without polluting the new task Diff', async () => {
    const saveDeferred = createDeferred<unknown>();
    vi.spyOn(tasksApi, 'diff').mockImplementation(async (taskId) => ({
      files: [
        {
          path: `src/${taskId}.ts`,
          status: 'modified',
          additions: 1,
          deletions: 0,
          lines: [{ kind: 'add', oldLine: 0, newLine: 1, text: `export const owner = '${taskId}';` }],
        },
      ],
      totalAdditions: 1,
      totalDeletions: 0,
    }));
    const addSpy = vi.spyOn(tasksApi, 'addComment').mockImplementationOnce(() => saveDeferred.promise as never);

    const taskA = makeDiffTask({ id: 'task_stale_a', title: 'Stale Task A' });
    const taskB = makeDiffTask({ id: 'task_stale_b', title: 'Stale Task B' });
    const renderTask = (task: TaskItem) => (
      <RightInspectorDock
        activeTab="diff"
        onTabChange={vi.fn()}
        onCollapse={vi.fn()}
        target={{ kind: 'task', task, detail: makeDiffDetail(task), project: DEMO_PROJECT }}
        hosts={[]}
        selectedHostId="host_win"
        tasks={[]}
        ws={null}
        theme="light"
        onSelectHost={vi.fn()}
        onRefreshDetail={async () => {}}
        onOpenFullDiff={vi.fn()}
        onSelectTask={vi.fn()}
      />
    );

    await act(async () => {
      root.render(renderTask(taskA));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain(`export const owner = 'task_stale_a';`);

    act(() => {
      container.querySelectorAll<HTMLDivElement>('.cc-diff-row')[0]!.click();
    });
    const draftInput = container.querySelector<HTMLInputElement>('.v3-diff-draft-box input.cc-input')!;
    act(() => {
      setInputVal(draftInput, '任务 A 未完成的批注');
    });
    act(() => {
      findBtn(container.querySelector('.v3-diff-draft-box')!, '保存批注')!.click();
    });
    expect(addSpy).toHaveBeenCalledTimes(1);

    // Switch to Task B while Task A's save is still in-flight
    await act(async () => {
      root.render(renderTask(taskB));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain(`export const owner = 'task_stale_b';`);
    expect(container.querySelector('.v3-diff-draft-box')).toBeNull();

    // Late rejection from Task A must be ignored: no banner, no loading lock, Task B Diff intact
    await act(async () => {
      saveDeferred.reject(new ApiError(500, 'stale save failure'));
      await Promise.resolve();
    });
    expect(container.querySelector('.cc-banner-error')).toBeNull();
    expect(container.querySelector('.cc-state-panel.is-error')).toBeNull();
    expect(container.textContent).not.toContain('stale save failure');
    expect(container.textContent).not.toContain('保存批注失败');
    expect(container.textContent).toContain(`export const owner = 'task_stale_b';`);

    // New task's draft remains usable after the stale failure settles
    act(() => {
      container.querySelectorAll<HTMLDivElement>('.cc-diff-row')[0]!.click();
    });
    expect(container.querySelector('.v3-diff-draft-box')).not.toBeNull();
  });

  it('guards cross-file diff line clicks with unsaved draft text, isolates Escape, and supports discard-and-switch and save-and-switch', async () => {
    const restoreMedia = mockMatchMedia((q) => q.includes('pointer: fine') || q.includes('hover: hover'));
    vi.spyOn(tasksApi, 'diff').mockResolvedValue({
      files: SAMPLE_DIFF_FILES,
      totalAdditions: 3,
      totalDeletions: 0,
    });
    const addCommentSpy = vi.spyOn(tasksApi, 'addComment').mockResolvedValue({} as never);
    const parentEscapeSpy = vi.fn();
    const onParentEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing && e.keyCode !== 229) {
        parentEscapeSpy();
      }
    };
    window.addEventListener('keydown', onParentEscape);
    const task = makeDiffTask();

    try {
      await act(async () => {
        root.render(
          <RightInspectorDock
            activeTab="diff"
            onTabChange={vi.fn()}
            onCollapse={vi.fn()}
            target={{ kind: 'task', task, detail: makeDiffDetail(task), project: DEMO_PROJECT }}
            hosts={[]}
            selectedHostId="host_win"
            tasks={[]}
            ws={null}
            theme="dark"
            onSelectHost={vi.fn()}
            onRefreshDetail={async () => {}}
            onOpenFullDiff={vi.fn()}
            onSelectTask={vi.fn()}
          />,
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      const cardFor = (name: string) =>
        Array.from(container.querySelectorAll<HTMLDivElement>('.v3-diff-file-card')).find((c) =>
          c.textContent?.includes(name),
        )!;
      const draftInput = () =>
        container.querySelector<HTMLInputElement>('.v3-diff-draft-box input.cc-input')!;
      const guard = () => document.querySelector('[aria-label="未保存的行内批注草稿"]');

      const alphaRow = cardFor('alpha.ts').querySelector<HTMLDivElement>('.cc-diff-row')!;
      act(() => alphaRow.click());
      act(() => setInputVal(draftInput(), 'alpha 待保存草稿'));

      const betaRow = cardFor('beta.ts').querySelector<HTMLDivElement>('.cc-diff-row')!;
      act(() => betaRow.click());
      expect(guard()).toBeTruthy();
      expect(guard()?.textContent).toContain('src/beta.ts:L1');
      expect(draftInput().value).toBe('alpha 待保存草稿');

      // Escape cancels the guard without discarding draft or leaking to parent handlers.
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(guard()).toBeNull();
      expect(draftInput().value).toBe('alpha 待保存草稿');
      expect(parentEscapeSpy).not.toHaveBeenCalled();

      // Discard-and-switch moves the draft anchor to the clicked file with an empty body.
      act(() => betaRow.click());
      act(() => findBtn(document.body, '丢弃草稿并切换')!.click());
      expect(guard()).toBeNull();
      expect(cardFor('beta.ts').querySelector('.v3-diff-draft-box')).not.toBeNull();
      expect(draftInput().value).toBe('');

      // Save-and-switch submits the beta draft snapshot and moves the box to the clicked alpha line.
      act(() => setInputVal(draftInput(), 'beta 保存后切换'));
      act(() => alphaRow.click());
      expect(guard()).toBeTruthy();
      await act(async () => {
        findBtn(document.body, '保存批注并切换')!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(addCommentSpy).toHaveBeenCalledWith(task.id, {
        filePath: 'src/beta.ts',
        lineNumber: 1,
        side: 'new',
        body: 'beta 保存后切换',
      });
      expect(guard()).toBeNull();
      expect(cardFor('alpha.ts').querySelector('.v3-diff-draft-box')).not.toBeNull();
      expect(draftInput().value).toBe('');
    } finally {
      window.removeEventListener('keydown', onParentEscape);
      restoreMedia();
    }
  });

  it('locks the inline diff comment input while saving and clears only the submitted snapshot text', async () => {
    const restoreMedia = mockMatchMedia((q) => q.includes('pointer: fine') || q.includes('hover: hover'));
    const saveDeferred = createDeferred<unknown>();
    vi.spyOn(tasksApi, 'diff').mockResolvedValue({
      files: SAMPLE_DIFF_FILES,
      totalAdditions: 3,
      totalDeletions: 0,
    });
    const addCommentSpy = vi
      .spyOn(tasksApi, 'addComment')
      .mockImplementationOnce(() => saveDeferred.promise as never);
    const task = makeDiffTask();

    try {
      await act(async () => {
        root.render(
          <RightInspectorDock
            activeTab="diff"
            onTabChange={vi.fn()}
            onCollapse={vi.fn()}
            target={{ kind: 'task', task, detail: makeDiffDetail(task), project: DEMO_PROJECT }}
            hosts={[]}
            selectedHostId="host_win"
            tasks={[]}
            ws={null}
            theme="dark"
            onSelectHost={vi.fn()}
            onRefreshDetail={async () => {}}
            onOpenFullDiff={vi.fn()}
            onSelectTask={vi.fn()}
          />,
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      act(() => {
        container.querySelectorAll<HTMLDivElement>('.cc-diff-row')[0]!.click();
      });
      const draftInput = () =>
        container.querySelector<HTMLInputElement>('.v3-diff-draft-box input.cc-input')!;
      act(() => setInputVal(draftInput(), '第一版行内批注'));
      act(() => findBtn(container.querySelector('.v3-diff-draft-box')!, '保存批注')!.click());

      expect(addCommentSpy).toHaveBeenCalledTimes(1);
      expect(addCommentSpy).toHaveBeenCalledWith(task.id, {
        filePath: 'src/alpha.ts',
        lineNumber: 1,
        side: 'new',
        body: '第一版行内批注',
      });
      expect(draftInput().disabled).toBe(true);
      expect(findBtn(container.querySelector('.v3-diff-draft-box')!, '保存中')?.disabled).toBe(true);

      act(() => setInputVal(draftInput(), '第一版行内批注补充说明'));
      await act(async () => {
        saveDeferred.resolve({} as never);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(draftInput().value).toBe('补充说明');
      expect(draftInput().disabled).toBe(false);
      expect(container.textContent).toContain('保存期间补写的文本已保留在草稿中');
    } finally {
      restoreMedia();
    }
  });

  it('shows an editable retained draft bar when filtering hides the draft file or refresh returns zero files, and saves directly from it', async () => {
    const restoreMedia = mockMatchMedia((q) => q.includes('pointer: fine') || q.includes('hover: hover'));
    const diffSpy = vi.spyOn(tasksApi, 'diff').mockResolvedValue({
      files: SAMPLE_DIFF_FILES,
      totalAdditions: 3,
      totalDeletions: 0,
    });
    const addCommentSpy = vi.spyOn(tasksApi, 'addComment').mockResolvedValue({} as never);
    const task = makeDiffTask();

    try {
      await act(async () => {
        root.render(
          <RightInspectorDock
            activeTab="diff"
            onTabChange={vi.fn()}
            onCollapse={vi.fn()}
            target={{ kind: 'task', task, detail: makeDiffDetail(task), project: DEMO_PROJECT }}
            hosts={[]}
            selectedHostId="host_win"
            tasks={[]}
            ws={null}
            theme="dark"
            onSelectHost={vi.fn()}
            onRefreshDetail={async () => {}}
            onOpenFullDiff={vi.fn()}
            onSelectTask={vi.fn()}
          />,
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      act(() => {
        container.querySelectorAll<HTMLDivElement>('.cc-diff-row')[0]!.click();
      });
      const inlineDraftInput = () =>
        container.querySelector<HTMLInputElement>('.v3-diff-draft-box input.cc-input')!;
      act(() => setInputVal(inlineDraftInput(), 'alpha 过滤前草稿'));

      // Filter hides the alpha card: draft must stay accessible via retained bar and line clicks still guard.
      const filterInput = container.querySelector<HTMLInputElement>('input[aria-label="筛选变更文件"]')!;
      act(() => setInputVal(filterInput, 'beta'));
      expect(container.querySelector('.v3-diff-draft-box')).toBeNull();
      const retainedBar = () => container.querySelector<HTMLDivElement>('.cc-diff-retained-draft-bar')!;
      expect(retainedBar()).toBeTruthy();
      expect(retainedBar().textContent).toContain('src/alpha.ts:L1');
      const retainedTextarea = () =>
        retainedBar().querySelector<HTMLTextAreaElement>('textarea[aria-label="编辑保留的批注草稿"]')!;
      expect(retainedTextarea().value).toBe('alpha 过滤前草稿');
      expect(retainedTextarea().disabled).toBe(false);

      const betaRow = Array.from(
        container.querySelectorAll<HTMLDivElement>('.v3-diff-file-card'),
      )
        .find((c) => c.textContent?.includes('beta.ts'))!
        .querySelector<HTMLDivElement>('.cc-diff-row')!;
      act(() => betaRow.click());
      const guard = document.querySelector('[aria-label="未保存的行内批注草稿"]');
      expect(guard).toBeTruthy();
      expect(guard?.textContent).toContain('src/alpha.ts:L1');
      act(() => findBtn(document.body, '继续编辑')!.click());
      expect(document.querySelector('[aria-label="未保存的行内批注草稿"]')).toBeNull();
      expect(retainedTextarea().value).toBe('alpha 过滤前草稿');

      act(() => setTextareaVal(retainedTextarea(), 'alpha 过滤期间继续编辑'));
      act(() => container.querySelector<HTMLButtonElement>('button[aria-label="清空文件筛选"]')!.click());
      expect(container.querySelector('.cc-diff-retained-draft-bar')).toBeNull();
      expect(inlineDraftInput().value).toBe('alpha 过滤期间继续编辑');

      // Refresh to zero files: retained bar remains editable, locates, and saves directly.
      diffSpy.mockResolvedValueOnce({ files: [], totalAdditions: 0, totalDeletions: 0 });
      const gitBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.getAttribute('aria-haspopup') === 'menu' && b.textContent?.includes('Git'),
      )!;
      act(() => gitBtn.click());
      await act(async () => {
        findBtn(container, '刷新实时 Diff')!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(diffSpy).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain('当前 worktree 暂无未提交改动');
      expect(retainedBar()).toBeTruthy();
      expect(retainedBar().textContent).toContain('原文件已不在当前 Diff 中');
      expect(retainedTextarea().value).toBe('alpha 过滤期间继续编辑');

      act(() => setTextareaVal(retainedTextarea(), '零文件保留条直接保存'));
      act(() => findBtn(retainedBar(), '定位到草稿')!.click());
      expect(retainedTextarea().value).toBe('零文件保留条直接保存');
      await act(async () => {
        findBtn(retainedBar(), '直接保存')!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(addCommentSpy).toHaveBeenCalledWith(task.id, {
        filePath: 'src/alpha.ts',
        lineNumber: 1,
        side: 'new',
        body: '零文件保留条直接保存',
      });
      expect(container.querySelector('.cc-diff-retained-draft-bar')).toBeNull();
      expect(container.textContent).toContain('当前 worktree 暂无未提交改动');
    } finally {
      restoreMedia();
    }
  });
});

describe('RightInspectorDock confirm-arm timer expiry (fake timers)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('auto-disarms deleteNoteConfirm and mergeConfirm after 3500ms so expired first clicks only re-arm without API calls', async () => {
    vi.spyOn(tasksApi, 'diff').mockResolvedValue({
      files: SAMPLE_DIFF_FILES,
      totalAdditions: 3,
      totalDeletions: 0,
    });
    const deleteSpy = vi.spyOn(tasksApi, 'deleteComment').mockResolvedValue({} as never);
    const finishSpy = vi.spyOn(tasksApi, 'finish').mockResolvedValue({ ok: true } as never);

    const task = makeDiffTask();
    const existingComment = {
      id: 'cmt_timer_1',
      taskId: task.id,
      filePath: 'src/alpha.ts',
      lineNumber: 2,
      endLine: null,
      side: 'new' as const,
      body: '计时武装的批注',
      sentToAgent: false,
      resolvedAt: null,
      createdAt: DIFF_NOW_ISO,
    };

    await act(async () => {
      root.render(
        <RightInspectorDock
          activeTab="diff"
          onTabChange={vi.fn()}
          onCollapse={vi.fn()}
          target={{
            kind: 'task',
            task,
            detail: makeDiffDetail(task, { comments: [existingComment] }),
            project: DEMO_PROJECT,
          }}
          hosts={[]}
          selectedHostId="host_win"
          tasks={[]}
          ws={null}
          theme="light"
          onSelectHost={vi.fn()}
          onRefreshDetail={async () => {}}
          onOpenFullDiff={vi.fn()}
          onSelectTask={vi.fn()}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('export const alphaGuard = true;');

    const delBtn = () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="删除批注 L2"]')!;
    act(() => {
      delBtn().click();
    });
    expect(delBtn().textContent).toContain('确认删除');
    act(() => {
      vi.advanceTimersByTime(3499);
    });
    expect(delBtn().textContent).toContain('确认删除');
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(delBtn().textContent).toBe('×');
    act(() => {
      delBtn().click();
    });
    expect(delBtn().textContent).toContain('确认删除');
    expect(deleteSpy).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(3500);
    });
    expect(delBtn().textContent).toBe('×');
    act(() => {
      delBtn().click();
    });
    expect(deleteSpy).not.toHaveBeenCalled();

    const gitBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-haspopup') === 'menu' && b.textContent?.includes('Git'),
    ) as HTMLButtonElement;
    act(() => {
      gitBtn.click();
    });
    const mergeItem = () => findBtn(container, '合并回 main')!;
    act(() => {
      mergeItem().click();
    });
    expect(mergeItem().textContent).toContain('再次点击确认合并回 main');
    act(() => {
      vi.advanceTimersByTime(3500);
    });
    expect(mergeItem().textContent).toBe('合并回 main');
    expect(finishSpy).not.toHaveBeenCalled();

    // Expired arm gone: first click re-arms only, second click within window executes merge
    act(() => {
      mergeItem().click();
    });
    expect(mergeItem().textContent).toContain('再次点击确认合并回 main');
    expect(finishSpy).not.toHaveBeenCalled();
    await act(async () => {
      mergeItem().click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(finishSpy).toHaveBeenCalledTimes(1);
    expect(finishSpy).toHaveBeenCalledWith(task.id, 'merge');
  });

  it('resets ledger goal edit state and draft on task switch so Task A drafts cannot overwrite Task B', async () => {
    const taskA = makeDiffTask({ id: 'task_goal_a', title: 'Task A', description: 'Task A 目标' });
    const taskB = makeDiffTask({ id: 'task_goal_b', title: 'Task B', description: 'Task B 目标' });
    const renderDock = (task: TaskItem) =>
      root.render(
        <RightInspectorDock
          activeTab="artifacts"
          onTabChange={vi.fn()}
          onCollapse={vi.fn()}
          target={{
            kind: 'task',
            task,
            detail: makeDiffDetail(task),
            project: DEMO_PROJECT,
          }}
          hosts={[]}
          selectedHostId="host_win"
          tasks={[]}
          ws={null}
          theme="dark"
          onSelectHost={vi.fn()}
          onRefreshDetail={async () => {}}
          onOpenFullDiff={vi.fn()}
          onSelectTask={vi.fn()}
        />,
      );
    const goalTextarea = () =>
      container.querySelector<HTMLTextAreaElement>(
        'textarea[placeholder^="输入任务目标"]',
      );

    await act(async () => {
      renderDock(taskA);
      await Promise.resolve();
    });
    act(() => {
      findBtn(container, '编辑目标')!.click();
    });
    expect(goalTextarea()?.value).toBe('Task A 目标');
    const textarea = goalTextarea()!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        textarea,
        'Task A 未保存草稿',
      );
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(goalTextarea()?.value).toBe('Task A 未保存草稿');

    // Switch to Task B: goal editor must close and discard Task A's draft.
    await act(async () => {
      renderDock(taskB);
      await Promise.resolve();
    });
    expect(goalTextarea()).toBeNull();
    act(() => {
      findBtn(container, '编辑目标')!.click();
    });
    expect(goalTextarea()?.value).toBe('Task B 目标');
    expect(container.textContent).not.toContain('Task A 未保存草稿');
  });

  it('isolates inline diff notes and draft boxes by old/new side when both sides share the same line number', async () => {
    const sideFiles: GitDiffFile[] = [
      {
        path: 'src/side.ts',
        status: 'modified',
        additions: 1,
        deletions: 1,
        lines: [
          { kind: 'del', oldLine: 5, newLine: 0, text: 'old side line' },
          { kind: 'add', oldLine: 0, newLine: 5, text: 'new side line' },
        ],
      },
    ];
    const diffSpy = vi.spyOn(tasksApi, 'diff').mockResolvedValue({
      files: sideFiles,
      totalAdditions: 1,
      totalDeletions: 1,
    });
    const task = makeDiffTask({ id: 'task_side_isolation' });
    const detail = makeDiffDetail(task, {
      comments: [
        {
          id: 'cmt_old_side',
          taskId: task.id,
          filePath: 'src/side.ts',
          lineNumber: 5,
          endLine: null,
          side: 'old',
          body: '旧行批注',
          sentToAgent: false,
          resolvedAt: null,
          createdAt: DIFF_NOW_ISO,
        },
        {
          id: 'cmt_new_side',
          taskId: task.id,
          filePath: 'src/side.ts',
          lineNumber: 5,
          endLine: null,
          side: 'new',
          body: '新行批注',
          sentToAgent: false,
          resolvedAt: null,
          createdAt: DIFF_NOW_ISO,
        },
      ],
    });

    await act(async () => {
      root.render(
        <RightInspectorDock
          activeTab="diff"
          onTabChange={vi.fn()}
          onCollapse={vi.fn()}
          target={{ kind: 'task', task, detail, project: DEMO_PROJECT }}
          hosts={[]}
          selectedHostId="host_win"
          tasks={[]}
          ws={null}
          theme="dark"
          onSelectHost={vi.fn()}
          onRefreshDetail={async () => {}}
          onOpenFullDiff={vi.fn()}
          onSelectTask={vi.fn()}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(diffSpy).toHaveBeenCalled();
    expect(container.textContent).toContain('old side line');
    expect(container.textContent).toContain('new side line');
    expect(container.querySelectorAll('.v3-diff-note')).toHaveLength(2);
    const oldRow = container.querySelector<HTMLDivElement>('.cc-diff-row.del')!;
    const newRow = container.querySelector<HTMLDivElement>('.cc-diff-row.add')!;
    const followingItems = (row: Element) => {
      const items: Element[] = [];
      let cur = row.nextElementSibling;
      while (cur && !cur.classList.contains('cc-diff-row')) {
        items.push(cur);
        cur = cur.nextElementSibling;
      }
      return items;
    };
    const oldNotes = followingItems(oldRow).map((el) => el.textContent ?? '').join(' ');
    const newNotes = followingItems(newRow).map((el) => el.textContent ?? '').join(' ');
    expect(oldNotes).toContain('旧行批注');
    expect(oldNotes).not.toContain('新行批注');
    expect(newNotes).toContain('新行批注');
    expect(newNotes).not.toContain('旧行批注');

    act(() => {
      oldRow.click();
    });
    expect(container.querySelectorAll('.v3-diff-draft-box')).toHaveLength(1);
    expect(followingItems(oldRow).some((el) => el.classList.contains('v3-diff-draft-box'))).toBe(true);
    expect(followingItems(newRow).some((el) => el.classList.contains('v3-diff-draft-box'))).toBe(false);

    act(() => {
      newRow.click();
    });
    expect(container.querySelectorAll('.v3-diff-draft-box')).toHaveLength(1);
    expect(followingItems(newRow).some((el) => el.classList.contains('v3-diff-draft-box'))).toBe(true);
    expect(followingItems(oldRow).some((el) => el.classList.contains('v3-diff-draft-box'))).toBe(false);
  });
});
