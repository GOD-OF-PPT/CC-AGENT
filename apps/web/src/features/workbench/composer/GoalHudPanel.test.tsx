// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskGoalContract } from '../../../lib/api';
import { formatWorkflowRunStatusLabel } from '../../workflows/WorkflowPage';
import { allocateCriterionId, DEFAULT_DRAFT_GOAL_STATE, GoalHudPanel } from './GoalHudPanel';

function setNativeValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function pressEnter(input: HTMLInputElement, opts: { composing?: boolean; keyCode?: number } = {}) {
  const ev = new KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
    ...(opts.composing !== undefined ? { isComposing: opts.composing } : {}),
  });
  if (opts.keyCode !== undefined) {
    Object.defineProperty(ev, 'keyCode', { value: opts.keyCode });
  }
  input.dispatchEvent(ev);
  return ev;
}

describe('GoalHudPanel acceptance-criteria editor', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('allocateCriterionId never reuses an id that survived a mid-list removal', () => {
    expect(allocateCriterionId([])).toBe('ac-1');
    expect(allocateCriterionId([{ id: 'ac-1' }, { id: 'ac-2' }])).toBe('ac-3');
    // ac-2 removed: length+1 would be ac-3, which still exists
    expect(allocateCriterionId([{ id: 'ac-1' }, { id: 'ac-3' }])).toBe('ac-4');
    expect(allocateCriterionId([{ id: 'ac-2' }, { id: 'ac-3' }, { id: 'ac-4' }])).toBe('ac-5');
  });

  it('ignores Enter during IME composition and adds unique criteria after removals', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <GoalHudPanel
          composerMode="new"
          taskGoal={null}
          draftGoal={{ ...DEFAULT_DRAFT_GOAL_STATE, enabled: true }}
          openConfigurator={true}
          onCloseConfigurator={vi.fn()}
          onChangeDraftGoal={vi.fn()}
        />,
      );
    });

    const input = container.querySelector('input.v3-goal-ac-input') as HTMLInputElement;
    expect(input).toBeTruthy();
    const listItems = () => Array.from(container.querySelectorAll('.v3-goal-ac-item'));
    const ids = () =>
      listItems().map((li) => li.querySelector('.v3-goal-ac-id')?.textContent?.trim());

    // 1. Enter while the IME is still composing must not commit the half-typed candidate
    act(() => setNativeValue(input, 'pnpm typec'));
    act(() => {
      pressEnter(input, { composing: true });
    });
    expect(listItems().length).toBe(0);
    act(() => {
      pressEnter(input, { keyCode: 229 });
    });
    expect(listItems().length).toBe(0);
    expect(input.value).toBe('pnpm typec');

    // 2. Real Enter adds the criterion and clears the input
    act(() => setNativeValue(input, 'pnpm typecheck 全绿'));
    act(() => {
      pressEnter(input);
    });
    expect(ids()).toEqual(['ac-1']);
    expect(input.value).toBe('');

    act(() => setNativeValue(input, '第二条'));
    act(() => {
      pressEnter(input);
    });
    act(() => setNativeValue(input, '第三条'));
    act(() => {
      pressEnter(input);
    });
    expect(ids()).toEqual(['ac-1', 'ac-2', 'ac-3']);

    // 3. Remove the middle one, add another: the new id must not collide with surviving ac-3
    const removeSecond = container.querySelector(
      'button[aria-label="移除验收项 ac-2"]',
    ) as HTMLButtonElement;
    act(() => {
      removeSecond.click();
    });
    expect(ids()).toEqual(['ac-1', 'ac-3']);

    act(() => setNativeValue(input, '第四条'));
    act(() => {
      pressEnter(input);
    });
    expect(ids()).toEqual(['ac-1', 'ac-3', 'ac-4']);
    expect(new Set(ids()).size).toBe(3);

    // Toggling the new row must only affect that row
    const newRowCheckbox = listItems()[2]!.querySelector('input[type="checkbox"]') as HTMLInputElement;
    act(() => {
      newRowCheckbox.click();
    });
    expect(listItems().map((li) => li.classList.contains('passed'))).toEqual([false, false, true]);

    act(() => root.unmount());
  });

  it('preserves unsaved dirty edits across live WS taskGoal updates, isolates Escape inside drawer, exposes pause while verifying, and renders honest workflow pause labels', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const parentEscapeSpy = vi.fn();
    const onGoalAction = vi.fn().mockResolvedValue(undefined);
    const root = createRoot(container);
    const initialGoal: TaskGoalContract = {
      version: 2,
      status: 'verifying',
      objective: '初始目标总纲',
      acceptanceCriteria: [{ id: 'ac-1', title: '既有验收项', passes: false, locked: true }],
      verifyCommand: 'pnpm typecheck',
      completionPromise: 'GOAL_COMPLETE',
      currentIteration: 1,
      maxIterations: 15,
      autoRotateContext: true,
      contextRotatePercent: 75,
      consecutiveNoProgress: 0,
      lastVerifyOk: true,
      lastVerifyOutput: 'stale success',
      history: [],
      createdAt: '2026-12-25T00:00:00.000Z',
      updatedAt: '2026-12-25T00:00:00.000Z',
    };

    act(() => {
      root.render(
        <div onKeyDown={(e) => e.key === 'Escape' && parentEscapeSpy()}>
          <GoalHudPanel
            composerMode="task"
            taskId="t-goal-1"
            taskGoal={initialGoal}
            draftGoal={DEFAULT_DRAFT_GOAL_STATE}
            onChangeDraftGoal={vi.fn()}
            onGoalAction={onGoalAction}
          />
        </div>,
      );
    });

    const pauseBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('暂停'))!;
    expect(pauseBtn).toBeTruthy();
    expect(container.querySelector('.v3-goal-hud-verify-chip.ok')).toBeNull();
    await act(async () => {
      pauseBtn.click();
    });
    expect(onGoalAction).toHaveBeenCalledWith({ action: 'pause' });

    act(() => (container.querySelector('button.v3-goal-hud-toggle') as HTMLButtonElement).click());
    expect(container.textContent).not.toContain('查看最近验证命令输出');
    const textarea = container.querySelector('textarea.v3-goal-textarea') as HTMLTextAreaElement;
    const taSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      taSetter.call(textarea, '用户正在编辑的新目标草稿');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const acInput = container.querySelector('input.v3-goal-ac-input') as HTMLInputElement;
    act(() => setNativeValue(acInput, '本地新增未保存验收项'));
    act(() => {
      pressEnter(acInput);
    });

    act(() => {
      root.render(
        <div onKeyDown={(e) => e.key === 'Escape' && parentEscapeSpy()}>
          <GoalHudPanel
            composerMode="task"
            taskId="t-goal-1"
            taskGoal={{
              ...initialGoal,
              status: 'active',
              currentIteration: 2,
              acceptanceCriteria: [{ id: 'ac-1', title: '既有验收项', passes: true, evidence: 'exit 0', locked: true }],
            }}
            draftGoal={DEFAULT_DRAFT_GOAL_STATE}
            onChangeDraftGoal={vi.fn()}
            onGoalAction={onGoalAction}
          />
        </div>,
      );
    });

    expect(container.querySelector('.v3-goal-hud-drawer')?.getAttribute('data-escape-trap')).toBe('true');

    expect((container.querySelector('textarea.v3-goal-textarea') as HTMLTextAreaElement).value).toBe('用户正在编辑的新目标草稿');
    const itemsAfterWs = Array.from(container.querySelectorAll('.v3-goal-ac-item'));
    expect(itemsAfterWs).toHaveLength(2);
    expect(itemsAfterWs[0]!.classList.contains('passed')).toBe(true);
    expect(itemsAfterWs[1]!.textContent).toContain('本地新增未保存验收项');

    act(() => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('.v3-goal-hud-drawer')).toBeNull();
    expect(parentEscapeSpy).not.toHaveBeenCalled();

    expect(formatWorkflowRunStatusLabel({ status: 'paused', steps: [{ status: 'paused', verdict: 'INTERRUPTED' } as never] })).toBe('已暂停（连接中断）');
    expect(formatWorkflowRunStatusLabel({ status: 'paused', steps: [{ status: 'paused', verdict: 'QUOTA_EXHAUSTED' } as never] })).toBe('已暂停（额度耗尽）');

    act(() => root.unmount());
  });
});
