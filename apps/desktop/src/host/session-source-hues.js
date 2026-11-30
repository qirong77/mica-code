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

export function assignSourceHues(machineIds, saved) {
  const missing = [...machineIds].filter((id) => !validHue(saved[id])).sort()
  if (!missing.length) return saved
  const hues = { ...saved }
  const occupied = Object.values(saved).filter(validHue)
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
