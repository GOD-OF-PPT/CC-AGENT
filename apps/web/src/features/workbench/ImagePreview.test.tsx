// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { ImagePreview } from './ImagePreview';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Conversation image preview', () => {
  it('enables zoom after load, bounds the range, and opens the next attachment fitted', () => {
    const rootEl = document.createElement('div');
    const root = createRoot(rootEl);
    const onError = vi.fn();
    const show = (src: string) => act(() => {
      root.render(<ImagePreview key={src} src={src} alt="截图" onError={onError} />);
    });
    try {
      show('first.png');
      const [minus, fit, plus] = rootEl.querySelectorAll('button');
      const photo = rootEl.querySelector('img')!;
      expect(plus!.disabled).toBe(true);
      act(() => photo.dispatchEvent(new Event('load')));
      expect(minus!.disabled).toBe(true);
      act(() => plus!.click());
      expect(fit!.textContent).toBe('150%');
      act(() => minus!.click());
      expect(fit!.textContent).toBe('100%');
      act(() => {
        for (let i = 0; i < 10; i++) plus!.click();
      });
      expect(fit!.textContent).toBe('800%');
      expect(plus!.disabled).toBe(true);
      act(() => fit!.click());
      expect(fit!.textContent).toBe('100%');
      const frame = rootEl.querySelector('.cc-lightbox-viewport')!;
      const wheel = new WheelEvent('wheel', { deltaY: -100, cancelable: true });
      act(() => { frame.dispatchEvent(wheel); });
      expect(wheel.defaultPrevented).toBe(true);
      expect(frame.hasAttribute('data-zoomed')).toBe(true);
      show('second.png');
      expect(rootEl.querySelector('.cc-lightbox-fit')?.textContent).toBe('100%');
      act(() => rootEl.querySelector('img')!.dispatchEvent(new Event('error')));
      expect(onError).toHaveBeenCalledOnce();
    } finally {
      act(() => root.unmount());
    }
  });
});
