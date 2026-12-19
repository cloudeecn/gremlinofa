export type { StorageConfig } from './storageConfig';
export type { BundleFileEntry, ProjectBundle } from './projectBundle';

// Re-export content types for convenience
export type {
  MessageStopReason,
  BlockCategory,
  RenderingBlockGroup,
  RenderingContentBlock,
  ThinkingRenderBlock,
  TextRenderBlock,
  WebSearchRenderBlock,
  WebSearchResult,
  WebFetchRenderBlock,
  ToolInfoRenderBlock,
  ErrorRenderBlock,
  ToolResultStatus,
  ToolResultRenderBlock,
  TokenTotals,
} from './content';
export { categorizeBlock, groupAndConsolidateBlocks } from './content';
import type { RenderingBlockGroup, RenderingContentBlock, MessageStopReason } from './content';

import type Anthropic from '@anthropic-ai/sdk';
import type { ChatCompletionTool } from 'openai/resources/index.mjs';
import type OpenAI from 'openai';
import type { Tool as BedrockTool } from '@aws-sdk/client-bedrock-runtime';

export type APIType =
  | 'anthropic'
  | 'chatgpt'
  | 'responses_api'
  | 'bedrock'
  | 'google'
  | 'claude-agent'
  | 'chatgpt-subscription'
  | 'agy'
  | 'ds01-dummy-system';

/** Type-safe tool definition overrides for each API type */
export interface APIToolOverrides {
  anthropic?: Anthropic.Beta.BetaToolUnion;
  chatgpt?: ChatCompletionTool;
  responses_api?: OpenAI.Responses.Tool;
  bedrock?: BedrockTool;
  google?: unknown;
  'claude-agent'?: Anthropic.Beta.BetaToolUnion;
  'chatgpt-subscription'?: OpenAI.Responses.Tool;
}

/**
 * OAuth credential set for the `chatgpt-subscription` provider (Codex login).
 * Backend-owned: only the sign-in RPCs and the token refresher write it —
 * `saveAPIDefinition` preserves the stored value regardless of what the
 * frontend sends, because refresh tokens rotate and a stale copy written back
 * would lock the account out (`refresh_token_reused`).
 */
export interface ChatgptOAuthTokens {
  accessToken: string;
  refreshToken: string;
  idToken?: string;
  expiresAt: number; // epoch ms
  accountId: string; // `chatgpt_account_id` claim, sent as the `chatgpt-account-id` header
  planType?: string; // `chatgpt_plan_type` claim: free / plus / pro / business / enterprise / edu
  email?: string;
}

/** One quota bucket reported by `agy usage --json`. */
export interface AgyUsageBucket {
  id: string;
  name: string;
  description?: string;
  /** Quota window identifier (e.g. `'weekly'`, `'5h'`). */
  window: string;
  /** Remaining quota fraction in `[0, 1]`. */
  remainingFraction: number;
  /**
   * ISO-8601 reset timestamp. `agy` reports Unix epoch zero
   * (`'1970-01-01T00:00:00Z'`) when the bucket is untouched (`remainingFraction === 1`).
   */
  resetTime: string;
}

/** One model-family quota group reported by `agy usage --json`. */
export interface AgyUsageGroup {
  name: string;
  description: string;
  buckets: AgyUsageBucket[];
}

/** Account quota snapshot returned by `getAgyUsage`. */
export interface AgyUsageSummary {
  description?: string;
  groups: AgyUsageGroup[];
  /** Epoch ms when the summary was fetched on the server. */
  fetchedAt?: number;
}

export interface APIDefinition {
  id: string;
  apiType: APIType;
  name: string; // User-given display name (e.g., "xAI", "My OpenAI")
  baseUrl: string; // Empty means use apiType default
  apiKey: string;
  icon?: string; // Custom emoji icon (defaults to apiType icon)
  isDefault?: boolean; // Mark as default (non-deletable) definition
  isLocal?: boolean; // Local provider - API key is optional (e.g., Ollama, LM Studio)
  modelsEndpoint?: string; // Custom endpoint for fetching models list (no auth)
  modelsEndpointDisabled?: boolean; // Skip model discovery — only use extraModelIds
  proxyUrl?: string; // CORS proxy URL — when set, SDK traffic routes through this proxy
  proxyAuthToken?: string; // Shared secret sent as X-Proxy-Auth to the CORS proxy (its own auth, not the provider key)
  extraModelIds?: string[]; // Manually-added model IDs not returned by provider discovery
  binaryPath?: string; // claude-agent: full path to the claude executable (empty = SDK bundled). agy: path to the agy executable (empty = `agy` on PATH)
  extraArgs?: string; // claude-agent: extra CLI flags, e.g. "--strict-mcp-config --settings /path". agy: extra `agy acp` flags, split on whitespace
  oauth?: ChatgptOAuthTokens; // chatgpt-subscription: Codex login tokens (see ChatgptOAuthTokens)
  advancedSettings?: {
    pruneThinking?: boolean; // Strip thinking/reasoning blocks from messages before latest user message
    pruneEmptyText?: boolean; // Strip empty text blocks from messages before latest user message
    isSubscription?: boolean; // Flat-rate subscription — all cost tracked as $0
    enforceGenuineAnthropic?: boolean; // Reject responses with zero cache activity or unsigned thinking blocks
    reasoningDialect?: ReasoningDialect; // Reasoning wire shape for models this definition serves; per-model metadata wins unless overridden
    reasoningDialectOverride?: boolean; // Beat per-model metadata with the definition's dialect — for gateways that normalize every model they serve. Implied by the `openrouter` dialect.
    /** @deprecated Superseded by `reasoningDialect`; `true` still resolves to `'thinking-object'`. */
    deFactoThinking?: boolean;
    nudgeThinking?: boolean; // Append "<<WITH THINKING STEPS>>" to last user message
    mandateCoT?: boolean; // Reject responses without chain-of-thought reasoning tokens
    treatEmptyOutputAsError?: boolean; // Reject turns that produce empty text and no tool calls
    treatFallbackAsError?: boolean; // claude-agent / anthropic: surface a fallback handoff as a turn error instead of an inline notice
    useServerSideFallbacks?: boolean; // anthropic: opt into server-side model fallback (`fallbacks: 'default'`)
    enableCacheDiagnostics?: boolean; // anthropic / responses_api: request server-side prompt-cache miss diagnostics
    useStreamAccumulator?: boolean; // Build result from stream events instead of stream.finalResponse() — for Responses API providers that return empty finalResponse
    // Provider accepts the flex/batch service tier param (OpenAI service_tier,
    // Gemini serviceTier). When false (default), the project's flex toggle is a
    // no-op for this provider so we don't send unknown fields to compatible APIs
    // (Doubao, DeepSeek, aihubmix, etc.) that may error or silently drop them.
    flexTierSupported?: boolean;
    /** Strategy for injecting queued user messages during an active agentic loop. */
    midLoopUserMessageMode?: MidLoopUserMessageMode;
  };
  createdAt: Date;
  updatedAt: Date;
}

export type MidLoopUserMessageMode =
  | 'default'
  | 'beside-tool-result'
  | 'append-to-tool-result'
  | 'mid-system-message'
  | 'synthetic-assistant-bridge'
  | 'stream-input'
  | 'not-supported';

/** Resolved concrete strategy (never `'default'`). */
export type ResolvedMidLoopUserMessageMode = Exclude<MidLoopUserMessageMode, 'default'>;

export type ChatQueuePauseReason = 'error' | 'aborted' | 'soft_stopped' | 'max_iterations';

export interface QueuedMessageItem {
  id: string;
  content: string;
  attachments?: MessageAttachment[];
  createdAt: number; // epoch ms
}

export interface QueuedAttachmentSummary {
  id: string;
  type: MessageAttachment['type'];
  mimeType: string;
  fileName?: string;
  size?: number;
}

/** Lightweight wire view broadcast via LoopEvent (omits heavy attachment base64 data). */
export interface QueuedMessageSummary {
  id: string;
  content: string;
  attachments?: QueuedAttachmentSummary[];
  createdAt: number;
}

export interface ChatQueueState {
  items: QueuedMessageItem[];
  /**
   * True when a loop terminated with error / aborted / soft_stopped / max_iterations
   * while items remained in the queue. Prevents auto-drain until the user explicitly
   * clicks "Send all" or sends/resumes a loop.
   */
  paused: boolean;
  pauseReason?: ChatQueuePauseReason;
}

/**
 * Reasoning mode classification for models
 */
export type ModelReasoningMode =
  | 'always' // o-series, grok-4: reasoning can't be disabled
  | 'optional' // gpt-5, grok-3-mini: user can toggle via params
  | 'none'; // Most models, gpt-5-chat, grok-4-non-reasoning

export type ReasoningEffort =
  'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined;
export type ReasoningSummary = 'auto' | 'concise' | 'detailed' | 'omit' | undefined;
export type GptCacheTtl = '30m' | '12h';

/**
 * Server-reported prompt-cache diagnosis for a single API turn (Anthropic
 * `cache-diagnosis-2026-04-07` or OpenAI Responses `prompt_cache_diagnostics`).
 */
export interface CacheDiagnostics {
  status: 'hit' | 'miss' | 'not_found' | 'unavailable';
  /** Provider-reported miss reason (e.g. `system_changed`, `tools_changed`, `input_changed`). */
  reason?: string;
  /** Approximate input tokens that missed cache due to divergence. */
  missedTokens?: number;
  /** OpenAI Responses: raw token count of the reusable prefix in the compared response. */
  comparisonReusableTokens?: number;
  /** Provider response id this turn was compared against. */
  comparedToId?: string;
}

/**
 * Reasoning wire shapes on the OpenAI-compatible Chat Completions transport.
 * Every OpenAI-compatible vendor invented its own; the shapes are mutually
 * exclusive and several providers reject a request carrying two of them.
 *
 * - `openai` — `reasoning_effort: 'high'`. OpenAI, xAI, Kimi K3.
 * - `thinking-object` — `thinking: { type: 'enabled' | 'disabled' }`. DeepSeek,
 *   GLM/Zhipu, MiMo, Doubao, Ernie. (Doubao's `budget_tokens` is not sent.)
 * - `enable-thinking` — `enable_thinking: boolean`. Qwen/DashScope, Kimi K2.x.
 *   (Qwen's `thinking_budget` is not sent.) Moonshot 400s if `reasoning_effort`
 *   rides along, so this shape is always emitted alone.
 * - `openrouter` — `reasoning: { effort | max_tokens, enabled }`, plus the
 *   `reasoning_details` round-trip. Chat Completions only; the Responses API has
 *   its own native `reasoning` field and ignores this value.
 */
export type ReasoningDialect = 'openai' | 'thinking-object' | 'enable-thinking' | 'openrouter';

/**
 * Vendor switches that keep earlier turns' reasoning in context:
 * - `clear_thinking`: GLM 4.7+, `thinking.clear_thinking: false`
 * - `thinking_keep`: Kimi K2.6, `thinking.keep: "all"`
 * - `preserve_thinking`: Qwen, `preserve_thinking: true`
 * - `reasoning_context`: OpenAI Responses, `reasoning.context: "all_turns"`
 */
export type ReasoningHistoryParam =
  'clear_thinking' | 'thinking_keep' | 'preserve_thinking' | 'reasoning_context';

/**
 * OpenAI response-length control. Responses API nests it under `text.verbosity`,
 * Chat Completions takes it top-level. Gated per model by `supportsVerbosity`.
 */
export type Verbosity = 'low' | 'medium' | 'high' | undefined;

/**
 * Anthropic-specific reasoning configuration
 */
export type AnthropicReasoningMode =
  | 'budget-based' // Uses budget_tokens parameter
  | 'none'; // No reasoning support

/** Token prices in USD per 1M tokens; `undefined` falls back to the next layer. */
export interface PriceFields {
  inputPrice?: number;
  outputPrice?: number;
  cacheReadPrice?: number;
  cacheWritePrice?: number;
  reasoningPrice?: number;
}

export interface ContextPricingTier extends PriceFields {
  /** Tier applies when the prompt is strictly above this many tokens */
  thresholdTokens: number;
}

export interface ScheduledPrice extends PriceFields {
  /** First UTC day the price applies, `YYYY-MM-DD` */
  effectiveFrom: string;
  contextPricingTiers?: ContextPricingTier[];
}

/**
 * Comprehensive model metadata including pricing, capabilities, and provider-specific quirks
 */
export interface ModelMetadata {
  // === Context & Limits ===
  /** Max input context window in tokens */
  contextWindow?: number;

  /** Max output/completion tokens */
  maxOutputTokens?: number;

  // === Pricing (per 1M tokens in USD, or per-unit for images/requests). 0 means free, undefined means unable to find data ===

  /** Input/prompt token price per 1M tokens */
  inputPrice?: number;

  /** Output/completion token price per 1M tokens */
  outputPrice?: number;

  /** Cached input read price per 1M tokens */
  cacheReadPrice?: number;

  /** Cache write price per 1M tokens */
  cacheWritePrice?: number;

  /** Internal reasoning token price per 1M tokens */
  reasoningPrice?: number;

  /** Per web search request price in USD */
  webSearchPrice?: number;

  /** Per-request base price in USD (e.g., Perplexity charges per request) */
  requestPrice?: number;

  /**
   * Prompt-length pricing tiers, ascending by `thresholdTokens`. A request whose
   * prompt (input + cache read + cache write) is above a tier's threshold bills
   * every token of that request at the highest such tier; fields a tier leaves
   * unset fall back to the base price. Applied by `resolveModelPricing`.
   */
  contextPricingTiers?: ContextPricingTier[];

  /**
   * Dated price changes. The base fields are the price before the first entry;
   * every entry whose date has arrived overrides the fields it sets, in date
   * order (its `contextPricingTiers` replace the current tiers, so `[]` clears
   * them). Applied by `resolveModelPricing`.
   */
  priceSchedule?: ScheduledPrice[];

  // === Reasoning Capabilities ===
  /**
   * Reasoning mode classification
   * - 'always': Model always reasons, can't be disabled (o-series, grok-4)
   * - 'optional': Reasoning can be toggled via parameters (gpt-5, grok-3-mini)
   * - 'none': No reasoning support (most models)
   */
  reasoningMode?: ModelReasoningMode;

  /**
   * Supported reasoning effort levels for this model.
   * Used by mapReasoningEffort() (OpenAI/xAI) and mapAnthropicEffort() (Claude) to
   * clamp a user-specified effort to something the model accepts.
   * Examples:
   * - o-series: ['low', 'medium', 'high']
   * - gpt-5: ['minimal', 'low', 'medium', 'high']
   * - gpt-5.2/5.4/5.5: ['none', 'low', 'medium', 'high', 'xhigh']
   * - grok-3-mini: ['low', 'high']
   * A leading `none` means the toggle can actually switch reasoning off; without
   * it, toggle off sends the lowest level (`effortWhenOff`).
   * - Claude Opus 4.7+/Sonnet 5/Fable 5/5.1: ['low', 'medium', 'high', 'xhigh', 'max']
   * - Claude Opus 4.6/Sonnet 4.6: ['low', 'medium', 'high', 'max'] (no xhigh)
   */
  supportedReasoningEfforts?: ReasoningEffort[];

  /**
   * Which reasoning wire shape this model speaks on the Chat Completions transport.
   * Resolved by `resolveReasoningDialect` — a value here wins over the API
   * definition's setting, which is what lets Kimi K2.x and K3 coexist in one
   * Moonshot definition. Set `'openai'` explicitly to stop a definition-level
   * dialect from applying to a model that doesn't reason at all.
   */
  reasoningDialect?: ReasoningDialect;

  /**
   * The endpoint 400s when an assistant turn with tool calls comes back without
   * its reasoning (first-party DeepSeek). Reasoning pruning leaves those turns
   * alone, and tool-call turns that never had reasoning (another provider's,
   * or reasoning switched off) get an empty placeholder.
   */
  mandatesReasoningReplay?: boolean;

  /**
   * The vendor setting that makes earlier-turn reasoning count, sent only when
   * `thinkingKeepTurns` asks for history (`-1` or `2+`, see
   * `wantsReasoningHistory`). Without it these vendors drop reasoning from
   * every turn before the last user message, replayed or not.
   */
  reasoningHistoryParam?: ReasoningHistoryParam;

  /**
   * Model's native server-side thinking retention across user turns when no
   * keep-turns override is sent.
   * - `-1`: keeps all previous turns' CoT by default.
   * - `1`: keeps only the current turn (clears/ignores earlier turns by default).
   * - `undefined`: non-thinking model, or unknown (falls back to `1` for safety
   *   when reasoning is active).
   */
  defaultThinkingKeepTurns?: number;

  /**
   * Compatibility override for Rule 1.1 on official endpoints.
   * When `false`, the model does not safely support the official endpoint's
   * newest-model default mid-loop method unconditionally, so Default resolution
   * falls through to Rule 1.2 (CoT-history check) -> Rule 1.3 (`not-supported`).
   */
  supportsOfficialMidLoopUserMessage?: boolean;

  /**
   * @deprecated Superseded by `reasoningDialect`. Still read: `true` resolves to
   * `'thinking-object'` and `false` to `'openai'`.
   */
  deFactoThinking?: boolean;

  // === Feature Support ===
  /** Accepts temperature parameter (some reasoning models ignore it) */
  supportsTemperature?: boolean;

  /** Supports adaptive reasoning (thinking: { type: 'adaptive' }) — Anthropic Opus 4.6, Sonnet 4.6+ */
  supportsAdaptiveReasoning?: boolean;

  /** When true, adaptive mode is forced regardless of `reasoningBudgetTokens` — Anthropic Opus 4.7+. */
  onlyAdaptiveReasoning?: boolean;

  /**
   * Anthropic: the `thinking.type` that switches thinking off on a model that
   * thinks when `thinking` is omitted (Opus 5, Sonnet 5). Unset on models whose
   * default is off, where omitting the field already means no thinking.
   * Always-on models (`reasoningMode: 'always'`) can't switch it off and get
   * their lowest effort instead.
   */
  thinkingOffType?: 'disabled';

  /** Accepts the OpenAI `verbosity` parameter — GPT-5 family only; gpt-4.x and the o-series reject it. */
  supportsVerbosity?: boolean;

  /**
   * Which hosted web-search tool shape the Responses endpoint expects. Defaults
   * to the GA `web_search`; `web_search_preview` is the legacy alias that the
   * GPT-5 family and the ChatGPT/Codex backend reject outright, so set it only
   * for an older or third-party endpoint that still wants it.
   */
  webSearchTool?: 'web_search' | 'web_search_preview';

  /** Supports function/tool calling */
  supportsTools?: boolean;
}

export interface ModelKnowledge extends ModelMetadata {
  /* Conditions to match a api / model pair to the metadata. it is interpret like or - and - or condition structure:
     1. If a model
     
     If a model's Id matched any of the conditions in this matches field, it is considered matching this metadata
     2. 
  */
  matches: {
    apiType: APIType[]; // Any of the apiType (usually for ChatGPT compatible apis, which usually support both chat-completions and responses)
    endpoint?: Array<RegExp | string>; // Any of the RegExp matches the endpoint,
    modelIdExact?: string[]; // modelId any of the string. Array is used so modelAlias is supported for example ["opus", "claude-opus-4-5-20251101"]
    modelIdFuzz?: {
      modelIdPrefix?: string;
      modelIdPostfix?: string;
      unreliable?: boolean;
    }[];
  }[];
}

export interface Model extends ModelMetadata {
  id: string;
  name: string;
  apiType: APIType;

  matchedMode?: 'exact' | 'fuzz' | 'unreliable' | 'default';
  /** Base model ID for providers with aliasing (e.g., Bedrock inference profiles) */
  baseModelId?: string;
  /** Region codes for Bedrock cross-region inference profiles (e.g., ["us-east-1", "us-west-2"]) */
  region?: string[];
}

// Project types
export interface Project {
  id: string;
  name: string;
  icon?: string; // Emoji
  createdAt: Date;
  lastUsedAt: Date;
  systemPrompt: string;
  preFillResponse: string;
  apiDefinitionId: string | null; // null = not configured
  modelId: string | null; // null = not configured
  webSearchEnabled: boolean;
  temperature: number | null;
  maxOutputTokens: number;
  // Anthropic reasoning
  enableReasoning: boolean;
  reasoningBudgetTokens: number;
  thinkingKeepTurns?: number; // undefined = model default, -1 = "all", 0+ = keep N turns
  // Client-side counterpart to `thinkingKeepTurns`. When true AND
  // `thinkingKeepTurns` is set to a number >= 0, strip thinking blocks older
  // than the N-th-from-last user text msg locally before calling the API.
  // No effect if `thinkingKeepTurns` is undefined or -1.
  pruneThinkingBeforeApiCall?: boolean;
  // OpenAI/Responses API reasoning
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'; // undefined = auto
  reasoningSummary?: 'auto' | 'concise' | 'detailed' | 'omit'; // undefined = default
  // OpenAI response-length control. Only sent to models with `supportsVerbosity`.
  verbosity?: Verbosity;
  // Message metadata settings
  sendMessageMetadata?: boolean | 'template';
  metadataTimestampMode?: 'utc' | 'local' | 'relative' | 'disabled';
  metadataIncludeModelName?: boolean;
  metadataIncludeContextWindow?: boolean;
  metadataIncludeCost?: boolean;
  metadataTemplate?: string;
  metadataNewContext?: boolean;

  // Tool configuration (new unified format)
  enabledTools?: string[]; // ['memory', 'javascript', 'filesystem']
  toolOptions?: Record<string, ToolOptions>; // Per-tool options, e.g., { memory: { useSystemPrompt: true } }

  // Disable streaming (use non-streaming API calls)
  disableStream?: boolean;
  // Use 1h cache TTL on Anthropic cache_control breakpoints (default 5m).
  // Only honored when apiType === 'anthropic'.
  useAnthropicOneHourCache?: boolean;
  // Place explicit `prompt_cache_breakpoint` markers on OpenAI GPT requests
  // (`prompt_cache_options.mode = 'explicit'`) using the same 4-slot layout as Anthropic.
  useGptPromptCacheBreakpoints?: boolean;
  // Minimum prompt-cache lifetime for OpenAI GPT (`prompt_cache_options.ttl`, gpt-5.6+).
  // Undefined leaves it unset (provider default); '12h' is Responses API only.
  gptCacheTtl?: GptCacheTtl;
  // Strip line numbers from filesystem/memory/grep tool output
  noLineNumbers?: boolean;
  // Show the new-chat box's 📄 "send as file" button (needs the filesystem tool).
  // UI only; the engine never reads it.
  showSendAsFileButton?: boolean;
  // Scope for the per-request cache-routing key (OpenAI `prompt_cache_key`,
  // Anthropic `metadata.user_id`). 'project' (default) maximizes cache hits
  // across every chat in the project; 'chat' isolates routing per chat —
  // including each minion sub-loop, since they run with their own chatId.
  cacheRoutingScope?: 'project' | 'chat';
  // Opt into the provider's discounted/lower-priority service tier when supported.
  // Honored only when the active APIDefinition has advancedSettings.flexTierSupported.
  // OpenAI: sets `service_tier: 'flex'`. Gemini: sets `serviceTier: 'flex'`.
  // Cost calc applies a 0.5× token-price multiplier when active.
  flexTierEnabled?: boolean;
  // Remote VFS configuration
  remoteVfsUrl?: string; // URL of remote VFS backend
  remoteVfsPassword?: string; // Server-wide password
  /** @deprecated E2E encryption removed — kept for migration reads */
  remoteVfsEncrypt?: boolean;
  /**
   * Chats kept on top of the project's chat list, most recently pinned first.
   * Lives on the project, not the chat: finding pinned chats from a chat field
   * would mean decrypting every chat in the project. Absent when nothing is
   * pinned. Written only through `UnifiedStorage.updatePinnedChats`
   * (`setChatPinned`, the unpin after `deleteChat`, the stale-id prune in
   * `listChats`), never through `patchProject`. An id whose chat is gone can
   * linger until the next `listChats` drops it.
   */
  pinnedChatIds?: string[];
}

// Chat pending state types
export interface ChatPendingState {
  type: 'userMessage' | 'forkMessage';
  content: {
    message: string;
    attachments?: MessageAttachment[]; // Processed attachments (base64)
  };
}

/**
 * How the chat layer's resolved system prompt relates to the project's.
 * - 'project' / undefined — `project.systemPrompt` is the base; the chat's
 *   persona / prompt-file / inline fields are ignored entirely.
 * - 'replace' — the chat layer IS the base; `project.systemPrompt` is dropped.
 * - 'append' — `project.systemPrompt`, then the chat layer's resolved text.
 * Tool system prompts are appended after whichever base wins, unchanged.
 */
export type ChatSystemPromptMode = 'project' | 'replace' | 'append';

/**
 * Chat-level override layer, resolved between the project defaults and the
 * runtime loop options. Scoped to "agent identity" — who the agent is and how
 * it thinks — rather than transport or provider knobs. `undefined` at any
 * field defers to the project.
 *
 * Stored as ONE nested object on purpose. `patchChat` merges shallowly at the
 * top level, so patching `agentConfig` replaces the whole bundle: the settings
 * form submits the full object and omission means cleared, with no `unset`
 * bookkeeping per field. Clearing the layer is `unset: ['agentConfig']`.
 * Do NOT teach `patchChat` to deep-merge — that would make sub-field clears
 * impossible to express.
 *
 * Accepted cost of the wholesale replace: two concurrent writers to
 * `agentConfig` clobber each other. Only the chat settings UI writes this
 * layer; the running loop patches top-level token totals, which never collide.
 *
 * `''` is a value, not "inherit", for `prePersonaSystemPromptFile` (disables
 * the pre-persona read) and `nudgeThinking` (disables the nudge).
 * `namespace` is the exception: projects have no namespace, so absent and `''`
 * both mean the root VFS.
 */
export interface ChatAgentConfig {
  systemPromptMode?: ChatSystemPromptMode;
  /** Persona name → reads `/minions/<persona>.md` from the ROOT VFS. */
  persona?: string;
  /** VFS namespace for every VFS-touching tool in this chat. '' / undefined = root. */
  namespace?: string;
  /** undefined = `/minions/_global.md` (optional); '' = off; other = required. */
  prePersonaSystemPromptFile?: string;
  /** VFS path(s) read and appended after the persona block, in order. */
  systemPromptFile?: string | string[];
  /** Inline text appended after the persona block, before the prompt files. */
  systemPrompt?: string;
  /** Narrowing override — always intersected with `project.enabledTools`. */
  enabledTools?: string[];
  temperature?: number;
  maxOutputTokens?: number;
  enableReasoning?: boolean;
  reasoningBudgetTokens?: number;
  reasoningEffort?: ReasoningEffort;
  verbosity?: Verbosity;
  webSearchEnabled?: boolean;
  /** Positive polarity (true = show). Wins over `project.noLineNumbers`. */
  fileLineNumbers?: boolean;
  /** '' explicitly disables the nudge even when the apiDef enables it. */
  nudgeThinking?: string;
  thinkingKeepTurns?: number;
  pruneThinkingBeforeApiCall?: boolean;
}

/** True when the chat carries at least one agent-config override. */
export function isEmptyAgentConfig(cfg: ChatAgentConfig | undefined): boolean {
  if (!cfg) return true;
  return !Object.values(cfg).some(v => v !== undefined);
}

/** Header marker predicate: does this chat deviate from its project's agent config? */
export function hasChatAgentOverrides(chat: Pick<Chat, 'agentConfig'>): boolean {
  return !isEmptyAgentConfig(chat.agentConfig);
}

// Chat types
export interface Chat {
  id: string;
  projectId: string;
  name: string;
  summary?: string;
  createdAt: Date;
  lastModifiedAt: Date;
  // Overrides (null = use project default)
  apiDefinitionId: string | null;
  modelId: string | null;
  /**
   * Chat-level agent-identity overrides, resolved between the project and the
   * runtime loop options. `apiDefinitionId` / `modelId` stay top-level: they
   * already mean null-is-inherit and the header renders them from there.
   */
  agentConfig?: ChatAgentConfig;
  /** Source minion chat when this chat was cloned out of one. */
  clonedFromMinionChatId?: string;
  /** The main chat that owned that minion chat. */
  clonedFromChatId?: string;
  //
  messageCount?: number;
  // Cumulative totals (never decrease, even when messages deleted)
  totalInputTokens?: number;
  totalOutputTokens?: number;
  totalReasoningTokens?: number;
  totalCacheCreationTokens?: number;
  totalCacheReadTokens?: number;
  totalCost?: number;
  // Cumulative totals for minion (sub-agent) costs only
  minionTotalInputTokens?: number;
  minionTotalOutputTokens?: number;
  minionTotalReasoningTokens?: number;
  minionTotalCacheCreationTokens?: number;
  minionTotalCacheReadTokens?: number;
  minionTotalCost?: number;
  // Current context window usage (recalculated, can decrease)
  contextWindowUsage?: number;
  // True if any message has unreliable cost calculation
  costUnreliable?: boolean;
  // Fork tracking
  isForked?: boolean;
  forkedFromChatId?: string;
  forkedFromMessageId?: string; // Original message ID where fork occurred
  forkedAtMessageId?: string; // New message ID in this chat (last copied message)
  // Pending state for deferred operations
  pendingState?: ChatPendingState;
  // Checkpoint message ID for context tidy (legacy single ID, migrated to array)
  checkpointMessageId?: string;
  // Checkpoint message IDs for context tidy (accumulated per checkpoint call)
  checkpointMessageIds?: string[];
  // DUMMY System: active hook file name (e.g., 'auto-search')
  activeHook?: string;
  /**
   * Claude Agent SDK session ID (UUID v4). Set on first claude-agent turn.
   * Presence locks the chat to claude-agent — provider switching disabled,
   * edit/fork hidden in UI. See development.md "Claude Agent provider".
   */
  claudeAgentSessionId?: string;
  /**
   * SDK assistant message UUID to rewind to on next user send (via
   * resumeSessionAt). Set by rollback UI / verifyHook-driven retry; cleared
   * once the SDK has accepted the rewind.
   */
  claudeAgentResumeAt?: string;
  /**
   * claude-agent sessions this chat may resume but must NEVER mutate —
   * ancestors shared with a minion chat it was cloned from (or a clone of it).
   * A rewind into a shared ancestor truncates it past the other side's anchor
   * and silently drops that context, so a rewind whose session is listed here
   * branches instead (`shouldForkSession`). Seeded once at clone time and never
   * mutated. See development.md "Claude Agent provider → Fork on branch, not on
   * rollback".
   */
  claudeAgentProtectedSessionIds?: string[];
  /**
   * agy (Antigravity CLI) session id. Set as soon as an agy turn opens its
   * session. agy can't truncate a session in place, so every rewind (edit,
   * rollback, retry, clone at a message) unsets this and parks the session in
   * `agyForkFromSessionId` for the next send to fork. See `canUseAgy` and
   * `managedLoopRewind.ts`.
   */
  agySessionId?: string;
  /**
   * Pending fork source: the session the next agy send forks through ACP
   * `session/fork`, read only while `agySessionId` is unset. Written by tip
   * clones, promoted minions and agy rewinds; consumed (cleared together with
   * `agyForkFromMessageId`) once the new `agySessionId` arrives, after which
   * the source is retired unless another record still names it.
   */
  agyForkFromSessionId?: string;
  /**
   * Where the pending fork of `agyForkFromSessionId` branches:
   * - string: after the turn stamped with this `MessageMetadata.agyMessageId`
   *   (per-turn fork, agy 1.5.28+). The id is valid only against
   *   `agyForkFromSessionId`.
   * - null: before the first turn. The next send opens a fresh session
   *   (`session/new`) and `agyForkFromSessionId` is retired like any fork
   *   source.
   * - undefined: the whole session (tip clones and promotions of unstamped
   *   legacy transcripts).
   * `null` is a stored value. Clearing the field goes through `unset`, since
   * the JSON wire drops undefined.
   */
  agyForkFromMessageId?: string | null;
  /**
   * Set on a chat cloned mid-history out of an agy conversation whose cut
   * can't be expressed as a per-turn fork: complete agy turns from before agy
   * turns were stamped sit after the last stamped one. agy never saw that
   * truncated state, so the agy provider is off limits; any other provider
   * continues from the stored messages.
   */
  agyUnavailable?: boolean;
}

/**
 * What a chat list row shows. `listChats` and `searchChats` send these, not
 * whole chats.
 */
export type ChatSummary = Pick<
  Chat,
  | 'id'
  | 'projectId'
  | 'name'
  | 'summary'
  | 'lastModifiedAt'
  | 'messageCount'
  | 'contextWindowUsage'
  | 'totalCost'
  | 'costUnreliable'
>;

/**
 * Position in a project's chat list (newest first): pass a page's
 * `nextCursor` back as `before` to get the following page. An opaque string
 * on purpose. A structured cursor with a `timestamp` key would be revived
 * into a Date by the WebSocket transport's `binaryReviver`.
 */
export type ChatListCursor = string;

export interface ChatListPage {
  /** Newest first. Pinned chats appear here too, in their own place. */
  chats: ChatSummary[];
  /** Absent on the last page. */
  nextCursor?: ChatListCursor;
  /**
   * The project's pinned chats in pin order (most recently pinned first).
   * Present, possibly empty, only on the first page (no `before`).
   */
  pinned?: ChatSummary[];
}

/** `searchChats` answer: matching chats, pinned ones first, then newest first. */
export interface ChatSearchResult {
  chats: ChatSummary[];
  /** More chats match than `limit` allowed; the caller should narrow the query. */
  truncated: boolean;
}

export type MessageRole = 'user' | 'assistant' | 'system';

export interface MessageContent<T> {
  type: 'text';
  content: string; // Pure text for display (from StreamResult.textContent)
  modelFamily?: APIType; // Which API created this message
  fullContent?: T; // Provider-specific blocks (for caching/replay)
  /**
   * Pre-extracted tool_use blocks. Populated backend-side at every point a
   * message crosses the protocol boundary (`message_created` events,
   * `attachChat` snapshot phase, persisted reads). The frontend reads this
   * field instead of re-running the provider-specific parser at render time
   * — Phase 1.8 leak fix to keep `extractToolUseBlocks` and the API client
   * shapes off the React render path.
   *
   * Distinct from `toolCalls`: that field stores the *cross-model
   * reconstruction* on assistant messages saved by the agentic loop, while
   * `toolUseBlocks` is whatever the active provider response actually
   * contains. The frontend prefers `toolUseBlocks ?? toolCalls ?? []`.
   *
   * Computed fresh, never persisted — `GremlinServer` strips this field
   * before storage writes via `prepareMessageForWire` so the canonical row
   * format stays unchanged.
   */
  toolUseBlocks?: ToolUseBlock[];
  toolCalls?: ToolUseBlock[]; // Model-agnostic tool_use blocks (for cross-model reconstruction)
  toolResults?: ToolResultBlock[]; // Model-agnostic tool_result blocks (for cross-model reconstruction)
  renderingContent?: RenderingBlockGroup[]; // Pre-grouped blocks for UI rendering
  attachmentIds?: string[]; // References to attachment records
  originalAttachmentCount?: number; // Number of attachments when message was sent (for tracking deleted attachments)
  stopReason?: MessageStopReason; // Why message ended (end_turn, max_tokens, etc.)
  injectedFiles?: StoredInjectedFile[]; // Files for API-client-level block construction, placed before the text
  injectedFilesAfter?: StoredInjectedFile[]; // Same, but placed after the text block
  injectionMode?: InjectionMode; // How API client should render both injected-file arrays
  /**
   * True when this user message was drained from the message queue and injected
   * mid-loop (between tool results and the next model step). Informational for UI
   * badges, inspector, and `contextTidy`; wire serialization detects any user
   * turn immediately following a tool-results message.
   */
  injectedMidLoop?: boolean;
}

export type InjectionMode = 'inline' | 'separate-block' | 'as-file' | 'mock-tool-call';

/** Injected file as stored on a message; preamble/postamble replace the default framing. */
export interface StoredInjectedFile {
  path: string;
  content: string;
  preamble?: string;
  postamble?: string;
}

/** One injected file an edit carries from the original message into its replacement. */
export interface CarriedInjectedFile {
  path: string;
  /** The file bar's text. For `inline` it is also exactly what the model read. */
  display: string;
  /** Raw entry the API client frames itself; absent for `inline`. */
  entry?: StoredInjectedFile;
}

/**
 * The injected files of a message being edited, as the composer holds them.
 * Sent with the replacement message so it reaches the model the way the
 * original did.
 */
export interface CarriedInjection {
  mode: InjectionMode;
  before: CarriedInjectedFile[];
  after: CarriedInjectedFile[];
  /** `inline` only: the original put `=== end of files ===` after the leading batch. */
  endMarker: boolean;
}

// Attachment types
export type AttachmentKind = 'image' | 'document' | 'audio' | 'video' | 'text';

export interface MessageAttachment {
  id: string;
  type: AttachmentKind;
  mimeType: string;
  data: string; // base64 encoded file data
  filename?: string; // original filename; absent on legacy image rows
  size?: number; // original decoded byte size; absent on legacy image rows
}

export interface MessageMetadata {
  /** Model id the request was sent with. */
  model?: string;
  /**
   * Model id the provider reported as having served the response. Absent for
   * providers whose wire format carries none (Bedrock) and on messages written
   * before this field existed. Differs from `model` when an alias resolved to
   * a dated snapshot or a gateway re-routed the call.
   */
  servedModel?: string;
  /** Provider-assigned response id (Anthropic `msg_...`, OpenAI Responses `resp_...`). */
  providerResponseId?: string;
  /** Server-reported prompt-cache diagnosis when cache diagnostics are enabled. */
  cacheDiagnostics?: CacheDiagnostics;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
  webSearchCount?: number;

  // Feature 1: Pricing - total cost calculated at message creation time
  messageCost?: number; // Total calculated cost at message time
  contextWindow?: number; // Model's max context window in tokens
  contextWindowUsage?: number; // Model's context window usage in tokens
  costUnreliable?: boolean; // True if cost calculation may be inaccurate
  /** Claude Agent SDK message UUID — target for resumeSessionAt rewinds. */
  claudeAgentMessageUuid?: string;
  /**
   * Claude Agent SDK session that owns `claudeAgentMessageUuid` — the session
   * the turn ended in. Rewinds set the chat's `{claudeAgentSessionId,
   * claudeAgentResumeAt}` pair from this so the anchor is always sought in the
   * session that actually contains it. Absent on messages written before this
   * field existed; the client's send-time fallback resolves those.
   */
  claudeAgentSessionId?: string;
  /**
   * agy ACP `messageId` of the last message or thought chunk of the turn (a
   * positional `step-N`). Stamped only on successful agy turns, never on
   * aborted partials, failed turns or refusals. The id names a fork point in
   * the owning row's current session (`agySessionId ?? agyForkFromSessionId`)
   * and means nothing against any other session; a rewind writes it to
   * `agyForkFromMessageId`.
   */
  agyMessageId?: string;
}

export interface Message<T> {
  id: string;
  role: MessageRole;
  content: MessageContent<T>;
  timestamp: Date;
  metadata?: MessageMetadata;
  attachments?: MessageAttachment[]; // Loaded from storage when needed for API calls
  /**
   * True for assistant messages synthesized by the agentic loop's abort path
   * — the model was streaming when the user hard-aborted, and we kept the
   * partial output for display only. Chats whose last message is `incomplete`
   * are locked from continuation until the user resolves the tail (delete
   * the message or roll back to a checkpoint). Enforced via
   * `assertChatNotLockedByIncompleteTail()`. Chats on providers that own the
   * tool loop (claude-agent, agy) are also refused a plain follow-up after a
   * stopped, failed or unanswered tail (`getManagedLoopFollowUpLock`).
   */
  incomplete?: boolean;
}

// UI types
export interface TokenUsage {
  input: number;
  output: number;
  reasoning?: number;
  cacheCreation?: number;
  cacheRead?: number;
  cost?: number;
}

// Attachment Manager types
export interface AttachmentInfo {
  id: string;
  messageId: string;
  timestamp: Date;
}

export interface AttachmentSection {
  chatId: string;
  chatName: string;
  chatTimestamp: Date;
  projectId: string;
  projectName: string;
  projectIcon: string;
  attachments: AttachmentInfo[];
}

// Client-side tool types
export interface ToolUseBlock {
  type: 'tool_use';
  id: string; // toolu_xxxx
  name: string; // e.g., 'memory', 'ping'
  input: Record<string, unknown>;
}

export interface ToolResultBlock {
  type: 'tool_result';
  tool_use_id: string;
  name?: string;
  content: string;
  is_error?: boolean;
}

export interface ToolResult {
  content: string;
  isError?: boolean;
  /** Signal to break the agentic loop */
  breakLoop?: {
    returnValue?: string;
  };
  /** Signal that a checkpoint was set — triggers auto-continue after turn ends */
  checkpoint?: boolean;
  /** Signal to change the active DUMMY hook for this chat (string = activate, null = deactivate) */
  activeHook?: string | null;
  /** Chat metadata changes to propagate (name/summary updates via metadata tool) */
  chatMetadata?: { name?: string; summary?: string };
  /** Nested rendering groups from tool's internal work (transferred to ToolResultRenderBlock) */
  renderingGroups?: RenderingBlockGroup[];
  /** Token/cost totals incurred by this tool (e.g., minion sub-agent API costs) */
  tokenTotals?: import('./content').TokenTotals;
}

/**
 * One edit to an in-flight assistant reply's `RenderingBlockGroup[]`, as
 * journaled by `StreamingContentAssembler.takeOps()` and applied by
 * `applyStreamingGroupsOps`. A batch of ops carries only what changed since
 * the previous batch, so a streaming update costs the chunk, not the reply.
 *
 *   - `reset` empties the groups (a new loop iteration starts a new reply).
 *   - `add` opens group `g` when `g === groups.length`, or pushes onto the
 *     last group when `g === groups.length - 1`. `block` is the full block.
 *   - `append` extends `.text` (text block) or `.thinking` (thinking block)
 *     of block `b` in group `g`, which need not be the last block.
 *   - `put` replaces block `b` in group `g` wholesale (web search results,
 *     fetch titles, tool-result annotations).
 */
export type StreamingGroupsOp =
  | { op: 'reset' }
  | {
      op: 'add';
      g: number;
      category: RenderingBlockGroup['category'];
      block: RenderingContentBlock;
    }
  | { op: 'append'; g: number; b: number; text: string }
  | { op: 'put'; g: number; b: number; block: RenderingContentBlock };

/**
 * Discriminated delta payload describing how a tool's `renderingGroups` change
 * frame-over-frame. The minion tool emits these instead of full per-chunk
 * snapshots; `agenticLoopGenerator` forwards them onto the wire as
 * `tool_groups_delta` events and `LoopRegistry` applies them server-side so
 * `attachChat` rehydration can emit a single `tool_groups_snapshot`.
 *
 *   - `init` carries the static `infoGroup` plus any seed state. Emitted once
 *     per tool call. The other delta kinds assume the receiver has applied an
 *     `init` first (or a `snapshot` from attach replay).
 *   - `streaming_ops` edits `streamingGroups` with the child loop's own
 *     streaming ops (see `StreamingGroupsOp`). `accumulatedGroups` and
 *     `infoGroup` stay stable.
 *   - `message_finalized` rolls the in-flight `streamingGroups` into
 *     `accumulatedGroups` when a sub-message finalizes. Carries the
 *     authoritative `accumulatedGroups` and the next `streamingGroups`
 *     (usually empty — the next ops rebuild it from scratch).
 */
export type ToolGroupsDelta =
  | {
      kind: 'init';
      infoGroup: RenderingBlockGroup;
      accumulatedGroups: RenderingBlockGroup[];
      streamingGroups: RenderingBlockGroup[];
    }
  | { kind: 'streaming_ops'; ops: StreamingGroupsOp[] }
  | {
      kind: 'message_finalized';
      accumulatedGroups: RenderingBlockGroup[];
      streamingGroups: RenderingBlockGroup[];
    };

/**
 * Event yielded by tool generators during execution. `groups_delta` is the
 * streaming path used by the minion tool: `agenticLoopGenerator` translates
 * it into a wire-level `tool_groups_delta` event and `LoopRegistry` replays
 * the assembled state on attach via `tool_groups_snapshot`.
 */
export type ToolStreamEvent = { type: 'groups_delta'; delta: ToolGroupsDelta };

/**
 * Return type for ClientSideTool.execute.
 * Tools can return a simple Promise (no streaming) or an AsyncGenerator (with streaming updates).
 * Phase 3 will convert all tools to generators; during transition both are supported.
 */
export type ToolExecuteReturn =
  Promise<ToolResult> | AsyncGenerator<ToolStreamEvent, ToolResult, void>;

// === Tool Option Types ===

/** Reference to a specific API definition and model */
export interface ModelReference {
  apiDefinitionId: string;
  modelId: string;
}

/** Tool option value types - boolean, number, string, model reference, or model reference list */
export type ToolOptionValue = boolean | number | string | ModelReference | ModelReference[];

/** Per-tool options - keyed by option ID */
export type ToolOptions = Record<string, ToolOptionValue>;

/** Base interface for all tool option definitions */
interface BaseToolOption {
  id: string;
  label: string;
  subtitle?: string;
  /** Only show this option when a sibling option matches the given value(s) */
  visibleWhen?: { optionId: string; value: ToolOptionValue | ToolOptionValue[] };
}

/** Boolean toggle option (existing behavior) */
export interface BooleanToolOption extends BaseToolOption {
  type: 'boolean';
  default: boolean;
}

/** Number option (inline number input) */
export interface NumberToolOption extends BaseToolOption {
  type: 'number';
  default: number;
  min?: number;
  max?: number;
}

/** Long text option (textarea with modal editor) */
export interface LongtextToolOption extends BaseToolOption {
  type: 'longtext';
  default: string;
  placeholder?: string;
}

/** Model selector option (API definition + model picker) */
export interface ModelToolOption extends BaseToolOption {
  type: 'model';
  // No default - prepopulated from project when tool first enabled
}

/** Model list option (multiple model references) */
export interface ModelListToolOption extends BaseToolOption {
  type: 'modellist';
}

/** Single-line text option (inline input) */
export interface TextToolOption extends BaseToolOption {
  type: 'text';
  default: string;
  placeholder?: string;
  /** Credential: rendered as a masked input and dropped from project bundle exports. */
  secret?: boolean;
}

/** Box the settings form shows under a select while its choice is picked. */
export interface SelectChoiceNotice {
  tone: 'caution' | 'warning' | 'danger';
  title: string;
  body: string;
}

/** One value of a select option. */
export interface SelectChoice {
  value: string;
  label: string;
  /** Static notice shown under the select while this choice is picked. */
  notice?: SelectChoiceNotice;
  /**
   * Backend capability this choice needs (e.g. `jsEngine:v8-jail`). The form
   * shows why it's unsupported when the backend says so, and records the
   * capability's reported layers under `<optionId>Accepted` when it's picked;
   * picking a choice of the same select without a capability removes that
   * record. Project bundles never carry the record (`acceptedOptionIds`).
   * Capability kinds are resolved in the frontend's `capabilitySupport.ts`.
   */
  capability?: string;
}

/** Select option (single choice from predefined values) */
export interface SelectToolOption extends BaseToolOption {
  type: 'select';
  default: string;
  choices: SelectChoice[];
  /** Map legacy boolean option IDs to select values for backward compat */
  migrateFrom?: { optionId: string; whenTrue: string }[];
}

/** Discriminated union of all tool option types */
export type ToolOptionDefinition =
  | BooleanToolOption
  | NumberToolOption
  | TextToolOption
  | LongtextToolOption
  | ModelToolOption
  | ModelListToolOption
  | SelectToolOption;

/**
 * Type guard: check if option is a boolean option
 */
export function isBooleanOption(opt: ToolOptionDefinition): opt is BooleanToolOption {
  return opt.type === 'boolean';
}

/**
 * Type guard: check if option is a number option
 */
export function isNumberOption(opt: ToolOptionDefinition): opt is NumberToolOption {
  return opt.type === 'number';
}

/**
 * Type guard: check if option is a text option
 */
export function isTextOption(opt: ToolOptionDefinition): opt is TextToolOption {
  return opt.type === 'text';
}

/**
 * Type guard: check if option is a longtext option
 */
export function isLongtextOption(opt: ToolOptionDefinition): opt is LongtextToolOption {
  return opt.type === 'longtext';
}

/**
 * Type guard: check if option is a model option
 */
export function isModelOption(opt: ToolOptionDefinition): opt is ModelToolOption {
  return opt.type === 'model';
}

/**
 * Type guard: check if option is a model list option
 */
export function isModelListOption(opt: ToolOptionDefinition): opt is ModelListToolOption {
  return opt.type === 'modellist';
}

/**
 * Type guard: check if option is a select option
 */
export function isSelectOption(opt: ToolOptionDefinition): opt is SelectToolOption {
  return opt.type === 'select';
}

/** The tool option holding the accepted record of select option `optionId` (see `SelectChoice.capability`). */
export function acceptedOptionId(optionId: string): string {
  return `${optionId}Accepted`;
}

/**
 * The accepted-record options of `definitions`: one per select with capability
 * choices. A record is one user's acceptance on one backend, so project
 * bundles leave them out on export and drop them on import.
 */
export function acceptedOptionIds(definitions: readonly ToolOptionDefinition[]): string[] {
  return definitions.flatMap(def =>
    isSelectOption(def) && def.choices.some(choice => choice.capability)
      ? [acceptedOptionId(def.id)]
      : []
  );
}

/**
 * Type guard: check if a value is a ModelReference (single, not array)
 */
export function isModelReference(value: ToolOptionValue): value is ModelReference {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'apiDefinitionId' in value &&
    'modelId' in value
  );
}

/**
 * Type guard: check if a value is a ModelReference array
 */
export function isModelReferenceArray(value: ToolOptionValue): value is ModelReference[] {
  return (
    Array.isArray(value) &&
    value.every(
      item =>
        typeof item === 'object' && item !== null && 'apiDefinitionId' in item && 'modelId' in item
    )
  );
}

/**
 * Initialize tool options with defaults, prepopulating model options from project.
 * Call this when a tool is first enabled or when accessing options.
 *
 * @param existing - Existing tool options (may be partial)
 * @param optionDefs - Tool's option definitions
 * @param project - Project for model option defaults
 * @returns Complete tool options with all defaults applied
 */
export function initializeToolOptions(
  existing: ToolOptions | undefined,
  optionDefs: ToolOptionDefinition[] | undefined,
  project: { apiDefinitionId: string | null; modelId: string | null }
): ToolOptions {
  if (!optionDefs?.length) return existing ?? {};

  const result: ToolOptions = { ...(existing ?? {}) };

  for (const opt of optionDefs) {
    if (result[opt.id] !== undefined) continue; // Already has value

    if (opt.type === 'model') {
      // Prepopulate from project (only if project has a model configured)
      if (project.apiDefinitionId && project.modelId) {
        result[opt.id] = {
          apiDefinitionId: project.apiDefinitionId,
          modelId: project.modelId,
        };
      }
      // If project has no model, leave undefined - UI will require selection
    } else if (opt.type === 'modellist') {
      result[opt.id] = [];
    } else if (opt.type === 'select' && opt.migrateFrom) {
      // Check legacy boolean keys before applying default
      let migrated = false;
      for (const rule of opt.migrateFrom) {
        if (result[rule.optionId] === true) {
          result[opt.id] = rule.whenTrue;
          migrated = true;
          break;
        }
      }
      if (!migrated) result[opt.id] = opt.default;
    } else {
      result[opt.id] = opt.default;
    }
  }

  return result;
}

/** Factory that creates a VfsAdapter for a given namespace */
export type VfsAdapterFactory = (
  namespace?: string
) => import('../../services/vfs/vfsAdapter').VfsAdapter;

/** Context passed to tool execute function */
export interface ToolContext {
  projectId: string;
  chatId?: string;
  namespace?: string;
  noLineNumbers?: boolean;
  /** Loop-level override for line-number display; positive (true = show). Wins over noLineNumbers. */
  fileLineNumbers?: boolean;
  /** Pre-bound adapter using the context's namespace */
  vfsAdapter: import('../../services/vfs/vfsAdapter').VfsAdapter;
  /** Factory to create adapters for other namespaces */
  createVfsAdapter: VfsAdapterFactory;
  /**
   * Hard-abort signal for the agentic loop. Tools should honor this when
   * doing long-running work. PR 5 wires it into agenticLoopGenerator and the
   * tool implementations. PR 3 threaded the field through.
   */
  signal: AbortSignal;
  /**
   * Identifier of the running loop, when one has been minted by the backend.
   * Tools that spawn sub-loops (e.g. `minionTool`) forward this as the child's
   * `parentLoopId` so the LoopRegistry can group parent/child runs.
   */
  loopId?: string;
  /**
   * Minion nesting depth of the loop this context belongs to. 0 (or absent)
   * for a top-level chat; a minion spawned from a depth-N loop runs at N+1.
   * `minionTool` reads this to enforce its hard nesting cap and to gate
   * whether the child it spawns is even offered the `minion` tool.
   */
  minionDepth?: number;
  /**
   * Persona set this loop may delegate to when it spawns minions (the
   * "ceiling" for per-call persona allowlisting). `undefined` = unrestricted
   * (top-level chat). `minionTool` validates a spawned minion's persona and
   * its onward `availablePersonas` grant against this set, and narrows it for
   * the child. Mirrors the `minionDepth` capability-threading.
   */
  minionAvailablePersonas?: string[];
  /**
   * Injected backend dependencies. Tools read storage / encryption / api /
   * tool registry from the context instead of importing module-level
   * singletons. The agentic loop's `ToolContext` construction site always
   * populates these from `options.deps` (which `GremlinServer.init()` builds
   * from its `InitParams`), so the worker-mode singleton init-order bug
   * cannot reach tools through this surface. Phase 3 of the singleton
   * encapsulation refactor migrates the API clients and `vfsService` next;
   * Phase 4 deletes the singleton exports entirely.
   */
  storage: import('../../services/storage/unifiedStorage').UnifiedStorage;
  encryption: import('../../services/encryption/encryptionCore').EncryptionCore;
  vfsService: import('../../services/vfs/vfsService').VfsService;
  apiService: import('../../services/api/apiService').APIService;
  toolRegistry: import('../../services/tools/clientSideTools').ClientSideToolRegistry;
  /**
   * Per-server `LoopRegistry`. Tools that spawn child loops (`minionTool`)
   * register their child here so the sidebar Running Loops UI can show
   * them as indented rows under the parent and abort each one
   * independently. Forwarded from `BackendDeps.loopRegistry` by the
   * agentic loop's `ToolContext` construction site.
   */
  loopRegistry: import('../../engine/LoopRegistry').LoopRegistry;
  /**
   * V8 engines of the `javascript` tool. Server mode only (from
   * `BackendDeps.jsEngines`); absent in worker mode, where V8 modes fail
   * with a "server mode only" result.
   */
  jsEngines?: import('../../services/tools/jsvm/jsEngine').JsEngineRuntime;
}

/** Context passed to system prompt functions for dynamic generation */
export interface SystemPromptContext {
  projectId: string;
  /** Optional - undefined when running standalone/sub-agent loops */
  chatId?: string;
  apiDefinitionId: string;
  modelId: string;
  /** API type of the current API definition (optional for backward compat) */
  apiType?: APIType;
  /** VFS namespace for isolated minion personas */
  namespace?: string;
  /**
   * Persona allowlist for this loop — when set, the minion tool's persona
   * listing injection is filtered to this subset. `undefined` = list all
   * personas (top-level chat). Threaded by `executeMinion` for child loops so
   * a minion only sees the personas it was granted permission to delegate to.
   */
  minionAvailablePersonas?: string[];
  /**
   * VFS adapter factory — uses correct backend (local/remote) for the
   * project. Always populated by the worker / backend before invoking a
   * system prompt generator. VFS access lives only in the worker, so any
   * tool that needs to read project files (memory, minion personas, hook
   * code) reaches them through this factory.
   */
  createVfsAdapter: VfsAdapterFactory;
}

/** Input schema type for tool definitions - includes index signature for SDK compatibility */
export interface ToolInputSchema {
  type: 'object';
  properties: Record<string, unknown>;
  required: string[];
  [key: string]: unknown;
}

/**
 * Standard tool definition format (Anthropic-aligned).
 * API clients translate this to their provider-specific format.
 */
export interface StandardToolDefinition {
  name: string;
  description: string;
  input_schema: ToolInputSchema;
}

/**
 * Settings umbrella for tools the user thinks of as one feature (the
 * `filesystem` and `grep` tools under "Filesystem"). Purely a ProjectSettings
 * layout: each member stays its own tool with its own options.
 */
export interface ToolGroupInfo {
  id: string;
  displayName: string;
  displaySubtitle?: string;
  /**
   * The member the umbrella checkbox mirrors: the umbrella is ticked exactly
   * when this tool is enabled, and the member shows no checkbox of its own.
   */
  primaryTool: string;
}

export interface ClientSideTool {
  name: string;
  /** Display name for UI (e.g., "JavaScript Execution"). Falls back to name if not provided. */
  displayName?: string;
  /** Short UI description shown below the tool toggle in ProjectSettings */
  displaySubtitle?: string;
  /** Settings umbrella this tool renders under. Members of a group are listed next to each other in `allTools`. */
  group?: ToolGroupInfo;
  /** Internal tools are not shown in ProjectSettings UI (e.g., 'return' for minions) */
  internal?: boolean;
  /**
   * Complex tools run in a later phase after simple tools complete (e.g., minion
   * sub-agents). Honored by the agentic loop only — the claude-agent bridge runs
   * every call in one flat parallel batch (see development.md, "Phased tool
   * execution for claude-agent").
   */
  complex?: boolean;
  /** Delay (ms) between launching parallel calls of this same tool. First call starts immediately. */
  parallelThrottleMs?: number;
  /**
   * Resolve the throttle group for one parallel call. Calls that resolve to the
   * same group are staggered by `parallelThrottleMs`; different groups launch
   * concurrently. Defaults to the tool name when omitted (every call shares one
   * group). Used by `minion` to scope its stagger to one upstream API definition
   * so unrelated providers don't delay each other.
   */
  getParallelThrottleGroup?(
    input: Record<string, unknown>,
    toolOptions: ToolOptions | undefined,
    context: ToolContext
  ): string | Promise<string>;
  /**
   * Opt this tool into the host-CLI tool bridge. Providers whose CLI owns the
   * tool loop (claude-agent, agy) reach a bridged tool over MCP and its calls
   * run through `executeToolSimple`. Tools whose `ToolResult` only carries
   * `content`/`isError`/`renderingGroups`/`tokenTotals` bridge cleanly. The
   * loop-control signals a CLI turn can't apply mid-flight are collected by
   * the bridge and applied after the turn: `chatMetadata` (the `metadata`
   * tool), `breakLoop.returnValue` (`return`, free-run only) and `activeHook`
   * (`dummy`). `checkpoint` stays off: it restructures the context the CLI
   * owns.
   */
  hostBridgeable?: boolean;
  /** Tool description - can be static string or function for dynamic content */
  description: string | ((options: ToolOptions) => string);
  /** Input schema - can be static or function for dynamic content */
  inputSchema: ToolInputSchema | ((options: ToolOptions) => ToolInputSchema);
  /** Tool-specific boolean options the user can configure per-project */
  optionDefinitions?: ToolOptionDefinition[];
  /**
   * Execute the tool.
   * Returns Promise<ToolResult> for simple tools, or AsyncGenerator for streaming tools.
   * The generator yields ToolStreamEvent during execution and returns ToolResult on completion.
   */
  execute(
    input: Record<string, unknown>,
    toolOptions?: ToolOptions,
    context?: ToolContext
  ): ToolExecuteReturn;
  /**
   * Dynamic API overrides - returns provider-specific tool definition.
   * Return undefined to use standard definition (with resolved description/inputSchema).
   */
  getApiOverride?(
    apiType: APIType,
    toolOptions: ToolOptions
  ): Anthropic.Beta.BetaToolUnion | ChatCompletionTool | OpenAI.Responses.Tool | undefined;
  /**
   * System prompt to inject when tool is enabled.
   * Can be a static string or async function that receives context and toolOptions.
   * Skipped if getApiOverride() returns non-undefined for the current API type.
   */
  systemPrompt?:
    string | ((context: SystemPromptContext, toolOptions: ToolOptions) => Promise<string> | string);
  /** Transform tool input for display in tool_use blocks. Default: JSON.stringify */
  renderInput?: (input: Record<string, unknown>) => string;
  /** Transform tool output for display in tool_result blocks. Default: show raw content */
  renderOutput?: (output: string, isError?: boolean) => string;
  /** Icon for tool_use blocks (emoji/unicode). Default: =' */
  iconInput?: string;
  /** Icon for tool_result blocks (emoji/unicode). Default:  or L based on error state */
  iconOutput?: string;
}

// Minion Chat types

/**
 * How a minion tool result is shaped for the caller: 'text' is the
 * `<minionChatId>` tag line plus the body, 'json' one object with the keys of
 * returnMode 'both'.
 */
export type MinionOutputFormat = 'text' | 'json';

export interface MinionChat {
  id: string;
  parentChatId: string; // The main chat that spawned this minion
  projectId: string;
  createdAt: Date;
  lastModifiedAt: Date;
  totalInputTokens?: number;
  totalOutputTokens?: number;
  totalReasoningTokens?: number;
  totalCacheCreationTokens?: number;
  totalCacheReadTokens?: number;
  totalCost?: number;
  contextWindowUsage?: number;
  costUnreliable?: boolean;
  /** Last message ID of the last successful run, or the message a continue token rolled back to (for rollback on retry) */
  savepoint?: string;
  /** Display name set by the LLM for UI labeling */
  displayName?: string;
  /** Persona name used for this minion chat */
  persona?: string;
  /** API definition ID of the model used (persisted for continuation) */
  apiDefinitionId?: string;
  /** Model ID used (persisted for continuation) */
  modelId?: string;
  /** Tools enabled for this minion (persisted for continuation) */
  enabledTools?: string[];
  /** Whether this minion was granted permission to spawn its own sub-minions (per-call nesting grant, persisted for continuation) */
  allowNesting?: boolean;
  /** Persona set this minion may delegate to (the ceiling for its own minion calls, persisted for continuation) */
  availablePersonas?: string[];
  /** Hook name in /hooks/ for verifying minion output before savepoint advances */
  verifyHook?: string;
  /** Override: enable/disable reasoning for this minion */
  enableReasoning?: boolean;
  /** Override: reasoning budget tokens */
  reasoningBudgetTokens?: number;
  /** Override: reasoning effort level */
  reasoningEffort?: ReasoningEffort;
  /** Override: OpenAI response verbosity */
  verbosity?: Verbosity;
  /** Override: temperature */
  temperature?: number;
  /** Override: max output tokens */
  maxOutputTokens?: number;
  /** Override: file injection mode (inline, separate-block, as-file, mock-tool-call) */
  fileInjectionMode?: string;
  /** Override: inline system prompt appended to minion prompt */
  systemPrompt?: string;
  /** Override: VFS path(s) to system prompt file(s). String or array of strings. */
  systemPromptFile?: string | string[];
  /** Override: VFS path of the pre-persona ("global") prompt file. Default /minions/_global.md; empty string = disabled. */
  prePersonaSystemPromptFile?: string;
  /** Override: thinking-nudge text appended to last user message. Empty string = explicitly off. */
  nudgeThinking?: string;
  /** Override: line-number display (positive; true = show). Applies to injected files and the minion's own reads. */
  fileLineNumbers?: boolean;
  /** Override: thinkingKeepTurns (forwarded to API as server-side context edit). */
  thinkingKeepTurns?: number;
  /** Override: prune thinking blocks client-side before the API call. */
  pruneThinkingBeforeApiCall?: boolean;
  /**
   * Result shape the caller asked for (persisted for continuation). Remote
   * chats keep it too, since it shapes what the caller reads, not what the
   * minion sees. returnMode 'both' results ignore it.
   */
  outputFormat?: MinionOutputFormat;
  /**
   * Human-operated minion (Touch Grass). Set at creation and never flipped:
   * routing follows the chat, so a continuation that omits `remote` stays remote.
   */
  remote?: boolean;
  /** Remote session ID for touch-grass backend (human delegation) */
  remoteSessionId?: string;
  /**
   * Touch Grass user token the remote session is created for (`userToken`, API
   * 2.2), so it lands in that user's inbox. Set when the remote chat is created;
   * changes only while `remoteSessionId` is unset, because an existing session
   * already belongs to one inbox. Routes, doesn't authenticate.
   */
  remoteToken?: string;
  /** Claude Agent SDK session ID (UUID v4). Set on first claude-agent turn. */
  claudeAgentSessionId?: string;
  /** SDK assistant UUID to rewind to on next minion send. Cleared after consumption. */
  claudeAgentResumeAt?: string;
  /**
   * claude-agent sessions this minion chat may resume but must NEVER mutate —
   * ancestors shared with a `Chat` cloned out of it. Seeded on both sides at
   * clone time. See `Chat.claudeAgentProtectedSessionIds`.
   */
  claudeAgentProtectedSessionIds?: string[];
  /** agy session id. Set on the first agy turn; see `Chat.agySessionId`. */
  agySessionId?: string;
  /** Pending agy fork source; see `Chat.agyForkFromSessionId`. */
  agyForkFromSessionId?: string;
  /**
   * Fork point of `agyForkFromSessionId`: string = after that turn, null =
   * fresh session, undefined = whole session. See `Chat.agyForkFromMessageId`.
   */
  agyForkFromMessageId?: string | null;
  /**
   * Verify-hook rejection reason awaiting delivery (verifyFeedback tool option).
   * Appended to the next true-retry message so the model gets a corrective
   * signal instead of a byte-identical resend. Cleared on consumption/success.
   */
  pendingVerifyFeedback?: string;
}

/**
 * Whether a minion chat belongs to a human. `remoteSessionId` covers chats
 * created before the `remote` flag existed.
 */
export function isRemoteMinionChat(chat: Pick<MinionChat, 'remote' | 'remoteSessionId'>): boolean {
  return chat.remote === true || Boolean(chat.remoteSessionId);
}

// Virtual Filesystem (VFS) types
export interface VfsNode {
  type: 'file' | 'dir';
  fileId?: string; // only for type: 'file'
  deleted: boolean;
  createdAt: number; // Unix timestamp (ms)
  updatedAt: number; // Unix timestamp (ms)
  children?: Record<string, VfsNode>; // only for type: 'dir'
  isBinary?: boolean; // true for binary files, false for text, undefined for legacy
  mime?: string; // MIME type (text/plain for text, detected or application/octet-stream for binary)
  /**
   * Stored content length (base64 length for binary files) — what readDir /
   * stat report. Absent on nodes written before it existed; readDir backfills.
   */
  size?: number;
}

export interface VfsOrphan {
  fileId: string;
  originalPath: string;
  orphanedAt: number; // Unix timestamp (ms)
}

export interface VfsTree {
  children: Record<string, VfsNode>;
  orphans: VfsOrphan[];
}

export interface VfsFile {
  content: string;
  version: number;
  createdAt: number; // Unix timestamp (ms)
  updatedAt: number; // Unix timestamp (ms)
  minStoredVersion?: number; // Minimum version still stored (1 if all versions exist)
}

export interface VfsVersion {
  content: string;
  version: number;
  createdAt: number; // Unix timestamp (ms)
}
