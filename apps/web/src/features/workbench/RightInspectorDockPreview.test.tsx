import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import {
  externalApi,
  type ExternalSessionItem,
  type ProjectItem,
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
});
