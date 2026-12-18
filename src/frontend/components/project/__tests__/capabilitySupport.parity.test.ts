// @vitest-environment node
/**
 * The settings form and the server must agree on what a stored engine record
 * means: the review the form shows has to predict what the javascript tool
 * does with the same record. Each case runs one record through both.
 */
import { describe, it, expect, vi } from 'vitest';
import { jsTool } from '../../../../shared/services/tools/jsTool';
import {
  JS_ENGINE_ACCEPTED_OPTION_ID,
  JS_ENGINE_OPTION_ID,
  jsEngineCapability,
  serverModeOnlySupport,
  type JsEngineRuntime,
  type JsEngineSupportMap,
  type JsHostAccess,
  type V8EngineMode,
} from '../../../../shared/services/tools/jsvm/jsEngine';
import type { SelectChoice, ToolContext, ToolResult } from '../../../../shared/protocol/types';
import { LocalVfsAdapter } from '../../../../shared/services/vfs/localVfsAdapter';
import { createVfsService } from '../../../../shared/services/vfs/vfsService';
import type { UnifiedStorage } from '../../../../shared/services/storage/unifiedStorage';
import type { EncryptionCore } from '../../../../shared/services/encryption/encryptionCore';
import { buildStubVfsDeps } from '../../../../shared/services/vfs/__tests__/_vfsTestHelpers';
import { stubBackendDeps } from '../../../../shared/services/tools/__tests__/testStubs';
import {
  loadCapabilitySupport,
  recordFor,
  reviewRecord,
  type CapabilityReview,
  type CapabilitySupportMap,
} from '../capabilitySupport';

const { getJsEngineSupport } = vi.hoisted(() => ({ getJsEngineSupport: vi.fn() }));
vi.mock('../../../client', () => ({ gremlinClient: { getJsEngineSupport } }));

const PROJECT_ID = 'proj_parity';

/** Server mode: the jail with two layers off, the isolate, and no unsandboxed host. */
const SERVER_SUPPORT: JsEngineSupportMap = {
  'v8-jail': {
    supported: true,
    layers: [
      { id: 'isolate', on: true },
      { id: 'namespaces', on: false, reason: 'unshare: Operation not permitted.' },
      { id: 'landlock-fs', on: true },
      { id: 'seccomp', on: true },
      { id: 'cgroup', on: false, reason: 'No delegated cgroup.' },
    ],
  },
  'v8-isolate': { supported: true, layers: [{ id: 'isolate', on: true }] },
  'v8-unsandboxed': { supported: false, reason: 'The host did not start.', layers: [] },
};

function choiceOf(mode: V8EngineMode): SelectChoice {
  return { value: mode, label: mode, capability: jsEngineCapability(mode) };
}

/** A runtime whose hosts carry exactly the layers the probe reports on. */
function runtimeFor(support: JsEngineSupportMap) {
  const run = vi.fn(async () => ({
    value: 'ran on V8',
    consoleOutput: [],
    libraryConsoleOutput: [],
    isError: false,
  }));
  const acquireHost = vi.fn(async (mode: V8EngineMode): Promise<JsHostAccess> => {
    const modeSupport = support[mode];
    if (!modeSupport.supported) return { ok: false, reason: modeSupport.reason ?? 'unsupported' };
    const layers = modeSupport.layers.filter(layer => layer.on).map(layer => layer.id);
    return { ok: true, lease: { layers, run, release: vi.fn() } };
  });
  const runtime: JsEngineRuntime = {
    getSupport: async () => support,
    acquireHost,
    dispose: vi.fn(),
  };
  return { runtime, run, acquireHost };
}

async function runTool(
  mode: V8EngineMode,
  recordValue: string | undefined,
  runtime: JsEngineRuntime | undefined
): Promise<ToolResult> {
  const { stubStorage, stubEncryption } = buildStubVfsDeps();
  const service = createVfsService(
    stubStorage as unknown as UnifiedStorage,
    stubEncryption as unknown as EncryptionCore
  );
  const context: ToolContext = {
    projectId: PROJECT_ID,
    vfsAdapter: new LocalVfsAdapter(service, PROJECT_ID),
    createVfsAdapter: ns => new LocalVfsAdapter(service, PROJECT_ID, ns),
    signal: new AbortController().signal,
    ...stubBackendDeps,
    ...(runtime ? { jsEngines: runtime } : {}),
  };
  const toolOptions = {
    [JS_ENGINE_OPTION_ID]: mode,
    ...(recordValue === undefined ? {} : { [JS_ENGINE_ACCEPTED_OPTION_ID]: recordValue }),
  };
  const gen = jsTool.execute({ code: 'return 1 + 1' }, toolOptions, context);
  if (gen instanceof Promise) return gen;
  let step = await gen.next();
  while (!step.done) step = await gen.next();
  return step.value;
}

type Outcome = 'v8' | 'quickjs' | 'no-record' | 'mode-unavailable' | 'dropped' | 'server-only';

function toolOutcome(result: ToolResult): Outcome {
  if (!result.isError) {
    if (result.content === 'ran on V8') return 'v8';
    if (result.content === '2') return 'quickjs';
  }
  if (result.content.includes('were never accepted')) return 'no-record';
  if (result.content.includes("isn't available on this server")) return 'mode-unavailable';
  if (result.content.includes('is weaker than when')) return 'dropped';
  if (result.content.includes('runs only in server mode')) return 'server-only';
  throw new Error(`Unexpected tool result: ${result.content}`);
}

/** What the form's review promises the tool does. */
function promisedOutcome(review: CapabilityReview | null, serverMode: boolean): Outcome[] {
  switch (review?.state) {
    case 'accepted':
      return ['v8'];
    case 'unsupported-record':
      return ['quickjs'];
    case 'no-record':
    case 'mode-unavailable':
    case 'dropped':
      return serverMode ? [review.state] : ['server-only'];
    case undefined:
      throw new Error('no review');
  }
}

async function supportsOf(map: JsEngineSupportMap): Promise<CapabilitySupportMap> {
  getJsEngineSupport.mockResolvedValueOnce(map);
  return loadCapabilitySupport(
    (['v8-jail', 'v8-isolate', 'v8-unsandboxed'] as const).map(jsEngineCapability),
    false
  );
}

const RECORDS: [V8EngineMode, string | undefined][] = [
  ['v8-jail', undefined],
  ['v8-jail', 'v8-jail|nope'],
  ['v8-jail', 'v8-isolate|isolate'],
  ['v8-jail', 'v8-isolate|unsupported'],
  ['v8-jail', 'v8-jail|unsupported'],
  ['v8-jail', 'v8-jail|'],
  ['v8-jail', 'v8-jail|isolate,seccomp'],
  ['v8-jail', 'v8-jail|isolate,landlock-fs,seccomp'],
  ['v8-jail', 'v8-jail|cgroup,isolate'],
  ['v8-jail', 'v8-jail|isolate,landlock-tcp'],
  ['v8-isolate', 'v8-isolate|isolate'],
  ['v8-isolate', 'v8-isolate|'],
  ['v8-isolate', 'v8-isolate|unsupported'],
  ['v8-unsandboxed', undefined],
  ['v8-unsandboxed', 'v8-unsandboxed|'],
  ['v8-unsandboxed', 'v8-unsandboxed|unsupported'],
];

describe('engine record: settings review vs. the per-call check', () => {
  it.each(RECORDS)('server mode, %s with record %s', async (mode, recordValue) => {
    const supports = await supportsOf(SERVER_SUPPORT);
    const review = reviewRecord(choiceOf(mode), recordValue, supports[jsEngineCapability(mode)]);
    const { runtime } = runtimeFor(SERVER_SUPPORT);
    const outcome = toolOutcome(await runTool(mode, recordValue, runtime));
    expect(promisedOutcome(review, true)).toContain(outcome);
  });

  it.each(RECORDS)('worker mode, %s with record %s', async (mode, recordValue) => {
    const supports = await supportsOf(serverModeOnlySupport());
    const review = reviewRecord(choiceOf(mode), recordValue, supports[jsEngineCapability(mode)]);
    expect(review?.state).not.toBe('accepted');
    const outcome = toolOutcome(await runTool(mode, recordValue, undefined));
    expect(promisedOutcome(review, false)).toContain(outcome);
  });

  it.each(['v8-jail', 'v8-isolate', 'v8-unsandboxed'] as const)(
    'a pick of %s stores a record the server runs as the box said',
    async mode => {
      const supports = await supportsOf(SERVER_SUPPORT);
      const support = supports[jsEngineCapability(mode)];
      const record = recordFor(choiceOf(mode), support);
      expect(reviewRecord(choiceOf(mode), record ?? undefined, support)?.state).toBe(
        support.supported ? 'accepted' : 'unsupported-record'
      );
      const { runtime } = runtimeFor(SERVER_SUPPORT);
      const outcome = toolOutcome(await runTool(mode, record ?? undefined, runtime));
      expect(outcome).toBe(support.supported ? 'v8' : 'quickjs');
    }
  );

  it('a layer lost after the pick fails the call, as the review says', async () => {
    const before = await supportsOf(SERVER_SUPPORT);
    const record = recordFor(choiceOf('v8-jail'), before[jsEngineCapability('v8-jail')]);
    const weaker: JsEngineSupportMap = {
      ...SERVER_SUPPORT,
      'v8-jail': {
        supported: true,
        layers: SERVER_SUPPORT['v8-jail'].layers.map(layer =>
          layer.id === 'landlock-fs' ? { ...layer, on: false, reason: 'Landlock off.' } : layer
        ),
      },
    };
    const after = await supportsOf(weaker);
    const review = reviewRecord(
      choiceOf('v8-jail'),
      record ?? undefined,
      after[jsEngineCapability('v8-jail')]
    );
    expect(review?.state).toBe('dropped');
    const { runtime, run } = runtimeFor(weaker);
    expect(toolOutcome(await runTool('v8-jail', record ?? undefined, runtime))).toBe('dropped');
    expect(run).not.toHaveBeenCalled();
  });
});
