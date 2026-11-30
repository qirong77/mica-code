export const COMPACT_TOOL_CALL_ID = 'mica_compact';

/** @param {import('@earendil-works/pi-ai').Message} message */
export function isCompactToolPlaceholder(message) {
  if (message.role === 'toolResult') return message.toolCallId === COMPACT_TOOL_CALL_ID;
  return (
    message.role === 'assistant' &&
    message.content.length === 1 &&
    message.content[0].type === 'toolCall' &&
    message.content[0].id === COMPACT_TOOL_CALL_ID
  );
}
