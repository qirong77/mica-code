export function encodingQualities(header) {
  const qualities = new Map()

  for (const item of String(header || '').split(',')) {
    const [name, ...parameters] = item.trim().split(';')
    const coding = name.trim().toLowerCase()
    if (!coding) continue

    let quality = 1
    for (const parameter of parameters) {
      const [key, value] = parameter.split('=', 2)
      if (key?.trim().toLowerCase() !== 'q') continue
      const parsed = Number(value?.trim())
      quality = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0
    }

    qualities.set(coding, quality)
  }

  return qualities
}
