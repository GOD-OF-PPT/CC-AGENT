// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { authApi } from '../../lib/api';
import { VISUAL_VIEWPORT_EVENT } from '../../lib/mobileTouch';
import { hasActiveConfirmArm, useConfirmArm } from '../ui/ConfirmArm';
import { DharmaLotusBuddhaBackdrop } from './DharmaLotusBuddhaBackdrop';
import {
  DHARMA_COLLAPSED_KEY,
  DHARMA_CURSOR_KEY,
  DHARMA_OFFSET_KEY,
  DHARMA_TEMPO_KEY,
  DHARMA_VOICE_ENABLED_KEY,
  DharmaWoodenFishWidget,
} from './DharmaWoodenFishWidget';
import { DharmaChantVoicePlayer } from './dharmaChantVoice';
import { DIAMOND_SUTRA_CHAPTER_AUDIO } from './diamondSutraAudioManifest';

interface MockAudioHandle {
  preload: string;
  src: string;
  volume: number;
  playbackRate: number;
  preservesPitch: boolean;
  currentTime: number;
  readyState: number;
  setAttribute: ReturnType<typeof vi.fn>;
  removeAttribute: ReturnType<typeof vi.fn>;
  load: ReturnType<typeof vi.fn>;
  pause: ReturnType<typeof vi.fn>;
  play: ReturnType<typeof vi.fn>;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  listeners: Record<string, Array<{ fn: () => void; once: boolean }>>;
  emit: (eventName: string) => void;
}

function createMockAudio(playImpl?: () => Promise<void>): MockAudioHandle {
  const listeners: Record<string, Array<{ fn: () => void; once: boolean }>> = {};
  const audio: MockAudioHandle = {
    preload: 'auto',
    src: '',
    volume: 1,
    playbackRate: 1,
    preservesPitch: true,
    currentTime: 0,
    readyState: 4,
    setAttribute: vi.fn(),
    removeAttribute: vi.fn((attr: string) => {
      if (attr === 'src') audio.src = '';
    }),
    load: vi.fn(),
    pause: vi.fn(),
    play: vi.fn(playImpl ?? (() => Promise.resolve())),
    addEventListener: vi.fn((ev: string, fn: () => void, opts?: boolean | AddEventListenerOptions) => {
      const once = typeof opts === 'object' && opts !== null ? Boolean(opts.once) : false;
      (listeners[ev] ??= []).push({ fn, once });
    }),
    removeEventListener: vi.fn((ev: string, fn: () => void) => {
      listeners[ev] = (listeners[ev] ?? []).filter((entry) => entry.fn !== fn);
    }),
    listeners,
    emit(eventName: string) {
      const current = [...(listeners[eventName] ?? [])];
      listeners[eventName] = (listeners[eventName] ?? []).filter((entry) => !entry.once);
      for (const entry of current) {
        entry.fn();
      }
    },
  };
  return audio;
}

function createPointerEvent(
  type: string,
  init: {
    pointerId?: number;
    pointerType?: string;
    clientX?: number;
    clientY?: number;
    button?: number;
    bubbles?: boolean;
    cancelable?: boolean;
  } = {},
): Event {
  const Ctor = typeof PointerEvent !== 'undefined' ? PointerEvent : MouseEvent;
  const ev = new Ctor(type, {
    bubbles: init.bubbles ?? true,
    cancelable: init.cancelable ?? true,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    button: init.button ?? 0,
  });
  Object.defineProperty(ev, 'pointerId', { configurable: true, value: init.pointerId ?? 1 });
  Object.defineProperty(ev, 'pointerType', { configurable: true, value: init.pointerType ?? 'mouse' });
  return ev;
}

function createEscapeEvent(init: { isComposing?: boolean; keyCode?: number } = {}): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
    isComposing: init.isComposing ?? false,
  });
  if (init.keyCode !== undefined) {
    Object.defineProperty(ev, 'keyCode', { configurable: true, value: init.keyCode });
  }
  return ev;
}

function setViewport(width: number, height: number, coarse = false) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: height });
  Object.defineProperty(window, 'visualViewport', {
    configurable: true,
    writable: true,
    value: {
      width,
      height,
      offsetLeft: 0,
      offsetTop: 0,
      scale: 1,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  window.matchMedia = vi.fn((query: string) => {
    const matchesMaxW = (() => {
      const m = query.match(/max-width:\s*(\d+)px/);
      return m ? width <= Number(m[1]) : false;
    })();
    const matchesMaxH = (() => {
      const m = query.match(/max-height:\s*(\d+)px/);
      return m ? height <= Number(m[1]) : false;
    })();
    const matchesCoarse = coarse && (query.includes('pointer: coarse') || query.includes('hover: none'));
    const matchesFine = !coarse && query.includes('hover: hover') && query.includes('pointer: fine');
    return {
      matches: matchesMaxW || matchesMaxH || matchesCoarse || matchesFine,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    };
  }) as unknown as typeof window.matchMedia;
}

function setVisibilityState(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
  document.dispatchEvent(new Event('visibilitychange'));
}

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function makeAudioResponse(fillByte = 0x33): Response {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'audio/mpeg' }),
    blob: () => Promise.resolve(new Blob([new Uint8Array(128).fill(fillByte)], { type: 'audio/mpeg' })),
  } as unknown as Response;
}

interface ParsedCssDecl {
  value: string;
  important: boolean;
}

interface ParsedCssRule {
  selector: string;
  declarations: Record<string, ParsedCssDecl>;
  media: string | null;
  order: number;
}

interface ParsedCssSheet {
  rules: ParsedCssRule[];
  keyframes: Record<string, string>;
}

function parseCssDeclarations(body: string): Record<string, ParsedCssDecl> {
  const decls: Record<string, ParsedCssDecl> = {};
  let start = 0;
  let parenDepth = 0;
  let quote: string | null = null;

  const pushChunk = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) return;
    const prop = trimmed.slice(0, colon).trim();
    const rawVal = trimmed.slice(colon + 1).trim();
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
}

function splitSelectorList(raw: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote && raw[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      const sel = raw.slice(start, i).trim().replace(/\s+/g, ' ');
      if (sel) parts.push(sel);
      start = i + 1;
    }
  }
  const tail = raw.slice(start).trim().replace(/\s+/g, ' ');
  if (tail) parts.push(tail);
  return parts;
}

function parseCssSheet(rawCss: string, parentMedia: string | null = null, startOrder = 0): ParsedCssSheet {
  const css = parentMedia === null ? rawCss.replace(/\/\*[\s\S]*?\*\//g, '') : rawCss;
  const rules: ParsedCssRule[] = [];
  const keyframes: Record<string, string> = {};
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
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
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
          const combined = parentMedia ? `${parentMedia} and ${cond}` : cond;
          const nested = parseCssSheet(blockBody, combined, order);
          rules.push(...nested.rules);
          Object.assign(keyframes, nested.keyframes);
          order += nested.rules.length;
        } else if (/^@keyframes\b/i.test(atHeader)) {
          const name = atHeader.replace(/^@keyframes\s+/i, '').trim();
          keyframes[name] = blockBody;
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
    const declarations = parseCssDeclarations(body);
    for (const selector of splitSelectorList(selectorText)) {
      rules.push({ selector, declarations, media: parentMedia, order });
      order += 1;
    }
  }

  return { rules, keyframes };
}

interface RgbaColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseColorValue(raw: string, tokens: Record<string, string>, depth = 0): RgbaColor {
  if (depth > 8) throw new Error(`Color recursion overflow: ${raw}`);
  const value = raw.trim();
  const varMatch = value.match(/^var\((--[a-zA-Z0-9_-]+)(?:\s*,\s*(.+))?\)$/);
  if (varMatch) {
    const resolved = tokens[varMatch[1]!] ?? varMatch[2];
    if (!resolved) throw new Error(`Unresolved CSS variable: ${value}`);
    return parseColorValue(resolved, tokens, depth + 1);
  }
  const hexMatch = value.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hexMatch) {
    const h = hexMatch[1]!;
    if (h.length === 3) {
      return {
        r: Number.parseInt(h[0]! + h[0]!, 16),
        g: Number.parseInt(h[1]! + h[1]!, 16),
        b: Number.parseInt(h[2]! + h[2]!, 16),
        a: 1,
      };
    }
    return {
      r: Number.parseInt(h.slice(0, 2), 16),
      g: Number.parseInt(h.slice(2, 4), 16),
      b: Number.parseInt(h.slice(4, 6), 16),
      a: 1,
    };
  }
  const mixTwoMatch = value.match(
    /^color-mix\(\s*in\s+srgb\s*,\s*([^,]+?)\s+([\d.]+)%\s*,\s*([^,]+?)\s*\)$/i,
  );
  if (mixTwoMatch) {
    const c1 = parseColorValue(mixTwoMatch[1]!, tokens, depth + 1);
    const p1 = Number(mixTwoMatch[2]) / 100;
    const c2 = parseColorValue(mixTwoMatch[3]!, tokens, depth + 1);
    const p2 = 1 - p1;
    return {
      r: c1.r * p1 + c2.r * p2,
      g: c1.g * p1 + c2.g * p2,
      b: c1.b * p1 + c2.b * p2,
      a: c1.a * p1 + c2.a * p2,
    };
  }
  throw new Error(`Unsupported CSS color in DharmaBoundaries audit: ${value}`);
}

function relativeLuminance(c: RgbaColor): number {
  const toLinear = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(c.r) + 0.7152 * toLinear(c.g) + 0.0722 * toLinear(c.b);
}

function wcagContrast(fg: RgbaColor, bg: RgbaColor): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe('Round 21 Dharma Boundaries (WS1–WS6 Regression Suite)', () => {
  const origInnerW = window.innerWidth;
  const origInnerH = window.innerHeight;
  const origMatchMedia = window.matchMedia;
  const origVisualViewport = window.visualViewport;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  const origSpeechSynthesis = window.speechSynthesis;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    document.documentElement.removeAttribute('data-dharma-reader-open');
    document.documentElement.removeAttribute('data-overlay-open');
    document.body.className = '';
    document.body.innerHTML = '';
    setViewport(1280, 800, false);
    setVisibilityState('visible');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origInnerW });
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: origInnerH });
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      writable: true,
      value: origVisualViewport,
    });
    window.matchMedia = origMatchMedia;
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: origCreateObjectURL,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: origRevokeObjectURL,
    });
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      writable: true,
      value: origSpeechSynthesis,
    });
    setVisibilityState('visible');
    document.documentElement.removeAttribute('data-dharma-reader-open');
    document.documentElement.removeAttribute('data-overlay-open');
    document.body.className = '';
    document.body.innerHTML = '';
    localStorage.clear();
  });

  /* ============================================================================
     WS1 — Sutra Reader Escape, Focus, ConfirmArm & ARIA (H1, M2, M3, N1)
     ============================================================================ */
  describe('WS1: Sutra Reader Escape, Focus, ConfirmArm & ARIA', () => {
    it('sets html[data-dharma-reader-open="1"], moves focus to .dharma-sp-close unless already inside popover, and restores focus on Escape', () => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      act(() => {
        root.render(<DharmaWoodenFishWidget variant="dunhuang" beatIntervalMs={3200} />);
      });

      const sealBtn = container.querySelector('[data-testid="dharma-chapter-seal"]') as HTMLButtonElement;
      sealBtn.focus();
      expect(document.activeElement).toBe(sealBtn);
      expect(document.documentElement.getAttribute('data-dharma-reader-open')).toBeNull();

      act(() => {
        sealBtn.click();
      });

      const popover = container.querySelector('[data-testid="dharma-sutra-popover"]') as HTMLDivElement;
      const closeBtn = popover.querySelector('.dharma-sp-close') as HTMLButtonElement;
      expect(popover).toBeTruthy();
      expect(document.documentElement.getAttribute('data-dharma-reader-open')).toBe('1');
      expect(document.activeElement).toBe(closeBtn);

      // Escape closes popover, removes html[data-dharma-reader-open], and restores focus to trigger
      const esc = createEscapeEvent();
      act(() => {
        window.dispatchEvent(esc);
      });
      expect(esc.defaultPrevented).toBe(true);
      expect(container.querySelector('[data-testid="dharma-sutra-popover"]')).toBeNull();
      expect(document.documentElement.getAttribute('data-dharma-reader-open')).toBeNull();
      expect(document.activeElement).toBe(sealBtn);

      act(() => {
        root.unmount();
      });

      // Verify initial focus skips .dharma-sp-close if focus is already inside popover before useEffect runs
      const container2 = document.createElement('div');
      document.body.appendChild(container2);
      const root2 = createRoot(container2);

      act(() => {
        root2.render(<DharmaWoodenFishWidget variant="song_zen" beatIntervalMs={3200} />);
      });

      // Wrap requestAnimationFrame once: DharmaWoodenFishWidget's useLayoutEffect invokes rAF synchronously
      // right after committing the popover and strictly BEFORE its useEffect focus-initialization runs.
      const origRaf = window.requestAnimationFrame.bind(window);
      let preFocused = false;
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
        if (!preFocused) {
          const ch2 = container2.querySelectorAll<HTMLButtonElement>('.dharma-sp-ch-btn')[1];
          if (ch2) {
            preFocused = true;
            ch2.focus();
          }
        }
        return origRaf(cb);
      });

      const seal2 = container2.querySelector('[data-testid="dharma-chapter-seal"]') as HTMLButtonElement;
      act(() => {
        seal2.click();
      });
      const ch2Btn = container2.querySelectorAll<HTMLButtonElement>('.dharma-sp-ch-btn')[1]!;
      expect(preFocused).toBe(true);
      expect(document.activeElement).toBe(ch2Btn);
      expect(document.activeElement).not.toBe(container2.querySelector('.dharma-sp-close'));

      act(() => {
        root2.unmount();
      });
    });

    it('yields capture-phase Escape behind higher modals, overlay/sheet/dock flags, fullscreen terminal, IME composition, and active ConfirmArm without stealing focus', () => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      let armExternal: (() => void) | null = null;
      let disarmExternal: (() => void) | null = null;
      function ExternalConfirmHost() {
        const confirm = useConfirmArm(3500);
        armExternal = confirm.arm;
        disarmExternal = confirm.disarm;
        return <button type="button" data-testid="ext-confirm">{confirm.armed ? 'armed' : 'idle'}</button>;
      }

      act(() => {
        root.render(
          <>
            <DharmaWoodenFishWidget variant="dunhuang" beatIntervalMs={3200} />
            <ExternalConfirmHost />
          </>,
        );
      });

      const sealBtn = container.querySelector('[data-testid="dharma-chapter-seal"]') as HTMLButtonElement;
      sealBtn.focus();
      act(() => {
        sealBtn.click();
      });
      expect(container.querySelector('[data-testid="dharma-sutra-popover"]')).toBeTruthy();

      // (a) Visible [role="dialog"][aria-modal="true"] open above popover
      const modal = document.createElement('div');
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      const modalBtn = document.createElement('button');
      modalBtn.textContent = 'Modal Action';
      modal.appendChild(modalBtn);
      document.body.appendChild(modal);
      modalBtn.focus();

      const escModal = createEscapeEvent();
      act(() => {
        window.dispatchEvent(escModal);
      });
      expect(escModal.defaultPrevented).toBe(false);
      expect(container.querySelector('[data-testid="dharma-sutra-popover"]')).toBeTruthy();
      expect(document.activeElement).toBe(modalBtn);
      modal.remove();

      // (b) html[data-overlay-open="1"]
      document.documentElement.setAttribute('data-overlay-open', '1');
      act(() => {
        window.dispatchEvent(createEscapeEvent());
      });
      expect(container.querySelector('[data-testid="dharma-sutra-popover"]')).toBeTruthy();
      document.documentElement.removeAttribute('data-overlay-open');

      // (c) body.v3-model-sheet-open / v3-mobile-overlay-open / v3-mobile-dock-open
      for (const bodyClass of ['v3-model-sheet-open', 'v3-mobile-overlay-open', 'v3-mobile-dock-open']) {
        document.body.classList.add(bodyClass);
        act(() => {
          window.dispatchEvent(createEscapeEvent());
        });
        expect(container.querySelector('[data-testid="dharma-sutra-popover"]'), bodyClass).toBeTruthy();
        document.body.classList.remove(bodyClass);
      }

      // (d) .v3-terminal-shell.is-fullscreen
      const term = document.createElement('div');
      term.className = 'v3-terminal-shell is-fullscreen';
      document.body.appendChild(term);
      act(() => {
        window.dispatchEvent(createEscapeEvent());
      });
      expect(container.querySelector('[data-testid="dharma-sutra-popover"]')).toBeTruthy();
      term.remove();

      // (e) IME composition (isComposing: true and keyCode === 229)
      act(() => {
        window.dispatchEvent(createEscapeEvent({ isComposing: true }));
        window.dispatchEvent(createEscapeEvent({ keyCode: 229 }));
      });
      expect(container.querySelector('[data-testid="dharma-sutra-popover"]')).toBeTruthy();

      // (f) Active ConfirmArm registered AFTER popover opened -> Escape disarms ConfirmArm, NOT popover
      act(() => {
        armExternal?.();
      });
      expect(hasActiveConfirmArm()).toBe(true);
      act(() => {
        window.dispatchEvent(createEscapeEvent());
      });
      expect(hasActiveConfirmArm()).toBe(false);
      expect(container.querySelector('[data-testid="dharma-sutra-popover"]')).toBeTruthy();

      // Also verify closing popover while a higher aria-modal dialog is present does NOT steal focus back to trigger
      const modal2 = document.createElement('div');
      modal2.setAttribute('role', 'dialog');
      modal2.setAttribute('aria-modal', 'true');
      const modal2Input = document.createElement('input');
      modal2.appendChild(modal2Input);
      document.body.appendChild(modal2);
      modal2Input.focus();
      const closeBtn = container.querySelector('.dharma-sp-close') as HTMLButtonElement;
      act(() => {
        closeBtn.click();
      });
      expect(container.querySelector('[data-testid="dharma-sutra-popover"]')).toBeNull();
      // Restoring focus to sealBtn must be skipped while modal2 is open
      expect(document.activeElement).not.toBe(sealBtn);
      modal2.remove();

      // Re-open with no blockers -> Escape closes popover cleanly
      act(() => {
        sealBtn.click();
      });
      expect(container.querySelector('[data-testid="dharma-sutra-popover"]')).toBeTruthy();
      act(() => {
        window.dispatchEvent(createEscapeEvent());
      });
      expect(container.querySelector('[data-testid="dharma-sutra-popover"]')).toBeNull();

      act(() => {
        disarmExternal?.();
        root.unmount();
      });
      expect(hasActiveConfirmArm()).toBe(false);
    });

    it('closes popover via capture-phase outside pointerdown even when an outside element calls stopPropagation() in bubble phase', () => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      const outsideWrap = document.createElement('div');
      const outsideBtn = document.createElement('button');
      outsideBtn.type = 'button';
      outsideBtn.textContent = 'Outside Bubble Stopper';
      outsideWrap.appendChild(outsideBtn);
      document.body.append(container, outsideWrap);

      let bubbleStopped = false;
      outsideBtn.addEventListener('pointerdown', (e) => {
        bubbleStopped = true;
        e.stopPropagation();
      });

      const root = createRoot(container);
      act(() => {
        root.render(<DharmaWoodenFishWidget variant="dunhuang" beatIntervalMs={3200} />);
      });

      const sealBtn = container.querySelector('[data-testid="dharma-chapter-seal"]') as HTMLButtonElement;
      sealBtn.focus();
      act(() => {
        sealBtn.click();
      });
      const popover = container.querySelector('[data-testid="dharma-sutra-popover"]') as HTMLElement;
      expect(popover).toBeTruthy();

      // Pointerdown inside popover keeps it open
      act(() => {
        popover.dispatchEvent(createPointerEvent('pointerdown'));
      });
      expect(container.querySelector('[data-testid="dharma-sutra-popover"]')).toBeTruthy();

      // Pointerdown outside closes via capture phase before bubble stopPropagation
      act(() => {
        outsideBtn.dispatchEvent(createPointerEvent('pointerdown'));
      });
      expect(bubbleStopped).toBe(true);
      expect(container.querySelector('[data-testid="dharma-sutra-popover"]')).toBeNull();
      expect(document.documentElement.getAttribute('data-dharma-reader-open')).toBeNull();
      // Outside pointer dismiss suppresses restoring focus back onto the chapter seal
      expect(document.activeElement).not.toBe(sealBtn);

      act(() => {
        root.unmount();
      });
    });

    it('enforces 重头起诵 immediate reset at clause 0, two-step useConfirmArm(3500) at clause > 0, layered Escape, and leak-free auto-disarm', () => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      act(() => {
        root.render(<DharmaWoodenFishWidget variant="dunhuang" beatIntervalMs={3200} />);
      });

      const openPopover = () => {
        const seal = container.querySelector('[data-testid="dharma-chapter-seal"]') as HTMLButtonElement;
        act(() => {
          seal.click();
        });
      };

      openPopover();
      const getRestartBtn = () =>
        container.querySelector('[data-testid="dharma-popover-restart-btn"]') as HTMLButtonElement;
      const getStatusText = () =>
        container.querySelector('.dharma-sr-only[role="status"][aria-live="polite"]')?.textContent ?? '';

      // Clause 0: immediate reset without arming ConfirmArm
      expect(localStorage.getItem(DHARMA_CURSOR_KEY)).toBeNull();
      act(() => {
        getRestartBtn().click();
      });
      expect(hasActiveConfirmArm()).toBe(false);
      expect(getRestartBtn().textContent).toBe('重头起诵');
      expect(getRestartBtn().classList.contains('is-armed')).toBe(false);

      // Jump to Chapter 5 so activeClauseIdx > 0
      const chButtons = () =>
        Array.from(container.querySelectorAll<HTMLButtonElement>('.dharma-sp-ch-btn'));
      act(() => {
        chButtons()[4]!.click();
      });
      expect(Number(localStorage.getItem(DHARMA_CURSOR_KEY))).toBeGreaterThan(0);

      // 1st click arms ConfirmArm (确认重头起诵？, .is-armed, live region announcement)
      act(() => {
        getRestartBtn().click();
      });
      expect(hasActiveConfirmArm()).toBe(true);
      expect(getRestartBtn().textContent).toBe('确认重头起诵？');
      expect(getRestartBtn().classList.contains('is-armed')).toBe(true);
      expect(getStatusText()).toContain('确认从第一分重头起诵');

      // 1st Escape disarms WITHOUT closing popover
      act(() => {
        window.dispatchEvent(createEscapeEvent());
      });
      expect(hasActiveConfirmArm()).toBe(false);
      expect(getRestartBtn().textContent).toBe('重头起诵');
      expect(getRestartBtn().classList.contains('is-armed')).toBe(false);
      expect(container.querySelector('[data-testid="dharma-sutra-popover"]')).toBeTruthy();

      // 2nd Escape closes popover
      act(() => {
        window.dispatchEvent(createEscapeEvent());
      });
      expect(container.querySelector('[data-testid="dharma-sutra-popover"]')).toBeNull();

      // Auto-disarm after 3500ms timeout
      openPopover();
      act(() => {
        getRestartBtn().click();
      });
      expect(hasActiveConfirmArm()).toBe(true);
      act(() => {
        vi.advanceTimersByTime(3600);
      });
      expect(hasActiveConfirmArm()).toBe(false);
      expect(getRestartBtn().classList.contains('is-armed')).toBe(false);

      // Auto-disarm on chapter jump
      act(() => {
        getRestartBtn().click();
      });
      expect(hasActiveConfirmArm()).toBe(true);
      act(() => {
        chButtons()[7]!.click();
      });
      expect(hasActiveConfirmArm()).toBe(false);

      // Auto-disarm on closing popover
      act(() => {
        getRestartBtn().click();
      });
      expect(hasActiveConfirmArm()).toBe(true);
      act(() => {
        (container.querySelector('.dharma-sp-close') as HTMLButtonElement).click();
      });
      expect(hasActiveConfirmArm()).toBe(false);

      // Second click while armed actually resets back to Chapter 1 (clause 0)
      openPopover();
      act(() => {
        getRestartBtn().click();
      });
      expect(hasActiveConfirmArm()).toBe(true);
      act(() => {
        getRestartBtn().click();
      });
      expect(hasActiveConfirmArm()).toBe(false);
      expect(localStorage.getItem(DHARMA_CURSOR_KEY)).toBe('0');
      expect(container.querySelector('[data-testid="dharma-chapter-seal"]')?.textContent).toContain('第一分');

      // Auto-disarm on collapsing widget (敛收莲印)
      act(() => {
        chButtons()[2]!.click();
      });
      act(() => {
        getRestartBtn().click();
      });
      expect(hasActiveConfirmArm()).toBe(true);
      const collapseChip = Array.from(container.querySelectorAll<HTMLButtonElement>('.dharma-sp-chip')).find(
        (b) => b.textContent?.includes('敛收莲印'),
      )!;
      act(() => {
        collapseChip.click();
      });
      expect(hasActiveConfirmArm()).toBe(false);
      expect(container.querySelector('[data-testid="dharma-wooden-fish-collapsed"]')).toBeTruthy();

      act(() => {
        root.unmount();
      });
      expect(hasActiveConfirmArm()).toBe(false);
    });

    it('exposes valid ARIA structure (group grid, aria-pressed chips, progress pill expanded/label, live status) and enforces data-tip XOR title', () => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      act(() => {
        root.render(<DharmaWoodenFishWidget variant="song_zen" beatIntervalMs={3200} />);
      });

      const progressPill = container.querySelector('.dharma-sutra-progress-pill') as HTMLButtonElement;
      expect(progressPill.getAttribute('aria-expanded')).toBe('false');
      expect(progressPill.getAttribute('aria-label')).toContain('打开经卷浮笺');

      const liveRegion = container.querySelector('.dharma-sr-only[role="status"][aria-live="polite"]');
      expect(liveRegion).toBeTruthy();
      expect(liveRegion?.getAttribute('aria-atomic')).toBe('true');

      // Open popover
      act(() => {
        progressPill.click();
      });
      expect(progressPill.getAttribute('aria-expanded')).toBe('true');

      const chGrid = container.querySelector('.dharma-sp-ch-grid') as HTMLElement;
      expect(chGrid.getAttribute('role')).toBe('group');
      expect(chGrid.getAttribute('role')).not.toBe('list');
      expect(chGrid.getAttribute('aria-label')).toBe('金刚经三十二分目录');

      const chips = Array.from(container.querySelectorAll<HTMLButtonElement>('.dharma-sp-chip'));
      const soundChip = chips.find((b) => b.textContent?.includes('木鱼：'))!;
      const tempoChip = container.querySelector('[data-testid="dharma-popover-tempo-toggle"]') as HTMLButtonElement;
      expect(soundChip.getAttribute('aria-pressed')).toBe('false');
      expect(tempoChip.getAttribute('aria-pressed')).toBe('false');

      act(() => {
        soundChip.click();
        tempoChip.click();
      });
      expect(soundChip.getAttribute('aria-pressed')).toBe('true');
      expect(tempoChip.getAttribute('aria-pressed')).toBe('true');

      // Zero elements carry both data-tip and title in expanded state (with popover open)
      const expandedDualTips = Array.from(container.querySelectorAll('*')).filter(
        (el) => el.hasAttribute('data-tip') && el.hasAttribute('title'),
      );
      expect(expandedDualTips).toHaveLength(0);

      // Collapse and verify zero dual data-tip/title in collapsed state as well
      const collapseBtn = container.querySelector('button[aria-label="收起木鱼诵经"]') as HTMLButtonElement;
      act(() => {
        collapseBtn.click();
      });
      const collapsedDualTips = Array.from(container.querySelectorAll('*')).filter(
        (el) => el.hasAttribute('data-tip') && el.hasAttribute('title'),
      );
      expect(collapsedDualTips).toHaveLength(0);

      act(() => {
        root.unmount();
      });
    });
  });

  /* ============================================================================
     WS2 — Desktop Viewport-Clamped Fixed Popover & Drag Lifecycle (H5, H6, B2)
     ============================================================================ */
  describe('WS2: Desktop Viewport-Clamped Fixed Popover & Drag Lifecycle', () => {
    it('clamps desktop popover via .is-fixed-clamped using unscaled offsetHeight and re-syncs cleanly after 位置归位 transitionend', () => {
      vi.useFakeTimers();
      setViewport(1280, 800, false);

      const parent = document.createElement('div');
      document.body.appendChild(parent);
      const root = createRoot(parent);

      let parentRect = makeRect(0, 0, 1280, 800);
      let widgetRect = makeRect(1120, 650, 132, 140);
      parent.getBoundingClientRect = () => parentRect;

      act(() => {
        root.render(<DharmaWoodenFishWidget variant="dunhuang" beatIntervalMs={3200} />);
      });

      const widgetEl = parent.querySelector('[data-testid="dharma-wooden-fish-widget"]') as HTMLDivElement;
      widgetEl.getBoundingClientRect = () => widgetRect;

      const sealBtn = parent.querySelector('[data-testid="dharma-chapter-seal"]') as HTMLButtonElement;
      act(() => {
        sealBtn.click();
      });

      const popover = parent.querySelector('[data-testid="dharma-sutra-popover"]') as HTMLDivElement;
      expect(popover).toBeTruthy();

      // Prove unscaled offsetHeight (420) is used rather than scaled getBoundingClientRect().height (200)
      Object.defineProperty(popover, 'offsetHeight', { configurable: true, value: 420 });
      popover.getBoundingClientRect = () => makeRect(0, 0, 392, 200);

      act(() => {
        vi.advanceTimersByTime(32);
      });

      expect(popover.classList.contains('is-fixed-clamped')).toBe(true);
      const leftPx = Number.parseInt(popover.style.left, 10);
      const topPx = Number.parseInt(popover.style.top, 10);
      const widthPx = Number.parseInt(popover.style.width, 10);
      const maxHeightPx = Number.parseInt(popover.style.maxHeight, 10);

      expect(widthPx).toBe(392);
      // rRect.top (650) - gap (10) - offsetHeight (420) = 220 (would be 440 if scaled rect height 200 were used)
      expect(topPx).toBe(220);
      expect(leftPx).toBe(widgetRect.right - 392);
      expect(leftPx).toBeGreaterThanOrEqual(12);
      expect(leftPx + widthPx).toBeLessThanOrEqual(1280 - 12);
      expect(topPx).toBeGreaterThanOrEqual(12);
      expect(topPx + Math.min(420, maxHeightPx)).toBeLessThanOrEqual(800 - 12);

      // Drag widget near top-left corner so popover must clamp horizontally & open below
      const stageBtn = parent.querySelector('.dharma-muyu-stage-btn') as HTMLButtonElement;
      act(() => {
        stageBtn.dispatchEvent(createPointerEvent('pointerdown', { clientX: 1180, clientY: 700, pointerId: 2 }));
        stageBtn.dispatchEvent(createPointerEvent('pointermove', { clientX: 80, clientY: 120, pointerId: 2 }));
        stageBtn.dispatchEvent(createPointerEvent('pointerup', { clientX: 80, clientY: 120, pointerId: 2 }));
      });
      widgetRect = makeRect(6, 56, 132, 140);
      act(() => {
        window.dispatchEvent(new Event('resize'));
        vi.advanceTimersByTime(32);
      });

      const clampedLeft = Number.parseInt(popover.style.left, 10);
      const clampedTop = Number.parseInt(popover.style.top, 10);
      expect(clampedLeft).toBeGreaterThanOrEqual(12);
      expect(clampedTop).toBeGreaterThanOrEqual(widgetRect.bottom + 10);

      // Click 位置归位 inside popover -> resets dragOffset and re-syncs when root transitionend fires
      const resetChip = parent.querySelector('[data-testid="dharma-popover-reset-pos"]') as HTMLButtonElement;
      expect(resetChip).toBeTruthy();
      act(() => {
        resetChip.click();
      });
      expect(widgetEl.style.getPropertyValue('--dharma-drag-x')).toBe('0px');
      expect(widgetEl.style.getPropertyValue('--dharma-drag-y')).toBe('0px');

      // Simulate CSS position transition completing back to bottom-right
      widgetRect = makeRect(1120, 650, 132, 140);
      act(() => {
        widgetEl.dispatchEvent(new Event('transitionend'));
      });
      expect(Number.parseInt(popover.style.left, 10)).toBe(1120 + 132 - 392);
      expect(Number.parseInt(popover.style.top, 10)).toBe(220);

      // Shrinking into mobile/compact height removes .is-fixed-clamped
      setViewport(800, 520, false);
      parentRect = makeRect(0, 0, 800, 520);
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(popover.classList.contains('is-fixed-clamped')).toBe(false);

      act(() => {
        root.unmount();
      });
    });

    it('aborts active drag cleanly on lostpointercapture, window.blur, and visibilitychange(hidden)', () => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      act(() => {
        root.render(<DharmaWoodenFishWidget variant="dunhuang" beatIntervalMs={3200} />);
      });

      const widget = container.querySelector('[data-testid="dharma-wooden-fish-widget"]') as HTMLDivElement;
      const stageBtn = container.querySelector('.dharma-muyu-stage-btn') as HTMLButtonElement;

      const startDrag = (pointerId: number) => {
        act(() => {
          stageBtn.dispatchEvent(createPointerEvent('pointerdown', { pointerId, clientX: 700, clientY: 600 }));
          stageBtn.dispatchEvent(createPointerEvent('pointermove', { pointerId, clientX: 650, clientY: 560 }));
        });
        expect(widget.classList.contains('is-dragging')).toBe(true);
      };

      // (1) onLostPointerCapture aborts active drag without committing offset
      startDrag(10);
      act(() => {
        stageBtn.dispatchEvent(createPointerEvent('lostpointercapture', { pointerId: 10 }));
      });
      expect(widget.classList.contains('is-dragging')).toBe(false);
      expect(localStorage.getItem(DHARMA_OFFSET_KEY)).toBeNull();
      const xAfterLost = widget.style.getPropertyValue('--dharma-drag-x');
      act(() => {
        stageBtn.dispatchEvent(createPointerEvent('pointermove', { pointerId: 10, clientX: 500, clientY: 400 }));
      });
      expect(widget.style.getPropertyValue('--dharma-drag-x')).toBe(xAfterLost);

      // (2) window.blur aborts active drag cleanly
      startDrag(11);
      act(() => {
        window.dispatchEvent(new Event('blur'));
      });
      expect(widget.classList.contains('is-dragging')).toBe(false);
      const xAfterBlur = widget.style.getPropertyValue('--dharma-drag-x');
      act(() => {
        stageBtn.dispatchEvent(createPointerEvent('pointermove', { pointerId: 11, clientX: 400, clientY: 300 }));
      });
      expect(widget.style.getPropertyValue('--dharma-drag-x')).toBe(xAfterBlur);

      // (3) document visibilitychange(hidden) aborts active drag cleanly
      startDrag(12);
      act(() => {
        setVisibilityState('hidden');
      });
      expect(widget.classList.contains('is-dragging')).toBe(false);
      const xAfterHide = widget.style.getPropertyValue('--dharma-drag-x');
      act(() => {
        stageBtn.dispatchEvent(createPointerEvent('pointermove', { pointerId: 12, clientX: 300, clientY: 200 }));
      });
      expect(widget.style.getPropertyValue('--dharma-drag-x')).toBe(xAfterHide);

      act(() => {
        root.unmount();
      });
    });

    it('clears mid-hold touch drag timer and suppressClickTimer on unmount without post-unmount side effects', () => {
      vi.useFakeTimers();
      const vibrateMock = vi.fn();
      Object.defineProperty(navigator, 'vibrate', { configurable: true, writable: true, value: vibrateMock });
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      act(() => {
        root.render(<DharmaWoodenFishWidget variant="dunhuang" beatIntervalMs={3200} />);
      });
      const stageBtn = container.querySelector('.dharma-muyu-stage-btn') as HTMLButtonElement;

      // Start touch press-and-hold (260ms holdTimer) and unmount before it fires
      act(() => {
        stageBtn.dispatchEvent(
          createPointerEvent('pointerdown', { pointerType: 'touch', pointerId: 21, clientX: 300, clientY: 400 }),
        );
      });
      act(() => {
        root.unmount();
      });
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(vibrateMock).not.toHaveBeenCalled();

      // Mount again, complete mouse drag (arms 180ms suppressClickTimer), unmount immediately
      const root2 = createRoot(container);
      act(() => {
        root2.render(<DharmaWoodenFishWidget variant="dunhuang" beatIntervalMs={3200} />);
      });
      const stageBtn2 = container.querySelector('.dharma-muyu-stage-btn') as HTMLButtonElement;
      act(() => {
        stageBtn2.dispatchEvent(createPointerEvent('pointerdown', { pointerId: 22, clientX: 500, clientY: 500 }));
        stageBtn2.dispatchEvent(createPointerEvent('pointermove', { pointerId: 22, clientX: 460, clientY: 460 }));
        stageBtn2.dispatchEvent(createPointerEvent('pointerup', { pointerId: 22, clientX: 460, clientY: 460 }));
      });
      act(() => {
        root2.unmount();
      });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(errSpy).not.toHaveBeenCalled();
    });

    it('tags both expanded and collapsed roots with data-no-drawer-swipe="true" and re-clamps offset + .is-controls-align-left on VISUAL_VIEWPORT_EVENT', () => {
      vi.useFakeTimers();
      const parent = document.createElement('div');
      document.body.appendChild(parent);
      let parentRect = makeRect(0, 0, 1000, 700);
      parent.getBoundingClientRect = () => parentRect;

      // Seed an out-of-bounds offset as if previously dragged on a wider screen
      localStorage.setItem(DHARMA_OFFSET_KEY, JSON.stringify({ dx: -750, dy: -600 }));

      const root = createRoot(parent);
      act(() => {
        root.render(<DharmaWoodenFishWidget variant="dunhuang" beatIntervalMs={3200} />);
      });

      const widget = parent.querySelector('[data-testid="dharma-wooden-fish-widget"]') as HTMLDivElement;
      expect(widget.getAttribute('data-no-drawer-swipe')).toBe('true');

      // Place widget near left edge of a now-narrower parent (500x700)
      parentRect = makeRect(0, 0, 500, 700);
      // Natural position would be at right=484 (left=352) when dx=0; at current dx=-750, widget is far past left edge
      widget.getBoundingClientRect = () => {
        const curDx = Number.parseInt(widget.style.getPropertyValue('--dharma-drag-x') || '0', 10);
        const curDy = Number.parseInt(widget.style.getPropertyValue('--dharma-drag-y') || '0', 10);
        return makeRect(352 + curDx, 550 + curDy, 132, 140);
      };

      act(() => {
        window.dispatchEvent(new CustomEvent(VISUAL_VIEWPORT_EVENT, { detail: { vvh: 700, kbInset: 0 } }));
      });

      const clampedDx = Number.parseInt(widget.style.getPropertyValue('--dharma-drag-x'), 10);
      const clampedDy = Number.parseInt(widget.style.getPropertyValue('--dharma-drag-y'), 10);
      // padX = 8, natLeft = 352 => minDx = 8 - 352 = -344; padTop = 52, natTop = 550 => minDy = -498
      expect(clampedDx).toBe(-344);
      expect(clampedDy).toBe(-498);
      expect(localStorage.getItem(DHARMA_OFFSET_KEY)).toBe(JSON.stringify({ dx: -344, dy: -498 }));

      // Re-sync placement now that widget sits at left=8 (spaceLeft=140 < 404, spaceRight=492 > 140)
      act(() => {
        window.dispatchEvent(new CustomEvent(VISUAL_VIEWPORT_EVENT, { detail: { vvh: 700, kbInset: 0 } }));
      });
      const controls = parent.querySelector('.dharma-muyu-controls') as HTMLDivElement;
      expect(controls.classList.contains('is-controls-align-left')).toBe(true);

      // Collapse and verify collapsed root ALSO carries data-no-drawer-swipe="true"
      const collapseBtn = parent.querySelector('button[aria-label="收起木鱼诵经"]') as HTMLButtonElement;
      act(() => {
        collapseBtn.click();
      });
      const collapsedRoot = parent.querySelector('[data-testid="dharma-wooden-fish-collapsed"]') as HTMLDivElement;
      expect(collapsedRoot).toBeTruthy();
      expect(collapsedRoot.getAttribute('data-no-drawer-swipe')).toBe('true');

      act(() => {
        root.unmount();
      });
    });
  });

  /* ============================================================================
     WS3 — Voice Engine, Tempo Continuity, Blocked Wake & WebAudio (H7, H8, H9, M5, B1, N2)
     ============================================================================ */
  describe('WS3: Voice Engine, Tempo Continuity, Blocked Wake & WebAudio', () => {
    it('dispose() aborts in-flight prefetch, blocks post-dispose createObjectURL leaks, revokes cached URLs, and allows StrictMode re-activation', async () => {
      const mockAudio = createMockAudio();
      vi.stubGlobal('Audio', vi.fn(() => mockAudio));

      let blobSeq = 0;
      const createObjectURL = vi.fn(() => `blob:dharma-${++blobSeq}`);
      const revokeObjectURL = vi.fn();
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL });
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: revokeObjectURL });

      let ch2Signal: AbortSignal | undefined;
      let resolveCh2Fetch!: (res: Response) => void;
      let resolveCh3Blob!: (blob: Blob) => void;

      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.includes('ch02.v1.mp3')) {
            ch2Signal = init?.signal ?? undefined;
            return new Promise<Response>((resolve) => {
              resolveCh2Fetch = resolve;
            });
          }
          if (url.includes('ch03.v1.mp3')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              headers: new Headers({ 'content-type': 'audio/mpeg' }),
              blob: () =>
                new Promise<Blob>((resolve) => {
                  resolveCh3Blob = resolve;
                }),
            } as unknown as Response);
          }
          return Promise.resolve(makeAudioResponse(0x2a));
        }),
      );

      const player = new DharmaChantVoicePlayer();
      // Populate ch01 in cache
      player.prefetchStudioChapter(1);
      await flushMicrotasks();
      expect(createObjectURL).toHaveBeenCalledTimes(1);

      // Start two in-flight prefetches (ch02 stuck on fetch, ch03 stuck on res.blob())
      player.prefetchStudioChapter(2);
      player.prefetchStudioChapter(3);
      await flushMicrotasks();
      expect(ch2Signal?.aborted).toBe(false);

      // Dispose aborts in-flight fetch controllers and revokes cached blob URL
      player.dispose();
      expect(ch2Signal?.aborted).toBe(true);
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:dharma-1');

      // Even if late responses/blobs settle after dispose(), zero post-dispose createObjectURL leaks occur
      resolveCh2Fetch(makeAudioResponse(0x11));
      resolveCh3Blob(new Blob([new Uint8Array(128).fill(0x22)], { type: 'audio/mpeg' }));
      await flushMicrotasks();
      expect(createObjectURL).toHaveBeenCalledTimes(1);

      // React 19 <StrictMode> re-activation: same player instance works cleanly after dispose()
      const engines: string[] = [];
      player.unlock();
      await player.playStudioChapter({
        chapterIndex: 1,
        startLocalClauseIndex: 0,
        tempo: 'normal',
        onEngineResolved: (e) => engines.push(e),
        onClauseEnter: vi.fn(),
        onChapterEnded: vi.fn(),
        onErrorOrFallback: vi.fn(),
      });
      await flushMicrotasks();
      expect(engines).toContain('studio');
      expect(createObjectURL).toHaveBeenCalledTimes(2);
      expect(mockAudio.play).toHaveBeenCalled();

      // Full component mount under React 19 <StrictMode> (triggers mount -> cleanup dispose -> remount)
      vi.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      act(() => {
        root.render(
          <StrictMode>
            <DharmaWoodenFishWidget variant="dunhuang" beatIntervalMs={3200} />
          </StrictMode>,
        );
      });
      const voiceBtn = container.querySelector('[data-testid="dharma-voice-toggle-btn"]') as HTMLButtonElement;
      await act(async () => {
        voiceBtn.click();
        await flushMicrotasks();
      });
      expect(voiceBtn.getAttribute('aria-pressed')).toBe('true');
      expect(container.querySelector('[data-testid="dharma-wooden-fish-widget"]')?.classList.contains('is-speaking')).toBe(
        true,
      );

      act(() => {
        root.unmount();
      });
      player.dispose();
    });

    it('isolates shared inflightFetches when Caller A aborts, prevents unlock().then() from pausing new audio, and resets unlocked=false on NotAllowedError in both playStudioChapter and playAudioObjectUrl', async () => {
      let resolveUnlockPlay: (() => void) | null = null;
      let playBehavior: 'resolve' | 'defer-unlock' | 'not-allowed' = 'resolve';

      const mockAudio = createMockAudio(() => {
        if (playBehavior === 'defer-unlock' && mockAudio.src.startsWith('data:audio/wav')) {
          return new Promise<void>((resolve) => {
            resolveUnlockPlay = resolve;
          });
        }
        if (playBehavior === 'not-allowed' && !mockAudio.src.startsWith('data:audio/wav')) {
          return Promise.reject(Object.assign(new Error('Autoplay blocked'), { name: 'NotAllowedError' }));
        }
        return Promise.resolve();
      });
      vi.stubGlobal('Audio', vi.fn(() => mockAudio));

      let blobSeq = 0;
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: vi.fn(() => `blob:shared-${++blobSeq}`),
      });
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: vi.fn() });

      let ch1FetchCount = 0;
      let ch1Signal: AbortSignal | undefined;
      let resolveCh1!: (res: Response) => void;

      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.includes('ch01.v1.mp3')) {
            ch1FetchCount += 1;
            if (ch1FetchCount === 1) {
              ch1Signal = init?.signal ?? undefined;
              return new Promise<Response>((resolve) => {
                resolveCh1 = resolve;
              });
            }
          }
          return Promise.resolve(
            new Response(new Uint8Array(128).fill(0x44), {
              status: 200,
              headers: { 'content-type': 'audio/mpeg' },
            }),
          );
        }),
      );

      const player = new DharmaChantVoicePlayer();

      // (1) Shared inflightFetches isolation: Caller A starts ch01 fetch, Caller B joins via prefetch, Caller A aborts via stop()
      const callerAFallback = vi.fn();
      const callerA = player.playStudioChapter({
        chapterIndex: 1,
        startLocalClauseIndex: 0,
        tempo: 'normal',
        onClauseEnter: vi.fn(),
        onChapterEnded: vi.fn(),
        onErrorOrFallback: callerAFallback,
      });
      player.prefetchStudioChapter(1); // Caller B shares the same inflightFetches key
      expect(ch1FetchCount).toBe(1);

      player.stop(); // Aborts Caller A's activeAbort only
      await callerA;
      expect(callerAFallback).not.toHaveBeenCalled();
      expect(ch1Signal?.aborted).toBe(false);

      // Resolve shared fetch -> populates cache for Caller B so next play hits cache with 0 new fetches
      resolveCh1(
        new Response(new Uint8Array(128).fill(0x55), {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        }),
      );
      await flushMicrotasks();

      // (2) unlock().then() never pauses or resets newly started studio audio
      playBehavior = 'defer-unlock';
      player.unlock();
      expect(resolveUnlockPlay).not.toBeNull();

      playBehavior = 'resolve';
      await player.playStudioChapter({
        chapterIndex: 1,
        startLocalClauseIndex: 0,
        tempo: 'normal',
        onClauseEnter: vi.fn(),
        onChapterEnded: vi.fn(),
        onErrorOrFallback: vi.fn(),
      });
      expect(ch1FetchCount).toBe(1); // Confirmed cache hit from Caller B!
      mockAudio.currentTime = 4.25;
      mockAudio.pause.mockClear();

      resolveUnlockPlay!();
      await flushMicrotasks();
      expect(mockAudio.pause).not.toHaveBeenCalled();
      expect(mockAudio.currentTime).toBe(4.25);

      // (3) NotAllowedError in playStudioChapter resets unlocked = false so subsequent unlock() re-attempts silent WAV unlock
      playBehavior = 'not-allowed';
      const studioEngines: string[] = [];
      await player.playStudioChapter({
        chapterIndex: 1,
        startLocalClauseIndex: 0,
        tempo: 'normal',
        onEngineResolved: (e) => studioEngines.push(e),
        onClauseEnter: vi.fn(),
        onChapterEnded: vi.fn(),
        onErrorOrFallback: vi.fn(),
      });
      await flushMicrotasks();
      expect(studioEngines).toContain('blocked');

      playBehavior = 'resolve';
      mockAudio.play.mockClear();
      player.unlock();
      expect(mockAudio.src.startsWith('data:audio/wav')).toBe(true);
      expect(mockAudio.play).toHaveBeenCalledTimes(1);
      await flushMicrotasks();

      // (4) NotAllowedError in playAudioObjectUrl (neural speak) also resets unlocked = false
      playBehavior = 'not-allowed';
      const neuralRes = await player.speak('如是我闻', 'yunyang', 'normal');
      expect(neuralRes).toEqual({ engine: 'blocked', completed: false, cancelled: false });

      playBehavior = 'resolve';
      mockAudio.play.mockClear();
      player.unlock();
      expect(mockAudio.src.startsWith('data:audio/wav')).toBe(true);
      expect(mockAudio.play).toHaveBeenCalledTimes(1);

      player.dispose();
    });

    it('defers readyState===0 mid-chapter seek to loadedmetadata (cleaning up on stop()), pauses on playAudioObjectUrl watchdog, throttles offline studio fetch for 30s, and reports unavailable honestly', async () => {
      vi.useFakeTimers();
      const mockAudio = createMockAudio();
      mockAudio.readyState = 0;
      vi.stubGlobal('Audio', vi.fn(() => mockAudio));

      let blobSeq = 0;
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: vi.fn(() => `blob:seek-${++blobSeq}`),
      });
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: vi.fn() });

      let fetchMode: 'ok' | 'offline' | 'neural-503' = 'ok';
      let studioFetchCount = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes('/dharma/audio/')) studioFetchCount += 1;
          if (fetchMode === 'offline') {
            return Promise.reject(new TypeError('Failed to fetch'));
          }
          if (fetchMode === 'neural-503' && url.includes('/api/dharma/tts')) {
            return Promise.resolve({
              ok: false,
              status: 503,
              headers: new Headers({ 'content-type': 'application/json' }),
              blob: () => Promise.resolve(new Blob([])),
            } as unknown as Response);
          }
          return Promise.resolve(makeAudioResponse(0x66));
        }),
      );

      const player = new DharmaChantVoicePlayer();
      const ch1Clause3Sec = DIAMOND_SUTRA_CHAPTER_AUDIO[0]!.clauseStarts[3]!;
      expect(ch1Clause3Sec).toBeGreaterThan(0.05);

      // (1) readyState === 0 defers seek to loadedmetadata
      await player.playStudioChapter({
        chapterIndex: 1,
        startLocalClauseIndex: 3,
        tempo: 'normal',
        onClauseEnter: vi.fn(),
        onChapterEnded: vi.fn(),
        onErrorOrFallback: vi.fn(),
      });
      expect(mockAudio.currentTime).toBe(0);
      expect(mockAudio.listeners.loadedmetadata?.length).toBe(1);
      mockAudio.emit('loadedmetadata');
      expect(mockAudio.currentTime).toBe(ch1Clause3Sec);

      // Stopping before loadedmetadata removes the listener and prevents late seek mutation
      mockAudio.currentTime = 0;
      await player.playStudioChapter({
        chapterIndex: 1,
        startLocalClauseIndex: 4,
        tempo: 'normal',
        onClauseEnter: vi.fn(),
        onChapterEnded: vi.fn(),
        onErrorOrFallback: vi.fn(),
      });
      expect(mockAudio.listeners.loadedmetadata?.length).toBe(1);
      player.stop();
      expect(mockAudio.listeners.loadedmetadata?.length ?? 0).toBe(0);
      mockAudio.emit('loadedmetadata');
      expect(mockAudio.currentTime).toBe(0);

      // (2) playAudioObjectUrl watchdog pauses hung audio element after 14s
      mockAudio.readyState = 4;
      const speakPromise = player.speak('应无所住而生其心', 'yunyang', 'normal');
      await flushMicrotasks();
      mockAudio.pause.mockClear();
      await vi.advanceTimersByTimeAsync(14_100);
      const watchdogRes = await speakPromise;
      expect(mockAudio.pause).toHaveBeenCalledTimes(1);
      expect(watchdogRes).toEqual({ engine: 'neural', completed: true, cancelled: false });

      // (3) Offline studio fetch activates 30s studioCooldownUntil and resets on unlock() / dispose()
      player.dispose();
      studioFetchCount = 0;
      fetchMode = 'offline';

      player.prefetchStudioChapter(5);
      await flushMicrotasks();
      expect(studioFetchCount).toBe(1);

      // Throttled during 30s cooldown
      player.prefetchStudioChapter(6);
      await flushMicrotasks();
      expect(studioFetchCount).toBe(1);

      vi.advanceTimersByTime(29_000);
      player.prefetchStudioChapter(6);
      await flushMicrotasks();
      expect(studioFetchCount).toBe(1);

      // Expires after 30s
      vi.advanceTimersByTime(1_500);
      player.prefetchStudioChapter(6);
      await flushMicrotasks();
      expect(studioFetchCount).toBe(2);

      // unlock() resets studioCooldownUntil immediately
      player.unlock();
      player.prefetchStudioChapter(7);
      await flushMicrotasks();
      expect(studioFetchCount).toBe(3);

      // dispose() resets studioCooldownUntil immediately
      player.dispose();
      player.prefetchStudioChapter(8);
      await flushMicrotasks();
      expect(studioFetchCount).toBe(4);

      // (4) speak() reports 'unavailable' honestly when speechSynthesis is missing or errors
      player.dispose();
      fetchMode = 'neural-503';
      Object.defineProperty(window, 'speechSynthesis', { configurable: true, writable: true, value: undefined });
      const enginesMissing: string[] = [];
      const resMissing = await player.speak('凡所有相', 'yunxi', 'normal', (e) => enginesMissing.push(e));
      expect(resMissing).toEqual({ engine: 'unavailable', completed: false, cancelled: false });
      expect(enginesMissing).toEqual(['unavailable']);
      expect(enginesMissing).not.toContain('web_speech');

      class ErrorUtterance {
        text: string;
        lang = '';
        rate = 1;
        pitch = 1;
        volume = 1;
        voice: unknown = null;
        onend: (() => void) | null = null;
        onerror: ((ev: { error: string }) => void) | null = null;
        constructor(text: string) {
          this.text = text;
        }
      }
      vi.stubGlobal('SpeechSynthesisUtterance', ErrorUtterance);
      Object.defineProperty(window, 'speechSynthesis', {
        configurable: true,
        writable: true,
        value: {
          getVoices: vi.fn(() => []),
          cancel: vi.fn(),
          speak: vi.fn((u: ErrorUtterance) => {
            u.onerror?.({ error: 'synthesis-failed' });
          }),
        },
      });
      const enginesErr: string[] = [];
      const resErr = await player.speak('皆是虚妄', 'xiaoxiao', 'normal', (e) => enginesErr.push(e));
      expect(resErr).toEqual({ engine: 'unavailable', completed: false, cancelled: false });
      expect(enginesErr[enginesErr.length - 1]).toBe('unavailable');

      player.dispose();
    });

    it('updates playbackRate smoothly when toggling 节拍 during Studio MP3 playback without calling stop() or skipping clause', async () => {
      vi.useFakeTimers();
      const mockAudio = createMockAudio();
      vi.stubGlobal('Audio', vi.fn(() => mockAudio));
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: vi.fn(() => 'blob:tempo-smooth'),
      });
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: vi.fn() });
      const fetchMock = vi.fn(() => Promise.resolve(makeAudioResponse(0x77)));
      vi.stubGlobal('fetch', fetchMock);

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      act(() => {
        root.render(<DharmaWoodenFishWidget variant="dunhuang" beatIntervalMs={3200} />);
      });

      const voiceBtn = container.querySelector('[data-testid="dharma-voice-toggle-btn"]') as HTMLButtonElement;
      await act(async () => {
        voiceBtn.click();
        await flushMicrotasks();
      });

      expect(mockAudio.playbackRate).toBe(1.0);
      const cursorBefore = localStorage.getItem(DHARMA_CURSOR_KEY);
      const fetchesBefore = fetchMock.mock.calls.length;

      // Open popover and spy on stop()/pause() BEFORE toggling tempo
      act(() => {
        (container.querySelector('[data-testid="dharma-chapter-seal"]') as HTMLButtonElement).click();
      });
      const stopSpy = vi.spyOn(DharmaChantVoicePlayer.prototype, 'stop');
      mockAudio.pause.mockClear();

      const tempoBtn = container.querySelector('[data-testid="dharma-popover-tempo-toggle"]') as HTMLButtonElement;
      act(() => {
        tempoBtn.click();
      });

      expect(mockAudio.playbackRate).toBe(0.9);
      expect(localStorage.getItem(DHARMA_TEMPO_KEY)).toBe('serene');
      expect(stopSpy).not.toHaveBeenCalled();
      expect(mockAudio.pause).not.toHaveBeenCalled();
      expect(localStorage.getItem(DHARMA_CURSOR_KEY)).toBe(cursorBefore);
      expect(fetchMock.mock.calls.length).toBe(fetchesBefore);

      // Toggle back to normal -> playbackRate returns to 1.0 seamlessly
      act(() => {
        tempoBtn.click();
      });
      expect(mockAudio.playbackRate).toBe(1.0);
      expect(localStorage.getItem(DHARMA_TEMPO_KEY)).toBe('normal');
      expect(stopSpy).not.toHaveBeenCalled();
      expect(mockAudio.pause).not.toHaveBeenCalled();
      expect(localStorage.getItem(DHARMA_CURSOR_KEY)).toBe(cursorBefore);

      act(() => {
        root.unmount();
      });
    });

    it('stops 3.2s retry spam when autoplay is blocked, renders wake button, wakes on capture click (not pointerdown), and ignores [data-dharma-no-wake="true"]', async () => {
      vi.useFakeTimers();
      let blockAudio = true;
      const mockAudio = createMockAudio(() => {
        if (blockAudio && !mockAudio.src.startsWith('data:audio/wav')) {
          return Promise.reject(Object.assign(new Error('Autoplay blocked'), { name: 'NotAllowedError' }));
        }
        return Promise.resolve();
      });
      vi.stubGlobal('Audio', vi.fn(() => mockAudio));
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: vi.fn(() => 'blob:wake-test'),
      });
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: vi.fn() });
      vi.stubGlobal(
        'fetch',
        vi.fn(() => Promise.resolve(makeAudioResponse(0x88))),
      );

      localStorage.setItem(DHARMA_VOICE_ENABLED_KEY, '1');
      const playStudioSpy = vi.spyOn(DharmaChantVoicePlayer.prototype, 'playStudioChapter');

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      act(() => {
        root.render(<DharmaWoodenFishWidget variant="dunhuang" beatIntervalMs={3200} />);
      });

      // Open popover before initial beat so we can inspect the wake button without triggering seal click wake
      act(() => {
        (container.querySelector('[data-testid="dharma-chapter-seal"]') as HTMLButtonElement).click();
      });

      // Initial beat hits NotAllowedError -> blocked state + wake button + live status announcement
      await act(async () => {
        await vi.advanceTimersByTimeAsync(80);
        await flushMicrotasks();
      });
      expect(playStudioSpy).toHaveBeenCalledTimes(1);

      const liveRegion = container.querySelector('.dharma-sr-only[role="status"][aria-live="polite"]')!;
      expect(liveRegion.textContent).toContain('拦截了自动播音');
      expect(container.querySelector('[data-testid="dharma-voice-wake-btn"]')).toBeTruthy();

      // Advance 5 full 3.2s intervals: visual beats continue, but audio playback is NOT spammed
      await act(async () => {
        await vi.advanceTimersByTimeAsync(16_000);
        await flushMicrotasks();
      });
      expect(playStudioSpy).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[data-testid="dharma-voice-wake-btn"]')).toBeTruthy();

      // Pointerdown (inside popover so popover stays open) and IME/Modifier keydown must NOT wake blocked voice
      blockAudio = false;
      const popHead = container.querySelector('.dharma-sp-head') as HTMLElement;
      await act(async () => {
        popHead.dispatchEvent(createPointerEvent('pointerdown'));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', isComposing: true, bubbles: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', bubbles: true }));
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="dharma-voice-wake-btn"]')).toBeTruthy();
      expect(liveRegion.textContent).toContain('拦截了自动播音');
      expect(playStudioSpy).toHaveBeenCalledTimes(1);

      // Clicking .dharma-muyu-stage-btn (carries data-dharma-no-wake="true") must NOT double-fire spawnClauseAt
      const stageBtn = container.querySelector('.dharma-muyu-stage-btn') as HTMLButtonElement;
      expect(stageBtn.getAttribute('data-dharma-no-wake')).toBe('true');
      const cursorBeforeStage = Number(localStorage.getItem(DHARMA_CURSOR_KEY) ?? '0');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
        stageBtn.click();
        await flushMicrotasks();
      });
      expect(playStudioSpy).toHaveBeenCalledTimes(2);
      expect(Number(localStorage.getItem(DHARMA_CURSOR_KEY))).toBe(cursorBeforeStage + 1);
      expect(container.querySelector('[data-testid="dharma-voice-wake-btn"]')).toBeNull();

      // Re-enter blocked state via chapter jump -> wake via capture click on document.body (outside no-wake)
      blockAudio = true;
      const ch2Btn = container.querySelectorAll<HTMLButtonElement>('.dharma-sp-ch-btn')[1]!;
      await act(async () => {
        ch2Btn.click();
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="dharma-voice-wake-btn"]')).toBeTruthy();
      const callsBeforeBodyWake = playStudioSpy.mock.calls.length;

      blockAudio = false;
      const outsideEl = document.createElement('div');
      document.body.appendChild(outsideEl);
      await act(async () => {
        outsideEl.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await flushMicrotasks();
      });
      expect(playStudioSpy).toHaveBeenCalledTimes(callsBeforeBodyWake + 1);
      expect(container.querySelector('[data-testid="dharma-voice-wake-btn"]')).toBeNull();

      // Re-enter blocked state once more -> clicking explicit [data-testid="dharma-voice-wake-btn"] wakes cleanly once
      blockAudio = true;
      const ch3Btn = container.querySelectorAll<HTMLButtonElement>('.dharma-sp-ch-btn')[2]!;
      await act(async () => {
        ch3Btn.click();
        await flushMicrotasks();
      });
      const wakeBtn = container.querySelector('[data-testid="dharma-voice-wake-btn"]') as HTMLButtonElement;
      expect(wakeBtn).toBeTruthy();
      expect(wakeBtn.getAttribute('data-dharma-no-wake')).toBe('true');
      const callsBeforeWakeBtn = playStudioSpy.mock.calls.length;

      blockAudio = false;
      await act(async () => {
        wakeBtn.click();
        await flushMicrotasks();
      });
      expect(playStudioSpy).toHaveBeenCalledTimes(callsBeforeWakeBtn + 1);
      expect(container.querySelector('[data-testid="dharma-voice-wake-btn"]')).toBeNull();

      // Verify discrete live region & tag also announce 'unavailable' when studio+neural+WebSpeech are all unavailable
      // Pick Chapter 10 (not prefetched by Chapter 3 playback) so offline fetch actually misses cache
      Object.defineProperty(window, 'speechSynthesis', { configurable: true, writable: true, value: undefined });
      vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('offline'))));
      const ch10Btn = container.querySelectorAll<HTMLButtonElement>('.dharma-sp-ch-btn')[9]!;
      await act(async () => {
        ch10Btn.click();
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="dharma-voice-unavailable-tag"]')).toBeTruthy();
      expect(liveRegion.textContent).toContain('暂不支持语音诵读');

      act(() => {
        root.unmount();
      });
    });

    it('playSandalwoodFishTone() resumes suspended AudioContext without queuing burst, disconnects nodes in onended, and recovers from closed state', () => {
      vi.useFakeTimers();

      interface MockOscNode {
        type: string;
        frequency: { setValueAtTime: ReturnType<typeof vi.fn>; exponentialRampToValueAtTime: ReturnType<typeof vi.fn> };
        connect: ReturnType<typeof vi.fn>;
        disconnect: ReturnType<typeof vi.fn>;
        start: ReturnType<typeof vi.fn>;
        stop: ReturnType<typeof vi.fn>;
        onended: (() => void) | null;
      }
      interface MockGainNode {
        gain: {
          setValueAtTime: ReturnType<typeof vi.fn>;
          linearRampToValueAtTime: ReturnType<typeof vi.fn>;
          exponentialRampToValueAtTime: ReturnType<typeof vi.fn>;
        };
        connect: ReturnType<typeof vi.fn>;
        disconnect: ReturnType<typeof vi.fn>;
      }
      interface MockCtx {
        state: 'suspended' | 'running' | 'closed';
        currentTime: number;
        destination: object;
        resume: ReturnType<typeof vi.fn>;
        createOscillator: ReturnType<typeof vi.fn>;
        createGain: ReturnType<typeof vi.fn>;
        oscillators: MockOscNode[];
        gains: MockGainNode[];
      }

      const createdContexts: MockCtx[] = [];
      let nextInitialState: 'suspended' | 'running' = 'suspended';

      const AudioCtxCtor = vi.fn(() => {
        const oscillators: MockOscNode[] = [];
        const gains: MockGainNode[] = [];
        const ctx: MockCtx = {
          state: nextInitialState,
          currentTime: 1.5,
          destination: {},
          resume: vi.fn(() => Promise.resolve()),
          createOscillator: vi.fn(() => {
            const osc: MockOscNode = {
              type: 'sine',
              frequency: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
              connect: vi.fn(),
              disconnect: vi.fn(),
              start: vi.fn(),
              stop: vi.fn(),
              onended: null,
            };
            oscillators.push(osc);
            return osc;
          }),
          createGain: vi.fn(() => {
            const gain: MockGainNode = {
              gain: {
                setValueAtTime: vi.fn(),
                linearRampToValueAtTime: vi.fn(),
                exponentialRampToValueAtTime: vi.fn(),
              },
              connect: vi.fn(),
              disconnect: vi.fn(),
            };
            gains.push(gain);
            return gain;
          }),
          oscillators,
          gains,
        };
        createdContexts.push(ctx);
        return ctx;
      });

      vi.stubGlobal('AudioContext', AudioCtxCtor);

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      try {
        act(() => {
          root.render(<DharmaWoodenFishWidget variant="dunhuang" beatIntervalMs={3200} />);
        });
        // Let initial 60ms silent beat complete (after mount useEffect registers it) before enabling WebAudio
        act(() => {
          vi.advanceTimersByTime(80);
        });

        // 1. Suspended context: calls resume() and returns early without queuing oscillator burst
        const soundBtn = container.querySelector('button[aria-label="开启木鱼梵音"]') as HTMLButtonElement;
        act(() => {
          soundBtn.click();
        });
        expect(createdContexts).toHaveLength(1);
        const ctx1 = createdContexts[0]!;
        expect(ctx1.resume).toHaveBeenCalledTimes(1);
        expect(ctx1.oscillators).toHaveLength(0);
        expect(ctx1.gains).toHaveLength(0);

        // 2. Running context: spawns body+knock oscillators and disconnects all oscillators & gains in onended
        ctx1.state = 'running';
        const stageBtn = container.querySelector('.dharma-muyu-stage-btn') as HTMLButtonElement;
        act(() => {
          vi.advanceTimersByTime(250);
          stageBtn.click();
        });
        expect(ctx1.oscillators).toHaveLength(2);
        expect(ctx1.gains).toHaveLength(2);
        for (const osc of ctx1.oscillators) {
          expect(osc.start).toHaveBeenCalledTimes(1);
          expect(osc.stop).toHaveBeenCalledTimes(1);
          expect(osc.disconnect).not.toHaveBeenCalled();
          osc.onended?.();
          expect(osc.disconnect).toHaveBeenCalledTimes(1);
        }
        for (const gain of ctx1.gains) {
          expect(gain.disconnect).toHaveBeenCalledTimes(1);
        }

        // 3. Closed context recovery: constructs a fresh AudioContext and plays cleanly
        ctx1.state = 'closed';
        nextInitialState = 'running';
        act(() => {
          vi.advanceTimersByTime(250);
          stageBtn.click();
        });
        expect(createdContexts).toHaveLength(2);
        expect(createdContexts[1]!.oscillators).toHaveLength(2);
        expect(createdContexts[1]!.gains).toHaveLength(2);
      } finally {
        for (const ctx of createdContexts) {
          ctx.state = 'closed';
        }
        act(() => {
          root.unmount();
        });
      }
    });
  });

  /* ============================================================================
     WS4, WS5 & WS6 — Contrast, CSS Contracts, Backdrop & App Resilience
     ============================================================================ */
  describe('WS4/WS5/WS6: 6-Theme WCAG Contrast, CSS Contracts, Backdrop & Storage Resilience', () => {
    const dharmaCssRaw = fs
      .readFileSync(path.resolve(__dirname, '../../styles/dharma-light.css'), 'utf8')
      .replace(/\r\n/g, '\n');
    const themeCssRaw = fs
      .readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8')
      .replace(/\r\n/g, '\n');
    const dharmaSheet = parseCssSheet(dharmaCssRaw);
    const themeSheet = parseCssSheet(themeCssRaw);

    const extractTokenMap = (sheet: ParsedCssSheet, selector: string): Record<string, string> => {
      const map: Record<string, string> = {};
      for (const rule of sheet.rules) {
        if (rule.media !== null || rule.selector !== selector) continue;
        for (const [k, d] of Object.entries(rule.declarations)) {
          if (k.startsWith('--')) map[k] = d.value;
        }
      }
      return map;
    };

    it('passes programmatic WCAG 2.1 contrast thresholds across Dunhuang Light, Song Zen Light, and Dunhuang Dark', () => {
      const dunhuangLight = extractTokenMap(
        dharmaSheet,
        ":root[data-theme='light']:not([data-theme-preset='monochrome'])",
      );
      const songZenLight = {
        ...dunhuangLight,
        ...extractTokenMap(dharmaSheet, ":root[data-theme='light'][data-theme-preset='song_zen']"),
      };
      const dunhuangDark = {
        ...extractTokenMap(themeSheet, ':root'),
        ...extractTokenMap(themeSheet, ":root[data-theme='dark'][data-theme-preset='classic']"),
      };

      // 1. Dunhuang Light: --accent on --bg/--surface/--well/--raised >= 4.5:1
      const dhAccent = parseColorValue('var(--accent)', dunhuangLight);
      for (const surface of ['--bg', '--surface', '--well', '--raised'] as const) {
        const ratio = wcagContrast(dhAccent, parseColorValue(`var(${surface})`, dunhuangLight));
        expect(ratio, `Dunhuang Light --accent on ${surface} (${ratio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(4.5);
      }

      // Dunhuang Light: --on-primary on --primary, --primary-hover, and both stops of --dharma-send-grad >= 4.5:1
      const dhOnPrimary = parseColorValue('var(--on-primary)', dunhuangLight);
      for (const btnBg of ['--primary', '--primary-hover'] as const) {
        const ratio = wcagContrast(dhOnPrimary, parseColorValue(`var(${btnBg})`, dunhuangLight));
        expect(ratio, `Dunhuang Light --on-primary on ${btnBg} (${ratio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(4.5);
      }
      const sendGradStops = Array.from(dunhuangLight['--dharma-send-grad']!.matchAll(/#[0-9a-f]{6}/gi)).map((m) => m[0]!);
      expect(sendGradStops.length).toBeGreaterThanOrEqual(2);
      for (const stop of sendGradStops) {
        const ratio = wcagContrast(dhOnPrimary, parseColorValue(stop, dunhuangLight));
        expect(ratio, `Dunhuang Light --on-primary on send-grad ${stop} (${ratio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(4.5);
      }

      // Dunhuang Light: --offline on --rail >= 4.5:1
      const dhOfflineRatio = wcagContrast(
        parseColorValue('var(--offline)', dunhuangLight),
        parseColorValue('var(--rail)', dunhuangLight),
      );
      expect(dhOfflineRatio, `Dunhuang Light --offline on --rail (${dhOfflineRatio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(4.5);

      // 2. Song Zen Light: --offline on --rail >= 4.5:1 and active seal mix >= 7.2:1
      const szOfflineRatio = wcagContrast(
        parseColorValue('var(--offline)', songZenLight),
        parseColorValue('var(--rail)', songZenLight),
      );
      expect(szOfflineRatio, `Song Zen Light --offline on --rail (${szOfflineRatio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(4.5);

      const activeSealRule = dharmaSheet.rules.find(
        (r) => r.media === '(hover: none), (pointer: coarse)' && r.selector === '.dharma-sp-ch-btn.is-now:active',
      );
      expect(activeSealRule).toBeDefined();
      const activeSealBg = parseColorValue(activeSealRule!.declarations.background!.value, songZenLight);
      const activeSealFg = parseColorValue(activeSealRule!.declarations.color!.value, songZenLight);
      const szActiveSealRatio = wcagContrast(activeSealFg, activeSealBg);
      expect(
        szActiveSealRatio,
        `Song Zen active seal mix (${szActiveSealRatio.toFixed(2)}:1)`,
      ).toBeGreaterThanOrEqual(7.2);

      // 3. Dunhuang Dark: --on-primary (#14100a) on --primary (#c48e3b), --primary-hover (#d6a04a), --accent, --accent-solid >= 5.6:1
      expect(dunhuangDark['--on-primary']).toBe('#14100a');
      expect(dunhuangDark['--primary']).toBe('#c48e3b');
      expect(dunhuangDark['--primary-hover']).toBe('#d6a04a');
      const dhDarkFg = parseColorValue('var(--on-primary)', dunhuangDark);
      for (const token of ['--primary', '--primary-hover', '--accent', '--accent-solid'] as const) {
        const ratio = wcagContrast(dhDarkFg, parseColorValue(`var(${token})`, dunhuangDark));
        expect(ratio, `Dunhuang Dark --on-primary on ${token} (${ratio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(5.6);
      }
    });

    it('enforces dharma-light.css hover-media gating, active seal protection, reader z-index/transition, FAB retreat, and mobile +184px clearance', () => {
      // 1. Zero unguarded :hover rules outside @media (hover: hover) (except explicit coarse sticky-hover transform reset)
      const hoverRules = dharmaSheet.rules.filter((r) => r.selector.includes(':hover'));
      expect(hoverRules.length).toBeGreaterThan(0);
      for (const rule of hoverRules) {
        const isHoverMedia = Boolean(rule.media && /\(hover:\s*hover\)/i.test(rule.media));
        const isCoarseStickyReset =
          Boolean(rule.media && /\(hover:\s*none\)|\(pointer:\s*coarse\)/i.test(rule.media)) &&
          Object.keys(rule.declarations).every((prop) => prop === 'transform') &&
          rule.declarations.transform?.value === 'none';
        expect(
          isHoverMedia || isCoarseStickyReset,
          `Unguarded :hover rule found: "${rule.selector}" (media=${String(rule.media)})`,
        ).toBe(true);
      }

      // 2. .dharma-sp-ch-btn.is-now:active (and .dharma-sp-chip.is-armed:active) protected without opacity: 0.88
      const activeSealNow = dharmaSheet.rules.find(
        (r) => r.media === '(hover: none), (pointer: coarse)' && r.selector === '.dharma-sp-ch-btn.is-now:active',
      );
      expect(activeSealNow).toBeDefined();
      expect(activeSealNow!.declarations.opacity).toBeUndefined();
      expect(activeSealNow!.declarations.color).toEqual({ value: '#fff9ee', important: true });
      expect(activeSealNow!.declarations.background?.value).toContain('color-mix');
      for (const activeRule of dharmaSheet.rules.filter((r) => r.selector.includes(':active'))) {
        expect(activeRule.declarations.opacity?.value).not.toBe('0.88');
      }

      // 3. .dharma-muyu-root.is-reader-open sets z-index: 98 and transition: opacity; .is-fixed-clamped uses position: fixed
      const readerOpenRule = dharmaSheet.rules.find(
        (r) => r.media === null && r.selector === '.dharma-muyu-root.is-reader-open',
      );
      expect(readerOpenRule?.declarations['z-index']?.value).toBe('98');
      expect(readerOpenRule?.declarations.transition?.value).toMatch(/^opacity\b/);
      const fixedClampedRule = dharmaSheet.rules.find(
        (r) => r.media === null && r.selector === '.dharma-sutra-popover.is-fixed-clamped',
      );
      expect(fixedClampedRule?.declarations.position?.value).toBe('fixed');
      expect(fixedClampedRule?.declarations['z-index']?.value).toBe('98');

      // 4. FAB retreat on body:has(.dharma-sutra-popover) and html[data-dharma-reader-open='1']
      for (const sel of [
        'body:has(.dharma-sutra-popover) .cc-feedback-fab',
        "html[data-dharma-reader-open='1'] .cc-feedback-fab",
      ]) {
        const rule = dharmaSheet.rules.find((r) => r.media === null && r.selector === sel);
        expect(rule, `Missing FAB retreat rule for ${sel}`).toBeDefined();
        expect(rule!.declarations.opacity?.value).toBe('0');
        expect(rule!.declarations.visibility?.value).toBe('hidden');
        expect(rule!.declarations['pointer-events']?.value).toBe('none');
      }

      // 5. Mobile <=640px expanded FAB +184px clearance (B3)
      const mobileFabRule = dharmaSheet.rules.find(
        (r) =>
          Boolean(r.media?.includes('max-width: 640px')) &&
          r.selector === 'body:has(.dharma-muyu-root:not(.is-collapsed)) .cc-feedback-fab.is-dharma-offset',
      );
      expect(mobileFabRule).toBeDefined();
      expect(mobileFabRule!.declarations.bottom?.value).toContain('+ 184px');
      expect(mobileFabRule!.declarations.bottom?.value).toContain('safe-area-inset-bottom');
    });

    it('enforces 932x430 coarse landscape card reset & safe-area insets, >=40px/44px coarse targets, <=420px 4-col grid, all :focus-visible selectors, and complete prefers-reduced-motion: reduce', () => {
      // 1. 932x430 coarse landscape .v3-workspace-card reset + safe-area insets
      const landscapeCardReset = dharmaSheet.rules.find(
        (r) =>
          Boolean(r.media?.includes('(max-height: 560px) and (pointer: coarse)')) &&
          r.selector === ":root[data-theme='light']:not([data-theme-preset='monochrome']) .v3-workspace-card",
      );
      expect(landscapeCardReset).toBeDefined();
      expect(landscapeCardReset!.declarations['border-radius']?.value).toBe('0');
      expect(landscapeCardReset!.declarations.border?.value).toBe('0');
      expect(landscapeCardReset!.declarations['box-shadow']?.value).toBe('none');

      const landscapeRoot = dharmaSheet.rules.find(
        (r) =>
          Boolean(r.media?.includes('(max-height: 560px) and (pointer: coarse)')) &&
          r.selector === '.dharma-muyu-root',
      );
      expect(landscapeRoot?.declarations.right?.value).toContain('env(safe-area-inset-right, 0px)');

      const landscapePopover = dharmaSheet.rules.find(
        (r) => Boolean(r.media?.includes('max-height: 560px')) && r.selector === '.dharma-sutra-popover',
      );
      expect(landscapePopover?.declarations.left?.value).toContain('env(safe-area-inset-left, 0px)');
      expect(landscapePopover?.declarations.right?.value).toContain('env(safe-area-inset-right, 0px)');
      expect(landscapePopover?.declarations['max-height']?.value).toContain('env(safe-area-inset-top, 0px)');

      const landscapeFab = dharmaSheet.rules.find(
        (r) =>
          r.media === '(max-height: 560px) and (pointer: coarse)' &&
          r.selector === 'body:has(.dharma-muyu-root:not(.is-collapsed)) .cc-feedback-fab.is-dharma-offset',
      );
      expect(landscapeFab?.declarations.right?.value).toContain('env(safe-area-inset-right, 0px)');

      // 2. Coarse touch targets >= 40px/44px and <=420px 4-col grid
      const coarseMedia = '(hover: none), (pointer: coarse)';
      const getCoarseDecls = (sel: string): Record<string, ParsedCssDecl> => {
        const merged: Record<string, ParsedCssDecl> = {};
        for (const r of dharmaSheet.rules) {
          if (r.media === coarseMedia && r.selector === sel) {
            Object.assign(merged, r.declarations);
          }
        }
        return merged;
      };

      expect(Number.parseInt(getCoarseDecls('.dharma-muyu-pill')['min-height']!.value, 10)).toBeGreaterThanOrEqual(40);
      expect(Number.parseInt(getCoarseDecls('.dharma-muyu-ctrl-btn')['min-height']!.value, 10)).toBeGreaterThanOrEqual(40);
      expect(Number.parseInt(getCoarseDecls('.dharma-chapter-seal')['min-height']!.value, 10)).toBeGreaterThanOrEqual(40);
      expect(Number.parseInt(getCoarseDecls('.dharma-sp-ch-btn')['min-height']!.value, 10)).toBeGreaterThanOrEqual(40);
      expect(Number.parseInt(getCoarseDecls('.dharma-sp-chip')['min-height']!.value, 10)).toBeGreaterThanOrEqual(40);
      expect(Number.parseInt(getCoarseDecls('.dharma-sp-voice-btn')['min-height']!.value, 10)).toBeGreaterThanOrEqual(40);
      expect(Number.parseInt(getCoarseDecls('.dharma-sp-engine-btn')['min-height']!.value, 10)).toBeGreaterThanOrEqual(40);
      expect(Number.parseInt(getCoarseDecls('.dharma-sp-close')['min-width']!.value, 10)).toBeGreaterThanOrEqual(44);
      expect(Number.parseInt(getCoarseDecls('.dharma-sp-close')['min-height']!.value, 10)).toBeGreaterThanOrEqual(44);

      const grid420 = dharmaSheet.rules.find(
        (r) => r.media === '(max-width: 420px)' && r.selector === '.dharma-sp-ch-grid',
      );
      expect(grid420?.declarations['grid-template-columns']?.value).toBe('repeat(4, minmax(0, 1fr))');

      // 3. All 9+ interactive :focus-visible selectors present with explicit outline
      const expectedFocusSelectors = [
        '.dharma-muyu-stage-btn:focus-visible',
        '.dharma-chapter-seal:focus-visible',
        '.dharma-muyu-ctrl-btn:focus-visible',
        '.dharma-sutra-progress-pill:focus-visible',
        '.dharma-sp-close:focus-visible',
        '.dharma-sp-ch-btn:focus-visible',
        '.dharma-sp-voice-btn:focus-visible',
        '.dharma-sp-chip:focus-visible',
        '.dharma-sp-engine-btn:focus-visible',
        '.dharma-muyu-pill:focus-visible',
        '.dharma-sutra-popover:focus-visible',
      ];
      for (const sel of expectedFocusSelectors) {
        const rule = dharmaSheet.rules.find((r) => r.media === null && r.selector === sel);
        expect(rule, `Missing :focus-visible rule for ${sel}`).toBeDefined();
        expect(rule!.declarations.outline?.value).toContain('var(--accent)');
      }

      // 4. Complete prefers-reduced-motion: reduce (opacity-only verse fade + is-pulsing + .dharma-sutra-popover animation off)
      const reducedRules = dharmaSheet.rules.filter((r) => r.media === '(prefers-reduced-motion: reduce)');
      expect(reducedRules.length).toBeGreaterThan(0);

      for (const animOffSel of ['.dharma-muyu-ctrl-btn.is-pulsing', '.dharma-sutra-popover']) {
        const r = reducedRules.find((rule) => rule.selector === animOffSel);
        expect(r?.declarations.animation).toEqual({ value: 'none', important: true });
      }
      for (const verseSel of ['.dharma-sutra-verse.sway-left', '.dharma-sutra-verse.sway-right']) {
        const r = reducedRules.find((rule) => rule.selector === verseSel);
        expect(r?.declarations.animation?.value).toContain('dharma-vsutra-reduced');
      }
      const reducedKeyframes = dharmaSheet.keyframes['dharma-vsutra-reduced'];
      expect(reducedKeyframes).toBeDefined();
      expect(reducedKeyframes).toContain('opacity');
      expect(reducedKeyframes).not.toContain('transform');
    });

    it('DharmaLotusBuddhaBackdrop hides broken <img> on onError and recovers cleanly on variant switch round-trip', () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      act(() => {
        root.render(<DharmaLotusBuddhaBackdrop variant="dunhuang" />);
      });
      const img1 = container.querySelector('img.dharma-buddha-img') as HTMLImageElement;
      expect(img1).toBeTruthy();
      expect(img1.getAttribute('src')).toBe('/dharma/buddha-lotus.v1.webp');

      // Broken image hides cleanly while preserving architectural frame
      act(() => {
        img1.dispatchEvent(new Event('error'));
      });
      expect(container.querySelector('img.dharma-buddha-img')).toBeNull();
      expect(container.querySelector('.dharma-sutra-inner-frame')).toBeTruthy();

      // Switch to song_zen -> image mounts cleanly
      act(() => {
        root.render(<DharmaLotusBuddhaBackdrop variant="song_zen" />);
      });
      const img2 = container.querySelector('img.dharma-buddha-img') as HTMLImageElement;
      expect(img2).toBeTruthy();
      expect(img2.getAttribute('src')).toBe('/dharma/song-zen-buddha.v1.webp');

      // Round-trip back to dunhuang -> failedSrc cleared by asset.src effect so dunhuang image recovers
      act(() => {
        root.render(<DharmaLotusBuddhaBackdrop variant="dunhuang" />);
      });
      const img3 = container.querySelector('img.dharma-buddha-img') as HTMLImageElement;
      expect(img3).toBeTruthy();
      expect(img3.getAttribute('src')).toBe('/dharma/buddha-lotus.v1.webp');

      act(() => {
        root.unmount();
      });
    });

    it('App.tsx guards localStorage.getItem/setItem in try/catch while preserving exact setAttribute/setItem contracts and booting safely when storage throws', () => {
      // Static source contract check
      const appTsx = fs.readFileSync(path.resolve(__dirname, '../../App.tsx'), 'utf8').replace(/\r\n/g, '\n');
      expect(appTsx).toMatch(
        /useState<'dark' \| 'light'>\(\(\) => \{\s*try \{[\s\S]*?localStorage\.getItem\('cc_theme'\)[\s\S]*?\} catch \{[\s\S]*?return DEFAULT_THEME_MODE;/,
      );
      expect(appTsx).toMatch(
        /useState<ThemePreset>\(\(\) => \{\s*try \{[\s\S]*?localStorage\.getItem\(THEME_PRESET_STORAGE_KEY\)[\s\S]*?\} catch \{[\s\S]*?return normalizeThemePreset\(null\);/,
      );
      expect(appTsx).toContain("document.documentElement.setAttribute('data-theme', theme);");
      expect(appTsx).toContain("document.documentElement.setAttribute('data-theme-preset', themePreset);");
      expect(appTsx).toMatch(
        /try \{\s*localStorage\.setItem\('cc_theme', theme\);\s*localStorage\.setItem\(THEME_PRESET_STORAGE_KEY, themePreset\);\s*\} catch/,
      );

      // Runtime resilience check: App boots cleanly even when localStorage throws SecurityError
      vi.spyOn(authApi, 'status').mockImplementation(() => new Promise(() => {}));
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new DOMException('Storage disabled', 'SecurityError');
      });
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('Storage disabled', 'SecurityError');
      });

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      expect(() => {
        act(() => {
          root.render(<App />);
        });
      }).not.toThrow();

      expect(document.documentElement.getAttribute('data-theme')).toBe('light');
      expect(document.documentElement.getAttribute('data-theme-preset')).toBe('song_zen');

      act(() => {
        root.unmount();
      });
    });
  });
});
