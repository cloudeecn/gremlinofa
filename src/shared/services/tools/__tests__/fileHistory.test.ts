/**
 * File history commands (history, view with version, diff, restore) through
 * the filesystem and memory tools, against a real worker-mode VFS service.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fsTool } from '../fsTool';
import { memoryTool } from '../memoryTool';
import { formatTimestamp, formatUtcOffset, validateHistoryInput } from '../fileHistory';
import { createVfsService } from '../../vfs/vfsService';
import { LocalVfsAdapter } from '../../vfs/localVfsAdapter';
import type { UnifiedStorage } from '../../storage/unifiedStorage';
import type { EncryptionCore } from '../../encryption/encryptionCore';
import type {
  ClientSideTool,
  SystemPromptContext,
  ToolContext,
  ToolInputSchema,
  ToolOptions,
  ToolResult,
} from '../../../protocol/types';
import type { VfsAdapter } from '../../vfs/vfsAdapter';
import { buildStubVfsDeps } from '../../vfs/__tests__/_vfsTestHelpers';
import { stubBackendDeps } from './testStubs';

vi.mock('../../../protocol/idGenerator', () => ({
  generateUniqueId: vi.fn((prefix: string) => `${prefix}_${Math.random().toString(36).slice(2)}`),
}));

const PROJECT = 'proj_history';
const HISTORY_ON: ToolOptions = { fileHistory: true };
const T0 = Date.UTC(2026, 11, 8, 6, 0, 0);
const MINUTE = 60_000;

const { stubStorage, stubEncryption, mockStorage } = buildStubVfsDeps();
const svc = createVfsService(
  stubStorage as unknown as UnifiedStorage,
  stubEncryption as unknown as EncryptionCore
);

let adapter: VfsAdapter;

async function run(
  tool: ClientSideTool,
  input: Record<string, unknown>,
  options: ToolOptions = HISTORY_ON,
  vfsAdapter: VfsAdapter = adapter
): Promise<ToolResult> {
  const context: ToolContext = {
    projectId: PROJECT,
    vfsAdapter,
    createVfsAdapter: () => vfsAdapter,
    signal: new AbortController().signal,
    ...stubBackendDeps,
  };
  const gen = tool.execute(input, options, context);
  if (gen instanceof Promise) return gen;
  let step = await gen.next();
  while (!step.done) step = await gen.next();
  return step.value;
}

/** Write each content as its own version, one minute apart starting at T0. */
async function writeVersions(path: string, contents: Array<string | Uint8Array>): Promise<void> {
  for (const [i, content] of contents.entries()) {
    vi.setSystemTime(T0 + i * MINUTE);
    await adapter.writeFile(path, content);
  }
  vi.setSystemTime(T0 + contents.length * MINUTE);
}

function resolveInputSchema(tool: ClientSideTool, options: ToolOptions): ToolInputSchema {
  return typeof tool.inputSchema === 'function' ? tool.inputSchema(options) : tool.inputSchema;
}

function stamp(ms: number): string {
  const offset = -new Date().getTimezoneOffset();
  return `${formatTimestamp(ms, offset)} ${formatUtcOffset(offset)}`;
}

beforeEach(() => {
  mockStorage.clear();
  vi.useFakeTimers({ toFake: ['Date'] });
  adapter = new LocalVfsAdapter(svc, PROJECT);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('timestamp formatting', () => {
  it('formats offsets east and west of UTC', () => {
    expect(formatUtcOffset(480)).toBe('+08:00');
    expect(formatUtcOffset(-330)).toBe('-05:30');
    expect(formatUtcOffset(0)).toBe('+00:00');
  });

  it('shifts the timestamp by the offset', () => {
    expect(formatTimestamp(T0, 0)).toBe('2026-12-08 06:00:00');
    expect(formatTimestamp(T0, 480)).toBe('2026-12-08 14:00:00');
    expect(formatTimestamp(T0, -420)).toBe('2026-12-07 23:00:00');
  });
});

describe('validateHistoryInput', () => {
  it.each([
    [{ command: 'view', version: 1.5 }, 'Error: version must be an integer'],
    [{ command: 'diff', to_version: '2' }, 'Error: to_version must be an integer'],
    [{ command: 'restore' }, 'Error: version is required for restore command'],
    [{ command: 'history', limit: 0 }, 'Error: limit must be a positive integer'],
  ])('%j -> %s', (input, message) => {
    expect(validateHistoryInput(input)).toBe(message);
  });

  it('accepts negative versions and omitted fields', () => {
    expect(validateHistoryInput({ command: 'diff', version: -2, to_version: 0 })).toBeNull();
    expect(validateHistoryInput({ command: 'history' })).toBeNull();
  });
});

describe('history command', () => {
  it('lists versions newest first with the current one marked', async () => {
    await writeVersions('/src/a.ts', ['one\n', 'one\ntwo\n', 'one\ntwo\nthree\n']);

    const result = await run(fsTool, { command: 'history', path: '/src/a.ts' });

    const offset = -new Date().getTimezoneOffset();
    expect(result.isError).toBeUndefined();
    expect(result.content).toBe(
      [
        'History of /src/a.ts: current v3, 3 stored versions, oldest v1.',
        `Times are UTC${formatUtcOffset(offset)}; now ${formatTimestamp(T0 + 3 * MINUTE, offset)}.`,
        `v3  ${formatTimestamp(T0 + 2 * MINUTE, offset)}  14  current`,
        `v2  ${formatTimestamp(T0 + MINUTE, offset)}   8`,
        `v1  ${formatTimestamp(T0, offset)}   4`,
      ].join('\n')
    );
  });

  it('shows only `limit` versions and says how many are hidden', async () => {
    await writeVersions('/log.txt', ['a', 'b', 'c', 'd']);

    const result = await run(fsTool, { command: 'history', path: '/log.txt', limit: 2 });

    const rows = (result.content as string).split('\n');
    expect(rows[2]).toMatch(/^v4 .* current$/);
    expect(rows[3]).toMatch(/^v3 /);
    expect(rows[4]).toBe('(2 older versions not shown; raise limit to list them)');
  });

  it('refuses directories and missing paths', async () => {
    await writeVersions('/dir/file.txt', ['x']);

    const dir = await run(fsTool, { command: 'history', path: '/dir' });
    expect(dir.isError).toBe(true);
    expect(dir.content).toBe('Error: /dir is a directory; file history works on files only.');

    const missing = await run(fsTool, { command: 'history', path: '/nope.txt' });
    expect(missing.isError).toBe(true);
    expect(missing.content).toBe('The path /nope.txt does not exist. Please provide a valid path.');
  });

  it('follows a file across renames', async () => {
    await writeVersions('/old.txt', ['first', 'second']);
    await adapter.rename('/old.txt', '/new.txt');

    const result = await run(fsTool, { command: 'history', path: '/new.txt' });

    expect(result.content).toContain('current v2, 2 stored versions');
  });
});

describe('view with version', () => {
  beforeEach(async () => {
    await writeVersions('/notes.md', ['alpha\nbeta\n', 'alpha\nBETA\n', 'alpha\nBETA\ngamma\n']);
  });

  it('reads the previous version for -1 and names it in the header', async () => {
    const result = await run(fsTool, { command: 'view', path: '/notes.md', version: -1 });

    expect(result.content).toBe(
      `Here's the content of /notes.md at v2 (${stamp(T0 + MINUTE)}, 1 version before current v3) with line numbers:\n` +
        '     1\talpha\n     2\tBETA\n     3\t'
    );
  });

  it('reads an absolute version with a view range and without line numbers', async () => {
    const result = await run(fsTool, {
      command: 'view',
      path: '/notes.md',
      version: 1,
      view_range: [2, 2],
      withLineNumbers: false,
    });

    expect(result.content).toBe(
      `Here's the content of /notes.md at v1 (${stamp(T0)}, 2 versions before current v3):\nbeta`
    );
  });

  it('treats version 0 as current', async () => {
    const result = await run(fsTool, { command: 'view', path: '/notes.md', version: 0 });

    expect(result.content).toContain(`at v3 (current, ${stamp(T0 + 2 * MINUTE)})`);
    expect(result.content).toContain('gamma');
  });

  it('explains versions that are out of range', async () => {
    const tooFar = await run(fsTool, { command: 'view', path: '/notes.md', version: -5 });
    expect(tooFar.isError).toBe(true);
    expect(tooFar.content).toBe(
      'Error: version -5 goes past the oldest stored version, v1 (2 back).'
    );

    const future = await run(fsTool, { command: 'view', path: '/notes.md', version: 9 });
    expect(future.content).toBe('Error: v9 does not exist; the current version is v3.');
  });

  it('says when an old version was pruned', async () => {
    const fileId = await adapter.getFileId('/notes.md');
    await adapter.dropOldVersions(fileId!, 2);

    const result = await run(fsTool, { command: 'view', path: '/notes.md', version: 1 });

    expect(result.isError).toBe(true);
    expect(result.content).toBe(
      'Error: v1 is no longer stored (compaction removed it); the oldest stored version is v2.'
    );
  });

  it('reports a file with only one version', async () => {
    await writeVersions('/single.txt', ['only']);

    const result = await run(fsTool, { command: 'view', path: '/single.txt', version: -1 });

    expect(result.content).toBe('Error: /single.txt has no versions before the current one (v1).');
  });
});

describe('diff command', () => {
  it('diffs the previous version against current by default', async () => {
    await writeVersions('/a.txt', ['one\ntwo\nthree\n', 'one\n2\nthree\nfour\n']);

    const result = await run(fsTool, { command: 'diff', path: '/a.txt' });

    expect(result.content).toBe(
      `Diff of /a.txt, v1 (${stamp(T0)}, 1 version before current v2) → v2 (current, ${stamp(T0 + MINUTE)}), +2 -1 lines:\n` +
        '--- /a.txt@v1\n+++ /a.txt@v2\n@@ -1,3 +1,4 @@\n one\n-two\n+2\n three\n+four'
    );
  });

  it('compares two past versions', async () => {
    await writeVersions('/a.txt', ['a\n', 'b\n', 'c\n']);

    const result = await run(fsTool, {
      command: 'diff',
      path: '/a.txt',
      version: 1,
      to_version: -1,
    });

    expect(result.content).toContain('--- /a.txt@v1\n+++ /a.txt@v2\n@@ -1 +1 @@\n-a\n+b');
  });

  it('notes a trailing newline change', async () => {
    await writeVersions('/a.txt', ['same\n', 'same']);

    const result = await run(fsTool, { command: 'diff', path: '/a.txt' });

    expect(result.content).toContain('+0 -0 lines');
    expect(result.content).toContain('(v1 ends with a newline, v2 does not.)');
  });

  it('reports identical content and identical sides', async () => {
    await writeVersions('/a.txt', ['x', 'x']);

    const same = await run(fsTool, { command: 'diff', path: '/a.txt' });
    expect(same.content).toMatch(/: no differences\.$/);

    const self = await run(fsTool, { command: 'diff', path: '/a.txt', version: 2 });
    expect(self.content).toBe('Both sides resolve to v2 of /a.txt; nothing to compare.');
  });
});

describe('restore command', () => {
  it('saves the old content as a new version and keeps history', async () => {
    await writeVersions('/a.txt', ['keep\nold\n', 'keep\nnew\nmore\n']);

    const result = await run(fsTool, { command: 'restore', path: '/a.txt', version: -1 });

    expect(result.content).toBe(
      `Restored /a.txt to the content of v1 (${stamp(T0)}). Current is now v3 (+1 -2 lines vs v2); v2 is still in history.`
    );
    expect(await adapter.readFile('/a.txt')).toBe('keep\nold\n');
    expect((await adapter.getFileMeta('/a.txt'))?.version).toBe(3);
  });

  it('does nothing for the current version or identical content', async () => {
    await writeVersions('/a.txt', ['same', 'same']);

    const current = await run(fsTool, { command: 'restore', path: '/a.txt', version: 2 });
    expect(current.content).toBe('v2 is already the current version of /a.txt; nothing restored.');

    const identical = await run(fsTool, { command: 'restore', path: '/a.txt', version: 1 });
    expect(identical.content).toBe(
      'v1 has the same content as the current version v2 of /a.txt; nothing restored.'
    );
    expect((await adapter.getFileMeta('/a.txt'))?.version).toBe(2);
  });

  it('requires a version', async () => {
    await writeVersions('/a.txt', ['a', 'b']);

    const result = await run(fsTool, { command: 'restore', path: '/a.txt' });

    expect(result).toEqual({
      content: 'Error: version is required for restore command',
      isError: true,
    });
  });

  it('is a write: /memories stays read-only for the filesystem tool by default', async () => {
    await writeVersions('/memories/n.md', ['a', 'b']);

    const blocked = await run(fsTool, { command: 'restore', path: '/memories/n.md', version: 1 });
    expect(blocked.isError).toBe(true);
    expect(blocked.content).toContain('Cannot write to readonly path /memories/n.md');

    const reads = await run(fsTool, { command: 'diff', path: '/memories/n.md' });
    expect(reads.isError).toBeUndefined();

    const allowed = await run(
      fsTool,
      { command: 'restore', path: '/memories/n.md', version: 1 },
      { fileHistory: true, memoriesWritable: true }
    );
    expect(allowed.content).toContain('Current is now v3');
  });

  it('refuses /share for a namespaced caller', async () => {
    await writeVersions('/share/doc.txt', ['a', 'b']);
    const minion = new LocalVfsAdapter(svc, PROJECT, '/minions/coder');

    const result = await run(
      fsTool,
      { command: 'restore', path: '/share/doc.txt', version: 1 },
      HISTORY_ON,
      minion
    );

    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/^Error: .*read-only|readonly/i);
  });
});

describe('binary files', () => {
  const png = (fill: number) =>
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, fill, fill]);

  beforeEach(async () => {
    await writeVersions('/img.png', [png(1), png(2)]);
  });

  it('views a past version as a data URL', async () => {
    const result = await run(fsTool, { command: 'view', path: '/img.png', version: 1 });

    const expected = btoa(String.fromCharCode(...png(1)));
    expect(result.content).toBe(
      `Binary file /img.png at v1 (${stamp(T0)}, 1 version before current v2) (image/png):\ndata:image/png;base64,${expected}`
    );
  });

  it('refuses to diff binary content', async () => {
    const result = await run(fsTool, { command: 'diff', path: '/img.png' });

    expect(result.isError).toBe(true);
    expect(result.content).toBe(
      'Error: cannot diff binary content in /img.png: v1 is binary (image/png, 10), v2 is binary (image/png, 10). Use view with version to read either side.'
    );
  });

  it('restores the original bytes', async () => {
    await run(fsTool, { command: 'restore', path: '/img.png', version: 1 });

    const file = await adapter.readFileWithMeta('/img.png');
    expect(file.isBinary).toBe(true);
    expect(new Uint8Array(file.buffer!)).toEqual(png(1));
  });
});

describe('minion namespaces', () => {
  it("reads the namespaced file's history, not the main agent's file at the same path", async () => {
    await writeVersions('/notes.md', ['main 1', 'main 2', 'main 3']);
    const minion = new LocalVfsAdapter(svc, PROJECT, '/minions/coder');
    vi.setSystemTime(T0);
    await minion.writeFile('/notes.md', 'minion 1');
    await minion.writeFile('/notes.md', 'minion 2');

    const result = await run(
      fsTool,
      { command: 'view', path: '/notes.md', version: -1 },
      HISTORY_ON,
      minion
    );

    expect(result.content).toContain('at v1');
    expect(result.content).toContain('minion 1');
  });
});

describe('option gating', () => {
  it('keeps the filesystem tool definition unchanged when off', () => {
    const off = resolveInputSchema(fsTool, {});
    expect(off).toBe(resolveInputSchema(fsTool, { fileHistory: false }));
    expect(off.properties).not.toHaveProperty('version');
    expect((off.properties.command as { enum: string[] }).enum).not.toContain('history');
    const description = fsTool.description as (options: ToolOptions) => string;
    expect(description({})).not.toContain('history command');

    const on = resolveInputSchema(fsTool, HISTORY_ON);
    expect(on.properties).toHaveProperty('version');
    expect(on.properties).toHaveProperty('to_version');
    expect(on.properties).toHaveProperty('limit');
    expect((on.properties.command as { enum: string[] }).enum).toEqual(
      expect.arrayContaining(['view', 'history', 'diff', 'restore'])
    );
    expect(description(HISTORY_ON)).toContain("The history command lists a file's stored versions");
  });

  it('refuses history commands and view versions when off', async () => {
    await writeVersions('/a.txt', ['a', 'b']);

    const history = await run(fsTool, { command: 'history', path: '/a.txt' }, {});
    expect(history).toEqual({ content: 'Unknown filesystem command: history', isError: true });

    const view = await run(fsTool, { command: 'view', path: '/a.txt', version: 1 }, {});
    expect(view).toEqual({
      content: 'Error: version is not supported; file history is off for this tool.',
      isError: true,
    });

    const memory = await run(memoryTool, { command: 'diff', path: 'a.md' }, {});
    expect(memory).toEqual({ content: 'Unknown memory command: diff', isError: true });
  });
});

describe('memory tool', () => {
  it('runs history commands on /memories paths', async () => {
    await writeVersions('/memories/plan.md', ['draft', 'final']);

    const history = await run(memoryTool, { command: 'history', path: 'plan.md' });
    expect(history.content).toContain('History of /memories/plan.md: current v2');

    const view = await run(memoryTool, { command: 'view', path: '/memories/plan.md', version: -1 });
    expect(view.content).toContain('draft');

    const restore = await run(memoryTool, { command: 'restore', path: 'plan.md', version: 1 });
    expect(restore.content).toContain('Current is now v3');
    expect(await adapter.readFile('/memories/plan.md')).toBe('draft');
  });

  it('keeps its spec definition when off and adds the history commands when on', () => {
    const description = memoryTool.description as (options: ToolOptions) => string;
    expect(description({})).not.toContain('history');
    expect(description(HISTORY_ON)).toContain(
      "* The history command lists a file's stored versions"
    );
    expect(description(HISTORY_ON)).toMatch(
      /history follows a file across renames.*\n\* All operations are restricted/i
    );

    const on = resolveInputSchema(memoryTool, HISTORY_ON);
    expect((on.properties.command as { description: string }).description).toContain(
      'history, diff, restore'
    );
    expect(resolveInputSchema(memoryTool, {}).properties).not.toHaveProperty('version');
  });

  it('drops the native Anthropic definition and injects its own prompt when on', async () => {
    expect(memoryTool.getApiOverride?.('anthropic', HISTORY_ON)).toBeUndefined();
    expect(memoryTool.getApiOverride?.('anthropic', {})).toEqual({
      type: 'memory_20250818',
      name: 'memory',
    });

    const ctx: SystemPromptContext = {
      projectId: PROJECT,
      apiDefinitionId: 'api',
      modelId: 'model',
      apiType: 'anthropic',
      createVfsAdapter: () => adapter,
    };
    const systemPrompt = memoryTool.systemPrompt as (
      context: SystemPromptContext,
      options: ToolOptions
    ) => Promise<string>;
    expect(await systemPrompt(ctx, {})).toBe('');
    expect(await systemPrompt(ctx, HISTORY_ON)).toContain('## Memory');
  });
});
