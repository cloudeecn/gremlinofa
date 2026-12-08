import { describe, it, expect } from 'vitest';
import {
  normalizePath,
  getParentDir,
  getBasename,
  getPathSegments,
  isRootPath,
  isCoveredByDeleted,
} from '../vfsPaths';

describe('vfsPaths', () => {
  describe('normalizePath', () => {
    it.each([
      ['', '/'],
      ['   ', '/'],
      ['/', '/'],
      ['///', '/'],
      ['a/b/c', '/a/b/c'],
      ['/a/b/c/', '/a/b/c'],
      ['//a///b//c///', '/a/b/c'],
      ['/a/./b/./c', '/a/b/c'],
      ['/a/b/../c', '/a/c'],
      ['/a/b/c/../..', '/a'],
      ['/../../a/b', '/a/b'],
      ['/a/../..', '/'],
      ['/.', '/'],
      ['/..', '/'],
      ['/.hidden/file.tar.gz', '/.hidden/file.tar.gz'],
      ['/a/.../b', '/a/.../b'],
    ])('%j -> %j', (input, expected) => {
      expect(normalizePath(input)).toBe(expected);
    });
  });

  describe('getParentDir', () => {
    it.each([
      ['/', '/'],
      ['', '/'],
      ['/file.txt', '/'],
      ['file.txt', '/'],
      ['/a/b/c.txt', '/a/b'],
      ['/a/b/c/', '/a/b'],
      ['/a/b/../c/d', '/a/c'],
      ['/a/..', '/'],
    ])('%j -> %j', (input, expected) => {
      expect(getParentDir(input)).toBe(expected);
    });
  });

  describe('getBasename', () => {
    it.each([
      ['/', ''],
      ['', ''],
      ['///', ''],
      ['/file.txt', 'file.txt'],
      ['file.txt', 'file.txt'],
      ['/a/b/c/', 'c'],
      ['/a/b/../c.md', 'c.md'],
      ['/a/..', ''],
    ])('%j -> %j', (input, expected) => {
      expect(getBasename(input)).toBe(expected);
    });
  });

  describe('getPathSegments', () => {
    it.each([
      ['/', []],
      ['', []],
      ['/a', ['a']],
      ['a/b//c/', ['a', 'b', 'c']],
      ['/a/b/../c/./d', ['a', 'c', 'd']],
    ])('%j -> %j', (input, expected) => {
      expect(getPathSegments(input)).toEqual(expected);
    });
  });

  describe('isRootPath', () => {
    it.each([
      ['/', true],
      ['', true],
      ['   ', true],
      ['///', true],
      ['/.', true],
      ['/a/..', true],
      ['/a', false],
      ['a', false],
      ['/a/b', false],
    ])('%j -> %s', (input, expected) => {
      expect(isRootPath(input)).toBe(expected);
    });
  });

  describe('isCoveredByDeleted', () => {
    it('returns false when deleted set is empty', () => {
      expect(isCoveredByDeleted('/a/b', new Set())).toBe(false);
      expect(isCoveredByDeleted('/', new Set())).toBe(false);
    });

    it('matches exact paths and any deleted ancestor up to root', () => {
      const deleted = new Set(['/a', '/x/y/z.md']);
      expect(isCoveredByDeleted('/a', deleted)).toBe(true);
      expect(isCoveredByDeleted('/a/b', deleted)).toBe(true);
      expect(isCoveredByDeleted('/a/b/c/d.txt', deleted)).toBe(true);
      expect(isCoveredByDeleted('/x/y/z.md', deleted)).toBe(true);
    });

    it('treats deleted root as covering every path', () => {
      const rootDeleted = new Set(['/']);
      expect(isCoveredByDeleted('/', rootDeleted)).toBe(true);
      expect(isCoveredByDeleted('/anything/nested.txt', rootDeleted)).toBe(true);
    });

    it('does not confuse sibling prefixes or descendants with ancestors', () => {
      const deleted = new Set(['/a', '/dir/sub']);
      // '/ab' shares string prefix '/a' but is NOT under '/a'.
      expect(isCoveredByDeleted('/ab', deleted)).toBe(false);
      expect(isCoveredByDeleted('/ab/c', deleted)).toBe(false);
      // Parent '/dir' is NOT covered by its child '/dir/sub'.
      expect(isCoveredByDeleted('/dir', deleted)).toBe(false);
      expect(isCoveredByDeleted('/other/file.txt', deleted)).toBe(false);
    });
  });
});
