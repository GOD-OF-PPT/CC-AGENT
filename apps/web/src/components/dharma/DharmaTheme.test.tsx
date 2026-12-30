// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from '../layout/AppShell';
import { isDharmaLightTheme } from '../../lib/theme';
import { DharmaLotusBuddhaBackdrop } from './DharmaLotusBuddhaBackdrop';
import {
  DHARMA_COLLAPSED_KEY,
  DHARMA_CURSOR_KEY,
  DHARMA_OFFSET_KEY,
  DHARMA_SOUND_KEY,
  DHARMA_VOICE_ENABLED_KEY,
  DHARMA_VOICE_ID_KEY,
  DIAMOND_SUTRA_VERSES,
  DharmaWoodenFishWidget,
} from './DharmaWoodenFishWidget';
import { getDiamondSutraChapter } from './diamondSutraFullText';
import { DIAMOND_SUTRA_CHAPTER_AUDIO } from './diamondSutraAudioManifest';

function setVisibilityState(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('Dharma Zen Bright Mode Dual Themes (方案 A 敦煌金泥 × 方案 B 宋韵禅院 + 完整三十二分《金刚经》)', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    setVisibilityState('visible');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
    localStorage.clear();
  });

  it('renders independent Scheme A (Dunhuang) and Scheme B (Song Zen) Buddha backdrops with 4-corner framing', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    // Scheme A: Dunhuang Baimiao Buddha + mandala ring + 4 fretwork corners
    act(() => {
      root.render(<DharmaLotusBuddhaBackdrop variant="dunhuang" emphasized />);
    });
    const el = container.querySelector('[data-testid="dharma-buddha-backdrop"]');
    expect(el).toBeTruthy();
    expect(el?.getAttribute('aria-hidden')).toBe('true');
    expect(el?.getAttribute('data-dharma-variant')).toBe('dunhuang');
    expect(el?.classList.contains('is-emphasized')).toBe(true);
    expect(el?.querySelectorAll('.dharma-corner-orn')).toHaveLength(4);
    expect(el?.querySelector('.dharma-buddha-mandala-ring')).toBeTruthy();
    expect(el?.querySelector('img.dharma-buddha-img')?.getAttribute('src')).toBe(
      '/dharma/buddha-lotus.v1.webp',
    );

    // Scheme B: Song Zen Ink Buddha + 4 bamboo-tick corners (no dashed mandala ring)
    act(() => {
      root.render(<DharmaLotusBuddhaBackdrop variant="song_zen" emphasized={false} />);
    });
    expect(el?.getAttribute('data-dharma-variant')).toBe('song_zen');
    expect(el?.classList.contains('is-emphasized')).toBe(false);
    expect(el?.querySelector('.dharma-buddha-mandala-ring')).toBeNull();
    expect(el?.querySelector('img.dharma-buddha-img')?.getAttribute('src')).toBe(
      '/dharma/song-zen-buddha.v1.webp',
    );

    act(() => {
      root.unmount();
    });
  });

  it('chants full 32-chapter Diamond Sutra with persisted progress, interactive Sutra Scroll Popover, chapter jump, dual-variant assets, and pause/collapse guards', () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <DharmaWoodenFishWidget
          variant="dunhuang"
          beatIntervalMs={3200}
        />,
      );
    });

    const restImg = container.querySelector('img.dharma-muyu-frame.frame-rest');
    const strikeImg = container.querySelector('img.dharma-muyu-frame.frame-strike');
    expect(restImg?.getAttribute('src')).toBe('/dharma/novice-muyu-rest.v1.webp');
    expect(strikeImg?.getAttribute('src')).toBe('/dharma/novice-muyu-strike.v1.webp');

    // Opening clause from Chapter 1 spawns at 60ms and persists cursor
    act(() => {
      vi.advanceTimersByTime(80);
    });
    expect(strikeImg?.classList.contains('is-visible')).toBe(true);
    let verses = Array.from(container.querySelectorAll('[data-testid="dharma-sutra-verse"] .dharma-sutra-text'));
    expect(verses).toHaveLength(1);
    expect(verses[0]?.textContent).toBe(DIAMOND_SUTRA_VERSES[0]);
    expect(verses[0]?.textContent).toContain('如是我闻');
    expect(localStorage.getItem(DHARMA_CURSOR_KEY)).toBe('0');

    // Strike pose settles back after 380ms
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(strikeImg?.classList.contains('is-visible')).toBe(false);

    // Next auto beat spawns clause #2
    act(() => {
      vi.advanceTimersByTime(2850);
    });
    verses = Array.from(container.querySelectorAll('[data-testid="dharma-sutra-verse"] .dharma-sutra-text'));
    expect(verses.map((v) => v.textContent)).toEqual([
      DIAMOND_SUTRA_VERSES[0],
      DIAMOND_SUTRA_VERSES[1],
    ]);

    // Click Cinnabar Chapter Seal to open 「经卷浮笺」 32-chapter Sutra Scroll Popover
    const sealBtn = container.querySelector('[data-testid="dharma-chapter-seal"]') as HTMLButtonElement;
    expect(sealBtn.textContent).toContain('第一分 · 法会因由');
    act(() => {
      sealBtn.click();
    });
    const popover = container.querySelector('[data-testid="dharma-sutra-popover"]');
    expect(popover).toBeTruthy();
    const chButtons = Array.from(popover!.querySelectorAll('.dharma-sp-ch-btn')) as HTMLButtonElement[];
    expect(chButtons).toHaveLength(32);

    // Jump directly to Chapter 32 (应化非真分第三十二)
    act(() => {
      chButtons[31]!.click();
    });
    expect(sealBtn.textContent).toContain('第三十二分 · 应化非真');
    expect(popover!.querySelector('[data-testid="dharma-sutra-passage"]')?.textContent).toBe(
      getDiamondSutraChapter(32).fullText,
    );

    // Re-render in Scheme B (`song_zen`) and confirm Song Zen dual-frame monk assets swap cleanly
    act(() => {
      root.render(
        <DharmaWoodenFishWidget
          variant="song_zen"
          beatIntervalMs={3200}
        />,
      );
    });
    expect(container.querySelector('img.dharma-muyu-frame.frame-rest')?.getAttribute('src')).toBe(
      '/dharma/song-zen-monk-rest.v1.webp',
    );
    expect(container.querySelector('img.dharma-muyu-frame.frame-strike')?.getAttribute('src')).toBe(
      '/dharma/song-zen-monk-strike.v1.webp',
    );

    // Manual clicks strictly cap active particles <= 3
    const stageBtn = container.querySelector('.dharma-muyu-stage-btn') as HTMLButtonElement;
    for (let i = 0; i < 4; i++) {
      act(() => {
        vi.advanceTimersByTime(250);
        stageBtn.click();
      });
    }
    expect(container.querySelectorAll('[data-testid="dharma-sutra-verse"]').length).toBeLessThanOrEqual(3);

    // Background visibility pauses auto-strikes cleanly
    act(() => {
      setVisibilityState('hidden');
      vi.advanceTimersByTime(14_000);
    });
    expect(container.querySelectorAll('[data-testid="dharma-sutra-verse"]').length).toBe(0);

    // Sound toggle & collapse persist cleanly
    const soundBtn = container.querySelector('button[aria-label="开启木鱼梵音"]') as HTMLButtonElement;
    act(() => {
      soundBtn.click();
    });
    expect(localStorage.getItem(DHARMA_SOUND_KEY)).toBe('1');

    const collapseBtn = container.querySelector('button[aria-label="收起木鱼诵经"]') as HTMLButtonElement;
    act(() => {
      collapseBtn.click();
    });
    expect(localStorage.getItem(DHARMA_COLLAPSED_KEY)).toBe('1');
    expect(container.querySelector('[data-testid="dharma-wooden-fish-collapsed"]')).toBeTruthy();

    act(() => {
      root.unmount();
    });
  });

  it('scopes Dharma CSS strictly to classic & song_zen light modes while isolating Dark & Monochrome', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/dharma-light.css'), 'utf8').replace(/\r\n/g, '\n');
    expect(css).toContain(":root[data-theme='light']:not([data-theme-preset='monochrome'])");
    expect(css).toContain(":root[data-theme='light'][data-theme-preset='song_zen']");
    expect(css).toContain('.cc-ide-workspace:has(.cc-composer-input:focus) .dharma-muyu-root');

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
      wsSnapshot: { connected: true, phase: 'connected' as const, rttMs: 5, attempt: 0, degraded: false },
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

    // Scheme A (classic + light) => Dharma light active, no extra brand logo inside expanded filter tools
    act(() => {
      root.render(
        <AppShell {...baseProps} onToggleThemePreset={vi.fn()} theme="light" themePreset="classic">
          <div>workspace</div>
        </AppShell>,
      );
    });
    expect(isDharmaLightTheme('light', 'classic')).toBe(true);
    expect(container.querySelector('.session-tools .v4-brand-btn')).toBeNull();
    expect(container.querySelector('button[aria-label="切换视觉主题风格"]')?.getAttribute('data-tip')).toContain('敦煌金泥');
    expect(container.querySelector('button[aria-label="切换泥金夜读"]')).toBeTruthy();

    // Scheme B (song_zen + light) => Dharma light active, Song Zen preset labels
    act(() => {
      root.render(
        <AppShell {...baseProps} onToggleThemePreset={vi.fn()} theme="light" themePreset="song_zen">
          <div>workspace</div>
        </AppShell>,
      );
    });
    expect(isDharmaLightTheme('light', 'song_zen')).toBe(true);
    expect(container.querySelector('.session-tools .v4-brand-btn')).toBeNull();
    expect(container.querySelector('button[aria-label="切换视觉主题风格"]')?.getAttribute('data-tip')).toContain('宋韵禅院');
    expect(container.querySelector('button[aria-label="切换玄漆夜读"]')).toBeTruthy();

    // Dark mode (classic or song_zen) => Dharma light inactive, collapsed mini-rail keeps brand icon
    act(() => {
      root.render(
        <AppShell {...baseProps} sidebarCollapsed onToggleThemePreset={vi.fn()} theme="dark" themePreset="song_zen">
          <div>workspace</div>
        </AppShell>,
      );
    });
    expect(isDharmaLightTheme('dark', 'song_zen')).toBe(false);
    expect(container.querySelector('.v5-mini-rail-brand img[src="/icons/icon-192.v2.png"]')).toBeTruthy();
    expect(container.querySelector('button[aria-label="切换宋韵水墨"]')).toBeTruthy();

    // Monochrome + light => Dharma light inactive, Monochrome preset labels
    act(() => {
      root.render(
        <AppShell {...baseProps} onToggleThemePreset={vi.fn()} theme="light" themePreset="monochrome">
          <div>workspace</div>
        </AppShell>,
      );
    });
    expect(isDharmaLightTheme('light', 'monochrome')).toBe(false);
    expect(container.querySelector('.session-tools .v4-brand-btn')).toBeNull();
    expect(container.querySelector('button[aria-label="切换视觉主题风格"]')?.getAttribute('data-tip')).toContain('精密单色');
    expect(container.querySelector('button[aria-label="切换单色纯炭"]')).toBeTruthy();

    act(() => {
      root.unmount();
    });
  });

  it('supports free pointer dragging with click-vs-drag guard, persistence, and one-click reset', () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(<DharmaWoodenFishWidget variant="dunhuang" beatIntervalMs={3200} />);
    });

    const widget = container.querySelector('[data-testid="dharma-wooden-fish-widget"]') as HTMLDivElement;
    const stageBtn = container.querySelector('.dharma-muyu-stage-btn') as HTMLButtonElement;
    expect(widget.style.getPropertyValue('--dharma-drag-x')).toBe('0px');
    expect(widget.style.getPropertyValue('--dharma-drag-y')).toBe('0px');
    expect(container.querySelector('[data-testid="dharma-reset-pos-btn"]')).toBeNull();

    // Pointer drag >= 6px moves the widget, persists offset, and suppresses accidental strike click
    const PointerCtor = typeof PointerEvent !== 'undefined' ? PointerEvent : MouseEvent;
    act(() => {
      stageBtn.dispatchEvent(
        new PointerCtor('pointerdown', { bubbles: true, button: 0, clientX: 800, clientY: 700, pointerId: 1 } as PointerEventInit),
      );
      stageBtn.dispatchEvent(
        new PointerCtor('pointermove', { bubbles: true, clientX: 660, clientY: 580, pointerId: 1 } as PointerEventInit),
      );
      stageBtn.dispatchEvent(
        new PointerCtor('pointerup', { bubbles: true, clientX: 660, clientY: 580, pointerId: 1 } as PointerEventInit),
      );
    });

    expect(widget.style.getPropertyValue('--dharma-drag-x')).toBe('-140px');
    expect(widget.style.getPropertyValue('--dharma-drag-y')).toBe('-120px');
    expect(localStorage.getItem(DHARMA_OFFSET_KEY)).toBe(JSON.stringify({ dx: -140, dy: -120 }));

    // Synthetic click immediately following drag must NOT spawn an accidental strike
    act(() => {
      stageBtn.click();
    });
    expect(container.querySelectorAll('[data-testid="dharma-sutra-verse"]').length).toBe(0);

    // Reset button appears and returns widget to home position
    const resetBtn = container.querySelector('[data-testid="dharma-reset-pos-btn"]') as HTMLButtonElement;
    expect(resetBtn).toBeTruthy();
    act(() => {
      resetBtn.click();
    });
    expect(widget.style.getPropertyValue('--dharma-drag-x')).toBe('0px');
    expect(widget.style.getPropertyValue('--dharma-drag-y')).toBe('0px');
    expect(localStorage.getItem(DHARMA_OFFSET_KEY)).toBeNull();

    act(() => {
      root.unmount();
    });
  });

  it('plays MiniMax Gentle Senior (温柔学姐) 32-chapter studio audio synced to pauses, and supports secondary neural/Web Speech fallback', async () => {
    vi.useFakeTimers();

    // Verify all 32 chapter audio assets exist on disk and align 1:1 with chapter clause counts
    expect(DIAMOND_SUTRA_CHAPTER_AUDIO).toHaveLength(32);
    for (const track of DIAMOND_SUTRA_CHAPTER_AUDIO) {
      const ch = getDiamondSutraChapter(track.chapterIndex);
      const nextChStart =
        track.chapterIndex < 32
          ? getDiamondSutraChapter(track.chapterIndex + 1).startGlobalClauseIndex
          : DIAMOND_SUTRA_VERSES.length;
      const expectedClauseCount = nextChStart - ch.startGlobalClauseIndex;
      expect(track.clauseStarts).toHaveLength(expectedClauseCount);
      const diskFile = path.resolve(__dirname, '../../../public', track.src.replace(/^\/+/, ''));
      expect(fs.existsSync(diskFile)).toBe(true);
    }

    // Mock HTMLAudioElement with controllable timeupdate & ended events
    const audioListeners: Record<string, Array<() => void>> = {};
    const mockAudio = {
      preload: 'auto',
      src: '',
      volume: 1,
      playbackRate: 1,
      currentTime: 0,
      setAttribute: vi.fn(),
      pause: vi.fn(),
      play: vi.fn(() => Promise.resolve()),
      addEventListener: vi.fn((ev: string, fn: () => void) => {
        (audioListeners[ev] ??= []).push(fn);
      }),
      removeEventListener: vi.fn((ev: string, fn: () => void) => {
        audioListeners[ev] = (audioListeners[ev] ?? []).filter((f) => f !== fn);
      }),
    };
    vi.stubGlobal('Audio', vi.fn(() => mockAudio));
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => 'blob:mock-dharma-audio'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });

    const fetchedUrls: string[] = [];
    let failServer = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        fetchedUrls.push(url);
        if (failServer && url.includes('/api/dharma/tts')) {
          return new Response(JSON.stringify({ error: 'unavailable', fallback: 'web_speech' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(new Uint8Array(128).fill(0x33), {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        });
      }),
    );

    const spokenUtterances: Array<{ text: string; onend: (() => void) | null }> = [];
    class MockUtterance {
      text: string;
      lang = '';
      rate = 1;
      pitch = 1;
      volume = 1;
      voice: unknown = null;
      onend: (() => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    }
    vi.stubGlobal('SpeechSynthesisUtterance', MockUtterance);
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: {
        getVoices: vi.fn(() => []),
        cancel: vi.fn(),
        speak: vi.fn((u: MockUtterance) => {
          spokenUtterances.push(u);
        }),
      },
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(<DharmaWoodenFishWidget variant="dunhuang" beatIntervalMs={3200} />);
    });

    const flushAsync = async () => {
      for (let i = 0; i < 8; i++) {
        await Promise.resolve();
      }
    };

    // Enable voice chanting via hover control button -> defaults to MiniMax 温柔学姐 (`ch01.v1.mp3`) + prefetches `ch02.v1.mp3`
    const voiceBtn = container.querySelector('[data-testid="dharma-voice-toggle-btn"]') as HTMLButtonElement;
    expect(voiceBtn.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      voiceBtn.click();
      await flushAsync();
    });

    expect(localStorage.getItem(DHARMA_VOICE_ENABLED_KEY)).toBe('1');
    expect(voiceBtn.getAttribute('aria-pressed')).toBe('true');
    expect(fetchedUrls).toContain('/dharma/audio/ch01.v1.mp3');
    expect(fetchedUrls).toContain('/dharma/audio/ch02.v1.mp3');
    expect(mockAudio.playbackRate).toBe(1);
    expect(audioListeners.ended?.length).toBe(1);
    expect(container.querySelectorAll('[data-testid="dharma-sutra-verse"]').length).toBe(1);

    // Advancing audio.currentTime past clause #2's snapped timestamp triggers synced floating verse #2
    const ch1Starts = DIAMOND_SUTRA_CHAPTER_AUDIO[0]!.clauseStarts;
    await act(async () => {
      mockAudio.currentTime = ch1Starts[1]! + 0.1;
      (audioListeners.timeupdate ?? []).forEach((fn) => fn());
      await flushAsync();
    });
    expect(container.querySelectorAll('[data-testid="dharma-sutra-verse"]').length).toBe(2);

    // When Chapter 1 MP3 ends, smoothly transitions to Chapter 2 (`ch02.v1.mp3`)
    await act(async () => {
      const ended = [...(audioListeners.ended ?? [])];
      audioListeners.ended = [];
      ended.forEach((fn) => fn());
      await flushAsync();
      vi.advanceTimersByTime(850);
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="dharma-chapter-seal"]')?.textContent).toContain('第二分');

    // Switch voice timbre to 晓晓 inside 「经卷浮笺」 with server 503 -> seamless Web Speech fallback
    failServer = true;
    const sealBtn = container.querySelector('[data-testid="dharma-chapter-seal"]') as HTMLButtonElement;
    act(() => {
      sealBtn.click();
    });
    const voiceButtons = Array.from(container.querySelectorAll('.dharma-sp-voice-btn')) as HTMLButtonElement[];
    expect(voiceButtons.map((b) => b.textContent)).toEqual(['温柔学姐', '云扬', '云希', '晓晓']);
    await act(async () => {
      voiceButtons[3]!.click();
      await flushAsync();
    });
    expect(localStorage.getItem(DHARMA_VOICE_ID_KEY)).toBe('xiaoxiao');
    expect(fetchedUrls.some((u) => u.includes('/api/dharma/tts?') && u.includes('voice=xiaoxiao'))).toBe(true);
    expect(spokenUtterances.length).toBeGreaterThanOrEqual(1);

    act(() => {
      root.unmount();
    });
  });

  it('reveals top circular controls on touch tap / expand, auto-hides after 4.5s, and dismisses on outside tap', () => {
    vi.useFakeTimers();
    const origMatchMedia = window.matchMedia;
    const origInnerW = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    window.matchMedia = vi.fn((q: string) => ({
      matches: q.includes('coarse') || q.includes('hover: none'),
      media: q,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(<DharmaWoodenFishWidget variant="song_zen" beatIntervalMs={3200} />);
      });

      // On <=640px mobile with no stored flag, starts collapsed
      const pill = container.querySelector('.dharma-muyu-pill') as HTMLButtonElement;
      expect(pill).toBeTruthy();

      // Expanding reveals controls immediately (is-controls-open)
      act(() => {
        pill.click();
      });
      const widget = container.querySelector('[data-testid="dharma-wooden-fish-widget"]') as HTMLElement;
      expect(widget).toBeTruthy();
      expect(widget.classList.contains('is-controls-open')).toBe(true);

      // Auto-hides after 4500ms of inactivity
      act(() => {
        vi.advanceTimersByTime(4600);
      });
      expect(widget.classList.contains('is-controls-open')).toBe(false);

      // Tapping the wooden fish stage reveals controls again
      const stageBtn = container.querySelector('.dharma-muyu-stage-btn') as HTMLButtonElement;
      act(() => {
        stageBtn.click();
      });
      expect(widget.classList.contains('is-controls-open')).toBe(true);

      // Tapping outside dismisses controls immediately
      act(() => {
        document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      });
      expect(widget.classList.contains('is-controls-open')).toBe(false);
    } finally {
      act(() => root.unmount());
      window.matchMedia = origMatchMedia;
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origInnerW });
    }
  });
});
