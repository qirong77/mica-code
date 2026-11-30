import { micaContext } from '@packages/mica-context/index.js';
import type { MicaUiConversationMessage } from '@packages/mica-ui/index.js';
import type { Message } from '@earendil-works/pi-ai';
import {
  currentContextUsage,
  recordedOverheadTokens,
  rewrittenContextUsage,
} from '@packages/mica-context/contextUsage.js';
import type { AgentRuntime } from '../../agent/AgentRuntime.js';
import type { SessionController } from '../../session/SessionController.js';

/** Publish the new transcript and occupancy together; the caller updates its UI after this save. */
export function saveRewrittenHistory(
  agent: AgentRuntime,
  controller: SessionController,
  messages: Message[],
  totalTokens?: number,
) {
  const previous = agent.captureClientSnapshot();
  if (!previous?.messages.length || !messages.length) throw new Error('没有可替换的历史');
  const tokens =
    totalTokens ?? micaContext.estimateContextTokens(messages) + recordedOverheadTokens(agent.getSnapshot());
  try {
    agent.restoreClientSnapshot({
      ...previous,
      messages,
      interruptedThinking: undefined,
      displayUsage: rewrittenContextUsage(tokens, messages.length, previous.lastUsage),
    });
    const applied = agent.getSnapshot();
    const conversationMessages = toCompactedConversationDisplay(agent.toConversationMessages());
    if (!applied.messages.length || !conversationMessages.length) throw new Error('改写后的会话缺少可显示的消息');
    if (!controller.saveCurrent({ preserveTitle: true, conversationMessages })) throw new Error('改写后的历史未能保存');
    return {
      conversationMessages,
      tokens: currentContextUsage(applied).totalTokens,
      afterCount: applied.messages.length,
    };
  } catch (error) {
    agent.restoreClientSnapshot(previous);
    throw error;
  }
}

export function toCompactedConversationDisplay(messages: MicaUiConversationMessage[]): MicaUiConversationMessage[] {
  return messages.filter(
    (message) => !conversationContentToText(message.content).startsWith(micaContext.COMPACT_BOUNDARY_PREFIX),
  );
}

function conversationContentToText(content: MicaUiConversationMessage['content']): string {
  if (typeof content === 'string') return content;
  return content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}
