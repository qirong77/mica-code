import { expect, it } from 'bun:test';
import { MachineRelayHub } from './machine-relay.js';
import { createSessionServer } from './server.js';

const MACHINE = '11111111-1111-4111-8111-111111111111';

it('relays request/response and event frames through the account service', async () => {
  const relay = new MachineRelayHub();
  const machines = [
    { machineId: MACHINE, machineName: 'Travel Mac', previousIds: [] },
  ];
  const server = createSessionServer(
    {
      repository: {} as never,
      objects: {} as never,
    },
    {
      relay,
      machines: {
        list: () => machines,
        register: (machine) => machine,
      },
    },
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Server did not bind');
  const base = `http://127.0.0.1:${address.port}`;
  const json = async (path: string, init?: RequestInit) => {
    const response = await fetch(`${base}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
    });
    return { status: response.status, body: await response.json() };
  };
  try {
    expect((await json('/v1/machines')).body.data.machines[0].online).toBe(false);
    const commandPromise = json(`/v1/machines/${MACHINE}/relay/commands?token=agent-a&wait=1000`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await json('/v1/machines')).body.data.machines[0].online).toBe(true);
    const submitted = await json(`/v1/machines/${MACHINE}/relay/requests`, {
      method: 'POST',
      body: JSON.stringify({
        method: 'POST',
        target: '/api/invoke',
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('{"channel":"stats:machines"}').toString('base64'),
        stream: false,
      }),
    });
    const requestId = submitted.body.data.id;
    const command = await commandPromise;
    expect(command.body.data).toMatchObject({
      id: requestId,
      machineId: MACHINE,
      method: 'POST',
      target: '/api/invoke',
    });
    const resultPromise = json(`/v1/machines/${MACHINE}/relay/requests/${requestId}?wait=1000`);
    await json(`/v1/machines/${MACHINE}/relay/requests/${requestId}/response`, {
      method: 'POST',
      body: JSON.stringify({
        token: 'agent-a',
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('{"ok":true}').toString('base64'),
      }),
    });
    expect((await resultPromise).body.data).toMatchObject({ status: 200 });

    const streamed = await json(`/v1/machines/${MACHINE}/relay/requests`, {
      method: 'POST',
      body: JSON.stringify({
        method: 'GET',
        target: '/api/events',
        headers: {},
        body: '',
        stream: true,
      }),
    });
    const streamId = streamed.body.data.id;
    const streamCommand = await json(
      `/v1/machines/${MACHINE}/relay/commands?token=agent-a&wait=1000`,
    );
    expect(streamCommand.body.data.id).toBe(streamId);
    await json(`/v1/machines/${MACHINE}/relay/requests/${streamId}/events`, {
      method: 'POST',
      body: JSON.stringify({ token: 'agent-a', data: Buffer.from('data: hello\n\n').toString('base64') }),
    });
    const events = await json(
      `/v1/machines/${MACHINE}/relay/requests/${streamId}/events?after=0&wait=1000`,
    );
    expect(Buffer.from(events.body.data.events[0].data, 'base64').toString()).toBe('data: hello\n\n');
    await json(`/v1/machines/${MACHINE}/relay/requests/${streamId}/finish`, {
      method: 'POST',
      body: JSON.stringify({ token: 'agent-a' }),
    });
    expect(
      (
        await json(
          `/v1/machines/${MACHINE}/relay/requests/${streamId}/events?after=1&wait=1000`,
        )
      ).body.data.done,
    ).toBe(true);
  } finally {
    relay.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('isolates requests by machine and rejects a competing live agent token', async () => {
  const relay = new MachineRelayHub();
  const other = '22222222-2222-4222-8222-222222222222';
  try {
    expect(relay.heartbeat(MACHINE, 'agent-a')).toBe(true);
    const submitted = relay.submit(MACHINE, {
      method: 'POST',
      target: '/api/invoke',
      headers: {},
      body: '',
      stream: false,
    });
    await expect(relay.nextCommand(MACHINE, 'agent-b', '0')).rejects.toMatchObject({
      status: 409,
      code: 'relay_conflict',
    });
    expect(await relay.waitForResponse(other, submitted.id, '0')).toBeNull();
    const command = await relay.nextCommand(MACHINE, 'agent-a', '0');
    expect(command?.id).toBe(submitted.id);
    expect(relay.requestActive(other, 'agent-a', submitted.id)).toBe(false);
    expect(relay.heartbeat(MACHINE, 'new-process', Date.now())).toBe(true);
    expect(relay.heartbeat(MACHINE, 'agent-a')).toBe(false);
  } finally {
    relay.close();
  }
});

it('wakes an idle command long-poll immediately when the service closes', async () => {
  const relay = new MachineRelayHub();
  const waiting = relay.nextCommand(MACHINE, 'agent-a', '10000');
  await new Promise((resolve) => setTimeout(resolve, 20));
  relay.close();
  expect(
    await Promise.race([
      waiting,
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 500)),
    ]),
  ).toBeNull();
});
