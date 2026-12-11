import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  childPids,
  inspectProcess,
  NS_NAMES,
  parseCgroupFile,
  parseProcStatus,
  ProcReadError,
  readNamespaceIds,
} from '../procInspect';
import { namespaceIds, statusText, writeFakeProcess } from './_procFixtures';

describe('parseProcStatus', () => {
  it('reads identity, capabilities, seccomp and pid namespace fields', () => {
    const status = parseProcStatus(
      statusText({
        Uid: '1000\t1001\t1002\t1003',
        Gid: '2000\t2001\t2002\t2003',
        Groups: '27 100 ',
        CapBnd: '000001ffffffffff',
        CapEff: '0000000000000400',
        Seccomp_filters: '3',
      })
    );
    expect(status).toEqual({
      name: 'node',
      state: 'S',
      uid: [1000, 1001, 1002, 1003],
      gid: [2000, 2001, 2002, 2003],
      groups: [27, 100],
      capInh: 0n,
      capPrm: 0n,
      capEff: 0x400n,
      capBnd: 0x1ffffffffffn,
      capAmb: 0n,
      noNewPrivs: true,
      seccomp: 2,
      seccompFilters: 3,
      nspid: [4242, 1],
    });
  });

  it('reads an empty Groups line as no groups', () => {
    expect(parseProcStatus(statusText({ Groups: '' })).groups).toEqual([]);
  });

  it('gives lines older kernels lack their safe values', () => {
    const status = parseProcStatus(
      statusText({ NoNewPrivs: null, Seccomp: null, Seccomp_filters: null, NSpid: null })
    );
    expect(status.noNewPrivs).toBe(false);
    expect(status.seccomp).toBe(0);
    expect(status.seccompFilters).toBeNull();
    expect(status.nspid).toEqual([]);
  });

  it.each([
    ['a missing Uid line', { Uid: null }],
    ['a short Gid line', { Gid: '0\t0\t0' }],
    ['a non-hex capability', { CapEff: 'zz' }],
    ['a missing capability line', { CapBnd: null }],
    ['a non-numeric Seccomp_filters', { Seccomp_filters: 'two' }],
  ])('throws on %s', (_label, overrides) => {
    expect(() => parseProcStatus(statusText(overrides))).toThrow();
  });
});

describe('parseCgroupFile', () => {
  it('picks the v2 line out of a hybrid file', () => {
    expect(parseCgroupFile('12:pids:/x\n0::/system.slice/gremlin.service/server\n')).toBe(
      '/system.slice/gremlin.service/server'
    );
  });

  it('returns null without a v2 line', () => {
    expect(parseCgroupFile('1:name=systemd:/\n')).toBeNull();
  });
});

describe('fake /proc', () => {
  let procRoot: string;

  beforeEach(() => {
    procRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'procinspect-'));
  });

  afterEach(() => {
    fs.rmSync(procRoot, { recursive: true, force: true });
  });

  it('inspects every thread, the namespaces and the cgroup', () => {
    writeFakeProcess(procRoot, 4242, {
      threads: {
        4242: statusText(),
        4243: statusText({ Name: 'libuv-worker' }),
        4250: statusText({ Name: 'isolated-vm', Seccomp_filters: '1' }),
      },
      namespaces: namespaceIds(100),
      cgroup: '0::/system.slice/gremlin.service/jail/h1\n',
    });
    const inspection = inspectProcess(4242, procRoot);
    expect(inspection.pid).toBe(4242);
    expect(inspection.status.name).toBe('node');
    expect(inspection.threads.map(thread => [thread.tid, thread.status.name])).toEqual([
      [4242, 'node'],
      [4243, 'libuv-worker'],
      [4250, 'isolated-vm'],
    ]);
    expect(inspection.threads[2].status.seccompFilters).toBe(1);
    expect(inspection.namespaces).toEqual(namespaceIds(100));
    expect(inspection.cgroupPath).toBe('/system.slice/gremlin.service/jail/h1');
  });

  it('reports a namespace type the kernel lacks as null', () => {
    const { cgroup: _cgroup, ...withoutCgroup } = namespaceIds(100);
    writeFakeProcess(procRoot, 7, { threads: { 7: statusText() }, namespaces: withoutCgroup });
    const ids = readNamespaceIds(7, procRoot);
    expect(ids.cgroup).toBeNull();
    expect(ids.user).toBe('user:[101]');
  });

  it("reads the server's own namespaces through self", () => {
    writeFakeProcess(procRoot, 'self', {
      threads: { 1: statusText() },
      namespaces: namespaceIds(500),
    });
    expect(readNamespaceIds('self', procRoot)).toEqual(namespaceIds(500));
  });

  // Root reads past the mode bits
  it.skipIf(process.getuid?.() === 0)(
    "reads namespace links the kernel won't show this reader as null, not as an error",
    () => {
      const dir = writeFakeProcess(procRoot, 77, {
        threads: { 77: statusText() },
        namespaces: namespaceIds(0),
        cgroup: '0::/jail/77\n',
      });
      // What a server without CAP_SYS_PTRACE gets for a host under another uid: EACCES
      fs.chmodSync(path.join(dir, 'ns'), 0);
      try {
        const nothing = Object.fromEntries(NS_NAMES.map(name => [name, null]));
        expect(readNamespaceIds(77, procRoot)).toEqual(nothing);
        const inspection = inspectProcess(77, procRoot);
        expect(inspection.namespaces).toEqual(nothing);
        expect(inspection.cgroupPath).toBe('/jail/77');
      } finally {
        fs.chmodSync(path.join(dir, 'ns'), 0o755);
      }
    }
  );

  it("doesn't read the namespace links when not asked for them", () => {
    const dir = writeFakeProcess(procRoot, 78, {
      threads: { 78: statusText() },
      cgroup: '0::/\n',
    });
    // ENOTDIR for every link: a read that fails other than missing or denied
    fs.rmSync(path.join(dir, 'ns'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'ns'), 'not a dir');
    expect(() => inspectProcess(78, procRoot)).toThrow(ProcReadError);
    expect(inspectProcess(78, procRoot, { namespaces: false }).namespaces).toEqual(
      Object.fromEntries(NS_NAMES.map(name => [name, null]))
    );
  });

  it('skips a thread that exited between the listing and the read', () => {
    const dir = writeFakeProcess(procRoot, 42, {
      threads: { 42: statusText(), 43: statusText({ Name: 'gone' }) },
      namespaces: namespaceIds(0),
      cgroup: '0::/\n',
    });
    fs.rmSync(path.join(dir, 'task', '43', 'status'));
    expect(inspectProcess(42, procRoot).threads.map(thread => thread.tid)).toEqual([42]);
  });

  it('throws a gone error for a missing process', () => {
    let caught: unknown;
    try {
      inspectProcess(999, procRoot);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProcReadError);
    expect((caught as ProcReadError).kind).toBe('gone');
    expect(() => readNamespaceIds(999, procRoot)).toThrow(/Process exited/);
  });

  it('treats a zombie as gone', () => {
    writeFakeProcess(procRoot, 8, {
      threads: { 8: statusText({ State: 'Z (zombie)' }) },
      namespaces: namespaceIds(0),
      cgroup: '0::/\n',
    });
    expect(() => inspectProcess(8, procRoot)).toThrow(
      expect.objectContaining({ kind: 'gone' }) as Error
    );
  });

  it('classifies a malformed status file', () => {
    writeFakeProcess(procRoot, 9, { threads: { 9: 'Name:\tnode\n' } });
    expect(() => inspectProcess(9, procRoot)).toThrow(
      expect.objectContaining({ kind: 'malformed' }) as Error
    );
  });

  it('lists the children of the main thread', () => {
    writeFakeProcess(procRoot, 300, { threads: { 300: statusText() }, children: [301, 305] });
    expect(childPids(300, procRoot)).toEqual([301, 305]);
  });

  it('reports a kernel without the children file as unavailable', () => {
    writeFakeProcess(procRoot, 310, { threads: { 310: statusText() } });
    expect(() => childPids(310, procRoot)).toThrow(
      expect.objectContaining({ kind: 'unavailable' }) as Error
    );
    expect(() => childPids(311, procRoot)).toThrow(
      expect.objectContaining({ kind: 'gone' }) as Error
    );
  });

  it('refuses a pid that is not a positive integer', () => {
    expect(() => inspectProcess(0, procRoot)).toThrow('Not a pid');
    expect(() => childPids(-1, procRoot)).toThrow('Not a pid');
  });
});

describe.runIf(process.platform === 'linux')('live /proc', () => {
  it('inspects this process with every thread', () => {
    const inspection = inspectProcess(process.pid);
    const taskCount = fs.readdirSync(`/proc/${process.pid}/task`).length;
    expect(inspection.threads.length).toBeGreaterThan(1);
    // Threads can come and go while reading, but not by much
    expect(Math.abs(inspection.threads.length - taskCount)).toBeLessThanOrEqual(2);
    expect(inspection.threads.map(thread => thread.tid)).toContain(process.pid);
    expect(inspection.status.uid[0]).toBe(process.getuid?.());
    expect(inspection.status.nspid.at(-1)).toBeGreaterThan(0);
    for (const name of NS_NAMES) {
      expect(inspection.namespaces[name]).toMatch(new RegExp(`^${name}:\\[\\d+\\]$`));
    }
    expect(readNamespaceIds('self')).toEqual(inspection.namespaces);
  });

  it('finds the process a forking parent started, as under unshare --fork', async () => {
    const { spawn } = await import('node:child_process');
    // Vitest runs tests on worker threads, whose children aren't the main thread's
    const parent = spawn('/bin/sh', ['-c', 'sleep 5 & echo $!; wait'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const forked = await new Promise<number>((resolve, reject) => {
      parent.stdout.once('data', (chunk: Buffer) => resolve(Number(chunk.toString().trim())));
      parent.once('error', reject);
    });
    try {
      expect(childPids(parent.pid!)).toEqual([forked]);
    } finally {
      process.kill(forked, 'SIGKILL');
      parent.kill('SIGKILL');
    }
  });
});
