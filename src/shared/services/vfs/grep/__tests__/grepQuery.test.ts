import { describe, expect, it } from 'vitest';
import { expandBraces, parseGlobList, parseGrepInput } from '../grepQuery';
import type { GrepQuery } from '../grepTypes';

function parse(input: Record<string, unknown>, respectGitignore = true): GrepQuery {
  const parsed = parseGrepInput(input, { respectGitignore });
  if ('error' in parsed) throw new Error(`unexpected error: ${parsed.error}`);
  return parsed.query;
}

function parseError(input: Record<string, unknown>): string {
  const parsed = parseGrepInput(input, { respectGitignore: true });
  if (!('error' in parsed)) throw new Error('expected an error');
  return parsed.error;
}

describe('parseGrepInput', () => {
  it('fills the defaults', () => {
    expect(parse({ pattern: 'foo' })).toEqual({
      pattern: 'foo',
      ignoreCase: false,
      multiline: false,
      path: '/',
      globs: [],
      type: null,
      mode: 'files_with_matches',
      before: 0,
      after: 0,
      offset: 0,
      headLimit: 250,
      respectGitignore: true,
    });
  });

  it('maps the snake_case parameters', () => {
    const query = parse(
      {
        pattern: 'foo',
        path: 'src/../lib/',
        glob: '*.ts',
        type: 'ts',
        output_mode: 'content',
        context_before: 2,
        context_after: 3,
        ignore_case: true,
        multiline: true,
        head_limit: 0,
        offset: 10,
      },
      false
    );
    expect(query).toMatchObject({
      path: '/lib',
      globs: ['*.ts'],
      type: 'ts',
      mode: 'content',
      before: 2,
      after: 3,
      ignoreCase: true,
      multiline: true,
      headLimit: 0,
      offset: 10,
      respectGitignore: false,
    });
  });

  it('lets context_before / context_after override context', () => {
    const query = parse({ pattern: 'x', output_mode: 'content', context: 4, context_after: 1 });
    expect(query.before).toBe(4);
    expect(query.after).toBe(1);
  });

  it('drops context outside content mode', () => {
    const query = parse({ pattern: 'x', output_mode: 'count', context: 4 });
    expect(query.before).toBe(0);
    expect(query.after).toBe(0);
  });

  it('accepts numbers and booleans sent as strings', () => {
    const query = parse({ pattern: 'x', head_limit: '5', offset: '2', ignore_case: 'true' });
    expect(query.headLimit).toBe(5);
    expect(query.offset).toBe(2);
    expect(query.ignoreCase).toBe(true);
  });

  it('rejects malformed parameters', () => {
    expect(parseError({})).toBe('pattern is required');
    expect(parseError({ pattern: '' })).toBe('pattern is required');
    expect(parseError({ pattern: 'x', head_limit: -1 })).toBe(
      'head_limit must be a non-negative integer'
    );
    expect(parseError({ pattern: 'x', context: 1.5 })).toBe(
      'context must be a non-negative integer'
    );
    expect(parseError({ pattern: 'x', offset: 'many' })).toBe(
      'offset must be a non-negative integer'
    );
    expect(parseError({ pattern: 'x', multiline: 'yes' })).toBe('multiline must be a boolean');
    expect(parseError({ pattern: 'x', output_mode: 'lines' })).toBe(
      'output_mode must be files_with_matches, content or count'
    );
    expect(parseError({ pattern: 'x', path: 3 })).toBe('path must be a string');
    expect(parseError({ pattern: 'x', glob: ['*.ts'] })).toBe('glob must be a string');
  });

  it('rejects an unknown type and lists the known ones', () => {
    const error = parseError({ pattern: 'x', type: 'cobol' });
    expect(error).toBe(
      'Unknown type "cobol". Known types: c, cpp, css, go, html, java, js, json, md, py, rust, sh, ts, txt, yaml.'
    );
  });

  it('rejects a pattern over 1,000 chars', () => {
    expect(parseError({ pattern: 'a'.repeat(1001) })).toBe(
      'pattern is 1,001 chars; the limit is 1,000.'
    );
  });

  it('rejects a glob over 1,000 chars', () => {
    expect(parseError({ pattern: 'x', glob: 'a'.repeat(1001) })).toBe(
      'glob is 1,001 chars; the limit is 1,000.'
    );
  });

  it('rejects a glob that expands too far', () => {
    expect(
      parseError({ pattern: 'x', glob: '{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}' })
    ).toBe('glob expands to more than 256 patterns');
  });
});

describe('expandBraces', () => {
  it('expands one group', () => {
    expect(expandBraces('*.{ts,tsx}')).toEqual(['*.ts', '*.tsx']);
  });

  it('expands several and nested groups in written order', () => {
    expect(expandBraces('{src,lib}/*.{js,ts}')).toEqual([
      'src/*.js',
      'src/*.ts',
      'lib/*.js',
      'lib/*.ts',
    ]);
    expect(expandBraces('a{b,{c,d}e}f')).toEqual(['abf', 'acef', 'adef']);
  });

  it('keeps braces without a comma, unmatched or escaped', () => {
    expect(expandBraces('a{b}c')).toEqual(['a{b}c']);
    expect(expandBraces('a{b,c')).toEqual(['a{b,c']);
    expect(expandBraces('a\\{b,c}')).toEqual(['a\\{b,c}']);
    expect(expandBraces('a{b}{c,d}')).toEqual(['a{b}c', 'a{b}d']);
  });

  it('allows empty alternatives and drops duplicates', () => {
    expect(expandBraces('a{,b}')).toEqual(['a', 'ab']);
    expect(expandBraces('{a,a}')).toEqual(['a']);
  });

  it('throws past the expansion cap', () => {
    expect(() => expandBraces('{a,b}'.repeat(9))).toThrow('more than 256');
  });

  it('counts duplicates towards the cap, so repeated groups fail fast', () => {
    const started = Date.now();
    expect(() => expandBraces('{a,a}'.repeat(40))).toThrow('more than 256');
    expect(() => expandBraces('{,}'.repeat(60))).toThrow('more than 256');
    expect(Date.now() - started).toBeLessThan(500);
    expect(expandBraces('{a,a}'.repeat(8))).toEqual(['a'.repeat(8)]);
  });
});

describe('parseGlobList', () => {
  it('splits on whitespace and on commas outside braces', () => {
    expect(parseGlobList('*.ts  *.md,*.json')).toEqual(['*.ts', '*.md', '*.json']);
    expect(parseGlobList('src/**/*.{ts, tsx}')).toEqual(['src/**/*.ts', 'src/**/*.tsx']);
  });

  it('carries a leading ! to every expansion', () => {
    expect(parseGlobList('*.ts !*.{test,spec}.ts')).toEqual(['*.ts', '!*.test.ts', '!*.spec.ts']);
  });

  it('skips empty tokens and a lone !', () => {
    expect(parseGlobList(' , ! ')).toEqual([]);
    expect(parseGlobList('')).toEqual([]);
  });
});
