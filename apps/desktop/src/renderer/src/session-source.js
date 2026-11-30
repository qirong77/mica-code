export function sessionSourceAppearance(source) {
  if (!source?.machineId) return null
  // 有机器清单时写机器名，没有就退回 uuid 前 8 位：提示里只给一串 uuid，用户没法判断
  // 这到底是哪台电脑，只能猜。
  const machine = source.machineName || `${source.machineId.slice(0, 8)}…`
  return {
    label: `${source.kind === 'origin' ? '创建机器' : '已知同步来源'}：${machine}`,
    style: { '--session-source-hue': source.hue }
  }
}
