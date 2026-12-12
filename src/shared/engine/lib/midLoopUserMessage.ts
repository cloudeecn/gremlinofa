/**
 * Pure, frontend-safe resolution logic for mid-loop user message injection.
 *
 * Single source of truth shared by `agenticLoopGenerator`, stateless HTTP API
 * clients, `claudeAgentClient`, and frontend Settings/Composer hints. Keep this
 * module dependency-free of SDKs and backend services so it can be imported
 * cleanly anywhere.
 */

import type {
  APIDefinition,
  APIType,
  MidLoopUserMessageMode,
  Model,
  ResolvedMidLoopUserMessageMode,
} from '../../protocol/types';

const FULL_HTTP_MODES: readonly MidLoopUserMessageMode[] = [
  'default',
  'beside-tool-result',
  'append-to-tool-result',
  'mid-system-message',
  'synthetic-assistant-bridge',
  'not-supported',
];

const CHATGPT_SUBSCRIPTION_MODES: readonly MidLoopUserMessageMode[] = [
  'default',
  'beside-tool-result',
  'append-to-tool-result',
  'mid-system-message',
  'not-supported',
];

const NO_MID_SYSTEM_HTTP_MODES: readonly MidLoopUserMessageMode[] = [
  'default',
  'beside-tool-result',
  'append-to-tool-result',
  'synthetic-assistant-bridge',
  'not-supported',
];

const CLAUDE_AGENT_MODES: readonly MidLoopUserMessageMode[] = [
  'default',
  'stream-input',
  'not-supported',
];

const NOT_SUPPORTED_ONLY_MODES: readonly MidLoopUserMessageMode[] = ['default', 'not-supported'];

/**
 * Mid-loop user message modes selectable in Advanced settings for `apiType`.
 * Always includes `'default'` and `'not-supported'`.
 */
export function selectableMidLoopModes(apiType: APIType): readonly MidLoopUserMessageMode[] {
  switch (apiType) {
    case 'anthropic':
    case 'responses_api':
    case 'chatgpt':
      return FULL_HTTP_MODES;
    case 'chatgpt-subscription':
      return CHATGPT_SUBSCRIPTION_MODES;
    case 'google':
    case 'bedrock':
      return NO_MID_SYSTEM_HTTP_MODES;
    case 'claude-agent':
      return CLAUDE_AGENT_MODES;
    case 'agy':
    case 'ds01-dummy-system':
      return NOT_SUPPORTED_ONLY_MODES;
  }
}

function extractHostname(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isBedrockShorthand(value: string): boolean {
  return /^bedrock:[a-z0-9-]+$/i.test(value);
}

function isAwsRegionShorthand(value: string): boolean {
  return /^[a-z]{2}(?:-[a-z]+)+-\d+$/i.test(value);
}

function isBedrockRuntimeHostname(hostname: string | null): boolean {
  return hostname !== null && /^bedrock-runtime\.[a-z0-9-]+\.amazonaws\.com$/i.test(hostname);
}

/**
 * Whether `apiDef` targets the first-party official endpoint for its `apiType`.
 * Fixed-backend providers (`claude-agent`, `chatgpt-subscription`, `agy`) are
 * always official; empty `baseUrl` on an HTTP provider uses its SDK's official
 * default host.
 */
export function isOfficialEndpoint(apiDef: Pick<APIDefinition, 'apiType' | 'baseUrl'>): boolean {
  const trimmed = apiDef.baseUrl?.trim() ?? '';

  switch (apiDef.apiType) {
    case 'claude-agent':
    case 'chatgpt-subscription':
    case 'agy':
      return true;
    case 'ds01-dummy-system':
      return false;
    case 'anthropic': {
      if (!trimmed) return true;
      if (isBedrockShorthand(trimmed)) return true;
      const hostname = extractHostname(trimmed);
      return hostname === 'api.anthropic.com' || isBedrockRuntimeHostname(hostname);
    }
    case 'bedrock': {
      if (!trimmed) return true;
      if (isBedrockShorthand(trimmed) || isAwsRegionShorthand(trimmed)) return true;
      return isBedrockRuntimeHostname(extractHostname(trimmed));
    }
    case 'google':
      if (!trimmed) return true;
      return extractHostname(trimmed) === 'generativelanguage.googleapis.com';
    case 'responses_api':
    case 'chatgpt':
      if (!trimmed) return true;
      return extractHostname(trimmed) === 'api.openai.com';
  }
}

function isBedrockNova2(modelId: string): boolean {
  return modelId.toLowerCase().includes('amazon.nova-2');
}

/**
 * True for Claude 3.7+ models (including Bedrock raw and cross-region profile
 * IDs such as `us.anthropic.claude-sonnet-4-5-...`), all of which support
 * Anthropic's `clear_thinking_20251015` context edit.
 */
function isClaude37OrNewer(modelId: string): boolean {
  const id = modelId.toLowerCase();
  if (!id.includes('claude-')) return false;
  if (/claude-3[.-]7\b/.test(id)) return true;
  if (/claude-(?:fable|mythos)(?:-|$)/.test(id)) return true;
  if (/claude-(?:[a-z]+-)?([4-9]|[1-9]\d+)(?:[.-]|$)/.test(id)) return true;
  return false;
}

/**
 * True for Claude generations that natively keep CoT across user turns by
 * default (Opus 4.5+, Sonnet 4.6+, Haiku 5+, Fable/Mythos 5+). Used as a
 * model-ID fallback on `bedrock`, where `getModelMetadataFor` does not index
 * `anthropic.ts` entries directly.
 */
function isClaudeNativeCrossTurnCoT(modelId: string): boolean {
  const id = modelId.toLowerCase();
  if (!id.includes('claude-')) return false;
  if (/claude-(?:fable|mythos)(?:-|$)/.test(id)) return true;
  if (/claude-(?:[a-z]+-)?([5-9]|[1-9]\d+)(?:[.-]|$)/.test(id)) return true;
  if (/claude-opus-4[.-]([5-9]|[1-9]\d+)(?:[.-]|$)/.test(id)) return true;
  if (/claude-(?:sonnet|haiku)-4[.-]([6-9]|[1-9]\d+)(?:[.-]|$)/.test(id)) return true;
  return false;
}

/**
 * Effective `thinkingKeepTurns` for a request: explicit user setting if set,
 * otherwise the model's native server-side default (`-1` = all turns, `1` =
 * current turn only).
 *
 * OpenAI's `reasoning.context` only exists on Responses (`responses_api` /
 * `chatgpt-subscription`), so GPT-5.6/6 on `chatgpt` (Chat Completions) always
 * falls back to `1`.
 */
export function resolveEffectiveThinkingKeepTurns(
  configured: number | undefined,
  model:
    | (Pick<Model, 'defaultThinkingKeepTurns' | 'reasoningHistoryParam'> & { id?: string })
    | undefined,
  apiType: APIType
): number {
  if (configured !== undefined) return configured;
  if (apiType === 'chatgpt' && model?.reasoningHistoryParam === 'reasoning_context') {
    return 1;
  }
  if (model?.defaultThinkingKeepTurns !== undefined) {
    return model.defaultThinkingKeepTurns;
  }
  if (apiType === 'bedrock' && model?.id) {
    if (isBedrockNova2(model.id) || isClaudeNativeCrossTurnCoT(model.id)) {
      return -1;
    }
  }
  return 1;
}

/**
 * Whether the model + API type pair can preserve chain-of-thought across user
 * turns — either natively (`defaultThinkingKeepTurns === -1`) or via an
 * explicit history-retention switch (`reasoningHistoryParam`, Anthropic/Bedrock
 * `clear_thinking_20251015`, or Bedrock Nova 2).
 */
export function modelSupportsCoTHistory(
  apiDef: Pick<APIDefinition, 'apiType'>,
  model: Pick<Model, 'id' | 'defaultThinkingKeepTurns' | 'reasoningHistoryParam'> | undefined
): boolean {
  if (!model) return false;
  // OpenAI's `reasoning.context` is Responses-API only; Chat Completions does
  // not round-trip encrypted reasoning.
  if (apiDef.apiType === 'chatgpt' && model.reasoningHistoryParam === 'reasoning_context') {
    return false;
  }
  if (model.defaultThinkingKeepTurns === -1) return true;
  if (model.reasoningHistoryParam !== undefined) return true;
  if (apiDef.apiType === 'anthropic' || apiDef.apiType === 'bedrock') {
    if (isClaude37OrNewer(model.id)) return true;
  }
  if (apiDef.apiType === 'bedrock' && isBedrockNova2(model.id)) {
    return true;
  }
  return false;
}

/**
 * Whether `mode` on `apiType` can faithfully deliver binary attachments
 * (images, PDFs, files) without dropping them. When false, attachment-bearing
 * queued batches defer to end-of-loop as a normal turn.
 */
export function modeSupportsAttachments(
  mode: ResolvedMidLoopUserMessageMode,
  apiType: APIType
): boolean {
  if (mode === 'mid-system-message') return false;
  if (mode === 'append-to-tool-result' && (apiType === 'chatgpt' || apiType === 'google')) {
    return false;
  }
  return true;
}

function supportsOfficialMidLoopWithReasoning(
  apiType: APIType,
  model: Pick<Model, 'id' | 'supportsOfficialMidLoopUserMessage'> | undefined
): boolean {
  // Official OpenAI Chat Completions does not round-trip encrypted reasoning;
  // reasoning models there must fall through to Rule 1.2 -> `not-supported`.
  if (apiType === 'chatgpt') return false;

  if (apiType === 'bedrock') {
    if (model?.supportsOfficialMidLoopUserMessage !== undefined) {
      return model.supportsOfficialMidLoopUserMessage;
    }
    if (model?.id) {
      return isBedrockNova2(model.id) || isClaudeNativeCrossTurnCoT(model.id);
    }
    return false;
  }

  return model?.supportsOfficialMidLoopUserMessage !== false;
}

export interface ResolveMidLoopUserMessageModeInput {
  apiDef: Pick<APIDefinition, 'apiType' | 'baseUrl' | 'advancedSettings'>;
  model?: Pick<
    Model,
    | 'id'
    | 'reasoningMode'
    | 'defaultThinkingKeepTurns'
    | 'reasoningHistoryParam'
    | 'supportsOfficialMidLoopUserMessage'
  >;
  enableReasoning: boolean;
  configuredThinkingKeepTurns?: number;
  pruneThinkingBeforeApiCall?: boolean;
}

/**
 * Resolve the concrete mid-loop user message injection strategy for a turn.
 *
 * Resolution order:
 * - Explicit non-`'default'` `advancedSettings.midLoopUserMessageMode` (clamped
 *   to `selectableMidLoopModes(apiType)`, falling back to `'not-supported'`).
 * - Managed-loop providers: `'stream-input'` for `claude-agent`, `'not-supported'`
 *   for `agy` / `ds01-dummy-system`.
 * - Non-reasoning turns: `'beside-tool-result'` on official endpoints,
 *   `'not-supported'` on custom/third-party endpoints.
 * - Reasoning-active turns on stateless HTTP providers:
 *   - Explicit `thinkingKeepTurns` of `0` or `1` (anything non-`-1` and `< 2`) or
 *     client pruning that strips thinking to `<= 1` turn drops back to
 *     `'not-supported'` even on official endpoints.
 *   - Rule 1.1: Official endpoint + official newest-model support →
 *     `'beside-tool-result'`.
 *   - Rule 1.2: Model supports CoT history AND effective keep-turns is `-1` or
 *     `>= 2` → `'beside-tool-result'`.
 *   - Rule 1.3: Safe fallback → `'not-supported'`.
 */
export function resolveMidLoopUserMessageMode(
  input: ResolveMidLoopUserMessageModeInput
): ResolvedMidLoopUserMessageMode {
  const {
    apiDef,
    model,
    enableReasoning,
    configuredThinkingKeepTurns,
    pruneThinkingBeforeApiCall,
  } = input;
  const { apiType } = apiDef;
  const configuredMode = apiDef.advancedSettings?.midLoopUserMessageMode;

  if (configuredMode && configuredMode !== 'default') {
    const allowed = selectableMidLoopModes(apiType);
    return allowed.includes(configuredMode) ? configuredMode : 'not-supported';
  }

  if (apiType === 'claude-agent') return 'stream-input';
  if (apiType === 'agy' || apiType === 'ds01-dummy-system') return 'not-supported';

  const official = isOfficialEndpoint(apiDef);

  const reasoningActive =
    model?.reasoningMode !== 'none' && (enableReasoning || model?.reasoningMode === 'always');
  if (!reasoningActive) {
    return official ? 'beside-tool-result' : 'not-supported';
  }

  const effectiveKeepTurns = resolveEffectiveThinkingKeepTurns(
    configuredThinkingKeepTurns,
    model,
    apiType
  );
  const keepsMultiTurnCoT = effectiveKeepTurns === -1 || effectiveKeepTurns >= 2;

  const explicitLowKeepTurns =
    configuredThinkingKeepTurns !== undefined &&
    configuredThinkingKeepTurns !== -1 &&
    configuredThinkingKeepTurns < 2;
  const clientPruningStripsCoT =
    apiDef.advancedSettings?.pruneThinking === true ||
    (pruneThinkingBeforeApiCall === true &&
      configuredThinkingKeepTurns !== undefined &&
      configuredThinkingKeepTurns >= 0 &&
      configuredThinkingKeepTurns < 2);

  if (explicitLowKeepTurns || clientPruningStripsCoT) {
    return 'not-supported';
  }

  // Rule 1.1: Official endpoint with official newest-model compatibility.
  if (official && supportsOfficialMidLoopWithReasoning(apiType, model)) {
    return 'beside-tool-result';
  }

  // Rule 1.2: Multi-turn CoT preservation active on a CoT-history-capable model.
  if (modelSupportsCoTHistory(apiDef, model) && keepsMultiTurnCoT) {
    return 'beside-tool-result';
  }

  // Rule 1.3: Safe fallback (wait for loop end).
  return 'not-supported';
}
