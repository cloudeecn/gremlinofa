/**
 * File history commands shared by the filesystem and memory tools: `history`,
 * `view` with a `version`, `diff` and `restore`. Each tool turns them on with
 * its `fileHistory` option and hands in paths it has already normalized.
 *
 * A version argument is an integer: positive is a version number as
 * `history` lists it, negative counts back through the stored versions from
 * the current one (-1 is the one before current, like git's HEAD~1), 0 is
 * current. Every response names the version it resolved to, so a model that
 * read -1 as "the latest" sees the mix-up in the header.
 */

import type { ToolInputSchema, ToolResult } from '../../protocol/types';
import type { VfsAdapter } from '../vfs/vfsAdapter';
import { VfsError, base64ToBuffer } from '../vfs';
import type { ReadFileResult, VersionInfo } from '../vfs';
import {
  computeLcsDiff,
  formatUnifiedDiff,
  getDiffStats,
  type DiffLine,
} from '../../protocol/lcsDiff';
import { formatSize, formatViewContent } from '../../engine/lib/formatFileContent';

const MAX_LINE_COUNT = 999999;
const DEFAULT_HISTORY_LIMIT = 20;

export type HistoryCommand = 'history' | 'diff' | 'restore';

const HISTORY_COMMANDS: readonly string[] = ['history', 'diff', 'restore'];

export function isHistoryCommand(command: string): command is HistoryCommand {
  return HISTORY_COMMANDS.includes(command);
}

export interface HistoryInput {
  command: HistoryCommand | 'view';
  version?: number;
  to_version?: number;
  limit?: number;
  view_range?: [number, number];
}

/** Input checks the JSON schema can't enforce. Null when the input is usable. */
export function validateHistoryInput(input: Record<string, unknown>): string | null {
  for (const key of ['version', 'to_version'] as const) {
    if (input[key] !== undefined && !Number.isInteger(input[key])) {
      return `Error: ${key} must be an integer`;
    }
  }
  if (input.command === 'restore' && input.version === undefined) {
    return 'Error: version is required for restore command';
  }
  if (
    input.limit !== undefined &&
    (!Number.isInteger(input.limit) || (input.limit as number) < 1)
  ) {
    return 'Error: limit must be a positive integer';
  }
  return null;
}

// ============================================================================
// Tool definition pieces
// ============================================================================

export const FILE_HISTORY_OPTION_ID = 'fileHistory';

/** Schema properties both tools add when `fileHistory` is on. */
const FILE_HISTORY_SCHEMA_PROPERTIES = {
  version: {
    type: 'integer',
    description:
      'For view, diff and restore. A version number from the history command, or a negative number counting back from the current version (-1 is the version before the current one). view: omit for the current version. diff: the older side, default -1. restore: required.',
  },
  to_version: {
    type: 'integer',
    description: 'For diff: the newer side, numbered like version. Default: the current version.',
  },
  limit: {
    type: 'integer',
    description: `For history: how many versions to list, newest first. Default ${DEFAULT_HISTORY_LIMIT}.`,
  },
};

/** Copy of `schema` with the history commands and properties added. */
export function withHistorySchema(schema: ToolInputSchema): ToolInputSchema {
  const properties = schema.properties as Record<string, Record<string, unknown>>;
  const command = properties.command;
  return {
    ...schema,
    properties: {
      ...properties,
      command: { ...command, enum: [...(command.enum as string[]), ...HISTORY_COMMANDS] },
      ...FILE_HISTORY_SCHEMA_PROPERTIES,
    },
  };
}

/** Description sentences for the history commands, one per line. */
export const FILE_HISTORY_DESCRIPTION_LINES = [
  "The history command lists a file's stored versions, newest first, with timestamps and sizes.",
  'Pass version to view to read a past version: a positive number is a version number from history, a negative number counts back from the current version (-1 is the one before current).',
  'The diff command shows a unified diff between version (default -1) and to_version (default current).',
  'The restore command makes a past version current again by saving it as a new version; nothing is removed from history.',
  'History follows a file across renames; a deleted file has none.',
];

// ============================================================================
// Timestamps
// ============================================================================

/** `+08:00` style offset for minutes east of UTC. */
export function formatUtcOffset(offsetMinutes: number): string {
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  const hours = String(Math.floor(abs / 60)).padStart(2, '0');
  const minutes = String(abs % 60).padStart(2, '0');
  return `${sign}${hours}:${minutes}`;
}

/**
 * `YYYY-MM-DD HH:mm:ss` at a fixed UTC offset. One offset (the one in effect
 * now) for every row, so a listing that spans a DST change still sorts and
 * compares as written.
 */
export function formatTimestamp(ms: number, offsetMinutes: number): string {
  const shifted = new Date(ms + offsetMinutes * 60_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} ` +
    `${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}`
  );
}

function localOffsetMinutes(): number {
  return -new Date().getTimezoneOffset();
}

/** Timestamp with its offset, for one-off mentions outside the history table. */
function formatStamp(ms: number): string {
  const offset = localOffsetMinutes();
  return `${formatTimestamp(ms, offset)} ${formatUtcOffset(offset)}`;
}

// ============================================================================
// Version resolution
// ============================================================================

/** A refusal the model should read; becomes an `isError` result. */
class HistoryError extends Error {}

interface FileHistory {
  path: string;
  /** Version number of the live file. */
  current: number;
  /** Last write to the live file. */
  updatedAt: number;
  /** Stored versions, oldest first. Normally includes `current`. */
  versions: VersionInfo[];
  /**
   * Index of `current` in `versions`, or `versions.length` when the live
   * version isn't stored (a server-mode file edited outside the app), so
   * -1 still means "the newest version before the live one".
   */
  currentIndex: number;
}

interface ResolvedVersion {
  version: number;
  createdAt: number;
  isCurrent: boolean;
  /** Stored versions between this one and current; 0 for current. */
  stepsBack: number;
}

async function loadHistory(adapter: VfsAdapter, path: string): Promise<FileHistory> {
  if (await adapter.isDirectory(path)) {
    throw new HistoryError(`Error: ${path} is a directory; file history works on files only.`);
  }
  const meta = await adapter.getFileMeta(path);
  if (!meta) {
    throw new HistoryError(`The path ${path} does not exist. Please provide a valid path.`);
  }
  const fileId = await adapter.getFileId(path);
  const versions = fileId ? await adapter.listVersions(fileId) : [];
  versions.sort((a, b) => a.version - b.version);

  const found = versions.findIndex(v => v.version === meta.version);
  return {
    path,
    current: meta.version,
    updatedAt: meta.updatedAt,
    versions,
    currentIndex: found >= 0 ? found : versions.length,
  };
}

function resolveVersion(history: FileHistory, ref: number): ResolvedVersion {
  const { path, current, versions, currentIndex } = history;
  if (versions.length === 0) {
    throw new HistoryError(
      `Error: ${path} has no stored versions yet. Files created outside the app get history from their first edit through it.`
    );
  }
  const oldest = versions[0].version;

  let index: number;
  if (ref === 0 || ref === current) {
    index = currentIndex;
  } else if (ref > 0) {
    index = versions.findIndex(v => v.version === ref);
    if (index < 0) {
      if (ref > current) {
        throw new HistoryError(
          `Error: v${ref} does not exist; the current version is v${current}.`
        );
      }
      if (ref < oldest) {
        throw new HistoryError(
          `Error: v${ref} is no longer stored (compaction removed it); the oldest stored version is v${oldest}.`
        );
      }
      throw new HistoryError(
        `Error: v${ref} is not stored. Use the history command to list stored versions.`
      );
    }
  } else {
    index = currentIndex + ref;
    if (index < 0) {
      throw new HistoryError(
        currentIndex === 0
          ? `Error: ${path} has no versions before the current one (v${current}).`
          : `Error: version ${ref} goes past the oldest stored version, v${oldest} (${currentIndex} back).`
      );
    }
  }

  if (index === versions.length) {
    return { version: current, createdAt: history.updatedAt, isCurrent: true, stepsBack: 0 };
  }
  const info = versions[index];
  return {
    version: info.version,
    createdAt: info.createdAt,
    isCurrent: info.version === current,
    stepsBack: currentIndex - index,
  };
}

/** `v12 (2026-12-08 09:02:44 +08:00, 2 versions before current v14)` */
function describeVersion(resolved: ResolvedVersion, current: number): string {
  const stamp = formatStamp(resolved.createdAt);
  if (resolved.isCurrent) return `v${resolved.version} (current, ${stamp})`;
  const back = resolved.stepsBack === 1 ? '1 version' : `${resolved.stepsBack} versions`;
  return `v${resolved.version} (${stamp}, ${back} before current v${current})`;
}

/** Content of a resolved version; the live file for current, so edits made outside the app count. */
async function readResolved(
  adapter: VfsAdapter,
  path: string,
  resolved: ResolvedVersion
): Promise<ReadFileResult> {
  if (resolved.isCurrent) return adapter.readFileWithMeta(path);
  const file = await adapter.readVersion(path, resolved.version);
  if (!file) {
    throw new HistoryError(
      `Error: v${resolved.version} of ${path} is no longer stored. Use the history command to list stored versions.`
    );
  }
  return file;
}

function binarySize(file: ReadFileResult): number {
  return file.buffer?.byteLength ?? file.content.length;
}

// ============================================================================
// Commands
// ============================================================================

async function handleHistory(adapter: VfsAdapter, path: string, limit?: number): Promise<string> {
  const history = await loadHistory(adapter, path);
  const { versions, current } = history;
  if (versions.length === 0) {
    return `${path} has no stored versions yet (current: v${current}). Files created outside the app get history from their first edit through it.`;
  }

  const offset = localOffsetMinutes();
  const count = versions.length;
  const summary = `History of ${path}: current v${current}, ${count} stored version${count === 1 ? '' : 's'}${count > 1 ? `, oldest v${versions[0].version}` : ''}.`;
  const clock = `Times are UTC${formatUtcOffset(offset)}; now ${formatTimestamp(Date.now(), offset)}.`;

  const shown = versions.slice(-(limit ?? DEFAULT_HISTORY_LIMIT)).reverse();
  const labelWidth = Math.max(...shown.map(v => `v${v.version}`.length));
  const sizeWidth = Math.max(...shown.map(v => formatSize(v.size).length));
  const rows = shown.map(v => {
    const row = `${`v${v.version}`.padEnd(labelWidth)}  ${formatTimestamp(v.createdAt, offset)}  ${formatSize(v.size).padStart(sizeWidth)}`;
    return v.version === current ? `${row}  current` : row;
  });

  const hidden = count - shown.length;
  if (hidden > 0) {
    rows.push(
      `(${hidden} older version${hidden === 1 ? '' : 's'} not shown; raise limit to list them)`
    );
  }
  return [summary, clock, ...rows].join('\n');
}

async function handleViewVersion(
  adapter: VfsAdapter,
  path: string,
  version: number,
  viewRange?: [number, number],
  noLineNumbers?: boolean
): Promise<ToolResult> {
  const history = await loadHistory(adapter, path);
  const resolved = resolveVersion(history, version);
  const file = await readResolved(adapter, path, resolved);
  const which = describeVersion(resolved, history.current);

  if (file.isBinary) {
    return {
      content: `Binary file ${path} at ${which} (${file.mime}):\ndata:${file.mime};base64,${file.content}`,
    };
  }
  if (file.content.split('\n').length > MAX_LINE_COUNT) {
    return {
      content: `File ${path} at v${resolved.version} exceeds maximum line limit of ${MAX_LINE_COUNT} lines.`,
      isError: true,
    };
  }
  const label = noLineNumbers ? '' : ' with line numbers';
  return {
    content: `Here's the content of ${path} at ${which}${label}:\n${formatViewContent(file.content, viewRange, noLineNumbers)}`,
  };
}

/** Lines for diffing; a final newline ends the last line instead of starting an empty one. */
function toDiffLines(content: string): string[] {
  if (content === '') return [];
  const lines = content.split('\n');
  if (content.endsWith('\n')) lines.pop();
  return lines;
}

function lineStats(diff: DiffLine[]): string {
  const { added, removed } = getDiffStats(diff);
  return `+${added} -${removed} lines`;
}

async function handleDiff(
  adapter: VfsAdapter,
  path: string,
  fromRef: number,
  toRef: number
): Promise<ToolResult> {
  const history = await loadHistory(adapter, path);
  const from = resolveVersion(history, fromRef);
  const to = resolveVersion(history, toRef);
  if (from.version === to.version) {
    return { content: `Both sides resolve to v${from.version} of ${path}; nothing to compare.` };
  }

  const [oldFile, newFile] = await Promise.all([
    readResolved(adapter, path, from),
    readResolved(adapter, path, to),
  ]);
  const header = `Diff of ${path}, ${describeVersion(from, history.current)} → ${describeVersion(to, history.current)}`;

  if (oldFile.isBinary || newFile.isBinary) {
    const side = (r: ResolvedVersion, f: ReadFileResult) =>
      f.isBinary
        ? `v${r.version} is binary (${f.mime}, ${formatSize(binarySize(f))})`
        : `v${r.version} is text`;
    return {
      content: `Error: cannot diff binary content in ${path}: ${side(from, oldFile)}, ${side(to, newFile)}. Use view with version to read either side.`,
      isError: true,
    };
  }
  if (oldFile.content === newFile.content) {
    return { content: `${header}: no differences.` };
  }

  const diff = computeLcsDiff(toDiffLines(oldFile.content), toDiffLines(newFile.content));
  const body = formatUnifiedDiff(diff, `${path}@v${from.version}`, `${path}@v${to.version}`);
  const oldEndsWithNewline = oldFile.content.endsWith('\n');
  const newline =
    oldEndsWithNewline === newFile.content.endsWith('\n')
      ? ''
      : `\n(v${from.version} ${oldEndsWithNewline ? 'ends' : 'does not end'} with a newline, v${to.version} ${oldEndsWithNewline ? 'does not' : 'does'}.)`;
  return { content: `${header}, ${lineStats(diff)}:\n${body}${newline}` };
}

async function handleRestore(
  adapter: VfsAdapter,
  path: string,
  version: number
): Promise<ToolResult> {
  const history = await loadHistory(adapter, path);
  const target = resolveVersion(history, version);
  if (target.isCurrent) {
    return {
      content: `v${target.version} is already the current version of ${path}; nothing restored.`,
    };
  }

  const [restored, live] = await Promise.all([
    readResolved(adapter, path, target),
    adapter.readFileWithMeta(path),
  ]);
  if (restored.isBinary === live.isBinary && restored.content === live.content) {
    return {
      content: `v${target.version} has the same content as the current version v${history.current} of ${path}; nothing restored.`,
    };
  }

  await adapter.writeFile(
    path,
    restored.isBinary ? (restored.buffer ?? base64ToBuffer(restored.content)) : restored.content
  );

  const meta = await adapter.getFileMeta(path);
  const stats =
    restored.isBinary || live.isBinary
      ? ''
      : ` (${lineStats(computeLcsDiff(toDiffLines(live.content), toDiffLines(restored.content)))} vs v${history.current})`;
  const nowCurrent = meta
    ? `Current is now v${meta.version}${stats}`
    : `Saved as a new version${stats}`;
  return {
    content: `Restored ${path} to the content of v${target.version} (${formatStamp(target.createdAt)}). ${nowCurrent}; v${history.current} is still in history.`,
  };
}

/**
 * Run a history command, or `view` with a `version`, on an already
 * normalized path. Refusals come back as `isError` results; VFS errors the
 * model can act on are translated, anything else propagates.
 */
export async function runHistoryCommand(
  adapter: VfsAdapter,
  path: string,
  input: HistoryInput,
  noLineNumbers?: boolean
): Promise<ToolResult> {
  try {
    switch (input.command) {
      case 'history':
        return { content: await handleHistory(adapter, path, input.limit) };
      case 'view':
        return await handleViewVersion(
          adapter,
          path,
          input.version ?? 0,
          input.view_range,
          noLineNumbers
        );
      case 'diff':
        return await handleDiff(adapter, path, input.version ?? -1, input.to_version ?? 0);
      case 'restore':
        return await handleRestore(adapter, path, input.version!);
    }
  } catch (error) {
    if (error instanceof HistoryError) return { content: error.message, isError: true };
    if (error instanceof VfsError) {
      if (error.code === 'PATH_NOT_FOUND' || error.code === 'IS_DELETED') {
        return {
          content: `The path ${path} does not exist. Please provide a valid path.`,
          isError: true,
        };
      }
      if (error.code === 'NOT_A_FILE') {
        return {
          content: `Error: ${path} is a directory; file history works on files only.`,
          isError: true,
        };
      }
      if (error.code === 'READONLY') return { content: `Error: ${error.message}`, isError: true };
    }
    throw error;
  }
}
