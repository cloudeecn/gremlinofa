/**
 * Generator-based Agentic Loop
 *
 * A pure async generator that yields events during execution and returns
 * a final result. The consumer handles persistence and UI updates.
 *
 * Design principles:
 * - Chat/Project agnostic: receives flat options, not entities
 * - Generator pattern: yields events instead of callbacks
 * - Single context array: no separate message buffer
 * - Supports suspension: tools can break the loop for external input
 * - Read-only storage access: reads attachments, writes nothing
 */

import {
  extractToolUseBlocks,
  mapStopReason,
  NORMAL_STOP_REASONS,
  shouldPrependPrefill,
} from '../../engine/lib/apiHelpers';
import { calculateCost, isCostUnreliable } from '../../engine/lib/api/modelMetadata';
import {
  modeSupportsAttachments,
  resolveMidLoopUserMessageMode,
} from '../../engine/lib/midLoopUserMessage';
import { coalesceQueuedMessages } from '../../engine/LoopRegistry';
import type { MidLoopQueueBridge } from '../api/baseClient';
import { StreamingContentAssembler } from '../streaming/StreamingContentAssembler';
import { executeClientSideTool, type ClientSideToolRegistry } from '../tools/clientSideTools';
import type { BackendDeps } from '../../engine/backendDeps';
import type { UnifiedStorage } from '../storage/unifiedStorage';
import type {
  APIDefinition,
  APIType,
  CacheDiagnostics,
  GptCacheTtl,
  Message,
  MessageAttachment,
  Model,
  QueuedMessageItem,
  RenderingBlockGroup,
  StreamingGroupsOp,
  ToolContext,
  ToolGroupsDelta,
  ToolOptions,
  ToolResult,
  ToolResultBlock,
  ToolStreamEvent,
  ToolUseBlock,
  ReasoningEffort,
  ReasoningSummary,
  Verbosity,
  TokenTotals,
} from '../../protocol/types';
import { type ToolResultRenderBlock, type ToolUseRenderBlock } from '../../protocol/types/content';
import { isSubscriptionApiDefinition, ownsToolLoop } from '../../protocol/apiDefinition';
import { generateUniqueId } from '../../protocol/idGenerator';
import { sha256Hex } from '../../protocol/sha256Hex';
import { createTokenTotals, addTokens, hasTokenUsage } from '../../engine/lib/tokenTotals';
import type { VfsAdapter } from '../vfs/vfsAdapter';
import { DummyHookRuntime, type HookInput, type HookInputMessage } from './dummyHookRuntime';

// ============================================================================
// Constants
// ============================================================================

const MAX_ITERATIONS = 999;

/** Rounds after deferred return capture before injecting "please stop" messages */
const DEFERRED_SOFT_STOP_ROUNDS = 5;
/** Rounds after deferred return capture before force-stopping the loop */
const DEFERRED_FORCE_STOP_ROUNDS = 10;

/** Maps checkpoint tidy option IDs to tool names */
const TIDY_OPTION_TO_TOOL: Record<string, string> = {
  tidyFilesystem: 'filesystem',
  tidyGrep: 'grep',
  tidyMemory: 'memory',
  tidyJavascript: 'javascript',
  tidyMinion: 'minion',
  tidySketchbook: 'sketchbook',
  tidyCheckpoint: 'checkpoint',
};

/** Legacy option IDs for backward compatibility with persisted toolOptions */
const LEGACY_SWIPE_TO_TIDY: Record<string, string> = {
  swipeFilesystem: 'tidyFilesystem',
  swipeMemory: 'tidyMemory',
  swipeJavascript: 'tidyJavascript',
  swipeMinion: 'tidyMinion',
  swipeSketchbook: 'tidySketchbook',
  swipeCheckpoint: 'tidyCheckpoint',
};

// ============================================================================
// Types
// ============================================================================

/**
 * Flat configuration for the agentic loop.
 * Consumer builds this via buildAgenticLoopOptions() from Chat/Project.
 */
export interface AgenticLoopOptions {
  // API
  apiDef: APIDefinition;
  model: Model;

  // Context IDs (for tools, chatId optional for standalone/sub-agent)
  projectId: string;
  chatId?: string;

  // Identity for the loop run. The backend mints `loopId` when it starts a run
  // (PR 7+); minions and other sub-loops carry the parent's loopId in
  // `parentLoopId` so the LoopRegistry can render parent/child relationships.
  // Both are optional today and only used for threading; the loop body still
  // works correctly when neither is set (e.g. unit tests).
  loopId?: string;
  parentLoopId?: string;
  // Minion nesting depth of this loop run. Top-level chats omit it (treated as
  // 0); minionTool sets it to caller-depth + 1 on the child loop it spawns so
  // the depth cap can be enforced across arbitrarily nested minions.
  minionDepth?: number;
  // Persona set this loop may delegate to (ceiling for its minion calls).
  // Undefined = unrestricted (top-level chat). minionTool narrows it per spawn.
  minionAvailablePersonas?: string[];

  // Stream settings (flattened from Project)
  temperature?: number;
  maxTokens: number;
  systemPrompt?: string;
  preFillResponse?: string;
  webSearchEnabled: boolean;
  enabledTools: string[];
  toolOptions: Record<string, ToolOptions>;
  disableStream: boolean;
  // Use 1h cache TTL on Anthropic cache_control breakpoints (default 5m).
  // Only honored when apiDef.apiType === 'anthropic'.
  useAnthropicOneHourCache?: boolean;
  // Explicit 4-slot prompt-cache breakpoints on GPT (Responses + Chat Completions).
  useGptPromptCacheBreakpoints?: boolean;
  // GPT prompt-cache TTL ('30m' or '12h'; '12h' is Responses API only).
  gptCacheTtl?: GptCacheTtl;
  noLineNumbers?: boolean;
  // Loop-level override for line-number display (positive; true = show).
  // Wins over the project's noLineNumbers; a per-call tool `withLineNumbers`
  // still wins over this. Undefined = defer to noLineNumbers.
  fileLineNumbers?: boolean;
  // Cache-routing key scope. 'project' (default) → hash projectId,
  // 'chat' → hash chatId. Resolved into `cacheRoutingKey` in streamOptions
  // at call time. See `Project.cacheRoutingScope`.
  cacheRoutingScope?: 'project' | 'chat';
  // Effective flex tier flag: project.flexTierEnabled AND
  // apiDef.advancedSettings.flexTierSupported. Gated at buildLoopOptions so
  // downstream consumers (request-body injection, cost multiplier) read a
  // single source of truth.
  flexTierEnabled?: boolean;
  // Thinking nudge text appended to the last user message at send time.
  // Resolved at loop-build time from `apiDef.advancedSettings.nudgeThinking`
  // (→ NUDGE_THINKING_DEFAULT) and overridable by callers like `minionTool`.
  // Undefined or "" means no nudge.
  nudgeThinking?: string;

  // VFS namespace for isolated minion personas
  namespace?: string;

  // VFS adapter factory — creates adapters bound to project+userId for any
  // namespace. Always supplied by `buildLoopOptions` from `BackendDeps`.
  // VFS access lives only in the worker; the agentic loop never builds
  // its own adapter.
  createVfsAdapter: import('../../protocol/types').VfsAdapterFactory;

  // Anthropic reasoning
  enableReasoning: boolean;
  reasoningBudgetTokens: number;
  thinkingKeepTurns?: number;
  // Client-side thinking pruning. When defined and >= 0, strip thinking
  // blocks older than the N-th-from-last user text msg before sending.
  // `buildLoopOptions` only forwards this when the project's
  // `pruneThinkingBeforeApiCall` flag is on (and a value is set); the
  // minion tool can override per call.
  pruneThinkingKeepTurns?: number;
  // Raw boolean mirror of the project/chat `pruneThinkingBeforeApiCall` toggle
  // (used by mid-loop user message mode resolution alongside `thinkingKeepTurns`).
  pruneThinkingBeforeApiCall?: boolean;

  // OpenAI/Responses reasoning
  reasoningEffort?: ReasoningEffort;
  reasoningSummary?: ReasoningSummary;

  // OpenAI response-length control. The clients drop it for models without
  // `supportsVerbosity`, so a project default can't poison a gpt-4.x call.
  verbosity?: Verbosity;

  // Pre-existing tool_use blocks to execute before the first API call
  // (used by resolvePendingToolCalls to delegate tool execution with streaming)
  pendingToolUseBlocks?: ToolUseBlock[];
  // Already-saved messages to inject into context after pending tool results
  // (e.g., a user follow-up message saved by the caller)
  pendingTrailingContext?: Message<unknown>[];

  // How the return tool interacts with the agentic loop:
  // - 'no' / undefined: return breaks the loop immediately
  // - 'auto-ack': return stores result, appends assistant ack message, then breaks the loop
  // - 'free-run': return stores result without breaking the loop (old deferred mode)
  deferReturn?: 'no' | 'auto-ack' | 'free-run';

  // When true, extract tool_use blocks from content even when stopReason !== 'tool_use'.
  // Third-party APIs may return wrong stopReason; this prevents early exit when tools are present.
  fallbackToolExtraction?: boolean;

  // Configurable deferred return wind-down thresholds (free-run only)
  deferredSoftStopRounds?: number;
  deferredForceStopRounds?: number;

  // Configurable return tool messages
  returnAckMessage?: string;
  returnDuplicateMessage?: string;

  // Assistant text appended after auto-ack return (put in model's mouth)
  autoAckMessage?: string;

  // Checkpoint message IDs from previous checkpoints — enables context tidy
  checkpointMessageIds?: string[];

  // Soft stop: checked at tool boundaries, returns soft_stopped when true
  shouldStop?: () => boolean;

  /**
   * Stateless HTTP mid-loop queue consumer. Invoked after tool execution
   * (and after soft-stop/break checks) when the resolved mid-loop mode is
   * supported. Returns a coalesced `Message` (attachments already saved,
   * `injectedMidLoop: true`, NOT yet saved via `storage.saveMessage` since
   * the loop yields `message_created`) or `null` if nothing should be drained.
   */
  consumeMidLoopQueue?: (opts: {
    supportsAttachments: boolean;
  }) => Promise<Message<unknown> | null>;

  /**
   * Builds a coalesced mid-loop user `Message` (`injectedMidLoop: true`,
   * attachments saved) from items already consumed by a managed-loop provider
   * (`claude-agent` `mid_loop_user_consumed`).
   */
  buildCoalescedMidLoopMessage?: (items: QueuedMessageItem[]) => Promise<Message<unknown> | null>;

  /**
   * Managed-loop mid-turn queue bridge forwarded to `StreamOptions` for
   * `claude-agent` `stream-input`.
   */
  midLoopQueue?: MidLoopQueueBridge;

  // DUMMY System: active hook file name (loaded from /hooks/<name>.js on VFS)
  activeHook?: string;

  // Claude Agent SDK — chat-level session state. Threaded through to the
  // API client so the SDK session can be created on first turn, resumed
  // on follow-ups, or rewound via resumeSessionAt when claudeAgentResumeAt
  // is set (UI rollback / minion verifyHook retry).
  claudeAgentSessionId?: string;
  claudeAgentResumeAt?: string;
  /**
   * Resolved by `shouldForkSession`: this send rewinds into a session another
   * record also resumes through, so it must branch instead of truncating in
   * place. Decided engine-side because the client anchors *every* send, which
   * leaves anchor presence unable to tell a rewind from a continuation.
   */
  claudeAgentForkSession?: boolean;

  /** agy — the chat's session id; unset until its first agy turn. */
  agySessionId?: string;
  /** agy — pending fork source, consumed by the first turn that opens a session. */
  agyForkFromSessionId?: string;
  /**
   * agy — where the pending fork branches: after that stamped turn (string),
   * a fresh session (null), or the whole source session (undefined). See
   * `Chat.agyForkFromMessageId`.
   */
  agyForkFromMessageId?: string | null;

  /**
   * Hard-abort signal. When the controlling AbortController fires, the loop
   * unwinds, finalizes any in-flight assembler into a partial assistant
   * message marked `incomplete: true`, and returns `{ status: 'aborted' }`.
   * Required so the contract is unambiguous; tests pass `new AbortController().signal`.
   */
  signal: AbortSignal;

  /**
   * Injected backend dependencies (storage, encryption, api service, tool
   * registry). The agentic loop reads attachments via `deps.storage` and
   * forwards the bundle into `ToolContext` so tools can pull from injection
   * instead of singleton imports. Required because the loop only runs from
   * `ChatRunner`, which always builds a real bundle. Tests construct a stub.
   */
  deps: BackendDeps;
}

/**
 * Events yielded during loop execution.
 */
export type AgenticLoopEvent =
  | { type: 'streaming_start' }
  /** What changed in this iteration's reply since the previous delta; see `StreamingGroupsOp`. */
  | { type: 'streaming_delta'; ops: StreamingGroupsOp[] }
  | { type: 'streaming_end' }
  | { type: 'message_created'; message: Message<unknown> }
  | { type: 'tokens_consumed'; tokens: TokenTotals; isToolCost?: boolean }
  | { type: 'first_chunk' }
  | { type: 'pending_tool_result'; message: Message<unknown> }
  | {
      type: 'tool_block_update';
      toolUseId: string;
      block: Partial<ToolResultRenderBlock>;
    }
  | { type: 'tool_groups_delta'; toolUseId: string; delta: ToolGroupsDelta }
  | { type: 'checkpoint_set'; messageId: string }
  | { type: 'dummy_hook_start'; hookName: string }
  | { type: 'dummy_hook_end'; result: 'passthrough' | 'user_stop' | 'intercepted' }
  | { type: 'active_hook_changed'; hookName: string | null }
  | { type: 'chat_metadata_updated'; name?: string; summary?: string }
  | {
      /**
       * Emitted after each claude-agent API turn. The dispatcher persists
       * `sessionId` onto the Chat/MinionChat row (idempotent), then clears
       * `claudeAgentResumeAt` since the SDK has already consumed it.
       */
      type: 'claude_agent_turn';
      sessionId: string;
    }
  | {
      /**
       * Emitted as soon as an agy turn has opened its session, before any
       * model output, so an aborted first turn still leaves the Chat/MinionChat
       * row pointing at the conversation agy now holds. The dispatcher saves
       * `sessionId` and clears both fork fields.
       */
      type: 'agy_turn';
      sessionId: string;
      /**
       * The `agyForkFromSessionId` this turn consumed, for the dispatcher to
       * retire once the row no longer names it. Absent when no fork was pending.
       */
      consumedForkFromSessionId?: string;
    };

/**
 * Final result returned when loop completes.
 */
export type AgenticLoopResult =
  | {
      status: 'complete';
      messages: Message<unknown>[];
      tokens: TokenTotals;
      hasCoT?: boolean;
      returnValue?: string;
    }
  | {
      status: 'error';
      messages: Message<unknown>[];
      tokens: TokenTotals;
      hasCoT?: boolean;
      error: Error;
    }
  | {
      status: 'max_iterations';
      messages: Message<unknown>[];
      tokens: TokenTotals;
      hasCoT?: boolean;
      returnValue?: string;
    }
  | {
      status: 'soft_stopped';
      stopPoint: 'before_tools' | 'after_tools';
      messages: Message<unknown>[];
      tokens: TokenTotals;
      hasCoT?: boolean;
      returnValue?: string;
    }
  | {
      status: 'aborted';
      messages: Message<unknown>[];
      tokens: TokenTotals;
      hasCoT?: boolean;
    };

// Re-export for backward compatibility
export { createTokenTotals, addTokens } from '../../engine/lib/tokenTotals';
export type { TokenTotals } from '../../protocol/types/content';

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Derive the set of tool names to tidy from checkpoint tool options.
 * Options default to true (tidy enabled) when not explicitly set.
 * Also checks legacy swipe* keys for backward compatibility with persisted data.
 */
function deriveTidyToolNames(toolOptions: Record<string, ToolOptions>): Set<string> | undefined {
  const checkpointOpts = toolOptions.checkpoint;
  if (!checkpointOpts) return undefined;

  const names = new Set<string>();
  for (const [optId, toolName] of Object.entries(TIDY_OPTION_TO_TOOL)) {
    // Check new tidy* key first, then fall back to legacy swipe* key
    const legacyKey = Object.entries(LEGACY_SWIPE_TO_TIDY).find(([, v]) => v === optId)?.[0];
    const enabled =
      checkpointOpts[optId] !== false && (legacyKey ? checkpointOpts[legacyKey] !== false : true);
    if (enabled) names.add(toolName);
  }
  return names.size > 0 ? names : undefined;
}

/**
 * Merge tool_use input from fullContent into renderingContent.
 * Fixes streaming providers (like OpenRouter) that don't stream tool arguments.
 */
function mergeToolUseInputFromFullContent(
  groups: RenderingBlockGroup[],
  fullContent: unknown,
  apiType: APIType
): void {
  const toolUseBlocks = extractToolUseBlocks(apiType, fullContent);
  if (toolUseBlocks.length === 0) return;

  const inputMap = new Map<string, Record<string, unknown>>();
  for (const toolBlock of toolUseBlocks) {
    inputMap.set(toolBlock.id, toolBlock.input);
  }

  const existingIds = new Set<string>();
  for (const group of groups) {
    for (const block of group.blocks) {
      if (block.type === 'tool_use') {
        const toolUseBlock = block as ToolUseRenderBlock;
        existingIds.add(toolUseBlock.id);
        const correctInput = inputMap.get(toolUseBlock.id);
        if (correctInput && Object.keys(toolUseBlock.input).length === 0) {
          toolUseBlock.input = correctInput;
        }
      }
    }
  }

  // Recover tool_use blocks that the streaming assembler missed entirely
  for (const toolBlock of toolUseBlocks) {
    if (!existingIds.has(toolBlock.id)) {
      const newBlock: ToolUseRenderBlock = {
        type: 'tool_use',
        id: toolBlock.id,
        name: toolBlock.name,
        input: toolBlock.input,
      };
      const lastGroup = groups[groups.length - 1];
      if (lastGroup?.category === 'backstage') {
        lastGroup.blocks.push(newBlock);
      } else {
        groups.push({ category: 'backstage', blocks: [newBlock] });
      }
    }
  }
}

/**
 * Populate rendered fields on tool blocks for display persistence. The
 * `registry` parameter is optional so callers without a tool registry
 * (e.g. the abort path's partial-message synthesizer if invoked from a
 * test fixture) get the icon/text fallbacks instead of crashing on a
 * missing registry — same shape `createToolResultRenderBlock` follows.
 */
function populateToolRenderFields(
  groups: RenderingBlockGroup[],
  registry?: ClientSideToolRegistry
): void {
  for (const group of groups) {
    for (const block of group.blocks) {
      if (block.type === 'tool_use') {
        const toolUseBlock = block as ToolUseRenderBlock;
        const tool = registry?.get(toolUseBlock.name);
        if (tool) {
          const hasInput = Object.keys(toolUseBlock.input).length > 0;
          toolUseBlock.icon = tool.iconInput ?? '🔧';
          toolUseBlock.renderedInput = hasInput
            ? (tool.renderInput?.(toolUseBlock.input) ??
              JSON.stringify(toolUseBlock.input, null, 2))
            : '';
        }
      }
    }
  }
}

// ============================================================================
// DUMMY System Types & Helpers
// ============================================================================

/**
 * Return type for DUMMY System hook functions.
 * - undefined: pass through to model API
 * - 'user': stop the loop, hand control to user
 * - object: synthetic assistant response
 */
export type DummyHookResult =
  | undefined
  | 'user'
  | {
      text: string;
      toolCalls?: { id?: string; name: string; input: Record<string, unknown> }[];
      brief?: string;
    };

/**
 * Build a synthetic assistant message for DUMMY System hook interceptions.
 * Uses 'ds01-dummy-system' modelFamily so API clients reconstruct via toolCalls/toolResults.
 */
function buildDummyAssistantMessage(
  text: string,
  toolCalls: { id?: string; name: string; input: Record<string, unknown> }[] | undefined,
  brief: string | undefined,
  registry: ClientSideToolRegistry | undefined
): Message<unknown> {
  // Generate IDs for tool calls missing them
  const resolvedToolCalls: ToolUseBlock[] | undefined = toolCalls?.map(tc => ({
    type: 'tool_use' as const,
    id: tc.id || generateUniqueId('toolu'),
    name: tc.name,
    input: tc.input,
  }));

  // Build rendering content
  const renderingContent: RenderingBlockGroup[] = [];
  if (text.trim()) {
    renderingContent.push({
      category: 'text',
      blocks: [{ type: 'text', text }],
    });
  }
  if (resolvedToolCalls?.length) {
    const toolUseRenderBlocks: ToolUseRenderBlock[] = resolvedToolCalls.map(tc => ({
      type: 'tool_use' as const,
      id: tc.id,
      name: tc.name,
      input: tc.input,
    }));
    renderingContent.push({
      category: 'backstage',
      blocks: toolUseRenderBlocks,
    });
  }

  populateToolRenderFields(renderingContent, registry);

  return {
    id: generateUniqueId('msg_assistant'),
    role: 'assistant',
    content: {
      type: 'text',
      content: text,
      modelFamily: 'ds01-dummy-system',
      fullContent: undefined,
      toolCalls: resolvedToolCalls,
      renderingContent,
      stopReason: resolvedToolCalls?.length ? 'tool_use' : 'end_turn',
    },
    timestamp: new Date(),
    metadata: {
      model: 'DUMMY',
      inputTokens: 0,
      outputTokens: 0,
      messageCost: 0,
      contextWindow: 0,
      contextWindowUsage: 0,
      dummyBrief: brief ?? 'intercepted',
    } as Record<string, unknown>,
  };
}

/**
 * Create a tool_result render block with pre-rendered display fields.
 * Optionally accepts renderingGroups from tool's internal work. The
 * `registry` parameter is optional so the frontend's `useChat` cancel
 * path can build error blocks without a worker round-trip — when no
 * registry is supplied the icon defaults to ❌/✅ and `renderedContent`
 * passes through unchanged, which is the right shape for an error.
 */
function createToolResultRenderBlock(
  toolUseId: string,
  toolName: string,
  content: string,
  isError?: boolean,
  renderingGroups?: RenderingBlockGroup[],
  tokenTotals?: TokenTotals,
  registry?: ClientSideToolRegistry
): ToolResultRenderBlock {
  const tool = registry?.get(toolName);
  return {
    type: 'tool_result',
    tool_use_id: toolUseId,
    content,
    is_error: isError,
    name: toolName,
    icon: isError ? '❌' : (tool?.iconOutput ?? '✅'),
    renderedContent: tool?.renderOutput?.(content, isError) ?? content,
    renderingGroups,
    tokenTotals,
  };
}

/**
 * Extract model-agnostic hook input from the last message in the context.
 */
function extractHookInput(msg: Message<unknown>): HookInput {
  const hookInput: HookInput = {};

  if (msg.content.content?.trim()) {
    hookInput.text = msg.content.content;
  }

  if (msg.content.toolResults?.length) {
    hookInput.toolResults = msg.content.toolResults.map(tr => {
      // Resolve tool name from renderingContent if available
      const name =
        (
          msg.content.renderingContent
            ?.flatMap(g => g.blocks)
            .find(
              b =>
                b.type === 'tool_result' &&
                (b as ToolResultRenderBlock).tool_use_id === tr.tool_use_id
            ) as ToolResultRenderBlock | undefined
        )?.name ?? 'unknown';
      return {
        tool_use_id: tr.tool_use_id,
        name,
        content: tr.content,
        is_error: tr.is_error,
      };
    });
  }

  return hookInput;
}

/**
 * Build condensed history from the last N messages (excluding the final one,
 * which is already represented in hookInput's text/toolResults fields).
 */
export function extractHookHistory(
  messages: Message<unknown>[],
  depth: number
): HookInputMessage[] {
  if (depth <= 0) return [];
  const startIdx = Math.max(0, messages.length - 1 - depth);
  const slice = messages.slice(startIdx, messages.length - 1);
  return slice.map(msg => {
    const entry: HookInputMessage = { id: msg.id, role: msg.role };
    if (msg.content.content?.trim()) entry.text = msg.content.content;
    if (msg.content.toolCalls?.length) {
      entry.toolCalls = msg.content.toolCalls.map(tc => ({
        id: tc.id,
        name: tc.name,
        input: tc.input,
      }));
    }
    if (msg.content.toolResults?.length) {
      entry.toolResults = msg.content.toolResults.map(tr => {
        const name =
          (
            msg.content.renderingContent
              ?.flatMap(g => g.blocks)
              .find(
                b =>
                  b.type === 'tool_result' &&
                  (b as ToolResultRenderBlock).tool_use_id === tr.tool_use_id
              ) as ToolResultRenderBlock | undefined
          )?.name ?? 'unknown';
        return {
          tool_use_id: tr.tool_use_id,
          name,
          content: tr.content,
          ...(tr.is_error ? { is_error: true } : {}),
        };
      });
    }
    return entry;
  });
}

/**
 * Load attachments for all user messages and handle missing attachment notes.
 */
async function loadAttachmentsForMessages(
  messages: Message<unknown>[],
  storage: UnifiedStorage
): Promise<(Message<unknown> & { attachments?: MessageAttachment[] })[]> {
  return Promise.all(
    messages.map(async msg => {
      if (
        msg.role === 'user' &&
        (msg.content.attachmentIds?.length || msg.content.originalAttachmentCount)
      ) {
        const attachments = await storage.getAttachments(msg.id);
        const loadedIds = new Set(attachments.map(att => att.id));

        const originalCount =
          msg.content.originalAttachmentCount ?? msg.content.attachmentIds?.length ?? 0;
        const currentCount = attachments.length;
        const missingCount = originalCount - currentCount;

        if (missingCount > 0) {
          const systemNote = `<system-note>${missingCount} attachment(s) removed to save space.</system-note>\n\n`;
          return {
            ...msg,
            content: {
              ...msg.content,
              content: systemNote + msg.content.content,
              attachmentIds: (msg.content.attachmentIds ?? []).filter(id => loadedIds.has(id)),
            },
            attachments,
          };
        }

        return { ...msg, attachments };
      }
      return msg;
    })
  );
}

/**
 * Extract tokens from stream result and calculate cost.
 */
function extractIterationTokens(
  result: {
    inputTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
    cacheCreationTokens?: number;
    cacheReadTokens?: number;
    webSearchCount?: number;
    tierPromptTokens?: number;
  },
  model: Model,
  cacheTtl?: '5m' | '1h',
  tierMultiplier: number = 1.0
): TokenTotals {
  const inputTokens = result.inputTokens ?? 0;
  const outputTokens = result.outputTokens ?? 0;
  const reasoningTokens = result.reasoningTokens ?? 0;
  const cacheCreationTokens = result.cacheCreationTokens ?? 0;
  const cacheReadTokens = result.cacheReadTokens ?? 0;
  const webSearchCount = result.webSearchCount ?? 0;

  const cost = calculateCost(
    model,
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheCreationTokens,
    cacheReadTokens,
    webSearchCount,
    cacheTtl,
    tierMultiplier,
    result.tierPromptTokens
  );

  const costUnreliable = isCostUnreliable(
    model,
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheCreationTokens,
    cacheReadTokens,
    webSearchCount
  );

  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheCreationTokens,
    cacheReadTokens,
    webSearchCount,
    cost,
    costUnreliable,
  };
}

/**
 * Build assistant message from stream result.
 */
function buildAssistantMessage(
  result: {
    textContent: string;
    fullContent: unknown;
    stopReason?: string;
    servedModel?: string;
    providerResponseId?: string;
    cacheDiagnostics?: CacheDiagnostics;
    error?: { message: string; status?: number; stack?: string };
    providerExtra?: Record<string, unknown>;
    contextWindowUsage?: number;
  },
  assembler: StreamingContentAssembler,
  apiType: APIType,
  modelId: string,
  iterTokens: TokenTotals,
  registry: ClientSideToolRegistry | undefined
): Message<unknown> {
  const providerUuid =
    typeof result.providerExtra?.claudeAgentMessageUuid === 'string'
      ? (result.providerExtra.claudeAgentMessageUuid as string)
      : undefined;
  const providerSessionId =
    typeof result.providerExtra?.claudeAgentSessionId === 'string'
      ? (result.providerExtra.claudeAgentSessionId as string)
      : undefined;
  const { renderingContent, stopReason } = result.error
    ? {
        renderingContent: assembler.finalizeWithError(result.error),
        stopReason: 'error' as const,
      }
    : {
        renderingContent: assembler.finalize(),
        stopReason: mapStopReason(apiType, result.stopReason ?? null),
      };
  // An agy anchor must name a turn agy kept. agy drops a cancelled reply, and
  // a failed turn is never a rewind anchor, so neither carries the id even if
  // the client reported one.
  const reportedAgyMessageId = result.providerExtra?.agyMessageId;
  const agyMessageId =
    typeof reportedAgyMessageId === 'string' &&
    !result.error &&
    stopReason !== 'cancelled' &&
    stopReason !== 'aborted'
      ? reportedAgyMessageId
      : undefined;

  // Merge tool inputs and populate render fields
  if (!result.error) {
    mergeToolUseInputFromFullContent(renderingContent, result.fullContent, apiType);
  }
  populateToolRenderFields(renderingContent, registry);

  // Context fill: iterTokens is billing usage, which equals the context fill
  // only when the whole result was one API call. Providers whose result spans
  // multiple calls (claude-agent) report a last-call snapshot instead — summing
  // their billing usage would count the prefix once per call.
  const contextWindowUsage =
    result.contextWindowUsage ??
    iterTokens.inputTokens +
      iterTokens.outputTokens +
      iterTokens.cacheCreationTokens +
      iterTokens.cacheReadTokens;

  // Extract model-agnostic tool_use blocks for cross-model reconstruction
  const extractedToolCalls = extractToolUseBlocks(apiType, result.fullContent);

  return {
    id: generateUniqueId('msg_assistant'),
    role: 'assistant',
    content: {
      type: 'text',
      content: result.textContent,
      modelFamily: apiType,
      fullContent: result.fullContent,
      toolCalls: extractedToolCalls.length > 0 ? extractedToolCalls : undefined,
      renderingContent,
      stopReason,
    },
    timestamp: new Date(),
    metadata: {
      model: modelId,
      servedModel: result.servedModel,
      inputTokens: iterTokens.inputTokens,
      outputTokens: iterTokens.outputTokens,
      reasoningTokens: iterTokens.reasoningTokens > 0 ? iterTokens.reasoningTokens : undefined,
      cacheCreationTokens: iterTokens.cacheCreationTokens,
      cacheReadTokens: iterTokens.cacheReadTokens,
      webSearchCount: iterTokens.webSearchCount > 0 ? iterTokens.webSearchCount : undefined,
      messageCost: iterTokens.cost,
      contextWindow: 0, // Consumer should fill from model
      contextWindowUsage,
      costUnreliable: iterTokens.costUnreliable || undefined,
      ...(providerUuid ? { claudeAgentMessageUuid: providerUuid } : {}),
      ...(providerUuid && providerSessionId ? { claudeAgentSessionId: providerSessionId } : {}),
      ...(agyMessageId ? { agyMessageId } : {}),
      ...(result.providerResponseId ? { providerResponseId: result.providerResponseId } : {}),
      ...(result.cacheDiagnostics ? { cacheDiagnostics: result.cacheDiagnostics } : {}),
    },
  };
}

/**
 * Build tool result message from executed tools.
 */
function buildToolResultMessage(
  apiType: APIType,
  toolResults: ToolResultBlock[],
  toolResultRenderBlocks: ToolResultRenderBlock[]
): Message<unknown> {
  const toolResultMessage: Message<unknown> = {
    id: generateUniqueId('msg_user'),
    role: 'user',
    content: {
      type: 'text',
      content: '',
      modelFamily: apiType,
    },
    timestamp: new Date(),
  };

  toolResultMessage.content.toolResults = toolResults;

  toolResultMessage.content.renderingContent = [
    { category: 'backstage' as const, blocks: toolResultRenderBlocks },
  ];

  return toolResultMessage;
}

// ============================================================================
// Tool Execution Helper
// ============================================================================

interface ActiveToolGen {
  toolUse: ToolUseBlock;
  gen: AsyncGenerator<ToolStreamEvent, ToolResult, void>;
  pendingNext: Promise<{ index: number; result: IteratorResult<ToolStreamEvent, ToolResult> }>;
  done: boolean;
  index: number;
}

/**
 * Error-safe wrapper for generator .next().
 * Converts thrown errors into a done result with isError ToolResult.
 */
function safeGenNext(
  ag: ActiveToolGen
): Promise<{ index: number; result: IteratorResult<ToolStreamEvent, ToolResult> }> {
  return ag.gen.next().then(
    result => ({ index: ag.index, result }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[agenticLoopGen] Tool generator threw:', ag.toolUse.name, message);
      return {
        index: ag.index,
        result: {
          done: true as const,
          value: { content: `Tool execution failed: ${message}`, isError: true },
        },
      };
    }
  );
}

/**
 * Like safeGenNext, but waits `delayMs` before kicking off the generator. Used
 * to stagger parallel launches within a throttle group without blocking the
 * kick-off of other groups.
 */
function delayedGenNext(
  ag: ActiveToolGen,
  delayMs: number
): Promise<{ index: number; result: IteratorResult<ToolStreamEvent, ToolResult> }> {
  return new Promise(resolve => setTimeout(resolve, delayMs)).then(() => safeGenNext(ag));
}

/** Result from executeToolsParallel for a single tool */
interface ParallelToolResult {
  toolResult: ToolResultBlock;
  renderBlock: ToolResultRenderBlock;
}

/**
 * Execute a subset of tool_use blocks in parallel with streaming support.
 * Yields running/streaming/complete block updates.
 * Returns results indexed by position in the input array, plus any breakLoop.
 */
async function* executeToolsParallel(
  blocks: ToolUseBlock[],
  enabledTools: string[],
  toolOptions: Record<string, ToolOptions>,
  toolContext: ToolContext
): AsyncGenerator<
  AgenticLoopEvent,
  {
    results: ParallelToolResult[];
    breakLoop?: { returnValue?: string };
    checkpoint?: boolean;
    activeHook?: string | null;
    chatMetadata?: { name?: string; summary?: string };
  },
  void
> {
  const activeGens: ActiveToolGen[] = blocks.map((toolUse, index) => {
    console.debug('[agenticLoopGen] Starting tool:', toolUse.name, 'id:', toolUse.id);
    const gen = executeClientSideTool(
      toolUse.name,
      toolUse.input,
      enabledTools,
      toolOptions,
      toolContext
    );
    return { toolUse, gen, pendingNext: null!, done: false, index };
  });

  // Mark all tools as running upfront
  for (const ag of activeGens) {
    yield {
      type: 'tool_block_update',
      toolUseId: ag.toolUse.id,
      block: { status: 'running' as const },
    };
  }

  // Kick off first .next() for each generator. Tools with parallelThrottleMs are
  // staggered per throttle group (default: tool name): the Nth launch in a group
  // is delayed by N*throttleMs. Groups run on independent timelines, so a delayed
  // group never holds back launches in another group (e.g. minions on different
  // API definitions all start at t≈0; same-definition minions space out).
  const groupCount = new Map<string, number>();
  for (const ag of activeGens) {
    const tool = toolContext.toolRegistry.get(ag.toolUse.name);
    const throttleMs = tool?.parallelThrottleMs;
    if (tool && throttleMs) {
      const group = tool.getParallelThrottleGroup
        ? await tool.getParallelThrottleGroup(
            ag.toolUse.input,
            toolOptions[ag.toolUse.name],
            toolContext
          )
        : ag.toolUse.name;
      const count = groupCount.get(group) ?? 0;
      groupCount.set(group, count + 1);
      const delay = count * throttleMs;
      if (delay > 0) {
        console.debug(
          '[agenticLoopGen] Throttling',
          ag.toolUse.name,
          'group',
          group,
          'launch by',
          delay,
          'ms'
        );
        ag.pendingNext = delayedGenNext(ag, delay);
        continue;
      }
    }
    ag.pendingNext = safeGenNext(ag);
  }

  const results: (ParallelToolResult | null)[] = new Array(blocks.length).fill(null);
  let breakLoop: { returnValue?: string } | undefined;
  let checkpointSet = false;
  let activeHookChanged: string | null | undefined;
  let chatMetadata: { name?: string; summary?: string } | undefined;

  // Race loop: process events from whichever generator resolves first
  while (activeGens.some(ag => !ag.done)) {
    const activePending = activeGens.filter(ag => !ag.done).map(ag => ag.pendingNext);
    const resolved = await Promise.race(activePending);
    const ag = activeGens[resolved.index];

    if (resolved.result.done) {
      ag.done = true;
      const toolResult = resolved.result.value;

      if (toolResult.breakLoop && !breakLoop) {
        breakLoop = toolResult.breakLoop;
      }
      if (toolResult.checkpoint) checkpointSet = true;
      if (toolResult.activeHook !== undefined) activeHookChanged = toolResult.activeHook;
      if (toolResult.chatMetadata) {
        chatMetadata = { ...chatMetadata, ...toolResult.chatMetadata };
      }

      const renderBlock = createToolResultRenderBlock(
        ag.toolUse.id,
        ag.toolUse.name,
        toolResult.content,
        toolResult.isError,
        toolResult.renderingGroups,
        toolResult.tokenTotals,
        toolContext.toolRegistry
      );
      renderBlock.status = toolResult.isError ? 'error' : 'complete';

      results[ag.index] = {
        toolResult: {
          type: 'tool_result',
          tool_use_id: ag.toolUse.id,
          name: ag.toolUse.name,
          content: toolResult.content,
          is_error: toolResult.isError,
        },
        renderBlock,
      };

      yield {
        type: 'tool_block_update',
        toolUseId: ag.toolUse.id,
        block: renderBlock,
      };
    } else {
      // `groups_delta` is the only `ToolStreamEvent` (minion streaming).
      // LoopRegistry consumes the forwarded event server-side to maintain a
      // per-tool-call `groupsState` cache that `attachChat` replays as a
      // single `tool_groups_snapshot`. The placeholder message's
      // `renderingContent` is populated client-side from these deltas. A new
      // variant without `delta` fails to compile here instead of being
      // silently dropped.
      const { delta } = resolved.result.value;
      yield { type: 'tool_groups_delta', toolUseId: ag.toolUse.id, delta };
      ag.pendingNext = safeGenNext(ag);
    }
  }

  return {
    results: results.filter((r): r is ParallelToolResult => r !== null),
    breakLoop,
    checkpoint: checkpointSet || undefined,
    activeHook: activeHookChanged,
    chatMetadata,
  };
}

/**
 * Execute tool_use blocks with phased execution and return-tool error handling.
 *
 * Phases:
 * 1. If `return` appears alongside other tools, produce an error result for it
 *    and execute the remaining tools normally (loop continues).
 * 2. Simple tools (no `complex` flag) run first.
 * 3. Complex tools (e.g., minion) run after simple tools complete.
 *
 * Yields pending/running/complete events and pushes the final tool result message to `messages`.
 * Returns breakLoop info if a return tool was invoked solo, undefined otherwise.
 */
async function* executeToolUseBlocks(
  toolUseBlocks: ToolUseBlock[],
  apiType: APIType,
  enabledTools: string[],
  toolOptions: Record<string, ToolOptions>,
  toolContext: ToolContext,
  messages: Message<unknown>[],
  totals: TokenTotals,
  deferReturn?: 'no' | 'auto-ack' | 'free-run',
  hasStoredReturn?: boolean,
  returnAckMessage?: string,
  returnDuplicateMessage?: string,
  autoAckMessage?: string
): AsyncGenerator<
  AgenticLoopEvent,
  | { breakLoop: { returnValue?: string } }
  | { deferredReturn: string }
  | { checkpoint: true }
  | { activeHook: string | null }
  | undefined,
  void
> {
  console.debug('[agenticLoopGen] Executing', toolUseBlocks.length, 'tool(s)');

  // --- Return tool handling ---
  // If return is the ONLY tool, execute it directly (preserves breakLoop behavior).
  const returnToolIndex = toolUseBlocks.findIndex(b => b.name === 'return');
  if (returnToolIndex !== -1 && toolUseBlocks.length === 1) {
    const returnBlock = toolUseBlocks[0];

    // Reject duplicate deferred/auto-ack return calls without executing the tool
    if ((deferReturn === 'auto-ack' || deferReturn === 'free-run') && hasStoredReturn) {
      const errorContent =
        returnDuplicateMessage ??
        'The previous return has been recorded already. Please stop and user will call back.';
      const renderBlock = createToolResultRenderBlock(
        returnBlock.id,
        returnBlock.name,
        errorContent,
        true,
        undefined,
        undefined,
        toolContext.toolRegistry
      );
      renderBlock.status = 'error';

      const toolResultBlocks: ToolResultBlock[] = [
        {
          type: 'tool_result',
          tool_use_id: returnBlock.id,
          name: returnBlock.name,
          content: errorContent,
          is_error: true,
        },
      ];
      const toolResultMsg = buildToolResultMessage(apiType, toolResultBlocks, [renderBlock]);
      messages.push(toolResultMsg);
      yield { type: 'message_created', message: toolResultMsg };

      return undefined;
    }

    const gen = executeClientSideTool(
      returnBlock.name,
      returnBlock.input,
      enabledTools,
      toolOptions,
      toolContext
    );
    let iterResult = await gen.next();
    while (!iterResult.done) iterResult = await gen.next();
    const toolResult = iterResult.value;

    if (deferReturn === 'auto-ack' || deferReturn === 'free-run') {
      const returnValue = toolResult.breakLoop?.returnValue ?? toolResult.content;
      const storedContent = returnAckMessage ?? 'Recorded. Stop and user will call you back.';

      const renderBlock = createToolResultRenderBlock(
        returnBlock.id,
        returnBlock.name,
        storedContent,
        false,
        undefined,
        undefined,
        toolContext.toolRegistry
      );
      renderBlock.status = 'complete';

      const toolResultBlocks: ToolResultBlock[] = [
        {
          type: 'tool_result',
          tool_use_id: returnBlock.id,
          name: returnBlock.name,
          content: storedContent,
        },
      ];

      const toolResultMsg = buildToolResultMessage(apiType, toolResultBlocks, [renderBlock]);
      messages.push(toolResultMsg);
      yield { type: 'message_created', message: toolResultMsg };

      if (deferReturn === 'auto-ack') {
        // Auto-ack: append synthetic assistant message, then break
        const ackText = autoAckMessage || 'Will do.';
        const assistantMsg: Message<unknown> = {
          id: generateUniqueId('msg_assistant'),
          role: 'assistant',
          content: {
            type: 'text',
            content: ackText,
            modelFamily: apiType,
            fullContent: undefined,
            renderingContent: [{ category: 'text', blocks: [{ type: 'text', text: ackText }] }],
          },
          timestamp: new Date(),
        };
        messages.push(assistantMsg);
        yield { type: 'message_created', message: assistantMsg };
        return { breakLoop: { returnValue } };
      }

      // Free-run: store value, continue loop
      return { deferredReturn: returnValue };
    }

    return { breakLoop: toolResult.breakLoop ?? { returnValue: toolResult.content } };
  }

  // Separate return tool from executable tools
  let returnPreResult: ParallelToolResult | undefined;
  let deferredReturnValue: string | undefined;
  let executableBlocks = toolUseBlocks;

  if (returnToolIndex !== -1) {
    const returnBlock = toolUseBlocks[returnToolIndex];
    executableBlocks = toolUseBlocks.filter((_, i) => i !== returnToolIndex);

    if (deferReturn === 'auto-ack' || deferReturn === 'free-run') {
      if (hasStoredReturn) {
        // Duplicate deferred/auto-ack — error (same as solo duplicate above)
        console.debug('[agenticLoopGen] Duplicate deferred return in parallel — error');
        const errorContent =
          returnDuplicateMessage ??
          'The previous return has been recorded already. Please stop and user will call back.';
        const renderBlock = createToolResultRenderBlock(
          returnBlock.id,
          returnBlock.name,
          errorContent,
          true,
          undefined,
          undefined,
          toolContext.toolRegistry
        );
        renderBlock.status = 'error';
        returnPreResult = {
          toolResult: {
            type: 'tool_result',
            tool_use_id: returnBlock.id,
            name: returnBlock.name,
            content: errorContent,
            is_error: true,
          },
          renderBlock,
        };
      } else {
        // Execute return tool directly, store value
        console.debug('[agenticLoopGen] Deferred return in parallel — executing and storing');
        const gen = executeClientSideTool(
          returnBlock.name,
          returnBlock.input,
          enabledTools,
          toolOptions,
          toolContext
        );
        let iterResult = await gen.next();
        while (!iterResult.done) iterResult = await gen.next();
        const toolResult = iterResult.value;
        deferredReturnValue = toolResult.breakLoop?.returnValue ?? toolResult.content;

        const storedContent = returnAckMessage ?? 'Recorded. Stop and user will call you back.';
        const renderBlock = createToolResultRenderBlock(
          returnBlock.id,
          returnBlock.name,
          storedContent,
          false,
          undefined,
          undefined,
          toolContext.toolRegistry
        );
        renderBlock.status = 'complete';
        returnPreResult = {
          toolResult: {
            type: 'tool_result',
            tool_use_id: returnBlock.id,
            name: returnBlock.name,
            content: storedContent,
          },
          renderBlock,
        };
      }
    } else {
      // Non-deferred parallel — ERROR
      console.debug('[agenticLoopGen] Return tool in parallel batch — sending error result');
      const errorContent =
        'ERROR: return cannot be called in parallel with other tools. Please try again with return as the only tool call.';
      const renderBlock = createToolResultRenderBlock(
        returnBlock.id,
        returnBlock.name,
        errorContent,
        true,
        undefined,
        undefined,
        toolContext.toolRegistry
      );
      renderBlock.status = 'error';
      returnPreResult = {
        toolResult: {
          type: 'tool_result',
          tool_use_id: returnBlock.id,
          name: returnBlock.name,
          content: errorContent,
          is_error: true,
        },
        renderBlock,
      };
    }
  }

  // --- Classify into simple vs complex ---
  const simpleBlocks: ToolUseBlock[] = [];
  const complexBlocks: ToolUseBlock[] = [];
  for (const block of executableBlocks) {
    if (toolContext.toolRegistry.get(block.name)?.complex) {
      complexBlocks.push(block);
    } else {
      simpleBlocks.push(block);
    }
  }

  if (complexBlocks.length > 0 && simpleBlocks.length > 0) {
    console.debug(
      '[agenticLoopGen] Phased execution:',
      simpleBlocks.length,
      'simple,',
      complexBlocks.length,
      'complex'
    );
  }

  // --- Create pending blocks for ALL tools (in original order) ---
  const pendingRenderBlocks: ToolResultRenderBlock[] = toolUseBlocks.map(toolUse => ({
    type: 'tool_result' as const,
    tool_use_id: toolUse.id,
    name: toolUse.name,
    content: '',
    status: 'pending' as const,
    icon: toolContext.toolRegistry.get(toolUse.name)?.iconOutput ?? '⏳',
  }));

  const pendingToolResults: ToolResultBlock[] = toolUseBlocks.map(toolUse => ({
    type: 'tool_result' as const,
    tool_use_id: toolUse.id,
    name: toolUse.name,
    content: '',
  }));
  const pendingMsg = buildToolResultMessage(apiType, pendingToolResults, pendingRenderBlocks);
  yield { type: 'pending_tool_result', message: pendingMsg };

  // --- Yield return pre-result block update immediately ---
  if (returnPreResult) {
    yield {
      type: 'tool_block_update',
      toolUseId: returnPreResult.renderBlock.tool_use_id,
      block: returnPreResult.renderBlock,
    };
  }

  // --- Collect results keyed by tool_use_id for final merge ---
  const resultMap = new Map<string, ParallelToolResult>();
  if (returnPreResult) {
    resultMap.set(returnPreResult.toolResult.tool_use_id, returnPreResult);
  }

  let breakLoopResult: { returnValue?: string } | undefined;
  let checkpointSet = false;
  let activeHookChanged: string | null | undefined;
  let chatMetadata: { name?: string; summary?: string } | undefined;

  // --- Phase 1: simple tools ---
  if (simpleBlocks.length > 0) {
    const phase1 = yield* executeToolsParallel(
      simpleBlocks,
      enabledTools,
      toolOptions,
      toolContext
    );
    for (const r of phase1.results) {
      resultMap.set(r.toolResult.tool_use_id, r);
    }
    if (phase1.breakLoop) {
      breakLoopResult = phase1.breakLoop;
    }
    if (phase1.checkpoint) checkpointSet = true;
    if (phase1.activeHook !== undefined) activeHookChanged = phase1.activeHook;
    if (phase1.chatMetadata) chatMetadata = { ...chatMetadata, ...phase1.chatMetadata };
  }

  // --- Phase 2: complex tools (skip if phase 1 triggered breakLoop) ---
  if (complexBlocks.length > 0 && !breakLoopResult) {
    const phase2 = yield* executeToolsParallel(
      complexBlocks,
      enabledTools,
      toolOptions,
      toolContext
    );
    for (const r of phase2.results) {
      resultMap.set(r.toolResult.tool_use_id, r);
    }
    if (phase2.breakLoop) {
      breakLoopResult = phase2.breakLoop;
    }
    if (phase2.checkpoint) checkpointSet = true;
    if (phase2.activeHook !== undefined) activeHookChanged = phase2.activeHook;
    if (phase2.chatMetadata) chatMetadata = { ...chatMetadata, ...phase2.chatMetadata };
  }

  if (breakLoopResult) {
    return { breakLoop: breakLoopResult };
  }

  if (checkpointSet) {
    // Don't return immediately — fall through to build the tool result message,
    // then signal checkpoint to the main loop
  }

  // --- Merge results in original tool order ---
  const finalToolResults: ToolResultBlock[] = [];
  const finalRenderBlocks: ToolResultRenderBlock[] = [];
  for (const block of toolUseBlocks) {
    const entry = resultMap.get(block.id);
    if (entry) {
      finalToolResults.push(entry.toolResult);
      finalRenderBlocks.push(entry.renderBlock);
    }
  }

  // Accumulate tool-incurred costs (e.g., minion sub-agent API calls)
  const toolTotals = createTokenTotals();
  for (const rb of finalRenderBlocks) {
    if (rb.tokenTotals) {
      addTokens(toolTotals, rb.tokenTotals);
    }
  }

  // Build final tool result message and yield as message_created
  // (consumer replaces the pending message with this — same ID ensures correct replacement)
  const toolResultMsg = buildToolResultMessage(apiType, finalToolResults, finalRenderBlocks);
  toolResultMsg.id = pendingMsg.id;

  // If tools incurred costs, attach metadata and propagate to loop totals
  if (hasTokenUsage(toolTotals)) {
    toolResultMsg.metadata = {
      inputTokens: toolTotals.inputTokens,
      outputTokens: toolTotals.outputTokens,
      reasoningTokens: toolTotals.reasoningTokens > 0 ? toolTotals.reasoningTokens : undefined,
      cacheCreationTokens: toolTotals.cacheCreationTokens,
      cacheReadTokens: toolTotals.cacheReadTokens,
      messageCost: toolTotals.cost,
      costUnreliable: toolTotals.costUnreliable || undefined,
    };
    addTokens(totals, toolTotals);
    yield { type: 'tokens_consumed', tokens: toolTotals, isToolCost: true };
  }

  messages.push(toolResultMsg);
  yield { type: 'message_created', message: toolResultMsg };

  // Yield chat metadata update event (passive — doesn't affect loop control)
  if (chatMetadata) {
    yield { type: 'chat_metadata_updated', ...chatMetadata };
  }

  if (checkpointSet) {
    return { checkpoint: true };
  }

  if (activeHookChanged !== undefined) {
    return { activeHook: activeHookChanged };
  }

  if (deferredReturnValue !== undefined) {
    if (deferReturn === 'auto-ack') {
      // Auto-ack parallel: append synthetic assistant message, then break
      const ackText = autoAckMessage || 'Will do.';
      const assistantMsg: Message<unknown> = {
        id: generateUniqueId('msg_assistant'),
        role: 'assistant',
        content: {
          type: 'text',
          content: ackText,
          modelFamily: apiType,
          fullContent: undefined,
          renderingContent: [{ category: 'text', blocks: [{ type: 'text', text: ackText }] }],
        },
        timestamp: new Date(),
      };
      messages.push(assistantMsg);
      yield { type: 'message_created', message: assistantMsg };
      return { breakLoop: { returnValue: deferredReturnValue } };
    }
    return { deferredReturn: deferredReturnValue };
  }

  return undefined;
}

// ============================================================================
// Main Generator
// ============================================================================

/** Opaque cache-routing key for a run: sha256 of the chat id or the project id. */
export function deriveCacheRoutingKey(
  options: Pick<AgenticLoopOptions, 'cacheRoutingScope' | 'chatId' | 'projectId'>
): Promise<string> {
  // 'chat' scope falls back to projectId if the run has no chatId (e.g. some sub-agent paths).
  const scopeSource =
    options.cacheRoutingScope === 'chat' && options.chatId ? options.chatId : options.projectId;
  return sha256Hex(scopeSource);
}

/** The parts of one API call's options that change between iterations of a run. */
export interface StreamCallState {
  iteration: number;
  /** Checkpoints reached so far, oldest first. */
  checkpointMessageIds: string[];
  cacheRoutingKey: string;
  claudeAgentSessionId?: string;
  claudeAgentResumeAt?: string;
  claudeAgentForkSession?: boolean;
  agySessionId?: string;
  agyForkFromSessionId?: string;
  agyForkFromMessageId?: string | null;
  toolContext?: ToolContext;
}

/**
 * Options for one `apiService.sendMessageStream` call. Shared with the request
 * preview so a dumped request is assembled the way a real call is.
 */
export function buildStreamOptions(options: AgenticLoopOptions, call: StreamCallState) {
  const { toolOptions } = options;

  // The checkpoint ID that marks where trimming starts.
  // keepSegments: -1 = keep all (disable tidy), 0 = tidy everything before latest, N = keep N previous segments.
  const keepSegments = (toolOptions.checkpoint?.keepSegments as number) ?? 0;
  let tidyBoundaryId: string | undefined;
  if (keepSegments !== -1 && call.checkpointMessageIds.length > 0) {
    const boundaryIdx = Math.max(0, call.checkpointMessageIds.length - 1 - keepSegments);
    tidyBoundaryId = call.checkpointMessageIds[boundaryIdx];
  }

  return {
    temperature: options.temperature,
    maxTokens: options.maxTokens,
    enableReasoning: options.enableReasoning,
    reasoningBudgetTokens: options.reasoningBudgetTokens,
    thinkingKeepTurns: options.thinkingKeepTurns,
    pruneThinkingKeepTurns: options.pruneThinkingKeepTurns,
    reasoningEffort: options.reasoningEffort,
    reasoningSummary: options.reasoningSummary,
    verbosity: options.verbosity,
    systemPrompt: options.systemPrompt,
    preFillResponse: call.iteration === 1 ? options.preFillResponse : undefined,
    webSearchEnabled: options.webSearchEnabled,
    enabledTools: options.enabledTools,
    toolOptions,
    disableStream: options.disableStream,
    useAnthropicOneHourCache: options.useAnthropicOneHourCache,
    useGptPromptCacheBreakpoints: options.useGptPromptCacheBreakpoints,
    gptCacheTtl: options.gptCacheTtl,
    flexTierEnabled: options.flexTierEnabled,
    signal: options.signal,
    checkpointMessageId: tidyBoundaryId,
    tidyToolNames: deriveTidyToolNames(toolOptions),
    nudgeThinking: options.nudgeThinking,
    claudeAgentSessionId: call.claudeAgentSessionId,
    claudeAgentResumeAt: call.claudeAgentResumeAt,
    claudeAgentForkSession: call.claudeAgentForkSession,
    agySessionId: call.agySessionId,
    agyForkFromSessionId: call.agyForkFromSessionId,
    agyForkFromMessageId: call.agyForkFromMessageId,
    cacheRoutingKey: call.cacheRoutingKey,
    // Forwarded only for the claude-agent provider: its in-process MCP
    // bridge dispatches our internal tools through `executeClientSideTool`
    // using this same context. Ignored by every other client.
    toolContext: call.toolContext,
    ...(options.midLoopQueue ? { midLoopQueue: options.midLoopQueue } : {}),
  };
}

/**
 * Run the agentic loop as an async generator.
 *
 * @param options - Flat loop configuration
 * @param context - Initial message context (history + new messages)
 * @yields AgenticLoopEvent during execution
 * @returns AgenticLoopResult when complete
 */
export async function* runAgenticLoop(
  options: AgenticLoopOptions,
  context: Message<unknown>[]
): AsyncGenerator<AgenticLoopEvent, AgenticLoopResult, void> {
  const { apiDef, model, projectId, chatId, enabledTools, toolOptions } = options;

  // VFS access lives only in the worker. `createVfsAdapter` is required
  // on `AgenticLoopOptions`; `buildLoopOptions` is the single production
  // constructor and always supplies it from `BackendDeps`. Anything
  // reaching this code path without one is an upstream bug — fail loudly
  // instead of silently constructing a fallback adapter.
  if (!options.createVfsAdapter) {
    throw new Error(
      'agenticLoopGenerator: AgenticLoopOptions.createVfsAdapter is required. ' +
        'VFS access is only available inside the worker — direct service-layer calls are unsupported.'
    );
  }
  const adapterFactory = options.createVfsAdapter;
  const vfsAdapter: VfsAdapter = adapterFactory(options.namespace);
  const toolContext: ToolContext = {
    projectId,
    chatId,
    namespace: options.namespace,
    noLineNumbers: options.noLineNumbers,
    fileLineNumbers: options.fileLineNumbers,
    vfsAdapter,
    createVfsAdapter: adapterFactory,
    signal: options.signal,
    // PR 4: forward the running loop's id so tools (notably minionTool) can
    // register child loops with the right parent in the LoopRegistry.
    loopId: options.loopId,
    // Nesting depth so minionTool can enforce its hard recursion cap.
    minionDepth: options.minionDepth,
    // Persona delegation ceiling so minionTool can validate + filter personas.
    minionAvailablePersonas: options.minionAvailablePersonas,
    // Phase 1: thread injected backend deps through to tools. Phase 2 is
    // when `minionTool` / `metadataTool` actually start reading from these
    // fields instead of importing the singletons directly.
    storage: options.deps.storage,
    encryption: options.deps.encryption,
    vfsService: options.deps.vfsService,
    apiService: options.deps.apiService,
    toolRegistry: options.deps.toolRegistry,
    // Tools that spawn child loops (minionTool) read this to register +
    // end the child in the per-server LoopRegistry — that's how parallel
    // minions show up as indented rows under the parent in the sidebar
    // Running Loops section.
    loopRegistry: options.deps.loopRegistry,
    jsEngines: options.deps.jsEngines,
  };

  // Copy to avoid mutating caller's array (React state safety)
  const messages = [...context];
  const totals = createTokenTotals();
  let iteration = 0;
  let storedReturnValue: string | undefined;
  let deferredReturnIteration: number | undefined;
  let loopHasCoT = false;
  let checkpointSet = false;
  const softStopRounds = options.deferredSoftStopRounds ?? DEFERRED_SOFT_STOP_ROUNDS;
  const forceStopRounds = options.deferredForceStopRounds ?? DEFERRED_FORCE_STOP_ROUNDS;
  const checkpointMessageIds = options.checkpointMessageIds
    ? [...options.checkpointMessageIds]
    : [];

  const mandateCoT = apiDef.advancedSettings?.mandateCoT === true;
  const treatEmptyOutputAsError = apiDef.advancedSettings?.treatEmptyOutputAsError === true;

  // Resolve mid-loop user message strategy once for this run. `loadChatLoopContext`
  // overlays fresh model metadata onto cached models so `model` carries current
  // `defaultThinkingKeepTurns` and `supportsOfficialMidLoopUserMessage`.
  const midLoopMode = resolveMidLoopUserMessageMode({
    apiDef,
    model,
    enableReasoning: options.enableReasoning,
    configuredThinkingKeepTurns: options.thinkingKeepTurns,
    pruneThinkingBeforeApiCall:
      options.pruneThinkingBeforeApiCall ?? options.pruneThinkingKeepTurns !== undefined,
  });

  // Opaque cache-routing key for this run. Providers map it to
  // `prompt_cache_key` (OpenAI) or `metadata.user_id` (Anthropic).
  // Anthropic forbids PII in user_id, so we always hash. 'chat' scope falls
  // back to projectId if the run has no chatId (e.g. some sub-agent paths).
  const cacheRoutingKey = await deriveCacheRoutingKey(options);

  /** Convert a successful result to an error if mandateCoT is on and no CoT was seen in the run */
  function applyMandateCoT(result: AgenticLoopResult): AgenticLoopResult {
    if (
      mandateCoT &&
      (result.status === 'complete' || result.status === 'max_iterations') &&
      !loopHasCoT
    ) {
      return {
        status: 'error',
        messages: result.messages,
        tokens: result.tokens,
        hasCoT: undefined,
        error: new Error(
          'Mandate CoT: no chain-of-thought reasoning detected in this agentic run. ' +
            'Enable thinking/reasoning for this model or disable "Mandate CoT" in advanced settings.'
        ),
      };
    }
    return result;
  }

  // DUMMY System: load hook runtime if active (mutable — register/unregister can swap at runtime)
  let activeHookName: string | null = options.activeHook ?? null;
  let hookRuntime = activeHookName
    ? await DummyHookRuntime.load(vfsAdapter, activeHookName, options.namespace)
    : null;
  const hookContextDepth = (toolOptions.dummy?.hookContextDepth as number) ?? 0;

  // In-flight assembler tracker. The catch block reads this to synthesize a
  // partial `incomplete` assistant message when the loop is hard-aborted in
  // the middle of a stream. Set immediately before each stream call, cleared
  // as soon as the assistant message is committed (so we don't double-emit).
  let inFlightAssembler: StreamingContentAssembler | null = null;

  try {
    // Handle pre-existing tool_use blocks before the first API call
    if (options.pendingToolUseBlocks?.length) {
      console.debug(
        '[agenticLoopGen] Executing pending tool blocks:',
        options.pendingToolUseBlocks.length
      );
      const breakResult = yield* executeToolUseBlocks(
        options.pendingToolUseBlocks,
        apiDef.apiType,
        enabledTools,
        toolOptions,
        toolContext,
        messages,
        totals,
        options.deferReturn,
        storedReturnValue !== undefined,
        options.returnAckMessage,
        options.returnDuplicateMessage,
        options.autoAckMessage
      );

      if (breakResult && 'deferredReturn' in breakResult) {
        storedReturnValue = breakResult.deferredReturn;
        deferredReturnIteration = 0;
        // Continue loop — don't return yet
      } else if (breakResult && 'checkpoint' in breakResult) {
        checkpointSet = true;
        // Continue loop — checkpoint will be included in final result
      } else if (breakResult && 'activeHook' in breakResult) {
        hookRuntime?.dispose();
        activeHookName = breakResult.activeHook;
        hookRuntime = activeHookName
          ? await DummyHookRuntime.load(vfsAdapter, activeHookName, options.namespace)
          : null;
        yield { type: 'active_hook_changed', hookName: activeHookName };
      } else if (breakResult?.breakLoop) {
        if (storedReturnValue !== undefined) {
          console.debug('[agenticLoopGen] breakLoop ignored: deferred return already captured');
        }
        return applyMandateCoT({
          status: 'complete',
          messages,
          tokens: totals,
          hasCoT: loopHasCoT || undefined,
          returnValue: storedReturnValue ?? breakResult.breakLoop.returnValue,
        });
      }

      // Inject trailing context (e.g., user follow-up message pre-saved by caller)
      if (options.pendingTrailingContext?.length) {
        for (const msg of options.pendingTrailingContext) {
          messages.push(msg);
          yield { type: 'message_created', message: msg };
        }
      }

      if (
        !options.signal.aborted &&
        !options.shouldStop?.() &&
        !ownsToolLoop(apiDef.apiType) &&
        midLoopMode !== 'not-supported' &&
        options.consumeMidLoopQueue
      ) {
        const injected = await options.consumeMidLoopQueue({
          supportsAttachments: modeSupportsAttachments(midLoopMode, apiDef.apiType),
        });
        if (injected) {
          messages.push(injected);
          yield { type: 'message_created', message: injected };
        }
      }
    }

    // claude-agent session pointer, tracked across iterations. `options` holds
    // the pre-turn state; once a turn reports its authoritative session id the
    // rewind is spent, and replaying the pre-turn anchor would rewind again —
    // with a fork flag attached, that strands the turn we just produced.
    // Unreachable while `extractToolUseBlocks` returns [] for claude-agent (the
    // SDK owns its own tool loop), which is exactly why it is worth closing
    // structurally rather than by comment.
    let claudeAgentSessionId = options.claudeAgentSessionId;
    let claudeAgentResumeAt = options.claudeAgentResumeAt;
    let claudeAgentForkSession = options.claudeAgentForkSession;
    let agySessionId = options.agySessionId;
    let agyForkFromSessionId = options.agyForkFromSessionId;
    let agyForkFromMessageId = options.agyForkFromMessageId;

    while (iteration < MAX_ITERATIONS) {
      // Hard-abort fast path: bail out before doing any more work for this
      // iteration. The catch handler turns the thrown AbortError into the
      // `aborted` terminal status (with no partial message synthesis here,
      // since no assembler is in flight at this point).
      options.signal.throwIfAborted();

      iteration++;
      console.debug('[agenticLoopGen] Iteration:', iteration);

      let hookIntercepted = false;
      let assistantMessage!: Message<unknown>;
      let fallbackExtractedBlocks: ToolUseBlock[] | undefined;
      let toolUseBlocks: ToolUseBlock[];

      // DUMMY System: hook intercept before API call
      if (hookRuntime) {
        const hookName = activeHookName!;
        yield { type: 'dummy_hook_start', hookName };
        const lastMsg = messages[messages.length - 1];
        const hookInput = extractHookInput(lastMsg);
        hookInput.chatId = chatId;
        hookInput.messageId = lastMsg.id;
        if (hookContextDepth > 0) {
          hookInput.history = extractHookHistory(messages, hookContextDepth);
        }
        const { value: hookResult, error: hookError } = await hookRuntime.run(hookInput, iteration);

        if (hookResult === 'user') {
          yield { type: 'dummy_hook_end', result: 'user_stop' };
          return {
            status: 'soft_stopped',
            stopPoint: 'after_tools',
            messages,
            tokens: totals,
            hasCoT: loopHasCoT || undefined,
            returnValue: storedReturnValue,
          };
        }

        if (hookResult && typeof hookResult === 'object') {
          yield { type: 'dummy_hook_end', result: 'intercepted' };
          assistantMessage = buildDummyAssistantMessage(
            hookResult.text,
            hookResult.toolCalls,
            hookResult.brief,
            options.deps.toolRegistry
          );
          messages.push(assistantMessage);
          yield { type: 'message_created', message: assistantMessage };
          hookIntercepted = true;
        } else if (hookError) {
          yield { type: 'dummy_hook_end', result: 'intercepted' };
          const errorText = `Hook error:\n\`\`\`\n${hookError}\n\`\`\``;
          assistantMessage = buildDummyAssistantMessage(
            errorText,
            undefined,
            'hook error',
            options.deps.toolRegistry
          );
          messages.push(assistantMessage);
          yield { type: 'message_created', message: assistantMessage };
          hookIntercepted = true;
        } else {
          yield { type: 'dummy_hook_end', result: 'passthrough' };
        }
      }

      if (!hookIntercepted) {
        yield { type: 'streaming_start' };

        // Load attachments for user messages via the injected storage
        // (kills the latent worker-mode singleton bug for the attachment path).
        const messagesWithAttachments = await loadAttachmentsForMessages(
          messages,
          options.deps.storage
        );

        const streamOptions = buildStreamOptions(options, {
          iteration,
          checkpointMessageIds,
          cacheRoutingKey,
          claudeAgentSessionId,
          claudeAgentResumeAt,
          claudeAgentForkSession,
          agySessionId,
          agyForkFromSessionId,
          agyForkFromMessageId,
          toolContext,
        });

        // Create assembler for streaming
        const createAssembler = () =>
          new StreamingContentAssembler({
            getToolIcon: (toolName: string) => options.deps.toolRegistry.get(toolName)?.iconInput,
            // Renders claude-agent's bridged `tool_result` chunks with the same
            // icon + pre-rendered output the loop applies to other providers.
            getToolResultMeta: (toolName: string, content: string, isError: boolean) => {
              const tool = options.deps.toolRegistry.get(toolName);
              return {
                icon: isError ? '❌' : (tool?.iconOutput ?? '✅'),
                renderedContent: tool?.renderOutput?.(content, isError) ?? content,
              };
            },
          });
        let assembler = createAssembler();
        let didMidLoopSplit = false;
        // Track for the abort path so a hard-abort mid-stream can finalize
        // whatever the model produced into an `incomplete` partial message.
        inFlightAssembler = assembler;

        // Start API stream
        const stream = options.deps.apiService.sendMessageStream(
          messagesWithAttachments,
          model.id,
          apiDef,
          streamOptions
        );

        let hasFirstChunk = false;
        let isFirstContentChunk = true;

        // Process stream chunks. The first await throws synchronously if the
        // signal is already aborted; subsequent iterations re-check between
        // chunks so a hard-abort takes effect at the next chunk boundary even
        // if the underlying SDK swallows the signal.
        options.signal.throwIfAborted();
        let streamNext = await stream.next();
        while (!streamNext.done) {
          const chunk = streamNext.value;

          if (chunk.type === 'agy_session') {
            if (
              chunk.sessionId !== agySessionId ||
              agyForkFromSessionId !== undefined ||
              agyForkFromMessageId !== undefined
            ) {
              const consumedForkFromSessionId =
                agyForkFromSessionId !== chunk.sessionId ? agyForkFromSessionId : undefined;
              agySessionId = chunk.sessionId;
              agyForkFromSessionId = undefined;
              agyForkFromMessageId = undefined;
              yield {
                type: 'agy_turn',
                sessionId: chunk.sessionId,
                ...(consumedForkFromSessionId ? { consumedForkFromSessionId } : {}),
              };
            }
            options.signal.throwIfAborted();
            streamNext = await stream.next();
            continue;
          }

          if (chunk.type === 'mid_loop_user_consumed') {
            didMidLoopSplit = true;
            yield { type: 'streaming_end' };

            const segmentGroups = assembler.finalize();
            if (segmentGroups.length > 0) {
              populateToolRenderFields(segmentGroups, options.deps.toolRegistry);
              const segmentText = extractTextFromGroups(segmentGroups);
              // Mid-turn segment before `result`: intentionally omit
              // `claudeAgentMessageUuid` / `claudeAgentSessionId` so rollback
              // never anchors on a half-open tool_use.
              const segmentAssistantMsg: Message<unknown> = {
                id: generateUniqueId('msg_assistant'),
                role: 'assistant',
                content: {
                  type: 'text',
                  content: segmentText,
                  modelFamily: apiDef.apiType,
                  fullContent: undefined,
                  renderingContent: segmentGroups,
                  stopReason: 'tool_use',
                },
                timestamp: new Date(),
                metadata: {
                  model: model.id,
                  inputTokens: 0,
                  outputTokens: 0,
                  messageCost: 0,
                  contextWindow: model.contextWindow || 0,
                  contextWindowUsage: 0,
                },
              };
              messages.push(segmentAssistantMsg);
              yield { type: 'message_created', message: segmentAssistantMsg };
            }

            const injectedUserMsg = options.buildCoalescedMidLoopMessage
              ? await options.buildCoalescedMidLoopMessage(chunk.items)
              : buildFallbackMidLoopUserMessage(chunk.items);
            if (injectedUserMsg) {
              messages.push(injectedUserMsg);
              yield { type: 'message_created', message: injectedUserMsg };
            }

            assembler = createAssembler();
            inFlightAssembler = assembler;
            isFirstContentChunk = false;
            yield { type: 'streaming_start' };

            options.signal.throwIfAborted();
            streamNext = await stream.next();
            continue;
          }

          if (!hasFirstChunk) {
            hasFirstChunk = true;
            yield { type: 'first_chunk' };
          }

          // Handle prefill prepending for first content chunk
          if (
            chunk.type === 'content' &&
            isFirstContentChunk &&
            iteration === 1 &&
            options.preFillResponse &&
            shouldPrependPrefill(apiDef)
          ) {
            assembler.pushChunk({
              type: 'content',
              content: options.preFillResponse + chunk.content,
            });
            isFirstContentChunk = false;
          } else {
            assembler.pushChunk(chunk);
          }

          if (chunk.type === 'content') {
            isFirstContentChunk = false;
          }

          // Chunks that change nothing visible (token_usage, a citation
          // held until content.end) produce no ops and no event.
          const ops = assembler.takeOps();
          if (ops.length > 0) {
            yield { type: 'streaming_delta', ops };
          }
          options.signal.throwIfAborted();
          streamNext = await stream.next();
        }
        // SDKs that swallow the abort (OpenAI's stream iterator) end the stream
        // cleanly; their result would otherwise land as a normal or cut-off turn.
        options.signal.throwIfAborted();

        yield { type: 'streaming_end' };

        // Get final result
        const result = streamNext.done ? streamNext.value : null;

        if (!result) {
          // Stream returned no result - create error message
          const errorRenderingContent = assembler.finalizeWithError({
            message: 'Stream returned no result',
          });

          const errorMessage: Message<unknown> = {
            id: generateUniqueId('msg_assistant'),
            role: 'assistant',
            content: {
              type: 'text',
              content: '',
              modelFamily: apiDef.apiType,
              renderingContent: errorRenderingContent,
              stopReason: 'error',
            },
            timestamp: new Date(),
          };

          messages.push(errorMessage);
          yield { type: 'message_created', message: errorMessage };
          inFlightAssembler = null;

          return {
            status: 'error',
            messages,
            tokens: totals,
            hasCoT: loopHasCoT || undefined,
            error: new Error('Stream returned no result'),
          };
        }

        // Unify CoT detection: reasoning tokens count as chain-of-thought
        if (!result.hasCoT && result.reasoningTokens && result.reasoningTokens > 0) {
          result.hasCoT = true;
        }
        if (result.hasCoT) loopHasCoT = true;

        // Extract tokens and calculate cost
        const iterTokens = extractIterationTokens(
          result,
          model,
          apiDef.apiType === 'anthropic' && options.useAnthropicOneHourCache ? '1h' : '5m',
          options.flexTierEnabled ? 0.5 : 1.0
        );
        if (isSubscriptionApiDefinition(apiDef)) {
          iterTokens.cost = 0;
          iterTokens.costUnreliable = false;
        }
        addTokens(totals, iterTokens);
        yield { type: 'tokens_consumed', tokens: iterTokens };

        // claude-agent: the SDK runs our bridged tools (e.g. minion) inside
        // its own turn, so their sub-agent costs come back on the StreamResult
        // separately from the assistant usage above. Fold them in AFTER the
        // subscription cost-zeroing so a free assistant turn doesn't wipe the
        // (often non-subscription) tool costs. Mirrors the loop's own tool-cost
        // path (`isToolCost: true`).
        if (result.toolTokenTotals && hasTokenUsage(result.toolTokenTotals)) {
          addTokens(totals, result.toolTokenTotals);
          yield { type: 'tokens_consumed', tokens: result.toolTokenTotals, isToolCost: true };
        }

        // Build and record assistant message
        assistantMessage = buildAssistantMessage(
          result,
          assembler,
          apiDef.apiType,
          model.id,
          iterTokens,
          options.deps.toolRegistry
        );
        // When a managed-loop turn split mid-stream (`mid_loop_user_consumed`),
        // `result.textContent` spans the whole SDK turn; restrict this final
        // bubble's plain-text `content` to only the post-split segment.
        if (didMidLoopSplit && !result.error && assistantMessage.content.renderingContent) {
          assistantMessage.content.content = extractTextFromGroups(
            assistantMessage.content.renderingContent
          );
        }

        if (assistantMessage.metadata) {
          assistantMessage.metadata.contextWindow =
            result.contextWindow || model.contextWindow || 0;
        }

        messages.push(assistantMessage);
        yield { type: 'message_created', message: assistantMessage };

        // claude-agent: surface session lifecycle so the dispatcher can
        // persist the session ID on the chat row and clear any pending
        // resumeAt mark. Idempotent — the dispatcher writes only when
        // the value is new or the resumeAt flag still set.
        if (
          apiDef.apiType === 'claude-agent' &&
          typeof result.providerExtra?.claudeAgentSessionId === 'string'
        ) {
          const authoritativeSessionId = result.providerExtra.claudeAgentSessionId;
          yield { type: 'claude_agent_turn', sessionId: authoritativeSessionId };
          claudeAgentSessionId = authoritativeSessionId;
          claudeAgentResumeAt = undefined;
          claudeAgentForkSession = false;
        }

        // claude-agent: free-run return value from a bridged `return` tool. The
        // SDK owns the loop, so the return tool couldn't break it — the bridge
        // stashed the value and the client surfaced it here. Fold it into
        // storedReturnValue so the terminal `complete` return reports it as the
        // minion's result, exactly like the normal loop's return-tool path.
        if (
          ownsToolLoop(apiDef.apiType) &&
          typeof result.providerExtra?.bridgedReturnValue === 'string'
        ) {
          storedReturnValue = result.providerExtra.bridgedReturnValue;
        }

        // DUMMY hook (un)register from a bridged `dummy` tool. The provider's
        // CLI couldn't swap the outer-loop hook mid-turn, so the client surfaced
        // the change here. Apply it exactly like the break-result hook path
        // above: dispose the old runtime, load the new one, and emit the same
        // `active_hook_changed` event (ChatRunner persists chat.activeHook; the
        // minion dispatcher swallows it — same as the normal loop). The hook
        // fires on the next iteration, before the next SDK turn. Gate on key
        // presence, not `typeof === 'string'`, so `null` (deactivate) passes.
        if (
          ownsToolLoop(apiDef.apiType) &&
          result.providerExtra &&
          'bridgedActiveHook' in result.providerExtra
        ) {
          const nextHook = result.providerExtra.bridgedActiveHook as string | null;
          hookRuntime?.dispose();
          activeHookName = nextHook;
          hookRuntime = activeHookName
            ? await DummyHookRuntime.load(vfsAdapter, activeHookName, options.namespace)
            : null;
          yield { type: 'active_hook_changed', hookName: activeHookName };
        }

        // claude-agent: chat title/summary the bridged metadata tool set during
        // the SDK turn. Couldn't apply mid-turn (the SDK owns it); fold it in now
        // via the same event the normal loop uses, so ChatRunner persists it and
        // broadcasts chat_updated. Only the claude-agent client sets this field,
        // so there's no double-fire with the per-tool-result path above.
        if (result.chatMetadata) {
          yield { type: 'chat_metadata_updated', ...result.chatMetadata };
        }

        // Stream finalized into a real message — clear so the abort path
        // doesn't synthesize a duplicate partial.
        inFlightAssembler = null;

        // Check for API error (result.error is set but stopReason is undefined)
        if (result.error) {
          return {
            status: 'error',
            messages,
            tokens: totals,
            hasCoT: loopHasCoT || undefined,
            error: new Error(result.error.message),
          };
        }

        // Check stop reason — fallback extraction for minion loops with wrong stopReason.
        // Only for a turn that finished: a truncated one's calls may be partial,
        // and running them would hide the truncation from the minion's stop gate.
        if (result.stopReason !== 'tool_use') {
          let hasToolBlocks = false;
          if (
            options.fallbackToolExtraction &&
            NORMAL_STOP_REASONS.has(mapStopReason(apiDef.apiType, result.stopReason ?? null))
          ) {
            fallbackExtractedBlocks = extractToolUseBlocks(apiDef.apiType, result.fullContent);
            hasToolBlocks = fallbackExtractedBlocks.length > 0;
            if (hasToolBlocks) {
              console.debug(
                '[agenticLoopGen] Fallback: found',
                fallbackExtractedBlocks.length,
                'tool_use block(s) despite stopReason:',
                result.stopReason
              );
            }
          }

          if (!hasToolBlocks) {
            if (!result.textContent && !result.error) {
              console.debug('[agenticLoopGen] Complete with empty response (no text, no tools)');
            }

            // Per-turn check: treat empty output as error
            if (
              treatEmptyOutputAsError &&
              !result.error &&
              (!result.textContent || result.textContent.trim() === '')
            ) {
              return {
                status: 'error',
                messages,
                tokens: totals,
                hasCoT: loopHasCoT || undefined,
                error: new Error(
                  'Treat empty output as error: model returned an empty response with no tool calls. ' +
                    'This may indicate a provider issue. Disable "Treat empty output as error" in advanced settings to allow empty responses.'
                ),
              };
            }

            // Checkpoint auto-continue: instead of returning, send a continue message
            // and let the loop re-enter for a fresh API call
            if (checkpointSet) {
              console.debug('[agenticLoopGen] Checkpoint auto-continue');
              const continueText =
                (toolOptions.checkpoint?.continueMessage as string) || 'please continue';
              const continueMsg: Message<string> = {
                id: generateUniqueId('msg_user'),
                role: 'user',
                content: {
                  type: 'text',
                  content: continueText,
                  renderingContent: [
                    { category: 'text', blocks: [{ type: 'text', text: continueText }] },
                  ],
                },
                timestamp: new Date(),
              };
              messages.push(continueMsg);
              yield { type: 'message_created', message: continueMsg };
              checkpointSet = false;
              continue; // Re-enter the while loop for a new API call
            }

            return applyMandateCoT({
              status: 'complete',
              messages,
              tokens: totals,
              hasCoT: loopHasCoT || undefined,
              returnValue: storedReturnValue,
            });
          }
        }

        // Extract tool blocks from API response
        toolUseBlocks =
          fallbackExtractedBlocks ?? extractToolUseBlocks(apiDef.apiType, result.fullContent);
      } else {
        // Hook path: tool blocks from synthetic message
        toolUseBlocks = (assistantMessage.content.toolCalls ?? []) as ToolUseBlock[];
      }

      // Shared: no tool calls — complete or checkpoint auto-continue
      if (toolUseBlocks.length === 0) {
        if (checkpointSet) {
          console.debug('[agenticLoopGen] Checkpoint auto-continue (shared)');
          const continueText =
            (toolOptions.checkpoint?.continueMessage as string) || 'please continue';
          const continueMsg: Message<string> = {
            id: generateUniqueId('msg_user'),
            role: 'user',
            content: {
              type: 'text',
              content: continueText,
              renderingContent: [
                { category: 'text', blocks: [{ type: 'text', text: continueText }] },
              ],
            },
            timestamp: new Date(),
          };
          messages.push(continueMsg);
          yield { type: 'message_created', message: continueMsg };
          checkpointSet = false;
          continue;
        }
        return applyMandateCoT({
          status: 'complete',
          messages,
          tokens: totals,
          hasCoT: loopHasCoT || undefined,
          returnValue: storedReturnValue,
        });
      }

      // Check soft stop before executing tools
      if (options.shouldStop?.()) {
        console.debug('[agenticLoopGen] Soft stop: before tools');
        return {
          status: 'soft_stopped',
          stopPoint: 'before_tools',
          messages,
          tokens: totals,
          hasCoT: loopHasCoT || undefined,
          returnValue: storedReturnValue,
        };
      }

      const breakResult = yield* executeToolUseBlocks(
        toolUseBlocks,
        apiDef.apiType,
        enabledTools,
        toolOptions,
        toolContext,
        messages,
        totals,
        options.deferReturn,
        storedReturnValue !== undefined,
        options.returnAckMessage,
        options.returnDuplicateMessage,
        options.autoAckMessage
      );

      if (breakResult && 'deferredReturn' in breakResult) {
        storedReturnValue = breakResult.deferredReturn;
        if (deferredReturnIteration === undefined) {
          deferredReturnIteration = iteration;
        }
        // Continue loop — don't break
      } else if (breakResult && 'checkpoint' in breakResult) {
        checkpointSet = true;
        checkpointMessageIds.push(assistantMessage.id);
        yield { type: 'checkpoint_set', messageId: assistantMessage.id };
        // Continue loop — checkpoint triggers auto-continue at end_turn
      } else if (breakResult && 'activeHook' in breakResult) {
        hookRuntime?.dispose();
        activeHookName = breakResult.activeHook;
        hookRuntime = activeHookName
          ? await DummyHookRuntime.load(vfsAdapter, activeHookName, options.namespace)
          : null;
        yield { type: 'active_hook_changed', hookName: activeHookName };
      } else if (breakResult?.breakLoop) {
        if (storedReturnValue !== undefined) {
          console.debug('[agenticLoopGen] breakLoop ignored: deferred return already captured');
        }
        return applyMandateCoT({
          status: 'complete',
          messages,
          tokens: totals,
          hasCoT: loopHasCoT || undefined,
          returnValue: storedReturnValue ?? breakResult.breakLoop.returnValue,
        });
      }

      // Force stop: deferred return captured too many rounds ago
      if (
        deferredReturnIteration !== undefined &&
        iteration - deferredReturnIteration >= forceStopRounds
      ) {
        console.debug('[agenticLoopGen] Deferred return force stop at iteration', iteration);
        return applyMandateCoT({
          status: 'complete',
          messages,
          tokens: totals,
          hasCoT: loopHasCoT || undefined,
          returnValue: storedReturnValue,
        });
      }

      // Check soft stop after tool execution
      if (options.shouldStop?.()) {
        console.debug('[agenticLoopGen] Soft stop: after tools');
        return {
          status: 'soft_stopped',
          stopPoint: 'after_tools',
          messages,
          tokens: totals,
          hasCoT: loopHasCoT || undefined,
          returnValue: storedReturnValue,
        };
      }

      // Soft nudge: inject "please stop" message after deferred return threshold
      if (
        deferredReturnIteration !== undefined &&
        iteration - deferredReturnIteration >= softStopRounds
      ) {
        const stopText = 'You should stop and user will call you back.';
        const stopMsg: Message<string> = {
          id: generateUniqueId('msg_user'),
          role: 'user',
          content: {
            type: 'text',
            content: stopText,
            renderingContent: [{ category: 'text', blocks: [{ type: 'text', text: stopText }] }],
          },
          timestamp: new Date(),
        };
        messages.push(stopMsg);
        yield { type: 'message_created', message: stopMsg };
      }

      // Mid-loop user message injection (stateless HTTP providers).
      // Runs after tool execution, breakLoop, and soft-stop checks so soft stop
      // always takes precedence over draining the queue. Re-check abort first
      // so a hard-abort never drains queued items.
      options.signal.throwIfAborted();
      if (
        !ownsToolLoop(apiDef.apiType) &&
        midLoopMode !== 'not-supported' &&
        options.consumeMidLoopQueue
      ) {
        const injected = await options.consumeMidLoopQueue({
          supportsAttachments: modeSupportsAttachments(midLoopMode, apiDef.apiType),
        });
        if (injected) {
          messages.push(injected);
          yield { type: 'message_created', message: injected };
        }
      }

      // Continue loop with updated context
    }

    // Max iterations reached
    return applyMandateCoT({
      status: 'max_iterations',
      messages,
      tokens: totals,
      hasCoT: loopHasCoT || undefined,
      returnValue: storedReturnValue,
    });
  } catch (error) {
    // Hard-abort path: the controlling AbortController fired. Synthesize a
    // display-only partial assistant message from whatever the in-flight
    // assembler captured (if any), mark it `incomplete: true`, and return
    // the `aborted` terminal status. The chat is then locked from
    // continuation via assertChatNotLockedByIncompleteTail() — the user must
    // delete the incomplete message or roll back to a checkpoint.
    if (options.signal.aborted || isAbortLikeError(error)) {
      if (inFlightAssembler) {
        const partialGroups = inFlightAssembler.finalize();
        populateToolRenderFields(partialGroups, options.deps.toolRegistry);
        const partialText = extractTextFromGroups(partialGroups);
        const partialMsg: Message<unknown> = {
          id: generateUniqueId('msg_assistant'),
          role: 'assistant',
          content: {
            type: 'text',
            content: partialText,
            modelFamily: apiDef.apiType,
            fullContent: undefined,
            renderingContent: partialGroups,
            stopReason: 'aborted',
          },
          timestamp: new Date(),
          incomplete: true,
        };
        messages.push(partialMsg);
        yield { type: 'message_created', message: partialMsg };
      }
      console.debug('[agenticLoopGen] Hard-aborted at iteration', iteration);
      return {
        status: 'aborted',
        messages,
        tokens: totals,
        hasCoT: loopHasCoT || undefined,
      };
    }

    const errorObj = error instanceof Error ? error : new Error(String(error));
    console.error('[agenticLoopGen] Error:', errorObj.message);

    return {
      status: 'error',
      messages,
      tokens: totals,
      hasCoT: loopHasCoT || undefined,
      error: errorObj,
    };
  } finally {
    hookRuntime?.dispose();
  }
}

/**
 * Detect AbortError-shaped exceptions emitted by the platform fetch / SDKs
 * when an AbortSignal fires. We can't rely on `instanceof DOMException`
 * because some SDKs throw plain Error objects with the right `name`.
 */
function isAbortLikeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError' || name === 'AbortException';
}

/**
 * Extract concatenated text from rendering groups for the partial-assistant
 * message synthesized by the abort path. We only walk text-render blocks;
 * thinking blocks are intentionally excluded so the visible message text
 * matches what the user actually saw on screen.
 */
function extractTextFromGroups(groups: RenderingBlockGroup[]): string {
  let text = '';
  for (const group of groups) {
    for (const block of group.blocks) {
      if (block.type === 'text' && 'text' in block && typeof block.text === 'string') {
        text += block.text;
      }
    }
  }
  return text;
}

/**
 * Fallback coalesced user message builder for standalone `runAgenticLoop`
 * callers that don't supply `buildCoalescedMidLoopMessage` (e.g. unit tests).
 */
function buildFallbackMidLoopUserMessage(items: QueuedMessageItem[]): Message<unknown> | null {
  const { content, attachments } = coalesceQueuedMessages(items);
  if (!content && attachments.length === 0) return null;
  const attachmentIds = attachments.map(att => att.id);
  return {
    id: generateUniqueId('msg_user'),
    role: 'user',
    content: {
      type: 'text',
      content,
      injectedMidLoop: true,
      renderingContent: [{ category: 'text', blocks: [{ type: 'text', text: content }] }],
      ...(attachmentIds.length > 0 && {
        attachmentIds,
        originalAttachmentCount: attachmentIds.length,
      }),
    },
    timestamp: new Date(),
  };
}

// ============================================================================
// Helper for consuming the generator
// ============================================================================

/**
 * Consume generator to completion, discarding events.
 * Useful for nested agent calls that don't need streaming UI.
 */
export async function collectAgenticLoop(
  gen: AsyncGenerator<AgenticLoopEvent, AgenticLoopResult, void>
): Promise<AgenticLoopResult> {
  let result: IteratorResult<AgenticLoopEvent, AgenticLoopResult>;
  do {
    result = await gen.next();
  } while (!result.done);
  return result.value;
}

// ============================================================================
// Exports for backward compatibility
// ============================================================================

export { populateToolRenderFields, createToolResultRenderBlock, loadAttachmentsForMessages };
