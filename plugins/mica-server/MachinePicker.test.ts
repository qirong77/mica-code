import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';

const hooks = vi.hoisted(() => ({ slots: [] as unknown[], cursor: 0, effects: [] as Array<() => unknown> }));
vi.mock('react', async (actual) => ({
  ...(await actual<typeof import('react')>()),
  useState<T>(initial: T | (() => T)) {
    const index = hooks.cursor++;
    if (!(index in hooks.slots))
      hooks.slots[index] = typeof initial === 'function' ? (initial as () => T)() : initial;
    return [
      hooks.slots[index],
      (next: T | ((previous: T) => T)) => {
        hooks.slots[index] =
          typeof next === 'function' ? (next as (previous: T) => T)(hooks.slots[index] as T) : next;
      },
    ];
  },
  useRef<T>(initial: T) {
    const index = hooks.cursor++;
    if (!(index in hooks.slots)) hooks.slots[index] = { current: initial };
    return hooks.slots[index];
  },
  useMemo(factory: () => unknown, deps: unknown[]) {
    const index = hooks.cursor++;
    const previous = hooks.slots[index] as { deps: unknown[]; value: unknown } | undefined;
    if (!previous || deps.some((value, i) => value !== previous.deps[i]))
      hooks.slots[index] = { deps, value: factory() };
    return (hooks.slots[index] as { value: unknown }).value;
  },
  useEffect(effect: () => unknown, deps?: unknown[]) {
    const index = hooks.cursor++;
    const previous = hooks.slots[index] as unknown[] | undefined;
    if (!deps || !previous || deps.some((value, i) => value !== previous[i])) hooks.effects.push(effect);
    hooks.slots[index] = deps;
  },
}));

const { Composer, selectableMachines } = await import('./MachinePicker.jsx');

type Element = { type?: string | { name?: string }; props: Record<string, any> };

function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object') return [];
  const element = node as Element;
  return [element, ...elements(element.props?.children)];
}

beforeEach(() => {
  hooks.slots = [];
  hooks.effects = [];
  hooks.cursor = 0;
  vi.stubGlobal('React', React);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('mica-server computer picker', () => {
  it('selects registered peers by account identity without showing the current computer', () => {
    expect(
      selectableMachines(
        {
          configured: true,
          currentMachineName: 'Studio',
          machines: [
            {
              machineId: 'machine-a',
              machineName: 'Studio',
              online: true,
            },
            {
              machineId: 'machine-b',
              machineName: 'Travel',
              online: true,
            },
          ],
        },
        'machine-a',
      ),
    ).toEqual([
      {
        machineId: 'machine-b',
        machineName: 'Travel',
        online: true,
      },
    ]);
  });

  it('renders the machine label from the Session Service list projection', async () => {
    expect(
      selectableMachines(
        {
          configured: true,
          currentMachineName: 'Studio',
          machines: [
            { value: 'Studio', label: 'Studio', machineId: 'machine-a', online: true },
            { value: 'Travel Mac', label: 'Travel Mac', machineId: 'machine-b', online: true },
          ],
        },
        'machine-a',
      )[0],
    ).toMatchObject({ label: 'Travel Mac', machineId: 'machine-b' });
  });

  it('loads the composer catalog from the mica-server machine registry', async () => {
    const api = {
      currentHost: () => 'http://127.0.0.1:8896',
      web: {
        read: vi.fn(async () => ({
          configured: true,
          currentMachineName: 'Studio',
          machines: [
            {
              value: 'Studio',
              label: 'Studio',
              machineId: 'machine-a',
              online: true,
            },
            {
              value: 'Travel',
              label: 'Travel',
              machineId: 'machine-b',
              online: true,
            },
          ],
        })),
      },
      client: {
        probe: vi.fn(async () => ({
          ok: true,
          kind: 'runtime',
          url: 'http://127.0.0.1:8897',
          access: 'password',
        })),
        openWindow: vi.fn(async () => ({ opened: true })),
      },
    };
    const render = () => {
      hooks.cursor = 0;
      hooks.effects = [];
      const tree = Composer({ api, QuickPickDialog: ({ children }: { children: unknown }) => children });
      for (const effect of hooks.effects) effect();
      return tree;
    };
    render();
    await vi.waitFor(() => expect(api.web.read).toHaveBeenCalledTimes(1));
    const tree = render();
    const trigger = elements(tree).find((element) =>
      String(element.props['aria-label'] || '').startsWith('运行电脑：'),
    )!;
    expect(trigger.props['aria-label']).toBe('运行电脑：Studio');
    expect(JSON.stringify(tree)).not.toContain('machine-a');
    expect(api.client.openWindow).not.toHaveBeenCalled();
  });

  it('never falls back to a local address book', async () => {
    const api = {
      currentHost: () => 'http://127.0.0.1:8896',
      web: {
        read: vi.fn(async () => ({
          configured: false,
          currentMachineName: 'Studio',
          machines: [],
        })),
      },
      readData: vi.fn(),
      client: { probe: vi.fn(), openWindow: vi.fn() },
    };
    hooks.cursor = 0;
    hooks.effects = [];
    Composer({ api, QuickPickDialog: ({ children }: { children: unknown }) => children });
    for (const effect of hooks.effects) effect();
    await vi.waitFor(() => expect(api.web.read).toHaveBeenCalledTimes(1));
    expect(api.readData).not.toHaveBeenCalled();
  });

  it('opens and refreshes only on click, then closes on a second click', () => {
    const api = {
      web: { read: vi.fn(async () => ({ configured: true, currentMachineName: 'Studio', machines: [] })) },
    };
    const render = () => {
      hooks.cursor = 0;
      hooks.effects = [];
      const tree = Composer({ api, QuickPickDialog: ({ children }: { children: unknown }) => children });
      for (const effect of hooks.effects) effect();
      return elements(tree).find((element) => String(element.props['aria-label'] || '').startsWith('运行电脑：'))!;
    };
    const trigger = render();
    expect(trigger.props.onPointerEnter).toBeUndefined();
    expect(trigger.props.onMouseEnter).toBeUndefined();
    expect(trigger.props['aria-expanded']).toBe(false);
    expect(api.web.read).toHaveBeenCalledTimes(1);
    trigger.props.onClick();
    const opened = render();
    expect(opened.props['aria-expanded']).toBe(true);
    expect(api.web.read).toHaveBeenCalledTimes(2);
    opened.props.onClick();
    expect(render().props['aria-expanded']).toBe(false);
    expect(api.web.read).toHaveBeenCalledTimes(2);
  });

  it('highlights the composer machine button when the window is another computer', async () => {
    vi.stubGlobal('location', {
      search: '?remoteMachine=machine-b&remoteMachineName=Travel%20Mac',
    });
    const api = {
      web: {
        read: vi.fn(async () => ({
          configured: true,
          currentMachineName: 'Studio',
          machines: [{ machineId: 'machine-b', machineName: 'Travel Mac', online: true }],
        })),
      },
    };
    const render = () => {
      hooks.cursor = 0;
      hooks.effects = [];
      const tree = Composer({
        api,
        QuickPickDialog: ({ children }: { children: unknown }) => children,
      });
      for (const effect of hooks.effects) effect();
      return tree;
    };
    render();
    await vi.waitFor(() => expect(api.web.read).toHaveBeenCalledTimes(1));
    const trigger = elements(render()).find((element) =>
      String(element.props['aria-label'] || '').startsWith('运行电脑：'),
    )!;
    expect(trigger.props.className).toContain('composer-machine-trigger');
    expect(trigger.props.className).toContain('is-remote');
    expect(trigger.props['aria-label']).toContain('Travel Mac');
    expect(trigger.props['aria-label']).toContain('当前是另一台电脑');
  });

  it('shows this runtime’s LAN access switch and passcode inside the picker', async () => {
    const api = {
      web: {
        read: vi.fn(async () => ({
          configured: true,
          currentMachineName: 'Studio',
          machines: [{ machineId: 'machine-b', machineName: 'Travel', online: true }],
        })),
      },
      // 控制局域网访问不依赖原生客户端桥：Web 页面的 `plugin-host:access-*` 也走同一份策略。
      access: {
        get: vi.fn(async () => ({
          enabled: true,
          password: '0000',
          addresses: ['http://192.168.1.8:8896'],
        })),
        set: vi.fn(async (next) => ({
          enabled: next?.enabled ?? true,
          password: next?.password ?? '0000',
        })),
      },
    };
    const render = () => {
      hooks.cursor = 0;
      hooks.effects = [];
      const tree = Composer({
        api,
        QuickPickDialog: ({ children }: { children: unknown }) => children,
      });
      for (const effect of hooks.effects) effect();
      return tree;
    };
    render();
    await vi.waitFor(() => expect(api.access.get).toHaveBeenCalledTimes(1));
    render();
    const trigger = elements(render()).find((element) =>
      String(element.props['aria-label'] || '').startsWith('运行电脑：'),
    )!;
    trigger.props.onClick();

    const opened = render();
    const toggle = elements(opened).find((element) => element.props.label === '本机局域网访问');
    expect(toggle).toBeTruthy();
    expect(toggle?.props.checked).toBe(true);
    const passcode = elements(opened).find(
      (element) => element.props.placeholder === '访问口令',
    );
    expect(passcode?.props.value).toBe('0000');
    expect(JSON.stringify(opened)).toContain('192.168.1.8:8896');

    await toggle!.props.onChange(false);
    expect(api.access.set).toHaveBeenCalledWith({ enabled: false });
  });
});
