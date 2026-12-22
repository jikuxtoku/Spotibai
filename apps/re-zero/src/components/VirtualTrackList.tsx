import React, { useEffect, useRef, useState } from 'react';

export interface VirtualTrackListProps<T> {
  items: readonly T[];
  itemHeight?: number;
  overscan?: number;
  threshold?: number;
  className?: string;
  getKey: (item: T, index: number) => string;
  renderItem: (item: T, index: number) => React.ReactNode;
}

function findScrollParent(el: HTMLElement | null): HTMLElement | null {
  let node = el?.parentElement ?? null;
  while (node) {
    const style = window.getComputedStyle(node);
    const oy = style.overflowY;
    if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

/**
 * Lightweight fixed-row-height windowing list for 200+ track playlists, libraries, and queues.
 * Falls back cleanly to direct flex rendering when `items.length <= threshold` (default 45).
 */
export function VirtualTrackList<T>({
  items,
  itemHeight = 62,
  overscan = 8,
  threshold = 45,
  className = 'flex flex-col gap-0.5',
  getKey,
  renderItem,
}: VirtualTrackListProps<T>): React.ReactElement {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const useVirtual = items.length > threshold;

  const [windowRange, setWindowRange] = useState<{ start: number; end: number }>(() => ({
    start: 0,
    end: Math.min(items.length, 30),
  }));

  useEffect(() => {
    if (!useVirtual) return;
    const container = containerRef.current;
    if (!container) return;

    const scrollParent = findScrollParent(container);
    if (!scrollParent) {
      setWindowRange({ start: 0, end: items.length });
      return;
    }

    let pending = false;
    const recompute = () => {
      pending = false;
      const parentRect = scrollParent.getBoundingClientRect();
      const listRect = container.getBoundingClientRect();
      const viewTop = Math.max(0, parentRect.top - listRect.top);
      const viewHeight = Math.max(100, scrollParent.clientHeight);
      const start = Math.max(0, Math.floor(viewTop / itemHeight) - overscan);
      const end = Math.min(
        items.length,
        Math.ceil((viewTop + viewHeight) / itemHeight) + overscan,
      );
      setWindowRange((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
    };

    const scheduleRecompute = () => {
      if (pending) return;
      pending = true;
      queueMicrotask(recompute);
    };

    recompute();
    scrollParent.addEventListener('scroll', scheduleRecompute, { passive: true });
    const ro = new ResizeObserver(scheduleRecompute);
    ro.observe(scrollParent);

    return () => {
      scrollParent.removeEventListener('scroll', scheduleRecompute);
      ro.disconnect();
    };
  }, [useVirtual, items.length, itemHeight, overscan]);

  if (!useVirtual) {
    return (
      <div ref={containerRef} className={className}>
        {items.map((item, idx) => (
          <React.Fragment key={getKey(item, idx)}>{renderItem(item, idx)}</React.Fragment>
        ))}
      </div>
    );
  }

  const start = Math.max(0, Math.min(windowRange.start, items.length));
  const end = Math.max(start, Math.min(windowRange.end, items.length));
  const totalHeight = items.length * itemHeight;
  const offsetY = start * itemHeight;

  return (
    <div
      ref={containerRef}
      style={{ height: `${totalHeight}px`, position: 'relative' }}
      className={className}
    >
      <div
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          transform: `translate3d(0, ${offsetY}px, 0)`,
        }}
        className="flex flex-col gap-0.5"
      >
        {items.slice(start, end).map((item, relIdx) => {
          const idx = start + relIdx;
          return <React.Fragment key={getKey(item, idx)}>{renderItem(item, idx)}</React.Fragment>;
        })}
      </div>
    </div>
  );
}
