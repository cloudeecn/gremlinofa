// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as engine from '../fsEngine.js';
import type { VfsContext } from '../fsEngine.js';
import { createDiskGrepSource } from '../grepSource.js';
import { runGrep } from '../../../shared/services/vfs/grep/grepEngine';
import type { GrepQuery, GrepScan } from '../../../shared/services/vfs/grep/grepTypes';
import { grepQuery } from '../../../shared/services/vfs/grep/__tests__/_grepQuery';

let tmpDir: string;
let projectRoot: string;
let extraRoot: string;
let outsideDir: string;

/** Plain `fs` writes: the engine's versioned writes clone files, which is slow on CoW filesystems. */
function plant(dir: string, files: Record<string, string | Uint8Array>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

function link(target: string, at: string): void {
  fs.mkdirSync(path.dirname(path.join(projectRoot, at)), { recursive: true });
  fs.symlinkSync(target, path.join(projectRoot, at));
}

function makeCtx(followSymlinks = false): VfsContext {
  const real = fs.realpathSync(projectRoot);
  return { projectRoot: real, allowedRoots: [real, fs.realpathSync(extraRoot)], followSymlinks };
}

function grep(ctx: VfsContext, overrides: Partial<GrepQuery> = {}, root = '/'): Promise<GrepScan> {
  return runGrep(grepQuery(overrides), createDiskGrepSource(ctx, root));
}

const paths = (scan: GrepScan) => scan.files.map(file => file.path);

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grep-source-test-'));
  projectRoot = path.join(tmpDir, 'proj');
  extraRoot = path.join(tmpDir, 'extra');
  outsideDir = path.join(tmpDir, 'outside');
  for (const dir of [projectRoot, extraRoot, outsideDir]) fs.mkdirSync(dir);
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('createDiskGrepSource', () => {
  it('lists what ls lists: no dotfiles, so no version directories', async () => {
    plant(projectRoot, {
      'a.txt': 'needle\n',
      '.env': 'needle=1\n',
      '.a.txt.ver/1': 'old needle\n',
      'src/b.ts': 'needle\n',
      'src/.cache/c.ts': 'needle\n',
    });
    const ctx = makeCtx();
    const source = createDiskGrepSource(ctx, '/');

    await source.stat('/');
    const listed = (await source.list('/')).map(entry => entry.name).sort();
    const ls = (await engine.ls(ctx, '/')).map(entry => entry.name).sort();
    expect(listed).toEqual(ls);
    expect(listed).toEqual(['a.txt', 'src']);
    expect(paths(await grep(ctx, { mode: 'count' }))).toEqual(['/a.txt', '/src/b.ts']);
  });

  it('searches a dotfile named as the path, as view reads it', async () => {
    plant(projectRoot, { '.env': 'needle=1\n' });
    expect(paths(await grep(makeCtx(), { path: '/.env' }))).toEqual(['/.env']);
  });

  it('reports file sizes and mtimes from disk', async () => {
    plant(projectRoot, { 'a.txt': 'needle\n', 'dir/b.txt': 'x' });
    fs.utimesSync(path.join(projectRoot, 'a.txt'), 1_700_000_000, 1_700_000_000);
    const source = createDiskGrepSource(makeCtx(), '/');
    await source.stat('/');

    expect(await source.list('/')).toEqual(
      expect.arrayContaining([
        { name: 'a.txt', type: 'file', mtime: 1_700_000_000_000, size: 7 },
        { name: 'dir', type: 'dir', mtime: 0, size: 0 },
      ])
    );
    expect(await source.stat('/a.txt')).toEqual({
      type: 'file',
      mtime: 1_700_000_000_000,
      size: 7,
    });
    expect(await source.stat('/missing')).toBeNull();
    expect(await source.list('/missing')).toEqual([]);
  });

  it('finds .gitignore, .git and info/exclude that list hides', async () => {
    plant(projectRoot, {
      'alpha/.gitignore': 'dist/\n',
      'alpha/.git/HEAD': 'ref: refs/heads/main\n',
      'alpha/.git/info/exclude': '*.local\n',
      'beta/.git': 'gitdir: ../.git/worktrees/beta\n',
      'plain/.gitignore': '*.tmp\n',
    });
    const source = createDiskGrepSource(makeCtx(), '/');

    expect(await source.readIgnoreInfo('/alpha')).toEqual({
      gitignore: 'dist/\n',
      isRepoRoot: true,
      infoExclude: '*.local\n',
    });
    expect(await source.readIgnoreInfo('/beta')).toEqual({
      gitignore: null,
      isRepoRoot: true,
      infoExclude: null,
    });
    expect(await source.readIgnoreInfo('/plain')).toEqual({
      gitignore: '*.tmp\n',
      isRepoRoot: false,
      infoExclude: null,
    });
    expect(await source.readIgnoreInfo('/missing')).toEqual({
      gitignore: null,
      isRepoRoot: false,
      infoExclude: null,
    });
  });

  it('keeps each repo inside its own ignore rules', async () => {
    plant(projectRoot, {
      '.gitignore': '*.log\nbuild/\n',
      'app.log': 'needle\n',
      'repos/alpha/.git/info/exclude': '*.local\n',
      'repos/alpha/.gitignore': 'dist/\n',
      'repos/alpha/debug.log': 'needle\n',
      'repos/alpha/dist/a.js': 'needle\n',
      'repos/alpha/secret.local': 'needle\n',
      'repos/beta/.git': 'gitdir: x\n',
      'repos/beta/build/keep.txt': 'needle\n',
      'plain/build/out.txt': 'needle\n',
    });
    const scan = await grep(makeCtx(), { mode: 'count' });
    expect(paths(scan)).toEqual(['/repos/alpha/debug.log', '/repos/beta/build/keep.txt']);
    // /app.log, /plain/build, alpha's dist/ and secret.local.
    expect(scan.stats.ignored).toBe(4);
  });

  it('reads valid UTF-8 as text, anything else (or a vanished file) as null', async () => {
    plant(projectRoot, {
      'a.txt': 'héllo\r\n',
      'bin.dat': new Uint8Array([0x6e, 0x65, 0xff, 0xfe]),
    });
    const source = createDiskGrepSource(makeCtx(), '/');
    await source.stat('/');
    await source.list('/');
    expect(await source.readTexts(['/a.txt', '/bin.dat', '/gone.txt'])).toEqual([
      'héllo\r\n',
      null,
      null,
    ]);
  });

  it.skipIf(process.platform === 'win32')(
    'leaves out FIFOs, which would block a read',
    async () => {
      plant(projectRoot, { 'a.txt': 'needle\n' });
      execFileSync('mkfifo', [path.join(projectRoot, 'pipe')]);
      const source = createDiskGrepSource(makeCtx(), '/');
      await source.stat('/');
      expect((await source.list('/')).map(entry => entry.name)).toEqual(['a.txt']);
      // Named as the search path, it is refused as `view` refuses it.
      await expect(source.stat('/pipe')).rejects.toMatchObject({ code: 'NOT_A_FILE' });
    }
  );

  describe('rooted at a directory', () => {
    beforeEach(() => {
      plant(projectRoot, {
        '.gitignore': 'tmp/\n',
        'secret.txt': 'needle outside\n',
        'minions/coder/src/a.ts': 'const needle = 1;\n',
        'minions/coder/tmp/t.txt': 'needle\n',
      });
    });

    it('takes and returns paths relative to the root', async () => {
      const scan = await grep(makeCtx(), { mode: 'content' }, '/minions/coder');
      expect(scan.files).toEqual([
        expect.objectContaining({
          path: '/src/a.ts',
          lines: [{ n: 1, text: 'const needle = 1;', match: true }],
        }),
        // The project's .gitignore sits above the root, so tmp/ is searched.
        expect.objectContaining({ path: '/tmp/t.txt' }),
      ]);
      expect(paths(await grep(makeCtx(), { path: '/src' }, '/minions/coder/'))).toEqual([
        '/src/a.ts',
      ]);
    });

    it('keeps .. inside the root', async () => {
      const source = createDiskGrepSource(makeCtx(), '/minions/coder');
      expect(await source.stat('/../../secret.txt')).toBeNull();
      expect(await source.stat('/../src/a.ts')).toMatchObject({ type: 'file' });
    });

    it('reports a missing root as a missing path', async () => {
      await expect(grep(makeCtx(), {}, '/minions/nobody')).rejects.toMatchObject({
        code: 'PATH_NOT_FOUND',
      });
    });
  });
});

describe('createDiskGrepSource symlinks, follow off', () => {
  beforeEach(() => {
    plant(projectRoot, { 'real/a.txt': 'needle\n', 'repo/x.log': 'needle\n' });
    plant(outsideDir, { 'secret.txt': 'needle\n', ignore: '*.log\n', gitdir: '' });
    link(path.join(projectRoot, 'real'), 'dirlink');
    link(path.join(outsideDir, 'secret.txt'), 'filelink.txt');
  });

  it('hides symlinked files and directories', async () => {
    const source = createDiskGrepSource(makeCtx(), '/');
    await source.stat('/');
    expect((await source.list('/')).map(entry => entry.name).sort()).toEqual(['real', 'repo']);
    expect(paths(await grep(makeCtx(), { mode: 'count' }))).toEqual(['/real/a.txt', '/repo/x.log']);
  });

  it('never reads a symlinked .gitignore or counts a symlinked .git', async () => {
    link(path.join(outsideDir, 'ignore'), 'repo/.gitignore');
    link(path.join(outsideDir, 'gitdir'), 'repo/.git');
    const source = createDiskGrepSource(makeCtx(), '/');
    expect(await source.readIgnoreInfo('/repo')).toEqual({
      gitignore: null,
      isRepoRoot: false,
      infoExclude: null,
    });
    expect(paths(await grep(makeCtx(), { path: '/repo' }))).toEqual(['/repo/x.log']);
  });

  it('refuses a start path through a symlink, as view does', async () => {
    await expect(grep(makeCtx(), { path: '/dirlink' })).rejects.toMatchObject({
      name: 'FsError',
      status: 403,
    });
    await expect(grep(makeCtx(), { path: '/filelink.txt' })).rejects.toMatchObject({
      status: 403,
    });
  });
});

describe('createDiskGrepSource symlinks, follow on', () => {
  it('follows links inside the allowed roots and hides the rest', async () => {
    plant(projectRoot, { 'a.txt': 'needle\n' });
    plant(extraRoot, { 'shared.txt': 'needle shared\n', 'lib/b.ts': 'needle\n' });
    plant(outsideDir, { 'secret.txt': 'needle\n' });
    link(path.join(extraRoot, 'shared.txt'), 'shared.txt');
    link(path.join(extraRoot, 'lib'), 'lib');
    link(path.join(outsideDir, 'secret.txt'), 'secret.txt');
    link(path.join(projectRoot, 'nowhere'), 'broken');

    const scan = await grep(makeCtx(true), { mode: 'content' });
    expect(paths(scan)).toEqual(['/a.txt', '/lib/b.ts', '/shared.txt']);
    expect(scan.files[2].lines).toEqual([{ n: 1, text: 'needle shared', match: true }]);
  });

  it('stops at a link back up to a directory the walk came through', async () => {
    plant(projectRoot, { 'a/x.txt': 'needle\n' });
    link(path.join(projectRoot, 'a'), 'a/loop');
    link(projectRoot, 'a/top');

    const scan = await grep(makeCtx(true));
    expect(paths(scan)).toEqual(['/a/x.txt']);
    expect(scan.stats.stopped).toBeUndefined();
  });

  it('lists a directory under each path that reaches it', async () => {
    plant(projectRoot, { 'z/real/f.ts': 'needle\n' });
    // Sorts before its target, so the walk meets the link first.
    link(path.join(projectRoot, 'z/real'), 'a-link');
    const ctx = makeCtx(true);

    expect(paths(await grep(ctx, { mode: 'count' }))).toEqual(['/a-link/f.ts', '/z/real/f.ts']);
    expect(paths(await grep(ctx, { globs: ['z/**'] }))).toEqual(['/z/real/f.ts']);

    plant(projectRoot, { '.gitignore': 'a-link/*.ts\n' });
    const scan = await grep(ctx, { mode: 'count' });
    expect(paths(scan)).toEqual(['/z/real/f.ts']);
    expect(scan.stats.ignored).toBe(1);
  });

  it('reads a symlinked .gitignore or .git only inside the allowed roots', async () => {
    plant(projectRoot, { 'repo/x.log': 'needle\n', 'repo/y.tmp': 'needle\n' });
    plant(extraRoot, { ignore: '*.log\n', 'git/info/exclude': '*.tmp\n' });
    plant(outsideDir, { ignore: '*.tmp\n' });
    link(path.join(extraRoot, 'ignore'), 'repo/.gitignore');
    link(path.join(extraRoot, 'git'), 'repo/.git');

    const source = createDiskGrepSource(makeCtx(true), '/');
    expect(await source.readIgnoreInfo('/repo')).toEqual({
      gitignore: '*.log\n',
      isRepoRoot: true,
      infoExclude: '*.tmp\n',
    });

    fs.unlinkSync(path.join(projectRoot, 'repo/.gitignore'));
    link(path.join(outsideDir, 'ignore'), 'repo/.gitignore');
    expect((await createDiskGrepSource(makeCtx(true), '/').readIgnoreInfo('/repo')).gitignore).toBe(
      null
    );
  });
});
