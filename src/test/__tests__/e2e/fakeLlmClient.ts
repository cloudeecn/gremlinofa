import { extractToolUseBlocks } from '../../../shared/engine/lib/apiHelpers';
import type {
  APIClient,
  SendMessageOptions,
  StreamChunk,
  StreamResult,
} from '../../../shared/services/api/baseClient';
import type { APIDefinition, Message, Model, ToolUseBlock } from '../../../shared/protocol/types';

export interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

export function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export interface ScriptedToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ScriptedTurn {
  /** Explicit stream chunks; if omitted, synthesized from `thinking`, `text`, and `toolCalls`. */
  chunks?: StreamChunk[];
  text?: string;
  thinking?: string;
  toolCalls?: ScriptedToolCall[];
  stopReason?: string;
  inputTokens?: number;
  outputTokens?: number;
  error?: {
    message: string;
    status?: number;
    stack?: string;
  };
  /** Wait before yielding the first chunk. */
  beforeChunks?: Promise<void>;
  /**
   * Fires right after the first yielded chunk has been consumed by
   * `agenticLoopGenerator` (so `inFlightAssembler.pushChunk` and `first_chunk`
   * have already executed). `gate` then suspends until resolved or aborted.
   */
  afterFirstChunk?: {
    onDelivered?: () => void;
    gate?: Promise<void>;
  };
  /** Fires after all chunks have been consumed and before returning `StreamResult`. */
  beforeReturn?: {
    onReady?: () => void;
    gate?: Promise<void>;
  };
}

export interface RecordedLlmCall {
  messages: Message<unknown>[];
  modelId: string;
  apiDefinition: APIDefinition;
  options: SendMessageOptions;
}

function makeAbortError(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

function awaitWithAbort(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(makeAbortError());
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(makeAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

function ensureContentBoundaries(rawChunks: StreamChunk[]): StreamChunk[] {
  const hasStart = rawChunks.some(c => c.type === 'content.start');
  if (hasStart) return rawChunks;

  const out: StreamChunk[] = [];
  let inContent = false;
  for (const chunk of rawChunks) {
    if (chunk.type === 'content') {
      if (!inContent) {
        out.push({ type: 'content.start' });
        inContent = true;
      }
      out.push(chunk);
    } else {
      if (inContent) {
        out.push({ type: 'content.end' });
        inContent = false;
      }
      out.push(chunk);
    }
  }
  if (inContent) {
    out.push({ type: 'content.end' });
  }
  return out;
}

function synthesizeChunks(turn: ScriptedTurn): StreamChunk[] {
  if (turn.chunks) return ensureContentBoundaries(turn.chunks);
  const chunks: StreamChunk[] = [];
  if (turn.thinking) {
    chunks.push({ type: 'thinking.start' });
    chunks.push({ type: 'thinking', content: turn.thinking });
    chunks.push({ type: 'thinking.end' });
  }
  if (turn.text) {
    chunks.push({ type: 'content.start' });
    chunks.push({ type: 'content', content: turn.text });
    chunks.push({ type: 'content.end' });
  }
  if (turn.toolCalls) {
    for (const tc of turn.toolCalls) {
      chunks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input });
    }
  }
  return chunks;
}

function deriveTextContent(turn: ScriptedTurn, chunks: StreamChunk[]): string {
  if (turn.text !== undefined) return turn.text;
  return chunks
    .filter((c): c is { type: 'content'; content: string } => c.type === 'content')
    .map(c => c.content)
    .join('');
}

function buildAnthropicFullContent(
  textContent: string,
  toolCalls: ScriptedToolCall[] | undefined
): unknown[] {
  const blocks: unknown[] = [];
  if (textContent) {
    blocks.push({ type: 'text', text: textContent });
  }
  if (toolCalls) {
    for (const tc of toolCalls) {
      blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input });
    }
  }
  return blocks;
}

/**
 * Deterministic `APIClient` registered for `'anthropic'` via
 * `GremlinServer.setBootstrapServerClientFactories`. Replaces only the external
 * LLM boundary while keeping the full engine, loop, tool registry, VFS, and
 * storage stack real.
 */
export class FakeLlmClient implements APIClient {
  private readonly models: Model[];
  private readonly queue: ScriptedTurn[] = [];
  readonly calls: RecordedLlmCall[] = [];

  constructor(models: Model[]) {
    this.models = models;
  }

  enqueueTurn(turn: ScriptedTurn): void {
    this.queue.push(turn);
  }

  enqueueText(text: string, overrides: Partial<ScriptedTurn> = {}): void {
    this.queue.push({ text, ...overrides });
  }

  reset(): void {
    this.queue.length = 0;
    this.calls.length = 0;
  }

  async discoverModels(_apiDefinition: APIDefinition): Promise<Model[]> {
    return this.models;
  }

  shouldPrependPrefill(_apiDefinition: APIDefinition): boolean {
    return false;
  }

  extractToolUseBlocks(fullContent: unknown): ToolUseBlock[] {
    return extractToolUseBlocks('anthropic', fullContent);
  }

  async *sendMessageStream(
    messages: Message<unknown>[],
    modelId: string,
    apiDefinition: APIDefinition,
    options: SendMessageOptions
  ): AsyncGenerator<StreamChunk, StreamResult<unknown>, unknown> {
    this.calls.push({
      messages: [...messages],
      modelId,
      apiDefinition,
      options,
    });

    const turn = this.queue.shift();
    if (!turn) {
      throw new Error(
        `FakeLlmClient: no scripted turn queued for call #${this.calls.length} (model=${modelId})`
      );
    }

    if (options.signal.aborted) {
      throw makeAbortError();
    }

    if (turn.beforeChunks) {
      await awaitWithAbort(turn.beforeChunks, options.signal);
    }

    const chunks = synthesizeChunks(turn);
    let yieldedFirst = false;

    for (const chunk of chunks) {
      if (options.signal.aborted) {
        throw makeAbortError();
      }
      yield chunk;
      const isStartMarker = chunk.type === 'content.start' || chunk.type === 'thinking.start';
      if (!yieldedFirst && !isStartMarker) {
        yieldedFirst = true;
        if (turn.afterFirstChunk) {
          turn.afterFirstChunk.onDelivered?.();
          if (turn.afterFirstChunk.gate) {
            await awaitWithAbort(turn.afterFirstChunk.gate, options.signal);
          }
        }
      }
    }

    if (turn.beforeReturn) {
      turn.beforeReturn.onReady?.();
      if (turn.beforeReturn.gate) {
        await awaitWithAbort(turn.beforeReturn.gate, options.signal);
      }
    }

    if (options.signal.aborted) {
      throw makeAbortError();
    }

    const textContent = deriveTextContent(turn, chunks);
    if (turn.error) {
      return {
        textContent,
        fullContent: buildAnthropicFullContent(textContent, turn.toolCalls),
        error: turn.error,
        inputTokens: turn.inputTokens ?? 0,
        outputTokens: turn.outputTokens ?? 0,
      };
    }

    const stopReason =
      turn.stopReason ?? (turn.toolCalls && turn.toolCalls.length > 0 ? 'tool_use' : 'end_turn');

    return {
      textContent,
      thinkingContent: turn.thinking,
      hasCoT: Boolean(turn.thinking),
      fullContent: buildAnthropicFullContent(textContent, turn.toolCalls),
      stopReason,
      servedModel: modelId,
      inputTokens: turn.inputTokens ?? 120,
      outputTokens: turn.outputTokens ?? 45,
    };
  }
}
