import { useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { hasActiveConfirmArm } from '../../../components/ui/ConfirmArm';
import { isFinePointerDevice } from '../../../lib/mobileTouch';
import { hasVisibleChildPopover, isTopmostModalContainer } from '../../../lib/useModalFocus';

export interface MessageRailItem {
  id: string;
  preview: string;
  replyPreview?: string;
  timeLabel?: string;
  index: number;
  turnNumber?: number;
  isLoaded?: boolean;
}

const MAX_RAIL_TICKS = 36;

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

function cleanRailPreview(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`{1,3}([^`]+)`{1,3}/g, '$1')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/[*_~>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function selectRailTicks(
  items: ReadonlyArray<MessageRailItem>,
  activeId: string | null,
  maxTicks = MAX_RAIL_TICKS,
): MessageRailItem[] {
  if (items.length <= maxTicks) return [...items];
  const keepIndices = new Set<number>([0, items.length - 1]);
  const activeIdx = activeId ? items.findIndex((it) => it.id === activeId) : -1;
  if (activeIdx >= 0) keepIndices.add(activeIdx);

  const step = (items.length - 1) / Math.max(1, maxTicks - 1);
  for (let i = 0; i < maxTicks; i++) {
    keepIndices.add(Math.round(i * step));
  }
  return Array.from(keepIndices)
    .sort((a, b) => a - b)
    .map((idx) => items[idx]!);
}

export function MessageRail({
  items,
  scrollRef,
  onJumpToBlock,
}: {
  items: ReadonlyArray<MessageRailItem>;
  scrollRef: RefObject<HTMLDivElement | null>;
  onJumpToBlock: (blockId: string) => void;
}) {
  const [activeId, setActiveId] = useState<string | null>(null);
  const [rovingId, setRovingId] = useState<string | null>(null);
  const [hovered, setHovered] = useState<{ item: MessageRailItem; topPx: number } | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const tooltipId = useId();

  const ticks = useMemo(() => selectRailTicks(items, activeId), [items, activeId]);

  const effectiveRovingId = useMemo(() => {
    if (rovingId && ticks.some((t) => t.id === rovingId)) return rovingId;
    if (activeId && ticks.some((t) => t.id === activeId)) return activeId;
    return ticks[0]?.id ?? null;
  }, [rovingId, activeId, ticks]);

  // Reconcile stale activeId/rovingId/hovered across thread switches, rewinds, and live streaming updates
  useEffect(() => {
    if (items.length < 2) {
      setHovered(null);
      setActiveId(null);
      setRovingId(null);
      return;
    }
    const byId = new Map(items.map((it) => [it.id, it]));
    setActiveId((prev) => (prev && byId.has(prev) ? prev : null));
    setRovingId((prev) => (prev && byId.has(prev) ? prev : null));
    setHovered((prev) => {
      if (!prev) return null;
      const fresh = byId.get(prev.item.id);
      return fresh ? (fresh === prev.item ? prev : { ...prev, item: fresh }) : null;
    });
  }, [items]);

  // WCAG 1.4.13 Escape-dismissible hover/focus preview tooltip (without moving focus)
  const hasHovered = hovered !== null;
  useEffect(() => {
    if (!hasHovered) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape') return;
      if (hasActiveConfirmArm()) return;
      if (
        hasVisibleChildPopover({
          exclude: navRef.current,
          extraSelector: '.v3-rewind-confirm-pop',
        })
      ) {
        return;
      }
      if (!isTopmostModalContainer(navRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      setHovered(null);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [hasHovered]);

  useEffect(() => {
    const root = scrollRef.current;
    if (!root || items.length < 2 || typeof IntersectionObserver === 'undefined') return;

    const visibleSet = new Set<string>();
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const bid = (entry.target as HTMLElement).dataset.blockId;
          if (!bid) continue;
          if (entry.isIntersecting) {
            visibleSet.add(bid);
          } else {
            visibleSet.delete(bid);
          }
        }
        for (const it of items) {
          if (visibleSet.has(it.id)) {
            setActiveId(it.id);
            return;
          }
        }
      },
      { root, threshold: 0.1 },
    );

    for (const it of items) {
      const el = root.querySelector<HTMLElement>(`[data-block-id="${escapeAttrValue(it.id)}"]`);
      if (el) io.observe(el);
    }

    return () => io.disconnect();
  }, [items, scrollRef]);

  if (items.length < 2) return null;

  const showPreview = (item: MessageRailItem, btn: HTMLElement) => {
    const navRect = navRef.current?.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    const rawTop = navRect ? btnRect.top - navRect.top + btnRect.height / 2 : 0;
    const minTop = 56;
    const maxTop = navRect && navRect.height > 112 ? navRect.height - 56 : Math.max(minTop, rawTop);
    const topPx = Math.max(minTop, Math.min(maxTop, rawTop));
    setHovered({ item, topPx });
  };

  return (
    <nav
      ref={navRef}
      className="v3-msg-rail"
      aria-label="对话轮次导航"
      onMouseLeave={() => setHovered(null)}
      onWheel={(e) => {
        const el = scrollRef.current;
        if (!el || e.ctrlKey) return;
        const factor = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1;
        el.scrollTop += e.deltaY * factor;
      }}
    >
      {ticks.map((item, tickIdx) => {
        const preview = cleanRailPreview(item.preview);
        const turnNo = item.turnNumber ?? item.index + 1;
        const unloaded = item.isLoaded === false;
        const ariaLabel = `#${turnNo} ${preview.slice(0, 60)}${unloaded ? '（云端历史，点击按需加载并定位）' : ''}`;
        const isLit = hovered ? hovered.item.id === item.id : activeId === item.id;
        return (
          <button
            key={item.id}
            type="button"
            tabIndex={item.id === effectiveRovingId ? 0 : -1}
            className={`v3-msg-rail-tick ${isLit ? 'active' : ''}${unloaded ? ' is-unloaded' : ''}`}
            aria-label={ariaLabel}
            aria-current={activeId === item.id ? 'location' : undefined}
            aria-describedby={hovered?.item.id === item.id ? tooltipId : undefined}
            onPointerEnter={(e) => {
              if (e.pointerType === 'mouse') showPreview(item, e.currentTarget);
            }}
            onFocus={(e) => {
              setRovingId(item.id);
              if (isFinePointerDevice()) {
                showPreview(item, e.currentTarget);
              }
            }}
            onBlur={() => setHovered(null)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
                e.preventDefault();
                const btns = navRef.current?.querySelectorAll<HTMLButtonElement>('.v3-msg-rail-tick');
                if (!btns || btns.length === 0) return;
                const nextIdx =
                  e.key === 'Home'
                    ? 0
                    : e.key === 'End'
                      ? btns.length - 1
                      : e.key === 'ArrowDown'
                        ? Math.min(btns.length - 1, tickIdx + 1)
                        : Math.max(0, tickIdx - 1);
                const nextItem = ticks[nextIdx];
                if (nextItem) setRovingId(nextItem.id);
                btns[nextIdx]?.focus();
              }
            }}
            onClick={() => onJumpToBlock(item.id)}
          />
        );
      })}

      {hovered && (
        <div
          id={tooltipId}
          className="v3-rail-hover-card"
          style={{ top: hovered.topPx }}
          role="tooltip"
        >
          <div className="v3-rail-hover-head">
            <span className="mono">#{hovered.item.turnNumber ?? hovered.item.index + 1}</span>
            {hovered.item.isLoaded === false && (
              <span className="mono" style={{ opacity: 0.78 }}>云端历史</span>
            )}
            {hovered.item.timeLabel && <span className="mono">{hovered.item.timeLabel}</span>}
          </div>
          {(() => {
            const userClean = cleanRailPreview(hovered.item.preview);
            const replyClean = hovered.item.replyPreview ? cleanRailPreview(hovered.item.replyPreview) : '';
            return (
              <>
                <div className="v3-rail-hover-user">
                  {userClean.length > 96 ? `${userClean.slice(0, 96)}…` : userClean}
                </div>
                {replyClean ? (
                  <div className="v3-rail-hover-reply">
                    {replyClean.length > 96 ? `${replyClean.slice(0, 96)}…` : replyClean}
                  </div>
                ) : hovered.item.isLoaded === false ? (
                  <div className="v3-rail-hover-reply">
                    点击按需加载并定位到此轮对话
                  </div>
                ) : null}
              </>
            );
          })()}
        </div>
      )}
    </nav>
  );
}
