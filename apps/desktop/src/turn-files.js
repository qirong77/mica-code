// 仅用写工具实际返回的成功回执。不从补丁意图、模型正文或工作区 Git 状态推断。
export function recordFileReceipt(files, name, output) {
  if (typeof output !== 'string') return
  const add = (path, action) => {
    if (!path || /[\r\n\0]/.test(path)) return
    files.set(path, action)
  }
  if (name === 'write_file') {
    add(/^写入成功: (.+)$/.exec(output.trim())?.[1], 'write')
    return
  }
  if (name !== 'apply_patch' || !output.startsWith('apply_patch 成功：')) return
  for (const line of output.split(/\r?\n/).slice(1)) {
    const match = /^- (add|update|delete|move) (.+)$/.exec(line)
    if (!match || line.endsWith('已跳过')) break
    const [, action, path] = match
    if (action === 'move') {
      const [from, to, ambiguous] = path.split(' -> ')
      if (!to || ambiguous !== undefined) continue
      files.delete(from)
      add(to, action)
    } else add(path, action)
  }
}

export function turnFiles(messages) {
  const files = new Map()
  for (const { tool } of messages) {
    if (tool?.status === 'completed') recordFileReceipt(files, tool.tool, tool.output)
  }
  return Array.from(files, ([path, action]) => ({ path, action }))
}
