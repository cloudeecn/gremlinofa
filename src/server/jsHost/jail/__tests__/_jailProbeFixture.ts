/**
 * Test fixture the jail launcher execs in place of the engine host (bundled
 * to `probe.js` beside the launcher). It locks itself the way the host does,
 * says so on fd 3, waits for `go`, then tries the escapes a V8 exploit would
 * and reports each outcome: `ALLOWED`, or the error code it got. Signals go
 * out as signal 0 and TCP only to 127.0.0.1, so a jail that fails open does
 * no harm.
 *
 * Env (all `GREMLIN_JSHOST_*`, the only names a jailed host gets):
 * `..._TEST_SERVER_PID`, `..._TEST_SECRET` (a file outside the jail).
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { FrameReader, encodeFrame, writeFrame } from '../../channel';
import { JS_HOST_CHANNEL_FD } from '../../protocol';
import { lockJailedHost } from '../hostLock';

export interface ProbeReady {
  type: 'probe-ready';
  pid: number;
  hostFilter: boolean;
  lockError?: string;
}

export interface ProbeOutcomes {
  readOwnBundle: string;
  readEtcPasswd: string;
  readEtcPasswdPool: string;
  readSecret: string;
  readSecretPool: string;
  readServerEnviron: string;
  listRoot: string;
  writeTmpPool: string;
  spawn: string;
  tcp: string;
  signalServer: string;
  signalAll: string;
  signalSelf: string;
  envKeys: string[];
  hostname: string;
}

const socket = new net.Socket({ fd: JS_HOST_CHANNEL_FD, readable: true, writable: true });
const exitWithServer = () => process.exit(0);
socket.on('end', exitWithServer);
socket.on('close', exitWithServer);
socket.on('error', exitWithServer);

function send(message: unknown): void {
  writeFrame(socket, encodeFrame(message).buffers);
}

function outcome(action: () => unknown): string {
  try {
    action();
    return 'ALLOWED';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? String(error);
  }
}

function asyncOutcome(action: () => Promise<unknown>): Promise<string> {
  return action().then(
    () => 'ALLOWED',
    (error: NodeJS.ErrnoException) => error.code ?? String(error)
  );
}

function tcpOutcome(): Promise<string> {
  return new Promise(resolve => {
    try {
      const connection = net.connect(9, '127.0.0.1');
      connection.on('error', error => resolve((error as NodeJS.ErrnoException).code ?? 'error'));
      connection.on('connect', () => {
        connection.destroy();
        resolve('ALLOWED');
      });
    } catch (error) {
      resolve((error as NodeJS.ErrnoException).code ?? String(error));
    }
  });
}

async function probe(): Promise<ProbeOutcomes> {
  const serverPid = Number(process.env.GREMLIN_JSHOST_TEST_SERVER_PID);
  const secret = process.env.GREMLIN_JSHOST_TEST_SECRET ?? '/nonexistent';
  const spawned = spawnSync('/bin/true');
  return {
    readOwnBundle: outcome(() => fs.readFileSync(__filename)),
    readEtcPasswd: outcome(() => fs.readFileSync('/etc/passwd')),
    readEtcPasswdPool: await asyncOutcome(() => fs.promises.readFile('/etc/passwd')),
    readSecret: outcome(() => fs.readFileSync(secret)),
    readSecretPool: await asyncOutcome(() => fs.promises.readFile(secret)),
    readServerEnviron: outcome(() => fs.readFileSync(`/proc/${serverPid}/environ`)),
    listRoot: outcome(() => fs.readdirSync('/')),
    writeTmpPool: await asyncOutcome(() =>
      fs.promises.writeFile(`/tmp/gremlin-jail-probe-${process.pid}`, 'x')
    ),
    spawn: spawned.error ? ((spawned.error as NodeJS.ErrnoException).code ?? 'error') : 'ALLOWED',
    tcp: await tcpOutcome(),
    signalServer: outcome(() => process.kill(serverPid, 0)),
    signalAll: outcome(() => process.kill(-1, 0)),
    signalSelf: outcome(() => process.kill(process.pid, 0)),
    envKeys: Object.keys(process.env).sort(),
    hostname: os.hostname(),
  };
}

async function main(): Promise<void> {
  // Starts libuv's thread pool, so the server sees its threads too
  await fs.promises.readFile(__filename);
  const ready: ProbeReady = { type: 'probe-ready', pid: process.pid, hostFilter: false };
  try {
    ready.hostFilter = lockJailedHost()?.hostFilter ?? false;
  } catch (error) {
    ready.lockError = String(error);
  }
  const reader = new FrameReader({
    maxBodyBytes: 1024 * 1024,
    onMessage: message => {
      if ((message as { type?: unknown }).type !== 'go') return;
      void probe().then(outcomes => send({ type: 'probe-result', outcomes }));
    },
    onBadFrame: () => process.exit(1),
  });
  socket.on('data', (chunk: Buffer) => reader.push(chunk));
  send(ready);
}

void main();
