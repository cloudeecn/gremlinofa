import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { GremlinServer, ProtocolError } from '../GremlinServer';
import { LoopRegistry } from '../LoopRegistry';
import { ChatRunner } from '../ChatRunner';
import type { BackendDeps, CreateVfsAdapter } from '../backendDeps';
import { IndexedDBAdapter } from '../../../worker/adapters/IndexedDBAdapter';
import { CachedStorageAdapter } from '../../services/storage/adapters/CachedStorageAdapter';
import type { APIService } from '../../services/api/apiService';
import type { EncryptionCore } from '../../services/encryption/encryptionCore';
import { createVfsService } from '../../services/vfs/vfsService';
import { UnifiedStorage } from '../../services/storage/unifiedStorage';
import type { StorageAdapter } from '../../services/storage/StorageAdapter';
import {
  createMockAdapter,
  createMockEncryptionService,
  createTestChat,
  createTestProject,
} from '../../services/storage/__tests__/testUtils';
import type { ClientSideToolRegistry } from '../../services/tools/clientSideTools';
import { FILESYSTEM_TOOL_GROUP } from '../../services/tools/toolGroups';
import { SAVEPOINT_START } from '../../services/tools/minionTool';
import type {
  APIDefinition,
  APIType,
  Chat,
  ClientSideTool,
  Message,
  MinionChat,
  Project,
  RenderingBlockGroup,
} from '../../protocol/types';
import type { LoopEvent } from '../../protocol/protocol';
import { binaryReplacer, binaryReviver } from '../../protocol/binaryEncoding';
import { applyStreamingGroupsOps } from '../../services/streaming/streamingGroupsOps';
import { applyGroupsDelta, type ToolGroupsState } from '../../services/tools/toolGroupsDelta';
import {
  SERVER_MODE_ONLY_REASON,
  serverModeOnlySupport,
  type JsEngineRuntime,
  type JsEngineSupportMap,
} from '../../services/tools/jsvm/jsEngine';

const mkProject = (id: string): Project => ({
  id,
  name: `proj-${id}`,
  icon: '📁',
  createdAt: new Date(),
  lastUsedAt: new Date(),
  apiDefinitionId: null,
  modelId: null,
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
  apiDefinitionId: null,
  modelId: null,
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

/**
 * Build a UnifiedStorage stub with vi.fn() for every method GremlinServer
 * dispatches into. The actual implementations are stubbed per-test as needed.
 */
function makeStorageStub(): UnifiedStorage {
  return {
    initialize: vi.fn(async () => {}),
    getProjects: vi.fn(async () => []),
    getProject: vi.fn(async () => null),
    saveProject: vi.fn(async () => {}),
    patchProject: vi.fn(
      async (_projectId: string, fields: Partial<Project>) => ({ ...fields }) as Project
    ),
    deleteProject: vi.fn(async () => {}),
    updatePinnedChats: vi.fn(async (projectId: string) => mkProject(projectId)),
    getChats: vi.fn(async () => []),
    getChatsPage: vi.fn(async () => ({ chats: [] })),
    getChat: vi.fn(async () => null),
    saveChat: vi.fn(async () => {}),
    patchChat: vi.fn(async (_chatId: string, fields: Partial<Chat>) => ({ ...fields }) as Chat),
    deleteChat: vi.fn(async () => {}),
    cloneChat: vi.fn(async () => null),
    getMessageCount: vi.fn(async () => 0),
    getMessages: vi.fn(async () => []),
    saveMessage: vi.fn(async () => {}),
    deleteMessageAndAfter: vi.fn(async () => {}),
    deleteSingleMessage: vi.fn(async () => {}),
    getMinionChat: vi.fn(async () => null),
    getMinionChats: vi.fn(async () => []),
    getMinionMessages: vi.fn(async () => []),
    getAPIDefinitions: vi.fn(async () => []),
    getAPIDefinition: vi.fn(async () => null),
    saveAPIDefinition: vi.fn(async () => {}),
    deleteAPIDefinition: vi.fn(async () => {}),
    getModelsWithCache: vi.fn(async () => ({ models: [], cachedAt: null })),
    saveModels: vi.fn(async () => {}),
    deleteModels: vi.fn(async () => {}),
    getStorageQuota: vi.fn(async () => ({ usage: 0, quota: 0 })),
    purgeAllData: vi.fn(async () => {}),
    compressAllMessages: vi.fn(async () => ({
      total: 0,
      compressed: 0,
      skipped: 0,
      errors: 0,
    })),
    getMetadata: vi.fn(async () => null),
  } as unknown as UnifiedStorage;
}

/**
 * Build a stub `BackendDeps` bundle. The storage stub is the only piece
 * GremlinServer's dispatcher actually pokes for the tests below; the rest
 * are placeholder vi.fn() shells with just enough surface for the methods
 * the tests reach (`apiService.discoverModels`, `toolRegistry.getVisibleTools`).
 */
function makeBackendDepsStub(storage: UnifiedStorage): BackendDeps {
  const apiServiceStub = {
    discoverModels: vi.fn(async () => [
      { id: 'model_1', name: 'Model 1', apiType: 'chatgpt' },
      { id: 'model_2', name: 'Model 2', apiType: 'chatgpt' },
    ]),
    getAccountUsage: vi.fn(async () => ({ groups: [] })),
    deleteProviderSession: vi.fn(async () => {}),
  } as unknown as APIService;
  const encryptionStub = {
    isInitialized: vi.fn(() => true),
    deriveUserId: vi.fn(async () => 'test_user'),
    initializeWithCEK: vi.fn(async () => {}),
    clearCEK: vi.fn(async () => {}),
    forget: vi.fn(),
    hasSameKeyAs: vi.fn(() => true),
    getCEK: vi.fn(() => null),
  } as unknown as EncryptionCore;
  const toolRegistryStub = {
    getVisibleTools: vi.fn(() => []),
    getSystemPrompts: vi.fn(async () => []),
  } as unknown as ClientSideToolRegistry;
  return {
    storage,
    encryption: encryptionStub,
    vfsService: createVfsService(storage, encryptionStub),
    apiService: apiServiceStub,
    toolRegistry: toolRegistryStub,
    // The server constructor reuses this instance as `this.registry` so
    // tests that exercise abortLoop / subscribeActiveLoops / minion
    // child-loop registration share one registry across both call paths.
    loopRegistry: new LoopRegistry(),
  };
}

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));

/** GremlinServer over real UnifiedStorage on the in-memory adapter: stored rows can be read back. */
async function makeRealServer() {
  const storage = new UnifiedStorage(
    createMockAdapter() as unknown as StorageAdapter,
    createMockEncryptionService() as unknown as EncryptionCore
  );
  const deps = makeBackendDepsStub(storage);
  const server = new GremlinServer(deps);
  await server.handleRequest('init', {});
  return { storage, deps, server };
}

/** A loop registered the way ChatRunner registers one; the test ends it. */
function startLoop(
  registry: LoopRegistry,
  chatId: string,
  loopId = `loop_${chatId}`,
  parentLoopId?: string
): AbortController {
  const controller = new AbortController();
  registry.register(
    {
      loopId,
      chatId,
      parentLoopId,
      startedAt: Date.now(),
      status: 'running',
      apiDefinitionId: 'api_1',
      modelId: 'm1',
    },
    controller
  );
  return controller;
}

/** 'ok', or the rejection's protocol code (its message when it has none). */
const outcomeOf = (request: Promise<unknown>): Promise<string> =>
  request.then(
    () => 'ok',
    (err: { code?: string; message?: string }) => err.code ?? String(err.message)
  );

const idsOf = (rows: readonly { id: string }[] | undefined) => rows?.map(row => row.id);

const human = (id: string, minute: number): Message<unknown> => ({
  id,
  role: 'user',
  content: { type: 'text', content: `ask ${id}` },
  timestamp: at(minute),
});

const agyReply = (id: string, minute: number, agyMessageId: string): Message<unknown> => ({
  id,
  role: 'assistant',
  content: { type: 'text', content: `answer ${id}`, modelFamily: 'agy', stopReason: 'end_turn' },
  timestamp: at(minute),
  metadata: { agyMessageId },
});

describe('GremlinServer', () => {
  let storage: UnifiedStorage;
  let deps: BackendDeps;
  let server: GremlinServer;

  beforeEach(async () => {
    storage = makeStorageStub();
    deps = makeBackendDepsStub(storage);
    server = new GremlinServer(deps);
    // Bring the server up so tests can call any method.
    await server.handleRequest('init', {});
  });

  describe('init', () => {
    it('calls storage.initialize on first call and is idempotent', async () => {
      // beforeEach already called init once
      const fresh = new GremlinServer(deps);
      const r1 = await fresh.handleRequest('init', {});
      const r2 = await fresh.handleRequest('init', {});
      expect(r1.subscriberId).toBeTruthy();
      expect(r2.subscriberId).toBeTruthy();
      // initialize was already called once in beforeEach + once on `fresh`
      expect(storage.initialize).toHaveBeenCalledTimes(2);
    });

    it('returns the supplied subscriberId when provided', async () => {
      const fresh = new GremlinServer(deps);
      const r = await fresh.handleRequest('init', { subscriberId: 'sub_test' });
      expect(r.subscriberId).toBe('sub_test');
      expect(r.serverVersion).toBeTruthy();
    });

    it('lazy-initializes storage on first non-init call', async () => {
      const freshStorage = makeStorageStub();
      const freshDeps = makeBackendDepsStub(freshStorage);
      const fresh = new GremlinServer(freshDeps);
      // No explicit init() call — the dispatcher should bring up storage on demand.
      await fresh.handleRequest('listProjects', {});
      expect(freshStorage.initialize).toHaveBeenCalledTimes(1);
    });
  });

  describe('CRUD dispatch — projects / chats / messages / API defs', () => {
    it('listProjects forwards to storage.getProjects', async () => {
      const projects = [mkProject('p1'), mkProject('p2')];
      vi.mocked(storage.getProjects).mockResolvedValue(projects);
      const result = await server.handleRequest('listProjects', {});
      expect(result).toEqual(projects);
    });

    it('saveProject forwards to storage.saveProject', async () => {
      const project = mkProject('p1');
      const result = await server.handleRequest('saveProject', { project });
      expect(storage.saveProject).toHaveBeenCalledWith(project);
      expect(result).toEqual({ ok: true });
    });

    describe('listChats', () => {
      const position = { timestamp: '2026-01-01T00:00:00.000Z', id: 'c2' };
      const cursor = JSON.stringify([position.timestamp, position.id]);

      it('reads one default-sized page and passes the cursor through', async () => {
        vi.mocked(storage.getChatsPage).mockResolvedValue({
          chats: [{ ...mkChat('c1', 'p1'), messageCount: 3 }],
          nextCursor: position,
        });

        const page = await server.handleRequest('listChats', { projectId: 'p1' });

        expect(storage.getChatsPage).toHaveBeenCalledWith('p1', { limit: 100, before: undefined });
        expect(page.chats.map(chat => chat.id)).toEqual(['c1']);
        expect(page.nextCursor).toEqual(cursor);
        expect(storage.getChats).not.toHaveBeenCalled();
      });

      it('forwards limit and before, capping the page size', async () => {
        await server.handleRequest('listChats', { projectId: 'p1', limit: 20, before: cursor });
        expect(storage.getChatsPage).toHaveBeenLastCalledWith('p1', {
          limit: 20,
          before: position,
        });

        await server.handleRequest('listChats', { projectId: 'p1', limit: 100_000 });
        expect(storage.getChatsPage).toHaveBeenLastCalledWith('p1', {
          limit: 500,
          before: undefined,
        });

        await server.handleRequest('listChats', { projectId: 'p1', limit: 0 });
        expect(storage.getChatsPage).toHaveBeenLastCalledWith('p1', {
          limit: 1,
          before: undefined,
        });
      });

      it('keeps the cursor usable after the WebSocket JSON round trip', async () => {
        vi.mocked(storage.getChatsPage).mockResolvedValue({ chats: [], nextCursor: position });
        const overTheWire = <T>(payload: T): T =>
          JSON.parse(JSON.stringify(payload, binaryReplacer), binaryReviver);

        const page = overTheWire(await server.handleRequest('listChats', { projectId: 'p1' }));
        await server.handleRequest(
          'listChats',
          overTheWire({ projectId: 'p1', before: page.nextCursor })
        );

        // A Date here is what SQLite refused to bind
        expect(storage.getChatsPage).toHaveBeenLastCalledWith('p1', {
          limit: 100,
          before: position,
        });
      });

      it('rejects a cursor it did not issue', async () => {
        for (const before of ['', 'nope', '{}', '["only-one"]', '[1, 2]']) {
          await expect(
            server.handleRequest('listChats', { projectId: 'p1', before })
          ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
        }
      });

      it('sends only the fields a list row shows', async () => {
        const lastModifiedAt = new Date('2026-02-03T04:05:06.000Z');
        const stored: Chat = {
          ...mkChat('c1', 'p1'),
          lastModifiedAt,
          messageCount: 7,
          contextWindowUsage: 1234,
          totalCost: 0.5,
          costUnreliable: true,
          summary: 'shown under the title',
          checkpointMessageIds: ['m1', 'm2'],
          pendingState: { type: 'forkMessage', content: { message: 'big' } },
        };
        vi.mocked(storage.getChatsPage).mockResolvedValue({ chats: [stored] });

        const page = await server.handleRequest('listChats', { projectId: 'p1' });

        expect(page).toEqual({
          chats: [
            {
              id: 'c1',
              projectId: 'p1',
              name: 'chat-c1',
              summary: 'shown under the title',
              lastModifiedAt,
              messageCount: 7,
              contextWindowUsage: 1234,
              totalCost: 0.5,
              costUnreliable: true,
            },
          ],
          pinned: [],
        });
      });

      it('backfills and persists messageCount only for chats missing it', async () => {
        vi.mocked(storage.getChatsPage).mockResolvedValue({
          chats: [
            { ...mkChat('counted', 'p1'), messageCount: 4 },
            mkChat('uncounted', 'p1'),
            { ...mkChat('empty', 'p1'), messageCount: 0 },
          ],
        });
        vi.mocked(storage.getMessageCount).mockResolvedValue(9);

        const page = await server.handleRequest('listChats', { projectId: 'p1' });

        expect(page.chats.map(chat => chat.messageCount)).toEqual([4, 9, 0]);
        expect(storage.getMessageCount).toHaveBeenCalledTimes(1);
        expect(storage.getMessageCount).toHaveBeenCalledWith('uncounted');
        expect(storage.patchChat).toHaveBeenCalledTimes(1);
        expect(storage.patchChat).toHaveBeenCalledWith('uncounted', { messageCount: 9 });
      });
    });

    describe('pins on real storage', () => {
      // Pins live on the project record, so the lock, the merge and the key
      // removal are under test too.
      let real: Awaited<ReturnType<typeof makeRealServer>>;
      const pin = (chatId: string, pinned = true) =>
        real.server.handleRequest('setChatPinned', { chatId, pinned });
      const listPage = (limit?: number, before?: string) =>
        real.server.handleRequest('listChats', { projectId: 'p1', limit, before });
      const pinsOf = async () => (await real.storage.getProject('p1'))?.pinnedChatIds;
      const CHAT_MINUTES = { a: 1, b: 2, c: 3 };

      beforeEach(async () => {
        real = await makeRealServer();
        await real.storage.saveProject(createTestProject({ id: 'p1' }));
        await real.storage.saveProject(createTestProject({ id: 'p2' }));
        for (const [id, minute] of Object.entries(CHAT_MINUTES)) {
          await real.storage.saveChat(
            createTestChat({
              id,
              projectId: 'p1',
              name: `chat ${id}`,
              lastModifiedAt: at(minute),
              messageCount: 1,
            })
          );
        }
        await real.storage.saveChat(createTestChat({ id: 'elsewhere', projectId: 'p2' }));
      });

      it('keep a move-to-front list on page one of listChats; stale ones are pruned, deletes unpin, failed pin writes fail nothing', async () => {
        const lastUsedAt = (await real.storage.getProject('p1'))?.lastUsedAt;
        const steps: Array<[chatId: string, pinned: boolean]> = [
          ['a', true],
          ['c', true],
          ['a', true], // back to the front
          ['a', true], // already in front
          ['b', true],
          ['c', false], // from the middle
          ['c', false], // not pinned
          ['b', false],
          ['a', false], // the last pin takes the key with it
        ];
        let expected: string[] = [];
        for (const [chatId, pinned] of steps) {
          const label = `${pinned ? 'pin' : 'unpin'} ${chatId} over [${expected.join(',')}]`;
          expected = [...(pinned ? [chatId] : []), ...expected.filter(id => id !== chatId)];

          const returned = await pin(chatId, pinned);
          const stored = await real.storage.getProject('p1');
          const first = await listPage(2);

          expect.soft(returned.pinnedChatIds ?? [], `${label}: returned`).toEqual(expected);
          expect.soft(returned.name, `${label}: returned`).toBe('Test Project');
          expect.soft(stored?.pinnedChatIds ?? [], `${label}: stored`).toEqual(expected);
          expect
            .soft(!!stored && 'pinnedChatIds' in stored, `${label}: key`)
            .toBe(expected.length > 0);
          expect.soft(stored?.lastUsedAt, `${label}: project untouched`).toEqual(lastUsedAt);
          expect.soft(idsOf(first.pinned), `${label}: first page pins`).toEqual(expected);
          expect.soft(idsOf(first.chats), `${label}: pages keep their order`).toEqual(['c', 'b']);
        }
        for (const [id, minute] of Object.entries(CHAT_MINUTES)) {
          expect((await real.storage.getChat(id))?.lastModifiedAt, `chat ${id}`).toEqual(
            at(minute)
          );
        }
        await expect(pin('missing')).rejects.toMatchObject({ code: 'CHAT_NOT_FOUND' });

        await pin('a');
        await pin('b');
        // A deleted chat's id, and a chat that now belongs to another project
        await real.storage.updatePinnedChats('p1', ids => [...ids, 'gone', 'elsewhere']);
        // Pinned and on the page: counted once
        await real.storage.patchChat('b', {}, { unset: ['messageCount'] });
        const countMessages = vi.spyOn(real.storage, 'getMessageCount');

        const first = await listPage(2);
        expect(idsOf(first.pinned)).toEqual(['b', 'a']);
        expect(first.pinned?.[0]).toMatchObject({ name: 'chat b', messageCount: 0 });
        expect(idsOf(first.chats)).toEqual(['c', 'b']);
        expect(countMessages).toHaveBeenCalledTimes(1);
        expect(await pinsOf()).toEqual(['b', 'a']);
        const second = await listPage(2, first.nextCursor);
        expect(idsOf(second.chats)).toEqual(['a']);
        expect(second, 'pins ride on the first page only').not.toHaveProperty('pinned');

        await real.server.handleRequest('deleteChat', { chatId: 'c' });
        expect(await pinsOf(), 'an unpinned chat deleted').toEqual(['b', 'a']);
        await real.server.handleRequest('deleteChat', { chatId: 'a' });
        expect(await pinsOf(), 'a pinned chat deleted').toEqual(['b']);

        await real.storage.updatePinnedChats('p1', ids => [...ids, 'gone']);
        const writePins = vi
          .spyOn(real.storage, 'updatePinnedChats')
          .mockRejectedValueOnce('project locked')
          .mockRejectedValueOnce(new Error('project write failed'))
          .mockRejectedValueOnce(new Error('project write failed'));
        for (const attempt of ['rejected with a string', 'rejected with an Error']) {
          const unpruned = await listPage();
          expect.soft(idsOf(unpruned.pinned), attempt).toEqual(['b']);
          expect.soft(idsOf(unpruned.chats), attempt).toEqual(['b']);
        }
        await expect(real.server.handleRequest('deleteChat', { chatId: 'b' })).resolves.toEqual({
          ok: true,
        });
        expect(writePins).toHaveBeenCalledTimes(3);
        expect(await real.storage.getChat('b')).toBeNull();
        // Left for the next listChats to prune
        expect(await pinsOf()).toEqual(['b', 'gone']);

        expect(await listPage()).toEqual({ chats: [], pinned: [] });
        expect(await real.storage.getProject('p1')).not.toHaveProperty('pinnedChatIds');

        // deleteProject holds the project lock while deleting chats: no unpin there
        await real.storage.saveChat(createTestChat({ id: 'd', projectId: 'p1' }));
        await pin('d');
        await real.server.handleRequest('deleteProject', { projectId: 'p1' });
        expect(await real.storage.getProject('p1')).toBeNull();
        expect(await real.storage.getChat('d')).toBeNull();
      });
    });

    describe('searchChats', () => {
      it('finds a whitespace-tolerant, case-blind phrase in titles and summaries, pins first, for every query and limit', async () => {
        const { storage, server } = await makeRealServer();
        const PINS = ['take-one', 'groceries', 'gone', 'elsewhere', 'notes-v2'];
        await storage.saveProject(createTestProject({ id: 'p1', pinnedChatIds: PINS }));
        await storage.saveProject(createTestProject({ id: 'p2' }));
        const SEARCHABLE: Array<Partial<Chat> & { id: string; name: string; messages?: number }> = [
          { id: 'notes-v2', name: 'Release notes v2', lastModifiedAt: at(9) },
          { id: 'groceries', name: 'Groceries', lastModifiedAt: at(8) },
          { id: 'misc', name: 'Misc', summary: 'nothing to see', lastModifiedAt: at(7) },
          { id: 'shouting', name: 'RELEASE   NOTES', lastModifiedAt: at(5) },
          {
            id: 'drafted',
            name: 'Planning',
            summary: 'drafted the release notes',
            lastModifiedAt: at(4),
            messageCount: undefined,
            messages: 3,
          },
          { id: 'quiet', name: 'Quiet', lastModifiedAt: at(3), messageCount: undefined },
          { id: 'cpp', name: 'C++ (draft) notes?', lastModifiedAt: at(2) },
          {
            id: 'take-one',
            name: 'Old',
            summary: 'Release\nnotes, take one',
            lastModifiedAt: at(1),
          },
        ];
        for (const { messages = 0, ...fields } of SEARCHABLE) {
          for (let i = 0; i < messages; i++) {
            await storage.saveMessage(fields.id, human(`${fields.id}-m${i}`, i));
          }
          await storage.saveChat(createTestChat({ projectId: 'p1', messageCount: 1, ...fields }));
        }
        await storage.saveChat(
          createTestChat({ id: 'elsewhere', projectId: 'p2', name: 'Release notes elsewhere' })
        );

        const phrase = (text: string) => text.toLowerCase().split(/\s+/).filter(Boolean).join(' ');
        const isHit = (chat: { name: string; summary?: string }, query: string) =>
          phrase(query) !== '' &&
          [chat.name, chat.summary ?? ''].some(field => phrase(field).includes(phrase(query)));
        const byId = new Map(SEARCHABLE.map(chat => [chat.id, chat]));
        const pinnedHere = PINS.flatMap(id => byId.get(id) ?? []);
        const newestFirst = SEARCHABLE.filter(chat => !PINS.includes(chat.id)).sort(
          (x, y) => y.lastModifiedAt!.getTime() - x.lastModifiedAt!.getTime()
        );
        const ranked = [...pinnedHere, ...newestFirst];

        const QUERIES = ['release notes', '  RELEASE\tnotes ', 'notes, take', 'c++', '(draft)'];
        const NO_HITS = ['.*', 'zzz', ' \n\t '];
        const LIMITS = [0, 1, 2, 3, 4, 5];
        // The limit runs go first: the small ones find 'drafted' past the cap
        // while it still has no stored count
        const runs: Array<[query: string, limit?: number]> = [
          ...LIMITS.map((limit): [string, number] => ['release notes', limit]),
          ...[...QUERIES, ...NO_HITS].map((query): [string] => [query]),
        ];
        // Stored without a count: their `messageCount: undefined` overrides the default
        const uncounted = SEARCHABLE.filter(
          chat => 'messageCount' in chat && chat.messageCount === undefined
        );
        const returned = new Set<string>();
        for (const [query, limit] of runs) {
          const label = `${JSON.stringify(query)} limit ${limit}`;
          const cap = Math.max(1, limit ?? 100);
          const hits = idsOf(ranked.filter(chat => isHit(chat, query)))!;
          const result = await server.handleRequest('searchChats', {
            projectId: 'p1',
            query,
            limit,
          });
          expect.soft(idsOf(result.chats), label).toEqual(hits.slice(0, cap));
          expect.soft(result.truncated, label).toBe(hits.length > cap);
          // Only rows a search returned get their messageCount backfilled
          idsOf(result.chats)?.forEach(id => returned.add(id));
          for (const { id, messages } of uncounted) {
            expect
              .soft((await storage.getChat(id))?.messageCount, `${label}: ${id} count`)
              .toBe(returned.has(id) ? messages : undefined);
          }
        }
        // The oracle has to find something for the runs to mean anything
        expect(QUERIES.every(query => ranked.some(chat => isHit(chat, query)))).toBe(true);
        expect(uncounted.map(chat => [chat.id, returned.has(chat.id)])).toEqual([
          ['drafted', true],
          ['quiet', false],
        ]);

        const rows = await server.handleRequest('searchChats', {
          projectId: 'p1',
          query: 'the release',
        });
        expect(rows).toEqual({
          chats: [
            {
              id: 'drafted',
              projectId: 'p1',
              name: 'Planning',
              summary: 'drafted the release notes',
              lastModifiedAt: at(4),
              messageCount: 3,
              totalCost: 0,
            },
          ],
          truncated: false,
        });
        // A search never prunes pins
        expect((await storage.getProject('p1'))?.pinnedChatIds).toEqual(PINS);
      });

      it('reads 500-chat pages by cursor while it has at most limit hits, skipping rows it already judged', async () => {
        const chat = (id: string, minute: number, fields: Partial<Chat> = {}): Chat => ({
          ...mkChat(id, 'p1'),
          lastModifiedAt: at(minute),
          messageCount: 1,
          ...fields,
        });
        const search = (query: string, limit?: number) =>
          server.handleRequest('searchChats', { projectId: 'p1', query, limit });

        expect(await search(' \n\t ')).toEqual({ chats: [], truncated: false });
        expect(storage.getProject, 'a blank query reads nothing').not.toHaveBeenCalled();
        expect(storage.getChatsPage, 'a blank query reads nothing').not.toHaveBeenCalled();

        const pinnedOld = chat('pinned-old', 1, { summary: 'Release\nnotes, take one' });
        const pinnedNew = chat('pinned-new', 9, { name: 'Release notes v2' });
        vi.mocked(storage.getProject).mockResolvedValue({
          ...mkProject('p1'),
          pinnedChatIds: ['pinned-old', 'pinned-new'],
        });
        vi.mocked(storage.getChat).mockImplementation(
          async id => [pinnedOld, pinnedNew].find(pinned => pinned.id === id) ?? null
        );
        const firstPageEnd = { timestamp: at(5).toISOString(), id: 'title-hit' };
        vi.mocked(storage.getChatsPage).mockImplementation(async (_projectId, page) =>
          page.before === undefined
            ? {
                chats: [
                  pinnedNew,
                  chat('miss', 7),
                  chat('title-hit', 5, { name: 'RELEASE NOTES' }),
                ],
                nextCursor: firstPageEnd,
              }
            : {
                chats: [
                  chat('summary-hit', 4, { summary: 'drafted the release notes' }),
                  // Rewritten mid-walk by a device whose clock runs behind:
                  // its timestamp moved back below the cursor
                  chat('title-hit', 2, { name: 'RELEASE NOTES' }),
                  pinnedOld,
                ],
              }
        );
        const ALL_HITS = ['pinned-old', 'pinned-new', 'title-hit', 'summary-hit'];
        const PAGE_STARTS = [undefined, firstPageEnd];
        // Hits known before each page: the pinned ones, then those plus the first page's
        const HITS_BEFORE_PAGE = [2, 3];

        for (const limit of [undefined, 0, 1, 2, 3, 4, 5]) {
          const label = `limit ${limit}`;
          const cap = Math.max(1, limit ?? 100);
          vi.mocked(storage.getChatsPage).mockClear();

          const result = await search('release notes', limit);

          expect.soft(idsOf(result.chats), label).toEqual(ALL_HITS.slice(0, cap));
          expect.soft(result.truncated, label).toBe(ALL_HITS.length > cap);
          const pagesRead = HITS_BEFORE_PAGE.filter(known => known <= cap).length;
          expect
            .soft(vi.mocked(storage.getChatsPage).mock.calls, `${label}: pages read`)
            .toEqual(PAGE_STARTS.slice(0, pagesRead).map(before => ['p1', { limit: 500, before }]));
        }
      });
    });

    it('cloneChat throws CHAT_NOT_FOUND when source is missing', async () => {
      vi.mocked(storage.getChat).mockResolvedValue(null);
      await expect(server.handleRequest('cloneChat', { chatId: 'missing' })).rejects.toMatchObject({
        code: 'CHAT_NOT_FOUND',
      });
    });

    it('cloneChat refuses CHAT_BUSY only while a chat with agy lineage runs, and otherwise forks its agy session', async () => {
      const real = await makeRealServer();
      const LINEAGES: Array<[lineage: string, fields: Partial<Chat>, agySession?: string]> = [
        ['no managed session', {}],
        // A running claude-agent turn retires no session the clone resumes through
        ['claude-agent session', { claudeAgentSessionId: 'ca-1' }],
        ['live agy session', { agySessionId: 'agy-1' }, 'agy-1'],
        [
          'pending agy fork',
          { agyForkFromSessionId: 'agy-0', agyForkFromMessageId: null },
          'agy-0',
        ],
      ];
      for (const [lineage, fields, agySession] of LINEAGES) {
        for (const running of [false, true]) {
          const chatId = `${lineage}, ${running ? 'running' : 'idle'}`;
          await real.storage.saveChat({
            ...createTestChat({ id: chatId, projectId: 'p1' }),
            ...fields,
          });
          if (running) startLoop(real.server.registry, chatId);

          const outcome = await real.server.handleRequest('cloneChat', { chatId }).then(
            ({ newChatId }) => newChatId,
            (err: ProtocolError) => err.code
          );

          // agy only: the running turn may be consuming the fork source and retiring it
          if (running && agySession) {
            expect.soft(outcome, chatId).toBe('CHAT_BUSY');
            const clones = (await real.storage.getChats('p1')).filter(
              chat => chat.forkedFromChatId === chatId
            );
            expect.soft(clones, `${chatId}: refused before copying`).toEqual([]);
            continue;
          }
          const clone = await real.storage.getChat(outcome);
          expect.soft(clone, chatId).toMatchObject({ projectId: 'p1', forkedFromChatId: chatId });
          expect.soft(clone?.claudeAgentSessionId, chatId).toBe(fields.claudeAgentSessionId);
          expect.soft(clone?.agyForkFromSessionId, chatId).toBe(agySession);
          expect.soft(clone?.agyForkFromMessageId, chatId).toBe(agySession && null);
          expect.soft(clone, chatId).not.toHaveProperty('agySessionId');
        }
      }
    });

    it('cloneMinionChat throws MINION_CHAT_NOT_FOUND when the source is missing', async () => {
      await expect(
        server.handleRequest('cloneMinionChat', { minionChatId: 'missing' })
      ).rejects.toMatchObject({ code: 'MINION_CHAT_NOT_FOUND' });
    });

    it('cloneMinionChat throws CHAT_BUSY when the PARENT chat has a running loop', async () => {
      // Minion loops register under the parent chat's id, so that is the id
      // that must be idle — cloning mid-run would copy a growing transcript.
      vi.mocked(storage.getMinionChat).mockResolvedValue({
        id: 'mc1',
        parentChatId: 'parent-1',
        projectId: 'p1',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
      });
      server.registry.register(
        {
          loopId: 'live_minion',
          chatId: 'parent-1',
          startedAt: Date.now(),
          status: 'running',
          apiDefinitionId: 'api_1',
          modelId: 'm1',
        },
        new AbortController()
      );

      await expect(
        server.handleRequest('cloneMinionChat', { minionChatId: 'mc1' })
      ).rejects.toMatchObject({ code: 'CHAT_BUSY' });
    });

    it('getMessageCount returns wrapped count', async () => {
      vi.mocked(storage.getMessageCount).mockResolvedValue(42);
      const result = await server.handleRequest('getMessageCount', { chatId: 'c1' });
      expect(result).toEqual({ count: 42 });
    });

    it('listMessages forwards to storage.getMessages', async () => {
      vi.mocked(storage.getMessages).mockResolvedValue([]);
      const result = await server.handleRequest('listMessages', { chatId: 'c1' });
      expect(storage.getMessages).toHaveBeenCalledWith('c1');
      expect(result).toEqual([]);
    });

    it('deleteMessageAndAfter leaves minion chats uncounted', async () => {
      await server.handleRequest('deleteMessageAndAfter', { chatId: 'minion_1', messageId: 'm4' });
      expect(storage.deleteMessageAndAfter).toHaveBeenCalledWith('minion_1', 'm4');
      expect(storage.patchChat).not.toHaveBeenCalled();
    });

    it("listTools carries each tool's settings group", async () => {
      const tools = [
        { name: 'filesystem', group: FILESYSTEM_TOOL_GROUP, execute: vi.fn() },
        { name: 'grep', group: FILESYSTEM_TOOL_GROUP, execute: vi.fn() },
        { name: 'memory', execute: vi.fn() },
      ] as unknown as ClientSideTool[];
      vi.mocked(deps.toolRegistry.getVisibleTools).mockReturnValue(tools);

      const result = await server.handleRequest('listTools', {});

      expect(result.tools.map(tool => [tool.name, tool.group])).toEqual([
        ['filesystem', FILESYSTEM_TOOL_GROUP],
        ['grep', FILESYSTEM_TOOL_GROUP],
        ['memory', undefined],
      ]);
      // Wire-safe: no functions cross the worker boundary.
      expect(result.tools[0]).not.toHaveProperty('execute');
    });

    it('discoverModels resolves the API def first then calls apiService', async () => {
      const apiDef = mkAPIDef('api1');
      vi.mocked(storage.getAPIDefinition).mockResolvedValue(apiDef);
      const result = await server.handleRequest('discoverModels', { apiDefId: 'api1' });
      expect(result.models).toHaveLength(2);
    });

    it('discoverModels throws INVALID_PARAMS when API def is missing', async () => {
      vi.mocked(storage.getAPIDefinition).mockResolvedValue(null);
      await expect(
        server.handleRequest('discoverModels', { apiDefId: 'missing' })
      ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    });

    it('getModelsCache converts cachedAt to a unix timestamp', async () => {
      const cachedAt = new Date('2026-01-01T00:00:00Z');
      vi.mocked(storage.getModelsWithCache).mockResolvedValue({
        models: [{ id: 'm1', name: 'M1', apiType: 'chatgpt' }],
        cachedAt,
      });
      const result = await server.handleRequest('getModelsCache', { apiDefId: 'api1' });
      expect(result.cachedAt).toBe(cachedAt.getTime());
      expect(result.models).toHaveLength(1);
    });

    it('getModelsCache returns null cachedAt when no cache exists', async () => {
      vi.mocked(storage.getModelsWithCache).mockResolvedValue({ models: [], cachedAt: null });
      const result = await server.handleRequest('getModelsCache', { apiDefId: 'api1' });
      expect(result.cachedAt).toBeNull();
      expect(result.models).toEqual([]);
    });
  });

  describe('error handling', () => {
    it('throws METHOD_NOT_FOUND for unknown methods', async () => {
      // Cast around the typed dispatch to send a bogus method.
      await expect(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (server as any).dispatchOneShot('nopeNopeNope', {})
      ).rejects.toMatchObject({ code: 'METHOD_NOT_FOUND' });
    });

    it('ProtocolError carries a stable code', () => {
      const err = new ProtocolError('CHAT_INCOMPLETE_TAIL', 'locked');
      expect(err.code).toBe('CHAT_INCOMPLETE_TAIL');
      expect(err).toBeInstanceOf(Error);
    });
  });

  describe('init contract (Phase 1.5)', () => {
    it('rejects unknown fields with INVALID_PARAMS', async () => {
      const fresh = new GremlinServer(deps);
      await expect(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        fresh.handleRequest('init', { storageConfig: { type: 'local' } } as any)
      ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    });

    it('rejects re-init with a different CEK as CEK_MISMATCH', async () => {
      // Server already has deps from beforeEach. Stub the active
      // encryption core's hasSameKeyAs to return false so the init
      // guard fires.
      vi.spyOn(deps.encryption, 'hasSameKeyAs').mockReturnValue(false);
      // 32-byte all-ones key encoded as base32 (the canonical wire form
      // after Phase 1.8 leak 1d).
      const candidateCek = 'aeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaea';
      await expect(server.handleRequest('init', { cek: candidateCek })).rejects.toMatchObject({
        code: 'CEK_MISMATCH',
      });
    });

    it('runs concurrent first inits one at a time, building storage once', async () => {
      const deferred = new GremlinServer(null);
      deferred.setBootstrapStorageConfig({ type: 'local' });
      const createStorageAdapter = vi.fn(() => new CachedStorageAdapter(new IndexedDBAdapter()));
      deferred.setBootstrapAdapterFactories({
        createStorageAdapter,
        createVfsAdapter: vi.fn() as unknown as CreateVfsAdapter,
      });
      const cek = 'abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrst';

      const results = await Promise.all([
        deferred.handleRequest('init', { cek }),
        deferred.handleRequest('init', { cek }),
      ]);

      expect(results.map(r => r.ok)).toEqual([true, true]);
      expect(createStorageAdapter).toHaveBeenCalledTimes(1);
    });

    it('lets a queued init retry after the first one fails', async () => {
      const deferred = new GremlinServer(null);
      // No storage config posted yet: the first init fails
      await expect(
        deferred.handleRequest('init', {
          cek: 'abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrst',
        })
      ).rejects.toMatchObject({ code: 'NOT_INITIALIZED' });
      deferred.setBootstrapStorageConfig({ type: 'local' });
      deferred.setBootstrapAdapterFactories({
        createStorageAdapter: () => new CachedStorageAdapter(new IndexedDBAdapter()),
        createVfsAdapter: vi.fn() as unknown as CreateVfsAdapter,
      });
      await expect(
        deferred.handleRequest('init', {
          cek: 'abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrst',
        })
      ).resolves.toMatchObject({ ok: true });
    });

    it('treats re-init with the same CEK as idempotent', async () => {
      vi.spyOn(deps.encryption, 'hasSameKeyAs').mockReturnValue(true);
      const candidateCek = 'aeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaea';
      const result = await server.handleRequest('init', { cek: candidateCek });
      expect(result).toMatchObject({ ok: true });
      expect(result.subscriberId).toBeTruthy();
    });
  });

  describe('destructive ops + LOOPS_RUNNING guard', () => {
    function registerDummyLoop(s: GremlinServer, loopId: string): AbortController {
      const ctrl = new AbortController();
      s.registry.register(
        {
          loopId,
          chatId: 'c1',
          startedAt: Date.now(),
          status: 'running',
          apiDefinitionId: 'api_1',
          modelId: 'm1',
        },
        ctrl
      );
      return ctrl;
    }

    it('purgeAllData throws LOOPS_RUNNING when a loop is active', async () => {
      registerDummyLoop(server, 'live_p1');
      await expect(server.handleRequest('purgeAllData', {})).rejects.toMatchObject({
        code: 'LOOPS_RUNNING',
      });
      // The dispatcher should not have touched storage when guarded.
      expect(storage.purgeAllData).not.toHaveBeenCalled();
    });

    it('clearCek throws LOOPS_RUNNING when a loop is active', async () => {
      registerDummyLoop(server, 'live_p2');
      await expect(server.handleRequest('clearCek', {})).rejects.toMatchObject({
        code: 'LOOPS_RUNNING',
      });
    });

    it('importData throws LOOPS_RUNNING when a loop is active', async () => {
      registerDummyLoop(server, 'live_p3');
      const gen = server.handleStream('importData', {
        data: new Uint8Array(),
        sourceCEK: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        mode: 'merge',
      });
      await expect(gen.next()).rejects.toMatchObject({ code: 'LOOPS_RUNNING' });
    });

    it('purgeAllData succeeds when no loops are running and drops the deps bundle', async () => {
      const result = await server.handleRequest('purgeAllData', {});
      expect(result).toEqual({ ok: true });
      expect(storage.purgeAllData).toHaveBeenCalled();
      // Subsequent RPCs throw NOT_INITIALIZED until the frontend re-inits.
      await expect(server.handleRequest('listProjects', {})).rejects.toMatchObject({
        code: 'NOT_INITIALIZED',
      });
    });
  });

  describe('streaming dispatch', () => {
    it('runLoop dispatches into ChatRunner and surfaces CHAT_NOT_FOUND for missing chat', async () => {
      const gen = server.handleStream('runLoop', {
        chatId: 'missing',
        mode: 'send',
        content: 'hi',
      });
      await expect(gen.next()).rejects.toMatchObject({ code: 'CHAT_NOT_FOUND' });
    });

    it('subscribeActiveLoops yields an initial snapshot then deltas', async () => {
      const gen = server.handleStream('subscribeActiveLoops', {});
      const first = await gen.next();
      expect(first.done).toBe(false);
      expect(first.value).toMatchObject({ type: 'snapshot', loops: [] });
      // Trigger a delta and verify the generator yields it.
      server.registry.register(
        {
          loopId: 'live_42',
          chatId: 'c1',
          startedAt: Date.now(),
          status: 'running',
          apiDefinitionId: 'api_1',
          modelId: 'm1',
        },
        new AbortController()
      );
      const second = await gen.next();
      expect(second.done).toBe(false);
      expect(second.value).toMatchObject({ type: 'started', loop: { loopId: 'live_42' } });
      // Closing the generator unsubscribes via the finally block.
      await gen.return(undefined);
    });

    it('attachChat yields snapshot events then a snapshot_complete marker and stays open for live events', async () => {
      const chat = mkChat('c1', 'p1');
      const m1 = {
        id: 'msg_1',
        role: 'user' as const,
        content: { type: 'text' as const, content: 'hi' },
        timestamp: new Date(),
      };
      vi.mocked(storage.getChat).mockResolvedValue(chat);
      vi.mocked(storage.getMessages).mockResolvedValue([m1]);
      const gen = server.handleStream('attachChat', { chatId: 'c1' });
      const first = await gen.next();
      expect(first.value).toMatchObject({ type: 'chat_updated', chat: { id: 'c1' } });
      const second = await gen.next();
      expect(second.value).toMatchObject({ type: 'message_created', message: { id: 'msg_1' } });
      const lockEvent = await gen.next();
      expect(lockEvent.value).toMatchObject({ type: 'lock_state_changed', locked: false });
      const queueEvent = await gen.next();
      expect(queueEvent.value).toMatchObject({ type: 'queue_updated', items: [], paused: false });
      const third = await gen.next();
      expect(third.value).toMatchObject({ type: 'snapshot_complete' });
      // attachChat is long-lived and stays open for live events. Cancel via
      // gen.return() so the finally block fires and unsubscribes.
      await gen.return(undefined);
    });

    it('attachChat delivers live events broadcast via the chat pubsub after the snapshot', async () => {
      const chat = mkChat('c2', 'p1');
      vi.mocked(storage.getChat).mockResolvedValue(chat);
      vi.mocked(storage.getMessages).mockResolvedValue([]);
      const gen = server.handleStream('attachChat', { chatId: 'c2' });
      // Drain the snapshot phase.
      await gen.next(); // chat_updated
      await gen.next(); // lock_state_changed
      await gen.next(); // queue_updated
      await gen.next(); // snapshot_complete

      // Broadcast a live event via the registry pubsub. The next iteration
      // should yield it.
      const livePromise = gen.next();
      server.registry.broadcastChatEvent('c2', {
        type: 'loop_started',
        loopId: 'loop_live',
      });
      const live = await livePromise;
      expect(live.value).toMatchObject({ type: 'loop_started', loopId: 'loop_live' });

      await gen.return(undefined);
    });

    it('attachChat synthesizes loop_started for an in-progress loop before snapshot_complete', async () => {
      // Reproduces the navigate-away-and-back regression: a loop is already
      // running when the consumer attaches, so the original `loop_started`
      // was emitted earlier and is gone from the pubsub. attachChat must
      // replay it from the registry so the frontend's loopPhase transitions
      // to `pending` immediately, instead of waiting for the next streaming
      // event.
      const chat = mkChat('c3', 'p1');
      vi.mocked(storage.getChat).mockResolvedValue(chat);
      vi.mocked(storage.getMessages).mockResolvedValue([]);

      // Pre-register a running loop on this chat (via registry directly,
      // bypassing ChatRunner — the registry is what attachChat consults).
      server.registry.register(
        {
          loopId: 'loop_already_running',
          chatId: 'c3',
          parentLoopId: 'parent_loop_xyz',
          startedAt: Date.now(),
          status: 'running',
          apiDefinitionId: 'api_1',
          modelId: 'm1',
        },
        new AbortController()
      );

      const gen = server.handleStream('attachChat', { chatId: 'c3' });
      const first = await gen.next();
      expect(first.value).toMatchObject({ type: 'chat_updated', chat: { id: 'c3' } });
      // No persisted messages — next event should be the synthetic loop_started.
      const synthetic = await gen.next();
      expect(synthetic.value).toMatchObject({
        type: 'loop_started',
        loopId: 'loop_already_running',
        parentLoopId: 'parent_loop_xyz',
      });
      const lockEvent = await gen.next();
      expect(lockEvent.value).toMatchObject({ type: 'lock_state_changed', locked: false });
      const queueEvent = await gen.next();
      expect(queueEvent.value).toMatchObject({ type: 'queue_updated', items: [], paused: false });
      const marker = await gen.next();
      expect(marker.value).toMatchObject({ type: 'snapshot_complete' });

      await gen.return(undefined);
    });

    it('attachChat replays cached pending tool results during the snapshot phase', async () => {
      // The bug: when the user navigates away from a chat mid-tool-stream,
      // the live `attachChat` subscriber is gone and every subsequent
      // `pending_tool_result` / `tool_block_update` event is dropped on the
      // floor. The placeholder message itself is never persisted to storage
      // (only the final `message_created`), so coming back replays an empty
      // backstage until the tool finishes. This test verifies the new
      // LoopRegistry.broadcastChatEvent → cache → attachChat replay path.
      const chat = mkChat('c_replay', 'p1');
      vi.mocked(storage.getChat).mockResolvedValue(chat);
      vi.mocked(storage.getMessages).mockResolvedValue([]);

      // Simulate the loop having broadcast a placeholder + an in-progress
      // streaming update before the consumer reattaches. broadcastChatEvent
      // updates the cache regardless of whether anyone is currently
      // subscribed — that's the whole fix.
      server.registry.broadcastChatEvent('c_replay', {
        type: 'pending_tool_result',
        message: {
          id: 'msg_placeholder',
          role: 'user',
          timestamp: new Date(),
          content: {
            type: 'text',
            content: '',
            modelFamily: 'anthropic',
            toolResults: [
              {
                type: 'tool_result',
                tool_use_id: 'tu_running',
                name: 'minion',
                content: '',
              },
            ],
          },
        } as never,
      });
      server.registry.broadcastChatEvent('c_replay', {
        type: 'tool_block_update',
        toolUseId: 'tu_running',
        block: { status: 'running' },
      });

      const gen = server.handleStream('attachChat', { chatId: 'c_replay' });
      // chat_updated → pending_tool_result (replayed) → tool_block_update
      // (replayed) → snapshot_complete.
      const first = await gen.next();
      expect(first.value).toMatchObject({ type: 'chat_updated', chat: { id: 'c_replay' } });
      const replayedPlaceholder = await gen.next();
      expect(replayedPlaceholder.value).toMatchObject({
        type: 'pending_tool_result',
        message: { id: 'msg_placeholder' },
      });
      const replayedUpdate = await gen.next();
      expect(replayedUpdate.value).toMatchObject({
        type: 'tool_block_update',
        toolUseId: 'tu_running',
        block: { status: 'running' },
      });
      const lockEvent = await gen.next();
      expect(lockEvent.value).toMatchObject({ type: 'lock_state_changed', locked: false });
      const queueEvent = await gen.next();
      expect(queueEvent.value).toMatchObject({ type: 'queue_updated', items: [], paused: false });
      const marker = await gen.next();
      expect(marker.value).toMatchObject({ type: 'snapshot_complete' });

      await gen.return(undefined);
    });

    it('attachChat replays cached in-flight streaming groups as a streaming_snapshot', async () => {
      // Parallel to the pending-tool-result replay: a turn mid-stream folds its
      // streaming_delta ops into the registry's groups. On reattach the snapshot
      // must replay them as a `streaming_snapshot` so the in-flight assistant
      // bubble rehydrates immediately instead of going blank until the next
      // token — worst on claude-agent, whose turns have long no-token gaps.
      const chat = mkChat('c_stream', 'p1');
      vi.mocked(storage.getChat).mockResolvedValue(chat);
      vi.mocked(storage.getMessages).mockResolvedValue([]);

      const groups: RenderingBlockGroup[] = [
        { category: 'text', blocks: [{ type: 'text', text: 'partial answer' }] },
      ];
      server.registry.broadcastChatEvent('c_stream', {
        type: 'streaming_delta',
        ops: [
          { op: 'reset' },
          { op: 'add', g: 0, category: 'text', block: { type: 'text', text: 'partial' } },
        ],
      });
      server.registry.broadcastChatEvent('c_stream', {
        type: 'streaming_delta',
        ops: [{ op: 'append', g: 0, b: 0, text: ' answer' }],
      });

      const gen = server.handleStream('attachChat', { chatId: 'c_stream' });
      const first = await gen.next();
      expect(first.value).toMatchObject({ type: 'chat_updated', chat: { id: 'c_stream' } });
      const lockEvent = await gen.next();
      expect(lockEvent.value).toMatchObject({ type: 'lock_state_changed', locked: false });
      const queueEvent = await gen.next();
      expect(queueEvent.value).toMatchObject({ type: 'queue_updated', items: [], paused: false });
      const marker = await gen.next();
      expect(marker.value).toMatchObject({ type: 'snapshot_complete' });
      const snapshot = await gen.next();
      expect(snapshot.value).toMatchObject({ type: 'streaming_snapshot', groups });

      await gen.return(undefined);
    });

    describe('attachChat deltas racing the snapshot', () => {
      const appendOp = (text: string): LoopEvent => ({
        type: 'streaming_delta',
        ops: [{ op: 'append', g: 0, b: 0, text }],
      });
      const startReply = (text: string): LoopEvent => ({
        type: 'streaming_delta',
        ops: [
          { op: 'reset' },
          { op: 'add', g: 0, category: 'text', block: { type: 'text', text } },
        ],
      });
      const textGroups = (text: string): RenderingBlockGroup[] => [
        { category: 'text', blocks: [{ type: 'text', text }] },
      ];
      const infoGroup: RenderingBlockGroup = {
        category: 'backstage',
        blocks: [{ type: 'tool_info', input: 'go' }],
      };
      const toolAppend = (text: string): LoopEvent => ({
        type: 'tool_groups_delta',
        toolUseId: 'tu_m',
        delta: { kind: 'streaming_ops', ops: [{ op: 'append', g: 0, b: 0, text }] },
      });

      /** A minion tool call whose streaming reply so far is `text`. */
      function seedMinion(chatId: string, text: string): void {
        server.registry.broadcastChatEvent(chatId, {
          type: 'pending_tool_result',
          message: {
            id: 'msg_placeholder',
            role: 'user',
            timestamp: new Date(),
            content: {
              type: 'text',
              content: '',
              modelFamily: 'anthropic',
              toolResults: [
                { type: 'tool_result', tool_use_id: 'tu_m', name: 'minion', content: '' },
              ],
            },
          } as never,
        });
        server.registry.broadcastChatEvent(chatId, {
          type: 'tool_groups_delta',
          toolUseId: 'tu_m',
          delta: {
            kind: 'init',
            infoGroup,
            accumulatedGroups: [],
            streamingGroups: textGroups(text),
          },
        });
      }

      function registerLoop(loopId: string, chatId: string): void {
        server.registry.register(
          {
            loopId,
            chatId,
            startedAt: Date.now(),
            status: 'running',
            apiDefinitionId: 'api_1',
            modelId: 'm1',
          },
          new AbortController()
        );
      }

      /** Pull events until one of type `last`, inclusive. */
      async function readUntil(
        gen: AsyncGenerator<unknown>,
        last: LoopEvent['type']
      ): Promise<LoopEvent[]> {
        const events: LoopEvent[] = [];
        for (;;) {
          const r = await gen.next();
          const event = r.value as LoopEvent;
          events.push(event);
          if (event.type === last) return events;
        }
      }

      const assistantMessage = (id: string): LoopEvent => ({
        type: 'message_created',
        message: {
          id,
          role: 'assistant',
          timestamp: new Date(),
          content: { type: 'text', content: '', modelFamily: 'anthropic' },
        } as never,
      });

      /**
       * Rebuild what the client shows from the attach events, with the rules
       * of GremlinSession (a `loop_ended` for a loop other than the tracked
       * one is stale) and useChat (snapshots replace, deltas apply, an
       * assistant `message_created` and `loop_ended` clear).
       */
      function reassemble(events: LoopEvent[]): {
        streaming: RenderingBlockGroup[];
        tool: ToolGroupsState | undefined;
      } {
        let streaming: RenderingBlockGroup[] = [];
        let tool: ToolGroupsState | undefined;
        let loopId: string | null = null;
        for (const e of events) {
          switch (e.type) {
            case 'loop_started':
              loopId = e.loopId;
              break;
            case 'loop_ended':
              if (loopId !== null && e.loopId !== loopId) break;
              loopId = null;
              streaming = [];
              tool = undefined;
              break;
            case 'streaming_snapshot':
              streaming = e.groups;
              break;
            case 'streaming_delta':
              streaming = applyStreamingGroupsOps(streaming, e.ops);
              break;
            case 'message_created':
              if (e.message.role === 'assistant') streaming = [];
              break;
            case 'tool_groups_snapshot':
              tool = {
                infoGroup: e.infoGroup,
                accumulatedGroups: e.accumulatedGroups,
                streamingGroups: e.streamingGroups,
              };
              break;
            case 'tool_groups_delta':
              tool = applyGroupsDelta(tool, e.delta);
              break;
          }
        }
        return { streaming, tool };
      }

      it('does not replay streaming deltas already folded into the streaming_snapshot', async () => {
        const chatId = 'c_race';
        vi.mocked(storage.getChat).mockResolvedValue(mkChat(chatId, 'p1'));
        // The loop keeps streaming while attachChat reads storage: these
        // deltas are queued for the subscriber AND folded into the cache
        // the snapshot is read from.
        vi.mocked(storage.getMessages).mockImplementation(async () => {
          server.registry.broadcastChatEvent(chatId, appendOp('lo'));
          server.registry.broadcastChatEvent(chatId, appendOp(' wor'));
          return [];
        });
        server.registry.broadcastChatEvent(chatId, startReply('Hel'));

        const gen = server.handleStream('attachChat', { chatId });
        const events = await readUntil(gen, 'streaming_snapshot');
        expect(events.at(-1)).toEqual({
          type: 'streaming_snapshot',
          groups: textGroups('Hello wor'),
        });

        // Live after the snapshot: must still arrive.
        server.registry.broadcastChatEvent(chatId, appendOp('ld'));
        server.registry.broadcastChatEvent(chatId, { type: 'first_chunk' });
        events.push((await gen.next()).value as LoopEvent);
        events.push((await gen.next()).value as LoopEvent);
        expect(events.slice(-2).map(e => e.type)).toEqual(['streaming_delta', 'first_chunk']);

        expect(reassemble(events).streaming).toEqual(textGroups('Hello world'));
        expect(server.registry.getStreamingGroups(chatId)).toEqual(textGroups('Hello world'));

        await gen.return(undefined);
      });

      it('does not replay minion tool_groups_delta already folded into the tool_groups_snapshot', async () => {
        const chatId = 'c_race_minion';
        vi.mocked(storage.getChat).mockResolvedValue(mkChat(chatId, 'p1'));
        vi.mocked(storage.getMessages).mockImplementation(async () => {
          server.registry.broadcastChatEvent(chatId, toolAppend('ni'));
          server.registry.broadcastChatEvent(chatId, toolAppend('on'));
          return [];
        });
        seedMinion(chatId, 'Mi');

        const gen = server.handleStream('attachChat', { chatId });
        const events = await readUntil(gen, 'snapshot_complete');
        server.registry.broadcastChatEvent(chatId, toolAppend(' works'));
        events.push((await gen.next()).value as LoopEvent);
        expect(events.at(-1)).toEqual(toolAppend(' works'));

        expect(reassemble(events).tool?.streamingGroups).toEqual(textGroups('Minion works'));
        expect(
          server.registry.getPendingToolResults(chatId)[0].groupsState?.streamingGroups
        ).toEqual(textGroups('Minion works'));

        await gen.return(undefined);
      });

      it('reads both caches and takes the queue in one step, so deltas sent mid-replay arrive exactly once', async () => {
        // The replay suspends at every yield. Deltas broadcast while it sits
        // on the first `pending_tool_result` are newer than both caches and
        // the queue taken with them, so they must be drained, once. Reading
        // either cache or taking the queue after a yield would duplicate or
        // lose them.
        const chatId = 'c_race_both';
        vi.mocked(storage.getChat).mockResolvedValue(mkChat(chatId, 'p1'));
        vi.mocked(storage.getMessages).mockResolvedValue([]);
        seedMinion(chatId, 'Mi');
        server.registry.broadcastChatEvent(chatId, startReply('Hel'));

        const gen = server.handleStream('attachChat', { chatId });
        const events: LoopEvent[] = [];
        while (events.at(-1)?.type !== 'pending_tool_result') {
          events.push((await gen.next()).value as LoopEvent);
        }
        server.registry.broadcastChatEvent(chatId, appendOp('lo'));
        server.registry.broadcastChatEvent(chatId, toolAppend('nion'));

        events.push(...(await readUntil(gen, 'streaming_snapshot')));
        events.push((await gen.next()).value as LoopEvent);
        events.push((await gen.next()).value as LoopEvent);
        expect(events.slice(-2)).toEqual([appendOp('lo'), toolAppend('nion')]);

        const client = reassemble(events);
        expect(client.streaming).toEqual(textGroups('Hello'));
        expect(client.tool?.streamingGroups).toEqual(textGroups('Minion'));
        expect(server.registry.getStreamingGroups(chatId)).toEqual(textGroups('Hello'));
        expect(
          server.registry.getPendingToolResults(chatId)[0].groupsState?.streamingGroups
        ).toEqual(textGroups('Minion'));

        await gen.return(undefined);
      });

      it('replays the loop the caches belong to when loops change hands mid-replay', async () => {
        // Loop A is mid-reply at the snapshot read. While the replay sits on
        // the synthetic loop_started, A ends and B starts streaming. The
        // snapshot must still be A's (it was read together with the running
        // loop), so A's live loop_ended clears it and B's deltas, all newer
        // than the snapshot, rebuild B's reply from its reset.
        const chatId = 'c_race_handover';
        vi.mocked(storage.getChat).mockResolvedValue(mkChat(chatId, 'p1'));
        vi.mocked(storage.getMessages).mockResolvedValue([]);
        registerLoop('loop_A', chatId);
        server.registry.broadcastChatEvent(chatId, startReply('A says'));

        const gen = server.handleStream('attachChat', { chatId });
        const events: LoopEvent[] = [];
        while (events.at(-1)?.type !== 'loop_started') {
          events.push((await gen.next()).value as LoopEvent);
        }
        expect(events.at(-1)).toMatchObject({ loopId: 'loop_A' });

        server.registry.broadcastChatEvent(chatId, {
          type: 'loop_ended',
          loopId: 'loop_A',
          status: 'complete',
        });
        server.registry.end('loop_A', 'complete');
        registerLoop('loop_B', chatId);
        server.registry.broadcastChatEvent(chatId, { type: 'loop_started', loopId: 'loop_B' });
        server.registry.broadcastChatEvent(chatId, startReply('B says'));

        events.push(...(await readUntil(gen, 'streaming_snapshot')));
        expect(events.at(-1)).toEqual({
          type: 'streaming_snapshot',
          groups: textGroups('A says'),
        });
        for (let i = 0; i < 3; i++) events.push((await gen.next()).value as LoopEvent);
        server.registry.broadcastChatEvent(chatId, appendOp(' hi'));
        events.push((await gen.next()).value as LoopEvent);

        expect(reassemble(events).streaming).toEqual(textGroups('B says hi'));
        expect(server.registry.getStreamingGroups(chatId)).toEqual(textGroups('B says hi'));

        await gen.return(undefined);
      });

      it('leaves a stale loop_ended for the client to drop when the snapshot already shows the next loop', async () => {
        // A ends and B starts while attachChat reads storage. The snapshot
        // shows B; A's queued loop_ended is still replayed after the
        // synthetic loop_started (GremlinSession drops it because it tracks B
        // by then), and B's folded deltas aren't.
        const chatId = 'c_race_stale_end';
        vi.mocked(storage.getChat).mockResolvedValue(mkChat(chatId, 'p1'));
        registerLoop('loop_A', chatId);
        server.registry.broadcastChatEvent(chatId, startReply('A says'));
        vi.mocked(storage.getMessages).mockImplementation(async () => {
          server.registry.broadcastChatEvent(chatId, {
            type: 'loop_ended',
            loopId: 'loop_A',
            status: 'complete',
          });
          server.registry.end('loop_A', 'complete');
          registerLoop('loop_B', chatId);
          server.registry.broadcastChatEvent(chatId, { type: 'loop_started', loopId: 'loop_B' });
          server.registry.broadcastChatEvent(chatId, startReply('B says'));
          return [];
        });

        const gen = server.handleStream('attachChat', { chatId });
        const events = await readUntil(gen, 'snapshot_complete');
        expect(events.find(e => e.type === 'loop_started')).toMatchObject({ loopId: 'loop_B' });
        server.registry.broadcastChatEvent(chatId, appendOp(' hi'));
        const drained: LoopEvent[] = [];
        for (let i = 0; i < 4; i++) drained.push((await gen.next()).value as LoopEvent);
        expect(drained.map(e => e.type)).toEqual([
          'loop_ended',
          'loop_started',
          'streaming_snapshot',
          'streaming_delta',
        ]);

        expect(reassemble([...events, ...drained]).streaming).toEqual(textGroups('B says hi'));

        await gen.return(undefined);
      });

      it("replays an earlier iteration's queued assistant message before the streaming_snapshot", async () => {
        // Iteration 1 ends and iteration 2 starts while attachChat reads
        // storage, so the snapshot holds iteration 2. Iteration 1's queued
        // assistant message clears the client's bubble; replayed after the
        // snapshot it would blank iteration 2 until its next delta.
        const chatId = 'c_race_iteration';
        vi.mocked(storage.getChat).mockResolvedValue(mkChat(chatId, 'p1'));
        server.registry.broadcastChatEvent(chatId, startReply('First'));
        vi.mocked(storage.getMessages).mockImplementation(async () => {
          server.registry.broadcastChatEvent(chatId, assistantMessage('msg_iter1'));
          server.registry.broadcastChatEvent(chatId, startReply('Second'));
          return [];
        });

        const gen = server.handleStream('attachChat', { chatId });
        const events = await readUntil(gen, 'streaming_snapshot');
        expect(events.slice(-3).map(e => e.type)).toEqual([
          'snapshot_complete',
          'message_created',
          'streaming_snapshot',
        ]);
        expect(reassemble(events).streaming).toEqual(textGroups('Second'));

        // Nothing else was queued: the next event is live.
        server.registry.broadcastChatEvent(chatId, appendOp(' turn'));
        events.push((await gen.next()).value as LoopEvent);
        expect(reassemble(events).streaming).toEqual(textGroups('Second turn'));

        await gen.return(undefined);
      });

      it('keeps an assistant message broadcast mid-replay behind the streaming_snapshot', async () => {
        // Iteration 2 ends while the replay sits on `lock_state_changed`,
        // after the cache read. The snapshot is iteration 2's reply, so its
        // assistant message must land after it and clear it.
        const chatId = 'c_race_iteration_live';
        vi.mocked(storage.getChat).mockResolvedValue(mkChat(chatId, 'p1'));
        vi.mocked(storage.getMessages).mockResolvedValue([]);
        server.registry.broadcastChatEvent(chatId, startReply('Second'));

        const gen = server.handleStream('attachChat', { chatId });
        const events = await readUntil(gen, 'lock_state_changed');
        server.registry.broadcastChatEvent(chatId, assistantMessage('msg_iter2'));
        events.push(...(await readUntil(gen, 'message_created')));

        expect(events.slice(-3).map(e => e.type)).toEqual([
          'snapshot_complete',
          'streaming_snapshot',
          'message_created',
        ]);
        expect(reassemble(events).streaming).toEqual([]);

        await gen.return(undefined);
      });
    });

    it('attachChat omits streaming_snapshot when no turn is mid-stream', async () => {
      const chat = mkChat('c_nostream', 'p1');
      vi.mocked(storage.getChat).mockResolvedValue(chat);
      vi.mocked(storage.getMessages).mockResolvedValue([]);

      const gen = server.handleStream('attachChat', { chatId: 'c_nostream' });
      await gen.next(); // chat_updated
      await gen.next(); // lock_state_changed
      await gen.next(); // queue_updated
      const marker = await gen.next();
      expect(marker.value).toMatchObject({ type: 'snapshot_complete' });
      // No cached streaming groups → the next event is the first live one.
      server.registry.broadcastChatEvent('c_nostream', { type: 'first_chunk' });
      const next = await gen.next();
      expect(next.value).toEqual({ type: 'first_chunk' });

      await gen.return(undefined);
    });

    it('attachChat replay yields one placeholder per message id even when multiple toolUseIds share it', async () => {
      // Parallel tool execution: one placeholder message covers multiple
      // tool_use_ids. The replay must emit ONE pending_tool_result event
      // (frontend de-dupes by message id) followed by N tool_block_updates.
      const chat = mkChat('c_parallel', 'p1');
      vi.mocked(storage.getChat).mockResolvedValue(chat);
      vi.mocked(storage.getMessages).mockResolvedValue([]);

      server.registry.broadcastChatEvent('c_parallel', {
        type: 'pending_tool_result',
        message: {
          id: 'msg_parallel',
          role: 'user',
          timestamp: new Date(),
          content: {
            type: 'text',
            content: '',
            modelFamily: 'anthropic',
            toolResults: [
              { type: 'tool_result', tool_use_id: 'tu_1', name: 'minion', content: '' },
              { type: 'tool_result', tool_use_id: 'tu_2', name: 'minion', content: '' },
            ],
          },
        } as never,
      });
      server.registry.broadcastChatEvent('c_parallel', {
        type: 'tool_block_update',
        toolUseId: 'tu_1',
        block: { status: 'running' },
      });
      server.registry.broadcastChatEvent('c_parallel', {
        type: 'tool_block_update',
        toolUseId: 'tu_2',
        block: { status: 'running' },
      });

      const gen = server.handleStream('attachChat', { chatId: 'c_parallel' });
      const events: unknown[] = [];
      for (let i = 0; i < 7; i++) {
        const r = await gen.next();
        events.push(r.value);
      }
      const types = (events as { type: string }[]).map(e => e.type);
      // chat_updated, pending_tool_result, tool_block_update, tool_block_update,
      // lock_state_changed, queue_updated, snapshot_complete
      expect(types).toEqual([
        'chat_updated',
        'pending_tool_result',
        'tool_block_update',
        'tool_block_update',
        'lock_state_changed',
        'queue_updated',
        'snapshot_complete',
      ]);
      // Only ONE pending_tool_result, not two — the message id de-duped.
      const pendingCount = types.filter(t => t === 'pending_tool_result').length;
      expect(pendingCount).toBe(1);
      await gen.return(undefined);
    });

    it('attachChat does not synthesize loop_started when no loop is running on the chat', async () => {
      // Sanity check: a chat with no running loop should go straight from
      // the message snapshot to `snapshot_complete`, no synthetic event.
      const chat = mkChat('c4', 'p1');
      vi.mocked(storage.getChat).mockResolvedValue(chat);
      vi.mocked(storage.getMessages).mockResolvedValue([]);

      // Register a running loop on a *different* chat — should not match.
      server.registry.register(
        {
          loopId: 'loop_other_chat',
          chatId: 'c_other',
          startedAt: Date.now(),
          status: 'running',
          apiDefinitionId: 'api_1',
          modelId: 'm1',
        },
        new AbortController()
      );

      const gen = server.handleStream('attachChat', { chatId: 'c4' });
      const first = await gen.next();
      expect(first.value).toMatchObject({ type: 'chat_updated', chat: { id: 'c4' } });
      const lockEvent = await gen.next();
      expect(lockEvent.value).toMatchObject({ type: 'lock_state_changed', locked: false });
      const queueEvent = await gen.next();
      expect(queueEvent.value).toMatchObject({ type: 'queue_updated', items: [], paused: false });
      const second = await gen.next();
      expect(second.value).toMatchObject({ type: 'snapshot_complete' });

      await gen.return(undefined);
    });

    it('attachChat throws CHAT_NOT_FOUND when the chat is missing', async () => {
      vi.mocked(storage.getChat).mockResolvedValue(null);
      const gen = server.handleStream('attachChat', { chatId: 'missing' });
      await expect(gen.next()).rejects.toMatchObject({ code: 'CHAT_NOT_FOUND' });
    });

    it('attachChat with knownMessageIds skips matched prefix and yields partial_reconsolidate', async () => {
      const chat = mkChat('c_partial', 'p1');
      const msgs = Array.from({ length: 5 }, (_, i) => ({
        id: `m${i}`,
        role: 'user' as const,
        content: { type: 'text' as const, content: `msg ${i}` },
        timestamp: new Date(),
      }));
      vi.mocked(storage.getChat).mockResolvedValue(chat);
      vi.mocked(storage.getMessages).mockResolvedValue(msgs);

      // Client knows the last 3 messages (m2, m3, m4)
      const gen = server.handleStream('attachChat', {
        chatId: 'c_partial',
        knownMessageIds: ['m2', 'm3', 'm4'],
      });

      const events: unknown[] = [];
      // chat_updated + partial_reconsolidate + 0 remaining messages + lock_state + queue_updated + snapshot_complete = 5 events
      for (let i = 0; i < 5; i++) {
        const r = await gen.next();
        events.push(r.value);
      }

      expect(events[0]).toMatchObject({ type: 'chat_updated' });
      expect(events[1]).toMatchObject({
        type: 'partial_reconsolidate',
        lastMatchedMessageId: 'm4',
      });
      // No message_created events — all 3 known IDs matched, and there are no messages after m4
      expect(events[2]).toMatchObject({ type: 'lock_state_changed' });
      expect(events[3]).toMatchObject({ type: 'queue_updated', items: [], paused: false });
      expect(events[4]).toMatchObject({ type: 'snapshot_complete' });
      await gen.return(undefined);
    });

    it('attachChat partial reconsolidation yields messages after the matched prefix', async () => {
      const chat = mkChat('c_partial2', 'p1');
      const msgs = Array.from({ length: 6 }, (_, i) => ({
        id: `m${i}`,
        role: 'user' as const,
        content: { type: 'text' as const, content: `msg ${i}` },
        timestamp: new Date(),
      }));
      vi.mocked(storage.getChat).mockResolvedValue(chat);
      vi.mocked(storage.getMessages).mockResolvedValue(msgs);

      // Client knows m1 and m2, but not m3-m5 (added during disconnect)
      const gen = server.handleStream('attachChat', {
        chatId: 'c_partial2',
        knownMessageIds: ['m1', 'm2'],
      });

      const events: unknown[] = [];
      // chat_updated + partial_reconsolidate + 3 new messages (m3,m4,m5) + lock_state + queue_updated + snapshot_complete = 8
      for (let i = 0; i < 8; i++) {
        const r = await gen.next();
        events.push(r.value);
      }

      expect(events[0]).toMatchObject({ type: 'chat_updated' });
      expect(events[1]).toMatchObject({
        type: 'partial_reconsolidate',
        lastMatchedMessageId: 'm2',
      });
      expect(events[2]).toMatchObject({ type: 'message_created', message: { id: 'm3' } });
      expect(events[3]).toMatchObject({ type: 'message_created', message: { id: 'm4' } });
      expect(events[4]).toMatchObject({ type: 'message_created', message: { id: 'm5' } });
      expect(events[5]).toMatchObject({ type: 'lock_state_changed' });
      expect(events[6]).toMatchObject({ type: 'queue_updated', items: [], paused: false });
      expect(events[7]).toMatchObject({ type: 'snapshot_complete' });
      await gen.return(undefined);
    });

    it('attachChat falls back to full snapshot when knownMessageIds[0] not found', async () => {
      const chat = mkChat('c_fallback', 'p1');
      const msgs = [
        {
          id: 'm0',
          role: 'user' as const,
          content: { type: 'text' as const, content: 'hi' },
          timestamp: new Date(),
        },
        {
          id: 'm1',
          role: 'user' as const,
          content: { type: 'text' as const, content: 'there' },
          timestamp: new Date(),
        },
      ];
      vi.mocked(storage.getChat).mockResolvedValue(chat);
      vi.mocked(storage.getMessages).mockResolvedValue(msgs);

      const gen = server.handleStream('attachChat', {
        chatId: 'c_fallback',
        knownMessageIds: ['unknown_id', 'm1'],
      });

      const events: unknown[] = [];
      // chat_updated + 2 messages (full) + lock_state + queue_updated + snapshot_complete = 6
      for (let i = 0; i < 6; i++) {
        const r = await gen.next();
        events.push(r.value);
      }

      expect(events[0]).toMatchObject({ type: 'chat_updated' });
      // No partial_reconsolidate — full snapshot
      expect(events[1]).toMatchObject({ type: 'message_created', message: { id: 'm0' } });
      expect(events[2]).toMatchObject({ type: 'message_created', message: { id: 'm1' } });
      expect(events[3]).toMatchObject({ type: 'lock_state_changed' });
      expect(events[4]).toMatchObject({ type: 'queue_updated', items: [], paused: false });
      expect(events[5]).toMatchObject({ type: 'snapshot_complete' });
      await gen.return(undefined);
    });

    it('attachChat partial walk stops at first ID mismatch', async () => {
      const chat = mkChat('c_mismatch', 'p1');
      const msgs = Array.from({ length: 5 }, (_, i) => ({
        id: `m${i}`,
        role: 'user' as const,
        content: { type: 'text' as const, content: `msg ${i}` },
        timestamp: new Date(),
      }));
      vi.mocked(storage.getChat).mockResolvedValue(chat);
      vi.mocked(storage.getMessages).mockResolvedValue(msgs);

      // Client knows m1, then has a divergent ID (e.g., message was replaced)
      const gen = server.handleStream('attachChat', {
        chatId: 'c_mismatch',
        knownMessageIds: ['m1', 'replaced_m2', 'm3'],
      });

      const events: unknown[] = [];
      // chat_updated + partial_reconsolidate(m1) + m2,m3,m4 + lock_state + queue_updated + snapshot_complete = 8
      for (let i = 0; i < 8; i++) {
        const r = await gen.next();
        events.push(r.value);
      }

      expect(events[0]).toMatchObject({ type: 'chat_updated' });
      // Walk stops at m1 (first mismatch at m2)
      expect(events[1]).toMatchObject({
        type: 'partial_reconsolidate',
        lastMatchedMessageId: 'm1',
      });
      expect(events[2]).toMatchObject({ type: 'message_created', message: { id: 'm2' } });
      expect(events[3]).toMatchObject({ type: 'message_created', message: { id: 'm3' } });
      expect(events[4]).toMatchObject({ type: 'message_created', message: { id: 'm4' } });
      expect(events[5]).toMatchObject({ type: 'lock_state_changed' });
      expect(events[6]).toMatchObject({ type: 'queue_updated', items: [], paused: false });
      expect(events[7]).toMatchObject({ type: 'snapshot_complete' });
      await gen.return(undefined);
    });

    it('exportData dispatch reaches the runner and yields a done event', async () => {
      // Stub a tiny adapter that yields one empty page per table so the
      // export runner emits just the CSV header + done.
      const fakeAdapter = {
        exportPaginated: vi.fn(async () => ({ rows: [], hasMore: false })),
      };
      (storage as unknown as { getAdapter: () => unknown }).getAdapter = () => fakeAdapter;

      const events: unknown[] = [];
      for await (const env of new (await import('../transports/inProcess')).InProcessTransport(
        server
      ).stream('exportData', {})) {
        events.push(env);
      }
      // We expect a stream_event with type:'done' followed by a stream_end.
      const lastEvent = events.at(-2);
      expect(lastEvent).toMatchObject({
        kind: 'stream_event',
        event: { type: 'done', mimeType: expect.stringContaining('text/csv') },
      });
      expect(events.at(-1)).toMatchObject({ kind: 'stream_end', status: 'complete' });
    });

    it('importData dispatch surfaces parser errors as stream_end {error}', async () => {
      // The runner only needs `getAdapter` to exist; the import will fail at
      // header validation because we're feeding it garbage bytes.
      (storage as unknown as { getAdapter: () => unknown }).getAdapter = () => ({
        batchSave: vi.fn(),
        get: vi.fn(),
      });

      const transport = new (await import('../transports/inProcess')).InProcessTransport(server);
      const data = new TextEncoder().encode('not,a,valid,csv,header,oops\n');
      await expect(async () => {
        for await (const _env of transport.stream('importData', {
          data,
          sourceCEK: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          mode: 'merge',
        })) {
          void _env;
        }
      }).rejects.toThrow(/Invalid CSV header/);
    });
  });

  describe('startLoop background errors', () => {
    function collectChatEvents(chatId: string): LoopEvent[] {
      const events: LoopEvent[] = [];
      const broadcast = deps.loopRegistry.broadcastChatEvent.bind(deps.loopRegistry);
      vi.spyOn(deps.loopRegistry, 'broadcastChatEvent').mockImplementation((id, event) => {
        if (id === chatId) events.push(event);
        broadcast(id, event);
      });
      return events;
    }

    async function settle(): Promise<void> {
      for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0));
    }

    it("broadcasts the runner's own loop_ended once when the loop throws after it", async () => {
      const events = collectChatEvents('c1');
      vi.spyOn(ChatRunner.prototype, 'run').mockImplementation(
        async function* (_params, _abort, loopId) {
          yield { type: 'loop_started', loopId };
          yield { type: 'loop_ended', loopId, status: 'error', detail: 'boom' };
          throw new Error('boom');
        }
      );

      const { loopId } = (await server.handleRequest('startLoop', {
        chatId: 'c1',
        mode: 'send',
        content: 'hi',
      })) as { loopId: string };
      await settle();

      const ended = events.filter(e => e.type === 'loop_ended');
      expect(ended).toEqual([{ type: 'loop_ended', loopId, status: 'error', detail: 'boom' }]);
    });

    it('synthesizes loop_ended when the loop throws before yielding one', async () => {
      const events = collectChatEvents('c1');
      vi.spyOn(ChatRunner.prototype, 'run').mockImplementation(
        async function* (_params, _abort, loopId) {
          yield { type: 'loop_started', loopId };
          throw new Error('storage gone');
        }
      );

      const { loopId } = (await server.handleRequest('startLoop', {
        chatId: 'c1',
        mode: 'send',
        content: 'hi',
      })) as { loopId: string };
      await settle();

      expect(events.filter(e => e.type === 'loop_ended')).toEqual([
        { type: 'loop_ended', loopId, status: 'error', detail: 'storage gone' },
      ]);
    });
  });

  describe('active loops', () => {
    it('listActiveLoops returns an empty list initially', async () => {
      const loops = await server.handleRequest('listActiveLoops', {});
      expect(loops).toEqual([]);
    });

    it('abortLoop throws LOOP_NOT_FOUND for unknown id', async () => {
      await expect(server.handleRequest('abortLoop', { loopId: 'missing' })).rejects.toMatchObject({
        code: 'LOOP_NOT_FOUND',
      });
    });

    it('abortLoop succeeds when the registry has the loop', async () => {
      server.registry.register(
        {
          loopId: 'live',
          chatId: 'c1',
          startedAt: Date.now(),
          status: 'running',
          apiDefinitionId: 'api_1',
          modelId: 'm1',
        },
        new AbortController()
      );
      const result = await server.handleRequest('abortLoop', { loopId: 'live' });
      expect(result).toEqual({ ok: true });
    });

    it('softStopLoop sets the registry flag and succeeds', async () => {
      server.registry.register(
        {
          loopId: 'soft',
          chatId: 'c1',
          startedAt: Date.now(),
          status: 'running',
          apiDefinitionId: 'api_1',
          modelId: 'm1',
        },
        new AbortController()
      );
      expect(server.registry.isSoftStopRequested('soft')).toBe(false);
      const result = await server.handleRequest('softStopLoop', { loopId: 'soft' });
      expect(result).toEqual({ ok: true });
      expect(server.registry.isSoftStopRequested('soft')).toBe(true);
    });

    it('softStopLoop throws LOOP_NOT_FOUND for unknown id', async () => {
      await expect(
        server.handleRequest('softStopLoop', { loopId: 'missing' })
      ).rejects.toMatchObject({ code: 'LOOP_NOT_FOUND' });
    });
  });

  describe('previewChatRequest', () => {
    const buildRequest = vi.fn();
    const userMsg = (id: string): Message<unknown> => ({
      id,
      role: 'user',
      content: { type: 'text', content: id },
      timestamp: new Date(0),
    });
    const assistantMsg = (id: string): Message<unknown> => ({
      id,
      role: 'assistant',
      content: { type: 'text', content: id },
      timestamp: new Date(0),
    });
    const toolResultMsg = (id: string): Message<unknown> => ({
      id,
      role: 'user',
      content: {
        type: 'text',
        content: '',
        toolResults: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
      },
      timestamp: new Date(0),
    });

    beforeEach(() => {
      buildRequest.mockReset();
      buildRequest.mockResolvedValue({ call: 'sdk.send', params: { model: 'model_1' } });
      (deps.apiService as unknown as { buildRequest: unknown }).buildRequest = buildRequest;
      deps.createVfsAdapter = vi.fn() as unknown as CreateVfsAdapter;
      (storage as unknown as { getModel: unknown }).getModel = vi.fn(async () => ({
        id: 'model_1',
        name: 'Model 1',
        apiType: 'chatgpt',
      }));
      vi.mocked(storage.getChat).mockResolvedValue({
        ...mkChat('c1', 'p1'),
        checkpointMessageIds: ['a1', 'a2'],
      });
      vi.mocked(storage.getProject).mockResolvedValue({
        ...mkProject('p1'),
        apiDefinitionId: 'api1',
        modelId: 'model_1',
        systemPrompt: 'Be brief.',
        preFillResponse: 'PRE',
        enabledTools: ['checkpoint'],
      });
      vi.mocked(storage.getAPIDefinition).mockResolvedValue(mkAPIDef('api1'));
      vi.mocked(storage.getMessages).mockResolvedValue([
        userMsg('u1'),
        assistantMsg('a1'),
        toolResultMsg('r1'),
        assistantMsg('a2'),
      ]);
    });

    const preview = (uptoMessageId: string) =>
      server.handleRequest('previewChatRequest', { chatId: 'c1', uptoMessageId });

    it('builds from the context ending at the message, for the chat provider and model', async () => {
      const result = await preview('r1');

      const [messages, modelId, apiDef, options] = buildRequest.mock.calls[0];
      expect(messages.map((m: Message<unknown>) => m.id)).toEqual(['u1', 'a1', 'r1']);
      expect(modelId).toBe('model_1');
      expect(apiDef.id).toBe('api1');
      expect(options.systemPrompt).toBe('Be brief.');
      expect(options.cacheRoutingKey).toMatch(/^[0-9a-f]{64}$/);
      expect(result).toEqual({
        apiType: 'chatgpt',
        modelId: 'model_1',
        call: 'sdk.send',
        headers: undefined,
        json: '{\n  "model": "model_1"\n}',
      });
    });

    it('sends the prefill only when the context ends on a user turn', async () => {
      await preview('u1');
      await preview('r1');

      expect(buildRequest.mock.calls[0][3].preFillResponse).toBe('PRE');
      expect(buildRequest.mock.calls[1][3].preFillResponse).toBeUndefined();
    });

    it('ignores checkpoints that come after the message', async () => {
      await preview('r1');
      await preview('a2');

      expect(buildRequest.mock.calls[0][3].checkpointMessageId).toBe('a1');
      expect(buildRequest.mock.calls[1][3].checkpointMessageId).toBe('a2');
    });

    it('encodes binary fields as $bytes', async () => {
      buildRequest.mockResolvedValue({
        call: 'new ConverseStreamCommand',
        params: { image: { bytes: new Uint8Array([1, 2, 3]) } },
      });

      const { json } = await preview('u1');

      expect(JSON.parse(json)).toEqual({ image: { bytes: { $bytes: 'AQID' } } });
    });

    it('rejects a message that is not in the chat', async () => {
      await expect(preview('nope')).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
      expect(buildRequest).not.toHaveBeenCalled();
    });

    it('rejects providers that replay no context', async () => {
      buildRequest.mockResolvedValue(undefined);

      await expect(preview('u1')).rejects.toMatchObject({
        code: 'INVALID_PARAMS',
        message: expect.stringContaining('chatgpt provider'),
      });
    });
  });

  describe('getJsEngineSupport', () => {
    const support: JsEngineSupportMap = {
      'v8-jail': { supported: false, reason: "koffi isn't installed", fix: [], layers: [] },
      'v8-isolate': { supported: true, layers: [{ id: 'isolate', on: true }] },
      'v8-unsandboxed': { supported: true, layers: [] },
    };

    function fakeRuntime(): JsEngineRuntime {
      return {
        getSupport: vi.fn(async () => support),
        acquireHost: vi.fn(),
        dispose: vi.fn(),
      };
    }

    it('answers every V8 mode with "server mode only" without a runtime', async () => {
      const result = await server.handleRequest('getJsEngineSupport', {});
      expect(result).toEqual({ support: serverModeOnlySupport() });
      expect(result.support['v8-isolate'].reason).toBe(SERVER_MODE_ONLY_REASON);
    });

    it("forwards to the runtime's probe, passing recheck through", async () => {
      const jsEngines = fakeRuntime();
      const withRuntime = new GremlinServer({ ...deps, jsEngines });

      expect(await withRuntime.handleRequest('getJsEngineSupport', {})).toEqual({ support });
      expect(await withRuntime.handleRequest('getJsEngineSupport', { recheck: true })).toEqual({
        support,
      });
      expect(vi.mocked(jsEngines.getSupport).mock.calls).toEqual([[false], [true]]);
    });

    it('needs init', async () => {
      const dormant = new GremlinServer(null);
      await expect(dormant.handleRequest('getJsEngineSupport', {})).rejects.toMatchObject({
        code: 'NOT_INITIALIZED',
      });
    });

    it('puts the bootstrap runtime into the deps bundle init builds', async () => {
      const deferred = new GremlinServer(null);
      const jsEngines = fakeRuntime();
      deferred.setBootstrapStorageConfig({ type: 'local' });
      deferred.setBootstrapAdapterFactories({
        createStorageAdapter: () => new CachedStorageAdapter(new IndexedDBAdapter()),
        createVfsAdapter: vi.fn() as unknown as CreateVfsAdapter,
      });
      deferred.setBootstrapJsEngineRuntime(jsEngines);
      await deferred.handleRequest('init', {
        cek: 'abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrst',
      });

      expect(await deferred.handleRequest('getJsEngineSupport', { recheck: true })).toEqual({
        support,
      });
      expect(jsEngines.getSupport).toHaveBeenCalledWith(true);
    });
  });

  describe('getAgyUsage', () => {
    it('forwards agy definitions to apiService.getAccountUsage', async () => {
      const agyDef: APIDefinition = { ...mkAPIDef('agy1'), apiType: 'agy', apiKey: '' };
      const summary = {
        description: 'Quota summary',
        fetchedAt: 1700000000000,
        groups: [
          {
            name: 'Gemini Models',
            description: 'Gemini quota',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly',
                window: 'weekly',
                remainingFraction: 0.75,
                resetTime: '2026-12-10T00:00:00Z',
              },
            ],
          },
        ],
      };
      vi.mocked(storage.getAPIDefinition).mockResolvedValue(agyDef);
      vi.mocked(deps.apiService.getAccountUsage).mockResolvedValue(summary);

      const result = await server.handleRequest('getAgyUsage', { apiDefId: 'agy1' });

      expect(deps.apiService.getAccountUsage).toHaveBeenCalledWith(agyDef);
      expect(result).toEqual(summary);
    });

    it('throws INVALID_PARAMS when the definition is missing or not agy', async () => {
      vi.mocked(storage.getAPIDefinition).mockResolvedValue(null);
      await expect(
        server.handleRequest('getAgyUsage', { apiDefId: 'missing' })
      ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });

      vi.mocked(storage.getAPIDefinition).mockResolvedValue(mkAPIDef('api1'));
      await expect(server.handleRequest('getAgyUsage', { apiDefId: 'api1' })).rejects.toMatchObject(
        { code: 'INVALID_PARAMS', message: expect.stringMatching(/not an agy/) }
      );
    });
  });

  describe('agy lineage through clone, rollback and delete, on real storage', () => {
    let real: Awaited<ReturnType<typeof makeRealServer>>;
    let owners: ReturnType<typeof sessionOwners>;
    /** deleteProviderSession calls, each noting whether the deleted rows were gone by then. */
    let providerDeletes: Array<{ args: unknown[]; rowsGone: boolean }>;
    let rowsGone: () => Promise<boolean>;
    let failingSession: string | undefined;

    /**
     * The rule the delete GC follows: a session goes once no surviving chat or
     * minion chat names it, live or as a fork source. A chat hangs off its
     * project, a minion chat off its parent chat or minion.
     */
    function sessionOwners() {
      const rows = new Map<string, { parentId: string; sessions: string[] }>();
      return {
        add(id: string, parentId: string, row: Partial<Chat> | Partial<MinionChat>) {
          const sessions = [row.agySessionId, row.agyForkFromSessionId].filter(
            (session): session is string => !!session
          );
          rows.set(id, { parentId, sessions });
        },
        chatsOf: (projectId: string) =>
          [...rows].filter(([, row]) => row.parentId === projectId).map(([id]) => id),
        /** Drops the rows and every minion chat under them. */
        remove(ids: string[]) {
          const removed = new Set<string>();
          const visit = (id: string) => {
            if (removed.has(id) || !rows.has(id)) return;
            removed.add(id);
            for (const [childId, row] of rows) if (row.parentId === id) visit(childId);
          };
          ids.forEach(visit);
          const named = new Set([...removed].flatMap(id => rows.get(id)!.sessions));
          removed.forEach(id => rows.delete(id));
          const stillNamed = new Set([...rows.values()].flatMap(row => row.sessions));
          return { named: [...named], freed: [...named].filter(id => !stillNamed.has(id)).sort() };
        },
      };
    }

    const seedChat = async (
      id: string,
      projectId: string,
      fields: Partial<Chat> = {},
      messages: Message<unknown>[] = []
    ) => {
      for (const message of messages) await real.storage.saveMessage(id, message);
      await real.storage.saveChat({
        ...createTestChat({ id, projectId, messageCount: messages.length }),
        ...fields,
      });
      owners.add(id, projectId, fields);
    };
    const seedMinion = async (
      id: string,
      parentChatId: string,
      fields: Partial<MinionChat> = {},
      messages: Message<unknown>[] = []
    ) => {
      await real.storage.saveMinionChat({
        id,
        parentChatId,
        projectId: 'p1',
        createdAt: at(0),
        lastModifiedAt: at(0),
        ...fields,
      });
      for (const message of messages) await real.storage.saveMinionMessage(id, message);
      owners.add(id, parentChatId, fields);
    };
    // The order freed ids are sorted in
    const bySession = (x: unknown[], y: unknown[]) => (String(x[1]) < String(y[1]) ? -1 : 1);

    beforeEach(async () => {
      real = await makeRealServer();
      owners = sessionOwners();
      await real.storage.saveProject(createTestProject({ id: 'p1' }));
      await real.storage.saveProject(createTestProject({ id: 'p2' }));
      providerDeletes = [];
      rowsGone = async () => true;
      failingSession = undefined;
      vi.mocked(real.deps.apiService.deleteProviderSession).mockImplementation(async (...args) => {
        providerDeletes.push({ args, rowsGone: await rowsGone() });
        if (args[1] === failingSession) throw new Error('agy refused the delete');
      });
    });

    it('each delete retires exactly the sessions no surviving chat or minion names', async () => {
      await seedChat('root', 'p1', { agySessionId: 's-root' }, [
        human('u1', 1),
        agyReply('a1', 2, 'turn-1'),
        human('u2', 3),
        agyReply('a2', 4, 'turn-2'),
      ]);
      await seedMinion('m-agy', 'root', { agySessionId: 's-minion' }, [
        human('mu1', 1),
        agyReply('ma1', 2, 'mturn-1'),
      ]);
      await seedMinion('m-nested', 'm-agy', { agyForkFromSessionId: 's-nested' });
      await seedMinion('m-free', 'root', { agySessionId: 's-free' });
      await seedMinion('m-plain', 'root');
      await seedChat('plain', 'p1');
      await seedChat('std-source', 'p1', { agySessionId: 's-std' });
      await seedMinion('stand', 'standalone', { agyForkFromSessionId: 's-std' });
      await seedChat('leaky', 'p1', { agySessionId: 's-leak' });
      await seedChat('rolled', 'p1', {
        agyForkFromSessionId: 's-rolled',
        agyForkFromMessageId: null,
      });
      await seedChat('shared', 'p1', { agySessionId: 's-shared' });
      // A row naming a live session and a fork source: each counts on its own
      await seedChat('far', 'p2', { agySessionId: 's-far', agyForkFromSessionId: 's-shared' });
      await seedMinion('far-m', 'far');
      await seedMinion('far-nested', 'far-m', { agyForkFromSessionId: 's-nested' });
      await real.storage.saveProject(createTestProject({ id: 'p3' }));
      await seedChat('p3-chat', 'p3', { agySessionId: 's-p3' });
      // A chat row already gone, its minion chats left under its id
      await seedMinion('ghost-m', 'ghost', { agySessionId: 's-ghost' });
      owners.add('ghost', 'no project', {});

      // A running turn may be consuming the very fork a clone would copy
      startLoop(real.server.registry, 'root');
      await expect(
        real.server.handleRequest('cloneChat', { chatId: 'root' })
      ).rejects.toMatchObject({
        code: 'CHAT_BUSY',
      });
      real.server.registry.end('loop_root', 'complete');

      const { newChatId: cloneId } = await real.server.handleRequest('cloneChat', {
        chatId: 'root',
        upToMessageId: 'u2',
        forkMessageContent: 'try again',
      });
      const clone = await real.storage.getChat(cloneId);
      expect(clone).toMatchObject({
        projectId: 'p1',
        messageCount: 2,
        agyForkFromSessionId: 's-root',
        agyForkFromMessageId: 'turn-1',
        pendingState: { type: 'forkMessage', content: { message: 'try again' } },
      });
      expect(clone).not.toHaveProperty('agySessionId');
      owners.add(cloneId, 'p1', clone!);

      const copied = await real.storage.getMessages(cloneId);
      expect(copied.map(message => message.content)).toEqual([
        human('u1', 1).content,
        agyReply('a1', 2, 'turn-1').content,
      ]);
      await real.server.handleRequest('deleteMessageAndAfter', {
        chatId: cloneId,
        messageId: copied[1].id,
      });
      expect(idsOf(await real.storage.getMessages(cloneId))).toEqual([copied[0].id]);
      expect((await real.storage.getChat(cloneId))?.messageCount, 'recounted').toBe(1);

      const { newChatId: promotedId } = await real.server.handleRequest('cloneMinionChat', {
        minionChatId: 'm-agy',
        targetProjectId: 'p2',
      });
      const promoted = await real.storage.getChat(promotedId);
      expect(promoted).toMatchObject({
        projectId: 'p2',
        agyForkFromSessionId: 's-minion',
        agyForkFromMessageId: 'mturn-1',
      });
      owners.add(promotedId, 'p2', promoted!);

      const steps: Array<{
        label: string;
        method: 'deleteChat' | 'deleteProject';
        id: string;
        fault?: 'stale listing' | 'scan fails' | 'listing fails';
        failingSession?: string;
      }> = [
        { label: 'a chat without agy lineage', method: 'deleteChat', id: 'plain' },
        {
          label: 'a chat whose row is gone but not its minions',
          method: 'deleteChat',
          id: 'ghost',
        },
        { label: 'the source of a clone and a promoted minion', method: 'deleteChat', id: 'root' },
        {
          label: 'the clone, last to name its source, still in a lagging chat list',
          method: 'deleteChat',
          id: cloneId,
          fault: 'stale listing',
        },
        { label: 'a chat a standalone minion forks', method: 'deleteChat', id: 'std-source' },
        {
          label: 'a chat while the scan fails',
          method: 'deleteChat',
          id: 'leaky',
          fault: 'scan fails',
        },
        { label: 'a project another project forks', method: 'deleteProject', id: 'p1' },
        {
          label: 'a project whose chats cannot be listed',
          method: 'deleteProject',
          id: 'p3',
          fault: 'listing fails',
        },
        {
          label: 'the last project, one provider delete failing',
          method: 'deleteProject',
          id: 'p2',
          failingSession: 's-minion',
        },
      ];
      const scans = vi.spyOn(real.storage, 'getProjects');
      const listChats = real.storage.getChats.bind(real.storage);
      const chatLists = vi.spyOn(real.storage, 'getChats');
      for (const step of steps) {
        const { label, method, id, fault } = step;
        const { named, freed } = owners.remove(method === 'deleteChat' ? [id] : owners.chatsOf(id));
        providerDeletes = [];
        failingSession = step.failingSession;
        rowsGone =
          method === 'deleteChat'
            ? async () =>
                !(await real.storage.getChat(id)) &&
                (await real.storage.getMinionChats(id)).length === 0
            : async () => !(await real.storage.getProject(id));
        scans.mockClear();
        chatLists.mockImplementation(listChats);
        if (fault === 'scan fails') scans.mockRejectedValueOnce(new Error('storage locked'));
        if (fault === 'listing fails') chatLists.mockRejectedValueOnce(new Error('storage locked'));
        if (fault === 'stale listing') {
          const stale = (await real.storage.getChat(id))!;
          chatLists.mockImplementation(async projectId =>
            projectId === stale.projectId
              ? [...(await listChats(projectId)), stale]
              : listChats(projectId)
          );
        }

        const outcome = await outcomeOf(
          real.server.handleRequest(
            method,
            method === 'deleteChat' ? { chatId: id } : { projectId: id }
          )
        );

        expect.soft(outcome, label).toBe('ok');
        // A failed read keeps every session: one still named must never go,
        // and a session nobody can find any more only leaks
        const unreadable = fault === 'scan fails' || fault === 'listing fails';
        const retired = unreadable ? [] : freed;
        expect
          .soft(providerDeletes.map(call => call.args).sort(bySession), `${label}: retired`)
          .toEqual(retired.map(session => ['agy', session, { force: true }]));
        expect
          .soft(
            providerDeletes.filter(call => !call.rowsGone),
            `${label}: retired before the delete`
          )
          .toEqual([]);
        expect
          .soft(scans.mock.calls.length > 0, `${label}: reference scan`)
          .toBe(named.length > 0 && fault !== 'listing fails');
        if (method === 'deleteChat') {
          expect.soft(await real.storage.getChat(id), label).toBeNull();
          expect.soft(await real.storage.getMinionChats(id), label).toEqual([]);
        } else {
          expect.soft(await real.storage.getProject(id), label).toBeNull();
          expect.soft(await real.storage.getChats(id), label).toEqual([]);
        }
      }
    });

    it('deleteChat and deleteProject stop the running loops first and retire the session the stopped turn saved', async () => {
      for (const method of ['deleteChat', 'deleteProject'] as const) {
        await real.storage.saveProject(createTestProject({ id: 'p1' }));
        await seedChat('busy', 'p1', {
          agyForkFromSessionId: 'agy-src',
          agyForkFromMessageId: null,
        });
        providerDeletes = [];
        const root = startLoop(real.server.registry, 'busy');
        // A minion call of the chat registers under the same chat id, and unwinds at once
        const minion = startLoop(real.server.registry, 'busy', 'loop_minion', 'loop_busy');
        minion.signal.addEventListener('abort', () =>
          real.server.registry.end('loop_minion', 'aborted')
        );
        let rowAtAbort: Chat | null = null;
        root.signal.addEventListener('abort', () => {
          void (async () => {
            rowAtAbort = await real.storage.getChat('busy');
            // The aborted turn had just forked: the row adopts the fork first
            await real.storage.patchChat(
              'busy',
              { agySessionId: 'agy-forked' },
              { unset: ['agyForkFromSessionId', 'agyForkFromMessageId'] }
            );
            real.server.registry.end('loop_busy', 'aborted');
          })();
        });

        await real.server.handleRequest(
          method,
          method === 'deleteChat' ? { chatId: 'busy' } : { projectId: 'p1' }
        );

        expect.soft(rowAtAbort, `${method}: stopped before the delete`).toMatchObject({
          agyForkFromSessionId: 'agy-src',
        });
        expect.soft(minion.signal.aborted, `${method}: minion call stopped`).toBe(true);
        // force: a turn still holding the session is killed with it
        expect
          .soft(
            providerDeletes.map(call => call.args),
            method
          )
          .toEqual([['agy', 'agy-forked', { force: true }]]);
        expect.soft(await real.storage.getChat('busy'), method).toBeNull();
      }
    });
  });

  describe('minion rollback on real storage', () => {
    // Each test seeds the whole minion chat again, so one server serves them all
    let real: Awaited<ReturnType<typeof makeRealServer>>;
    beforeAll(async () => {
      real = await makeRealServer();
    });

    type MinionTurn = {
      id: string;
      kind: 'ask' | 'toolResult' | 'legacy' | 'reply' | 'failed';
      session?: string;
    };
    /**
     * One history for every provider: a reply from before replies were
     * stamped, finished replies around a failed one, and a user turn that
     * hands back tool results.
     */
    const MINION_HISTORY: MinionTurn[] = [
      { id: 'u1', kind: 'ask' },
      { id: 'a1', kind: 'legacy' },
      { id: 'u2', kind: 'ask' },
      { id: 'a2', kind: 'reply', session: 'old' },
      { id: 'u3', kind: 'ask' },
      { id: 'a3', kind: 'failed', session: 'live' },
      { id: 'u4', kind: 'toolResult' },
      { id: 'a4', kind: 'reply', session: 'live' },
    ];
    /** Where a savepoint moved off a deleted message may land. */
    const ENDS_RUN = new Set<MinionTurn['kind']>(['legacy', 'reply', 'toolResult']);

    interface MinionProvider {
      name: string;
      modelFamily: APIType;
      row: Partial<MinionChat>;
      /** Metadata on a stamped reply, finished or failed. */
      stamp: (turn: MinionTurn) => Message<unknown>['metadata'];
      /** Lineage fields after a rewind whose last kept finished stamped reply is `anchor`. */
      rewound: (anchor: MinionTurn | undefined) => Partial<MinionChat>;
      /** Refuses a cut that keeps a pre-stamp reply after the last anchor. */
      refusesBehindLegacy: boolean;
    }
    // The managed-loop providers share the rules. They differ in where the
    // next turn continues (claude-agent resumes the anchor in the session
    // that wrote it, agy forks the row's session after it) and in that agy
    // can't continue past a reply it never stamped.
    const MINION_PROVIDERS: MinionProvider[] = [
      {
        name: 'claude-agent',
        modelFamily: 'claude-agent',
        row: { claudeAgentSessionId: 'ca-live', claudeAgentResumeAt: 'stale' },
        stamp: turn => ({
          claudeAgentMessageUuid: `uuid-${turn.id}`,
          claudeAgentSessionId: `ca-${turn.session}`,
        }),
        rewound: anchor =>
          anchor
            ? {
                claudeAgentResumeAt: `uuid-${anchor.id}`,
                claudeAgentSessionId: `ca-${anchor.session}`,
              }
            : {},
        refusesBehindLegacy: false,
      },
      {
        name: 'agy',
        modelFamily: 'agy',
        row: { agySessionId: 'agy-live' },
        stamp: turn => ({ agyMessageId: `turn-${turn.id}` }),
        // A pending fork keeps its source and moves only the fork point
        rewound: anchor => ({
          agyForkFromSessionId: 'agy-live',
          agyForkFromMessageId: anchor ? `turn-${anchor.id}` : null,
        }),
        refusesBehindLegacy: true,
      },
      {
        name: 'agy without a session',
        modelFamily: 'agy',
        row: {},
        stamp: turn => ({ agyMessageId: `turn-${turn.id}` }),
        rewound: () => ({}),
        refusesBehindLegacy: false,
      },
      {
        name: 'API-provider',
        modelFamily: 'anthropic',
        row: {},
        stamp: () => undefined,
        rewound: () => ({}),
        refusesBehindLegacy: false,
      },
    ];
    const LINEAGE_FIELDS = [
      'claudeAgentSessionId',
      'claudeAgentResumeAt',
      'agySessionId',
      'agyForkFromSessionId',
      'agyForkFromMessageId',
      'savepoint',
    ] as const;
    const lineageOf = (row: MinionChat | null) =>
      Object.fromEntries(
        LINEAGE_FIELDS.filter(key => row && key in row).map(key => [key, row![key]])
      );

    const minionMessage = (
      provider: MinionProvider,
      turn: MinionTurn,
      minute: number
    ): Message<unknown> => {
      if (turn.kind === 'ask') return human(turn.id, minute);
      if (turn.kind === 'toolResult') {
        return {
          ...human(turn.id, minute),
          content: {
            type: 'text',
            content: '',
            toolResults: [{ type: 'tool_result', tool_use_id: `tool-${turn.id}`, content: 'done' }],
          },
        };
      }
      return {
        id: turn.id,
        role: 'assistant',
        content: {
          type: 'text',
          content: `answer ${turn.id}`,
          modelFamily: provider.modelFamily,
          stopReason: turn.kind === 'failed' ? 'error' : 'end_turn',
        },
        timestamp: at(minute),
        metadata: turn.kind === 'legacy' ? undefined : provider.stamp(turn),
      };
    };
    const seedMinionChat = async (provider: MinionProvider, fields: Partial<MinionChat> = {}) => {
      await real.storage.saveMinionChat({
        id: 'mc',
        parentChatId: 'parent',
        projectId: 'p1',
        createdAt: at(0),
        lastModifiedAt: at(0),
        ...provider.row,
        ...fields,
      });
      for (const [i, turn] of MINION_HISTORY.entries()) {
        await real.storage.saveMinionMessage('mc', minionMessage(provider, turn, i + 1));
      }
    };
    const minionIds = async () => idsOf(await real.storage.getMinionMessages('mc'));
    const rollBack = (messageId: string) =>
      outcomeOf(real.server.handleRequest('deleteMessageAndAfter', { chatId: 'mc', messageId }));
    /** Probes the minion hold without keeping it. */
    const holdIsFree = () => {
      const free = real.server.registry.acquireMinionChat('mc');
      if (free) real.server.registry.releaseMinionChat('mc');
      return free;
    };

    it.each(MINION_PROVIDERS)(
      '$name: rewinds a minion to its last finished stamped reply, one message at a time',
      async provider => {
        await seedMinionChat(provider, { savepoint: 'a4' });
        const rowWrites = vi.spyOn(real.storage, 'patchMinionChat');
        let expected: Record<string, unknown> = { ...provider.row, savepoint: 'a4' };
        let remaining = MINION_HISTORY.map(turn => turn.id);

        for (let cut = MINION_HISTORY.length - 1; cut >= 0; cut--) {
          const label = `${provider.name}: roll back to before ${MINION_HISTORY[cut].id}`;
          const kept = MINION_HISTORY.slice(0, cut);
          const anchorIndex = kept.findLastIndex(turn => turn.kind === 'reply');
          const refused =
            provider.refusesBehindLegacy &&
            kept.slice(anchorIndex + 1).some(turn => turn.kind === 'legacy');
          const before = expected;
          if (!refused) {
            const savepoint = remaining.slice(cut).includes(String(expected.savepoint))
              ? (kept.findLast(turn => ENDS_RUN.has(turn.kind))?.id ?? SAVEPOINT_START)
              : expected.savepoint;
            expected = { ...provider.rewound(kept[anchorIndex]), savepoint };
            remaining = kept.map(turn => turn.id);
          }
          rowWrites.mockClear();

          expect
            .soft(await rollBack(MINION_HISTORY[cut].id), label)
            .toBe(refused ? 'INVALID_PARAMS' : 'ok');
          expect.soft(await minionIds(), label).toEqual(remaining);
          expect.soft(lineageOf(await real.storage.getMinionChat('mc')), label).toEqual(expected);
          // One row write to repoint a managed session or move the savepoint;
          // none when there is neither
          const repoints = Object.keys(before).some(key => key !== 'savepoint');
          const writes = !refused && (repoints || expected.savepoint !== before.savepoint);
          expect.soft(rowWrites.mock.calls.length, `${label}: row writes`).toBe(writes ? 1 : 0);
        }
        rowWrites.mockRestore();
        expect(holdIsFree(), 'hold released').toBe(true);
      }
    );

    it('edits a minion only while idle, trims before rewinding, and gives the hold back', async () => {
      await seedMinionChat(MINION_PROVIDERS[1]);
      const deleteOne = (messageId: string) =>
        outcomeOf(
          real.server.handleRequest('deleteSingleMessage', { messageId, minionChatId: 'mc' })
        );
      const everyId = MINION_HISTORY.map(turn => turn.id);

      // The parent chat's loop may call the minion; its whole-row saves would undo an edit
      startLoop(real.server.registry, 'parent');
      expect.soft(await rollBack('u3'), 'parent chat running').toBe('CHAT_BUSY');
      expect.soft(await deleteOne('a4'), 'parent chat running').toBe('CHAT_BUSY');
      real.server.registry.end('loop_parent', 'complete');

      expect(real.server.registry.acquireMinionChat('mc')).toBe(true);
      expect.soft(await rollBack('u3'), 'a minion call holds it').toBe('CHAT_BUSY');
      expect.soft(await deleteOne('a4'), 'a minion call holds it').toBe('CHAT_BUSY');
      real.server.registry.releaseMinionChat('mc');
      expect(await minionIds()).toEqual(everyId);

      expect(await deleteOne('a4')).toBe('ok');
      expect(await rollBack('not-in-this-chat')).toBe('ok');
      expect(await minionIds()).toEqual(everyId.slice(0, -1));

      // A rewind write that never lands leaves agy holding the dropped turns,
      // never a fork point with kept turns after it
      let heldWhileWriting: boolean | undefined;
      vi.spyOn(real.storage, 'patchMinionChat').mockImplementationOnce(async () => {
        heldWhileWriting = !holdIsFree();
        throw new Error('disk full');
      });
      expect(await rollBack('u3')).toBe('disk full');
      expect(heldWhileWriting, 'no minion call can start mid-edit').toBe(true);
      expect(await minionIds()).toEqual(['u1', 'a1', 'u2', 'a2']);
      expect(lineageOf(await real.storage.getMinionChat('mc'))).toEqual({
        agySessionId: 'agy-live',
      });
      expect(holdIsFree(), 'hold released').toBe(true);
    });
  });

  describe('message queue RPCs, attachChat snapshot, auto-drain, and pause', () => {
    const settle = () => new Promise(resolve => setTimeout(resolve, 10));

    it('handles enqueueMessage, updateQueuedMessage, removeQueuedMessage, and clearMessageQueue RPCs', async () => {
      vi.mocked(storage.getChat).mockImplementation(async id =>
        id === 'c_q' ? mkChat('c_q', 'p1') : null
      );

      // Missing chat and empty payload are rejected.
      await expect(
        server.handleRequest('enqueueMessage', { chatId: 'missing', content: 'hi' })
      ).rejects.toMatchObject({ code: 'CHAT_NOT_FOUND' });
      await expect(
        server.handleRequest('enqueueMessage', { chatId: 'c_q', content: '   ' })
      ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });

      const att = {
        id: 'att_q1',
        type: 'image' as const,
        mimeType: 'image/png',
        data: 'BASE64SECRET',
        filename: 'shot.png',
        size: 42,
      };
      const enq1 = await server.handleRequest('enqueueMessage', {
        chatId: 'c_q',
        content: '  first note  ',
        attachments: [att],
      });
      expect(enq1.item.content).toBe('first note');
      expect(enq1.item.attachments).toEqual([
        { id: 'att_q1', type: 'image', mimeType: 'image/png', fileName: 'shot.png', size: 42 },
      ]);
      expect(Object.keys(enq1.item.attachments![0])).not.toContain('data');

      const enq2 = await server.handleRequest('enqueueMessage', {
        chatId: 'c_q',
        content: 'second note',
      });

      // Updating text works; blank text rejected when no attachments, allowed when attachments exist.
      await expect(
        server.handleRequest('updateQueuedMessage', {
          chatId: 'c_q',
          itemId: enq2.item.id,
          content: '   ',
        })
      ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
      expect(
        await server.handleRequest('updateQueuedMessage', {
          chatId: 'c_q',
          itemId: enq1.item.id,
          content: '',
        })
      ).toEqual({ ok: true });
      expect(
        await server.handleRequest('updateQueuedMessage', {
          chatId: 'c_q',
          itemId: enq2.item.id,
          content: 'edited second',
        })
      ).toEqual({ ok: true });
      expect(
        await server.handleRequest('updateQueuedMessage', {
          chatId: 'c_q',
          itemId: 'already_drained',
          content: 'nope',
        })
      ).toEqual({ ok: false });

      // Remove & clear.
      expect(
        await server.handleRequest('removeQueuedMessage', {
          chatId: 'c_q',
          itemId: enq1.item.id,
        })
      ).toEqual({ ok: true });
      expect(server.registry.getQueueSnapshot('c_q').items.map(i => i.content)).toEqual([
        'edited second',
      ]);
      expect(await server.handleRequest('clearMessageQueue', { chatId: 'c_q' })).toEqual({
        ok: true,
      });
      expect(await server.handleRequest('clearMessageQueue', { chatId: 'c_q' })).toEqual({
        ok: false,
      });
    });

    it('replays queue snapshot on attachChat before snapshot_complete and skips stale pre-read queue_updated events', async () => {
      const chat = mkChat('c_q_attach', 'p1');
      vi.mocked(storage.getChat).mockResolvedValue(chat);
      vi.mocked(storage.getMessages).mockImplementation(async () => {
        // Mutate queue mid-storage-read so queue_updated lands in queuedBeforeRead.
        server.registry.enqueueMessage('c_q_attach', 'queued during read');
        server.registry.pauseQueue('c_q_attach', 'soft_stopped');
        return [];
      });

      const gen = server.handleStream('attachChat', { chatId: 'c_q_attach' });
      const snapshotEvents: LoopEvent[] = [];
      for (;;) {
        const ev = (await gen.next()).value as LoopEvent;
        snapshotEvents.push(ev);
        if (ev.type === 'snapshot_complete') break;
      }

      expect(snapshotEvents.map(e => e.type)).toEqual([
        'chat_updated',
        'lock_state_changed',
        'queue_updated',
        'snapshot_complete',
      ]);
      const queueSnapshotEv = snapshotEvents[2] as Extract<LoopEvent, { type: 'queue_updated' }>;
      expect(queueSnapshotEv.paused).toBe(true);
      expect(queueSnapshotEv.pauseReason).toBe('soft_stopped');
      expect(queueSnapshotEv.items.map(i => i.content)).toEqual(['queued during read']);

      // Stale queue_updated from queuedBeforeRead must NOT replay after snapshot_complete;
      // the next event yielded must be the newly broadcast live event.
      server.registry.enqueueMessage('c_q_attach', 'live arrival');
      const liveEv = (await gen.next()).value as LoopEvent;
      expect(liveEv.type).toBe('queue_updated');
      expect(
        (liveEv as Extract<LoopEvent, { type: 'queue_updated' }>).items.map(i => i.content)
      ).toEqual(['queued during read', 'live arrival']);

      await gen.return(undefined);
    });

    it('auto-drains coalesced queued items into a follow-up send loop after a root loop completes', async () => {
      const runCalls: Array<{ content?: string; attachments?: unknown[] }> = [];
      const spy = vi
        .spyOn(ChatRunner.prototype, 'run')
        .mockImplementation(async function* (params, abortController, loopId) {
          runCalls.push({ content: params.content, attachments: params.attachments });
          server.registry.register(
            {
              loopId,
              chatId: params.chatId,
              startedAt: Date.now(),
              status: 'running',
              apiDefinitionId: 'api_1',
              modelId: 'm1',
            },
            abortController
          );
          yield { type: 'loop_started', loopId };
          if (runCalls.length === 1) {
            server.registry.enqueueMessage(params.chatId, 'Follow-up A');
            server.registry.enqueueMessage(params.chatId, 'Follow-up B');
          }
          yield { type: 'loop_ended', loopId, status: 'complete' };
          server.registry.end(loopId, 'complete');
          return { loopId, status: 'complete' };
        });

      try {
        await server.handleRequest('startLoop', {
          chatId: 'c_autodrain',
          mode: 'send',
          content: 'Initial prompt',
        });
        await settle();

        expect(runCalls).toEqual([
          { content: 'Initial prompt', attachments: undefined },
          { content: 'Follow-up A\n\nFollow-up B', attachments: undefined },
        ]);
        expect(server.registry.hasQueuedMessages('c_autodrain')).toBe(false);
      } finally {
        spy.mockRestore();
      }
    });

    it('requeues and pauses when auto-drain follow-up startLoop rejects', async () => {
      let calls = 0;
      const spy = vi
        .spyOn(ChatRunner.prototype, 'run')
        .mockImplementation(async function* (params, abortController, loopId) {
          calls++;
          if (calls === 2) {
            throw new ProtocolError('CHAT_INCOMPLETE_TAIL', 'locked');
          }
          server.registry.register(
            {
              loopId,
              chatId: params.chatId,
              startedAt: Date.now(),
              status: 'running',
              apiDefinitionId: 'api_1',
              modelId: 'm1',
            },
            abortController
          );
          yield { type: 'loop_started', loopId };
          server.registry.enqueueMessage(params.chatId, 'Preserved follow-up');
          yield { type: 'loop_ended', loopId, status: 'complete' };
          server.registry.end(loopId, 'complete');
          return { loopId, status: 'complete' };
        });

      try {
        await server.handleRequest('startLoop', {
          chatId: 'c_fail_drain',
          mode: 'send',
          content: 'First',
        });
        await settle();

        expect(calls).toBe(2);
        const snap = server.registry.getQueueSnapshot('c_fail_drain');
        expect(snap.paused).toBe(true);
        expect(snap.pauseReason).toBe('error');
        expect(snap.items.map(i => i.content)).toEqual(['Preserved follow-up']);
      } finally {
        spy.mockRestore();
      }
    });

    it.each(['error', 'aborted', 'soft_stopped', 'max_iterations'] as const)(
      'pauses remaining queued items with pauseReason=%s on non-complete loop exit',
      async terminalStatus => {
        const chatId = `c_pause_${terminalStatus}`;
        const spy = vi
          .spyOn(ChatRunner.prototype, 'run')
          .mockImplementation(async function* (params, abortController, loopId) {
            server.registry.register(
              {
                loopId,
                chatId: params.chatId,
                startedAt: Date.now(),
                status: 'running',
                apiDefinitionId: 'api_1',
                modelId: 'm1',
              },
              abortController
            );
            yield { type: 'loop_started', loopId };
            server.registry.enqueueMessage(params.chatId, 'Still waiting');
            yield { type: 'loop_ended', loopId, status: terminalStatus };
            server.registry.end(loopId, terminalStatus);
            return { loopId, status: terminalStatus };
          });

        try {
          await server.handleRequest('startLoop', {
            chatId,
            mode: 'send',
            content: 'Go',
          });
          await settle();

          const snap = server.registry.getQueueSnapshot(chatId);
          expect(snap.paused).toBe(true);
          expect(snap.pauseReason).toBe(terminalStatus);
          expect(snap.items.map(i => i.content)).toEqual(['Still waiting']);
        } finally {
          spy.mockRestore();
        }
      }
    );

    it('resumeMessageQueue unpauses, coalesces, and starts a send loop, or restores+repauses on error', async () => {
      const chatId = 'c_resume';
      await expect(server.handleRequest('resumeMessageQueue', { chatId })).rejects.toMatchObject({
        code: 'INVALID_PARAMS',
      });

      server.registry.enqueueMessage(chatId, 'Item 1');
      server.registry.enqueueMessage(chatId, 'Item 2');
      server.registry.pauseQueue(chatId, 'soft_stopped');

      // Refuses when loop already running.
      startLoop(server.registry, chatId, 'loop_busy');
      await expect(server.handleRequest('resumeMessageQueue', { chatId })).rejects.toMatchObject({
        code: 'CHAT_BUSY',
      });
      server.registry.end('loop_busy', 'complete');

      // When startLoop rejects (e.g. incomplete tail), restores items and preserves pause reason.
      const failingSpy = vi
        .spyOn(ChatRunner.prototype, 'run')
        .mockImplementationOnce(async function* () {
          throw new ProtocolError('CHAT_INCOMPLETE_TAIL', 'chat locked');
        });
      await expect(server.handleRequest('resumeMessageQueue', { chatId })).rejects.toMatchObject({
        code: 'CHAT_INCOMPLETE_TAIL',
      });
      failingSpy.mockRestore();

      const afterFailure = server.registry.getQueueSnapshot(chatId);
      expect(afterFailure.paused).toBe(true);
      expect(afterFailure.pauseReason).toBe('soft_stopped');
      expect(afterFailure.items.map(i => i.content)).toEqual(['Item 1', 'Item 2']);

      // When startLoop succeeds, coalesces and starts a send loop.
      let receivedContent: string | undefined;
      const okSpy = vi
        .spyOn(ChatRunner.prototype, 'run')
        .mockImplementationOnce(async function* (params, abortController, loopId) {
          receivedContent = params.content;
          server.registry.register(
            {
              loopId,
              chatId: params.chatId,
              startedAt: Date.now(),
              status: 'running',
              apiDefinitionId: 'api_1',
              modelId: 'm1',
            },
            abortController
          );
          yield { type: 'loop_started', loopId };
          yield { type: 'loop_ended', loopId, status: 'complete' };
          server.registry.end(loopId, 'complete');
          return { loopId, status: 'complete' };
        });

      try {
        const res = await server.handleRequest('resumeMessageQueue', { chatId });
        expect(res.loopId).toMatch(/^loop_/);
        await settle();
        expect(receivedContent).toBe('Item 1\n\nItem 2');
        expect(server.registry.hasQueuedMessages(chatId)).toBe(false);
      } finally {
        okSpy.mockRestore();
      }
    });

    it('deleteChat clears queued messages so deleted chats never leak items', async () => {
      vi.mocked(storage.getChat).mockResolvedValue(mkChat('c_del_q', 'p1'));
      server.registry.enqueueMessage('c_del_q', 'Orphan message');
      expect(server.registry.hasQueuedMessages('c_del_q')).toBe(true);

      await server.handleRequest('deleteChat', { chatId: 'c_del_q' });
      expect(server.registry.hasQueuedMessages('c_del_q')).toBe(false);
    });
  });
});
