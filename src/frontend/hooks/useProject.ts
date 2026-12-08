import { useAppActions } from './useApp';
import { useEffect, useRef, useState } from 'react';
import { useStableCallback } from './useStableCallback';
import { activeLoopsStore, gremlinClient } from '../client';
import type {
  Chat,
  ChatListCursor,
  ChatSummary,
  MessageAttachment,
  Project,
} from '../../shared/protocol/types';
import { generateUniqueId } from '../../shared/protocol/idGenerator';
import { showAlert } from '../lib/alerts';

export interface UseProjectCallbacks {
  onProjectLoaded?: (projectId: string, project: Project) => void;
  onChatCreated?: (projectId: string, chat: Chat) => void;
}

export interface UseProjectProps {
  projectId: string;
  callbacks?: UseProjectCallbacks;
  /** Load the project's chat list too (default true). Settings only needs the project. */
  withChats?: boolean;
}

export interface UseProjectReturn {
  project: Project | null;
  /** The pages loaded so far, newest first. */
  chats: ChatSummary[];
  isLoading: boolean;
  isCreatingChat: boolean;
  /** Older chats exist beyond the loaded pages. */
  hasMoreChats: boolean;
  isLoadingMoreChats: boolean;
  /** Append the next page. No-op while one is in flight or when none is left. */
  loadMoreChats: () => Promise<void>;

  // Operations. Their identities are stable across renders, so they can be
  // handed to memoized children; each reads the project from the last commit.
  createNewChat: (
    message: string,
    apiDefId?: string | null,
    modelId?: string | null,
    attachments?: MessageAttachment[]
  ) => Promise<Chat | null>;
  deleteChat: (chatId: string) => Promise<void>;
  /**
   * Patch the given fields and adopt the merged project the backend returns.
   * Resolves false (after alerting) when the save failed.
   */
  updateProject: (updates: Partial<Project>) => Promise<boolean>;
  /** Rejects when the backend delete fails. */
  deleteProject: () => Promise<void>;
}

export function useProject({
  projectId,
  callbacks,
  withChats = true,
}: UseProjectProps): UseProjectReturn {
  const app = useAppActions();
  const [project, setProject] = useState<Project | null>(null);
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<ChatListCursor | undefined>();
  const [isLoading, setIsLoading] = useState(false);
  const [isLoadingMoreChats, setIsLoadingMoreChats] = useState(false);
  // Identifies the current load effect run; a page answered for an earlier
  // run is dropped. Holds that run's live rows too, for later pages.
  const currentLoad = useRef<{ liveRows: Map<string, Chat> } | null>(null);
  const isFetchingMore = useRef(false);
  const [isCreatingChat, setIsCreatingChat] = useState(false);

  // Callers pass `callbacks` inline, so its identity changes every render.
  // Stable wrappers keep the load effect keyed on what it actually loads.
  const notifyProjectLoaded = useStableCallback((id: string, loaded: Project) =>
    callbacks?.onProjectLoaded?.(id, loaded)
  );

  useEffect(() => {
    let isCancelled = false;

    // A running loop's chat rows replace the listed ones as they change. Rows
    // that arrive while getChats is in flight win over its answer, which may
    // have been read before them. Rows are never inserted or re-sorted.
    const liveRows = new Map<string, Chat>();
    currentLoad.current = { liveRows };
    isFetchingMore.current = false;
    const unsubscribeLiveRows = withChats
      ? activeLoopsStore.onChatUpdated(chat => {
          if (chat.projectId !== projectId) return;
          liveRows.set(chat.id, chat);
          setChats(prev => {
            const index = prev.findIndex(c => c.id === chat.id);
            if (index < 0) return prev;
            const next = prev.slice();
            next[index] = chat;
            return next;
          });
        })
      : undefined;

    const loadProjectData = async () => {
      console.debug('[useProject] Starting load sequence for:', projectId);
      setIsLoading(true);
      // The previous project's cursor must not page this one
      setIsLoadingMoreChats(false);
      setNextCursor(undefined);

      try {
        // The first chat page only needs the id, so it doesn't wait for the
        // project. The no-op catch keeps a getProject failure from leaving
        // this request's rejection unhandled; the await below still throws.
        const firstPageRequest = withChats ? gremlinClient.getChats(projectId) : undefined;
        firstPageRequest?.catch(() => {});

        const loadedProject = await gremlinClient.getProject(projectId);
        if (!loadedProject) {
          throw new Error(`Project not found: ${projectId}`);
        }
        if (isCancelled) return;

        console.debug('[useProject] Project loaded:', loadedProject.name);
        setProject(loadedProject);
        notifyProjectLoaded(projectId, loadedProject);

        if (!firstPageRequest) return;

        const firstPage = await firstPageRequest;
        if (isCancelled) return;

        console.debug('[useProject] Chats loaded, count:', firstPage.chats.length);
        setChats(firstPage.chats.map(chat => liveRows.get(chat.id) ?? chat));
        setNextCursor(firstPage.nextCursor);
      } catch (error) {
        console.error('[useProject] Error loading project data:', error);
        if (!isCancelled) {
          showAlert('Error', 'Failed to load project data');
        }
      } finally {
        if (!isCancelled) {
          setIsLoading(false);
        }
      }
    };

    loadProjectData();

    return () => {
      isCancelled = true;
      unsubscribeLiveRows?.();
    };
  }, [projectId, withChats, notifyProjectLoaded]);

  const loadMoreChats = useStableCallback(async () => {
    const load = currentLoad.current;
    if (!load || !nextCursor || isFetchingMore.current) return;

    isFetchingMore.current = true;
    setIsLoadingMoreChats(true);
    try {
      const page = await gremlinClient.getChats(projectId, { before: nextCursor });
      if (currentLoad.current !== load) return;

      // A chat modified since the earlier pages were read sorts into them
      // again; the row already listed stays where it is.
      setChats(prev => {
        const listedIds = new Set(prev.map(chat => chat.id));
        const older = page.chats
          .filter(chat => !listedIds.has(chat.id))
          .map(chat => load.liveRows.get(chat.id) ?? chat);
        return [...prev, ...older];
      });
      setNextCursor(page.nextCursor);
    } catch (error) {
      console.error('[useProject] Error loading more chats:', error);
      if (currentLoad.current === load) {
        showAlert('Error', 'Failed to load more chats');
      }
    } finally {
      if (currentLoad.current === load) {
        isFetchingMore.current = false;
        setIsLoadingMoreChats(false);
      }
    }
  });

  const createNewChat = useStableCallback(
    async (
      message: string,
      apiDefId?: string | null,
      modelId?: string | null,
      attachments?: MessageAttachment[]
    ): Promise<Chat | null> => {
      if (!project) {
        console.warn('[useProject.createNewChat] No project loaded');
        return null;
      }

      // Validation: Check if API and model are configured
      if (!project.apiDefinitionId || !project.modelId) {
        showAlert(
          'Configuration Required',
          'Please select an API provider and model for this project before starting a chat.'
        );
        return null;
      }

      const messageText = message.trim();
      if (!messageText && !attachments?.length) {
        showAlert('Error', 'Please enter a message to start the chat');
        return null;
      }

      setIsCreatingChat(true);

      try {
        // Create the chat shell. The first user message + agentic loop are
        // started by ProjectView via `gremlinClient.startLoop` *after* this
        // returns — see the "project view starts a chat by calling backend
        // and then attaches" flow. The chat itself has no pending state to
        // resolve; the backend persists the message + drives the loop, and
        // chat-view's `attachChat` picks up the live event stream.
        const newChat: Chat = {
          id: generateUniqueId('chat'),
          projectId: project.id,
          name: messageText.substring(0, 50),
          createdAt: new Date(),
          lastModifiedAt: new Date(),
          apiDefinitionId: apiDefId ?? null,
          modelId: modelId ?? null,
        };

        // Save chat
        await gremlinClient.saveChat(newChat);
        console.debug('[useProject] New chat created:', newChat.id);

        // Update local state
        setChats(prev => [newChat, ...prev]);
        callbacks?.onChatCreated?.(project.id, newChat);

        return newChat;
      } catch (error) {
        console.error('[useProject] Error creating chat:', error);
        showAlert('Error', 'Failed to create chat. Please try again.');
        return null;
      } finally {
        setIsCreatingChat(false);
      }
    }
  );

  const deleteChat = useStableCallback(async (chatId: string) => {
    if (!project) return;

    try {
      await gremlinClient.deleteChat(chatId);
      console.debug('[useProject] Chat deleted:', chatId);

      // Update local state
      setChats(prev => prev.filter(c => c.id !== chatId));
    } catch (error) {
      console.error('[useProject] Error deleting chat:', error);
      showAlert('Error', 'Failed to delete chat');
    }
  });

  const updateProject = useStableCallback(async (updates: Partial<Project>): Promise<boolean> => {
    if (!project) return false;

    try {
      // Patch only the changed fields (+ touch lastUsedAt) so edits made while
      // a loop runs in this project survive its final lastUsedAt bump.
      //
      // Optional fields cleared in the UI arrive as `undefined`. The wire (JSON
      // in server mode) drops undefined-valued keys, so a clear would be silently
      // preserved instead of applied. Route clears through `unset` — the same
      // discipline patchChat callers already follow.
      const unset = (Object.keys(updates) as (keyof Project)[]).filter(
        key => updates[key] === undefined
      );
      const merged = await app.patchProject(project.id, updates, {
        touch: true,
        ...(unset.length ? { unset } : {}),
      });
      console.debug('[useProject] Project updated');
      // The backend's row, not `{ ...project, ...updates }`: `project` is this
      // render's copy, so a second quick update would drop the first
      setProject(merged);
      notifyProjectLoaded(merged.id, merged);
      return true;
    } catch (error) {
      console.error('[useProject] Error updating project:', error);
      void showAlert(
        'Project not saved',
        error instanceof Error ? error.message : 'Failed to update project'
      );
      return false;
    }
  });

  const deleteProject = useStableCallback(async () => {
    if (!project) return;
    await app.deleteProject(projectId);
  });

  return {
    project,
    chats,
    isLoading,
    isCreatingChat,
    hasMoreChats: nextCursor !== undefined,
    isLoadingMoreChats,
    loadMoreChats,
    createNewChat,
    deleteChat,
    updateProject,
    deleteProject,
  };
}
