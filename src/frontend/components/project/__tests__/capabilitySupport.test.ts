// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { acceptedOptionId, type SelectChoice } from '../../../../shared/protocol/types';
import {
  JS_ENGINE_ACCEPTED_OPTION_ID,
  JS_ENGINE_OPTION_ID,
  JS_LAYERS,
  jsEngineCapability,
  type JsEngineSupportMap,
} from '../../../../shared/protocol/jsEngineSupport';
import { serverModeOnlySupport } from '../../../../shared/services/tools/jsvm/jsEngine';
import {
  loadCapabilitySupport,
  recordFor,
  recordsAcceptance,
  reviewRecord,
  type CapabilitySupport,
} from '../capabilitySupport';

const { getJsEngineSupport } = vi.hoisted(() => ({ getJsEngineSupport: vi.fn() }));
vi.mock('../../../client', () => ({ gremlinClient: { getJsEngineSupport } }));

const JAIL: SelectChoice = {
  value: 'v8-jail',
  label: 'V8, sandboxed',
  capability: jsEngineCapability('v8-jail'),
};
const ISOLATE: SelectChoice = {
  value: 'v8-isolate',
  label: 'V8, isolate only',
  capability: jsEngineCapability('v8-isolate'),
};

function layer(id: keyof typeof JS_LAYERS, on: boolean, reason?: string, fix?: string[]) {
  return { id, ...JS_LAYERS[id], on, ...(reason ? { reason } : {}), ...(fix ? { fix } : {}) };
}

const JAIL_SUPPORT: CapabilitySupport = {
  supported: true,
  notes: ['Landlock ABI 4.'],
  layers: [
    layer('isolate', true),
    layer('namespaces', false, 'unshare: Operation not permitted.', ['Allow user namespaces.']),
    layer('seccomp', true),
    layer('landlock-fs', true),
    layer('cgroup', false, 'No delegated cgroup.', ['Add Delegate=memory pids cpu.']),
  ],
};

const UNSUPPORTED: CapabilitySupport = {
  supported: false,
  reason: 'koffi did not load.',
  fix: ['Run npm install in the server dir.'],
  layers: [],
};

describe('acceptedOptionId', () => {
  it('names the javascript engine record the server reads', () => {
    expect(acceptedOptionId(JS_ENGINE_OPTION_ID)).toBe(JS_ENGINE_ACCEPTED_OPTION_ID);
  });
});

describe('loadCapabilitySupport', () => {
  beforeEach(() => {
    getJsEngineSupport.mockReset();
  });

  it('fetches nothing without a capability it knows', async () => {
    expect(await loadCapabilitySupport([], false)).toEqual({});
    expect(await loadCapabilitySupport(['camera:front', 'jsEngine:v9'], true)).toEqual({});
    expect(getJsEngineSupport).not.toHaveBeenCalled();
  });

  it('maps each jsEngine capability to its mode, with layer names, in one fetch', async () => {
    const support: JsEngineSupportMap = {
      'v8-jail': {
        supported: true,
        notes: ['ptrace_scope is 0.'],
        layers: [
          { id: 'isolate', on: true },
          { id: 'cgroup', on: false, reason: 'No delegation.', fix: ['Delegate.'] },
        ],
      },
      'v8-isolate': { supported: true, layers: [{ id: 'isolate', on: true }] },
      'v8-unsandboxed': { supported: false, reason: 'Host failed.', layers: [] },
    };
    getJsEngineSupport.mockResolvedValue(support);

    const supports = await loadCapabilitySupport(
      [JAIL.capability!, 'camera:front', jsEngineCapability('v8-unsandboxed')],
      true
    );

    expect(getJsEngineSupport).toHaveBeenCalledTimes(1);
    expect(getJsEngineSupport).toHaveBeenCalledWith(true);
    expect(supports).toEqual({
      'jsEngine:v8-jail': {
        supported: true,
        notes: ['ptrace_scope is 0.'],
        layers: [layer('isolate', true), layer('cgroup', false, 'No delegation.', ['Delegate.'])],
      },
      'jsEngine:v8-unsandboxed': { supported: false, reason: 'Host failed.', layers: [] },
    });
  });

  it('shows a layer id this client has no name for, marked as outside the acceptance', async () => {
    getJsEngineSupport.mockResolvedValue({
      'v8-jail': {
        supported: true,
        layers: [
          { id: 'isolate', on: true },
          { id: 'landlock-ioctl', on: true },
          { id: 'seccomp', on: true },
        ],
      },
    } as unknown as JsEngineSupportMap);

    const support = (await loadCapabilitySupport([JAIL.capability!], false))[JAIL.capability!];

    expect(support.layers[0].notAccepted).toBeUndefined();
    expect(support.layers[1]).toMatchObject({
      id: 'landlock-ioctl',
      name: 'landlock-ioctl',
      on: true,
    });
    expect(support.layers[1].notAccepted).toMatch(/^Accepting doesn't cover this layer/);
    // The record names what the server can check, and the note says so.
    expect(recordFor(JAIL, support)).toBe('v8-jail|isolate,seccomp');
  });

  it('reports a mode missing from the answer as unsupported, not as nothing', async () => {
    getJsEngineSupport.mockResolvedValue({
      'v8-isolate': { supported: true, layers: [] },
    } as unknown as JsEngineSupportMap);
    const supports = await loadCapabilitySupport([JAIL.capability!], false);
    expect(supports[JAIL.capability!]).toMatchObject({
      supported: false,
      reason: "The backend didn't report this engine; it may be older than this client.",
    });
    expect(recordFor(JAIL, supports[JAIL.capability!])).toBe('v8-jail|unsupported');
  });

  it("passes the worker's server-mode-only answer through", async () => {
    getJsEngineSupport.mockResolvedValue(serverModeOnlySupport());
    const supports = await loadCapabilitySupport([JAIL.capability!], false);
    expect(supports[JAIL.capability!]).toEqual({
      supported: false,
      reason: 'Runs only in server mode, since the browser has no Node to host it.',
      fix: ['Run the GremlinOFA server.'],
      layers: [],
    });
  });

  it('rejects when the fetch fails', async () => {
    getJsEngineSupport.mockRejectedValue(new Error('socket closed'));
    await expect(loadCapabilitySupport([JAIL.capability!], false)).rejects.toThrow('socket closed');
  });
});

describe('recordFor', () => {
  it('records the layers that are on, sorted', () => {
    expect(recordFor(JAIL, JAIL_SUPPORT)).toBe('v8-jail|isolate,landlock-fs,seccomp');
  });

  it('records an unsupported pick as unsupported', () => {
    expect(recordFor(ISOLATE, UNSUPPORTED)).toBe('v8-isolate|unsupported');
  });

  it('records a supported mode without layers with an empty list', () => {
    const unsandboxed: SelectChoice = {
      value: 'v8-unsandboxed',
      label: 'V8, no sandbox',
      capability: jsEngineCapability('v8-unsandboxed'),
    };
    expect(recordFor(unsandboxed, { supported: true, layers: [] })).toBe('v8-unsandboxed|');
  });

  it('has nothing for a choice without a known capability, or one whose value disagrees', () => {
    expect(recordFor({ value: 'quickjs', label: 'QuickJS' }, JAIL_SUPPORT)).toBeNull();
    expect(recordFor({ value: 'x', label: 'X', capability: 'camera:front' }, JAIL_SUPPORT)).toBe(
      null
    );
    expect(recordFor({ ...JAIL, value: 'v8-isolate' }, JAIL_SUPPORT)).toBeNull();
  });
});

describe('recordsAcceptance', () => {
  it('holds for a choice whose known capability matches its value', () => {
    expect(recordsAcceptance(JAIL)).toBe(true);
    expect(recordsAcceptance({ value: 'quickjs', label: 'QuickJS' })).toBe(false);
    expect(recordsAcceptance({ value: 'x', label: 'X', capability: 'camera:front' })).toBe(false);
    expect(recordsAcceptance({ ...JAIL, value: 'v8-isolate' })).toBe(false);
  });
});

describe('reviewRecord', () => {
  it('accepts a record the current layers cover, gained layers included', () => {
    expect(reviewRecord(JAIL, 'v8-jail|isolate,seccomp', JAIL_SUPPORT)).toEqual({
      state: 'accepted',
    });
    expect(reviewRecord(JAIL, 'v8-jail|isolate,landlock-fs,seccomp', JAIL_SUPPORT)).toEqual({
      state: 'accepted',
    });
  });

  it.each([
    ['no record', undefined],
    ['a malformed record', 'v8-jail|nope'],
    ['a record for another mode', 'v8-isolate|isolate'],
    ['an unsupported record for another mode', 'v8-isolate|unsupported'],
  ])('asks to accept on %s', (_label, recordValue) => {
    expect(reviewRecord(JAIL, recordValue, JAIL_SUPPORT)).toMatchObject({
      state: 'no-record',
      title: 'Sandbox layers never accepted',
      body: expect.stringMatching(/Accept the current layers, or pick another engine\.$/),
      acceptLabel: 'Accept current layers',
    });
  });

  it('offers the QuickJS fallback for a missing record of an unsupported mode, in body and button', () => {
    const review = reviewRecord(ISOLATE, undefined, UNSUPPORTED);
    expect(review).toMatchObject({
      state: 'no-record',
      acceptLabel: 'Accept as unsupported (runs QuickJS)',
    });
    expect(review && 'body' in review && review.body).toMatch(
      /Accept it as unsupported, which runs QuickJS, or pick another engine\.$/
    );
    expect(review && 'body' in review && review.body).not.toContain('current layers');
  });

  it('says an unsupported record runs QuickJS, with nothing to accept while still unsupported', () => {
    expect(reviewRecord(ISOLATE, 'v8-isolate|unsupported', UNSUPPORTED)).toMatchObject({
      state: 'unsupported-record',
      supportedNow: false,
      body: 'Code runs on QuickJS. Once the engine can run here, Re-check, then accept its layers to switch to it.',
      acceptLabel: null,
    });
    // Picking it again while unsupported stores the same record, so the text can't send the user there.
    expect(recordFor(ISOLATE, UNSUPPORTED)).toBe('v8-isolate|unsupported');
  });

  it('says when an unsupported record could switch to a now-supported mode', () => {
    expect(reviewRecord(JAIL, 'v8-jail|unsupported', JAIL_SUPPORT)).toMatchObject({
      state: 'unsupported-record',
      supportedNow: true,
      acceptLabel: 'Accept current layers',
    });
  });

  it('lists dropped layers with the reason and fix from the current support', () => {
    const review = reviewRecord(JAIL, 'v8-jail|cgroup,isolate,landlock-tcp,seccomp', JAIL_SUPPORT);
    expect(review).toEqual({
      state: 'dropped',
      accepted: [
        { id: 'isolate', name: 'V8 isolate' },
        { id: 'landlock-tcp', name: 'Landlock TCP' },
        { id: 'seccomp', name: 'Seccomp' },
        { id: 'cgroup', name: 'Cgroup' },
      ],
      missing: [
        // Not reported at all now: named, off, without a reason.
        layer('landlock-tcp', false),
        layer('cgroup', false, 'No delegated cgroup.', ['Add Delegate=memory pids cpu.']),
      ],
      title: 'Sandbox weaker than accepted',
      body: "Code won't run until you accept the current layers or pick another engine.",
      acceptLabel: 'Accept current layers',
    });
  });

  it('reports a mode that went unsupported after its layers were accepted', () => {
    expect(reviewRecord(ISOLATE, 'v8-isolate|isolate', UNSUPPORTED)).toMatchObject({
      state: 'mode-unavailable',
      accepted: [{ id: 'isolate', name: 'V8 isolate' }],
      // Worker mode lands here too, where there's no server to blame.
      body: expect.stringMatching(/^The engine can't run here now/),
      acceptLabel: 'Accept as unsupported (runs QuickJS)',
    });
  });

  it('has nothing to review for a choice without a known capability', () => {
    expect(reviewRecord({ value: 'quickjs', label: 'QuickJS' }, undefined, JAIL_SUPPORT)).toBe(
      null
    );
  });
});
