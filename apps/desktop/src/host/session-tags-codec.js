/**
 * 内置会话标签（`$MICA_HOME/session-tags.json`）的规范编码与常量。
 *
 * 文件结构与插件来源的会话行标记相同（`version` / `name` / `options` / `assignments`，
 * 见 `packages/mica-plugin/sessionAnnotations.ts`）。云端同步按规范字节比较与存储：
 * assignments 的会话按 id 排序、每个会话的标签按 options 定义顺序排列、丢掉已不存在的
 * 标签 id，所以同一份语义无论从哪台机器来都得到同一串字节。
 */
import {
  normalizeSessionAnnotations,
  SESSION_ANNOTATIONS_VERSION
} from '@packages/mica-plugin/sessionAnnotations.js'

/** 内置标签的来源 id：回写时用它定位文件（插件来源用插件自己的 id）。 */
export const BUILTIN_TAGS_PROVIDER_ID = 'session-tags'
export const BUILTIN_TAGS_FILE = 'session-tags.json'
export const BUILTIN_TAGS_NAME = '标签'

/** 第一次内置化时预置的标签：待办 / 稍后 / 参考。颜色沿用旧版色板，明暗主题上都看得清。 */
export const DEFAULT_BUILTIN_TAGS = [
  { id: 'todo', label: '待办', color: '#FF9500' },
  { id: 'later', label: '稍后', color: '#007AFF' },
  { id: 'reference', label: '参考', color: '#28CD41' }
]

/** 归一到内置标签的落盘结构（名字缺省为「标签」，其余与通用标记同口径）。 */
export function normalizeBuiltinTags(raw) {
  return normalizeSessionAnnotations(raw, BUILTIN_TAGS_NAME)
}

function canonical(data) {
  const order = new Map(data.options.map((option, index) => [option.id, index]))
  const assignments = {}
  for (const sessionId of Object.keys(data.assignments).sort()) {
    const ids = [...new Set(data.assignments[sessionId])]
      .filter((id) => order.has(id))
      .sort((a, b) => order.get(a) - order.get(b))
    if (ids.length > 0) assignments[sessionId] = ids
  }
  return {
    version: SESSION_ANNOTATIONS_VERSION,
    name: data.name,
    options: data.options.map(({ id, label, color }) => ({ id, label, color })),
    assignments
  }
}

/** 一份标签文档的规范字节（规范 JSON，UTF-8）。 */
export function encodeSessionTags(raw) {
  return Buffer.from(JSON.stringify(canonical(normalizeBuiltinTags(raw))))
}

/** 解出云端/规范字节里的标签文档；格式不认识或损坏直接报错，交给调用方忽略这一次。 */
export function decodeSessionTags(bytes) {
  let raw
  try {
    raw = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new Error('云端会话标签数据格式无效或不再支持')
  }
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    raw.version !== SESSION_ANNOTATIONS_VERSION ||
    !Array.isArray(raw.options) ||
    !raw.assignments ||
    typeof raw.assignments !== 'object' ||
    Array.isArray(raw.assignments)
  ) {
    throw new Error('云端会话标签数据格式无效或不再支持')
  }
  return canonical(normalizeBuiltinTags(raw))
}

/** 预置默认标签的规范字节：用来判断一份本地文档是不是「刚预置、还没被用户改过」。 */
export const DEFAULT_TAGS_BYTES = encodeSessionTags({
  name: BUILTIN_TAGS_NAME,
  options: DEFAULT_BUILTIN_TAGS,
  assignments: {}
})
