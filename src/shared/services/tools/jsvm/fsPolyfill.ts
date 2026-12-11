/**
 * FS Polyfill for QuickJS
 *
 * Provides Node.js-like async filesystem operations that integrate with
 * the QuickJS event loop. The operations themselves live in `fsOps.ts`
 * (shared with the V8 engine); this bridge only converts QuickJS handles to
 * plain values and back.
 *
 * Key features:
 * - Async methods return promises resolved during event loop processing
 * - /memories is readonly unless `memoriesWritable` is set
 * - Aliased to globalThis.fs and globalThis.__fs
 */

import type { QuickJSContext, QuickJSHandle } from 'quickjs-emscripten-core';
import type { VfsAdapter } from '../../vfs/vfsAdapter';
import {
  createFsOps,
  type FsBridgeOptions,
  type FsOpName,
  type FsOpResult,
  type FsOps,
} from './fsOps';

export type { FsBridgeOptions } from './fsOps';

/** Pending fs operation to be resolved during event loop */
export interface PendingFsOp {
  execute: () => Promise<FsOpResult>;
  resolve: (value: QuickJSHandle) => void;
  reject: (error: QuickJSHandle) => void;
}

/**
 * FS Bridge for QuickJS
 *
 * Manages pending async operations and provides fs methods to the context.
 */
export class FsBridge {
  private context: QuickJSContext;
  private fsOps: FsOps;
  private pendingOps: PendingFsOp[] = [];

  constructor(adapter: VfsAdapter, context: QuickJSContext, options: FsBridgeOptions = {}) {
    this.context = context;
    this.fsOps = createFsOps(adapter, options);
  }

  /**
   * Get pending operations to be processed during event loop
   */
  getPendingOps(): PendingFsOp[] {
    const ops = this.pendingOps;
    this.pendingOps = [];
    return ops;
  }

  /**
   * Check if there are pending fs operations
   */
  hasPendingOps(): boolean {
    return this.pendingOps.length > 0;
  }

  /**
   * Queue an fs op and return a promise handle the event loop settles
   */
  private queueOp(op: FsOpName, args: readonly unknown[]): QuickJSHandle {
    const deferred = this.context.newPromise();
    this.pendingOps.push({
      execute: () => this.fsOps(op, args),
      resolve: (value: QuickJSHandle) => {
        deferred.resolve(value);
        value.dispose();
      },
      reject: (error: QuickJSHandle) => {
        deferred.reject(error);
        error.dispose();
      },
    });
    return deferred.handle;
  }

  private isUndefinedArg(handle: QuickJSHandle | undefined): boolean {
    return !handle || this.context.typeof(handle) === 'undefined';
  }

  /**
   * Expose `fs[op]` to the guest. `marshal` converts the handles to the plain
   * arguments fsOps takes. Converting can run guest code (ToString, toJSON),
   * and QuickJS never did that for a call missing a required argument, so
   * such a call skips `marshal`: fsOps rejects it before reading any argument,
   * and a present argument only needs to be defined (`null`).
   */
  private defineOp(
    fsObj: QuickJSHandle,
    op: FsOpName,
    requiredCount: number,
    marshal: (handles: Array<QuickJSHandle | undefined>) => unknown[]
  ): void {
    const fn = this.context.newFunction(op, (...handles: QuickJSHandle[]) => {
      for (let i = 0; i < requiredCount; i++) {
        if (this.isUndefinedArg(handles[i])) {
          const presence = handles.slice(0, i).map(() => null);
          return this.queueOp(op, [...presence, undefined]);
        }
      }
      return this.queueOp(op, marshal(handles));
    });
    this.context.setProp(fsObj, op, fn);
    fn.dispose();
  }

  private getString(handle: QuickJSHandle | undefined): string {
    return this.context.getString(handle!);
  }

  /** A Node-style options bag as a plain object; non-objects become undefined (every flag off). */
  private optionsBag(handle: QuickJSHandle | undefined): unknown {
    if (!handle || this.context.typeof(handle) !== 'object') return undefined;
    return this.context.dump(handle);
  }

  /**
   * `writeFile` data: a copy of an ArrayBuffer (the value itself or its
   * `.buffer`, so a typed array sends its whole underlying buffer), a string,
   * or `null` for any other type, which fsOps rejects with EINVAL.
   */
  private writeData(handle: QuickJSHandle | undefined): ArrayBuffer | string | null {
    const dataHandle = handle!;
    const copyBuffer = (bufferHandle: QuickJSHandle): ArrayBuffer | null => {
      let bytes;
      try {
        bytes = this.context.getArrayBuffer(bufferHandle);
      } catch {
        return null;
      }
      // getArrayBuffer hands back a malloc'd copy in the shared wasm heap; free it
      try {
        const buffer = new ArrayBuffer(bytes.value.byteLength);
        new Uint8Array(buffer).set(bytes.value);
        return buffer;
      } finally {
        bytes.dispose();
      }
    };

    const direct = copyBuffer(dataHandle);
    if (direct) return direct;

    const bufferHandle = this.context.getProp(dataHandle, 'buffer');
    try {
      if (this.context.typeof(bufferHandle) === 'object') {
        const viaProp = copyBuffer(bufferHandle);
        if (viaProp) return viaProp;
      }
    } finally {
      bufferHandle.dispose();
    }

    return this.context.typeof(dataHandle) === 'string' ? this.getString(dataHandle) : null;
  }

  /**
   * Inject fs object into context as globalThis.fs and globalThis.__fs
   */
  injectFs(): void {
    const fsObj = this.context.newObject();
    const pathOnly = (handles: Array<QuickJSHandle | undefined>) => [this.getString(handles[0])];

    this.defineOp(fsObj, 'readFile', 1, ([pathHandle, encodingHandle]) => [
      this.getString(pathHandle),
      encodingHandle ? this.getString(encodingHandle) : undefined,
    ]);
    this.defineOp(fsObj, 'writeFile', 2, ([pathHandle, dataHandle]) => [
      this.getString(pathHandle),
      this.writeData(dataHandle),
    ]);
    this.defineOp(fsObj, 'appendFile', 2, ([pathHandle, dataHandle]) => [
      this.getString(pathHandle),
      this.context.typeof(dataHandle!) === 'string' ? this.getString(dataHandle) : null,
    ]);
    this.defineOp(fsObj, 'exists', 1, pathOnly);
    this.defineOp(fsObj, 'mkdir', 1, ([pathHandle, optionsHandle]) => [
      this.getString(pathHandle),
      this.optionsBag(optionsHandle),
    ]);
    this.defineOp(fsObj, 'readdir', 1, pathOnly);
    this.defineOp(fsObj, 'unlink', 1, pathOnly);
    this.defineOp(fsObj, 'rmdir', 1, pathOnly);
    this.defineOp(fsObj, 'rm', 1, ([targetHandle, optionsHandle]) => [
      this.context.dump(targetHandle!),
      this.optionsBag(optionsHandle),
    ]);
    this.defineOp(fsObj, 'rename', 2, ([oldPathHandle, newPathHandle]) => [
      this.getString(oldPathHandle),
      this.getString(newPathHandle),
    ]);
    this.defineOp(fsObj, 'stat', 1, pathOnly);

    // Set globalThis.fs and globalThis.__fs
    this.context.setProp(this.context.global, 'fs', fsObj);
    this.context.setProp(this.context.global, '__fs', fsObj);
    fsObj.dispose();
  }

  /**
   * Convert result object to QuickJS handle
   * Handles isArrayBuffer flag for binary data returns
   */
  resultToHandle(result: FsOpResult): {
    handle: QuickJSHandle;
    isError: boolean;
  } {
    if (!result.ok) {
      return { handle: this.context.newError(result.error), isError: true };
    }
    if (result.isArrayBuffer && result.value instanceof ArrayBuffer) {
      // Return as ArrayBuffer for Node.js Buffer-like behavior
      return { handle: this.context.newArrayBuffer(result.value), isError: false };
    }
    return { handle: this.valueToHandle(result.value), isError: false };
  }

  /**
   * Convert a JS value to QuickJS handle
   */
  private valueToHandle(value: unknown): QuickJSHandle {
    if (value === undefined) {
      return this.context.undefined;
    }
    if (value === null) {
      return this.context.null;
    }
    if (typeof value === 'boolean') {
      return value ? this.context.true : this.context.false;
    }
    if (typeof value === 'number') {
      return this.context.newNumber(value);
    }
    if (typeof value === 'string') {
      return this.context.newString(value);
    }
    // Handle ArrayBuffer
    if (value instanceof ArrayBuffer) {
      return this.context.newArrayBuffer(value);
    }
    // Handle TypedArrays (Uint8Array, etc.)
    if (ArrayBuffer.isView(value)) {
      // Copy the relevant portion to a new ArrayBuffer
      const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      const buffer = new ArrayBuffer(bytes.length);
      new Uint8Array(buffer).set(bytes);
      return this.context.newArrayBuffer(buffer);
    }
    if (Array.isArray(value)) {
      const arr = this.context.newArray();
      for (let i = 0; i < value.length; i++) {
        const elemHandle = this.valueToHandle(value[i]);
        this.context.setProp(arr, i, elemHandle);
        elemHandle.dispose();
      }
      return arr;
    }
    if (typeof value === 'object') {
      const obj = this.context.newObject();
      for (const [k, v] of Object.entries(value)) {
        const propHandle = this.valueToHandle(v);
        this.context.setProp(obj, k, propHandle);
        propHandle.dispose();
      }
      return obj;
    }
    return this.context.undefined;
  }
}
