import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AutomationsUsagePage,
  formatAutomationRunStatus,
} from '../automations/AutomationsUsagePage';
import { NewTaskModal } from '../tasks/NewTaskModal';
import { automationsApi, tasksApi, teamsApi, usageApi, type HostItem, type ProjectItem } from '../../lib/api';

describe('Watchdog toggle & one-shot countdown UI', () => {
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

  it('passes watchdogEnabled: true from NewTaskModal when toggled on', async () => {
    vi.spyOn(teamsApi, 'list').mockResolvedValue({ items: [] });
    const createSpy = vi.spyOn(tasksApi, 'create').mockResolvedValue({
      id: 't-wd-new',
      projectId: 'prj_1',
      hostId: 'hst_1',
      title: 'Long recall',
      description: 'run 24h',
      status: 'queued',
      mode: 'worktree',
      branchName: null,
      worktreePath: null,
      baseBranch: 'main',
      harness: 'droid',
      model: 'deepseek-v4.1-flash-1017',
      effort: 'max',
      permissionLevel: 'auto_in_worktree',
      queueOrder: 1,
      queuedOffline: false,
      watchdogEnabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const hosts: HostItem[] = [
      {
        id: 'hst_1',
        name: 'WIN-DEV',
        os: 'windows',
        arch: 'amd64',
        online: true,
        revokedAt: null,
        lastSeenAt: null,
        version: '0.5.0',
        clis: [{ kind: 'droid', installed: true, credentialPresent: true }],
      } as HostItem,
    ];
    const projects: ProjectItem[] = [
      {
        id: 'prj_1',
        hostId: 'hst_1',
        name: 'tuilan',
        repoPath: 'E:\\tuilan',
        defaultBranch: 'main',
        safeCommands: [],
      } as unknown as ProjectItem,
    ];

    await act(async () => {
      root.render(
        <NewTaskModal
          open
          hosts={hosts}
          projects={projects}
          defaultHostId="hst_1"
          defaultProjectId="prj_1"
          onClose={() => {}}
          onTaskCreated={() => {}}
        />,
      );
    });

    const checkbox = container.querySelector('.cc-nt-watchdog-toggle input[type="checkbox"]') as HTMLInputElement;
    expect(checkbox).toBeTruthy();
    expect(checkbox.checked).toBe(false);

    await act(async () => {
      checkbox.click();
    });
    expect(checkbox.checked).toBe(true);

    const form = container.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({ watchdogEnabled: true }));
  });

  it('creates a one-shot countdown wake_task schedule from AutomationsUsagePage', async () => {
    vi.spyOn(automationsApi, 'list').mockResolvedValue({ items: [], recentRuns: [] });
    vi.spyOn(usageApi, 'summary').mockResolvedValue({
      disclaimer: 'est',
      totals: { sessions: 0, inputTokens: 0, outputTokens: 0, imageCalls: 0, rateLimits: 0 },
      byHarness: [],
    } as never);
    const createSpy = vi.spyOn(automationsApi, 'create').mockResolvedValue({
      id: 'auto_delay_1',
      projectId: 'prj_1',
      hostId: 'hst_1',
      name: '15 分钟后复查',
      cronExpr: '@once',
      timezone: 'Asia/Shanghai',
      mode: 'wake_task',
      workflowId: null,
      targetTaskId: 't-d1694dd2',
      prompt: '检查进度',
      harness: 'droid',
      model: 'deepseek-v4.1-flash-1017',
      effort: 'max',
      offlinePolicy: 'skip',
      enabled: true,
      lastRunAt: null,
      runAt: new Date(Date.now() + 900_000).toISOString(),
      maxRuns: 1,
      runCount: 0,
    });

    await act(async () => {
      root.render(<AutomationsUsagePage projects={[]} onOpenTask={() => {}} />);
    });

    // Switch mode to wake_task via StudioSelect button
    const modeSelect = container.querySelector('[aria-label="选择自动化模式"]') as HTMLElement;
    await act(async () => {
      modeSelect.click();
    });
    const wakeOpt = Array.from(document.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('定时唤醒已有会话'),
    ) as HTMLElement;
    await act(async () => {
      wakeOpt.click();
    });

    // Switch trigger kind to delay
    const triggerSelect = container.querySelector('[aria-label="选择触发方式"]') as HTMLElement;
    await act(async () => {
      triggerSelect.click();
    });
    const delayOpt = Array.from(document.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('单次倒计时'),
    ) as HTMLElement;
    await act(async () => {
      delayOpt.click();
    });

    const targetInput = container.querySelector('input[placeholder*="目标会话 ID"]') as HTMLInputElement;
    const nameInput = container.querySelector('input[placeholder*="任务名称"]') as HTMLInputElement;
    const minutesInput = container.querySelector('input[type="number"]') as HTMLInputElement;
    const setVal = (el: HTMLInputElement, val: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };

    await act(async () => {
      setVal(targetInput, 't-d1694dd2');
      setVal(nameInput, '15 分钟后复查');
      setVal(minutesInput, '15');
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
        mode: 'wake_task',
        targetTaskId: 't-d1694dd2',
        cronExpr: '@once',
        delaySeconds: 900,
        maxRuns: 1,
        timezone: 'Asia/Shanghai',
      }),
    );
  });

  it('creates and displays a daily 00:30 parallel backlog_drain schedule cleanly', async () => {
    expect(formatAutomationRunStatus('skipped_empty')).toBe('问题池暂无待修已跳过');

    vi.spyOn(automationsApi, 'list').mockResolvedValue({
      items: [
        {
          id: 'auto_drain_existing',
          projectId: 'prj_cc',
          hostId: 'hst_win',
          name: '每日凌晨并发修复功能树与问题池全部待修',
          cronExpr: '30 0 * * *',
          timezone: 'Asia/Shanghai',
          mode: 'backlog_drain',
          workflowId: null,
          targetTaskId: null,
          prompt: '并发修复功能树与问题池中所有待修问题 [drain:parallel:2]',
          drainMode: 'parallel',
          maxConcurrency: 2,
          harness: 'codex',
          model: 'gpt-6.2-sol',
          effort: 'high',
          offlinePolicy: 'queue',
          enabled: true,
          lastRunAt: null,
          runCount: 0,
        },
      ],
      recentRuns: [],
    });
    vi.spyOn(usageApi, 'summary').mockResolvedValue({
      disclaimer: 'est',
      totals: { sessions: 0, inputTokens: 0, outputTokens: 0, imageCalls: 0, rateLimits: 0 },
      byHarness: [],
    } as never);
    const createSpy = vi.spyOn(automationsApi, 'create').mockResolvedValue({
      id: 'auto_drain_new',
      projectId: 'prj_cc',
      hostId: 'hst_win',
      name: '每日凌晨并发修复功能树与问题池全部待修',
      cronExpr: '30 0 * * *',
      timezone: 'Asia/Shanghai',
      mode: 'backlog_drain',
      workflowId: null,
      targetTaskId: null,
      prompt: '并发修复功能树与问题池中所有待修问题 [drain:parallel:3]',
      drainMode: 'parallel',
      maxConcurrency: 3,
      harness: 'codex',
      model: 'gpt-6.2-sol',
      effort: 'high',
      offlinePolicy: 'queue',
      enabled: true,
      lastRunAt: null,
      runCount: 0,
    });

    const projects: ProjectItem[] = [
      {
        id: 'prj_cc',
        hostId: 'hst_win',
        name: 'cc-agent',
        repoPath: 'E:\\githome\\cc-agent',
        defaultBranch: 'main',
      } as ProjectItem,
    ];

    await act(async () => {
      root.render(<AutomationsUsagePage projects={projects} onOpenTask={() => {}} />);
    });

    // Existing backlog_drain row renders mode badge, concurrency badge, and inherited 6-role hint
    expect(container.textContent).toContain('定时清池');
    expect(container.textContent).toContain('并行 2 路');
    expect(container.textContent).toContain('沿用项目 6 角色模型与轮转链');

    // Switch mode to backlog_drain
    const modeSelect = container.querySelector('[aria-label="选择自动化模式"]') as HTMLElement;
    await act(async () => {
      modeSelect.click();
    });
    const drainOpt = Array.from(document.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('定时并发清池'),
    ) as HTMLElement;
    await act(async () => {
      drainOpt.click();
    });

    // Cron defaults to 30 0 * * * and per-task model picker is replaced by concurrency selector
    const cronInput = container.querySelector('input[placeholder="0 9 * * *"]') as HTMLInputElement;
    expect(cronInput.value).toBe('30 0 * * *');
    expect(container.querySelector('[aria-label="选择定时任务执行模型"]')).toBeNull();

    // Switch concurrency to parallel 3-way
    const concSelect = container.querySelector('[aria-label="选择定时清池并发策略"]') as HTMLElement;
    await act(async () => {
      concSelect.click();
    });
    const par3Opt = Array.from(document.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('并行 3 路'),
    ) as HTMLElement;
    await act(async () => {
      par3Opt.click();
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
        projectId: 'prj_cc',
        mode: 'backlog_drain',
        cronExpr: '30 0 * * *',
        timezone: 'Asia/Shanghai',
        drainMode: 'parallel',
        maxConcurrency: 3,
        offlinePolicy: 'queue',
      }),
    );
  });

  it('surfaces offline host badge, schedule names, semantic run tones, backlog jump CTAs, and excludes proj_chat_* from backlog_drain project options', async () => {
    vi.spyOn(automationsApi, 'list').mockResolvedValue({
      items: [
        {
          id: 'auto_drain_offline',
          projectId: 'prj_cc',
          hostId: 'hst_off',
          name: '凌晨全仓并发清池',
          cronExpr: '30 0 * * *',
          timezone: 'Asia/Shanghai',
          mode: 'backlog_drain',
          workflowId: null,
          targetTaskId: null,
          prompt: '并发修复 [drain:parallel:2]',
          drainMode: 'parallel',
          maxConcurrency: 2,
          harness: 'codex',
          model: 'gpt-6.2-sol',
          effort: 'high',
          offlinePolicy: 'queue',
          enabled: true,
          lastRunAt: null,
          runCount: 2,
        },
      ],
      recentRuns: [
        {
          id: 'arun_cap',
          automationId: 'auto_drain_offline',
          taskId: null,
          status: 'skipped_waiting_human',
          note: '待确认提案已达上限',
          triggeredAt: '2026-12-29T00:30:00.000Z',
        },
        {
          id: 'arun_busy',
          automationId: 'auto_drain_offline',
          taskId: null,
          status: 'skipped_busy',
          note: '当前在跑沙箱结束后将自动串行接力下一批',
          triggeredAt: '2026-12-29T01:30:00.000Z',
        },
      ],
    });
    vi.spyOn(usageApi, 'summary').mockResolvedValue({
      disclaimer: 'est',
      totals: { sessions: 0, inputTokens: 0, outputTokens: 0, imageCalls: 0, rateLimits: 0 },
      byHarness: [],
    } as never);

    const projects: ProjectItem[] = [
      {
        id: 'proj_chat_default',
        hostId: 'hst_off',
        name: '直接对话',
        repoPath: '/tmp/chat',
        defaultBranch: 'main',
      } as ProjectItem,
      {
        id: 'prj_cc',
        hostId: 'hst_off',
        name: 'cc-agent',
        repoPath: '/tmp/cc-agent',
        defaultBranch: 'main',
      } as ProjectItem,
    ];
    const hosts = [
      {
        id: 'hst_off',
        name: 'WIN-OFFLINE',
        os: 'windows',
        arch: 'amd64',
        version: '0.4.37',
        online: false,
        lastAckSeq: 0,
        clis: [],
      },
    ];

    await act(async () => {
      root.render(<AutomationsUsagePage projects={projects} hosts={hosts as never} onOpenTask={() => {}} />);
    });

    // Offline host badge + direct backlog jump CTA on schedule card
    expect(container.textContent).toContain('宿主机离线');
    expect(container.querySelector('[data-testid="open-backlog-for-auto_drain_offline"]')).not.toBeNull();

    // Run rows show schedule name, semantic tones (amber for waiting_human, blue for busy), and backlog jump CTA
    const capRow = container.querySelector('[data-testid="automation-run-row-arun_cap"]')!;
    expect(capRow.textContent).toContain('凌晨全仓并发清池');
    expect(capRow.textContent).toContain('等待人工审批跳过');
    expect(capRow.querySelector('.cc-badge-amber')).not.toBeNull();
    expect(capRow.textContent).toContain('查看问题池 →');

    const busyRow = container.querySelector('[data-testid="automation-run-row-arun_busy"]')!;
    expect(busyRow.textContent).toContain('凌晨全仓并发清池');
    expect(busyRow.querySelector('.cc-badge-blue')).not.toBeNull();

    // Switching mode to backlog_drain excludes proj_chat_* from target project selector
    const modeSelect = container.querySelector('[aria-label="选择自动化模式"]') as HTMLElement;
    await act(async () => {
      modeSelect.click();
    });
    const drainOpt = Array.from(document.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('定时并发清池'),
    ) as HTMLElement;
    await act(async () => {
      drainOpt.click();
    });

    const projSelect = container.querySelector('[aria-label="选择目标项目"]') as HTMLElement;
    await act(async () => {
      projSelect.click();
    });
    const projOptionTexts = Array.from(document.querySelectorAll('[role="option"]')).map(
      (el) => el.textContent ?? '',
    );
    expect(projOptionTexts.some((t) => t.includes('cc-agent'))).toBe(true);
    expect(projOptionTexts.some((t) => t.includes('直接对话'))).toBe(false);
  });
});
