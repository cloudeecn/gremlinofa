/**
 * Per-loop wrapper around `runAgenticLoop`.
 *
 * One `ChatRunner` instance is constructed per `runLoop` RPC. The runner:
 *
 *   1. Loads the chat context (chat / project / apiDef / model) via
 *      `loadChatLoopContext`.
 *   2. Verifies the chat is not locked by an incomplete tail, nor (claude-agent
 *      / agy) by a stopped, failed or unanswered one.
 *   3. Mints a `loopId` and registers itself with `LoopRegistry`.
 *   4. Builds `AgenticLoopOptions` and runs `runAgenticLoop`.
 *   5. Adapts the loop's `AgenticLoopEvent`s into the protocol's
 *      `LoopEvent` shape, persisting messages on `message_created` and
 *      updating chat totals on `tokens_consumed`.
 *   6. On terminal status (complete / error / aborted / soft_stopped /
 *      max_iterations), removes itself from `LoopRegistry`.
 *
 * The runner does **not** own the AbortController — the dispatcher in
 * `GremlinServer` creates it, registers it with `LoopRegistry`, and passes
 * the signal in via `options.signal`. That keeps `abortLoop` working
 * uniformly: any client can call it and the registry fires the controller
 * regardless of which `ChatRunner` instance is currently iterating.
 */

import {
  addTokens,
  createTokenTotals,
  type AgenticLoopEvent,
  type AgenticLoopResult,
  runAgenticLoop,
} from '../services/agentic/agenticLoopGenerator';
import {
  assertChatNotLockedByIncompleteTail,
  ChatUnansweredTailError,
  isChatLockedByIncompleteTail,
} from './lib/incompleteTail';
import {
  computeManagedLoopRewindBefore,
  getManagedLoopFollowUpLock,
  splitManagedLoopRewindPatch,
  type ManagedLoopRewindPatch,
} from './lib/managedLoopRewind';
import { retireAgySessions } from './lib/agySessionGc';
import { ownsToolLoop } from '../protocol/apiDefinition';
import { carriesFiles } from '../protocol/carriedInjection';
import { generateUniqueId } from '../protocol/idGenerator';
import { generateMessageWithMetadata } from './messageMetadata';
import type { BackendDeps } from './backendDeps';
import {
  buildAgenticLoopOptionsForContext,
  loadChatLoopContext,
  type ChatLoopContext,
} from './buildLoopOptions';
import { ProtocolError } from './GremlinServer';
import { coalesceQueuedMessages, LoopRegistry } from './LoopRegistry';
import { prepareMessageForWire } from './messageWire';
import type { ActiveLoop, LoopEvent, LoopId, RunLoopParams } from '../protocol/protocol';
import type {
  CarriedInjection,
  Chat,
  Message,
  MessageAttachment,
  QueuedMessageItem,
  RenderingBlockGroup,
} from '../protocol/types';
import {
  buildCarriedUserContent,
  buildMockToolCallPair,
} from '../services/api/fileInjectionHelper';

/** Result of a successful run, returned to the dispatcher for cleanup. */
export interface ChatRunnerResult {
  loopId: LoopId;
  status: 'complete' | 'error' | 'aborted' | 'soft_stopped' | 'max_iterations';
}

export class ChatRunner {
  private readonly deps: BackendDeps;
  private readonly registry: LoopRegistry;

  constructor(deps: BackendDeps, registry: LoopRegistry) {
    this.deps = deps;
    this.registry = registry;
  }

  /** Convenience accessor — every storage call routes through here. */
  private get storage() {
    return this.deps.storage;
  }

  /**
   * Run an agentic loop and stream LoopEvents until terminal status.
   *
   * The dispatcher is responsible for creating the `AbortController` *and*
   * the `loopId` so the registry entry is reachable from `abortLoop` even
   * if this generator throws before the first yield.
   */
  async *run(
    params: RunLoopParams,
    abortController: AbortController,
    loopId: LoopId,
    parentLoopId?: LoopId
  ): AsyncGenerator<LoopEvent, ChatRunnerResult, void> {
    // 1. Load context. Failures here surface as ProtocolError before
    //    `loop_started` is yielded — the dispatcher hasn't registered with
    //    LoopRegistry yet, so nothing to clean up.
    const ctx = await loadChatLoopContext(this.storage, params.chatId);

    // 2. Concurrent loop check. The dispatcher already registered before
    //    calling us so the check happens *before* register, but we double-
    //    check here for safety.
    //    (Actually the dispatcher registers AFTER we yield loop_started,
    //    so this is the only check that runs.)
    if (this.registry.hasRunningLoopForChat(ctx.chat.id)) {
      throw new ProtocolError('CHAT_BUSY', `chat ${ctx.chat.id} already has a running loop`);
    }

    // 3. Load existing messages and check the incomplete-tail lock and the
    //    managed-loop follow-up guard. Both throw before the first yield, so
    //    `startLoop` rejects straight away.
    const existingMessages = await this.storage.getMessages(ctx.chat.id);
    assertChatNotLockedByIncompleteTail(existingMessages);
    const followUpRewind = planManagedLoopFollowUp(
      ctx.apiDef.apiType,
      ctx.chat,
      params,
      existingMessages
    );

    // 4. Build the active loop record + register with LoopRegistry. From
    //    this point on, abortLoop can fire on this controller.
    const activeLoop: ActiveLoop = {
      loopId,
      chatId: ctx.chat.id,
      parentLoopId,
      startedAt: Date.now(),
      status: 'running',
      apiDefinitionId: ctx.apiDef.id,
      modelId: ctx.modelId,
    };
    this.registry.register(activeLoop, abortController);

    let terminalStatus: ChatRunnerResult['status'];
    let thrown: unknown = null;
    let errorDetail: string | undefined;
    try {
      // Yield the loop_started event so subscribers can correlate.
      yield { type: 'loop_started', loopId, parentLoopId };

      // 5. Build context messages + (optionally) create+persist a user
      //    message for `send`/`resend` modes. Synthesized user messages get
      //    a `message_created` event so the frontend can render them
      //    immediately, before the first streaming chunk arrives.
      const built = yield* this.buildContextMessages(ctx, params, existingMessages);
      const contextMessages = built.messages;
      const trailingUserMessage = built.trailingUserMessage;

      // A re-sent human tail: rewind the provider's session to before it
      // (after retry's truncation, so both sides drop the same messages) and
      // build the options from the rewound row.
      const loopCtx = followUpRewind
        ? { ...ctx, chat: await this.applyRewind(ctx.chat.id, followUpRewind) }
        : ctx;

      // 6. Build options. The signal threads through to every API call,
      //    every tool, and the dummy hook VM. `deps` carries the injected
      //    storage / encryption / api / tool registry into the agentic loop
      //    so they end up in `ToolContext` for tool execution.
      const options = await buildAgenticLoopOptionsForContext(
        this.deps,
        loopCtx,
        abortController.signal,
        loopId,
        parentLoopId
      );

      // Wire the soft-stop closure: dispatcher flips a flag in the registry
      // when softStopLoop fires.
      options.shouldStop = () => this.registry.isSoftStopRequested(loopId);

      // Pass through pendingToolUseBlocks + trailing user message for the
      // continue-tools path of resolvePendingToolCalls.
      if (params.pendingToolUseBlocks?.length) {
        options.pendingToolUseBlocks = params.pendingToolUseBlocks;
        if (trailingUserMessage) {
          options.pendingTrailingContext = [trailingUserMessage];
        }
      }

      // 7. Drive the agentic loop and adapt its events. Everything the
      //    context holds plus the trailing user message is already stored.
      const storedMessageCount = contextMessages.length + (trailingUserMessage ? 1 : 0);
      const consumeResult = yield* this.consumeLoop(
        options,
        contextMessages,
        loopCtx,
        storedMessageCount,
        abortController
      );
      terminalStatus = consumeResult.status;
    } catch (err) {
      terminalStatus = 'error';
      errorDetail = err instanceof Error ? err.message : String(err);
      thrown = err;
      // A failure here can leave the loop suspended mid-turn, never resumed:
      // its abort listeners cancel the provider turn, stop running tools and
      // hand a parked agy session back to its pool.
      abortController.abort();
    }

    // Recompute the incomplete-tail lock state from the now-final message
    // history and broadcast it before the loop teardown event. The aborted
    // path persists a partial assistant message with `incomplete: true`,
    // which flips the lock to true; the complete path leaves it false.
    // Yielded as a normal LoopEvent so the runLoop dispatcher's
    // broadcastChatEvent fan-out delivers it to every attachChat subscriber
    // (and to the consumer of the runLoop stream itself).
    try {
      const finalMessages = await this.storage.getMessages(params.chatId);
      yield {
        type: 'lock_state_changed',
        locked: isChatLockedByIncompleteTail(finalMessages),
      };
    } catch (err) {
      console.error('[ChatRunner.run] lock state recompute failed:', err);
    }

    // Always yield a terminal `loop_ended` event so attachChat subscribers
    // can transition out of the running state. This happens before unwinding
    // the registry entry so the broadcast lands while the entry still
    // exists.
    yield { type: 'loop_ended', loopId, status: terminalStatus, detail: errorDetail };
    this.registry.end(loopId, terminalStatus);

    if (thrown) throw thrown;
    return { loopId, status: terminalStatus };
  }

  // ==========================================================================
  // Internals
  // ==========================================================================

  /** Write a managed-loop rewind onto the chat row; clears go through `unset`. */
  private async applyRewind(chatId: string, patch: ManagedLoopRewindPatch): Promise<Chat> {
    const { fields, unset } = splitManagedLoopRewindPatch(patch);
    console.debug('[ChatRunner] rewinding %s before the re-sent message: %o', chatId, patch);
    return this.storage.patchChat(chatId, fields, { unset });
  }

  /**
   * Build the message context the agentic loop sees and yield a
   * `message_created` event for any user messages we synthesize so the
   * frontend can render them immediately.
   *
   * Modes:
   *   - `send`/`resend`: synthesize + persist a new user message and append.
   *   - `retry`: keep messages up to and including the anchor; delete the
   *     rest from storage so the next load reflects the truncation.
   *   - `continue`: use existing messages as-is.
   *
   * For the resolvePendingToolCalls 'continue' path, callers may also pass
   * `pendingTrailingContent` — we synthesize a user message for it but do
   * NOT append it to the context list. The agentic loop's
   * `pendingTrailingContext` option injects it after the tool results,
   * keeping API ordering correct.
   */
  private async *buildContextMessages(
    ctx: ChatLoopContext,
    params: RunLoopParams,
    existingMessages: Message<unknown>[]
  ): AsyncGenerator<
    LoopEvent,
    { messages: Message<unknown>[]; trailingUserMessage?: Message<unknown> },
    void
  > {
    if (params.mode === 'send' || params.mode === 'resend') {
      const text = (params.content ?? '').trim();
      const withFiles = carriesFiles(params.injection);
      if (!text && (!params.attachments || params.attachments.length === 0) && !withFiles) {
        throw new ProtocolError(
          'INVALID_PARAMS',
          'send/resend requires content text, attachments or injected files'
        );
      }
      const created = await this.createAndSaveUserMessage(
        ctx,
        text,
        existingMessages.length > 0 ? existingMessages[0].timestamp : undefined,
        params.attachments,
        withFiles ? params.injection : undefined
      );
      for (const message of created) {
        yield { type: 'message_created', message: prepareMessageForWire(message) };
      }
      return { messages: [...existingMessages, ...created] };
    }

    if (params.mode === 'retry' && params.fromMessageId) {
      const idx = existingMessages.findIndex(m => m.id === params.fromMessageId);
      if (idx >= 0) {
        // Keep up to and including the anchor; delete the rest.
        const kept = existingMessages.slice(0, idx + 1);
        const next = existingMessages[idx + 1];
        if (next) {
          await this.storage.deleteMessageAndAfter(ctx.chat.id, next.id);
          // Tell live subscribers to drop the deleted messages from their
          // view. Snapshot replay reads from storage and doesn't need this.
          yield { type: 'messages_truncated', afterMessageId: params.fromMessageId };
        }
        return { messages: kept };
      }
    }

    // continue / retry without anchor: synthesize a trailing user message if
    // the caller passed one (used by resolvePendingToolCalls 'continue' mode).
    let trailingUserMessage: Message<unknown> | undefined;
    if (
      (params.pendingTrailingContent && params.pendingTrailingContent.trim().length > 0) ||
      (params.pendingTrailingAttachments && params.pendingTrailingAttachments.length > 0)
    ) {
      const text = (params.pendingTrailingContent ?? '').trim();
      [trailingUserMessage] = await this.createAndSaveUserMessage(
        ctx,
        text,
        existingMessages.length > 0 ? existingMessages[0].timestamp : undefined,
        params.pendingTrailingAttachments
      );
      // The trailing message will be injected by the agentic loop after the
      // tool results, but we still emit `message_created` so the frontend
      // shows it immediately. The agentic loop will NOT re-emit it.
      yield { type: 'message_created', message: prepareMessageForWire(trailingUserMessage) };
    }

    return { messages: existingMessages, trailingUserMessage };
  }

  /**
   * Build a user `Message` record and persist any attachments to storage,
   * without saving the `Message` itself. Shared by `createAndSaveUserMessage`
   * (initial send/resend/trailing) and mid-loop injection (where `consumeLoop`'s
   * `message_created` handler persists the `Message` once).
   */
  private async buildUserMessageWithAttachments(
    ctx: ChatLoopContext,
    chatForMetadata: Chat,
    messageText: string,
    firstMessageTimestamp: Date | undefined,
    attachments: MessageAttachment[] | undefined,
    opts?: { injection?: CarriedInjection; injectedMidLoop?: boolean }
  ): Promise<{
    userMessage: Message<unknown>;
    mockFiles?: ReturnType<typeof buildCarriedUserContent>['mockFiles'];
  }> {
    const messageWithMetadata = generateMessageWithMetadata(
      messageText,
      ctx.project,
      chatForMetadata,
      ctx.modelId,
      firstMessageTimestamp
    );
    const carried = opts?.injection
      ? buildCarriedUserContent(
          opts.injection,
          messageText,
          messageWithMetadata,
          ctx.apiDef.apiType
        )
      : undefined;

    const attachmentIds = attachments?.map(att => att.id) ?? [];

    const textGroup: RenderingBlockGroup = {
      category: 'text',
      blocks: [{ type: 'text', text: messageText }],
    };
    const userMessage: Message<unknown> = {
      id: generateUniqueId('msg_user'),
      role: 'user',
      content: {
        type: 'text',
        content: carried?.content ?? messageWithMetadata,
        ...(opts?.injectedMidLoop ? { injectedMidLoop: true } : {}),
        renderingContent: carried
          ? [
              ...(carried.leadingBlocks.length > 0
                ? [{ category: 'backstage' as const, blocks: carried.leadingBlocks }]
                : []),
              textGroup,
              ...(carried.trailingBlocks.length > 0
                ? [{ category: 'backstage' as const, blocks: carried.trailingBlocks }]
                : []),
            ]
          : [textGroup],
        ...carried?.fields,
        ...(attachmentIds.length > 0 && {
          attachmentIds,
          originalAttachmentCount: attachmentIds.length,
        }),
      },
      timestamp: new Date(),
    };

    if (attachments && attachments.length > 0) {
      for (const attachment of attachments) {
        await this.storage.saveAttachment(userMessage.id, attachment);
      }
    }

    return { userMessage, mockFiles: carried?.mockFiles };
  }

  /**
   * Create + persist a user message. With carried injected files it is built
   * in the original's mode; `mock-tool-call` also persists the synthetic tool
   * pairs, which follow the user message in the returned list.
   */
  private async createAndSaveUserMessage(
    ctx: ChatLoopContext,
    messageText: string,
    firstMessageTimestamp: Date | undefined,
    attachments: MessageAttachment[] | undefined,
    injection?: CarriedInjection
  ): Promise<[Message<unknown>, ...Message<unknown>[]]> {
    const chatId = ctx.chat.id;
    const { userMessage, mockFiles } = await this.buildUserMessageWithAttachments(
      ctx,
      ctx.chat,
      messageText,
      firstMessageTimestamp,
      attachments,
      { injection }
    );

    await this.storage.saveMessage(chatId, userMessage);

    const mockPairs: Message<unknown>[] = [];
    for (const file of mockFiles ?? []) {
      for (const message of buildMockToolCallPair(file.entry, file.display)) {
        await this.storage.saveMessage(chatId, message);
        mockPairs.push(message);
      }
    }
    return [userMessage, ...mockPairs];
  }

  /**
   * Coalesce drained queued items into a single mid-loop user `Message`
   * (`injectedMidLoop: true`), applying `generateMessageWithMetadata` once and
   * persisting attachments. The caller (`agenticLoopGenerator`) yields
   * `message_created`, and `consumeLoop` persists the `Message` row once.
   */
  private async buildCoalescedMidLoopUserMessage(
    ctx: ChatLoopContext,
    chatForMetadata: Chat,
    firstMessageTimestamp: Date | undefined,
    items: QueuedMessageItem[]
  ): Promise<Message<unknown> | null> {
    const { content, attachments } = coalesceQueuedMessages(items);
    if (!content && attachments.length === 0) return null;
    const { userMessage } = await this.buildUserMessageWithAttachments(
      ctx,
      chatForMetadata,
      content,
      firstMessageTimestamp,
      attachments.length > 0 ? attachments : undefined,
      { injectedMidLoop: true }
    );
    return userMessage;
  }

  /**
   * Drive `runAgenticLoop` and adapt its events into protocol `LoopEvent`s.
   * Persists messages on `message_created`, updates chat totals on
   * `tokens_consumed`, and reports the terminal status to the caller.
   *
   * The chat-list fields (`messageCount`, `contextWindowUsage`,
   * `lastModifiedAt`, `costUnreliable`) are patched as each message lands,
   * not at the end, so a project page shows them live through the relayed
   * `chat_updated`. `storedMessageCount` comes from the messages this run
   * just read and saved, so a count that drifted (deletes) heals each run.
   */
  private async *consumeLoop(
    options: Parameters<typeof runAgenticLoop>[0],
    context: Message<unknown>[],
    ctx: ChatLoopContext,
    storedMessageCount: number,
    abortController: AbortController
  ): AsyncGenerator<LoopEvent, { status: ChatRunnerResult['status'] }, void> {
    const totals = createTokenTotals();
    let messageCount = storedMessageCount;
    let currentChat = await this.storage.patchChat(ctx.chat.id, { messageCount }, { touch: true });

    yield { type: 'chat_updated', chat: currentChat };
    yield { type: 'streaming_start' };

    const chatId = ctx.chat.id;
    const firstMessageTimestamp = context.length > 0 ? context[0].timestamp : undefined;
    const effectiveLoopId = options.loopId;

    options.consumeMidLoopQueue = async ({ supportsAttachments }) => {
      if (this.registry.isQueuePaused(chatId)) return null;
      const queued = this.registry.peekQueue(chatId);
      if (queued.length === 0) return null;
      if (!supportsAttachments && queued.some(item => (item.attachments?.length ?? 0) > 0)) {
        return null;
      }
      const drained = this.registry.drainQueue(chatId);
      if (drained.length === 0) return null;
      try {
        return await this.buildCoalescedMidLoopUserMessage(
          ctx,
          currentChat,
          firstMessageTimestamp,
          drained
        );
      } catch (err) {
        this.registry.requeueFront(chatId, drained);
        throw err;
      }
    };

    options.buildCoalescedMidLoopMessage = async (items: QueuedMessageItem[]) =>
      this.buildCoalescedMidLoopUserMessage(ctx, currentChat, firstMessageTimestamp, items);

    if (ctx.apiDef.apiType === 'claude-agent') {
      options.midLoopQueue = {
        drainAll: () => {
          if (this.registry.isQueuePaused(chatId)) return [];
          if (effectiveLoopId && this.registry.isSoftStopRequested(effectiveLoopId)) return [];
          return this.registry.drainQueue(chatId);
        },
        requeueFront: items => this.registry.requeueFront(chatId, items),
        subscribe: listener => this.registry.subscribeQueueArrival(chatId, listener),
      };
    }

    try {
      const gen = runAgenticLoop(options, context);
      let result: IteratorResult<AgenticLoopEvent, AgenticLoopResult>;
      do {
        result = await gen.next();
        if (!result.done) {
          const event = result.value;
          // Adapt the inner event to the protocol shape.
          switch (event.type) {
            case 'streaming_start':
              // Each iteration assembles a new reply from empty groups, so
              // receivers drop the previous iteration's streaming state.
              yield { type: 'streaming_delta', ops: [{ op: 'reset' }] };
              break;

            case 'streaming_delta':
              yield { type: 'streaming_delta', ops: event.ops };
              break;

            case 'streaming_end':
              // We yield streaming_end at the very bottom in finally.
              break;

            case 'first_chunk':
              yield { type: 'first_chunk' };
              break;

            case 'message_created': {
              await this.storage.saveMessage(ctx.chat.id, event.message);
              messageCount += 1;
              const listFields: Partial<Chat> = { messageCount };
              const metadata = event.message.metadata;
              if (event.message.role === 'assistant' && metadata?.contextWindowUsage) {
                listFields.contextWindowUsage = metadata.contextWindowUsage;
              }
              // Sticky: only ever set, never cleared
              if (metadata?.costUnreliable) listFields.costUnreliable = true;
              currentChat = await this.storage.patchChat(ctx.chat.id, listFields, { touch: true });
              yield { type: 'message_created', message: prepareMessageForWire(event.message) };
              yield { type: 'chat_updated', chat: currentChat };
              break;
            }

            case 'tokens_consumed': {
              addTokens(totals, event.tokens);
              // Patch only the loop-owned token totals (absolutes — CHAT_BUSY
              // makes this loop the sole writer of them), so a concurrent
              // rename / model override survives. No `touch`: per-token writes
              // must not bump lastModifiedAt and reorder the chat list.
              currentChat = await this.storage.patchChat(
                ctx.chat.id,
                tokenFieldsFor(currentChat, event)
              );
              yield { type: 'tokens_consumed', tokens: event.tokens, isToolCost: event.isToolCost };
              yield { type: 'chat_updated', chat: currentChat };
              break;
            }

            case 'pending_tool_result':
              yield { type: 'pending_tool_result', message: prepareMessageForWire(event.message) };
              break;

            case 'tool_block_update':
              yield {
                type: 'tool_block_update',
                toolUseId: event.toolUseId,
                block: event.block,
              };
              break;

            case 'tool_groups_delta':
              yield {
                type: 'tool_groups_delta',
                toolUseId: event.toolUseId,
                delta: event.delta,
              };
              break;

            case 'checkpoint_set': {
              currentChat = await this.storage.patchChat(ctx.chat.id, {
                checkpointMessageIds: [
                  ...(currentChat.checkpointMessageIds ?? []),
                  event.messageId,
                ],
              });
              yield { type: 'checkpoint_set', messageId: event.messageId };
              yield { type: 'chat_updated', chat: currentChat };
              break;
            }

            case 'active_hook_changed': {
              const hookName = event.hookName ?? undefined;
              currentChat = hookName
                ? await this.storage.patchChat(ctx.chat.id, { activeHook: hookName })
                : await this.storage.patchChat(ctx.chat.id, {}, { unset: ['activeHook'] });
              yield { type: 'active_hook_changed', hookName: event.hookName };
              yield { type: 'chat_updated', chat: currentChat };
              break;
            }

            case 'chat_metadata_updated': {
              const metaFields: Partial<Chat> = {};
              if (event.name !== undefined) metaFields.name = event.name;
              if (event.summary !== undefined) metaFields.summary = event.summary;
              currentChat = await this.storage.patchChat(ctx.chat.id, metaFields);
              yield { type: 'chat_metadata_updated', name: event.name, summary: event.summary };
              yield { type: 'chat_updated', chat: currentChat };
              break;
            }

            case 'dummy_hook_start':
              yield { type: 'dummy_hook_start', hookName: event.hookName };
              break;

            case 'dummy_hook_end':
              yield { type: 'dummy_hook_end', result: event.result };
              break;

            case 'claude_agent_turn': {
              // Persist the authoritative session id and spend the rewind mark.
              // Nothing is deleted: an id only changes when the send forked off
              // a session another record shares, so the predecessor is still
              // live by definition (see lib/claudeAgentSessionSharing).
              const needsSessionSave = currentChat.claudeAgentSessionId !== event.sessionId;
              const needsResumeClear = currentChat.claudeAgentResumeAt !== undefined;
              if (needsSessionSave || needsResumeClear) {
                currentChat = await this.storage.patchChat(
                  ctx.chat.id,
                  { claudeAgentSessionId: event.sessionId },
                  needsResumeClear ? { unset: ['claudeAgentResumeAt'] } : undefined
                );
                yield { type: 'chat_updated', chat: currentChat };
              }
              break;
            }

            case 'agy_turn': {
              const gcDeps = { storage: this.storage, apiService: this.deps.apiService };
              const consumedForkSource =
                currentChat.agyForkFromSessionId !== event.sessionId
                  ? currentChat.agyForkFromSessionId
                  : undefined;
              const needsSessionSave = currentChat.agySessionId !== event.sessionId;
              const needsForkClear =
                currentChat.agyForkFromSessionId !== undefined ||
                currentChat.agyForkFromMessageId !== undefined;
              if (!needsSessionSave && !needsForkClear) break;
              try {
                currentChat = needsForkClear
                  ? await this.storage.patchChat(
                      ctx.chat.id,
                      { agySessionId: event.sessionId },
                      { unset: ['agyForkFromSessionId', 'agyForkFromMessageId'] }
                    )
                  : await this.storage.patchChat(ctx.chat.id, {
                      agySessionId: event.sessionId,
                    });
              } catch (err) {
                // No row names the new session (the chat was deleted, or the
                // write failed). The abort hands it back to the pool at once,
                // so nothing holds it when the retirement scan gets to it.
                abortController.abort();
                void retireAgySessions(gcDeps, [event.sessionId]);
                throw err;
              }
              // The row no longer names the fork source. Detached: the scan
              // walks every chat, and this event fires before the first token.
              // A clone or another rewind still naming it keeps it alive.
              // Before the yield, which a closing consumer may never resume.
              if (consumedForkSource) void retireAgySessions(gcDeps, [consumedForkSource]);
              yield { type: 'chat_updated', chat: currentChat };
              break;
            }
          }
        }
      } while (!result.done);

      // result.done — final result is in result.value
      const finalResult = result.value;

      // Project patch: only bump lastUsedAt. Reading-merging under the project
      // lock means two loops in the same project (and a concurrent settings
      // edit) no longer clobber each other's whole-object writes.
      const finalProject = await this.storage.patchProject(ctx.project.id, {}, { touch: true });
      yield { type: 'project_updated', project: finalProject };

      return { status: finalResult.status };
    } finally {
      yield { type: 'streaming_end' };
    }
  }
}

/**
 * The follow-up guard for providers that own the tool loop (claude-agent,
 * agy), whose session and our transcript must agree on every turn.
 *
 * - `send` / `resend` on a stopped, failed or unanswered tail is refused
 *   (`CHAT_UNANSWERED_TAIL`) unless it is an edit-send (`afterEdit`), which
 *   already truncated and rewound.
 * - `continue` and `retry` re-send the last human message. On an unanswered
 *   human tail they return the rewind to before it, so the provider gets it
 *   once (agy would otherwise append it a second time). On a stopped or failed
 *   tail there is nothing sane to re-send on top, so they are refused too.
 * - A `retry` that drops turns after a finished anchor returns the rewind
 *   keeping the anchor; otherwise the provider would still hold the turns
 *   the transcript just lost.
 *
 * Legacy agy history whose rewind is blocked never locks
 * (`getManagedLoopFollowUpLock`) and runs as before.
 */
function planManagedLoopFollowUp(
  apiType: string,
  chat: Chat,
  params: RunLoopParams,
  messages: Message<unknown>[]
): ManagedLoopRewindPatch | undefined {
  if (!ownsToolLoop(apiType)) return undefined;

  if (params.mode === 'send' || params.mode === 'resend') {
    if (!params.afterEdit && getManagedLoopFollowUpLock(apiType, chat, messages)) {
      throw new ChatUnansweredTailError();
    }
    return undefined;
  }

  // retry keeps the messages up to its anchor; the guard judges what is left.
  const anchorIndex =
    params.mode === 'retry' && params.fromMessageId
      ? messages.findIndex(m => m.id === params.fromMessageId)
      : -1;
  const kept = anchorIndex >= 0 ? messages.slice(0, anchorIndex + 1) : messages;
  const lock = getManagedLoopFollowUpLock(apiType, chat, kept);
  if (lock && lock.kind !== 'unanswered') throw new ChatUnansweredTailError();
  const cutoffIndex =
    lock?.humanMessageIndex ?? (kept.length < messages.length ? kept.length : undefined);
  if (cutoffIndex === undefined) return undefined;
  const { patch } = computeManagedLoopRewindBefore(chat, kept, cutoffIndex);
  return Object.keys(patch).length > 0 ? patch : undefined;
}

/**
 * Compute the loop-owned token-total fields after a `tokens_consumed` event —
 * the new cumulative absolutes (the loop is the sole writer of these, so
 * absolutes are safe). Returns only those fields so `patchChat` can merge them
 * onto the latest stored chat without disturbing user-owned fields (name,
 * model override, …). `costUnreliable` is only ever set true, never cleared.
 */
function tokenFieldsFor(
  chat: Chat,
  event: { tokens: import('../protocol/types/content').TokenTotals; isToolCost?: boolean }
): Partial<Chat> {
  const fields: Partial<Chat> = {
    totalInputTokens: (chat.totalInputTokens ?? 0) + event.tokens.inputTokens,
    totalOutputTokens: (chat.totalOutputTokens ?? 0) + event.tokens.outputTokens,
    totalReasoningTokens: (chat.totalReasoningTokens ?? 0) + event.tokens.reasoningTokens,
    totalCacheCreationTokens:
      (chat.totalCacheCreationTokens ?? 0) + event.tokens.cacheCreationTokens,
    totalCacheReadTokens: (chat.totalCacheReadTokens ?? 0) + event.tokens.cacheReadTokens,
    totalCost: (chat.totalCost ?? 0) + event.tokens.cost,
  };
  if (event.tokens.costUnreliable || chat.costUnreliable) {
    fields.costUnreliable = true;
  }
  if (event.isToolCost) {
    fields.minionTotalInputTokens = (chat.minionTotalInputTokens ?? 0) + event.tokens.inputTokens;
    fields.minionTotalOutputTokens =
      (chat.minionTotalOutputTokens ?? 0) + event.tokens.outputTokens;
    fields.minionTotalReasoningTokens =
      (chat.minionTotalReasoningTokens ?? 0) + event.tokens.reasoningTokens;
    fields.minionTotalCacheCreationTokens =
      (chat.minionTotalCacheCreationTokens ?? 0) + event.tokens.cacheCreationTokens;
    fields.minionTotalCacheReadTokens =
      (chat.minionTotalCacheReadTokens ?? 0) + event.tokens.cacheReadTokens;
    fields.minionTotalCost = (chat.minionTotalCost ?? 0) + event.tokens.cost;
  }
  return fields;
}
