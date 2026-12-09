/**
 * Server-side versioning using hidden directories.
 *
 * For file `{dir}/foo.txt`, versions live in `{dir}/.foo.txt.ver/`.
 * Each version is a file named by number: `1`, `2`, ...
 * A `meta.json` tracks `{currentVersion, createdAt}`.
 */

import { constants as fsConstants, type Stats } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';

interface VersionMeta {
  currentVersion: number;
  createdAt: number; // ms timestamp
}

export interface VersionInfo {
  version: number;
  createdAt: number;
  size: number;
}

export interface FsCloneProfile {
  /** Minimum file size before attempting `COPYFILE_FICLONE`. */
  minCloneBytes: number;
  /** Block/record granularity used for differential writes and inline-delta cutoffs. */
  blockSize: number;
  /** True on OpenZFS where dirty-block clones block on `txg_wait_synced()`. */
  isZfs: boolean;
}

export interface FilePatch {
  /** Byte offset where replacement bytes begin. */
  byteOffset: number;
  /** Bytes to write at `byteOffset`. */
  bytes: Buffer;
  /**
   * Final file size in bytes when the patch changes length. Omit for
   * same-length in-place replacements so suffix blocks stay untouched.
   */
  newSize?: number;
}

function verDir(filePath: string): string {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  return path.join(dir, `.${base}.ver`);
}

function metaPath(filePath: string): string {
  return path.join(verDir(filePath), 'meta.json');
}

async function readMeta(filePath: string): Promise<VersionMeta | null> {
  try {
    const raw = await fs.readFile(metaPath(filePath), 'utf-8');
    return JSON.parse(raw) as VersionMeta;
  } catch {
    return null;
  }
}

/** Caller must have created the version directory. */
async function writeMeta(filePath: string, meta: VersionMeta): Promise<void> {
  await fs.writeFile(metaPath(filePath), JSON.stringify(meta));
}

async function statSafe(p: string): Promise<Stats | null> {
  try {
    return await fs.stat(p);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw e;
  }
}

/**
 * Default minimum size for `fs.copyFile` / `COPYFILE_FICLONE` on OpenZFS and
 * non-CoW filesystems. On OpenZFS 2.2+, `copy_file_range()` / `FICLONE` on
 * dirty blocks waits on `txg_wait_synced()` (hundreds of ms per call), and
 * files under a 128 KiB record cannot share blocks across appends anyway.
 * Fast-reflink filesystems (btrfs, XFS, bcachefs, APFS) use their native
 * block size (typically 4 KiB) via `getFsCloneProfile`.
 */
export const FICLONE_MIN_BYTES = 128 * 1024;

const FAST_REFLINK_MIN_BYTES = 4 * 1024;
const STREAM_CHUNK_BYTES = 128 * 1024;
const MAX_BLOCK_SIZE = 1024 * 1024;

// Linux statfs(2) f_type magic constants
const FS_MAGIC_ZFS = 0x2fc12fc1;
const FS_MAGIC_BTRFS = 0x9123683e;
const FS_MAGIC_XFS = 0x58465342;
const FS_MAGIC_BCACHEFS = 0xca451a4e;

const DEFAULT_FS_PROFILE: FsCloneProfile = {
  minCloneBytes: FICLONE_MIN_BYTES,
  blockSize: FICLONE_MIN_BYTES,
  isZfs: false,
};

const fsProfileCache = new Map<number, FsCloneProfile>();

function normalizeBlockSize(bsize: number | undefined, fallback: number): number {
  if (typeof bsize === 'number' && Number.isFinite(bsize) && bsize >= FAST_REFLINK_MIN_BYTES) {
    return Math.min(bsize, MAX_BLOCK_SIZE);
  }
  return fallback;
}

async function probeFsCloneProfile(filePath: string): Promise<FsCloneProfile> {
  if (process.platform === 'darwin') {
    try {
      if (typeof fs.statfs === 'function') {
        const sfs = await fs.statfs(filePath);
        const blockSize = normalizeBlockSize(sfs.bsize, FAST_REFLINK_MIN_BYTES);
        return { minCloneBytes: blockSize, blockSize, isZfs: false };
      }
    } catch {
      // Fall through to APFS default
    }
    return {
      minCloneBytes: FAST_REFLINK_MIN_BYTES,
      blockSize: FAST_REFLINK_MIN_BYTES,
      isZfs: false,
    };
  }

  if (process.platform === 'linux' && typeof fs.statfs === 'function') {
    try {
      const sfs = await fs.statfs(filePath);
      if (sfs.type === FS_MAGIC_ZFS) {
        return {
          minCloneBytes: FICLONE_MIN_BYTES,
          blockSize: normalizeBlockSize(sfs.bsize, FICLONE_MIN_BYTES),
          isZfs: true,
        };
      }
      if (
        sfs.type === FS_MAGIC_BTRFS ||
        sfs.type === FS_MAGIC_XFS ||
        sfs.type === FS_MAGIC_BCACHEFS
      ) {
        const blockSize = normalizeBlockSize(sfs.bsize, FAST_REFLINK_MIN_BYTES);
        return { minCloneBytes: blockSize, blockSize, isZfs: false };
      }
      return {
        minCloneBytes: FICLONE_MIN_BYTES,
        blockSize: normalizeBlockSize(sfs.bsize, FAST_REFLINK_MIN_BYTES),
        isZfs: false,
      };
    } catch {
      return DEFAULT_FS_PROFILE;
    }
  }

  return DEFAULT_FS_PROFILE;
}

/**
 * Look up the cached CoW clone profile for the filesystem holding `filePath`.
 * Runs at most one `statfs` syscall per mounted device (`stat.dev`).
 */
export async function getFsCloneProfile(filePath: string, dev?: number): Promise<FsCloneProfile> {
  const deviceId = dev ?? (await fs.stat(filePath)).dev;
  const cached = fsProfileCache.get(deviceId);
  if (cached) return cached;

  const probed = await probeFsCloneProfile(filePath);
  fsProfileCache.set(deviceId, probed);
  return probed;
}

/** Visible for testing. */
export function _resetFsCloneProfileCache(): void {
  fsProfileCache.clear();
}

async function writeAll(fh: FileHandle, buf: Uint8Array, position: number | null): Promise<void> {
  let offset = 0;
  while (offset < buf.length) {
    const { bytesWritten } = await fh.write(
      buf,
      offset,
      buf.length - offset,
      position === null ? null : position + offset
    );
    offset += bytesWritten;
  }
}

async function readFull(
  fh: FileHandle,
  buf: Buffer,
  length: number,
  position: number
): Promise<number> {
  let total = 0;
  while (total < length) {
    const { bytesRead } = await fh.read(buf, total, length - total, position + total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return total;
}

function firstDiffIndex(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return i;
  }
  return len;
}

function diffSpan(a: Uint8Array, b: Uint8Array): { start: number; end: number } {
  const start = firstDiffIndex(a, b);
  let end = a.length;
  while (end > start && a[end - 1] === b[end - 1]) {
    end--;
  }
  return { start, end };
}

/** Touch mtime without failing on group-shared files owned by another user. */
async function touchMtimeBestEffort(filePath: string): Promise<void> {
  try {
    const now = new Date();
    await fs.utimes(filePath, now, now);
  } catch {
    // Setting explicit timestamps fails with EPERM when another user owns the file.
  }
}

/**
 * Copy file contents by read + truncating write, never `fs.copyFile`.
 *
 * `fs.copyFile` fchmod()s the destination to mirror the source and, if that
 * fails, unlinks the destination it just opened. On a group-shared tree where
 * the destination belongs to another user, fchmod is EPERM even with group
 * write, so the copy fails *and* the existing file is gone. A plain write
 * opens with O_TRUNC, which keeps the destination's inode, owner and mode and
 * only needs write permission.
 *
 * Streams in chunks when copying large files so overwrites on group-shared
 * trees do not buffer the whole file in JS heap.
 */
export async function copyFileContents(
  src: string,
  dst: string,
  knownSize?: number
): Promise<void> {
  if (knownSize === undefined || knownSize < STREAM_CHUNK_BYTES) {
    await fs.writeFile(dst, await fs.readFile(src));
    return;
  }

  const srcFh = await fs.open(src, fsConstants.O_RDONLY);
  let dstFh: FileHandle | null = null;
  try {
    dstFh = await fs.open(
      dst,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC,
      0o666
    );
    const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let offset = 0;
    while (true) {
      const { bytesRead } = await srcFh.read(chunk, 0, chunk.length, offset);
      if (bytesRead === 0) break;
      await writeAll(dstFh, chunk.subarray(0, bytesRead), offset);
      offset += bytesRead;
    }
  } finally {
    await dstFh?.close();
    await srcFh.close();
  }
}

async function overwriteWithCloneOrCopy(src: string, dst: string, srcStat: Stats): Promise<void> {
  const dstStat = await statSafe(dst);
  if (dstStat && dstStat.dev === srcStat.dev && dstStat.ino === srcStat.ino) {
    return;
  }

  // When we own `dst` (and `src` has no special setuid/setgid/sticky bits),
  // libuv's `fchmod` cannot hit EPERM, so `COPYFILE_FICLONE` safely reflinks
  // in place while keeping `dst`'s inode, owner, and original mode.
  const myUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (myUid !== undefined && dstStat && dstStat.uid === myUid && (srcStat.mode & 0o7000) === 0) {
    const dstMode = dstStat.mode & 0o7777;
    await fs.copyFile(src, dst, fsConstants.COPYFILE_FICLONE);
    if ((srcStat.mode & 0o7777) !== dstMode) {
      await fs.chmod(dst, dstMode);
    }
    return;
  }

  await copyFileContents(src, dst, srcStat.size);
}

/**
 * Copy `src` to `dst` without pulling large files into JS.
 *
 * Below the filesystem's `minCloneBytes` (128 KiB on OpenZFS/non-CoW to avoid
 * OpenZFS TXG-sync stalls on small freshly written files; native block size,
 * typically 4 KiB, on btrfs/XFS/bcachefs/APFS), copies directly via
 * `copyFileContents`. At or above the threshold, `COPYFILE_FICLONE` creates a
 * block-sharing clone on CoW filesystems (btrfs, XFS reflink, bcachefs, APFS,
 * OpenZFS 2.2+). A hard link would be cheaper still but wrong: appends and
 * outside editors write the live inode in place, which would rewrite the saved
 * version too.
 *
 * `COPYFILE_EXCL` guards against the `fchmod`+unlink hazard on files owned by
 * another user: when `dst` already exists (`EEXIST`), files we own still get an
 * in-place reflink preserving inode and mode, while files owned by another user
 * fall back to a streaming truncating write.
 */
export async function cloneFile(src: string, dst: string): Promise<void> {
  const srcStat = await fs.stat(src);
  const profile = await getFsCloneProfile(src, srcStat.dev);
  if (srcStat.size < profile.minCloneBytes) {
    await copyFileContents(src, dst, srcStat.size);
    return;
  }
  try {
    await fs.copyFile(src, dst, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE);
  } catch (e) {
    if ((e as { code?: string }).code !== 'EEXIST') throw e;
    await overwriteWithCloneOrCopy(src, dst, srcStat);
  }
}

async function allocateNextVersion(
  filePath: string
): Promise<{ meta: VersionMeta; verPath: string }> {
  const vd = verDir(filePath);
  const meta = (await readMeta(filePath)) ?? { currentVersion: 0, createdAt: Date.now() };
  meta.currentVersion += 1;
  await fs.mkdir(vd, { recursive: true });
  return { meta, verPath: path.join(vd, String(meta.currentVersion)) };
}

/**
 * Save current file content as the next version snapshot.
 * Call this AFTER writing the file so the latest version matches the live file.
 */
export async function saveVersion(filePath: string): Promise<number> {
  const { meta, verPath } = await allocateNextVersion(filePath);
  await cloneFile(filePath, verPath);
  await writeMeta(filePath, meta);
  return meta.currentVersion;
}

/**
 * Build a minimal byte-level patch for replacing `oldStr` at UTF-16 offset
 * `idx` in a valid UTF-8 `content` string.
 */
export function buildStrReplacePatch(
  content: string,
  idx: number,
  oldStr: string,
  newStr: string
): FilePatch {
  const byteOffset = Buffer.byteLength(content.slice(0, idx), 'utf-8');
  const oldByteLen = Buffer.byteLength(oldStr, 'utf-8');
  const newBuf = Buffer.from(newStr, 'utf-8');

  if (newBuf.length === oldByteLen) {
    return {
      byteOffset,
      bytes: oldStr === newStr ? Buffer.alloc(0) : newBuf,
    };
  }

  const tailBuf = Buffer.from(newStr + content.slice(idx + oldStr.length), 'utf-8');
  return {
    byteOffset,
    bytes: tailBuf,
    newSize: byteOffset + tailBuf.length,
  };
}

/**
 * Build a minimal byte-level patch for inserting `text` before 0-indexed line
 * `insertAt` in a valid UTF-8 file already split into `lines` on `'\n'`.
 */
export function buildLineInsertPatch(lines: string[], insertAt: number, text: string): FilePatch {
  if (insertAt <= 0) {
    const tail = lines.length === 0 ? text : `${text}\n${lines.join('\n')}`;
    const bytes = Buffer.from(tail, 'utf-8');
    return { byteOffset: 0, bytes, newSize: bytes.length };
  }
  const prefix = lines.slice(0, insertAt).join('\n');
  if (insertAt >= lines.length) {
    const byteOffset = Buffer.byteLength(prefix, 'utf-8');
    const bytes = Buffer.from(`\n${text}`, 'utf-8');
    return { byteOffset, bytes, newSize: byteOffset + bytes.length };
  }
  // Keep the '\n' terminating `prefix` untouched as well.
  const byteOffset = Buffer.byteLength(prefix, 'utf-8') + 1;
  const bytes = Buffer.from(`${text}\n${lines.slice(insertAt).join('\n')}`, 'utf-8');
  return { byteOffset, bytes, newSize: byteOffset + bytes.length };
}

async function applyPatchToHandle(
  fh: FileHandle,
  patch: FilePatch,
  currentSize: number
): Promise<void> {
  if (patch.bytes.length > 0) {
    await writeAll(fh, patch.bytes, patch.byteOffset);
  }
  if (patch.newSize !== undefined && patch.newSize < currentSize) {
    await fh.truncate(patch.newSize);
  }
}

/**
 * Clone `filePath` into its next version slot *before* mutating either copy.
 * Opens `filePath` first so permission/directory errors fail before touching `.ver/`.
 * Cleans up a newly created version file if either mutation fails.
 */
async function runCloneBeforeMutate(
  filePath: string,
  existingMode: number,
  openFlags: string | number,
  mutateVersion: (verPath: string) => Promise<void>,
  mutateLive: (liveFh: FileHandle) => Promise<void>
): Promise<number> {
  const liveFh = await fs.open(filePath, openFlags);
  let verPath: string | null = null;
  let verExisted = false;
  try {
    const allocated = await allocateNextVersion(filePath);
    verPath = allocated.verPath;
    verExisted = (await statSafe(verPath)) !== null;
    await cloneFile(filePath, verPath);

    // If `filePath` was group-writable without an owner-write bit (e.g. 0464),
    // libuv mirrored that mode onto the version we now own; ensure we can write it.
    if ((existingMode & 0o200) === 0) {
      await fs.chmod(verPath, (existingMode & 0o777) | 0o200);
    }

    await mutateVersion(verPath);
    await mutateLive(liveFh);
    await liveFh.close();
    await writeMeta(filePath, allocated.meta);
    return allocated.meta.currentVersion;
  } catch (e) {
    await liveFh.close().catch(() => {});
    if (verPath && !verExisted) {
      await fs.unlink(verPath).catch(() => {});
    }
    throw e;
  }
}

/**
 * Append `text` to `filePath` and record a version snapshot.
 *
 * When appending a small delta (`<= blockSize`) to an existing clonable file,
 * clones the clean live file into `.ver/N` *before* appending to both. On
 * OpenZFS this avoids the 200-500 ms `txg_wait_synced()` stall on clean files
 * and still shares blocks when `zfs_bclone_wait_dirty=0`. Larger appends write
 * to the live file first so the newly appended region is shared too.
 */
export async function writeVersionedAppend(
  filePath: string,
  text: string
): Promise<{ created: boolean; version: number }> {
  const existingStat = await statSafe(filePath);
  if (!existingStat) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, text, 'utf-8');
    const version = await saveVersion(filePath);
    return { created: true, version };
  }

  const appendBuf = Buffer.from(text, 'utf-8');
  if (!existingStat.isDirectory()) {
    const profile = await getFsCloneProfile(filePath, existingStat.dev);
    if (existingStat.size >= profile.minCloneBytes && appendBuf.length <= profile.blockSize) {
      const version = await runCloneBeforeMutate(
        filePath,
        existingStat.mode,
        'a',
        async verPath => {
          if (appendBuf.length > 0) await fs.appendFile(verPath, appendBuf);
        },
        async liveFh => {
          if (appendBuf.length > 0) await writeAll(liveFh, appendBuf, null);
        }
      );
      return { created: false, version };
    }
  }

  await fs.appendFile(filePath, appendBuf);
  const version = await saveVersion(filePath);
  return { created: false, version };
}

/**
 * Apply an in-place byte patch (no `O_TRUNC`) and record a version snapshot.
 *
 * Untouched blocks before `patch.byteOffset` (and after the range for
 * same-length edits) are never rewritten, keeping them block-shared with
 * earlier versions across all CoW filesystems (not just ZFS with nopwrite).
 * Small deltas (`<= blockSize`) on clonable files clone before patching so
 * OpenZFS skips `txg_wait_synced()` on clean files.
 */
export async function writeVersionedPatch(filePath: string, patch: FilePatch): Promise<number> {
  const existingStat = await fs.stat(filePath);
  const finalSize =
    patch.newSize ?? Math.max(existingStat.size, patch.byteOffset + patch.bytes.length);

  if (patch.bytes.length === 0 && finalSize === existingStat.size) {
    await touchMtimeBestEffort(filePath);
    return saveVersion(filePath);
  }

  const profile = await getFsCloneProfile(filePath, existingStat.dev);
  const canCloneBeforePatch =
    existingStat.size >= profile.minCloneBytes &&
    finalSize >= profile.minCloneBytes &&
    patch.bytes.length <= profile.blockSize;

  if (canCloneBeforePatch) {
    return runCloneBeforeMutate(
      filePath,
      existingStat.mode,
      fsConstants.O_WRONLY,
      async verPath => {
        const verFh = await fs.open(verPath, fsConstants.O_WRONLY);
        try {
          await applyPatchToHandle(verFh, patch, existingStat.size);
        } finally {
          await verFh.close();
        }
      },
      async liveFh => {
        await applyPatchToHandle(liveFh, patch, existingStat.size);
      }
    );
  }

  const liveFh = await fs.open(filePath, fsConstants.O_WRONLY);
  try {
    await applyPatchToHandle(liveFh, patch, existingStat.size);
  } finally {
    await liveFh.close();
  }
  return saveVersion(filePath);
}

function countTouchedBlocks(
  ranges: Array<{ offset: number; length: number }>,
  blockSize: number
): number {
  let count = 0;
  let lastBlock = -1;
  for (const { offset, length } of ranges) {
    if (length <= 0) continue;
    const firstBlock = Math.floor(offset / blockSize);
    const endBlock = Math.floor((offset + length - 1) / blockSize);
    const start = Math.max(firstBlock, lastBlock + 1);
    if (endBlock >= start) {
      count += endBlock - start + 1;
      lastBlock = endBlock;
    }
  }
  return count;
}

async function writeVersionedRanges(
  filePath: string,
  existingStat: Stats,
  profile: FsCloneProfile,
  newBuf: Buffer,
  ranges: Array<{ offset: number; length: number }>
): Promise<number> {
  const applyRanges = async (fh: FileHandle) => {
    for (const range of ranges) {
      await writeAll(fh, newBuf.subarray(range.offset, range.offset + range.length), range.offset);
    }
  };

  // Only clone-before-mutate when at most 2 blocks are dirtied; scattered edits
  // across many blocks are more space-efficient when written once to live then cloned.
  if (
    existingStat.size >= profile.minCloneBytes &&
    countTouchedBlocks(ranges, profile.blockSize) <= 2
  ) {
    return runCloneBeforeMutate(
      filePath,
      existingStat.mode,
      fsConstants.O_WRONLY,
      async verPath => {
        const verFh = await fs.open(verPath, fsConstants.O_WRONLY);
        try {
          await applyRanges(verFh);
        } finally {
          await verFh.close();
        }
      },
      applyRanges
    );
  }

  const liveFh = await fs.open(filePath, fsConstants.O_WRONLY);
  try {
    await applyRanges(liveFh);
  } finally {
    await liveFh.close();
  }
  return saveVersion(filePath);
}

/**
 * Write `content` to `filePath` and record a version snapshot, writing only
 * changed byte ranges when overwriting an existing clonable file.
 *
 * Avoids `O_TRUNC` full-file rewrites so unchanged prefix blocks (and unchanged
 * blocks anywhere in a same-size overwrite) stay shared with prior versions on
 * every CoW filesystem, and routes small diffs through clone-before-mutate.
 */
export async function writeVersionedFile(
  filePath: string,
  content: Buffer | string
): Promise<number> {
  const newBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf-8');
  const existingStat = await statSafe(filePath);
  if (!existingStat || existingStat.isDirectory()) {
    await fs.writeFile(filePath, newBuf);
    return saveVersion(filePath);
  }

  const profile = await getFsCloneProfile(filePath, existingStat.dev);
  if (existingStat.size < profile.minCloneBytes) {
    await fs.writeFile(filePath, newBuf);
    return saveVersion(filePath);
  }

  let readFh: FileHandle;
  try {
    readFh = await fs.open(filePath, fsConstants.O_RDONLY);
  } catch {
    // Write-only file (e.g. chmod 0200): fall back to plain truncating write.
    await fs.writeFile(filePath, newBuf);
    return saveVersion(filePath);
  }

  const chunkSize = Math.min(profile.blockSize, STREAM_CHUNK_BYTES);
  const readBuf = Buffer.allocUnsafe(chunkSize);

  if (newBuf.length === existingStat.size) {
    const changedRanges: Array<{ offset: number; length: number }> = [];

    try {
      let offset = 0;
      while (offset < existingStat.size) {
        const toRead = Math.min(chunkSize, existingStat.size - offset);
        const bytesRead = await readFull(readFh, readBuf, toRead, offset);
        if (bytesRead === 0) break;
        const oldSlice = readBuf.subarray(0, bytesRead);
        const newSlice = newBuf.subarray(offset, offset + bytesRead);
        if (!oldSlice.equals(newSlice)) {
          const { start, end } = diffSpan(oldSlice, newSlice);
          const absStart = offset + start;
          const len = end - start;
          const prev = changedRanges[changedRanges.length - 1];
          if (prev && prev.offset + prev.length === absStart) {
            prev.length += len;
          } else {
            changedRanges.push({ offset: absStart, length: len });
          }
        }
        offset += bytesRead;
      }
      // Handle an outside truncation that shortened the file mid-scan.
      if (offset < newBuf.length) {
        changedRanges.push({ offset, length: newBuf.length - offset });
      }
    } finally {
      await readFh.close();
    }

    if (changedRanges.length === 0) {
      await touchMtimeBestEffort(filePath);
      return saveVersion(filePath);
    }
    if (changedRanges.length === 1) {
      const { offset, length } = changedRanges[0];
      return writeVersionedPatch(filePath, {
        byteOffset: offset,
        bytes: newBuf.subarray(offset, offset + length),
      });
    }
    return writeVersionedRanges(filePath, existingStat, profile, newBuf, changedRanges);
  }

  const minLen = Math.min(existingStat.size, newBuf.length);
  let firstDiff = minLen;
  try {
    let offset = 0;
    while (offset < minLen) {
      const toRead = Math.min(chunkSize, minLen - offset);
      const bytesRead = await readFull(readFh, readBuf, toRead, offset);
      if (bytesRead === 0) {
        firstDiff = offset;
        break;
      }
      const oldSlice = readBuf.subarray(0, bytesRead);
      const newSlice = newBuf.subarray(offset, offset + bytesRead);
      if (!oldSlice.equals(newSlice)) {
        firstDiff = offset + firstDiffIndex(oldSlice, newSlice);
        break;
      }
      offset += bytesRead;
    }
  } finally {
    await readFh.close();
  }

  return writeVersionedPatch(filePath, {
    byteOffset: firstDiff,
    bytes: newBuf.subarray(firstDiff),
    newSize: newBuf.length,
  });
}

export interface FileHistory {
  /** Live file content, which is also the content of version `version`. */
  content: Uint8Array;
  /** Current version number. 0 writes an unversioned file: no `.ver` directory. */
  version: number;
  /** ms; lands in `meta.json`, the only place a creation time survives. */
  createdAt: number;
  /** ms; mtime of the live file and of its current version snapshot. */
  updatedAt: number;
  /** Older versions. Numbers are kept as given, so gaps are fine. */
  versions: Array<{ version: number; createdAt: number; content: Uint8Array }>;
}

/**
 * Write a file together with its version history, stamping every mtime from
 * the history instead of the clock. `listVersions` reports a version's mtime
 * as its `createdAt`, so this is what keeps a restored history accurate.
 *
 * For restoring into a path nothing else is writing: it takes no file lock.
 * Writing into the parent directory moves that directory's mtime; callers
 * that care set directory times after all their files are in.
 */
export async function writeFileHistory(filePath: string, history: FileHistory): Promise<void> {
  const updatedAt = new Date(history.updatedAt);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, history.content);
  await fs.utimes(filePath, updatedAt, updatedAt);
  if (history.version < 1) return;

  const vd = verDir(filePath);
  await fs.mkdir(vd, { recursive: true });
  for (const older of history.versions) {
    if (older.version === history.version) continue;
    const versionPath = path.join(vd, String(older.version));
    const createdAt = new Date(older.createdAt);
    await fs.writeFile(versionPath, older.content);
    await fs.utimes(versionPath, createdAt, createdAt);
  }
  const currentPath = path.join(vd, String(history.version));
  await cloneFile(filePath, currentPath);
  await fs.utimes(currentPath, updatedAt, updatedAt);
  await writeMeta(filePath, { currentVersion: history.version, createdAt: history.createdAt });
}

/**
 * List all stored versions for a file.
 */
export async function listVersions(filePath: string): Promise<VersionInfo[]> {
  const vd = verDir(filePath);
  try {
    const entries = await fs.readdir(vd);
    const validEntries = entries
      .filter(e => e !== 'meta.json')
      .map(e => ({ name: e, version: parseInt(e, 10) }))
      .filter(e => !isNaN(e.version));

    const versions = await Promise.all(
      validEntries.map(async e => {
        const stat = await fs.stat(path.join(vd, e.name));
        return { version: e.version, createdAt: stat.mtimeMs, size: stat.size };
      })
    );

    versions.sort((a, b) => a.version - b.version);
    return versions;
  } catch {
    return [];
  }
}

/**
 * Read a specific version's content.
 */
export async function getVersion(filePath: string, version: number): Promise<Buffer | null> {
  const versionPath = path.join(verDir(filePath), String(version));
  try {
    return await fs.readFile(versionPath);
  } catch {
    return null;
  }
}

/**
 * Read all stored versions' content in one call.
 * Returns sorted (ascending) array of {version, content} with base64-encoded content.
 */
export async function readAllVersions(
  filePath: string
): Promise<Array<{ version: number; content: string }>> {
  const vd = verDir(filePath);
  try {
    const entries = await fs.readdir(vd);
    const versionNums = entries
      .filter(e => e !== 'meta.json')
      .map(e => parseInt(e, 10))
      .filter(n => !isNaN(n));

    const results = await Promise.all(
      versionNums.map(async v => {
        const buf = await fs.readFile(path.join(vd, String(v)));
        return { version: v, content: buf.toString('base64') };
      })
    );

    results.sort((a, b) => a.version - b.version);
    return results;
  } catch {
    return [];
  }
}

/**
 * Get current file metadata including version info.
 */
export async function getFileMeta(
  filePath: string
): Promise<{ version: number; createdAt: number; size: number } | null> {
  try {
    const [meta, stat] = await Promise.all([readMeta(filePath), fs.stat(filePath)]);
    return {
      version: meta?.currentVersion ?? 0,
      createdAt: meta?.createdAt ?? stat.birthtimeMs,
      size: stat.size,
    };
  } catch {
    return null;
  }
}

/**
 * Drop old versions, keeping N most recent.
 * Returns count of deleted version files.
 */
export async function dropOldVersions(filePath: string, keepCount: number): Promise<number> {
  const versions = await listVersions(filePath);
  if (versions.length <= keepCount) return 0;

  const toDrop = versions.slice(0, versions.length - keepCount);
  const vd = verDir(filePath);
  let deleted = 0;

  for (const v of toDrop) {
    try {
      await fs.unlink(path.join(vd, String(v.version)));
      deleted++;
    } catch {
      // Already gone
    }
  }

  return deleted;
}

/**
 * Remove the version directory for a file.
 */
export async function removeVersionDir(filePath: string): Promise<void> {
  const vd = verDir(filePath);
  try {
    await fs.rm(vd, { recursive: true, force: true });
  } catch {
    // Already gone
  }
}

/**
 * Move version directory alongside a renamed file.
 *
 * An overwrite-rename replaces the destination file, so its history goes
 * too (worker mode orphans it the same way). Without that removal
 * `fs.rename` onto the non-empty `.ver` directory fails with ENOTEMPTY and
 * leaves the source's history stranded at the old name.
 */
export async function renameVersionDir(oldPath: string, newPath: string): Promise<void> {
  const oldVd = verDir(oldPath);
  const newVd = verDir(newPath);
  try {
    await fs.access(oldVd);
  } catch {
    // Source never had versions; the destination's stale history still
    // must not outlive the file it belonged to.
    await removeVersionDir(newPath);
    return;
  }
  await removeVersionDir(newPath);
  await fs.mkdir(path.dirname(newVd), { recursive: true });
  await fs.rename(oldVd, newVd);
}

/**
 * Check if a name is a hidden version directory (starts with `.` and ends with `.ver`).
 */
export function isVersionDir(name: string): boolean {
  return name.startsWith('.') && name.endsWith('.ver');
}
