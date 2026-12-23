import { expect, it, vi } from 'vitest';
import { fetchSessionServiceWithNode } from './wireObfuscation.js';

vi.mock('node:https', () => ({
  request: (url: URL, _init: unknown, reply: (response: object) => void) => ({
    once: () => {},
    end: () => reply({ statusCode: Number(url.pathname.slice(1)), headers: { etag: '"snapshot"' }, resume() {} }),
  }),
}));

it('keeps conditional responses bodyless without allowing redirects on the Node transport', async () => {
  const get = (status: number) => fetchSessionServiceWithNode(new URL(`https://example.test/${status}`), { redirect: 'error' });
  const response = await get(304);
  expect(response.status).toBe(304);
  expect(response.headers.get('etag')).toBe('"snapshot"');
  expect(response.body).toBeNull();
  await expect(get(302)).rejects.toThrow('Unexpected redirect');
});
