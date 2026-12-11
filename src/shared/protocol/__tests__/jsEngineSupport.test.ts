import { describe, it, expect } from 'vitest';
import {
  JS_ENGINE_MODES,
  JS_LAYERS,
  JS_LAYER_IDS,
  V8_ENGINE_MODES,
  acceptedRecordFromSupport,
  formatAcceptedRecord,
  isJsEngineMode,
  isJsLayerId,
  isV8EngineMode,
  jsEngineCapability,
  parseAcceptedRecord,
  parseJsEngineCapability,
} from '../jsEngineSupport';

describe('jsEngineSupport', () => {
  it('lists QuickJS plus the three V8 modes', () => {
    expect(JS_ENGINE_MODES).toEqual(['quickjs', 'v8-jail', 'v8-isolate', 'v8-unsandboxed']);
    expect(V8_ENGINE_MODES).toEqual(['v8-jail', 'v8-isolate', 'v8-unsandboxed']);
    expect(isJsEngineMode('quickjs')).toBe(true);
    expect(isV8EngineMode('quickjs')).toBe(false);
    expect(isV8EngineMode('v8-isolate')).toBe(true);
    expect(isJsEngineMode('v8')).toBe(false);
    expect(isJsEngineMode(undefined)).toBe(false);
  });

  it('names and describes every layer', () => {
    expect(JS_LAYER_IDS).toEqual([
      'isolate',
      'namespaces',
      'landlock-fs',
      'landlock-tcp',
      'landlock-signals',
      'seccomp',
      'separate-uid',
      'cgroup',
    ]);
    for (const id of JS_LAYER_IDS) {
      expect(JS_LAYERS[id].name).toBeTruthy();
      expect(JS_LAYERS[id].description).toBeTruthy();
    }
    expect(isJsLayerId('seccomp')).toBe(true);
    expect(isJsLayerId('apparmor')).toBe(false);
  });

  it('describes the readable set both file layers share: /usr without /usr/local, /lib', () => {
    for (const id of ['namespaces', 'landlock-fs'] as const) {
      expect(JS_LAYERS[id].description).toContain('/usr (not /usr/local), /lib');
    }
    expect(JS_LAYERS['landlock-fs'].description).toMatch(/startup trace/);
  });

  it('round-trips capabilities', () => {
    expect(jsEngineCapability('v8-jail')).toBe('jsEngine:v8-jail');
    for (const mode of V8_ENGINE_MODES) {
      expect(parseJsEngineCapability(jsEngineCapability(mode))).toBe(mode);
    }
    expect(parseJsEngineCapability('jsEngine:quickjs')).toBeNull();
    expect(parseJsEngineCapability('other:v8-jail')).toBeNull();
  });

  describe('accepted record', () => {
    it('formats layers sorted and deduplicated', () => {
      expect(
        formatAcceptedRecord({
          mode: 'v8-jail',
          unsupported: false,
          layers: ['seccomp', 'isolate', 'landlock-fs', 'isolate'],
        })
      ).toBe('v8-jail|isolate,landlock-fs,seccomp');
      expect(formatAcceptedRecord({ mode: 'v8-unsandboxed', unsupported: false, layers: [] })).toBe(
        'v8-unsandboxed|'
      );
      expect(formatAcceptedRecord({ mode: 'v8-isolate', unsupported: true })).toBe(
        'v8-isolate|unsupported'
      );
    });

    it('parses what it formats', () => {
      expect(parseAcceptedRecord('v8-jail|isolate,landlock-fs,seccomp')).toEqual({
        mode: 'v8-jail',
        unsupported: false,
        layers: ['isolate', 'landlock-fs', 'seccomp'],
      });
      expect(parseAcceptedRecord('v8-unsandboxed|')).toEqual({
        mode: 'v8-unsandboxed',
        unsupported: false,
        layers: [],
      });
      expect(parseAcceptedRecord('v8-isolate|unsupported')).toEqual({
        mode: 'v8-isolate',
        unsupported: true,
      });
    });

    it.each([
      undefined,
      true,
      '',
      'v8-jail',
      'quickjs|',
      'v8|isolate',
      'v8-jail|isolate,,seccomp',
      'v8-jail|isolate,apparmor',
      'v8-jail|unsupported,isolate',
    ])('rejects %j', value => {
      expect(parseAcceptedRecord(value)).toBeNull();
    });

    it('records the layers that are on, or unsupported', () => {
      expect(
        acceptedRecordFromSupport('v8-jail', {
          supported: true,
          layers: [
            { id: 'isolate', on: true },
            { id: 'namespaces', on: false, reason: 'no userns' },
            { id: 'seccomp', on: true },
          ],
        })
      ).toEqual({ mode: 'v8-jail', unsupported: false, layers: ['isolate', 'seccomp'] });
      expect(
        acceptedRecordFromSupport('v8-isolate', { supported: false, reason: 'x', layers: [] })
      ).toEqual({ mode: 'v8-isolate', unsupported: true });
    });
  });
});
