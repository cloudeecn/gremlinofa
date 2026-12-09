import { beforeEach, describe, expect, it, type Mock } from 'vitest';
import { formatGrepScan, grepTool } from '../grepTool';
import { FILESYSTEM_TOOL_GROUP } from '../toolGroups';
import { VfsError } from '../../vfs';
import { GREP_MAX_FILE_SIZE, runGrep, type GrepQuery, type GrepScan } from '../../vfs/grep';
import { createMemorySource, type MemoryFile } from '../../vfs/grep/__tests__/_memorySource';
import { grepQuery } from '../../vfs/grep/__tests__/_grepQuery';
import { createMockVfsAdapter } from '../../vfs/__tests__/_vfsTestHelpers';
import type { ToolContext, ToolOptions, ToolResult } from '../../../protocol/types';
import type { VfsAdapter } from '../../vfs/vfsAdapter';
import { stubBackendDeps } from './testStubs';

let adapter: VfsAdapter;

/** Points the mock adapter's `grep` at the real engine over an in-memory tree. */
function useTree(tree: Record<string, string | MemoryFile>) {
  const source = createMemorySource(tree, { hideDotfiles: true });
  (adapter.grep as Mock).mockImplementation((query: GrepQuery, signal?: AbortSignal) =>
    runGrep(query, source, signal)
  );
}

async function runTool(
  input: Record<string, unknown>,
  toolOptions: ToolOptions = {},
  contextOverrides: Partial<ToolContext> = {}
): Promise<ToolResult> {
  const context: ToolContext = {
    projectId: 'test-project',
    vfsAdapter: adapter,
    createVfsAdapter: () => createMockVfsAdapter(),
    signal: new AbortController().signal,
    ...stubBackendDeps,
    ...contextOverrides,
  };
  return collectResult(grepTool.execute(input, toolOptions, context));
}

async function collectResult(run: ReturnType<typeof grepTool.execute>): Promise<ToolResult> {
  if (run instanceof Promise) return run;
  let step = await run.next();
  while (!step.done) step = await run.next();
  return step.value;
}

function queryOf(call = 0): GrepQuery {
  return (adapter.grep as Mock).mock.calls[call][0];
}

const TREE: Record<string, string | MemoryFile> = {
  '/src/a.ts': {
    content: 'one\nconst needle = 1;\nthree\nfour\nfive\nsix\nneedle again\n',
    mtime: 1,
  },
  '/src/b.ts': { content: 'needle at the top\nsecond\n', mtime: 2 },
  '/docs/readme.md': { content: 'nothing to see\n', mtime: 3 },
};

describe('grepTool', () => {
  beforeEach(() => {
    adapter = createMockVfsAdapter();
  });

  describe('definition', () => {
    it('is a read-only bridgeable tool in the Filesystem group', () => {
      expect(grepTool.name).toBe('grep');
      expect(grepTool.displayName).toBe('Search (grep)');
      expect(grepTool.group).toBe(FILESYSTEM_TOOL_GROUP);
      expect(grepTool.hostBridgeable).toBe(true);
      expect(grepTool.iconInput).toBe('🔍');
      expect(grepTool.optionDefinitions).toEqual([
        expect.objectContaining({ id: 'respectGitignore', type: 'boolean', default: true }),
      ]);
    });

    it('has a static description and schema, so options never change the prompt', () => {
      expect(typeof grepTool.description).toBe('string');
      expect(typeof grepTool.inputSchema).toBe('object');
      const schema = grepTool.inputSchema as { properties: object; required: string[] };
      expect(schema.required).toEqual(['pattern']);
      expect(Object.keys(schema.properties)).toEqual([
        'pattern',
        'path',
        'glob',
        'type',
        'output_mode',
        'context_before',
        'context_after',
        'context',
        'withLineNumbers',
        'ignore_case',
        'multiline',
        'head_limit',
        'offset',
      ]);
      expect(grepTool.description).toContain('RE2');
      expect(grepTool.description).toContain('ts, txt, yaml');
    });

    it('renders its input one key per line', () => {
      expect(grepTool.renderInput!({ pattern: 'foo', head_limit: 5, path: undefined })).toBe(
        'pattern: foo\nhead_limit: 5'
      );
    });
  });

  describe('files_with_matches', () => {
    it('lists matching files newest first under a count', async () => {
      useTree(TREE);
      const result = await runTool({ pattern: 'needle' });
      expect(result.isError).toBeUndefined();
      expect(result.content).toBe('Found 2 files\n/src/b.ts\n/src/a.ts');
    });

    it('pages with head_limit and offset', async () => {
      useTree(TREE);
      const first = await runTool({ pattern: 'needle', head_limit: 1 });
      expect(first.content).toBe(
        'Found 2 files\n/src/b.ts\n[showing 1–1; pass offset: 1 for more]'
      );

      const second = await runTool({ pattern: 'needle', head_limit: 1, offset: 1 });
      expect(second.content).toBe('Found 2 files\n/src/a.ts');
    });

    it('says so when offset is past the last entry', async () => {
      useTree(TREE);
      const result = await runTool({ pattern: 'needle', offset: 5 });
      expect(result.content).toBe(
        'Found 2 files\nNothing past offset 5: the results end before it.'
      );
    });
  });

  describe('content', () => {
    it('prints path:line:text for each matching line', async () => {
      useTree(TREE);
      const result = await runTool({ pattern: 'needle', output_mode: 'content' });
      expect(result.content).toBe(
        [
          '/src/a.ts:2:const needle = 1;',
          '/src/a.ts:7:needle again',
          '/src/b.ts:1:needle at the top',
        ].join('\n')
      );
    });

    it('marks context lines with - and separates groups with --', async () => {
      useTree(TREE);
      const result = await runTool({ pattern: 'needle', output_mode: 'content', context: 1 });
      expect(result.content).toBe(
        [
          '/src/a.ts-1-one',
          '/src/a.ts:2:const needle = 1;',
          '/src/a.ts-3-three',
          '--',
          '/src/a.ts-6-six',
          '/src/a.ts:7:needle again',
          '--',
          '/src/b.ts:1:needle at the top',
          '/src/b.ts-2-second',
        ].join('\n')
      );
    });

    it('drops line numbers when asked', async () => {
      useTree(TREE);
      const result = await runTool({
        pattern: 'needle',
        output_mode: 'content',
        context_after: 1,
        path: '/src/b.ts',
        withLineNumbers: false,
      });
      expect(result.content).toBe('/src/b.ts:needle at the top\n/src/b.ts-second');
    });

    it('stops at head_limit lines and says more matches exist', async () => {
      useTree(TREE);
      const result = await runTool({ pattern: 'needle', output_mode: 'content', head_limit: 2 });
      expect(result.content).toBe(
        [
          '/src/a.ts:2:const needle = 1;',
          '/src/a.ts:7:needle again',
          '[showing 1–2; more matches exist; pass offset: 2 for more]',
        ].join('\n')
      );
    });

    it('treats each multiline match as one block of match lines', async () => {
      useTree({ '/a.txt': 'start\nmiddle\nend\nafter\n' });
      const result = await runTool({
        pattern: 'start.*end',
        multiline: true,
        output_mode: 'content',
      });
      expect(result.content).toBe('/a.txt:1:start\n/a.txt:2:middle\n/a.txt:3:end');
    });
  });

  describe('line numbers', () => {
    beforeEach(() => useTree(TREE));
    const input = { pattern: 'top', output_mode: 'content' };

    it('follows the project setting by default', async () => {
      expect((await runTool(input)).content).toBe('/src/b.ts:1:needle at the top');
      expect((await runTool(input, {}, { noLineNumbers: true })).content).toBe(
        '/src/b.ts:needle at the top'
      );
    });

    it('lets the loop setting override the project', async () => {
      const result = await runTool(input, {}, { noLineNumbers: true, fileLineNumbers: true });
      expect(result.content).toBe('/src/b.ts:1:needle at the top');
    });

    it('lets the call override both', async () => {
      const result = await runTool(
        { ...input, withLineNumbers: true },
        {},
        { noLineNumbers: true, fileLineNumbers: false }
      );
      expect(result.content).toBe('/src/b.ts:1:needle at the top');
    });
  });

  describe('count', () => {
    it('prints path:count rows and a total', async () => {
      useTree(TREE);
      const result = await runTool({ pattern: 'needle', output_mode: 'count' });
      expect(result.content).toBe('/src/a.ts:2\n/src/b.ts:1\nFound 3 matching lines in 2 files');
    });

    it('counts matches in multiline mode', async () => {
      useTree({ '/a.txt': 'ab ab\nab\n' });
      const result = await runTool({ pattern: 'ab', output_mode: 'count', multiline: true });
      expect(result.content).toBe('/a.txt:3\nFound 3 matches in 1 file');
    });

    it('puts the continuation line before the total', async () => {
      useTree(TREE);
      const result = await runTool({ pattern: 'needle', output_mode: 'count', head_limit: 1 });
      expect(result.content).toBe(
        '/src/a.ts:2\n[showing 1–1; pass offset: 1 for more]\nFound 3 matching lines in 2 files'
      );
    });
  });

  describe('no hits, skips and stops', () => {
    it('reports no matches without an error', async () => {
      useTree(TREE);
      const result = await runTool({ pattern: 'absent', path: '/src' });
      expect(result.isError).toBeUndefined();
      expect(result.content).toBe('No matches for "absent" in /src (searched 2 files).');
    });

    it('lists binary, oversized and ignored files in a footer', async () => {
      useTree({
        '/.gitignore': 'build/\n',
        '/build/out.js': 'needle',
        '/logo.png': { content: '', binary: true },
        '/huge.log': { content: 'needle', size: GREP_MAX_FILE_SIZE + 1 },
        '/a.txt': 'needle',
      });
      const result = await runTool({ pattern: 'needle' });
      expect(result.content).toBe(
        'Found 1 file\n/a.txt\nSkipped: 1 binary, 1 over 10 MiB, 1 ignored by .gitignore.'
      );
    });

    it('reports files skipped for lines too long for the pattern', () => {
      const scan: GrepScan = {
        files: [],
        matchedFiles: 0,
        matchCount: 0,
        more: false,
        stats: { searched: 3, skippedBinary: 0, skippedLarge: 0, skippedLongLines: 2, ignored: 0 },
      };
      expect(formatGrepScan(scan, grepQuery(), { noLineNumbers: false })).toBe(
        'No matches for "needle" in / (searched 3 files).\n' +
          'Skipped: 2 with lines too long for a pattern this complex.'
      );
    });

    it('explains a scan cut short by a limit', () => {
      const scan: GrepScan = {
        files: [],
        matchedFiles: 0,
        matchCount: 0,
        more: false,
        stats: {
          searched: 20_000,
          skippedBinary: 0,
          skippedLarge: 0,
          skippedLongLines: 0,
          ignored: 0,
          stopped: 'files',
        },
      };
      expect(formatGrepScan(scan, grepQuery(), { noLineNumbers: false })).toBe(
        'No matches for "needle" in / (searched 20,000 files).\n' +
          'Search stopped after 20,000 files: results are partial; narrow path, glob or type.'
      );
      scan.stats.stopped = 'deadline';
      expect(formatGrepScan(scan, grepQuery(), { noLineNumbers: false })).toContain(
        'Search stopped after 30 s: results are partial'
      );
      scan.stats.stopped = 'aborted';
      expect(formatGrepScan(scan, grepQuery(), { noLineNumbers: false })).toContain(
        'Search aborted: results are partial.'
      );
    });
  });

  describe('output cap', () => {
    it('cuts the body to fit and points at the next offset', () => {
      const scan: GrepScan = {
        files: Array.from({ length: 50 }, (_, i) => ({
          path: `/dir/file-${String(i).padStart(2, '0')}.ts`,
          mtime: 0,
          count: 1,
        })),
        matchedFiles: 50,
        matchCount: 50,
        more: false,
        stats: { searched: 50, skippedBinary: 0, skippedLarge: 0, skippedLongLines: 0, ignored: 0 },
      };
      const text = formatGrepScan(scan, grepQuery({ headLimit: 0 }), {
        noLineNumbers: false,
        maxChars: 400,
      });
      expect(text.length).toBeLessThanOrEqual(400);
      const lines = text.split('\n');
      const shown = lines.filter(line => line.startsWith('/dir/')).length;
      expect(shown).toBeGreaterThan(0);
      expect(lines.at(-1)).toBe(`[showing 1–${shown}; pass offset: ${shown} for more]`);
    });

    it('never ends a cut content page on a separator', () => {
      const scan: GrepScan = {
        files: [
          {
            path: '/a.ts',
            mtime: 0,
            count: 1,
            lines: [{ n: 1, text: 'x'.repeat(60), match: true }],
          },
          {
            path: '/b.ts',
            mtime: 0,
            count: 1,
            lines: [{ n: 1, text: 'y'.repeat(60), match: true }],
          },
        ],
        matchedFiles: 2,
        matchCount: 2,
        more: false,
        stats: { searched: 2, skippedBinary: 0, skippedLarge: 0, skippedLongLines: 0, ignored: 0 },
      };
      const text = formatGrepScan(scan, grepQuery({ mode: 'content', before: 1 }), {
        noLineNumbers: false,
        maxChars: 200,
      });
      expect(text).toBe(
        `/a.ts:1:${'x'.repeat(60)}\n[showing 1–1; more matches exist; pass offset: 1 for more]`
      );
    });
  });

  describe('errors', () => {
    it('words a missing path like view does', async () => {
      useTree(TREE);
      const result = await runTool({ pattern: 'needle', path: '/nope' });
      expect(result).toEqual({
        content: 'The path /nope does not exist. Please provide a valid path.',
        isError: true,
      });
    });

    it('returns the RE2 error for an invalid pattern', async () => {
      useTree(TREE);
      const result = await runTool({ pattern: '(unclosed' });
      expect(result.isError).toBe(true);
      expect(result.content).toMatch(/^Error: Invalid regex: .*RE2 syntax/);
    });

    it('lists the known types for an unknown one without searching', async () => {
      const result = await runTool({ pattern: 'needle', type: 'cobol' });
      expect(result.isError).toBe(true);
      expect(result.content).toContain('Unknown type "cobol". Known types: c, cpp,');
      expect(adapter.grep).not.toHaveBeenCalled();
    });

    it('requires a pattern', async () => {
      const result = await runTool({});
      expect(result).toEqual({ content: 'Error: pattern is required', isError: true });
    });

    it('reports other VFS errors by message', async () => {
      (adapter.grep as Mock).mockRejectedValue(
        new VfsError('Symlink target outside allowed roots', 'INVALID_PATH')
      );
      const result = await runTool({ pattern: 'needle' });
      expect(result).toEqual({
        content: 'Error: Symlink target outside allowed roots',
        isError: true,
      });
    });
  });

  describe('options and context', () => {
    it('respects .gitignore unless the option is off', async () => {
      useTree({ '/.gitignore': '*.log\n', '/app.log': 'needle', '/a.txt': 'needle' });

      const unset = await runTool({ pattern: 'needle' });
      expect(queryOf(0).respectGitignore).toBe(true);
      expect(unset.content).toContain('1 ignored by .gitignore');
      expect(unset.content).not.toContain('/app.log');

      await runTool({ pattern: 'needle' }, { respectGitignore: true });
      expect(queryOf(1).respectGitignore).toBe(true);

      const off = await runTool({ pattern: 'needle' }, { respectGitignore: false });
      expect(queryOf(2).respectGitignore).toBe(false);
      expect(off.content).toContain('/app.log');
    });

    it('passes the loop signal to the adapter', async () => {
      useTree(TREE);
      const controller = new AbortController();
      await runTool({ pattern: 'needle' }, {}, { signal: controller.signal });
      expect((adapter.grep as Mock).mock.calls[0][1]).toBe(controller.signal);
    });

    it('fails cleanly without an adapter', async () => {
      const result = await collectResult(grepTool.execute({ pattern: 'x' }));
      expect(result.isError).toBe(true);
    });
  });
});
