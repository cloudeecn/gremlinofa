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
import { toChatSummary } from '../../shared/protocol/chatSummary';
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
  /** The project's pinned chats, most recently pinned first. */
  pinnedChats: ChatSummary[];
  /** The pages loaded so far, newest first, without the pinned chats. */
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
  /** Resolves false (after alerting) when the backend delete failed. */
  deleteChat: (chatId: string) => Promise<boolean>;
  /**
   * Pin or unpin a chat and move its row between the lists. `row` is for a
   * chat no loaded page holds (a search result), so pinning it can still show
   * it on top. Resolves false (after alerting) when the backend refused.
   */
  togglePin: (chatId: string, pinned: boolean, row?: ChatSummary) => Promise<boolean>;
  /**
   * Save a chat's title and summary without touching it, so it keeps its
   * place in the list. Resolves with both as stored; rejects on failure, and
   * the caller reports it.
   */
  updateChatMetadata: (
    chatId: string,
    fields: { name?: string; summary?: string },
    unset?: 'summary'[]
  ) => Promise<ChatMetadata>;
  /**
   * Patch the given fields and adopt the merged project the backend returns.
   * Resolves false (after alerting) when the save failed.
   */
  updateProject: (updates: Partial<Project>) => Promise<boolean>;
  /** Rejects when the backend delete fails. */
  deleteProject: () => Promise<void>;
}

export type ChatMetadata = Pick<ChatSummary, 'name' | 'summary'>;

/**
 * Both lists and the paging position in one state, so moving a row between
 * the lists and appending a page never see each other half-applied.
 */
interface ChatLists {
  pinned: ChatSummary[];
  /** Pinned chats are left out: each chat is listed once. */
  recent: ChatSummary[];
  nextCursor?: ChatListCursor;
  /**
   * `lastModifiedAt` of the last chat of the newest page loaded, pinned or
   * not. Pages walk strictly older than this, so an unpinned chat older than
   * it comes back with a later page.
   */
  pagedThrough?: Date;
}

const NO_CHATS: ChatLists = { pinned: [], recent: [] };

/** Apply `update` to the chat's row in whichever list holds it. */
function mapChatRow(
  lists: ChatLists,
  chatId: string,
  update: (row: ChatSummary) => ChatSummary
): ChatLists {
  const pinnedIndex = lists.pinned.findIndex(chat => chat.id === chatId);
  if (pinnedIndex >= 0) {
    const pinned = lists.pinned.slice();
    pinned[pinnedIndex] = update(pinned[pinnedIndex]);
    return { ...lists, pinned };
  }
  const recentIndex = lists.recent.findIndex(chat => chat.id === chatId);
  if (recentIndex >= 0) {
    const recent = lists.recent.slice();
    recent[recentIndex] = update(recent[recentIndex]);
    return { ...lists, recent };
  }
  return lists;
}

function pinChatRow(lists: ChatLists, chatId: string, row?: ChatSummary): ChatLists {
  const listed =
    lists.pinned.find(chat => chat.id === chatId) ?? lists.recent.find(chat => chat.id === chatId);
  const pinnedRow = listed ?? row;
  if (!pinnedRow) return lists;
  return {
    ...lists,
    pinned: [pinnedRow, ...lists.pinned.filter(chat => chat.id !== chatId)],
    recent: lists.recent.filter(chat => chat.id !== chatId),
  };
}

function unpinChatRow(lists: ChatLists, chatId: string): ChatLists {
  const row = lists.pinned.find(chat => chat.id === chatId);
  if (!row) return lists;
  const pinned = lists.pinned.filter(chat => chat.id !== chatId);
  const modifiedAt = row.lastModifiedAt.getTime();
  // A later page lists it. Inserted now, it would sit at the bottom, above
  // the newer chats that page appends.
  if (
    lists.nextCursor !== undefined &&
    lists.pagedThrough &&
    modifiedAt < lists.pagedThrough.getTime()
  ) {
    return { ...lists, pinned };
  }
  const recent = lists.recent.filter(chat => chat.id !== chatId);
  const index = recent.findIndex(chat => chat.lastModifiedAt.getTime() < modifiedAt);
  recent.splice(index < 0 ? recent.length : index, 0, row);
  return { ...lists, pinned, recent };
}

export function useProject({
  projectId,
  callbacks,
  withChats = true,
}: UseProjectProps): UseProjectReturn {
  const app = useAppActions();
  const [project, setProject] = useState<Project | null>(null);
  const [chatLists, setChatLists] = useState<ChatLists>(NO_CHATS);
  const [isLoading, setIsLoading] = useState(false);
  const [isLoadingMoreChats, setIsLoadingMoreChats] = useState(false);
  // Identifies the current load effect run; a page answered for an earlier
  // run is dropped. Holds that run's live rows too, for later pages.
  const currentLoad = useRef<{ liveRows: Map<string, ChatSummary> } | null>(null);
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
    // have been read before them. Rows are never inserted or re-sorted. The
    // relayed chat is cut down to a row, like the rows the backend sends.
    const liveRows = new Map<string, ChatSummary>();
    currentLoad.current = { liveRows };
    isFetchingMore.current = false;
    const unsubscribeLiveRows = withChats
      ? activeLoopsStore.onChatUpdated(chat => {
          if (chat.projectId !== projectId) return;
          const row = toChatSummary(chat);
          liveRows.set(chat.id, row);
          setChatLists(prev => mapChatRow(prev, chat.id, () => row));
        })
      : undefined;

    const loadProjectData = async () => {
      console.debug('[useProject] Starting load sequence for:', projectId);
      setIsLoading(true);
      // The previous project's cursor must not page this one
      setIsLoadingMoreChats(false);
      setChatLists(prev =>
        prev.nextCursor === undefined ? prev : { ...prev, nextCursor: undefined }
      );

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
        const withLiveRow = (chat: ChatSummary) => liveRows.get(chat.id) ?? chat;
        const pinned = (firstPage.pinned ?? []).map(withLiveRow);
        const pinnedIds = new Set(pinned.map(chat => chat.id));
        setChatLists({
          pinned,
          recent: firstPage.chats.filter(chat => !pinnedIds.has(chat.id)).map(withLiveRow),
          nextCursor: firstPage.nextCursor,
          pagedThrough: firstPage.chats.at(-1)?.lastModifiedAt,
        });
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
    const cursor = chatLists.nextCursor;
    if (!load || !cursor || isFetchingMore.current) return;

    isFetchingMore.current = true;
    setIsLoadingMoreChats(true);
    try {
      const page = await gremlinClient.getChats(projectId, { before: cursor });
      if (currentLoad.current !== load) return;

      // A chat modified since the earlier pages were read sorts into them
      // again; the row already listed stays where it is. Pinned rows count
      // as listed.
      setChatLists(prev => {
        const listedIds = new Set([...prev.pinned, ...prev.recent].map(chat => chat.id));
        const older = page.chats
          .filter(chat => !listedIds.has(chat.id))
          .map(chat => load.liveRows.get(chat.id) ?? chat);
        return {
          ...prev,
          recent: [...prev.recent, ...older],
          nextCursor: page.nextCursor,
          pagedThrough: page.chats.at(-1)?.lastModifiedAt ?? prev.pagedThrough,
        };
      });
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

        setChatLists(prev => ({ ...prev, recent: [toChatSummary(newChat), ...prev.recent] }));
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

  const deleteChat = useStableCallback(async (chatId: string): Promise<boolean> => {
    if (!project) return false;

    try {
      await gremlinClient.deleteChat(chatId);
      console.debug('[useProject] Chat deleted:', chatId);

      // The backend unpins it as well
      setChatLists(prev => ({
        ...prev,
        pinned: prev.pinned.filter(c => c.id !== chatId),
        recent: prev.recent.filter(c => c.id !== chatId),
      }));
      return true;
    } catch (error) {
      console.error('[useProject] Error deleting chat:', error);
      showAlert('Error', 'Failed to delete chat');
      return false;
    }
  });

  const togglePin = useStableCallback(
    async (chatId: string, pinned: boolean, row?: ChatSummary): Promise<boolean> => {
      const load = currentLoad.current;
      try {
        const merged = await gremlinClient.setChatPinned(chatId, pinned);
        if (currentLoad.current !== load) return true;
        setProject(merged);
        notifyProjectLoaded(merged.id, merged);
        setChatLists(prev => (pinned ? pinChatRow(prev, chatId, row) : unpinChatRow(prev, chatId)));
        return true;
      } catch (error) {
        console.debug('[useProject] setChatPinned failed: %o', error);
        void showAlert(
          pinned ? 'Pin failed' : 'Unpin failed',
          error instanceof Error ? error.message : String(error)
        );
        return false;
      }
    }
  );

  const updateChatMetadata = useStableCallback(
    async (
      chatId: string,
      fields: { name?: string; summary?: string },
      unset: 'summary'[] = []
    ): Promise<ChatMetadata> => {
      // No touch: editing a title shouldn't move the chat to the top
      const saved = await gremlinClient.patchChat(
        chatId,
        fields,
        unset.length > 0 ? { unset } : undefined
      );
      // Only the fields this edit owns: the stored chat may lack the
      // messageCount the list row got backfilled
      const metadata: ChatMetadata = { name: saved.name, summary: saved.summary };
      setChatLists(prev => mapChatRow(prev, chatId, chat => ({ ...chat, ...metadata })));
      return metadata;
    }
  );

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
    pinnedChats: chatLists.pinned,
    chats: chatLists.recent,
    isLoading,
    isCreatingChat,
    hasMoreChats: chatLists.nextCursor !== undefined,
    isLoadingMoreChats,
    loadMoreChats,
    createNewChat,
    deleteChat,
    togglePin,
    updateChatMetadata,
    updateProject,
    deleteProject,
  };
}
