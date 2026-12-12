/**
 * Unit tests for the Claude Agent SDK client.
 *
 * The real SDK spawns the host `claude` CLI subprocess, so every test
 * injects a fake `query` that returns a scripted async iterable of
 * `SDKMessage`-shaped events. We assert the StreamChunk[] sequence,
 * the StreamResult shape, and the SDK options derived from our
 * GremlinOFA-side knobs (reasoning, auth, resume).
 */
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import {
  ClaudeAgentClient,
  buildUserContentBlocks,
  redactContentBlocks,
  classifyTurnError,
  describeFallback,
  parseExtraArgs,
  bridgedToolName,
  toolInputKey,
  extractToolResponseText,
  detectTruncation,
  trimBlockJson,
  mapSdkUsage,
  type TurnOutcomeSignals,
} from '../claudeAgentClient';
import type {
  APIDefinition,
  ClientSideTool,
  Message,
  ToolContext,
} from '../../shared/protocol/types';
import { APIService, type APIServiceDeps } from '../../shared/services/api/apiService';
import type { StreamChunk } from '../../shared/services/api/baseClient';
import { StreamingContentAssembler } from '../../shared/services/streaming/StreamingContentAssembler';
import { ClientSideToolRegistry } from '../../shared/services/tools/clientSideTools';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

function makeDeps(): APIServiceDeps {
  return {
    storage: {} as APIServiceDeps['storage'],
    toolRegistry: {} as APIServiceDeps['toolRegistry'],
    encryption: {} as APIServiceDeps['encryption'],
  };
}

function makeApiDef(overrides: Partial<APIDefinition> = {}): APIDefinition {
  return {
    id: 'def_test',
    apiType: 'claude-agent',
    name: 'test',
    baseUrl: '',
    apiKey: '',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function userMessage(text: string): Message<unknown> {
  return {
    id: 'm1',
    role: 'user',
    content: { type: 'text', content: text },
    timestamp: new Date(),
  };
}

interface ScriptedTurn {
  uuid?: string;
  text?: string;
  thinking?: string;
  subtype?: 'success' | 'error_during_execution';
  stop_reason?: string;
}

function makeFakeQuery(
  turn: ScriptedTurn,
  optsSink: { value?: unknown } = {},
  promptSink: { value?: unknown; messages?: unknown[] } = {}
) {
  // The signature mirrors `@anthropic-ai/claude-agent-sdk`'s `query`.
  return vi.fn((params: { prompt: unknown; options?: unknown }) => {
    optsSink.value = params.options;
    promptSink.value = params.prompt;
    const iter = (async function* () {
      // Drain an AsyncIterable prompt first, the way the SDK's streamInput
      // consumes it before (or while) the CLI produces output.
      const p = params.prompt;
      if (p !== null && typeof p === 'object' && Symbol.asyncIterator in p) {
        promptSink.messages = [];
        for await (const m of p as AsyncIterable<unknown>) {
          promptSink.messages.push(m);
        }
      }
      yield {
        type: 'system' as const,
        subtype: 'init' as const,
        session_id: 'sess-1',
      };
      yield {
        type: 'assistant' as const,
        uuid: turn.uuid ?? 'asst-uuid-1',
        session_id: 'sess-1',
        message: {
          content: [
            ...(turn.thinking ? [{ type: 'thinking', thinking: turn.thinking }] : []),
            ...(turn.text ? [{ type: 'text', text: turn.text }] : []),
          ],
        },
      };
      yield {
        type: 'result' as const,
        subtype: turn.subtype ?? 'success',
        stop_reason: turn.stop_reason ?? 'end_turn',
        usage: {
          input_tokens: 10,
          output_tokens: 20,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens_details: { thinking_tokens: 8 },
        },
      };
    })();
    return iter as unknown;
  });
}

/**
 * Scripts a turn that closes as subtype=success but renders nothing useful —
 * the empty-response shape we're instrumenting. Optionally carries an assistant
 * `error` and/or a `rate_limit_event` with a given status.
 */
function makeFailingTurnQuery(opts: {
  assistantError?: string;
  rateLimitStatus?: 'allowed' | 'allowed_warning' | 'rejected';
  text?: string;
  thinking?: { thinking: string; signature?: string };
  /** BetaMessage-level stop_reason on the assistant message. */
  messageStopReason?: string;
  /** Final text on the result message (the `result` string). */
  resultText?: string;
  /** End the SDK iterator before the `result` message. */
  omitResult?: boolean;
}) {
  return vi.fn(
    () =>
      (async function* () {
        yield { type: 'system' as const, subtype: 'init' as const, session_id: 's' };
        yield {
          type: 'assistant' as const,
          uuid: 'a1',
          session_id: 's',
          ...(opts.assistantError ? { error: opts.assistantError } : {}),
          message: {
            ...(opts.messageStopReason ? { stop_reason: opts.messageStopReason } : {}),
            content: [
              ...(opts.thinking
                ? [
                    {
                      type: 'thinking',
                      thinking: opts.thinking.thinking,
                      signature: opts.thinking.signature,
                    },
                  ]
                : []),
              ...(opts.text ? [{ type: 'text', text: opts.text }] : []),
            ],
          },
        };
        if (opts.rateLimitStatus) {
          yield {
            type: 'rate_limit_event' as const,
            uuid: 'rl1',
            session_id: 's',
            rate_limit_info: {
              status: opts.rateLimitStatus,
              rateLimitType: 'seven_day_opus',
              utilization: 0.97,
            },
          };
        }
        if (opts.omitResult) return;
        yield {
          type: 'result' as const,
          subtype: 'success' as const,
          stop_reason: 'end_turn',
          ...(opts.resultText !== undefined ? { result: opts.resultText } : {}),
          usage: { input_tokens: 2, output_tokens: 1562 },
        };
      })() as unknown
  );
}

/**
 * Scripts a turn whose assistant message carries a `fallback` block — the SDK
 * handed the request to a different model (`{ from: { model }, to: { model } }`).
 * Optionally precedes it with a text block (the response that model produced).
 */
function makeFallbackQuery(opts: { fromModel?: string; toModel?: string; text?: string } = {}) {
  return vi.fn(
    () =>
      (async function* () {
        yield { type: 'system' as const, subtype: 'init' as const, session_id: 's' };
        yield {
          type: 'assistant' as const,
          uuid: 'a1',
          session_id: 's',
          message: {
            content: [
              ...(opts.text ? [{ type: 'text', text: opts.text }] : []),
              {
                type: 'fallback',
                ...(opts.fromModel ? { from: { model: opts.fromModel } } : {}),
                ...(opts.toModel ? { to: { model: opts.toModel } } : {}),
              },
            ],
          },
        };
        yield {
          type: 'result' as const,
          subtype: 'success' as const,
          stop_reason: 'end_turn',
          usage: { input_tokens: 5, output_tokens: 7 },
        };
      })() as unknown
  );
}

/**
 * Scripts a turn whose assistant message mixes blocks we have no dedicated
 * renderer for (an unrecognized server_tool_use name, a brand-new block type,
 * a non-bridged tool_use) with ones we deliberately skip (a bridged
 * mcp__gremlin__* tool_use — the MCP side channel renders those).
 */
function makeUnknownBlocksQuery() {
  return vi.fn(
    () =>
      (async function* () {
        yield { type: 'system' as const, subtype: 'init' as const, session_id: 's' };
        yield {
          type: 'assistant' as const,
          uuid: 'a1',
          session_id: 's',
          message: {
            content: [
              {
                type: 'server_tool_use',
                id: 'srvtoolu_1',
                name: 'code_execution',
                input: { code: '1+1' },
              },
              {
                type: 'code_execution_tool_result',
                tool_use_id: 'srvtoolu_1',
                content: { stdout: '2' },
              },
              { type: 'tool_use', id: 'toolu_1', name: 'mcp__gremlin__memo', input: {} },
              { type: 'tool_use', id: 'toolu_2', name: 'WebSearch', input: { query: 'best LLM' } },
              { type: 'text', text: 'done' },
            ],
          },
        };
        // Tool results ride back on a user message: one for the non-bridged
        // WebSearch (→ generic render), one for the bridged memo (→ skipped).
        yield {
          type: 'user' as const,
          uuid: 'u1',
          session_id: 's',
          parent_tool_use_id: null,
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'toolu_2', content: 'search hits here' },
              { type: 'tool_result', tool_use_id: 'toolu_1', content: 'memo saved' },
            ],
          },
        };
        yield {
          type: 'result' as const,
          subtype: 'success' as const,
          stop_reason: 'end_turn',
          usage: { input_tokens: 5, output_tokens: 7 },
        };
      })() as unknown
  );
}

async function consume(
  client: ClaudeAgentClient,
  messages: Message<unknown>[],
  apiDef: APIDefinition,
  options: Record<string, unknown> = {},
  // Haiku 4.5 has no effort support — override for effort-sensitive cases.
  modelId = 'claude-haiku-4-5'
) {
  const ac = new AbortController();
  const gen = client.sendMessageStream(messages, modelId, apiDef, {
    signal: ac.signal,
    ...options,
  } as Parameters<ClaudeAgentClient['sendMessageStream']>[3]);
  const chunks: StreamChunk[] = [];
  let result: unknown;
  while (true) {
    const next = await gen.next();
    if (next.done) {
      result = next.value;
      break;
    }
    chunks.push(next.value);
  }
  return { chunks, result };
}

describe('ClaudeAgentClient', () => {
  it('emits content + thinking chunks and surfaces session ID via providerExtra', async () => {
    const optsSink: { value?: unknown } = {};
    const fakeQuery = makeFakeQuery({ thinking: 'reasoning…', text: 'hi' }, optsSink);
    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp/sessions',
      generateSessionId: () => 'fixed-uuid',
    });

    const { chunks, result } = await consume(client, [userMessage('hello')], makeApiDef());

    const types = chunks.map(c => c.type);
    expect(types).toContain('thinking.start');
    expect(types).toContain('thinking');
    expect(types).toContain('thinking.end');
    expect(types).toContain('content.start');
    expect(types).toContain('content');
    expect(types).toContain('content.end');
    expect(types).toContain('token_usage');

    const r = result as {
      textContent: string;
      thinkingContent: string;
      providerExtra?: Record<string, unknown>;
    };
    expect(r.textContent).toBe('hi');
    expect(r.thinkingContent).toBe('reasoning…');
    // The CLI-reported `system:init` session id is authoritative (it differs
    // from the requested id on forked rewinds), so it wins over 'fixed-uuid'.
    expect(r.providerExtra?.claudeAgentSessionId).toBe('sess-1');
    expect(r.providerExtra?.claudeAgentMessageUuid).toBe('asst-uuid-1');
  });

  it('splits result usage into text-only outputTokens + reasoningTokens on StreamResult and the token_usage chunk', async () => {
    const client = new ClaudeAgentClient(makeDeps(), {
      query: makeFakeQuery({ thinking: 'hmm', text: 'hi' }) as never,
      sessionDir: () => '/tmp/sessions',
      generateSessionId: () => 'fixed-uuid',
    });

    const { chunks, result } = await consume(client, [userMessage('hello')], makeApiDef());

    // Fixture result usage: output_tokens 20 inclusive of thinking_tokens 8.
    const usageChunk = chunks.find(c => c.type === 'token_usage');
    expect(usageChunk).toMatchObject({ inputTokens: 10, outputTokens: 12, reasoningTokens: 8 });
    expect(result).toMatchObject({ inputTokens: 10, outputTokens: 12, reasoningTokens: 8 });
  });

  describe('context window snapshot', () => {
    /**
     * Two internal API calls streamed via partials: a tool-use round trip that
     * cache-writes the prompt, then the final call that cache-reads it. The
     * result message carries the whole-turn aggregate.
     */
    function makeTwoStepStreamingQuery() {
      const ev = (event: Record<string, unknown>) => ({
        type: 'stream_event' as const,
        uuid: 'p',
        session_id: 's',
        event,
      });
      const textCycle = function* (text: string, usage: Record<string, number>, stop: string) {
        yield ev({ type: 'message_start', message: {} });
        yield ev({
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        });
        yield ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
        yield ev({ type: 'content_block_stop', index: 0 });
        yield ev({
          type: 'message_delta',
          delta: { stop_reason: stop, stop_details: null, stop_sequence: null, container: null },
          usage,
          context_management: null,
        });
        yield ev({ type: 'message_stop' });
      };
      return vi.fn(
        () =>
          (async function* () {
            yield { type: 'system' as const, subtype: 'init' as const, session_id: 's' };
            yield* textCycle(
              'step one ',
              {
                input_tokens: 100,
                output_tokens: 10,
                cache_creation_input_tokens: 900,
                cache_read_input_tokens: 0,
              },
              'tool_use'
            );
            yield* textCycle(
              'step two',
              {
                input_tokens: 5,
                output_tokens: 20,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 1000,
              },
              'end_turn'
            );
            yield {
              type: 'assistant' as const,
              uuid: 'a1',
              session_id: 's',
              message: { content: [{ type: 'text', text: 'step one step two' }] },
            };
            yield {
              type: 'result' as const,
              subtype: 'success' as const,
              stop_reason: 'end_turn',
              usage: {
                input_tokens: 105,
                output_tokens: 30,
                cache_creation_input_tokens: 900,
                cache_read_input_tokens: 1000,
              },
            };
          })() as unknown
      );
    }

    it('reports the LAST internal call as contextWindowUsage, keeping billing on the aggregate', async () => {
      const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
      const client = new ClaudeAgentClient(makeDeps(), {
        query: makeTwoStepStreamingQuery() as never,
        sessionDir: () => '/tmp',
        generateSessionId: () => 'u',
      });

      const { result } = await consume(client, [userMessage('go')], makeApiDef());

      // Billing fields: whole-turn aggregate from the result message.
      expect(result).toMatchObject({
        inputTokens: 105,
        outputTokens: 30,
        cacheCreationTokens: 900,
        cacheReadTokens: 1000,
      });
      // Context fill: last call only — 5 + 20 + 0 + 1000, NOT the 2035 aggregate.
      expect((result as { contextWindowUsage?: number }).contextWindowUsage).toBe(1025);
      // Pricing tier: the last call's prompt (5 input + 1000 cache read).
      expect((result as { tierPromptTokens?: number }).tierPromptTokens).toBe(1005);
      debugSpy.mockRestore();
    });

    it('degradation (no partials): snapshot comes from the last coalesced assistant usage', async () => {
      const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
      const query = vi.fn(
        () =>
          (async function* () {
            yield { type: 'system' as const, subtype: 'init' as const, session_id: 's' };
            yield {
              type: 'assistant' as const,
              uuid: 'a1',
              session_id: 's',
              message: {
                content: [{ type: 'text', text: 'step one ' }],
                usage: { input_tokens: 100, output_tokens: 10 },
              },
            };
            yield {
              type: 'assistant' as const,
              uuid: 'a2',
              session_id: 's',
              message: {
                content: [{ type: 'text', text: 'step two' }],
                usage: { input_tokens: 5, output_tokens: 20, cache_read_input_tokens: 1000 },
              },
            };
            yield {
              type: 'result' as const,
              subtype: 'success' as const,
              stop_reason: 'end_turn',
              usage: { input_tokens: 105, output_tokens: 30, cache_read_input_tokens: 1000 },
            };
          })() as unknown
      );
      const client = new ClaudeAgentClient(makeDeps(), {
        query: query as never,
        sessionDir: () => '/tmp',
        generateSessionId: () => 'u',
      });

      const { result } = await consume(client, [userMessage('go')], makeApiDef());

      expect(result).toMatchObject({ inputTokens: 105, outputTokens: 30 });
      expect((result as { contextWindowUsage?: number }).contextWindowUsage).toBe(1025);
      debugSpy.mockRestore();
    });

    it('leaves contextWindowUsage undefined when no per-call usage was seen', async () => {
      // makeFakeQuery's assistant message carries no usage and streams no partials.
      const client = new ClaudeAgentClient(makeDeps(), {
        query: makeFakeQuery({ text: 'hi' }) as never,
        sessionDir: () => '/tmp/sessions',
        generateSessionId: () => 'fixed-uuid',
      });

      const { result } = await consume(client, [userMessage('hello')], makeApiDef());

      expect((result as { contextWindowUsage?: number }).contextWindowUsage).toBeUndefined();
    });
  });

  describe('notification messages', () => {
    it('emits a notify chunk per system/notification, color omitted when absent', async () => {
      const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
      const query = vi.fn(
        () =>
          (async function* () {
            yield { type: 'system' as const, subtype: 'init' as const, session_id: 's' };
            yield {
              type: 'system' as const,
              subtype: 'notification' as const,
              uuid: 'n1',
              session_id: 's',
              key: 'error-compacting-conversation',
              text: 'Error compacting conversation',
              priority: 'immediate' as const,
              color: 'error',
            };
            yield {
              type: 'system' as const,
              subtype: 'notification' as const,
              uuid: 'n2',
              session_id: 's',
              key: 'fable-usage-credits',
              text: 'Fable 5 is now using usage credits',
              priority: 'medium' as const,
            };
            yield {
              type: 'assistant' as const,
              uuid: 'a1',
              session_id: 's',
              message: { content: [{ type: 'text', text: 'hi' }] },
            };
            yield {
              type: 'result' as const,
              subtype: 'success' as const,
              stop_reason: 'end_turn',
              usage: { input_tokens: 2, output_tokens: 3 },
            };
          })() as unknown
      );
      const client = new ClaudeAgentClient(makeDeps(), {
        query: query as never,
        sessionDir: () => '/tmp',
        generateSessionId: () => 'u',
      });

      const { chunks, result } = await consume(client, [userMessage('hello')], makeApiDef());

      const notifies = chunks.filter(c => c.type === 'notify');
      expect(notifies).toEqual([
        {
          type: 'notify',
          text: 'Error compacting conversation',
          key: 'error-compacting-conversation',
          priority: 'immediate',
          color: 'error',
        },
        {
          type: 'notify',
          text: 'Fable 5 is now using usage credits',
          key: 'fable-usage-credits',
          priority: 'medium',
        },
      ]);
      // Not misread as an unknown block, and the turn itself is unaffected.
      expect(chunks.some(c => c.type === 'unknown_block')).toBe(false);
      expect((result as { error?: unknown; textContent: string }).error).toBeUndefined();
      expect((result as { textContent: string }).textContent).toBe('hi');
      debugSpy.mockRestore();
    });
  });

  describe('fallback block', () => {
    it('treatFallbackAsError on: surfaces a neutral model-handoff error, no fallback chunk', async () => {
      const client = new ClaudeAgentClient(makeDeps(), {
        query: makeFallbackQuery({
          fromModel: 'claude-fable-5',
          toModel: 'claude-opus-4-8',
        }) as never,
        sessionDir: () => '/tmp',
        generateSessionId: () => 'u',
      });

      const { chunks, result } = await consume(
        client,
        [userMessage('a request')],
        makeApiDef({ advancedSettings: { treatFallbackAsError: true } })
      );

      expect(chunks.some(c => c.type === 'fallback')).toBe(false);
      const r = result as { error?: { message: string } };
      expect(r.error?.message).toBe(
        'claude-agent: request handled by claude-opus-4-8 instead of claude-fable-5'
      );
      // States the fact only — never speculates about a "risky" prompt.
      expect(r.error?.message).not.toMatch(/risky/i);
    });

    it('treatFallbackAsError off: emits a fallback chunk carrying from/to models, no error', async () => {
      const client = new ClaudeAgentClient(makeDeps(), {
        query: makeFallbackQuery({
          fromModel: 'claude-fable-5',
          toModel: 'claude-opus-4-8',
          text: 'here is the answer',
        }) as never,
        sessionDir: () => '/tmp',
        generateSessionId: () => 'u',
      });

      const { chunks, result } = await consume(client, [userMessage('a request')], makeApiDef());

      const fallback = chunks.find(c => c.type === 'fallback');
      expect(fallback).toEqual({
        type: 'fallback',
        fromModel: 'claude-fable-5',
        toModel: 'claude-opus-4-8',
      });
      const r = result as { error?: unknown; textContent: string };
      expect(r.error).toBeUndefined();
      expect(r.textContent).toBe('here is the answer');
    });

    it('drops partial stream_event fallback chunks so coalesced assistant owns fallback once', async () => {
      const makePartialAndCoalescedFallbackQuery = () =>
        (() => {
          async function* gen() {
            yield {
              type: 'stream_event',
              event: {
                type: 'content_block_start',
                index: 0,
                content_block: {
                  type: 'fallback',
                  from: { model: 'claude-fable-5' },
                  to: { model: 'claude-opus-4-8' },
                },
              },
            };
            yield {
              type: 'assistant',
              uuid: 'u-fb',
              session_id: 's1',
              message: {
                model: 'claude-opus-4-8',
                stop_reason: 'end_turn',
                content: [
                  {
                    type: 'fallback',
                    from: { model: 'claude-fable-5' },
                    to: { model: 'claude-opus-4-8' },
                  },
                  { type: 'text', text: 'ok' },
                ],
              },
            };
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 's1',
              result: 'ok',
              usage: { input_tokens: 10, output_tokens: 5 },
            };
          }
          return gen();
        }) as never;

      const client = new ClaudeAgentClient(makeDeps(), {
        query: makePartialAndCoalescedFallbackQuery(),
        sessionDir: () => '/tmp',
        generateSessionId: () => 'u',
      });

      const off = await consume(client, [userMessage('hi')], makeApiDef());
      expect(off.chunks.filter(c => c.type === 'fallback')).toHaveLength(1);

      const on = await consume(
        client,
        [userMessage('hi')],
        makeApiDef({ advancedSettings: { treatFallbackAsError: true } })
      );
      expect(on.chunks.filter(c => c.type === 'fallback')).toHaveLength(0);
      expect((on.result as { error?: { message: string } }).error?.message).toBe(
        'claude-agent: request handled by claude-opus-4-8 instead of claude-fable-5'
      );
    });
  });

  describe('unknown blocks', () => {
    it('emits unknown_block chunks for unhandled block shapes, skips bridged tool_use', async () => {
      const client = new ClaudeAgentClient(makeDeps(), {
        query: makeUnknownBlocksQuery() as never,
        sessionDir: () => '/tmp',
        generateSessionId: () => 'u',
      });

      const { chunks, result } = await consume(client, [userMessage('run code')], makeApiDef());

      const unknowns = chunks.filter(
        (c): c is Extract<StreamChunk, { type: 'unknown_block' }> => c.type === 'unknown_block'
      );
      expect(unknowns).toHaveLength(4);

      // Unrecognized server tool name — full block dumped as JSON.
      expect(unknowns[0]).toMatchObject({
        blockType: 'server_tool_use',
        name: 'code_execution',
        id: 'srvtoolu_1',
      });
      expect(JSON.parse(unknowns[0].json)).toEqual({
        type: 'server_tool_use',
        id: 'srvtoolu_1',
        name: 'code_execution',
        input: { code: '1+1' },
      });

      // Brand-new block type — no name, still surfaced.
      expect(unknowns[1]).toMatchObject({ blockType: 'code_execution_tool_result' });
      expect(unknowns[1].name).toBeUndefined();

      // Non-bridged tool_use — surfaced; the bridged mcp__gremlin__memo is not.
      expect(unknowns[2]).toMatchObject({
        blockType: 'tool_use',
        name: 'WebSearch',
        id: 'toolu_2',
      });
      expect(unknowns.some(c => c.name === 'mcp__gremlin__memo')).toBe(false);

      // Its tool_result (from the SDK user message) — surfaced under the
      // originating tool's name; the bridged memo's result is not.
      expect(unknowns[3]).toMatchObject({
        blockType: 'tool_result',
        name: 'WebSearch',
        id: 'toolu_2',
      });
      expect(JSON.parse(unknowns[3].json)).toMatchObject({ content: 'search hits here' });
      expect(unknowns.filter(c => c.blockType === 'tool_result')).toHaveLength(1);

      const r = result as { error?: unknown; textContent: string };
      expect(r.error).toBeUndefined();
      expect(r.textContent).toBe('done');
    });
  });

  it('first turn passes sessionId; resume turn passes resume + resumeSessionAt', async () => {
    const optsSink: { value?: unknown } = {};
    const fakeQuery = makeFakeQuery({ text: 'x' }, optsSink);
    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'new-uuid',
      // Nonexistent dir → the resume resolver passes targets through unchanged.
      sessionJsonlDir: () => '/nonexistent-claude-jsonl-dir',
    });

    await consume(client, [userMessage('first')], makeApiDef());
    expect((optsSink.value as Record<string, unknown>).sessionId).toBe('new-uuid');
    expect((optsSink.value as Record<string, unknown>).resume).toBeUndefined();

    optsSink.value = undefined;
    await consume(client, [userMessage('second')], makeApiDef(), {
      claudeAgentSessionId: 'persisted-uuid',
      claudeAgentResumeAt: 'asst-uuid-prev',
    });
    expect((optsSink.value as Record<string, unknown>).resume).toBe('persisted-uuid');
    expect((optsSink.value as Record<string, unknown>).resumeSessionAt).toBe('asst-uuid-prev');
    // A rewind truncates; whether it also branches is the engine's call, and
    // this chat shares nothing.
    expect((optsSink.value as Record<string, unknown>).forkSession).toBeUndefined();
    expect((optsSink.value as Record<string, unknown>).sessionId).toBeUndefined();

    // Rewind into a session another record resumes through: same truncation,
    // plus a branch. The flag arrives from the engine, never inferred here.
    optsSink.value = undefined;
    await consume(client, [userMessage('third')], makeApiDef(), {
      claudeAgentSessionId: 'persisted-uuid',
      claudeAgentResumeAt: 'asst-uuid-prev',
      claudeAgentForkSession: true,
    });
    expect((optsSink.value as Record<string, unknown>).resumeSessionAt).toBe('asst-uuid-prev');
    expect((optsSink.value as Record<string, unknown>).forkSession).toBe(true);

    // Plain resume with nothing on disk to anchor against: the synthesized tip
    // is dropped rather than guessed at, and no fork either way.
    optsSink.value = undefined;
    await consume(client, [userMessage('fourth')], makeApiDef(), {
      claudeAgentSessionId: 'persisted-uuid',
    });
    expect((optsSink.value as Record<string, unknown>).resume).toBe('persisted-uuid');
    expect((optsSink.value as Record<string, unknown>).resumeSessionAt).toBeUndefined();
    expect((optsSink.value as Record<string, unknown>).forkSession).toBeUndefined();
  });

  it('forwards maxTokens as the CLI output-token env cap', async () => {
    // The client copies process.env, so pin the ambient value out of the way.
    const saved = process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
    delete process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
    try {
      const optsSink: { value?: unknown } = {};
      const client = new ClaudeAgentClient(makeDeps(), {
        query: makeFakeQuery({ text: 'ok' }, optsSink) as never,
        sessionDir: () => '/tmp',
        generateSessionId: () => 'u',
      });

      await consume(client, [userMessage('hey')], makeApiDef(), { maxTokens: 9000 });
      let env = (optsSink.value as { env: Record<string, string> }).env;
      expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('9000');

      optsSink.value = undefined;
      await consume(client, [userMessage('hey')], makeApiDef(), { maxTokens: 0 });
      env = (optsSink.value as { env: Record<string, string> }).env;
      expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBeUndefined();
    } finally {
      if (saved !== undefined) process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = saved;
    }
  });

  it('deleteProviderSession forwards to the SDK deleteSession with the session dir', async () => {
    const del = vi.fn(async () => {});
    const client = new ClaudeAgentClient(makeDeps(), {
      query: vi.fn() as never,
      deleteSession: del as never,
      sessionDir: () => '/tmp/sessions',
      generateSessionId: () => 'u',
    });
    await client.deleteProviderSession('old-sess');
    expect(del).toHaveBeenCalledExactlyOnceWith('old-sess', { dir: '/tmp/sessions' });
  });

  it('deleteProviderSession swallows SDK failures (best-effort GC)', async () => {
    const del = vi.fn(async () => {
      throw new Error('No session found');
    });
    const client = new ClaudeAgentClient(makeDeps(), {
      query: vi.fn() as never,
      deleteSession: del as never,
      sessionDir: () => '/tmp/sessions',
      generateSessionId: () => 'u',
    });
    await expect(client.deleteProviderSession('gone')).resolves.toBeUndefined();
  });

  it('maps reasoning controls onto SDK thinking / effort options', async () => {
    const optsSink: { value?: unknown } = {};
    const fakeQuery = makeFakeQuery({ text: 'ok' }, optsSink);
    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });
    const OPUS = 'claude-opus-4-8'; // supports the full effort ladder

    await consume(
      client,
      [userMessage('hey')],
      makeApiDef(),
      { enableReasoning: true, reasoningBudgetTokens: 4000, reasoningEffort: 'high' },
      OPUS
    );
    const opts = optsSink.value as Record<string, unknown>;
    expect(opts.thinking).toEqual({ type: 'enabled', budgetTokens: 4000 });
    expect(opts.effort).toBe('high');

    optsSink.value = undefined;
    await consume(client, [userMessage('hey')], makeApiDef(), { enableReasoning: false });
    expect((optsSink.value as Record<string, unknown>).thinking).toEqual({ type: 'disabled' });

    optsSink.value = undefined;
    await consume(client, [userMessage('hey')], makeApiDef());
    expect((optsSink.value as Record<string, unknown>).thinking).toBeUndefined();
    expect((optsSink.value as Record<string, unknown>).effort).toBeUndefined();

    // Adaptive: enableReasoning=true + budget=0 → omit `thinking` so the SDK's
    // adaptive default applies (required for Opus 4.7+ which only does adaptive).
    optsSink.value = undefined;
    await consume(
      client,
      [userMessage('hey')],
      makeApiDef(),
      { enableReasoning: true, reasoningBudgetTokens: 0, reasoningEffort: 'high' },
      OPUS
    );
    expect((optsSink.value as Record<string, unknown>).thinking).toBeUndefined();
    expect((optsSink.value as Record<string, unknown>).effort).toBe('high');
  });

  it('opts into thinking.display=summarized when a reasoning summary is selected', async () => {
    const optsSink: { value?: unknown } = {};
    const fakeQuery = makeFakeQuery({ text: 'ok' }, optsSink);
    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });
    const OPUS = 'claude-opus-4-8';

    // Fixed budget + detailed → display:'summarized' rides the enabled config.
    await consume(
      client,
      [userMessage('hey')],
      makeApiDef(),
      { enableReasoning: true, reasoningBudgetTokens: 4000, reasoningSummary: 'detailed' },
      OPUS
    );
    expect((optsSink.value as Record<string, unknown>).thinking).toEqual({
      type: 'enabled',
      budgetTokens: 4000,
      display: 'summarized',
    });

    // Adaptive (budget 0) + detailed → explicit adaptive form carries display:'summarized'.
    optsSink.value = undefined;
    await consume(
      client,
      [userMessage('hey')],
      makeApiDef(),
      { enableReasoning: true, reasoningBudgetTokens: 0, reasoningSummary: 'detailed' },
      OPUS
    );
    expect((optsSink.value as Record<string, unknown>).thinking).toEqual({
      type: 'adaptive',
      display: 'summarized',
    });

    // Concise maps to 'updates' on direct API, which Agent SDK lacks → degrades to 'summarized'.
    optsSink.value = undefined;
    await consume(
      client,
      [userMessage('hey')],
      makeApiDef(),
      { enableReasoning: true, reasoningBudgetTokens: 0, reasoningSummary: 'concise' },
      OPUS
    );
    expect((optsSink.value as Record<string, unknown>).thinking).toEqual({
      type: 'adaptive',
      display: 'summarized',
    });

    // Omit → explicit display:'omitted'.
    optsSink.value = undefined;
    await consume(
      client,
      [userMessage('hey')],
      makeApiDef(),
      { enableReasoning: true, reasoningBudgetTokens: 0, reasoningSummary: 'omit' },
      OPUS
    );
    expect((optsSink.value as Record<string, unknown>).thinking).toEqual({
      type: 'adaptive',
      display: 'omitted',
    });

    // Auto → leaves display unset (adaptive omits `thinking` so SDK default applies).
    optsSink.value = undefined;
    await consume(
      client,
      [userMessage('hey')],
      makeApiDef(),
      { enableReasoning: true, reasoningBudgetTokens: 0, reasoningSummary: 'auto' },
      OPUS
    );
    expect((optsSink.value as Record<string, unknown>).thinking).toBeUndefined();

    // Reasoning disabled → summary changes nothing.
    optsSink.value = undefined;
    await consume(client, [userMessage('hey')], makeApiDef(), {
      enableReasoning: false,
      reasoningSummary: 'detailed',
    });
    expect((optsSink.value as Record<string, unknown>).thinking).toEqual({ type: 'disabled' });

    // Reasoning not configured at all → summary alone doesn't force thinking on.
    optsSink.value = undefined;
    await consume(client, [userMessage('hey')], makeApiDef(), { reasoningSummary: 'detailed' });
    expect((optsSink.value as Record<string, unknown>).thinking).toBeUndefined();
  });

  it('clamps effort to what the model accepts', async () => {
    const optsSink: { value?: unknown } = {};
    const fakeQuery = makeFakeQuery({ text: 'ok' }, optsSink);
    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    // The SDK's EffortLevel has no 'none'/'minimal' — both clamp up to 'low'
    // rather than being passed through or dropped.
    const cases: [string, string, string][] = [
      ['claude-opus-4-8', 'minimal', 'low'],
      ['claude-opus-4-8', 'none', 'low'],
      ['claude-opus-4-8', 'xhigh', 'xhigh'],
      ['claude-opus-4-8', 'max', 'max'],
      // Sonnet 4.6 has no xhigh, so it escalates to max.
      ['claude-sonnet-4-6', 'xhigh', 'max'],
    ];

    for (const [modelId, requested, expected] of cases) {
      optsSink.value = undefined;
      await consume(
        client,
        [userMessage('hey')],
        makeApiDef(),
        { enableReasoning: true, reasoningBudgetTokens: 0, reasoningEffort: requested },
        modelId
      );
      expect((optsSink.value as Record<string, unknown>).effort, `${modelId} ${requested}`).toBe(
        expected
      );
    }
  });

  it('never sends disabled to an always-on model, and caps Opus 5 at high when off', async () => {
    const optsSink: { value?: unknown } = {};
    const fakeQuery = makeFakeQuery({ text: 'ok' }, optsSink);
    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });
    const off = { enableReasoning: false, reasoningEffort: 'max' };

    // Opus 5.5 400s on `disabled` at every effort: omit it, ask for the least effort
    await consume(client, [userMessage('hey')], makeApiDef(), off, 'claude-opus-5-5');
    let opts = optsSink.value as Record<string, unknown>;
    expect(opts.thinking).toBeUndefined();
    expect(opts.effort).toBe('low');

    // Opus 5 rejects `disabled` beside xhigh / max
    optsSink.value = undefined;
    await consume(client, [userMessage('hey')], makeApiDef(), off, 'claude-opus-5');
    opts = optsSink.value as Record<string, unknown>;
    expect(opts.thinking).toEqual({ type: 'disabled' });
    expect(opts.effort).toBe('high');

    // A default-off model keeps the picked effort beside `disabled`
    optsSink.value = undefined;
    await consume(client, [userMessage('hey')], makeApiDef(), off, 'claude-opus-4-8');
    opts = optsSink.value as Record<string, unknown>;
    expect(opts.thinking).toEqual({ type: 'disabled' });
    expect(opts.effort).toBe('max');
  });

  it('omits effort for a model that does not accept it', async () => {
    const optsSink: { value?: unknown } = {};
    const fakeQuery = makeFakeQuery({ text: 'ok' }, optsSink);
    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    // Haiku 4.5 predates the effort parameter — sending it would be rejected.
    await consume(client, [userMessage('hey')], makeApiDef(), {
      enableReasoning: true,
      reasoningBudgetTokens: 0,
      reasoningEffort: 'high',
    });
    expect((optsSink.value as Record<string, unknown>).effort).toBeUndefined();
  });

  async function sdkModelFor(modelId: string): Promise<unknown> {
    const optsSink: { value?: unknown } = {};
    const client = new ClaudeAgentClient(makeDeps(), {
      query: makeFakeQuery({ text: 'ok' }, optsSink) as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    const ac = new AbortController();
    const gen = client.sendMessageStream([userMessage('hi')], modelId, makeApiDef(), {
      signal: ac.signal,
    } as Parameters<ClaudeAgentClient['sendMessageStream']>[3]);
    while (!(await gen.next()).done) {
      /* drain */
    }
    return (optsSink.value as Record<string, unknown>).model;
  }

  it('appends [1m] on its own for Opus 4.6, which Claude Code runs at 200K without it', async () => {
    expect(await sdkModelFor('claude-opus-4-6')).toBe('claude-opus-4-6[1m]');
  });

  it('sends the bare id for natively-1M, 200K-only and credit-gated models', async () => {
    expect(await sdkModelFor('claude-opus-4-8')).toBe('claude-opus-4-8');
    expect(await sdkModelFor('claude-haiku-4-5')).toBe('claude-haiku-4-5');
    // Sonnet 4.6's 1M variant needs usage credits on every plan: unsupported
    expect(await sdkModelFor('claude-sonnet-4-6')).toBe('claude-sonnet-4-6');
  });

  it('routes OAuth tokens via CLAUDE_CODE_OAUTH_TOKEN, API keys via ANTHROPIC_API_KEY', async () => {
    const optsSink: { value?: unknown } = {};
    const fakeQuery = makeFakeQuery({ text: 'ok' }, optsSink);
    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    await consume(client, [userMessage('hey')], makeApiDef({ apiKey: 'sk-ant-oat01-abc' }));
    let env = (optsSink.value as { env: Record<string, string> }).env;
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('sk-ant-oat01-abc');
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();

    optsSink.value = undefined;
    await consume(client, [userMessage('hey')], makeApiDef({ apiKey: 'sk-ant-api03-xyz' }));
    env = (optsSink.value as { env: Record<string, string> }).env;
    expect(env.ANTHROPIC_API_KEY).toBe('sk-ant-api03-xyz');
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();

    optsSink.value = undefined;
    await consume(client, [userMessage('hey')], makeApiDef({ apiKey: '' }));
    env = (optsSink.value as { env: Record<string, string> }).env;
    // Empty key → host CLI credentials path; neither env var should be set
    // unless the host had them already.
    if (!process.env.ANTHROPIC_API_KEY) expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    if (!process.env.CLAUDE_CODE_OAUTH_TOKEN) expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  it('passes binaryPath as pathToClaudeCodeExecutable, omits it when blank', async () => {
    const optsSink: { value?: unknown } = {};
    const client = new ClaudeAgentClient(makeDeps(), {
      query: makeFakeQuery({ text: 'ok' }, optsSink) as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    await consume(client, [userMessage('hey')], makeApiDef({ binaryPath: '/opt/claude/claude' }));
    let opts = optsSink.value as Record<string, unknown>;
    expect(opts.pathToClaudeCodeExecutable).toBe('/opt/claude/claude');

    optsSink.value = undefined;
    await consume(client, [userMessage('hey')], makeApiDef({ binaryPath: '   ' }));
    opts = optsSink.value as Record<string, unknown>;
    expect('pathToClaudeCodeExecutable' in opts).toBe(false);

    optsSink.value = undefined;
    await consume(client, [userMessage('hey')], makeApiDef());
    opts = optsSink.value as Record<string, unknown>;
    expect('pathToClaudeCodeExecutable' in opts).toBe(false);
  });

  it('suppresses cloud connectors, bundled skills and foreign MCP config', async () => {
    const optsSink: { value?: unknown } = {};
    const client = new ClaudeAgentClient(makeDeps(), {
      query: makeFakeQuery({ text: 'ok' }, optsSink) as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    await consume(client, [userMessage('hey')], makeApiDef());
    const opts = optsSink.value as Record<string, unknown>;
    expect(opts.strictMcpConfig).toBe(true);
    expect(opts.settings).toEqual({
      disableClaudeAiConnectors: true,
      disableBundledSkills: true,
    });
  });

  it('leaves the settings layer to the caller when extraArgs supplies --settings', async () => {
    const optsSink: { value?: unknown } = {};
    const client = new ClaudeAgentClient(makeDeps(), {
      query: makeFakeQuery({ text: 'ok' }, optsSink) as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    // The SDK folds `Options.settings` into the extraArgs record under the same
    // key, so shipping ours would silently replace the caller's file.
    await consume(
      client,
      [userMessage('hey')],
      makeApiDef({ extraArgs: '--settings /path/to.json' })
    );
    const opts = optsSink.value as Record<string, unknown>;
    expect('settings' in opts).toBe(false);
    expect(opts.extraArgs).toEqual({ settings: '/path/to.json' });
    expect(opts.strictMcpConfig).toBe(true);
  });

  it('parses the extraArgs string into the SDK extraArgs record, omits it when blank', async () => {
    const optsSink: { value?: unknown } = {};
    const client = new ClaudeAgentClient(makeDeps(), {
      query: makeFakeQuery({ text: 'ok' }, optsSink) as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    await consume(
      client,
      [userMessage('hey')],
      makeApiDef({ extraArgs: '--strict-mcp-config --settings /path/to.json' })
    );
    let opts = optsSink.value as Record<string, unknown>;
    expect(opts.extraArgs).toEqual({ 'strict-mcp-config': null, settings: '/path/to.json' });

    optsSink.value = undefined;
    await consume(client, [userMessage('hey')], makeApiDef({ extraArgs: '  ' }));
    opts = optsSink.value as Record<string, unknown>;
    expect('extraArgs' in opts).toBe(false);
  });

  it('discoverModels returns the hard-coded model set', async () => {
    const client = new ClaudeAgentClient(makeDeps(), {
      query: vi.fn() as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });
    const models = await client.discoverModels(makeApiDef());
    expect(models.map(m => m.id).sort()).toEqual([
      'claude-fable-5',
      'claude-fable-5-1',
      'claude-fable-5-2',
      'claude-haiku-4-5',
      'claude-haiku-5-5',
      'claude-opus-4-7',
      'claude-opus-4-8',
      'claude-opus-5',
      'claude-opus-5-5',
      'claude-sonnet-4-6',
      'claude-sonnet-5',
      'claude-sonnet-5-5',
    ]);
  });

  it('throws when no user message is present', async () => {
    const client = new ClaudeAgentClient(makeDeps(), {
      query: vi.fn() as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });
    const ac = new AbortController();
    const gen = client.sendMessageStream([], 'claude-haiku-4-5', makeApiDef(), {
      signal: ac.signal,
    } as Parameters<ClaudeAgentClient['sendMessageStream']>[3]);
    await expect(gen.next()).rejects.toThrow(/no user message/);
  });

  it('throws when the last user message has no text, attachments, or files', async () => {
    const client = new ClaudeAgentClient(makeDeps(), {
      query: vi.fn() as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });
    const ac = new AbortController();
    const gen = client.sendMessageStream([userMessage('')], 'claude-haiku-4-5', makeApiDef(), {
      signal: ac.signal,
    } as Parameters<ClaudeAgentClient['sendMessageStream']>[3]);
    await expect(gen.next()).rejects.toThrow(/no user content/);
  });

  it('passes a plain string prompt when the message is text-only', async () => {
    const promptSink: { value?: unknown; messages?: unknown[] } = {};
    const fakeQuery = makeFakeQuery({ text: 'ok' }, {}, promptSink);
    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    await consume(client, [userMessage('hello world')], makeApiDef());

    expect(promptSink.value).toBe('hello world');
    expect(promptSink.messages).toBeUndefined();
  });

  it('sends image attachments as content blocks via the streaming-input prompt', async () => {
    const promptSink: { value?: unknown; messages?: unknown[] } = {};
    const fakeQuery = makeFakeQuery({ text: 'ok' }, {}, promptSink);
    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });
    const msg: Message<unknown> = {
      ...userMessage('look at these'),
      attachments: [
        { id: 'a1', type: 'image', mimeType: 'image/png', data: 'AAAA' },
        { id: 'a2', type: 'image', mimeType: 'image/jpeg', data: 'BBBB' },
      ],
    };

    await consume(client, [msg], makeApiDef());

    expect(typeof promptSink.value).not.toBe('string');
    expect(promptSink.messages).toHaveLength(1);
    const sdkMsg = promptSink.messages![0] as {
      type: string;
      parent_tool_use_id: unknown;
      message: { role: string; content: unknown[] };
    };
    expect(sdkMsg.type).toBe('user');
    expect(sdkMsg.parent_tool_use_id).toBeNull();
    expect(sdkMsg.message.role).toBe('user');
    expect(sdkMsg.message.content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BBBB' } },
      { type: 'text', text: 'look at these' },
    ]);
  });

  it('accepts an attachment-only message with no text', async () => {
    const promptSink: { value?: unknown; messages?: unknown[] } = {};
    const fakeQuery = makeFakeQuery({ text: 'ok' }, {}, promptSink);
    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });
    const msg: Message<unknown> = {
      ...userMessage(''),
      attachments: [{ id: 'a1', type: 'image', mimeType: 'image/webp', data: 'CCCC' }],
    };

    await consume(client, [msg], makeApiDef());

    const sdkMsg = promptSink.messages![0] as { message: { content: unknown[] } };
    expect(sdkMsg.message.content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'CCCC' } },
    ]);
  });

  it('maps PDF, text, audio, and video attachments into Anthropic document content blocks', async () => {
    const promptSink: { value?: unknown; messages?: unknown[] } = {};
    const fakeQuery = makeFakeQuery({ text: 'ok' }, {}, promptSink);
    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });
    const utf8Code = 'const greet = "こんにちは";\n';
    const msg: Message<unknown> = {
      ...userMessage('review all of these'),
      attachments: [
        {
          id: 'doc-1',
          type: 'document',
          mimeType: 'application/pdf',
          data: 'JVBERi0xLjQ=',
          filename: 'report.pdf',
        },
        {
          id: 'txt-1',
          type: 'text',
          mimeType: 'text/typescript',
          data: Buffer.from(utf8Code, 'utf8').toString('base64'),
          filename: 'greet.ts',
        },
        {
          id: 'aud-1',
          type: 'audio',
          mimeType: 'audio/mpeg',
          data: 'SUQz',
          filename: 'clip.mp3',
        },
        {
          id: 'vid-1',
          type: 'video',
          mimeType: 'video/mp4',
          data: 'AAAA',
          filename: 'demo.mp4',
        },
      ],
    };

    await consume(client, [msg], makeApiDef());

    expect(typeof promptSink.value).not.toBe('string');
    const sdkMsg = promptSink.messages![0] as { message: { content: unknown[] } };
    expect(sdkMsg.message.content).toEqual([
      {
        type: 'document',
        source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjQ=' },
        title: 'report.pdf',
      },
      {
        type: 'document',
        source: { type: 'text', media_type: 'text/plain', data: utf8Code },
        title: 'greet.ts',
      },
      {
        type: 'document',
        source: { type: 'base64', media_type: 'audio/mpeg', data: 'SUQz' },
        title: 'clip.mp3',
      },
      {
        type: 'document',
        source: { type: 'base64', media_type: 'video/mp4', data: 'AAAA' },
        title: 'demo.mp4',
      },
      { type: 'text', text: 'review all of these' },
    ]);
  });

  it('omits document title when filename is absent on non-image attachments', () => {
    const msg: Message<unknown> = {
      ...userMessage(''),
      attachments: [
        { id: 'doc-1', type: 'document', mimeType: 'application/pdf', data: 'JVBERi0=' },
        {
          id: 'txt-1',
          type: 'text',
          mimeType: 'text/plain',
          data: Buffer.from('plain text', 'utf8').toString('base64'),
        },
      ],
    };

    const blocks = buildUserContentBlocks(msg);
    expect(blocks).toEqual([
      {
        type: 'document',
        source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' },
      },
      {
        type: 'document',
        source: { type: 'text', media_type: 'text/plain', data: 'plain text' },
      },
    ]);
    expect('title' in blocks[0]).toBe(false);
    expect('title' in blocks[1]).toBe(false);
  });

  it('redactContentBlocks elides base64 images, base64 documents, and long text documents', () => {
    const longText = 'a'.repeat(501);
    const exactLimitText = 'b'.repeat(500);
    const originalBlocks = buildUserContentBlocks({
      ...userMessage('hello'),
      attachments: [
        { id: 'img-1', type: 'image', mimeType: 'image/png', data: 'ABCDEFGH' },
        {
          id: 'pdf-1',
          type: 'document',
          mimeType: 'application/pdf',
          data: 'JVBERi0xLjQK',
          filename: 'spec.pdf',
        },
        {
          id: 'txt-long',
          type: 'text',
          mimeType: 'text/plain',
          data: Buffer.from(longText, 'utf8').toString('base64'),
          filename: 'large.log',
        },
        {
          id: 'txt-short',
          type: 'text',
          mimeType: 'text/plain',
          data: Buffer.from(exactLimitText, 'utf8').toString('base64'),
          filename: 'small.txt',
        },
      ],
    });

    const redacted = redactContentBlocks(originalBlocks);

    expect(redacted).toEqual([
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: '<8 base64 chars>' },
      },
      {
        type: 'document',
        source: { type: 'base64', media_type: 'application/pdf', data: '<12 base64 chars>' },
        title: 'spec.pdf',
      },
      {
        type: 'document',
        source: { type: 'text', media_type: 'text/plain', data: '<501 chars>' },
        title: 'large.log',
      },
      {
        type: 'document',
        source: { type: 'text', media_type: 'text/plain', data: exactLimitText },
        title: 'small.txt',
      },
      { type: 'text', text: 'hello' },
    ]);
    // Original blocks remain untouched so the outgoing payload keeps full data.
    expect((originalBlocks[1] as { source: { data: string } }).source.data).toBe('JVBERi0xLjQK');
    expect((originalBlocks[2] as { source: { data: string } }).source.data).toBe(longText);
  });

  it('sends separate-block injected files bracketing the text', async () => {
    const promptSink: { value?: unknown; messages?: unknown[] } = {};
    const fakeQuery = makeFakeQuery({ text: 'ok' }, {}, promptSink);
    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });
    const msg = userMessage('analyze this');
    msg.content.injectedFiles = [{ path: '/a.ts', content: 'aaa' }];
    msg.content.injectedFilesAfter = [{ path: '/b.ts', content: 'bbb' }];
    msg.content.injectionMode = 'separate-block';

    await consume(client, [msg], makeApiDef());

    const sdkMsg = promptSink.messages![0] as { message: { content: unknown[] } };
    expect(sdkMsg.message.content).toEqual([
      { type: 'text', text: '=== /a.ts ===\naaa' },
      { type: 'text', text: 'analyze this' },
      { type: 'text', text: '=== /b.ts ===\nbbb' },
    ]);
  });

  it('downgrades as-file injected files to separate-block text blocks', async () => {
    const promptSink: { value?: unknown; messages?: unknown[] } = {};
    const fakeQuery = makeFakeQuery({ text: 'ok' }, {}, promptSink);
    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });
    const msg = userMessage('analyze this');
    msg.content.injectedFiles = [{ path: '/a.ts', content: 'aaa' }];
    msg.content.injectionMode = 'as-file';

    await consume(client, [msg], makeApiDef());

    const sdkMsg = promptSink.messages![0] as { message: { content: { type: string }[] } };
    expect(sdkMsg.message.content.map(b => b.type)).toEqual(['text', 'text']);
    expect(sdkMsg.message.content[0]).toEqual({ type: 'text', text: '=== /a.ts ===\naaa' });
  });

  it('emits document blocks for as-file once the capability table allows it', async () => {
    // The document branch is dormant behind effectiveInjectionMode's as-file
    // allowlist; force the mode through to pin the branch's output shape.
    vi.resetModules();
    vi.doMock('../../shared/services/api/fileInjectionHelper', async importOriginal => {
      const actual =
        await importOriginal<typeof import('../../shared/services/api/fileInjectionHelper')>();
      return { ...actual, effectiveInjectionMode: () => 'as-file' as const };
    });
    try {
      const { buildUserContentBlocks: build } = await import('../claudeAgentClient');
      const msg = userMessage('go');
      msg.content.injectedFiles = [
        { path: '/a.ts', content: 'aaa', preamble: 'PRE', postamble: 'POST' },
      ];
      msg.content.injectionMode = 'as-file';

      expect(build(msg)).toEqual([
        {
          type: 'document',
          source: { type: 'text', data: 'PRE\naaa\nPOST', media_type: 'text/plain' },
          title: '/a.ts',
        },
        { type: 'text', text: 'go' },
      ]);
    } finally {
      vi.doUnmock('../../shared/services/api/fileInjectionHelper');
      vi.resetModules();
    }
  });

  it('bridges enabled tools into mcpServers + allowedTools, keeping built-ins off', async () => {
    const optsSink: { value?: unknown } = {};
    const fakeQuery = makeFakeQuery({ text: 'ok' }, optsSink);
    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    const registry = new ClientSideToolRegistry();
    const fsLike: ClientSideTool = {
      name: 'filesystem',
      hostBridgeable: true,
      description: 'fs',
      inputSchema: { type: 'object', properties: {}, required: [] },
      execute: async () => ({ content: '' }),
    };
    registry.registerAll([fsLike]);
    const toolContext = { toolRegistry: registry } as unknown as ToolContext;

    await consume(client, [userMessage('hey')], makeApiDef(), {
      toolContext,
      enabledTools: ['filesystem'],
      toolOptions: {},
    });

    const opts = optsSink.value as Record<string, unknown>;
    expect(Object.keys(opts.mcpServers as object)).toEqual(['gremlin']);
    expect(opts.allowedTools).toEqual(['mcp__gremlin__filesystem']);
    // Built-in CLI tools (host fs / Bash) must stay disabled.
    expect(opts.tools).toEqual([]);
  });

  it('omits mcpServers when no tool context is provided (back-compat)', async () => {
    const optsSink: { value?: unknown } = {};
    const fakeQuery = makeFakeQuery({ text: 'ok' }, optsSink);
    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    await consume(client, [userMessage('hey')], makeApiDef());

    const opts = optsSink.value as Record<string, unknown>;
    expect(opts.mcpServers).toEqual({});
    expect(opts.allowedTools).toBeUndefined();
    expect(opts.tools).toEqual([]);
  });

  it('merges tool_use/tool_result from the MCP handler into the stream', async () => {
    const registry = new ClientSideToolRegistry();
    const echoTool: ClientSideTool = {
      name: 'echo',
      hostBridgeable: true,
      description: 'echo',
      inputSchema: {
        type: 'object',
        properties: { message: { type: 'string' } },
        required: ['message'],
      },
      execute: async input => ({ content: `echo:${String(input.message)}` }),
    };
    registry.registerAll([echoTool]);
    const toolContext = { toolRegistry: registry } as unknown as ToolContext;

    // Fake query that, like the real SDK, invokes the in-process MCP server
    // mid-turn. The handler pushes tool_use/tool_result onto the client's side
    // channel, which the merge loop must interleave into its StreamChunk output.
    const fakeQuery = vi.fn((params: { prompt: unknown; options?: unknown }) => {
      const instance = (
        params.options as {
          mcpServers: {
            gremlin: { instance: import('@modelcontextprotocol/sdk/server/mcp.js').McpServer };
          };
        }
      ).mcpServers.gremlin.instance;
      return (async function* () {
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await instance.connect(serverTransport);
        const sdkSim = new Client({ name: 'sdk-sim', version: '1.0.0' });
        await sdkSim.connect(clientTransport);

        yield { type: 'system' as const, subtype: 'init' as const, session_id: 's' };
        yield {
          type: 'assistant' as const,
          uuid: 'a1',
          session_id: 's',
          message: { content: [{ type: 'text', text: 'before' }] },
        };
        await sdkSim.callTool({ name: 'echo', arguments: { message: 'hi' } });
        yield {
          type: 'assistant' as const,
          uuid: 'a2',
          session_id: 's',
          message: { content: [{ type: 'text', text: 'after' }] },
        };
        yield {
          type: 'result' as const,
          subtype: 'success' as const,
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      })() as unknown;
    });

    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    const { chunks } = await consume(client, [userMessage('go')], makeApiDef(), {
      toolContext,
      enabledTools: ['echo'],
      toolOptions: {},
    });

    const types = chunks.map(c => c.type);
    expect(types).toContain('tool_use');
    expect(types).toContain('tool_result');
    expect(types.indexOf('tool_use')).toBeLessThan(types.indexOf('tool_result'));

    const toolResult = chunks.find(c => c.type === 'tool_result') as Extract<
      StreamChunk,
      { type: 'tool_result' }
    >;
    expect(toolResult.name).toBe('echo');
    expect(toolResult.content).toBe('echo:hi');
  });

  // Shared setup for the model-delivery hook tests: an echo tool plus a fake
  // query that runs the tool, then invokes one of the SDK hooks the way the
  // real CLI would after deciding what the model actually received.
  function makeHookDrivenQuery(
    fireHook: (hooks: {
      PostToolUse: Array<{
        hooks: Array<
          (input: unknown, id: string | undefined, o: { signal: AbortSignal }) => Promise<unknown>
        >;
      }>;
      PostToolUseFailure: Array<{
        hooks: Array<
          (input: unknown, id: string | undefined, o: { signal: AbortSignal }) => Promise<unknown>
        >;
      }>;
    }) => Promise<void>
  ) {
    const registry = new ClientSideToolRegistry();
    const echoTool: ClientSideTool = {
      name: 'echo',
      hostBridgeable: true,
      description: 'echo',
      inputSchema: {
        type: 'object',
        properties: { message: { type: 'string' } },
        required: ['message'],
      },
      execute: async input => ({ content: `echo:${String(input.message)}` }),
    };
    registry.registerAll([echoTool]);
    const toolContext = { toolRegistry: registry } as unknown as ToolContext;

    const fakeQuery = vi.fn((params: { prompt: unknown; options?: unknown }) => {
      const options = params.options as {
        mcpServers: {
          gremlin: { instance: import('@modelcontextprotocol/sdk/server/mcp.js').McpServer };
        };
        hooks: Parameters<typeof fireHook>[0];
      };
      return (async function* () {
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await options.mcpServers.gremlin.instance.connect(serverTransport);
        const sdkSim = new Client({ name: 'sdk-sim', version: '1.0.0' });
        await sdkSim.connect(clientTransport);

        yield { type: 'system' as const, subtype: 'init' as const, session_id: 's' };
        await sdkSim.callTool({ name: 'echo', arguments: { message: 'hi' } });
        await fireHook(options.hooks);
        yield {
          type: 'result' as const,
          subtype: 'success' as const,
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      })() as unknown;
    });

    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });
    return { client, toolContext };
  }

  const signal = () => new AbortController().signal;

  it('annotates the tool_result block when PostToolUseFailure fires', async () => {
    const { client, toolContext } = makeHookDrivenQuery(hooks =>
      hooks.PostToolUseFailure[0].hooks[0](
        {
          hook_event_name: 'PostToolUseFailure',
          tool_name: 'mcp__gremlin__echo',
          tool_input: { message: 'hi' },
          tool_use_id: 'toolu_x',
          error: 'exceeds max token',
        },
        'toolu_x',
        { signal: signal() }
      ).then(() => undefined)
    );

    const { chunks } = await consume(client, [userMessage('go')], makeApiDef(), {
      toolContext,
      enabledTools: ['echo'],
      toolOptions: {},
    });

    const annotation = chunks.find(c => c.type === 'tool_result_annotation') as Extract<
      StreamChunk,
      { type: 'tool_result_annotation' }
    >;
    expect(annotation).toBeDefined();
    // Correlated back to the bridge's synthetic id, not the model's tool_use_id.
    expect(annotation.tool_use_id).toBe('mcp_gremlin_1');
    expect(annotation.modelDelivery).toEqual({ status: 'error', detail: 'exceeds max token' });
  });

  it('annotates the tool_result block when PostToolUse shows a shorter payload', async () => {
    const { client, toolContext } = makeHookDrivenQuery(hooks =>
      hooks.PostToolUse[0].hooks[0](
        {
          hook_event_name: 'PostToolUse',
          tool_name: 'mcp__gremlin__echo',
          tool_input: { message: 'hi' },
          tool_use_id: 'toolu_x',
          // SDK delivered a truncated copy: 'echo' vs the full 'echo:hi'.
          tool_response: { content: [{ type: 'text', text: 'echo' }] },
        },
        'toolu_x',
        { signal: signal() }
      ).then(() => undefined)
    );

    const { chunks } = await consume(client, [userMessage('go')], makeApiDef(), {
      toolContext,
      enabledTools: ['echo'],
      toolOptions: {},
    });

    const annotation = chunks.find(c => c.type === 'tool_result_annotation') as Extract<
      StreamChunk,
      { type: 'tool_result_annotation' }
    >;
    expect(annotation).toBeDefined();
    expect(annotation.tool_use_id).toBe('mcp_gremlin_1');
    expect(annotation.modelDelivery).toEqual({
      status: 'truncated',
      detail: 'model received 4 of 7 chars',
    });
  });

  it('emits no annotation when PostToolUse matches what the bridge sent', async () => {
    const { client, toolContext } = makeHookDrivenQuery(hooks =>
      hooks.PostToolUse[0].hooks[0](
        {
          hook_event_name: 'PostToolUse',
          tool_name: 'mcp__gremlin__echo',
          tool_input: { message: 'hi' },
          tool_use_id: 'toolu_x',
          tool_response: { content: [{ type: 'text', text: 'echo:hi' }] },
        },
        'toolu_x',
        { signal: signal() }
      ).then(() => undefined)
    );

    const { chunks } = await consume(client, [userMessage('go')], makeApiDef(), {
      toolContext,
      enabledTools: ['echo'],
      toolOptions: {},
    });

    expect(chunks.some(c => c.type === 'tool_result_annotation')).toBe(false);
  });

  it('surfaces a free-run return tool value on providerExtra', async () => {
    const registry = new ClientSideToolRegistry();
    const returnTool: ClientSideTool = {
      name: 'return',
      hostBridgeable: true,
      description: 'return a result',
      inputSchema: {
        type: 'object',
        properties: { result: { type: 'string' } },
        required: ['result'],
      },
      execute: async input => ({
        content: String(input.result),
        breakLoop: { returnValue: String(input.result) },
      }),
    };
    registry.registerAll([returnTool]);
    const toolContext = { toolRegistry: registry } as unknown as ToolContext;

    // The SDK can't be stopped by our return tool, so the turn keeps going
    // after the call (free-run); the value rides back on providerExtra.
    const fakeQuery = vi.fn((params: { prompt: unknown; options?: unknown }) => {
      const instance = (
        params.options as {
          mcpServers: {
            gremlin: { instance: import('@modelcontextprotocol/sdk/server/mcp.js').McpServer };
          };
        }
      ).mcpServers.gremlin.instance;
      return (async function* () {
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await instance.connect(serverTransport);
        const sdkSim = new Client({ name: 'sdk-sim', version: '1.0.0' });
        await sdkSim.connect(clientTransport);

        yield { type: 'system' as const, subtype: 'init' as const, session_id: 's' };
        await sdkSim.callTool({ name: 'return', arguments: { result: 'the answer' } });
        yield {
          type: 'assistant' as const,
          uuid: 'a1',
          session_id: 's',
          message: { content: [{ type: 'text', text: 'wrapping up' }] },
        };
        yield {
          type: 'result' as const,
          subtype: 'success' as const,
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      })() as unknown;
    });

    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    const { result } = await consume(client, [userMessage('go')], makeApiDef(), {
      toolContext,
      enabledTools: ['return'],
      toolOptions: {},
    });

    const r = result as { providerExtra?: Record<string, unknown> };
    expect(r.providerExtra?.bridgedReturnValue).toBe('the answer');
  });

  it('surfaces a DUMMY hook (un)register on providerExtra (last-write-wins)', async () => {
    const registry = new ClientSideToolRegistry();
    const dummyish: ClientSideTool = {
      name: 'dummy',
      hostBridgeable: true,
      description: '(de)activate a hook',
      inputSchema: {
        type: 'object',
        properties: { action: { type: 'string' } },
        required: ['action'],
      },
      execute: async input =>
        input.action === 'register'
          ? { content: 'on', activeHook: 'h1' }
          : { content: 'off', activeHook: null },
    };
    registry.registerAll([dummyish]);
    const toolContext = { toolRegistry: registry } as unknown as ToolContext;

    // register then unregister within the same turn — the surfaced value is the
    // last one (null = deactivate), and `null` must survive the !== undefined guard.
    const fakeQuery = vi.fn((params: { prompt: unknown; options?: unknown }) => {
      const instance = (
        params.options as {
          mcpServers: {
            gremlin: { instance: import('@modelcontextprotocol/sdk/server/mcp.js').McpServer };
          };
        }
      ).mcpServers.gremlin.instance;
      return (async function* () {
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await instance.connect(serverTransport);
        const sdkSim = new Client({ name: 'sdk-sim', version: '1.0.0' });
        await sdkSim.connect(clientTransport);

        yield { type: 'system' as const, subtype: 'init' as const, session_id: 's' };
        await sdkSim.callTool({ name: 'dummy', arguments: { action: 'register' } });
        await sdkSim.callTool({ name: 'dummy', arguments: { action: 'unregister' } });
        yield {
          type: 'assistant' as const,
          uuid: 'a1',
          session_id: 's',
          message: { content: [{ type: 'text', text: 'done' }] },
        };
        yield {
          type: 'result' as const,
          subtype: 'success' as const,
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      })() as unknown;
    });

    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    const { result } = await consume(client, [userMessage('go')], makeApiDef(), {
      toolContext,
      enabledTools: ['dummy'],
      toolOptions: {},
    });

    const r = result as { providerExtra?: Record<string, unknown> };
    expect('bridgedActiveHook' in (r.providerExtra ?? {})).toBe(true);
    expect(r.providerExtra?.bridgedActiveHook).toBeNull();
  });

  it('delivers toolContext + enabledTools through APIService to the SDK options', async () => {
    // End-to-end of the wiring the agentic loop relies on: APIService must
    // forward `toolContext`/`enabledTools` verbatim so the client can bridge.
    const registry = new ClientSideToolRegistry();
    const fsLike: ClientSideTool = {
      name: 'filesystem',
      hostBridgeable: true,
      description: 'fs',
      inputSchema: { type: 'object', properties: {}, required: [] },
      execute: async () => ({ content: '' }),
    };
    registry.registerAll([fsLike]);
    const deps = {
      storage: {} as APIServiceDeps['storage'],
      toolRegistry: registry,
      encryption: {} as APIServiceDeps['encryption'],
    };

    const optsSink: { value?: unknown } = {};
    const apiService = new APIService(deps);
    apiService.setClient(
      'claude-agent',
      new ClaudeAgentClient(deps, {
        query: makeFakeQuery({ text: 'ok' }, optsSink) as never,
        sessionDir: () => '/tmp',
        generateSessionId: () => 'u',
      })
    );

    const toolContext = { toolRegistry: registry } as unknown as ToolContext;
    const ac = new AbortController();
    const gen = apiService.sendMessageStream(
      [userMessage('hey')],
      'claude-haiku-4-5',
      makeApiDef(),
      {
        signal: ac.signal,
        maxTokens: 100,
        enableReasoning: false,
        reasoningBudgetTokens: 0,
        enabledTools: ['filesystem'],
        toolOptions: {},
        toolContext,
      }
    );
    while (!(await gen.next()).done) {
      /* drain */
    }

    const opts = optsSink.value as Record<string, unknown>;
    expect(Object.keys(opts.mcpServers as object)).toEqual(['gremlin']);
    expect(opts.allowedTools).toEqual(['mcp__gremlin__filesystem']);
  });

  it('enables built-in WebSearch/WebFetch when webSearchEnabled (no bridge)', async () => {
    const optsSink: { value?: unknown } = {};
    const client = new ClaudeAgentClient(makeDeps(), {
      query: makeFakeQuery({ text: 'ok' }, optsSink) as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    await consume(client, [userMessage('hey')], makeApiDef(), { webSearchEnabled: true });

    const opts = optsSink.value as Record<string, unknown>;
    expect(opts.tools).toEqual(['WebSearch', 'WebFetch']);
    expect(opts.allowedTools).toEqual(['WebSearch', 'WebFetch']);
    expect(opts.mcpServers).toEqual({});
  });

  it('leaves built-ins off when webSearchEnabled is false (back-compat)', async () => {
    const optsSink: { value?: unknown } = {};
    const client = new ClaudeAgentClient(makeDeps(), {
      query: makeFakeQuery({ text: 'ok' }, optsSink) as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    await consume(client, [userMessage('hey')], makeApiDef(), { webSearchEnabled: false });

    const opts = optsSink.value as Record<string, unknown>;
    expect(opts.tools).toEqual([]);
    expect(opts.allowedTools).toBeUndefined();
  });

  it('combines bridged tools and built-in web tools in allowedTools', async () => {
    const optsSink: { value?: unknown } = {};
    const client = new ClaudeAgentClient(makeDeps(), {
      query: makeFakeQuery({ text: 'ok' }, optsSink) as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    const registry = new ClientSideToolRegistry();
    const fsLike: ClientSideTool = {
      name: 'filesystem',
      hostBridgeable: true,
      description: 'fs',
      inputSchema: { type: 'object', properties: {}, required: [] },
      execute: async () => ({ content: '' }),
    };
    registry.registerAll([fsLike]);
    const toolContext = { toolRegistry: registry } as unknown as ToolContext;

    await consume(client, [userMessage('hey')], makeApiDef(), {
      toolContext,
      enabledTools: ['filesystem'],
      toolOptions: {},
      webSearchEnabled: true,
    });

    const opts = optsSink.value as Record<string, unknown>;
    expect(Object.keys(opts.mcpServers as object)).toEqual(['gremlin']);
    expect(opts.allowedTools).toEqual(['mcp__gremlin__filesystem', 'WebSearch', 'WebFetch']);
    expect(opts.tools).toEqual(['WebSearch', 'WebFetch']);
  });

  it('renders built-in web search/fetch blocks as web_search.*/web_fetch.* chunks', async () => {
    // Server-side web tools surface in the assistant message as server_tool_use
    // + web_*_tool_result blocks (the Anthropic Beta content shapes). We map them
    // onto the shared chunks so they render like every other provider's search.
    const fakeQuery = vi.fn(
      () =>
        (async function* () {
          yield { type: 'system' as const, subtype: 'init' as const, session_id: 's' };
          yield {
            type: 'assistant' as const,
            uuid: 'a1',
            session_id: 's',
            message: {
              content: [
                {
                  type: 'server_tool_use',
                  id: 'srv1',
                  name: 'web_search',
                  input: { query: 'cats' },
                },
                {
                  type: 'web_search_tool_result',
                  tool_use_id: 'srv1',
                  content: [
                    {
                      type: 'web_search_result',
                      title: 'Cats',
                      url: 'https://cats.example',
                      encrypted_content: 'x',
                      page_age: null,
                    },
                  ],
                },
                {
                  type: 'server_tool_use',
                  id: 'srv2',
                  name: 'web_fetch',
                  input: { url: 'https://cats.example' },
                },
                {
                  type: 'web_fetch_tool_result',
                  tool_use_id: 'srv2',
                  content: {
                    type: 'web_fetch_result',
                    url: 'https://cats.example',
                    retrieved_at: null,
                  },
                },
                { type: 'text', text: 'Cats are great.' },
              ],
            },
          };
          yield {
            type: 'result' as const,
            subtype: 'success' as const,
            stop_reason: 'end_turn',
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              server_tool_use: { web_search_requests: 1 },
            },
          };
        })() as unknown
    );

    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    const { chunks, result } = await consume(client, [userMessage('find cats')], makeApiDef(), {
      webSearchEnabled: true,
    });

    const types = chunks.map(c => c.type);
    expect(types).toContain('web_search.start');
    expect(types).toContain('web_fetch.start');

    const search = chunks.find(c => c.type === 'web_search') as Extract<
      StreamChunk,
      { type: 'web_search' }
    >;
    expect(search.query).toBe('cats');
    const searchResult = chunks.find(c => c.type === 'web_search.result') as Extract<
      StreamChunk,
      { type: 'web_search.result' }
    >;
    expect(searchResult).toMatchObject({
      tool_use_id: 'srv1',
      title: 'Cats',
      url: 'https://cats.example',
    });
    const fetch = chunks.find(c => c.type === 'web_fetch') as Extract<
      StreamChunk,
      { type: 'web_fetch' }
    >;
    expect(fetch.url).toBe('https://cats.example');
    const fetchResult = chunks.find(c => c.type === 'web_fetch.result') as Extract<
      StreamChunk,
      { type: 'web_fetch.result' }
    >;
    expect(fetchResult).toMatchObject({ tool_use_id: 'srv2', url: 'https://cats.example' });

    const r = result as { textContent: string; webSearchCount?: number };
    expect(r.textContent).toBe('Cats are great.');
    expect(r.webSearchCount).toBe(1);
  });

  it('surfaces an empty turn with a hard assistant error as result.error + logs detail', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const client = new ClaudeAgentClient(makeDeps(), {
      query: makeFailingTurnQuery({
        assistantError: 'max_output_tokens',
        rateLimitStatus: 'rejected',
        // Omitted thinking: tokens spent, content redacted (signature-only).
        thinking: { thinking: '', signature: 'sig-abc' },
      }) as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    const { result } = await consume(client, [userMessage('hi')], makeApiDef());
    const r = result as {
      error?: { message: string };
      providerExtra?: Record<string, unknown>;
    };
    // Assistant error takes precedence over the rate-limit message.
    expect(r.error?.message).toMatch(/max_output_tokens/);
    expect(r.providerExtra?.rateLimitStatus).toBe('rejected');

    const logged = debugSpy.mock.calls.map(c => String(c[0]));
    expect(logged.some(l => l.includes('rate_limit status='))).toBe(true);
    expect(logged.some(l => l.includes('assistant error='))).toBe(true);
    debugSpy.mockRestore();
  });

  it('surfaces a rejected quota with no assistant error as a turn-rejected error', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const client = new ClaudeAgentClient(makeDeps(), {
      query: makeFailingTurnQuery({
        rateLimitStatus: 'rejected',
        thinking: { thinking: '', signature: 'sig-abc' },
      }) as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    const { result } = await consume(client, [userMessage('hi')], makeApiDef());
    const r = result as { error?: { message: string } };
    expect(r.error?.message).toMatch(/rate_limit_status=rejected/);
    debugSpy.mockRestore();
  });

  it('surfaces an empty turn whose assistant stop_reason is pause_turn as an error', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const client = new ClaudeAgentClient(makeDeps(), {
      query: makeFailingTurnQuery({
        rateLimitStatus: 'allowed',
        messageStopReason: 'pause_turn',
        thinking: { thinking: '', signature: 'sig-abc' },
      }) as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    const { result } = await consume(client, [userMessage('hi')], makeApiDef());
    const r = result as { error?: { message: string } };
    expect(r.error?.message).toMatch(/stop_reason=pause_turn/);

    const logged = debugSpy.mock.calls.map(c => String(c[0]));
    expect(logged.some(l => l.includes('assistant stop_reason='))).toBe(true);
    debugSpy.mockRestore();
  });

  it('surfaces the assistant max_tokens stop_reason on a mid-text truncated turn', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const client = new ClaudeAgentClient(makeDeps(), {
      // CLAUDE_CODE_MAX_OUTPUT_TOKENS fired mid-answer: assistant message says
      // max_tokens, the session-level result still closes success/end_turn.
      query: makeFailingTurnQuery({
        text: 'partial answer that got cut',
        messageStopReason: 'max_tokens',
      }) as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    const { result } = await consume(client, [userMessage('hi')], makeApiDef());
    const r = result as { stopReason?: string; error?: { message: string } };
    expect(r.stopReason).toBe('max_tokens');
    // Accept-the-turn convention (matches direct anthropicClient): the partial
    // text stands, downstream reacts to the stop reason.
    expect(r.error).toBeUndefined();
    debugSpy.mockRestore();
  });

  it('errors on a turn whose SDK iterator ended without a result message', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const client = new ClaudeAgentClient(makeDeps(), {
      query: makeFailingTurnQuery({ text: 'partial answer', omitResult: true }) as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    const { result } = await consume(client, [userMessage('hi')], makeApiDef());
    const r = result as { textContent: string; error?: { message: string } };
    expect(r.error?.message).toBe('claude-agent: SDK stream ended without a result message');
    expect(r.textContent).toBe('partial answer');
    debugSpy.mockRestore();
  });

  it('does not let a benign assistant tool_use stop_reason mask the session stop_reason', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const client = new ClaudeAgentClient(makeDeps(), {
      query: makeFailingTurnQuery({ text: 'done', messageStopReason: 'tool_use' }) as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    const { result } = await consume(client, [userMessage('hi')], makeApiDef());
    const r = result as { stopReason?: string };
    expect(r.stopReason).toBe('end_turn');
    debugSpy.mockRestore();
  });

  it('surfaces a thinking-only turn as an error when treatEmptyOutputAsError is on', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const client = new ClaudeAgentClient(makeDeps(), {
      query: makeFailingTurnQuery({
        // Exactly the observed shape: omitted thinking, allowed quota, no
        // assistant error, no message stop_reason, no result text.
        rateLimitStatus: 'allowed',
        thinking: { thinking: '', signature: 'sig-abc' },
      }) as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    const apiDef = makeApiDef({ advancedSettings: { treatEmptyOutputAsError: true } });
    const { result } = await consume(client, [userMessage('hi')], apiDef);
    const r = result as { error?: { message: string } };
    expect(r.error?.message).toMatch(/only thinking and no output/);
    debugSpy.mockRestore();
  });

  it('does not error on a thinking-only turn when treatEmptyOutputAsError is off', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const client = new ClaudeAgentClient(makeDeps(), {
      query: makeFailingTurnQuery({
        rateLimitStatus: 'allowed',
        thinking: { thinking: '', signature: 'sig-abc' },
      }) as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    // Default apiDef has the opt-in off — the judgment call defers to the loop.
    const { result } = await consume(client, [userMessage('hi')], makeApiDef());
    const r = result as { error?: { message: string } };
    expect(r.error).toBeUndefined();
    debugSpy.mockRestore();
  });

  it('adopts result.result as text when the assistant message had no text block', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const client = new ClaudeAgentClient(makeDeps(), {
      query: makeFailingTurnQuery({
        rateLimitStatus: 'allowed',
        thinking: { thinking: '', signature: 'sig-abc' },
        resultText: 'recovered answer',
      }) as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    const { chunks, result } = await consume(client, [userMessage('hi')], makeApiDef());
    const r = result as { error?: { message: string }; textContent: string };
    expect(r.textContent).toBe('recovered answer');
    // No error: the fallback filled in text, so the turn isn't "empty".
    expect(r.error).toBeUndefined();
    // The adopted text is streamed as content chunks too.
    const content = chunks.find(c => c.type === 'content') as Extract<
      StreamChunk,
      { type: 'content' }
    >;
    expect(content.content).toBe('recovered answer');
    debugSpy.mockRestore();
  });

  it('leaves a normal turn carrying a benign rate-limit event untouched', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const client = new ClaudeAgentClient(makeDeps(), {
      query: makeFailingTurnQuery({
        rateLimitStatus: 'allowed_warning',
        text: 'here is your answer',
      }) as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });

    const { result } = await consume(client, [userMessage('hi')], makeApiDef());
    const r = result as {
      error?: { message: string };
      textContent: string;
      providerExtra?: Record<string, unknown>;
    };
    expect(r.error).toBeUndefined();
    expect(r.textContent).toBe('here is your answer');
    expect(r.providerExtra?.rateLimitStatus).toBe('allowed_warning');
    debugSpy.mockRestore();
  });

  // --- includePartialMessages live-streaming -------------------------------

  /** Wrap a raw BetaRawMessageStreamEvent as an SDKPartialAssistantMessage. */
  function streamEv(event: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    return { type: 'stream_event' as const, uuid: 'p1', session_id: 's', ...extra, event };
  }

  /**
   * Scripts a turn that streams token-by-token via `stream_event`s (the
   * includePartialMessages shape) followed by the coalesced `assistant` + `result`
   * messages. The coalesced text defaults to the joined deltas so a covered
   * message is suppressed without losing content.
   */
  function makeStreamingTurnQuery(opts: {
    textDeltas?: string[];
    thinkingDeltas?: string[];
    partialStopReason?: string;
    stopDetails?: { type: 'refusal'; category?: string | null; explanation?: string | null };
    coalescedText?: string;
    coalescedContent?: unknown[];
    omitCoalesced?: boolean;
    resultText?: string;
    ttftMs?: number;
  }) {
    return vi.fn(
      () =>
        (async function* () {
          yield { type: 'system' as const, subtype: 'init' as const, session_id: 's' };
          yield streamEv({ type: 'message_start', message: {} }, { ttft_ms: opts.ttftMs });
          if (opts.thinkingDeltas) {
            yield streamEv({
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'thinking', thinking: '' },
            });
            for (const t of opts.thinkingDeltas)
              yield streamEv({
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'thinking_delta', thinking: t },
              });
            yield streamEv({ type: 'content_block_stop', index: 0 });
          }
          if (opts.textDeltas) {
            yield streamEv({
              type: 'content_block_start',
              index: 1,
              content_block: { type: 'text', text: '' },
            });
            for (const t of opts.textDeltas)
              yield streamEv({
                type: 'content_block_delta',
                index: 1,
                delta: { type: 'text_delta', text: t },
              });
            yield streamEv({ type: 'content_block_stop', index: 1 });
          }
          yield streamEv({
            type: 'message_delta',
            delta: {
              stop_reason: opts.partialStopReason ?? 'end_turn',
              stop_details: opts.stopDetails ?? null,
              stop_sequence: null,
              container: null,
            },
            usage: { output_tokens: 5 },
            context_management: null,
          });
          yield streamEv({ type: 'message_stop' });
          if (!opts.omitCoalesced) {
            const joinedText = opts.coalescedText ?? opts.textDeltas?.join('') ?? '';
            const content = opts.coalescedContent ?? [
              ...(opts.thinkingDeltas
                ? [{ type: 'thinking', thinking: opts.thinkingDeltas.join('') }]
                : []),
              ...(joinedText ? [{ type: 'text', text: joinedText }] : []),
            ];
            yield {
              type: 'assistant' as const,
              uuid: 'a1',
              session_id: 's',
              message: {
                content,
                ...(opts.partialStopReason ? { stop_reason: opts.partialStopReason } : {}),
                ...(opts.stopDetails ? { stop_details: opts.stopDetails } : {}),
              },
            };
          }
          yield {
            type: 'result' as const,
            subtype: 'success' as const,
            stop_reason: 'end_turn',
            ...(opts.resultText !== undefined ? { result: opts.resultText } : {}),
            usage: { input_tokens: 2, output_tokens: 5 },
          };
        })() as unknown
    );
  }

  function makeStreamingClient(query: ReturnType<typeof vi.fn>) {
    return new ClaudeAgentClient(makeDeps(), {
      query: query as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
    });
  }

  it('streams text token-by-token from partial messages (one start/end, many deltas)', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const client = makeStreamingClient(
      makeStreamingTurnQuery({ textDeltas: ['Hel', 'lo', ' wo', 'rld'], ttftMs: 42 })
    );
    const { chunks, result } = await consume(client, [userMessage('hi')], makeApiDef());
    const types = chunks.map(c => c.type);
    expect(types.filter(t => t === 'content.start')).toHaveLength(1);
    expect(types.filter(t => t === 'content.end')).toHaveLength(1);
    // One content chunk per delta — the coalesced message must NOT add a 5th.
    expect(types.filter(t => t === 'content')).toHaveLength(4);
    expect((result as { textContent: string }).textContent).toBe('Hello world');
    debugSpy.mockRestore();
  });

  it('does not double-render: assembler yields one text block equal to textContent', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const client = makeStreamingClient(
      makeStreamingTurnQuery({ textDeltas: ['foo ', 'bar ', 'baz'] })
    );
    const { chunks, result } = await consume(client, [userMessage('hi')], makeApiDef());
    const assembler = new StreamingContentAssembler();
    for (const c of chunks) assembler.pushChunk(c);
    const textBlocks = assembler
      .finalize()
      .flatMap(g => g.blocks)
      .filter(b => b.type === 'text') as { type: 'text'; text: string }[];
    expect(textBlocks).toHaveLength(1);
    expect(textBlocks[0].text).toBe((result as { textContent: string }).textContent);
    expect(textBlocks[0].text).toBe('foo bar baz');
    debugSpy.mockRestore();
  });

  it('degradation (no partials): each per-block assistant message is emitted', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    // Older CLI / includePartialMessages not honored: no stream_events at all,
    // just one coalesced `assistant` per finished block. Each must render the old
    // way (partialsActive stays false).
    const query = vi.fn(
      () =>
        (async function* () {
          yield { type: 'system' as const, subtype: 'init' as const, session_id: 's' };
          yield {
            type: 'assistant' as const,
            uuid: 'a1',
            session_id: 's',
            message: { content: [{ type: 'text', text: 'one' }] },
          };
          yield {
            type: 'assistant' as const,
            uuid: 'a2',
            session_id: 's',
            message: { content: [{ type: 'text', text: 'two' }] },
          };
          yield {
            type: 'result' as const,
            subtype: 'success' as const,
            stop_reason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 2 },
          };
        })() as unknown
    );
    const { chunks, result } = await consume(
      makeStreamingClient(query),
      [userMessage('hi')],
      makeApiDef()
    );
    const contents = chunks
      .filter((c): c is Extract<StreamChunk, { type: 'content' }> => c.type === 'content')
      .map(c => c.content);
    expect(contents).toEqual(['one', 'two']);
    expect((result as { textContent: string }).textContent).toBe('onetwo');
    debugSpy.mockRestore();
  });

  it('filters tool_use chunks from partial messages (the MCP side-channel owns them)', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const client = makeStreamingClient(
      vi.fn(
        () =>
          (async function* () {
            yield { type: 'system' as const, subtype: 'init' as const, session_id: 's' };
            yield streamEv({ type: 'message_start', message: {} });
            yield streamEv({
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'text', text: '' },
            });
            yield streamEv({
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'calling' },
            });
            yield streamEv({ type: 'content_block_stop', index: 0 });
            // A bridged tool call appears as a tool_use block in the partial stream.
            yield streamEv({
              type: 'content_block_start',
              index: 1,
              content_block: { type: 'tool_use', id: 't1', name: 'mcp__gremlin__echo', input: {} },
            });
            yield streamEv({
              type: 'content_block_delta',
              index: 1,
              delta: { type: 'input_json_delta', partial_json: '{"message":"hi"}' },
            });
            yield streamEv({ type: 'content_block_stop', index: 1 });
            yield streamEv({ type: 'message_stop' });
            yield {
              type: 'assistant' as const,
              uuid: 'a1',
              session_id: 's',
              message: {
                content: [
                  { type: 'text', text: 'calling' },
                  {
                    type: 'tool_use',
                    id: 't1',
                    name: 'mcp__gremlin__echo',
                    input: { message: 'hi' },
                  },
                ],
              },
            };
            yield {
              type: 'result' as const,
              subtype: 'success' as const,
              stop_reason: 'end_turn',
              usage: { input_tokens: 1, output_tokens: 1 },
            };
          })() as unknown
      )
    );
    const { chunks } = await consume(client, [userMessage('go')], makeApiDef());
    expect(chunks.some(c => c.type === 'tool_use')).toBe(false);
    expect(chunks.filter(c => c.type === 'content')).toHaveLength(1);
    debugSpy.mockRestore();
  });

  it('emits web search start/query from partials and results once from the coalesced message', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const client = makeStreamingClient(
      vi.fn(
        () =>
          (async function* () {
            yield { type: 'system' as const, subtype: 'init' as const, session_id: 's' };
            yield streamEv({ type: 'message_start', message: {} });
            yield streamEv({
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'server_tool_use', id: 'srv1', name: 'web_search', input: {} },
            });
            yield streamEv({
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'input_json_delta', partial_json: '{"query":"cats"}' },
            });
            yield streamEv({ type: 'content_block_stop', index: 0 });
            yield streamEv({ type: 'message_stop' });
            yield {
              type: 'assistant' as const,
              uuid: 'a1',
              session_id: 's',
              message: {
                content: [
                  {
                    type: 'server_tool_use',
                    id: 'srv1',
                    name: 'web_search',
                    input: { query: 'cats' },
                  },
                  {
                    type: 'web_search_tool_result',
                    tool_use_id: 'srv1',
                    content: [
                      { type: 'web_search_result', title: 'Cats', url: 'https://cats.example' },
                    ],
                  },
                ],
              },
            };
            yield {
              type: 'result' as const,
              subtype: 'success' as const,
              stop_reason: 'end_turn',
              usage: {
                input_tokens: 1,
                output_tokens: 1,
                server_tool_use: { web_search_requests: 1 },
              },
            };
          })() as unknown
      )
    );
    const { chunks } = await consume(client, [userMessage('cats?')], makeApiDef());
    const types = chunks.map(c => c.type);
    expect(types.filter(t => t === 'web_search.start')).toHaveLength(1);
    expect(types.filter(t => t === 'web_search')).toHaveLength(1);
    expect(types.filter(t => t === 'web_search.result')).toHaveLength(1);
    const query = chunks.find(c => c.type === 'web_search') as Extract<
      StreamChunk,
      { type: 'web_search' }
    >;
    expect(query.query).toBe('cats');
    debugSpy.mockRestore();
  });

  it('surfaces a refusal (with stop_details) as an error, even with no text', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const client = makeStreamingClient(
      makeStreamingTurnQuery({
        partialStopReason: 'refusal',
        stopDetails: { type: 'refusal', category: 'cyber', explanation: 'cannot help with that' },
        coalescedContent: [],
      })
    );
    const { result } = await consume(client, [userMessage('hi')], makeApiDef());
    const r = result as { error?: { message: string } };
    expect(r.error?.message).toMatch(/refused — cannot help with that/);
    expect(r.error?.message).toMatch(/cyber/);
    debugSpy.mockRestore();
  });

  it('errors on a refusal that streamed partial text, preserving the text', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const client = makeStreamingClient(
      makeStreamingTurnQuery({
        textDeltas: ['par', 'tial'],
        partialStopReason: 'refusal',
        stopDetails: { type: 'refusal', category: null, explanation: 'policy' },
      })
    );
    const { result } = await consume(client, [userMessage('hi')], makeApiDef());
    const r = result as { error?: { message: string }; textContent: string };
    expect(r.error?.message).toMatch(/refused — policy/);
    expect(r.textContent).toBe('partial');
    debugSpy.mockRestore();
  });

  it('recovers partial streamed text when the coalesced message is empty (cut-off)', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const client = makeStreamingClient(
      makeStreamingTurnQuery({ textDeltas: ['recov', 'ered'], coalescedContent: [] })
    );
    const { chunks, result } = await consume(client, [userMessage('hi')], makeApiDef());
    const r = result as { error?: unknown; textContent: string };
    expect(r.textContent).toBe('recovered');
    expect(r.error).toBeUndefined();
    // Rendered exactly once (no re-emit of resultText over the streamed deltas).
    expect(chunks.filter(c => c.type === 'content.start')).toHaveLength(1);
    debugSpy.mockRestore();
  });

  it('keeps mapper state clean across two partial message cycles in one turn', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const cycle = (text: string, uuid: string) => [
      streamEv({ type: 'message_start', message: {} }),
      streamEv({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      }),
      streamEv({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text },
      }),
      streamEv({ type: 'content_block_stop', index: 0 }),
      streamEv({ type: 'message_stop' }),
      {
        type: 'assistant' as const,
        uuid,
        session_id: 's',
        message: { content: [{ type: 'text', text }] },
      },
    ];
    const client = makeStreamingClient(
      vi.fn(
        () =>
          (async function* () {
            yield { type: 'system' as const, subtype: 'init' as const, session_id: 's' };
            for (const m of cycle('one', 'a1')) yield m;
            for (const m of cycle('two', 'a2')) yield m;
            yield {
              type: 'result' as const,
              subtype: 'success' as const,
              stop_reason: 'end_turn',
              usage: { input_tokens: 1, output_tokens: 2 },
            };
          })() as unknown
      )
    );
    const { chunks, result } = await consume(client, [userMessage('hi')], makeApiDef());
    expect((result as { textContent: string }).textContent).toBe('onetwo');
    expect(chunks.filter(c => c.type === 'content.start')).toHaveLength(2);
    debugSpy.mockRestore();
  });

  it('enables includePartialMessages in the SDK options', async () => {
    const optsSink: { value?: unknown } = {};
    const query = vi.fn((params: { prompt: unknown; options?: unknown }) => {
      optsSink.value = params.options;
      return (async function* () {
        yield { type: 'system' as const, subtype: 'init' as const, session_id: 's' };
        yield {
          type: 'result' as const,
          subtype: 'success' as const,
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      })() as unknown;
    });
    await consume(
      makeStreamingClient(query as unknown as ReturnType<typeof vi.fn>),
      [userMessage('hi')],
      makeApiDef()
    );
    expect((optsSink.value as Record<string, unknown>).includePartialMessages).toBe(true);
  });

  // --- per-block assistant reconciliation (the real includePartialMessages shape) ---

  /**
   * Scripts the shape the real CLI emits with includePartialMessages: each model
   * turn is one message_start/message_stop pair wrapping the token deltas, PLUS a
   * separate coalesced `assistant` message per finished content block, interleaved
   * with that block's partial deltas. `messages` is a list of Beta messages, each
   * a list of blocks; every block is BOTH partial-streamed AND echoed by its own
   * `assistant` message — so the client must render each exactly once.
   */
  function makePerBlockQuery(opts: {
    messages: Array<Array<{ kind: 'thinking' | 'text'; deltas: string[] }>>;
    resultText?: string;
  }) {
    return vi.fn(
      () =>
        (async function* () {
          let uuidN = 0;
          yield { type: 'system' as const, subtype: 'init' as const, session_id: 's' };
          for (const blocks of opts.messages) {
            yield streamEv({ type: 'message_start', message: {} });
            let index = 0;
            for (const b of blocks) {
              const joined = b.deltas.join('');
              yield streamEv({
                type: 'content_block_start',
                index,
                content_block:
                  b.kind === 'thinking'
                    ? { type: 'thinking', thinking: '' }
                    : { type: 'text', text: '' },
              });
              for (const d of b.deltas)
                yield streamEv({
                  type: 'content_block_delta',
                  index,
                  delta:
                    b.kind === 'thinking'
                      ? { type: 'thinking_delta', thinking: d }
                      : { type: 'text_delta', text: d },
                });
              // The per-block coalesced `assistant` arrives mid-block (as observed
              // in real traces: right after content_block_start, before _stop).
              yield {
                type: 'assistant' as const,
                uuid: `a${uuidN++}`,
                session_id: 's',
                message: {
                  content: [
                    b.kind === 'thinking'
                      ? { type: 'thinking', thinking: joined }
                      : { type: 'text', text: joined },
                  ],
                },
              };
              yield streamEv({ type: 'content_block_stop', index });
              index += 1;
            }
            yield streamEv({
              type: 'message_delta',
              delta: {
                stop_reason: 'end_turn',
                stop_details: null,
                stop_sequence: null,
                container: null,
              },
              usage: { output_tokens: 5 },
              context_management: null,
            });
            yield streamEv({ type: 'message_stop' });
          }
          yield {
            type: 'result' as const,
            subtype: 'success' as const,
            stop_reason: 'end_turn',
            ...(opts.resultText !== undefined ? { result: opts.resultText } : {}),
            usage: { input_tokens: 2, output_tokens: 5 },
          };
        })() as unknown
    );
  }

  it('renders each per-block assistant message once (no double-render of partials)', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const { chunks, result } = await consume(
      makeStreamingClient(
        makePerBlockQuery({
          messages: [
            [
              { kind: 'thinking', deltas: ['rea', 'son'] },
              { kind: 'text', deltas: ['Hel', 'lo'] },
            ],
          ],
          resultText: 'Hello',
        })
      ),
      [userMessage('hi')],
      makeApiDef()
    );
    // The per-block coalesced copies must NOT re-emit over the partials.
    expect(chunks.filter(c => c.type === 'content.start')).toHaveLength(1);
    expect(chunks.filter(c => c.type === 'content')).toHaveLength(2); // two text deltas
    const assembler = new StreamingContentAssembler();
    for (const c of chunks) assembler.pushChunk(c);
    const blocks = assembler.finalize().flatMap(g => g.blocks);
    expect(blocks.map(b => b.type)).toEqual(['thinking', 'text']);
    const text = blocks.find((b): b is { type: 'text'; text: string } => b.type === 'text');
    expect(text?.text).toBe('Hello');
    expect((result as { textContent: string }).textContent).toBe('Hello');
    debugSpy.mockRestore();
  });

  it('keeps interleaved text in separate blocks with the second thinking in the middle', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const { chunks, result } = await consume(
      makeStreamingClient(
        makePerBlockQuery({
          messages: [
            [
              { kind: 'thinking', deltas: ['plan one'] },
              { kind: 'text', deltas: ['Answer one. '] },
            ],
            [
              { kind: 'thinking', deltas: ['plan two'] },
              { kind: 'text', deltas: ['Answer two.'] },
            ],
          ],
          resultText: 'Answer one. Answer two.',
        })
      ),
      [userMessage('hi')],
      makeApiDef()
    );
    const assembler = new StreamingContentAssembler();
    for (const c of chunks) assembler.pushChunk(c);
    const blocks = assembler.finalize().flatMap(g => g.blocks);
    // think₁ → text₁ → think₂ → text₂: two separate text blocks, the second
    // thinking between them — NOT both answers merged into one trailing block.
    expect(blocks.map(b => b.type)).toEqual(['thinking', 'text', 'thinking', 'text']);
    const texts = blocks
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map(b => b.text);
    expect(texts).toEqual(['Answer one. ', 'Answer two.']);
    expect((result as { textContent: string }).textContent).toBe('Answer one. Answer two.');
    expect((result as { error?: unknown }).error).toBeUndefined();
    debugSpy.mockRestore();
  });

  it('still adopts the result string when no text block exists (thinking-only turn)', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const { chunks, result } = await consume(
      makeStreamingClient(
        makeStreamingTurnQuery({ thinkingDeltas: ['think'], resultText: 'final answer' })
      ),
      [userMessage('hi')],
      makeApiDef()
    );
    const r = result as { textContent: string; error?: unknown };
    expect(r.textContent).toBe('final answer');
    expect(r.error).toBeUndefined();
    expect(chunks.filter(c => c.type === 'content.start')).toHaveLength(1);
    debugSpy.mockRestore();
  });
});

describe('classifyTurnError', () => {
  // "Empty turn, no distinguishing signal" baseline; override one field per case.
  const base: TurnOutcomeSignals = {
    textLength: 0,
    thinkingLength: 0,
    sawThinkingBlock: false,
    sawToolUse: false,
    stopReason: undefined,
    assistantStopReason: undefined,
    assistantError: undefined,
    rateLimitStatus: undefined,
    refusalExplanation: undefined,
    refusalCategory: undefined,
    outputTokens: 0,
    sawFallback: false,
    treatEmptyOutputAsError: false,
  };

  it('is undefined for a turn that produced text', () => {
    expect(classifyTurnError({ ...base, textLength: 12 })).toBeUndefined();
  });

  it('is undefined for a turn that produced real thinking content', () => {
    expect(
      classifyTurnError({ ...base, thinkingLength: 50, sawThinkingBlock: true })
    ).toBeUndefined();
  });

  it('surfaces a refusal even when partial text streamed first', () => {
    const err = classifyTurnError({
      ...base,
      textLength: 30,
      assistantStopReason: 'refusal',
      refusalExplanation: 'no',
      refusalCategory: 'cyber',
    });
    expect(err?.message).toBe('claude-agent: refused — no (category: cyber)');
  });

  it('surfaces a hard assistant error on an empty turn', () => {
    expect(classifyTurnError({ ...base, assistantError: 'rate_limit' })?.message).toBe(
      'claude-agent: rate_limit'
    );
  });

  it('surfaces a bad stop_reason (pause_turn) on an empty turn', () => {
    expect(classifyTurnError({ ...base, assistantStopReason: 'pause_turn' })?.message).toBe(
      'claude-agent: turn ended with stop_reason=pause_turn and no output'
    );
  });

  it('surfaces a rejected subscription quota on an empty turn', () => {
    expect(classifyTurnError({ ...base, rateLimitStatus: 'rejected' })?.message).toBe(
      'claude-agent: turn rejected (rate_limit_status=rejected)'
    );
  });

  it('surfaces a thinking-only malfunction when treatEmptyOutputAsError is on', () => {
    const err = classifyTurnError({
      ...base,
      sawThinkingBlock: true,
      outputTokens: 256,
      treatEmptyOutputAsError: true,
    });
    expect(err?.message).toBe(
      'claude-agent: turn produced only thinking and no output (256 output tokens spent)'
    );
  });

  it('does not flag a thinking-only turn when treatEmptyOutputAsError is off', () => {
    // Same shape as above but opt-in off — left to the loop / verifyHook, matching
    // how the structurally identical no-thinking empty turn is handled.
    expect(
      classifyTurnError({ ...base, sawThinkingBlock: true, outputTokens: 256 })
    ).toBeUndefined();
  });

  it('does not flag a notice-only fallback turn as empty output', () => {
    // treatFallbackAsError off → the fallback rendered as an inline notice, which
    // is real output, so an otherwise-empty turn must not be reclassified.
    expect(classifyTurnError({ ...base, sawFallback: true })).toBeUndefined();
  });

  it('still surfaces a hard error on an empty turn even with treatEmptyOutputAsError off', () => {
    // Hard-failure branches recover real signals and stay unconditional.
    expect(classifyTurnError({ ...base, assistantError: 'overloaded' })?.message).toBe(
      'claude-agent: overloaded'
    );
  });

  it('does not flag a thinking turn that called a tool (stopReason=tool_use)', () => {
    expect(
      classifyTurnError({
        ...base,
        sawThinkingBlock: true,
        sawToolUse: true,
        stopReason: 'tool_use',
      })
    ).toBeUndefined();
  });

  it('is undefined for a truncated turn that produced text (accept-the-turn convention)', () => {
    // max_tokens + partial text is not a turn error — the truthful stopReason
    // rides StreamResult instead, driving the minion abnormal-stop rewind and
    // the Truncated badge.
    expect(
      classifyTurnError({ ...base, textLength: 30, assistantStopReason: 'max_tokens' })
    ).toBeUndefined();
  });

  it('hard assistant error takes precedence over a bad stop_reason', () => {
    expect(
      classifyTurnError({
        ...base,
        assistantError: 'overloaded',
        assistantStopReason: 'max_tokens',
      })?.message
    ).toBe('claude-agent: overloaded');
  });
});

describe('mapSdkUsage', () => {
  it('splits thinking_tokens out of output_tokens (disjoint sibling convention)', () => {
    expect(
      mapSdkUsage({
        input_tokens: 10,
        output_tokens: 100,
        cache_creation_input_tokens: 3,
        cache_read_input_tokens: 4,
        output_tokens_details: { thinking_tokens: 60 },
      })
    ).toEqual({
      inputTokens: 10,
      outputTokens: 40,
      reasoningTokens: 60,
      cacheCreationTokens: 3,
      cacheReadTokens: 4,
    });
  });

  it('reports zero reasoning when output_tokens_details is absent or null', () => {
    expect(mapSdkUsage({ input_tokens: 1, output_tokens: 2 })).toMatchObject({
      outputTokens: 2,
      reasoningTokens: 0,
    });
    expect(
      mapSdkUsage({ input_tokens: 1, output_tokens: 2, output_tokens_details: null })
    ).toMatchObject({ outputTokens: 2, reasoningTokens: 0 });
  });

  it('zero-fills on undefined usage', () => {
    expect(mapSdkUsage(undefined)).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    });
  });
});

describe('parseExtraArgs', () => {
  it('returns undefined for empty or whitespace-only input', () => {
    expect(parseExtraArgs(undefined)).toBeUndefined();
    expect(parseExtraArgs('')).toBeUndefined();
    expect(parseExtraArgs('   ')).toBeUndefined();
  });

  it('parses --key value, --key=value and boolean --flag forms', () => {
    expect(parseExtraArgs('--max-turns 10 --verbose --output-format=json')).toEqual({
      'max-turns': '10',
      verbose: null,
      'output-format': 'json',
    });
  });

  it('groups quoted values with spaces', () => {
    expect(
      parseExtraArgs('--settings "/my path/settings.json" --append-system-prompt \'be nice\'')
    ).toEqual({
      settings: '/my path/settings.json',
      'append-system-prompt': 'be nice',
    });
  });

  it('keeps a quoted value starting with -- as a value, not a flag', () => {
    expect(parseExtraArgs('--msg "--literal"')).toEqual({ msg: '--literal' });
  });

  it('drops positional tokens that follow no flag', () => {
    expect(parseExtraArgs('stray --flag')).toEqual({ flag: null });
    expect(parseExtraArgs('only positional tokens')).toBeUndefined();
  });

  it('treats a trailing valueless flag as boolean', () => {
    expect(parseExtraArgs('--a 1 --b')).toEqual({ a: '1', b: null });
  });
});

describe('describeFallback', () => {
  it('names both models when known', () => {
    expect(describeFallback('claude-fable-5', 'claude-opus-4-8')).toBe(
      'claude-agent: request handled by claude-opus-4-8 instead of claude-fable-5'
    );
  });

  it('names just the target when the source is unknown', () => {
    expect(describeFallback(undefined, 'claude-opus-4-8')).toBe(
      'claude-agent: request handled by claude-opus-4-8'
    );
  });

  it('falls back to a generic statement when neither model is known', () => {
    expect(describeFallback()).toBe('claude-agent: request handled by a different model');
  });
});

describe('trimBlockJson', () => {
  it('pretty-prints small blocks in full', () => {
    expect(trimBlockJson({ type: 'x', input: { a: 1 } })).toBe(
      JSON.stringify({ type: 'x', input: { a: 1 } }, null, 2)
    );
  });

  it('caps oversized blocks and reports the overflow', () => {
    const trimmed = trimBlockJson({ payload: 'y'.repeat(5000) }, 100);
    expect(trimmed.length).toBeLessThan(150);
    expect(trimmed.startsWith('{\n  "payload"')).toBe(true);
    expect(trimmed).toMatch(/… \(\+\d+ more chars\)$/);
  });

  it('never throws on unstringifiable input', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(trimBlockJson(cyclic)).toBe('[object Object]');
    expect(trimBlockJson(undefined)).toBe('undefined');
  });
});

describe('model-delivery detection helpers', () => {
  describe('bridgedToolName', () => {
    it('strips the mcp__gremlin__ prefix', () => {
      expect(bridgedToolName('mcp__gremlin__filesystem')).toBe('filesystem');
    });

    it('returns null for non-bridged tools', () => {
      expect(bridgedToolName('WebSearch')).toBeNull();
      expect(bridgedToolName('mcp__other__filesystem')).toBeNull();
    });
  });

  describe('toolInputKey', () => {
    it('is stable for equal inputs and distinct for different ones', () => {
      expect(toolInputKey({ a: 1, b: 2 })).toBe(toolInputKey({ a: 1, b: 2 }));
      expect(toolInputKey({ a: 1 })).not.toBe(toolInputKey({ a: 2 }));
    });

    it('handles undefined/null without throwing', () => {
      expect(toolInputKey(undefined)).toBe('null');
      expect(toolInputKey(null)).toBe('null');
    });
  });

  describe('extractToolResponseText', () => {
    it('returns a bare string as-is', () => {
      expect(extractToolResponseText('hello')).toBe('hello');
    });

    it('joins text from an MCP CallToolResult content array', () => {
      expect(
        extractToolResponseText({
          content: [
            { type: 'text', text: 'foo' },
            { type: 'text', text: 'bar' },
          ],
        })
      ).toBe('foobar');
    });

    it('reads a string content field', () => {
      expect(extractToolResponseText({ content: 'baz' })).toBe('baz');
    });

    it('falls back to JSON for unrecognized shapes', () => {
      expect(extractToolResponseText({ other: 1 })).toBe('{"other":1}');
    });
  });

  describe('detectTruncation', () => {
    it('flags a strictly shorter received payload as truncated', () => {
      expect(detectTruncation('full result', 'full')).toEqual({
        status: 'truncated',
        detail: 'model received 4 of 11 chars',
      });
    });

    it('returns null when the payloads match', () => {
      expect(detectTruncation('same', 'same')).toBeNull();
    });

    it('returns null when received is longer (not a truncation)', () => {
      expect(detectTruncation('short', 'short plus more')).toBeNull();
    });
  });
});

describe('resume resolution (session JSONL verification)', () => {
  const makeJsonlDir = () => fs.mkdtempSync(nodePath.join(os.tmpdir(), 'ca-jsonl-'));
  /** One JSONL line per uuid, with a parentUuid chain like real session files. */
  const writeSession = (dir: string, sessionId: string, uuids: string[], extra = '') =>
    fs.writeFileSync(
      nodePath.join(dir, `${sessionId}.jsonl`),
      uuids.map(u => JSON.stringify({ uuid: u, parentUuid: `parent-of-${u}` })).join('\n') + extra
    );
  const makeClient = (dir: string, optsSink: { value?: unknown }) =>
    new ClaudeAgentClient(makeDeps(), {
      query: makeFakeQuery({ text: 'x' }, optsSink) as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'fresh-uuid',
      sessionJsonlDir: () => dir,
    });
  const assistantMessage = (uuid: string, sessionId?: string): Message<unknown> =>
    ({
      id: `m-${uuid}`,
      role: 'assistant',
      content: { type: 'text', content: 'x' },
      timestamp: new Date(),
      metadata: {
        claudeAgentMessageUuid: uuid,
        ...(sessionId ? { claudeAgentSessionId: sessionId } : {}),
      },
    }) as unknown as Message<unknown>;
  const sdkOpts = (sink: { value?: unknown }) => sink.value as Record<string, unknown>;

  it('passes the target through when the stated session contains the anchor', async () => {
    const dir = makeJsonlDir();
    writeSession(dir, 'sess-cur', ['uuid-anchor']);
    const optsSink: { value?: unknown } = {};
    await consume(makeClient(dir, optsSink), [userMessage('go')], makeApiDef(), {
      claudeAgentSessionId: 'sess-cur',
      claudeAgentResumeAt: 'uuid-anchor',
    });
    expect(sdkOpts(optsSink).resume).toBe('sess-cur');
    expect(sdkOpts(optsSink).resumeSessionAt).toBe('uuid-anchor');
    // The anchor truncates on its own; nothing here is shared, so no branch.
    expect(sdkOpts(optsSink).forkSession).toBeUndefined();
  });

  it('anchors a plain continuation at the stored tip without forking', async () => {
    const dir = makeJsonlDir();
    writeSession(dir, 'sess-cur', ['uuid-older', 'uuid-tip']);
    const optsSink: { value?: unknown } = {};
    await consume(
      makeClient(dir, optsSink),
      [
        assistantMessage('uuid-older', 'sess-cur'),
        assistantMessage('uuid-tip', 'sess-cur'),
        userMessage('go'),
      ],
      makeApiDef(),
      { claudeAgentSessionId: 'sess-cur' }
    );
    // Anchoring every send is what lets an ordinary rollback rewind in place:
    // the file may hold a dead branch, and a bare `resume` would leave the CLI
    // to pick a path through it.
    expect(sdkOpts(optsSink).resume).toBe('sess-cur');
    expect(sdkOpts(optsSink).resumeSessionAt).toBe('uuid-tip');
    expect(sdkOpts(optsSink).forkSession).toBeUndefined();
  });

  it('omits a synthesized tip the stated session file does not hold', async () => {
    const dir = makeJsonlDir();
    writeSession(dir, 'sess-cur', ['uuid-older']);
    const optsSink: { value?: unknown } = {};
    await consume(
      makeClient(dir, optsSink),
      [assistantMessage('uuid-tip', 'sess-cur'), userMessage('go')],
      makeApiDef(),
      { claudeAgentSessionId: 'sess-cur' }
    );
    // Dropped rather than resolved: feeding an unverified anchor into the
    // ladder would scan and possibly repoint a chat that verifies in one
    // `existsSync`. So the send falls back to the anchorless path.
    expect(sdkOpts(optsSink).resume).toBe('sess-cur');
    expect(sdkOpts(optsSink).resumeSessionAt).toBeUndefined();
    expect(sdkOpts(optsSink).forkSession).toBeUndefined();
  });

  it('honours the engine flag for a rewind into a shared session', async () => {
    const dir = makeJsonlDir();
    writeSession(dir, 'sess-shared', ['uuid-anchor']);
    const optsSink: { value?: unknown } = {};
    await consume(makeClient(dir, optsSink), [userMessage('go')], makeApiDef(), {
      claudeAgentSessionId: 'sess-shared',
      claudeAgentResumeAt: 'uuid-anchor',
      claudeAgentForkSession: true,
    });
    expect(sdkOpts(optsSink).resume).toBe('sess-shared');
    expect(sdkOpts(optsSink).resumeSessionAt).toBe('uuid-anchor');
    expect(sdkOpts(optsSink).forkSession).toBe(true);
  });

  // A repoint forks on its own, with no engine flag: the resolver landed us in
  // a session the row never named, which may well be another record's.
  it('repoints resume to the session file that owns the anchor', async () => {
    const dir = makeJsonlDir();
    writeSession(dir, 'sess-cur', ['uuid-unrelated']);
    writeSession(dir, 'sess-old', ['uuid-anchor']);
    const optsSink: { value?: unknown } = {};
    await consume(makeClient(dir, optsSink), [userMessage('go')], makeApiDef(), {
      claudeAgentSessionId: 'sess-cur',
      claudeAgentResumeAt: 'uuid-anchor',
    });
    expect(sdkOpts(optsSink).resume).toBe('sess-old');
    expect(sdkOpts(optsSink).resumeSessionAt).toBe('uuid-anchor');
    expect(sdkOpts(optsSink).forkSession).toBe(true);
  });

  it('ignores parentUuid references when matching the anchor', async () => {
    const dir = makeJsonlDir();
    // sess-cur only references the anchor as a parentUuid — not a real entry.
    fs.writeFileSync(
      nodePath.join(dir, 'sess-cur.jsonl'),
      JSON.stringify({ uuid: 'uuid-other', parentUuid: 'uuid-anchor' })
    );
    const optsSink: { value?: unknown } = {};
    await consume(makeClient(dir, optsSink), [userMessage('go')], makeApiDef(), {
      claudeAgentSessionId: 'sess-cur',
      claudeAgentResumeAt: 'uuid-anchor',
    });
    // Anchor not recoverable anywhere → plain resume of the existing session.
    expect(sdkOpts(optsSink).resume).toBe('sess-cur');
    expect(sdkOpts(optsSink).resumeSessionAt).toBeUndefined();
    expect(sdkOpts(optsSink).forkSession).toBeUndefined();
  });

  it('downgrades to an earlier stored anchor when the requested one is gone', async () => {
    const dir = makeJsonlDir();
    writeSession(dir, 'sess-cur', ['uuid-unrelated']);
    writeSession(dir, 'sess-old', ['uuid-early']);
    const optsSink: { value?: unknown } = {};
    await consume(
      makeClient(dir, optsSink),
      [assistantMessage('uuid-early', 'sess-old'), userMessage('go')],
      makeApiDef(),
      { claudeAgentSessionId: 'sess-cur', claudeAgentResumeAt: 'uuid-lost' }
    );
    expect(sdkOpts(optsSink).resume).toBe('sess-old');
    expect(sdkOpts(optsSink).resumeSessionAt).toBe('uuid-early');
    expect(sdkOpts(optsSink).forkSession).toBe(true);
  });

  it('degrades to a fresh session when nothing is recoverable', async () => {
    const dir = makeJsonlDir(); // exists, but holds no session files
    const optsSink: { value?: unknown } = {};
    await consume(makeClient(dir, optsSink), [userMessage('go')], makeApiDef(), {
      claudeAgentSessionId: 'sess-gone',
      claudeAgentResumeAt: 'uuid-lost',
    });
    expect(sdkOpts(optsSink).sessionId).toBe('fresh-uuid');
    expect(sdkOpts(optsSink).resume).toBeUndefined();
    expect(sdkOpts(optsSink).resumeSessionAt).toBeUndefined();
  });

  it('recovers a plain resume whose session file is missing via message anchors', async () => {
    const dir = makeJsonlDir();
    writeSession(dir, 'sess-old', ['uuid-a']);
    const optsSink: { value?: unknown } = {};
    await consume(
      makeClient(dir, optsSink),
      [assistantMessage('uuid-a', 'sess-old'), userMessage('go')],
      makeApiDef(),
      { claudeAgentSessionId: 'sess-gone' }
    );
    expect(sdkOpts(optsSink).resume).toBe('sess-old');
    expect(sdkOpts(optsSink).resumeSessionAt).toBe('uuid-a');
    expect(sdkOpts(optsSink).forkSession).toBe(true);
  });

  // --- Bridge to the in-memory lifecycle matrix ----------------------------
  // `src/shared/engine/__tests__/claudeAgentSessionLifecycle.test.ts` drives
  // every clone/rollback ordering against an in-memory model of these semantics,
  // which is why the matrix does not re-exercise the fs ladder. These two
  // cases pin the join: they show what an unmutated ancestor buys a cloned
  // chat, in the layer that actually reads the files.

  it('a cloned chat resumes its protected ancestor directly — no scan, no downgrade', async () => {
    const dir = makeJsonlDir();
    // The shared ancestor, retained because it is in the clone's protect list.
    writeSession(dir, 'sess-ancestor', ['uuid-early', 'uuid-anchor']);
    // The minion's post-rollback fork, which truncated at uuid-early.
    writeSession(dir, 'sess-minion-fork', ['uuid-early']);
    const optsSink: { value?: unknown } = {};

    await consume(
      makeClient(dir, optsSink),
      [assistantMessage('uuid-early', 'sess-ancestor'), userMessage('go')],
      makeApiDef(),
      {
        claudeAgentSessionId: 'sess-ancestor',
        claudeAgentResumeAt: 'uuid-anchor',
        // `shouldForkSession` said yes: the ancestor is in the protect list.
        claudeAgentForkSession: true,
      }
    );

    expect(sdkOpts(optsSink).resume).toBe('sess-ancestor');
    expect(sdkOpts(optsSink).resumeSessionAt).toBe('uuid-anchor');
    expect(sdkOpts(optsSink).forkSession).toBe(true);
  });

  it('the same history with the ancestor gone silently downgrades the clone’s anchor', async () => {
    const dir = makeJsonlDir();
    // Identical setup, except the shared ancestor is missing — what a minion's
    // rewind would do to it if the fork rule let it truncate in place.
    writeSession(dir, 'sess-minion-fork', ['uuid-early']);
    const optsSink: { value?: unknown } = {};

    await consume(
      makeClient(dir, optsSink),
      [assistantMessage('uuid-early', 'sess-minion-fork'), userMessage('go')],
      makeApiDef(),
      { claudeAgentSessionId: 'sess-ancestor', claudeAgentResumeAt: 'uuid-anchor' }
    );

    // No error, no warning — the turn just resumes from an earlier point, and
    // everything the user can still see between uuid-early and uuid-anchor is
    // missing from the model's context. That silence is why a rewind into a
    // shared session must branch instead of truncating.
    expect(sdkOpts(optsSink).resume).toBe('sess-minion-fork');
    expect(sdkOpts(optsSink).resumeSessionAt).toBe('uuid-early');
    expect(sdkOpts(optsSink).forkSession).toBe(true);
  });

  it('leaves the target untouched when the projects dir does not exist', async () => {
    const optsSink: { value?: unknown } = {};
    await consume(
      makeClient('/nonexistent-claude-jsonl-dir', optsSink),
      [userMessage('go')],
      makeApiDef(),
      { claudeAgentSessionId: 'sess-cur', claudeAgentResumeAt: 'uuid-anchor' }
    );
    expect(sdkOpts(optsSink).resume).toBe('sess-cur');
    expect(sdkOpts(optsSink).resumeSessionAt).toBe('uuid-anchor');
  });
});

describe('inspectProviderMessage', () => {
  const makeJsonlDir = () => fs.mkdtempSync(nodePath.join(os.tmpdir(), 'ca-inspect-'));
  const makeClient = (dir: string) =>
    new ClaudeAgentClient(makeDeps(), {
      query: vi.fn() as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'u',
      sessionJsonlDir: () => dir,
    });

  it('returns the entry from the stated session', async () => {
    const dir = makeJsonlDir();
    const entry = JSON.stringify({ uuid: 'uuid-a', message: { role: 'assistant' } });
    fs.writeFileSync(nodePath.join(dir, 'sess-1.jsonl'), `${entry}\n`);
    await expect(makeClient(dir).inspectProviderMessage('sess-1', 'uuid-a')).resolves.toEqual({
      entry,
      sessionId: 'sess-1',
      foundVia: 'stated',
    });
  });

  it('scans other sessions when the stated one lacks the uuid', async () => {
    const dir = makeJsonlDir();
    const entry = JSON.stringify({ uuid: 'uuid-a' });
    fs.writeFileSync(nodePath.join(dir, 'sess-1.jsonl'), JSON.stringify({ uuid: 'uuid-b' }));
    fs.writeFileSync(nodePath.join(dir, 'sess-2.jsonl'), entry);
    await expect(makeClient(dir).inspectProviderMessage('sess-1', 'uuid-a')).resolves.toEqual({
      entry,
      sessionId: 'sess-2',
      foundVia: 'scan',
    });
  });

  it('scans without a stated session (legacy unstamped messages)', async () => {
    const dir = makeJsonlDir();
    const entry = JSON.stringify({ uuid: 'uuid-a' });
    fs.writeFileSync(nodePath.join(dir, 'sess-2.jsonl'), entry);
    await expect(makeClient(dir).inspectProviderMessage(undefined, 'uuid-a')).resolves.toEqual({
      entry,
      sessionId: 'sess-2',
      foundVia: 'scan',
    });
  });

  it('returns undefined when no session file contains the uuid', async () => {
    const dir = makeJsonlDir();
    await expect(
      makeClient(dir).inspectProviderMessage('sess-1', 'uuid-a')
    ).resolves.toBeUndefined();
  });
});

describe('ClaudeAgentClient stream-input mid-loop steering', () => {
  interface MockQueueBridge {
    bridge: import('../../shared/services/api/baseClient').MidLoopQueueBridge;
    enqueue: (
      content: string,
      attachments?: import('../../shared/protocol/types').MessageAttachment[]
    ) => void;
    peek: () => import('../../shared/protocol/types').QueuedMessageItem[];
    listenerCount: () => number;
  }

  function makeQueueBridge(): MockQueueBridge {
    let items: import('../../shared/protocol/types').QueuedMessageItem[] = [];
    const listeners = new Set<() => void>();
    let seq = 0;
    return {
      bridge: {
        drainAll: () => {
          const drained = items.slice();
          items = [];
          return drained;
        },
        requeueFront: restored => {
          items.unshift(...restored);
        },
        subscribe: fn => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      },
      enqueue: (content, attachments) => {
        items.push({
          id: `qmsg_${++seq}`,
          content,
          ...(attachments ? { attachments } : {}),
          createdAt: seq * 1000,
        });
        for (const fn of Array.from(listeners)) fn();
      },
      peek: () => items.slice(),
      listenerCount: () => listeners.size,
    };
  }

  /** Deferred promise helper for step-by-step mock SDK orchestration. */
  function deferred<T = void>() {
    let resolve!: (val: T) => void;
    const promise = new Promise<T>(r => {
      resolve = r;
    });
    return { promise, resolve };
  }

  it('flushes queued items only while a tool is active, emits mid_loop_user_consumed on command_lifecycle started, and leaves post-tool items untouched', async () => {
    const q = makeQueueBridge();
    const receivedInputs: Array<Record<string, unknown>> = [];
    const steerArrived = deferred<Record<string, unknown>>();
    const inputClosed = deferred<void>();
    const toolGate = deferred<void>();

    const fakeQuery = vi.fn((params: { prompt: unknown }) => {
      const prompt = params.prompt as AsyncIterable<Record<string, unknown>>;
      // Pump stdin concurrently just like the real SDK's streamInput transport.
      void (async () => {
        for await (const msg of prompt) {
          receivedInputs.push(msg);
          if (receivedInputs.length === 2) {
            steerArrived.resolve(msg);
          }
        }
        inputClosed.resolve();
      })();

      return (async function* () {
        yield { type: 'system' as const, subtype: 'init' as const, session_id: 'sess-steer' };

        // Start a tool call (activeToolUseIds becomes {'tu_1'}).
        yield {
          type: 'assistant' as const,
          uuid: 'asst-1',
          session_id: 'sess-steer',
          message: {
            content: [
              { type: 'text', text: 'Running tool...' },
              { type: 'tool_use', id: 'tu_1', name: 'mcp__gremlin__memory', input: { path: '/' } },
            ],
          },
        };

        // Enqueue while tool is active — client should flush immediately with priority: 'next'.
        q.enqueue('Switch to TypeScript', [
          {
            id: 'att_1',
            type: 'image',
            mimeType: 'image/png',
            data: 'iVBORw0KGgo=',
            filename: 'spec.png',
            size: 8,
          },
        ]);
        const steerMsg = await steerArrived.promise;
        const steerUuid = steerMsg.uuid as string;

        // Tool finishes -> activeToolUseIds empties.
        yield {
          type: 'user' as const,
          session_id: 'sess-steer',
          parent_tool_use_id: null,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }],
          },
        };

        // CLI accepts and folds the steer -> command_lifecycle: started.
        yield {
          type: 'command_lifecycle',
          command_uuid: steerUuid,
          state: 'queued',
        };
        yield {
          type: 'command_lifecycle',
          command_uuid: steerUuid,
          state: 'started',
        };

        // Enqueue a late message while Claude generates final text (no active tools!).
        // Must NOT be flushed into stdin; must remain in queue for post-loop auto-drain.
        q.enqueue('After-reply follow-up');
        await toolGate.promise;

        yield {
          type: 'assistant' as const,
          uuid: 'asst-2',
          session_id: 'sess-steer',
          message: {
            content: [{ type: 'text', text: 'Switched to TypeScript!' }],
          },
        };
        yield {
          type: 'result' as const,
          subtype: 'success' as const,
          stop_reason: 'end_turn',
          usage: { input_tokens: 20, output_tokens: 10 },
        };
      })() as never;
    });

    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'sess-steer',
    });

    toolGate.resolve();
    const chunks: StreamChunk[] = [];
    const gen = client.sendMessageStream(
      [userMessage('Initial prompt')],
      'claude-opus-4-6',
      makeApiDef(),
      { signal: new AbortController().signal, midLoopQueue: q.bridge }
    );
    let step = await gen.next();
    while (!step.done) {
      chunks.push(step.value);
      step = await gen.next();
    }
    await inputClosed.promise;

    // Initial prompt + 1 mid-loop steer pushed to stdin (late message was NOT pushed).
    expect(receivedInputs).toHaveLength(2);
    expect(typeof receivedInputs[0].uuid).toBe('string');
    expect(receivedInputs[1]).toMatchObject({
      type: 'user',
      priority: 'next',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [
          expect.objectContaining({ type: 'image' }),
          { type: 'text', text: 'Switch to TypeScript' },
        ],
      },
    });

    // mid_loop_user_consumed emitted when command_lifecycle started arrived.
    const consumed = chunks.filter(
      (c): c is Extract<StreamChunk, { type: 'mid_loop_user_consumed' }> =>
        c.type === 'mid_loop_user_consumed'
    );
    expect(consumed).toHaveLength(1);
    expect(consumed[0].items.map(i => i.content)).toEqual(['Switch to TypeScript']);

    // Late message stayed cleanly in the queue and listener unsubscribed on close.
    expect(q.peek().map(i => i.content)).toEqual(['After-reply follow-up']);
    expect(q.listenerCount()).toBe(0);
  });

  it('requeues unconsumed in-flight steers in chronological order when the turn aborts before command_lifecycle started', async () => {
    const q = makeQueueBridge();
    const receivedInputs: Array<Record<string, unknown>> = [];
    const secondSteerPushed = deferred<void>();
    const abortCtrl = new AbortController();

    const fakeQuery = vi.fn((params: { prompt: unknown }) => {
      const prompt = params.prompt as AsyncIterable<Record<string, unknown>>;
      void (async () => {
        for await (const msg of prompt) {
          receivedInputs.push(msg);
          if (receivedInputs.length === 3) {
            secondSteerPushed.resolve();
          }
        }
      })();

      return (async function* () {
        yield { type: 'system' as const, subtype: 'init' as const, session_id: 'sess-abort' };
        // Start a tool via partial stream content_block_start.
        yield {
          type: 'stream_event' as const,
          uuid: 'se-1',
          event: {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'tool_use',
              id: 'tu_abort',
              name: 'mcp__gremlin__memory',
              input: {},
            },
          },
        };
        q.enqueue('Steer batch 1');
        q.enqueue('Steer batch 2');
        await secondSteerPushed.promise;

        // Abort before any command_lifecycle: started fires; also add a 3rd item later.
        abortCtrl.abort();
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      })() as never;
    });

    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'sess-abort',
    });

    const gen = client.sendMessageStream([userMessage('Go')], 'claude-opus-4-6', makeApiDef(), {
      signal: abortCtrl.signal,
      midLoopQueue: q.bridge,
    });
    await expect(
      (async () => {
        let s = await gen.next();
        while (!s.done) s = await gen.next();
      })()
    ).rejects.toThrow(/aborted/);

    // Both unconsumed pushes were restored in original chronological order.
    expect(q.peek().map(i => i.content)).toEqual(['Steer batch 1', 'Steer batch 2']);
    expect(q.listenerCount()).toBe(0);
  });

  it('keeps one-shot prompt and never subscribes to midLoopQueue when midLoopUserMessageMode is not-supported', async () => {
    const q = makeQueueBridge();
    q.enqueue('Queued before turn');
    const promptSink: { value?: unknown } = {};
    const fakeQuery = makeFakeQuery({ text: 'Done' }, {}, promptSink);

    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'sess-optout',
    });

    const gen = client.sendMessageStream(
      [userMessage('Plain prompt')],
      'claude-opus-4-6',
      makeApiDef({ advancedSettings: { midLoopUserMessageMode: 'not-supported' } }),
      { signal: new AbortController().signal, midLoopQueue: q.bridge }
    );
    let step = await gen.next();
    while (!step.done) step = await gen.next();

    // Plain string prompt (one-shot) — NOT an AsyncMessageQueue.
    expect(promptSink.value).toBe('Plain prompt');
    expect(q.peek().map(i => i.content)).toEqual(['Queued before turn']);
    expect(q.listenerCount()).toBe(0);
  });

  it('flushes pre-queued items when a tool starts and accepts nested system:command_lifecycle frames', async () => {
    const q = makeQueueBridge();
    // Queued BEFORE any tool starts — must NOT flush during initial thinking, only once tool_use starts.
    q.enqueue('Pre-queued A');
    q.enqueue('Pre-queued B');
    const receivedInputs: Array<Record<string, unknown>> = [];
    const steerArrived = deferred<Record<string, unknown>>();
    const inputClosed = deferred<void>();

    const fakeQuery = vi.fn((params: { prompt: unknown }) => {
      const prompt = params.prompt as AsyncIterable<Record<string, unknown>>;
      void (async () => {
        for await (const msg of prompt) {
          receivedInputs.push(msg);
          if (receivedInputs.length === 2) steerArrived.resolve(msg);
        }
        inputClosed.resolve();
      })();

      return (async function* () {
        yield { type: 'system' as const, subtype: 'init' as const, session_id: 'sess-preq' };
        // Thinking only — still no active tool, so pre-queued items stay in queue.
        yield {
          type: 'assistant' as const,
          uuid: 'asst-think',
          session_id: 'sess-preq',
          message: { content: [{ type: 'thinking', thinking: 'hmm' }] },
        };
        expect(q.peek()).toHaveLength(2);

        // Tool call starts -> immediate flush of both pre-queued items coalesced into one steer.
        yield {
          type: 'assistant' as const,
          uuid: 'asst-tool',
          session_id: 'sess-preq',
          message: {
            content: [{ type: 'tool_use', id: 'tu_pre', name: 'mcp__gremlin__memory', input: {} }],
          },
        };
        const steerMsg = await steerArrived.promise;
        yield {
          type: 'user' as const,
          session_id: 'sess-preq',
          parent_tool_use_id: null,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tu_pre', content: 'done' }],
          },
        };
        yield {
          type: 'system',
          subtype: 'command_lifecycle',
          command_uuid: steerMsg.uuid,
          state: 'started',
        };
        yield {
          type: 'assistant' as const,
          uuid: 'asst-final',
          session_id: 'sess-preq',
          message: { content: [{ type: 'text', text: 'Handled both!' }] },
        };
        yield {
          type: 'result' as const,
          subtype: 'success' as const,
          stop_reason: 'end_turn',
          usage: { input_tokens: 15, output_tokens: 5 },
        };
      })() as never;
    });

    const client = new ClaudeAgentClient(makeDeps(), {
      query: fakeQuery as never,
      sessionDir: () => '/tmp',
      generateSessionId: () => 'sess-preq',
    });

    const chunks: StreamChunk[] = [];
    const gen = client.sendMessageStream([userMessage('Start')], 'claude-opus-4-6', makeApiDef(), {
      signal: new AbortController().signal,
      midLoopQueue: q.bridge,
    });
    let step = await gen.next();
    while (!step.done) {
      chunks.push(step.value);
      step = await gen.next();
    }
    await inputClosed.promise;

    expect(receivedInputs).toHaveLength(2);
    expect(receivedInputs[1]).toMatchObject({
      priority: 'next',
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'Pre-queued A\n\nPre-queued B' }],
      },
    });
    const consumed = chunks.filter(
      (c): c is Extract<StreamChunk, { type: 'mid_loop_user_consumed' }> =>
        c.type === 'mid_loop_user_consumed'
    );
    expect(consumed).toHaveLength(1);
    expect(consumed[0].items.map(i => i.content)).toEqual(['Pre-queued A', 'Pre-queued B']);
    expect(q.peek()).toEqual([]);
  });
});
