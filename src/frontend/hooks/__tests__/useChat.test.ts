import { renderHook, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useChat, type UseChatReturn } from '../useChat';
import { generateUniqueId } from '../../../shared/protocol/idGenerator';
import * as alerts from '../../lib/alerts';
import { ProtocolError } from '../../../shared/protocol/protocolError';
import type {
  CarriedInjection,
  Chat,
  Project,
  Message,
  APIDefinition,
  APIType,
  ToolUseBlock,
} from '../../../shared/protocol/types';
import type { LoopEvent } from '../../../shared/protocol/protocol';

// ============================================================================
// Mock GremlinClient + GremlinSession at the boundary
//
// The previous incarnation of these tests mocked `services/storage` and
// `services/api/apiService` at module level and relied on the in-process
// GremlinServer to dispatch hook calls into those mocked singletons. With
// the singletons gone, the test surface is the GremlinClient RPC contract
// plus the push-based GremlinSession event stream — both of which we now
// stub directly. Tests assert on the stub method calls and drive event
// state by invoking handlers registered via `session.onEvent(...)`.
// ============================================================================

interface StubSession {
  attach: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  retry: ReturnType<typeof vi.fn>;
  softStop: ReturnType<typeof vi.fn>;
  continueLoop: ReturnType<typeof vi.fn>;
  resolveContinue: ReturnType<typeof vi.fn>;
  enqueueMessage: ReturnType<typeof vi.fn>;
  updateQueuedMessage: ReturnType<typeof vi.fn>;
  removeQueuedMessage: ReturnType<typeof vi.fn>;
  clearMessageQueue: ReturnType<typeof vi.fn>;
  resumeMessageQueue: ReturnType<typeof vi.fn>;
  onEvent: ReturnType<typeof vi.fn>;
  onEnd: ReturnType<typeof vi.fn>;
  onError: ReturnType<typeof vi.fn>;
  /** Captured chatId from the constructor */
  chatId: string;
  /** Drive an event into the registered onEvent handler */
  fireEvent(event: LoopEvent): void;
}

let activeSession: StubSession | null = null;
const sessionConstructorCalls: Array<{ chatId: string }> = [];

vi.mock('../../client', () => {
  class MockGremlinSession implements StubSession {
    chatId: string;
    private eventHandlers: Array<(event: LoopEvent) => void> = [];

    attach = vi.fn().mockResolvedValue(undefined);
    dispose = vi.fn();
    send = vi.fn().mockResolvedValue(undefined);
    retry = vi.fn().mockResolvedValue(undefined);
    softStop = vi.fn().mockResolvedValue(undefined);
    continueLoop = vi.fn().mockResolvedValue(undefined);
    resolveContinue = vi.fn().mockResolvedValue(undefined);
    enqueueMessage = vi
      .fn()
      .mockResolvedValue({ id: 'qmsg_1', content: 'queued', createdAt: 1000 });
    updateQueuedMessage = vi.fn().mockResolvedValue(true);
    removeQueuedMessage = vi.fn().mockResolvedValue(true);
    clearMessageQueue = vi.fn().mockResolvedValue(true);
    resumeMessageQueue = vi.fn().mockResolvedValue(undefined);
    onEnd = vi.fn();
    onError = vi.fn();
    setKnownMessageIdsProvider = vi.fn();

    constructor(_client: unknown, chatId: string) {
      this.chatId = chatId;
      sessionConstructorCalls.push({ chatId });
      activeSession = this;
    }

    onEvent = vi.fn((handler: (event: LoopEvent) => void) => {
      this.eventHandlers.push(handler);
    });

    fireEvent(event: LoopEvent) {
      for (const handler of this.eventHandlers) {
        handler(event);
      }
    }
  }

  return {
    gremlinClient: {
      getChat: vi.fn(),
      getProject: vi.fn(),
      getAPIDefinition: vi.fn(),
      saveChat: vi.fn(),
      patchChat: vi.fn(),
      setChatPinned: vi.fn(),
      saveMessage: vi.fn(),
      deleteMessageAndAfter: vi.fn(),
      cloneChat: vi.fn(),
    },
    // useChat seeds its soft-stop indicator from the shared active-loops
    // snapshot on loop_started; default to an empty snapshot so unrelated
    // tests see the pre-existing "reset to false" behavior.
    activeLoopsStore: { getSnapshot: vi.fn(() => []) },
    GremlinSession: MockGremlinSession,
  };
});

vi.mock('../../../shared/protocol/idGenerator');
vi.mock('../../lib/alerts');
// Avoid dynamically pulling the entire backend agentic/API/QuickJS module graph
// inside resolvePendingToolCalls('stop') tests.
vi.mock('../../../shared/services/agentic/agenticLoopGenerator', () => ({
  createToolResultRenderBlock: (
    toolUseId: string,
    toolName: string,
    content: string,
    isError?: boolean
  ) => ({
    type: 'tool_result' as const,
    tool_use_id: toolUseId,
    content,
    is_error: isError,
    name: toolName,
    icon: isError ? '❌' : '✅',
    renderedContent: content,
  }),
}));

import { gremlinClient, activeLoopsStore } from '../../client';

describe('useChat', () => {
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
    totalInputTokens: 100,
    totalOutputTokens: 50,
    totalCost: 0.001,
    contextWindowUsage: 150,
  };

  const mockApiDefinition: APIDefinition = {
    id: 'api_123',
    name: 'OpenAI',
    apiType: 'chatgpt' as const,
    baseUrl: '',
    apiKey: 'test-key',
    createdAt: new Date('2024-01-01'),
    updatedAt: new Date('2024-01-01'),
  };

  const mockUserMessage: Message<string> = {
    id: 'msg_user_1',
    role: 'user',
    content: { type: 'text', content: 'Hello' },
    timestamp: new Date('2024-01-01'),
  };

  const mockAssistantMessage: Message<unknown> = {
    id: 'msg_assistant_1',
    role: 'assistant',
    content: { type: 'text', content: 'Hi there!' },
    timestamp: new Date('2024-01-01'),
    metadata: {
      model: 'gpt-4',
      inputTokens: 10,
      outputTokens: 5,
      messageCost: 0.0001,
      contextWindow: 8192,
      contextWindowUsage: 15,
    },
  };

  const mockCallbacks = {
    onMessagesLoaded: vi.fn(),
    onMessageAppended: vi.fn(),
    onMessagesRemovedOnAndAfter: vi.fn(),
    onStreamingStart: vi.fn(),
    onStreamingEnd: vi.fn(),
    onChatMetadataChanged: vi.fn(),
  };

  /** Flush resolved RPC microtasks without waiting on waitFor's 50ms poll interval. */
  const flush = () => act(async () => {});

  /** Drive the standard "snapshot" sequence so the hook lands in the loaded state. */
  function emitInitialSnapshot(
    messages: Message<unknown>[] = [mockUserMessage, mockAssistantMessage],
    chat: Chat = mockChat
  ) {
    if (!activeSession) throw new Error('no active session');
    activeSession.fireEvent({ type: 'chat_updated', chat });
    for (const msg of messages) {
      activeSession.fireEvent({ type: 'message_created', message: msg });
    }
    activeSession.fireEvent({ type: 'snapshot_complete' });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    activeSession = null;
    sessionConstructorCalls.length = 0;

    // Default mock implementations for the auxiliary RPC loads useChat
    // fires alongside the attachChat session.
    vi.mocked(gremlinClient.getChat).mockResolvedValue(mockChat);
    vi.mocked(gremlinClient.getProject).mockResolvedValue(mockProject);
    vi.mocked(gremlinClient.getAPIDefinition).mockResolvedValue(mockApiDefinition);
    vi.mocked(gremlinClient.saveChat).mockResolvedValue(undefined);
    vi.mocked(gremlinClient.saveMessage).mockResolvedValue(undefined);
    vi.mocked(gremlinClient.deleteMessageAndAfter).mockResolvedValue(undefined);
    vi.mocked(gremlinClient.patchChat).mockResolvedValue(mockChat);
    vi.mocked(gremlinClient.cloneChat).mockResolvedValue({
      newChatId: 'chat_forked',
    });
    vi.mocked(generateUniqueId).mockReturnValue('msg_new_123');
    vi.mocked(alerts.showAlert).mockResolvedValue();
    // Empty active-loops snapshot by default; loop_started then seeds
    // softStopRequested to false. Individual tests override as needed.
    vi.mocked(activeLoopsStore.getSnapshot).mockReturnValue([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Initial Loading', () => {
    it('should construct a GremlinSession for the chatId and load auxiliary chat data', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();

      expect(sessionConstructorCalls).toEqual([{ chatId: 'chat_123' }]);
      expect(activeSession?.attach).toHaveBeenCalled();
      expect(gremlinClient.getChat).toHaveBeenCalledWith('chat_123');
      expect(gremlinClient.getProject).toHaveBeenCalledWith('proj_123');
      expect(gremlinClient.getAPIDefinition).toHaveBeenCalledWith('api_123');
    });

    it('should initialize loopPhase to idle on mount', () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      expect(result.current.loopPhase).toBe('idle');
    });

    it('should call onMessagesLoaded when the snapshot stream completes', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();

      act(() => {
        emitInitialSnapshot();
      });

      expect(mockCallbacks.onMessagesLoaded).toHaveBeenCalledWith('chat_123', [
        mockUserMessage,
        mockAssistantMessage,
      ]);
    });

    it('should use chat-level API definition override when present', async () => {
      const chatWithOverride = { ...mockChat, apiDefinitionId: 'api_override' };
      vi.mocked(gremlinClient.getChat).mockResolvedValue(chatWithOverride);

      renderHook(() => useChat({ chatId: 'chat_123', callbacks: mockCallbacks }));

      await flush();
      expect(gremlinClient.getAPIDefinition).toHaveBeenCalledWith('api_override');
    });

    it('should calculate token usage from chat totals', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();

      expect(result.current.tokenUsage).toEqual({
        input: 100,
        output: 50,
        cost: 0.001,
      });
    });
  });

  describe('Loop event handling', () => {
    it('transitions loopPhase to pending on loop_started, streaming on first_chunk, idle on loop_ended', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();

      expect(result.current.loopPhase).toBe('idle');

      act(() => {
        activeSession!.fireEvent({ type: 'loop_started', loopId: 'loop_1' });
      });
      expect(result.current.loopPhase).toBe('pending');

      act(() => {
        activeSession!.fireEvent({ type: 'first_chunk' });
      });
      expect(result.current.loopPhase).toBe('streaming');

      act(() => {
        activeSession!.fireEvent({ type: 'loop_ended', loopId: 'loop_1', status: 'complete' });
      });
      expect(result.current.loopPhase).toBe('idle');
      expect(mockCallbacks.onStreamingEnd).toHaveBeenCalledWith('chat_123');
    });

    it('alerts once for a loop that ended with a thrown error', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();

      act(() => {
        activeSession!.fireEvent({ type: 'loop_started', loopId: 'loop_1' });
        activeSession!.fireEvent({
          type: 'loop_ended',
          loopId: 'loop_1',
          status: 'error',
          detail: 'Model not found: gpt-9',
        });
      });

      expect(alerts.showAlert).toHaveBeenCalledTimes(1);
      expect(alerts.showAlert).toHaveBeenCalledWith('Reply failed', 'Model not found: gpt-9');
    });

    it('does not alert for an error that already renders in the chat', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();

      act(() => {
        activeSession!.fireEvent({ type: 'loop_started', loopId: 'loop_1' });
        activeSession!.fireEvent({ type: 'loop_ended', loopId: 'loop_1', status: 'error' });
      });

      expect(alerts.showAlert).not.toHaveBeenCalled();
    });

    it('seeds softStopRequested from the active-loops snapshot on loop_started (survives re-attach)', async () => {
      // Simulate the backend already holding a soft-stop request for this
      // chat's running loop — the case that happens on chat re-attach.
      vi.mocked(activeLoopsStore.getSnapshot).mockReturnValue([
        {
          loopId: 'loop_1',
          chatId: 'chat_123',
          startedAt: 1000,
          status: 'running',
          apiDefinitionId: 'api_1',
          modelId: 'm1',
          softStopRequested: true,
        },
      ]);

      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();

      act(() => {
        activeSession!.fireEvent({ type: 'loop_started', loopId: 'loop_1' });
      });
      expect(result.current.softStopRequested).toBe(true);
    });

    it('leaves softStopRequested false on loop_started when no request is pending', async () => {
      vi.mocked(activeLoopsStore.getSnapshot).mockReturnValue([]);

      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();

      act(() => {
        activeSession!.fireEvent({ type: 'loop_started', loopId: 'loop_1' });
      });
      expect(result.current.softStopRequested).toBe(false);
    });

    it('appends messages from message_created events', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();
      act(() => emitInitialSnapshot([]));

      act(() => {
        activeSession!.fireEvent({ type: 'message_created', message: mockUserMessage });
      });

      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0].id).toBe('msg_user_1');
      expect(mockCallbacks.onMessageAppended).toHaveBeenCalledWith('chat_123', mockUserMessage);
    });

    it('reflects chat metadata updates from chat_updated events', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();

      const updatedChat = { ...mockChat, totalCost: 0.5, totalInputTokens: 999 };
      act(() => {
        activeSession!.fireEvent({ type: 'chat_updated', chat: updatedChat });
      });

      expect(result.current.chat?.totalCost).toBe(0.5);
      expect(result.current.tokenUsage.cost).toBe(0.5);
      expect(mockCallbacks.onChatMetadataChanged).toHaveBeenCalled();
    });

    it('drops trailing messages on messages_truncated events', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();

      act(() => {
        emitInitialSnapshot();
      });

      expect(result.current.messages).toHaveLength(2);

      act(() => {
        activeSession!.fireEvent({ type: 'messages_truncated', afterMessageId: 'msg_user_1' });
      });

      // After truncation, only the anchor (msg_user_1) remains.
      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0].id).toBe('msg_user_1');
      expect(mockCallbacks.onMessagesRemovedOnAndAfter).toHaveBeenCalledWith(
        'chat_123',
        'msg_user_1'
      );
    });
  });

  describe('sendMessage', () => {
    it('delegates to GremlinSession.send and transitions loopPhase to pending', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();

      let sent: boolean | undefined;
      await act(async () => {
        sent = await result.current.sendMessage('chat_123', 'Test message');
      });

      expect(sent).toBe(true);
      expect(activeSession?.send).toHaveBeenCalledWith('Test message', undefined, undefined);
      expect(result.current.loopPhase).toBe('pending');
    });

    it('returns false and explains CHAT_BUSY when the loop does not start', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();
      activeSession!.send.mockRejectedValueOnce(new ProtocolError('CHAT_BUSY', 'busy'));

      let sent: boolean | undefined;
      await act(async () => {
        sent = await result.current.sendMessage('chat_123', 'Test message');
      });

      expect(sent).toBe(false);
      expect(result.current.loopPhase).toBe('idle');
      expect(alerts.showAlert).toHaveBeenCalledWith(
        'Message not sent',
        expect.stringContaining('already has a reply running')
      );
    });

    it('returns false without waiting for the alert to close', async () => {
      // An alert that never resolves: the caller still gets its answer
      vi.mocked(alerts.showAlert).mockReturnValue(new Promise(() => {}));
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();
      activeSession!.send.mockRejectedValueOnce(new Error('socket closed'));

      let sent: boolean | undefined;
      await act(async () => {
        sent = await result.current.sendMessage('chat_123', 'Test message');
      });

      expect(sent).toBe(false);
      expect(alerts.showAlert).toHaveBeenCalledWith('Message not sent', 'socket closed');
    });

    it('returns false for an empty message without sending', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();

      expect(await result.current.sendMessage('chat_123', '   ')).toBe(false);
      expect(activeSession?.send).not.toHaveBeenCalled();
    });

    it('ignores mismatched chatId (race condition protection)', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();

      expect(await result.current.sendMessage('chat_different', 'Test')).toBe(false);

      expect(activeSession?.send).not.toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // Edits, rollbacks and forks
  //
  // Every cut goes through one path: delete the message and everything after
  // it, then patch the context-window figure plus the provider's rewind. The
  // tests below drive histories through the hook and compare what reaches the
  // backend with an oracle written from the rewind rules, per provider.
  // ==========================================================================

  describe('edits, rollbacks and forks', () => {
    type AssistantTurn = {
      id: string;
      role: 'assistant';
      /** The provider's turn id: agy's messageId, claude-agent's SDK uuid. */
      stamp?: string;
      /** claude-agent's owning session; absent on turns stamped before sessions were. */
      session?: string;
      /** A turn the provider didn't finish: an error reply, or the hard-abort partial. */
      failed?: 'error' | 'incomplete';
      contextWindowUsage?: number;
    };
    /** A provider-neutral transcript turn; each provider stamps it its own way. */
    type Turn = { id: string; role: 'user'; text?: string } | AssistantTurn;

    interface RewindProvider {
      name: string;
      modelFamily: APIType;
      /** A row on this provider with a live session named `sessionId`. */
      live(row: Chat, sessionId: string): Chat;
      stampMetadata(turn: AssistantTurn): Message<unknown>['metadata'];
      /**
       * The provider's rule for rewinding `row` to keep only `kept`: the
       * fields a rewind writes and the ones it clears.
       */
      rewind(row: Chat, kept: Turn[]): { fields: Partial<Chat>; unset: (keyof Chat)[] };
    }

    const isAssistant = (turn: Turn): turn is AssistantTurn => turn.role === 'assistant';
    /** Failed turns are never anchors; unstamped ones can't be resumed after. */
    const lastAnchor = (kept: Turn[]) =>
      kept.filter(isAssistant).findLast(turn => turn.stamp && !turn.failed);
    const noRewind = { fields: {}, unset: [] };
    const SESSION_FIELDS = [
      'agySessionId',
      'agyForkFromSessionId',
      'agyForkFromMessageId',
      'claudeAgentSessionId',
      'claudeAgentResumeAt',
    ] as const;
    const withoutSessions = (row: Chat): Chat => {
      const bare = { ...row };
      for (const key of SESSION_FIELDS) delete bare[key];
      return bare;
    };

    const agy: RewindProvider = {
      name: 'agy',
      modelFamily: 'agy',
      live: (row, sessionId) => ({ ...withoutSessions(row), agySessionId: sessionId }),
      stampMetadata: turn => (turn.stamp ? { agyMessageId: turn.stamp } : undefined),
      rewind(row, kept) {
        // Stamps pair with the live session, or with the pending fork's source
        const current = row.agySessionId ?? row.agyForkFromSessionId;
        if (!current) return noRewind;
        const anchor = lastAnchor(kept);
        // A kept finished turn without a stamp: the fork would drop it from
        // agy's context while the transcript still shows it
        const afterAnchor = anchor ? kept.slice(kept.indexOf(anchor) + 1) : kept;
        if (afterAnchor.some(turn => isAssistant(turn) && !turn.stamp && !turn.failed)) {
          return noRewind;
        }
        return {
          fields: { agyForkFromSessionId: current, agyForkFromMessageId: anchor?.stamp ?? null },
          unset: ['agySessionId'],
        };
      },
    };

    const claudeAgent: RewindProvider = {
      name: 'claude-agent',
      modelFamily: 'anthropic',
      live: (row, sessionId) => ({ ...withoutSessions(row), claudeAgentSessionId: sessionId }),
      stampMetadata: turn =>
        turn.stamp
          ? {
              claudeAgentMessageUuid: turn.stamp,
              ...(turn.session ? { claudeAgentSessionId: turn.session } : {}),
            }
          : undefined,
      rewind(row, kept) {
        if (!row.claudeAgentSessionId) return noRewind;
        const anchor = lastAnchor(kept);
        // Nothing to resume: the next send opens a fresh session
        if (!anchor) return { fields: {}, unset: ['claudeAgentResumeAt', 'claudeAgentSessionId'] };
        return {
          fields: {
            claudeAgentResumeAt: anchor.stamp,
            ...(anchor.session ? { claudeAgentSessionId: anchor.session } : {}),
          },
          unset: [],
        };
      },
    };

    const plain: RewindProvider = {
      name: 'chatgpt',
      modelFamily: 'chatgpt',
      live: row => withoutSessions(row),
      stampMetadata: () => undefined,
      rewind: () => noRewind,
    };

    const toMessage = (provider: RewindProvider, turn: Turn): Message<unknown> => {
      const timestamp = new Date('2024-01-01');
      if (!isAssistant(turn)) {
        return {
          id: turn.id,
          role: 'user',
          content: { type: 'text', content: turn.text ?? `text of ${turn.id}` },
          timestamp,
        };
      }
      const stopReason = turn.failed && turn.failed !== 'incomplete' ? turn.failed : undefined;
      return {
        id: turn.id,
        role: 'assistant',
        content: {
          type: 'text',
          content: `reply ${turn.id}`,
          modelFamily: provider.modelFamily,
          ...(stopReason ? { stopReason } : {}),
        },
        timestamp,
        ...(turn.failed === 'incomplete' ? { incomplete: true } : {}),
        metadata: {
          ...(turn.contextWindowUsage !== undefined
            ? { contextWindowUsage: turn.contextWindowUsage }
            : {}),
          ...provider.stampMetadata(turn),
        },
      };
    };

    /** The figure a cut leaves: the newest kept assistant's usage, else 0. */
    const contextAfter = (kept: Turn[]) =>
      kept.filter(isAssistant).findLast(turn => turn.contextWindowUsage !== undefined)
        ?.contextWindowUsage ?? 0;

    /** `row` after the backend applies a cut's patch. */
    const patched = (row: Chat, fields: Partial<Chat>, unset: (keyof Chat)[]): Chat => {
      const next: Chat = { ...row, ...fields };
      for (const key of unset) delete next[key];
      return next;
    };

    const sessionState = (chat: Chat | null) =>
      Object.fromEntries(
        [...SESSION_FIELDS, 'contextWindowUsage' as const]
          .filter(key => chat?.[key] !== undefined)
          .map(key => [key, chat![key]])
      );

    /** The calls a cut of `history` at `cut` makes, in order. */
    function expectedCut(provider: RewindProvider, row: Chat, history: Turn[], cut: number) {
      const kept = history.slice(0, cut);
      const { fields, unset } = provider.rewind(row, kept);
      return {
        calls: [
          ['deleteMessageAndAfter', 'chat_123', history[cut].id],
          [
            'patchChat',
            'chat_123',
            { contextWindowUsage: contextAfter(kept), ...fields },
            { touch: true, unset: [...unset].sort() },
          ],
        ],
        row: patched(row, { contextWindowUsage: contextAfter(kept), ...fields }, unset),
      };
    }

    /**
     * Records every backend call the hook makes, in order, and fails the next
     * call of a method on request (after recording it).
     */
    function recordBackend() {
      const calls: unknown[][] = [];
      const failures = new Map<string, Error>();
      const record = (method: string, args: unknown[]) => {
        calls.push([method, ...args]);
        const err = failures.get(method);
        failures.delete(method);
        if (err) throw err;
      };
      vi.mocked(gremlinClient.deleteMessageAndAfter).mockImplementation(async (...args) =>
        record('deleteMessageAndAfter', args)
      );
      // The order of the unset keys means nothing on the wire
      vi.mocked(gremlinClient.patchChat).mockImplementation(async (chatId, fields, opts) => {
        record('patchChat', [
          chatId,
          fields,
          opts && { ...opts, unset: [...(opts.unset ?? [])].sort() },
        ]);
        return { ...mockChat, ...fields };
      });
      vi.mocked(gremlinClient.cloneChat).mockImplementation(async (...args) => {
        record('cloneChat', args);
        return { newChatId: 'chat_forked' };
      });
      activeSession!.send.mockImplementation(async (...args: unknown[]) => record('send', args));
      return {
        failNext(method: string, err: Error) {
          failures.set(method, err);
        },
        /** The calls since the last take. */
        take: () => calls.splice(0),
      };
    }

    async function mountOn(row: Chat, messages: Message<unknown>[]) {
      vi.mocked(gremlinClient.getChat).mockResolvedValue(row);
      const hook = renderHook(() => useChat({ chatId: 'chat_123', callbacks: mockCallbacks }));
      await flush();
      act(() => emitInitialSnapshot(messages, row));
      return { ...hook, backend: recordBackend() };
    }

    /** Bring the hook back to the backend's state, the way a reconnect replay does. */
    function replay(row: Chat, messages: Message<unknown>[]) {
      act(() => {
        activeSession!.fireEvent({ type: 'reconnect_start' });
        emitInitialSnapshot(messages, row);
      });
    }

    type Hook = { current: UseChatReturn };
    /** The four ways to cut, each aimed at the cut index it produces. */
    const cutOps: {
      name: string;
      appliesAt: (history: Turn[], cut: number) => boolean;
      run: (hook: Hook, history: Turn[], cut: number) => Promise<unknown>;
      /** Sends the edited text once the cut lands. */
      sends?: string;
      failureTitle: string;
    }[] = [
      {
        name: 'edit',
        appliesAt: () => true,
        run: (hook, history, cut) => hook.current.editMessage('chat_123', history[cut].id, ''),
        failureTitle: 'Edit failed',
      },
      {
        name: 'roll back to before',
        appliesAt: () => true,
        run: (hook, history, cut) =>
          hook.current.rollbackBeforeMessage('chat_123', history[cut].id),
        failureTitle: 'Roll back failed',
      },
      {
        name: 'roll back to the message before',
        appliesAt: (_history, cut) => cut > 0,
        run: (hook, history, cut) =>
          hook.current.rollbackToMessage('chat_123', history[cut - 1].id),
        failureTitle: 'Roll back failed',
      },
      {
        name: 'edit and send',
        appliesAt: (history, cut) => history[cut].role === 'user',
        run: (hook, history, cut) =>
          hook.current.sendEditedMessage('chat_123', history[cut].id, 'edited text'),
        sends: 'edited text',
        failureTitle: 'Edit failed',
      },
    ];

    /**
     * Every rewind case in one transcript: an unstamped turn (agy's legacy
     * block; claude-agent skips it), a turn stamped before claude-agent
     * stamped sessions, a failed stamped turn, and an unanswered user tail.
     */
    const history: Turn[] = [
      { id: 'u1', role: 'user' },
      { id: 'a1', role: 'assistant', contextWindowUsage: 40 },
      { id: 'u2', role: 'user' },
      { id: 'a2', role: 'assistant', stamp: 's2', contextWindowUsage: 100 },
      { id: 'u3', role: 'user' },
      {
        id: 'a3',
        role: 'assistant',
        stamp: 's3',
        session: 'sess-B',
        failed: 'error',
        contextWindowUsage: 130,
      },
      { id: 'u4', role: 'user' },
      { id: 'a4', role: 'assistant', stamp: 's4', session: 'sess-B', contextWindowUsage: 150 },
      { id: 'u5', role: 'user' },
    ];
    const ids = (turns: { id: string }[]) => turns.map(turn => turn.id);

    // The way to cut only picks the index, the same on every provider, so every
    // way runs on agy; the other providers roll back to before each message
    const rollBackBefore = cutOps[1];
    it.each([
      { provider: agy, ops: cutOps },
      { provider: claudeAgent, ops: [rollBackBefore] },
      { provider: plain, ops: [rollBackBefore] },
    ])(
      '$provider.name: cutting back one message at a time deletes, then patches the rewind its rule gives',
      async ({ provider, ops }) => {
        const live = provider.live(mockChat, `${provider.name}-1`);
        const messages = history.map(turn => toMessage(provider, turn));
        const { result, backend } = await mountOn(live, messages);

        for (const op of ops) {
          // Newest first, each cut on the transcript and row the last one left
          let row = live;
          replay(row, messages);
          backend.take();
          for (let cut = history.length - 1; cut >= 0; cut--) {
            if (!op.appliesAt(history, cut)) continue;
            const label = `${provider.name}: ${op.name}, cut at ${history[cut].id}`;
            const expected = expectedCut(provider, row, history, cut);
            mockCallbacks.onChatMetadataChanged.mockClear();
            mockCallbacks.onMessagesRemovedOnAndAfter.mockClear();

            let outcome: unknown;
            await act(async () => {
              outcome = await op.run(result, history, cut);
            });

            expect
              .soft(backend.take(), label)
              .toEqual([
                ...expected.calls,
                ...(op.sends
                  ? [['send', op.sends, undefined, undefined, { afterEdit: true }]]
                  : []),
              ]);
            expect.soft(ids(result.current.messages), label).toEqual(ids(history.slice(0, cut)));
            expect
              .soft(sessionState(result.current.chat), label)
              .toEqual(sessionState(expected.row));
            expect
              .soft(mockCallbacks.onMessagesRemovedOnAndAfter, label)
              .toHaveBeenLastCalledWith('chat_123', history[cut].id);
            // The chat list hears about the cut row before the backend answers
            const [notifiedId, notified] = mockCallbacks.onChatMetadataChanged.mock.lastCall ?? [];
            expect.soft(notifiedId, label).toBe('chat_123');
            expect.soft(sessionState(notified ?? null), label).toEqual(sessionState(expected.row));
            if (op.sends) {
              expect.soft(outcome, label).toBe('sent');
              expect.soft(result.current.loopPhase, label).toBe('pending');
            }

            // The backend echoes the patched row, and the loop an edit started ends
            row = expected.row;
            act(() => {
              activeSession!.fireEvent({ type: 'chat_updated', chat: row });
              if (op.sends) {
                activeSession!.fireEvent({
                  type: 'loop_ended',
                  loopId: 'edit',
                  status: 'complete',
                });
              }
            });
          }
        }
      }
    );

    it.each([
      // agy can't fork past an unstamped turn, so the session stays as it was before stamping
      { provider: agy, after: { agySessionId: 'agy-1', contextWindowUsage: 40 } },
      // claude-agent has nothing to resume at and opens a fresh session
      { provider: claudeAgent, after: { contextWindowUsage: 40 } },
    ])(
      '$provider.name: deleting the aborted tail of a chat from before turns were stamped',
      async ({ provider, after }) => {
        const turns: Turn[] = [
          { id: 'u1', role: 'user' },
          { id: 'a1', role: 'assistant', contextWindowUsage: 40 },
          { id: 'u2', role: 'user' },
          { id: 'a2', role: 'assistant', failed: 'incomplete' },
        ];
        const row = provider.live(mockChat, `${provider.name}-1`);
        const { result, backend } = await mountOn(
          row,
          turns.map(turn => toMessage(provider, turn))
        );

        // The incomplete-tail banner's Delete Message
        await act(() => result.current.editMessage('chat_123', 'a2', ''));

        const expected = expectedCut(provider, row, turns, 3);
        expect(backend.take()).toEqual(expected.calls);
        expect(sessionState(result.current.chat)).toEqual(after);
        expect(sessionState(expected.row)).toEqual(after);
      }
    );

    it('a refused delete puts everything back; a refused rewind keeps the cut and sends nothing', async () => {
      const cut = history.findIndex(turn => turn.id === 'u4');
      const kept = history.slice(0, cut);
      const { result, backend } = await mountOn(mockChat, []);
      // Only a refused patch depends on whether the chat has a rewind to lose
      const cases = cutOps.flatMap(op => [
        { op, provider: agy, failing: 'deleteMessageAndAfter' },
        { op, provider: agy, failing: 'patchChat' },
        { op, provider: plain, failing: 'patchChat' },
        ...(op.sends ? [{ op, provider: agy, failing: 'send' }] : []),
      ]);

      for (const { op, provider, failing } of cases) {
        const row = provider.live(mockChat, `${provider.name}-1`);
        const { fields, unset } = provider.rewind(row, kept);
        const rewinds = Object.keys(fields).length + unset.length > 0;
        const cutCalls = expectedCut(provider, row, history, cut);
        const label = `${provider.name}: ${op.name}, ${failing} refused`;
        replay(
          row,
          history.map(turn => toMessage(provider, turn))
        );
        backend.take();
        vi.mocked(alerts.showAlert).mockClear();
        backend.failNext(
          failing,
          failing === 'send' ? new ProtocolError('CHAT_BUSY', 'busy') : new Error('offline')
        );

        let outcome: unknown;
        await act(async () => {
          outcome = await op.run(result, history, cut);
        });

        const sendCall = ['send', op.sends, undefined, undefined, { afterEdit: true }];
        const showAlert = vi.mocked(alerts.showAlert).mock.calls;
        if (failing === 'deleteMessageAndAfter') {
          expect.soft(backend.take(), label).toEqual(cutCalls.calls.slice(0, 1));
          expect.soft(ids(result.current.messages), label).toEqual(ids(history));
          expect.soft(sessionState(result.current.chat), label).toEqual(sessionState(row));
          expect.soft(showAlert, label).toEqual([[op.failureTitle, 'offline']]);
          if (op.sends) expect.soft(outcome, label).toBe('untouched');
        } else if (failing === 'patchChat') {
          // The backend holds the cut, so the transcript does too; the row's
          // fields go back to what the backend kept
          expect.soft(ids(result.current.messages), label).toEqual(ids(kept));
          expect.soft(sessionState(result.current.chat), label).toEqual(sessionState(row));
          if (rewinds) {
            // The provider still holds the deleted turns: don't send on top
            expect.soft(backend.take(), label).toEqual(cutCalls.calls);
            expect
              .soft(showAlert, label)
              .toEqual([
                [
                  op.failureTitle,
                  "The messages were deleted, but the model's session was not rewound: offline",
                ],
              ]);
            if (op.sends) expect.soft(outcome, label).toBe('truncated');
          } else {
            // Only the context-window figure was lost
            expect
              .soft(backend.take(), label)
              .toEqual([...cutCalls.calls, ...(op.sends ? [sendCall] : [])]);
            expect.soft(showAlert, label).toEqual([]);
            if (op.sends) expect.soft(outcome, label).toBe('sent');
          }
        } else {
          expect.soft(backend.take(), label).toEqual([...cutCalls.calls, sendCall]);
          expect.soft(ids(result.current.messages), label).toEqual(ids(kept));
          expect.soft(sessionState(result.current.chat), label).toEqual(sessionState(cutCalls.row));
          expect
            .soft(showAlert, label)
            .toEqual([
              ['Message not sent', expect.stringContaining('already has a reply running')],
            ]);
          expect.soft(outcome, label).toBe('truncated');
          expect.soft(result.current.loopPhase, label).toBe('idle');
        }
      }
    });

    it.each([agy, claudeAgent])(
      '$name: stop, roll back before the stopped turn, edit and resend, roll back the new reply, fork',
      async provider => {
        const firstSession = `${provider.name}-1`;
        const secondSession = `${provider.name}-2`;
        const turns: Turn[] = [
          { id: 'u1', role: 'user' },
          {
            id: 'a1',
            role: 'assistant',
            stamp: 's1',
            session: firstSession,
            contextWindowUsage: 40,
          },
          { id: 'u2', role: 'user' },
          {
            id: 'a2',
            role: 'assistant',
            stamp: 's2',
            session: firstSession,
            contextWindowUsage: 80,
          },
        ];
        let row = provider.live(mockChat, firstSession);
        const { result, backend } = await mountOn(
          row,
          turns.map(turn => toMessage(provider, turn))
        );
        const fire = (...events: LoopEvent[]) =>
          act(() => events.forEach(event => activeSession!.fireEvent(event)));
        const arrive = (...arrived: Turn[]) => {
          turns.push(...arrived);
          fire(
            ...arrived.map(turn => ({
              type: 'message_created' as const,
              message: toMessage(provider, turn),
            }))
          );
        };
        /** Cut, check the calls against the rule, then echo the row like the backend does. */
        const cutAt = async (
          step: string,
          cutId: string,
          run: () => Promise<unknown>,
          sends?: string
        ) => {
          const cut = turns.findIndex(turn => turn.id === cutId);
          const expected = expectedCut(provider, row, turns, cut);
          await act(async () => {
            await run();
          });
          expect
            .soft(backend.take(), step)
            .toEqual([
              ...expected.calls,
              ...(sends ? [['send', sends, undefined, undefined, { afterEdit: true }]] : []),
            ]);
          turns.splice(cut);
          expect.soft(ids(result.current.messages), step).toEqual(ids(turns));
          expect.soft(sessionState(result.current.chat), step).toEqual(sessionState(expected.row));
          row = expected.row;
          fire({ type: 'chat_updated', chat: row });
        };

        // A third message, hard-stopped mid-reply: the partial turn is stamped but unfinished
        await act(() => result.current.sendMessage('chat_123', 'third'));
        expect(backend.take()).toEqual([['send', 'third', undefined, undefined]]);
        fire({ type: 'loop_started', loopId: 'loop_1' });
        arrive(
          { id: 'u3', role: 'user', text: 'third' },
          { id: 'a3', role: 'assistant', stamp: 's3', session: firstSession, failed: 'incomplete' }
        );
        fire({ type: 'loop_ended', loopId: 'loop_1', status: 'aborted' });
        expect(result.current.loopPhase).toBe('idle');

        // The tail banner's Roll back to before it
        await cutAt('roll back before u3', 'u3', () =>
          result.current.rollbackBeforeMessage('chat_123', 'u3')
        );

        // Edit u2 while the rewind waits for the next send: an agy fork keeps
        // its source and only moves the fork point
        await cutAt(
          'edit u2 and send',
          'u2',
          () => result.current.sendEditedMessage('chat_123', 'u2', 'second, again'),
          'second, again'
        );
        if (provider === agy) {
          expect(result.current.chat).toMatchObject({
            agyForkFromSessionId: firstSession,
            agyForkFromMessageId: 's1',
          });
        }

        // The reply lands on the session the send opened
        row = provider.live(row, secondSession);
        arrive(
          { id: 'u2b', role: 'user', text: 'second, again' },
          {
            id: 'a2b',
            role: 'assistant',
            stamp: 's5',
            session: secondSession,
            contextWindowUsage: 60,
          }
        );
        fire(
          { type: 'chat_updated', chat: row },
          { type: 'loop_ended', loopId: 'loop_2', status: 'complete' }
        );

        // Older stamps still address the new session, so this rollback rewinds too
        await cutAt('roll back to a1', 'u2b', () =>
          result.current.rollbackToMessage('chat_123', 'a1')
        );
        expect(result.current.chat).toMatchObject(
          provider === agy
            ? { agyForkFromSessionId: secondSession, agyForkFromMessageId: 's1' }
            : { claudeAgentResumeAt: 's1', claudeAgentSessionId: firstSession }
        );

        let forked: { id: string } | null = null;
        await act(async () => {
          forked = await result.current.forkChat('chat_123', 'a1');
        });
        expect(forked).toEqual({ id: 'chat_forked' });
        expect(backend.take()).toEqual([['cloneChat', 'chat_123', 'a1', 'reply a1']]);
      }
    );

    it('edits that cannot cut: other chats, empty text, gone or last messages, carried files, the tail lock, no model', async () => {
      const injection: CarriedInjection = {
        mode: 'inline',
        before: [{ path: '/a.md', display: '=== /a.md ===\nalpha' }],
        after: [],
        endMarker: true,
      };
      const messages = [mockUserMessage, mockAssistantMessage];
      const { result, backend } = await mountOn(mockChat, messages);
      const hook = () => result.current;
      const call = async <T>(run: () => Promise<T>) => {
        let answer: T | undefined;
        await act(async () => {
          answer = await run();
        });
        return answer;
      };

      // A stale view of another chat changes nothing
      expect(await call(() => hook().sendEditedMessage('chat_other', 'msg_user_1', 'x'))).toBe(
        'untouched'
      );
      await call(() => hook().editMessage('chat_other', 'msg_user_1', ''));
      await call(() => hook().rollbackBeforeMessage('chat_other', 'msg_user_1'));
      await call(() => hook().rollbackToMessage('chat_other', 'msg_user_1'));
      expect(await call(() => hook().forkChat('chat_other', 'msg_user_1'))).toBeNull();
      // Nothing to send, nothing after the last message, nothing to cut
      expect(await call(() => hook().sendEditedMessage('chat_123', 'msg_user_1', '  '))).toBe(
        'untouched'
      );
      await call(() => hook().rollbackToMessage('chat_123', 'msg_assistant_1'));
      await call(() => hook().rollbackToMessage('chat_123', 'msg_gone'));
      await call(() => hook().editMessage('chat_123', 'msg_gone', ''));
      expect(backend.take()).toEqual([]);
      expect(hook().messages).toEqual(messages);

      // An edit of a message that is gone goes out as a new message
      expect(await call(() => hook().sendEditedMessage('chat_123', 'msg_gone', 'Still here'))).toBe(
        'sent'
      );
      expect(backend.take()).toEqual([['send', 'Still here', undefined, undefined]]);
      expect(hook().messages).toEqual(messages);

      // Carried files ride along with an edit, and count as content without text
      replay(mockChat, messages);
      await call(() =>
        hook().sendEditedMessage('chat_123', 'msg_user_1', 'Hello again', undefined, injection)
      );
      const cutFromFirst = [
        ['deleteMessageAndAfter', 'chat_123', 'msg_user_1'],
        ['patchChat', 'chat_123', { contextWindowUsage: 0 }, { touch: true, unset: [] }],
      ];
      expect(backend.take()).toEqual([
        ...cutFromFirst,
        ['send', 'Hello again', undefined, injection, { afterEdit: true }],
      ]);
      replay(mockChat, messages);
      expect(await call(() => hook().sendMessage('chat_123', '', undefined, injection))).toBe(true);
      expect(backend.take()).toEqual([['send', '', undefined, injection]]);

      // An aborted tail locks plain sends; an edit goes through, since it deletes the tail
      const partial = { ...mockAssistantMessage, id: 'msg_assistant_partial', incomplete: true };
      replay(mockChat, [mockUserMessage, partial]);
      act(() => activeSession!.fireEvent({ type: 'lock_state_changed', locked: true }));
      expect(hook().isLockedByIncompleteTail).toBe(true);
      expect(await call(() => hook().sendMessage('chat_123', 'Test'))).toBe(false);
      expect(alerts.showAlert).toHaveBeenLastCalledWith(
        'Chat Locked',
        expect.stringContaining('aborted')
      );
      vi.mocked(alerts.showAlert).mockClear();
      expect(
        await call(() => hook().sendEditedMessage('chat_123', 'msg_user_1', 'Try again'))
      ).toBe('sent');
      // The refused plain send reached nothing
      expect(backend.take()).toEqual([
        ...cutFromFirst,
        ['send', 'Try again', undefined, undefined, { afterEdit: true }],
      ]);
      expect(alerts.showAlert).not.toHaveBeenCalled();
      act(() => activeSession!.fireEvent({ type: 'lock_state_changed', locked: false }));

      // The project's model was cleared: nothing is sent or cut
      replay(mockChat, messages);
      backend.take();
      act(() =>
        activeSession!.fireEvent({
          type: 'project_updated',
          project: { ...mockProject, modelId: null },
        })
      );
      expect(await call(() => hook().sendMessage('chat_123', 'Test'))).toBe(false);
      expect(await call(() => hook().sendEditedMessage('chat_123', 'msg_user_1', 'x'))).toBe(
        'untouched'
      );
      expect(vi.mocked(alerts.showAlert).mock.calls).toEqual([
        ['Configuration Required', 'Please configure a model for this chat or project.'],
        ['Configuration Required', 'Please configure a model for this chat or project.'],
      ]);
      expect(backend.take()).toEqual([]);
      expect(hook().messages).toEqual(messages);
    });
  });

  // ==========================================================================
  // Chat row setters
  // ==========================================================================

  describe('chat row setters', () => {
    type Hook = UseChatReturn;
    interface RowSetter {
      name: string;
      /** The row the hook holds before the call. */
      start: Partial<Chat>;
      run: (hook: Hook) => Promise<void>;
      /** patchChat's fields and options. */
      patch: [Partial<Chat>, object];
      /** What the chat shows from the moment of the call (undefined = cleared). */
      shows: Partial<Chat>;
      /** Cleared by deleting the key, not by setting it to undefined. */
      deletes?: (keyof Chat)[];
      /** Fields a failure puts back. */
      touches: (keyof Chat)[];
      /** Takes the backend's merged row once the patch resolves. */
      adoptsMerged: boolean;
      /** Tells the callbacks before the backend answers. */
      notifiesAtOnce?: boolean;
      /** The same call aimed at another chat. */
      forOtherChat?: (hook: Hook) => Promise<void>;
    }

    const setters: RowSetter[] = [
      {
        name: 'overrideModel',
        start: {},
        run: hook => hook.overrideModel('chat_123', 'api_new', 'gpt-3.5'),
        patch: [{ apiDefinitionId: 'api_new', modelId: 'gpt-3.5' }, { touch: true }],
        shows: { apiDefinitionId: 'api_new', modelId: 'gpt-3.5' },
        touches: ['apiDefinitionId', 'modelId', 'lastModifiedAt'],
        adoptsMerged: false,
        notifiesAtOnce: true,
        forOtherChat: hook => hook.overrideModel('chat_other', 'api_new', 'gpt-3.5'),
      },
      {
        name: 'updateAgentConfig',
        start: {},
        run: hook => hook.updateAgentConfig({ temperature: 0.2 }),
        patch: [{ agentConfig: { temperature: 0.2 } }, { touch: true }],
        shows: { agentConfig: { temperature: 0.2 } },
        touches: ['agentConfig'],
        adoptsMerged: true,
      },
      {
        // The JSON wire drops undefined, so a clear has to be an unset
        name: 'updateAgentConfig(undefined)',
        start: { agentConfig: { temperature: 0.5 } },
        run: hook => hook.updateAgentConfig(undefined),
        patch: [{}, { touch: true, unset: ['agentConfig'] }],
        shows: { agentConfig: undefined },
        touches: ['agentConfig'],
        adoptsMerged: true,
      },
      {
        name: 'setActiveHook',
        start: {},
        run: hook => hook.setActiveHook('example'),
        patch: [{ activeHook: 'example' }, { touch: true }],
        shows: { activeHook: 'example' },
        touches: ['activeHook'],
        adoptsMerged: true,
      },
      {
        name: 'setActiveHook(null)',
        start: { activeHook: 'example' },
        run: hook => hook.setActiveHook(null),
        patch: [{}, { touch: true, unset: ['activeHook'] }],
        shows: { activeHook: undefined },
        touches: ['activeHook'],
        adoptsMerged: true,
      },
      {
        // No touch: the Title & summary sheet doesn't move the chat in the project list
        name: 'updateChatMetadata(name, clear summary)',
        start: { summary: 'Old summary' },
        run: hook => hook.updateChatMetadata('chat_123', { name: 'New Name' }, ['summary']),
        patch: [{ name: 'New Name' }, { unset: ['summary'] }],
        shows: { name: 'New Name', summary: undefined, lastModifiedAt: mockChat.lastModifiedAt },
        deletes: ['summary'],
        touches: ['name', 'summary'],
        adoptsMerged: true,
        notifiesAtOnce: true,
        forOtherChat: hook => hook.updateChatMetadata('chat_other', { name: 'New Name' }),
      },
      {
        name: 'updateChatMetadata(summary)',
        start: { summary: 'Old summary' },
        run: hook => hook.updateChatMetadata('chat_123', { summary: 'New summary' }),
        patch: [{ summary: 'New summary' }, { unset: [] }],
        shows: { summary: 'New summary', lastModifiedAt: mockChat.lastModifiedAt },
        touches: ['summary'],
        adoptsMerged: true,
      },
    ];

    const pick = (chat: Chat | null, keys: string[]) =>
      Object.fromEntries(keys.map(key => [key, (chat as Record<string, unknown> | null)?.[key]]));

    it('every setter shows its edit at once, keeps what lands meanwhile, and puts back only its own fields on failure', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      // The agent panel inherits from the project
      expect(result.current.project?.id).toBe('proj_123');

      for (const setter of setters) {
        for (const outcome of ['saved', 'refused'] as const) {
          const label = `${setter.name}, ${outcome}`;
          const start: Chat = { ...mockChat, ...setter.start };
          act(() => activeSession!.fireEvent({ type: 'chat_updated', chat: start }));
          vi.mocked(gremlinClient.patchChat).mockClear();
          let settle!: { resolve: (chat: Chat) => void; reject: (err: Error) => void };
          vi.mocked(gremlinClient.patchChat).mockReturnValueOnce(
            new Promise<Chat>((resolve, reject) => (settle = { resolve, reject }))
          );

          let call!: Promise<void>;
          act(() => {
            call = setter.run(result.current);
          });
          expect
            .soft(gremlinClient.patchChat, label)
            .toHaveBeenCalledWith('chat_123', ...setter.patch);
          const shownKeys = Object.keys(setter.shows);
          expect.soft(pick(result.current.chat, shownKeys), label).toEqual(setter.shows);
          for (const key of setter.deletes ?? []) {
            expect.soft(result.current.chat, label).not.toHaveProperty(key);
          }
          if (setter.notifiesAtOnce) {
            const [chatId, notified] = mockCallbacks.onChatMetadataChanged.mock.lastCall!;
            expect.soft(chatId, label).toBe('chat_123');
            expect.soft(pick(notified, shownKeys), label).toEqual(setter.shows);
          }

          // A running loop's totals and an agent's retitle land while the save is in flight
          const meanwhile: Chat = {
            ...result.current.chat!,
            totalInputTokens: 900,
            ...(shownKeys.includes('name') ? {} : { name: 'Agent title' }),
          };
          act(() => activeSession!.fireEvent({ type: 'chat_updated', chat: meanwhile }));

          if (outcome === 'saved') {
            const merged: Chat = { ...meanwhile, totalOutputTokens: 77 };
            await act(async () => {
              settle.resolve(merged);
              await call;
            });
            expect
              .soft(result.current.chat, label)
              .toEqual(setter.adoptsMerged ? merged : meanwhile);
            expect
              .soft(mockCallbacks.onChatMetadataChanged, label)
              .toHaveBeenLastCalledWith('chat_123', result.current.chat);
          } else {
            await act(async () => {
              settle.reject(new Error('offline'));
              await expect(call).rejects.toThrow('offline');
            });
            expect
              .soft(result.current.chat, label)
              .toEqual({ ...meanwhile, ...pick(start, setter.touches) });
          }
        }

        if (setter.forOtherChat) {
          const before = result.current.chat;
          vi.mocked(gremlinClient.patchChat).mockClear();
          await act(() => setter.forOtherChat!(result.current));
          expect
            .soft(gremlinClient.patchChat, `${setter.name} for another chat`)
            .not.toHaveBeenCalled();
          expect.soft(result.current.chat, `${setter.name} for another chat`).toBe(before);
        }
      }
    });

    it('pin state follows the project, from setChatPinned and from pushes, and never touches the chat', async () => {
      vi.mocked(gremlinClient.getProject).mockResolvedValue({
        ...mockProject,
        pinnedChatIds: ['chat_123'],
      });
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.isPinned).toBe(true);

      const setPinned = async (pinned: boolean, pinnedChatIds: string[] | Error) => {
        if (pinnedChatIds instanceof Error) {
          vi.mocked(gremlinClient.setChatPinned).mockRejectedValueOnce(pinnedChatIds);
        } else {
          vi.mocked(gremlinClient.setChatPinned).mockResolvedValueOnce({
            ...mockProject,
            pinnedChatIds,
          });
        }
        await act(() => result.current.setPinned(pinned));
        expect(gremlinClient.setChatPinned).toHaveBeenLastCalledWith('chat_123', pinned);
      };

      await setPinned(false, new Error('offline'));
      expect(alerts.showAlert).toHaveBeenLastCalledWith('Chat not unpinned', 'offline');
      expect(result.current.isPinned).toBe(true);

      await setPinned(false, ['chat_other']);
      expect(result.current.isPinned).toBe(false);
      expect(result.current.project?.pinnedChatIds).toEqual(['chat_other']);

      await setPinned(true, new Error('offline'));
      expect(alerts.showAlert).toHaveBeenLastCalledWith('Chat not pinned', 'offline');
      expect(result.current.isPinned).toBe(false);

      await setPinned(true, ['chat_123', 'chat_other']);
      expect(result.current.isPinned).toBe(true);

      // A pin change from another tab arrives as a project push
      act(() => activeSession!.fireEvent({ type: 'project_updated', project: mockProject }));
      expect(result.current.isPinned).toBe(false);
      expect(gremlinClient.patchChat).not.toHaveBeenCalled();
    });
  });

  describe('resolvePendingToolCalls', () => {
    const mockAssistantWithToolUse: Message<unknown> = {
      id: 'msg_assistant_tooluse',
      role: 'assistant',
      content: {
        type: 'text',
        content: '',
        modelFamily: 'anthropic',
        fullContent: [{ type: 'tool_use', id: 'tool_1', name: 'ping', input: {} }],
        // Phase 1.8 leak fix: backend pre-extracts `toolUseBlocks` at every
        // wire boundary. The frontend reads this field directly instead of
        // re-running the provider parser; tests must populate it the same
        // way `prepareMessageForWire` would.
        toolUseBlocks: [{ type: 'tool_use', id: 'tool_1', name: 'ping', input: {} }],
        renderingContent: [
          {
            category: 'backstage',
            blocks: [{ type: 'tool_use', id: 'tool_1', name: 'ping', input: {} }],
          },
        ],
      },
      timestamp: new Date('2024-01-01'),
    };

    it('detects unresolved tool calls from the chat tail', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();

      act(() => emitInitialSnapshot([mockUserMessage, mockAssistantWithToolUse]));

      expect(result.current.unresolvedToolCalls).not.toBeNull();
      expect(result.current.unresolvedToolCalls).toHaveLength(1);
      expect(result.current.unresolvedToolCalls![0].name).toBe('ping');
    });

    it('continue mode delegates to GremlinSession.resolveContinue', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();
      act(() => emitInitialSnapshot([mockUserMessage, mockAssistantWithToolUse]));

      expect(result.current.unresolvedToolCalls).not.toBeNull();

      await act(async () => {
        await result.current.resolvePendingToolCalls('continue', 'follow up');
      });

      expect(activeSession?.resolveContinue).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ id: 'tool_1', name: 'ping' } as Partial<ToolUseBlock>),
        ]),
        'follow up',
        undefined
      );
    });

    it('stop mode saves a synthetic tool_result message and continues the loop', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();
      act(() => emitInitialSnapshot([mockUserMessage, mockAssistantWithToolUse]));

      expect(result.current.unresolvedToolCalls).not.toBeNull();

      await act(async () => {
        await result.current.resolvePendingToolCalls('stop');
      });

      // The hook saves a synthetic user message carrying the tool_result
      // rejection blocks, then asks the session to continue.
      expect(gremlinClient.saveMessage).toHaveBeenCalledWith(
        'chat_123',
        expect.objectContaining({
          role: 'user',
          content: expect.objectContaining({
            toolResults: expect.arrayContaining([
              expect.objectContaining({
                type: 'tool_result',
                is_error: true,
                content: expect.stringContaining('User rejected the tool call'),
              }),
            ]),
          }),
        })
      );
      expect(activeSession?.continueLoop).toHaveBeenCalled();
    });

    it('stop mode + follow-up: saves the rejection, then sends the follow-up with its attachments', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();
      act(() => emitInitialSnapshot([mockUserMessage, mockAssistantWithToolUse]));

      expect(result.current.unresolvedToolCalls).not.toBeNull();

      const attachments = [
        { id: 'att_1', type: 'image' as const, mimeType: 'image/png' as const, data: 'AAAA' },
      ];
      let resolved: boolean | undefined;
      await act(async () => {
        resolved = await result.current.resolvePendingToolCalls(
          'stop',
          'User follow-up message',
          attachments
        );
      });

      expect(resolved).toBe(true);
      // Only the rejection is saved here; the follow-up goes through send,
      // which persists it with its attachments
      expect(gremlinClient.saveMessage).toHaveBeenCalledTimes(1);
      expect(activeSession?.send).toHaveBeenCalledWith('User follow-up message', attachments);
      expect(activeSession?.continueLoop).not.toHaveBeenCalled();
    });

    it('returns false and alerts when the follow-up send fails', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();
      act(() => emitInitialSnapshot([mockUserMessage, mockAssistantWithToolUse]));
      expect(result.current.unresolvedToolCalls).not.toBeNull();
      activeSession!.send.mockRejectedValueOnce(new ProtocolError('CHAT_BUSY', 'busy'));

      let resolved: boolean | undefined;
      await act(async () => {
        resolved = await result.current.resolvePendingToolCalls('stop', 'follow-up');
      });

      expect(resolved).toBe(false);
      expect(result.current.loopPhase).toBe('idle');
      expect(alerts.showAlert).toHaveBeenCalledWith(
        'Message not sent',
        expect.stringContaining('already has a reply running')
      );
    });

    it('does not detect unresolved tools when a tool_result already exists', async () => {
      const toolResultMessage: Message<unknown> = {
        id: 'msg_toolresult',
        role: 'user',
        content: {
          type: 'text',
          content: '',
          fullContent: [{ type: 'tool_result', tool_use_id: 'tool_1', content: 'pong' }],
          renderingContent: [
            {
              category: 'backstage',
              blocks: [
                { type: 'tool_result', tool_use_id: 'tool_1', content: 'pong', name: 'test' },
              ],
            },
          ],
        },
        timestamp: new Date('2024-01-01'),
      };

      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();
      act(() =>
        emitInitialSnapshot([mockUserMessage, mockAssistantWithToolUse, toolResultMessage])
      );

      expect(result.current.messages).toHaveLength(3);

      expect(result.current.unresolvedToolCalls).toBeNull();
    });
  });

  describe('Effect cleanup and re-execution', () => {
    it('disposes the old session and constructs a new one when chatId changes', async () => {
      const { result, rerender } = renderHook(
        ({ chatId }) => useChat({ chatId, callbacks: mockCallbacks }),
        { initialProps: { chatId: 'chat_123' } }
      );

      await flush();
      expect(result.current.chat).toBeTruthy();
      const firstSession = activeSession!;

      const newChat = { ...mockChat, id: 'chat_456', name: 'New Chat' };
      vi.mocked(gremlinClient.getChat).mockResolvedValue(newChat);

      rerender({ chatId: 'chat_456' });

      await flush();
      expect(activeSession).not.toBe(firstSession);

      expect(firstSession.dispose).toHaveBeenCalled();
      expect(sessionConstructorCalls).toEqual([{ chatId: 'chat_123' }, { chatId: 'chat_456' }]);
      expect(gremlinClient.getChat).toHaveBeenCalledWith('chat_456');
    });
  });

  describe('Model Information', () => {
    it('provides current and parent API/model IDs', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.currentApiDefId).toBe('api_123');
      expect(result.current.currentModelId).toBe('gpt-4');
      expect(result.current.parentApiDefId).toBe('api_123');
      expect(result.current.parentModelId).toBe('gpt-4');
    });

    it('uses chat overrides for current and project for parent', async () => {
      const chatWithOverride: Chat = {
        ...mockChat,
        apiDefinitionId: 'api_override',
        modelId: 'claude-3',
      };
      vi.mocked(gremlinClient.getChat).mockResolvedValue(chatWithOverride);

      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.currentApiDefId).toBe('api_override');
      expect(result.current.currentModelId).toBe('claude-3');
      expect(result.current.parentApiDefId).toBe('api_123');
      expect(result.current.parentModelId).toBe('gpt-4');
    });
  });

  // ==========================================================================
  // Reconnect reconciliation
  // ==========================================================================

  describe('Reconnect reconciliation', () => {
    function makeMsg(id: string, role: 'user' | 'assistant' = 'user'): Message<unknown> {
      return {
        id,
        role,
        content: { type: 'text', content: `content-${id}` },
        timestamp: new Date('2024-01-01'),
      };
    }

    it('skips duplicate messages when snapshot replays identical history', async () => {
      const msgs = [
        makeMsg('m1'),
        makeMsg('m2', 'assistant'),
        makeMsg('m3'),
        makeMsg('m4', 'assistant'),
      ];
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();

      act(() => emitInitialSnapshot(msgs));
      expect(result.current.messages).toHaveLength(4);

      // Simulate reconnect — replay the exact same messages
      act(() => {
        activeSession!.fireEvent({ type: 'reconnect_start' });
        activeSession!.fireEvent({ type: 'chat_updated', chat: mockChat });
        for (const msg of msgs) {
          activeSession!.fireEvent({ type: 'message_created', message: msg });
        }
        activeSession!.fireEvent({ type: 'snapshot_complete' });
      });

      expect(result.current.messages).toHaveLength(4);
      expect(result.current.messages.map(m => m.id)).toEqual(['m1', 'm2', 'm3', 'm4']);
    });

    it('removes messages deleted on server during disconnect', async () => {
      const msgs = [
        makeMsg('m1'),
        makeMsg('m2', 'assistant'),
        makeMsg('m3'),
        makeMsg('m4', 'assistant'),
      ];
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();

      act(() => emitInitialSnapshot(msgs));
      expect(result.current.messages).toHaveLength(4);

      // Reconnect with m3 + m4 deleted on server
      act(() => {
        activeSession!.fireEvent({ type: 'reconnect_start' });
        activeSession!.fireEvent({ type: 'chat_updated', chat: mockChat });
        activeSession!.fireEvent({ type: 'message_created', message: msgs[0] });
        activeSession!.fireEvent({ type: 'message_created', message: msgs[1] });
        activeSession!.fireEvent({ type: 'snapshot_complete' });
      });

      expect(result.current.messages).toHaveLength(2);
      expect(result.current.messages.map(m => m.id)).toEqual(['m1', 'm2']);
    });

    it('appends new messages added on server during disconnect', async () => {
      const msgs = [makeMsg('m1'), makeMsg('m2', 'assistant')];
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();

      act(() => emitInitialSnapshot(msgs));
      expect(result.current.messages).toHaveLength(2);

      // Reconnect with new messages added after the existing ones
      const newMsg = makeMsg('m3');
      const newAssistant = makeMsg('m4', 'assistant');
      act(() => {
        activeSession!.fireEvent({ type: 'reconnect_start' });
        activeSession!.fireEvent({ type: 'chat_updated', chat: mockChat });
        for (const msg of [...msgs, newMsg, newAssistant]) {
          activeSession!.fireEvent({ type: 'message_created', message: msg });
        }
        activeSession!.fireEvent({ type: 'snapshot_complete' });
      });

      expect(result.current.messages).toHaveLength(4);
      expect(result.current.messages.map(m => m.id)).toEqual(['m1', 'm2', 'm3', 'm4']);
    });

    it('truncates and rebuilds when a middle message was deleted', async () => {
      const msgs = [
        makeMsg('m1'),
        makeMsg('m2', 'assistant'),
        makeMsg('m3'),
        makeMsg('m4', 'assistant'),
      ];
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();

      act(() => emitInitialSnapshot(msgs));
      expect(result.current.messages).toHaveLength(4);

      // Reconnect: m2 was deleted on server, so positions shift at index 1
      act(() => {
        activeSession!.fireEvent({ type: 'reconnect_start' });
        activeSession!.fireEvent({ type: 'chat_updated', chat: mockChat });
        activeSession!.fireEvent({ type: 'message_created', message: msgs[0] }); // m1 matches pos 0
        activeSession!.fireEvent({ type: 'message_created', message: msgs[2] }); // m3 at pos 1 — mismatch
        activeSession!.fireEvent({ type: 'message_created', message: msgs[3] }); // m4 appended
        activeSession!.fireEvent({ type: 'snapshot_complete' });
      });

      expect(result.current.messages).toHaveLength(3);
      expect(result.current.messages.map(m => m.id)).toEqual(['m1', 'm3', 'm4']);
    });

    it('handles complete replacement when first message differs', async () => {
      const msgs = [makeMsg('m1'), makeMsg('m2', 'assistant')];
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();

      act(() => emitInitialSnapshot(msgs));
      expect(result.current.messages).toHaveLength(2);

      // Reconnect with entirely different messages
      const newMsgs = [makeMsg('x1'), makeMsg('x2', 'assistant'), makeMsg('x3')];
      act(() => {
        activeSession!.fireEvent({ type: 'reconnect_start' });
        activeSession!.fireEvent({ type: 'chat_updated', chat: mockChat });
        for (const msg of newMsgs) {
          activeSession!.fireEvent({ type: 'message_created', message: msg });
        }
        activeSession!.fireEvent({ type: 'snapshot_complete' });
      });

      expect(result.current.messages).toHaveLength(3);
      expect(result.current.messages.map(m => m.id)).toEqual(['x1', 'x2', 'x3']);
    });

    it('strips unstable pending_tool_result messages and replaces with finalized version', async () => {
      const msgs = [makeMsg('m1'), makeMsg('m2', 'assistant')];
      const pendingToolMsg: Message<unknown> = {
        id: 'msg_pending_tool',
        role: 'user',
        content: {
          type: 'text',
          content: '',
          renderingContent: [
            {
              category: 'backstage',
              blocks: [
                {
                  type: 'tool_result',
                  tool_use_id: 'tu_1',
                  content: '',
                  name: 'minion',
                  status: 'running',
                },
              ],
            },
          ],
        },
        timestamp: new Date('2024-01-01'),
      };
      const finalizedToolMsg: Message<unknown> = {
        ...pendingToolMsg,
        content: {
          type: 'text',
          content: 'final result',
          renderingContent: [
            {
              category: 'backstage',
              blocks: [
                {
                  type: 'tool_result',
                  tool_use_id: 'tu_1',
                  content: 'final result',
                  name: 'minion',
                  status: 'complete',
                },
              ],
            },
          ],
        },
      };

      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();

      // Initial snapshot + pending tool result
      act(() => {
        emitInitialSnapshot(msgs);
        activeSession!.fireEvent({ type: 'pending_tool_result', message: pendingToolMsg });
      });
      expect(result.current.messages).toHaveLength(3);
      expect(result.current.messages[2].id).toBe('msg_pending_tool');

      // Reconnect — server has finalized the tool result
      act(() => {
        activeSession!.fireEvent({ type: 'reconnect_start' });
        activeSession!.fireEvent({ type: 'chat_updated', chat: mockChat });
        activeSession!.fireEvent({ type: 'message_created', message: msgs[0] });
        activeSession!.fireEvent({ type: 'message_created', message: msgs[1] });
        activeSession!.fireEvent({ type: 'message_created', message: finalizedToolMsg });
        activeSession!.fireEvent({ type: 'snapshot_complete' });
      });

      expect(result.current.messages).toHaveLength(3);
      const toolMsg = result.current.messages[2];
      expect(toolMsg.id).toBe('msg_pending_tool');
      expect(toolMsg.content.content).toBe('final result');
    });

    it('resets loopPhase to idle on reconnect_start', async () => {
      const msgs = [makeMsg('m1')];
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();

      act(() => emitInitialSnapshot(msgs));
      expect(result.current.snapshotLoading).toBe(false);

      // Start a loop to set loopPhase to pending
      act(() => {
        activeSession!.fireEvent({ type: 'loop_started', loopId: 'loop_1' });
      });
      expect(result.current.loopPhase).toBe('pending');

      // Reconnect resets loopPhase
      act(() => {
        activeSession!.fireEvent({ type: 'reconnect_start' });
      });
      expect(result.current.loopPhase).toBe('idle');
    });

    it('preserves in-flight pending_tool_result placeholder past snapshot_complete trim', async () => {
      // Repro for the streaming-vanishes-on-reconnect bug. Before the fix,
      // reconPosRef was never advanced when pending_tool_result added an
      // in-flight placeholder past the matched-prefix tail, so
      // snapshot_complete's slice(0, reconPosRef) trimmed the placeholder
      // away. The follow-up tool_block_update then had no target message to
      // attach renderingGroups to, and the minion's streaming progress was
      // invisible until the loop finished (or the user re-attached fresh).
      const msgs = [makeMsg('m1'), makeMsg('m2', 'assistant')];
      const pendingToolMsg: Message<unknown> = {
        id: 'msg_pending_tool',
        role: 'user',
        content: {
          type: 'text',
          content: '',
          renderingContent: [
            {
              category: 'backstage',
              blocks: [
                {
                  type: 'tool_result',
                  tool_use_id: 'tu_minion',
                  content: '',
                  name: 'minion',
                  status: 'running',
                },
              ],
            },
          ],
        },
        timestamp: new Date('2024-01-01'),
      };

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { result } = renderHook(() =>
          useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
        );
        await flush();
        expect(result.current.chat).toBeTruthy();

        act(() => emitInitialSnapshot(msgs));
        expect(result.current.messages).toHaveLength(2);

        // Disconnect mid-minion: reconnect snapshot replays the persisted
        // messages, the synthetic loop_started, then the pending placeholder
        // and its merged tool_block_update — same order GremlinServer.attachChat
        // emits in.
        act(() => {
          activeSession!.fireEvent({ type: 'reconnect_start' });
          activeSession!.fireEvent({ type: 'chat_updated', chat: mockChat });
          activeSession!.fireEvent({ type: 'message_created', message: msgs[0] });
          activeSession!.fireEvent({ type: 'message_created', message: msgs[1] });
          activeSession!.fireEvent({ type: 'loop_started', loopId: 'loop_1' });
          activeSession!.fireEvent({ type: 'pending_tool_result', message: pendingToolMsg });
          activeSession!.fireEvent({
            type: 'tool_block_update',
            toolUseId: 'tu_minion',
            block: {
              renderingGroups: [
                { category: 'text', blocks: [{ type: 'text', text: 'minion progress so far' }] },
              ],
              status: 'running',
            },
          });
          activeSession!.fireEvent({ type: 'snapshot_complete' });
        });

        // Advance past the 200ms streaming throttle for renderingGroups to populate.
        act(() => vi.advanceTimersByTime(250));

        expect(result.current.messages).toHaveLength(3);
        const placeholder = result.current.messages[2];
        expect(placeholder.id).toBe('msg_pending_tool');
        const block = (placeholder.content.renderingContent ?? [])[0]?.blocks[0];
        expect(block).toBeDefined();
        expect((block as { renderingGroups?: unknown[] }).renderingGroups).toBeDefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it('rehydrates minion streaming UI from tool_groups_snapshot on reconnect', async () => {
      // Wave 2 path: a reconnecting subscriber receives `tool_groups_snapshot`
      // from `GremlinServer.attachChat` carrying the assembled
      // `infoGroup` / `accumulatedGroups` / `streamingGroups` for each
      // in-flight minion. The frontend projects the snapshot into the
      // placeholder message's `renderingContent` and flips `loopPhase` to
      // `'streaming'` without waiting for the next live delta.
      const msgs = [makeMsg('m1'), makeMsg('m2', 'assistant')];
      const pendingToolMsg: Message<unknown> = {
        id: 'msg_pending_tool_2',
        role: 'user',
        content: {
          type: 'text',
          content: '',
          renderingContent: [
            {
              category: 'backstage',
              blocks: [
                {
                  type: 'tool_result',
                  tool_use_id: 'tu_minion_2',
                  content: '',
                  name: 'minion',
                  status: 'running',
                },
              ],
            },
          ],
        },
        timestamp: new Date('2024-01-01'),
      };

      const infoGroup = {
        category: 'backstage' as const,
        blocks: [{ type: 'tool_info' as const, input: 'go' }],
      };
      const streamingGroup = {
        category: 'text' as const,
        blocks: [{ type: 'text' as const, text: 'minion is thinking...' }],
      };

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { result } = renderHook(() =>
          useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
        );
        await flush();
        expect(result.current.chat).toBeTruthy();

        act(() => emitInitialSnapshot(msgs));
        expect(result.current.messages).toHaveLength(2);

        act(() => {
          activeSession!.fireEvent({ type: 'reconnect_start' });
          activeSession!.fireEvent({ type: 'chat_updated', chat: mockChat });
          activeSession!.fireEvent({ type: 'message_created', message: msgs[0] });
          activeSession!.fireEvent({ type: 'message_created', message: msgs[1] });
          activeSession!.fireEvent({ type: 'loop_started', loopId: 'loop_1' });
          activeSession!.fireEvent({ type: 'pending_tool_result', message: pendingToolMsg });
          // No live `tool_block_update.renderingGroups` this time — the
          // tool_groups_snapshot is the only carrier of in-flight content.
          activeSession!.fireEvent({
            type: 'tool_groups_snapshot',
            toolUseId: 'tu_minion_2',
            infoGroup,
            accumulatedGroups: [],
            streamingGroups: [streamingGroup],
          });
          activeSession!.fireEvent({ type: 'snapshot_complete' });
        });

        act(() => vi.advanceTimersByTime(250));

        expect(result.current.messages).toHaveLength(3);
        const placeholder = result.current.messages[2];
        expect(placeholder.id).toBe('msg_pending_tool_2');
        const block = (placeholder.content.renderingContent ?? [])[0]?.blocks[0] as {
          renderingGroups?: unknown[];
        };
        expect(block.renderingGroups).toBeDefined();
        expect(block.renderingGroups).toHaveLength(2); // info + streaming
        expect(result.current.loopPhase).toBe('streaming');
        expect(result.current.isLoading).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('rehydrates the in-flight assistant bubble from streaming_snapshot on reconnect', async () => {
      // Parallel to the tool_groups_snapshot path: a reconnecting subscriber
      // receives `streaming_snapshot` from `GremlinServer.attachChat` carrying
      // the partially-streamed assistant groups. The frontend applies them
      // directly so the bubble repaints immediately instead of going blank
      // until the next live `streaming_delta` (worst on claude-agent, whose
      // turns have long no-token gaps).
      const msgs = [makeMsg('m1'), makeMsg('m2', 'assistant')];
      const streamingGroup = {
        category: 'text' as const,
        blocks: [{ type: 'text' as const, text: 'partial answer so far' }],
      };

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { result } = renderHook(() =>
          useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
        );
        await flush();
        expect(result.current.chat).toBeTruthy();

        act(() => emitInitialSnapshot(msgs));
        expect(result.current.messages).toHaveLength(2);

        // reconnect_start clears any prior streaming groups; the snapshot refills
        // them via streaming_snapshot, which lands after snapshot_complete and
        // the (assistant) message_created that would otherwise clear the bubble.
        act(() => {
          activeSession!.fireEvent({ type: 'reconnect_start' });
          activeSession!.fireEvent({ type: 'chat_updated', chat: mockChat });
          activeSession!.fireEvent({ type: 'message_created', message: msgs[0] });
          activeSession!.fireEvent({ type: 'message_created', message: msgs[1] });
          activeSession!.fireEvent({ type: 'loop_started', loopId: 'loop_1' });
          activeSession!.fireEvent({ type: 'snapshot_complete' });
          activeSession!.fireEvent({ type: 'streaming_snapshot', groups: [streamingGroup] });
        });

        act(() => vi.advanceTimersByTime(250));

        expect(result.current.streamingGroups).toEqual([streamingGroup]);
        expect(result.current.isLoading).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('applies tool_groups_delta streaming_ops events to placeholder rendering', async () => {
      // Steady-state path: minion emits `tool_groups_delta` per upstream
      // chunk instead of full snapshots. Init seeds the accumulator,
      // subsequent `streaming_ops` deltas extend the text block. The frontend projects the assembled state into the
      // placeholder via the same `applyToolBlockBatch` machinery.
      const pendingToolMsg: Message<unknown> = {
        id: 'msg_pending_tool_3',
        role: 'user',
        content: {
          type: 'text',
          content: '',
          renderingContent: [
            {
              category: 'backstage',
              blocks: [
                {
                  type: 'tool_result',
                  tool_use_id: 'tu_minion_3',
                  content: '',
                  name: 'minion',
                  status: 'running',
                },
              ],
            },
          ],
        },
        timestamp: new Date('2024-01-01'),
      };

      const infoGroup = {
        category: 'backstage' as const,
        blocks: [{ type: 'tool_info' as const, input: 'go' }],
      };
      const initialStreaming = {
        category: 'text' as const,
        blocks: [{ type: 'text' as const, text: 'Hi' }],
      };

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { result } = renderHook(() =>
          useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
        );
        await flush();
        expect(result.current.chat).toBeTruthy();

        act(() => {
          emitInitialSnapshot([]);
        });

        act(() => {
          activeSession!.fireEvent({ type: 'loop_started', loopId: 'loop_1' });
          activeSession!.fireEvent({ type: 'pending_tool_result', message: pendingToolMsg });
          activeSession!.fireEvent({
            type: 'tool_groups_delta',
            toolUseId: 'tu_minion_3',
            delta: {
              kind: 'init',
              infoGroup,
              accumulatedGroups: [],
              streamingGroups: [initialStreaming],
            },
          });
          activeSession!.fireEvent({
            type: 'tool_groups_delta',
            toolUseId: 'tu_minion_3',
            delta: { kind: 'streaming_ops', ops: [{ op: 'append', g: 0, b: 0, text: ', world' }] },
          });
          activeSession!.fireEvent({
            type: 'tool_groups_delta',
            toolUseId: 'tu_minion_3',
            delta: { kind: 'streaming_ops', ops: [{ op: 'append', g: 0, b: 0, text: '!' }] },
          });
        });

        act(() => vi.advanceTimersByTime(250));

        const placeholder = result.current.messages.find(m => m.id === 'msg_pending_tool_3');
        expect(placeholder).toBeDefined();
        const block = (placeholder!.content.renderingContent ?? [])[0]?.blocks[0] as {
          renderingGroups?: { blocks: { type: string; text?: string }[] }[];
        };
        expect(block.renderingGroups).toBeDefined();
        // Assembled = [info, streaming]; streaming text is 'Hi, world!'
        expect(block.renderingGroups).toHaveLength(2);
        expect(block.renderingGroups![1].blocks[0]).toMatchObject({
          type: 'text',
          text: 'Hi, world!',
        });
        expect(result.current.loopPhase).toBe('streaming');
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps a completed tool block complete when a trailing groups delta flushes at loop end', async () => {
      // Repro for the hidden-minion-result-box bug: the minion emits a final
      // `tool_groups_delta` right before returning, so the groups dirty-set
      // is still populated at `loop_ended`. `flushThrottledBuffers` applies
      // the buffered `tool_block_update` (status: 'complete') first, then
      // the groups flush — which used to hard-code status: 'running' and
      // clobber the finished block, hiding the green result box until the
      // chat was reloaded from storage.
      const pendingToolMsg: Message<unknown> = {
        id: 'msg_pending_tool_4',
        role: 'user',
        content: {
          type: 'text',
          content: '',
          renderingContent: [
            {
              category: 'backstage',
              blocks: [
                {
                  type: 'tool_result',
                  tool_use_id: 'tu_minion_4',
                  content: '',
                  name: 'minion',
                  status: 'running',
                },
              ],
            },
          ],
        },
        timestamp: new Date('2024-01-01'),
      };

      const infoGroup = {
        category: 'backstage' as const,
        blocks: [{ type: 'tool_info' as const, input: 'go' }],
      };

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { result } = renderHook(() =>
          useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
        );
        await flush();
        expect(result.current.chat).toBeTruthy();

        act(() => {
          emitInitialSnapshot([]);
        });

        act(() => {
          activeSession!.fireEvent({ type: 'loop_started', loopId: 'loop_1' });
          activeSession!.fireEvent({ type: 'pending_tool_result', message: pendingToolMsg });
          activeSession!.fireEvent({
            type: 'tool_groups_delta',
            toolUseId: 'tu_minion_4',
            delta: {
              kind: 'init',
              infoGroup,
              accumulatedGroups: [],
              streamingGroups: [
                { category: 'text' as const, blocks: [{ type: 'text' as const, text: 'working' }] },
              ],
            },
          });
          // Final delta lands in the groups buffer, then the tool completes,
          // then the loop ends — all before any throttle timer fires.
          activeSession!.fireEvent({
            type: 'tool_groups_delta',
            toolUseId: 'tu_minion_4',
            delta: {
              kind: 'streaming_ops',
              ops: [{ op: 'append', g: 0, b: 0, text: '... done' }],
            },
          });
          activeSession!.fireEvent({
            type: 'tool_block_update',
            toolUseId: 'tu_minion_4',
            block: { status: 'complete', content: 'minion final answer' },
          });
          activeSession!.fireEvent({ type: 'loop_ended', loopId: 'loop_1', status: 'complete' });
        });

        const placeholder = result.current.messages.find(m => m.id === 'msg_pending_tool_4');
        expect(placeholder).toBeDefined();
        const block = (placeholder!.content.renderingContent ?? [])[0]?.blocks[0] as {
          status?: string;
          content?: string;
          renderingGroups?: { blocks: { type: string; text?: string }[] }[];
        };
        expect(block.status).toBe('complete');
        expect(block.content).toBe('minion final answer');
        // The trailing delta's groups still land — only status is protected.
        expect(block.renderingGroups).toBeDefined();
        expect(block.renderingGroups![1].blocks[0]).toMatchObject({
          type: 'text',
          text: 'working... done',
        });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // ==========================================================================
  // Streaming deltas
  // ==========================================================================

  describe('Streaming deltas', () => {
    const textGroup = (text: string) => ({
      category: 'text' as const,
      blocks: [{ type: 'text' as const, text }],
    });
    const append = (text: string): LoopEvent => ({
      type: 'streaming_delta',
      ops: [{ op: 'append', g: 0, b: 0, text }],
    });
    const assistantMsg: Message<unknown> = {
      id: 'msg_assistant_streamed',
      role: 'assistant',
      content: { type: 'text', content: 'Hello' },
      timestamp: new Date('2024-01-01'),
    };

    // Mount, deliver an empty snapshot and start a loop, under fake timers.
    async function mountStreaming() {
      const hook = renderHook(() => useChat({ chatId: 'chat_123', callbacks: mockCallbacks }));
      await act(async () => {});
      act(() => {
        emitInitialSnapshot([]);
        activeSession!.fireEvent({ type: 'loop_started', loopId: 'loop_1' });
        activeSession!.fireEvent({ type: 'streaming_start' });
        activeSession!.fireEvent({ type: 'first_chunk' });
      });
      return hook;
    }

    it('applies every delta and flushes the result after the 200 ms throttle', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { result } = await mountStreaming();
        act(() => {
          activeSession!.fireEvent({ type: 'streaming_delta', ops: [{ op: 'reset' }] });
          activeSession!.fireEvent({
            type: 'streaming_delta',
            ops: [{ op: 'add', g: 0, category: 'text', block: { type: 'text', text: 'He' } }],
          });
          activeSession!.fireEvent(append('l'));
          activeSession!.fireEvent(append('lo'));
        });
        // Throttled: nothing rendered yet.
        expect(result.current.streamingGroups).toEqual([]);

        act(() => vi.advanceTimersByTime(200));
        expect(result.current.streamingGroups).toEqual([textGroup('Hello')]);

        // Deltas in the next window build on the applied state.
        act(() => activeSession!.fireEvent(append(' world')));
        act(() => vi.advanceTimersByTime(200));
        expect(result.current.streamingGroups).toEqual([textGroup('Hello world')]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('uses streaming_snapshot as the base for the deltas after it', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { result } = await mountStreaming();
        act(() => activeSession!.fireEvent(append('stale')));
        act(() => {
          activeSession!.fireEvent({ type: 'streaming_snapshot', groups: [textGroup('Hel')] });
        });
        // Snapshot renders immediately, and cancels the pending flush.
        expect(result.current.streamingGroups).toEqual([textGroup('Hel')]);

        act(() => activeSession!.fireEvent(append('lo')));
        act(() => vi.advanceTimersByTime(200));
        expect(result.current.streamingGroups).toEqual([textGroup('Hello')]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reconnect_start clears the applied state and the pending flush', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { result } = await mountStreaming();
        act(() => {
          activeSession!.fireEvent({
            type: 'streaming_delta',
            ops: [{ op: 'add', g: 0, category: 'text', block: { type: 'text', text: 'old' } }],
          });
        });
        act(() => vi.advanceTimersByTime(200));
        expect(result.current.streamingGroups).toEqual([textGroup('old')]);

        act(() => {
          activeSession!.fireEvent(append(' pending'));
          activeSession!.fireEvent({ type: 'reconnect_start' });
        });
        act(() => vi.advanceTimersByTime(200));
        expect(result.current.streamingGroups).toEqual([]);

        // The replay's new stream starts from empty, not from 'old pending'.
        act(() => {
          activeSession!.fireEvent({
            type: 'streaming_delta',
            ops: [{ op: 'add', g: 0, category: 'text', block: { type: 'text', text: 'new' } }],
          });
        });
        act(() => vi.advanceTimersByTime(200));
        expect(result.current.streamingGroups).toEqual([textGroup('new')]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('an assistant message_created hides the bubble; the next reset starts a new one', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { result } = await mountStreaming();
        act(() => {
          activeSession!.fireEvent({
            type: 'streaming_delta',
            ops: [{ op: 'add', g: 0, category: 'text', block: { type: 'text', text: 'Hello' } }],
          });
          activeSession!.fireEvent({ type: 'message_created', message: assistantMsg });
        });
        act(() => vi.advanceTimersByTime(200));
        expect(result.current.streamingGroups).toEqual([]);

        act(() => {
          activeSession!.fireEvent({
            type: 'streaming_delta',
            ops: [
              { op: 'reset' },
              { op: 'add', g: 0, category: 'text', block: { type: 'text', text: 'Next' } },
            ],
          });
        });
        act(() => vi.advanceTimersByTime(200));
        expect(result.current.streamingGroups).toEqual([textGroup('Next')]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('an assistant message_created also drops the applied state, not just the bubble', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { result } = await mountStreaming();
        act(() => {
          activeSession!.fireEvent({ type: 'streaming_snapshot', groups: [textGroup('Hello')] });
          activeSession!.fireEvent({ type: 'message_created', message: assistantMsg });
          // No reset first: the add must open a fresh group, not join 'Hello'.
          activeSession!.fireEvent({
            type: 'streaming_delta',
            ops: [{ op: 'add', g: 0, category: 'text', block: { type: 'text', text: 'Next' } }],
          });
        });
        act(() => vi.advanceTimersByTime(200));
        expect(result.current.streamingGroups).toEqual([textGroup('Next')]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('loop_ended flushes then clears the streaming state', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { result } = await mountStreaming();
        act(() => {
          activeSession!.fireEvent({
            type: 'streaming_delta',
            ops: [{ op: 'add', g: 0, category: 'text', block: { type: 'text', text: 'x' } }],
          });
          activeSession!.fireEvent({ type: 'loop_ended', loopId: 'loop_1', status: 'complete' });
        });
        expect(result.current.streamingGroups).toEqual([]);

        // A later loop's first add lands on empty state.
        act(() => {
          activeSession!.fireEvent({
            type: 'streaming_delta',
            ops: [{ op: 'add', g: 0, category: 'text', block: { type: 'text', text: 'y' } }],
          });
        });
        act(() => vi.advanceTimersByTime(200));
        expect(result.current.streamingGroups).toEqual([textGroup('y')]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // ==========================================================================
  // Snapshot loading phase
  // ==========================================================================

  describe('Snapshot loading phase', () => {
    it('starts with snapshotLoading true', () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      expect(result.current.snapshotLoading).toBe(true);
    });

    it('clears snapshotLoading after snapshot_complete', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();

      expect(result.current.snapshotLoading).toBe(true);

      act(() => {
        emitInitialSnapshot();
      });

      expect(result.current.snapshotLoading).toBe(false);
    });

    it('re-enters snapshotLoading on reconnect_start and clears on snapshot_complete', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();

      act(() => emitInitialSnapshot());
      expect(result.current.snapshotLoading).toBe(false);

      act(() => {
        activeSession!.fireEvent({ type: 'reconnect_start' });
      });
      expect(result.current.snapshotLoading).toBe(true);

      act(() => {
        activeSession!.fireEvent({ type: 'chat_updated', chat: mockChat });
        activeSession!.fireEvent({ type: 'message_created', message: mockUserMessage });
        activeSession!.fireEvent({ type: 'snapshot_complete' });
      });

      expect(result.current.snapshotLoading).toBe(false);
    });

    it('suppresses showContinueBanner during snapshot loading', async () => {
      // A tool_result message at the tail would normally trigger the banner
      const toolResultMsg: Message<unknown> = {
        id: 'msg_toolresult',
        role: 'user',
        content: {
          type: 'text',
          content: '',
          fullContent: [{ type: 'tool_result', tool_use_id: 'tool_1', content: 'done' }],
          renderingContent: [
            {
              category: 'backstage',
              blocks: [
                { type: 'tool_result', tool_use_id: 'tool_1', content: 'done', name: 'test' },
              ],
            },
          ],
        },
        timestamp: new Date('2024-01-01'),
      };

      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();

      // Feed messages without snapshot_complete — still loading
      act(() => {
        activeSession!.fireEvent({ type: 'chat_updated', chat: mockChat });
        activeSession!.fireEvent({ type: 'message_created', message: mockUserMessage });
        activeSession!.fireEvent({ type: 'message_created', message: mockAssistantMessage });
        activeSession!.fireEvent({ type: 'message_created', message: toolResultMsg });
      });

      // Banner should be suppressed while snapshot is loading
      expect(result.current.snapshotLoading).toBe(true);
      expect(result.current.showContinueBanner).toBe(false);

      // Complete the snapshot
      act(() => {
        activeSession!.fireEvent({ type: 'snapshot_complete' });
      });

      expect(result.current.snapshotLoading).toBe(false);
      expect(result.current.showContinueBanner).toBe(true);
    });

    it('shows showContinueBanner for plain user message at tail', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();

      // Emit snapshot ending with a plain user message (no tool results)
      act(() => {
        activeSession!.fireEvent({ type: 'chat_updated', chat: mockChat });
        activeSession!.fireEvent({ type: 'message_created', message: mockUserMessage });
        activeSession!.fireEvent({ type: 'snapshot_complete' });
      });

      expect(result.current.snapshotLoading).toBe(false);
      expect(result.current.showContinueBanner).toBe(true);
    });

    it('suppresses unresolvedToolCalls during snapshot loading', async () => {
      const assistantWithToolUse: Message<unknown> = {
        id: 'msg_assistant_tooluse',
        role: 'assistant',
        content: {
          type: 'text',
          content: '',
          modelFamily: 'anthropic',
          fullContent: [{ type: 'tool_use', id: 'tool_1', name: 'ping', input: {} }],
          toolUseBlocks: [{ type: 'tool_use', id: 'tool_1', name: 'ping', input: {} }],
          renderingContent: [
            {
              category: 'backstage',
              blocks: [{ type: 'tool_use', id: 'tool_1', name: 'ping', input: {} }],
            },
          ],
        },
        timestamp: new Date('2024-01-01'),
      };

      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();

      // Feed messages without snapshot_complete
      act(() => {
        activeSession!.fireEvent({ type: 'chat_updated', chat: mockChat });
        activeSession!.fireEvent({ type: 'message_created', message: mockUserMessage });
        activeSession!.fireEvent({ type: 'message_created', message: assistantWithToolUse });
      });

      expect(result.current.snapshotLoading).toBe(true);
      expect(result.current.unresolvedToolCalls).toBeNull();

      // Complete the snapshot
      act(() => {
        activeSession!.fireEvent({ type: 'snapshot_complete' });
      });

      expect(result.current.snapshotLoading).toBe(false);
      expect(result.current.unresolvedToolCalls).not.toBeNull();
      expect(result.current.unresolvedToolCalls).toHaveLength(1);
    });

    it('resets snapshotLoading to true when chatId changes', async () => {
      const { result, rerender } = renderHook(
        ({ chatId }) => useChat({ chatId, callbacks: mockCallbacks }),
        { initialProps: { chatId: 'chat_123' } }
      );
      await flush();
      expect(result.current.chat).toBeTruthy();

      act(() => emitInitialSnapshot());
      expect(result.current.snapshotLoading).toBe(false);

      const newChat = { ...mockChat, id: 'chat_456', name: 'New Chat' };
      vi.mocked(gremlinClient.getChat).mockResolvedValue(newChat);

      rerender({ chatId: 'chat_456' });

      expect(result.current.snapshotLoading).toBe(true);
    });
  });

  describe('Snapshot batching', () => {
    function replayMessage(i: number): Message<unknown> {
      return {
        id: `msg_replay_${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: { type: 'text', content: `message ${i}` },
        timestamp: new Date('2024-01-01'),
      };
    }

    it('commits a snapshot replay in one render instead of one per message', async () => {
      let renders = 0;
      const { result } = renderHook(() => {
        renders++;
        return useChat({ chatId: 'chat_123', callbacks: mockCallbacks });
      });
      await flush();
      expect(result.current.chat).toBeTruthy();
      act(() => activeSession!.fireEvent({ type: 'chat_updated', chat: mockChat }));

      const rendersBeforeReplay = renders;
      // Each event in its own act — like separate worker/WebSocket messages
      for (let i = 0; i < 50; i++) {
        act(() => activeSession!.fireEvent({ type: 'message_created', message: replayMessage(i) }));
      }
      expect(result.current.messages).toHaveLength(0);
      expect(renders).toBe(rendersBeforeReplay);

      act(() => activeSession!.fireEvent({ type: 'snapshot_complete' }));

      expect(result.current.messages).toHaveLength(50);
      expect(result.current.messages[49].id).toBe('msg_replay_49');
      expect(result.current.snapshotLoading).toBe(false);
      expect(renders - rendersBeforeReplay).toBeLessThanOrEqual(2);
    });

    it('fires onMessagesLoaded once, with the full committed list', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();

      const replay = [replayMessage(0), replayMessage(1), replayMessage(2)];
      act(() => emitInitialSnapshot(replay));
      act(() => activeSession!.fireEvent({ type: 'message_created', message: replayMessage(3) }));

      expect(mockCallbacks.onMessagesLoaded).toHaveBeenCalledTimes(1);
      expect(mockCallbacks.onMessagesLoaded).toHaveBeenCalledWith('chat_123', replay);
      expect(result.current.messages).toHaveLength(4);
    });

    it('lands a tool_block_update flushed mid-snapshot on its placeholder', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { result } = renderHook(() =>
          useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
        );
        await act(async () => {});

        const pendingToolMsg: Message<unknown> = {
          id: 'msg_pending_tool',
          role: 'user',
          content: {
            type: 'text',
            content: '',
            renderingContent: [
              {
                category: 'backstage',
                blocks: [
                  {
                    type: 'tool_result',
                    tool_use_id: 'tu_1',
                    content: '',
                    name: 'minion',
                    status: 'running',
                  },
                ],
              },
            ],
          },
          timestamp: new Date('2024-01-01'),
        };

        act(() => {
          activeSession!.fireEvent({ type: 'chat_updated', chat: mockChat });
          activeSession!.fireEvent({ type: 'message_created', message: replayMessage(0) });
          activeSession!.fireEvent({ type: 'pending_tool_result', message: pendingToolMsg });
          activeSession!.fireEvent({
            type: 'tool_block_update',
            toolUseId: 'tu_1',
            block: { content: 'partial output' },
          });
        });
        // The 200 ms tool-block throttle fires before snapshot_complete arrives
        act(() => vi.advanceTimersByTime(250));
        expect(result.current.messages).toHaveLength(0);

        act(() => activeSession!.fireEvent({ type: 'snapshot_complete' }));

        expect(result.current.messages.map(m => m.id)).toEqual([
          'msg_replay_0',
          'msg_pending_tool',
        ]);
        const block = result.current.messages[1].content.renderingContent![0].blocks[0];
        expect((block as { content: string }).content).toBe('partial output');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('Message Queue', () => {
    it('tracks queue_updated events across snapshot replay and live updates and resets on chat switch', async () => {
      const { result, rerender } = renderHook(
        ({ id }) => useChat({ chatId: id, callbacks: mockCallbacks }),
        { initialProps: { id: 'chat_123' } }
      );
      await flush();

      act(() => {
        activeSession!.fireEvent({ type: 'chat_updated', chat: mockChat });
        activeSession!.fireEvent({
          type: 'queue_updated',
          items: [{ id: 'qmsg_1', content: 'Wait for me', createdAt: 100 }],
          paused: false,
        });
        activeSession!.fireEvent({ type: 'snapshot_complete' });
      });

      expect(result.current.queuedMessages).toEqual([
        { id: 'qmsg_1', content: 'Wait for me', createdAt: 100 },
      ]);
      expect(result.current.queuePaused).toBe(false);
      expect(result.current.queuePauseReason).toBeUndefined();

      act(() => {
        activeSession!.fireEvent({
          type: 'queue_updated',
          items: [{ id: 'qmsg_1', content: 'Wait for me', createdAt: 100 }],
          paused: true,
          pauseReason: 'soft_stopped',
        });
      });

      expect(result.current.queuePaused).toBe(true);
      expect(result.current.queuePauseReason).toBe('soft_stopped');

      // Switching chats immediately resets queue state
      rerender({ id: 'chat_456' });
      expect(result.current.queuedMessages).toEqual([]);
      expect(result.current.queuePaused).toBe(false);
      expect(result.current.queuePauseReason).toBeUndefined();
    });

    it('exposes enqueue/update/remove/clear/resume queue actions and alerts on failures', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      act(() => emitInitialSnapshot());

      // Rejects blank messages locally without hitting the session
      expect(await result.current.enqueueMessage('   ')).toBe(false);
      expect(activeSession!.enqueueMessage).not.toHaveBeenCalled();

      expect(await result.current.enqueueMessage('Next question')).toBe(true);
      expect(activeSession!.enqueueMessage).toHaveBeenCalledWith('Next question', undefined);

      expect(await result.current.updateQueuedMessage('qmsg_1', 'Edited')).toBe(true);
      expect(activeSession!.updateQueuedMessage).toHaveBeenCalledWith('qmsg_1', 'Edited');

      expect(await result.current.removeQueuedMessage('qmsg_1')).toBe(true);
      expect(activeSession!.removeQueuedMessage).toHaveBeenCalledWith('qmsg_1');

      expect(await result.current.clearMessageQueue()).toBe(true);
      expect(activeSession!.clearMessageQueue).toHaveBeenCalledTimes(1);

      let resumed = false;
      await act(async () => {
        resumed = await result.current.resumeMessageQueue();
      });
      expect(resumed).toBe(true);
      expect(activeSession!.resumeMessageQueue).toHaveBeenCalledTimes(1);
      expect(result.current.loopPhase).toBe('pending');

      // Failure alerts and resets phase to idle
      activeSession!.resumeMessageQueue.mockRejectedValueOnce(
        new ProtocolError('CHAT_BUSY', 'already running')
      );
      await act(async () => {
        resumed = await result.current.resumeMessageQueue();
      });
      expect(resumed).toBe(false);
      expect(result.current.loopPhase).toBe('idle');
      expect(alerts.showAlert).toHaveBeenCalled();
    });

    it('blocks resumeMessageQueue when the chat is locked by an incomplete tail', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      act(() => {
        emitInitialSnapshot();
        activeSession!.fireEvent({ type: 'lock_state_changed', locked: true });
      });

      const resumed = await result.current.resumeMessageQueue();
      expect(resumed).toBe(false);
      expect(activeSession!.resumeMessageQueue).not.toHaveBeenCalled();
      expect(alerts.showAlert).toHaveBeenCalledWith(
        'Chat Locked',
        expect.stringContaining('aborted')
      );
    });

    it('computes resolvedMidLoopMode from active API definition, model metadata, and reasoning settings', async () => {
      const anthropicDef: APIDefinition = {
        ...mockApiDefinition,
        id: 'api_anth_queue',
        apiType: 'anthropic',
        baseUrl: '',
      };
      vi.mocked(gremlinClient.getAPIDefinition).mockResolvedValue(anthropicDef);
      vi.mocked(gremlinClient.getProject).mockResolvedValue({
        ...mockProject,
        apiDefinitionId: 'api_anth_queue',
        modelId: 'claude-opus-4-6',
        enableReasoning: true,
      });

      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();

      // Official Anthropic + Opus 4.6 -> beside-tool-result
      expect(result.current.resolvedMidLoopMode).toBe('beside-tool-result');

      // Explicit thinkingKeepTurns: 1 on chat drops back to not-supported under Default (Decision #2)
      act(() => {
        activeSession!.fireEvent({
          type: 'chat_updated',
          chat: { ...mockChat, agentConfig: { thinkingKeepTurns: 1 } },
        });
      });
      expect(result.current.resolvedMidLoopMode).toBe('not-supported');
    });
  });
});
