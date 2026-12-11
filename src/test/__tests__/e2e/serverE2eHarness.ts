import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ActiveLoopsStore, GremlinClient } from '../../../frontend/client';
import { WebSocketTransport } from '../../../frontend/client/transports/websocket';
import { makeCreateVfsAdapter } from '../../../server/adapters/createVfsAdapter';
import { SqliteStorageAdapter } from '../../../server/adapters/SqliteStorageAdapter';
import type { ServerConfig } from '../../../server/config';
import { WebSocketTransportServer } from '../../../server/websocketTransport';
import { GremlinServer } from '../../../shared/engine/GremlinServer';
import type { APIDefinition, Model, Project } from '../../../shared/protocol/types';
import { CachedStorageAdapter } from '../../../shared/services/storage/adapters/CachedStorageAdapter';
import { FakeLlmClient } from './fakeLlmClient';

export const SERVER_TEST_CEK = 'abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrst';
export const SERVER_API_DEF_ID = 'api_server_e2e';
export const SERVER_MODEL_ID = 'claude-sonnet-4-5-20250929';
export const SERVER_PROJECT_ID = 'proj_server_e2e';

export interface ConnectedServerClient {
  client: GremlinClient;
  transport: WebSocketTransport;
}

export interface ServerE2EContext {
  tmpDir: string;
  vfsBasePath: string;
  port: number;
  server: GremlinServer;
  wsServer: WebSocketTransportServer;
  fakeLlm: FakeLlmClient;
  client: GremlinClient;
  transport: WebSocketTransport;
  apiDef: APIDefinition;
  model: Model;
  createProject: (overrides?: Partial<Project>) => Promise<Project>;
  connectClient: (cek?: string) => Promise<ConnectedServerClient>;
  createActiveLoopsStore: (client?: GremlinClient) => ActiveLoopsStore;
  teardown: () => Promise<void>;
}

export async function setupServerE2E(): Promise<ServerE2EContext> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-server-e2e-'));
  const storagePath = path.join(tmpDir, 'gremlin.db');
  const vfsBasePath = path.join(tmpDir, 'vfs');
  fs.mkdirSync(vfsBasePath, { recursive: true });

  const serverConfig: ServerConfig = {
    port: 0,
    host: '127.0.0.1',
    storagePath,
    vfsMode: 'filesystem',
    vfsBasePath,
    vfsAccessConfig: {
      followSymlinks: false,
      globalAllowedRoots: [],
      projectAllowedRoots: new Map(),
    },
    claudeAgentSessionDir: path.join(tmpDir, 'claude-agent-sessions'),
    agySessionDir: path.join(tmpDir, 'agy-sessions'),
    agyIdleTimeoutMs: 60_000,
    agyMaxProcesses: 1,
    jsV8MemoryMb: 512,
    jsJailMemoryMb: 768,
    jsJailCpus: 2,
    jsJailUid: 65534,
    jsJailGid: 65534,
    jsJailRoot: null,
  };

  const now = new Date('2026-01-01T00:00:00.000Z');
  const model: Model = {
    id: SERVER_MODEL_ID,
    name: 'Claude Sonnet 4.5 (Server E2E)',
    apiType: 'anthropic',
    contextWindow: 200_000,
    maxOutputTokens: 8192,
    inputPrice: 3,
    outputPrice: 15,
  };
  const apiDef: APIDefinition = {
    id: SERVER_API_DEF_ID,
    apiType: 'anthropic',
    name: 'Anthropic Server E2E',
    baseUrl: '',
    apiKey: 'sk-ant-server-e2e',
    createdAt: now,
    updatedAt: now,
  };

  const fakeLlm = new FakeLlmClient([model]);
  const sqliteAdapters: SqliteStorageAdapter[] = [];

  const server = new GremlinServer(null);
  server.setBootstrapAdapterFactories({
    createStorageAdapter: () => {
      const inner = new SqliteStorageAdapter(serverConfig.storagePath);
      sqliteAdapters.push(inner);
      return new CachedStorageAdapter(inner);
    },
    createVfsAdapter: makeCreateVfsAdapter(serverConfig),
    vfsMode: 'filesystem',
  });
  server.setBootstrapStorageConfig({ type: 'local' });
  server.setBootstrapServerClientFactories({
    anthropic: () => fakeLlm,
  });

  const wsServer = new WebSocketTransportServer({
    port: 0,
    host: '127.0.0.1',
    server,
  });

  const transports: WebSocketTransport[] = [];
  const loopStores: ActiveLoopsStore[] = [];

  let tornDown = false;
  const teardown = async () => {
    if (tornDown) return;
    tornDown = true;

    for (const store of loopStores) {
      store.dispose();
    }
    // Dispose client WebSocket transports BEFORE closing the server so they
    // never treat the shutdown close as a drop and schedule a reconnect timer.
    for (const transport of transports) {
      transport.dispose();
    }
    try {
      await wsServer.close();
    } catch {
      // Server may never have reached listening state if init failed early.
    }
    for (const adapter of sqliteAdapters) {
      adapter.close();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  let port = 0;
  let connectClient!: (cek?: string) => Promise<ConnectedServerClient>;
  let primary!: ConnectedServerClient;

  try {
    await new Promise<void>((resolve, reject) => {
      wsServer.rawServer.once('listening', resolve);
      wsServer.rawServer.once('error', reject);
    });
    const addr = wsServer.rawServer.address();
    port = typeof addr === 'object' && addr ? addr.port : 0;

    connectClient = async (cek = SERVER_TEST_CEK): Promise<ConnectedServerClient> => {
      const transport = new WebSocketTransport(`ws://127.0.0.1:${port}`);
      transports.push(transport);
      const client = new GremlinClient(transport);
      await client.init({ cek });
      return { client, transport };
    };

    primary = await connectClient();
    await primary.client.saveAPIDefinition(apiDef);
    await primary.client.saveModelsCache(apiDef.id, [model]);
  } catch (err) {
    await teardown();
    throw err;
  }

  const createActiveLoopsStore = (targetClient?: GremlinClient): ActiveLoopsStore => {
    const store = new ActiveLoopsStore(targetClient ?? primary.client);
    loopStores.push(store);
    return store;
  };

  let projectSeq = 0;
  const createProject = async (overrides: Partial<Project> = {}): Promise<Project> => {
    projectSeq += 1;
    const nextProject: Project = {
      id: `${SERVER_PROJECT_ID}_${projectSeq}`,
      name: `Server E2E Project ${projectSeq}`,
      icon: '🖥️',
      createdAt: now,
      lastUsedAt: now,
      systemPrompt: 'You are a server-mode E2E test assistant.',
      preFillResponse: '',
      apiDefinitionId: SERVER_API_DEF_ID,
      modelId: SERVER_MODEL_ID,
      webSearchEnabled: false,
      temperature: 0.5,
      maxOutputTokens: 2048,
      enableReasoning: false,
      reasoningBudgetTokens: 0,
      enabledTools: ['filesystem', 'metadata'],
      ...overrides,
    };
    await primary.client.saveProject(nextProject);
    return nextProject;
  };

  return {
    tmpDir,
    vfsBasePath,
    port,
    server,
    wsServer,
    fakeLlm,
    client: primary.client,
    transport: primary.transport,
    apiDef,
    model,
    createProject,
    connectClient,
    createActiveLoopsStore,
    teardown,
  };
}
