/**
 * Separate-UID layer of `v8-jail`: when the server runs as root (Docker's
 * default), the engine host runs as an unprivileged UID instead
 * (`JS_JAIL_UID` / `JS_JAIL_GID`, default 65534). That's a filesystem layer
 * only if the server's secrets are closed to that UID, so the probe checks
 * them here by stat math: the mode bits of each path and its ancestors,
 * matched the way the kernel picks owner, group or other bits.
 *
 * Supplementary groups are dropped at spawn (libuv calls `setgroups(0)`
 * when it changes uid), so only the primary gid can match a group. POSIX
 * ACLs aren't read: an ACL entry granting the UID access goes unnoticed.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { ServerConfig } from '../../config';

export interface JailIdentity {
  uid: number;
  gid: number;
}

/** The UID and GID the host runs as, or null when the server isn't root and can't switch. */
export function jailIdentity(
  config: Pick<ServerConfig, 'jsJailUid' | 'jsJailGid'>,
  processUid: number
): JailIdentity | null {
  if (processUid !== 0) return null;
  return { uid: config.jsJailUid, gid: config.jsJailGid };
}

/** A path whose contents the jail must not read, and what it holds. */
export interface SecretPath {
  path: string;
  label: string;
}

export interface PathProblem {
  path: string;
  why: string;
}

/**
 * Every path holding the server's secrets or users' files: the SQLite
 * database dir (the CEK-encrypted data and its WAL), the filesystem VFS root
 * and extra roots, the claude-agent and agy working dirs, the env file
 * (API keys may sit in it) and the server user's home (`~/.claude` and
 * `~/.gemini` hold CLI sign-ins). The CEK itself is never on disk: clients
 * send it at `init`. Relative paths resolve against `cwd`, as the server
 * opens them.
 */
export function secretPathsFromConfig(
  config: Pick<
    ServerConfig,
    | 'storagePath'
    | 'vfsMode'
    | 'vfsBasePath'
    | 'vfsAccessConfig'
    | 'claudeAgentSessionDir'
    | 'agySessionDir'
  >,
  extra: { envFile?: string; homeDir?: string; cwd?: string } = {}
): SecretPath[] {
  const cwd = extra.cwd ?? process.cwd();
  const secrets: SecretPath[] = [
    {
      path: path.dirname(path.resolve(cwd, config.storagePath)),
      label: 'the data dir, which holds the SQLite database',
    },
  ];
  if (config.vfsMode === 'filesystem') {
    secrets.push({
      path: config.vfsBasePath,
      label: "the filesystem VFS root (every project's files)",
    });
  }
  for (const root of config.vfsAccessConfig.globalAllowedRoots) {
    secrets.push({ path: root, label: 'a VFS extra root' });
  }
  for (const [projectId, roots] of config.vfsAccessConfig.projectAllowedRoots) {
    for (const root of roots) {
      secrets.push({ path: root, label: `a VFS extra root of project ${projectId}` });
    }
  }
  secrets.push(
    { path: config.claudeAgentSessionDir, label: 'the claude-agent working dir' },
    { path: config.agySessionDir, label: 'the agy working dir' }
  );
  if (extra.envFile) {
    secrets.push({ path: extra.envFile, label: 'the env file' });
  }
  if (extra.homeDir) {
    const label = "the server user's home (CLI sign-ins under ~/.claude and ~/.gemini)";
    if (path.resolve(cwd, extra.homeDir) === '/') {
      // HOME=/ (a container `--user <uid>` with no passwd entry, systemd
      // DynamicUser): `/` would hold every file, so only the sign-ins count
      secrets.push({ path: '/.claude', label }, { path: '/.gemini', label });
    } else {
      secrets.push({ path: extra.homeDir, label });
    }
  }

  const seen = new Set<string>();
  return secrets
    .map(secret => ({ ...secret, path: path.resolve(cwd, secret.path) }))
    .filter(secret => {
      if (seen.has(secret.path)) return false;
      seen.add(secret.path);
      return true;
    });
}

const READ = 4;
const SEARCH = 1;

/** The rwx triple the kernel checks for this identity: owner, else group, else other. */
function permissionBits(stats: fs.Stats, identity: JailIdentity): number {
  if (stats.uid === identity.uid) return (stats.mode >> 6) & 7;
  if (stats.gid === identity.gid) return (stats.mode >> 3) & 7;
  return stats.mode & 7;
}

function describeEntry(stats: fs.Stats): string {
  const mode = (stats.mode & 0o7777).toString(8).padStart(4, '0');
  return `mode ${mode}, owner ${stats.uid}:${stats.gid}`;
}

/** Directories from `/` down to the parent of `target`. */
function ancestorsOf(target: string): string[] {
  const dirs: string[] = [];
  let dir = path.dirname(target);
  while (true) {
    dirs.unshift(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return dirs;
}

type Reach =
  | { reachable: true; realPath: string; stats: fs.Stats }
  | { reachable: false; realPath: string; blockedBy: string; stats: fs.Stats }
  | { missing: true }
  | { unchecked: string };

/** Whether the identity can get through every ancestor of the path's real location. */
function reach(target: string, identity: JailIdentity): Reach {
  try {
    const realPath = fs.realpathSync(target);
    const stats = fs.statSync(realPath);
    for (const dir of ancestorsOf(realPath)) {
      const dirStats = fs.statSync(dir);
      if (!(permissionBits(dirStats, identity) & SEARCH)) {
        return {
          reachable: false,
          realPath,
          blockedBy: `${dir} (${describeEntry(dirStats)})`,
          stats,
        };
      }
    }
    return { reachable: true, realPath, stats };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { missing: true };
    return { unchecked: error instanceof Error ? error.message : String(error) };
  }
}

function shownPath(target: string, realPath: string): string {
  return realPath === target ? target : `${target} (really ${realPath})`;
}

/**
 * Secret paths the identity could read. A path is closed when an ancestor
 * denies search, or when it denies search itself (a dir) or read (a file).
 * A searchable dir counts as open even when it denies listing: files in it
 * can still be opened by name. Paths that don't exist are skipped; one the
 * server can't stat counts as exposed, since nothing shows it's closed.
 */
export function findExposedSecrets(
  secrets: readonly SecretPath[],
  identity: JailIdentity
): PathProblem[] {
  const exposed: PathProblem[] = [];
  for (const secret of secrets) {
    const found = reach(secret.path, identity);
    if ('missing' in found) continue;
    if ('unchecked' in found) {
      exposed.push({
        path: secret.path,
        why: `${secret.path}, ${secret.label}, can't be checked: ${found.unchecked}.`,
      });
      continue;
    }
    if (!found.reachable) continue;
    const bits = permissionBits(found.stats, identity);
    const isDir = found.stats.isDirectory();
    const open = isDir ? bits & SEARCH : bits & READ;
    if (!open) continue;
    const where = shownPath(secret.path, found.realPath);
    const fix =
      found.stats.uid === identity.uid
        ? `\`chown\` it to the server's user: uid ${identity.uid} owns it`
        : `\`chmod ${isDir ? '700' : '600'} ${found.realPath}\`, or move it under a dir closed to that user`;
    exposed.push({
      path: secret.path,
      why: `${where}, ${secret.label}, is ${isDir ? 'searchable' : 'readable'} by uid ${identity.uid} / gid ${identity.gid} (${describeEntry(found.stats)}). Fix: ${fix}.`,
    });
  }
  return exposed;
}

/**
 * Paths the jail needs that the identity can't read: `paths` need read (and
 * search for a dir), `execPaths` read and execute (the node binary and its
 * ELF interpreter). A missing path counts as unreadable.
 */
export function findUnreadable(
  paths: readonly string[],
  identity: JailIdentity,
  execPaths: readonly string[] = []
): PathProblem[] {
  const problems: PathProblem[] = [];
  const check = (target: string, exec: boolean) => {
    const found = reach(target, identity);
    if ('missing' in found) {
      problems.push({ path: target, why: `${target} doesn't exist.` });
      return;
    }
    if ('unchecked' in found) {
      problems.push({ path: target, why: `${target} can't be checked: ${found.unchecked}.` });
      return;
    }
    const where = shownPath(target, found.realPath);
    if (!found.reachable) {
      problems.push({
        path: target,
        why: `${where} is out of reach for uid ${identity.uid}: ${found.blockedBy} denies it search.`,
      });
      return;
    }
    const bits = permissionBits(found.stats, identity);
    const isDir = found.stats.isDirectory();
    const needed = READ | (isDir || exec ? SEARCH : 0);
    if ((bits & needed) !== needed) {
      const access = isDir ? 'list' : exec ? 'run' : 'read';
      problems.push({
        path: target,
        why: `uid ${identity.uid} / gid ${identity.gid} can't ${access} ${where} (${describeEntry(found.stats)}).`,
      });
    }
  };
  for (const target of paths) check(target, false);
  for (const target of execPaths) check(target, true);
  return problems;
}
