// @vitest-environment node
/**
 * The namespace root's pure parts: mountinfo parsing, the flags a read-only
 * remount repeats, and the bind plan (where each readable path really is,
 * and which symlinks lead there). The mounts themselves run in
 * `launcher.test.ts`.
 */

import { describe, expect, it } from 'vitest';
import { JailStepError } from '../ffi';
import {
  MS,
  lockedMountFlags,
  mountsAt,
  parseMountInfo,
  planRoot,
  unescapeMountPath,
  type FsEntryKind,
  type FsView,
} from '../nsRoot';

const MOUNTINFO = [
  '22 1 0:21 / / rw,relatime shared:1 - ext4 /dev/sda1 rw',
  '30 22 0:26 / /proc rw,nosuid,nodev,noexec,relatime shared:2 - proc proc rw',
  '41 22 0:35 / /mnt/my\\040disk ro,nosuid,nodev,noatime - ext4 /dev/sdb1 ro',
  '50 22 0:40 / /jail/usr/lib ro,nosuid,nodev,relatime - ext4 /dev/sda1 rw',
  '51 50 0:41 / /jail/usr/lib/modules rw,nosuid,nodev,noexec - tmpfs tmpfs rw',
  '52 50 0:42 / /jail/usr/lib/modules ro,nosuid,nodev - tmpfs tmpfs rw',
  '53 22 0:43 / /jail/usr/lib2 rw - tmpfs tmpfs rw',
  'garbage line',
  '',
].join('\n');

describe('parseMountInfo', () => {
  it('reads ids, unescaped mount points and per-mount options in order', () => {
    const entries = parseMountInfo(MOUNTINFO);
    expect(entries).toHaveLength(7);
    expect(entries[0]).toEqual({
      mountId: 22,
      parentId: 1,
      mountPoint: '/',
      options: ['rw', 'relatime'],
    });
    expect(entries[2].mountPoint).toBe('/mnt/my disk');
    expect(entries[2].options).toEqual(['ro', 'nosuid', 'nodev', 'noatime']);
  });

  it('unescapes the octal escapes the kernel writes', () => {
    expect(unescapeMountPath('/a\\040b\\011c\\012d\\134e')).toBe('/a b\tc\nd\\e');
  });
});

describe('lockedMountFlags', () => {
  it('repeats nosuid, nodev, noexec and the atime mode', () => {
    expect(lockedMountFlags(['ro', 'nosuid', 'nodev', 'noexec', 'relatime'])).toBe(
      MS.NOSUID | MS.NODEV | MS.NOEXEC | MS.RELATIME
    );
    expect(lockedMountFlags(['rw', 'noatime', 'nodiratime'])).toBe(MS.NOATIME | MS.NODIRATIME);
  });

  it('asks for strictatime when mountinfo lists no atime option', () => {
    // Leaving it out would mean relatime, which a locked strictatime mount refuses
    expect(lockedMountFlags(['rw'])).toBe(MS.STRICTATIME);
  });
});

describe('mountsAt', () => {
  it('returns the top mount at the target and beneath it, not siblings with a shared prefix', () => {
    const mounts = mountsAt(parseMountInfo(MOUNTINFO), '/jail/usr/lib');
    expect(mounts.map(mount => [mount.mountId, mount.mountPoint])).toEqual([
      [50, '/jail/usr/lib'],
      [52, '/jail/usr/lib/modules'],
    ]);
  });

  it('finds nothing for a path with no mount', () => {
    expect(mountsAt(parseMountInfo(MOUNTINFO), '/jail/etc')).toEqual([]);
  });
});

/** A made-up tree: dirs, files and symlinks by absolute path; parents of listed paths are dirs. */
function fakeView(tree: Record<string, FsEntryKind | { link: string }>): FsView {
  const kinds = new Map<string, FsEntryKind>();
  const links = new Map<string, string>();
  for (const [entryPath, entry] of Object.entries(tree)) {
    if (typeof entry === 'string') kinds.set(entryPath, entry);
    else {
      kinds.set(entryPath, 'symlink');
      links.set(entryPath, entry.link);
    }
    let parent = entryPath.slice(0, entryPath.lastIndexOf('/'));
    while (parent && !kinds.has(parent)) {
      kinds.set(parent, 'dir');
      parent = parent.slice(0, parent.lastIndexOf('/'));
    }
  }
  return {
    lstat: entryPath => kinds.get(entryPath) ?? null,
    readlink: entryPath => {
      const target = links.get(entryPath);
      if (target === undefined) throw new Error(`not a symlink: ${entryPath}`);
      return target;
    },
  };
}

/** Ubuntu-style merged /usr, with the node binary under a home dir. */
const MERGED_USR = fakeView({
  '/lib': { link: 'usr/lib' },
  '/lib64': { link: 'usr/lib64' },
  '/usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2': 'file',
  '/usr/lib64/ld-linux-x86-64.so.2': { link: '../lib/x86_64-linux-gnu/ld-linux-x86-64.so.2' },
  '/etc/ld.so.cache': 'file',
  '/home/me/.nvm/bin/node': 'file',
  '/opt/app/jshost/host.js': 'file',
  '/opt/app/node_modules/koffi': { link: '/opt/store/koffi' },
  '/opt/store/koffi/index.cjs': 'file',
});

describe('planRoot', () => {
  it('binds real paths outermost first and recreates the symlinks on the way', () => {
    const plan = planRoot(
      [
        '/opt/app/jshost',
        '/opt/app/node_modules/koffi',
        '/lib',
        '/lib64',
        '/usr/lib',
        '/usr/lib64',
        '/etc/ld.so.cache',
        '/home/me/.nvm/bin/node',
        '/lib64/ld-linux-x86-64.so.2',
      ],
      MERGED_USR
    );
    expect(plan.binds).toEqual([
      { path: '/usr/lib', kind: 'dir' },
      { path: '/usr/lib64', kind: 'dir' },
      { path: '/opt/app/jshost', kind: 'dir' },
      { path: '/etc/ld.so.cache', kind: 'file' },
      { path: '/opt/store/koffi', kind: 'dir' },
      { path: '/home/me/.nvm/bin/node', kind: 'file' },
    ]);
    // The interpreter's own symlink lives inside the /usr/lib64 bind, so it isn't recreated
    expect(plan.symlinks).toEqual([
      { path: '/opt/app/node_modules/koffi', target: '/opt/store/koffi' },
      { path: '/lib', target: 'usr/lib' },
      { path: '/lib64', target: 'usr/lib64' },
    ]);
  });

  it('drops paths inside a bound dir and duplicates', () => {
    const plan = planRoot(['/usr/lib/x86_64-linux-gnu', '/usr/lib', '/lib'], MERGED_USR);
    expect(plan.binds).toEqual([{ path: '/usr/lib', kind: 'dir' }]);
    expect(plan.symlinks).toEqual([{ path: '/lib', target: 'usr/lib' }]);
  });

  it('skips missing paths and paths that run through a file', () => {
    const plan = planRoot(['/nope', '/etc/ld.so.cache/inner', '/etc/alpine-release'], MERGED_USR);
    expect(plan).toEqual({ symlinks: [], binds: [] });
  });

  it('resolves .. against the directory a symlink sits in', () => {
    const plan = planRoot(['/usr/lib64/ld-linux-x86-64.so.2'], MERGED_USR);
    expect(plan.binds).toEqual([
      { path: '/usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2', kind: 'file' },
    ]);
    expect(plan.symlinks).toEqual([
      {
        path: '/usr/lib64/ld-linux-x86-64.so.2',
        target: '../lib/x86_64-linux-gnu/ld-linux-x86-64.so.2',
      },
    ]);
  });

  it('refuses a path that resolves to /, a relative path and a symlink loop', () => {
    const view = fakeView({
      '/root-link': { link: '/' },
      '/a': { link: 'b' },
      '/b': { link: 'a' },
    });
    expect(() => planRoot(['/root-link'], view)).toThrow(JailStepError);
    expect(() => planRoot(['relative/path'], view)).toThrow(/not an absolute path/);
    expect(() => planRoot(['/a'], view)).toThrow(/too many symlinks/);
  });
});
