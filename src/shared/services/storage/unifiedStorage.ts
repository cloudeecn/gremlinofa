/**
 * Unified Storage Service
 * Provides high-level API for all data operations
 * Uses platform-specific adapters (IndexedDB, Core Data, SQLite)
 */

import type {
  APIDefinition,
  AttachmentSection,
  Chat,
  Message,
  MessageAttachment,
  MinionChat,
  Model,
  Project,
} from '../../protocol/types';
import { computeAgyCloneLineage, type AgyCloneLineage } from '../../engine/lib/managedLoopRewind';
import { generateUniqueId } from '../../protocol/idGenerator';
import type { AdminRecordView } from '../../protocol/methods';
import { ProtocolError } from '../../protocol/protocolError';
import { decompressString } from '../compression/compressionService';
import type { EncryptionCore } from '../encryption/encryptionCore';
import { withKeyedLock } from './recordLock';
import { type QueryCursor, type StorageAdapter, type TableName, Tables } from './StorageAdapter';

export class CekOracleMismatchError extends Error {
  constructor() {
    super('CEK oracle verification failed — wrong encryption key');
    this.name = 'CekOracleMismatchError';
  }
}

export const CEK_ORACLE_KEY = 'cek_oracle';
const CEK_ORACLE_STATIC = 'GREMLIN_OK';
/**
 * Placeholder for `app_metadata` rows' NOT NULL `encryptedData` column — the
 * real payload lives in plaintext `unencryptedData`.
 */
const METADATA_SENTINEL = '__METADATA__';

/**
 * The agy fields of a clone or promotion (see `computeAgyCloneLineage`), every
 * one set explicitly: `cloneChat` spreads the source row, and a field left out
 * would carry the source's value over (a stale `agyForkFromMessageId` next to
 * a fresh fork source forks at the wrong turn). `unavailable` also drops the
 * agy model; the other kinds keep `inheritedUnavailable`, the source's bar.
 */
export function agyCloneFields(
  lineage: AgyCloneLineage,
  inheritedUnavailable: boolean | undefined
): Partial<Chat> {
  switch (lineage.kind) {
    case 'none':
      return {
        agySessionId: undefined,
        agyForkFromSessionId: undefined,
        agyForkFromMessageId: undefined,
        agyUnavailable: inheritedUnavailable,
      };
    case 'fork':
      return {
        agySessionId: undefined,
        agyForkFromSessionId: lineage.agyForkFromSessionId,
        agyForkFromMessageId: lineage.agyForkFromMessageId,
        agyUnavailable: inheritedUnavailable,
      };
    case 'unavailable':
      return {
        agySessionId: undefined,
        agyForkFromSessionId: undefined,
        agyForkFromMessageId: undefined,
        agyUnavailable: true,
        apiDefinitionId: null,
        modelId: null,
      };
  }
}

export class UnifiedStorage {
  private adapter: StorageAdapter;
  private encryption: EncryptionCore;
  private initialized = false;

  /**
   * `GremlinServer.init()` constructs a fresh `UnifiedStorage` paired with
   * a freshly-keyed `EncryptionCore`. The encryption instance MUST already
   * have a CEK loaded (via `initializeWithCEK`) before `initialize()` is
   * called — `UnifiedStorage` never reaches into localStorage to bring up
   * encryption itself. The Phase 1.5 split makes that contract type-level:
   * the field is typed as `EncryptionCore`, which has no `getCEK()` /
   * `clearCEK()` / `initialize()` methods.
   */
  constructor(adapter: StorageAdapter, encryption: EncryptionCore) {
    this.adapter = adapter;
    this.encryption = encryption;
  }

  /**
   * Get the storage adapter for direct access (e.g., import/export)
   */
  getAdapter(): StorageAdapter {
    return this.adapter;
  }

  /**
   * Get storage quota information
   * Returns usage and quota in bytes, or null if unavailable
   * Only works for local IndexedDB storage (returns null for remote)
   */
  async getStorageQuota(): Promise<{ usage: number; quota: number } | null> {
    return this.adapter.getStorageQuota();
  }

  /**
   * Check if storage is empty (no projects, chats, or messages)
   * Used to determine if migration mode should be offered
   */
  async isStorageEmpty(): Promise<boolean> {
    const projectCount = await this.adapter.count(Tables.PROJECTS);
    const chatCount = await this.adapter.count(Tables.CHATS);
    const messageCount = await this.adapter.count(Tables.MESSAGES);

    return projectCount === 0 && chatCount === 0 && messageCount === 0;
  }

  /**
   * Purge all data — delete every database row and forget the in-memory
   * CEK. Caller-side cleanup (clearing the localStorage CEK string,
   * triggering OOBE on the next reload, clearing draft text via
   * `clearAllDrafts`) is the frontend's responsibility: `UnifiedStorage`
   * runs in the worker and has no access to `localStorage`.
   * `DataManagerPage` already calls `clearAllDrafts()` after invoking
   * `gremlinClient.purgeAllData()`. WARNING: irreversible.
   */
  async purgeAllData(): Promise<void> {
    console.debug('[Storage] Purging all data...');

    // Clear all database tables
    await this.adapter.clearAll();
    console.debug('[Storage] Database cleared');

    // Drop the in-memory CEK so subsequent encrypt/decrypt calls throw.
    // The frontend handles localStorage CEK cleanup separately.
    this.encryption.forget();
    console.debug('[Storage] Encryption key forgotten');

    // Mark uninitialized so a future `init` reseeds defaults via the
    // normal lifecycle.
    this.initialized = false;
    console.debug('[Storage] Reset initialization flag');
  }

  /**
   * Initialize storage. The adapter is decided at construction time
   * (`createStorage` or `GremlinServer.init()` builds the right one from
   * the storage config), so this just brings up the adapter and seeds
   * defaults. The caller MUST have already loaded a CEK into the
   * encryption core via `initializeWithCEK` — this method throws if not.
   */
  async initialize(): Promise<void> {
    console.debug('[Storage] Starting initialization...');
    if (this.initialized) {
      console.debug('[Storage] Already initialized, skipping');
      return;
    }

    // Encryption is the caller's responsibility. We type the field as
    // `EncryptionCore`, which has no `initialize()` lifecycle of its own —
    // the only way to load a key is `initializeWithCEK`, which the worker
    // calls inside `GremlinServer.init` before constructing this storage
    // instance.
    if (!this.encryption.isInitialized()) {
      throw new Error(
        'UnifiedStorage.initialize: encryption core has no CEK — call initializeWithCEK first'
      );
    }

    // Initialize adapter (IndexedDB or RemoteStorage)
    console.debug('[Storage] Initializing adapter...');
    await this.adapter.initialize();
    console.debug('[Storage] Adapter initialized');

    // Verify the CEK oracle before touching any data. On mismatch the
    // error propagates to GremlinServer.init(), which reverts to dormant.
    console.debug('[Storage] Verifying CEK oracle...');
    await this.verifyCekOracle();
    console.debug('[Storage] CEK oracle verified');

    // Create default API definitions if needed
    console.debug('[Storage] Initializing default API definitions...');
    await this.initializeDefaults();
    console.debug('[Storage] Default API definitions initialized');

    this.initialized = true;
    console.debug('[Storage] Initialization complete!');
  }

  /**
   * Encrypt data
   */
  async encrypt(data: unknown): Promise<string> {
    const json = JSON.stringify(data);
    return this.encryption.encrypt(json);
  }

  /**
   * Decrypt data
   */
  async decrypt<T>(encrypted: string): Promise<T> {
    // Compression-aware: auto-detects the "GZ" prefix so rows that were
    // (re-)encrypted with compression — e.g. by an older CEK rotation —
    // stay readable. Plain rows pass through unchanged.
    const json = await this.encryption.decryptWithDecompression(encrypted);
    return JSON.parse(json);
  }

  // ===== API Definitions =====

  async getAPIDefinitions(): Promise<APIDefinition[]> {
    const records = await this.adapter.query(Tables.API_DEFINITIONS, {
      orderBy: 'timestamp',
      orderDirection: 'desc',
    });

    const definitions: APIDefinition[] = [];
    for (const record of records) {
      try {
        const def = await this.decrypt<APIDefinition>(record.encryptedData);
        definitions.push({
          ...def,
          createdAt: new Date(def.createdAt),
          updatedAt: new Date(def.updatedAt),
        });
      } catch (error) {
        console.error('Failed to decrypt API definition:', error);
      }
    }

    return definitions;
  }

  async getAPIDefinition(id: string): Promise<APIDefinition | null> {
    const record = await this.adapter.get(Tables.API_DEFINITIONS, id);
    if (!record) return null;

    try {
      const def = await this.decrypt<APIDefinition>(record.encryptedData);
      return {
        ...def,
        createdAt: new Date(def.createdAt),
        updatedAt: new Date(def.updatedAt),
      };
    } catch (error) {
      console.error('Failed to decrypt API definition:', error);
      return null;
    }
  }

  async saveAPIDefinition(definition: APIDefinition): Promise<void> {
    const data = {
      ...definition,
      createdAt: definition.createdAt.toISOString(),
      updatedAt: definition.updatedAt.toISOString(),
    };

    const encrypted = await this.encrypt(data);
    await this.adapter.save(Tables.API_DEFINITIONS, definition.id, encrypted, {
      timestamp: definition.updatedAt.toISOString(),
    });
  }

  async deleteAPIDefinition(id: string): Promise<void> {
    await this.adapter.delete(Tables.API_DEFINITIONS, id);
    // Also delete associated models cache
    await this.adapter.delete(Tables.MODELS_CACHE, id);
  }

  // ===== Models Cache =====
  async getModel(apiDefinitionId: string, modelId: string): Promise<Model | undefined> {
    // TODO add in-memory cache
    return (await this.getModelsWithCache(apiDefinitionId)).models
      .filter(model => model.id === modelId)
      .at(0);
  }

  async getModelsWithCache(apiDefinitionId: string): Promise<{
    models: Model[];
    cachedAt: Date | null;
  }> {
    const record = await this.adapter.get(Tables.MODELS_CACHE, apiDefinitionId);
    if (!record) return { models: [], cachedAt: null };

    try {
      // Automatically detects and decompresses if "GZ" prefix present
      const json = await this.encryption.decryptWithDecompression(record.encryptedData);
      const data = JSON.parse(json);
      // Get timestamp from metadata (ISO string)
      const cachedAt = record.timestamp ? new Date(record.timestamp) : null;
      return { models: data.models || [], cachedAt };
    } catch (error) {
      console.error('Failed to decrypt models:', error);
      return { models: [], cachedAt: null };
    }
  }

  async saveModels(apiDefinitionId: string, models: Model[]): Promise<void> {
    const data = { models };
    // Use compression for all new model caches (same as messages)
    const encrypted = await this.encryption.encryptWithCompression(JSON.stringify(data), true);
    const cachedAt = new Date().toISOString();

    await this.adapter.save(Tables.MODELS_CACHE, apiDefinitionId, encrypted, {
      timestamp: cachedAt,
    });
    console.debug(`[Storage] Saved ${models.length} models for ${apiDefinitionId} at ${cachedAt}`);
  }

  async deleteModels(apiDefinitionId: string): Promise<void> {
    await this.adapter.delete(Tables.MODELS_CACHE, apiDefinitionId);
  }

  // ===== Projects =====

  async getProjects(): Promise<Project[]> {
    const records = await this.adapter.query(Tables.PROJECTS, {
      orderBy: 'timestamp',
      orderDirection: 'desc',
    });

    const projects: Project[] = [];
    for (const record of records) {
      try {
        const proj = await this.decrypt<Project>(record.encryptedData);
        projects.push({
          ...proj,
          createdAt: new Date(proj.createdAt),
          lastUsedAt: new Date(proj.lastUsedAt),
        });
      } catch (error) {
        console.error('Failed to decrypt project:', error);
      }
    }

    return projects;
  }

  async getProject(id: string): Promise<Project | null> {
    const record = await this.adapter.get(Tables.PROJECTS, id);
    if (!record) return null;

    try {
      const proj = await this.decrypt<Project>(record.encryptedData);
      return {
        ...proj,
        createdAt: new Date(proj.createdAt),
        lastUsedAt: new Date(proj.lastUsedAt),
      };
    } catch (error) {
      console.error('Failed to decrypt project:', error);
      return null;
    }
  }

  /** Create or fully overwrite a project. Use `patchProject` for updates. */
  async saveProject(project: Project): Promise<void> {
    await withKeyedLock(`${Tables.PROJECTS}:${project.id}`, () => this.writeProjectRecord(project));
  }

  /**
   * Surgically update a project: read the latest stored record, overlay
   * `fields`, clear any `unset` keys, optionally bump `lastUsedAt` (`touch`),
   * write back, and return the merged project. Serialized per project id so a
   * finishing loop's `lastUsedAt` bump can't clobber a concurrent settings
   * edit (and vice versa). Throws `PROJECT_NOT_FOUND` rather than creating.
   *
   * `unset` (not `fields: { x: undefined }`) is how clears cross the wire:
   * `JSON.stringify` drops undefined-valued keys, so an undefined field would
   * arrive as "absent" → preserved instead of cleared.
   */
  async patchProject(
    projectId: string,
    fields: Partial<Project>,
    opts?: { touch?: boolean; unset?: (keyof Project)[] }
  ): Promise<Project> {
    return this.updateProjectRecord(projectId, stored => {
      const merged: Project = { ...stored, ...fields };
      const mutable = merged as unknown as Record<string, unknown>;
      for (const key of opts?.unset ?? []) {
        delete mutable[key as string];
      }
      if (opts?.touch) {
        merged.lastUsedAt = new Date();
      }
      return merged;
    });
  }

  /**
   * Rewrite a project's `pinnedChatIds` from the latest stored list, under the
   * same lock as `patchProject`, so a pin and a settings save made at the same
   * time keep each other. `mutate` gets a copy (empty when nothing is pinned);
   * an empty answer deletes the key. Doesn't bump `lastUsedAt`. Writes nothing
   * when the list comes back unchanged. Throws `PROJECT_NOT_FOUND`.
   *
   * Never call this from `deleteChat`: `deleteProject` holds this project's
   * lock while it deletes the chats, and the lock is not reentrant.
   */
  async updatePinnedChats(
    projectId: string,
    mutate: (ids: string[]) => string[]
  ): Promise<Project> {
    return this.updateProjectRecord(projectId, stored => {
      const { pinnedChatIds: current = [], ...rest } = stored;
      const next = mutate([...current]);
      if (next.length === current.length && next.every((id, i) => id === current[i])) {
        return stored;
      }
      return next.length > 0 ? { ...rest, pinnedChatIds: next } : rest;
    });
  }

  /**
   * Locked read-modify-write of one project. `update` returning the stored
   * object itself means "no change" and skips the write. Throws
   * `PROJECT_NOT_FOUND` rather than creating.
   */
  private updateProjectRecord(
    projectId: string,
    update: (stored: Project) => Project
  ): Promise<Project> {
    return withKeyedLock(`${Tables.PROJECTS}:${projectId}`, async () => {
      const stored = await this.getProject(projectId);
      if (!stored) {
        throw new ProtocolError('PROJECT_NOT_FOUND', `project ${projectId} not found`);
      }
      const updated = update(stored);
      if (updated !== stored) await this.writeProjectRecord(updated);
      return updated;
    });
  }

  /** Unlocked project write — caller must already hold the project's lock. */
  private async writeProjectRecord(project: Project): Promise<void> {
    const data = {
      ...project,
      createdAt: project.createdAt.toISOString(),
      lastUsedAt: project.lastUsedAt.toISOString(),
    };

    const encrypted = await this.encrypt(data);
    await this.adapter.save(Tables.PROJECTS, project.id, encrypted, {
      timestamp: project.lastUsedAt.toISOString(),
    });
  }

  async deleteProject(id: string): Promise<void> {
    await withKeyedLock(`${Tables.PROJECTS}:${id}`, async () => {
      // Delete all chats in project (which will cascade to messages). Each
      // deleteChat takes its own `chats:<id>` lock — distinct keys, no cycle.
      const chats = await this.getChats(id);
      for (const chat of chats) {
        await this.deleteChat(chat.id);
      }

      // Delete VFS data for this project
      await this.deleteVfsData(id);

      // Delete project
      await this.adapter.delete(Tables.PROJECTS, id);
    });
  }

  /**
   * Delete all VFS data for a project (vfs_meta, vfs_files, vfs_versions)
   * Called during project deletion to clean up the virtual filesystem
   */
  private async deleteVfsData(projectId: string): Promise<void> {
    // Delete VFS metadata (tree structure)
    const metaId = `vfs_meta_${projectId}`;
    await this.adapter.delete(Tables.VFS_META, metaId);

    // Get all vfs_files for this project to find their versions
    const files: { id: string }[] = [];
    let afterId: string | undefined;
    while (true) {
      const page = await this.adapter.exportPaginated(Tables.VFS_FILES, afterId, [
        'id',
        'parentId',
      ]);
      for (const row of page.rows) {
        if (row.parentId === projectId && row.id) {
          files.push({ id: row.id });
        }
      }
      if (!page.hasMore) break;
      afterId = page.rows[page.rows.length - 1]?.id;
    }

    // Delete all versions for each file, then delete the file
    for (const file of files) {
      await this.adapter.deleteMany(Tables.VFS_VERSIONS, { parentId: file.id });
      await this.adapter.delete(Tables.VFS_FILES, file.id);
    }
  }

  // ===== Chats =====

  async getChats(projectId: string): Promise<Chat[]> {
    const records = await this.adapter.query(Tables.CHATS, {
      parentId: projectId,
      orderBy: 'timestamp',
      orderDirection: 'desc',
    });

    const chats: Chat[] = [];
    for (const record of records) {
      try {
        const chat = await this.decrypt<Chat>(record.encryptedData);
        chats.push({
          ...chat,
          createdAt: new Date(chat.createdAt),
          lastModifiedAt: new Date(chat.lastModifiedAt),
        });
      } catch (error) {
        console.error('Failed to decrypt chat:', error);
      }
    }

    return chats;
  }

  /**
   * One page of a project's chats, newest first. Use this for anything a user
   * waits on: cost follows the page size, not the project's chat count.
   * `nextCursor` is absent on the last page, and when the adapter returned rows
   * without ids (a storage-backend that predates paging answers with every
   * row, which is the whole list).
   */
  async getChatsPage(
    projectId: string,
    page: { limit: number; before?: QueryCursor }
  ): Promise<{ chats: Chat[]; nextCursor?: QueryCursor }> {
    const records = await this.adapter.query(Tables.CHATS, {
      parentId: projectId,
      limit: page.limit,
      before: page.before,
    });

    const decrypted = await Promise.all(
      records.map(async record => {
        try {
          const chat = await this.decrypt<Chat>(record.encryptedData);
          return {
            ...chat,
            createdAt: new Date(chat.createdAt),
            lastModifiedAt: new Date(chat.lastModifiedAt),
          };
        } catch (error) {
          console.error('Failed to decrypt chat:', error);
          return null;
        }
      })
    );

    const last = records.at(-1);
    const nextCursor =
      records.length === page.limit && last?.id !== undefined && last.timestamp !== undefined
        ? { timestamp: last.timestamp, id: last.id }
        : undefined;

    return { chats: decrypted.filter(chat => chat !== null), nextCursor };
  }

  async getChat(id: string): Promise<Chat | null> {
    const record = await this.adapter.get(Tables.CHATS, id);
    if (!record) return null;

    try {
      const chat = await this.decrypt<Chat>(record.encryptedData);

      return {
        ...chat,
        createdAt: new Date(chat.createdAt),
        lastModifiedAt: new Date(chat.lastModifiedAt),
      };
    } catch (error) {
      console.error('Failed to decrypt chat:', error);
      return null;
    }
  }

  /** Create or fully overwrite a chat. Use `patchChat` for updates. */
  async saveChat(chat: Chat): Promise<void> {
    await withKeyedLock(`${Tables.CHATS}:${chat.id}`, () => this.writeChatRecord(chat));
  }

  /**
   * Surgically update a chat: read the latest stored record, overlay `fields`,
   * clear any `unset` keys, optionally bump `lastModifiedAt` (`touch`), write
   * back, and return the merged chat. Serialized per chat id so a running
   * loop's token-total patches and a concurrent user rename touch disjoint
   * fields without losing each other. Throws `CHAT_NOT_FOUND` rather than
   * creating a row (guards a cached-`null` read from resurrecting a deleted
   * chat).
   *
   * Clears MUST go through `unset`, never `fields: { x: undefined }` — the JSON
   * wire drops undefined-valued keys, so the spread overlay does NOT carry a
   * clear across a transport. Do not "optimize" by filtering undefined out of
   * `fields`; the no-filter spread is intentional.
   */
  async patchChat(
    chatId: string,
    fields: Partial<Chat>,
    opts?: { touch?: boolean; unset?: (keyof Chat)[] }
  ): Promise<Chat> {
    return withKeyedLock(`${Tables.CHATS}:${chatId}`, async () => {
      const stored = await this.getChat(chatId);
      if (!stored) {
        throw new ProtocolError('CHAT_NOT_FOUND', `chat ${chatId} not found`);
      }
      const merged: Chat = { ...stored, ...fields };
      const mutable = merged as unknown as Record<string, unknown>;
      for (const key of opts?.unset ?? []) {
        delete mutable[key as string];
      }
      if (opts?.touch) {
        merged.lastModifiedAt = new Date();
      }
      await this.writeChatRecord(merged);
      return merged;
    });
  }

  /** Unlocked chat write — caller must already hold the chat's lock. */
  private async writeChatRecord(chat: Chat): Promise<void> {
    const data = {
      ...chat,
      createdAt: chat.createdAt.toISOString(),
      lastModifiedAt: chat.lastModifiedAt.toISOString(),
    };

    const encrypted = await this.encrypt(data);
    await this.adapter.save(Tables.CHATS, chat.id, encrypted, {
      timestamp: chat.lastModifiedAt.toISOString(),
      parentId: chat.projectId,
    });
  }

  /**
   * Leaves the chat's id in its project's `pinnedChatIds`. Unpinning here would
   * take the project lock, which `deleteProject` already holds while it calls
   * this (deadlock); `GremlinServer` unpins after the delete instead.
   */
  async deleteChat(id: string): Promise<void> {
    await withKeyedLock(`${Tables.CHATS}:${id}`, async () => {
      // Delete all minion chats associated with this chat
      const minionChats = await this.getMinionChats(id);
      for (const minionChat of minionChats) {
        await this.deleteMinionChat(minionChat.id);
      }

      // Get all messages first to delete their attachments
      const messages = await this.getMessages(id);
      for (const msg of messages) {
        await this.deleteAttachments(msg.id);
      }

      // Delete all messages in chat
      await this.adapter.deleteMany(Tables.MESSAGES, { parentId: id });

      // Delete chat
      await this.adapter.delete(Tables.CHATS, id);
    });
  }

  async moveChat(chatId: string, targetProjectId: string): Promise<void> {
    await withKeyedLock(`${Tables.CHATS}:${chatId}`, async () => {
      const chat = await this.getChat(chatId);
      if (!chat) return;

      chat.projectId = targetProjectId;
      chat.lastModifiedAt = new Date();
      // Unlocked write — we already hold this chat's lock.
      await this.writeChatRecord(chat);
    });
  }

  async cloneChat(
    chatId: string,
    targetProjectId: string,
    upToMessageId?: string,
    forkMessageContent?: string
  ): Promise<Chat | null> {
    const sourceChat = await this.getChat(chatId);
    if (!sourceChat) return null;

    // Copy messages first to calculate context window
    const messages = await this.getMessages(chatId);
    let messagesToCopy = messages;
    if (upToMessageId) {
      const cut = messages.findIndex(m => m.id === upToMessageId);
      // A stale id (the message was deleted in another tab) must not turn
      // into slice(0, -1), a clone missing only the last message.
      if (cut === -1) {
        throw new ProtocolError(
          'INVALID_PARAMS',
          `cloneChat: no message ${upToMessageId} in chat ${chatId}`
        );
      }
      messagesToCopy = messages.slice(0, cut);
    }

    // Recalculate context window usage from copied messages
    let contextWindowUsage = 0;
    for (let i = messagesToCopy.length - 1; i >= 0; i--) {
      const msg = messagesToCopy[i];
      if (msg.role === 'assistant' && msg.metadata?.contextWindowUsage !== undefined) {
        contextWindowUsage = msg.metadata.contextWindowUsage;
        break;
      }
    }

    // Tip or mid-history, the clone forks the source's current agy session
    // after the last stamped turn it keeps, on its first send. Unstamped
    // (legacy) agy replies fall back to a whole-session fork at the tip and
    // bar agy mid-history.
    const agyFields = agyCloneFields(
      computeAgyCloneLineage(sourceChat, messages, messagesToCopy.length - 1),
      sourceChat.agyUnavailable
    );

    // Create new chat with copied totals and recalculated context window
    const newChat: Chat = {
      ...sourceChat,
      id: generateUniqueId('chat'),
      projectId: targetProjectId,
      createdAt: new Date(),
      lastModifiedAt: new Date(),
      // Copy totals as-is (cumulative, never decrease)
      totalInputTokens: sourceChat.totalInputTokens,
      totalOutputTokens: sourceChat.totalOutputTokens,
      totalReasoningTokens: sourceChat.totalReasoningTokens,
      totalCacheCreationTokens: sourceChat.totalCacheCreationTokens,
      totalCacheReadTokens: sourceChat.totalCacheReadTokens,
      totalCost: sourceChat.totalCost,
      // Copy minion totals as-is (cumulative, never decrease)
      minionTotalInputTokens: sourceChat.minionTotalInputTokens,
      minionTotalOutputTokens: sourceChat.minionTotalOutputTokens,
      minionTotalReasoningTokens: sourceChat.minionTotalReasoningTokens,
      minionTotalCacheCreationTokens: sourceChat.minionTotalCacheCreationTokens,
      minionTotalCacheReadTokens: sourceChat.minionTotalCacheReadTokens,
      minionTotalCost: sourceChat.minionTotalCost,
      // Recalculate context window and count from copied messages
      contextWindowUsage: contextWindowUsage,
      messageCount: messagesToCopy.length,
      // Set fork tracking fields
      isForked: true,
      forkedFromChatId: chatId,
      forkedFromMessageId: upToMessageId, // Original message ID where fork occurred (undefined if copying all)
      // Add pending state for fork message
      pendingState: forkMessageContent
        ? {
            type: 'forkMessage',
            content: {
              message: forkMessageContent,
            },
          }
        : undefined,
      ...agyFields,
    };

    await this.saveChat(newChat);

    // Copy messages and their attachments
    let lastNewMessageId: string | undefined;
    for (const msg of messagesToCopy) {
      const newMsgId = generateUniqueId('msg');
      const newMsg: Message<unknown> = {
        ...msg,
        id: newMsgId,
      };
      await this.saveMessage(newChat.id, newMsg);
      lastNewMessageId = newMsgId;

      // Copy attachments if the message has any
      if (msg.content.attachmentIds?.length) {
        const attachments = await this.getAttachments(msg.id);
        for (const attachment of attachments) {
          const newAttachment: MessageAttachment = {
            ...attachment,
            id: generateUniqueId('att'),
          };
          await this.saveAttachment(newMsgId, newAttachment);
        }

        // Update the message's attachmentIds with new IDs
        const newAttachments = await this.getAttachments(newMsgId);
        newMsg.content.attachmentIds = newAttachments.map(att => att.id);
        await this.saveMessage(newChat.id, newMsg);
      }
    }

    // Update the chat with the last copied message ID
    if (lastNewMessageId) {
      newChat.forkedAtMessageId = lastNewMessageId;
      await this.saveChat(newChat);
    }

    return newChat;
  }

  // ===== Messages =====

  async getMessages(chatId: string): Promise<Message<unknown>[]> {
    const records = await this.adapter.query(Tables.MESSAGES, {
      parentId: chatId,
      orderBy: 'timestamp',
      orderDirection: 'asc',
    });

    const messages: Message<unknown>[] = [];
    for (const record of records) {
      try {
        // Automatically detects and decompresses if "GZ" prefix present
        const decrypted = await this.encryption.decryptWithDecompression(record.encryptedData);
        const msg = JSON.parse(decrypted);
        messages.push({
          ...msg,
          timestamp: new Date(msg.timestamp),
        });
      } catch (error) {
        console.error('Failed to decrypt/decompress message:', error);
      }
    }

    return messages;
  }

  async saveMessage(chatId: string, message: Message<unknown>): Promise<void> {
    const data = {
      ...message,
      timestamp: message.timestamp.toISOString(),
    };

    // Use compression for all new messages
    const encrypted = await this.encryption.encryptWithCompression(JSON.stringify(data), true);
    await this.adapter.save(Tables.MESSAGES, message.id, encrypted, {
      timestamp: message.timestamp.toISOString(),
      parentId: chatId,
    });

    // Bump the chat's lastModifiedAt surgically so a concurrent rename or an
    // in-flight loop's token totals survive — a whole-object save would
    // clobber them. Best-effort: a chat removed mid-flight (e.g. delete) is
    // ignored, matching the old `if (chat)` leniency.
    try {
      await this.patchChat(chatId, {}, { touch: true });
    } catch (err) {
      if (!(err instanceof ProtocolError && err.code === 'CHAT_NOT_FOUND')) throw err;
    }
  }

  async deleteMessagesAfter(chatId: string, messageId: string): Promise<void> {
    const messages = await this.getMessages(chatId);
    const index = messages.findIndex(m => m.id === messageId);

    if (index === -1) return;

    // Delete messages after the specified message
    const toDelete = messages.slice(index + 1);
    for (const msg of toDelete) {
      await this.adapter.delete(Tables.MESSAGES, msg.id);
    }
  }

  async deleteMessageAndAfter(chatId: string, messageId: string): Promise<void> {
    const messages = await this.getMessages(chatId);
    const index = messages.findIndex(m => m.id === messageId);

    if (index === -1) return;

    // Delete messages and their attachments (no sink cost updates - deprecated)
    const toDelete = messages.slice(index);
    for (const msg of toDelete) {
      await this.deleteAttachments(msg.id);
      await this.adapter.delete(Tables.MESSAGES, msg.id);
    }
  }

  async deleteSingleMessage(messageId: string): Promise<void> {
    await this.deleteAttachments(messageId);
    await this.adapter.delete(Tables.MESSAGES, messageId);
  }

  async getMessageCount(chatId: string): Promise<number> {
    return this.adapter.count(Tables.MESSAGES, { parentId: chatId });
  }

  // ===== Minion Chats =====

  /**
   * Get all minion chats for a parent chat
   * Ordered by lastModifiedAt descending (most recent first)
   */
  async getMinionChats(parentChatId: string): Promise<MinionChat[]> {
    const records = await this.adapter.query(Tables.MINION_CHATS, {
      parentId: parentChatId,
      orderBy: 'timestamp',
      orderDirection: 'desc',
    });

    const minionChats: MinionChat[] = [];
    for (const record of records) {
      try {
        const minionChat = await this.decrypt<MinionChat>(record.encryptedData);
        minionChats.push({
          ...minionChat,
          createdAt: new Date(minionChat.createdAt),
          lastModifiedAt: new Date(minionChat.lastModifiedAt),
        });
      } catch (error) {
        console.error('Failed to decrypt minion chat:', error);
      }
    }

    return minionChats;
  }

  /**
   * Get a single minion chat by ID
   */
  async getMinionChat(id: string): Promise<MinionChat | null> {
    const record = await this.adapter.get(Tables.MINION_CHATS, id);
    if (!record) return null;

    try {
      const minionChat = await this.decrypt<MinionChat>(record.encryptedData);
      return {
        ...minionChat,
        createdAt: new Date(minionChat.createdAt),
        lastModifiedAt: new Date(minionChat.lastModifiedAt),
      };
    } catch (error) {
      console.error('Failed to decrypt minion chat:', error);
      return null;
    }
  }

  /**
   * Save (create or fully overwrite) a minion chat. The minion tool accumulates
   * its run state on this record across a sub-loop; the per-id lock it shares
   * with `patchMinionChat` serializes parallel `minion` calls reusing one
   * `minionChatId` so they don't clobber each other's session/savepoint state.
   */
  async saveMinionChat(minionChat: MinionChat): Promise<void> {
    await withKeyedLock(`${Tables.MINION_CHATS}:${minionChat.id}`, () =>
      this.writeMinionChatRecord(minionChat)
    );
  }

  /**
   * Surgically update a minion chat (read-merge-write, serialized per id).
   * Throws `MINION_CHAT_NOT_FOUND` rather than creating.
   */
  async patchMinionChat(
    minionChatId: string,
    fields: Partial<MinionChat>,
    opts?: { touch?: boolean }
  ): Promise<MinionChat> {
    return withKeyedLock(`${Tables.MINION_CHATS}:${minionChatId}`, async () => {
      const stored = await this.getMinionChat(minionChatId);
      if (!stored) {
        throw new ProtocolError('MINION_CHAT_NOT_FOUND', `minion chat ${minionChatId} not found`);
      }
      const merged: MinionChat = { ...stored, ...fields };
      if (opts?.touch) {
        merged.lastModifiedAt = new Date();
      }
      await this.writeMinionChatRecord(merged);
      return merged;
    });
  }

  /** Unlocked minion-chat write — caller must already hold the record's lock. */
  private async writeMinionChatRecord(minionChat: MinionChat): Promise<void> {
    const data = {
      ...minionChat,
      createdAt: minionChat.createdAt.toISOString(),
      lastModifiedAt: minionChat.lastModifiedAt.toISOString(),
    };

    const encrypted = await this.encrypt(data);
    await this.adapter.save(Tables.MINION_CHATS, minionChat.id, encrypted, {
      timestamp: minionChat.lastModifiedAt.toISOString(),
      parentId: minionChat.parentChatId,
    });
  }

  /**
   * Delete a minion chat, its messages, and the minion chats nested under it:
   * a minion's own minion calls run with its id as their chat id.
   */
  async deleteMinionChat(id: string): Promise<void> {
    for (const nested of await this.getMinionChats(id)) {
      await this.deleteMinionChat(nested.id);
    }

    await this.adapter.deleteMany(Tables.MESSAGES, { parentId: id });

    // Delete the minion chat itself
    await this.adapter.delete(Tables.MINION_CHATS, id);
  }

  /**
   * Get messages for a minion chat
   * Uses the same message table with minionChatId as parentId
   */
  async getMinionMessages(minionChatId: string): Promise<Message<unknown>[]> {
    return this.getMessages(minionChatId);
  }

  /**
   * Save a message to a minion chat
   * Does not update any chat's lastModifiedAt since minion chats track this separately
   */
  async saveMinionMessage(minionChatId: string, message: Message<unknown>): Promise<void> {
    const data = {
      ...message,
      timestamp: message.timestamp.toISOString(),
    };

    // Use compression for all new messages
    const encrypted = await this.encryption.encryptWithCompression(JSON.stringify(data), true);
    await this.adapter.save(Tables.MESSAGES, message.id, encrypted, {
      timestamp: message.timestamp.toISOString(),
      parentId: minionChatId,
    });

    // Bump the minion chat's lastModifiedAt surgically (a whole-object save
    // would clobber a concurrent minion-call's run state on the same record).
    // Best-effort: a minion chat removed mid-flight is ignored.
    try {
      await this.patchMinionChat(minionChatId, {}, { touch: true });
    } catch (err) {
      if (!(err instanceof ProtocolError && err.code === 'MINION_CHAT_NOT_FOUND')) throw err;
    }
  }

  /**
   * Compress all uncompressed messages
   * Progress callback: (processed: number, total: number, chatName?: string) => void
   */
  async compressAllMessages(
    onProgress?: (processed: number, total: number, chatName?: string) => void
  ): Promise<{ total: number; compressed: number; skipped: number; errors: number }> {
    console.debug('[Storage] Starting bulk message compression...');

    let totalMessages = 0;
    let compressedCount = 0;
    let skippedCount = 0;
    let errorCount = 0;

    // Get all chats
    const allProjects = await this.getProjects();
    const allChats: Chat[] = [];

    for (const project of allProjects) {
      const chats = await this.getChats(project.id);
      allChats.push(...chats);
    }

    console.debug(`[Storage] Found ${allChats.length} chats to process`);

    // Process each chat
    for (const chat of allChats) {
      console.debug(`[Storage] Processing chat: ${chat.name}`);

      // Get all messages in chat (this will decompress them)
      const messages = await this.getMessages(chat.id);

      totalMessages += messages.length;

      // Process each message
      for (const message of messages) {
        try {
          // Get the raw encrypted data to check if already compressed
          const record = await this.adapter.get(Tables.MESSAGES, message.id);
          if (!record) {
            console.debug(`[Storage] Message ${message.id} not found, skipping`);
            errorCount++;
            continue;
          }

          // Try to decrypt as bytes to check for GZ prefix
          // We use a try-catch to handle the private method access safely
          let isCompressed = false;
          try {
            // Use type assertion to access private method
            const encryptionSvc = this.encryption as unknown as {
              decryptToBytes: (ciphertext: string) => Promise<Uint8Array>;
            };
            if (typeof encryptionSvc.decryptToBytes === 'function') {
              const decryptedBytes = await encryptionSvc.decryptToBytes(record.encryptedData);
              isCompressed =
                decryptedBytes.length >= 2 && decryptedBytes[0] === 71 && decryptedBytes[1] === 90;
            }
          } catch (_err) {
            // If we can't check, assume not compressed and try to compress
            console.debug(`[Storage] Could not check compression status, will attempt compress`);
          }

          if (isCompressed) {
            // Already compressed, skip
            skippedCount++;
            console.debug(`[Storage] Message ${message.id} already compressed, skipping`);
          } else {
            // Not compressed - re-save with compression
            // Use adapter.save() directly to avoid updating chat.lastModifiedAt
            const data = {
              ...message,
              timestamp: message.timestamp.toISOString(),
            };
            const encrypted = await this.encryption.encryptWithCompression(
              JSON.stringify(data),
              true
            );
            await this.adapter.save(Tables.MESSAGES, message.id, encrypted, {
              timestamp: message.timestamp.toISOString(),
              parentId: chat.id,
            });

            compressedCount++;
            console.debug(`[Storage] Compressed message ${message.id}`);
          }

          // Report progress
          if (onProgress) {
            onProgress(compressedCount + skippedCount + errorCount, totalMessages, chat.name);
          }
        } catch (error) {
          console.error('[Storage] Error processing message %s:', message.id, error);
          errorCount++;

          if (onProgress) {
            onProgress(compressedCount + skippedCount + errorCount, totalMessages, chat.name);
          }
        }
      }
    }

    console.debug('[Storage] Bulk compression complete:', {
      total: totalMessages,
      compressed: compressedCount,
      skipped: skippedCount,
      errors: errorCount,
    });

    return {
      total: totalMessages,
      compressed: compressedCount,
      skipped: skippedCount,
      errors: errorCount,
    };
  }

  // ===== Attachments =====

  async saveAttachment(messageId: string, attachment: MessageAttachment): Promise<void> {
    const encrypted = await this.encrypt(attachment);
    await this.adapter.save(Tables.ATTACHMENTS, attachment.id, encrypted, {
      timestamp: new Date().toISOString(),
      parentId: messageId,
    });
  }

  async getAttachments(messageId: string): Promise<MessageAttachment[]> {
    const records = await this.adapter.query(Tables.ATTACHMENTS, {
      parentId: messageId,
      orderBy: 'timestamp',
      orderDirection: 'asc',
    });

    const attachments: MessageAttachment[] = [];
    for (const record of records) {
      try {
        const attachment = await this.decrypt<MessageAttachment>(record.encryptedData);
        attachments.push(attachment);
      } catch (error) {
        console.error('Failed to decrypt attachment:', error);
      }
    }

    return attachments;
  }

  async deleteAttachments(messageId: string): Promise<void> {
    await this.adapter.deleteMany(Tables.ATTACHMENTS, { parentId: messageId });
  }

  /**
   * Get all attachment sections grouped by chat
   * Uses optimized batch operations: attachment -> message -> chat -> project
   * No attachment/message decryption needed (uses metadata columns)
   * Sorted by chat timestamp descending (most recent first)
   */
  async getAllAttachmentSections(): Promise<AttachmentSection[]> {
    // Step 1: Get all attachments (id, parentId=messageId, timestamp) - no decryption
    const attachmentRows: Array<{ id: string; parentId: string; timestamp: string }> = [];
    let afterId: string | undefined;
    while (true) {
      const page = await this.adapter.exportPaginated(Tables.ATTACHMENTS, afterId, [
        'id',
        'parentId',
        'timestamp',
      ]);
      for (const row of page.rows) {
        if (row.id && row.parentId && row.timestamp) {
          attachmentRows.push({
            id: row.id,
            parentId: row.parentId,
            timestamp: row.timestamp,
          });
        }
      }
      if (!page.hasMore) break;
      afterId = page.rows[page.rows.length - 1]?.id;
    }

    if (attachmentRows.length === 0) {
      return [];
    }

    // Step 2: Get unique messageIds and fetch messages (id, parentId=chatId, timestamp)
    const uniqueMessageIds = [...new Set(attachmentRows.map(a => a.parentId))];
    const messagesResult = await this.adapter.batchGet(Tables.MESSAGES, uniqueMessageIds, [
      'id',
      'parentId',
      'timestamp',
    ]);

    // Build messageId -> { chatId, timestamp } map
    const messageMap = new Map<string, { chatId: string; timestamp: Date }>();
    for (const row of messagesResult.rows) {
      if (row.id && row.parentId && row.timestamp) {
        messageMap.set(row.id, {
          chatId: row.parentId,
          timestamp: new Date(row.timestamp),
        });
      }
    }

    // Step 3: Get unique chatIds and fetch chats (need to decrypt for name)
    const uniqueChatIds = [...new Set([...messageMap.values()].map(m => m.chatId))];
    const chatsResult = await this.adapter.batchGet(Tables.CHATS, uniqueChatIds, [
      'id',
      'parentId',
      'encryptedData',
      'timestamp',
    ]);

    // Build chatId -> { projectId, name, timestamp } map
    const chatMap = new Map<string, { projectId: string; name: string; timestamp: Date }>();
    for (const row of chatsResult.rows) {
      if (row.id && row.parentId && row.encryptedData) {
        try {
          const chat = await this.decrypt<Chat>(row.encryptedData);
          chatMap.set(row.id, {
            projectId: row.parentId,
            name: chat.name,
            timestamp: new Date(chat.lastModifiedAt),
          });
        } catch (error) {
          console.error('Failed to decrypt chat:', error);
        }
      }
    }

    // Step 4: Get unique projectIds and fetch projects (need to decrypt for name/icon)
    const uniqueProjectIds = [...new Set([...chatMap.values()].map(c => c.projectId))];
    const projectsResult = await this.adapter.batchGet(Tables.PROJECTS, uniqueProjectIds, [
      'id',
      'encryptedData',
    ]);

    // Build projectId -> { name, icon } map
    const projectMap = new Map<string, { name: string; icon: string }>();
    for (const row of projectsResult.rows) {
      if (row.id && row.encryptedData) {
        try {
          const project = await this.decrypt<Project>(row.encryptedData);
          projectMap.set(row.id, {
            name: project.name,
            icon: project.icon || '📁',
          });
        } catch (error) {
          console.error('Failed to decrypt project:', error);
        }
      }
    }

    // Step 5: Build sections grouped by chat
    const sectionMap = new Map<string, AttachmentSection>();

    for (const att of attachmentRows) {
      const messageInfo = messageMap.get(att.parentId);
      if (!messageInfo) continue;

      const chatInfo = chatMap.get(messageInfo.chatId);
      if (!chatInfo) continue;

      const projectInfo = projectMap.get(chatInfo.projectId);
      if (!projectInfo) continue;

      let section = sectionMap.get(messageInfo.chatId);
      if (!section) {
        section = {
          chatId: messageInfo.chatId,
          chatName: chatInfo.name,
          chatTimestamp: chatInfo.timestamp,
          projectId: chatInfo.projectId,
          projectName: projectInfo.name,
          projectIcon: projectInfo.icon,
          attachments: [],
        };
        sectionMap.set(messageInfo.chatId, section);
      }

      section.attachments.push({
        id: att.id,
        messageId: att.parentId,
        timestamp: messageInfo.timestamp,
      });
    }

    // Convert to array and sort by chat timestamp descending
    const sections = [...sectionMap.values()];
    sections.sort((a, b) => b.chatTimestamp.getTime() - a.chatTimestamp.getTime());

    return sections;
  }

  /**
   * Delete a single attachment by ID
   * Returns the messageId it belonged to (for updating message's attachmentIds)
   */
  async deleteAttachment(attachmentId: string): Promise<string | null> {
    // Find the attachment to get its parent messageId
    const projects = await this.getProjects();

    for (const project of projects) {
      const chats = await this.getChats(project.id);

      for (const chat of chats) {
        const messages = await this.getMessages(chat.id);

        for (const msg of messages) {
          if (msg.content.attachmentIds?.includes(attachmentId)) {
            // Found the message - delete the attachment
            await this.adapter.delete(Tables.ATTACHMENTS, attachmentId);
            return msg.id;
          }
        }
      }
    }

    return null;
  }

  /**
   * Delete attachments older than specified number of days
   * Returns count of deleted attachments and affected message IDs
   */
  async deleteAttachmentsOlderThan(
    days: number
  ): Promise<{ deleted: number; updatedMessageIds: string[] }> {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - days);

    const sections = await this.getAllAttachmentSections();
    const attachmentsToDelete: { id: string; messageId: string }[] = [];

    for (const section of sections) {
      for (const att of section.attachments) {
        if (att.timestamp < cutoffDate) {
          attachmentsToDelete.push({ id: att.id, messageId: att.messageId });
        }
      }
    }

    // Group by messageId to track which messages need updating
    const messageIdSet = new Set<string>();
    for (const att of attachmentsToDelete) {
      await this.adapter.delete(Tables.ATTACHMENTS, att.id);
      messageIdSet.add(att.messageId);
    }

    return {
      deleted: attachmentsToDelete.length,
      updatedMessageIds: Array.from(messageIdSet),
    };
  }

  /**
   * Update a message's attachmentIds after attachment deletion
   */
  async updateMessageAttachmentIds(
    chatId: string,
    messageId: string,
    newAttachmentIds: string[]
  ): Promise<void> {
    const messages = await this.getMessages(chatId);
    const message = messages.find(m => m.id === messageId);

    if (message) {
      // Preserve originalAttachmentCount for old messages that don't have it
      // This ensures system notes work correctly after attachment deletion
      if (
        message.content.originalAttachmentCount === undefined &&
        message.content.attachmentIds?.length
      ) {
        message.content.originalAttachmentCount = message.content.attachmentIds.length;
      }
      message.content.attachmentIds = newAttachmentIds;
      // Use adapter directly to avoid updating chat's lastModifiedAt
      const data = {
        ...message,
        timestamp: message.timestamp.toISOString(),
      };
      const encrypted = await this.encryption.encryptWithCompression(JSON.stringify(data), true);
      await this.adapter.save(Tables.MESSAGES, message.id, encrypted, {
        timestamp: message.timestamp.toISOString(),
        parentId: chatId,
      });
    }
  }

  // ===== Metadata =====

  async getMetadata(key: string): Promise<string | null> {
    // Metadata is stored in unencryptedData field (not encrypted)
    const record = await this.adapter.get(Tables.METADATA, key);
    if (!record || !record.unencryptedData) return null;

    try {
      const data = JSON.parse(record.unencryptedData);
      return data.value || null;
    } catch {
      return null;
    }
  }

  async setMetadata(key: string, value: string): Promise<void> {
    // Store metadata in unencryptedData field (plaintext, not encrypted)
    const data = JSON.stringify({ value });
    // Placeholder for encryptedData since SQLite requires NOT NULL
    await this.adapter.save(Tables.METADATA, key, METADATA_SENTINEL, {
      unencryptedData: data,
    });
  }

  // ===== Admin record editor =====

  /**
   * Decrypt (and decompress) one raw row for the Data Manager's record
   * editor. Compression is sniffed per-row from the "GZ" marker rather than
   * assumed per-table — CEK rotation round-trips bytes exactly, so compressed
   * rows can exist in nominally-plain tables. Rows whose payload isn't a JSON
   * document (binary VFS content) are refused with `RECORD_NOT_EDITABLE`.
   */
  async adminGetRecord(table: TableName, id: string): Promise<AdminRecordView> {
    const row = await this.readRawRecord(table, id);
    if (row.encryptedData === METADATA_SENTINEL) {
      if (!row.unencryptedData) {
        throw new ProtocolError('RECORD_NOT_EDITABLE', 'Metadata row has no payload');
      }
      return {
        json: row.unencryptedData,
        compressed: false,
        encrypted: false,
        timestamp: row.timestamp,
        parentId: row.parentId,
      };
    }
    const { json, compressed } = await this.decodeRecordPayload(row.encryptedData);
    return { json, compressed, encrypted: true, timestamp: row.timestamp, parentId: row.parentId };
  }

  /**
   * Write back an edited record, preserving the row's compression shape and
   * unencrypted columns. The previous blob (ciphertext for encrypted rows,
   * raw `unencryptedData` for metadata rows — never decrypted content, since
   * `app_metadata` is stored in plaintext) is backed up under
   * `admin_edit_backup:<table>:<id>` so the edit is reversible by hand.
   */
  async adminSaveRecord(table: TableName, id: string, json: string): Promise<void> {
    try {
      JSON.parse(json);
    } catch {
      throw new ProtocolError('INVALID_PARAMS', 'Edited payload is not valid JSON');
    }
    await withKeyedLock(`${table}:${id}`, async () => {
      const row = await this.readRawRecord(table, id);
      const backupKey = `admin_edit_backup:${table}:${id}`;
      if (row.encryptedData === METADATA_SENTINEL) {
        await this.setMetadata(backupKey, row.unencryptedData ?? '');
        await this.adapter.save(table, id, METADATA_SENTINEL, {
          timestamp: row.timestamp,
          parentId: row.parentId,
          unencryptedData: json,
        });
        return;
      }
      const { compressed } = await this.decodeRecordPayload(row.encryptedData);
      const newBlob = compressed
        ? await this.encryption.encryptWithCompression(json, true)
        : await this.encryption.encrypt(json);
      await this.setMetadata(backupKey, row.encryptedData);
      await this.adapter.save(table, id, newBlob, {
        timestamp: row.timestamp,
        parentId: row.parentId,
        unencryptedData: row.unencryptedData,
      });
    });
  }

  /** Fetch one raw row with its metadata columns, or throw `RECORD_NOT_FOUND`. */
  private async readRawRecord(
    table: TableName,
    id: string
  ): Promise<{
    encryptedData: string;
    timestamp?: string;
    parentId?: string;
    unencryptedData?: string;
  }> {
    // batchGet is the one single-row read that returns parentId + timestamp,
    // and it bypasses the adapter's get-cache.
    const { rows } = await this.adapter.batchGet(table, [id]);
    const row = rows[0];
    if (!row || typeof row.encryptedData !== 'string') {
      throw new ProtocolError('RECORD_NOT_FOUND', `No record ${table}/${id}`);
    }
    return {
      encryptedData: row.encryptedData,
      timestamp: row.timestamp,
      parentId: row.parentId,
      unencryptedData: row.unencryptedData,
    };
  }

  /** Decrypt a blob, sniff the "GZ" marker, and require a JSON payload. */
  private async decodeRecordPayload(
    encryptedData: string
  ): Promise<{ json: string; compressed: boolean }> {
    let bytes: Uint8Array;
    try {
      bytes = await this.encryption.decryptToBytes(encryptedData);
    } catch {
      throw new ProtocolError('RECORD_NOT_EDITABLE', 'Record failed to decrypt');
    }
    const compressed = bytes.length >= 2 && bytes[0] === 71 && bytes[1] === 90;
    let json: string;
    try {
      json = compressed
        ? await decompressString(bytes.subarray(2))
        : new TextDecoder().decode(bytes);
      JSON.parse(json);
    } catch {
      throw new ProtocolError('RECORD_NOT_EDITABLE', 'Record payload is not a JSON document');
    }
    return { json, compressed };
  }

  // ===== CEK Oracle =====

  /**
   * Verify the CEK oracle stored in metadata. If the oracle is missing
   * (fresh install or legacy data), create one. If present, decrypt it
   * and verify the static marker matches. On failure, throw
   * `CekOracleMismatchError` so `GremlinServer.init()` can revert to
   * dormant mode.
   */
  private async verifyCekOracle(): Promise<void> {
    const stored = await this.getMetadata(CEK_ORACLE_KEY);
    if (!stored) {
      await this.createCekOracle();
      return;
    }
    try {
      const json = await this.encryption.decrypt(stored);
      const parsed = JSON.parse(json);
      if (parsed.s !== CEK_ORACLE_STATIC) {
        throw new CekOracleMismatchError();
      }
    } catch (err) {
      if (err instanceof CekOracleMismatchError) throw err;
      throw new CekOracleMismatchError();
    }
  }

  /**
   * Create (or overwrite) the CEK oracle. The oracle is an encrypted
   * JSON blob containing a static marker and random padding. Called
   * during first init, after CEK rotation, and after import.
   *
   * @param encryption - optional encryption core override (used by
   *   `rotateCek` to stamp the oracle with the new key before
   *   forgetting the old one)
   */
  async createCekOracle(encryption?: EncryptionCore): Promise<void> {
    const enc = encryption ?? this.encryption;
    const randomBytes = new Uint8Array(8);
    crypto.getRandomValues(randomBytes);
    const randomHex = Array.from(randomBytes, b => b.toString(16).padStart(2, '0')).join('');
    const plaintext = JSON.stringify({ s: CEK_ORACLE_STATIC, r: randomHex });
    const ciphertext = await enc.encrypt(plaintext);
    await this.setMetadata(CEK_ORACLE_KEY, ciphertext);
  }

  // ===== Initialization =====

  async initializeDefaults(): Promise<void> {
    console.debug('[Storage] initializeDefaults: Getting existing definitions...');
    const apiTypes = [
      { apiType: 'responses_api', name: 'OpenAI Official', baseUrl: '' },
      {
        apiType: 'responses_api',
        name: 'xAI Official',
        baseUrl: 'https://api.x.ai/v1',
      },
      { apiType: 'anthropic', name: 'Anthropic Official', baseUrl: '' },
      { apiType: 'google', name: 'Google Official', baseUrl: '' },
      { apiType: 'bedrock', name: 'AWS Bedrock', baseUrl: '' },
    ] as const;

    const existing = await this.getAPIDefinitions();
    console.debug('[Storage] initializeDefaults: Found %d existing definitions', existing.length);

    let createdCount = 0;
    for (const { apiType, name, baseUrl } of apiTypes) {
      // Only spawn if no definition of this apiType exists yet
      const exists = existing.find(def => def.apiType === apiType);

      if (!exists) {
        console.debug(`[Storage] initializeDefaults: Creating default definition: ${name}`);
        const defaultDef: APIDefinition = {
          id: `api_default_${apiType}_${name.toLowerCase().replace(/\s+/g, '_')}`,
          apiType,
          name,
          baseUrl,
          apiKey: '',
          isDefault: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        await this.saveAPIDefinition(defaultDef);
        createdCount++;
        console.debug('[Storage] initializeDefaults: Saved %s', name);
      } else {
        console.debug(`[Storage] initializeDefaults: ${name} already exists, skipping`);
      }
    }

    // Counted, not re-read: a second full scan is one more round trip on
    // every remote-storage boot
    console.debug(
      '[Storage] initializeDefaults: Complete! Total definitions: %d',
      existing.length + createdCount
    );
  }
}
