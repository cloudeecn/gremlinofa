import type {
  APIDefinition,
  APIType,
  AgyUsageSummary,
  GptCacheTtl,
  Message,
  Model,
  ReasoningSummary,
  ToolUseBlock,
  ToolOptions,
  ToolContext,
} from '../../protocol/types';
import type { EncryptionCore } from '../encryption/encryptionCore';
import type { UnifiedStorage } from '../storage/unifiedStorage';
import type { ClientSideToolRegistry } from '../tools/clientSideTools';
import { AnthropicClient } from './anthropicClient';
import type {
  APIClient,
  BuiltRequest,
  MidLoopQueueBridge,
  ProviderMessageInspection,
  ProviderSessionDeleteOptions,
  StreamChunk,
  StreamResult,
} from './baseClient';
export type { MidLoopQueueBridge };
import { BedrockClient } from './bedrockClient';
import { getModelMetadataFor } from '../../engine/lib/api/modelMetadata';
import {
  populateFromOpenRouterModel,
  type OpenRouterModel,
} from '../../engine/lib/api/model_metadatas/openRouterModelMapper';
import { mergeExtraModels } from '../../engine/lib/api/mergeExtraModels';
import { OpenAIClient } from './openaiClient';
import { ResponsesClient } from './responsesClient';
import { GoogleClient } from './googleClient';
import { ClaudeAgentStubClient } from './claudeAgentStubClient';
import { AgyStubClient } from './agyStubClient';
import { ChatgptSubscriptionClient } from './chatgptSubscriptionClient';
import { logCacheUsage } from './promptCacheDebug';

/**
 * Fetch models from a custom endpoint using plain fetch (no auth).
 * Auto-detects response format:
 * - OpenAI-compatible: { "data": [{ "id": "...", ... }] }
 * - Plain object array: [{ "id": "...", ... }]
 * - String array: ["model-1", "model-2"]
 */
async function fetchModelsFromEndpoint(apiDefinition: APIDefinition): Promise<Model[]> {
  const endpoint = apiDefinition.modelsEndpoint!;
  console.debug(`[APIService] Fetching models from custom endpoint: ${endpoint}`);

  const response = await fetch(endpoint);
  if (!response.ok) {
    throw new Error(
      `Failed to fetch models from ${endpoint}: ${response.status} ${response.statusText}`
    );
  }

  const json = await response.json();

  // Auto-detect format and extract model array
  let rawModels: unknown[];
  if (json && typeof json === 'object' && 'data' in json && Array.isArray(json.data)) {
    // OpenAI-compatible format: { data: [...] }
    rawModels = json.data;
  } else if (Array.isArray(json)) {
    // Plain array format
    rawModels = json;
  } else {
    throw new Error(`Unexpected response format from ${endpoint}`);
  }

  // Convert to Model[]
  const models: Model[] = rawModels.map((item: unknown) => {
    // Handle string array format
    if (typeof item === 'string') {
      return getModelMetadataFor(apiDefinition, item);
    }

    // Handle object format
    if (typeof item === 'object' && item !== null) {
      const obj = item as Record<string, unknown>;
      const modelId = (obj.id as string) || (obj.name as string) || String(obj);

      // Get base metadata from hardcoded knowledge
      const model = getModelMetadataFor(apiDefinition, modelId);

      // Overlay API-provided metadata (OpenRouter format support)
      populateFromOpenRouterModel(model, obj as unknown as OpenRouterModel);

      // Use name from API if provided
      if (obj.name && typeof obj.name === 'string') {
        model.name = obj.name;
      } else if (obj.display_name && typeof obj.display_name === 'string') {
        model.name = obj.display_name;
      }

      return model;
    }

    // Fallback for unexpected item types
    return getModelMetadataFor(apiDefinition, String(item));
  });

  console.debug(`[APIService] Fetched ${models.length} models from custom endpoint`);
  return models;
}

/**
 * Default nudge text used when the provider-level toggle
 * `advancedSettings.nudgeThinking` is on and no higher-precedence caller
 * (e.g. a minion input) supplies its own text. Exported so callers can
 * reference it and experimenters can tweak it in one place.
 */
export const NUDGE_THINKING_DEFAULT =
  '<<WITH THINKING STEPS, explore multiple parallel hypotheses before concluding>>';

/**
 * Shallow-clone the last user message and append the thinking nudge
 * to its text content. Returns a new array; original messages are untouched.
 * Empty `nudge` is a no-op — callers pass "" to explicitly disable the nudge
 * at a lower precedence layer.
 */
export function applyNudgeThinking(
  messages: Message<unknown>[],
  nudge: string
): Message<unknown>[] {
  if (!nudge) return messages;

  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx === -1) return messages;

  const original = messages[lastUserIdx];
  const result = messages.slice();
  result[lastUserIdx] = {
    ...original,
    content: {
      ...original.content,
      content: original.content.content + '\n\n' + nudge,
    },
  };
  return result;
}

/**
 * Dependency bundle for the API service and the clients it constructs.
 * `GremlinServer.init()` builds one of these from its `InitParams` and
 * passes it in so the clients receive their `storage` / `toolRegistry`
 * collaborators via constructor injection rather than module-level
 * singletons. The `encryption` field is currently unused by clients but
 * kept here so the bundle matches `BackendDeps` exactly — Phase 4 will
 * either drop it or wire it through if a client grows an encryption
 * dependency.
 */
export interface APIServiceDeps {
  storage: UnifiedStorage;
  toolRegistry: ClientSideToolRegistry;
  encryption: EncryptionCore;
}

// Main API service that routes to the correct client
export class APIService {
  private clients: Map<APIType, APIClient> = new Map();

  constructor(deps: APIServiceDeps) {
    // Phase 3: clients receive their deps via constructor injection. The
    // module-level `apiService` singleton (still exported below for the
    // frontend `extractToolUseBlocks` re-export and other Phase 4 hold-outs)
    // builds itself from the still-alive module-level singletons. Worker
    // mode goes through `GremlinServer.init()` which constructs a fresh
    // bundle from `InitParams` instead.
    this.clients.set('responses_api', new ResponsesClient(deps));
    this.clients.set('anthropic', new AnthropicClient(deps));
    this.clients.set('chatgpt', new OpenAIClient(deps));
    this.clients.set('bedrock', new BedrockClient(deps));
    this.clients.set('google', new GoogleClient(deps));
    // Pure fetch + openai SDK, so it runs in both modes (worker mode needs
    // the CORS proxy configured on the definition).
    this.clients.set('chatgpt-subscription', new ChatgptSubscriptionClient(deps));
    // Worker-safe default. Server entry replaces this with the real
    // ClaudeAgentClient via `setClient` during GremlinServer.init().
    this.clients.set('claude-agent', new ClaudeAgentStubClient());
    this.clients.set('agy', new AgyStubClient());
  }

  /**
   * Swap the client registered for an API type. Used by the server-only
   * bootstrap channel to install the real `ClaudeAgentClient` / `AgyClient`
   * once GremlinServer.init() runs in Node — keeps subprocess code out of the
   * worker bundle.
   */
  setClient(apiType: APIType, client: APIClient): void {
    this.clients.set(apiType, client);
  }

  // Get the appropriate client for an API type
  private getClient(apiType: APIType): APIClient | null {
    return this.clients.get(apiType) || null;
  }

  // Discover models for a given API definition
  async discoverModels(apiDefinition: APIDefinition): Promise<Model[]> {
    // Provider doesn't support model listing — return only extra models
    if (apiDefinition.modelsEndpointDisabled) {
      return mergeExtraModels([], apiDefinition);
    }

    let models: Model[];

    // Use custom models endpoint if configured
    if (apiDefinition.modelsEndpoint) {
      models = await fetchModelsFromEndpoint(apiDefinition);
    } else {
      const client = this.getClient(apiDefinition.apiType);

      if (!client) {
        throw new Error(`Cannot get client for ${apiDefinition.apiType}`);
      }

      models = await client.discoverModels(apiDefinition);
    }

    return mergeExtraModels(models, apiDefinition);
  }

  shouldPrependPrefill(apiDefinition: APIDefinition): boolean {
    const client = this.getClient(apiDefinition.apiType);

    if (!client) {
      return false;
    }

    return client.shouldPrependPrefill(apiDefinition);
  }

  // Send a message with streaming
  async *sendMessageStream(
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
      // Client-side thinking-block pruning. When defined and >= 0, strip
      // thinking blocks older than the N-th-from-last user text msg before
      // sending. Driven by the project flag (and minion-tool overrides).
      pruneThinkingKeepTurns?: number;
      // OpenAI/Responses-specific reasoning (and Anthropic thinking.display)
      reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
      reasoningSummary?: ReasoningSummary;
      // OpenAI response-length control. Responses nests it under `text`,
      // Chat Completions takes it top-level. Both clients drop it for models
      // without `supportsVerbosity`; every other provider ignores it.
      verbosity?: 'low' | 'medium' | 'high';
      // Common options
      systemPrompt?: string;
      preFillResponse?: string;
      webSearchEnabled?: boolean;
      enabledTools?: string[];
      toolOptions?: Record<string, ToolOptions>;
      // The agentic loop's prebuilt ToolContext, forwarded only for the
      // claude-agent provider so its in-process MCP bridge can dispatch our
      // tools through `executeClientSideTool`. Other clients ignore it.
      toolContext?: ToolContext;
      disableStream?: boolean;
      // Use 1h cache TTL on Anthropic cache_control blocks (default 5m).
      // Only honored by the Anthropic client.
      useAnthropicOneHourCache?: boolean;
      // Explicit 4-slot prompt-cache breakpoints on GPT (Responses + Chat Completions).
      useGptPromptCacheBreakpoints?: boolean;
      // GPT prompt-cache TTL ('30m' or '12h'; '12h' is Responses API only).
      gptCacheTtl?: GptCacheTtl;
      // Opt into the provider's discounted/lower-priority service tier.
      // OpenAI clients inject `service_tier: 'flex'`; Google client injects
      // `serviceTier: 'flex'`. Gated upstream by buildLoopOptions to only
      // be true when both the project toggle and the API definition's
      // `flexTierSupported` are on.
      flexTierEnabled?: boolean;
      // Opaque hash of projectId or chatId. Forwarded as
      // `prompt_cache_key` (OpenAI / Responses) or `metadata.user_id`
      // (Anthropic). Per-provider routing scope is decided upstream.
      cacheRoutingKey?: string;
      // Hard-abort signal (frontend/backend split — see plan)
      signal: AbortSignal;
      // Context tidy (checkpoint tool)
      checkpointMessageId?: string;
      tidyToolNames?: Set<string>;
      // Thinking nudge: resolved upstream (buildLoopOptions / minion input).
      // Undefined or "" means no nudge.
      nudgeThinking?: string;
      // agy — chat session id / pending fork source and fork point (server-mode only)
      agySessionId?: string;
      agyForkFromSessionId?: string;
      agyForkFromMessageId?: string | null;
      // Managed-loop mid-turn queue bridge (`claude-agent` `stream-input` only)
      midLoopQueue?: MidLoopQueueBridge;
    }
  ): AsyncGenerator<StreamChunk, StreamResult<unknown>, unknown> {
    const client = this.getClient(apiDefinition.apiType);

    if (!client) {
      throw new Error(`Cannot get client for ${apiDefinition.apiType}`);
    }

    // Nudge thinking: append prompt to last user message (send-time only)
    if (options.nudgeThinking) {
      messages = applyNudgeThinking(messages, options.nudgeThinking);
    }

    // Use the real client
    const result = yield* client.sendMessageStream(messages, modelId, apiDefinition, options);
    // A failed call has no usage to report, and logging it would read as a
    // cache miss rather than a call that never happened.
    if (!result.error) {
      logCacheUsage(apiDefinition.apiType, options.cacheRoutingKey, result);
    }
    return result;
  }

  /**
   * The SDK request `sendMessageStream` would send for these inputs, without
   * sending it. Undefined for providers that replay no context (claude-agent, agy).
   */
  async buildRequest(
    messages: Message<unknown>[],
    modelId: string,
    apiDefinition: APIDefinition,
    options: Parameters<APIService['sendMessageStream']>[3]
  ): Promise<BuiltRequest | undefined> {
    const client = this.getClient(apiDefinition.apiType);
    if (!client?.buildRequest) return undefined;

    if (options.nudgeThinking) {
      messages = applyNudgeThinking(messages, options.nudgeThinking);
    }
    return client.buildRequest(messages, modelId, apiDefinition, options);
  }

  /**
   * Extract tool_use blocks from provider-specific fullContent.
   * Routes to the appropriate client based on API type.
   */
  extractToolUseBlocks(apiType: APIType, fullContent: unknown): ToolUseBlock[] {
    const client = this.getClient(apiType);
    if (!client) {
      return [];
    }
    return client.extractToolUseBlocks(fullContent);
  }

  /**
   * GC provider-side session state for a superseded session id (claude-agent
   * session JSONLs after a forked rewind, agy conversations). No-op for
   * providers without server-side sessions; never throws (the client
   * swallows failures). `force` lets agy delete a session a turn still holds.
   */
  async deleteProviderSession(
    apiType: APIType,
    sessionId: string,
    options?: ProviderSessionDeleteOptions
  ): Promise<void> {
    await this.getClient(apiType)?.deleteProviderSession?.(sessionId, options);
  }

  /** Whether this mode's client for `apiType` keeps sessions it can delete (worker stubs don't). */
  holdsProviderSessions(apiType: APIType): boolean {
    return typeof this.getClient(apiType)?.deleteProviderSession === 'function';
  }

  /**
   * Look up the raw provider-side entry for a message (claude-agent: the
   * session JSONL line). Throws when the provider doesn't support inspection
   * (worker mode's claude-agent stub); returns undefined when supported but
   * not found.
   */
  async inspectProviderMessage(
    apiType: APIType,
    sessionId: string | undefined,
    messageUuid: string
  ): Promise<ProviderMessageInspection | undefined> {
    const client = this.getClient(apiType);
    if (!client?.inspectProviderMessage) {
      throw new Error(`${apiType}: message inspection requires server mode`);
    }
    return client.inspectProviderMessage(sessionId, messageUuid);
  }

  /**
   * Fetch account-level quota/usage summary for an API definition (agy:
   * `agy usage --json`). Throws when the active client does not support
   * account usage queries.
   */
  async getAccountUsage(apiDefinition: APIDefinition): Promise<AgyUsageSummary> {
    const client = this.getClient(apiDefinition.apiType);
    if (!client?.getAccountUsage) {
      throw new Error(`${apiDefinition.apiType}: account usage is not supported`);
    }
    return client.getAccountUsage(apiDefinition);
  }
}
