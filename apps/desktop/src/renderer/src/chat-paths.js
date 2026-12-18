// 聊天文本 / 回合日志里的路径识别与「快速打开」链路。纯函数，不碰 DOM。
//
// 与终端链接（terminal-links.js）同源但要面对散文：终端只对鼠标悬停的那一行做
// 判定，聊天里整篇文本都会过一遍，所以相对路径的判定更保守（见 looksLikePath），
// 宁可漏掉 `docs/readme` 也不要把 `and/or`、`TCP/IP` 变成可点元素。
//
// 识别不做存在性探测：判定纯靠文本，点击后由 host 返回结果（见 PathToken）。
// 这样每一条消息的渲染都不需要额外问一次文件系统。

import { findAutolinks } from '@packages/mica-common/autolink.js'

const IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'svg',
  'avif',
  'ico',
  'heic',
  'tiff'
])

// 起始边界：行首、空白、开括号引号，以及中英文标点。没有这条约束会从词中间切出
// 路径（`and/or` 里切出 `/or`、`https://x/y` 里切出 `//x/y`）。
// 冒号也算边界：「文件：/tmp/a」是中文行文里最常见的写法，少了它全角冒号后面的路径
// 整条都认不出来。URL 不用担心中招——冒号后跟 `//` 的候选在上面被单独挡掉了。
const BOUNDARY = `(?<=^|[\\s([{'"\`<,;:：，；、（）【】「」『』])`
// 路径体里不可能出现的字符：引号、重定向与通配符、括号，以及中英文句读。
// 句读必须排除，否则 `/a/b，然后` 会被整段吃成一条路径（尾部裁剪救不了夹在中间的）。
const PATH_BODY_STOP = `\\s'"\`<>|*?,;()\\[\\]{}，。、；：！？（）【】「」『』…—～`
// 锚定路径：绝对路径、家目录、显式相对路径、Windows 盘符
const ANCHORED = `(?:[A-Za-z]:[\\\\/]|~[\\\\/]|\\.{1,2}[\\\\/]|/)[^${PATH_BODY_STOP}\\n]+`
// 相对路径：至少一个分隔符，是否采纳交给 looksLikePath
const RELATIVE = `(?:[\\w@+.-]+[\\\\/])+[\\w@+.-]+`
const PATH_PATTERN = new RegExp(`${BOUNDARY}(${ANCHORED}|${RELATIVE})(?::(\\d+))?(?::(\\d+))?`, 'g')

// 路径尾部的标点：句读、右括号、引号、表格分隔符等都不属于路径本身
const TRAILING_PUNCTUATION = /[.,;:!?)\]}>'"`。，、；：！？）】」』》…]+$/
// 绝对路径判定（与 looksLikePath 的锚定分支保持一致）
const ANCHORED_PATH = /^(?:[A-Za-z]:[\\/]|~[\\/]|\.{1,2}[\\/]|\/)/

export function isImagePath(value) {
  const path = String(value || '')
  const match = /\.([A-Za-z0-9]{1,8})$/.exec(path)
  return Boolean(match && IMAGE_EXTENSIONS.has(match[1].toLowerCase()))
}

/**
 * Markdown 图片引用：`[Image](路径)` / `![alt](路径)`，可选带 title。
 *
 * 唯一实现：输入框上方的附件缩略图（还没发出去）与消息里的图片（已经发出去）都读它，
 * 两处不能各写一份正则——用户上传的图片在会话里就是以这个文本形式存下来的。
 */
// The host writes absolute paths verbatim, including spaces in directories such as Application Support.
const IMAGE_REFERENCE = /!?\[([^\]\n]*)\]\(((?:~?\/|[A-Za-z]:[\\/])[^)"\r\n]*?|[^)\s]+)(?:[ \t]+"[^"\r\n]*")?\)/g

/**
 * 这个引用到底是不是图片。
 *
 * 正则本身会把「普通 markdown 链接」一起匹配进来（`[docs](https://example.com)`），
 * 不筛掉就会在消息体里被当成一条图片引用。data: 图片没有扩展名，单独认。
 */
function isImageSource(value) {
  const source = String(value || '')
  if (/^data:image\//i.test(source)) return true
  return isImagePath(source)
}

// 输入框的 Markdown 解析器也要认得宿主直接写入的、含空格的本地图片路径。
const imageAt = new RegExp(IMAGE_REFERENCE.source, 'y')
export function imageReferenceAt(text, offset) {
  imageAt.lastIndex = offset
  const match = imageAt.exec(text)
  return match && isImageSource(match[2]) ? match : null
}

/**
 * 取出文本里的图片引用（按出现顺序，同一条路径只留一次），不改文本。
 * 输入框用它决定在输入框上方挂哪几张缩略图。
 */
export function findImageReferences(text) {
  const result = []
  const pattern = new RegExp(IMAGE_REFERENCE.source, 'g')
  let match
  while ((match = pattern.exec(String(text || '')))) {
    const source = match[2]
    if (!isImageSource(source)) continue
    if (!result.some((item) => item.source === source))
      result.push({ alt: match[1] || '图片', source })
  }
  return result
}

/**
 * 把文本切成「图片引用」与「其余文本」，供消息体把图片引用渲染成链接文本。
 *
 * 用户上传的图片在会话里就是一段 `[Image](~/.mica/images/xxx.svg)` 文本：已发送的用户
 * 消息会把它们单独抽成一行缩略图（见 ChatView 的 UserMessageImages 与下面的
 * splitUserMessageImages），助手正文、引用块等区域仍然只留一个可点的路径链接
 * （见 ChatView 的 ImageLink），切成片段才能在去掉 `[Image](...)` 包装后只留下链接。
 * 没有图片时返回单个文本片段，调用方据此保持原有渲染路径不变。
 */
export function splitTextByImages(text) {
  const value = String(text || '')
  const segments = []
  const pattern = new RegExp(IMAGE_REFERENCE.source, 'g')
  let lastIndex = 0
  let match
  while ((match = pattern.exec(value))) {
    if (!isImageSource(match[2])) continue
    if (match.index > lastIndex)
      segments.push({ type: 'text', text: value.slice(lastIndex, match.index) })
    segments.push({ type: 'image', alt: match[1] || '图片', source: match[2] })
    lastIndex = pattern.lastIndex
  }
  if (lastIndex < value.length) segments.push({ type: 'text', text: value.slice(lastIndex) })
  return segments
}

/**
 * 说的是同一张图的占位符：provider 侧写 `[Image]`，桌面侧的历史投影写 `[图片]`，
 * 读取失败与压缩各留一段 `[image omitted: …]` / `[image omitted during compact]`，
 * 历史上真实出现过的一串是：
 *
 *     [Image](/…/Application Support/x.png) [image omitted: ENOENT: …]
 *
 *     [Image]
 *
 * 缩略图已经把这张图显示出来了（读不到时缩略图自己退化成「图片已不可用」），这些
 * 占位符再进气泡就是同一张图的第三、第四种写法。`[Image not available]` 不是这里
 * 的东西——它不跟在任何引用后面，留着是那段历史唯一的痕迹。
 */
const IMAGE_PLACEHOLDER = /\[(?:图片|Image|image omitted[^\]]*)\]/

/** 一个引用后面可以跟一串占位符，中间允许空一两个换行（历史投影会把它们挤到别处）。 */
const IMAGE_COMPANION_RUN = new RegExp(
  `(?:[ \\t]*(?:\\n[ \\t]*){0,2}${IMAGE_PLACEHOLDER.source})+`,
  'y'
)

/** 单独占一行的一串占位符（多个图片块的兜底文本会被历史投影并到末尾一行）。 */
const IMAGE_PLACEHOLDER_LINE = new RegExp(`^(?:${IMAGE_PLACEHOLDER.source}[ \\t]*)+$`)

function companionEnd(value, from) {
  const pattern = new RegExp(IMAGE_COMPANION_RUN.source, 'y')
  pattern.lastIndex = from
  const match = pattern.exec(value)
  return match ? from + match[0].length : from
}

/**
 * 这个地址是不是可以当缩略图加载的图片。
 *
 * `!` 前缀是显式 markdown 图片，不看扩展名（`![图](https://host/image?id=1)`）；
 * 其余按扩展名认，远程地址的 `?rev=1` 之类的查询串先剥掉再看。
 */
function isImageTarget(source, explicit = false) {
  const value = String(source || '').trim()
  if (!value) return false
  if (explicit || /^data:image\//i.test(value)) return true
  return isImagePath(value.split(/[?#]/)[0])
}

/**
 * 整行只有一个本地图片路径（用户把路径单独贴成一行）。
 *
 * 散文里的 `/tmp/a.png` 不在此列：那仍然由 PathText 渲染成可点路径，不该把一句话
 * 拆成一张缩略图加半句话。
 */
function bareLocalImageSource(line) {
  const value = String(line ?? '').trim()
  if (!/^(?:~?\/|[A-Za-z]:[\\/])/.test(value)) return ''
  return isImagePath(value) ? value : ''
}

/**
 * 抽走一段引用时真正删掉的区间。
 *
 * 整行只有这张图，就连同那一行一起去掉（再顺带吃掉紧邻的一个空行，抽走一行不会留下
 * 双倍空行）；否则只收拾引用与前后文字之间的那一道空白：后面有空格就吃掉后面的，
 * 后面直接是换行/文字时吃掉前面的——别把「看[Image](…)这个」粘成「看这个」。
 *
 * 只动被抽走的那一段和它两侧的空档，正文里原有的缩进、代码块与手打的多个空格一个
 * 都不碰。
 */
function removalRange(value, from, to) {
  const lineStart = value.lastIndexOf('\n', from - 1) + 1
  const lineBreak = value.indexOf('\n', to)
  const lineEnd = lineBreak === -1 ? value.length : lineBreak
  if (!value.slice(lineStart, from).trim() && !value.slice(to, lineEnd).trim()) {
    let end = lineBreak === -1 ? value.length : lineBreak + 1
    if (value[end] === '\n') end += 1
    return [lineStart, end]
  }
  let end = to
  while (end < value.length && (value[end] === ' ' || value[end] === '\t')) end += 1
  if (end > to) return [from, end]
  let start = from
  while (start > 0 && (value[start - 1] === ' ' || value[start - 1] === '\t')) start -= 1
  return [start, end]
}

/**
 * 一条已发送的用户消息里的图片行：把图片从正文里抽出来，正文只留文字。
 *
 * 会话里的用户消息有这几种形状，全部要认：
 *
 * - `[Image](~/.mica/images/x.png)`：自己刚发的，路径可能来自 `Application Support` 这种
 *   带空格的目录；
 * - `[Image](路径) [image omitted: ENOENT: …]\n\n[Image]`：重新载入历史后的原文（读取
 *   失败 + 图片块的兜底文本）；
 * - `![图](https://host/a.png)` / `![图](https://host/image?id=1)`：显式 markdown 图片；
 * - 行文里直接贴的 `https://host/a.png?rev=1`（判定范围与可点链接共用 findAutolinks，
 *   非图片地址与尾部标点原样留着）。
 *
 * 只做解析，不改任何原文——编辑重发与复制仍然用消息原文（见 messageEditText /
 * MessageCopy）。返回 `{ images, text }`：`images` 按出现顺序（同一地址只留一次），
 * `text` 是抠掉图片之后的气泡正文；全是图片时 `text` 是空串，调用方据此不画空气泡。
 */
export function splitUserMessageImages(text) {
  const value = String(text ?? '')
  const spans = []
  const images = []
  const overlaps = (from, to) => spans.some(([start, end]) => from < end && to > start)
  if (value) {
    const pattern = new RegExp(IMAGE_REFERENCE.source, 'g')
    let match
    while ((match = pattern.exec(value))) {
      // `!` 开头的引用是作者明确写的图片，没有扩展名也算
      if (!isImageTarget(match[2], value[match.index] === '!')) continue
      images.push({ alt: match[1] || '', source: match[2], start: match.index })
      spans.push([match.index, companionEnd(value, pattern.lastIndex)])
    }
    // 行文里直接贴的图片地址：范围与「可点链接」共用一份实现，图片之外的文件与
    // 句尾标点都留在正文里
    for (const link of findAutolinks(value)) {
      if (overlaps(link.start, link.end) || !isImageTarget(link.url)) continue
      images.push({ alt: '', source: link.url, start: link.start })
      spans.push([link.start, link.end])
    }
    let lineStart = 0
    for (const line of value.split('\n')) {
      const start = lineStart
      lineStart += line.length + 1
      const source = bareLocalImageSource(line)
      if (!source) continue
      const at = start + line.indexOf(source)
      if (overlaps(at, at + source.length)) continue
      images.push({ alt: '', source, start: at })
      spans.push([at, at + source.length])
    }
    // 和引用分家的占位符：只在「这条消息确实带图」且它自己占满一行时才清掉，
    // 免得把正文里手打的「[图片]」也删了
    if (images.length) {
      let offset = 0
      for (const line of value.split('\n')) {
        const start = offset
        offset += line.length + 1
        if (!IMAGE_PLACEHOLDER_LINE.test(line.trim())) continue
        const at = start + line.indexOf(line.trim())
        if (overlaps(at, at + line.trim().length)) continue
        spans.push([at, at + line.trim().length])
      }
    }
  }
  if (!images.length) return { images: [], text: value }
  const unique = []
  for (const image of images) {
    if (unique.some((item) => item.source === image.source)) continue
    unique.push(image)
  }
  unique.sort((left, right) => left.start - right.start)
  spans.sort((left, right) => left[0] - right[0])
  const ranges = spans.map(([from, to]) => removalRange(value, from, to))
  let body = ''
  let cursor = 0
  for (const [from, to] of ranges) {
    if (from < cursor) {
      cursor = Math.max(cursor, to)
      continue
    }
    if (from > cursor) body += value.slice(cursor, from)
    cursor = to
  }
  body += value.slice(cursor)
  return {
    images: unique.map(({ alt, source }) => ({ alt, source })),
    // 边界上多出来的空行与空格（引用正好在首尾）去掉；正文里的缩进与多个空格不动
    text: body.replace(/^\n+/, '').replace(/\s+$/, '')
  }
}

/**
 * `/` 补全插进输入框的能力引用：`[skill:cooper](/…/skills/cooper/SKILL.md)`、
 * `[mcp:mica-browser](http://127.0.0.1:8787/mcp/browser)`（见 chat-completions.js）。
 *
 * 消息体不按 markdown 渲染用户那一侧，所以这里单独认一遍：认出来才能把这段长长的
 * 链接收成 `skill:cooper` 那样的短标签，点击仍是完整的目标。
 */
// 目标两种写法都认：插入时含空白与括号的会包在 `<…>` 里（见 chat-completions.js），
// 手写或旧会话里出现的百分号编码形式也照旧解开。
const CAPABILITY_REFERENCE = /\[(skill|mcp):([^\]\n]+)\]\((?:<([^>\n]*)>|([^)\s]*))\)/g

/**
 * 把文本切成「能力引用」与「其余文本」。目标在插入时就写成可读形态（含空白与括号的
 * 包在 `<…>` 里），这里只把可能存在的百分号编码解回原样；解码失败（手写的畸形转义）
 * 就保留原文，不让整段渲染报错。
 */
export function splitTextByCapabilityRefs(text) {
  const value = String(text || '')
  const segments = []
  const pattern = new RegExp(CAPABILITY_REFERENCE.source, 'g')
  let lastIndex = 0
  let match
  while ((match = pattern.exec(value))) {
    if (match.index > lastIndex)
      segments.push({ type: 'text', text: value.slice(lastIndex, match.index) })
    let target = match[3] ?? match[4] ?? ''
    try {
      target = decodeURIComponent(target)
    } catch {
      // 保留原文
    }
    segments.push({ type: 'capability', kind: match[1], name: match[2], target })
    lastIndex = pattern.lastIndex
  }
  if (lastIndex < value.length) segments.push({ type: 'text', text: value.slice(lastIndex) })
  return segments
}

/**
 * 这个片段像不像一个真实路径。
 * 锚定写法（`/a`、`~/a`、`./a`、`C:\a`）一律采纳；相对写法要求「≥2 层目录」或
 * 「尾段带扩展名」，把 `and/or`、`TCP/IP` 这类斜杠词排除在外。
 */
export function looksLikePath(value) {
  const path = String(value || '').replace(/[\\/]+$/, '')
  if (!path) return false
  if (ANCHORED_PATH.test(path)) return true
  const segments = path.split(/[\\/]/).filter(Boolean)
  if (segments.length < 2) return false
  if (segments.length >= 3) return true
  return /\.[A-Za-z0-9]{1,8}$/.test(segments[segments.length - 1])
}

/** 从尾部剥掉 `:line:col` / `(line,col)` 定位后缀，返回 { path, line, column }。 */
export function splitLocation(value) {
  const raw = String(value || '')
  const paren = /\((\d+)(?:,(\d+))?\)$/.exec(raw)
  if (paren) {
    return {
      path: raw.slice(0, paren.index),
      line: Number(paren[1]),
      column: paren[2] ? Number(paren[2]) : null
    }
  }
  const colon = /:(\d+)(?::(\d+))?$/.exec(raw)
  if (colon) {
    return {
      path: raw.slice(0, colon.index),
      line: Number(colon[1]),
      column: colon[2] ? Number(colon[2]) : null
    }
  }
  return { path: raw, line: null, column: null }
}

/**
 * 在文本里找出所有路径候选，按出现顺序返回 `{ path, line, column, text, start, end }`。
 * `text` 是原样渲染的字符串（含定位后缀），`path` 是剥掉定位后的路径。
 */
export function findPathCandidates(text) {
  const source = String(text || '')
  if (!source) return []
  const results = []
  const pattern = new RegExp(PATH_PATTERN.source, 'g')
  let match
  while ((match = pattern.exec(source))) {
    const start = match.index
    const trimmed = match[1].replace(TRAILING_PUNCTUATION, '')
    if (!trimmed) continue
    // URL 的 `//host/path` 会被锚定分支吃成一条路径，这里挡掉
    if (trimmed.startsWith('//')) continue
    // 锚定分支把 `:line` 吃进了路径体，相对分支则留给正则的定位分组
    const location = splitLocation(trimmed)
    const path = location.path
    const line = location.line ?? (match[2] ? Number(match[2]) : null)
    const column = location.column ?? (match[3] ? Number(match[3]) : null)
    if (!looksLikePath(path)) continue
    const text = line == null ? trimmed : `${path}:${line}${column == null ? '' : `:${column}`}`
    results.push({
      path,
      line,
      column,
      text,
      start,
      end: start + text.length
    })
  }
  return results
}

/**
 * 把纯文本切成 `{ type: 'text' }` / `{ type: 'path' }` 片段，供渲染层插入可点元素。
 */
export function splitTextByPaths(text) {
  const source = String(text || '')
  const candidates = findPathCandidates(source)
  if (!candidates.length) return source ? [{ type: 'text', text: source }] : []
  const segments = []
  let cursor = 0
  for (const candidate of candidates) {
    if (candidate.start > cursor) {
      segments.push({ type: 'text', text: source.slice(cursor, candidate.start) })
    }
    segments.push({ type: 'path', ...candidate })
    cursor = candidate.end
  }
  if (cursor < source.length) segments.push({ type: 'text', text: source.slice(cursor) })
  return segments
}

/**
 * 把纯文本切成 `text` / `link` / `path` 三种片段，供用户消息、引用块、notice、思考
 * 这些不走 markdown 的区域渲染可点元素。
 *
 * 先切链接再在剩余片段里切路径：URL 该整条当链接，先切路径会让 `host/path` 这类
 * 相对写法抢走一半。判定都在共享的 `@packages/mica-common/autolink.js` 与上面的
 * findPathCandidates 里，这里只负责拼接。
 */
export function splitTextByLinksAndPaths(text) {
  const source = String(text || '')
  if (!source) return []
  const links = findAutolinks(source)
  if (!links.length) return splitTextByPaths(source)
  const segments = []
  let cursor = 0
  for (const link of links) {
    if (link.start > cursor) segments.push(...splitTextByPaths(source.slice(cursor, link.start)))
    segments.push({ type: 'link', ...link })
    cursor = link.end
  }
  if (cursor < source.length) segments.push(...splitTextByPaths(source.slice(cursor)))
  return segments
}

// --- Markdown 接入 ---------------------------------------------------------
//
// 用 remark 插件把文本节点里的路径换成链接节点，再由 Markdown 的 `a` 组件渲染成
// PathToken。链接的 url 用 `#mica-path=` 前缀承载原始信息（`#` 不会撞上 react-markdown
// 的 url 清洗），`a` 组件在渲染前把它拦下来，DOM 里不会留下这个 href。

const PATH_HREF_PREFIX = '#mica-path='

export function pathHref({ path, line = null, column = null }) {
  return `${PATH_HREF_PREFIX}${encodeURIComponent(JSON.stringify({ path, line, column }))}`
}

export function parsePathHref(href) {
  if (typeof href !== 'string' || !href.startsWith(PATH_HREF_PREFIX)) return null
  try {
    const value = JSON.parse(decodeURIComponent(href.slice(PATH_HREF_PREFIX.length)))
    if (!value || typeof value.path !== 'string' || !value.path) return null
    return { path: value.path, line: value.line ?? null, column: value.column ?? null }
  } catch {
    return null
  }
}

function linkifyTextNode(node) {
  const segments = splitTextByPaths(node.value)
  if (!segments.some((segment) => segment.type === 'path')) return [node]
  return linkNodes(segments)
}

const SKIPPED_NODE_TYPES = new Set(['code', 'inlineCode', 'html', 'link', 'linkReference'])

function linkNodes(segments) {
  return segments.map((segment) => {
    if (segment.type === 'path' || segment.type === 'link') {
      return {
        type: 'link',
        url: segment.type === 'path' ? pathHref(segment) : segment.url,
        children: [{ type: 'text', value: segment.text }]
      }
    }
    return { type: 'text', value: segment.text }
  })
}

/**
 * 行内代码里的链接与路径。
 *
 * 模型几乎总是用反引号包 URL 和文件名（`` `npm run dev` ``、`` `src/app.ts:12` ``、
 * `` `http://127.0.0.1:3080` ``），早先整段当代码跳过，于是对话里最常见的这两种写法
 * 全都不可点。这里把含链接/路径的行内代码换成「带 `<code>` 外观的容器」，样式还是代码
 * 样式，孩子节点照常经过 `a` 组件渲染成可点元素。围栏代码块不受影响（它渲染的是原文）。
 */
function linkifyInlineCode(node) {
  const segments = splitTextByLinksAndPaths(node.value)
  if (!segments.some((segment) => segment.type === 'path' || segment.type === 'link')) return null
  return {
    type: 'emphasis',
    // mdast 的 inlineCode 是字面量（不能有孩子），这里借 hName 换成真正的 <code> 元素
    data: { hName: 'code' },
    children: linkNodes(segments)
  }
}

function walkAndLinkify(node) {
  if (!node || !Array.isArray(node.children)) return
  const next = []
  let changed = false
  for (const child of node.children) {
    if (child?.type === 'text' && typeof child.value === 'string') {
      const replacement = linkifyTextNode(child)
      if (replacement.length !== 1 || replacement[0] !== child) changed = true
      next.push(...replacement)
      continue
    }
    if (child?.type === 'inlineCode' && typeof child.value === 'string') {
      const replacement = linkifyInlineCode(child)
      if (replacement) {
        changed = true
        next.push(replacement)
        continue
      }
    }
    // 链接内部、代码块与原始 HTML 里的路径保持原样：前者已经是链接，后者是代码。
    if (!SKIPPED_NODE_TYPES.has(child?.type)) walkAndLinkify(child)
    next.push(child)
  }
  if (changed) node.children = next
}

/** remark 插件：把普通文本里的路径变成 `#mica-path=` 链接节点。 */
export function remarkPathLinks() {
  return (tree) => {
    walkAndLinkify(tree)
  }
}
