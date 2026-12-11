/**
 * Engine modes, sandbox layers and the accepted-layers record of the
 * `javascript` tool's `engine` option.
 *
 * Lives in `protocol/` because the settings UI needs it too: it renders the
 * layers `getJsEngineSupport` reports and writes the `engineAccepted` record
 * when the user picks a V8 mode. The runtime contract the tool and the server
 * share (`JsEngineRuntime`) is in `services/tools/jsvm/jsEngine.ts`, which
 * re-exports everything here.
 */

export type JsEngineMode = 'quickjs' | 'v8-jail' | 'v8-isolate' | 'v8-unsandboxed';
export type V8EngineMode = Exclude<JsEngineMode, 'quickjs'>;

export const V8_ENGINE_MODES: readonly V8EngineMode[] = ['v8-jail', 'v8-isolate', 'v8-unsandboxed'];
export const JS_ENGINE_MODES: readonly JsEngineMode[] = ['quickjs', ...V8_ENGINE_MODES];

export function isJsEngineMode(value: unknown): value is JsEngineMode {
  return typeof value === 'string' && (JS_ENGINE_MODES as readonly string[]).includes(value);
}

export function isV8EngineMode(value: unknown): value is V8EngineMode {
  return typeof value === 'string' && (V8_ENGINE_MODES as readonly string[]).includes(value);
}

/** Tool option holding the engine mode. */
export const JS_ENGINE_OPTION_ID = 'engine';
/** Tool option holding the accepted-layers record (`<optionId>Accepted`). */
export const JS_ENGINE_ACCEPTED_OPTION_ID = 'engineAccepted';

/** `capability` of the engine option's V8 choices: `jsEngine:<mode>`. */
const CAPABILITY_PREFIX = 'jsEngine:';

export function jsEngineCapability(mode: V8EngineMode): string {
  return `${CAPABILITY_PREFIX}${mode}`;
}

/** The mode a `jsEngine:<mode>` capability names, or null for any other capability. */
export function parseJsEngineCapability(capability: string): V8EngineMode | null {
  if (!capability.startsWith(CAPABILITY_PREFIX)) return null;
  const mode = capability.slice(CAPABILITY_PREFIX.length);
  return isV8EngineMode(mode) ? mode : null;
}

export type JsLayerId =
  | 'isolate'
  | 'namespaces'
  | 'landlock-fs'
  | 'landlock-tcp'
  | 'landlock-signals'
  | 'seccomp'
  | 'separate-uid'
  | 'cgroup';

/** Every layer id, in display order. */
export const JS_LAYER_IDS: readonly JsLayerId[] = [
  'isolate',
  'namespaces',
  'landlock-fs',
  'landlock-tcp',
  'landlock-signals',
  'seccomp',
  'separate-uid',
  'cgroup',
];

export const JS_LAYERS: Readonly<Record<JsLayerId, { name: string; description: string }>> = {
  isolate: {
    name: 'V8 isolate',
    description:
      "Code runs in an isolated-vm isolate, which has no Node bindings. Off when isolated-vm can't load and code runs in node:vm instead.",
  },
  namespaces: {
    name: 'Namespaces',
    description:
      "Own user, mount, pid, net, ipc, uts and cgroup namespaces, a read-only root holding /usr (not /usr/local), /lib and the host's own code, and every Linux capability dropped.",
  },
  'landlock-fs': {
    name: 'Landlock files',
    description:
      'Reads only /usr (not /usr/local), /lib, its own code and the few files a startup trace saw Node open; writes nothing.',
  },
  'landlock-tcp': {
    name: 'Landlock TCP',
    description: 'No TCP bind or connect (Landlock ABI 4 and up).',
  },
  'landlock-signals': {
    name: 'Landlock signals',
    description: 'Cannot signal processes outside the sandbox (Landlock ABI 6 and up).',
  },
  seccomp: {
    name: 'Seccomp',
    description:
      'Denies sockets, exec, ptrace, namespaces, io_uring, bpf and SysV IPC, and signals to any process but itself.',
  },
  'separate-uid': {
    name: 'Separate UID',
    description: "Runs as an unprivileged user that can't read the server's data dir or env file.",
  },
  cgroup: {
    name: 'Cgroup',
    description: 'Memory, task and CPU limits on the engine host alone.',
  },
};

export function isJsLayerId(value: unknown): value is JsLayerId {
  return typeof value === 'string' && (JS_LAYER_IDS as readonly string[]).includes(value);
}

/** One sandbox layer as the probe found it. `reason` and `fix` explain an off layer. */
export interface JsLayerStatus {
  id: JsLayerId;
  on: boolean;
  reason?: string;
  fix?: string[];
}

/**
 * Whether a V8 mode can run here. `layers` lists the layers the mode has when
 * it runs (empty for `v8-unsandboxed`); `notes` are host facts worth showing
 * (Landlock ABI, `ptrace_scope`, ...). An unsupported answer usually has
 * neither, but may carry both to show why (`v8-jail` with no filesystem
 * layer: each one's row says why it's off).
 */
export interface JsEngineSupport {
  supported: boolean;
  reason?: string;
  fix?: string[];
  notes?: string[];
  layers: JsLayerStatus[];
}

export type JsEngineSupportMap = Record<V8EngineMode, JsEngineSupport>;

/**
 * What the user accepted when picking a V8 mode: the layers it had then, or
 * that it was unsupported (which runs QuickJS until the user accepts its
 * layers once it's supported).
 */
export type JsAcceptedRecord =
  | { mode: V8EngineMode; unsupported: true }
  | { mode: V8EngineMode; unsupported: false; layers: JsLayerId[] };

const UNSUPPORTED_MARKER = 'unsupported';

/** `<mode>|<sorted, comma-separated layer ids>` or `<mode>|unsupported`. */
export function formatAcceptedRecord(record: JsAcceptedRecord): string {
  if (record.unsupported) return `${record.mode}|${UNSUPPORTED_MARKER}`;
  const layers = [...new Set(record.layers)].sort();
  return `${record.mode}|${layers.join(',')}`;
}

/** Parse an `engineAccepted` value; null when it isn't a well-formed record. */
export function parseAcceptedRecord(value: unknown): JsAcceptedRecord | null {
  if (typeof value !== 'string') return null;
  const separator = value.indexOf('|');
  if (separator < 0) return null;
  const mode = value.slice(0, separator);
  const rest = value.slice(separator + 1);
  if (!isV8EngineMode(mode)) return null;
  if (rest === UNSUPPORTED_MARKER) return { mode, unsupported: true };
  if (rest === '') return { mode, unsupported: false, layers: [] };
  const ids = rest.split(',');
  if (!ids.every(isJsLayerId)) return null;
  return { mode, unsupported: false, layers: [...new Set(ids)] };
}

/** The record a pick of `mode` stores, given what the probe reported for it. */
export function acceptedRecordFromSupport(
  mode: V8EngineMode,
  support: JsEngineSupport
): JsAcceptedRecord {
  if (!support.supported) return { mode, unsupported: true };
  return {
    mode,
    unsupported: false,
    layers: support.layers.filter(layer => layer.on).map(layer => layer.id),
  };
}
