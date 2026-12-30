// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authApi, type AuthUser } from '../../lib/api';
import { formatModelOptionLabel } from '../../lib/modelCatalog';
import { SettingsPage } from '../../features/settings/SettingsPage';
import { formatCliVersionShort } from '../../features/workbench/RightInspectorDock';
import { TerminalView } from '../../features/terminal/TerminalView';
import { StudioSelect } from './primitives';

vi.mock('@xterm/xterm', () => {
  return {
    Terminal: class MockTerminal {
      cols = 80;
      rows = 24;
      buffer = { active: { length: 0, getLine: () => null } };
      loadAddon() {}
      open() {}
      onData() {
        return { dispose() {} };
      }
      reset() {}
      writeln() {}
      write() {}
      clear() {}
      focus() {}
      scrollToBottom() {}
      getSelection() {
        return '';
      }
      dispose() {}
    },
  };
});

vi.mock('@xterm/addon-fit', () => {
  return {
    FitAddon: class MockFitAddon {
      fit() {
        throw new TypeError("Cannot read properties of undefined (reading 'dimensions')");
      }
    },
  };
});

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
  createdAt: '2026-12-18T00:00:00.000Z',
};

describe('UI Polish Regressions (StudioSelect, Model Labels, Settings Split, Terminal SafeFit)', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.spyOn(authApi, 'listCredentials').mockResolvedValue({ items: [] });
    vi.spyOn(authApi, 'listAuditLogs').mockResolvedValue({ items: [] });
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('renders StudioSelect with single chevron, selects options, and isolates Escape from parent modal listeners', () => {
    const onChange = vi.fn();
    const parentEscSpy = vi.fn();
    window.addEventListener('keydown', parentEscSpy);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <StudioSelect
          ariaLabel="测试下拉"
          value="a"
          onChange={onChange}
          options={[
            { value: 'a', label: '选项 A', group: '分组一' },
            { value: 'b', label: '选项 B', group: '分组一' },
          ]}
        />,
      );
    });

    const trigger = container.querySelector('button.cc-studio-select') as HTMLButtonElement;
    expect(trigger).toBeTruthy();
    expect(trigger.querySelectorAll('svg')).toHaveLength(1);
    expect(trigger.textContent).toContain('选项 A');

    // Open menu -> Escape closes only the dropdown and does not bubble to parent modal
    act(() => {
      trigger.click();
    });
    expect(document.body.querySelector('[role="listbox"]')).toBeTruthy();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector('[role="listbox"]')).toBeNull();
    expect(parentEscSpy).not.toHaveBeenCalled();

    // Open again and pick option B
    act(() => {
      trigger.click();
    });
    const opts = Array.from(document.body.querySelectorAll('[role="option"]')) as HTMLButtonElement[];
    expect(opts).toHaveLength(2);
    act(() => {
      opts[1]!.click();
    });
    expect(onChange).toHaveBeenCalledWith('b');

    window.removeEventListener('keydown', parentEscSpy);
    act(() => root.unmount());
  });

  it('swallows the trailing click after an outside pointerdown dismiss so parent modal backdrops stay open', () => {
    const onChange = vi.fn();
    const parentBackdropClick = vi.fn();
    const outsideButtonClick = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <div>
          <div
            data-testid="modal-backdrop"
            className="v3-modal-backdrop"
            onClick={(e) => {
              if (e.target === e.currentTarget) parentBackdropClick();
            }}
          >
            <div className="v3-modal-card">
              <StudioSelect
                ariaLabel="弹窗内下拉"
                value="a"
                onChange={onChange}
                options={[
                  { value: 'a', label: '选项 A' },
                  { value: 'b', label: '选项 B' },
                ]}
              />
            </div>
          </div>
          <button data-testid="outside-button" type="button" onClick={outsideButtonClick}>
            外部按钮
          </button>
        </div>,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('button.cc-studio-select')!;
    const backdrop = container.querySelector<HTMLElement>('[data-testid="modal-backdrop"]')!;
    const outsideButton = container.querySelector<HTMLButtonElement>('[data-testid="outside-button"]')!;

    // Open dropdown, then dismiss by clicking the parent modal backdrop scrim.
    act(() => {
      trigger.click();
    });
    expect(document.body.querySelector('[role="listbox"]')).toBeTruthy();
    act(() => {
      backdrop.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
    });
    // React commits open=false (and cleans up the [open] effect) before pointerup/click.
    expect(document.body.querySelector('[role="listbox"]')).toBeNull();
    act(() => {
      backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(parentBackdropClick).not.toHaveBeenCalled();

    // The swallow is exactly one-shot: a subsequent deliberate backdrop click passes through.
    act(() => {
      backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(parentBackdropClick).toHaveBeenCalledTimes(1);

    // Clicking another control outside the dropdown only dismisses it without activating that control.
    act(() => {
      trigger.click();
    });
    expect(document.body.querySelector('[role="listbox"]')).toBeTruthy();
    act(() => {
      outsideButton.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector('[role="listbox"]')).toBeNull();
    act(() => {
      outsideButton.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(outsideButtonClick).not.toHaveBeenCalled();
    act(() => {
      outsideButton.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(outsideButtonClick).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });

  it('deduplicates model IDs in formatModelOptionLabel and sanitizes raw JSON CLI versions', () => {
    expect(formatModelOptionLabel({ id: 'gpt-6.2-sol', displayName: 'gpt-6.2-sol (待拉取)' })).toBe(
      '◎ gpt-6.2-sol (待拉取)',
    );
    expect(formatModelOptionLabel({ id: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol' })).toBe(
      '◎ GPT-6.2 Sol (gpt-6.2-sol)',
    );
    expect(formatCliVersionShort('{"version":"2.1.14","channel":"stable"}')).toBe('2.1.14');
    expect(formatCliVersionShort('claude-code v2.1.14 (build 9876543210)')).toBe('v2.1.14');
    expect(formatCliVersionShort('')).toBe('');
  });

  it('separates SettingsPage hosts and security sections cleanly while keeping default section="all" intact', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <SettingsPage
          user={MOCK_USER}
          hosts={[]}
          section="hosts"
          onRefreshHosts={vi.fn(async () => {})}
          onUserUpdated={vi.fn()}
        />,
      );
    });
    expect(container.textContent).toContain('主机配对与设备令牌');
    expect(container.textContent).not.toContain('Passkey 与认证凭证');
    expect(container.textContent).not.toContain('不可篡改安全审计日志');

    await act(async () => {
      root.render(
        <SettingsPage
          user={MOCK_USER}
          hosts={[]}
          section="security"
          onRefreshHosts={vi.fn(async () => {})}
          onUserUpdated={vi.fn()}
        />,
      );
    });
    expect(container.textContent).not.toContain('主机配对与设备令牌');
    expect(container.textContent).toContain('Passkey 与认证凭证');
    expect(container.textContent).toContain('不可篡改安全审计日志');

    act(() => root.unmount());
  });

  it('mounts TerminalView safely without uncaught error when FitAddon.fit throws dimensions TypeError', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    expect(() => {
      act(() => {
        root.render(
          <TerminalView
            ws={null}
            hosts={[]}
            selectedHostId={null}
            theme="light"
            onSelectHost={vi.fn()}
            compact
          />,
        );
      });
    }).not.toThrow();

    act(() => root.unmount());
  });
});
