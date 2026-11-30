// Keep the existing device color whenever it is far enough from its neighbors.
export function preferredSourceHue(machineId) {
  let hash = 2166136261
  for (const char of machineId) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619)
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b)
  return (hash >>> 0) % 360
}

const validHue = (hue) => Number.isFinite(hue) && hue >= 0 && hue < 360

function midpointOfLargestGap(hues) {
  const sorted = [...hues].sort((a, b) => a - b)
  let largest = 0
  let midpoint = 0
  for (let i = 0; i < sorted.length; i++) {
    const end = sorted[i + 1] ?? sorted[0] + 360
    const gap = end - sorted[i]
    if (gap > largest) {
      largest = gap
      midpoint = (sorted[i] + gap / 2) % 360
    }
  }
  return midpoint
}

/**
 * 给每台外机分配一个色相，并清掉已经不属于「外机」的旧条目。
 *
 * `retired` 是本机用过的旧身份：它们写下的会话已经算本机自己，留着色相只会让
 * 一台电脑看起来像两台。刷新一次就顺手删掉，免得 ui-state 里越积越多。
 */
export function assignSourceHues(machineIds, saved, retired = []) {
  const keep = Object.fromEntries(Object.entries(saved ?? {}).filter(([id]) => !retired.includes(id)))
  const missing = [...machineIds].filter((id) => !validHue(keep[id])).sort()
  if (!missing.length && Object.keys(keep).length === Object.keys(saved ?? {}).length) return saved
  const hues = { ...keep }
  const occupied = Object.values(keep).filter(validHue)
  const collisions = []
  // Reserve well-separated preferred hues first, even if several new devices arrive together.
  for (const id of missing) {
    const preferred = preferredSourceHue(id)
    const crowded = occupied.some((hue) => {
      const distance = Math.abs(hue - preferred)
      return Math.min(distance, 360 - distance) < 40
    })
    if (crowded) collisions.push(id)
    else {
      hues[id] = preferred
      occupied.push(preferred)
    }
  }
  for (const id of collisions) {
    hues[id] = midpointOfLargestGap(occupied)
    occupied.push(hues[id])
  }
  return hues
}
