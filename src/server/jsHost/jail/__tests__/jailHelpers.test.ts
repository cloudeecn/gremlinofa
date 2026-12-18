// @vitest-environment node
/**
 * Small pieces of the launcher and host lock that need no koffi: errno
 * names and texts, step failures, the ELF interpreter reader, and the host
 * lock outside the jail. The host failing closed when its lock fails is
 * checked on a real host bundle.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FrameReader } from '../../channel';
import { buildHostBundle, type HostBundle } from '../../__tests__/_jsHostTestHelpers';
import {
  JailStepError,
  checkCall,
  errnoMessage,
  errnoName,
  failedStep,
  type JailFfi,
} from '../ffi';
import { elfInterpreter } from '../elfInterpreter';
import { lockJailedHost } from '../hostLock';
import { JAIL_HOST_ENV, JAIL_KOFFI_ENV } from '../jailProtocol';

describe('errno helpers', () => {
  it('names errno values, preferring EAGAIN and EOPNOTSUPP where names share a number', () => {
    expect(errnoName(1)).toBe('EPERM');
    expect(errnoName(38)).toBe('ENOSYS');
    expect(errnoName(os.constants.errno.EAGAIN)).toBe('EAGAIN');
    expect(errnoName(os.constants.errno.EOPNOTSUPP)).toBe('EOPNOTSUPP');
    expect(errnoName(4242)).toBe('errno 4242');
    expect(errnoMessage(1)).toBe('operation not permitted');
  });

  it('checkCall passes results through and turns a failure into a step error', () => {
    const ffi = { errno: () => 13 } as unknown as JailFfi;
    expect(checkCall(ffi, 5, 'open')).toBe(5);
    expect(() => checkCall(ffi, -1, 'pivot_root')).toThrow(JailStepError);
    try {
      checkCall(ffi, -1, 'pivot_root');
    } catch (error) {
      expect(failedStep(error)).toEqual({
        ok: false,
        step: 'pivot_root',
        errno: 'EACCES',
        message: 'permission denied',
      });
    }
  });
});

/** A minimal ELF64 little-endian file with one PT_INTERP header (or none). */
function elfFile(interpreter: string | null, overrides: { elfClass?: number } = {}): Buffer {
  const phoff = 64;
  const interpOffset = phoff + 56;
  const interpBytes = interpreter ? Buffer.from(`${interpreter}\0`) : Buffer.alloc(0);
  const file = Buffer.alloc(interpOffset + interpBytes.length);
  file.writeUInt32BE(0x7f454c46, 0);
  file[4] = overrides.elfClass ?? 2;
  file[5] = 1;
  file.writeBigUInt64LE(BigInt(phoff), 0x20);
  file.writeUInt16LE(56, 0x36);
  file.writeUInt16LE(1, 0x38);
  // PT_LOAD when there's no interpreter, so the header is still there to skip
  file.writeUInt32LE(interpreter ? 3 : 1, phoff);
  file.writeBigUInt64LE(BigInt(interpOffset), phoff + 8);
  file.writeBigUInt64LE(BigInt(interpBytes.length), phoff + 32);
  interpBytes.copy(file, interpOffset);
  return file;
}

describe('elfInterpreter', () => {
  let dir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-elf-'));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  function write(name: string, bytes: Buffer): string {
    const file = path.join(dir, name);
    fs.writeFileSync(file, bytes);
    return file;
  }

  it('reads PT_INTERP, or null for a static binary', () => {
    expect(elfInterpreter(write('dynamic', elfFile('/lib/ld-musl-x86_64.so.1')))).toBe(
      '/lib/ld-musl-x86_64.so.1'
    );
    expect(elfInterpreter(write('static', elfFile(null)))).toBeNull();
  });

  it('refuses files that are not 64-bit little-endian ELF', () => {
    expect(() => elfInterpreter(write('text', Buffer.from('#!/bin/sh\n'.padEnd(64))))).toThrow(
      /not an ELF file/
    );
    expect(() => elfInterpreter(write('elf32', elfFile('/x', { elfClass: 1 })))).toThrow(
      /64-bit little-endian/
    );
  });

  it.skipIf(process.platform !== 'linux')('finds the dynamic loader of this node', () => {
    const interpreter = elfInterpreter(fs.realpathSync(process.execPath));
    expect(interpreter).toMatch(/^\/.*ld-(linux|musl)/);
    expect(fs.existsSync(interpreter!)).toBe(true);
  });
});

describe('lockJailedHost', () => {
  it('does nothing outside the jail', () => {
    expect(lockJailedHost({})).toBeNull();
  });

  it('throws in the jail without koffi rather than going on unlocked', () => {
    expect(() => lockJailedHost({ [JAIL_HOST_ENV]: '1' })).toThrow();
  });
});

describe('the engine host when its jail lock fails', () => {
  let bundle: HostBundle;
  beforeAll(async () => {
    bundle = await buildHostBundle();
  }, 60_000);
  afterAll(() => bundle?.cleanup());

  it('sends the reason and exits without a ready message', async () => {
    const child = spawn(process.execPath, [bundle.hostBundlePath], {
      env: {
        GREMLIN_JSHOST_BACKEND: 'vm',
        [JAIL_HOST_ENV]: '1',
        [JAIL_KOFFI_ENV]: path.join(bundle.dir, 'no-such-koffi.cjs'),
      },
      stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
    });
    const messages: Array<{ type?: string; message?: string }> = [];
    const reader = new FrameReader({
      maxBodyBytes: 1024 * 1024,
      onMessage: message => messages.push(message as { type?: string }),
      onBadFrame: reason => messages.push({ type: 'bad', message: reason }),
    });
    (child.stdio[3] as Duplex).on('data', (chunk: Buffer) => reader.push(chunk));
    const code = await new Promise<number | null>(resolve => child.on('close', resolve));

    expect(code).toBe(1);
    expect(messages.map(message => message.type)).toEqual(['diag']);
    expect(messages[0].message).toMatch(/^jail lock failed: /);
  }, 30_000);
});
