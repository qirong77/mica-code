import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { serveStatic } from './static-response.js'

const script = Buffer.from('console.log("测试静态资源");\n'.repeat(256))
const html = Buffer.from('<html>' + '<p>页面</p>'.repeat(256) + '</html>')
let root, server, port

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mica-static-response-'))
  mkdirSync(join(root, 'plugin-web', 'example'), { recursive: true })
  writeFileSync(join(root, 'plugin-web', 'example', 'bundle-abcd1234.js'), script)
  writeFileSync(join(root, 'index.html'), html)
  writeFileSync(join(root, 'theme-boot.js'), 'init()')
  writeFileSync(join(root, 'icon.png'), Buffer.alloc(2048, 1))
  server = createServer((req, res) => {
    serveStatic(req, res, root, req.url).catch((error) => res.destroy(error))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = server.address().port
})
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve))
  rmSync(root, { recursive: true, force: true })
})

function get(path, encoding, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, path, method, headers: { 'accept-encoding': encoding } },
      async (res) => {
        try {
          const chunks = []
          for await (const chunk of res) chunks.push(chunk)
          resolve({ headers: res.headers, status: res.statusCode, body: Buffer.concat(chunks) })
        } catch (error) {
          reject(error)
        }
      }
    )
    req.on('error', reject)
    req.end()
  })
}

test('negotiates compressed JS by quality, preserving bytes, immutable caching and CORS', async () => {
  for (const [offer, encoding] of [
    ['GZip, Br', 'br'],
    ['gzip;q=0.9, br;q=0.5', 'gzip'],
    ['br;q=0, *;q=1', 'gzip'],
    ['gzip;q=0, *;q=1', 'br'],
    ['br;q=0, gzip;q=0', undefined],
    ['br;q=0.5, identity;q=1', undefined]
  ]) {
    const { status, headers, body } = await get('/plugin-web/example/bundle-abcd1234.js', offer)
    expect(status).toBe(200)
    expect(headers['content-encoding']).toBe(encoding)
    expect(headers['content-type']).toContain('javascript')
    expect(headers['cache-control']).toBe('public, max-age=31536000, immutable')
    expect(headers['access-control-allow-origin']).toBe('*')
    expect(headers.vary).toBe('accept-encoding')
    if (encoding) {
      expect(body.length).toBeLessThan(script.length)
      expect(encoding === 'br' ? brotliDecompressSync(body) : gunzipSync(body)).toEqual(script)
    } else {
      expect(headers['content-length']).toBe(String(script.length))
      expect(body).toEqual(script)
    }
  }
})

test('compresses the HTML fallback with no-store and returns matching HEAD headers', async () => {
  const page = await get('/session', 'br')
  expect(page.headers['cache-control']).toBe('no-store')
  expect(page.headers['access-control-allow-origin']).toBeUndefined()
  expect(brotliDecompressSync(page.body)).toEqual(html)
  const head = await get('/', 'br', 'HEAD')
  expect(head.headers['content-encoding']).toBe('br')
  expect(head.headers.vary).toBe(page.headers.vary)
  expect(head.headers['cache-control']).toBe(page.headers['cache-control'])
  expect(head.body.length).toBe(0)
})

test('serves small and binary resources directly, and rejects unavailable representations', async () => {
  for (const path of ['/theme-boot.js', '/icon.png']) {
    const { headers, body } = await get(path, 'br, gzip')
    expect(headers['content-encoding']).toBeUndefined()
    expect(headers['content-length']).toBe(String(body.length))
    expect(headers['cache-control']).toBe('public, max-age=3600')
  }
  const onlyBr = await get('/theme-boot.js', 'br, identity;q=0')
  expect(brotliDecompressSync(onlyBr.body).toString()).toBe('init()')
  const refused = await get('/icon.png', 'br, *;q=0')
  expect(refused.status).toBe(406)
  expect(refused.headers['cache-control']).toBe('no-store')
  expect((await get('/missing.js', 'br')).status).toBe(404)
})
