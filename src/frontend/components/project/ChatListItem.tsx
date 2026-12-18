import { memo } from 'react';
import { searchSnippet } from '../../../shared/protocol/chatSearch';
import type { ChatSummary } from '../../../shared/protocol/types';
import { formatChatCost, formatContextTokens } from '../../lib/chatStats';
import { formatChatExactTime, formatChatListTime } from '../../lib/chatTime';
import { DropdownMenu, DropdownMenuItem, DropdownMenuSeparator } from '../ui/DropdownMenu';
import HighlightedText from '../ui/HighlightedText';

interface ChatListItemProps {
  chat: ChatSummary;
  /** An agent loop is running on this chat: green breathing border */
  isRunning: boolean;
  isPinned: boolean;
  /** The active search: hits are marked, and line 2 starts near the first one */
  matcher: RegExp | null;
  // Memoized row: the parent must pass stable callbacks
  onNavigate: (chatId: string) => void;
  onTogglePin: (chatId: string, pinned: boolean) => void;
  onEdit: (chatId: string) => void;
  onDelete: (chatId: string, chatName: string) => void;
}

/**
 * Line 2 while searching: the summary from near its first hit. When only the
 * title matches, far enough in that a phone cuts the hit off line 1, the
 * title from near the hit instead, so every row shows why it matched.
 */
function secondLine(chat: ChatSummary, matcher: RegExp | null): string {
  const summary = chat.summary ?? '';
  if (!matcher) return summary;
  if (summary.search(matcher) === -1) {
    const titleNearHit = searchSnippet(chat.name, matcher);
    if (titleNearHit !== chat.name) return titleNearHit;
  }
  return searchSnippet(summary, matcher);
}

/**
 * One chat in the project's list, two lines like a mail inbox: title and
 * time, then the summary and stats. The ⋯ menu sits outside the clickable
 * area so opening it doesn't open the chat.
 */
function ChatListItem({
  chat,
  isRunning,
  isPinned,
  matcher,
  onNavigate,
  onTogglePin,
  onEdit,
  onDelete,
}: ChatListItemProps) {
  const summaryLine = secondLine(chat, matcher);

  return (
    <div
      data-chat-id={chat.id}
      className={`flex items-center gap-1 rounded-lg border bg-white py-2.5 pr-1 pl-3 transition-colors ${
        isRunning ? 'animate-running-border' : 'border-gray-200 hover:border-gray-300'
      }`}
    >
      <div
        onClick={() => onNavigate(chat.id)}
        onKeyDown={e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onNavigate(chat.id);
          }
        }}
        role="button"
        tabIndex={0}
        className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 text-left"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          {isPinned && (
            <span className="shrink-0 text-xs" title="Pinned">
              <span aria-hidden="true">📌</span>
              <span className="sr-only">Pinned</span>
            </span>
          )}
          <h3 className="min-w-0 flex-1 truncate text-[15px] leading-[22px] font-semibold text-gray-900">
            <HighlightedText text={chat.name} matcher={matcher} />
          </h3>
          <time
            dateTime={chat.lastModifiedAt.toISOString()}
            title={formatChatExactTime(chat.lastModifiedAt)}
            className="shrink-0 text-xs text-gray-600 tabular-nums"
          >
            {formatChatListTime(chat.lastModifiedAt)}
          </time>
        </div>
        {isRunning && <span className="sr-only">Agent loop running.</span>}
        {/* min-h keeps a chat without a summary as tall as the others */}
        <div className="flex min-h-[18px] min-w-0 items-center gap-2">
          <p className="min-w-0 flex-1 truncate text-[13px] leading-[18px] text-gray-600">
            <HighlightedText text={summaryLine} matcher={matcher} />
          </p>
          <span className="shrink-0 text-xs text-gray-600 tabular-nums">
            {chat.messageCount ?? 0} msgs ·{' '}
            {chat.costUnreliable && (
              <span className="text-yellow-700" title="Cost calculation may be inaccurate">
                <span aria-hidden="true">~</span>
                <span className="sr-only">approximately </span>
              </span>
            )}
            {formatChatCost(chat.totalCost)}
            <span className="hidden sm:inline">
              {' · '}
              {formatContextTokens(chat.contextWindowUsage)} ctx
            </span>
          </span>
        </div>
      </div>
      <DropdownMenu label="Chat actions" icon="⋯">
        <DropdownMenuItem icon="📌" onSelect={() => onTogglePin(chat.id, !isPinned)}>
          {isPinned ? 'Unpin' : 'Pin to top'}
        </DropdownMenuItem>
        <DropdownMenuItem icon="📝" onSelect={() => onEdit(chat.id)}>
          Title &amp; summary…
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem icon="🗑️" destructive onSelect={() => onDelete(chat.id, chat.name)}>
          Delete chat…
        </DropdownMenuItem>
      </DropdownMenu>
    </div>
  );
}

export default memo(ChatListItem);
