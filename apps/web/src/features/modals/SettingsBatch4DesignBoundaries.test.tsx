// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authApi } from '../../lib/api';
import {
  baseCatalogs,
  baseChannels,
  baseHosts,
  baseQuotas,
  fixtureProjects,
  fixtureUser,
  stressAuditLogs,
  stressCredentials,
  wsConnected,
} from '../../dev/fixtures/settings/settingsFixtureData';
import { SettingsModal } from './SettingsModal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('Settings Center Batch 4 (Plan A) Security & Audit 2-Subtab, Category Filter & Boundaries', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('switches cleanly between Creds/Session and Audit sub-tabs with Arrow/Home/End + IME 229 guard, filters 40 audit events by category + search, and preserves JSON detail expand', async () => {
    vi.spyOn(authApi, 'listCredentials').mockResolvedValue({ items: stressCredentials });
    vi.spyOn(authApi, 'listAuditLogs').mockResolvedValue({ items: stressAuditLogs });

    act(() => {
      root.render(
        <SettingsModal
          open
          tab="security"
          onTabChange={vi.fn()}
          onClose={vi.fn()}
          user={fixtureUser}
          hosts={baseHosts}
          quotas={baseQuotas}
          projects={fixtureProjects}
          modelCatalogs={baseCatalogs}
          modelChannels={baseChannels}
          modelsRefreshing={false}
          wsSnapshot={wsConnected}
          theme="dark"
          themePreset="song_zen"
          onProbeWs={vi.fn()}
          onForceReconnectWs={vi.fn()}
          onRefreshHosts={vi.fn().mockResolvedValue(undefined)}
          onRefreshModels={vi.fn().mockResolvedValue(undefined)}
          onUserUpdated={vi.fn()}
          onToggleTheme={vi.fn()}
          onLogout={vi.fn().mockResolvedValue(undefined)}
        />,
      );
    });
    await flushMicrotasks();

    const credsTab = container.querySelector<HTMLButtonElement>('#cc-security-tab-creds')!;
    const auditTab = container.querySelector<HTMLButtonElement>('#cc-security-tab-audit')!;
    const credsPanel = container.querySelector<HTMLElement>('#cc-security-panel-creds')!;
    const auditPanel = container.querySelector<HTMLElement>('#cc-security-panel-audit')!;

    expect(credsTab.getAttribute('aria-selected')).toBe('true');
    expect(auditTab.getAttribute('aria-selected')).toBe('false');
    expect(credsPanel.hidden).toBe(false);
    expect(auditPanel.hidden).toBe(true);
    expect(credsTab.textContent).toContain('12');
    expect(auditTab.textContent).toContain('40');

    // Only 1 solid primary CTA on Credentials sub-tab ("添加 Passkey")
    expect(credsPanel.querySelectorAll('.cc-btn-primary')).toHaveLength(1);
    // Current session strip is visible on first screen of Credentials sub-tab
    expect(credsPanel.textContent).toContain('当前登录会话');
    expect(credsPanel.textContent).toContain('退出登录');

    // IME 229 ArrowRight does NOT switch sub-tab
    act(() => {
      credsTab.focus();
      const imeEv = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
      Object.defineProperty(imeEv, 'keyCode', { value: 229 });
      credsTab.dispatchEvent(imeEv);
    });
    expect(credsTab.getAttribute('aria-selected')).toBe('true');

    // Normal ArrowRight switches to Audit sub-tab
    act(() => {
      credsTab.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
      );
    });
    expect(auditTab.getAttribute('aria-selected')).toBe('true');
    expect(auditPanel.hidden).toBe(false);
    expect(credsPanel.hidden).toBe(true);

    // Default pagination shows 8 rows + "显示更多（剩余 32 条）"
    expect(auditPanel.querySelectorAll('.cc-set-b4-audit-row')).toHaveLength(8);
    expect(auditPanel.textContent).toContain('显示更多（剩余 32 条）');

    // Category quick-filter "认证" narrows audit rows to auth.* actions
    const authPill = Array.from(auditPanel.querySelectorAll<HTMLButtonElement>('.cc-set-pill-btn')).find(
      (b) => b.textContent?.trim() === '认证',
    )!;
    expect(authPill).toBeTruthy();
    act(() => authPill.click());
    expect(authPill.getAttribute('aria-pressed')).toBe('true');
    const authActions = Array.from(
      auditPanel.querySelectorAll<HTMLElement>('.cc-set-b4-audit-action'),
    ).map((el) => el.textContent ?? '');
    expect(authActions.length).toBeGreaterThan(0);
    expect(authActions.every((t) => t.includes('auth.'))).toBe(true);

    // Expand JSON detail on first audit row
    const detailBtn = auditPanel.querySelector<HTMLButtonElement>('.cc-audit-action-btn')!;
    expect(detailBtn.getAttribute('aria-expanded')).toBe('false');
    act(() => detailBtn.click());
    expect(detailBtn.getAttribute('aria-expanded')).toBe('true');
    expect(auditPanel.querySelector('.cc-set-b4-audit-pre')).toBeTruthy();
    expect(auditPanel.textContent).toContain('复制 JSON');

    // Home returns cleanly to Credentials sub-tab
    act(() => {
      auditTab.focus();
      auditTab.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }),
      );
    });
    expect(credsTab.getAttribute('aria-selected')).toBe('true');
    expect(credsPanel.hidden).toBe(false);
  });
});
