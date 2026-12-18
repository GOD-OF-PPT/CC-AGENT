// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTimelineBlocks } from './ConversationTimeline';
import { StagedSwitchBanner, SwitchPreflightModal } from './SwitchPreflightUI';

describe('Cross-harness standby banner, pre-flight modal, and timeline switch dividers', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('renders StagedSwitchBanner with bridged badges and triggers breakpoint resume', () => {
    const onResumeNow = vi.fn();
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
          willResumeNativeThread={false}
          onResumeNow={onResumeNow}
        />,
      );
    });

    expect(container.textContent).toContain('已切至 Antigravity · gemini-4-neon 待命');
    expect(container.textContent).toContain('桥接 MCP: tuilan_db');
    expect(container.textContent).toContain('镜像 Skill: tuilan-recall');

    const resumeBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('立即从断点继续执行'),
    );
    expect(resumeBtn).toBeTruthy();
    act(() => {
      resumeBtn!.click();
    });
    expect(onResumeNow).toHaveBeenCalledTimes(1);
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
    expect(container.textContent).toContain('改选 Droid (85%)');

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

  it('renders executor_staged and executor_switched status events as clean timeline dividers', () => {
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
    expect(dividers).toHaveLength(2);
    expect(dividers[0].type === 'divider' && dividers[0].label).toContain('自动桥接 MCP ×1, Skill ×1');
    expect(dividers[1].type === 'divider' && dividers[1].label).toContain('原生增量回切 · 磁盘对账 2 文件');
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
});
