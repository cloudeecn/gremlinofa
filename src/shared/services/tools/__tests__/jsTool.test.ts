import { describe, it, expect, vi } from 'vitest';
import { jsTool } from '../jsTool';
import {
  JAIL_CLONE_RULE,
  JAIL_DENIED_COMMANDS,
  JAIL_DENIED_SYSCALLS,
  JAIL_DENYLIST_CAVEAT,
  JAIL_RLIMIT_SYSCALLS,
  JAIL_SIGNAL_SYSCALLS,
} from '../../../protocol/jsJailPolicy';
import type {
  BooleanToolOption,
  SelectToolOption,
  ToolContext,
  ToolOptions,
  ToolResult,
} from '../../../protocol/types';
import {
  jsRunScope,
  type JsEngineRuntime,
  type JsEngineSupportMap,
  type JsHostAccess,
  type JsLayerId,
  type JsRunRequest,
  type JsRunResult,
} from '../jsvm/jsEngine';
import { LocalVfsAdapter } from '../../vfs/localVfsAdapter';
import { createVfsService, type VfsService } from '../../vfs/vfsService';
import type { UnifiedStorage } from '../../storage/unifiedStorage';
import type { EncryptionCore } from '../../encryption/encryptionCore';
import { buildStubVfsDeps } from '../../vfs/__tests__/_vfsTestHelpers';
import { stubBackendDeps } from './testStubs';

const PROJECT_ID = 'proj_js_tool';

function createService(): VfsService {
  const { stubStorage, stubEncryption } = buildStubVfsDeps();
  return createVfsService(
    stubStorage as unknown as UnifiedStorage,
    stubEncryption as unknown as EncryptionCore
  );
}

async function runJs(
  code: string,
  toolOptions: ToolOptions,
  service = createService(),
  namespace?: string,
  contextOverrides: Partial<ToolContext> = {}
): Promise<ToolResult> {
  const vfsAdapter = new LocalVfsAdapter(service, PROJECT_ID, namespace);
  const context: ToolContext = {
    projectId: PROJECT_ID,
    namespace,
    vfsAdapter,
    createVfsAdapter: ns => new LocalVfsAdapter(service, PROJECT_ID, ns),
    signal: new AbortController().signal,
    ...stubBackendDeps,
    ...contextOverrides,
  };
  const gen = jsTool.execute({ code }, toolOptions, context);
  if (gen instanceof Promise) return gen;
  let step = await gen.next();
  while (!step.done) step = await gen.next();
  return step.value;
}

describe('jsTool memoriesWritable option', () => {
  it('is defined and off by default', () => {
    const opt = jsTool.optionDefinitions?.find(o => o.id === 'memoriesWritable') as
      BooleanToolOption | undefined;
    expect(opt?.type).toBe('boolean');
    expect(opt?.default).toBe(false);
  });

  it('refuses /memories writes without the option', async () => {
    const result = await runJs(
      `try { await fs.writeFile('/memories/a.md', 'x'); return 'written'; } catch (e) { return e.message; }`,
      {}
    );
    expect(result.content).toContain('EROFS');
  });

  it('writes /memories with the option', async () => {
    const result = await runJs(
      `await fs.writeFile('/memories/a.md', 'hello'); return await fs.readFile('/memories/a.md', 'utf-8');`,
      { memoriesWritable: true }
    );
    expect(result.isError).toBeFalsy();
    expect(result.content).toBe('hello');
  });

  it('forwards the namespace so stat reports /share as readonly for minions', async () => {
    const service = createService();
    await new LocalVfsAdapter(service, PROJECT_ID).writeFile('/share/seed.txt', 's');

    const result = await runJs(
      `return String((await fs.stat('/share/seed.txt')).readonly);`,
      {},
      service,
      '/minions/coder'
    );
    expect(result.content).toBe('true');
  });

  it('describes /memories per the option', () => {
    const resolveDescription = jsTool.description as (options: ToolOptions) => string;
    expect(resolveDescription({})).toContain('Note: /memories is read-only.');
    const writable = resolveDescription({ memoriesWritable: true });
    expect(writable).toContain('/memories is writable');
    expect(writable).not.toContain('/memories is read-only');
  });
});

// Captured from the QuickJS-only tool before the engine option existed. The
// description must stay byte-identical whenever QuickJS runs, so the prompt
// cache of existing projects survives the upgrade.
describe('jsTool QuickJS description', () => {
  const resolveDescription = jsTool.description as (options: ToolOptions) => string;

  it('matches the pre-engine text with /memories read-only', () => {
    expect(resolveDescription({})).toMatchInlineSnapshot(`
      "
      Execute JavaScript in a QuickJS sandbox (ES2023). Code runs inside an async function body, so use \`return\` to output values and \`await\` is supported at top level.
        - Usage: calculations, data transformation, string/JSON processing, algorithm implementation, file operations.
        - Available APIs: ES2023 core, setTimeout (honors the real delay — use it to sleep), TextEncoder/TextDecoder, atob/btoa, console, Promise/async-await, halt.
        - fs API (async only, use with await): fs.readFile, fs.writeFile, fs.appendFile, fs.exists, fs.mkdir, fs.readdir, fs.unlink, fs.rmdir, fs.rm, fs.rename, fs.stat.
          - readFile(path) returns ArrayBuffer (binary), readFile(path, 'utf-8') returns string.
          - writeFile(path, data) accepts string or ArrayBuffer for binary files.
          - appendFile(path, text) appends a string in one call — cheaper and race-free compared with read + writeFile.
          - writeFile, appendFile and mkdir create missing parent directories. mkdir(path, {recursive: true}) also succeeds if the directory exists.
          - rm(pathOrPaths, {recursive, force}) deletes a path or an array of paths in one call (much faster than looping unlink). Directories need recursive: true; force ignores missing paths. If some fail, the rest are still deleted and the error lists the failures.
          - stat() returns {isFile, isDirectory, size, readonly, mtime, isBinary, mime}.
          - Example: \`const data = await fs.readFile('/data.json', 'utf-8'); return JSON.parse(data);\`
          - Note: /memories is read-only.
        - halt(message): Immediately stops execution and outputs message at ERROR level.
        - Limitations: No fetch or DOM. setInterval fires once only (but honors its delay). Total run time is capped at 300s, so a long setTimeout can hit that cap. No ES modules.
        - Each call runs in a fresh context. Variables do NOT persist between calls. To persist data, use the fs API to write to files.
        - If /share/lib exists, its .js files are pre-loaded first (shared across namespaces). Then /lib scripts are loaded (per-project).
        - Output example: \`return 1 + 1\` → 2"
    `);
  });

  it('matches the pre-engine text with /memories writable', () => {
    expect(resolveDescription({ memoriesWritable: true })).toMatchInlineSnapshot(`
      "
      Execute JavaScript in a QuickJS sandbox (ES2023). Code runs inside an async function body, so use \`return\` to output values and \`await\` is supported at top level.
        - Usage: calculations, data transformation, string/JSON processing, algorithm implementation, file operations.
        - Available APIs: ES2023 core, setTimeout (honors the real delay — use it to sleep), TextEncoder/TextDecoder, atob/btoa, console, Promise/async-await, halt.
        - fs API (async only, use with await): fs.readFile, fs.writeFile, fs.appendFile, fs.exists, fs.mkdir, fs.readdir, fs.unlink, fs.rmdir, fs.rm, fs.rename, fs.stat.
          - readFile(path) returns ArrayBuffer (binary), readFile(path, 'utf-8') returns string.
          - writeFile(path, data) accepts string or ArrayBuffer for binary files.
          - appendFile(path, text) appends a string in one call — cheaper and race-free compared with read + writeFile.
          - writeFile, appendFile and mkdir create missing parent directories. mkdir(path, {recursive: true}) also succeeds if the directory exists.
          - rm(pathOrPaths, {recursive, force}) deletes a path or an array of paths in one call (much faster than looping unlink). Directories need recursive: true; force ignores missing paths. If some fail, the rest are still deleted and the error lists the failures.
          - stat() returns {isFile, isDirectory, size, readonly, mtime, isBinary, mime}.
          - Example: \`const data = await fs.readFile('/data.json', 'utf-8'); return JSON.parse(data);\`
          - Note: /memories is writable (shared with the memory tool).
        - halt(message): Immediately stops execution and outputs message at ERROR level.
        - Limitations: No fetch or DOM. setInterval fires once only (but honors its delay). Total run time is capped at 300s, so a long setTimeout can hit that cap. No ES modules.
        - Each call runs in a fresh context. Variables do NOT persist between calls. To persist data, use the fs API to write to files.
        - If /share/lib exists, its .js files are pre-loaded first (shared across namespaces). Then /lib scripts are loaded (per-project).
        - Output example: \`return 1 + 1\` → 2"
    `);
  });
});

describe('jsTool engine option', () => {
  const engineOption = () =>
    jsTool.optionDefinitions?.find(o => o.id === 'engine') as SelectToolOption | undefined;

  it('is a select defaulting to QuickJS, with a capability and notice per V8 mode', () => {
    const opt = engineOption();
    expect(opt?.type).toBe('select');
    expect(opt?.label).toBe('Engine');
    expect(opt?.default).toBe('quickjs');
    expect(
      opt?.choices.map(c => [c.value, c.label, c.capability ?? null, c.notice?.tone ?? null])
    ).toEqual([
      ['quickjs', 'QuickJS', null, null],
      ['v8-jail', 'V8, sandboxed', 'jsEngine:v8-jail', 'warning'],
      ['v8-isolate', 'V8, isolate only', 'jsEngine:v8-isolate', 'caution'],
      ['v8-unsandboxed', 'V8, no sandbox', 'jsEngine:v8-unsandboxed', 'danger'],
    ]);
    for (const choice of opt!.choices.slice(1)) {
      expect(choice.notice?.title).toBeTruthy();
      expect(choice.notice?.body).toBeTruthy();
    }
  });

  it('has a tool subtitle that fits every engine, since it shows right above the choices', () => {
    // QuickJS runs on the server in server mode, and one V8 choice has no sandbox.
    expect(jsTool.displaySubtitle).not.toMatch(/browser|secure/i);
    expect(jsTool.displaySubtitle).toMatch(/QuickJS/);
    expect(jsTool.displaySubtitle).toMatch(/V8/);
  });

  it("lists the jail's seccomp policy by name and ends with the denylist caveat", () => {
    const body = engineOption()?.choices.find(c => c.value === 'v8-jail')?.notice?.body ?? '';
    for (const rule of [
      ...JAIL_DENIED_SYSCALLS,
      ...JAIL_SIGNAL_SYSCALLS,
      ...JAIL_RLIMIT_SYSCALLS,
    ]) {
      expect(body).toMatch(new RegExp(`\\b${rule.name}\\b`));
    }
    for (const rule of JAIL_DENIED_COMMANDS) {
      for (const command of rule.commands) expect(body).toContain(command);
    }
    expect(body).toContain(`Seccomp denies ${JAIL_DENIED_SYSCALLS.map(r => r.name).join(', ')}.`);
    expect(body).toContain(JAIL_CLONE_RULE);
    expect(body.endsWith(JAIL_DENYLIST_CAVEAT)).toBe(true);
  });

  it('describes V8 by changing only the engine line', () => {
    const resolveDescription = jsTool.description as (options: ToolOptions) => string;
    const quickjs = resolveDescription({ memoriesWritable: true });
    const v8 = resolveDescription({
      engine: 'v8-isolate',
      engineAccepted: 'v8-isolate|isolate',
      memoriesWritable: true,
    });
    expect(v8).toBe(
      quickjs
        .replace('QuickJS sandbox (ES2023)', 'V8 sandbox (ES2024)')
        .replace('ES2023 core', 'ES2024 core')
    );
    expect(v8).not.toBe(quickjs);
    // A record without layers still means V8: the call fails rather than run QuickJS
    expect(resolveDescription({ engine: 'v8-jail' })).toContain('V8 sandbox (ES2024)');
  });

  it('describes QuickJS for an unsupported record, which runs QuickJS', () => {
    const resolveDescription = jsTool.description as (options: ToolOptions) => string;
    expect(resolveDescription({ engine: 'v8-jail', engineAccepted: 'v8-jail|unsupported' })).toBe(
      resolveDescription({})
    );
    expect(resolveDescription({ engine: 'quickjs', engineAccepted: 'v8-jail|isolate' })).toBe(
      resolveDescription({})
    );
  });
});

describe('jsTool per-call engine check', () => {
  const REVIEW_ENDING =
    "Ask the user to review the javascript tool's engine in project settings: accept the current layers or pick another engine.";

  const JAIL_OPTIONS: ToolOptions = {
    engine: 'v8-jail',
    engineAccepted: 'v8-jail|isolate,landlock-fs,seccomp',
  };

  function fakeSupport(): JsEngineSupportMap {
    return {
      'v8-jail': {
        supported: true,
        layers: [
          { id: 'isolate', on: true },
          { id: 'namespaces', on: false, reason: 'unshare: Operation not permitted.' },
          { id: 'landlock-fs', on: false, reason: 'Landlock is off at boot' },
          { id: 'seccomp', on: true },
        ],
      },
      'v8-isolate': { supported: true, layers: [{ id: 'isolate', on: true }] },
      'v8-unsandboxed': { supported: true, layers: [] },
    };
  }

  interface FakeRuntimeOptions {
    /** Layers the leased host reports */
    layers?: JsLayerId[];
    acquireHost?: () => Promise<JsHostAccess>;
    run?: (req: JsRunRequest) => Promise<JsRunResult>;
    getSupport?: () => Promise<JsEngineSupportMap>;
  }

  function fakeRuntime(options: FakeRuntimeOptions = {}) {
    const run = vi.fn(
      options.run ??
        (async (): Promise<JsRunResult> => ({
          value: 42,
          consoleOutput: [{ level: 'LOG', message: 'hi' }],
          libraryConsoleOutput: [],
          isError: false,
        }))
    );
    const release = vi.fn();
    const acquireHost = vi.fn(
      options.acquireHost ??
        (async (): Promise<JsHostAccess> => ({
          ok: true,
          lease: {
            layers: options.layers ?? ['isolate', 'landlock-fs', 'seccomp', 'cgroup'],
            run,
            release,
          },
        }))
    );
    const getSupport = vi.fn(options.getSupport ?? (async () => fakeSupport()));
    const runtime: JsEngineRuntime = { getSupport, acquireHost, dispose: vi.fn() };
    return { runtime, acquireHost, run, release, getSupport };
  }

  it('runs QuickJS for an unsupported record without touching the runtime', async () => {
    const fake = fakeRuntime();
    const result = await runJs(
      'return 1 + 1',
      { engine: 'v8-isolate', engineAccepted: 'v8-isolate|unsupported' },
      undefined,
      undefined,
      { jsEngines: fake.runtime }
    );
    expect(result).toEqual({ content: '2' });
    expect(fake.acquireHost).not.toHaveBeenCalled();
  });

  it('fails with the server-mode-only text without a runtime', async () => {
    const result = await runJs('return 1', JAIL_OPTIONS);
    expect(result).toEqual({
      content:
        "JavaScript not run: v8-jail runs only in server mode, since the browser has no Node to host it. Ask the user to run the GremlinOFA server, or to pick QuickJS as the javascript tool's engine in project settings.",
      isError: true,
    });
  });

  it.each([
    ['a missing record', { engine: 'v8-jail' }],
    ['a malformed record', { engine: 'v8-jail', engineAccepted: 'v8-jail|nope' }],
    ['a record for another mode', { engine: 'v8-jail', engineAccepted: 'v8-isolate|isolate' }],
    [
      'an unsupported record for another mode',
      { engine: 'v8-jail', engineAccepted: 'v8-isolate|unsupported' },
    ],
  ])('asks for a review on %s', async (_label, toolOptions) => {
    const fake = fakeRuntime();
    const result = await runJs('return 1', toolOptions, undefined, undefined, {
      jsEngines: fake.runtime,
    });
    expect(result).toEqual({
      content: `JavaScript not run: this project's engine is set to v8-jail, but its sandbox layers were never accepted in project settings (an import or an older client can set the engine without them). ${REVIEW_ENDING}`,
      isError: true,
    });
    expect(fake.acquireHost).not.toHaveBeenCalled();
  });

  it('fails when the mode is unavailable now', async () => {
    const fake = fakeRuntime({
      acquireHost: async () => ({ ok: false, reason: 'koffi failed to load.' }),
    });
    const result = await runJs('return 1', JAIL_OPTIONS, undefined, undefined, {
      jsEngines: fake.runtime,
    });
    expect(result).toEqual({
      content: `JavaScript not run: v8-jail isn't available on this server (koffi failed to load). ${REVIEW_ENDING}`,
      isError: true,
    });
    expect(fake.run).not.toHaveBeenCalled();
  });

  it('treats a failing host lease as the mode being unavailable', async () => {
    const fake = fakeRuntime({
      acquireHost: async () => {
        throw new Error('engine host exited');
      },
    });
    const result = await runJs('return 1', JAIL_OPTIONS, undefined, undefined, {
      jsEngines: fake.runtime,
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("v8-jail isn't available on this server (engine host exited)");
    expect(fake.run).not.toHaveBeenCalled();
  });

  it('fails when an accepted layer is gone from the leased host, with the probe reasons', async () => {
    const fake = fakeRuntime({ layers: ['isolate'] });
    const result = await runJs('return 1', JAIL_OPTIONS, undefined, undefined, {
      jsEngines: fake.runtime,
    });
    expect(result).toEqual({
      content: `JavaScript not run: the V8 sandbox on this server is weaker than when this project's engine was set up. Set up with: V8 isolate, Landlock files, Seccomp. Missing now: Landlock files (Landlock is off at boot), Seccomp. ${REVIEW_ENDING}`,
      isError: true,
    });
    expect(fake.run).not.toHaveBeenCalled();
    expect(fake.release).toHaveBeenCalledTimes(1);
  });

  it('still fails, without reasons, when the probe cannot be read', async () => {
    const fake = fakeRuntime({
      layers: [],
      getSupport: async () => {
        throw new Error('probe crashed');
      },
    });
    const result = await runJs('return 1', JAIL_OPTIONS, undefined, undefined, {
      jsEngines: fake.runtime,
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Missing now: V8 isolate, Landlock files, Seccomp.');
    expect(fake.release).toHaveBeenCalledTimes(1);
  });

  it('runs on the leased host when the accepted layers are a subset of its layers', async () => {
    const service = createService();
    const seed = new LocalVfsAdapter(service, PROJECT_ID);
    await seed.writeFile('/lib/b.js', 'var b = 1;');
    await seed.writeFile('/share/lib/s.js', 'var s = 1;');
    const fake = fakeRuntime();
    const signal = new AbortController().signal;

    const result = await runJs(
      'return 42',
      { ...JAIL_OPTIONS, loadLib: true, loadShareLib: true },
      service,
      undefined,
      { jsEngines: fake.runtime, signal }
    );

    expect(result).toEqual({ content: '=== Console output ===\n[LOG] hi\n=== Result ===\n42' });
    expect(fake.acquireHost).toHaveBeenCalledWith(
      'v8-jail',
      jsRunScope({ projectId: PROJECT_ID, memoriesWritable: false })
    );
    expect(fake.getSupport).not.toHaveBeenCalled();
    const [request] = fake.run.mock.calls[0];
    expect(request.code).toBe('(async () => {"use strict"; return 42 })()');
    expect(request.libs).toEqual([
      { dir: '/share/lib', name: 's.js', code: 'var s = 1;' },
      { dir: '/lib', name: 'b.js', code: 'var b = 1;' },
    ]);
    expect(request.signal).toBe(signal);
    expect(fake.release).toHaveBeenCalledTimes(1);
  });

  it('gives runs with different fs bindings different scopes', () => {
    const scopes = new Set([
      jsRunScope({ projectId: 'p1', memoriesWritable: false }),
      jsRunScope({ projectId: 'p2', memoriesWritable: false }),
      jsRunScope({ projectId: 'p1', namespace: '/minions/a', memoriesWritable: false }),
      jsRunScope({ projectId: 'p1', memoriesWritable: true }),
    ]);
    expect(scopes.size).toBe(4);
    expect(jsRunScope({ projectId: 'p1', memoriesWritable: false })).toBe(
      jsRunScope({ projectId: 'p1', namespace: undefined, memoriesWritable: false })
    );
  });

  it('loads no libraries when both options are off', async () => {
    const service = createService();
    await new LocalVfsAdapter(service, PROJECT_ID).writeFile('/lib/b.js', 'var b = 1;');
    const fake = fakeRuntime();
    await runJs('return 1', JAIL_OPTIONS, service, undefined, { jsEngines: fake.runtime });
    const [request] = fake.run.mock.calls[0];
    expect(request.libs).toEqual([]);
  });

  it('binds fs and the host scope to the caller namespace and the memoriesWritable option', async () => {
    const service = createService();
    await new LocalVfsAdapter(service, PROJECT_ID).writeFile('/share/seed.txt', 's');
    const fake = fakeRuntime();

    await runJs('return 1', JAIL_OPTIONS, service, '/minions/coder', { jsEngines: fake.runtime });
    expect(fake.acquireHost).toHaveBeenLastCalledWith(
      'v8-jail',
      jsRunScope({ projectId: PROJECT_ID, namespace: '/minions/coder', memoriesWritable: false })
    );
    const [readonlyRequest] = fake.run.mock.calls[0];
    expect(await readonlyRequest.fs('writeFile', ['/memories/a.md', 'x'])).toEqual({
      ok: false,
      error: "EROFS: read-only file system, write '/memories/a.md'",
    });
    expect(await readonlyRequest.fs('stat', ['/share/seed.txt'])).toMatchObject({
      ok: true,
      value: { readonly: true },
    });

    await runJs('return 1', { ...JAIL_OPTIONS, memoriesWritable: true }, service, undefined, {
      jsEngines: fake.runtime,
    });
    expect(fake.acquireHost).toHaveBeenLastCalledWith(
      'v8-jail',
      jsRunScope({ projectId: PROJECT_ID, memoriesWritable: true })
    );
    const [writableRequest] = fake.run.mock.calls[1];
    expect(await writableRequest.fs('writeFile', ['/memories/a.md', 'x'])).toEqual({
      ok: true,
      value: undefined,
    });
  });

  it('formats an engine error and library output like QuickJS does', async () => {
    const fake = fakeRuntime({
      run: async () => ({
        value: 'TypeError: nope\n    at <anonymous> (eval.js:1:1)',
        consoleOutput: [],
        libraryConsoleOutput: [
          { message: '=== Output of library a.js ===' },
          { level: 'LOG' as const, message: 'loaded' },
        ],
        isError: true,
      }),
    });
    const result = await runJs('throw 1', JAIL_OPTIONS, undefined, undefined, {
      jsEngines: fake.runtime,
    });
    expect(result).toEqual({
      content:
        '=== Output of library a.js ===\n[LOG] loaded\n=== Result ===\nTypeError: nope\n    at <anonymous> (eval.js:1:1)',
      isError: true,
    });
  });

  it('reports a failed run as an error result and still releases the host', async () => {
    const fake = fakeRuntime({
      run: async () => {
        throw new Error('engine host crashed');
      },
    });
    const result = await runJs('return 1', JAIL_OPTIONS, undefined, undefined, {
      jsEngines: fake.runtime,
    });
    expect(result).toEqual({ content: 'Error: engine host crashed', isError: true });
    expect(fake.release).toHaveBeenCalledTimes(1);
  });
});
