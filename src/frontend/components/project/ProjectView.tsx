import React, {
  useEffect,
  useMemo,
  useRef,
  useState,
  useCallback,
  useId,
  useSyncExternalStore,
} from 'react';
import { useNavigate } from 'react-router-dom';
import Spinner from '../ui/Spinner';
import { useApiDefinitions } from '../../hooks/useApp';
import { useProject } from '../../hooks/useProject';
import { useChatSearch } from '../../hooks/useChatSearch';
import { getApiDefinitionIcon } from '../../lib/apiTypeUtils';
import type { ChatSummary, MessageAttachment, Project } from '../../../shared/protocol/types';
import { useAlert } from '../../hooks/useAlert';
import { useAutoGrowTextarea } from '../../hooks/useAutoGrowTextarea';
import { useImeSafeEnter } from '../../hooks/useImeSafeEnter';
import { useIsTouchDevice } from '../../hooks/useIsTouchDevice';
import { useStableCallback } from '../../hooks/useStableCallback';
import { clearDraft, useDraftPersistence } from '../../hooks/useDraftPersistence';
import { useFileDropZone } from '../../hooks/useFileDropZone';
import { clipboardAttachmentFiles, pickAttachmentFiles } from '../../lib/attachmentFiles';
import { processAttachments } from '../../lib/attachmentProcessor';
import { describeLoopStartError } from '../../lib/loopStartError';
import {
  ATTACHMENT_ACCEPT_ATTRIBUTE,
  attachmentByteSize,
  MAX_ATTACHMENTS,
} from '../../../shared/protocol/attachments';
import { generateUniqueId } from '../../../shared/protocol/idGenerator';
import { activeLoopsStore, gremlinClient } from '../../client';
import AttachmentTile from '../AttachmentTile';
import ChatTitleSummaryModal from '../chat/ChatTitleSummaryModal';
import ChatListItem from './ChatListItem';
import ModelSelector from './ModelSelector';
import ProjectNameIconModal from './ProjectNameIconModal';
import SystemPromptModal from './SystemPromptModal';
import CompactModal from './CompactModal';
import ExportProjectModal from './ExportProjectModal';
import { DropdownMenu, DropdownMenuItem, DropdownMenuSeparator } from '../ui/DropdownMenu';

/**
 * The search box survives opening a chat and coming Back (the page remounts),
 * but not the tab. Storage can be off (private modes, embedded views): then
 * the query just isn't kept.
 */
function searchStorageKey(projectId: string): string {
  return `chatSearch:${projectId}`;
}

function readStoredSearch(projectId: string): string {
  try {
    return sessionStorage.getItem(searchStorageKey(projectId)) ?? '';
  } catch {
    return '';
  }
}

function storeSearch(projectId: string, query: string): void {
  try {
    if (query) sessionStorage.setItem(searchStorageKey(projectId), query);
    else sessionStorage.removeItem(searchStorageKey(projectId));
  } catch {
    // Not kept; the box still works
  }
}

/** The ⋯ trigger of a listed chat's row. */
function findRowMenuTrigger(container: HTMLElement | null, chatId: string) {
  const rows = container?.querySelectorAll<HTMLElement>('[data-chat-id]') ?? [];
  const row = Array.from(rows).find(element => element.dataset.chatId === chatId);
  return row?.querySelector<HTMLElement>('[aria-haspopup="menu"]') ?? null;
}

function findChatRow(lists: ReadonlyArray<ChatSummary[] | null>, chatId: string) {
  for (const list of lists) {
    const row = list?.find(chat => chat.id === chatId);
    if (row) return row;
  }
  return undefined;
}

const SECTION_HEADING_CLASS =
  'px-0.5 pt-2 pb-1.5 text-xs font-semibold tracking-wide text-gray-600 uppercase';
const COMPOSER_ICON_BUTTON_CLASS =
  'flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-gray-200 text-gray-700 transition-colors hover:bg-gray-300 disabled:cursor-not-allowed disabled:bg-gray-100 disabled:text-gray-400';

interface ProjectViewProps {
  projectId: string;
  onMenuPress?: () => void;
}

export default function ProjectView({ projectId, onMenuPress }: ProjectViewProps) {
  const navigate = useNavigate();
  const apiDefinitions = useApiDefinitions();
  const { showAlert, showDestructiveConfirm } = useAlert();
  const isTouchDevice = useIsTouchDevice();
  const { onCompositionEnd, isImeEnter } = useImeSafeEnter();

  const {
    project,
    pinnedChats,
    chats,
    isLoading,
    hasMoreChats,
    isLoadingMoreChats,
    loadMoreChats,
    createNewChat,
    deleteChat: deleteProjectChat,
    togglePin,
    updateChatMetadata,
    updateProject,
  } = useProject({ projectId });

  const [searchQuery, setSearchQuery] = useState(() => readStoredSearch(projectId));
  const search = useChatSearch(projectId, searchQuery);
  const isSearchActive = search.matcher !== null;
  const searchInputRef = useRef<HTMLInputElement>(null);
  const updateSearchQuery = (query: string) => {
    setSearchQuery(query);
    storeSearch(projectId, query);
  };

  // Search results mark pinned chats too, including ones pinned in another tab
  const pinnedChatIds = project?.pinnedChatIds;
  const pinnedIds = useMemo(
    () => new Set([...(pinnedChatIds ?? []), ...pinnedChats.map(chat => chat.id)]),
    [pinnedChatIds, pinnedChats]
  );
  const pinnedHeadingId = useId();
  const recentHeadingId = useId();

  let searchStatus = '';
  if (search.isSearching) {
    searchStatus = 'Searching…';
  } else if (search.error) {
    searchStatus = `Search failed: ${search.error}`;
  } else if (search.results) {
    const count = search.results.length;
    searchStatus = search.truncated
      ? `Showing the newest ${count} matches — narrow the search`
      : `${count} ${count === 1 ? 'chat matches' : 'chats match'}`;
  }

  const vfsAdapter = useMemo(() => gremlinClient.getVfsAdapter(projectId), [projectId]);

  const activeLoops = useSyncExternalStore(
    activeLoopsStore.subscribe,
    activeLoopsStore.getSnapshot,
    activeLoopsStore.getSnapshot
  );
  const runningChatIds = useMemo(
    () => new Set(activeLoops.map(loop => loop.chatId)),
    [activeLoops]
  );

  // UI state
  const [newChatMessage, setNewChatMessage] = useState('');
  // Store processed attachments (MessageAttachment[]) instead of raw Files
  // This prevents performance issues with large HDR images
  const [attachments, setAttachments] = useState<MessageAttachment[]>([]);
  const [isProcessingAttachments, setIsProcessingAttachments] = useState(false);
  const [validationError, setValidationError] = useState<string>('');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const maxAttachments = MAX_ATTACHMENTS;

  // Covers creating the chat and starting its loop. The ref answers a second
  // Enter that arrives before the state update renders.
  const [isStarting, setIsStarting] = useState(false);
  const isStartingRef = useRef(false);
  const pendingStartRef = useRef<{
    chatId: string;
    /** What was sent: the trimmed text, or the VFS path for send-as-file */
    content: string;
    composerText: string;
    asFile: boolean;
    apiDefId: string | null;
    modelId: string | null;
  } | null>(null);

  // Draft persistence for new chat message
  useDraftPersistence({
    place: 'project-chat',
    contextId: projectId,
    value: newChatMessage,
    onChange: setNewChatMessage,
  });

  // The textarea mounts once the project has loaded with a model. Its value
  // only counts from then, so a draft restored before that still gets
  // measured when the textarea appears.
  const composerTextareaRef = useRef<HTMLTextAreaElement>(null);
  const hasComposer = Boolean(project?.apiDefinitionId && project.modelId);
  useAutoGrowTextarea(composerTextareaRef, hasComposer ? newChatMessage : '');

  const [showNameIcon, setShowNameIcon] = useState(false);
  const [showSystemPrompt, setShowSystemPrompt] = useState(false);
  const [newChatApiDefId, setNewChatApiDefId] = useState<string | null>(null);
  const [newChatModelId, setNewChatModelId] = useState<string | null>(null);
  const [showNewChatModelSelector, setShowNewChatModelSelector] = useState(false);
  const [showCompact, setShowCompact] = useState(false);
  const [showExport, setShowExport] = useState(false);

  // Reset new chat model override when project changes
  useEffect(() => {
    const resetModelOverride = () => {
      setNewChatApiDefId(null);
      setNewChatModelId(null);
    };
    resetModelOverride();
  }, [projectId]);

  // Process files immediately when added (fixes performance with large images/files)
  const handleFilesAdded = useCallback(
    async (files: File[]) => {
      setIsProcessingAttachments(true);
      try {
        const existingBytes = attachments.reduce((sum, att) => sum + attachmentByteSize(att), 0);
        const processed = await processAttachments(files, {
          maxAttachments: maxAttachments - attachments.length,
          existingBytes,
        });

        if (processed.errors.length > 0) {
          setValidationError(processed.errors.join('; '));
        }

        if (processed.attachments.length > 0) {
          setAttachments(prev => [...prev, ...processed.attachments]);
          console.debug(
            '[ProjectView] Processed and added attachments:',
            processed.attachments.length
          );
        }
      } finally {
        setIsProcessingAttachments(false);
      }
    },
    [attachments, maxAttachments]
  );

  // One entry for the 📎 picker, pasted files and dropped files
  const addFiles = (files: File[]) => {
    const { files: accepted, error } = pickAttachmentFiles(
      files,
      attachments.length,
      maxAttachments
    );
    setValidationError(error ?? '');
    if (accepted.length > 0) handleFilesAdded(accepted);
  };
  const { isDragging, dropZoneProps } = useFileDropZone(addFiles);

  // Clear validation error after 5 seconds
  useEffect(() => {
    if (validationError) {
      const timer = setTimeout(() => setValidationError(''), 5000);
      return () => clearTimeout(timer);
    }
  }, [validationError]);

  // Scrolling near the end of the list fetches the next page. The button
  // inside the sentinel covers browsers without IntersectionObserver.
  // Re-armed after each page so a sentinel still in view keeps loading.
  const chatListScrollRef = useRef<HTMLDivElement>(null);
  const loadMoreSentinelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const sentinel = loadMoreSentinelRef.current;
    if (!sentinel || isLoadingMoreChats || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting)) void loadMoreChats();
      },
      // The margin only extends a root that is the list's own scroll container
      { root: chatListScrollRef.current, rootMargin: '600px' }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
    // isSearchActive: leaving a search mounts a new sentinel
  }, [hasMoreChats, isLoadingMoreChats, loadMoreChats, chats.length, isSearchActive]);

  // Stable callbacks for memoized ChatListItem
  const handleNavigateToChat = useCallback(
    (chatId: string) => {
      navigate(`/chat/${chatId}`);
    },
    [navigate]
  );

  // Stable for the memoized rows, while each call still sees the current search
  const handleDeleteChat = useStableCallback(async (chatId: string, chatName: string) => {
    const confirmed = await showDestructiveConfirm(
      'Delete Chat',
      `Delete "${chatName}"?`,
      'Delete'
    );
    if (!confirmed) return;
    const deleted = await deleteProjectChat(chatId);
    if (!deleted || !isSearchActive) return;
    // Gone now, not once the search answers again
    search.removeResult(chatId);
    search.refresh();
  });

  // Pinning moves a row to the other section, which mounts it anew and drops
  // the focus its ⋯ had; the moved row's ⋯ takes it back. A search lists the
  // row in place, so it keeps focus there.
  const refocusMovedRow = useRef<{ chatId: string; pinned: boolean } | null>(null);
  useEffect(() => {
    const move = refocusMovedRow.current;
    if (!move || pinnedChats.some(chat => chat.id === move.chatId) !== move.pinned) return;
    refocusMovedRow.current = null;
    if (document.activeElement !== document.body) return;
    findRowMenuTrigger(chatListScrollRef.current, move.chatId)?.focus();
  }, [pinnedChats]);

  const handleTogglePin = useStableCallback(async (chatId: string, pinned: boolean) => {
    // A search can turn up a chat no loaded page holds; pinning shows it on top
    const searchRow = findChatRow([search.results], chatId);
    if (!isSearchActive) refocusMovedRow.current = { chatId, pinned };
    const changed = await togglePin(chatId, pinned, searchRow);
    if (!changed) refocusMovedRow.current = null;
    else if (isSearchActive) search.refresh();
  });

  // The row as it was when the modal opened. The modal shows the live row
  // while one exists; a save can drop it from the search results, and then
  // this copy (with the saved fields) keeps the modal open.
  const [editingChat, setEditingChat] = useState<ChatSummary | null>(null);
  const handleEditChat = useStableCallback((chatId: string) => {
    const row = findChatRow([pinnedChats, chats, search.results], chatId);
    if (row) setEditingChat(row);
  });
  const shownEditingChat = editingChat
    ? (findChatRow([pinnedChats, chats, search.results], editingChat.id) ?? editingChat)
    : null;

  const handleSaveChatMetadata = async (
    fields: { name?: string; summary?: string },
    unset: 'summary'[]
  ) => {
    if (!editingChat) return;
    const chatId = editingChat.id;
    const saved = await updateChatMetadata(chatId, fields, unset);
    const withSaved = (row: ChatSummary): ChatSummary => ({ ...row, ...saved });
    setEditingChat(prev => prev && withSaved(prev));
    if (!isSearchActive) return;
    // A chat only the search lists shows its new title now, not once the
    // search (which may decrypt the whole project) answers again
    search.patchResult(chatId, withSaved);
    search.refresh();
  };

  const handleRemoveAttachment = useCallback((id: string) => {
    setAttachments(prev => prev.filter(a => a.id !== id));
    setValidationError('');
  }, []);

  if (!project) return null;

  const handleAttachClick = () => {
    if (attachments.length >= maxAttachments) {
      setValidationError(`Maximum ${maxAttachments} attachments allowed`);
      return;
    }
    fileInputRef.current?.click();
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;
    addFiles(files);
    // Reset input so same file can be selected again
    e.target.value = '';
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const pastedFiles = clipboardAttachmentFiles(e.clipboardData);
    if (pastedFiles.length === 0) return;
    // Rich copies (a web page) carry text alongside the file: let the text paste too
    if (!e.clipboardData.getData('text/plain')) e.preventDefault();
    addFiles(pastedFiles);
  };

  /**
   * Creates the chat, starts its loop, then opens it. The composer and the
   * model override are cleared only once the loop has started: on failure
   * everything stays, and the chat already created is kept for the retry, so
   * a second attempt doesn't leave another empty chat behind.
   */
  const startNewChat = async (asFile: boolean) => {
    if (isStartingRef.current || isProcessingAttachments) return;
    const composerText = newChatMessage;
    const messageText = composerText.trim();
    if (asFile ? !messageText : !messageText && attachments.length === 0) return;
    const startAttachments = !asFile && attachments.length > 0 ? attachments : undefined;

    isStartingRef.current = true;
    setIsStarting(true);
    try {
      const pending = pendingStartRef.current;
      const retry =
        pending &&
        pending.asFile === asFile &&
        pending.composerText === composerText &&
        pending.apiDefId === newChatApiDefId &&
        pending.modelId === newChatModelId
          ? pending
          : null;

      let chatId: string;
      let content: string;
      if (retry) {
        ({ chatId, content } = retry);
      } else {
        content = messageText;
        if (asFile) {
          content = `/tmp/${generateUniqueId('tmp')}.txt`;
          await vfsAdapter.createFile(content, composerText);
        }
        const newChat = await createNewChat(
          content,
          newChatApiDefId,
          newChatModelId,
          startAttachments
        );
        if (!newChat) return;
        chatId = newChat.id;
        pendingStartRef.current = {
          chatId,
          content,
          composerText,
          asFile,
          apiDefId: newChatApiDefId,
          modelId: newChatModelId,
        };
      }

      // The backend persists the user message and drives the loop; ChatView's
      // `attachChat` subscription picks up its events on mount.
      await gremlinClient.startLoop({
        chatId,
        mode: 'send',
        content,
        attachments: startAttachments,
      });

      pendingStartRef.current = null;
      setNewChatMessage('');
      setAttachments([]);
      setValidationError('');
      clearDraft('project-chat', projectId);
      setNewChatApiDefId(null);
      setNewChatModelId(null);
      void navigate(`/chat/${chatId}`);
    } catch (err) {
      console.debug('[ProjectView] new chat did not start: %o', err);
      void showAlert('Chat not started', describeLoopStartError(err));
    } finally {
      isStartingRef.current = false;
      setIsStarting(false);
    }
  };

  const handleStartNewChat = () => startNewChat(false);
  const handleSendAsFile = () => startNewChat(true);

  const handleNewChatModelSelect = (apiDefId: string | null, modelId: string | null) => {
    setNewChatApiDefId(apiDefId);
    setNewChatModelId(modelId);
    setShowNewChatModelSelector(false);
  };

  const handleSystemPromptSave = async (value: string) => {
    const saved = await updateProject({ systemPrompt: value });
    if (saved) setShowSystemPrompt(false);
    return saved;
  };

  return (
    // The whole page takes dropped files for the new-chat composer, so a drop
    // a few pixels off the textarea doesn't navigate the browser to the file
    <div className="relative flex min-h-0 flex-1 flex-col" {...dropZoneProps}>
      {isDragging && (
        <div className="pointer-events-none absolute inset-0 z-[60] flex items-center justify-center border-4 border-dashed border-blue-400 bg-blue-50/80 text-lg font-medium text-blue-700">
          Drop files to attach
        </div>
      )}
      {/* Header with safe area */}
      <div className="border-b border-gray-200 bg-white">
        <div className="safe-area-inset-top" />
        <div className="flex h-14 items-center px-4">
          {onMenuPress && (
            <button
              onClick={onMenuPress}
              aria-label="Open menu"
              className="flex h-11 w-11 items-center justify-center text-gray-700 hover:text-gray-900 md:hidden"
            >
              <span className="text-2xl">☰</span>
            </button>
          )}
          <div className="flex min-w-0 flex-1 flex-col items-center justify-center">
            <div className="flex max-w-full items-center gap-1">
              <span className="text-lg">{project.icon || '📁'}</span>
              <h1 className="truncate text-lg font-semibold text-gray-900">{project.name}</h1>
              <button
                onClick={() => setShowNameIcon(true)}
                className="ml-1 flex h-7 w-7 shrink-0 items-center justify-center rounded text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-700"
                title="Edit project name"
              >
                <span className="text-sm">✏️</span>
              </button>
            </div>
            <span className="max-w-full truncate text-xs text-gray-500">
              {project.modelId
                ? (() => {
                    const apiDef = project.apiDefinitionId
                      ? apiDefinitions.find(d => d.id === project.apiDefinitionId)
                      : null;
                    return apiDef ? getApiDefinitionIcon(apiDef) + ' ' : '';
                  })() + project.modelId
                : 'set default model in project settings →'}
            </span>
          </div>
          <DropdownMenu label="Project menu" icon="🔧">
            <DropdownMenuItem icon="⚙️" onSelect={() => navigate(`/project/${projectId}/settings`)}>
              Project Settings
            </DropdownMenuItem>
            <DropdownMenuItem icon="📝" onSelect={() => setShowSystemPrompt(true)}>
              Project Instructions
            </DropdownMenuItem>
            <DropdownMenuItem icon="📁" onSelect={() => navigate(`/project/${projectId}/vfs`)}>
              Files
            </DropdownMenuItem>
            <DropdownMenuItem icon="🗜️" onSelect={() => setShowCompact(true)}>
              Compact Project
            </DropdownMenuItem>
            <DropdownMenuItem icon="📦" onSelect={() => setShowExport(true)}>
              Export Project
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem icon="🏠" onSelect={() => navigate('/')}>
              Home
            </DropdownMenuItem>
          </DropdownMenu>
        </div>
      </div>

      {/* Name/Icon Editor Modal */}
      <ProjectNameIconModal
        isOpen={showNameIcon}
        project={project}
        onSave={async (updatedProject: Project) => {
          // Only what the modal edits, so a stale copy can't overwrite other fields.
          const saved = await updateProject({
            name: updatedProject.name,
            icon: updatedProject.icon,
          });
          if (saved) setShowNameIcon(false);
        }}
        onCancel={() => setShowNameIcon(false)}
      />

      {/* System Prompt Modal */}
      <SystemPromptModal
        key={project.id}
        isOpen={showSystemPrompt}
        contextId={project.id}
        initialValue={project.systemPrompt || ''}
        onSave={handleSystemPromptSave}
        onCancel={() => setShowSystemPrompt(false)}
      />

      {/* Compact Project Modal */}
      <CompactModal
        isOpen={showCompact}
        onClose={() => setShowCompact(false)}
        projectId={projectId}
      />

      {/* Export Project Modal */}
      <ExportProjectModal
        isOpen={showExport}
        onClose={() => setShowExport(false)}
        projectId={projectId}
        projectName={project.name}
      />

      {/* New Chat Input Area */}
      {!hasComposer ? (
        <div className="border-b border-gray-200 bg-gray-50 p-4">
          <div className="flex flex-col items-center gap-3 py-4 text-center">
            <p className="text-sm text-gray-600">No default model configured for this project.</p>
            <button
              onClick={() => navigate(`/project/${projectId}/settings`)}
              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700"
            >
              Open Project Settings
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-1.5 border-b border-gray-200 bg-gray-50 px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-1.5 text-sm text-gray-700">
            <span className="shrink-0">New chat ·</span>
            <button
              onClick={() => setShowNewChatModelSelector(true)}
              className="min-w-0 truncate font-medium text-blue-600 hover:text-blue-700"
            >
              {(() => {
                const apiDefId = newChatApiDefId || project.apiDefinitionId;
                const apiDef = apiDefId ? apiDefinitions.find(d => d.id === apiDefId) : null;
                return apiDef ? getApiDefinitionIcon(apiDef) + ' ' : '';
              })()}
              {newChatModelId || 'default'} ▾
            </button>
          </div>

          {/* Model Selector for New Chat */}
          <ModelSelector
            isOpen={showNewChatModelSelector}
            onClose={() => setShowNewChatModelSelector(false)}
            currentApiDefinitionId={newChatApiDefId}
            currentModelId={newChatModelId}
            parentApiDefinitionId={project.apiDefinitionId}
            parentModelId={project.modelId}
            onSelect={handleNewChatModelSelect}
            title="Select Model for New Chat"
            showResetOption={true}
          />

          {/* Hidden File Input */}
          <input
            ref={fileInputRef}
            type="file"
            accept={ATTACHMENT_ACCEPT_ATTRIBUTE}
            multiple
            onChange={handleFileSelect}
            className="hidden"
          />

          {/* Staged attachment previews */}
          {(attachments.length > 0 || isProcessingAttachments) && (
            <div className="flex flex-wrap gap-2">
              {attachments.map(attachment => (
                <AttachmentTile
                  key={attachment.id}
                  attachment={attachment}
                  variant="composer"
                  onRemove={handleRemoveAttachment}
                />
              ))}
              {/* Processing indicator */}
              {isProcessingAttachments && (
                <div className="flex h-20 w-20 items-center justify-center rounded-lg border border-gray-300 bg-gray-100">
                  <div className="text-xs text-gray-500">
                    <span className="bouncing-dot">.</span>
                    <span className="bouncing-dot">.</span>
                    <span className="bouncing-dot">.</span>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Validation Error */}
          {validationError && (
            <div className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-600">
              {validationError}
            </div>
          )}

          <div className="flex items-end gap-2">
            <textarea
              ref={composerTextareaRef}
              value={newChatMessage}
              onChange={e => setNewChatMessage(e.target.value)}
              placeholder="Type your message here..."
              aria-label="New chat message"
              onPaste={handlePaste}
              readOnly={isStarting}
              rows={1}
              className="max-h-[120px] min-h-11 min-w-0 flex-1 resize-none overflow-y-auto rounded-lg border border-gray-300 bg-white px-3 py-2.5 text-base leading-snug focus:border-transparent focus:ring-2 focus:ring-blue-500 focus:outline-none md:max-h-[40dvh]"
              onCompositionEnd={onCompositionEnd}
              onKeyDown={e => {
                if (isImeEnter(e)) return;
                if (e.key === 'Enter' && !e.shiftKey && !isTouchDevice) {
                  e.preventDefault();
                  handleStartNewChat();
                }
              }}
            />

            <button
              onClick={handleAttachClick}
              disabled={
                isStarting || attachments.length >= maxAttachments || isProcessingAttachments
              }
              className={COMPOSER_ICON_BUTTON_CLASS}
              title={
                attachments.length >= maxAttachments
                  ? `Maximum ${maxAttachments} files`
                  : 'Attach files'
              }
              aria-label="Attach files"
            >
              📎
            </button>

            {/* Opt-in (Settings → Advanced), and the file needs the filesystem tool */}
            {project.showSendAsFileButton && project.enabledTools?.includes('filesystem') && (
              <button
                onClick={handleSendAsFile}
                disabled={!newChatMessage.trim() || isStarting || isProcessingAttachments}
                className={COMPOSER_ICON_BUTTON_CLASS}
                title="Send text as a VFS file"
                aria-label="Send as file"
              >
                📄
              </button>
            )}

            {/* The spinner replaces the label, so the button keeps its width */}
            <button
              onClick={handleStartNewChat}
              disabled={
                (!newChatMessage.trim() && attachments.length === 0) ||
                isStarting ||
                isProcessingAttachments
              }
              aria-label="Send"
              aria-busy={isStarting}
              title={
                isStarting
                  ? 'Creating the chat…'
                  : isProcessingAttachments
                    ? 'Processing attachments…'
                    : undefined
              }
              className="flex h-11 min-w-16 shrink-0 items-center justify-center rounded-lg bg-blue-600 px-4 font-semibold text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-gray-300"
            >
              {isStarting ? <Spinner size={16} colorClass="border-white" /> : 'Send'}
            </button>
          </div>
        </div>
      )}

      {/* Chat List. scroll-pt-24 clears the sticky search band (up to 84px
          with its status line), so a row that Shift+Tab focuses isn't
          scrolled in under it. */}
      <div
        ref={chatListScrollRef}
        className="ios-scroll flex-1 scroll-pt-24 overflow-y-auto overscroll-y-contain px-4 pb-[max(1rem,env(safe-area-inset-bottom))]"
      >
        {/* -mx-4 px-4: the white band spans the padding, so rows don't peek out beside it */}
        <div className="sticky top-0 z-10 -mx-4 bg-white px-4 pt-3 pb-2">
          <div className="flex h-11 items-center gap-2 rounded-lg border border-gray-300 bg-white pr-1 pl-3 focus-within:border-transparent focus-within:ring-2 focus-within:ring-blue-500">
            <span aria-hidden="true" className="shrink-0 text-sm">
              🔍
            </span>
            <input
              ref={searchInputRef}
              type="search"
              value={searchQuery}
              onChange={e => updateSearchQuery(e.target.value)}
              onKeyDown={e => {
                // Escape also cancels an IME conversion; that one isn't ours
                if (isImeEnter(e)) return;
                if (e.key === 'Enter' && isTouchDevice) {
                  // Results are live already: the keyboard's search key
                  // just puts the keyboard away, off the results
                  e.currentTarget.blur();
                } else if (e.key === 'Escape' && searchQuery) {
                  // Keeps any open layer from also taking this Escape
                  e.preventDefault();
                  updateSearchQuery('');
                }
              }}
              onCompositionEnd={onCompositionEnd}
              aria-label="Search chats"
              placeholder="Search titles and summaries"
              autoComplete="off"
              enterKeyHint="search"
              className="h-full min-w-0 flex-1 bg-transparent text-base text-gray-900 outline-none [&::-webkit-search-cancel-button]:hidden"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => {
                  updateSearchQuery('');
                  // The button unmounts; keyboard focus goes back to the box
                  if (!isTouchDevice) searchInputRef.current?.focus();
                }}
                aria-label="Clear search"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-gray-600 transition-colors hover:bg-gray-100 hover:text-gray-900"
              >
                ✕
              </button>
            )}
          </div>
          <p
            role="status"
            className={`mt-1 text-xs break-words empty:mt-0 ${search.error && !search.isSearching ? 'text-red-600' : 'text-gray-600'}`}
          >
            {searchStatus}
          </p>
        </div>

        {isSearchActive ? (
          search.results === null ? null : search.results.length === 0 ? (
            !search.isSearching &&
            !search.error && (
              <p className="py-12 text-center text-sm break-words text-gray-600">
                No chat title or summary contains “{searchQuery.trim()}”.
              </p>
            )
          ) : (
            <div
              className={`space-y-2 transition-opacity ${search.isSearching ? 'opacity-60' : ''}`}
            >
              {search.results.map(chat => (
                <ChatListItem
                  key={chat.id}
                  chat={chat}
                  isRunning={runningChatIds.has(chat.id)}
                  isPinned={pinnedIds.has(chat.id)}
                  matcher={search.matcher}
                  onNavigate={handleNavigateToChat}
                  onTogglePin={handleTogglePin}
                  onEdit={handleEditChat}
                  onDelete={handleDeleteChat}
                />
              ))}
            </div>
          )
        ) : (
          <>
            {pinnedChats.length > 0 && (
              <section aria-labelledby={pinnedHeadingId} className="mb-2">
                <h2 id={pinnedHeadingId} className={SECTION_HEADING_CLASS}>
                  Pinned
                </h2>
                <div className="space-y-2">
                  {pinnedChats.map(chat => (
                    <ChatListItem
                      key={chat.id}
                      chat={chat}
                      isRunning={runningChatIds.has(chat.id)}
                      isPinned
                      matcher={null}
                      onNavigate={handleNavigateToChat}
                      onTogglePin={handleTogglePin}
                      onEdit={handleEditChat}
                      onDelete={handleDeleteChat}
                    />
                  ))}
                </div>
              </section>
            )}
            <section aria-labelledby={recentHeadingId}>
              <h2 id={recentHeadingId} className={SECTION_HEADING_CLASS}>
                Recent
              </h2>
              {chats.length === 0 && isLoading ? (
                <div className="flex justify-center py-12" role="status" aria-label="Loading chats">
                  <Spinner size={24} />
                </div>
              ) : chats.length === 0 && !hasMoreChats ? (
                pinnedChats.length === 0 ? (
                  <div className="flex flex-col items-center justify-center py-12 text-center">
                    <p className="mb-2 text-base text-gray-600">No chats yet</p>
                    <p className="text-sm text-gray-500">Start a conversation by typing above</p>
                  </div>
                ) : (
                  <p className="py-6 text-center text-sm text-gray-600">
                    Every chat here is pinned
                  </p>
                )
              ) : (
                <div className="space-y-2">
                  {chats.map(chat => (
                    <ChatListItem
                      key={chat.id}
                      chat={chat}
                      isRunning={runningChatIds.has(chat.id)}
                      isPinned={false}
                      matcher={null}
                      onNavigate={handleNavigateToChat}
                      onTogglePin={handleTogglePin}
                      onEdit={handleEditChat}
                      onDelete={handleDeleteChat}
                    />
                  ))}
                  {hasMoreChats && (
                    <div ref={loadMoreSentinelRef} className="flex justify-center py-2">
                      <button
                        onClick={loadMoreChats}
                        disabled={isLoadingMoreChats}
                        className="flex items-center gap-2 rounded-lg px-4 py-2 text-sm text-gray-600 transition-colors hover:bg-gray-100 disabled:opacity-60"
                      >
                        {isLoadingMoreChats && <Spinner size={14} />}
                        {isLoadingMoreChats ? 'Loading...' : 'Load older chats'}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </section>
          </>
        )}
      </div>

      <ChatTitleSummaryModal
        isOpen={shownEditingChat !== null}
        chat={shownEditingChat}
        initialMode="view"
        onSave={handleSaveChatMetadata}
        onClose={() => setEditingChat(null)}
      />
    </div>
  );
}
