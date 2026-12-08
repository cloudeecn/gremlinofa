/**
 * The two places a project's files can live, read into one shape:
 *
 * - the encrypted `vfs_*` tables (worker mode, or server mode with VFS_MODE=encrypted)
 * - a vfsEngine directory on disk (server mode's filesystem VFS, or a VFS server's data dir)
 */

import { isUtf8 } from 'node:buffer';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { EncryptionCore } from '../../src/shared/services/encryption/encryptionCore';
import type { VfsFile, VfsNode, VfsTree, VfsVersion } from '../../src/shared/protocol/types/index';
import { Tables } from '../../src/shared/services/storage/StorageAdapter';
import { getFileMeta, getVersion, isVersionDir, listVersions } from '../../src/server/vfsEngine';
import type { RecordRow, RecordSource } from './recordSource';

export interface VfsExportVersion {
  version: number;
  createdAt: number;
  content: Buffer;
}

export interface VfsExportFile {
  kind: 'file';
  /** Relative to the project root, `/`-separated, no leading slash. */
  path: string;
  isBinary: boolean;
  mime?: string;
  createdAt: number;
  /** When the current content was written. */
  updatedAt: number;
  /** Current version number; 0 for a disk file that never had history. */
  version: number;
  content: Buffer;
  /** Versions older than the current one, ascending. */
  versions: VfsExportVersion[];
}

export interface VfsExportDir {
  kind: 'dir';
  path: string;
  updatedAt: number;
}

export type VfsExportEntry = VfsExportFile | VfsExportDir;

/** Things the export could not carry over, or carried over with a caveat. */
export interface VfsReport {
  /** Soft-deleted files left out. */
  deleted: number;
  /** Orphaned files (displaced by a rename or a type change) left out. */
  orphans: number;
  /** Dot-prefixed paths: exported, but the filesystem VFS hides them from listings. */
  hidden: string[];
  /** Entries skipped, with the reason. */
  problems: string[];
}

export function emptyVfsReport(): VfsReport {
  return { deleted: 0, orphans: 0, hidden: [], problems: [] };
}

export interface VfsReadOptions {
  /**
   * The versioned layouts keep history in `.{name}.ver` directories, so a
   * file or folder with such a name cannot be written there.
   */
  rejectVersionDirNames: boolean;
}

export async function decryptRecord<T>(encryption: EncryptionCore, row: RecordRow): Promise<T> {
  return JSON.parse(await encryption.decryptWithDecompression(row.encryptedData)) as T;
}

/** Names come out of a database, and they become paths on disk. */
function unusableNameReason(name: string, options: VfsReadOptions): string | null {
  if (name === '' || name === '.' || name === '..' || /[/\0]/.test(name)) {
    return 'not a usable file name';
  }
  if (options.rejectVersionDirNames && isVersionDir(name)) {
    return 'collides with a version directory name';
  }
  return null;
}

function countFiles(node: VfsNode): number {
  if (node.type === 'file') return 1;
  return Object.values(node.children ?? {}).reduce((total, child) => total + countFiles(child), 0);
}

function sortedEntries<T>(record: Record<string, T>): Array<[string, T]> {
  return Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Walk the project's tree record and yield every live file and directory.
 * A directory is yielded before its contents.
 */
export async function* tableVfsEntries(
  source: RecordSource,
  encryption: EncryptionCore,
  treeRow: RecordRow,
  options: VfsReadOptions,
  report: VfsReport
): AsyncGenerator<VfsExportEntry> {
  const tree = await decryptRecord<VfsTree>(encryption, treeRow);
  report.orphans += tree.orphans?.length ?? 0;

  async function loadFile(nodePath: string, node: VfsNode): Promise<VfsExportFile | null> {
    const fileRow = node.fileId ? source.get(Tables.VFS_FILES, node.fileId) : undefined;
    if (!node.fileId || !fileRow) {
      report.problems.push(`${nodePath}: tree entry has no stored content, skipped`);
      return null;
    }
    const file = await decryptRecord<VfsFile>(encryption, fileRow);
    const isBinary = node.isBinary === true;
    const decode = (stored: string) => Buffer.from(stored, isBinary ? 'base64' : 'utf8');

    const versions: VfsExportVersion[] = [];
    for (const versionRow of source.byParent(Tables.VFS_VERSIONS, node.fileId)) {
      const stored = await decryptRecord<VfsVersion>(encryption, versionRow);
      if (stored.version >= file.version) continue;
      versions.push({
        version: stored.version,
        createdAt: stored.createdAt,
        content: decode(stored.content),
      });
    }
    versions.sort((a, b) => a.version - b.version);

    return {
      kind: 'file',
      path: nodePath,
      isBinary,
      mime: node.mime,
      createdAt: file.createdAt,
      updatedAt: file.updatedAt,
      version: file.version,
      content: decode(file.content),
      versions,
    };
  }

  async function* walk(
    children: Record<string, VfsNode>,
    parentPath: string
  ): AsyncGenerator<VfsExportEntry> {
    for (const [name, node] of sortedEntries(children)) {
      const nodePath = parentPath ? `${parentPath}/${name}` : name;
      if (node.deleted) {
        report.deleted += countFiles(node);
        continue;
      }
      const unusable = unusableNameReason(name, options);
      if (unusable) {
        report.problems.push(`${nodePath}: ${unusable}, skipped`);
        continue;
      }
      if (name.startsWith('.')) report.hidden.push(nodePath);
      if (node.type === 'dir') {
        yield { kind: 'dir', path: nodePath, updatedAt: node.updatedAt };
        yield* walk(node.children ?? {}, nodePath);
      } else {
        const file = await loadFile(nodePath, node);
        if (file) yield file;
      }
    }
  }

  yield* walk(tree.children ?? {}, '');
}

/**
 * Walk a vfsEngine project directory. Times come from where the engine reads
 * them: file and version mtimes from `stat`, creation time from `meta.json`.
 */
export async function* diskVfsEntries(
  projectDir: string,
  options: VfsReadOptions,
  report: VfsReport
): AsyncGenerator<VfsExportEntry> {
  async function loadFile(nodePath: string, filePath: string): Promise<VfsExportFile> {
    const [stat, meta, storedVersions, content] = await Promise.all([
      fs.stat(filePath),
      getFileMeta(filePath),
      listVersions(filePath),
      fs.readFile(filePath),
    ]);
    const version = meta?.version ?? 0;
    const versions: VfsExportVersion[] = [];
    for (const stored of storedVersions) {
      if (stored.version >= version) continue;
      const versionContent = await getVersion(filePath, stored.version);
      if (!versionContent) continue;
      versions.push({
        version: stored.version,
        createdAt: stored.createdAt,
        content: versionContent,
      });
    }
    return {
      kind: 'file',
      path: nodePath,
      // The filesystem VFS stores no type; anything that isn't valid UTF-8 is binary.
      isBinary: !isUtf8(content),
      createdAt: meta?.createdAt ?? stat.birthtimeMs,
      updatedAt: stat.mtimeMs,
      version,
      content,
      versions,
    };
  }

  async function* walk(dirPath: string, parentPath: string): AsyncGenerator<VfsExportEntry> {
    const dirents = await fs.readdir(dirPath, { withFileTypes: true });
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const dirent of dirents) {
      // A file's history rides along with the file, not as a folder of its own.
      if (dirent.isDirectory() && isVersionDir(dirent.name)) continue;
      const nodePath = parentPath ? `${parentPath}/${dirent.name}` : dirent.name;
      const fullPath = path.join(dirPath, dirent.name);
      const unusable = unusableNameReason(dirent.name, options);
      if (unusable) {
        report.problems.push(`${nodePath}: ${unusable}, skipped`);
        continue;
      }
      if (dirent.isDirectory()) {
        if (dirent.name.startsWith('.')) report.hidden.push(nodePath);
        const stat = await fs.stat(fullPath);
        yield { kind: 'dir', path: nodePath, updatedAt: stat.mtimeMs };
        yield* walk(fullPath, nodePath);
      } else if (dirent.isFile()) {
        if (dirent.name.startsWith('.')) report.hidden.push(nodePath);
        yield await loadFile(nodePath, fullPath);
      } else {
        report.problems.push(`${nodePath}: not a regular file or directory, skipped`);
      }
    }
  }

  yield* walk(projectDir, '');
}
