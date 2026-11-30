export function sessionSourceAppearance(source) {
  if (!source?.machineId) return null
  return {
    label: `${source.kind === 'origin' ? '创建机器' : '已知同步来源'}：${source.machineId}`,
    style: { '--session-source-hue': source.hue }
  }
}
