import React, { useState, useCallback, useRef, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useChat } from '../../hooks/useChat';
import { useApiDefinitions } from '../../hooks/useApp';
import { showAlert, showConfirm, showDestructiveConfirm } from '../../lib/alerts';
import { formatTokenGroup, messagePreviewLine, userMessageText } from '../../lib/messageFormatters';
import { clearDraft, useDraftPersistence } from '../../hooks/useDraftPersistence';
import { useFileDropZone } from '../../hooks/useFileDropZone';
import { useStableCallback } from '../../hooks/useStableCallback';
import { useViewOptions } from '../../hooks/useViewOptions';
import { processAttachments } from '../../lib/attachmentProcessor';
import { gremlinClient } from '../../client';
import { getApiDefinitionIcon } from '../../lib/apiTypeUtils';
import { hookFilePath, hookNameFromPath, hooksDir } from '../../lib/dummyHook';
import { attachmentByteSize, MAX_ATTACHMENTS } from '../../../shared/protocol/attachments';
import { hasChatAgentOverrides } from '../../../shared/protocol/types';
import type { APIType, CarriedInjection, MessageAttachment } from '../../../shared/protocol/types';
import { canUseAgy } from '../../../shared/protocol/apiDefinition';
import { getManagedLoopFollowUpLock } from '../../../shared/engine/lib/managedLoopRewind';
import { modeSupportsAttachments } from '../../../shared/engine/lib/midLoopUserMessage';
import { carriesFiles, extractCarriedInjection } from '../../../shared/protocol/carriedInjection';
import ModelSelector from '../project/ModelSelector';
import ChatSettingsPanel from './ChatSettingsPanel';
import VfsPathPickerModal from '../vfs/VfsPathPickerModal';
import { DropdownMenu, DropdownMenuItem, DropdownMenuSeparator } from '../ui/DropdownMenu';
import CarriedFilesStrip from './CarriedFilesStrip';
import ChatTitleSummaryModal from './ChatTitleSummaryModal';
import ChatInput from './ChatInput';
import MessageList from './MessageList';
import ManagedLoopTailBanner from './ManagedLoopTailBanner';
import MessageQueueTray from './MessageQueueTray';
import { agyMessageActions } from './messageActions';
import type { ChatInputHandle, MessageAction, MessageListHandle } from './types';
import MinionChatView from './MinionChatView';
import { MinionChatOverlayContext } from './MinionChatOverlayContext';

const AGY_ONLY: readonly APIType[] = ['agy'];

interface ChatViewProps {
  chatId: string;
  onMenuPress?: () => void;
}

export default function ChatView({ chatId, onMenuPress }: ChatViewProps) {
  const navigate = useNavigate();
  const [inputMessage, setInputMessage] = useState('');
  // Store processed attachments (MessageAttachment[]) instead of raw Files
  // This prevents performance issues with large HDR images
  const [attachments, setAttachments] = useState<MessageAttachment[]>([]);
  // Injected files an edited message carries into its replacement. Like
  // attachments they ride along with the next send, but only an edit adds them.
  const [carriedInjection, setCarriedInjection] = useState<CarriedInjection | null>(null);
  const [isProcessingAttachments, setIsProcessingAttachments] = useState(false);

  // Draft persistence for chat input
  useDraftPersistence({
    place: 'chatview',
    contextId: chatId,
    value: inputMessage,
    onChange: setInputMessage,
  });

  const [showModelSelector, setShowModelSelector] = useState(false);
  // Stack of open minion-chat overlays. "View Chat" inside a minion overlay
  // drills in by pushing onto this stack (a minion can itself spawn sub-minions),
  // and each layer's back/close pops one level. Empty = no overlay.
  const [minionChatStack, setMinionChatStack] = useState<string[]>([]);
  const pushMinionChat = useCallback((id: string) => {
    setMinionChatStack(stack => [...stack, id]);
  }, []);
  const minionChatOverlay = useMemo(() => ({ viewMinionChat: pushMinionChat }), [pushMinionChat]);
  // The title opens the modal in edit mode, the ⋯ menu in view mode
  const [metadataModalMode, setMetadataModalMode] = useState<'view' | 'edit' | null>(null);
  const {
    options: { disableMath },
    toggle: toggleViewOption,
  } = useViewOptions();
  const messageListRef = useRef<MessageListHandle>(null);
  const chatInputRef = useRef<ChatInputHandle>(null);
  const [showChatSettings, setShowChatSettings] = useState(false);
  const [isPickingHook, setIsPickingHook] = useState(false);
  const viewMenuButtonRef = useRef<HTMLButtonElement>(null);
  // Editing an earlier user message: the composer holds its text, and nothing
  // is deleted until the edit is sent
  const [editing, setEditing] = useState<{ messageId: string; preview: string } | null>(null);

  const { isDragging, dropZoneProps } = useFileDropZone(files =>
    chatInputRef.current?.addFiles(files)
  );

  // Get API definitions for icon display
  const apiDefinitions = useApiDefinitions();

  // Memoize callbacks to prevent unnecessary re-renders
  const handleMessagesLoaded = React.useCallback(
    (callbackChatId: string) => {
      if (callbackChatId !== chatId) {
        console.debug('[ChatView] Ignoring onMessagesLoaded for different chat');
        return;
      }
      console.debug('[ChatView] Messages loaded callback');
    },
    [chatId]
  );

  const handleMessageAppended = React.useCallback(
    (callbackChatId: string) => {
      if (callbackChatId !== chatId) {
        console.debug('[ChatView] Ignoring onMessageAppended for different chat');
        return;
      }
      console.debug('[ChatView] Message appended callback');
    },
    [chatId]
  );

  const handleMessagesRemovedOnAndAfter = React.useCallback(
    (callbackChatId: string) => {
      if (callbackChatId !== chatId) {
        console.debug('[ChatView] Ignoring onMessagesRemovedOnAndAfter for different chat');
        return;
      }
      console.debug('[ChatView] Messages removed callback');
    },
    [chatId]
  );

  const handleStreamingStart = React.useCallback(
    (callbackChatId: string) => {
      if (callbackChatId !== chatId) {
        console.debug('[ChatView] Ignoring onStreamingStart for different chat');
        return;
      }
      console.debug('[ChatView] Streaming start');
    },
    [chatId]
  );

  const handleStreamingEnd = React.useCallback(
    (callbackChatId: string) => {
      if (callbackChatId !== chatId) {
        console.debug('[ChatView] Ignoring onStreamingEnd for different chat');
        return;
      }
      console.debug('[ChatView] Streaming end');
    },
    [chatId]
  );

  const callbacks = React.useMemo(
    () => ({
      onMessagesLoaded: handleMessagesLoaded,
      onMessageAppended: handleMessageAppended,
      onMessagesRemovedOnAndAfter: handleMessagesRemovedOnAndAfter,
      onStreamingStart: handleStreamingStart,
      onStreamingEnd: handleStreamingEnd,
    }),
    [
      handleMessagesLoaded,
      handleMessageAppended,
      handleMessagesRemovedOnAndAfter,
      handleStreamingStart,
      handleStreamingEnd,
    ]
  );

  // Initialize useChat hook
  const {
    chat,
    project,
    messages,
    isLoading,
    loopPhase,
    showContinueBanner,
    tokenUsage,
    minionTokenUsage,
    currentApiDefId,
    currentModelId,
    parentApiDefId,
    parentModelId,
    streamingGroups,
    unresolvedToolCalls,
    softStopRequested,
    isLockedByIncompleteTail,
    snapshotLoading,
    queuedMessages,
    queuePaused,
    queuePauseReason,
    resolvedMidLoopMode,
    sendMessage,
    sendEditedMessage,
    editMessage,
    rollbackBeforeMessage,
    forkChat,
    overrideModel,
    updateAgentConfig,
    setActiveHook,
    updateChatMetadata,
    isPinned,
    setPinned,
    resolvePendingToolCalls,
    rollbackToMessage,
    requestSoftStop,
    continueAfterToolStop,
    enqueueMessage,
    updateQueuedMessage,
    removeQueuedMessage,
    clearMessageQueue,
    resumeMessageQueue,
    dummyHookStatus,
  } = useChat({
    chatId: chatId,
    callbacks,
  });

  // Keyed on the lineage fields, not `chat`: every chat_updated during a
  // stream replaces that object, and a new map would re-render every bubble
  const agySessionId = chat?.agySessionId;
  const agyForkFromSessionId = chat?.agyForkFromSessionId;
  const activeHook = chat?.activeHook;
  const actionsByMessageId = useMemo(
    () => agyMessageActions({ agySessionId, agyForkFromSessionId }, messages, 'chat'),
    [agySessionId, agyForkFromSessionId, messages]
  );

  // claude-agent / agy refuse a plain follow-up after a stopped, failed or
  // unanswered turn. Derived here rather than pushed by the backend, so a
  // model switch updates it at once.
  const apiType = apiDefinitions.find(d => d.id === currentApiDefId)?.apiType;
  const tailLock = useMemo(
    () =>
      getManagedLoopFollowUpLock(
        apiType,
        { agySessionId, agyForkFromSessionId, activeHook },
        messages
      ),
    [apiType, agySessionId, agyForkFromSessionId, activeHook, messages]
  );
  // A running loop's tail is the message it is answering
  const managedLoopLock = !snapshotLoading && loopPhase === 'idle' ? tailLock : null;
  const showIncompleteTailBanner =
    !managedLoopLock && !snapshotLoading && isLockedByIncompleteTail && messages.length > 0;

  // Handle message actions. Stable identity so MessageList/MessageBubble memo holds
  // while the handler still sees the latest messages and useChat commands.
  const handleMessageAction = useStableCallback(
    async (action: MessageAction, messageId: string) => {
      if (action === 'rollback') {
        const confirmed = await showDestructiveConfirm(
          'Roll Back',
          'This will delete all messages after this one.',
          'Roll Back'
        );
        if (confirmed) {
          await rollbackToMessage(chatId, messageId);
        }
      } else if (action === 'fork') {
        if (chat?.claudeAgentSessionId) {
          // Forking a claude-agent chat would split the SDK session. The hazard
          // itself is solved — `claudeAgentProtectedSessionIds` is exactly what
          // lets two records share an ancestor safely (see development.md) — so
          // this is now unimplemented UI rather than a hard constraint: seed the
          // protect list from the forked-at message's stamp, same as the clone.
          return;
        }
        // The backend refuses (CHAT_BUSY) to fork an agy chat mid-turn
        let forkedChat: { id: string } | null;
        try {
          forkedChat = await forkChat(chatId, messageId);
        } catch (err) {
          void showAlert('Fork failed', err instanceof Error ? err.message : String(err));
          return;
        }
        if (forkedChat) {
          navigate(`/chat/${forkedChat.id}`);
        }
      } else if (action === 'edit') {
        const message = messages.find(m => m.id === messageId);
        if (!message) return;

        // Nothing is deleted here — only the composer's unsent text is at stake
        const hasDraft =
          inputMessage.trim() !== '' || attachments.length > 0 || carriesFiles(carriedInjection);
        if (hasDraft && editing?.messageId !== messageId) {
          const replace = await showConfirm(
            'Replace your draft?',
            'The message box has unsent text. Editing this message replaces it.',
            'Replace'
          );
          if (!replace) return;
        }

        // Load attachments if the message has any (already processed MessageAttachment[])
        let loadedAttachments: MessageAttachment[] = [];
        if (message.content.attachmentIds?.length) {
          console.debug('[ChatView] Loading attachments for edit:', message.content.attachmentIds);
          loadedAttachments = await gremlinClient.getAttachments(messageId);
          console.debug('[ChatView] Loaded attachments:', loadedAttachments.length);
        }

        setInputMessage(userMessageText(message));
        setAttachments(loadedAttachments);
        setCarriedInjection(extractCarriedInjection(message.content) ?? null);
        setEditing({ messageId, preview: messagePreviewLine(message, 80) });
      }
    }
  );

  const handleCancelEdit = () => {
    setEditing(null);
    setInputMessage('');
    setAttachments([]);
    setCarriedInjection(null);
    clearDraft('chatview', chatId);
  };

  const handleRemoveCarriedFile = (side: 'before' | 'after', index: number) => {
    setCarriedInjection(current => {
      if (!current) return current;
      const next = { ...current, [side]: current[side].filter((_, i) => i !== index) };
      return carriesFiles(next) ? next : null;
    });
  };

  // Process files immediately when added (fixes performance with large images/files)
  const handleFilesAdded = useCallback(
    async (files: File[]) => {
      setIsProcessingAttachments(true);
      try {
        const existingBytes = attachments.reduce((sum, att) => sum + attachmentByteSize(att), 0);
        const processed = await processAttachments(files, {
          maxAttachments: MAX_ATTACHMENTS - attachments.length,
          existingBytes,
        });

        if (processed.errors.length > 0) {
          showAlert('Attachment Error', processed.errors.join('\n'));
        }

        if (processed.attachments.length > 0) {
          setAttachments(prev => [...prev, ...processed.attachments]);
          console.debug(
            '[ChatView] Processed and added attachments:',
            processed.attachments.length
          );
        }
      } finally {
        setIsProcessingAttachments(false);
      }
    },
    [attachments]
  );

  // Remove attachment by ID
  const handleRemoveAttachment = useCallback((id: string) => {
    setAttachments(prev => prev.filter(a => a.id !== id));
  }, []);

  const handleSendMessage = async () => {
    const messageText = inputMessage.trim();
    // An edit replaces the message the pending tool calls hang off
    const hasPendingTools = !editing && unresolvedToolCalls && unresolvedToolCalls.length > 0;

    // Allow send with empty input if there are pending tool calls
    if (
      (!messageText &&
        attachments.length === 0 &&
        !carriesFiles(carriedInjection) &&
        !hasPendingTools) ||
      isLoading ||
      isProcessingAttachments
    )
      return;

    // Validate API configuration
    if (!currentApiDefId || !currentModelId) {
      showAlert(
        'Configuration Required',
        'Please configure an API and model for this chat or project.'
      );
      return;
    }

    // Attachments are already processed (MessageAttachment[])
    const processedAttachments = attachments.length > 0 ? attachments : undefined;
    const draftText = inputMessage;
    const draftAttachments = attachments;
    const draftCarried = carriesFiles(carriedInjection) ? carriedInjection : undefined;
    const editedMessage = editing;

    clearComposer();

    if (editedMessage) {
      setEditing(null);
      setCarriedInjection(null);
      const outcome = await sendEditedMessage(
        chatId,
        editedMessage.messageId,
        messageText,
        processedAttachments,
        draftCarried
      );
      // 'truncated' keeps the files too: the follow-up plain send carries them
      if (outcome !== 'sent') restoreComposer(draftText, draftAttachments, draftCarried);
      // Only an edit whose message is still there can resume editing it
      if (outcome === 'untouched') setEditing(current => current ?? editedMessage);
      return;
    }
    // The pending-tools reply can't carry injected files, so they stay in the
    // composer. Unreachable in practice: only an edit adds them, an edit hides
    // the pending-tools path, and an edited message is never a tool result.
    let sent: boolean;
    if (hasPendingTools) {
      // User message triggers reject with the message
      sent = await resolvePendingToolCalls('stop', messageText || undefined, processedAttachments);
    } else {
      setCarriedInjection(null);
      sent = await sendMessage(chatId, messageText, processedAttachments, draftCarried);
    }
    if (!sent) restoreComposer(draftText, draftAttachments, draftCarried);
  };

  const handleQueueMessage = async () => {
    const messageText = inputMessage.trim();
    if ((!messageText && attachments.length === 0) || snapshotLoading || isProcessingAttachments) {
      return;
    }

    const processedAttachments = attachments.length > 0 ? attachments : undefined;
    const draftText = inputMessage;
    const draftAttachments = attachments;

    clearComposer(false);
    const queued = await enqueueMessage(messageText, processedAttachments);
    if (!queued) restoreComposer(draftText, draftAttachments);
  };

  /** Empties the composer for a send/queue; `restoreComposer` undoes it if the call fails. */
  const clearComposer = (jumpToLatest = true) => {
    setInputMessage('');
    setAttachments([]);
    clearDraft('chatview', chatId);
    // Sending from deep in history shows the new message and follows the reply
    if (jumpToLatest) {
      messageListRef.current?.jumpToLatest();
    }
  };

  /**
   * Puts back what a failed send took out of the composer, ahead of anything
   * typed since. The draft is saved again by the normal debounce. Carried
   * files come back only if no edit loaded others meanwhile.
   */
  const restoreComposer = (
    text: string,
    restoredAttachments: MessageAttachment[],
    restoredCarried?: CarriedInjection
  ) => {
    if (text) setInputMessage(current => (current ? `${text}\n${current}` : text));
    if (restoredAttachments.length > 0) {
      setAttachments(current => [...restoredAttachments, ...current]);
    }
    if (restoredCarried) setCarriedInjection(current => current ?? restoredCarried);
  };

  const resolvePendingToolsFromBanner = async (mode: 'stop' | 'continue') => {
    // Same guard as the composer's send: the banner buttons stay clickable
    if (isLoading || isProcessingAttachments) return;
    const draftText = inputMessage;
    const draftAttachments = attachments;
    clearComposer();
    const resolved = await resolvePendingToolCalls(
      mode,
      draftText.trim() || undefined,
      draftAttachments.length > 0 ? draftAttachments : undefined
    );
    if (!resolved) restoreComposer(draftText, draftAttachments);
  };
  const handlePendingToolReject = useStableCallback(() => resolvePendingToolsFromBanner('stop'));
  const handlePendingToolAccept = useStableCallback(() =>
    resolvePendingToolsFromBanner('continue')
  );
  const handleContinueAfterToolStop = useStableCallback(() => continueAfterToolStop());

  const handleRollBackBeforeLockedMessage = async (messageId: string) => {
    const confirmed = await showDestructiveConfirm(
      'Roll Back',
      'This will delete your last message and everything after it.',
      'Roll Back'
    );
    if (confirmed) await rollbackBeforeMessage(chatId, messageId);
  };

  const handleModelSelect = async (apiDefId: string | null, modelId: string | null) => {
    try {
      await overrideModel(chatId, apiDefId, modelId);
      setShowModelSelector(false);
    } catch (err) {
      showAlert('Model not changed', err instanceof Error ? err.message : String(err));
    }
  };

  // Hook files are read through the chat's namespace, like the loop does
  const hookNamespace = chat?.agentConfig?.namespace || undefined;
  const projectId = chat?.projectId;
  const projectVfs = useMemo(
    () => (projectId ? gremlinClient.getVfsAdapter(projectId) : null),
    [projectId]
  );

  const closeHookPicker = () => {
    setIsPickingHook(false);
    viewMenuButtonRef.current?.focus();
  };

  const handleAttachHook = async (path: string) => {
    const hookName = hookNameFromPath(path, hookNamespace);
    if (!hookName) return;
    closeHookPicker();
    try {
      await setActiveHook(hookName);
    } catch (err) {
      showAlert('Hook not attached', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDetachHook = async () => {
    try {
      await setActiveHook(null);
    } catch (err) {
      showAlert('Hook not detached', err instanceof Error ? err.message : String(err));
    }
  };

  const handleClose = () => {
    if (chat) {
      navigate(`/project/${chat.projectId}`);
    } else {
      navigate('/');
    }
  };

  if (!chat) return null;

  return (
    <MinionChatOverlayContext.Provider value={minionChatOverlay}>
      {/* The whole view takes dropped files, so a drop a few pixels off the
          composer doesn't navigate the browser to the file */}
      <div className="relative flex h-full flex-col bg-white" {...dropZoneProps}>
        {/* Header with safe area */}
        <div className="border-b border-gray-200 bg-white">
          <div className="safe-area-inset-top" />
          <div className="flex h-14 items-center px-4">
            {/* Mobile: burger menu to open sidebar */}
            {onMenuPress && (
              <button
                onClick={onMenuPress}
                aria-label="Open menu"
                className="-ml-2 flex h-11 w-11 items-center justify-center rounded-lg transition-colors hover:bg-gray-100 md:hidden"
              >
                <span className="text-2xl text-gray-700">☰</span>
              </button>
            )}
            {/* Desktop: back arrow to project */}
            <button
              onClick={handleClose}
              aria-label="Back to project"
              className={`-ml-2 flex h-11 w-11 items-center justify-center rounded-lg transition-colors hover:bg-gray-100 ${onMenuPress ? 'hidden md:flex' : ''}`}
            >
              <span className="text-2xl text-gray-700">←</span>
            </button>
            <div className="flex min-w-0 flex-1 flex-col justify-center">
              <div className="flex min-w-0 items-center gap-1">
                {isPinned && (
                  <span className="shrink-0 text-sm" title="Pinned">
                    <span aria-hidden="true">📌</span>
                    <span className="sr-only">Pinned</span>
                  </span>
                )}
                <button
                  onClick={() => setMetadataModalMode('edit')}
                  className="min-w-0 text-left transition-colors hover:text-blue-600"
                >
                  <h1 className="truncate text-lg font-semibold text-gray-900">{chat.name}</h1>
                </button>
              </div>
              <button
                onClick={() => setShowModelSelector(true)}
                className="truncate text-left text-xs text-gray-600 transition-colors hover:text-blue-600"
              >
                {(chat.apiDefinitionId !== null ||
                  chat.modelId !== null ||
                  hasChatAgentOverrides(chat)) && (
                  <span title="This chat overrides some project settings">*</span>
                )}
                {currentApiDefId &&
                  (() => {
                    const apiDef = apiDefinitions.find(d => d.id === currentApiDefId);
                    return apiDef ? getApiDefinitionIcon(apiDef) + ' ' : '';
                  })()}
                {currentModelId || 'No model'} ▼
              </button>
            </div>
            <DropdownMenu label="Chat menu" icon="⋯" buttonRef={viewMenuButtonRef}>
              <DropdownMenuItem
                checked={disableMath}
                onSelect={() => toggleViewOption('disableMath')}
              >
                Disable Math
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              {/* A running loop keeps the hook it started with */}
              <DropdownMenuItem
                icon="✨"
                disabled={loopPhase !== 'idle'}
                onSelect={() => setIsPickingHook(true)}
              >
                {chat.activeHook ? 'Change Hook…' : 'Attach Hook…'}
              </DropdownMenuItem>
              {chat.activeHook && (
                <DropdownMenuItem
                  icon="⏏"
                  disabled={loopPhase !== 'idle'}
                  onSelect={handleDetachHook}
                >
                  <span className="block max-w-56 truncate">Detach {chat.activeHook}</span>
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem checked={isPinned} onSelect={() => void setPinned(!isPinned)}>
                Pin to top
              </DropdownMenuItem>
              <DropdownMenuItem icon="📝" onSelect={() => setMetadataModalMode('view')}>
                Title & summary…
              </DropdownMenuItem>
              <DropdownMenuItem icon="⚙" onSelect={() => setShowChatSettings(true)}>
                Chat Settings
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem icon="↩" onSelect={handleClose}>
                Exit Chat
              </DropdownMenuItem>
            </DropdownMenu>
          </div>
        </div>

        {/* Info Bar */}
        {(() => {
          const minionCost = minionTokenUsage.cost ?? 0;
          const hasMinionData =
            minionTokenUsage.input > 0 || minionTokenUsage.output > 0 || minionCost > 0;
          return (
            <div className="flex flex-col items-end border-b border-gray-200 bg-white px-4 py-1">
              <div className="text-[10px] text-gray-600">
                {chat.activeHook && (
                  <span className="text-green-600" title={`DUMMY hook: ${chat.activeHook}`}>
                    ●{' '}
                  </span>
                )}
                {hasMinionData ? (
                  <>
                    {formatTokenGroup('↑', tokenUsage.input - minionTokenUsage.input, [
                      {
                        prefix: 'C↑',
                        value:
                          (tokenUsage.cacheCreation ?? 0) - (minionTokenUsage.cacheCreation ?? 0) ||
                          undefined,
                      },
                      {
                        prefix: 'C↓',
                        value:
                          (tokenUsage.cacheRead ?? 0) - (minionTokenUsage.cacheRead ?? 0) ||
                          undefined,
                      },
                    ])}{' '}
                    {formatTokenGroup('↓', tokenUsage.output - minionTokenUsage.output, [
                      {
                        prefix: 'R:',
                        value:
                          (tokenUsage.reasoning ?? 0) - (minionTokenUsage.reasoning ?? 0) ||
                          undefined,
                      },
                    ])}
                    {' $'}
                    {((tokenUsage.cost || 0) - minionCost).toFixed(3)}
                  </>
                ) : (
                  <>
                    {formatTokenGroup('↑', tokenUsage.input, [
                      { prefix: 'C↑', value: tokenUsage.cacheCreation },
                      { prefix: 'C↓', value: tokenUsage.cacheRead },
                    ])}{' '}
                    {formatTokenGroup('↓', tokenUsage.output, [
                      { prefix: 'R:', value: tokenUsage.reasoning },
                    ])}{' '}
                    ${tokenUsage.cost?.toFixed(3) || '0.000'}
                  </>
                )}
                {chat.costUnreliable && (
                  <span className="ml-1 text-yellow-600" title="Cost calculation may be inaccurate">
                    (unreliable)
                  </span>
                )}
              </div>
              {hasMinionData && (
                <div className="text-[10px] text-purple-600">
                  minion:{' '}
                  {formatTokenGroup('↑', minionTokenUsage.input, [
                    { prefix: 'C↑', value: minionTokenUsage.cacheCreation },
                    { prefix: 'C↓', value: minionTokenUsage.cacheRead },
                  ])}{' '}
                  {formatTokenGroup('↓', minionTokenUsage.output, [
                    { prefix: 'R:', value: minionTokenUsage.reasoning },
                  ])}
                  {' $'}
                  {minionCost.toFixed(3)}
                </div>
              )}
            </div>
          );
        })()}

        {/* Message List */}
        <MessageList
          ref={messageListRef}
          messages={messages}
          chatId={chatId}
          onAction={handleMessageAction}
          isLoading={isLoading}
          streamingGroups={streamingGroups}
          currentApiDefId={currentApiDefId}
          currentModelId={currentModelId}
          isClaudeAgentChat={!!chat?.claudeAgentSessionId}
          actionsByMessageId={actionsByMessageId}
          pendingToolCount={unresolvedToolCalls?.length}
          onPendingToolReject={handlePendingToolReject}
          onPendingToolAccept={handlePendingToolAccept}
          // The managed-loop banner below carries Continue for an unanswered tail
          suspendedAfterTools={showContinueBanner && !managedLoopLock}
          onContinueAfterToolStop={handleContinueAfterToolStop}
          disableMath={disableMath}
          dummyHookStatus={dummyHookStatus}
          snapshotLoading={snapshotLoading}
        />

        {/* Managed-loop tail banner. Replaces the incomplete-tail banner on
            claude-agent / agy chats; hidden while an edit is open, since
            sending the edit resolves it. */}
        {managedLoopLock && !editing && (
          <ManagedLoopTailBanner
            kind={managedLoopLock.kind}
            onEdit={() => void handleMessageAction('edit', managedLoopLock.humanMessageId)}
            onRollBack={() =>
              void handleRollBackBeforeLockedMessage(managedLoopLock.humanMessageId)
            }
            onContinue={
              managedLoopLock.kind === 'unanswered' ? handleContinueAfterToolStop : undefined
            }
          />
        )}

        {/* Incomplete tail banner — chat is locked from continuation until
            the user resolves the partial assistant message left behind by a
            hard abort. The two resolution actions reuse existing message-
            context-menu / message-list flows: Delete removes the incomplete
            message; Roll Back to Last Checkpoint removes everything past the
            last checkpoint. */}
        {showIncompleteTailBanner && (
          <div className="border-t border-yellow-300 bg-yellow-50 px-4 py-3 text-sm text-yellow-900">
            <div className="mb-2 font-medium">Last message was aborted.</div>
            <div className="mb-3 text-xs text-yellow-800">
              Resolve before continuing — delete the incomplete message or roll back to an earlier
              checkpoint.
            </div>
            <div className="flex gap-2">
              <button
                onClick={async () => {
                  const lastMsg = messages[messages.length - 1];
                  const confirmed = await showDestructiveConfirm(
                    'Delete Incomplete Message',
                    'This will delete the aborted assistant message so you can continue the chat.',
                    'Delete'
                  );
                  if (confirmed) {
                    await editMessage(chatId, lastMsg.id, '');
                  }
                }}
                className="rounded-md bg-yellow-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-yellow-700"
              >
                Delete Message
              </button>
              {chat?.checkpointMessageIds && chat.checkpointMessageIds.length > 0 && (
                <button
                  onClick={async () => {
                    const lastCheckpoint =
                      chat.checkpointMessageIds![chat.checkpointMessageIds!.length - 1];
                    const confirmed = await showDestructiveConfirm(
                      'Roll Back to Checkpoint',
                      'This will delete every message after the last checkpoint.',
                      'Roll Back'
                    );
                    if (confirmed) {
                      // Find the message right after the checkpoint and
                      // delete from there. The checkpoint message itself
                      // stays.
                      const cpIdx = messages.findIndex(m => m.id === lastCheckpoint);
                      if (cpIdx >= 0 && cpIdx + 1 < messages.length) {
                        await editMessage(chatId, messages[cpIdx + 1].id, '');
                      }
                    }
                  }}
                  className="rounded-md border border-yellow-600 bg-white px-3 py-1.5 text-xs font-medium text-yellow-700 transition-colors hover:bg-yellow-100"
                >
                  Roll Back to Checkpoint
                </button>
              )}
            </div>
          </div>
        )}

        {editing && (
          <div className="flex items-center gap-3 border-t border-blue-200 bg-blue-50 px-4 py-2 text-sm text-blue-900">
            <div className="min-w-0 flex-1">
              <div className="truncate">
                <span className="font-medium">Editing:</span> {editing.preview}
              </div>
              <div className="text-xs text-blue-700">
                Sending replaces it and everything after it.
              </div>
            </div>
            <button
              onClick={handleCancelEdit}
              className="h-9 shrink-0 rounded-md px-3 text-sm font-medium transition-colors hover:bg-blue-100"
            >
              Cancel
            </button>
          </div>
        )}

        {carriedInjection && (
          <CarriedFilesStrip injection={carriedInjection} onRemove={handleRemoveCarriedFile} />
        )}

        {/* Message Queue Tray */}
        {(queuedMessages.length > 0 || queuePaused) && (
          <MessageQueueTray
            items={queuedMessages}
            paused={queuePaused}
            pauseReason={queuePauseReason}
            resolvedMidLoopMode={resolvedMidLoopMode}
            supportsAttachments={
              apiType ? modeSupportsAttachments(resolvedMidLoopMode, apiType) : true
            }
            isRunning={isLoading}
            resumeDisabled={
              isLoading || snapshotLoading || isLockedByIncompleteTail || !!managedLoopLock
            }
            onUpdate={updateQueuedMessage}
            onRemove={removeQueuedMessage}
            onClear={clearMessageQueue}
            onResume={resumeMessageQueue}
          />
        )}

        {/* Chat Input */}
        <ChatInput
          ref={chatInputRef}
          value={inputMessage}
          onChange={setInputMessage}
          onSend={handleSendMessage}
          // Sending an edit truncates the locked tail first, so it may go through
          sendDisabled={
            isLoading ||
            snapshotLoading ||
            ((isLockedByIncompleteTail || !!managedLoopLock) && !editing)
          }
          onQueue={
            !editing &&
            (isLoading ||
              (queuedMessages.length > 0 &&
                !(unresolvedToolCalls && unresolvedToolCalls.length > 0)))
              ? handleQueueMessage
              : undefined
          }
          queueDisabled={snapshotLoading}
          queueModeHint={
            queuePaused
              ? 'paused'
              : resolvedMidLoopMode !== 'not-supported'
                ? 'next-turn'
                : 'after-reply'
          }
          attachments={attachments}
          onFilesAdded={handleFilesAdded}
          onRemoveAttachment={handleRemoveAttachment}
          maxAttachments={MAX_ATTACHMENTS}
          isProcessing={isProcessingAttachments}
          showSendSpinner={loopPhase === 'pending'}
          hasPendingToolCalls={!editing && !!unresolvedToolCalls && unresolvedToolCalls.length > 0}
          hasCarriedFiles={carriesFiles(carriedInjection)}
          softStopRequested={softStopRequested}
          onRequestSoftStop={loopPhase !== 'idle' ? requestSoftStop : undefined}
        />

        {/* Model Selector Modal */}
        {showModelSelector && (
          <ModelSelector
            isOpen={showModelSelector}
            onClose={() => setShowModelSelector(false)}
            currentApiDefinitionId={currentApiDefId}
            currentModelId={currentModelId}
            parentApiDefinitionId={parentApiDefId}
            parentModelId={parentModelId}
            onSelect={handleModelSelect}
            title="Configure Chat"
            showResetOption={true}
            excludedApiTypes={chat && !canUseAgy(chat, messages) ? AGY_ONLY : undefined}
          />
        )}

        <ChatTitleSummaryModal
          isOpen={metadataModalMode !== null}
          chat={chat}
          initialMode={metadataModalMode ?? 'view'}
          onSave={(fields, unset) => updateChatMetadata(chatId, fields, unset)}
          onClose={() => setMetadataModalMode(null)}
        />

        {/* Chat settings — a full-bleed overlay, not a route: a route change
            would tear down the live loop subscription mid-edit. */}
        {showChatSettings && project && (
          <ChatSettingsPanel
            chat={chat}
            project={project}
            apiDefinitions={apiDefinitions}
            currentApiDefId={currentApiDefId}
            currentModelId={currentModelId}
            onOpenModelSelector={() => setShowModelSelector(true)}
            onSave={updateAgentConfig}
            onClose={() => {
              setShowChatSettings(false);
              viewMenuButtonRef.current?.focus();
            }}
          />
        )}

        {isPickingHook && projectVfs && (
          <VfsPathPickerModal
            isOpen
            adapter={projectVfs}
            initialPath={chat.activeHook ? hookFilePath(chat.activeHook, hookNamespace) : undefined}
            openDir={hooksDir(hookNamespace)}
            validate={path =>
              hookNameFromPath(path, hookNamespace)
                ? null
                : `Hooks live in ${hooksDir(hookNamespace)}/ and end in .js`
            }
            title="Choose a DUMMY hook"
            onCancel={closeHookPicker}
            onSelect={handleAttachHook}
          />
        )}

        {/* Minion Chat Overlay(s) — layered so drilling into a sub-minion
            keeps the parent overlay mounted underneath; closing pops one.
            Above the chat settings panel (z-40), which is a sibling overlay. */}
        {minionChatStack.map((id, idx) => (
          <div
            key={`${idx}-${id}`}
            className="absolute inset-0 flex flex-col bg-white"
            style={{ zIndex: 50 + idx }}
          >
            <MinionChatView
              minionChatId={id}
              live={isLoading}
              disableMath={disableMath}
              onClose={() => setMinionChatStack(stack => stack.slice(0, idx))}
            />
          </div>
        ))}

        {isDragging && (
          <div className="pointer-events-none absolute inset-0 z-[60] flex items-center justify-center border-4 border-dashed border-blue-400 bg-blue-50/80 text-lg font-medium text-blue-700">
            Drop files to attach
          </div>
        )}
      </div>
    </MinionChatOverlayContext.Provider>
  );
}
