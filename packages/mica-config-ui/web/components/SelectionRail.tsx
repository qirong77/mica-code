import { useLayoutEffect, useRef } from 'react';
import './selection-rail.css';

/** One underline for the entire track. Local offsets stay valid when a tab strip scrolls. */
export function SelectionRail({ value, inset = 0 }: { value: string; inset?: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const line = ref.current;
    const track = line?.parentElement;
    if (!line || !track) return;
    const sync = () => {
      const item = track.querySelector<HTMLElement>(':scope > [aria-selected="true"], :scope > [aria-pressed="true"]');
      if (!item || !item.offsetWidth) {
        line.hidden = true;
        return;
      }
      line.hidden = false;
      line.style.transform = `translateX(${item.offsetLeft + inset}px) scaleX(${Math.max(1, item.offsetWidth - inset * 2)})`;
    };
    sync();
    // Counts can arrive after the selection, moving even tabs whose own width did not change.
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(sync);
    for (const child of track.children) if (child !== line) observer.observe(child);
    observer.observe(track);
    return () => observer.disconnect();
  }, [value, inset]);
  return <span ref={ref} className="mica-selection-rail" aria-hidden="true" />;
}
