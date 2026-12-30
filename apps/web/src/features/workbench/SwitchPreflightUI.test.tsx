// @vitest-environment jsdom
import { act, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tasksApi, type HostItem, type ProjectItem, type StoredHarnessCatalogItem, type TaskDetailResponse, type TaskItem } from '../../lib/api';
import { Composer, type ComposerHandle } from './Composer';
import {
  buildTimelineBlocks,
  parseLegacySyntheticHandoffUserText,
  stripMarkdownForPreview,
} from './ConversationTimeline';
import { PreparedHandoffBanner, StagedSwitchBanner, SwitchPreflightModal } from './SwitchPreflightUI';
import { WorkbenchPage } from './WorkbenchPage';

describe('Cross-harness standby banner, pre-flight modal, and timeline switch dividers', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('renders StagedSwitchBanner concisely without leaking Worktree, Handoff, MCP bridge, or Skill mirror details', () => {
    const onResumeNow = vi.fn();
    const onCancel = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <StagedSwitchBanner
          fromHarness="codex"
          targetHarness="antigravity"
          targetModel="gemini-4-neon"
          bridgeMcpNames={['tuilan_db']}
          bridgeSkillSlugs={['tuilan-recall']}
          handoffSource="auto_snapshot"
          willResumeNativeThread={false}
          onResumeNow={onResumeNow}
          onCancel={onCancel}
        />,
      );
    });

    expect(container.textContent).toContain('已切换至 Antigravity · gemini-4-neon');
    expect(container.textContent).not.toContain('Worktree');
    expect(container.textContent).not.toContain('Handoff');
    expect(container.textContent).not.toContain('桥接 MCP');
    expect(container.textContent).not.toContain('镜像 Skill');

    const resumeBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('继续执行'),
    );
    const restoreBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('取消切换'),
    );
    expect(resumeBtn).toBeTruthy();
    expect(restoreBtn).toBeTruthy();
    act(() => {
      resumeBtn!.click();
      restoreBtn!.click();
    });
    expect(onResumeNow).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(1);

    // Paused-from-running + explicit /handoff variant remains concise as well
    act(() => {
      root.render(
        <StagedSwitchBanner
          fromHarness="codex"
          targetHarness="claude"
          targetModel="opus"
          bridgeMcpNames={[]}
          bridgeSkillSlugs={[]}
          handoffSource="explicit_skill"
          wasPausedFromRunning={true}
          onResumeNow={onResumeNow}
          onCancel={onCancel}
        />,
      );
    });
    expect(container.textContent).toContain('已切换至 Claude Code · opus');
    expect(container.textContent).not.toContain('开启干净新会话');

    // PreparedHandoffBanner after explicit /handoff hides internal temp file paths
    const onOpenSwitcher = vi.fn();
    act(() => {
      root.render(
        <PreparedHandoffBanner
          fromHarness="codex"
          focusArgs="补全鉴权单测"
          tempPath="/tmp/cc-agent-handoffs/t-1-handoff.md"
          onOpenSwitcher={onOpenSwitcher}
        />,
      );
    });
    expect(container.textContent).toContain('/handoff 交接单已就绪');
    expect(container.textContent).toContain('补全鉴权单测');
    expect(container.innerHTML).not.toContain('/tmp/cc-agent-handoffs');
    const switchBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('选择模型继续'),
    );
    expect(switchBtn).toBeTruthy();
    act(() => {
      switchBtn!.click();
    });
    expect(onOpenSwitcher).toHaveBeenCalledTimes(1);
  });

  it('renders SwitchPreflightModal warnings, compatible alternative, and icon close button', () => {
    const onConfirmProceed = vi.fn();
    const onSelectAlternative = vi.fn();
    const onClose = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <SwitchPreflightModal
          actionLabel="仍切换至待命"
          onConfirmProceed={onConfirmProceed}
          onSelectAlternative={onSelectAlternative}
          onClose={onClose}
          preflight={{
            status: 'needs_confirmation',
            sourceHarness: 'codex',
            targetHarness: 'antigravity',
            hostSupportsBridge: true,
            detectedDependencies: { usedMcpServers: ['tuilan_db'], usedSkills: ['tuilan-recall'] },
            autoBridgeMcps: ['tuilan_db'],
            autoBridgeSkills: ['tuilan-recall'],
            ruleFilesToAnchor: ['AGENTS.md'],
            warnings: [
              {
                kind: 'non_portable_plugin',
                name: 'codex-hook',
                message: '原引擎 codex 启用的专属插件「codex-hook」不可跨引擎迁移',
              },
            ],
            recommendedAlternatives: [
              {
                harness: 'droid',
                model: 'claude-opus-5-5',
                effort: 'high',
                remainingPercent: 85,
                warningCount: 0,
                autoBridgeCount: 1,
                compatible: true,
              },
            ],
          }}
        />,
      );
    });

    expect(container.textContent).toContain('发现 1 项无法自动迁移的环境差异');
    expect(container.textContent).toContain('codex-hook');
    expect(container.textContent).toContain('改选 Droid (剩余 85%)');

    const closeBtn = container.querySelector('button[aria-label="关闭"]');
    expect(closeBtn).toBeTruthy();
    expect(closeBtn?.textContent?.trim()).toBe(''); // Icon-only close button

    const altBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('改选 Droid'),
    );
    act(() => {
      altBtn!.click();
    });
    expect(onSelectAlternative).toHaveBeenCalledWith(expect.objectContaining({ harness: 'droid' }));
  });

  it('suppresses executor_staged and executor_switched plumbing events from timeline dividers', () => {
    const blocks = buildTimelineBlocks({
      harness: 'codex',
      liveEvents: [
        {
          id: 'sev_1',
          seq: -100,
          sessionId: 'ses_1',
          eventType: 'status',
          payload: {
            kind: 'executor_staged',
            fromHarness: 'codex',
            toHarness: 'antigravity',
            model: 'gemini-4-neon',
            bridgedMcps: ['tuilan_db'],
            bridgedSkills: ['tuilan-recall'],
            willResumeNativeThread: false,
          },
          createdAt: '2026-12-18T00:00:00Z',
        },
        {
          id: 'sev_2',
          seq: -50,
          sessionId: 'ses_2',
          eventType: 'status',
          payload: {
            kind: 'executor_switched',
            fromHarness: 'antigravity',
            toHarness: 'codex',
            model: 'gpt-6.2-sol',
            handoffMode: 'delta_since_target_last_seen',
            offlineChangedFilesCount: 2,
            bridgedMcps: [],
            bridgedSkills: [],
          },
          createdAt: '2026-12-18T00:01:00Z',
        },
      ],
    });

    const dividers = blocks.filter((b) => b.type === 'divider');
    expect(dividers).toHaveLength(0);
  });

  it('renders host_interrupted status events as visible timeline dividers', () => {
    const blocks = buildTimelineBlocks({
      harness: 'antigravity',
      liveEvents: [
        {
          id: 'sev_host_restart',
          seq: -200,
          sessionId: 'ses_1',
          eventType: 'status',
          payload: {
            kind: 'host_interrupted',
            reason: 'host_process_restarted',
            text: '宿主机 cc-host 已重启，本轮执行已中断；发送任意消息可继续恢复',
          },
          createdAt: '2026-12-19T02:11:30Z',
        },
        {
          id: 'sev_host_offline',
          seq: -100,
          sessionId: 'ses_2',
          eventType: 'status',
          payload: {
            kind: 'host_interrupted',
            reason: 'host_offline',
          },
          createdAt: '2026-12-19T02:12:00Z',
        },
      ],
    });

    const dividers = blocks.filter((b) => b.type === 'divider');
    expect(dividers).toHaveLength(2);
    expect(dividers[0].type === 'divider' && dividers[0].label).toContain('cc-host 已重启');
    expect(dividers[1].type === 'divider' && dividers[1].label).toContain('宿主机离线断连');
  });

  it('renders directory_occupied modal actions (interrupt conflicting vs fork to independent worktree) with icon-only close', () => {
    const onConfirmProceed = vi.fn();
    const onForkToWorktree = vi.fn();
    const onClose = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <SwitchPreflightModal
          actionLabel="仍切换至待命"
          onConfirmProceed={onConfirmProceed}
          onForkToWorktree={onForkToWorktree}
          onSelectAlternative={vi.fn()}
          onClose={onClose}
          preflight={{
            status: 'needs_confirmation',
            sourceHarness: 'codex',
            targetHarness: 'antigravity',
            hostSupportsBridge: true,
            detectedDependencies: { usedMcpServers: [], usedSkills: [] },
            autoBridgeMcps: [],
            autoBridgeSkills: [],
            ruleFilesToAnchor: [],
            conflictingTasks: [{ taskId: 'tsk_busy', title: '并发任务A', harness: 'codex' }],
            warnings: [
              {
                kind: 'directory_occupied',
                name: 'tsk_busy',
                message: '当前工作目录正被另一运行中会话「并发任务A」(codex) 写入占用，并发运行可能引发代码覆盖冲突',
              },
            ],
            recommendedAlternatives: [],
          }}
        />,
      );
    });

    expect(container.textContent).toContain('并发任务A');
    const closeBtn = container.querySelector('button[aria-label="关闭"]');
    expect(closeBtn).toBeTruthy();
    expect(closeBtn?.textContent?.trim()).toBe('');

    const interruptBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('中断占用会话并继续'),
    );
    const forkBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('分叉到独立 Worktree 继续'),
    );
    expect(interruptBtn).toBeTruthy();
    expect(forkBtn).toBeTruthy();

    act(() => {
      forkBtn!.click();
    });
    expect(onForkToWorktree).toHaveBeenCalledTimes(1);

    act(() => {
      interruptBtn!.click();
    });
    expect(onConfirmProceed).toHaveBeenCalledTimes(1);
  });

  it('Composer ModelPicker immediately invokes onImmediateSwitchHarness when idle and guards running turns', async () => {
    const baseModelCatalogs = [
      {
        hostId: 'host_1',
        harness: 'codex' as const,
        installed: true,
        authenticated: true,
        source: 'live_rpc' as const,
        defaultModel: 'gpt-6.2-sol',
        defaultEffort: 'xhigh',
        models: [
          {
            id: 'gpt-6.2-sol',
            displayName: 'GPT-6.2 Sol',
            efforts: ['low', 'medium', 'high', 'xhigh'],
            defaultEffort: 'xhigh',
            isDefault: true,
          },
        ],
        probedAt: '2026-12-18T00:00:00Z',
        updatedAt: '2026-12-18T00:00:00Z',
      },
      {
        hostId: 'host_1',
        harness: 'antigravity' as const,
        installed: true,
        authenticated: true,
        source: 'live_rpc' as const,
        defaultModel: 'gemini-4-neon',
        defaultEffort: 'high',
        models: [
          {
            id: 'gemini-4-neon',
            displayName: 'Gemini 4 Neon',
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'high',
            isDefault: true,
          },
        ],
        probedAt: '2026-12-18T00:00:00Z',
        updatedAt: '2026-12-18T00:00:00Z',
      },
    ];
    const activeHost = {
      id: 'host_1',
      name: 'WIN-TEST',
      os: 'windows',
      arch: 'amd64',
      version: '0.4.14',
      online: true,
      lastSeenAt: '2026-12-18T00:00:00Z',
      lastAckSeq: 1,
      metrics: {},
      clis: [],
      cloneRoot: null,
      revokedAt: null,
      createdAt: '2026-12-18T00:00:00Z',
    };

    // 1. Idle external session: selecting Antigravity directly triggers onImmediateSwitchHarness (no legacy 立即无指令切换 strip)
    const onImmediateSwitchExternal = vi.fn().mockResolvedValue(undefined);
    const refExternal = createRef<ComposerHandle>();
    const container1 = document.createElement('div');
    document.body.appendChild(container1);
    const root1 = createRoot(container1);

    act(() => {
      root1.render(
        <Composer
          ref={refExternal}
          composerMode="external"
          threadKey="ext:codex_1"
          activeTask={null}
          activeTaskPriorHarnesses={[]}
          activeHost={activeHost}
          activeProjectId={null}
          modelCatalogs={baseModelCatalogs}
          currentHarness="codex"
          currentChannelId={null}
          currentModel="gpt-6.2-sol"
          currentEffort="xhigh"
          currentPerm="auto_in_worktree"
          draftMode="worktree"
          onChangeDraftHarness={vi.fn()}
          onChangeModel={vi.fn()}
          onChangeEffort={vi.fn()}
          onChangePerm={vi.fn()}
          onChangeDraftMode={vi.fn()}
          prompt=""
          onChangePrompt={vi.fn()}
          chips={[]}
          onChangeChips={vi.fn()}
          attachments={[]}
          onChangeAttachments={vi.fn()}
          queueItems={[]}
          onDeleteQueueItem={vi.fn().mockResolvedValue(undefined)}
          onPromoteQueueItem={vi.fn().mockResolvedValue(undefined)}
          onResumeQueue={vi.fn().mockResolvedValue(undefined)}
          workspaceFiles={[]}
          recentTasks={[]}
          busy={false}
          canCreateNew={false}
          onSubmit={vi.fn().mockResolvedValue(undefined)}
          onImmediateSwitchHarness={onImmediateSwitchExternal}
          onInterrupt={vi.fn().mockResolvedValue(undefined)}
          onOpenDiff={vi.fn()}
          onOpenSwitchStrip={vi.fn()}
          onZoomImage={vi.fn()}
          onError={vi.fn()}
          onNotice={vi.fn()}
        />,
      );
    });

    act(() => {
      refExternal.current?.openModelPicker();
    });
    const antiTab1 = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Antigravity'),
    );
    expect(antiTab1).toBeTruthy();
    act(() => {
      antiTab1!.click();
    });
    const neonOption1 = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('gemini-4-neon'),
    );
    expect(neonOption1).toBeTruthy();
    act(() => {
      neonOption1!.click();
    });

    expect(onImmediateSwitchExternal).toHaveBeenCalledTimes(1);
    expect(onImmediateSwitchExternal).toHaveBeenCalledWith('antigravity', 'gemini-4-neon', 'high', null);
    expect(container1.textContent).not.toContain('立即无指令切换');

    act(() => {
      root1.unmount();
    });
    container1.remove();

    // 2. Running task session: selecting Antigravity guards the active turn and shows interrupt-and-resume action
    const onImmediateSwitchRunning = vi.fn().mockResolvedValue(undefined);
    const onImmediateResumeRunning = vi.fn().mockResolvedValue(undefined);
    const refRunning = createRef<ComposerHandle>();
    const container2 = document.createElement('div');
    document.body.appendChild(container2);
    const root2 = createRoot(container2);

    const runningTask = {
      id: 'tsk_running_1',
      projectId: 'prj_1',
      hostId: 'host_1',
      title: 'Running Codex Task',
      description: 'Still streaming',
      status: 'running' as const,
      mode: 'worktree' as const,
      branchName: 'feat/test',
      worktreePath: '/tmp/wt',
      baseBranch: 'main',
      harness: 'codex' as const,
      channelId: null,
      model: 'gpt-6.2-sol',
      effort: 'xhigh',
      permissionLevel: 'auto_in_worktree' as const,
      queueOrder: 0,
      queuedOffline: false,
      createdAt: '2026-12-18T00:00:00Z',
      updatedAt: '2026-12-18T00:00:00Z',
    };

    act(() => {
      root2.render(
        <Composer
          ref={refRunning}
          composerMode="task"
          threadKey="task:tsk_running_1"
          activeTask={runningTask}
          activeTaskPriorHarnesses={[]}
          activeHost={activeHost}
          activeProjectId="prj_1"
          modelCatalogs={baseModelCatalogs}
          currentHarness="codex"
          currentChannelId={null}
          currentModel="gpt-6.2-sol"
          currentEffort="xhigh"
          currentPerm="auto_in_worktree"
          draftMode="worktree"
          onChangeDraftHarness={vi.fn()}
          onChangeModel={vi.fn()}
          onChangeEffort={vi.fn()}
          onChangePerm={vi.fn()}
          onChangeDraftMode={vi.fn()}
          prompt=""
          onChangePrompt={vi.fn()}
          chips={[]}
          onChangeChips={vi.fn()}
          attachments={[]}
          onChangeAttachments={vi.fn()}
          queueItems={[]}
          onDeleteQueueItem={vi.fn().mockResolvedValue(undefined)}
          onPromoteQueueItem={vi.fn().mockResolvedValue(undefined)}
          onResumeQueue={vi.fn().mockResolvedValue(undefined)}
          workspaceFiles={[]}
          recentTasks={[runningTask]}
          busy={false}
          canCreateNew={false}
          onSubmit={vi.fn().mockResolvedValue(undefined)}
          onImmediateSwitchHarness={onImmediateSwitchRunning}
          onImmediateResumeHarness={onImmediateResumeRunning}
          onInterrupt={vi.fn().mockResolvedValue(undefined)}
          onOpenDiff={vi.fn()}
          onOpenSwitchStrip={vi.fn()}
          onZoomImage={vi.fn()}
          onError={vi.fn()}
          onNotice={vi.fn()}
        />,
      );
    });

    act(() => {
      refRunning.current?.openModelPicker();
    });
    const antiTab2 = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Antigravity'),
    );
    expect(antiTab2).toBeTruthy();
    act(() => {
      antiTab2!.click();
    });
    const neonOption2 = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('gemini-4-neon'),
    );
    expect(neonOption2).toBeTruthy();
    act(() => {
      neonOption2!.click();
    });

    // Unified Switch (1.A): selecting another harness while running immediately invokes
    // server-side interrupt + handoff + standby instead of creating a local-only pendingHarness banner.
    expect(onImmediateSwitchRunning).toHaveBeenCalledTimes(1);
    expect(onImmediateSwitchRunning).toHaveBeenCalledWith('antigravity', 'gemini-4-neon', 'high', null);
    expect(onImmediateResumeRunning).not.toHaveBeenCalled();
    expect(container2.textContent).not.toContain('当前回合仍在运行');

    act(() => {
      root2.unmount();
    });
    container2.remove();
  });

  it('collapses legacy synthetic cross-harness handoff user prompts into clean dividers and strips markdown in rail previews', () => {
    const pureHandoff =
      '你正在接手会话 t-d1694dd2（由 antigravity 切换至 codex · 结构化账本 + 动态交接（账本约 1557 tokens））。请先阅读结构化进度账本 `.agents/task/ledger.md` 掌握全局进度，并继续处理：推栏全量召回｜总控｜63 项';
    const parsedPure = parseLegacySyntheticHandoffUserText(pureHandoff);
    expect(parsedPure).toEqual({
      isSyntheticHandoff: true,
      fromHarness: 'antigravity',
      toHarness: 'codex',
      actualUserPrompt: null,
    });

    const followUpHandoff =
      '你正在接手本地历史会话 t-d1694dd2（原引擎 codex 切换至 antigravity · 结构化账本 + 动态交接）。请先阅读 `.agents/task/ledger.md`，并直接执行用户的最新指令：\n\n请继续推荐目标';
    const parsedFollowUp = parseLegacySyntheticHandoffUserText(followUpHandoff);
    expect(parsedFollowUp).toEqual({
      isSyntheticHandoff: true,
      fromHarness: 'codex',
      toHarness: 'antigravity',
      actualUserPrompt: '请继续推荐目标',
    });

    const blocks = buildTimelineBlocks({
      harness: 'antigravity',
      liveEvents: [
        {
          id: 'u_pure',
          seq: -10,
          sessionId: 's1',
          eventType: 'message',
          payload: { role: 'user', text: pureHandoff },
          createdAt: '2026-12-18T00:00:15Z',
        },
        {
          id: 'u_follow',
          seq: -9,
          sessionId: 's2',
          eventType: 'message',
          payload: { role: 'user', text: followUpHandoff },
          createdAt: '2026-12-18T00:01:15Z',
        },
      ],
    });

    const userBubbles = blocks.filter((b) => b.type === 'message' && b.role === 'user');
    expect(userBubbles).toHaveLength(1);
    expect(userBubbles[0]!.type === 'message' && userBubbles[0]!.text).toBe('请继续推荐目标');
    const dividers = blocks.filter((b) => b.type === 'divider');
    expect(dividers.length).toBeGreaterThanOrEqual(1);
    expect(dividers[0]!.type === 'divider' && dividers[0]!.label).toContain('antigravity 切换至 codex');

    expect(
      stripMarkdownForPreview('已完成对账，写入 [ledger.md](file:///E:/githome/tuilan/.agents/task/ledger.md#L44-L52) **保留区**'),
    ).toBe('已完成对账，写入 ledger.md 保留区');
  });

  it('shows immediate spinner & waking label while resuming and inline error + fresh-thread button on failure', () => {
    const onResumeNow = vi.fn();
    const onForceFreshResume = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    // 1. Active resuming state shows spinner + live waking text
    act(() => {
      root.render(
        <StagedSwitchBanner
          fromHarness="droid"
          targetHarness="codex"
          targetModel="gpt-6.1-sol"
          bridgeMcpNames={[]}
          bridgeSkillSlugs={[]}
          willResumeNativeThread={true}
          resuming={true}
          onResumeNow={onResumeNow}
          onForceFreshResume={onForceFreshResume}
        />,
      );
    });
    expect(container.textContent).toContain('正在切换至 Codex · gpt-6.1-sol 并继续…');
    expect(container.textContent).not.toContain('Worktree');
    expect(container.textContent).not.toContain('Handoff');
    expect(container.querySelector('.v3-spinner')).toBeTruthy();
    const busyBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('正在继续执行…'),
    );
    expect(busyBtn?.disabled).toBe(true);

    // 2. Failure state surfaces inline alert + retry & fresh-thread recovery action
    act(() => {
      root.render(
        <StagedSwitchBanner
          fromHarness="droid"
          targetHarness="codex"
          targetModel="gpt-6.1-sol"
          bridgeMcpNames={[]}
          bridgeSkillSlugs={[]}
          willResumeNativeThread={true}
          resuming={false}
          resumeError="codex thread start/resume: timeout waiting for thread/fork"
          onResumeNow={onResumeNow}
          onForceFreshResume={onForceFreshResume}
        />,
      );
    });
    expect(container.textContent).toContain('切换启动失败：codex thread start/resume: timeout waiting for thread/fork');
    const freshBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重新启动并继续'),
    );
    expect(freshBtn).toBeTruthy();
    act(() => {
      freshBtn!.click();
    });
    expect(onForceFreshResume).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
  });

  it('suppresses transient willRetry=true Codex reconnect events and formats nested error objects cleanly', () => {
    const blocks = buildTimelineBlocks({
      harness: 'codex',
      liveEvents: [
        {
          id: 'ev_retry_1',
          seq: 1,
          sessionId: 's1',
          eventType: 'error',
          payload: {
            error: {
              message: 'Reconnecting... 2/5',
              codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 404 } },
            },
            willRetry: true,
          },
          createdAt: '2026-12-18T10:51:10Z',
        },
        {
          id: 'ev_terminal_1',
          seq: 2,
          sessionId: 's1',
          eventType: 'error',
          payload: {
            error: {
              message: 'Upstream gateway rejected request',
              additionalDetails: 'HTTP 502 Bad Gateway',
            },
            willRetry: false,
          },
          createdAt: '2026-12-18T10:51:20Z',
        },
      ],
    });
    const errorBlocks = blocks.filter((b) => b.type === 'error');
    expect(errorBlocks).toHaveLength(1);
    expect(errorBlocks[0]!.type === 'error' && errorBlocks[0]!.text).toBe(
      'Upstream gateway rejected request (HTTP 502 Bad Gateway)',
    );
  });

  it('WorkbenchPage seamless in-session switch: auto-continues running/interrupted tasks without modal or standby banner, and hides standby clutter when idle', async () => {
    const NOW = '2026-12-30T10:00:00.000Z';
    const host: HostItem = {
      id: 'hst_1',
      name: 'MAC-HOST',
      os: 'darwin',
      arch: 'arm64',
      version: '0.4.40',
      online: true,
      lastSeenAt: NOW,
      lastAckSeq: 1,
      metrics: {},
      clis: [
        { kind: 'codex', installed: true, version: '0.171.0' },
        { kind: 'antigravity', installed: true, version: '1.0.0' },
      ],
      cloneRoot: '/tmp',
      revokedAt: null,
      createdAt: NOW,
    };
    const project: ProjectItem = {
      id: 'prj_1',
      hostId: 'hst_1',
      name: 'CC-AGENT',
      repoPath: '/Users/gordon/githome/CC-AGENT',
      defaultBranch: 'main',
      safeCommands: [],
      maxConcurrentTasks: null,
      createdAt: NOW,
    };
    const catalogs: StoredHarnessCatalogItem[] = [
      {
        hostId: 'hst_1',
        harness: 'codex',
        installed: true,
        authenticated: true,
        source: 'live_rpc',
        defaultModel: 'gpt-6.2-sol',
        defaultEffort: 'xhigh',
        models: [
          { id: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', efforts: ['high', 'xhigh'], defaultEffort: 'xhigh', isDefault: true },
          { id: 'gpt-6.2-astra', displayName: 'GPT-6.2 Astra', efforts: ['high', 'xhigh'], defaultEffort: 'xhigh' },
        ],
        probedAt: NOW,
        updatedAt: NOW,
      },
      {
        hostId: 'hst_1',
        harness: 'antigravity',
        installed: true,
        authenticated: true,
        source: 'live_rpc',
        defaultModel: 'gemini-4-neon',
        defaultEffort: 'high',
        models: [
          { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['medium', 'high'], defaultEffort: 'high', isDefault: true },
        ],
        probedAt: NOW,
        updatedAt: NOW,
      },
    ];

    // Preflight returns non-blocking plugin warnings + auto-bridges: MUST NOT pop SwitchPreflightModal!
    vi.spyOn(tasksApi, 'switchPreflight').mockResolvedValue({
      status: 'needs_confirmation',
      sourceHarness: 'codex',
      targetHarness: 'antigravity',
      hostSupportsBridge: true,
      detectedDependencies: { usedMcpServers: ['tuilan_db'], usedSkills: ['tdd'] },
      autoBridgeMcps: ['tuilan_db'],
      autoBridgeSkills: ['tdd'],
      ruleFilesToAnchor: ['AGENTS.md'],
      warnings: [
        {
          kind: 'non_portable_plugin',
          name: 'codex-plugin',
          message: '原引擎 codex 启用的专属插件不可跨引擎迁移',
        },
      ],
      recommendedAlternatives: [],
    });
    const switchExecSpy = vi.spyOn(tasksApi, 'switchExecutor').mockResolvedValue({
      ok: true,
      sessionId: 'ses_new',
    } as never);

    const runningTask: TaskItem = {
      id: 'tsk_seamless_1',
      projectId: 'prj_1',
      hostId: 'hst_1',
      title: '重构支付流程',
      description: '完成支付校验与单测',
      status: 'running',
      mode: 'worktree',
      branchName: 'agent/tsk_seamless_1',
      worktreePath: '/tmp/wt-seamless',
      baseBranch: 'main',
      harness: 'codex',
      channelId: null,
      model: 'gpt-6.2-sol',
      effort: 'xhigh',
      permissionLevel: 'auto_in_worktree',
      queueOrder: 0,
      queuedOffline: false,
      createdAt: NOW,
      updatedAt: NOW,
    };

    const runningDetail: TaskDetailResponse = {
      task: runningTask,
      sessions: [
        {
          id: 'ses_1',
          harness: 'codex',
          role: null,
          channelId: null,
          model: 'gpt-6.2-sol',
          effort: 'xhigh',
          status: 'running',
          externalThreadId: 'th_codex_1',
          parentSessionId: null,
          handoffSummary: null,
          startedAt: NOW,
          endedAt: null,
        },
      ],
      events: [
        {
          id: 'ev_u1',
          seq: 1,
          sessionId: 'ses_1',
          eventType: 'message',
          payload: { role: 'user', text: '继续完成支付校验并补齐测试' },
          createdAt: NOW,
        },
      ],
      approvals: [],
      artifacts: [],
      comments: [],
      switches: [
        {
          id: 'sw_old',
          fromHarness: 'antigravity',
          toHarness: 'codex',
          reason: '历史切换',
          handoffMarkdown: '',
          createdAt: NOW,
        },
      ],
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <WorkbenchPage
          selection={{ kind: 'task', id: 'tsk_seamless_1' }}
          detail={runningDetail}
          detailLoading={false}
          hosts={[host]}
          projects={[project]}
          tasks={[runningTask]}
          externalSessions={[]}
          modelCatalogs={catalogs}
          modelChannels={[]}
          selectedHostId="hst_1"
          ws={null}
          theme="light"
          onSelectHost={() => {}}
          onSelectSession={() => {}}
          onRefreshWorkspace={async () => {}}
          onRefreshDetail={async () => {}}
          onDecideApproval={async () => {}}
          onTakeoverExternal={async () => {}}
          onTaskCreated={() => {}}
          onOpenDiffReview={() => {}}
          onOpenNewTask={() => {}}
        />,
      );
      await Promise.resolve();
    });

    // 1. Cross-harness model switch while running -> bypasses preflight modal & immediately calls switchExecutor with resume_interrupted
    const trigger = container.querySelector<HTMLButtonElement>('.v3-model-picker-trigger')!;
    expect(trigger).toBeTruthy();
    await act(async () => {
      trigger.click();
    });
    const antiTab = Array.from(document.querySelectorAll<HTMLButtonElement>('.v3-model-rail-btn')).find(
      (b) => b.textContent?.includes('Antigravity'),
    )!;
    await act(async () => {
      antiTab.click();
    });
    const neonOpt = Array.from(document.querySelectorAll<HTMLButtonElement>('.v3-model-list [role="option"]')).find(
      (b) => b.textContent?.includes('gemini-4-neon') || b.textContent?.includes('Gemini 4 Neon'),
    )!;
    await act(async () => {
      neonOpt.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.querySelector('.v3-switch-preflight-backdrop')).toBeNull();
    expect(switchExecSpy).toHaveBeenCalledWith(
      'tsk_seamless_1',
      expect.objectContaining({
        targetHarness: 'antigravity',
        targetModel: 'gemini-4-neon',
        executionMode: 'resume_interrupted',
        bridgeMcpNames: ['tuilan_db'],
        bridgeSkillSlugs: ['tdd'],
      }),
    );

    // 2. Same-harness model switch while running -> hot-resumes native thread (`forceFreshSession: false`) immediately
    switchExecSpy.mockClear();
    await act(async () => {
      trigger.click();
    });
    const codexTab = Array.from(document.querySelectorAll<HTMLButtonElement>('.v3-model-rail-btn')).find(
      (b) => b.textContent?.includes('Codex'),
    )!;
    await act(async () => {
      codexTab.click();
    });
    const astraOpt = Array.from(document.querySelectorAll<HTMLButtonElement>('.v3-model-list [role="option"]')).find(
      (b) => b.textContent?.includes('gpt-6.2-astra') || b.textContent?.includes('GPT-6.2 Astra'),
    )!;
    await act(async () => {
      astraOpt.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(switchExecSpy).toHaveBeenCalledWith(
      'tsk_seamless_1',
      expect.objectContaining({
        targetHarness: 'codex',
        targetModel: 'gpt-6.2-astra',
        executionMode: 'resume_interrupted',
        forceFreshSession: false,
      }),
    );

    // 3. Idle task with stagedSwitch -> renders ZERO StagedSwitchBanner, ZERO timeline switch banner, ZERO Worktree/Handoff placeholder
    const idleStagedTask: TaskItem = {
      ...runningTask,
      status: 'review',
      harness: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'high',
      stagedSwitch: {
        fromHarness: 'codex',
        fromChannelId: null,
        fromModel: 'gpt-6.2-sol',
        fromEffort: 'xhigh',
        targetHarness: 'antigravity',
        targetChannelId: null,
        targetModel: 'gemini-4-neon',
        targetEffort: 'high',
        collaborationMode: 'default',
        bridgeMcpNames: ['tuilan_db'],
        bridgeSkillSlugs: ['tdd'],
        handoffSource: 'auto_snapshot',
        stagedAt: NOW,
      },
    };
    await act(async () => {
      root.render(
        <WorkbenchPage
          selection={{ kind: 'task', id: 'tsk_seamless_1' }}
          detail={{
            ...runningDetail,
            task: idleStagedTask,
            sessions: [{ ...runningDetail.sessions[0]!, status: 'completed', endedAt: NOW }],
            events: [
              ...runningDetail.events,
              {
                id: 'ev_a1',
                seq: 2,
                sessionId: 'ses_1',
                eventType: 'message',
                payload: { role: 'assistant', text: '第一阶段已完成。' },
                createdAt: NOW,
              },
            ],
          }}
          detailLoading={false}
          hosts={[host]}
          projects={[project]}
          tasks={[idleStagedTask]}
          externalSessions={[]}
          modelCatalogs={catalogs}
          modelChannels={[]}
          selectedHostId="hst_1"
          ws={null}
          theme="light"
          onSelectHost={() => {}}
          onSelectSession={() => {}}
          onRefreshWorkspace={async () => {}}
          onRefreshDetail={async () => {}}
          onDecideApproval={async () => {}}
          onTakeoverExternal={async () => {}}
          onTaskCreated={() => {}}
          onOpenDiffReview={() => {}}
          onOpenNewTask={() => {}}
        />,
      );
      await Promise.resolve();
    });

    expect(container.querySelector('.cc-staged-switch-banner')).toBeNull();
    expect(container.querySelector('.v3-model-switch-pill')).toBeNull();
    expect(container.textContent).not.toContain('沿用同一 worktree');
    expect(container.textContent).not.toContain('携带当前 Worktree + Handoff');

    act(() => root.unmount());
  });
});
