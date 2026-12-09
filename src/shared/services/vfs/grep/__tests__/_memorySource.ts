/**
 * In-memory `GrepFileSource` for the engine tests. Directories are implied
 * by file paths; `dirs` adds empty ones. Records every `list` and
 * `readTexts` call so tests can check pruning and early stops.
 */

import type { GrepDirEntry, GrepFileSource, GrepStat } from '../grepTypes';

export interface MemoryFile {
  content: string;
  mtime?: number;
  /** Reported by `list` / `stat` without a read. */
  binary?: boolean;
  /** Read back as null, as a source that only learns it on read. */
  binaryOnRead?: boolean;
  /** Overrides `content.length` in `list` / `stat`. */
  size?: number;
}

export interface MemorySourceOptions {
  dirs?: string[];
  /** Hide dotfiles from `list` like the disk and remote sources. */
  hideDotfiles?: boolean;
  /** Delay before every `list` and `readTexts`. */
  delayMs?: number;
}

export interface MemorySource extends GrepFileSource {
  listed: string[];
  reads: string[][];
}

function parentOf(path: string): string {
  const cut = path.lastIndexOf('/');
  return cut <= 0 ? '/' : path.slice(0, cut);
}

export function createMemorySource(
  tree: Record<string, string | MemoryFile>,
  options: MemorySourceOptions = {}
): MemorySource {
  const files = new Map<string, MemoryFile>();
  const dirs = new Set<string>(['/']);
  const addDir = (dir: string) => {
    for (let current = dir; !dirs.has(current); current = parentOf(current)) dirs.add(current);
  };
  for (const [path, file] of Object.entries(tree)) {
    files.set(path, typeof file === 'string' ? { content: file } : file);
    addDir(parentOf(path));
  }
  for (const dir of options.dirs ?? []) addDir(dir);

  const pause = () =>
    options.delayMs ? new Promise(resolve => setTimeout(resolve, options.delayMs)) : null;
  const statFile = (file: MemoryFile): GrepStat => ({
    type: 'file',
    mtime: file.mtime ?? 0,
    size: file.size ?? file.content.length,
    isBinary: file.binary || undefined,
  });

  const source: MemorySource = {
    listed: [],
    reads: [],

    async stat(path) {
      const file = files.get(path);
      if (file) return statFile(file);
      return dirs.has(path) ? { type: 'dir', mtime: 0, size: 0 } : null;
    },

    async list(dir) {
      await pause();
      source.listed.push(dir);
      const entries: GrepDirEntry[] = [];
      for (const [path, file] of files) {
        if (parentOf(path) === dir) {
          entries.push({ name: path.slice(path.lastIndexOf('/') + 1), ...statFile(file) });
        }
      }
      for (const sub of dirs) {
        if (sub !== '/' && parentOf(sub) === dir) {
          entries.push({
            name: sub.slice(sub.lastIndexOf('/') + 1),
            type: 'dir',
            mtime: 0,
            size: 0,
          });
        }
      }
      // Reverse order, so the engine's own sort is what the tests see.
      entries.sort((a, b) => (a.name < b.name ? 1 : -1));
      return options.hideDotfiles ? entries.filter(entry => !entry.name.startsWith('.')) : entries;
    },

    async readIgnoreInfo(dir) {
      const at = (name: string) => (dir === '/' ? `/${name}` : `${dir}/${name}`);
      const isRepoRoot = files.has(at('.git')) || dirs.has(at('.git'));
      return {
        gitignore: files.get(at('.gitignore'))?.content ?? null,
        isRepoRoot,
        infoExclude: isRepoRoot ? (files.get(at('.git/info/exclude'))?.content ?? null) : null,
      };
    },

    async readTexts(paths) {
      await pause();
      source.reads.push(paths);
      return paths.map(path => {
        const file = files.get(path);
        return !file || file.binary || file.binaryOnRead ? null : file.content;
      });
    },
  };
  return source;
}
