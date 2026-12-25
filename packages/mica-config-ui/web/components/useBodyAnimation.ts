import { useLayoutEffect, useRef, useState } from 'react';

/** 返回值是本次收起独有的取消函数，供重新展开或卸载时清理。 */
export function afterFoldCloses(node: HTMLElement | null, unmount: () => void) {
  const transition = node?.getAnimations?.().find(
    (animation) => 'transitionProperty' in animation && animation.transitionProperty === 'grid-template-rows',
  );
  if (!transition) {
    // 减少动态效果、无高度变化或不可见时，没有 transitionend 可等。
    unmount();
    return;
  }
  let closing = true;
  const finish = () => {
    if (closing) unmount();
  };
  // 切换系统动效偏好、隐藏窗口等也可能取消过渡。重新展开时先清理旧回调。
  void transition.finished.then(finish, finish);
  return () => {
    closing = false;
  };
}

/**
 * 首屏已展开的行不逐个入场。后续展开在本次提交挂载，由 @starting-style 给出起点。
 * 收起只等待外层网格自己的过渡；反向或取消时浏览器决定剩余时间，不猜一个卸载延迟。
 */
export function useBodyAnimation(open: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState(open ? 'initial' : 'hidden');

  useLayoutEffect(() => {
    if (open) {
      if (phase === 'hidden') setPhase('present');
      return;
    }
    if (phase === 'hidden') return;
    return afterFoldCloses(ref.current, () => setPhase('hidden'));
  }, [open, phase]);

  return {
    mounted: open || phase !== 'hidden',
    foldProps: {
      ref,
      'data-fold-enter': phase === 'initial' ? undefined : true,
      'aria-hidden': open ? undefined : true,
      inert: !open,
    },
  };
}
