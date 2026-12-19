/**
 * ChatRunner with the agentic loop scripted by the test.
 *
 * `runAgenticLoop` is replaced by a generator each test scripts, so these
 * tests cover the runner's side: registry register/end, message persistence,
 * event shape, the incomplete-tail lock, the managed-loop follow-up guard and
 * its provider rewinds, and session bookkeeping when a provider reports a
 * session. `agenticLoopGenerator.test.ts` covers the loop itself.
 *
 * The event-adaptation tests run on a vi.fn storage stub; the guard and the
 * session bookkeeping run on a real UnifiedStorage over an in-memory adapter
 * and check the stored rows and messages.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { ChatRunner } from '../ChatRunner';
import { LoopRegistry } from '../LoopRegistry';
import { buildAgenticLoopOptionsForContext } from '../buildLoopOptions';
import type { BackendDeps } from '../backendDeps';
import type { APIService } from '../../services/api/apiService';
import type { EncryptionCore } from '../../services/encryption/encryptionCore';
import type { VfsService } from '../../services/vfs/vfsService';
import { UnifiedStorage } from '../../services/storage/unifiedStorage';
import type {
  QueryFilters,
  RecordMetadata,
  StorageAdapter,
} from '../../services/storage/StorageAdapter';
import type { ClientSideToolRegistry } from '../../services/tools/clientSideTools';
import type {
  AgenticLoopEvent,
  AgenticLoopResult,
} from '../../services/agentic/agenticLoopGenerator';
import type {
  APIDefinition,
  CarriedInjection,
  Chat,
  Message,
  MinionChat,
  Model,
  Project,
} from '../../protocol/types';
import type { LoopEvent, RunLoopParams } from '../../protocol/protocol';

// The runner only sees `runAgenticLoop` as an opaque generator, so each test
// scripts the events and result it yields.
const runAgenticLoopMock = vi.fn();
vi.mock('../../services/agentic/agenticLoopGenerator', async () => {
  const real = await vi.importActual<typeof import('../../services/agentic/agenticLoopGenerator')>(
    '../../services/agentic/agenticLoopGenerator'
  );
  return {
    ...real,
    runAgenticLoop: (...args: unknown[]) => runAgenticLoopMock(...args),
  };
});

// Options are forwarded to the scripted loop unread, so skip tool prompts /
// VFS / encryption. The chat the runner hands over (`ctx.chat`) is what the
// guard tests read: the row the provider request would be built from.
vi.mock('../buildLoopOptions', async () => {
  const real = await vi.importActual<typeof import('../buildLoopOptions')>('../buildLoopOptions');
  return {
    ...real,
    buildAgenticLoopOptionsForContext: vi.fn(async (deps, _ctx, signal, loopId, parentLoopId) => ({
      apiDef: { id: 'api_1' },
      model: { id: 'm1', name: 'M1', apiType: 'chatgpt' },
      projectId: 'p1',
      chatId: 'c1',
      maxTokens: 1024,
      webSearchEnabled: false,
      enabledTools: [],
      toolOptions: {},
      disableStream: false,
      enableReasoning: false,
      reasoningBudgetTokens: 0,
      signal,
      loopId,
      parentLoopId,
      preFillResponse: '',
      deps,
    })),
  };
});

// Stored user messages carry the typed text unchanged.
vi.mock('../messageMetadata', () => ({
  generateMessageWithMetadata: (text: string) => text,
}));

const mkProject = (id: string): Project => ({
  id,
  name: `proj-${id}`,
  icon: '📁',
  createdAt: new Date(),
  lastUsedAt: new Date(),
  apiDefinitionId: 'api_1',
  modelId: 'm1',
  systemPrompt: '',
  preFillResponse: '',
  webSearchEnabled: false,
  temperature: 1,
  maxOutputTokens: 1024,
  enableReasoning: false,
  reasoningBudgetTokens: 0,
});

const mkChat = (id: string, projectId: string): Chat => ({
  id,
  projectId,
  name: `chat-${id}`,
  createdAt: new Date(),
  lastModifiedAt: new Date(),
  apiDefinitionId: 'api_1',
  modelId: 'm1',
});

const mkAPIDef = (id: string): APIDefinition => ({
  id,
  name: `api-${id}`,
  apiType: 'chatgpt',
  apiKey: 'sk-test',
  baseUrl: 'https://example.test',
  isLocal: false,
  createdAt: new Date(),
  updatedAt: new Date(),
});

const mkModel = (id: string): Model => ({
  id,
  name: `Model ${id}`,
  apiType: 'chatgpt',
});

const mkAssistantMessage = (id: string, text: string, incomplete?: boolean): Message<unknown> => ({
  id,
  role: 'assistant',
  content: { type: 'text', content: text },
  timestamp: new Date(),
  ...(incomplete ? { incomplete: true } : {}),
});

const NO_TOKENS = {
  inputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  webSearchCount: 0,
  cost: 0,
  costUnreliable: false,
};

function completeResult(messages: Message<unknown>[] = []): AgenticLoopResult {
  return { status: 'complete', messages, tokens: NO_TOKENS };
}

function makeStorageStub(): UnifiedStorage {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const stub: any = {
    initialize: vi.fn(async () => {}),
    getChat: vi.fn(async () => null),
    getProject: vi.fn(async () => null),
    getAPIDefinition: vi.fn(async () => null),
    getModel: vi.fn(async () => undefined),
    getMessages: vi.fn(async () => []),
    saveMessage: vi.fn(async () => {}),
    saveAttachment: vi.fn(async () => {}),
    saveChat: vi.fn(async () => {}),
    saveProject: vi.fn(async () => {}),
    deleteMessageAndAfter: vi.fn(async () => {}),
  };
  // patchChat/patchProject merge `fields` onto the mocked getChat/getProject
  // result so the runner's `currentChat = patch(...)` chain behaves like real
  // storage without a full UnifiedStorage instance.
  stub.patchChat = vi.fn(
    async (
      chatId: string,
      fields: Partial<Chat>,
      opts?: { touch?: boolean; unset?: (keyof Chat)[] }
    ) => {
      const base = (await stub.getChat(chatId)) ?? mkChat(chatId, 'p1');
      const merged: Record<string, unknown> = { ...base, ...fields };
      for (const key of opts?.unset ?? []) delete merged[key as string];
      if (opts?.touch) merged.lastModifiedAt = new Date();
      return merged;
    }
  );
  stub.patchProject = vi.fn(
    async (projectId: string, fields: Partial<Project>, opts?: { touch?: boolean }) => {
      const base = (await stub.getProject(projectId)) ?? mkProject(projectId);
      const merged: Record<string, unknown> = { ...base, ...fields };
      if (opts?.touch) merged.lastUsedAt = new Date();
      return merged;
    }
  );
  return stub as unknown as UnifiedStorage;
}

/**
 * The backend bundle. Only `storage`, `loopRegistry` and
 * `apiService.deleteProviderSession` (agy session retirement) are exercised;
 * the rest go to the stubbed options builder unread.
 */
function makeBackendDepsStub(storage: UnifiedStorage, loopRegistry: LoopRegistry): BackendDeps {
  return {
    storage,
    encryption: {} as unknown as EncryptionCore,
    vfsService: {} as unknown as VfsService,
    apiService: { deleteProviderSession: vi.fn(async () => {}) } as unknown as APIService,
    toolRegistry: {} as unknown as ClientSideToolRegistry,
    loopRegistry,
  };
}

const mkUserMessage = (id: string, text: string): Message<unknown> => ({
  id,
  role: 'user',
  content: { type: 'text', content: text },
  timestamp: new Date(),
});

/** A scripted `runAgenticLoop`: yields `events`, then returns `finalResult`. */
function fakeLoopGen(
  events: AgenticLoopEvent[],
  finalResult: AgenticLoopResult
): AsyncGenerator<AgenticLoopEvent, AgenticLoopResult, void> {
  async function* gen() {
    for (const ev of events) {
      yield ev;
    }
    return finalResult;
  }
  return gen();
}

describe('ChatRunner', () => {
  let storage: UnifiedStorage;
  let deps: BackendDeps;
  let registry: LoopRegistry;
  let runner: ChatRunner;

  beforeEach(() => {
    storage = makeStorageStub();
    registry = new LoopRegistry();
    deps = makeBackendDepsStub(storage, registry);
    runner = new ChatRunner(deps, registry);
    runAgenticLoopMock.mockReset();
  });

  describe('happy path', () => {
    beforeEach(() => {
      vi.mocked(storage.getChat).mockResolvedValue(mkChat('c1', 'p1'));
      vi.mocked(storage.getProject).mockResolvedValue(mkProject('p1'));
      vi.mocked(storage.getAPIDefinition).mockResolvedValue(mkAPIDef('api_1'));
      vi.mocked(storage.getModel).mockResolvedValue(mkModel('m1'));
      vi.mocked(storage.getMessages).mockResolvedValue([]);
    });

    it('yields loop_started, adapts stream events, and reports chat + project updates', async () => {
      const assistantMsg = mkAssistantMessage('msg_a1', 'hello world');
      runAgenticLoopMock.mockImplementation(() =>
        fakeLoopGen(
          [
            { type: 'streaming_start' },
            { type: 'first_chunk' },
            {
              type: 'streaming_delta',
              ops: [{ op: 'add', g: 0, category: 'text', block: { type: 'text', text: 'hi' } }],
            },
            { type: 'message_created', message: assistantMsg },
            { type: 'streaming_end' },
          ],
          {
            ...completeResult([assistantMsg]),
            tokens: { ...NO_TOKENS, inputTokens: 10, outputTokens: 5, cost: 0.001 },
          }
        )
      );

      const events: LoopEvent[] = [];
      const ctrl = new AbortController();
      const gen = runner.run({ chatId: 'c1', mode: 'send', content: 'hi' }, ctrl, 'loop_test_1');
      for await (const ev of gen) {
        events.push(ev);
      }

      // First event should be loop_started carrying the loopId.
      expect(events[0]).toEqual({
        type: 'loop_started',
        loopId: 'loop_test_1',
        parentLoopId: undefined,
      });

      const types = events.map(e => e.type);
      expect(types).toContain('streaming_start');
      expect(types).toContain('first_chunk');
      expect(types).toContain('message_created');

      // The iteration's streaming_start becomes a reset op; the loop's deltas
      // pass through unchanged, after it.
      const deltas = events.filter(e => e.type === 'streaming_delta');
      expect(deltas).toEqual([
        { type: 'streaming_delta', ops: [{ op: 'reset' }] },
        {
          type: 'streaming_delta',
          ops: [{ op: 'add', g: 0, category: 'text', block: { type: 'text', text: 'hi' } }],
        },
      ]);
      // The run-level streaming_start precedes the reset.
      expect(types.indexOf('streaming_start')).toBeLessThan(types.indexOf('streaming_delta'));
      expect(types.filter(t => t === 'streaming_start')).toHaveLength(1);
      expect(types).toContain('streaming_end');
      expect(types).toContain('chat_updated');
      expect(types).toContain('project_updated');

      // Assistant message persisted via storage.saveMessage.
      expect(storage.saveMessage).toHaveBeenCalledWith(
        'c1',
        expect.objectContaining({ id: 'msg_a1' })
      );

      // The user message we synthesized should also have been persisted.
      expect(storage.saveMessage).toHaveBeenCalledWith(
        'c1',
        expect.objectContaining({ role: 'user' })
      );

      // Project lastUsedAt bumped via a surgical patch (touch), not a
      // whole-object save.
      expect(storage.patchProject).toHaveBeenCalledWith('p1', {}, { touch: true });

      // Registry should be empty after the loop ends.
      expect(registry.list()).toEqual([]);
    });

    it('registers the loop with LoopRegistry while running', async () => {
      let registryDuringRun: ReturnType<typeof registry.list> | undefined;
      runAgenticLoopMock.mockImplementation(() => {
        async function* gen() {
          // Capture the registry contents while the loop is running.
          registryDuringRun = registry.list();
          yield { type: 'streaming_start' as const };
          return completeResult();
        }
        return gen();
      });

      const ctrl = new AbortController();
      const gen = runner.run({ chatId: 'c1', mode: 'send', content: 'hi' }, ctrl, 'loop_reg_1');
      for await (const _ev of gen) {
        // drain
      }

      expect(registryDuringRun).toBeDefined();
      expect(registryDuringRun).toHaveLength(1);
      expect(registryDuringRun?.[0].loopId).toBe('loop_reg_1');
      // After the loop ends, the registry should be empty again.
      expect(registry.list()).toHaveLength(0);
    });

    it('updates chat totals on tokens_consumed and yields chat_updated', async () => {
      const tokens = { ...NO_TOKENS, inputTokens: 100, outputTokens: 50, cost: 0.05 };
      runAgenticLoopMock.mockImplementation(() =>
        fakeLoopGen(
          [
            { type: 'streaming_start' },
            { type: 'tokens_consumed', tokens },
            { type: 'streaming_end' },
          ],
          { ...completeResult(), tokens }
        )
      );

      const events: LoopEvent[] = [];
      const gen = runner.run(
        { chatId: 'c1', mode: 'send', content: 'hi' },
        new AbortController(),
        'loop_tok_1'
      );
      for await (const ev of gen) {
        events.push(ev);
      }

      // Find the tokens_consumed event in the output.
      const tokensEvent = events.find(e => e.type === 'tokens_consumed');
      expect(tokensEvent).toBeDefined();

      // Surgical patches (loop start, tokens_consumed), never a whole-object
      // saveChat. The token patch doesn't touch lastModifiedAt.
      expect(storage.patchChat).toHaveBeenCalledWith(
        'c1',
        expect.objectContaining({ totalInputTokens: 100 })
      );
      expect(storage.saveChat).not.toHaveBeenCalled();

      // The chat_updated right after it carries the running token totals.
      const chatUpdated = events[events.indexOf(tokensEvent!) + 1];
      expect(chatUpdated).toMatchObject({
        type: 'chat_updated',
        chat: { totalInputTokens: 100, totalOutputTokens: 50 },
      });
    });
  });

  describe('chat list fields', () => {
    const storedChat = { ...mkChat('c1', 'p1'), messageCount: 1, contextWindowUsage: 1234 };

    beforeEach(() => {
      vi.mocked(storage.getChat).mockResolvedValue(storedChat);
      vi.mocked(storage.getProject).mockResolvedValue(mkProject('p1'));
      vi.mocked(storage.getAPIDefinition).mockResolvedValue(mkAPIDef('api_1'));
      vi.mocked(storage.getModel).mockResolvedValue(mkModel('m1'));
    });

    const drain = async (gen: AsyncGenerator<LoopEvent, unknown, void>) => {
      const events: LoopEvent[] = [];
      for await (const ev of gen) events.push(ev);
      return events;
    };

    const patchedCounts = () =>
      vi
        .mocked(storage.patchChat)
        .mock.calls.map(([, fields]) => fields.messageCount)
        .filter(count => count !== undefined);

    it('counts the sent user message and each reply from the stored messages', async () => {
      // The stored count (1) drifted: three messages are really stored.
      vi.mocked(storage.getMessages).mockResolvedValue([
        mkUserMessage('u1', 'one'),
        mkAssistantMessage('a1', 'two'),
        mkUserMessage('u2', 'three'),
      ]);
      const reply: Message<unknown> = {
        ...mkAssistantMessage('a2', 'four'),
        metadata: { contextWindowUsage: 5000, costUnreliable: true },
      };
      runAgenticLoopMock.mockImplementation(() =>
        fakeLoopGen([{ type: 'message_created', message: reply }], {
          status: 'complete',
          messages: [reply],
          tokens: NO_TOKENS,
        })
      );

      const events = await drain(
        runner.run({ chatId: 'c1', mode: 'send', content: 'hi' }, new AbortController(), 'l1')
      );

      // 3 stored + the sent message at loop start, then the reply
      expect(patchedCounts()).toEqual([4, 5]);
      expect(storage.patchChat).toHaveBeenNthCalledWith(
        1,
        'c1',
        { messageCount: 4 },
        { touch: true }
      );
      expect(storage.patchChat).toHaveBeenNthCalledWith(
        2,
        'c1',
        { messageCount: 5, contextWindowUsage: 5000, costUnreliable: true },
        { touch: true }
      );

      const replyEvent = events.findIndex(
        e => e.type === 'message_created' && e.message.id === 'a2'
      );
      expect(events[replyEvent + 1]).toMatchObject({
        type: 'chat_updated',
        chat: { messageCount: 5, contextWindowUsage: 5000, costUnreliable: true },
      });
    });

    it('re-baselines a retry to the kept messages', async () => {
      vi.mocked(storage.getMessages).mockResolvedValue([
        mkUserMessage('u1', 'one'),
        mkAssistantMessage('a1', 'two'),
        mkUserMessage('u2', 'three'),
        mkAssistantMessage('a2', 'four'),
      ]);
      const reply = mkAssistantMessage('a1b', 'two again');
      runAgenticLoopMock.mockImplementation(() =>
        fakeLoopGen([{ type: 'message_created', message: reply }], {
          status: 'complete',
          messages: [reply],
          tokens: NO_TOKENS,
        })
      );

      await drain(
        runner.run(
          { chatId: 'c1', mode: 'retry', fromMessageId: 'u1' },
          new AbortController(),
          'l2'
        )
      );

      expect(patchedCounts()).toEqual([1, 2]);
    });

    it('counts a trailing user message saved for a continue', async () => {
      vi.mocked(storage.getMessages).mockResolvedValue([
        mkUserMessage('u1', 'one'),
        mkAssistantMessage('a1', 'two'),
      ]);
      runAgenticLoopMock.mockImplementation(() => fakeLoopGen([], completeResult()));

      await drain(
        runner.run(
          { chatId: 'c1', mode: 'continue', pendingTrailingContent: 'and also' },
          new AbortController(),
          'l3'
        )
      );

      expect(patchedCounts()).toEqual([3]);
    });

    it('keeps the context usage when a run ends without a reply', async () => {
      vi.mocked(storage.getMessages).mockResolvedValue([]);
      runAgenticLoopMock.mockImplementation(() =>
        fakeLoopGen([], {
          status: 'error',
          messages: [],
          tokens: NO_TOKENS,
          error: new Error('boom'),
        })
      );

      await drain(
        runner.run({ chatId: 'c1', mode: 'send', content: 'hi' }, new AbortController(), 'l4')
      );

      for (const [, fields] of vi.mocked(storage.patchChat).mock.calls) {
        expect(fields).not.toHaveProperty('contextWindowUsage');
      }
    });
  });

  describe('chat busy lock', () => {
    beforeEach(() => {
      vi.mocked(storage.getChat).mockResolvedValue(mkChat('c1', 'p1'));
      vi.mocked(storage.getProject).mockResolvedValue(mkProject('p1'));
      vi.mocked(storage.getAPIDefinition).mockResolvedValue(mkAPIDef('api_1'));
      vi.mocked(storage.getModel).mockResolvedValue(mkModel('m1'));
      vi.mocked(storage.getMessages).mockResolvedValue([]);
    });

    it('throws CHAT_BUSY when a loop is already running for the chat', async () => {
      // Pre-register a phantom loop on the same chat.
      registry.register(
        {
          loopId: 'pre_existing',
          chatId: 'c1',
          startedAt: Date.now(),
          status: 'running',
          apiDefinitionId: 'api_1',
          modelId: 'm1',
        },
        new AbortController()
      );

      const gen = runner.run(
        { chatId: 'c1', mode: 'send', content: 'hi' },
        new AbortController(),
        'loop_busy_1'
      );

      await expect(async () => {
        for await (const _ev of gen) {
          // drain
        }
      }).rejects.toMatchObject({ code: 'CHAT_BUSY' });
    });
  });

  describe('carried injected files', () => {
    const fileA = { path: '/a.md', content: 'alpha' };
    const fileB = { path: '/b.md', content: 'beta' };
    const injection = (mode: CarriedInjection['mode']): CarriedInjection => ({
      mode,
      before: [{ path: fileA.path, display: '=== /a.md ===\nalpha', entry: fileA }],
      after: [{ path: fileB.path, display: '=== /b.md ===\nbeta', entry: fileB }],
      endMarker: false,
    });

    beforeEach(() => {
      vi.mocked(storage.getChat).mockResolvedValue(mkChat('c1', 'p1'));
      vi.mocked(storage.getProject).mockResolvedValue(mkProject('p1'));
      vi.mocked(storage.getAPIDefinition).mockResolvedValue(mkAPIDef('api_1'));
      vi.mocked(storage.getModel).mockResolvedValue(mkModel('m1'));
      vi.mocked(storage.getMessages).mockResolvedValue([]);
      runAgenticLoopMock.mockImplementation(() => fakeLoopGen([], completeResult()));
    });

    const send = async (content: string, carried?: CarriedInjection) => {
      const events: LoopEvent[] = [];
      const gen = runner.run(
        { chatId: 'c1', mode: 'send', content, injection: carried },
        new AbortController(),
        'loop_carry'
      );
      for await (const ev of gen) events.push(ev);
      const created = events.flatMap(e => (e.type === 'message_created' ? [e.message] : []));
      const context = runAgenticLoopMock.mock.calls[0][1] as Message<unknown>[];
      return { created, context };
    };

    it('stores the files and brackets the text with their bars', async () => {
      const { created, context } = await send('go', injection('separate-block'));

      expect(created).toHaveLength(1);
      const [userMessage] = created;
      expect(userMessage.content).toMatchObject({
        content: 'go',
        injectedFiles: [fileA],
        injectedFilesAfter: [fileB],
        injectionMode: 'separate-block',
      });
      expect(userMessage.content.renderingContent?.map(g => g.category)).toEqual([
        'backstage',
        'text',
        'backstage',
      ]);
      expect(storage.saveMessage).toHaveBeenCalledWith('c1', userMessage);
      expect(context).toEqual([userMessage]);
    });

    it('persists mock-tool-call pairs after the user message, in order', async () => {
      const { created, context } = await send('go', injection('mock-tool-call'));

      expect(created.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
      expect(created[1].content.toolCalls?.[0].input).toEqual({
        action: 'readFile',
        path: '/a.md',
      });
      expect(created[4].content.toolResults?.[0].content).toBe('beta');
      expect(vi.mocked(storage.saveMessage).mock.calls.map(c => c[1])).toEqual(created);
      expect(context).toEqual(created);
    });

    it('accepts carried files with no text', async () => {
      const { created } = await send('', { ...injection('inline'), after: [] });
      expect(created[0].content.content).toBe('=== /a.md ===\nalpha');
    });

    it('still rejects a send with no text, attachments or files', async () => {
      const gen = runner.run(
        {
          chatId: 'c1',
          mode: 'send',
          content: ' ',
          injection: { ...injection('inline'), before: [], after: [] },
        },
        new AbortController(),
        'loop_carry_empty'
      );
      await expect(
        (async () => {
          for await (const _ev of gen) {
            // drain
          }
        })()
      ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    });
  });

  describe('missing chat', () => {
    it('throws CHAT_NOT_FOUND when storage.getChat returns null', async () => {
      vi.mocked(storage.getChat).mockResolvedValue(null);
      const gen = runner.run(
        { chatId: 'missing', mode: 'send', content: 'hi' },
        new AbortController(),
        'loop_missing_1'
      );
      await expect(async () => {
        for await (const _ev of gen) {
          // drain
        }
      }).rejects.toMatchObject({ code: 'CHAT_NOT_FOUND' });
    });
  });
});

type Provider = 'agy' | 'claude-agent' | 'chatgpt';

const SESSION_KEYS = [
  'agySessionId',
  'agyForkFromSessionId',
  'agyForkFromMessageId',
  'claudeAgentSessionId',
  'claudeAgentResumeAt',
] as const;

/** The provider-session fields a row carries (null kept, absent left out). */
function sessionFields(chat: Chat | null | undefined): Partial<Chat> {
  const fields: Record<string, unknown> = {};
  for (const key of SESSION_KEYS) {
    if (chat?.[key] !== undefined) fields[key] = chat[key];
  }
  return fields;
}

/** The chat the runner handed to the loop's options builder, if it got that far. */
function loopChatSince(buildsBefore: number): Partial<Chat> | undefined {
  const calls = vi.mocked(buildAgenticLoopOptionsForContext).mock.calls;
  return calls.length > buildsBefore ? sessionFields(calls.at(-1)?.[1].chat) : undefined;
}

/** Drain the detached agy session retirement; it only awaits the in-memory adapter. */
const settle = () => new Promise(resolve => setImmediate(resolve));

interface StoredRow extends RecordMetadata {
  id: string;
  encryptedData: string;
}

/**
 * A StorageAdapter over plain maps, with identity "encryption" below it. The
 * shared mock adapter records every call, more than the guard matrix's few
 * thousand storage calls can afford.
 */
function createMapAdapter(): StorageAdapter {
  const tables = new Map<string, Map<string, StoredRow>>();
  const table = (name: string) => {
    let rows = tables.get(name);
    if (!rows) tables.set(name, (rows = new Map()));
    return rows;
  };
  const select = (name: string, filters: QueryFilters = {}) => {
    if (filters.limit !== undefined) throw new Error('createMapAdapter: paged query');
    const rows = [...table(name).values()].filter(
      row => filters.parentId === undefined || row.parentId === filters.parentId
    );
    const direction = filters.orderDirection === 'desc' ? -1 : 1;
    if (filters.orderDirection) {
      rows.sort((a, b) => {
        const [x, y] = [a.timestamp ?? '', b.timestamp ?? ''];
        return x === y ? 0 : x < y ? -direction : direction;
      });
    }
    return rows;
  };
  const adapter: Partial<StorageAdapter> = {
    initialize: async () => {},
    save: async (name, id, encryptedData, metadata) => {
      table(name).set(id, { id, encryptedData, ...metadata });
    },
    get: async (name, id) => table(name).get(id) ?? null,
    query: async (name, filters) => select(name, filters),
    delete: async (name, id) => {
      table(name).delete(id);
    },
    deleteMany: async (name, filters) => {
      for (const row of select(name, filters)) table(name).delete(row.id);
    },
    count: async (name, filters) => select(name, filters).length,
    clearAll: async () => tables.clear(),
  };
  return adapter as StorageAdapter;
}

const identity = async (text: string) => text;
const PLAIN_ENCRYPTION = {
  isInitialized: () => true,
  encrypt: identity,
  decrypt: identity,
  encryptWithCompression: identity,
  decryptWithDecompression: identity,
} as unknown as EncryptionCore;

async function createMemoryStorage(): Promise<UnifiedStorage> {
  const storage = new UnifiedStorage(createMapAdapter(), PLAIN_ENCRYPTION);
  await storage.initialize();
  await storage.saveProject(mkProject('p1'));
  for (const apiType of ['agy', 'claude-agent', 'chatgpt'] as const) {
    await storage.saveAPIDefinition({ ...mkAPIDef(`api_${apiType}`), apiType });
    await storage.saveModels(`api_${apiType}`, [{ ...mkModel('m1'), apiType }]);
  }
  return storage;
}

describe('ChatRunner on in-memory storage', () => {
  let storage: UnifiedStorage;
  let registry: LoopRegistry;
  let deps: BackendDeps;
  let runner: ChatRunner;
  let loopSeq = 0;

  // The guard matrix runs a few hundred loops; formatting their debug lines
  // costs more than running them.
  let silenceDebug: { mockRestore(): void };
  beforeAll(() => {
    silenceDebug = vi.spyOn(console, 'debug').mockImplementation(() => {});
  });
  afterAll(() => silenceDebug.mockRestore());

  beforeEach(async () => {
    storage = await createMemoryStorage();
    registry = new LoopRegistry();
    deps = makeBackendDepsStub(storage, registry);
    runner = new ChatRunner(deps, registry);
    runAgenticLoopMock.mockReset();
  });

  const retireCalls = () => vi.mocked(deps.apiService.deleteProviderSession).mock.calls;

  const seedChat = async (
    id: string,
    provider: Provider,
    row: Partial<Chat> = {},
    messages: Message<unknown>[] = []
  ) => {
    await storage.saveChat({ ...mkChat(id, 'p1'), apiDefinitionId: `api_${provider}`, ...row });
    for (const message of messages) await storage.saveMessage(id, message);
  };

  /** Run to the end; a refusal or failure comes back as `error`. */
  const drain = async (params: RunLoopParams, controller = new AbortController()) => {
    const events: LoopEvent[] = [];
    try {
      for await (const event of runner.run(params, controller, `loop_${++loopSeq}`)) {
        events.push(event);
      }
      return { events, error: undefined };
    } catch (error) {
      return { events, error: error as Error & { code?: string } };
    }
  };

  describe('managed-loop follow-up guard', () => {
    // One letter per message:
    //   H  a human message
    //   A  a finished reply with its provider stamp: a rewind anchor
    //   L  a finished reply without a stamp (agy: from before turns were stamped)
    //   S  a stopped reply, F  a failed one; both stamped, neither an anchor
    //   I  the hard-abort partial
    // Each tail on its own, then each kind of turn before an unanswered or a
    // stopped tail. Retrying at every index judges every prefix as a tail.
    const HISTORIES = [
      ...['', 'A', 'S', 'F', 'I'].map(tail => `H${tail}`),
      ...['A', 'L', 'S'].flatMap(before => [`H${before}H`, `H${before}HS`]),
    ];
    // An API provider replays our transcript, so only the hard-abort partial locks it.
    const API_PROVIDER_HISTORIES = ['H', 'HS', 'HI'];
    // A DUMMY hook only matters on a human tail: with and without a turn before it.
    const HOOKED_HISTORIES = ['H', 'HAH'];
    const LIVE_ROW: Record<Provider, Partial<Chat>> = {
      agy: { agySessionId: 'agy-live' },
      'claude-agent': { claudeAgentSessionId: 'ca-live' },
      chatgpt: {},
    };
    const STOP_REASON: Record<string, string> = { S: 'aborted', I: 'aborted', F: 'error' };

    function historyOf(provider: Provider, kinds: string): Message<unknown>[] {
      return [...kinds].map((kind, i): Message<unknown> => {
        const timestamp = new Date(Date.UTC(2026, 0, 1, 0, i));
        if (kind === 'H') return { ...mkUserMessage(`m${i}`, `ask ${i}`), timestamp };
        const stamp =
          provider === 'agy'
            ? { agyMessageId: `step-${i}` }
            : { claudeAgentMessageUuid: `uuid-${i}`, claudeAgentSessionId: `ca-${i}` };
        return {
          id: `m${i}`,
          role: 'assistant',
          content: {
            type: 'text',
            content: `answer ${i}`,
            modelFamily: provider,
            stopReason: STOP_REASON[kind] ?? 'end_turn',
          },
          timestamp,
          ...(kind === 'I' ? { incomplete: true } : {}),
          ...(kind === 'L' ? {} : { metadata: stamp }),
        };
      });
    }

    interface GuardRequest {
      label: string;
      params: Omit<RunLoopParams, 'chatId'>;
      retryAt?: number;
    }
    const requestsFor = (kinds: string): GuardRequest[] => [
      { label: 'send', params: { mode: 'send', content: 'next' } },
      // resend follows send's rule; once per tail kind is enough.
      ...(kinds.length <= 2
        ? [{ label: 'resend', params: { mode: 'resend' as const, content: 'next' } }]
        : []),
      { label: 'edit-send', params: { mode: 'send', content: 'edited', afterEdit: true } },
      { label: 'continue', params: { mode: 'continue' } },
      ...[...kinds].map((_, i) => ({
        label: `retry@${i}`,
        params: { mode: 'retry' as const, fromMessageId: `m${i}` },
        retryAt: i,
      })),
    ];

    const anchorBefore = (kinds: string, cut: number) => kinds.slice(0, cut).lastIndexOf('A');
    /** agy can't rewind past an unstamped turn: agy would drop it while the transcript keeps it. */
    const agyBlockedBefore = (kinds: string, cut: number) =>
      kinds.slice(anchorBefore(kinds, cut) + 1, cut).includes('L');

    /**
     * The guard's contract. A stopped, failed or unanswered tail refuses a
     * plain send unless it follows an edit. continue / retry re-send an
     * unanswered human message after rewinding the provider to before it,
     * and refuse a stopped or failed tail. A retry that drops later turns
     * rewinds to keep its anchor. A DUMMY hook's `user` stop leaves a human
     * tail on purpose, and legacy agy history that can't be rewound keeps the
     * old behaviour. Returns the refusal, or where the provider is rewound to.
     */
    function expectedGuard(
      provider: Provider,
      kinds: string,
      hooked: boolean,
      request: GuardRequest
    ): { refused?: string; rewindBefore?: number } {
      if (kinds.endsWith('I')) return { refused: 'CHAT_INCOMPLETE_TAIL' };
      if (provider === 'chatgpt') return {};
      const judged = request.retryAt === undefined ? kinds : kinds.slice(0, request.retryAt + 1);
      const tail = judged.at(-1);
      const unanswered = tail === 'H' && !hooked;
      let lockedHuman: number | undefined;
      if (unanswered) lockedHuman = judged.length - 1;
      if (tail === 'S' || tail === 'F') lockedHuman = judged.lastIndexOf('H');
      if (lockedHuman !== undefined && provider === 'agy' && agyBlockedBefore(kinds, lockedHuman)) {
        lockedHuman = undefined;
      }

      if (request.params.mode === 'send' || request.params.mode === 'resend') {
        return lockedHuman !== undefined && !request.params.afterEdit
          ? { refused: 'CHAT_UNANSWERED_TAIL' }
          : {};
      }
      if (lockedHuman !== undefined) {
        return unanswered ? { rewindBefore: lockedHuman } : { refused: 'CHAT_UNANSWERED_TAIL' };
      }
      if (request.retryAt !== undefined && request.retryAt < kinds.length - 1) {
        return { rewindBefore: request.retryAt + 1 };
      }
      return {};
    }

    /** The row's session fields after a rewind to before message `cut`. */
    function rewoundRow(provider: Provider, kinds: string, cut: number | undefined): Partial<Chat> {
      if (cut === undefined || provider === 'chatgpt') return LIVE_ROW[provider];
      const anchor = anchorBefore(kinds, cut);
      if (provider === 'claude-agent') {
        return anchor >= 0
          ? { claudeAgentSessionId: `ca-${anchor}`, claudeAgentResumeAt: `uuid-${anchor}` }
          : {};
      }
      if (agyBlockedBefore(kinds, cut)) return LIVE_ROW.agy;
      return {
        agyForkFromSessionId: 'agy-live',
        agyForkFromMessageId: anchor >= 0 ? `step-${anchor}` : null,
      };
    }

    it('refuses, rewinds or runs every provider x history x request by one rule', async () => {
      runAgenticLoopMock.mockImplementation(() => fakeLoopGen([], completeResult()));
      let caseIndex = 0;
      for (const provider of ['agy', 'claude-agent', 'chatgpt'] as const) {
        for (const kinds of provider === 'chatgpt' ? API_PROVIDER_HISTORIES : HISTORIES) {
          const hookVariants =
            provider !== 'chatgpt' && HOOKED_HISTORIES.includes(kinds) ? [false, true] : [false];
          for (const hooked of hookVariants) {
            for (const request of requestsFor(kinds)) {
              const chatId = `c${++caseIndex}`;
              const history = historyOf(provider, kinds);
              await seedChat(
                chatId,
                provider,
                { ...LIVE_ROW[provider], ...(hooked ? { activeHook: 'gate' } : {}) },
                history
              );
              const loopRuns = runAgenticLoopMock.mock.calls.length;
              const builds = vi.mocked(buildAgenticLoopOptionsForContext).mock.calls.length;

              const { events, error } = await drain({ chatId, ...request.params });

              const truncated = events.find(e => e.type === 'messages_truncated');
              const actual = {
                refused: error && (error.code ?? error.message),
                ran: runAgenticLoopMock.mock.calls.length > loopRuns,
                loopSaw: loopChatSince(builds),
                row: sessionFields(await storage.getChat(chatId)),
                stored: (await storage.getMessages(chatId)).map(m =>
                  /^m\d$/.test(m.id) ? m.id : `+${m.content.content}`
                ),
                truncatedAfter: truncated?.afterMessageId,
                running: registry.list().length,
              };

              const { refused, rewindBefore } = expectedGuard(provider, kinds, hooked, request);
              const ids = history.map(m => m.id);
              const kept = request.retryAt === undefined ? ids : ids.slice(0, request.retryAt + 1);
              const sent = 'content' in request.params ? [`+${request.params.content}`] : [];
              const row = refused ? LIVE_ROW[provider] : rewoundRow(provider, kinds, rewindBefore);
              const label = `${provider}${hooked ? '+hook' : ''} ${kinds} ${request.label}`;
              expect.soft(actual, label).toEqual({
                refused,
                ran: !refused,
                loopSaw: refused ? undefined : row,
                row,
                stored: refused ? ids : [...kept, ...sent],
                truncatedAfter:
                  !refused && kept.length < ids.length ? ids[kept.length - 1] : undefined,
                running: 0,
              });
            }
          }
        }
      }
    });
  });

  interface ManagedProviderScript {
    apiType: 'agy' | 'claude-agent';
    live(session: string): Partial<Chat>;
    /** The row a rewind writes: back to `anchor` in `session`, or a fresh start (null). */
    rewound(session: string, anchor: string | null): Partial<Chat>;
    /** The session a turn reports after a rewind to a kept turn of `session`; `next` if it opens one. */
    resumedIn(session: string, next: string): string;
    stamp(turnId: string, session: string): Message<unknown>['metadata'];
    turnEvents(session: string, reply: Message<unknown>): AgenticLoopEvent[];
    /** Scan for, and delete, the session a turn replaced once no row names it. */
    retiresReplacedSession: boolean;
  }

  const MANAGED_PROVIDERS: ManagedProviderScript[] = [
    {
      apiType: 'agy',
      live: session => ({ agySessionId: session }),
      rewound: (session, anchor) => ({
        agyForkFromSessionId: session,
        agyForkFromMessageId: anchor,
      }),
      // A fork is a new session.
      resumedIn: (_session, next) => next,
      stamp: turnId => ({ agyMessageId: turnId }),
      // agy reports the session it opened before any output.
      turnEvents: (session, reply) => [
        { type: 'agy_turn', sessionId: session },
        { type: 'message_created', message: reply },
      ],
      retiresReplacedSession: true,
    },
    {
      apiType: 'claude-agent',
      live: session => ({ claudeAgentSessionId: session }),
      rewound: (session, anchor) =>
        anchor ? { claudeAgentSessionId: session, claudeAgentResumeAt: anchor } : {},
      // The SDK resumes the anchor's session in place, so only the resume
      // mark tells the row a rewind is pending.
      resumedIn: session => session,
      stamp: (turnId, session) => ({
        claudeAgentMessageUuid: turnId,
        claudeAgentSessionId: session,
      }),
      turnEvents: (session, reply) => [
        { type: 'message_created', message: reply },
        { type: 'claude_agent_turn', sessionId: session },
      ],
      // Intended difference: a claude-agent session only changes when a send
      // forks off one another record resumes through, so nothing is deleted.
      retiresReplacedSession: false,
    },
  ];

  describe.each(MANAGED_PROVIDERS)('$apiType session bookkeeping', provider => {
    it('keeps transcript, row and provider session in step through stop, refusal, continue and retry', async () => {
      const trace: string[] = [];
      const patchChat = storage.patchChat.bind(storage);
      vi.spyOn(storage, 'patchChat').mockImplementation(async (chatId, fields, opts) => {
        const unset = opts?.unset ?? [];
        if (
          'agyForkFromSessionId' in fields ||
          'claudeAgentResumeAt' in fields ||
          unset.includes('agySessionId') ||
          unset.includes('claudeAgentSessionId')
        ) {
          trace.push('rewind');
        } else if (fields.agySessionId || fields.claudeAgentSessionId) {
          trace.push(`adopt ${fields.agySessionId ?? fields.claudeAgentSessionId}`);
        }
        return patchChat(chatId, fields, opts);
      });
      const deleteMessageAndAfter = storage.deleteMessageAndAfter.bind(storage);
      vi.spyOn(storage, 'deleteMessageAndAfter').mockImplementation(async (chatId, messageId) => {
        trace.push('truncate');
        return deleteMessageAndAfter(chatId, messageId);
      });
      const getProjects = storage.getProjects.bind(storage);
      vi.spyOn(storage, 'getProjects').mockImplementation(async () => {
        trace.push('scan');
        return getProjects();
      });
      vi.mocked(deps.apiService.deleteProviderSession).mockImplementation(
        async (_apiType, sessionId) => {
          trace.push(`retire ${sessionId}`);
        }
      );

      let lastError: string | undefined;
      const step = async (
        params: Omit<RunLoopParams, 'chatId'>,
        turn?: { session: string; reply: string; hardStop?: boolean }
      ) => {
        trace.length = 0;
        if (turn) {
          // Built when the loop starts, so it sorts after the message just sent.
          runAgenticLoopMock.mockImplementationOnce(() => {
            const reply: Message<unknown> = {
              id: `a-${turn.reply}`,
              role: 'assistant',
              content: {
                type: 'text',
                content: turn.reply,
                modelFamily: provider.apiType,
                stopReason: turn.hardStop ? 'aborted' : 'end_turn',
              },
              timestamp: new Date(),
              ...(turn.hardStop
                ? { incomplete: true }
                : { metadata: provider.stamp(turn.reply, turn.session) }),
            };
            return fakeLoopGen(provider.turnEvents(turn.session, reply), {
              ...completeResult([reply]),
              status: turn.hardStop ? 'aborted' : 'complete',
            });
          });
        }
        const builds = vi.mocked(buildAgenticLoopOptionsForContext).mock.calls.length;
        const { events, error } = await drain({ chatId: 'c1', ...params });
        await settle();
        const updates = events.filter(e => e.type === 'chat_updated');
        lastError = error?.message;
        return {
          refused: error && (error.code ?? error.message),
          loopSaw: loopChatSince(builds),
          row: sessionFields(await storage.getChat('c1')),
          lastUpdate: updates.length ? sessionFields(updates.at(-1)?.chat) : undefined,
          stored: (await storage.getMessages('c1')).map(m => m.content.content),
          trace: [...trace],
        };
      };
      const retiring = (session: string) =>
        provider.retiresReplacedSession ? ['scan', `retire ${session}`] : [];

      await seedChat('c1', provider.apiType);

      expect
        .soft(
          await step({ mode: 'send', content: 'one' }, { session: 'S1', reply: 't1' }),
          'first send'
        )
        .toEqual({
          refused: undefined,
          loopSaw: {},
          row: provider.live('S1'),
          lastUpdate: provider.live('S1'),
          stored: ['one', 't1'],
          trace: ['adopt S1'],
        });

      expect
        .soft(
          await step(
            { mode: 'send', content: 'two' },
            { session: 'S1', reply: 't2', hardStop: true }
          ),
          'hard-stopped send on the same session writes no session'
        )
        .toEqual({
          refused: undefined,
          loopSaw: provider.live('S1'),
          row: provider.live('S1'),
          lastUpdate: provider.live('S1'),
          stored: ['one', 't1', 'two', 't2'],
          trace: [],
        });

      expect.soft(await step({ mode: 'send', content: 'three' }), 'send on the partial').toEqual({
        refused: 'CHAT_INCOMPLETE_TAIL',
        loopSaw: undefined,
        row: provider.live('S1'),
        lastUpdate: undefined,
        stored: ['one', 't1', 'two', 't2'],
        trace: [],
      });

      // Discarding the partial leaves "two" unanswered.
      await storage.deleteSingleMessage('a-t2');
      expect
        .soft(await step({ mode: 'resend', content: 'three' }), 'resend on the unanswered tail')
        .toEqual({
          refused: 'CHAT_UNANSWERED_TAIL',
          loopSaw: undefined,
          row: provider.live('S1'),
          lastUpdate: undefined,
          stored: ['one', 't1', 'two'],
          trace: [],
        });
      expect.soft(lastError).toMatch(/Edit your last message, or roll back/);

      const continuedIn = provider.resumedIn('S1', 'S2');
      expect
        .soft(
          await step({ mode: 'continue' }, { session: continuedIn, reply: 't3' }),
          'continue re-sends "two" once'
        )
        .toEqual({
          refused: undefined,
          loopSaw: provider.rewound('S1', 't1'),
          row: provider.live(continuedIn),
          lastUpdate: provider.live(continuedIn),
          stored: ['one', 't1', 'two', 't3'],
          trace: ['rewind', `adopt ${continuedIn}`, ...retiring('S1')],
        });

      const [first] = await storage.getMessages('c1');
      expect
        .soft(
          await step({ mode: 'retry', fromMessageId: first.id }, { session: 'S3', reply: 't4' }),
          'retry from the first message starts over'
        )
        .toEqual({
          refused: undefined,
          loopSaw: provider.rewound(continuedIn, null),
          row: provider.live('S3'),
          lastUpdate: provider.live('S3'),
          stored: ['one', 't4'],
          trace: ['truncate', 'rewind', 'adopt S3', ...retiring(continuedIn)],
        });

      expect
        .soft(
          await step({ mode: 'send', content: 'four' }, { session: 'S3', reply: 't5' }),
          'plain follow-up'
        )
        .toEqual({
          refused: undefined,
          loopSaw: provider.live('S3'),
          row: provider.live('S3'),
          lastUpdate: provider.live('S3'),
          stored: ['one', 't4', 'four', 't5'],
          trace: [],
        });
    });
  });

  describe('agy fork source retirement', () => {
    const forkTurn = (session: string) =>
      runAgenticLoopMock.mockImplementationOnce(() =>
        fakeLoopGen([{ type: 'agy_turn', sessionId: session }], completeResult())
      );
    const minionChat = (id: string, parentChatId: string, row: Partial<MinionChat>) =>
      storage.saveMinionChat({
        id,
        parentChatId,
        projectId: 'p1',
        createdAt: new Date(0),
        lastModifiedAt: new Date(0),
        ...row,
      });

    it('retires a consumed source only when no chat or minion chat names it', async () => {
      await seedChat('holder', 'agy', { agySessionId: 'src-chat-live' });
      await seedChat('clone', 'agy', {
        agyForkFromSessionId: 'src-chat-fork',
        agyForkFromMessageId: 'step-1',
      });
      await minionChat('m1', 'holder', { agyForkFromSessionId: 'src-minion-fork' });
      await minionChat('m2', 'm1', { agySessionId: 'src-nested-minion' });
      await minionChat('m3', 'standalone', { agySessionId: 'src-standalone-minion' });
      const sources = [
        'src-chat-live',
        'src-chat-fork',
        'src-minion-fork',
        'src-nested-minion',
        'src-standalone-minion',
        'src-orphan',
      ];

      for (const [i, source] of sources.entries()) {
        await seedChat(`c${i}`, 'agy', {
          agyForkFromSessionId: source,
          agyForkFromMessageId: i % 2 ? null : `step-${i}`,
        });
        forkTurn(`fork-${i}`);
        await drain({ chatId: `c${i}`, mode: 'send', content: 'hi' });
        expect
          .soft(sessionFields(await storage.getChat(`c${i}`)), `row that consumed ${source}`)
          .toEqual({ agySessionId: `fork-${i}` });
      }
      // A fork point left without a source clears on the live session, and
      // there is no source to retire.
      await seedChat('stray', 'agy', { agySessionId: 'agy-live', agyForkFromMessageId: 'step-1' });
      forkTurn('agy-live');
      await drain({ chatId: 'stray', mode: 'send', content: 'hi' });
      expect
        .soft(sessionFields(await storage.getChat('stray')), 'row with a stray fork point')
        .toEqual({ agySessionId: 'agy-live' });
      await settle();

      expect(retireCalls()).toEqual([['agy', 'src-orphan', {}]]);
    });

    it('aborts a turn whose chat was deleted mid-fork and retires only the session it opened', async () => {
      await seedChat('c1', 'agy', {
        agyForkFromSessionId: 'agy-src',
        agyForkFromMessageId: 'step-1',
      });
      runAgenticLoopMock.mockImplementationOnce(() =>
        (async function* () {
          await storage.deleteChat('c1');
          yield { type: 'agy_turn', sessionId: 'agy-fork' } as AgenticLoopEvent;
          return completeResult();
        })()
      );
      const controller = new AbortController();

      const { events, error } = await drain(
        { chatId: 'c1', mode: 'send', content: 'hi' },
        controller
      );
      await settle();

      expect(error).toMatchObject({ code: 'CHAT_NOT_FOUND' });
      // The abort hands the parked session back to agy's pool before it is retired.
      expect(controller.signal.aborted).toBe(true);
      expect(events.at(-1)).toMatchObject({ type: 'loop_ended', status: 'error' });
      expect(registry.list()).toEqual([]);
      // The deleted row's own fork source is the chat delete's to retire.
      expect(retireCalls()).toEqual([['agy', 'agy-fork', {}]]);
    });

    it('retires the consumed source even when the consumer stops at the row update', async () => {
      await seedChat('c1', 'agy', {
        agyForkFromSessionId: 'agy-src',
        agyForkFromMessageId: 'step-1',
      });
      forkTurn('agy-fork');

      const gen = runner.run(
        { chatId: 'c1', mode: 'send', content: 'hi' },
        new AbortController(),
        'loop_closed'
      );
      for (;;) {
        const next = await gen.next();
        if (next.done) throw new Error('no row update');
        if (next.value.type === 'chat_updated' && next.value.chat.agySessionId) break;
      }
      // A streaming consumer that goes away closes the generator here.
      void gen.return(undefined as never);
      await settle();

      expect(retireCalls()).toEqual([['agy', 'agy-src', {}]]);
    });
  });

  // A rename made while a loop runs must survive the loop's final persist: the
  // runner patches only the fields it owns instead of writing its whole copy.
  it('keeps a concurrent rename and still records the loop token totals', async () => {
    await seedChat('c1', 'chatgpt', { name: 'Original', totalInputTokens: 0 });
    const assistantMsg = mkAssistantMessage('msg_a1', 'hi');
    const tokens = { ...NO_TOKENS, inputTokens: 10, outputTokens: 5, cost: 0.001 };

    runAgenticLoopMock.mockImplementation(() => {
      async function* gen() {
        yield { type: 'streaming_start' } as AgenticLoopEvent;
        yield { type: 'message_created', message: assistantMsg } as AgenticLoopEvent;
        yield { type: 'tokens_consumed', tokens, isToolCost: false } as AgenticLoopEvent;
        // After the loop snapshotted the chat at start.
        await storage.patchChat('c1', { name: 'Renamed' }, { touch: true });
        return { status: 'complete', messages: [assistantMsg], tokens } as AgenticLoopResult;
      }
      return gen();
    });

    await drain({ chatId: 'c1', mode: 'send', content: 'hi' });

    const finalChat = await storage.getChat('c1');
    expect(finalChat?.name).toBe('Renamed');
    expect(finalChat?.totalInputTokens).toBe(10);
  });

  describe('mid-loop message queue wiring', () => {
    it('coalesces queued items on consumeMidLoopQueue, saves attachments once, and persists message once via message_created', async () => {
      await seedChat('c1', 'chatgpt');
      const saveMessageSpy = vi.spyOn(storage, 'saveMessage');
      const saveAttachmentSpy = vi.spyOn(storage, 'saveAttachment');

      const att = {
        id: 'att_mid_1',
        type: 'image' as const,
        mimeType: 'image/png',
        data: 'AAAA',
        filename: 'note.png',
        size: 3,
      };
      registry.enqueueMessage('c1', 'Part one', [att]);
      registry.enqueueMessage('c1', 'Part two');

      runAgenticLoopMock.mockImplementationOnce(
        (
          opts: Parameters<
            typeof import('../../services/agentic/agenticLoopGenerator').runAgenticLoop
          >[0]
        ) =>
          (async function* () {
            yield { type: 'streaming_start' as const };
            // Text-only mode must defer attachment-bearing batches without draining.
            const deferred = await opts.consumeMidLoopQueue!({ supportsAttachments: false });
            expect(deferred).toBeNull();
            expect(registry.hasQueuedMessages('c1')).toBe(true);

            // Attachment-capable mode drains & coalesces all items into one Message.
            const injected = await opts.consumeMidLoopQueue!({ supportsAttachments: true });
            expect(injected).not.toBeNull();
            expect(injected!.content.content).toBe('Part one\n\nPart two');
            expect(injected!.content.injectedMidLoop).toBe(true);
            expect(injected!.content.attachmentIds).toEqual(['att_mid_1']);
            expect(registry.hasQueuedMessages('c1')).toBe(false);

            yield { type: 'message_created' as const, message: injected! };
            return completeResult();
          })()
      );

      await drain({ chatId: 'c1', mode: 'send', content: 'initial' });

      // 1 initial user message + 1 coalesced mid-loop user message = 2 saves total (no double-save).
      expect(saveMessageSpy).toHaveBeenCalledTimes(2);
      expect(saveAttachmentSpy).toHaveBeenCalledTimes(1);
      const storedMessages = await storage.getMessages('c1');
      expect(storedMessages).toHaveLength(2);
      expect(storedMessages[1].content.content).toBe('Part one\n\nPart two');
      expect(storedMessages[1].content.injectedMidLoop).toBe(true);
      expect((await storage.getChat('c1'))?.messageCount).toBe(2);
    });

    it('exposes midLoopQueue bridge only for claude-agent and respects pause and soft-stop', async () => {
      // Non-claude-agent provider does not get midLoopQueue.
      await seedChat('c_http', 'chatgpt');
      let httpBridge: unknown = 'unset';
      runAgenticLoopMock.mockImplementationOnce(
        (
          opts: Parameters<
            typeof import('../../services/agentic/agenticLoopGenerator').runAgenticLoop
          >[0]
        ) =>
          (async function* () {
            httpBridge = opts.midLoopQueue;
            return completeResult();
          })()
      );
      await drain({ chatId: 'c_http', mode: 'send', content: 'hi' });
      expect(httpBridge).toBeUndefined();

      // claude-agent gets midLoopQueue, which refuses to drain when paused or soft-stopped.
      await seedChat('c_ca', 'claude-agent');
      let drainWhenPaused: unknown[] = [];
      let drainWhenSoftStopped: unknown[] = [];
      let drainNormal: unknown[] = [];
      runAgenticLoopMock.mockImplementationOnce(
        (
          opts: Parameters<
            typeof import('../../services/agentic/agenticLoopGenerator').runAgenticLoop
          >[0]
        ) =>
          (async function* () {
            const bridge = opts.midLoopQueue!;
            expect(bridge).toBeDefined();

            registry.enqueueMessage('c_ca', 'steer 1');
            registry.pauseQueue('c_ca', 'error');
            drainWhenPaused = bridge.drainAll();

            registry.unpauseQueue('c_ca');
            registry.softStop(opts.loopId!);
            drainWhenSoftStopped = bridge.drainAll();

            // Requeue and verify normal drain on an unpaused non-soft-stopped loop.
            const freshReg = registry;
            expect(freshReg.hasQueuedMessages('c_ca')).toBe(true);
            drainNormal = freshReg.drainQueue('c_ca');
            return completeResult();
          })()
      );
      await drain({ chatId: 'c_ca', mode: 'send', content: 'hi' });
      expect(drainWhenPaused).toEqual([]);
      expect(drainWhenSoftStopped).toEqual([]);
      expect(drainNormal).toHaveLength(1);
    });
  });
});
