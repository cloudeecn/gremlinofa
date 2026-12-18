/**
 * The namespace layer's root: run by the jail launcher as root of a fresh
 * user namespace (`unshare --user --map-root-user --mount --pid --net --ipc
 * --uts --cgroup --fork`), before it locks itself and execs the host.
 *
 * 1. Makes `/` private and mounts a 1 MB tmpfs on the empty staging dir.
 * 2. Bind-mounts, read-only and at their usual paths, the paths the host
 *    may read, recreating the symlinks on the way to them (`/lib` →
 *    `usr/lib`). A user namespace can't clear a mount's locked flags, so
 *    each remount repeats the source mount's (`nosuid`, `nodev`, `noexec`,
 *    the atime mode) from `/proc/self/mountinfo`, read before the pivot.
 * 3. `pivot_root(".", ".")`, detaches the old root, remounts the new one
 *    read-only, sets the hostname.
 *
 * The launcher's next step drops every capability the namespace gave it
 * (`dropCapabilities` in `launcher.ts`), so the exec'd host is uid 0 in its
 * namespace holding nothing.
 *
 * No `/proc`, `/dev` or `/tmp` ends up in the root; Node runs without them.
 */

import fs from 'node:fs';
import path from 'node:path';
import { JailStepError, checkCall, type JailFfi } from './ffi';
import type { JailNamespaceConfig, JailReadablePaths } from './jailProtocol';

/** `MS_*` mount flags */
export const MS = {
  RDONLY: 1,
  NOSUID: 2,
  NODEV: 4,
  NOEXEC: 8,
  REMOUNT: 32,
  NOATIME: 1024,
  NODIRATIME: 2048,
  BIND: 4096,
  REC: 16384,
  PRIVATE: 1 << 18,
  RELATIME: 1 << 21,
  STRICTATIME: 1 << 24,
} as const;

const MNT_DETACH = 2;

/** Symlinks followed while resolving one path before giving up, as the kernel's `ELOOP` limit. */
const MAX_SYMLINKS = 40;

export interface MountInfoEntry {
  mountId: number;
  parentId: number;
  mountPoint: string;
  /** Per-mount options (field 6): `ro`, `nosuid`, `relatime`, ... */
  options: string[];
}

/** mountinfo escapes space, tab, newline and backslash as octal (`\040`). */
export function unescapeMountPath(field: string): string {
  return field.replace(/\\([0-7]{3})/g, (_match, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8))
  );
}

/** `/proc/<pid>/mountinfo`, one entry per line, in the kernel's order (later mounts last). */
export function parseMountInfo(text: string): MountInfoEntry[] {
  const entries: MountInfoEntry[] = [];
  for (const line of text.split('\n')) {
    const fields = line.split(' ');
    if (fields.length < 6) continue;
    const mountId = Number(fields[0]);
    const parentId = Number(fields[1]);
    if (!Number.isInteger(mountId) || !Number.isInteger(parentId)) continue;
    entries.push({
      mountId,
      parentId,
      mountPoint: unescapeMountPath(fields[4]),
      options: fields[5].split(','),
    });
  }
  return entries;
}

/**
 * Flags a read-only bind remount must repeat for a mount with `options`.
 * mountinfo lists `relatime` or `noatime` but never `strictatime`, so a
 * mount showing neither is strictatime, and leaving the flag out would ask
 * the kernel for its relatime default, which a locked mount refuses.
 */
export function lockedMountFlags(options: readonly string[]): number {
  let flags = 0;
  if (options.includes('nosuid')) flags |= MS.NOSUID;
  if (options.includes('nodev')) flags |= MS.NODEV;
  if (options.includes('noexec')) flags |= MS.NOEXEC;
  if (options.includes('nodiratime')) flags |= MS.NODIRATIME;
  if (options.includes('noatime')) flags |= MS.NOATIME;
  else if (options.includes('relatime')) flags |= MS.RELATIME;
  else flags |= MS.STRICTATIME;
  return flags;
}

function isWithin(candidate: string, dir: string): boolean {
  return candidate === dir || candidate.startsWith(dir === '/' ? '/' : `${dir}/`);
}

/**
 * The mounts a recursive bind on `target` made visible: the top mount at
 * `target` and the top mount at every path beneath it (later entries cover
 * earlier ones at the same path).
 */
export function mountsAt(entries: readonly MountInfoEntry[], target: string): MountInfoEntry[] {
  const top = new Map<string, MountInfoEntry>();
  for (const entry of entries) {
    if (isWithin(entry.mountPoint, target)) top.set(entry.mountPoint, entry);
  }
  return [...top.values()];
}

export type FsEntryKind = 'dir' | 'file' | 'symlink';

/** The two lookups `planRoot` makes, so tests can hand it a made-up tree. */
export interface FsView {
  /** Kind of the entry itself (symlinks not followed), or null when missing */
  lstat(entryPath: string): FsEntryKind | null;
  readlink(entryPath: string): string;
}

export const realFsView: FsView = {
  lstat(entryPath) {
    const stat = fs.lstatSync(entryPath, { throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isSymbolicLink()) return 'symlink';
    return stat.isDirectory() ? 'dir' : 'file';
  },
  readlink: entryPath => fs.readlinkSync(entryPath),
};

export interface RootPlan {
  /** Symlinks on the way to a bind, recreated as they are; none inside a bound dir */
  symlinks: { path: string; target: string }[];
  /** Real paths to bind, outermost first; none inside another bound dir */
  binds: { path: string; kind: 'dir' | 'file' }[];
}

/**
 * Where each requested path really is, and the symlinks that lead there.
 * Missing paths are left out. A path that resolves to `/` is refused: binding
 * it would put the whole filesystem in the root.
 */
export function planRoot(requested: readonly string[], view: FsView = realFsView): RootPlan {
  const symlinks = new Map<string, string>();
  const reals = new Map<string, 'dir' | 'file'>();

  for (const requestedPath of requested) {
    if (!requestedPath.startsWith('/')) {
      throw new JailStepError('root plan', `${requestedPath} is not an absolute path`);
    }
    const pending = requestedPath.split('/').filter(Boolean);
    let current = '/';
    // Kind of `current`; null once the path turns out missing or runs through a file
    let kind: 'dir' | 'file' | null = 'dir';
    let followed = 0;
    while (pending.length > 0 && kind !== null) {
      if (kind === 'file') {
        kind = null;
        break;
      }
      const name = pending.shift()!;
      if (name === '.') continue;
      if (name === '..') {
        current = path.posix.dirname(current);
        continue;
      }
      const next = current === '/' ? `/${name}` : `${current}/${name}`;
      const entryKind = view.lstat(next);
      if (entryKind === 'symlink') {
        if (++followed > MAX_SYMLINKS) {
          throw new JailStepError('root plan', `too many symlinks resolving ${requestedPath}`);
        }
        const target = view.readlink(next);
        symlinks.set(next, target);
        pending.unshift(...target.split('/').filter(Boolean));
        if (target.startsWith('/')) current = '/';
      } else {
        current = next;
        kind = entryKind;
      }
    }
    if (kind === null) continue;
    if (current === '/') throw new JailStepError('root plan', `${requestedPath} resolves to /`);
    reals.set(current, kind);
  }

  const binds: RootPlan['binds'] = [];
  const sorted = [...reals.entries()].sort(([a], [b]) => a.length - b.length || (a < b ? -1 : 1));
  for (const [realPath, kind] of sorted) {
    if (binds.some(bind => bind.kind === 'dir' && isWithin(realPath, bind.path))) continue;
    binds.push({ path: realPath, kind });
  }
  const insideBind = (linkPath: string) =>
    binds.some(bind => bind.kind === 'dir' && isWithin(linkPath, bind.path));
  return {
    symlinks: [...symlinks.entries()]
      .filter(([linkPath]) => !insideBind(linkPath))
      .map(([linkPath, target]) => ({ path: linkPath, target })),
    binds,
  };
}

function fsStep(step: string, action: () => void): void {
  try {
    action();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new JailStepError(step, error instanceof Error ? error.message : String(error), code);
  }
}

/** Remounts every mount a bind made visible read-only, repeating each one's locked flags. */
function remountReadOnly(ffi: JailFfi, target: string): void {
  const entries = parseMountInfo(fs.readFileSync('/proc/self/mountinfo', 'utf8'));
  const mounts = mountsAt(entries, target);
  if (mounts.length === 0) {
    throw new JailStepError(
      `read-only remount of ${target}`,
      "the bind isn't in /proc/self/mountinfo"
    );
  }
  for (const mount of mounts) {
    const flags = MS.REMOUNT | MS.BIND | MS.RDONLY | lockedMountFlags(mount.options);
    checkCall(
      ffi,
      ffi.mount(null, mount.mountPoint, null, flags, null),
      `read-only remount of ${mount.mountPoint}`
    );
  }
}

/**
 * Builds the read-only root under `config.stagingDir` and pivots into it.
 * Throws a `JailStepError` naming the step that failed.
 */
export function buildRoot(
  ffi: JailFfi,
  config: JailNamespaceConfig,
  paths: JailReadablePaths
): void {
  const staging = config.stagingDir;
  let stagingReal = '';
  fsStep('staging dir', () => {
    stagingReal = fs.realpathSync(staging);
  });
  if (stagingReal !== staging) {
    throw new JailStepError(
      'staging dir',
      `${staging} is not a real path (it resolves to ${stagingReal})`
    );
  }
  const plan = planRoot([...paths.readDirs, ...paths.readFiles, ...paths.execFiles]);
  for (const bind of plan.binds) {
    if (isWithin(staging, bind.path) || isWithin(bind.path, staging)) {
      throw new JailStepError('staging dir', `${staging} overlaps the readable path ${bind.path}`);
    }
  }

  checkCall(ffi, ffi.mount(null, '/', null, MS.REC | MS.PRIVATE, null), 'make / private');
  checkCall(
    ffi,
    ffi.mount('tmpfs', staging, 'tmpfs', MS.NOSUID | MS.NODEV | MS.NOEXEC, 'size=1m,mode=0755'),
    'tmpfs on the staging dir'
  );

  for (const link of plan.symlinks) {
    const linkPath = path.join(staging, link.path);
    fsStep(`symlink ${link.path}`, () => {
      fs.mkdirSync(path.dirname(linkPath), { recursive: true });
      fs.symlinkSync(link.target, linkPath);
    });
  }
  for (const bind of plan.binds) {
    const target = path.join(staging, bind.path);
    fsStep(`mount point for ${bind.path}`, () => {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (bind.kind === 'dir') fs.mkdirSync(target, { recursive: true });
      else fs.writeFileSync(target, '', { flag: 'wx' });
    });
    checkCall(ffi, ffi.mount(bind.path, target, null, MS.BIND | MS.REC, null), `bind ${bind.path}`);
    remountReadOnly(ffi, target);
  }

  checkCall(ffi, ffi.chdir(staging), 'chdir to the staging dir');
  // The old root ends up stacked on the new one, then gets detached
  checkCall(ffi, ffi.pivotRoot('.', '.'), 'pivot_root');
  checkCall(ffi, ffi.umount2('.', MNT_DETACH), 'detach the old root');
  checkCall(ffi, ffi.chdir('/'), 'chdir /');
  const rootFlags = MS.REMOUNT | MS.BIND | MS.RDONLY | MS.NOSUID | MS.NODEV | MS.NOEXEC;
  checkCall(ffi, ffi.mount(null, '/', null, rootFlags, null), 'read-only remount of /');
  checkCall(ffi, ffi.sethostname(config.hostname), 'sethostname');
}
