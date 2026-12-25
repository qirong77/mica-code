import { useLayoutEffect, useRef } from 'react';
import './selection-rail.css';

/** 仅用户切换选项时滑动。初始化、异步计数和容器缩放时直接对齐。 */
export function SelectionRail({ value, inset = 0 }: { value: string; inset?: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  const previous = useRef(value);
  useLayoutEffect(() => {
    const line = ref.current;
    const track = line?.parentElement;
    if (!line || !track) return;
    const sync = (animate: boolean) => {
      const item = track.querySelector<HTMLElement>(':scope > [aria-selected="true"], :scope > [aria-pressed="true"]');
      if (!item || !item.offsetWidth) {
        line.hidden = true;
        return;
      }
      const target = `translateX(${item.offsetLeft + inset}px) scaleX(${Math.max(1, item.offsetWidth - inset * 2)})`;
      if (!line.hidden && line.style.transform === target) return;
      line.toggleAttribute('data-moving', animate && !line.hidden);
      line.hidden = false;
      line.style.transform = target;
      if (animate && track.scrollWidth > track.clientWidth) {
        const start = item.offsetLeft;
        const end = start + item.offsetWidth;
        if (start < track.scrollLeft) track.scrollLeft = start;
        else if (end > track.scrollLeft + track.clientWidth) track.scrollLeft = end - track.clientWidth;
      }
    };
    sync(previous.current !== value);
    previous.current = value;
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => sync(false));
    for (const child of track.children) if (child !== line) observer.observe(child);
    observer.observe(track);
    return () => observer.disconnect();
  }, [value, inset]);
  return <span ref={ref} className="mica-selection-rail" aria-hidden="true" />;
}
