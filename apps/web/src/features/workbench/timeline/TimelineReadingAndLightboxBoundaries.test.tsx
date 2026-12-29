// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MarkdownContent } from '../../../components/ui/MarkdownContent';
import {
  MERMAID_FONT_FAMILY,
  MermaidBlock,
  resolveMermaidThemeConfig,
} from '../../../components/ui/MermaidBlock';
import type { ThemeMode, ThemePreset } from '../../../lib/theme';
import {
  buildLightboxRetrySrc,
  isInternalSystemUserBlock,
  resolveLightboxDownloadName,
} from '../WorkbenchPage';
import { TimelineFindBar } from './TimelineFindBar';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mockViewport(width: number, pointer: 'fine' | 'coarse'): () => void {
  const origWidthDesc = Object.getOwnPropertyDescriptor(window, 'innerWidth');
  const origMatchMediaDesc = Object.getOwnPropertyDescriptor(window, 'matchMedia');

  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => {
      const matches =
        pointer === 'fine'
          ? query.includes('pointer: fine') || query.includes('hover: hover')
          : query.includes('pointer: coarse') ||
            query.includes('hover: none') ||
            query.includes('max-width');
      return {
        matches,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      };
    },
  });

  return () => {
    if (origWidthDesc) {
      Object.defineProperty(window, 'innerWidth', origWidthDesc);
    }
    if (origMatchMediaDesc) {
      Object.defineProperty(window, 'matchMedia', origMatchMediaDesc);
    }
  };
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function dispatchKeyDown(
  target: EventTarget,
  key: string,
  opts: {
    keyCode?: number;
    isComposing?: boolean;
    shiftKey?: boolean;
    metaKey?: boolean;
    ctrlKey?: boolean;
  } = {},
): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    shiftKey: opts.shiftKey ?? false,
    metaKey: opts.metaKey ?? false,
    ctrlKey: opts.ctrlKey ?? false,
  });
  if (opts.keyCode !== undefined) {
    Object.defineProperty(ev, 'keyCode', { value: opts.keyCode });
  }
  if (opts.isComposing !== undefined) {
    Object.defineProperty(ev, 'isComposing', { value: opts.isComposing });
  }
  target.dispatchEvent(ev);
  return ev;
}

function hexToLuminance(hex: string): number {
  const clean = hex.replace('#', '');
  const r = Number.parseInt(clean.slice(0, 2), 16) / 255;
  const g = Number.parseInt(clean.slice(2, 4), 16) / 255;
  const b = Number.parseInt(clean.slice(4, 6), 16) / 255;
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function wcagContrast(fg: string, bg: string): number {
  const l1 = hexToLuminance(fg);
  const l2 = hexToLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractBalancedMediaBodies(css: string, mediaHeaderRe: RegExp): string[] {
  const bodies: string[] = [];
  const flags = mediaHeaderRe.flags.includes('g') ? mediaHeaderRe.flags : `${mediaHeaderRe.flags}g`;
  const re = new RegExp(mediaHeaderRe.source, flags);
  let match: RegExpExecArray | null;
  while ((match = re.exec(css)) !== null) {
    const openBraceIdx = css.indexOf('{', match.index + match[0].length - 1);
    if (openBraceIdx < 0) continue;
    let depth = 0;
    let endIdx = -1;
    for (let i = openBraceIdx; i < css.length; i++) {
      const ch = css[i];
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          endIdx = i;
          break;
        }
      }
    }
    if (endIdx > openBraceIdx) {
      bodies.push(css.slice(openBraceIdx + 1, endIdx));
    }
  }
  return bodies;
}

const mountedRoots: Root[] = [];
let restoreViewport: (() => void) | null = null;

function mountRoot(container: HTMLElement): Root {
  const root = createRoot(container);
  mountedRoots.push(root);
  return root;
}

afterEach(() => {
  while (mountedRoots.length > 0) {
    const root = mountedRoots.pop()!;
    try {
      act(() => root.unmount());
    } catch {
      // already unmounted
    }
  }
  restoreViewport?.();
  restoreViewport = null;
  delete window.mermaid;
  document.body.innerHTML = '';
  document.body.className = '';
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.removeAttribute('data-theme-preset');
  document.documentElement.className = '';
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Round 6 — Timeline Reading, Mermaid, FindBar, CodeBlock & Lightbox Boundaries', () => {
  describe('WorkbenchPage Pure Helpers & Direct-Send / Lightbox Safety (WorkbenchPage.tsx)', () => {
    it('isInternalSystemUserBlock flags synthetic system markers, delegated & cross-session payloads while passing normal user messages', () => {
      const syntheticCases = [
        { type: 'message' as const, role: 'user' as const, text: '[SUPERVISOR_WAKE] reason=periodic' },
        { type: 'message' as const, role: 'user' as const, text: '  [supervisor_wake] note="巡检"' },
        { type: 'message' as const, role: 'user' as const, text: '[GOAL_CONTINUE] 继续执行下一步' },
        { type: 'message' as const, role: 'user' as const, text: '[GOAL_CONTINUE iter=3] 自动续跑' },
        { type: 'message' as const, role: 'user' as const, text: '[SUBTASK_EVENT] child task completed' },
        { type: 'message' as const, role: 'user' as const, text: '[CROSS_SESSION] relay payload' },
        { type: 'message' as const, role: 'user' as const, text: '[ACCEPTANCE_] gate check' },
        { type: 'message' as const, role: 'user' as const, text: '[ACCEPTANCE_VERIFY] run suite' },
        {
          type: 'message' as const,
          role: 'user' as const,
          text: '请作为子代理分析日志',
          isDelegated: true,
        },
        {
          type: 'message' as const,
          role: 'user' as const,
          text: '来自其他会话的同步消息',
          crossSession: { sourceTaskId: 'task_origin', sourceTitle: '主会话' },
        },
      ];
      for (const block of syntheticCases) {
        expect(isInternalSystemUserBlock(block), JSON.stringify(block)).toBe(true);
      }

      // Normal user messages & non-user / non-message / empty edge inputs MUST return false
      expect(
        isInternalSystemUserBlock({
          type: 'message',
          role: 'user',
          text: '请帮我优化 Mermaid 在 6 套主题下的对比度',
        }),
      ).toBe(false);
      expect(
        isInternalSystemUserBlock({
          type: 'message',
          role: 'user',
          text: '这里提到了 [SUPERVISOR_WAKE] 但不是开头标记',
        }),
      ).toBe(false);
      expect(
        isInternalSystemUserBlock({
          type: 'message',
          role: 'assistant',
          text: '[SUPERVISOR_WAKE] assistant echo',
        }),
      ).toBe(false);
      expect(
        isInternalSystemUserBlock({
          type: 'tool_group',
          role: 'user',
          text: '[SUPERVISOR_WAKE]',
        }),
      ).toBe(false);
      expect(isInternalSystemUserBlock({ type: 'message', role: 'user', text: '   ' })).toBe(false);
      expect(isInternalSystemUserBlock(null)).toBe(false);
      expect(isInternalSystemUserBlock(undefined)).toBe(false);
    });

    it('buildLightboxRetrySrc leaves data:/blob: URLs untouched and appends/replaces _r cleanly while preserving query params and #hash', () => {
      const svgDataUri = 'data:image/svg+xml;charset=utf-8,%3Csvg%3E%3C/svg%3E';
      const pngDataUri = 'DATA:image/png;base64,iVBORw0KGgo=';
      const blobUrl = 'blob:https://cc.example.com/7b6b2b10-1234-4567-89ab-0123456789cd';

      expect(buildLightboxRetrySrc(svgDataUri, 1001)).toBe(svgDataUri);
      expect(buildLightboxRetrySrc(pngDataUri, 1002)).toBe(pngDataUri);
      expect(buildLightboxRetrySrc(blobUrl, 1003)).toBe(blobUrl);
      expect(buildLightboxRetrySrc('', 1004)).toBe('');

      // Relative & HTTP URLs without existing query params
      expect(buildLightboxRetrySrc('/api/tasks/t1/file-raw', 42)).toBe('/api/tasks/t1/file-raw?_r=42');
      expect(buildLightboxRetrySrc('https://cdn.example.com/img/shot.png', 99)).toBe(
        'https://cdn.example.com/img/shot.png?_r=99',
      );

      // Preserves existing query params and #hash
      expect(buildLightboxRetrySrc('/api/tasks/t1/file-raw?path=docs%2Fa.png&raw=1#preview', 200)).toBe(
        '/api/tasks/t1/file-raw?path=docs%2Fa.png&raw=1&_r=200#preview',
      );

      // Replaces existing _r instead of duplicating it, keeping all other params & #hash intact
      expect(
        buildLightboxRetrySrc('https://cdn.example.com/a.webp?w=640&_r=111&q=90#detail', 555),
      ).toBe('https://cdn.example.com/a.webp?w=640&q=90&_r=555#detail');
      expect(buildLightboxRetrySrc('/api/img?_r&mode=full#h1', 'tok-2')).toBe(
        '/api/img?mode=full&_r=tok-2#h1',
      );
    });

    it('resolveLightboxDownloadName guarantees MIME-matched extensions for data:image/*, preserves URL extensions, and handles empty labels', () => {
      const svgData = 'data:image/svg+xml;charset=utf-8,%3Csvg/%3E';
      expect(resolveLightboxDownloadName(svgData, 'Mermaid 图表')).toBe('Mermaid 图表.svg');
      expect(resolveLightboxDownloadName(svgData, 'diagram.png')).toBe('diagram.svg');
      expect(resolveLightboxDownloadName(svgData, 'architecture.svg')).toBe('architecture.svg');
      expect(resolveLightboxDownloadName(svgData, '')).toBe('image.svg');
      expect(resolveLightboxDownloadName(svgData)).toBe('image.svg');

      expect(resolveLightboxDownloadName('data:image/png;base64,AAA', 'capture')).toBe('capture.png');
      expect(resolveLightboxDownloadName('data:image/png;base64,AAA', '')).toBe('image.png');
      expect(resolveLightboxDownloadName('data:image/webp;base64,AAA', 'banner')).toBe('banner.webp');
      expect(resolveLightboxDownloadName('data:image/webp;base64,AAA', '')).toBe('image.webp');
      expect(resolveLightboxDownloadName('data:image/jpeg;base64,AAA', 'photo')).toBe('photo.jpg');
      expect(resolveLightboxDownloadName('data:image/jpeg;base64,AAA', '')).toBe('image.jpg');

      // Preserves filename & extension from URLs when label is empty, or reuses URL ext when label has no ext
      expect(resolveLightboxDownloadName('https://cdn.example.com/shots/ui-audit.webp?v=2#top', '')).toBe(
        'ui-audit.webp',
      );
      expect(resolveLightboxDownloadName('https://cdn.example.com/shots/ui-audit.webp?v=2', 'preview')).toBe(
        'preview.webp',
      );
      expect(resolveLightboxDownloadName('/api/tasks/t1/file-raw?path=a.png', 'docs/screens/home.png')).toBe(
        'home.png',
      );
      expect(resolveLightboxDownloadName('/api/tasks/t1/file-raw?id=123', '')).toBe('image.png');
    });

    it('enforces handleSendDirect inner refresh try/catch + formatUiError + rethrow and Lightbox portal/focus/back-dismiss/body-lock contracts', () => {
      const workbenchSrc = fs
        .readFileSync(path.resolve(__dirname, '../WorkbenchPage.tsx'), 'utf8')
        .replace(/\r\n/g, '\n');

      // 1. handleSendDirect contract
      const sendDirectStart = workbenchSrc.indexOf('const handleSendDirect = useCallback(');
      const sendDirectEnd = workbenchSrc.indexOf('const handleAttachReviewComments = useCallback(', sendDirectStart);
      expect(sendDirectStart).toBeGreaterThan(-1);
      expect(sendDirectEnd).toBeGreaterThan(sendDirectStart);
      const sendDirectSrc = workbenchSrc.slice(sendDirectStart, sendDirectEnd);

      // Inner try/catch isolates onRefreshDetail() after tasksApi.sendMessage succeeds
      expect(sendDirectSrc).toMatch(
        /await\s+tasksApi\.sendMessage\([\s\S]*?try\s*\{\s*await\s+onRefreshDetail\(\);\s*\}\s*catch\s*\{/,
      );
      // Outer errors are formatted via formatUiError and rethrown across activeTask, external, and inactive branches
      const formatMatches = sendDirectSrc.match(/setError\(formatUiError\(/g) ?? [];
      expect(formatMatches.length).toBeGreaterThanOrEqual(3);
      expect((sendDirectSrc.match(/\bthrow\s+(?:err|inactiveErr);/g) ?? []).length).toBeGreaterThanOrEqual(3);

      // 2. Lightbox portal, focus trap, back-dismiss, and body-scroll lock contracts
      expect(workbenchSrc).toMatch(
        /useBackDismiss\(\s*lightboxOpen,\s*\(\)\s*=>\s*\{\s*setLightbox\(null\);\s*return\s+true;\s*\},\s*'image-lightbox',?\s*\)/s,
      );
      expect(workbenchSrc).toMatch(
        /useModalFocus\(\{\s*open:\s*lightboxOpen,\s*containerRef:\s*lightboxCardRef,\s*onClose:\s*\(\)\s*=>\s*setLightbox\(null\),?\s*\}\)/s,
      );
      expect(workbenchSrc).toMatch(
        /if\s*\(!lightboxOpen\)\s*return;\s*const\s+releaseBodyLock\s*=\s*acquireModelSheetBodyLock\(\);/s,
      );

      const lightboxPortalStart = workbenchSrc.indexOf('{/* Full-Screen Image Lightbox Modal */}');
      const lightboxPortalEnd = workbenchSrc.indexOf('{preflightPrompt &&', lightboxPortalStart);
      expect(lightboxPortalStart).toBeGreaterThan(-1);
      expect(lightboxPortalEnd).toBeGreaterThan(lightboxPortalStart);
      const lightboxPortalSnippet = workbenchSrc.slice(lightboxPortalStart, lightboxPortalEnd);
      expect(lightboxPortalSnippet).toContain('createPortal(');
      expect(lightboxPortalSnippet).toContain('role="dialog"');
      expect(lightboxPortalSnippet).toContain('aria-modal="true"');
      expect(lightboxPortalSnippet).toContain('document.body,');
      expect(lightboxPortalSnippet).toContain('resolveLightboxDownloadName(');
      expect(lightboxPortalSnippet).toContain('buildLightboxRetrySrc(');
    });
  });

  describe('MermaidBlock 6-Theme Palette, Live Preset Sync & Lightbox SVG Serialization (MermaidBlock.tsx)', () => {
    it('resolveMermaidThemeConfig returns theme: base, explicit CJK-safe fontFamily, useMaxWidth: false, and 6 distinct WCAG AA+/AAA palettes', () => {
      const presets: ThemePreset[] = ['classic', 'song_zen', 'monochrome'];
      const modes: ThemeMode[] = ['light', 'dark'];
      const seenFingerprints = new Set<string>();

      expect(MERMAID_FONT_FAMILY.toLowerCase()).not.toContain('inherit');
      expect(MERMAID_FONT_FAMILY).toContain('PingFang SC');
      expect(MERMAID_FONT_FAMILY).toContain('Microsoft YaHei');
      expect(MERMAID_FONT_FAMILY).toContain('Noto Sans SC');

      for (const preset of presets) {
        for (const mode of modes) {
          const cfg = resolveMermaidThemeConfig(mode, preset);
          const tv = cfg.themeVariables;
          const label = `${preset}/${mode}`;

          expect(cfg.theme, label).toBe('base');
          expect(cfg.fontFamily, label).toBe(MERMAID_FONT_FAMILY);
          expect(tv.fontFamily, label).toBe(MERMAID_FONT_FAMILY);
          expect(tv.fontFamily.toLowerCase(), label).not.toContain('inherit');
          expect(tv.darkMode, label).toBe(mode === 'dark');

          // useMaxWidth: false across all 7 core diagram types
          expect(cfg.flowchart.useMaxWidth, label).toBe(false);
          expect(cfg.sequence.useMaxWidth, label).toBe(false);
          expect(cfg.gantt.useMaxWidth, label).toBe(false);
          expect(cfg.class.useMaxWidth, label).toBe(false);
          expect(cfg.state.useMaxWidth, label).toBe(false);
          expect(cfg.er.useMaxWidth, label).toBe(false);
          expect(cfg.journey.useMaxWidth, label).toBe(false);

          // Distinct palette per (preset, mode) combination
          const fp = `${tv.background}|${tv.primaryColor}|${tv.primaryBorderColor}|${tv.primaryTextColor}`;
          expect(seenFingerprints.has(fp), `duplicate palette for ${label}`).toBe(false);
          seenFingerprints.add(fp);

          // WCAG AAA (>= 7:1) on primary/secondary/tertiary/canvas/actor/note text pairs
          expect(wcagContrast(tv.textColor, tv.background), `${label} text/bg`).toBeGreaterThanOrEqual(7.0);
          expect(
            wcagContrast(tv.primaryTextColor, tv.primaryColor),
            `${label} primaryText/primaryColor`,
          ).toBeGreaterThanOrEqual(7.0);
          expect(
            wcagContrast(tv.secondaryTextColor, tv.secondaryColor),
            `${label} secondaryText/secondaryColor`,
          ).toBeGreaterThanOrEqual(7.0);
          expect(
            wcagContrast(tv.tertiaryTextColor, tv.tertiaryColor),
            `${label} tertiaryText/tertiaryColor`,
          ).toBeGreaterThanOrEqual(7.0);
          expect(
            wcagContrast(tv.actorTextColor, tv.actorBkg),
            `${label} actorText/actorBkg`,
          ).toBeGreaterThanOrEqual(7.0);
          expect(
            wcagContrast(tv.noteTextColor, tv.noteBkgColor),
            `${label} noteText/noteBkg`,
          ).toBeGreaterThanOrEqual(7.0);
          // WCAG non-text border contrast (>= 3:1)
          expect(
            wcagContrast(tv.primaryBorderColor, tv.primaryColor),
            `${label} primaryBorder/primaryColor`,
          ).toBeGreaterThanOrEqual(3.0);
        }
      }
      expect(seenFingerprints.size).toBe(6);
    });

    it('re-renders live on data-theme-preset mutation and emits self-contained Lightbox data:image/svg+xml URI with xmlns, background-color & font-family', async () => {
      document.documentElement.setAttribute('data-theme', 'light');
      document.documentElement.dataset.themePreset = 'classic';

      const initCalls: Array<Record<string, unknown>> = [];
      let renderCount = 0;
      window.mermaid = {
        initialize: vi.fn((cfg: Record<string, unknown>) => {
          initCalls.push(cfg);
        }),
        render: vi.fn(async (id: string) => {
          renderCount += 1;
          // Second render includes an existing style attribute to exercise style merging as well
          const svg =
            renderCount === 2
              ? `<svg id="${id}" style="max-width: 640px;" viewBox="0 0 320 140"><rect width="320" height="140"/><text>宋韵</text></svg>`
              : `<svg id="${id}" viewBox="0 0 320 140"><rect width="320" height="140"/><text>流程</text></svg>`;
          return { svg };
        }),
      };

      const onZoomImage = vi.fn();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      await act(async () => {
        root.render(<MermaidBlock code="flowchart LR\n  A[开始] --> B[结束]" onZoomImage={onZoomImage} />);
        await Promise.resolve();
        await Promise.resolve();
      });

      const classicLightCfg = resolveMermaidThemeConfig('light', 'classic');
      expect(initCalls).toHaveLength(1);
      expect(initCalls[0]!.theme).toBe('base');
      expect(initCalls[0]!.themeVariables).toEqual(classicLightCfg.themeVariables);

      // Live mutation of data-theme-preset MUST trigger MutationObserver -> re-render with song_zen/light variables
      await act(async () => {
        document.documentElement.dataset.themePreset = 'song_zen';
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      const songZenLightCfg = resolveMermaidThemeConfig('light', 'song_zen');
      expect(initCalls).toHaveLength(2);
      expect(initCalls[1]!.themeVariables).toEqual(songZenLightCfg.themeVariables);

      // Clicking 放大 emits a data:image/svg+xml URI with xmlns, song_zen/light background-color, and explicit font-family (merged with existing style)
      const zoomBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === '放大',
      );
      expect(zoomBtn).toBeTruthy();

      act(() => {
        zoomBtn!.click();
      });

      expect(onZoomImage).toHaveBeenCalledTimes(1);
      const [uri1, alt1] = onZoomImage.mock.calls[0] as [string, string];
      expect(alt1).toBe('Mermaid 图表');
      expect(uri1.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);
      const decoded1 = decodeURIComponent(uri1.slice('data:image/svg+xml;charset=utf-8,'.length));
      expect(decoded1).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(decoded1).toContain(`background-color: ${songZenLightCfg.themeVariables.background}`);
      expect(decoded1).toContain('font-family:');
      expect(decoded1).toContain('PingFang SC');
      expect(decoded1).toContain('max-width: 640px');
      // Only a single merged style="..." attribute on <svg>
      const openSvgTag1 = decoded1.match(/<svg\b[^>]*>/i)?.[0] ?? '';
      expect((openSvgTag1.match(/\bstyle=/gi) ?? []).length).toBe(1);

      // Mutate to dark + monochrome and verify live re-render + Lightbox export updates background color
      await act(async () => {
        document.documentElement.setAttribute('data-theme', 'dark');
        document.documentElement.dataset.themePreset = 'monochrome';
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      const monoDarkCfg = resolveMermaidThemeConfig('dark', 'monochrome');
      expect(initCalls[initCalls.length - 1]!.themeVariables).toEqual(monoDarkCfg.themeVariables);

      act(() => {
        const latestZoomBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
          (b) => b.textContent?.trim() === '放大',
        )!;
        latestZoomBtn.click();
      });

      const [uri2] = onZoomImage.mock.calls[1] as [string, string];
      const decoded2 = decodeURIComponent(uri2.slice('data:image/svg+xml;charset=utf-8,'.length));
      expect(decoded2).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(decoded2).toContain(`background-color: ${monoDarkCfg.themeVariables.background}`);
      expect(decoded2).toContain('font-family:');
    });
  });

  describe('TimelineFindBar Focus Restoration, Container Escape, IME & Mobile Structure (TimelineFindBar.tsx)', () => {
    it('captures external trigger button on open, restores focus on close, and does NOT steal focus when a [role="dialog"] is open', () => {
      restoreViewport = mockViewport(1280, 'fine');
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      });
      vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

      function FindFocusHarness() {
        const [open, setOpen] = useState(false);
        const [dialogOpen, setDialogOpen] = useState(false);
        const containerRef = useRef<HTMLDivElement | null>(null);
        return (
          <div>
            <button type="button" data-testid="find-trigger" onClick={() => setOpen(true)}>
              打开搜索
            </button>
            <button type="button" data-testid="force-close" onClick={() => setOpen(false)}>
              关闭搜索
            </button>
            <button type="button" data-testid="open-dialog" onClick={() => setDialogOpen(true)}>
              打开弹窗
            </button>
            {dialogOpen && (
              <div role="dialog" aria-modal="true">
                <button type="button" data-testid="dialog-btn">
                  弹窗内按钮
                </button>
              </div>
            )}
            <div ref={containerRef}>测试内容</div>
            <TimelineFindBar
              open={open}
              onOpenChange={setOpen}
              containerRef={containerRef}
              contentVersion={1}
            />
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => root.render(<FindFocusHarness />));

      const triggerBtn = container.querySelector<HTMLButtonElement>('[data-testid="find-trigger"]')!;
      triggerBtn.focus();
      expect(document.activeElement).toBe(triggerBtn);

      // Open FindBar -> focus moves to input
      act(() => {
        triggerBtn.click();
      });
      const input = container.querySelector<HTMLInputElement>('.v3-find-input')!;
      expect(input).toBeTruthy();
      expect(document.activeElement).toBe(input);

      // Close FindBar with no modal dialog -> restores focus back to triggerBtn
      const closeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="关闭搜索"]')!;
      act(() => {
        closeBtn.click();
      });
      expect(container.querySelector('.v3-find-bar')).toBeNull();
      expect(document.activeElement).toBe(triggerBtn);

      // Re-open from triggerBtn, then open a [role="dialog"] and focus inside it before closing FindBar
      act(() => {
        triggerBtn.click();
      });
      expect(container.querySelector('.v3-find-bar')).toBeTruthy();

      act(() => {
        container.querySelector<HTMLButtonElement>('[data-testid="open-dialog"]')!.click();
      });
      const dialogBtn = container.querySelector<HTMLButtonElement>('[data-testid="dialog-btn"]')!;
      dialogBtn.focus();
      expect(document.activeElement).toBe(dialogBtn);

      act(() => {
        container.querySelector<HTMLButtonElement>('[data-testid="force-close"]')!.click();
      });
      expect(container.querySelector('.v3-find-bar')).toBeNull();
      // Focus MUST remain inside the open dialog, NOT stolen back to triggerBtn
      expect(document.activeElement).toBe(dialogBtn);
    });

    it('closes on Escape from input AND all action buttons (清空/↑/↓/×) with stopPropagation, while ignoring IME Escape and Enter', () => {
      vi.useFakeTimers();
      restoreViewport = mockViewport(1280, 'fine');
      const origScrollIntoView = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = vi.fn();
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      });
      vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

      const onOpenChange = vi.fn();
      const parentKeySpy = vi.fn();

      function FindEscapeHarness() {
        const containerRef = useRef<HTMLDivElement | null>(null);
        return (
          <div onKeyDown={parentKeySpy}>
            <div ref={containerRef}>
              <div data-block-id="b1">第一处 alpha 命中</div>
              <div data-block-id="b2">第二处 alpha 命中</div>
            </div>
            <TimelineFindBar
              open={true}
              onOpenChange={onOpenChange}
              containerRef={containerRef}
              contentVersion={1}
            />
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      try {
        act(() => root.render(<FindEscapeHarness />));

        const input = container.querySelector<HTMLInputElement>('.v3-find-input')!;
        act(() => {
          setInputValue(input, 'alpha');
        });
        act(() => {
          vi.advanceTimersByTime(120);
        });

        const countEl = container.querySelector<HTMLElement>('.v3-find-count')!;
        expect(countEl.textContent).toBe('1/2');

        // IME composing Enter (both isComposing and keyCode=229) MUST NOT step matches
        act(() => {
          dispatchKeyDown(input, 'Enter', { isComposing: true });
          dispatchKeyDown(input, 'Enter', { keyCode: 229 });
        });
        expect(countEl.textContent).toBe('1/2');

        // Normal Enter steps forward; Shift+Enter steps backward
        act(() => {
          dispatchKeyDown(input, 'Enter');
        });
        expect(countEl.textContent).toBe('2/2');
        act(() => {
          dispatchKeyDown(input, 'Enter', { shiftKey: true });
        });
        expect(countEl.textContent).toBe('1/2');

        // IME composing Escape (both isComposing and keyCode=229) MUST NOT close FindBar
        act(() => {
          dispatchKeyDown(input, 'Escape', { isComposing: true });
          dispatchKeyDown(input, 'Escape', { keyCode: 229 });
        });
        expect(onOpenChange).not.toHaveBeenCalled();

        // Real Escape from input AND every action button (清空, ↑, ↓, ×) closes FindBar & stops propagation
        const clearBtn = container.querySelector<HTMLButtonElement>('button[aria-label="清空搜索词"]')!;
        const prevBtn = container.querySelector<HTMLButtonElement>('button[aria-label="上一个匹配"]')!;
        const nextBtn = container.querySelector<HTMLButtonElement>('button[aria-label="下一个匹配"]')!;
        const closeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="关闭搜索"]')!;

        expect(clearBtn.disabled).toBe(false);
        expect(prevBtn.disabled).toBe(false);
        expect(nextBtn.disabled).toBe(false);
        expect(closeBtn.disabled).toBe(false);

        const targets: Array<[string, HTMLElement]> = [
          ['input', input],
          ['清空', clearBtn],
          ['↑', prevBtn],
          ['↓', nextBtn],
          ['×', closeBtn],
        ];
        parentKeySpy.mockClear();

        for (const [label, el] of targets) {
          onOpenChange.mockClear();
          el.focus();
          act(() => {
            const ev = dispatchKeyDown(el, 'Escape');
            expect(ev.defaultPrevented, `${label} Escape defaultPrevented`).toBe(true);
          });
          expect(onOpenChange, `${label} Escape calls onOpenChange(false)`).toHaveBeenCalledWith(false);
          expect(parentKeySpy, `${label} Escape stops propagation`).not.toHaveBeenCalled();
        }
      } finally {
        Element.prototype.scrollIntoView = origScrollIntoView;
      }
    });

    it('exposes search aria-label/enterKeyHint, groups controls in .v3-find-controls/.v3-find-actions, and returns true from useBackDismiss on popstate', () => {
      restoreViewport = mockViewport(375, 'coarse');
      const pushSpy = vi.spyOn(window.history, 'pushState');
      const onOpenChangeSpy = vi.fn();

      function MobileFindHarness() {
        const [open, setOpen] = useState(true);
        const containerRef = useRef<HTMLDivElement | null>(null);
        return (
          <div>
            <div ref={containerRef}>移动端对话内容</div>
            <TimelineFindBar
              open={open}
              onOpenChange={(next) => {
                onOpenChangeSpy(next);
                setOpen(next);
              }}
              containerRef={containerRef}
              contentVersion={1}
            />
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => root.render(<MobileFindHarness />));

      const bar = container.querySelector<HTMLElement>('.v3-find-bar')!;
      expect(bar).toBeTruthy();
      expect(bar.getAttribute('role')).toBe('search');

      const input = bar.querySelector<HTMLInputElement>('.v3-find-input')!;
      expect(input.getAttribute('aria-label')).toBe('在当前对话中搜索');
      expect(input.getAttribute('enterkeyhint')).toBe('search');

      // Type text so 清空 appears inside .v3-find-actions alongside ↑/↓/×
      act(() => {
        setInputValue(input, '移动');
      });

      const controls = bar.querySelector<HTMLElement>('.v3-find-controls')!;
      const count = controls.querySelector<HTMLElement>('.v3-find-count')!;
      const actions = controls.querySelector<HTMLElement>('.v3-find-actions')!;
      expect(controls).toBeTruthy();
      expect(count).toBeTruthy();
      expect(actions).toBeTruthy();
      expect(actions.querySelector('button[aria-label="清空搜索词"]')).toBeTruthy();
      expect(actions.querySelector('button[aria-label="上一个匹配"]')).toBeTruthy();
      expect(actions.querySelector('button[aria-label="下一个匹配"]')).toBeTruthy();
      expect(actions.querySelector('button[aria-label="关闭搜索"]')).toBeTruthy();

      // useBackDismiss pushed one history sentinel on open
      expect(pushSpy).toHaveBeenCalledTimes(1);

      // popstate dismisses FindBar cleanly and returns true (entry popped, NO sentinel re-arm pushState)
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(onOpenChangeSpy).toHaveBeenCalledTimes(1);
      expect(onOpenChangeSpy).toHaveBeenCalledWith(false);
      expect(container.querySelector('.v3-find-bar')).toBeNull();
      expect(pushSpy).toHaveBeenCalledTimes(1);

      // Extra popstate after close is a clean no-op
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(onOpenChangeSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('MarkdownContent Outside-</pre> Collapse Footer & Copy Feedback (MarkdownContent.tsx)', () => {
    it('renders .cc-md-collapsed-hint as a sibling AFTER </pre> inside .cc-md-codewrap (never inside <pre>) and toggles aria-expanded', () => {
      const longLines = Array.from({ length: 60 }, (_, idx) => `const line_${idx + 1} = ${idx + 1};`);
      const md = `\`\`\`ts\n${longLines.join('\n')}\n\`\`\``;

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => root.render(<MarkdownContent text={md} />));

      const codewrap = container.querySelector<HTMLElement>('.cc-md-codewrap')!;
      const pre = codewrap.querySelector<HTMLElement>('pre.cc-md-pre')!;
      const hintBtn = codewrap.querySelector<HTMLButtonElement>('button.cc-md-collapsed-hint')!;

      expect(codewrap).toBeTruthy();
      expect(pre).toBeTruthy();
      expect(hintBtn).toBeTruthy();

      // Footer button MUST live outside <pre> as its immediate next sibling inside .cc-md-codewrap
      expect(pre.contains(hintBtn)).toBe(false);
      expect(hintBtn.parentElement).toBe(codewrap);
      expect(pre.nextElementSibling).toBe(hintBtn);
      expect(hintBtn.getAttribute('aria-expanded')).toBe('false');
      expect(hintBtn.textContent).toContain('36 行');
      expect(pre.textContent).not.toContain('const line_60 = 60;');

      // Expand -> aria-expanded becomes "true" and full 60 lines are visible
      act(() => {
        hintBtn.click();
      });
      const expandedBtn = codewrap.querySelector<HTMLButtonElement>('button.cc-md-collapsed-hint')!;
      expect(pre.contains(expandedBtn)).toBe(false);
      expect(pre.nextElementSibling).toBe(expandedBtn);
      expect(expandedBtn.getAttribute('aria-expanded')).toBe('true');
      expect(expandedBtn.textContent).toContain('收起代码块 (60 行)');
      expect(pre.textContent).toContain('const line_60 = 60;');

      // Collapse again -> aria-expanded returns to "false"
      act(() => {
        expandedBtn.click();
      });
      expect(codewrap.querySelector<HTMLButtonElement>('button.cc-md-collapsed-hint')?.getAttribute('aria-expanded')).toBe(
        'false',
      );
    });

    it('toggles .cc-md-copy.is-ok on copy success and .cc-md-copy.is-fail without inline red style on copy failure', async () => {
      const origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      const origExec = (document as { execCommand?: (cmd: string) => boolean }).execCommand;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      try {
        act(() => {
          root.render(<MarkdownContent text={'```bash\necho hello\n```'} />);
        });

        const copyBtn = container.querySelector<HTMLButtonElement>('button.cc-md-copy[title="复制代码"]')!;
        expect(copyBtn).toBeTruthy();

        // Success -> .is-ok
        (document as { execCommand?: (cmd: string) => boolean }).execCommand = vi.fn(() => true);
        await act(async () => {
          copyBtn.click();
          await Promise.resolve();
        });
        expect(copyBtn.classList.contains('is-ok')).toBe(true);
        expect(copyBtn.classList.contains('is-fail')).toBe(false);
        expect(copyBtn.textContent).toContain('已复制');
        expect(copyBtn.getAttribute('style')).toBeNull();

        // Failure -> .is-fail with ZERO inline red style
        (document as { execCommand?: (cmd: string) => boolean }).execCommand = vi.fn(() => false);
        await act(async () => {
          copyBtn.click();
          await Promise.resolve();
        });
        expect(copyBtn.classList.contains('is-fail')).toBe(true);
        expect(copyBtn.classList.contains('is-ok')).toBe(false);
        expect(copyBtn.textContent).toContain('复制失败');
        expect(copyBtn.getAttribute('style')).toBeNull();
        expect(copyBtn.style.color).toBe('');
      } finally {
        if (origClipboard) {
          Object.defineProperty(navigator, 'clipboard', origClipboard);
        } else {
          delete (navigator as { clipboard?: unknown }).clipboard;
        }
        if (origExec !== undefined) {
          (document as { execCommand?: (cmd: string) => boolean }).execCommand = origExec;
        } else {
          delete (document as { execCommand?: (cmd: string) => boolean }).execCommand;
        }
      }
    });
  });

  describe('6-Theme, Mobile 320px/375px & Cascade CSS Checks (theme.css)', () => {
    const themeCss = fs
      .readFileSync(path.resolve(__dirname, '../../../styles/theme.css'), 'utf8')
      .replace(/\r\n/g, '\n');

    it('gates .cc-mini-btn.is-ok/.is-fail hover rules inside @media (hover: hover), removes .cc-md-copy:hover from coarse reset, and styles .cc-md-copy.v3-inline-confirm-danger with var(--redwash)', () => {
      const hoverMediaBodies = extractBalancedMediaBodies(themeCss, /@media\s*\(hover:\s*hover\)\s*\{/).join('\n');
      expect(hoverMediaBodies).toMatch(
        /\.cc-mini-btn\.is-ok:hover:not\(:disabled\)\s*\{[^}]*color:\s*var\(--green\)\s*;/s,
      );
      expect(hoverMediaBodies).toMatch(
        /\.cc-mini-btn\.is-fail:hover:not\(:disabled\)\s*\{[^}]*color:\s*var\(--red\)\s*;/s,
      );

      // Coarse-pointer hover neutralization block MUST NOT reset .cc-md-copy:hover to transparent
      const coarseMediaBodies = extractBalancedMediaBodies(
        themeCss,
        /@media\s*\(hover:\s*none\),\s*\(pointer:\s*coarse\)\s*\{/,
      ).join('\n');
      const transparentResetBlocks = Array.from(
        coarseMediaBodies.matchAll(/([^{}]+)\{\s*background:\s*transparent\s*!important\s*;\s*\}/g),
      ).map((m) => m[1] ?? '');
      expect(transparentResetBlocks.length).toBeGreaterThan(0);
      for (const selectorList of transparentResetBlocks) {
        expect(selectorList).not.toContain('.cc-md-copy:hover');
      }

      // .cc-md-copy.v3-inline-confirm-danger styled with var(--redwash)
      expect(themeCss).toMatch(
        /\.cc-md-copy\.v3-inline-confirm-danger\s*\{[^}]*background:\s*var\(--redwash\)\s*!important\s*;/s,
      );
    });

    it('enforces 36px .v3-find-input in both <=640px and coarse-pointer media queries plus high-contrast ::highlight(cc-find-current)', () => {
      const max640Bodies = extractBalancedMediaBodies(themeCss, /@media\s*\(max-width:\s*640px\)\s*\{/).join('\n');
      const coarseBodies = extractBalancedMediaBodies(
        themeCss,
        /@media\s*\(hover:\s*none\),\s*\(pointer:\s*coarse\)\s*\{/,
      ).join('\n');

      expect(max640Bodies).toMatch(/\.v3-find-input\s*\{[^}]*height:\s*36px\s*!important\s*;/s);
      expect(coarseBodies).toMatch(/\.v3-find-input\s*\{[^}]*height:\s*36px\s*!important\s*;/s);

      expect(themeCss).toMatch(
        /::highlight\(cc-find-current\)\s*\{[^}]*background-color:\s*#fbbf24\s*;[^}]*color:\s*#09090b\s*;/s,
      );
    });

    it('guards Mermaid centering, centered .v3-jump-bottom-btn, code-lines opacity, Monochrome Light h2 border, and mobile 768px split table first-child rules', () => {
      // 1. .v3-mermaid-svg has NO justify-content: center; .v3-mermaid-svg svg uses margin-inline: auto; max-width: none;
      const mermaidSvgBlocks = Array.from(themeCss.matchAll(/\.v3-mermaid-svg\s*\{([^}]*)\}/g)).map(
        (m) => m[1] ?? '',
      );
      expect(mermaidSvgBlocks.length).toBeGreaterThan(0);
      for (const body of mermaidSvgBlocks) {
        expect(body).not.toMatch(/justify-content:\s*center/);
      }
      expect(themeCss).toMatch(
        /\.v3-mermaid-svg\s+svg\s*\{[^}]*margin-inline:\s*auto\s*;[^}]*max-width:\s*none\s*;/s,
      );

      // 2. .v3-jump-bottom-btn centered via left: 50% (desktop + mobile <=640px)
      expect(themeCss).toMatch(
        /(?:^|\n)\.v3-jump-bottom-btn\s*\{[^}]*left:\s*50%\s*;[^}]*transform:\s*translateX\(-50%\)\s*;/s,
      );
      const max640Bodies = extractBalancedMediaBodies(themeCss, /@media\s*\(max-width:\s*640px\)\s*\{/).join('\n');
      expect(max640Bodies).toMatch(
        /\.v3-jump-bottom-btn\s*\{[^}]*left:\s*50%\s*;[^}]*transform:\s*translateX\(-50%\)\s*;/s,
      );

      // 3. .cc-md-codebar .cc-md-code-lines overrides opacity: 1
      expect(themeCss).toMatch(/\.cc-md-codebar\s+\.cc-md-code-lines\s*\{[^}]*opacity:\s*1\s*;/s);

      // 4. Monochrome Light .cc-md-heading.h-lv2 removes bottom border
      expect(themeCss).toMatch(
        /\[data-theme-preset='monochrome'\]\[data-theme='light'\]\s+\.cc-md-heading\.h-lv2\s*\{[^}]*border-bottom:\s*0\s*;/s,
      );

      // 5. Mobile @media (max-width: 768px) splits th:first-child (nowrap) from td:first-child (normal + anywhere)
      const max768Bodies = extractBalancedMediaBodies(themeCss, /@media\s*\(max-width:\s*768px\)\s*\{/).join('\n');
      expect(max768Bodies).toMatch(
        /\.cc-md\s+table\s+th:first-child\s*\{[^}]*white-space:\s*nowrap\s*;/s,
      );
      expect(max768Bodies).toMatch(
        /\.cc-md\s+table\s+td:first-child\s*\{[^}]*white-space:\s*normal\s*;[^}]*overflow-wrap:\s*anywhere\s*;/s,
      );
    });
  });
});
