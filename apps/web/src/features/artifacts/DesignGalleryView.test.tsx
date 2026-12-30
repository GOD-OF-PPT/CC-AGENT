// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, tasksApi, type TaskDetailResponse } from '../../lib/api';
import { DesignGalleryView } from './DesignGalleryView';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const IMAGE_ARTIFACTS: TaskDetailResponse['artifacts'] = [
  {
    id: 'art_img_1',
    kind: 'image',
    title: '暗色仪表盘方案',
    filePath: 'design/gallery/dark-dashboard.png',
    mimeType: 'image/png',
    contentText: '极简暗色仪表盘，8px 栅格',
    metaJson: { dataBase64: 'iVBORw0KGgo=', prompt: '极简暗色仪表盘，8px 栅格', status: 'candidate' },
    createdAt: '2026-12-26T00:00:00.000Z',
  },
];

function findBtn(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
    b.textContent?.includes(text),
  );
}

function setInputVal(el: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('DesignGalleryView zero-stub artifact actions & preview guards', () => {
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
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('loads a path-only artifact and rereads it in the same dialog after timeout and decode failure', async () => {
    const art = { ...IMAGE_ARTIFACTS[0]!, filePath: '.agents/task/assets/design.png', metaJson: {} };
    const data = { path: art.filePath, relPath: art.filePath, exists: true, content: 'Zmlyc3Q=', size: 5 };
    const read = vi.spyOn(tasksApi, 'readArtifact')
      .mockRejectedValueOnce(new ApiError(408, 'Request timed out', undefined, { isTimeout: true }))
      .mockResolvedValueOnce(data)
      .mockResolvedValueOnce({ ...data, content: 'c2Vjb25k', size: 6 });
    const onRefresh = vi.fn(async () => {});
    const dialog = () => document.querySelector('[aria-label="设计稿全屏预览"]');

    await act(async () => root.render(<DesignGalleryView taskId="task_path" artifacts={[art]} onRefresh={onRefresh} />));
    expect(read).not.toHaveBeenCalled();
    await act(async () => findBtn(container, '方案 A')!.click());
    const opened = dialog()!;
    expect(opened.textContent).toContain('超时');
    await act(async () => findBtn(opened, '重新读取图片')!.click());
    expect(dialog()).toBe(opened);
    const broken = opened.querySelector('img')!;
    expect(broken.getAttribute('src')).toContain(data.content);
    act(() => broken.dispatchEvent(new Event('error')));
    expect(opened.textContent).toContain('图片数据损坏');
    await act(async () => findBtn(opened, '重新读取图片')!.click());
    act(() => broken.dispatchEvent(new Event('error')));
    expect(opened.querySelector('img')?.getAttribute('src')).toContain('c2Vjb25k');
    expect(container.querySelector('.v3-design-card img')?.getAttribute('src')).toContain('c2Vjb25k');
    expect(read.mock.calls.map(([task, path, base64]) => [task, path, base64])).toEqual(
      Array.from({ length: 3 }, () => ['task_path', art.filePath, true]),
    );
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('unlocks image decoding when refreshing different bytes under the same artifact ID', async () => {
    const art = IMAGE_ARTIFACTS[0]!;
    const replacement = { ...art, metaJson: { ...art.metaJson, dataBase64: 'cmVwbGFjZWQ=' } };
    const render = (artifacts: TaskDetailResponse['artifacts']) =>
      root.render(<DesignGalleryView taskId="task_replace" artifacts={artifacts} onRefresh={onRefresh} />);
    const onRefresh = vi.fn(async () => render([replacement]));
    await act(async () => render([art]));
    const broken = container.querySelector('img')!;
    act(() => broken.dispatchEvent(new Event('error')));
    expect(container.querySelector('img')).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="刷新设计稿"]')!.click());
    act(() => broken.dispatchEvent(new Event('error')));
    expect(container.querySelector('img')?.getAttribute('src')).toContain('cmVwbGFjZWQ=');
  });

  it('ignores completed reads from a replaced path and a previous task with the same artifact ID', async () => {
    const oldPath = { ...IMAGE_ARTIFACTS[0]!, filePath: '.agents/task/assets/old.png', metaJson: {} };
    const newPath = { ...oldPath, filePath: '.agents/task/assets/new.png' };
    const oldResult = createDeferred<Awaited<ReturnType<typeof tasksApi.readArtifact>>>();
    const newResult = createDeferred<Awaited<ReturnType<typeof tasksApi.readArtifact>>>();
    const read = vi.spyOn(tasksApi, 'readArtifact')
      .mockReturnValueOnce(oldResult.promise)
      .mockReturnValueOnce(newResult.promise);
    const onRefresh = vi.fn(async () => {});
    const render = (taskId: string, artifact: (typeof IMAGE_ARTIFACTS)[number]) =>
      root.render(<DesignGalleryView taskId={taskId} artifacts={[artifact]} onRefresh={onRefresh} />);

    await act(async () => render('task_a', oldPath));
    act(() => findBtn(container, '方案 A')!.click());
    expect(document.body.textContent).toContain('正在读取图片');
    await act(async () => render('task_a', newPath));
    expect(read.mock.calls[0]?.[3]?.aborted).toBe(true);
    expect(read).toHaveBeenNthCalledWith(2, 'task_a', newPath.filePath, true, expect.any(AbortSignal));
    await act(async () => oldResult.resolve({ path: oldPath.filePath!, relPath: oldPath.filePath!, exists: true, content: 'b2xk', size: 3 }));
    expect(document.body.textContent).toContain('正在读取图片');

    await act(async () => render('task_b', IMAGE_ARTIFACTS[0]!));
    expect(read.mock.calls[1]?.[3]?.aborted).toBe(true);
    act(() => findBtn(container, '方案 A')!.click());
    await act(async () => newResult.reject(new ApiError(503, 'Host offline')));
    const opened = document.querySelector('[aria-label="设计稿全屏预览"]')!;
    expect(opened.querySelector('img')?.getAttribute('src')).toContain('iVBORw0KGgo=');
    expect(opened.querySelector('[role="alert"]')).toBeNull();
  });

  it('guides empty state, routes refresh/adopt/implement/generate through real APIs with error rollback, and locks busy/Escape guards', async () => {
    const onRefresh = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(503, 'Host offline'))
      .mockResolvedValue(undefined);
    const adoptSpy = vi
      .spyOn(tasksApi, 'adoptArtifact')
      .mockRejectedValueOnce(new ApiError(429, 'HTTP 429'))
      .mockResolvedValueOnce({ ok: true as const, id: 'art_img_1', status: 'adopted' });
    const implementDeferred = createDeferred<{
      ok: true;
      sessionId: string;
      harness: 'antigravity';
    }>();
    const implementSpy = vi
      .spyOn(tasksApi, 'implementArtifact')
      .mockRejectedValueOnce(new ApiError(500, 'HTTP 500'))
      .mockImplementationOnce(() => implementDeferred.promise);
    const generateSpy = vi
      .spyOn(tasksApi, 'generateImage')
      .mockResolvedValue({ ok: true as const, sessionId: 'ses_img', backend: 'codex' });

    await act(async () => {
      root.render(<DesignGalleryView taskId="task_art_1" artifacts={[]} onRefresh={onRefresh} />);
    });
    expect(container.textContent).toContain('暂无设计候选稿');
    expect(findBtn(container, '示例：')).toBeTruthy();

    await act(async () => {
      root.render(
        <DesignGalleryView taskId="task_art_1" artifacts={IMAGE_ARTIFACTS} onRefresh={onRefresh} />,
      );
      await Promise.resolve();
    });

    // Refresh failure: error banner with reason, button unlocks for retry
    const refreshBtn = container.querySelector<HTMLButtonElement>('button[aria-label="刷新设计稿"]')!;
    await act(async () => {
      refreshBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.cc-banner-error')?.textContent).toContain('离线');
    expect(refreshBtn.disabled).toBe(false);

    const card = Array.from(container.querySelectorAll<HTMLButtonElement>('button.cc-card')).find(
      (b) => b.textContent?.includes('方案 A'),
    )!;
    const dialog = () => document.querySelector('[aria-label="设计稿全屏预览"]');

    act(() => {
      card.click();
    });
    expect(dialog()).toBeTruthy();
    expect(document.body.textContent).toContain('极简暗色仪表盘，8px 栅格');

    // IME composition Escape must not close; plain idle Escape closes preview
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }),
      );
    });
    expect(dialog()).toBeTruthy();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(dialog()).toBeNull();

    act(() => {
      card.click();
    });
    expect(dialog()).toBeTruthy();

    // Adopt (采纳产物) failure: error banner, preview stays open, busy unlocks; retry succeeds
    await act(async () => {
      findBtn(document.body, '采用')!.click();
      await Promise.resolve();
    });
    expect(adoptSpy).toHaveBeenNthCalledWith(1, 'task_art_1', 'art_img_1');
    expect(document.querySelector('.cc-banner-error')?.textContent).toContain('配额');
    expect(dialog()).toBeTruthy();
    expect(findBtn(document.body, '采用')?.disabled).toBe(false);

    await act(async () => {
      findBtn(document.body, '采用')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(adoptSpy).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain('已标记采用该设计稿');

    // Implement (基于产物实施) failure: error banner shown, preview stays open for retry
    await act(async () => {
      findBtn(document.body, '派发实施')!.click();
      await Promise.resolve();
    });
    expect(implementSpy).toHaveBeenNthCalledWith(1, 'task_art_1', 'art_img_1', {
      targetHarness: 'antigravity',
    });
    expect(document.querySelector('.cc-banner-error')?.textContent).toContain('HTTP 500');
    expect(dialog()).toBeTruthy();

    // Implement retry in-flight: busy locks buttons & Escape; success closes modal with notice
    act(() => {
      findBtn(document.body, '派发实施')!.click();
    });
    expect(implementSpy).toHaveBeenCalledTimes(2);
    expect(findBtn(document.body, '派发中')?.disabled).toBe(true);
    expect(findBtn(document.body, '重新生成')?.disabled).toBe(true);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(dialog()).toBeTruthy();
    await act(async () => {
      implementDeferred.resolve({ ok: true, sessionId: 'ses_impl', harness: 'antigravity' });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(dialog()).toBeNull();
    expect(container.textContent).toContain('已通过多模态协议将设计稿派发给');

    // Generate stays zero-stub wired and disabled for empty prompt
    expect(findBtn(container, '生成')?.disabled).toBe(true);
    const promptInput = container.querySelector<HTMLInputElement>('input[aria-label="设计稿提示词"]')!;
    act(() => {
      setInputVal(promptInput, '浅色移动端卡片列表');
    });
    await act(async () => {
      findBtn(container, '生成')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(generateSpy).toHaveBeenCalledWith('task_art_1', {
      prompt: '浅色移动端卡片列表',
      size: '1024x1024',
      n: 1,
    });
    expect(container.textContent).toContain('已调度 Codex 内置生图能力');
  });
});
