/**
 * The engine host's resident memory, for its memory budget. Node reads it
 * from `/proc/self/stat`, which a jailed host can't open (no `/proc` in the
 * namespace root, none in Landlock's readable set). The jail launcher opens
 * `/proc/self/status` before the jail closes in and keeps it open across the
 * exec, naming the fd in `GREMLIN_JSHOST_STATUS_FD`; the host reads that.
 */

import fs from 'node:fs';
import { JS_HOST_ENV } from './protocol';

const MIB = 1024 * 1024;
/** A status file is about 1.5 KB; `VmRSS` sits well inside the first 8 */
const STATUS_READ_BYTES = 8192;

/** `VmRSS` of a `/proc/<pid>/status` text in MB, or null when the line is missing. */
export function vmRssMb(statusText: string): number | null {
  const kb = /^VmRSS:\s*(\d+) kB$/m.exec(statusText)?.[1];
  return kb === undefined ? null : Number(kb) / 1024;
}

/** Reads the host's resident memory in MB; the reader throws when it can't. */
export function residentMemoryReader(env: NodeJS.ProcessEnv = process.env): () => number {
  const rawFd = env[JS_HOST_ENV.statusFd];
  const fd = rawFd === undefined ? NaN : Number(rawFd);
  if (!Number.isInteger(fd) || fd < 0) return () => process.memoryUsage.rss() / MIB;
  const buffer = Buffer.alloc(STATUS_READ_BYTES);
  return () => {
    // From offset 0 every time: procfs regenerates the text on each read from the start
    const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const mb = vmRssMb(buffer.toString('latin1', 0, length));
    if (mb === null) throw new Error(`no VmRSS line in the status file on fd ${fd}`);
    return mb;
  };
}
