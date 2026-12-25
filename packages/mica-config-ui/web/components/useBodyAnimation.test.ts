import { describe, expect, it, vi } from 'vitest';
import { afterFoldCloses } from './useBodyAnimation.js';

function grid() {
  let finish!: () => void;
  let cancel!: () => void;
  const finished = new Promise<void>((resolve, reject) => {
    finish = resolve;
    cancel = reject;
  });
  const node = {
    getAnimations: () => [
      { transitionProperty: 'opacity', finished: Promise.resolve() },
      { transitionProperty: 'grid-template-rows', finished },
    ],
  } as unknown as HTMLElement;
  return { node, finish, cancel };
}

describe('折叠内容的挂载期', () => {
  it('只等待网格本身，完成时立即卸载，不另等定时器', async () => {
    const { node, finish } = grid();
    const unmount = vi.fn();
    afterFoldCloses(node, unmount);
    await Promise.resolve();
    expect(unmount).not.toHaveBeenCalled();
    finish();
    await Promise.resolve();
    expect(unmount).toHaveBeenCalledOnce();
  });

  it('连续收放时，前一次结束和取消均不能卸载已经重新展开的内容', async () => {
    const unmount = vi.fn();
    for (const end of ['finish', 'cancel'] as const) {
      const animation = grid();
      const reopen = afterFoldCloses(animation.node, unmount);
      reopen?.();
      animation[end]();
      await Promise.resolve();
    }
    expect(unmount).not.toHaveBeenCalled();
  });

  it('无动效时同步卸载，收起途中关闭动效也不会留下不可见表单', async () => {
    const unmount = vi.fn();
    afterFoldCloses({ getAnimations: () => [] } as unknown as HTMLElement, unmount);
    expect(unmount).toHaveBeenCalledOnce();
    const { node, cancel } = grid();
    afterFoldCloses(node, unmount);
    cancel();
    await Promise.resolve();
    expect(unmount).toHaveBeenCalledTimes(2);
  });
});
