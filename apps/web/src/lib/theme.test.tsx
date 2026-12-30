// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from '../components/layout/AppShell';
import { SettingsModal } from '../features/modals/SettingsModal';
import {
  DEFAULT_THEME_MODE,
  DEFAULT_THEME_PRESET,
  getDharmaVariant,
  getNextThemePreset,
  getThemeColorMeta,
  getThemePresetDefinition,
  isDharmaLightTheme,
  normalizeThemePreset,
  THEME_PRESETS,
  THEME_PRESET_STORAGE_KEY,
  type ThemePreset,
} from './theme';

describe('themePreset system (Scheme A Dunhuang + Scheme B Song Zen + Monochrome Precision)', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('normalizes all 3 independent presets, defaults to Song Zen (light + song_zen), cycles cleanly, and returns accurate PWA theme-color metadata', () => {
    expect(DEFAULT_THEME_MODE).toBe('light');
    expect(DEFAULT_THEME_PRESET).toBe('song_zen');
    expect(THEME_PRESETS.map((p) => p.id)).toEqual(['classic', 'song_zen', 'monochrome']);
    expect(normalizeThemePreset('monochrome')).toBe('monochrome');
    expect(normalizeThemePreset('song_zen')).toBe('song_zen');
    expect(normalizeThemePreset('classic')).toBe('classic');
    expect(normalizeThemePreset('unknown')).toBe('song_zen');
    expect(normalizeThemePreset(null)).toBe('song_zen');
    expect(normalizeThemePreset('')).toBe('song_zen');
    expect(normalizeThemePreset(undefined)).toBe('song_zen');
    expect(getThemePresetDefinition('invalid' as ThemePreset).id).toBe('song_zen');

    const indexHtml = fs.readFileSync(path.resolve(__dirname, '../../index.html'), 'utf8').replace(/\r\n/g, '\n');
    expect(indexHtml).toContain("var t = savedTheme === 'dark' ? 'dark' : 'light';");
    expect(indexHtml).toContain(": 'song_zen';");
    expect(indexHtml).toContain(
      "savedPreset === 'monochrome' || savedPreset === 'classic' || savedPreset === 'song_zen'",
    );
    expect(indexHtml).toContain("localStorage.getItem('cc_theme_preset')");
    expect(THEME_PRESET_STORAGE_KEY).toBe('cc_theme_preset');
    expect(indexHtml).toContain("document.documentElement.setAttribute('data-theme', t);");
    expect(indexHtml).toContain("document.documentElement.setAttribute('data-theme-preset', p);");
    expect(indexHtml.indexOf("document.documentElement.setAttribute('data-theme-preset', p);")).toBeLessThan(
      indexHtml.indexOf('<script type="module" src="/src/main.tsx"></script>'),
    );
    expect(indexHtml).toContain('<meta name="theme-color" content="#faf9f5" />');

    const appTsx = fs.readFileSync(path.resolve(__dirname, '../App.tsx'), 'utf8').replace(/\r\n/g, '\n');
    expect(appTsx).toContain("document.documentElement.setAttribute('data-theme', theme);");
    expect(appTsx).toContain("document.documentElement.setAttribute('data-theme-preset', themePreset);");
    expect(appTsx).toContain("localStorage.setItem('cc_theme', theme);");
    expect(appTsx).toContain('localStorage.setItem(THEME_PRESET_STORAGE_KEY, themePreset);');

    expect(getNextThemePreset('classic')).toBe('song_zen');
    expect(getNextThemePreset('song_zen')).toBe('monochrome');
    expect(getNextThemePreset('monochrome')).toBe('classic');

    expect(isDharmaLightTheme('light', 'classic')).toBe(true);
    expect(isDharmaLightTheme('light', 'song_zen')).toBe(true);
    expect(isDharmaLightTheme('light', 'monochrome')).toBe(false);
    expect(isDharmaLightTheme('dark', 'classic')).toBe(false);
    expect(isDharmaLightTheme('dark', 'song_zen')).toBe(false);

    expect(getDharmaVariant('classic')).toBe('dunhuang');
    expect(getDharmaVariant('song_zen')).toBe('song_zen');

    expect(getThemePresetDefinition('classic').name).toBe('敦煌金泥');
    expect(getThemePresetDefinition('song_zen').name).toBe('宋韵禅院');
    expect(getThemePresetDefinition('monochrome').name).toBe('精密单色');

    expect(getThemeColorMeta('light', 'monochrome')).toBe('#ffffff');
    expect(getThemeColorMeta('dark', 'monochrome')).toBe('#111111');
    expect(getThemeColorMeta('light', 'classic')).toBe('#fcf9f2');
    expect(getThemeColorMeta('light', 'song_zen')).toBe('#faf9f5');
    expect(getThemeColorMeta('dark', 'classic')).toBe('#14120f');
    expect(getThemeColorMeta('dark', 'song_zen')).toBe('#111318');
  });

  it('isolates Monochrome Precision CSS before Authoritative Mobile Overrides while keeping classic intact', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');
    const guofengIdx = css.indexOf('/* ---------- E. Guofeng');
    const monoIdx = css.indexOf("F. v6 Monochrome Precision Studio Theme Preset ([data-theme-preset='monochrome'])");
    const mobileIdx = css.lastIndexOf('Authoritative Mobile & iPhone Safari Responsive Overrides');

    expect(guofengIdx).toBeGreaterThan(-1);
    expect(monoIdx).toBeGreaterThan(guofengIdx);
    expect(mobileIdx).toBeGreaterThan(monoIdx);

    const monoSection = css.slice(monoIdx, mobileIdx);
    expect(monoSection).toContain("[data-theme-preset='monochrome'][data-theme='light']");
    expect(monoSection).toContain('--bg: #ffffff;');
    expect(monoSection).toContain('--bg: #111111;');
    expect(monoSection).toContain('--primary: #0a0a0a;');
    expect(monoSection).toContain('--primary: #fafafa;');
    expect(monoSection).toContain('background-image: none;');
    expect(monoSection).not.toMatch(/\.v3-thread-row\.is-idle:not\(:hover\):not\(\.selected\)/);
    expect(monoSection).toMatch(/\.v3-thread-row \.v3-thread-sub\s*\{\s*min-block-size:\s*17px;/);
    expect(monoSection).toMatch(
      /\.v3-thread-row\.selected:not\(\.unread\) \.v3-thread-title\s*\{\s*font-weight:\s*400;/,
    );

    // Guard against short user bubble action wrapping/overlap & enforce modal close icon styling
    expect(css).toMatch(/\.v3-msg-user-foot\s*\{[^}]*width:\s*max-content;/s);
    expect(css).toMatch(/\.v3-msg-user-foot\s+\.v3-msg-actions\s*\{[^}]*flex-wrap:\s*nowrap;/s);
    expect(css).toContain('.v3-modal-close-btn');
  });

  it('renders all 3 visual theme preset cards in SettingsModal and switches between Scheme A, Scheme B, and Monochrome', () => {
    const onSelectThemePreset = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <SettingsModal
          open
          tab="appearance"
          onTabChange={vi.fn()}
          onClose={vi.fn()}
          user={{
            id: 'u1',
            username: 'gordon',
            displayName: 'Gordon',
            preferences: {
              theme: 'light',
              themePreset: 'classic',
              defaultCloneRootWindows: 'E:/githome',
              defaultCloneRootMac: '~/githome',
              dndEnabled: false,
              dndStart: '23:00',
              dndEnd: '08:00',
            },
            createdAt: new Date().toISOString(),
          }}
          hosts={[]}
          modelCatalogs={[]}
          modelsRefreshing={false}
          wsSnapshot={{ connected: true, phase: 'connected', rttMs: 12, attempt: 0, degraded: false }}
          theme="light"
          themePreset="classic"
          onProbeWs={vi.fn()}
          onForceReconnectWs={vi.fn()}
          onRefreshHosts={vi.fn().mockResolvedValue(undefined)}
          onRefreshModels={vi.fn().mockResolvedValue(undefined)}
          onUserUpdated={vi.fn()}
          onToggleTheme={vi.fn()}
          onSelectThemePreset={onSelectThemePreset}
        />,
      );
    });

    const closeBtn = container.querySelector('.v3-modal-head .v3-modal-close-btn') as HTMLButtonElement | null;
    expect(closeBtn).toBeTruthy();
    expect(closeBtn?.getAttribute('aria-label')).toBe('关闭');
    expect(closeBtn?.querySelector('svg')).toBeTruthy();
    expect(closeBtn?.textContent?.trim()).toBe('');

    const cards = Array.from(container.querySelectorAll('.v6-theme-card')) as HTMLButtonElement[];
    expect(cards).toHaveLength(3);
    expect(cards[0]!.getAttribute('aria-checked')).toBe('true');
    expect(cards[0]!.textContent).toContain('敦煌金泥');
    expect(cards[1]!.textContent).toContain('宋韵禅院');
    expect(cards[2]!.textContent).toContain('精密单色');

    act(() => {
      cards[1]!.click();
    });
    expect(onSelectThemePreset).toHaveBeenCalledWith('song_zen');

    act(() => {
      cards[2]!.click();
    });
    expect(onSelectThemePreset).toHaveBeenCalledWith('monochrome');

    act(() => {
      root.unmount();
    });
  });

  it('unifies visual style switching into the sidebar footer bottom icon popover', () => {
    const onToggleThemePreset = vi.fn();
    const onSelectThemePreset = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const baseProps = {
      user: {
        id: 'u1',
        username: 'gordon',
        displayName: 'Gordon',
        preferences: {
          theme: 'light' as const,
          themePreset: 'classic' as const,
          defaultCloneRootWindows: 'E:/githome',
          defaultCloneRootMac: '~/githome',
          dndEnabled: false,
          dndStart: '23:00',
          dndEnd: '08:00',
        },
        createdAt: new Date().toISOString(),
      },
      onToggleThemePreset,
      onSelectThemePreset,
      wsSnapshot: { connected: true, phase: 'connected' as const, rttMs: 4, attempt: 0, degraded: false },
      hosts: [],
      projects: [],
      unifiedSessions: [],
      pendingApprovalCount: 0,
      selectedHostId: null,
      selection: { kind: 'new' as const, projectId: null },
      onSelectHost: vi.fn(),
      onSelectSession: vi.fn(),
      onTogglePin: vi.fn(),
      onToggleSettle: vi.fn(),
      onOpenNewTask: vi.fn(),
      onOpenSettings: vi.fn(),
      onOpenJumpPalette: vi.fn(),
      onOpenSecondaryView: vi.fn(),
      onProbeOrReconnect: vi.fn(),
      onToggleTheme: vi.fn(),
      onLogout: vi.fn(),
    };

    // No duplicate inline switcher bar; unified bottom icon opens 3-style popover
    act(() => {
      root.render(
        <AppShell {...baseProps} theme="light" themePreset="classic">
          <div>workspace</div>
        </AppShell>,
      );
    });
    expect(container.querySelector('[data-testid="dharma-scheme-switcher"]')).toBeNull();
    const presetBtn = container.querySelector('button[aria-label="切换视觉主题风格"]') as HTMLButtonElement;
    expect(presetBtn).toBeTruthy();
    expect(presetBtn.getAttribute('data-tip')).toContain('敦煌金泥');
    expect(presetBtn.hasAttribute('title')).toBe(false);
    act(() => {
      presetBtn.click();
    });
    const popover = document.body.querySelector('[data-testid="theme-preset-popover"]');
    expect(popover).toBeTruthy();
    const options = Array.from(popover!.querySelectorAll('[role="menuitemradio"]')) as HTMLButtonElement[];
    expect(options).toHaveLength(3);
    expect(options[0]?.textContent).toContain('敦煌金泥');
    expect(options[1]?.textContent).toContain('宋韵禅院');
    expect(options[2]?.textContent).toContain('精密单色');
    for (const option of options) {
      expect(Boolean(option.getAttribute('data-tip') && option.hasAttribute('title'))).toBe(false);
    }
    act(() => {
      options[1]!.click();
    });
    expect(onSelectThemePreset).toHaveBeenCalledWith('song_zen');
    expect(document.body.querySelector('[data-testid="theme-preset-popover"]')).toBeNull();

    // In Monochrome (without onSelectThemePreset), falls back cleanly to onToggleThemePreset and shows Precision mark
    act(() => {
      root.render(
        <AppShell
          {...baseProps}
          onSelectThemePreset={undefined}
          theme="light"
          themePreset="monochrome"
        >
          <div>workspace</div>
        </AppShell>,
      );
    });
    const fallbackBtn = container.querySelector('button[aria-label="切换视觉主题风格"]') as HTMLButtonElement;
    expect(fallbackBtn.getAttribute('data-tip')).toContain('精密单色');
    expect(fallbackBtn.hasAttribute('title')).toBe(false);
    act(() => {
      fallbackBtn.click();
    });
    expect(onToggleThemePreset).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.session-tools .v4-brand-btn')).toBeNull();

    // Collapsed desktop mini-rail retains the brand emblem trigger
    act(() => {
      root.render(
        <AppShell
          {...baseProps}
          sidebarCollapsed
          onSelectThemePreset={undefined}
          theme="light"
          themePreset="monochrome"
        >
          <div>workspace</div>
        </AppShell>,
      );
    });
    expect(container.querySelector('.v5-mini-rail-brand img[src="/icons/icon-192.v2.png"]')).toBeTruthy();

    act(() => {
      root.unmount();
    });
  });

  it('prevents right-edge dead scrollbar-gutter on .v3-modal-card and isolates Firefox scrollbar-width fallback for Chromium 121+', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');

    // 1. .v3-modal-card (overflow: hidden outer shell) explicitly opts out of reserved gutter and never sets scrollbar-gutter: stable
    expect(css).toMatch(/\.v3-modal-card\s*\{[^}]*scrollbar-gutter:\s*auto;/s);
    const stableGutterRules = Array.from(css.matchAll(/([^{}]+)\{[^}]*scrollbar-gutter:\s*stable\b[^}]*\}/gs));
    expect(stableGutterRules.length).toBeGreaterThan(0);
    for (const match of stableGutterRules) {
      const selectorList = match[1] ?? '';
      expect(selectorList).not.toContain('.v3-modal-card');
      expect(selectorList).not.toContain('.v3-secondary-modal-body');
      expect(selectorList).not.toContain('.v3-settings-content');
    }

    // 2. Actual modal scroll bodies receive Tier 1 optical ::-webkit-scrollbar rules
    const scrollbarStart = css.indexOf('/* ---------- A. Trackless Optical Scrollbar System ---------- */');
    const tier0Start = css.indexOf('/* Tier 0 — Zero-Chrome Horizontal Chip & Tab Rails');
    expect(scrollbarStart).toBeGreaterThan(-1);
    expect(tier0Start).toBeGreaterThan(scrollbarStart);
    const scrollbarSection = css.slice(scrollbarStart, tier0Start);

    expect(scrollbarSection).toContain('.v3-secondary-modal-body::-webkit-scrollbar');
    expect(scrollbarSection).toContain('.v3-settings-content::-webkit-scrollbar');
    expect(scrollbarSection).toContain('.v3-secondary-modal-body::-webkit-scrollbar-thumb');
    expect(scrollbarSection).toContain('.v3-settings-content::-webkit-scrollbar-thumb');
    expect(scrollbarSection).toContain('*::-webkit-scrollbar-button');

    // 3. scrollbar-width: thin and scrollbar-color are guarded inside @supports not selector(::-webkit-scrollbar)
    const supportsGuardIdx = scrollbarSection.indexOf('@supports not selector(::-webkit-scrollbar)');
    expect(supportsGuardIdx).toBeGreaterThan(-1);
    const beforeGuard = scrollbarSection.slice(0, supportsGuardIdx);
    const insideGuard = scrollbarSection.slice(supportsGuardIdx);
    expect(beforeGuard).not.toContain('scrollbar-width: thin');
    expect(beforeGuard).not.toContain('scrollbar-color:');
    expect(insideGuard).toContain('scrollbar-width: thin;');
    expect(insideGuard).toContain('scrollbar-color:');
  });

  it('meets WCAG AA 4.5:1 contrast across all 6 cascaded themes after alpha compositing and removes opacity stacking on metadata, empty kanban, and zero-count filter chips', () => {
    const mainTsx = fs.readFileSync(path.resolve(__dirname, '../main.tsx'), 'utf8').replace(/\r\n/g, '\n');
    const themeImportIdx = mainTsx.indexOf("import './styles/theme.css';");
    const dharmaImportIdx = mainTsx.indexOf("import './styles/dharma-light.css';");
    expect(themeImportIdx).toBeGreaterThan(-1);
    expect(dharmaImportIdx).toBeGreaterThan(themeImportIdx);

    const themeCss = fs.readFileSync(path.resolve(__dirname, '../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');
    const dharmaCss = fs.readFileSync(path.resolve(__dirname, '../styles/dharma-light.css'), 'utf8').replace(/\r\n/g, '\n');

    interface CssDeclaration {
      value: string;
      important: boolean;
    }

    interface CssRule {
      selector: string;
      declarations: Record<string, CssDeclaration>;
      order: number;
      media: string | null;
    }

    const parseDeclarations = (body: string): Record<string, CssDeclaration> => {
      const decls: Record<string, CssDeclaration> = {};
      let start = 0;
      let parenDepth = 0;
      let quote: string | null = null;
      const pushChunk = (raw: string) => {
        const trimmed = raw.trim();
        if (!trimmed) return;
        const colonIdx = trimmed.indexOf(':');
        if (colonIdx <= 0) return;
        const prop = trimmed.slice(0, colonIdx).trim();
        const rawVal = trimmed.slice(colonIdx + 1).trim();
        const important = /\s*!important\s*$/i.test(rawVal);
        const value = rawVal.replace(/\s*!important\s*$/i, '').trim();
        if (!prop || !value) return;
        const prev = decls[prop];
        if (!prev || important || !prev.important) {
          decls[prop] = { value, important };
        }
      };
      for (let i = 0; i < body.length; i += 1) {
        const ch = body[i]!;
        if (quote) {
          if (ch === quote && body[i - 1] !== '\\') quote = null;
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === '(') {
          parenDepth += 1;
        } else if (ch === ')') {
          parenDepth = Math.max(0, parenDepth - 1);
        } else if (ch === ';' && parenDepth === 0) {
          pushChunk(body.slice(start, i));
          start = i + 1;
        }
      }
      pushChunk(body.slice(start));
      return decls;
    };

    const parseRules = (rawCss: string, startOrder: number, parentMedia: string | null = null): CssRule[] => {
      const css = parentMedia === null ? rawCss.replace(/\/\*[\s\S]*?\*\//g, '') : rawCss;
      const rules: CssRule[] = [];
      let order = startOrder;
      let i = 0;
      const readBraceBlock = (): string => {
        const bodyStart = i;
        let depth = 1;
        let quote: string | null = null;
        while (i < css.length && depth > 0) {
          const ch = css[i]!;
          if (quote) {
            if (ch === quote && css[i - 1] !== '\\') quote = null;
            i += 1;
            continue;
          }
          if (ch === '"' || ch === "'") {
            quote = ch;
          } else if (ch === '{') {
            depth += 1;
          } else if (ch === '}') {
            depth -= 1;
          }
          i += 1;
        }
        return css.slice(bodyStart, i - 1);
      };
      while (i < css.length) {
        while (i < css.length && /\s/.test(css[i]!)) i += 1;
        if (i >= css.length) break;

        if (css[i] === '@') {
          const atStart = i;
          while (i < css.length && css[i] !== '{' && css[i] !== ';') i += 1;
          const atHeader = css.slice(atStart, i).trim().replace(/\s+/g, ' ');
          if (css[i] === ';') {
            i += 1;
            continue;
          }
          if (css[i] === '{') {
            i += 1;
            const blockBody = readBraceBlock();
            if (/^@media\b/i.test(atHeader)) {
              const cond = atHeader.replace(/^@media\s*/i, '').trim();
              const combinedMedia = parentMedia ? `${parentMedia} and ${cond}` : cond;
              const nestedRules = parseRules(blockBody, order, combinedMedia);
              rules.push(...nestedRules);
              order += nestedRules.length;
            }
          }
          continue;
        }

        const selStart = i;
        while (i < css.length && css[i] !== '{') i += 1;
        if (i >= css.length) break;
        const selectorText = css.slice(selStart, i).trim();
        i += 1;
        const body = readBraceBlock();
        const declarations = parseDeclarations(body);
        for (const rawSel of selectorText.split(',')) {
          const selector = rawSel.trim().replace(/\s+/g, ' ');
          if (!selector) continue;
          rules.push({ selector, declarations, order, media: parentMedia });
          order += 1;
        }
      }
      return rules;
    };

    const themeRules = parseRules(themeCss, 0);
    const dharmaRules = parseRules(dharmaCss, themeRules.length);
    const allRules = [...themeRules, ...dharmaRules];
    const topLevelRules = allRules.filter((r) => r.media === null);

    const matchesTouchMedia = (media: string | null): boolean => {
      if (media === null) return true;
      return media
        .split(',')
        .map((branch) => branch.trim().replace(/\s+/g, ' '))
        .some((branch) => branch === '(hover: none)' || branch === '(pointer: coarse)');
    };

    type ThemeMode = 'light' | 'dark';
    type ThemePreset = 'classic' | 'song_zen' | 'monochrome';

    const matchRootPrefix = (
      prefix: string,
      mode: ThemeMode,
      preset: ThemePreset,
    ): { matched: boolean; specificity: number } => {
      let rest = prefix.trim();
      if (!rest) return { matched: true, specificity: 0 };
      let specificity = 0;
      const attrs: Record<string, string> = {
        'data-theme': mode,
        'data-theme-preset': preset,
      };
      const tokenRe = /^(:root|:not\(\[([a-z-]+)=['"]([^'"]+)['"]\]\)|\[([a-z-]+)=['"]([^'"]+)['"]\])/;
      while (rest.length > 0) {
        const m = rest.match(tokenRe);
        if (!m) return { matched: false, specificity: 0 };
        const full = m[1]!;
        if (full === ':root') {
          specificity += 10;
        } else if (m[2] && m[3]) {
          if (attrs[m[2]] === m[3]) return { matched: false, specificity: 0 };
          specificity += 10;
        } else if (m[4] && m[5]) {
          if (attrs[m[4]] !== m[5]) return { matched: false, specificity: 0 };
          specificity += 10;
        }
        rest = rest.slice(full.length);
      }
      return { matched: true, specificity };
    };

    const resolveRootTokens = (mode: ThemeMode, preset: ThemePreset): Record<string, string> => {
      const matched: Array<{ specificity: number; order: number; declarations: Record<string, CssDeclaration> }> = [];
      for (const rule of topLevelRules) {
        if (rule.selector.includes(' ')) continue;
        const res = matchRootPrefix(rule.selector, mode, preset);
        if (!res.matched || res.specificity === 0) continue;
        matched.push({ specificity: res.specificity, order: rule.order, declarations: rule.declarations });
      }
      const best: Record<string, { important: number; specificity: number; order: number; value: string }> = {};
      for (const entry of matched) {
        for (const [k, decl] of Object.entries(entry.declarations)) {
          if (!k.startsWith('--')) continue;
          const imp = decl.important ? 1 : 0;
          const cur = best[k];
          if (
            !cur ||
            imp > cur.important ||
            (imp === cur.important &&
              (entry.specificity > cur.specificity ||
                (entry.specificity === cur.specificity && entry.order >= cur.order)))
          ) {
            best[k] = { important: imp, specificity: entry.specificity, order: entry.order, value: decl.value };
          }
        }
      }
      const tokens: Record<string, string> = {};
      for (const [k, entry] of Object.entries(best)) {
        tokens[k] = entry.value;
      }
      return tokens;
    };

    const selectorSpecificity = (selector: string): number => {
      let score = 0;
      const normalized = selector.replace(/:not\(([^)]+)\)/g, ' $1 ');
      score += (normalized.match(/#[a-zA-Z0-9_-]+/g) ?? []).length * 100;
      score += (normalized.match(/\.[a-zA-Z0-9_-]+/g) ?? []).length * 10;
      score += (normalized.match(/\[[^\]]+\]/g) ?? []).length * 10;
      score += (normalized.match(/:(?!:)[a-zA-Z0-9_-]+/g) ?? []).length * 10;
      const withoutClassesAttrsPseudos = normalized
        .replace(/#[a-zA-Z0-9_-]+/g, ' ')
        .replace(/\.[a-zA-Z0-9_-]+/g, ' ')
        .replace(/\[[^\]]+\]/g, ' ')
        .replace(/::?[a-zA-Z0-9_-]+/g, ' ');
      score += (withoutClassesAttrsPseudos.match(/\b[a-zA-Z][a-zA-Z0-9-]*\b/g) ?? []).length;
      return score;
    };

    const resolvePropsForTailSelectors = (
      mode: ThemeMode,
      preset: ThemePreset,
      acceptedTails: Set<string>,
      mediaFilter: (media: string | null) => boolean = (media) => media === null,
    ): Record<string, string> => {
      const best: Record<string, { important: number; specificity: number; order: number; value: string }> = {};
      for (const rule of allRules) {
        if (!mediaFilter(rule.media)) continue;
        let matchedRule = false;
        if (acceptedTails.has(rule.selector)) {
          matchedRule = true;
        } else {
          const firstSpace = rule.selector.indexOf(' ');
          if (firstSpace > 0) {
            const prefix = rule.selector.slice(0, firstSpace);
            const tail = rule.selector.slice(firstSpace + 1).trim();
            if (acceptedTails.has(tail) && matchRootPrefix(prefix, mode, preset).matched) {
              matchedRule = true;
            }
          }
        }
        if (!matchedRule) continue;
        const specificity = selectorSpecificity(rule.selector);
        for (const [prop, decl] of Object.entries(rule.declarations)) {
          const imp = decl.important ? 1 : 0;
          const cur = best[prop];
          if (
            !cur ||
            imp > cur.important ||
            (imp === cur.important &&
              (specificity > cur.specificity || (specificity === cur.specificity && rule.order >= cur.order)))
          ) {
            best[prop] = { important: imp, specificity, order: rule.order, value: decl.value };
          }
        }
      }
      const props: Record<string, string> = {};
      for (const [prop, entry] of Object.entries(best)) {
        props[prop] = entry.value;
      }
      return props;
    };

    interface Rgba {
      r: number;
      g: number;
      b: number;
      a: number;
    }

    const parseColor = (rawValue: string, tokens: Record<string, string>, depth = 0): Rgba => {
      if (depth > 8) throw new Error(`Color recursion overflow: ${rawValue}`);
      const value = rawValue.trim();
      if (value === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };

      const varMatch = value.match(/^var\((--[a-zA-Z0-9_-]+)(?:\s*,\s*(.+))?\)$/);
      if (varMatch) {
        const resolved = tokens[varMatch[1]!] ?? varMatch[2];
        if (!resolved) throw new Error(`Unresolved CSS variable: ${value}`);
        return parseColor(resolved, tokens, depth + 1);
      }

      const hexMatch = value.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
      if (hexMatch) {
        const hex = hexMatch[1]!;
        if (hex.length === 3) {
          return {
            r: parseInt(hex[0]! + hex[0]!, 16),
            g: parseInt(hex[1]! + hex[1]!, 16),
            b: parseInt(hex[2]! + hex[2]!, 16),
            a: 1,
          };
        }
        return {
          r: parseInt(hex.slice(0, 2), 16),
          g: parseInt(hex.slice(2, 4), 16),
          b: parseInt(hex.slice(4, 6), 16),
          a: 1,
        };
      }

      const rgbMatch = value.match(
        /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i,
      );
      if (rgbMatch) {
        return {
          r: Number(rgbMatch[1]),
          g: Number(rgbMatch[2]),
          b: Number(rgbMatch[3]),
          a: rgbMatch[4] === undefined ? 1 : Number(rgbMatch[4]),
        };
      }

      const mixMatch = value.match(/^color-mix\(\s*in\s+srgb\s*,\s*(.+)\s+([\d.]+)%\s*,\s*transparent\s*\)$/i);
      if (mixMatch) {
        const base = parseColor(mixMatch[1]!, tokens, depth + 1);
        const pct = Number(mixMatch[2]) / 100;
        return { r: base.r, g: base.g, b: base.b, a: base.a * pct };
      }

      throw new Error(`Unsupported CSS color syntax in contrast audit: ${value}`);
    };

    const compositeOver = (fg: Rgba, bg: Rgba): Rgba => {
      const a = fg.a;
      return {
        r: fg.r * a + bg.r * (1 - a),
        g: fg.g * a + bg.g * (1 - a),
        b: fg.b * a + bg.b * (1 - a),
        a: 1,
      };
    };

    const applyOpacity = (color: Rgba, opacity: number): Rgba => ({
      ...color,
      a: color.a * opacity,
    });

    const relativeLuminance = ({ r, g, b }: Rgba): number => {
      const toLinear = (c: number) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
    };

    const contrastRatio = (fg: Rgba, bg: Rgba): number => {
      const effBg = bg.a < 1 ? compositeOver(bg, { r: 255, g: 255, b: 255, a: 1 }) : bg;
      const effFg = fg.a < 1 ? compositeOver(fg, effBg) : fg;
      const l1 = relativeLuminance(effFg);
      const l2 = relativeLuminance(effBg);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    // 1. Structural assertions: removed opacity downgrade rules & isolated zero-count icon dimming
    expect(topLevelRules.some((r) => r.selector === '.v3-thread-row.is-idle .v3-thread-sub' && 'opacity' in r.declarations)).toBe(false);
    expect(topLevelRules.some((r) => r.selector === '.v3-thread-row.selected .v3-thread-sub' && 'opacity' in r.declarations)).toBe(false);
    expect(topLevelRules.some((r) => r.selector === '.v4-kanban-empty' && 'opacity' in r.declarations)).toBe(false);
    expect(topLevelRules.some((r) => r.selector === '.v4-harness-chip.is-zero' && 'opacity' in r.declarations)).toBe(false);
    for (const selector of ['.v4-harness-chip.is-zero svg', '.v4-harness-chip.is-zero .v4-harness-dot']) {
      expect(
        topLevelRules.some((r) => r.selector === selector && Number(r.declarations.opacity?.value) < 1),
        `expected isolated dimming on ${selector}`,
      ).toBe(true);
    }

    // Base .v4-harness-count inherits text color & stays transparent; existing active & dark overrides remain intact
    const baseHarnessCount = topLevelRules.find((r) => r.selector === '.v4-harness-count');
    expect(baseHarnessCount?.declarations.color?.value).toBe('inherit');
    expect(baseHarnessCount?.declarations.background?.value).toBe('transparent');
    expect(topLevelRules.some((r) => r.selector === '.v4-harness-chip.active .v4-harness-count')).toBe(true);
    expect(
      topLevelRules.some(
        (r) =>
          r.selector ===
          ":root:not([data-theme='light']):not([data-theme-preset='monochrome']) .v4-harness-chip.active .v4-harness-count",
      ),
    ).toBe(true);
    const monochromeActiveCountRule = topLevelRules.find(
      (r) => r.selector === "[data-theme-preset='monochrome'] .v4-harness-chip.active .v4-harness-count",
    );
    const darkIconChipCountRule = topLevelRules.find(
      (r) => r.selector === ":root:not([data-theme='light']) .v5-h-icon-chip .v4-harness-count",
    );
    expect(monochromeActiveCountRule).toBeDefined();
    expect(darkIconChipCountRule).toBeDefined();
    expect(monochromeActiveCountRule!.order).toBeGreaterThan(darkIconChipCountRule!.order);
    const touchPressedChipRule = allRules.find(
      (r) => r.media === '(hover: none), (pointer: coarse)' && r.selector === '.v4-harness-chip:active',
    );
    const touchPressedActiveCountRule = allRules.find(
      (r) =>
        r.media === '(hover: none), (pointer: coarse)' &&
        r.selector === '.v4-harness-chip.active:active .v4-harness-count',
    );
    expect(touchPressedChipRule?.declarations.background).toEqual({ value: 'var(--hover)', important: true });
    expect(touchPressedActiveCountRule?.declarations.color).toEqual({ value: 'var(--ink)', important: true });

    // 2. Full 6-theme WCAG AA (>= 4.5:1) contrast audit across surfaces, empty states, running rows, and filter counts
    const themes: Array<{ mode: ThemeMode; preset: ThemePreset; expectedQuiet: string }> = [
      { mode: 'light', preset: 'classic', expectedQuiet: '#61503e' },
      { mode: 'light', preset: 'song_zen', expectedQuiet: '#5c5e56' },
      { mode: 'light', preset: 'monochrome', expectedQuiet: '#65656e' },
      { mode: 'dark', preset: 'classic', expectedQuiet: '#96928a' },
      { mode: 'dark', preset: 'song_zen', expectedQuiet: '#96928a' },
      { mode: 'dark', preset: 'monochrome', expectedQuiet: '#94949f' },
    ];

    const surfaces = ['--rail', '--bg', '--surface', '--raised', '--well', '--dock-bg'] as const;
    const textTokens = ['--ink', '--text', '--dim', '--quiet'] as const;

    for (const { mode, preset, expectedQuiet } of themes) {
      const tokens = resolveRootTokens(mode, preset);
      expect(tokens['--quiet'], `${preset}/${mode} --quiet`).toBe(expectedQuiet);

      for (const bgToken of surfaces) {
        const bg = parseColor(`var(${bgToken})`, tokens);
        for (const fgToken of textTokens) {
          const fg = parseColor(`var(${fgToken})`, tokens);
          const ratio = contrastRatio(fg, bg);
          expect(ratio, `${preset}/${mode} ${fgToken} on ${bgToken} (${ratio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(4.5);
        }
      }

      const railBg = parseColor('var(--rail)', tokens);

      const primary = resolvePropsForTailSelectors(mode, preset, new Set(['.cc-sidebar-primary-cta']));
      const hovered = resolvePropsForTailSelectors(
        mode,
        preset,
        new Set(['.cc-sidebar-primary-cta', '.cc-sidebar-primary-cta:hover']),
        (media) => media === null || media === '(hover: hover)',
      );
      for (const [state, button] of [['default', primary], ['hover', hovered]] as const) {
        const bg = compositeOver(parseColor(button.background!, tokens), railBg);
        const ratio = contrastRatio(parseColor(button.color!, tokens), bg);
        expect(ratio, `${preset}/${mode} create conversation ${state} (${ratio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(4.5);
      }
      const codeBg = parseColor('var(--well)', tokens);
      for (const selector of ['.hljs-title', '.hljs-keyword', '.hljs-string', '.hljs-number', '.hljs-variable']) {
        const syntax = resolvePropsForTailSelectors(mode, preset, new Set([selector]));
        const ratio = contrastRatio(parseColor(syntax.color!, tokens), codeBg);
        expect(ratio, `${preset}/${mode} ${selector} on --well (${ratio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(4.5);
      }

      const modalCardProps = resolvePropsForTailSelectors(mode, preset, new Set(['.v3-modal-card']));
      const modalBg = parseColor(modalCardProps.background!, tokens);

      const kanbanEmptyPanel = resolvePropsForTailSelectors(mode, preset, new Set(['.v4-kanban-all-empty']));
      const filterSurfaces = {
        toolbar: modalBg,
        emptyPanel: compositeOver(parseColor(kanbanEmptyPanel.background!, tokens), modalBg),
      };
      const chip = '.v4-kanban-filter-chip';
      const selectedChip = `${chip}.active`;
      const desktopMedia = (media: string | null) => media === null || media === '(hover: hover)';
      const filterStates = [
        ['selected', [], desktopMedia],
        ['hovered', [':hover'], desktopMedia],
        ['focused', [':focus-visible'], desktopMedia],
        ['pressed', [':hover', ':active'], desktopMedia],
        ['touch-selected', [], matchesTouchMedia],
        ['touch-pressed', [':active'], matchesTouchMedia],
      ] as const;
      for (const [state, pseudos, mediaFilter] of filterStates) {
        const selectors = new Set([chip, selectedChip]);
        for (const pseudo of pseudos) {
          selectors.add(`${chip}${pseudo}`);
          selectors.add(`${selectedChip}${pseudo}`);
        }
        const props = resolvePropsForTailSelectors(mode, preset, selectors, mediaFilter);
        expect(Number(props.opacity ?? 1)).toBe(1);
        const fg = parseColor(props.color!, tokens);
        for (const [location, surface] of Object.entries(filterSurfaces)) {
          const bg = compositeOver(parseColor(props.background!, tokens), surface);
          const ratio = contrastRatio(fg, bg);
          expect(
            ratio,
            `${preset}/${mode} Kanban ${location} filter ${state} (${ratio.toFixed(2)}:1)`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }

      // Empty Kanban column (.cc-kanban-col.is-empty: 58% --surface over .v3-modal-card --bg)
      const emptyColProps = resolvePropsForTailSelectors(
        mode,
        preset,
        new Set(['.cc-kanban-col', '.cc-kanban-col.is-empty']),
      );
      expect(emptyColProps.background).toBe('color-mix(in srgb, var(--surface) 58%, transparent)');
      const emptyColBg = compositeOver(parseColor(emptyColProps.background!, tokens), modalBg);

      const kanbanEmptyProps = resolvePropsForTailSelectors(mode, preset, new Set(['.v4-kanban-empty']));
      const kanbanEmptyOpacity = kanbanEmptyProps.opacity ? Number(kanbanEmptyProps.opacity) : 1;
      expect(kanbanEmptyOpacity, `${preset}/${mode} .v4-kanban-empty opacity`).toBe(1);
      const kanbanEmptyFg = applyOpacity(parseColor(kanbanEmptyProps.color!, tokens), kanbanEmptyOpacity);
      const kanbanEmptyRatio = contrastRatio(kanbanEmptyFg, emptyColBg);
      expect(
        kanbanEmptyRatio,
        `${preset}/${mode} .v4-kanban-empty on empty column (${kanbanEmptyRatio.toFixed(2)}:1)`,
      ).toBeGreaterThanOrEqual(4.5);

      const kanbanColCountProps = resolvePropsForTailSelectors(mode, preset, new Set(['.v4-kanban-col-count']));
      const kanbanColCountOpacity = kanbanColCountProps.opacity ? Number(kanbanColCountProps.opacity) : 1;
      const kanbanColCountFg = applyOpacity(parseColor(kanbanColCountProps.color!, tokens), kanbanColCountOpacity);
      const kanbanColCountRatio = contrastRatio(kanbanColCountFg, emptyColBg);
      expect(
        kanbanColCountRatio,
        `${preset}/${mode} .v4-kanban-col-count on empty column (${kanbanColCountRatio.toFixed(2)}:1)`,
      ).toBeGreaterThanOrEqual(4.5);

      // Thread metadata (.v3-thread-sub) in idle, running, attention, and selected rows
      const threadSubIdleProps = resolvePropsForTailSelectors(
        mode,
        preset,
        new Set(['.v3-thread-sub', '.v3-thread-row.is-idle .v3-thread-sub']),
      );
      const threadSubIdleOpacity = threadSubIdleProps.opacity ? Number(threadSubIdleProps.opacity) : 1;
      expect(threadSubIdleOpacity, `${preset}/${mode} idle .v3-thread-sub opacity`).toBe(1);
      const threadSubIdleFg = applyOpacity(parseColor(threadSubIdleProps.color!, tokens), threadSubIdleOpacity);
      const idleRatio = contrastRatio(threadSubIdleFg, railBg);
      expect(idleRatio, `${preset}/${mode} idle .v3-thread-sub on --rail (${idleRatio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(4.5);

      const runningRowProps = resolvePropsForTailSelectors(mode, preset, new Set(['.v3-thread-row.is-running']));
      const runningBg = runningRowProps.background
        ? compositeOver(parseColor(runningRowProps.background, tokens), railBg)
        : railBg;
      const runningRatio = contrastRatio(parseColor(threadSubIdleProps.color!, tokens), runningBg);
      expect(
        runningRatio,
        `${preset}/${mode} running .v3-thread-sub (${runningRatio.toFixed(2)}:1)`,
      ).toBeGreaterThanOrEqual(4.5);

      const attentionRowProps = resolvePropsForTailSelectors(mode, preset, new Set(['.v3-thread-row.is-attention']));
      const attentionBg = attentionRowProps.background
        ? compositeOver(parseColor(attentionRowProps.background, tokens), railBg)
        : railBg;
      const attentionRatio = contrastRatio(parseColor(threadSubIdleProps.color!, tokens), attentionBg);
      expect(
        attentionRatio,
        `${preset}/${mode} attention .v3-thread-sub (${attentionRatio.toFixed(2)}:1)`,
      ).toBeGreaterThanOrEqual(4.5);

      const selectedRowProps = resolvePropsForTailSelectors(
        mode,
        preset,
        new Set(['.v3-thread-row', '.v3-thread-row.selected']),
      );
      if (preset === 'monochrome') {
        expect(selectedRowProps['--quiet'], `${preset}/${mode} selected row --quiet override`).toBe('var(--dim)');
      }
      const selectedRowTokens: Record<string, string> = { ...tokens };
      for (const [k, v] of Object.entries(selectedRowProps)) {
        if (k.startsWith('--')) selectedRowTokens[k] = v;
      }
      const selectedRowBg = selectedRowProps.background
        ? compositeOver(parseColor(selectedRowProps.background, selectedRowTokens), railBg)
        : railBg;
      const threadSubSelectedProps = resolvePropsForTailSelectors(
        mode,
        preset,
        new Set(['.v3-thread-sub', '.v3-thread-row.selected .v3-thread-sub']),
      );
      const threadSubSelectedOpacity = threadSubSelectedProps.opacity ? Number(threadSubSelectedProps.opacity) : 1;
      expect(threadSubSelectedOpacity).toBe(1);
      const selectedRatio = contrastRatio(
        applyOpacity(parseColor(threadSubSelectedProps.color!, selectedRowTokens), threadSubSelectedOpacity),
        selectedRowBg,
      );
      expect(
        selectedRatio,
        `${preset}/${mode} selected .v3-thread-sub (${selectedRatio.toFixed(2)}:1)`,
      ).toBeGreaterThanOrEqual(4.5);

      // Harness filter chip counts (zero-count before selection and after selection/active across all 6 themes)
      const zeroChipProps = resolvePropsForTailSelectors(
        mode,
        preset,
        new Set(['.v4-harness-chip', '.v4-harness-chip.is-zero', '.v5-h-icon-chip']),
      );
      const zeroChipOpacity = zeroChipProps.opacity ? Number(zeroChipProps.opacity) : 1;
      expect(zeroChipOpacity, `${preset}/${mode} .v4-harness-chip.is-zero opacity`).toBe(1);
      const zeroChipBgLayer = zeroChipProps.background
        ? parseColor(zeroChipProps.background, tokens)
        : { r: 0, g: 0, b: 0, a: 0 };
      const zeroChipEffectiveBg = compositeOver(applyOpacity(zeroChipBgLayer, zeroChipOpacity), railBg);

      const zeroCountProps = resolvePropsForTailSelectors(
        mode,
        preset,
        new Set(['.v4-harness-count', '.v5-h-icon-chip .v4-harness-count', '.v4-harness-chip.is-zero .v4-harness-count']),
      );
      const zeroCountOpacity = (zeroCountProps.opacity ? Number(zeroCountProps.opacity) : 1) * zeroChipOpacity;
      const zeroCountBgLayer = zeroCountProps.background
        ? parseColor(zeroCountProps.background, tokens)
        : { r: 0, g: 0, b: 0, a: 0 };
      const zeroCountEffectiveBg = compositeOver(applyOpacity(zeroCountBgLayer, zeroCountOpacity), zeroChipEffectiveBg);
      const zeroCountRawColor = zeroCountProps.color === 'inherit' ? zeroChipProps.color! : zeroCountProps.color!;
      const zeroCountEffectiveFg = applyOpacity(parseColor(zeroCountRawColor, tokens), zeroCountOpacity);
      const zeroCountRatio = contrastRatio(zeroCountEffectiveFg, zeroCountEffectiveBg);
      expect(
        zeroCountRatio,
        `${preset}/${mode} .v4-harness-chip.is-zero .v4-harness-count (${zeroCountRatio.toFixed(2)}:1)`,
      ).toBeGreaterThanOrEqual(4.5);

      const activeChipProps = resolvePropsForTailSelectors(
        mode,
        preset,
        new Set(['.v4-harness-chip', '.v4-harness-chip.active', '.v5-h-icon-chip', '.v5-h-icon-chip.active']),
      );
      const activeChipOpacity = activeChipProps.opacity ? Number(activeChipProps.opacity) : 1;
      const activeChipBgLayer = activeChipProps.background
        ? parseColor(activeChipProps.background, tokens)
        : { r: 0, g: 0, b: 0, a: 0 };
      const activeChipEffectiveBg = compositeOver(applyOpacity(activeChipBgLayer, activeChipOpacity), railBg);

      const activeCountProps = resolvePropsForTailSelectors(
        mode,
        preset,
        new Set([
          '.v4-harness-count',
          '.v4-harness-chip.active .v4-harness-count',
          '.v5-h-icon-chip .v4-harness-count',
          '.v5-h-icon-chip.active .v4-harness-count',
        ]),
      );
      if (preset === 'monochrome') {
        expect(activeCountProps.color, `${preset}/${mode} active .v4-harness-count color`).toBe('var(--on-primary)');
      }
      const activeCountOpacity = (activeCountProps.opacity ? Number(activeCountProps.opacity) : 1) * activeChipOpacity;
      const activeCountBgLayer = activeCountProps.background
        ? parseColor(activeCountProps.background, tokens)
        : { r: 0, g: 0, b: 0, a: 0 };
      const activeCountEffectiveBg = compositeOver(
        applyOpacity(activeCountBgLayer, activeCountOpacity),
        activeChipEffectiveBg,
      );
      const activeCountRawColor = activeCountProps.color === 'inherit' ? activeChipProps.color! : activeCountProps.color!;
      const activeCountEffectiveFg = applyOpacity(parseColor(activeCountRawColor, tokens), activeCountOpacity);
      const activeCountRatio = contrastRatio(activeCountEffectiveFg, activeCountEffectiveBg);
      expect(
        activeCountRatio,
        `${preset}/${mode} .v4-harness-chip.active .v4-harness-count (${activeCountRatio.toFixed(2)}:1)`,
      ).toBeGreaterThanOrEqual(4.5);

      // Touch-pressed unselected zero-count chip under @media (hover: none), (pointer: coarse)
      const pressedZeroChipProps = resolvePropsForTailSelectors(
        mode,
        preset,
        new Set([
          '.v4-harness-chip',
          '.v4-harness-chip.is-zero',
          '.v5-h-icon-chip',
          '.v4-harness-chip:active',
          '.v4-harness-chip.is-zero:active',
          '.v5-h-icon-chip:active',
        ]),
        matchesTouchMedia,
      );
      expect(pressedZeroChipProps.background, `${preset}/${mode} touch-pressed is-zero chip bg`).toBe('var(--hover)');
      const pressedZeroChipOpacity = pressedZeroChipProps.opacity ? Number(pressedZeroChipProps.opacity) : 1;
      const pressedZeroChipEffectiveBg = compositeOver(
        applyOpacity(parseColor(pressedZeroChipProps.background!, tokens), pressedZeroChipOpacity),
        railBg,
      );
      const pressedZeroCountProps = resolvePropsForTailSelectors(
        mode,
        preset,
        new Set([
          '.v4-harness-count',
          '.v5-h-icon-chip .v4-harness-count',
          '.v4-harness-chip.is-zero .v4-harness-count',
          '.v4-harness-chip:active .v4-harness-count',
          '.v4-harness-chip.is-zero:active .v4-harness-count',
          '.v5-h-icon-chip:active .v4-harness-count',
        ]),
        matchesTouchMedia,
      );
      const pressedZeroCountOpacity =
        (pressedZeroCountProps.opacity ? Number(pressedZeroCountProps.opacity) : 1) * pressedZeroChipOpacity;
      expect(pressedZeroCountOpacity, `${preset}/${mode} touch-pressed is-zero count opacity`).toBe(
        mode === 'dark' ? 0.92 : 1,
      );
      const pressedZeroCountBgLayer = pressedZeroCountProps.background
        ? parseColor(pressedZeroCountProps.background, tokens)
        : { r: 0, g: 0, b: 0, a: 0 };
      const pressedZeroCountEffectiveBg = compositeOver(
        applyOpacity(pressedZeroCountBgLayer, pressedZeroCountOpacity),
        pressedZeroChipEffectiveBg,
      );
      const pressedZeroCountRawColor =
        pressedZeroCountProps.color === 'inherit' ? pressedZeroChipProps.color! : pressedZeroCountProps.color!;
      const pressedZeroCountEffectiveFg = applyOpacity(
        parseColor(pressedZeroCountRawColor, tokens),
        pressedZeroCountOpacity,
      );
      const pressedZeroCountRatio = contrastRatio(pressedZeroCountEffectiveFg, pressedZeroCountEffectiveBg);
      expect(
        pressedZeroCountRatio,
        `${preset}/${mode} touch-pressed .v4-harness-chip.is-zero:active .v4-harness-count (${pressedZeroCountRatio.toFixed(2)}:1)`,
      ).toBeGreaterThanOrEqual(4.5);

      // Selected zero-count chip pressed again on touch (@media (hover: none), (pointer: coarse))
      const pressedActiveChipProps = resolvePropsForTailSelectors(
        mode,
        preset,
        new Set([
          '.v4-harness-chip',
          '.v4-harness-chip.active',
          '.v5-h-icon-chip',
          '.v5-h-icon-chip.active',
          '.v4-harness-chip:active',
          '.v4-harness-chip.active:active',
          '.v5-h-icon-chip:active',
          '.v5-h-icon-chip.active:active',
        ]),
        matchesTouchMedia,
      );
      expect(pressedActiveChipProps.background, `${preset}/${mode} touch-pressed active chip bg`).toBe('var(--hover)');
      expect(pressedActiveChipProps.color, `${preset}/${mode} touch-pressed active chip color`).toBe('var(--ink)');
      const pressedActiveChipOpacity = pressedActiveChipProps.opacity ? Number(pressedActiveChipProps.opacity) : 1;
      const pressedActiveChipEffectiveBg = compositeOver(
        applyOpacity(parseColor(pressedActiveChipProps.background!, tokens), pressedActiveChipOpacity),
        railBg,
      );

      const pressedActiveSvgProps = resolvePropsForTailSelectors(
        mode,
        preset,
        new Set([
          '.v4-harness-chip.active svg',
          '.v5-h-icon-chip.active svg',
          '.v4-harness-chip.active:active svg',
          '.v5-h-icon-chip.active:active svg',
        ]),
        matchesTouchMedia,
      );
      expect(pressedActiveSvgProps.color, `${preset}/${mode} touch-pressed active chip svg color`).toBe('var(--ink)');
      const pressedActiveSvgRatio = contrastRatio(
        applyOpacity(parseColor(pressedActiveSvgProps.color!, tokens), pressedActiveChipOpacity),
        pressedActiveChipEffectiveBg,
      );
      expect(
        pressedActiveSvgRatio,
        `${preset}/${mode} touch-pressed .v4-harness-chip.active:active svg (${pressedActiveSvgRatio.toFixed(2)}:1)`,
      ).toBeGreaterThanOrEqual(4.5);

      const pressedActiveCountProps = resolvePropsForTailSelectors(
        mode,
        preset,
        new Set([
          '.v4-harness-count',
          '.v4-harness-chip.active .v4-harness-count',
          '.v5-h-icon-chip .v4-harness-count',
          '.v5-h-icon-chip.active .v4-harness-count',
          '.v4-harness-chip:active .v4-harness-count',
          '.v4-harness-chip.active:active .v4-harness-count',
          '.v5-h-icon-chip:active .v4-harness-count',
          '.v5-h-icon-chip.active:active .v4-harness-count',
        ]),
        matchesTouchMedia,
      );
      expect(pressedActiveCountProps.color, `${preset}/${mode} touch-pressed active count color`).toBe('var(--ink)');
      expect(pressedActiveCountProps.background, `${preset}/${mode} touch-pressed active count bg`).toBe(
        preset === 'monochrome'
          ? 'color-mix(in srgb, var(--on-primary) 18%, transparent)'
          : 'var(--accent-soft)',
      );
      const pressedActiveCountOpacity =
        (pressedActiveCountProps.opacity ? Number(pressedActiveCountProps.opacity) : 1) * pressedActiveChipOpacity;
      expect(pressedActiveCountOpacity, `${preset}/${mode} touch-pressed active count opacity`).toBe(
        mode === 'dark' ? 0.92 : 1,
      );
      const pressedActiveCountBgLayer = pressedActiveCountProps.background
        ? parseColor(pressedActiveCountProps.background, tokens)
        : { r: 0, g: 0, b: 0, a: 0 };
      const pressedActiveCountEffectiveBg = compositeOver(
        applyOpacity(pressedActiveCountBgLayer, pressedActiveCountOpacity),
        pressedActiveChipEffectiveBg,
      );
      const pressedActiveCountRawColor =
        pressedActiveCountProps.color === 'inherit' ? pressedActiveChipProps.color! : pressedActiveCountProps.color!;
      const pressedActiveCountEffectiveFg = applyOpacity(
        parseColor(pressedActiveCountRawColor, tokens),
        pressedActiveCountOpacity,
      );
      const pressedActiveCountRatio = contrastRatio(pressedActiveCountEffectiveFg, pressedActiveCountEffectiveBg);
      expect(
        pressedActiveCountRatio,
        `${preset}/${mode} touch-pressed .v4-harness-chip.active:active .v4-harness-count (${pressedActiveCountRatio.toFixed(2)}:1)`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });
});
