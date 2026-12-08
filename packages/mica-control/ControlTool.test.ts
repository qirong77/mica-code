import { createServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { ControlTool } from './ControlTool.js';

const ENDPOINTS = [
  {
    id: 'health',
    method: 'GET',
    path: '/health',
    summary: '探活',
    params: []
  },
  {
    id: 'create',
    method: 'POST',
    path: '/create',
    summary: '创建',
    params: [{ name: 'name', in: 'body', required: true, description: '名字' }],
    returns: '{ ok, name }'
  },
  {
    id: 'getItem',
    method: 'GET',
    path: '/items/:id',
    summary: '读一个条目',
    params: []
  },
  {
    id: 'shot',
    method: 'GET',
    path: '/shot',
    summary: '截图',
    params: [{ name: 'raw', in: 'query', required: false, description: '返回图片字节' }]
  }
];

const servers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of servers.splice(0)) await close();
});

async function fixture() {
  const requests: Array<{ method?: string; url?: string; owner?: string; body?: unknown }> = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    let body: unknown;
    if (req.method !== 'GET') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString('utf8');
      body = text ? JSON.parse(text) : undefined;
    }
    requests.push({
      method: req.method,
      url: `${url.pathname}${url.search}`,
      owner: typeof req.headers['x-mica-owner'] === 'string' ? req.headers['x-mica-owner'] : undefined,
      body
    });
    if (url.pathname === '/docs') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ endpoints: ENDPOINTS, guide: '先读文档' }));
      return;
    }
    if (url.pathname === '/shot') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(Buffer.from('png-bytes'));
      return;
    }
    if (url.pathname.startsWith('/items/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, id: decodeURIComponent(url.pathname.slice(7)) }));
      return;
    }
    if (url.pathname === '/create') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, name: (body as { name?: string })?.name }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'nope' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  servers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const tool = new ControlTool({
    name: 'demo_control',
    title: '演示控制',
    description: '演示用的控制工具',
    baseUrl: `http://127.0.0.1:${port}`,
    docsPath: '/docs',
    owner: 'sess-1',
    requireOwner: true,
    imageActions: ['shot']
  });
  return { tool, requests };
}

describe('ControlTool', () => {
  it('returns the action catalog when called without an action', async () => {
    const { tool } = await fixture();
    const result = await tool.execute({});
    const docs = JSON.parse(String(result));
    expect(docs.guide).toBe('先读文档');
    expect(docs.actions.map((action: { action: string }) => action.action)).toEqual([
      'create',
      'getItem',
      'shot'
    ]);
    expect(docs.actions[0].params).toEqual([
      { name: 'name', in: 'body', required: true, description: '名字' }
    ]);
  });

  it('maps body, path params and the owner header', async () => {
    const { tool, requests } = await fixture();
    await tool.execute({ action: 'create', params: { name: '订单页' } });
    await tool.execute({ action: 'getItem', params: { id: 'a/b c' } });
    expect(requests.find((entry) => entry.url === '/create')).toMatchObject({
      method: 'POST',
      owner: 'sess-1',
      body: { name: '订单页' }
    });
    expect(requests.find((entry) => entry.url === '/items/a%2Fb%20c')).toMatchObject({
      method: 'GET',
      owner: 'sess-1'
    });
  });

  it('returns an image block for image actions', async () => {
    const { tool, requests } = await fixture();
    const result = await tool.execute({ action: 'shot' });
    expect(Array.isArray(result)).toBe(true);
    const blocks = result as Array<{ type: string; source?: { media_type: string; data: string } }>;
    expect(blocks[0].type).toBe('text');
    expect(blocks[1]).toMatchObject({
      type: 'image',
      source: { media_type: 'image/png', data: Buffer.from('png-bytes').toString('base64') }
    });
    // 截图动作默认带 raw=true
    expect(requests.find((entry) => entry.url?.startsWith('/shot'))?.url).toBe('/shot?raw=true');
  });

  it('rejects misspelled params and unknown actions', async () => {
    const { tool } = await fixture();
    await expect(tool.execute({ action: 'create', params: { nope: 1 } })).rejects.toThrow(
      /不认识这些参数/
    );
    await expect(tool.execute({ action: 'nope' })).rejects.toThrow(/未知操作/);
  });
});

