import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { PlusIcon } from '../../components/ui/icons';

interface ImagePreviewProps {
  src: string;
  alt: string;
  onError: () => void;
}

type Point = { x: number; y: number };

const MAX_ZOOM = 8;
const STEP = 1.5;

function midpoint(a: Point, b: Point) {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/** Keep the pixel underneath the pointer stable while the image grows or moves. */
function constrain(position: number, image: number, viewport: number) {
  const limit = Math.max(0, (image - viewport) / 2);
  return Math.max(-limit, Math.min(limit, position));
}

export function ImagePreview({ src, alt, onError }: ImagePreviewProps) {
  const frame = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const [loaded, setLoaded] = useState(false);
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 });
  const pointers = useRef(new Map<number, Point>());
  const dragged = useRef(false);
  const start = useRef<Point | null>(null);

  const changeView = useCallback((factor: number, from?: Point, to = from) => {
    const bounds = frame.current?.getBoundingClientRect();
    const photo = image.current;
    if (!bounds || !photo) return;
    const width = photo.offsetWidth;
    const height = photo.offsetHeight;
    const centerX = bounds.left + bounds.width / 2;
    const centerY = bounds.top + bounds.height / 2;
    setView((old) => {
      const scale = Math.min(MAX_ZOOM, Math.max(1, old.scale * factor));
      const ratio = scale / old.scale;
      const x = (to?.x ?? centerX) - centerX - ((from?.x ?? centerX) - centerX - old.x) * ratio;
      const y = (to?.y ?? centerY) - centerY - ((from?.y ?? centerY) - centerY - old.y) * ratio;
      return {
        scale,
        x: constrain(x, width * scale, bounds.width),
        y: constrain(y, height * scale, bounds.height),
      };
    });
  }, []);

  useLayoutEffect(() => {
    const el = frame.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => changeView(1));
    observer.observe(el);
    return () => observer.disconnect();
  }, [changeView]);

  useEffect(() => {
    const el = frame.current;
    if (!el || !loaded) return;
    const wheel = (event: WheelEvent) => {
      if (!event.deltaY) return;
      event.preventDefault();
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? el.clientHeight : 1);
      changeView(Math.exp(-Math.max(-100, Math.min(100, delta)) * 0.004), {
        x: event.clientX, y: event.clientY,
      });
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [changeView, loaded]);

  return (
    <>
      <div
        className="cc-lightbox-viewport"
        ref={frame}
        data-zoomed={view.scale > 1 || undefined}
        onPointerDown={(event) => {
          if (!loaded || event.button !== 0) return;
          const point = { x: event.clientX, y: event.clientY };
          if (!pointers.current.size) {
            start.current = point;
            dragged.current = false;
          } else {
            dragged.current = true;
          }
          pointers.current.set(event.pointerId, point);
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          const active = pointers.current;
          const prior = active.get(event.pointerId);
          if (!prior) return;
          const point = { x: event.clientX, y: event.clientY };
          active.set(event.pointerId, point);
          if (active.size > 2) return;
          const other = [...active.entries()].find(([id]) => id !== event.pointerId)?.[1];
          if (other) {
            const before = Math.hypot(prior.x - other.x, prior.y - other.y);
            const after = Math.hypot(point.x - other.x, point.y - other.y);
            if (before > 0 && after > 0) {
              changeView(after / before, midpoint(prior, other), midpoint(point, other));
            }
          } else if (start.current) {
            if (Math.hypot(point.x - start.current.x, point.y - start.current.y) > 4) dragged.current = true;
            if (dragged.current && view.scale > 1) changeView(1, prior, point);
          }
        }}
        onPointerUp={(event) => pointers.current.delete(event.pointerId)}
        onPointerCancel={(event) => {
          pointers.current.delete(event.pointerId);
          dragged.current = true;
        }}
        onLostPointerCapture={(event) => pointers.current.delete(event.pointerId)}
        onClick={(event) => {
          if (dragged.current || !loaded) return;
          changeView(view.scale > 1 ? 0 : 2, { x: event.clientX, y: event.clientY });
        }}
      >
        {!loaded && <span role="status" className="cc-lightbox-loading">正在加载图片…</span>}
        <img
          ref={image}
          src={src}
          alt={alt}
          className="cc-lightbox-img"
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
          draggable={false}
          onLoad={() => setLoaded(true)}
          onError={onError}
        />
      </div>
      <div className="cc-lightbox-zoom" role="group" aria-label="图片缩放">
        <button type="button" aria-label="缩小图片" disabled={!loaded || view.scale <= 1} onClick={() => changeView(1 / STEP)}>
          <span aria-hidden="true">−</span>
        </button>
        <button
          type="button"
          className="cc-lightbox-fit"
          aria-label="适应窗口"
          data-tip="适应窗口"
          disabled={!loaded || view.scale === 1}
          onClick={() => changeView(0)}
        >
          <span aria-live="polite">{Math.round(view.scale * 100)}%</span>
        </button>
        <button type="button" aria-label="放大图片" disabled={!loaded || view.scale >= MAX_ZOOM} onClick={() => changeView(STEP)}>
          <PlusIcon size={17} />
        </button>
      </div>
    </>
  );
}
