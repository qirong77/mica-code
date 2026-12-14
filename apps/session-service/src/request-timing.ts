import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export type RequestTiming = {
  trace: string;
  inputBytes?: number;
  receiveMs?: number;
  decodeMs?: number;
  encodeMs?: number;
  outputBytes?: number;
  replyAt?: number;
};

export const timings = new AsyncLocalStorage<RequestTiming>();
export function newTiming(value: string | string[] | undefined): RequestTiming {
  const valid = typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value);
  return { trace: valid ? value : randomUUID() };
}

export function timingFields(timing: RequestTiming, now: number): string {
  const { replyAt, ...fields } = timing;
  return Object.entries({ ...fields, replyMs: replyAt === undefined ? undefined : now - replyAt })
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${typeof value === 'number' ? Math.round(value) : value}`).join(' ');
}
