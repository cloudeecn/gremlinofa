import { describe, it, expect, afterAll } from 'vitest';
import vm from 'node:vm';
import { newQuickJSWASMModuleFromVariant, type QuickJSContext } from 'quickjs-emscripten-core';
import variant from '@jitl/quickjs-ng-wasmfile-release-sync';
import {
  BASE64_POLYFILL_SOURCE,
  DOMEXCEPTION_POLYFILL_SOURCE,
  SHARED_POLYFILL_SOURCES,
} from '../polyfillSources';
import { JsVMContext } from '../JsVMContext';

/** A bare V8 context (no Node globals), standing in for an isolated-vm isolate. */
function bareV8Context(): vm.Context {
  const context = vm.createContext({});
  vm.runInContext(DOMEXCEPTION_POLYFILL_SOURCE, context);
  for (const polyfill of SHARED_POLYFILL_SOURCES) vm.runInContext(polyfill.code, context);
  return context;
}

describe('polyfill sources', () => {
  let quickjs: QuickJSContext | undefined;

  afterAll(() => quickjs?.dispose());

  async function evalInQuickJs(code: string): Promise<unknown> {
    if (!quickjs) {
      quickjs = (await newQuickJSWASMModuleFromVariant(variant)).newContext();
    }
    const result = quickjs.evalCode(code);
    if (result.error) {
      const error = quickjs.dump(result.error);
      result.error.dispose();
      throw new Error(JSON.stringify(error));
    }
    return quickjs.dump(result.value);
  }

  it('lists the shared polyfills in QuickJS injection order', () => {
    expect(SHARED_POLYFILL_SOURCES.map(p => p.name)).toEqual([
      'self',
      'TextEncoder',
      'TextDecoder',
      'Base64',
    ]);
  });

  it('gives a bare V8 context the same globals QuickJS gets', async () => {
    const probe = `JSON.stringify([
      self === globalThis,
      Array.from(new TextEncoder().encode('hé😀')),
      new TextDecoder().decode(new Uint8Array([0x68, 0xc3, 0xa9])),
      btoa('hello'),
      atob('aGVsbG8='),
    ])`;
    const vmContext = vm.createContext({});
    expect(vm.runInContext('typeof DOMException', vmContext)).toBe('undefined');

    const fresh = await JsVMContext.create();
    try {
      const quickjsResult = await fresh.evaluate(probe);
      expect(vm.runInContext(probe, bareV8Context())).toBe(quickjsResult.value);
    } finally {
      fresh.dispose();
    }
  });

  it("DOMException matches QuickJS-ng's native one wherever code can see it", async () => {
    const probe = `JSON.stringify([
      ['IndexSizeError', 'DOMStringSizeError', 'NoDataAllowedError', 'ValidationError',
        'InvalidCharacterError', 'DataCloneError', 'Unknown', undefined]
        .map(name => new DOMException('m', name).code),
      new DOMException().name,
      new DOMException().message,
      String(new DOMException()),
      String(new DOMException(null)),
      String(new DOMException('Invalid character', 'InvalidCharacterError')),
      new DOMException(undefined, null).name,
      new DOMException('x', 'SyntaxError') instanceof Error,
      Object.prototype.toString.call(new DOMException()),
      JSON.stringify(new DOMException('a', 'b')),
      Object.keys(new DOMException('a', 'b')),
      DOMException.INVALID_CHARACTER_ERR,
      new DOMException().DATA_CLONE_ERR,
      Object.getOwnPropertyDescriptor(globalThis, 'DOMException').enumerable,
      DOMException.length,
      DOMException.name,
      typeof new DOMException().stack,
    ])`;
    const vmContext = vm.createContext({});
    vm.runInContext(DOMEXCEPTION_POLYFILL_SOURCE, vmContext);
    expect(vm.runInContext(probe, vmContext)).toBe(await evalInQuickJs(probe));
  });

  it('lets the base64 polyfill throw an InvalidCharacterError in a bare V8 context', () => {
    const vmContext = vm.createContext({});
    vm.runInContext(DOMEXCEPTION_POLYFILL_SOURCE, vmContext);
    vm.runInContext(BASE64_POLYFILL_SOURCE, vmContext);
    const thrown = vm.runInContext(
      `(() => { try { atob('a'); } catch (e) { return [e instanceof Error, e.name, e.message, e.code]; } })()`,
      vmContext
    );
    expect(Array.from(thrown)).toEqual([true, 'InvalidCharacterError', 'Invalid base64 string', 5]);
  });
});
