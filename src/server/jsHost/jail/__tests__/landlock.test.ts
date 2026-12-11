// @vitest-environment node
/**
 * Landlock's masks per ABI and the rights each kind of path gets. The rules
 * themselves are applied in `launcher.test.ts`.
 */

import { describe, expect, it } from 'vitest';
import type { JailFfi } from '../ffi';
import {
  LANDLOCK_ACCESS_FS as FS,
  LANDLOCK_ACCESS_NET as NET,
  LANDLOCK_SCOPE as SCOPE,
  applyLandlock,
  grantedAccess,
  handledAccessFs,
  handledAccessNet,
  landlockAbi,
  landlockScopes,
  rulesetAttrSize,
} from '../landlock';

const ABI1_FS = (1n << 13n) - 1n;

describe('handled rights by ABI', () => {
  it('adds REFER at 2, TRUNCATE at 3 and IOCTL_DEV at 5', () => {
    expect(handledAccessFs(0)).toBe(0n);
    expect(handledAccessFs(1)).toBe(ABI1_FS);
    expect(handledAccessFs(2)).toBe(ABI1_FS | FS.REFER);
    expect(handledAccessFs(3)).toBe(ABI1_FS | FS.REFER | FS.TRUNCATE);
    expect(handledAccessFs(4)).toBe(handledAccessFs(3));
    expect(handledAccessFs(5)).toBe(ABI1_FS | FS.REFER | FS.TRUNCATE | FS.IOCTL_DEV);
    expect(handledAccessFs(7)).toBe(handledAccessFs(5));
  });

  it('handles TCP from ABI 4 and scopes signals and abstract sockets from ABI 6', () => {
    expect(handledAccessNet(3)).toBe(0n);
    expect(handledAccessNet(4)).toBe(NET.BIND_TCP | NET.CONNECT_TCP);
    expect(landlockScopes(5)).toBe(0n);
    expect(landlockScopes(6)).toBe(SCOPE.ABSTRACT_UNIX_SOCKET | SCOPE.SIGNAL);
  });

  it('sizes the ruleset attr to the fields the ABI knows', () => {
    expect([1, 3, 4, 5, 6, 7].map(rulesetAttrSize)).toEqual([8, 8, 16, 16, 24, 24]);
  });
});

describe('grantedAccess', () => {
  it('lets directories be listed and read, never written', () => {
    expect(grantedAccess(7, 'read', true)).toBe(FS.READ_FILE | FS.READ_DIR);
    expect(grantedAccess(7, 'exec', true)).toBe(FS.READ_FILE | FS.READ_DIR);
  });

  it('gives files file rights only (the kernel refuses directory rights on a file)', () => {
    expect(grantedAccess(7, 'read', false)).toBe(FS.READ_FILE);
    expect(grantedAccess(7, 'exec', false)).toBe(FS.READ_FILE | FS.EXECUTE);
  });
});

/** Only the Landlock calls; anything else is a bug in the test. */
function landlockFfi(versionResult: number, errno: number): JailFfi {
  return {
    landlockCreateRuleset: () => versionResult,
    errno: () => errno,
  } as unknown as JailFfi;
}

describe('landlockAbi and an unavailable Landlock', () => {
  it('reads the version, or the errno name the probe explains', () => {
    expect(landlockAbi(landlockFfi(7, 0))).toEqual({ abi: 7 });
    expect(landlockAbi(landlockFfi(-1, 38))).toEqual({ abi: 0, errno: 'ENOSYS' });
    expect(landlockAbi(landlockFfi(-1, 95))).toEqual({ abi: 0, errno: 'EOPNOTSUPP' });
    expect(landlockAbi(landlockFfi(-1, 1))).toEqual({ abi: 0, errno: 'EPERM' });
  });

  it('reports a failed layer without touching the ruleset calls', () => {
    const result = applyLandlock(
      landlockFfi(-1, 95),
      { readDirs: ['/usr/lib'], readFiles: [], execFiles: [] },
      { abi: 0, errno: 'EOPNOTSUPP' }
    );
    expect(result).toEqual({
      abi: 0,
      errno: 'EOPNOTSUPP',
      applied: {
        ok: false,
        step: 'landlock_create_ruleset',
        errno: 'EOPNOTSUPP',
        message: 'Landlock is unavailable (EOPNOTSUPP)',
      },
      fs: false,
      tcp: false,
      signals: false,
    });
  });
});
