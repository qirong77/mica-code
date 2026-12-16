import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigWebNetworkProxy } from '../../src/shared/types.js';
import { NetworkProxyPage } from './NetworkProxyPage.js';

type SaveOptions = {
  onSaved?(saved: ConfigWebNetworkProxy, value: ConfigWebNetworkProxy): void;
};

const state = vi.hoisted(() => ({
  values: [] as unknown[],
  setState: vi.fn(),
  read: vi.fn(),
  write: vi.fn(async (input: ConfigWebNetworkProxy) => input),
  flush: vi.fn(async () => undefined),
  clearError: vi.fn(),
  schedule: vi.fn(),
  confirm: vi.fn(),
  reload: vi.fn(async () => undefined),
  windowReload: vi.fn(),
  saveOptions: null as SaveOptions | null,
}));

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => {
    const value = state.values.length
      ? state.values.shift()
      : typeof initial === 'function'
        ? (initial as () => unknown)()
        : initial;
    return [value, state.setState];
  },
  useRef: (initial: unknown) => ({ current: initial }),
  useEffect: (effect: () => void) => {
    effect();
    return undefined;
  },
}));

vi.mock('../useAutoSave.js', () => ({
  useAutoSave: (options: SaveOptions) => {
    state.saveOptions = options;
    return {
      status: null,
      saving: false,
      error: null,
      schedule: state.schedule,
      flush: state.flush,
      cancel: vi.fn(),
      clearError: state.clearError,
    };
  },
}));

vi.mock('../api.js', () => ({
  readNetworkProxy: () => state.read(),
  writeNetworkProxy: (input: ConfigWebNetworkProxy) => state.write(input),
}));

vi.mock('../components/DialogHost.js', () => ({
  confirmDialog: (...args: unknown[]) => state.confirm(...args),
}));

vi.mock('../components/PageFrame.js', () => ({
  PageFrame: ({
    title,
    description,
    actions,
    children,
  }: {
    title: ReactNode;
    description: ReactNode;
    actions: ReactNode;
    children: ReactNode;
  }) =>
    createElement(
      'main',
      null,
      createElement('h1', null, title),
      createElement('p', null, description),
      actions,
      children,
    ),
}));

vi.mock('../components/Ui.js', () => ({
  Alert: ({ message }: { message: string }) => createElement('p', null, message),
  SaveStatus: () => null,
  SettingRow: ({ children }: { children: ReactNode }) => createElement('div', null, children),
  SettingsGroup: ({ children }: { children: ReactNode }) => createElement('section', null, children),
}));

vi.mock('../components/ArcoSettings.js', () => ({
  Input: ({ value }: { value: string }) => createElement('div', { 'data-value': value }),
  Select: ({ value }: { value: string }) => createElement('div', { 'data-value': value }),
}));

function renderPage(props: { onReload?(): void | Promise<void> } = {}) {
  renderToStaticMarkup(<NetworkProxyPage onReload={props.onReload} />);
}

async function settle() {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  state.values = [{ mode: 'off' }, false, null];
  state.saveOptions = null;
  state.setState.mockReset();
  state.read.mockReset().mockResolvedValue({ mode: 'off' });
  state.write.mockReset().mockImplementation(async (input: ConfigWebNetworkProxy) => input);
  state.flush.mockReset().mockResolvedValue(undefined);
  state.clearError.mockReset();
  state.schedule.mockReset();
  state.confirm.mockReset();
  state.reload.mockReset().mockResolvedValue(undefined);
  state.windowReload.mockReset();
});

afterEach(() => vi.unstubAllGlobals());

describe('NetworkProxyPage reload prompt', () => {
  it('asks after a changed save succeeds and reloads when confirmed', async () => {
    state.confirm.mockResolvedValue(true);
    renderPage({ onReload: state.reload });
    await settle();

    state.saveOptions?.onSaved?.({ mode: 'system' }, { mode: 'system' });
    await settle();

    expect(state.confirm).toHaveBeenCalledTimes(1);
    expect(state.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '重新加载应用？',
        confirmText: '重新加载',
        cancelText: '稍后',
      }),
    );
    expect(state.reload).toHaveBeenCalledTimes(1);
  });

  it('ignores unchanged values and asks at most once per page after a cancellation', async () => {
    state.confirm.mockResolvedValue(false);
    renderPage({ onReload: state.reload });
    await settle();
    const onSaved = state.saveOptions?.onSaved;
    expect(onSaved).toBeTypeOf('function');

    onSaved?.({ mode: 'off' }, { mode: 'off' });
    await settle();
    expect(state.confirm).not.toHaveBeenCalled();

    onSaved?.({ mode: 'system' }, { mode: 'system' });
    await settle();
    expect(state.confirm).toHaveBeenCalledTimes(1);
    expect(state.reload).not.toHaveBeenCalled();

    onSaved?.(
      { mode: 'manual', url: 'http://127.0.0.1:17890' },
      { mode: 'manual', url: 'http://127.0.0.1:17890' },
    );
    await settle();
    expect(state.confirm).toHaveBeenCalledTimes(1);
    expect(state.reload).not.toHaveBeenCalled();
  });

  it('reloads the current page by default in both config-web hosts', async () => {
    const windowReload = state.windowReload;
    vi.stubGlobal('window', { location: { reload: windowReload } });
    state.confirm.mockResolvedValue(true);
    renderPage();
    await settle();

    state.saveOptions?.onSaved?.({ mode: 'manual', url: 'http://127.0.0.1:17890' }, {
      mode: 'manual',
      url: 'http://127.0.0.1:17890',
    });
    await settle();

    expect(windowReload).toHaveBeenCalledTimes(1);
  });
});
