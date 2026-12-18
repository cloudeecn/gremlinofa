// @vitest-environment node
/**
 * The cgroup layer and `oom_score_adj` against a host that has been broken
 * into: the escape fixture (`_jailEscapeFixture.ts`) through the chain
 * `JsEngineManager` builds, allocating outside the V8 heap until the kernel
 * stops it, and starting threads until `pids.max` does. The server (this
 * process) has to come out of both untouched. Skipped, saying why, where
 * this box can't run the jail or the probe finds no cgroup layer.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JsEngineManager } from '../../JsEngineManager';
import { buildHostBundle, bundleCjs, type HostBundle } from '../../__tests__/_jsHostTestHelpers';
import { DEFAULT_CGROUP_ROOT, JAIL_PIDS_MAX, jailCgroupLimits } from '../cgroupLayer';
import type { JailSpawnPlan } from '../jailPlan';
import type { ThreadBombResult } from './_jailEscapeFixture';
import {
  IVM_ENTRY,
  KOFFI_ENTRY,
  jailSkipReason,
  processGone,
  skipNote,
  startJail,
  waitFor,
  withHostScript,
} from './_jailChain';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const JAIL_MEMORY_MB = 256;
const LIMITS = jailCgroupLimits({ jsJailMemoryMb: JAIL_MEMORY_MB, jsJailCpus: 2 });
const CHUNK_MB = 16;

const skip = jailSkipReason();

/** One counter from a cgroup's `<file>` (`memory.events`, `pids.events`). */
function cgroupCounter(cgroupPath: string, file: string, key: string): number {
  const text = fs.readFileSync(path.join(DEFAULT_CGROUP_ROOT, cgroupPath, file), 'utf8');
  return Number(new RegExp(`^${key} (\\d+)$`, 'm').exec(text)?.[1] ?? NaN);
}

function cgroupValue(cgroupPath: string, file: string): string {
  return fs.readFileSync(path.join(DEFAULT_CGROUP_ROOT, cgroupPath, file), 'utf8').trim();
}

describe.skipIf(skip !== null)(`v8-jail resource limits${skipNote(skip)}`, () => {
  let bundle: HostBundle;
  let fixturePath: string;
  let stagingDir: string;
  let manager: JsEngineManager;
  let plan: JailSpawnPlan | null = null;
  let cgroupSkip: string | null = null;

  beforeAll(async () => {
    bundle = await buildHostBundle();
    fixturePath = path.join(fs.realpathSync(bundle.dir), 'escape.js');
    await bundleCjs(path.join(HERE, '_jailEscapeFixture.ts'), fixturePath);
    stagingDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-jail-root-')));
    manager = new JsEngineManager({
      hostBundlePath: bundle.hostBundlePath,
      ivmEntryPath: IVM_ENTRY,
      koffiEntryPath: KOFFI_ENTRY,
      memoryLimitMb: 64,
      jail: { stagingDir, memoryMb: JAIL_MEMORY_MB, cpus: 2 },
    });
    const support = (await manager.getSupport())['v8-jail'];
    const cgroup = support.layers.find(layer => layer.id === 'cgroup');
    if (!support.supported) cgroupSkip = `v8-jail is unsupported here: ${support.reason}`;
    else if (!cgroup?.on) cgroupSkip = `the cgroup layer is off: ${cgroup?.reason}`;
    else plan = await manager.jailSpawnPlan();
  }, 60_000);

  afterAll(() => {
    manager?.dispose();
    bundle?.cleanup();
    if (stagingDir) fs.rmSync(stagingDir, { recursive: true, force: true });
  });

  // One fixture for all three: the checks read it first, the thread bomb leaves
  // it alive, and the memory bomb, last, ends it. A chain each costs more CPU
  // than the bombs do
  it('caps the host in its own cgroup with oom_score_adj 1000, stops a thread bomb at pids.max, then OOM-kills a memory bomb, and the server survives', async ctx => {
    if (cgroupSkip) ctx.skip(cgroupSkip);
    const jail = await startJail(plan!, withHostScript(plan!, fixturePath), LIMITS);
    try {
      expect(jail.verification.fatal).toBeUndefined();
      expect(jail.verification.on).toContain('cgroup');
      expect(jail.cgroupPath).toBeTruthy();
      const scope = jail.cgroupPath!;

      // oom_score_adj and limits
      expect(fs.readFileSync(`/proc/${jail.hostPid}/oom_score_adj`, 'utf8').trim()).toBe('1000');
      expect(fs.readFileSync('/proc/self/oom_score_adj', 'utf8').trim()).not.toBe('1000');
      expect(cgroupValue(scope, 'memory.max')).toBe(String(LIMITS.memoryMaxBytes));
      expect(cgroupValue(scope, 'memory.swap.max')).toBe('0');
      expect(cgroupValue(scope, 'pids.max')).toBe(String(JAIL_PIDS_MAX));
      expect(cgroupValue(scope, 'cpu.max')).toBe(`${LIMITS.cpuQuotaPercent * 1000} 100000`);

      // Thread bomb: stopped at pids.max, the host and the server live on
      jail.chain.send({ type: 'threads', max: JAIL_PIDS_MAX * 2 });
      const threads = (await jail.chain.nextOfType(
        'threads-result'
      )) as unknown as ThreadBombResult;
      expect(threads.started, 'threads started').toBeGreaterThan(0);
      expect(threads.started, 'threads started').toBeLessThan(JAIL_PIDS_MAX);
      expect(threads.error).toBe('EAGAIN');
      expect(Number(cgroupValue(scope, 'pids.current'))).toBeLessThanOrEqual(JAIL_PIDS_MAX);
      expect(cgroupCounter(scope, 'pids.events', 'max')).toBeGreaterThan(0);
      expect(processGone(jail.hostPid), 'host alive after the thread bomb').toBe(false);
      expect(process.kill(process.pid, 0)).toBe(true);

      // Memory bomb outside V8: OOM-killed inside the scope.
      // memory.events counts up the tree, so the parent keeps the count after the scope is gone
      const parent = path.dirname(scope);
      const oomKillsBefore = cgroupCounter(parent, 'memory.events', 'oom_kill');
      jail.chain.send({ type: 'allocate', chunkMb: CHUNK_MB });
      await jail.chain.ended;
      await waitFor(() => processGone(jail.hostPid), 5000, 'the host gone');
      const allocatedMb = Math.max(
        0,
        ...jail.chain.frames.map(frame => (frame as { mb?: number }).mb ?? 0)
      );
      expect(allocatedMb, 'MB allocated').toBeGreaterThan(0);
      expect(allocatedMb, 'MB allocated').toBeLessThanOrEqual(JAIL_MEMORY_MB);
      expect(cgroupCounter(parent, 'memory.events', 'oom_kill')).toBeGreaterThan(oomKillsBefore);
      // The server: alive, and never in the host's scope
      expect(process.kill(process.pid, 0)).toBe(true);
      expect(fs.readFileSync('/proc/self/cgroup', 'utf8')).not.toContain(scope);
    } finally {
      await jail.stop();
    }
  }, 60_000);
});
