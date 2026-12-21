import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { AutomationsUsagePage } from '../automations/AutomationsUsagePage';
import {
  automationsApi,
  skillsApi,
  tasksApi,
  usageApi,
  type TaskItem,
} from '../../lib/api';
import { Composer } from './Composer';
import { buildTimelineBlocks, ConversationTimeline } from './ConversationTimeline';
import {
  appendReasoningChunk,
  extractReasoningSummary,
  normalizeReasoningMarkdown,
} from './timeline/reasoningFormat';
import { extractReasoningHeadline } from './timeline/WorkingStatusRow';

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('Thinking Readability, Goal Setting (/goal & Automations Picker) & Authoritative /handoff', () => {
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

  it('tracks latest reasoning phase headline, separates non-delta chunks, and renders structured Markdown with clickable file links', async () => {
    const merged = appendReasoningChunk(
      '**阶段一：调研结构**\n查看 `apps/web/src/App.tsx:12` 的路由。',
      '**阶段二：定位根因**\n- 修复标题提取\n- 支持 Markdown 渲染',
      false,
    );
    expect(merged).toContain('\n\n**阶段二：定位根因**');

    const normalized = normalizeReasoningMarkdown(
      '完成检查。**阶段三：验证修复**运行单测确保通过。',
    );
    expect(normalized).toContain('完成检查。\n\n**阶段三：验证修复**\n运行单测确保通过。');

    const summary = extractReasoningSummary(
      '**阶段一：调研**\n读取文件\n\n**阶段二：实现**\n修改代码\n\n**阶段三：回归验证**\n运行 vitest',
    );
    expect(summary.steps).toEqual(['阶段一：调研', '阶段二：实现', '阶段三：回归验证']);
    expect(summary.latestHeadline).toBe('阶段三：回归验证');
    expect(extractReasoningHeadline('**第一步**\nfoo\n\n**第二步**\nbar')).toBe('第二步');
    expect(extractReasoningSummary('   ').latestHeadline).toBeNull();

    const openedFiles: Array<{ path: string; line?: number }> = [];
    const blocks = buildTimelineBlocks({
      harness: 'codex',
      liveEvents: [
        {
          id: 'r-empty',
          seq: 1,
          sessionId: 's1',
          eventType: 'reasoning',
          payload: { text: '   ' },
          createdAt: '2026-12-21T08:00:00Z',
        },
        {
          id: 'u-1',
          seq: -1,
          sessionId: 's1',
          eventType: 'message',
          payload: { role: 'user', text: '分析问题' },
          createdAt: '2026-12-21T08:00:01Z',
        },
        {
          id: 'r-multi',
          seq: 2,
          sessionId: 's1',
          eventType: 'reasoning',
          payload: { text: merged },
          createdAt: '2026-12-21T08:00:02Z',
        },
      ],
    });

    await act(async () => {
      root.render(
        <ConversationTimeline
          blocks={blocks}
          viewMode="showAll"
          harness="codex"
          emptyText="empty"
          onOpenFilePath={(filePath, line) => openedFiles.push({ path: filePath, line })}
          onZoomImage={() => {}}
        />,
      );
    });

    // Empty reasoning must never display "等待模型响应…"
    expect(container.textContent).not.toContain('等待模型响应…');
    // Multi-phase reasoning row shows step badge and latest headline
    expect(container.textContent).toContain('2 步');
    expect(container.textContent).toContain('阶段二：定位根因');

    const reasoningBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('.v3-reasoning-row'));
    const multiBtn = reasoningBtns.find((b) => b.textContent?.includes('阶段二：定位根因'));
    expect(multiBtn).toBeTruthy();

    await act(async () => {
      multiBtn!.click();
    });

    // Expanded view renders MarkdownContent (not raw <pre> wall) with clickable file ref
    expect(container.querySelector('.v3-reasoning-markdown')).toBeTruthy();
    expect(container.querySelector('.v3-reasoning-steps-flow')).toBeTruthy();
    const fileRefBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-md-file-chip')).find((b) =>
      b.textContent?.includes('apps/web/src/App.tsx'),
    );
    expect(fileRefBtn).toBeTruthy();
    await act(async () => {
      fileRefBtn!.click();
    });
    expect(openedFiles).toEqual([{ path: 'apps/web/src/App.tsx', line: 12 }]);

    // Automated [GOAL_CONTINUE] continuation prompts fold cleanly as compact system rows
    const goalBlocks = buildTimelineBlocks({
      harness: 'codex',
      liveEvents: [
        {
          id: 'gc-1',
          seq: -2,
          sessionId: 's1',
          eventType: 'message',
          payload: {
            role: 'user',
            text: '[GOAL_CONTINUE · 第 2/15 轮] 本轮未达成完工条件（当前验收 1/3），0 延迟自动续跑',
          },
          createdAt: '2026-12-21T08:05:00Z',
        },
      ],
    });
    await act(async () => {
      root.render(
        <ConversationTimeline
          blocks={goalBlocks}
          viewMode="showAll"
          harness="codex"
          emptyText="empty"
          onOpenFilePath={() => {}}
          onZoomImage={() => {}}
        />,
      );
    });
    expect(container.textContent).toContain('🎯 目标自治续跑');
    expect(container.textContent).toContain('本轮未达成完工条件');
  });

  it('supports Goal Mode 2.0 command-as-launch (/goal <objective>), toolbar pill, live HUD controls, /handoff argumentHint, and /switch in Composer', async () => {
    vi.spyOn(skillsApi, 'list').mockResolvedValue({
      items: [
        {
          trigger: '/handoff',
          name: 'handoff',
          description: 'Compact the current conversation into a handoff document for another agent to pick up.',
          source: 'global_skill',
          argumentHint: 'What will the next session be used for?',
          disableModelInvocation: true,
        },
      ],
    });
    vi.spyOn(tasksApi, 'getGoal').mockResolvedValue({
      goal: null,
      suggestedVerifyCommands: ['pnpm test', 'pnpm typecheck'],
    });

    const onSubmit = vi.fn().mockResolvedValue(true);
    const onGoalAction = vi.fn().mockResolvedValue(undefined);
    const onOpenSwitchStrip = vi.fn();

    const activeGoalContract = {
      version: 2 as const,
      status: 'active' as const,
      objective: '完成 Goal Mode 2.0 重构并通过全部测试',
      acceptanceCriteria: [
        { id: 'ac-1', title: '重构 GoalEngine', passes: true, evidence: 'engine.ts passed' },
        { id: 'ac-2', title: '补齐 Web HUD 测试', passes: false },
      ],
      verifyCommand: 'pnpm test',
      completionPromise: 'GOAL_COMPLETE',
      currentIteration: 2,
      maxIterations: 15,
      autoRotateContext: true,
      contextRotatePercent: 75,
      consecutiveNoProgress: 0,
      lastDecisionReason: '本轮未达成完工条件，0 延迟自动续跑第 2/15 轮',
      history: [],
      createdAt: '2026-12-21T00:00:00Z',
      updatedAt: '2026-12-21T00:05:00Z',
    };

    function TestComposerHost({ withActiveGoal }: { withActiveGoal?: boolean }) {
      const [prompt, setPrompt] = useState('/');
      const [chips, setChips] = useState<Array<{ id: string; kind: 'skill'; label: string; value: string }>>([]);
      return (
        <Composer
          composerMode="task"
          threadKey="task:t-1"
          activeTask={{
            id: 't-1',
            projectId: 'p-1',
            hostId: 'h-1',
            title: 'Demo Task',
            description: '',
            status: 'review',
            mode: 'worktree',
            branchName: 'agent/t-1',
            worktreePath: '/repo/.worktrees/t-1',
            baseBranch: 'main',
            harness: 'codex',
            model: 'gpt-5.4',
            effort: 'high',
            permissionLevel: 'auto_in_worktree',
            queueOrder: 0,
            queuedOffline: false,
            watchdogEnabled: false,
            goal: withActiveGoal ? activeGoalContract : null,
            createdAt: '2026-12-21T00:00:00Z',
            updatedAt: '2026-12-21T00:00:00Z',
          }}
          activeHost={{
            id: 'h-1',
            name: 'Mac',
            os: 'darwin',
            arch: 'arm64',
            online: true,
            revokedAt: null,
            lastSeenAt: null,
            lastAckSeq: 0,
            metrics: {},
            cloneRoot: null,
            createdAt: '2026-12-21T00:00:00Z',
            version: '0.4.21',
            clis: [{ kind: 'codex', installed: true, credentialPresent: true }],
          }}
          activeProjectId="p-1"
          activeTaskPriorHarnesses={[]}
          modelCatalogs={[]}
          currentHarness="codex"
          currentModel="gpt-5.4"
          currentEffort="high"
          currentPerm="auto_in_worktree"
          draftMode="worktree"
          onChangeDraftHarness={() => {}}
          onChangeModel={() => {}}
          onChangeEffort={() => {}}
          onChangePerm={() => {}}
          onChangeDraftMode={() => {}}
          prompt={prompt}
          onChangePrompt={setPrompt}
          chips={chips}
          onChangeChips={(next) => {
            setChips((prev) => (typeof next === 'function' ? next(prev) : next) as typeof chips);
          }}
          attachments={[]}
          onChangeAttachments={() => {}}
          queueItems={[]}
          onDeleteQueueItem={async () => {}}
          onPromoteQueueItem={async () => {}}
          onResumeQueue={async () => {}}
          workspaceFiles={[]}
          recentTasks={[]}
          busy={false}
          canCreateNew
          onGoalAction={onGoalAction}
          onSubmit={onSubmit}
          onImmediateSwitchHarness={async () => {}}
          onInterrupt={async () => {}}
          onOpenDiff={() => {}}
          onOpenSwitchStrip={onOpenSwitchStrip}
          onZoomImage={() => {}}
          onError={() => {}}
          onNotice={() => {}}
        />
      );
    }

    await act(async () => {
      root.render(<TestComposerHost />);
    });

    // `/` popover lists /goal, /switch, and /handoff with argumentHint
    const popoverText = container.querySelector('.cc-composer-popover')?.textContent ?? '';
    expect(popoverText).toContain('/goal');
    expect(popoverText).toContain('/switch');
    expect(popoverText).toContain('/handoff');
    expect(popoverText).toContain('What will the next session be used for?');

    // Clicking /switch opens switch strip
    const switchBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-popover-row')).find((b) =>
      b.textContent?.includes('/switch'),
    );
    expect(switchBtn).toBeTruthy();
    await act(async () => {
      switchBtn!.click();
    });
    expect(onOpenSwitchStrip).toHaveBeenCalledTimes(1);

    // Command-as-launch: `/goal <objective>` + Enter dispatches onSubmit with promptOverride & goalOverride (NOT swallowed!)
    const composerTa = container.querySelector<HTMLTextAreaElement>('.cc-composer-input')!;
    await act(async () => {
      setNativeValue(composerTa, '/goal 完成全部测试并通过构建');
    });
    await act(async () => {
      composerTa.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        promptOverride: '完成全部测试并通过构建',
        goalOverride: expect.objectContaining({
          enabled: true,
          objective: '完成全部测试并通过构建',
        }),
      }),
    );

    // Clicking `🎯 目标` toolbar pill toggles Goal Mode ready HUD
    const goalPill = container.querySelector<HTMLButtonElement>('.cc-composer-goal-pill');
    expect(goalPill).toBeTruthy();
    await act(async () => {
      goalPill!.click();
    });
    expect(container.querySelector('.v3-goal-hud')?.textContent).toContain('目标模式已就绪');

    // Active TaskGoalContract renders live HUD (round, AC count, verify chip, pause & verify_now actions)
    await act(async () => {
      root.render(<TestComposerHost withActiveGoal />);
    });
    const hudText = container.querySelector('.v3-goal-hud')?.textContent ?? '';
    expect(hudText).toContain('目标推进中');
    expect(hudText).toContain('第 2/15 轮');
    expect(hudText).toContain('验收 1/2');
    expect(hudText).toContain('pnpm test');

    const pauseBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.v3-goal-hud-actions button')).find(
      (b) => b.textContent?.includes('暂停'),
    );
    expect(pauseBtn).toBeTruthy();
    await act(async () => {
      pauseBtn!.click();
    });
    expect(onGoalAction).toHaveBeenCalledWith({ action: 'pause' });

    const verifyNowBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.v3-goal-hud-actions button')).find(
      (b) => b.textContent?.includes('立即验证'),
    );
    expect(verifyNowBtn).toBeTruthy();
    await act(async () => {
      verifyNowBtn!.click();
    });
    expect(onGoalAction).toHaveBeenCalledWith({ action: 'verify_now' });
  });

  it('lets user pick an existing target session from dropdown in AutomationsUsagePage', async () => {
    vi.spyOn(automationsApi, 'list').mockResolvedValue({ items: [], recentRuns: [] });
    vi.spyOn(usageApi, 'summary').mockResolvedValue({
      disclaimer: 'est',
      totals: { sessions: 0, inputTokens: 0, outputTokens: 0, imageCalls: 0, rateLimits: 0 },
      byHarness: [],
    } as never);
    const createSpy = vi.spyOn(automationsApi, 'create').mockResolvedValue({
      id: 'auto_wd_pick',
      projectId: 'p-1',
      hostId: 'h-1',
      name: '核心任务 · 防停守护',
      cronExpr: '*/3 * * * *',
      timezone: 'Asia/Shanghai',
      mode: 'watchdog_task',
      workflowId: null,
      targetTaskId: 't-picked99',
      prompt: '核查目标',
      harness: 'codex',
      model: 'gpt-5.4',
      effort: 'high',
      offlinePolicy: 'skip',
      enabled: true,
      lastRunAt: null,
      runAt: null,
      maxRuns: null,
      runCount: 0,
    });
    vi.spyOn(tasksApi, 'updateSettings').mockResolvedValue({ ok: true, id: 't-picked99' });

    const mockTasks: TaskItem[] = [
      {
        id: 't-picked99',
        projectId: 'p-1',
        hostId: 'h-1',
        title: '核心任务',
        description: '完成目标',
        status: 'review',
        mode: 'worktree',
        branchName: 'agent/t-picked99',
        worktreePath: '/repo/.worktrees/t-picked99',
        baseBranch: 'main',
        harness: 'codex',
        model: 'gpt-5.4',
        effort: 'high',
        permissionLevel: 'auto_in_worktree',
        queueOrder: 0,
        queuedOffline: false,
        watchdogEnabled: false,
        createdAt: '2026-12-21T00:00:00Z',
        updatedAt: '2026-12-21T02:00:00Z',
      },
    ];

    await act(async () => {
      root.render(
        <AutomationsUsagePage projects={[]} tasks={mockTasks} onOpenTask={() => {}} />,
      );
    });

    // Switch mode to watchdog_task
    const modeSelect = container.querySelector('[aria-label="选择自动化模式"]') as HTMLElement;
    await act(async () => {
      modeSelect.click();
    });
    const wdOpt = Array.from(document.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('防停守护已有会话'),
    ) as HTMLElement;
    await act(async () => {
      wdOpt.click();
    });

    // Pick target session via StudioSelect dropdown
    const taskSelect = container.querySelector('[aria-label="选择目标会话"]') as HTMLElement;
    expect(taskSelect).toBeTruthy();
    await act(async () => {
      taskSelect.click();
    });
    const taskOpt = Array.from(document.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('核心任务'),
    ) as HTMLElement;
    expect(taskOpt).toBeTruthy();
    await act(async () => {
      taskOpt.click();
    });

    const submitBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('创建定时任务'),
    ) as HTMLButtonElement;
    await act(async () => {
      submitBtn.click();
    });

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'watchdog_task',
        targetTaskId: 't-picked99',
      }),
    );
  });
});
