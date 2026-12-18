import { describe, expect, it, vi } from 'vitest';
import { VfsError } from '../../vfsService';
import {
  GREP_MAX_CALL_STEPS,
  GREP_MAX_LINE_CHARS,
  runGrep,
  validateGrepQuery,
  windowLine,
} from '../grepEngine';
import type { GrepLimits } from '../grepEngine';
import type { GrepQuery, GrepScan } from '../grepTypes';
import { createMemorySource } from './_memorySource';
import type { MemoryFile } from './_memorySource';
import { grepQuery } from './_grepQuery';

function grep(
  tree: Record<string, string | MemoryFile>,
  overrides: Partial<GrepQuery> = {},
  limits?: GrepLimits
): Promise<GrepScan> {
  return runGrep(grepQuery(overrides), createMemorySource(tree), undefined, limits);
}

const paths = (scan: GrepScan) => scan.files.map(file => file.path);

/** `path:n:text` for match lines, `path-n-text` for context. */
const printed = (scan: GrepScan) =>
  scan.files.flatMap(file =>
    (file.lines ?? []).map(
      line => `${file.path}${line.match ? ':' : '-'}${line.n}${line.match ? ':' : '-'}${line.text}`
    )
  );

const LIMITS: GrepLimits = {
  maxFiles: 20_000,
  maxFileSize: 10 * 1024 * 1024,
  deadlineMs: 30_000,
  maxOutputChars: 60_000,
  maxCallSteps: GREP_MAX_CALL_STEPS,
};

describe('runGrep: query errors', () => {
  it('rejects invalid RE2 syntax with a reminder of what RE2 lacks', async () => {
    const error = await grep({ '/a.txt': 'x' }, { pattern: '(?=needle)' }).catch(e => e);
    expect(error).toBeInstanceOf(VfsError);
    expect(error.code).toBe('INVALID_QUERY');
    expect(error.message).toContain('Invalid regex');
    expect(error.message).toContain('RE2 syntax: no lookaround or backreferences');
  });

  it('rejects backreferences', async () => {
    await expect(grep({ '/a.txt': 'x' }, { pattern: '(a)\\1' })).rejects.toMatchObject({
      code: 'INVALID_QUERY',
    });
  });

  it('rejects a pattern over 1,000 chars', async () => {
    const error = await grep({ '/a.txt': 'x' }, { pattern: 'a'.repeat(1001) }).catch(e => e);
    expect(error.code).toBe('INVALID_QUERY');
    expect(error.message).toContain('1,001 chars');
    expect(error.message).toContain('1,000');
  });

  it('rejects a pattern that compiles to too many instructions', async () => {
    const error = await grep({ '/a.txt': 'x' }, { pattern: '\\w.{999}.{999}.{999}$' }).catch(
      e => e
    );
    expect(error).toBeInstanceOf(VfsError);
    expect(error.code).toBe('INVALID_QUERY');
    expect(error.message).toMatch(/^Pattern too complex: it compiles to 3,\d{3} RE2 instructions/);
  });

  it('accepts a 1,000-char literal and a {0,1000} repeat', async () => {
    const literal = 'n'.repeat(1_000);
    const tree = { '/a.txt': `${literal}\n`, '/b.txt': '"quoted"\n' };
    expect(paths(await grep(tree, { pattern: literal, ignoreCase: true }))).toEqual(['/a.txt']);
    expect(paths(await grep(tree, { pattern: '"[^"]{0,1000}"' }))).toEqual(['/b.txt']);
  });

  it('accepts a pattern of exactly 1,000 chars', async () => {
    const scan = await grep({ '/a.txt': 'a'.repeat(1000) }, { pattern: 'a'.repeat(1000) });
    expect(paths(scan)).toEqual(['/a.txt']);
  });

  it('rejects an unknown type and lists the known ones', async () => {
    const error = await grep({ '/a.txt': 'x' }, { type: 'cobol' }).catch(e => e);
    expect(error.code).toBe('INVALID_QUERY');
    expect(error.message).toContain('Unknown type "cobol"');
    expect(error.message).toContain('ts, txt, yaml');
  });

  it('throws PATH_NOT_FOUND for a missing start path', async () => {
    await expect(grep({ '/a.txt': 'x' }, { path: '/nope' })).rejects.toMatchObject({
      code: 'PATH_NOT_FOUND',
      message: 'Path not found: /nope',
    });
  });

  it('validates wire queries field by field', () => {
    expect(validateGrepQuery(grepQuery())).toBeNull();
    expect(validateGrepQuery(null)).toBe('query must be an object');
    expect(validateGrepQuery({ ...grepQuery(), pattern: '' })).toMatch(/pattern/);
    expect(validateGrepQuery({ ...grepQuery(), mode: 'lines' })).toMatch(/mode must be/);
    expect(validateGrepQuery({ ...grepQuery(), headLimit: -1 })).toMatch(/headLimit/);
    expect(validateGrepQuery({ ...grepQuery(), before: 1.5 })).toMatch(/before/);
    expect(validateGrepQuery({ ...grepQuery(), globs: [1] })).toMatch(/globs/);
    expect(validateGrepQuery({ ...grepQuery(), multiline: 'yes' })).toMatch(/multiline/);
    expect(validateGrepQuery({ ...grepQuery(), type: 'constructor' })).toMatch(/Unknown type/);
    expect(
      validateGrepQuery({ ...grepQuery(), globs: Array.from({ length: 257 }, () => '*.ts') })
    ).toMatch(/too many globs/);
  });
});

describe('runGrep: output modes', () => {
  const tree = {
    '/old.txt': { content: 'needle\nhay\nneedle again', mtime: 100 },
    '/new.txt': { content: 'hay\nneedle', mtime: 300 },
    '/b-tie.txt': { content: 'needle', mtime: 200 },
    '/a-tie.txt': { content: 'needle', mtime: 200 },
    '/none.txt': { content: 'hay only', mtime: 999 },
  };

  it('files_with_matches lists newest first, ties by path', async () => {
    const scan = await grep(tree);
    expect(paths(scan)).toEqual(['/new.txt', '/a-tie.txt', '/b-tie.txt', '/old.txt']);
    expect(scan.matchedFiles).toBe(4);
    expect(scan.more).toBe(false);
    expect(scan.stats.searched).toBe(5);
  });

  it('count counts matching lines per file, in path order', async () => {
    const scan = await grep(tree, { mode: 'count' });
    expect(scan.files.map(file => `${file.path}:${file.count}`)).toEqual([
      '/a-tie.txt:1',
      '/b-tie.txt:1',
      '/new.txt:1',
      '/old.txt:2',
    ]);
    expect(scan.matchCount).toBe(5);
    expect(scan.files[0].lines).toBeUndefined();
  });

  it('counts a line once however many matches it holds', async () => {
    const scan = await grep({ '/a.txt': 'needle needle needle\nneedle' }, { mode: 'count' });
    expect(scan.files[0].count).toBe(2);
  });

  it('content prints match lines in path order', async () => {
    const scan = await grep(tree, { mode: 'content' });
    expect(printed(scan)).toEqual([
      '/a-tie.txt:1:needle',
      '/b-tie.txt:1:needle',
      '/new.txt:2:needle',
      '/old.txt:1:needle',
      '/old.txt:3:needle again',
    ]);
  });

  it('honours ignoreCase', async () => {
    const scan = await grep({ '/a.txt': 'NEEDLE' }, { ignoreCase: true });
    expect(paths(scan)).toEqual(['/a.txt']);
    expect(paths(await grep({ '/a.txt': 'NEEDLE' }))).toEqual([]);
  });

  it('reports no matches without throwing', async () => {
    const scan = await grep({ '/a.txt': 'hay' });
    expect(scan.files).toEqual([]);
    expect(scan.matchedFiles).toBe(0);
    expect(scan.stats.searched).toBe(1);
  });
});

describe('runGrep: context', () => {
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
  lines[4] = 'needle five';
  lines[6] = 'needle seven';
  lines[15] = 'needle sixteen';
  const tree = { '/a.txt': lines.join('\n') };

  it('merges overlapping windows and keeps separate groups apart', async () => {
    const scan = await grep(tree, { mode: 'content', before: 1, after: 1 });
    expect(scan.files[0].lines!.map(line => `${line.n}${line.match ? ':' : '-'}`)).toEqual([
      '4-',
      '5:',
      '6-',
      '7:',
      '8-',
      '15-',
      '16:',
      '17-',
    ]);
    expect(scan.files[0].count).toBe(3);
  });

  it('clips context at the file edges', async () => {
    const scan = await grep({ '/a.txt': 'needle\nb\nc' }, { mode: 'content', before: 5, after: 1 });
    expect(printed(scan)).toEqual(['/a.txt:1:needle', '/a.txt-2-b']);
  });

  it('ignores context outside content mode', async () => {
    const scan = await grep(tree, { mode: 'count', before: 3, after: 3 });
    expect(scan.files[0].lines).toBeUndefined();
  });
});

describe('runGrep: line handling', () => {
  it('treats CRLF like LF and strips the CR', async () => {
    const scan = await grep(
      { '/a.txt': 'one\r\nneedle$\r\nthree\r\n' },
      { mode: 'content', pattern: 'needle\\$$' }
    );
    expect(printed(scan)).toEqual(['/a.txt:2:needle$']);
  });

  it('never matches across a line break in line mode', async () => {
    expect(paths(await grep({ '/a.txt': 'nee\ndle' }, { pattern: 'nee\\s*dle' }))).toEqual([]);
  });

  it('does not count the empty string after a trailing newline as a line', async () => {
    const scan = await grep({ '/a.txt': 'a\n\nb\n' }, { pattern: '^$', mode: 'content' });
    expect(printed(scan)).toEqual(['/a.txt:2:']);
  });

  it('keeps \\A and \\z anchored per line (no whole-file prefilter)', async () => {
    const scan = await grep(
      { '/a.txt': 'bar\nneedle\nx' },
      { pattern: '\\Aneedle\\z', mode: 'content' }
    );
    expect(printed(scan)).toEqual(['/a.txt:2:needle']);
  });

  it('anchors ^ and $ per line', async () => {
    const scan = await grep(
      { '/a.txt': 'x needle\nneedle\nneedle x' },
      { pattern: '^needle$', mode: 'count' }
    );
    expect(scan.files[0].count).toBe(1);
  });

  it('finishes (a+)+$ against a 100k-char line quickly', async () => {
    const started = Date.now();
    // The second line passes the whole-file prefilter, so the long line is tested alone too.
    const scan = await grep(
      { '/a.txt': `${'a'.repeat(100_000)}b\naa` },
      { pattern: '(a+)+$', mode: 'content' }
    );
    expect(printed(scan)).toEqual(['/a.txt:2:aa']);
    const multiline = await grep(
      { '/a.txt': `${'a'.repeat(100_000)}b` },
      { pattern: '(a+)+$', multiline: true, mode: 'count' }
    );
    expect(multiline.files).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('runGrep: bounded regex calls', () => {
  const lines = Array.from({ length: 40 }, (_, i) => (i % 13 === 5 ? `needle ${i}` : `hay ${i}`));
  const tree = { '/a.txt': `${lines.join('\n')}\n`, '/b.txt': 'hay\nneedle\n' };

  it('matches in batches of lines with the same results as one call', async () => {
    // `needle` compiles to 8 instructions: 160 steps is a 20-char batch, about two lines.
    const small = { ...LIMITS, maxCallSteps: 160 };
    for (const mode of ['content', 'count', 'files_with_matches'] as const) {
      const query = { mode, before: mode === 'content' ? 1 : 0 };
      expect(await grep(tree, query, small)).toEqual(await grep(tree, query, LIMITS));
    }
    expect(printed(await grep(tree, { mode: 'content' }, small))).toEqual([
      '/a.txt:6:needle 5',
      '/a.txt:19:needle 18',
      '/a.txt:32:needle 31',
      '/b.txt:2:needle',
    ]);
  });

  it('skips and counts a file with a line longer than one call may take', async () => {
    const tree = {
      '/long.txt': `short\n${'x'.repeat(30)}needle\n`,
      '/ok.txt': 'needle\n',
    };
    const scan = await grep(tree, { mode: 'count' }, { ...LIMITS, maxCallSteps: 160 });
    expect(paths(scan)).toEqual(['/ok.txt']);
    expect(scan.stats).toMatchObject({ searched: 1, skippedLongLines: 1 });
  });

  it('skips and counts a multiline file longer than one call may take', async () => {
    const tree = { '/a.txt': 'hay\n'.repeat(10) + 'needle\n', '/b.txt': 'needle\n' };
    const scan = await grep(tree, { multiline: true }, { ...LIMITS, maxCallSteps: 160 });
    expect(paths(scan)).toEqual(['/b.txt']);
    expect(scan.stats.skippedLongLines).toBe(1);
  });

  it('checks the deadline between batches inside one file', async () => {
    const text = 'hay\n'.repeat(1_000);
    let clock = 0;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock++);
    try {
      const scan = await grep(
        { '/a.txt': text },
        { mode: 'count' },
        {
          ...LIMITS,
          maxCallSteps: 160,
          deadlineMs: 100,
        }
      );
      expect(scan.stats.stopped).toBe('deadline');
      // Stopped inside the file, before it finished.
      expect(scan.stats.searched).toBe(0);
    } finally {
      now.mockRestore();
    }
  });

  it('returns promptly for a costly pattern on a long minified line', async () => {
    const line = 'var a=1;'.repeat(25_000);
    const started = Date.now();
    const scan = await grep({ '/bundle.min.js': line }, { pattern: '\\w.{999}.{999}$' });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(scan.stats.skippedLongLines).toBe(1);
  });
});

describe('runGrep: multiline', () => {
  it('prints every line a match covers as a match line', async () => {
    const scan = await grep(
      { '/a.ts': 'before\nfunction f(\n  a,\n) {}\nafter' },
      { multiline: true, pattern: 'function f\\(.*?\\)', mode: 'content', after: 1 }
    );
    expect(printed(scan)).toEqual([
      '/a.ts:2:function f(',
      '/a.ts:3:  a,',
      '/a.ts:4:) {}',
      '/a.ts-5-after',
    ]);
  });

  it('counts matches, not lines', async () => {
    const scan = await grep(
      { '/a.txt': 'needle needle\nneedle' },
      { multiline: true, mode: 'count' }
    );
    expect(scan.files[0].count).toBe(3);
  });

  it('lets . match a newline', async () => {
    const scan = await grep({ '/a.txt': 'nee\ndle' }, { multiline: true, pattern: 'nee.dle' });
    expect(paths(scan)).toEqual(['/a.txt']);
  });
});

describe('runGrep: long lines', () => {
  it('windows a long match line around its first match', async () => {
    const line = `${'x'.repeat(2000)}needle${'y'.repeat(3000)}`;
    const scan = await grep({ '/a.txt': line }, { mode: 'content' });
    const text = scan.files[0].lines![0].text;
    expect(text).toMatch(/^\[…\d+ chars\]x+needley+\[…\d+ chars\]$/);
    const [, head, body, tail] = text.match(/^\[…(\d+) chars\](.*)\[…(\d+) chars\]$/)!;
    expect(body.length).toBe(GREP_MAX_LINE_CHARS);
    expect(Number(head) + body.length + Number(tail)).toBe(line.length);
    expect(body.indexOf('needle')).toBe(247);
  });

  it('cuts a long context line to its first 500 chars', async () => {
    const scan = await grep(
      { '/a.txt': `needle\n${'z'.repeat(800)}` },
      { mode: 'content', after: 1 }
    );
    expect(scan.files[0].lines![1].text).toBe(`${'z'.repeat(500)}[…300 chars]`);
  });

  it('windows a multiline match on its own line', async () => {
    const scan = await grep(
      { '/a.txt': `${'x'.repeat(1000)}nee\ndle` },
      { multiline: true, pattern: 'nee\\ndle', mode: 'content' }
    );
    const first = scan.files[0].lines![0].text;
    expect(first.startsWith('[…')).toBe(true);
    expect(first.endsWith('nee')).toBe(true);
    expect(scan.files[0].lines![1].text).toBe('dle');
  });

  it('windowLine keeps short lines and clamps at both ends', () => {
    expect(windowLine('short', 0, 5, 10)).toBe('short');
    expect(windowLine('abcdefghij', 0, 1, 4)).toBe('abcd[…6 chars]');
    expect(windowLine('abcdefghij', 9, 10, 4)).toBe('[…6 chars]ghij');
    expect(windowLine('abcdefghij', 4, 6, 4)).toBe('[…3 chars]defg[…3 chars]');
  });

  it('windowLine does not split a surrogate pair at either end', () => {
    // The emoji takes code units 5 and 6.
    const line = `${'a'.repeat(5)}😀${'b'.repeat(10)}`;
    expect(windowLine(line, 8, 9, 6)).toBe('[…5 chars]😀bbbbb[…5 chars]');
    expect(windowLine(line, 2, 3, 6)).toBe('aaaaa😀[…10 chars]');
  });
});

describe('runGrep: walk order and filters', () => {
  it('orders names by code unit, not locale', async () => {
    const scan = await grep(
      {
        '/b.txt': 'needle',
        '/B.txt': 'needle',
        '/a/z.txt': 'needle',
        '/a.txt': 'needle',
        '/é.txt': 'needle',
      },
      { mode: 'count' }
    );
    expect(paths(scan)).toEqual(['/B.txt', '/a/z.txt', '/a.txt', '/b.txt', '/é.txt']);
  });

  it('skips .git directories and .git files', async () => {
    const scan = await grep(
      { '/repo/.git/config': 'needle', '/sub/.git': 'needle', '/repo/a.txt': 'needle' },
      { mode: 'count' }
    );
    expect(paths(scan)).toEqual(['/repo/a.txt']);
  });

  it('filters by whitelist and exclusion globs', async () => {
    const tree = {
      '/src/a.ts': 'needle',
      '/src/a.test.ts': 'needle',
      '/src/b.md': 'needle',
      '/lib/c.ts': 'needle',
    };
    const scan = await grep(tree, { mode: 'count', globs: ['*.ts', '!*.test.ts'] });
    expect(paths(scan)).toEqual(['/lib/c.ts', '/src/a.ts']);
  });

  it('matches slash globs against the path from /, whatever the start path', async () => {
    const tree = { '/src/x/a.ts': 'needle', '/other/src/b.ts': 'needle' };
    const scan = await grep(tree, { mode: 'count', globs: ['src/**/*.ts'] });
    expect(paths(scan)).toEqual(['/src/x/a.ts']);
    const fromSrc = await grep(tree, { mode: 'count', path: '/src', globs: ['src/**/*.ts'] });
    expect(paths(fromSrc)).toEqual(['/src/x/a.ts']);
  });

  it('prunes directories an exclusion glob matches without listing them', async () => {
    const source = createMemorySource({
      '/node_modules/pkg/index.js': 'needle',
      '/src/a.js': 'needle',
    });
    const scan = await runGrep(grepQuery({ mode: 'count', globs: ['!node_modules'] }), source);
    expect(paths(scan)).toEqual(['/src/a.js']);
    expect(source.listed).not.toContain('/node_modules');
    expect(scan.stats.ignored).toBe(0);
  });

  it('filters by type on the basename', async () => {
    const tree = {
      '/a.ts': 'needle',
      '/b.tsx': 'needle',
      '/c.js': 'needle',
      '/d.ts/e.md': 'needle',
    };
    const scan = await grep(tree, { mode: 'count', type: 'ts' });
    expect(paths(scan)).toEqual(['/a.ts', '/b.tsx']);
  });

  it('searches an explicit file whatever the globs, type and .gitignore say', async () => {
    const tree = { '/.gitignore': '*.log', '/x.log': 'needle' };
    const scan = await grep(tree, { path: '/x.log', globs: ['*.ts'], type: 'ts' });
    expect(paths(scan)).toEqual(['/x.log']);
  });
});

describe('runGrep: .gitignore', () => {
  it('applies nested .gitignore files, negation and dir-only rules', async () => {
    const tree = {
      '/.gitignore': '*.log\nbuild/\n',
      '/keep.log': 'needle',
      '/app.log': 'needle',
      '/build/out.txt': 'needle',
      '/build.txt': 'needle',
      '/pkg/.gitignore': '!keep.log\ngen/\n',
      '/pkg/keep.log': 'needle',
      '/pkg/other.log': 'needle',
      '/pkg/gen/x.txt': 'needle',
      '/pkg/src.txt': 'needle',
      '/docs/build': 'needle in a file named build',
    };
    const scan = await grep(tree, { mode: 'count' });
    expect(paths(scan)).toEqual(['/build.txt', '/docs/build', '/pkg/keep.log', '/pkg/src.txt']);
    // app.log, keep.log, build/, pkg/gen/, pkg/other.log
    expect(scan.stats.ignored).toBe(5);
  });

  it('searches everything with respectGitignore off', async () => {
    const tree = { '/.gitignore': '*.log\n', '/a.log': 'needle', '/b.txt': 'needle' };
    const scan = await grep(tree, { mode: 'count', respectGitignore: false });
    expect(paths(scan)).toEqual(['/a.log', '/b.txt']);
    expect(scan.stats.ignored).toBe(0);
  });

  it('never reads .gitignore files with respectGitignore off', async () => {
    const source = createMemorySource({ '/.gitignore': '*', '/a.txt': 'needle' });
    let asked = 0;
    const readIgnoreInfo = source.readIgnoreInfo.bind(source);
    source.readIgnoreInfo = dir => {
      asked++;
      return readIgnoreInfo(dir);
    };
    await runGrep(grepQuery({ respectGitignore: false }), source);
    expect(asked).toBe(0);
  });

  it('prunes ignored directories without listing them', async () => {
    const source = createMemorySource({
      '/.gitignore': 'node_modules/\n',
      '/node_modules/x/index.js': 'needle',
      '/a.js': 'needle',
    });
    const scan = await runGrep(grepQuery({ mode: 'count' }), source);
    expect(paths(scan)).toEqual(['/a.js']);
    expect(source.listed).toEqual(['/']);
    expect(scan.stats.ignored).toBe(1);
  });

  it('cannot re-include a file under an ignored directory', async () => {
    const tree = { '/.gitignore': 'build/\n!build/keep.txt\n', '/build/keep.txt': 'needle' };
    expect(paths(await grep(tree))).toEqual([]);
  });

  it('loads .gitignore files of the ancestors of the start path', async () => {
    const tree = {
      '/.gitignore': '*.log\n',
      '/src/.gitignore': 'secret/\n',
      '/src/deep/a.log': 'needle',
      '/src/deep/secret/b.txt': 'needle',
      '/src/deep/c.txt': 'needle',
    };
    const scan = await grep(tree, { mode: 'count', path: '/src/deep' });
    expect(paths(scan)).toEqual(['/src/deep/c.txt']);
  });

  it('searches an explicit start path inside an ignored directory', async () => {
    const tree = {
      '/.gitignore': 'build/\n',
      '/build/a.txt': 'needle',
      '/build/sub/b.txt': 'needle',
      '/other.txt': 'needle',
    };
    const scan = await grep(tree, { mode: 'count', path: '/build' });
    expect(paths(scan)).toEqual(['/build/a.txt', '/build/sub/b.txt']);
  });

  it('lets a deeper .gitignore re-include a directory a shallower one ignores', async () => {
    const tree = {
      '/.gitignore': 'out/\n',
      '/pkg/.gitignore': '!out/\n',
      '/pkg/out/a.txt': 'needle',
      '/out/b.txt': 'needle',
    };
    expect(paths(await grep(tree, { mode: 'count' }))).toEqual(['/pkg/out/a.txt']);
  });

  it('re-includes under dir/* and dir/** rules, as git does', async () => {
    const tree = {
      '/.gitignore': '/vendor/*\n!/vendor/mylib/\nlogs/**\n!logs/keep.txt\n',
      '/vendor/mylib/a.js': 'needle',
      '/vendor/other/b.js': 'needle',
      '/logs/keep.txt': 'needle',
      '/logs/drop.txt': 'needle',
    };
    const scan = await grep(tree, { mode: 'count' });
    expect(paths(scan)).toEqual(['/logs/keep.txt', '/vendor/mylib/a.js']);
    // vendor/other/, logs/drop.txt
    expect(scan.stats.ignored).toBe(2);
  });

  it('keeps applying the other root rules inside a re-included directory', async () => {
    const tree = {
      '/.gitignore': 'build/\n*.log\n',
      '/pkg/.gitignore': '!build/\n',
      '/pkg/build/x.log': 'needle',
      '/pkg/build/x.txt': 'needle',
    };
    expect(paths(await grep(tree, { mode: 'count' }))).toEqual(['/pkg/build/x.txt']);
  });

  it('keeps applying the other rules below a start path inside an ignored directory', async () => {
    const tree = {
      '/.gitignore': 'vendor/\n*.min.js\ndist/\n',
      '/vendor/lib/a.js': 'needle',
      '/vendor/lib/a.min.js': 'needle',
      '/vendor/lib/dist/b.js': 'needle',
    };
    const scan = await grep(tree, { mode: 'count', path: '/vendor/lib' });
    expect(paths(scan)).toEqual(['/vendor/lib/a.js']);
  });

  it('resets the rules at a repo boundary and loads its info/exclude', async () => {
    const tree = {
      '/.gitignore': '*.txt\n',
      '/top.txt': 'needle',
      '/repo1/.git/HEAD': 'ref',
      '/repo1/.git/info/exclude': 'local.md\n',
      '/repo1/.gitignore': 'dist/\n',
      '/repo1/a.txt': 'needle',
      '/repo1/local.md': 'needle',
      '/repo1/dist/out.js': 'needle',
      '/repo1/src/b.md': 'needle',
      '/repo2/.git': 'gitdir: ../.git/worktrees/repo2',
      '/repo2/c.txt': 'needle',
      '/repo2/dist/out.js': 'needle',
    };
    const scan = await grep(tree, { mode: 'count' });
    expect(paths(scan)).toEqual([
      '/repo1/a.txt',
      '/repo1/src/b.md',
      '/repo2/c.txt',
      '/repo2/dist/out.js',
    ]);
  });

  it('gives the repo root .gitignore precedence over info/exclude', async () => {
    const tree = {
      '/.git/HEAD': 'ref',
      '/.git/info/exclude': '*.md\n',
      '/.gitignore': '!keep.md\n',
      '/keep.md': 'needle',
      '/drop.md': 'needle',
    };
    expect(paths(await grep(tree, { mode: 'count' }))).toEqual(['/keep.md']);
  });

  it('resets at a repo root that is an ancestor of the start path', async () => {
    const tree = {
      '/.gitignore': 'src/\n*.txt\n',
      '/repo/.git/HEAD': 'ref',
      '/repo/src/a.txt': 'needle',
    };
    expect(paths(await grep(tree, { path: '/repo/src' }))).toEqual(['/repo/src/a.txt']);
  });

  it('reads .gitignore files where list hides dotfiles', async () => {
    const source = createMemorySource(
      { '/.gitignore': '*.log\n', '/a.log': 'needle', '/b.txt': 'needle' },
      { hideDotfiles: true }
    );
    const scan = await runGrep(grepQuery({ mode: 'count' }), source);
    expect(paths(scan)).toEqual(['/b.txt']);
  });

  it('does not count paths the globs already left out as ignored', async () => {
    const tree = { '/.gitignore': '*.log\n', '/a.log': 'needle', '/b.ts': 'needle' };
    const scan = await grep(tree, { globs: ['*.ts'] });
    expect(scan.stats.ignored).toBe(0);
  });
});

describe('runGrep: paging', () => {
  const tree: Record<string, MemoryFile> = {};
  for (let i = 0; i < 6; i++) {
    tree[`/f${i}.txt`] = { content: 'needle\nneedle', mtime: i };
  }

  it('pages files_with_matches after sorting', async () => {
    const scan = await grep(tree, { offset: 2, headLimit: 2 });
    expect(paths(scan)).toEqual(['/f3.txt', '/f2.txt']);
    expect(scan.more).toBe(true);
    expect(scan.matchedFiles).toBe(6);
    const last = await grep(tree, { offset: 4, headLimit: 2 });
    expect(paths(last)).toEqual(['/f1.txt', '/f0.txt']);
    expect(last.more).toBe(false);
  });

  it('pages count rows and keeps the totals of the whole scan', async () => {
    const scan = await grep(tree, { mode: 'count', offset: 1, headLimit: 2 });
    expect(paths(scan)).toEqual(['/f1.txt', '/f2.txt']);
    expect(scan.matchCount).toBe(12);
    expect(scan.more).toBe(true);
  });

  it('returns an empty page past the end', async () => {
    const scan = await grep(tree, { mode: 'count', offset: 50, headLimit: 2 });
    expect(scan.files).toEqual([]);
    expect(scan.more).toBe(false);
  });

  it('pages content by printed line and stops reading once the page is full', async () => {
    const source = createMemorySource(tree);
    const scan = await runGrep(grepQuery({ mode: 'content', offset: 3, headLimit: 2 }), source);
    expect(printed(scan)).toEqual(['/f1.txt:2:needle', '/f2.txt:1:needle']);
    expect(scan.more).toBe(true);
    // f2's second line proves more exist, so f3..f5 are never counted.
    expect(scan.matchedFiles).toBe(3);
  });

  it('stops reading files once the content page is full', async () => {
    const big: Record<string, string> = {};
    for (let i = 0; i < 100; i++) big[`/f${String(i).padStart(3, '0')}.txt`] = 'needle';
    const source = createMemorySource(big);
    const scan = await runGrep(grepQuery({ mode: 'content', headLimit: 3 }), source);
    expect(scan.more).toBe(true);
    expect(source.reads.flat().length).toBeLessThanOrEqual(32);
    expect(scan.stats.searched).toBe(4);
  });

  it('reports no more when the content page ends exactly at the last line', async () => {
    const scan = await grep({ '/a.txt': 'needle\nneedle' }, { mode: 'content', headLimit: 2 });
    expect(scan.more).toBe(false);
  });

  it('counts context lines as entries', async () => {
    const scan = await grep(
      { '/a.txt': 'a\nneedle\nb' },
      { mode: 'content', before: 1, after: 1, headLimit: 2 }
    );
    expect(printed(scan)).toEqual(['/a.txt-1-a', '/a.txt:2:needle']);
    expect(scan.more).toBe(true);
  });

  it('caps the page by output size even without an entry cap', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 50; i++)
      files[`/f${String(i).padStart(2, '0')}.txt`] = `needle ${'x'.repeat(80)}`;
    const scan = await grep(files, { mode: 'content' }, { ...LIMITS, maxOutputChars: 500 });
    expect(scan.files.length).toBeGreaterThan(0);
    expect(scan.files.length).toBeLessThan(10);
    expect(scan.more).toBe(true);

    const listing = await grep(files, { mode: 'count' }, { ...LIMITS, maxOutputChars: 100 });
    expect(listing.files.length).toBeLessThan(10);
    expect(listing.more).toBe(true);
  });
});

describe('runGrep: skips and limits', () => {
  it('counts an oversized binary file as oversized, like sources that cannot tell it is binary', async () => {
    const tree = { '/big.png': { content: '', binary: true, size: 11 * 1024 * 1024 } };
    const scan = await grep(tree);
    expect(scan.stats).toMatchObject({ skippedBinary: 0, skippedLarge: 1 });
  });

  it('applies the size limit to UTF-8 bytes when the source listed UTF-16 length', async () => {
    // 20 chars, 48 bytes.
    const tree = { '/cjk.txt': '漢'.repeat(14) + 'needle', '/ok.txt': 'needle' };
    const scan = await grep(tree, {}, { ...LIMITS, maxFileSize: 40 });
    expect(paths(scan)).toEqual(['/ok.txt']);
    expect(scan.stats).toMatchObject({ searched: 1, skippedLarge: 1 });
  });

  it('counts a surrogate pair as 4 bytes', async () => {
    const tree = { '/emoji.txt': '😀'.repeat(5) + 'needle' };
    expect(paths(await grep(tree, {}, { ...LIMITS, maxFileSize: 26 }))).toEqual(['/emoji.txt']);
    expect(paths(await grep(tree, {}, { ...LIMITS, maxFileSize: 25 }))).toEqual([]);
  });

  it('counts the same skips at an early stop whether binaries are known up front or on read', async () => {
    const treeWith = (binary: Partial<MemoryFile>) => ({
      '/a.txt': 'needle\nneedle\n',
      '/b.bin': { content: '', ...binary },
      '/c.txt': 'needle\n',
      '/d.bin': { content: '', ...binary },
      '/.gitignore': 'e/x\n',
      '/e/x': 'needle',
    });
    const query = { mode: 'content' as const, headLimit: 2 };
    const upFront = await grep(treeWith({ binary: true }), query);
    const onRead = await grep(treeWith({ binaryOnRead: true }), query);
    expect(upFront).toEqual(onRead);
    // /.gitignore, a.txt and c.txt, where the page fills; b.bin before it; /e/x walked in the same chunk.
    expect(upFront.stats).toMatchObject({ searched: 3, skippedBinary: 1, ignored: 1 });
  });

  it('counts binary files, known up front or on read, and oversized files', async () => {
    const tree = {
      '/img.png': { content: 'needle', binary: true },
      '/blob.bin': { content: 'needle', binaryOnRead: true },
      '/huge.txt': { content: 'needle', size: 11 * 1024 * 1024 },
      '/ok.txt': 'needle',
    };
    const source = createMemorySource(tree);
    const scan = await runGrep(grepQuery(), source);
    expect(paths(scan)).toEqual(['/ok.txt']);
    expect(scan.stats).toEqual({
      searched: 1,
      skippedBinary: 2,
      skippedLarge: 1,
      skippedLongLines: 0,
      ignored: 0,
    });
    expect(source.reads.flat()).not.toContain('/img.png');
    expect(source.reads.flat()).not.toContain('/huge.txt');
  });

  it('skips an explicit binary file', async () => {
    const scan = await grep(
      { '/img.png': { content: 'needle', binary: true } },
      { path: '/img.png' }
    );
    expect(scan.files).toEqual([]);
    expect(scan.stats.skippedBinary).toBe(1);
  });

  it('stops after the file cap and marks the scan partial', async () => {
    const tree: Record<string, string> = {};
    for (let i = 0; i < 10; i++) tree[`/f${i}.txt`] = 'needle';
    const scan = await grep(tree, { mode: 'count' }, { ...LIMITS, maxFiles: 4 });
    expect(scan.stats.searched).toBe(4);
    expect(scan.stats.stopped).toBe('files');
    expect(scan.files.length).toBe(4);
  });

  it('does not mark the scan partial when the cap equals the file count', async () => {
    const tree: Record<string, string> = {};
    for (let i = 0; i < 4; i++) tree[`/f${i}.txt`] = 'needle';
    const scan = await grep(tree, { mode: 'count' }, { ...LIMITS, maxFiles: 4 });
    expect(scan.stats.stopped).toBeUndefined();
  });

  it('stops at the deadline and returns what it has', async () => {
    const tree: Record<string, string> = {};
    for (let i = 0; i < 5; i++) tree[`/d${i}/a.txt`] = 'needle';
    const source = createMemorySource(tree, { delayMs: 15 });
    const scan = await runGrep(grepQuery({ mode: 'count' }), source, undefined, {
      ...LIMITS,
      deadlineMs: 20,
    });
    expect(scan.stats.stopped).toBe('deadline');
    expect(scan.files.length).toBeLessThan(5);
  });

  it('stops when the signal aborts', async () => {
    const tree: Record<string, string> = {};
    for (let i = 0; i < 100; i++) tree[`/d${i}/a.txt`] = 'needle';
    const source = createMemorySource(tree, { delayMs: 1 });
    const controller = new AbortController();
    const list = source.list.bind(source);
    source.list = async dir => {
      if (source.listed.length === 5) controller.abort();
      return list(dir);
    };
    const scan = await runGrep(grepQuery({ mode: 'count' }), source, controller.signal);
    expect(scan.stats.stopped).toBe('aborted');
    expect(scan.files.length).toBeLessThan(100);
  });

  it('returns an empty partial scan when aborted before it starts', async () => {
    const controller = new AbortController();
    controller.abort();
    const scan = await runGrep(
      grepQuery(),
      createMemorySource({ '/a.txt': 'needle' }),
      controller.signal
    );
    expect(scan.stats.stopped).toBe('aborted');
    expect(scan.files).toEqual([]);
  });

  it('reads candidates in chunks of 32', async () => {
    const tree: Record<string, string> = {};
    for (let i = 0; i < 70; i++) tree[`/f${String(i).padStart(2, '0')}.txt`] = 'hay';
    const source = createMemorySource(tree);
    await runGrep(grepQuery(), source);
    expect(source.reads.map(chunk => chunk.length)).toEqual([32, 32, 6]);
  });
});
