/**
 * Shared setup for the jail suites that drive the launch chain by hand: the
 * plan comes from `JsEngineManager.jailSpawnPlan()`, so the chain, the
 * readable set and the launcher config are the ones the server builds. The
 * suites swap only the host script (and drop Node's permission model for
 * the escape fixture), spawn the chain, and read the host from outside the
 * way the server does.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { FrameReader, encodeFrame, writeFrame } from '../../channel';
import type { HostReadyMessage } from '../../protocol';
import {
  DEFAULT_CGROUP_ROOT,
  createLeaf,
  moveIntoLeaf,
  removeLeaf,
  type CgroupLeaf,
  type CgroupLimits,
} from '../cgroupLayer';
import { UNSHARE_ARGS, checkSpawnedJail, findJailedHostPid, type JailSpawnPlan } from '../jailPlan';
import {
  JAIL_CONFIG_ENV,
  parseJailLauncherReport,
  type JailLaunchConfig,
  type JailLauncherReport,
} from '../jailProtocol';
import type { JailVerification } from '../jailVerify';
import { parseCgroupFile } from '../procInspect';
import { jailArch } from '../syscallTables';

function resolveOrNull(specifier: string): string | null {
  try {
    return createRequire(import.meta.url).resolve(specifier);
  } catch {
    return null;
  }
}

export const KOFFI_ENTRY = resolveOrNull('koffi');
export const IVM_ENTRY = resolveOrNull('isolated-vm');

/** Why this box can't run the jail with namespaces and `isolated-vm`, or null. */
export function jailSkipReason(): string | null {
  if (process.platform !== 'linux') return `needs Linux, running on ${process.platform}`;
  if (!jailArch()) return `no syscall table for ${process.arch}`;
  if (!KOFFI_ENTRY) return 'koffi is not installed';
  if (!IVM_ENTRY) return 'isolated-vm is not installed';
  const unshare = spawnSync('unshare', [...UNSHARE_ARGS, '--', 'true'], { encoding: 'utf8' });
  if (unshare.error) return `unshare didn't run: ${unshare.error.message}`;
  if (unshare.status !== 0) return `user namespaces are unavailable: ${unshare.stderr.trim()}`;
  return null;
}

export function skipNote(reason: string | null): string {
  return reason ? ` (skipped: ${reason})` : '';
}

/**
 * The plan's config with `script` as the host and without Node's
 * `--permission` and `--allow-*` flags: the escape fixture stands for native
 * code, which that tripwire doesn't stop, so only the OS layers answer it.
 */
export function withHostScript(plan: JailSpawnPlan, script: string): JailLaunchConfig {
  const nodeFlags = plan.config.hostArgs.slice(0, -1);
  return {
    ...plan.config,
    hostArgs: [
      ...nodeFlags.filter(flag => !/^--(?:experimental-)?permission$|^--allow-/.test(flag)),
      script,
    ],
  };
}

export interface JailChain {
  child: ChildProcess;
  /** The next frame; rejects after `timeoutMs` */
  next(timeoutMs?: number): Promise<unknown>;
  /** The next frame of `type`, dropping others on the way */
  nextOfType(type: string, timeoutMs?: number): Promise<Record<string, unknown>>;
  send(message: unknown): void;
  /** Closes the server's end of the channel, as a server crash would */
  closeChannel(): void;
  /** Every frame so far, in arrival order, consumed or not */
  frames: unknown[];
  /** The spawned process exited and the channel was read to its end */
  ended: Promise<void>;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** stdout and stderr of the chain, for failure messages */
  output(): string;
}

/** Spawns the plan's chain with `config` for the launcher, the way `HostProcess` does. */
export function spawnJailChain(plan: JailSpawnPlan, config: JailLaunchConfig): JailChain {
  const { argv, env } = plan.chain;
  const child = spawn(argv[0], argv.slice(1), {
    env: { ...env, [JAIL_CONFIG_ENV]: JSON.stringify(config) },
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
  });
  const channel = child.stdio[3] as Duplex;
  const queue: unknown[] = [];
  const frames: unknown[] = [];
  const waiters: Array<(message: unknown) => void> = [];
  let output = '';
  const reader = new FrameReader({
    maxBodyBytes: 16 * 1024 * 1024,
    onMessage: message => {
      frames.push(message);
      const waiter = waiters.shift();
      if (waiter) waiter(message);
      else queue.push(message);
    },
    onBadFrame: reason => {
      output += `\nbad frame: ${reason}`;
      channel.destroy();
    },
  });
  channel.on('data', (chunk: Buffer) => reader.push(chunk));
  channel.on('error', () => {});
  child.stdout!.on('data', chunk => (output += chunk));
  child.stderr!.on('data', chunk => (output += chunk));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve =>
    child.on('exit', (code, signal) => resolve({ code, signal }))
  );
  const channelClosed = new Promise<void>(resolve => channel.on('close', () => resolve()));
  const next = (timeoutMs = 15_000): Promise<unknown> =>
    queue.length > 0
      ? Promise.resolve(queue.shift())
      : new Promise((resolve, reject) => {
          const waiter = (message: unknown) => {
            clearTimeout(timer);
            resolve(message);
          };
          const timer = setTimeout(() => {
            waiters.splice(waiters.indexOf(waiter), 1);
            reject(new Error(`no frame within ${timeoutMs} ms; output: ${output}`));
          }, timeoutMs);
          waiters.push(waiter);
        });
  return {
    child,
    next,
    nextOfType: async (type, timeoutMs = 15_000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const message = (await next(Math.max(1, deadline - Date.now()))) as Record<string, unknown>;
        if (message?.type === type) return message;
        if (message?.type === 'diag') output += `\ndiag: ${String(message.message)}`;
      }
    },
    send: message => writeFrame(channel, encodeFrame(message).buffers),
    closeChannel: () => channel.destroy(),
    frames,
    ended: Promise.all([exited, channelClosed]).then(() => undefined),
    exited,
    output: () => output,
  };
}

export interface StartedJail {
  chain: JailChain;
  report: JailLauncherReport;
  ready: HostReadyMessage;
  hostPid: number;
  verification: JailVerification;
  /** The host's cgroup as the server sees it */
  cgroupPath: string | null;
  /** Kills the chain and waits for it, like `HostProcess.kill`, and removes a delegated leaf */
  stop(): Promise<void>;
}

/**
 * Spawns the chain, waits for the launcher's report and the host's ready,
 * then finds and verifies the host from outside with the server's own
 * `checkSpawnedJail`.
 */
export async function startJail(
  plan: JailSpawnPlan,
  config: JailLaunchConfig,
  limits: CgroupLimits
): Promise<StartedJail> {
  let leaf: CgroupLeaf | null = null;
  if (plan.choice.cgroup?.kind === 'delegated') {
    leaf = createLeaf(plan.choice.cgroup, randomUUID(), limits);
  }
  const chain = spawnJailChain(plan, config);
  if (leaf) moveIntoLeaf(leaf, [chain.child.pid!]);
  let hostPid: number | null = null;
  const stop = async () => {
    // Read again, as HostProcess.kill does: unshare reaps the host before it exits itself
    let current: number | null = null;
    try {
      current = findJailedHostPid(chain.child.pid!, plan.choice.namespaces !== null);
    } catch {
      current = null;
    }
    // Without namespaces the host is the spawned process, which chain.child.kill stops
    if (hostPid !== null && hostPid !== chain.child.pid && current === hostPid) {
      try {
        process.kill(hostPid, 'SIGKILL');
      } catch {
        // Already gone
      }
    }
    chain.child.kill('SIGKILL');
    chain.closeChannel();
    await chain.exited;
    if (leaf) await removeLeaf(leaf);
  };
  try {
    const report = parseJailLauncherReport(await chain.next());
    if (!report) throw new Error(`the first frame wasn't a launcher report: ${chain.output()}`);
    if (report.fatal) throw new Error(`the launcher refused: ${report.fatal}`);
    const ready = (await chain.nextOfType('ready')) as unknown as HostReadyMessage;
    const check = checkSpawnedJail({ spawnedPid: chain.child.pid!, report, ready }, plan, {
      limits,
      leaf,
      cgroupRoot: DEFAULT_CGROUP_ROOT,
    });
    hostPid = check.hostPid;
    return {
      chain,
      report,
      ready,
      hostPid,
      verification: check.verification,
      cgroupPath: cgroupOf(hostPid),
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** The cgroup v2 path of `pid`, or null when it's gone. */
export function cgroupOf(pid: number): string | null {
  try {
    return parseCgroupFile(fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8'));
  } catch {
    return null;
  }
}

/** Pids whose command line mentions `marker` (a test's own temp dir): what a chain could leave behind. */
export function processesMentioning(marker: string): number[] {
  const found: number[] = [];
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const cmdline = fs.readFileSync(path.join('/proc', entry, 'cmdline'), 'utf8');
      if (cmdline.includes(marker) && !processGone(Number(entry))) found.push(Number(entry));
    } catch {
      // Exited while listed
    }
  }
  return found;
}

/** Whether `pid` is gone or a zombie. */
export function processGone(pid: number): boolean {
  try {
    return /^State:\s*Z/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
  } catch {
    return true;
  }
}

export function waitFor(
  condition: () => boolean,
  timeoutMs = 5000,
  what = 'condition'
): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      if (condition()) resolve();
      else if (Date.now() - started > timeoutMs)
        reject(new Error(`${what} not met in ${timeoutMs} ms`));
      else setTimeout(check, 20);
    };
    check();
  });
}
