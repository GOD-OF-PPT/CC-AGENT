// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveInheritedNewThreadProjectId } from '../../App';
import { SCRATCH_CHAT_PROJECT_PREFIX, type ExternalSessionItem, type ProjectItem, type TaskItem } from '../../lib/api';
import { parsePaletteQueryMode } from '../modals/JumpPaletteModal';
import { ShortcutsHelpModal } from '../modals/ShortcutsHelpModal';
import { shouldBackgroundLaunchNewThread } from './Composer';
import { parseLeadingShellCommand } from './composer/composerTriggers';

const PROJECTS: ProjectItem[] = [
  {
    id: `${SCRATCH_CHAT_PROJECT_PREFIX}h1`,
    hostId: 'h1',
    name: '自由对话',
    repoPath: '/tmp/scratch',
    defaultBranch: 'main',
    safeCommands: [],
    createdAt: '2026-12-18T00:00:00Z',
  },
  {
    id: 'prj_demo',
    hostId: 'h1',
    name: 'cc-agent',
    repoPath: '/Users/dev/cc-agent',
    defaultBranch: 'main',
    safeCommands: [],
    createdAt: '2026-12-18T00:00:00Z',
  },
];

const BASE_TASK: TaskItem = {
  id: 'tsk_1',
  projectId: 'prj_demo',
  hostId: 'h1',
  title: 'Demo task',
  description: '',
  status: 'review',
  mode: 'worktree',
  branchName: 'feat/ux',
  worktreePath: '/Users/dev/cc-agent/.worktrees/ux',
  baseBranch: 'main',
  harness: 'codex',
  model: 'gpt-5',
  effort: 'high',
  permissionLevel: 'auto_in_worktree',
  queueOrder: 0,
  queuedOffline: false,
  lifecycleState: 'active',
  createdAt: '2026-12-18T00:00:00Z',
  updatedAt: '2026-12-18T01:00:00Z',
};

const BASE_EXT: ExternalSessionItem = {
  id: 'ext_1',
  hostId: 'h1',
  harness: 'claude',
  externalId: 'claude-1',
  title: 'Local CLI session',
  cwd: '/Users/dev/cc-agent',
  updatedAt: '2026-12-18T01:00:00Z',
  activeWriting: false,
  syncedAt: '2026-12-18T01:00:00Z',
};

describe('T3 Code × Codex Desktop interaction helpers & ShortcutsHelpModal', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    document.body.innerHTML = '';
  });

  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('parseLeadingShellCommand detects single-line ! commands and excludes Markdown images & multiline text', () => {
    expect(parseLeadingShellCommand('!git status')).toEqual({
      isShellMode: true,
      command: 'git status',
    });
    expect(parseLeadingShellCommand('!   pnpm test  ')).toEqual({
      isShellMode: true,
      command: 'pnpm test',
    });
    expect(parseLeadingShellCommand('!')).toEqual({
      isShellMode: true,
      command: '',
    });
    expect(parseLeadingShellCommand('![alt](https://example.com/a.png)')).toEqual({
      isShellMode: false,
      command: '',
    });
    expect(parseLeadingShellCommand('!line 1\nline 2')).toEqual({
      isShellMode: false,
      command: '',
    });
    expect(parseLeadingShellCommand('normal prompt!')).toEqual({
      isShellMode: false,
      command: '',
    });
  });

  it('shouldBackgroundLaunchNewThread activates only on Mod+Enter in new-session mode', () => {
    expect(shouldBackgroundLaunchNewThread({ composerMode: 'new', isModEnter: true })).toBe(true);
    expect(shouldBackgroundLaunchNewThread({ composerMode: 'new', isModEnter: false })).toBe(false);
    expect(shouldBackgroundLaunchNewThread({ composerMode: 'task', isModEnter: true })).toBe(false);
    expect(shouldBackgroundLaunchNewThread({ composerMode: 'external', isModEnter: true })).toBe(false);
  });

  it('parsePaletteQueryMode switches to commands on > prefix and files on @ prefix', () => {
    expect(parsePaletteQueryMode('> zen', 'all')).toEqual({
      effectiveMode: 'commands',
      cleanQuery: 'zen',
    });
    expect(parsePaletteQueryMode('  >theme', 'files')).toEqual({
      effectiveMode: 'commands',
      cleanQuery: 'theme',
    });
    expect(parsePaletteQueryMode('@App.tsx:42', 'all')).toEqual({
      effectiveMode: 'files',
      cleanQuery: 'App.tsx:42',
    });
    expect(parsePaletteQueryMode('plain search', 'all')).toEqual({
      effectiveMode: 'all',
      cleanQuery: 'plain search',
    });
  });

  it('resolveInheritedNewThreadProjectId inherits real repo projects and skips scratch chat projects', () => {
    expect(
      resolveInheritedNewThreadProjectId({
        selection: { kind: 'task', id: 'tsk_1' },
        tasks: [BASE_TASK],
        externalSessions: [BASE_EXT],
        projects: PROJECTS,
      }),
    ).toBe('prj_demo');

    expect(
      resolveInheritedNewThreadProjectId({
        selection: { kind: 'task', id: 'tsk_scratch' },
        tasks: [{ ...BASE_TASK, id: 'tsk_scratch', projectId: `${SCRATCH_CHAT_PROJECT_PREFIX}h1` }],
        externalSessions: [],
        projects: PROJECTS,
      }),
    ).toBeNull();

    expect(
      resolveInheritedNewThreadProjectId({
        selection: { kind: 'external', id: 'ext_1' },
        tasks: [],
        externalSessions: [BASE_EXT],
        projects: PROJECTS,
      }),
    ).toBe('prj_demo');

    expect(
      resolveInheritedNewThreadProjectId({
        selection: { kind: 'new', projectId: 'prj_demo' },
        tasks: [],
        externalSessions: [],
        projects: PROJECTS,
      }),
    ).toBe('prj_demo');
  });

  it('ShortcutsHelpModal renders sections, filters items live, and closes on Escape', () => {
    const onClose = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(<ShortcutsHelpModal open={true} onClose={onClose} />);
    });

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).toBeTruthy();
    expect(dialog?.textContent).toContain('快捷键与交互速查表');
    expect(dialog?.textContent).toContain('终端命令模式');

    const input = container.querySelector('input[aria-label="筛选快捷键"]') as HTMLInputElement;
    expect(input).toBeTruthy();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, '后台并发');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.querySelectorAll('.v3-shortcut-row').length).toBe(1);
    expect(dialog?.textContent).toContain('内联新建态后台并发启动');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });
});
