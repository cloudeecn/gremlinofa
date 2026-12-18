/**
 * Landlock for the jail launcher: every filesystem right the kernel's ABI
 * knows is handled, and only reading (plus executing the node binary and its
 * ELF interpreter) is granted back, beneath the paths the config names. TCP
 * bind and connect are handled and never granted (ABI 4), and signals and
 * abstract unix sockets are scoped to the domain (ABI 6).
 *
 * Landlock restricts the calling thread only, with no all-threads flag up to
 * ABI 7, so the launcher applies it to itself before it execs the host;
 * every thread the host starts inherits the domain.
 */

import fs from 'node:fs';
import { JailStepError, checkCall, errnoName, failedStep, type JailFfi } from './ffi';
import type { JailLandlockResult, JailReadablePaths } from './jailProtocol';

/** `LANDLOCK_ACCESS_FS_*` */
export const LANDLOCK_ACCESS_FS = {
  EXECUTE: 1n << 0n,
  WRITE_FILE: 1n << 1n,
  READ_FILE: 1n << 2n,
  READ_DIR: 1n << 3n,
  REMOVE_DIR: 1n << 4n,
  REMOVE_FILE: 1n << 5n,
  MAKE_CHAR: 1n << 6n,
  MAKE_DIR: 1n << 7n,
  MAKE_REG: 1n << 8n,
  MAKE_SOCK: 1n << 9n,
  MAKE_FIFO: 1n << 10n,
  MAKE_BLOCK: 1n << 11n,
  MAKE_SYM: 1n << 12n,
  /** ABI 2 */
  REFER: 1n << 13n,
  /** ABI 3 */
  TRUNCATE: 1n << 14n,
  /** ABI 5 */
  IOCTL_DEV: 1n << 15n,
} as const;

/** `LANDLOCK_ACCESS_NET_*` (ABI 4) */
export const LANDLOCK_ACCESS_NET = { BIND_TCP: 1n << 0n, CONNECT_TCP: 1n << 1n } as const;

/** `LANDLOCK_SCOPE_*` (ABI 6) */
export const LANDLOCK_SCOPE = { ABSTRACT_UNIX_SOCKET: 1n << 0n, SIGNAL: 1n << 1n } as const;

const LANDLOCK_CREATE_RULESET_VERSION = 1;

/** Rights a rule on a non-directory may carry; the kernel answers EINVAL to any other. */
const FILE_RIGHTS =
  LANDLOCK_ACCESS_FS.EXECUTE |
  LANDLOCK_ACCESS_FS.WRITE_FILE |
  LANDLOCK_ACCESS_FS.READ_FILE |
  LANDLOCK_ACCESS_FS.TRUNCATE |
  LANDLOCK_ACCESS_FS.IOCTL_DEV;

/** Filesystem rights ABI `abi` handles: bits 0–12 from ABI 1, then REFER, TRUNCATE, IOCTL_DEV. */
export function handledAccessFs(abi: number): bigint {
  if (abi < 1) return 0n;
  let mask = (1n << 13n) - 1n;
  if (abi >= 2) mask |= LANDLOCK_ACCESS_FS.REFER;
  if (abi >= 3) mask |= LANDLOCK_ACCESS_FS.TRUNCATE;
  if (abi >= 5) mask |= LANDLOCK_ACCESS_FS.IOCTL_DEV;
  return mask;
}

export function handledAccessNet(abi: number): bigint {
  return abi >= 4 ? LANDLOCK_ACCESS_NET.BIND_TCP | LANDLOCK_ACCESS_NET.CONNECT_TCP : 0n;
}

export function landlockScopes(abi: number): bigint {
  return abi >= 6 ? LANDLOCK_SCOPE.ABSTRACT_UNIX_SOCKET | LANDLOCK_SCOPE.SIGNAL : 0n;
}

/** Bytes of `landlock_ruleset_attr` the ABI knows: 8, 16 with the net field, 24 with scopes. */
export function rulesetAttrSize(abi: number): number {
  if (abi >= 6) return 24;
  if (abi >= 4) return 16;
  return 8;
}

export type PathAccess = 'read' | 'exec';

/**
 * Rights granted beneath one path: reading files and listing for a
 * directory, reading a file, and reading plus executing an exec path that is
 * a file. Never more than ABI `abi` handles.
 */
export function grantedAccess(abi: number, access: PathAccess, isDirectory: boolean): bigint {
  const handled = handledAccessFs(abi);
  if (isDirectory) return (LANDLOCK_ACCESS_FS.READ_FILE | LANDLOCK_ACCESS_FS.READ_DIR) & handled;
  const rights =
    access === 'exec'
      ? LANDLOCK_ACCESS_FS.READ_FILE | LANDLOCK_ACCESS_FS.EXECUTE
      : LANDLOCK_ACCESS_FS.READ_FILE;
  return rights & FILE_RIGHTS & handled;
}

export interface LandlockAbi {
  /** 0 when Landlock is unavailable */
  abi: number;
  /** errno name of the version query when it failed: ENOSYS, EOPNOTSUPP or EPERM matter */
  errno?: string;
}

export function landlockAbi(ffi: JailFfi): LandlockAbi {
  const abi = ffi.landlockCreateRuleset(null, 0, LANDLOCK_CREATE_RULESET_VERSION);
  if (abi > 0) return { abi };
  return { abi: 0, errno: errnoName(ffi.errno()) };
}

const O_PATH = 0x200000;
const O_CLOEXEC = 0x80000;

/** Paths that are simply not there; every other open failure fails the layer. */
const MISSING_PATH_CODES = new Set(['ENOENT', 'ENOTDIR']);

function addPathRule(
  ffi: JailFfi,
  rulesetFd: number,
  abi: number,
  path: string,
  access: PathAccess
): void {
  let fd: number;
  try {
    fd = fs.openSync(path, O_PATH | O_CLOEXEC);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && MISSING_PATH_CODES.has(code)) return;
    const detail = error instanceof Error ? error.message : String(error);
    throw new JailStepError(`opening ${path}`, detail, code);
  }
  try {
    const stat = fs.fstatSync(fd);
    const root = fs.statSync('/');
    // A symlink (or `..`) leading to / would grant the whole filesystem
    if (stat.dev === root.dev && stat.ino === root.ino) {
      throw new JailStepError(`landlock_add_rule ${path}`, 'the path resolves to /');
    }
    const allowed = grantedAccess(abi, access, stat.isDirectory());
    checkCall(ffi, ffi.landlockAddPathRule(rulesetFd, allowed, fd), `landlock_add_rule ${path}`);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Restricts the calling thread to `paths` under ABI `abi.abi`. Never throws:
 * a failure comes back in `applied`, with the ABI query's errno when there
 * was no ABI to use.
 */
export function applyLandlock(
  ffi: JailFfi,
  paths: JailReadablePaths,
  abi: LandlockAbi
): JailLandlockResult {
  const off = { fs: false, tcp: false, signals: false };
  if (abi.abi < 1) {
    return {
      abi: 0,
      ...(abi.errno ? { errno: abi.errno } : {}),
      applied: {
        ok: false,
        step: 'landlock_create_ruleset',
        ...(abi.errno ? { errno: abi.errno } : {}),
        message: `Landlock is unavailable${abi.errno ? ` (${abi.errno})` : ''}`,
      },
      ...off,
    };
  }
  let rulesetFd = -1;
  try {
    rulesetFd = checkCall(
      ffi,
      ffi.landlockCreateRuleset(
        {
          handledAccessFs: handledAccessFs(abi.abi),
          handledAccessNet: handledAccessNet(abi.abi),
          scoped: landlockScopes(abi.abi),
        },
        rulesetAttrSize(abi.abi),
        0
      ),
      'landlock_create_ruleset'
    );
    for (const dir of paths.readDirs) addPathRule(ffi, rulesetFd, abi.abi, dir, 'read');
    for (const file of paths.readFiles) addPathRule(ffi, rulesetFd, abi.abi, file, 'read');
    for (const file of paths.execFiles) addPathRule(ffi, rulesetFd, abi.abi, file, 'exec');
    checkCall(ffi, ffi.landlockRestrictSelf(rulesetFd), 'landlock_restrict_self');
  } catch (error) {
    return { abi: abi.abi, applied: failedStep(error), ...off };
  } finally {
    if (rulesetFd >= 0) fs.closeSync(rulesetFd);
  }
  return {
    abi: abi.abi,
    applied: { ok: true },
    fs: true,
    tcp: abi.abi >= 4,
    signals: abi.abi >= 6,
  };
}
