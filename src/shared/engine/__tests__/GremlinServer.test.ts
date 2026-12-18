import { describe, it, expect, beforeEach, vi } from 'vitest';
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
import type {
  APIDefinition,
  Chat,
  ClientSideTool,
  Message,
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

    describe('pinned chats', () => {
      // Real storage over the in-memory adapter: pins live on the project
      // record, so the lock, the merge and the key removal are under test too.
      let pinStorage: UnifiedStorage;
      let pinServer: GremlinServer;
      const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
      const pinsOf = async (projectId: string) =>
        (await pinStorage.getProject(projectId))?.pinnedChatIds;
      const pin = (chatId: string, pinned = true) =>
        pinServer.handleRequest('setChatPinned', { chatId, pinned });

      beforeEach(async () => {
        pinStorage = new UnifiedStorage(
          createMockAdapter() as unknown as StorageAdapter,
          createMockEncryptionService() as unknown as EncryptionCore
        );
        pinServer = new GremlinServer(makeBackendDepsStub(pinStorage));
        await pinServer.handleRequest('init', {});
        await pinStorage.saveProject(createTestProject({ id: 'p1' }));
        await pinStorage.saveProject(createTestProject({ id: 'p2' }));
        for (const [id, minute] of [
          ['a', 1],
          ['b', 2],
          ['c', 3],
        ] as const) {
          await pinStorage.saveChat(
            createTestChat({
              id,
              projectId: 'p1',
              name: `chat ${id}`,
              lastModifiedAt: at(minute),
              messageCount: 1,
            })
          );
        }
        await pinStorage.saveChat(createTestChat({ id: 'elsewhere', projectId: 'p2' }));
      });

      it('setChatPinned moves the chat to the front, unpins, and drops the key with the last pin', async () => {
        const lastUsedAt = (await pinStorage.getProject('p1'))?.lastUsedAt;
        await pin('a');
        await pin('c');
        expect(await pinsOf('p1')).toEqual(['c', 'a']);

        const repinned = await pin('a');
        expect(repinned.pinnedChatIds).toEqual(['a', 'c']);
        expect(repinned.name).toBe('Test Project');
        // Neither the chat nor the project moves in its own list
        expect(repinned.lastUsedAt).toEqual(lastUsedAt);
        expect((await pinStorage.getChat('a'))?.lastModifiedAt).toEqual(at(1));

        expect((await pin('a', false)).pinnedChatIds).toEqual(['c']);
        expect(await pin('c', false)).not.toHaveProperty('pinnedChatIds');
        expect(await pinStorage.getProject('p1')).not.toHaveProperty('pinnedChatIds');

        await expect(pin('missing')).rejects.toMatchObject({ code: 'CHAT_NOT_FOUND' });
      });

      it('listChats sends the pins on the first page only, in pin order, and prunes stale ids', async () => {
        await pin('a');
        await pin('b');
        // A deleted chat's id, and a chat that now belongs to another project
        await pinStorage.updatePinnedChats('p1', ids => [...ids, 'gone', 'elsewhere']);
        // On the page and pinned: still counted only once
        await pinStorage.patchChat('b', {}, { unset: ['messageCount'] });
        const countMessages = vi.spyOn(pinStorage, 'getMessageCount');

        const first = await pinServer.handleRequest('listChats', { projectId: 'p1', limit: 2 });

        expect(first.pinned?.map(row => row.id)).toEqual(['b', 'a']);
        expect(first.pinned?.[0]).toMatchObject({ name: 'chat b', messageCount: 0 });
        // Pages are unchanged: pinned chats keep their own place there too
        expect(first.chats.map(row => row.id)).toEqual(['c', 'b']);
        expect(countMessages).toHaveBeenCalledTimes(1);
        expect(await pinsOf('p1')).toEqual(['b', 'a']);

        const second = await pinServer.handleRequest('listChats', {
          projectId: 'p1',
          limit: 2,
          before: first.nextCursor,
        });
        expect(second.chats.map(row => row.id)).toEqual(['a']);
        expect(second).not.toHaveProperty('pinned');
      });

      it('deleteChat unpins the chat it deletes; deleteProject still runs with pins', async () => {
        await pin('a');
        await pin('b');

        await pinServer.handleRequest('deleteChat', { chatId: 'c' });
        expect(await pinsOf('p1')).toEqual(['b', 'a']);
        await pinServer.handleRequest('deleteChat', { chatId: 'a' });
        expect(await pinsOf('p1')).toEqual(['b']);

        // deleteProject holds the project lock while deleting chats: no unpin there
        await pinServer.handleRequest('deleteProject', { projectId: 'p1' });
        expect(await pinStorage.getProject('p1')).toBeNull();
        expect(await pinStorage.getChat('b')).toBeNull();
      });

      it('a failed prune or unpin fails neither listChats nor deleteChat', async () => {
        await pin('a');
        await pinStorage.updatePinnedChats('p1', ids => [...ids, 'gone']);
        const writePins = vi
          .spyOn(pinStorage, 'updatePinnedChats')
          .mockRejectedValue(new Error('project write failed'));

        const first = await pinServer.handleRequest('listChats', { projectId: 'p1' });
        expect(first.pinned?.map(row => row.id)).toEqual(['a']);
        expect(first.chats.map(row => row.id)).toEqual(['c', 'b', 'a']);

        await expect(pinServer.handleRequest('deleteChat', { chatId: 'a' })).resolves.toEqual({
          ok: true,
        });
        expect(writePins).toHaveBeenCalledTimes(2);
        expect(await pinStorage.getChat('a')).toBeNull();
        // Left for the next listChats to prune
        expect(await pinsOf('p1')).toEqual(['a', 'gone']);
      });
    });

    describe('searchChats', () => {
      const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
      const chat = (id: string, minute: number, fields: Partial<Chat> = {}): Chat => ({
        ...mkChat(id, 'p1'),
        lastModifiedAt: at(minute),
        messageCount: 1,
        ...fields,
      });
      const idsOf = (result: { chats: { id: string }[] }) => result.chats.map(row => row.id);

      it('returns pinned hits in pin order, then the rest newest first across pages', async () => {
        const pinnedOld = chat('pinned-old', 1, { summary: 'Release\nnotes, take one' });
        const pinnedNew = chat('pinned-new', 9, { name: 'Release notes v2' });
        const pinnedMiss = chat('pinned-miss', 8, { name: 'Groceries' });
        const pinnedChats = [pinnedOld, pinnedNew, pinnedMiss];
        vi.mocked(storage.getProject).mockResolvedValue({
          ...mkProject('p1'),
          pinnedChatIds: ['pinned-old', 'pinned-miss', 'gone', 'pinned-new'],
        });
        vi.mocked(storage.getChat).mockImplementation(
          async id => pinnedChats.find(pinned => pinned.id === id) ?? null
        );
        const firstPageEnd = { timestamp: at(5).toISOString(), id: 'title-hit' };
        vi.mocked(storage.getChatsPage).mockImplementation(async (_projectId, page) =>
          page.before === undefined
            ? {
                chats: [
                  pinnedNew,
                  chat('miss', 7),
                  chat('title-hit', 5, { name: 'RELEASE   NOTES' }),
                ],
                nextCursor: firstPageEnd,
              }
            : {
                chats: [
                  chat('summary-hit', 4, {
                    summary: 'drafted the release notes',
                    messageCount: undefined,
                  }),
                  chat('uncounted-miss', 3, { messageCount: undefined }),
                  // Rewritten mid-walk by a device whose clock runs behind:
                  // its timestamp moved back below the cursor
                  chat('title-hit', 2, { name: 'RELEASE   NOTES' }),
                  pinnedOld,
                ],
              }
        );
        vi.mocked(storage.getMessageCount).mockResolvedValue(12);

        const result = await server.handleRequest('searchChats', {
          projectId: 'p1',
          query: '  release  notes ',
        });

        expect(idsOf(result)).toEqual(['pinned-old', 'pinned-new', 'title-hit', 'summary-hit']);
        expect(result.truncated).toBe(false);
        expect(result.chats[3]).toEqual({
          id: 'summary-hit',
          projectId: 'p1',
          name: 'chat-summary-hit',
          summary: 'drafted the release notes',
          lastModifiedAt: at(4),
          messageCount: 12,
        });
        expect(storage.getChatsPage).toHaveBeenNthCalledWith(1, 'p1', {
          limit: 500,
          before: undefined,
        });
        expect(storage.getChatsPage).toHaveBeenNthCalledWith(2, 'p1', {
          limit: 500,
          before: firstPageEnd,
        });
        // Only returned rows get the messageCount backfill, and a search never prunes pins
        expect(storage.getMessageCount).toHaveBeenCalledTimes(1);
        expect(storage.getMessageCount).toHaveBeenCalledWith('summary-hit');
        expect(storage.updatePinnedChats).not.toHaveBeenCalled();
      });

      it('stops one hit past the limit and says the result is truncated', async () => {
        const hits = Array.from({ length: 5 }, (_, i) =>
          chat(`hit-${i}`, 10 - i, { name: `needle ${i}` })
        );
        vi.mocked(storage.getChatsPage)
          .mockResolvedValueOnce({
            chats: hits.slice(0, 3),
            nextCursor: { timestamp: at(8).toISOString(), id: 'hit-2' },
          })
          .mockResolvedValueOnce({ chats: hits.slice(3) });

        const limited = await server.handleRequest('searchChats', {
          projectId: 'p1',
          query: 'needle',
          limit: 2,
        });

        expect(idsOf(limited)).toEqual(['hit-0', 'hit-1']);
        expect(limited.truncated).toBe(true);
        // The third hit settled it: the second page is never read
        expect(storage.getChatsPage).toHaveBeenCalledTimes(1);

        // Drops the unread second page queued above
        vi.mocked(storage.getChatsPage).mockReset().mockResolvedValue({ chats: hits });
        const exact = await server.handleRequest('searchChats', {
          projectId: 'p1',
          query: 'needle',
          limit: 5,
        });
        expect(idsOf(exact)).toHaveLength(5);
        expect(exact.truncated).toBe(false);

        const clamped = await server.handleRequest('searchChats', {
          projectId: 'p1',
          query: 'needle',
          limit: 0,
        });
        expect(idsOf(clamped)).toEqual(['hit-0']);
        expect(clamped.truncated).toBe(true);
      });

      it('answers a blank query with nothing, without reading storage', async () => {
        expect(
          await server.handleRequest('searchChats', { projectId: 'p1', query: ' \n\t ' })
        ).toEqual({ chats: [], truncated: false });
        expect(storage.getProject).not.toHaveBeenCalled();
        expect(storage.getChatsPage).not.toHaveBeenCalled();
      });
    });

    it('cloneChat throws CHAT_NOT_FOUND when source is missing', async () => {
      vi.mocked(storage.getChat).mockResolvedValue(null);
      await expect(server.handleRequest('cloneChat', { chatId: 'missing' })).rejects.toMatchObject({
        code: 'CHAT_NOT_FOUND',
      });
    });

    it('cloneChat returns the new chat id on success', async () => {
      const source = mkChat('source', 'p1');
      const cloned = mkChat('cloned', 'p1');
      vi.mocked(storage.getChat).mockResolvedValue(source);
      vi.mocked(storage.cloneChat).mockResolvedValue(cloned);
      const result = await server.handleRequest('cloneChat', { chatId: 'source' });
      expect(result).toEqual({ newChatId: 'cloned' });
      expect(storage.cloneChat).toHaveBeenCalledWith('source', 'p1', undefined, undefined);
    });

    it('cloneChat forwards optional anchor + fork message content', async () => {
      const source = mkChat('source', 'p1');
      const cloned = mkChat('cloned', 'p1');
      vi.mocked(storage.getChat).mockResolvedValue(source);
      vi.mocked(storage.cloneChat).mockResolvedValue(cloned);
      const result = await server.handleRequest('cloneChat', {
        chatId: 'source',
        upToMessageId: 'msg_anchor',
        forkMessageContent: 'forked text',
      });
      expect(result).toEqual({ newChatId: 'cloned' });
      expect(storage.cloneChat).toHaveBeenCalledWith('source', 'p1', 'msg_anchor', 'forked text');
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

    it("deleteMessageAndAfter recounts a chat's messages after the delete", async () => {
      vi.mocked(storage.getChat).mockResolvedValue(mkChat('c1', 'p1'));
      vi.mocked(storage.getMessageCount).mockResolvedValue(3);
      await server.handleRequest('deleteMessageAndAfter', { chatId: 'c1', messageId: 'm4' });
      expect(storage.deleteMessageAndAfter).toHaveBeenCalledWith('c1', 'm4');
      expect(storage.patchChat).toHaveBeenCalledWith('c1', { messageCount: 3 });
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
      for (let i = 0; i < 6; i++) {
        const r = await gen.next();
        events.push(r.value);
      }
      const types = (events as { type: string }[]).map(e => e.type);
      // chat_updated, pending_tool_result, tool_block_update, tool_block_update,
      // lock_state_changed, snapshot_complete
      expect(types).toEqual([
        'chat_updated',
        'pending_tool_result',
        'tool_block_update',
        'tool_block_update',
        'lock_state_changed',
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
      // chat_updated + partial_reconsolidate + 0 remaining messages + lock_state + snapshot_complete = 4 events
      for (let i = 0; i < 4; i++) {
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
      expect(events[3]).toMatchObject({ type: 'snapshot_complete' });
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
      // chat_updated + partial_reconsolidate + 3 new messages (m3,m4,m5) + lock_state + snapshot_complete = 7
      for (let i = 0; i < 7; i++) {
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
      expect(events[6]).toMatchObject({ type: 'snapshot_complete' });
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
      // chat_updated + 2 messages (full) + lock_state + snapshot_complete = 5
      for (let i = 0; i < 5; i++) {
        const r = await gen.next();
        events.push(r.value);
      }

      expect(events[0]).toMatchObject({ type: 'chat_updated' });
      // No partial_reconsolidate — full snapshot
      expect(events[1]).toMatchObject({ type: 'message_created', message: { id: 'm0' } });
      expect(events[2]).toMatchObject({ type: 'message_created', message: { id: 'm1' } });
      expect(events[3]).toMatchObject({ type: 'lock_state_changed' });
      expect(events[4]).toMatchObject({ type: 'snapshot_complete' });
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
      // chat_updated + partial_reconsolidate(m1) + m2,m3,m4 + lock_state + snapshot_complete = 7
      for (let i = 0; i < 7; i++) {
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
      expect(events[6]).toMatchObject({ type: 'snapshot_complete' });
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

  describe('agy session GC on delete', () => {
    it('deleteChat cleans up owned agySessionIds on the chat and its minions after storage delete', async () => {
      const order: string[] = [];
      vi.mocked(storage.getChat).mockResolvedValue({
        ...mkChat('c1', 'p1'),
        agySessionId: 'agy-chat-1',
        agyForkFromSessionId: 'agy-should-not-delete',
      });
      vi.mocked(storage.getMinionChats).mockResolvedValue([
        {
          id: 'm1',
          parentChatId: 'c1',
          projectId: 'p1',
          createdAt: new Date(0),
          lastModifiedAt: new Date(0),
          agySessionId: 'agy-minion-1',
        },
        {
          id: 'm2',
          parentChatId: 'c1',
          projectId: 'p1',
          createdAt: new Date(0),
          lastModifiedAt: new Date(0),
        },
      ]);
      vi.mocked(storage.deleteChat).mockImplementation(async () => {
        order.push('storage.deleteChat');
      });
      vi.mocked(deps.apiService.deleteProviderSession).mockImplementation(async (_t, sid) => {
        order.push(`gc:${sid}`);
      });

      await server.handleRequest('deleteChat', { chatId: 'c1' });

      expect(order).toEqual(['storage.deleteChat', 'gc:agy-chat-1', 'gc:agy-minion-1']);
      expect(deps.apiService.deleteProviderSession).not.toHaveBeenCalledWith(
        'agy',
        'agy-should-not-delete'
      );
    });

    it('deleteProject cleans up agySessionIds across all chats and minion chats', async () => {
      vi.mocked(storage.getChats).mockResolvedValue([
        { ...mkChat('c1', 'p1'), agySessionId: 'agy-c1' },
        { ...mkChat('c2', 'p1'), agyForkFromSessionId: 'agy-fork-only' },
      ]);
      vi.mocked(storage.getMinionChats).mockImplementation(async parentId =>
        parentId === 'c2'
          ? [
              {
                id: 'm1',
                parentChatId: 'c2',
                projectId: 'p1',
                createdAt: new Date(0),
                lastModifiedAt: new Date(0),
                agySessionId: 'agy-m1',
              },
            ]
          : []
      );

      await server.handleRequest('deleteProject', { projectId: 'p1' });

      expect(storage.deleteProject).toHaveBeenCalledWith('p1');
      expect(deps.apiService.deleteProviderSession).toHaveBeenCalledTimes(2);
      expect(deps.apiService.deleteProviderSession).toHaveBeenCalledWith('agy', 'agy-c1');
      expect(deps.apiService.deleteProviderSession).toHaveBeenCalledWith('agy', 'agy-m1');
    });

    it('swallows provider cleanup errors so delete still succeeds and cleans up remaining sessions', async () => {
      vi.mocked(storage.getChat).mockResolvedValue({
        ...mkChat('c1', 'p1'),
        agySessionId: 'agy-fail',
      });
      vi.mocked(storage.getMinionChats).mockResolvedValue([
        {
          id: 'm1',
          parentChatId: 'c1',
          projectId: 'p1',
          createdAt: new Date(0),
          lastModifiedAt: new Date(0),
          agySessionId: 'agy-ok',
        },
      ]);
      vi.mocked(deps.apiService.deleteProviderSession).mockImplementation(async (_t, sid) => {
        if (sid === 'agy-fail') throw new Error('disk busy');
      });

      await expect(server.handleRequest('deleteChat', { chatId: 'c1' })).resolves.toEqual({
        ok: true,
      });
      expect(deps.apiService.deleteProviderSession).toHaveBeenCalledWith('agy', 'agy-fail');
      expect(deps.apiService.deleteProviderSession).toHaveBeenCalledWith('agy', 'agy-ok');
    });

    it('spares agy sessions still referenced by a surviving sibling chat agyForkFromSessionId', async () => {
      vi.mocked(storage.getChat).mockResolvedValue({
        ...mkChat('c1', 'p1'),
        agySessionId: 'agy-parent-1',
      });
      vi.mocked(storage.getMinionChats).mockResolvedValue([
        {
          id: 'm1',
          parentChatId: 'c1',
          projectId: 'p1',
          createdAt: new Date(0),
          lastModifiedAt: new Date(0),
          agySessionId: 'agy-minion-promoted',
        },
        {
          id: 'm2',
          parentChatId: 'c1',
          projectId: 'p1',
          createdAt: new Date(0),
          lastModifiedAt: new Date(0),
          agySessionId: 'agy-minion-orphan',
        },
      ]);
      vi.mocked(storage.getChats).mockResolvedValue([
        { ...mkChat('c1', 'p1'), agySessionId: 'agy-parent-1' },
        { ...mkChat('c-clone', 'p1'), agyForkFromSessionId: 'agy-parent-1' },
        { ...mkChat('c-promoted', 'p1'), agyForkFromSessionId: 'agy-minion-promoted' },
      ]);

      await server.handleRequest('deleteChat', { chatId: 'c1' });

      expect(deps.apiService.deleteProviderSession).toHaveBeenCalledTimes(1);
      expect(deps.apiService.deleteProviderSession).toHaveBeenCalledWith(
        'agy',
        'agy-minion-orphan'
      );
    });
  });
});
