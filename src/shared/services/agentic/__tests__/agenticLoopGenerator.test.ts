import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import {
  runAgenticLoop,
  collectAgenticLoop,
  createTokenTotals,
  addTokens,
  createToolResultRenderBlock,
  extractHookHistory,
  type AgenticLoopOptions,
  type AgenticLoopEvent,
  type AgenticLoopResult,
  type TokenTotals,
} from '../agenticLoopGenerator';
import { LoopRegistry } from '../../../engine/LoopRegistry';
import type { APIDefinition, Message, Model, ToolUseBlock } from '../../../protocol/types';

// Mock dependencies. After the Phase 4 singleton-encapsulation refactor the
// agentic loop reads `extractToolUseBlocks` / `mapStopReason` /
// `shouldPrependPrefill` from the pure `apiHelpers` module instead of the
// `apiService` singleton, and `sendMessageStream` from
// `options.deps.apiService.sendMessageStream`. The test exposes a single
// `apiService` object whose `sendMessageStream` is the mock the loop will
// call (via the deps stub) and whose `extractToolUseBlocks` /
// `mapStopReason` / `shouldPrependPrefill` getters forward to the apiHelpers
// vi.fn mocks — that way the existing `vi.mocked(apiService.X)` test code
// keeps working unchanged.
vi.mock('../../../engine/lib/apiHelpers', () => ({
  extractToolUseBlocks: vi.fn(),
  mapStopReason: vi.fn((_apiType, reason) => reason || 'end_turn'),
  NORMAL_STOP_REASONS: new Set(['end_turn', 'stop_sequence']),
  shouldPrependPrefill: vi.fn(() => false),
}));

vi.mock('../../../engine/lib/api/modelMetadata', () => ({
  calculateCost: vi.fn(() => 0.001),
  isCostUnreliable: vi.fn(() => false),
}));

/** Helper to create a mock async generator that returns a ToolResult */
async function* mockToolGenerator(
  result: unknown
): AsyncGenerator<
  import('../../../protocol/types').ToolStreamEvent,
  import('../../../protocol/types').ToolResult
> {
  return result as import('../../../protocol/types').ToolResult;
}

vi.mock('../../tools/clientSideTools', () => ({
  executeClientSideTool: vi.fn(),
}));

// Per-instance tool registry stub used by both `createMockDeps()` and any
// helper that previously read from the module-level `toolRegistry` singleton.
// Mirrors the previous behavior: every tool name resolves with the same
// generic shape, except `minion` which is marked complex so the loop's
// simple-vs-complex split test still works.
const toolRegistryStub = {
  get: vi.fn((name: string) => ({
    iconInput: '🔧',
    iconOutput: '✅',
    renderInput: undefined,
    renderOutput: undefined,
    complex: name === 'minion',
  })),
};

vi.mock('../../tools/jsTool', () => ({
  configureJsTool: vi.fn(),
}));

vi.mock('../../../protocol/idGenerator', () => ({
  generateUniqueId: vi.fn(prefix => `${prefix}_test123`),
}));

const mockHookRuntime = {
  run: vi.fn(),
  dispose: vi.fn(),
};
vi.mock('../dummyHookRuntime', () => ({
  DummyHookRuntime: {
    load: vi.fn(() => Promise.resolve(mockHookRuntime)),
  },
}));

import {
  extractToolUseBlocks as mockExtractToolUseBlocks,
  mapStopReason as mockMapStopReason,
  shouldPrependPrefill as mockShouldPrependPrefill,
} from '../../../engine/lib/apiHelpers';
import { executeClientSideTool } from '../../tools/clientSideTools';
import { calculateCost } from '../../../engine/lib/api/modelMetadata';

// `apiService` exposes the same surface the loop touches via `options.deps`.
// `sendMessageStream` is the deps mock the loop calls; the rest are getter
// forwards to the apiHelpers vi.fn mocks so existing test code that does
// `vi.mocked(apiService.extractToolUseBlocks).mockReturnValue(...)` still
// configures the same mock the loop reads from.
const apiService = {
  sendMessageStream: vi.fn(),
  get extractToolUseBlocks() {
    return mockExtractToolUseBlocks;
  },
  get mapStopReason() {
    return mockMapStopReason;
  },
  get shouldPrependPrefill() {
    return mockShouldPrependPrefill;
  },
};

// Module-level state for multi-iteration mock (avoids closure issues)
const mockState = {
  streams: [] as AsyncGenerator[],
  extracts: [] as unknown[][],
  streamIdx: 0,
  extractIdx: 0,
};

function resetMockState() {
  mockState.streams = [];
  mockState.extracts = [];
  mockState.streamIdx = 0;
  mockState.extractIdx = 0;
}

function setupMultiIterationMock(streams: AsyncGenerator[], extracts: unknown[][]) {
  mockState.streams = streams;
  mockState.extracts = extracts;
  mockState.streamIdx = 0;
  mockState.extractIdx = 0;

  vi.mocked(apiService.sendMessageStream).mockImplementation(() => {
    const idx = mockState.streamIdx;
    if (mockState.streamIdx < mockState.streams.length - 1) {
      mockState.streamIdx++;
    }
    return mockState.streams[idx] as never;
  });

  // extractToolUseBlocks is called multiple times per iteration with the same fullContent
  // (buildAssistantMessage, mergeToolUseInputFromFullContent, and the main loop check).
  // The extracts array maps 1:1 with streams — one entry per iteration.
  // Advance the index only when a new (different) fullContent is seen.
  let lastFullContent: unknown;
  vi.mocked(apiService.extractToolUseBlocks).mockImplementation((_apiType, fullContent) => {
    if (fullContent !== lastFullContent) {
      if (lastFullContent !== undefined) {
        if (mockState.extractIdx < mockState.extracts.length - 1) {
          mockState.extractIdx++;
        }
      }
      lastFullContent = fullContent;
    }
    return (mockState.extracts[mockState.extractIdx] ?? []) as ToolUseBlock[];
  });
}

// Test fixtures
const createMockApiDef = (): APIDefinition => ({
  id: 'api_test',
  apiType: 'anthropic',
  name: 'Test API',
  baseUrl: '',
  apiKey: 'test-key',
  createdAt: new Date(),
  updatedAt: new Date(),
});

const apiDefOfType = (apiType: APIDefinition['apiType']): APIDefinition => ({
  ...createMockApiDef(),
  apiType,
});

const createMockModel = (): Model => ({
  id: 'claude-3-opus',
  name: 'Claude 3 Opus',
  apiType: 'anthropic',
  contextWindow: 200000,
  inputPrice: 15,
  outputPrice: 75,
});

const createMockDeps = (): import('../../../engine/backendDeps').BackendDeps => ({
  storage: {
    getAttachments: vi.fn(async () => []),
  } as unknown as import('../../storage/unifiedStorage').UnifiedStorage,
  encryption: {} as unknown as import('../../encryption/encryptionCore').EncryptionCore,
  vfsService: {} as unknown as import('../../vfs/vfsService').VfsService,
  apiService: apiService as unknown as import('../../api/apiService').APIService,
  toolRegistry:
    toolRegistryStub as unknown as import('../../tools/clientSideTools').ClientSideToolRegistry,
  // Real instance — pure in-memory state. The agentic loop tests don't
  // exercise child-loop registration directly (that's a minion tool
  // concern), but `ToolContext.loopRegistry` is required so the field
  // must point at a usable LoopRegistry.
  loopRegistry: new LoopRegistry(),
});

const createMockOptions = (overrides?: Partial<AgenticLoopOptions>): AgenticLoopOptions => ({
  apiDef: createMockApiDef(),
  model: createMockModel(),
  projectId: 'proj_test',
  chatId: 'chat_test',
  temperature: 0.7,
  maxTokens: 4096,
  systemPrompt: 'You are a helpful assistant.',
  webSearchEnabled: false,
  enabledTools: [],
  toolOptions: {},
  disableStream: false,
  enableReasoning: false,
  reasoningBudgetTokens: 0,
  signal: new AbortController().signal,
  // VFS access lives only in the worker — `createVfsAdapter` is required
  // on `AgenticLoopOptions`. The agentic-loop tests stub it with a no-op
  // factory because nothing they exercise reaches into the adapter
  // (tools that would call vfsAdapter are mocked).
  createVfsAdapter: () => ({}) as unknown as import('../../vfs/vfsAdapter').VfsAdapter,
  deps: createMockDeps(),
  ...overrides,
});

const createMockUserMessage = (content: string): Message<unknown> => ({
  id: 'msg_user_test',
  role: 'user',
  content: {
    type: 'text',
    content,
  },
  timestamp: new Date(),
});

// Helper to create async generator from chunks
async function* createMockStream(
  chunks: Array<{ type: string; content?: string }>,
  finalResult: unknown
): AsyncGenerator<unknown, unknown, unknown> {
  for (const chunk of chunks) {
    yield chunk;
  }
  return finalResult;
}

function makeToolUseResult(
  fullContent: unknown,
  overrides: { inputTokens?: number; outputTokens?: number; textContent?: string } = {}
) {
  return {
    textContent: overrides.textContent ?? '',
    fullContent,
    stopReason: 'tool_use',
    inputTokens: overrides.inputTokens ?? 100,
    outputTokens: overrides.outputTokens ?? 50,
  };
}

function makeTextResult(
  text: string,
  overrides: { inputTokens?: number; outputTokens?: number; stopReason?: string } = {}
) {
  return {
    textContent: text,
    fullContent: [{ type: 'text', text }],
    stopReason: overrides.stopReason ?? 'end_turn',
    inputTokens: overrides.inputTokens ?? 120,
    outputTokens: overrides.outputTokens ?? 60,
  };
}

function setupTwoIterationToolLoop(
  toolUseBlocks: ToolUseBlock[],
  finalText = 'Done!',
  overrides: {
    toolTokens?: { inputTokens?: number; outputTokens?: number };
    finalTokens?: { inputTokens?: number; outputTokens?: number };
  } = {}
) {
  setupMultiIterationMock(
    [
      createMockStream([], makeToolUseResult(toolUseBlocks, overrides.toolTokens)),
      createMockStream([], makeTextResult(finalText, overrides.finalTokens)),
    ],
    [toolUseBlocks, []]
  );
}

async function runLoopWithEvents(
  options: AgenticLoopOptions,
  context: Message<unknown>[]
): Promise<{ events: AgenticLoopEvent[]; result: AgenticLoopResult }> {
  const events: AgenticLoopEvent[] = [];
  const gen = runAgenticLoop(options, context);
  let step = await gen.next();
  while (!step.done) {
    events.push(step.value);
    step = await gen.next();
  }
  return { events, result: step.value };
}

describe('agenticLoopGenerator', () => {
  // The loop logs every iteration and tool call; formatting those lines costs
  // more than most of these tests.
  let silenceDebug: { mockRestore(): void };
  beforeAll(() => {
    silenceDebug = vi.spyOn(console, 'debug').mockImplementation(() => {});
  });
  afterAll(() => silenceDebug.mockRestore());

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    // Only clear mocks, don't reset implementations (which can interfere with async tests)
    vi.clearAllMocks();
  });

  describe('createTokenTotals', () => {
    it('creates zero-initialized token totals', () => {
      const totals = createTokenTotals();

      expect(totals).toEqual({
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        webSearchCount: 0,
        cost: 0,
        costUnreliable: false,
      });
    });
  });

  describe('addTokens', () => {
    it('adds source tokens to target', () => {
      const target: TokenTotals = {
        inputTokens: 100,
        outputTokens: 50,
        reasoningTokens: 10,
        cacheCreationTokens: 5,
        cacheReadTokens: 20,
        webSearchCount: 1,
        cost: 0.01,
        costUnreliable: false,
      };

      const source: TokenTotals = {
        inputTokens: 200,
        outputTokens: 100,
        reasoningTokens: 20,
        cacheCreationTokens: 10,
        cacheReadTokens: 40,
        webSearchCount: 2,
        cost: 0.02,
        costUnreliable: false,
      };

      addTokens(target, source);

      expect(target).toEqual({
        inputTokens: 300,
        outputTokens: 150,
        reasoningTokens: 30,
        cacheCreationTokens: 15,
        cacheReadTokens: 60,
        webSearchCount: 3,
        cost: 0.03,
        costUnreliable: false,
      });
    });

    it('propagates costUnreliable flag', () => {
      const target = createTokenTotals();
      const source: TokenTotals = { ...createTokenTotals(), costUnreliable: true };

      addTokens(target, source);

      expect(target.costUnreliable).toBe(true);
    });

    it('preserves existing costUnreliable flag', () => {
      const target: TokenTotals = { ...createTokenTotals(), costUnreliable: true };
      const source = createTokenTotals();

      addTokens(target, source);

      expect(target.costUnreliable).toBe(true);
    });
  });

  describe('runAgenticLoop', () => {
    it('yields streaming events and returns complete result for simple response', async () => {
      const mockResult = {
        textContent: 'Hello!',
        fullContent: [{ type: 'text', text: 'Hello!' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      const mockStream = createMockStream(
        [
          { type: 'content.start' },
          { type: 'content', content: 'Hel' },
          { type: 'content', content: 'lo!' },
          { type: 'content.end' },
        ],
        mockResult
      );

      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions();
      const context = [createMockUserMessage('Hi')];

      const events: AgenticLoopEvent[] = [];
      const gen = runAgenticLoop(options, context);

      let result: IteratorResult<AgenticLoopEvent, AgenticLoopResult>;
      do {
        result = await gen.next();
        if (!result.done) {
          events.push(result.value);
        }
      } while (!result.done);

      // Verify event sequence
      const eventTypes = events.map(e => e.type);
      expect(eventTypes).toContain('streaming_start');
      expect(eventTypes).toContain('first_chunk');
      expect(eventTypes).toContain('streaming_end');
      expect(eventTypes).toContain('message_created');
      expect(eventTypes).toContain('tokens_consumed');

      // One delta per visible change: the text block, then each append.
      // content.end (no citations) changes nothing and yields nothing.
      expect(events.filter(e => e.type === 'streaming_delta')).toEqual([
        {
          type: 'streaming_delta',
          ops: [{ op: 'add', g: 0, category: 'text', block: { type: 'text', text: '' } }],
        },
        { type: 'streaming_delta', ops: [{ op: 'append', g: 0, b: 0, text: 'Hel' }] },
        { type: 'streaming_delta', ops: [{ op: 'append', g: 0, b: 0, text: 'lo!' }] },
      ]);
      expect(eventTypes.indexOf('streaming_delta')).toBeGreaterThan(
        eventTypes.indexOf('streaming_start')
      );
      expect(eventTypes.lastIndexOf('streaming_delta')).toBeLessThan(
        eventTypes.indexOf('streaming_end')
      );

      // Verify final result
      expect(result.value.status).toBe('complete');
      expect(result.value.messages).toHaveLength(2); // user + assistant
      expect(result.value.tokens.inputTokens).toBe(100);
      expect(result.value.tokens.outputTokens).toBe(50);
    });

    it('yields no streaming event for chunks that change nothing visible', async () => {
      const mockResult = {
        textContent: 'Hi',
        fullContent: [{ type: 'text', text: 'Hi' }],
        stopReason: 'end_turn',
        inputTokens: 10,
        outputTokens: 5,
      };
      vi.mocked(apiService.sendMessageStream).mockReturnValue(
        createMockStream(
          [
            { type: 'token_usage' },
            { type: 'content.start' },
            { type: 'content', content: 'Hi' },
            { type: 'token_usage' },
            { type: 'content.end' },
          ],
          mockResult
        ) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const events: AgenticLoopEvent[] = [];
      const gen = runAgenticLoop(createMockOptions(), [createMockUserMessage('Hi')]);
      let result: IteratorResult<AgenticLoopEvent, AgenticLoopResult>;
      do {
        result = await gen.next();
        if (!result.done) events.push(result.value);
      } while (!result.done);

      expect(events.filter(e => e.type === 'streaming_delta')).toHaveLength(2);
      expect(result.value.status).toBe('complete');
    });

    it('prefers the provider context-fill snapshot over the billing-usage sum', async () => {
      // claude-agent shape: billing usage aggregates N internal calls, the
      // snapshot reflects only the last one.
      const mockResult = {
        textContent: 'Hello!',
        fullContent: [{ type: 'text', text: 'Hello!' }],
        stopReason: 'end_turn',
        inputTokens: 105,
        outputTokens: 30,
        cacheCreationTokens: 900,
        cacheReadTokens: 1000,
        contextWindowUsage: 1025,
      };
      vi.mocked(apiService.sendMessageStream).mockReturnValue(
        createMockStream([{ type: 'content', content: 'Hello!' }], mockResult) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const result = await collectAgenticLoop(
        runAgenticLoop(createMockOptions(), [createMockUserMessage('Hi')])
      );

      const assistant = result.messages[1];
      expect(assistant?.metadata?.contextWindowUsage).toBe(1025);
      // Billing metadata still carries the aggregate.
      expect(assistant?.metadata?.inputTokens).toBe(105);
      expect(assistant?.metadata?.cacheReadTokens).toBe(1000);
    });

    it('persists the served model next to the requested one', async () => {
      const mockResult = {
        textContent: 'Hello!',
        fullContent: [{ type: 'text', text: 'Hello!' }],
        stopReason: 'end_turn',
        servedModel: 'gpt-5-2026-08-01',
        inputTokens: 10,
        outputTokens: 5,
      };
      vi.mocked(apiService.sendMessageStream).mockReturnValue(
        createMockStream([{ type: 'content', content: 'Hello!' }], mockResult) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions();
      const result = await collectAgenticLoop(
        runAgenticLoop(options, [createMockUserMessage('Hi')])
      );

      const assistant = result.messages[1];
      // `model` stays the requested id; the served id lands next to it.
      expect(assistant?.metadata?.model).toBe(options.model.id);
      expect(assistant?.metadata?.model).not.toBe('gpt-5-2026-08-01');
      expect(assistant?.metadata?.servedModel).toBe('gpt-5-2026-08-01');
    });

    it('falls back to summing billing usage when no snapshot is reported', async () => {
      const mockResult = {
        textContent: 'Hello!',
        fullContent: [{ type: 'text', text: 'Hello!' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
        cacheCreationTokens: 10,
        cacheReadTokens: 5,
      };
      vi.mocked(apiService.sendMessageStream).mockReturnValue(
        createMockStream([{ type: 'content', content: 'Hello!' }], mockResult) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const result = await collectAgenticLoop(
        runAgenticLoop(createMockOptions(), [createMockUserMessage('Hi')])
      );

      expect(result.messages[1]?.metadata?.contextWindowUsage).toBe(165);
    });

    it('executes tools when stopReason is tool_use', async () => {
      const toolUseBlocks = [
        {
          type: 'tool_use' as const,
          id: 'toolu_1',
          name: 'memory',
          input: { command: 'view', path: '/' },
        },
      ];

      const toolUseResult = {
        textContent: '',
        fullContent: toolUseBlocks,
        stopReason: 'tool_use',
        inputTokens: 100,
        outputTokens: 50,
      };

      // Use mockReturnValue instead of mockImplementation with counter
      vi.mocked(apiService.sendMessageStream).mockReturnValue(
        createMockStream([{ type: 'content', content: '' }], toolUseResult) as never
      );

      // Return tool blocks on all calls - the loop will get suspended anyway
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue(toolUseBlocks);

      // Use breakLoop to exit after tool execution - mockImplementation for fresh generator each call
      vi.mocked(executeClientSideTool).mockImplementation(() =>
        mockToolGenerator({
          content: 'Files listed successfully',
          isError: false,
          breakLoop: { returnValue: 'tool executed' },
        })
      );

      const options = createMockOptions({ enabledTools: ['memory'] });
      const context = [createMockUserMessage('List files')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('complete');
      expect(executeClientSideTool).toHaveBeenCalledWith(
        'memory',
        { command: 'view', path: '/' },
        ['memory'],
        {},
        expect.objectContaining({ projectId: 'proj_test', chatId: 'chat_test' })
      );
      if (result.status === 'complete') {
        expect(result.returnValue).toBe('tool executed');
      }
    });

    it('handles tool completion via breakLoop with return value', async () => {
      const toolUseResult = {
        textContent: '',
        fullContent: [
          { type: 'tool_use', id: 'toolu_1', name: 'return', input: { value: 'final answer' } },
        ],
        stopReason: 'tool_use',
        inputTokens: 100,
        outputTokens: 50,
      };

      const mockStream = createMockStream([{ type: 'content', content: '' }], toolUseResult);

      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([
        { type: 'tool_use', id: 'toolu_1', name: 'return', input: { value: 'final answer' } },
      ]);

      vi.mocked(executeClientSideTool).mockImplementation(() =>
        mockToolGenerator({
          content: 'Returning value',
          breakLoop: { returnValue: 'final answer' },
        })
      );

      const options = createMockOptions({ enabledTools: ['return'] });
      const context = [createMockUserMessage('Calculate')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('complete');
      if (result.status === 'complete') {
        expect(result.returnValue).toBe('final answer');
      }
    });

    describe('context window and pricing tier inputs', () => {
      async function runOnce(streamFields: Record<string, unknown>, contextWindow: number) {
        const mockResult = {
          textContent: 'ok',
          fullContent: [{ type: 'text', text: 'ok' }],
          stopReason: 'end_turn',
          inputTokens: 10,
          outputTokens: 5,
          ...streamFields,
        };
        vi.mocked(apiService.sendMessageStream).mockReturnValue(
          createMockStream([{ type: 'content', content: 'ok' }], mockResult) as never
        );
        vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

        const options = createMockOptions({
          model: { ...createMockModel(), contextWindow },
        });
        return collectAgenticLoop(runAgenticLoop(options, [createMockUserMessage('hi')]));
      }

      it('records the model metadata context window on the assistant message', async () => {
        const result = await runOnce({}, 1_000_000);
        expect(result.messages[1]?.metadata?.contextWindow).toBe(1_000_000);
      });

      it('prefers runtime StreamResult.contextWindow over static model metadata', async () => {
        const filled = await runOnce({ contextWindow: 1_048_576 }, 0);
        expect(filled.messages[1]?.metadata?.contextWindow).toBe(1_048_576);

        const overridden = await runOnce({ contextWindow: 500_000 }, 200_000);
        expect(overridden.messages[1]?.metadata?.contextWindow).toBe(500_000);
      });

      it("passes a multi-call result's tierPromptTokens to calculateCost", async () => {
        vi.mocked(calculateCost).mockClear();
        await runOnce({ inputTokens: 300_000, tierPromptTokens: 80_000 }, 200_000);
        const call = vi.mocked(calculateCost).mock.calls[0];
        expect(call[1]).toBe(300_000);
        expect(call[9]).toBe(80_000);
      });

      it('leaves the tier prompt to calculateCost when the result has none', async () => {
        vi.mocked(calculateCost).mockClear();
        await runOnce({}, 200_000);
        expect(vi.mocked(calculateCost).mock.calls[0][9]).toBeUndefined();
      });
    });

    // A provider whose CLI owns the loop (claude-agent, agy) can't be stopped by
    // a bridged `return` tool — the value rides back on the StreamResult's
    // providerExtra instead. The loop folds it into the complete result the
    // same as a normal return.
    it.each(['claude-agent', 'agy'] as const)(
      'folds %s providerExtra.bridgedReturnValue into the result',
      async apiType => {
        const sdkResult = {
          textContent: 'all done',
          fullContent: [],
          stopReason: 'end_turn',
          inputTokens: 10,
          outputTokens: 5,
          providerExtra: {
            claudeAgentSessionId: 'sess_1',
            bridgedReturnValue: 'the final answer',
          },
        };
        const mockStream = createMockStream([{ type: 'content', content: 'all done' }], sdkResult);
        vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
        vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

        const options = createMockOptions({
          apiDef: { ...createMockApiDef(), apiType },
          enabledTools: ['return'],
        });
        const result = await collectAgenticLoop(
          runAgenticLoop(options, [createMockUserMessage('go')])
        );

        expect(result.status).toBe('complete');
        if (result.status === 'complete') {
          expect(result.returnValue).toBe('the final answer');
        }
      }
    );

    // A bridged `dummy` (un)register can't swap the outer-loop hook mid-turn
    // (the SDK owns it), so the change rides back on providerExtra and the loop
    // emits the same `active_hook_changed` event the normal path uses.
    it('folds providerExtra.bridgedActiveHook into an active_hook_changed event', async () => {
      const sdkResult = {
        textContent: 'hook registered',
        fullContent: [],
        stopReason: 'end_turn',
        inputTokens: 10,
        outputTokens: 5,
        providerExtra: {
          claudeAgentSessionId: 'sess_3',
          bridgedActiveHook: 'my-hook',
        },
      };
      const mockStream = createMockStream(
        [{ type: 'content', content: 'hook registered' }],
        sdkResult
      );
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions({
        apiDef: { ...createMockApiDef(), apiType: 'claude-agent' },
        enabledTools: ['dummy'],
      });

      const events: AgenticLoopEvent[] = [];
      const gen = runAgenticLoop(options, [createMockUserMessage('register it')]);
      let step = await gen.next();
      while (!step.done) {
        events.push(step.value);
        step = await gen.next();
      }

      const hookEvent = events.find(e => e.type === 'active_hook_changed');
      expect(hookEvent).toEqual({ type: 'active_hook_changed', hookName: 'my-hook' });
    });

    it('folds a null claude-agent active hook (deactivate) into the event', async () => {
      const sdkResult = {
        textContent: 'hook off',
        fullContent: [],
        stopReason: 'end_turn',
        inputTokens: 10,
        outputTokens: 5,
        providerExtra: {
          claudeAgentSessionId: 'sess_4',
          bridgedActiveHook: null,
        },
      };
      const mockStream = createMockStream([{ type: 'content', content: 'hook off' }], sdkResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions({
        apiDef: { ...createMockApiDef(), apiType: 'claude-agent' },
        enabledTools: ['dummy'],
      });

      const events: AgenticLoopEvent[] = [];
      const gen = runAgenticLoop(options, [createMockUserMessage('turn it off')]);
      let step = await gen.next();
      while (!step.done) {
        events.push(step.value);
        step = await gen.next();
      }

      const hookEvent = events.find(e => e.type === 'active_hook_changed');
      expect(hookEvent).toEqual({ type: 'active_hook_changed', hookName: null });
    });

    it('leaves returnValue undefined when a claude-agent turn carries none', async () => {
      const sdkResult = {
        textContent: 'just text, no return',
        fullContent: [],
        stopReason: 'end_turn',
        inputTokens: 10,
        outputTokens: 5,
        providerExtra: { claudeAgentSessionId: 'sess_2' },
      };
      const mockStream = createMockStream([{ type: 'content', content: 'just text' }], sdkResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions({
        apiDef: { ...createMockApiDef(), apiType: 'claude-agent' },
      });
      const result = await collectAgenticLoop(
        runAgenticLoop(options, [createMockUserMessage('go')])
      );

      expect(result.status).toBe('complete');
      if (result.status === 'complete') {
        expect(result.returnValue).toBeUndefined();
      }
    });

    it('handles stream errors gracefully', async () => {
      const errorResult = {
        textContent: '',
        fullContent: [],
        stopReason: 'error',
        inputTokens: 0,
        outputTokens: 0,
        error: { message: 'API rate limit exceeded', status: 429 },
      };

      const mockStream = createMockStream([], errorResult);

      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions();
      const context = [createMockUserMessage('Hi')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('error');
      if (result.status === 'error') {
        expect(result.error.message).toBe('API rate limit exceeded');
      }
      // Error message should be created with error rendering content
      const assistantMsg = result.messages.find(m => m.role === 'assistant');
      expect(assistantMsg?.content.stopReason).toBe('error');
    });

    it('returns error status when exception is thrown', async () => {
      vi.mocked(apiService.sendMessageStream).mockImplementation(() => {
        throw new Error('Network failure');
      });

      const options = createMockOptions();
      const context = [createMockUserMessage('Hi')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('error');
      if (result.status === 'error') {
        expect(result.error.message).toBe('Network failure');
      }
    });

    it('does not mutate the input context array', async () => {
      const mockResult = {
        textContent: 'Hello!',
        fullContent: [{ type: 'text', text: 'Hello!' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      const mockStream = createMockStream([{ type: 'content', content: 'Hello!' }], mockResult);

      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions();
      const context = [createMockUserMessage('Hi')];
      const originalLength = context.length;

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      // Original array should not be mutated
      expect(context).toHaveLength(originalLength);
      // Result should have more messages
      expect(result.messages.length).toBeGreaterThan(originalLength);
    });

    it('tracks tokens from single iteration', async () => {
      const mockResult = {
        textContent: 'Response',
        fullContent: [{ type: 'text', text: 'Response' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      const mockStream = createMockStream([], mockResult);

      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions();
      const context = [createMockUserMessage('Test')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('complete');
      expect(result.tokens.inputTokens).toBe(100);
      expect(result.tokens.outputTokens).toBe(50);
      expect(result.tokens.cost).toBeGreaterThan(0); // calculateCost mock returns 0.001
    });

    describe('managed-loop sessions', () => {
      /** The agy session fields of loop or stream options, undefined ones left out. */
      const agySessionOf = (options: {
        agySessionId?: string;
        agyForkFromSessionId?: string;
        agyForkFromMessageId?: string | null;
      }) =>
        Object.fromEntries(
          Object.entries({
            agySessionId: options.agySessionId,
            agyForkFromSessionId: options.agyForkFromSessionId,
            agyForkFromMessageId: options.agyForkFromMessageId,
          }).filter(([, value]) => value !== undefined)
        );

      it('announces an agy session the row would change, before any output, and sends a pending fork once', async () => {
        const ROWS: Record<string, Partial<AgenticLoopOptions>> = {
          'new chat': {},
          'live session': { agySessionId: 'agy-sess' },
          'fork after a turn': {
            agyForkFromSessionId: 'agy-parent',
            agyForkFromMessageId: 'step-3',
          },
          'fresh-session rewind': {
            agyForkFromSessionId: 'agy-parent',
            agyForkFromMessageId: null,
          },
          'whole-session fork': { agyForkFromSessionId: 'agy-parent' },
          'stray fork point': { agySessionId: 'agy-sess', agyForkFromMessageId: 'step-1' },
        };
        // A synthetic tool call makes two iterations, so the second request
        // shows what the first turn left behind.
        const toolBlock = { type: 'tool_use' as const, id: 'tu_1', name: 'ping', input: {} };
        vi.mocked(apiService.extractToolUseBlocks).mockImplementation((_apiType, fullContent) =>
          Array.isArray(fullContent)
            ? (fullContent as Array<{ type?: string }>).filter(
                (b): b is typeof toolBlock => b.type === 'tool_use'
              )
            : []
        );
        vi.mocked(executeClientSideTool).mockImplementation(() =>
          mockToolGenerator({ content: 'pong' })
        );

        for (const [rowLabel, row] of Object.entries(ROWS)) {
          // agy lands in the row's live session, the fork source, or a new one.
          const candidates = [row.agySessionId, row.agyForkFromSessionId, 'agy-new'];
          for (const reported of new Set(candidates.filter(id => id !== undefined))) {
            vi.mocked(apiService.sendMessageStream)
              .mockReset()
              .mockReturnValueOnce(
                createMockStream(
                  [
                    { type: 'agy_session', sessionId: reported } as never,
                    { type: 'content.start' },
                    { type: 'content', content: 'calling' },
                    { type: 'content.end' },
                  ],
                  makeToolUseResult([toolBlock])
                ) as never
              )
              .mockReturnValueOnce(
                createMockStream(
                  [{ type: 'agy_session', sessionId: reported } as never],
                  makeTextResult('done')
                ) as never
              );

            const { events, result } = await runLoopWithEvents(
              createMockOptions({ apiDef: apiDefOfType('agy'), enabledTools: ['ping'], ...row }),
              [createMockUserMessage('go')]
            );

            // The dispatcher saves the reported session and clears both fork
            // fields; the event fires only when that changes the row, and
            // names the fork source it stops naming.
            const changesRow =
              JSON.stringify(agySessionOf(row)) !== JSON.stringify({ agySessionId: reported });
            const forkSource = row.agyForkFromSessionId;
            const consumed = forkSource !== reported ? forkSource : undefined;
            const types = events.map(e => e.type);
            const firstOutput = types.indexOf('first_chunk');
            expect
              .soft(
                {
                  status: result.status,
                  announced: events.filter(e => e.type === 'agy_turn'),
                  announcedBeforeOutput:
                    firstOutput >= 0 && types.slice(0, firstOutput).includes('agy_turn'),
                  requested: vi
                    .mocked(apiService.sendMessageStream)
                    .mock.calls.map(([, , , options]) => agySessionOf(options)),
                },
                `${rowLabel}, agy reports ${reported}`
              )
              .toStrictEqual({
                status: 'complete',
                announced: changesRow
                  ? [
                      {
                        type: 'agy_turn',
                        sessionId: reported,
                        ...(consumed ? { consumedForkFromSessionId: consumed } : {}),
                      },
                    ]
                  : [],
                announcedBeforeOutput: changesRow,
                requested: [agySessionOf(row), { agySessionId: reported }],
              });
          }
        }
      });

      it('stamps only a finished agy turn; claude-agent stamps every turn its SDK names', async () => {
        // Intended difference: a failed claude-agent turn keeps its SDK uuid
        // and the rewind skips it; agy's id would name a turn agy dropped.
        const ENDINGS: Record<string, { stopReason?: string; error?: { message: string } }> = {
          finished: { stopReason: 'end_turn' },
          failed: { error: { message: 'process exited' } },
          cancelled: { stopReason: 'cancelled' },
        };
        const IDS: Record<string, unknown> = {
          'a string id': 'turn-7',
          'no id': undefined,
          'a numeric id': 7,
        };
        vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

        for (const apiType of ['agy', 'claude-agent'] as const) {
          const stampKey = apiType === 'agy' ? 'agyMessageId' : 'claudeAgentMessageUuid';
          for (const [ending, endingFields] of Object.entries(ENDINGS)) {
            for (const [idLabel, id] of Object.entries(IDS)) {
              const providerExtra =
                id === undefined
                  ? undefined
                  : apiType === 'agy'
                    ? { agyMessageId: id }
                    : { claudeAgentMessageUuid: id, claudeAgentSessionId: 'ca-sess' };
              vi.mocked(apiService.sendMessageStream).mockReturnValueOnce(
                createMockStream([], {
                  textContent: 'ok',
                  fullContent: [],
                  inputTokens: 1,
                  outputTokens: 1,
                  ...endingFields,
                  providerExtra,
                }) as never
              );

              const { result } = await runLoopWithEvents(
                createMockOptions({ apiDef: apiDefOfType(apiType) }),
                [createMockUserMessage('go')]
              );

              const reply = result.messages.find(m => m.role === 'assistant');
              const stamped =
                typeof id === 'string' && (apiType === 'claude-agent' || ending === 'finished');
              expect
                .soft(
                  { stopReason: reply?.content.stopReason, stamp: reply?.metadata?.[stampKey] },
                  `${apiType} ${ending} turn with ${idLabel}`
                )
                .toEqual({
                  stopReason: endingFields.error ? 'error' : endingFields.stopReason,
                  stamp: stamped ? id : undefined,
                });
            }
          }
        }
      });
    });

    describe('hard-abort', () => {
      it('keeps an aborted turn as an unstamped incomplete partial on every provider', async () => {
        // How the provider's stream reacts once Stop fires: it still delivers a
        // chunk already in flight, ends cleanly with a result (OpenAI's
        // iterator, agy's cancelled turn), or throws an AbortError.
        type StreamOnAbort = 'delivers an in-flight chunk' | 'returns' | 'throws';
        const SCENARIOS: {
          apiType: APIDefinition['apiType'];
          streamed: Array<Record<string, unknown>>;
          onAbort: StreamOnAbort;
          partialText: string;
        }[] = [
          {
            apiType: 'anthropic',
            streamed: [{ type: 'content.start' }, { type: 'content', content: 'partial ' }],
            onAbort: 'delivers an in-flight chunk',
            partialText: 'partial response',
          },
          {
            apiType: 'chatgpt',
            streamed: [{ type: 'content.start' }, { type: 'content', content: 'partial' }],
            onAbort: 'returns',
            partialText: 'partial',
          },
          {
            apiType: 'agy',
            streamed: [
              { type: 'agy_session', sessionId: 'agy-sess' },
              { type: 'content.start' },
              { type: 'content', content: 'partial' },
            ],
            onAbort: 'returns',
            partialText: 'partial',
          },
          {
            // Still a partial, so the tail is a stopped turn, not a bare human message.
            apiType: 'agy',
            streamed: [{ type: 'agy_session', sessionId: 'agy-sess' }],
            onAbort: 'returns',
            partialText: '',
          },
          {
            apiType: 'claude-agent',
            streamed: [{ type: 'content.start' }, { type: 'content', content: 'partial' }],
            onAbort: 'throws',
            partialText: 'partial',
          },
        ];
        vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

        for (const { apiType, streamed, onAbort, partialText } of SCENARIOS) {
          const controller = new AbortController();
          vi.mocked(apiService.sendMessageStream).mockImplementationOnce(
            () =>
              (async function* () {
                for (const chunk of streamed) yield chunk;
                controller.abort();
                if (onAbort === 'delivers an in-flight chunk') {
                  yield { type: 'content', content: 'response' };
                }
                if (onAbort === 'throws') {
                  throw Object.assign(new Error('The operation was aborted'), {
                    name: 'AbortError',
                  });
                }
                return {
                  textContent: 'a result the loop must not use',
                  fullContent: [],
                  stopReason: 'cancelled',
                  error: { message: 'Stream ended before the response finished' },
                  inputTokens: 0,
                  outputTokens: 0,
                  providerExtra: { agyMessageId: 'step-2' },
                };
              })() as never
          );

          const { events, result } = await runLoopWithEvents(
            createMockOptions({ apiDef: apiDefOfType(apiType), signal: controller.signal }),
            [createMockUserMessage('go')]
          );

          const label = `${apiType} streaming ${JSON.stringify(partialText)}, stream ${onAbort}`;
          expect
            .soft(
              {
                status: result.status,
                replies: result.messages
                  .filter(m => m.role === 'assistant')
                  .map(m => ({
                    text: m.content.content,
                    stopReason: m.content.stopReason,
                    incomplete: m.incomplete,
                    stamp: m.metadata?.agyMessageId,
                  })),
                // agy holds the user message once its session opened.
                sessionAnnounced: events.some(e => e.type === 'agy_turn'),
              },
              label
            )
            .toEqual({
              status: 'aborted',
              replies: [{ text: partialText, stopReason: 'aborted', incomplete: true }],
              sessionAnnounced: apiType === 'agy',
            });
        }
      });

      it('aborts immediately at the iteration boundary when signal is already fired', async () => {
        const controller = new AbortController();
        controller.abort();

        // Stream should never even be invoked because the iteration-top
        // throwIfAborted() trips first.
        const sendStreamSpy = vi.mocked(apiService.sendMessageStream);
        sendStreamSpy.mockClear();

        const options = createMockOptions({ signal: controller.signal });
        const context = [createMockUserMessage('Hi')];

        const result = await collectAgenticLoop(runAgenticLoop(options, context));

        expect(result.status).toBe('aborted');
        // No assistant message synthesized when no stream ever started.
        expect(result.messages.find(m => m.role === 'assistant')).toBeUndefined();
        expect(sendStreamSpy).not.toHaveBeenCalled();
      });

      it('forwards options.signal, options.loopId and deps.jsEngines into ToolContext for tools (e.g. minionTool)', async () => {
        const parentController = new AbortController();
        const PARENT_LOOP_ID = 'loop_parent_123';
        // Identity is all this test checks
        const jsEngines = {} as import('../../tools/jsvm/jsEngine').JsEngineRuntime;

        const toolUseBlocks = [
          {
            type: 'tool_use' as const,
            id: 'toolu_1',
            name: 'minion',
            input: { message: 'do work' },
          },
        ];

        vi.mocked(apiService.sendMessageStream).mockReturnValue(
          createMockStream([{ type: 'content', content: '' }], {
            textContent: '',
            fullContent: toolUseBlocks,
            stopReason: 'tool_use',
            inputTokens: 1,
            outputTokens: 1,
          }) as never
        );
        vi.mocked(apiService.extractToolUseBlocks).mockReturnValue(toolUseBlocks);

        let capturedContext: import('../../../protocol/types').ToolContext | undefined;
        vi.mocked(executeClientSideTool).mockImplementation((_n, _i, _e, _o, ctx) => {
          capturedContext = ctx;
          return mockToolGenerator({
            content: 'minion done',
            breakLoop: { returnValue: 'ok' },
          });
        });

        const options = createMockOptions({
          enabledTools: ['minion'],
          signal: parentController.signal,
          loopId: PARENT_LOOP_ID,
          deps: { ...createMockDeps(), jsEngines },
        });

        await collectAgenticLoop(runAgenticLoop(options, [createMockUserMessage('go')]));

        expect(capturedContext).toBeDefined();
        // The same AbortSignal instance reaches the tool — when the parent
        // hard-aborts, the minion's recursive runAgenticLoop sees it too.
        expect(capturedContext!.signal).toBe(parentController.signal);
        // The parent loop id reaches the tool so minionTool can forward it
        // as parentLoopId on the child loop options.
        expect(capturedContext!.loopId).toBe(PARENT_LOOP_ID);
        // The javascript tool's V8 engines reach every tool call (server mode).
        expect(capturedContext!.jsEngines).toBe(jsEngines);
      });
    });
  });

  describe('mandateCoT', () => {
    it('returns error when entire run has no CoT and mandateCoT is enabled', async () => {
      const mockResult = {
        textContent: 'Hello!',
        fullContent: [{ type: 'text', text: 'Hello!' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
        hasCoT: false,
        reasoningTokens: 0,
      };

      const mockStream = createMockStream([{ type: 'content', content: 'Hello!' }], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions({
        apiDef: { ...createMockApiDef(), advancedSettings: { mandateCoT: true } },
      });
      const context = [createMockUserMessage('Test')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('error');
      if (result.status === 'error') {
        expect(result.error.message).toContain('Mandate CoT');
      }
    });

    it('passes when response has hasCoT=true', async () => {
      const mockResult = {
        textContent: 'Hello!',
        fullContent: [{ type: 'text', text: 'Hello!' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
        hasCoT: true,
        reasoningTokens: 0,
      };

      const mockStream = createMockStream([{ type: 'content', content: 'Hello!' }], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions({
        apiDef: { ...createMockApiDef(), advancedSettings: { mandateCoT: true } },
      });
      const context = [createMockUserMessage('Test')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('complete');
    });

    it('passes when response has reasoningTokens > 0', async () => {
      const mockResult = {
        textContent: 'Hello!',
        fullContent: [{ type: 'text', text: 'Hello!' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
        hasCoT: false,
        reasoningTokens: 500,
      };

      const mockStream = createMockStream([{ type: 'content', content: 'Hello!' }], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions({
        apiDef: { ...createMockApiDef(), advancedSettings: { mandateCoT: true } },
      });
      const context = [createMockUserMessage('Test')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('complete');
    });

    it('skips check when result already has an error', async () => {
      const mockResult = {
        textContent: '',
        fullContent: [],
        stopReason: undefined,
        inputTokens: 0,
        outputTokens: 0,
        hasCoT: false,
        reasoningTokens: 0,
        error: { message: 'API rate limit' },
      };

      const mockStream = createMockStream([], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions({
        apiDef: { ...createMockApiDef(), advancedSettings: { mandateCoT: true } },
      });
      const context = [createMockUserMessage('Test')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('error');
      if (result.status === 'error') {
        expect(result.error.message).toBe('API rate limit');
      }
    });

    it('is not checked when mandateCoT is off', async () => {
      const mockResult = {
        textContent: 'Hello!',
        fullContent: [{ type: 'text', text: 'Hello!' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
        hasCoT: false,
        reasoningTokens: 0,
      };

      const mockStream = createMockStream([{ type: 'content', content: 'Hello!' }], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions();
      const context = [createMockUserMessage('Test')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('complete');
    });
  });

  describe('treatEmptyOutputAsError', () => {
    it('returns error when response text is empty and no tool calls', async () => {
      const mockResult = {
        textContent: '',
        fullContent: [],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 5,
        hasCoT: false,
        reasoningTokens: 0,
      };

      const mockStream = createMockStream([{ type: 'content', content: '' }], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions({
        apiDef: { ...createMockApiDef(), advancedSettings: { treatEmptyOutputAsError: true } },
      });
      const context = [createMockUserMessage('Test')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('error');
      if (result.status === 'error') {
        expect(result.error.message).toContain('Treat empty output as error');
      }
    });

    it('returns error when response text is whitespace-only', async () => {
      const mockResult = {
        textContent: '   \n  ',
        fullContent: [{ type: 'text', text: '   \n  ' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 5,
        hasCoT: false,
        reasoningTokens: 0,
      };

      const mockStream = createMockStream([{ type: 'content', content: '   \n  ' }], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions({
        apiDef: { ...createMockApiDef(), advancedSettings: { treatEmptyOutputAsError: true } },
      });
      const context = [createMockUserMessage('Test')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('error');
      if (result.status === 'error') {
        expect(result.error.message).toContain('Treat empty output as error');
      }
    });

    it('passes when response has non-empty text', async () => {
      const mockResult = {
        textContent: 'Hello!',
        fullContent: [{ type: 'text', text: 'Hello!' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
        hasCoT: false,
        reasoningTokens: 0,
      };

      const mockStream = createMockStream([{ type: 'content', content: 'Hello!' }], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions({
        apiDef: { ...createMockApiDef(), advancedSettings: { treatEmptyOutputAsError: true } },
      });
      const context = [createMockUserMessage('Test')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('complete');
    });

    it('allows empty output when setting is disabled', async () => {
      const mockResult = {
        textContent: '',
        fullContent: [],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 5,
        hasCoT: false,
        reasoningTokens: 0,
      };

      const mockStream = createMockStream([{ type: 'content', content: '' }], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions();
      const context = [createMockUserMessage('Test')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('complete');
    });

    it('does not mask existing API error', async () => {
      const mockResult = {
        textContent: '',
        fullContent: [],
        stopReason: undefined,
        inputTokens: 0,
        outputTokens: 0,
        hasCoT: false,
        reasoningTokens: 0,
        error: { message: 'API rate limit' },
      };

      const mockStream = createMockStream([], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions({
        apiDef: { ...createMockApiDef(), advancedSettings: { treatEmptyOutputAsError: true } },
      });
      const context = [createMockUserMessage('Test')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('error');
      if (result.status === 'error') {
        expect(result.error.message).toBe('API rate limit');
      }
    });
  });

  describe('collectAgenticLoop', () => {
    it('consumes generator and returns final result', async () => {
      const mockResult = {
        textContent: 'Hello!',
        fullContent: [{ type: 'text', text: 'Hello!' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      const mockStream = createMockStream([{ type: 'content', content: 'Hello!' }], mockResult);

      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions();
      const context = [createMockUserMessage('Hi')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('complete');
      expect(result.messages).toBeDefined();
      expect(result.tokens).toBeDefined();
    });
  });

  describe('multi-iteration scenarios (stateful mock)', () => {
    beforeEach(() => {
      resetMockState();
    });

    it('handles tool_use → tool_result → final response (2 iterations)', async () => {
      const toolUseBlocks = [
        {
          type: 'tool_use' as const,
          id: 'toolu_1',
          name: 'memory',
          input: { command: 'view', path: '/' },
        },
      ];

      setupTwoIterationToolLoop(toolUseBlocks, 'Done!', {
        finalTokens: { inputTokens: 150, outputTokens: 75 },
      });

      vi.mocked(executeClientSideTool).mockImplementation(() =>
        mockToolGenerator({
          content: 'Files listed successfully',
          isError: false,
        })
      );

      const options = createMockOptions({ enabledTools: ['memory'] });
      const context = [createMockUserMessage('List files')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('complete');
      expect(executeClientSideTool).toHaveBeenCalledWith(
        'memory',
        { command: 'view', path: '/' },
        ['memory'],
        {},
        expect.objectContaining({ projectId: 'proj_test', chatId: 'chat_test' })
      );
      // user + assistant (tool_use) + tool_result + assistant (final) = 4 messages
      expect(result.messages).toHaveLength(4);
    });

    it('accumulates tokens across multiple iterations', async () => {
      const toolUseBlocks = [{ type: 'tool_use' as const, id: 'toolu_1', name: 'test', input: {} }];

      setupTwoIterationToolLoop(toolUseBlocks, 'Done!', {
        finalTokens: { inputTokens: 150, outputTokens: 75 },
      });

      vi.mocked(executeClientSideTool).mockImplementation(() =>
        mockToolGenerator({
          content: 'Done',
          isError: false,
        })
      );

      const options = createMockOptions({ enabledTools: ['test'] });
      const context = [createMockUserMessage('Test')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('complete');
      // 100 + 150 = 250 input tokens
      expect(result.tokens.inputTokens).toBe(250);
      // 50 + 75 = 125 output tokens
      expect(result.tokens.outputTokens).toBe(125);
      // Cost calculated twice (once per iteration)
      expect(result.tokens.cost).toBe(0.002);
    });

    it('handles multiple tool calls in sequence (3 iterations)', async () => {
      const tool1Blocks = [
        { type: 'tool_use' as const, id: 'toolu_1', name: 'read', input: { path: '/a' } },
      ];
      const tool2Blocks = [
        { type: 'tool_use' as const, id: 'toolu_2', name: 'write', input: { path: '/b' } },
      ];

      setupMultiIterationMock(
        [
          createMockStream(
            [],
            makeToolUseResult(tool1Blocks, { inputTokens: 100, outputTokens: 30 })
          ),
          createMockStream(
            [],
            makeToolUseResult(tool2Blocks, { inputTokens: 120, outputTokens: 40 })
          ),
          createMockStream([], makeTextResult('All done!', { inputTokens: 140, outputTokens: 50 })),
        ],
        [tool1Blocks, tool2Blocks, []]
      );

      vi.mocked(executeClientSideTool).mockImplementation(() =>
        mockToolGenerator({
          content: 'Tool executed',
          isError: false,
        })
      );

      const options = createMockOptions({ enabledTools: ['read', 'write'] });
      const context = [createMockUserMessage('Do multiple tasks')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('complete');
      expect(executeClientSideTool).toHaveBeenCalledTimes(2);
      expect(executeClientSideTool).toHaveBeenNthCalledWith(
        1,
        'read',
        { path: '/a' },
        ['read', 'write'],
        {},
        expect.objectContaining({ projectId: 'proj_test', chatId: 'chat_test' })
      );
      expect(executeClientSideTool).toHaveBeenNthCalledWith(
        2,
        'write',
        { path: '/b' },
        ['read', 'write'],
        {},
        expect.objectContaining({ projectId: 'proj_test', chatId: 'chat_test' })
      );
      // 100 + 120 + 140 = 360 input tokens
      expect(result.tokens.inputTokens).toBe(360);
      // 30 + 40 + 50 = 120 output tokens
      expect(result.tokens.outputTokens).toBe(120);
      // user + (assistant + tool_result) × 2 + assistant = 6 messages
      expect(result.messages).toHaveLength(6);
    });

    it('executes multiple tools in parallel and collects results in order', async () => {
      const toolUseBlocks = [
        {
          type: 'tool_use' as const,
          id: 'toolu_1',
          name: 'memory',
          input: { command: 'view', path: '/a' },
        },
        {
          type: 'tool_use' as const,
          id: 'toolu_2',
          name: 'javascript',
          input: { code: '1+1' },
        },
      ];

      setupTwoIterationToolLoop(toolUseBlocks);

      // Track call order to verify both tools are called
      const callOrder: string[] = [];
      vi.mocked(executeClientSideTool).mockImplementation((name: string) => {
        callOrder.push(name);
        return mockToolGenerator({
          content: `Result from ${name}`,
          isError: false,
        });
      });

      const options = createMockOptions({ enabledTools: ['memory', 'javascript'] });
      const { events, result } = await runLoopWithEvents(options, [
        createMockUserMessage('Do both'),
      ]);

      // Both tools should have been called
      expect(executeClientSideTool).toHaveBeenCalledTimes(2);
      expect(callOrder).toContain('memory');
      expect(callOrder).toContain('javascript');

      // All tools should get 'running' status before any completion
      const blockUpdates = events.filter(
        (e): e is Extract<AgenticLoopEvent, { type: 'tool_block_update' }> =>
          e.type === 'tool_block_update'
      );
      const runningUpdates = blockUpdates.filter(e => e.block.status === 'running');
      expect(runningUpdates.length).toBeGreaterThanOrEqual(2);

      // Both tool IDs should have running status
      const runningIds = runningUpdates.map(e => e.toolUseId);
      expect(runningIds).toContain('toolu_1');
      expect(runningIds).toContain('toolu_2');

      expect(result.status).toBe('complete');
    });

    it('staggers parallel calls per throttle group, not across groups', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      // A tool with a 60ms throttle that groups by input.group. Three parallel
      // calls: A, B, A. Same-group (the two A's) should space out by throttleMs;
      // the B call shares no group with them and should launch immediately.
      const THROTTLE = 60;
      const throttleRegistry = {
        get: vi.fn((name: string) => {
          if (name === 'throttled') {
            return {
              complex: false,
              parallelThrottleMs: THROTTLE,
              getParallelThrottleGroup: (input: Record<string, unknown>) => String(input.group),
            };
          }
          return { complex: name === 'minion' };
        }),
      };

      const toolUseBlocks = [
        {
          type: 'tool_use' as const,
          id: 'toolu_1',
          name: 'throttled',
          input: { group: 'A', tag: 'a1' },
        },
        {
          type: 'tool_use' as const,
          id: 'toolu_2',
          name: 'throttled',
          input: { group: 'B', tag: 'b1' },
        },
        {
          type: 'tool_use' as const,
          id: 'toolu_3',
          name: 'throttled',
          input: { group: 'A', tag: 'a2' },
        },
      ];

      setupTwoIterationToolLoop(toolUseBlocks);

      // Record when each generator BODY starts running. executeClientSideTool is
      // called upfront for all blocks; the throttle delays the first .next(), so
      // the body's first statement reflects the stagger.
      const t0 = Date.now();
      const startByTag: Record<string, number> = {};
      let resolveImmediate!: () => void;
      const immediateStarted = new Promise<void>(resolve => {
        resolveImmediate = resolve;
      });
      vi.mocked(executeClientSideTool).mockImplementation((_name, input) => {
        return (async function* () {
          const tag = String((input as Record<string, unknown>).tag);
          startByTag[tag] = Date.now() - t0;
          if ('a1' in startByTag && 'b1' in startByTag) resolveImmediate();
          return { content: 'ok', isError: false };
        })() as ReturnType<typeof executeClientSideTool>;
      });

      const deps = createMockDeps();
      const options = createMockOptions({
        enabledTools: ['throttled'],
        deps: {
          ...deps,
          toolRegistry:
            throttleRegistry as unknown as import('../../tools/clientSideTools').ClientSideToolRegistry,
        },
      });

      const pending = collectAgenticLoop(
        runAgenticLoop(options, [createMockUserMessage('Run three')])
      );
      await immediateStarted;
      expect(startByTag.a2).toBeUndefined();
      await vi.advanceTimersByTimeAsync(THROTTLE);
      const result = await pending;

      expect(result.status).toBe('complete');
      expect(executeClientSideTool).toHaveBeenCalledTimes(3);
      expect(Object.keys(startByTag).sort()).toEqual(['a1', 'a2', 'b1']);
      // Second A call is staggered behind the first by THROTTLE.
      expect(startByTag.a2 - startByTag.a1).toBe(THROTTLE);
      // The B call belongs to a different group and is not held back.
      expect(startByTag.b1 - startByTag.a1).toBe(0);
    });

    it('sends error result for return tool when called in parallel — other tools still execute', async () => {
      const toolUseBlocks = [
        {
          type: 'tool_use' as const,
          id: 'toolu_1',
          name: 'memory',
          input: { command: 'view', path: '/' },
        },
        { type: 'tool_use' as const, id: 'toolu_2', name: 'return', input: { result: 'done' } },
      ];

      setupTwoIterationToolLoop(toolUseBlocks, 'Retrying return');

      vi.mocked(executeClientSideTool).mockImplementation((name: string) => {
        return mockToolGenerator({ content: `Result from ${name}`, isError: false });
      });

      const options = createMockOptions({ enabledTools: ['return', 'memory'] });
      const { events, result } = await runLoopWithEvents(options, [
        createMockUserMessage('Do both'),
      ]);

      // Only memory tool executed (return tool gets error, not executed)
      expect(executeClientSideTool).toHaveBeenCalledTimes(1);
      expect(executeClientSideTool).toHaveBeenCalledWith(
        'memory',
        { command: 'view', path: '/' },
        ['return', 'memory'],
        {},
        expect.objectContaining({ projectId: 'proj_test', chatId: 'chat_test' })
      );

      // Loop continues (no breakLoop) — LLM gets error for return and can retry
      expect(result.status).toBe('complete');

      // Return tool gets an error block update
      const blockUpdates = events.filter(
        (e): e is Extract<AgenticLoopEvent, { type: 'tool_block_update' }> =>
          e.type === 'tool_block_update'
      );
      const returnErrorBlock = blockUpdates.find(
        e => e.toolUseId === 'toolu_2' && e.block.status === 'error'
      );
      expect(returnErrorBlock).toBeDefined();

      // tool_result message IS saved (both return error + memory result)
      const messageCreated = events.filter(e => e.type === 'message_created');
      // assistant + tool_result + final assistant = 3
      expect(messageCreated.length).toBe(3);
    });

    it('deferred return works in parallel — both tools execute, value stored', async () => {
      const toolUseBlocks = [
        {
          type: 'tool_use' as const,
          id: 'toolu_1',
          name: 'memory',
          input: { command: 'view', path: '/' },
        },
        { type: 'tool_use' as const, id: 'toolu_2', name: 'return', input: { result: 'done' } },
      ];

      setupTwoIterationToolLoop(toolUseBlocks, 'Finished');

      vi.mocked(executeClientSideTool).mockImplementation((name: string) => {
        if (name === 'return') {
          return mockToolGenerator({
            content: 'done',
            breakLoop: { returnValue: 'done' },
          });
        }
        return mockToolGenerator({ content: `Result from ${name}`, isError: false });
      });

      const options = createMockOptions({
        enabledTools: ['return', 'memory'],
        deferReturn: 'free-run',
      });
      const { events, result } = await runLoopWithEvents(options, [
        createMockUserMessage('Do both'),
      ]);

      // Both tools should execute (return + memory)
      expect(executeClientSideTool).toHaveBeenCalledTimes(2);
      expect(executeClientSideTool).toHaveBeenCalledWith(
        'return',
        { result: 'done' },
        ['return', 'memory'],
        {},
        expect.objectContaining({ projectId: 'proj_test', chatId: 'chat_test' })
      );
      expect(executeClientSideTool).toHaveBeenCalledWith(
        'memory',
        { command: 'view', path: '/' },
        ['return', 'memory'],
        {},
        expect.objectContaining({ projectId: 'proj_test', chatId: 'chat_test' })
      );

      // Loop continues (deferred, no breakLoop) — LLM sees "Recorded" for return + memory result
      expect(result.status).toBe('complete');
      if (result.status === 'complete') {
        expect(result.returnValue).toBe('done');
      }

      // Two API calls — loop continued after deferred return
      expect(apiService.sendMessageStream).toHaveBeenCalledTimes(2);

      // Return tool gets a 'complete' block update (not error)
      const blockUpdates = events.filter(
        (e): e is Extract<AgenticLoopEvent, { type: 'tool_block_update' }> =>
          e.type === 'tool_block_update'
      );
      const returnBlock = blockUpdates.find(
        e => e.toolUseId === 'toolu_2' && e.block.status === 'complete'
      );
      expect(returnBlock).toBeDefined();
    });

    it('recovers tool_use blocks missing from renderingContent using fullContent', async () => {
      // No tool_use chunks were streamed, so StreamingContentAssembler produces no
      // tool_use blocks; mergeToolUseInputFromFullContent recovers them from fullContent.
      const toolUseBlocks = [
        {
          type: 'tool_use' as const,
          id: 'toolu_1',
          name: 'memory',
          input: { command: 'view', path: '/' },
        },
        { type: 'tool_use' as const, id: 'toolu_2', name: 'return', input: { result: 'val' } },
      ];

      setupTwoIterationToolLoop(toolUseBlocks, 'Done');

      vi.mocked(executeClientSideTool).mockImplementation((name: string) => {
        if (name === 'return') {
          return mockToolGenerator({ content: 'val', breakLoop: { returnValue: 'val' } });
        }
        return mockToolGenerator({ content: 'ok', isError: false });
      });

      const options = createMockOptions({
        enabledTools: ['return', 'memory'],
        deferReturn: 'free-run',
      });
      const { events } = await runLoopWithEvents(options, [createMockUserMessage('Go')]);

      // Find the first assistant message (from the tool_use iteration)
      const assistantMsgs = events
        .filter(
          (e): e is Extract<AgenticLoopEvent, { type: 'message_created' }> =>
            e.type === 'message_created' && e.message.role === 'assistant'
        )
        .map(e => e.message);
      expect(assistantMsgs.length).toBeGreaterThanOrEqual(1);

      const firstAssistant = assistantMsgs[0];
      const rendering = firstAssistant.content
        .renderingContent as import('../../../protocol/types/content').RenderingBlockGroup[];

      const backstageBlocks = rendering
        .filter(g => g.category === 'backstage')
        .flatMap(g => g.blocks)
        .filter(b => b.type === 'tool_use');

      expect(backstageBlocks).toHaveLength(2);
      expect(
        backstageBlocks.map(
          b => (b as import('../../../protocol/types/content').ToolUseRenderBlock).id
        )
      ).toEqual(expect.arrayContaining(['toolu_1', 'toolu_2']));
    });

    it('handles one tool error alongside a successful tool', async () => {
      const toolUseBlocks = [
        {
          type: 'tool_use' as const,
          id: 'toolu_1',
          name: 'memory',
          input: { command: 'view', path: '/a' },
        },
        {
          type: 'tool_use' as const,
          id: 'toolu_2',
          name: 'javascript',
          input: { code: 'throw new Error("boom")' },
        },
      ];

      setupTwoIterationToolLoop(toolUseBlocks, 'Handled');

      vi.mocked(executeClientSideTool).mockImplementation((name: string) => {
        if (name === 'javascript') {
          return mockToolGenerator({ content: 'Error: boom', isError: true });
        }
        return mockToolGenerator({ content: 'Files listed', isError: false });
      });

      const options = createMockOptions({ enabledTools: ['memory', 'javascript'] });
      const { events, result } = await runLoopWithEvents(options, [
        createMockUserMessage('Do both'),
      ]);

      // Both tools executed
      expect(executeClientSideTool).toHaveBeenCalledTimes(2);

      // Both tools should have completion block updates
      const blockUpdates = events.filter(
        (e): e is Extract<AgenticLoopEvent, { type: 'tool_block_update' }> =>
          e.type === 'tool_block_update'
      );

      // Find completion blocks (not 'running' status)
      const completionBlocks = blockUpdates.filter(
        e => e.block.status === 'complete' || e.block.status === 'error'
      );
      expect(completionBlocks).toHaveLength(2);

      const errorBlock = completionBlocks.find(e => e.block.status === 'error');
      const successBlock = completionBlocks.find(e => e.block.status === 'complete');
      expect(errorBlock?.toolUseId).toBe('toolu_2');
      expect(successBlock?.toolUseId).toBe('toolu_1');

      // Loop continues after tool error
      expect(result.status).toBe('complete');
    });

    it('interleaves streaming events from parallel tools', async () => {
      const toolUseBlocks = [
        { type: 'tool_use' as const, id: 'toolu_1', name: 'minion_a', input: { message: 'a' } },
        { type: 'tool_use' as const, id: 'toolu_2', name: 'minion_b', input: { message: 'b' } },
      ];

      vi.mocked(apiService.sendMessageStream).mockReturnValue(
        createMockStream([], makeToolUseResult(toolUseBlocks)) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue(toolUseBlocks);

      // Create generators that yield streaming events before completing
      const delta: import('../../../protocol/types').ToolGroupsDelta = {
        kind: 'init',
        infoGroup: { category: 'backstage', blocks: [{ type: 'tool_info', input: 'go' }] },
        accumulatedGroups: [],
        streamingGroups: [{ category: 'text', blocks: [{ type: 'text', text: 'progress' }] }],
      };

      vi.mocked(executeClientSideTool).mockImplementation((name: string) => {
        async function* gen(): AsyncGenerator<
          import('../../../protocol/types').ToolStreamEvent,
          import('../../../protocol/types').ToolResult
        > {
          yield { type: 'groups_delta', delta };
          return { content: `Done ${name}`, isError: false, breakLoop: { returnValue: 'stop' } };
        }
        return gen();
      });

      const options = createMockOptions({ enabledTools: ['minion_a', 'minion_b'] });
      const { events } = await runLoopWithEvents(options, [createMockUserMessage('Do both')]);

      const blockUpdates = events.filter(e => e.type === 'tool_block_update');
      // 2 running + 2 completion; streaming rides tool_groups_delta instead
      expect(blockUpdates.length).toBe(4);

      const groupDeltas = events.filter(
        (e): e is Extract<AgenticLoopEvent, { type: 'tool_groups_delta' }> =>
          e.type === 'tool_groups_delta'
      );
      expect(groupDeltas.map(e => e.toolUseId).sort()).toEqual(['toolu_1', 'toolu_2']);
      for (const e of groupDeltas) expect(e.delta).toBe(delta);
    });

    it('executes simple tools before complex tools (phased execution)', async () => {
      const toolUseBlocks = [
        {
          type: 'tool_use' as const,
          id: 'toolu_1',
          name: 'memory',
          input: { command: 'view', path: '/' },
        },
        {
          type: 'tool_use' as const,
          id: 'toolu_2',
          name: 'minion',
          input: { message: 'do something' },
        },
        {
          type: 'tool_use' as const,
          id: 'toolu_3',
          name: 'javascript',
          input: { code: '1+1' },
        },
      ];

      setupTwoIterationToolLoop(toolUseBlocks);

      // Track execution order across phases
      const executionOrder: string[] = [];
      vi.mocked(executeClientSideTool).mockImplementation((name: string) => {
        executionOrder.push(name);
        return mockToolGenerator({
          content: `Result from ${name}`,
          isError: false,
        });
      });

      const options = createMockOptions({ enabledTools: ['memory', 'minion', 'javascript'] });
      const { events, result } = await runLoopWithEvents(options, [
        createMockUserMessage('Do all three'),
      ]);

      // All three tools should execute
      expect(executeClientSideTool).toHaveBeenCalledTimes(3);

      // Simple tools (memory, javascript) run before complex (minion)
      const minionIndex = executionOrder.indexOf('minion');
      const memoryIndex = executionOrder.indexOf('memory');
      const jsIndex = executionOrder.indexOf('javascript');
      expect(memoryIndex).toBeLessThan(minionIndex);
      expect(jsIndex).toBeLessThan(minionIndex);

      // All tools get running/completion block updates
      const blockUpdates = events.filter(
        (e): e is Extract<AgenticLoopEvent, { type: 'tool_block_update' }> =>
          e.type === 'tool_block_update'
      );
      const completionBlocks = blockUpdates.filter(
        e => e.block.status === 'complete' || e.block.status === 'error'
      );
      expect(completionBlocks).toHaveLength(3);

      expect(result.status).toBe('complete');
    });

    it('skips tool_result message when single return tool triggers breakLoop', async () => {
      const toolUseBlocks = [
        { type: 'tool_use' as const, id: 'toolu_1', name: 'return', input: { result: 'answer' } },
      ];

      vi.mocked(apiService.sendMessageStream).mockReturnValue(
        createMockStream([], makeToolUseResult(toolUseBlocks)) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue(toolUseBlocks);

      vi.mocked(executeClientSideTool).mockImplementation(() =>
        mockToolGenerator({
          content: 'answer',
          breakLoop: { returnValue: 'answer' },
        })
      );

      const options = createMockOptions({ enabledTools: ['return'] });
      const { events, result } = await runLoopWithEvents(options, [
        createMockUserMessage('Finish up'),
      ]);

      expect(result.status).toBe('complete');
      if (result.status === 'complete') {
        expect(result.returnValue).toBe('answer');
      }

      // No tool_result message saved — breakLoop skips it
      const msgCreatedEvents = events.filter(e => e.type === 'message_created');
      // Only assistant message
      expect(msgCreatedEvents.length).toBe(1);

      // messages: user + assistant = 2 (no tool_result)
      expect(result.messages).toHaveLength(2);
    });

    it('deferred return: solo return stores value and loop continues', async () => {
      // Iteration 1: return tool called → deferred, continues
      // Iteration 2: normal end_turn response
      const returnToolBlocks = [
        {
          type: 'tool_use' as const,
          id: 'toolu_ret',
          name: 'return',
          input: { result: 'answer42' },
        },
      ];

      setupTwoIterationToolLoop(returnToolBlocks, 'Cleanup done');

      vi.mocked(executeClientSideTool).mockImplementation(() =>
        mockToolGenerator({
          content: 'answer42',
          breakLoop: { returnValue: 'answer42' },
        })
      );

      const options = createMockOptions({
        enabledTools: ['return'],
        deferReturn: 'free-run',
      });
      const { events, result } = await runLoopWithEvents(options, [
        createMockUserMessage('Do task'),
      ]);

      expect(result.status).toBe('complete');
      if (result.status === 'complete') {
        expect(result.returnValue).toBe('answer42');
      }

      // Should have TWO API calls (loop didn't break after return tool)
      expect(apiService.sendMessageStream).toHaveBeenCalledTimes(2);

      // The deferred return should produce a tool_result message with "Result stored" content
      const msgCreatedEvents = events
        .filter(
          (e): e is Extract<AgenticLoopEvent, { type: 'message_created' }> =>
            e.type === 'message_created'
        )
        .map(e => e.message);

      // user + assistant(tool_use) + tool_result(stored) + assistant(final) = 4
      expect(result.messages).toHaveLength(4);

      // The tool_result message should exist (not skipped like non-deferred)
      expect(msgCreatedEvents.length).toBe(3); // assistant + tool_result + assistant
    });

    it('auto-ack return: solo return creates tool result + assistant ack message and breaks loop', async () => {
      const returnToolBlocks = [
        {
          type: 'tool_use' as const,
          id: 'toolu_ret_ack',
          name: 'return',
          input: { result: 'ack_result' },
        },
      ];

      setupMultiIterationMock(
        [createMockStream([], makeToolUseResult(returnToolBlocks))],
        [returnToolBlocks]
      );

      vi.mocked(executeClientSideTool).mockReturnValue(
        mockToolGenerator({
          content: 'ack_result',
          breakLoop: { returnValue: 'ack_result' },
        })
      );

      const options = createMockOptions({
        enabledTools: ['return'],
        deferReturn: 'auto-ack',
        autoAckMessage: 'Understood.',
      });
      const { events, result } = await runLoopWithEvents(options, [
        createMockUserMessage('Do task'),
      ]);

      expect(result.status).toBe('complete');
      if (result.status === 'complete') {
        expect(result.returnValue).toBe('ack_result');
      }

      // Only ONE API call — loop breaks after auto-ack return
      expect(apiService.sendMessageStream).toHaveBeenCalledTimes(1);

      const msgCreatedEvents = events
        .filter(
          (e): e is Extract<AgenticLoopEvent, { type: 'message_created' }> =>
            e.type === 'message_created'
        )
        .map(e => e.message);

      // assistant(tool_use) + tool_result + assistant(ack) = 3 messages created
      expect(msgCreatedEvents.length).toBe(3);

      // Last created message should be the synthetic assistant ack
      const ackMsg = msgCreatedEvents[msgCreatedEvents.length - 1];
      expect(ackMsg.role).toBe('assistant');
      expect(ackMsg.content.content).toBe('Understood.');
    });

    it('auto-ack return in parallel: resolves alongside other tools then breaks', async () => {
      const toolUseBlocks = [
        {
          type: 'tool_use' as const,
          id: 'toolu_ret_p',
          name: 'return',
          input: { result: 'parallel_ack' },
        },
        {
          type: 'tool_use' as const,
          id: 'toolu_mem_p',
          name: 'memory',
          input: { action: 'read', key: 'x' },
        },
      ];

      setupMultiIterationMock(
        [createMockStream([], makeToolUseResult(toolUseBlocks))],
        [toolUseBlocks]
      );

      vi.mocked(executeClientSideTool).mockImplementation(name => {
        if (name === 'return') {
          return mockToolGenerator({
            content: 'parallel_ack',
            breakLoop: { returnValue: 'parallel_ack' },
          });
        }
        return mockToolGenerator({ content: 'memory_result' });
      });

      const options = createMockOptions({
        enabledTools: ['return', 'memory'],
        deferReturn: 'auto-ack',
        autoAckMessage: 'Got it.',
      });
      const { events, result } = await runLoopWithEvents(options, [
        createMockUserMessage('Do both'),
      ]);

      expect(result.status).toBe('complete');
      if (result.status === 'complete') {
        expect(result.returnValue).toBe('parallel_ack');
      }

      // Only ONE API call — loop breaks after auto-ack parallel return
      expect(apiService.sendMessageStream).toHaveBeenCalledTimes(1);

      const msgCreatedEvents = events
        .filter(
          (e): e is Extract<AgenticLoopEvent, { type: 'message_created' }> =>
            e.type === 'message_created'
        )
        .map(e => e.message);

      // Last created message should be the synthetic assistant ack
      const ackMsg = msgCreatedEvents[msgCreatedEvents.length - 1];
      expect(ackMsg.role).toBe('assistant');
      expect(ackMsg.content.content).toBe('Got it.');
    });

    it('deferred return: second call returns error and keeps first value', async () => {
      // Two iterations with return tool calls, then final response.
      // The second call should be rejected — first stored value is kept.
      const returnBlock1 = [
        { type: 'tool_use' as const, id: 'toolu_r1', name: 'return', input: { result: 'first' } },
      ];
      const returnBlock2 = [
        { type: 'tool_use' as const, id: 'toolu_r2', name: 'return', input: { result: 'second' } },
      ];

      const toolUseResult1 = {
        textContent: '',
        fullContent: returnBlock1,
        stopReason: 'tool_use',
        inputTokens: 80,
        outputTokens: 40,
      };
      const toolUseResult2 = {
        textContent: '',
        fullContent: returnBlock2,
        stopReason: 'tool_use',
        inputTokens: 90,
        outputTokens: 45,
      };
      const finalResult = {
        textContent: 'Done',
        fullContent: [{ type: 'text', text: 'Done' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      setupMultiIterationMock(
        [
          createMockStream([], toolUseResult1),
          createMockStream([], toolUseResult2),
          createMockStream([], finalResult),
        ],
        [returnBlock1, returnBlock2, []]
      );

      let callCount = 0;
      vi.mocked(executeClientSideTool).mockImplementation(() => {
        callCount++;
        const val = callCount === 1 ? 'first' : 'second';
        return mockToolGenerator({
          content: val,
          breakLoop: { returnValue: val },
        });
      });

      const options = createMockOptions({
        enabledTools: ['return'],
        deferReturn: 'free-run',
      });
      const context = [createMockUserMessage('Do task')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('complete');
      if (result.status === 'complete') {
        // First value is preserved — second call was rejected
        expect(result.returnValue).toBe('first');
      }

      // Three API calls (loop continued through both return calls)
      expect(apiService.sendMessageStream).toHaveBeenCalledTimes(3);
      // executeClientSideTool only called once — second call is rejected before execution
      expect(callCount).toBe(1);

      // The duplicate rejection builds the tool_result directly (not via executeClientSideTool).
      // The third sendMessageStream call receives context with the duplicate-error tool_result.
      const streamCalls = vi.mocked(apiService.sendMessageStream).mock.calls;
      const thirdCallMessages = streamCalls[2][0] as Array<{
        role: string;
        content: { toolResults?: Array<{ content: string; is_error?: boolean }> };
      }>;
      const dupMsg = thirdCallMessages.find(m => m.content.toolResults?.some(tr => tr.is_error));
      expect(dupMsg).toBeDefined();
      expect(dupMsg!.content.toolResults![0].is_error).toBe(true);
      expect(dupMsg!.content.toolResults![0].content).toBe(
        'The previous return has been recorded already. Please stop and user will call back.'
      );
    });

    it('deferred return: parallel return+memory then solo duplicate next message', async () => {
      // Iteration 1: return + memory in parallel (deferred) → stores value, loop continues
      // Iteration 2: solo return again → duplicate error, NOT executed
      // Iteration 3: end_turn → final result has first stored value
      const parallelBlocks = [
        {
          type: 'tool_use' as const,
          id: 'toolu_m1',
          name: 'memory',
          input: { command: 'view', path: '/' },
        },
        {
          type: 'tool_use' as const,
          id: 'toolu_r1',
          name: 'return',
          input: { result: 'first' },
        },
      ];
      const soloReturnBlock = [
        {
          type: 'tool_use' as const,
          id: 'toolu_r2',
          name: 'return',
          input: { result: 'second' },
        },
      ];

      const iter1Result = {
        textContent: '',
        fullContent: parallelBlocks,
        stopReason: 'tool_use',
        inputTokens: 80,
        outputTokens: 40,
      };
      const iter2Result = {
        textContent: '',
        fullContent: soloReturnBlock,
        stopReason: 'tool_use',
        inputTokens: 90,
        outputTokens: 45,
      };
      const iter3Result = {
        textContent: 'Final',
        fullContent: [{ type: 'text', text: 'Final' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      setupMultiIterationMock(
        [
          createMockStream([], iter1Result),
          createMockStream([], iter2Result),
          createMockStream([], iter3Result),
        ],
        [parallelBlocks, soloReturnBlock, []]
      );

      vi.mocked(executeClientSideTool).mockImplementation((name: string) => {
        if (name === 'return') {
          return mockToolGenerator({
            content: 'first',
            breakLoop: { returnValue: 'first' },
          });
        }
        return mockToolGenerator({ content: 'memory ok', isError: false });
      });

      const options = createMockOptions({
        enabledTools: ['return', 'memory'],
        deferReturn: 'free-run',
      });
      const context = [createMockUserMessage('Do task')];

      const events: AgenticLoopEvent[] = [];
      const gen = runAgenticLoop(options, context);
      let result: IteratorResult<AgenticLoopEvent, AgenticLoopResult>;
      do {
        result = await gen.next();
        if (!result.done) events.push(result.value);
      } while (!result.done);

      expect(result.value.status).toBe('complete');
      if (result.value.status === 'complete') {
        expect(result.value.returnValue).toBe('first');
      }

      // return + memory executed in iteration 1; duplicate rejected in iteration 2
      expect(executeClientSideTool).toHaveBeenCalledTimes(2);
      expect(executeClientSideTool).toHaveBeenCalledWith(
        'return',
        { result: 'first' },
        ['return', 'memory'],
        {},
        expect.objectContaining({ projectId: 'proj_test', chatId: 'chat_test' })
      );
      expect(executeClientSideTool).toHaveBeenCalledWith(
        'memory',
        { command: 'view', path: '/' },
        ['return', 'memory'],
        {},
        expect.objectContaining({ projectId: 'proj_test', chatId: 'chat_test' })
      );

      // 3 API calls
      expect(apiService.sendMessageStream).toHaveBeenCalledTimes(3);

      // Solo duplicate path builds tool_result message directly (no tool_block_update).
      // The third sendMessageStream call receives context containing the duplicate-error tool_result.
      const streamCalls = vi.mocked(apiService.sendMessageStream).mock.calls;
      const thirdCallMessages = streamCalls[2][0] as Array<{
        role: string;
        content: { toolResults?: Array<{ content: string; is_error?: boolean }> };
      }>;
      const dupMsg = thirdCallMessages.find(m => m.content.toolResults?.some(tr => tr.is_error));
      expect(dupMsg).toBeDefined();
      expect(dupMsg!.content.toolResults![0].is_error).toBe(true);
      expect(dupMsg!.content.toolResults![0].content).toBe(
        'The previous return has been recorded already. Please stop and user will call back.'
      );
    });

    it('deferred return: empty string stores correctly and blocks duplicate', async () => {
      // Iteration 1: solo return with "" (empty string) → deferred, stores ""
      // Iteration 2: solo return again → duplicate error, not executed
      // Iteration 3: end_turn → final result has ""
      const returnBlock1 = [
        {
          type: 'tool_use' as const,
          id: 'toolu_e1',
          name: 'return',
          input: { result: '' },
        },
      ];
      const returnBlock2 = [
        {
          type: 'tool_use' as const,
          id: 'toolu_e2',
          name: 'return',
          input: { result: 'overwrite' },
        },
      ];

      const iter1Result = {
        textContent: '',
        fullContent: returnBlock1,
        stopReason: 'tool_use',
        inputTokens: 80,
        outputTokens: 40,
      };
      const iter2Result = {
        textContent: '',
        fullContent: returnBlock2,
        stopReason: 'tool_use',
        inputTokens: 90,
        outputTokens: 45,
      };
      const iter3Result = {
        textContent: 'Done',
        fullContent: [{ type: 'text', text: 'Done' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      setupMultiIterationMock(
        [
          createMockStream([], iter1Result),
          createMockStream([], iter2Result),
          createMockStream([], iter3Result),
        ],
        [returnBlock1, returnBlock2, []]
      );

      vi.mocked(executeClientSideTool).mockImplementation(() =>
        mockToolGenerator({
          content: '',
          breakLoop: { returnValue: '' },
        })
      );

      const options = createMockOptions({
        enabledTools: ['return'],
        deferReturn: 'free-run',
      });
      const context = [createMockUserMessage('Do task')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('complete');
      if (result.status === 'complete') {
        // Empty string is preserved, not overwritten
        expect(result.returnValue).toBe('');
      }

      // Only first call executed — second rejected before execution
      expect(executeClientSideTool).toHaveBeenCalledTimes(1);
      // 3 API calls
      expect(apiService.sendMessageStream).toHaveBeenCalledTimes(3);

      // Verify duplicate error content via the third sendMessageStream call's context
      const streamCalls = vi.mocked(apiService.sendMessageStream).mock.calls;
      const thirdCallMessages = streamCalls[2][0] as Array<{
        role: string;
        content: { toolResults?: Array<{ content: string; is_error?: boolean }> };
      }>;
      const dupMsg = thirdCallMessages.find(m => m.content.toolResults?.some(tr => tr.is_error));
      expect(dupMsg).toBeDefined();
      expect(dupMsg!.content.toolResults![0].is_error).toBe(true);
      expect(dupMsg!.content.toolResults![0].content).toBe(
        'The previous return has been recorded already. Please stop and user will call back.'
      );
    });

    it('deferred return: pre-loop pending blocks store value and continue', async () => {
      const pendingReturnBlocks = [
        {
          type: 'tool_use' as const,
          id: 'toolu_p',
          name: 'return',
          input: { result: 'pending-val' },
        },
      ];

      const finalResult = {
        textContent: 'After pending',
        fullContent: [{ type: 'text', text: 'After pending' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      vi.mocked(apiService.sendMessageStream).mockReturnValue(
        createMockStream([], finalResult) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      vi.mocked(executeClientSideTool).mockImplementation(() =>
        mockToolGenerator({
          content: 'pending-val',
          breakLoop: { returnValue: 'pending-val' },
        })
      );

      const options = createMockOptions({
        enabledTools: ['return'],
        deferReturn: 'free-run',
        pendingToolUseBlocks: pendingReturnBlocks,
      });
      const context = [createMockUserMessage('Continue')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('complete');
      if (result.status === 'complete') {
        expect(result.returnValue).toBe('pending-val');
      }

      // API should still be called (loop continued after deferred return)
      expect(apiService.sendMessageStream).toHaveBeenCalledTimes(1);
    });

    it('deferred return: custom returnAckMessage and returnDuplicateMessage are used', async () => {
      const returnBlock1 = [
        { type: 'tool_use' as const, id: 'toolu_r1', name: 'return', input: { result: 'first' } },
      ];
      const returnBlock2 = [
        { type: 'tool_use' as const, id: 'toolu_r2', name: 'return', input: { result: 'second' } },
      ];

      const toolUseResult1 = {
        textContent: '',
        fullContent: returnBlock1,
        stopReason: 'tool_use',
        inputTokens: 80,
        outputTokens: 40,
      };
      const toolUseResult2 = {
        textContent: '',
        fullContent: returnBlock2,
        stopReason: 'tool_use',
        inputTokens: 90,
        outputTokens: 45,
      };
      const finalResult = {
        textContent: 'Done',
        fullContent: [{ type: 'text', text: 'Done' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      setupMultiIterationMock(
        [
          createMockStream([], toolUseResult1),
          createMockStream([], toolUseResult2),
          createMockStream([], finalResult),
        ],
        [returnBlock1, returnBlock2, []]
      );

      vi.mocked(executeClientSideTool).mockImplementation(() =>
        mockToolGenerator({
          content: 'first',
          breakLoop: { returnValue: 'first' },
        })
      );

      const customAck = 'Got it, proceed with cleanup.';
      const customDuplicate = 'Already captured — no more returns.';

      const options = createMockOptions({
        enabledTools: ['return'],
        deferReturn: 'free-run',
        returnAckMessage: customAck,
        returnDuplicateMessage: customDuplicate,
      });
      const context = [createMockUserMessage('Do task')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));
      expect(result.status).toBe('complete');

      type MsgShape = {
        role: string;
        content: { toolResults?: Array<{ content: string; is_error?: boolean }> };
      };
      const streamCalls = vi.mocked(apiService.sendMessageStream).mock.calls;

      // Second sendMessageStream call receives context with ack tool_result
      const secondCallMessages = streamCalls[1][0] as MsgShape[];
      const ackMsg = secondCallMessages.find(m => m.content.toolResults?.length);
      expect(ackMsg).toBeDefined();
      expect(ackMsg!.content.toolResults![0].content).toBe(customAck);
      expect(ackMsg!.content.toolResults![0].is_error).toBeUndefined();

      // Third sendMessageStream call receives context with duplicate-error tool_result
      const thirdCallMessages = streamCalls[2][0] as MsgShape[];
      const dupMsg = thirdCallMessages.find(m => m.content.toolResults?.some(tr => tr.is_error));
      expect(dupMsg).toBeDefined();
      expect(dupMsg!.content.toolResults![0].content).toBe(customDuplicate);
      expect(dupMsg!.content.toolResults![0].is_error).toBe(true);
    });

    it('propagates checkpoint boundary to sendMessageStream on auto-continued iteration', async () => {
      // Iteration 1: tool_use with checkpoint tool → checkpointSet = true
      // Iteration 1 continued: end_turn → auto-continue triggers
      // Iteration 2 (auto-continued): sendMessageStream should receive computed checkpoint boundary

      // Use counter-based IDs so we can distinguish the tool_use assistant from end_turn assistant
      let idCounter = 0;
      const { generateUniqueId } = await import('../../../protocol/idGenerator');
      vi.mocked(generateUniqueId).mockImplementation(prefix => `${prefix}_${++idCounter}`);

      const checkpointToolBlocks = [
        { type: 'tool_use' as const, id: 'toolu_ckpt', name: 'checkpoint', input: {} },
      ];

      // Iter 1 stream: tool_use response
      const toolUseResult = {
        textContent: '',
        fullContent: checkpointToolBlocks,
        stopReason: 'tool_use',
        inputTokens: 100,
        outputTokens: 50,
      };

      // Iter 1 continued stream: end_turn → triggers checkpoint auto-continue
      const endTurnResult = {
        textContent: 'checkpoint set',
        fullContent: [{ type: 'text', text: 'checkpoint set' }],
        stopReason: 'end_turn',
        inputTokens: 110,
        outputTokens: 55,
      };

      // Iter 2 stream (auto-continued): final response
      const finalResult = {
        textContent: 'Continuing after checkpoint',
        fullContent: [{ type: 'text', text: 'Continuing after checkpoint' }],
        stopReason: 'end_turn',
        inputTokens: 120,
        outputTokens: 60,
      };

      setupMultiIterationMock(
        [
          createMockStream([], toolUseResult),
          createMockStream([], endTurnResult),
          createMockStream([], finalResult),
        ],
        [checkpointToolBlocks, [], []]
      );

      // Checkpoint tool returns with checkpoint flag
      vi.mocked(executeClientSideTool).mockImplementation(() =>
        mockToolGenerator({
          content: 'Checkpoint created',
          isError: false,
          checkpoint: true,
        })
      );

      const options = createMockOptions({
        enabledTools: ['checkpoint'],
        toolOptions: { checkpoint: {} },
        // No initial checkpointMessageIds — simulates first checkpoint
      });
      const context = [createMockUserMessage('Do a long task')];

      const events: AgenticLoopEvent[] = [];
      const gen = runAgenticLoop(options, context);
      let result: IteratorResult<AgenticLoopEvent, AgenticLoopResult>;
      do {
        result = await gen.next();
        if (!result.done) events.push(result.value);
      } while (!result.done);

      expect(result.value.status).toBe('complete');

      // checkpoint_set event should have been yielded
      const checkpointEvents = events.filter(
        (e): e is Extract<AgenticLoopEvent, { type: 'checkpoint_set' }> =>
          e.type === 'checkpoint_set'
      );
      expect(checkpointEvents).toHaveLength(1);
      const checkpointMsgId = checkpointEvents[0].messageId;

      // The checkpoint ID should point to the FIRST assistant message (tool_use),
      // not the second (end_turn). The first assistant msg gets ID 'msg_assistant_1'.
      expect(checkpointMsgId).toBe('msg_assistant_1');

      // sendMessageStream called 3 times: iter1 (tool_use), iter1b (end_turn), iter2 (final)
      expect(apiService.sendMessageStream).toHaveBeenCalledTimes(3);

      // The third call (auto-continued iteration) should have checkpointMessageId set
      const thirdCallOptions = vi.mocked(apiService.sendMessageStream).mock.calls[2][3];
      expect(thirdCallOptions.checkpointMessageId).toBe(checkpointMsgId);

      // The first call should NOT have checkpointMessageId (it was undefined)
      const firstCallOptions = vi.mocked(apiService.sendMessageStream).mock.calls[0][3];
      expect(firstCallOptions.checkpointMessageId).toBeUndefined();
    });

    it('accumulates tool-incurred costs and yields tokens_consumed for them', async () => {
      const toolUseBlocks = [
        { type: 'tool_use' as const, id: 'toolu_1', name: 'minion', input: { message: 'task' } },
      ];

      const toolUseResult = {
        textContent: '',
        fullContent: toolUseBlocks,
        stopReason: 'tool_use',
        inputTokens: 100,
        outputTokens: 50,
      };

      const finalResult = {
        textContent: 'Done!',
        fullContent: [{ type: 'text', text: 'Done!' }],
        stopReason: 'end_turn',
        inputTokens: 120,
        outputTokens: 60,
      };

      setupMultiIterationMock(
        [createMockStream([], toolUseResult), createMockStream([], finalResult)],
        [toolUseBlocks, []]
      );

      // Tool returns with tokenTotals (simulating a minion sub-agent)
      const minionTotals = {
        inputTokens: 500,
        outputTokens: 200,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        webSearchCount: 0,
        cost: 0.042,
        costUnreliable: false,
      };

      vi.mocked(executeClientSideTool).mockImplementation(() =>
        mockToolGenerator({
          content: 'Task done',
          isError: false,
          tokenTotals: minionTotals,
        })
      );

      const options = createMockOptions({ enabledTools: ['minion'] });
      const context = [createMockUserMessage('Delegate task')];

      const events: AgenticLoopEvent[] = [];
      const gen = runAgenticLoop(options, context);
      let result: IteratorResult<AgenticLoopEvent, AgenticLoopResult>;
      do {
        result = await gen.next();
        if (!result.done) events.push(result.value);
      } while (!result.done);

      // tokens_consumed should be yielded twice: once for the API call, once for tool costs
      const tokenEvents = events.filter(
        (e): e is Extract<AgenticLoopEvent, { type: 'tokens_consumed' }> =>
          e.type === 'tokens_consumed'
      );
      expect(tokenEvents.length).toBeGreaterThanOrEqual(2);

      // The tool cost event should contain the minion's totals and isToolCost flag
      const toolCostEvent = tokenEvents.find(e => e.tokens.cost === 0.042);
      expect(toolCostEvent).toBeDefined();
      expect(toolCostEvent!.isToolCost).toBe(true);
      expect(toolCostEvent!.tokens.inputTokens).toBe(500);
      expect(toolCostEvent!.tokens.outputTokens).toBe(200);

      // Direct API cost events should not have isToolCost
      const apiCostEvents = tokenEvents.filter(e => e.tokens.cost !== 0.042);
      for (const apiEvent of apiCostEvents) {
        expect(apiEvent.isToolCost).toBeUndefined();
      }

      // Overall totals should include both API and tool costs
      const finalValue = result.value;
      expect(finalValue.tokens.inputTokens).toBe(100 + 500 + 120); // api1 + tool + api2
      expect(finalValue.tokens.outputTokens).toBe(50 + 200 + 60);
      expect(finalValue.tokens.cost).toBeCloseTo(0.001 + 0.042 + 0.001, 6); // mock calculateCost returns 0.001

      // Tool result message should have metadata with tool costs
      const toolResultMsg = finalValue.messages.find(
        m => m.role === 'user' && m.metadata?.messageCost
      );
      expect(toolResultMsg).toBeDefined();
      expect(toolResultMsg!.metadata!.messageCost).toBe(0.042);
      expect(toolResultMsg!.metadata!.inputTokens).toBe(500);
    });

    it('passes keepSegments boundary when multiple checkpoints exist', async () => {
      // Pre-seed 3 checkpoint IDs. With keepSegments=1, boundary should be checkpointMessageIds[1]
      // (index = max(0, 3-1-1) = 1)
      let idCounter = 0;
      const { generateUniqueId } = await import('../../../protocol/idGenerator');
      vi.mocked(generateUniqueId).mockImplementation(prefix => `${prefix}_${++idCounter}`);

      const finalResult = {
        textContent: 'ok',
        fullContent: [{ type: 'text', text: 'ok' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      vi.mocked(apiService.sendMessageStream).mockReturnValue(
        createMockStream([], finalResult) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions({
        checkpointMessageIds: ['cp_1', 'cp_2', 'cp_3'],
        toolOptions: { checkpoint: { keepSegments: 1 } },
      });
      const context = [createMockUserMessage('test')];

      await collectAgenticLoop(runAgenticLoop(options, context));

      const callOptions = vi.mocked(apiService.sendMessageStream).mock.calls[0][3];
      // boundary = checkpointMessageIds[max(0, 3-1-1)] = checkpointMessageIds[1] = 'cp_2'
      expect(callOptions.checkpointMessageId).toBe('cp_2');
    });

    it('passes latest checkpoint when keepSegments is 0', async () => {
      const finalResult = {
        textContent: 'ok',
        fullContent: [{ type: 'text', text: 'ok' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      vi.mocked(apiService.sendMessageStream).mockReturnValue(
        createMockStream([], finalResult) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions({
        checkpointMessageIds: ['cp_1', 'cp_2', 'cp_3'],
        toolOptions: { checkpoint: { keepSegments: 0 } },
      });
      const context = [createMockUserMessage('test')];

      await collectAgenticLoop(runAgenticLoop(options, context));

      const callOptions = vi.mocked(apiService.sendMessageStream).mock.calls[0][3];
      // boundary = checkpointMessageIds[max(0, 3-1-0)] = checkpointMessageIds[2] = 'cp_3'
      expect(callOptions.checkpointMessageId).toBe('cp_3');
    });

    it('handles keepSegments larger than checkpoint count gracefully', async () => {
      const finalResult = {
        textContent: 'ok',
        fullContent: [{ type: 'text', text: 'ok' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      vi.mocked(apiService.sendMessageStream).mockReturnValue(
        createMockStream([], finalResult) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions({
        checkpointMessageIds: ['cp_1'],
        toolOptions: { checkpoint: { keepSegments: 10 } },
      });
      const context = [createMockUserMessage('test')];

      await collectAgenticLoop(runAgenticLoop(options, context));

      const callOptions = vi.mocked(apiService.sendMessageStream).mock.calls[0][3];
      // boundary = checkpointMessageIds[max(0, 1-1-10)] = checkpointMessageIds[0] = 'cp_1'
      expect(callOptions.checkpointMessageId).toBe('cp_1');
    });

    it('does not pass checkpointMessageId when checkpointMessageIds is empty', async () => {
      const finalResult = {
        textContent: 'ok',
        fullContent: [{ type: 'text', text: 'ok' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      vi.mocked(apiService.sendMessageStream).mockReturnValue(
        createMockStream([], finalResult) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions({
        // No checkpointMessageIds — checkpoint tool disabled or no checkpoints yet
      });
      const context = [createMockUserMessage('test')];

      await collectAgenticLoop(runAgenticLoop(options, context));

      const callOptions = vi.mocked(apiService.sendMessageStream).mock.calls[0][3];
      expect(callOptions.checkpointMessageId).toBeUndefined();
    });

    it('disables tidy when keepSegments is -1 (keep all)', async () => {
      const finalResult = {
        textContent: 'ok',
        fullContent: [{ type: 'text', text: 'ok' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      vi.mocked(apiService.sendMessageStream).mockReturnValue(
        createMockStream([], finalResult) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions({
        checkpointMessageIds: ['cp_1', 'cp_2', 'cp_3'],
        toolOptions: { checkpoint: { keepSegments: -1 } },
      });
      const context = [createMockUserMessage('test')];

      await collectAgenticLoop(runAgenticLoop(options, context));

      const callOptions = vi.mocked(apiService.sendMessageStream).mock.calls[0][3];
      // keepSegments=-1 disables tidy entirely
      expect(callOptions.checkpointMessageId).toBeUndefined();
    });

    it('tidies grep blocks unless tidyGrep is false', async () => {
      const finalResult = {
        textContent: 'ok',
        fullContent: [{ type: 'text', text: 'ok' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };
      vi.mocked(apiService.sendMessageStream).mockReturnValue(
        createMockStream([], finalResult) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);
      const context = [createMockUserMessage('test')];

      // Saved before tidyGrep existed: the unset option counts as on.
      await collectAgenticLoop(
        runAgenticLoop(
          createMockOptions({
            checkpointMessageIds: ['cp_1'],
            toolOptions: { checkpoint: { keepSegments: 0, tidyFilesystem: true } },
          }),
          context
        )
      );
      await collectAgenticLoop(
        runAgenticLoop(
          createMockOptions({
            checkpointMessageIds: ['cp_1'],
            toolOptions: { checkpoint: { keepSegments: 0, tidyGrep: false } },
          }),
          context
        )
      );

      const calls = vi.mocked(apiService.sendMessageStream).mock.calls;
      expect(calls[0][3].tidyToolNames?.has('grep')).toBe(true);
      expect(calls[1][3].tidyToolNames?.has('grep')).toBe(false);
      expect(calls[1][3].tidyToolNames?.has('filesystem')).toBe(true);
    });
  });

  describe('soft stop', () => {
    beforeEach(() => {
      resetMockState();
    });

    it('stops before tools when shouldStop returns true at tool boundary', async () => {
      const toolUseBlocks = [
        {
          type: 'tool_use' as const,
          id: 'toolu_1',
          name: 'memory',
          input: { command: 'view', path: '/' },
        },
      ];

      const toolUseResult = {
        textContent: '',
        fullContent: toolUseBlocks,
        stopReason: 'tool_use',
        inputTokens: 100,
        outputTokens: 50,
      };

      vi.mocked(apiService.sendMessageStream).mockReturnValue(
        createMockStream([{ type: 'content', content: '' }], toolUseResult) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue(toolUseBlocks);

      const options = createMockOptions({
        enabledTools: ['memory'],
        shouldStop: () => true,
      });
      const context = [createMockUserMessage('Do something')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('soft_stopped');
      if (result.status === 'soft_stopped') {
        expect(result.stopPoint).toBe('before_tools');
      }
      // Tool should NOT have been executed
      expect(executeClientSideTool).not.toHaveBeenCalled();
      // Assistant message with tool_use blocks is still in messages
      expect(result.messages).toHaveLength(2); // user + assistant
    });

    it('stops after tools when shouldStop returns true only after tool execution', async () => {
      const toolUseBlocks = [
        {
          type: 'tool_use' as const,
          id: 'toolu_1',
          name: 'memory',
          input: { command: 'view', path: '/' },
        },
      ];

      const toolUseResult = {
        textContent: '',
        fullContent: toolUseBlocks,
        stopReason: 'tool_use',
        inputTokens: 100,
        outputTokens: 50,
      };

      vi.mocked(apiService.sendMessageStream).mockReturnValue(
        createMockStream([], toolUseResult) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue(toolUseBlocks);

      vi.mocked(executeClientSideTool).mockImplementation(() =>
        mockToolGenerator({ content: 'Done', isError: false })
      );

      // Return false on first check (before tools), true on second (after tools)
      let checkCount = 0;
      const options = createMockOptions({
        enabledTools: ['memory'],
        shouldStop: () => {
          checkCount++;
          return checkCount > 1;
        },
      });
      const context = [createMockUserMessage('Do something')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('soft_stopped');
      if (result.status === 'soft_stopped') {
        expect(result.stopPoint).toBe('after_tools');
      }
      // Tool WAS executed
      expect(executeClientSideTool).toHaveBeenCalledTimes(1);
      // user + assistant + tool_result = 3 messages
      expect(result.messages).toHaveLength(3);
    });

    it('does not check shouldStop on non-tool-use responses', async () => {
      const mockResult = {
        textContent: 'Hello!',
        fullContent: [{ type: 'text', text: 'Hello!' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      vi.mocked(apiService.sendMessageStream).mockReturnValue(
        createMockStream([{ type: 'content', content: 'Hello!' }], mockResult) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const shouldStop = vi.fn(() => true);
      const options = createMockOptions({ shouldStop });
      const context = [createMockUserMessage('Hi')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      // Normal completion — shouldStop not checked because stop_reason was end_turn
      expect(result.status).toBe('complete');
      expect(shouldStop).not.toHaveBeenCalled();
    });

    it('preserves deferred return value in soft_stopped result', async () => {
      // Iteration 1: deferred return stores value
      // Iteration 2: tool_use with shouldStop → soft_stopped carries stored value
      const returnBlocks = [
        {
          type: 'tool_use' as const,
          id: 'toolu_r1',
          name: 'return',
          input: { result: 'stored-val' },
        },
      ];
      const toolBlocks = [
        {
          type: 'tool_use' as const,
          id: 'toolu_t1',
          name: 'memory',
          input: { command: 'view', path: '/' },
        },
      ];

      const iter1Result = {
        textContent: '',
        fullContent: returnBlocks,
        stopReason: 'tool_use',
        inputTokens: 80,
        outputTokens: 40,
      };
      const iter2Result = {
        textContent: '',
        fullContent: toolBlocks,
        stopReason: 'tool_use',
        inputTokens: 90,
        outputTokens: 45,
      };

      setupMultiIterationMock(
        [createMockStream([], iter1Result), createMockStream([], iter2Result)],
        [returnBlocks, toolBlocks]
      );

      vi.mocked(executeClientSideTool).mockImplementation((name: string) => {
        if (name === 'return') {
          return mockToolGenerator({
            content: 'stored-val',
            breakLoop: { returnValue: 'stored-val' },
          });
        }
        return mockToolGenerator({ content: 'Done', isError: false });
      });

      // shouldStop is checked twice per iteration (before + after tools).
      // Iter 1: check 1 (before) = false, iter 1 has no after-tools check (deferred return path).
      // Wait — deferred return solo path doesn't go through executeToolUseBlocks' after-tools check.
      // Actually, the shouldStop checks are in the main loop. Iter 1: before=false, after=false.
      // Iter 2: before=true → soft_stopped before_tools.
      let checkCount = 0;
      const options = createMockOptions({
        enabledTools: ['return', 'memory'],
        deferReturn: 'free-run',
        shouldStop: () => {
          checkCount++;
          return checkCount > 2; // false for iter1 before+after, true for iter2 before
        },
      });
      const context = [createMockUserMessage('Do task')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('soft_stopped');
      if (result.status === 'soft_stopped') {
        expect(result.returnValue).toBe('stored-val');
        expect(result.stopPoint).toBe('before_tools');
      }
    });
  });

  describe('deferred return wind-down', () => {
    beforeEach(() => {
      resetMockState();
    });

    /**
     * Helper: build streams/extracts for N tool_use iterations after a deferred return,
     * then a final end_turn. The first iteration captures the deferred return via solo
     * return tool; subsequent iterations use a regular tool (memory).
     */
    function buildDeferredReturnScenario(toolIterationsAfterReturn: number) {
      const returnBlocks = [
        { type: 'tool_use' as const, id: 'toolu_ret', name: 'return', input: { result: 'val' } },
      ];
      const memoryBlocks = [
        {
          type: 'tool_use' as const,
          id: 'toolu_mem',
          name: 'memory',
          input: { command: 'view', path: '/' },
        },
      ];

      const streams: AsyncGenerator[] = [];
      const extracts: unknown[][] = [];

      // Iteration 1: deferred return
      streams.push(
        createMockStream([], {
          textContent: '',
          fullContent: returnBlocks,
          stopReason: 'tool_use',
          inputTokens: 10,
          outputTokens: 5,
        })
      );
      extracts.push(returnBlocks); // deduped within iteration

      // Iterations 2..N+1: regular tool
      for (let i = 0; i < toolIterationsAfterReturn; i++) {
        streams.push(
          createMockStream([], {
            textContent: '',
            fullContent: memoryBlocks,
            stopReason: 'tool_use',
            inputTokens: 10,
            outputTokens: 5,
          })
        );
        extracts.push(memoryBlocks);
      }

      // Final: end_turn
      streams.push(
        createMockStream([], {
          textContent: 'done',
          fullContent: [{ type: 'text', text: 'done' }],
          stopReason: 'end_turn',
          inputTokens: 10,
          outputTokens: 5,
        })
      );
      extracts.push([]);

      return { streams, extracts };
    }

    it('injects soft stop message starting at round 5 after deferred return', async () => {
      // 5 tool iterations after return (iterations 2-6), then end_turn at iteration 7.
      // Deferred return captured at iteration 1, so round 5 = iteration 6.
      const { streams, extracts } = buildDeferredReturnScenario(5);
      setupMultiIterationMock(streams, extracts);

      vi.mocked(executeClientSideTool).mockImplementation((name: string) => {
        if (name === 'return') {
          return mockToolGenerator({
            content: 'val',
            breakLoop: { returnValue: 'val' },
          });
        }
        return mockToolGenerator({ content: 'ok', isError: false });
      });

      const options = createMockOptions({
        enabledTools: ['return', 'memory'],
        deferReturn: 'free-run',
      });
      const context = [createMockUserMessage('task')];

      const events: AgenticLoopEvent[] = [];
      const gen = runAgenticLoop(options, context);
      let result: IteratorResult<AgenticLoopEvent, AgenticLoopResult>;
      do {
        result = await gen.next();
        if (!result.done) events.push(result.value);
      } while (!result.done);

      expect(result.value.status).toBe('complete');
      if (result.value.status === 'complete') {
        expect(result.value.returnValue).toBe('val');
      }

      // Soft stop message should appear once (at iteration 6, which is round 5)
      const msgEvents = events.filter(
        (e): e is Extract<AgenticLoopEvent, { type: 'message_created' }> =>
          e.type === 'message_created'
      );
      const stopMessages = msgEvents.filter(
        e =>
          e.message.role === 'user' &&
          typeof e.message.content.content === 'string' &&
          e.message.content.content.includes('You should stop')
      );
      expect(stopMessages).toHaveLength(1);
    });

    it('injects soft stop message every round from 5 to 9 (5 total)', async () => {
      // 9 tool iterations after return → iterations 2-10, rounds 1-9
      // Soft stop messages at rounds 5,6,7,8,9 = 5 messages
      const { streams, extracts } = buildDeferredReturnScenario(9);
      setupMultiIterationMock(streams, extracts);

      vi.mocked(executeClientSideTool).mockImplementation((name: string) => {
        if (name === 'return') {
          return mockToolGenerator({
            content: 'val',
            breakLoop: { returnValue: 'val' },
          });
        }
        return mockToolGenerator({ content: 'ok', isError: false });
      });

      const options = createMockOptions({
        enabledTools: ['return', 'memory'],
        deferReturn: 'free-run',
      });
      const context = [createMockUserMessage('task')];

      const events: AgenticLoopEvent[] = [];
      const gen = runAgenticLoop(options, context);
      let result: IteratorResult<AgenticLoopEvent, AgenticLoopResult>;
      do {
        result = await gen.next();
        if (!result.done) events.push(result.value);
      } while (!result.done);

      expect(result.value.status).toBe('complete');

      const msgEvents = events.filter(
        (e): e is Extract<AgenticLoopEvent, { type: 'message_created' }> =>
          e.type === 'message_created'
      );
      const stopMessages = msgEvents.filter(
        e =>
          e.message.role === 'user' &&
          typeof e.message.content.content === 'string' &&
          e.message.content.content.includes('You should stop')
      );
      expect(stopMessages).toHaveLength(5);
    });

    it('force stops at round 10 after deferred return', async () => {
      // 10 tool iterations after return → force stop at iteration 11 (round 10)
      // The loop should NOT reach the final end_turn stream.
      const { streams, extracts } = buildDeferredReturnScenario(10);
      setupMultiIterationMock(streams, extracts);

      vi.mocked(executeClientSideTool).mockImplementation((name: string) => {
        if (name === 'return') {
          return mockToolGenerator({
            content: 'val',
            breakLoop: { returnValue: 'val' },
          });
        }
        return mockToolGenerator({ content: 'ok', isError: false });
      });

      const options = createMockOptions({
        enabledTools: ['return', 'memory'],
        deferReturn: 'free-run',
      });
      const context = [createMockUserMessage('task')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('complete');
      if (result.status === 'complete') {
        expect(result.returnValue).toBe('val');
      }

      // Force stop means we should NOT have reached the end_turn stream.
      // 1 (return) + 10 (memory) = 11 API calls if it ran all tool iterations.
      // The end_turn stream would be call #12. Force stop prevents it.
      expect(apiService.sendMessageStream).toHaveBeenCalledTimes(11);
    });

    it('pending blocks deferred return uses iteration 0 as baseline', async () => {
      // Deferred return in pending blocks sets deferredReturnIteration = 0.
      // Then 5 iterations of regular tools → rounds 5-5 get soft stop message.
      // Force stop at iteration 10.
      const memoryBlocks = [
        {
          type: 'tool_use' as const,
          id: 'toolu_mem',
          name: 'memory',
          input: { command: 'view', path: '/' },
        },
      ];

      const pendingReturnBlocks = [
        { type: 'tool_use' as const, id: 'toolu_p', name: 'return', input: { result: 'pval' } },
      ];

      const streams: AsyncGenerator[] = [];
      const extracts: unknown[][] = [];

      // 5 iterations of memory tool
      for (let i = 0; i < 5; i++) {
        streams.push(
          createMockStream([], {
            textContent: '',
            fullContent: memoryBlocks,
            stopReason: 'tool_use',
            inputTokens: 10,
            outputTokens: 5,
          })
        );
        extracts.push(memoryBlocks);
      }

      // Final end_turn
      streams.push(
        createMockStream([], {
          textContent: 'done',
          fullContent: [{ type: 'text', text: 'done' }],
          stopReason: 'end_turn',
          inputTokens: 10,
          outputTokens: 5,
        })
      );
      extracts.push([]);

      setupMultiIterationMock(streams, extracts);

      vi.mocked(executeClientSideTool).mockImplementation((name: string) => {
        if (name === 'return') {
          return mockToolGenerator({
            content: 'pval',
            breakLoop: { returnValue: 'pval' },
          });
        }
        return mockToolGenerator({ content: 'ok', isError: false });
      });

      const options = createMockOptions({
        enabledTools: ['return', 'memory'],
        deferReturn: 'free-run',
        pendingToolUseBlocks: pendingReturnBlocks,
      });
      const context = [createMockUserMessage('task')];

      const events: AgenticLoopEvent[] = [];
      const gen = runAgenticLoop(options, context);
      let result: IteratorResult<AgenticLoopEvent, AgenticLoopResult>;
      do {
        result = await gen.next();
        if (!result.done) events.push(result.value);
      } while (!result.done);

      expect(result.value.status).toBe('complete');
      if (result.value.status === 'complete') {
        expect(result.value.returnValue).toBe('pval');
      }

      // With deferredReturnIteration=0, iterations 5+ get soft stop messages.
      // iterations 1-4: no message; iteration 5: message (round 5-0=5 >= 5)
      const msgEvents = events.filter(
        (e): e is Extract<AgenticLoopEvent, { type: 'message_created' }> =>
          e.type === 'message_created'
      );
      const stopMessages = msgEvents.filter(
        e =>
          e.message.role === 'user' &&
          typeof e.message.content.content === 'string' &&
          e.message.content.content.includes('You should stop')
      );
      // Iteration 5 = round 5, so exactly 1 soft stop message
      expect(stopMessages).toHaveLength(1);
    });

    it('custom deferredForceStopRounds: 0 force stops immediately after deferred return', async () => {
      // With forceStopRounds=0, the loop should force stop right after the deferred return
      // capture (iteration 1) since iteration - deferredReturnIteration >= 0 is always true.
      const returnBlocks = [
        { type: 'tool_use' as const, id: 'toolu_ret', name: 'return', input: { result: 'val' } },
      ];

      const streams: AsyncGenerator[] = [];
      const extracts: unknown[][] = [];

      // Iteration 1: deferred return
      streams.push(
        createMockStream([], {
          textContent: '',
          fullContent: returnBlocks,
          stopReason: 'tool_use',
          inputTokens: 10,
          outputTokens: 5,
        })
      );
      extracts.push(returnBlocks);

      // Iteration 2 would be a memory tool, but force stop should prevent it
      const memoryBlocks = [
        {
          type: 'tool_use' as const,
          id: 'toolu_mem',
          name: 'memory',
          input: { command: 'view', path: '/' },
        },
      ];
      streams.push(
        createMockStream([], {
          textContent: '',
          fullContent: memoryBlocks,
          stopReason: 'tool_use',
          inputTokens: 10,
          outputTokens: 5,
        })
      );
      extracts.push(memoryBlocks);

      setupMultiIterationMock(streams, extracts);

      vi.mocked(executeClientSideTool).mockImplementation((name: string) => {
        if (name === 'return') {
          return mockToolGenerator({
            content: 'val',
            breakLoop: { returnValue: 'val' },
          });
        }
        return mockToolGenerator({ content: 'ok', isError: false });
      });

      const options = createMockOptions({
        enabledTools: ['return', 'memory'],
        deferReturn: 'free-run',
        deferredForceStopRounds: 0,
      });
      const context = [createMockUserMessage('task')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('complete');
      if (result.status === 'complete') {
        expect(result.returnValue).toBe('val');
      }

      // Only 1 API call: the deferred return iteration. Force stop prevents iteration 2.
      expect(apiService.sendMessageStream).toHaveBeenCalledTimes(1);
    });

    it('custom deferredSoftStopRounds: 2 starts soft stop messages at round 2', async () => {
      // 3 tool iterations after return (iterations 2-4), then end_turn at iteration 5.
      // Soft stop messages at rounds 2 and 3 (iterations 3 and 4).
      const { streams, extracts } = buildDeferredReturnScenario(3);
      setupMultiIterationMock(streams, extracts);

      vi.mocked(executeClientSideTool).mockImplementation((name: string) => {
        if (name === 'return') {
          return mockToolGenerator({
            content: 'val',
            breakLoop: { returnValue: 'val' },
          });
        }
        return mockToolGenerator({ content: 'ok', isError: false });
      });

      const options = createMockOptions({
        enabledTools: ['return', 'memory'],
        deferReturn: 'free-run',
        deferredSoftStopRounds: 2,
      });
      const context = [createMockUserMessage('task')];

      const events: AgenticLoopEvent[] = [];
      const gen = runAgenticLoop(options, context);
      let result: IteratorResult<AgenticLoopEvent, AgenticLoopResult>;
      do {
        result = await gen.next();
        if (!result.done) events.push(result.value);
      } while (!result.done);

      expect(result.value.status).toBe('complete');
      if (result.value.status === 'complete') {
        expect(result.value.returnValue).toBe('val');
      }

      const msgEvents = events.filter(
        (e): e is Extract<AgenticLoopEvent, { type: 'message_created' }> =>
          e.type === 'message_created'
      );
      const stopMessages = msgEvents.filter(
        e =>
          e.message.role === 'user' &&
          typeof e.message.content.content === 'string' &&
          e.message.content.content.includes('You should stop')
      );
      // Rounds 2 and 3 → 2 soft stop messages
      expect(stopMessages).toHaveLength(2);
    });
  });

  describe('breakLoop does not override storedReturnValue', () => {
    it('returns storedReturnValue when breakLoop fires after deferred return', async () => {
      // Iteration 1: return tool → deferred capture of "A"
      // Iteration 2: some tool → breakLoop with "B"
      // Expected: loop returns "A", not "B"
      const returnBlock = [
        { type: 'tool_use' as const, id: 'toolu_ret', name: 'return', input: { result: 'A' } },
      ];
      const otherBlock = [
        { type: 'tool_use' as const, id: 'toolu_other', name: 'memory', input: { op: 'read' } },
      ];

      const toolUseResult1 = {
        textContent: '',
        fullContent: returnBlock,
        stopReason: 'tool_use',
        inputTokens: 80,
        outputTokens: 40,
      };
      const toolUseResult2 = {
        textContent: '',
        fullContent: otherBlock,
        stopReason: 'tool_use',
        inputTokens: 90,
        outputTokens: 45,
      };

      setupMultiIterationMock(
        [createMockStream([], toolUseResult1), createMockStream([], toolUseResult2)],
        [returnBlock, otherBlock]
      );

      let callCount = 0;
      vi.mocked(executeClientSideTool).mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          // Return tool — deferred
          return mockToolGenerator({
            content: 'A',
            breakLoop: { returnValue: 'A' },
          });
        }
        // Second tool triggers breakLoop with different value
        return mockToolGenerator({
          content: 'B',
          breakLoop: { returnValue: 'B' },
        });
      });

      const options = createMockOptions({
        enabledTools: ['return', 'memory'],
        deferReturn: 'free-run',
      });
      const context = [createMockUserMessage('Do task')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('complete');
      if (result.status === 'complete') {
        expect(result.returnValue).toBe('A');
      }
    });
  });

  describe('fallbackToolExtraction', () => {
    it('processes tool_use blocks despite wrong stopReason when enabled', async () => {
      // API returns stopReason: 'end_turn' but content has a return tool_use block
      const returnBlock = [
        { type: 'tool_use' as const, id: 'toolu_fb', name: 'return', input: { result: 'val' } },
      ];

      const wrongStopResult = {
        textContent: '',
        fullContent: returnBlock,
        stopReason: 'end_turn', // wrong — should be 'tool_use'
        inputTokens: 80,
        outputTokens: 40,
      };

      setupMultiIterationMock([createMockStream([], wrongStopResult)], [returnBlock]);

      vi.mocked(executeClientSideTool).mockImplementation(() =>
        mockToolGenerator({
          content: 'val',
          breakLoop: { returnValue: 'val' },
        })
      );

      const options = createMockOptions({
        enabledTools: ['return'],
        fallbackToolExtraction: true,
      });
      const context = [createMockUserMessage('Do task')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('complete');
      if (result.status === 'complete') {
        expect(result.returnValue).toBe('val');
      }
      // The return tool should have been executed
      expect(executeClientSideTool).toHaveBeenCalled();
    });

    it('exits normally when stopReason is wrong and no tool_use blocks present', async () => {
      // API returns stopReason: 'end_turn', no tool_use blocks → normal exit
      const normalResult = {
        textContent: 'Done',
        fullContent: [{ type: 'text', text: 'Done' }],
        stopReason: 'end_turn',
        inputTokens: 80,
        outputTokens: 40,
      };

      setupMultiIterationMock([createMockStream([], normalResult)], [[]]);

      const options = createMockOptions({
        enabledTools: ['return'],
        fallbackToolExtraction: true,
      });
      const context = [createMockUserMessage('Do task')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      expect(result.status).toBe('complete');
      if (result.status === 'complete') {
        expect(result.returnValue).toBeUndefined();
      }
      // No tools should have been executed
      expect(executeClientSideTool).not.toHaveBeenCalled();
    });

    it('does not extract fallback blocks when fallbackToolExtraction is disabled', async () => {
      // API returns stopReason: 'end_turn' with tool_use blocks, but fallback is off
      const returnBlock = [
        { type: 'tool_use' as const, id: 'toolu_nf', name: 'return', input: { result: 'val' } },
      ];

      const wrongStopResult = {
        textContent: '',
        fullContent: returnBlock,
        stopReason: 'end_turn',
        inputTokens: 80,
        outputTokens: 40,
      };

      setupMultiIterationMock([createMockStream([], wrongStopResult)], [returnBlock]);

      const options = createMockOptions({
        enabledTools: ['return'],
        // fallbackToolExtraction NOT set — defaults to false
      });
      const context = [createMockUserMessage('Do task')];

      const result = await collectAgenticLoop(runAgenticLoop(options, context));

      // Should exit normally without executing tools
      expect(result.status).toBe('complete');
      if (result.status === 'complete') {
        expect(result.returnValue).toBeUndefined();
      }
      expect(executeClientSideTool).not.toHaveBeenCalled();
    });
  });

  describe('createToolResultRenderBlock', () => {
    it('uses error icon when isError is true, ignoring tool iconOutput', () => {
      const block = createToolResultRenderBlock('tu_1', 'return', 'error msg', true);
      expect(block.icon).toBe('❌');
      expect(block.is_error).toBe(true);
    });

    it('uses tool iconOutput when isError is false', () => {
      const block = createToolResultRenderBlock('tu_1', 'return', 'ok', false);
      expect(block.icon).toBe('✅');
    });

    it('uses default success icon for unknown tools', () => {
      const block = createToolResultRenderBlock('tu_1', 'unknown_tool', 'ok');
      expect(block.icon).toBe('✅');
    });
  });

  describe('DUMMY hook + checkpoint interaction', () => {
    beforeEach(() => {
      resetMockState();
      mockHookRuntime.run.mockReset();
      mockHookRuntime.dispose.mockReset();
    });

    it('yields checkpoint_set before DUMMY user-stop exit', async () => {
      // DUMMY intercepts with a checkpoint tool call, then returns 'user'.
      // checkpoint_set must be yielded even though auto-continue never fires.
      let idCounter = 0;
      const { generateUniqueId } = await import('../../../protocol/idGenerator');
      vi.mocked(generateUniqueId).mockImplementation(prefix => `${prefix}_${++idCounter}`);

      // Iteration 1: hook returns synthetic response with checkpoint tool
      mockHookRuntime.run.mockResolvedValueOnce({
        value: {
          text: 'Setting checkpoint',
          toolCalls: [{ name: 'checkpoint', input: { note: 'step1' } }],
        },
      });
      // Iteration 2: hook returns 'user' (hand off to user)
      mockHookRuntime.run.mockResolvedValueOnce({ value: 'user' });

      vi.mocked(executeClientSideTool).mockImplementation(() =>
        mockToolGenerator({
          content: 'Checkpoint created',
          isError: false,
          checkpoint: true,
        })
      );

      const options = createMockOptions({
        enabledTools: ['checkpoint'],
        toolOptions: { checkpoint: {} },
        activeHook: 'test-hook',
      });
      const context = [createMockUserMessage('start task')];

      const events: AgenticLoopEvent[] = [];
      const gen = runAgenticLoop(options, context);
      let result: IteratorResult<AgenticLoopEvent, AgenticLoopResult>;
      do {
        result = await gen.next();
        if (!result.done) events.push(result.value);
      } while (!result.done);

      expect(result.value.status).toBe('soft_stopped');

      const cpEvents = events.filter(
        (e): e is Extract<AgenticLoopEvent, { type: 'checkpoint_set' }> =>
          e.type === 'checkpoint_set'
      );
      expect(cpEvents).toHaveLength(1);
      // The checkpoint ID should reference the DUMMY assistant message
      expect(cpEvents[0].messageId).toMatch(/^msg_assistant_/);
    });
  });

  describe('extractHookHistory', () => {
    function makeMsg(
      id: string,
      role: 'user' | 'assistant' | 'system',
      text: string
    ): Message<unknown> {
      return {
        id,
        role,
        content: { type: 'text', content: text },
        timestamp: new Date(),
      };
    }

    it('returns empty array when depth is 0', () => {
      const msgs = [makeMsg('m1', 'user', 'hi'), makeMsg('m2', 'assistant', 'hello')];
      expect(extractHookHistory(msgs, 0)).toEqual([]);
    });

    it('returns empty array for negative depth', () => {
      const msgs = [makeMsg('m1', 'user', 'hi')];
      expect(extractHookHistory(msgs, -1)).toEqual([]);
    });

    it('excludes the last message (already in hookInput)', () => {
      const msgs = [makeMsg('m1', 'user', 'hi'), makeMsg('m2', 'assistant', 'hello')];
      const history = extractHookHistory(msgs, 5);
      expect(history).toHaveLength(1);
      expect(history[0].id).toBe('m1');
      expect(history[0].role).toBe('user');
      expect(history[0].text).toBe('hi');
    });

    it('limits to depth entries when more messages exist', () => {
      const msgs = [
        makeMsg('m1', 'user', 'one'),
        makeMsg('m2', 'assistant', 'two'),
        makeMsg('m3', 'user', 'three'),
        makeMsg('m4', 'assistant', 'four'),
        makeMsg('m5', 'user', 'five'),
      ];
      const history = extractHookHistory(msgs, 2);
      expect(history).toHaveLength(2);
      expect(history[0].id).toBe('m3');
      expect(history[1].id).toBe('m4');
    });

    it('returns all preceding messages when depth exceeds count', () => {
      const msgs = [
        makeMsg('m1', 'user', 'one'),
        makeMsg('m2', 'assistant', 'two'),
        makeMsg('m3', 'user', 'three'),
      ];
      const history = extractHookHistory(msgs, 50);
      expect(history).toHaveLength(2);
      expect(history[0].id).toBe('m1');
      expect(history[1].id).toBe('m2');
    });

    it('includes toolCalls when present', () => {
      const msg: Message<unknown> = {
        id: 'm1',
        role: 'assistant',
        content: {
          type: 'text',
          content: '',
          toolCalls: [{ type: 'tool_use', id: 'tu_1', name: 'memory', input: { action: 'view' } }],
        },
        timestamp: new Date(),
      };
      const msgs = [msg, makeMsg('m2', 'user', 'last')];
      const history = extractHookHistory(msgs, 1);
      expect(history[0].toolCalls).toEqual([
        { id: 'tu_1', name: 'memory', input: { action: 'view' } },
      ]);
    });

    it('includes toolResults when present', () => {
      const msg: Message<unknown> = {
        id: 'm1',
        role: 'user',
        content: {
          type: 'text',
          content: '',
          toolResults: [
            { type: 'tool_result', tool_use_id: 'tu_1', content: 'ok', is_error: false },
          ],
          renderingContent: [
            {
              category: 'backstage',
              blocks: [{ type: 'tool_result', tool_use_id: 'tu_1', name: 'memory', content: 'ok' }],
            },
          ],
        },
        timestamp: new Date(),
      };
      const msgs = [msg, makeMsg('m2', 'assistant', 'last')];
      const history = extractHookHistory(msgs, 1);
      expect(history[0].toolResults).toEqual([
        { tool_use_id: 'tu_1', name: 'memory', content: 'ok' },
      ]);
    });

    it('omits text field for whitespace-only content', () => {
      const msgs = [makeMsg('m1', 'user', '   '), makeMsg('m2', 'assistant', 'last')];
      const history = extractHookHistory(msgs, 1);
      expect(history[0].text).toBeUndefined();
    });

    it('returns empty array when only one message exists', () => {
      const msgs = [makeMsg('m1', 'user', 'only')];
      const history = extractHookHistory(msgs, 5);
      expect(history).toEqual([]);
    });
  });

  describe('GPT cache options and cache diagnostics metadata', () => {
    it('forwards useGptPromptCacheBreakpoints/gptCacheTtl and persists providerResponseId and cacheDiagnostics', async () => {
      const mockResult = {
        textContent: 'Done',
        fullContent: [{ type: 'text', text: 'Done' }],
        stopReason: 'end_turn',
        providerResponseId: 'resp_01',
        cacheDiagnostics: {
          status: 'miss' as const,
          reason: 'system_changed',
          missedTokens: 2048,
          comparedToId: 'resp_00',
        },
        inputTokens: 300,
        outputTokens: 50,
      };
      vi.mocked(apiService.sendMessageStream).mockReturnValue(
        createMockStream([{ type: 'content', content: 'Done' }], mockResult) as never
      );
      vi.mocked(mockExtractToolUseBlocks).mockReturnValue([]);

      const options = createMockOptions({
        useGptPromptCacheBreakpoints: true,
        gptCacheTtl: '30m',
      });
      const result = await collectAgenticLoop(
        runAgenticLoop(options, [createMockUserMessage('Hi')])
      );

      expect(result.status).toBe('complete');
      expect(apiService.sendMessageStream).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          useGptPromptCacheBreakpoints: true,
          gptCacheTtl: '30m',
        })
      );
      const assistantMsg = result.messages.find(m => m.role === 'assistant');
      expect(assistantMsg?.metadata?.providerResponseId).toBe('resp_01');
      expect(assistantMsg?.metadata?.cacheDiagnostics).toEqual({
        status: 'miss',
        reason: 'system_changed',
        missedTokens: 2048,
        comparedToId: 'resp_00',
      });
    });
  });

  describe('mid-loop user message injection', () => {
    const toolUseBlock: ToolUseBlock = {
      type: 'tool_use',
      id: 'toolu_mid_1',
      name: 'memory',
      input: { command: 'view', path: '/' },
    };

    function setupTwoIterationToolRun() {
      const iter1FullContent = [
        { type: 'text', text: 'Checking files...' },
        {
          type: 'tool_use',
          id: toolUseBlock.id,
          name: toolUseBlock.name,
          input: toolUseBlock.input,
        },
      ];
      const iter2FullContent = [{ type: 'text', text: 'Got your steering!' }];

      setupMultiIterationMock(
        [
          createMockStream(
            [
              { type: 'content.start' },
              { type: 'content', content: 'Checking files...' },
              { type: 'content.end' },
            ],
            {
              textContent: 'Checking files...',
              fullContent: iter1FullContent,
              stopReason: 'tool_use',
              inputTokens: 50,
              outputTokens: 20,
            }
          ),
          createMockStream(
            [
              { type: 'content.start' },
              { type: 'content', content: 'Got your steering!' },
              { type: 'content.end' },
            ],
            {
              textContent: 'Got your steering!',
              fullContent: iter2FullContent,
              stopReason: 'end_turn',
              inputTokens: 80,
              outputTokens: 30,
            }
          ),
        ],
        [[toolUseBlock], []]
      );

      vi.mocked(executeClientSideTool).mockReturnValue(
        mockToolGenerator({ content: 'dir listing', isError: false })
      );
    }

    it('drains mid-loop user message after tool execution and forwards it to the next API call', async () => {
      setupTwoIterationToolRun();
      const injectedMsg: Message<unknown> = {
        id: 'msg_user_mid',
        role: 'user',
        content: {
          type: 'text',
          content: 'Focus on tests',
          injectedMidLoop: true,
          renderingContent: [
            { category: 'text', blocks: [{ type: 'text', text: 'Focus on tests' }] },
          ],
        },
        timestamp: new Date(),
      };
      const consumeMidLoopQueue = vi.fn(async () => injectedMsg);

      const options = createMockOptions({
        apiDef: { ...createMockApiDef(), apiType: 'anthropic', baseUrl: '' },
        model: { ...createMockModel(), id: 'claude-opus-4-6', defaultThinkingKeepTurns: -1 },
        enableReasoning: true,
        consumeMidLoopQueue,
      });

      const events: AgenticLoopEvent[] = [];
      const gen = runAgenticLoop(options, [createMockUserMessage('Start')]);
      let step = await gen.next();
      while (!step.done) {
        events.push(step.value);
        step = await gen.next();
      }
      const result = step.value;

      expect(result.status).toBe('complete');
      expect(consumeMidLoopQueue).toHaveBeenCalledTimes(1);
      expect(consumeMidLoopQueue).toHaveBeenCalledWith({ supportsAttachments: true });

      const createdIds = events
        .filter(
          (e): e is Extract<AgenticLoopEvent, { type: 'message_created' }> =>
            e.type === 'message_created'
        )
        .map(e => ({
          role: e.message.role,
          injected: e.message.content.injectedMidLoop,
          text: e.message.content.content,
        }));
      expect(createdIds).toEqual([
        { role: 'assistant', injected: undefined, text: 'Checking files...' },
        { role: 'user', injected: undefined, text: '' }, // tool_result
        { role: 'user', injected: true, text: 'Focus on tests' },
        { role: 'assistant', injected: undefined, text: 'Got your steering!' },
      ]);

      // Second API call received the injected message right after tool_result.
      const secondCallMessages = vi.mocked(apiService.sendMessageStream).mock.calls[1][0];
      expect(secondCallMessages.at(-1)?.content.content).toBe('Focus on tests');
      expect(secondCallMessages.at(-1)?.content.injectedMidLoop).toBe(true);
    });

    it('does not drain mid-loop queue when resolved mode is not-supported (explicit or thinkingKeepTurns=1)', async () => {
      setupTwoIterationToolRun();
      const consumeMidLoopQueue = vi.fn(async () => createMockUserMessage('Should not drain'));

      const options = createMockOptions({
        apiDef: {
          ...createMockApiDef(),
          apiType: 'anthropic',
          baseUrl: '',
          advancedSettings: { midLoopUserMessageMode: 'default' },
        },
        model: { ...createMockModel(), id: 'claude-opus-4-6', defaultThinkingKeepTurns: -1 },
        enableReasoning: true,
        thinkingKeepTurns: 1, // Decision #2: explicit 0/1 drops back to not-supported
        consumeMidLoopQueue,
      });

      const result = await collectAgenticLoop(
        runAgenticLoop(options, [createMockUserMessage('Start')])
      );
      expect(result.status).toBe('complete');
      expect(consumeMidLoopQueue).not.toHaveBeenCalled();
    });

    it('gives soft stop precedence over mid-loop drain after tool execution', async () => {
      setupTwoIterationToolRun();
      const consumeMidLoopQueue = vi.fn(async () => createMockUserMessage('Should not drain'));
      let toolRan = false;
      vi.mocked(executeClientSideTool).mockImplementation(() => {
        toolRan = true;
        return mockToolGenerator({ content: 'ok', isError: false });
      });

      const options = createMockOptions({
        apiDef: { ...createMockApiDef(), apiType: 'anthropic', baseUrl: '' },
        model: { ...createMockModel(), id: 'claude-opus-4-6', defaultThinkingKeepTurns: -1 },
        shouldStop: () => toolRan,
        consumeMidLoopQueue,
      });

      const result = await collectAgenticLoop(
        runAgenticLoop(options, [createMockUserMessage('Start')])
      );
      expect(result.status).toBe('soft_stopped');
      expect(consumeMidLoopQueue).not.toHaveBeenCalled();
    });

    it('passes supportsAttachments: false for text-only mid-loop modes so attachment batches defer', async () => {
      setupTwoIterationToolRun();
      const consumeMidLoopQueue = vi.fn(async () => null);

      const options = createMockOptions({
        apiDef: {
          ...createMockApiDef(),
          apiType: 'anthropic',
          baseUrl: '',
          advancedSettings: { midLoopUserMessageMode: 'mid-system-message' },
        },
        model: createMockModel(),
        consumeMidLoopQueue,
      });

      const result = await collectAgenticLoop(
        runAgenticLoop(options, [createMockUserMessage('Start')])
      );
      expect(result.status).toBe('complete');
      expect(consumeMidLoopQueue).toHaveBeenCalledWith({ supportsAttachments: false });
    });

    it('splits claude-agent assistant bubble cleanly on mid_loop_user_consumed without stamping rewind anchor on segment #1', async () => {
      async function* mockStream() {
        yield { type: 'thinking.start' as const };
        yield { type: 'thinking' as const, content: 'Checking file' };
        yield { type: 'thinking.end' as const };
        yield { type: 'content.start' as const };
        yield { type: 'content' as const, content: 'Pre-steer text' };
        yield { type: 'content.end' as const };
        yield { type: 'tool_use' as const, id: 'syn_1', name: 'memory', input: { path: '/a' } };
        yield {
          type: 'tool_result' as const,
          tool_use_id: 'syn_1',
          name: 'memory',
          content: 'file body',
        };
        yield {
          type: 'mid_loop_user_consumed' as const,
          items: [
            { id: 'q1', content: 'First steer', createdAt: 1 },
            { id: 'q2', content: 'Second steer', createdAt: 2 },
          ],
        };
        yield { type: 'content.start' as const };
        yield { type: 'content' as const, content: 'Post-steer reply' };
        yield { type: 'content.end' as const };
        return {
          textContent: 'Pre-steer textPost-steer reply',
          fullContent: [],
          stopReason: 'end_turn',
          inputTokens: 100,
          outputTokens: 40,
          providerExtra: {
            claudeAgentSessionId: 'sess-xyz',
            claudeAgentMessageUuid: 'asst-uuid-final',
          },
        };
      }

      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream() as never);
      vi.mocked(mockExtractToolUseBlocks).mockReturnValue([]);

      const events: AgenticLoopEvent[] = [];
      const options = createMockOptions({
        apiDef: apiDefOfType('claude-agent'),
        model: { ...createMockModel(), apiType: 'claude-agent', id: 'claude-opus-4-6' },
      });
      const gen = runAgenticLoop(options, [createMockUserMessage('Start')]);
      let step = await gen.next();
      while (!step.done) {
        events.push(step.value);
        step = await gen.next();
      }
      const result = step.value;

      expect(result.status).toBe('complete');

      const created = events
        .filter(
          (e): e is Extract<AgenticLoopEvent, { type: 'message_created' }> =>
            e.type === 'message_created'
        )
        .map(e => e.message);
      expect(created).toHaveLength(3);

      // Segment #1 assistant: holds pre-steer content & tool blocks, NO claude-agent rewind anchor.
      expect(created[0].role).toBe('assistant');
      expect(created[0].content.content).toBe('Pre-steer text');
      expect(created[0].content.stopReason).toBe('tool_use');
      expect(created[0].metadata?.claudeAgentMessageUuid).toBeUndefined();
      expect(created[0].metadata?.claudeAgentSessionId).toBeUndefined();

      // Coalesced injected user message sits chronologically between the two assistant segments.
      expect(created[1].role).toBe('user');
      expect(created[1].content.content).toBe('First steer\n\nSecond steer');
      expect(created[1].content.injectedMidLoop).toBe(true);

      // Segment #2 assistant: ONLY post-split text, plus final rewind anchor & session id.
      expect(created[2].role).toBe('assistant');
      expect(created[2].content.content).toBe('Post-steer reply');
      expect(created[2].metadata?.claudeAgentMessageUuid).toBe('asst-uuid-final');
      expect(created[2].metadata?.claudeAgentSessionId).toBe('sess-xyz');

      // streaming_start was emitted twice (initial + post-split fresh bubble).
      expect(events.filter(e => e.type === 'streaming_start')).toHaveLength(2);
    });

    it('on hard-abort after mid_loop_user_consumed, finalizes only segment #2 as incomplete while keeping segment #1 and injected user intact', async () => {
      const abortCtrl = new AbortController();
      async function* abortingStream() {
        yield { type: 'content.start' as const };
        yield { type: 'content' as const, content: 'Segment one' };
        yield { type: 'content.end' as const };
        yield {
          type: 'mid_loop_user_consumed' as const,
          items: [{ id: 'q1', content: 'Steer now', createdAt: 1 }],
        };
        yield { type: 'content.start' as const };
        yield { type: 'content' as const, content: 'Partial seg two' };
        abortCtrl.abort();
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      }
      vi.mocked(apiService.sendMessageStream).mockReturnValue(abortingStream() as never);

      const options = createMockOptions({
        apiDef: apiDefOfType('claude-agent'),
        model: { ...createMockModel(), apiType: 'claude-agent', id: 'claude-opus-4-6' },
        signal: abortCtrl.signal,
      });
      const result = await collectAgenticLoop(
        runAgenticLoop(options, [createMockUserMessage('Start')])
      );

      expect(result.status).toBe('aborted');
      // Initial user + segment #1 assistant + injected user + incomplete segment #2 assistant
      expect(result.messages).toHaveLength(4);
      expect(result.messages[1].content.content).toBe('Segment one');
      expect(result.messages[1].incomplete).toBeUndefined();
      expect(result.messages[2].content.content).toBe('Steer now');
      expect(result.messages[2].content.injectedMidLoop).toBe(true);
      expect(result.messages[3].content.content).toBe('Partial seg two');
      expect(result.messages[3].incomplete).toBe(true);
    });
  });
});
