/**
 * Runs inside a transient systemd service started by `cgroupKill.test.ts`,
 * bundled the way `build:server` bundles the host. Detects the cgroup layer
 * the way the probe does; with a delegated one it makes a leaf, starts a
 * process tree in it whose grandchild left its parent and ignores HUP and
 * TERM, SIGKILLs the tree's own process as `HostProcess.kill` would, then
 * kills the leaf and prints what happened as one JSON line.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { leafCgroup } from '../cgroupKill';
import {
  createLeaf,
  detectCgroupLayer,
  jailCgroupLimits,
  readCgroupLimits,
  removeLeaf,
  sameCgroupLimits,
} from '../cgroupLayer';
import { parseCgroupFile } from '../procInspect';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function alive(pid: number): boolean {
  try {
    return !/^State:\s*Z/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
  } catch {
    return false;
  }
}

function cmdline(pid: number): string {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
  } catch {
    return '';
  }
}

function leafPids(procsFile: string): number[] {
  return fs
    .readFileSync(procsFile, 'utf8')
    .split('\n')
    .filter(line => /^\d+$/.test(line))
    .map(Number);
}

async function main(): Promise<Record<string, unknown>> {
  const ownCgroup = parseCgroupFile(fs.readFileSync('/proc/self/cgroup', 'utf8'));
  const limits = jailCgroupLimits({ jsJailMemoryMb: 256, jsJailCpus: 1 });
  const layer = detectCgroupLayer({ limits, env: {} });
  if (layer.kind !== 'delegated') {
    return {
      kind: layer.kind,
      ownCgroup,
      reason: layer.kind === 'none' ? layer.reason : null,
      fix: layer.kind === 'none' ? layer.fix : null,
    };
  }

  const leaf = createLeaf(layer, 'fixture', limits);
  const procsFile = path.join(leaf.dir, 'cgroup.procs');
  const limitsApplied = sameCgroupLimits(readCgroupLimits(layer.cgroupRoot, leaf.path)!, limits);
  // The shell moves itself into the leaf before it forks anything
  const tree = spawn(
    '/bin/sh',
    [
      '-c',
      `echo 0 > ${procsFile} && trap "" HUP TERM && (setsid sleep 1000 </dev/null >/dev/null 2>&1 &) && exec sleep 1001`,
    ],
    { stdio: 'ignore' }
  );
  const treeExited = new Promise(resolve => tree.on('exit', resolve));
  // Wait for the orphan itself, not a pid count: on a loaded box the leaf can
  // hold the shell and the subshell before that forks the orphan, or all three
  // before the subshell exits
  const isOrphan = (pid: number) => cmdline(pid) === 'sleep\x001000\x00';
  let pids: number[] = [];
  for (let i = 0; i < 500; i++) {
    pids = leafPids(procsFile);
    if (pids.some(isOrphan) && pids.every(pid => pid === tree.pid || isOrphan(pid))) break;
    await delay(10);
  }
  const grandchildren = pids.filter(pid => pid !== tree.pid);

  tree.kill('SIGKILL');
  await treeExited;
  await delay(50);
  const survivedPidKill = grandchildren.filter(alive);

  await leafCgroup(layer, leaf).kill();
  for (let i = 0; i < 100 && pids.some(alive); i++) await delay(20);
  const survivors = pids.filter(alive);
  const removed = await removeLeaf(leaf);
  return {
    kind: 'delegated',
    ownCgroup,
    leafPath: leaf.path,
    subtreeControl: fs
      .readFileSync(path.join(layer.parent, 'cgroup.subtree_control'), 'utf8')
      .trim(),
    limitsApplied,
    pidsInLeaf: pids.length,
    survivedPidKill: survivedPidKill.length,
    survivors: survivors.length,
    removed,
  };
}

main().then(
  outcome => process.stdout.write(`${JSON.stringify(outcome)}\n`),
  error => {
    process.stdout.write(`${JSON.stringify({ kind: 'error', error: String(error) })}\n`);
    process.exitCode = 1;
  }
);
