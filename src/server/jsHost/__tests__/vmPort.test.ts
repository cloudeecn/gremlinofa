// @vitest-environment node
/**
 * `VmPort` between runs and `VmPortPool`'s policy, on a stub worker that
 * speaks the port's protocol: what a reset answers (the worker's memory, or
 * a failure) comes from a file the test writes, and every boot leaves a line
 * in another, so the tests count boots instead of guessing them. The live
 * runs on real workers are in `JsEngineManager.test.ts`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { PortError } from '../hostRun';
import { REUSABLE_WORKER_MAX_MB, VmPort, VmPortPool } from '../vmPort';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-vmport-pool-'));
const resetAnswerFile = path.join(dir, 'reset-answer');
const bootsFile = path.join(dir, 'boots');
const workerFile = path.join(dir, 'stub-worker.cjs');

/**
 * Scripts: `log` posts a hook call before its reply, `leave` reports work
 * left for the worker's event loop before its reply, `fail` fails like a
 * `vm` timeout, `hang` never answers. A reset posts a hook call of the
 * dropped context before its reply.
 */
fs.writeFileSync(
  workerFile,
  `
const fs = require('node:fs');
const { parentPort } = require('node:worker_threads');
fs.appendFileSync(${JSON.stringify(bootsFile)}, 'boot\\n');
const hostCall = text => parentPort.postMessage({ type: 'hostCall', args: ['console', 'LOG', [['s', text]]] });
parentPort.on('message', request => {
  const reply = value => parentPort.postMessage({ type: 'reply', id: request.id, ok: true, value });
  const failure = (kind, message) =>
    parentPort.postMessage({ type: 'reply', id: request.id, ok: false, failure: kind, message });
  if (request.kind === 'reset') {
    hostCall('from the dropped context');
    const answer = fs.readFileSync(${JSON.stringify(resetAnswerFile)}, 'utf8');
    if (answer === 'fail') failure('crashed', 'no context');
    else reply(Number(answer));
  } else if (request.kind === 'script') {
    if (request.code === 'hang') return;
    if (request.code === 'fail') return failure('timeout', 'Script execution timed out.');
    if (request.code === 'log') hostCall('from the run');
    if (request.code === 'leave') parentPort.postMessage({ type: 'leftWork' });
    reply({ kind: 'ok' });
  } else {
    reply(undefined);
  }
});
`
);

function boots(): number {
  return fs.existsSync(bootsFile) ? fs.readFileSync(bootsFile, 'utf8').split('\n').length - 1 : 0;
}

function answerResets(answer: number | 'fail'): void {
  fs.writeFileSync(resetAnswerFile, String(answer));
}

function newPort(memoryLimitMb = 16): VmPort {
  return new VmPort(workerFile, memoryLimitMb, 200);
}

const LIGHT_MB = REUSABLE_WORKER_MAX_MB - 1;

beforeEach(() => {
  fs.rmSync(bootsFile, { force: true });
  answerResets(LIGHT_MB);
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('VmPort between runs', () => {
  it('renews its context in the same worker, drops the hook calls of the dropped context, and replaces a worker that holds too much or fails to renew', async () => {
    const port = newPort();
    const calls: unknown[][] = [];
    try {
      await port.open();
      port.onHostCall = args => calls.push(args);
      await port.runScript('log', 'main.js', true, 1000);
      expect(calls, 'a hook call of the run').toEqual([
        ['console', 'LOG', [['s', 'from the run']]],
      ]);
      expect(port.reusable, 'after a run that ended by itself').toBe(true);

      port.recycle();
      // The next run's hook is set before the renewal is done
      port.onHostCall = args => calls.push(args);
      await port.open();
      expect(calls, 'after a renewal').toHaveLength(1);
      expect(boots(), 'boots after a renewal in the same worker').toBe(1);
      await port.runScript('log', 'main.js', true, 1000);
      expect(calls, 'a hook call of the next run').toHaveLength(2);

      answerResets(REUSABLE_WORKER_MAX_MB + 1);
      port.recycle();
      await port.open();
      expect(boots(), 'boots after a worker over the limit').toBe(2);
      expect(port.alive, 'its new worker').toBe(true);

      answerResets('fail');
      port.recycle();
      await port.open();
      expect(boots(), 'boots after a failed renewal').toBe(3);
      expect(port.reusable, 'the worker that replaced it').toBe(true);
    } finally {
      port.kill();
    }
  });

  it('drops a hook call that throws and goes on, as the isolate port does, instead of ending the host', async () => {
    const port = newPort();
    try {
      await port.open();
      port.onHostCall = () => {
        throw new RangeError('a hook that throws');
      };
      expect(await port.runScript('log', 'main.js', true, 1000)).toEqual({ kind: 'ok' });
      expect(port.reusable, 'after the hook threw').toBe(true);
    } finally {
      port.kill();
    }
  });

  it('takes no other run after a failed request, after a run that left work for its event loop, with a request in flight, or once killed, and a killed port renews nothing', async () => {
    const failed = newPort();
    const leaving = newPort();
    const hung = newPort();
    try {
      await Promise.all([failed.open(), leaving.open(), hung.open()]);
      await expect(failed.runScript('fail', 'main.js', true, 1000)).rejects.toMatchObject({
        failure: 'timeout',
      });
      expect([failed.alive, failed.reusable], 'after a failed request').toEqual([true, false]);
      expect(await leaving.runScript('leave', 'main.js', true, 1000)).toEqual({ kind: 'ok' });
      expect([leaving.alive, leaving.reusable], 'after a run that left work').toEqual([
        true,
        false,
      ]);

      const pending = hung.runScript('hang', 'main.js', true, 5000).catch(error => error);
      expect(hung.reusable, 'with a request in flight').toBe(false);
      hung.kill();
      expect(await pending, 'the request a kill ends').toBeInstanceOf(PortError);
      expect([hung.alive, hung.reusable], 'once killed').toEqual([false, false]);

      // Killed while it renews: no new worker, and open fails
      const killedMidway = newPort();
      await killedMidway.open();
      answerResets(REUSABLE_WORKER_MAX_MB + 1);
      killedMidway.recycle();
      killedMidway.kill();
      await expect(killedMidway.open()).rejects.toMatchObject({ failure: 'killed' });
      expect(boots(), 'boots: four ports, none renewed').toBe(4);
    } finally {
      failed.kill();
      leaving.kill();
      hung.kill();
    }
  });

  it('stops on release when no pool owns it', async () => {
    const port = newPort();
    await port.open();
    port.release();
    expect(port.alive).toBe(false);
  });
});

describe('VmPortPool', () => {
  it('serves runs in turn from one warmed port, keeps two idle after runs at once, and stops the rest', async () => {
    const pool = new VmPortPool(newPort, () => true);
    pool.warm(16);
    const first = pool.take(16);
    await first.open();
    first.release();
    const second = pool.take(16);
    expect(second, 'the port a run in turn takes').toBe(first);
    await second.open();
    expect(boots(), 'boots for runs in turn').toBe(1);

    const others = [pool.take(16), pool.take(16)];
    await Promise.all(others.map(port => port.open()));
    expect(boots(), 'boots for three runs at once').toBe(3);
    for (const port of [second, ...others]) port.release();
    expect(pool.idleCount, 'idle after they end').toBe(2);
    expect(
      [second, ...others].map(port => port.alive),
      'the third released'
    ).toEqual([true, true, false]);
    for (const port of [pool.take(16), pool.take(16)]) port.kill();
  });

  it('stops idle ports of another memory limit, and a port that failed a request, left work behind or finds the host short of memory, warming another when none is left', async () => {
    let room = true;
    const pool = new VmPortPool(newPort, () => room);
    pool.warm(16);
    const small = pool.take(16);
    await small.open();
    small.release();
    const big = pool.take(32);
    expect(small.alive, 'an idle port of another limit').toBe(false);
    expect(big.memoryLimitMb).toBe(32);
    await big.open();

    await expect(big.runScript('fail', 'main.js', true, 1000)).rejects.toBeInstanceOf(PortError);
    big.release();
    expect(big.alive, 'a port whose request failed').toBe(false);
    expect(pool.idleCount, 'warmed in its place').toBe(1);

    const leaving = pool.take(32);
    await leaving.open();
    await leaving.runScript('leave', 'main.js', true, 1000);
    leaving.release();
    expect(leaving.alive, 'a port whose run left work behind').toBe(false);
    expect(pool.idleCount, 'warmed in its place').toBe(1);

    const spare = pool.take(32);
    await spare.open();
    room = false;
    spare.release();
    expect(spare.alive, 'a port the host has no room to keep').toBe(false);
    expect(pool.idleCount, 'warmed in its place').toBe(1);
    pool.take(32).kill();
  });
});
