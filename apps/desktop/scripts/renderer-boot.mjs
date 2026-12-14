import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

// 仅沿对话页的静态依赖向下找。编辑器、设置和插件等动态入口由页面按需加载。
function chatAssets(bundle, html) {
  const entry = Object.values(bundle).find(
    (item) => item.type === 'chunk' && item.facadeModuleId?.endsWith('/renderer/src/App.jsx')
  )
  if (!entry) throw new Error('构建主页面时找不到 App.jsx 的入口')
  const files = new Set()
  function visit(chunk) {
    if (!chunk || files.has(chunk.fileName)) return
    files.add(chunk.fileName)
    for (const css of chunk.viteMetadata?.importedCss || []) files.add(css)
    for (const path of chunk.imports) visit(bundle[path])
  }
  visit(entry)
  return [...files].filter((file) => !html.includes(`"./${file}"`))
}

// 阻塞首屏的两个小脚本随 HTML 返回。只允许构建时算过摘要的内容，保持 CSP 对
// 其它内联脚本的限制。开发服务器依旧从 public 读取这两个源文件。
export function rendererBoot() {
  return {
    name: 'mica:renderer-boot',
    apply: 'build',
    // main.jsx 显式加载共享样式。入口其余部分只有重导出，允许按引用拆出设置页。
    transform(code, id) {
      if (id.endsWith('/mica-config-ui/web/index.tsx')) return { code, moduleSideEffects: false }
    },
    transformIndexHtml: {
      order: 'post',
      async handler(html, { path, bundle }) {
        if (path !== '/index.html') return html
        const assets = chatAssets(bundle, html)
        // 入口样式交给启动脚本按原顺序插入。脚本创建的样式不阻塞浏览器绘制
        // 已经可读的预览，React 仍然要等这两份样式加载完成才能接管页面。
        const styles = []
        html = html.replace(
          /<link rel="stylesheet" crossorigin href="\.\/(assets\/[^"<>]+\.css)"\s*\/?>(?:\r?\n)?/g,
          (_, file) => {
            styles.push(file)
            return ''
          }
        )
        const hashes = []
        for (const name of ['runtime-boot-v4.js', 'theme-boot.js']) {
          const source = await readFile(
            new URL(`../src/renderer/public/${name}`, import.meta.url),
            'utf8'
          )
          const code = source
            .replace(/\r\n?/g, '\n')
            .replace('/* mainStyles */ []', JSON.stringify(styles).replaceAll('<', '\\u003c'))
            .replace('/* chatAssets */ []', JSON.stringify(assets).replaceAll('<', '\\u003c'))
          const tag = `<script${name.startsWith('runtime-') ? ' async' : ''} src="./${name}"></script>`
          if (!html.includes(tag) || /<\/script/i.test(code)) throw new Error(`无法内联 ${name}`)
          hashes.push(`'sha256-${createHash('sha256').update(code).digest('base64')}'`)
          html = html.replace(tag, () => `<script>${code}</script>`)
        }
        if (!html.includes("script-src 'self';")) throw new Error('主页面未声明脚本来源')
        return html.replace("script-src 'self';", `script-src 'self' ${hashes.join(' ')};`)
      }
    }
  }
}
