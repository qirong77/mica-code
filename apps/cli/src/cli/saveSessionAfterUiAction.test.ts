import { describe, expect, it, vi } from 'vitest';
import { saveSessionAfterUiAction } from './runAppServer.js';

// `HostContext` 是这个模块内部的契约，不为测试导出：用参数类型取它。
type UiActionContext = Parameters<typeof saveSessionAfterUiAction>[0];

/**
 * UI 动作之后的落盘（面板按钮、插件设置、会话级状态、能力选择）。
 *
 * 这些动作发生在两轮之间，手上没有 turn 的租约：本地会话直接写就行，云端会话要求
 * 「写入必须持有已 await 的租约」。以前这里调同步的 `saveCurrent`，云模式下用户点一下
 * 「需求开发」按钮就收到 `Cloud session writes require an awaited lease`——点击本身
 * 没做错任何事。
 */

function ctxWith(controller: Record<string, unknown>, sessionId: string | null = 'session-1'): UiActionContext {
  return { sessionId, sessionController: controller } as unknown as UiActionContext;
}

describe('saveSessionAfterUiAction', () => {
  it('云端会话走带租约的写入，不碰同步 saveCurrent', async () => {
    const saveCurrent = vi.fn(() => {
      throw new Error('Cloud session writes require an awaited lease');
    });
    const saveCurrentAsync = vi.fn(async () => true);

    await saveSessionAfterUiAction(ctxWith({ saveCurrent, saveCurrentAsync }));

    expect(saveCurrentAsync).toHaveBeenCalledWith({ allowEmpty: true });
    expect(saveCurrent).not.toHaveBeenCalled();
  });

  it('草稿会话（还没有 id）不写', async () => {
    const saveCurrentAsync = vi.fn(async () => true);

    await saveSessionAfterUiAction(ctxWith({ saveCurrentAsync }, null));

    expect(saveCurrentAsync).not.toHaveBeenCalled();
  });

  it('拿不到租约不抛错：这一份状态留到下一轮 checkpoint', async () => {
    const saveCurrentAsync = vi.fn(async () => {
      throw new Error('Cloud session is being written by another client');
    });

    await expect(
      saveSessionAfterUiAction(ctxWith({ saveCurrentAsync })),
    ).resolves.toBeUndefined();
    expect(saveCurrentAsync).toHaveBeenCalledTimes(1);
  });
});
