// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  githubApi,
  hostsApi,
  projectsApi,
  tasksApi,
  teamsApi,
  type GithubIssueItem,
  type GithubPRCommentItem,
  type GithubPRItem,
  type GithubRepoItem,
  type HostBrowseDirsResponse,
  type HostItem,
  type ProjectItem,
  type TaskItem,
} from '../../lib/api';
import { AddProjectModal } from './AddProjectModal';
import { NewTaskModal } from '../tasks/NewTaskModal';

const NOW_ISO = '2026-12-28T07:00:00.000Z';

const MAC_HOST: HostItem = {
  id: 'hst_mac',
  name: 'MAC-DEV',
  os: 'darwin',
  arch: 'arm64',
  version: '0.7.0',
  online: true,
  lastSeenAt: NOW_ISO,
  lastAckSeq: 100,
  metrics: {},
  clis: [
    { kind: 'codex', installed: true, version: '0.171.0' },
    { kind: 'antigravity', installed: true, version: '1.6.0' },
    { kind: 'droid', installed: true, version: '0.228.0' },
  ],
  cloneRoot: '/Users/gordon/githome',
  revokedAt: null,
  createdAt: NOW_ISO,
};

const WIN_HOST: HostItem = {
  id: 'hst_win',
  name: 'DESKTOP-WIN',
  os: 'windows',
  arch: 'amd64',
  version: '0.7.0',
  online: true,
  lastSeenAt: NOW_ISO,
  lastAckSeq: 200,
  metrics: {},
  clis: [
    { kind: 'codex', installed: true, version: '0.162.1' },
    { kind: 'antigravity', installed: false },
    { kind: 'droid', installed: true, version: '1.34.0' },
  ],
  cloneRoot: 'E:/githome',
  revokedAt: null,
  createdAt: NOW_ISO,
};

const OFFLINE_HOST: HostItem = {
  id: 'hst_offline',
  name: 'LAB-OFFLINE',
  os: 'linux',
  arch: 'amd64',
  version: '0.7.0',
  online: false,
  lastSeenAt: NOW_ISO,
  lastAckSeq: 50,
  metrics: {},
  clis: [{ kind: 'codex', installed: true, version: '0.171.0' }],
  cloneRoot: '/srv/repos',
  revokedAt: null,
  createdAt: NOW_ISO,
};

const MAC_PROJECT: ProjectItem = {
  id: 'prj_mac_cc',
  hostId: 'hst_mac',
  name: 'CC-AGENT',
  repoPath: '/Users/gordon/githome/CC-AGENT',
  githubRepo: 'acme/cc-agent',
  defaultBranch: 'main',
  safeCommands: [],
  createdAt: NOW_ISO,
};

const WIN_PROJECT: ProjectItem = {
  id: 'prj_win_cc',
  hostId: 'hst_win',
  name: 'CC-AGENT-WIN',
  repoPath: 'E:/githome/CC-AGENT',
  githubRepo: 'acme/cc-agent',
  defaultBranch: 'main',
  safeCommands: [],
  createdAt: NOW_ISO,
};

function makeDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeBrowseResponse(
  host: HostItem,
  entries: HostBrowseDirsResponse['entries'],
  currentPath?: string,
): HostBrowseDirsResponse {
  const cur = currentPath ?? host.cloneRoot ?? '/workspace';
  return {
    hostId: host.id,
    hostName: host.name,
    os: host.os,
    currentPath: cur,
    parentPath: host.os === 'windows' ? 'E:/' : '/Users/gordon',
    currentRegisteredProjectId: null,
    currentMarkers: ['Node'],
    quickRoots: [{ label: '托管根目录', path: cur }],
    entries,
  };
}

function makeGithubRepo(overrides: Partial<GithubRepoItem> = {}): GithubRepoItem {
  return {
    name: 'demo',
    nameWithOwner: 'acme/demo',
    description: 'Demo repository',
    url: 'https://github.com/acme/demo',
    sshUrl: 'git@github.com:acme/demo.git',
    defaultBranch: 'main',
    isPrivate: false,
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makeGithubIssue(overrides: Partial<GithubIssueItem> = {}): GithubIssueItem {
  return {
    number: 1,
    title: 'Sample issue',
    body: 'Body',
    url: 'https://github.com/acme/cc-agent/issues/1',
    state: 'OPEN',
    author: 'alice',
    labels: [],
    comments: [],
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makeGithubPr(overrides: Partial<GithubPRItem> = {}): GithubPRItem {
  return {
    number: 10,
    title: 'Sample PR',
    body: 'PR description',
    url: 'https://github.com/acme/cc-agent/pull/10',
    headRefName: 'feat/sample',
    baseRefName: 'main',
    author: 'alice',
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makePrCommentsResponse(
  pr: GithubPRItem,
  comments: GithubPRCommentItem[],
) {
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    headRefName: pr.headRefName,
    baseRefName: pr.baseRefName,
    comments,
  };
}

function makeTask(overrides: Partial<TaskItem> = {}): TaskItem {
  return {
    id: 'task_boundary_1',
    projectId: 'prj_mac_cc',
    hostId: 'hst_mac',
    title: '边界测试会话',
    description: 'test',
    status: 'running',
    mode: 'worktree',
    branchName: 'feat/test',
    worktreePath: '/Users/gordon/githome/CC-AGENT',
    baseBranch: 'main',
    harness: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    permissionLevel: 'auto_in_worktree',
    queueOrder: 0,
    queuedOffline: false,
    source: 'manual',
    prUrl: null,
    prNumber: null,
    originalHarness: null,
    originalModel: null,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function mockViewport(width: number, height: number, coarse: boolean) {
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
  window.matchMedia = vi.fn((q: string) => {
    const matchesMaxW = (() => {
      const m = q.match(/max-width:\s*(\d+)px/);
      return m ? width <= Number(m[1]) : false;
    })();
    const matchesMaxH = (() => {
      const m = q.match(/max-height:\s*(\d+)px/);
      return m ? height <= Number(m[1]) : false;
    })();
    const matchesPointer = coarse
      ? q.includes('coarse') || q.includes('hover: none')
      : q.includes('hover: hover') && q.includes('pointer: fine');
    return {
      matches: matchesMaxW || matchesMaxH || matchesPointer,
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

function makeTouchEvent(type: string, x: number, y: number): TouchEvent {
  const ev = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
  Object.defineProperty(ev, 'touches', { value: [{ clientX: x, clientY: y }] });
  return ev;
}

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function dispatchKeyDown(
  target: EventTarget,
  key: string,
  opts: {
    metaKey?: boolean;
    ctrlKey?: boolean;
    isComposing?: boolean;
    keyCode?: number;
  } = {},
): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', {
    key,
    metaKey: opts.metaKey ?? false,
    ctrlKey: opts.ctrlKey ?? false,
    bubbles: true,
    cancelable: true,
  });
  if (opts.isComposing) {
    Object.defineProperty(ev, 'isComposing', { value: true });
  }
  if (opts.keyCode !== undefined) {
    Object.defineProperty(ev, 'keyCode', { value: opts.keyCode });
  }
  target.dispatchEvent(ev);
  return ev;
}

const mountedRoots: Root[] = [];

function mountRoot(): { container: HTMLDivElement; root: Root } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  return { container, root };
}

async function cleanupMountedRoots() {
  while (mountedRoots.length > 0) {
    const r = mountedRoots.pop()!;
    await act(async () => {
      r.unmount();
    });
  }
}

describe('AddProjectModal — Lifecycle, Deadlocks, Focus, Tablist & Touch Boundaries', () => {
  const origInnerWidth = window.innerWidth;
  const origInnerHeight = window.innerHeight;
  const origMatchMedia = window.matchMedia;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mockViewport(1280, 800, false);
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  afterEach(async () => {
    await cleanupMountedRoots();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: origInnerWidth,
    });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: origInnerHeight,
    });
    window.matchMedia = origMatchMedia;
  });

  it('resets discoverBusy on host switch without deadlock, disables Browse/GitHub/Footer CTAs during discover while keeping host pills enabled, and drops stale listDirs on online→offline switch', async () => {
    const winListDirsDeferred = makeDeferred<HostBrowseDirsResponse>();
    const discoverDeferred = makeDeferred<{
      ok: true;
      syncedHosts: number;
      totalDiscovered: number;
      projectsDiscovered: number;
    }>();

    vi.spyOn(hostsApi, 'listDirs').mockImplementation((hid) => {
      if (hid === 'hst_win') return winListDirsDeferred.promise;
      return Promise.resolve(
        makeBrowseResponse(MAC_HOST, [
          {
            name: 'demo-repo',
            path: '/Users/gordon/githome/demo-repo',
            hidden: false,
            alreadyRegistered: false,
            markers: ['Node'],
          },
        ]),
      );
    });
    vi.spyOn(githubApi, 'listRepos').mockResolvedValue({
      items: [makeGithubRepo()],
    });
    vi.spyOn(projectsApi, 'discover').mockReturnValue(discoverDeferred.promise);

    const onClose = vi.fn();
    const { container, root } = mountRoot();

    await act(async () => {
      root.render(
        <AddProjectModal
          open
          hosts={[MAC_HOST, WIN_HOST, OFFLINE_HOST]}
          projects={[MAC_PROJECT]}
          defaultHostId="hst_mac"
          onClose={onClose}
          onProjectAdded={vi.fn()}
        />,
      );
    });

    // Switch to Discover tab and start pending discover on MAC_HOST
    const getTab = (label: string) =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')).find((b) =>
        b.textContent?.includes(label),
      )!;

    await act(async () => {
      getTab('一键扫描发现').click();
    });
    const scanBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('立即扫描 MAC-DEV'),
    )!;
    await act(async () => {
      scanBtn.click();
    });

    // While discoverBusy is active: Close/Escape/backdrop blocked
    const closeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!;
    expect(closeBtn.disabled).toBe(true);
    act(() => {
      dispatchKeyDown(window, 'Escape');
    });
    expect(onClose).not.toHaveBeenCalled();
    const backdrop = container.querySelector<HTMLElement>('.cc-ap-backdrop')!;
    act(() => {
      backdrop.click();
    });
    expect(onClose).not.toHaveBeenCalled();

    // Host switcher pills MUST remain enabled so user can switch host / cancel discover deadlock
    const hostPills = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[aria-label="选择项目所属宿主机"] button'),
    );
    expect(hostPills.length).toBe(3);
    for (const pill of hostPills) {
      expect(pill.disabled).toBe(false);
    }

    // Browse row CTA & pinned footer CTAs MUST be disabled while discoverBusy
    await act(async () => {
      getTab('浏览本机目录').click();
    });
    const pickRowBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '选为项目',
    )!;
    const cancelBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '取消',
    )!;
    const footerSubmitBtn = container.querySelector<HTMLButtonElement>(
      '.cc-ap-pinned-footer button[type="submit"]',
    )!;
    expect(pickRowBtn.disabled).toBe(true);
    expect(cancelBtn.disabled).toBe(true);
    expect(footerSubmitBtn.disabled).toBe(true);

    // GitHub tab manual clone input/submit & repo clone CTA MUST be disabled while discoverBusy
    await act(async () => {
      getTab('从 GitHub 克隆').click();
    });
    const manualInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Git 仓库地址或 owner/repo"]',
    )!;
    const manualSubmitBtn = container.querySelector<HTMLButtonElement>(
      '.cc-ap-manual-clone button[type="submit"]',
    )!;
    const repoCloneBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '克隆并添加',
    )!;
    expect(manualInput.disabled).toBe(true);
    expect(manualSubmitBtn.disabled).toBe(true);
    expect(repoCloneBtn.disabled).toBe(true);

    // Switch host to WIN_HOST while MAC discover is still pending -> discoverBusy immediately resets!
    const winPill = hostPills.find((b) => b.textContent?.includes('DESKTOP-WIN'))!;
    await act(async () => {
      winPill.click();
    });

    expect(closeBtn.disabled).toBe(false);
    expect(manualInput.disabled).toBe(false);

    // Stale MAC discover resolves later -> must be ignored without showing MAC notice on WIN host
    await act(async () => {
      discoverDeferred.resolve({
        ok: true,
        syncedHosts: 1,
        totalDiscovered: 9,
        projectsDiscovered: 4,
      });
      await Promise.resolve();
    });
    await act(async () => {
      getTab('一键扫描发现').click();
    });
    expect(container.textContent).not.toContain('新发现 4 个项目');

    // Back to Browse tab: WIN_HOST listDirs is still pending -> browseLoading is active
    await act(async () => {
      getTab('浏览本机目录').click();
    });
    expect(container.textContent).toContain('正在读取 DESKTOP-WIN 目录');

    // Switch from online WIN_HOST to offline OFFLINE_HOST -> clears browseLoading & drops stale WIN listDirs
    const offlinePill = hostPills.find((b) => b.textContent?.includes('LAB-OFFLINE'))!;
    await act(async () => {
      offlinePill.click();
    });
    expect(container.textContent).not.toContain('正在读取 DESKTOP-WIN 目录');
    expect(container.textContent).toContain('LAB-OFFLINE 当前离线');
    // Offline banner should NOT render a misleading Retry button
    const retryInOffline = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '重试',
    );
    expect(retryInOffline).toBeUndefined();

    // Resolve stale WIN_HOST listDirs -> must be completely dropped!
    await act(async () => {
      winListDirsDeferred.resolve(
        makeBrowseResponse(WIN_HOST, [
          {
            name: 'stale-win-folder',
            path: 'E:/githome/stale-win-folder',
            hidden: false,
            alreadyRegistered: false,
            markers: ['Rust'],
          },
        ]),
      );
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain('stale-win-folder');

    // Escape now closes cleanly (zero permanent deadlock!)
    act(() => {
      dispatchKeyDown(window, 'Escape');
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
  });

  it('renders a working 重试 button inside online browseError banner that reloads the directory', async () => {
    const listDirsSpy = vi
      .spyOn(hostsApi, 'listDirs')
      .mockRejectedValueOnce(new Error('Directory RPC timed out'))
      .mockResolvedValueOnce(
        makeBrowseResponse(MAC_HOST, [
          {
            name: 'recovered-repo',
            path: '/Users/gordon/githome/recovered-repo',
            hidden: false,
            alreadyRegistered: false,
            markers: ['Go'],
          },
        ]),
      );

    const { container, root } = mountRoot();

    await act(async () => {
      root.render(
        <AddProjectModal
          open
          hosts={[MAC_HOST]}
          projects={[]}
          defaultHostId="hst_mac"
          onClose={vi.fn()}
          onProjectAdded={vi.fn()}
        />,
      );
    });

    expect(listDirsSpy).toHaveBeenCalledTimes(1);
    const banner = container.querySelector('.cc-banner-amber');
    expect(banner).toBeTruthy();
    expect(banner?.textContent).toContain('请求超时或已取消，请稍后重试');

    const retryBtn = Array.from(banner!.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '重试',
    );
    expect(retryBtn).toBeTruthy();

    await act(async () => {
      retryBtn!.click();
    });

    expect(listDirsSpy).toHaveBeenCalledTimes(2);
    expect(container.querySelector('.cc-banner-amber')).toBeNull();
    expect(container.textContent).toContain('recovered-repo');

    await act(async () => root.unmount());
  });

  it('opens ConfirmModal on dirty close, cancels discard via 继续编辑, and restores focus to the original external trigger after closing cleanly', async () => {
    vi.spyOn(hostsApi, 'listDirs').mockResolvedValue(makeBrowseResponse(MAC_HOST, []));

    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" data-testid="external-trigger" onClick={() => setOpen(true)}>
            新建项目入口
          </button>
          <AddProjectModal
            open={open}
            hosts={[MAC_HOST]}
            projects={[]}
            defaultHostId="hst_mac"
            onClose={() => setOpen(false)}
            onProjectAdded={vi.fn()}
          />
        </div>
      );
    }

    const { container, root } = mountRoot();

    await act(async () => {
      root.render(<Harness />);
    });

    const triggerBtn = container.querySelector<HTMLButtonElement>('[data-testid="external-trigger"]')!;
    triggerBtn.focus();
    expect(document.activeElement).toBe(triggerBtn);

    // Open AddProjectModal while external trigger has focus
    await act(async () => {
      triggerBtn.click();
    });
    expect(container.querySelector('.cc-ap-card')).toBeTruthy();

    // Dirty the project name input
    const nameInput = container.querySelector<HTMLInputElement>('.cc-ap-name-input')!;
    act(() => {
      setInputValue(nameInput, 'custom-dirty-project');
    });

    // Click Close -> ConfirmModal opens
    const closeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!;
    await act(async () => {
      closeBtn.click();
    });
    const confirmDialog = document.body.querySelector<HTMLElement>(
      '.v3-confirm-modal-backdrop[aria-label="放弃当前输入并关闭？"]',
    );
    expect(confirmDialog).toBeTruthy();

    // Click 「继续编辑」 -> cancels discard, modal stays open
    const keepEditingBtn = Array.from(confirmDialog!.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '继续编辑',
    )!;
    expect(keepEditingBtn).toBeTruthy();
    await act(async () => {
      keepEditingBtn.click();
    });
    expect(document.body.querySelector('.v3-confirm-modal-backdrop')).toBeNull();
    expect(container.querySelector('.cc-ap-card')).toBeTruthy();

    // Trigger close again and confirm 「放弃并关闭」 -> closes modal and restores focus to triggerBtn!
    await act(async () => {
      closeBtn.click();
    });
    const confirmDialog2 = document.body.querySelector<HTMLElement>('.v3-confirm-modal-backdrop')!;
    const discardBtn = Array.from(confirmDialog2.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '放弃并关闭',
    )!;
    await act(async () => {
      discardBtn.click();
    });

    expect(container.querySelector('.cc-ap-card')).toBeNull();
    expect(document.activeElement).toBe(triggerBtn);

    await act(async () => root.unmount());
  });

  it('protects a path-only draft through all dismissals and keeps mobile Back armed after cancel', async () => {
    mockViewport(375, 800, true);
    const failedBrowse = makeDeferred<HostBrowseDirsResponse>();
    const loadedDir = makeBrowseResponse(MAC_HOST, []);
    vi.spyOn(hostsApi, 'listDirs')
      .mockResolvedValueOnce(loadedDir)
      .mockReturnValueOnce(failedBrowse.promise);
    const onClose = vi.fn();
    const { container, root } = mountRoot();
    const renderHost = (host: HostItem) => act(async () => {
      root.render(
        <AddProjectModal
          open
          hosts={[host]}
          projects={[]}
          defaultHostId={host.id}
          onClose={onClose}
          onProjectAdded={vi.fn()}
        />,
      );
    });

    await renderHost(MAC_HOST);
    const pathInput = container.querySelector<HTMLInputElement>('.cc-ap-path-input')!;
    const closeButton = container.querySelector<HTMLButtonElement>('.cc-ap-head [aria-label="关闭"]')!;
    const backdrop = container.querySelector<HTMLElement>('.cc-ap-backdrop')!;
    const draft = '/Users/gordon/work/new-project';
    act(() => {
      setInputValue(pathInput, '/Users/gordon/work/old-input');
    });
    act(() => {
      dispatchKeyDown(pathInput, 'Enter');
    });
    act(() => setInputValue(pathInput, draft));
    await act(async () => {
      failedBrowse.reject(new Error('Directory unavailable'));
    });
    expect(pathInput.value).toBe(draft);
    await renderHost({ ...MAC_HOST, online: false });

    const back = () => window.dispatchEvent(new PopStateEvent('popstate'));
    const confirmation = () => document.body.querySelector('[aria-label="放弃当前输入并关闭？"]');
    const dismissals = [
      () => closeButton.click(),
      () => backdrop.click(),
      () => dispatchKeyDown(window, 'Escape'),
      back,
      back,
    ];
    for (const dismiss of dismissals) {
      act(() => {
        dismiss();
      });
      expect(confirmation()).toBeTruthy();
      expect(onClose).not.toHaveBeenCalled();
      const keepEditing = Array.from(confirmation()!.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === '继续编辑',
      )!;
      act(() => keepEditing.click());
      expect(confirmation()).toBeNull();
      expect(pathInput.value).toBe(draft);
    }

    act(() => setInputValue(pathInput, loadedDir.currentPath));
    act(() => {
      back();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(confirmation()).toBeNull();
  });

  it('implements WAI-ARIA tablist keyboard navigation (ArrowRight/ArrowLeft/Home/End + IME guard), roving tabIndex, tabpanel switch, and omits aria-controls when hosts is empty', async () => {
    vi.spyOn(hostsApi, 'listDirs').mockResolvedValue(makeBrowseResponse(MAC_HOST, []));
    vi.spyOn(githubApi, 'listRepos').mockResolvedValue({ items: [] });

    const { container, root } = mountRoot();

    await act(async () => {
      root.render(
        <AddProjectModal
          open
          hosts={[MAC_HOST]}
          projects={[]}
          defaultHostId="hst_mac"
          onClose={vi.fn()}
          onProjectAdded={vi.fn()}
        />,
      );
    });

    const tablist = container.querySelector<HTMLElement>('[role="tablist"]')!;
    const tabs = Array.from(tablist.querySelectorAll<HTMLButtonElement>('button[role="tab"]'));
    expect(tabs.length).toBe(3);
    const [browseTab, discoverTab, githubTab] = tabs as [
      HTMLButtonElement,
      HTMLButtonElement,
      HTMLButtonElement,
    ];

    const assertActiveTab = (expected: HTMLButtonElement, panelClass: string) => {
      for (const t of tabs) {
        expect(t.getAttribute('aria-selected')).toBe(t === expected ? 'true' : 'false');
        expect(t.tabIndex).toBe(t === expected ? 0 : -1);
      }
      const panel = container.querySelector<HTMLElement>('[role="tabpanel"]');
      expect(panel).toBeTruthy();
      expect(panel!.className).toContain(panelClass);
      expect(panel!.getAttribute('aria-labelledby')).toBe(expected.id);
      expect(expected.getAttribute('aria-controls')).toBe(panel!.id);
    };

    assertActiveTab(browseTab, 'cc-ap-browse');
    browseTab.focus();

    // IME composition / keyCode 229 must NOT move focus or switch tabs
    act(() => {
      dispatchKeyDown(tablist, 'ArrowRight', { isComposing: true });
      dispatchKeyDown(tablist, 'ArrowRight', { keyCode: 229 });
    });
    assertActiveTab(browseTab, 'cc-ap-browse');
    expect(document.activeElement).toBe(browseTab);

    // ArrowRight -> Discover
    await act(async () => {
      dispatchKeyDown(tablist, 'ArrowRight');
    });
    expect(document.activeElement).toBe(discoverTab);
    assertActiveTab(discoverTab, 'cc-ap-discover');

    // End -> GitHub
    await act(async () => {
      dispatchKeyDown(tablist, 'End');
    });
    expect(document.activeElement).toBe(githubTab);
    assertActiveTab(githubTab, 'cc-ap-github');

    // ArrowRight wrap-around -> Browse
    await act(async () => {
      dispatchKeyDown(tablist, 'ArrowRight');
    });
    expect(document.activeElement).toBe(browseTab);
    assertActiveTab(browseTab, 'cc-ap-browse');

    // ArrowLeft wrap-around -> GitHub
    await act(async () => {
      dispatchKeyDown(tablist, 'ArrowLeft');
    });
    expect(document.activeElement).toBe(githubTab);
    assertActiveTab(githubTab, 'cc-ap-github');

    // Home -> Browse
    await act(async () => {
      dispatchKeyDown(tablist, 'Home');
    });
    expect(document.activeElement).toBe(browseTab);
    assertActiveTab(browseTab, 'cc-ap-browse');

    // Empty hosts -> omit aria-controls on all tabs and do not render tabpanel
    await act(async () => {
      root.render(
        <AddProjectModal
          open
          hosts={[]}
          projects={[]}
          defaultHostId={null}
          onClose={vi.fn()}
          onProjectAdded={vi.fn()}
        />,
      );
    });
    expect(container.querySelector('[role="tabpanel"]')).toBeNull();
    for (const t of container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')) {
      expect(t.hasAttribute('aria-controls')).toBe(false);
    }

    await act(async () => root.unmount());
  });

  it('handles capture-phase Escape-to-clear on dirFilter & ghQuery, releases trap on blur, and clears filter/focus across host online→offline→online flap', async () => {
    vi.spyOn(hostsApi, 'listDirs').mockResolvedValue(
      makeBrowseResponse(MAC_HOST, [
        {
          name: 'alpha-service',
          path: '/Users/gordon/githome/alpha-service',
          hidden: false,
          alreadyRegistered: false,
          markers: ['Node'],
        },
        {
          name: 'beta-worker',
          path: '/Users/gordon/githome/beta-worker',
          hidden: false,
          alreadyRegistered: false,
          markers: ['Go'],
        },
      ]),
    );
    vi.spyOn(githubApi, 'listRepos').mockResolvedValue({
      items: [
        makeGithubRepo({
          nameWithOwner: 'acme/alpha',
          name: 'alpha',
          url: 'https://github.com/acme/alpha',
          sshUrl: 'git@github.com:acme/alpha.git',
          description: 'Alpha',
        }),
      ],
    });

    const onClose = vi.fn();
    const { container, root } = mountRoot();

    await act(async () => {
      root.render(
        <AddProjectModal
          open
          hosts={[MAC_HOST]}
          projects={[]}
          defaultHostId="hst_mac"
          onClose={onClose}
          onProjectAdded={vi.fn()}
        />,
      );
    });

    // 1. dirFilter: focus + non-empty sets data-escape-trap="true"; first Esc clears & retains focus, second Esc closes
    const dirFilter = container.querySelector<HTMLInputElement>('input[aria-label="过滤子文件夹"]')!;
    act(() => {
      dirFilter.focus();
    });
    expect(dirFilter.getAttribute('data-escape-trap')).toBeNull();

    act(() => {
      setInputValue(dirFilter, 'alpha');
    });
    expect(dirFilter.getAttribute('data-escape-trap')).toBe('true');

    act(() => {
      dispatchKeyDown(window, 'Escape');
    });
    expect(dirFilter.value).toBe('');
    expect(document.activeElement).toBe(dirFilter);
    expect(dirFilter.getAttribute('data-escape-trap')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    act(() => {
      dispatchKeyDown(window, 'Escape');
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // 2. Blur removes data-escape-trap even while non-empty -> Escape closes directly
    onClose.mockClear();
    act(() => {
      dirFilter.focus();
      setInputValue(dirFilter, 'beta');
    });
    expect(dirFilter.getAttribute('data-escape-trap')).toBe('true');
    act(() => {
      dirFilter.blur();
    });
    expect(dirFilter.getAttribute('data-escape-trap')).toBeNull();
    act(() => {
      dispatchKeyDown(window, 'Escape');
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // 3. ghQuery on GitHub tab: first Esc clears & keeps focus, second Esc closes; blur also clears trap
    onClose.mockClear();
    const ghTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="tab"]'),
    ).find((b) => b.textContent?.includes('从 GitHub 克隆'))!;
    await act(async () => {
      ghTab.click();
    });
    const ghQuery = container.querySelector<HTMLInputElement>('input[aria-label="搜索 GitHub 仓库"]')!;
    act(() => {
      ghQuery.focus();
      setInputValue(ghQuery, 'acme');
    });
    expect(ghQuery.getAttribute('data-escape-trap')).toBe('true');

    act(() => {
      dispatchKeyDown(window, 'Escape');
    });
    expect(ghQuery.value).toBe('');
    expect(document.activeElement).toBe(ghQuery);
    expect(ghQuery.getAttribute('data-escape-trap')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    act(() => {
      dispatchKeyDown(window, 'Escape');
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Blur on ghQuery removes data-escape-trap even while non-empty -> Escape closes directly
    onClose.mockClear();
    act(() => {
      ghQuery.focus();
      setInputValue(ghQuery, 'acme');
    });
    expect(ghQuery.getAttribute('data-escape-trap')).toBe('true');
    act(() => {
      ghQuery.blur();
    });
    expect(ghQuery.getAttribute('data-escape-trap')).toBeNull();
    act(() => {
      dispatchKeyDown(window, 'Escape');
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // 4. Host online → offline → online flap resets filter & focus state so Escape never deadlocks
    onClose.mockClear();
    const browseTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="tab"]'),
    ).find((b) => b.textContent?.includes('浏览本机目录'))!;
    await act(async () => {
      browseTab.click();
    });
    const dirFilterBeforeFlap = container.querySelector<HTMLInputElement>(
      'input[aria-label="过滤子文件夹"]',
    )!;
    act(() => {
      dirFilterBeforeFlap.focus();
      setInputValue(dirFilterBeforeFlap, 'alpha');
    });
    expect(dirFilterBeforeFlap.getAttribute('data-escape-trap')).toBe('true');

    // Host goes offline
    await act(async () => {
      root.render(
        <AddProjectModal
          open
          hosts={[{ ...MAC_HOST, online: false }]}
          projects={[]}
          defaultHostId="hst_mac"
          onClose={onClose}
          onProjectAdded={vi.fn()}
        />,
      );
    });
    // Host returns online
    await act(async () => {
      root.render(
        <AddProjectModal
          open
          hosts={[MAC_HOST]}
          projects={[]}
          defaultHostId="hst_mac"
          onClose={onClose}
          onProjectAdded={vi.fn()}
        />,
      );
    });

    const dirFilterAfterFlap = container.querySelector<HTMLInputElement>(
      'input[aria-label="过滤子文件夹"]',
    )!;
    expect(dirFilterAfterFlap.value).toBe('');
    expect(dirFilterAfterFlap.getAttribute('data-escape-trap')).toBeNull();
    act(() => {
      dispatchKeyDown(window, 'Escape');
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
  });

  it('guards IME 229 Enter on nameInput & manualCloneInput, exposes aria-label & noValidate localized errors, and allows horizontal touch swipe on .cc-ap-host-pills', async () => {
    vi.spyOn(hostsApi, 'listDirs').mockResolvedValue(makeBrowseResponse(MAC_HOST, []));
    vi.spyOn(githubApi, 'listRepos').mockResolvedValue({ items: [] });
    const createSpy = vi.spyOn(projectsApi, 'create').mockResolvedValue(MAC_PROJECT);
    const cloneSpy = vi.spyOn(githubApi, 'cloneRepo').mockResolvedValue(MAC_PROJECT);

    const { container, root } = mountRoot();

    await act(async () => {
      root.render(
        <AddProjectModal
          open
          hosts={[MAC_HOST, WIN_HOST]}
          projects={[]}
          defaultHostId="hst_mac"
          onClose={vi.fn()}
          onProjectAdded={vi.fn()}
        />,
      );
    });

    // Horizontal touch swipe allowed on .cc-ap-host-pills
    const hostPillsWrap = container.querySelector<HTMLElement>('.cc-ap-host-pills')!;
    const firstPill = hostPillsWrap.querySelector<HTMLButtonElement>('button')!;
    Object.defineProperty(hostPillsWrap, 'scrollWidth', { configurable: true, value: 420 });
    Object.defineProperty(hostPillsWrap, 'clientWidth', { configurable: true, value: 200 });
    hostPillsWrap.scrollLeft = 60;

    firstPill.dispatchEvent(makeTouchEvent('touchstart', 160, 40));
    const horizMove = makeTouchEvent('touchmove', 110, 42);
    firstPill.dispatchEvent(horizMove);
    expect(horizMove.defaultPrevented).toBe(false);

    // nameInput IME 229 & isComposing Enter guard + noValidate localized error
    const nameInput = container.querySelector<HTMLInputElement>('.cc-ap-name-input')!;
    const footerForm = container.querySelector<HTMLFormElement>('.cc-ap-pinned-footer')!;
    expect(footerForm.noValidate).toBe(true);

    const ime229Name = dispatchKeyDown(nameInput, 'Enter', { keyCode: 229 });
    const composingName = dispatchKeyDown(nameInput, 'Enter', { isComposing: true });
    expect(ime229Name.defaultPrevented).toBe(true);
    expect(composingName.defaultPrevented).toBe(true);
    expect(createSpy).not.toHaveBeenCalled();

    act(() => {
      setInputValue(nameInput, '   ');
    });
    await act(async () => {
      footerForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(container.textContent).toContain('请先选择或输入有效的本地项目路径与项目名称');
    expect(createSpy).not.toHaveBeenCalled();

    // GitHub tab: manualCloneInput aria-label, IME 229 Enter guard, noValidate localized validation
    const ghTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="tab"]'),
    ).find((b) => b.textContent?.includes('从 GitHub 克隆'))!;
    await act(async () => {
      ghTab.click();
    });
    const manualForm = container.querySelector<HTMLFormElement>('.cc-ap-manual-clone')!;
    const manualInput = manualForm.querySelector<HTMLInputElement>('.cc-ap-manual-clone-input')!;
    expect(manualForm.noValidate).toBe(true);
    expect(manualInput.getAttribute('aria-label')).toBe('Git 仓库地址或 owner/repo');

    const ime229Clone = dispatchKeyDown(manualInput, 'Enter', { keyCode: 229 });
    const composingClone = dispatchKeyDown(manualInput, 'Enter', { isComposing: true });
    expect(ime229Clone.defaultPrevented).toBe(true);
    expect(composingClone.defaultPrevented).toBe(true);
    expect(cloneSpy).not.toHaveBeenCalled();

    act(() => {
      setInputValue(manualInput, 'not a valid repo');
    });
    await act(async () => {
      manualForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(container.textContent).toContain('请输入有效的仓库标识');
    expect(cloneSpy).not.toHaveBeenCalled();

    await act(async () => root.unmount());
  });
});

async function pickCreationModel(container: HTMLElement, harnessLabel: string) {
  const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="切换执行器与模型"]')!;
  await act(async () => trigger.click());
  const picker = document.querySelector('.v3-model-popover[data-layout=tabs]')!;
  const tab = [...picker.querySelectorAll<HTMLButtonElement>('[role=tab]')]
    .find((button) => button.querySelector('.v3-model-rail-name')?.textContent === harnessLabel)!;
  await act(async () => tab.click());
  const model = picker.querySelector<HTMLButtonElement>('[role=option]')!;
  await act(async () => model.click());
}

describe('NewTaskModal — Submit Guards, Team Mode, Error Recovery & Touch Boundaries', () => {
  const origInnerWidth = window.innerWidth;
  const origInnerHeight = window.innerHeight;
  const origMatchMedia = window.matchMedia;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mockViewport(1280, 800, false);
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    vi.spyOn(teamsApi, 'list').mockResolvedValue({
      items: [
        {
          id: 'tpl_default_coding_team',
          slug: 'default-coding-team',
          name: '标准 5 角色编码团队',
          description: 'Team template',
          isDefault: true,
          roles: [
            {
              role: 'orchestrator',
              label: '主控',
              harness: 'codex',
              model: 'gpt-5.4',
              effort: 'high',
              permissionLevel: 'auto_in_worktree',
              fallbacks: [],
            },
            {
              role: 'implementer',
              label: '实现',
              harness: 'codex',
              model: 'gpt-5.4',
              effort: 'high',
              permissionLevel: 'auto_in_worktree',
              fallbacks: [],
            },
          ],
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
      ],
    });
  });

  afterEach(async () => {
    await cleanupMountedRoots();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: origInnerWidth,
    });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: origInnerHeight,
    });
    window.matchMedia = origMatchMedia;
  });

  it('guards title IME 229 Enter, blocks submit/⌘⏎ on missing CLI / non-manual / busy, and blocks useBackDismiss / Escape / Close / Cancel / backdrop while busy', async () => {
    // Use mobile touch viewport so useBackDismiss registers its popstate listener
    mockViewport(375, 667, true);
    vi.spyOn(githubApi, 'listIssues').mockResolvedValue({ items: [] });
    const createDeferred = makeDeferred<TaskItem>();
    const createSpy = vi.spyOn(tasksApi, 'create').mockReturnValue(createDeferred.promise);

    const onClose = vi.fn();
    const onTaskCreated = vi.fn();
    const { container, root } = mountRoot();

    await act(async () => {
      root.render(
        <NewTaskModal
          open
          hosts={[MAC_HOST, WIN_HOST]}
          projects={[MAC_PROJECT, WIN_PROJECT]}
          defaultHostId="hst_win"
          defaultProjectId="prj_win_cc"
          onClose={onClose}
          onTaskCreated={onTaskCreated}
        />,
      );
    });

    const modelTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="切换执行器与模型"]')!;
    await act(async () => {
      modelTrigger.focus();
      modelTrigger.click();
    });
    const modelPickerSelector = '[role="dialog"][aria-label="执行器与模型选择器"]';
    expect(document.body.querySelector(modelPickerSelector)).toBeTruthy();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector(modelPickerSelector)).toBeNull();
    expect(container.querySelector('[role="dialog"][aria-label="新建会话"]')).toBeTruthy();

    // Open advanced details and verify title input IME 229 & isComposing Enter guard
    const details = container.querySelector<HTMLDetailsElement>('details.cc-nt-advanced-box')!;
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
    });
    const titleInput = container.querySelector<HTMLInputElement>(
      'input[placeholder="留空按首条消息命名"]',
    )!;
    expect(titleInput).toBeTruthy();
    const ime229Title = dispatchKeyDown(titleInput, 'Enter', { keyCode: 229 });
    const composingTitle = dispatchKeyDown(titleInput, 'Enter', { isComposing: true });
    expect(ime229Title.defaultPrevented).toBe(true);
    expect(composingTitle.defaultPrevented).toBe(true);
    expect(createSpy).not.toHaveBeenCalled();

    // Select Antigravity (missing CLI on WIN_HOST) -> blocks ⌘⏎ and form submit
    await pickCreationModel(container, 'Antigravity');
    const cliAlert = container.querySelector<HTMLElement>('.cc-new-host-cli-alert');
    expect(cliAlert).toBeTruthy();
    expect(cliAlert?.getAttribute('role')).toBe('alert');

    const promptInput = container.querySelector<HTMLTextAreaElement>('.cc-nt-prompt-input')!;
    const writing = promptInput.closest('.cc-composer-pod')!;
    const deck = writing.closest('.cc-composer-deck')!;
    expect(deck.querySelector(':scope > .cc-composer-parameters')).toBeTruthy();
    expect(deck.querySelector(':scope > .cc-composer-actions [aria-label="发送首条消息"]')).toBeTruthy();
    expect(writing.querySelector('.cc-composer-bar')).toBeNull();

    const form = container.querySelector<HTMLFormElement>('form.cc-nt-modal-form')!;
    act(() => {
      dispatchKeyDown(promptInput, 'Enter', { metaKey: true });
    });
    expect(createSpy).not.toHaveBeenCalled();

    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(createSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain('未检测到 ANTIGRAVITY CLI');

    // Switch back to Codex (installed) and switch to sourceMode='issue' -> form submit blocked when sourceMode !== 'manual'
    await pickCreationModel(container, 'Codex');
    const issueBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.cc-nt-source-seg button'),
    ).find((b) => b.textContent?.includes('GitHub Issue'))!;
    await act(async () => {
      issueBtn.click();
    });
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(createSpy).not.toHaveBeenCalled();

    // Switch back to manual mode and submit via ⌘⏎ -> enters busy state
    const manualBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.cc-nt-source-seg button'),
    ).find((b) => b.textContent?.includes('直接新建'))!;
    await act(async () => {
      manualBtn.click();
    });
    const promptAfterManual = container.querySelector<HTMLTextAreaElement>('.cc-nt-prompt-input')!;
    // IME 229 / composing ⌘⏎ on prompt textarea must NOT submit
    act(() => {
      dispatchKeyDown(promptAfterManual, 'Enter', { metaKey: true, keyCode: 229 });
      dispatchKeyDown(promptAfterManual, 'Enter', { metaKey: true, isComposing: true });
    });
    expect(createSpy).not.toHaveBeenCalled();

    // Trigger submit via ⌘⏎ -> enters busy state
    await act(async () => {
      const ev = dispatchKeyDown(promptAfterManual, 'Enter', { metaKey: true });
      expect(ev.defaultPrevented).toBe(true);
    });
    expect(createSpy).toHaveBeenCalledTimes(1);

    // While busy: second ⌘⏎ and form submit are blocked
    await act(async () => {
      dispatchKeyDown(promptAfterManual, 'Enter', { metaKey: true });
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(createSpy).toHaveBeenCalledTimes(1);

    // While busy: useBackDismiss (popstate), Escape, Close button, Cancel button, and backdrop click are ALL blocked!
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
      dispatchKeyDown(window, 'Escape');
    });
    const closeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!;
    const cancelBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '取消',
    )!;
    const backdrop = container.querySelector<HTMLElement>('.v3-new-task-backdrop')!;
    expect(closeBtn.disabled).toBe(true);
    expect(cancelBtn.disabled).toBe(true);
    act(() => {
      closeBtn.click();
      cancelBtn.click();
      backdrop.click();
    });
    expect(onClose).not.toHaveBeenCalled();

    // Resolve submit -> succeeds and closes
    await act(async () => {
      createDeferred.resolve(makeTask({ hostId: 'hst_win', projectId: 'prj_win_cc' }));
      await Promise.resolve();
    });
    expect(onTaskCreated).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
  });

  it('does not disable Team mode when single-agent CLI is missing, and reveals the model/harness panel when switching Team → Issue/PR', async () => {
    const sampleIssue = makeGithubIssue({
      number: 7,
      title: 'Team vs Issue check',
      body: 'Details',
      url: 'https://github.com/acme/cc-agent/issues/7',
      author: 'gordon',
    });
    const samplePr = makeGithubPr({
      number: 18,
      title: 'Refactor modal guards',
      url: 'https://github.com/acme/cc-agent/pull/18',
      headRefName: 'feat/guards',
      baseRefName: 'main',
    });
    vi.spyOn(githubApi, 'listIssues').mockResolvedValue({ items: [sampleIssue] });
    vi.spyOn(githubApi, 'listPrs').mockResolvedValue({ items: [samplePr] });
    const createSpy = vi
      .spyOn(tasksApi, 'create')
      .mockResolvedValue(makeTask({ hostId: 'hst_win', projectId: 'prj_win_cc' }));

    const { container, root } = mountRoot();

    await act(async () => {
      root.render(
        <NewTaskModal
          open
          hosts={[MAC_HOST, WIN_HOST]}
          projects={[MAC_PROJECT, WIN_PROJECT]}
          defaultHostId="hst_win"
          defaultProjectId="prj_win_cc"
          onClose={vi.fn()}
          onTaskCreated={vi.fn()}
        />,
      );
    });

    // Pick Antigravity (missing on WIN_HOST) in single-agent mode -> primary submit disabled
    await pickCreationModel(container, 'Antigravity');
    expect(container.querySelector('button[aria-label="切换执行器与模型"]')).toBeTruthy();
    expect(container.querySelector('.cc-new-host-cli-alert')).toBeTruthy();
    const submitBtn = container.querySelector<HTMLButtonElement>(
      '.cc-nt-sticky-footer button[type="submit"]',
    )!;
    expect(submitBtn.disabled).toBe(true);

    // Switch to Team mode -> model panel hides, effectiveMissingCli becomes false, submit is ENABLED!
    const details = container.querySelector<HTMLDetailsElement>('details.cc-nt-advanced-box')!;
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
    });
    const teamBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.cc-nt-dispatch-seg button'),
    ).find((b) => b.textContent?.includes('团队模板'))!;
    await act(async () => {
      teamBtn.click();
    });

    expect(container.querySelector('button[aria-label="切换执行器与模型"]')).toBeNull();
    expect(container.querySelector('.cc-new-host-cli-alert')).toBeNull();
    expect(submitBtn.disabled).toBe(false);
    expect(container.querySelector('.cc-new-model-summary')?.textContent).toContain('团队编排');

    // Switch Team → Issue -> showModelPanel becomes true again and reveals model/harness panel & CLI alert!
    const issueBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.cc-nt-source-seg button'),
    ).find((b) => b.textContent?.includes('GitHub Issue'))!;
    await act(async () => {
      issueBtn.click();
    });
    expect(container.querySelector('button[aria-label="切换执行器与模型"]')).toBeTruthy();
    expect(container.querySelector('.cc-new-host-cli-alert[role="alert"]')).toBeTruthy();
    const createIssueBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '一键建任务',
    )!;
    expect(createIssueBtn.disabled).toBe(true);

    // Switch Team → PR -> showModelPanel stays true and reveals model/harness panel!
    const prBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.cc-nt-source-seg button'),
    ).find((b) => b.textContent?.includes('PR Review 修复'))!;
    await act(async () => {
      prBtn.click();
    });
    expect(container.querySelector('button[aria-label="切换执行器与模型"]')).toBeTruthy();
    expect(container.querySelector('.cc-new-host-cli-alert[role="alert"]')).toBeTruthy();

    // Switch back to manual (still in Team mode) -> team submission succeeds despite missing Antigravity CLI!
    const manualBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.cc-nt-source-seg button'),
    ).find((b) => b.textContent?.includes('直接新建'))!;
    await act(async () => {
      manualBtn.click();
    });
    expect(container.querySelector('button[aria-label="切换执行器与模型"]')).toBeNull();
    const form = container.querySelector<HTMLFormElement>('form.cc-nt-modal-form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'prj_win_cc',
        teamTemplateId: 'tpl_default_coding_team',
        role: 'orchestrator',
      }),
    );

    await act(async () => root.unmount());
  });

  it('renders localized Banner + working 重试 on failed Issues/PRs/PR-comments fetches, drops stale PR comments via prCommentsReqSeqRef, and clears stale error when switching back to manual', async () => {
    const issueItem = makeGithubIssue({
      number: 101,
      title: 'Recovered Issue',
      body: 'Issue body',
      url: 'https://github.com/acme/cc-agent/issues/101',
      author: 'alice',
    });
    const pr41 = makeGithubPr({
      number: 41,
      title: 'PR Forty One',
      url: 'https://github.com/acme/cc-agent/pull/41',
      headRefName: 'feat/pr-41',
      baseRefName: 'main',
    });
    const pr42 = makeGithubPr({
      number: 42,
      title: 'PR Forty Two',
      url: 'https://github.com/acme/cc-agent/pull/42',
      headRefName: 'feat/pr-42',
      baseRefName: 'main',
    });
    const comment41: GithubPRCommentItem = {
      id: 'cm_41',
      kind: 'review_comment',
      path: 'src/a.ts',
      line: 12,
      author: 'bob',
      body: 'Recovered PR41 comment',
    };
    const comment42: GithubPRCommentItem = {
      id: 'cm_42',
      kind: 'review_comment',
      path: 'src/b.ts',
      line: 24,
      author: 'carol',
      body: 'Fresh PR42 comment',
    };

    const listIssuesSpy = vi
      .spyOn(githubApi, 'listIssues')
      .mockRejectedValueOnce(new Error('gh issues auth failed'))
      .mockResolvedValue({ items: [issueItem] });
    const listPrsSpy = vi
      .spyOn(githubApi, 'listPrs')
      .mockRejectedValueOnce(new Error('gh prs rate limited'))
      .mockResolvedValue({ items: [pr41, pr42] });

    const stalePr41CommentsDeferred =
      makeDeferred<ReturnType<typeof makePrCommentsResponse>>();
    let pr41Calls = 0;
    const listPrCommentsSpy = vi
      .spyOn(githubApi, 'listPrComments')
      .mockImplementation((_pid, prNum) => {
        if (prNum === 41) {
          pr41Calls += 1;
          if (pr41Calls === 1) return Promise.reject(new Error('gh comments failed'));
          if (pr41Calls === 2) return Promise.resolve(makePrCommentsResponse(pr41, [comment41]));
          return stalePr41CommentsDeferred.promise;
        }
        return Promise.resolve(makePrCommentsResponse(pr42, [comment42]));
      });

    const { container, root } = mountRoot();

    await act(async () => {
      root.render(
        <NewTaskModal
          open
          hosts={[MAC_HOST]}
          projects={[MAC_PROJECT]}
          defaultHostId="hst_mac"
          defaultProjectId="prj_mac_cc"
          onClose={vi.fn()}
          onTaskCreated={vi.fn()}
        />,
      );
    });

    const details = container.querySelector<HTMLDetailsElement>('details.cc-nt-advanced-box')!;
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
    });
    const getSourceBtn = (text: string) =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-nt-source-seg button')).find(
        (b) => b.textContent?.includes(text),
      )!;

    // 1. Failed Issues fetch -> localized Banner + Retry (NOT misleading empty copy)
    await act(async () => {
      getSourceBtn('GitHub Issue').click();
    });
    expect(container.textContent).toContain('读取 GitHub Issues 失败');
    expect(container.textContent).not.toContain('未找到开放中的 Issue');
    const issueRetryBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-banner button')).find(
      (b) => b.textContent?.trim() === '重试',
    )!;
    expect(issueRetryBtn).toBeTruthy();
    await act(async () => {
      issueRetryBtn.click();
    });
    expect(listIssuesSpy).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('#101 Recovered Issue');

    // 2. Failed PRs fetch -> localized Banner + Retry (NOT misleading empty copy)
    await act(async () => {
      getSourceBtn('PR Review 修复').click();
    });
    expect(container.textContent).toContain('读取 GitHub Pull Requests 失败');
    expect(container.textContent).not.toContain('未找到开放中的 Pull Request');
    const prRetryBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-banner button')).find(
      (b) => b.textContent?.trim() === '重试',
    )!;
    expect(prRetryBtn).toBeTruthy();
    await act(async () => {
      prRetryBtn.click();
    });
    expect(listPrsSpy).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('#41 PR Forty One');
    expect(container.textContent).toContain('#42 PR Forty Two');

    // 3. Failed PR comments fetch -> localized Banner + Retry (NOT misleading empty copy)
    const clickPrRow = async (label: string) => {
      const btn = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-nt-pr-row')).find(
        (b) => b.textContent?.includes(label),
      )!;
      await act(async () => {
        btn.click();
      });
    };
    await clickPrRow('#41 PR Forty One');
    expect(container.textContent).toContain('读取 PR 评论失败');
    expect(container.textContent).not.toContain('该 PR 暂无 Review 评论');
    const commentsRetryBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.cc-banner button'),
    ).find((b) => b.textContent?.trim() === '重试')!;
    expect(commentsRetryBtn).toBeTruthy();
    await act(async () => {
      commentsRetryBtn.click();
    });
    expect(listPrCommentsSpy).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Recovered PR41 comment');

    // 4. Stale PR comments response dropped by prCommentsReqSeqRef
    const switchPrBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '切换 PR',
    )!;
    await act(async () => {
      switchPrBtn.click();
    });
    // Trigger slow PR #41 comment load (call #3 -> stays pending)
    await clickPrRow('#41 PR Forty One');
    // Switch to manual (invalidates prCommentsReqSeqRef & clears loading/errors), then back to PR and select PR #42
    await act(async () => {
      getSourceBtn('直接新建').click();
    });
    await act(async () => {
      getSourceBtn('PR Review 修复').click();
    });
    await clickPrRow('#42 PR Forty Two');
    expect(container.textContent).toContain('Fresh PR42 comment');

    // Resolve the stale PR #41 promise now -> must be dropped!
    await act(async () => {
      stalePr41CommentsDeferred.resolve(
        makePrCommentsResponse(pr41, [
          {
            id: 'cm_stale',
            kind: 'review_comment',
            path: 'src/stale.ts',
            line: 1,
            author: 'old',
            body: 'STALE PR41 RESPONSE MUST BE DROPPED',
          },
        ]),
      );
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Fresh PR42 comment');
    expect(container.textContent).not.toContain('STALE PR41 RESPONSE MUST BE DROPPED');

    // 5. Switching back to 'manual' clears stale source error banner
    listIssuesSpy.mockRejectedValueOnce(new Error('读取 Issue 暂时失败'));
    await act(async () => {
      getSourceBtn('GitHub Issue').click();
    });
    expect(container.textContent).toContain('读取 Issue 暂时失败');
    await act(async () => {
      getSourceBtn('直接新建').click();
    });
    expect(container.textContent).not.toContain('读取 Issue 暂时失败');
    expect(container.querySelector('.cc-banner-error')).toBeNull();

    await act(async () => root.unmount());
  });

  it('shows 创建中… loading state on Issue & PR-fix creation buttons, renders ChevronRightIcon in details, exposes group/aria-pressed on toggles & role=alert on CLI warning', async () => {
    const issueItem = makeGithubIssue({
      number: 55,
      title: 'Loading state test issue',
      body: 'Body',
      url: 'https://github.com/acme/cc-agent/issues/55',
      author: 'alice',
    });
    const prItem = makeGithubPr({
      number: 88,
      title: 'Loading state test PR',
      url: 'https://github.com/acme/cc-agent/pull/88',
      headRefName: 'feat/loading',
      baseRefName: 'main',
    });
    const prComment: GithubPRCommentItem = {
      id: 'cm_88',
      kind: 'review_comment',
      path: 'src/x.ts',
      line: 5,
      author: 'reviewer',
      body: 'Please handle loading state',
    };

    const createIssueDeferred = makeDeferred<TaskItem>();
    const createPrFixDeferred = makeDeferred<TaskItem>();
    vi.spyOn(githubApi, 'listIssues').mockResolvedValue({ items: [issueItem] });
    vi.spyOn(githubApi, 'listPrs').mockResolvedValue({ items: [prItem] });
    vi.spyOn(githubApi, 'listPrComments').mockResolvedValue(
      makePrCommentsResponse(prItem, [prComment]),
    );
    vi.spyOn(githubApi, 'createTaskFromIssue').mockReturnValue(createIssueDeferred.promise);
    vi.spyOn(githubApi, 'createPrFixTask').mockReturnValue(createPrFixDeferred.promise);

    const { container, root } = mountRoot();

    // Verify details chevron, group + aria-pressed, and Issue creation loading state
    const onTaskCreated1 = vi.fn();
    await act(async () => {
      root.render(
        <NewTaskModal
          open
          hosts={[MAC_HOST, WIN_HOST]}
          projects={[MAC_PROJECT, WIN_PROJECT]}
          defaultHostId="hst_mac"
          defaultProjectId="prj_mac_cc"
          onClose={vi.fn()}
          onTaskCreated={onTaskCreated1}
        />,
      );
    });

    const details = container.querySelector<HTMLDetailsElement>('details.cc-nt-advanced-box')!;
    const chevron = details.querySelector('svg.cc-nt-advanced-chev');
    expect(chevron).toBeTruthy();

    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
    });

    const sourceGroup = container.querySelector<HTMLElement>('.cc-nt-source-seg')!;
    const dispatchGroup = container.querySelector<HTMLElement>('.cc-nt-dispatch-seg')!;
    expect(sourceGroup.getAttribute('role')).toBe('group');
    expect(dispatchGroup.getAttribute('role')).toBe('group');

    const sourceBtns = Array.from(sourceGroup.querySelectorAll<HTMLButtonElement>('button'));
    expect(sourceBtns[0]?.getAttribute('aria-pressed')).toBe('true');
    expect(sourceBtns[1]?.getAttribute('aria-pressed')).toBe('false');
    expect(sourceBtns[2]?.getAttribute('aria-pressed')).toBe('false');

    const dispatchBtns = Array.from(dispatchGroup.querySelectorAll<HTMLButtonElement>('button'));
    expect(dispatchBtns[0]?.getAttribute('aria-pressed')).toBe('true');
    expect(dispatchBtns[1]?.getAttribute('aria-pressed')).toBe('false');

    // Switch to Issue mode and verify aria-pressed + 创建中… loading state
    await act(async () => {
      sourceBtns[1]!.click();
    });
    expect(sourceBtns[1]?.getAttribute('aria-pressed')).toBe('true');
    expect(sourceBtns[0]?.getAttribute('aria-pressed')).toBe('false');

    const createIssueBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '一键建任务',
    )!;
    await act(async () => {
      createIssueBtn.click();
    });
    expect(createIssueBtn.textContent).toContain('创建中…');
    expect(createIssueBtn.disabled).toBe(true);
    expect(createIssueBtn.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      createIssueDeferred.resolve(makeTask({ id: 'task_from_issue' }));
      await Promise.resolve();
    });
    expect(onTaskCreated1).toHaveBeenCalledWith(expect.objectContaining({ id: 'task_from_issue' }));

    // Fresh modal instance for PR-fix loading state + role="alert" check
    await act(async () => {
      root.render(
        <NewTaskModal
          open={false}
          hosts={[MAC_HOST, WIN_HOST]}
          projects={[MAC_PROJECT, WIN_PROJECT]}
          defaultHostId="hst_mac"
          defaultProjectId="prj_mac_cc"
          onClose={vi.fn()}
          onTaskCreated={vi.fn()}
        />,
      );
    });
    const onTaskCreated2 = vi.fn();
    await act(async () => {
      root.render(
        <NewTaskModal
          open
          hosts={[MAC_HOST, WIN_HOST]}
          projects={[MAC_PROJECT, WIN_PROJECT]}
          defaultHostId="hst_mac"
          defaultProjectId="prj_mac_cc"
          onClose={vi.fn()}
          onTaskCreated={onTaskCreated2}
        />,
      );
    });

    const details2 = container.querySelector<HTMLDetailsElement>('details.cc-nt-advanced-box')!;
    await act(async () => {
      details2.open = true;
      details2.dispatchEvent(new Event('toggle'));
    });
    const prTabBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.cc-nt-source-seg button'),
    ).find((b) => b.textContent?.includes('PR Review 修复'))!;
    await act(async () => {
      prTabBtn.click();
    });
    const prRow = container.querySelector<HTMLButtonElement>('.cc-nt-pr-row')!;
    await act(async () => {
      prRow.click();
    });
    const prFixBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('创建 PR 评论修复任务'),
    )!;
    await act(async () => {
      prFixBtn.click();
    });
    expect(prFixBtn.textContent).toContain('创建中…');
    expect(prFixBtn.disabled).toBe(true);
    expect(prFixBtn.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      createPrFixDeferred.resolve(makeTask({ id: 'task_from_pr_fix' }));
      await Promise.resolve();
    });
    expect(onTaskCreated2).toHaveBeenCalledWith(expect.objectContaining({ id: 'task_from_pr_fix' }));

    // Verify non-owning host pills stay locked while a project is bound, and unlock after switching back to free-chat
    const winHostPill = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[aria-label="选择会话落盘宿主机"] button'),
    ).find((b) => b.textContent?.includes('DESKTOP-WIN'))!;
    expect(winHostPill.disabled).toBe(true);
    expect(winHostPill.textContent).toContain('已锁定');

    const projectSelectTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="选择项目"]',
    )!;
    await act(async () => {
      projectSelectTrigger.click();
    });
    const freeChatOpt = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((b) => b.textContent?.includes('自由对话'))!;
    await act(async () => {
      freeChatOpt.click();
    });
    expect(winHostPill.disabled).toBe(false);

    // Verify .cc-new-host-cli-alert exposes role="alert" when target host lacks selected CLI
    await act(async () => winHostPill.click());
    await pickCreationModel(container, 'Antigravity');
    const cliAlert = container.querySelector<HTMLElement>('.cc-new-host-cli-alert');
    expect(cliAlert).toBeTruthy();
    expect(cliAlert?.getAttribute('role')).toBe('alert');

    await act(async () => root.unmount());
  });

  it('allows vertical touch scrolling inside nested .cc-nt-source-list even when outer .v3-new-task-body is at its scroll boundary', async () => {
    vi.spyOn(githubApi, 'listIssues').mockResolvedValue({
      items: [1, 2, 3, 4].map((n) =>
        makeGithubIssue({
          number: n,
          title: `Scrollable Issue #${n}`,
          body: '',
          url: `https://github.com/acme/cc-agent/issues/${n}`,
          author: 'alice',
        }),
      ),
    });

    const { container, root } = mountRoot();

    await act(async () => {
      root.render(
        <NewTaskModal
          open
          hosts={[MAC_HOST]}
          projects={[MAC_PROJECT]}
          defaultHostId="hst_mac"
          defaultProjectId="prj_mac_cc"
          onClose={vi.fn()}
          onTaskCreated={vi.fn()}
        />,
      );
    });

    const details = container.querySelector<HTMLDetailsElement>('details.cc-nt-advanced-box')!;
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
    });
    const issueBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.cc-nt-source-seg button'),
    ).find((b) => b.textContent?.includes('GitHub Issue'))!;
    await act(async () => {
      issueBtn.click();
    });

    const card = container.querySelector<HTMLElement>('.v3-new-task-card')!;
    const body = container.querySelector<HTMLElement>('.v3-new-task-body')!;
    const sourceList = container.querySelector<HTMLElement>('.cc-nt-source-list')!;
    expect(sourceList).toBeTruthy();

    // Outer body & card are at top scroll boundary (scrollTop = 0), while inner .cc-nt-source-list can scroll upward
    Object.defineProperty(card, 'scrollHeight', { configurable: true, value: 600 });
    Object.defineProperty(card, 'clientHeight', { configurable: true, value: 600 });
    card.scrollTop = 0;

    Object.defineProperty(body, 'scrollHeight', { configurable: true, value: 650 });
    Object.defineProperty(body, 'clientHeight', { configurable: true, value: 450 });
    body.scrollTop = 0;

    Object.defineProperty(sourceList, 'scrollHeight', { configurable: true, value: 480 });
    Object.defineProperty(sourceList, 'clientHeight', { configurable: true, value: 240 });
    sourceList.scrollTop = 90;

    const innerItem = sourceList.firstElementChild as HTMLElement;
    innerItem.dispatchEvent(makeTouchEvent('touchstart', 150, 200));
    // Finger moves downward (dy = +45): scrolls content back toward top inside .cc-nt-source-list
    const allowedNestedScroll = makeTouchEvent('touchmove', 150, 245);
    innerItem.dispatchEvent(allowedNestedScroll);
    expect(allowedNestedScroll.defaultPrevented).toBe(false);

    // When inner .cc-nt-source-list is ALSO at top boundary (scrollTop = 0), downward overscroll IS prevented
    sourceList.scrollTop = 0;
    innerItem.dispatchEvent(makeTouchEvent('touchstart', 150, 200));
    const blockedOverscroll = makeTouchEvent('touchmove', 150, 245);
    innerItem.dispatchEvent(blockedOverscroll);
    expect(blockedOverscroll.defaultPrevented).toBe(true);

    await act(async () => root.unmount());
  });
});

describe('theme.css — Soft-Keyboard, 320px/375px Touch Targets & 6-Theme WCAG AA+ CSS Guards', () => {
  const css = fs
    .readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8')
    .replace(/\r\n/g, '\n');

  it('never hides .cc-ap-pinned-footer under html[data-kb-open="1"] and compacts secondary chrome in both modals', () => {
    // Zero display: none rule on .cc-ap-pinned-footer under keyboard-open state
    expect(css).not.toMatch(
      /html\[data-kb-open=['"]1['"]\][^{]*\.cc-ap-pinned-footer[^{]*\{[^}]*display\s*:\s*none/s,
    );

    const kbPinnedMatch = css.match(
      /html\[data-kb-open=['"]1['"]\]\s*\.cc-ap-pinned-footer\s*\{([^}]*)\}/,
    );
    expect(kbPinnedMatch).toBeTruthy();
    expect(kbPinnedMatch![1]).not.toMatch(/display\s*:\s*none/);
    expect(kbPinnedMatch![1]).toContain('padding:');

    // Secondary chrome compacted in both AddProjectModal & NewTaskModal when keyboard opens
    expect(css).toContain("html[data-kb-open='1'] .cc-ap-head .cc-card-subtitle");
    expect(css).toContain("html[data-kb-open='1'] .cc-ap-quick-roots");
    expect(css).toContain("html[data-kb-open='1'] .cc-ap-breadcrumbs");
    expect(css).toContain("html[data-kb-open='1'] .cc-ap-autoopen-toggle");
    expect(css).toContain("html[data-kb-open='1'] .cc-ap-list");
    expect(css).toContain("html[data-kb-open='1'] .v3-new-task-head .cc-card-subtitle");
    expect(css).toContain("html[data-kb-open='1'] .cc-nt-sticky-footer .cc-new-model-summary");
    expect(css).toContain("html[data-kb-open='1'] .cc-nt-prompt-input");
    expect(css).not.toMatch(
      /html\[data-kb-open=['"]1['"]\]\s*\.cc-nt-sticky-footer\s*\{[^}]*display\s*:\s*none/s,
    );
  });

  it('keeps desktop .cc-ap-path-input free of !important and enforces 16px / >=40px mobile inputs & 40px !important touch buttons', () => {
    const desktopPathInputMatch = css.match(/\.cc-ap-path-input\s*\{([^}]*)\}/);
    expect(desktopPathInputMatch).toBeTruthy();
    expect(desktopPathInputMatch![1]).not.toContain('!important');

    // Mobile <=640px block
    const max640Idx = css.indexOf('@media (max-width: 640px) {\n  .cc-ap-card {');
    expect(max640Idx).toBeGreaterThan(-1);
    const max640Slice = css.slice(max640Idx, max640Idx + 3600);
    expect(max640Slice).toMatch(
      /\.cc-ap-path-input,\s*\.cc-ap-manual-clone-input,\s*\.cc-ap-name-input,\s*\.cc-ap-search-input\s*\{[^}]*font-size:\s*16px\s*!important;[^}]*min-height:\s*40px;/s,
    );
    expect(max640Slice).toMatch(
      /\.cc-ap-icon-btn\s*\{[^}]*width:\s*40px\s*!important;[^}]*min-width:\s*40px\s*!important;[^}]*height:\s*40px\s*!important;[^}]*min-height:\s*40px\s*!important;/s,
    );
    expect(max640Slice).toMatch(
      /\.cc-mini-btn\.cc-nt-add-proj-btn\s*\{[^}]*min-height:\s*40px\s*!important;/s,
    );

    // Coarse / touch pointer block
    const coarseIdx = css.indexOf('@media (hover: none), (pointer: coarse) {\n  .cc-ap-path-input,');
    expect(coarseIdx).toBeGreaterThan(-1);
    const coarseSlice = css.slice(coarseIdx, coarseIdx + 2400);
    expect(coarseSlice).toMatch(
      /\.cc-ap-path-input,\s*\.cc-ap-manual-clone-input,\s*\.cc-ap-name-input,\s*\.cc-ap-search-input\s*\{[^}]*font-size:\s*16px\s*!important;[^}]*min-height:\s*40px;/s,
    );
    expect(coarseSlice).toMatch(
      /\.cc-mini-btn\.cc-ap-icon-btn\s*\{[^}]*min-width:\s*40px\s*!important;[^}]*min-height:\s*40px\s*!important;[^}]*height:\s*40px\s*!important;/s,
    );
    expect(coarseSlice).toMatch(
      /\.cc-mini-btn\.cc-nt-add-proj-btn\s*\{[^}]*min-height:\s*40px\s*!important;/s,
    );
  });

  it('uses semantic tokens without hardcoded amber/white rgba on host/CLI badges, keeps active pills at var(--ink) over var(--accent-soft), gates hover in @media (hover: hover), and defines :focus-visible outlines', () => {
    const extractBlock = (selectorRe: RegExp): string => {
      const m = css.match(selectorRe);
      expect(m, `Expected CSS rule matching ${selectorRe}`).toBeTruthy();
      return m![1]!;
    };

    const hostOs = extractBlock(/\n\.cc-new-host-os\s*\{([^}]*)\}/);
    const activeHostOs = extractBlock(/\n\.cc-new-harness-pill\.active\s+\.cc-new-host-os\s*\{([^}]*)\}/);
    const hostWarn = extractBlock(/\n\.cc-new-host-warn\s*\{([^}]*)\}/);
    const hostCliAlert = extractBlock(/\n\.cc-new-host-cli-alert\s*\{([^}]*)\}/);
    const projHostTag = extractBlock(/\n\.cc-new-proj-host-tag\s*\{([^}]*)\}/);
    const activeProjHostTag = extractBlock(
      /\n\.cc-new-project-pill\.active\s+\.cc-new-proj-host-tag\s*\{([^}]*)\}/,
    );

    for (const block of [hostOs, activeHostOs, hostWarn, hostCliAlert, projHostTag, activeProjHostTag]) {
      expect(block).not.toMatch(/rgba\(\s*217\s*,\s*119\s*,\s*6/);
      expect(block).not.toMatch(/rgba\(\s*255\s*,\s*255\s*,\s*255\s*,\s*0\.1[68]/);
    }

    expect(hostWarn).toContain('var(--amberwash)');
    expect(hostWarn).toContain('var(--amberline)');
    expect(hostCliAlert).toContain('var(--amberwash)');
    expect(hostCliAlert).toContain('var(--amberline)');

    // Active harness & project pills use color: var(--ink) over var(--accent-soft)
    const activeHarnessPill = extractBlock(/\n\.cc-new-harness-pill\.active\s*\{([^}]*)\}/);
    expect(activeHarnessPill).toContain('var(--accent-soft');
    expect(activeHarnessPill).toContain('color: var(--ink)');

    const activeProjectPill = extractBlock(/\n\.cc-new-project-pill\.active\s*\{([^}]*)\}/);
    expect(activeProjectPill).toContain('var(--accent-soft');
    expect(activeProjectPill).toContain('color: var(--ink)');

    // Hover rules gated inside @media (hover: hover)
    expect(css).toMatch(
      /@media\s*\(hover:\s*hover\)\s*\{\s*\.cc-ap-crumb-btn:hover:not\(:disabled\)\s*\{[^}]*\}\s*\}/,
    );
    expect(css).toMatch(
      /@media\s*\(hover:\s*hover\)\s*\{\s*\.cc-ap-dir-row:hover\s*\{[^}]*\}\s*\}/,
    );

    // Consolidated :focus-visible outlines present for both modals
    const focusBlockMatch = css.match(
      /\.cc-new-harness-pill:focus-visible,[\s\S]*?\.cc-nt-watchdog-toggle input:focus-visible\s*\{([^}]*)\}/,
    );
    expect(focusBlockMatch).toBeTruthy();
    expect(focusBlockMatch![0]).toContain('.cc-ap-tabs button:focus-visible');
    expect(focusBlockMatch![0]).toContain('.cc-ap-crumb-btn:focus-visible');
    expect(focusBlockMatch![0]).toContain('.cc-ap-dir-main:focus-visible');
    expect(focusBlockMatch![0]).toContain('.cc-ap-search-input:focus-visible');
    expect(focusBlockMatch![0]).toContain('.cc-ap-icon-btn:focus-visible');
    expect(focusBlockMatch![0]).toContain('.cc-nt-add-proj-btn:focus-visible');
    expect(focusBlockMatch![0]).toContain('.cc-nt-advanced-summary:focus-visible');
    expect(focusBlockMatch![0]).toContain('.cc-nt-source-seg button:focus-visible');
    expect(focusBlockMatch![0]).toContain('.cc-nt-dispatch-seg button:focus-visible');
    expect(focusBlockMatch![0]).toContain('.cc-nt-pr-row:focus-visible');
    expect(focusBlockMatch![1]).toContain('outline: 2px solid var(--accent)');
  });
});
