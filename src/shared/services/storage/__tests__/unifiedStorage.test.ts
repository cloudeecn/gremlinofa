/**
 * Unit tests for UnifiedStorage
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { UnifiedStorage, CekOracleMismatchError, CEK_ORACLE_KEY } from '../unifiedStorage';
import { CachedStorageAdapter } from '../adapters/CachedStorageAdapter';
import type { StorageAdapter } from '../StorageAdapter';
import type { EncryptionCore } from '../../encryption/encryptionCore';
import {
  createMockAdapter,
  createMockEncryptionService,
  createTestAPIDefinition,
  createTestAttachment,
  createTestChat,
  createTestMessage,
  createTestProject,
} from './testUtils';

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

    it('should delete chat and cascade to messages', async () => {
      const chat = createTestChat();
      await storage.saveChat(chat);

      await storage.deleteChat(chat.id);

      expect(adapter.delete).toHaveBeenCalledWith('chats', chat.id);
      expect(adapter.deleteMany).toHaveBeenCalledWith('messages', {
        parentId: chat.id,
      });
    });

    it('should move chat between projects', async () => {
      const chat = createTestChat({ projectId: 'project-1' });
      await storage.saveChat(chat);

      await storage.moveChat(chat.id, 'project-2');

      const result = await storage.getChat(chat.id);
      expect(result?.projectId).toBe('project-2');
    });

    it('should clone chat to different project', async () => {
      const chat = createTestChat();
      const message = createTestMessage();
      await storage.saveChat(chat);
      await storage.saveMessage(chat.id, message);

      const cloned = await storage.cloneChat(chat.id, 'project-2');

      expect(cloned).not.toBeNull();
      expect(cloned?.id).not.toBe(chat.id);
      expect(cloned?.projectId).toBe('project-2');
      expect(cloned?.name).toContain('Test Chat');
    });

    it('should clone chat up to specific message', async () => {
      const chat = createTestChat({ messageCount: 3 });
      const msg1 = createTestMessage({
        id: 'msg-1',
        timestamp: new Date('2024-01-01'),
        content: { type: 'text', content: 'First message' },
      });
      const msg2 = createTestMessage({
        id: 'msg-2',
        timestamp: new Date('2024-01-02'),
        content: { type: 'text', content: 'Second message' },
      });
      const msg3 = createTestMessage({
        id: 'msg-3',
        timestamp: new Date('2024-01-03'),
        content: { type: 'text', content: 'Third message' },
      });

      await storage.saveChat(chat);
      await storage.saveMessage(chat.id, msg1);
      await storage.saveMessage(chat.id, msg2);
      await storage.saveMessage(chat.id, msg3);

      // Clone up to (but not including) msg-2, so should only copy msg-1
      const cloned = await storage.cloneChat(chat.id, 'project-2', 'msg-2');

      expect(cloned).not.toBeNull();
      const messages = await storage.getMessages(cloned!.id);
      // Should have exactly 1 message (msg-1 only, with new ID but same content)
      expect(messages.length).toBe(1);
      expect(messages[0].content.content).toBe('First message');
      // The fork counts its own messages, not the source's
      expect(cloned!.messageCount).toBe(1);
    });

    it('tip-cloning an agy chat preserves the model and sets agyForkFromSessionId', async () => {
      const chat = createTestChat({
        agySessionId: 'agy-sess',
        apiDefinitionId: 'api_agy',
        modelId: 'gemini-3.8-flash-low',
      });
      await storage.saveChat(chat);
      await storage.saveMessage(chat.id, createTestMessage());

      const cloned = await storage.cloneChat(chat.id, chat.projectId);

      expect(cloned).toMatchObject({
        agyForkFromSessionId: 'agy-sess',
        apiDefinitionId: 'api_agy',
        modelId: 'gemini-3.8-flash-low',
      });
      expect(cloned!.agySessionId).toBeUndefined();
      expect(cloned!.agyUnavailable).toBeUndefined();
      const stored = await storage.getChat(cloned!.id);
      expect(stored!.agySessionId).toBeUndefined();
      expect(stored!.agyForkFromSessionId).toBe('agy-sess');
      expect(stored!.agyUnavailable).toBeUndefined();
      // The source keeps its session.
      expect((await storage.getChat(chat.id))!.agySessionId).toBe('agy-sess');
    });

    it('tip-cloning an un-sent lazy-forked agy chat forwards agyForkFromSessionId', async () => {
      const chat = createTestChat({
        id: 'lazy-clone',
        agyForkFromSessionId: 'agy-root',
        apiDefinitionId: 'api_agy',
        modelId: 'gemini-3.8-flash',
      });
      await storage.saveChat(chat);
      await storage.saveMessage(chat.id, createTestMessage());

      const again = await storage.cloneChat(chat.id, chat.projectId);

      expect(again).toMatchObject({
        agyForkFromSessionId: 'agy-root',
        apiDefinitionId: 'api_agy',
        modelId: 'gemini-3.8-flash',
      });
      expect(again!.agySessionId).toBeUndefined();
      expect(again!.agyUnavailable).toBeUndefined();
    });

    it('mid-history forking an agy chat drops the session/model and sets agyUnavailable', async () => {
      const chat = createTestChat({
        id: 'agy-mid-fork',
        agySessionId: 'agy-sess',
        apiDefinitionId: 'api_agy',
        modelId: 'gemini-3.8-flash-low',
      });
      await storage.saveChat(chat);
      await storage.saveMessage(
        chat.id,
        createTestMessage({ id: 'msg-1', timestamp: new Date('2024-01-01') })
      );
      await storage.saveMessage(
        chat.id,
        createTestMessage({ id: 'msg-2', timestamp: new Date('2024-01-02') })
      );

      const forked = await storage.cloneChat(chat.id, chat.projectId, 'msg-2');

      expect(forked).toMatchObject({ agyUnavailable: true, apiDefinitionId: null, modelId: null });
      expect(forked!.agySessionId).toBeUndefined();
      expect(forked!.agyForkFromSessionId).toBeUndefined();
      const stored = await storage.getChat(forked!.id);
      expect(stored!.agyUnavailable).toBe(true);
      expect(stored!.agySessionId).toBeUndefined();
      expect(stored!.agyForkFromSessionId).toBeUndefined();
      // The source keeps its session.
      expect((await storage.getChat(chat.id))!.agySessionId).toBe('agy-sess');
    });

    it('keeps the bar on a clone of a clone, and the model on a non-agy chat', async () => {
      const barred = createTestChat({ id: 'barred', agyUnavailable: true, modelId: 'gpt-x' });
      await storage.saveChat(barred);
      const again = await storage.cloneChat(barred.id, barred.projectId);
      expect(again).toMatchObject({ agyUnavailable: true, modelId: 'gpt-x' });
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

    it('concurrent disjoint patches on the same chat do not lose each other', async () => {
      // Fire both without awaiting between — the per-record lock must serialize
      // the read-merge-write so neither field is dropped. Without it this is a
      // classic lost-update (last write wins on the whole row).
      await Promise.all([
        storage.patchChat('test-chat-1', { name: 'Renamed' }),
        storage.patchChat('test-chat-1', { summary: 'A summary' }),
      ]);

      const reloaded = await storage.getChat('test-chat-1');
      expect(reloaded?.name).toBe('Renamed');
      expect(reloaded?.summary).toBe('A summary');
    });

    it('concurrent disjoint patches on the same project do not lose each other', async () => {
      await Promise.all([
        storage.patchProject('test-project-1', { systemPrompt: 'edited' }),
        storage.patchProject('test-project-1', {}, { touch: true }),
      ]);

      const reloaded = await storage.getProject('test-project-1');
      expect(reloaded?.systemPrompt).toBe('edited');
    });

    it('updatePinnedChats shares the project lock, skips no-op writes and drops an empty list', async () => {
      const lastUsedAt = (await storage.getProject('test-project-1'))!.lastUsedAt;
      await Promise.all([
        storage.patchProject('test-project-1', { systemPrompt: 'edited' }),
        storage.updatePinnedChats('test-project-1', ids => ['c1', ...ids]),
        storage.updatePinnedChats('test-project-1', ids => ['c2', ...ids]),
      ]);

      const reloaded = await storage.getProject('test-project-1');
      expect(reloaded?.systemPrompt).toBe('edited');
      expect(reloaded?.pinnedChatIds).toEqual(['c2', 'c1']);
      expect(reloaded?.lastUsedAt).toEqual(lastUsedAt);

      adapter.save.mockClear();
      const unchanged = await storage.updatePinnedChats('test-project-1', ids => ids);
      expect(unchanged.pinnedChatIds).toEqual(['c2', 'c1']);
      expect(adapter.save).not.toHaveBeenCalled();

      const emptied = await storage.updatePinnedChats('test-project-1', () => []);
      expect(emptied).not.toHaveProperty('pinnedChatIds');
      expect(await storage.getProject('test-project-1')).not.toHaveProperty('pinnedChatIds');

      await expect(storage.updatePinnedChats('nope', ids => ids)).rejects.toMatchObject({
        code: 'PROJECT_NOT_FOUND',
      });
    });

    it('composes with CachedStorageAdapter — invalidation + lock prevent stale-read clobber', async () => {
      const cachedStorage = new UnifiedStorage(
        new CachedStorageAdapter(createMockAdapter() as unknown as StorageAdapter),
        mockEncryption as unknown as EncryptionCore
      );
      await cachedStorage.initialize();
      await cachedStorage.saveProject(createTestProject());
      await cachedStorage.saveChat(createTestChat({ name: 'Original' }));
      // Prime the get-cache so a stale cached read would be observable if the
      // patch didn't read fresh under the lock.
      await cachedStorage.getChat('test-chat-1');

      await Promise.all([
        cachedStorage.patchChat('test-chat-1', { name: 'Renamed' }),
        cachedStorage.patchChat('test-chat-1', { summary: 'S' }),
      ]);

      const reloaded = await cachedStorage.getChat('test-chat-1');
      expect(reloaded?.name).toBe('Renamed');
      expect(reloaded?.summary).toBe('S');
    });

    it('composes with CachedStorageAdapter — an unlocked read overlapping a pin write leaves no stale row behind', async () => {
      const inner = createMockAdapter();
      const cachedStorage = new UnifiedStorage(
        new CachedStorageAdapter(inner as unknown as StorageAdapter),
        mockEncryption as unknown as EncryptionCore
      );
      await cachedStorage.initialize();
      await cachedStorage.saveProject(createTestProject());

      // A slow backend: the read sees the row as it was when the request went
      // out, and its answer arrives after the pin was written
      const readNow = inner.get.getMockImplementation()!;
      let answerRead!: () => void;
      const readAnswered = new Promise<void>(resolve => {
        answerRead = resolve;
      });
      inner.get.mockImplementationOnce(async (table: string, id: string) => {
        const row = await readNow(table, id);
        await readAnswered;
        return row;
      });

      const unlockedRead = cachedStorage.getProject('test-project-1');
      await cachedStorage.updatePinnedChats('test-project-1', ids => ['A', ...ids]);
      answerRead();
      expect((await unlockedRead)?.pinnedChatIds).toBeUndefined();

      await cachedStorage.updatePinnedChats('test-project-1', ids => ['B', ...ids]);
      expect((await cachedStorage.getProject('test-project-1'))?.pinnedChatIds).toEqual(['B', 'A']);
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
