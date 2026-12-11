/**
 * Engine-neutral host half of the JavaScript tool's `fs` global.
 *
 * Each engine marshals guest arguments into plain values and calls the
 * `FsOps` function this module builds. Every rule that decides an outcome
 * lives here: missing-argument checks, `writeFile` / `appendFile` data types,
 * `rm` targets, option flags, readonly `/memories`, the namespace `readonly`
 * flag of `stat`, and `VfsError` → errno text. QuickJS (`FsBridge`) and the V8
 * engine host therefore reject with byte-identical messages.
 *
 * Argument conventions, positional per op:
 * - `undefined` is a missing argument. Required ones are checked in order
 *   before any other argument is read, so an engine may pass any defined
 *   placeholder for arguments it skipped converting.
 * - Paths are strings; anything else goes through `String()`. QuickJS converts
 *   with the guest's ToString before calling, so this is only a fallback.
 * - Binary data is an `ArrayBuffer`, or an object whose `buffer` is one. A
 *   typed array therefore writes its whole underlying buffer, not just its
 *   view, which is what the QuickJS bridge has always done.
 * - Option bags are plain objects; flags are read with `Boolean()`, and a
 *   non-object bag means every flag is off.
 *
 * The returned promise never rejects: unexpected errors become
 * `{ ok: false, error: message }`, the text the QuickJS event loop used to
 * build from a thrown error.
 */

import type { VfsAdapter } from '../../vfs/vfsAdapter';
import { VfsError, isNamespacedReadonly } from '../../vfs';
import { isMemoriesPath } from '../memoryTool';

export type FsOpName =
  | 'readFile'
  | 'writeFile'
  | 'appendFile'
  | 'exists'
  | 'mkdir'
  | 'readdir'
  | 'unlink'
  | 'rmdir'
  | 'rm'
  | 'rename'
  | 'stat';

export const FS_OP_NAMES: readonly FsOpName[] = [
  'readFile',
  'writeFile',
  'appendFile',
  'exists',
  'mkdir',
  'readdir',
  'unlink',
  'rmdir',
  'rm',
  'rename',
  'stat',
];

export function isFsOpName(name: unknown): name is FsOpName {
  return typeof name === 'string' && (FS_OP_NAMES as readonly string[]).includes(name);
}

/**
 * Outcome of one fs call. `isArrayBuffer` marks a `readFile` result the
 * engine must hand to the guest as an `ArrayBuffer`.
 */
export type FsOpResult =
  { ok: true; value: unknown; isArrayBuffer?: boolean } | { ok: false; error: string };

export type FsOps = (op: FsOpName, args: readonly unknown[]) => Promise<FsOpResult>;

export interface FsBridgeOptions {
  /** Caller's VFS namespace; only affects the `readonly` flag `stat()` reports for /share */
  namespace?: string;
  /** Allow writes under /memories (the javascript tool's `memoriesWritable` option) */
  memoriesWritable?: boolean;
}

/** Shape of the value `fs.stat()` resolves to. `mtime` is ms since the epoch. */
export interface FsStatValue {
  isFile: boolean;
  isDirectory: boolean;
  size: number;
  readonly: boolean;
  mtime: number;
  isBinary: boolean;
  mime: string;
}

/** Required arguments per op, in call order; named in the missing-argument text. */
const REQUIRED_ARGS: Record<FsOpName, readonly string[]> = {
  readFile: ['path'],
  writeFile: ['path', 'data'],
  appendFile: ['path', 'data'],
  exists: ['path'],
  mkdir: ['path'],
  readdir: ['path'],
  unlink: ['path'],
  rmdir: ['path'],
  rm: ['path'],
  rename: ['oldPath', 'newPath'],
  stat: ['path'],
};

/** Failures beyond the first that an `rm` error names before summarizing. */
const RM_LISTED_FAILURES = 5;

function vfsErrorToErrno(error: VfsError, path: string): string {
  switch (error.code) {
    case 'PATH_NOT_FOUND':
    case 'IS_DELETED':
      return `ENOENT: no such file or directory, '${path}'`;
    case 'FILE_EXISTS':
    case 'DIR_EXISTS':
    case 'DESTINATION_EXISTS':
      return `EEXIST: file already exists, '${path}'`;
    case 'NOT_A_FILE':
      return `EISDIR: illegal operation on a directory, '${path}'`;
    case 'NOT_A_DIRECTORY':
      return `ENOTDIR: not a directory, '${path}'`;
    case 'DIR_NOT_EMPTY':
      return `ENOTEMPTY: directory not empty, '${path}'`;
    case 'INVALID_PATH':
    case 'INVALID_LINE':
    case 'INVALID_QUERY':
      return `EINVAL: invalid argument, '${path}'`;
    case 'STRING_NOT_FOUND':
    case 'STRING_NOT_UNIQUE':
      // str_replace codes; no fs op produces them
      return `EIO: ${error.message}`;
    case 'BINARY_FILE':
      return `EINVAL: binary file, '${path}'`;
    case 'READONLY':
      return `EROFS: read-only file system, '${path}'`;
    case 'IO_ERROR':
      return error.message; // already errno-styled
    default:
      return `EIO: ${error.message}`;
  }
}

function isArrayBuffer(candidate: unknown): candidate is ArrayBuffer {
  // Tag check instead of instanceof: buffers from another realm count too
  return Object.prototype.toString.call(candidate) === '[object ArrayBuffer]';
}

function toPath(arg: unknown): string {
  return typeof arg === 'string' ? arg : String(arg);
}

function readBooleanOption(options: unknown, name: string): boolean {
  if (typeof options !== 'object' || options === null) return false;
  return Boolean((options as Record<string, unknown>)[name]);
}

/** `writeFile` data as the adapter takes it, or undefined for an unsupported type. */
function toWriteData(data: unknown): string | ArrayBuffer | undefined {
  if (isArrayBuffer(data)) return data;
  if (typeof data === 'object' && data !== null) {
    const buffer = (data as { buffer?: unknown }).buffer;
    if (isArrayBuffer(buffer)) return buffer;
  }
  if (typeof data === 'string') return data;
  return undefined;
}

/** Run an adapter call, mapping a `VfsError` to its errno text for `path`. Other errors propagate. */
async function mapVfsError(path: string, call: () => Promise<FsOpResult>): Promise<FsOpResult> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof VfsError) {
      return { ok: false, error: vfsErrorToErrno(error, path) };
    }
    throw error;
  }
}

const DONE: FsOpResult = { ok: true, value: undefined };

export function createFsOps(adapter: VfsAdapter, options: FsBridgeOptions = {}): FsOps {
  const namespace = options.namespace;
  const memoriesWritable = options.memoriesWritable === true;

  /** Writes and deletes to readonly paths fail with EROFS */
  const isReadonly = (path: string): boolean => !memoriesWritable && isMemoriesPath(path);

  const rmPaths = async (
    paths: string[],
    recursive: boolean,
    force: boolean
  ): Promise<FsOpResult> => {
    const errors: Array<string | undefined> = new Array(paths.length);
    const sendIndexes: number[] = [];
    paths.forEach((path, i) => {
      if (isReadonly(path)) {
        errors[i] = `EROFS: read-only file system, rm '${path}'`;
      } else {
        sendIndexes.push(i);
      }
    });

    if (sendIndexes.length > 0) {
      const failure = await mapVfsError(paths[sendIndexes[0]], async () => {
        const results = await adapter.deletePaths(
          sendIndexes.map(i => paths[i]),
          recursive
        );
        results.forEach((outcome, k) => {
          if (!outcome.error) return;
          const notFound =
            outcome.error.code === 'PATH_NOT_FOUND' || outcome.error.code === 'IS_DELETED';
          if (force && notFound) return;
          const index = sendIndexes[k];
          errors[index] = vfsErrorToErrno(
            new VfsError(outcome.error.message, outcome.error.code),
            paths[index]
          );
        });
        return DONE;
      });
      if (!failure.ok) return failure;
    }

    const failedIndexes = paths.flatMap((_, i) => (errors[i] ? [i] : []));
    if (failedIndexes.length === 0) return DONE;

    let message = errors[failedIndexes[0]]!;
    if (failedIndexes.length > 1) {
      const others = failedIndexes
        .slice(1, 1 + RM_LISTED_FAILURES)
        .map(i => `'${paths[i]}'`)
        .join(', ');
      const unlisted = failedIndexes.length - 1 - RM_LISTED_FAILURES;
      const tail = unlisted > 0 ? ` and ${unlisted} more` : '';
      message += ` (also failed: ${others}${tail})`;
    }
    return { ok: false, error: message };
  };

  const handlers: Record<FsOpName, (args: readonly unknown[]) => Promise<FsOpResult>> = {
    // Without an encoding: an ArrayBuffer (text files UTF-8 encoded). With
    // one: a string (binary files decoded with that encoding).
    readFile: async ([pathArg, encodingArg]) => {
      const path = toPath(pathArg);
      const encoding = encodingArg === undefined ? undefined : String(encodingArg);
      return mapVfsError(path, async () => {
        const file = await adapter.readFileWithMeta(path);
        if (file.isBinary) {
          if (encoding) {
            return { ok: true, value: new TextDecoder(encoding).decode(file.buffer!) };
          }
          return { ok: true, value: file.buffer!, isArrayBuffer: true };
        }
        if (encoding) {
          return { ok: true, value: file.content };
        }
        return {
          ok: true,
          value: new TextEncoder().encode(file.content).buffer,
          isArrayBuffer: true,
        };
      });
    },

    // Strict Node behavior: string or buffer only, no silent stringify.
    // Missing parent directories are created; options are ignored.
    writeFile: async ([pathArg, dataArg]) => {
      const path = toPath(pathArg);
      const data = toWriteData(dataArg);
      if (data === undefined) {
        return {
          ok: false,
          error: `EINVAL: invalid argument, data must be string or buffer, '${path}'`,
        };
      }
      if (isReadonly(path)) {
        return { ok: false, error: `EROFS: read-only file system, write '${path}'` };
      }
      return mapVfsError(path, async () => {
        await adapter.writeFile(path, data);
        return DONE;
      });
    },

    // Text only. One backend call, so concurrent appenders can't lose each
    // other's writes; creates the file and missing parents.
    appendFile: async ([pathArg, dataArg]) => {
      const path = toPath(pathArg);
      if (typeof dataArg !== 'string') {
        return {
          ok: false,
          error: `EINVAL: invalid argument, appendFile data must be a string, '${path}'`,
        };
      }
      if (isReadonly(path)) {
        return { ok: false, error: `EROFS: read-only file system, append '${path}'` };
      }
      return mapVfsError(path, async () => {
        await adapter.appendFile(path, dataArg);
        return DONE;
      });
    },

    // Adapter errors keep their raw message here (no errno mapping), as the
    // QuickJS bridge always reported them.
    exists: async ([pathArg]) => ({ ok: true, value: await adapter.exists(toPath(pathArg)) }),

    // Missing parents are always created; `recursive` also makes an existing
    // directory a no-op instead of EEXIST.
    mkdir: async ([pathArg, optionsArg]) => {
      const path = toPath(pathArg);
      const recursive = readBooleanOption(optionsArg, 'recursive');
      if (isReadonly(path)) {
        return { ok: false, error: `EROFS: read-only file system, mkdir '${path}'` };
      }
      return mapVfsError(path, async () => {
        await adapter.mkdir(path, { recursive });
        return DONE;
      });
    },

    readdir: async ([pathArg]) => {
      const path = toPath(pathArg);
      return mapVfsError(path, async () => {
        const entries = await adapter.readDir(path);
        return { ok: true, value: entries.map(entry => entry.name) };
      });
    },

    unlink: async ([pathArg]) => {
      const path = toPath(pathArg);
      if (isReadonly(path)) {
        return { ok: false, error: `EROFS: read-only file system, unlink '${path}'` };
      }
      return mapVfsError(path, async () => {
        await adapter.deleteFile(path);
        return DONE;
      });
    },

    // Always recursive
    rmdir: async ([pathArg]) => {
      const path = toPath(pathArg);
      if (isReadonly(path)) {
        return { ok: false, error: `EROFS: read-only file system, rmdir '${path}'` };
      }
      return mapVfsError(path, async () => {
        await adapter.rmdir(path, true);
        return DONE;
      });
    },

    // Node semantics, plus an array form that deletes everything in one
    // backend call. Directories need `recursive`; `force` ignores missing
    // paths. Best-effort: on failure the other paths are still deleted, and
    // the error names the first failure and lists the rest.
    rm: async ([target, optionsArg]) => {
      const paths = typeof target === 'string' ? [target] : target;
      if (!Array.isArray(paths) || !paths.every(p => typeof p === 'string')) {
        return {
          ok: false,
          error: 'EINVAL: invalid argument, rm path must be a string or an array of strings',
        };
      }
      return rmPaths(
        paths as string[],
        readBooleanOption(optionsArg, 'recursive'),
        readBooleanOption(optionsArg, 'force')
      );
    },

    rename: async ([oldPathArg, newPathArg]) => {
      const oldPath = toPath(oldPathArg);
      const newPath = toPath(newPathArg);
      if (isReadonly(oldPath)) {
        return { ok: false, error: `EROFS: read-only file system, rename '${oldPath}'` };
      }
      if (isReadonly(newPath)) {
        return { ok: false, error: `EROFS: read-only file system, rename '${newPath}'` };
      }
      return mapVfsError(oldPath, async () => {
        await adapter.rename(oldPath, newPath);
        return DONE;
      });
    },

    stat: async ([pathArg]) => {
      const path = toPath(pathArg);
      return mapVfsError(path, async () => {
        const st = await adapter.stat(path);
        const value: FsStatValue = {
          isFile: st.isFile,
          isDirectory: st.isDirectory,
          size: st.size,
          readonly: isReadonly(path) || isNamespacedReadonly(path, namespace),
          mtime: st.updatedAt,
          isBinary: st.isBinary,
          mime: st.mime,
        };
        return { ok: true, value };
      });
    },
  };

  return async (op, args) => {
    if (!isFsOpName(op)) {
      return { ok: false, error: `ENOSYS: function not implemented, fs.${String(op)}` };
    }
    const missing = REQUIRED_ARGS[op].find((_, i) => args[i] === undefined);
    if (missing) {
      return { ok: false, error: `EINVAL: missing required argument '${missing}' for fs.${op}` };
    }
    try {
      return await handlers[op](args);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };
}
