/**
 * The ELF interpreter (`PT_INTERP`) of the node binary. The kernel opens it
 * with exec rights when the launcher execs node, so it belongs in the jail's
 * `execFiles` next to the binary. Server-side, no koffi.
 */

import fs from 'node:fs';

const PT_INTERP = 3;
/** ELF64 header bytes the reader needs */
const ELF64_HEADER_BYTES = 64;
const ELF64_PHDR_BYTES = 56;

function readAt(fd: number, offset: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  const read = fs.readSync(fd, buffer, 0, length, offset);
  if (read !== length) throw new Error(`truncated ELF file (wanted ${length} bytes at ${offset})`);
  return buffer;
}

/**
 * The interpreter path of a 64-bit little-endian ELF executable (both jail
 * arches), or null for a static binary. Throws for anything else.
 */
export function elfInterpreter(binaryPath: string): string | null {
  const fd = fs.openSync(binaryPath, 'r');
  try {
    const header = readAt(fd, 0, ELF64_HEADER_BYTES);
    if (header.readUInt32BE(0) !== 0x7f454c46) throw new Error(`${binaryPath} is not an ELF file`);
    // EI_CLASS 2 (64-bit), EI_DATA 1 (little-endian)
    if (header[4] !== 2 || header[5] !== 1) {
      throw new Error(`${binaryPath} is not a 64-bit little-endian ELF file`);
    }
    const phoff = Number(header.readBigUInt64LE(0x20));
    const phentsize = header.readUInt16LE(0x36);
    const phnum = header.readUInt16LE(0x38);
    if (phentsize !== ELF64_PHDR_BYTES) throw new Error(`${binaryPath} has odd program headers`);
    const headers = readAt(fd, phoff, phnum * phentsize);
    for (let index = 0; index < phnum; index++) {
      const entry = index * phentsize;
      if (headers.readUInt32LE(entry) !== PT_INTERP) continue;
      const offset = Number(headers.readBigUInt64LE(entry + 8));
      const size = Number(headers.readBigUInt64LE(entry + 32));
      const raw = readAt(fd, offset, size);
      // NUL-terminated
      return raw.toString('utf8', 0, raw.indexOf(0) === -1 ? size : raw.indexOf(0));
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}
