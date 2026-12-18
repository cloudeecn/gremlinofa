/**
 * Support answers for the V8 modes: the reasons and fixes the settings UI
 * shows, picked from what went wrong (best effort, by error text).
 */

import fs from 'node:fs';
import path from 'node:path';
import type { JsEngineSupport, V8EngineMode } from '../../shared/services/tools/jsvm/jsEngine';
import { DEFAULT_PROC_ROOT } from './jail/procInspect';
import { ISOLATED_VM_LOAD_FAILED } from './protocol';

/** Oldest Node major `isolated-vm` 6 runs on. */
export const MIN_ISOLATE_NODE_MAJOR = 22;

export interface UnsupportedReason {
  reason: string;
  fix: string[];
}

const NPM_INSTALL_FIX = [
  'Run `npm install` in the server directory.',
  'Prebuilt binaries cover Node 22 and 24 on Linux x64 and arm64 (glibc and musl), macOS arm64 and Windows x64. Anything else compiles from source and needs python3, make and a C++ compiler.',
];

export const ISOLATED_VM_MISSING: UnsupportedReason = {
  reason:
    "isolated-vm isn't installed. It's an optional dependency, so a failed install doesn't stop the server.",
  fix: NPM_INSTALL_FIX,
};

export function nodeTooOld(version: string): UnsupportedReason {
  return {
    reason: `Node ${version} is too old: isolated-vm needs Node ${MIN_ISOLATE_NODE_MAJOR} or newer.`,
    fix: [
      'Upgrade to Node 22 or 24 LTS. Odd-numbered releases have no prebuilt isolated-vm binaries and often break its ABI.',
    ],
  };
}

/** The engine host bundle isn't where the server expects it: a partial build or deploy. */
export function hostBundleMissing(hostBundlePath: string): UnsupportedReason {
  return {
    reason: `The engine host bundle is missing: ${hostBundlePath}. The server build puts it at jshost/host.js next to server.js.`,
    fix: [
      'Rebuild the server (`npm run build:server`) and deploy the whole output directory, jshost/ included.',
    ],
  };
}

export function nodeMajor(version: string): number {
  return Number.parseInt(version.replace(/^v/, '').split('.')[0], 10);
}

/** Why an engine host didn't start or stopped answering, from its error text. */
export function classifyHostFailure(mode: V8EngineMode, message: string): UnsupportedReason {
  const detail = message.trim() || 'no error message';
  if (mode === 'v8-isolate' && /NODE_MODULE_VERSION/.test(detail)) {
    return {
      reason:
        'isolated-vm was built for another Node version (NODE_MODULE_VERSION mismatch), so Node was probably upgraded after it was installed.',
      fix: ['Run `npm rebuild isolated-vm` in the server directory.'],
    };
  }
  // Only isolated-vm's own loading: another missing module isn't its install's fault
  const tagged = detail.indexOf(ISOLATED_VM_LOAD_FAILED);
  if (mode === 'v8-isolate' && tagged >= 0) {
    return { reason: detail.slice(tagged), fix: NPM_INSTALL_FIX };
  }
  if (
    mode === 'v8-isolate' &&
    (/No native build/.test(detail) ||
      /Cannot find module '[^']*(isolated-vm|node-gyp-build)[^']*'/.test(detail))
  ) {
    return {
      reason: `${ISOLATED_VM_LOAD_FAILED}${detail}`,
      fix: NPM_INSTALL_FIX,
    };
  }
  if (/bad option|is not allowed in NODE_OPTIONS|unknown option/i.test(detail)) {
    return {
      reason: `This Node doesn't take the flags the engine host starts with: ${detail}`,
      fix: ['Upgrade to Node 22 or 24 LTS.'],
    };
  }
  return { reason: `The engine host failed: ${detail}`, fix: [] };
}

/**
 * isolated-vm itself failed to load, as opposed to the host failing for
 * another reason: `v8-jail` then runs `node:vm` inside the sandbox. The host
 * tags every load failure (`ISOLATED_VM_LOAD_FAILED`), whatever the loader
 * said, so a library outside the jail's lib dirs counts as much as a
 * missing prebuild.
 */
export function isIsolatedVmLoadFailure(message: string): boolean {
  return message.includes(ISOLATED_VM_LOAD_FAILED);
}

/**
 * Same-user ptrace is open: Yama's `ptrace_scope` is 0, or the kernel has
 * no Yama (no `kernel.yama.ptrace_scope`), which leaves the classic rules.
 * Then the notes below say what that exposes. null: restricted, or unreadable.
 */
export function openPtraceScope(procRoot: string = DEFAULT_PROC_ROOT): string | null {
  try {
    const scope = fs
      .readFileSync(path.join(procRoot, 'sys/kernel/yama/ptrace_scope'), 'utf8')
      .trim();
    return scope === '0' ? 'kernel.yama.ptrace_scope is 0' : null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? 'The kernel has no Yama (no kernel.yama.ptrace_scope)'
      : null;
  }
}

/**
 * The `ptrace_scope` note a mode's box shows, or null when same-user ptrace
 * is restricted. `v8-jail` denies ptrace to its own host, so its note is
 * about other software; the unjailed hosts run as the server's user.
 */
export function ptraceScopeNote(
  mode: V8EngineMode,
  procRoot: string = DEFAULT_PROC_ROOT
): string | null {
  const scope = openPtraceScope(procRoot);
  if (!scope) return null;
  if (mode === 'v8-jail') {
    return `${scope}: any process of the server's user can read the server's memory. The jail denies ptrace and process_vm_readv to its own host, but other software on this box isn't jailed.`;
  }
  return `${scope}: any process of the server's user can read and change another's memory, so code that gets out of the engine host can reach into the server (its keys, its database, every project).`;
}

export function unsupported(reason: UnsupportedReason): JsEngineSupport {
  return { supported: false, reason: reason.reason, fix: [...reason.fix], layers: [] };
}

// ---------------------------------------------------------------------------
// v8-jail, before anything spawns. The per-layer reasons are in jail/jailProbe.ts
// ---------------------------------------------------------------------------

/** The other engines, for a box where the sandbox can't run at all. */
export const PICK_ANOTHER_ENGINE =
  'Or pick another engine: V8, isolate only, needs no sandbox support, and QuickJS runs anywhere.';

export function jailNotLinux(platform: string): UnsupportedReason {
  return {
    reason: `The sandbox is built from Linux kernel features (namespaces, Landlock, seccomp), and this server runs on ${platform}.`,
    fix: ['Run the server on Linux, a Linux VM or a Linux container.', PICK_ANOTHER_ENGINE],
  };
}

export function jailArchUnsupported(arch: string): UnsupportedReason {
  return {
    reason: `The sandbox's syscall filter has tables for x86_64 and arm64 only, and this server runs on ${arch}.`,
    fix: ['Run the server on an x86_64 or arm64 machine.', PICK_ANOTHER_ENGINE],
  };
}

export const KOFFI_MISSING: UnsupportedReason = {
  reason:
    "koffi isn't installed. The sandbox launcher needs it, and it's an optional dependency, so a failed install doesn't stop the server.",
  fix: [
    'Run `npm install` in the server directory. koffi ships prebuilt binaries, so nothing compiles.',
  ],
};

/** `koffi` resolved, but the launcher couldn't load it (a damaged install, or a libc it has no build for). */
export function koffiLoadFailed(fatal: string): UnsupportedReason {
  return {
    reason: `The sandbox launcher couldn't load koffi: ${fatal}`,
    fix: [
      'Run `npm install` in the server directory. koffi ships prebuilt binaries for Linux x64 and arm64 with glibc or musl, so nothing compiles; another C library has no build.',
    ],
  };
}

/** The launcher bundle or its empty OpenSSL config isn't next to the host: a partial build or deploy. */
export function jailFileMissing(file: string): UnsupportedReason {
  return {
    reason: `A file of the sandbox launcher is missing: ${file}. The server build puts it in jshost/ next to host.js.`,
    fix: [
      'Rebuild the server (`npm run build:server`) and deploy the whole output directory, jshost/ included.',
    ],
  };
}

/** `koffi` or a native package resolved, but its files aren't where they should be. */
export function jailInstallBroken(detail: string): UnsupportedReason {
  return {
    reason: `The sandbox's native packages can't be located: ${detail}`,
    fix: ['Run `npm install` in the server directory.'],
  };
}
