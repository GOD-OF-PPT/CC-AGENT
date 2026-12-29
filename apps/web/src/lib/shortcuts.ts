import { useCallback, useEffect, useRef, useState } from 'react';
import { copyTextToClipboard } from './mobileTouch';

export function isApplePlatform(): boolean {
  if (typeof navigator === 'undefined') return true;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const raw = nav.userAgentData?.platform || navigator.platform || navigator.userAgent || '';
  return /mac|iphone|ipad|ipod/i.test(raw);
}

/**
 * Normalizes macOS shortcut glyphs (⌘/⌥/⌃/⇧/⏎) into OS-accurate labels
 * on Windows/Linux while keeping crisp macOS symbols on Apple platforms.
 */
export function formatShortcutForOs(shortcut: string): string {
  if (!shortcut || isApplePlatform()) return shortcut;
  const parts = shortcut.split(/\s+\/\s+/).map((segment) => {
    const trimmed = segment.trim();
    if (!trimmed) return trimmed;
    let out = trimmed
      .replace(/⌘/g, 'Ctrl+')
      .replace(/⌃/g, 'Ctrl+')
      .replace(/⌥/g, 'Alt+')
      .replace(/⇧/g, 'Shift+')
      .replace(/⏎/g, 'Enter')
      .replace(/\+\+/g, '+')
      .replace(/Ctrl\+Ctrl\+/g, 'Ctrl+')
      .replace(/\+$/g, '');
    // Preserve readable spacing around plain symbols like "Ctrl+Enter" or "Alt+↑"
    out = out.replace(/Ctrl\+\s+/g, 'Ctrl+').replace(/Alt\+\s+/g, 'Alt+').replace(/Shift\+\s+/g, 'Shift+');
    return out;
  });
  return parts.join(' / ');
}

export type CopyFeedbackState = 'idle' | 'ok' | 'fail';

/**
 * Unmount-safe tri-state copy helper (`idle` -> `ok` | `fail`) with automatic reset.
 * Always reports failure honestly so touch & HTTP-LAN users never suffer silent copy no-ops.
 */
export function useCopyFeedback(resetMs = 2000) {
  const [state, setState] = useState<CopyFeedbackState>('idle');
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const copyingRef = useRef(false);
  const seqRef = useRef(0);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const reset = useCallback(() => {
    seqRef.current += 1;
    copyingRef.current = false;
    clearTimer();
    if (mountedRef.current) {
      setState('idle');
    }
  }, [clearTimer]);

  const copy = useCallback(
    async (text: string): Promise<boolean> => {
      if (copyingRef.current) return false;
      const seq = ++seqRef.current;
      copyingRef.current = true;
      clearTimer();

      let ok = false;
      try {
        ok = await copyTextToClipboard(text);
      } catch {
        ok = false;
      } finally {
        if (seqRef.current === seq) {
          copyingRef.current = false;
        }
      }

      if (!mountedRef.current || seqRef.current !== seq) {
        return ok;
      }

      setState(ok ? 'ok' : 'fail');
      if (typeof window !== 'undefined') {
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          if (!mountedRef.current || seqRef.current !== seq) return;
          setState('idle');
        }, ok ? resetMs : Math.max(resetMs, 3200));
      }
      return ok;
    },
    [clearTimer, resetMs],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
      copyingRef.current = false;
      clearTimer();
    };
  }, [clearTimer]);

  return { state, copy, reset };
}
