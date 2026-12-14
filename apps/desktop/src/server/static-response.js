import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { constants, createBrotliCompress, createGzip } from 'node:zlib'
import { encodingQualities } from './accept-encoding.js'
import { sendJson } from './json-response.js'
import { withStartupPreview } from './startup-preview.js'

export const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
}

const COMPRESSIBLE = /^(?:text\/|application\/(?:javascript|json|manifest\+json))/
const MIN_ENCODED_BYTES = 1024
/** Vite 产物名带 8 位内容 hash（如 `index-DBO-oDRP.js`），内容变则名变。 */
const HASHED_ASSET = /-[A-Za-z0-9_-]{8}\.[a-z0-9]+$/

function selectEncoding(header, compressible, size) {
  if (!header) return 'identity'
  const qualities = encodingQualities(header)
  const wildcard = qualities.get('*')
  // 未指定 identity 时，优先采用客户端接受的压缩编码。
  const identity = qualities.get('identity') ?? (wildcard === 0 ? 0 : undefined)
  if (compressible && (size >= MIN_ENCODED_BYTES || identity === 0)) {
    const br = qualities.get('br') ?? wildcard ?? 0
    const gzip = qualities.get('gzip') ?? wildcard ?? 0
    const best = Math.max(br, gzip)
    if (best > 0 && best >= (identity ?? 0)) return br >= gzip ? 'br' : 'gzip'
  }
  return identity === 0 ? null : 'identity'
}

async function fileStat(file) {
  try {
    return await stat(file)
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  }
}

export async function serveStatic(req, res, rendererRoot, urlPath, preview = null) {
  const relative = decodeURIComponent(urlPath).replace(/^\/+/, '')
  let file = resolve(rendererRoot, normalize(relative || 'index.html'))
  const insideRoot = file === rendererRoot || file.startsWith(rendererRoot + sep)
  let info = insideRoot ? await fileStat(file) : null
  if (info?.isDirectory()) {
    file = join(file, 'index.html')
    info = await fileStat(file)
  }
  if (!info) {
    // SPA 回退：未知路径交回前端路由
    if (extname(relative)) return sendJson(res, 404, { error: 'Not found' })
    file = join(rendererRoot, 'index.html')
    info = await stat(file)
  }

  // 隔离插件页面不授予 same-origin；只开放它自己的静态资源供模块/CSS读取，
  // 不对 /api 或其它宿主数据开放跨源访问。
  if (relative.startsWith('plugin-web/')) {
    res.setHeader('access-control-allow-origin', '*')
  }
  const extension = extname(file).toLowerCase()
  const contentType = MIME_TYPES[extension] || 'application/octet-stream'
  const compressible = COMPRESSIBLE.test(contentType)
  const encoding = selectEncoding(req.headers['accept-encoding'], compressible, info.size)
  if (!encoding) {
    res.writeHead(406, { 'cache-control': 'no-store', vary: 'accept-encoding' })
    res.end()
    return
  }

  const headers = { 'content-type': contentType, 'cache-control': 'public, max-age=3600' }
  if (extension === '.html') headers['cache-control'] = 'no-store'
  else if (HASHED_ASSET.test(file)) headers['cache-control'] = 'public, max-age=31536000, immutable'
  if (compressible) headers.vary = 'accept-encoding'
  if (encoding === 'identity') headers['content-length'] = String(info.size)
  else headers['content-encoding'] = encoding
  let privatePage
  if (preview && urlPath === '/' && req.method === 'GET') {
    privatePage = Buffer.from(withStartupPreview(await readFile(file, 'utf8'), preview))
    headers['cache-control'] = 'private, no-store, no-transform'
    headers['cdn-cache-control'] = 'no-store'
    headers['x-frame-options'] = 'DENY'
    if (encoding === 'identity') headers['content-length'] = String(privatePage.length)
  }
  res.writeHead(200, headers)
  if (req.method === 'HEAD') {
    res.end()
    return
  }

  const source = privatePage ? Readable.from([privatePage]) : createReadStream(file)
  if (encoding === 'identity') return pipeline(source, res)
  const transform =
    encoding === 'br'
      ? createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 5 } })
      : createGzip({ level: 6 })
  return pipeline(source, transform, res)
}
