export function sessionSourceAppearance(source) {
  if (!source?.machineId) return null
  // 有机器清单时写机器名，没有就退回 uuid 前 8 位：提示里只给一串 uuid，用户没法判断
  // 这到底是哪台电脑，只能猜。
  //
  // 只产出提示文案：会话行不再按来源染色或加左侧色条——那种高亮会被读成选中态。
  const machine = source.machineName || `${source.machineId.slice(0, 8)}…`
  return { label: `创建机器：${machine}` }
}
