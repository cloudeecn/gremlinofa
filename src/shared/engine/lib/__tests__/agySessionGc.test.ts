import { afterEach, beforeAll, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  collectAgySessionCandidates,
  collectReferencedAgySessionIds,
  retireAgySessions,
  type AgySessionGcDeps,
  type AgySessionGcStorage,
} from '../agySessionGc';
import { UnifiedStorage } from '../../../services/storage/unifiedStorage';
import type { EncryptionCore } from '../../../services/encryption/encryptionCore';
import type { APIService } from '../../../services/api/apiService';
import type { ProviderSessionDeleteOptions } from '../../../services/api/baseClient';
import type { MinionChat } from '../../../protocol/types';
import {
  createMockAdapter,
  createMockEncryptionService,
  createTestChat,
  createTestProject,
} from '../../../services/storage/__tests__/testUtils';

const minion = (id: string, parentChatId: string, fields: Partial<MinionChat>): MinionChat => ({
  id,
  parentChatId,
  projectId: 'p1',
  createdAt: new Date(0),
  lastModifiedAt: new Date(0),
  ...fields,
});

/**
 * Real storage holding two projects. c3 in p2 forks off minion m1's session
 * (a promotion into another project); nested minion m1a names a session only
 * it holds; `ms` is a minion spawned outside any chat.
 */
async function seedWorld() {
  const storage = new UnifiedStorage(
    createMockAdapter(),
    createMockEncryptionService() as unknown as EncryptionCore
  );
  await storage.saveProject(createTestProject({ id: 'p1' }));
  await storage.saveProject(createTestProject({ id: 'p2' }));
  await storage.saveChat(createTestChat({ id: 'c1', projectId: 'p1', agySessionId: 'S-c1' }));
  await storage.saveChat(
    createTestChat({ id: 'c2', projectId: 'p1', agyForkFromSessionId: 'S-src' })
  );
  await storage.saveChat(
    createTestChat({ id: 'c3', projectId: 'p2', agyForkFromSessionId: 'S-m1' })
  );
  await storage.saveMinionChat(minion('m1', 'c1', { agySessionId: 'S-m1' }));
  await storage.saveMinionChat(
    minion('m1a', 'm1', { agySessionId: 'S-m1a', agyForkFromSessionId: 'S-m1a-src' })
  );
  await storage.saveMinionChat(minion('ms', 'standalone', { agySessionId: 'S-standalone' }));
  return storage;
}

/** The agy host: records which provider's sessions it was asked to delete. */
function agyHost() {
  const deleted: [apiType: string, sessionId: string, options?: ProviderSessionDeleteOptions][] =
    [];
  const apiService = {
    deleteProviderSession: vi.fn(
      async (apiType: 'agy', sessionId: string, options?: ProviderSessionDeleteOptions) => {
        deleted.push([apiType, sessionId, options]);
      }
    ),
  };
  return { apiService, deleted };
}

const sorted = (ids: Iterable<string>) => [...ids].sort();

it('takes the real storage and API service as its deps', () => {
  expectTypeOf<UnifiedStorage>().toExtend<AgySessionGcStorage>();
  expectTypeOf<APIService>().toExtend<AgySessionGcDeps['apiService']>();
});

it('retires sessions as forks land and chats and projects are deleted, sparing every named one', async () => {
  const storage = await seedWorld();
  const host = agyHost();
  const deps = { storage, apiService: host.apiService };

  expect(sorted(await collectReferencedAgySessionIds(storage))).toEqual(
    sorted(['S-c1', 'S-src', 'S-m1', 'S-m1a', 'S-m1a-src', 'S-standalone'])
  );

  // Every named session survives; an unnamed one goes once, however often it's listed.
  const everyNamed = ['S-c1', 'S-src', 'S-m1', 'S-m1a', 'S-m1a-src', 'S-standalone'];
  expect(await retireAgySessions(deps, [...everyNamed, 'S-gone', 'S-gone'])).toEqual(['S-gone']);
  expect(host.deleted).toEqual([['agy', 'S-gone', {}]]);

  // c2's pending fork lands: the row names the new session, the source goes.
  await storage.patchChat('c2', { agySessionId: 'S-c2' }, { unset: ['agyForkFromSessionId'] });
  expect(await retireAgySessions(deps, ['S-src'])).toEqual(['S-src']);

  // Delete c1 the way deleteChat does: collect, delete the rows, retire.
  const c1 = await storage.getChat('c1');
  const candidates = await collectAgySessionCandidates(storage, [c1!]);
  expect({
    sessionIds: sorted(candidates.sessionIds),
    recordIds: sorted(candidates.recordIds),
  }).toEqual({
    sessionIds: sorted(['S-c1', 'S-m1', 'S-m1a', 'S-m1a-src']),
    recordIds: ['c1', 'm1', 'm1a'],
  });
  // Excluding the records while their rows still exist frees the same sessions.
  const dryRun = agyHost();
  const retiredBeforeDelete = await retireAgySessions(
    { storage, apiService: dryRun.apiService },
    candidates.sessionIds,
    candidates.recordIds
  );
  await storage.deleteChat('c1');
  host.deleted.length = 0;
  const retiredAfterDelete = await retireAgySessions(
    deps,
    candidates.sessionIds,
    candidates.recordIds,
    { force: true }
  );
  // S-m1 stays: c3 in the other project still forks off it.
  expect(sorted(retiredAfterDelete)).toEqual(sorted(['S-c1', 'S-m1a', 'S-m1a-src']));
  expect(sorted(retiredBeforeDelete)).toEqual(sorted(retiredAfterDelete));
  expect(host.deleted).toEqual(retiredAfterDelete.map(id => ['agy', id, { force: true }]));

  // Deleting p2 drops the last name on S-m1.
  const p2Candidates = await collectAgySessionCandidates(storage, await storage.getChats('p2'));
  await storage.deleteProject('p2');
  expect(await retireAgySessions(deps, p2Candidates.sessionIds, p2Candidates.recordIds)).toEqual([
    'S-m1',
  ]);

  expect(sorted(await collectReferencedAgySessionIds(storage))).toEqual(['S-c2', 'S-standalone']);
});

describe('on a world nobody writes to', () => {
  let storage: UnifiedStorage;
  beforeAll(async () => {
    storage = await seedWorld();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('skips excluded chats and minion chats with everything under them, and walks a shared subtree once', async () => {
    // m1 is being deleted on its own: c1 stays, m1 and its nested m1a go, and
    // S-m1 survives only because c3 forks off it.
    expect(sorted(await collectReferencedAgySessionIds(storage, ['m1']))).toEqual(
      sorted(['S-c1', 'S-src', 'S-m1', 'S-standalone'])
    );
    // Excluding c1 alone takes the minion chats under it along, though their rows remain.
    expect(sorted(await collectReferencedAgySessionIds(storage, ['c1']))).toEqual(
      sorted(['S-src', 'S-m1', 'S-standalone'])
    );
    const getMinionChats = vi.spyOn(storage, 'getMinionChats');
    const candidates = await collectAgySessionCandidates(storage, [
      { id: 'c1', agySessionId: 'S-c1' },
      { id: 'm1', agySessionId: 'S-m1' },
    ]);
    expect(sorted(candidates.recordIds)).toEqual(['c1', 'm1', 'm1a']);
    expect(getMinionChats.mock.calls.map(([parentId]) => parentId)).toEqual(['c1', 'm1', 'm1a']);
  });

  it('never rejects, and never deletes what it could not prove unnamed', async () => {
    const cases: [label: string, run: (label: string) => Promise<void>][] = [
      [
        'nothing to retire: no scan',
        async label => {
          const getProjects = vi.spyOn(storage, 'getProjects');
          const host = agyHost();
          const retired = await retireAgySessions({ storage, apiService: host.apiService }, [
            undefined,
            null,
            '',
          ]);
          expect.soft(retired, label).toEqual([]);
          expect.soft(getProjects, label).not.toHaveBeenCalled();
          expect.soft(host.deleted, label).toEqual([]);
        },
      ],
      [
        'worker mode holds no agy sessions: no scan',
        async label => {
          const getProjects = vi.spyOn(storage, 'getProjects');
          const host = agyHost();
          const holdsProviderSessions = vi.fn(() => false);
          const apiService = { ...host.apiService, holdsProviderSessions };
          expect
            .soft(await retireAgySessions({ storage, apiService }, ['S-gone']), label)
            .toEqual([]);
          expect.soft(holdsProviderSessions, label).toHaveBeenCalledWith('agy');
          expect.soft(getProjects, label).not.toHaveBeenCalled();
          expect.soft(host.deleted, label).toEqual([]);
        },
      ],
      [
        'a failed delete does not stop the rest',
        async label => {
          const host = agyHost();
          host.apiService.deleteProviderSession.mockRejectedValueOnce(new Error('busy'));
          const retired = await retireAgySessions({ storage, apiService: host.apiService }, [
            'S-a',
            'S-b',
          ]);
          expect.soft(retired, label).toEqual(['S-b']);
          expect.soft(host.apiService.deleteProviderSession, label).toHaveBeenCalledTimes(2);
        },
      ],
      [
        'a failed scan keeps every candidate',
        async label => {
          vi.spyOn(storage, 'getChats').mockRejectedValueOnce('locked');
          const host = agyHost();
          const retired = await retireAgySessions({ storage, apiService: host.apiService }, [
            'S-a',
          ]);
          expect.soft(retired, label).toEqual([]);
          expect.soft(host.deleted, label).toEqual([]);
        },
      ],
      [
        'a failed candidate walk returns what it collected',
        async label => {
          vi.spyOn(storage, 'getMinionChats').mockRejectedValueOnce(new Error('disk gone'));
          const candidates = await collectAgySessionCandidates(storage, [
            { id: 'c1', agySessionId: 'S-c1' },
          ]);
          expect.soft(candidates, label).toEqual({ sessionIds: ['S-c1'], recordIds: ['c1'] });
        },
      ],
    ];
    for (const [label, run] of cases) {
      try {
        await run(label);
      } catch (err) {
        expect.soft(err, `${label} rejected`).toBeUndefined();
      } finally {
        vi.restoreAllMocks();
      }
    }
  });
});
