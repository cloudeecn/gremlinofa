// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JS_HOST_ENV } from '../protocol';
import { residentMemoryReader, vmRssMb } from '../residentMemory';

const STATUS = 'Name:\tnode\nVmPeak:\t  900000 kB\nVmRSS:\t   51200 kB\nThreads:\t12\n';

describe('vmRssMb', () => {
  it('reads VmRSS in MB', () => {
    expect(vmRssMb(STATUS)).toBe(50);
  });

  it('is null without a VmRSS line', () => {
    expect(vmRssMb('Name:\tnode\nVmPeak:\t  900000 kB\n')).toBeNull();
  });
});

describe('residentMemoryReader', () => {
  let dir: string;
  const fds: number[] = [];

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-rss-'));
  });

  afterAll(() => {
    for (const fd of fds) fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function openFile(name: string, text: string): number {
    const file = path.join(dir, name);
    fs.writeFileSync(file, text);
    const fd = fs.openSync(file, 'r');
    fds.push(fd);
    return fd;
  }

  it("reads Node's own measure without a status fd", () => {
    const mb = residentMemoryReader({})();
    expect(mb).toBeGreaterThan(1);
    expect(mb).toBeCloseTo(process.memoryUsage.rss() / (1024 * 1024), -1);
  });

  it('reads the status file on the fd the launcher named, from the start each time', () => {
    const fd = openFile('status', STATUS);
    const read = residentMemoryReader({ [JS_HOST_ENV.statusFd]: String(fd) });
    expect(read()).toBe(50);
    expect(read()).toBe(50);
  });

  it('reads the real status file of this process through an fd', () => {
    const fd = fs.openSync('/proc/self/status', 'r');
    fds.push(fd);
    expect(residentMemoryReader({ [JS_HOST_ENV.statusFd]: String(fd) })()).toBeGreaterThan(1);
  });

  it('throws when the file has no VmRSS line, so the host turns its budget off', () => {
    const fd = openFile('empty', 'Name:\tnode\n');
    expect(() => residentMemoryReader({ [JS_HOST_ENV.statusFd]: String(fd) })()).toThrow(
      `no VmRSS line in the status file on fd ${fd}`
    );
  });

  it("ignores a value that isn't an fd", () => {
    expect(residentMemoryReader({ [JS_HOST_ENV.statusFd]: 'x' })()).toBeGreaterThan(1);
  });
});
