/**
 * Google Gemini Stream Mapper
 *
 * Maps GenerateContentResponse chunks from the Google Gen AI SDK
 * to the app's StreamChunk format for consistent rendering.
 */

import type { GenerateContentResponse, Part } from '@google/genai';
import type { StreamChunk } from './baseClient';

/**
 * State tracker for mapping Google stream chunks to StreamChunks
 */
export interface GoogleMapperState {
  currentPartType: 'text' | 'thinking' | null;
  pendingFunctionCall: {
    name: string;
    args: Record<string, unknown>;
  } | null;
  inputTokens: number;
  outputTokens: number;
  thoughtsTokens: number;
  cacheReadTokens: number;
  /** Search blocks emitted so far; also the suffix that keeps their ids unique. */
  searchCount: number;
  /** The newest search block. Grounding sources attach here: the API does not say which query found which source. */
  lastSearchId: string | null;
  /** Searches arrived as `toolCall` parts, so the queries in the grounding metadata are repeats. */
  sawSearchToolCall: boolean;
  /** How much of the (cumulative) grounding metadata is already emitted. */
  groundingQueriesEmitted: number;
  groundingSourcesEmitted: number;
}

/**
 * Create initial mapper state
 */
export function createMapperState(): GoogleMapperState {
  return {
    currentPartType: null,
    pendingFunctionCall: null,
    inputTokens: 0,
    outputTokens: 0,
    thoughtsTokens: 0,
    cacheReadTokens: 0,
    searchCount: 0,
    lastSearchId: null,
    sawSearchToolCall: false,
    groundingQueriesEmitted: 0,
    groundingSourcesEmitted: 0,
  };
}

/**
 * Map a single Google GenerateContentResponse chunk to StreamChunk(s).
 * Returns chunks and updated state.
 */
export function mapGoogleChunkToStreamChunks(
  chunk: GenerateContentResponse,
  state: GoogleMapperState
): { chunks: StreamChunk[]; state: GoogleMapperState } {
  const chunks: StreamChunk[] = [];
  const newState = { ...state };

  const closeOpenBlock = () => {
    if (newState.currentPartType === 'text') {
      chunks.push({ type: 'content.end' });
    } else if (newState.currentPartType === 'thinking') {
      chunks.push({ type: 'thinking.end' });
    }
    newState.currentPartType = null;
  };
  const emitSearch = (query: string) => {
    const searchId = `gs_${newState.searchCount++}`;
    newState.lastSearchId = searchId;
    chunks.push({ type: 'web_search.start', id: searchId });
    chunks.push({ type: 'web_search', id: searchId, query });
  };

  const candidate = chunk.candidates?.[0];
  const parts = candidate?.content?.parts;

  if (parts) {
    for (const part of parts) {
      if (part.thought && part.text) {
        // Thinking part
        if (newState.currentPartType !== 'thinking') {
          closeOpenBlock();
          chunks.push({ type: 'thinking.start' });
          newState.currentPartType = 'thinking';
        }
        chunks.push({ type: 'thinking', content: part.text });
      } else if (part.text !== undefined && part.text !== null && !part.thought) {
        // Text part
        if (newState.currentPartType !== 'text') {
          closeOpenBlock();
          chunks.push({ type: 'content.start' });
          newState.currentPartType = 'text';
        }
        chunks.push({ type: 'content', content: part.text });
      } else if (part.functionCall) {
        closeOpenBlock();

        const name = part.functionCall.name ?? 'unknown';
        chunks.push({
          type: 'tool_use',
          id: part.functionCall.id!,
          name,
          input: (part.functionCall.args as Record<string, unknown>) ?? {},
        });
      } else if (part.toolCall?.toolType === 'GOOGLE_SEARCH_WEB') {
        // Server-side search, sent as a part only when the request sets
        // includeServerSideToolInvocations (web search next to function tools).
        const queries = part.toolCall.args?.queries;
        if (Array.isArray(queries)) {
          closeOpenBlock();
          newState.sawSearchToolCall = true;
          for (const query of queries) {
            if (typeof query === 'string') emitSearch(query);
          }
        }
      }
    }
  }

  // Handle grounding metadata from the candidate
  const grounding = candidate?.groundingMetadata;
  if (grounding) {
    const queries = grounding.webSearchQueries ?? [];
    if (!newState.sawSearchToolCall && queries.length > newState.groundingQueriesEmitted) {
      closeOpenBlock();
      for (const query of queries.slice(newState.groundingQueriesEmitted)) {
        emitSearch(query);
      }
      newState.groundingQueriesEmitted = queries.length;
    }
    const sources = grounding.groundingChunks ?? [];
    if (newState.lastSearchId && sources.length > newState.groundingSourcesEmitted) {
      for (const source of sources.slice(newState.groundingSourcesEmitted)) {
        if (source.web) {
          chunks.push({
            type: 'web_search.result',
            tool_use_id: newState.lastSearchId,
            title: source.web.title,
            url: source.web.uri,
          });
        }
      }
      newState.groundingSourcesEmitted = sources.length;
    }
  }

  // Handle finish reason — close any open blocks
  const finishReason = candidate?.finishReason;
  if (finishReason && finishReason !== 'FINISH_REASON_UNSPECIFIED') {
    closeOpenBlock();
  }

  // Handle usage metadata
  const usage = chunk.usageMetadata;
  if (usage) {
    const cachedTokens = usage.cachedContentTokenCount ?? 0;
    newState.inputTokens = (usage.promptTokenCount ?? 0) - cachedTokens;
    newState.outputTokens = usage.candidatesTokenCount ?? 0;
    newState.thoughtsTokens = usage.thoughtsTokenCount ?? 0;
    newState.cacheReadTokens = cachedTokens;

    chunks.push({
      type: 'token_usage',
      inputTokens: (usage.promptTokenCount ?? 0) - cachedTokens,
      outputTokens: usage.candidatesTokenCount,
      cacheReadTokens: cachedTokens > 0 ? cachedTokens : undefined,
      reasoningTokens: usage.thoughtsTokenCount,
    });
  }

  return { chunks, state: newState };
}

/**
 * Map Google finish reason to our stop reason string. The client treats a
 * missing finish reason as a cut-off stream before getting here.
 */
export function mapGoogleFinishReason(finishReason: string): string {
  if (finishReason === 'STOP') return 'end_turn';
  if (finishReason === 'MAX_TOKENS') return 'max_tokens';
  if (finishReason === 'SAFETY') return 'safety';
  if (finishReason === 'RECITATION') return 'recitation';
  return finishReason;
}

/**
 * Extract text content from Google Part[].
 * Excludes thought parts.
 */
export function extractTextFromParts(parts: Part[]): string {
  return parts
    .filter(p => p.text && !p.thought)
    .map(p => p.text!)
    .join('');
}

/**
 * Extract thinking content from Google Part[].
 */
export function extractThinkingFromParts(parts: Part[]): string | undefined {
  const thinking = parts
    .filter(p => p.text && p.thought)
    .map(p => p.text!)
    .join('');
  return thinking || undefined;
}
