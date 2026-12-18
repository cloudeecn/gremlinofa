/**
 * A classic-BPF interpreter for seccomp filters, covering exactly the opcodes
 * `seccompFilter.ts` emits. Anything else throws, so a filter that starts
 * using a new opcode fails its tests until this learns it on purpose.
 */

import {
  BPF_OP,
  FILTER_ERRNO,
  SECCOMP_DATA,
  SECCOMP_RET,
  SOCK_FILTER_SIZE,
  argLowOffset,
  type SockFilterInsn,
} from '../seccompFilter';

export interface SeccompInput {
  nr: number;
  arch: number;
  /** Up to six 64-bit arguments; numbers are taken as signed 64-bit, like a C long */
  args?: readonly (number | bigint)[];
}

export function decodeFilter(filter: Buffer): SockFilterInsn[] {
  if (filter.length % SOCK_FILTER_SIZE !== 0) {
    throw new Error(`filter length ${filter.length} isn't a multiple of ${SOCK_FILTER_SIZE}`);
  }
  const program: SockFilterInsn[] = [];
  for (let offset = 0; offset < filter.length; offset += SOCK_FILTER_SIZE) {
    program.push({
      code: filter.readUInt16LE(offset),
      jt: filter.readUInt8(offset + 2),
      jf: filter.readUInt8(offset + 3),
      k: filter.readUInt32LE(offset + 4),
    });
  }
  return program;
}

function seccompData(input: SeccompInput): Buffer {
  const data = Buffer.alloc(SECCOMP_DATA.SIZE);
  data.writeInt32LE(input.nr | 0, SECCOMP_DATA.NR);
  data.writeUInt32LE(input.arch >>> 0, SECCOMP_DATA.ARCH);
  const args = input.args ?? [];
  if (args.length > 6) throw new Error('seccomp_data has six arguments');
  args.forEach((arg, index) => {
    data.writeBigUInt64LE(BigInt.asUintN(64, BigInt(arg)), argLowOffset(index));
  });
  return data;
}

/** Runs `filter` over one syscall and returns the 32-bit action the kernel would act on. */
export function runFilter(filter: Buffer, input: SeccompInput): number {
  const program = decodeFilter(filter);
  const data = seccompData(input);
  let accumulator = 0;
  let pc = 0;
  while (pc < program.length) {
    const { code, jt, jf, k } = program[pc];
    switch (code) {
      case BPF_OP.LD_W_ABS:
        if (k % 4 !== 0 || k + 4 > SECCOMP_DATA.SIZE) throw new Error(`bad load offset ${k}`);
        accumulator = data.readUInt32LE(k);
        pc += 1;
        break;
      case BPF_OP.JEQ_K:
        pc += 1 + (accumulator === k ? jt : jf);
        break;
      case BPF_OP.JGE_K:
        pc += 1 + (accumulator >= k ? jt : jf);
        break;
      case BPF_OP.JSET_K:
        pc += 1 + ((accumulator & k) >>> 0 !== 0 ? jt : jf);
        break;
      case BPF_OP.RET_K:
        return k;
      default:
        throw new Error(`opcode 0x${code.toString(16)} at ${pc} isn't supported`);
    }
  }
  throw new Error('ran past the end of the program');
}

export type FilterVerdict = 'ALLOW' | 'KILL_PROCESS' | 'EPERM' | 'ENOSYS' | 'USER_NOTIF';

/** The action as a name; throws for one neither the jail nor the startup trace returns. */
export function verdictName(action: number): FilterVerdict {
  if (action === SECCOMP_RET.ALLOW) return 'ALLOW';
  if (action === SECCOMP_RET.KILL_PROCESS) return 'KILL_PROCESS';
  if (action === SECCOMP_RET.USER_NOTIF) return 'USER_NOTIF';
  if (action === (SECCOMP_RET.ERRNO | FILTER_ERRNO.EPERM)) return 'EPERM';
  if (action === (SECCOMP_RET.ERRNO | FILTER_ERRNO.ENOSYS)) return 'ENOSYS';
  throw new Error(`unexpected action 0x${action.toString(16)}`);
}

export function filterVerdict(filter: Buffer, input: SeccompInput): FilterVerdict {
  return verdictName(runFilter(filter, input));
}
