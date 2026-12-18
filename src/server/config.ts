/**
 * Server configuration — reads from environment variables with sensible
 * defaults. Validates at startup so the server fails fast on misconfiguration.
 */

import path from 'node:path';
import { loadVfsAccessConfig, type VfsAccessConfig } from './vfsEngine/accessConfig.js';

export interface ServerConfig {
  port: number;
  host: string;
  storagePath: string;
  vfsMode: 'encrypted' | 'filesystem';
  vfsBasePath: string;
  vfsAccessConfig: VfsAccessConfig;
  /**
   * Working directory for the spawned `claude` CLI when serving claude-agent
   * provider requests. Defaults to `<dirname(storagePath)>/claude-agent-sessions`
   * so it lands next to the SQLite DB. The SDK doesn't write its session JSONL
   * here (that goes to `$HOME/.claude/projects/...`) — but the dir does need
   * to exist and be writable so the subprocess can chdir into it.
   *
   * Override with `CLAUDE_AGENT_SESSION_DIR` when the storage parent is
   * read-only (typical for `/opt`-style deploys).
   */
  claudeAgentSessionDir: string;
  /**
   * Parent of the workspace every `agy acp` process runs in (agy provider).
   * Defaults to `<dirname(storagePath)>/agy-sessions`; override with
   * `AGY_SESSION_DIR`. agy keeps its conversations under `~/.gemini`, not here.
   */
  agySessionDir: string;
  /**
   * How long an idle `agy acp` process is kept before it is closed
   * (`AGY_IDLE_TIMEOUT_MS`, default one hour). A kept process skips the
   * handshake and the restart notice agy injects on every fresh resume.
   */
  agyIdleTimeoutMs: number;
  /**
   * Maximum number of live `agy acp` processes kept in the pool
   * (`AGY_MAX_PROCESSES`, default 8). Least-recently-used idle processes are
   * evicted once this cap is reached.
   */
  agyMaxProcesses: number;
  /**
   * Heap limit of one javascript-tool run on a V8 engine, in MB
   * (`JS_V8_MEMORY_MB`, default 512): the isolate's `memoryLimit`, or the
   * worker thread's old-generation limit for `v8-unsandboxed`.
   */
  jsV8MemoryMb: number;
  /**
   * `memory.max` of a `v8-jail` engine host's cgroup, in MB
   * (`JS_JAIL_MEMORY_MB`, default 768: the isolates plus Node's own ~60 MB).
   */
  jsJailMemoryMb: number;
  /** CPU cap of a `v8-jail` engine host's cgroup, in CPUs (`JS_JAIL_CPUS`, default 2) */
  jsJailCpus: number;
  /**
   * UID and GID a `v8-jail` engine host runs as when the server runs as root
   * (`JS_JAIL_UID` / `JS_JAIL_GID`, default 65534, `nobody`). Never 0.
   */
  jsJailUid: number;
  jsJailGid: number;
  /**
   * Empty dir the jail mounts its tmpfs root on (`JS_JAIL_ROOT`). null when
   * unset: the `jail-root` dir next to the engine host bundle dir.
   */
  jsJailRoot: string | null;
}

/** Highest UID / GID a process can switch to: `(uid_t)-1` means "unchanged". */
const MAX_ID = 4_294_967_294;

function parseJailId(name: string, raw: string | undefined): number {
  const text = raw ?? '65534';
  const id = Number(text);
  if (!/^\d+$/.test(text.trim()) || id < 1 || id > MAX_ID) {
    throw new Error(`Invalid ${name}: ${raw} (a whole number from 1 to ${MAX_ID}; 0 is root)`);
  }
  return id;
}

/**
 * @param baseDir When set (server started with `--instance-env`), relative
 *   STORAGE_PATH / VFS_BASE_PATH / CLAUDE_AGENT_SESSION_DIR / AGY_SESSION_DIR /
 *   JS_JAIL_ROOT values resolve
 *   against it so the env file's directory acts as the instance root. When
 *   undefined, values pass through untouched (implicit cwd resolution —
 *   the single-instance behavior).
 */
export function loadServerConfig(
  env: NodeJS.ProcessEnv = process.env,
  baseDir?: string
): ServerConfig {
  const resolveMaybe = (p: string) => (baseDir !== undefined ? path.resolve(baseDir, p) : p);

  const port = parseInt(env.PORT ?? '3100', 10);
  if (Number.isNaN(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT: ${env.PORT}`);
  }

  const host = env.HOST ?? '127.0.0.1';
  const storagePath = resolveMaybe(env.STORAGE_PATH ?? './data/gremlin.db');

  const vfsModeRaw = env.VFS_MODE ?? 'filesystem';
  if (vfsModeRaw !== 'encrypted' && vfsModeRaw !== 'filesystem') {
    throw new Error(`Invalid VFS_MODE: ${vfsModeRaw} (expected 'encrypted' or 'filesystem')`);
  }
  const vfsMode = vfsModeRaw;

  const vfsBasePath = resolveMaybe(env.VFS_BASE_PATH ?? './data/vfs');
  const vfsAccessConfig = loadVfsAccessConfig(env);

  // Default sits next to the SQLite DB so a single STORAGE_PATH override
  // also relocates claude-agent's working dir. CLAUDE_AGENT_SESSION_DIR
  // wins when set explicitly. storagePath is already baseDir-resolved, so
  // the derived default lands next to the resolved DB.
  const storageDir = storagePath.includes('/')
    ? storagePath.slice(0, storagePath.lastIndexOf('/'))
    : '.';
  const claudeAgentSessionDir = resolveMaybe(
    env.CLAUDE_AGENT_SESSION_DIR ?? `${storageDir}/claude-agent-sessions`
  );

  const agySessionDir = resolveMaybe(env.AGY_SESSION_DIR ?? `${storageDir}/agy-sessions`);
  const agyIdleTimeoutMs = parseInt(env.AGY_IDLE_TIMEOUT_MS ?? '3600000', 10);
  if (Number.isNaN(agyIdleTimeoutMs) || agyIdleTimeoutMs < 0) {
    throw new Error(`Invalid AGY_IDLE_TIMEOUT_MS: ${env.AGY_IDLE_TIMEOUT_MS}`);
  }
  const agyMaxProcessesRaw = env.AGY_MAX_PROCESSES ?? '8';
  const agyMaxProcesses = Number(agyMaxProcessesRaw);
  if (
    !/^\d+$/.test(agyMaxProcessesRaw.trim()) ||
    !Number.isInteger(agyMaxProcesses) ||
    agyMaxProcesses < 1
  ) {
    throw new Error(`Invalid AGY_MAX_PROCESSES: ${env.AGY_MAX_PROCESSES}`);
  }

  const jsV8MemoryRaw = env.JS_V8_MEMORY_MB ?? '512';
  const jsV8MemoryMb = Number(jsV8MemoryRaw);
  if (!/^\d+$/.test(jsV8MemoryRaw.trim()) || jsV8MemoryMb < 16) {
    throw new Error(`Invalid JS_V8_MEMORY_MB: ${env.JS_V8_MEMORY_MB} (whole MB, at least 16)`);
  }

  const jsJailMemoryRaw = env.JS_JAIL_MEMORY_MB ?? '768';
  const jsJailMemoryMb = Number(jsJailMemoryRaw);
  if (!/^\d+$/.test(jsJailMemoryRaw.trim()) || jsJailMemoryMb < 64) {
    throw new Error(`Invalid JS_JAIL_MEMORY_MB: ${env.JS_JAIL_MEMORY_MB} (whole MB, at least 64)`);
  }

  // The cgroup takes the quota in whole percent of a CPU
  const jsJailCpusRaw = env.JS_JAIL_CPUS ?? '2';
  const jsJailCpus = Number(jsJailCpusRaw);
  if (!/^(\d+(\.\d*)?|\.\d+)$/.test(jsJailCpusRaw.trim()) || Math.round(jsJailCpus * 100) < 1) {
    throw new Error(`Invalid JS_JAIL_CPUS: ${env.JS_JAIL_CPUS} (a number of CPUs, at least 0.01)`);
  }

  const jsJailUid = parseJailId('JS_JAIL_UID', env.JS_JAIL_UID);
  const jsJailGid = parseJailId('JS_JAIL_GID', env.JS_JAIL_GID);
  const jsJailRoot = env.JS_JAIL_ROOT?.trim() ? resolveMaybe(env.JS_JAIL_ROOT.trim()) : null;

  return {
    port,
    host,
    storagePath,
    vfsMode,
    vfsBasePath,
    vfsAccessConfig,
    claudeAgentSessionDir,
    agySessionDir,
    agyIdleTimeoutMs,
    agyMaxProcesses,
    jsV8MemoryMb,
    jsJailMemoryMb,
    jsJailCpus,
    jsJailUid,
    jsJailGid,
    jsJailRoot,
  };
}
