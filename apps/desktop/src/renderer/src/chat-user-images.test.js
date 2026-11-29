import { afterEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { splitUserMessageImages } from './chat-paths'
import { ChatPathContext } from './PathToken'
import { UserMessageImages } from './ChatView'

const IMAGE = '~/.mica/images/image-2b3b.jpg'
const SPACED = '/Users/lee/Library/Application Support/Mica Preview/images/example.png'

const rendered = (source, homeDir = '') => {
  globalThis.window = { mica: { homeDir } }
  try {
    return renderToStaticMarkup(createElement(UserMessageImages, { images: [{ alt: '', source }] }))
  } finally {
    delete globalThis.window
  }
}

afterEach(() => {
  delete globalThis.window
})

// 已发送消息的图片单独成行：正文里不能再留 `[Image](...)` 的包装。
describe('user message image row parsing', () => {
  it('keeps a text-only message untouched and renders no image row', () => {
    expect(splitUserMessageImages('帮我看看这段代码')).toEqual({
      images: [],
      text: '帮我看看这段代码'
    })
  })

  it('pulls the image out of the text and leaves the sentence behind', () => {
    const result = splitUserMessageImages(`识别这个谱 [Image](${IMAGE}) 对不对`)
    expect(result.images).toEqual([{ alt: 'Image', source: IMAGE }])
    expect(result.text).toBe('识别这个谱 对不对')
  })

  it('leaves no empty bubble behind for an image-only message', () => {
    expect(splitUserMessageImages(`[Image](${IMAGE})`)).toEqual({
      images: [{ alt: 'Image', source: IMAGE }],
      text: ''
    })
    expect(splitUserMessageImages(`[Image](${IMAGE})\n`).text).toBe('')
  })

  it('collects several images in the order they appear', () => {
    const result = splitUserMessageImages(
      `对比一下 [Image](~/.mica/images/a.png) 和 [Image](~/.mica/images/b.png)`
    )
    expect(result.images.map((image) => image.source)).toEqual([
      '~/.mica/images/a.png',
      '~/.mica/images/b.png'
    ])
    expect(result.text).toBe('对比一下 和')
  })

  it('shows one thumbnail when the same image is referenced twice', () => {
    const result = splitUserMessageImages(`[Image](a.png) [Image](a.png) 看这个`)
    expect(result.images).toHaveLength(1)
    expect(result.text).toBe('看这个')
  })

  it('reads the markdown form with a meaningful alt', () => {
    const result = splitUserMessageImages('这里的 ![谱](/tmp/a.png) 是第一版')
    expect(result.images).toEqual([{ alt: '谱', source: '/tmp/a.png' }])
    expect(result.text).toBe('这里的 是第一版')
  })

  it('reads remote image links', () => {
    const result = splitUserMessageImages('![shot](https://example.com/a.png)')
    expect(result.images).toEqual([{ alt: 'shot', source: 'https://example.com/a.png' }])
    expect(result.text).toBe('')
  })

  it('keeps a path with spaces intact', () => {
    const result = splitUserMessageImages(`看 [Image](${SPACED}) 这里`)
    expect(result.images).toEqual([{ alt: 'Image', source: SPACED }])
    expect(result.text).toBe('看 这里')
  })

  // 重新载入历史之后的形状：桌面侧把图片块投影成「[图片]」，压缩之后又补一段
  // 「[image omitted during compact]」。两者说的都是缩略图已经显示的那张图。
  it('drops the history projection that repeats the same image', () => {
    expect(splitUserMessageImages(`[Image](${IMAGE})[图片] 现在的文件夹咋不能拖动`)).toEqual({
      images: [{ alt: 'Image', source: IMAGE }],
      text: '现在的文件夹咋不能拖动'
    })
    expect(
      splitUserMessageImages(`[Image](${IMAGE})[image omitted during compact] 你看这个`)
    ).toEqual({
      images: [{ alt: 'Image', source: IMAGE }],
      text: '你看这个'
    })
  })

  // 宿主重开之后真实存下来的原文：引用 + 读取失败的原因 + 单独一行的图片块兜底文本。
  // 缩略图会自己退化成「图片已不可用」，这三段都不能再进气泡。
  it('cleans the shape the host writes back after a restart', () => {
    const text = `[Image](${SPACED}) [image omitted: ENOENT: no such file or directory, stat '${SPACED}']\n\n[Image]`
    expect(splitUserMessageImages(text)).toEqual({
      images: [{ alt: 'Image', source: SPACED }],
      text: ''
    })
  })

  it('keeps several images and their placeholders apart instead of chaining them', () => {
    const second = '~/.mica/images/b.png'
    const note = (source) => `[image omitted: ENOENT: no such file or directory, stat '${source}']`
    const result = splitUserMessageImages(
      `[Image](${SPACED}) ${note(SPACED)}\n\n[Image]\n\n[Image](${second}) ${note(second)}`
    )
    expect(result.images.map((image) => image.source)).toEqual([SPACED, second])
    expect(result.text).toBe('')
  })

  it('drops a placeholder line that got separated from its image', () => {
    expect(splitUserMessageImages(`[Image](${IMAGE})\n\n[图片][图片]\n\n这段别动`).text).toBe(
      '这段别动'
    )
  })

  // 一张图后面紧接着下一张：前一张的兜底文本不能被算到后一张头上，也不留在正文里
  it('keeps back-to-back references apart on the same line', () => {
    const text = '[Image](a.png) [image omitted: ENOENT: x] [Image](b.png) [图片] 对比一下'
    expect(splitUserMessageImages(text)).toEqual({
      images: [
        { alt: 'Image', source: 'a.png' },
        { alt: 'Image', source: 'b.png' }
      ],
      text: '对比一下'
    })
  })

  it('keeps a placeholder line in a message that has no image at all', () => {
    // 历史里只剩兜底文本的消息：那是它唯一的痕迹
    expect(splitUserMessageImages('[图片]\n\n[Image not available]').text).toBe(
      '[图片]\n\n[Image not available]'
    )
  })

  it('keeps ordinary markdown links and the unavailable marker in the text', () => {
    const result = splitUserMessageImages(
      `看 [docs](https://example.com/a) 与 [Image not available] 还有 [Image](${IMAGE})`
    )
    expect(result.images).toHaveLength(1)
    expect(result.text).toBe('看 [docs](https://example.com/a) 与 [Image not available] 还有')
  })

  it('never turns a plain file reference into a thumbnail', () => {
    const result = splitUserMessageImages('报告在 [report](/Users/lee/report.pdf) 里')
    expect(result.images).toEqual([])
    expect(result.text).toBe('报告在 [report](/Users/lee/report.pdf) 里')
  })

  it('takes a bare image address on its own line', () => {
    expect(splitUserMessageImages(`/tmp/shot.png`)).toEqual({
      images: [{ alt: '', source: '/tmp/shot.png' }],
      text: ''
    })
    expect(splitUserMessageImages('~/Desktop/shot.jpg').images).toEqual([
      { alt: '', source: '~/Desktop/shot.jpg' }
    ])
  })

  it('leaves a path inside a sentence alone', () => {
    expect(splitUserMessageImages('截图在 /tmp/shot.png 这里').images).toEqual([])
    expect(splitUserMessageImages('报告在 /tmp/report.pdf').images).toEqual([])
  })

  // 行文里直接贴的图片地址：判定范围与可点链接同一份（findAutolinks），带查询串也算
  it('raises an inline image url to the image row, query string included', () => {
    expect(splitUserMessageImages('看这个 https://example.com/a.png?rev=1 对吧')).toEqual({
      images: [{ alt: '', source: 'https://example.com/a.png?rev=1' }],
      text: '看这个 对吧'
    })
  })

  it('leaves a non-image url and the punctuation after it in the text', () => {
    expect(splitUserMessageImages('规格 https://example.com/a.pdf，然后呢')).toEqual({
      images: [],
      text: '规格 https://example.com/a.pdf，然后呢'
    })
    expect(splitUserMessageImages('看 https://example.com/')).toEqual({
      images: [],
      text: '看 https://example.com/'
    })
  })

  it('keeps the sentence punctuation that follows an inline image url', () => {
    expect(splitUserMessageImages('截图https://example.com/a.png?rev=1，你看')).toEqual({
      images: [{ alt: '', source: 'https://example.com/a.png?rev=1' }],
      text: '截图，你看'
    })
  })

  // `![…]` 是作者明确写的 markdown 图片：没有扩展名也按图片处理；普通链接不算
  it('treats an explicit markdown image without a suffix as an image', () => {
    expect(splitUserMessageImages('看图 ![图](https://host/image?id=1) 这里')).toEqual({
      images: [{ alt: '图', source: 'https://host/image?id=1' }],
      text: '看图 这里'
    })
    expect(splitUserMessageImages('看 [文章](https://host/article) 吧').images).toEqual([])
  })

  // 只抽走被引用的那一段：缩进、代码块与手打的多个空格都还在
  it('leaves indentation, code blocks and inner spacing untouched', () => {
    const text = `先看这张 [Image](${IMAGE})\n\n\`\`\`\n  indented  code\n\`\`\`\n\n再看    这里`
    expect(splitUserMessageImages(text)).toEqual({
      images: [{ alt: 'Image', source: IMAGE }],
      text: '先看这张\n\n```\n  indented  code\n```\n\n再看    这里'
    })
  })

  it('keeps the leading indentation of the line after a removed image line', () => {
    expect(splitUserMessageImages(`/tmp/a.png\n    indented`).text).toBe('    indented')
  })
})

describe('user message image row markup', () => {
  it('renders a right-aligned thumbnail button that opens the shared preview', () => {
    const actions = { resolvePath: (path) => path, previewImage: () => {} }
    const html = renderToStaticMarkup(
      createElement(
        ChatPathContext.Provider,
        { value: actions },
        createElement(UserMessageImages, {
          images: [
            { alt: 'Image', source: IMAGE },
            { alt: '', source: '/tmp/b.png' }
          ]
        })
      )
    )
    expect(html).toContain('class="chat-message-images chat-message-images-many"')
    expect(html).toContain('data-chat-user-images="2"')
    // 一张图一个按钮：鼠标点、键盘 Enter/Space 都走同一个动作
    expect(html.match(/<button/g)).toHaveLength(2)
    expect(html).toContain('aria-label="预览图片 image-2b3b.jpg"')
    expect(html).toContain('aria-label="预览图片 b.png"')
    expect(html).toContain('<img src="~/.mica/images/image-2b3b.jpg"')
  })

  it('renders nothing when the message carries no image', () => {
    expect(renderToStaticMarkup(createElement(UserMessageImages, { images: [] }))).toBe('')
  })

  it('resolves a saved image through the mica home directory', () => {
    expect(rendered(IMAGE, '/Users/lee')).toContain(
      'src="file:///Users/lee/.mica/images/image-2b3b.jpg"'
    )
    // 绝对路径带空格也要能加载：file:// 里空格按 %20 编码
    expect(rendered(SPACED)).toContain('src="file:///Users/lee/Library/Application%20Support/')
  })
})

// 排版契约：缩略图靠右、在上、多图换行，且图片行不把文字气泡撑成空壳。
describe('user message image row layout', () => {
  const css = readFileSync(new URL('../assets/main-chat.css', import.meta.url), 'utf8')

  it('keeps the row right-aligned above the bubble and wraps multiple images', () => {
    const row = /\.main-chat \.chat-message-images \{([^}]*)\}/.exec(css)?.[1] || ''
    expect(row).toContain('flex-wrap: wrap')
    expect(row).toContain('justify-content: flex-end')
    expect(row).toContain('margin-bottom')
  })

  it('lets each child keep its own width so an only-image message has no bubble', () => {
    const host = /\.main-chat \.chat-transcript > \.chat-message-user \{([^}]*)\}/.exec(css)?.[1]
    expect(host).toContain('flex-direction: column')
    expect(host).toContain('align-items: flex-end')
  })
})
