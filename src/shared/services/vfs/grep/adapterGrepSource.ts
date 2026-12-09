/**
 * A `GrepFileSource` over the public `VfsAdapter` methods. Works for any
 * adapter, one call per directory and file. The remote adapter falls back to
 * it on VFS servers without `/api/grep`, and the engine tests use it.
 */

import type { VfsAdapter } from '../vfsAdapter';
import { VfsError } from '../vfsService';
import type { GrepDirEntry, GrepFileSource, GrepIgnoreInfo, GrepStat } from './grepTypes';

function child(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`;
}

/** Missing, deleted, binary or unreadable all read as "nothing there". */
async function orNull<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    if (error instanceof VfsError) return null;
    throw error;
  }
}

export function createAdapterGrepSource(adapter: VfsAdapter): GrepFileSource {
  return {
    async stat(path: string): Promise<GrepStat | null> {
      const st = await orNull(adapter.stat(path));
      if (!st || (!st.isFile && !st.isDirectory)) return null;
      return {
        type: st.isDirectory ? 'dir' : 'file',
        mtime: st.updatedAt,
        size: st.size,
        // Some adapters always report false here; the read settles it then.
        isBinary: st.isBinary || undefined,
      };
    },

    async list(dir: string): Promise<GrepDirEntry[]> {
      const entries = (await orNull(adapter.readDir(dir))) ?? [];
      return entries
        .filter(entry => !entry.deleted)
        .map(entry => ({
          name: entry.name,
          type: entry.type,
          mtime: entry.updatedAt,
          size: entry.size ?? 0,
        }));
    },

    async readIgnoreInfo(dir: string): Promise<GrepIgnoreInfo> {
      const [gitignore, isRepoRoot] = await Promise.all([
        orNull(adapter.readFile(child(dir, '.gitignore'))),
        orNull(adapter.exists(child(dir, '.git'))),
      ]);
      const infoExclude = isRepoRoot
        ? await orNull(adapter.readFile(child(dir, '.git/info/exclude')))
        : null;
      return { gitignore, isRepoRoot: isRepoRoot === true, infoExclude };
    },

    async readTexts(paths: string[]): Promise<(string | null)[]> {
      return Promise.all(
        paths.map(async path => {
          const file = await orNull(adapter.readFileWithMeta(path));
          return file && !file.isBinary ? file.content : null;
        })
      );
    },
  };
}
