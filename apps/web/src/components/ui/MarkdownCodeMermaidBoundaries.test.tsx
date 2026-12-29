// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getHighlightSkipReason,
  highlightCodeHtml,
  MAX_SINGLE_LINE_CHARS,
} from './CodeHighlight';
import {
  appendCacheBust,
  extractReferencedLocalImagesAll,
  MarkdownContent,
  parseTableAlignments,
} from './MarkdownContent';
import {
  MERMAID_LOAD_TIMEOUT_MS,
  MermaidBlock,
  serializeMermaidSvgForLightbox,
} from './MermaidBlock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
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
    for (let i = openBraceIdx; i < css.length; i += 1) {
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

function stripBalancedMediaBlocks(css: string, mediaHeaderRe: RegExp): string {
  const flags = mediaHeaderRe.flags.includes('g') ? mediaHeaderRe.flags : `${mediaHeaderRe.flags}g`;
  const re = new RegExp(mediaHeaderRe.source, flags);
  const ranges: Array<[number, number]> = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(css)) !== null) {
    const openBraceIdx = css.indexOf('{', match.index + match[0].length - 1);
    if (openBraceIdx < 0) continue;
    let depth = 0;
    let endIdx = -1;
    for (let i = openBraceIdx; i < css.length; i += 1) {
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
      ranges.push([match.index, endIdx + 1]);
    }
  }
  let out = css;
  for (let i = ranges.length - 1; i >= 0; i -= 1) {
    const [start, end] = ranges[i]!;
    out = out.slice(0, start) + out.slice(end);
  }
  return out;
}

function stubExecCommandCopy(): {
  setResult: (ok: boolean) => void;
  restore: () => void;
} {
  const origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const origExec = (document as { execCommand?: (cmd: string) => boolean }).execCommand;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
  let nextResult = true;
  (document as { execCommand?: (cmd: string) => boolean }).execCommand = vi.fn(() => nextResult);
  return {
    setResult(ok: boolean) {
      nextResult = ok;
    },
    restore() {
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
    },
  };
}

const mountedRoots: Root[] = [];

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
  delete window.mermaid;
  for (const script of Array.from(
    document.head.querySelectorAll('script[src="/vendor/mermaid.min.js"]'),
  )) {
    script.remove();
  }
  document.body.innerHTML = '';
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.removeAttribute('data-theme-preset');
  document.documentElement.className = '';
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Round 17 — Markdown, CodeHighlight, Mermaid & Typography Boundaries', () => {
  describe('CodeHighlight.tsx Boundaries', () => {
    it('resolves and highlights all 14 newly registered zero-cost aliases without returning unsupported', () => {
      const aliasSamples: Array<[string, string]> = [
        ['mts', 'export const count: number = 42;'],
        ['cts', 'export interface Config { readonly port: number; }'],
        ['mjs', 'export function greet(name) { return `hi ${name}`; }'],
        ['cjs', 'const fs = require("node:fs"); module.exports = fs;'],
        ['fish', 'set -x NODE_ENV production\necho $NODE_ENV'],
        ['console', 'if [ -f .env ]; then echo "ready $USER"; fi'],
        ['jsonc', '{"name": "cc-agent", "enabled": true, "port": 3000}'],
        ['json5', '{"name": "cc-agent", "retry": 3, "strict": false}'],
        ['scss', '.card { color: #1a1a1a; padding: 12px; }'],
        ['less', '.panel { background: #ffffff; border: 1px solid #ccc; }'],
        ['mdx', '# Heading\n\n- **Bold** item with `code`'],
        ['env', 'DATABASE_URL=postgres://localhost/cc\nPORT=3000'],
        ['dotenv', 'API_TOKEN=secret_value\nDEBUG=true'],
        ['properties', 'server.port=8080\nlogging.level=INFO'],
      ];

      for (const [alias, sample] of aliasSamples) {
        expect(getHighlightSkipReason(sample, alias), `skipReason(${alias})`).toBeNull();
        const html = highlightCodeHtml(sample, alias);
        expect(html, `highlightCodeHtml(${alias})`).not.toBeNull();
        expect(html, `hljs spans for ${alias}`).toContain('hljs-');
      }

      // Sanity check: truly unknown languages still return 'unsupported'
      expect(getHighlightSkipReason('hello world', 'definitely-unknown-lang')).toBe('unsupported');
    });

    it('skips minified single-line code > MAX_SINGLE_LINE_CHARS (10_000) without counting CR on CRLF lines and renders plain text + 未高亮 badge', () => {
      expect(MAX_SINGLE_LINE_CHARS).toBe(10_000);

      // Exact 10_000-char line terminated by CRLF must NOT count \r toward MAX_SINGLE_LINE_CHARS
      const exactCrlf = `${'a'.repeat(10_000)}\r\nb`;
      expect(getHighlightSkipReason(exactCrlf, 'ts')).toBeNull();
      expect(highlightCodeHtml(exactCrlf, 'ts')).not.toBeNull();

      const richCrlf = `const s = "${'x'.repeat(9_987)}";\r\nconst ok = true;`;
      expect(richCrlf.split('\r\n')[0]!.length).toBe(10_000);
      expect(getHighlightSkipReason(richCrlf, 'ts')).toBeNull();
      expect(highlightCodeHtml(richCrlf, 'ts')).toContain('hljs-keyword');

      // 10_001 chars on a single line MUST skip with 'oversized'
      const oversizedLine = 'a'.repeat(10_001);
      expect(getHighlightSkipReason(oversizedLine, 'ts')).toBe('oversized');
      expect(highlightCodeHtml(oversizedLine, 'ts')).toBeNull();

      // CodeBlock falls back to plain <code> (no .hljs) and renders 未高亮 badge
      const minifiedPayload = `const blob = "${'m'.repeat(10_005)}";`;
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(<MarkdownContent text={`\`\`\`js\n${minifiedPayload}\n\`\`\``} />);
      });

      const codeEl = container.querySelector<HTMLElement>('pre.cc-md-pre code')!;
      expect(codeEl).toBeTruthy();
      expect(codeEl.classList.contains('hljs')).toBe(false);
      expect(codeEl.textContent).toBe(minifiedPayload);

      const badges = Array.from(container.querySelectorAll<HTMLElement>('.cc-md-code-lines')).map(
        (el) => el.textContent?.trim(),
      );
      expect(badges).toContain('未高亮');
    });
  });

  describe('MermaidBlock.tsx Boundaries', () => {
    it('serializes concurrent MermaidBlock mounts sequentially via microtask queue and isolates Diagram 1 failures so Diagram 2 still renders', async () => {
      const events: string[] = [];
      const d1 = createDeferred<{ svg: string }>();
      const d2 = createDeferred<{ svg: string }>();
      const d3 = createDeferred<{ svg: string }>();
      const d4 = createDeferred<{ svg: string }>();

      window.mermaid = {
        initialize: vi.fn(() => {
          events.push('init');
        }),
        render: vi.fn((_id: string, text: string) => {
          events.push(`render:${text}`);
          if (text.includes('D1')) return d1.promise;
          if (text.includes('D2')) return d2.promise;
          if (text.includes('D3')) return d3.promise;
          return d4.promise;
        }),
      };

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      try {
        // Pair 1: Both succeed strictly sequentially (D2 waits for D1 to resolve)
        await act(async () => {
          root.render(
            <div>
              <MermaidBlock code={'graph LR\n  D1 --> B'} />
              <MermaidBlock code={'graph LR\n  D2 --> C'} />
            </div>,
          );
          await Promise.resolve();
        });

        expect(events).toEqual(['init', 'render:graph LR\n  D1 --> B']);

        d1.resolve({ svg: '<svg viewBox="0 0 120 40"><text>D1-OK</text></svg>' });
        await flushMicrotasks(6);

        expect(events).toEqual([
          'init',
          'render:graph LR\n  D1 --> B',
          'init',
          'render:graph LR\n  D2 --> C',
        ]);

        d2.resolve({ svg: '<svg viewBox="0 0 120 40"><text>D2-OK</text></svg>' });
        await flushMicrotasks(6);

        const okWraps = container.querySelectorAll<HTMLElement>('.v3-mermaid-wrap');
        expect(okWraps[0]!.querySelector('.v3-mermaid-svg svg')?.textContent).toContain('D1-OK');
        expect(okWraps[1]!.querySelector('.v3-mermaid-svg svg')?.textContent).toContain('D2-OK');

        // Pair 2: D3 rejects while D4 is queued -> D3 falls back, D4 STILL renders cleanly
        events.length = 0;
        await act(async () => {
          root.render(
            <div>
              <MermaidBlock key="p2a" code={'graph LR\n  D3 --> X'} />
              <MermaidBlock key="p2b" code={'graph LR\n  D4 --> Y'} />
            </div>,
          );
          await Promise.resolve();
        });

        expect(events).toEqual(['init', 'render:graph LR\n  D3 --> X']);

        d3.reject(new Error('Parse error on line 1'));
        await flushMicrotasks(6);

        expect(events).toEqual([
          'init',
          'render:graph LR\n  D3 --> X',
          'init',
          'render:graph LR\n  D4 --> Y',
        ]);

        d4.resolve({ svg: '<svg viewBox="0 0 120 40"><text>D4-OK</text></svg>' });
        await flushMicrotasks(6);

        const wraps = container.querySelectorAll<HTMLElement>('.v3-mermaid-wrap');
        expect(wraps).toHaveLength(2);
        expect(wraps[0]!.querySelector('.v3-mermaid-err-pill')).toBeTruthy();
        expect(wraps[0]!.querySelector('[role="alert"]')).toBeTruthy();
        expect(wraps[1]!.querySelector('.v3-mermaid-err-pill')).toBeNull();
        expect(wraps[1]!.querySelector('.v3-mermaid-svg svg')?.textContent).toContain('D4-OK');
      } finally {
        d1.resolve({ svg: '<svg/>' });
        d2.resolve({ svg: '<svg/>' });
        d3.resolve({ svg: '<svg/>' });
        d4.resolve({ svg: '<svg/>' });
      }
    });

    it('guards empty/whitespace streaming code calmly without calling mermaid.render and clears stale SVG on valid -> empty transition', async () => {
      const renderMock = vi.fn(async () => ({
        svg: '<svg viewBox="0 0 100 40"><text>LIVE</text></svg>',
      }));
      window.mermaid = {
        initialize: vi.fn(),
        render: renderMock,
      };

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      await act(async () => {
        root.render(<MermaidBlock code={'   \n\t  '} />);
      });
      await flushMicrotasks(4);

      const emptyEl = container.querySelector<HTMLElement>('.v3-mermaid-empty');
      expect(emptyEl).toBeTruthy();
      expect(emptyEl!.getAttribute('role')).toBe('status');
      expect(emptyEl!.textContent).toContain('等待 Mermaid 图表内容…');
      expect(container.querySelector('.v3-mermaid-err-pill')).toBeNull();
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(renderMock).not.toHaveBeenCalled();

      // Transition empty -> valid renders SVG
      await act(async () => {
        root.render(<MermaidBlock code={'graph TD\n  A --> B'} />);
      });
      await flushMicrotasks(6);

      expect(renderMock).toHaveBeenCalledTimes(1);
      expect(container.querySelector('.v3-mermaid-svg svg')?.textContent).toContain('LIVE');
      expect(container.querySelector('.v3-mermaid-empty')).toBeNull();

      // Transition valid -> empty clears stale SVG without calling mermaid.render or flashing error
      await act(async () => {
        root.render(<MermaidBlock code={'\n   '} />);
      });
      await flushMicrotasks(4);

      expect(renderMock).toHaveBeenCalledTimes(1);
      expect(container.querySelector('.v3-mermaid-svg')).toBeNull();
      expect(container.querySelector('.v3-mermaid-empty')?.textContent).toContain('等待 Mermaid 图表内容…');
      expect(container.querySelector('.v3-mermaid-err-pill')).toBeNull();
    });

    it('reuses cached render signature across 源码 <-> 图表 toggles when unchanged and re-renders when theme or code changes', async () => {
      document.documentElement.setAttribute('data-theme', 'dark');
      document.documentElement.dataset.themePreset = 'song_zen';

      let callNum = 0;
      const renderMock = vi.fn(async () => {
        callNum += 1;
        return { svg: `<svg viewBox="0 0 120 40"><text>v${callNum}</text></svg>` };
      });
      window.mermaid = {
        initialize: vi.fn(),
        render: renderMock,
      };

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      await act(async () => {
        root.render(<MermaidBlock code={'graph LR\n  A --> B'} />);
      });
      await flushMicrotasks(6);
      expect(renderMock).toHaveBeenCalledTimes(1);
      expect(container.querySelector('.v3-mermaid-svg')?.textContent).toContain('v1');

      const findToggleBtn = () =>
        Array.from(container.querySelectorAll<HTMLButtonElement>('button.cc-md-copy')).find(
          (b) => b.textContent?.trim() === '源码' || b.textContent?.trim() === '图表',
        )!;

      // Toggle 源码 -> 图表 with unchanged code & theme: MUST NOT re-invoke mermaid.render
      act(() => findToggleBtn().click());
      expect(container.querySelector('pre.cc-md-pre')).toBeTruthy();
      expect(container.querySelector('.v3-mermaid-svg')).toBeNull();

      act(() => findToggleBtn().click());
      await flushMicrotasks(4);
      expect(renderMock).toHaveBeenCalledTimes(1);
      expect(container.querySelector('.v3-mermaid-svg')?.textContent).toContain('v1');

      // Toggle to 源码, mutate theme preset while in source view, toggle back to 图表 -> MUST re-render
      act(() => findToggleBtn().click());
      await act(async () => {
        document.documentElement.dataset.themePreset = 'monochrome';
        await Promise.resolve();
      });
      act(() => findToggleBtn().click());
      await flushMicrotasks(6);
      expect(renderMock).toHaveBeenCalledTimes(2);
      expect(container.querySelector('.v3-mermaid-svg')?.textContent).toContain('v2');

      // Toggle to 源码, update code prop while in source view, toggle back to 图表 -> MUST re-render
      act(() => findToggleBtn().click());
      await act(async () => {
        root.render(<MermaidBlock code={'graph LR\n  A --> C'} />);
      });
      act(() => findToggleBtn().click());
      await flushMicrotasks(6);
      expect(renderMock).toHaveBeenCalledTimes(3);
      expect(container.querySelector('.v3-mermaid-svg')?.textContent).toContain('v3');
    });

    it('cleans up body-leaked #id and #did orphan nodes on both success and failure while preserving valid SVG inside .v3-mermaid-svg', async () => {
      const capturedIds: string[] = [];
      let shouldFail = false;

      window.mermaid = {
        initialize: vi.fn(),
        render: vi.fn(async (id: string) => {
          capturedIds.push(id);
          // Simulate mermaid v10/v11 leaking temporary scratch/error nodes directly under document.body
          const leakMain = document.createElement('div');
          leakMain.id = id;
          leakMain.className = 'mermaid-leaked-main';
          document.body.appendChild(leakMain);

          const leakScratch = document.createElement('div');
          leakScratch.id = `d${id}`;
          leakScratch.className = 'mermaid-leaked-scratch';
          document.body.appendChild(leakScratch);

          if (shouldFail) {
            throw new Error('Syntax error in text');
          }
          return { svg: `<svg id="${id}" viewBox="0 0 100 40"><rect width="100" height="40"/></svg>` };
        }),
      };

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      // 1. Success path: body leaks removed, valid SVG with same id inside .v3-mermaid-svg untouched
      await act(async () => {
        root.render(<MermaidBlock code={'graph LR\n  X --> Y'} />);
      });
      await flushMicrotasks(6);

      const okId = capturedIds[0]!;
      expect(okId).toBeTruthy();
      expect(document.querySelector('.mermaid-leaked-main')).toBeNull();
      expect(document.getElementById(`d${okId}`)).toBeNull();
      const validSvg = container.querySelector<SVGElement>('.v3-mermaid-svg svg');
      expect(validSvg).toBeTruthy();
      expect(validSvg!.getAttribute('id')).toBe(okId);
      expect(document.getElementById(okId)).toBe(validSvg);

      // 2. Error path: both #id and #did body leaks removed completely
      shouldFail = true;
      await act(async () => {
        root.render(<MermaidBlock code="invalid %%% mermaid" />);
      });
      await flushMicrotasks(6);

      const errId = capturedIds[1]!;
      expect(errId).toBeTruthy();
      expect(document.getElementById(errId)).toBeNull();
      expect(document.getElementById(`d${errId}`)).toBeNull();
      expect(container.querySelector('.v3-mermaid-err-pill')).toBeTruthy();
    });

    it('times out stalled script load after MERMAID_LOAD_TIMEOUT_MS (12_000ms), removes stalled script, and recovers via 重试渲染', async () => {
      vi.useFakeTimers();
      expect(MERMAID_LOAD_TIMEOUT_MS).toBe(12_000);
      delete window.mermaid;

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(<MermaidBlock code={'graph TD\n  Start --> End'} />);
      });

      const firstScripts = document.head.querySelectorAll<HTMLScriptElement>(
        'script[src="/vendor/mermaid.min.js"]',
      );
      expect(firstScripts).toHaveLength(1);
      const stalledScript = firstScripts[0]!;

      // Just before 12_000ms: still waiting, script still attached
      await act(async () => {
        vi.advanceTimersByTime(MERMAID_LOAD_TIMEOUT_MS - 1);
        await Promise.resolve();
      });
      expect(stalledScript.isConnected).toBe(true);
      expect(container.querySelector('[role="alert"]')).toBeNull();

      // Reach 12_000ms: stalled script removed, timeout error + 重试渲染 surfaced
      await act(async () => {
        vi.advanceTimersByTime(1);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(stalledScript.isConnected).toBe(false);
      expect(document.head.querySelector('script[src="/vendor/mermaid.min.js"]')).toBeNull();
      const alertEl = container.querySelector<HTMLElement>('[role="alert"]');
      expect(alertEl).toBeTruthy();
      expect(alertEl!.textContent).toContain('加载超时');
      // Load failures must not expose raw syntax-error details disclosure
      expect(container.querySelector('.v3-mermaid-err-details')).toBeNull();

      const retryBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="重试渲染 Mermaid 图表"]',
      )!;
      expect(retryBtn).toBeTruthy();
      expect(retryBtn.textContent?.trim()).toBe('重试渲染');

      // Click 重试渲染 -> creates a fresh <script>, simulates successful load, recovers diagram
      act(() => {
        retryBtn.click();
      });

      const retryScripts = document.head.querySelectorAll<HTMLScriptElement>(
        'script[src="/vendor/mermaid.min.js"]',
      );
      expect(retryScripts).toHaveLength(1);
      const freshScript = retryScripts[0]!;
      expect(freshScript).not.toBe(stalledScript);

      window.mermaid = {
        initialize: vi.fn(),
        render: vi.fn(async () => ({
          svg: '<svg viewBox="0 0 140 50"><text>RECOVERED</text></svg>',
        })),
      };

      await act(async () => {
        freshScript.onload?.(new Event('load'));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.querySelector('.v3-mermaid-svg svg')?.textContent).toContain('RECOVERED');
    });

    it('serializeMermaidSvgForLightbox synthesizes explicit numeric width/height from comma/space/float viewBox without clobbering style max-width', () => {
      // 1. Comma-separated float viewBox with percentage width="100%" and existing style="max-width: 100%; height: auto;"
      const commaSvg =
        '<svg id="m1" width="100%" viewBox="0, 0, 480.5, 210.25" style="max-width: 100%; height: auto;"><g><text>A</text></g></svg>';
      const out1 = serializeMermaidSvgForLightbox(commaSvg, '#efe6d3');
      const open1 = out1.match(/<svg\b[^>]*>/i)?.[0] ?? '';

      expect(open1).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(open1).toMatch(/\bwidth="480\.5"/);
      expect(open1).toMatch(/\bheight="210\.25"/);
      expect(open1).not.toContain('width="100%"');
      // Must preserve style max-width & height: auto intact inside a SINGLE merged style attribute
      expect((open1.match(/\bstyle="/gi) ?? []).length).toBe(1);
      expect(open1).toContain('max-width: 100%; height: auto;');
      expect(open1).toContain('background-color: #efe6d3;');
      expect(open1).toContain('font-family:');

      // 2. Space-separated floats with omitted width & height attributes
      const omittedSvg = '<svg viewBox="0 0 320.756 140.444"><rect width="320" height="140"/></svg>';
      const out2 = serializeMermaidSvgForLightbox(omittedSvg, '#0b0d12');
      const open2 = out2.match(/<svg\b[^>]*>/i)?.[0] ?? '';
      expect(open2).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(open2).toMatch(/\bwidth="320\.76"/);
      expect(open2).toMatch(/\bheight="140\.44"/);
      expect((open2.match(/\bstyle="/gi) ?? []).length).toBe(1);
      expect(open2).toContain('background-color: #0b0d12;');

      // 3. Existing positive absolute numeric dimensions & xmlns are preserved
      const explicitSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="600px" height="240" viewBox="0 0 300 120"><g/></svg>';
      const out3 = serializeMermaidSvgForLightbox(explicitSvg, '#f7f7f8');
      const open3 = out3.match(/<svg\b[^>]*>/i)?.[0] ?? '';
      expect((open3.match(/\bxmlns=/gi) ?? []).length).toBe(1);
      expect(open3).toContain('width="600px"');
      expect(open3).toContain('height="240"');
    });

    it('enforces MermaidBlock A11y: aria-pressed toggle, contextual aria-labels, polite copy receipts (ok/fail), and zero-inline-style error details', async () => {
      const clipboard = stubExecCommandCopy();
      let failRender = false;
      window.mermaid = {
        initialize: vi.fn(),
        render: vi.fn(async () => {
          if (failRender) {
            throw new Error('Lexical error on line 2. Unrecognized text.');
          }
          return { svg: '<svg viewBox="0 0 120 40"><rect/></svg>' };
        }),
      };

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      try {
        await act(async () => {
          root.render(<MermaidBlock code={'graph LR\n  A --> B'} onZoomImage={() => {}} />);
        });
        await flushMicrotasks(6);

        // Contextual aria-labels & aria-pressed="false" in diagram view
        expect(container.querySelector('button[aria-label="放大查看 Mermaid 图表"]')).toBeTruthy();
        expect(container.querySelector('.v3-mermaid-svg[role="img"][aria-label="Mermaid 图表"]')).toBeTruthy();

        const sourceToggle = container.querySelector<HTMLButtonElement>(
          'button[aria-label="查看 Mermaid 源码"]',
        )!;
        expect(sourceToggle).toBeTruthy();
        expect(sourceToggle.getAttribute('aria-pressed')).toBe('false');

        // Switch to source view -> aria-pressed="true" + updated aria-label
        act(() => sourceToggle.click());
        const diagramToggle = container.querySelector<HTMLButtonElement>(
          'button[aria-label="切换为 Mermaid 图表视图"]',
        )!;
        expect(diagramToggle).toBeTruthy();
        expect(diagramToggle.getAttribute('aria-pressed')).toBe('true');

        // Copy success & failure announce through aria-live="polite" .cc-sr-only receipt
        const copyBtn = container.querySelector<HTMLButtonElement>(
          'button[aria-label="复制 Mermaid 源码"]',
        )!;
        const liveRegion = container.querySelector<HTMLElement>(
          '.v3-mermaid-head .cc-sr-only[role="status"][aria-live="polite"]',
        )!;
        expect(liveRegion).toBeTruthy();
        expect(liveRegion.textContent).toBe('');

        clipboard.setResult(true);
        await act(async () => {
          copyBtn.click();
          await Promise.resolve();
        });
        expect(liveRegion.textContent).toBe('已复制 Mermaid 源码');

        clipboard.setResult(false);
        await act(async () => {
          copyBtn.click();
          await Promise.resolve();
        });
        expect(liveRegion.textContent).toBe('复制 Mermaid 源码失败');

        // Trigger syntax error -> semantic details/summary/pre with ZERO inline styles
        failRender = true;
        await act(async () => {
          root.render(<MermaidBlock code="graph BROKEN ???" onZoomImage={() => {}} />);
        });
        act(() => diagramToggle.click());
        await flushMicrotasks(6);

        const errDetails = container.querySelector<HTMLElement>('details.v3-mermaid-err-details')!;
        const errSummary = container.querySelector<HTMLElement>('summary.v3-mermaid-err-summary')!;
        const errPre = container.querySelector<HTMLElement>('pre.v3-mermaid-err-pre')!;
        expect(errDetails).toBeTruthy();
        expect(errSummary).toBeTruthy();
        expect(errPre).toBeTruthy();
        expect(errPre.textContent).toContain('Lexical error on line 2');
        expect(errDetails.getAttribute('style')).toBeNull();
        expect(errSummary.getAttribute('style')).toBeNull();
        expect(errPre.getAttribute('style')).toBeNull();
      } finally {
        clipboard.restore();
      }
    });
  });

  describe('MarkdownContent.tsx Boundaries', () => {
    it('CodeBlock handles >48 -> <=48 shrinkage without "0 行", disarms runMultiConfirm & clears sentToTerm on code change, and keeps sr-only receipt inside .cc-md-codebar', async () => {
      const clipboard = stubExecCommandCopy();
      const onRun = vi.fn();
      const longBash = Array.from({ length: 60 }, (_, idx) => `echo line_${idx + 1}`).join('\n');
      const shrunk24Bash = Array.from({ length: 24 }, (_, idx) => `echo shrunk_${idx + 1}`).join('\n');

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      try {
        act(() => {
          root.render(
            <MarkdownContent text={`\`\`\`bash\n${longBash}\n\`\`\``} onRunCommandInTerminal={onRun} />,
          );
        });

        const codebar = container.querySelector<HTMLElement>('.cc-md-codebar')!;
        const pre = container.querySelector<HTMLElement>('pre.cc-md-pre')!;
        const hintBtn = container.querySelector<HTMLButtonElement>('button.cc-md-collapsed-hint')!;
        const srReceipt = codebar.querySelector<HTMLElement>('.cc-sr-only[role="status"][aria-live="polite"]')!;
        const copyBtn = codebar.querySelector<HTMLButtonElement>('button.cc-md-copy[title="复制代码"]')!;

        // .cc-sr-only sits inside .cc-md-codebar so pre.nextElementSibling remains button.cc-md-collapsed-hint
        expect(srReceipt).toBeTruthy();
        expect(pre.nextElementSibling).toBe(hintBtn);
        expect(copyBtn.getAttribute('style')).toBeNull();

        // Copy ok & fail update polite sr-only receipt without inline styles
        clipboard.setResult(true);
        await act(async () => {
          copyBtn.click();
          await Promise.resolve();
        });
        expect(srReceipt.textContent).toBe('已复制代码');
        expect(copyBtn.getAttribute('style')).toBeNull();

        clipboard.setResult(false);
        await act(async () => {
          copyBtn.click();
          await Promise.resolve();
        });
        expect(srReceipt.textContent).toBe('复制代码失败');
        expect(copyBtn.getAttribute('style')).toBeNull();

        // Arm multi-line terminal confirmation
        const findRunBtn = () =>
          Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-md-codebar button.cc-md-copy')).find(
            (b) =>
              b.textContent?.includes('终端') ||
              b.textContent?.includes('确认执行') ||
              b.textContent?.includes('已发送'),
          )!;

        act(() => findRunBtn().click());
        expect(onRun).not.toHaveBeenCalled();
        expect(findRunBtn().textContent).toContain('确认执行 60 行？');
        expect(findRunBtn().classList.contains('v3-inline-confirm-danger')).toBe(true);

        // Shrink 60 lines -> 24 lines (<= 48): MUST NOT render "0 行" button AND MUST disarm confirm
        act(() => {
          root.render(
            <MarkdownContent text={`\`\`\`bash\n${shrunk24Bash}\n\`\`\``} onRunCommandInTerminal={onRun} />,
          );
        });

        expect(container.querySelector('button.cc-md-collapsed-hint')).toBeNull();
        expect(container.textContent).not.toContain('0 行');
        expect(findRunBtn().textContent).toContain('终端');
        expect(findRunBtn().classList.contains('v3-inline-confirm-danger')).toBe(false);

        // Single-line send sets sentToTerm ('已发送' + .is-active); changing code clears sentToTerm immediately
        act(() => {
          root.render(
            <MarkdownContent text={'```bash\necho first\n```'} onRunCommandInTerminal={onRun} />,
          );
        });
        act(() => findRunBtn().click());
        expect(onRun).toHaveBeenCalledWith('echo first');
        expect(findRunBtn().textContent).toContain('已发送');
        expect(findRunBtn().classList.contains('is-active')).toBe(true);

        act(() => {
          root.render(
            <MarkdownContent text={'```bash\necho second\n```'} onRunCommandInTerminal={onRun} />,
          );
        });
        expect(findRunBtn().textContent).toContain('终端');
        expect(findRunBtn().textContent).not.toContain('已发送');
        expect(findRunBtn().classList.contains('is-active')).toBe(false);
      } finally {
        clipboard.restore();
      }
    });

    it('appendCacheBust preserves #hash, deduplicates _r, leaves data:/blob:/foo_r intact; External/Local/Gallery images recover on src/text change', () => {
      // 1. appendCacheBust pure boundaries
      expect(appendCacheBust('https://cdn.example.com/a.png?w=320#top', 1)).toBe(
        'https://cdn.example.com/a.png?w=320&_r=1#top',
      );
      expect(appendCacheBust('https://cdn.example.com/a.png?_r=1&q=80#sec', 2)).toBe(
        'https://cdn.example.com/a.png?q=80&_r=2#sec',
      );
      expect(appendCacheBust('https://cdn.example.com/a.png?_r#frag', 3)).toBe(
        'https://cdn.example.com/a.png?_r=3#frag',
      );
      expect(appendCacheBust('https://cdn.example.com/a.png?foo_r=1#frag', 2)).toBe(
        'https://cdn.example.com/a.png?foo_r=1&_r=2#frag',
      );
      expect(appendCacheBust('data:image/png;base64,AAAA', 2)).toBe('data:image/png;base64,AAAA');
      expect(appendCacheBust('DATA:image/svg+xml,<svg/>', 2)).toBe('DATA:image/svg+xml,<svg/>');
      expect(appendCacheBust('blob:https://app.example.com/id-1', 2)).toBe(
        'blob:https://app.example.com/id-1',
      );
      expect(appendCacheBust('https://cdn.example.com/a.png', 0)).toBe(
        'https://cdn.example.com/a.png',
      );

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      // 2. ExternalMarkdownImage: fail -> retry appends _r=1 -> src change resets failed & retryTick
      act(() => {
        root.render(<MarkdownContent text="![外链图](https://cdn.example.com/v1.png#p)" />);
      });
      const extImg1 = container.querySelector<HTMLImageElement>('img.cc-md-img')!;
      expect(extImg1.getAttribute('src')).toBe('https://cdn.example.com/v1.png#p');

      act(() => {
        extImg1.dispatchEvent(new Event('error'));
      });
      const retryExtBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button.cc-mini-btn')).find(
        (b) => b.textContent?.trim() === '重试',
      )!;
      expect(retryExtBtn).toBeTruthy();

      act(() => retryExtBtn.click());
      expect(container.querySelector<HTMLImageElement>('img.cc-md-img')!.getAttribute('src')).toBe(
        'https://cdn.example.com/v1.png?_r=1#p',
      );

      // Fail again, then change src -> MUST reset failed & retryTick (no stale _r=1)
      act(() => {
        container.querySelector<HTMLImageElement>('img.cc-md-img')!.dispatchEvent(new Event('error'));
      });
      expect(container.querySelector('.cc-md-local-img-fallback')).toBeTruthy();

      act(() => {
        root.render(<MarkdownContent text="![外链图](https://cdn.example.com/v2.png#p)" />);
      });
      const extImg2 = container.querySelector<HTMLImageElement>('img.cc-md-img')!;
      expect(extImg2).toBeTruthy();
      expect(extImg2.getAttribute('src')).toBe('https://cdn.example.com/v2.png#p');

      // 3. LocalImagePreviewCard: fail -> retry appends _r=1 -> src change resets failed & retryTick
      const resolveLocal = (fp: string) => `/api/tasks/t1/file-raw?path=${encodeURIComponent(fp)}`;
      act(() => {
        root.render(
          <MarkdownContent
            text="![本地图](docs/shot1.png)"
            resolveLocalImageUrl={resolveLocal}
            onOpenFilePath={() => {}}
          />,
        );
      });
      const localImg1 = container.querySelector<HTMLImageElement>('img.cc-md-local-img')!;
      act(() => {
        localImg1.dispatchEvent(new Event('error'));
      });
      const retryLocalBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button.cc-mini-btn')).find(
        (b) => b.textContent?.trim() === '重试加载',
      )!;
      expect(retryLocalBtn).toBeTruthy();

      act(() => retryLocalBtn.click());
      expect(container.querySelector<HTMLImageElement>('img.cc-md-local-img')!.getAttribute('src')).toBe(
        '/api/tasks/t1/file-raw?path=docs%2Fshot1.png&_r=1',
      );

      act(() => {
        container.querySelector<HTMLImageElement>('img.cc-md-local-img')!.dispatchEvent(new Event('error'));
      });
      expect(container.querySelector('.cc-md-local-img-fallback')).toBeTruthy();

      act(() => {
        root.render(
          <MarkdownContent
            text="![本地图](docs/shot2.png)"
            resolveLocalImageUrl={resolveLocal}
            onOpenFilePath={() => {}}
          />,
        );
      });
      const localImg2 = container.querySelector<HTMLImageElement>('img.cc-md-local-img')!;
      expect(localImg2).toBeTruthy();
      expect(localImg2.getAttribute('src')).toBe('/api/tasks/t1/file-raw?path=docs%2Fshot2.png');

      // 4. failedGalleryPaths resets when text changes
      act(() => {
        root.render(
          <MarkdownContent
            text="已生成截图 `docs/auto-preview.png`。"
            resolveLocalImageUrl={resolveLocal}
            onZoomImage={() => {}}
          />,
        );
      });
      const galImg1 = container.querySelector<HTMLImageElement>('.cc-md-local-img-gallery img')!;
      expect(galImg1).toBeTruthy();
      act(() => {
        galImg1.dispatchEvent(new Event('error'));
      });
      expect(container.querySelector('.cc-md-local-img-gallery')).toBeNull();

      act(() => {
        root.render(
          <MarkdownContent
            text="已生成截图 `docs/auto-preview.png`，请查看更新。"
            resolveLocalImageUrl={resolveLocal}
            onZoomImage={() => {}}
          />,
        );
      });
      expect(container.querySelector('.cc-md-local-img-gallery img')).toBeTruthy();
    });

    it('supports CommonMark 4-backtick nested fences, tilde fences, rejects backtick-in-info-string, nests indented ~~~~ in lists, and guards image extraction', () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      // 1. 4-backtick fence wrapping inner 3-backtick fence -> single code block, zero leaked paragraphs
      const nestedMd = [
        '````markdown',
        '外层示例：',
        '```ts',
        'const inner = 1;',
        '```',
        '````',
      ].join('\n');
      act(() => root.render(<MarkdownContent text={nestedMd} />));
      expect(container.querySelectorAll('.cc-md-codewrap')).toHaveLength(1);
      expect(container.querySelectorAll('p.cc-md-p')).toHaveLength(0);
      const nestedCodeText = container.querySelector('pre.cc-md-pre')?.textContent ?? '';
      expect(nestedCodeText).toContain('```ts');
      expect(nestedCodeText).toContain('const inner = 1;');

      // 2. Tilde fence (~~~python)
      act(() => root.render(<MarkdownContent text={'~~~python\ndef add(a, b):\n    return a + b\n~~~'} />));
      expect(container.querySelectorAll('.cc-md-codewrap')).toHaveLength(1);
      expect(container.querySelector('.cc-md-codebar')?.textContent).toContain('python');
      expect(container.querySelector('pre.cc-md-pre code.hljs')).toBeTruthy();

      // 3. Backtick in info string (```foo`bar) MUST NOT open a code fence
      act(() => root.render(<MarkdownContent text={'```foo`bar\n普通段落\n继续说明'} />));
      expect(container.querySelectorAll('.cc-md-codewrap')).toHaveLength(0);
      expect(container.querySelector('p.cc-md-p code.cc-md-inline-code')?.textContent).toBe('foo');
      expect(container.querySelector('p.cc-md-p')?.textContent).toContain('普通段落');

      // 4. Indented ~~~~ inside nested ordered list preserves single contiguous list
      const listWithTilde = [
        '1. 执行脚本',
        '   ~~~~bash',
        '   echo nested_tilde',
        '   ~~~~',
        '2. 检查结果',
      ].join('\n');
      act(() => root.render(<MarkdownContent text={listWithTilde} />));
      expect(container.querySelectorAll('.cc-md-nested-list')).toHaveLength(1);
      expect(container.querySelectorAll('.cc-md-marker.ordered')).toHaveLength(2);
      expect(container.querySelector('.cc-md-nested-codes pre.cc-md-pre')?.textContent).toContain(
        'echo nested_tilde',
      );

      // 5. extractReferencedLocalImagesAll ignores paths inside 4-backtick and tilde fences
      const imgExtractMd = [
        '````md',
        '示例：`docs/inside-4bt.png`',
        '```',
        '`docs/still-inside-4bt.png`',
        '```',
        '````',
        '~~~txt',
        '`docs/inside-tilde.png`',
        '~~~',
        '真实产物：`docs/outside-real.png`',
      ].join('\n');
      const extracted = extractReferencedLocalImagesAll(imgExtractMd).map((x) => x.path);
      expect(extracted).toEqual(['docs/outside-real.png']);
    });

    it('trims CJK punctuation around bare URLs while keeping balanced parens and enforces inLink anti-nesting across all linked constructs (loaded & error)', () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const md = [
        '看（https://example.com/a_(b)）和「https://example.com/x」。',
        '',
        '[![img](https://a.com/i.png)](https://a.com)',
        '',
        '[https://a.com](https://b.com)',
        '',
        '[**bold https://a.com**](https://b.com)',
        '',
        '[`src/app.ts`](https://b.com)',
        '',
        '[![local](./a.png)](https://b.com)',
      ].join('\n');

      act(() => {
        root.render(
          <MarkdownContent
            text={md}
            onZoomImage={() => {}}
            onOpenFilePath={() => {}}
            resolveLocalImageUrl={(fp) => `/api/raw?p=${encodeURIComponent(fp)}`}
          />,
        );
      });

      const paragraphs = Array.from(container.querySelectorAll<HTMLElement>('p.cc-md-p'));
      expect(paragraphs).toHaveLength(6);

      // 1. CJK bare URL trimming + balanced _(b) + rel="noopener noreferrer"
      const bareLinks = Array.from(paragraphs[0]!.querySelectorAll<HTMLAnchorElement>('a'));
      expect(bareLinks).toHaveLength(2);
      expect(bareLinks[0]!.getAttribute('href')).toBe('https://example.com/a_(b)');
      expect(bareLinks[0]!.textContent).toBe('https://example.com/a_(b)');
      expect(bareLinks[0]!.getAttribute('rel')).toBe('noopener noreferrer');
      expect(bareLinks[0]!.getAttribute('target')).toBe('_blank');
      expect(bareLinks[1]!.getAttribute('href')).toBe('https://example.com/x');
      expect(bareLinks[1]!.textContent).toBe('https://example.com/x');
      expect(bareLinks[1]!.getAttribute('rel')).toBe('noopener noreferrer');
      expect(paragraphs[0]!.textContent).toBe(
        '看（https://example.com/a_(b)）和「https://example.com/x」。',
      );

      // 2. [![img](https://a.com/i.png)](https://a.com) -> ZERO <button> and ZERO inner <a> both loaded & after error
      const imgLink = paragraphs[1]!.querySelector<HTMLAnchorElement>('a')!;
      expect(imgLink.getAttribute('href')).toBe('https://a.com');
      expect(imgLink.querySelectorAll('button')).toHaveLength(0);
      expect(imgLink.querySelectorAll('a')).toHaveLength(0);
      const nestedImg = imgLink.querySelector<HTMLImageElement>('img')!;
      expect(nestedImg).toBeTruthy();

      act(() => {
        nestedImg.dispatchEvent(new Event('error'));
      });
      expect(imgLink.querySelector('.cc-md-local-img-fallback')).toBeTruthy();
      expect(imgLink.querySelectorAll('button')).toHaveLength(0);
      expect(imgLink.querySelectorAll('a')).toHaveLength(0);

      // 3. [https://a.com](https://b.com) -> ZERO inner <a>
      const urlInLink = paragraphs[2]!.querySelector<HTMLAnchorElement>('a')!;
      expect(urlInLink.getAttribute('href')).toBe('https://b.com');
      expect(urlInLink.textContent).toBe('https://a.com');
      expect(urlInLink.querySelectorAll('a')).toHaveLength(0);

      // 4. [**bold https://a.com**](https://b.com) -> <strong> intact, ZERO inner <a>
      const boldUrlLink = paragraphs[3]!.querySelector<HTMLAnchorElement>('a')!;
      expect(boldUrlLink.getAttribute('href')).toBe('https://b.com');
      expect(boldUrlLink.querySelector('strong')?.textContent).toBe('bold https://a.com');
      expect(boldUrlLink.querySelectorAll('a')).toHaveLength(0);

      // 5. [`src/app.ts`](https://b.com) -> <code> intact, ZERO <button>
      const fileCodeLink = paragraphs[4]!.querySelector<HTMLAnchorElement>('a')!;
      expect(fileCodeLink.getAttribute('href')).toBe('https://b.com');
      expect(fileCodeLink.querySelector('code')?.textContent).toBe('src/app.ts');
      expect(fileCodeLink.querySelectorAll('button')).toHaveLength(0);
      expect(fileCodeLink.querySelectorAll('a')).toHaveLength(0);

      // 6. [![local](./a.png)](https://b.com) -> inert <code>, ZERO <button> and ZERO inner <a>
      const localImgLink = paragraphs[5]!.querySelector<HTMLAnchorElement>('a')!;
      expect(localImgLink.getAttribute('href')).toBe('https://b.com');
      expect(localImgLink.querySelector('code.cc-md-local-ref')).toBeTruthy();
      expect(localImgLink.querySelectorAll('button')).toHaveLength(0);
      expect(localImgLink.querySelectorAll('a')).toHaveLength(0);
    });

    it('applies GFM table column alignments (.is-align-left/center/right) and CSS-variable --md-indent-level instead of inline paddingLeft', () => {
      expect(parseTableAlignments('|:---|:---:|---:|---|')).toEqual([
        'left',
        'center',
        'right',
        null,
      ]);

      const md = [
        '| 名称 | 状态 | 耗时 | 备注 |',
        '|:---|:---:|---:|---|',
        '| alpha | OK | 12ms | 无 |',
        '',
        '- 一级项',
        '  - 二级项',
        '    - 三级项',
      ].join('\n');

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => root.render(<MarkdownContent text={md} />));

      const ths = Array.from(container.querySelectorAll<HTMLTableCellElement>('table.cc-md-table th'));
      const tds = Array.from(container.querySelectorAll<HTMLTableCellElement>('table.cc-md-table td'));
      expect(ths).toHaveLength(4);
      expect(tds).toHaveLength(4);

      expect(ths[0]!.classList.contains('is-align-left')).toBe(true);
      expect(ths[1]!.classList.contains('is-align-center')).toBe(true);
      expect(ths[2]!.classList.contains('is-align-right')).toBe(true);
      expect(ths[3]!.className).toBe('');

      expect(tds[0]!.classList.contains('is-align-left')).toBe(true);
      expect(tds[1]!.classList.contains('is-align-center')).toBe(true);
      expect(tds[2]!.classList.contains('is-align-right')).toBe(true);
      expect(tds[3]!.className).toBe('');

      // Nested list rows use --md-indent-level CSS custom property rather than inline paddingLeft
      const rows = Array.from(container.querySelectorAll<HTMLElement>('.cc-md-nested-row'));
      expect(rows).toHaveLength(3);
      expect(rows[0]!.getAttribute('style')).toBeNull();
      expect(rows[1]!.style.getPropertyValue('--md-indent-level').trim()).toBe('1');
      expect(rows[1]!.style.paddingLeft).toBe('');
      expect(rows[2]!.style.getPropertyValue('--md-indent-level').trim()).toBe('2');
      expect(rows[2]!.style.paddingLeft).toBe('');
    });
  });

  describe('Static CSS & 6-Theme WCAG AA Hygiene', () => {
    const stylesDir = path.resolve(__dirname, '../../styles');
    const themeCss = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8').replace(/\r\n/g, '\n');
    const typographyCss = fs
      .readFileSync(path.join(stylesDir, 'timeline-typography.css'), 'utf8')
      .replace(/\r\n/g, '\n');
    const dharmaCss = fs
      .readFileSync(path.join(stylesDir, 'dharma-light.css'), 'utf8')
      .replace(/\r\n/g, '\n');

    it('gates dharma-light.css .cc-md-file-chip:hover inside @media (hover: hover) and validates timeline-typography.css Mermaid, pre, indent & table rules', () => {
      // 1. dharma-light.css: .cc-md-file-chip:hover strictly inside @media (hover: hover)
      const dharmaHoverBodies = extractBalancedMediaBodies(
        dharmaCss,
        /@media\s*\(hover:\s*hover\)\s*\{/,
      ).join('\n');
      expect(dharmaHoverBodies).toContain('.cc-md-file-chip:hover');
      const dharmaWithoutHoverMedia = stripBalancedMediaBlocks(
        dharmaCss,
        /@media\s*\(hover:\s*hover\)\s*\{/,
      );
      expect(dharmaWithoutHoverMedia).not.toContain('.cc-md-file-chip:hover');

      // 2. timeline-typography.css: .v3-mermaid-svg rules (NO justify-content: center)
      const mermaidRule = typographyCss.match(/\.v3-mermaid-svg\s*\{([^}]*)\}/)?.[1] ?? '';
      expect(mermaidRule).toMatch(/overflow-wrap:\s*normal\s*;/);
      expect(mermaidRule).toMatch(/word-break:\s*normal\s*;/);
      expect(mermaidRule).toMatch(/overscroll-behavior-x:\s*contain\s*;/);
      expect(mermaidRule).not.toMatch(/justify-content:\s*center/);

      // 3. .cc-md-pre tab-size: 4 + overscroll-behavior-x: contain
      expect(typographyCss).toMatch(/\.cc-md-pre[\s\S]*?\{[^}]*tab-size:\s*4\s*;/);
      expect(typographyCss).toMatch(
        /\.cc-md-pre,\s*\.cc-md-table-wrap\s*\{[^}]*overscroll-behavior-x:\s*contain\s*;/,
      );

      // 4. --md-indent-step (18px desktop, 12px <=480px)
      expect(typographyCss).toMatch(/\.cc-md-nested-list\s*\{[^}]*--md-indent-step:\s*18px\s*;/);
      expect(typographyCss).toMatch(
        /\.cc-md-nested-row\s*\{[^}]*padding-left:\s*calc\(var\(--md-indent-level,\s*0\)\s*\*\s*var\(--md-indent-step,\s*18px\)\)\s*;/,
      );
      const max480Bodies = extractBalancedMediaBodies(
        typographyCss,
        /@media\s*\(max-width:\s*480px\)\s*\{/,
      ).join('\n');
      expect(max480Bodies).toMatch(/\.cc-md-nested-list\s*\{[^}]*--md-indent-step:\s*12px\s*;/);

      // 5. Table alignment, zebra & mobile min-width: 96px
      expect(typographyCss).toMatch(/\.cc-md\s+table\s+\.is-align-left\s*\{[^}]*text-align:\s*left\s*;/);
      expect(typographyCss).toMatch(/\.cc-md\s+table\s+\.is-align-center\s*\{[^}]*text-align:\s*center\s*;/);
      expect(typographyCss).toMatch(/\.cc-md\s+table\s+\.is-align-right\s*\{[^}]*text-align:\s*right\s*;/);
      expect(typographyCss).toMatch(/\.cc-md\s+table\s+tbody\s+tr:nth-child\(even\)\s+td\s*\{[^}]*background:/);
      const max640Bodies = extractBalancedMediaBodies(
        typographyCss,
        /@media\s*\(max-width:\s*640px\)\s*\{/,
      ).join('\n');
      expect(max640Bodies).toMatch(/\.cc-md\s+table\s+td:not\(:first-child\)\s*\{[^}]*min-width:\s*96px\s*;/);
    });

    it('enforces 6-theme .hljs-* sub-selector parity and WCAG AA (>= 4.5:1) contrast with zero dark-pastel leaks in theme.css', () => {
      const requiredSubSelectors = [
        '.hljs-template-tag',
        '.hljs-selector-id',
        '.hljs-selector-class',
        '.hljs-symbol',
        '.hljs-bullet',
        '.hljs-template-variable',
        '.hljs-variable',
        '.hljs-deletion',
      ];

      // Extract the 4 hljs sections
      const stage6Start = themeCss.indexOf('/* === Stage 6: Syntax Highlight');
      const mermaidStart = themeCss.indexOf('/* Mermaid Diagram Block */', stage6Start);
      expect(stage6Start).toBeGreaterThan(-1);
      expect(mermaidStart).toBeGreaterThan(stage6Start);
      const stage6Block = themeCss.slice(stage6Start, mermaidStart);

      const lightSplit = stage6Block.indexOf("[data-theme='light'] .hljs-keyword");
      expect(lightSplit).toBeGreaterThan(-1);
      const darkChromaticBlock = stage6Block.slice(0, lightSplit);
      const lightChromaticBlock = stage6Block.slice(lightSplit);

      const monoStart = themeCss.indexOf('/* 9. Restrained Monochrome Syntax Highlighting (Light & Dark) */');
      const monoEnd = themeCss.indexOf("[data-theme-preset='monochrome'] .cc-login-box", monoStart);
      expect(monoStart).toBeGreaterThan(-1);
      expect(monoEnd).toBeGreaterThan(monoStart);
      const monoBlock = themeCss.slice(monoStart, monoEnd);

      const monoDarkSplit = monoBlock.indexOf(":root:not([data-theme='light'])[data-theme-preset='monochrome']");
      expect(monoDarkSplit).toBeGreaterThan(-1);
      const monoLightBlock = monoBlock.slice(0, monoDarkSplit);
      const monoDarkBlock = monoBlock.slice(monoDarkSplit);

      // 1. All required sub-selectors exist in Light Chromatic, Monochrome Light, and Monochrome Dark
      for (const sel of requiredSubSelectors) {
        expect(lightChromaticBlock, `light chromatic ${sel}`).toContain(`[data-theme='light'] ${sel}`);
        expect(monoLightBlock, `mono light ${sel}`).toContain(
          `[data-theme='light'][data-theme-preset='monochrome'] ${sel}`,
        );
        expect(monoDarkBlock, `mono dark ${sel}`).toContain(
          `:root:not([data-theme='light'])[data-theme-preset='monochrome'] ${sel}`,
        );
      }

      // 2. Zero dark-pastel hex leaks in either light palette
      const darkPastels = Array.from(darkChromaticBlock.matchAll(/color:\s*(#[0-9a-fA-F]{6})\s*;/g)).map((m) =>
        m[1]!.toLowerCase(),
      );
      expect(darkPastels.length).toBeGreaterThanOrEqual(6);
      for (const pastel of darkPastels) {
        expect(lightChromaticBlock.toLowerCase(), `no leak ${pastel} in light chromatic`).not.toContain(pastel);
        expect(monoLightBlock.toLowerCase(), `no leak ${pastel} in mono light`).not.toContain(pastel);
      }

      // 3. WCAG AA (>= 4.5:1) contrast of every hljs hex against actual --well backgrounds across all 6 themes
      const extractColors = (block: string) =>
        Array.from(block.matchAll(/color:\s*(#[0-9a-fA-F]{6})\s*;/g)).map((m) => m[1]!);

      for (const fg of extractColors(darkChromaticBlock)) {
        expect(wcagContrast(fg, '#0b0d12'), `song_zen dark ${fg}`).toBeGreaterThanOrEqual(4.5);
        expect(wcagContrast(fg, '#0d0c0a'), `classic dark ${fg}`).toBeGreaterThanOrEqual(4.5);
      }
      for (const fg of extractColors(lightChromaticBlock)) {
        expect(wcagContrast(fg, '#efe6d3'), `classic light ${fg}`).toBeGreaterThanOrEqual(4.5);
        expect(wcagContrast(fg, '#efeee6'), `song_zen light ${fg}`).toBeGreaterThanOrEqual(4.5);
      }
      for (const fg of extractColors(monoLightBlock)) {
        expect(wcagContrast(fg, '#f7f7f8'), `mono light ${fg}`).toBeGreaterThanOrEqual(4.5);
      }
      for (const fg of extractColors(monoDarkBlock)) {
        expect(wcagContrast(fg, '#0a0a0a'), `mono dark ${fg}`).toBeGreaterThanOrEqual(4.5);
      }
    });

    it('enforces zero --surface-hover, Round 17 tail placement, zero #hex, and commuted coarse-pointer 40px !important floors', () => {
      // Zero --surface-hover across all 3 stylesheets
      expect(themeCss).not.toContain('--surface-hover');
      expect(typographyCss).not.toContain('--surface-hover');
      expect(dharmaCss).not.toContain('--surface-hover');

      const r16Idx = themeCss.indexOf('/* ─── Round 16:');
      const r17Idx = themeCss.indexOf('/* ─── Round 17: Markdown, CodeHighlight, Mermaid & Typography ─── */');
      const finalReducedMotionIdx = themeCss.lastIndexOf('@media (prefers-reduced-motion: reduce)');

      expect(r16Idx).toBeGreaterThan(-1);
      expect(r17Idx).toBeGreaterThan(r16Idx);
      expect(finalReducedMotionIdx).toBeGreaterThan(r17Idx);

      const r17Block = themeCss.slice(r17Idx, finalReducedMotionIdx);

      // Zero #hex literal color tokens inside Round 17 tail block
      expect(r17Block).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

      // Commuted @media (pointer: coarse), (hover: none) with 40px !important floors
      const coarseBodies = extractBalancedMediaBodies(
        r17Block,
        /@media\s*\(pointer:\s*coarse\),\s*\(hover:\s*none\)\s*\{/,
      ).join('\n');
      expect(coarseBodies.length).toBeGreaterThan(0);

      expect(coarseBodies).toMatch(
        /\.cc-md-codebar\s+\.cc-md-copy,\s*\.v3-mermaid-head\s+\.cc-mini-btn\s*\{[^}]*min-height:\s*40px\s*!important\s*;[^}]*min-width:\s*40px\s*!important\s*;/s,
      );
      expect(coarseBodies).toMatch(
        /\.cc-lightbox-actions\s+\.cc-mini-btn,\s*\.cc-md-local-img-fallback\s+\.cc-mini-btn\s*\{[^}]*min-height:\s*40px\s*!important\s*;/s,
      );
      expect(coarseBodies).toMatch(/\.cc-md-details\s*>\s*summary\s*\{[^}]*min-height:\s*40px\s*;/s);
      expect(coarseBodies).toMatch(/\.v3-mermaid-err-summary\s*\{[^}]*min-height:\s*40px\s*;/s);
    });

    it('preserves Round 6 / Round 14 / Round 15 / Round 16 protected cascade blocks in theme.css without regressions', () => {
      const r14Idx = themeCss.indexOf('/* Round 14:');
      const r15Idx = themeCss.indexOf('/* Round 15:');
      const r16Idx = themeCss.indexOf('/* ─── Round 16:');
      const r17Idx = themeCss.indexOf('/* ─── Round 17:');
      const finalReducedMotionIdx = themeCss.lastIndexOf('@media (prefers-reduced-motion: reduce)');

      expect(r14Idx).toBeGreaterThan(-1);
      expect(r15Idx).toBeGreaterThan(r14Idx);
      expect(r16Idx).toBeGreaterThan(r15Idx);
      expect(r17Idx).toBeGreaterThan(r16Idx);
      expect(finalReducedMotionIdx).toBeGreaterThan(r17Idx);

      // Final reduced-motion guard remains at the end of theme.css
      const tailAfterReducedMotion = themeCss.slice(finalReducedMotionIdx).trim();
      expect(tailAfterReducedMotion.endsWith('}')).toBe(true);
      expect(tailAfterReducedMotion).toContain('animation-duration: 0.01ms !important;');

      // Protected Round 6 rules remain intact
      expect(themeCss).toMatch(
        /\.v3-mermaid-svg\s+svg\s*\{[^}]*margin-inline:\s*auto\s*;[^}]*max-width:\s*none\s*;/s,
      );
      expect(themeCss).toMatch(
        /\.cc-md-copy\.v3-inline-confirm-danger\s*\{[^}]*background:\s*var\(--redwash\)\s*!important\s*;/s,
      );
    });
  });
});
