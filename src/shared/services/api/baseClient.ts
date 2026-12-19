import type {
  APIDefinition,
  AgyUsageSummary,
  CacheDiagnostics,
  GptCacheTtl,
  Message,
  Model,
  QueuedMessageItem,
  ReasoningSummary,
  RenderingBlockGroup,
  TokenTotals,
  ToolContext,
  ToolOptions,
  ToolUseBlock,
} from '../../protocol/types';

/**
 * Per-turn bridge connecting a managed-loop provider (`claude-agent`) to
 * `LoopRegistry`'s chat message queue.
 */
export interface MidLoopQueueBridge {
  /** Atomically drain all queued items (returns `[]` when empty, paused, or soft-stopping). */
  drainAll(): QueuedMessageItem[];
  /** Restore unconsumed items to the front of the queue in original order. */
  requeueFront(items: QueuedMessageItem[]): void;
  /** Subscribe to new queue arrivals; returns an unsubscribe callback. */
  subscribe(listener: () => void): () => void;
}

/**
 * `force`: delete even while a turn holds the session, killing that turn. For
 * deleting a chat whose loop was just stopped; without it a busy session is
 * skipped.
 */
export interface ProviderSessionDeleteOptions {
  force?: boolean;
}

// Common interface for all API clients
export interface APIClient {
  // Discover available models from the provider
  discoverModels(apiDefinition: APIDefinition): Promise<Model[]>;

  shouldPrependPrefill(apiDefinition: APIDefinition): boolean;

  // Send a message and get a streaming response
  sendMessageStream(
    messages: Message<unknown>[],
    modelId: string,
    apiDefinition: APIDefinition,
    options: {
      temperature?: number;
      maxTokens: number;
      // Anthropic-specific reasoning
      enableReasoning: boolean;
      reasoningBudgetTokens: number;
      thinkingKeepTurns?: number; // undefined = model default, -1 = all, 0+ = thinking_turns
      // Client-side thinking-block pruning. When defined and >= 0, the client
      // strips thinking blocks older than the N-th-from-last user text msg
      // before sending. Distinct from `thinkingKeepTurns` (server-side context
      // edit). Driven by the project's "Prune thinking blocks before API call"
      // checkbox and overridable per minion call.
      pruneThinkingKeepTurns?: number;
      // OpenAI/Responses-specific reasoning (and Anthropic thinking.display)
      reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
      reasoningSummary?: ReasoningSummary;
      // OpenAI response-length control (Responses + Chat Completions only)
      verbosity?: 'low' | 'medium' | 'high';
      // Explicit 4-slot prompt-cache breakpoints on GPT (Responses + Chat Completions)
      useGptPromptCacheBreakpoints?: boolean;
      // GPT prompt-cache TTL ('30m' or '12h'; '12h' is Responses API only)
      gptCacheTtl?: GptCacheTtl;
      // Common options
      systemPrompt?: string;
      preFillResponse?: string;
      webSearchEnabled?: boolean;
      // The run's tools, read only by providers whose CLI owns the tool loop
      // (claude-agent, agy): their MCP bridge serves `enabledTools` and
      // dispatches calls with the loop's prebuilt `toolContext`.
      enabledTools?: string[];
      toolOptions?: Record<string, ToolOptions>;
      toolContext?: ToolContext;
      // Hard-abort signal (frontend/backend split — see plan)
      signal: AbortSignal;
      // Context tidy (checkpoint tool)
      checkpointMessageId?: string;
      tidyToolNames?: Set<string>;
      // Claude Agent SDK — chat-level session state (server-mode only)
      claudeAgentSessionId?: string;
      claudeAgentResumeAt?: string;
      /** Branch into a new session instead of continuing `claudeAgentSessionId`. */
      claudeAgentForkSession?: boolean;
      // agy — the chat's session id (server-mode only). Unset on the first turn.
      agySessionId?: string;
      // agy — pending fork source, set while `agySessionId` is unset: a rewound
      // chat or minion, a clone, or a promoted minion (server-mode only).
      agyForkFromSessionId?: string;
      // agy — where that fork branches: after the turn stamped with this ACP
      // messageId (per-turn `session/fork`, agy >= 1.5.28), a fresh
      // `session/new` (null), or the whole source session (undefined).
      agyForkFromMessageId?: string | null;
      // Managed-loop mid-turn queue bridge (`claude-agent` `stream-input` only).
      midLoopQueue?: MidLoopQueueBridge;
    }
  ): AsyncGenerator<StreamChunk, StreamResult<unknown>, unknown>;

  /**
   * Build the SDK request `sendMessageStream` would send, without sending it.
   * `sendMessageStream` goes through the same builder, so the result is what
   * hits the wire. Omitted by the CLI-backed providers (claude-agent, agy):
   * they resume a provider-side session instead of replaying the context.
   */
  buildRequest?(
    messages: Message<unknown>[],
    modelId: string,
    apiDefinition: APIDefinition,
    options: SendMessageOptions
  ): Promise<BuiltRequest>;

  /**
   * Extract tool_use blocks from provider-specific fullContent.
   * Returns array of ToolUseBlock for client-side tool execution.
   */
  extractToolUseBlocks(fullContent: unknown): ToolUseBlock[];

  /**
   * GC provider-side per-chat session state (claude-agent: the on-disk SDK
   * session JSONL) once a session id has been superseded on the chat row —
   * a forked rewind replaced it, so nothing can resume it again. Best-effort:
   * implementations swallow failures. Omitted by providers whose full history
   * lives in the app's own message store.
   */
  deleteProviderSession?(sessionId: string, options?: ProviderSessionDeleteOptions): Promise<void>;

  /**
   * Look up the raw provider-side entry for a message (claude-agent: the
   * JSONL line whose `uuid` matches). `sessionId` is the stamped owning
   * session when known; implementations fall back to scanning their session
   * store. Returns undefined when the entry can't be found. Omitted by
   * providers without server-side sessions.
   */
  inspectProviderMessage?(
    sessionId: string | undefined,
    messageUuid: string
  ): Promise<ProviderMessageInspection | undefined>;

  /**
   * Fetch account-level quota/usage summary from the provider (agy:
   * `agy usage --json`). Server-mode only; omitted by providers without an
   * account usage query surface.
   */
  getAccountUsage?(apiDefinition: APIDefinition): Promise<AgyUsageSummary>;
}

export type SendMessageOptions = Parameters<APIClient['sendMessageStream']>[3];

/** A provider request as handed to its SDK. */
export interface BuiltRequest {
  /** The SDK entry point the params go to, e.g. `ai.models.generateContentStream`. */
  call: string;
  /** First argument of that call. Abort signals are left out. */
  params: unknown;
  /** Per-request headers sent beside the params (not the client-wide ones). */
  headers?: Record<string, string>;
}

/** Result of `inspectProviderMessage` — one raw provider session entry. */
export interface ProviderMessageInspection {
  /** The raw JSONL line for the message (a JSON document). */
  entry: string;
  /** Session the entry was found in. */
  sessionId: string;
  /** Whether the stated session had it, or a scan located it. */
  foundVia: 'stated' | 'scan';
}

// Stream chunk types
export type StreamChunk =
  | { type: 'content'; content: string }
  | { type: 'content.start' }
  | { type: 'content.end' }
  | { type: 'thinking'; content: string }
  | { type: 'thinking.start' }
  | { type: 'thinking.end' }
  | { type: 'web_search.start'; id: string } // Emitted immediately when tool use starts
  | { type: 'web_search'; id: string; query: string } // Emitted when query is known
  | { type: 'web_search.result'; tool_use_id: string; title?: string; url?: string }
  | { type: 'web_fetch.start'; id: string } // Emitted immediately when tool use starts
  | { type: 'web_fetch'; id: string; url: string } // Emitted when URL is known
  | { type: 'web_fetch.result'; tool_use_id: string; url: string; title?: string }
  | { type: 'fallback'; fromModel?: string; toModel?: string } // claude-agent / anthropic: request handed to a different model
  // agy: the session this turn runs in, emitted before any model output so the
  // loop can persist it even when the turn is aborted. Not rendered.
  | { type: 'agy_session'; sessionId: string }
  // claude-agent: a queued batch pushed over `streamInput` was accepted by the
  // CLI (`command_lifecycle: started`) and folded into the active turn. Not
  // rendered directly — `agenticLoopGenerator` splits the assistant bubble and
  // persists the coalesced user message between the two segments.
  | { type: 'mid_loop_user_consumed'; items: QueuedMessageItem[] }
  | {
      // claude-agent: loop-side SDK notification (compaction error, quota/credit
      // warning, stop-hook error, …). Rendered inline, never folded into the
      // backstage accordion.
      type: 'notify';
      text: string;
      key?: string;
      priority?: 'low' | 'medium' | 'high' | 'immediate';
      color?: string;
    }
  | {
      // Block from a provider that owns its tool loop, with no dedicated
      // renderer: on claude-agent an unrecognized server_tool_use name, a
      // non-bridged tool_use or a brand-new block type; on agy a call to one
      // of agy's own tools.
      // `json` is the trimmed pretty-printed raw block.
      type: 'unknown_block';
      blockType: string;
      name?: string;
      id?: string;
      json: string;
    }
  | { type: 'citation'; url: string; title?: string; citedText?: string } // Citation for current text block
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> } // Client-side tool invocation
  | {
      // Result of a client-side tool the provider ran inside its own turn.
      // Only the host-CLI tool bridge (claude-agent, agy) emits these; other
      // providers route tool results through the agentic loop's
      // tool_block_update events.
      type: 'tool_result';
      tool_use_id: string;
      name: string;
      content: string;
      isError?: boolean;
      renderingGroups?: RenderingBlockGroup[]; // nested (minion) rendering
      tokenTotals?: TokenTotals; // sub-agent costs incurred by this tool call
    }
  | {
      // Follow-up patch for an already-emitted `tool_result` (claude-agent, agy):
      // the CLI delivered a different payload to the model than our bridge sent:
      // truncated for size, or replaced with an error or a notice. We still render the full
      // result; this just flags the divergence on that block. `tool_use_id` is
      // the bridge's synthetic id, matching the original `tool_result` chunk.
      type: 'tool_result_annotation';
      tool_use_id: string;
      modelDelivery: { status: 'truncated' | 'error' | 'replaced' | 'partial'; detail?: string };
    }
  | {
      type: 'token_usage';
      inputTokens?: number;
      outputTokens?: number;
      reasoningTokens?: number;
      cacheCreationTokens?: number;
      cacheReadTokens?: number;
    };

// Final result after streaming completes
export interface StreamResult<T> {
  textContent: string; // Pure text for display & cross-model compatibility
  thinkingContent?: string; // Pure text for display (used during streaming only)
  hasCoT?: boolean; // True if response included any chain-of-thought reasoning (including encrypted)
  fullContent: T; // Provider-specific blocks (Anthropic: ContentBlock[], ChatCompletions: {role,content,tool_calls?,refusal})
  stopReason?: string; // Why the response ended (end_turn, max_tokens, etc.)
  /**
   * Model id the provider reports as having served the response (Anthropic
   * `message.model`, OpenAI `model`, Gemini `modelVersion`, claude-agent's
   * coalesced assistant message). Differs from the requested id when an alias
   * resolves to a dated snapshot or a gateway re-routes. Undefined where the
   * wire format has no such field (Bedrock Converse).
   */
  servedModel?: string;
  /** Provider-assigned response ID (Anthropic `msg_...`, OpenAI `resp_...`). */
  providerResponseId?: string;
  /** Server-side prompt-cache diagnosis returned when `enableCacheDiagnostics` is on. */
  cacheDiagnostics?: CacheDiagnostics;
  error?: {
    message: string;
    status?: number;
    stack?: string;
  };
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
  webSearchCount?: number;
  /**
   * Authoritative context window size reported by the provider at runtime, in
   * tokens (e.g. `agy` `usage_update.size`). Overrides or fills in static
   * model metadata on the saved assistant message when set.
   */
  contextWindow?: number;
  /**
   * Context-fill snapshot after the last API call of this result, in tokens.
   * Only set by providers whose one StreamResult spans multiple API calls
   * (claude-agent); when absent, consumers fall back to summing the token
   * fields above (correct for single-call providers).
   */
  contextWindowUsage?: number;
  /**
   * Prompt size used to pick the context pricing tier, for the same
   * multi-call providers. When absent, cost uses input + cache read + cache
   * write.
   */
  tierPromptTokens?: number;
  /**
   * Provider-specific payload surfaced to ChatRunner for persistence on
   * the chat/message row. claude-agent populates this with
   * `{ claudeAgentSessionId, claudeAgentMessageUuid }`; agy reports
   * `agyMessageId` (the turn's last ACP messageId) on successful turns,
   * which the loop stamps as `MessageMetadata.agyMessageId`. Providers whose CLI
   * owns the tool loop also report `bridgedReturnValue` (a bridged `return`
   * call) and `bridgedActiveHook` (a bridged `dummy` call) here.
   */
  providerExtra?: Record<string, unknown>;
  /**
   * Token/cost totals incurred by client-side tools the provider executed
   * inside its own turn (the tool bridge of claude-agent and agy: minion
   * sub-agent costs).
   * The agentic loop folds this into chat totals after the per-iteration
   * usage so subscription cost-zeroing doesn't wipe non-subscription tool costs.
   */
  toolTokenTotals?: TokenTotals;
  /**
   * Chat title/summary changes produced by bridged tools (the `metadata` tool)
   * during the provider's own turn. The provider's CLI owns the whole turn so
   * these can't apply mid-turn; the agentic loop folds them in afterward via
   * the `chat_metadata_updated` loop event. claude-agent and agy only.
   */
  chatMetadata?: { name?: string; summary?: string };
}

/**
 * Parse a tool call's JSON-string arguments for `extractToolUseBlocks`.
 * Returns `undefined` when they don't parse — arguments cut off by an output
 * token limit — so the caller drops the call instead of throwing out of the
 * whole turn.
 */
export function parseToolArguments(args: string | undefined): Record<string, unknown> | undefined {
  try {
    return JSON.parse(args || '{}') as Record<string, unknown>;
  } catch {
    return undefined;
  }
}
