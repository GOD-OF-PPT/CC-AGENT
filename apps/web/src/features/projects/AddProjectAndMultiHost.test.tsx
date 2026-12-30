// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  githubApi,
  hostsApi,
  projectsApi,
  tasksApi,
  teamsApi,
  type HostItem,
  type ProjectItem,
} from '../../lib/api';
import {
  AddProjectModal,
  deriveProjectNameFromPath,
  splitPathBreadcrumbs,
} from './AddProjectModal';
import { NewTaskModal } from '../tasks/NewTaskModal';
import { WorkbenchPage } from '../workbench/WorkbenchPage';

const MAC_HOST: HostItem = {
  id: 'hst_mac',
  name: 'MAC-DEV',
  os: 'darwin',
  arch: 'arm64',
  version: '0.4.18',
  online: true,
  lastSeenAt: '2026-12-18T14:40:00Z',
  lastAckSeq: 100,
  metrics: {},
  clis: [
    { kind: 'codex', installed: true, version: '0.171.0' },
    { kind: 'antigravity', installed: true, version: '1.6.0' },
    { kind: 'droid', installed: true, version: '0.228.0' },
  ],
  cloneRoot: '/Users/gordon/githome',
  revokedAt: null,
  createdAt: '2026-12-18T10:00:00Z',
};

const WIN_HOST: HostItem = {
  id: 'hst_win',
  name: 'DESKTOP-Q6CO5U9',
  os: 'windows',
  arch: 'amd64',
  version: '0.4.15',
  online: true,
  lastSeenAt: '2026-12-18T14:40:00Z',
  lastAckSeq: 200,
  metrics: {},
  clis: [
    { kind: 'codex', installed: true, version: '0.162.1' },
    { kind: 'antigravity', installed: false },
    { kind: 'droid', installed: true, version: '1.34.0' },
  ],
  cloneRoot: 'E:/githome',
  revokedAt: null,
  createdAt: '2026-12-10T10:00:00Z',
};

const PROJECTS: ProjectItem[] = [
  {
    id: 'prj_mac_cc',
    hostId: 'hst_mac',
    name: 'CC-AGENT',
    repoPath: '/Users/gordon/githome/CC-AGENT',
    githubRepo: null,
    defaultBranch: 'main',
    safeCommands: [],
    createdAt: '2026-12-18T10:05:00Z',
  },
  {
    id: 'prj_win_cc',
    hostId: 'hst_win',
    name: 'CC-AGENT',
    repoPath: 'E:/githome/CC-AGENT',
    githubRepo: null,
    defaultBranch: 'main',
    safeCommands: [],
    createdAt: '2026-12-10T10:05:00Z',
  },
];

describe('AddProjectModal & Multi-Host Target Selection', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    if (typeof window.matchMedia !== 'function') {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        value: () => ({
          matches: false,
          addEventListener: () => {},
          removeEventListener: () => {},
          addListener: () => {},
          removeListener: () => {},
        }),
      });
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('derives project names and builds breadcrumbs cleanly for both POSIX and Windows paths', () => {
    expect(deriveProjectNameFromPath('/Users/gordon/githome/CC-AGENT/')).toBe('CC-AGENT');
    expect(deriveProjectNameFromPath('E:\\githome\\tuilan-demo\\')).toBe('tuilan-demo');

    expect(splitPathBreadcrumbs('/Users/gordon/githome', false)).toEqual([
      { label: '/', path: '/' },
      { label: 'Users', path: '/Users' },
      { label: 'gordon', path: '/Users/gordon' },
      { label: 'githome', path: '/Users/gordon/githome' },
    ]);

    expect(splitPathBreadcrumbs('E:\\githome\\CC-AGENT', true)).toEqual([
      { label: 'E:/', path: 'E:/' },
      { label: 'githome', path: 'E:/githome' },
      { label: 'CC-AGENT', path: 'E:/githome/CC-AGENT' },
    ]);
  });

  it('browses remote host directories, switches hosts, and registers a folder in one click', async () => {
    const listDirsSpy = vi.spyOn(hostsApi, 'listDirs').mockImplementation(async (hid, p) => {
      if (hid === 'hst_win') {
        return {
          hostId: 'hst_win',
          hostName: 'DESKTOP-Q6CO5U9',
          os: 'windows',
          currentPath: p || 'E:/githome',
          parentPath: 'E:/',
          currentRegisteredProjectId: null,
          currentMarkers: [],
          quickRoots: [{ label: '托管根目录', path: 'E:/githome' }],
          entries: [
            {
              name: 'tuilan-demo',
              path: 'E:/githome/tuilan-demo',
              hidden: false,
              alreadyRegistered: false,
              markers: ['Node'],
            },
          ],
        };
      }
      return {
        hostId: 'hst_mac',
        hostName: 'MAC-DEV',
        os: 'darwin',
        currentPath: p || '/Users/gordon/githome',
        parentPath: '/Users/gordon',
        currentRegisteredProjectId: null,
        currentMarkers: [],
        quickRoots: [{ label: '托管根目录', path: '/Users/gordon/githome' }],
        entries: [
          {
            name: 'CC-AGENT',
            path: '/Users/gordon/githome/CC-AGENT',
            hidden: false,
            alreadyRegistered: true,
            projectId: 'prj_mac_cc',
            markers: ['Node', 'Go'],
          },
          {
            name: 'new-lab',
            path: '/Users/gordon/githome/new-lab',
            hidden: false,
            alreadyRegistered: false,
            markers: ['Python'],
          },
        ],
      };
    });

    const createSpy = vi.spyOn(projectsApi, 'create').mockResolvedValue({
      id: 'prj_win_tuilan',
      hostId: 'hst_win',
      name: 'tuilan-demo',
      repoPath: 'E:/githome/tuilan-demo',
      githubRepo: null,
      defaultBranch: 'main',
      safeCommands: [],
      createdAt: '2026-12-18T14:45:00Z',
    });
    const discoverSpy = vi.spyOn(projectsApi, 'discover').mockResolvedValue({
      ok: true,
      syncedHosts: 1,
      totalDiscovered: 5,
      projectsDiscovered: 2,
    });
    const ghSpy = vi.spyOn(githubApi, 'listRepos').mockResolvedValue({ items: [] });

    const onProjectAdded = vi.fn();
    const onClose = vi.fn();
    const onSelectHost = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AddProjectModal
          open
          hosts={[MAC_HOST, WIN_HOST]}
          projects={PROJECTS}
          defaultHostId="hst_mac"
          onClose={onClose}
          onSelectHost={onSelectHost}
          onProjectAdded={onProjectAdded}
        />,
      );
    });

    expect(listDirsSpy).toHaveBeenCalledWith('hst_mac', undefined);
    expect(container.textContent).toContain('CC-AGENT');
    expect(container.textContent).toContain('已添加');
    expect(container.textContent).toContain('new-lab');
    expect(container.textContent).toContain('Python');

    // Switch host to DESKTOP-Q6CO5U9
    const winBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('DESKTOP-Q6CO5U9'),
    );
    expect(winBtn).toBeTruthy();
    await act(async () => {
      winBtn!.click();
    });

    expect(onSelectHost).toHaveBeenCalledWith('hst_win');
    expect(listDirsSpy).toHaveBeenCalledWith('hst_win', undefined);
    expect(container.textContent).toContain('tuilan-demo');

    // Switch to Discover tab and trigger scan
    const discoverTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="tab"]'),
    ).find((b) => b.textContent?.includes('一键扫描发现'));
    await act(async () => {
      discoverTab!.click();
    });
    const scanBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('立即扫描 DESKTOP-Q6CO5U9'),
    );
    await act(async () => {
      scanBtn!.click();
    });
    expect(discoverSpy).toHaveBeenCalledWith('hst_win');

    // Switch to GitHub tab
    const ghTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="tab"]'),
    ).find((b) => b.textContent?.includes('从 GitHub 克隆'));
    await act(async () => {
      ghTab!.click();
    });
    expect(ghSpy).toHaveBeenCalledWith('hst_win');

    // Back to browse tab and one-click add tuilan-demo
    const browseTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="tab"]'),
    ).find((b) => b.textContent?.includes('浏览本机目录'));
    await act(async () => {
      browseTab!.click();
    });
    const pickBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '选为项目',
    );
    expect(pickBtn).toBeTruthy();
    await act(async () => {
      pickBtn!.click();
    });

    expect(createSpy).toHaveBeenCalledWith({
      hostId: 'hst_win',
      name: 'tuilan-demo',
      repoPath: 'E:/githome/tuilan-demo',
    });
    expect(onProjectAdded).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'prj_win_tuilan', hostId: 'hst_win' }),
      { openNewChat: true },
    );
    expect(onClose).toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
  });

  it('shows explicit target host picker, host-tagged project pills, and CLI warning in WorkbenchPage new-chat view', async () => {
    const onSelectHost = vi.fn();
    const onSelectSession = vi.fn();
    const onOpenAddProject = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <WorkbenchPage
          selection={{ kind: 'new', projectId: null }}
          detail={null}
          detailLoading={false}
          hosts={[MAC_HOST, WIN_HOST]}
          projects={PROJECTS}
          tasks={[]}
          externalSessions={[]}
          selectedHostId="hst_mac"
          ws={null}
          theme="light"
          onSelectHost={onSelectHost}
          onSelectSession={onSelectSession}
          onRefreshWorkspace={async () => {}}
          onRefreshDetail={async () => {}}
          onDecideApproval={async () => {}}
          onTakeoverExternal={async () => {}}
          onTaskCreated={() => {}}
          onOpenDiffReview={() => {}}
          onOpenNewTask={() => {}}
          onOpenAddProject={onOpenAddProject}
        />,
      );
    });

    // Shows clear landing host name in hero & summary
    expect(container.textContent).toContain('自由对话 · 落盘至 MAC-DEV');
    expect(container.textContent).toContain('落盘宿主机');
    expect(container.textContent).toContain('落盘：MAC-DEV（自由对话）');

    // Select Antigravity harness via the unified Composer ModelPicker -> shows missing CLI badge on WIN_HOST
    const modelTrigger = container.querySelector<HTMLButtonElement>('.v3-model-picker-trigger');
    expect(modelTrigger).toBeTruthy();
    await act(async () => {
      modelTrigger!.click();
    });
    const agyTab = Array.from(document.querySelectorAll<HTMLButtonElement>('.v3-model-rail-btn')).find(
      (b) => b.textContent?.includes('Antigravity'),
    );
    expect(agyTab).toBeTruthy();
    await act(async () => {
      agyTab!.click();
    });
    const firstAgyModel = document.querySelector<HTMLButtonElement>('.v3-model-list [role="option"]');
    expect(firstAgyModel).toBeTruthy();
    await act(async () => {
      firstAgyModel!.click();
    });
    expect(container.textContent).toContain('未装CLI');
    expect(container.textContent).toContain('落盘：MAC-DEV（自由对话） · ANTIGRAVITY');

    // Click WIN_HOST target pill -> calls onSelectHost('hst_win')
    const winHostPill = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[aria-label="选择会话落盘宿主机"] button'),
    ).find((b) => b.textContent?.includes('DESKTOP-Q6CO5U9'));
    expect(winHostPill).toBeTruthy();
    await act(async () => {
      winHostPill!.click();
    });
    expect(onSelectHost).toHaveBeenCalledWith('hst_win');

    // Click "新建项目" quick pill -> opens AddProjectModal for active host
    const addProjBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '新建项目',
    );
    expect(addProjBtn).toBeTruthy();
    await act(async () => {
      addProjBtn!.click();
    });
    expect(onOpenAddProject).toHaveBeenCalledWith('hst_mac');

    await act(async () => {
      root.unmount();
    });
  });

  it('renders NewTaskModal as a standalone session modal with host pills, CLI guard, and AddProject handoff', async () => {
    vi.spyOn(teamsApi, 'list').mockResolvedValue({ items: [] });
    const createTaskSpy = vi.spyOn(tasksApi, 'create').mockResolvedValue({
      id: 't_new_modal',
      projectId: 'proj_chat_hst_mac',
      hostId: 'hst_mac',
      title: '自由对话',
      description: '测试 Antigravity 落盘到 MAC-DEV',
      status: 'running',
      mode: 'main_dir',
      branchName: null,
      worktreePath: '/Users/gordon/githome',
      baseBranch: 'main',
      harness: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'xhigh',
      permissionLevel: 'auto_in_worktree',
      queueOrder: 0,
      queuedOffline: false,
      source: 'manual',
      prUrl: null,
      prNumber: null,
      originalHarness: null,
      originalModel: null,
      createdAt: '2026-12-18T15:20:00Z',
      updatedAt: '2026-12-18T15:20:00Z',
    });

    const onSelectHost = vi.fn();
    const onOpenAddProject = vi.fn();
    const onTaskCreated = vi.fn();
    const onClose = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <NewTaskModal
          open
          hosts={[MAC_HOST, WIN_HOST]}
          projects={PROJECTS}
          defaultHostId="hst_mac"
          defaultProjectId={null}
          onClose={onClose}
          onSelectHost={onSelectHost}
          onOpenAddProject={onOpenAddProject}
          onTaskCreated={onTaskCreated}
        />,
      );
    });

    expect(container.textContent).toContain('新建会话');
    expect(container.textContent).toContain('落盘宿主机');
    expect(container.textContent).toContain('落盘：MAC-DEV（自由对话）');
    // No inline legacy project-creation inputs mixed inside NewTaskModal
    expect(container.textContent).not.toContain('确认登记仓库');

    // Click "+ 新建项目" inside NewTaskModal -> delegates to standalone AddProjectModal
    const newProjBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('新建项目'),
    );
    expect(newProjBtn).toBeTruthy();
    await act(async () => {
      newProjBtn!.click();
    });
    expect(onOpenAddProject).toHaveBeenCalledWith('hst_mac');

    // Select Antigravity harness & verify WIN_HOST shows missing CLI badge while MAC_HOST submits cleanly
    const agyPill = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Antigravity',
    );
    expect(agyPill).toBeTruthy();
    await act(async () => {
      agyPill!.click();
    });
    expect(container.textContent).toContain('未装CLI');
    expect(container.textContent).toContain('ANTIGRAVITY');

    // Submit form -> creates task explicitly on hst_mac with antigravity
    const form = container.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(createTaskSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        hostId: 'hst_mac',
        chatOnly: true,
        harness: 'antigravity',
      }),
    );
    expect(onTaskCreated).toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
  });

  it('preserves path and project-name drafts across host online/name refreshes and blocks submit while offline or unvalidated', async () => {
    const offlineHost: HostItem = { ...MAC_HOST, name: 'MAC-OFFLINE', online: false };
    const listDirsSpy = vi.spyOn(hostsApi, 'listDirs').mockImplementation(async (hid, p) => ({
      hostId: hid,
      hostName: 'MAC-DEV',
      os: 'darwin',
      currentPath: p || '/Users/gordon/githome',
      parentPath: '/Users/gordon',
      currentRegisteredProjectId: null,
      currentMarkers: [],
      quickRoots: [{ label: '托管根目录', path: '/Users/gordon/githome' }],
      entries: [],
    }));
    const createSpy = vi.spyOn(projectsApi, 'create').mockResolvedValue({
      id: 'prj_draft',
      hostId: 'hst_mac',
      name: '离线草稿项目',
      repoPath: '/Users/gordon/githome/offline-draft',
      githubRepo: null,
      defaultBranch: 'main',
      safeCommands: [],
      createdAt: '2026-12-18T14:45:00Z',
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const renderWith = async (host: HostItem) => {
      await act(async () => {
        root.render(
          <AddProjectModal
            open
            hosts={[host, WIN_HOST]}
            projects={PROJECTS}
            defaultHostId="hst_mac"
            onClose={vi.fn()}
            onProjectAdded={vi.fn()}
          />,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    await renderWith(offlineHost);
    expect(listDirsSpy).not.toHaveBeenCalled();

    const pathInput = container.querySelector<HTMLInputElement>('input[aria-label="宿主机目录路径"]')!;
    const nameInput = container.querySelector<HTMLInputElement>('.cc-ap-name-field input')!;
    const setInput = (el: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    act(() => {
      setInput(pathInput, '/Users/gordon/githome/offline-draft');
      setInput(nameInput, '离线草稿项目');
    });
    const submitBtn = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-ap-confirm-actions button')).find(
        (b) => b.type === 'submit',
      )!;
    expect(submitBtn().disabled).toBe(true);
    expect(container.textContent).toContain('宿主机离线');

    // Host reconnects (online false -> true) and metadata name changes: drafts must stay untouched.
    await renderWith({ ...MAC_HOST, name: 'MAC-DEV' });
    expect(listDirsSpy).toHaveBeenCalledWith('hst_mac', '/Users/gordon/githome/offline-draft');
    expect(pathInput.value).toBe('/Users/gordon/githome/offline-draft');
    expect(nameInput.value).toBe('离线草稿项目');
    expect(submitBtn().disabled).toBe(false);

    // Editing is interrupted by a transient disconnect: drafts still survive and submit locks.
    await renderWith({ ...MAC_HOST, name: 'MAC-DEV', online: false });
    expect(pathInput.value).toBe('/Users/gordon/githome/offline-draft');
    expect(nameInput.value).toBe('离线草稿项目');
    expect(submitBtn().disabled).toBe(true);
    expect(container.querySelector('.cc-ap-pinned-footer')?.textContent).toContain('宿主机离线');
    expect(createSpy).not.toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
  });

  it('focuses and highlights the failing field on 400/409 and keeps the error banner inside the sticky footer on 5xx', async () => {
    vi.spyOn(hostsApi, 'listDirs').mockResolvedValue({
      hostId: 'hst_mac',
      hostName: 'MAC-DEV',
      os: 'darwin',
      currentPath: '/Users/gordon/githome',
      parentPath: '/Users/gordon',
      currentRegisteredProjectId: null,
      currentMarkers: [],
      quickRoots: [{ label: '托管根目录', path: '/Users/gordon/githome' }],
      entries: [],
    });
    const createSpy = vi
      .spyOn(projectsApi, 'create')
      .mockRejectedValueOnce(
        new ApiError(409, '该目录已在当前宿主机登记为项目，请更换路径或直接选择已有项目。'),
      )
      .mockRejectedValueOnce(new ApiError(400, '项目名称无效：名称包含非法字符'))
      .mockRejectedValueOnce(new ApiError(500, 'HTTP 500'));

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <AddProjectModal
          open
          hosts={[MAC_HOST, WIN_HOST]}
          projects={PROJECTS}
          defaultHostId="hst_mac"
          onClose={vi.fn()}
          onProjectAdded={vi.fn()}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const pathInput = container.querySelector<HTMLInputElement>('input[aria-label="宿主机目录路径"]')!;
    const nameInput = container.querySelector<HTMLInputElement>('.cc-ap-name-field input')!;
    const form = container.querySelector<HTMLFormElement>('.cc-ap-confirm-bar')!;
    const submitBtn = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-ap-confirm-actions button')).find(
        (b) => b.type === 'submit',
      )!;
    const setInput = (el: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    act(() => setInput(nameInput, '保留表单名称'));
    expect(submitBtn().disabled).toBe(false);

    // 409 duplicate path: form preserved, footer banner mounted, path highlighted + focused.
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(createSpy).toHaveBeenNthCalledWith(1, {
      hostId: 'hst_mac',
      name: '保留表单名称',
      repoPath: '/Users/gordon/githome',
    });
    expect(pathInput.value).toBe('/Users/gordon/githome');
    expect(nameInput.value).toBe('保留表单名称');
    expect(pathInput.getAttribute('aria-invalid')).toBe('true');
    expect(pathInput.className).toContain('is-invalid');
    expect(document.activeElement).toBe(pathInput);
    const footerBanner = container.querySelector('.cc-ap-pinned-footer .cc-ap-footer-error');
    expect(footerBanner).not.toBeNull();
    expect(footerBanner?.textContent).toContain('已');
    expect(container.querySelectorAll('.cc-ap-footer-error')).toHaveLength(1);

    // 400 name validation: name field highlighted + focused instead.
    act(() => setInput(nameInput, '另一名称'));
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(nameInput.getAttribute('aria-invalid')).toBe('true');
    expect(nameInput.className).toContain('is-invalid');
    expect(pathInput.getAttribute('aria-invalid')).toBeNull();
    expect(document.activeElement).toBe(nameInput);
    expect(container.querySelector('.cc-ap-footer-error')?.textContent).toContain('项目名称无效');

    // 5xx: keep form, show footer banner and move focus to the alert container.
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(pathInput.getAttribute('aria-invalid')).toBeNull();
    expect(nameInput.getAttribute('aria-invalid')).toBeNull();
    expect(pathInput.value).toBe('/Users/gordon/githome');
    expect(nameInput.value).toBe('另一名称');
    const alertWrap = container.querySelector<HTMLElement>('.cc-ap-footer-error');
    expect(alertWrap?.textContent).toContain('服务端暂时不可用');
    expect(document.activeElement).toBe(alertWrap);

    await act(async () => {
      root.unmount();
    });
  });

  it('blocks submitting a manually edited path that failed remote validation', async () => {
    const listDirsSpy = vi.spyOn(hostsApi, 'listDirs').mockImplementation(async (hid, p) => {
      if (p === '/Users/gordon/githome/bad-dir') {
        throw new ApiError(400, '目录不存在');
      }
      return {
        hostId: hid,
        hostName: 'MAC-DEV',
        os: 'darwin',
        currentPath: p || '/Users/gordon/githome',
        parentPath: '/Users/gordon',
        currentRegisteredProjectId: null,
        currentMarkers: [],
        quickRoots: [{ label: '托管根目录', path: '/Users/gordon/githome' }],
        entries: [],
      };
    });
    const createSpy = vi.spyOn(projectsApi, 'create').mockResolvedValue({
      id: 'prj_unused',
      hostId: 'hst_mac',
      name: 'bad-dir',
      repoPath: '/Users/gordon/githome/bad-dir',
      githubRepo: null,
      defaultBranch: 'main',
      safeCommands: [],
      createdAt: '2026-12-18T14:45:00Z',
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <AddProjectModal
          open
          hosts={[MAC_HOST, WIN_HOST]}
          projects={PROJECTS}
          defaultHostId="hst_mac"
          onClose={vi.fn()}
          onProjectAdded={vi.fn()}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const pathInput = container.querySelector<HTMLInputElement>('input[aria-label="宿主机目录路径"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        pathInput,
        '/Users/gordon/githome/bad-dir',
      );
      pathInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const goBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '前往',
    )!;
    await act(async () => {
      goBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listDirsSpy).toHaveBeenCalledWith('hst_mac', '/Users/gordon/githome/bad-dir');
    expect(pathInput.value).toBe('/Users/gordon/githome/bad-dir');
    const submitBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.cc-ap-confirm-actions button'),
    ).find((b) => b.type === 'submit')!;
    expect(submitBtn.disabled).toBe(true);
    expect(container.querySelector('.cc-ap-pinned-footer')?.textContent).toContain('未通过远程校验');

    const form = container.querySelector<HTMLFormElement>('.cc-ap-confirm-bar')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(createSpy).not.toHaveBeenCalled();
    expect(pathInput.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(pathInput);

    await act(async () => {
      root.unmount();
    });
  });
});
