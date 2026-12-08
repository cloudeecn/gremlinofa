/**
 * Comprehensive Model Metadata Types
 * Unified schema for model information from OpenAI, Anthropic, xAI, OpenRouter, and other providers
 */

import type { APIDefinition, APIType, ModelKnowledge, Model } from '../../../protocol/types';
import { ANTHROPIC_MODELS } from './model_metadatas/anthropic';
import { OPENAI_MODELS } from './model_metadatas/openai';
import { XAI_MODELS } from './model_metadatas/xai';
import { GOOGLE_MODELS } from './model_metadatas/google';
import { XIAOMI_MODELS } from './model_metadatas/xiaomi';
import { DEEPSEEK_MODELS } from './model_metadatas/deepseek';
import { BYTEDANCE_MODELS } from './model_metadatas/bytedance';
import { ALIBABA_MODELS } from './model_metadatas/alibaba';
import { MOONSHOT_MODELS } from './model_metadatas/moonshot';
import { ZHIPU_MODELS } from './model_metadatas/zhipu';
import { OTHER_MODELS } from './model_metadatas/others';
import { resolveModelPricing } from './modelPricing';

// Combined model knowledge from all providers
const ALL_MODEL_KNOWLEDGE: ModelKnowledge[] = [
  ...ANTHROPIC_MODELS,
  ...OPENAI_MODELS,
  ...XAI_MODELS,
  ...GOOGLE_MODELS,
  ...XIAOMI_MODELS,
  ...DEEPSEEK_MODELS,
  ...BYTEDANCE_MODELS,
  ...ALIBABA_MODELS,
  ...MOONSHOT_MODELS,
  ...ZHIPU_MODELS,
  ...OTHER_MODELS,
];

// Flattened match entry with single match condition
interface FlattenedModelKnowledge {
  knowledge: ModelKnowledge;
  match: ModelKnowledge['matches'][0];
}

interface ModelKnowledgeStorage {
  exactModelIdIndex: Map<string, ModelKnowledge>;
  modelKnowledges: FlattenedModelKnowledge[];
}

// apiDefinitionId -> ModelKnowledgeStorage map
const modelKnowledgesCache: Map<string, ModelKnowledgeStorage> = new Map();

/**
 * Check if endpoint matches the apiDefinition's baseUrl
 * - undefined endpoint: pass (no restriction)
 * - empty array: fail (explicitly no endpoints allowed)
 * - array with elements: pass if baseUrl exactly matches any entry (string or RegExp.test())
 */
function matchesEndpoint(baseUrl: string, endpoints: Array<RegExp | string> | undefined): boolean {
  if (endpoints === undefined) return true;
  if (endpoints.length === 0) return false;
  return endpoints.some(ep => {
    if (ep instanceof RegExp) {
      return ep.test(baseUrl);
    }
    return baseUrl === ep;
  });
}

/**
 * Calculate match specificity score for sorting
 * Higher score = more specific match
 */
function getMatchSpecificityScore(match: ModelKnowledge['matches'][0]): number {
  let score = 0;

  // Exact matches are most specific (handled separately via index)
  // For fuzz matches, prioritize by prefix/postfix presence and length
  if (match.modelIdFuzz) {
    for (const fuzz of match.modelIdFuzz) {
      const hasPrefix = !!fuzz.modelIdPrefix;
      const hasPostfix = !!fuzz.modelIdPostfix;
      const prefixLen = fuzz.modelIdPrefix?.length ?? 0;
      const postfixLen = fuzz.modelIdPostfix?.length ?? 0;

      // Score by presence: both > postfix only > prefix only
      let presenceScore = 0;
      if (hasPrefix && hasPostfix) {
        presenceScore = 3000;
      } else if (hasPostfix) {
        presenceScore = 2000;
      } else if (hasPrefix) {
        presenceScore = 1000;
      }

      // Add length for specificity
      const lengthScore = prefixLen + postfixLen;

      score = Math.max(score, presenceScore + lengthScore);
    }
  }

  return score;
}

/**
 * Compare two flattened entries for sorting (descending by specificity)
 */
function compareMatchSpecificity(a: FlattenedModelKnowledge, b: FlattenedModelKnowledge): number {
  const scoreA = getMatchSpecificityScore(a.match);
  const scoreB = getMatchSpecificityScore(b.match);
  return scoreB - scoreA;
}

/**
 * Which knowledge entries an API type reads. Subscription-backed providers
 * have no price list of their own, so they borrow the entries of the API that
 * serves the same models: cost then reads as "what this would cost on an API key".
 */
function knowledgeApiTypes(apiType: APIType): APIType[] {
  // The ChatGPT backend serves the same gpt-5.x / codex slugs the Responses API does.
  if (apiType === 'chatgpt-subscription') return ['responses_api'];
  // agy resells Gemini, Claude, and OpenAI/GPT models under ids that keep the
  // vendor's prefix (`gemini-4-neon`, `claude-opus-5-5`, `gpt-5.4`).
  if (apiType === 'agy') return ['google', 'anthropic', 'responses_api'];
  return [apiType];
}

/**
 * Build model knowledge storage for an API definition
 */
function buildModelKnowledgeStorage(apiDefinition: APIDefinition): ModelKnowledgeStorage {
  const storage: ModelKnowledgeStorage = {
    exactModelIdIndex: new Map(),
    modelKnowledges: [],
  };

  const { baseUrl } = apiDefinition;
  const apiTypes = knowledgeApiTypes(apiDefinition.apiType);

  // Step 1 & 2: Flatten and filter matches
  for (const knowledge of ALL_MODEL_KNOWLEDGE) {
    if (!knowledge) continue;
    for (const match of knowledge.matches) {
      // Check apiType match
      if (!match.apiType.some(type => apiTypes.includes(type))) continue;

      // Check endpoint match
      if (!matchesEndpoint(baseUrl, match.endpoint)) continue;

      // Create flattened entry
      const flattened: FlattenedModelKnowledge = { knowledge, match };

      // Add to exact index if has exact matches
      if (match.modelIdExact) {
        for (const exactId of match.modelIdExact) {
          // First match wins for exact index
          if (!storage.exactModelIdIndex.has(exactId)) {
            storage.exactModelIdIndex.set(exactId, knowledge);
          }
        }
      }

      // Add to fuzz list if has fuzz patterns
      if (match.modelIdFuzz && match.modelIdFuzz.length > 0) {
        storage.modelKnowledges.push(flattened);
      }
    }
  }

  // Step 3: Sort fuzz matches by specificity
  storage.modelKnowledges.sort(compareMatchSpecificity);

  return storage;
}

/**
 * Get or build model knowledge storage for an API definition
 */
const getModelKnowledges = (apiDefinition: APIDefinition): ModelKnowledgeStorage => {
  const apiDefinitionId = apiDefinition.id;
  let storage = modelKnowledgesCache.get(apiDefinitionId);
  if (storage) return storage;

  storage = buildModelKnowledgeStorage(apiDefinition);
  modelKnowledgesCache.set(apiDefinitionId, storage);
  return storage;
};

/**
 * Check if modelId matches a fuzz pattern (prefix and/or postfix)
 */
function fuzzMatchModelId(
  modelId: string,
  fuzzPatterns: NonNullable<ModelKnowledge['matches'][0]['modelIdFuzz']>
): boolean {
  return fuzzPatterns.some(fuzz => {
    const { modelIdPrefix, modelIdPostfix } = fuzz;
    const matchesPrefix = !modelIdPrefix || modelId.startsWith(modelIdPrefix);
    const matchesPostfix = !modelIdPostfix || modelId.endsWith(modelIdPostfix);
    return matchesPrefix && matchesPostfix;
  });
}

/**
 * Deep clone ModelKnowledge fields into a Model (excluding matches)
 */
function cloneKnowledgeToModel(
  knowledge: ModelKnowledge
): Omit<Model, 'id' | 'name' | 'apiType' | 'matchedMode'> {
  const {
    matches: _matches, // Exclude matches
    ...metadata
  } = knowledge;

  // Deep clone to avoid mutation
  return JSON.parse(JSON.stringify(metadata));
}

/**
 * Get model metadata for a specific model ID
 */
export const getModelMetadataFor = (apiDefinition: APIDefinition, modelId: string): Model => {
  const storage = getModelKnowledges(apiDefinition);

  // Try exact match first
  const exactMatch = storage.exactModelIdIndex.get(modelId);
  if (exactMatch) {
    return {
      id: modelId,
      name: modelId,
      apiType: apiDefinition.apiType,
      matchedMode: 'exact',
      ...cloneKnowledgeToModel(exactMatch),
    };
  }

  // Try fuzz match
  for (const { knowledge, match } of storage.modelKnowledges) {
    if (match.modelIdFuzz && fuzzMatchModelId(modelId, match.modelIdFuzz)) {
      return {
        id: modelId,
        name: modelId,
        apiType: apiDefinition.apiType,
        matchedMode: 'fuzz',
        ...cloneKnowledgeToModel(knowledge),
      };
    }
  }

  // Try matching with provider prefix stripped (e.g., "openai/gpt-5.4" -> "gpt-5.4")
  const slashIndex = modelId.indexOf('/');
  if (slashIndex > 0 && slashIndex < modelId.length - 1) {
    const strippedId = modelId.substring(slashIndex + 1);

    const strippedExact = storage.exactModelIdIndex.get(strippedId);
    if (strippedExact) {
      return {
        id: modelId,
        name: modelId,
        apiType: apiDefinition.apiType,
        matchedMode: 'exact',
        ...cloneKnowledgeToModel(strippedExact),
      };
    }

    for (const { knowledge, match } of storage.modelKnowledges) {
      if (match.modelIdFuzz && fuzzMatchModelId(strippedId, match.modelIdFuzz)) {
        return {
          id: modelId,
          name: modelId,
          apiType: apiDefinition.apiType,
          matchedMode: 'fuzz',
          ...cloneKnowledgeToModel(knowledge),
        };
      }
    }
  }

  // No match - return default with minimal info
  return {
    id: modelId,
    name: modelId,
    apiType: apiDefinition.apiType,
    matchedMode: 'default',
  };
};

/**
 * Clear cached model knowledge (useful when API definitions change)
 */
export const clearModelKnowledgeCache = (apiDefinitionId?: string): void => {
  if (apiDefinitionId) {
    modelKnowledgesCache.delete(apiDefinitionId);
  } else {
    modelKnowledgesCache.clear();
  }
};

// ============================================================================
// Pricing & Cost Utilities
// ============================================================================

/**
 * Check if cost calculation is unreliable for a model/usage combination.
 * Cost is unreliable when:
 * - Model's matchedMode is 'unreliable' or 'default' (unknown model)
 * - Any price is undefined when corresponding count is non-zero
 * - Cache tokens fall back to inputPrice when cache-specific price is missing
 *
 * @param model - Model with pricing info
 * @param inputTokens - Input/prompt tokens
 * @param outputTokens - Output/completion tokens
 * @param reasoningTokens - Internal reasoning tokens (o-series, gpt-5)
 * @param cacheCreationTokens - Anthropic cache write tokens
 * @param cacheReadTokens - Cache hit tokens
 * @param webSearchCount - Number of web search requests
 * @returns True if cost calculation is unreliable
 */
export function isCostUnreliable(
  model: Model,
  inputTokens: number,
  outputTokens: number,
  reasoningTokens?: number,
  cacheCreationTokens?: number,
  cacheReadTokens?: number,
  webSearchCount?: number
): boolean {
  // Model metadata is unreliable or unknown
  if (model.matchedMode === 'unreliable' || model.matchedMode === 'default') {
    return true;
  }

  // Check if any price is undefined when count is non-zero
  if (inputTokens > 0 && model.inputPrice === undefined) return true;
  if (outputTokens > 0 && model.outputPrice === undefined) return true;
  if (
    reasoningTokens &&
    reasoningTokens > 0 &&
    model.reasoningPrice === undefined &&
    model.outputPrice === undefined
  )
    return true;
  // Cache tokens fall back to inputPrice when cache-specific price is missing
  if (
    cacheCreationTokens &&
    cacheCreationTokens > 0 &&
    model.cacheWritePrice === undefined &&
    model.inputPrice === undefined
  )
    return true;
  if (
    cacheReadTokens &&
    cacheReadTokens > 0 &&
    model.cacheReadPrice === undefined &&
    model.inputPrice === undefined
  )
    return true;
  if (webSearchCount && webSearchCount > 0 && model.webSearchPrice === undefined) return true;

  return false;
}

/**
 * Calculate cost for a message based on model pricing.
 * Stateless function that works with any Model or ModelMetadata object.
 *
 * @param model - Model with pricing info (null returns 0)
 * @param inputTokens - Input/prompt tokens
 * @param outputTokens - Output/completion tokens
 * @param reasoningTokens - Internal reasoning tokens (o-series, gpt-5)
 * @param cacheCreationTokens - Anthropic cache write tokens
 * @param cacheReadTokens - Cache hit tokens
 * @param webSearchCount - Number of web search requests
 * @param cacheTtl - Anthropic cache TTL ('5m' default = the 1.25× input
 *   multiplier already baked into `cacheWritePrice`; '1h' = 2× input, so we
 *   scale the stored price by 2/1.25 = 1.6× for writes only. Reads cost the same.)
 * @param tierMultiplier - Service-tier price multiplier (1.0 default, 0.5 for
 *   the flex/batch tier). Applied to every token-priced line; per-request
 *   fees (webSearchPrice, requestPrice) are not discounted.
 * @param promptTokens - Prompt size of one request, used to pick the context
 *   pricing tier. Defaults to input + cache write + cache read; pass it when
 *   the token counts sum several requests.
 * @returns Total cost in USD
 */
export function calculateCost(
  model: Model,
  inputTokens: number,
  outputTokens: number,
  reasoningTokens?: number,
  cacheCreationTokens?: number,
  cacheReadTokens?: number,
  webSearchCount?: number,
  cacheTtl?: '5m' | '1h',
  tierMultiplier: number = 1.0,
  promptTokens?: number
): number {
  let cost = 0;
  const prices = resolveModelPricing(model, {
    promptTokens: promptTokens ?? inputTokens + (cacheCreationTokens ?? 0) + (cacheReadTokens ?? 0),
  });

  // Token-based costs (per 1M tokens)
  if (prices.inputPrice) {
    cost += (inputTokens / 1_000_000) * prices.inputPrice * tierMultiplier;
  }
  if (prices.outputPrice) {
    cost += (outputTokens / 1_000_000) * prices.outputPrice * tierMultiplier;
  }
  if (reasoningTokens) {
    const price = prices.reasoningPrice ?? prices.outputPrice;
    if (price) {
      cost += (reasoningTokens / 1_000_000) * price * tierMultiplier;
    }
  }
  // Cache tokens use their specific price, falling back to inputPrice
  if (cacheCreationTokens) {
    const basePrice = prices.cacheWritePrice ?? prices.inputPrice;
    if (basePrice) {
      const price = cacheTtl === '1h' ? basePrice * 1.6 : basePrice;
      cost += (cacheCreationTokens / 1_000_000) * price * tierMultiplier;
    }
  }
  if (cacheReadTokens) {
    const price = prices.cacheReadPrice ?? prices.inputPrice;
    if (price) {
      cost += (cacheReadTokens / 1_000_000) * price * tierMultiplier;
    }
  }

  // Per-request costs (not discounted by tier — flat-rate)
  if (model.webSearchPrice && webSearchCount) {
    cost += webSearchCount * model.webSearchPrice;
  }
  if (model.requestPrice) {
    cost += model.requestPrice;
  }

  return cost;
}

/**
 * Format model pricing for UI display.
 * Shows input/cache/output prices and context window.
 *
 * @param model - Model with pricing info
 * @returns Formatted string like "In: $2.5/Cache: $1.25/Out: $10 | 128k ctx" or "Free | 4k ctx"
 */
export function formatModelPricing(model: Model | null): string {
  if (!model) return 'Unknown';

  const contextK = model.contextWindow ? Math.round(model.contextWindow / 1000) : 0;
  const contextStr = contextK > 0 ? `${contextK}k ctx` : '';
  const prices = resolveModelPricing(model);

  // Check if model is free (all prices are 0 or undefined)
  const isFree =
    !prices.inputPrice && !prices.outputPrice && !prices.cacheReadPrice && !prices.cacheWritePrice;

  if (isFree) {
    return `Free${contextStr ? ` | ${contextStr}` : ''}`;
  }

  // Build pricing string
  const parts: string[] = [];
  if (prices.inputPrice !== undefined) {
    parts.push(`In: $${prices.inputPrice}`);
  }
  if (prices.cacheReadPrice !== undefined) {
    parts.push(`Cache: $${prices.cacheReadPrice}`);
  }
  if (prices.outputPrice !== undefined) {
    parts.push(`Out: $${prices.outputPrice}`);
  }

  const priceStr = parts.join('/');
  return contextStr ? `${priceStr} | ${contextStr}` : priceStr;
}

// ============================================================================
// Size Formatting Utilities
// ============================================================================

/**
 * Format byte size for human-readable display.
 *
 * @param bytes - Size in bytes
 * @returns Formatted string like "2.3 GB" or "500 MB"
 */
export function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}
