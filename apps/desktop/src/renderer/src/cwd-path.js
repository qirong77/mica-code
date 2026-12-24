/**
 * 目录路径的归一与显示（纯逻辑，便于单测）。
 *
 * 选目录本身走系统原生面板，这里只处理两件事：同一个目录不要因为末尾斜杠 / 首尾空白
 * 出现两种写法；底栏与标签栏只显示末段，完整路径留给 title。
 */

/** 目录路径归一：去掉首尾空白与末尾斜杠（根目录除外）。 */
export function normalizeCwd(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  const stripped = trimmed.replace(/[\\/]+$/, '')
  return stripped || trimmed
}

/** 路径末段（`/a/b/c/` → `c`）与它前面的部分。 */
export function splitCwd(path) {
  const value = String(path ?? '')
  const index = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'))
  if (index < 0) return { head: '', tail: value }
  return { head: value.slice(0, index + 1), tail: value.slice(index + 1) }
}
