import { cleanup, render, waitFor, type RenderResult } from '@testing-library/react';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { MemoryRouter } from 'react-router-dom';
import App, { AppContent } from '../../../frontend/App';
import { activeLoopsStore, gremlinClient } from '../../../frontend/client';
import { startBootstrap, type BootHandle } from '../../../frontend/client/bootstrapClient';
import { WorkerTransport } from '../../../frontend/client/transports/worker';
import { AlertProvider } from '../../../frontend/contexts/AlertProvider';
import { AppProvider } from '../../../frontend/contexts/AppContext';
import { ErrorProvider } from '../../../frontend/contexts/ErrorProvider';
import { setCachedCEKString, setStorageConfig } from '../../../frontend/lib/localStorageBoot';
import type { GremlinServer } from '../../../shared/engine/GremlinServer';
import type { APIDefinition, Model, Project } from '../../../shared/protocol/types';
import { createWorkerHandler, type WorkerScope } from '../../../worker/workerHandler';
import { FakeLlmClient } from './fakeLlmClient';

export const TEST_CEK = 'abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrst';
export const DEFAULT_API_DEF_ID = 'api_e2e_anthropic';
export const DEFAULT_MODEL_ID = 'claude-sonnet-4-5-20250929';
export const DEFAULT_PROJECT_ID = 'proj_e2e';

export function makeDefaultModel(): Model {
  return {
    id: DEFAULT_MODEL_ID,
    name: 'Claude Sonnet 4.5 (E2E)',
    apiType: 'anthropic',
    contextWindow: 200_000,
    maxOutputTokens: 8192,
    inputPrice: 3,
    outputPrice: 15,
  };
}

export function makeDefaultApiDef(overrides: Partial<APIDefinition> = {}): APIDefinition {
  const now = new Date('2026-01-01T00:00:00.000Z');
  return {
    id: DEFAULT_API_DEF_ID,
    apiType: 'anthropic',
    name: 'Anthropic E2E',
    baseUrl: '',
    apiKey: 'sk-ant-e2e-key',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

export function makeDefaultProject(overrides: Partial<Project> = {}): Project {
  const now = new Date('2026-01-01T00:00:00.000Z');
  return {
    id: DEFAULT_PROJECT_ID,
    name: 'E2E Workspace',
    icon: '🧪',
    createdAt: now,
    lastUsedAt: now,
    systemPrompt: 'You are a helpful E2E test assistant.',
    preFillResponse: '',
    apiDefinitionId: DEFAULT_API_DEF_ID,
    modelId: DEFAULT_MODEL_ID,
    webSearchEnabled: false,
    temperature: 0.5,
    maxOutputTokens: 2048,
    enableReasoning: false,
    reasoningBudgetTokens: 0,
    enabledTools: ['filesystem', 'metadata'],
    ...overrides,
  };
}

/**
 * In-process bridge linking `WorkerTransport` (main thread) and
 * `createWorkerHandler` (worker scope) with zero real Worker spinup.
 * Tracks open stream IDs so teardown can emit clean `stream_end` frames
 * before disposing the transport.
 */
class BridgedFakeWorker {
  private mainListeners: Array<(ev: MessageEvent) => void> = [];
  private workerListeners: Array<(ev: MessageEvent) => void> = [];
  private readonly openStreams = new Set<string>();
  private terminated = false;

  readonly scope: WorkerScope = {
    postMessage: (msg: unknown) => {
      if (this.terminated) return;
      const envelope = msg as { kind?: string; requestId?: string };
      if (envelope.kind === 'stream_event' && envelope.requestId) {
        this.openStreams.add(envelope.requestId);
      } else if (envelope.kind === 'stream_end' && envelope.requestId) {
        this.openStreams.delete(envelope.requestId);
      }
      const ev = { data: msg } as MessageEvent;
      for (const listener of [...this.mainListeners]) listener(ev);
    },
    addEventListener: (_type: 'message', handler: (ev: MessageEvent) => void) => {
      this.workerListeners.push(handler);
    },
  };

  postMessage(msg: unknown): void {
    if (this.terminated) throw new Error('worker terminated');
    const envelope = msg as { kind?: string; requestId?: string };
    if (envelope.kind === 'stream_cancel' && envelope.requestId) {
      this.openStreams.delete(envelope.requestId);
    }
    const ev = { data: msg } as MessageEvent;
    for (const listener of [...this.workerListeners]) listener(ev);
  }

  addEventListener(type: string, handler: (ev: MessageEvent) => void): void {
    if (type === 'message') this.mainListeners.push(handler);
  }

  removeEventListener(type: string, handler: (ev: MessageEvent) => void): void {
    if (type === 'message') {
      this.mainListeners = this.mainListeners.filter(l => l !== handler);
    }
  }

  /**
   * Cancel every open worker-side stream controller and deliver terminal
   * `stream_end` envelopes so disposed consumers exit silently without leaving
   * active stream controllers unaborted in `createWorkerHandler`.
   */
  endOpenStreams(): void {
    if (this.terminated) return;
    for (const requestId of [...this.openStreams]) {
      this.openStreams.delete(requestId);
      const cancelEv = {
        data: { kind: 'stream_cancel', requestId },
      } as MessageEvent;
      for (const listener of [...this.workerListeners]) listener(cancelEv);

      const endEv = {
        data: { kind: 'stream_end', requestId, status: 'complete' },
      } as MessageEvent;
      for (const listener of [...this.mainListeners]) listener(endEv);
    }
  }

  terminate(): void {
    this.terminated = true;
    this.openStreams.clear();
  }
}

class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

class NoopIntersectionObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

interface InstalledShims {
  restore: () => void;
}

function installJsdomShims(): InstalledShims {
  const prevMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia');
  const prevResizeObserver = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');
  const prevIntersectionObserver = Object.getOwnPropertyDescriptor(
    globalThis,
    'IntersectionObserver'
  );
  const prevScrollTo = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTo');
  const prevFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  const prevIndexedDB = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  const prevIDBKeyRange = Object.getOwnPropertyDescriptor(globalThis, 'IDBKeyRange');
  const prevHash = window.location.hash;

  // Desktop non-touch viewport so desktop Sidebar (RunningLoopsSection) mounts
  // and Enter-to-send is active.
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });

  Object.defineProperty(globalThis, 'ResizeObserver', {
    configurable: true,
    writable: true,
    value: NoopResizeObserver,
  });

  Object.defineProperty(globalThis, 'IntersectionObserver', {
    configurable: true,
    writable: true,
    value: NoopIntersectionObserver,
  });

  Object.defineProperty(Element.prototype, 'scrollTo', {
    configurable: true,
    writable: true,
    value: () => {},
  });

  // Guardrail: reject unexpected external network calls while allowing
  // Sidebar's one-time `/dev/` HEAD probe to settle cleanly as unavailable.
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    writable: true,
    value: async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === '/dev/') {
        return new Response('', { status: 404 });
      }
      throw new Error(`Unexpected external fetch in E2E test: ${url}`);
    },
  });

  // Fresh in-memory IndexedDB per test avoids cross-test leaks without blocking
  // on open connections during deleteDatabase.
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;

  const restoreDescriptor = (
    target: object,
    key: PropertyKey,
    desc: PropertyDescriptor | undefined
  ) => {
    if (desc) {
      Object.defineProperty(target, key, desc);
    } else {
      delete (target as Record<PropertyKey, unknown>)[key];
    }
  };

  return {
    restore: () => {
      window.location.hash = prevHash;
      restoreDescriptor(window, 'matchMedia', prevMatchMedia);
      restoreDescriptor(globalThis, 'ResizeObserver', prevResizeObserver);
      restoreDescriptor(globalThis, 'IntersectionObserver', prevIntersectionObserver);
      restoreDescriptor(Element.prototype, 'scrollTo', prevScrollTo);
      restoreDescriptor(globalThis, 'fetch', prevFetch);
      restoreDescriptor(globalThis, 'indexedDB', prevIndexedDB);
      restoreDescriptor(globalThis, 'IDBKeyRange', prevIDBKeyRange);
    },
  };
}

export interface WorkerE2EContext {
  fakeLlm: FakeLlmClient;
  server: GremlinServer;
  transport: WorkerTransport;
  boot: BootHandle;
  apiDef: APIDefinition;
  model: Model;
  createProject: (overrides?: Partial<Project>) => Promise<Project>;
  renderApp: (options: { initialRoute: string; useHashRouter?: boolean }) => RenderResult;
  resetBetweenTests: () => void;
  teardown: () => Promise<void>;
}

export async function setupWorkerE2E(
  options: { apiDefOverrides?: Partial<APIDefinition> } = {}
): Promise<WorkerE2EContext> {
  const shims = installJsdomShims();

  const model = makeDefaultModel();
  const apiDef = makeDefaultApiDef(options.apiDefOverrides);
  const fakeLlm = new FakeLlmClient([model]);

  const bridge = new BridgedFakeWorker();
  const transport = new WorkerTransport(bridge as unknown as Worker);

  let tornDown = false;
  const teardown = async () => {
    if (tornDown) return;
    tornDown = true;
    cleanup();
    activeLoopsStore.dispose();
    bridge.endOpenStreams();
    // Allow ActiveLoopsStore's `for await` loop to exit cleanly before dispose rejects pendings.
    await Promise.resolve();
    transport.dispose();
    shims.restore();
  };

  let server: GremlinServer;
  let boot: BootHandle;
  try {
    server = createWorkerHandler(bridge.scope);
    server.setBootstrapServerClientFactories({
      anthropic: () => fakeLlm,
    });

    setCachedCEKString(TEST_CEK);
    setStorageConfig({ type: 'local' });
    gremlinClient.rebindTransport(() => transport);

    boot = startBootstrap();
    const bootResult = await boot.result;
    if (!bootResult.ready) {
      throw new Error(`Worker E2E bootstrap failed: ${bootResult.error ?? 'not ready'}`);
    }

    await gremlinClient.saveAPIDefinition(apiDef);
    await gremlinClient.saveModelsCache(apiDef.id, [model]);
  } catch (err) {
    await teardown();
    throw err;
  }

  let projectSeq = 0;
  const createProject = async (overrides: Partial<Project> = {}): Promise<Project> => {
    projectSeq += 1;
    const project = makeDefaultProject({
      id: `${DEFAULT_PROJECT_ID}_${projectSeq}`,
      name: `E2E Workspace ${projectSeq}`,
      ...overrides,
    });
    await gremlinClient.saveProject(project);
    return project;
  };

  const resetBetweenTests = () => {
    cleanup();
    fakeLlm.reset();
    // Re-seed CEK/storage config after global setup's beforeEach clears localStorage.
    setCachedCEKString(TEST_CEK);
    setStorageConfig({ type: 'local' });
    window.location.hash = '#/';
  };

  const renderApp = (renderOpts: {
    initialRoute: string;
    useHashRouter?: boolean;
  }): RenderResult => {
    setCachedCEKString(TEST_CEK);
    setStorageConfig({ type: 'local' });
    if (renderOpts.useHashRouter) {
      window.location.hash = `#${renderOpts.initialRoute}`;
      return render(<App boot={boot} />);
    }
    return render(
      <ErrorProvider>
        <AlertProvider>
          <AppProvider boot={boot}>
            <MemoryRouter initialEntries={[renderOpts.initialRoute]}>
              <AppContent />
            </MemoryRouter>
          </AppProvider>
        </AlertProvider>
      </ErrorProvider>
    );
  };

  return {
    fakeLlm,
    server,
    transport,
    boot,
    apiDef,
    model,
    createProject,
    renderApp,
    resetBetweenTests,
    teardown,
  };
}

/** Fast RTL waitFor with 2ms polling so E2E tests do not stall on 50ms default ticks. */
export function waitForFast<T>(callback: () => T | Promise<T>, timeout = 5000): Promise<T> {
  return waitFor(callback, { interval: 2, timeout });
}
