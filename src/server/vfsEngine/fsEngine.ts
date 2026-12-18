/**
 * Filesystem operations with path-traversal protection, symlink policy, and
 * versioning integration.
 *
 * Every op resolves the requested path against a {@link VfsContext} that
 * describes:
 *   - the project root,
 *   - the canonical allow-list (project root + extra mounts the deployer wired
 *     via VFS_EXTRA_ROOTS),
 *   - whether symlinks may be followed.
 *
 * The canonical (realpath) path is computed before any FS call, then checked
 * against the allow-list. Symlinks that escape (or any symlink at all when
 * follow is off) are rejected with HTTP 403.
 */

import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { DeletePathResult, VfsErrorCode } from '../../shared/services/vfs/vfsService';
import { isCoveredByDeleted, normalizePath } from '../../shared/engine/lib/vfsPaths';
import { withFileLock } from './fileLock.js';
import * as versioning from './versioning.js';

export { type VersionInfo } from './versioning.js';

export const SAFE_SEGMENT = /^[A-Za-z0-9_]+$/;

function assertSegment(segment: string): void {
  if (!SAFE_SEGMENT.test(segment)) {
    throw new FsError('Path traversal rejected', 403);
  }
}

/**
 * Resolve a project root directory for a (userId, projectId) pair.
 * Rejects userId/projectId values that would escape dataDir.
 */
export function projectRoot(dataDir: string, userId: string, projectId: string): string {
  assertSegment(userId);
  assertSegment(projectId);
  const canonical = path.resolve(dataDir);
  const resolved = path.join(canonical, userId, projectId);
  if (!resolved.startsWith(canonical)) {
    throw new FsError('Path traversal rejected', 403);
  }
  return resolved;
}

export class FsError extends Error {
  status: number;
  /** VFS error code for callers that need more than the HTTP status. */
  code?: VfsErrorCode;
  constructor(message: string, status: number, code?: VfsErrorCode) {
    super(message);
    this.name = 'FsError';
    this.status = status;
    this.code = code;
  }
}

// ============================================================================
// Path resolution
// ============================================================================

export interface VfsContext {
  /** Canonical absolute path to the project root. */
  projectRoot: string;
  /** Canonical absolute paths the project may touch. Always includes projectRoot. */
  allowedRoots: string[];
  /** When false, any symlink in the chain triggers FsError(403). */
  followSymlinks: boolean;
}

export interface ResolveOptions {
  /**
   * When true, the target path is allowed to not exist yet. We realpath the
   * deepest existing ancestor and append the missing tail. This still detects
   * symlinks anywhere up the chain.
   */
  forWrite?: boolean;
}

function containedIn(canonical: string, root: string): boolean {
  if (canonical === root) return true;
  if (!canonical.startsWith(root)) return false;
  return canonical[root.length] === path.sep;
}

function inAllowedRoots(canonical: string, roots: string[]): boolean {
  for (const r of roots) {
    if (containedIn(canonical, r)) return true;
  }
  return false;
}

async function realpathSafe(p: string): Promise<string | null> {
  try {
    return await fs.realpath(p);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw e;
  }
}

async function canonicalForWrite(lexical: string): Promise<string> {
  // Walk up until we find an existing ancestor.
  const segments: string[] = [];
  let current = lexical;
  while (true) {
    const real = await realpathSafe(current);
    if (real !== null) {
      return segments.length === 0 ? real : path.join(real, ...segments.reverse());
    }
    const parent = path.dirname(current);
    if (parent === current) {
      // Reached filesystem root without finding anything — unreachable in
      // practice since '/' always exists. Fall back to lexical.
      return lexical;
    }
    segments.push(path.basename(current));
    current = parent;
  }
}

/**
 * Resolve a user-supplied path to a canonical absolute path, enforcing
 * containment + symlink policy.
 */
export async function resolveCanonicalPath(
  requestedPath: string,
  ctx: VfsContext,
  opts: ResolveOptions = {}
): Promise<string> {
  if (typeof requestedPath !== 'string') {
    throw new FsError('Path must be a string', 400);
  }
  if (requestedPath.includes('\0')) {
    throw new FsError('Path traversal rejected', 403);
  }

  const cleaned = requestedPath.replace(/^\/+/, '');
  const lexical = path.resolve(ctx.projectRoot, cleaned);

  // Lexical containment against the project root, written as the recognized
  // path.relative + '..' barrier so static taint analysis sees the
  // sanitization (and so does a human). Semantics match the old containedIn()
  // check: '..' escapes (and cross-device absolute results) are caught here,
  // before we touch the FS. The realpath-target allow-list check below still
  // backstops symlinks that resolve into VFS_EXTRA_ROOTS.
  const relToRoot = path.relative(ctx.projectRoot, lexical);
  if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
    throw new FsError('Path traversal rejected', 403);
  }

  let canonical: string;
  if (opts.forWrite) {
    canonical = await canonicalForWrite(lexical);
  } else {
    const real = await realpathSafe(lexical);
    canonical = real ?? lexical;
  }

  if (!ctx.followSymlinks && canonical !== lexical) {
    throw new FsError('Symlink encountered; VFS_FOLLOW_SYMLINKS disabled', 403);
  }

  if (!inAllowedRoots(canonical, ctx.allowedRoots)) {
    throw new FsError('Path outside allowed roots', 403);
  }

  await assertFileOrDirectory(canonical, `/${cleaned}`);
  return canonical;
}

/**
 * A VFS path names a regular file, a directory, or nothing yet. Anything else
 * (FIFO, socket, device) is refused here, once for every operation, because
 * opening a FIFO blocks until the other end shows up: a `view` would park a
 * libuv thread, and a write would hold the file lock, forever. One `stat`
 * costs a few µs next to the `realpath` above. A swap to a FIFO between this
 * check and the open still gets through; that takes someone racing us on the
 * host.
 */
async function assertFileOrDirectory(canonical: string, vfsPath: string): Promise<void> {
  let stats: Stats;
  try {
    stats = await fs.stat(canonical);
  } catch {
    return; // Missing or unreadable: the operation itself reports that.
  }
  if (!stats.isFile() && !stats.isDirectory()) {
    throw new FsError(`Not a regular file or directory: ${vfsPath}`, 400, 'NOT_A_FILE');
  }
}

// ============================================================================
// MIME detection
// ============================================================================

const MIME_MAP: Record<string, string> = {
  '.txt': 'text/plain',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.md': 'text/markdown',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.py': 'text/x-python',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
};

export function detectMimeByExtension(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_MAP[ext] ?? 'application/octet-stream';
}

// ============================================================================
// Read operations (no lock)
// ============================================================================

export interface ListedEntry {
  name: string;
  type: 'file' | 'dir';
  size: number;
  mtime: number;
}

export async function ls(ctx: VfsContext, dirPath: string): Promise<ListedEntry[]> {
  return listVisibleEntries(ctx, await resolveCanonicalPath(dirPath, ctx));
}

/**
 * The entries of an already resolved directory that `ls` shows, directories
 * first. Left out:
 * - dotfiles, the `.name.ver/` history dirs among them
 * - symlinks while `followSymlinks` is off: every other operation refuses
 *   them, so listing them would be a lie. With it on, a link to a target
 *   outside the allowed roots still shows and fails on access
 * - anything that, links followed, isn't a regular file or a directory
 *   (FIFO, socket, device), which `resolveCanonicalPath` refuses anyway
 * - entries `stat` fails on (a dangling or looping symlink, a file deleted
 *   mid-listing), instead of failing the whole listing
 */
export async function listVisibleEntries(
  ctx: VfsContext,
  resolvedDir: string
): Promise<ListedEntry[]> {
  const dirents = await fs.readdir(resolvedDir, { withFileTypes: true });
  const listed = await Promise.all(
    dirents.map(async (dirent): Promise<ListedEntry | null> => {
      if (dirent.name.startsWith('.')) return null;
      if (!ctx.followSymlinks && dirent.isSymbolicLink()) return null;
      const fullPath = path.join(resolvedDir, dirent.name);
      let stats: Stats;
      try {
        stats = await fs.stat(fullPath);
      } catch (e) {
        console.debug('[fsEngine] listing skips', fullPath, (e as { code?: string }).code);
        return null;
      }
      if (!stats.isFile() && !stats.isDirectory()) return null;
      return {
        name: dirent.name,
        type: stats.isDirectory() ? 'dir' : 'file',
        size: stats.size,
        mtime: stats.mtimeMs,
      };
    })
  );

  const entries = listed.filter(entry => entry !== null);
  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return entries;
}

export async function stat(
  ctx: VfsContext,
  filePath: string
): Promise<{ size: number; mtime: number; type: 'file' | 'dir' }> {
  const resolved = await resolveCanonicalPath(filePath, ctx);
  const s = await fs.stat(resolved);
  return {
    size: s.size,
    mtime: s.mtimeMs,
    type: s.isDirectory() ? 'dir' : 'file',
  };
}

export async function exists(ctx: VfsContext, filePath: string): Promise<boolean> {
  // resolveCanonicalPath without forWrite falls back to lexical on ENOENT so a
  // missing file still gets the symlink + allow-list check on its parent chain.
  const resolved = await resolveCanonicalPath(filePath, ctx);
  try {
    await fs.access(resolved);
    return true;
  } catch {
    return false;
  }
}

export async function read(ctx: VfsContext, filePath: string): Promise<Buffer> {
  const resolved = await resolveCanonicalPath(filePath, ctx);
  return fs.readFile(resolved);
}

// ============================================================================
// Write operations (locked)
// ============================================================================

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The buffer as text, or null when it isn't valid UTF-8 (the VFS's rule for a binary file). */
export function decodeStrictUtf8(buf: Buffer): string | null {
  try {
    return strictUtf8.decode(buf);
  } catch {
    return null;
  }
}

export async function write(
  ctx: VfsContext,
  filePath: string,
  content: Buffer,
  createOnly: boolean
): Promise<void> {
  const resolved = await resolveCanonicalPath(filePath, ctx, { forWrite: true });
  await withFileLock(resolved, async () => {
    if (createOnly) {
      try {
        await fs.access(resolved);
        throw new FsError('File already exists', 409);
      } catch (e) {
        if (e instanceof FsError) throw e;
        // File doesn't exist — continue
      }
    }

    // Auto-create parent directories
    await fs.mkdir(path.dirname(resolved), { recursive: true });

    if (createOnly) {
      await fs.writeFile(resolved, content);
      await versioning.saveVersion(resolved);
    } else {
      await versioning.writeVersionedFile(resolved, content);
    }
  });
}

export async function rm(ctx: VfsContext, filePath: string): Promise<void> {
  const resolved = await resolveCanonicalPath(filePath, ctx);
  await withFileLock(resolved, async () => {
    await fs.unlink(resolved);
    await versioning.removeVersionDir(resolved);
  });
}

/**
 * Create a directory and any missing parents. An existing directory is a
 * 409 DIR_EXISTS unless `recursive` is set (`mkdir -p`); a file in the way
 * is always 409 FILE_EXISTS.
 */
export async function mkdir(ctx: VfsContext, dirPath: string, recursive = false): Promise<void> {
  const resolved = await resolveCanonicalPath(dirPath, ctx, { forWrite: true });
  try {
    if (recursive) {
      await fs.mkdir(resolved, { recursive: true });
    } else {
      await fs.mkdir(path.dirname(resolved), { recursive: true });
      await fs.mkdir(resolved);
    }
  } catch (e) {
    if ((e as { code?: string }).code !== 'EEXIST') throw e;
    const isDirectory = await fs.stat(resolved).then(
      st => st.isDirectory(),
      () => false
    );
    if (isDirectory) throw new FsError('Directory already exists', 409, 'DIR_EXISTS');
    throw new FsError('File exists at path', 409, 'FILE_EXISTS');
  }
}

export async function rmdir(ctx: VfsContext, dirPath: string): Promise<void> {
  const resolved = await resolveCanonicalPath(dirPath, ctx);
  // Version dirs sit next to their files, so they go with the tree.
  await fs.rm(resolved, { recursive: true, force: true });
}

const DELETE_ERRORS: Record<string, { code: VfsErrorCode; describe: (p: string) => string }> = {
  ENOENT: { code: 'PATH_NOT_FOUND', describe: p => `Path not found: ${p}` },
  ENOTDIR: { code: 'PATH_NOT_FOUND', describe: p => `Path not found: ${p}` },
  EACCES: { code: 'IO_ERROR', describe: p => `EACCES: permission denied, '${p}'` },
  EPERM: { code: 'IO_ERROR', describe: p => `EPERM: operation not permitted, '${p}'` },
  EBUSY: { code: 'IO_ERROR', describe: p => `EBUSY: resource busy or locked, '${p}'` },
};

function toDeleteError(e: unknown, vfsPath: string): NonNullable<DeletePathResult['error']> {
  if (e instanceof FsError) return { code: e.code ?? 'INVALID_PATH', message: e.message };
  const nodeCode = (e as { code?: string }).code;
  const mapped = nodeCode ? DELETE_ERRORS[nodeCode] : undefined;
  if (mapped) return { code: mapped.code, message: mapped.describe(vfsPath) };
  // Never echo raw fs messages — they carry host paths.
  return { code: 'IO_ERROR', message: `${nodeCode ?? 'EIO'}: delete failed, '${vfsPath}'` };
}

async function deleteOne(ctx: VfsContext, vfsPath: string, recursive: boolean): Promise<void> {
  if (vfsPath === '/') throw new FsError('Cannot delete root directory', 400, 'INVALID_PATH');
  const resolved = await resolveCanonicalPath(vfsPath, ctx);
  const st = await fs.stat(resolved);
  if (st.isDirectory()) {
    if (!recursive) throw new FsError(`Is a directory: ${vfsPath}`, 400, 'NOT_A_FILE');
    await fs.rm(resolved, { recursive: true });
    return;
  }
  await withFileLock(resolved, async () => {
    await fs.unlink(resolved);
    await versioning.removeVersionDir(resolved);
  });
}

/**
 * Best-effort batch delete with one result per requested path (see
 * `VfsAdapter.deletePaths`). Paths are VFS paths relative to the project
 * root; a path under one already deleted in this batch counts as deleted.
 */
export async function deletePaths(
  ctx: VfsContext,
  paths: string[],
  recursive: boolean
): Promise<DeletePathResult[]> {
  const deleted = new Set<string>();
  const results: DeletePathResult[] = [];
  for (const requested of paths) {
    const vfsPath = normalizePath(requested);
    if (isCoveredByDeleted(vfsPath, deleted)) {
      results.push({ path: requested });
      continue;
    }
    try {
      await deleteOne(ctx, vfsPath, recursive);
      deleted.add(vfsPath);
      results.push({ path: requested });
    } catch (e) {
      results.push({ path: requested, error: toDeleteError(e, vfsPath) });
    }
  }
  return results;
}

export async function rename(ctx: VfsContext, fromPath: string, toPath: string): Promise<void> {
  const resolvedFrom = await resolveCanonicalPath(fromPath, ctx);
  const resolvedTo = await resolveCanonicalPath(toPath, ctx, { forWrite: true });
  await withFileLock(resolvedFrom, async () => {
    await fs.mkdir(path.dirname(resolvedTo), { recursive: true });
    await fs.rename(resolvedFrom, resolvedTo);
    await versioning.renameVersionDir(resolvedFrom, resolvedTo);
  });
}

// ============================================================================
// Compound operations (locked, atomic read-modify-write)
// ============================================================================

export interface StrReplaceResult {
  editLine: number;
  snippet: string;
}

export async function strReplace(
  ctx: VfsContext,
  filePath: string,
  oldStr: string,
  newStr: string
): Promise<StrReplaceResult> {
  const resolved = await resolveCanonicalPath(filePath, ctx);
  return withFileLock(resolved, async () => {
    const rawBuf = await fs.readFile(resolved);
    const strictText = decodeStrictUtf8(rawBuf);
    const content = strictText ?? rawBuf.toString('utf-8');

    // Count occurrences
    let count = 0;
    let pos = 0;
    while ((pos = content.indexOf(oldStr, pos)) !== -1) {
      count++;
      pos += oldStr.length;
    }

    if (count === 0) {
      throw new FsError('String not found in file', 400);
    }
    if (count > 1) {
      throw new FsError(`String not unique: ${count} occurrences found`, 400);
    }

    const replacePos = content.indexOf(oldStr);
    const editLine = content.substring(0, replacePos).split('\n').length;
    const newContent =
      content.substring(0, replacePos) + newStr + content.substring(replacePos + oldStr.length);

    if (strictText !== null) {
      await versioning.writeVersionedPatch(
        resolved,
        versioning.buildStrReplacePatch(content, replacePos, oldStr, newStr)
      );
    } else {
      await versioning.writeVersionedFile(resolved, newContent);
    }

    // Build snippet around edit line
    const lines = newContent.split('\n');
    const start = Math.max(0, editLine - 1 - 3);
    const end = Math.min(lines.length, editLine + 3);
    const snippet = lines
      .slice(start, end)
      .map((line, i) => `${String(start + i + 1).padStart(6)}\t${line}`)
      .join('\n');

    return { editLine, snippet };
  });
}

export interface InsertResult {
  insertedAt: number;
}

export async function insert(
  ctx: VfsContext,
  filePath: string,
  line: number,
  text: string
): Promise<InsertResult> {
  const resolved = await resolveCanonicalPath(filePath, ctx);
  return withFileLock(resolved, async () => {
    const rawBuf = await fs.readFile(resolved);
    const strictText = decodeStrictUtf8(rawBuf);
    const content = strictText ?? rawBuf.toString('utf-8');
    const lines = content.split('\n');

    if (line < 0 || line > lines.length) {
      throw new FsError(`Invalid line ${line}. Valid range: [0, ${lines.length}]`, 400);
    }

    if (strictText !== null) {
      await versioning.writeVersionedPatch(
        resolved,
        versioning.buildLineInsertPatch(lines, line, text)
      );
    } else {
      const textLines = text.split('\n');
      lines.splice(line, 0, ...textLines);
      await versioning.writeVersionedFile(resolved, lines.join('\n'));
    }

    return { insertedAt: line };
  });
}

export async function append(
  ctx: VfsContext,
  filePath: string,
  text: string
): Promise<{ created: boolean }> {
  const resolved = await resolveCanonicalPath(filePath, ctx, { forWrite: true });
  return withFileLock(resolved, async () => {
    const { created } = await versioning.writeVersionedAppend(resolved, text);
    return { created };
  });
}

// ============================================================================
// Versioning pass-through
// ============================================================================

export async function fileVersions(
  ctx: VfsContext,
  filePath: string
): Promise<versioning.VersionInfo[]> {
  const resolved = await resolveCanonicalPath(filePath, ctx);
  return versioning.listVersions(resolved);
}

export async function fileVersion(
  ctx: VfsContext,
  filePath: string,
  version: number
): Promise<Buffer | null> {
  const resolved = await resolveCanonicalPath(filePath, ctx);
  return versioning.getVersion(resolved, version);
}

export async function readAllFileVersions(
  ctx: VfsContext,
  filePath: string
): Promise<Array<{ version: number; content: string }>> {
  const resolved = await resolveCanonicalPath(filePath, ctx);
  return versioning.readAllVersions(resolved);
}

export async function dropFileVersions(
  ctx: VfsContext,
  filePath: string,
  keepCount: number
): Promise<number> {
  const resolved = await resolveCanonicalPath(filePath, ctx);
  return versioning.dropOldVersions(resolved, keepCount);
}

export async function fileMeta(
  ctx: VfsContext,
  filePath: string
): Promise<{
  version: number;
  createdAt: number;
  size: number;
  mime: string;
} | null> {
  const resolved = await resolveCanonicalPath(filePath, ctx);
  const meta = await versioning.getFileMeta(resolved);
  if (!meta) return null;

  return {
    ...meta,
    mime: detectMimeByExtension(resolved),
  };
}

/**
 * Compact all files in a project: walk the tree and prune old versions.
 * Skips symlinks regardless of follow setting — we're operating on *this*
 * project's storage, not external mounts the user happens to link in.
 */
export async function compact(
  ctx: VfsContext,
  keepCount: number
): Promise<{ filesProcessed: number; versionsDropped: number }> {
  let filesProcessed = 0;
  let versionsDropped = 0;

  async function walk(dir: string) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        filesProcessed++;
        const dropped = await versioning.dropOldVersions(fullPath, keepCount);
        versionsDropped += dropped;
      }
    }
  }

  await walk(ctx.projectRoot);
  return { filesProcessed, versionsDropped };
}
