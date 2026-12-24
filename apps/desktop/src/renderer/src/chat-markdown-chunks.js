/**
 * 把流式正文切成「已定型的前缀 + 还在增长的尾部」。
 *
 * 流式输出时每一帧都把整篇 markdown 交给 react-markdown 重解析，代价是 O(全文)：
 * 一段两万字的回答生成过程中会被从头解析上千次，越到后面越卡。切块之后只有最后一块
 * 每帧重解析，前面的块按内容 memo，成本降到 O(尾部)。
 *
 * 切点只在空行之后，并且要满足「下一行确实开始了另一个顶层块」：
 * - 列表与引用跨空行仍然属于同一个块，不能切开（否则宽松列表会变成两个 `<ul>`）；
 * - 缩进行可能是列表项里的续行，保守地不切；
 * - 围栏代码块内部一律不切。
 *
 * 不变量：`splitMarkdownChunks(text).join('') === text`。切点保留行尾换行，
 * 因此把各块原样拼回去仍是同一份文本（复制、查找都不受影响）。
 */

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/
const LIST_ITEM = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:\s|$)/
const QUOTE = /^ {0,3}>/
const HEADING = /^ {0,3}#{1,6}(?:\s|$)/
const TABLE_ROW = /^ {0,3}\|/
const INDENTED = /^(?: {4}|\t)/
const HTML_BLOCK = /^ {0,3}<[A-Za-z!/]/

function classify(line) {
  if (FENCE_OPEN.test(line)) return 'fence'
  if (LIST_ITEM.test(line)) return 'list'
  if (QUOTE.test(line)) return 'quote'
  if (HEADING.test(line)) return 'heading'
  if (TABLE_ROW.test(line)) return 'table'
  if (HTML_BLOCK.test(line)) return 'html'
  if (INDENTED.test(line)) return 'indented'
  return 'text'
}

/** 空行两侧是否仍属于同一个顶层块。 */
function continuesAcrossBlank(previous, next) {
  if (!previous) return true
  if (next === 'indented') return true
  if (previous === 'list' && next === 'list') return true
  if (previous === 'quote' && next === 'quote') return true
  return false
}

function closingFence(line, fence) {
  if (!fence) return null
  const match = line.match(FENCE_OPEN)
  if (!match) return fence
  const marker = match[1]
  if (marker[0] !== fence.marker || marker.length < fence.length) return fence
  // 闭合围栏后面允许有空白，其他内容仍然算在代码块里。
  if (line.trim() !== marker) return fence
  return null
}

/** 只为最后一个还没结束的块补排版，存档、查找、引用与复制都保留原始内容。 */
export function streamingTail(chunk) {
  // 超长代码或日志交给原解析器，避免每帧扫描大段已经输出的内容。
  if (!chunk || chunk.length > 8192) return chunk
  const lines = chunk.split('\n')
  let fence = null
  for (const line of lines) {
    if (fence) fence = closingFence(line, fence)
    else {
      const marker = line.match(FENCE_OPEN)?.[1]
      if (marker) fence = { marker: marker[0], length: marker.length }
    }
  }
  const tail = lines.at(-1)
  if (fence || INDENTED.test(tail) || FENCE_OPEN.test(tail)) return chunk
  const head = chunk.slice(0, chunk.length - tail.length)
  // 仅在看见分隔行开头且还没组成完整表格时，暂不显示尚未解析的竖线。
  const previous = lines.at(-2)
  if (previous && /^\s*\|.+\|.+\|\s*$/.test(previous) && /^\s*\|\s*:?-[- :|]*$/.test(tail)) {
    const cells = (line) => line.trim().replace(/^\||\|$/g, '').split('|')
    const rule = cells(tail)
    if (cells(previous).length !== rule.length || !rule.every((cell) => /^\s*:?-+:?\s*$/.test(cell))) {
      return head.slice(0, -previous.length - 1)
    }
  }
  // 不把半个链接变成可点击的错误目标。反斜杠、行内代码与复杂嵌套交给 Markdown 自己处理。
  if (tail.includes('\\') || tail.includes('`')) return chunk
  const line = tail.replace(/!?\[([^[\]]+)\]\([^()]*$/, '$1')
  const pairs = line.split('**')
  if (pairs.length % 2 || line.includes('***')) return head + line
  const last = pairs.at(-1)
  if (!last) return head + line.slice(0, -2)
  if (/^\s|\*$/.test(last)) return head + line
  return head + line.trimEnd() + '**' + line.slice(line.trimEnd().length)
}

export function splitMarkdownChunks(source) {
  const text = typeof source === 'string' ? source : ''
  if (!text) return ['']
  const lines = text.split('\n')
  const chunks = []
  let start = 0
  let fence = null
  let previous = null

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (fence) {
      fence = closingFence(line, fence)
      previous = 'fence'
      continue
    }
    if (line.trim() === '') {
      let lookahead = index + 1
      while (lookahead < lines.length && lines[lookahead].trim() === '') lookahead += 1
      if (lookahead < lines.length) {
        const next = classify(lines[lookahead])
        if (!continuesAcrossBlank(previous, next)) {
          chunks.push(`${lines.slice(start, index + 1).join('\n')}\n`)
          start = index + 1
          previous = null
        }
      }
      continue
    }
    const open = line.match(FENCE_OPEN)
    if (open) {
      fence = { marker: open[1][0], length: open[1].length }
      previous = 'fence'
      continue
    }
    previous = classify(line)
  }

  chunks.push(lines.slice(start).join('\n'))
  return chunks
}
