import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { chatMatchesSearch, compileChatSearch } from '../../../shared/protocol/chatSearch';
import type { Chat, ChatSearchResult, ChatSummary } from '../../../shared/protocol/types';
import { CHAT_SEARCH_DEBOUNCE_MS, CHAT_SEARCH_LIMIT, useChatSearch } from '../useChatSearch';

/** searchChats requests the test answers by hand, in any order, and live-row listeners. */
const engine = vi.hoisted(() => ({
  requests: [] as Array<{
    projectId: string;
    text: string;
    limit: number;
    resolve: (found: ChatSearchResult) => void;
    reject: (error: unknown) => void;
  }>,
  liveRowListeners: new Set<(chat: Chat) => void>(),
}));

vi.mock('../../client', () => ({
  gremlinClient: {
    searchChats: (projectId: string, text: string, options: { limit: number }) =>
      new Promise<ChatSearchResult>((resolve, reject) => {
        engine.requests.push({ projectId, text, limit: options.limit, resolve, reject });
      }),
  },
  activeLoopsStore: {
    onChatUpdated: (listener: (chat: Chat) => void) => {
      engine.liveRowListeners.add(listener);
      return () => engine.liveRowListeners.delete(listener);
    },
  },
}));

/** What each project holds; answers are filtered with the engine's own matcher. */
let storedChats: Record<string, ChatSummary[]> = {};

const row = (id: string, name: string, summary?: string, projectId = 'p1'): ChatSummary => ({
  id,
  projectId,
  name,
  summary,
  lastModifiedAt: new Date(2026, 0, 1),
  messageCount: 2,
});

type Request = (typeof engine.requests)[number];
const lastRequest = () => engine.requests[engine.requests.length - 1];
const sentRequests = () =>
  engine.requests.map(({ projectId, text, limit }) => [projectId, text, limit]);

async function answer(request: Request = lastRequest()) {
  const matcher = compileChatSearch(request.text);
  const hits = (storedChats[request.projectId] ?? []).filter(
    chat => matcher !== null && chatMatchesSearch(chat, matcher)
  );
  await act(async () =>
    request.resolve({ chats: hits.slice(0, request.limit), truncated: hits.length > request.limit })
  );
}

async function fail(request: Request, error: unknown) {
  await act(async () => request.reject(error));
}

const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

function renderSearch(initialQuery: string) {
  const hook = renderHook(({ projectId, query }) => useChatSearch(projectId, query), {
    initialProps: { projectId: 'p1', query: initialQuery },
  });
  let projectId = 'p1';
  return {
    hook: hook.result,
    type: (query: string) => hook.rerender({ projectId, query }),
    switchProject: (nextProjectId: string, query: string) => {
      projectId = nextProjectId;
      hook.rerender({ projectId, query });
    },
    /** The parts a list renders, with rows as ids */
    shown: () => {
      const { results, isSearching, truncated, error } = hook.result.current;
      return { ids: results?.map(chat => chat.id) ?? null, isSearching, truncated, error };
    },
  };
}

describe('useChatSearch', () => {
  let quietDebug: MockInstance<typeof console.debug>;

  beforeEach(() => {
    vi.useFakeTimers();
    // Failed searches log their error; printing the stacks costs more than the searches
    quietDebug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    engine.requests.length = 0;
    engine.liveRowListeners.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    quietDebug.mockRestore();
  });

  it('debounces typing, keeps the last answer while the next runs and drops stale answers', async () => {
    storedChats = {
      p1: [
        row('notch', 'Notch tint on iOS'),
        row('drawer', 'Drawer slides', 'Fixed the notch\ntint under the drawer'),
        row('vfs', 'VFS sync'),
        ...Array.from({ length: CHAT_SEARCH_LIMIT + 1 }, (_, i) => row(`bulk${i}`, `Bulk ${i}`)),
      ],
    };
    const idle = { ids: null, isSearching: false, truncated: false, error: null };
    const search = renderSearch('   ');
    const { hook, type, shown } = search;

    await wait(CHAT_SEARCH_DEBOUNCE_MS);
    expect.soft(hook.current.matcher, 'blank: no matcher').toBeNull();
    expect.soft(shown(), 'blank: idle').toEqual(idle);
    expect.soft(sentRequests(), 'blank: nothing sent').toEqual([]);

    type('dra');
    expect.soft(hook.current.matcher?.test('DRAWER'), 'matcher ready before the answer').toBe(true);
    expect.soft(shown(), 'typing').toEqual({ ...idle, isSearching: true });
    await wait(CHAT_SEARCH_DEBOUNCE_MS - 1);
    // Another keystroke restarts the wait; whitespace runs collapse to one space
    type('  notch   tint ');
    await wait(CHAT_SEARCH_DEBOUNCE_MS - 1);
    expect.soft(sentRequests(), 'still typing').toEqual([]);
    await wait(1);
    expect.soft(sentRequests(), 'paused').toEqual([['p1', 'notch tint', CHAT_SEARCH_LIMIT]]);

    await answer();
    expect.soft(shown(), 'answered').toEqual({ ...idle, ids: ['notch', 'drawer'] });
    const matcher = hook.current.matcher;
    expect
      .soft(
        hook.current.results?.every(chat => matcher !== null && chatMatchesSearch(chat, matcher)),
        'every row has a hit to highlight'
      )
      .toBe(true);

    type('notch tint  ');
    expect
      .soft(shown(), 'same search text: no flicker')
      .toEqual({ ...idle, ids: ['notch', 'drawer'] });
    await wait(CHAT_SEARCH_DEBOUNCE_MS);
    expect.soft(engine.requests, 'same search text: not sent again').toHaveLength(1);

    type('bulk');
    await wait(CHAT_SEARCH_DEBOUNCE_MS);
    expect.soft(shown(), 'previous answer stays up').toEqual({
      ...idle,
      ids: ['notch', 'drawer'],
      isSearching: true,
    });
    await answer();
    expect.soft(hook.current.results, 'capped at the limit').toHaveLength(CHAT_SEARCH_LIMIT);
    expect.soft(hook.current.truncated, 'more than the limit match').toBe(true);
    act(() => hook.current.removeResult('bulk0'));
    expect.soft(shown(), 'a local removal keeps the answer').toMatchObject({
      isSearching: false,
      truncated: true,
    });
    expect.soft(hook.current.results?.[0].id, 'removed row').toBe('bulk1');

    // "i" also matches "Drawer slides" and answers last; "iOS" must win
    type('i');
    await wait(CHAT_SEARCH_DEBOUNCE_MS);
    const slow = lastRequest();
    type('iOS');
    await wait(CHAT_SEARCH_DEBOUNCE_MS);
    await answer();
    await answer(slow);
    expect.soft(shown(), 'stale answer dropped').toEqual({ ...idle, ids: ['notch'] });

    type('drawer');
    await wait(CHAT_SEARCH_DEBOUNCE_MS);
    const cleared = lastRequest();
    expect.soft(cleared.text, 'in flight when cleared').toBe('drawer');
    type('');
    expect.soft(shown(), 'cleared box').toEqual(idle);
    // Typing again starts from nothing, and the cleared search's answer never lands
    type('vfs');
    expect.soft(shown(), 'typing after a clear').toEqual({ ...idle, isSearching: true });
    await answer(cleared);
    expect.soft(shown(), 'cleared answer arrives').toEqual({ ...idle, isSearching: true });
    await wait(CHAT_SEARCH_DEBOUNCE_MS);
    await answer();
    expect.soft(shown(), 'after a clear').toEqual({ ...idle, ids: ['vfs'] });

    type('x');
    await wait(CHAT_SEARCH_DEBOUNCE_MS);
    await fail(lastRequest(), new Error('Storage is locked'));
    expect.soft(shown(), 'failed').toEqual({ ...idle, ids: [], error: 'Storage is locked' });
    type('xy');
    await wait(CHAT_SEARCH_DEBOUNCE_MS);
    await fail(lastRequest(), 'offline');
    expect.soft(shown(), 'failed with a non-Error').toEqual({ ...idle, ids: [], error: 'offline' });
    type('xyz');
    await wait(CHAT_SEARCH_DEBOUNCE_MS);
    const staleFailure = lastRequest();
    type('xyzw');
    await wait(CHAT_SEARCH_DEBOUNCE_MS);
    await fail(staleFailure, new Error('superseded'));
    expect.soft(shown(), 'stale failure dropped').toEqual({
      ...idle,
      ids: [],
      isSearching: true,
      error: 'offline',
    });
    await answer();
    expect.soft(shown(), 'answered after failures').toEqual({ ...idle, ids: [] });
    expect.soft(engine.requests, 'one request per settled query').toHaveLength(10);
  });

  it('refreshes, follows live rows, patches locally and follows a project switch', async () => {
    storedChats = {
      p1: [row('x1', 'Fix x'), row('x2', 'Explain x'), row('x3', 'Ship x')],
      p2: [row('y1', 'x on the other project', undefined, 'p2')],
    };
    const { hook, type, switchProject, shown } = renderSearch('');

    act(() => hook.current.refresh());
    act(() => hook.current.patchResult('x1', chat => ({ ...chat, name: 'no' })));
    act(() => hook.current.removeResult('x1'));
    expect.soft(sentRequests(), 'blank: refresh sends nothing').toEqual([]);
    expect.soft(hook.current.results, 'blank: nothing to patch').toBeNull();

    type('x');
    await wait(CHAT_SEARCH_DEBOUNCE_MS);
    await answer();
    expect.soft(shown().ids, 'answered').toEqual(['x1', 'x2', 'x3']);

    // The chat was renamed elsewhere; a refresh goes out without the debounce
    storedChats.p1[2] = row('x3', 'Shipped');
    act(() => hook.current.refresh());
    expect.soft(engine.requests, 'refresh sent at once').toHaveLength(2);
    expect
      .soft(shown(), 'refreshing')
      .toMatchObject({ ids: ['x1', 'x2', 'x3'], isSearching: true });
    await answer();
    expect.soft(shown(), 'refreshed').toMatchObject({ ids: ['x1', 'x2'], isSearching: false });

    const firstRow = hook.current.results?.[0];
    act(() =>
      engine.liveRowListeners.forEach(listener =>
        listener({
          ...row('x2', 'Explain x'),
          messageCount: 9,
          contextWindowUsage: 41_213,
          totalCost: 0.5,
          costUnreliable: true,
          summary: 'Now with a summary',
          createdAt: new Date(2026, 0, 1),
          apiDefinitionId: 'api_1',
          modelId: 'model_1',
        })
      )
    );
    expect.soft(hook.current.results?.[0], 'other rows untouched').toBe(firstRow);
    expect.soft(hook.current.results?.[1], 'live row, list fields only').toEqual({
      id: 'x2',
      projectId: 'p1',
      name: 'Explain x',
      summary: 'Now with a summary',
      lastModifiedAt: new Date(2026, 0, 1),
      messageCount: 9,
      contextWindowUsage: 41_213,
      totalCost: 0.5,
      costUnreliable: true,
    });
    const afterLiveRow = hook.current.results;
    act(() =>
      engine.liveRowListeners.forEach(listener =>
        listener({
          ...row('other', 'Other'),
          createdAt: new Date(),
          apiDefinitionId: null,
          modelId: null,
        })
      )
    );
    expect.soft(hook.current.results, 'a chat outside the results').toBe(afterLiveRow);

    const liveRow = hook.current.results?.[1];
    act(() => hook.current.patchResult('x2', chat => ({ ...chat, name: 'x2, renamed' })));
    expect
      .soft(hook.current.results?.[1], 'patched row')
      .toEqual({ ...liveRow, name: 'x2, renamed' });
    expect.soft(hook.current.results?.[0], 'unpatched row').toBe(firstRow);
    act(() => hook.current.removeResult('x1'));
    expect.soft(shown(), 'removed row').toMatchObject({ ids: ['x2'], isSearching: false });
    const afterRemove = hook.current.results;
    act(() => hook.current.patchResult('gone', chat => ({ ...chat, name: 'no' })));
    act(() => hook.current.removeResult('gone'));
    expect.soft(hook.current.results, 'unknown chat ids').toBe(afterRemove);
    expect.soft(engine.requests, 'local edits send nothing').toHaveLength(2);

    // A refresh while typing pauses takes the debounced search's place
    type('ship');
    act(() => hook.current.refresh());
    await wait(CHAT_SEARCH_DEBOUNCE_MS);
    expect
      .soft(sentRequests().slice(2), 'refresh during the debounce')
      .toEqual([['p1', 'ship', CHAT_SEARCH_LIMIT]]);

    switchProject('p2', 'x');
    expect.soft(shown(), "another project's answer is hidden").toMatchObject({
      ids: null,
      isSearching: true,
    });
    await wait(CHAT_SEARCH_DEBOUNCE_MS);
    expect
      .soft(sentRequests().at(-1), 'searched in the new project')
      .toEqual(['p2', 'x', CHAT_SEARCH_LIMIT]);
    await answer();
    expect.soft(shown(), 'new project answered').toMatchObject({ ids: ['y1'], isSearching: false });
  });
});
