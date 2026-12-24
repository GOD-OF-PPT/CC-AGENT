// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
});
