import { expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { rendererBoot } from '../../../scripts/renderer-boot.mjs'

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8').replace(
  'src="/runtime-boot-v5.js"',
  'src="./runtime-boot-v5.js"'
)
const bundle = {
  'app.js': {
    type: 'chunk',
    facadeModuleId: '/src/renderer/src/App.jsx',
    fileName: 'app.js',
    imports: ['chat.js'],
    dynamicImports: ['editor.js'],
    viteMetadata: { importedCss: new Set(['app.css']) }
  },
  'chat.js': { type: 'chunk', fileName: 'chat.js', imports: ['app.js'] },
  'editor.js': { type: 'chunk', fileName: 'editor.js', imports: [] }
}

it('主入口内联启动脚本并按最终内容生成 CSP 摘要，只为对话页面提前加载静态依赖', async () => {
  const transform = rendererBoot().transformIndexHtml.handler
  expect(await transform(html, { path: '/terminal.html' })).toBe(html)
  const result = await transform(html, { path: '/index.html', bundle })
  const scripts = [...result.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  expect(scripts).toHaveLength(2)
  for (const code of scripts) {
    expect(result).toContain(`'sha256-${createHash('sha256').update(code).digest('base64')}'`)
  }
  expect(result).not.toMatch(/script-src[^;]*unsafe-inline/)
  function preloads(pathname, search = '') {
    const links = []
    runInNewContext(scripts[0], {
      window: {},
      location: { pathname, search, protocol: 'https:' },
      document: {
        createElement: () => ({ relList: { supports: () => true } }),
        head: { appendChild: (link) => links.push([link.href, link.rel]) }
      },
      fetch: async () => ({}),
      URLSearchParams,
      AbortController
    })
    return links
  }
  expect(preloads('/', '?layout=mobile')).toEqual([
    ['./app.js', 'modulepreload'],
    ['./app.css', 'preload'],
    ['./chat.js', 'modulepreload']
  ])
  expect(preloads('/share')).toEqual([])
  expect(preloads('/plugins/pages/p')).toEqual([])
  expect(preloads('/', '?editor=test')).toEqual([])
  expect(preloads('/', '?pluginLauncher=test')).toEqual([])
})

it('移动首页在主模块之前显示纯文本预览，页面样式失败也能结束等待', async () => {
  const withStyle = html.replace(
    '</head>',
    '<link rel="stylesheet" crossorigin href="./assets/main.css"></head>'
  )
  const result = await rendererBoot().transformIndexHtml.handler(withStyle, {
    path: '/index.html',
    bundle
  })
  const code = result.match(/<script>([\s\S]*?)<\/script>/)[1]
  const text = '<b>测试消息</b>'
  async function load(pathname, search, embedded) {
    const rows = []
    const container = { hidden: true, appendChild: (child) => rows.push(child) }
    const calls = []
    const window = { matchMedia: () => ({ matches: true }) }
    runInNewContext(code, {
      window,
      location: { protocol: 'https:', pathname, search },
      document: {
        body: {},
        getElementById: (id) => (id === 'boot-preview' ? container : embedded),
        head: { appendChild: (link) => link.onerror?.() },
        createElement: () => ({ relList: { supports: () => true } })
      },
      URLSearchParams,
      AbortController,
      setTimeout,
      clearTimeout,
      fetch: async (path, options) => {
        if (options.body) calls.push(JSON.parse(options.body).channel)
        return {
          ok: true,
          json: async () => ({
            ok: true,
            result: { sessionId: 'one', preview: [{ role: 'user', text }] }
          })
        }
      }
    })
    const boot = window.__micaRuntimeBootV5
    await boot.preview
    expect(await boot.styles).toEqual([false])
    return { rows, calls, container }
  }
  const { rows, calls, container } = await load('/', '?session=one')
  expect(calls).toEqual(['ui-state:get', 'chat:restore'])
  expect(rows[0].textContent).toBe(text)
  expect(rows[0].innerHTML).toBeUndefined()
  expect(container.hidden).toBe(false)
  const embedded = {
    textContent: JSON.stringify({ sessionId: 'one', preview: [{ role: 'assistant', text }] }),
    remove() {}
  }
  const cached = await load('/', '?session=one', embedded)
  expect(cached.calls).toEqual(['ui-state:get'])
  expect(cached.rows[0].textContent).toBe(text)
  expect((await load('/', '?session=other')).rows).toHaveLength(0)
  // 分享页不提前读取运行时的共享界面状态（它属于分享者自己的窗口）。
  expect((await load('/share', '')).calls).toEqual([])
  expect((await load('/share', '?session=one')).calls).toEqual([])
  for (const [path, search] of [
    ['/', '?remoteMachine=other'],
    ['/', '?layout=desktop'],
    ['/', '?editor=x'],
    ['/', '?section=config']
  ]) {
    expect((await load(path, search)).calls).toEqual(['ui-state:get'])
  }
})
