import type { GrepQuery } from '../grepTypes';

/** A query for `needle` from `/`, every entry returned, `.gitignore` observed. */
export function grepQuery(overrides: Partial<GrepQuery> = {}): GrepQuery {
  return {
    pattern: 'needle',
    ignoreCase: false,
    multiline: false,
    path: '/',
    globs: [],
    type: null,
    mode: 'files_with_matches',
    before: 0,
    after: 0,
    offset: 0,
    headLimit: 0,
    respectGitignore: true,
    ...overrides,
  };
}
