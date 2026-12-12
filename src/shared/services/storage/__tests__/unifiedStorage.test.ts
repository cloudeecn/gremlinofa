/**
 * Unit tests for UnifiedStorage
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { UnifiedStorage, CekOracleMismatchError, CEK_ORACLE_KEY } from '../unifiedStorage';
import { CachedStorageAdapter } from '../adapters/CachedStorageAdapter';
import type { StorageAdapter } from '../StorageAdapter';
import type { EncryptionCore } from '../../encryption/encryptionCore';
import type { Chat, Message, MinionChat } from '../../../protocol/types';
import {
  createMockAdapter,
  createMockEncryptionService,
  createTestAPIDefinition,
  createTestAttachment,
  createTestChat,
  createTestMessage,
  createTestProject,
} from './testUtils';

/**
 * Rows in a Map, no call recording: the clone table below writes hundreds of
 * rows, and mock bookkeeping would cost more than the code under test. Holds
 * only what chats and messages need: get, save, and parent-scoped queries in
 * timestamp order.
 */
function createRowStore(): StorageAdapter {
  type Row = { encryptedData: string; timestamp?: string; parentId?: string };
  const tables = new Map<string, Map<string, Row>>();
  const tableOf = (name: string) => {
    let rows = tables.get(name);
    if (!rows) tables.set(name, (rows = new Map()));
    return rows;
  };
  const unsupported = () => Promise.reject(new Error('not supported by the row store'));
  return {
    initialize: async () => {},
    async get(table, id) {
      const row = tableOf(table).get(id);
      return row ? { encryptedData: row.encryptedData } : null;
    },
    async save(table, id, encryptedData, metadata) {
      tableOf(table).set(id, { encryptedData, ...metadata });
    },
    async query(table, filters) {
      return [...tableOf(table).values()]
        .filter(row => filters?.parentId === undefined || row.parentId === filters.parentId)
        .sort((a, b) => (a.timestamp ?? '').localeCompare(b.timestamp ?? ''))
        .map(row => ({ encryptedData: row.encryptedData }));
    },
    delete: unsupported,
    deleteMany: unsupported,
    count: unsupported,
    clearAll: unsupported,
    exportPaginated: unsupported,
    batchSave: unsupported,
    batchGet: unsupported,
    getStorageQuota: unsupported,
  };
}

const plainEncryption = {
  encrypt: async (json: string) => json,
  encryptWithCompression: async (json: string) => json,
  decryptWithDecompression: async (stored: string) => stored,
} as unknown as EncryptionCore;

describe('UnifiedStorage', () => {
  let adapter: ReturnType<typeof createMockAdapter>;
  let storage: UnifiedStorage;
  let mockEncryption: ReturnType<typeof createMockEncryptionService>;

  beforeEach(() => {
    adapter = createMockAdapter();
    mockEncryption = createMockEncryptionService();
    storage = new UnifiedStorage(adapter, mockEncryption as unknown as EncryptionCore);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('Initialization', () => {
    it('should initialize adapter on first call', async () => {
      await storage.initialize();

      expect(adapter.initialize).toHaveBeenCalledTimes(1);
    });

    it('should require encryption to be initialized before bringing up storage', async () => {
      // Phase 1.5: storage no longer initializes encryption itself —
      // the caller must pre-key encryption. After Phase 1.65 the worker
      // is the only path that does this, inside `GremlinServer.init`.
      await storage.initialize();
      expect(mockEncryption.isInitialized).toHaveBeenCalled();
      expect(mockEncryption.initialize).not.toHaveBeenCalled();
    });

    it('should throw if encryption is not initialized when storage.initialize runs', async () => {
      mockEncryption.isInitialized.mockReturnValueOnce(false);
      const freshStorage = new UnifiedStorage(adapter, mockEncryption as unknown as EncryptionCore);
      await expect(freshStorage.initialize()).rejects.toThrow(/encryption core has no CEK/);
    });

    it('should create default API definitions', async () => {
      await storage.initialize();

      // Should save default definitions for the supported providers
      const saveCalls = adapter.save.mock.calls.filter(
        ([table]: any) => table === 'api_definitions'
      );
      expect(saveCalls.length).toBeGreaterThanOrEqual(3);
    });

    it('should read the API definitions once while seeding defaults', async () => {
      await storage.initialize();

      const definitionReads = adapter.query.mock.calls.filter(
        ([table]: any) => table === 'api_definitions'
      );
      expect(definitionReads).toHaveLength(1);
    });

    it('should skip initialization if already initialized', async () => {
      await storage.initialize();
      adapter.initialize.mockClear();

      await storage.initialize();

      expect(adapter.initialize).not.toHaveBeenCalled();
    });
  });

  describe('CEK Oracle', () => {
    it('should create oracle on fresh init (no oracle in metadata)', async () => {
      await storage.initialize();

      // Oracle should have been saved to metadata
      const saved = adapter._getStorage().app_metadata[CEK_ORACLE_KEY];
      expect(saved).toBeDefined();
      expect(saved.unencryptedData).toBeDefined();
      const meta = JSON.parse(saved.unencryptedData);
      // The value field holds the encrypted oracle ciphertext
      expect(meta.value).toMatch(/^encrypted:/);
    });

    it('should pass verification when oracle decrypts to correct static marker', async () => {
      // First init creates oracle
      await storage.initialize();

      // Second init on a fresh storage instance (simulates restart) should pass
      const storage2 = new UnifiedStorage(adapter, mockEncryption as unknown as EncryptionCore);
      // Should not throw
      await storage2.initialize();
    });

    it('should throw CekOracleMismatchError when decrypt fails', async () => {
      // First init creates oracle
      await storage.initialize();

      // Make decrypt fail (simulates wrong CEK)
      const badEncryption = createMockEncryptionService();
      badEncryption.decrypt.mockRejectedValue(new Error('bad key'));

      const badStorage = new UnifiedStorage(adapter, badEncryption as unknown as EncryptionCore);
      await expect(badStorage.initialize()).rejects.toThrow(CekOracleMismatchError);
    });

    it('should throw CekOracleMismatchError when static marker is wrong', async () => {
      // First init creates oracle
      await storage.initialize();

      // Make decrypt return a valid JSON but with wrong static marker
      const badEncryption = createMockEncryptionService();
      badEncryption.decrypt.mockResolvedValue(JSON.stringify({ s: 'WRONG', r: 'aabb' }));

      const badStorage = new UnifiedStorage(adapter, badEncryption as unknown as EncryptionCore);
      await expect(badStorage.initialize()).rejects.toThrow(CekOracleMismatchError);
    });

    it('createCekOracle should accept an alternate encryption core', async () => {
      await storage.initialize();

      const altEncryption = createMockEncryptionService();
      altEncryption.encrypt.mockImplementation((data: string) =>
        Promise.resolve(`alt-encrypted:${data}`)
      );

      await storage.createCekOracle(altEncryption as unknown as EncryptionCore);

      const saved = adapter._getStorage().app_metadata[CEK_ORACLE_KEY];
      const meta = JSON.parse(saved.unencryptedData);
      expect(meta.value).toMatch(/^alt-encrypted:/);
    });
  });

  describe('API Definitions CRUD', () => {
    beforeEach(async () => {
      await storage.initialize();
    });

    it('should save API definition', async () => {
      const apiDef = createTestAPIDefinition();

      await storage.saveAPIDefinition(apiDef);

      expect(adapter.save).toHaveBeenCalledWith(
        'api_definitions',
        apiDef.id,
        expect.stringContaining('encrypted:'),
        expect.objectContaining({
          timestamp: expect.any(String),
        })
      );
    });

    it('should get API definition by ID', async () => {
      const apiDef = createTestAPIDefinition();
      await storage.saveAPIDefinition(apiDef);

      const result = await storage.getAPIDefinition(apiDef.id);

      expect(result).toMatchObject({
        id: apiDef.id,
        name: apiDef.name,
        apiType: apiDef.apiType,
      });
    });

    it('should return null for missing API definition', async () => {
      const result = await storage.getAPIDefinition('non-existent');

      expect(result).toBeNull();
    });

    it('should get all API definitions ordered by timestamp', async () => {
      const apiDef1 = createTestAPIDefinition({ id: 'def-1' });
      const apiDef2 = createTestAPIDefinition({ id: 'def-2' });

      await storage.saveAPIDefinition(apiDef1);
      await storage.saveAPIDefinition(apiDef2);

      const result = await storage.getAPIDefinitions();

      expect(result.length).toBeGreaterThanOrEqual(2);
      expect(result.some(d => d.id === 'def-1')).toBe(true);
      expect(result.some(d => d.id === 'def-2')).toBe(true);
    });

    it('should delete API definition and cascade to models', async () => {
      const apiDef = createTestAPIDefinition();
      await storage.saveAPIDefinition(apiDef);

      await storage.deleteAPIDefinition(apiDef.id);

      expect(adapter.delete).toHaveBeenCalledWith('api_definitions', apiDef.id);
      expect(adapter.delete).toHaveBeenCalledWith('models_cache', apiDef.id);
    });

    it('should convert dates to/from ISO strings', async () => {
      const apiDef = createTestAPIDefinition();
      await storage.saveAPIDefinition(apiDef);

      const result = await storage.getAPIDefinition(apiDef.id);

      expect(result?.createdAt).toBeInstanceOf(Date);
      expect(result?.updatedAt).toBeInstanceOf(Date);
    });
  });

  describe('Projects CRUD', () => {
    beforeEach(async () => {
      await storage.initialize();
    });

    it('should save project', async () => {
      const project = createTestProject();

      await storage.saveProject(project);

      expect(adapter.save).toHaveBeenCalledWith(
        'projects',
        project.id,
        expect.stringContaining('encrypted:'),
        expect.objectContaining({
          timestamp: expect.any(String),
        })
      );
    });

    it('should get project by ID', async () => {
      const project = createTestProject();
      await storage.saveProject(project);

      const result = await storage.getProject(project.id);

      expect(result).toMatchObject({
        id: project.id,
        name: project.name,
        icon: project.icon,
      });
    });

    it('should get all projects ordered by lastUsedAt', async () => {
      const project1 = createTestProject({
        id: 'proj-1',
        lastUsedAt: new Date('2024-01-01'),
      });
      const project2 = createTestProject({
        id: 'proj-2',
        lastUsedAt: new Date('2024-01-02'),
      });

      await storage.saveProject(project1);
      await storage.saveProject(project2);

      const result = await storage.getProjects();

      expect(result.length).toBeGreaterThanOrEqual(2);
      // Should be ordered by lastUsedAt descending
      const proj2Index = result.findIndex(p => p.id === 'proj-2');
      const proj1Index = result.findIndex(p => p.id === 'proj-1');
      expect(proj2Index).toBeLessThan(proj1Index);
    });

    it('should delete project and cascade to chats/messages', async () => {
      const project = createTestProject();
      const chat = createTestChat();
      await storage.saveProject(project);
      await storage.saveChat(chat);

      await storage.deleteProject(project.id);

      expect(adapter.delete).toHaveBeenCalledWith('projects', project.id);
      // deleteProject calls deleteChat for each chat, which calls delete on chats and deleteMany on messages
      expect(adapter.delete).toHaveBeenCalledWith('chats', chat.id);
      expect(adapter.deleteMany).toHaveBeenCalledWith('messages', {
        parentId: chat.id,
      });
    });

    it('should delete VFS data when project is deleted', async () => {
      const project = createTestProject();
      await storage.saveProject(project);

      await storage.deleteProject(project.id);

      // Should delete vfs_meta for the project
      const vfsMetaId = `vfs_meta_${project.id}`;
      expect(adapter.delete).toHaveBeenCalledWith('vfs_meta', vfsMetaId);
    });
  });

  describe('Chats CRUD', () => {
    beforeEach(async () => {
      await storage.initialize();
      const project = createTestProject();
      await storage.saveProject(project);
    });

    it('should save chat', async () => {
      const chat = createTestChat();

      await storage.saveChat(chat);

      expect(adapter.save).toHaveBeenCalledWith(
        'chats',
        chat.id,
        expect.stringContaining('encrypted:'),
        expect.objectContaining({
          timestamp: expect.any(String),
          parentId: chat.projectId,
        })
      );
    });

    it('should get chat by ID', async () => {
      const chat = createTestChat();
      await storage.saveChat(chat);

      const result = await storage.getChat(chat.id);

      expect(result).toMatchObject({
        id: chat.id,
        projectId: chat.projectId,
        name: chat.name,
      });
    });

    it('should get chats for project ordered by lastModifiedAt', async () => {
      const chat1 = createTestChat({
        id: 'chat-1',
        lastModifiedAt: new Date('2024-01-01'),
      });
      const chat2 = createTestChat({
        id: 'chat-2',
        lastModifiedAt: new Date('2024-01-02'),
      });

      await storage.saveChat(chat1);
      await storage.saveChat(chat2);

      const result = await storage.getChats('test-project-1');

      expect(result.length).toBe(2);
      expect(result[0].id).toBe('chat-2'); // Most recent first
      expect(result[1].id).toBe('chat-1');
    });

    describe('getChatsPage', () => {
      const saveChats = async (count: number) => {
        for (let i = 1; i <= count; i++) {
          await storage.saveChat(
            createTestChat({ id: `chat-${i}`, lastModifiedAt: new Date(Date.UTC(2024, 0, i)) })
          );
        }
      };
      const readAllPages = async (limit: number) => {
        const ids: string[] = [];
        let before: { timestamp: string; id: string } | undefined;
        do {
          const page = await storage.getChatsPage('test-project-1', { limit, before });
          ids.push(...page.chats.map(chat => chat.id));
          before = page.nextCursor;
        } while (before);
        return ids;
      };

      it('returns the newest chats with Date fields and a cursor for the rest', async () => {
        await saveChats(3);

        const page = await storage.getChatsPage('test-project-1', { limit: 2 });

        expect(page.chats.map(chat => chat.id)).toEqual(['chat-3', 'chat-2']);
        expect(page.chats[0].lastModifiedAt).toEqual(new Date(Date.UTC(2024, 0, 3)));
        expect(page.chats[0].createdAt).toBeInstanceOf(Date);
        expect(page.nextCursor).toEqual({ timestamp: '2024-01-02T00:00:00.000Z', id: 'chat-2' });
      });

      it('walks every chat once and ends without a cursor', async () => {
        await saveChats(5);

        expect(await readAllPages(2)).toEqual(['chat-5', 'chat-4', 'chat-3', 'chat-2', 'chat-1']);
        expect((await storage.getChatsPage('test-project-1', { limit: 10 })).nextCursor).toBe(
          undefined
        );
      });

      it('keeps paging past a chat that fails to decrypt', async () => {
        await saveChats(4);
        await adapter.save('chats', 'chat-3', 'not-a-ciphertext', {
          parentId: 'test-project-1',
          timestamp: '2024-01-03T00:00:00.000Z',
        });
        vi.spyOn(console, 'error').mockImplementation(() => {});

        expect(await readAllPages(2)).toEqual(['chat-4', 'chat-2', 'chat-1']);
      });

      it('treats rows without ids as the complete list', async () => {
        await saveChats(3);
        // A storage-backend older than paging ignores `limit` and sends no ids
        vi.mocked(adapter.query).mockImplementationOnce(async () =>
          (await adapter.query('chats', { parentId: 'test-project-1', limit: 50 })).map(
            (row: { encryptedData: string }) => ({ encryptedData: row.encryptedData })
          )
        );

        const page = await storage.getChatsPage('test-project-1', { limit: 2 });

        expect(page.chats).toHaveLength(3);
        expect(page.nextCursor).toBeUndefined();
      });
    });

    it('deletes the chat, its messages, and every minion chat under it, nested ones included', async () => {
      const minionChat = (id: string, parentChatId: string): MinionChat => ({
        id,
        parentChatId,
        projectId: 'test-project-1',
        createdAt: new Date(),
        lastModifiedAt: new Date(),
      });
      await storage.saveChat(createTestChat({ id: 'doomed' }));
      await storage.saveChat(createTestChat({ id: 'kept' }));
      await storage.saveMessage('doomed', createTestMessage({ id: 'msg-doomed' }));
      // A minion's own minion calls name it as their parent: m1a under m1, m1a1 under m1a
      const parents: Record<string, string> = {
        m1: 'doomed',
        m1a: 'm1',
        m1a1: 'm1a',
        m2: 'doomed',
        k1: 'kept',
      };
      for (const [id, parent] of Object.entries(parents)) {
        await storage.saveMinionChat(minionChat(id, parent));
        await storage.saveMinionMessage(id, createTestMessage({ id: `msg-${id}` }));
      }

      await storage.deleteChat('doomed');

      expect(await storage.getChat('doomed')).toBeNull();
      expect(await storage.getMessages('doomed')).toEqual([]);
      expect(await storage.getChat('kept')).not.toBeNull();
      const left = Object.fromEntries(
        await Promise.all(
          Object.keys(parents).map(async id => [
            id,
            {
              row: (await storage.getMinionChat(id)) !== null,
              messages: (await storage.getMinionMessages(id)).length,
            },
          ])
        )
      );
      expect(left).toEqual({
        m1: { row: false, messages: 0 },
        m1a: { row: false, messages: 0 },
        m1a1: { row: false, messages: 0 },
        m2: { row: false, messages: 0 },
        k1: { row: true, messages: 1 },
      });
    });

    it('should move chat between projects', async () => {
      const chat = createTestChat({ projectId: 'project-1' });
      await storage.saveChat(chat);

      await storage.moveChat(chat.id, 'project-2');

      const result = await storage.getChat(chat.id);
      expect(result?.projectId).toBe('project-2');
    });

    describe('cloneChat', () => {
      // Transcript tokens: `u` a human turn, `S<n>` a finished agy reply
      // stamped `step-<n>`, `L` a finished agy reply from before stamping,
      // `F<n>` an errored agy reply stamped `step-<n>`, `A` an aborted agy
      // partial, `X` a finished reply from another provider.
      const transcripts: Record<string, string[]> = {
        stamped: ['u', 'S1', 'u', 'S3'],
        legacy: ['u', 'L', 'u', 'L'],
        'stamped, then legacy': ['u', 'S1', 'u', 'L'],
        'failed and foreign turns': ['u', 'L', 'u', 'S3', 'u', 'F5', 'u', 'A', 'u', 'X'],
      };
      const agyModel = { apiDefinitionId: 'api_agy', modelId: 'gemini-3.8-flash-low' };
      const sourceStates: Record<string, Partial<Chat>> = {
        'live agy session': { ...agyModel, agySessionId: 'agy-live' },
        'fork pending at a turn': {
          ...agyModel,
          agyForkFromSessionId: 'agy-root',
          agyForkFromMessageId: 'step-1',
        },
        'fresh fork pending': {
          ...agyModel,
          agyForkFromSessionId: 'agy-root',
          agyForkFromMessageId: null,
        },
        'no agy lineage, stale fork point': {
          apiDefinitionId: 'api_x',
          modelId: 'gpt-x',
          agyForkFromMessageId: 'step-1',
        },
        'clone barred from agy': {
          apiDefinitionId: 'api_x',
          modelId: 'gpt-x',
          agyUnavailable: true,
        },
      };
      const LINEAGE_KEYS = [
        'agySessionId',
        'agyForkFromSessionId',
        'agyForkFromMessageId',
        'agyUnavailable',
        'apiDefinitionId',
        'modelId',
      ] as const;
      const lineageOf = (chat: Chat) =>
        Object.fromEntries(LINEAGE_KEYS.filter(key => key in chat).map(key => [key, chat[key]]));

      /**
       * The rule: a clone forks the source's current agy session (the live one,
       * or a pending fork's source) after the last finished stamp it keeps, or
       * opens a fresh session (`null`) when it keeps none. A finished unstamped
       * reply after that stamp can't be forked past: at the tip the clone forks
       * the whole session (a pending fork keeps its point as it stands), and
       * mid-history it loses agy and the agy model.
       */
      const expectedLineage = (source: Chat, tokens: string[], kept: number) => {
        const model = { apiDefinitionId: source.apiDefinitionId, modelId: source.modelId };
        const bar = source.agyUnavailable ? { agyUnavailable: true } : {};
        const current = source.agySessionId ?? source.agyForkFromSessionId;
        if (!current) return { ...model, ...bar };
        const keptTokens = tokens.slice(0, kept);
        const anchor = keptTokens.findLastIndex(token => token.startsWith('S'));
        if (!keptTokens.slice(anchor + 1).includes('L')) {
          const forkPoint = anchor < 0 ? null : `step-${keptTokens[anchor].slice(1)}`;
          return {
            ...model,
            ...bar,
            agyForkFromSessionId: current,
            agyForkFromMessageId: forkPoint,
          };
        }
        if (kept < tokens.length) {
          return { agyUnavailable: true, apiDefinitionId: null, modelId: null };
        }
        const pendingPoint = source.agySessionId ? undefined : source.agyForkFromMessageId;
        return {
          ...model,
          ...bar,
          agyForkFromSessionId: current,
          ...(pendingPoint === undefined ? {} : { agyForkFromMessageId: pendingPoint }),
        };
      };

      const messageFor = (chatId: string, token: string, index: number): Message<unknown> => {
        const id = `${chatId}-m${index}`;
        const timestamp = new Date(Date.UTC(2024, 0, 1, 0, index));
        const text = `${token}#${index}`;
        if (token === 'u') {
          return { id, timestamp, role: 'user', content: { type: 'text', content: text } };
        }
        return {
          id,
          timestamp,
          role: 'assistant',
          ...(token === 'A' ? { incomplete: true } : {}),
          content: {
            type: 'text',
            content: text,
            modelFamily: token === 'X' ? 'anthropic' : 'agy',
            stopReason: token.startsWith('F') ? 'error' : token === 'A' ? undefined : 'end_turn',
          },
          metadata: {
            ...(/\d/.test(token) ? { agyMessageId: `step-${token.slice(1)}` } : {}),
            contextWindowUsage: 100 + index,
          },
        };
      };

      it('refuses a cut at a message the chat does not have, and saves no clone', async () => {
        const store = new UnifiedStorage(createRowStore(), plainEncryption);
        await store.saveChat(createTestChat({ id: 'source', projectId: 'project-1' }));
        for (const [index, token] of ['u', 'S1', 'u', 'S3'].entries()) {
          await store.saveMessage('source', messageFor('source', token, index));
        }

        // Deleted in another tab, say: before the fix this cloned all but the last message
        await expect(store.cloneChat('source', 'project-2', 'source-m9')).rejects.toMatchObject({
          code: 'INVALID_PARAMS',
          message: 'cloneChat: no message source-m9 in chat source',
        });
        expect(await store.getChats('project-2')).toEqual([]);
      });

      it('copies the messages before the cut and derives the agy lineage by the rule, for every source state and cut', async () => {
        // Which turns anchor or block doesn't depend on where the current
        // session comes from, so the long transcript runs on the live session
        // only; without agy lineage the transcript can't matter at all.
        const transcriptsFor = (fields: Partial<Chat>) =>
          fields.agySessionId
            ? Object.keys(transcripts)
            : fields.agyForkFromSessionId
              ? ['stamped', 'legacy', 'stamped, then legacy']
              : ['stamped, then legacy'];
        // Keyed by case label, compared once: a mismatch names every case it hits
        const observed: Record<string, unknown> = {};
        const expected: Record<string, unknown> = {};
        let seeded = 0;
        for (const [stateLabel, fields] of Object.entries(sourceStates)) {
          for (const transcriptLabel of transcriptsFor(fields)) {
            const tokens = transcripts[transcriptLabel];
            const store = new UnifiedStorage(createRowStore(), plainEncryption);
            const source = createTestChat({ id: `source-${++seeded}`, name: 'Source', ...fields });
            await store.saveChat(source);
            const messages = tokens.map((token, i) => messageFor(source.id, token, i));
            for (const message of messages) await store.saveMessage(source.id, message);
            const storedSource = (await store.getChat(source.id))!;

            for (let kept = 0; kept <= tokens.length; kept++) {
              const upTo = kept < tokens.length ? messages[kept].id : undefined;
              const label = `${stateLabel} / ${transcriptLabel} / ${upTo ? `cut before #${kept}` : 'tip'}`;
              const returned = (await store.cloneChat(source.id, 'project-2', upTo))!;
              const clone = (await store.getChat(returned.id))!;
              const copied = await store.getMessages(clone.id);
              const lineage = expectedLineage(storedSource, tokens, kept);
              const lastAssistant = tokens.slice(0, kept).findLastIndex(token => token !== 'u');

              observed[label] = {
                lineage: lineageOf(clone),
                returnedLineage: lineageOf(returned),
                isNew: returned.id !== source.id,
                projectId: clone.projectId,
                name: clone.name,
                isForked: clone.isForked,
                forkedFromChatId: clone.forkedFromChatId,
                forkedFromMessageId: clone.forkedFromMessageId,
                messageCount: clone.messageCount,
                contextWindowUsage: clone.contextWindowUsage,
                copied: copied.map(m => m.content.content),
                copiesHaveNewIds: copied.every(m => !m.id.startsWith('source-')),
                forkedAtLastCopy: clone.forkedAtMessageId === copied.at(-1)?.id,
              };
              expected[label] = {
                lineage,
                returnedLineage: lineage,
                isNew: true,
                projectId: 'project-2',
                name: 'Source',
                isForked: true,
                forkedFromChatId: source.id,
                forkedFromMessageId: upTo,
                messageCount: kept,
                contextWindowUsage: lastAssistant < 0 ? 0 : 100 + lastAssistant,
                copied: messages.slice(0, kept).map(m => m.content.content),
                copiesHaveNewIds: true,
                forkedAtLastCopy: true,
              };
            }
            const sourceLabel = `${stateLabel} / ${transcriptLabel} / source row`;
            observed[sourceLabel] = lineageOf((await store.getChat(source.id))!);
            expected[sourceLabel] = lineageOf(storedSource);
          }
        }
        expect(observed).toEqual(expected);
      });
    });
  });

  describe('Surgical patches', () => {
    beforeEach(async () => {
      await storage.initialize();
      await storage.saveProject(createTestProject());
      await storage.saveChat(createTestChat({ name: 'Original', totalCost: 5 }));
    });

    it('patchChat overlays only the given fields, preserving the rest', async () => {
      const merged = await storage.patchChat('test-chat-1', { totalInputTokens: 42 });

      expect(merged.totalInputTokens).toBe(42);
      // Untouched fields survive.
      expect(merged.name).toBe('Original');
      expect(merged.totalCost).toBe(5);

      const reloaded = await storage.getChat('test-chat-1');
      expect(reloaded?.totalInputTokens).toBe(42);
      expect(reloaded?.name).toBe('Original');
    });

    it('patchChat with touch bumps lastModifiedAt; without touch it does not', async () => {
      const before = (await storage.getChat('test-chat-1'))!.lastModifiedAt.getTime();

      const noTouch = await storage.patchChat('test-chat-1', { totalOutputTokens: 1 });
      expect(noTouch.lastModifiedAt.getTime()).toBe(before);

      const touched = await storage.patchChat('test-chat-1', {}, { touch: true });
      expect(touched.lastModifiedAt.getTime()).toBeGreaterThanOrEqual(before);
    });

    it('patchChat clears a field via unset (survives the JSON round-trip)', async () => {
      await storage.patchChat('test-chat-1', { claudeAgentSessionId: 'sess-abc' });
      expect((await storage.getChat('test-chat-1'))?.claudeAgentSessionId).toBe('sess-abc');

      await storage.patchChat('test-chat-1', {}, { unset: ['claudeAgentSessionId'] });
      const reloaded = await storage.getChat('test-chat-1');
      expect(reloaded?.claudeAgentSessionId).toBeUndefined();
    });

    it('patchChat REPLACES agentConfig wholesale rather than deep-merging', async () => {
      // The reason the chat override layer is one nested object: the settings
      // form submits the full bundle and omission means cleared, with no
      // per-field `unset` bookkeeping. Teaching patchChat to deep-merge here
      // would make sub-field clears impossible to express.
      await storage.patchChat('test-chat-1', {
        agentConfig: { temperature: 0.2, persona: 'researcher', systemPromptMode: 'replace' },
      });
      await storage.patchChat('test-chat-1', { agentConfig: { temperature: 0.9 } });

      const stored = await storage.getChat('test-chat-1');
      expect(stored?.agentConfig).toEqual({ temperature: 0.9 });
    });

    it("patchChat preserves '' in agentConfig — it is a value, not an inherit", async () => {
      await storage.patchChat('test-chat-1', {
        agentConfig: { prePersonaSystemPromptFile: '', nudgeThinking: '' },
      });
      const stored = await storage.getChat('test-chat-1');
      expect(stored?.agentConfig?.prePersonaSystemPromptFile).toBe('');
      expect(stored?.agentConfig?.nudgeThinking).toBe('');
    });

    it("unset: ['agentConfig'] clears the whole override layer", async () => {
      await storage.patchChat('test-chat-1', { agentConfig: { temperature: 0.2 } });
      const cleared = await storage.patchChat('test-chat-1', {}, { unset: ['agentConfig'] });
      expect(cleared.agentConfig).toBeUndefined();
      expect((await storage.getChat('test-chat-1'))?.agentConfig).toBeUndefined();
    });

    it('patchChat on a missing chat throws and writes nothing', async () => {
      adapter.save.mockClear();
      await expect(storage.patchChat('nope', { name: 'x' })).rejects.toThrow(/not found/);
      expect(adapter.save).not.toHaveBeenCalled();
    });

    it('patchProject on a missing project throws PROJECT_NOT_FOUND', async () => {
      await expect(storage.patchProject('nope', { name: 'x' })).rejects.toThrow(/not found/);
    });

    describe.each([
      ['the adapter alone', (inner: StorageAdapter): StorageAdapter => inner],
      [
        'CachedStorageAdapter',
        (inner: StorageAdapter): StorageAdapter => new CachedStorageAdapter(inner),
      ],
    ])('read-modify-writes over %s', (_stackLabel, wrap) => {
      let inner: ReturnType<typeof createMockAdapter>;
      let stacked: UnifiedStorage;

      beforeEach(async () => {
        inner = createMockAdapter();
        stacked = new UnifiedStorage(
          wrap(inner as unknown as StorageAdapter),
          mockEncryption as unknown as EncryptionCore
        );
        await stacked.initialize();
        await stacked.saveProject(createTestProject());
        await stacked.saveChat(createTestChat({ name: 'Original' }));
      });

      it('keeps every concurrent patch and pin, past a cached read and a slow unlocked one', async () => {
        // A slow backend: the read sees the row as it was when the request went
        // out, and its answer arrives after the pin was written
        const readNow = inner.get.getMockImplementation()!;
        let answerRead!: () => void;
        const readAnswered = new Promise<void>(resolve => {
          answerRead = resolve;
        });
        let slowReads = 0;
        inner.get.mockImplementationOnce(async (table: string, id: string) => {
          slowReads++;
          const row = await readNow(table, id);
          await readAnswered;
          return row;
        });
        const unlockedRead = stacked.getProject('test-project-1');
        await stacked.updatePinnedChats('test-project-1', ids => ['A', ...ids]);
        answerRead();
        expect((await unlockedRead)?.pinnedChatIds).toBeUndefined();
        expect(slowReads, 'the unlocked read reached the backend').toBe(1);
        await stacked.updatePinnedChats('test-project-1', ids => ['B', ...ids]);
        expect((await stacked.getProject('test-project-1'))?.pinnedChatIds).toEqual(['B', 'A']);

        // Pins share the settings lock and leave lastUsedAt at its seeded day,
        // which no write here has touched yet (a bump would differ by years,
        // not by a millisecond that may not have passed)
        const seededLastUsedAt = createTestProject().lastUsedAt;
        await Promise.all([
          stacked.patchProject('test-project-1', { temperature: 0.9 }),
          stacked.updatePinnedChats('test-project-1', ids => ['c1', ...ids]),
          stacked.updatePinnedChats('test-project-1', ids => ['c2', ...ids]),
        ]);
        expect(await stacked.getProject('test-project-1')).toMatchObject({
          temperature: 0.9,
          pinnedChatIds: ['c2', 'c1', 'B', 'A'],
          lastUsedAt: seededLastUsedAt,
        });

        // Fired without awaiting in between: without the per-record lock the
        // last whole-row write wins. The read primes the cache, so a patch that
        // trusted a stale cached row would show too.
        await stacked.getChat('test-chat-1');
        await Promise.all([
          stacked.patchChat('test-chat-1', { name: 'Renamed' }),
          stacked.patchChat('test-chat-1', { summary: 'A summary' }),
          stacked.patchProject('test-project-1', { systemPrompt: 'edited' }),
          stacked.patchProject('test-project-1', {}, { touch: true }),
        ]);
        expect(await stacked.getChat('test-chat-1')).toMatchObject({
          name: 'Renamed',
          summary: 'A summary',
        });
        const touched = (await stacked.getProject('test-project-1'))!;
        expect(touched).toMatchObject({
          systemPrompt: 'edited',
          temperature: 0.9,
          pinnedChatIds: ['c2', 'c1', 'B', 'A'],
        });
        expect(touched.lastUsedAt.getTime()).toBeGreaterThan(seededLastUsedAt.getTime());

        inner.save.mockClear();
        const unchanged = await stacked.updatePinnedChats('test-project-1', ids => ids);
        expect(unchanged.pinnedChatIds).toEqual(['c2', 'c1', 'B', 'A']);
        expect(inner.save).not.toHaveBeenCalled();
        // mutate gets a copy, so editing it in place is still a change
        await stacked.updatePinnedChats('test-project-1', ids => {
          ids.splice(1, 1);
          return ids;
        });
        expect((await stacked.getProject('test-project-1'))?.pinnedChatIds).toEqual([
          'c2',
          'B',
          'A',
        ]);

        const emptied = await stacked.updatePinnedChats('test-project-1', () => []);
        expect(emptied).not.toHaveProperty('pinnedChatIds');
        expect(await stacked.getProject('test-project-1')).not.toHaveProperty('pinnedChatIds');

        await expect(stacked.updatePinnedChats('nope', ids => ids)).rejects.toMatchObject({
          code: 'PROJECT_NOT_FOUND',
        });
      });
    });
  });

  describe('Messages CRUD', () => {
    beforeEach(async () => {
      await storage.initialize();
      const project = createTestProject();
      const chat = createTestChat();
      await storage.saveProject(project);
      await storage.saveChat(chat);
    });

    it('should save message', async () => {
      const message = createTestMessage();

      await storage.saveMessage('test-chat-1', message);

      // Messages use compression - check for "compressed:" prefix
      expect(adapter.save).toHaveBeenCalledWith(
        'messages',
        message.id,
        expect.stringContaining('compressed:'),
        expect.objectContaining({
          timestamp: expect.any(String),
          parentId: 'test-chat-1',
        })
      );
    });

    it('should get messages for chat', async () => {
      const msg1 = createTestMessage({ id: 'msg-1' });
      const msg2 = createTestMessage({ id: 'msg-2' });

      await storage.saveMessage('test-chat-1', msg1);
      await storage.saveMessage('test-chat-1', msg2);

      const result = await storage.getMessages('test-chat-1');

      expect(result.length).toBe(2);
    });

    it('should delete messages after specific message', async () => {
      const msg1 = createTestMessage({ id: 'msg-1' });
      const msg2 = createTestMessage({ id: 'msg-2' });
      const msg3 = createTestMessage({ id: 'msg-3' });

      await storage.saveMessage('test-chat-1', msg1);
      await storage.saveMessage('test-chat-1', msg2);
      await storage.saveMessage('test-chat-1', msg3);

      await storage.deleteMessagesAfter('test-chat-1', 'msg-1');

      const remaining = await storage.getMessages('test-chat-1');
      expect(remaining.length).toBe(1);
      expect(remaining[0].id).toBe('msg-1');
    });

    it('should delete message and all after it', async () => {
      const msg1 = createTestMessage({ id: 'msg-1' });
      const msg2 = createTestMessage({ id: 'msg-2' });
      const msg3 = createTestMessage({ id: 'msg-3' });

      await storage.saveMessage('test-chat-1', msg1);
      await storage.saveMessage('test-chat-1', msg2);
      await storage.saveMessage('test-chat-1', msg3);

      await storage.deleteMessageAndAfter('test-chat-1', 'msg-2');

      const remaining = await storage.getMessages('test-chat-1');
      expect(remaining.length).toBe(1);
      expect(remaining[0].id).toBe('msg-1');
    });

    it('should get message count for chat', async () => {
      const msg1 = createTestMessage({ id: 'msg-1' });
      const msg2 = createTestMessage({ id: 'msg-2' });

      await storage.saveMessage('test-chat-1', msg1);
      await storage.saveMessage('test-chat-1', msg2);

      const count = await storage.getMessageCount('test-chat-1');

      expect(count).toBe(2);
    });
  });

  describe('Data Management', () => {
    beforeEach(async () => {
      await storage.initialize();
    });

    it('should purge all data', async () => {
      // Add some data
      const apiDef = createTestAPIDefinition();
      const project = createTestProject();
      await storage.saveAPIDefinition(apiDef);
      await storage.saveProject(project);

      await storage.purgeAllData();

      expect(adapter.clearAll).toHaveBeenCalled();
      // Phase 1.5: storage forgets the in-memory key via the
      // `EncryptionCore.forget()` API. The legacy `clearCEK()` (which
      // also touched localStorage) is now the frontend's responsibility.
      expect(mockEncryption.forget).toHaveBeenCalled();
    });

    it('should require re-init after purge', async () => {
      await storage.purgeAllData();

      // Phase 1.5: purgeAllData drops the in-memory CEK and marks
      // storage uninitialized; the caller (GremlinServer / OOBE) is
      // responsible for re-keying via a fresh `init`. The mock keeps
      // `isInitialized()` returning true so a re-initialize call still
      // succeeds.
      await storage.initialize();
      const apiDef = createTestAPIDefinition();
      await storage.saveAPIDefinition(apiDef);

      const result = await storage.getAPIDefinition(apiDef.id);
      expect(result).not.toBeNull();
    });
  });

  describe('Encryption Integration', () => {
    beforeEach(async () => {
      await storage.initialize();
    });

    it('should encrypt data before storage', async () => {
      const apiDef = createTestAPIDefinition();

      await storage.saveAPIDefinition(apiDef);

      expect(mockEncryption.encrypt).toHaveBeenCalled();
    });

    it('should decrypt data after retrieval', async () => {
      const apiDef = createTestAPIDefinition();
      await storage.saveAPIDefinition(apiDef);

      await storage.getAPIDefinition(apiDef.id);

      expect(mockEncryption.decryptWithDecompression).toHaveBeenCalled();
    });

    it('should handle decryption errors gracefully', async () => {
      mockEncryption.decrypt.mockRejectedValueOnce(new Error('Decryption failed'));

      const apiDef = createTestAPIDefinition();
      await storage.saveAPIDefinition(apiDef);

      const result = await storage.getAPIDefinitions();

      // Should skip corrupted record and continue
      expect(result).toBeDefined();
    });
  });

  describe('Attachment Manager', () => {
    beforeEach(async () => {
      await storage.initialize();
      const project = createTestProject();
      const chat = createTestChat();
      await storage.saveProject(project);
      await storage.saveChat(chat);
    });

    describe('getAllAttachmentSections', () => {
      it('should return empty array when no attachments exist', async () => {
        const sections = await storage.getAllAttachmentSections();

        expect(sections).toEqual([]);
      });

      it('should return sections grouped by chat', async () => {
        // Create message with attachment
        const attachment = createTestAttachment({ id: 'att-1' });
        const message = createTestMessage({
          id: 'msg-with-att',
          content: {
            type: 'text',
            content: 'Message with attachment',
            attachmentIds: ['att-1'],
          },
        });

        await storage.saveMessage('test-chat-1', message);
        await storage.saveAttachment('msg-with-att', attachment);

        const sections = await storage.getAllAttachmentSections();

        expect(sections.length).toBe(1);
        expect(sections[0].chatId).toBe('test-chat-1');
        expect(sections[0].chatName).toBe('Test Chat');
        expect(sections[0].projectId).toBe('test-project-1');
        expect(sections[0].projectName).toBe('Test Project');
        expect(sections[0].attachments.length).toBe(1);
        expect(sections[0].attachments[0].id).toBe('att-1');
        expect(sections[0].attachments[0].messageId).toBe('msg-with-att');
      });

      it('should sort sections by chat timestamp descending', async () => {
        // Create two chats with different timestamps (explicitly set)
        const oldChat = createTestChat({
          id: 'old-chat',
          name: 'Old Chat',
          lastModifiedAt: new Date('2024-01-01T00:00:00Z'),
        });
        const newChat = createTestChat({
          id: 'new-chat',
          name: 'New Chat',
          lastModifiedAt: new Date('2024-06-01T00:00:00Z'),
        });
        await storage.saveChat(oldChat);
        await storage.saveChat(newChat);

        // Create messages with attachments (using adapter directly to avoid lastModifiedAt updates)
        const msg1 = createTestMessage({
          id: 'msg-old',
          content: { type: 'text', content: 'Old msg', attachmentIds: ['att-old'] },
        });
        const msg2 = createTestMessage({
          id: 'msg-new',
          content: { type: 'text', content: 'New msg', attachmentIds: ['att-new'] },
        });

        // Use adapter.save directly to avoid updating chat timestamps
        const msg1Data = { ...msg1, timestamp: msg1.timestamp.toISOString() };
        const msg2Data = { ...msg2, timestamp: msg2.timestamp.toISOString() };
        await adapter.save('messages', 'msg-old', `compressed:${JSON.stringify(msg1Data)}`, {
          timestamp: msg1.timestamp.toISOString(),
          parentId: 'old-chat',
        });
        await adapter.save('messages', 'msg-new', `compressed:${JSON.stringify(msg2Data)}`, {
          timestamp: msg2.timestamp.toISOString(),
          parentId: 'new-chat',
        });
        await storage.saveAttachment('msg-old', createTestAttachment({ id: 'att-old' }));
        await storage.saveAttachment('msg-new', createTestAttachment({ id: 'att-new' }));

        const sections = await storage.getAllAttachmentSections();

        expect(sections.length).toBe(2);
        // Newer chat should be first
        expect(sections[0].chatId).toBe('new-chat');
        expect(sections[1].chatId).toBe('old-chat');
      });

      it('should include multiple attachments from same message', async () => {
        const msg = createTestMessage({
          id: 'msg-multi',
          content: {
            type: 'text',
            content: 'Multi attachment',
            attachmentIds: ['att-1', 'att-2', 'att-3'],
          },
        });

        await storage.saveMessage('test-chat-1', msg);
        await storage.saveAttachment('msg-multi', createTestAttachment({ id: 'att-1' }));
        await storage.saveAttachment('msg-multi', createTestAttachment({ id: 'att-2' }));
        await storage.saveAttachment('msg-multi', createTestAttachment({ id: 'att-3' }));

        const sections = await storage.getAllAttachmentSections();

        expect(sections[0].attachments.length).toBe(3);
      });
    });

    describe('deleteAttachment', () => {
      it('should delete a single attachment and return messageId', async () => {
        const attachment = createTestAttachment({ id: 'att-to-delete' });
        const message = createTestMessage({
          id: 'msg-1',
          content: {
            type: 'text',
            content: 'Test',
            attachmentIds: ['att-to-delete'],
          },
        });

        await storage.saveMessage('test-chat-1', message);
        await storage.saveAttachment('msg-1', attachment);

        const messageId = await storage.deleteAttachment('att-to-delete');

        expect(messageId).toBe('msg-1');
        expect(adapter.delete).toHaveBeenCalledWith('attachments', 'att-to-delete');
      });

      it('should return null if attachment not found', async () => {
        const messageId = await storage.deleteAttachment('non-existent');

        expect(messageId).toBeNull();
      });
    });

    describe('deleteAttachmentsOlderThan', () => {
      it('should delete attachments older than specified days', async () => {
        // Old message (30 days ago)
        const oldMsg = createTestMessage({
          id: 'old-msg',
          timestamp: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
          content: {
            type: 'text',
            content: 'Old message',
            attachmentIds: ['old-att'],
          },
        });

        // Recent message (1 day ago)
        const recentMsg = createTestMessage({
          id: 'recent-msg',
          timestamp: new Date(Date.now() - 1 * 24 * 60 * 60 * 1000),
          content: {
            type: 'text',
            content: 'Recent message',
            attachmentIds: ['recent-att'],
          },
        });

        await storage.saveMessage('test-chat-1', oldMsg);
        await storage.saveMessage('test-chat-1', recentMsg);
        await storage.saveAttachment('old-msg', createTestAttachment({ id: 'old-att' }));
        await storage.saveAttachment('recent-msg', createTestAttachment({ id: 'recent-att' }));

        // Delete attachments older than 7 days
        const result = await storage.deleteAttachmentsOlderThan(7);

        expect(result.deleted).toBe(1);
        expect(result.updatedMessageIds).toContain('old-msg');
        expect(result.updatedMessageIds).not.toContain('recent-msg');
      });

      it('should return 0 deleted when no old attachments exist', async () => {
        const recentMsg = createTestMessage({
          id: 'recent-msg',
          timestamp: new Date(),
          content: {
            type: 'text',
            content: 'Recent message',
            attachmentIds: ['recent-att'],
          },
        });

        await storage.saveMessage('test-chat-1', recentMsg);
        await storage.saveAttachment('recent-msg', createTestAttachment({ id: 'recent-att' }));

        const result = await storage.deleteAttachmentsOlderThan(7);

        expect(result.deleted).toBe(0);
        expect(result.updatedMessageIds).toHaveLength(0);
      });
    });

    describe('updateMessageAttachmentIds', () => {
      it('should update message attachmentIds', async () => {
        const message = createTestMessage({
          id: 'msg-update',
          content: {
            type: 'text',
            content: 'Test',
            attachmentIds: ['att-1', 'att-2', 'att-3'],
          },
        });

        await storage.saveMessage('test-chat-1', message);

        // Remove att-2 from the list
        await storage.updateMessageAttachmentIds('test-chat-1', 'msg-update', ['att-1', 'att-3']);

        const messages = await storage.getMessages('test-chat-1');
        const updated = messages.find(m => m.id === 'msg-update');

        expect(updated?.content.attachmentIds).toEqual(['att-1', 'att-3']);
      });

      it('should handle empty attachmentIds array', async () => {
        const message = createTestMessage({
          id: 'msg-empty',
          content: {
            type: 'text',
            content: 'Test',
            attachmentIds: ['att-1'],
          },
        });

        await storage.saveMessage('test-chat-1', message);

        await storage.updateMessageAttachmentIds('test-chat-1', 'msg-empty', []);

        const messages = await storage.getMessages('test-chat-1');
        const updated = messages.find(m => m.id === 'msg-empty');

        expect(updated?.content.attachmentIds).toEqual([]);
      });
    });
  });
});
