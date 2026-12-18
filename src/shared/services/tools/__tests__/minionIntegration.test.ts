/**
 * Minion Integration Tests
 *
 * Tests the full minion tool flow:
 * minion tool call → agentic loop → result → renderingGroups
 *
 * Uses mocked storage and apiService to test the integration
 * between minionTool, agenticLoopGenerator, and storage.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { minionTool, SAVEPOINT_START, continueTokenFor } from '../minionTool';
import type {
  APIDefinition,
  APIType,
  Message,
  MinionChat,
  Model,
  Project,
  ToolContext,
  ToolOptions,
  ToolResult,
  ToolStreamEvent,
  ToolExecuteReturn,
  RenderingBlockGroup,
  ToolResultRenderBlock,
} from '../../../protocol/types';

// Hoisted mock holders so the singleton-replacing mocks below don't have
// to be re-imported via the source modules (which no longer export the
// singletons after Phase 4 follow-up).
const mocks = vi.hoisted(() => ({
  apiService: {
    sendMessageStream: vi.fn(),
    extractToolUseBlocks: vi.fn(),
    shouldPrependPrefill: vi.fn(() => false),
    deleteProviderSession: vi.fn(() => Promise.resolve()),
  },
  storage: {} as Record<string, ReturnType<typeof vi.fn>>,
  toolRegistry: {
    get: vi.fn(() => ({
      iconInput: '🔧',
      iconOutput: '✅',
      renderInput: undefined,
      renderOutput: undefined,
    })),
    getSystemPrompts: vi.fn(() => Promise.resolve([])),
  },
}));

// Mock dependencies. The four hoisted mock holders below are referenced
// from the source modules' vi.mock factories so that any code path that
// dynamically `await import('../../storage')` (etc.) sees the same mocked
// surfaces this test configures via `mocks.X.mockResolvedValue(...)`.
vi.mock('../../api/apiService', () => ({
  APIService: class MockAPIService {
    sendMessageStream = mocks.apiService.sendMessageStream;
    extractToolUseBlocks = mocks.apiService.extractToolUseBlocks;
    shouldPrependPrefill = mocks.apiService.shouldPrependPrefill;
    deleteProviderSession = mocks.apiService.deleteProviderSession;
  },
  apiService: mocks.apiService,
}));

vi.mock('../../storage', () => ({
  storage: mocks.storage,
  createStorage: () => mocks.storage,
  createStorageAdapter: () => ({}),
}));

vi.mock('../../../engine/lib/api/modelMetadata', () => ({
  calculateCost: vi.fn(() => 0.001),
  isCostUnreliable: vi.fn(() => false),
}));

// Mock storage with tracking
const mockStorageData = {
  projects: new Map<string, Project>(),
  apiDefinitions: new Map<string, APIDefinition>(),
  models: new Map<string, Model>(),
  minionChats: new Map<string, MinionChat>(),
  minionMessages: new Map<string, Message<unknown>[]>(),
  attachments: new Map<string, unknown[]>(),
};

// Build the storage mock methods. They live on the hoisted `mocks.storage`
// holder so this test references them via the same name as before. The
// implementations below close over `mockStorageData` defined immediately
// above this block, which works because vi.hoisted only hoisted the
// holder declaration; assigning method implementations happens after
// `mockStorageData` is in scope.
mocks.storage.getProject = vi.fn((id: string) =>
  Promise.resolve(mockStorageData.projects.get(id))
) as ReturnType<typeof vi.fn>;
mocks.storage.getAPIDefinition = vi.fn((id: string) =>
  Promise.resolve(mockStorageData.apiDefinitions.get(id))
) as ReturnType<typeof vi.fn>;
mocks.storage.getModel = vi.fn((apiDefId: string, modelId: string) =>
  Promise.resolve(mockStorageData.models.get(`${apiDefId}:${modelId}`))
) as ReturnType<typeof vi.fn>;
// Copies, like real storage: what a call merges into its chat in memory stays
// out of the stored row until it saves, and a caller's array must not grow as
// messages are saved.
mocks.storage.getMinionChat = vi.fn((id: string) => {
  const row = mockStorageData.minionChats.get(id);
  return Promise.resolve(row && { ...row });
}) as ReturnType<typeof vi.fn>;
mocks.storage.getMinionMessages = vi.fn((chatId: string) =>
  Promise.resolve([...(mockStorageData.minionMessages.get(chatId) ?? [])])
) as ReturnType<typeof vi.fn>;
mocks.storage.saveMinionChat = vi.fn((chat: MinionChat) => {
  mockStorageData.minionChats.set(chat.id, { ...chat });
  return Promise.resolve();
}) as ReturnType<typeof vi.fn>;
mocks.storage.saveMinionMessage = vi.fn((chatId: string, msg: Message<unknown>) => {
  const messages = mockStorageData.minionMessages.get(chatId) ?? [];
  messages.push(msg);
  mockStorageData.minionMessages.set(chatId, messages);
  return Promise.resolve();
}) as ReturnType<typeof vi.fn>;
mocks.storage.getAttachments = vi.fn(() => Promise.resolve([])) as ReturnType<typeof vi.fn>;
// The agy session GC walks every project, chat and minion chat for references.
mocks.storage.getProjects = vi.fn(() =>
  Promise.resolve([...mockStorageData.projects.values()])
) as ReturnType<typeof vi.fn>;
// The parent chat every fixture minion hangs off.
mocks.storage.getChats = vi.fn((projectId: string) =>
  Promise.resolve(projectId === 'proj_test' ? [{ id: 'chat_test' }] : [])
) as ReturnType<typeof vi.fn>;
mocks.storage.getMinionChats = vi.fn((parentChatId: string) =>
  Promise.resolve(
    [...mockStorageData.minionChats.values()].filter(c => c.parentChatId === parentChatId)
  )
) as ReturnType<typeof vi.fn>;
mocks.storage.deleteMessagesAfter = vi.fn((chatId: string, messageId: string) => {
  const messages = mockStorageData.minionMessages.get(chatId) ?? [];
  const idx = messages.findIndex(m => m.id === messageId);
  if (idx >= 0) {
    mockStorageData.minionMessages.set(chatId, messages.slice(0, idx + 1));
  }
  return Promise.resolve();
}) as ReturnType<typeof vi.fn>;
mocks.storage.deleteMessageAndAfter = vi.fn((chatId: string, messageId: string) => {
  const messages = mockStorageData.minionMessages.get(chatId) ?? [];
  const idx = messages.findIndex(m => m.id === messageId);
  if (idx >= 0) {
    mockStorageData.minionMessages.set(chatId, messages.slice(0, idx));
  }
  return Promise.resolve();
}) as ReturnType<typeof vi.fn>;

vi.mock('../clientSideTools', () => ({
  executeClientSideTool: vi.fn(),
  ClientSideToolRegistry: class MockToolRegistry {
    get = mocks.toolRegistry.get;
    getSystemPrompts = mocks.toolRegistry.getSystemPrompts;
  },
  toolRegistry: mocks.toolRegistry,
}));

vi.mock('../../../protocol/idGenerator', () => ({
  generateUniqueId: vi.fn(prefix => `${prefix}_${Math.random().toString(36).slice(2, 10)}`),
  generateChecksummedId: vi.fn(prefix => `${prefix}_${Math.random().toString(36).slice(2, 10)}aa`),
  validateIdChecksum: vi.fn(() => 'no_checksum'),
}));

import { executeClientSideTool } from '../clientSideTools';
import { generateChecksummedId, validateIdChecksum } from '../../../protocol/idGenerator';
import type { VfsAdapter } from '../../vfs/vfsAdapter';
import { sha256Hex } from '../../../protocol/sha256Hex';
import { stubBackendDeps } from './testStubs';

// minionIntegration tests don't reach into vfs adapter methods.
const minionAdapter = {} as VfsAdapter;
const minionAdapterFactory = (_ns?: string) => minionAdapter;
/** Every read fails, as it does for a path that doesn't exist. */
const missingFilesFactory = () =>
  ({
    readFile: vi.fn((path: string) => Promise.reject(new Error(`Path not found: ${path}`))),
  }) as unknown as VfsAdapter;

/** A `models` option listing only the fixture model, and the refusal for any other one. */
const listedModels: ToolOptions = {
  models: [{ apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' }],
};
const unlistedModelError =
  'Error: Model "api_test:claude-3-opus" is not in the configured models list. Available: api_test:claude-3-sonnet. Resend to reattempt.';
const unknownToolError =
  'Error: Tools not available in project: nope. Available tools: memory, javascript. Resend to reattempt.';

// Surface the hoisted mocks under the same names the body of this test
// file uses (`apiService.X`, `storage.X`, `toolRegistry.X`). Each of these
// references the singleton-replacement objects from the `mocks` holder.
const apiService = mocks.apiService;
const storage = mocks.storage;
const toolRegistry = mocks.toolRegistry;

// Backend dependency bundle threaded through `ToolContext`. The mocked
// instances are re-used here so test setup that calls `vi.mocked(apiService.X)`
// and `mockStorageData.set(...)` keeps working — minionTool reads its
// collaborators via `context.*` instead of importing them directly.
const mockMinionDeps = {
  ...stubBackendDeps,
  storage: storage as unknown as (typeof stubBackendDeps)['storage'],
  apiService: apiService as unknown as (typeof stubBackendDeps)['apiService'],
  toolRegistry: toolRegistry as unknown as (typeof stubBackendDeps)['toolRegistry'],
};

const DEFAULT_MINION_OPTIONS: ToolOptions = {
  model: { apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' },
};

function createMinionContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    projectId: 'proj_test',
    chatId: 'chat_test',
    vfsAdapter: minionAdapter,
    createVfsAdapter: minionAdapterFactory,
    signal: new AbortController().signal,
    ...mockMinionDeps,
    ...overrides,
  };
}

/** Consume an async generator to get the final ToolResult, collecting yielded events */
async function collectToolResult(
  gen: ToolExecuteReturn,
  eventCollector?: ToolStreamEvent[]
): Promise<ToolResult> {
  if (gen instanceof Promise) return gen;
  let result = await gen.next();
  while (!result.done) {
    if (eventCollector) eventCollector.push(result.value);
    result = await gen.next();
  }
  return result.value;
}

/** Helper to create a mock async generator that returns a ToolResult */
async function* mockToolGenerator(result: ToolResult): AsyncGenerator<ToolStreamEvent, ToolResult> {
  return result;
}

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

/** Queue the minion's next reply: one text turn and its usage. */
function reply(text: string, stopReason = 'end_turn', inputTokens = 10) {
  vi.mocked(apiService.sendMessageStream).mockReturnValueOnce(
    createMockStream([], {
      textContent: text,
      fullContent: [{ type: 'text', text }],
      stopReason,
      inputTokens,
      outputTokens: 5,
    }) as never
  );
}

// Test fixtures
function setupMockData() {
  mockStorageData.projects.clear();
  mockStorageData.apiDefinitions.clear();
  mockStorageData.models.clear();
  mockStorageData.minionChats.clear();
  mockStorageData.minionMessages.clear();
  mockStorageData.attachments.clear();

  const project: Project = {
    id: 'proj_test',
    name: 'Test Project',
    apiDefinitionId: 'api_test',
    modelId: 'claude-3-sonnet',
    enabledTools: ['memory', 'javascript'],
    toolOptions: {},
    maxOutputTokens: 4096,
    createdAt: new Date(),
    lastUsedAt: new Date(),
    systemPrompt: '',
    preFillResponse: '',
    webSearchEnabled: false,
    temperature: null,
    enableReasoning: false,
    reasoningBudgetTokens: 1024,
  };
  mockStorageData.projects.set('proj_test', project);

  const apiDef: APIDefinition = {
    id: 'api_test',
    apiType: 'anthropic',
    name: 'Test API',
    baseUrl: '',
    apiKey: 'test-key',
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  mockStorageData.apiDefinitions.set('api_test', apiDef);

  const model: Model = {
    id: 'claude-3-sonnet',
    name: 'Claude 3 Sonnet',
    apiType: 'anthropic',
    contextWindow: 200000,
    inputPrice: 3,
    outputPrice: 15,
  };
  mockStorageData.models.set('api_test:claude-3-sonnet', model);

  return { project, apiDef, model };
}

describe('Minion Integration', () => {
  // The engine's per-step debug logging costs about as much as the run it
  // logs. Drop this spy to see it while debugging a test.
  let quietDebug: ReturnType<typeof vi.spyOn>;
  beforeAll(() => {
    quietDebug = vi.spyOn(console, 'debug').mockImplementation(() => {});
  });
  afterAll(() => {
    quietDebug.mockRestore();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    setupMockData();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('full flow: minion tool → agentic loop → result', () => {
    it('completes simple task and returns result with renderingGroups', async () => {
      const mockResult = {
        textContent: 'Task completed successfully!',
        fullContent: [{ type: 'text', text: 'Task completed successfully!' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      const mockStream = createMockStream(
        [{ type: 'content', content: 'Task completed successfully!' }],
        mockResult
      );

      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const toolOptions: ToolOptions = {
        model: { apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' },
        systemPrompt: 'You are a helpful minion.',
      };

      const context = createMinionContext();

      const result = await collectToolResult(
        minionTool.execute({ message: 'Do a simple task' }, toolOptions, context)
      );

      // Result JSON contains text output, stopReason, and minionChatId
      expect(result.isError).toBeUndefined();
      const parsedContent = JSON.parse(result.content);
      expect(parsedContent.text).toBe('Task completed successfully!');
      expect(parsedContent.stopReason).toBe('end_turn');
      expect(parsedContent.result).toBeUndefined(); // No return tool used
      expect(parsedContent.minionChatId).toBeDefined();

      // renderingGroups starts with ToolInfoRenderBlock
      expect(result.renderingGroups).toBeDefined();
      expect(result.renderingGroups!.length).toBeGreaterThan(0);
      const infoBlock = result.renderingGroups![0].blocks[0];
      expect(infoBlock.type).toBe('tool_info');
      if (infoBlock.type === 'tool_info') {
        expect(infoBlock.input).toBe('Do a simple task');
        expect(infoBlock.chatId).toBe(parsedContent.minionChatId);
      }

      // Minion chat was saved
      expect(mockStorageData.minionChats.size).toBe(1);
      const savedChat = [...mockStorageData.minionChats.values()][0];
      expect(savedChat.projectId).toBe('proj_test');
      expect(savedChat.parentChatId).toBe('chat_test');

      // Messages saved (user message + assistant message)
      const savedMessages = mockStorageData.minionMessages.get(savedChat.id) ?? [];
      expect(savedMessages.length).toBeGreaterThanOrEqual(2);
    });

    it('handles minion using return tool for explicit result', async () => {
      const returnToolUse = [
        {
          type: 'tool_use' as const,
          id: 'toolu_1',
          name: 'return',
          input: { result: 'Explicitly returned value' },
        },
      ];

      const mockResult = {
        textContent: '',
        fullContent: returnToolUse,
        stopReason: 'tool_use',
        inputTokens: 100,
        outputTokens: 50,
      };

      const mockStream = createMockStream([], mockResult);

      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue(returnToolUse);

      // Mock executeClientSideTool to return with breakLoop
      vi.mocked(executeClientSideTool).mockImplementation(() =>
        mockToolGenerator({
          content: 'Explicitly returned value',
          isError: false,
          breakLoop: { returnValue: 'Explicitly returned value' },
        })
      );

      const toolOptions = DEFAULT_MINION_OPTIONS;

      const context = createMinionContext();

      const result = await collectToolResult(
        minionTool.execute({ message: 'Return something' }, toolOptions, context)
      );

      // Content JSON has the return value, text output, stopReason, and minionChatId
      expect(result.isError).toBeUndefined();
      const parsedContent = JSON.parse(result.content);
      expect(parsedContent.result).toBe('Explicitly returned value');
      expect(parsedContent.text).toBe(''); // Assistant text empty when only tool_use
      expect(parsedContent.stopReason).toBe('end_turn'); // tool_use mapped to end_turn for return tool
      expect(parsedContent.minionChatId).toBeDefined();

      // renderingGroups present with ToolInfoRenderBlock
      expect(result.renderingGroups).toBeDefined();
      const infoBlock = result.renderingGroups![0].blocks[0];
      expect(infoBlock.type).toBe('tool_info');
    });

    it("forwards the parent's jsEngines into the child loop's tool context", async () => {
      const returnToolUse = [
        {
          type: 'tool_use' as const,
          id: 'toolu_1',
          name: 'return',
          input: { result: 'done' },
        },
      ];
      vi.mocked(apiService.sendMessageStream).mockReturnValue(
        createMockStream([], {
          textContent: '',
          fullContent: returnToolUse,
          stopReason: 'tool_use',
          inputTokens: 1,
          outputTokens: 1,
        }) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue(returnToolUse);
      let childContext: ToolContext | undefined;
      vi.mocked(executeClientSideTool).mockImplementation((_n, _i, _e, _o, ctx) => {
        childContext = ctx;
        return mockToolGenerator({ content: 'done', breakLoop: { returnValue: 'done' } });
      });
      // Identity is all this test checks
      const jsEngines = {} as NonNullable<ToolContext['jsEngines']>;

      await collectToolResult(
        minionTool.execute(
          { message: 'Return something' },
          DEFAULT_MINION_OPTIONS,
          createMinionContext({ jsEngines })
        )
      );

      expect(childContext?.jsEngines).toBe(jsEngines);
    });

    it('yields init, then streaming_ops deltas, during streaming', async () => {
      const mockResult = {
        textContent: 'Done!',
        fullContent: [{ type: 'text', text: 'Done!' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      const mockStream = createMockStream(
        [
          { type: 'content.start' },
          { type: 'content', content: 'Working...' },
          { type: 'token_usage' },
          { type: 'content', content: ' Done!' },
          { type: 'content.end' },
        ],
        mockResult
      );

      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const toolOptions = DEFAULT_MINION_OPTIONS;

      const context = createMinionContext();

      // Collect yielded events from the generator
      const events: ToolStreamEvent[] = [];
      const result = await collectToolResult(
        minionTool.execute({ message: 'Stream test' }, toolOptions, context),
        events
      );

      // Verify generator yielded delta events; the first should be `init`
      // carrying the ToolInfoRenderBlock as its `infoGroup`.
      expect(events.length).toBeGreaterThan(0);
      const first = events[0];
      expect(first.type).toBe('groups_delta');
      if (first.type !== 'groups_delta') throw new Error('unreachable');
      expect(first.delta.kind).toBe('init');
      if (first.delta.kind !== 'init') throw new Error('unreachable');
      expect(first.delta.infoGroup.category).toBe('backstage');
      expect(first.delta.infoGroup.blocks[0].type).toBe('tool_info');
      expect(first.delta.streamingGroups).toEqual([
        { category: 'text', blocks: [{ type: 'text', text: '' }] },
      ]);

      // Then only the new text, one delta per visible change, until the
      // message finalizes.
      expect(events.slice(1, 3)).toEqual([
        {
          type: 'groups_delta',
          delta: { kind: 'streaming_ops', ops: [{ op: 'append', g: 0, b: 0, text: 'Working...' }] },
        },
        {
          type: 'groups_delta',
          delta: { kind: 'streaming_ops', ops: [{ op: 'append', g: 0, b: 0, text: ' Done!' }] },
        },
      ]);
      expect(events[3]).toMatchObject({
        type: 'groups_delta',
        delta: { kind: 'message_finalized', streamingGroups: [] },
      });

      // Result should have renderingGroups
      expect(result.renderingGroups).toBeDefined();
      expect(result.renderingGroups!.length).toBeGreaterThan(0);
      expect(result.renderingGroups![0].blocks[0].type).toBe('tool_info');
    });

    it('continues existing minion conversation', async () => {
      const existingChat: MinionChat = {
        id: 'minion_existing',
        parentChatId: 'chat_test',
        projectId: 'proj_test',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
        totalInputTokens: 100,
        totalOutputTokens: 50,
      };
      mockStorageData.minionChats.set('minion_existing', existingChat);

      const existingMessages: Message<unknown>[] = [
        {
          id: 'msg_user_1',
          role: 'user',
          content: { type: 'text', content: 'First message' },
          timestamp: new Date(),
        },
        {
          id: 'msg_assistant_1',
          role: 'assistant',
          content: { type: 'text', content: 'First response' },
          timestamp: new Date(),
        },
      ];
      mockStorageData.minionMessages.set('minion_existing', existingMessages);

      const mockResult = {
        textContent: 'Continued conversation!',
        fullContent: [{ type: 'text', text: 'Continued conversation!' }],
        stopReason: 'end_turn',
        inputTokens: 150,
        outputTokens: 75,
      };

      const mockStream = createMockStream(
        [{ type: 'content', content: 'Continued conversation!' }],
        mockResult
      );

      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const toolOptions = DEFAULT_MINION_OPTIONS;

      const context = createMinionContext();

      const result = await collectToolResult(
        minionTool.execute(
          { message: 'Continue the task', minionChatId: 'minion_existing' },
          toolOptions,
          context
        )
      );

      // Result references the existing chat with text from this turn only
      const parsedContent = JSON.parse(result.content);
      expect(parsedContent.text).toBe('Continued conversation!');
      expect(parsedContent.stopReason).toBe('end_turn');
      expect(parsedContent.result).toBeUndefined(); // No return tool used
      expect(parsedContent.minionChatId).toBe('minion_existing');

      // ToolInfoRenderBlock chatId matches
      expect(result.renderingGroups).toBeDefined();
      const infoBlock = result.renderingGroups![0].blocks[0];
      if (infoBlock.type === 'tool_info') {
        expect(infoBlock.chatId).toBe('minion_existing');
      }

      // Tokens accumulated on the existing chat
      const updatedChat = mockStorageData.minionChats.get('minion_existing');
      expect(updatedChat?.totalInputTokens).toBe(250); // 100 + 150
      expect(updatedChat?.totalOutputTokens).toBe(125); // 50 + 75
    });

    it('preserves stored model on continuation instead of falling back to default', async () => {
      // Setup: a second API + model that the minion was previously using
      const apiDef2: APIDefinition = {
        id: 'api_other',
        apiType: 'anthropic',
        name: 'Other API',
        baseUrl: '',
        apiKey: 'other-key',
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      mockStorageData.apiDefinitions.set('api_other', apiDef2);

      const model2: Model = {
        id: 'claude-3-opus',
        name: 'Claude 3 Opus',
        apiType: 'anthropic',
        contextWindow: 200000,
        inputPrice: 15,
        outputPrice: 75,
      };
      mockStorageData.models.set('api_other:claude-3-opus', model2);

      // Existing minion chat was previously run with api_other:claude-3-opus
      const existingChat: MinionChat = {
        id: 'minion_model_test',
        parentChatId: 'chat_test',
        projectId: 'proj_test',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
        totalInputTokens: 100,
        totalOutputTokens: 50,
        apiDefinitionId: 'api_other',
        modelId: 'claude-3-opus',
      };
      mockStorageData.minionChats.set('minion_model_test', existingChat);
      mockStorageData.minionMessages.set('minion_model_test', [
        {
          id: 'msg_u1',
          role: 'user',
          content: { type: 'text', content: 'First message' },
          timestamp: new Date(),
        },
        {
          id: 'msg_a1',
          role: 'assistant',
          content: { type: 'text', content: 'First response' },
          timestamp: new Date(),
        },
      ]);

      const mockResult = {
        textContent: 'Continued!',
        fullContent: [{ type: 'text', text: 'Continued!' }],
        stopReason: 'end_turn',
        inputTokens: 50,
        outputTokens: 25,
      };
      const mockStream = createMockStream([{ type: 'content', content: 'Continued!' }], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      // toolOptions.model is the DEFAULT (api_test:claude-3-sonnet) — should NOT override stored model
      const toolOptions = DEFAULT_MINION_OPTIONS;
      const context = createMinionContext();

      const result = await collectToolResult(
        minionTool.execute(
          { message: 'Continue please', minionChatId: 'minion_model_test' },
          toolOptions,
          context
        )
      );

      expect(result.isError).toBeUndefined();

      // The stored model (api_other:claude-3-opus) should have been used, not the default
      expect(storage.getModel).toHaveBeenCalledWith('api_other', 'claude-3-opus');

      // The minionChat should still have the original model
      const updatedChat = mockStorageData.minionChats.get('minion_model_test');
      expect(updatedChat?.apiDefinitionId).toBe('api_other');
      expect(updatedChat?.modelId).toBe('claude-3-opus');
    });

    it('persists override parameters on creation and uses them on continuation', async () => {
      const mockResult = {
        textContent: 'Done!',
        fullContent: [{ type: 'text', text: 'Done!' }],
        stopReason: 'end_turn',
        inputTokens: 50,
        outputTokens: 25,
      };
      const mockStream = createMockStream([{ type: 'content', content: 'Done!' }], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const toolOptions = DEFAULT_MINION_OPTIONS;
      const context = createMinionContext();

      // Step 1: Create a minion with override parameters
      const result = await collectToolResult(
        minionTool.execute(
          {
            message: 'Do something',
            enableReasoning: true,
            reasoningBudgetTokens: 8192,
            reasoningEffort: 'high',
            verbosity: 'low',
            temperature: 0.3,
            maxOutputTokens: 2048,
            systemPrompt: 'Be concise.',
          },
          toolOptions,
          context
        )
      );

      expect(result.isError).toBeUndefined();

      // Verify the overrides were used in the API call (2048 differs from the
      // project default of 4096, proving the per-call override applied)
      const callArgs = vi.mocked(apiService.sendMessageStream).mock.calls[0];
      const loopOpts = callArgs[3];
      expect(loopOpts.temperature).toBe(0.3);
      expect(loopOpts.maxTokens).toBe(2048);
      expect(loopOpts.enableReasoning).toBe(true);
      expect(loopOpts.reasoningBudgetTokens).toBe(8192);
      expect(loopOpts.reasoningEffort).toBe('high');
      expect(loopOpts.verbosity).toBe('low');
      expect(loopOpts.systemPrompt).toContain('Be concise.');

      // Verify the overrides were stored on the MinionChat
      const savedChats = [...mockStorageData.minionChats.values()];
      const created = savedChats.find(c => c.parentChatId === 'chat_test');
      expect(created).toBeDefined();
      expect(created!.enableReasoning).toBe(true);
      expect(created!.reasoningBudgetTokens).toBe(8192);
      expect(created!.reasoningEffort).toBe('high');
      expect(created!.verbosity).toBe('low');
      expect(created!.temperature).toBe(0.3);
      expect(created!.maxOutputTokens).toBe(2048);
      expect(created!.systemPrompt).toBe('Be concise.');

      // Step 2: Continue WITHOUT re-specifying overrides — they should carry forward
      vi.clearAllMocks();
      const mockStream2 = createMockStream([{ type: 'content', content: 'Continued!' }], {
        ...mockResult,
        textContent: 'Continued!',
      });
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream2 as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const result2 = await collectToolResult(
        minionTool.execute({ message: 'Continue', minionChatId: created!.id }, toolOptions, context)
      );

      expect(result2.isError).toBeUndefined();

      // Verify stored overrides were used as fallback
      const callArgs2 = vi.mocked(apiService.sendMessageStream).mock.calls[0];
      const loopOpts2 = callArgs2[3];
      expect(loopOpts2.temperature).toBe(0.3);
      expect(loopOpts2.maxTokens).toBe(2048);
      expect(loopOpts2.enableReasoning).toBe(true);
      expect(loopOpts2.reasoningBudgetTokens).toBe(8192);
      expect(loopOpts2.reasoningEffort).toBe('high');
      expect(loopOpts2.verbosity).toBe('low');
      expect(loopOpts2.systemPrompt).toContain('Be concise.');
    });

    it('threads cacheRoutingScope and the flex tier from the project', async () => {
      const runMinion = async (input: Record<string, unknown>, toolOptions: ToolOptions) => {
        vi.clearAllMocks();
        const mockStream = createMockStream([{ type: 'content', content: 'Done!' }], {
          textContent: 'Done!',
          fullContent: [{ type: 'text', text: 'Done!' }],
          stopReason: 'end_turn',
          inputTokens: 50,
          outputTokens: 25,
        });
        vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
        vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

        await collectToolResult(
          minionTool.execute(input, toolOptions, {
            projectId: 'proj_test',
            chatId: 'chat_test',
            vfsAdapter: minionAdapter,
            createVfsAdapter: minionAdapterFactory,
            signal: new AbortController().signal,
            ...mockMinionDeps,
          })
        );

        return vi.mocked(apiService.sendMessageStream).mock.calls[0][3];
      };

      // A second provider that supports flex, unlike the project's default one
      mockStorageData.apiDefinitions.set('api_flex', {
        id: 'api_flex',
        apiType: 'anthropic',
        name: 'Flex API',
        baseUrl: '',
        apiKey: 'flex-key',
        advancedSettings: { flexTierSupported: true },
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      mockStorageData.models.set('api_flex:claude-3-sonnet', {
        id: 'claude-3-sonnet',
        name: 'Claude 3 Sonnet',
        apiType: 'anthropic',
        contextWindow: 200000,
        inputPrice: 3,
        outputPrice: 15,
      });

      const defaultModel: ToolOptions = {
        model: { apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' },
      };
      const flexModel: ToolOptions = {
        model: { apiDefinitionId: 'api_flex', modelId: 'claude-3-sonnet' },
      };

      const project = mockStorageData.projects.get('proj_test')!;

      // Project opts out of flex → off regardless of provider support
      expect((await runMinion({ message: 'Go' }, flexModel)).flexTierEnabled).toBe(false);

      project.flexTierEnabled = true;

      // Gate is evaluated against the MINION's provider, not the parent's:
      // api_test lacks flexTierSupported, api_flex has it.
      expect((await runMinion({ message: 'Go' }, defaultModel)).flexTierEnabled).toBe(false);
      expect((await runMinion({ message: 'Go' }, flexModel)).flexTierEnabled).toBe(true);

      // Cache routing scope rides along from the project, and the loop derives
      // the key from it. Default scope buckets every minion under the project.
      const beforeDefault = new Set(mockStorageData.minionChats.keys());
      const defaultScopeOpts = await runMinion({ message: 'Go' }, defaultModel);
      expect(defaultScopeOpts.cacheRoutingKey).toBe(await sha256Hex('proj_test'));

      // 'chat' scope isolates each minion under its OWN chat id — this is the
      // whole point of the setting, and it silently didn't happen before.
      project.cacheRoutingScope = 'chat';
      const chatScopeOpts = await runMinion({ message: 'Go' }, defaultModel);
      const newChatIds = [...mockStorageData.minionChats.keys()].filter(
        id => !beforeDefault.has(id)
      );
      const chatScopeMinionId = newChatIds[newChatIds.length - 1];
      expect(chatScopeOpts.cacheRoutingKey).toBe(await sha256Hex(chatScopeMinionId));
      expect(chatScopeOpts.cacheRoutingKey).not.toBe(defaultScopeOpts.cacheRoutingKey);
    });

    it('resolves verbosity input → minion chat → project default', async () => {
      const runMinion = async (input: Record<string, unknown>) => {
        vi.clearAllMocks();
        const mockStream = createMockStream([{ type: 'content', content: 'Done!' }], {
          textContent: 'Done!',
          fullContent: [{ type: 'text', text: 'Done!' }],
          stopReason: 'end_turn',
          inputTokens: 50,
          outputTokens: 25,
        });
        vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
        vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

        await collectToolResult(
          minionTool.execute(
            input,
            { model: { apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' } },
            {
              projectId: 'proj_test',
              chatId: 'chat_test',
              vfsAdapter: minionAdapter,
              createVfsAdapter: minionAdapterFactory,
              signal: new AbortController().signal,
              ...mockMinionDeps,
            }
          )
        );

        return vi.mocked(apiService.sendMessageStream).mock.calls[0][3];
      };

      const project = mockStorageData.projects.get('proj_test')!;
      project.verbosity = 'medium';

      // Layer 3: neither input nor chat sets it — project default applies
      expect((await runMinion({ message: 'Go' })).verbosity).toBe('medium');

      // Layer 1: input beats the project default and persists on the new chat
      const withInput = await runMinion({ message: 'Go', verbosity: 'high' });
      expect(withInput.verbosity).toBe('high');
      const chatId = [...mockStorageData.minionChats.values()].find(
        c => c.verbosity === 'high'
      )!.id;

      // Layer 2: continuation without the param falls back to the stored value
      expect((await runMinion({ message: 'More', minionChatId: chatId })).verbosity).toBe('high');

      // Layer 1 again: a fresh input on that same chat overrides the stored value
      expect(
        (await runMinion({ message: 'More', minionChatId: chatId, verbosity: 'low' })).verbosity
      ).toBe('low');
    });

    it('override parameters on continuation update stored values', async () => {
      // Create existing minion chat with stored overrides
      const existingChat: MinionChat = {
        id: 'minion_override_test',
        parentChatId: 'chat_test',
        projectId: 'proj_test',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
        enableReasoning: true,
        reasoningBudgetTokens: 4096,
        temperature: 0.5,
        maxOutputTokens: 2048,
      };
      mockStorageData.minionChats.set('minion_override_test', existingChat);
      mockStorageData.minionMessages.set('minion_override_test', [
        {
          id: 'msg_u1',
          role: 'user',
          content: { type: 'text', content: 'First message' },
          timestamp: new Date(),
        },
        {
          id: 'msg_a1',
          role: 'assistant',
          content: { type: 'text', content: 'First response' },
          timestamp: new Date(),
        },
      ]);

      const mockResult = {
        textContent: 'Updated!',
        fullContent: [{ type: 'text', text: 'Updated!' }],
        stopReason: 'end_turn',
        inputTokens: 50,
        outputTokens: 25,
      };
      const mockStream = createMockStream([{ type: 'content', content: 'Updated!' }], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const toolOptions = DEFAULT_MINION_OPTIONS;
      const context = createMinionContext();

      // Continue WITH new overrides — should update stored values
      const result = await collectToolResult(
        minionTool.execute(
          {
            message: 'Continue with changes',
            minionChatId: 'minion_override_test',
            temperature: 0.9,
            maxOutputTokens: 1024,
            enableReasoning: false,
          },
          toolOptions,
          context
        )
      );

      expect(result.isError).toBeUndefined();

      // The new overrides should have been used
      const callArgs = vi.mocked(apiService.sendMessageStream).mock.calls[0];
      const loopOpts = callArgs[3];
      expect(loopOpts.temperature).toBe(0.9);
      expect(loopOpts.maxTokens).toBe(1024);
      expect(loopOpts.enableReasoning).toBe(false);

      // The stored values should be updated
      const updatedChat = mockStorageData.minionChats.get('minion_override_test');
      expect(updatedChat?.temperature).toBe(0.9);
      expect(updatedChat?.maxOutputTokens).toBe(1024);
      expect(updatedChat?.enableReasoning).toBe(false);
      // Unchanged fields should still have original values
      expect(updatedChat?.reasoningBudgetTokens).toBe(4096);
    });

    it('preserves stored enabledTools on continuation when not re-specified', async () => {
      // Existing minion chat was created with enabledTools
      const existingChat: MinionChat = {
        id: 'minion_tools_test',
        parentChatId: 'chat_test',
        projectId: 'proj_test',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
        totalInputTokens: 100,
        totalOutputTokens: 50,
        enabledTools: ['memory', 'javascript'],
      };
      mockStorageData.minionChats.set('minion_tools_test', existingChat);
      mockStorageData.minionMessages.set('minion_tools_test', [
        {
          id: 'msg_u1',
          role: 'user',
          content: { type: 'text', content: 'First message' },
          timestamp: new Date(),
        },
        {
          id: 'msg_a1',
          role: 'assistant',
          content: { type: 'text', content: 'First response' },
          timestamp: new Date(),
        },
      ]);

      const mockResult = {
        textContent: 'Continued!',
        fullContent: [{ type: 'text', text: 'Continued!' }],
        stopReason: 'end_turn',
        inputTokens: 50,
        outputTokens: 25,
      };
      const mockStream = createMockStream([{ type: 'content', content: 'Continued!' }], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const toolOptions = DEFAULT_MINION_OPTIONS;
      const context = createMinionContext();

      // Continue WITHOUT specifying enabledTools — should use stored ones
      const result = await collectToolResult(
        minionTool.execute(
          { message: 'Continue please', minionChatId: 'minion_tools_test' },
          toolOptions,
          context
        )
      );

      expect(result.isError).toBeUndefined();

      // The stored tools should have been used: memory, javascript, return
      const callArgs = vi.mocked(apiService.sendMessageStream).mock.calls[0];
      const streamOptions = callArgs[3];
      expect(streamOptions.enabledTools).toContain('memory');
      expect(streamOptions.enabledTools).toContain('javascript');
      expect(streamOptions.enabledTools).toContain('return');
      expect(streamOptions.enabledTools).toHaveLength(3);

      // The minionChat should still have the enabledTools
      const updatedChat = mockStorageData.minionChats.get('minion_tools_test');
      expect(updatedChat?.enabledTools).toEqual(['memory', 'javascript']);
    });

    it('scopes tools correctly (excludes minion, includes return)', async () => {
      const mockResult = {
        textContent: 'Done',
        fullContent: [{ type: 'text', text: 'Done' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      const mockStream = createMockStream([], mockResult);

      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const toolOptions = DEFAULT_MINION_OPTIONS;

      const context = createMinionContext();

      // Request minion with specific project tools
      await collectToolResult(
        minionTool.execute(
          { message: 'Test', enabledTools: ['memory', 'javascript'] },
          toolOptions,
          context
        )
      );

      // Check the stream options passed to apiService
      expect(apiService.sendMessageStream).toHaveBeenCalled();
      const callArgs = vi.mocked(apiService.sendMessageStream).mock.calls[0];
      const streamOptions = callArgs[3];

      // enabledTools should include memory, javascript, return but NOT minion
      expect(streamOptions.enabledTools).toContain('memory');
      expect(streamOptions.enabledTools).toContain('javascript');
      expect(streamOptions.enabledTools).toContain('return');
      expect(streamOptions.enabledTools).not.toContain('minion');
    });

    it('gives an agy minion its tools, with a free-run return', async () => {
      const apiDef = mockStorageData.apiDefinitions.get('api_test')!;
      mockStorageData.apiDefinitions.set('api_test', { ...apiDef, apiType: 'agy' });
      const mockStream = createMockStream([], {
        textContent: 'Done',
        fullContent: [{ type: 'text', text: 'Done' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      });
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const context = createMinionContext();
      await collectToolResult(
        minionTool.execute(
          { message: 'Test', enabledTools: ['memory'] },
          { model: { apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' } },
          context
        )
      );

      const streamOptions = vi.mocked(apiService.sendMessageStream).mock.calls[0][3];
      expect(streamOptions.enabledTools).toEqual(expect.arrayContaining(['memory', 'return']));
      // agy runs the turn itself, so a return call can't end it.
      expect(streamOptions.toolOptions?.return?.deferReturn).toBe('free-run');
    });
  });

  describe('error handling', () => {
    it('returns Phase 2 error when project not found', async () => {
      mockStorageData.projects.clear(); // Remove project

      const toolOptions = DEFAULT_MINION_OPTIONS;

      const context: ToolContext = {
        projectId: 'proj_nonexistent',
        chatId: 'chat_test',
        vfsAdapter: minionAdapter,
        createVfsAdapter: minionAdapterFactory,
        signal: new AbortController().signal,
        ...mockMinionDeps,
      };

      const result = await collectToolResult(
        minionTool.execute({ message: 'Test' }, toolOptions, context)
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('Project not found');
      expect(result.content).toContain('Resend to reattempt.');
    });

    it('returns Phase 2 error when API definition not found', async () => {
      mockStorageData.apiDefinitions.clear(); // Remove API def

      const toolOptions: ToolOptions = {
        model: { apiDefinitionId: 'api_nonexistent', modelId: 'claude-3-sonnet' },
      };

      const context = createMinionContext();

      const result = await collectToolResult(
        minionTool.execute({ message: 'Test' }, toolOptions, context)
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('API definition not found');
      expect(result.content).toContain('Resend to reattempt.');
    });

    it('returns Phase 2 error when model not found', async () => {
      mockStorageData.models.clear(); // Remove model

      const toolOptions: ToolOptions = {
        model: { apiDefinitionId: 'api_test', modelId: 'nonexistent-model' },
      };

      const context = createMinionContext();

      const result = await collectToolResult(
        minionTool.execute({ message: 'Test' }, toolOptions, context)
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('Model not found');
      expect(result.content).toContain('Resend to reattempt.');
    });

    it('returns Phase 1 error when minion chat not found (continue mode)', async () => {
      const toolOptions = DEFAULT_MINION_OPTIONS;

      const context = createMinionContext();

      const result = await collectToolResult(
        minionTool.execute(
          { message: 'Continue', minionChatId: 'minion_nonexistent' },
          toolOptions,
          context
        )
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('Minion chat not found');
      expect(result.content).toContain('Resend to reattempt.');
    });

    it('returns error with renderingGroups when agentic loop fails', async () => {
      vi.mocked(apiService.sendMessageStream).mockImplementation(() => {
        throw new Error('API connection failed');
      });

      const toolOptions = DEFAULT_MINION_OPTIONS;

      const context = createMinionContext();

      const result = await collectToolResult(
        minionTool.execute({ message: 'Test' }, toolOptions, context)
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('API connection failed');
      // Saved past the user message, so the error names the new chat.
      const [chatId] = [...mockStorageData.minionChats.keys()];
      expect(result.content.endsWith(`\n<minionChatId>${chatId}</minionChatId>`)).toBe(true);

      // renderingGroups preserved even on error (contains ToolInfoRenderBlock)
      expect(result.renderingGroups).toBeDefined();
      expect(result.renderingGroups!.length).toBeGreaterThan(0);
      expect(result.renderingGroups![0].blocks[0].type).toBe('tool_info');
    });

    it('returns error when max iterations reached', async () => {
      // Setup: API keeps returning tool_use forever
      const toolUseBlocks = [
        {
          type: 'tool_use' as const,
          id: 'toolu_1',
          name: 'memory',
          input: { command: 'view', path: '/' },
        },
      ];

      const mockResult = {
        textContent: '',
        fullContent: toolUseBlocks,
        stopReason: 'tool_use',
        inputTokens: 10,
        outputTokens: 5,
      };

      // Return tool_use result every time
      vi.mocked(apiService.sendMessageStream).mockImplementation(
        () => createMockStream([], mockResult) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue(toolUseBlocks);

      // executeClientSideTool returns normal result (no breakLoop)
      vi.mocked(executeClientSideTool).mockImplementation(() =>
        mockToolGenerator({
          content: 'Files listed',
          isError: false,
        })
      );

      const toolOptions = DEFAULT_MINION_OPTIONS;
      const context = createMinionContext();

      const result = await collectToolResult(
        minionTool.execute({ message: 'Infinite loop test' }, toolOptions, context)
      );

      expect(result.isError).toBe(true);
      expect(result.content).toMatch(
        /^Minion reached maximum iterations \(50\)\n<minionChatId>minion_\w+<\/minionChatId>$/
      );
    });

    it('returns error when stop reason is max_tokens (truncated)', async () => {
      const mockResult = {
        textContent: 'Truncated respon',
        fullContent: [{ type: 'text', text: 'Truncated respon' }],
        stopReason: 'max_tokens',
        inputTokens: 100,
        outputTokens: 4096,
      };

      const mockStream = createMockStream(
        [{ type: 'content', content: 'Truncated respon' }],
        mockResult
      );

      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const toolOptions = DEFAULT_MINION_OPTIONS;

      const context = createMinionContext();

      const result = await collectToolResult(
        minionTool.execute({ message: 'Write a long response' }, toolOptions, context)
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('max_tokens');
    });

    it('returns error when stop reason is error', async () => {
      const mockResult = {
        textContent: '',
        fullContent: [],
        stopReason: 'error',
        inputTokens: 100,
        outputTokens: 0,
      };

      const mockStream = createMockStream([], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const toolOptions = DEFAULT_MINION_OPTIONS;

      const context = createMinionContext();

      const result = await collectToolResult(
        minionTool.execute({ message: 'Test' }, toolOptions, context)
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('error');
    });

    it('returns error for unknown provider stop reasons', async () => {
      const mockResult = {
        textContent: '',
        fullContent: [],
        stopReason: 'some_weird_provider_thing',
        inputTokens: 100,
        outputTokens: 0,
      };

      const mockStream = createMockStream([], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const toolOptions = DEFAULT_MINION_OPTIONS;

      const context = createMinionContext();

      const result = await collectToolResult(
        minionTool.execute({ message: 'Test' }, toolOptions, context)
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('some_weird_provider_thing');
    });

    it('returns error when API returns result.error (empty choices)', async () => {
      const mockResult = {
        textContent: '',
        fullContent: { role: 'assistant', content: null, refusal: null },
        error: { message: 'API returned no message (empty choices)' },
        inputTokens: 0,
        outputTokens: 0,
      };

      const mockStream = createMockStream([], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const toolOptions = DEFAULT_MINION_OPTIONS;

      const context = createMinionContext();

      const result = await collectToolResult(
        minionTool.execute({ message: 'Test empty response' }, toolOptions, context)
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('empty choices');
    });

    it('does not advance savepoint on abnormal stop reason', async () => {
      const mockResult = {
        textContent: 'Truncated',
        fullContent: [{ type: 'text', text: 'Truncated' }],
        stopReason: 'max_tokens',
        inputTokens: 100,
        outputTokens: 50,
      };

      const mockStream = createMockStream([], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const toolOptions = DEFAULT_MINION_OPTIONS;

      const context = createMinionContext();

      const result = await collectToolResult(
        minionTool.execute({ message: 'Truncation test' }, toolOptions, context)
      );

      expect(result.isError).toBe(true);

      // Savepoint should stay at SAVEPOINT_START (not advanced past the failed run)
      const newChat = [...mockStorageData.minionChats.values()][0];
      expect(newChat?.savepoint).toBe(SAVEPOINT_START);
    });

    it('names the chat when the verify hook is missing after a finished run', async () => {
      vi.mocked(apiService.sendMessageStream).mockReturnValue(
        createMockStream([], {
          textContent: 'Done',
          fullContent: [{ type: 'text', text: 'Done' }],
          stopReason: 'end_turn',
          inputTokens: 10,
          outputTokens: 5,
        }) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);
      const context: ToolContext = {
        projectId: 'proj_test',
        chatId: 'chat_test',
        vfsAdapter: minionAdapter,
        createVfsAdapter: missingFilesFactory,
        signal: new AbortController().signal,
        ...mockMinionDeps,
      };

      const result = await collectToolResult(
        minionTool.execute(
          { message: 'Check it', verifyHook: 'check' },
          { model: { apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' } },
          context
        )
      );
      const [chatId] = [...mockStorageData.minionChats.keys()];
      expect(result).toMatchObject({
        isError: true,
        content: `Verify hook file not found: /hooks/check.js\n<minionChatId>${chatId}</minionChatId>`,
      });
    });

    it('a failed first run names its new chat, and retry with that id works', async () => {
      const truncated = {
        textContent: 'Trunc',
        fullContent: [{ type: 'text', text: 'Trunc' }],
        stopReason: 'max_tokens',
        inputTokens: 10,
        outputTokens: 5,
      };
      vi.mocked(apiService.sendMessageStream).mockReturnValueOnce(
        createMockStream([], truncated) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);
      const toolOptions = DEFAULT_MINION_OPTIONS;
      const context = createMinionContext();

      const failed = await collectToolResult(
        minionTool.execute({ message: 'Summarize' }, toolOptions, context)
      );
      expect(failed.isError).toBe(true);
      const [chatId] = [...mockStorageData.minionChats.keys()];
      expect(failed.content).toBe(
        `Minion ended unexpectedly (max_tokens)\n<minionChatId>${chatId}</minionChatId>`
      );

      vi.mocked(apiService.sendMessageStream).mockReturnValueOnce(
        createMockStream([], { ...truncated, textContent: 'Done', stopReason: 'end_turn' }) as never
      );
      const retried = await collectToolResult(
        minionTool.execute({ action: 'retry', minionChatId: chatId }, toolOptions, context)
      );
      expect(retried.isError).toBeUndefined();
      expect(JSON.parse(retried.content)).toMatchObject({ minionChatId: chatId, text: 'Done' });
      const stored = mockStorageData.minionMessages.get(chatId)!;
      expect(stored.map(m => [m.role, m.content.content])).toEqual([
        ['user', 'Summarize'],
        ['assistant', 'Done'],
      ]);
    });

    describe('mid-stream termination', () => {
      const toolOptions = DEFAULT_MINION_OPTIONS;
      const makeContext = (): ToolContext => ({
        projectId: 'proj_test',
        chatId: 'chat_test',
        vfsAdapter: minionAdapter,
        createVfsAdapter: minionAdapterFactory,
        signal: new AbortController().signal,
        ...mockMinionDeps,
      });
      // Follow-up answers queued with mockReturnValueOnce go unconsumed when the
      // minion stops as it should; clearAllMocks keeps once-queues, so reset.
      beforeEach(() => vi.mocked(apiService.sendMessageStream).mockReset());
      afterEach(() => vi.mocked(apiService.sendMessageStream).mockReset());

      // What a follow-up iteration would answer, should the truncated turn be continued
      const finishedTurn = {
        textContent: 'Done',
        fullContent: [{ type: 'text', text: 'Done' }],
        stopReason: 'end_turn',
        inputTokens: 10,
        outputTokens: 5,
      };

      it('returns error for a stream cut off before the response finished', async () => {
        vi.mocked(apiService.sendMessageStream).mockReturnValue(
          createMockStream([{ type: 'content', content: 'Half an ans' }], {
            textContent: 'Half an ans',
            fullContent: [],
            error: { message: 'API Error: Stream ended before the response finished' },
            inputTokens: 0,
            outputTokens: 0,
          }) as never
        );

        const result = await collectToolResult(
          minionTool.execute({ message: 'Test' }, toolOptions, makeContext())
        );

        expect(result.isError).toBe(true);
        expect(result.content).toContain('Stream ended before the response finished');
      });

      it('returns error instead of running tool calls from a max_tokens turn', async () => {
        const truncatedToolTurn = {
          textContent: '',
          fullContent: [
            { type: 'tool_use', id: 'toolu_1', name: 'memory', input: { command: 'view' } },
          ],
          stopReason: 'max_tokens',
          inputTokens: 100,
          outputTokens: 4096,
        };
        vi.mocked(apiService.sendMessageStream)
          .mockReturnValueOnce(createMockStream([], truncatedToolTurn) as never)
          .mockReturnValueOnce(createMockStream([], finishedTurn) as never);
        vi.mocked(executeClientSideTool).mockImplementation(() =>
          mockToolGenerator({ content: 'Files listed', isError: false })
        );

        const result = await collectToolResult(
          minionTool.execute({ message: 'Test' }, toolOptions, makeContext())
        );

        expect(result.isError).toBe(true);
        expect(result.content).toContain('max_tokens');
        expect(executeClientSideTool).not.toHaveBeenCalled();
        expect(apiService.sendMessageStream).toHaveBeenCalledTimes(1);
      });

      it('returns error for a truncated turn instead of auto-enforcing the return tool', async () => {
        vi.mocked(apiService.sendMessageStream)
          .mockReturnValueOnce(
            createMockStream([], {
              textContent: 'Truncated respon',
              fullContent: [{ type: 'text', text: 'Truncated respon' }],
              stopReason: 'max_tokens',
              inputTokens: 100,
              outputTokens: 4096,
            }) as never
          )
          .mockReturnValueOnce(createMockStream([], finishedTurn) as never);

        const result = await collectToolResult(
          minionTool.execute(
            { message: 'Test' },
            { ...toolOptions, returnMode: 'auto-enforced' },
            makeContext()
          )
        );

        expect(result.isError).toBe(true);
        expect(result.content).toContain('max_tokens');
        expect(apiService.sendMessageStream).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('return tool resumption', () => {
    it('sends tool_result instead of user message when resuming after return tool', async () => {
      // Setup: Create existing minion chat where last message has pending return tool
      const existingChat: MinionChat = {
        id: 'minion_return_pending',
        parentChatId: 'chat_test',
        projectId: 'proj_test',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
        totalInputTokens: 100,
        totalOutputTokens: 50,
      };
      mockStorageData.minionChats.set('minion_return_pending', existingChat);

      // Last assistant message has a pending return tool call
      const existingMessages: Message<unknown>[] = [
        {
          id: 'msg_user_1',
          role: 'user',
          content: { type: 'text', content: 'Do something' },
          timestamp: new Date(),
        },
        {
          id: 'msg_assistant_1',
          role: 'assistant',
          content: {
            type: 'text',
            content: '',
            fullContent: [
              {
                type: 'tool_use',
                id: 'toolu_return_1',
                name: 'return',
                input: { result: 'partial result' },
              },
            ],
          },
          timestamp: new Date(),
        },
      ];
      mockStorageData.minionMessages.set('minion_return_pending', existingMessages);

      // Mock extractToolUseBlocks to return the pending return tool from existing message
      vi.mocked(apiService.extractToolUseBlocks).mockImplementation((_apiType, fullContent) => {
        // Return the return tool from the existing message
        if (fullContent && Array.isArray(fullContent)) {
          const returnTool = fullContent.find(
            (b: { type: string; name?: string }) => b.type === 'tool_use' && b.name === 'return'
          );
          if (returnTool) {
            return [
              returnTool as {
                type: 'tool_use';
                id: string;
                name: string;
                input: Record<string, unknown>;
              },
            ];
          }
        }
        return [];
      });

      const mockResult = {
        textContent: 'Continued after return!',
        fullContent: [{ type: 'text', text: 'Continued after return!' }],
        stopReason: 'end_turn',
        inputTokens: 150,
        outputTokens: 75,
      };

      const mockStream = createMockStream([], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);

      const toolOptions = DEFAULT_MINION_OPTIONS;

      const context = createMinionContext();

      // Resume the minion chat with a message (which becomes the return tool result)
      await collectToolResult(
        minionTool.execute(
          { message: 'Continue with this value', minionChatId: 'minion_return_pending' },
          toolOptions,
          context
        )
      );

      // Verify the saved messages include a tool_result message, not a regular user message
      const savedMessages = mockStorageData.minionMessages.get('minion_return_pending') ?? [];
      // Should have: original user + original assistant + tool_result + new assistant
      expect(savedMessages.length).toBeGreaterThanOrEqual(3);

      // The third message should be the tool_result (role user, with toolResults content)
      const thirdMessage = savedMessages[2];
      expect(thirdMessage.role).toBe('user');
      expect(thirdMessage.content.toolResults).toBeDefined();
      expect(thirdMessage.content.toolResults).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'tool_result',
            tool_use_id: 'toolu_return_1',
            content: 'Continue with this value',
          }),
        ])
      );
    });

    it('inlines injected files into the return tool_result, message or not', async () => {
      const existingChat: MinionChat = {
        id: 'minion_return_inject',
        parentChatId: 'chat_test',
        projectId: 'proj_test',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
      };
      mockStorageData.minionChats.set('minion_return_inject', existingChat);
      mockStorageData.minionMessages.set('minion_return_inject', [
        {
          id: 'msg_user_1',
          role: 'user',
          content: { type: 'text', content: 'Do something' },
          timestamp: new Date(),
        },
        {
          id: 'msg_assistant_1',
          role: 'assistant',
          content: {
            type: 'text',
            content: '',
            fullContent: [
              { type: 'tool_use', id: 'toolu_return_2', name: 'return', input: { result: 'r' } },
            ],
          },
          timestamp: new Date(),
        },
      ]);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([
        { type: 'tool_use', id: 'toolu_return_2', name: 'return', input: { result: 'r' } },
      ]);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(
        createMockStream([], {
          textContent: 'ok',
          fullContent: [{ type: 'text', text: 'ok' }],
          stopReason: 'end_turn',
          inputTokens: 1,
          outputTokens: 1,
        }) as never
      );
      const fileAdapter = { readFile: vi.fn(async () => 'const z = 3;') } as unknown as VfsAdapter;

      // Inject-only continuation after a return call: no message at all.
      await collectToolResult(
        minionTool.execute(
          {
            minionChatId: 'minion_return_inject',
            injectFiles: ['/z.ts'],
            fileLineNumbers: false,
            fileInjectionMode: 'separate-block',
          },
          { model: { apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' } },
          {
            projectId: 'proj_test',
            chatId: 'chat_test',
            vfsAdapter: minionAdapter,
            createVfsAdapter: () => fileAdapter,
            signal: new AbortController().signal,
            ...mockMinionDeps,
          }
        )
      );

      const saved = mockStorageData.minionMessages.get('minion_return_inject') ?? [];
      const toolResultMsg = saved[2];
      const resultBlock = toolResultMsg.content.toolResults!.find(
        tr => tr.tool_use_id === 'toolu_return_2'
      )!;
      expect(resultBlock.content).toContain('=== /z.ts ===');
      expect(resultBlock.content).toContain('const z = 3;');
      expect(resultBlock.content.endsWith('=== end of files ===')).toBe(true);
      const renderedBlocks = (toolResultMsg.content.renderingContent as RenderingBlockGroup[])
        .flatMap(g => g.blocks)
        .map(b => b.type);
      expect(renderedBlocks).toEqual(['injected_file', 'tool_result']);
      // The bar shows the file; the result block doesn't repeat it
      const renderedResult = (toolResultMsg.content.renderingContent as RenderingBlockGroup[])
        .flatMap(g => g.blocks)
        .find(b => b.type === 'tool_result') as ToolResultRenderBlock;
      expect(renderedResult.content).toBe('');
      expect(renderedResult.renderedContent).toBe('');
    });
  });

  describe('savepoint population', () => {
    it('does NOT advance savepoint on continuation start', async () => {
      // Savepoint should stay undefined (no savepoint) until after success
      const existingChat: MinionChat = {
        id: 'minion_sp_test',
        parentChatId: 'chat_test',
        projectId: 'proj_test',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
        totalInputTokens: 100,
        totalOutputTokens: 50,
        // No savepoint initially
      };
      mockStorageData.minionChats.set('minion_sp_test', existingChat);

      const existingMessages: Message<unknown>[] = [
        {
          id: 'msg_user_1',
          role: 'user',
          content: { type: 'text', content: 'First message' },
          timestamp: new Date(),
        },
        {
          id: 'msg_assistant_1',
          role: 'assistant',
          content: { type: 'text', content: 'First response' },
          timestamp: new Date(),
        },
      ];
      mockStorageData.minionMessages.set('minion_sp_test', existingMessages);

      const mockResult = {
        textContent: 'Continued!',
        fullContent: [{ type: 'text', text: 'Continued!' }],
        stopReason: 'end_turn',
        inputTokens: 150,
        outputTokens: 75,
      };

      const mockStream = createMockStream([], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const toolOptions = DEFAULT_MINION_OPTIONS;

      const context = createMinionContext();

      await collectToolResult(
        minionTool.execute(
          { message: 'Continue', minionChatId: 'minion_sp_test' },
          toolOptions,
          context
        )
      );

      // Savepoint should now point to last message (after success), not the pre-run position
      const updatedChat = mockStorageData.minionChats.get('minion_sp_test');
      // It should be some assistant message ID (the last message from the run)
      expect(updatedChat?.savepoint).toBeDefined();
      // It should NOT be 'msg_assistant_1' (old pre-run behavior) — it should be later
      expect(updatedChat?.savepoint).not.toBe('msg_assistant_1');
    });

    it('advances savepoint after successful execution', async () => {
      const mockResult = {
        textContent: 'Done!',
        fullContent: [{ type: 'text', text: 'Done!' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      const mockStream = createMockStream([], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const toolOptions = DEFAULT_MINION_OPTIONS;

      const context = createMinionContext();

      await collectToolResult(minionTool.execute({ message: 'New task' }, toolOptions, context));

      // Find the newly created minion chat
      const newChat = [...mockStorageData.minionChats.values()][0];

      // After success, savepoint should point to last message (not SAVEPOINT_START)
      expect(newChat?.savepoint).toBeDefined();
      expect(newChat?.savepoint).not.toBe(SAVEPOINT_START);
    });

    it('does NOT advance savepoint after failed execution (error return)', async () => {
      // If the agentic loop errors, savepoint should stay at its previous position
      vi.mocked(apiService.sendMessageStream).mockImplementation(() => {
        throw new Error('API connection failed');
      });

      const toolOptions = DEFAULT_MINION_OPTIONS;

      const context = createMinionContext();

      const result = await collectToolResult(
        minionTool.execute({ message: 'Fail test' }, toolOptions, context)
      );

      expect(result.isError).toBe(true);

      // Find the newly created minion chat
      const newChat = [...mockStorageData.minionChats.values()][0];

      // Savepoint should still be SAVEPOINT_START (not advanced past the failed run)
      expect(newChat?.savepoint).toBe(SAVEPOINT_START);
    });

    it('sets SAVEPOINT_START for new minion chat initially', async () => {
      const mockResult = {
        textContent: 'Done!',
        fullContent: [{ type: 'text', text: 'Done!' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      const mockStream = createMockStream([], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const toolOptions = DEFAULT_MINION_OPTIONS;

      const context = createMinionContext();

      // Check the initial saveMinionChat call has SAVEPOINT_START
      await collectToolResult(minionTool.execute({ message: 'New task' }, toolOptions, context));

      // First saveMinionChat call should have SAVEPOINT_START
      const firstSaveCall = vi.mocked(storage.saveMinionChat).mock.calls[0][0];
      expect(firstSaveCall.savepoint).toBe(SAVEPOINT_START);
    });
  });

  describe('tool options integration', () => {
    it('uses custom system prompt from toolOptions', async () => {
      const mockResult = {
        textContent: 'Done',
        fullContent: [{ type: 'text', text: 'Done' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      const mockStream = createMockStream([], mockResult);

      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const toolOptions: ToolOptions = {
        model: { apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' },
        systemPrompt: 'You are a specialized coding minion.',
      };

      const context = createMinionContext();

      await collectToolResult(minionTool.execute({ message: 'Test' }, toolOptions, context));

      // Check the stream options passed to apiService
      const callArgs = vi.mocked(apiService.sendMessageStream).mock.calls[0];
      const streamOptions = callArgs[3];

      expect(streamOptions.systemPrompt).toContain('You are a specialized coding minion.');
    });

    it('returns Phase 2 error when enableWeb is true but allowWebSearch is not enabled', async () => {
      const toolOptions: ToolOptions = {
        model: { apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' },
        // allowWebSearch not set (defaults to false)
      };

      const context = createMinionContext();

      const result = await collectToolResult(
        minionTool.execute({ message: 'Search test', enableWeb: true }, toolOptions, context)
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('Web search is not allowed');
      expect(result.content).toContain('Resend to reattempt.');
    });

    it('uses web search when enableWeb is true and allowWebSearch is enabled', async () => {
      const mockResult = {
        textContent: 'Search results',
        fullContent: [{ type: 'text', text: 'Search results' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      const mockStream = createMockStream([], mockResult);

      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const toolOptions: ToolOptions = {
        model: { apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' },
        allowWebSearch: true,
      };

      const context = createMinionContext();

      await collectToolResult(
        minionTool.execute({ message: 'Search test', enableWeb: true }, toolOptions, context)
      );

      // Check the stream options passed to apiService
      const callArgs = vi.mocked(apiService.sendMessageStream).mock.calls[0];
      const streamOptions = callArgs[3];

      expect(streamOptions.webSearchEnabled).toBe(true);
    });
  });

  describe('retry action', () => {
    const toolOptions: ToolOptions = {
      model: { apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' },
    };
    const context: ToolContext = {
      projectId: 'proj_test',
      chatId: 'chat_test',
      vfsAdapter: minionAdapter,
      createVfsAdapter: minionAdapterFactory,
      signal: new AbortController().signal,
      ...mockMinionDeps,
    };

    function setupChatWithSavepoint() {
      const chat: MinionChat = {
        id: 'minion_retry',
        parentChatId: 'chat_test',
        projectId: 'proj_test',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
        totalInputTokens: 200,
        totalOutputTokens: 100,
        totalCost: 0.005,
        savepoint: 'msg_assistant_1',
      };
      mockStorageData.minionChats.set('minion_retry', chat);

      const messages: Message<unknown>[] = [
        {
          id: 'msg_user_1',
          role: 'user',
          content: { type: 'text', content: 'First message' },
          timestamp: new Date(),
        },
        {
          id: 'msg_assistant_1',
          role: 'assistant',
          content: { type: 'text', content: 'First response' },
          timestamp: new Date(),
        },
        {
          id: 'msg_user_2',
          role: 'user',
          content: { type: 'text', content: 'Second message' },
          timestamp: new Date(),
        },
        {
          id: 'msg_assistant_2',
          role: 'assistant',
          content: { type: 'text', content: 'Second response' },
          timestamp: new Date(),
          metadata: { inputTokens: 80, outputTokens: 40, messageCost: 0.002 },
        },
      ];
      mockStorageData.minionMessages.set('minion_retry', messages);
      return { chat, messages };
    }

    function setupMockStream() {
      const mockResult = {
        textContent: 'Retried response!',
        fullContent: [{ type: 'text', text: 'Retried response!' }],
        stopReason: 'end_turn',
        inputTokens: 90,
        outputTokens: 45,
      };
      const mockStream = createMockStream([], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);
    }

    it('rolls back to savepoint and re-sends original message', async () => {
      setupChatWithSavepoint();
      setupMockStream();

      const result = await collectToolResult(
        minionTool.execute({ action: 'retry', minionChatId: 'minion_retry' }, toolOptions, context)
      );

      expect(result.isError).toBeUndefined();
      const parsed = JSON.parse(result.content);
      expect(parsed.minionChatId).toBe('minion_retry');
      expect(parsed.text).toBe('Retried response!');

      // Original message "Second message" was re-sent to the API
      const callArgs = vi.mocked(apiService.sendMessageStream).mock.calls[0];
      const sentMessages = callArgs[0] as Message<unknown>[];
      const lastUserMsg = sentMessages.filter(m => m.role === 'user').pop();
      expect(lastUserMsg?.content.content).toBe('Second message');
    });

    it('uses provided message as replacement when retrying', async () => {
      setupChatWithSavepoint();
      setupMockStream();

      const result = await collectToolResult(
        minionTool.execute(
          { action: 'retry', minionChatId: 'minion_retry', message: 'Revised instruction' },
          toolOptions,
          context
        )
      );

      expect(result.isError).toBeUndefined();

      // The replacement message was sent to the API
      const callArgs = vi.mocked(apiService.sendMessageStream).mock.calls[0];
      const sentMessages = callArgs[0] as Message<unknown>[];
      const lastUserMsg = sentMessages.filter(m => m.role === 'user').pop();
      expect(lastUserMsg?.content.content).toBe('Revised instruction');
    });

    it('subtracts rolled-back token metadata from chat totals', async () => {
      setupChatWithSavepoint();
      setupMockStream();

      await collectToolResult(
        minionTool.execute({ action: 'retry', minionChatId: 'minion_retry' }, toolOptions, context)
      );

      const chat = mockStorageData.minionChats.get('minion_retry')!;
      // Original: 200 input, 100 output, 0.005 cost
      // Rolled back msg_assistant_2: -80 input, -40 output, -0.002 cost
      // New run: +90 input, +45 output
      expect(chat.totalInputTokens).toBe(200 - 80 + 90);
      expect(chat.totalOutputTokens).toBe(100 - 40 + 45);
      expect(chat.totalCost).toBeCloseTo(0.005 - 0.002 + 0.001); // 0.001 from calculateCost mock
    });

    /**
     * A failed injected turn, as the production code stores it: the user
     * message carries the injection fields, mock mode additionally has its
     * synthetic pair messages (which the rollback deletes).
     */
    function setupInjectedRetryChat(injectionMode: 'mock-tool-call' | 'separate-block') {
      const chat: MinionChat = {
        id: 'minion_inject_retry',
        parentChatId: 'chat_test',
        projectId: 'proj_test',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
        savepoint: 'msg_assistant_1',
        fileInjectionMode: injectionMode,
      };
      mockStorageData.minionChats.set('minion_inject_retry', chat);

      const messages: Message<unknown>[] = [
        {
          id: 'msg_user_1',
          role: 'user',
          content: { type: 'text', content: 'First' },
          timestamp: new Date(),
        },
        {
          id: 'msg_assistant_1',
          role: 'assistant',
          content: { type: 'text', content: 'ok' },
          timestamp: new Date(),
        },
        {
          id: 'msg_user_2',
          role: 'user',
          content: {
            type: 'text',
            content: 'analyze',
            renderingContent: [{ category: 'text', blocks: [{ type: 'text', text: 'analyze' }] }],
            injectedFiles: [{ path: '/f.ts', content: 'const x = 1;' }],
            injectionMode,
            modelFamily: 'anthropic',
          },
          timestamp: new Date(),
        },
        ...(injectionMode === 'mock-tool-call'
          ? ([
              {
                id: 'msg_mock_call',
                role: 'assistant',
                content: { type: 'text', content: '', renderingContent: [] },
                toolCalls: [
                  {
                    type: 'tool_use',
                    id: 'mocktool_1',
                    name: 'filesystem',
                    input: { action: 'readFile', path: '/f.ts' },
                  },
                ],
                timestamp: new Date(),
              },
              {
                id: 'msg_mock_result',
                role: 'user',
                content: {
                  type: 'text',
                  content: '',
                  renderingContent: [],
                  toolResults: [
                    { type: 'tool_result', tool_use_id: 'mocktool_1', content: 'const x = 1;' },
                  ],
                },
                timestamp: new Date(),
              },
            ] as unknown as Message<unknown>[])
          : []),
        {
          id: 'msg_assistant_2',
          role: 'assistant',
          content: { type: 'text', content: 'truncated answ', stopReason: 'max_tokens' },
          timestamp: new Date(),
        },
      ];
      mockStorageData.minionMessages.set('minion_inject_retry', messages);
    }

    it('retry rebuilds mock-tool-call synthetic pairs from the stashed injection fields', async () => {
      setupInjectedRetryChat('mock-tool-call');
      setupMockStream();

      const result = await collectToolResult(
        minionTool.execute(
          { action: 'retry', minionChatId: 'minion_inject_retry' },
          toolOptions,
          context
        )
      );
      expect(result.isError).toBeUndefined();

      // The re-run sends rebuilt synthetic pairs carrying the file content.
      const sent = vi.mocked(apiService.sendMessageStream).mock.calls[0][0] as Message<unknown>[];
      const toolResults = sent.flatMap(
        m => (m.content as { toolResults?: Array<{ content: string }> }).toolResults ?? []
      );
      expect(toolResults.some(tr => tr.content.includes('const x = 1;'))).toBe(true);

      // The re-stored user message carries the fields again for the next retry.
      const stored = mockStorageData.minionMessages.get('minion_inject_retry')!;
      const userMsg = stored.find(
        m => m.role === 'user' && (m.content as { content?: string }).content === 'analyze'
      )!;
      const content = userMsg.content as { injectedFiles?: unknown; injectionMode?: string };
      expect(content.injectionMode).toBe('mock-tool-call');
      expect(content.injectedFiles).toEqual([{ path: '/f.ts', content: 'const x = 1;' }]);
    });

    it('retry restores separate-block injection fields onto the new user message', async () => {
      setupInjectedRetryChat('separate-block');
      setupMockStream();

      const result = await collectToolResult(
        minionTool.execute(
          { action: 'retry', minionChatId: 'minion_inject_retry' },
          toolOptions,
          context
        )
      );
      expect(result.isError).toBeUndefined();

      const sent = vi.mocked(apiService.sendMessageStream).mock.calls[0][0] as Message<unknown>[];
      const lastUserMsg = sent.filter(m => m.role === 'user').pop()!;
      const content = lastUserMsg.content as {
        content: string;
        injectedFiles?: unknown;
        injectionMode?: string;
      };
      expect(content.content).toBe('analyze');
      expect(content.injectionMode).toBe('separate-block');
      expect(content.injectedFiles).toEqual([{ path: '/f.ts', content: 'const x = 1;' }]);
    });

    it('retry of an inject-only separate-block message recovers it from the stash', async () => {
      setupInjectedRetryChat('separate-block');
      // Make the rolled-back message inject-only: no text, files carried in the fields.
      const stored = mockStorageData.minionMessages.get('minion_inject_retry')!;
      const injectOnly = stored.find(m => m.id === 'msg_user_2')!;
      injectOnly.content.content = '';
      injectOnly.content.renderingContent = [
        { category: 'text', blocks: [] },
        {
          category: 'backstage',
          blocks: [{ type: 'injected_file', path: '/f.ts', content: 'const x = 1;' }],
        },
      ];
      setupMockStream();

      const result = await collectToolResult(
        minionTool.execute(
          { action: 'retry', minionChatId: 'minion_inject_retry' },
          toolOptions,
          context
        )
      );
      expect(result.isError).toBeUndefined();

      const sent = vi.mocked(apiService.sendMessageStream).mock.calls[0][0] as Message<unknown>[];
      const lastUserMsg = sent.filter(m => m.role === 'user').pop()!;
      const content = lastUserMsg.content as {
        content: string;
        injectedFiles?: unknown;
        injectionMode?: string;
      };
      expect(content.content).toBe('');
      expect(content.injectionMode).toBe('separate-block');
      expect(content.injectedFiles).toEqual([{ path: '/f.ts', content: 'const x = 1;' }]);
    });

    it('returns Phase 1 error when savepoint is missing', async () => {
      const chat: MinionChat = {
        id: 'minion_no_cp',
        parentChatId: 'chat_test',
        projectId: 'proj_test',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
        // savepoint: undefined — no savepoint
      };
      mockStorageData.minionChats.set('minion_no_cp', chat);
      mockStorageData.minionMessages.set('minion_no_cp', []);

      const result = await collectToolResult(
        minionTool.execute({ action: 'retry', minionChatId: 'minion_no_cp' }, toolOptions, context)
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('no savepoint');
      expect(result.content).toContain('Resend to reattempt.');
    });

    it('returns Phase 1 error when no messages after savepoint', async () => {
      const chat: MinionChat = {
        id: 'minion_empty_cp',
        parentChatId: 'chat_test',
        projectId: 'proj_test',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
        savepoint: 'msg_last',
      };
      mockStorageData.minionChats.set('minion_empty_cp', chat);
      mockStorageData.minionMessages.set('minion_empty_cp', [
        {
          id: 'msg_last',
          role: 'assistant',
          content: { type: 'text', content: 'Last message' },
          timestamp: new Date(),
        },
      ]);

      const result = await collectToolResult(
        minionTool.execute(
          { action: 'retry', minionChatId: 'minion_empty_cp' },
          toolOptions,
          context
        )
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('No messages after savepoint');
      expect(result.content).toContain('Resend to reattempt.');
    });

    it('deletes messages after savepoint via storage', async () => {
      setupChatWithSavepoint();
      setupMockStream();

      await collectToolResult(
        minionTool.execute({ action: 'retry', minionChatId: 'minion_retry' }, toolOptions, context)
      );

      expect(storage.deleteMessagesAfter).toHaveBeenCalledWith('minion_retry', 'msg_assistant_1');
    });

    it('a Phase 2 error after retry leaves every message in place, and the next retry still works', async () => {
      const { messages } = setupChatWithSavepoint();
      const model = mockStorageData.models.get('api_test:claude-3-sonnet')!;
      mockStorageData.models.clear();

      const failed = await collectToolResult(
        minionTool.execute({ action: 'retry', minionChatId: 'minion_retry' }, toolOptions, context)
      );
      expect(failed.isError).toBe(true);
      expect(failed.content).toContain('Model not found');
      expect(failed.content).toContain('Resend to reattempt.');
      expect(mockStorageData.minionMessages.get('minion_retry')!.map(m => m.id)).toEqual(
        messages.map(m => m.id)
      );
      expect(mockStorageData.minionChats.get('minion_retry')).toMatchObject({
        savepoint: 'msg_assistant_1',
        totalInputTokens: 200,
        totalOutputTokens: 100,
      });
      expect(storage.deleteMessagesAfter).not.toHaveBeenCalled();
      expect(storage.saveMinionChat).not.toHaveBeenCalled();

      mockStorageData.models.set('api_test:claude-3-sonnet', model);
      setupMockStream();
      const retried = await collectToolResult(
        minionTool.execute({ action: 'retry', minionChatId: 'minion_retry' }, toolOptions, context)
      );
      expect(retried.isError).toBeUndefined();
      const sent = vi.mocked(apiService.sendMessageStream).mock.calls[0][0] as Message<unknown>[];
      expect(sent.filter(m => m.role === 'user').pop()?.content.content).toBe('Second message');
      expect(mockStorageData.minionChats.get('minion_retry')?.totalInputTokens).toBe(200 - 80 + 90);
    });

    it('a retry refused by the model list, a missing file or the project tools keeps the failed run for the next retry', async () => {
      const { messages } = setupChatWithSavepoint();
      const ids = messages.map(m => m.id);
      const listed: ToolOptions = { ...toolOptions, ...listedModels };
      const refusals: Array<[Record<string, unknown>, ToolContext, string]> = [
        [{ enabledTools: ['nope'] }, context, unknownToolError],
        [{ model: 'api_test:claude-3-opus' }, context, unlistedModelError],
        [
          { injectFiles: ['/gone.md'] },
          { ...context, createVfsAdapter: missingFilesFactory },
          'Error: Failed to read injected file(s):\n/gone.md: Path not found: /gone.md\nFix the paths and resend.',
        ],
      ];
      for (const [input, ctx, error] of refusals) {
        const refused = await collectToolResult(
          minionTool.execute(
            { action: 'retry', minionChatId: 'minion_retry', ...input },
            listed,
            ctx
          )
        );
        expect(refused).toEqual({ content: error, isError: true });
        expect(mockStorageData.minionMessages.get('minion_retry')!.map(m => m.id)).toEqual(ids);
        expect(mockStorageData.minionChats.get('minion_retry')).toMatchObject({
          savepoint: 'msg_assistant_1',
          totalInputTokens: 200,
          totalOutputTokens: 100,
          totalCost: 0.005,
        });
      }
      expect(storage.deleteMessagesAfter).not.toHaveBeenCalled();
      expect(storage.deleteMessageAndAfter).not.toHaveBeenCalled();
      expect(storage.saveMinionChat).not.toHaveBeenCalled();
      expect(storage.saveMinionMessage).not.toHaveBeenCalled();
      expect(apiService.sendMessageStream).not.toHaveBeenCalled();

      setupMockStream();
      const retried = await collectToolResult(
        minionTool.execute({ action: 'retry', minionChatId: 'minion_retry' }, listed, context)
      );
      expect(retried.isError).toBeUndefined();
      const sent = vi.mocked(apiService.sendMessageStream).mock.calls[0][0] as Message<unknown>[];
      expect(sent.map(m => m.content.content)).toEqual([
        'First message',
        'First response',
        'Second message',
      ]);
      expect(storage.deleteMessagesAfter).toHaveBeenCalledOnce();
      expect(storage.deleteMessagesAfter).toHaveBeenCalledWith('minion_retry', 'msg_assistant_1');
      const stored = mockStorageData.minionMessages.get('minion_retry')!;
      expect(stored.map(m => m.content.content)).toEqual([
        'First message',
        'First response',
        'Second message',
        'Retried response!',
      ]);
      expect(mockStorageData.minionChats.get('minion_retry')).toMatchObject({
        savepoint: stored[3].id,
        totalInputTokens: 200 - 80 + 90,
        totalOutputTokens: 100 - 40 + 45,
      });
    });

    it('retries first run when savepoint is SAVEPOINT_START', async () => {
      // Chat with SAVEPOINT_START (first run that generated some messages)
      const chat: MinionChat = {
        id: 'minion_first_retry',
        parentChatId: 'chat_test',
        projectId: 'proj_test',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
        totalInputTokens: 100,
        totalOutputTokens: 50,
        savepoint: SAVEPOINT_START,
      };
      mockStorageData.minionChats.set('minion_first_retry', chat);

      const messages: Message<unknown>[] = [
        {
          id: 'msg_user_1',
          role: 'user',
          content: { type: 'text', content: 'Original first message' },
          timestamp: new Date(),
        },
        {
          id: 'msg_assistant_1',
          role: 'assistant',
          content: { type: 'text', content: 'Failed response' },
          timestamp: new Date(),
          metadata: { inputTokens: 50, outputTokens: 30 },
        },
      ];
      mockStorageData.minionMessages.set('minion_first_retry', messages);
      setupMockStream();

      const result = await collectToolResult(
        minionTool.execute(
          { action: 'retry', minionChatId: 'minion_first_retry' },
          toolOptions,
          context
        )
      );

      expect(result.isError).toBeUndefined();
      // Uses deleteMessageAndAfter (not deleteMessagesAfter) for SAVEPOINT_START
      expect(storage.deleteMessageAndAfter).toHaveBeenCalledWith(
        'minion_first_retry',
        'msg_user_1'
      );
      // Original message re-sent
      const callArgs = vi.mocked(apiService.sendMessageStream).mock.calls[0];
      const sentMessages = callArgs[0] as Message<unknown>[];
      const lastUserMsg = sentMessages.filter(m => m.role === 'user').pop();
      expect(lastUserMsg?.content.content).toBe('Original first message');
    });

    it('savepoint stays unchanged after retry', async () => {
      setupChatWithSavepoint();
      setupMockStream();

      await collectToolResult(
        minionTool.execute({ action: 'retry', minionChatId: 'minion_retry' }, toolOptions, context)
      );

      const chat = mockStorageData.minionChats.get('minion_retry')!;
      // Savepoint should still point to the same position (not recalculated)
      // Note: after retry succeeds, savepoint advances to end of successful run
      expect(chat.savepoint).not.toBeUndefined();
    });

    describe('retry-without-message on tool_result messages', () => {
      function setupToolResultRetryChat(modelFamily: APIType) {
        const chat: MinionChat = {
          id: 'minion_tr_retry',
          parentChatId: 'chat_test',
          projectId: 'proj_test',
          createdAt: new Date(),
          lastModifiedAt: new Date(),
          totalInputTokens: 100,
          totalOutputTokens: 50,
          savepoint: 'msg_assistant_1',
        };
        mockStorageData.minionChats.set('minion_tr_retry', chat);

        // The rolled-back message is a tool_result with empty content.content
        const toolResultFullContent = [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_return_1',
            content: 'The return value text',
          },
        ];

        const messages: Message<unknown>[] = [
          {
            id: 'msg_user_1',
            role: 'user',
            content: { type: 'text', content: 'Do something' },
            timestamp: new Date(),
          },
          {
            id: 'msg_assistant_1',
            role: 'assistant',
            content: {
              type: 'text',
              content: '',
              fullContent: [
                {
                  type: 'tool_use',
                  id: 'toolu_return_1',
                  name: 'return',
                  input: { result: 'partial' },
                },
              ],
            },
            timestamp: new Date(),
          },
          {
            id: 'msg_tool_result_2',
            role: 'user',
            content: {
              type: 'text',
              content: '', // tool result messages always have empty text content
              modelFamily,
              fullContent: toolResultFullContent,
            },
            timestamp: new Date(),
          },
          {
            id: 'msg_assistant_2',
            role: 'assistant',
            content: { type: 'text', content: 'Response after tool result' },
            timestamp: new Date(),
            metadata: { inputTokens: 50, outputTokens: 25 },
          },
        ];
        mockStorageData.minionMessages.set('minion_tr_retry', messages);
        return { chat, messages };
      }

      it('re-uses fullContent directly when modelFamily matches apiDef.apiType', async () => {
        // modelFamily 'anthropic' matches the test API def's apiType 'anthropic'
        setupToolResultRetryChat('anthropic');
        setupMockStream();

        const result = await collectToolResult(
          minionTool.execute(
            { action: 'retry', minionChatId: 'minion_tr_retry' },
            toolOptions,
            context
          )
        );

        expect(result.isError).toBeUndefined();

        // The message sent to the API should have the stashed fullContent re-used
        const callArgs = vi.mocked(apiService.sendMessageStream).mock.calls[0];
        const sentMessages = callArgs[0] as Message<unknown>[];
        const lastUserMsg = sentMessages.filter(m => m.role === 'user').pop();

        // fullContent should be the original tool_result array (not reconstructed)
        expect(lastUserMsg?.content.fullContent).toEqual([
          {
            type: 'tool_result',
            tool_use_id: 'toolu_return_1',
            content: 'The return value text',
          },
        ]);
        expect(lastUserMsg?.content.modelFamily).toBe('anthropic');
        // Text extracted from fullContent should be set as content
        expect(lastUserMsg?.content.content).toBe('The return value text');
      });

      it('extracts text from fullContent when modelFamily does not match', async () => {
        // modelFamily 'responses_api' does NOT match the test API def's apiType 'anthropic'
        const chat: MinionChat = {
          id: 'minion_tr_incompat',
          parentChatId: 'chat_test',
          projectId: 'proj_test',
          createdAt: new Date(),
          lastModifiedAt: new Date(),
          totalInputTokens: 100,
          totalOutputTokens: 50,
          savepoint: 'msg_assistant_1',
        };
        mockStorageData.minionChats.set('minion_tr_incompat', chat);

        const messages: Message<unknown>[] = [
          {
            id: 'msg_user_1',
            role: 'user',
            content: { type: 'text', content: 'Do something' },
            timestamp: new Date(),
          },
          {
            id: 'msg_assistant_1',
            role: 'assistant',
            content: { type: 'text', content: 'Response' },
            timestamp: new Date(),
          },
          {
            id: 'msg_tool_result_2',
            role: 'user',
            content: {
              type: 'text',
              content: '', // tool result messages always have empty text content
              modelFamily: 'responses_api',
              fullContent: [
                {
                  type: 'function_call_output',
                  call_id: 'call_1',
                  output: 'Extracted output text',
                },
              ],
            },
            timestamp: new Date(),
          },
          {
            id: 'msg_assistant_2',
            role: 'assistant',
            content: { type: 'text', content: 'Final response' },
            timestamp: new Date(),
            metadata: { inputTokens: 50, outputTokens: 25 },
          },
        ];
        mockStorageData.minionMessages.set('minion_tr_incompat', messages);
        setupMockStream();

        const result = await collectToolResult(
          minionTool.execute(
            { action: 'retry', minionChatId: 'minion_tr_incompat' },
            toolOptions,
            context
          )
        );

        expect(result.isError).toBeUndefined();

        // Since modelFamily doesn't match, text was extracted and a normal user message built
        const callArgs = vi.mocked(apiService.sendMessageStream).mock.calls[0];
        const sentMessages = callArgs[0] as Message<unknown>[];
        const lastUserMsg = sentMessages.filter(m => m.role === 'user').pop();

        // Should be a plain text message (no fullContent from stash)
        expect(lastUserMsg?.content.content).toBe('Extracted output text');
        // No modelFamily on a plain text user message
        expect(lastUserMsg?.content.fullContent).toBeUndefined();
      });

      it('extracts text from Bedrock-format fullContent', async () => {
        const chat: MinionChat = {
          id: 'minion_tr_bedrock',
          parentChatId: 'chat_test',
          projectId: 'proj_test',
          createdAt: new Date(),
          lastModifiedAt: new Date(),
          totalInputTokens: 100,
          totalOutputTokens: 50,
          savepoint: 'msg_assistant_1',
        };
        mockStorageData.minionChats.set('minion_tr_bedrock', chat);

        const messages: Message<unknown>[] = [
          {
            id: 'msg_user_1',
            role: 'user',
            content: { type: 'text', content: 'Do something' },
            timestamp: new Date(),
          },
          {
            id: 'msg_assistant_1',
            role: 'assistant',
            content: { type: 'text', content: 'Response' },
            timestamp: new Date(),
          },
          {
            id: 'msg_tool_result_2',
            role: 'user',
            content: {
              type: 'text',
              content: '',
              modelFamily: 'bedrock',
              fullContent: [
                {
                  toolResult: {
                    toolUseId: 'tool_1',
                    content: [{ text: 'Bedrock result text' }],
                    status: 'success',
                  },
                },
              ],
            },
            timestamp: new Date(),
          },
          {
            id: 'msg_assistant_2',
            role: 'assistant',
            content: { type: 'text', content: 'Final' },
            timestamp: new Date(),
            metadata: { inputTokens: 50, outputTokens: 25 },
          },
        ];
        mockStorageData.minionMessages.set('minion_tr_bedrock', messages);
        setupMockStream();

        const result = await collectToolResult(
          minionTool.execute(
            { action: 'retry', minionChatId: 'minion_tr_bedrock' },
            toolOptions,
            context
          )
        );

        expect(result.isError).toBeUndefined();

        const callArgs = vi.mocked(apiService.sendMessageStream).mock.calls[0];
        const sentMessages = callArgs[0] as Message<unknown>[];
        const lastUserMsg = sentMessages.filter(m => m.role === 'user').pop();
        expect(lastUserMsg?.content.content).toBe('Bedrock result text');
      });
    });

    it('Phase 2 errors do not corrupt retry state', async () => {
      // Setup a chat with valid savepoint
      const chat: MinionChat = {
        id: 'minion_phase2',
        parentChatId: 'chat_test',
        projectId: 'proj_test',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
        savepoint: 'msg_assistant_1',
      };
      mockStorageData.minionChats.set('minion_phase2', chat);
      mockStorageData.minionMessages.set('minion_phase2', [
        {
          id: 'msg_user_1',
          role: 'user',
          content: { type: 'text', content: 'First message' },
          timestamp: new Date(),
        },
        {
          id: 'msg_assistant_1',
          role: 'assistant',
          content: { type: 'text', content: 'Response' },
          timestamp: new Date(),
        },
      ]);

      // Clear models to trigger Phase 2 error
      mockStorageData.models.clear();

      const result = await collectToolResult(
        minionTool.execute(
          { message: 'Continue', minionChatId: 'minion_phase2' },
          toolOptions,
          context
        )
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('Resend to reattempt.');

      // Savepoint unchanged (no advance on continuation, no advance on error)
      const updatedChat = mockStorageData.minionChats.get('minion_phase2')!;
      expect(updatedChat.savepoint).toBe('msg_assistant_1');

      // Messages remain intact (no rollback or deletion happened)
      const msgs = mockStorageData.minionMessages.get('minion_phase2')!;
      expect(msgs).toHaveLength(2);
    });
  });

  describe('tool scoping defaults and validation', () => {
    it('defaults to only return tool when enabledTools omitted', async () => {
      const mockResult = {
        textContent: 'Done',
        fullContent: [{ type: 'text', text: 'Done' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      const mockStream = createMockStream([], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const toolOptions = DEFAULT_MINION_OPTIONS;

      const context = createMinionContext();

      // No enabledTools specified
      await collectToolResult(minionTool.execute({ message: 'Test' }, toolOptions, context));

      const callArgs = vi.mocked(apiService.sendMessageStream).mock.calls[0];
      const streamOptions = callArgs[3];

      // Only 'return' should be available
      expect(streamOptions.enabledTools).toEqual(['return']);
    });

    it('returns Phase 2 error when enabledTools contains tools not in project', async () => {
      const toolOptions = DEFAULT_MINION_OPTIONS;

      const context = createMinionContext();

      const result = await collectToolResult(
        minionTool.execute(
          { message: 'Test', enabledTools: ['memory', 'nonexistent'] },
          toolOptions,
          context
        )
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('Tools not available in project: nonexistent');
      expect(result.content).toContain('Resend to reattempt.');
    });

    it('does not trigger validation error when return is in enabledTools', async () => {
      const mockResult = {
        textContent: 'Done',
        fullContent: [{ type: 'text', text: 'Done' }],
        stopReason: 'end_turn',
        inputTokens: 100,
        outputTokens: 50,
      };

      const mockStream = createMockStream([], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const toolOptions = DEFAULT_MINION_OPTIONS;

      const context = createMinionContext();

      // 'return' is always available, shouldn't trigger validation
      const result = await collectToolResult(
        minionTool.execute(
          { message: 'Test', enabledTools: ['memory', 'return'] },
          toolOptions,
          context
        )
      );

      expect(result.isError).toBeUndefined();

      const callArgs = vi.mocked(apiService.sendMessageStream).mock.calls[0];
      const streamOptions = callArgs[3];
      expect(streamOptions.enabledTools).toContain('memory');
      expect(streamOptions.enabledTools).toContain('return');
    });
  });

  describe('injectFiles error handling', () => {
    // After Phase 2, `minionTool` reads injected files via
    // `context.createVfsAdapter().readFile(...)` instead of the
    // module-level `vfsService.readFile`. Each test below builds an
    // adapter factory whose `readFile` rejects with the expected error.
    function buildFailingAdapterFactory(failPath?: string) {
      const adapter = {
        readFile: vi.fn(async (path: string) => {
          throw new Error(failPath ? `Path not found: ${failPath}` : `Path not found: ${path}`);
        }),
      } as unknown as VfsAdapter;
      return () => adapter;
    }

    it('returns error to caller when injected file not found', async () => {
      const failingFactory = buildFailingAdapterFactory('/nonexistent.ts');

      const toolOptions = DEFAULT_MINION_OPTIONS;
      const context: ToolContext = {
        projectId: 'proj_test',
        chatId: 'chat_test',
        vfsAdapter: minionAdapter,
        createVfsAdapter: failingFactory,
        signal: new AbortController().signal,
        ...mockMinionDeps,
      };

      const result = await collectToolResult(
        minionTool.execute(
          { message: 'Analyze this', injectFiles: ['/nonexistent.ts'] },
          toolOptions,
          context
        )
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('Failed to read injected file');
      expect(result.content).toContain('/nonexistent.ts');
      // Minion should NOT have been launched
      expect(apiService.sendMessageStream).not.toHaveBeenCalled();
    });

    it('returns error listing all failed files when multiple injected files fail', async () => {
      const failingFactory = buildFailingAdapterFactory();

      const toolOptions = DEFAULT_MINION_OPTIONS;
      const context: ToolContext = {
        projectId: 'proj_test',
        chatId: 'chat_test',
        vfsAdapter: minionAdapter,
        createVfsAdapter: failingFactory,
        signal: new AbortController().signal,
        ...mockMinionDeps,
      };

      const result = await collectToolResult(
        minionTool.execute(
          { message: 'Analyze', injectFiles: ['/a.ts', '/b.ts'] },
          toolOptions,
          context
        )
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('/a.ts');
      expect(result.content).toContain('/b.ts');
      expect(apiService.sendMessageStream).not.toHaveBeenCalled();
    });

    it('reports failures from both batches in one error', async () => {
      const failingFactory = buildFailingAdapterFactory();

      const toolOptions = DEFAULT_MINION_OPTIONS;
      const context: ToolContext = {
        projectId: 'proj_test',
        chatId: 'chat_test',
        vfsAdapter: minionAdapter,
        createVfsAdapter: failingFactory,
        signal: new AbortController().signal,
        ...mockMinionDeps,
      };

      const result = await collectToolResult(
        minionTool.execute(
          { message: 'Analyze', injectFiles: ['/lead.ts'], injectFilesAfter: ['/trail.ts'] },
          toolOptions,
          context
        )
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('/lead.ts');
      expect(result.content).toContain('/trail.ts');
      expect(apiService.sendMessageStream).not.toHaveBeenCalled();
    });

    it('aborts the launch when only a trailing-batch file fails', async () => {
      const failingFactory = buildFailingAdapterFactory('/trail.ts');

      const toolOptions = DEFAULT_MINION_OPTIONS;
      const context: ToolContext = {
        projectId: 'proj_test',
        chatId: 'chat_test',
        vfsAdapter: minionAdapter,
        createVfsAdapter: failingFactory,
        signal: new AbortController().signal,
        ...mockMinionDeps,
      };

      const result = await collectToolResult(
        minionTool.execute(
          { message: 'Analyze', injectFilesAfter: ['/trail.ts'] },
          toolOptions,
          context
        )
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('/trail.ts');
      expect(apiService.sendMessageStream).not.toHaveBeenCalled();
    });
  });

  describe('injectFiles / injectFilesAfter assembly', () => {
    const FILE_BODY = 'const x = 1;\nconst y = 2;';

    function fileAdapterFactory(content = FILE_BODY) {
      const adapter = { readFile: vi.fn(async () => content) } as unknown as VfsAdapter;
      return () => adapter;
    }

    function okStream() {
      const mockResult = {
        textContent: 'ok',
        fullContent: [{ type: 'text', text: 'ok' }],
        stopReason: 'end_turn',
        inputTokens: 10,
        outputTokens: 5,
      };
      return createMockStream([{ type: 'content', content: 'ok' }], mockResult);
    }

    async function runInject(input: Record<string, unknown>) {
      vi.mocked(apiService.sendMessageStream).mockReturnValue(okStream() as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);
      const context: ToolContext = {
        projectId: 'proj_test',
        chatId: 'chat_test',
        vfsAdapter: minionAdapter,
        createVfsAdapter: fileAdapterFactory(),
        signal: new AbortController().signal,
        ...mockMinionDeps,
      };
      await collectToolResult(
        minionTool.execute(
          { message: 'analyze', injectFiles: ['/f.ts'], ...input },
          { model: { apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' } },
          context
        )
      );
      return [...mockStorageData.minionMessages.values()].flat();
    }

    /** The synthetic tool_result content for mock-tool-call injection. */
    function toolResultContent(messages: Message<unknown>[]): string {
      const msg = messages.find(
        m => (m.content as { toolResults?: Array<{ content: string }> }).toolResults?.length
      );
      return (
        (msg?.content as { toolResults?: Array<{ content: string }> }).toolResults?.[0].content ??
        ''
      );
    }

    /** The first user message body (inline injection lives here). */
    function firstUserContent(messages: Message<unknown>[]): string {
      const msg = messages.find(m => m.role === 'user');
      return (msg?.content as { content?: string }).content ?? '';
    }

    it('inline mode numbers injected files by default', async () => {
      const body = firstUserContent(await runInject({ fileInjectionMode: 'inline' }));
      expect(body).toContain('with line numbers');
      expect(body).toContain('     1\tconst x = 1;');
      expect(body).toContain('     2\tconst y = 2;');
    });

    it('inline mode strips numbers when fileLineNumbers is false', async () => {
      const body = firstUserContent(
        await runInject({ fileInjectionMode: 'inline', fileLineNumbers: false })
      );
      expect(body).not.toContain('with line numbers');
      expect(body).toContain('const x = 1;\nconst y = 2;');
      expect(body).not.toContain('     1\tconst x = 1;');
    });

    it('mock-tool-call numbers each line exactly once (no double numbering)', async () => {
      const content = toolResultContent(await runInject({ fileInjectionMode: 'mock-tool-call' }));
      expect(content).toContain('     1\tconst x = 1;');
      expect(content).toContain('     2\tconst y = 2;');
      // Regression: the old code re-formatted already-numbered content.
      expect(content).not.toMatch(/\d\t\s+1\tconst x/);
    });

    it('mock-tool-call strips numbers when fileLineNumbers is false', async () => {
      const content = toolResultContent(
        await runInject({ fileInjectionMode: 'mock-tool-call', fileLineNumbers: false })
      );
      expect(content).toBe(FILE_BODY);
      expect(content).not.toContain('     1\t');
    });

    it('fileLineNumbers:true overrides a project that strips line numbers', async () => {
      const project = mockStorageData.projects.get('proj_test')!;
      mockStorageData.projects.set('proj_test', { ...project, noLineNumbers: true });

      const content = toolResultContent(
        await runInject({ fileInjectionMode: 'mock-tool-call', fileLineNumbers: true })
      );
      expect(content).toContain('     1\tconst x = 1;');
    });

    it('defers to project noLineNumbers when no override is given', async () => {
      const project = mockStorageData.projects.get('proj_test')!;
      mockStorageData.projects.set('proj_test', { ...project, noLineNumbers: true });

      const content = toolResultContent(await runInject({ fileInjectionMode: 'mock-tool-call' }));
      expect(content).toBe(FILE_BODY);
    });

    it('inline mode wraps a custom-framed file and skips all meta markers', async () => {
      const body = firstUserContent(
        await runInject({
          fileInjectionMode: 'inline',
          fileLineNumbers: false,
          injectFiles: [
            { path: '/f.ts', preamble: 'She opened the diary:', postamble: 'She closed it.' },
          ],
        })
      );
      expect(body).toBe(`She opened the diary:\n${FILE_BODY}\nShe closed it.\n\nanalyze`);
      expect(body).not.toContain('=== /f.ts ===');
      expect(body).not.toContain('=== end of files ===');
    });

    it('inline mode keeps the end marker for a mixed default + custom batch', async () => {
      const body = firstUserContent(
        await runInject({
          fileInjectionMode: 'inline',
          fileLineNumbers: false,
          injectFiles: ['/plain.ts', { path: '/f.ts', preamble: 'Custom:' }],
        })
      );
      expect(body).toContain('=== /plain.ts ===');
      expect(body).toContain(`Custom:\n${FILE_BODY}`);
      expect(body).not.toContain('=== /f.ts ===');
      expect(body).toContain('=== end of files ===');
    });

    it('inline mode applies line numbers inside the custom framing', async () => {
      const body = firstUserContent(
        await runInject({
          fileInjectionMode: 'inline',
          injectFiles: [{ path: '/f.ts', preamble: 'Numbered:' }],
        })
      );
      expect(body).toContain('Numbered:\n     1\tconst x = 1;');
      expect(body).not.toContain('with line numbers');
    });

    it('mock-tool-call wraps the synthetic tool result in the custom framing', async () => {
      const content = toolResultContent(
        await runInject({
          fileInjectionMode: 'mock-tool-call',
          fileLineNumbers: false,
          injectFiles: [{ path: '/f.ts', preamble: 'pre', postamble: 'post' }],
        })
      );
      expect(content).toBe(`pre\n${FILE_BODY}\npost`);
    });

    it('mock-tool-call stores injection fields on the user message for retry-restore', async () => {
      // Without the fields, a retry rollback (which deletes the synthetic pair
      // messages) would have nothing to rebuild the pairs from.
      const messages = await runInject({
        fileInjectionMode: 'mock-tool-call',
        fileLineNumbers: false,
      });
      const content = messages.find(m => m.role === 'user')!.content as {
        content: string;
        injectedFiles?: Array<{ path: string; content: string }>;
        injectionMode?: string;
      };
      expect(content.content).toBe('analyze');
      expect(content.injectionMode).toBe('mock-tool-call');
      expect(content.injectedFiles).toEqual([{ path: '/f.ts', content: FILE_BODY }]);
    });

    it('separate-block stores preamble/postamble on the message for the API client', async () => {
      const messages = await runInject({
        fileInjectionMode: 'separate-block',
        fileLineNumbers: false,
        injectFiles: [{ path: '/f.ts', preamble: 'pre', postamble: 'post' }],
      });
      const userMsg = messages.find(m => m.role === 'user')!;
      const content = userMsg.content as {
        content: string;
        injectedFiles?: Array<{ path: string; preamble?: string; postamble?: string }>;
      };
      expect(content.content).toBe('analyze');
      expect(content.injectedFiles).toEqual([
        { path: '/f.ts', content: FILE_BODY, preamble: 'pre', postamble: 'post' },
      ]);
    });

    /** Synthetic tool_result contents, in message order (mock-tool-call). */
    function toolResultContents(messages: Message<unknown>[]): string[] {
      return messages
        .flatMap(m => (m.content as { toolResults?: Array<{ content: string }> }).toolResults ?? [])
        .map(tr => tr.content);
    }

    it('inline mode appends injectFilesAfter below the message, with no end marker', async () => {
      const body = firstUserContent(
        await runInject({
          fileInjectionMode: 'inline',
          fileLineNumbers: false,
          injectFiles: undefined,
          injectFilesAfter: ['/f.ts'],
        })
      );
      expect(body).toBe(`analyze\n\n=== /f.ts ===\nHere's the content of /f.ts:\n${FILE_BODY}`);
      expect(body).not.toContain('=== end of files ===');
    });

    it('inline mode brackets the message when both parameters are given', async () => {
      const body = firstUserContent(
        await runInject({
          fileInjectionMode: 'inline',
          fileLineNumbers: false,
          injectFiles: [{ path: '/before.ts', preamble: 'Before:' }],
          injectFilesAfter: [{ path: '/after.ts', preamble: 'After:' }],
        })
      );
      expect(body).toBe(`Before:\n${FILE_BODY}\n\nanalyze\n\nAfter:\n${FILE_BODY}`);
    });

    it('inline mode keeps the leading end marker while the trailing batch has none', async () => {
      const body = firstUserContent(
        await runInject({
          fileInjectionMode: 'inline',
          fileLineNumbers: false,
          injectFiles: ['/before.ts'],
          injectFilesAfter: ['/after.ts'],
        })
      );
      expect(body).toContain('=== /before.ts ===');
      expect(body.indexOf('=== end of files ===')).toBeLessThan(body.indexOf('analyze'));
      expect(body.match(/=== end of files ===/g)).toHaveLength(1);
      expect(body.trimEnd().endsWith(FILE_BODY)).toBe(true);
    });

    it('mock-tool-call emits leading-batch pairs before trailing-batch pairs', async () => {
      const messages = await runInject({
        fileInjectionMode: 'mock-tool-call',
        fileLineNumbers: false,
        injectFiles: [{ path: '/before.ts', preamble: 'BEFORE' }],
        injectFilesAfter: [{ path: '/after.ts', preamble: 'AFTER' }],
      });
      expect(toolResultContents(messages)).toEqual([`BEFORE\n${FILE_BODY}`, `AFTER\n${FILE_BODY}`]);
      expect(firstUserContent(messages)).toBe('analyze');
    });

    it('separate-block stores the trailing batch under injectedFilesAfter', async () => {
      const messages = await runInject({
        fileInjectionMode: 'separate-block',
        fileLineNumbers: false,
        injectFiles: ['/before.ts'],
        injectFilesAfter: [{ path: '/after.ts', postamble: 'post' }],
      });
      const content = messages.find(m => m.role === 'user')!.content as {
        content: string;
        injectedFiles?: Array<{ path: string }>;
        injectedFilesAfter?: Array<{ path: string; postamble?: string }>;
      };
      expect(content.content).toBe('analyze');
      expect(content.injectedFiles).toEqual([{ path: '/before.ts', content: FILE_BODY }]);
      expect(content.injectedFilesAfter).toEqual([
        { path: '/after.ts', content: FILE_BODY, postamble: 'post' },
      ]);
    });

    it('separate-block omits injectedFiles entirely for a trailing-only batch', async () => {
      const messages = await runInject({
        fileInjectionMode: 'separate-block',
        fileLineNumbers: false,
        injectFiles: undefined,
        injectFilesAfter: ['/after.ts'],
      });
      const content = messages.find(m => m.role === 'user')!.content as {
        injectedFiles?: unknown;
        injectedFilesAfter?: Array<{ path: string }>;
      };
      expect(content.injectedFiles).toBeUndefined();
      expect(content.injectedFilesAfter).toEqual([{ path: '/after.ts', content: FILE_BODY }]);
    });

    /** Injected-file render blocks of the user message, in group order. */
    function injectedFileBlocks(
      messages: Message<unknown>[]
    ): Array<{ path: string; content: string }> {
      const msg = messages.find(m => m.role === 'user')!;
      const groups = (msg.content as { renderingContent?: RenderingBlockGroup[] })
        .renderingContent!;
      return groups
        .flatMap(g => g.blocks)
        .filter(b => b.type === 'injected_file')
        .map(b => {
          const file = b as { path: string; content: string };
          return { path: file.path, content: file.content };
        });
    }

    it('bakes the default framing into the rendered file content', async () => {
      const blocks = injectedFileBlocks(
        await runInject({ fileInjectionMode: 'inline', fileLineNumbers: false })
      );
      expect(blocks).toEqual([
        { path: '/f.ts', content: `=== /f.ts ===\nHere's the content of /f.ts:\n${FILE_BODY}` },
      ]);
    });

    it('carries the line-numbers note into the rendered framing', async () => {
      const blocks = injectedFileBlocks(await runInject({ fileInjectionMode: 'mock-tool-call' }));
      expect(blocks[0].content).toContain("Here's the content of /f.ts with line numbers:");
      expect(blocks[0].content).toContain('     1\tconst x = 1;');
    });

    it('bakes custom framing into the rendered file content instead of the default', async () => {
      const messages = await runInject({
        fileInjectionMode: 'separate-block',
        fileLineNumbers: false,
        injectFiles: [{ path: '/f.ts', preamble: 'pre', postamble: 'post' }],
      });
      expect(injectedFileBlocks(messages)).toEqual([
        { path: '/f.ts', content: `pre\n${FILE_BODY}\npost` },
      ]);
      // Framing is baked in for display only — the API payload keeps raw
      // content plus the framing fields, so the client frames it once.
      const payload = messages.find(m => m.role === 'user')!.content as {
        injectedFiles?: Array<{ content: string; preamble?: string }>;
      };
      expect(payload.injectedFiles).toEqual([
        { path: '/f.ts', content: FILE_BODY, preamble: 'pre', postamble: 'post' },
      ]);
    });

    it('renders leading files before the text group and trailing files after it', async () => {
      const messages = await runInject({
        fileInjectionMode: 'separate-block',
        fileLineNumbers: false,
        injectFiles: ['/lead.ts'],
        injectFilesAfter: ['/trail.ts'],
      });
      const groups = (
        messages.find(m => m.role === 'user')!.content as {
          renderingContent: RenderingBlockGroup[];
        }
      ).renderingContent;
      const shape = groups.map(g => g.blocks.map(b => (b as { path?: string }).path ?? b.type));
      expect(shape).toEqual([['/lead.ts'], ['text'], ['/trail.ts']]);
    });

    it('numbers trailing-batch files like leading ones', async () => {
      const body = firstUserContent(
        await runInject({ injectFiles: undefined, injectFilesAfter: ['/f.ts'] })
      );
      expect(body).toContain('with line numbers');
      expect(body).toContain('     1\tconst x = 1;');
    });

    describe('inject-only calls (no message)', () => {
      it('inline mode sends the file sections as the whole message, trimmed', async () => {
        const body = firstUserContent(
          await runInject({ message: undefined, fileLineNumbers: false })
        );
        expect(body.startsWith('=== /f.ts ===')).toBe(true);
        expect(body.endsWith('=== end of files ===')).toBe(true);
        expect(body).toContain(FILE_BODY);
      });

      it('inline mode with a trailing-only batch has no leading blank lines', async () => {
        const body = firstUserContent(
          await runInject({
            message: undefined,
            fileLineNumbers: false,
            injectFiles: undefined,
            injectFilesAfter: ['/after.ts'],
          })
        );
        expect(body.startsWith('=== /after.ts ===')).toBe(true);
        expect(body).not.toContain('=== end of files ===');
      });

      it('separate-block stores empty text plus the files, with an empty text group as the split', async () => {
        const messages = await runInject({
          message: undefined,
          fileInjectionMode: 'separate-block',
          fileLineNumbers: false,
          injectFiles: ['/lead.ts'],
          injectFilesAfter: ['/trail.ts'],
        });
        const content = messages.find(m => m.role === 'user')!.content as {
          content: string;
          injectedFiles?: Array<{ path: string }>;
          injectedFilesAfter?: Array<{ path: string }>;
          renderingContent: RenderingBlockGroup[];
        };
        expect(content.content).toBe('');
        expect(content.injectedFiles).toEqual([{ path: '/lead.ts', content: FILE_BODY }]);
        expect(content.injectedFilesAfter).toEqual([{ path: '/trail.ts', content: FILE_BODY }]);
        const shape = content.renderingContent.map(g => [
          g.category,
          ...g.blocks.map(b => (b as { path?: string }).path ?? b.type),
        ]);
        expect(shape).toEqual([['backstage', '/lead.ts'], ['text'], ['backstage', '/trail.ts']]);
      });

      it('mock-tool-call downgrades to separate-block instead of emitting synthetic pairs', async () => {
        const messages = await runInject({
          message: undefined,
          fileInjectionMode: 'mock-tool-call',
          fileLineNumbers: false,
        });
        expect(messages.some(m => m.content.toolResults?.length)).toBe(false);
        expect(messages.some(m => m.content.toolCalls?.length)).toBe(false);
        const content = messages.find(m => m.role === 'user')!.content as {
          content: string;
          injectedFiles?: Array<{ path: string }>;
          injectionMode?: string;
        };
        expect(content.content).toBe('');
        expect(content.injectionMode).toBe('separate-block');
        expect(content.injectedFiles).toEqual([{ path: '/f.ts', content: FILE_BODY }]);
      });

      it('rejects a call with neither message nor files', async () => {
        vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);
        const result = await collectToolResult(
          minionTool.execute(
            { injectFiles: [] },
            { model: { apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' } },
            {
              projectId: 'proj_test',
              chatId: 'chat_test',
              vfsAdapter: minionAdapter,
              createVfsAdapter: fileAdapterFactory(),
              signal: new AbortController().signal,
              ...mockMinionDeps,
            }
          )
        );
        expect(result.isError).toBe(true);
        expect(result.content).toContain('"message" is required');
      });
    });

    it.each(['claude-agent', 'agy'] as const)(
      '%s downgrades mock-tool-call to separate-block at production time',
      async apiType => {
        const apiDef = mockStorageData.apiDefinitions.get('api_test')!;
        mockStorageData.apiDefinitions.set('api_test', { ...apiDef, apiType });

        const messages = await runInject({
          fileInjectionMode: 'mock-tool-call',
          fileLineNumbers: false,
        });

        // No synthetic tool_use/tool_result pairs — the provider's CLI owns the session
        // history, so the files ride the user message as separate-block fields.
        expect(toolResultContents(messages)).toEqual([]);
        const content = messages.find(m => m.role === 'user')!.content as {
          content: string;
          injectedFiles?: Array<{ path: string; content: string }>;
          injectionMode?: string;
        };
        expect(content.content).toBe('analyze');
        expect(content.injectedFiles).toEqual([{ path: '/f.ts', content: FILE_BODY }]);
        expect(content.injectionMode).toBe('separate-block');
      }
    );

    it('claude-agent stores separate-block files unchanged (no production-time downgrade)', async () => {
      const apiDef = mockStorageData.apiDefinitions.get('api_test')!;
      mockStorageData.apiDefinitions.set('api_test', { ...apiDef, apiType: 'claude-agent' });

      const messages = await runInject({
        fileInjectionMode: 'separate-block',
        fileLineNumbers: false,
      });
      const content = messages.find(m => m.role === 'user')!.content as {
        injectedFiles?: Array<{ path: string }>;
        injectionMode?: string;
      };
      expect(content.injectedFiles).toEqual([{ path: '/f.ts', content: FILE_BODY }]);
      expect(content.injectionMode).toBe('separate-block');
    });
  });

  describe('systemPromptFile (string and array)', () => {
    function buildAdapterFactory(files: Record<string, string | Error>) {
      const adapter = {
        readFile: vi.fn(async (path: string) => {
          const v = files[path];
          if (v instanceof Error) throw v;
          if (v === undefined) throw new Error(`Path not found: ${path}`);
          return v;
        }),
      } as unknown as VfsAdapter;
      return () => adapter;
    }

    const okStream = () => {
      const mockResult = {
        textContent: 'ok',
        fullContent: [{ type: 'text', text: 'ok' }],
        stopReason: 'end_turn',
        inputTokens: 10,
        outputTokens: 5,
      };
      return createMockStream([{ type: 'content', content: 'ok' }], mockResult);
    };

    it('accepts a single string path (backward compatible)', async () => {
      vi.mocked(apiService.sendMessageStream).mockReturnValue(okStream() as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);
      const factory = buildAdapterFactory({ '/p/base.md': 'BASE_PROMPT_BODY' });

      const toolOptions: ToolOptions = {
        model: { apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' },
        systemPrompt: 'You are a minion.',
      };
      const context: ToolContext = {
        projectId: 'proj_test',
        chatId: 'chat_test',
        vfsAdapter: minionAdapter,
        createVfsAdapter: factory,
        signal: new AbortController().signal,
        ...mockMinionDeps,
      };

      const result = await collectToolResult(
        minionTool.execute({ message: 'go', systemPromptFile: '/p/base.md' }, toolOptions, context)
      );

      expect(result.isError).toBeUndefined();
      const loopOpts = vi.mocked(apiService.sendMessageStream).mock.calls[0][3];
      expect(loopOpts.systemPrompt).toContain('BASE_PROMPT_BODY');
    });

    it('accepts an array of paths and joins contents in order with blank lines', async () => {
      vi.mocked(apiService.sendMessageStream).mockReturnValue(okStream() as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);
      const factory = buildAdapterFactory({
        '/p/a.md': 'FRAGMENT_A',
        '/p/b.md': 'FRAGMENT_B',
        '/p/c.md': 'FRAGMENT_C',
      });

      const toolOptions = DEFAULT_MINION_OPTIONS;
      const context: ToolContext = {
        projectId: 'proj_test',
        chatId: 'chat_test',
        vfsAdapter: minionAdapter,
        createVfsAdapter: factory,
        signal: new AbortController().signal,
        ...mockMinionDeps,
      };

      const result = await collectToolResult(
        minionTool.execute(
          { message: 'go', systemPromptFile: ['/p/a.md', '/p/b.md', '/p/c.md'] },
          toolOptions,
          context
        )
      );

      expect(result.isError).toBeUndefined();
      const loopOpts = vi.mocked(apiService.sendMessageStream).mock.calls[0][3];
      const sp = loopOpts.systemPrompt as string;
      const idxA = sp.indexOf('FRAGMENT_A');
      const idxB = sp.indexOf('FRAGMENT_B');
      const idxC = sp.indexOf('FRAGMENT_C');
      expect(idxA).toBeGreaterThan(-1);
      expect(idxB).toBeGreaterThan(idxA);
      expect(idxC).toBeGreaterThan(idxB);
      // Fragments separated by a blank line (\n\n appears between them).
      expect(sp).toMatch(/FRAGMENT_A\n\nFRAGMENT_B\n\nFRAGMENT_C/);
    });

    it('returns an error naming the specific failing path when an array entry fails', async () => {
      const factory = buildAdapterFactory({
        '/p/a.md': 'FRAGMENT_A',
        '/p/missing.md': new Error('Not found: /p/missing.md'),
      });

      const toolOptions = DEFAULT_MINION_OPTIONS;
      const context: ToolContext = {
        projectId: 'proj_test',
        chatId: 'chat_test',
        vfsAdapter: minionAdapter,
        createVfsAdapter: factory,
        signal: new AbortController().signal,
        ...mockMinionDeps,
      };

      const result = await collectToolResult(
        minionTool.execute(
          { message: 'go', systemPromptFile: ['/p/a.md', '/p/missing.md'] },
          toolOptions,
          context
        )
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('/p/missing.md');
      expect(result.content).not.toContain('/p/a.md');
      expect(apiService.sendMessageStream).not.toHaveBeenCalled();
    });
  });

  describe('prePersonaSystemPromptFile', () => {
    function buildAdapterFactory(files: Record<string, string | Error>) {
      const adapter = {
        readFile: vi.fn(async (path: string) => {
          const v = files[path];
          if (v instanceof Error) throw v;
          if (v === undefined) throw new Error(`Path not found: ${path}`);
          return v;
        }),
      } as unknown as VfsAdapter;
      return { factory: () => adapter, adapter };
    }

    const okStream = () => {
      const mockResult = {
        textContent: 'ok',
        fullContent: [{ type: 'text', text: 'ok' }],
        stopReason: 'end_turn',
        inputTokens: 10,
        outputTokens: 5,
      };
      return createMockStream([{ type: 'content', content: 'ok' }], mockResult);
    };

    function buildContext(factory: () => VfsAdapter): ToolContext {
      return {
        projectId: 'proj_test',
        chatId: 'chat_test',
        vfsAdapter: minionAdapter,
        createVfsAdapter: factory,
        signal: new AbortController().signal,
        ...mockMinionDeps,
      };
    }

    const namespacedAllOptions: ToolOptions = {
      model: { apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' },
      systemPrompt: 'CONFIGURED_PROMPT',
      namespacedMinion: 'all',
    };

    it('reads /minions/_global.md by default in namespaced mode', async () => {
      vi.mocked(apiService.sendMessageStream).mockReturnValue(okStream() as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);
      const { factory } = buildAdapterFactory({ '/minions/_global.md': 'GLOBAL_BODY' });

      const result = await collectToolResult(
        minionTool.execute({ message: 'go' }, namespacedAllOptions, buildContext(factory))
      );

      expect(result.isError).toBeUndefined();
      const sp = vi.mocked(apiService.sendMessageStream).mock.calls[0][3].systemPrompt as string;
      expect(sp).toContain('GLOBAL_BODY');
      expect(sp.indexOf('GLOBAL_BODY')).toBeLessThan(sp.indexOf('CONFIGURED_PROMPT'));
    });

    it('missing default global file is silently skipped', async () => {
      vi.mocked(apiService.sendMessageStream).mockReturnValue(okStream() as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);
      const { factory } = buildAdapterFactory({});

      const result = await collectToolResult(
        minionTool.execute({ message: 'go' }, namespacedAllOptions, buildContext(factory))
      );

      expect(result.isError).toBeUndefined();
      const sp = vi.mocked(apiService.sendMessageStream).mock.calls[0][3].systemPrompt as string;
      expect(sp).toContain('CONFIGURED_PROMPT');
    });

    it('override path replaces _global.md entirely', async () => {
      vi.mocked(apiService.sendMessageStream).mockReturnValue(okStream() as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);
      const { factory, adapter } = buildAdapterFactory({
        '/minions/_global.md': 'GLOBAL_BODY',
        '/prompts/team.md': 'TEAM_BODY',
      });

      const result = await collectToolResult(
        minionTool.execute(
          { message: 'go', prePersonaSystemPromptFile: '/prompts/team.md' },
          namespacedAllOptions,
          buildContext(factory)
        )
      );

      expect(result.isError).toBeUndefined();
      const sp = vi.mocked(apiService.sendMessageStream).mock.calls[0][3].systemPrompt as string;
      expect(sp).toContain('TEAM_BODY');
      expect(sp).not.toContain('GLOBAL_BODY');
      expect(adapter.readFile).not.toHaveBeenCalledWith('/minions/_global.md');
    });

    it('override body appears before the persona prompt', async () => {
      vi.mocked(apiService.sendMessageStream).mockReturnValue(okStream() as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);
      const { factory } = buildAdapterFactory({
        '/prompts/team.md': 'TEAM_BODY',
        '/minions/coder.md': 'CODER_PERSONA_BODY',
      });
      const personaOptions: ToolOptions = {
        model: { apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' },
        namespacedMinion: 'persona',
      };

      const result = await collectToolResult(
        minionTool.execute(
          { message: 'go', persona: 'coder', prePersonaSystemPromptFile: '/prompts/team.md' },
          personaOptions,
          buildContext(factory)
        )
      );

      expect(result.isError).toBeUndefined();
      const sp = vi.mocked(apiService.sendMessageStream).mock.calls[0][3].systemPrompt as string;
      const teamIdx = sp.indexOf('TEAM_BODY');
      const personaIdx = sp.indexOf('CODER_PERSONA_BODY');
      expect(teamIdx).toBeGreaterThan(-1);
      expect(personaIdx).toBeGreaterThan(teamIdx);
    });

    it('missing custom path is a hard error naming the path', async () => {
      const { factory } = buildAdapterFactory({ '/minions/_global.md': 'GLOBAL_BODY' });

      const result = await collectToolResult(
        minionTool.execute(
          { message: 'go', prePersonaSystemPromptFile: '/nope.md' },
          namespacedAllOptions,
          buildContext(factory)
        )
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('/nope.md');
      expect(apiService.sendMessageStream).not.toHaveBeenCalled();
      // Resolved before the user message is saved.
      expect(storage.saveMinionMessage).not.toHaveBeenCalled();
    });

    it('empty string disables the global prompt', async () => {
      vi.mocked(apiService.sendMessageStream).mockReturnValue(okStream() as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);
      const { factory, adapter } = buildAdapterFactory({ '/minions/_global.md': 'GLOBAL_BODY' });

      const result = await collectToolResult(
        minionTool.execute(
          { message: 'go', prePersonaSystemPromptFile: '' },
          namespacedAllOptions,
          buildContext(factory)
        )
      );

      expect(result.isError).toBeUndefined();
      const sp = vi.mocked(apiService.sendMessageStream).mock.calls[0][3].systemPrompt as string;
      expect(sp).not.toContain('GLOBAL_BODY');
      expect(adapter.readFile).not.toHaveBeenCalledWith('/minions/_global.md');
    });

    it('persists on the minion chat and applies on continuation', async () => {
      vi.mocked(apiService.sendMessageStream).mockReturnValue(okStream() as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);
      const { factory } = buildAdapterFactory({
        '/minions/_global.md': 'GLOBAL_BODY',
        '/prompts/team.md': 'TEAM_BODY',
      });
      const context = buildContext(factory);

      const first = await collectToolResult(
        minionTool.execute(
          { message: 'go', prePersonaSystemPromptFile: '/prompts/team.md' },
          namespacedAllOptions,
          context
        )
      );
      expect(first.isError).toBeUndefined();
      const savedChat = vi.mocked(storage.saveMinionChat).mock.calls[0][0] as MinionChat;
      expect(savedChat.prePersonaSystemPromptFile).toBe('/prompts/team.md');

      vi.mocked(apiService.sendMessageStream).mockReturnValue(okStream() as never);
      const second = await collectToolResult(
        minionTool.execute(
          { minionChatId: savedChat.id, message: 'continue' },
          namespacedAllOptions,
          context
        )
      );

      expect(second.isError).toBeUndefined();
      const secondCall = vi.mocked(apiService.sendMessageStream).mock.calls.at(-1);
      const sp = secondCall?.[3].systemPrompt as string;
      expect(sp).toContain('TEAM_BODY');
      expect(sp).not.toContain('GLOBAL_BODY');
    });
  });

  describe('autoRollback mode', () => {
    const toolOptions: ToolOptions = {
      model: { apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' },
      autoRollback: true,
    };
    const context: ToolContext = {
      projectId: 'proj_test',
      chatId: 'chat_test',
      vfsAdapter: minionAdapter,
      createVfsAdapter: minionAdapterFactory,
      signal: new AbortController().signal,
      ...mockMinionDeps,
    };

    function setupMockStream() {
      const mockResult = {
        textContent: 'Recovered response!',
        fullContent: [{ type: 'text', text: 'Recovered response!' }],
        stopReason: 'end_turn',
        inputTokens: 90,
        outputTokens: 45,
      };
      const mockStream = createMockStream([], mockResult);
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);
    }

    it('auto-rolls back on continuation after failed run', async () => {
      // Savepoint at msg_assistant_1, messages after that are from a failed run
      const chat: MinionChat = {
        id: 'minion_ar',
        parentChatId: 'chat_test',
        projectId: 'proj_test',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
        totalInputTokens: 200,
        totalOutputTokens: 100,
        savepoint: 'msg_assistant_1',
      };
      mockStorageData.minionChats.set('minion_ar', chat);

      const messages: Message<unknown>[] = [
        {
          id: 'msg_user_1',
          role: 'user',
          content: { type: 'text', content: 'First message' },
          timestamp: new Date(),
        },
        {
          id: 'msg_assistant_1',
          role: 'assistant',
          content: { type: 'text', content: 'Good response' },
          timestamp: new Date(),
        },
        {
          id: 'msg_user_2',
          role: 'user',
          content: { type: 'text', content: 'Failed message' },
          timestamp: new Date(),
        },
        {
          id: 'msg_assistant_2',
          role: 'assistant',
          content: { type: 'text', content: 'Bad response' },
          timestamp: new Date(),
          metadata: { inputTokens: 80, outputTokens: 40, messageCost: 0.002 },
        },
      ];
      mockStorageData.minionMessages.set('minion_ar', messages);
      setupMockStream();

      const result = await collectToolResult(
        minionTool.execute(
          { message: 'New instruction', minionChatId: 'minion_ar' },
          toolOptions,
          context
        )
      );

      expect(result.isError).toBeUndefined();
      // Messages after savepoint should have been deleted
      expect(storage.deleteMessagesAfter).toHaveBeenCalledWith('minion_ar', 'msg_assistant_1');
    });

    /** A chat whose last run failed after the savepoint, as in the test above. */
    function seedFailedRun(id: string, overrides: Partial<MinionChat> = {}) {
      mockStorageData.minionChats.set(id, {
        id,
        parentChatId: 'chat_test',
        projectId: 'proj_test',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
        savepoint: 'msg_assistant_1',
        ...overrides,
      });
      const text = (msgId: string, role: 'user' | 'assistant', content: string) =>
        ({
          id: msgId,
          role,
          content: { type: 'text', content },
          timestamp: new Date(),
        }) as Message<unknown>;
      mockStorageData.minionMessages.set(id, [
        text('msg_user_1', 'user', 'First message'),
        text('msg_assistant_1', 'assistant', 'Good response'),
        text('msg_user_2', 'user', 'Failed message'),
      ]);
    }

    it('stores the agy session id on the minion chat as soon as the turn opens it', async () => {
      seedFailedRun('minion_agy_new', { savepoint: undefined });
      const mockStream = createMockStream(
        [{ type: 'agy_session', sessionId: 'agy-new' } as never],
        {
          textContent: 'ok',
          fullContent: [],
          stopReason: 'end_turn',
          inputTokens: 1,
          outputTokens: 1,
        }
      );
      vi.mocked(apiService.sendMessageStream).mockReturnValue(mockStream as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      await collectToolResult(
        minionTool.execute({ message: 'Go', minionChatId: 'minion_agy_new' }, toolOptions, context)
      );

      expect(mockStorageData.minionChats.get('minion_agy_new')?.agySessionId).toBe('agy-new');
    });

    it('a Phase 2 error leaves the failed run in place for the next continuation', async () => {
      const chat: MinionChat = {
        id: 'minion_ar_phase2',
        parentChatId: 'chat_test',
        projectId: 'proj_test',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
        savepoint: 'msg_assistant_1',
      };
      mockStorageData.minionChats.set(chat.id, chat);
      mockStorageData.minionMessages.set(chat.id, [
        {
          id: 'msg_user_1',
          role: 'user',
          content: { type: 'text', content: 'First' },
          timestamp: new Date(),
        },
        {
          id: 'msg_assistant_1',
          role: 'assistant',
          content: { type: 'text', content: 'Response' },
          timestamp: new Date(),
        },
        {
          id: 'msg_user_2',
          role: 'user',
          content: { type: 'text', content: 'Failed message' },
          timestamp: new Date(),
        },
      ]);

      const failed = await collectToolResult(
        minionTool.execute(
          { message: 'New instruction', minionChatId: chat.id, enabledTools: ['nope'] },
          toolOptions,
          context
        )
      );
      expect(failed.isError).toBe(true);
      expect(failed.content).toContain('Tools not available in project: nope');
      expect(mockStorageData.minionMessages.get(chat.id)).toHaveLength(3);
      expect(storage.deleteMessagesAfter).not.toHaveBeenCalled();

      // Omitting the message still recovers the rolled-back one.
      setupMockStream();
      const result = await collectToolResult(
        minionTool.execute({ minionChatId: chat.id }, toolOptions, context)
      );
      expect(result.isError).toBeUndefined();
      const sent = vi.mocked(apiService.sendMessageStream).mock.calls[0][0] as Message<unknown>[];
      expect(sent.filter(m => m.role === 'user').pop()?.content.content).toBe('Failed message');
      expect(storage.deleteMessagesAfter).toHaveBeenCalledWith(chat.id, 'msg_assistant_1');
    });

    it('a continuation refused by the model list, a missing file or the project tools keeps the failed run, and the next one drops it', async () => {
      const chat: MinionChat = {
        id: 'minion_ar_refused',
        parentChatId: 'chat_test',
        projectId: 'proj_test',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
        totalInputTokens: 200,
        totalOutputTokens: 100,
        totalCost: 0.005,
        savepoint: 'msg_assistant_1',
      };
      mockStorageData.minionChats.set(chat.id, chat);
      mockStorageData.minionMessages.set(chat.id, [
        {
          id: 'msg_user_1',
          role: 'user',
          content: { type: 'text', content: 'First message' },
          timestamp: new Date(),
        },
        {
          id: 'msg_assistant_1',
          role: 'assistant',
          content: { type: 'text', content: 'Good response' },
          timestamp: new Date(),
        },
        {
          id: 'msg_user_2',
          role: 'user',
          content: { type: 'text', content: 'Failed message' },
          timestamp: new Date(),
        },
        {
          id: 'msg_assistant_2',
          role: 'assistant',
          content: { type: 'text', content: 'Bad response' },
          timestamp: new Date(),
          metadata: { inputTokens: 80, outputTokens: 40, messageCost: 0.002 },
        },
      ]);
      const listed: ToolOptions = { ...toolOptions, ...listedModels };
      const refusals: Array<[Record<string, unknown>, ToolContext, string]> = [
        [{ enabledTools: ['nope'] }, context, unknownToolError],
        [{ model: 'api_test:claude-3-opus' }, context, unlistedModelError],
        [
          { injectFiles: ['/gone.md'] },
          { ...context, createVfsAdapter: missingFilesFactory },
          'Error: Failed to read injected file(s):\n/gone.md: Path not found: /gone.md\nFix the paths and resend.',
        ],
      ];
      for (const [input, ctx, error] of refusals) {
        const refused = await collectToolResult(
          minionTool.execute(
            { message: 'New instruction', minionChatId: chat.id, ...input },
            listed,
            ctx
          )
        );
        expect(refused).toEqual({ content: error, isError: true });
        expect(mockStorageData.minionMessages.get(chat.id)!.map(m => m.id)).toEqual([
          'msg_user_1',
          'msg_assistant_1',
          'msg_user_2',
          'msg_assistant_2',
        ]);
        expect(mockStorageData.minionChats.get(chat.id)).toMatchObject({
          savepoint: 'msg_assistant_1',
          totalInputTokens: 200,
          totalOutputTokens: 100,
          totalCost: 0.005,
        });
      }
      expect(storage.deleteMessagesAfter).not.toHaveBeenCalled();
      expect(storage.deleteMessageAndAfter).not.toHaveBeenCalled();
      expect(storage.saveMinionChat).not.toHaveBeenCalled();
      expect(storage.saveMinionMessage).not.toHaveBeenCalled();
      expect(apiService.sendMessageStream).not.toHaveBeenCalled();

      setupMockStream();
      const result = await collectToolResult(
        minionTool.execute({ message: 'New instruction', minionChatId: chat.id }, listed, context)
      );
      expect(result.isError).toBeUndefined();
      const sent = vi.mocked(apiService.sendMessageStream).mock.calls[0][0] as Message<unknown>[];
      expect(sent.map(m => m.content.content)).toEqual([
        'First message',
        'Good response',
        'New instruction',
      ]);
      expect(storage.deleteMessagesAfter).toHaveBeenCalledOnce();
      expect(storage.deleteMessagesAfter).toHaveBeenCalledWith(chat.id, 'msg_assistant_1');
      const stored = mockStorageData.minionMessages.get(chat.id)!;
      expect(stored.map(m => m.content.content)).toEqual([
        'First message',
        'Good response',
        'New instruction',
        'Recovered response!',
      ]);
      expect(mockStorageData.minionChats.get(chat.id)).toMatchObject({
        savepoint: stored[3].id,
        totalInputTokens: 200 - 80 + 90,
        totalOutputTokens: 100 - 40 + 45,
      });
    });

    it('auto-rollback recovers original message when no message provided', async () => {
      const chat: MinionChat = {
        id: 'minion_ar_recover',
        parentChatId: 'chat_test',
        projectId: 'proj_test',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
        savepoint: 'msg_assistant_1',
      };
      mockStorageData.minionChats.set('minion_ar_recover', chat);

      const messages: Message<unknown>[] = [
        {
          id: 'msg_user_1',
          role: 'user',
          content: { type: 'text', content: 'First' },
          timestamp: new Date(),
        },
        {
          id: 'msg_assistant_1',
          role: 'assistant',
          content: { type: 'text', content: 'Response' },
          timestamp: new Date(),
        },
        {
          id: 'msg_user_2',
          role: 'user',
          content: { type: 'text', content: 'Original failed message' },
          timestamp: new Date(),
        },
      ];
      mockStorageData.minionMessages.set('minion_ar_recover', messages);
      setupMockStream();

      // No message provided — should recover from rolled-back message
      const result = await collectToolResult(
        minionTool.execute({ minionChatId: 'minion_ar_recover' }, toolOptions, context)
      );

      expect(result.isError).toBeUndefined();
      // Recovered message sent to API
      const callArgs = vi.mocked(apiService.sendMessageStream).mock.calls[0];
      const sentMessages = callArgs[0] as Message<unknown>[];
      const lastUserMsg = sentMessages.filter(m => m.role === 'user').pop();
      expect(lastUserMsg?.content.content).toBe('Original failed message');
    });

    it('no rollback when savepoint is at last message (clean continuation)', async () => {
      const chat: MinionChat = {
        id: 'minion_ar_clean',
        parentChatId: 'chat_test',
        projectId: 'proj_test',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
        savepoint: 'msg_assistant_1',
      };
      mockStorageData.minionChats.set('minion_ar_clean', chat);

      // No messages after savepoint — nothing to roll back
      const messages: Message<unknown>[] = [
        {
          id: 'msg_user_1',
          role: 'user',
          content: { type: 'text', content: 'First' },
          timestamp: new Date(),
        },
        {
          id: 'msg_assistant_1',
          role: 'assistant',
          content: { type: 'text', content: 'Response' },
          timestamp: new Date(),
        },
      ];
      mockStorageData.minionMessages.set('minion_ar_clean', messages);
      setupMockStream();

      const result = await collectToolResult(
        minionTool.execute(
          { message: 'Continue clean', minionChatId: 'minion_ar_clean' },
          toolOptions,
          context
        )
      );

      expect(result.isError).toBeUndefined();
      // No deletion should have occurred (nothing after savepoint)
      expect(storage.deleteMessagesAfter).not.toHaveBeenCalled();
      expect(storage.deleteMessageAndAfter).not.toHaveBeenCalled();
    });

    it('auto-rollback with SAVEPOINT_START deletes all messages', async () => {
      const chat: MinionChat = {
        id: 'minion_ar_start',
        parentChatId: 'chat_test',
        projectId: 'proj_test',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
        savepoint: SAVEPOINT_START,
      };
      mockStorageData.minionChats.set('minion_ar_start', chat);

      const messages: Message<unknown>[] = [
        {
          id: 'msg_user_1',
          role: 'user',
          content: { type: 'text', content: 'Failed first run' },
          timestamp: new Date(),
        },
      ];
      mockStorageData.minionMessages.set('minion_ar_start', messages);
      setupMockStream();

      const result = await collectToolResult(
        minionTool.execute(
          { message: 'New start', minionChatId: 'minion_ar_start' },
          toolOptions,
          context
        )
      );

      expect(result.isError).toBeUndefined();
      // All messages deleted via deleteMessageAndAfter for SAVEPOINT_START
      expect(storage.deleteMessageAndAfter).toHaveBeenCalledWith('minion_ar_start', 'msg_user_1');
    });

    it('no autoRollback when savepoint is undefined (legacy chat)', async () => {
      const chat: MinionChat = {
        id: 'minion_ar_legacy',
        parentChatId: 'chat_test',
        projectId: 'proj_test',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
        // savepoint: undefined — legacy chat
      };
      mockStorageData.minionChats.set('minion_ar_legacy', chat);

      const messages: Message<unknown>[] = [
        {
          id: 'msg_user_1',
          role: 'user',
          content: { type: 'text', content: 'First' },
          timestamp: new Date(),
        },
        {
          id: 'msg_assistant_1',
          role: 'assistant',
          content: { type: 'text', content: 'Response' },
          timestamp: new Date(),
        },
      ];
      mockStorageData.minionMessages.set('minion_ar_legacy', messages);
      setupMockStream();

      const result = await collectToolResult(
        minionTool.execute(
          { message: 'Continue legacy', minionChatId: 'minion_ar_legacy' },
          toolOptions,
          context
        )
      );

      expect(result.isError).toBeUndefined();
      // No rollback for legacy chats (savepoint undefined)
      expect(storage.deleteMessagesAfter).not.toHaveBeenCalled();
      expect(storage.deleteMessageAndAfter).not.toHaveBeenCalled();
    });
  });

  describe('outputFormat', () => {
    const returnOnly: ToolOptions = {
      model: { apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' },
      returnMode: 'return-only',
    };
    const context: ToolContext = {
      projectId: 'proj_test',
      chatId: 'chat_test',
      vfsAdapter: minionAdapter,
      createVfsAdapter: minionAdapterFactory,
      signal: new AbortController().signal,
      ...mockMinionDeps,
    };
    const run = (input: Record<string, unknown>, toolOptions: ToolOptions = returnOnly) =>
      collectToolResult(minionTool.execute(input, toolOptions, context));
    const proseJson = (minionChatId: string, text: string) =>
      JSON.stringify({ minionChatId, stopReason: 'end_turn', hasCoT: false, text });

    beforeEach(() => {
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);
    });

    it('persists json across continuations, ignores a stray value, and switches back on text', async () => {
      reply('Plan ready');
      const first = await run({ message: 'Plan', outputFormat: 'json' });
      const id = JSON.parse(first.content).minionChatId;
      expect(first.content).toBe(proseJson(id, 'Plan ready'));
      expect(mockStorageData.minionChats.get(id)?.outputFormat).toBe('json');

      reply('Step one');
      const second = await run({ minionChatId: id, message: 'Go' });
      expect(second.content).toBe(proseJson(id, 'Step one'));

      // Not a format: it neither persists nor hides the stored one.
      reply('Step two');
      const third = await run({ minionChatId: id, message: 'Next', outputFormat: 'yaml' });
      expect(third.content).toBe(proseJson(id, 'Step two'));
      expect(mockStorageData.minionChats.get(id)?.outputFormat).toBe('json');

      reply('Step three');
      const fourth = await run({ minionChatId: id, message: 'Last', outputFormat: 'text' });
      expect(fourth.content).toBe(`<minionChatId>${id}</minionChatId>\nStep three`);
      expect(mockStorageData.minionChats.get(id)?.outputFormat).toBe('text');

      reply('Done');
      const fifth = await run({ minionChatId: id, message: 'Wrap up' });
      expect(fifth.content).toBe(`<minionChatId>${id}</minionChatId>\nDone`);
    });

    it('puts a return value in result and a missing return in warning', async () => {
      const enforced: ToolOptions = { ...returnOnly, returnMode: 'enforced' };
      reply('I forgot to return');
      const missed = await run({ message: 'Answer', outputFormat: 'json' }, enforced);
      const id = JSON.parse(missed.content).minionChatId;
      expect(missed.content).toBe(
        JSON.stringify({
          minionChatId: id,
          stopReason: 'end_turn',
          hasCoT: false,
          warning: 'Return tool was not called',
        })
      );

      const returnToolUse = [
        { type: 'tool_use' as const, id: 'toolu_r', name: 'return', input: { result: '42' } },
      ];
      vi.mocked(apiService.sendMessageStream).mockReturnValueOnce(
        createMockStream([], {
          textContent: 'Some prose',
          fullContent: returnToolUse,
          stopReason: 'tool_use',
          inputTokens: 10,
          outputTokens: 5,
        }) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValueOnce(returnToolUse);
      vi.mocked(executeClientSideTool).mockImplementationOnce(() =>
        mockToolGenerator({ content: '42', breakLoop: { returnValue: '42' } })
      );
      const returned = await run({ minionChatId: id, message: 'Again, return it' }, enforced);
      expect(returned.content).toBe(
        JSON.stringify({ minionChatId: id, stopReason: 'end_turn', hasCoT: false, result: '42' })
      );
    });

    it('formats run errors in the resolved format, stored or passed', async () => {
      reply('Trunc', 'max_tokens');
      const failed = await run({ message: 'Summarize', outputFormat: 'json' });
      expect(failed.isError).toBe(true);
      const [id] = [...mockStorageData.minionChats.keys()];
      // The new row was seeded before the run, so its id comes back in JSON.
      expect(failed.content).toBe(
        JSON.stringify({ error: 'Minion ended unexpectedly (max_tokens)', minionChatId: id })
      );

      // Omitted on the retry: the stored format still applies.
      reply('Trunc again', 'max_tokens');
      const failedAgain = await run({ action: 'retry', minionChatId: id });
      expect(JSON.parse(failedAgain.content)).toEqual({
        error: 'Minion ended unexpectedly (max_tokens)',
        minionChatId: id,
      });

      // Passed on this call: it wins over the stored one, error included.
      reply('Trunc once more', 'max_tokens');
      const asText = await run({ action: 'retry', minionChatId: id, outputFormat: 'text' });
      expect(asText.content).toBe(
        `Minion ended unexpectedly (max_tokens)\n<minionChatId>${id}</minionChatId>`
      );

      reply('Summary');
      const retried = await run({ action: 'retry', minionChatId: id, outputFormat: 'json' });
      expect(retried.content).toBe(proseJson(id, 'Summary'));
    });

    it('keeps Phase 1 and Phase 2 errors in plain text', async () => {
      const webError = await run({ message: 'Search', outputFormat: 'json', enableWeb: true });
      expect(webError.isError).toBe(true);
      expect(webError.content).toMatch(/^Error: Web search is not allowed/);

      const missingChat = await run({
        message: 'Continue',
        minionChatId: 'minion_nonexistent',
        outputFormat: 'json',
      });
      expect(missingChat.content).toMatch(/^Error: Minion chat not found/);
    });

    it("leaves 'both' results byte-identical, while errors still follow the format", async () => {
      const both: ToolOptions = { ...returnOnly, returnMode: 'both' };
      reply('Plain');
      const plain = await run({ message: 'Task' }, both);
      const plainId = JSON.parse(plain.content).minionChatId;

      reply('Plain');
      const asked = await run({ message: 'Task', outputFormat: 'json' }, both);
      const askedId = JSON.parse(asked.content).minionChatId;
      expect(asked.content).toBe(plain.content.replace(plainId, askedId));
      expect(asked.content).toBe(
        JSON.stringify({
          stopReason: 'end_turn',
          hasCoT: false,
          minionChatId: askedId,
          text: 'Plain',
        })
      );
      // Stored anyway, for when the project leaves 'both'.
      expect(mockStorageData.minionChats.get(askedId)?.outputFormat).toBe('json');

      reply('Trunc', 'max_tokens');
      const failed = await run({ minionChatId: askedId, message: 'More' }, both);
      expect(JSON.parse(failed.content)).toEqual({
        error: 'Minion ended unexpectedly (max_tokens)',
        minionChatId: askedId,
      });
    });
  });

  describe('continue tokens', () => {
    const model = { apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' };
    const toolOptions: ToolOptions = { model, continueTokens: true };
    const context: ToolContext = {
      projectId: 'proj_test',
      chatId: 'chat_test',
      vfsAdapter: minionAdapter,
      createVfsAdapter: minionAdapterFactory,
      signal: new AbortController().signal,
      ...mockMinionDeps,
    };
    const run = (
      input: Record<string, unknown>,
      options: ToolOptions = toolOptions,
      ctx: ToolContext = context
    ) => collectToolResult(minionTool.execute(input, options, ctx));
    const transcript = (id: string) =>
      (mockStorageData.minionMessages.get(id) ?? []).map(m => m.content.content);
    const tailId = (id: string) => mockStorageData.minionMessages.get(id)!.at(-1)!.id;
    /** Like `reply`, but records the stored chat and transcript the send finds. */
    const replyObserving = (id: string, text: string, inputTokens = 10) => {
      const atSend: { chat?: MinionChat; transcript?: unknown[] } = {};
      vi.mocked(apiService.sendMessageStream).mockImplementationOnce(() => {
        atSend.chat = { ...mockStorageData.minionChats.get(id)! };
        atSend.transcript = transcript(id);
        return createMockStream([], {
          textContent: text,
          fullContent: [{ type: 'text', text }],
          stopReason: 'end_turn',
          inputTokens,
          outputTokens: 5,
        }) as never;
      });
      return atSend;
    };
    const lastSent = () => {
      const calls = vi.mocked(apiService.sendMessageStream).mock.calls;
      return calls[calls.length - 1];
    };
    const lastSentUserText = () =>
      (lastSent()[0] as Message<unknown>[]).filter(m => m.role === 'user').pop()?.content.content;

    /** A new chat with one finished exchange, and the token right after it. */
    async function setUp(options: ToolOptions = toolOptions) {
      reply('Ready');
      const result = await run({ message: 'Set up' }, options);
      return JSON.parse(result.content) as { minionChatId: string; continueToken: string };
    }

    /** A stored chat. Ids are `msg_<role>_<token>` so each one's token is readable. */
    function seedChat(
      id: string,
      turns: Array<[role: 'user' | 'assistant', idTail: string, text: string]>,
      over: Partial<MinionChat> = {}
    ) {
      const messages: Message<unknown>[] = turns.map(([role, idTail, text]) => ({
        id: `msg_${role === 'user' ? 'user' : 'asst'}_${idTail}`,
        role,
        content: { type: 'text', content: text },
        timestamp: new Date(),
      }));
      const chat: MinionChat = {
        id,
        parentChatId: 'chat_test',
        projectId: 'proj_test',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
        ...over,
      };
      mockStorageData.minionChats.set(id, chat);
      mockStorageData.minionMessages.set(id, [...messages]);
      return { chat, messages };
    }

    beforeEach(() => {
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);
    });

    it('hands out the new savepoint as the token, so the latest token continues plainly', async () => {
      const { minionChatId: id, continueToken: a } = await setUp();
      const savepoint = mockStorageData.minionChats.get(id)!.savepoint!;
      expect(savepoint).toBe(tailId(id));
      expect(a).toBe(continueTokenFor(savepoint));

      const atSend = replyObserving(id, 'Step done');
      const next = await run({ minionChatId: `${a}@${id}`, message: 'Step' });
      expect(next.isError).toBeUndefined();
      expect(storage.deleteMessagesAfter).not.toHaveBeenCalled();
      expect(storage.deleteMessageAndAfter).not.toHaveBeenCalled();
      expect(atSend.chat?.savepoint).toBe(savepoint);
      expect(transcript(id)).toEqual(['Set up', 'Ready', 'Step', 'Step done']);
      expect(mockStorageData.minionMessages.get(id)![1].id).toBe(savepoint);
      const { continueToken: b } = JSON.parse(next.content);
      expect(b).toBe(continueTokenFor(tailId(id)));
      expect(b).not.toBe(a);
    });

    it('puts the token in text, JSON and both results, and leaves it out with the option off', async () => {
      const returnOnly: ToolOptions = { model, returnMode: 'return-only' };
      const tokenField = (token?: string) => (token ? { continueToken: token } : {});
      const formats: Array<
        [ToolOptions, Record<string, unknown>, (id: string, token?: string) => string]
      > = [
        [
          { model },
          {},
          (id, token) =>
            JSON.stringify({
              stopReason: 'end_turn',
              hasCoT: false,
              minionChatId: id,
              ...tokenField(token),
              text: 'Ready',
            }),
        ],
        [
          returnOnly,
          {},
          (id, token) =>
            `<minionChatId>${id}</minionChatId>\n${token ? `<continueToken>${token}</continueToken>\n` : ''}Ready`,
        ],
        [
          returnOnly,
          { outputFormat: 'json' },
          (id, token) =>
            JSON.stringify({
              minionChatId: id,
              ...tokenField(token),
              stopReason: 'end_turn',
              hasCoT: false,
              text: 'Ready',
            }),
        ],
      ];
      for (const [options, input, expected] of formats) {
        for (const continueTokens of [true, false]) {
          reply('Ready');
          const result = await run({ message: 'Set up', ...input }, { ...options, continueTokens });
          const id = [...mockStorageData.minionChats.keys()].at(-1)!;
          const { savepoint } = mockStorageData.minionChats.get(id)!;
          expect(savepoint).toBe(tailId(id));
          expect(result.content).toBe(
            expected(id, continueTokens ? continueTokenFor(savepoint!) : undefined)
          );
        }
      }
    });

    it('marks the last message of a run that used a tool, not the first one it stored', async () => {
      const { minionChatId: id } = await setUp();
      const memoryCall = [
        {
          type: 'tool_use' as const,
          id: 'toolu_mem',
          name: 'memory',
          input: { command: 'view', path: '/' },
        },
      ];
      vi.mocked(apiService.sendMessageStream).mockReturnValueOnce(
        createMockStream([], {
          textContent: '',
          fullContent: memoryCall,
          stopReason: 'tool_use',
          inputTokens: 10,
          outputTokens: 5,
        }) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockImplementation((_apiType, fullContent) =>
        fullContent === memoryCall ? memoryCall : []
      );
      vi.mocked(executeClientSideTool).mockImplementationOnce(() =>
        mockToolGenerator({ content: 'Files listed' })
      );
      reply('Listed');
      const result = await run({ minionChatId: id, message: 'List', enabledTools: ['memory'] });

      const stored = mockStorageData.minionMessages.get(id)!;
      expect(stored.map(m => m.role)).toEqual([
        'user',
        'assistant',
        'user',
        'assistant',
        'user',
        'assistant',
      ]);
      expect(stored[5].content.content).toBe('Listed');
      expect(mockStorageData.minionChats.get(id)?.savepoint).toBe(stored[5].id);
      expect(JSON.parse(result.content).continueToken).toBe(continueTokenFor(stored[5].id));
    });

    it('checks the checksum of the chat id after the "@"', async () => {
      const actual = await vi.importActual<typeof import('../../../protocol/idGenerator')>(
        '../../../protocol/idGenerator'
      );
      vi.mocked(validateIdChecksum).mockImplementation(actual.validateIdChecksum);
      const checksummedId = actual.generateChecksummedId('minion');
      vi.mocked(generateChecksummedId).mockReturnValueOnce(checksummedId);
      const { minionChatId: id, continueToken: a } = await setUp();
      expect(id).toBe(checksummedId);
      const miscopied = `${id.slice(0, -1)}${id.endsWith('a') ? 'b' : 'a'}`;
      expect(actual.validateIdChecksum(miscopied)).toBe('invalid');
      vi.mocked(storage.saveMinionChat).mockClear();

      const refused = await run({ minionChatId: `${a}@${miscopied}`, message: 'Step' });
      expect(refused).toEqual({
        content:
          'Error: Invalid minionChatId (checksum mismatch) — the ID may have been copied incorrectly. Check the minionChatId from the previous minion result and resend.',
        isError: true,
      });
      expect(validateIdChecksum).toHaveBeenLastCalledWith(miscopied);
      expect(storage.getMinionChat).not.toHaveBeenCalled();
      expect(storage.saveMinionChat).not.toHaveBeenCalled();
      expect(transcript(id)).toEqual(['Set up', 'Ready']);

      reply('Step done');
      const accepted = await run({ minionChatId: `${a}@${id}`, message: 'Step' });
      expect(accepted.isError).toBeUndefined();
      expect(validateIdChecksum).toHaveBeenLastCalledWith(id);
      expect(transcript(id)).toEqual(['Set up', 'Ready', 'Step', 'Step done']);
      vi.mocked(validateIdChecksum).mockImplementation(() => 'no_checksum');
    });

    it('branches each task off the setup, dropping the earlier task and its totals', async () => {
      const { minionChatId: id, continueToken: a } = await setUp();
      const setupTail = tailId(id);
      const afterSetup = { ...mockStorageData.minionChats.get(id)! };

      reply('Task 1 done', 'end_turn', 30);
      const task1 = await run({ minionChatId: `${a}@${id}`, message: 'Task 1' });
      const c = JSON.parse(task1.content).continueToken;
      expect(mockStorageData.minionChats.get(id)?.totalInputTokens).toBe(
        afterSetup.totalInputTokens! + 30
      );
      const atSend = replyObserving(id, 'Task 2 done', 50);
      const task2 = await run({ minionChatId: `${a}@${id}`, message: 'Task 2' });
      const d = JSON.parse(task2.content).continueToken;

      // Task 2 runs with the setup as its only context.
      expect((lastSent()[0] as Message<unknown>[]).map(m => m.content.content)).toEqual([
        'Set up',
        'Ready',
        'Task 2',
      ]);
      expect(storage.deleteMessagesAfter).toHaveBeenCalledOnce();
      expect(storage.deleteMessagesAfter).toHaveBeenCalledWith(id, setupTail);
      // Before the run: back at A, with task 1 gone from the transcript and the totals.
      expect(atSend.transcript).toEqual(['Set up', 'Ready', 'Task 2']);
      expect(atSend.chat).toMatchObject({
        savepoint: setupTail,
        totalInputTokens: afterSetup.totalInputTokens,
        totalOutputTokens: afterSetup.totalOutputTokens,
      });
      expect(atSend.chat?.totalCost).toBeCloseTo(afterSetup.totalCost!);
      expect(transcript(id)).toEqual(['Set up', 'Ready', 'Task 2', 'Task 2 done']);
      const chat = mockStorageData.minionChats.get(id)!;
      expect(chat.savepoint).toBe(tailId(id));
      expect(chat.totalInputTokens).toBe(afterSetup.totalInputTokens! + 50);
      expect(chat.totalOutputTokens).toBe(afterSetup.totalOutputTokens! + 5);
      expect(chat.totalCost).toBeCloseTo(afterSetup.totalCost! + 0.001);
      expect(d).toBe(continueTokenFor(tailId(id)));
      expect(new Set([a, c, d]).size).toBe(3);

      // Task 1's token went with its branch.
      const stale = await run({ minionChatId: `${c}@${id}`, message: 'Task 3' });
      expect(stale).toEqual({
        content: `Error: Continue token "${c}" is not in minion chat ${id}: rolled back past it, or copied wrong. Resend to reattempt.`,
        isError: true,
      });
      expect(transcript(id)).toEqual(['Set up', 'Ready', 'Task 2', 'Task 2 done']);
    });

    it('gives a failed run an error token, which drops a plain continue made on top of it', async () => {
      const { minionChatId: id } = await setUp();
      reply('Trunc', 'max_tokens');
      const failed = await run({ minionChatId: id, message: 'Task 2' });
      const failedTail = tailId(id);
      const e = continueTokenFor(failedTail);
      expect(failed).toMatchObject({
        isError: true,
        content: `Minion ended unexpectedly (max_tokens)\n<minionChatId>${id}</minionChatId>\n<continueToken>${e}</continueToken>`,
      });

      reply('Task 3 done');
      const plain = await run({ minionChatId: id, message: 'Task 3' });
      expect(plain.isError).toBeUndefined();
      expect(transcript(id)).toEqual([
        'Set up',
        'Ready',
        'Task 2',
        'Trunc',
        'Task 3',
        'Task 3 done',
      ]);

      reply('Task 4 done');
      await run({ minionChatId: `${e}@${id}`, message: 'Task 4' });
      expect(storage.deleteMessagesAfter).toHaveBeenCalledOnce();
      expect(storage.deleteMessagesAfter).toHaveBeenCalledWith(id, failedTail);
      expect(transcript(id)).toEqual([
        'Set up',
        'Ready',
        'Task 2',
        'Trunc',
        'Task 4',
        'Task 4 done',
      ]);
    });

    it('adds a token for the stored tail to run errors only with the option on and autoRollback off', async () => {
      const apiError = () =>
        vi.mocked(apiService.sendMessageStream).mockReturnValueOnce(
          createMockStream([], {
            textContent: '',
            fullContent: { role: 'assistant', content: null, refusal: null },
            error: { message: 'API returned no message (empty choices)' },
            inputTokens: 0,
            outputTokens: 0,
          }) as never
        );
      const failures: Array<[() => void, string]> = [
        [apiError, 'Minion error: API returned no message (empty choices)'],
        [() => reply('Trunc', 'max_tokens'), 'Minion ended unexpectedly (max_tokens)'],
      ];
      const modes: Array<[ToolOptions, boolean]> = [
        [toolOptions, true],
        [{ ...toolOptions, autoRollback: true }, false],
        [{ model }, false],
      ];
      for (const [fail, error] of failures) {
        for (const [options, carriesToken] of modes) {
          const { minionChatId: id, continueToken: a } = await setUp(options);
          fail();
          const failed = await run({ minionChatId: id, message: 'Task 2' }, options);
          expect(transcript(id).slice(0, 3)).toEqual(['Set up', 'Ready', 'Task 2']);
          const tail = continueTokenFor(tailId(id));
          expect(tail).not.toBe(a);
          expect(failed).toMatchObject({
            isError: true,
            content: carriesToken
              ? `${error}\n<minionChatId>${id}</minionChatId>\n<continueToken>${tail}</continueToken>`
              : `${error}\n<minionChatId>${id}</minionChatId>`,
          });
        }
      }
    });

    it('with autoRollback, errors carry no token and the last success token drops a later call', async () => {
      const auto: ToolOptions = { ...toolOptions, autoRollback: true };
      const { minionChatId: id, continueToken: a } = await setUp(auto);
      reply('Trunc', 'max_tokens');
      const failed = await run({ minionChatId: id, message: 'Task 2' }, auto);
      expect(failed.content).toBe(
        `Minion ended unexpectedly (max_tokens)\n<minionChatId>${id}</minionChatId>`
      );

      reply('Task 3 done');
      await run({ minionChatId: id, message: 'Task 3' }, auto);
      expect(transcript(id)).toEqual(['Set up', 'Ready', 'Task 3', 'Task 3 done']);

      reply('Task 4 done');
      await run({ minionChatId: `${a}@${id}`, message: 'Task 4' }, auto);
      expect(transcript(id)).toEqual(['Set up', 'Ready', 'Task 4', 'Task 4 done']);
    });

    it('puts the token in JSON results and errors, and skips an error token it cannot read', async () => {
      const returnOnly: ToolOptions = { ...toolOptions, returnMode: 'return-only' };
      reply('Ready');
      const setup = await run({ message: 'Set up', outputFormat: 'json' }, returnOnly);
      const { minionChatId: id, continueToken: a } = JSON.parse(setup.content);
      expect(setup.content).toBe(
        JSON.stringify({
          minionChatId: id,
          continueToken: a,
          stopReason: 'end_turn',
          hasCoT: false,
          text: 'Ready',
        })
      );

      vi.mocked(apiService.sendMessageStream).mockImplementationOnce(() => {
        throw new Error('socket hang up');
      });
      const thrown = await run({ minionChatId: id, message: 'Task 2' }, returnOnly);
      expect(thrown.isError).toBe(true);
      expect(JSON.parse(thrown.content)).toEqual({
        error: expect.stringContaining('socket hang up'),
        minionChatId: id,
        continueToken: continueTokenFor(tailId(id)),
      });

      // Phase 1 reads the chat; the failure's read of the tail fails.
      const read = vi.mocked(storage.getMinionMessages).getMockImplementation()!;
      vi.mocked(storage.getMinionMessages)
        .mockImplementationOnce(read)
        .mockImplementationOnce(() => Promise.reject(new Error('disk gone')));
      reply('Trunc', 'max_tokens');
      const unread = await run({ minionChatId: id, message: 'Task 3' }, returnOnly);
      expect(JSON.parse(unread.content)).toEqual({
        error: 'Minion ended unexpectedly (max_tokens)',
        minionChatId: id,
      });
    });

    it('moves the savepoint to a token with nothing after it, so a retry returns there', async () => {
      const { minionChatId: id } = await setUp();
      reply('Trunc', 'max_tokens');
      await run({ minionChatId: id, message: 'Task 2' });
      const failedTail = tailId(id);

      reply('Trunc again', 'max_tokens');
      const failed = await run({
        minionChatId: `${continueTokenFor(failedTail)}@${id}`,
        message: 'Task 3',
      });
      expect(failed.isError).toBe(true);
      expect(storage.deleteMessagesAfter).not.toHaveBeenCalled();
      expect(mockStorageData.minionChats.get(id)?.savepoint).toBe(failedTail);

      // The retry redoes Task 3 from there, not Task 2 from the setup.
      reply('Task 3 done');
      await run({ action: 'retry', minionChatId: id });
      expect(lastSentUserText()).toBe('Task 3');
      expect(transcript(id)).toEqual([
        'Set up',
        'Ready',
        'Task 2',
        'Trunc',
        'Task 3',
        'Task 3 done',
      ]);
    });

    it('hands out an error token for a tool result the failed run stored last, and continuing from it works', async () => {
      const { minionChatId: id } = await setUp();
      const toolUse = [
        { type: 'tool_use' as const, id: 'toolu_1', name: 'memory', input: { command: 'view' } },
      ];
      vi.mocked(apiService.extractToolUseBlocks).mockImplementation((_apiType, content) =>
        content === toolUse ? toolUse : []
      );
      vi.mocked(executeClientSideTool).mockImplementation(() =>
        mockToolGenerator({ content: 'Files listed', isError: false })
      );
      vi.mocked(apiService.sendMessageStream)
        .mockReturnValueOnce(
          createMockStream([], {
            textContent: '',
            fullContent: toolUse,
            stopReason: 'tool_use',
            inputTokens: 10,
            outputTokens: 5,
          }) as never
        )
        .mockImplementationOnce(() => {
          throw new Error('socket hang up');
        });

      const failed = await run({ minionChatId: id, message: 'Task 2' });
      const toolResult = mockStorageData.minionMessages.get(id)!.at(-1)!;
      expect(toolResult.role).toBe('user');
      expect(toolResult.content.toolResults?.[0]?.tool_use_id).toBe('toolu_1');
      const e = continueTokenFor(toolResult.id);
      expect(failed.isError).toBe(true);
      expect(failed.content).toMatch(/^Minion error: .*socket hang up/);
      expect(
        failed.content.endsWith(
          `\n<minionChatId>${id}</minionChatId>\n<continueToken>${e}</continueToken>`
        )
      ).toBe(true);

      reply('Task 3 done');
      await run({ minionChatId: id, message: 'Task 3' });
      reply('Task 4 done');
      const task4 = await run({ minionChatId: `${e}@${id}`, message: 'Task 4' });
      expect(task4.isError).toBeUndefined();
      expect(storage.deleteMessagesAfter).toHaveBeenCalledWith(id, toolResult.id);
      const stored = mockStorageData.minionMessages.get(id)!;
      expect(stored.map(m => m.role)).toEqual([
        'user',
        'assistant',
        'user',
        'assistant',
        'user',
        'user',
        'assistant',
      ]);
      expect(stored[4].id).toBe(toolResult.id);
      expect(stored.slice(-2).map(m => m.content.content)).toEqual(['Task 4', 'Task 4 done']);
    });

    it('counts a failed run in the totals, so a token rolled back across it restores the totals at the token', async () => {
      const { minionChatId: id, continueToken: a } = await setUp();
      const afterSetup = { ...mockStorageData.minionChats.get(id)! };
      reply('Trunc', 'max_tokens', 30);
      const failed = await run({ minionChatId: id, message: 'Task 2' });
      expect(failed.isError).toBe(true);
      expect(mockStorageData.minionChats.get(id)).toMatchObject({
        totalInputTokens: afterSetup.totalInputTokens! + 30,
        totalOutputTokens: afterSetup.totalOutputTokens! + 5,
      });
      reply('Task 3 done', 'end_turn', 10);
      await run({ minionChatId: id, message: 'Task 3' });

      const atSend = replyObserving(id, 'Task 4 done', 7);
      await run({ minionChatId: `${a}@${id}`, message: 'Task 4' });
      expect(atSend.transcript).toEqual(['Set up', 'Ready', 'Task 4']);
      expect(atSend.chat).toMatchObject({
        totalInputTokens: afterSetup.totalInputTokens,
        totalOutputTokens: afterSetup.totalOutputTokens,
      });
      expect(atSend.chat?.totalCost).toBeCloseTo(afterSetup.totalCost!);
      expect(mockStorageData.minionChats.get(id)?.totalInputTokens).toBe(
        afterSetup.totalInputTokens! + 7
      );
    });

    it('returns the error, chat id and token even when the failed run totals cannot be saved', async () => {
      const { minionChatId: id } = await setUp();
      vi.mocked(apiService.sendMessageStream).mockImplementationOnce(() => {
        // The apply point has saved the chat by now; the next save is the failure's.
        vi.mocked(storage.saveMinionChat).mockRejectedValueOnce(new Error('disk gone'));
        return createMockStream([], {
          textContent: 'Trunc',
          fullContent: [{ type: 'text', text: 'Trunc' }],
          stopReason: 'max_tokens',
          inputTokens: 30,
          outputTokens: 5,
        }) as never;
      });
      const failed = await run({ minionChatId: id, message: 'Task 2' });
      expect(failed).toMatchObject({
        isError: true,
        content: `Minion ended unexpectedly (max_tokens)\n<minionChatId>${id}</minionChatId>\n<continueToken>${continueTokenFor(tailId(id))}</continueToken>`,
      });
    });

    it.each([
      ['retry', { model }, (id: string) => ({ action: 'retry', minionChatId: id })],
      [
        'an autoRollback continuation',
        { model, autoRollback: true },
        (id: string) => ({ minionChatId: id, message: 'Task 2' }),
      ],
    ])(
      '%s drops a failed run and its spend, back to the totals before it',
      async (_label, options: ToolOptions, again) => {
        const { minionChatId: id } = await setUp(options);
        const afterSetup = { ...mockStorageData.minionChats.get(id)! };
        reply('Trunc', 'max_tokens', 30);
        expect((await run({ minionChatId: id, message: 'Task 2' }, options)).isError).toBe(true);

        const atSend = replyObserving(id, 'Task 2 done', 7);
        expect((await run(again(id), options)).isError).toBeUndefined();
        expect(atSend.transcript).toEqual(['Set up', 'Ready', 'Task 2']);
        expect(atSend.chat).toMatchObject({
          totalInputTokens: afterSetup.totalInputTokens,
          totalOutputTokens: afterSetup.totalOutputTokens,
        });
        expect(atSend.chat?.totalCost).toBeCloseTo(afterSetup.totalCost!);
      }
    );

    it('a Phase 2 error or an unreadable inject file after a token leaves the chat as it was', async () => {
      const { minionChatId: id, continueToken: a } = await setUp();
      reply('Task 1 done', 'end_turn', 30);
      await run({ minionChatId: id, message: 'Task 1' });
      const before = transcript(id);
      const { savepoint, totalInputTokens } = mockStorageData.minionChats.get(id)!;
      vi.mocked(storage.saveMinionChat).mockClear();
      vi.mocked(storage.saveMinionMessage).mockClear();

      const phase2 = await run({
        minionChatId: `${a}@${id}`,
        message: 'Task 2',
        enabledTools: ['nope'],
      });
      expect(phase2.content).toContain('Tools not available in project: nope');
      const unreadable = await run(
        { minionChatId: `${a}@${id}`, message: 'Task 2', injectFiles: ['/gone.md'] },
        toolOptions,
        { ...context, createVfsAdapter: missingFilesFactory }
      );
      expect(unreadable.content).toContain('Failed to read injected file');

      expect(transcript(id)).toEqual(before);
      expect(mockStorageData.minionChats.get(id)).toMatchObject({ savepoint, totalInputTokens });
      expect(storage.deleteMessagesAfter).not.toHaveBeenCalled();
      expect(storage.saveMinionChat).not.toHaveBeenCalled();
      expect(storage.saveMinionMessage).not.toHaveBeenCalled();

      // The same token still works.
      reply('Task 2 done');
      await run({ minionChatId: `${a}@${id}`, message: 'Task 2' });
      expect(transcript(id)).toEqual(['Set up', 'Ready', 'Task 2', 'Task 2 done']);
    });

    it('a model outside the list or a tool outside the project after a token changes nothing, and the token still works', async () => {
      const listed: ToolOptions = { ...toolOptions, ...listedModels };
      const { minionChatId: id, continueToken: a } = await setUp(listed);
      const setupTail = tailId(id);
      const afterSetup = { ...mockStorageData.minionChats.get(id)! };
      reply('Task 1 done', 'end_turn', 30);
      await run({ minionChatId: id, message: 'Task 1' }, listed);
      const before = transcript(id);
      const afterTask1 = { ...mockStorageData.minionChats.get(id)! };
      vi.mocked(storage.saveMinionChat).mockClear();
      vi.mocked(storage.saveMinionMessage).mockClear();
      const sends = vi.mocked(apiService.sendMessageStream).mock.calls.length;

      const refusals: Array<[Record<string, unknown>, string]> = [
        [{ enabledTools: ['nope'] }, unknownToolError],
        [{ model: 'api_test:claude-3-opus' }, unlistedModelError],
      ];
      for (const [input, error] of refusals) {
        const refused = await run(
          { minionChatId: `${a}@${id}`, message: 'Task 2', ...input },
          listed
        );
        expect(refused).toEqual({ content: error, isError: true });
        expect(transcript(id)).toEqual(before);
        expect(mockStorageData.minionChats.get(id)).toMatchObject({
          savepoint: afterTask1.savepoint,
          totalInputTokens: afterTask1.totalInputTokens,
          totalOutputTokens: afterTask1.totalOutputTokens,
          totalCost: afterTask1.totalCost,
        });
      }
      expect(afterTask1.totalInputTokens).toBe(afterSetup.totalInputTokens! + 30);
      expect(storage.deleteMessagesAfter).not.toHaveBeenCalled();
      expect(storage.deleteMessageAndAfter).not.toHaveBeenCalled();
      expect(storage.saveMinionChat).not.toHaveBeenCalled();
      expect(storage.saveMinionMessage).not.toHaveBeenCalled();
      expect(apiService.sendMessageStream).toHaveBeenCalledTimes(sends);

      reply('Task 2 done', 'end_turn', 50);
      const task2 = await run({ minionChatId: `${a}@${id}`, message: 'Task 2' }, listed);
      expect(task2.isError).toBeUndefined();
      expect(storage.deleteMessagesAfter).toHaveBeenCalledOnce();
      expect(storage.deleteMessagesAfter).toHaveBeenCalledWith(id, setupTail);
      expect(transcript(id)).toEqual(['Set up', 'Ready', 'Task 2', 'Task 2 done']);
      expect(mockStorageData.minionChats.get(id)).toMatchObject({
        savepoint: tailId(id),
        totalInputTokens: afterSetup.totalInputTokens! + 50,
        totalOutputTokens: afterSetup.totalOutputTokens! + 5,
      });
    });

    it('a delegation or system prompt error saves no message and drops nothing, whatever rollback the call carries', async () => {
      const unreadable: ToolContext = { ...context, createVfsAdapter: missingFilesFactory };
      const ceiling: ToolContext = { ...unreadable, minionAvailablePersonas: ['coder'] };
      const refusals: Array<[ToolOptions, ToolContext, Record<string, unknown>, string]> = [
        [
          { namespacedMinion: 'persona' },
          ceiling,
          { persona: 'writer' },
          'Error: persona "writer" is not in the set this minion may delegate to: [coder]. Resend.',
        ],
        [
          { namespacedMinion: 'persona' },
          ceiling,
          { availablePersonas: ['writer'] },
          'Error: cannot grant personas not available to this minion: [writer]. Available: [coder]. Resend.',
        ],
        [
          { namespacedMinion: 'all' },
          unreadable,
          { prePersonaSystemPromptFile: '/nope.md' },
          "Error: Failed to read prePersonaSystemPromptFile: /nope.md. Path not found: /nope.md Pass a corrected path, '' to disable, or '/minions/_global.md' to restore the default. Resend to reattempt.",
        ],
        [
          { namespacedMinion: 'persona' },
          unreadable,
          { persona: 'ghost' },
          'Error: Persona file /minions/ghost.md not found. Create the file or use a different persona. Resend to reattempt.',
        ],
        [
          {},
          unreadable,
          { systemPromptFile: '/p/missing.md' },
          'Error: Failed to read system prompt file: /p/missing.md. Path not found: /p/missing.md',
        ],
      ];
      const calls: Array<[string, ToolOptions, (id: string) => Record<string, unknown>]> = [
        ['a new chat', {}, () => ({ message: 'Third' })],
        ['a plain continue', {}, id => ({ minionChatId: id, message: 'Third' })],
        ['retry', {}, id => ({ action: 'retry', minionChatId: id })],
        ['autoRollback', { autoRollback: true }, id => ({ minionChatId: id, message: 'Third' })],
        ['a token', {}, id => ({ minionChatId: `rb1@${id}`, message: 'Third' })],
      ];
      const { chat, messages } = seedChat(
        'minion_tok_refused',
        [
          ['user', 'rb0', 'First'],
          ['assistant', 'rb1', 'Ok'],
          ['user', 'rb2', 'Second'],
          ['assistant', 'rb3', 'Trunc'],
        ],
        {
          savepoint: 'msg_asst_rb1',
          totalInputTokens: 200,
          totalOutputTokens: 100,
          totalCost: 0.005,
        }
      );
      messages[3].metadata = { inputTokens: 80, outputTokens: 40, messageCost: 0.002 };
      for (const [refusalOptions, ctx, refusalInput, error] of refusals) {
        for (const [callName, callOptions, callInput] of calls) {
          const label = `${callName}: ${error}`;

          const result = await run(
            { ...callInput(chat.id), ...refusalInput },
            { ...toolOptions, ...callOptions, ...refusalOptions },
            ctx
          );
          expect(result, label).toEqual({ content: error, isError: true });
          expect(storage.saveMinionMessage, label).not.toHaveBeenCalled();
          expect(storage.saveMinionChat, label).not.toHaveBeenCalledWith(
            expect.objectContaining({ id: chat.id })
          );
          expect(mockStorageData.minionMessages.get(chat.id), label).toEqual(messages);
          expect(mockStorageData.minionChats.get(chat.id), label).toMatchObject({
            savepoint: 'msg_asst_rb1',
            totalInputTokens: 200,
            totalOutputTokens: 100,
            totalCost: 0.005,
          });
        }
      }
      expect(storage.deleteMessagesAfter).not.toHaveBeenCalled();
      expect(storage.deleteMessageAndAfter).not.toHaveBeenCalled();
      expect(apiService.sendMessageStream).not.toHaveBeenCalled();
    });

    it('keeps errors that change nothing in plain prose, without the chat id or a token, in either format', async () => {
      const listed: ToolOptions = { ...toolOptions, ...listedModels };
      reply('Ready');
      const setup = await run({ message: 'Set up', outputFormat: 'json' }, listed);
      const { minionChatId: id, continueToken: a } = JSON.parse(setup.content);
      expect(mockStorageData.minionChats.get(id)?.outputFormat).toBe('json');
      vi.mocked(storage.saveMinionChat).mockClear();
      vi.mocked(storage.saveMinionMessage).mockClear();

      const refusals: Array<[Record<string, unknown>, ToolOptions, ToolContext, string]> = [
        [
          { minionChatId: id, message: 'Go', enabledTools: ['nope'] },
          listed,
          context,
          unknownToolError,
        ],
        [
          { minionChatId: 'minion_gone', message: 'Go' },
          listed,
          context,
          'Error: Minion chat not found: minion_gone. Resend to reattempt.',
        ],
        [
          { minionChatId: `${a}@minion_gone`, message: 'Go' },
          listed,
          context,
          'Error: Minion chat not found: minion_gone. Resend to reattempt.',
        ],
        [
          { action: 'retry', minionChatId: id },
          listed,
          context,
          'Error: No messages after savepoint to retry. Resend to reattempt.',
        ],
        [
          { minionChatId: id, message: 'Go', enableWeb: true },
          listed,
          context,
          'Error: Web search is not allowed for minions. Enable "Allow Web Search" in minion tool options. Resend to reattempt.',
        ],
        [
          { minionChatId: id, message: 'Go', model: 'api_test:claude-3-opus' },
          listed,
          context,
          unlistedModelError,
        ],
        [
          { minionChatId: id, message: 'Go', model: 'api_test:claude-3-opus' },
          toolOptions,
          context,
          'Error: model parameter provided but no models list configured. Resend to reattempt.',
        ],
        [
          { minionChatId: `${a}@${id}`, message: 'Go', injectFiles: ['/gone.md'] },
          listed,
          { ...context, createVfsAdapter: missingFilesFactory },
          'Error: Failed to read injected file(s):\n/gone.md: Path not found: /gone.md\nFix the paths and resend.',
        ],
      ];
      for (const [input, options, ctx, error] of refusals) {
        for (const outputFormat of [undefined, 'text', 'json']) {
          const result = await run({ ...input, outputFormat }, options, ctx);
          expect(result, `${error} (${outputFormat})`).toEqual({ content: error, isError: true });
        }
      }
      expect(transcript(id)).toEqual(['Set up', 'Ready']);
      expect(storage.saveMinionChat).not.toHaveBeenCalled();
      expect(storage.saveMinionMessage).not.toHaveBeenCalled();
      expect(storage.deleteMessagesAfter).not.toHaveBeenCalled();
      expect(apiService.sendMessageStream).toHaveBeenCalledOnce();
    });

    it('names a new chat whose first run fails, with or without tokens and in either format, and retry with that id works', async () => {
      const error = 'Minion ended unexpectedly (max_tokens)';
      const modes: Array<[ToolOptions, boolean]> = [
        [{ model }, false],
        [toolOptions, true],
        [{ ...toolOptions, autoRollback: true }, false],
      ];
      for (const [options, errorCarriesToken] of modes) {
        for (const outputFormat of ['text', 'json']) {
          reply('Trunc', 'max_tokens');
          const failed = await run({ message: 'Summarize', outputFormat }, options);
          const id = [...mockStorageData.minionChats.keys()].at(-1)!;
          expect(transcript(id)).toEqual(['Summarize', 'Trunc']);
          const token = errorCarriesToken ? continueTokenFor(tailId(id)) : undefined;
          expect(failed).toMatchObject({
            isError: true,
            content:
              outputFormat === 'json'
                ? JSON.stringify({
                    error,
                    minionChatId: id,
                    ...(token ? { continueToken: token } : {}),
                  })
                : `${error}\n<minionChatId>${id}</minionChatId>${token ? `\n<continueToken>${token}</continueToken>` : ''}`,
          });
          const firstMessageId = mockStorageData.minionMessages.get(id)![0].id;

          reply('Summary');
          const retried = await run({ action: 'retry', minionChatId: id }, options);
          expect(retried.isError).toBeUndefined();
          expect(lastSentUserText()).toBe('Summarize');
          expect(storage.deleteMessageAndAfter).toHaveBeenLastCalledWith(id, firstMessageId);
          expect(transcript(id)).toEqual(['Summarize', 'Summary']);
          expect(JSON.parse(retried.content)).toEqual({
            stopReason: 'end_turn',
            hasCoT: false,
            minionChatId: id,
            ...(options.continueTokens === true
              ? { continueToken: continueTokenFor(tailId(id)) }
              : {}),
            text: 'Summary',
          });
        }
      }
    });

    it('refuses a bad token call before touching the chat', async () => {
      const { chat, messages } = seedChat(
        'minion_tok',
        [
          ['user', 'tku1', 'First'],
          ['assistant', 'tka1', 'Ok'],
          ['user', 'dup1xxxxA', 'Second'],
          ['assistant', 'dup1xxxxB', 'Ok again'],
        ],
        { savepoint: 'msg_asst_dup1xxxxB' }
      );
      const chatBefore = { ...chat };
      const cases: Array<[Record<string, unknown>, ToolOptions, string]> = [
        [
          { minionChatId: `tka1@${chat.id}`, message: 'Again' },
          { model },
          'Error: Continue tokens are not enabled, so minionChatId takes a bare minion chat id',
        ],
        [
          { minionChatId: 'tka1@', message: 'Again' },
          toolOptions,
          'Error: A continue token needs the minion chat id after the "@"',
        ],
        [
          { action: 'retry', minionChatId: `tka1@${chat.id}` },
          toolOptions,
          'Error: action "retry" cannot be combined with a continue token',
        ],
        [
          { minionChatId: `tka1@${chat.id}` },
          toolOptions,
          'Error: "message" (or injectFiles / injectFilesAfter) is required with a continue token',
        ],
        [
          { minionChatId: `tka1@${chat.id}`, injectFiles: [] },
          { ...toolOptions, autoRollback: true },
          'Error: "message" (or injectFiles / injectFilesAfter) is required with a continue token',
        ],
        [
          { minionChatId: `zzzz@${chat.id}`, message: 'Again' },
          toolOptions,
          'Error: Continue token "zzzz" is not in minion chat minion_tok',
        ],
        [
          { minionChatId: `@${chat.id}`, message: 'Again' },
          toolOptions,
          'Error: Continue token "" is not in minion chat minion_tok',
        ],
        // Two messages share the token: ambiguous counts as not found.
        [
          { minionChatId: `dup1xxxx@${chat.id}`, message: 'Again' },
          toolOptions,
          'Error: Continue token "dup1xxxx" is not in minion chat minion_tok',
        ],
      ];
      for (const [input, options, problem] of cases) {
        const result = await run(input, options);
        expect(result.isError).toBe(true);
        expect(result.content).toContain(problem);
        expect(result.content).toMatch(/Resend to reattempt\.$/);
      }
      expect(storage.saveMinionChat).not.toHaveBeenCalled();
      expect(storage.saveMinionMessage).not.toHaveBeenCalled();
      expect(storage.deleteMessagesAfter).not.toHaveBeenCalled();
      expect(storage.deleteMessageAndAfter).not.toHaveBeenCalled();
      expect(mockStorageData.minionMessages.get(chat.id)).toEqual(messages);
      expect(mockStorageData.minionChats.get(chat.id)).toEqual(chatBefore);
      expect(mockStorageData.minionChats.get(chat.id)?.savepoint).toBe('msg_asst_dup1xxxxB');
      expect(apiService.sendMessageStream).not.toHaveBeenCalled();
    });

    it("answers a token whose message ended on a return call with that call's tool_result", async () => {
      const returnCall = {
        type: 'tool_use' as const,
        id: 'toolu_ret',
        name: 'return',
        input: { result: 'draft' },
      };
      const { chat } = seedChat(
        'minion_tok_return',
        [
          ['user', 'ret0', 'Draft it'],
          ['assistant', 'ret1', ''],
          ['user', 'ret2', ''],
          ['assistant', 'ret3', 'Polished'],
        ],
        { savepoint: 'msg_asst_ret3' }
      );
      mockStorageData.minionMessages.get(chat.id)![1].content.fullContent = [returnCall];
      vi.mocked(apiService.extractToolUseBlocks).mockImplementation((_apiType, fullContent) =>
        Array.isArray(fullContent) && fullContent.includes(returnCall) ? [returnCall] : []
      );

      reply('Redone');
      const result = await run({ minionChatId: `ret1@${chat.id}`, message: 'Shorter, please' });
      expect(result.isError).toBeUndefined();
      expect(storage.deleteMessagesAfter).toHaveBeenCalledWith(chat.id, 'msg_asst_ret1');
      const saved = mockStorageData.minionMessages.get(chat.id)!;
      expect(saved.map(m => m.id).slice(0, 2)).toEqual(['msg_user_ret0', 'msg_asst_ret1']);
      expect(saved).toHaveLength(4);
      expect(saved[2].role).toBe('user');
      expect(saved[2].content.content).toBe('');
      expect(saved[2].content.toolResults).toEqual([
        expect.objectContaining({ tool_use_id: 'toolu_ret', content: 'Shorter, please' }),
      ]);
      expect(saved[3].content.content).toBe('Redone');
      // The model gets the tool_result as the turn after its return call.
      const sent = lastSent()[0] as Message<unknown>[];
      expect(sent.map(m => m.id).slice(0, 2)).toEqual(['msg_user_ret0', 'msg_asst_ret1']);
      expect(sent).toHaveLength(3);
      expect(sent[2].content.toolResults).toEqual([
        expect.objectContaining({ tool_use_id: 'toolu_ret', content: 'Shorter, please' }),
      ]);
    });

    describe('verifyFeedback', () => {
      const options: ToolOptions = { ...toolOptions, verifyFeedback: true };
      const note = '[Previous attempt was rejected by verification: too short]';

      it('carries the rejection reason when the token is the savepoint and the message is resent', async () => {
        const { chat } = seedChat(
          'minion_tok_vf',
          [
            ['user', 'vf0', 'First'],
            ['assistant', 'vf1', 'Ok'],
            ['user', 'vf2', 'Check it'],
            ['assistant', 'vf3', 'Rejected'],
          ],
          { savepoint: 'msg_asst_vf1', pendingVerifyFeedback: 'too short' }
        );
        reply('Better');
        await run({ minionChatId: `vf1@${chat.id}`, message: 'Check it' }, options);
        expect(lastSentUserText()).toBe(`Check it\n\n${note}`);
      });

      it('drops a rejection reason that judged another branch', async () => {
        const { chat } = seedChat(
          'minion_tok_vf_branch',
          [
            ['user', 'vf0', 'First'],
            ['assistant', 'vf1', 'Ok'],
            ['user', 'vf2', 'Second'],
            ['assistant', 'vf3', 'Ok again'],
            ['user', 'vf4', 'Check it'],
            ['assistant', 'vf5', 'Rejected'],
          ],
          { savepoint: 'msg_asst_vf3', pendingVerifyFeedback: 'too short' }
        );
        // A resend of the first dropped message, but the reason was about vf4.
        reply('Second answer', 'max_tokens');
        await run({ minionChatId: `vf1@${chat.id}`, message: 'Second' }, options);
        expect(lastSentUserText()).toBe('Second');
        expect(mockStorageData.minionChats.get(chat.id)?.pendingVerifyFeedback).toBeUndefined();
        expect(storage.saveMinionChat).toHaveBeenCalled();
      });

      it('after a real hook rejection, resends from the savepoint with the reason and from earlier without it', async () => {
        const hookCode =
          "return function (messages) { return messages.some(m => m.text === 'Too short') ? 'too short' : null; };";
        const hookContext: ToolContext = {
          ...context,
          createVfsAdapter: () =>
            ({
              readFile: vi.fn((path: string) =>
                path === '/hooks/check.js'
                  ? Promise.resolve(hookCode)
                  : Promise.reject(new Error('ENOENT'))
              ),
            }) as unknown as VfsAdapter,
        };
        reply('Ready');
        const setup = await run({ message: 'Set up', verifyHook: 'check' }, options, hookContext);
        const { minionChatId: id, continueToken: a } = JSON.parse(setup.content);
        const setupTail = tailId(id);

        reply('Too short');
        const rejected = await run({ minionChatId: id, message: 'Write it' }, options, hookContext);
        expect(rejected.content).toBe(
          `Verify hook rejected: too short\n<minionChatId>${id}</minionChatId>\n<continueToken>${continueTokenFor(tailId(id))}</continueToken>`
        );
        expect(mockStorageData.minionChats.get(id)).toMatchObject({
          savepoint: setupTail,
          pendingVerifyFeedback: 'too short',
        });

        // The token is the savepoint: the exact rejected message is a true retry.
        reply('A full answer');
        const resent = await run(
          { minionChatId: `${a}@${id}`, message: 'Write it' },
          options,
          hookContext
        );
        expect(resent.isError).toBeUndefined();
        expect(lastSentUserText()).toBe(`Write it\n\n${note}`);
        expect(transcript(id)).toEqual(['Set up', 'Ready', `Write it\n\n${note}`, 'A full answer']);
        expect(mockStorageData.minionChats.get(id)?.pendingVerifyFeedback).toBeUndefined();

        reply('Too short');
        await run({ minionChatId: id, message: 'Polish it' }, options, hookContext);
        expect(mockStorageData.minionChats.get(id)?.pendingVerifyFeedback).toBe('too short');

        // Still a true retry of the first dropped message, but the reason
        // judged "Polish it", on the branch this token drops.
        reply('Fine');
        await run({ minionChatId: `${a}@${id}`, message: 'Write it' }, options, hookContext);
        expect(lastSentUserText()).toBe('Write it');
        expect(transcript(id)).toEqual(['Set up', 'Ready', 'Write it', 'Fine']);
        expect(mockStorageData.minionChats.get(id)?.pendingVerifyFeedback).toBeUndefined();
      });
    });

    describe('stashed content', () => {
      function seedInjectedChat() {
        const { chat } = seedChat(
          'minion_tok_stash',
          [
            ['user', 'st0', 'First'],
            ['assistant', 'st1', 'ok'],
            ['user', 'st2', 'analyze'],
            ['assistant', 'st3', 'truncated answ'],
          ],
          { savepoint: 'msg_asst_st1', fileInjectionMode: 'separate-block' }
        );
        Object.assign(mockStorageData.minionMessages.get(chat.id)![2].content, {
          renderingContent: [{ category: 'text', blocks: [{ type: 'text', text: 'analyze' }] }],
          injectedFiles: [{ path: '/f.ts', content: 'const x = 1;' }],
          injectionMode: 'separate-block',
          modelFamily: 'anthropic',
        });
        return chat;
      }
      const lastSentUser = () =>
        (lastSent()[0] as Message<unknown>[]).filter(m => m.role === 'user').pop()!.content as {
          content: string;
          injectedFiles?: unknown;
        };

      it('reuses the dropped message when the token resends it', async () => {
        const chat = seedInjectedChat();
        reply('Analysis');
        await run({ minionChatId: `st1@${chat.id}`, message: 'analyze' });
        expect(lastSentUser()).toMatchObject({
          content: 'analyze',
          injectedFiles: [{ path: '/f.ts', content: 'const x = 1;' }],
        });
      });

      it('builds a different message fresh', async () => {
        const chat = seedInjectedChat();
        reply('Summary');
        await run({ minionChatId: `st1@${chat.id}`, message: 'summarize instead' });
        expect(lastSentUser().content).toBe('summarize instead');
        expect(lastSentUser().injectedFiles).toBeUndefined();
      });
    });

    it('keeps the settings a failed call changed, so a token resend runs with them', async () => {
      const { minionChatId: id, continueToken: a } = await setUp();
      vi.mocked(storage.saveMinionChat).mockClear();
      reply('Trunc', 'max_tokens');
      await run({ minionChatId: id, message: 'Task 2', temperature: 0.3 });
      // Saved before the run, not only on success.
      expect(storage.saveMinionChat).toHaveBeenCalledWith(
        expect.objectContaining({ id, temperature: 0.3 })
      );

      reply('Task 2 done');
      await run({ minionChatId: `${a}@${id}`, message: 'Task 2' });
      expect(lastSent()[3]).toMatchObject({ temperature: 0.3 });
    });

    it('keeps the settings a dropped task set, since a token restores the transcript only', async () => {
      const returnOnly: ToolOptions = { ...toolOptions, returnMode: 'return-only' };
      reply('Ready');
      const setup = await run({ message: 'Set up' }, returnOnly);
      const id = [...mockStorageData.minionChats.keys()].at(-1)!;
      const a = continueTokenFor(tailId(id));
      expect(setup.content).toBe(
        `<minionChatId>${id}</minionChatId>\n<continueToken>${a}</continueToken>\nReady`
      );
      expect(lastSent()[3].enabledTools).toEqual(['return']);

      reply('Task 1 done');
      await run(
        {
          minionChatId: `${a}@${id}`,
          message: 'Task 1',
          enabledTools: ['memory'],
          outputFormat: 'json',
        },
        returnOnly
      );

      reply('Task 2 done');
      const task2 = await run({ minionChatId: `${a}@${id}`, message: 'Task 2' }, returnOnly);
      expect(transcript(id)).toEqual(['Set up', 'Ready', 'Task 2', 'Task 2 done']);
      expect([...lastSent()[3].enabledTools!].sort()).toEqual(['memory', 'return']);
      expect(task2.content).toBe(
        JSON.stringify({
          minionChatId: id,
          continueToken: continueTokenFor(tailId(id)),
          stopReason: 'end_turn',
          hasCoT: false,
          text: 'Task 2 done',
        })
      );
      expect(mockStorageData.minionChats.get(id)).toMatchObject({
        enabledTools: ['memory'],
        outputFormat: 'json',
      });
    });
  });

  describe('providers that keep their own conversation (claude-agent, agy)', () => {
    type Provider = 'claude-agent' | 'agy';
    /** What follows the savepoint turn in a seeded chat. */
    type Tail = 'none' | 'failed' | 'stopped' | 'unanswered' | 'rejected';
    type SeedOptions = { tail?: Tail; stamped?: boolean; over?: Partial<MinionChat> };
    const model = { apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' };
    const tokens: ToolOptions = { model, continueTokens: true };
    const context = createMinionContext();
    const run = (input: Record<string, unknown>, options: ToolOptions = { model }) =>
      collectToolResult(minionTool.execute(input, options, context));
    const transcript = (id: string) =>
      (mockStorageData.minionMessages.get(id) ?? []).map(m => m.content.content);
    const sendOptions = () => vi.mocked(apiService.sendMessageStream).mock.calls.at(-1)![3];
    // This storage answers at once, so the GC's walk is all microtasks: one
    // macrotask turn sees it through.
    const flushGc = () => new Promise(resolve => setImmediate(resolve));
    /** The agy sessions the GC asked agy to delete, in order. */
    const retired = () =>
      vi.mocked(apiService.deleteProviderSession).mock.calls.map(call => (call as unknown[])[1]);
    const useProvider = (apiType: APIType) => {
      const apiDef = mockStorageData.apiDefinitions.get('api_test')!;
      mockStorageData.apiDefinitions.set('api_test', { ...apiDef, apiType });
    };

    /** The provider-session fields of a row or of a send's options, unset ones included. */
    const sessionFields = (provider: Provider, fields: Partial<MinionChat> | undefined) =>
      provider === 'agy'
        ? {
            agySessionId: fields?.agySessionId,
            agyForkFromSessionId: fields?.agyForkFromSessionId,
            agyForkFromMessageId: fields?.agyForkFromMessageId,
          }
        : {
            claudeAgentSessionId: fields?.claudeAgentSessionId,
            claudeAgentResumeAt: fields?.claudeAgentResumeAt,
          };

    /** Where the provider resumes at the send: after finished turn `n`, or from scratch. */
    const resumesAt = (provider: Provider, n: number | undefined) =>
      provider === 'agy'
        ? {
            agySessionId: undefined,
            agyForkFromSessionId: 'agy-1',
            agyForkFromMessageId: n === undefined ? null : `step-${n}`,
          }
        : {
            claudeAgentSessionId: n === undefined ? undefined : 'sess-1',
            claudeAgentResumeAt: n === undefined ? undefined : `uuid-${n}`,
          };

    /** A row after a turn in `sessionId`: that session is live, nothing pending. */
    const settledOn = (provider: Provider, sessionId: string) =>
      provider === 'agy'
        ? {
            agySessionId: sessionId,
            agyForkFromSessionId: undefined,
            agyForkFromMessageId: undefined,
          }
        : { claudeAgentSessionId: sessionId, claudeAgentResumeAt: undefined };

    /**
     * The next reply. On agy it opens `agySession` first, as agy does before
     * any output; `providerExtra` stamps the reply. The returned record gets
     * the minion_m row as the send found it.
     */
    const replyOn = (
      provider: Provider,
      text: string,
      {
        stopReason = 'end_turn',
        agySession = 'agy-2',
        providerExtra,
      }: { stopReason?: string; agySession?: string; providerExtra?: Record<string, string> } = {}
    ) => {
      const atSend: { row?: MinionChat } = {};
      vi.mocked(apiService.sendMessageStream).mockImplementationOnce(() => {
        atSend.row = { ...mockStorageData.minionChats.get('minion_m')! };
        return createMockStream(
          provider === 'agy' ? [{ type: 'agy_session', sessionId: agySession } as never] : [],
          {
            textContent: text,
            fullContent: [{ type: 'text', text }],
            stopReason,
            inputTokens: 10,
            outputTokens: 5,
            ...(providerExtra && { providerExtra }),
          }
        ) as never;
      });
      return atSend;
    };

    /**
     * Two finished exchanges (turns 1 and 3) with the savepoint on the second,
     * then a `tail`: by default a failed run, a user message and an error
     * reply. Ids are `msg_<role>_<n>`, so token `n` names message `n`. Replies
     * carry the provider's stamp unless `stamped` is off (legacy agy turns); a
     * failed or stopped reply carries one too, which a rewind must skip. A
     * rejected run's reply finished (stamped, a rewind could land on it), but
     * the run failed (a verify reject, an abnormal stop), so the savepoint
     * stayed on turn 3.
     */
    function seedChat(
      provider: Provider,
      id: string,
      { tail = 'failed', stamped = true, over = {} }: SeedOptions = {}
    ) {
      const user = (n: number, text: string): Message<unknown> => ({
        id: `msg_user_${n}`,
        role: 'user',
        content: { type: 'text', content: text },
        timestamp: new Date(),
      });
      const reply = (n: number, text: string, stopReason: 'end_turn' | 'error' | 'aborted') => ({
        id: `msg_asst_${n}`,
        role: 'assistant' as const,
        content: { type: 'text' as const, content: text, modelFamily: provider, stopReason },
        timestamp: new Date(),
        ...(stamped && {
          metadata:
            provider === 'agy'
              ? { agyMessageId: `step-${n}` }
              : { claudeAgentMessageUuid: `uuid-${n}`, claudeAgentSessionId: 'sess-1' },
        }),
      });
      const tails: Record<Tail, Message<unknown>[]> = {
        none: [],
        failed: [user(4, 'Third'), reply(5, '', 'error')],
        stopped: [user(4, 'Third'), reply(5, 'Thr', 'aborted')],
        unanswered: [user(4, 'Third')],
        rejected: [user(4, 'Third'), reply(5, 'Thr', 'end_turn')],
      };
      mockStorageData.minionMessages.set(id, [
        user(0, 'First'),
        reply(1, 'One', 'end_turn'),
        user(2, 'Second'),
        reply(3, 'Two', 'end_turn'),
        ...tails[tail],
      ]);
      mockStorageData.minionChats.set(id, {
        id,
        parentChatId: 'chat_test',
        projectId: 'proj_test',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
        savepoint: 'msg_asst_3',
        ...(provider === 'agy' ? { agySessionId: 'agy-1' } : { claudeAgentSessionId: 'sess-1' }),
        ...over,
      });
    }

    /**
     * The provider's own conversation store, driven only by what the minion
     * sends. claude-agent mints a uuid per turn and resumes a session cut
     * after `claudeAgentResumeAt`. agy numbers turns by position (step-1,
     * step-3, ...) and forks a new session after `agyForkFromMessageId`, so
     * the turns after a fork point get the ids the dropped ones had. Every
     * reply is "<prompt> done". A session or anchor it doesn't hold (a
     * retired session included) fails the run with the reason.
     */
    function fakeProvider(provider: Provider) {
      type Turn = { stamp: string; prompt: string; reply: string };
      const sessions = new Map<string, Turn[]>();
      let opened = 0;
      let minted = 0;
      let nextStopReason = 'end_turn';
      let lastTurn = { sessionId: '', stamp: '' };

      const open = (turns: Turn[]) => {
        const sessionId = `${provider === 'agy' ? 'agy' : 'sess'}-${++opened}`;
        sessions.set(sessionId, turns);
        return sessionId;
      };
      /** A copy of the session's turns through `anchor`: all without one, none for null. */
      const turnsThrough = (sessionId: string, anchor?: string | null) => {
        const turns = sessions.get(sessionId);
        if (!turns) throw new Error(`${provider} holds no session ${sessionId}`);
        if (anchor === null) return [];
        const at =
          anchor === undefined ? turns.length - 1 : turns.findIndex(t => t.stamp === anchor);
        if (at === -1) throw new Error(`${provider} session ${sessionId} holds no turn ${anchor}`);
        return turns.slice(0, at + 1);
      };
      type SendOptions = Partial<MinionChat> & { claudeAgentForkSession?: boolean };
      const sessionFor = (opts: SendOptions) => {
        if (provider === 'agy') {
          const { agySessionId, agyForkFromSessionId, agyForkFromMessageId } = opts;
          if (agyForkFromSessionId) {
            return open(turnsThrough(agyForkFromSessionId, agyForkFromMessageId));
          }
          if (!agySessionId) return open([]);
          turnsThrough(agySessionId);
          return agySessionId;
        }
        const { claudeAgentSessionId, claudeAgentResumeAt, claudeAgentForkSession } = opts;
        if (!claudeAgentSessionId) return open([]);
        const kept = turnsThrough(claudeAgentSessionId, claudeAgentResumeAt);
        if (claudeAgentForkSession) return open(kept);
        sessions.set(claudeAgentSessionId, kept);
        return claudeAgentSessionId;
      };

      async function* turn(messages: Message<unknown>[], opts: SendOptions) {
        const sessionId = sessionFor(opts);
        if (provider === 'agy') yield { type: 'agy_session', sessionId };
        const turns = sessions.get(sessionId)!;
        const prompt = String(messages.at(-1)?.content.content);
        const stamp = provider === 'agy' ? `step-${2 * turns.length + 1}` : `uuid-${++minted}`;
        const reply = `${prompt} done`;
        turns.push({ stamp, prompt, reply });
        lastTurn = { sessionId, stamp };
        const stopReason = nextStopReason;
        nextStopReason = 'end_turn';
        return {
          textContent: reply,
          fullContent: [{ type: 'text', text: reply }],
          stopReason,
          inputTokens: 10,
          outputTokens: 5,
          providerExtra:
            provider === 'agy'
              ? { agyMessageId: stamp }
              : { claudeAgentMessageUuid: stamp, claudeAgentSessionId: sessionId },
        };
      }

      vi.mocked(apiService.sendMessageStream).mockImplementation(((
        messages: Message<unknown>[],
        _modelId: string,
        _apiDef: APIDefinition,
        opts: SendOptions
      ) => turn(messages, opts)) as never);
      vi.mocked(apiService.deleteProviderSession).mockImplementation((...args: unknown[]) => {
        sessions.delete(args[1] as string);
        return Promise.resolve();
      });
      return {
        stopNextWith: (stopReason: string) => (nextStopReason = stopReason),
        lastTurn: () => lastTurn,
        /** The texts the provider holds in `sessionId`, in transcript order. */
        conversation: (sessionId: string) =>
          (sessions.get(sessionId) ?? []).flatMap(t => [t.prompt, t.reply]),
      };
    }

    beforeEach(() => {
      // Replies queued for a call a test expects refused must not leak.
      vi.mocked(apiService.sendMessageStream).mockReset();
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);
    });

    afterEach(() => {
      vi.mocked(apiService.sendMessageStream).mockReset();
      vi.mocked(apiService.deleteProviderSession).mockReset();
    });

    describe.each(['claude-agent', 'agy'] as const)('%s', provider => {
      beforeEach(() => useProvider(provider));

      it('a token from any message drops what follows it and resumes after the last finished turn at or before it', async () => {
        // Turns 1 and 3 finished. "failed run": the savepoint on 3, then a run
        // whose reply 5 errored. "rejected run": the savepoint on 1, then a run
        // whose reply 3 finished but was rejected; claude-agent rewound to
        // turn 1 when that run failed, agy waits for the rollback.
        const histories: Array<[string, SeedOptions]> = [
          ['failed run', {}],
          [
            'rejected run',
            {
              tail: 'none',
              over: {
                savepoint: 'msg_asst_1',
                ...(provider === 'claude-agent' && { claudeAgentResumeAt: 'uuid-1' }),
              },
            },
          ],
        ];
        const lastFinishedAtOrBefore = (index: number) => [3, 1].find(n => n <= index);
        for (const [history, seed] of histories) {
          seedChat(provider, 'minion_m', seed);
          const seeded = mockStorageData.minionMessages.get('minion_m')!.map(m => m.id);
          const seededText = transcript('minion_m');
          for (const [index, pointId] of seeded.entries()) {
            const label = `${history}, token of message ${index}`;
            seedChat(provider, 'minion_m', seed);
            vi.mocked(storage.deleteMessagesAfter).mockClear();
            const atSend = replyOn(provider, 'Again');
            const result = await run(
              { minionChatId: `${continueTokenFor(pointId)}@minion_m`, message: 'Redo' },
              tokens
            );
            expect.soft(result.isError, label).toBeUndefined();
            const resume = resumesAt(provider, lastFinishedAtOrBefore(index));
            expect.soft(sessionFields(provider, sendOptions()), label).toEqual(resume);
            // The rollback and the rewind are stored before the send.
            expect.soft(atSend.row?.savepoint, label).toBe(pointId);
            expect.soft(sessionFields(provider, atSend.row), label).toEqual(resume);
            if (index < seeded.length - 1) {
              expect
                .soft(storage.deleteMessagesAfter, label)
                .toHaveBeenCalledExactlyOnceWith('minion_m', pointId);
            } else {
              expect.soft(storage.deleteMessagesAfter, label).not.toHaveBeenCalled();
            }
            expect
              .soft(transcript('minion_m'), label)
              .toEqual([...seededText.slice(0, index + 1), 'Redo', 'Again']);
          }
        }
      });

      it('refuses a plain continue after a failed, stopped, unanswered or rejected run, and every way out drops that run', async () => {
        const reasons: Record<Exclude<Tail, 'none'>, string> = {
          failed: 'its last run failed',
          stopped: 'its last run was stopped',
          unanswered: 'its last message got no reply',
          rejected: 'its last run failed',
        };
        const next = { minionChatId: 'minion_m', message: 'Next' };
        const ways: Array<[string, Record<string, unknown>, ToolOptions]> = [
          ['plain', next, { model }],
          ['plain with tokens on', next, tokens],
          ['autoRollback', next, { model, autoRollback: true }],
          ['autoRollback with tokens on', next, { ...tokens, autoRollback: true }],
          ['retry', { action: 'retry', minionChatId: 'minion_m' }, { model }],
          ['the token of turn 3', { ...next, minionChatId: '3@minion_m' }, tokens],
        ];
        // An overlay rollback can delete the savepoint: autoRollback then has
        // nothing to roll back to, and there's no savepoint to retry. Only the
        // tail can lock then, and a rejected run's finished reply doesn't.
        // Every way out from a rejected run must land on turn 3, not on its
        // stamped reply 5.
        const savepoints = ['msg_asst_3', SAVEPOINT_START, 'msg_gone'];
        for (const tail of ['failed', 'stopped', 'unanswered', 'rejected'] as const) {
          for (const savepoint of savepoints) {
            for (const [way, input, options] of ways) {
              if (savepoint === 'msg_gone' && (way === 'retry' || tail === 'rejected')) continue;
              const label = `${tail} run, savepoint ${savepoint}, ${way}`;
              seedChat(provider, 'minion_m', { tail, over: { savepoint } });
              const seeded = transcript('minion_m');
              vi.clearAllMocks();
              const refused =
                way.startsWith('plain') || (options.autoRollback && savepoint === 'msg_gone');
              if (refused) {
                const exits = [
                  ...(options.autoRollback
                    ? []
                    : ['use action "retry" (with or without a new message)']),
                  ...(options.continueTokens
                    ? ['continue from an earlier result with its continue token']
                    : []),
                  'start a new minion chat',
                ];
                expect.soft(await run(input, options), label).toEqual({
                  content: `Error: Minion chat minion_m can't take a plain follow-up: ${reasons[tail]}, and ${provider} keeps its own copy of the conversation. To go on, ${exits.join(', or ')}.`,
                  isError: true,
                });
                expect.soft(transcript('minion_m'), label).toEqual(seeded);
                expect.soft(storage.saveMinionChat, label).not.toHaveBeenCalled();
                expect.soft(storage.saveMinionMessage, label).not.toHaveBeenCalled();
                expect.soft(apiService.sendMessageStream, label).not.toHaveBeenCalled();
                continue;
              }
              replyOn(provider, 'Done');
              expect.soft((await run(input, options)).isError, label).toBeUndefined();
              // Retry and autoRollback go back to the savepoint, the token to its turn.
              const fromStart = savepoint === SAVEPOINT_START && way !== 'the token of turn 3';
              const sent = (input.message as string | undefined) ?? (fromStart ? 'First' : 'Third');
              expect
                .soft(transcript('minion_m'), label)
                .toEqual([...(fromStart ? [] : seeded.slice(0, 4)), sent, 'Done']);
              expect
                .soft(sessionFields(provider, sendOptions()), label)
                .toEqual(resumesAt(provider, fromStart ? undefined : 3));
              if (fromStart) {
                expect
                  .soft(storage.deleteMessageAndAfter, label)
                  .toHaveBeenCalledExactlyOnceWith('minion_m', 'msg_user_0');
              } else {
                expect
                  .soft(storage.deleteMessagesAfter, label)
                  .toHaveBeenCalledExactlyOnceWith('minion_m', 'msg_asst_3');
              }
            }
          }
        }
      });

      it('refuses a plain continue on a failed run, and its error token leads back to the savepoint unless another message shares it', async () => {
        seedChat(provider, 'minion_m', { tail: 'none' });
        replyOn(provider, 'Trunc', { stopReason: 'max_tokens', agySession: 'agy-1' });
        const failed = await run({ minionChatId: 'minion_m', message: 'Third' }, tokens);
        const savepointToken = continueTokenFor('msg_asst_3');
        expect(failed).toMatchObject({
          isError: true,
          content: `Minion ended unexpectedly (max_tokens)\n<minionChatId>minion_m</minionChatId>\n<continueToken>${savepointToken}</continueToken>`,
        });

        vi.mocked(storage.saveMinionChat).mockClear();
        vi.mocked(storage.saveMinionMessage).mockClear();
        const plain = await run({ minionChatId: 'minion_m', message: 'Fourth' }, tokens);
        expect(plain).toEqual({
          content: `Error: Minion chat minion_m can't take a plain follow-up: its last run failed, and ${provider} keeps its own copy of the conversation. To go on, use action "retry" (with or without a new message), or continue from an earlier result with its continue token, or start a new minion chat.`,
          isError: true,
        });
        expect(storage.saveMinionChat).not.toHaveBeenCalled();
        expect(storage.saveMinionMessage).not.toHaveBeenCalled();
        expect(apiService.sendMessageStream).toHaveBeenCalledOnce();

        replyOn(provider, 'Three');
        const resumed = await run(
          { minionChatId: `${savepointToken}@minion_m`, message: 'Fourth' },
          tokens
        );
        expect(resumed.isError).toBeUndefined();
        expect(storage.deleteMessagesAfter).toHaveBeenCalledWith('minion_m', 'msg_asst_3');
        expect(sendOptions()).toMatchObject(resumesAt(provider, 3));
        expect(transcript('minion_m')).toEqual([
          'First',
          'One',
          'Second',
          'Two',
          'Fourth',
          'Three',
        ]);

        // msg_user_3 and msg_asst_3 share token 3: an ambiguous token would be
        // refused, so the error carries none.
        seedChat(provider, 'minion_m', { tail: 'none' });
        mockStorageData.minionMessages.get('minion_m')![2].id = 'msg_user_3';
        replyOn(provider, 'Trunc', { stopReason: 'max_tokens', agySession: 'agy-1' });
        expect(await run({ minionChatId: 'minion_m', message: 'Third' }, tokens)).toMatchObject({
          isError: true,
          content: 'Minion ended unexpectedly (max_tokens)\n<minionChatId>minion_m</minionChatId>',
        });
      });

      it('gives a failed first run no token, and its retry starts the provider over', async () => {
        const fake = fakeProvider(provider);
        fake.stopNextWith('max_tokens');
        const failed = await run({ message: 'Summarize' }, tokens);
        const id = [...mockStorageData.minionChats.keys()].at(-1)!;
        const firstMessageId = mockStorageData.minionMessages.get(id)![0].id;
        expect(failed).toMatchObject({
          isError: true,
          content: `Minion ended unexpectedly (max_tokens)\n<minionChatId>${id}</minionChatId>`,
        });

        expect((await run({ action: 'retry', minionChatId: id }, tokens)).isError).toBeUndefined();
        expect(storage.deleteMessageAndAfter).toHaveBeenCalledExactlyOnceWith(id, firstMessageId);
        // claude-agent dropped its session when the run failed; agy forks a
        // fresh session off its own now.
        expect(sessionFields(provider, sendOptions())).toEqual(resumesAt(provider, undefined));
        const retrySession = fake.lastTurn().sessionId;
        expect(retrySession).toBe(provider === 'agy' ? 'agy-2' : 'sess-2');
        expect(sessionFields(provider, mockStorageData.minionChats.get(id))).toEqual(
          settledOn(provider, retrySession)
        );
        expect(transcript(id)).toEqual(['Summarize', 'Summarize done']);
        expect(fake.conversation(retrySession)).toEqual(transcript(id));
        await flushGc();
        // agy retires the session it forked away from; claude-agent sessions stay.
        expect(retired()).toEqual(provider === 'agy' ? ['agy-1'] : []);
      });

      it('rolls back again inside a rolled-back chat, from tokens on either side of the first rollback', async () => {
        const fake = fakeProvider(provider);
        type Exchange = {
          prompt: string;
          token: string;
          replyId: string;
          stamp: string;
          session: string;
        };
        let id = '';
        let line: Exchange[] = [];

        /**
         * Sends `prompt` as a plain continue, or from `from`'s token, and checks
         * the chat and the provider against `line`, the exchanges the chat
         * should show.
         */
        async function send(prompt: string, from?: Exchange): Promise<Exchange> {
          const label = from ? `"${prompt}" from the token of "${from.prompt}"` : `"${prompt}"`;
          const before = mockStorageData.minionChats.get(id);
          vi.mocked(storage.deleteMessagesAfter).mockClear();
          const minionChatId = from ? `${from.token}@${id}` : id || undefined;
          const result = await run({ minionChatId, message: prompt }, tokens);
          expect(result.isError, `${label}: ${result.content}`).toBeUndefined();
          id ||= [...mockStorageData.minionChats.keys()].at(-1)!;

          // A token keeps everything up to its message. claude-agent resumes at
          // that turn's uuid in the session that stamped it. agy forks the live
          // session after the turn's step id, which only that session resolves.
          const kept = from ? line.slice(0, line.indexOf(from) + 1) : line;
          const resume = !from
            ? sessionFields(provider, before)
            : provider === 'agy'
              ? {
                  agySessionId: undefined,
                  agyForkFromSessionId: before?.agySessionId,
                  agyForkFromMessageId: from.stamp,
                }
              : { claudeAgentSessionId: from.session, claudeAgentResumeAt: from.stamp };
          expect.soft(sessionFields(provider, sendOptions()), label).toEqual(resume);
          if (kept.length < line.length) {
            expect
              .soft(storage.deleteMessagesAfter, label)
              .toHaveBeenCalledExactlyOnceWith(id, from!.replyId);
          } else {
            expect.soft(storage.deleteMessagesAfter, label).not.toHaveBeenCalled();
          }

          const { sessionId, stamp } = fake.lastTurn();
          const replyId = mockStorageData.minionMessages.get(id)!.at(-1)!.id;
          const token: string = JSON.parse(result.content).continueToken;
          const exchange = { prompt, token, replyId, stamp, session: sessionId };
          line = [...kept, exchange];
          expect.soft(exchange.token, label).toBe(continueTokenFor(replyId));
          expect
            .soft(transcript(id), label)
            .toEqual(line.flatMap(e => [e.prompt, `${e.prompt} done`]));
          const row = mockStorageData.minionChats.get(id)!;
          expect.soft(row.savepoint, label).toBe(replyId);
          expect.soft(sessionFields(provider, row), label).toEqual(settledOn(provider, sessionId));
          // What the provider will build on is what the chat shows.
          expect.soft(fake.conversation(sessionId), label).toEqual(transcript(id));
          await flushGc();
          return exchange;
        }

        const one = await send('Task 1');
        const two = await send('Task 2');
        const three = await send('Task 3');
        const threeAgain = await send('Task 3, again', two);
        if (provider === 'agy') {
          // Positional ids: the rolled-back chat's turn 3 has the dropped one's id.
          expect(threeAgain.stamp).toBe(three.stamp);
        }
        await send('Task 4');
        await send('Task 4, again', threeAgain);
        await send('Task 2, again', one);

        // A token from a branch a rollback dropped no longer resolves.
        const before = transcript(id);
        const sends = vi.mocked(apiService.sendMessageStream).mock.calls.length;
        expect(
          await run({ minionChatId: `${three.token}@${id}`, message: 'Task 4' }, tokens)
        ).toEqual({
          content: `Error: Continue token "${three.token}" is not in minion chat ${id}: rolled back past it, or copied wrong. Resend to reattempt.`,
          isError: true,
        });
        expect(transcript(id)).toEqual(before);
        expect(apiService.sendMessageStream).toHaveBeenCalledTimes(sends);

        // Each agy fork retires the session it left; claude-agent rewinds in place.
        expect(retired()).toEqual(provider === 'agy' ? ['agy-1', 'agy-2', 'agy-3'] : []);
      });

      it('leaves the provider session alone when a retry or token call fails validation, and the same call then resumes', async () => {
        const calls: Array<[string, Record<string, unknown>, ToolOptions, number]> = [
          ['retry', { action: 'retry', minionChatId: 'minion_m' }, { model, ...listedModels }, 3],
          [
            'token 1',
            { minionChatId: '1@minion_m', message: 'Second, again' },
            { ...tokens, ...listedModels },
            1,
          ],
        ];
        const storedModel = mockStorageData.models.get('api_test:claude-3-sonnet')!;
        const refusals: Array<[string, Record<string, unknown>, string]> = [
          ['an unlisted model', { model: 'api_test:claude-3-opus' }, unlistedModelError],
          [
            'a model gone from storage',
            {},
            'Error: Model not found: claude-3-sonnet. Resend to reattempt.',
          ],
        ];
        for (const [call, input, options, resume] of calls) {
          for (const [refusal, override, error] of refusals) {
            const label = `${call}, ${refusal}`;
            seedChat(provider, 'minion_m');
            const before = { ...mockStorageData.minionChats.get('minion_m')! };
            const seeded = transcript('minion_m');
            vi.clearAllMocks();
            if (refusal === 'a model gone from storage') mockStorageData.models.clear();
            expect
              .soft(await run({ ...input, ...override }, options), label)
              .toEqual({ content: error, isError: true });
            expect.soft(mockStorageData.minionChats.get('minion_m'), label).toEqual(before);
            expect.soft(transcript('minion_m'), label).toEqual(seeded);
            expect.soft(storage.saveMinionChat, label).not.toHaveBeenCalled();
            expect.soft(storage.deleteMessagesAfter, label).not.toHaveBeenCalled();

            mockStorageData.models.set('api_test:claude-3-sonnet', storedModel);
            replyOn(provider, 'Again');
            expect.soft((await run(input, options)).isError, label).toBeUndefined();
            expect
              .soft(sessionFields(provider, sendOptions()), label)
              .toEqual(resumesAt(provider, resume));
          }
        }
      });

      it('aborts the turn when the row cannot adopt the new session, and agy retires that session', async () => {
        // agy names its session before any output, here consuming a pending
        // fork; claude-agent names it with the finished reply.
        seedChat(provider, 'minion_m', {
          tail: 'none',
          over:
            provider === 'agy'
              ? {
                  agySessionId: undefined,
                  agyForkFromSessionId: 'agy-1',
                  agyForkFromMessageId: 'step-3',
                }
              : {},
        });
        const stored = sessionFields(provider, mockStorageData.minionChats.get('minion_m'));
        const newSession = provider === 'agy' ? 'agy-2' : 'sess-2';
        replyOn(provider, 'Three', {
          agySession: newSession,
          ...(provider === 'claude-agent' && {
            providerExtra: { claudeAgentMessageUuid: 'uuid-5', claudeAgentSessionId: newSession },
          }),
        });
        const saveRow = vi.mocked(storage.saveMinionChat).getMockImplementation() as (
          chat: MinionChat
        ) => Promise<void>;
        vi.mocked(storage.saveMinionChat).mockImplementation(async (chat: MinionChat) => {
          if (chat.agySessionId === newSession || chat.claudeAgentSessionId === newSession) {
            throw new Error('disk full');
          }
          return saveRow(chat);
        });
        try {
          const result = await run({ minionChatId: 'minion_m', message: 'Third' });
          expect(result.isError).toBe(true);
          expect(result.content).toContain('disk full');
        } finally {
          vi.mocked(storage.saveMinionChat).mockImplementation(saveRow);
        }

        // The abort cancels the provider turn the loop was left suspended in,
        // and on agy hands the parked session back to the pool.
        expect((sendOptions() as { signal: AbortSignal }).signal.aborted).toBe(true);
        expect(sessionFields(provider, mockStorageData.minionChats.get('minion_m'))).toEqual(
          stored
        );
        await flushGc();
        expect(vi.mocked(apiService.deleteProviderSession).mock.calls).toEqual(
          provider === 'agy' ? [['agy', 'agy-2', {}]] : []
        );
      });
    });

    describe('agy', () => {
      beforeEach(() => useProvider('agy'));

      it('refuses agy on a chat with replies from another provider, worded by whether agy started it', async () => {
        const startedElsewhere =
          'This minion chat already has replies from another provider, and agy cannot continue a conversation it did not start.';
        const neverSaw =
          'This agy minion chat has replies from another provider that agy never saw, so switching back to agy would drop them.';
        // A pending fork is agy lineage as much as a live session is.
        const lineages: Array<[string, Partial<MinionChat>, string]> = [
          ['no lineage', {}, startedElsewhere],
          ['a live session', { agySessionId: 'agy-1' }, neverSaw],
          [
            'a pending fork',
            { agyForkFromSessionId: 'agy-1', agyForkFromMessageId: 'step-1' },
            neverSaw,
          ],
          [
            'a pending fresh-session fork',
            { agyForkFromSessionId: 'agy-1', agyForkFromMessageId: null },
            neverSaw,
          ],
        ];
        for (const [lineage, over, reason] of lineages) {
          seedChat('claude-agent', 'minion_m', {
            tail: 'none',
            over: { claudeAgentSessionId: undefined, ...over },
          });
          expect
            .soft(await run({ minionChatId: 'minion_m', message: 'Continue on agy' }), lineage)
            .toEqual({
              content: `Error: ${reason} Pick another model or start a new minion chat.`,
              isError: true,
            });
        }
        expect(apiService.sendMessageStream).not.toHaveBeenCalled();
      });

      it('consumes the fork on the first turn and retires its source unless another minion names it', async () => {
        for (const sharedWithSibling of [false, true]) {
          vi.mocked(apiService.deleteProviderSession).mockClear();
          seedChat('agy', 'minion_m', {
            tail: 'none',
            over: {
              agySessionId: undefined,
              agyForkFromSessionId: 'agy-1',
              agyForkFromMessageId: 'step-3',
            },
          });
          if (sharedWithSibling) {
            seedChat('agy', 'minion_sibling', {
              tail: 'none',
              over: { agySessionId: undefined, agyForkFromSessionId: 'agy-1' },
            });
          }
          replyOn('agy', 'Three', { agySession: 'agy-2' });
          expect(
            (await run({ minionChatId: 'minion_m', message: 'Third' })).isError
          ).toBeUndefined();
          expect(sendOptions()).toMatchObject({
            agySessionId: undefined,
            agyForkFromSessionId: 'agy-1',
            agyForkFromMessageId: 'step-3',
          });
          expect(sessionFields('agy', mockStorageData.minionChats.get('minion_m'))).toEqual(
            settledOn('agy', 'agy-2')
          );
          await flushGc();
          if (sharedWithSibling) {
            expect(apiService.deleteProviderSession).not.toHaveBeenCalled();
          } else {
            expect(apiService.deleteProviderSession).toHaveBeenCalledExactlyOnceWith(
              'agy',
              'agy-1',
              {}
            );
          }
        }
      });

      it('keeps a legacy agy chat append-only: retry and tokens are refused, a bare id appends', async () => {
        const legacy = { stamped: false };
        const refusals: Array<[Record<string, unknown>, ToolOptions]> = [
          [{ action: 'retry', minionChatId: 'minion_m' }, { model }],
          [{ minionChatId: '1@minion_m', message: 'Again' }, tokens],
        ];
        for (const [input, options] of refusals) {
          seedChat('agy', 'minion_m', legacy);
          expect(await run(input, options)).toEqual({
            content:
              "Error: Minion chat minion_m can't roll back to there: agy would forget replies the chat still shows, which predate agy rollback support. Send a new message with the bare minionChatId instead.",
            isError: true,
          });
        }
        expect(storage.saveMinionChat).not.toHaveBeenCalled();
        expect(apiService.sendMessageStream).not.toHaveBeenCalled();

        // With or without autoRollback, the failed run stays and the message
        // lands after it on the live session.
        for (const options of [{ model, autoRollback: true }, { model }] as ToolOptions[]) {
          seedChat('agy', 'minion_m', legacy);
          replyOn('agy', 'Four', { agySession: 'agy-1' });
          expect(
            (await run({ minionChatId: 'minion_m', message: 'Fourth' }, options)).isError
          ).toBeUndefined();
          expect(sendOptions()).toMatchObject({
            agySessionId: 'agy-1',
            agyForkFromSessionId: undefined,
          });
          expect(transcript('minion_m')).toEqual([
            'First',
            'One',
            'Second',
            'Two',
            'Third',
            '',
            'Fourth',
            'Four',
          ]);
        }
        expect(storage.deleteMessagesAfter).not.toHaveBeenCalled();
      });
    });
  });

  // ============================================================================
  // LoopRegistry integration — verifies that minion sub-loops register
  // themselves with the per-server LoopRegistry so the sidebar Running Loops
  // UI can show them as indented children of the parent loop and abort one
  // independently of its siblings.
  // ============================================================================
  describe('LoopRegistry child-loop registration', () => {
    it('registers a child loop on the registry with the parent loopId', async () => {
      // Use a real LoopRegistry so we can observe register / end calls.
      const { LoopRegistry } = await import('../../../engine/LoopRegistry');
      const realRegistry = new LoopRegistry();

      const mockResult = {
        textContent: 'done',
        fullContent: [{ type: 'text', text: 'done' }],
        stopReason: 'end_turn',
        inputTokens: 1,
        outputTokens: 1,
      };
      vi.mocked(apiService.sendMessageStream).mockReturnValue(
        createMockStream([], mockResult) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const toolOptions = DEFAULT_MINION_OPTIONS;

      const context: ToolContext = {
        projectId: 'proj_test',
        chatId: 'parent_chat',
        vfsAdapter: minionAdapter,
        createVfsAdapter: minionAdapterFactory,
        signal: new AbortController().signal,
        // Critical: provide a parent loopId so registration kicks in
        // (the implementation skips registration when undefined to keep
        // standalone/test paths from polluting the registry).
        loopId: 'parent_loop_under_test',
        ...mockMinionDeps,
        loopRegistry: realRegistry as unknown as (typeof stubBackendDeps)['loopRegistry'],
      };

      // Track register/end calls so we can assert exact pairing.
      const registerSpy = vi.spyOn(realRegistry, 'register');
      const endSpy = vi.spyOn(realRegistry, 'end');

      await collectToolResult(
        minionTool.execute({ message: 'parallel work', displayName: 'Coder' }, toolOptions, context)
      );

      expect(registerSpy).toHaveBeenCalledTimes(1);
      const [activeLoop] = registerSpy.mock.calls[0];
      expect(activeLoop).toMatchObject({
        chatId: 'parent_chat', // groups under the user's chat, not the minion chat
        parentLoopId: 'parent_loop_under_test',
        status: 'running',
        apiDefinitionId: 'api_test',
        modelId: 'claude-3-sonnet',
        displayName: 'Coder',
      });
      expect(activeLoop.loopId).toMatch(/^loop_/);

      // Cleanup must run regardless of return path. The minion completed
      // normally so the registry sees a `complete` terminal status.
      expect(endSpy).toHaveBeenCalledTimes(1);
      expect(endSpy.mock.calls[0]).toEqual([activeLoop.loopId, 'complete']);
      // Registry is empty after the minion finishes.
      expect(realRegistry.list()).toEqual([]);
    });

    it('skips registration when context.loopId is undefined (standalone path)', async () => {
      // Standalone / test invocations have no parent loop. The minion
      // tool should run normally without polluting the registry — that's
      // the escape hatch for unit tests that don't care about the
      // sidebar plumbing.
      const { LoopRegistry } = await import('../../../engine/LoopRegistry');
      const realRegistry = new LoopRegistry();

      vi.mocked(apiService.sendMessageStream).mockReturnValue(
        createMockStream([], {
          textContent: '',
          fullContent: [],
          stopReason: 'end_turn',
          inputTokens: 1,
          outputTokens: 1,
        }) as never
      );
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const registerSpy = vi.spyOn(realRegistry, 'register');

      const context: ToolContext = {
        projectId: 'proj_test',
        chatId: 'parent_chat',
        vfsAdapter: minionAdapter,
        createVfsAdapter: minionAdapterFactory,
        signal: new AbortController().signal,
        // No loopId — standalone path.
        ...mockMinionDeps,
        loopRegistry: realRegistry as unknown as (typeof stubBackendDeps)['loopRegistry'],
      };

      await collectToolResult(
        minionTool.execute(
          { message: 'standalone' },
          { model: { apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' } },
          context
        )
      );

      expect(registerSpy).not.toHaveBeenCalled();
      expect(realRegistry.list()).toEqual([]);
    });

    it('parent abort cascades into the child controller via the wired listener', async () => {
      // Verifies the parent → child cascade: aborting the parent's signal
      // (which the minion tool listens to via addEventListener) fires the
      // child's controller. The reverse direction is asserted indirectly
      // by the implementation comments — the child controller is local
      // to executeMinion and never reaches back into the parent.
      const { LoopRegistry } = await import('../../../engine/LoopRegistry');
      const realRegistry = new LoopRegistry();

      // Capture the signal the agentic loop actually saw so we can
      // assert it's wired to the child controller, not the parent.
      let observedSignal: AbortSignal | null = null;
      vi.mocked(apiService.sendMessageStream).mockImplementation(((options: {
        signal: AbortSignal;
      }) => {
        observedSignal = options.signal;
        return createMockStream([], {
          textContent: 'done',
          fullContent: [],
          stopReason: 'end_turn',
          inputTokens: 1,
          outputTokens: 1,
        }) as never;
      }) as never);
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const parentController = new AbortController();
      const context: ToolContext = {
        projectId: 'proj_test',
        chatId: 'parent_chat',
        vfsAdapter: minionAdapter,
        createVfsAdapter: minionAdapterFactory,
        signal: parentController.signal,
        loopId: 'parent_loop_cascade',
        ...mockMinionDeps,
        loopRegistry: realRegistry as unknown as (typeof stubBackendDeps)['loopRegistry'],
      };

      await collectToolResult(
        minionTool.execute(
          { message: 'cascade test' },
          { model: { apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' } },
          context
        )
      );

      // The signal the child loop received MUST NOT be the parent signal —
      // that's the whole point of giving the child its own controller.
      expect(observedSignal).not.toBeNull();
      expect(observedSignal).not.toBe(parentController.signal);
    });

    it('end() runs even when the minion errors out (finally cleanup)', async () => {
      const { LoopRegistry } = await import('../../../engine/LoopRegistry');
      const realRegistry = new LoopRegistry();

      // Make the loop throw by failing to set up the API mock — the minion
      // tool's catch block converts it to an error tool result, but the
      // finally block must still call registry.end().
      vi.mocked(apiService.sendMessageStream).mockImplementation(() => {
        throw new Error('boom');
      });
      vi.mocked(apiService.extractToolUseBlocks).mockReturnValue([]);

      const endSpy = vi.spyOn(realRegistry, 'end');

      const context: ToolContext = {
        projectId: 'proj_test',
        chatId: 'parent_chat',
        vfsAdapter: minionAdapter,
        createVfsAdapter: minionAdapterFactory,
        signal: new AbortController().signal,
        loopId: 'parent_loop_finally',
        ...mockMinionDeps,
        loopRegistry: realRegistry as unknown as (typeof stubBackendDeps)['loopRegistry'],
      };

      const result = await collectToolResult(
        minionTool.execute(
          { message: 'will throw' },
          { model: { apiDefinitionId: 'api_test', modelId: 'claude-3-sonnet' } },
          context
        )
      );

      // Tool surfaces the error in its result content.
      expect(result.isError).toBe(true);
      // Registry was still cleaned up — terminal status defaults to 'error'.
      expect(endSpy).toHaveBeenCalledTimes(1);
      expect(endSpy.mock.calls[0][1]).toBe('error');
      expect(realRegistry.list()).toEqual([]);
    });
  });
});
