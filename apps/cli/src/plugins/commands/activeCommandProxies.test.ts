import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getActiveContext } from '../../app/activeContext.js';
import { createActiveSessionControllerProxy } from './activeCommandProxies.js';

vi.mock('../../app/activeContext.js', () => ({
  getActiveContext: vi.fn(),
}));

const activeContext = vi.mocked(getActiveContext);

describe('active session controller proxy', () => {
  beforeEach(() => {
    activeContext.mockReset();
  });

  it('forwards async persistence for the terminal cloud session', async () => {
    const saveCurrentAsync = vi.fn(async () => true);
    const saveCurrent = vi.fn();
    activeContext.mockReturnValue({
      agentSessions: { current: () => ({ sessionController: { saveCurrentAsync, saveCurrent } }) },
    } as never);

    const proxy = createActiveSessionControllerProxy({} as never);
    await expect(proxy.saveCurrentAsync?.({ allowEmpty: true })).resolves.toBe(true);
    expect(saveCurrentAsync).toHaveBeenCalledWith({ allowEmpty: true });
    expect(saveCurrent).not.toHaveBeenCalled();
  });

  it('keeps the synchronous fallback for lightweight test/local controllers', async () => {
    const saveCurrent = vi.fn(() => true);
    activeContext.mockReturnValue({
      agentSessions: { current: () => ({ sessionController: { saveCurrent } }) },
    } as never);

    const proxy = createActiveSessionControllerProxy({} as never);
    await expect(proxy.saveCurrentAsync?.()).resolves.toBe(true);
    expect(saveCurrent).toHaveBeenCalledWith(undefined);
  });
});
