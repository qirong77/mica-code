import { useEffect, useState } from 'react';

/** 与 styles.css 里 `.settings-fold` 的过渡时长保持一致。 */
const BODY_ANIMATION_MS = 160;

/**
 * 展开时先挂载再放开高度，收起时先收高度再卸载：编辑器不进 DOM 就不会拖慢长列表，
 * 但收起仍然有过渡而不是瞬间消失。
 */
export function useBodyAnimation(open: boolean) {
  const [mounted, setMounted] = useState(open);
  const [expanded, setExpanded] = useState(open);

  useEffect(() => {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      setMounted(open);
      setExpanded(open);
      return;
    }
    if (open) {
      setMounted(true);
      // 两帧：先让折叠（0fr）那一版真正画出来，再放开高度，过渡才会跑。
      let inner = 0;
      const outer = requestAnimationFrame(() => {
        inner = requestAnimationFrame(() => setExpanded(true));
      });
      return () => {
        cancelAnimationFrame(outer);
        cancelAnimationFrame(inner);
      };
    }
    setExpanded(false);
    if (!mounted) return;
    const timer = window.setTimeout(() => setMounted(false), BODY_ANIMATION_MS);
    return () => window.clearTimeout(timer);
  }, [open, mounted]);

  return { mounted, expanded };
}
