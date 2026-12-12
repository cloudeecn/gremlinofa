import type { APIDefinition, APIType, MessageRole, MessageStopReason } from './types';

/**
 * Whether an API definition works with an empty `apiKey`: local providers
 * (Ollama, LM Studio), claude-agent, where an empty key falls back to the
 * host `claude` CLI's own credentials, and agy, which never takes a key (the
 * host `agy` CLI holds the sign-in). Gates every "is this definition
 * configured?" check (model discovery, selector warnings, status badges) so
 * keyless claude-agent definitions aren't treated as unconfigured.
 */
export function apiKeyOptional(def: Pick<APIDefinition, 'isLocal' | 'apiType'>): boolean {
  return (
    !!def.isLocal ||
    def.apiType === 'claude-agent' ||
    def.apiType === 'chatgpt-subscription' ||
    def.apiType === 'agy'
  );
}

/** Definitions that run a CLI on the server host and take `binaryPath` / `extraArgs`. */
export function usesHostCli(apiType: APIType): boolean {
  return apiType === 'claude-agent' || apiType === 'agy';
}

/**
 * Providers whose CLI runs the whole multi-tool turn itself. Our tools reach
 * them through an MCP bridge and the agentic loop never dispatches a tool, so
 * loop-control signals (return value, DUMMY hook) apply after the turn.
 */
export function ownsToolLoop(apiType: string): boolean {
  return apiType === 'claude-agent' || apiType === 'agy';
}

/**
 * Minimal row projection needed to decide whether `agy` may run a chat or a
 * minion chat (`Chat` and `MinionChat` both satisfy it).
 */
export interface AgyAvailabilityChat {
  agyUnavailable?: boolean;
  agySessionId?: string;
  /** A pending fork (clone, promotion or rewind) is agy lineage too. */
  agyForkFromSessionId?: string;
}

/** Minimal message projection needed to detect non-`agy` history in a chat. */
export interface AgyHistoryMessage {
  role: MessageRole;
  content: {
    modelFamily?: APIType;
    stopReason?: MessageStopReason;
    content?: string;
  };
}

function isSubstantiveAssistantTurn(message: AgyHistoryMessage): boolean {
  if (message.role !== 'assistant') return false;
  // Synthetic DUMMY hook messages are not another provider's replies.
  if (message.content.modelFamily === 'ds01-dummy-system') return false;
  // An empty error bubble (e.g. a failed first attempt before any output)
  // carries no reply that agy would silently drop.
  if (message.content.stopReason === 'error' && !message.content.content) return false;
  return true;
}

/**
 * Whether `messages` contains any substantive assistant turn produced by a
 * provider other than `agy`. `agy` owns conversation history on its side and
 * only sends the latest user message, so continuing on `agy` after non-`agy`
 * turns would silently drop them.
 */
export function hasNonAgyHistory(messages: readonly AgyHistoryMessage[]): boolean {
  return messages.some(
    message => isSubstantiveAssistantTurn(message) && message.content.modelFamily !== 'agy'
  );
}

/**
 * Whether the agy provider may run this chat or minion chat.
 *
 * `agy` keeps the conversation on its side and only ever receives the latest
 * user message, so it cannot run on:
 * - a clone marked `agyUnavailable`,
 * - a row without agy lineage (`agySessionId`, or a pending fork in
 *   `agyForkFromSessionId`) that already has stored assistant turns,
 * - an `agy` row that has received assistant turns from another provider.
 *
 * A rewound row keeps its lineage in `agyForkFromSessionId` even when it
 * forks to a fresh session (`agyForkFromMessageId: null`).
 *
 * `messages` is optional so callers with only the `Chat` record keep the
 * static `agyUnavailable` check; callers with the transcript pass `messages`
 * to enforce the provider-switch guards too.
 */
export function canUseAgy(
  chat: AgyAvailabilityChat,
  messages?: readonly AgyHistoryMessage[]
): boolean {
  if (chat.agyUnavailable) return false;
  if (!messages) return true;

  const hasAgyLineage = !!(chat.agySessionId || chat.agyForkFromSessionId);
  if (!hasAgyLineage) {
    return !messages.some(isSubstantiveAssistantTurn);
  }
  return !hasNonAgyHistory(messages);
}

/**
 * Whether any definition can serve requests: holds a key, or doesn't need
 * one. False on a fresh install, whose seeded defaults carry no keys.
 */
export function hasUsableApiDefinition(
  defs: readonly Pick<APIDefinition, 'isLocal' | 'apiType' | 'apiKey'>[]
): boolean {
  return defs.some(def => apiKeyOptional(def) || !!def.apiKey?.trim());
}

/**
 * Whether every call's cost is tracked as $0 because the definition bills a
 * flat-rate subscription. Opt-in through the Advanced `isSubscription`
 * checkbox for every apiType — including the subscription providers, which
 * default to metadata (API-list) prices so the user can see what the same
 * usage would have cost per token.
 */
export function isSubscriptionApiDefinition(
  def: Pick<APIDefinition, 'apiType' | 'advancedSettings'> | null | undefined
): boolean {
  return !!def?.advancedSettings?.isSubscription;
}

/** Whether a `chatgpt-subscription` definition currently holds sign-in tokens. */
export function isChatgptSignedIn(def: Pick<APIDefinition, 'oauth'>): boolean {
  return !!def.oauth?.accessToken && !!def.oauth?.refreshToken;
}

/**
 * Base URLs that ship on factory-seeded default definitions (see
 * `UnifiedStorage.initializeDefaults`). A default whose baseUrl still
 * matches one of these has not been pointed anywhere by the user.
 */
export const FACTORY_DEFAULT_BASE_URLS: ReadonlySet<string> = new Set(['https://api.x.ai/v1']);

/**
 * Whether the user has actually configured this definition — any field
 * beyond the factory-seeded template counts, not just credentials. A
 * definition can be fully usable with no API key (isLocal, claude-agent,
 * proxy-fronted providers), and losing proxy/model-list/CLI settings on
 * export is just as much data loss as losing a key.
 *
 * Used by data export (only configured defaults are exported) and import
 * (an unconfigured local default may be overwritten by the imported one).
 */
export function isConfiguredApiDefinition(def: APIDefinition): boolean {
  const hasCustomBaseUrl = !!def.baseUrl && !FACTORY_DEFAULT_BASE_URLS.has(def.baseUrl);
  const hasAdvancedSettings =
    !!def.advancedSettings && Object.values(def.advancedSettings).some(v => v !== undefined);
  return (
    !!def.apiKey ||
    hasCustomBaseUrl ||
    !!def.isLocal ||
    !!def.proxyUrl ||
    !!def.proxyAuthToken ||
    !!def.modelsEndpoint ||
    !!def.modelsEndpointDisabled ||
    (def.extraModelIds?.length ?? 0) > 0 ||
    !!def.binaryPath ||
    !!def.extraArgs ||
    !!def.oauth ||
    !!def.icon ||
    hasAdvancedSettings
  );
}
