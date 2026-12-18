import type { Chat, ChatSummary } from './types';

/**
 * A chat cut down to its list row. The engine sends rows built here, and the
 * UI cuts relayed live chats the same way, so `pendingState`, agent config
 * and checkpoint ids stay out of the list on both sides.
 */
export function toChatSummary(chat: Chat): ChatSummary {
  return {
    id: chat.id,
    projectId: chat.projectId,
    name: chat.name,
    summary: chat.summary,
    lastModifiedAt: chat.lastModifiedAt,
    messageCount: chat.messageCount,
    contextWindowUsage: chat.contextWindowUsage,
    totalCost: chat.totalCost,
    costUnreliable: chat.costUnreliable,
  };
}
