/** Drop display checkpoints tied to an older endpoint or protocol. */
export function filterCurrentThinking(history, provider) {
  if (!provider) return history
  return history.filter(
    (row) =>
      row.kind !== 'reasoning' ||
      (row.providerId === provider.id &&
        row.protocol === provider.protocol &&
        row.apiBase === (provider.api_base ?? ''))
  )
}
