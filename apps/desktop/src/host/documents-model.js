import { basename, extname } from 'node:path'

/**
 * 侧栏文本文件的纯规则：名字怎么变成文件名、文件名怎么显示成标题、顺序表怎么落到
 * 实际列表。抽出来是因为这些规则要能直接单测——IO 那一半见 `documents.js`。
 */

const TEXT_EXTENSIONS = new Set(['.md', '.markdown', '.txt'])
export const DEFAULT_EXTENSION = '.md'
const DEFAULT_TITLE = '未命名'
const NAME_LIMIT = 80

/** 用户输入的名字 → 磁盘上的文件名：去掉路径分隔符与前导点，没写扩展名就按 markdown 存。 */
export function normalizeDocumentFileName(value) {
  const cleaned = String(value ?? '')
    .replace(/[\\/]+/g, ' ')
    .replace(/^[\s.]+/, '')
    .replace(/\s+/g, ' ')
    .slice(0, NAME_LIMIT)
    .trim()
  if (!cleaned) return ''
  return extname(cleaned) ? cleaned : `${cleaned}${DEFAULT_EXTENSION}`
}

/** `未命名.md` → 「未命名」（侧栏行与页签名都只显示这一段）。 */
export function documentTitle(fileName) {
  const base = basename(String(fileName ?? ''))
  const extension = extname(base)
  return extension ? base.slice(0, -extension.length) : base
}

/** 只认这个目录里的文本文件：往里丢一个 pdf 不该在侧栏变成一行打不开的文件。 */
export function isDocumentFileName(name) {
  if (typeof name !== 'string' || !name || name !== basename(name)) return false
  if (name.startsWith('.')) return false
  return TEXT_EXTENSIONS.has(extname(name).toLowerCase())
}

/** 重名时往后加序号：`未命名.md`、`未命名 2.md`…… */
export function nextDocumentFileName(taken, seed = DEFAULT_TITLE, extension = DEFAULT_EXTENSION) {
  const used = new Set((taken || []).map((name) => String(name).toLowerCase()))
  const first = `${seed}${extension}`
  if (!used.has(first.toLowerCase())) return first
  let index = 2
  while (used.has(`${seed} ${index}${extension}`.toLowerCase())) index += 1
  return `${seed} ${index}${extension}`
}

/**
 * 顺序表 → 实际顺序：表里还存在的按表排，没收录的（手工拷进来的、刚建好的）按修改时间
 * 接在后面。表里指向已删除文件的条目直接丢掉。
 */
export function orderDocuments(files, order) {
  const byId = new Map((files || []).map((file) => [file.id, file]))
  const ordered = []
  const seen = new Set()
  for (const id of order || []) {
    const file = byId.get(id)
    if (!file || seen.has(id)) continue
    seen.add(id)
    ordered.push(file)
  }
  const rest = (files || [])
    .filter((file) => !seen.has(file.id))
    .sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0))
  return [...ordered, ...rest]
}
