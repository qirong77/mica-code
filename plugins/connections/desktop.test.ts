import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { emptyPeerStore, rememberPeer, type PeerStore } from './peers.js';

// Run the real component callbacks and control the render boundary. This catches
// Enter/click/blur callbacks that fire before React commits the busy state.
const hooks = vi.hoisted(() => ({ slots: [] as unknown[], cursor: 0, effects: [] as Array<() => unknown> }));
vi.mock('react', async (actual) => ({
  ...(await actual<typeof import('react')>()),
  useState<T>(initial: T | (() => T)) {
    const index = hooks.cursor++;
    if (!(index in hooks.slots)) hooks.slots[index] = typeof initial === 'function' ? (initial as () => T)() : initial;
    return [
      hooks.slots[index],
      (next: T | ((previous: T) => T)) => {
        hooks.slots[index] = typeof next === 'function' ? (next as (previous: T) => T)(hooks.slots[index] as T) : next;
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
const { default: ConnectionsCard } = await import('./desktop.jsx');
type Element = { type?: string | { name?: string }; props: Record<string, any> };
function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object') return [];
  const element = node as Element;
  return [element, ...elements(element.props?.children)];
}
const byName = (tree: unknown, name: string) =>
  elements(tree).find((element) => typeof element.type !== 'string' && element.type?.name === name)!;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  hooks.slots = [];
  hooks.effects = [];
  hooks.cursor = 0;
  vi.stubGlobal('React', React);
});
afterEach(() => vi.unstubAllGlobals());

async function fixture(options: { current?: string; client?: any } = {}) {
  let disk = rememberPeer(emptyPeerStore(), '10.0.0.2');
  const api = {
    currentHost: () => options.current ?? 'http://127.0.0.1:8787',
    client: options.client,
    readData: vi.fn(async () => ({ value: disk, version: 'one' })),
    writeData: vi.fn(async (next: PeerStore) => {
      disk = next;
      return { ok: true };
    }),
    probe: vi.fn(
      async (): Promise<{ ok: boolean; kind?: string; url?: string; access?: string; error?: string }> => ({
        ok: true,
        url: 'http://10.0.0.2:8787',
        access: 'password',
      }),
    ),
    open: vi.fn(),
  };
  const render = () => {
    hooks.cursor = 0;
    hooks.effects = [];
    const tree = ConnectionsCard({ api, onClose: undefined });
    for (const effect of hooks.effects) effect();
    return tree;
  };
  render();
  await vi.waitFor(() => expect((api.client ?? api).readData).toHaveBeenCalledTimes(1));
  return { api, render };
}

describe('connection card callbacks', () => {
  it('persists deletion and closes the removed entry note editor', async () => {
    const { api, render } = await fixture();
    byName(render(), 'NoteEditButton').props.onClick();
    byName(render(), 'NoteInput').props.onChange('Office');
    byName(render(), 'DeletePeerButton').props.onClick();
    await vi.waitFor(() => expect(byName(render(), 'DeletePeerButton')).toBeUndefined());
    expect(byName(render(), 'NoteInput')).toBeUndefined();
    expect(api.writeData.mock.calls.at(-1)?.[0].peers).toEqual([]);
    expect(api.open).not.toHaveBeenCalled();
  });

  it('keeps the connection when deletion fails and allows retry', async () => {
    const { api, render } = await fixture();
    api.writeData.mockRejectedValueOnce(new Error('disk full'));
    byName(render(), 'DeletePeerButton').props.onClick();
    await vi.waitFor(() => expect(JSON.stringify(render())).toContain('disk full'));
    expect(byName(render(), 'NoteEditButton')).toBeDefined();
    byName(render(), 'DeletePeerButton').props.onClick();
    await vi.waitFor(() => expect(byName(render(), 'DeletePeerButton')).toBeUndefined());
    expect(JSON.stringify(render())).not.toContain('disk full');
  });

  it('starts one probe when the same action fires twice before the next render', async () => {
    const { api, render } = await fixture();
    const probe = deferred<{ ok: boolean; error: string }>();
    api.probe.mockImplementation(() => probe.promise);
    const connect = elements(render()).find(
      (element) => element.type === 'button' && element.props.className?.includes('text-left disabled:opacity-60'),
    )!;
    connect.props.onClick();
    connect.props.onClick();
    const calls = api.probe.mock.calls.length;
    probe.resolve({ ok: false, error: 'offline' });
    await vi.waitFor(() => expect(JSON.stringify(render())).toContain('offline'));
    expect(calls).toBe(1);
  });

  it('remembers an opened webpage with its full URL and shows it in the list', async () => {
    const { api, render } = await fixture();
    const tree = render();
    const input = elements(tree).find((element) => element.props.placeholder?.includes('网页地址'))!;

    input.props.onChange('https://www.zhihu.com/question/123?source=home#answer');
    const updatedTree = render();
    const updatedConnect = elements(updatedTree).find(
      (element) =>
        typeof element.type !== 'string' && element.type?.name === 'Button' && element.props.children === '连接',
    )!;
    updatedConnect.props.onClick();

    await vi.waitFor(() => expect(api.writeData).toHaveBeenCalled());
    expect(api.open).toHaveBeenCalledWith('https://www.zhihu.com/question/123?source=home#answer');
    expect(api.writeData.mock.calls.at(-1)?.[0].peers[0]?.url).toBe(
      'https://www.zhihu.com/question/123?source=home#answer',
    );
    expect(JSON.stringify(render())).toContain('https://www.zhihu.com/question/123?source=home#answer');
    await vi.waitFor(() => expect(peerButtons(render()).every((entry) => !entry.props.disabled)).toBe(true));
    const saved = peerButtons(render()).find((entry) => JSON.stringify(entry).includes('www.zhihu.com'))!;
    saved.props.onClick();
    await vi.waitFor(() => expect(api.open).toHaveBeenCalledTimes(2));
    expect(api.open).toHaveBeenLastCalledWith('https://www.zhihu.com/question/123?source=home#answer');
  });

  it('reports a webpage history save failure without showing an unsaved entry', async () => {
    const { api, render } = await fixture();
    api.writeData.mockRejectedValueOnce(new Error('disk full'));
    const input = elements(render()).find((element) => element.props.placeholder?.includes('网页地址'))!;
    input.props.onChange('https://example.com/docs');
    const button = elements(render()).find(
      (element) =>
        typeof element.type !== 'string' && element.type?.name === 'Button' && element.props.children === '连接',
    )!;
    button.props.onClick();

    await vi.waitFor(() => expect(JSON.stringify(render())).toContain('disk full'));
    expect(api.open).toHaveBeenCalledWith('https://example.com/docs');
    expect(peerButtons(render()).some((entry) => JSON.stringify(entry).includes('example.com'))).toBe(false);
  });

  it('keeps a failed note edit available for retry and only clears it after saving', async () => {
    const { api, render } = await fixture();
    byName(render(), 'NoteEditButton').props.onClick();
    byName(render(), 'NoteInput').props.onChange('Office');
    api.writeData.mockRejectedValueOnce(new Error('disk full'));
    byName(render(), 'NoteInput').props.onSave();
    await vi.waitFor(() => expect(JSON.stringify(render())).toContain('disk full'));
    const retry = byName(render(), 'NoteInput');
    expect(retry?.props.value).toBe('Office');
    retry.props.onSave();
    await vi.waitFor(() => expect(byName(render(), 'NoteInput')).toBeUndefined());
    expect(api.writeData.mock.calls.at(-1)?.[0].peers[0]?.note).toBe('Office');
    expect(JSON.stringify(render())).not.toContain('disk full');
  });
});

it('keeps a newer note draft when the previous save finishes before the next render', async () => {
  const { api, render } = await fixture();
  byName(render(), 'NoteEditButton').props.onClick();
  byName(render(), 'NoteInput').props.onChange('first');
  const editor = byName(render(), 'NoteInput');
  const pending = deferred<{ ok: boolean }>();
  api.writeData.mockReturnValueOnce(pending.promise);
  editor.props.onSave();
  await vi.waitFor(() => expect(api.writeData).toHaveBeenCalledTimes(1));
  // The next change is queued, but React has not rendered or run effects yet.
  editor.props.onChange('newer draft');
  pending.resolve({ ok: true });
  await new Promise<void>((done) => setImmediate(done));
  expect(byName(render(), 'NoteInput')?.props.value).toBe('newer draft');
});

it('serializes remote-access saves and preserves a password edited while a save is pending', async () => {
  const card = await fixture();
  const RemoteAccess = byName(card.render(), 'RemoteAccess').type as (props: unknown) => unknown;
  hooks.slots = [];
  const api = {
    access: {
      get: vi.fn(async () => ({ enabled: true, password: '0000' })),
      set: vi.fn(async (_patch: unknown) => ({ enabled: true, password: 'first' })),
    },
  };
  const render = () => {
    hooks.cursor = 0;
    hooks.effects = [];
    const tree = RemoteAccess({ api });
    for (const effect of hooks.effects) effect();
    return tree;
  };
  const input = () => elements(render()).find((element) => element.props['aria-label'] === '访问口令')!;
  render();
  await vi.waitFor(() => expect(input()).toBeTruthy());
  input().props.onChange('first');
  const saving = input();
  const pending = deferred<{ enabled: boolean; password: string }>();
  api.access.set.mockReturnValueOnce(pending.promise);
  saving.props.onBlur();
  saving.props.onBlur();
  const writes = api.access.set.mock.calls.length;
  input().props.onChange('newer draft');
  pending.resolve({ enabled: true, password: 'first' });
  await vi.waitFor(() => expect(JSON.stringify(render())).toContain('已保存'));
  expect(writes).toBe(1);
  expect(input().props.value).toBe('newer draft');
});

function clientFixture(peers: string[]) {
  let disk = peers.reduce((store, peer) => rememberPeer(store, peer), emptyPeerStore());
  return {
    context: vi.fn(async () => ({ localHost: 'http://127.0.0.1:9911' })),
    readData: vi.fn(async () => ({ value: disk, version: 'client' })),
    writeData: vi.fn(async (next: PeerStore) => {
      disk = next;
      return { ok: true };
    }),
    probe: vi.fn(async (address: string) => ({ ok: true, kind: 'runtime', url: address, access: 'password' })),
    open: vi.fn(async () => {}),
    openWindow: vi.fn(async () => {}),
    local: vi.fn(async () => {}),
  };
}
const peerButtons = (tree: unknown) =>
  elements(tree).filter(
    (element) => element.type === 'button' && element.props.className?.includes('text-left disabled:opacity-60'),
  );

describe('client connections across runtime windows', () => {
  const a = 'http://10.0.0.1:8787';
  const b = 'http://10.0.0.2:8787';
  const c = 'http://10.0.0.3:8787';

  it('shows B, C and Local on A using the client list instead of remote data', async () => {
    const client = clientFixture([c, b, a]);
    const { api, render } = await fixture({ current: a, client });
    expect(peerButtons(render()).map((button) => JSON.stringify(button))).toEqual([
      expect.stringContaining(b),
      expect.stringContaining(c),
    ]);
    const local = elements(render()).find(
      (element) => element.type === 'button' && JSON.stringify(element).includes('Local'),
    )!;
    expect(local).toBeDefined();
    local.props.onClick();
    local.props.onClick();
    await vi.waitFor(() => expect(client.local).toHaveBeenCalledTimes(1));
    expect(client.probe).not.toHaveBeenCalled();
    expect(client.writeData).not.toHaveBeenCalled();
    expect(api.readData).not.toHaveBeenCalled();
    expect(api.writeData).not.toHaveBeenCalled();
    expect(api.open).not.toHaveBeenCalled();
  });

  it('probes and remembers B on the client, then switches through the shell', async () => {
    const client = clientFixture([c, b, a]);
    const { api, render } = await fixture({ current: a, client });
    peerButtons(render())[0]!.props.onClick();
    await vi.waitFor(() => expect(client.openWindow).toHaveBeenCalledWith(b));
    expect(client.probe).toHaveBeenCalledWith(b);
    expect(client.writeData.mock.calls.at(-1)?.[0].peers[0]?.url).toBe(b);
    expect(client.open).not.toHaveBeenCalled();
    expect(api.probe).not.toHaveBeenCalled();
    expect(api.writeData).not.toHaveBeenCalled();
  });

  it('does not show a Local return action on the actual local port', async () => {
    const client = clientFixture([a, b, c]);
    const { render } = await fixture({ current: 'http://127.0.0.1:9911', client });
    await vi.waitFor(() => expect(client.context).toHaveBeenCalledTimes(1));
    expect(peerButtons(render())).toHaveLength(3);
    expect(
      elements(render()).some((element) => element.type === 'button' && JSON.stringify(element).includes('Local')),
    ).toBe(false);
  });

  it('opens an ordinary webpage in its own desktop window without probing it', async () => {
    const client = clientFixture([b]);
    const { render } = await fixture({ current: a, client });
    const input = elements(render()).find((element) => element.props.placeholder?.includes('网页地址'))!;
    input.props.onChange('https://www.zhihu.com/');
    const button = elements(render()).find(
      (element) =>
        typeof element.type !== 'string' && element.type?.name === 'Button' && element.props.children === '连接',
    )!;
    button.props.onClick();

    await vi.waitFor(() => expect(client.writeData).toHaveBeenCalled());
    expect(client.openWindow).toHaveBeenCalledWith('https://www.zhihu.com/');
    expect(client.writeData.mock.calls.at(-1)?.[0].peers[0]?.url).toBe('https://www.zhihu.com/');
    expect(JSON.stringify(render())).toContain('https://www.zhihu.com/');
    expect(client.probe).not.toHaveBeenCalled();
    expect(client.open).not.toHaveBeenCalled();
  });

  it('opens a probed webpage in its own desktop window', async () => {
    const client = clientFixture([b]);
    client.probe.mockResolvedValueOnce({
      ok: true,
      kind: 'web',
      url: 'https://127.0.0.1:8788/docs',
      access: 'password',
    });
    const { render } = await fixture({ current: a, client });
    peerButtons(render())[0]!.props.onClick();

    await vi.waitFor(() => expect(client.writeData).toHaveBeenCalled());
    expect(client.openWindow).toHaveBeenCalledWith('https://127.0.0.1:8788/docs');
    expect(client.open).not.toHaveBeenCalled();
    expect(client.writeData.mock.calls.at(-1)?.[0].peers[0]?.url).toBe('https://127.0.0.1:8788/docs');
  });

  it('remembers the entry behind a login page instead of the login page itself', async () => {
    const client = clientFixture([b]);
    const { render } = await fixture({ current: a, client });
    const input = elements(render()).find((element) => element.props.placeholder?.includes('网页地址'))!;
    input.props.onChange('https://mica.example.com/__mica_login?next=%2F%3Fsession%3Done');
    const button = elements(render()).find(
      (element) =>
        typeof element.type !== 'string' && element.type?.name === 'Button' && element.props.children === '连接',
    )!;
    button.props.onClick();

    await vi.waitFor(() => expect(client.openWindow).toHaveBeenCalledWith('https://mica.example.com/?session=one'));
    await vi.waitFor(() =>
      expect(client.writeData.mock.calls.at(-1)?.[0].peers[0]?.url).toBe('https://mica.example.com/?session=one'),
    );
    expect(client.probe).not.toHaveBeenCalled();
  });

  it('shows a desktop window opening failure instead of silently closing', async () => {
    const client = clientFixture([b]);
    client.openWindow.mockRejectedValueOnce(new Error('window unavailable'));
    const { render } = await fixture({ current: a, client });
    peerButtons(render())[0]!.props.onClick();

    await vi.waitFor(() => expect(JSON.stringify(render())).toContain('window unavailable'));
    expect(client.open).not.toHaveBeenCalled();
  });
});
