/**
 * Shared setup for the engine host tests: the host bundle built into a temp
 * dir, `isolated-vm`'s entry, and a javascript-tool runner over an in-memory
 * encrypted VFS, so QuickJS and the V8 modes see the same files and options.
 */

import { build } from 'esbuild';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { jsTool } from '../../../shared/services/tools/jsTool';
import type { ToolContext, ToolOptions, ToolResult } from '../../../shared/protocol/types';
import {
  jsRunScope,
  type JsEngineMode,
  type JsEngineRuntime,
} from '../../../shared/services/tools/jsvm/jsEngine';
import { LocalVfsAdapter } from '../../../shared/services/vfs/localVfsAdapter';
import { createVfsService, type VfsService } from '../../../shared/services/vfs/vfsService';
import type { UnifiedStorage } from '../../../shared/services/storage/unifiedStorage';
import type { EncryptionCore } from '../../../shared/services/encryption/encryptionCore';
import { buildStubVfsDeps } from '../../../shared/services/vfs/__tests__/_vfsTestHelpers';
import { stubBackendDeps } from '../../../shared/services/tools/__tests__/testStubs';

const JS_HOST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export interface HostBundle {
  dir: string;
  hostBundlePath: string;
  /** The jail launcher, `launcher.js` beside the host */
  launcherPath: string;
  /** The startup tracer, `tracer.js` beside the host */
  tracerPath: string;
  /** The empty OpenSSL config a jailed host starts with */
  opensslConfigPath: string;
  cleanup(): void;
}

/** Bundles an entry the way `build:server` bundles the host, the launcher and the tracer. */
export async function bundleCjs(entryPoint: string, outfile: string): Promise<void> {
  await build({
    entryPoints: [entryPoint],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    external: ['isolated-vm', 'koffi'],
    outfile,
    logLevel: 'silent',
  });
}

/** Bundle `host.ts`, the jail launcher and the tracer the way `build:server` does, into a fresh temp dir. */
export async function buildHostBundle(): Promise<HostBundle> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-jshost-'));
  const hostBundlePath = path.join(dir, 'host.js');
  const launcherPath = path.join(dir, 'launcher.js');
  const tracerPath = path.join(dir, 'tracer.js');
  const opensslConfigPath = path.join(dir, 'empty-openssl.cnf');
  await bundleCjs(path.join(JS_HOST_DIR, 'host.ts'), hostBundlePath);
  await bundleCjs(path.join(JS_HOST_DIR, 'jail', 'launcher.ts'), launcherPath);
  await bundleCjs(path.join(JS_HOST_DIR, 'jail', 'tracer.ts'), tracerPath);
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"commonjs"}');
  fs.writeFileSync(opensslConfigPath, '');
  return {
    dir,
    hostBundlePath,
    launcherPath,
    tracerPath,
    opensslConfigPath,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

export function resolveIvmEntry(): string {
  return createRequire(import.meta.url).resolve('isolated-vm');
}

export type VfsSeed = Record<string, string | Uint8Array>;

export const PROJECT_ID = 'proj_jshost';

/** The scope `runTool` runs in (no namespace, read-only /memories). */
export const TOOL_SCOPE = jsRunScope({ projectId: PROJECT_ID, memoriesWritable: false });

export function createService(): VfsService {
  const { stubStorage, stubEncryption } = buildStubVfsDeps();
  return createVfsService(
    stubStorage as unknown as UnifiedStorage,
    stubEncryption as unknown as EncryptionCore
  );
}

export async function seedVfs(service: VfsService, seed: VfsSeed): Promise<void> {
  const adapter = new LocalVfsAdapter(service, PROJECT_ID);
  for (const [filePath, content] of Object.entries(seed)) {
    await adapter.writeFile(
      filePath,
      typeof content === 'string' ? content : (content.slice().buffer as ArrayBuffer)
    );
  }
}

/** Tool options that run `engine`, with its layers accepted as the live host reports them. */
export function engineOptions(engine: JsEngineMode, extra: ToolOptions = {}): ToolOptions {
  const accepted: Record<JsEngineMode, string | undefined> = {
    quickjs: undefined,
    'v8-isolate': 'v8-isolate|isolate',
    'v8-unsandboxed': 'v8-unsandboxed|',
    'v8-jail': undefined,
  };
  const record = accepted[engine];
  return { engine, ...(record ? { engineAccepted: record } : {}), ...extra };
}

export interface RunOptions {
  seed?: VfsSeed;
  toolOptions?: ToolOptions;
  namespace?: string;
  signal?: AbortSignal;
}

/** Run `code` through the javascript tool on a fresh VFS. */
export async function runTool(
  engine: JsEngineMode,
  runtime: JsEngineRuntime | undefined,
  code: string,
  options: RunOptions = {}
): Promise<ToolResult> {
  const service = createService();
  if (options.seed) await seedVfs(service, options.seed);
  const vfsAdapter = new LocalVfsAdapter(service, PROJECT_ID, options.namespace);
  const context: ToolContext = {
    projectId: PROJECT_ID,
    namespace: options.namespace,
    vfsAdapter,
    createVfsAdapter: ns => new LocalVfsAdapter(service, PROJECT_ID, ns),
    signal: options.signal ?? new AbortController().signal,
    ...stubBackendDeps,
    jsEngines: runtime,
  };
  const gen = jsTool.execute({ code }, engineOptions(engine, options.toolOptions), context);
  if (gen instanceof Promise) return gen;
  let step = await gen.next();
  while (!step.done) step = await gen.next();
  return step.value;
}

/**
 * Thread ids of a process, where a vm host's worker threads come and go.
 * Leaves out Node's `Watchdog` thread, which lives as long as one timed
 * `vm` script, and any thread gone before its name is read.
 */
export function threadIds(pid: number): string[] {
  return fs
    .readdirSync(`/proc/${pid}/task`)
    .filter(id => {
      try {
        return fs.readFileSync(`/proc/${pid}/task/${id}/comm`, 'utf8').trim() !== 'Watchdog';
      } catch {
        return false;
      }
    })
    .sort();
}

/**
 * Tool output with stack frames removed, plain or JSON-escaped: frame text
 * differs between engines (V8 prints `file:line:col`, QuickJS names `<eval>`).
 */
export function withoutFrames(text: string): string {
  return text.replace(/ {4}at [^\n\\]*(?:\\n|\n)?/g, '');
}

/**
 * Start of a fake engine host script: `send(message)` writes a frame to the
 * server, `onMessage(handler)` receives them, `writeRaw(buffer)` writes bytes
 * as they are. The host exits when the server's end closes.
 */
export const FAKE_HOST_PRELUDE = `
const net = require('node:net');
const v8 = require('node:v8');
const socket = new net.Socket({ fd: 3, readable: true, writable: true });
socket.on('end', () => process.exit(0));
socket.on('error', () => process.exit(0));
function writeRaw(buffer) { socket.write(buffer); }
function send(message) {
  const body = v8.serialize(message);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length, 0);
  writeRaw(Buffer.concat([header, body]));
}
let pending = Buffer.alloc(0);
const handlers = [];
function onMessage(handler) { handlers.push(handler); }
socket.on('data', chunk => {
  pending = Buffer.concat([pending, chunk]);
  while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32BE(0)) {
    const length = pending.readUInt32BE(0);
    const message = v8.deserialize(pending.subarray(4, 4 + length));
    pending = pending.subarray(4 + length);
    for (const handler of handlers) handler(message);
  }
});
function ready(backend) {
  send({ type: 'ready', backend, isolate: false, nodeVersion: process.versions.node, pid: process.pid });
}
`;
