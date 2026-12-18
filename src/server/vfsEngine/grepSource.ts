/**
 * The grep engine's file source for files on disk: server filesystem mode
 * and the VFS server.
 *
 * `list` shows what `ls` shows: dotfiles hidden (the `.name.ver/` version
 * directories with them), symlinks hidden unless `ctx.followSymlinks` is on.
 * A followed symlink goes through `resolveCanonicalPath`, so the allow-list
 * holds. A directory with the same real path as one of the directories the
 * walk went through to reach it lists as empty, so a link back up can't
 * loop. Any other directory lists under every path that reaches it, as
 * `rg -L` does, so globs and `.gitignore` rules see each path. `.gitignore`
 * and `.git` are found with `lstat` even though `list` hides them, and a
 * symlinked one counts only when the policy would let `view` follow it.
 *
 * Not exported from the `vfsEngine` barrel: `tools/` imports the barrel and
 * has no use for grep.
 */

import type { Dirent, Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizePath } from '../../shared/engine/lib/vfsPaths';
import type {
  GrepDirEntry,
  GrepFileSource,
  GrepIgnoreInfo,
  GrepStat,
} from '../../shared/services/vfs/grep/grepTypes';
import { decodeStrictUtf8, resolveCanonicalPath } from './fsEngine.js';
import type { VfsContext } from './fsEngine.js';

const NO_IGNORE_INFO: GrepIgnoreInfo = { gitignore: null, isRepoRoot: false, infoExclude: null };

function joinCallerPath(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`;
}

function isMissing(error: unknown): boolean {
  const code = (error as { code?: string }).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

interface Found {
  /** Canonical disk path. */
  disk: string;
  stats: Stats;
}

/**
 * A source over the project in `ctx`, seen from `root`: caller path `/a`
 * is VFS path `${root}/a`, still resolved through `resolveCanonicalPath`.
 * The remote adapter passes a minion's namespace directory as `root`, so the
 * scan comes back in the minion's path space.
 *
 * `stat` throws `FsError` where `view` would: the start path goes through a
 * symlink the policy refuses, or leaves the allowed roots. The walk itself
 * never throws: an unreadable directory lists as empty, and an unreadable
 * file reads as null (counted as binary).
 */
export function createDiskGrepSource(ctx: VfsContext, root: string): GrepFileSource {
  const rootPath = normalizePath(root);
  /** Canonical disk paths by caller path: directories met so far, the start path and symlinked files. */
  const known = new Map<string, string>();

  function vfsPathOf(callerPath: string): string {
    const normalized = normalizePath(callerPath);
    if (rootPath === '/') return normalized;
    return normalized === '/' ? rootPath : `${rootPath}${normalized}`;
  }

  async function canonical(callerPath: string): Promise<string> {
    const cached = known.get(callerPath);
    if (cached) return cached;
    const resolved = await resolveCanonicalPath(vfsPathOf(callerPath), ctx);
    known.set(callerPath, resolved);
    return resolved;
  }

  /** A listed regular file sits at its listed parent's canonical path plus its name. */
  async function canonicalFile(callerPath: string): Promise<string> {
    const cached = known.get(callerPath);
    if (cached) return cached;
    const cut = callerPath.lastIndexOf('/');
    const parent = known.get(cut === 0 ? '/' : callerPath.slice(0, cut));
    if (parent) return path.join(parent, callerPath.slice(cut + 1));
    return resolveCanonicalPath(vfsPathOf(callerPath), ctx);
  }

  /**
   * `name` inside a directory, without following a symlink unless the policy
   * allows it. Null when missing, refused or unreadable.
   */
  async function lookup(callerDir: string, diskDir: string, name: string): Promise<Found | null> {
    const disk = path.join(diskDir, name);
    try {
      const stats = await fs.lstat(disk);
      if (!stats.isSymbolicLink()) return { disk, stats };
      if (!ctx.followSymlinks) return null;
      const target = await resolveCanonicalPath(vfsPathOf(joinCallerPath(callerDir, name)), ctx);
      return { disk: target, stats: await fs.stat(target) };
    } catch {
      return null;
    }
  }

  /** Whether `diskDir`, the real path of `dir`, is also that of an ancestor the walk went through. */
  function loopsBack(dir: string, diskDir: string): boolean {
    for (let cut = dir.lastIndexOf('/'); cut > 0; cut = dir.lastIndexOf('/', cut - 1)) {
      if (known.get(dir.slice(0, cut)) === diskDir) return true;
    }
    return dir !== '/' && known.get('/') === diskDir;
  }

  async function readText(found: Found | null): Promise<string | null> {
    if (!found?.stats.isFile()) return null;
    try {
      return decodeStrictUtf8(await fs.readFile(found.disk));
    } catch {
      return null;
    }
  }

  async function toEntry(
    dir: string,
    diskDir: string,
    dirent: Dirent
  ): Promise<GrepDirEntry | null> {
    const { name } = dirent;
    const isLink = dirent.isSymbolicLink();
    if (name.startsWith('.')) return null;
    if (isLink && !ctx.followSymlinks) return null;
    if (!isLink && !dirent.isDirectory() && !dirent.isFile()) return null;
    const callerPath = joinCallerPath(dir, name);
    if (dirent.isDirectory()) {
      known.set(callerPath, path.join(diskDir, name));
      // The engine reads mtime and size of files only.
      return { name, type: 'dir', mtime: 0, size: 0 };
    }
    const found = await lookup(dir, diskDir, name);
    if (!found) return null;
    if (found.stats.isDirectory()) {
      known.set(callerPath, found.disk);
      return { name, type: 'dir', mtime: 0, size: 0 };
    }
    // Sockets, FIFOs and devices are left out: reading a FIFO would block.
    if (!found.stats.isFile()) return null;
    if (isLink) known.set(callerPath, found.disk);
    return { name, type: 'file', mtime: found.stats.mtimeMs, size: found.stats.size };
  }

  return {
    async stat(callerPath: string): Promise<GrepStat | null> {
      const disk = await resolveCanonicalPath(vfsPathOf(callerPath), ctx);
      let stats: Stats;
      try {
        stats = await fs.stat(disk);
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
      if (!stats.isDirectory() && !stats.isFile()) return null;
      known.set(callerPath, disk);
      return stats.isDirectory()
        ? { type: 'dir', mtime: stats.mtimeMs, size: 0 }
        : { type: 'file', mtime: stats.mtimeMs, size: stats.size };
    },

    async list(dir: string): Promise<GrepDirEntry[]> {
      let diskDir: string;
      let dirents: Dirent[];
      try {
        diskDir = await canonical(dir);
        if (loopsBack(dir, diskDir)) return [];
        dirents = await fs.readdir(diskDir, { withFileTypes: true });
      } catch {
        return [];
      }
      const entries = await Promise.all(dirents.map(dirent => toEntry(dir, diskDir, dirent)));
      return entries.filter(entry => entry !== null);
    },

    async readIgnoreInfo(dir: string): Promise<GrepIgnoreInfo> {
      let diskDir: string;
      try {
        diskDir = await canonical(dir);
      } catch {
        return NO_IGNORE_INFO;
      }
      const [gitignore, git] = await Promise.all([
        lookup(dir, diskDir, '.gitignore').then(readText),
        lookup(dir, diskDir, '.git'),
      ]);
      if (!git) return { gitignore, isRepoRoot: false, infoExclude: null };
      let infoExclude: string | null = null;
      if (git.stats.isDirectory()) {
        const gitDir = joinCallerPath(dir, '.git');
        const info = await lookup(gitDir, git.disk, 'info');
        if (info?.stats.isDirectory()) {
          infoExclude = await readText(
            await lookup(joinCallerPath(gitDir, 'info'), info.disk, 'exclude')
          );
        }
      }
      return { gitignore, isRepoRoot: true, infoExclude };
    },

    readTexts(paths: string[]): Promise<(string | null)[]> {
      return Promise.all(
        paths.map(async callerPath => {
          try {
            return decodeStrictUtf8(await fs.readFile(await canonicalFile(callerPath)));
          } catch {
            return null;
          }
        })
      );
    },
  };
}
