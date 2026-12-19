/**
 * Context Tidy — shared utilities for message pruning.
 *
 * Provides boundary detection and model-agnostic message filtering.
 * Each API client owns its own `tidyMessages()` function that uses
 * these helpers for the pieces that are provider-independent.
 *
 * Operates on copies — stored messages are never mutated.
 */

import type { Message, ToolUseBlock, ToolResultBlock } from '../../protocol/types';

/** Scan newest→oldest for a message with the given ID. Returns -1 if not found. */
export function findCheckpointIndex(
  messages: Message<unknown>[],
  checkpointMessageId: string | undefined
): number {
  if (!checkpointMessageId) return -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].id === checkpointMessageId) return i;
  }
  return -1;
}

/**
 * True when a user message carries tool results — either in the provider-agnostic
 * `toolResults` array or in legacy provider-specific `fullContent` blocks.
 */
export function isToolResultUserMessage(msg: Message<unknown>): boolean {
  if (msg.role !== 'user') return false;
  if (msg.content.toolResults && msg.content.toolResults.length > 0) return true;
  if (Array.isArray(msg.content.fullContent)) {
    return (msg.content.fullContent as Array<Record<string, unknown>>).some(
      item =>
        item != null &&
        typeof item === 'object' &&
        (item.type === 'tool_result' ||
          item.type === 'function_call_output' ||
          ('toolResult' in item && item.toolResult != null) ||
          ('functionResponse' in item && item.functionResponse != null))
    );
  }
  return false;
}

/**
 * True when `messages[index]` is a non-tool-result user message injected
 * mid-loop: either explicitly tagged with `content.injectedMidLoop === true`,
 * or part of a contiguous user-message run that immediately follows a
 * tool-result user message (legacy/cross-session history, pendingTrailingContext,
 * and deferredReturn nudges).
 */
export function isMidLoopUserMessage(messages: Message<unknown>[], index: number): boolean {
  const msg = messages[index];
  if (!msg || msg.role !== 'user' || isToolResultUserMessage(msg)) return false;
  if (msg.content.injectedMidLoop === true) return true;
  for (let j = index - 1; j >= 0; j--) {
    if (messages[j].role !== 'user') return false;
    if (isToolResultUserMessage(messages[j])) return true;
  }
  return false;
}

/** Find the last user message that is plain text (not tool results). Returns -1 if none. */
export function findThinkingBoundary(messages: Message<unknown>[]): number {
  return findThinkingBoundaryN(messages, 1);
}

/**
 * Generalized thinking boundary: returns the index of the N-th-from-last user
 * text message (a user message with no tool results). Messages from that index
 * onward are considered "the last N turns" and their thinking blocks are kept.
 *
 * - `n <= 0` → returns `messages.length` (boundary past the end, so every
 *   message is treated as "before the boundary" and all thinking is pruned).
 * - `n = 1` → index of the last user text message (matches legacy behavior).
 * - `n = k` → index of the k-th-from-last user text message.
 * - fewer than `n` user text messages exist → returns -1 (no boundary,
 *   pruning becomes a no-op; we never strip thinking when we can't honor N).
 * - `options.skipMidLoopUserMessages` → skips mid-loop user messages so wire
 *   modes that don't open a new user turn (`append-to-tool-result`,
 *   `mid-system-message`) do not strip the active tool loop's thinking block.
 */
export function findThinkingBoundaryN(
  messages: Message<unknown>[],
  n: number,
  options?: { skipMidLoopUserMessages?: boolean }
): number {
  if (n <= 0) return messages.length;
  const skipMidLoop = options?.skipMidLoopUserMessages === true;
  let count = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user' && !isToolResultUserMessage(messages[i])) {
      if (skipMidLoop && isMidLoopUserMessage(messages, i)) continue;
      count++;
      if (count === n) return i;
    }
  }
  return -1;
}

/**
 * True when a message carries attachments or injected files that remain
 * meaningful even if its plain `content` text is empty.
 */
export function hasNonTextContent(msg: Message<unknown>): boolean {
  return Boolean(
    msg.attachments?.length ||
    msg.content.attachmentIds?.length ||
    msg.content.injectedFiles?.length ||
    msg.content.injectedFilesAfter?.length
  );
}

/**
 * Model-agnostic message tidy for messages from a different provider.
 *
 * In checkpoint mode (isCheckpointMessage=false, but within checkpoint range):
 * filters toolCalls by tidyToolNames, toolResults by removedToolUseIds.
 *
 * Always drops messages with no text content, no non-text content (attachments
 * or injected files), and no remaining tool blocks.
 *
 * @returns null if the message should be dropped, otherwise the (possibly filtered) message
 *          and any tool_use IDs that were removed.
 */
export function tidyAgnosticMessage(
  msg: Message<unknown>,
  tidyToolNames: Set<string>,
  removedToolUseIds: Set<string>,
  isCheckpointMessage: boolean
): { message: Message<unknown> | null; newRemovedIds: string[] } {
  if (isCheckpointMessage) return { message: msg, newRemovedIds: [] };

  const toolCalls = msg.content.toolCalls as ToolUseBlock[] | undefined;
  const toolResults = msg.content.toolResults as ToolResultBlock[] | undefined;

  if (!toolCalls?.length && !toolResults?.length) {
    const hasText = msg.content.content.trim().length > 0;
    return { message: hasText || hasNonTextContent(msg) ? msg : null, newRemovedIds: [] };
  }

  const newRemovedIds: string[] = [];

  // Filter assistant toolCalls by tidyToolNames, collect removed IDs
  let keptToolCalls: ToolUseBlock[] | undefined;
  if (toolCalls?.length) {
    keptToolCalls = [];
    for (const tc of toolCalls) {
      if (tidyToolNames.has(tc.name)) {
        removedToolUseIds.add(tc.id);
        newRemovedIds.push(tc.id);
      } else {
        keptToolCalls.push(tc);
      }
    }
    if (keptToolCalls.length === 0) keptToolCalls = undefined;
  }

  // Filter user toolResults by removedToolUseIds
  let keptToolResults: ToolResultBlock[] | undefined;
  if (toolResults?.length) {
    keptToolResults = toolResults.filter(tr => !removedToolUseIds.has(tr.tool_use_id));
    if (keptToolResults.length === 0) keptToolResults = undefined;
  }

  const hasText = msg.content.content.trim().length > 0;
  const hasRemainingTools = (keptToolCalls?.length ?? 0) + (keptToolResults?.length ?? 0) > 0;
  if (!hasText && !hasRemainingTools && !hasNonTextContent(msg)) {
    return { message: null, newRemovedIds };
  }

  return {
    message: {
      ...msg,
      content: { ...msg.content, toolCalls: keptToolCalls, toolResults: keptToolResults },
    },
    newRemovedIds,
  };
}
