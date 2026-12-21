// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authApi, type AuthUser, type HostItem } from '../../lib/api';
import { SettingsPage } from './SettingsPage';

const MOCK_USER: AuthUser = {
  id: 'u1',
  username: 'owner',
  displayName: 'Owner',
  preferences: {
    theme: 'light',
    themePreset: 'song_zen',
    defaultCloneRootWindows: 'E:/githome',
    defaultCloneRootMac: '~/githome',
    dndEnabled: false,
    dndStart: '23:00',
    dndEnd: '07:00',
  },
  createdAt: '2026-12-11T00:00:00.000Z',
};

function makeHost(version: string): HostItem {
  return {
    id: `host_${version.replace(/\./g, '_')}`,
    name: `DESKTOP-${version}`,
    os: 'windows',
    arch: 'amd64',
    version,
    capabilities: [],
    clis: [],
    cloneRoot: 'E:/githome',
    online: true,
    lastSeenAt: '2026-12-11T00:00:00.000Z',
    lastAckSeq: 12,
    metrics: {},
    revokedAt: null,
    createdAt: '2026-12-11T00:00:00.000Z',
  };
}

describe('SettingsPage host upgrade command button', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.spyOn(authApi, 'listCredentials').mockResolvedValue({ items: [] });
    vi.spyOn(authApi, 'listAuditLogs').mockResolvedValue({ items: [] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('keeps LATEST_HOST_VERSION in SettingsPage strictly synced with host/cmd/cc-host/main.go', () => {
    const settingsSrc = fs.readFileSync(path.resolve(__dirname, './SettingsPage.tsx'), 'utf8');
    const hostMainSrc = fs.readFileSync(
      path.resolve(__dirname, '../../../../../host/cmd/cc-host/main.go'),
      'utf8',
    );
    const webVer = settingsSrc.match(/const LATEST_HOST_VERSION = '([^']+)'/)?.[1];
    const hostVer = hostMainSrc.match(/const HostVersion = "([^"]+)"/)?.[1];
    expect(webVer).toBeTruthy();
    expect(hostVer).toBeTruthy();
    expect(webVer).toBe(hostVer);
  });

  it('shows upgrade banner for v0.4.13 hosts, stop action for online hosts, and resume command for manually stopped hosts', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const stoppedHost = {
      ...makeHost('0.4.21'),
      id: 'hst_mac_stopped',
      name: 'MAC-DEV',
      os: 'darwin',
      online: false,
      stoppedAt: '2026-12-17T15:50:00.000Z',
    };

    await act(async () => {
      root.render(
        <SettingsPage
          user={MOCK_USER}
          hosts={[makeHost('0.4.13'), makeHost('0.4.21'), stoppedHost]}
          onRefreshHosts={vi.fn(async () => {})}
          onUserUpdated={vi.fn()}
        />,
      );
    });

    const cards = Array.from(container.querySelectorAll('.cc-host-card'));
    expect(cards).toHaveLength(3);

    // Older v0.4.13 host shows prominent upgrade banner with one-click copy command
    expect(cards[0]!.querySelector('.cc-host-upgrade-banner')).toBeTruthy();
    expect(cards[0]!.textContent).toContain('复制一键升级命令');
    expect(cards[0]!.textContent).toContain('v0.4.21');

    // Already-latest v0.4.21 online host hides banner, keeps copy upgrade + explicit 停止连接 action
    expect(cards[1]!.querySelector('.cc-host-upgrade-banner')).toBeNull();
    expect(cards[1]!.querySelector('.cc-host-card-actions')?.textContent).toContain('复制升级命令');
    expect(cards[1]!.querySelector('.cc-host-card-actions')?.textContent).toContain('停止连接');

    // Explicitly stopped host displays 已手动停止 badge and 复制恢复命令 button
    expect(cards[2]!.textContent).toContain('已手动停止');
    expect(cards[2]!.querySelector('.cc-host-card-actions')?.textContent).toContain('复制恢复命令');
    expect(cards[2]!.querySelector('.cc-host-card-actions')?.textContent).not.toContain('停止连接');

    act(() => root.unmount());
  });
});
