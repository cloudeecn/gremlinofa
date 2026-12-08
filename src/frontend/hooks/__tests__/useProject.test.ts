import { act, renderHook } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useProject } from '../useProject';
import { generateUniqueId } from '../../../shared/protocol/idGenerator';
import * as alerts from '../../lib/alerts';
import type { Chat, ChatListPage, Project } from '../../../shared/protocol/types';

// Mock app actions
const mockSaveProject = vi.fn();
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

// Mock dependencies
vi.mock('../../client', () => ({
  gremlinClient: {
    getProject: vi.fn(),
    getChats: vi.fn(),
    saveChat: vi.fn(),
    deleteChat: vi.fn(),
  },
  activeLoopsStore: { onChatUpdated: vi.fn() },
}));
vi.mock('../../../shared/protocol/idGenerator');
vi.mock('../../lib/alerts');
vi.mock('../useApp', () => ({
  useAppActions: () => ({
    saveProject: mockSaveProject,
    patchProject: mockPatchProject,
    deleteProject: mockDeleteProject,
  }),
}));

import { activeLoopsStore, gremlinClient } from '../../client';

const flush = () => act(async () => {});

describe('useProject', () => {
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

  const mockChat: Chat = {
    id: 'chat_123',
    projectId: 'proj_123',
    name: 'Test Chat',
    createdAt: new Date('2024-01-01'),
    lastModifiedAt: new Date('2024-01-01'),
    apiDefinitionId: null,
    modelId: null,
    messageCount: 5,
  };

  beforeEach(() => {
    vi.clearAllMocks();

    // Default mock implementations
    vi.mocked(gremlinClient.getProject).mockResolvedValue(mockProject);
    vi.mocked(gremlinClient.getChats).mockResolvedValue({ chats: [mockChat] });
    vi.mocked(gremlinClient.saveChat).mockResolvedValue(undefined);
    vi.mocked(gremlinClient.deleteChat).mockResolvedValue(undefined);
    vi.mocked(generateUniqueId).mockReturnValue('chat_new_123');
    vi.mocked(alerts.showAlert).mockResolvedValue();
    liveRows.listeners.clear();
    vi.mocked(activeLoopsStore.onChatUpdated).mockImplementation(listener => {
      liveRows.listeners.add(listener);
      return () => liveRows.listeners.delete(listener);
    });
    // The backend's merged row: what is stored, plus the patch
    let stored = { ...mockProject };
    mockPatchProject.mockImplementation(async (_id: string, fields: Partial<Project>) => {
      stored = { ...stored, ...fields, lastUsedAt: new Date() };
      return stored;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Live chat rows', () => {
    const loaded = async () => {
      const hook = renderHook(() => useProject({ projectId: 'proj_123' }));
      await flush();
      expect(hook.result.current.isLoading).toBe(false);
      return hook;
    };

    it("replaces a listed chat's row with the relayed one", async () => {
      const { result } = await loaded();
      const live = { ...mockChat, messageCount: 9, totalCost: 0.5 };

      act(() => liveRows.emit(live));

      expect(result.current.chats).toEqual([live]);
    });

    it('ignores rows of other projects and of chats not in the list', async () => {
      const { result } = await loaded();
      const chats = result.current.chats;

      act(() => liveRows.emit({ ...mockChat, projectId: 'proj_other', messageCount: 9 }));
      act(() => liveRows.emit({ ...mockChat, id: 'chat_unlisted', messageCount: 9 }));

      expect(result.current.chats).toBe(chats);
    });

    it('keeps a row that arrived while the list was loading', async () => {
      let resolveChats: (page: ChatListPage) => void = () => {};
      vi.mocked(gremlinClient.getChats).mockReturnValue(
        new Promise(resolve => {
          resolveChats = resolve;
        })
      );
      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));
      await flush();
      expect(gremlinClient.getChats).toHaveBeenCalled();
      const live = { ...mockChat, messageCount: 9 };

      act(() => liveRows.emit(live));
      // The list was read before that update landed
      await act(async () => resolveChats({ chats: [mockChat] }));

      expect(result.current.chats).toEqual([live]);
    });

    it('listens only while mounted, and not without a chat list', async () => {
      const { unmount } = await loaded();
      expect(liveRows.listeners.size).toBe(1);
      unmount();
      expect(liveRows.listeners.size).toBe(0);

      vi.mocked(activeLoopsStore.onChatUpdated).mockClear();
      renderHook(() => useProject({ projectId: 'proj_123', withChats: false }));
      await flush();
      expect(activeLoopsStore.onChatUpdated).not.toHaveBeenCalled();
    });
  });

  describe('Chat paging', () => {
    const chat = (id: string): Chat => ({ ...mockChat, id, name: id });
    const cursor = (id: string) => `cursor-after-${id}`;

    const loadedFirstPage = async () => {
      vi.mocked(gremlinClient.getChats).mockResolvedValueOnce({
        chats: [chat('c1'), chat('c2')],
        nextCursor: cursor('c2'),
      });
      const hook = renderHook(() => useProject({ projectId: 'proj_123' }));
      await flush();
      expect(hook.result.current.isLoading).toBe(false);
      return hook;
    };

    it('reports no further pages when the first one has no cursor', async () => {
      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));
      await flush();
      expect(result.current.isLoading).toBe(false);

      expect(result.current.hasMoreChats).toBe(false);
      await act(() => result.current.loadMoreChats());
      expect(gremlinClient.getChats).toHaveBeenCalledTimes(1);
    });

    it('appends the next page and follows its cursor to the end', async () => {
      const { result } = await loadedFirstPage();
      expect(result.current.hasMoreChats).toBe(true);

      vi.mocked(gremlinClient.getChats).mockResolvedValueOnce({
        chats: [chat('c3')],
        nextCursor: cursor('c3'),
      });
      await act(() => result.current.loadMoreChats());
      expect(gremlinClient.getChats).toHaveBeenLastCalledWith('proj_123', {
        before: cursor('c2'),
      });
      expect(result.current.chats.map(c => c.id)).toEqual(['c1', 'c2', 'c3']);

      vi.mocked(gremlinClient.getChats).mockResolvedValueOnce({ chats: [chat('c4')] });
      await act(() => result.current.loadMoreChats());
      expect(gremlinClient.getChats).toHaveBeenLastCalledWith('proj_123', {
        before: cursor('c3'),
      });
      expect(result.current.chats.map(c => c.id)).toEqual(['c1', 'c2', 'c3', 'c4']);
      expect(result.current.hasMoreChats).toBe(false);
    });

    it('skips chats already listed', async () => {
      const { result } = await loadedFirstPage();
      vi.mocked(gremlinClient.getChats).mockResolvedValueOnce({
        chats: [chat('c2'), chat('c3')],
      });

      await act(() => result.current.loadMoreChats());

      expect(result.current.chats.map(c => c.id)).toEqual(['c1', 'c2', 'c3']);
    });

    it('fetches one page for overlapping calls', async () => {
      const { result } = await loadedFirstPage();
      vi.mocked(gremlinClient.getChats).mockResolvedValueOnce({ chats: [chat('c3')] });

      await act(async () => {
        await Promise.all([result.current.loadMoreChats(), result.current.loadMoreChats()]);
      });

      expect(gremlinClient.getChats).toHaveBeenCalledTimes(2);
      expect(result.current.isLoadingMoreChats).toBe(false);
    });

    it('uses the live row for a chat that changed before its page arrived', async () => {
      const { result } = await loadedFirstPage();
      const live = { ...chat('c3'), messageCount: 42 };
      act(() => liveRows.emit(live));
      vi.mocked(gremlinClient.getChats).mockResolvedValueOnce({ chats: [chat('c3')] });

      await act(() => result.current.loadMoreChats());

      expect(result.current.chats[2]).toEqual(live);
    });

    it('drops a page answered after the project changed', async () => {
      const { result, rerender } = renderHook(({ projectId }) => useProject({ projectId }), {
        initialProps: { projectId: 'proj_123' },
      });
      vi.mocked(gremlinClient.getChats).mockReset();
      vi.mocked(gremlinClient.getChats).mockResolvedValueOnce({
        chats: [chat('c1')],
        nextCursor: cursor('c1'),
      });
      rerender({ projectId: 'proj_456' });
      await flush();
      expect(result.current.hasMoreChats).toBe(true);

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

      vi.mocked(gremlinClient.getChats).mockResolvedValueOnce({ chats: [chat('other')] });
      rerender({ projectId: 'proj_789' });
      await flush();
      expect(result.current.chats.map(c => c.id)).toEqual(['other']);

      await act(async () => {
        resolveStale({ chats: [chat('stale')], nextCursor: cursor('stale') });
        await stalePage;
      });

      expect(result.current.chats.map(c => c.id)).toEqual(['other']);
      expect(result.current.hasMoreChats).toBe(false);
    });

    it('alerts and keeps the list when a page fails', async () => {
      const { result } = await loadedFirstPage();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(gremlinClient.getChats).mockRejectedValueOnce(new Error('offline'));

      await act(() => result.current.loadMoreChats());

      expect(alerts.showAlert).toHaveBeenCalledWith('Error', 'Failed to load more chats');
      expect(result.current.chats.map(c => c.id)).toEqual(['c1', 'c2']);
      expect(result.current.hasMoreChats).toBe(true);
      expect(result.current.isLoadingMoreChats).toBe(false);
    });
  });

  describe('Initial Loading', () => {
    it('should load project and chats on mount', async () => {
      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));

      expect(result.current.isLoading).toBe(true);

      await flush();
      expect(result.current.isLoading).toBe(false);

      expect(result.current.project).toEqual(mockProject);
      expect(result.current.chats).toEqual([mockChat]);
      expect(gremlinClient.getProject).toHaveBeenCalledWith('proj_123');
      expect(gremlinClient.getChats).toHaveBeenCalledWith('proj_123');
    });

    it('skips the chat list with withChats: false', async () => {
      const { result } = renderHook(() => useProject({ projectId: 'proj_123', withChats: false }));

      await flush();
      expect(result.current.isLoading).toBe(false);

      expect(result.current.project).toEqual(mockProject);
      expect(result.current.chats).toEqual([]);
      expect(gremlinClient.getChats).not.toHaveBeenCalled();
    });

    it('does not reload when the caller passes a new callbacks object each render', async () => {
      const { result, rerender } = renderHook(() =>
        useProject({ projectId: 'proj_123', callbacks: { onProjectLoaded: () => {} } })
      );

      await flush();
      expect(result.current.isLoading).toBe(false);
      rerender();
      rerender();

      expect(gremlinClient.getProject).toHaveBeenCalledTimes(1);
      expect(gremlinClient.getChats).toHaveBeenCalledTimes(1);
    });

    it('calls the latest callbacks, not the ones from the first render', async () => {
      let resolveProject: (project: Project) => void = () => {};
      vi.mocked(gremlinClient.getProject).mockReturnValue(
        new Promise(resolve => {
          resolveProject = resolve;
        })
      );
      const first = vi.fn();
      const latest = vi.fn();
      const { rerender } = renderHook(
        ({ onProjectLoaded }) =>
          useProject({ projectId: 'proj_123', callbacks: { onProjectLoaded } }),
        { initialProps: { onProjectLoaded: first } }
      );

      rerender({ onProjectLoaded: latest });
      await act(async () => resolveProject(mockProject));

      expect(latest).toHaveBeenCalledWith('proj_123', mockProject);
      expect(first).not.toHaveBeenCalled();
    });

    it('should call onProjectLoaded callback when project loads', async () => {
      const onProjectLoaded = vi.fn();

      renderHook(() =>
        useProject({
          projectId: 'proj_123',
          callbacks: { onProjectLoaded },
        })
      );

      await flush();
      expect(onProjectLoaded).toHaveBeenCalledWith('proj_123', mockProject);
    });

    it('requests the first chat page without waiting for the project', async () => {
      let resolveProject: (project: Project) => void = () => {};
      vi.mocked(gremlinClient.getProject).mockReturnValue(
        new Promise(resolve => {
          resolveProject = resolve;
        })
      );
      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));

      expect(gremlinClient.getChats).toHaveBeenCalledWith('proj_123');
      expect(result.current.project).toBeNull();

      await act(async () => resolveProject(mockProject));
      await flush();
      expect(result.current.isLoading).toBe(false);
      expect(result.current.chats).toEqual([mockChat]);
    });

    it('should handle project not found', async () => {
      vi.mocked(gremlinClient.getProject).mockResolvedValue(null);
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));

      await flush();
      expect(result.current.isLoading).toBe(false);

      expect(consoleError).toHaveBeenCalled();
      expect(alerts.showAlert).toHaveBeenCalledWith('Error', 'Failed to load project data');

      consoleError.mockRestore();
    });

    it('should cancel loading when unmounted', async () => {
      const { unmount } = renderHook(() => useProject({ projectId: 'proj_123' }));

      unmount();

      // Drain pending promises to ensure no state updates occur after unmount
      await flush();
    });
  });

  describe('createNewChat', () => {
    it('should create new chat with message', async () => {
      const onChatCreated = vi.fn();
      const { result } = renderHook(() =>
        useProject({
          projectId: 'proj_123',
          callbacks: { onChatCreated },
        })
      );

      await flush();
      expect(result.current.isLoading).toBe(false);

      let newChat: Chat | null = null;
      await act(async () => {
        newChat = await result.current.createNewChat('Hello world');
      });

      expect(newChat).toMatchObject({
        id: 'chat_new_123',
        projectId: 'proj_123',
        name: 'Hello world',
      });
      // pendingState is no longer set on the chat — the project view fires
      // gremlinClient.startLoop directly after createNewChat returns.
      expect(newChat!.pendingState).toBeUndefined();

      expect(gremlinClient.saveChat).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'chat_new_123',
        })
      );

      expect(onChatCreated).toHaveBeenCalledWith('proj_123', newChat);
      expect(result.current.chats).toContainEqual(newChat);
    });

    it('should truncate long chat names to 50 characters', async () => {
      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));

      await flush();
      expect(result.current.isLoading).toBe(false);

      const longMessage = 'A'.repeat(100);
      let newChat: Chat | null = null;
      await act(async () => {
        newChat = await result.current.createNewChat(longMessage);
      });

      expect(newChat!.name).toHaveLength(50);
      expect(newChat!.name).toBe('A'.repeat(50));
    });

    it('should support model override', async () => {
      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));

      await flush();
      expect(result.current.isLoading).toBe(false);

      let newChat: Chat | null = null;
      await act(async () => {
        newChat = await result.current.createNewChat('Test', 'api_456', 'claude-3');
      });

      expect(newChat!.apiDefinitionId).toBe('api_456');
      expect(newChat!.modelId).toBe('claude-3');
    });

    it('should reject empty messages', async () => {
      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));

      await flush();
      expect(result.current.isLoading).toBe(false);

      const newChat = await result.current.createNewChat('   ');

      expect(newChat).toBeNull();
      expect(alerts.showAlert).toHaveBeenCalledWith(
        'Error',
        'Please enter a message to start the chat'
      );
    });

    it('should reject when project not configured', async () => {
      const projectWithoutConfig: Project = {
        ...mockProject,
        apiDefinitionId: null,
        modelId: null,
      };
      vi.mocked(gremlinClient.getProject).mockResolvedValue(projectWithoutConfig);

      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));

      await flush();
      expect(result.current.isLoading).toBe(false);

      const newChat = await result.current.createNewChat('Test');

      expect(newChat).toBeNull();
      expect(alerts.showAlert).toHaveBeenCalledWith(
        'Configuration Required',
        expect.stringContaining('select an API provider and model')
      );
    });

    it('should return null when no project loaded', async () => {
      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));

      // Call before project loads
      const newChat = await result.current.createNewChat('Test');

      expect(newChat).toBeNull();
    });

    it('should handle creation errors gracefully', async () => {
      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));

      await flush();
      expect(result.current.isLoading).toBe(false);

      vi.mocked(gremlinClient.saveChat).mockRejectedValueOnce(new Error('Save failed'));

      let newChat: Chat | null = null;
      await act(async () => {
        newChat = await result.current.createNewChat('Test');
      });

      expect(newChat).toBeNull();
      expect(alerts.showAlert).toHaveBeenCalledWith(
        'Error',
        'Failed to create chat. Please try again.'
      );
    });

    it('should set isCreatingChat during creation', async () => {
      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));

      await flush();
      expect(result.current.isLoading).toBe(false);

      expect(result.current.isCreatingChat).toBe(false);

      await act(async () => {
        await result.current.createNewChat('Test');
      });

      expect(result.current.isCreatingChat).toBe(false);
    });
  });

  describe('deleteChat', () => {
    it('should delete chat from gremlinClient and state', async () => {
      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));

      await flush();
      expect(result.current.chats).toHaveLength(1);

      await act(async () => {
        await result.current.deleteChat('chat_123');
      });

      expect(gremlinClient.deleteChat).toHaveBeenCalledWith('chat_123');
      expect(result.current.chats).toHaveLength(0);
    });

    it('should handle deletion errors', async () => {
      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));

      await flush();
      expect(result.current.isLoading).toBe(false);

      vi.mocked(gremlinClient.deleteChat).mockRejectedValueOnce(new Error('Delete failed'));

      await act(async () => {
        await result.current.deleteChat('chat_123');
      });

      expect(alerts.showAlert).toHaveBeenCalledWith('Error', 'Failed to delete chat');
    });

    it('keeps both of two quick updates', async () => {
      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));
      await flush();
      expect(result.current.isLoading).toBe(false);

      // Same render, so both calls see the same `project`
      const { updateProject } = result.current;
      await act(async () => {
        await Promise.all([updateProject({ name: 'Renamed' }), updateProject({ icon: '🦊' })]);
      });

      expect(result.current.project?.name).toBe('Renamed');
      expect(result.current.project?.icon).toBe('🦊');
    });

    it('returns true once saved, and false with an alert when the save fails', async () => {
      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));
      await flush();
      expect(result.current.isLoading).toBe(false);

      let firstOk = false;
      await act(async () => {
        firstOk = await result.current.updateProject({ name: 'Saved' });
      });
      expect(firstOk).toBe(true);

      mockPatchProject.mockRejectedValueOnce(new Error('offline'));
      let secondOk = true;
      await act(async () => {
        secondOk = await result.current.updateProject({ name: 'Lost' });
      });
      expect(secondOk).toBe(false);
      expect(alerts.showAlert).toHaveBeenCalledWith('Project not saved', 'offline');
      expect(result.current.project?.name).toBe('Saved');
    });

    it('should do nothing when no project loaded', async () => {
      vi.mocked(gremlinClient.getProject).mockResolvedValue(null);

      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));

      await flush();
      expect(result.current.isLoading).toBe(false);

      await result.current.deleteChat('chat_123');

      expect(gremlinClient.deleteChat).not.toHaveBeenCalled();
    });
  });

  describe('updateProject', () => {
    it('should update project with new values', async () => {
      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));

      await flush();
      expect(result.current.isLoading).toBe(false);

      await act(async () => {
        await result.current.updateProject({
          name: 'Updated Name',
          temperature: 0.7,
        });
      });

      // Surgical patch: only the changed fields are sent (+ touch), not the
      // whole project object.
      expect(mockPatchProject).toHaveBeenCalledWith(
        'proj_123',
        expect.objectContaining({
          name: 'Updated Name',
          temperature: 0.7,
        }),
        { touch: true }
      );
      expect(result.current.project?.name).toBe('Updated Name');
    });

    it('should route cleared fields through unset so they cross the wire', async () => {
      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));

      await flush();
      expect(result.current.isLoading).toBe(false);

      await act(async () => {
        await result.current.updateProject({
          name: 'x',
          thinkingKeepTurns: undefined,
          pruneThinkingBeforeApiCall: undefined,
        });
      });

      expect(mockPatchProject).toHaveBeenCalledWith(
        'proj_123',
        expect.objectContaining({ name: 'x' }),
        {
          touch: true,
          unset: expect.arrayContaining(['thinkingKeepTurns', 'pruneThinkingBeforeApiCall']),
        }
      );
    });

    it('should omit unset when no fields are cleared', async () => {
      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));

      await flush();
      expect(result.current.isLoading).toBe(false);

      await act(async () => {
        await result.current.updateProject({ name: 'Defined Only' });
      });

      expect(mockPatchProject).toHaveBeenCalledWith(
        'proj_123',
        expect.objectContaining({ name: 'Defined Only' }),
        { touch: true }
      );
    });

    it('should update lastUsedAt timestamp', async () => {
      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));

      await flush();
      expect(result.current.isLoading).toBe(false);

      const beforeUpdate = new Date();

      await act(async () => {
        await result.current.updateProject({ name: 'New Name' });
      });

      expect(result.current.project?.lastUsedAt.getTime()).toBeGreaterThanOrEqual(
        beforeUpdate.getTime()
      );
    });

    it('should do nothing when no project loaded', async () => {
      vi.mocked(gremlinClient.getProject).mockResolvedValue(null);

      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));

      await flush();
      expect(result.current.isLoading).toBe(false);

      await result.current.updateProject({ name: 'New Name' });

      // Should not crash, just do nothing
    });
  });

  describe('deleteProject', () => {
    it('resolves only after app.deleteProject finishes', async () => {
      let finishDelete: () => void = () => {};
      mockDeleteProject.mockReturnValueOnce(
        new Promise<void>(resolve => {
          finishDelete = resolve;
        })
      );
      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));

      await flush();
      expect(result.current.isLoading).toBe(false);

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
    });

    it('rejects when app.deleteProject fails', async () => {
      mockDeleteProject.mockRejectedValueOnce(new Error('Delete failed'));
      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));

      await flush();
      expect(result.current.isLoading).toBe(false);

      await expect(result.current.deleteProject()).rejects.toThrow('Delete failed');
    });

    it('should do nothing when no project loaded', async () => {
      vi.mocked(gremlinClient.getProject).mockResolvedValue(null);

      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));

      await flush();
      expect(result.current.isLoading).toBe(false);

      await result.current.deleteProject();

      // Should not crash
    });
  });

  describe('Operation identity', () => {
    it('keeps the same functions across renders and after the project loads', async () => {
      const { result, rerender } = renderHook(() => useProject({ projectId: 'proj_123' }));
      const initial = result.current;

      await flush();
      expect(result.current.isLoading).toBe(false);
      rerender();

      expect(result.current.createNewChat).toBe(initial.createNewChat);
      expect(result.current.deleteChat).toBe(initial.deleteChat);
      expect(result.current.updateProject).toBe(initial.updateProject);
      expect(result.current.deleteProject).toBe(initial.deleteProject);
    });

    it('a function captured before the project loaded sees the loaded project', async () => {
      const { result } = renderHook(() => useProject({ projectId: 'proj_123' }));
      const deleteChatFromFirstRender = result.current.deleteChat;

      await flush();
      expect(result.current.project).not.toBeNull();
      await act(async () => {
        await deleteChatFromFirstRender('chat_123');
      });

      expect(gremlinClient.deleteChat).toHaveBeenCalledWith('chat_123');
    });
  });

  describe('Effect cleanup and re-execution', () => {
    it('should reload when projectId changes', async () => {
      const { result, rerender } = renderHook(({ projectId }) => useProject({ projectId }), {
        initialProps: { projectId: 'proj_123' },
      });

      await flush();
      expect(result.current.isLoading).toBe(false);

      expect(gremlinClient.getProject).toHaveBeenCalledWith('proj_123');

      // Change projectId
      const newProject = { ...mockProject, id: 'proj_456', name: 'New Project' };
      vi.mocked(gremlinClient.getProject).mockResolvedValue(newProject);
      vi.mocked(gremlinClient.getChats).mockResolvedValue({ chats: [] });

      rerender({ projectId: 'proj_456' });

      await flush();
      expect(gremlinClient.getProject).toHaveBeenCalledWith('proj_456');
      expect(result.current.project?.id).toBe('proj_456');
    });
  });
});
