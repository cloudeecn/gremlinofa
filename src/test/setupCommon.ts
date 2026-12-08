import { afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest';

// Capture pristine globals once when the worker boots so non-isolated runs
// (isolate: false) can always restore them between files — including when a
// test spies on a fake-timer-wrapped globalThis.setTimeout and Vitest's
// end-of-file restoreAllMocks() puts the uninstalled fake timer back.
const originalSetTimeout = globalThis.setTimeout;
const originalClearTimeout = globalThis.clearTimeout;
const originalSetInterval = globalThis.setInterval;
const originalClearInterval = globalThis.clearInterval;
const originalFetch = globalThis.fetch;

interface JsdomOriginals {
  elementGetBoundingClientRect: typeof Element.prototype.getBoundingClientRect;
  divGetBoundingClientRect: PropertyDescriptor | undefined;
  scrollTo: PropertyDescriptor | undefined;
  scrollIntoView: PropertyDescriptor | undefined;
  matchMedia: PropertyDescriptor | undefined;
  alert: PropertyDescriptor | undefined;
  intersectionObserver: PropertyDescriptor | undefined;
  resizeObserver: PropertyDescriptor | undefined;
  visibilityState: PropertyDescriptor | undefined;
}

let jsdomOriginals: JsdomOriginals | null = null;

// ============================================================================
// Surgical module mock cleanup for isolate: false workers
// ============================================================================

interface VitestEvaluatedModuleNode {
  id: string;
  url: string;
  file: string;
  importers: Set<string>;
  imports: Set<string>;
  evaluated: boolean;
  meta?: Record<string, unknown>;
  promise?: Promise<unknown>;
  exports?: unknown;
  map?: unknown;
  mockedExports?: unknown;
}

interface VitestEvaluatedModules {
  idToModuleMap: Map<string, VitestEvaluatedModuleNode>;
  urlToIdModuleMap: Map<string, VitestEvaluatedModuleNode>;
  fileToModulesMap: Map<string, Set<VitestEvaluatedModuleNode>>;
  getModuleById(id: string): VitestEvaluatedModuleNode | undefined;
  getModuleByUrl(url: string): VitestEvaluatedModuleNode | undefined;
  getModulesByFile(file: string): Set<VitestEvaluatedModuleNode> | undefined;
  invalidateModule(node: VitestEvaluatedModuleNode): void;
}

interface VitestMockEntry {
  raw: string;
  id: string;
  url: string;
  type?: string;
  redirect?: string;
}

interface VitestMockerRegistry {
  registryById: Map<string, VitestMockEntry>;
  registryByUrl: Map<string, VitestMockEntry>;
}

interface VitestModuleRunnerLike {
  directRequest?(
    url: string,
    mod: VitestEvaluatedModuleNode,
    callstack?: string[]
  ): Promise<unknown>;
}

interface VitestMockerLike {
  evaluatedModules: VitestEvaluatedModules;
  moduleRunner?: VitestModuleRunnerLike;
  registries: Map<string, VitestMockerRegistry>;
  getMockerRegistry(): VitestMockerRegistry;
  getMockPath(dep: string): string;
  reset(): void;
  mockPath(
    originalId: string,
    id: string,
    url: string,
    external: string | null,
    mockType: string,
    factory?: unknown
  ): void;
  unmockPath(id: string): void;
  constructor: { pendingIds?: unknown[] };
}

interface TrackedMock {
  raw: string;
  id: string;
  url: string;
  external: string | null;
}

const VITEST_INTERNAL_RE = /\/vitest\/dist\/|vitest-virtual-\w+\/dist|@vitest\/dist/;
const POSTFIX_RE = /[?#].*$/;
const trackedMocks = new Map<string, TrackedMock>();
const failedModules = new Set<VitestEvaluatedModuleNode>();
let mockerHookInstalled = false;

function getVitestMocker(): VitestMockerLike | undefined {
  return (globalThis as unknown as { __vitest_mocker__?: VitestMockerLike }).__vitest_mocker__;
}

function normalizeId(file: string): string {
  return file
    .replace(/\\/g, '/')
    .replace(/^\/@fs\//, '/')
    .replace(/^node:/, '')
    .replace(/^\/+/, '/')
    .replace(/^file:\/+/, '/');
}

function cleanUrl(url: string): string {
  return url.replace(POSTFIX_RE, '');
}

function collectMatchingNodes(
  evaluatedModules: VitestEvaluatedModules,
  entry: { id?: string; url?: string; raw?: string; external?: string | null },
  out: Set<VitestEvaluatedModuleNode>
): void {
  const addNode = (node: VitestEvaluatedModuleNode | undefined) => {
    if (node) out.add(node);
  };
  const addById = (id: string | undefined) => {
    if (!id) return;
    addNode(evaluatedModules.getModuleById(id));
    const norm = normalizeId(id);
    if (norm !== id) addNode(evaluatedModules.getModuleById(norm));
    const fileSet = evaluatedModules.getModulesByFile(cleanUrl(norm));
    if (fileSet) {
      for (const n of fileSet) out.add(n);
    }
  };
  const addByUrl = (url: string | undefined) => {
    if (!url) return;
    addNode(evaluatedModules.getModuleByUrl(url));
  };

  addById(entry.id);
  addByUrl(entry.url);
  addByUrl(entry.raw);
  if (entry.external) {
    addByUrl(entry.external);
    addById(entry.external);
  }
}

function collectReverseImporters(
  evaluatedModules: VitestEvaluatedModules,
  seeds: Iterable<VitestEvaluatedModuleNode>,
  exclude: Set<VitestEvaluatedModuleNode>
): Set<VitestEvaluatedModuleNode> {
  const result = new Set<VitestEvaluatedModuleNode>();
  const queue: VitestEvaluatedModuleNode[] = [];
  const visited = new Set<VitestEvaluatedModuleNode>();

  for (const seed of seeds) {
    visited.add(seed);
    queue.push(seed);
  }

  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    for (const importerId of current.importers) {
      const imp =
        evaluatedModules.getModuleById(importerId) ??
        evaluatedModules.getModuleById(normalizeId(importerId));
      if (!imp || visited.has(imp)) continue;
      visited.add(imp);
      if (!exclude.has(imp)) {
        result.add(imp);
      }
      queue.push(imp);
    }
  }

  return result;
}

/**
 * Soft-reset a mocked module and its reverse importers during mockPath / unmockPath.
 * Keeps `node.meta` intact so an in-flight `fetchModule` with `{ cached: true }`
 * never trips Vite's "mistakenly invalidated during fetch phase" assertion, while
 * forcing `cachedRequest` to re-evaluate affected importers with the new mock state.
 */
function softResetTargetAndImporters(
  evaluatedModules: VitestEvaluatedModules,
  entry: { id?: string; url?: string; raw?: string; external?: string | null }
): void {
  const seeds = new Set<VitestEvaluatedModuleNode>();
  collectMatchingNodes(evaluatedModules, entry, seeds);
  if (seeds.size === 0) return;

  const importers = collectReverseImporters(evaluatedModules, seeds, seeds);
  for (const node of seeds) {
    node.promise = undefined;
    node.exports = undefined;
    node.evaluated = false;
  }
  for (const node of importers) {
    if (VITEST_INTERNAL_RE.test(node.id)) continue;
    node.promise = undefined;
    node.exports = undefined;
    node.evaluated = false;
  }
}

/**
 * Install a worker-scoped hook on Vitest's mocker once per worker.
 *
 * When a test file registers a mock (via hoisted `vi.mock` or runtime `vi.doMock`)
 * on a shared worker where an earlier file already evaluated modules that import
 * the target, Vitest's default `mockPath` only invalidates `mock:<id>` and leaves
 * upstream importers bound to the real module. Soft-resetting the target's reverse
 * importer subtree here makes every mock work regardless of file execution order
 * (including `--sequence.shuffle.files`).
 */
function ensureSurgicalMockerHook(): void {
  if (mockerHookInstalled) return;
  const mocker = getVitestMocker();
  if (!mocker) return;
  mockerHookInstalled = true;

  const origMockPath = mocker.mockPath.bind(mocker);
  mocker.mockPath = function patchedMockPath(
    originalId: string,
    id: string,
    url: string,
    external: string | null,
    mockType: string,
    factory?: unknown
  ): void {
    trackedMocks.set(id, { raw: originalId, id, url, external });
    origMockPath(originalId, id, url, external, mockType, factory);
    softResetTargetAndImporters(mocker.evaluatedModules, {
      id,
      url,
      raw: originalId,
      external,
    });
  };

  const origUnmockPath = mocker.unmockPath.bind(mocker);
  mocker.unmockPath = function patchedUnmockPath(id: string): void {
    const registry = mocker.getMockerRegistry();
    const existing = registry.registryById.get(id);
    // Vitest's MockerRegistry.deleteById only deletes from registryById, leaving
    // stale entries in registryByUrl (which fetchModule checks via getDependencyMockByUrl).
    for (const [urlKey, entry] of registry.registryByUrl) {
      if (entry.id === id) {
        registry.registryByUrl.delete(urlKey);
      }
    }
    origUnmockPath(id);
    softResetTargetAndImporters(mocker.evaluatedModules, {
      id,
      url: existing?.url,
      raw: existing?.raw,
    });
  };

  const { moduleRunner } = mocker;
  if (moduleRunner && typeof moduleRunner.directRequest === 'function') {
    const origDirectRequest = moduleRunner.directRequest.bind(moduleRunner);
    moduleRunner.directRequest = function patchedDirectRequest(
      url: string,
      mod: VitestEvaluatedModuleNode,
      callstack?: string[]
    ): Promise<unknown> {
      const promise = origDirectRequest(url, mod, callstack);
      promise.then(
        () => {
          if (failedModules.size > 0 && mod.promise === promise) {
            failedModules.delete(mod);
          }
        },
        () => {
          failedModules.add(mod);
        }
      );
      return promise;
    };
  }
}

function detachFromDeps(
  evaluatedModules: VitestEvaluatedModules,
  node: VitestEvaluatedModuleNode
): void {
  for (const depId of node.imports) {
    const dep =
      evaluatedModules.getModuleById(depId) ?? evaluatedModules.getModuleById(normalizeId(depId));
    dep?.importers.delete(node.id);
  }
}

/**
 * Soft-reset any module whose top-level evaluation rejected (and its reverse
 * importers) so a cached rejected `mod.promise` from an earlier test file
 * never replays into a later file sharing the same `isolate: false` worker.
 */
function cleanupFailedModules(evaluatedModules: VitestEvaluatedModules): void {
  if (failedModules.size === 0) return;

  const failedImporters = collectReverseImporters(evaluatedModules, failedModules, failedModules);
  for (const node of [...failedModules, ...failedImporters]) {
    if (VITEST_INTERNAL_RE.test(node.id)) continue;
    detachFromDeps(evaluatedModules, node);
    node.promise = undefined;
    node.exports = undefined;
    node.evaluated = false;
    node.imports.clear();
    node.importers.clear();
  }
  failedModules.clear();
}

/**
 * Surgically clear every mock registered by the just-finished test file:
 *  1. Fully invalidates mocked target nodes (clearing `node.meta.mockedModule` so
 *     a later file with `vi.mock(sameModule)` never receives a stale manual mock)
 *     and their `mock:<id>` nodes (`mockedExports = undefined`).
 *  2. Soft-resets ONLY the reverse `importers` subtree of mocked modules so heavy
 *     untouched libraries (React, ReactDOM, RTL, marked, katex, etc.) stay hot.
 *  3. Clears Vitest's mocker registries and any unresolved `pendingIds`.
 */
function cleanupMockedModules(): void {
  const mocker = getVitestMocker();
  if (!mocker) return;

  const pending = mocker.constructor?.pendingIds;
  if (Array.isArray(pending) && pending.length > 0) {
    pending.length = 0;
  }

  const hasRegistries = mocker.registries.size > 0;
  if (trackedMocks.size === 0 && !hasRegistries) {
    cleanupFailedModules(mocker.evaluatedModules);
    return;
  }

  const { evaluatedModules } = mocker;
  const targetNodes = new Set<VitestEvaluatedModuleNode>();
  const mockNodes = new Set<VitestEvaluatedModuleNode>();

  const collectEntry = (entry: {
    id?: string;
    url?: string;
    raw?: string;
    external?: string | null;
  }) => {
    collectMatchingNodes(evaluatedModules, entry, targetNodes);
    if (entry.id) {
      const mockNode = evaluatedModules.getModuleById(mocker.getMockPath(entry.id));
      if (mockNode) mockNodes.add(mockNode);
      const norm = normalizeId(entry.id);
      if (norm !== entry.id) {
        const normMockNode = evaluatedModules.getModuleById(mocker.getMockPath(norm));
        if (normMockNode) mockNodes.add(normMockNode);
      }
    }
  };

  for (const entry of trackedMocks.values()) {
    collectEntry(entry);
  }
  for (const registry of mocker.registries.values()) {
    for (const entry of registry.registryById.values()) {
      collectEntry(entry);
    }
    for (const entry of registry.registryByUrl.values()) {
      collectEntry(entry);
    }
  }
  for (const [id, node] of evaluatedModules.idToModuleMap) {
    if (id.startsWith('mock:')) {
      mockNodes.add(node);
    } else if (node.meta && 'mockedModule' in node.meta) {
      targetNodes.add(node);
    }
  }

  const allSeeds = new Set<VitestEvaluatedModuleNode>([...targetNodes, ...mockNodes]);
  const importerNodes = collectReverseImporters(evaluatedModules, allSeeds, allSeeds);

  for (const mockNode of mockNodes) {
    evaluatedModules.invalidateModule(mockNode);
    mockNode.mockedExports = undefined;
    mockNode.importers.clear();
  }

  for (const targetNode of targetNodes) {
    detachFromDeps(evaluatedModules, targetNode);
    // Full invalidation clears `targetNode.meta` (removing stale `mockedModule`),
    // `exports`, `promise`, `evaluated`, `map`, and `imports`.
    evaluatedModules.invalidateModule(targetNode);
    targetNode.importers.clear();
  }

  for (const importerNode of importerNodes) {
    if (VITEST_INTERNAL_RE.test(importerNode.id)) continue;
    detachFromDeps(evaluatedModules, importerNode);
    if (importerNode.meta && 'mockedModule' in importerNode.meta) {
      evaluatedModules.invalidateModule(importerNode);
    } else {
      // Soft-reset: keep `meta` (transformed code) and `map` warm so the next
      // file re-evaluates in-memory without a Vite RPC roundtrip.
      importerNode.promise = undefined;
      importerNode.exports = undefined;
      importerNode.evaluated = false;
      importerNode.imports.clear();
    }
    importerNode.importers.clear();
  }

  mocker.reset();
  trackedMocks.clear();
  cleanupFailedModules(evaluatedModules);
}

// ============================================================================
// Lazy fake-indexeddb globals (zero cost for non-IDB workers)
// ============================================================================

interface FakeIndexedDBModule {
  indexedDB: IDBFactory;
  IDBCursor: unknown;
  IDBCursorWithValue: unknown;
  IDBDatabase: unknown;
  IDBFactory: new () => IDBFactory;
  IDBIndex: unknown;
  IDBKeyRange: typeof IDBKeyRange;
  IDBObjectStore: unknown;
  IDBOpenDBRequest: unknown;
  IDBRecord: unknown;
  IDBRequest: unknown;
  IDBTransaction: unknown;
  IDBVersionChangeEvent: unknown;
}

const IDB_GLOBAL_KEYS = [
  'indexedDB',
  'IDBCursor',
  'IDBCursorWithValue',
  'IDBDatabase',
  'IDBFactory',
  'IDBIndex',
  'IDBKeyRange',
  'IDBObjectStore',
  'IDBOpenDBRequest',
  'IDBRecord',
  'IDBRequest',
  'IDBTransaction',
  'IDBVersionChangeEvent',
] as const;

type IdbGlobalKey = (typeof IDB_GLOBAL_KEYS)[number];

let loadedIdb: FakeIndexedDBModule | null = null;
let idbTouched = false;
let idbLazyInstalled = false;

interface NodeBuiltinProcess {
  getBuiltinModule?: (id: string) => Record<string, unknown> | null;
}

function installFakeIndexedDBGlobals(mod: FakeIndexedDBModule): void {
  const freshFactory = new mod.IDBFactory();
  for (const key of IDB_GLOBAL_KEYS) {
    Object.defineProperty(globalThis, key, {
      value: key === 'indexedDB' ? freshFactory : mod[key],
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }
}

function loadFakeIndexedDB(): FakeIndexedDBModule {
  if (!loadedIdb) {
    const nodeProcess = (globalThis as unknown as { process?: NodeBuiltinProcess }).process;
    const modBuiltin = nodeProcess?.getBuiltinModule?.('node:module') as
      | {
          createRequire?: (
            url: string
          ) => ((specifier: string) => unknown) & { resolve: (id: string) => string };
        }
      | undefined;
    const urlBuiltin = nodeProcess?.getBuiltinModule?.('node:url') as
      { fileURLToPath?: (url: string) => string } | undefined;
    const createRequire = modBuiltin?.createRequire;
    if (!createRequire) {
      throw new Error('Cannot lazily load fake-indexeddb without Node createRequire');
    }
    const req = createRequire(import.meta.url);
    // Load the ESM entry via Node 22 require(esm) so globalThis.IDBKeyRange and
    // IDBFactory share exact class identity with tests that `import 'fake-indexeddb'`.
    const importMetaResolve = (import.meta as unknown as { resolve?: (id: string) => string })
      .resolve;
    let entry: string;
    if (importMetaResolve && urlBuiltin?.fileURLToPath) {
      entry = urlBuiltin.fileURLToPath(importMetaResolve('fake-indexeddb'));
    } else {
      entry = req.resolve('fake-indexeddb').replace(/[/\\]build[/\\]cjs[/\\]/, '/build/esm/');
    }
    loadedIdb = req(entry) as FakeIndexedDBModule;
  }

  idbTouched = true;
  installFakeIndexedDBGlobals(loadedIdb);
  return loadedIdb;
}

function ensureLazyIndexedDB(): void {
  if (idbLazyInstalled) return;
  idbLazyInstalled = true;

  for (const key of IDB_GLOBAL_KEYS) {
    // Respect environments that already provide real/explicit values.
    if (Object.prototype.hasOwnProperty.call(globalThis, key)) continue;
    Object.defineProperty(globalThis, key, {
      enumerable: false,
      configurable: true,
      get(): unknown {
        loadFakeIndexedDB();
        return (globalThis as unknown as Record<IdbGlobalKey, unknown>)[key];
      },
      set(val: unknown): void {
        loadFakeIndexedDB();
        Object.defineProperty(globalThis, key, {
          value: val,
          enumerable: false,
          configurable: true,
          writable: true,
        });
      },
    });
  }
}

function resetIndexedDBIfTouched(): void {
  if (!idbTouched || !loadedIdb) return;
  installFakeIndexedDBGlobals(loadedIdb);
}

// ============================================================================
// Common localStorage / navigator.storage mocks and timer/fetch restoration
// ============================================================================

const localStorageMock = (() => {
  let store: Record<string, string> = {};

  return {
    getItem: (key: string) => store[key] || null,
    setItem: (key: string, value: string) => {
      store[key] = value.toString();
    },
    removeItem: (key: string) => {
      delete store[key];
    },
    clear: () => {
      store = {};
    },
    get length() {
      return Object.keys(store).length;
    },
    key: (index: number) => {
      const keys = Object.keys(store);
      return keys[index] || null;
    },
  };
})();

const storageMock = {
  persisted: () => Promise.resolve(true),
  persist: () => Promise.resolve(true),
  estimate: () => Promise.resolve({ usage: 0, quota: 1024 * 1024 * 1024 }),
};

let globalsInstalled = false;

function ensureStorageMocks(): void {
  if (globalsInstalled) return;
  globalsInstalled = true;

  Object.defineProperty(globalThis, 'localStorage', {
    value: localStorageMock,
    writable: true,
    configurable: true,
  });

  if (typeof globalThis.navigator === 'undefined') {
    Object.defineProperty(globalThis, 'navigator', {
      value: {},
      writable: true,
      configurable: true,
    });
  }

  Object.defineProperty(globalThis.navigator, 'storage', {
    value: storageMock,
    writable: true,
    configurable: true,
  });
}

function restoreTimers(): void {
  vi.useRealTimers();
  globalThis.setTimeout = originalSetTimeout;
  globalThis.clearTimeout = originalClearTimeout;
  globalThis.setInterval = originalSetInterval;
  globalThis.clearInterval = originalClearInterval;
}

function restoreOwnDescriptor(
  target: object,
  key: PropertyKey,
  original: PropertyDescriptor | undefined
): void {
  const current = Object.getOwnPropertyDescriptor(target, key);
  if (current && !current.configurable) return;
  if (original) {
    Object.defineProperty(target, key, original);
  } else {
    delete (target as Record<PropertyKey, unknown>)[key];
  }
}

/**
 * Register per-file and per-test hooks directly on the current test file's
 * root suite. Called from each setupFiles entry point so hooks re-register
 * for every file even when isolate: false caches imported modules.
 */
export function registerCommonTestSetup(): void {
  ensureSurgicalMockerHook();
  // Safety sweep in case a previous file threw during collection before afterAll ran.
  cleanupMockedModules();
  ensureStorageMocks();
  ensureLazyIndexedDB();

  // Only restore timers in beforeAll (not fetch): some test files assign
  // global.fetch at module top-level before beforeAll runs, and afterAll of
  // the previous file has already restored globalThis.fetch.
  beforeAll(() => {
    restoreTimers();
    localStorageMock.clear();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    localStorageMock.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    restoreTimers();
    globalThis.fetch = originalFetch;
    resetIndexedDBIfTouched();
    cleanupMockedModules();
  });
}

/**
 * Snapshot pristine jsdom prototypes/globals once per worker and restore them
 * after each file so shared jsdom workers never leak DOM monkey-patches.
 */
export function registerJsdomGlobalReset(): void {
  if (!jsdomOriginals) {
    jsdomOriginals = {
      elementGetBoundingClientRect: Element.prototype.getBoundingClientRect,
      divGetBoundingClientRect: Object.getOwnPropertyDescriptor(
        HTMLDivElement.prototype,
        'getBoundingClientRect'
      ),
      scrollTo: Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTo'),
      scrollIntoView: Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView'),
      matchMedia: Object.getOwnPropertyDescriptor(window, 'matchMedia'),
      alert: Object.getOwnPropertyDescriptor(window, 'alert'),
      intersectionObserver: Object.getOwnPropertyDescriptor(globalThis, 'IntersectionObserver'),
      resizeObserver: Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver'),
      visibilityState: Object.getOwnPropertyDescriptor(document, 'visibilityState'),
    };
  }

  const snapshot = jsdomOriginals;
  afterAll(() => {
    Element.prototype.getBoundingClientRect = snapshot.elementGetBoundingClientRect;
    restoreOwnDescriptor(
      HTMLDivElement.prototype,
      'getBoundingClientRect',
      snapshot.divGetBoundingClientRect
    );
    restoreOwnDescriptor(Element.prototype, 'scrollTo', snapshot.scrollTo);
    restoreOwnDescriptor(Element.prototype, 'scrollIntoView', snapshot.scrollIntoView);
    restoreOwnDescriptor(window, 'matchMedia', snapshot.matchMedia);
    restoreOwnDescriptor(window, 'alert', snapshot.alert);
    restoreOwnDescriptor(globalThis, 'IntersectionObserver', snapshot.intersectionObserver);
    restoreOwnDescriptor(globalThis, 'ResizeObserver', snapshot.resizeObserver);
    restoreOwnDescriptor(document, 'visibilityState', snapshot.visibilityState);
    restoreOwnDescriptor(globalThis.navigator, 'clipboard', undefined);
  });
}
