import { describe, expect, it } from 'vitest';
import { GitignoreStack, GlobFilter } from '../pathFilters';
import type { GrepIgnoreInfo } from '../grepTypes';

const info = (overrides: Partial<GrepIgnoreInfo> = {}): GrepIgnoreInfo => ({
  gitignore: null,
  isRepoRoot: false,
  infoExclude: null,
  ...overrides,
});

describe('GlobFilter', () => {
  it('lets everything through without globs or type', () => {
    const filter = new GlobFilter([], null);
    expect(filter.includesFile('a/b.bin', 'b.bin')).toBe(true);
    expect(filter.excludesDir('node_modules')).toBe(false);
  });

  it('needs a whitelist match once any plain glob is given', () => {
    const filter = new GlobFilter(['*.ts', 'docs/*.md'], null);
    expect(filter.includesFile('src/a.ts', 'a.ts')).toBe(true);
    expect(filter.includesFile('docs/a.md', 'a.md')).toBe(true);
    expect(filter.includesFile('src/docs/a.md', 'a.md')).toBe(false);
    expect(filter.includesFile('a.js', 'a.js')).toBe(false);
  });

  it('never prunes directories for a whitelist', () => {
    expect(new GlobFilter(['*.ts'], null).excludesDir('src')).toBe(false);
  });

  it('lets an exclusion beat a whitelist in either order', () => {
    for (const globs of [
      ['*.ts', '!*.test.ts'],
      ['!*.test.ts', '*.ts'],
    ]) {
      const filter = new GlobFilter(globs, null);
      expect(filter.includesFile('a.test.ts', 'a.test.ts')).toBe(false);
      expect(filter.includesFile('a.ts', 'a.ts')).toBe(true);
    }
  });

  it('prunes directories an exclusion matches, dir-only patterns included', () => {
    const filter = new GlobFilter(['!node_modules', '!dist/', '!/build'], null);
    expect(filter.excludesDir('node_modules')).toBe(true);
    expect(filter.excludesDir('pkg/node_modules')).toBe(true);
    expect(filter.excludesDir('dist')).toBe(true);
    expect(filter.excludesDir('build')).toBe(true);
    expect(filter.excludesDir('src/build')).toBe(false);
    expect(filter.includesFile('dist', 'dist')).toBe(true);
  });

  it('keeps exclusions on files under a whitelisted directory', () => {
    const filter = new GlobFilter(['src', '!*.test.ts'], null);
    expect(filter.includesFile('src/a.ts', 'a.ts')).toBe(true);
    expect(filter.includesFile('src/a.test.ts', 'a.test.ts')).toBe(false);
  });

  it('matches case-sensitively', () => {
    expect(new GlobFilter(['*.ts'], null).includesFile('A.TS', 'A.TS')).toBe(false);
  });

  it('prunes only the directories inside one when the exclusion names those', () => {
    const filter = new GlobFilter(['!src/*/', '!lib/**/'], null);
    expect(filter.excludesDir('src')).toBe(false);
    expect(filter.excludesDir('src/sub')).toBe(true);
    expect(filter.includesFile('src/a.ts', 'a.ts')).toBe(true);
    expect(filter.excludesDir('lib')).toBe(false);
    expect(filter.excludesDir('lib/sub')).toBe(true);
    expect(filter.includesFile('lib/a.ts', 'a.ts')).toBe(true);
  });

  it('combines type and globs', () => {
    const filter = new GlobFilter(['!vendor'], 'py');
    expect(filter.includesFile('a.py', 'a.py')).toBe(true);
    expect(filter.includesFile('a.pyi', 'a.pyi')).toBe(true);
    expect(filter.includesFile('a.txt', 'a.txt')).toBe(false);
    expect(filter.excludesDir('vendor')).toBe(true);
  });
});

describe('GitignoreStack', () => {
  it('ignores nothing when empty', () => {
    expect(GitignoreStack.empty().ignores('/a.log', false)).toBe(false);
  });

  it('applies rules relative to the .gitignore directory', () => {
    const stack = GitignoreStack.empty()
      .enter('/', info())
      .enter('/pkg', info({ gitignore: '/local.txt\nsub/*.tmp\n' }));
    expect(stack.ignores('/pkg/local.txt', false)).toBe(true);
    expect(stack.ignores('/pkg/deeper/local.txt', false)).toBe(false);
    expect(stack.ignores('/pkg/sub/a.tmp', false)).toBe(true);
  });

  it('asks the deepest file first', () => {
    const stack = GitignoreStack.empty()
      .enter('/', info({ gitignore: '*.log\n' }))
      .enter('/pkg', info({ gitignore: '!*.log\n' }));
    expect(stack.ignores('/pkg/a.log', false)).toBe(false);
    expect(stack.ignores('/pkg/a.txt', false)).toBe(false);
  });

  it('honours dir-only rules', () => {
    const stack = GitignoreStack.empty().enter('/', info({ gitignore: 'out/\n' }));
    expect(stack.ignores('/out', true)).toBe(true);
    expect(stack.ignores('/out', false)).toBe(false);
  });

  it('skips comments and blank lines and handles CRLF', () => {
    const stack = GitignoreStack.empty().enter('/', info({ gitignore: '# *.md\r\n\r\n*.log\r\n' }));
    expect(stack.ignores('/a.md', false)).toBe(false);
    expect(stack.ignores('/a.log', false)).toBe(true);
  });

  it('drops rules from above a repo root and loads its info/exclude under its .gitignore', () => {
    const stack = GitignoreStack.empty()
      .enter('/', info({ gitignore: '*.txt\n' }))
      .enter('/repo', info({ isRepoRoot: true, infoExclude: '*.md\n', gitignore: '!keep.md\n' }));
    expect(stack.ignores('/repo/a.txt', false)).toBe(false);
    expect(stack.ignores('/repo/a.md', false)).toBe(true);
    expect(stack.ignores('/repo/keep.md', false)).toBe(false);
  });

  it('drops the rules that ignore the directory being entered and keeps the rest', () => {
    const stack = GitignoreStack.empty()
      .enter('/', info({ gitignore: 'build/\n*.log\n' }))
      .enter('/build', info());
    expect(stack.ignores('/build/a.txt', false)).toBe(false);
    expect(stack.ignores('/build/a.log', false)).toBe(true);
  });

  it('keeps the root rules inside a directory a deeper .gitignore re-includes', () => {
    const pkg = GitignoreStack.empty()
      .enter('/', info({ gitignore: 'build/\n*.log\n' }))
      .enter('/pkg', info({ gitignore: '!build/\n' }));
    expect(pkg.ignores('/pkg/build', true)).toBe(false);
    const build = pkg.enter('/pkg/build', info());
    expect(build.ignores('/pkg/build/x.log', false)).toBe(true);
    expect(build.ignores('/pkg/build/x.txt', false)).toBe(false);
  });

  it('drops every rule that ignores the entered directory, ancestors included', () => {
    const stack = GitignoreStack.empty()
      .enter('/', info({ gitignore: 'vendor/\nlib/\n/vendor/lib/\n*.min.js\n' }))
      .enter('/vendor', info())
      .enter('/vendor/lib', info());
    expect(stack.ignores('/vendor/lib/a.js', false)).toBe(false);
    expect(stack.ignores('/vendor/lib/a.min.js', false)).toBe(true);
  });

  it('does not ignore a directory for a rule naming only what is inside it', () => {
    const stack = GitignoreStack.empty().enter(
      '/',
      info({ gitignore: 'logs/*\n/vendor/**\n**/tmp/**\nsrc/*\n!src/keep/\n' })
    );
    for (const dir of ['/logs', '/vendor', '/tmp', '/a/tmp', '/src', '/src/keep']) {
      expect(stack.ignores(dir, true)).toBe(false);
    }
    expect(stack.ignores('/logs/a.txt', false)).toBe(true);
    expect(stack.ignores('/src/other', true)).toBe(true);
  });

  it('keeps a frame whole when it ignores something inside the entered directory only', () => {
    const root = GitignoreStack.empty().enter('/', info({ gitignore: 'src/*\n!src/keep/\n' }));
    const keep = root.enter('/src', info()).enter('/src/keep', info());
    expect(keep.ignores('/src/keep/a.ts', false)).toBe(false);
    expect(root.enter('/src', info())).toBe(root);
  });

  it('returns the same stack when nothing changes', () => {
    const stack = GitignoreStack.empty().enter('/', info({ gitignore: '*.log\n' }));
    expect(stack.enter('/src', info())).toBe(stack);
  });
});
