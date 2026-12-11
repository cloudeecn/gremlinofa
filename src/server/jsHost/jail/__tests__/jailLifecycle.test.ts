// @vitest-environment node
/**
 * Nothing of a jail chain outlives what it belongs to: the real engine host
 * through the chain `JsEngineManager` builds is stopped by SIGKILL of the
 * spawned process (the chain's first process, `unshare` here), by its
 * channel closing, by the server dying, and by `dispose()`. Each time no
 * process of the chain (anything whose command line names this test's
 * bundle dir) is left, and a `systemd-run` scope goes with it.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { JsEngineManager } from '../../JsEngineManager';
import { TOOL_SCOPE, buildHostBundle, type HostBundle } from '../../__tests__/_jsHostTestHelpers';
import { DEFAULT_CGROUP_ROOT, jailCgroupLimits } from '../cgroupLayer';
import { findJailedHostPid, type JailSpawnPlan } from '../jailPlan';
import { JAIL_CONFIG_ENV } from '../jailProtocol';
import {
  IVM_ENTRY,
  KOFFI_ENTRY,
  cgroupOf,
  jailSkipReason,
  processGone,
  processesMentioning,
  skipNote,
  startJail,
  waitFor,
} from './_jailChain';

const JAIL_MEMORY_MB = 256;
const LIMITS = jailCgroupLimits({ jsJailMemoryMb: JAIL_MEMORY_MB, jsJailCpus: 2 });

/**
 * A stand-in server: spawns the chain from argv[1] (JSON `{ argv, env }`),
 * says `ready <spawned pid>` once the host's ready frame arrives, then idles
 * until it's killed.
 */
const SERVER_SOURCE = String.raw`
const { spawn } = require('node:child_process');
const v8 = require('node:v8');
const { argv, env } = JSON.parse(process.argv[1]);
const chain = spawn(argv[0], argv.slice(1), { env, stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
let pending = Buffer.alloc(0);
chain.stdio[3].on('data', chunk => {
  pending = Buffer.concat([pending, chunk]);
  while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32BE(0)) {
    const message = v8.deserialize(pending.subarray(4, 4 + pending.readUInt32BE(0)));
    pending = pending.subarray(4 + pending.readUInt32BE(0));
    if (message.type === 'ready') process.stdout.write('ready ' + chain.pid + '\n');
  }
});
setInterval(() => {}, 60000);
`;

const skip = jailSkipReason();

// Sequential: every case waits until no process mentions the shared bundle
// dir, and the dispose case, last, ends the one manager (one probe for all)
describe.skipIf(skip !== null)(`v8-jail lifecycle${skipNote(skip)}`, () => {
  let bundle: HostBundle;
  let bundleDir: string;
  let stagingDir: string;
  let manager: JsEngineManager;
  let plan: JailSpawnPlan;

  beforeAll(async () => {
    bundle = await buildHostBundle();
    bundleDir = fs.realpathSync(bundle.dir);
    stagingDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-jail-root-')));
    manager = new JsEngineManager({
      hostBundlePath: bundle.hostBundlePath,
      ivmEntryPath: IVM_ENTRY,
      koffiEntryPath: KOFFI_ENTRY,
      memoryLimitMb: 64,
      respawnDelaysMs: [0],
      jail: { stagingDir, memoryMb: JAIL_MEMORY_MB, cpus: 2 },
    });
    const support = (await manager.getSupport())['v8-jail'];
    expect(support.supported, support.reason).toBe(true);
    plan = (await manager.jailSpawnPlan())!;
  }, 60_000);

  afterEach(async () => {
    // Whatever a failed case left, so the next one starts clean
    for (const pid of processesMentioning(bundleDir)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Gone already
      }
    }
    await waitFor(() => processesMentioning(bundleDir).length === 0, 5000, 'cleanup');
  });

  afterAll(() => {
    manager?.dispose();
    bundle?.cleanup();
    if (stagingDir) fs.rmSync(stagingDir, { recursive: true, force: true });
  });

  /** No chain process left, and the host's cgroup gone unless it's the server's own. */
  async function expectNothingLeft(pids: number[], cgroupPath: string | null): Promise<void> {
    await waitFor(() => pids.every(processGone), 5000, 'the chain processes gone');
    await waitFor(() => processesMentioning(bundleDir).length === 0, 5000, 'no chain process');
    if (cgroupPath && cgroupPath !== cgroupOf(process.pid)) {
      await waitFor(
        () => !fs.existsSync(path.join(DEFAULT_CGROUP_ROOT, cgroupPath)),
        5000,
        'the scope gone'
      );
    }
  }

  async function leasedHost() {
    const access = await manager.acquireHost('v8-jail', TOOL_SCOPE);
    if (!access.ok) throw new Error(access.reason);
    access.lease.release();
    const hostPid = manager.hostPid('v8-jail', TOOL_SCOPE)!;
    const spawnedPid = manager.spawnedPid('v8-jail', TOOL_SCOPE)!;
    expect(processesMentioning(bundleDir)).toEqual(expect.arrayContaining([hostPid, spawnedPid]));
    return { hostPid, spawnedPid, cgroupPath: cgroupOf(hostPid) };
  }

  it('SIGKILL of the spawned process takes the host down with it', async () => {
    const { hostPid, spawnedPid, cgroupPath } = await leasedHost();
    expect(hostPid).not.toBe(spawnedPid);

    process.kill(spawnedPid, 'SIGKILL');
    await expectNothingLeft([spawnedPid, hostPid], cgroupPath);
    await waitFor(
      () => manager.hostPid('v8-jail', TOOL_SCOPE) === undefined,
      5000,
      'host slot empty'
    );
  }, 30_000);

  it('a closed channel ends the host and the chain', async () => {
    const jail = await startJail(plan, plan.config, LIMITS);
    expect(jail.verification.fatal).toBeUndefined();
    const pids = [jail.chain.child.pid!, jail.hostPid];

    jail.chain.closeChannel();
    await jail.chain.exited;
    await expectNothingLeft(pids, jail.cgroupPath);
  }, 30_000);

  it('a dead server leaves no orphan', async () => {
    const server = spawn(
      process.execPath,
      [
        '-e',
        SERVER_SOURCE,
        JSON.stringify({
          argv: plan.chain.argv,
          env: { ...plan.chain.env, [JAIL_CONFIG_ENV]: JSON.stringify(plan.config) },
        }),
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] }
    );
    const spawnedPid = await new Promise<number>((resolve, reject) => {
      let output = '';
      server.stdout!.on('data', chunk => {
        output += chunk;
        const ready = /ready (\d+)/.exec(output);
        if (ready) resolve(Number(ready[1]));
      });
      server.on('exit', code => reject(new Error(`the stand-in server exited with ${code}`)));
    });
    const hostPid = findJailedHostPid(spawnedPid, plan.choice.namespaces !== null)!;
    const cgroupPath = cgroupOf(hostPid);
    expect(processesMentioning(bundleDir)).toEqual(expect.arrayContaining([hostPid, spawnedPid]));

    server.kill('SIGKILL');
    await expectNothingLeft([spawnedPid, hostPid], cgroupPath);
  }, 30_000);

  it('dispose() stops every host and leaves nothing behind', async () => {
    const pids: number[] = [];
    const cgroups: (string | null)[] = [];
    for (const scope of ['scope-a', 'scope-b']) {
      const access = await manager.acquireHost('v8-jail', scope);
      if (!access.ok) throw new Error(access.reason);
      const hostPid = manager.hostPid('v8-jail', scope)!;
      pids.push(hostPid, manager.spawnedPid('v8-jail', scope)!);
      cgroups.push(cgroupOf(hostPid));
    }

    manager.dispose();
    for (const cgroupPath of cgroups) await expectNothingLeft(pids, cgroupPath);
  }, 30_000);
});
