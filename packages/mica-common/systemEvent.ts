/**
 * Prefix used by automatic, model-visible notifications that are not user
 * messages.  Keep this marker in one package so the producer and old-history
 * renderer agree on the same boundary while existing sessions are repaired on
 * read.
 */
export const SYSTEM_EVENT_PREFIX = '这是一条系统事件，不是用户发言。';

export function isSystemEventText(value: unknown): boolean {
  return typeof value === 'string' && value.trimStart().startsWith(SYSTEM_EVENT_PREFIX);
}
