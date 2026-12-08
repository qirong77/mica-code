import { readFile } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import { MIME_TYPES } from './static-response.js'

/**
 * 插件整页（默认地址或清单声明的 `/plugins/<id>/<route>`）。
 *
 * 页面产物只有一份：应用里点开插件页、浏览器打开这个地址、手机上（口令对了之后）打开
 * 这个地址，走的都是同一份 index.html + 同一个渲染层入口，由页面按 pathname 决定画哪个
 * 插件页。所以这里只做一件事——把产物交出去，顺带把深路径下的相对地址拉回根。
 */

/**
 * 给「深路径下打开的产物」补一条根基路径。
 *
 * `index.html` 里的资源是相对地址（`./assets/x.js`，因为 Electron 也走 file:// 加载），
 * 在 `/plugins/pages/notebook` 这种两段以上的地址下会被解析成
 * `/plugins/pages/assets/x.js` 而 404。一条 `<base href="/">` 就把它们拉回产物根，
 * 也不影响根路径与单段别名（那些地址下相对地址本来就落在根上）。
 */
export function withRootBase(html) {
  if (/<base\s/i.test(html)) return html
  return /<head[^>]*>/i.test(html)
    ? html.replace(/<head[^>]*>/i, (tag) => `${tag}\n    <base href="/" />`)
    : html
}

/** 回应插件整页请求；产物目录里没有 index.html 时抛出，由调用方转成 500。 */
export async function servePluginPage(req, res, rendererRoot, allowed = () => true) {
  const html = await readFile(join(rendererRoot, 'index.html'), 'utf8')
  if (!allowed()) {
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ ok: false, error: '没有这个插件页面' }))
    return
  }
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store'
  })
  res.end(req.method === 'HEAD' ? undefined : withRootBase(html))
}

/**
 * 托管插件目录里的静态页面（清单 `desktop.page.static`）。
 *
 * 与上面那份渲染层产物不是一回事：这里给的是插件自己写的那几个文件，`relativePath` 是页面
 * 目录里的相对位置（空串＝`index.html`）。路径在路由层已经按段解码、拒绝过 `..`，这里再
 * 用 resolve 之后的目录前缀核一次，两层都要过——静态文件服务出路径穿越是最难补的一类洞。
 *
 * 页面文件是插件目录里可以直接改的源码，所以一律 `no-store`：用户改一行 HTML 刷新就该看到，
 * 不该被缓存到「明明改了却没生效」。
 */
export async function servePluginStaticPage(req, res, root, relativePath = '', { baseHref = '' } = {}) {
  const base = resolve(root)
  const relative = String(relativePath || '').trim()
  let file = resolve(base, relative || 'index.html')
  if (file !== base && !file.startsWith(base + sep)) {
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ ok: false, error: '没有这个插件页面' }))
    return
  }
  let bytes
  try {
    bytes = await readFile(file)
  } catch (error) {
    if (error?.code === 'EISDIR') {
      file = join(file, 'index.html')
      try {
        bytes = await readFile(file)
      } catch (nested) {
        sendMissing(res, nested)
        return
      }
    } else {
      sendMissing(res, error)
      return
    }
  }
  const contentType = MIME_TYPES[extname(file).toLowerCase()] || 'application/octet-stream'
  // HTML 里的相对地址以 URL 的最后一段为基准：页面地址是 `/plugins/pages/<id>`（没有尾斜杠），
  // `./app.js` 就会被解析到 `/plugins/pages/app.js`。补一条 `<base>` 指向页面目录本身，
  // 插件因此可以照常写相对路径，不必知道运行期的地址长什么样。
  if (contentType.startsWith('text/html')) {
    bytes = Buffer.from(withHrefBase(bytes.toString('utf8'), baseHref), 'utf8')
  }
  res.writeHead(200, {
    'content-type': contentType,
    'content-length': String(bytes.byteLength),
    'cache-control': 'no-store'
  })
  if (req.method === 'HEAD') return res.end()
  res.end(bytes)
}

/**
 * 给插件页面的 HTML 补一条 `<base href>`。
 *
 * 只在没有 `<base>` 时加：插件自己写过就照它自己的（它可能确实想指到别处）。
 */
function withHrefBase(html, href) {
  if (!href || /<base\s/i.test(html)) return html
  const base = `<base href="${href}" />`
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (tag) => `${tag}\n    ${base}`)
  // 没写 `<head>` 的极简页面：浏览器会自己造一个，所以插在 `<html>` 之后一样生效。
  if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, (tag) => `${tag}\n  <head>${base}</head>`)
  return `${base}\n${html}`
}

function sendMissing(res, error) {
  const missing = error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
  res.writeHead(missing ? 404 : 500, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  })
  res.end(JSON.stringify({ ok: false, error: missing ? '没有这个插件页面文件' : '插件页面暂时无法读取' }))
}
