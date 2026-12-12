/**
 * The remote VFS migration that follows a CSV import: only the import runner's
 * handling of the project records is under test, so the CSV import and the
 * file copy are stubbed.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { runImport } from '../importRunner';
import { migrateProjectVfs } from '../vfsMigration';
import { bytesToBase32 } from '../lib/cekFormat';
import type { BackendDeps } from '../backendDeps';
import { UnifiedStorage } from '../../services/storage/unifiedStorage';
import type { StorageAdapter } from '../../services/storage/StorageAdapter';
import { EncryptionCore } from '../../services/encryption/encryptionCore';
import type { VfsAdapter } from '../../services/vfs/vfsAdapter';
import type { ImportProgress } from '../../protocol/protocol';
import type { Project } from '../../protocol/types';
import {
  createMockAdapter,
  createMockEncryptionService,
  createTestProject,
} from '../../services/storage/__tests__/testUtils';

vi.mock('../dataImport', () => ({
  importDataFromFile: vi.fn(async () => ({ imported: 1, skipped: 0, errors: [] })),
  migrateDataFromFile: vi.fn(),
}));

vi.mock('../vfsMigration', () => ({
  migrateProjectVfs: vi.fn(),
  migrateProjectVfsBulk: vi.fn(),
}));

const SOURCE_CEK = bytesToBase32(new Uint8Array(32).fill(7));
const REMOTE_VFS = {
  remoteVfsUrl: 'https://vfs.example.test',
  remoteVfsPassword: 'secret',
  remoteVfsEncrypt: true,
} as const;

/** Storage over the in-memory adapter, and an import whose target key differs from the source's. */
async function makeImportWorld(projects: Partial<Project>[]) {
  const encryption = {
    ...createMockEncryptionService(),
    deriveUserId: vi.fn(async () => 'target-user'),
  } as unknown as EncryptionCore;
  const storage = new UnifiedStorage(createMockAdapter() as unknown as StorageAdapter, encryption);
  for (const project of projects) await storage.saveProject(createTestProject(project));
  // The source adapter is tagged with its project, so the copy stub knows whose files it copies
  const deps = {
    buildMigrationSourceAdapter: vi.fn(
      async (project: Project) => ({ projectId: project.id }) as unknown as VfsAdapter
    ),
    createVfsAdapter: vi.fn(() => ({}) as VfsAdapter),
  } as unknown as BackendDeps;
  return { storage, encryption, deps };
}

async function collectImport(
  world: { storage: UnifiedStorage; encryption: EncryptionCore; deps: BackendDeps },
  options: { skipVfsMigration?: boolean } = {}
) {
  const events: ImportProgress[] = [];
  for await (const event of runImport(
    world.storage,
    world.encryption,
    { data: new TextEncoder().encode('csv'), sourceCEK: SOURCE_CEK, mode: 'merge', ...options },
    world.deps
  )) {
    events.push(event);
  }
  return events;
}

const copiedProjectIds = () =>
  vi
    .mocked(migrateProjectVfs)
    .mock.calls.map(([source]) => (source as unknown as { projectId: string }).projectId);

const remoteFieldsOf = (project: Project | null) =>
  Object.keys(REMOTE_VFS).filter(key => project && key in project);

describe('runImport remote VFS migration', () => {
  beforeEach(() => {
    vi.mocked(migrateProjectVfs).mockReset();
  });

  it('per project: clears the remote fields after a copy, keeps them after a failed one, and never undoes edits made meanwhile', async () => {
    const world = await makeImportWorld([
      { id: 'p-moved', name: 'Moved', ...REMOTE_VFS },
      { id: 'p-partial', name: 'Partial', ...REMOTE_VFS },
      { id: 'p-broken', name: 'Broken', ...REMOTE_VFS },
      { id: 'p-local', name: 'Local' },
    ]);
    const { storage } = world;
    vi.mocked(migrateProjectVfs).mockImplementation(async (source, _target, onProgress) => {
      const { projectId } = source as unknown as { projectId: string };
      if (projectId === 'p-broken') throw new Error('remote unreachable');
      onProgress?.({ filesProcessed: 2, totalFiles: 2, versionsProcessed: 3 });
      if (projectId === 'p-moved') {
        // The user pins a chat and edits the project while the files copy
        await storage.updatePinnedChats('p-moved', ids => ['c1', ...ids]);
        await storage.patchProject('p-moved', { systemPrompt: 'edited mid-migration' });
      }
      const errors = projectId === 'p-partial' ? ['/big.bin: too large'] : [];
      return { filesCopied: 2, versionsCopied: 3, errors };
    });

    const events = await collectImport(world);

    expect(copiedProjectIds().sort()).toEqual(['p-broken', 'p-moved', 'p-partial']);
    expect(vi.mocked(world.deps.createVfsAdapter!).mock.calls.map(call => call[2])).toEqual([
      'target-user',
      'target-user',
      'target-user',
    ]);
    const done = events.at(-1);
    if (done?.type !== 'done') throw new Error('import ended without a done event');
    // Migration events reach the stream before done (they used to be queued after the last yield)
    const progress = (projectId: string, projectName: string) => ({
      type: 'vfs_migration_progress',
      projectId,
      projectName,
      filesProcessed: 2,
      totalFiles: 2,
      versionsProcessed: 3,
    });
    expect(events.slice(0, -1)).toHaveLength(3);
    expect(events.slice(0, -1)).toEqual(
      expect.arrayContaining([
        progress('p-moved', 'Moved'),
        progress('p-partial', 'Partial'),
        {
          type: 'warning',
          message: 'Failed to migrate remote VFS for "Broken": remote unreachable',
        },
      ])
    );
    expect(done).toMatchObject({ imported: 1, skipped: 0 });
    expect(done.errors.sort()).toEqual([
      '"Partial": /big.bin: too large',
      'Remote VFS migration for "Broken": remote unreachable',
    ]);

    const EXPECTED_REMOTE_FIELDS: Record<string, string[]> = {
      'p-moved': [],
      // What did copy stays copied; the errors name the files that didn't
      'p-partial': [],
      // Kept for a retry
      'p-broken': Object.keys(REMOTE_VFS),
      'p-local': [],
    };
    for (const [projectId, remoteFields] of Object.entries(EXPECTED_REMOTE_FIELDS)) {
      expect
        .soft(remoteFieldsOf(await storage.getProject(projectId)), projectId)
        .toEqual(remoteFields);
    }
    expect(await storage.getProject('p-moved')).toMatchObject({
      pinnedChatIds: ['c1'],
      systemPrompt: 'edited mid-migration',
    });
  });

  it('copies only when asked, when the source can be read, and when the target key or a server VFS needs it', async () => {
    const world = await makeImportWorld([]);
    const otherKey = world.encryption;
    const sameKey = new EncryptionCore();
    await sameKey.initializeWithCEK(SOURCE_CEK);
    // 600k PBKDF2 rounds a call; the key comparison is what matters here
    vi.spyOn(sameKey, 'deriveUserId').mockResolvedValue('target-user');
    const readSource = world.deps.buildMigrationSourceAdapter;
    vi.mocked(migrateProjectVfs).mockImplementation(async (_source, _target, onProgress) => {
      onProgress?.({ filesProcessed: 1, totalFiles: 1, versionsProcessed: 1 });
      return { filesCopied: 1, versionsCopied: 1, errors: [] };
    });

    type Gate = {
      skipVfsMigration: boolean;
      canReadSource: boolean;
      targetKey: 'other' | 'same';
      vfsMode?: 'filesystem';
    };
    const KEY_AND_MODE: Gate[] = (['other', 'same'] as const).flatMap(targetKey =>
      [undefined, 'filesystem' as const].map(vfsMode => ({
        skipVfsMigration: false,
        canReadSource: true,
        targetKey,
        vfsMode,
      }))
    );
    // Each short-circuit on a setup that would copy without it
    const GATES: Gate[] = [
      ...KEY_AND_MODE,
      { skipVfsMigration: true, canReadSource: true, targetKey: 'other' },
      { skipVfsMigration: false, canReadSource: false, targetKey: 'other' },
    ];

    for (const { skipVfsMigration, canReadSource, targetKey, vfsMode } of GATES) {
      const label = `skip ${skipVfsMigration}, source ${canReadSource ? 'readable' : 'unreadable'}, ${targetKey} key, ${vfsMode ?? 'worker'} VFS`;
      await world.storage.saveProject(
        createTestProject({ id: 'p1', name: 'Gated', ...REMOTE_VFS })
      );
      world.encryption = targetKey === 'same' ? sameKey : otherKey;
      Object.assign(world.deps, {
        vfsMode,
        buildMigrationSourceAdapter: canReadSource ? readSource : undefined,
      });
      vi.mocked(migrateProjectVfs).mockClear();

      const events = await collectImport(world, { skipVfsMigration });

      // A worker opens a remote VFS it still holds the key to in place; a
      // server always reads its own VFS
      const copies = !skipVfsMigration && canReadSource && (targetKey === 'other' || !!vfsMode);
      expect.soft(copiedProjectIds(), label).toEqual(copies ? ['p1'] : []);
      expect
        .soft(remoteFieldsOf(await world.storage.getProject('p1')), label)
        .toEqual(copies ? [] : Object.keys(REMOTE_VFS));
      expect.soft(events.at(-1), label).toEqual({
        type: 'done',
        imported: 1,
        skipped: 0,
        errors: [],
      });
      const migrationEvents = events
        .slice(0, -1)
        .map(event =>
          event.type === 'vfs_migration_skipped' ? `skipped: ${event.reason}` : event.type
        );
      const expectedEvents = skipVfsMigration
        ? []
        : !canReadSource
          ? ['skipped: No migration source adapter available']
          : copies
            ? ['vfs_migration_progress']
            : ['skipped: CEKs match — remote VFS accessible with current key'];
      expect.soft(migrationEvents, label).toEqual(expectedEvents);
    }
  });
});
