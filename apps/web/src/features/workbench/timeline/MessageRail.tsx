import { useEffect, useState, type RefObject } from 'react';

export interface MessageRailItem {
  id: string;
  preview: string;
  index: number;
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

  useEffect(() => {
    const root = scrollRef.current;
    if (!root || items.length < 3 || typeof IntersectionObserver === 'undefined') return;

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
        // Pick first visible item in order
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
      const el = root.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(it.id)}"]`);
      if (el) io.observe(el);
    }

    return () => io.disconnect();
  }, [items, scrollRef]);

  if (items.length < 3) return null;

  return (
    <nav className="v3-msg-rail" aria-label="对话轮次导航">
      {items.map((item) => {
        const preview = item.preview.replace(/\s+/g, ' ').trim();
        const tip = `#${item.index + 1} ${preview.slice(0, 60)}${preview.length > 60 ? '…' : ''}`;
        return (
          <button
            key={item.id}
            type="button"
            className={`v3-msg-rail-tick ${activeId === item.id ? 'active' : ''}`}
            title={tip}
            aria-label={tip}
            onClick={() => onJumpToBlock(item.id)}
          />
        );
      })}
    </nav>
  );
}
