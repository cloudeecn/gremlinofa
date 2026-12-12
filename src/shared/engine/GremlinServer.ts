/**
 * Method dispatcher for the GremlinOFA backend.
 *
 * `GremlinServer` is the single object the transport layer talks to. It
 * holds the `UnifiedStorage` instance and a `LoopRegistry`, and routes
 * incoming envelopes to the right handler. Handlers fall into two shapes:
 *
 *   - **One-shot**: an async function returning the method's `result`.
 *     Errors bubble out as `ProtocolError` so the transport can wrap them in
 *     an `ErrorEnvelope`.
 *
 *   - **Streaming**: an async generator that yields events of the method's
 *     `streams` type until it returns. The transport wraps each yielded value
 *     in a `StreamEventEnvelope` and emits a final `StreamEndEnvelope` when
 *     the generator is done.
 *
 * PR 7 lands the dispatcher with all CRUD methods wired through to
 * `UnifiedStorage`. The streaming methods (`runLoop`, `attachChat`,
 * `subscribeActiveLoops`, `exportData`, `importData`) are
 * present in the dispatcher and wired to their handler generators.
 */

import { APIService } from '../services/api/apiService';
import type { APIClient } from '../services/api/baseClient';
import {
  chatgptOAuthAuthorizeUrl,
  chatgptOAuthDevicePoll,
  chatgptOAuthDeviceStart,
  chatgptOAuthExchange,
  chatgptOAuthSignOut,
} from '../services/api/chatgptOAuthRpc';
import {
  UnifiedStorage,
  CekOracleMismatchError,
  CEK_ORACLE_KEY,
} from '../services/storage/unifiedStorage';
import { EncryptionCore } from '../services/encryption/encryptionCore';
import { Tables, type QueryCursor, type StorageAdapter } from '../services/storage/StorageAdapter';
import type { StorageConfig } from '../protocol/types/storageConfig';
import { ClientSideToolRegistry } from '../services/tools/clientSideTools';
import { registerAllTools } from '../services/tools';
import { serverModeOnlySupport, type JsEngineRuntime } from '../services/tools/jsvm/jsEngine';
import { savepointAfterTrim } from '../services/tools/minionTool';
import { resolveAgentSystemPromptSegments } from '../services/agentic/agentSystemPrompt';
import { cloneMinionChatToChat } from './cloneMinionChat';
import { buildAgenticLoopOptionsForContext, loadChatLoopContext } from './buildLoopOptions';
import {
  buildStreamOptions,
  deriveCacheRoutingKey,
  loadAttachmentsForMessages,
} from '../services/agentic/agenticLoopGenerator';
import { uint8ArrayToBase64 } from '../protocol/binaryEncoding';
import { resolveChatAgentSettings } from './lib/resolveChatAgentConfig';
import type { PromptSegment } from '../protocol/methods';
import type {
  APIType,
  Chat,
  ChatListCursor,
  ChatListPage,
  ChatSearchResult,
  ChatSummary,
  MinionChat,
  Project,
} from '../protocol/types';
import { chatMatchesSearch, compileChatSearch } from '../protocol/chatSearch';
import { toChatSummary } from '../protocol/chatSummary';
import type { VfsAdapter } from '../services/vfs/vfsAdapter';
import { createVfsService } from '../services/vfs/vfsService';
import { generateUniqueId } from '../protocol/idGenerator';
import { apiKeyOptional } from '../protocol/apiDefinition';
import { bytesToBase32, convertCEKToBase32 } from './lib/cekFormat';
import { mergeExtraModels } from './lib/api/mergeExtraModels';
import { assertNoLoopsRunning } from './lib/assertNoLoopsRunning';
import { isChatLockedByIncompleteTail } from './lib/incompleteTail';
import { agyCurrentSessionId, computeManagedLoopRewindBefore } from './lib/managedLoopRewind';
import {
  collectAgySessionCandidates,
  retireAgySessions,
  type AgySessionGcDeps,
} from './lib/agySessionGc';
import { ProtocolError } from '../protocol/protocolError';
import type {
  BackendDeps,
  CreateStorageAdapter,
  CreateVfsAdapter,
  BuildMigrationSourceAdapter,
} from './backendDeps';
import { ChatRunner, type ChatRunnerResult } from './ChatRunner';

const DEFAULT_CHAT_PAGE_SIZE = 100;
const MAX_CHAT_PAGE_SIZE = 500;
/** `searchChats` reads chats in the biggest pages storage serves. */
const SEARCH_PAGE_SIZE = MAX_CHAT_PAGE_SIZE;
/** How long deleting a chat waits for its aborted loops to unwind. */
const DELETE_LOOP_STOP_TIMEOUT_MS = 10_000;

/** A caller's `limit` for `listChats` / `searchChats`, clamped to 1..500. */
function clampChatLimit(limit: number | undefined): number {
  return Math.max(1, Math.min(MAX_CHAT_PAGE_SIZE, Math.floor(limit ?? DEFAULT_CHAT_PAGE_SIZE)));
}

function decodeChatListCursor(cursor: ChatListCursor): QueryCursor {
  try {
    const [timestamp, id] = JSON.parse(cursor) as unknown[];
    if (typeof timestamp === 'string' && typeof id === 'string') return { timestamp, id };
  } catch {
    // reported below
  }
  throw new ProtocolError('INVALID_PARAMS', 'listChats: `before` is not a cursor from a page');
}

import { coalesceQueuedMessages, LoopRegistry } from './LoopRegistry';
import { runExport } from './exportRunner';
import { clearAllVfsBackends, runImport } from './importRunner';
import { prepareMessageForWire } from './messageWire';
import { runProjectExport, runProjectImport } from './projectBundle';
import {
  INIT_EXEMPT_METHODS,
  type ActiveLoopsChange,
  type ExportEvent,
  type GremlinMethods,
  type ImportDataParams,
  type ImportProgress,
  type InitParams,
  type InitResult,
  type LoopEvent,
  type LoopId,
  type MethodParams,
  type MethodResult,
  type ProjectExportEvent,
  type RunLoopParams,
  type SubscriberId,
  type ToolInventoryEntry,
  type VfsCompactEvent,
} from '../protocol/protocol';

/**
 * Re-export `ProtocolError` from its own module so existing imports
 * (transports, ChatRunner, projectBundle, ...) keep working. The class
 * itself moved out of `GremlinServer.ts` so destructive-op guards
 * (`assertNoLoopsRunning`) can construct it without a circular import on
 * the dispatcher.
 */
export { ProtocolError };

/** Server-only API client factories, keyed by the API type they serve. */
export type ServerClientFactories = Partial<
  Record<APIType, (deps: import('../services/api/apiService').APIServiceDeps) => APIClient>
>;

export class GremlinServer {
  /**
   * Per-server agentic-loop registry. The instance is stable for the
   * server's lifetime — when the deferred `init()` rebuilds the deps
   * bundle, it threads this same registry through `BackendDeps.loopRegistry`
   * so RPC handlers (`abortLoop`, `subscribeActiveLoops`, …) and the
   * dependency-bundle path (used by `minionTool` to register child loops)
   * always see the same set of running loops.
   */
  readonly registry: LoopRegistry;
  /**
   * Tracks whether storage + encryption have been brought up. After
   * Phase 1.65 the only production transport is the worker, which
   * constructs the server with `null` deps and waits for `init({cek})`
   * (plus an out-of-band `worker_config` carrying the storage config)
   * to build them. Tests can pass a pre-built `BackendDeps` stub to the
   * constructor to skip the deferred-init dance.
   */
  private initialized = false;
  /**
   * Tail of the `init` queue. Inits run one at a time: two concurrent first
   * inits (two tabs reconnecting after a restart) both passed the
   * `_deps === null` check and built two storage stacks, and a second
   * same-key init answered `ok` before the first had opened storage.
   */
  private initQueue: Promise<unknown> = Promise.resolve();
  private subscriberCounter = 0;
  private _deps: BackendDeps | null;
  /**
   * Storage config supplied by the worker transport's out-of-band
   * `worker_config` message. Read by `init` when building the
   * deferred-mode dependency bundle. Stays `null` for tests that
   * construct `GremlinServer` with a pre-built deps stub.
   */
  private bootstrapStorageConfig: StorageConfig | null = null;
  /**
   * Worker-injected adapter factories. Mirrors `bootstrapStorageConfig` —
   * the worker entry calls `setBootstrapAdapterFactories` at module load
   * (no awaiting required) and `init` reads them when building the
   * deferred-mode `BackendDeps` bundle. Stays `null` in tests that don't
   * exercise factory-using code (the contract test, the in-process
   * `GremlinServer.test.ts` stream tests).
   */
  private bootstrapAdapterFactories: {
    createStorageAdapter: CreateStorageAdapter;
    createVfsAdapter: CreateVfsAdapter;
    buildMigrationSourceAdapter?: BuildMigrationSourceAdapter;
    vfsMode?: 'filesystem' | 'encrypted';
  } | null = null;
  /**
   * Per-project VFS adapter cache. Reused across calls so the local
   * adapter doesn't have to re-acquire the per-project tree lock state on
   * every operation.
   */
  private readonly vfsAdapters = new Map<string, VfsAdapter>();

  /** Chunked upload buffers for large import files. */
  private readonly pendingUploads = new Map<string, Uint8Array[]>();
  private readonly completedUploads = new Set<string>();

  constructor(deps: BackendDeps | null = null) {
    this._deps = deps;
    // Reuse the registry from deps when supplied (test stubs build a
    // pre-baked bundle and pass it through). Otherwise mint a fresh one —
    // the deferred `init()` path keeps using `this.registry` and injects
    // it into the newly-built deps bundle so both paths converge on the
    // same instance.
    this.registry = deps?.loopRegistry ?? new LoopRegistry();
  }

  /**
   * Out-of-band bootstrap channel for the worker transport. The main
   * thread reads the storage config from its localStorage (the only
   * place that touches it) and posts it via a `worker_config` message
   * before sending the `init` request. The worker entry calls this
   * setter to stash the config; `init` reads it when constructing the
   * deferred-mode `BackendDeps` bundle.
   */
  setBootstrapStorageConfig(config: StorageConfig): void {
    this.bootstrapStorageConfig = config;
  }

  /**
   * Out-of-band bootstrap channel for the worker-side adapter factories.
   * The worker entry imports `createStorageAdapter` / `createVfsAdapter`
   * from `src/worker/adapters/` and calls this setter once at module load,
   * before sending `worker_ready`. `init` reads the factories when
   * constructing the deferred-mode `BackendDeps` bundle so the dispatcher
   * can build storage / VFS adapters without depending on browser-only
   * inner adapter classes from inside `src/shared/`.
   */
  setBootstrapAdapterFactories(factories: {
    createStorageAdapter: CreateStorageAdapter;
    createVfsAdapter: CreateVfsAdapter;
    buildMigrationSourceAdapter?: BuildMigrationSourceAdapter;
    vfsMode?: 'filesystem' | 'encrypted';
  }): void {
    this.bootstrapAdapterFactories = factories;
  }

  /**
   * Out-of-band bootstrap channel for server-only API clients — the ones that
   * spawn a host CLI (`ClaudeAgentClient`, `AgyClient`). The node entry
   * imports them and passes a factory per API type; `init()` swaps each
   * worker stub for the real client after constructing the per-server
   * `APIService`. Worker entry never sets any, so subprocess code stays out
   * of the worker bundle.
   */
  private bootstrapServerClientFactories: ServerClientFactories = {};
  setBootstrapServerClientFactories(factories: ServerClientFactories): void {
    this.bootstrapServerClientFactories = factories;
  }

  /**
   * Out-of-band bootstrap channel for the `javascript` tool's V8 engines,
   * which run in a Node child process. The node entry sets it; `init()`
   * puts it into the deps bundle as `jsEngines`. Worker entry never sets
   * one, so V8 modes report "server mode only" there.
   */
  private bootstrapJsEngineRuntime: JsEngineRuntime | null = null;
  setBootstrapJsEngineRuntime(runtime: JsEngineRuntime): void {
    this.bootstrapJsEngineRuntime = runtime;
  }

  /**
   * Guarded deps accessor. Throws `NOT_INITIALIZED` if the bundle hasn't
   * been brought up yet (deferred-mode worker before `init`). Every
   * dispatcher arm reads `this.storage` (or one of the other accessors)
   * so the guard fires uniformly.
   */
  private get deps(): BackendDeps {
    if (!this._deps) {
      throw new ProtocolError(
        'NOT_INITIALIZED',
        'GremlinServer has not been initialized — call init({cek}) first'
      );
    }
    return this._deps;
  }

  private get storage(): UnifiedStorage {
    return this.deps.storage;
  }

  private get apiService(): APIService {
    return this.deps.apiService;
  }

  private get toolRegistry(): ClientSideToolRegistry {
    return this.deps.toolRegistry;
  }

  // ==========================================================================
  // Public dispatch surface — used by transports
  // ==========================================================================

  /**
   * Dispatch a one-shot RPC. Throws `ProtocolError` (or any other Error) on
   * failure; the transport is responsible for wrapping into an envelope.
   *
   * Note: this method enforces only that *some* init has populated `_deps`
   * (via `ensureInitialized`); it does not bind a request to a specific
   * connection. Per-connection auth lives in the WebSocket transport, which
   * rejects every non-`INIT_EXEMPT_METHODS` request until that socket has
   * completed its own successful `init` (see `WebSocketTransportServer.onMessage`).
   * That gate is what makes "prove you hold the CEK" a per-connection
   * requirement rather than an instance-global flag. The in-process worker
   * transport is a single trusted MessageChannel peer and needs no such gate.
   */
  async handleRequest<M extends keyof GremlinMethods>(
    method: M,
    params: MethodParams<M>
  ): Promise<MethodResult<M>> {
    if (!INIT_EXEMPT_METHODS.has(method as string)) {
      await this.ensureInitialized();
    }
    // The cast at the end is the one place we erase the union — every case
    // arm below returns the correct concrete result for its method.
    const result = await this.dispatchOneShot(method, params);
    return result as MethodResult<M>;
  }

  /**
   * Dispatch a streaming RPC. Returns an async generator yielding the
   * method's stream event type. The transport iterates this generator and
   * wraps each yielded value in a `StreamEventEnvelope`. When the generator
   * returns (or throws) the transport emits a `StreamEndEnvelope` with the
   * appropriate status.
   */
  handleStream<M extends keyof GremlinMethods>(
    method: M,
    params: MethodParams<M>
  ): AsyncGenerator<GremlinMethods[M]['streams'], void, void> {
    // Lazy-init wrapper: defer the actual generator until `next()` so we
    // can `await ensureInitialized()` before yielding the first event.
    const init = () => this.ensureInitialized();
    const dispatch = () => this.dispatchStream(method, params);
    async function* withInit() {
      await init();
      yield* dispatch();
    }
    return withInit() as AsyncGenerator<GremlinMethods[M]['streams'], void, void>;
  }

  /**
   * Idempotent: brings up `UnifiedStorage` on the first call.
   *
   * Deferred mode is the only mode after Phase 1.65: `_deps` is `null`
   * until `init()` runs, `init` pre-keys the encryption core from the
   * `cek` parameter, and then dispatches here. Reaching this method
   * without a successful `init` is a contract violation — throw
   * `NOT_INITIALIZED` so the bug shows up at the call site.
   */
  private async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    if (!this._deps) {
      throw new ProtocolError(
        'NOT_INITIALIZED',
        'GremlinServer has not been initialized — call init({cek}) first'
      );
    }
    await this._deps.storage.initialize();
    this.initialized = true;
  }

  // ==========================================================================
  // One-shot dispatch
  // ==========================================================================

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async dispatchOneShot(method: string, params: any): Promise<any> {
    switch (method) {
      // ----- lifecycle -----
      case 'init': {
        const run = this.initQueue.then(() => this.init(params as InitParams));
        this.initQueue = run.catch(() => {});
        return run;
      }

      // ----- projects -----
      case 'listProjects':
        return this.storage.getProjects();
      case 'getProject':
        return this.storage.getProject(params.projectId);
      case 'saveProject':
        await this.storage.saveProject(params.project);
        return { ok: true };
      case 'patchProject':
        return this.storage.patchProject(params.projectId, params.fields, {
          touch: params.touch,
          unset: params.unset as (keyof import('../protocol/types').Project)[] | undefined,
        });
      case 'deleteProject': {
        const listChats = () =>
          this.storage.getChats(params.projectId).catch((err: unknown) => {
            console.debug(
              '[GremlinServer] deleteProject: listing chats failed for %s: %s',
              params.projectId,
              err instanceof Error ? err.message : String(err)
            );
            return [];
          });
        let chats = await listChats();
        for (const chat of chats) this.registry.clearQueue(chat.id);
        // A stopped agy turn may have saved a freshly forked session.
        if (await this.stopLoopsOfChats(chats.map(chat => chat.id))) chats = await listChats();
        for (const chat of chats) this.registry.clearQueue(chat.id);
        const agy = await collectAgySessionCandidates(this.storage, chats);
        await this.storage.deleteProject(params.projectId);
        await retireAgySessions(this.agyGcDeps, agy.sessionIds, agy.recordIds, { force: true });
        return { ok: true };
      }

      // ----- chats -----
      case 'listChats':
        return this.listChats(params);
      case 'setChatPinned':
        return this.setChatPinned(params.chatId, params.pinned);
      case 'searchChats':
        return this.searchChats(params);
      case 'getChat':
        return this.storage.getChat(params.chatId);
      case 'saveChat':
        await this.storage.saveChat(params.chat);
        return { ok: true };
      case 'patchChat':
        return this.storage.patchChat(params.chatId, params.fields, {
          touch: params.touch,
          unset: params.unset as (keyof import('../protocol/types').Chat)[] | undefined,
        });
      case 'deleteChat': {
        // Clear before stopping loops so a naturally completing loop won't
        // auto-drain into a chat being deleted, then clear again after unwind
        // in case a managed-loop abort requeued an unconsumed steer.
        this.registry.clearQueue(params.chatId);
        await this.stopLoopsOfChats([params.chatId]);
        this.registry.clearQueue(params.chatId);
        const chat = await this.storage.getChat(params.chatId);
        // A missing row still sweeps any minion chats left under its id.
        const agy = await collectAgySessionCandidates(this.storage, [
          chat ?? { id: params.chatId },
        ]);
        await this.storage.deleteChat(params.chatId);
        await retireAgySessions(this.agyGcDeps, agy.sessionIds, agy.recordIds, { force: true });
        if (chat) await this.unpinDeletedChat(chat);
        return { ok: true };
      }
      case 'cloneChat': {
        const source = await this.storage.getChat(params.chatId);
        if (!source) {
          throw new ProtocolError('CHAT_NOT_FOUND', `chat ${params.chatId} not found`);
        }
        // The clone copies the source's agy session as its fork source. A
        // running turn may be consuming that very fork and retiring the
        // source session; a clone saved after the retirement scan would name
        // a deleted session.
        if (agyCurrentSessionId(source) && this.registry.hasRunningLoopForChat(source.id)) {
          throw new ProtocolError(
            'CHAT_BUSY',
            `chat ${source.id} has a running loop; stop it before cloning`
          );
        }
        const cloned = await this.storage.cloneChat(
          params.chatId,
          source.projectId,
          params.upToMessageId,
          params.forkMessageContent
        );
        if (!cloned) {
          throw new ProtocolError('INTERNAL_ERROR', 'cloneChat returned null');
        }
        return { newChatId: cloned.id };
      }
      case 'cloneMinionChat': {
        const minionChat = await this.storage.getMinionChat(params.minionChatId);
        if (!minionChat) {
          throw new ProtocolError(
            'MINION_CHAT_NOT_FOUND',
            `minion chat ${params.minionChatId} not found`
          );
        }
        // Minion loops register under the PARENT chat's id, so that is what
        // has to be idle — otherwise the transcript can grow mid-copy.
        if (this.registry.hasRunningLoopForChat(minionChat.parentChatId)) {
          throw new ProtocolError(
            'CHAT_BUSY',
            `chat ${minionChat.parentChatId} has a running loop; stop it before cloning`
          );
        }
        const { chat, notes } = await cloneMinionChatToChat(this.storage, params.minionChatId, {
          targetProjectId: params.targetProjectId,
          name: params.name,
          // A message stamp can name a session a later fork GC'd; the uuid
          // survives in the fork, and that fork is what the clone resumes
          // through and must not lose. `inspectProviderMessage` answers
          // "which session holds this uuid now" (stated first, scan fallback),
          // and throws in worker mode — the clone catches it and falls back to
          // the stamp.
          resolveAnchorSession: async (statedSessionId, uuid) => {
            const found = await this.deps.apiService.inspectProviderMessage(
              'claude-agent',
              statedSessionId,
              uuid
            );
            return found?.sessionId;
          },
        });
        return { newChatId: chat.id, notes };
      }
      case 'previewChatSystemPrompt':
        return this.previewChatSystemPrompt(params.chatId, params.overrides);
      case 'previewChatRequest':
        return this.previewChatRequest(params.chatId, params.uptoMessageId);
      case 'getMessageCount':
        return { count: await this.storage.getMessageCount(params.chatId) };

      // ----- messages -----
      case 'listMessages': {
        const persisted = await this.storage.getMessages(params.chatId);
        return persisted.map(prepareMessageForWire);
      }
      case 'saveMessage':
        await this.storage.saveMessage(params.chatId, params.message);
        // The save may have replaced the chat's tail message — recompute
        // the incomplete-tail lock so any subscriber re-renders the
        // resolution banner appropriately.
        await this.broadcastChatLockState(params.chatId);
        return { ok: true };
      case 'deleteMessageAndAfter': {
        // getMinionChat returns null for regular chats, whose rewind the
        // frontend patches via patchChat once this delete has landed.
        const minionChat = await this.storage.getMinionChat(params.chatId);
        if (minionChat) {
          await this.withIdleMinionChat(minionChat, () =>
            this.rollBackMinionChat(minionChat, params.messageId)
          );
        } else {
          await this.storage.deleteMessageAndAfter(params.chatId, params.messageId);
        }
        // Keep the chat list's count right. Minion chat ids aren't in the
        // chats table, so getChat skips them.
        if (await this.storage.getChat(params.chatId)) {
          await this.storage.patchChat(params.chatId, {
            messageCount: await this.storage.getMessageCount(params.chatId),
          });
        }
        await this.broadcastChatLockState(params.chatId);
        return { ok: true };
      }
      case 'deleteSingleMessage': {
        const minionChat = params.minionChatId
          ? await this.storage.getMinionChat(params.minionChatId)
          : null;
        if (minionChat) {
          await this.withIdleMinionChat(minionChat, () =>
            this.storage.deleteSingleMessage(params.messageId)
          );
        } else {
          await this.storage.deleteSingleMessage(params.messageId);
        }
        // Single-message delete is the minion-chat trim path; the message id
        // does not carry its parent chat, so we can't recompute the lock
        // state for the affected main chat from here. Minion chats have
        // their own (independent) message stream — they never participate
        // in the incomplete-tail lock — so this path is a no-op for the
        // sidebar lock UI.
        return { ok: true };
      }

      // ----- minion chats -----
      case 'getMinionChat':
        return this.storage.getMinionChat(params.minionChatId);
      case 'listMinionMessages': {
        const persisted = await this.storage.getMinionMessages(params.minionChatId);
        return persisted.map(prepareMessageForWire);
      }

      // ----- API definitions / models -----
      case 'listAPIDefinitions':
        return this.storage.getAPIDefinitions();
      case 'getAPIDefinition':
        return this.storage.getAPIDefinition(params.apiDefId);
      case 'saveAPIDefinition': {
        // `oauth` is backend-owned: refresh tokens rotate, and the frontend's
        // copy is a snapshot that may predate a rotation. Writing it back
        // would trip `refresh_token_reused` and lock the account out, so the
        // stored block always wins over whatever the caller sent.
        const existing = await this.storage.getAPIDefinition(params.apiDef.id);
        await this.storage.saveAPIDefinition({ ...params.apiDef, oauth: existing?.oauth });
        return { ok: true };
      }
      case 'deleteAPIDefinition':
        await this.storage.deleteAPIDefinition(params.apiDefId);
        return { ok: true };
      case 'discoverModels': {
        const apiDef = await this.storage.getAPIDefinition(params.apiDefId);
        if (!apiDef) {
          throw new ProtocolError('INVALID_PARAMS', `API definition ${params.apiDefId} not found`);
        }
        return { models: await this.discoverModelsWithFallback(apiDef) };
      }
      case 'getModelsCache': {
        const cached = await this.storage.getModelsWithCache(params.apiDefId);
        return {
          models: cached.models,
          cachedAt: cached.cachedAt ? cached.cachedAt.getTime() : null,
        };
      }
      case 'saveModelsCache':
        await this.storage.saveModels(params.apiDefId, params.models);
        return { ok: true };
      case 'deleteModelsCache':
        await this.storage.deleteModels(params.apiDefId);
        return { ok: true };
      case 'getAgyUsage': {
        const apiDef = await this.storage.getAPIDefinition(params.apiDefId);
        if (!apiDef) {
          throw new ProtocolError('INVALID_PARAMS', `API definition ${params.apiDefId} not found`);
        }
        if (apiDef.apiType !== 'agy') {
          throw new ProtocolError(
            'INVALID_PARAMS',
            `API definition ${params.apiDefId} is not an agy provider`
          );
        }
        return this.apiService.getAccountUsage(apiDef);
      }

      // ----- storage / data -----
      case 'importUploadChunk': {
        const { uploadId, data, final } = params as {
          uploadId: string;
          data: Uint8Array;
          final: boolean;
        };
        let chunks = this.pendingUploads.get(uploadId);
        if (!chunks) {
          chunks = [];
          this.pendingUploads.set(uploadId, chunks);
        }
        chunks.push(data);
        const received = chunks.reduce((sum, c) => sum + c.byteLength, 0);
        if (final) {
          // Mark complete — importData will consume and clean up
          this.completedUploads.add(uploadId);
        }
        return { ok: true as const, received };
      }
      case 'getStorageQuota': {
        const quota = await this.storage.getStorageQuota();
        return quota ?? { usage: 0, quota: 0 };
      }
      case 'purgeAllData':
        assertNoLoopsRunning(this.registry, 'purgeAllData');
        // Filesystem / remote VFS backends live outside the tables that
        // purgeAllData clears — wipe them while projects are still listable.
        await clearAllVfsBackends(this.storage, this.deps.encryption, this.deps, message =>
          console.warn('[GremlinServer] purgeAllData:', message)
        );
        await this.storage.purgeAllData();
        // Drop the deps bundle so subsequent RPCs return NOT_INITIALIZED
        // until the frontend reconnects with a fresh `init`. The
        // pre-purge encryption core was forgotten by `purgeAllData`.
        this._deps = null;
        this.initialized = false;
        this.vfsAdapters.clear();
        this.registry.clearAllQueues();
        return { ok: true };
      case 'compressAllMessages': {
        const result = await this.storage.compressAllMessages();
        return { compressedCount: result.compressed };
      }
      case 'isStorageEmpty':
        return { empty: await this.storage.isStorageEmpty() };

      // ----- admin / diagnostics -----
      case 'adminGetRecord':
        return this.storage.adminGetRecord(params.table, params.id);
      case 'adminSaveRecord':
        // An edit racing a live loop's read-merge-write patch would clobber
        // one side — same guard as the other whole-record mutations.
        assertNoLoopsRunning(this.registry, 'adminSaveRecord');
        await this.storage.adminSaveRecord(params.table, params.id, params.json);
        return { ok: true };
      case 'claudeAgentInspectMessage': {
        const inspection = await this.deps.apiService.inspectProviderMessage(
          'claude-agent',
          params.sessionId,
          params.messageUuid
        );
        if (!inspection) {
          throw new ProtocolError(
            'RECORD_NOT_FOUND',
            `No session entry found for message uuid ${params.messageUuid}`
          );
        }
        return inspection;
      }

      // ----- chatgpt-subscription sign-in -----
      case 'chatgptOAuthDeviceStart':
        return chatgptOAuthDeviceStart(this.storage, params.apiDefId);
      case 'chatgptOAuthDevicePoll':
        return chatgptOAuthDevicePoll(this.storage, params);
      case 'chatgptOAuthAuthorizeUrl':
        return chatgptOAuthAuthorizeUrl(this.storage, params.apiDefId);
      case 'chatgptOAuthExchange':
        return chatgptOAuthExchange(this.storage, params);
      case 'chatgptOAuthSignOut':
        return chatgptOAuthSignOut(this.storage, params.apiDefId);

      // ----- attachments -----
      case 'getAttachments':
        return { attachments: await this.storage.getAttachments(params.messageId) };
      case 'getAllAttachmentSections':
        return { sections: await this.storage.getAllAttachmentSections() };
      case 'deleteAttachment': {
        const messageId = await this.storage.deleteAttachment(params.attachmentId);
        return { messageId };
      }
      case 'updateMessageAttachmentIds':
        await this.storage.updateMessageAttachmentIds(
          params.chatId,
          params.messageId,
          params.attachmentIds
        );
        return { ok: true };
      case 'deleteAttachmentsOlderThan':
        return this.storage.deleteAttachmentsOlderThan(params.days);

      // ----- tool inventory -----
      case 'listTools':
        return { tools: this.listTools() };
      case 'getJsEngineSupport': {
        const runtime = this.deps.jsEngines;
        return {
          support: runtime
            ? await runtime.getSupport(params.recheck === true)
            : serverModeOnlySupport(),
        };
      }

      // ----- encryption / CEK -----
      case 'validateRemoteStorage':
        return this.validateRemoteStorage(params.baseUrl, params.password, params.userId);
      case 'tryDecryptSample':
        return this.tryDecryptSample(params.cek, params.sampleCipherText);
      case 'rotateCek':
        return this.rotateCek(params.newCek);
      case 'clearCek':
        return this.clearCek();
      case 'getCekState':
        return { initialized: this.deps.encryption.isInitialized() };
      case 'deriveUserId':
        return { userId: await this.deps.encryption.deriveUserId() };
      case 'generateNewCEK':
        return { cek: bytesToBase32(crypto.getRandomValues(new Uint8Array(32))) };
      case 'normalizeCEK':
        return { cek: convertCEKToBase32(params.input) };
      case 'deriveUserIdFromCEK': {
        const probe = new EncryptionCore();
        await probe.initializeWithCEK(params.cek);
        return { userId: await probe.deriveUserId() };
      }

      // ----- VFS dispatch -----
      case 'vfsList': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        return { entries: await adapter.readDir(params.path, params.includeDeleted) };
      }
      case 'vfsRead': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        return { content: await adapter.readFile(params.path) };
      }
      case 'vfsReadWithMeta': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        return adapter.readFileWithMeta(params.path);
      }
      case 'vfsWrite': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        await adapter.writeFile(params.path, params.content);
        return { ok: true };
      }
      case 'vfsCreateFile': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        await adapter.createFile(params.path, params.content);
        return { ok: true };
      }
      case 'vfsDeleteFile': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        await adapter.deleteFile(params.path);
        return { ok: true };
      }
      case 'vfsMkdir': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        await adapter.mkdir(params.path, { recursive: params.recursive });
        return { ok: true };
      }
      case 'vfsRmdir': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        await adapter.rmdir(params.path, params.recursive);
        return { ok: true };
      }
      case 'vfsRename': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        await adapter.rename(params.oldPath, params.newPath, params.overwrite);
        return { ok: true };
      }
      case 'vfsExists': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        return { exists: await adapter.exists(params.path) };
      }
      case 'vfsIsFile': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        return { isFile: await adapter.isFile(params.path) };
      }
      case 'vfsIsDirectory': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        return { isDirectory: await adapter.isDirectory(params.path) };
      }
      case 'vfsStat': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        return adapter.stat(params.path);
      }
      case 'vfsHasVfs': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        return { hasVfs: await adapter.hasVfs() };
      }
      case 'vfsClearVfs': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        await adapter.clearVfs();
        return { ok: true };
      }
      case 'vfsStrReplace': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        return adapter.strReplace(params.path, params.oldStr, params.newStr);
      }
      case 'vfsInsert': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        return adapter.insert(params.path, params.line, params.text);
      }
      case 'vfsAppendFile': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        return adapter.appendFile(params.path, params.text);
      }
      case 'vfsGetFileMeta': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        return { meta: await adapter.getFileMeta(params.path) };
      }
      case 'vfsGetFileId': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        return { fileId: await adapter.getFileId(params.path) };
      }
      case 'vfsListVersions': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        return { versions: await adapter.listVersions(params.fileId) };
      }
      case 'vfsGetVersion': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        return { content: await adapter.getVersion(params.fileId, params.version) };
      }
      case 'vfsReadVersion': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        return { file: await adapter.readVersion(params.path, params.version) };
      }
      case 'vfsDropOldVersions': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        return {
          dropped: await adapter.dropOldVersions(params.fileId, params.keepCount),
        };
      }
      case 'vfsListOrphans': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        return { orphans: await adapter.listOrphans() };
      }
      case 'vfsRestoreOrphan': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        await adapter.restoreOrphan(params.fileId, params.targetPath);
        return { ok: true };
      }
      case 'vfsPurgeOrphan': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        await adapter.purgeOrphan(params.fileId);
        return { ok: true };
      }
      case 'vfsCopyFile': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        await adapter.copyFile(params.src, params.dst, params.overwrite);
        return { ok: true };
      }
      case 'vfsDeletePath': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        await adapter.deletePath(params.path);
        return { ok: true };
      }
      case 'vfsDeletePaths': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        return adapter.deletePaths(params.paths, params.recursive);
      }
      case 'vfsCreateFileGuarded': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        await adapter.createFileGuarded(params.path, params.content, params.overwrite);
        return { ok: true };
      }
      case 'vfsEnsureDirAndWrite': {
        const adapter = await this.getProjectVfsAdapter(params.projectId);
        await adapter.ensureDirAndWrite(params.dir, params.files);
        return { ok: true };
      }

      // ----- active loops -----
      case 'listActiveLoops':
        return this.registry.list();
      case 'abortLoop': {
        const ok = this.registry.abort(params.loopId);
        if (!ok) {
          throw new ProtocolError('LOOP_NOT_FOUND', `no running loop with id ${params.loopId}`);
        }
        return { ok: true };
      }
      case 'softStopLoop': {
        const ok = this.registry.softStop(params.loopId);
        if (!ok) {
          throw new ProtocolError('LOOP_NOT_FOUND', `no running loop with id ${params.loopId}`);
        }
        return { ok: true };
      }

      // ----- message queue -----
      case 'enqueueMessage': {
        const chat = await this.storage.getChat(params.chatId);
        if (!chat) {
          throw new ProtocolError('CHAT_NOT_FOUND', `chat ${params.chatId} not found`);
        }
        const trimmed = typeof params.content === 'string' ? params.content.trim() : '';
        const attachments = Array.isArray(params.attachments) ? params.attachments : undefined;
        if (!trimmed && (!attachments || attachments.length === 0)) {
          throw new ProtocolError(
            'INVALID_PARAMS',
            'enqueueMessage requires non-empty content or at least one attachment'
          );
        }
        const item = this.registry.enqueueMessage(params.chatId, trimmed, attachments);
        return { item };
      }
      case 'updateQueuedMessage': {
        if (typeof params.content !== 'string') {
          throw new ProtocolError('INVALID_PARAMS', 'updateQueuedMessage requires string content');
        }
        const existing = this.registry
          .peekQueue(params.chatId)
          .find(item => item.id === params.itemId);
        if (!existing) {
          return { ok: false };
        }
        const trimmed = params.content.trim();
        if (!trimmed && (!existing.attachments || existing.attachments.length === 0)) {
          throw new ProtocolError(
            'INVALID_PARAMS',
            'updateQueuedMessage requires non-empty content when item has no attachments'
          );
        }
        return {
          ok: this.registry.updateQueuedMessage(params.chatId, params.itemId, trimmed),
        };
      }
      case 'removeQueuedMessage':
        return { ok: this.registry.removeQueuedMessage(params.chatId, params.itemId) };
      case 'clearMessageQueue':
        return { ok: this.registry.clearQueue(params.chatId) };
      case 'resumeMessageQueue':
        return this.resumeMessageQueue(params.chatId);

      // ----- startLoop (fire-and-forget) -----
      case 'startLoop':
        return this.startLoop(params as RunLoopParams);

      // ----- project bundle -----
      case 'importProject':
        return runProjectImport(this.deps, params.bundleJson);

      default:
        throw new ProtocolError('METHOD_NOT_FOUND', `unknown method: ${method}`);
    }
  }

  // ==========================================================================
  // Streaming dispatch
  // ==========================================================================

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async *dispatchStream(method: string, params: any): AsyncGenerator<any, void, void> {
    switch (method) {
      case 'runLoop':
        yield* this.runLoop(params as RunLoopParams);
        return;
      case 'attachChat':
        yield* this.attachChat(params.chatId, params.knownMessageIds);
        return;
      case 'subscribeActiveLoops':
        yield* this.subscribeActiveLoops();
        return;
      case 'exportData':
        yield* this.exportData();
        return;
      case 'importData':
        yield* this.importData(params as ImportDataParams);
        return;
      case 'vfsCompactProject':
        yield* this.vfsCompactProject(params.projectId, params.options);
        return;
      case 'exportProject':
        yield* this.exportProject(params.projectId);
        return;
      default:
        throw new ProtocolError('METHOD_NOT_FOUND', `unknown stream method: ${method}`);
    }
  }

  /**
   * `runLoop` dispatch arm. Mints a fresh `loopId` + `AbortController`,
   * constructs a per-call `ChatRunner`, and forwards the runner's
   * `LoopEvent` stream out to the transport. Concurrency / incomplete-tail
   * checks live inside `ChatRunner.run` so they share the same context
   * load.
   */
  private async *runLoop(params: RunLoopParams): AsyncGenerator<LoopEvent, void, void> {
    const loopId = generateUniqueId('loop');
    const abortController = new AbortController();
    const runner = new ChatRunner(this.deps, this.registry);
    const gen = runner.run(params, abortController, loopId);
    let loopStarted = false;
    let terminalStatus: ChatRunnerResult['status'] = 'error';
    try {
      while (true) {
        const next = await gen.next();
        if (next.done) {
          terminalStatus = next.value.status;
          break;
        }
        if (next.value.type === 'loop_started') loopStarted = true;
        if (next.value.type === 'loop_ended') terminalStatus = next.value.status;
        yield next.value;
      }
    } finally {
      if (loopStarted) {
        await this.handlePostLoopQueue(params.chatId, terminalStatus);
      }
    }
  }

  /**
   * `resumeMessageQueue` one-shot dispatch arm. Validates the chat is idle and
   * has queued items, unpauses + drains + coalesces them into a `send` loop.
   * Restores the drained items and pauses the queue if `startLoop` rejects
   * (e.g. `CHAT_INCOMPLETE_TAIL` / `CHAT_UNANSWERED_TAIL`).
   */
  private async resumeMessageQueue(chatId: string): Promise<{ loopId: LoopId }> {
    if (this.registry.hasRunningLoopForChat(chatId)) {
      throw new ProtocolError('CHAT_BUSY', `chat ${chatId} already has a running loop`);
    }
    const priorSnapshot = this.registry.getQueueSnapshot(chatId);
    if (priorSnapshot.items.length === 0) {
      throw new ProtocolError('INVALID_PARAMS', `chat ${chatId} has no queued messages`);
    }
    this.registry.unpauseQueue(chatId);
    const drained = this.registry.drainQueue(chatId);
    if (drained.length === 0) {
      throw new ProtocolError('INVALID_PARAMS', `chat ${chatId} has no queued messages`);
    }
    const { content, attachments } = coalesceQueuedMessages(drained);
    try {
      return await this.startLoop({
        chatId,
        mode: 'send',
        content,
        ...(attachments.length > 0 ? { attachments } : {}),
      });
    } catch (err) {
      this.registry.requeueFront(chatId, drained);
      this.registry.pauseQueue(
        chatId,
        priorSnapshot.paused && priorSnapshot.pauseReason ? priorSnapshot.pauseReason : 'error'
      );
      throw err;
    }
  }

  /**
   * Post-loop message queue disposition, run after a root loop finishes and
   * has unregistered from `LoopRegistry`.
   *
   * - On `'complete'` with non-paused items: drain, coalesce, and auto-start
   *   a follow-up `send` loop. On failure, restore items and pause (`'error'`).
   * - On `'error' | 'aborted' | 'soft_stopped' | 'max_iterations'`: pause the
   *   queue with `terminalStatus` so items remain editable/clearable/resumable.
   */
  private async handlePostLoopQueue(
    chatId: string,
    terminalStatus: ChatRunnerResult['status']
  ): Promise<void> {
    if (!this.registry.hasQueuedMessages(chatId)) return;

    if (terminalStatus !== 'complete') {
      this.registry.pauseQueue(chatId, terminalStatus);
      return;
    }

    if (this.registry.isQueuePaused(chatId)) return;
    if (this.registry.hasRunningLoopForChat(chatId)) return;

    const drained = this.registry.drainQueue(chatId);
    if (drained.length === 0) return;

    const { content, attachments } = coalesceQueuedMessages(drained);
    if (!content && attachments.length === 0) return;

    try {
      await this.startLoop({
        chatId,
        mode: 'send',
        content,
        ...(attachments.length > 0 ? { attachments } : {}),
      });
    } catch (err) {
      console.error(
        '[GremlinServer] auto-drain follow-up startLoop failed for %s:',
        chatId,
        err instanceof Error ? err.message : String(err)
      );
      this.registry.requeueFront(chatId, drained);
      this.registry.pauseQueue(chatId, 'error');
    }
  }

  /**
   * `startLoop` one-shot dispatch arm. Validates the chat synchronously
   * (loop_started must yield before this returns), then continues driving
   * the loop in the background and broadcasts every `LoopEvent` to per-chat
   * subscribers via `LoopRegistry.broadcastChatEvent`.
   *
   * The "validate before returning" trick relies on `ChatRunner.run` doing
   * all of its CHAT_BUSY / CHAT_INCOMPLETE_TAIL / CHAT_UNANSWERED_TAIL /
   * context-load checks BEFORE the first yield. Pulling the first event therefore either throws
   * the typed `ProtocolError` synchronously or returns a `loop_started`
   * event we can broadcast and then hand off the rest of the loop to a
   * background task.
   */
  private async startLoop(params: RunLoopParams): Promise<{ loopId: LoopId }> {
    const loopId = generateUniqueId('loop');
    const abortController = new AbortController();
    const runner = new ChatRunner(this.deps, this.registry);
    const gen = runner.run(params, abortController, loopId);

    // Drive the generator until the first yield. If validation fails the
    // ProtocolError surfaces here and the RPC rejects synchronously.
    const first = await gen.next();
    if (first.done) {
      throw new ProtocolError(
        'INTERNAL_ERROR',
        'startLoop: runner returned without yielding loop_started'
      );
    }
    this.registry.broadcastChatEvent(params.chatId, first.value);

    // Continue draining the generator in the background. ChatRunner yields
    // its own `loop_ended {error}` before rethrowing; only a throw that comes
    // before it gets a synthetic one, so subscribers see exactly one and
    // transition out of the running state.
    void (async () => {
      let ended = false;
      let terminalStatus: ChatRunnerResult['status'];
      try {
        while (true) {
          const r = await gen.next();
          if (r.done) {
            terminalStatus = r.value.status;
            break;
          }
          if (r.value.type === 'loop_ended') {
            ended = true;
            terminalStatus = r.value.status;
          }
          this.registry.broadcastChatEvent(params.chatId, r.value);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error('[GremlinServer.startLoop] background loop error:', message);
        terminalStatus = 'error';
        if (!ended) {
          this.registry.broadcastChatEvent(params.chatId, {
            type: 'loop_ended',
            loopId,
            status: 'error',
            detail: message,
          });
        }
      }

      await this.handlePostLoopQueue(params.chatId, terminalStatus);
    })();

    return { loopId };
  }

  /**
   * `subscribeActiveLoops` dispatch arm. Returns an async generator that
   * yields `ActiveLoopsChange` events from `LoopRegistry.subscribe`. The
   * registry's callback API is converted into a generator using a queue +
   * waiter pattern: each broadcast pushes onto `queue` and resolves any
   * pending `next()` waiter.
   *
   * The subscription stays open until the consumer closes the generator,
   * which fires the cleanup `finally` block and unregisters from the
   * registry. Phase 1 has no per-client subscriber accounting; the Phase 2
   * WebSocket transport will fan out via `subscriberId`.
   */
  private async *subscribeActiveLoops(): AsyncGenerator<ActiveLoopsChange, void, void> {
    const queue: ActiveLoopsChange[] = [];
    let resolveNext: (() => void) | null = null;

    const unsubscribe = this.registry.subscribe(change => {
      queue.push(change);
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = null;
        r();
      }
    });

    try {
      while (true) {
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        await new Promise<void>(resolve => {
          resolveNext = resolve;
        });
      }
    } finally {
      unsubscribe();
    }
  }

  /**
   * `attachChat` dispatch arm. Long-lived stream that delivers a snapshot
   * (chat + persisted messages) followed by live `LoopEvent`s for any loop
   * running on this chat. The subscription stays open until the consumer
   * cancels the stream — that's what makes "navigate away → come back"
   * resume the live event stream from a still-running loop.
   *
   * Order of operations is important to avoid losing events:
   *   1. Subscribe to the chat pubsub FIRST so live events arriving during
   *      the snapshot read are queued.
   *   2. Read the chat + messages from storage and yield them as
   *      `chat_updated` / `message_created` events (the frontend handles
   *      these the same way it handles live events).
   *   3. Read the running loop and the registry's in-flight caches (pending
   *      tool results, streaming groups) in one synchronous step, taking
   *      every event queued so far with them. Replay the loop and the
   *      pending tool results.
   *   4. After `snapshot_complete`, yield the events taken in step 3, minus
   *      their deltas (the caches already folded those in; replaying one
   *      would apply it twice), then the `streaming_snapshot`.
   *   5. Continue yielding live events as they arrive, blocking on a
   *      promise waiter when the queue is empty.
   *
   * The snapshot phase yields a `lock_state_changed` event before
   * `snapshot_complete` so the frontend can drive the incomplete-tail
   * banner without re-deriving the predicate locally. Live mutations
   * (delete-message, save-message, agentic loop terminal events) broadcast
   * their own `lock_state_changed` updates through the chat pubsub via
   * `broadcastChatLockState`.
   */
  private async *attachChat(
    chatId: string,
    knownMessageIds?: string[]
  ): AsyncGenerator<LoopEvent, void, void> {
    const queue: LoopEvent[] = [];
    let resolveNext: (() => void) | null = null;

    const unsubscribe = this.registry.subscribeChatEvents(chatId, event => {
      queue.push(event);
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = null;
        r();
      }
    });

    try {
      const chat = await this.storage.getChat(chatId);
      if (!chat) {
        throw new ProtocolError('CHAT_NOT_FOUND', `chat ${chatId} not found`);
      }
      const messages = await this.storage.getMessages(chatId);
      yield { type: 'chat_updated', chat };

      // Partial reconsolidation: if the client sent known message IDs,
      // walk both lists in parallel to find the longest matched prefix.
      // Skip yielding messages the client already has.
      let startIdx = 0;
      if (knownMessageIds && knownMessageIds.length > 0) {
        const firstMatchIdx = messages.findIndex(m => m.id === knownMessageIds[0]);
        if (firstMatchIdx !== -1) {
          let lastMatchIdx = firstMatchIdx;
          for (let k = 1; k < knownMessageIds.length; k++) {
            const serverIdx = firstMatchIdx + k;
            if (serverIdx >= messages.length) break;
            if (messages[serverIdx].id !== knownMessageIds[k]) break;
            lastMatchIdx = serverIdx;
          }
          startIdx = lastMatchIdx + 1;
          yield { type: 'partial_reconsolidate', lastMatchedMessageId: messages[lastMatchIdx].id };
        }
      }

      for (let i = startIdx; i < messages.length; i++) {
        yield { type: 'message_created', message: prepareMessageForWire(messages[i]) };
      }

      // Read the running loop and both caches, and take everything queued so
      // far, with no yield or await in between. The registry folds each delta
      // into its caches before the fan-out, so every delta taken here is in
      // these snapshots and none queued later is, and the caches belong to
      // `runningLoop`. The caches are copy-on-write, so the snapshots stay as
      // read while the yields below suspend.
      const runningLoop = this.registry.list().find(loop => loop.chatId === chatId);
      const pending = this.registry.getPendingToolResults(chatId);
      const streamingGroups = this.registry.getStreamingGroups(chatId);
      const queueSnapshot = this.registry.getQueueSnapshot(chatId);
      const queuedBeforeRead = queue.splice(0);

      // Replay running-loop state. The chat-pubsub subscription set up
      // above only catches *future* events; if a loop was already running
      // when the consumer re-attached, its original `loop_started` was
      // emitted earlier and is gone. Synthesize one from the registry so
      // the frontend's loopPhase transitions to `pending` immediately
      // instead of waiting for the next streaming event. `runLoop` enforces
      // CHAT_BUSY (one loop per chat at a time), so at most one entry will
      // match. A duplicate `loop_started` from a race with the queue is
      // harmless: the frontend handler resets loopPhase to `pending` and
      // clears soft-stop, both idempotent for an already-running loop. A
      // queued `loop_ended` of an earlier loop is dropped by `GremlinSession`,
      // which by then tracks this loop's id.
      if (runningLoop) {
        yield {
          type: 'loop_started',
          loopId: runningLoop.loopId,
          parentLoopId: runningLoop.parentLoopId,
        };
      }

      // Replay any in-flight pending tool results that the live broadcast
      // path captured while no one was subscribed. Each entry produces a
      // `pending_tool_result` (so the frontend re-inserts the placeholder
      // message — the de-dupe by id makes a duplicate harmless if storage
      // somehow already had it) and a `tool_block_update` carrying the
      // merged accumulated block state. The frontend handler accumulates
      // updates with the same `{...existing, ...new}` semantics, so any
      // live event arriving immediately after lands cleanly on top.
      // Group by message id so we yield each placeholder message once
      // even when it covers multiple toolUseIds (parallel tool calls).
      const seenMessageIds = new Set<string>();
      for (const entry of pending) {
        if (!seenMessageIds.has(entry.message.id)) {
          seenMessageIds.add(entry.message.id);
          yield { type: 'pending_tool_result', message: prepareMessageForWire(entry.message) };
        }
        if (Object.keys(entry.mergedBlock).length > 0) {
          yield {
            type: 'tool_block_update',
            toolUseId: entry.toolUseId,
            block: entry.mergedBlock,
          };
        }
        // Rehydrate the in-flight `renderingGroups` state for delta-encoded
        // tools (minion) so a reconnecting subscriber doesn't have to wait
        // for the next live delta to repopulate the streaming UI. Snapshot
        // mirrors the `LoopRegistry` cache assembled from every
        // `tool_groups_delta` since the placeholder was emitted.
        if (entry.groupsState) {
          yield {
            type: 'tool_groups_snapshot',
            toolUseId: entry.toolUseId,
            infoGroup: entry.groupsState.infoGroup,
            accumulatedGroups: entry.groupsState.accumulatedGroups,
            streamingGroups: entry.groupsState.streamingGroups,
          };
        }
      }

      // Authoritative incomplete-tail lock state, computed from the same
      // messages we just delivered. Yielded directly (not broadcast through
      // the chat pubsub) so the consumer always sees its own snapshot value
      // before any drained live event.
      yield { type: 'lock_state_changed', locked: isChatLockedByIncompleteTail(messages) };

      // Authoritative message queue snapshot read synchronously alongside the
      // running loop / replay caches above. Any earlier `queue_updated` is
      // already reflected here (and skipped from `queuedBeforeRead`), while
      // mutations after the read sit in `queue` and stream live after
      // `snapshot_complete`.
      yield { type: 'queue_updated', ...queueSnapshot };

      // Marker so the frontend knows the snapshot phase is done — used to
      // fire `onMessagesLoaded` and clear any "loading" placeholders.
      yield { type: 'snapshot_complete' };

      // Events broadcast before the cache read go out after
      // `snapshot_complete` like any live event: during a reconnect replay
      // `useChat` matches `message_created` by position, and a queued copy of
      // a message storage already returned would be appended twice. Their
      // deltas (and pre-read queue snapshots) are already folded into the
      // snapshot above, so they are dropped.
      for (const event of queuedBeforeRead) {
        if (
          event.type === 'streaming_delta' ||
          event.type === 'tool_groups_delta' ||
          event.type === 'queue_updated'
        ) {
          continue;
        }
        yield event;
      }

      // Rehydrate the in-flight assistant bubble (partially-streamed text +
      // thinking + any provider-side tool results) captured by the live
      // broadcast path while no one was subscribed. Without this a reconnecting
      // / re-navigating subscriber stares at a blank bubble until the next live
      // `streaming_delta` — instant for token-streaming providers, but seconds
      // for claude-agent during its internal tool/subprocess gaps. The synthetic
      // `loop_started` yielded above already set the loop active, so the
      // frontend renders this immediately. Later deltas apply on top of it.
      // It comes after the events taken with the cache read, so it has the
      // last word on the bubble: an earlier iteration's assistant
      // `message_created` among them clears the client's streaming state and
      // would otherwise blank a snapshot that already holds the next
      // iteration. A tool's `tool_groups_snapshot` needs no such care: only
      // `loop_ended` clears those on the client, and a queued one either
      // names an earlier loop (GremlinSession drops it) or emptied the cache.
      if (streamingGroups && streamingGroups.length > 0) {
        yield { type: 'streaming_snapshot', groups: streamingGroups };
      }

      // Drain live events + continue blocking for new ones until the
      // consumer cancels the stream (which fires the finally below).
      while (true) {
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        await new Promise<void>(resolve => {
          resolveNext = resolve;
        });
      }
    } finally {
      unsubscribe();
    }
  }

  /**
   * Recompute the incomplete-tail lock state for a chat from storage and
   * broadcast it to every active `attachChat` subscriber via the chat
   * pubsub. Called from every mutation path that could change the chat's
   * tail message: `deleteMessageAndAfter`, `saveMessage`, and the agentic
   * loop's terminal teardown (yielded from `ChatRunner.run` so it flows
   * through the same broadcast plumbing as every other LoopEvent).
   *
   * The frontend's `useChat` consumes the resulting `lock_state_changed`
   * event to drive the resolution banner — Phase 1.7 moved this off the
   * frontend so the React layer no longer imports `isChatLockedByIncompleteTail`.
   */
  private async broadcastChatLockState(chatId: string): Promise<void> {
    try {
      const messages = await this.storage.getMessages(chatId);
      this.registry.broadcastChatEvent(chatId, {
        type: 'lock_state_changed',
        locked: isChatLockedByIncompleteTail(messages),
      });
    } catch (err) {
      // Lock state recompute is best-effort cosmetic state — never fail an
      // upstream RPC because storage hiccupped while reading messages.
      console.error('[GremlinServer.broadcastChatLockState] failed:', err);
    }
  }

  /**
   * `exportData` dispatch arm. Streams the encrypted-CSV bundle as a sequence
   * of `chunk` events plus a terminal `done` event with the suggested
   * filename. The frontend assembles the chunks into a `Blob` and triggers
   * the download anchor click on the main thread.
   */
  private async *exportData(): AsyncGenerator<ExportEvent, void, void> {
    yield* runExport(this.storage, this.deps.encryption);
  }

  /**
   * `importData` dispatch arm. Receives the uploaded bundle as a
   * `Uint8Array` (the frontend reads `File` to bytes before posting through),
   * runs the existing CSV import pipeline against the in-process storage,
   * and emits progress events. The terminal `done` event carries the final
   * counts.
   */
  private async *importData(params: ImportDataParams): AsyncGenerator<ImportProgress, void, void> {
    assertNoLoopsRunning(this.registry, 'importData');

    // Resolve chunked upload: pass the chunk array directly to the runner
    // (Blob accepts multiple parts without copying). Clean up upload state.
    let uploadChunks: Uint8Array[] | undefined;
    if (params.uploadId) {
      const chunks = this.pendingUploads.get(params.uploadId);
      if (!chunks || !this.completedUploads.has(params.uploadId)) {
        throw new ProtocolError(
          'INVALID_PARAMS',
          `No completed upload found for id "${params.uploadId}"`
        );
      }
      uploadChunks = chunks;
      this.pendingUploads.delete(params.uploadId);
      this.completedUploads.delete(params.uploadId);
    }

    yield* runImport(this.storage, this.deps.encryption, params, this.deps, uploadChunks);
  }

  /**
   * `exportProject` dispatch arm. Streams a single project's bundle
   * (one progress event per file loaded, terminal `done` carrying the
   * serialized JSON). Reads storage + encryption from the per-server
   * `BackendDeps` so worker mode never reaches for the singletons.
   */
  private async *exportProject(projectId: string): AsyncGenerator<ProjectExportEvent, void, void> {
    yield* runProjectExport(this.deps, projectId);
  }

  /**
   * `vfsCompactProject` dispatch arm. Wraps the local/remote adapter's
   * `compactProject` callback API into a streamable generator: each
   * progress callback push enqueues a `progress` event, and the final
   * `CompactResult` is emitted as a `done` event.
   */
  private async *vfsCompactProject(
    projectId: string,
    options?: import('../services/vfs/vfsService').CompactOptions
  ): AsyncGenerator<VfsCompactEvent, void, void> {
    const adapter = await this.getProjectVfsAdapter(projectId);

    const queue: VfsCompactEvent[] = [];
    let resolveNext: (() => void) | null = null;
    let done = false;
    let error: unknown = null;
    let finalResult: import('../services/vfs/vfsService').CompactResult | null = null;

    const drain = async () => {
      try {
        finalResult = await adapter.compactProject(progress => {
          queue.push({ type: 'progress', progress });
          if (resolveNext) {
            const r = resolveNext;
            resolveNext = null;
            r();
          }
        }, options);
      } catch (err) {
        error = err;
      } finally {
        done = true;
        if (resolveNext) {
          const r = resolveNext;
          resolveNext = null;
          r();
        }
      }
    };

    const compactPromise = drain();

    try {
      while (true) {
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        if (done) break;
        await new Promise<void>(resolve => {
          resolveNext = resolve;
        });
      }
      // Drain anything that landed between the loop break and now.
      while (queue.length > 0) yield queue.shift()!;

      if (error) {
        throw error;
      }
      if (finalResult) {
        yield { type: 'done', result: finalResult };
      }
    } finally {
      // Make sure the compact promise settles even if the consumer
      // bailed mid-stream — we don't want a dangling unhandled rejection.
      await compactPromise.catch(() => {});
    }
  }

  // ==========================================================================
  // Helper implementations for the new dispatch arms
  // ==========================================================================

  /**
   * `listChats`: one page of chat summaries, plus the pinned ones on the first
   * page. Pinned ids that no longer resolve to a chat of this project are
   * pruned from the project record on the way.
   */
  private async listChats(params: {
    projectId: string;
    limit?: number;
    before?: ChatListCursor;
  }): Promise<ChatListPage> {
    const before = params.before === undefined ? undefined : decodeChatListCursor(params.before);
    const [page, pins] = await Promise.all([
      this.storage.getChatsPage(params.projectId, { limit: clampChatLimit(params.limit), before }),
      before === undefined ? this.loadPinnedChats(params.projectId) : undefined,
    ]);
    const nextCursor =
      page.nextCursor && JSON.stringify([page.nextCursor.timestamp, page.nextCursor.id]);
    if (!pins) {
      return { chats: await this.summarizeChats(page.chats), nextCursor };
    }

    if (pins.staleIds.length > 0) await this.prunePinnedChats(params.projectId, pins.staleIds);
    // One call, so a pinned chat that is also on the page is backfilled once.
    const rows = await this.summarizeChats([...pins.chats, ...page.chats]);
    return {
      chats: rows.slice(pins.chats.length),
      nextCursor,
      pinned: rows.slice(0, pins.chats.length),
    };
  }

  /**
   * Chat list rows. Computes and persists `messageCount` for the chats that
   * lack it (imports, chats older than the field); chats with a count skip the
   * work, so each chat pays once. A chat listed twice is counted once.
   */
  private async summarizeChats(chats: Chat[]): Promise<ChatSummary[]> {
    const backfilled = new Map<string, number>();
    for (const chat of chats) {
      if (chat.messageCount != undefined) continue;
      let count = backfilled.get(chat.id);
      if (count === undefined) {
        count = await this.storage.getMessageCount(chat.id);
        backfilled.set(chat.id, count);
        // Backfill surgically — a whole-object save here (list can run mid-loop)
        // would clobber an in-flight loop's token totals.
        await this.storage.patchChat(chat.id, { messageCount: count });
      }
      chat.messageCount = count;
    }
    return chats.map(toChatSummary);
  }

  /**
   * The project's pinned chats in pin order. `staleIds` are pinned ids whose
   * chat is missing (deleted, undecryptable) or now belongs to another project.
   */
  private async loadPinnedChats(projectId: string): Promise<{ chats: Chat[]; staleIds: string[] }> {
    const project = await this.storage.getProject(projectId);
    const ids = project?.pinnedChatIds ?? [];
    if (ids.length === 0) return { chats: [], staleIds: [] };
    const found = await Promise.all(ids.map(id => this.storage.getChat(id)));
    const chats = found.filter((chat): chat is Chat => chat?.projectId === projectId);
    const live = new Set(chats.map(chat => chat.id));
    return { chats, staleIds: ids.filter(id => !live.has(id)) };
  }

  /** Best effort: a failed prune only costs the next list the same reads. */
  private async prunePinnedChats(projectId: string, staleIds: string[]): Promise<void> {
    const stale = new Set(staleIds);
    try {
      await this.storage.updatePinnedChats(projectId, ids => ids.filter(id => !stale.has(id)));
    } catch (err) {
      console.debug(
        '[GremlinServer] pruning pinned chats failed for %s: %s',
        projectId,
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  /**
   * `setChatPinned`: pinning moves the chat to the front of the pins, even if
   * it was pinned already. Leaves the chat record (and its `lastModifiedAt`)
   * alone.
   */
  private async setChatPinned(chatId: string, pinned: boolean): Promise<Project> {
    const chat = await this.storage.getChat(chatId);
    if (!chat) {
      throw new ProtocolError('CHAT_NOT_FOUND', `chat ${chatId} not found`);
    }
    return this.storage.updatePinnedChats(chat.projectId, ids => {
      const others = ids.filter(id => id !== chatId);
      return pinned ? [chatId, ...others] : others;
    });
  }

  /**
   * After `deleteChat`. Not done inside `storage.deleteChat`, because
   * `deleteProject` holds the project lock while deleting its chats. Best
   * effort: the chat is gone either way, and `listChats` prunes a leftover id.
   */
  private async unpinDeletedChat(chat: Chat): Promise<void> {
    try {
      await this.storage.updatePinnedChats(chat.projectId, ids => ids.filter(id => id !== chat.id));
    } catch (err) {
      console.debug(
        '[GremlinServer] unpinning deleted chat %s failed: %s',
        chat.id,
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  /**
   * `searchChats`: names and summaries are encrypted, so storage can't filter
   * them. Pinned hits come first, in pin order; then the project's chats are
   * decrypted page by page, newest first, until one hit past `limit` shows
   * the result is `truncated`. Reads only, apart from the `messageCount`
   * backfill of the rows returned. Stale pins are left for `listChats`.
   *
   * Pages follow a strict `(lastModifiedAt, id)` cursor, so a chat the walk
   * hasn't reached yet that gets touched meanwhile (a loop starts in it) jumps
   * above the cursor and is missed. Fine for a search box; the next search
   * finds it.
   */
  private async searchChats(params: {
    projectId: string;
    query: string;
    limit?: number;
  }): Promise<ChatSearchResult> {
    const matcher = compileChatSearch(params.query);
    if (!matcher) return { chats: [], truncated: false };
    const limit = clampChatLimit(params.limit);

    const pins = await this.loadPinnedChats(params.projectId);
    const hits = pins.chats.filter(chat => chatMatchesSearch(chat, matcher));
    // Pinned chats were judged above. A chat can also turn up twice when a
    // device whose clock runs behind rewrote it mid-walk, moving its
    // timestamp back below the cursor.
    const seen = new Set(pins.chats.map(chat => chat.id));
    let before: QueryCursor | undefined;
    while (hits.length <= limit) {
      const page = await this.storage.getChatsPage(params.projectId, {
        limit: SEARCH_PAGE_SIZE,
        before,
      });
      for (const chat of page.chats) {
        if (seen.has(chat.id)) continue;
        seen.add(chat.id);
        if (chatMatchesSearch(chat, matcher)) hits.push(chat);
      }
      if (!page.nextCursor) break;
      before = page.nextCursor;
    }

    return {
      chats: await this.summarizeChats(hits.slice(0, limit)),
      truncated: hits.length > limit,
    };
  }

  /**
   * `discoverModels` orchestration. Phase 1.8 leak fix: the frontend used
   * to call `mergeExtraModels` on two sad paths (no API key configured,
   * provider discovery threw) and write the cache itself. Both jobs land
   * here so the frontend can collapse to a single
   * `gremlinClient.discoverModels` call with no `mergeExtraModels` import.
   *
   *   - **No API key**: providers that need a key (`apiKeyOptional` false) skip
   *     the network round-trip and return only the user-configured
   *     `extraModelIds`. Cache is written with the extras so subsequent
   *     `getModelsCache` calls see the same shape.
   *   - **Discovery threw**: same fallback, but the cache is *not* updated
   *     — preserving whatever the previous good run wrote so transient
   *     network failures don't clobber the model list.
   *   - **Success**: cache is written with the merged result and returned.
   */
  private async discoverModelsWithFallback(
    apiDef: import('../protocol/types').APIDefinition
  ): Promise<import('../protocol/types').Model[]> {
    const needsApiKey = !apiKeyOptional(apiDef);
    const noKey = needsApiKey && (!apiDef.apiKey || apiDef.apiKey.trim() === '');
    if (noKey) {
      const extras = mergeExtraModels([], apiDef);
      await this.storage.saveModels(apiDef.id, extras);
      return extras;
    }

    let models: import('../protocol/types').Model[];
    try {
      models = await this.apiService.discoverModels(apiDef);
    } catch (err) {
      console.error('[GremlinServer.discoverModels] provider failed:', err);
      // Don't touch the cache — leave whatever the last successful run
      // wrote so a transient blip doesn't clobber the model list. Return
      // the extras so the UI still has something to render.
      return mergeExtraModels([], apiDef);
    }

    await this.storage.saveModels(apiDef.id, models);
    return models;
  }

  /** Project the in-process tool registry into wire-safe inventory entries. */
  private listTools(): ToolInventoryEntry[] {
    return this.toolRegistry.getVisibleTools().map(tool => ({
      name: tool.name,
      displayName: tool.displayName,
      displaySubtitle: tool.displaySubtitle,
      optionDefinitions: tool.optionDefinitions,
      group: tool.group,
    }));
  }

  /**
   * Probe a remote storage backend with the supplied credentials. Wraps
   * the existing `RemoteStorageAdapter.initialize()` health-check; we
   * intentionally swallow the error and surface it in the result so the
   * UI can render a friendly message.
   */
  private async validateRemoteStorage(
    baseUrl: string,
    password: string,
    userId: string
  ): Promise<{ ok: boolean; error?: string }> {
    // Use bootstrapAdapterFactories directly so this RPC can run before
    // init (OOBE calls it to probe the remote endpoint before init).
    const factory = this.bootstrapAdapterFactories?.createStorageAdapter;
    if (!factory) {
      throw new ProtocolError(
        'INTERNAL_ERROR',
        'validateRemoteStorage: createStorageAdapter factory not injected — worker entry must call setBootstrapAdapterFactories'
      );
    }
    try {
      const probe = factory({ type: 'remote', baseUrl, userId, password });
      await probe.initialize();
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Test-decrypt a single ciphertext sample with a candidate CEK. Used by
   * OOBE's "use existing remote" flow to verify the user-entered CEK
   * matches the data on the server before running `init`. We build a
   * disposable `EncryptionCore` for the probe so the active per-server
   * encryption (if any) is never touched.
   */
  private async tryDecryptSample(cek: string, sampleCipherText: string): Promise<{ ok: boolean }> {
    try {
      const probe = new EncryptionCore();
      await probe.initializeWithCEK(cek);
      await probe.decrypt(sampleCipherText);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  /**
   * Re-encrypt every record in storage with a new CEK and transition the
   * server back to dormant. The active core never mutates: a temporary
   * `EncryptionCore` is built for the new key, the active core keeps
   * decrypting existing rows during the walk, and once every table has
   * been re-encrypted under the new key the server clears its deps
   * bundle. Subsequent RPCs return `NOT_INITIALIZED` until the frontend
   * reconnects with a fresh `init({cek: newCek})`.
   *
   * Idempotent: if the new CEK matches the current one, returns
   * `{rotatedRows: 0}` without touching storage and without dropping the
   * deps bundle.
   *
   * Refuses to run while any agentic loop is active — the running loop
   * holds references to the storage / encryption handles and would
   * otherwise be left writing to a half-rotated database.
   */
  private async rotateCek(newCek: string): Promise<{ rotatedRows: number }> {
    assertNoLoopsRunning(this.registry, 'rotateCek');

    const activeEncryption = this.deps.encryption;
    const tempCore = new EncryptionCore();
    await tempCore.initializeWithCEK(newCek);

    if (activeEncryption.hasSameKeyAs(tempCore)) {
      return { rotatedRows: 0 };
    }

    const adapter = this.storage.getAdapter();
    const tablesToRotate = [
      Tables.API_DEFINITIONS,
      Tables.MODELS_CACHE,
      Tables.PROJECTS,
      Tables.CHATS,
      Tables.MINION_CHATS,
      Tables.MESSAGES,
      Tables.ATTACHMENTS,
      Tables.VFS_META,
      Tables.VFS_FILES,
      Tables.VFS_VERSIONS,
    ];

    // Validation pass: every row must decrypt under the active key before
    // anything is rewritten. Without it, a mid-walk failure leaves the
    // database half under the old key and half under the new one.
    for (const table of tablesToRotate) {
      await this.rotateTable(adapter, table, null);
    }

    let rotated = 0;
    for (const table of tablesToRotate) {
      rotated += await this.rotateTable(adapter, table, tempCore);
    }

    // Re-stamp the oracle with the new key before going dormant.
    await this.storage.createCekOracle(tempCore);

    // Transition to dormant: drop the deps bundle and forget the
    // in-memory key. The next RPC throws `NOT_INITIALIZED` so the
    // frontend knows to reconnect with the new CEK.
    activeEncryption.forget();
    this._deps = null;
    this.initialized = false;
    this.vfsAdapters.clear();

    return { rotatedRows: rotated };
  }

  /**
   * Walk one table page-by-page, decrypt each row with the active
   * per-server encryption key, re-encrypt under the supplied `newCore`,
   * and write back via `batchSave`. Uses the same `exportPaginated` cursor
   * as `dataExport`.
   *
   * The raw-bytes round-trip preserves each row's exact payload —
   * compressed rows stay compressed, plain rows stay plain — so the
   * per-table read paths keep working after rotation.
   *
   * `newCore === null` runs a validation pass: decrypt every row, write
   * nothing. `rotateCek` runs this over all tables first so a corrupt row
   * aborts the rotation before any data is rewritten.
   */
  private async rotateTable(
    adapter: StorageAdapter,
    table: string,
    newCore: EncryptionCore | null
  ): Promise<number> {
    const activeEncryption = this.deps.encryption;
    let cursor: string | undefined = undefined;
    let rotated = 0;

    while (true) {
      const page = await adapter.exportPaginated(table, cursor);
      if (page.rows.length === 0) break;

      const rotatedRows: typeof page.rows = [];
      for (const row of page.rows) {
        let plaintextBytes: Uint8Array;
        try {
          plaintextBytes = await activeEncryption.decryptToBytes(row.encryptedData);
        } catch (err) {
          throw new Error(
            `rotateCek: row '${row.id}' in table '${table}' failed to decrypt under the active key` +
              (newCore === null ? ' — aborting before rewriting anything' : '') +
              `: ${err instanceof Error ? err.message : String(err)}`,
            { cause: err }
          );
        }
        if (newCore === null) continue;
        const reencrypted = await newCore.encryptBytes(plaintextBytes);

        rotatedRows.push({
          id: row.id,
          encryptedData: reencrypted,
          timestamp: row.timestamp,
          parentId: row.parentId,
          unencryptedData: row.unencryptedData,
        });
      }

      if (newCore !== null) {
        await adapter.batchSave(table, rotatedRows, false);
        rotated += rotatedRows.length;
      }

      if (!page.hasMore) break;
      cursor = page.rows[page.rows.length - 1].id;
    }

    return rotated;
  }

  /**
   * Tear down the in-memory CEK + storage. Used by the Data Manager's
   * "Detach Remote Storage" flow. The frontend handles localStorage
   * cleanup separately so the worker stays sandboxed.
   *
   * Refuses to run while any agentic loop is active — pulling the
   * storage adapter out from under a streaming chat would corrupt the
   * in-progress message.
   */
  private async clearCek(): Promise<{ ok: true }> {
    assertNoLoopsRunning(this.registry, 'clearCek');
    this.deps.encryption.forget();
    this._deps = null;
    this.initialized = false;
    this.vfsAdapters.clear();
    return { ok: true };
  }

  // ==========================================================================
  // Implementations
  // ==========================================================================

  /**
   * Bootstrap the server.
   *
   * After Phase 1.65 there's a single production path: deferred-mode
   * worker init. `_deps` starts `null`, the caller passes `{cek}`, the
   * storage config arrived separately via the worker's out-of-band
   * `worker_config` message (read from `this.bootstrapStorageConfig`),
   * and the worker entry already injected adapter factories via
   * `setBootstrapAdapterFactories`. We construct a fresh `EncryptionCore`,
   * `UnifiedStorage`, `APIService`, and per-instance `ClientSideToolRegistry`
   * from those pieces and assemble them into `BackendDeps`.
   *
   * Tests can construct `GremlinServer` with a pre-built `BackendDeps`
   * stub; in that case `init` may be called with no `cek` and just
   * confirms `ensureInitialized()` (which is a no-op once `_deps` is
   * already set and storage has been brought up).
   *
   * Re-`init` with the same CEK is idempotent. Re-`init` with a different
   * CEK is rejected with `code: 'CEK_MISMATCH'` — to change identity, the
   * caller must `purgeAllData` (or `clearCek`) first. Posting any field
   * other than the documented `cek` / `subscriberId` is rejected with
   * `INVALID_PARAMS` so a stale client can't smuggle a `storageConfig`
   * past the dispatch.
   */
  private async init(params: InitParams): Promise<InitResult> {
    // Reject unknown fields. The protocol contract is locked: only `cek`
    // and `subscriberId`. A client posting `storageConfig` (or any other
    // field) is using a stale build — fail loudly so the bug surfaces.
    const allowedKeys = new Set(['cek', 'subscriberId']);
    for (const key of Object.keys(params ?? {})) {
      if (!allowedKeys.has(key)) {
        throw new ProtocolError(
          'INVALID_PARAMS',
          `init: unknown field '${key}' — protocol accepts only {cek, subscriberId}`
        );
      }
    }

    if (params.cek) {
      const cekString = params.cek;

      // Re-init guard: if a deps bundle already exists, the new CEK must
      // match the active one. Different CEK → CEK_MISMATCH.
      if (this._deps) {
        const candidate = new EncryptionCore();
        await candidate.initializeWithCEK(cekString);
        if (!this._deps.encryption.hasSameKeyAs(candidate)) {
          throw new ProtocolError(
            'CEK_MISMATCH',
            'init: server is already initialized with a different CEK — purge or detach storage before re-initializing with a new key'
          );
        }
        // Same CEK → idempotent.
        const subscriberId: SubscriberId =
          params.subscriberId ?? `sub_${++this.subscriberCounter}_${generateUniqueId('sub')}`;
        return { ok: true, subscriberId, serverVersion: '1.0.0-phase1' };
      }

      // Deferred mode: build a fresh dependency bundle. The storage
      // config came in via the out-of-band `worker_config` channel.
      if (!this.bootstrapStorageConfig) {
        throw new ProtocolError(
          'NOT_INITIALIZED',
          'init: worker storage config has not been posted — main thread must send a worker_config message before init'
        );
      }
      const storageConfig = this.bootstrapStorageConfig;

      // Encryption: fresh per-server `EncryptionCore`, primed with the
      // supplied CEK. Pure crypto only — no localStorage coupling.
      const encryption = new EncryptionCore();
      await encryption.initializeWithCEK(cekString);

      // Storage: build the right adapter from the explicit config and
      // pass the per-server encryption in. `UnifiedStorage` captures the
      // injected `encryption` and routes every encrypt/decrypt through it.
      // The factory was injected by the worker entry via
      // `setBootstrapAdapterFactories` — fail loudly if missing, since the
      // worker entry must register both factories before sending `worker_ready`.
      if (!this.bootstrapAdapterFactories) {
        throw new ProtocolError(
          'INTERNAL_ERROR',
          'init: adapter factories have not been registered — worker entry must call setBootstrapAdapterFactories before init'
        );
      }
      const storage = new UnifiedStorage(
        this.bootstrapAdapterFactories.createStorageAdapter(storageConfig),
        encryption
      );
      const vfsService = createVfsService(storage, encryption);

      // Tool registry: per-server instance with the standard tool set.
      const toolRegistry = new ClientSideToolRegistry();
      registerAllTools(toolRegistry);

      // API service: takes the deps so each client receives the
      // per-server `storage` / `toolRegistry` / `encryption` via
      // constructor injection (no singleton imports inside the worker).
      const apiService = new APIService({ storage, toolRegistry, encryption });

      // Server-only clients: nodeEntry sets the factories. Worker entry
      // leaves the map empty and the stubs stay registered.
      for (const [apiType, factory] of Object.entries(this.bootstrapServerClientFactories)) {
        apiService.setClient(apiType as APIType, factory({ storage, toolRegistry, encryption }));
      }

      // The loop registry stays stable across re-init: clients may
      // already be subscribed via `subscribeActiveLoops`, and the same
      // instance backs `abortLoop` / `softStopLoop`. Thread it into the
      // new bundle so tools that read `deps.loopRegistry` (minionTool)
      // hit the same registry the dispatcher uses.
      //
      // Adapter factories are forwarded from the worker-injected
      // `bootstrapAdapterFactories` so call sites that build per-project
      // VFS adapters or remote-storage probes can read them off `deps`
      // instead of importing the inner adapter modules from
      // `src/shared/`. They stay optional in the type so the contract
      // test stub doesn't have to populate them.
      this._deps = {
        storage,
        encryption,
        vfsService,
        apiService,
        toolRegistry,
        loopRegistry: this.registry,
        createStorageAdapter: this.bootstrapAdapterFactories.createStorageAdapter,
        createVfsAdapter: this.bootstrapAdapterFactories.createVfsAdapter,
        buildMigrationSourceAdapter: this.bootstrapAdapterFactories.buildMigrationSourceAdapter,
        vfsMode: this.bootstrapAdapterFactories.vfsMode,
        jsEngines: this.bootstrapJsEngineRuntime ?? undefined,
      };
      this.initialized = false;
      this.vfsAdapters.clear();
      try {
        await this.ensureInitialized();
      } catch (err) {
        // Revert to dormant so the server accepts a retry with the
        // correct CEK instead of deadlocking behind the re-init guard.
        this._deps = null;
        this.initialized = false;
        if (err instanceof CekOracleMismatchError) {
          throw new ProtocolError(
            'CEK_MISMATCH',
            'Cannot decrypt existing data — the encryption key does not match'
          );
        }
        throw err;
      }
    } else {
      // No CEK supplied. If the server is already initialized and has a
      // CEK oracle in metadata, encrypted data exists — require a CEK.
      if (this._deps && this.initialized) {
        const oracle = await this._deps.storage.getMetadata(CEK_ORACLE_KEY);
        if (oracle) {
          throw new ProtocolError(
            'CEK_REQUIRED',
            'init: encrypted data exists — supply a cek to authenticate'
          );
        }
      }
      // Test path: deps were pre-built via constructor, no oracle in stub
      // storage. ensureInitialized() brings up storage on first use.
      await this.ensureInitialized();
    }

    const subscriberId: SubscriberId =
      params.subscriberId ?? `sub_${++this.subscriberCounter}_${generateUniqueId('sub')}`;
    return {
      ok: true,
      subscriberId,
      serverVersion: '1.0.0-phase1',
    };
  }

  // ==========================================================================
  // VFS dispatch helpers
  // ==========================================================================

  /**
   * Resolve the per-project VFS adapter, constructing and caching it on
   * first use. The adapter type (local vs remote) is decided by the
   * project record's `remoteVfsUrl` field; for remote VFS the userId is
   * derived from the active CEK via `this.deps.encryption.deriveUserId()`.
   */
  /**
   * Resolve a chat's system prompt into its contributing segments, for the
   * chat settings panel's preview.
   *
   * Backed by the same resolver the run path uses rather than reassembled in
   * React: the join order, the `''`-disables rule, the error semantics and the
   * appended tool prompts are backend behaviour that keeps evolving, and a
   * second implementation would drift and then lie about what the model sees.
   *
   * `overrides` previews an unsaved draft; omitted, it previews the chat as
   * persisted.
   */
  private async previewChatSystemPrompt(
    chatId: string,
    overrides?: import('../protocol/types').ChatAgentConfig
  ): Promise<{ text: string; segments: PromptSegment[] }> {
    const ctx = await loadChatLoopContext(this.storage, chatId);
    const agent = overrides ?? ctx.chat.agentConfig;
    const mode = agent?.systemPromptMode ?? 'project';
    const settings = resolveChatAgentSettings(ctx.project, ctx.apiDef, agent);

    const factory = this.deps.createVfsAdapter;
    if (!factory) {
      throw new ProtocolError(
        'INTERNAL_ERROR',
        'previewChatSystemPrompt: createVfsAdapter factory not injected'
      );
    }
    let userId = '';
    if (ctx.project.remoteVfsUrl) {
      userId = await this.deps.encryption.deriveUserId();
    }
    const createVfsAdapter = (ns?: string) => factory(this.deps, ctx.project, userId, ns);

    const segments: PromptSegment[] = [];
    const parts: string[] = [];

    if (mode !== 'replace' && ctx.project.systemPrompt) {
      segments.push({ source: 'project', chars: ctx.project.systemPrompt.length });
      parts.push(ctx.project.systemPrompt);
    }

    if (agent && mode !== 'project') {
      const resolved = await resolveAgentSystemPromptSegments({
        createVfsAdapter,
        persona: agent.persona,
        prePersonaFile: agent.prePersonaSystemPromptFile,
        inlineSegments: [agent.systemPrompt],
        promptFiles: agent.systemPromptFile,
      });
      for (const seg of resolved) {
        segments.push({
          source: seg.source,
          path: seg.path,
          chars: seg.text.length,
          error: seg.error,
        });
        if (seg.text) parts.push(seg.text);
      }
    }

    const toolPrompts = await this.deps.toolRegistry.getSystemPrompts(
      ctx.apiDef.apiType,
      settings.enabledTools,
      {
        projectId: ctx.project.id,
        chatId: ctx.chat.id,
        apiDefinitionId: ctx.apiDef.id,
        modelId: ctx.modelId,
        apiType: ctx.apiDef.apiType,
        namespace: settings.namespace,
        createVfsAdapter,
      },
      ctx.project.toolOptions ?? {}
    );
    for (const prompt of toolPrompts) {
      if (!prompt) continue;
      segments.push({ source: 'tool', chars: prompt.length });
      parts.push(prompt);
    }

    return { text: parts.filter(Boolean).join('\n\n'), segments };
  }

  /**
   * Assemble the request the way a run would (same loop options, attachment
   * loading and per-call options), stopping short of the SDK call.
   */
  private async previewChatRequest(
    chatId: string,
    uptoMessageId: string
  ): Promise<MethodResult<'previewChatRequest'>> {
    const ctx = await loadChatLoopContext(this.storage, chatId);
    const { apiType } = ctx.apiDef;

    const stored = await this.storage.getMessages(chatId);
    const endIdx = stored.findIndex(m => m.id === uptoMessageId);
    if (endIdx === -1) {
      throw new ProtocolError('INVALID_PARAMS', `previewChatRequest: no message ${uptoMessageId}`);
    }
    const context = stored.slice(0, endIdx + 1);
    const contextIds = new Set(context.map(m => m.id));

    const options = await buildAgenticLoopOptionsForContext(
      this.deps,
      ctx,
      new AbortController().signal,
      'request-preview'
    );
    // The loop sends the prefill on a run's first call only, which is the one
    // answering a user message rather than tool results.
    const tail = context[context.length - 1];
    const opensTurn = tail.role === 'user' && !tail.content.toolResults?.length;
    const streamOptions = buildStreamOptions(options, {
      iteration: opensTurn ? 1 : 2,
      checkpointMessageIds: (options.checkpointMessageIds ?? []).filter(id => contextIds.has(id)),
      cacheRoutingKey: await deriveCacheRoutingKey(options),
    });

    const built = await this.apiService.buildRequest(
      await loadAttachmentsForMessages(context, this.storage),
      ctx.model.id,
      ctx.apiDef,
      streamOptions
    );
    if (!built) {
      throw new ProtocolError(
        'INVALID_PARAMS',
        `No request to show for the ${apiType} provider: it resumes its own session instead of replaying the context.`
      );
    }

    return {
      apiType,
      modelId: ctx.model.id,
      call: built.call,
      headers: built.headers,
      json: JSON.stringify(
        built.params,
        (_key, field: unknown) =>
          field instanceof Uint8Array ? { $bytes: uint8ArrayToBase64(field) } : field,
        2
      ),
    };
  }

  /** What the agy session GC reads and deletes through. */
  private get agyGcDeps(): AgySessionGcDeps {
    return { storage: this.storage, apiService: this.apiService };
  }

  /**
   * Abort the loops running on `chatIds` (a minion's loop registers under its
   * parent chat) and wait for them to unwind, so a chat isn't deleted under a
   * turn that keeps spending and holds its agy session busy. An agy turn that
   * was forking or creating a session saves it on the row first, so the
   * delete retires that one too. True when any loop was running.
   */
  private async stopLoopsOfChats(chatIds: readonly string[]): Promise<boolean> {
    const ids = new Set(chatIds);
    const loops = this.registry.list().filter(loop => ids.has(loop.chatId));
    if (loops.length === 0) return false;
    for (const loop of loops) this.registry.abort(loop.loopId);
    const ended = await Promise.all(
      loops.map(loop => this.registry.whenEnded(loop.loopId, DELETE_LOOP_STOP_TIMEOUT_MS))
    );
    const stuck = ended.filter(done => !done).length;
    if (stuck > 0) console.debug('[GremlinServer] deleting past %d unfinished loop(s)', stuck);
    return true;
  }

  /**
   * Run a manual edit of a minion chat's messages only while no minion call
   * can be writing it: a running call saves its whole row and its new replies
   * after the edit, undoing a rollback's rewind. Its loop registers under the
   * parent chat, so that chat has to be idle, and the minion chat stays held
   * meanwhile so no call starts mid-edit.
   */
  private async withIdleMinionChat(
    minionChat: MinionChat,
    edit: () => Promise<void>
  ): Promise<void> {
    if (
      this.registry.hasRunningLoopForChat(minionChat.parentChatId) ||
      !this.registry.acquireMinionChat(minionChat.id)
    ) {
      throw new ProtocolError(
        'CHAT_BUSY',
        `minion chat ${minionChat.id} may be running; stop chat ${minionChat.parentChatId} first`
      );
    }
    try {
      await edit();
    } finally {
      this.registry.releaseMinionChat(minionChat.id);
    }
  }

  /**
   * Overlay rollback of a minion chat: delete from `firstDeletedMessageId`
   * on, then point the provider's own session (claude-agent resume anchor,
   * agy fork) at the kept tail so the next minion call matches the trimmed
   * history. A savepoint that went with the trim moves back to the kept
   * history, or retry, autoRollback and failure tokens would name a deleted
   * message. Delete first: a patch that never lands leaves the provider
   * holding the dropped turns, not a pending agy fork with stamped turns
   * after its fork point. Refused when the agy rewind is blocked by turns
   * from before agy turns were stamped, which would stay on screen while agy
   * forgot them.
   */
  private async rollBackMinionChat(
    minionChat: MinionChat,
    firstDeletedMessageId: string
  ): Promise<void> {
    const messages = await this.storage.getMinionMessages(minionChat.id);
    const cutoffIndex = messages.findIndex(m => m.id === firstDeletedMessageId);
    if (cutoffIndex === -1) return;
    const { patch, blocked } = computeManagedLoopRewindBefore(minionChat, messages, cutoffIndex);
    if (blocked) {
      throw new ProtocolError(
        'INVALID_PARAMS',
        'agy cannot roll this minion back here: an agy reply from before agy turns were stamped would stay in the transcript but drop out of the agy session.'
      );
    }
    const fields: Partial<MinionChat> = { ...patch };
    const { savepoint } = minionChat;
    if (savepoint && messages.slice(cutoffIndex).some(m => m.id === savepoint)) {
      fields.savepoint = savepointAfterTrim(messages, cutoffIndex);
    }
    await this.storage.deleteMessageAndAfter(minionChat.id, firstDeletedMessageId);
    if (Object.keys(fields).length === 0) return;
    console.debug('[GremlinServer] minion %s rollback: %o', minionChat.id, fields);
    // `patchMinionChat` merges in-process and the row is written as JSON, so an
    // undefined-valued key clears the field.
    await this.storage.patchMinionChat(minionChat.id, fields);
  }

  private async getProjectVfsAdapter(projectId: string): Promise<VfsAdapter> {
    const cached = this.vfsAdapters.get(projectId);
    if (cached) return cached;

    const project = await this.storage.getProject(projectId);
    if (!project) {
      throw new ProtocolError('INVALID_PARAMS', `project ${projectId} not found`);
    }

    let userId = '';
    if (project.remoteVfsUrl) {
      userId = await this.deps.encryption.deriveUserId();
    }
    const factory = this.deps.createVfsAdapter;
    if (!factory) {
      throw new ProtocolError(
        'INTERNAL_ERROR',
        'getProjectVfsAdapter: createVfsAdapter factory not injected — worker entry must call setBootstrapAdapterFactories'
      );
    }
    const adapter = factory(this.deps, project, userId);
    this.vfsAdapters.set(projectId, adapter);
    return adapter;
  }
}
