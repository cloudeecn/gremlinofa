/**
 * Garbage collection of host-side agy sessions.
 *
 * agy keeps every conversation on the server host until `agy conversations
 * clean` deletes it, and our rows are the only record of which ones are still
 * needed: a chat or minion chat names its live session in `agySessionId` and a
 * pending fork source in `agyForkFromSessionId`. A fork survives the deletion
 * of its source, so a session can go as soon as no surviving record names it
 * either way. Chat and minion rows are encrypted, so "still named" is a full
 * walk: every project, its chats, and the minion chats under each (a nested
 * minion hangs off its parent minion's id).
 *
 * Callers write their own row first (clearing their reference), then retire.
 * Two chats consuming forks of one source then can't each spare it for the
 * other; the worst case is a double delete, which is harmless.
 */

import type { ProviderSessionDeleteOptions } from '../../services/api/baseClient';

/** Minion chats spawned outside any chat (`minionTool` falls back to this parent id). */
const STANDALONE_MINION_PARENT = 'standalone';

/** A chat or minion-chat row, as far as agy session ownership goes. */
export interface AgyLineageRecord {
  id: string;
  agySessionId?: string;
  agyForkFromSessionId?: string;
}

/** The storage reads the walk needs. `UnifiedStorage` satisfies it. */
export interface AgySessionGcStorage {
  getProjects(): Promise<readonly { id: string }[]>;
  getChats(projectId: string): Promise<readonly AgyLineageRecord[]>;
  getMinionChats(parentChatId: string): Promise<readonly AgyLineageRecord[]>;
}

export interface AgySessionGcDeps {
  storage: AgySessionGcStorage;
  /** `APIService` satisfies it. */
  apiService: {
    deleteProviderSession(
      apiType: 'agy',
      sessionId: string,
      options?: ProviderSessionDeleteOptions
    ): Promise<void>;
    /**
     * False when nothing here can hold an agy session (worker mode's stub),
     * so retiring skips the scan. Treated as true when absent.
     */
    holdsProviderSessions?(apiType: 'agy'): boolean;
  };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function addLineage(target: Set<string>, record: AgyLineageRecord): void {
  if (record.agySessionId) target.add(record.agySessionId);
  if (record.agyForkFromSessionId) target.add(record.agyForkFromSessionId);
}

/**
 * Every agy session named by a chat or minion chat in any project, nested
 * minions included. Records whose id is in `exclude` (being deleted) are
 * skipped together with the minion chats under them, which go with them.
 * Rejects when storage does; rows that fail to decrypt are invisible to it.
 */
export async function collectReferencedAgySessionIds(
  storage: AgySessionGcStorage,
  exclude: Iterable<string> = []
): Promise<Set<string>> {
  const skip = new Set(exclude);
  const referenced = new Set<string>();
  const visited = new Set<string>();

  const walkMinions = async (parentId: string): Promise<void> => {
    for (const minion of await storage.getMinionChats(parentId)) {
      if (skip.has(minion.id) || visited.has(minion.id)) continue;
      visited.add(minion.id);
      addLineage(referenced, minion);
      await walkMinions(minion.id);
    }
  };

  for (const project of await storage.getProjects()) {
    for (const chat of await storage.getChats(project.id)) {
      if (skip.has(chat.id)) continue;
      addLineage(referenced, chat);
      await walkMinions(chat.id);
    }
  }
  await walkMinions(STANDALONE_MINION_PARENT);
  return referenced;
}

/**
 * The sessions a delete of `roots` frees, and the record ids it removes (pass
 * them as `exclude` when retiring before the rows are gone). Walks the minion
 * chats under each root, nested ones included. Never rejects: a failed read
 * returns what was collected so far, and an uncollected session only leaks.
 */
export async function collectAgySessionCandidates(
  storage: Pick<AgySessionGcStorage, 'getMinionChats'>,
  roots: readonly AgyLineageRecord[]
): Promise<{ sessionIds: string[]; recordIds: string[] }> {
  const sessionIds = new Set<string>();
  const recordIds = new Set<string>();

  const visit = async (record: AgyLineageRecord): Promise<void> => {
    if (recordIds.has(record.id)) return;
    recordIds.add(record.id);
    addLineage(sessionIds, record);
    for (const minion of await storage.getMinionChats(record.id)) {
      await visit(minion);
    }
  };

  try {
    for (const root of roots) await visit(root);
  } catch (err) {
    console.debug('[agySessionGc] candidate walk failed: %s', errorText(err));
  }
  return { sessionIds: [...sessionIds], recordIds: [...recordIds] };
}

/**
 * Delete the `candidates` no surviving record names. Returns the ids it asked
 * agy to delete. Skips the scan when there are no candidates or nothing can
 * hold agy sessions; keeps every candidate when the scan fails. Never
 * rejects, so hot paths call it with `void`.
 *
 * `force` deletes a session even while a turn holds it, killing that turn:
 * only chat and project deletes pass it, after stopping the deleted chats'
 * loops. Without it the client skips a busy session, the safety net for a
 * scan racing a new user of the session (fork consumption).
 */
export async function retireAgySessions(
  deps: AgySessionGcDeps,
  candidates: Iterable<string | null | undefined>,
  exclude: Iterable<string> = [],
  options: ProviderSessionDeleteOptions = {}
): Promise<string[]> {
  const ids = new Set<string>();
  for (const id of candidates) {
    if (id) ids.add(id);
  }
  if (ids.size === 0) return [];
  if (deps.apiService.holdsProviderSessions?.('agy') === false) return [];

  let referenced: Set<string>;
  try {
    referenced = await collectReferencedAgySessionIds(deps.storage, exclude);
  } catch (err) {
    console.debug(
      '[agySessionGc] reference scan failed, keeping %d session(s): %s',
      ids.size,
      errorText(err)
    );
    return [];
  }

  const retired: string[] = [];
  for (const id of ids) {
    if (referenced.has(id)) {
      console.debug('[agySessionGc] keeping %s: still referenced', id);
      continue;
    }
    try {
      await deps.apiService.deleteProviderSession('agy', id, options);
      retired.push(id);
    } catch (err) {
      console.debug('[agySessionGc] deleteProviderSession failed for %s: %s', id, errorText(err));
    }
  }
  return retired;
}
