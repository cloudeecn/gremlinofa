/**
 * Engine contract of the `javascript` tool.
 *
 * QuickJS runs in-process through `JsVMContext`. The V8 modes run in the
 * server's engine host, which the server hands to the tool as a
 * `JsEngineRuntime` (`ToolContext.jsEngines`); worker mode has none. This
 * module holds what both sides agree on: the runtime interface, how the tool
 * resolves its engine from the tool options, the failure texts, and the
 * `/share/lib` + `/lib` discovery the parent uses to ship library sources.
 */

import type { ToolOptions } from '../../../protocol/types';
import {
  JS_ENGINE_ACCEPTED_OPTION_ID,
  JS_ENGINE_OPTION_ID,
  JS_LAYERS,
  JS_LAYER_IDS,
  V8_ENGINE_MODES,
  isJsEngineMode,
  parseAcceptedRecord,
  type JsAcceptedRecord,
  type JsEngineMode,
  type JsEngineSupportMap,
  type JsLayerId,
  type V8EngineMode,
} from '../../../protocol/jsEngineSupport';
import type { VfsAdapter } from '../../vfs/vfsAdapter';
import type { FsOps } from './fsOps';

export * from '../../../protocol/jsEngineSupport';

export type ConsoleLevel = 'LOG' | 'WARN' | 'ERROR' | 'INFO' | 'DEBUG';

/** One console line; library headers (`=== Output of library x.js ===`) have no level. */
export interface ConsoleEntry {
  level?: ConsoleLevel;
  message: string;
}

/** A `.js` file from `/share/lib` or `/lib`, evaluated as a global script named `<dir>/<name>`. */
export interface JsLibScript {
  dir: '/share/lib' | '/lib';
  name: string;
  code: string;
}

export interface JsRunRequest {
  /** Already wrapped the way the tool wraps it for QuickJS: an async IIFE. */
  code: string;
  filename?: string;
  /** Evaluated in order before `code`; their console output goes to `libraryConsoleOutput`. */
  libs: JsLibScript[];
  /** Host half of the guest's `fs`, bound to the caller's adapter and options. */
  fs: FsOps;
  signal?: AbortSignal;
}

/**
 * Same shape as QuickJS's evaluation result: `value` is the JSON-dumped
 * return value, or the error text when `isError`. `libraryConsoleOutput`
 * already carries the per-library headers.
 */
export interface JsRunResult {
  value: unknown;
  consoleOutput: ConsoleEntry[];
  libraryConsoleOutput: ConsoleEntry[];
  isError: boolean;
}

/**
 * An engine host checked out for one call. `run` goes to this host and no
 * other, so the code runs under the layers that were checked; if the host
 * died in between, the run fails instead of landing on an unchecked respawn.
 * A held lease keeps the host from being retired as idle; `release` it once
 * the call is done, whether or not it ran anything.
 */
export interface JsEngineHostLease {
  /** Layers verified on this host */
  readonly layers: readonly JsLayerId[];
  run(req: JsRunRequest): Promise<JsRunResult>;
  release(): void;
}

export type JsHostAccess =
  { ok: true; lease: JsEngineHostLease } | { ok: false; reason: string; fix?: string[] };

/** The V8 engines, as the server provides them. Never present in worker mode. */
export interface JsEngineRuntime {
  /** Cached probe result per mode; `recheck` probes again. */
  getSupport(recheck?: boolean): Promise<JsEngineSupportMap>;
  /**
   * The engine host that runs `scope`'s code on `mode`, spawned if needed.
   * Runs of different scopes never share a host, so give runs whose fs
   * bindings differ (project, namespace, options) different scopes
   * (`jsRunScope`): a host that is broken into only sees its own scope's
   * runs.
   */
  acquireHost(mode: V8EngineMode, scope: string): Promise<JsHostAccess>;
  dispose(): void;
}

/** The host-sharing scope of a call: runs share a host only when they share an fs binding. */
export function jsRunScope(binding: {
  projectId: string;
  namespace?: string;
  memoriesWritable: boolean;
}): string {
  return JSON.stringify([binding.projectId, binding.namespace ?? null, binding.memoriesWritable]);
}

export interface ResolvedJsEngine {
  /** The `engine` option; QuickJS when unset or not a known mode. */
  mode: JsEngineMode;
  /** The `engineAccepted` record, or null when missing or malformed. */
  record: JsAcceptedRecord | null;
  /**
   * QuickJS runs this call: the mode is QuickJS, or the user accepted this
   * V8 mode while it was unsupported. Stays true when the mode becomes
   * supported later; the user re-picks to switch. Tool descriptions depend
   * on this alone, so they only change when the tool options do.
   */
  runsQuickJs: boolean;
}

export function resolveEngine(toolOptions: ToolOptions | undefined): ResolvedJsEngine {
  const engineOption = toolOptions?.[JS_ENGINE_OPTION_ID];
  const mode: JsEngineMode = isJsEngineMode(engineOption) ? engineOption : 'quickjs';
  const record = parseAcceptedRecord(toolOptions?.[JS_ENGINE_ACCEPTED_OPTION_ID]);
  const runsQuickJs =
    mode === 'quickjs' || (record !== null && record.unsupported && record.mode === mode);
  return { mode, record, runsQuickJs };
}

// ---------------------------------------------------------------------------
// Unsupported in worker mode
// ---------------------------------------------------------------------------

export const SERVER_MODE_ONLY_REASON =
  'Runs only in server mode, since the browser has no Node to host it.';
export const SERVER_MODE_ONLY_FIX: readonly string[] = ['Run the GremlinOFA server.'];

/** What `getJsEngineSupport` answers without a runtime: every V8 mode unsupported. */
export function serverModeOnlySupport(): JsEngineSupportMap {
  const entries = V8_ENGINE_MODES.map(mode => [
    mode,
    {
      supported: false,
      reason: SERVER_MODE_ONLY_REASON,
      fix: [...SERVER_MODE_ONLY_FIX],
      layers: [],
    },
  ]);
  return Object.fromEntries(entries) as JsEngineSupportMap;
}

// ---------------------------------------------------------------------------
// Failure texts. They are the tool result, so the model relays them and the
// user reads them in the chat.
// ---------------------------------------------------------------------------

const REVIEW_ENDING =
  "Ask the user to review the javascript tool's engine in project settings: accept the current layers or pick another engine.";

/** A reason without its trailing period, for use inside parentheses. */
function clause(reason: string): string {
  return reason.trim().replace(/\.$/, '');
}

function layerNames(ids: readonly JsLayerId[]): string[] {
  return JS_LAYER_IDS.filter(id => ids.includes(id)).map(id => JS_LAYERS[id].name);
}

export function jsServerModeOnlyMessage(mode: V8EngineMode): string {
  return `JavaScript not run: ${mode} runs only in server mode, since the browser has no Node to host it. Ask the user to run the GremlinOFA server, or to pick QuickJS as the javascript tool's engine in project settings.`;
}

/** No accepted record for this mode: set through an import, an older client, or for another mode. */
export function jsReviewNeededMessage(mode: V8EngineMode): string {
  return `JavaScript not run: this project's engine is set to ${mode}, but its sandbox layers were never accepted in project settings (an import or an older client can set the engine without them). ${REVIEW_ENDING}`;
}

export function jsModeUnavailableMessage(mode: V8EngineMode, reason: string): string {
  return `JavaScript not run: ${mode} isn't available on this server (${clause(reason)}). ${REVIEW_ENDING}`;
}

export interface MissingJsLayer {
  id: JsLayerId;
  /** Why the probe found it off, when it says */
  reason?: string;
}

export function jsLayersDroppedMessage(
  accepted: readonly JsLayerId[],
  missing: readonly MissingJsLayer[]
): string {
  const missingText = JS_LAYER_IDS.flatMap(id => {
    const layer = missing.find(m => m.id === id);
    if (!layer) return [];
    const name = JS_LAYERS[id].name;
    return [layer.reason ? `${name} (${clause(layer.reason)})` : name];
  }).join(', ');
  return `JavaScript not run: the V8 sandbox on this server is weaker than when this project's engine was set up. Set up with: ${layerNames(accepted).join(', ')}. Missing now: ${missingText}. ${REVIEW_ENDING}`;
}

// ---------------------------------------------------------------------------
// Library discovery
// ---------------------------------------------------------------------------

/**
 * `.js` file names directly in `dir`, sorted with `localeCompare`. Empty when
 * the directory is missing or can't be listed: libraries are optional.
 */
export async function listJsLibFiles(adapter: VfsAdapter, dir: string): Promise<string[]> {
  try {
    if (!(await adapter.isDirectory(dir))) return [];
    const entries = await adapter.readDir(dir);
    return entries
      .filter(entry => entry.type === 'file' && entry.name.endsWith('.js'))
      .map(entry => entry.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

/**
 * Read the library scripts a call loads: `/share/lib` first, then `/lib`, each
 * alphabetical, the same files `JsVMContext` loads. A file that can't be read
 * is logged and skipped.
 */
export async function loadJsLibs(
  adapter: VfsAdapter,
  options: { loadShareLib: boolean; loadLib: boolean }
): Promise<JsLibScript[]> {
  const dirs: JsLibScript['dir'][] = [];
  if (options.loadShareLib) dirs.push('/share/lib');
  if (options.loadLib) dirs.push('/lib');

  const scripts: JsLibScript[] = [];
  for (const dir of dirs) {
    for (const name of await listJsLibFiles(adapter, dir)) {
      const filePath = `${dir}/${name}`;
      try {
        scripts.push({ dir, name, code: await adapter.readFile(filePath) });
      } catch (error) {
        console.error('[jsEngine] Failed to read', filePath, ':', error);
      }
    }
  }
  return scripts;
}
