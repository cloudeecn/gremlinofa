import { act, renderHook } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useProject } from '../useProject';
import { generateUniqueId } from '../../../shared/protocol/idGenerator';
import * as alerts from '../../lib/alerts';
import { toChatSummary } from '../../../shared/protocol/chatSummary';
import type { Chat, ChatListPage, ChatSummary, Project } from '../../../shared/protocol/types';

const mockPatchProject = vi.fn();
const mockDeleteProject = vi.fn();

// Chat rows relayed by the active-loops stream
const liveRows = vi.hoisted(() => {
  const listeners = new Set<(chat: Chat) => void>();
  return {
    listeners,
    emit: (chat: Chat) => listeners.forEach(listener => listener(chat)),
  };
});

vi.mock('../../client', () => ({
  gremlinClient: {
    getProject: vi.fn(),
    getChats: vi.fn(),
    saveChat: vi.fn(),
    deleteChat: vi.fn(),
    setChatPinned: vi.fn(),
    patchChat: vi.fn(),
  },
  activeLoopsStore: { onChatUpdated: vi.fn() },
}));
vi.mock('../../../shared/protocol/idGenerator');
vi.mock('../../lib/alerts');
vi.mock('../useApp', () => ({
  useAppActions: () => ({
    patchProject: mockPatchProject,
    deleteProject: mockDeleteProject,
  }),
}));

import { activeLoopsStore, gremlinClient } from '../../client';

const flush = () => act(async () => {});
const ids = (rows: { id: string }[]) => rows.map(row => row.id);

const mockProject: Project = {
  id: 'proj_123',
  name: 'Test Project',
  icon: '📁',
  createdAt: new Date('2024-01-01'),
  lastUsedAt: new Date('2024-01-01'),
  apiDefinitionId: 'api_123',
  modelId: 'gpt-4',
  systemPrompt: 'Test prompt',
  preFillResponse: '',
  webSearchEnabled: false,
  temperature: 1.0,
  maxOutputTokens: 2048,
  enableReasoning: false,
  reasoningBudgetTokens: 2048,
};

/** Chat `c<day>`, last modified on that day of January 2020, with `day` messages. */
const chatOn = (day: number, extra: Partial<Chat> = {}): Chat => ({
  id: `c${day}`,
  projectId: 'proj_123',
  name: `Chat ${day}`,
  createdAt: new Date(2020, 0, day),
  lastModifiedAt: new Date(2020, 0, day),
  apiDefinitionId: null,
  modelId: null,
  messageCount: day,
  ...extra,
});

/**
 * One project's chats as the engine stores and pages them: newest first,
 * `pageSize` per page, pinned chats listed in their own place too, and the
 * pinned rows (in pin order) on the first page. Stored chats lack the
 * message count that list rows get backfilled, as in the engine.
 *
 * `view()` is the oracle: every pinned chat in pin order, then every other
 * chat down to the oldest one the pages have reached, newest first.
 */
function createProjectBackend(chats: Chat[], pinnedChatIds: string[], pageSize: number) {
  const stored = new Map<string, Chat>();
  const messageCounts = new Map<string, number | undefined>();
  for (const { messageCount, ...chat } of chats) {
    stored.set(chat.id, chat);
    messageCounts.set(chat.id, messageCount);
  }
  let project: Project = { ...mockProject, pinnedChatIds };
  let served: { through?: Date; more: boolean } = { more: false };
  let refusal: Error | null = null;
  const refuse = () => {
    const err = refusal;
    refusal = null;
    if (err) throw err;
  };

  const listRow = (chat: Chat): ChatSummary =>
    toChatSummary({ ...chat, messageCount: messageCounts.get(chat.id) });
  const newestFirst = () =>
    [...stored.values()].sort((a, b) => b.lastModifiedAt.getTime() - a.lastModifiedAt.getTime());
  const pinnedRows = () =>
    (project.pinnedChatIds ?? []).flatMap(id => {
      const chat = stored.get(id);
      return chat ? [listRow(chat)] : [];
    });
  const unpin = (chatId: string) =>
    (project.pinnedChatIds ?? []).filter(pinnedId => pinnedId !== chatId);

  vi.mocked(gremlinClient.getProject).mockImplementation(async () => ({ ...project }));
  vi.mocked(gremlinClient.getChats).mockImplementation(async (_projectId, page) => {
    refuse();
    const before = page?.before ? Number(page.before) : Infinity;
    const older = newestFirst().filter(chat => chat.lastModifiedAt.getTime() < before);
    const chatsOnPage = older.slice(0, pageSize);
    const last = chatsOnPage.at(-1);
    served = { through: last?.lastModifiedAt ?? served.through, more: older.length > pageSize };
    return {
      chats: chatsOnPage.map(listRow),
      ...(served.more && last ? { nextCursor: String(last.lastModifiedAt.getTime()) } : {}),
      ...(page?.before ? {} : { pinned: pinnedRows() }),
    };
  });
  vi.mocked(gremlinClient.setChatPinned).mockImplementation(async (chatId, pinned) => {
    refuse();
    if (!stored.has(chatId)) throw new Error('Chat not found');
    project = { ...project, pinnedChatIds: pinned ? [chatId, ...unpin(chatId)] : unpin(chatId) };
    return { ...project };
  });
  vi.mocked(gremlinClient.patchChat).mockImplementation(async (chatId, fields, opts) => {
    refuse();
    const chat: Chat = { ...stored.get(chatId)!, ...fields };
    for (const key of opts?.unset ?? []) delete chat[key];
    if (opts?.touch) chat.lastModifiedAt = new Date();
    stored.set(chatId, chat);
    return { ...chat };
  });
  vi.mocked(gremlinClient.deleteChat).mockImplementation(async chatId => {
    refuse();
    stored.delete(chatId);
    project = { ...project, pinnedChatIds: unpin(chatId) };
  });
  vi.mocked(gremlinClient.saveChat).mockImplementation(async chat => {
    refuse();
    stored.set(chat.id, chat);
  });

  return {
    has: (chatId: string) => stored.has(chatId),
    view() {
      const pinnedIds = project.pinnedChatIds ?? [];
      const reached = (chat: Chat) =>
        !served.more || chat.lastModifiedAt.getTime() >= served.through!.getTime();
      return {
        project,
        pinned: pinnedRows(),
        recent: newestFirst()
          .filter(chat => !pinnedIds.includes(chat.id) && reached(chat))
          .map(listRow),
        hasMore: served.more,
      };
    },
    /** The row a search would hand back for this chat. */
    row: (chatId: string) => listRow(stored.get(chatId)!),
    refuseNext(err: Error) {
      refusal = err;
    },
  };
}

describe('useProject', () => {
  beforeEach(() => {
    // Reset, not clear: a fake backend's implementations must not reach the next test
    vi.resetAllMocks();
    vi.mocked(gremlinClient.getProject).mockResolvedValue(mockProject);
    vi.mocked(gremlinClient.getChats).mockResolvedValue({ chats: [chatOn(1)] });
    vi.mocked(generateUniqueId).mockReturnValue('chat_new_123');
    vi.mocked(alerts.showAlert).mockResolvedValue();
    liveRows.listeners.clear();
    vi.mocked(activeLoopsStore.onChatUpdated).mockImplementation(listener => {
      liveRows.listeners.add(listener);
      return () => liveRows.listeners.delete(listener);
    });
    // The backend's merged row: what is stored, plus the patch
    let storedProject = { ...mockProject };
    mockPatchProject.mockImplementation(async (_id: string, fields: Partial<Project>) => {
      storedProject = { ...storedProject, ...fields, lastUsedAt: new Date() };
      return storedProject;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps the pinned and recent lists equal to what the backend holds, through every list action', async () => {
    const backend = createProjectBackend(
      Array.from({ length: 10 }, (_, i) => {
        const day = 10 - i;
        if (day === 9) return chatOn(day, { summary: 'Pinned summary' });
        if (day === 7) return chatOn(day, { summary: 'Old summary' });
        return chatOn(day);
      }),
      ['c8', 'c7', 'c5', 'c2'],
      4
    );
    const onChatCreated = vi.fn();
    const onProjectLoaded = vi.fn();
    const { result } = renderHook(() =>
      useProject({ projectId: 'proj_123', callbacks: { onChatCreated, onProjectLoaded } })
    );
    expect(result.current.isLoading).toBe(true);
    await flush();
    expect(result.current.isLoading).toBe(false);
    expect(gremlinClient.getProject).toHaveBeenCalledWith('proj_123');
    expect(gremlinClient.getChats).toHaveBeenCalledWith('proj_123');

    const matchesBackend = (label: string) => {
      const view = backend.view();
      expect.soft(result.current.pinnedChats, `${label}: pinned`).toEqual(view.pinned);
      expect.soft(result.current.chats, `${label}: recent`).toEqual(view.recent);
      expect.soft(result.current.hasMoreChats, `${label}: more`).toBe(view.hasMore);
      // deleteChat doesn't reload the project, so only ids naming a chat must match
      const project = result.current.project!;
      const pinnedChatIds = project.pinnedChatIds?.filter(backend.has);
      expect.soft({ ...project, pinnedChatIds }, `${label}: project`).toEqual(view.project);
      expect.soft(result.current.isLoadingMoreChats, `${label}: paging`).toBe(false);
    };
    // Pinned chats come apart from the page that lists them too; the page ends at pinned c7
    matchesBackend('first page');
    expect(ids(result.current.pinnedChats)).toEqual(['c8', 'c7', 'c5', 'c2']);
    expect(ids(result.current.chats)).toEqual(['c10', 'c9']);

    const toggle = async (chatId: string, pinned: boolean, row?: ChatSummary) => {
      onProjectLoaded.mockClear();
      let accepted: boolean | undefined;
      await act(async () => {
        accepted = await result.current.togglePin(chatId, pinned, row);
      });
      // The caller's project copy follows the pins too
      const label = `${pinned ? 'pin' : 'unpin'} ${chatId}: onProjectLoaded`;
      if (accepted) {
        expect
          .soft(onProjectLoaded, label)
          .toHaveBeenCalledWith('proj_123', backend.view().project);
      } else {
        expect.soft(onProjectLoaded, label).not.toHaveBeenCalled();
      }
      return accepted;
    };
    const alertCount = () => vi.mocked(alerts.showAlert).mock.calls.length;

    expect(await toggle('c9', true)).toBe(true);
    matchesBackend('pin c9, a listed chat');

    // A search hit no loaded page holds is pinned from the row it comes with
    expect(await toggle('c3', true, backend.row('c3'))).toBe(true);
    matchesBackend('pin c3 from a search row');

    expect(await toggle('c8', false)).toBe(true);
    matchesBackend('unpin c8, newer than where the pages stop: back in its place');

    // No older than where the pages stop, so the next page won't list it
    expect(await toggle('c7', false)).toBe(true);
    matchesBackend('unpin c7, the last chat of the page: back in its place');

    expect(await toggle('c2', false)).toBe(true);
    matchesBackend('unpin c2, older than where the pages stop: left to its page');
    expect(ids(result.current.chats)).not.toContain('c2');

    // Two overlapping calls fetch one page; the page's pinned c5 and c3 aren't listed twice
    await act(async () => {
      await Promise.all([result.current.loadMoreChats(), result.current.loadMoreChats()]);
    });
    expect(gremlinClient.getChats).toHaveBeenCalledTimes(2);
    expect(gremlinClient.getChats).toHaveBeenLastCalledWith('proj_123', {
      before: String(new Date(2020, 0, 7).getTime()),
    });
    matchesBackend('second page');

    // The pages now stop at c3, so c5 is no longer older than where they stop
    expect(await toggle('c5', false)).toBe(true);
    matchesBackend('unpin c5, within the second page: back in its place');
    expect(ids(result.current.chats)).toContain('c5');

    // No touch: an edited chat keeps its place (a touch would move it to the top)
    let saved;
    await act(async () => {
      saved = await result.current.updateChatMetadata('c7', {
        name: 'Renamed',
        summary: 'New summary',
      });
    });
    expect(saved).toEqual({ name: 'Renamed', summary: 'New summary' });
    expect(gremlinClient.patchChat).toHaveBeenLastCalledWith(
      'c7',
      { name: 'Renamed', summary: 'New summary' },
      undefined
    );
    matchesBackend('retitle c7');
    expect(result.current.chats.find(chat => chat.id === 'c7')?.messageCount).toBe(7);

    await act(async () => {
      saved = await result.current.updateChatMetadata('c9', {}, ['summary']);
    });
    expect(saved).toEqual({ name: 'Chat 9', summary: undefined });
    expect(gremlinClient.patchChat).toHaveBeenLastCalledWith('c9', {}, { unset: ['summary'] });
    matchesBackend('clear the summary of pinned c9');

    backend.refuseNext(new Error('Chat not found'));
    expect(await toggle('c10', true)).toBe(false);
    expect(alerts.showAlert).toHaveBeenLastCalledWith('Pin failed', 'Chat not found');
    matchesBackend('refused pin');

    backend.refuseNext(new Error('offline'));
    expect(await toggle('c9', false)).toBe(false);
    expect(alerts.showAlert).toHaveBeenLastCalledWith('Unpin failed', 'offline');
    matchesBackend('refused unpin');

    // The caller reports a failed save, not the hook
    const alertsBefore = alertCount();
    backend.refuseNext(new Error('offline'));
    await act(async () => {
      await expect(result.current.updateChatMetadata('c10', { name: 'Lost' })).rejects.toThrow(
        'offline'
      );
    });
    expect(alertCount()).toBe(alertsBefore);
    matchesBackend('refused title save');

    vi.spyOn(console, 'error').mockImplementation(() => {});
    backend.refuseNext(new Error('offline'));
    await act(() => result.current.loadMoreChats());
    expect(alerts.showAlert).toHaveBeenLastCalledWith('Error', 'Failed to load more chats');
    matchesBackend('refused page');

    const remove = async (chatId: string) => {
      let deleted: boolean | undefined;
      await act(async () => {
        deleted = await result.current.deleteChat(chatId);
      });
      return deleted;
    };
    // The backend unpins a deleted chat
    expect(await remove('c9')).toBe(true);
    expect(gremlinClient.deleteChat).toHaveBeenLastCalledWith('c9');
    matchesBackend('delete pinned c9');
    expect(await remove('c5')).toBe(true);
    matchesBackend('delete c5');
    backend.refuseNext(new Error('Delete failed'));
    expect(await remove('c4')).toBe(false);
    expect(alerts.showAlert).toHaveBeenLastCalledWith('Error', 'Failed to delete chat');
    matchesBackend('refused delete');

    await act(() => result.current.loadMoreChats());
    matchesBackend('last page brings c2 back');
    expect(result.current.hasMoreChats).toBe(false);
    await act(() => result.current.loadMoreChats());
    expect(gremlinClient.getChats).toHaveBeenCalledTimes(4);

    expect(await toggle('c3', false)).toBe(true);
    matchesBackend('unpin c3 with every page loaded: back in its place');

    let created: Chat | null = null;
    await act(async () => {
      created = await result.current.createNewChat('Hello world');
    });
    expect(onChatCreated).toHaveBeenCalledWith('proj_123', created);
    matchesBackend('new chat');
    // Listed as a row, like the ones the backend sends
    expect(result.current.chats[0]).toEqual(toChatSummary(created!));
    expect(result.current.chats[0]).not.toHaveProperty('createdAt');
  });

  it('relays live chat rows cut down to list rows, only for listed chats and only while mounted', async () => {
    createProjectBackend(
      [chatOn(10), chatOn(9), chatOn(8), chatOn(7), chatOn(6), chatOn(5)],
      ['c8'],
      3
    );
    // The first page is read before a running loop's update lands
    let releaseFirstPage: () => void = () => {};
    const servePage = vi.mocked(gremlinClient.getChats).getMockImplementation()!;
    vi.mocked(gremlinClient.getChats).mockImplementationOnce(async (...args) => {
      const page = await servePage(...args);
      await new Promise<void>(resolve => (releaseFirstPage = resolve));
      return page;
    });
    const { result, unmount } = renderHook(() => useProject({ projectId: 'proj_123' }));
    await flush();
    expect(liveRows.listeners.size).toBe(1);

    const running: Chat = {
      ...chatOn(10, { messageCount: 9, totalCost: 0.5 }),
      pendingState: { type: 'forkMessage', content: { message: 'big' } },
      checkpointMessageIds: ['m1'],
    };
    const pinnedEarly = chatOn(8, { messageCount: 30 });
    act(() => {
      liveRows.emit(running);
      liveRows.emit(pinnedEarly);
    });
    await act(async () => releaseFirstPage());
    expect(result.current.chats[0]).toEqual(toChatSummary(running));
    for (const field of ['pendingState', 'checkpointMessageIds', 'createdAt']) {
      expect.soft(result.current.chats[0], field).not.toHaveProperty(field);
    }
    expect(result.current.pinnedChats).toEqual([toChatSummary(pinnedEarly)]);

    const pinnedRunning: Chat = {
      ...chatOn(8, { messageCount: 40 }),
      agentConfig: { temperature: 0.2 },
    };
    const recentRunning = chatOn(9, { messageCount: 12, totalCost: 0.25 });
    act(() => {
      liveRows.emit(pinnedRunning);
      liveRows.emit(recentRunning);
    });
    expect(result.current.pinnedChats).toEqual([toChatSummary(pinnedRunning)]);
    expect(result.current.pinnedChats[0]).not.toHaveProperty('agentConfig');
    expect(result.current.chats).toEqual([toChatSummary(running), toChatSummary(recentRunning)]);

    // Rows are replaced, never inserted
    const { chats, pinnedChats } = result.current;
    act(() => liveRows.emit({ ...chatOn(9), projectId: 'proj_other', messageCount: 99 }));
    act(() => liveRows.emit({ ...chatOn(5), messageCount: 42 }));
    expect(result.current.chats).toBe(chats);
    expect(result.current.pinnedChats).toBe(pinnedChats);

    // c5's update arrived before its page did
    await act(() => result.current.loadMoreChats());
    expect(result.current.chats.at(-1)).toEqual(toChatSummary({ ...chatOn(5), messageCount: 42 }));

    unmount();
    expect(liveRows.listeners.size).toBe(0);

    // Settings needs only the project: no chat list, no live rows
    vi.mocked(gremlinClient.getChats).mockClear();
    vi.mocked(activeLoopsStore.onChatUpdated).mockClear();
    const settings = renderHook(() => useProject({ projectId: 'proj_123', withChats: false }));
    await flush();
    expect(settings.result.current.isLoading).toBe(false);
    expect(settings.result.current.project?.id).toBe('proj_123');
    expect(settings.result.current.chats).toEqual([]);
    expect(gremlinClient.getChats).not.toHaveBeenCalled();
    expect(activeLoopsStore.onChatUpdated).not.toHaveBeenCalled();
  });

  it('pages by hand-fed cursors: dedupes repeats, stops at the end, drops what an earlier project answers', async () => {
    const chat = (id: string): Chat => ({ ...chatOn(1), id, name: id });
    const cursor = (id: string) => `cursor-after-${id}`;
    vi.mocked(gremlinClient.getChats).mockResolvedValueOnce({ chats: [chat('solo')] });
    const { result, rerender } = renderHook(({ projectId }) => useProject({ projectId }), {
      initialProps: { projectId: 'proj_123' },
    });
    await flush();
    expect(result.current.hasMoreChats).toBe(false);
    await act(() => result.current.loadMoreChats());
    expect(gremlinClient.getChats).toHaveBeenCalledTimes(1);

    vi.mocked(gremlinClient.getProject).mockResolvedValue({ ...mockProject, id: 'proj_456' });
    vi.mocked(gremlinClient.getChats).mockResolvedValueOnce({
      chats: [chat('c1'), chat('c2')],
      nextCursor: cursor('c2'),
    });
    rerender({ projectId: 'proj_456' });
    await flush();
    expect(gremlinClient.getProject).toHaveBeenLastCalledWith('proj_456');
    expect(result.current.project?.id).toBe('proj_456');
    expect(ids(result.current.chats)).toEqual(['c1', 'c2']);

    // A page repeating a listed chat adds only the new ones
    vi.mocked(gremlinClient.getChats).mockResolvedValueOnce({
      chats: [chat('c2'), chat('c3')],
      nextCursor: cursor('c3'),
    });
    await act(() => result.current.loadMoreChats());
    expect(gremlinClient.getChats).toHaveBeenLastCalledWith('proj_456', { before: cursor('c2') });
    expect(ids(result.current.chats)).toEqual(['c1', 'c2', 'c3']);

    let resolveStale: (page: ChatListPage) => void = () => {};
    vi.mocked(gremlinClient.getChats).mockReturnValueOnce(
      new Promise(resolve => {
        resolveStale = resolve;
      })
    );
    let stalePage: Promise<void> = Promise.resolve();
    act(() => {
      stalePage = result.current.loadMoreChats();
    });
    expect(gremlinClient.getChats).toHaveBeenLastCalledWith('proj_456', { before: cursor('c3') });
    expect(result.current.isLoadingMoreChats).toBe(true);
    let answerPin: (project: Project) => void = () => {};
    vi.mocked(gremlinClient.setChatPinned).mockReturnValueOnce(
      new Promise(resolve => {
        answerPin = resolve;
      })
    );
    let stalePin: Promise<boolean> = Promise.resolve(false);
    act(() => {
      stalePin = result.current.togglePin('c1', true);
    });

    // While the next project's first page loads, the earlier cursor can't page it
    let releaseFirstPage: (page: ChatListPage) => void = () => {};
    vi.mocked(gremlinClient.getChats).mockReturnValueOnce(
      new Promise(resolve => {
        releaseFirstPage = resolve;
      })
    );
    vi.mocked(gremlinClient.getProject).mockResolvedValue({ ...mockProject, id: 'proj_789' });
    rerender({ projectId: 'proj_789' });
    expect(result.current.hasMoreChats).toBe(false);
    expect(result.current.isLoadingMoreChats).toBe(false);
    await act(async () =>
      releaseFirstPage({ chats: [chat('other')], nextCursor: cursor('other') })
    );
    expect(ids(result.current.chats)).toEqual(['other']);

    // The earlier project's page, still in flight, doesn't hold up this one's
    vi.mocked(gremlinClient.getChats).mockResolvedValueOnce({ chats: [chat('older')] });
    await act(() => result.current.loadMoreChats());
    expect(gremlinClient.getChats).toHaveBeenLastCalledWith('proj_789', {
      before: cursor('other'),
    });

    await act(async () => {
      resolveStale({ chats: [chat('stale')], nextCursor: cursor('stale') });
      answerPin({ ...mockProject, id: 'proj_456', pinnedChatIds: ['c1'] });
      await stalePage;
      expect(await stalePin).toBe(true);
    });
    expect(ids(result.current.chats)).toEqual(['other', 'older']);
    expect(result.current.pinnedChats).toEqual([]);
    expect(result.current.project?.id).toBe('proj_789');
    expect(result.current.hasMoreChats).toBe(false);
    expect(result.current.isLoadingMoreChats).toBe(false);
  });

  describe('Initial Loading', () => {
    it('loads once per project, without reloading on new callbacks, and calls the latest ones', async () => {
      let resolveProject: (project: Project) => void = () => {};
      vi.mocked(gremlinClient.getProject).mockReturnValue(
        new Promise(resolve => {
          resolveProject = resolve;
        })
      );
      const first = vi.fn();
      const latest = vi.fn();
      const { result, rerender } = renderHook(
        ({ onProjectLoaded }) =>
          useProject({ projectId: 'proj_123', callbacks: { onProjectLoaded } }),
        { initialProps: { onProjectLoaded: first } }
      );
      // The first chat page doesn't wait for the project
      expect(gremlinClient.getChats).toHaveBeenCalledWith('proj_123');
      expect(result.current.project).toBeNull();

      rerender({ onProjectLoaded: latest });
      rerender({ onProjectLoaded: latest });
      await act(async () => resolveProject(mockProject));
      await flush();

      expect(latest).toHaveBeenCalledWith('proj_123', mockProject);
      expect(first).not.toHaveBeenCalled();
      expect(result.current.isLoading).toBe(false);
      expect(result.current.project).toEqual(mockProject);
      expect(result.current.chats).toEqual([chatOn(1)]);
      expect(gremlinClient.getProject).toHaveBeenCalledTimes(1);
      expect(gremlinClient.getChats).toHaveBeenCalledTimes(1);
    });

    it('alerts when the project is missing, and then every operation is a no-op', async () => {
      vi.mocked(gremlinClient.getProject).mockResolvedValue(null);
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));
      // Called before any project loads
      expect(await result.current.createNewChat('Test')).toBeNull();
      await flush();

      expect(result.current.isLoading).toBe(false);
      expect(consoleError).toHaveBeenCalled();
      expect(alerts.showAlert).toHaveBeenCalledWith('Error', 'Failed to load project data');
      expect(await result.current.deleteChat('chat_123')).toBe(false);
      expect(await result.current.updateProject({ name: 'New Name' })).toBe(false);
      await result.current.deleteProject();
      expect(gremlinClient.deleteChat).not.toHaveBeenCalled();
      expect(mockPatchProject).not.toHaveBeenCalled();
      expect(mockDeleteProject).not.toHaveBeenCalled();
    });

    it('drops the load answered after unmount: no callback, no alert', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      for (const loaded of [mockProject, null]) {
        vi.mocked(gremlinClient.getProject).mockResolvedValue(loaded);
        const onProjectLoaded = vi.fn();
        const { unmount } = renderHook(() =>
          useProject({ projectId: 'proj_123', callbacks: { onProjectLoaded } })
        );
        unmount();
        await flush();
        expect.soft(onProjectLoaded, loaded ? 'found' : 'missing').not.toHaveBeenCalled();
      }
      expect(gremlinClient.getProject).toHaveBeenCalledTimes(2);
      expect(alerts.showAlert).not.toHaveBeenCalled();
    });
  });

  it('creates chats from the first message, refusing empty text and an unconfigured project', async () => {
    let finishSave: () => void = () => {};
    vi.mocked(gremlinClient.saveChat).mockReturnValueOnce(
      new Promise<void>(resolve => (finishSave = resolve))
    );
    const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));
    await flush();
    const create = async (...args: Parameters<typeof result.current.createNewChat>) => {
      let created: Chat | null = null;
      await act(async () => {
        created = await result.current.createNewChat(...args);
      });
      return created as Chat | null;
    };

    let pending!: Promise<Chat | null>;
    act(() => {
      pending = result.current.createNewChat('A'.repeat(100), 'api_456', 'claude-3');
    });
    expect(result.current.isCreatingChat).toBe(true);
    await act(async () => finishSave());
    const created = await pending;
    expect(result.current.isCreatingChat).toBe(false);
    // The project view starts the loop itself; the chat carries no pending state
    expect(created).toMatchObject({
      id: 'chat_new_123',
      projectId: 'proj_123',
      name: 'A'.repeat(50),
      apiDefinitionId: 'api_456',
      modelId: 'claude-3',
    });
    expect(created!.pendingState).toBeUndefined();
    expect(gremlinClient.saveChat).toHaveBeenCalledWith(created);

    expect(await create('   ')).toBeNull();
    expect(alerts.showAlert).toHaveBeenLastCalledWith(
      'Error',
      'Please enter a message to start the chat'
    );

    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(gremlinClient.saveChat).mockRejectedValueOnce(new Error('Save failed'));
    expect(await create('Test')).toBeNull();
    expect(alerts.showAlert).toHaveBeenLastCalledWith(
      'Error',
      'Failed to create chat. Please try again.'
    );
    expect(result.current.isCreatingChat).toBe(false);

    // Clearing the model in settings, then starting a chat
    await act(() => result.current.updateProject({ apiDefinitionId: null, modelId: null }));
    expect(await create('Test')).toBeNull();
    expect(alerts.showAlert).toHaveBeenLastCalledWith(
      'Configuration Required',
      expect.stringContaining('select an API provider and model')
    );
    expect(gremlinClient.saveChat).toHaveBeenCalledTimes(2);
  });

  it('patches only the changed project fields, routes clears through unset, and keeps quick updates', async () => {
    const onProjectLoaded = vi.fn();
    const { result } = renderHook(() =>
      useProject({ projectId: 'proj_123', callbacks: { onProjectLoaded } })
    );
    await flush();
    const beforeUpdate = new Date();

    await act(() => result.current.updateProject({ name: 'Updated Name', temperature: 0.7 }));
    expect(mockPatchProject).toHaveBeenLastCalledWith(
      'proj_123',
      { name: 'Updated Name', temperature: 0.7 },
      { touch: true }
    );
    expect(result.current.project?.name).toBe('Updated Name');
    // The caller's copy gets the saved project too
    expect(onProjectLoaded).toHaveBeenLastCalledWith('proj_123', result.current.project);
    expect(result.current.project?.lastUsedAt.getTime()).toBeGreaterThanOrEqual(
      beforeUpdate.getTime()
    );

    // The JSON wire drops undefined, so a clear has to be an unset
    await act(() =>
      result.current.updateProject({
        name: 'x',
        thinkingKeepTurns: undefined,
        pruneThinkingBeforeApiCall: undefined,
      })
    );
    expect(mockPatchProject).toHaveBeenLastCalledWith(
      'proj_123',
      expect.objectContaining({ name: 'x' }),
      {
        touch: true,
        unset: ['thinkingKeepTurns', 'pruneThinkingBeforeApiCall'],
      }
    );

    // Same render, so both calls see the same `project`
    const { updateProject } = result.current;
    let saved: boolean[] = [];
    await act(async () => {
      saved = await Promise.all([
        updateProject({ name: 'Renamed' }),
        updateProject({ icon: '🦊' }),
      ]);
    });
    expect(saved).toEqual([true, true]);
    expect(result.current.project?.name).toBe('Renamed');
    expect(result.current.project?.icon).toBe('🦊');

    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockPatchProject.mockRejectedValueOnce(new Error('offline'));
    let ok = true;
    await act(async () => {
      ok = await result.current.updateProject({ name: 'Lost' });
    });
    expect(ok).toBe(false);
    expect(alerts.showAlert).toHaveBeenCalledWith('Project not saved', 'offline');
    expect(result.current.project?.name).toBe('Renamed');
  });

  it('deleteProject resolves only after the app finishes, and rejects when it fails', async () => {
    let finishDelete: () => void = () => {};
    mockDeleteProject.mockReturnValueOnce(
      new Promise<void>(resolve => {
        finishDelete = resolve;
      })
    );
    const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));
    await flush();

    let settled = false;
    const deleting = result.current.deleteProject().then(() => {
      settled = true;
    });
    expect(mockDeleteProject).toHaveBeenCalledWith('proj_123');
    await Promise.resolve();
    expect(settled).toBe(false);
    finishDelete();
    await deleting;
    expect(settled).toBe(true);

    mockDeleteProject.mockRejectedValueOnce(new Error('Delete failed'));
    await expect(result.current.deleteProject()).rejects.toThrow('Delete failed');
  });

  it('keeps operation identities across renders, and a function captured early sees the loaded project', async () => {
    const { result, rerender } = renderHook(() => useProject({ projectId: 'proj_123' }));
    const initial = result.current;
    await flush();
    rerender();

    const operations = [
      'loadMoreChats',
      'createNewChat',
      'deleteChat',
      'togglePin',
      'updateChatMetadata',
      'updateProject',
      'deleteProject',
    ] as const;
    for (const name of operations) expect.soft(result.current[name], name).toBe(initial[name]);

    await act(() => initial.deleteChat('c1'));
    expect(gremlinClient.deleteChat).toHaveBeenCalledWith('c1');
  });
});
