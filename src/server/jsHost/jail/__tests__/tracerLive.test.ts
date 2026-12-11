// @vitest-environment node
/**
 * The startup tracer (`tracer.ts`, bundled as `build:server` bundles it) on
 * this machine: a traced `node -e` shows the file it read and the one it
 * looked for, a failing one's stderr reaches the server, the trace script
 * runs on the real install (and without a loadable `isolated-vm`), and Ubuntu's own
 * Node shows what the readable base has to cover. Each test skips itself,
 * saying why, only when the tracer reports tracing unavailable here.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readTraceRun } from '../../JsEngineManager';
import { bundleCjs } from '../../__tests__/_jsHostTestHelpers';
import { jailReadablePaths, readableBaseDirs, resolveJailInstall } from '../jailPlan';
import {
  JAIL_TRACE_CONFIG_ENV,
  parseJailTraceOutput,
  traceAdditions,
  traceTarget,
  type JailTraceConfig,
  type JailTraceResult,
} from '../pathTrace';
import { jailArch } from '../syscallTables';

const ARCH = jailArch();

function resolveOrNull(specifier: string): string | null {
  try {
    return createRequire(import.meta.url).resolve(specifier);
  } catch {
    return null;
  }
}

const KOFFI_ENTRY = resolveOrNull('koffi');
const IVM_ENTRY = resolveOrNull('isolated-vm');
const NODE = fs.realpathSync(process.execPath);

const skipReason =
  process.platform !== 'linux'
    ? `needs Linux, running on ${process.platform}`
    : !ARCH
      ? `no syscall table for ${process.arch}`
      : !KOFFI_ENTRY
        ? 'koffi is not installed'
        : null;

/** Ubuntu's or Debian's own Node, with builtins loaded from /usr/share/nodejs */
const DISTRO_NODE = '/usr/bin/node';
const distroSkip =
  skipReason ??
  (!fs.existsSync(DISTRO_NODE)
    ? `${DISTRO_NODE} doesn't exist`
    : fs.realpathSync(DISTRO_NODE) === NODE
      ? `${DISTRO_NODE} is the node running the tests`
      : !fs.existsSync('/usr/share/nodejs/cjs-module-lexer/lexer.js')
        ? `${DISTRO_NODE} doesn't load builtins from /usr/share/nodejs`
        : null);

function skipNote(reason: string | null): string {
  return reason ? ` (skipped: ${reason})` : '';
}

// Sequential: traces running side by side cost more CPU, and ptrace stops
// every syscall of the traced node
describe.skipIf(skipReason !== null)(`startup tracer${skipNote(skipReason)}`, () => {
  let dir: string;
  let tracerPath: string;

  beforeAll(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-tracer-')));
    tracerPath = path.join(dir, 'tracer.js');
    await bundleCjs(path.join(__dirname, '..', 'tracer.ts'), tracerPath);
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"commonjs"}');
    fs.writeFileSync(path.join(dir, 'empty-openssl.cnf'), '');
  }, 60_000);

  afterAll(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Runs the tracer as the server will: `node tracer.js`, the config its only env. */
  function trace(config: JailTraceConfig): Promise<{
    result: JailTraceResult;
    stdout: string;
    stderr: string;
    error: Parameters<typeof readTraceRun>[0]['error'];
  }> {
    return new Promise(resolve => {
      execFile(
        NODE,
        [tracerPath],
        {
          env: { [JAIL_TRACE_CONFIG_ENV]: JSON.stringify(config) },
          timeout: 30_000,
          maxBuffer: 4 * 1024 * 1024,
        },
        (error, stdout, stderr) =>
          resolve({ result: parseJailTraceOutput(stdout), stdout, stderr, error })
      );
    });
  }

  function config(nodePath: string, script: string): JailTraceConfig {
    return {
      arch: ARCH!,
      koffiEntry: KOFFI_ENTRY!,
      nodePath,
      nodeArgs: ['-e', script],
      env: { TZ: 'Europe/Berlin' },
      timeoutMs: 20_000,
    };
  }

  it('sees the file node read and the one it looked for', async context => {
    const read = path.join(dir, 'read-me.txt');
    const missing = path.join(dir, 'not-there', 'nope.json');
    fs.writeFileSync(read, 'hello');
    const script = `const fs = require('fs'); fs.readFileSync(${JSON.stringify(read)}); fs.existsSync(${JSON.stringify(missing)});`;
    const { result, stderr } = await trace(config(NODE, script));
    if (!result.ok && result.unavailable) context.skip(`tracing is unavailable: ${result.reason}`);
    expect(result, stderr).toMatchObject({ ok: true, exitCode: 0, signal: null });
    if (!result.ok) return;
    const byPath = new Map(result.paths.map(entry => [entry.path, entry.calls]));
    expect(byPath.get(read)).toEqual(expect.arrayContaining([expect.stringMatching(/^open/)]));
    expect(byPath.get(missing)?.length).toBeGreaterThan(0);
    expect(byPath.get(NODE)).toContain('execve');
    expect(byPath.has('/usr/share/zoneinfo/Europe/Berlin')).toBe(false);
  }, 40_000);

  // One failing node for both: its own JSON line on stdout says how it
  // failed, and readTraceRun adds the line it wrote to stderr
  it('reports how node failed, not a trace, and passes its stderr through so the probe can say why', async context => {
    const run = await trace(config(NODE, 'console.error("marker"); process.exit(3)'));
    if (!run.result.ok && run.result.unavailable) {
      context.skip(`tracing is unavailable: ${run.result.reason}`);
    }
    expect(run.result, "the tracer's own answer").toEqual({
      ok: false,
      unavailable: false,
      reason: 'node exited with code 3 during its startup trace',
    });
    expect(run.stderr).toContain('marker');
    expect(readTraceRun(run), 'with stderr').toEqual({
      ok: false,
      unavailable: false,
      reason: 'node exited with code 3 during its startup trace: marker',
    });
    const missingNode = await trace(config(path.join(dir, 'no-node'), '1'));
    expect(missingNode.result).toMatchObject({ ok: false, unavailable: false });
    if (!missingNode.result.ok) expect(missingNode.result.reason).toMatch(/didn't start.*ENOENT/);
  }, 40_000);

  it("still traces when isolated-vm doesn't load: the probe checks it in the jail", async context => {
    const brokenIvm = path.join(dir, 'broken-ivm.js');
    fs.writeFileSync(
      brokenIvm,
      'throw new Error("The module was compiled against a different Node.js version using NODE_MODULE_VERSION 1");'
    );
    const install = resolveJailInstall({
      hostBundlePath: path.join(dir, 'tracer.js'),
      launcherPath: tracerPath,
      koffiEntryPath: KOFFI_ENTRY!,
      ivmEntryPath: null,
    });
    const { result, stderr } = await trace(
      traceTarget({ ...install, ivmEntryPath: brokenIvm }, { arch: ARCH!, timeZone: 'UTC' })
    );
    if (!result.ok && result.unavailable) context.skip(`tracing is unavailable: ${result.reason}`);
    expect(result, stderr).toMatchObject({ ok: true, exitCode: 0 });
    if (!result.ok) return;
    expect(result.paths.map(entry => entry.path)).toContain(brokenIvm);
  }, 40_000);

  it('runs the trace script on this install, which needs nothing beyond the jail base', async context => {
    const install = resolveJailInstall({
      hostBundlePath: path.join(dir, 'tracer.js'),
      launcherPath: tracerPath,
      koffiEntryPath: KOFFI_ENTRY!,
      ivmEntryPath: IVM_ENTRY,
    });
    const { result, stderr } = await trace(
      traceTarget(install, { arch: ARCH!, timeZone: 'Europe/Berlin' })
    );
    if (!result.ok && result.unavailable) context.skip(`tracing is unavailable: ${result.reason}`);
    expect(result, stderr).toMatchObject({ ok: true, exitCode: 0 });
    if (!result.ok) return;
    const traced = result.paths.map(entry => entry.path);
    expect(traced).toContain('/usr/share/zoneinfo/Europe/Berlin');
    if (IVM_ENTRY) expect(traced.some(entry => entry.includes('isolated-vm'))).toBe(true);

    const readable = jailReadablePaths(install, IVM_ENTRY ? 'isolate' : 'vm', ARCH!);
    const additions = traceAdditions(result.paths, {
      readable,
      protectedPaths: [{ path: os.homedir(), label: "the server user's home" }],
    });
    for (const file of additions.files) {
      expect(file).not.toMatch(/node_modules|^\/usr\/(?!local)/);
    }
    console.debug('trace additions on this box:', additions);
  }, 40_000);

  describe.skipIf(distroSkip !== null)(`a distro Node${skipNote(distroSkip)}`, () => {
    it('reads its builtins and ICU data under /usr, which the base covers', async context => {
      const { result, stderr } = await trace(
        config(DISTRO_NODE, 'new Date(0).getTimezoneOffset()')
      );
      if (!result.ok && result.unavailable)
        context.skip(`tracing is unavailable: ${result.reason}`);
      expect(result, stderr).toMatchObject({ ok: true, exitCode: 0 });
      if (!result.ok) return;
      const traced = result.paths.map(entry => entry.path);
      expect(traced).toContain('/usr/share/nodejs/cjs-module-lexer/lexer.js');

      const base = readableBaseDirs(ARCH!);
      const additions = traceAdditions(result.paths, {
        readable: { readDirs: base, readFiles: [], execFiles: [fs.realpathSync(DISTRO_NODE)] },
        protectedPaths: [],
      });
      for (const file of additions.files) expect(file).not.toMatch(/^\/usr\/share\//);
    }, 40_000);
  });
});
