/** Same UUID normalization as the persisted SessionStore origin. */
const MACHINE_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** 机器 id 归一化（空白与大小写不该影响归属）；形状不对返回 null，表示「不知道」。 */
export function normalizeMachineId(value) {
  const id = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return MACHINE_ID_PATTERN.test(id) ? id : null
}
