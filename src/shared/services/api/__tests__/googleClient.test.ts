import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { Part, GenerateContentResponse } from '@google/genai';
import type { APIDefinition, ClientSideTool } from '../../../protocol/types';
import { ClientSideToolRegistry } from '../../tools/clientSideTools';
import {
  buildGoogleClientOptions,
  GOOGLE_API_VERSION,
  GoogleClient,
  resolveThinkingLevel,
  resolveThinkingOff,
} from '../googleClient';
import { ThinkingLevel } from '@google/genai';

// Mock the SDK so discoverModels' pager can be driven deterministically. Only
// GoogleGenAI is replaced; everything else (ThinkingLevel, types) stays real.
const { mockModelsList, mockGenerateContentStream } = vi.hoisted(() => ({
  mockModelsList: vi.fn(),
  mockGenerateContentStream: vi.fn(),
}));
vi.mock('@google/genai', async importOriginal => {
  const actual = await importOriginal<typeof import('@google/genai')>();
  return {
    ...actual,
    GoogleGenAI: class {
      models = { list: mockModelsList, generateContentStream: mockGenerateContentStream };
    },
  };
});
import {
  createMapperState,
  mapGoogleChunkToStreamChunks,
  mapGoogleFinishReason,
  extractTextFromParts,
  extractThinkingFromParts,
} from '../googleStreamMapper';
import { stubApiDeps } from './testStubs';

// === Stream Mapper Tests ===

describe('googleStreamMapper', () => {
  describe('mapGoogleChunkToStreamChunks', () => {
    it('maps a text-only chunk', () => {
      const chunk = {
        candidates: [
          {
            content: { parts: [{ text: 'Hello world' }] },
          },
        ],
      } as GenerateContentResponse;

      const { chunks, state } = mapGoogleChunkToStreamChunks(chunk, createMapperState());

      expect(chunks).toEqual([
        { type: 'content.start' },
        { type: 'content', content: 'Hello world' },
      ]);
      expect(state.currentPartType).toBe('text');
    });

    it('maps a thinking chunk', () => {
      const chunk = {
        candidates: [
          {
            content: { parts: [{ text: 'Let me think...', thought: true }] },
          },
        ],
      } as GenerateContentResponse;

      const { chunks, state } = mapGoogleChunkToStreamChunks(chunk, createMapperState());

      expect(chunks).toEqual([
        { type: 'thinking.start' },
        { type: 'thinking', content: 'Let me think...' },
      ]);
      expect(state.currentPartType).toBe('thinking');
    });

    it('transitions from thinking to text', () => {
      const thinkingState = { ...createMapperState(), currentPartType: 'thinking' as const };

      const chunk = {
        candidates: [
          {
            content: { parts: [{ text: 'The answer is 42' }] },
          },
        ],
      } as GenerateContentResponse;

      const { chunks } = mapGoogleChunkToStreamChunks(chunk, thinkingState);

      expect(chunks).toEqual([
        { type: 'thinking.end' },
        { type: 'content.start' },
        { type: 'content', content: 'The answer is 42' },
      ]);
    });

    it('transitions from text to thinking', () => {
      const textState = { ...createMapperState(), currentPartType: 'text' as const };

      const chunk = {
        candidates: [
          {
            content: { parts: [{ text: 'Hmm...', thought: true }] },
          },
        ],
      } as GenerateContentResponse;

      const { chunks } = mapGoogleChunkToStreamChunks(chunk, textState);

      expect(chunks).toEqual([
        { type: 'content.end' },
        { type: 'thinking.start' },
        { type: 'thinking', content: 'Hmm...' },
      ]);
    });

    it('maps a function call part with separate id and name', () => {
      const chunk = {
        candidates: [
          {
            content: {
              parts: [
                {
                  functionCall: {
                    name: 'get_weather',
                    id: 'fc_001',
                    args: { city: 'Tokyo' },
                  },
                },
              ],
            },
          },
        ],
      } as unknown as GenerateContentResponse;

      const { chunks } = mapGoogleChunkToStreamChunks(chunk, createMapperState());

      expect(chunks).toEqual([
        {
          type: 'tool_use',
          id: 'fc_001',
          name: 'get_weather',
          input: { city: 'Tokyo' },
        },
      ]);
    });

    it('closes text block before function call', () => {
      const textState = { ...createMapperState(), currentPartType: 'text' as const };

      const chunk = {
        candidates: [
          {
            content: {
              parts: [{ functionCall: { name: 'search', id: 'fc_002', args: { q: 'test' } } }],
            },
          },
        ],
      } as unknown as GenerateContentResponse;

      const { chunks } = mapGoogleChunkToStreamChunks(chunk, textState);

      expect(chunks[0]).toEqual({ type: 'content.end' });
      expect(chunks[1]).toMatchObject({ type: 'tool_use', name: 'search' });
    });

    it('maps usage metadata', () => {
      const chunk = {
        usageMetadata: {
          promptTokenCount: 100,
          candidatesTokenCount: 50,
          thoughtsTokenCount: 20,
        },
      } as GenerateContentResponse;

      const { chunks, state } = mapGoogleChunkToStreamChunks(chunk, createMapperState());

      expect(chunks).toEqual([
        {
          type: 'token_usage',
          inputTokens: 100,
          outputTokens: 50,
          reasoningTokens: 20,
        },
      ]);
      expect(state.inputTokens).toBe(100);
      expect(state.outputTokens).toBe(50);
      expect(state.thoughtsTokens).toBe(20);
    });

    it('maps grounding metadata with web search queries', () => {
      const chunk = {
        candidates: [
          {
            groundingMetadata: {
              webSearchQueries: ['weather in Tokyo'],
              groundingChunks: [{ web: { title: 'Weather.com', uri: 'https://weather.com' } }],
            },
          },
        ],
      } as unknown as GenerateContentResponse;

      const { chunks } = mapGoogleChunkToStreamChunks(chunk, createMapperState());

      // Should have web_search.start, web_search (query), and web_search.result
      const searchStart = chunks.find(c => c.type === 'web_search.start');
      const searchQuery = chunks.find(c => c.type === 'web_search');
      const searchResult = chunks.find(c => c.type === 'web_search.result');

      expect(searchStart).toBeDefined();
      expect(searchQuery).toMatchObject({ type: 'web_search', query: 'weather in Tokyo' });
      expect(searchResult).toMatchObject({
        type: 'web_search.result',
        title: 'Weather.com',
        url: 'https://weather.com',
      });
    });

    it('gives each grounding query its own id and attaches the sources to the last one', () => {
      const chunk = {
        candidates: [
          {
            groundingMetadata: {
              webSearchQueries: ['vancouver weather tomorrow', 'vancouver weather nov 29'],
              groundingChunks: [
                { web: { title: 'weather.gc.ca', uri: 'https://a.example' } },
                { web: { title: 'ctvnews.ca', uri: 'https://b.example' } },
              ],
            },
          },
        ],
      } as unknown as GenerateContentResponse;

      const { chunks } = mapGoogleChunkToStreamChunks(chunk, createMapperState());

      expect(chunks).toEqual([
        { type: 'web_search.start', id: 'gs_0' },
        { type: 'web_search', id: 'gs_0', query: 'vancouver weather tomorrow' },
        { type: 'web_search.start', id: 'gs_1' },
        { type: 'web_search', id: 'gs_1', query: 'vancouver weather nov 29' },
        {
          type: 'web_search.result',
          tool_use_id: 'gs_1',
          title: 'weather.gc.ca',
          url: 'https://a.example',
        },
        {
          type: 'web_search.result',
          tool_use_id: 'gs_1',
          title: 'ctvnews.ca',
          url: 'https://b.example',
        },
      ]);
    });

    it('emits only the new part of grounding metadata that repeats across chunks', () => {
      const withGrounding = (queries: string[], uris: string[]) =>
        ({
          candidates: [
            {
              groundingMetadata: {
                webSearchQueries: queries,
                groundingChunks: uris.map(uri => ({ web: { title: uri, uri } })),
              },
            },
          ],
        }) as unknown as GenerateContentResponse;

      const first = mapGoogleChunkToStreamChunks(
        withGrounding(['q1'], ['u1']),
        createMapperState()
      );
      const second = mapGoogleChunkToStreamChunks(
        withGrounding(['q1', 'q2'], ['u1', 'u2']),
        first.state
      );

      expect(second.chunks).toEqual([
        { type: 'web_search.start', id: 'gs_1' },
        { type: 'web_search', id: 'gs_1', query: 'q2' },
        { type: 'web_search.result', tool_use_id: 'gs_1', title: 'u2', url: 'u2' },
      ]);
    });

    it('renders server-side search toolCall parts as they arrive', () => {
      const thinking = {
        candidates: [{ content: { parts: [{ text: 'planning', thought: true }] } }],
      } as unknown as GenerateContentResponse;
      const search = {
        candidates: [
          {
            content: {
              parts: [
                {
                  thoughtSignature: 'sig',
                  toolCall: {
                    toolType: 'GOOGLE_SEARCH_WEB',
                    args: { queries: ['q1', 'q2'] },
                    id: 'call_1',
                  },
                },
              ],
            },
          },
        ],
      } as unknown as GenerateContentResponse;
      const finish = {
        candidates: [
          {
            finishReason: 'STOP',
            content: { parts: [{ text: 'answer' }] },
            groundingMetadata: {
              webSearchQueries: ['q2', 'q1'],
              groundingChunks: [{ web: { title: 'site', uri: 'https://site.example' } }],
            },
          },
        ],
      } as unknown as GenerateContentResponse;

      const afterThinking = mapGoogleChunkToStreamChunks(thinking, createMapperState());
      const afterSearch = mapGoogleChunkToStreamChunks(search, afterThinking.state);
      const afterFinish = mapGoogleChunkToStreamChunks(finish, afterSearch.state);

      expect(afterSearch.chunks).toEqual([
        { type: 'thinking.end' },
        { type: 'web_search.start', id: 'gs_0' },
        { type: 'web_search', id: 'gs_0', query: 'q1' },
        { type: 'web_search.start', id: 'gs_1' },
        { type: 'web_search', id: 'gs_1', query: 'q2' },
      ]);
      // The grounding queries repeat the toolCall ones, so only the sources are new.
      expect(afterFinish.chunks).toEqual([
        { type: 'content.start' },
        { type: 'content', content: 'answer' },
        {
          type: 'web_search.result',
          tool_use_id: 'gs_1',
          title: 'site',
          url: 'https://site.example',
        },
        { type: 'content.end' },
      ]);
    });

    it('switches block type between two parts of one chunk', () => {
      const chunk = {
        candidates: [
          { content: { parts: [{ text: 'thought', thought: true }, { text: 'answer' }] } },
        ],
      } as unknown as GenerateContentResponse;

      const { chunks } = mapGoogleChunkToStreamChunks(chunk, createMapperState());

      expect(chunks.map(c => c.type)).toEqual([
        'thinking.start',
        'thinking',
        'thinking.end',
        'content.start',
        'content',
      ]);
    });

    it('closes blocks on STOP finish reason', () => {
      const textState = { ...createMapperState(), currentPartType: 'text' as const };

      const chunk = {
        candidates: [
          {
            finishReason: 'STOP',
            content: { parts: [] },
          },
        ],
      } as unknown as GenerateContentResponse;

      const { chunks, state } = mapGoogleChunkToStreamChunks(chunk, textState);

      expect(chunks).toContainEqual({ type: 'content.end' });
      expect(state.currentPartType).toBeNull();
    });
  });

  describe('mapGoogleFinishReason', () => {
    it('maps STOP to end_turn', () => {
      expect(mapGoogleFinishReason('STOP')).toBe('end_turn');
    });

    it('maps MAX_TOKENS to max_tokens', () => {
      expect(mapGoogleFinishReason('MAX_TOKENS')).toBe('max_tokens');
    });

    it('maps SAFETY to safety', () => {
      expect(mapGoogleFinishReason('SAFETY')).toBe('safety');
    });

    it('passes through unknown reasons', () => {
      expect(mapGoogleFinishReason('BLOCKLIST')).toBe('BLOCKLIST');
    });
  });

  describe('extractTextFromParts', () => {
    it('extracts text, excludes thoughts', () => {
      const parts: Part[] = [
        { text: 'Thinking...', thought: true },
        { text: 'Hello ' },
        { text: 'world' },
      ];
      expect(extractTextFromParts(parts)).toBe('Hello world');
    });

    it('returns empty for thought-only parts', () => {
      const parts: Part[] = [{ text: 'Thinking...', thought: true }];
      expect(extractTextFromParts(parts)).toBe('');
    });
  });

  describe('extractThinkingFromParts', () => {
    it('extracts thought parts', () => {
      const parts: Part[] = [
        { text: 'Step 1...', thought: true },
        { text: 'Hello' },
        { text: 'Step 2...', thought: true },
      ];
      expect(extractThinkingFromParts(parts)).toBe('Step 1...Step 2...');
    });

    it('returns undefined for no thoughts', () => {
      const parts: Part[] = [{ text: 'Hello' }];
      expect(extractThinkingFromParts(parts)).toBeUndefined();
    });
  });
});

// === GoogleClient Tests ===

describe('GoogleClient', () => {
  const client = new GoogleClient(stubApiDeps);

  describe('extractToolUseBlocks', () => {
    it('extracts function calls with separate id and name', () => {
      const parts: Part[] = [
        { text: 'Let me search' },
        { functionCall: { name: 'memory', args: { key: 'test' }, id: 'call_456' } },
        { functionCall: { name: 'search', args: { q: 'hello' }, id: 'call_123' } },
      ];

      const blocks = client.extractToolUseBlocks(parts);

      expect(blocks).toHaveLength(2);
      expect(blocks[0]).toEqual({
        type: 'tool_use',
        id: 'call_456',
        name: 'memory',
        input: { key: 'test' },
      });
      expect(blocks[1]).toEqual({
        type: 'tool_use',
        id: 'call_123',
        name: 'search',
        input: { q: 'hello' },
      });
    });

    it('returns empty for no function calls', () => {
      const parts: Part[] = [{ text: 'Hello' }];
      expect(client.extractToolUseBlocks(parts)).toEqual([]);
    });

    it('returns empty for non-array input', () => {
      expect(client.extractToolUseBlocks('not an array')).toEqual([]);
    });
  });

  describe('resolveThinkingOff', () => {
    it('switches 2.5 Flash off at budget 0', () => {
      expect(resolveThinkingOff('gemini-2.5-flash', { reasoningMode: 'optional' })).toEqual({
        thinkingBudget: 0,
        includeThoughts: false,
      });
    });

    it('gives 2.5 Pro its smallest budget, since it cannot switch off', () => {
      expect(resolveThinkingOff('gemini-2.5-pro', { reasoningMode: 'always' })).toEqual({
        thinkingBudget: 128,
        includeThoughts: false,
      });
    });

    it('gives Gemini 3.x its lowest level', () => {
      expect(
        resolveThinkingOff('gemini-3.6-flash', {
          reasoningMode: 'always',
          supportedReasoningEfforts: ['minimal', 'low', 'medium', 'high'],
        })
      ).toEqual({ thinkingLevel: ThinkingLevel.MINIMAL, includeThoughts: false });
      expect(
        resolveThinkingOff('gemini-3.1-pro-preview', {
          reasoningMode: 'always',
          supportedReasoningEfforts: ['low', 'medium', 'high'],
        })
      ).toEqual({ thinkingLevel: ThinkingLevel.LOW, includeThoughts: false });
    });

    it('gives Gemini 4 Argon its lowest level, never a budget', () => {
      expect(
        resolveThinkingOff('gemini-4-argon', {
          reasoningMode: 'always',
          supportedReasoningEfforts: ['low', 'medium', 'high'],
        })
      ).toEqual({ thinkingLevel: ThinkingLevel.LOW, includeThoughts: false });
    });

    it('sends nothing for unknown or non-thinking models', () => {
      expect(resolveThinkingOff('gemini-9-flash', {})).toBeUndefined();
      expect(resolveThinkingOff('gemini-2.0-flash', { reasoningMode: 'none' })).toBeUndefined();
      // A 3.x model without a known ladder has no lowest level to pick
      expect(resolveThinkingOff('gemini-3-next', { reasoningMode: 'always' })).toBeUndefined();
    });
  });

  describe('resolveThinkingLevel', () => {
    const flash37 = ['low', 'medium', 'high'] as const;

    it('omits the level when no effort was picked so the model default applies', () => {
      expect(resolveThinkingLevel(undefined, flash37)).toBeUndefined();
    });

    it('clamps minimal up to the lowest level 3.7 Flash accepts', () => {
      expect(resolveThinkingLevel('minimal', flash37)).toBe(ThinkingLevel.LOW);
    });

    it('keeps an effort the model advertises', () => {
      expect(resolveThinkingLevel('medium', flash37)).toBe(ThinkingLevel.MEDIUM);
    });

    it('clamps above-range efforts down to the highest supported', () => {
      expect(resolveThinkingLevel('max', flash37)).toBe(ThinkingLevel.HIGH);
    });

    it('sends XHIGH only to a model that advertises it (Gemini 4 Neon / Hydrogen)', () => {
      const neon = ['low', 'medium', 'high', 'xhigh'] as const;
      expect(resolveThinkingLevel('xhigh', neon)).toBe('XHIGH');
      expect(resolveThinkingLevel('max', neon)).toBe('XHIGH');
      expect(resolveThinkingLevel('xhigh', flash37)).toBe(ThinkingLevel.HIGH);
      expect(resolveThinkingLevel('xhigh', undefined)).toBe(ThinkingLevel.HIGH);
    });

    it('rounds an in-between effort up (Gemini 3 Pro has low / high)', () => {
      expect(resolveThinkingLevel('medium', ['low', 'high'])).toBe(ThinkingLevel.HIGH);
    });

    it('passes minimal through for models that support it', () => {
      expect(resolveThinkingLevel('minimal', ['minimal', 'low', 'medium', 'high'])).toBe(
        ThinkingLevel.MINIMAL
      );
    });

    it('leaves the effort unmapped when metadata advertises nothing', () => {
      expect(resolveThinkingLevel('minimal', undefined)).toBe(ThinkingLevel.MINIMAL);
      expect(resolveThinkingLevel('high', [])).toBe(ThinkingLevel.HIGH);
    });

    it('maps none to unspecified without clamping', () => {
      expect(resolveThinkingLevel('none', flash37)).toBe(ThinkingLevel.THINKING_LEVEL_UNSPECIFIED);
    });
  });

  describe('discoverModels pagination', () => {
    const apiDef = {
      id: 'g1',
      name: 'Test Google',
      apiType: 'google',
      apiKey: 'k',
    } as unknown as APIDefinition;

    // A model entry as returned by ai.models.list(). name carries the "models/" prefix.
    const gm = (modelId: string, supported = true, displayName?: string) => ({
      name: `models/${modelId}`,
      displayName,
      supportedActions: supported ? ['generateContent'] : ['embedContent'],
    });

    // Minimal stand-in for the SDK Pager: page() / params.config.pageToken / nextPage().
    function fakePager(opts: {
      itemsFor: (i: number) => ReturnType<typeof gm>[];
      tokenFor: (i: number) => string | undefined;
    }) {
      let i = 0;
      const nextPage = vi.fn(async () => {
        i++;
        return opts.itemsFor(i);
      });
      return {
        get page() {
          return opts.itemsFor(i);
        },
        get params() {
          return { config: { pageToken: opts.tokenFor(i) } };
        },
        nextPage,
      };
    }

    beforeEach(() => {
      mockModelsList.mockReset();
    });

    it('stops after one page when the final nextPageToken is an empty string', async () => {
      // Empty-string token is the bug trigger: the SDK's hasNextPage() would loop forever.
      const pager = fakePager({
        itemsFor: () => [gm('gemini-a'), gm('gemini-embed', false), gm('gemini-b')],
        tokenFor: () => '',
      });
      mockModelsList.mockResolvedValue(pager);

      const models = await client.discoverModels(apiDef);

      expect(pager.nextPage).not.toHaveBeenCalled();
      expect(models.map(m => m.name)).toEqual(['gemini-a', 'gemini-b']); // non-generateContent filtered
    });

    it('stops when the nextPageToken repeats (cycling pagination)', async () => {
      const pager = fakePager({
        itemsFor: i => [gm(`gemini-${i}`)],
        tokenFor: () => 'LOOP',
      });
      mockModelsList.mockResolvedValue(pager);

      const models = await client.discoverModels(apiDef);

      expect(pager.nextPage).toHaveBeenCalledTimes(1); // page0 -> page1, duplicate token then breaks
      expect(models.map(m => m.name)).toEqual(['gemini-0', 'gemini-1']);
    });

    it('caps runaway pagination at 20 pages and warns', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const pager = fakePager({
        itemsFor: i => [gm(`gemini-${i}`)],
        tokenFor: i => `tok-${i}`, // unique token every page → never self-terminates
      });
      mockModelsList.mockResolvedValue(pager);

      const models = await client.discoverModels(apiDef);

      expect(models).toHaveLength(20);
      expect(pager.nextPage).toHaveBeenCalledTimes(19); // 20 pages walked, break before the 20th fetch
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('20-page cap'));
      warn.mockRestore();
    });

    it('walks every page on a normal multi-page list', async () => {
      const pages = [
        { items: [gm('gemini-1')], token: 'tok2' as string | undefined },
        { items: [gm('gemini-2')], token: undefined as string | undefined },
      ];
      const pager = fakePager({
        itemsFor: i => pages[i].items,
        tokenFor: i => pages[i].token,
      });
      mockModelsList.mockResolvedValue(pager);

      const models = await client.discoverModels(apiDef);

      expect(pager.nextPage).toHaveBeenCalledTimes(1);
      expect(models.map(m => m.name)).toEqual(['gemini-1', 'gemini-2']);
    });
  });
});

describe('GoogleClient stream termination', () => {
  const client = new GoogleClient(stubApiDeps);
  const apiDef = { id: 'g1', name: 'Test Google', apiType: 'google', apiKey: 'k' } as APIDefinition;

  const textChunk = (text: string, finishReason?: string) => ({
    candidates: [{ content: { parts: [{ text }] }, ...(finishReason && { finishReason }) }],
  });
  const callChunk = (finishReason?: string) => ({
    candidates: [
      {
        content: { parts: [{ functionCall: { id: 'fc_1', name: 'ping', args: {} } }] },
        ...(finishReason && { finishReason }),
      },
    ],
  });

  const runStream = async (chunks: object[]) => {
    mockGenerateContentStream.mockResolvedValueOnce(
      (async function* () {
        yield* chunks;
      })()
    );
    const messages: Parameters<typeof client.sendMessageStream>[0] = [
      { id: 'msg1', role: 'user', content: { type: 'text', content: 'Hi' }, timestamp: new Date() },
    ];
    const generator = client.sendMessageStream(messages, 'gemini-3-pro', apiDef, {
      maxTokens: 2048,
      enableReasoning: false,
      reasoningBudgetTokens: 0,
      signal: new AbortController().signal,
    });
    let next = await generator.next();
    while (!next.done) next = await generator.next();
    return next.value;
  };

  it('errors on a stream that rendered text but never sent a finishReason', async () => {
    const result = await runStream([textChunk('Half an ans')]);

    expect(result.error?.message).toBe('Stream ended before a finishReason arrived');
    expect(result.textContent).toBe('Half an ans');
  });

  it('errors on a blocked prompt', async () => {
    const result = await runStream([{ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }]);

    expect(result.error?.message).toBe('Prompt blocked: PROHIBITED_CONTENT');
  });

  it('reports tool_use for function calls that finished with STOP', async () => {
    const result = await runStream([callChunk('STOP')]);

    expect(result.error).toBeUndefined();
    expect(result.stopReason).toBe('tool_use');
  });

  it('lets MAX_TOKENS win over function calls', async () => {
    const result = await runStream([callChunk('MAX_TOKENS')]);

    expect(result.stopReason).toBe('max_tokens');
  });

  it('drops function calls from a cut-off stream', async () => {
    const result = await runStream([textChunk('Calling'), callChunk()]);

    expect(result.error).toBeDefined();
    expect(result.fullContent.some(p => p.functionCall)).toBe(false);
  });
});

describe('GoogleClient thinking config', () => {
  const client = new GoogleClient(stubApiDeps);
  const apiDef = { id: 'g1', name: 'Test Google', apiType: 'google', apiKey: 'k' } as APIDefinition;

  const sentThinkingConfig = async (modelId: string) => {
    mockGenerateContentStream.mockReset();
    mockGenerateContentStream.mockResolvedValueOnce(
      (async function* () {
        yield { candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] };
      })()
    );
    const messages: Parameters<typeof client.sendMessageStream>[0] = [
      { id: 'msg1', role: 'user', content: { type: 'text', content: 'Hi' }, timestamp: new Date() },
    ];
    const generator = client.sendMessageStream(messages, modelId, apiDef, {
      maxTokens: 2048,
      enableReasoning: true,
      reasoningBudgetTokens: 4096,
      reasoningEffort: 'high',
      signal: new AbortController().signal,
    });
    let next = await generator.next();
    while (!next.done) next = await generator.next();
    return mockGenerateContentStream.mock.calls[0][0].config.thinkingConfig;
  };

  it('sends Gemini 4 Argon a thinkingLevel, since it rejects a budget', async () => {
    expect(await sentThinkingConfig('gemini-4-argon')).toEqual({
      thinkingLevel: ThinkingLevel.HIGH,
      includeThoughts: true,
    });
  });

  it('sends a level to models it has no generation rule for', async () => {
    expect(await sentThinkingConfig('gemini-pro-latest')).toEqual({
      thinkingLevel: ThinkingLevel.HIGH,
      includeThoughts: true,
    });
  });

  it('keeps Gemini 2.5 on a token budget', async () => {
    expect(await sentThinkingConfig('gemini-2.5-pro')).toEqual({
      thinkingBudget: 4096,
      includeThoughts: true,
    });
  });
});

describe('GoogleClient buildRequest', () => {
  const client = new GoogleClient(stubApiDeps);
  const apiDef: APIDefinition = {
    id: 'def_google',
    apiType: 'google',
    name: 'Google',
    baseUrl: '',
    apiKey: 'test-key',
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };

  it('returns the generateContentStream argument, minus the abort signal', async () => {
    mockGenerateContentStream.mockReset();
    mockGenerateContentStream.mockRejectedValue(new Error('not sent'));
    const messages: Parameters<typeof client.sendMessageStream>[0] = [
      { id: 'u1', role: 'user', content: { type: 'text', content: 'Hi' }, timestamp: new Date(0) },
      {
        id: 'a1',
        role: 'assistant',
        content: {
          type: 'text',
          content: 'Hello',
          modelFamily: 'google',
          fullContent: [{ text: 'Hel' }, { text: 'lo', thoughtSignature: 'sig' }],
        },
        timestamp: new Date(0),
      },
      {
        id: 'u2',
        role: 'user',
        content: { type: 'text', content: 'Again' },
        timestamp: new Date(0),
      },
    ];
    const options = {
      maxTokens: 1024,
      enableReasoning: false,
      reasoningBudgetTokens: 0,
      systemPrompt: 'Be brief.',
      signal: new AbortController().signal,
    };

    const generator = client.sendMessageStream(messages, 'gemini-4-carbon', apiDef, options);
    let next = await generator.next();
    while (!next.done) next = await generator.next();
    const built = await client.buildRequest(messages, 'gemini-4-carbon', apiDef, options);

    const { config, ...sent } = mockGenerateContentStream.mock.calls[0][0];
    const { abortSignal, ...sentConfig } = config;
    expect(abortSignal).toBe(options.signal);
    expect(built.call).toBe('ai.models.generateContentStream');
    expect(built.params).toEqual({ ...sent, config: sentConfig });
    expect(built.params.contents[1]).toEqual({
      role: 'model',
      parts: [{ text: 'Hel' }, { text: 'lo', thoughtSignature: 'sig' }],
    });
    expect(built.params.config).not.toHaveProperty('abortSignal');
  });
});

describe('GoogleClient tool config', () => {
  const pingTool = {
    name: 'ping',
    description: 'Ping',
    inputSchema: { type: 'object' as const, properties: {} },
    execute: async function* () {
      return { content: 'pong' };
    },
  };
  const apiDef = { id: 'g1', name: 'Test Google', apiType: 'google', apiKey: 'k' } as APIDefinition;

  const sentConfig = async (webSearchEnabled: boolean, enabledTools: string[]) => {
    const toolRegistry = new ClientSideToolRegistry();
    toolRegistry.registerAll([pingTool as unknown as ClientSideTool]);
    const client = new GoogleClient({ ...stubApiDeps, toolRegistry });
    mockGenerateContentStream.mockReset();
    mockGenerateContentStream.mockResolvedValueOnce(
      (async function* () {
        yield { candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] };
      })()
    );
    const messages: Parameters<typeof client.sendMessageStream>[0] = [
      { id: 'msg1', role: 'user', content: { type: 'text', content: 'Hi' }, timestamp: new Date() },
    ];
    const generator = client.sendMessageStream(messages, 'gemini-4-neon', apiDef, {
      maxTokens: 2048,
      enableReasoning: false,
      reasoningBudgetTokens: 0,
      webSearchEnabled,
      enabledTools,
      signal: new AbortController().signal,
    });
    let next = await generator.next();
    while (!next.done) next = await generator.next();
    return mockGenerateContentStream.mock.calls[0][0].config;
  };

  it('asks for server-side tool invocations when search rides with function tools', async () => {
    const config = await sentConfig(true, ['ping']);
    expect(config.tools).toEqual([
      { functionDeclarations: [expect.objectContaining({ name: 'ping' })] },
      { googleSearch: {} },
    ]);
    expect(config.toolConfig).toEqual({ includeServerSideToolInvocations: true });
  });

  it('leaves toolConfig out for search alone', async () => {
    const config = await sentConfig(true, []);
    expect(config.tools).toEqual([{ googleSearch: {} }]);
    expect(config.toolConfig).toBeUndefined();
  });

  it('leaves toolConfig out for function tools alone', async () => {
    expect((await sentConfig(false, ['ping'])).toolConfig).toBeUndefined();
  });
});

describe('GoogleClient multi-type attachments and context tidy', () => {
  const client = new GoogleClient(stubApiDeps);
  const apiDef: APIDefinition = {
    id: 'def_google',
    apiType: 'google',
    name: 'Google',
    baseUrl: '',
    apiKey: 'test-key',
    advancedSettings: { pruneThinking: true, pruneEmptyText: true },
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };

  const baseOptions = {
    maxTokens: 1024,
    enableReasoning: false,
    reasoningBudgetTokens: 0,
    signal: new AbortController().signal,
  };

  it('maps all five AttachmentKinds to inlineData without displayName and normalizes unsupported text MIMEs', async () => {
    const messages: Parameters<typeof client.buildRequest>[0] = [
      {
        id: 'u1',
        role: 'user',
        content: { type: 'text', content: 'Inspect everything' },
        attachments: [
          { id: 'img1', type: 'image', mimeType: 'image/png', data: 'IMG_B64' },
          {
            id: 'doc1',
            type: 'document',
            mimeType: 'application/pdf',
            data: 'PDF_B64',
            filename: 'paper.pdf',
          },
          {
            id: 'txt_md',
            type: 'text',
            mimeType: 'text/markdown',
            data: 'TUQ=',
            filename: 'notes.md',
          },
          {
            id: 'txt_ts',
            type: 'text',
            mimeType: 'text/typescript',
            data: 'VFM=',
            filename: 'app.ts',
          },
          {
            id: 'txt_svg',
            type: 'text',
            mimeType: 'image/svg+xml',
            data: 'U1ZH',
            filename: 'icon.svg',
          },
          {
            id: 'aud1',
            type: 'audio',
            mimeType: 'audio/mpeg',
            data: 'MP3_B64',
            filename: 'clip.mp3',
          },
          {
            id: 'vid1',
            type: 'video',
            mimeType: 'video/mp4',
            data: 'MP4_B64',
            filename: 'movie.mp4',
          },
        ],
        timestamp: new Date(0),
      },
    ];

    const built = await client.buildRequest(messages, 'gemini-2.5-flash', apiDef, baseOptions);
    const parts = built.params.contents[0].parts ?? [];

    expect(parts).toEqual([
      { inlineData: { mimeType: 'image/png', data: 'IMG_B64' } },
      { inlineData: { mimeType: 'application/pdf', data: 'PDF_B64' } },
      { inlineData: { mimeType: 'text/markdown', data: 'TUQ=' } },
      { inlineData: { mimeType: 'text/plain', data: 'VFM=' } },
      { inlineData: { mimeType: 'text/plain', data: 'U1ZH' } },
      { inlineData: { mimeType: 'audio/mpeg', data: 'MP3_B64' } },
      { inlineData: { mimeType: 'video/mp4', data: 'MP4_B64' } },
      { text: 'Inspect everything' },
    ]);

    for (const part of parts) {
      if (part.inlineData) {
        expect(part.inlineData).not.toHaveProperty('displayName');
      }
    }
  });

  it('preserves attachment-only user messages across checkpoint tidying and thinking pruning', async () => {
    const messages: Parameters<typeof client.buildRequest>[0] = [
      {
        id: 'u1',
        role: 'user',
        content: { type: 'text', content: '' },
        attachments: [{ id: 'aud1', type: 'audio', mimeType: 'audio/ogg', data: 'OGG_B64' }],
        timestamp: new Date(0),
      },
      {
        id: 'a1',
        role: 'assistant',
        content: {
          type: 'text',
          content: 'Heard it.',
          modelFamily: 'google',
          fullContent: [{ text: 'Heard it.' }],
        },
        timestamp: new Date(0),
      },
      {
        id: 'u2',
        role: 'user',
        content: { type: 'text', content: '' },
        attachments: [{ id: 'vid2', type: 'video', mimeType: 'video/webm', data: 'WEBM_B64' }],
        timestamp: new Date(0),
      },
      {
        id: 'a2',
        role: 'assistant',
        content: {
          type: 'text',
          content: 'Saw it.',
          modelFamily: 'google',
          fullContent: [{ text: 'Saw it.' }],
        },
        timestamp: new Date(0),
      },
      {
        id: 'u3',
        role: 'user',
        content: { type: 'text', content: 'Compare both' },
        timestamp: new Date(0),
      },
    ];

    const built = await client.buildRequest(messages, 'gemini-2.5-flash', apiDef, {
      ...baseOptions,
      checkpointMessageId: 'a1',
      tidyToolNames: new Set(['filesystem']),
      pruneThinkingKeepTurns: 1,
    });

    expect(built.params.contents).toHaveLength(5);
    expect(built.params.contents[0]).toEqual({
      role: 'user',
      parts: [{ inlineData: { mimeType: 'audio/ogg', data: 'OGG_B64' } }],
    });
    expect(built.params.contents[2]).toEqual({
      role: 'user',
      parts: [{ inlineData: { mimeType: 'video/webm', data: 'WEBM_B64' } }],
    });
  });
});

describe('buildGoogleClientOptions', () => {
  const def = (overrides: Partial<APIDefinition> = {}): APIDefinition => ({
    id: 'g',
    apiType: 'google',
    name: 'Google',
    baseUrl: '',
    apiKey: 'gm-test-key',
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  });

  // SDK 3.x defaults to `v1`, which drops preview models; drive the real SDK
  // against a stub fetch so a future default or option-merging change fails loudly.
  async function captureRealModelsList(apiDef: APIDefinition) {
    const { GoogleGenAI: RealGoogleGenAI } =
      await vi.importActual<typeof import('@google/genai')>('@google/genai');
    const captured: { url: string; headers: Headers }[] = [];
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      captured.push({ url: String(input), headers: new Headers(init?.headers) });
      return new Response(JSON.stringify({ models: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    try {
      const ai = new RealGoogleGenAI(buildGoogleClientOptions(apiDef));
      await ai.models.list();
    } finally {
      vi.unstubAllGlobals();
    }
    return captured;
  }

  it('pins v1beta on the default Gemini Developer API endpoint', async () => {
    const captured = await captureRealModelsList(def());
    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe(
      `https://generativelanguage.googleapis.com/${GOOGLE_API_VERSION}/models`
    );
    expect(captured[0].headers.get('x-goog-api-key')).toBe('gm-test-key');
  });

  it('keeps v1beta and proxy headers when routed through a CORS proxy', async () => {
    const captured = await captureRealModelsList(
      def({ proxyUrl: 'https://proxy.example', proxyAuthToken: 'proxy-secret' })
    );
    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe(`https://proxy.example/${GOOGLE_API_VERSION}/models`);
    expect(captured[0].headers.get('x-proxy-target')).toBe(
      'https://generativelanguage.googleapis.com'
    );
    expect(captured[0].headers.get('x-proxy-auth')).toBe('proxy-secret');
    expect(captured[0].headers.get('x-goog-api-key')).toBe('gm-test-key');
  });

  it('keeps v1beta when a custom baseUrl is configured', async () => {
    const captured = await captureRealModelsList(def({ baseUrl: 'https://custom-gemini.example' }));
    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe(`https://custom-gemini.example/${GOOGLE_API_VERSION}/models`);
  });
});
