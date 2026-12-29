// @vitest-environment jsdom
import { PERMISSION_LEVELS, type PermissionLevel } from '@cc-agent/protocol';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveEffectivePermissionDefault } from '../../../lib/localPermissions';
import { ApprovalCard, type ApprovalItem } from '../../approvals/ApprovalSheet';
import { buildTimelineBlocks } from '../ConversationTimeline';
import { LocalPermissionPicker } from './LocalPermissionPicker';

describe('LocalPermissionPicker, Permission Cascade & 1-Click Turbo Approval Upgrade', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('1. resolveEffectivePermissionDefault prioritizes project override > non-default user setting > external detected > auto_in_worktree', () => {
    expect(
      resolveEffectivePermissionDefault({
        projectDefault: 'approve_writes',
        userDefault: 'full_auto',
        externalDetected: 'read_only',
      }),
    ).toEqual({
      level: 'approve_writes',
      source: 'project',
      settingLevel: 'approve_writes',
      settingSource: 'project',
    });

    expect(
      resolveEffectivePermissionDefault({
        projectDefault: null,
        userDefault: 'full_auto',
        externalDetected: 'approve_writes',
      }),
    ).toEqual({
      level: 'full_auto',
      source: 'settings',
      settingLevel: 'full_auto',
      settingSource: 'settings',
    });

    expect(
      resolveEffectivePermissionDefault({
        projectDefault: null,
        userDefault: 'auto_in_worktree',
        externalDetected: 'full_auto',
      }),
    ).toEqual({
      level: 'full_auto',
      source: 'detected',
      settingLevel: 'auto_in_worktree',
      settingSource: 'settings',
    });
  });

  it('2. LocalPermissionPicker renders 请求审查 / 自动 / 极速 / 只读 with 来自设置 ⓘ badge, selects option, and isolates Escape + IME 229', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onChange = vi.fn();
    const parentEscapeSpy = vi.fn();
    window.addEventListener('keydown', parentEscapeSpy);

    await act(async () => {
      root.render(
        <LocalPermissionPicker
          value="auto_in_worktree"
          supportedModes={PERMISSION_LEVELS}
          defaultSettingLevel="full_auto"
          defaultSettingSource="settings"
          userGlobalDefault="full_auto"
          onChange={onChange}
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('.cc-local-perm-trigger');
    expect(trigger).toBeTruthy();
    expect(trigger!.textContent).toContain('自动');
    // data-tip XOR title invariant
    expect(trigger!.hasAttribute('data-tip')).toBe(true);
    expect(trigger!.hasAttribute('title')).toBe(false);

    // Open popover (portaled to document.body)
    await act(async () => {
      trigger!.click();
    });

    const popover = document.body.querySelector<HTMLElement>('.cc-local-perm-popover');
    expect(popover).toBeTruthy();
    expect(popover!.querySelector('.cc-local-perm-title')?.textContent).toBe('本地权限');

    const opts = Array.from(popover!.querySelectorAll<HTMLButtonElement>('.cc-local-perm-opt'));
    expect(opts.map((b) => b.querySelector('.cc-local-perm-opt-name')?.textContent)).toEqual([
      '请求审查',
      '自动',
      '极速',
      '只读',
    ]);

    // `来自设置 ⓘ` badge appears strictly on `full_auto` (`极速`)
    const turboOpt = opts[2]!;
    expect(turboOpt.querySelector('.cc-local-perm-from-badge')?.textContent).toContain('来自设置');
    expect(opts[1]!.querySelector('.cc-local-perm-from-badge')).toBeNull();

    // IME composition Escape (keyCode === 229) MUST NOT close the popover!
    await act(async () => {
      const imeEsc = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(imeEsc, 'keyCode', { value: 229 });
      window.dispatchEvent(imeEsc);
    });
    expect(document.body.querySelector('.cc-local-perm-popover')).toBeTruthy();

    // Real Escape closes popover AND prevents bubbling so Composer Esc×2 rewind stays untouched!
    const bubbleEscapeSpy = vi.fn();
    window.addEventListener('keydown', bubbleEscapeSpy, false);
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(document.body.querySelector('.cc-local-perm-popover')).toBeNull();
    expect(bubbleEscapeSpy).not.toHaveBeenCalled();
    window.removeEventListener('keydown', bubbleEscapeSpy, false);

    // Reopen and click `极速` -> triggers `onChange('full_auto')` and closes
    await act(async () => {
      trigger!.click();
    });
    const reopenedTurbo = document.body.querySelectorAll<HTMLButtonElement>('.cc-local-perm-opt')[2]!;
    await act(async () => {
      reopenedTurbo.click();
    });
    expect(onChange).toHaveBeenCalledWith('full_auto');
    expect(document.body.querySelector('.cc-local-perm-popover')).toBeNull();

    window.removeEventListener('keydown', parentEscapeSpy);
    act(() => root.unmount());
  });

  it('3. LocalPermissionPicker 1-click "设为全局默认" surfaces recoverable inline error with retry on network failure', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    let failOnce = true;
    const onSaveGlobalDefault = vi.fn(async (_next: PermissionLevel) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('503 Service Unavailable');
      }
    });

    await act(async () => {
      root.render(
        <LocalPermissionPicker
          value="full_auto"
          supportedModes={PERMISSION_LEVELS}
          defaultSettingLevel="auto_in_worktree"
          defaultSettingSource="project"
          userGlobalDefault="auto_in_worktree"
          onChange={vi.fn()}
          onSaveGlobalDefault={onSaveGlobalDefault}
        />,
      );
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('.cc-local-perm-trigger')!.click();
    });

    // Project source shows `项目默认` badge
    expect(document.body.querySelector('.cc-local-perm-from-badge')?.textContent).toContain('项目默认');

    const saveBtn = document.body.querySelector<HTMLButtonElement>('.cc-local-perm-save-default-btn')!;
    expect(saveBtn.textContent).toContain('将「极速」设为全局默认');

    // First attempt fails -> popover stays open and renders alert + 重试 button
    await act(async () => {
      saveBtn.click();
    });
    const errAlert = document.body.querySelector<HTMLElement>('.cc-local-perm-error');
    expect(errAlert).toBeTruthy();
    expect(errAlert!.textContent).toContain('保存默认本地权限失败');

    // Click 重试 -> succeeds and clears error
    const retryBtn = errAlert!.querySelector<HTMLButtonElement>('button')!;
    await act(async () => {
      retryBtn.click();
    });
    expect(onSaveGlobalDefault).toHaveBeenCalledTimes(2);
    expect(document.body.querySelector('.cc-local-perm-error')).toBeNull();

    act(() => root.unmount());
  });

  it('4. ApprovalCard renders "允许并切为极速" when not already in full_auto, executes atomic upgrade, and keeps card actionable on 503 failure', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const mockApproval: ApprovalItem = {
      id: 'ap_push_1',
      taskId: 'tsk_1',
      sessionId: 'ses_1',
      hostId: 'hst_1',
      harness: 'codex',
      category: 'git_mutation',
      title: 'Codex 请求执行推送命令',
      commandText: 'git push origin main',
      filePath: null,
      status: 'pending',
      decisionNote: null,
      requestedAt: new Date().toISOString(),
      resolvedAt: null,
    };

    let shouldFail = true;
    const onAllowAndUpgradeFullAuto = vi.fn(async () => {
      if (shouldFail) {
        shouldFail = false;
        throw new Error('宿主机当前离线 (503)');
      }
    });

    await act(async () => {
      root.render(
        <ApprovalCard
          approval={mockApproval}
          onDecide={vi.fn(async () => {})}
          canUpgradeToFullAuto={true}
          onAllowAndUpgradeFullAuto={onAllowAndUpgradeFullAuto}
        />,
      );
    });

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button'));
    const upgradeBtn = buttons.find((b) => b.textContent?.includes('允许并切为极速'));
    expect(upgradeBtn).toBeTruthy();

    // First click fails with 503 -> surfaces error banner and unlocks button for retry
    await act(async () => {
      upgradeBtn!.click();
    });
    expect(container.textContent).toContain('宿主机当前离线 (503)');
    expect(upgradeBtn!.disabled).toBe(false);

    // Retry succeeds cleanly
    await act(async () => {
      upgradeBtn!.click();
    });
    expect(onAllowAndUpgradeFullAuto).toHaveBeenCalledTimes(2);

    // When canUpgradeToFullAuto=false (already full_auto), upgrade button is omitted (Zero-Stub DOM)
    await act(async () => {
      root.render(
        <ApprovalCard
          approval={mockApproval}
          onDecide={vi.fn(async () => {})}
          canUpgradeToFullAuto={false}
          onAllowAndUpgradeFullAuto={onAllowAndUpgradeFullAuto}
        />,
      );
    });
    const buttonsAfter = Array.from(container.querySelectorAll<HTMLButtonElement>('button'));
    expect(buttonsAfter.some((b) => b.textContent?.includes('允许并切为极速'))).toBe(false);

    act(() => root.unmount());
  });

  it('5. buildTimelineBlocks renders permission_updated status event as a readable Chinese timeline divider', () => {
    const blocks = buildTimelineBlocks({
      harness: 'codex',
      liveEvents: [
        {
          id: 'ev_perm_1',
          sessionId: 'ses_1',
          seq: 10,
          eventType: 'status',
          payload: {
            kind: 'permission_updated',
            from: 'auto_in_worktree',
            to: 'full_auto',
          },
          createdAt: '2026-12-29T03:30:00.000Z',
        },
        {
          id: 'ev_perm_2',
          sessionId: 'ses_1',
          seq: 11,
          eventType: 'status',
          payload: {
            kind: 'permission_updated',
            fromPermissionLevel: 'full_auto',
            permissionLevel: 'approve_writes',
          },
          createdAt: '2026-12-29T03:31:00.000Z',
        },
      ],
      approvals: [],
      switches: [],
    });

    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({
      type: 'divider',
      label: '本地权限已切换：自动 → 极速',
    });
    expect(blocks[1]).toMatchObject({
      type: 'divider',
      label: '本地权限已切换：极速 → 请求审查',
    });
  });

  it('6. LocalPermissionPicker locks disabled state cleanly with explicit reason tooltip for read-only roles', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <LocalPermissionPicker
          value="read_only"
          supportedModes={PERMISSION_LEVELS}
          disabled={true}
          disabledReason="只读监督/蒸馏角色固定使用只读权限"
          onChange={vi.fn()}
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('.cc-local-perm-trigger')!;
    expect(trigger.disabled).toBe(true);
    expect(trigger.getAttribute('data-tip')).toContain('只读监督/蒸馏角色固定使用只读权限');

    await act(async () => {
      trigger.click();
    });
    expect(document.body.querySelector('.cc-local-perm-popover')).toBeNull();

    act(() => root.unmount());
  });
});
