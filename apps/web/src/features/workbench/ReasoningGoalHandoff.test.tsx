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
  });

  it('exposes /goal inline editor, /handoff authoritative skill with argumentHint, and /switch workbench action in Composer', async () => {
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

    const onSaveGoal = vi.fn().mockResolvedValue(undefined);
    const onOpenSwitchStrip = vi.fn();

    function TestComposerHost() {
      const [prompt, setPrompt] = useState('/');
      const [chips, setChips] = useState<Array<{ id: string; kind: 'skill'; label: string; value: string }>>([]);
      const [goal, setGoal] = useState('');
      return (
        <Composer
          composerMode="task"
          threadKey="task:t-1"
          activeTask={{
            id: 't-1',
            projectId: 'p-1',
            hostId: 'h-1',
            title: 'Demo Task',
            description: goal,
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
            version: '0.5.0',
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
          sessionGoal={goal}
          onSaveGoal={async (nextGoal, opts) => {
            await onSaveGoal(nextGoal, opts);
            setGoal(nextGoal);
          }}
          onSubmit={async () => true}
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

    // `/` popover must list /goal, /switch, and global_skill /handoff (with argumentHint)
    const popoverText = container.querySelector('.cc-composer-popover')?.textContent ?? '';
    expect(popoverText).toContain('/goal');
    expect(popoverText).toContain('/switch');
    expect(popoverText).toContain('/handoff');
    expect(popoverText).toContain('What will the next session be used for?');

    // Clicking /switch opens switch strip (not /handoff)
    const switchBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-popover-row')).find((b) =>
      b.textContent?.includes('/switch'),
    );
    expect(switchBtn).toBeTruthy();
    await act(async () => {
      switchBtn!.click();
    });
    expect(onOpenSwitchStrip).toHaveBeenCalledTimes(1);

    // Typing `/` again reopens popover and clicking /goal opens inline goal editor panel
    const composerTa = container.querySelector<HTMLTextAreaElement>('.cc-composer-input');
    expect(composerTa).toBeTruthy();
    await act(async () => {
      setNativeValue(composerTa!, '/');
    });
    const goalBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-popover-row')).find((b) =>
      b.textContent?.includes('/goal'),
    );
    expect(goalBtn).toBeTruthy();
    await act(async () => {
      goalBtn!.click();
    });

    const goalTextarea = container.querySelector<HTMLTextAreaElement>('.v3-goal-textarea');
    expect(goalTextarea).toBeTruthy();
    await act(async () => {
      setNativeValue(goalTextarea!, '完成全部测试并通过构建');
    });
    const saveBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.v3-goal-editor-actions button')).find(
      (b) => b.textContent?.includes('保存目标'),
    );
    expect(saveBtn).toBeTruthy();
    await act(async () => {
      saveBtn!.click();
    });
    expect(onSaveGoal).toHaveBeenCalledWith('完成全部测试并通过构建', { enableWatchdog: false });

    // Goal strip is immediately visible above composer after saving
    expect(container.querySelector('.v3-goal-strip')?.textContent).toContain('完成全部测试并通过构建');

    // Submitting `/goal <text>` directly via Enter persists goal without sending chat message
    await act(async () => {
      setNativeValue(composerTa!, '/goal 直接保存的新目标');
    });
    await act(async () => {
      composerTa!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(onSaveGoal).toHaveBeenLastCalledWith('直接保存的新目标', { enableWatchdog: false });
    expect(container.querySelector('.v3-goal-strip')?.textContent).toContain('直接保存的新目标');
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
