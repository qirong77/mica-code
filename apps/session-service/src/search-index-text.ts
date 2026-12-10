/**
 * Bound the text sent to trigram FTS regardless of whether the original part
 * is stored inline or in the object store. Keeping both ends preserves useful
 * command headers and error tails without paying for a huge posting list.
 */
export const SEARCH_INDEX_TEXT_CHARS = 8 * 1024;

export function searchIndexText(payload: string): string {
  if (payload.length <= SEARCH_INDEX_TEXT_CHARS) return payload;
  const half = Math.floor(SEARCH_INDEX_TEXT_CHARS / 2);
  return `${payload.slice(0, half)}\n…\n${payload.slice(-half)}`;
}
