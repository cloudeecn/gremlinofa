/**
 * Server side of a `v8-jail` spawn: what the jail may read, the launcher's
 * config, the launch chain, and the checks once the host says it's ready.
 *
 * Chain: [test wrapper] → [`systemd-run --user --scope …`] → [`unshare
 * --user … --fork`] → `node launcher.js` → `execve` node `host.js`. Every
 * part before the launcher execs in place except `unshare --fork`, so the
 * host is the spawned process, or unshare's only child with namespaces.
 *
 * Paths are real paths throughout (`resolveJailInstall`): the namespace
 * root binds what the config names, and Node's permission model compares
 * the paths a module loads from, which `require` has already resolved.
 *
 * No `koffi` here: this runs in the server.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { JS_LAYER_IDS, type JsLayerId } from '../../../shared/protocol/jsEngineSupport';
import { hostEnv, hostNodeArgs, type HostSpawnOptions, type JailChainSpawn } from '../hostProcess';
import type { HostReadyMessage, JsHostBackend } from '../protocol';
import {
  moveIntoLeaf,
  readCgroupLimits,
  type CgroupLeaf,
  type CgroupLimits,
  type DelegatedCgroup,
  type SystemdRunCgroup,
} from './cgroupLayer';
import { elfInterpreter } from './elfInterpreter';
import {
  JAIL_CONFIG_ENV,
  JAIL_HOST_ENV,
  JAIL_KOFFI_ENV,
  type JailArch,
  type JailLaunchConfig,
  type JailLauncherReport,
  type JailNamespaceConfig,
  type JailReadablePaths,
} from './jailProtocol';
import { verifyJailHost, type JailVerification } from './jailVerify';
import {
  DEFAULT_PROC_ROOT,
  ProcReadError,
  childPids,
  inspectProcess,
  parseCgroupFile,
  parseProcStatus,
  readNamespaceIds,
  type NamespaceIds,
} from './procInspect';
import type { JailIdentity, SecretPath } from './separateUid';

export const JAIL_HOSTNAME = 'gremlin-jail';

/** stdio and the channel */
export const JAIL_KEEP_FDS = [0, 1, 2, 3];

export const UNSHARE_ARGS = [
  '--user',
  '--map-root-user',
  '--mount',
  '--pid',
  '--net',
  '--ipc',
  '--uts',
  '--cgroup',
  '--fork',
];

/** Top-level lib dirs, where they exist; merged-usr links (`/lib → usr/lib`) are recreated in the root */
const TOP_LIB_DIRS = ['/lib', '/lib32', '/lib64', '/libx32'];

/** Holds what the admin installed by hand, the server itself often among it */
const USR_LOCAL = 'local';

/** Multiarch subdirs, listed too in case one is a link out of its parent */
const MULTIARCH_DIRS: Record<JailArch, readonly string[]> = {
  x86_64: ['x86_64-linux-gnu'],
  arm64: ['aarch64-linux-gnu'],
};

const LD_SO_CACHE = '/etc/ld.so.cache';
/** `node-gyp-build` and `koffi` check it to tell musl from glibc */
const ALPINE_RELEASE = '/etc/alpine-release';

/** The code a jailed host runs and loads, all as real paths. */
export interface JailInstall {
  hostBundlePath: string;
  launcherPath: string;
  /** Empty OpenSSL config next to the host: Node exits when it can't read the default one */
  opensslConfigPath: string;
  koffiEntryPath: string;
  /** Dirs of `koffi` and its platform package (`@koromix/koffi-<platform>-<arch>`) */
  koffiDirs: string[];
  /** null when `isolated-vm` isn't installed: the host runs `node:vm` */
  ivmEntryPath: string | null;
  /** Dirs of `isolated-vm` and `node-gyp-build`; empty without `isolated-vm` */
  ivmDirs: string[];
  nodePath: string;
  /** `PT_INTERP` of the node binary; null for a static one */
  nodeInterpreter: string | null;
}

export function existingFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The dir of the package named `name` that holds `entry`: the first dir up
 * from it with a `package.json` naming that package (a nested
 * `{"type":"module"}` file doesn't count).
 */
export function packageDir(entry: string, name: string): string {
  let dir = path.dirname(fs.realpathSync(entry));
  for (;;) {
    const manifest = path.join(dir, 'package.json');
    if (fs.existsSync(manifest)) {
      try {
        if ((JSON.parse(fs.readFileSync(manifest, 'utf8')) as { name?: unknown }).name === name) {
          return dir;
        }
      } catch {
        // Not JSON: keep walking
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`No ${name} package above ${entry}`);
    dir = parent;
  }
}

/** `koffi`'s prebuilt binaries live in a package per platform and arch. */
export function koffiPlatformPackage(): string {
  return `@koromix/koffi-${process.platform}-${process.arch}`;
}

/**
 * Real paths of everything a jailed host runs and loads. Throws, naming the
 * piece, when one can't be found.
 */
export function resolveJailInstall(input: {
  hostBundlePath: string;
  launcherPath: string;
  koffiEntryPath: string;
  ivmEntryPath: string | null;
}): JailInstall {
  const hostBundlePath = fs.realpathSync(input.hostBundlePath);
  const koffiEntryPath = fs.realpathSync(input.koffiEntryPath);
  const platformPackage = koffiPlatformPackage();
  const koffiDirs = [
    packageDir(koffiEntryPath, 'koffi'),
    packageDir(
      createRequire(koffiEntryPath).resolve(`${platformPackage}/package.json`),
      platformPackage
    ),
  ];
  let ivmEntryPath: string | null = null;
  const ivmDirs: string[] = [];
  if (input.ivmEntryPath) {
    ivmEntryPath = fs.realpathSync(input.ivmEntryPath);
    ivmDirs.push(
      packageDir(ivmEntryPath, 'isolated-vm'),
      packageDir(createRequire(ivmEntryPath).resolve('node-gyp-build'), 'node-gyp-build')
    );
  }
  const nodePath = fs.realpathSync(process.execPath);
  return {
    hostBundlePath,
    launcherPath: fs.realpathSync(input.launcherPath),
    opensslConfigPath: path.join(path.dirname(hostBundlePath), 'empty-openssl.cnf'),
    koffiEntryPath,
    koffiDirs,
    ivmEntryPath,
    ivmDirs,
    nodePath,
    nodeInterpreter: elfInterpreter(nodePath),
  };
}

function isWithin(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  // `..data` is a name inside `parent`; only `..` itself or `../…` leaves it
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/** The lookups `readableBaseDirs` makes, so tests can hand it a made-up tree. */
export interface BaseDirView {
  /** Entry names in `dir`; empty when it can't be listed */
  list(dir: string): string[];
  /** The real path, or null when it's missing (a dangling link too) */
  realpath(entryPath: string): string | null;
  /** Whether it is a directory, following symlinks; false when that can't be told */
  isDirectory(entryPath: string): boolean;
}

export const hostBaseDirView: BaseDirView = {
  list(dir) {
    try {
      return fs.readdirSync(dir);
    } catch {
      return [];
    }
  },
  realpath(entryPath) {
    try {
      return fs.realpathSync(entryPath);
    } catch {
      return null;
    }
  },
  isDirectory(entryPath) {
    // A link loop (ELOOP) or a dir out of the server's reach (EACCES) throws
    // even with throwIfNoEntry off; either way the jail can't use it
    try {
      return fs.statSync(entryPath, { throwIfNoEntry: false })?.isDirectory() ?? false;
    } catch {
      return false;
    }
  },
};

/**
 * The system dirs every jailed host may read, the same for the namespace
 * root and Landlock: each dir directly in `/usr` except `/usr/local`, the
 * top-level lib dirs that exist, and a multiarch subdir of one of them that
 * really lives outside all of them. Distro builds of Node load parts of
 * themselves from `/usr/share` (Debian's `/usr/share/nodejs`), and the zone
 * files are there too.
 *
 * A `/usr` entry counts only when it is a dir whose real path lies below
 * `/usr` and clear of `/usr/local`: Fedora's `/usr/tmp → ../var/tmp` would
 * open `/var/tmp`, a legacy `/usr/X11R6 → .` all of `/usr`, and an admin's
 * `/usr/opt → local/opt` part of `/usr/local`. Not in it: `/bin`, `/sbin`
 * (merged into `/usr` or not needed), `/etc`, `/var`, `/opt`, `/usr/local`
 * and `/home`.
 */
export function readableBaseDirs(arch: JailArch, view: BaseDirView = hostBaseDirView): string[] {
  const dirs: string[] = [];
  const usrReal = view.realpath('/usr');
  if (usrReal !== null) {
    const localReal = view.realpath(`/usr/${USR_LOCAL}`);
    for (const name of [...view.list('/usr')].sort()) {
      if (name === USR_LOCAL) continue;
      const candidate = `/usr/${name}`;
      const real = view.realpath(candidate);
      if (real === null || real === usrReal || !isWithin(real, usrReal)) continue;
      if (localReal !== null && (isWithin(real, localReal) || isWithin(localReal, real))) continue;
      if (view.isDirectory(candidate)) dirs.push(candidate);
    }
  }
  for (const dir of TOP_LIB_DIRS) {
    if (view.realpath(dir) !== null && view.isDirectory(dir)) dirs.push(dir);
  }
  const realDirs = dirs.map(dir => view.realpath(dir) ?? dir);
  for (const dir of [...dirs]) {
    for (const subdir of MULTIARCH_DIRS[arch]) {
      const candidate = path.posix.join(dir, subdir);
      const real = view.realpath(candidate);
      if (real === null || !view.isDirectory(candidate)) continue;
      if (realDirs.some(parent => isWithin(real, parent))) continue;
      dirs.push(candidate);
      realDirs.push(real);
    }
  }
  return dirs;
}

/**
 * What the host may read and run: the bundle dir, the native packages it
 * loads, the readable base (`readableBaseDirs`), the loader cache,
 * `/etc/alpine-release` where it exists (`node-gyp-build` and `koffi` read it
 * to pick a musl build), `extraFiles` (what the startup trace saw Node open
 * outside all that, or the fallback `/etc` files), the node binary and its
 * ELF interpreter. Never the data dir, the env file or a home dir: those are
 * checked against it (`readableSetProblem`).
 */
export function jailReadablePaths(
  install: JailInstall,
  backend: JsHostBackend,
  arch: JailArch,
  extraFiles: readonly string[] = []
): JailReadablePaths {
  return {
    readDirs: [
      path.dirname(install.hostBundlePath),
      ...install.koffiDirs,
      ...(backend === 'isolate' ? install.ivmDirs : []),
      ...readableBaseDirs(arch),
    ],
    readFiles: [...new Set([...[LD_SO_CACHE, ALPINE_RELEASE].filter(existingFile), ...extraFiles])],
    execFiles: [install.nodePath, ...(install.nodeInterpreter ? [install.nodeInterpreter] : [])],
  };
}

function realOrSelf(entryPath: string): string {
  return fs.existsSync(entryPath) ? fs.realpathSync(entryPath) : entryPath;
}

/**
 * Why `paths` would open more than invariant 3 allows, or null: a readable
 * dir that is `/`, or that holds one of `protectedPaths` (the server's
 * secrets, such as its data dir, env file and home); a readable file that is
 * one of them or lies inside one (a secret at `/` excepted: it would refuse
 * every file). Real paths on both sides. The server's install isn't one: it
 * holds the built server and public packages, and a server under `/usr`
 * (`/usr/src/app`, `/usr/lib/node_modules`) is readable through the base.
 */
export function readableSetProblem(
  paths: JailReadablePaths,
  protectedPaths: readonly SecretPath[]
): string | null {
  const secrets = protectedPaths.map(secret => ({
    ...secret,
    real: realOrSelf(secret.path),
    resolved: path.resolve(secret.path),
  }));
  for (const dir of paths.readDirs) {
    if (path.resolve(dir) === '/') return 'the jail would read the whole filesystem (/)';
    const realDir = realOrSelf(dir);
    for (const secret of secrets) {
      if (isWithin(secret.real, realDir)) {
        return `the jail would read ${dir}, which holds ${secret.label} (${secret.path})`;
      }
    }
  }
  for (const file of paths.readFiles) {
    const names = [realOrSelf(file), path.resolve(file)];
    for (const secret of secrets) {
      // A secret at `/` (a home of `/`) holds every file; the dir rule above
      // already keeps the jail off `/` itself
      const roots = [secret.real, secret.resolved].filter(root => root !== '/');
      if (!names.some(name => roots.some(root => isWithin(name, root)))) continue;
      const relation = names.some(name => roots.includes(name)) ? 'is' : 'lies inside';
      return `the jail would read ${file}, which ${relation} ${secret.label} (${secret.path})`;
    }
  }
  return null;
}

/** Which layers a spawn asks for. */
export interface JailLayerChoice {
  backend: JsHostBackend;
  /** null runs the chain without `unshare` */
  namespaces: JailNamespaceConfig | null;
  landlock: boolean;
  /** null: no cgroup layer */
  cgroup: DelegatedCgroup | SystemdRunCgroup | null;
  /** The uid / gid the chain runs as; null keeps the server's */
  identity: JailIdentity | null;
}

export interface JailSpawnPlan {
  choice: JailLayerChoice;
  config: JailLaunchConfig;
  chain: Omit<JailChainSpawn, 'findHostPid'>;
}

export interface JailPlanInput {
  install: JailInstall;
  choice: JailLayerChoice;
  arch: JailArch;
  probe: boolean;
  /** The host's own settings; paths and backend are taken from `install` and `choice` */
  host: Pick<
    HostSpawnOptions,
    'memoryLimitMb' | 'maxFsArgBytes' | 'maxConsoleEntries' | 'watchdogGraceMs' | 'timeZone'
  >;
  nodeVersion: string;
  /** Absolute path of `unshare`; required when `choice.namespaces` is set */
  unsharePath: string | null;
  /** Test seam: argv in front of the whole chain. It must exec what follows in place */
  wrapper?: readonly string[];
  /** Files beyond the readable base: the probe's trace additions or the fallback `/etc` files */
  extraFiles?: readonly string[];
}

/** The launcher config and the chain for one spawn. Throws when the choice can't be built. */
export function buildJailSpawnPlan(input: JailPlanInput): JailSpawnPlan {
  const { install, choice } = input;
  if (choice.backend === 'isolate' && !install.ivmEntryPath) {
    throw new Error('The isolate backend needs isolated-vm');
  }
  const hostOptions: HostSpawnOptions = {
    backend: choice.backend,
    hostBundlePath: install.hostBundlePath,
    ivmEntryPath: choice.backend === 'isolate' ? install.ivmEntryPath : null,
    memoryLimitMb: input.host.memoryLimitMb,
    label: 'v8-jail',
    readyTimeoutMs: 0,
    maxFsArgBytes: input.host.maxFsArgBytes,
    maxConsoleEntries: input.host.maxConsoleEntries,
    watchdogGraceMs: input.host.watchdogGraceMs,
    timeZone: input.host.timeZone,
  };
  const paths = jailReadablePaths(install, choice.backend, input.arch, input.extraFiles);
  const config: JailLaunchConfig = {
    probe: input.probe,
    arch: input.arch,
    nodePath: install.nodePath,
    hostArgs: [
      `--openssl-config=${install.opensslConfigPath}`,
      ...hostNodeArgs(hostOptions, input.nodeVersion, {
        readable: install.koffiDirs,
        addons: true,
      }),
    ],
    hostEnv: {
      ...hostEnv(hostOptions),
      [JAIL_HOST_ENV]: '1',
      [JAIL_KOFFI_ENV]: install.koffiEntryPath,
    },
    ...paths,
    namespaces: choice.namespaces,
    landlock: choice.landlock,
    keepFds: JAIL_KEEP_FDS,
  };

  const argv = [...(input.wrapper ?? [])];
  const env: Record<string, string> = {
    [JAIL_CONFIG_ENV]: JSON.stringify(config),
    [JAIL_KOFFI_ENV]: install.koffiEntryPath,
  };
  if (choice.cgroup?.kind === 'systemd-run') {
    argv.push(...choice.cgroup.argsPrefix);
    Object.assign(env, choice.cgroup.env);
  }
  if (choice.namespaces) {
    if (!input.unsharePath) throw new Error('The namespace layer needs unshare');
    argv.push(input.unsharePath, ...UNSHARE_ARGS, '--');
  }
  argv.push(install.nodePath, install.launcherPath);
  return {
    choice,
    config,
    chain: {
      argv,
      env,
      ...(choice.identity ? { uid: choice.identity.uid, gid: choice.identity.gid } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// After the spawn
// ---------------------------------------------------------------------------

/** Children by `PPid`, for kernels without `/proc/<pid>/task/<pid>/children`. */
function childPidsByScan(pid: number, procRoot: string): number[] {
  const children: number[] = [];
  for (const entry of fs.readdirSync(procRoot)) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const status = fs.readFileSync(path.join(procRoot, entry, 'status'), 'utf8');
      if (Number(/^PPid:\s*(\d+)/m.exec(status)?.[1]) === pid) children.push(Number(entry));
    } catch {
      // Exited while listed
    }
  }
  return children;
}

/** Children of `pid`, by `PPid` scan where the kernel has no `children` file. */
function childrenOf(pid: number, procRoot: string): number[] {
  try {
    return childPids(pid, procRoot);
  } catch (error) {
    if (!(error instanceof ProcReadError) || error.kind !== 'unavailable') throw error;
    return childPidsByScan(pid, procRoot);
  }
}

/**
 * The host's pid as the server sees it. With namespaces it's unshare's only
 * child (the chain before unshare execs in place, so the spawned process is
 * unshare); without, the spawned process became the host. null while
 * unshare hasn't forked yet, and again once unshare has reaped it.
 */
export function findJailedHostPid(
  spawnedPid: number,
  namespaces: boolean,
  procRoot: string = DEFAULT_PROC_ROOT
): number | null {
  if (!namespaces) return spawnedPid;
  const children = childrenOf(spawnedPid, procRoot);
  if (children.length > 1) {
    throw new Error(
      `unshare (pid ${spawnedPid}) has ${children.length} children, expected only the host`
    );
  }
  return children[0] ?? null;
}

/**
 * Whether `unshare` (the spawned process) forked before the server moved it
 * into its delegated leaf: a child that isn't in the leaf. That child's
 * startup memory (node, the backend, the V8 heap) would stay charged to the
 * server's cgroup even after a move, since cgroup v2 moves no charges, so
 * the spawn is redone. Called right after the early move, so a child forked
 * since is in the leaf already. False when the children can't be read.
 */
export function forkedBeforeLeafMove(
  spawnedPid: number,
  leaf: CgroupLeaf,
  procRoot: string = DEFAULT_PROC_ROOT
): boolean {
  let children: number[];
  try {
    children = childrenOf(spawnedPid, procRoot);
  } catch {
    return false;
  }
  return children.some(child => {
    try {
      const cgroup = fs.readFileSync(path.join(procRoot, String(child), 'cgroup'), 'utf8');
      return parseCgroupFile(cgroup) !== leaf.path;
    } catch {
      // Gone already: nothing of it is charged anywhere
      return false;
    }
  });
}

/** What the server itself looks like, for comparing a host against. */
export interface ServerView {
  namespaces: NamespaceIds;
  uid: number;
  seccompFilters: number | null;
  cgroupPath: string | null;
}

export function readServerView(procRoot: string = DEFAULT_PROC_ROOT): ServerView {
  const status = parseProcStatus(fs.readFileSync(path.join(procRoot, 'self', 'status'), 'utf8'));
  return {
    namespaces: readNamespaceIds('self', procRoot),
    uid: process.getuid?.() ?? -1,
    seccompFilters: status.seccompFilters,
    cgroupPath: parseCgroupFile(fs.readFileSync(path.join(procRoot, 'self', 'cgroup'), 'utf8')),
  };
}

export interface SpawnedJail {
  spawnedPid: number;
  report: JailLauncherReport;
  ready: HostReadyMessage;
}

export interface JailCheckContext {
  limits: CgroupLimits;
  /** The host's leaf when the cgroup layer is delegated */
  leaf: CgroupLeaf | null;
  cgroupRoot: string;
  procRoot?: string;
}

export interface JailCheck {
  hostPid: number;
  verification: JailVerification;
}

/**
 * Finds the host, moves it into its delegated leaf, and verifies it from
 * outside. Its layers are the verdict's `on` list; `fatal` means it must not
 * run anything. Throws when the host can't be found or inspected.
 */
export function checkSpawnedJail(
  spawned: SpawnedJail,
  plan: JailSpawnPlan,
  context: JailCheckContext
): JailCheck {
  const procRoot = context.procRoot ?? DEFAULT_PROC_ROOT;
  const { choice } = plan;
  const hostPid = findJailedHostPid(spawned.spawnedPid, choice.namespaces !== null, procRoot);
  if (hostPid === null) throw new Error(`unshare (pid ${spawned.spawnedPid}) has no child`);
  // In the leaf already: a spawn whose host started outside it is redone
  // (forkedBeforeLeafMove), so this move is a safety net
  let moveError: string | null = null;
  if (context.leaf) {
    try {
      moveIntoLeaf(context.leaf, [hostPid]);
    } catch (error) {
      moveError = error instanceof Error ? error.message : String(error);
    }
  }

  const host = inspectProcess(hostPid, procRoot, { namespaces: choice.namespaces !== null });
  const server = readServerView(procRoot);
  let expectedPath: string | null = null;
  if (context.leaf) {
    expectedPath = context.leaf.path;
  } else if (choice.cgroup?.kind === 'systemd-run') {
    // The scope's path is systemd's pick: wherever the spawned process landed
    expectedPath = parseCgroupFile(
      fs.readFileSync(path.join(procRoot, String(spawned.spawnedPid), 'cgroup'), 'utf8')
    );
  }
  const cgroupLimits =
    expectedPath !== null && host.cgroupPath !== null
      ? readCgroupLimits(context.cgroupRoot, host.cgroupPath)
      : null;

  const verification = verifyJailHost({
    host,
    server,
    report: spawned.report,
    ready: { isolate: spawned.ready.isolate, hostFilter: spawned.ready.hostFilter === true },
    enabled: {
      namespaces: choice.namespaces !== null,
      landlock: choice.landlock,
      identity: choice.identity,
      cgroup: expectedPath !== null ? { path: expectedPath, limits: context.limits } : null,
    },
    cgroupLimits,
  });
  if (moveError !== null && context.leaf) {
    return {
      hostPid,
      verification: withLayerOff(
        verification,
        'cgroup',
        `The host couldn't be moved into its cgroup ${context.leaf.path}: ${moveError}`
      ),
    };
  }
  if (expectedPath !== null && expectedPath === server.cgroupPath) {
    return {
      hostPid,
      verification: withLayerOff(
        verification,
        'cgroup',
        `The host runs in the server's own cgroup (${expectedPath}), not one of its own.`
      ),
    };
  }
  return { hostPid, verification };
}

function withLayerOff(
  verification: JailVerification,
  id: JsLayerId,
  reason: string
): JailVerification {
  const off = [...verification.off.filter(layer => layer.id !== id), { id, reason }];
  off.sort((a, b) => JS_LAYER_IDS.indexOf(a.id) - JS_LAYER_IDS.indexOf(b.id));
  return { ...verification, on: verification.on.filter(layer => layer !== id), off };
}
