import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { activeLoopsStore, gremlinClient } from '../client';
import { compileChatSearch } from '../../shared/protocol/chatSearch';
import { toChatSummary } from '../../shared/protocol/chatSummary';
import type { ChatSummary } from '../../shared/protocol/types';
import { useStableCallback } from './useStableCallback';

/** Matches past this many come back as `truncated`. */
export const CHAT_SEARCH_LIMIT = 100;

/** How long typing has to pause before a search goes out. */
export const CHAT_SEARCH_DEBOUNCE_MS = 250;

export interface UseChatSearchReturn {
  /** Highlights hits in the rows; null while the query is blank. */
  matcher: RegExp | null;
  /** Matching chats, pinned first, then newest first; null while the query is blank. */
  results: ChatSummary[] | null;
  /** A newer query (or a refresh) hasn't been answered yet; `results` is the previous answer. */
  isSearching: boolean;
  /** More chats match than `CHAT_SEARCH_LIMIT`. */
  truncated: boolean;
  error: string | null;
  /** Search again right away, e.g. after a row was pinned, edited or deleted. */
  refresh: () => void;
  /**
   * Apply a change the user just saved to the chat's result row, so it shows
   * before the `refresh` that follows answers. No-op when the chat isn't listed.
   */
  patchResult: (chatId: string, update: (row: ChatSummary) => ChatSummary) => void;
  /** Drop a deleted chat's row ahead of the `refresh` that follows. */
  removeResult: (chatId: string) => void;
}

interface SearchAnswer {
  projectId: string;
  searchText: string;
  chats: ChatSummary[];
  truncated: boolean;
  error: string | null;
}

/**
 * Searches a project's chat titles and summaries as the query changes. The
 * engine runs the search (names and summaries are encrypted at rest); this
 * hook debounces it, drops answers to superseded queries, and keeps running
 * chats' rows live.
 */
export function useChatSearch(projectId: string, query: string): UseChatSearchReturn {
  // Whitespace runs match any whitespace run, so "a  b" and "a b" are one
  // search. The engine gets this text and compiles the same matcher.
  const searchText = query.trim().replace(/\s+/gu, ' ');
  const matcher = useMemo(() => compileChatSearch(searchText), [searchText]);

  const [answer, setAnswer] = useState<SearchAnswer | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const requestSeq = useRef(0);
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // A cleared box ends the search: the next query starts from no results
  // rather than flashing the old ones
  if (!searchText && (answer !== null || isLoading)) {
    setAnswer(null);
    setIsLoading(false);
  }

  const runSearch = useCallback((forProject: string, text: string) => {
    const seq = ++requestSeq.current;
    setIsLoading(true);
    gremlinClient.searchChats(forProject, text, { limit: CHAT_SEARCH_LIMIT }).then(
      found => {
        if (requestSeq.current !== seq) return;
        setAnswer({
          projectId: forProject,
          searchText: text,
          chats: found.chats,
          truncated: found.truncated,
          error: null,
        });
        setIsLoading(false);
      },
      (error: unknown) => {
        if (requestSeq.current !== seq) return;
        console.debug('[useChatSearch] search failed: %o', error);
        setAnswer({
          projectId: forProject,
          searchText: text,
          chats: [],
          truncated: false,
          error: error instanceof Error ? error.message : String(error),
        });
        setIsLoading(false);
      }
    );
  }, []);

  useEffect(() => {
    // Whatever is in flight answers a query that is no longer in the box
    requestSeq.current++;
    if (!searchText) return;
    const timer = setTimeout(() => runSearch(projectId, searchText), CHAT_SEARCH_DEBOUNCE_MS);
    debounceTimer.current = timer;
    return () => clearTimeout(timer);
  }, [projectId, searchText, runSearch]);

  const patchResult = useCallback(
    (chatId: string, update: (row: ChatSummary) => ChatSummary) =>
      setAnswer(prev => {
        const index = prev?.chats.findIndex(row => row.id === chatId) ?? -1;
        if (!prev || index < 0) return prev;
        const chats = prev.chats.slice();
        chats[index] = update(chats[index]);
        return { ...prev, chats };
      }),
    []
  );

  const removeResult = useCallback(
    (chatId: string) =>
      setAnswer(prev => {
        if (!prev?.chats.some(row => row.id === chatId)) return prev;
        return { ...prev, chats: prev.chats.filter(row => row.id !== chatId) };
      }),
    []
  );

  useEffect(
    () => activeLoopsStore.onChatUpdated(chat => patchResult(chat.id, () => toChatSummary(chat))),
    [patchResult]
  );

  const refresh = useStableCallback(() => {
    if (!searchText) return;
    clearTimeout(debounceTimer.current);
    runSearch(projectId, searchText);
  });

  const current = answer?.projectId === projectId ? answer : null;
  return {
    matcher,
    results: searchText ? (current?.chats ?? null) : null,
    isSearching: searchText !== '' && (isLoading || current?.searchText !== searchText),
    truncated: current?.truncated ?? false,
    error: current?.error ?? null,
    refresh,
    patchResult,
    removeResult,
  };
}
