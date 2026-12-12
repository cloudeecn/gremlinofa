import Anthropic, { type ClientOptions as AnthropicClientOptions } from '@anthropic-ai/sdk';
import { getProxyConfig } from './proxyConfig';
import {
  AnthropicBedrock,
  type ClientOptions as AnthropicBedrockOptions,
} from '@anthropic-ai/bedrock-sdk';
import {
  BedrockClient as BedrockControlPlaneClient,
  ListFoundationModelsCommand,
  ListInferenceProfilesCommand,
  type FoundationModelSummary,
} from '@aws-sdk/client-bedrock';
import type {
  APIDefinition,
  CacheDiagnostics,
  Message,
  MessageAttachment,
  Model,
  ReasoningSummary,
  ToolUseBlock,
  ToolOptions,
} from '../../protocol/types';
import { decodeAttachmentText } from '../../protocol/attachments';
import type { APIClient, BuiltRequest, StreamChunk, StreamResult } from './baseClient';
import {
  effectiveInjectionMode,
  buildSeparateBlockText,
  wrapInjectedFile,
  type InjectedFile,
} from './fileInjectionHelper';
import {
  createMapperState,
  mapAnthropicEventToStreamChunks,
  type SSEEvent,
} from './anthropicStreamMapper';
import type { APIServiceDeps } from './apiService';
import {
  findCheckpointIndex,
  findThinkingBoundaryN,
  hasNonTextContent,
  tidyAgnosticMessage,
} from './contextTidy';
import { getModelMetadataFor } from '../../engine/lib/api/modelMetadata';
import { resolveMidLoopUserMessageMode } from '../../engine/lib/midLoopUserMessage';
import {
  mapAnthropicEffort,
  mapAnthropicThinkingDisplay,
  type AnthropicThinkingDisplay,
} from '../../engine/lib/reasoningEffort';
import { findPreviousProviderResponseId } from './promptCacheDebug';
import {
  extractMidLoopPlainText,
  frameMidLoopUserText,
  MID_LOOP_BRIDGE_TEXT,
  shouldSkipMidLoopInThinkingBoundary,
} from './midLoopWireHelper';

/**
 * Build a `cache_control` value. `ttl` defaults to Anthropic's '5m' when omitted,
 * so the field is left off the wire for the common case and the API treats it as
 * the historical default. Pass '1h' to opt into the long-cache pricing/lifetime.
 */
function buildCacheControl(ttl?: '5m' | '1h'): Anthropic.Beta.BetaCacheControlEphemeral {
  return ttl === '1h'
    ? { type: 'ephemeral' as const, ttl: '1h' as const }
    : { type: 'ephemeral' as const };
}

/**
 * Place cache_control on the last eligible block of a single message.
 * Skips thinking/redacted_thinking and empty text blocks.
 * Returns false (no-op) if the message already has cache_control or has no eligible block.
 */
export function placeCacheControlOnMessage(
  message: Anthropic.Beta.BetaMessageParam,
  ttl?: '5m' | '1h'
): boolean {
  const content = message.content;
  if (typeof content === 'string' || !Array.isArray(content)) return false;

  if (content.some(b => typeof b === 'object' && 'cache_control' in b && b.cache_control))
    return false;

  for (let j = content.length - 1; j >= 0; j--) {
    const block = content[j] as { type: string; text?: string };
    if (
      block.type === 'thinking' ||
      block.type === 'redacted_thinking' ||
      block.type === 'fallback'
    ) {
      continue;
    }
    if (block.type === 'text' && !block.text?.trim()) continue;
    content[j] = {
      ...(content[j] as unknown as Record<string, unknown>),
      cache_control: buildCacheControl(ttl),
    } as (typeof content)[number];
    return true;
  }
  return false;
}

/**
 * Add a cache_control breakpoint to the last eligible message (walking backwards).
 * Skips messages that already have cache_control (e.g. from a checkpoint anchor).
 * One breakpoint is enough — Anthropic looks back ~30 messages from any breakpoint.
 * @param startIdx - Don't place breakpoints before this index (keeps stable prefix clean)
 * @param ttl - Cache TTL ('5m' default, '1h' for the long-cache tier)
 */
export function applyCacheBreakpoints(
  messages: Anthropic.Beta.BetaMessageParam[],
  startIdx = 0,
  ttl?: '5m' | '1h'
): void {
  for (let i = messages.length - 1; i >= startIdx; i--) {
    if (placeCacheControlOnMessage(messages[i], ttl)) return;
  }
}

/**
 * Find the previous "real" user message — the user-role message before the most
 * recent one, skipping pure `tool_result` responses while still counting merged
 * `[tool_result, ...userBlocks]` messages as real user turns.
 * Returns -1 if no such message exists at or after `startIdx`.
 */
export function findPreviousUserMessageIdx(
  messages: Anthropic.Beta.BetaMessageParam[],
  startIdx = 0
): number {
  const isRealUser = (m: Anthropic.Beta.BetaMessageParam): boolean => {
    if (m.role !== 'user') return false;
    if (typeof m.content === 'string') return true;
    return m.content.some(b => typeof b === 'object' && b.type !== 'tool_result');
  };

  let latestIdx = -1;
  for (let i = messages.length - 1; i >= startIdx; i--) {
    if (isRealUser(messages[i])) {
      latestIdx = i;
      break;
    }
  }
  if (latestIdx <= startIdx) return -1;

  for (let i = latestIdx - 1; i >= startIdx; i--) {
    if (isRealUser(messages[i])) return i;
  }
  return -1;
}

/**
 * Find the last assistant message, walking back from the end.
 * Returns -1 if none found at or after `startIdx`.
 */
export function findLastAssistantMessageIdx(
  messages: Anthropic.Beta.BetaMessageParam[],
  startIdx = 0
): number {
  for (let i = messages.length - 1; i >= startIdx; i--) {
    if (messages[i].role === 'assistant') return i;
  }
  return -1;
}

/**
 * Validate that an API response genuinely came from Anthropic.
 * Checks cache activity (Anthropic always honors cache_control blocks) and
 * thinking block signatures (Anthropic cryptographically signs thinking output).
 */
export function validateAnthropicResponse(
  usage: {
    input_tokens: number;
    cache_creation_input_tokens?: number | null;
    cache_read_input_tokens?: number | null;
  },
  content: Array<{ type: string; signature?: string | null }>
): void {
  const cacheWrite = usage.cache_creation_input_tokens ?? 0;
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  if (usage.input_tokens > 4096 && cacheWrite === 0 && cacheRead === 0) {
    throw new Error(
      'Cache enforcement failed: sent cache_control blocks but response reported zero cache activity. ' +
        'Your API provider is likely not routing to Anthropic. ' +
        'Disable "Enforce genuine Anthropic" in advanced settings if intentional.'
    );
  }

  const thinkingBlocks = content.filter(b => b.type === 'thinking');
  if (thinkingBlocks.length > 0) {
    const allSigned = thinkingBlocks.every(
      b => typeof b.signature === 'string' && b.signature.length > 0
    );
    if (!allSigned) {
      throw new Error(
        'Thinking signature check failed: thinking blocks are missing cryptographic signatures. ' +
          'Your API provider is likely not routing to Anthropic. ' +
          'Disable "Enforce genuine Anthropic" in advanced settings if intentional.'
      );
    }
  }
}

export type BedrockEndpointInfo = {
  isBedrock: boolean;
  region: string;
  url: string | undefined;
};

/**
 * Parse baseUrl to detect Bedrock endpoints.
 * Supports shorthand format "bedrock:us-east-2" and full URL.
 */
export function parseBedrockEndpoint(baseUrl: string | undefined): BedrockEndpointInfo {
  if (!baseUrl) {
    return { isBedrock: false, region: 'us-east-1', url: undefined };
  }

  // Shorthand format: "bedrock:us-east-2" - SDK auto-generates URL from region
  const shorthandMatch = baseUrl.match(/^bedrock:([a-z0-9-]+)$/i);
  if (shorthandMatch) {
    return {
      isBedrock: true,
      region: shorthandMatch[1],
      url: undefined, // Let SDK generate URL
    };
  }

  // Full URL format: "https://bedrock-runtime.us-east-2.amazonaws.com"
  const urlMatch = baseUrl.match(/bedrock-runtime\.([a-z0-9-]+)\.amazonaws\.com/i);
  if (urlMatch) {
    return {
      isBedrock: true,
      region: urlMatch[1],
      url: baseUrl,
    };
  }

  return { isBedrock: false, region: 'us-east-1', url: baseUrl };
}

// SDK 1.x defaults to API version 2026-10-21, which 400s on `temperature` /
// `top_p` / `top_k` (even at their defaults) and isn't served for Claude ≤4.6
// on Bedrock. Pinned to what SDK 0.x sent so Anthropic, Bedrock and the
// Anthropic-compatible vendors see the same requests as before the upgrade.
export const ANTHROPIC_API_VERSION = '2023-06-01';
// Bedrock reads the version from the body; the Bedrock SDK copies the
// `anthropic-version` header there, and 0.x sent this value.
export const BEDROCK_ANTHROPIC_VERSION = 'bedrock-2023-05-31';

/**
 * Plain text of a response. Citations split one sentence into several adjacent
 * text blocks, which join with nothing between them; text on either side of a
 * tool call or thinking block is a separate paragraph.
 */
export function joinTextBlocks(content: ReadonlyArray<{ type: string; text?: unknown }>): string {
  let text = '';
  let previousWasText = false;
  for (const block of content) {
    if (block.type !== 'text' || typeof block.text !== 'string') {
      previousWasText = false;
      continue;
    }
    if (text && !previousWasText) text += '\n\n';
    text += block.text;
    previousWasText = true;
  }
  return text;
}

/**
 * Build the Anthropic constructor options. SDK 1.x sends `apiKey` as
 * `Authorization: Bearer`; the key goes back into `X-Api-Key` (the header 0.x
 * used) because Anthropic-compatible vendors and gateways may only read that
 * one. `Authorization: null` keeps the SDK from sending the key twice.
 */
export function buildAnthropicClientOptions(
  apiDefinition: APIDefinition,
  baseURL: string | undefined
): AnthropicClientOptions {
  const proxy = getProxyConfig(apiDefinition);
  return {
    dangerouslyAllowBrowser: true,
    apiKey: apiDefinition.apiKey,
    baseURL: proxy?.baseURL ?? baseURL,
    defaultHeaders: {
      ...proxy?.headers,
      'anthropic-version': ANTHROPIC_API_VERSION,
      ...(apiDefinition.apiKey && { 'X-Api-Key': apiDefinition.apiKey, Authorization: null }),
    },
  };
}

/**
 * Build the AnthropicBedrock constructor options. The Bedrock API key is passed
 * via the SDK's native `apiKey` option, which the SDK emits as
 * `Authorization: Bearer <key>`. Passing `skipAuth: true` would delete that
 * header in `prepareRequest`, and a `defaultHeaders` Authorization gets
 * stripped the same way — so neither is used here. With no key, the SDK falls
 * back to SigV4 via the AWS credential chain.
 */
export function buildBedrockClientOptions(
  apiDefinition: APIDefinition,
  bedrockInfo: BedrockEndpointInfo
): Omit<AnthropicBedrockOptions, 'awsAccessKey' | 'awsSecretKey' | 'awsSessionToken'> {
  return {
    dangerouslyAllowBrowser: true,
    awsRegion: bedrockInfo.region,
    defaultHeaders: { 'anthropic-version': BEDROCK_ANTHROPIC_VERSION },
    ...(bedrockInfo.url && { baseURL: bedrockInfo.url }),
    ...(apiDefinition.apiKey && { apiKey: apiDefinition.apiKey }),
  };
}

/**
 * Build the betas array for Anthropic API requests.
 */
export function buildAnthropicBetas(options: {
  webSearchEnabled?: boolean;
  enabledTools?: string[];
  thinkingKeepTurns?: number;
  thinkingDisplay?: AnthropicThinkingDisplay;
  enableCacheDiagnostics?: boolean;
  useServerSideFallbacks?: boolean;
  hasMidConversationSystem?: boolean;
}): string[] {
  const betas: string[] = ['interleaved-thinking-2025-05-14'];
  if (options.webSearchEnabled) {
    betas.push('web-fetch-2025-09-10');
  }
  const enabledTools = options.enabledTools || [];
  const needsContextManagement =
    enabledTools.includes('memory') || options.thinkingKeepTurns !== undefined;
  if (needsContextManagement) {
    betas.push('context-management-2025-06-27');
  }
  if (options.thinkingDisplay === 'updates') {
    betas.push('thinking-display-updates-2026-08-18');
  }
  if (options.enableCacheDiagnostics) {
    betas.push('cache-diagnosis-2026-04-07');
  }
  if (options.useServerSideFallbacks) {
    betas.push('server-side-fallback-2026-07-01');
  }
  if (options.hasMidConversationSystem) {
    betas.push('mid-conversation-system-2026-04-07');
  }
  return betas;
}

/**
 * Map Anthropic `BetaMessage.diagnostics` into provider-agnostic `CacheDiagnostics`.
 *
 * When `diagnostics` was sent with a non-null `previous_message_id`, Anthropic returns
 * `diagnostics: null` if no cache divergence occurred (mapped to `status: 'hit'`).
 * On turn 1 (`comparedToId === undefined`), `diagnostics: null` only confirms fingerprint
 * recording, so we return `undefined`.
 */
export function mapAnthropicCacheDiagnostics(
  diagnostics: Anthropic.Beta.BetaDiagnostics | null | undefined,
  comparedToId: string | undefined
): CacheDiagnostics | undefined {
  if (!diagnostics) {
    return comparedToId ? { status: 'hit', comparedToId } : undefined;
  }
  const reason = diagnostics.cache_miss_reason;
  if (reason === null) {
    return {
      status: 'unavailable',
      reason: 'pending',
      ...(comparedToId && { comparedToId }),
    };
  }
  switch (reason.type) {
    case 'model_changed':
    case 'system_changed':
    case 'tools_changed':
    case 'messages_changed':
      return {
        status: 'miss',
        reason: reason.type,
        missedTokens: reason.cache_missed_input_tokens,
        ...(comparedToId && { comparedToId }),
      };
    case 'previous_message_not_found':
      return {
        status: 'not_found',
        reason: reason.type,
        ...(comparedToId && { comparedToId }),
      };
    case 'unavailable':
      return {
        status: 'unavailable',
        reason: reason.type,
        ...(comparedToId && { comparedToId }),
      };
  }
}

export function describeAnthropicFallback(fromModel?: string, toModel?: string): string {
  if (toModel && fromModel) {
    return `anthropic: request handled by ${toModel} instead of ${fromModel}`;
  }
  if (toModel) {
    return `anthropic: request handled by ${toModel}`;
  }
  return 'anthropic: request handled by a different model';
}

/**
 * Map a message attachment to an Anthropic Messages content block.
 * Images use base64 `image`, text/code uses plain-text `document`, and other
 * binary formats (PDF natively; audio/video/Office so the API rejects cleanly
 * with 400 rather than silently dropping) use base64 `document`.
 */
export function buildAnthropicAttachmentBlock(
  attachment: MessageAttachment
): Anthropic.Messages.ImageBlockParam | Anthropic.Messages.DocumentBlockParam {
  if (attachment.type === 'image') {
    return {
      type: 'image',
      source: {
        type: 'base64',
        media_type: attachment.mimeType as Anthropic.Messages.Base64ImageSource['media_type'],
        data: attachment.data,
      },
    };
  }

  if (attachment.type === 'text') {
    return {
      type: 'document',
      source: {
        type: 'text',
        media_type: 'text/plain',
        data: decodeAttachmentText(attachment),
      },
      ...(attachment.filename && { title: attachment.filename }),
    };
  }

  return {
    type: 'document',
    source: {
      type: 'base64',
      media_type: attachment.mimeType as Anthropic.Messages.Base64PDFSource['media_type'],
      data: attachment.data,
    },
    ...(attachment.filename && { title: attachment.filename }),
  };
}

/**
 * Combined message tidy: checkpoint filtering, thinking pruning, empty text removal.
 * Single forward pass with direct access to Anthropic block types.
 */
function tidyMessages(
  messages: Message<unknown>[],
  checkpointMessageId: string | undefined,
  tidyToolNames: Set<string> | undefined,
  pruneThinking: boolean,
  pruneEmptyText: boolean,
  pruneThinkingKeepTurns: number | undefined,
  skipMidLoopUserMessages = false
): Message<unknown>[] {
  const checkpointIdx = findCheckpointIndex(messages, checkpointMessageId);
  const projectPruneActive = pruneThinkingKeepTurns !== undefined && pruneThinkingKeepTurns >= 0;
  // Project flag wins on N when active; provider flag falls back to N=1.
  const effectiveKeep = projectPruneActive ? (pruneThinkingKeepTurns as number) : 1;
  const anyPrune = pruneThinking || pruneEmptyText || projectPruneActive;
  const thinkingBoundary = anyPrune
    ? findThinkingBoundaryN(messages, effectiveKeep, { skipMidLoopUserMessages })
    : -1;

  if (checkpointIdx === -1 && thinkingBoundary <= 0) return messages;

  const toolNames = tidyToolNames ?? new Set<string>();
  const removedToolUseIds = new Set<string>();
  const processUntil = Math.max(checkpointIdx, thinkingBoundary - 1);
  const result: Message<unknown>[] = [];

  for (let i = 0; i <= processUntil; i++) {
    const msg = messages[i];
    const inCheckpoint = checkpointIdx >= 0 && i <= checkpointIdx;
    const isCheckpoint = inCheckpoint && i === checkpointIdx;
    const inThinking = thinkingBoundary > 0 && i < thinkingBoundary;

    // Wrong modelFamily or missing fullContent — model-agnostic path
    if (msg.content.modelFamily !== 'anthropic' || msg.content.fullContent == null) {
      if (inCheckpoint && !isCheckpoint) {
        const { message, newRemovedIds } = tidyAgnosticMessage(
          msg,
          toolNames,
          removedToolUseIds,
          false
        );
        for (const id of newRemovedIds) removedToolUseIds.add(id);
        if (message) result.push(message);
      } else if (inThinking) {
        const hasText = msg.content.content.trim().length > 0;
        const hasTools =
          (msg.content.toolCalls?.length ?? 0) + (msg.content.toolResults?.length ?? 0) > 0;
        if (hasText || hasTools || hasNonTextContent(msg)) result.push(msg);
      } else {
        result.push(msg);
      }
      continue;
    }

    // Own modelFamily with fullContent — provider-specific filtering
    let blocks = msg.content.fullContent as {
      type?: string;
      id?: string;
      name?: string;
      tool_use_id?: string;
      text?: string;
    }[];

    if (inCheckpoint) {
      const filtered: typeof blocks = [];
      for (const b of blocks) {
        if (b.type === 'thinking' || b.type === 'redacted_thinking') continue;
        if (isCheckpoint) {
          filtered.push(b);
          continue;
        }
        if (b.type === 'tool_use' && b.name && toolNames.has(b.name)) {
          if (b.id) removedToolUseIds.add(b.id);
          continue;
        }
        if (b.type === 'tool_result' && b.tool_use_id && removedToolUseIds.has(b.tool_use_id)) {
          continue;
        }
        filtered.push(b);
      }
      blocks = filtered;
    }

    if (inThinking && !inCheckpoint && (pruneThinking || projectPruneActive)) {
      blocks = blocks.filter(b => b.type !== 'thinking' && b.type !== 'redacted_thinking');
    }

    if (inThinking && pruneEmptyText) {
      blocks = blocks.filter(b => b.type !== 'text' || (b.text?.trim()?.length ?? 0) > 0);
    }

    if (blocks.length === 0) continue;
    if (blocks !== (msg.content.fullContent as typeof blocks)) {
      result.push({ ...msg, content: { ...msg.content, fullContent: blocks } });
    } else {
      result.push(msg);
    }
  }

  for (let i = processUntil + 1; i < messages.length; i++) {
    result.push(messages[i]);
  }

  return result;
}

/**
 * Merge two Anthropic user-message block arrays while guaranteeing every
 * `tool_result` block stays strictly before any non-tool_result blocks.
 */
function mergeAnthropicUserBlocks(
  existing: Anthropic.Beta.BetaContentBlockParam[],
  incoming: Anthropic.Beta.BetaContentBlockParam[]
): Anthropic.Beta.BetaContentBlockParam[] {
  const toolResults: Anthropic.Beta.BetaContentBlockParam[] = [];
  const other: Anthropic.Beta.BetaContentBlockParam[] = [];
  for (const block of existing) {
    if (block.type === 'tool_result') toolResults.push(block);
    else other.push(block);
  }
  for (const block of incoming) {
    if (block.type === 'tool_result') toolResults.push(block);
    else other.push(block);
  }
  return [...toolResults, ...other];
}

function buildAnthropicInjectedFileBlocks(
  files: InjectedFile[] | undefined,
  injectionMode: Message<unknown>['content']['injectionMode']
): Array<Anthropic.Beta.BetaTextBlockParam | Anthropic.Beta.BetaRequestDocumentBlock> {
  if (!files?.length || !injectionMode) return [];
  const mode = effectiveInjectionMode(injectionMode, 'anthropic');
  const blocks: Array<Anthropic.Beta.BetaTextBlockParam | Anthropic.Beta.BetaRequestDocumentBlock> =
    [];
  if (mode === 'as-file') {
    for (const file of files) {
      blocks.push({
        type: 'document',
        source: {
          type: 'text',
          data: wrapInjectedFile(file),
          media_type: 'text/plain',
        },
        title: file.path,
      });
    }
  } else if (mode === 'separate-block') {
    for (const file of files) {
      blocks.push({
        type: 'text',
        text: buildSeparateBlockText(file),
      });
    }
  }
  return blocks;
}

type AnthropicToolResultContentBlock = Exclude<
  Anthropic.Beta.BetaToolResultBlockParam['content'],
  string | undefined
>[number];

/**
 * Append a mid-loop user message's framed text (plus any image/document
 * attachments and injected file blocks) onto the last `tool_result` block in
 * `wireUserMsg` without mutating any stored history blocks.
 */
function appendUserMessageToLastAnthropicToolResult(
  wireUserMsg: Anthropic.Beta.BetaMessageParam,
  msg: Message<Array<Anthropic.Beta.BetaContentBlock>>
): boolean {
  if (wireUserMsg.role !== 'user' || !Array.isArray(wireUserMsg.content)) return false;

  let lastToolIdx = -1;
  for (let j = wireUserMsg.content.length - 1; j >= 0; j--) {
    const block = wireUserMsg.content[j];
    if (typeof block === 'object' && block.type === 'tool_result') {
      lastToolIdx = j;
      break;
    }
  }
  if (lastToolIdx === -1) return false;

  const appended: AnthropicToolResultContentBlock[] = [];
  appended.push(
    ...buildAnthropicInjectedFileBlocks(msg.content.injectedFiles, msg.content.injectionMode)
  );
  if (msg.content.content.trim()) {
    appended.push({
      type: 'text',
      text: frameMidLoopUserText(msg.content.content),
    });
  }
  appended.push(
    ...buildAnthropicInjectedFileBlocks(msg.content.injectedFilesAfter, msg.content.injectionMode)
  );
  if (msg.attachments?.length) {
    for (const attachment of msg.attachments) {
      appended.push(buildAnthropicAttachmentBlock(attachment));
    }
  }
  if (appended.length === 0) return true;

  const lastToolResult = wireUserMsg.content[
    lastToolIdx
  ] as Anthropic.Beta.BetaToolResultBlockParam;
  const existingContent: AnthropicToolResultContentBlock[] =
    typeof lastToolResult.content === 'string'
      ? lastToolResult.content.length > 0
        ? [{ type: 'text', text: lastToolResult.content }]
        : []
      : Array.isArray(lastToolResult.content)
        ? [...lastToolResult.content]
        : [];

  const nextContent = wireUserMsg.content.slice();
  nextContent[lastToolIdx] = {
    ...lastToolResult,
    content: [...existingContent, ...appended],
  };
  wireUserMsg.content = nextContent;
  return true;
}

interface AnthropicSendOptions {
  temperature: number;
  maxTokens: number;
  enableReasoning: boolean;
  reasoningBudgetTokens: number;
  thinkingKeepTurns?: number; // undefined = model default, -1 = all, 0+ = thinking_turns
  // Client-side counterpart: when defined and >= 0, prune thinking blocks
  // older than the N-th-from-last user text message before sending.
  pruneThinkingKeepTurns?: number;
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  reasoningSummary?: ReasoningSummary;
  systemPrompt?: string;
  preFillResponse?: string;
  webSearchEnabled?: boolean;
  enabledTools?: string[];
  toolOptions?: Record<string, ToolOptions>;
  useAnthropicOneHourCache?: boolean;
  signal: AbortSignal;
  checkpointMessageId?: string;
  tidyToolNames?: Set<string>;
  // Resolved upstream (loop option or minion input). Truthy ⇒ shift the tail
  // breakpoint off the nudge-mutated latest user message onto the last assistant.
  nudgeThinking?: string;
  // Opaque hash forwarded as `metadata.user_id` (anti-PII; abuse field).
  cacheRoutingKey?: string;
}

// The SDK's beta params type has no `temperature`; the API still takes it.
type AnthropicStreamParams = Parameters<Anthropic['beta']['messages']['stream']>[0] & {
  temperature?: number;
};

interface AnthropicBuiltRequest extends BuiltRequest {
  params: AnthropicStreamParams;
}

export class AnthropicClient implements APIClient {
  protected readonly deps: APIServiceDeps;

  constructor(deps: APIServiceDeps) {
    this.deps = deps;
  }

  async discoverModels(apiDefinition: APIDefinition): Promise<Model[]> {
    const bedrockInfo = parseBedrockEndpoint(apiDefinition.baseUrl);

    // Use AWS SDK for Bedrock model discovery
    if (bedrockInfo.isBedrock) {
      try {
        const controlPlaneClient = new BedrockControlPlaneClient({
          region: bedrockInfo.region,
          ...(apiDefinition.apiKey && {
            token: { token: apiDefinition.apiKey },
            authSchemePreference: ['httpBearerAuth'],
          }),
          ...(bedrockInfo.url && {
            endpoint: bedrockInfo.url.replace('bedrock-runtime', 'bedrock'),
          }),
        });

        // Fetch foundation models and inference profiles in parallel
        const [modelsResponse, profilesResponse] = await Promise.all([
          controlPlaneClient.send(
            new ListFoundationModelsCommand({
              byProvider: 'Anthropic',
              byOutputModality: 'TEXT',
            })
          ),
          controlPlaneClient.send(new ListInferenceProfilesCommand({})),
        ]);

        console.debug(
          '[AnthropicClient] Bedrock foundation models for %s:',
          apiDefinition.name,
          modelsResponse
        );
        console.debug(
          '[AnthropicClient] Bedrock inference profiles for %s:',
          apiDefinition.name,
          profilesResponse
        );

        // Build modelArn � model lookup from foundation models
        const arnToModel = new Map<string, FoundationModelSummary>();
        const models: Model[] = [];

        for (const m of modelsResponse.modelSummaries ?? []) {
          if (m.modelId && m.modelArn && m.modelLifecycle?.status !== 'LEGACY') {
            arnToModel.set(m.modelArn, m);
            // Add on-demand foundation models directly
            if (m.inferenceTypesSupported?.includes('ON_DEMAND')) {
              models.push({
                ...getModelMetadataFor(apiDefinition, m.modelId),
                id: m.modelId,
                name: `${m.providerName} ${m.modelName || m.modelId}`,
                baseModelId: m.modelId,
              });
            }
          }
        }

        // Add inference profiles (most models require these)
        for (const profile of profilesResponse.inferenceProfileSummaries ?? []) {
          if (!profile.inferenceProfileId || profile.status !== 'ACTIVE') continue;

          for (const profileModel of profile.models ?? []) {
            const baseModel = arnToModel.get(profileModel.modelArn ?? '');
            if (baseModel && baseModel.modelId) {
              models.push({
                ...getModelMetadataFor(apiDefinition, baseModel.modelId),
                id: profile.inferenceProfileId,
                name: profile.inferenceProfileName || profile.inferenceProfileId,
                baseModelId: baseModel.modelId,
              });
            }
          }
        }

        // Sort by base model ID first, then by full ID
        models.sort((a, b) => {
          const baseA = a.baseModelId ?? a.id;
          const baseB = b.baseModelId ?? b.id;
          const baseCompare = baseA.localeCompare(baseB);
          if (baseCompare !== 0) return baseCompare;
          return a.id.localeCompare(b.id);
        });

        console.debug(
          `[AnthropicClient] Discovered ${models.length} Bedrock models for ${apiDefinition.name}`
        );
        return models;
      } catch (error) {
        console.warn('[AnthropicClient] Failed to discover Bedrock models:', error);
        return [];
      }
    }

    const client = new Anthropic(buildAnthropicClientOptions(apiDefinition, bedrockInfo.url));

    // Use Anthropic's models API to get the latest available models
    const modelsResponse = await client.models.list();
    console.debug('Models for %s:', apiDefinition.name, modelsResponse);

    // Convert Anthropic models to our Model format
    const models: Model[] = modelsResponse.data.map(anthropicModel => ({
      ...getModelMetadataFor(apiDefinition, anthropicModel.id),
      name: anthropicModel.display_name || anthropicModel.id,
    }));
    console.debug('Argumented models for %s:', apiDefinition.name, models);
    return models;
  }

  shouldPrependPrefill(_apiDefinition: APIDefinition): boolean {
    return true;
  }

  /** The `client.beta.messages.stream` params. `betas` travels as a header. */
  async buildRequest(
    messages: Message<Array<Anthropic.Beta.BetaContentBlock>>[],
    modelId: string,
    apiDefinition: APIDefinition,
    options: AnthropicSendOptions
  ): Promise<AnthropicBuiltRequest> {
    const modelMeta = getModelMetadataFor(apiDefinition, modelId);
    const midLoopMode = resolveMidLoopUserMessageMode({
      apiDef: apiDefinition,
      model: modelMeta,
      enableReasoning: options.enableReasoning,
      configuredThinkingKeepTurns: options.thinkingKeepTurns,
      pruneThinkingBeforeApiCall: options.pruneThinkingKeepTurns !== undefined,
    });
    const skipMidLoopUserMessages = shouldSkipMidLoopInThinkingBoundary(midLoopMode);

    // Tidy messages: checkpoint filtering, thinking pruning, empty text removal
    const tidiedMessages = tidyMessages(
      messages,
      options.checkpointMessageId,
      options.tidyToolNames,
      apiDefinition.advancedSettings?.pruneThinking ?? false,
      apiDefinition.advancedSettings?.pruneEmptyText ?? false,
      options.pruneThinkingKeepTurns,
      skipMidLoopUserMessages
    ) as typeof messages;

    const toAnthropicBlocks = (
      msg: Message<Array<Anthropic.Beta.BetaContentBlock>>,
      prevHasToolResult: boolean
    ): {
      role: 'user' | 'assistant';
      content: Anthropic.Beta.BetaContentBlockParam[];
      isToolResult: boolean;
    } => {
      // Use fullContent if available and from Anthropic (better caching)
      if (msg.content.modelFamily === 'anthropic' && msg.content.fullContent) {
        const content: Anthropic.Beta.BetaContentBlockParam[] = Array.isArray(
          msg.content.fullContent
        )
          ? msg.content.fullContent.map((block: Anthropic.Beta.BetaContentBlock) => {
              // Destructure to exclude 'parsed' property (SDK adds it, but API rejects it)
              // eslint-disable-next-line @typescript-eslint/no-unused-vars
              const { parsed, ...blockWithoutParsed } = block as Anthropic.Beta.BetaContentBlock & {
                parsed?: unknown;
              };
              // Strip 'citations' if previous message was tool_result (document indices may be invalid)
              // See Known Issues in development.md for details
              let cleanBlock: Anthropic.Beta.BetaContentBlockParam = blockWithoutParsed;
              if (prevHasToolResult && 'citations' in blockWithoutParsed) {
                // eslint-disable-next-line @typescript-eslint/no-unused-vars
                const { citations, ...rest } = blockWithoutParsed as typeof blockWithoutParsed & {
                  citations?: unknown;
                };
                cleanBlock = rest as Anthropic.Beta.BetaContentBlockParam;
              }
              // Replace empty text blocks with a space (API rejects empty text)
              if (cleanBlock.type === 'text' && !(cleanBlock as { text?: string }).text?.trim()) {
                return { ...cleanBlock, text: ' ' };
              }
              return cleanBlock;
            })
          : [
              {
                type: 'text' as const,
                text: msg.content.fullContent,
              },
            ];

        const role = msg.role === 'user' ? 'user' : 'assistant';
        const isToolResult =
          role === 'user' &&
          (Boolean(msg.content.toolResults?.length) ||
            content.some(b => typeof b === 'object' && b.type === 'tool_result'));
        return { role, content, isToolResult };
      }

      // Cross-model reconstruction: use toolCalls/toolResults if available
      if (msg.role === 'assistant' && msg.content.toolCalls?.length) {
        const contentBlocks: Anthropic.Beta.BetaContentBlockParam[] = [];
        if (msg.content.content.trim()) {
          contentBlocks.push({ type: 'text', text: msg.content.content });
        }
        for (const tc of msg.content.toolCalls) {
          contentBlocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: tc.input,
          });
        }
        return { role: 'assistant', content: contentBlocks, isToolResult: false };
      }

      if (msg.role === 'user' && msg.content.toolResults?.length) {
        return {
          role: 'user',
          content: msg.content.toolResults.map(tr => ({
            type: 'tool_result' as const,
            tool_use_id: tr.tool_use_id,
            content: tr.content,
            is_error: tr.is_error,
          })),
          isToolResult: true,
        };
      }

      // Fall back to text content
      const contentBlocks: Anthropic.Beta.BetaContentBlockParam[] = [];

      if (msg.role === 'user' && msg.attachments && msg.attachments.length > 0) {
        for (const attachment of msg.attachments) {
          contentBlocks.push(buildAnthropicAttachmentBlock(attachment));
        }
      }

      // Add injected file blocks based on injection mode. `injectedFiles`
      // goes before the text block, `injectedFilesAfter` after it.
      contentBlocks.push(
        ...buildAnthropicInjectedFileBlocks(msg.content.injectedFiles, msg.content.injectionMode)
      );

      // Add text content (only if non-empty)
      if (msg.content.content.trim()) {
        contentBlocks.push({
          type: 'text',
          text: msg.content.content,
        });
      }

      contentBlocks.push(
        ...buildAnthropicInjectedFileBlocks(
          msg.content.injectedFilesAfter,
          msg.content.injectionMode
        )
      );

      return {
        role: msg.role === 'user' ? 'user' : 'assistant',
        content: contentBlocks,
        isToolResult: false,
      };
    };

    const mergeOrPushUser = (content: Anthropic.Beta.BetaContentBlockParam[]) => {
      const prevWire = anthropicMessages[anthropicMessages.length - 1];
      if (prevWire && prevWire.role === 'user') {
        const prevBlocks: Anthropic.Beta.BetaContentBlockParam[] = Array.isArray(prevWire.content)
          ? prevWire.content
          : typeof prevWire.content === 'string' && prevWire.content.length > 0
            ? [{ type: 'text', text: prevWire.content }]
            : [];
        prevWire.content = mergeAnthropicUserBlocks(prevBlocks, content);
      } else {
        anthropicMessages.push({ role: 'user', content });
      }
    };

    // Convert our message format to Anthropic's wire format, applying mid-loop
    // user message serialization and tracking tidiedMessages -> wire indices.
    const anthropicMessages: Anthropic.Beta.BetaMessageParam[] = [];
    const messageToWireIdx: number[] = new Array<number>(tidiedMessages.length);
    let hasMidConversationSystem = false;
    let afterToolResultRun = false;
    let bridgeEmittedForRun = false;

    for (let idx = 0; idx < tidiedMessages.length; idx++) {
      const msg = tidiedMessages[idx];
      const prevMsg = idx > 0 ? tidiedMessages[idx - 1] : null;
      const prevWire = anthropicMessages[anthropicMessages.length - 1];
      const prevWireHasToolResult =
        prevWire?.role === 'user' &&
        Array.isArray(prevWire.content) &&
        prevWire.content.some(b => typeof b === 'object' && b.type === 'tool_result');
      const prevHasToolResult =
        prevWireHasToolResult ||
        (prevMsg?.content.modelFamily === 'anthropic' &&
          Array.isArray(prevMsg.content.fullContent) &&
          prevMsg.content.fullContent.some((b: { type?: string }) => b.type === 'tool_result'));

      const converted = toAnthropicBlocks(msg, prevHasToolResult);

      if (converted.role === 'assistant') {
        afterToolResultRun = false;
        bridgeEmittedForRun = false;
        anthropicMessages.push({ role: 'assistant', content: converted.content });
        messageToWireIdx[idx] = anthropicMessages.length - 1;
        continue;
      }

      if (converted.isToolResult) {
        afterToolResultRun = true;
        bridgeEmittedForRun = false;
        mergeOrPushUser(converted.content);
        messageToWireIdx[idx] = anthropicMessages.length - 1;
        continue;
      }

      // Non-tool-result user message
      if (afterToolResultRun) {
        if (midLoopMode === 'append-to-tool-result') {
          if (!prevWire || !appendUserMessageToLastAnthropicToolResult(prevWire, msg)) {
            mergeOrPushUser(converted.content);
          }
          messageToWireIdx[idx] = anthropicMessages.length - 1;
          continue;
        }

        if (midLoopMode === 'mid-system-message') {
          if (msg.attachments?.length) {
            // Mid-conversation system messages are text-only; fall back to
            // beside-tool-result so historical attachments are never dropped.
            mergeOrPushUser(converted.content);
            messageToWireIdx[idx] = anthropicMessages.length - 1;
            continue;
          }

          const plainText = extractMidLoopPlainText(msg, 'anthropic');
          if (plainText.trim().length > 0) {
            if (prevWire && prevWire.role === 'system' && typeof prevWire.content === 'string') {
              anthropicMessages[anthropicMessages.length - 1] = {
                role: 'system',
                content: `${prevWire.content}\n\n${plainText}`,
              };
            } else {
              anthropicMessages.push({
                role: 'system',
                content: plainText,
              });
            }
            hasMidConversationSystem = true;
          }
          messageToWireIdx[idx] = anthropicMessages.length - 1;
          continue;
        }

        if (midLoopMode === 'synthetic-assistant-bridge') {
          if (!bridgeEmittedForRun) {
            anthropicMessages.push({
              role: 'assistant',
              content: [{ type: 'text', text: MID_LOOP_BRIDGE_TEXT }],
            });
            bridgeEmittedForRun = true;
            anthropicMessages.push({ role: 'user', content: converted.content });
          } else {
            mergeOrPushUser(converted.content);
          }
          messageToWireIdx[idx] = anthropicMessages.length - 1;
          continue;
        }

        // 'beside-tool-result' and safe fallback for 'not-supported'
        mergeOrPushUser(converted.content);
        messageToWireIdx[idx] = anthropicMessages.length - 1;
        continue;
      }

      // General consecutive-user merge so Anthropic never receives adjacent role:'user' turns
      mergeOrPushUser(converted.content);
      messageToWireIdx[idx] = anthropicMessages.length - 1;
    }

    // Anthropic allows up to 4 cache_control breakpoints. Layout:
    //   1. system prompt (set further below)
    //   2. checkpoint anchor — stable prefix, one before the tidy boundary
    //   3. previous real user message — skips pure tool_result user-role messages
    //   4. tail — conditional: last assistant when nudgeThinking mutates the
    //      latest user message; otherwise the standard sliding tail
    const cacheTtl: '5m' | '1h' = options.useAnthropicOneHourCache ? '1h' : '5m';

    // Slot 2: stable anchor (only with a tidy checkpoint). Sliding/tail placements
    // are restricted to AFTER the anchor so the stable prefix stays unchanged
    // across calls — Anthropic's cache hash is cumulative over cache_control too.
    let anchorEndIdx = 0;
    if (options.checkpointMessageId) {
      const boundaryIdx = tidiedMessages.findIndex(m => m.id === options.checkpointMessageId);
      const anchorMsgIdx = boundaryIdx - 1;
      if (anchorMsgIdx >= 0 && anchorMsgIdx < messageToWireIdx.length) {
        let anchorWireIdx = messageToWireIdx[anchorMsgIdx];
        if (anchorWireIdx === messageToWireIdx[boundaryIdx]) {
          anchorWireIdx -= 1;
        }
        if (anchorWireIdx >= 0 && anchorWireIdx < anthropicMessages.length) {
          for (let wi = anchorWireIdx; wi >= 0; wi--) {
            if (placeCacheControlOnMessage(anthropicMessages[wi], cacheTtl)) {
              anchorEndIdx = anchorWireIdx + 1;
              break;
            }
          }
        }
      }
    }

    // Slot 3: previous real user message (skips tool_result responses)
    const prevUserIdx = findPreviousUserMessageIdx(anthropicMessages, anchorEndIdx);
    if (prevUserIdx >= 0) {
      placeCacheControlOnMessage(anthropicMessages[prevUserIdx], cacheTtl);
    }

    // Slot 4: tail breakpoint. With nudgeThinking active, applyNudgeThinking
    // (apiService.ts) has appended nudge text to the latest user message;
    // anchor the tail one step earlier on the last assistant so the mutated
    // user message stays inside the cached region instead of being the boundary.
    if (options.nudgeThinking) {
      const lastAsstIdx = findLastAssistantMessageIdx(anthropicMessages, anchorEndIdx);
      if (lastAsstIdx >= 0) {
        placeCacheControlOnMessage(anthropicMessages[lastAsstIdx], cacheTtl);
      }
    } else {
      applyCacheBreakpoints(anthropicMessages, anchorEndIdx, cacheTtl);
    }

    // Add pre-fill response if provided. Cannot pre-fill in reasoning mode.
    if (options.preFillResponse && !options.enableReasoning) {
      anthropicMessages.push({
        role: 'assistant',
        content: options.preFillResponse,
      });
    }

    // Prepare tools - always include client-side tools, optionally add web search
    const tools: Anthropic.Beta.BetaToolUnion[] = [];

    // Add web search tools if enabled
    if (options.webSearchEnabled) {
      tools.push(
        {
          type: 'web_search_20250305',
          name: 'web_search',
        },
        {
          type: 'web_fetch_20250910',
          name: 'web_fetch',
          citations: {
            enabled: true,
          },
        }
      );
    }

    // Get client-side tool definitions and translate to Anthropic format
    const enabledTools = options.enabledTools || [];
    const toolOpts = options.toolOptions || {};
    const standardDefs = this.deps.toolRegistry.getToolDefinitions(enabledTools, toolOpts);

    for (const def of standardDefs) {
      // Check for provider-specific override first
      const override = this.deps.toolRegistry.getToolOverride(
        def.name,
        'anthropic',
        toolOpts[def.name] ?? {}
      );
      if (override) {
        tools.push(override as Anthropic.Beta.BetaToolUnion);
      } else {
        // Standard definition already matches Anthropic format
        tools.push({
          name: def.name,
          description: def.description,
          input_schema: def.input_schema,
        });
      }
    }

    // Determine if adaptive reasoning should be used:
    // reasoning on + model supports it, and either budget falsy OR model is adaptive-only
    const useAdaptive =
      options.enableReasoning &&
      modelMeta.supportsAdaptiveReasoning === true &&
      (modelMeta.onlyAdaptiveReasoning === true || !options.reasoningBudgetTokens);

    // Map shared Reasoning Summary onto Anthropic's `thinking.display`:
    // detailed → 'summarized', concise → 'updates' (+ beta), omit → 'omitted', auto/unset → omit.
    const thinkingDisplay = options.enableReasoning
      ? mapAnthropicThinkingDisplay(options.reasoningSummary)
      : undefined;

    // Direct Anthropic-only betas (skip when routing through Bedrock endpoint).
    const isBedrock = parseBedrockEndpoint(apiDefinition.baseUrl).isBedrock;
    const enableCacheDiagnostics =
      apiDefinition.advancedSettings?.enableCacheDiagnostics === true && !isBedrock;
    const useServerSideFallbacks =
      apiDefinition.advancedSettings?.useServerSideFallbacks === true && !isBedrock;
    const previousMessageId = enableCacheDiagnostics
      ? (findPreviousProviderResponseId(messages, 'anthropic') ?? null)
      : undefined;

    // Toggle off: omitting `thinking` is enough where the model's default is
    // off; Opus 5 / Sonnet 5 think by default and need an explicit `disabled`.
    const thinkingConfig = options.enableReasoning
      ? useAdaptive
        ? ({ type: 'adaptive', ...(thinkingDisplay && { display: thinkingDisplay }) } as const)
        : ({
            type: 'enabled',
            budget_tokens: options.reasoningBudgetTokens,
            ...(thinkingDisplay && { display: thinkingDisplay }),
          } as const)
      : modelMeta.thinkingOffType
        ? ({ type: modelMeta.thinkingOffType } as const)
        : undefined;

    // Effort, clamped to what the model accepts. Omitted when the model advertises
    // no configurable effort — the server default applies. Adaptive mode always
    // takes it; budget mode only on a model without adaptive (Opus 4.5), since
    // 4.6+ in budget mode is a deprecated path left as it was. Toggle off sends
    // none, except the lowest level to an always-on model, which can't stop
    // thinking.
    const effortLevel = options.enableReasoning
      ? useAdaptive || !modelMeta.supportsAdaptiveReasoning
        ? mapAnthropicEffort(options.reasoningEffort, modelMeta.supportedReasoningEfforts)
        : undefined
      : modelMeta.reasoningMode === 'always'
        ? mapAnthropicEffort('none', modelMeta.supportedReasoningEfforts)
        : undefined;

    // Auto-adjust maxTokens if reasoning is enabled and maxTokens <= reasoningBudgetTokens
    // Anthropic requires max_tokens > budget_tokens for reasoning to work
    // Skip for adaptive mode (no budget to compare against)
    let effectiveMaxTokens = options.maxTokens;
    if (
      options.enableReasoning &&
      !useAdaptive &&
      options.maxTokens <= options.reasoningBudgetTokens
    ) {
      effectiveMaxTokens = options.reasoningBudgetTokens + 500;
    }

    const betas = buildAnthropicBetas({
      webSearchEnabled: options.webSearchEnabled,
      enabledTools,
      thinkingKeepTurns: options.thinkingKeepTurns,
      thinkingDisplay,
      enableCacheDiagnostics,
      useServerSideFallbacks,
      hasMidConversationSystem,
    });

    // Build context_management config if thinkingKeepTurns is set
    let contextManagement: Anthropic.Beta.BetaContextManagementConfig | undefined;
    // Nothing to clear with thinking switched off.
    if (options.thinkingKeepTurns !== undefined && thinkingConfig?.type !== 'disabled') {
      const keepValue:
        Anthropic.Beta.BetaThinkingTurns | Anthropic.Beta.BetaAllThinkingTurns | 'all' =
        options.thinkingKeepTurns === -1
          ? 'all'
          : { type: 'thinking_turns' as const, value: options.thinkingKeepTurns };
      contextManagement = {
        edits: [
          {
            type: 'clear_thinking_20251015',
            keep: keepValue,
          },
        ],
      };
    }

    const params: AnthropicStreamParams = {
      betas,
      model: modelId,
      max_tokens: effectiveMaxTokens,
      // Omit temperature for enabled-mode reasoning; adaptive allows it
      temperature: options.enableReasoning && !useAdaptive ? undefined : options.temperature,
      system: options.systemPrompt
        ? [
            {
              type: 'text',
              text: options.systemPrompt,
              cache_control: buildCacheControl(cacheTtl),
            },
          ]
        : undefined,
      messages: anthropicMessages,
      ...(tools.length > 0 && { tools }),
      ...(thinkingConfig && { thinking: thinkingConfig }),
      ...(effortLevel && { output_config: { effort: effortLevel } }),
      ...(contextManagement && { context_management: contextManagement }),
      ...(options.cacheRoutingKey && {
        metadata: { user_id: options.cacheRoutingKey },
      }),
      ...(useServerSideFallbacks && { fallbacks: 'default' as const }),
      ...(enableCacheDiagnostics && {
        diagnostics: { previous_message_id: previousMessageId ?? null },
      }),
    };
    return { call: 'client.beta.messages.stream', params };
  }

  async *sendMessageStream(
    messages: Message<Array<Anthropic.Beta.BetaContentBlock>>[],
    modelId: string,
    apiDefinition: APIDefinition,
    options: AnthropicSendOptions
  ): AsyncGenerator<
    StreamChunk,
    StreamResult<Anthropic.Beta.BetaContentBlock[] | string>,
    unknown
  > {
    try {
      const bedrockInfo = parseBedrockEndpoint(apiDefinition.baseUrl);

      // Create appropriate client based on endpoint type
      const client: Anthropic | AnthropicBedrock = bedrockInfo.isBedrock
        ? new AnthropicBedrock(buildBedrockClientOptions(apiDefinition, bedrockInfo))
        : new Anthropic(buildAnthropicClientOptions(apiDefinition, bedrockInfo.url));

      const { params } = await this.buildRequest(messages, modelId, apiDefinition, options);
      const stream = client.beta.messages.stream(params, { signal: options.signal });
      const treatFallbackAsError = apiDefinition.advancedSettings?.treatFallbackAsError === true;
      const enableCacheDiagnostics =
        apiDefinition.advancedSettings?.enableCacheDiagnostics === true && !bedrockInfo.isBedrock;
      const comparedToId =
        typeof params.diagnostics?.previous_message_id === 'string'
          ? params.diagnostics.previous_message_id
          : undefined;

      // Initialize mapper state for stateful event processing
      let mapperState = createMapperState();
      let streamedFallback: { fromModel?: string; toModel?: string } | undefined;

      // Stream the response using anthropicStreamMapper
      for await (const chunk of stream) {
        // Convert Anthropic SDK chunk to SSEEvent format
        const sseEvent: SSEEvent = {
          event: chunk.type,
          data: chunk,
        };

        // Map event to StreamChunks using the mapper
        const result = mapAnthropicEventToStreamChunks(sseEvent, mapperState);
        mapperState = result.state;

        // Yield all resulting chunks (hold back fallback notice if treating fallback as error)
        for (const streamChunk of result.chunks) {
          if (streamChunk.type === 'fallback') {
            streamedFallback = {
              fromModel: streamChunk.fromModel,
              toModel: streamChunk.toModel,
            };
            if (treatFallbackAsError) continue;
          }
          yield streamChunk;
        }
      }

      // Wait for the stream to complete and get final usage
      const finalMessage = await stream.finalMessage();

      // Detect server-side fallback across both mid-stream `fallback` content blocks and
      // `usage.iterations` (`fallback_message` when no preceding model ran and declined).
      const contentFallback = finalMessage.content.find(
        (b): b is Anthropic.Beta.BetaFallbackBlock => b.type === 'fallback'
      );
      const iterFallback = finalMessage.usage.iterations?.find(
        (it): it is Anthropic.Beta.BetaFallbackMessageIterationUsage =>
          it.type === 'fallback_message'
      );
      let fallbackFrom = streamedFallback?.fromModel ?? contentFallback?.from.model;
      let fallbackTo = streamedFallback?.toModel ?? contentFallback?.to.model;
      if (!fallbackTo && iterFallback) {
        fallbackFrom ??= modelId;
        fallbackTo = iterFallback.model;
      }
      const hadFallback = Boolean(streamedFallback || contentFallback || iterFallback);
      if (hadFallback && !streamedFallback && !treatFallbackAsError) {
        yield {
          type: 'fallback',
          ...(fallbackFrom ? { fromModel: fallbackFrom } : {}),
          ...(fallbackTo ? { toModel: fallbackTo } : {}),
        };
      }
      const fallbackError =
        hadFallback && treatFallbackAsError
          ? { message: describeAnthropicFallback(fallbackFrom, fallbackTo) }
          : undefined;

      // Extract pure text from content blocks, prepend prefill if needed
      const textContent =
        ((this.shouldPrependPrefill(apiDefinition) &&
          !options.enableReasoning &&
          options.preFillResponse) ||
          '') + joinTextBlocks(finalMessage.content);

      const thinkingContent =
        finalMessage.content
          .filter(block => block.type === 'thinking')
          .map(block => block.thinking)
          .join('\n\n') || undefined;

      // Prepare fullContent with prefill if needed
      let fullContent: Anthropic.Beta.BetaContentBlock[] = finalMessage.content;
      if (
        options.preFillResponse &&
        this.shouldPrependPrefill(apiDefinition) &&
        !options.enableReasoning
      ) {
        fullContent = [
          {
            type: 'text',
            text: options.preFillResponse,
            citations: null,
          },
          ...finalMessage.content,
        ];
      }

      // Use finalMessage.usage from SDK (more authoritative than mapper state)
      const usage = finalMessage.usage;

      if (apiDefinition.advancedSettings?.enforceGenuineAnthropic) {
        validateAnthropicResponse(usage, finalMessage.content);
      }

      // thinking_tokens is inclusive in output_tokens on the wire; app-internal
      // outputTokens is text-only with reasoningTokens as the disjoint sibling.
      const thinkingTokens = usage.output_tokens_details?.thinking_tokens ?? 0;
      const cacheDiagnostics = enableCacheDiagnostics
        ? mapAnthropicCacheDiagnostics(finalMessage.diagnostics, comparedToId)
        : undefined;

      return {
        thinkingContent,
        textContent,
        hasCoT: fullContent.some(b => b.type === 'thinking' || b.type === 'redacted_thinking'),
        fullContent,
        stopReason: finalMessage.stop_reason ?? undefined,
        servedModel: finalMessage.model,
        providerResponseId: finalMessage.id || undefined,
        cacheDiagnostics,
        ...(fallbackError && { error: fallbackError }),
        inputTokens: usage.input_tokens,
        outputTokens: usage.output_tokens - thinkingTokens,
        reasoningTokens: thinkingTokens > 0 ? thinkingTokens : undefined,
        cacheCreationTokens: usage.cache_creation_input_tokens ?? undefined,
        cacheReadTokens: usage.cache_read_input_tokens ?? undefined,
        webSearchCount: usage.server_tool_use?.web_search_requests ?? undefined,
      };
    } catch (error: unknown) {
      // Handle errors and yield error chunk
      let errorMessage = '';
      let errorStatus = undefined;
      let errorStack = undefined;

      if (error && typeof error === 'object') {
        if ('status' in error) {
          errorStatus = Number(error.status);

          if (error.status === 401) {
            errorMessage = 'Invalid API key. Please check your Anthropic API key in settings.';
          } else if (error.status === 429) {
            errorMessage = 'Rate limit exceeded. Please try again later.';
          } else if (error.status === 500 || error.status === 502 || error.status === 503) {
            errorMessage = 'Anthropic API is currently unavailable. Please try again later.';
          }
        }

        if ('message' in error) {
          errorMessage += error.message;
        }

        if (error instanceof Error) {
          errorStack = error.stack;
        }
      }

      // Return empty message on error
      return {
        textContent: '',
        fullContent: [],
        error: {
          message: errorMessage,
          status: errorStatus,
          stack: errorStack,
        },
        inputTokens: 0,
        outputTokens: 0,
      };
    }
  }

  /**
   * Extract tool_use blocks from Anthropic fullContent.
   * Includes all tool_use blocks - unknown tools will receive error responses.
   */
  extractToolUseBlocks(fullContent: unknown): ToolUseBlock[] {
    if (!Array.isArray(fullContent)) return [];

    return fullContent
      .filter((block: Record<string, unknown>) => block.type === 'tool_use')
      .map((block: Record<string, unknown>) => ({
        type: 'tool_use' as const,
        id: block.id as string,
        name: block.name as string,
        input: (block.input as Record<string, unknown>) || {},
      }));
  }
}
