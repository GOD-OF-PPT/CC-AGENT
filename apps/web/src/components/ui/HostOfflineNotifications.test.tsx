// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HostOfflineNotifications,
  reconcileHostNotifications,
  type HostNotificationItem,
} from './HostOfflineNotifications';

describe('HostOfflineNotifications & reconcileHostNotifications', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('alerts on initial offline host, suppresses repeats after manual dismiss, auto-recovers on reconnect, and re-alerts on a subsequent drop', () => {
    const t0 = '2026-12-10T00:30:00.000Z';
    const t1 = '2026-12-10T00:31:00.000Z';
    const t2 = '2026-12-10T00:32:00.000Z';
    const t3 = '2026-12-10T00:33:00.000Z';

    // 1. Initial load: non-revoked offline host triggers offline notification; revoked host does not
    const step1 = reconcileHostNotifications(
      [],
      [
        { id: 'h1', name: 'DESKTOP-Q6CO5U9', online: false },
        { id: 'h_revoked', name: 'Old-Laptop', online: false, revokedAt: t0 },
      ],
      new Map(),
      new Set(),
      t0,
    );
    expect(step1.notifications).toHaveLength(1);
    expect(step1.notifications[0]).toMatchObject({
      hostId: 'h1',
      hostName: 'DESKTOP-Q6CO5U9',
      kind: 'offline',
    });

    // 2. User dismisses the offline notification while host remains offline -> subsequent poll must not re-pop
    const dismissed = new Set(step1.nextDismissedOfflineIds);
    dismissed.add('h1');
    const step2 = reconcileHostNotifications(
      [],
      [{ id: 'h1', name: 'DESKTOP-Q6CO5U9', online: false }],
      step1.nextOnlineById,
      dismissed,
      t1,
    );
    expect(step2.notifications).toHaveLength(0);

    // 3. Host reconnects (false -> true) -> emits transient recovered notice and clears prior dismissal
    const step3 = reconcileHostNotifications(
      step2.notifications,
      [{ id: 'h1', name: 'DESKTOP-Q6CO5U9', online: true }],
      step2.nextOnlineById,
      step2.nextDismissedOfflineIds,
      t2,
    );
    expect(step3.notifications).toHaveLength(1);
    expect(step3.notifications[0]).toMatchObject({
      hostId: 'h1',
      kind: 'recovered',
    });
    expect(step3.recoveredIds).toEqual([step3.notifications[0]!.id]);
    expect(step3.nextDismissedOfflineIds.has('h1')).toBe(false);

    // 4. Host disconnects again (true -> false) -> immediately pops up a new offline alert
    const step4 = reconcileHostNotifications(
      step3.notifications,
      [{ id: 'h1', name: 'DESKTOP-Q6CO5U9', online: false }],
      step3.nextOnlineById,
      step3.nextDismissedOfflineIds,
      t3,
    );
    expect(step4.notifications).toHaveLength(1);
    expect(step4.notifications[0]).toMatchObject({
      hostId: 'h1',
      hostName: 'DESKTOP-Q6CO5U9',
      kind: 'offline',
      detectedAt: t3,
    });
  });

  it('renders right-side alert card with host name, settings action, and close icon button', () => {
    const onDismiss = vi.fn();
    const onOpenHostSettings = vi.fn();
    const items: HostNotificationItem[] = [
      {
        id: 'host_offline_h1',
        hostId: 'h1',
        hostName: 'DESKTOP-Q6CO5U9',
        kind: 'offline',
        detectedAt: '2026-12-10T00:32:00.000Z',
      },
    ];

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <HostOfflineNotifications
          notifications={items}
          onDismiss={onDismiss}
          onOpenHostSettings={onOpenHostSettings}
        />,
      );
    });

    const stack = container.querySelector('.v3-host-notify-stack');
    expect(stack).toBeTruthy();
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('远端主机已掉线');
    expect(alert?.textContent).toContain('DESKTOP-Q6CO5U9');

    const settingsBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('查看主机状态'),
    );
    expect(settingsBtn).toBeTruthy();
    act(() => {
      settingsBtn!.click();
    });
    expect(onOpenHostSettings).toHaveBeenCalledTimes(1);

    const closeBtn = container.querySelector('button[aria-label="关闭通知"]') as HTMLButtonElement | null;
    expect(closeBtn).toBeTruthy();
    expect(closeBtn?.querySelector('svg')).toBeTruthy();
    act(() => {
      closeBtn!.click();
    });
    expect(onDismiss).toHaveBeenCalledWith(items[0]);

    act(() => {
      root.unmount();
    });
  });

  it('suppresses offline alert notifications for explicitly stopped hosts while alerting on unexpected drops', () => {
    const t0 = '2026-12-17T15:50:00.000Z';
    const t1 = '2026-12-17T15:51:00.000Z';
    const prevOnline = new Map<string, boolean>([
      ['h_mac', true],
      ['h_win', true],
    ]);

    const res = reconcileHostNotifications(
      [],
      [
        { id: 'h_mac', name: 'MAC-DEV', online: false, stoppedAt: t0, lastSeenAt: t0 },
        { id: 'h_win', name: 'DESKTOP-Q6CO5U9', online: false, stoppedAt: null, lastSeenAt: t0 },
      ],
      prevOnline,
      new Set(),
      t1,
    );

    expect(res.notifications).toHaveLength(1);
    expect(res.notifications[0]?.hostId).toBe('h_win');
    expect(res.notifications.some((n) => n.hostId === 'h_mac')).toBe(false);
  });
});
