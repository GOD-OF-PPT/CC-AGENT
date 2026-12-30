// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act, useRef, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  tasksApi,
  teamsApi,
  workflowsApi,
  type HostItem,
  type ModelChannelItem,
  type PlanStepItem,
  type ProjectItem,
  type StoredHarnessCatalogItem,
  type SwitchPreflightResponse,
  type TaskItem,
  type TeamTemplateItem,
  type WorkflowItem,
} from '../../lib/api';
import { useModalFocus } from '../../lib/useModalFocus';
import { PlanApprovalPage } from '../plans/PlanApprovalPage';
import type { UnifiedSessionItem } from '../workbench/sessionGrouping';
import { StagedSwitchBanner, SwitchPreflightModal } from '../workbench/SwitchPreflightUI';
import { WorkflowPage } from '../workflows/WorkflowPage';
import { KanbanBoardPage } from './KanbanBoardPage';

const NOW_ISO = '2026-12-28T10:30:00.000Z';

function mockViewport(width: number, pointer: 'fine' | 'coarse', height = 844): () => void {
  const origWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
  const origHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
  const origMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia');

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
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      };
    },
  });

  return () => {
    if (origWidth) Object.defineProperty(window, 'innerWidth', origWidth);
    if (origHeight) Object.defineProperty(window, 'innerHeight', origHeight);
    if (origMatchMedia) Object.defineProperty(window, 'matchMedia', origMatchMedia);
  };
}

function setInputValue(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function dispatchKeyDown(
  target: EventTarget,
  key: string,
  opts: {
    isComposing?: boolean;
    keyCode?: number;
    metaKey?: boolean;
    ctrlKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
  } = {},
): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', {
    key,
    metaKey: opts.metaKey ?? false,
    ctrlKey: opts.ctrlKey ?? false,
    altKey: opts.altKey ?? false,
    shiftKey: opts.shiftKey ?? false,
    bubbles: true,
    cancelable: true,
  });
  if (opts.isComposing !== undefined) {
    Object.defineProperty(ev, 'isComposing', { value: opts.isComposing });
  }
  if (opts.keyCode !== undefined) {
    Object.defineProperty(ev, 'keyCode', { value: opts.keyCode });
  }
  target.dispatchEvent(ev);
  return ev;
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function ModalShell({
  onClose,
  zIndex = 100,
  children,
}: {
  onClose: () => void;
  zIndex?: number;
  children: ReactNode;
}) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  useModalFocus({ open: true, containerRef: cardRef, onClose });
  return (
    <div
      className="v3-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="测试弹窗外壳"
      style={{ zIndex }}
    >
      <div ref={cardRef} className="v3-modal-card" tabIndex={-1}>
        {children}
      </div>
    </div>
  );
}

function makeHost(overrides: Partial<HostItem> = {}): HostItem {
  return {
    id: 'hst_mac',
    name: 'MAC-DEV',
    os: 'darwin',
    arch: 'arm64',
    version: '0.4.25',
    capabilities: ['channels.custom', 'channels.bridge', 'channels.probe', 'mcp.inject'],
    online: true,
    lastSeenAt: NOW_ISO,
    lastAckSeq: 10,
    metrics: {},
    clis: [
      { kind: 'claude', installed: true, version: '2.1.0' },
      { kind: 'codex', installed: true, version: '1.2.0' },
      { kind: 'droid', installed: false, version: '' },
      { kind: 'antigravity', installed: true, version: '2.0.0' },
      { kind: 'dsh', installed: false, version: '' },
    ],
    cloneRoot: '~/githome',
    revokedAt: null,
    createdAt: NOW_ISO,
    ...overrides,
  };
}

function makeProject(overrides: Partial<ProjectItem> = {}): ProjectItem {
  return {
    id: 'prj_alpha',
    hostId: 'hst_mac',
    name: 'alpha-repo',
    repoPath: '~/githome/alpha-repo',
    defaultBranch: 'main',
    safeCommands: [],
    maxConcurrentTasks: null,
    createdAt: NOW_ISO,
    ...overrides,
  };
}

function makeTask(overrides: Partial<TaskItem> = {}): TaskItem {
  return {
    id: 'tsk_1',
    hostId: 'hst_mac',
    projectId: 'prj_alpha',
    parentTaskId: null,
    role: 'implementer',
    title: '实现登录鉴权刷新',
    description: 'auth refresh',
    harness: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    mode: 'worktree',
    worktreePath: '/tmp/wt-1',
    branchName: 'feat/auth-refresh',
    baseBranch: 'main',
    permissionLevel: 'auto_in_worktree',
    status: 'queued',
    queueOrder: 0,
    queuedOffline: false,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makeExternal(overrides: Partial<UnifiedSessionItem> = {}): UnifiedSessionItem {
  return {
    key: 'ext:e1',
    kind: 'external',
    id: 'e1',
    hostId: 'hst_mac',
    harness: 'claude',
    title: '本地支付回调排查',
    subtitle: 'feat/pay-hook',
    projectId: 'prj_alpha',
    projectLabel: 'alpha-repo',
    status: 'running',
    activeWriting: true,
    pinned: false,
    pinOrder: 0,
    unread: false,
    lifecycleState: 'active',
    snoozedUntil: null,
    updatedAt: NOW_ISO,
    originKind: 'external_local',
    ...overrides,
  };
}

function makePreflight(overrides: Partial<SwitchPreflightResponse> = {}): SwitchPreflightResponse {
  return {
    status: 'needs_confirmation',
    sourceHarness: 'codex',
    targetHarness: 'antigravity',
    hostSupportsBridge: true,
    detectedDependencies: { usedMcpServers: ['db_mcp'], usedSkills: ['audit'] },
    autoBridgeMcps: ['db_mcp'],
    autoBridgeSkills: ['audit'],
    ruleFilesToAnchor: ['AGENTS.md'],
    warnings: [
      {
        kind: 'directory_occupied',
        name: 'tsk_busy',
        message: '工作目录正被其他运行中会话占用',
      },
    ],
    recommendedAlternatives: [
      {
        harness: 'claude',
        model: 'opus',
        effort: 'high',
        remainingPercent: 90,
        warningCount: 0,
        autoBridgeCount: 1,
        compatible: true,
      },
    ],
    ...overrides,
  };
}

function makeTaskPlanResponse(taskId: string) {
  return {
    plan: {
      id: `plan_${taskId}`,
      taskId,
      status: 'pending_review' as const,
      feedbackNote: null,
      steps: makePlanSteps(),
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    },
    subtasks: [],
  };
}

function makePlanSteps(): PlanStepItem[] {
  return [
    {
      stepNo: 1,
      title: '设计鉴权接口',
      role: 'designer',
      harness: 'claude',
      model: 'opus',
      goal: '输出 token 刷新状态机与契约文档',
      dependsOn: [],
      status: 'pending',
    },
    {
      stepNo: 2,
      title: '实现后端与测试',
      role: 'implementer',
      harness: 'codex',
      model: 'gpt-5.4',
      goal: '完成路由改动与回归测试',
      dependsOn: [1],
      status: 'pending',
    },
  ];
}

function makeCatalogs(hostId = 'hst_mac'): StoredHarnessCatalogItem[] {
  return [
    {
      hostId,
      harness: 'claude',
      installed: true,
      authenticated: true,
      source: 'live',
      models: [
        { id: 'opus', displayName: 'Claude Opus', efforts: ['medium', 'high'], defaultEffort: 'high', isDefault: true },
        { id: 'sonnet', displayName: 'Claude Sonnet', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      ],
      defaultModel: 'opus',
      defaultEffort: 'high',
      probedAt: NOW_ISO,
      updatedAt: NOW_ISO,
    },
    {
      hostId,
      harness: 'codex',
      installed: true,
      authenticated: true,
      source: 'live',
      models: [
        { id: 'gpt-5.4', displayName: 'GPT-5.4', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', isDefault: true },
      ],
      defaultModel: 'gpt-5.4',
      defaultEffort: 'high',
      probedAt: NOW_ISO,
      updatedAt: NOW_ISO,
    },
  ];
}

function makeChannel(): ModelChannelItem {
  return {
    id: 'ch_relay',
    slug: 'relay',
    name: '高速中转',
    enabled: true,
    wireProtocol: 'openai_chat_completions',
    carrierHarness: 'claude',
    authMode: 'bearer',
    baseUrl: 'https://relay.example.com/v1',
    hasApiKey: true,
    apiKeyMasked: 'sk-•••123',
    customHeaderKeys: [],
    models: [{ id: 'relay-r1', displayName: 'Relay R1', isDefault: true }],
    slotMapping: {},
    budget: { period: 'monthly', maxTokens: null, maxCostUsd: null, warnAtPercent: 80, autoSwitchOnExceed: true },
    maxOutputTokens: null,
    sortOrder: 0,
    lastProbedAt: NOW_ISO,
    lastProbeOk: true,
    lastProbeError: null,
    usageSummary: {
      period: 'monthly',
      sessions: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      budgetUsedPercent: null,
      status: 'normal',
    },
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  };
}

function makeWorkflowItems(): WorkflowItem[] {
  return [
    {
      id: 'wf_builtin',
      slug: 'builtin-pirf',
      name: '规划 → 实现 → 审查',
      description: '标准内置工作流',
      isBuiltin: true,
      updatedAt: NOW_ISO,
      steps: [
        {
          name: '规划',
          role: 'orchestrator',
          harness: 'claude',
          model: 'opus',
          effort: 'high',
          permissionLevel: 'read_only',
          promptTemplate: '{{task_goal}}',
          outputArtifact: 'plan.md',
        },
        {
          name: '实现',
          role: 'implementer',
          harness: 'codex',
          model: 'gpt-5.4',
          effort: 'high',
          permissionLevel: 'auto_in_worktree',
          promptTemplate: '{{plan}}',
        },
        {
          name: '审查',
          role: 'reviewer',
          harness: 'droid',
          model: 'claude-opus-5-5',
          effort: 'high',
          permissionLevel: 'read_only',
          promptTemplate: '{{diff_summary}}',
          reviewGate: true,
        },
      ],
    },
    {
      id: 'wf_custom_del',
      slug: 'custom-audit',
      name: '自定义巡检流',
      description: '可删除自定义流',
      isBuiltin: false,
      updatedAt: NOW_ISO,
      steps: [
        {
          name: '巡检',
          role: 'reviewer',
          harness: 'claude',
          model: 'opus',
          effort: 'high',
          permissionLevel: 'read_only',
          promptTemplate: '{{task_goal}}',
        },
      ],
    },
  ];
}

function makeTeamItems(): TeamTemplateItem[] {
  return [
    {
      id: 'tpl_default',
      slug: 'default-team',
      name: '默认编码团队',
      description: '默认模板',
      isDefault: true,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
      roles: [
        {
          role: 'orchestrator',
          label: '编排者',
          harness: 'claude',
          channelId: null,
          model: 'opus',
          effort: 'high',
          permissionLevel: 'auto_in_worktree',
          fallbacks: [],
        },
        {
          role: 'implementer',
          label: '实施者',
          harness: 'codex',
          channelId: null,
          model: 'gpt-5.4',
          effort: 'high',
          permissionLevel: 'auto_in_worktree',
          fallbacks: [],
        },
        {
          role: 'reviewer',
          label: '审查者',
          harness: 'droid',
          channelId: null,
          model: 'claude-opus-5-5',
          effort: 'high',
          permissionLevel: 'read_only',
          fallbacks: [],
        },
      ],
    },
    {
      id: 'tpl_custom',
      slug: 'custom-night-team',
      name: '夜间轻量团队',
      description: '可删除自定义团队',
      isDefault: false,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
      roles: [
        {
          role: 'orchestrator',
          label: '编排者',
          harness: 'codex',
          channelId: null,
          model: 'gpt-5.4',
          effort: 'medium',
          permissionLevel: 'auto_in_worktree',
          fallbacks: [],
        },
        {
          role: 'implementer',
          label: '实施者',
          harness: 'claude',
          channelId: null,
          model: 'sonnet',
          effort: 'medium',
          permissionLevel: 'auto_in_worktree',
          fallbacks: [],
        },
        {
          role: 'reviewer',
          label: '审查者',
          harness: 'claude',
          channelId: null,
          model: 'opus',
          effort: 'high',
          permissionLevel: 'read_only',
          fallbacks: [],
        },
      ],
    },
  ];
}

describe('Round 8 Orchestration Views Boundaries', () => {
  let restoreViewport: (() => void) | null = null;
  const activeRoots: Array<{ unmount: () => void }> = [];

  function mountRoot(container?: HTMLDivElement) {
    const el = container ?? document.createElement('div');
    if (!el.isConnected) document.body.appendChild(el);
    const root = createRoot(el);
    activeRoots.push(root);
    return { container: el, root };
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    while (activeRoots.length > 0) {
      const r = activeRoots.pop()!;
      try {
        act(() => r.unmount());
      } catch {
        // already unmounted
      }
    }
    restoreViewport?.();
    restoreViewport = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    document.body.className = '';
  });

  /* ============================================================================
   * 1. KanbanBoardPage
   * ============================================================================ */
  describe('KanbanBoardPage: Search, Mobile Escape, Arrow Navigation & Jump Highlight', () => {
    it('filters tasks and external sessions by keyword, tracks activeFilterCount, guards IME Enter, and restores focus on Clear', () => {
      restoreViewport = mockViewport(375, 'coarse');
      const { container, root } = mountRoot();

      const tasks = [
        makeTask({ id: 't_auth', title: '修复 OAuth 登录', branchName: 'feat/oauth', status: 'queued' }),
        makeTask({ id: 't_bill', title: '账单导出优化', branchName: 'feat/billing', status: 'running' }),
      ];
      const externals = [
        makeExternal({ key: 'ext:e_auth', id: 'e_auth', title: 'OAuth 本地调试', activeWriting: true }),
        makeExternal({ key: 'ext:e_other', id: 'e_other', title: '缓存预热脚本', activeWriting: true }),
      ];

      act(() => {
        root.render(
          <KanbanBoardPage
            hosts={[makeHost()]}
            projects={[makeProject()]}
            tasks={tasks}
            unifiedSessions={externals}
            onOpenTask={vi.fn()}
            onOpenExternal={vi.fn()}
            onOpenNewTask={vi.fn()}
          />,
        );
      });

      const filterToggle = container.querySelector<HTMLButtonElement>('button[aria-label="筛选看板任务"]')!;
      expect(filterToggle).toBeTruthy();
      expect(filterToggle.querySelector('.cc-icon-badge-dot')).toBeNull();

      act(() => {
        filterToggle.click();
      });

      // Enable local external sessions so external items are also filtered in columns
      const includeExtBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('含本地会话'),
      ) as HTMLButtonElement;
      expect(includeExtBtn).toBeTruthy();
      act(() => {
        includeExtBtn.click();
      });
      expect(filterToggle.querySelector('.cc-icon-badge-dot')?.textContent).toBe('1');

      // Enter keyword matching both task & external item
      const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="按关键字搜索看板任务"]')!;
      expect(searchInput).toBeTruthy();
      act(() => {
        searchInput.focus();
        setInputValue(searchInput, 'oauth');
      });

      expect(filterToggle.querySelector('.cc-icon-badge-dot')?.textContent).toBe('2');
      expect(container.textContent).toContain('修复 OAuth 登录');
      expect(container.textContent).toContain('OAuth 本地调试');
      expect(container.textContent).not.toContain('账单导出优化');
      expect(container.textContent).not.toContain('缓存预热脚本');

      // IME 229 Enter is ignored; non-IME Enter calls preventDefault
      let imeEnter!: KeyboardEvent;
      let plainEnter!: KeyboardEvent;
      act(() => {
        imeEnter = dispatchKeyDown(searchInput, 'Enter', { keyCode: 229 });
        plainEnter = dispatchKeyDown(searchInput, 'Enter');
      });
      expect(imeEnter.defaultPrevented).toBe(false);
      expect(plainEnter.defaultPrevented).toBe(true);

      // Clear button clears query, restores input focus, decrements activeFilterCount
      const clearBtn = container.querySelector<HTMLButtonElement>('button[aria-label="清空看板搜索"]')!;
      expect(clearBtn).toBeTruthy();
      act(() => {
        clearBtn.focus();
        clearBtn.click();
      });
      expect(searchInput.value).toBe('');
      expect(document.activeElement).toBe(searchInput);
      expect(filterToggle.querySelector('.cc-icon-badge-dot')?.textContent).toBe('1');
      expect(container.textContent).toContain('账单导出优化');
      expect(container.textContent).toContain('缓存预热脚本');

      act(() => root.unmount());
    });

    it('handles 2-stage mobile Escape (clear query -> close filters & restore focus), ignores IME 229, and yields to higher stacked modals', () => {
      restoreViewport = mockViewport(375, 'coarse');
      const { container, root } = mountRoot();
      const onCloseOuterModal = vi.fn();

      const renderScene = (higherOverlay: 'none' | 'feedback' | 'confirm') => {
        act(() => {
          root.render(
            <>
              <ModalShell onClose={onCloseOuterModal} zIndex={100}>
                <KanbanBoardPage
                  hosts={[makeHost()]}
                  projects={[makeProject()]}
                  tasks={[makeTask({ id: 't1', title: '支付模块重构', status: 'running' })]}
                  onOpenTask={vi.fn()}
                  onOpenNewTask={vi.fn()}
                />
              </ModalShell>
              {higherOverlay === 'feedback' && (
                <div
                  role="dialog"
                  aria-modal="true"
                  aria-label="问题反馈"
                  className="v3-modal-backdrop cc-feedback-backdrop"
                  style={{ zIndex: 130 }}
                >
                  <div className="v3-modal-card">FeedbackModal</div>
                </div>
              )}
              {higherOverlay === 'confirm' && (
                <div
                  role="dialog"
                  aria-modal="true"
                  aria-label="确认操作"
                  className="v3-modal-backdrop v3-confirm-modal-backdrop"
                  style={{ zIndex: 150 }}
                >
                  <div className="v3-confirm-modal-card">ConfirmModal</div>
                </div>
              )}
            </>,
          );
        });
      };

      renderScene('none');
      const filterToggle = container.querySelector<HTMLButtonElement>('button[aria-label="筛选看板任务"]')!;
      act(() => {
        filterToggle.click();
      });

      const filtersEl = container.querySelector<HTMLElement>('.v4-kanban-filters')!;
      expect(filtersEl.getAttribute('data-escape-trap')).toBe('true');

      const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="按关键字搜索看板任务"]')!;
      act(() => {
        searchInput.focus();
        setInputValue(searchInput, '支付');
      });
      expect(searchInput.getAttribute('data-escape-trap')).toBe('true');

      // Yield to higher stacked modals (.cc-feedback-backdrop & ConfirmModal)
      for (const overlay of ['feedback', 'confirm'] as const) {
        renderScene(overlay);
        let ev!: KeyboardEvent;
        act(() => {
          ev = dispatchKeyDown(window, 'Escape');
        });
        expect(ev.defaultPrevented).toBe(false);
        expect(searchInput.value).toBe('支付');
        expect(container.querySelector('.v4-kanban-filters')).toBeTruthy();
        expect(onCloseOuterModal).not.toHaveBeenCalled();
      }

      // Back to topmost: IME 229 & isComposing Escape must be ignored
      renderScene('none');
      act(() => {
        dispatchKeyDown(window, 'Escape', { keyCode: 229 });
        dispatchKeyDown(window, 'Escape', { isComposing: true });
      });
      expect(searchInput.value).toBe('支付');
      expect(container.querySelector('.v4-kanban-filters')).toBeTruthy();

      // 1st Escape: clears non-empty focused query, keeps mobileFiltersOpen & outer modal intact
      act(() => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(searchInput.value).toBe('');
      expect(container.querySelector('.v4-kanban-filters')).toBeTruthy();
      expect(onCloseOuterModal).not.toHaveBeenCalled();

      // 2nd Escape: closes mobileFiltersOpen, restores focus to filter toggle button, outer modal stays open
      act(() => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(container.querySelector('.v4-kanban-filters')).toBeNull();
      expect(document.activeElement).toBe(filterToggle);
      expect(onCloseOuterModal).not.toHaveBeenCalled();

      act(() => root.unmount());

      // Standalone (non-modal) KanbanBoardPage also yields Escape to .cc-feedback-backdrop & ConfirmModal
      const { container: standaloneEl, root: standaloneRoot } = mountRoot();
      const renderStandalone = (overlay: 'none' | 'feedback' | 'confirm') => {
        act(() => {
          standaloneRoot.render(
            <>
              <KanbanBoardPage
                hosts={[makeHost()]}
                projects={[makeProject()]}
                tasks={[makeTask({ id: 't_s', title: '独立看板任务', status: 'running' })]}
                onOpenTask={vi.fn()}
                onOpenNewTask={vi.fn()}
              />
              {overlay === 'feedback' && (
                <div className="v3-modal-backdrop cc-feedback-backdrop" role="dialog" aria-modal="true">
                  Feedback
                </div>
              )}
              {overlay === 'confirm' && (
                <div className="v3-modal-backdrop v3-confirm-modal-backdrop" role="dialog" aria-modal="true">
                  Confirm
                </div>
              )}
            </>,
          );
        });
      };
      renderStandalone('none');
      const standaloneToggle = standaloneEl.querySelector<HTMLButtonElement>('button[aria-label="筛选看板任务"]')!;
      act(() => {
        standaloneToggle.click();
      });
      for (const overlay of ['feedback', 'confirm'] as const) {
        renderStandalone(overlay);
        let ev!: KeyboardEvent;
        act(() => {
          ev = dispatchKeyDown(window, 'Escape');
        });
        expect(ev.defaultPrevented).toBe(false);
        expect(standaloneEl.querySelector('.v4-kanban-filters')).toBeTruthy();
      }
      renderStandalone('none');
      act(() => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(standaloneEl.querySelector('.v4-kanban-filters')).toBeNull();
      expect(document.activeElement).toBe(standaloneToggle);
    });

    it('supports ArrowDown/ArrowUp/Home/End/ArrowLeft/ArrowRight grid navigation, skips empty lanes, ignores IME 229 & modified combos, and highlights jumped mobile lane', () => {
      restoreViewport = mockViewport(1280, 'fine');
      const { container, root } = mountRoot();

      const tasks = [
        makeTask({ id: 'q1', title: '待办 1', status: 'queued' }),
        makeTask({ id: 'q2', title: '待办 2', status: 'queued' }),
        makeTask({ id: 'q3', title: '待办 3', status: 'queued' }),
        makeTask({ id: 'r1', title: '进行中 1', status: 'running' }),
        makeTask({ id: 'c1', title: '完成 1', status: 'completed' }),
        makeTask({ id: 'c2', title: '完成 2', status: 'completed' }),
      ];

      act(() => {
        root.render(
          <KanbanBoardPage
            hosts={[makeHost()]}
            projects={[makeProject()]}
            tasks={tasks}
            onOpenTask={vi.fn()}
            onOpenNewTask={vi.fn()}
          />,
        );
      });

      // Show all 7 columns so empty columns sit between queued -> running -> completed
      const hideEmptyBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('隐藏空列'),
      ) as HTMLButtonElement;
      act(() => {
        hideEmptyBtn.click();
      });

      const qCards = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[data-testid="kanban-col-queued"] .cc-kanban-card'),
      );
      const rCards = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[data-testid="kanban-col-running"] .cc-kanban-card'),
      );
      const cCards = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[data-testid="kanban-col-completed"] .cc-kanban-card'),
      );
      expect(qCards).toHaveLength(3);
      expect(rCards).toHaveLength(1);
      expect(cCards).toHaveLength(2);

      act(() => {
        qCards[0]!.focus();
      });

      // Intra-column ArrowDown / End / ArrowUp / Home
      act(() => {
        dispatchKeyDown(qCards[0]!, 'ArrowDown');
      });
      expect(document.activeElement).toBe(qCards[1]);

      act(() => {
        dispatchKeyDown(qCards[1]!, 'End');
      });
      expect(document.activeElement).toBe(qCards[2]);

      act(() => {
        dispatchKeyDown(qCards[2]!, 'ArrowUp');
      });
      expect(document.activeElement).toBe(qCards[1]);

      act(() => {
        dispatchKeyDown(qCards[1]!, 'Home');
      });
      expect(document.activeElement).toBe(qCards[0]);

      // Cross-column ArrowRight skips empty plan_review and clamps card index
      act(() => {
        qCards[2]!.focus();
        dispatchKeyDown(qCards[2]!, 'ArrowRight');
      });
      expect(document.activeElement).toBe(rCards[0]);

      act(() => {
        dispatchKeyDown(rCards[0]!, 'ArrowRight');
      });
      expect(document.activeElement).toBe(cCards[0]);

      act(() => {
        dispatchKeyDown(cCards[0]!, 'ArrowLeft');
      });
      expect(document.activeElement).toBe(rCards[0]);

      act(() => {
        dispatchKeyDown(rCards[0]!, 'ArrowLeft');
      });
      expect(document.activeElement).toBe(qCards[0]);

      // IME 229 & modified arrow combos (metaKey / altKey / ctrlKey) are ignored
      for (const opts of [
        { keyCode: 229 },
        { isComposing: true },
        { metaKey: true },
        { altKey: true },
        { ctrlKey: true },
      ]) {
        let ev!: KeyboardEvent;
        act(() => {
          ev = dispatchKeyDown(qCards[0]!, 'ArrowDown', opts);
        });
        expect(ev.defaultPrevented).toBe(false);
        expect(document.activeElement).toBe(qCards[0]);
      }

      act(() => root.unmount());

      // Mobile summary pill jump highlight + 1200ms timer clear
      restoreViewport();
      restoreViewport = mockViewport(375, 'coarse');
      vi.useFakeTimers();
      const { root: mobRoot } = mountRoot(container);
      act(() => {
        mobRoot.render(
          <KanbanBoardPage
            hosts={[makeHost()]}
            projects={[makeProject()]}
            tasks={tasks}
            onOpenTask={vi.fn()}
            onOpenNewTask={vi.fn()}
          />,
        );
      });

      const runningCol = container.querySelector<HTMLElement>('[data-testid="kanban-col-running"]')!;
      const scrollSpy = vi.fn();
      runningCol.scrollIntoView = scrollSpy;
      const runningPill = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.v4-kanban-summary-pill'),
      ).find((b) => b.textContent?.includes('进行中'))!;
      expect(runningPill).toBeTruthy();

      act(() => {
        runningPill.click();
      });
      expect(scrollSpy).toHaveBeenCalledTimes(1);
      expect(runningCol.classList.contains('is-jump-highlight')).toBe(true);

      act(() => {
        vi.advanceTimersByTime(1250);
      });
      expect(runningCol.classList.contains('is-jump-highlight')).toBe(false);

      act(() => mobRoot.unmount());
    });
  });

  /* ============================================================================
   * 2. SwitchPreflightUI
   * ============================================================================ */
  describe('SwitchPreflightUI: Busy BackDismiss, Body Scroll Lock & Banner Structure', () => {
    it('renders SwitchPreflightModal non-portaled with Button footer, locks body scroll, focuses Cancel safely, and re-arms BackDismiss while busy', () => {
      restoreViewport = mockViewport(375, 'coarse');
      vi.useFakeTimers();

      const pushStateSpy = vi.spyOn(window.history, 'pushState');
      const onClose = vi.fn();
      const { container, root } = mountRoot();

      const renderModal = (busy: boolean) => {
        act(() => {
          root.render(
            <SwitchPreflightModal
              preflight={makePreflight()}
              actionLabel="仍切换至待命"
              busy={busy}
              onConfirmProceed={vi.fn()}
              onForkToWorktree={vi.fn()}
              onSelectAlternative={vi.fn()}
              onClose={onClose}
            />,
          );
        });
      };

      // Mount idle first to verify safe Cancel initial focus + non-portaled structure + body lock
      renderModal(false);

      // Non-portaled: rendered directly inside container
      const backdrop = container.querySelector<HTMLElement>('.v3-switch-preflight-backdrop');
      expect(backdrop).toBeTruthy();
      expect(document.body.classList.contains('v3-model-sheet-open')).toBe(true);

      const footButtons = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.v3-switch-preflight-foot button.cc-btn'),
      );
      expect(footButtons).toHaveLength(3);
      expect(footButtons[0]!.textContent?.trim()).toBe('取消');

      // Flush initial focus rAF -> focus lands safely on Cancel button
      act(() => {
        vi.advanceTimersByTime(32);
      });
      expect(document.activeElement).toBe(footButtons[0]);

      const initialPushCount = pushStateSpy.mock.calls.length;
      expect(initialPushCount).toBeGreaterThanOrEqual(1);

      // Switch to busy={true}: popstate must return false from useBackDismiss and re-arm pushState sentinel
      renderModal(true);
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(onClose).not.toHaveBeenCalled();
      expect(pushStateSpy.mock.calls.length).toBe(initialPushCount + 1);

      // Escape & backdrop click must also be blocked while busy
      act(() => {
        dispatchKeyDown(window, 'Escape');
        backdrop!.click();
      });
      expect(onClose).not.toHaveBeenCalled();

      // Once busy={false}, popstate dismisses cleanly
      renderModal(false);
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(onClose).toHaveBeenCalledTimes(1);

      // Unmount releases body.v3-model-sheet-open lock
      act(() => root.unmount());
      expect(document.body.classList.contains('v3-model-sheet-open')).toBe(false);
    });

    it('renders StagedSwitchBanner error alert classes cleanly without inline minHeight: 20', () => {
      const { container, root } = mountRoot();

      act(() => {
        root.render(
          <StagedSwitchBanner
            fromHarness="codex"
            targetHarness="claude"
            targetModel="opus"
            bridgeMcpNames={[]}
            bridgeSkillSlugs={[]}
            resumeError="gateway timeout 504"
            onResumeNow={vi.fn()}
            onForceFreshResume={vi.fn()}
            onCancel={vi.fn()}
          />,
        );
      });

      const errBox = container.querySelector<HTMLElement>('.cc-staged-switch-error');
      const errText = container.querySelector<HTMLElement>('.cc-staged-switch-error-text');
      const errClose = container.querySelector<HTMLButtonElement>('.cc-mini-btn.cc-staged-switch-error-close');

      expect(errBox?.getAttribute('role')).toBe('alert');
      expect(errText?.textContent).toContain('切换启动失败：gateway timeout 504');
      expect(errClose?.getAttribute('aria-label')).toBe('忽略此错误提示');
      expect(errClose?.style.minHeight).toBe('');
      expect(errClose?.getAttribute('style')).toBeNull();

      act(() => {
        errClose!.click();
      });
      expect(container.querySelector('.cc-staged-switch-error')).toBeNull();

      act(() => root.unmount());
    });
  });

  /* ============================================================================
   * 3. PlanApprovalPage
   * ============================================================================ */
  describe('PlanApprovalPage: Error Dedup, Validation, Dirty Guards, Blur Notes & Rejection IME', () => {
    it('renders ONLY StatePanel(error) without duplicate top error Banner on initial fetch failure', async () => {
      vi.spyOn(tasksApi, 'getPlan')
        .mockRejectedValueOnce(new Error('network down'))
        .mockResolvedValueOnce(makeTaskPlanResponse('tsk_plan_1'));

      const { container, root } = mountRoot();

      await act(async () => {
        root.render(
          <PlanApprovalPage
            task={makeTask({ id: 'tsk_plan_1', status: 'plan_review' })}
            onOpenSubtask={vi.fn()}
            onPlanChanged={vi.fn().mockResolvedValue(undefined)}
          />,
        );
        await flushPromises();
      });

      expect(container.querySelector('.cc-state-panel.is-error')).toBeTruthy();
      expect(container.querySelectorAll('.cc-banner.cc-banner-error')).toHaveLength(0);

      // Retry recovers cleanly
      const retryBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('重试加载'),
      ) as HTMLButtonElement;
      await act(async () => {
        retryBtn.click();
        await flushPromises();
      });
      expect(container.querySelector('.cc-state-panel.is-error')).toBeNull();
      expect(container.textContent).toContain('设计鉴权接口');

      act(() => root.unmount());
    });

    it('validates empty step title/goal, guards dirty refresh & reject warning, normalizes blurred deps with non-silent note, and resets arms across task.id switch', async () => {
      const getPlanSpy = vi
        .spyOn(tasksApi, 'getPlan')
        .mockImplementation(async (taskId) => makeTaskPlanResponse(taskId));

      const { container, root } = mountRoot();

      await act(async () => {
        root.render(
          <PlanApprovalPage
            task={makeTask({ id: 'tsk_a', title: '任务 A', status: 'plan_review' })}
            onBack={vi.fn()}
            onOpenSubtask={vi.fn()}
            onPlanChanged={vi.fn().mockResolvedValue(undefined)}
          />,
        );
        await flushPromises();
      });
      expect(getPlanSpy).toHaveBeenCalledTimes(1);

      const getSaveBtn = () =>
        Array.from(container.querySelectorAll('button')).find((b) =>
          b.textContent?.includes('仅保存修改'),
        ) as HTMLButtonElement;
      const getApproveBtn = () =>
        Array.from(container.querySelectorAll('button')).find(
          (b) => b.textContent?.includes('确认并派发') || b.textContent?.includes('再次点击确认派发'),
        ) as HTMLButtonElement;

      // Clear step 1 title -> inline FieldHint error + Save/Approve disabled
      const titleInput = container.querySelectorAll<HTMLInputElement>('input.cc-input:not(.mono)')[0]!;
      act(() => {
        setInputValue(titleInput, '   ');
      });
      expect(container.querySelector('.cc-field-hint.tone-error')?.textContent).toContain('步骤标题不能为空');
      expect(getSaveBtn().disabled).toBe(true);
      expect(getApproveBtn().disabled).toBe(true);

      // Restore title, clear step 1 goal -> inline FieldHint error + Save/Approve disabled
      const goalTextarea = Array.from(container.querySelectorAll<HTMLTextAreaElement>('textarea')).find(
        (ta) => ta.getAttribute('aria-label') !== '退回修改意见',
      )!;
      act(() => {
        setInputValue(titleInput, '设计鉴权接口（已修改）');
        setTextareaValue(goalTextarea, '  ');
      });
      expect(container.querySelector('.cc-field-hint.tone-error')?.textContent).toContain('执行目标不能为空');
      expect(getSaveBtn().disabled).toBe(true);
      expect(getApproveBtn().disabled).toBe(true);

      // Restore valid edited goal (isDirty = true)
      act(() => {
        setTextareaValue(goalTextarea, '输出完整状态机与契约文档');
      });
      expect(getSaveBtn().disabled).toBe(false);
      expect(getApproveBtn().disabled).toBe(false);

      // Dirty reject warning hint is visible
      const warnHints = Array.from(container.querySelectorAll('.cc-field-hint.tone-warn')).map(
        (n) => n.textContent,
      );
      expect(warnHints.some((t) => t?.includes('当前尚未保存的步骤修改会被覆盖'))).toBe(true);

      // Dirty 刷新 requires two-step refreshConfirm
      const findRefreshBtn = () =>
        Array.from(container.querySelectorAll('button')).find(
          (b) => b.textContent?.includes('刷新') || b.textContent?.includes('确认放弃修改并刷新？'),
        ) as HTMLButtonElement;
      act(() => {
        findRefreshBtn().click();
      });
      expect(findRefreshBtn().textContent).toContain('确认放弃修改并刷新？');
      expect(getPlanSpy).toHaveBeenCalledTimes(1);

      // Second click on armed refreshConfirm executes reload
      await act(async () => {
        findRefreshBtn().click();
        await flushPromises();
      });
      expect(getPlanSpy).toHaveBeenCalledTimes(2);
      expect(findRefreshBtn().textContent).not.toContain('确认放弃修改并刷新？');

      // Re-dirty step, re-arm refreshConfirm & approveConfirm, and blur invalid deps to verify non-silent note
      const titleInput2 = container.querySelectorAll<HTMLInputElement>('input.cc-input:not(.mono)')[0]!;
      act(() => {
        setInputValue(titleInput2, '再次编辑标题');
      });
      act(() => {
        findRefreshBtn().click();
      });
      expect(findRefreshBtn().textContent).toContain('确认放弃修改并刷新？');

      // Blurring dep input with invalid tokens preserves raw input without silent stripping and blocks dispatch with warn hint
      const depInputs = container.querySelectorAll<HTMLInputElement>('.cc-plan-dep-input');
      const step2DepInput = depInputs[1]!;
      act(() => {
        step2DepInput.focus();
        setInputValue(step2DepInput, '1, invalid, 2, 99');
      });
      expect(container.textContent).toContain('编号非法或重复：invalid');
      act(() => {
        step2DepInput.blur();
      });
      expect(step2DepInput.value).toBe('1, invalid, 2, 99');
      expect(getApproveBtn().disabled).toBe(true);
      expect(
        Array.from(container.querySelectorAll('.cc-field-hint')).some((n) =>
          n.textContent?.includes('编号非法或重复'),
        ),
      ).toBe(true);

      // Fix dep input to valid '1' so approveConfirm can arm, then switch task.id -> arms must reset
      act(() => {
        setInputValue(step2DepInput, '1');
      });
      act(() => {
        getApproveBtn().click();
      });
      expect(getApproveBtn().textContent).toContain('再次点击确认派发');

      await act(async () => {
        root.render(
          <PlanApprovalPage
            task={makeTask({ id: 'tsk_b', title: '任务 B', status: 'plan_review' })}
            onBack={vi.fn()}
            onOpenSubtask={vi.fn()}
            onPlanChanged={vi.fn().mockResolvedValue(undefined)}
          />,
        );
        await flushPromises();
      });
      expect(findRefreshBtn().textContent).not.toContain('确认放弃修改并刷新？');
      expect(getApproveBtn().textContent).not.toContain('再次点击确认派发');
      expect(
        Array.from(container.querySelectorAll('.cc-field-hint.tone-warn')).some((n) =>
          n.textContent?.includes('失焦已自动清理无效依赖项'),
        ),
      ).toBe(false);

      act(() => root.unmount());
    });

    it('exposes rejection textarea aria-label, guards IME 229 Cmd/Ctrl+Enter, and formats OS-aware .v3-kbd-only shortcut hint', async () => {
      const origPlatform = Object.getOwnPropertyDescriptor(Navigator.prototype, 'platform');
      Object.defineProperty(Navigator.prototype, 'platform', {
        configurable: true,
        get: () => 'Win32',
      });

      vi.spyOn(tasksApi, 'getPlan').mockResolvedValue(makeTaskPlanResponse('tsk_rej'));
      const rejectSpy = vi.spyOn(tasksApi, 'rejectPlan').mockResolvedValue({
        ok: true,
        planId: 'plan_tsk_rej',
        status: 'rejected',
      });

      const { container, root } = mountRoot();

      try {
        await act(async () => {
          root.render(
            <PlanApprovalPage
              task={makeTask({ id: 'tsk_rej', status: 'plan_review' })}
              onOpenSubtask={vi.fn()}
              onPlanChanged={vi.fn().mockResolvedValue(undefined)}
            />,
          );
          await flushPromises();
        });

        const rejectTa = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="退回修改意见"]')!;
        expect(rejectTa).toBeTruthy();

        const kbdHint = container.querySelector<HTMLElement>('.cc-plan-kbd-hint.v3-kbd-only');
        expect(kbdHint?.textContent).toContain('Ctrl+Enter 快捷退回');

        act(() => {
          setTextareaValue(rejectTa, '请将测试拆为独立步骤');
        });

        // IME 229 & isComposing Ctrl+Enter must be ignored
        await act(async () => {
          dispatchKeyDown(rejectTa, 'Enter', { ctrlKey: true, keyCode: 229 });
          dispatchKeyDown(rejectTa, 'Enter', { ctrlKey: true, isComposing: true });
          await flushPromises();
        });
        expect(rejectSpy).not.toHaveBeenCalled();

        // Real Ctrl+Enter triggers rejectPlan
        await act(async () => {
          dispatchKeyDown(rejectTa, 'Enter', { ctrlKey: true });
          await flushPromises();
        });
        expect(rejectSpy).toHaveBeenCalledWith(
          'tsk_rej',
          '请将测试拆为独立步骤',
          expect.any(String),
        );
      } finally {
        act(() => root.unmount());
        if (origPlatform) {
          Object.defineProperty(Navigator.prototype, 'platform', origPlatform);
        }
      }
    });
  });

  /* ============================================================================
   * 4. WorkflowPage
   * ============================================================================ */
  describe('WorkflowPage: Sibling Escape Traps, Destructive Confirms, Team Library Auto-Fix & Busy Locks', () => {
    function setupWorkflowMocks(overrides?: {
      workflows?: WorkflowItem[];
      teams?: TeamTemplateItem[];
    }) {
      vi.spyOn(workflowsApi, 'list').mockResolvedValue({ items: overrides?.workflows ?? makeWorkflowItems() });
      vi.spyOn(workflowsApi, 'listRuns').mockResolvedValue({ items: [] });
      vi.spyOn(teamsApi, 'list').mockResolvedValue({ items: overrides?.teams ?? makeTeamItems() });
    }

    it('isolates sibling inline Escape traps (newTeamOpen + fallback adder; saveAsTeamOpen + custom model row) and yields to higher overlays', async () => {
      setupWorkflowMocks();
      const { container, root } = mountRoot();
      const onCloseModalShell = vi.fn();

      const renderWithOverlay = (higher: 'none' | 'feedback' | 'confirm') => {
        act(() => {
          root.render(
            <>
              <ModalShell onClose={onCloseModalShell} zIndex={100}>
                <WorkflowPage
                  projects={[makeProject()]}
                  hosts={[makeHost()]}
                  modelCatalogs={makeCatalogs()}
                  modelChannels={[makeChannel()]}
                  onOpenTask={vi.fn()}
                />
              </ModalShell>
              {higher === 'feedback' && (
                <div
                  role="dialog"
                  aria-modal="true"
                  className="v3-modal-backdrop cc-feedback-backdrop"
                  style={{ zIndex: 130 }}
                >
                  <div className="v3-modal-card">Feedback</div>
                </div>
              )}
              {higher === 'confirm' && (
                <div
                  role="dialog"
                  aria-modal="true"
                  className="v3-modal-backdrop v3-confirm-modal-backdrop"
                  style={{ zIndex: 150 }}
                >
                  <div className="v3-confirm-modal-card">Confirm</div>
                </div>
              )}
            </>,
          );
        });
      };

      await act(async () => {
        renderWithOverlay('none');
        await flushPromises();
      });

      // --- Scenario A: saveAsTeamOpen + custom model row in Pipeline Launch ---
      // Customize step 1 model to reveal 另存为团队预设
      const step1ModelBtn = container.querySelector<HTMLButtonElement>('button[aria-label="步骤 1 规划 模型"]')!;
      act(() => {
        step1ModelBtn.click();
      });
      const sonnetOpt = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find((el) =>
        el.textContent?.includes('sonnet'),
      )!;
      act(() => {
        sonnetOpt.click();
      });

      // Open saveAsTeamOpen FIRST
      const saveAsTeamBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('另存为团队预设'),
      ) as HTMLButtonElement;
      expect(saveAsTeamBtn).toBeTruthy();
      act(() => {
        saveAsTeamBtn.click();
      });
      expect(container.querySelector('.cc-wf-inline-creator[data-escape-trap="true"]')).toBeTruthy();

      // Open custom model row SECOND on Step 1
      act(() => {
        step1ModelBtn.click();
      });
      const customOpt = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find((el) =>
        el.textContent?.includes('手动输入模型 ID'),
      )!;
      act(() => {
        customOpt.click();
      });
      const customInput = container.querySelector<HTMLInputElement>('input[aria-label="步骤 1 规划 自定义模型 ID"]')!;
      expect(customInput).toBeTruthy();
      act(() => {
        customInput.focus();
      });

      // Escape while focused inside custom model row dismisses ONLY custom model row (saveAsTeamOpen stays open!)
      act(() => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(container.querySelector('.cc-wf-custom-model-row')).toBeNull();
      expect(container.querySelector('.cc-wf-inline-creator')).toBeTruthy();

      // Now focus inside saveAsTeamOpen: higher overlays (.cc-feedback-backdrop / ConfirmModal) block dismissal
      const saveAsInput = container.querySelector<HTMLInputElement>('input[aria-label="新团队预设名称"]')!;
      act(() => {
        saveAsInput.focus();
      });
      for (const overlay of ['feedback', 'confirm'] as const) {
        renderWithOverlay(overlay);
        let ev!: KeyboardEvent;
        act(() => {
          ev = dispatchKeyDown(window, 'Escape');
        });
        expect(ev.defaultPrevented).toBe(false);
        expect(container.querySelector('.cc-wf-inline-creator')).toBeTruthy();
      }
      renderWithOverlay('none');
      act(() => {
        saveAsInput.focus();
        dispatchKeyDown(window, 'Escape');
      });
      expect(container.querySelector('.cc-wf-inline-creator')).toBeNull();

      // --- Scenario B: newTeamOpen + Team Library fallback adder ---
      const libraryTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
        b.textContent?.includes('团队与流水线库'),
      ) as HTMLButtonElement;
      act(() => {
        libraryTab.click();
      });

      // Open newTeamOpen FIRST
      const newTeamBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('新建团队'),
      ) as HTMLButtonElement;
      act(() => {
        newTeamBtn.click();
      });
      expect(container.querySelector('.cc-wf-inline-creator[data-escape-trap="true"]')).toBeTruthy();

      // Open Team Library role fallback adder SECOND
      const orchCard = container.querySelector<HTMLElement>('[data-testid="team-role-card-orchestrator"]')!;
      const addFbBtn = Array.from(orchCard.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('+ 添加备选'),
      ) as HTMLButtonElement;
      act(() => {
        addFbBtn.click();
      });
      const fbAdder = orchCard.querySelector<HTMLElement>('.cc-wf-fallback-adder[data-escape-trap="true"]')!;
      expect(fbAdder).toBeTruthy();

      // Focus control inside fallback adder -> Escape dismisses ONLY fallback adder, NOT newTeamOpen
      const commitFbBtn = Array.from(fbAdder.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('添加到降级链'),
      ) as HTMLButtonElement;
      act(() => {
        commitFbBtn.focus();
        dispatchKeyDown(window, 'Escape');
      });
      expect(orchCard.querySelector('.cc-wf-fallback-adder')).toBeNull();
      expect(document.activeElement).toBe(addFbBtn);
      expect(container.querySelector('.cc-wf-inline-creator')).toBeTruthy();

      // Next Escape dismisses newTeamOpen and restores focus to 新建团队 button
      const newTeamInput = container.querySelector<HTMLInputElement>('input[aria-label="新建团队模板名称"]')!;
      act(() => {
        newTeamInput.focus();
        dispatchKeyDown(window, 'Escape');
      });
      expect(container.querySelector('.cc-wf-inline-creator')).toBeNull();
      expect(document.activeElement).toBe(newTeamBtn);
      expect(onCloseModalShell).not.toHaveBeenCalled();

      act(() => root.unmount());
    });

    it('guards builder step delete, dirty builder cancel, orchestrator dirty team switch, and delete busy locks', async () => {
      setupWorkflowMocks();
      let resolveDeleteTeam!: () => void;
      const deleteTeamSpy = vi.spyOn(teamsApi, 'delete').mockImplementation(
        () =>
          new Promise<{ ok: true }>((resolve) => {
            resolveDeleteTeam = () => resolve({ ok: true });
          }),
      );
      let resolveDeleteWf!: () => void;
      const deleteWfSpy = vi.spyOn(workflowsApi, 'delete').mockImplementation(
        () =>
          new Promise<{ ok: true }>((resolve) => {
            resolveDeleteWf = () => resolve({ ok: true });
          }),
      );

      const { container, root } = mountRoot();

      await act(async () => {
        root.render(
          <WorkflowPage
            projects={[makeProject()]}
            hosts={[makeHost()]}
            modelCatalogs={makeCatalogs()}
            modelChannels={[makeChannel()]}
            onOpenTask={vi.fn()}
          />,
        );
        await flushPromises();
      });

      // 1. Orchestrator dirty team switch -> inline .cc-wf-orch-switch-confirm with Escape dismiss & confirm switch
      const orchModeTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
        b.textContent?.includes('总控沟通会话'),
      ) as HTMLButtonElement;
      act(() => {
        orchModeTab.click();
      });

      // Dirty a role in Orchestrator mode
      const orchModelBtn = container.querySelector<HTMLButtonElement>('button[aria-label="总控角色 编排者 模型"]')!;
      act(() => {
        orchModelBtn.click();
      });
      const sonnetOpt = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find((el) =>
        el.textContent?.includes('sonnet'),
      )!;
      act(() => {
        sonnetOpt.click();
      });

      // Select second team -> opens .cc-wf-orch-switch-confirm instead of silent overwrite
      const orchTeamTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="选择总控团队预设"]')!;
      act(() => {
        orchTeamTrigger.click();
      });
      const nightTeamOpt = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find((el) =>
        el.textContent?.includes('夜间轻量团队'),
      )!;
      act(() => {
        nightTeamOpt.click();
      });
      const orchConfirm = container.querySelector<HTMLElement>('.cc-wf-orch-switch-confirm');
      expect(orchConfirm).toBeTruthy();
      expect(orchConfirm?.getAttribute('data-escape-trap')).toBe('true');
      expect(orchConfirm?.getAttribute('role')).toBe('alert');

      // Escape dismisses inline confirmation & restores focus to team select trigger
      act(() => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(container.querySelector('.cc-wf-orch-switch-confirm')).toBeNull();
      expect(document.activeElement).toBe(orchTeamTrigger);
      expect(orchTeamTrigger.textContent).toContain('默认编码团队');

      // Trigger switch again & confirm -> switches cleanly to 夜间轻量团队
      act(() => {
        orchTeamTrigger.click();
      });
      const nightTeamOpt2 = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find((el) =>
        el.textContent?.includes('夜间轻量团队'),
      )!;
      act(() => {
        nightTeamOpt2.click();
      });
      const confirmSwitchBtn = Array.from(
        container.querySelectorAll('.cc-wf-orch-switch-confirm button'),
      ).find((b) => b.textContent?.includes('放弃微调并切换')) as HTMLButtonElement;
      expect(confirmSwitchBtn).toBeTruthy();
      act(() => {
        confirmSwitchBtn.click();
      });
      expect(container.querySelector('.cc-wf-orch-switch-confirm')).toBeNull();
      expect(orchTeamTrigger.textContent).toContain('夜间轻量团队');

      // 2. Team Library delete busy lock (deletingTeamId)
      const libraryTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
        b.textContent?.includes('团队与流水线库'),
      ) as HTMLButtonElement;
      act(() => {
        libraryTab.click();
      });
      // Active team is already 夜间轻量团队 (non-default custom team)
      const delTeamBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('删除团队'),
      ) as HTMLButtonElement;
      expect(delTeamBtn).toBeTruthy();
      act(() => {
        delTeamBtn.click(); // arm
      });
      expect(deleteTeamSpy).not.toHaveBeenCalled();
      act(() => {
        delTeamBtn.click(); // confirm -> enters deletingTeamId lock
      });
      expect(deleteTeamSpy).toHaveBeenCalledTimes(1);
      expect(delTeamBtn.disabled).toBe(true);
      act(() => {
        delTeamBtn.click(); // duplicate click while locked is ignored
      });
      expect(deleteTeamSpy).toHaveBeenCalledTimes(1);
      await act(async () => {
        resolveDeleteTeam();
        await flushPromises();
      });

      // 3. Workflow Library: deletingWfId busy lock + builder deleteStepConfirm + dirty wfCancelConfirm + Prompt aria-label
      const wfSubtab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
        b.textContent?.includes('流水线模板库'),
      ) as HTMLButtonElement;
      act(() => {
        wfSubtab.click();
      });

      const delWfBtn = Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '删除',
      ) as HTMLButtonElement;
      expect(delWfBtn).toBeTruthy();
      act(() => {
        delWfBtn.click(); // arm
      });
      expect(deleteWfSpy).not.toHaveBeenCalled();
      act(() => {
        delWfBtn.click(); // confirm -> enters deletingWfId lock
      });
      expect(deleteWfSpy).toHaveBeenCalledTimes(1);
      expect(delWfBtn.disabled).toBe(true);
      await act(async () => {
        resolveDeleteWf();
        await flushPromises();
      });

      // Open custom workflow builder
      const newWfBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('新建自定义流水线'),
      ) as HTMLButtonElement;
      act(() => {
        newWfBtn.click();
      });

      // Builder Prompt textarea exposes aria-label
      expect(container.querySelector('textarea[aria-label="模板步骤 1 Prompt 模板"]')).toBeTruthy();
      expect(container.querySelectorAll('.cc-wf-builder-step')).toHaveLength(2);

      // Step delete requires 2-step deleteStepConfirm (.v3-inline-confirm-danger)
      const delStep2Btn = container.querySelector<HTMLButtonElement>('button[aria-label="删除步骤 2"]')!;
      act(() => {
        delStep2Btn.click();
      });
      expect(container.querySelectorAll('.cc-wf-builder-step')).toHaveLength(2);
      const armedStep2Btn = container.querySelector<HTMLButtonElement>('button[aria-label="确认删除步骤 2"]')!;
      expect(armedStep2Btn).toBeTruthy();
      expect(armedStep2Btn.classList.contains('v3-inline-confirm-danger')).toBe(true);
      act(() => {
        armedStep2Btn.click();
      });
      expect(container.querySelectorAll('.cc-wf-builder-step')).toHaveLength(1);

      // Dirty builder 取消 requires 2-step wfCancelConfirm
      const findCancelBtn = () =>
        Array.from(container.querySelectorAll('button')).find(
          (b) => b.textContent?.trim() === '取消' || b.textContent?.includes('确认放弃修改？'),
        ) as HTMLButtonElement;
      act(() => {
        findCancelBtn().click();
      });
      expect(findCancelBtn().textContent).toContain('确认放弃修改？');
      expect(container.querySelector('.cc-wf-builder-step')).toBeTruthy();
      act(() => {
        findCancelBtn().click();
      });
      expect(container.querySelector('.cc-wf-builder-step')).toBeNull();

      act(() => root.unmount());
    });

    it('surfaces Team Library role alert + 1-click handleAutoFixRole, and routes zero-installed-CLI error to global Banner(error)', async () => {
      setupWorkflowMocks();
      const { container, root } = mountRoot();

      // Part 1: Host has claude/codex installed, droid NOT installed -> 1-click auto-fix resolves alert
      await act(async () => {
        root.render(
          <WorkflowPage
            projects={[makeProject()]}
            hosts={[makeHost()]}
            modelCatalogs={makeCatalogs()}
            modelChannels={[makeChannel()]}
            onOpenTask={vi.fn()}
          />,
        );
        await flushPromises();
      });

      const libraryTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
        b.textContent?.includes('团队与流水线库'),
      ) as HTMLButtonElement;
      act(() => {
        libraryTab.click();
      });

      const reviewerCard = container.querySelector<HTMLElement>('[data-testid="team-role-card-reviewer"]')!;
      const roleAlert = reviewerCard.querySelector<HTMLElement>('.cc-wf-step-alert.is-error[role="alert"]');
      expect(roleAlert).toBeTruthy();
      expect(roleAlert?.querySelector('.cc-wf-step-alert-msg')?.textContent).toContain('未安装 DROID CLI');

      const fixBtn = Array.from(roleAlert!.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('一键替换为可用 CLI'),
      ) as HTMLButtonElement;
      expect(fixBtn).toBeTruthy();
      act(() => {
        fixBtn.click();
      });
      expect(reviewerCard.querySelector('.cc-wf-step-alert.is-error')).toBeNull();

      // Part 2: Host has ZERO CLIs installed -> clicking 1-click fix routes error visibly to global Banner(error)
      const zeroCliHost = makeHost({
        clis: [
          { kind: 'claude', installed: false, version: '' },
          { kind: 'codex', installed: false, version: '' },
          { kind: 'droid', installed: false, version: '' },
          { kind: 'antigravity', installed: false, version: '' },
          { kind: 'dsh', installed: false, version: '' },
        ],
      });
      await act(async () => {
        root.render(
          <WorkflowPage
            projects={[makeProject()]}
            hosts={[zeroCliHost]}
            modelCatalogs={[]}
            modelChannels={[]}
            onOpenTask={vi.fn()}
          />,
        );
        await flushPromises();
      });

      const orchCard = container.querySelector<HTMLElement>('[data-testid="team-role-card-orchestrator"]')!;
      const orchFixBtn = Array.from(orchCard.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('一键替换为可用 CLI'),
      ) as HTMLButtonElement;
      expect(orchFixBtn).toBeTruthy();
      act(() => {
        orchFixBtn.click();
      });

      const globalErrBanner = container.querySelector<HTMLElement>('.cc-banner.cc-banner-error[role="alert"]');
      expect(globalErrBanner).toBeTruthy();
      expect(globalErrBanner?.textContent).toContain('当前宿主机未检测到已安装的可用 CLI');

      act(() => root.unmount());
    });

    it('suppresses duplicate global Banner on initial load error, formats OS-aware .v3-kbd-only hints, and marks .cc-wf-blocker-hint with role="alert"', async () => {
      const origPlatform = Object.getOwnPropertyDescriptor(Navigator.prototype, 'platform');
      Object.defineProperty(Navigator.prototype, 'platform', {
        configurable: true,
        get: () => 'Win32',
      });

      const listSpy = vi.spyOn(workflowsApi, 'list').mockRejectedValueOnce(new Error('502 Bad Gateway'));
      vi.spyOn(workflowsApi, 'listRuns').mockResolvedValue({ items: [] });
      vi.spyOn(teamsApi, 'list').mockResolvedValue({ items: makeTeamItems() });

      const { container, root } = mountRoot();

      try {
        await act(async () => {
          root.render(
            <WorkflowPage
              projects={[makeProject()]}
              hosts={[makeHost()]}
              modelCatalogs={makeCatalogs()}
              modelChannels={[makeChannel()]}
              onOpenTask={vi.fn()}
            />,
          );
          await flushPromises();
        });

        // Initial load error renders ONLY StatePanel(error), zero duplicate global Banner(error)
        expect(container.querySelector('.cc-state-panel.is-error')).toBeTruthy();
        expect(container.querySelectorAll('.cc-banner.cc-banner-error')).toHaveLength(0);

        // Retry succeeds -> check Win32 OS-aware .v3-kbd-only hint & role="alert" on .cc-wf-blocker-hint
        listSpy.mockResolvedValue({ items: makeWorkflowItems() });
        const retryBtn = Array.from(container.querySelectorAll('button')).find((b) =>
          b.textContent?.includes('重试加载'),
        ) as HTMLButtonElement;
        await act(async () => {
          retryBtn.click();
          await flushPromises();
        });

        const kbdHints = Array.from(container.querySelectorAll('.v3-kbd-only')).map((el) => el.textContent);
        expect(kbdHints.some((t) => t?.includes('Ctrl+Enter 快捷启动'))).toBe(true);

        // Step 3 (审查) inherits reviewer -> droid (uninstalled) => blocking issue => .cc-wf-blocker-hint[role="alert"]
        const blockerHint = container.querySelector<HTMLElement>('.cc-wf-blocker-hint');
        expect(blockerHint).toBeTruthy();
        expect(blockerHint?.getAttribute('role')).toBe('alert');

        // Orchestrator mode also uses OS-aware .v3-kbd-only hint and exposes .cc-wf-blocker-hint[role="alert"] when orchestrator CLI is uninstalled
        const orchTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
          b.textContent?.includes('总控沟通会话'),
        ) as HTMLButtonElement;
        act(() => {
          orchTab.click();
        });
        const orchKbdHints = Array.from(container.querySelectorAll('.v3-kbd-only')).map((el) => el.textContent);
        expect(orchKbdHints.some((t) => t?.includes('Ctrl+Enter 快捷进入'))).toBe(true);

        // Switch orchestrator host so claude is uninstalled -> blocker hint shows with role="alert"
        const noClaudeHost = makeHost({
          clis: [
            { kind: 'claude', installed: false, version: '' },
            { kind: 'codex', installed: true, version: '1.2.0' },
          ],
        });
        await act(async () => {
          root.render(
            <WorkflowPage
              projects={[makeProject()]}
              hosts={[noClaudeHost]}
              modelCatalogs={makeCatalogs()}
              modelChannels={[makeChannel()]}
              onOpenTask={vi.fn()}
            />,
          );
          await flushPromises();
        });
        const orchBlocker = container.querySelector<HTMLElement>('.cc-wf-blocker-hint');
        expect(orchBlocker).toBeTruthy();
        expect(orchBlocker?.getAttribute('role')).toBe('alert');
      } finally {
        act(() => root.unmount());
        if (origPlatform) {
          Object.defineProperty(Navigator.prototype, 'platform', origPlatform);
        }
      }
    });
  });

  /* ============================================================================
   * 5. Mobile 320px/375px, Coarse-Pointer & 6-Theme CSS Checks (theme.css)
   * ============================================================================ */
  describe('Mobile 320px/375px, Coarse-Pointer & 6-Theme CSS Checks (theme.css)', () => {
    const css = fs
      .readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8')
      .replace(/\r\n/g, '\n');

    it('enforces Kanban <=640px 82vw specificity, jump highlight keyframes, and inset focus-visible ring', () => {
      const media640Idx = css.indexOf('@media (max-width: 640px) {\n  .v3-shortcuts-grid');
      expect(media640Idx).toBeGreaterThan(-1);
      const media640Block = css.slice(media640Idx, media640Idx + 1800);
      expect(media640Block).toContain('.cc-kanban-grid.is-compact-lanes .cc-kanban-col.has-items');
      expect(media640Block).toContain('flex: 0 0 82vw;');
      expect(media640Block).toContain('min-width: 82vw;');
      expect(media640Block).toContain('max-width: 82vw;');

      expect(css).toContain('@keyframes cc-kanban-col-flash');
      expect(css).toMatch(/\.cc-kanban-col\.is-jump-highlight\s*\{[^}]*animation:\s*cc-kanban-col-flash/s);
      expect(css).toMatch(/\.cc-kanban-card:focus-visible\s*\{[^}]*outline-offset:\s*-2px;/s);
    });

    it('uses :root:not([data-theme=\'light\']) for dark role avatars and color-mix(var(--green)) without raw rgba(22, 163, 74', () => {
      expect(css).toContain(":root:not([data-theme='light']):not([data-theme-preset='monochrome']) .cc-role-orchestrator");
      expect(css).toContain(":root:not([data-theme='light']):not([data-theme-preset='monochrome']) .cc-role-designer");
      expect(css).toMatch(
        /\.cc-role-reviewer\s*\{[^}]*border-color:\s*color-mix\(in srgb,\s*var\(--green\)/s,
      );
      expect(css).not.toMatch(/rgba\(\s*22\s*,\s*163\s*,\s*74/);
    });

    it('unpins PlanApprovalPage sticky bar when virtual keyboard opens, clamps Workflow grids with minmax(min()), colors blocker hints with var(--red), and lifts coarse-pointer touch targets', () => {
      expect(css).toMatch(
        /html\[data-kb-open='1'\]\s*\.cc-plan-mobile-sticky-bar\s*\{\s*position:\s*static;/s,
      );

      for (const gridSel of [
        '.cc-wf-scenario-grid',
        '.cc-wf-mode-switch',
        '.cc-wf-steps-grid',
        '.cc-wf-context-grid',
        '.cc-wf-team-grid',
        '.cc-wf-builder-row',
        '.cc-wf-builder-meta-grid',
      ]) {
        const escaped = gridSel.replace('.', '\\.');
        expect(css).toMatch(new RegExp(`${escaped}\\s*\\{[^}]*minmax\\(min\\(`, 's'));
      }

      expect(css).toMatch(/\.cc-wf-blocker-hint\s*\{[^}]*color:\s*var\(--red\);/s);

      // Coarse-pointer touch target lifts (collect all coarse-pointer media blocks)
      const coarseBlocks: string[] = [];
      let searchIdx = 0;
      const coarseHeader = '@media (hover: none), (pointer: coarse) {';
      while (true) {
        const start = css.indexOf(coarseHeader, searchIdx);
        if (start === -1) break;
        let depth = 0;
        let end = start;
        for (let i = start; i < css.length; i++) {
          if (css[i] === '{') depth++;
          else if (css[i] === '}') {
            depth--;
            if (depth === 0) {
              end = i + 1;
              break;
            }
          }
        }
        coarseBlocks.push(css.slice(start, end));
        searchIdx = end > start ? end : start + coarseHeader.length;
      }
      expect(coarseBlocks.length).toBeGreaterThan(0);
      const coarseBlock = coarseBlocks.join('\n');
      expect(coarseBlock).toMatch(/\.v4-kanban-summary-pill\s*\{[^}]*min-height:\s*36px !important;/s);
      expect(coarseBlock).toMatch(
        /\.cc-mini-btn\.cc-staged-switch-error-close\s*\{[^}]*min-width:\s*36px !important;[^}]*min-height:\s*36px !important;/s,
      );
      expect(coarseBlock).toMatch(/\.cc-wf-fallback-del::after\s*\{[^}]*inset:\s*-6px;/s);

      // Hover rules gated behind @media (hover: hover)
      for (const hoverSel of [
        '.cc-kanban-card:hover',
        '.v4-kanban-summary-pill:hover',
        '.cc-wf-fallback-del:hover',
        '.cc-wf-scenario-card:hover',
        '.cc-wf-mode-card:hover',
      ]) {
        const escaped = hoverSel.replace('.', '\\.');
        expect(css).toMatch(new RegExp(`@media \\(hover: hover\\)\\s*\\{\\s*${escaped}`, 's'));
      }
    });
  });
});
