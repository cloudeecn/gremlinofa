import { renderHook, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useChat } from '../useChat';
import { generateUniqueId } from '../../../shared/protocol/idGenerator';
import * as alerts from '../../lib/alerts';
import { ProtocolError } from '../../../shared/protocol/protocolError';
import type {
  CarriedInjection,
  Chat,
  Project,
  Message,
  APIDefinition,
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
    messages: Message<unknown>[] = [mockUserMessage, mockAssistantMessage]
  ) {
    if (!activeSession) throw new Error('no active session');
    activeSession.fireEvent({ type: 'chat_updated', chat: mockChat });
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

  describe('updateAgentConfig', () => {
    const mount = async () => {
      const hook = renderHook(() => useChat({ chatId: 'chat_123', callbacks: mockCallbacks }));
      await flush();
      expect(hook.result.current.chat).toBeTruthy();
      return hook;
    };

    it('patches the layer and adopts the backend’s merged row', async () => {
      // `chat_updated` overwrites `chat` wholesale from the backend, so an
      // optimistic-only write can flicker back during a live loop. Adopting
      // the merged return is what closes that race.
      const merged = { ...mockChat, agentConfig: { temperature: 0.2 }, name: 'Renamed elsewhere' };
      vi.mocked(gremlinClient.patchChat).mockResolvedValue(merged as never);

      const { result } = await mount();
      await act(async () => {
        await result.current.updateAgentConfig({ temperature: 0.2 });
      });

      expect(gremlinClient.patchChat).toHaveBeenCalledWith(
        'chat_123',
        { agentConfig: { temperature: 0.2 } },
        { touch: true }
      );
      expect(result.current.chat?.agentConfig).toEqual({ temperature: 0.2 });
      // The merged row won, not the optimistic one.
      expect(result.current.chat?.name).toBe('Renamed elsewhere');
    });

    it('rolls the layer back and rejects when the patch fails', async () => {
      vi.mocked(gremlinClient.patchChat).mockRejectedValueOnce(new Error('offline'));

      const { result } = await mount();
      await act(async () => {
        await expect(result.current.updateAgentConfig({ temperature: 0.2 })).rejects.toThrow(
          'offline'
        );
      });

      expect(result.current.chat?.agentConfig).toBeUndefined();
    });

    it('clears the layer through unset, not an undefined field', async () => {
      // The JSON wire drops undefined-valued keys, so `{ agentConfig: undefined }`
      // would be a silent no-op patch instead of a clear.
      const merged = { ...mockChat };
      vi.mocked(gremlinClient.patchChat).mockResolvedValue(merged as never);

      const { result } = await mount();
      await act(async () => {
        await result.current.updateAgentConfig(undefined);
      });

      expect(gremlinClient.patchChat).toHaveBeenCalledWith(
        'chat_123',
        {},
        { touch: true, unset: ['agentConfig'] }
      );
      expect(result.current.chat?.agentConfig).toBeUndefined();
    });

    it('does not resurrect a cleared layer on a later chat_updated', async () => {
      vi.mocked(gremlinClient.patchChat).mockResolvedValue({ ...mockChat } as never);
      const { result } = await mount();
      await act(async () => {
        await result.current.updateAgentConfig(undefined);
      });

      act(() => {
        activeSession?.fireEvent({
          type: 'chat_updated',
          chat: { ...mockChat, agentConfig: undefined },
        } as never);
      });

      expect(result.current.chat?.agentConfig).toBeUndefined();
    });

    it('exposes the project so the panel has something to inherit from', async () => {
      const { result } = await mount();
      expect(result.current.project?.id).toBe('proj_123');
    });
  });

  describe('setActiveHook', () => {
    const mount = async () => {
      const hook = renderHook(() => useChat({ chatId: 'chat_123', callbacks: mockCallbacks }));
      await flush();
      expect(hook.result.current.chat).toBeTruthy();
      return hook;
    };

    it('attaches a hook by name and adopts the merged row', async () => {
      vi.mocked(gremlinClient.patchChat).mockResolvedValue({
        ...mockChat,
        activeHook: 'example',
      } as never);

      const { result } = await mount();
      await act(async () => {
        await result.current.setActiveHook('example');
      });

      expect(gremlinClient.patchChat).toHaveBeenCalledWith(
        'chat_123',
        { activeHook: 'example' },
        { touch: true }
      );
      expect(result.current.chat?.activeHook).toBe('example');
    });

    it('detaches through unset', async () => {
      vi.mocked(gremlinClient.patchChat).mockResolvedValue({ ...mockChat } as never);

      const { result } = await mount();
      await act(async () => {
        await result.current.setActiveHook(null);
      });

      expect(gremlinClient.patchChat).toHaveBeenCalledWith(
        'chat_123',
        {},
        { touch: true, unset: ['activeHook'] }
      );
      expect(result.current.chat?.activeHook).toBeUndefined();
    });

    it('rolls back and rejects when the patch fails', async () => {
      vi.mocked(gremlinClient.patchChat).mockRejectedValueOnce(new Error('offline'));

      const { result } = await mount();
      await act(async () => {
        await expect(result.current.setActiveHook('example')).rejects.toThrow('offline');
      });

      expect(result.current.chat?.activeHook).toBeUndefined();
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

    it('refuses to send when the chat is locked by an incomplete tail', async () => {
      const incompleteAssistant: Message<unknown> = {
        ...mockAssistantMessage,
        id: 'msg_assistant_partial',
        incomplete: true,
      };

      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();

      act(() => {
        emitInitialSnapshot([mockUserMessage, incompleteAssistant]);
        // Phase 1.7: backend pushes the lock state via lock_state_changed
        // immediately before snapshot_complete. Tests drive it explicitly.
        activeSession!.fireEvent({ type: 'lock_state_changed', locked: true });
      });

      expect(result.current.isLockedByIncompleteTail).toBe(true);

      expect(await result.current.sendMessage('chat_123', 'Test')).toBe(false);

      expect(activeSession?.send).not.toHaveBeenCalled();
      expect(alerts.showAlert).toHaveBeenCalledWith(
        'Chat Locked',
        expect.stringContaining('aborted')
      );
    });
  });

  describe('editMessage', () => {
    it('truncates messages and calls deleteMessageAndAfter', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();

      act(() => {
        emitInitialSnapshot();
      });

      expect(result.current.messages).toHaveLength(2);

      await act(async () => {
        await result.current.editMessage('chat_123', 'msg_assistant_1', '');
      });

      expect(gremlinClient.deleteMessageAndAfter).toHaveBeenCalledWith(
        'chat_123',
        'msg_assistant_1'
      );
      expect(mockCallbacks.onMessagesRemovedOnAndAfter).toHaveBeenCalled();
      // Edited message + everything after dropped from local state.
      expect(result.current.messages.find(m => m.id === 'msg_assistant_1')).toBeUndefined();
    });

    it('recalculates context window usage from the previous assistant message', async () => {
      const messages: Message<unknown>[] = [
        mockUserMessage,
        {
          ...mockAssistantMessage,
          id: 'msg_assistant_1',
          metadata: { ...mockAssistantMessage.metadata!, contextWindowUsage: 100 },
        },
        {
          ...mockAssistantMessage,
          id: 'msg_assistant_2',
          metadata: { ...mockAssistantMessage.metadata!, contextWindowUsage: 150 },
        },
      ];

      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();

      act(() => {
        emitInitialSnapshot(messages);
      });

      expect(result.current.messages).toHaveLength(3);

      // Edit the last assistant — should pick up CWU from msg_assistant_1
      await act(async () => {
        await result.current.editMessage('chat_123', 'msg_assistant_2', '');
      });

      expect(gremlinClient.patchChat).toHaveBeenCalledWith(
        'chat_123',
        expect.objectContaining({ contextWindowUsage: 100 }),
        expect.objectContaining({ touch: true })
      );
    });

    it('ignores mismatched chatId', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();

      await result.current.editMessage('chat_different', 'msg_1', '');

      expect(gremlinClient.deleteMessageAndAfter).not.toHaveBeenCalled();
    });
  });

  describe('rollbackToMessage', () => {
    it('keeps target message and deletes everything after', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();
      act(() => emitInitialSnapshot());
      expect(result.current.messages).toHaveLength(2);

      await act(async () => {
        await result.current.rollbackToMessage('chat_123', 'msg_user_1');
      });

      // Target message kept, assistant message deleted
      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0].id).toBe('msg_user_1');
      expect(gremlinClient.deleteMessageAndAfter).toHaveBeenCalledWith(
        'chat_123',
        'msg_assistant_1'
      );
      expect(mockCallbacks.onMessagesRemovedOnAndAfter).toHaveBeenCalledWith(
        'chat_123',
        'msg_assistant_1'
      );
    });

    it('is a no-op when target is the last message', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();
      act(() => emitInitialSnapshot());
      expect(result.current.messages).toHaveLength(2);

      await act(async () => {
        await result.current.rollbackToMessage('chat_123', 'msg_assistant_1');
      });

      expect(result.current.messages).toHaveLength(2);
      expect(gremlinClient.deleteMessageAndAfter).not.toHaveBeenCalled();
    });

    it('ignores mismatched chatId', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();

      await result.current.rollbackToMessage('chat_different', 'msg_user_1');

      expect(gremlinClient.deleteMessageAndAfter).not.toHaveBeenCalled();
    });
  });

  describe('sendEditedMessage', () => {
    it('deletes the edited message and everything after it, then sends', async () => {
      const order: string[] = [];
      vi.mocked(gremlinClient.deleteMessageAndAfter).mockImplementation(async () => {
        order.push('delete');
      });

      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();
      act(() => emitInitialSnapshot());
      expect(result.current.messages).toHaveLength(2);
      activeSession!.send.mockImplementation(async () => {
        order.push('send');
      });

      let outcome: string | undefined;
      await act(async () => {
        outcome = await result.current.sendEditedMessage('chat_123', 'msg_user_1', 'Hello again');
      });

      expect(outcome).toBe('sent');
      expect(gremlinClient.deleteMessageAndAfter).toHaveBeenCalledWith('chat_123', 'msg_user_1');
      expect(activeSession?.send).toHaveBeenCalledWith('Hello again', undefined, undefined);
      expect(order).toEqual(['delete', 'send']);
      expect(result.current.messages).toHaveLength(0);
      expect(result.current.loopPhase).toBe('pending');
    });

    it('puts the messages back and reports untouched when the truncation fails', async () => {
      vi.mocked(gremlinClient.patchChat).mockRejectedValueOnce(new Error('storage offline'));
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();
      act(() => emitInitialSnapshot());
      expect(result.current.messages).toHaveLength(2);

      let outcome: string | undefined;
      await act(async () => {
        outcome = await result.current.sendEditedMessage('chat_123', 'msg_user_1', 'Hello again');
      });

      expect(outcome).toBe('untouched');
      expect(result.current.messages.map(m => m.id)).toEqual(['msg_user_1', 'msg_assistant_1']);
      expect(result.current.chat?.contextWindowUsage).toBe(150);
      expect(gremlinClient.deleteMessageAndAfter).not.toHaveBeenCalled();
      expect(activeSession?.send).not.toHaveBeenCalled();
      expect(alerts.showAlert).toHaveBeenCalledWith('Edit failed', 'storage offline');
    });

    it('reports truncated when the old message is gone but the loop does not start', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();
      act(() => emitInitialSnapshot());
      expect(result.current.messages).toHaveLength(2);
      activeSession!.send.mockRejectedValueOnce(new ProtocolError('CHAT_BUSY', 'busy'));

      let outcome: string | undefined;
      await act(async () => {
        outcome = await result.current.sendEditedMessage('chat_123', 'msg_user_1', 'Hello again');
      });

      expect(outcome).toBe('truncated');
      expect(result.current.loopPhase).toBe('idle');
    });

    it('goes through on a chat locked by an incomplete tail, which the edit deletes', async () => {
      const incompleteAssistant: Message<unknown> = {
        ...mockAssistantMessage,
        id: 'msg_assistant_partial',
        incomplete: true,
      };
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();
      act(() => {
        emitInitialSnapshot([mockUserMessage, incompleteAssistant]);
        activeSession!.fireEvent({ type: 'lock_state_changed', locked: true });
      });
      expect(result.current.isLockedByIncompleteTail).toBe(true);

      await act(async () => {
        await result.current.sendEditedMessage('chat_123', 'msg_user_1', 'Try again');
      });

      expect(activeSession?.send).toHaveBeenCalledWith('Try again', undefined, undefined);
      expect(alerts.showAlert).not.toHaveBeenCalled();
    });

    it('sends as a new message when the edited one is gone', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();
      act(() => emitInitialSnapshot());
      expect(result.current.messages).toHaveLength(2);

      let outcome: string | undefined;
      await act(async () => {
        outcome = await result.current.sendEditedMessage('chat_123', 'msg_gone', 'Still here');
      });

      expect(outcome).toBe('sent');
      expect(gremlinClient.deleteMessageAndAfter).not.toHaveBeenCalled();
      expect(activeSession?.send).toHaveBeenCalledWith('Still here', undefined, undefined);
      expect(result.current.messages).toHaveLength(2);
    });
  });

  describe('carried injected files', () => {
    const injection: CarriedInjection = {
      mode: 'inline',
      before: [{ path: '/a.md', display: '=== /a.md ===\nalpha' }],
      after: [],
      endMarker: true,
    };

    it('hands the carried files to the session with the edited message', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();
      act(() => emitInitialSnapshot());
      expect(result.current.messages).toHaveLength(2);

      await act(async () => {
        await result.current.sendEditedMessage(
          'chat_123',
          'msg_user_1',
          'Hello again',
          undefined,
          injection
        );
      });

      expect(activeSession?.send).toHaveBeenCalledWith('Hello again', undefined, injection);
    });

    it('treats carried files as content when there is no text', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();
      act(() => emitInitialSnapshot());
      expect(result.current.messages).toHaveLength(2);

      let sent: boolean | undefined;
      await act(async () => {
        sent = await result.current.sendMessage('chat_123', '', undefined, injection);
      });

      expect(sent).toBe(true);
      expect(activeSession?.send).toHaveBeenCalledWith('', undefined, injection);
    });
  });

  describe('forkChat', () => {
    it('calls cloneChat and returns the new chat id', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();
      act(() => emitInitialSnapshot());

      const forkedChat = await result.current.forkChat('chat_123', 'msg_user_1');

      expect(gremlinClient.cloneChat).toHaveBeenCalledWith('chat_123', 'msg_user_1', 'Hello');
      expect(forkedChat?.id).toBe('chat_forked');
    });

    it('ignores mismatched chatId', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();

      const forkedChat = await result.current.forkChat('chat_different', 'msg_1');

      expect(forkedChat).toBeNull();
      expect(gremlinClient.cloneChat).not.toHaveBeenCalled();
    });
  });

  describe('overrideModel', () => {
    it('updates chat with new API definition and model', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();

      await result.current.overrideModel('chat_123', 'api_new', 'gpt-3.5');

      expect(gremlinClient.patchChat).toHaveBeenCalledWith(
        'chat_123',
        expect.objectContaining({ apiDefinitionId: 'api_new', modelId: 'gpt-3.5' }),
        expect.objectContaining({ touch: true })
      );
      expect(mockCallbacks.onChatMetadataChanged).toHaveBeenCalled();
    });

    it('rolls the override back and rejects when the patch fails', async () => {
      vi.mocked(gremlinClient.patchChat).mockRejectedValueOnce(new Error('offline'));
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );
      await flush();
      expect(result.current.chat).toBeTruthy();

      await act(async () => {
        await expect(
          result.current.overrideModel('chat_123', 'api_new', 'gpt-3.5')
        ).rejects.toThrow('offline');
      });

      expect(result.current.chat?.apiDefinitionId).toBeNull();
      expect(result.current.chat?.modelId).toBeNull();
    });

    it('ignores mismatched chatId', async () => {
      const { result } = renderHook(() =>
        useChat({ chatId: 'chat_123', callbacks: mockCallbacks })
      );

      await flush();
      expect(result.current.chat).toBeTruthy();

      const callsBefore = vi.mocked(gremlinClient.patchChat).mock.calls.length;
      await result.current.overrideModel('chat_different', 'api_new', 'gpt-3.5');
      expect(vi.mocked(gremlinClient.patchChat).mock.calls.length).toBe(callsBefore);
    });
  });

  describe('updateChatMetadata', () => {
    const mount = async () => {
      const hook = renderHook(() => useChat({ chatId: 'chat_123', callbacks: mockCallbacks }));
      await flush();
      expect(hook.result.current.chat).toBeTruthy();
      return hook;
    };

    it('shows the edit at once, clears a summary through unset, and adopts the merged row', async () => {
      vi.mocked(gremlinClient.getChat).mockResolvedValue({ ...mockChat, summary: 'Old summary' });
      let resolvePatch: (chat: Chat) => void = () => {};
      vi.mocked(gremlinClient.patchChat).mockReturnValueOnce(
        new Promise(resolve => {
          resolvePatch = resolve;
        })
      );
      const { result } = await mount();

      let save!: Promise<void>;
      act(() => {
        save = result.current.updateChatMetadata('chat_123', { name: 'New Name' }, ['summary']);
      });

      // No touch: the chat keeps its place in the project list
      expect(gremlinClient.patchChat).toHaveBeenCalledWith(
        'chat_123',
        { name: 'New Name' },
        { unset: ['summary'] }
      );
      expect(result.current.chat?.name).toBe('New Name');
      expect(result.current.chat).not.toHaveProperty('summary');
      expect(result.current.chat?.lastModifiedAt).toEqual(mockChat.lastModifiedAt);
      expect(mockCallbacks.onChatMetadataChanged).toHaveBeenLastCalledWith(
        'chat_123',
        expect.objectContaining({ name: 'New Name' })
      );

      const merged = { ...mockChat, name: 'New Name', totalInputTokens: 900 };
      await act(async () => {
        resolvePatch(merged);
        await save;
      });

      expect(result.current.chat).toEqual(merged);
      expect(mockCallbacks.onChatMetadataChanged).toHaveBeenLastCalledWith('chat_123', merged);
    });

    it('rolls back only the edited fields, keeping what changed meanwhile', async () => {
      vi.mocked(gremlinClient.getChat).mockResolvedValue({ ...mockChat, summary: 'Old summary' });
      let rejectPatch: (err: Error) => void = () => {};
      vi.mocked(gremlinClient.patchChat).mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          rejectPatch = reject;
        })
      );
      const { result } = await mount();

      let save!: Promise<void>;
      act(() => {
        save = result.current.updateChatMetadata('chat_123', { summary: 'New summary' });
      });
      expect(gremlinClient.patchChat).toHaveBeenCalledWith(
        'chat_123',
        { summary: 'New summary' },
        { unset: [] }
      );
      expect(result.current.chat?.summary).toBe('New summary');
      // A loop's totals and an agent's retitle land while the save is in flight
      act(() => {
        activeSession!.fireEvent({
          type: 'chat_updated',
          chat: {
            ...mockChat,
            name: 'Agent title',
            summary: 'New summary',
            totalInputTokens: 900,
          },
        });
      });
      await act(async () => {
        rejectPatch(new Error('offline'));
        await expect(save).rejects.toThrow('offline');
      });

      expect(result.current.chat?.summary).toBe('Old summary');
      expect(result.current.chat?.name).toBe('Agent title');
      expect(result.current.chat?.totalInputTokens).toBe(900);
    });

    it('ignores a call for another chat', async () => {
      const { result } = await mount();

      await act(async () => {
        await result.current.updateChatMetadata('chat_different', { name: 'New Name' });
      });

      expect(gremlinClient.patchChat).not.toHaveBeenCalled();
      expect(result.current.chat?.name).toBe('Test Chat');
    });
  });

  describe('pinning', () => {
    const mount = async () => {
      const hook = renderHook(() => useChat({ chatId: 'chat_123', callbacks: mockCallbacks }));
      await flush();
      expect(hook.result.current.project).toBeTruthy();
      return hook;
    };

    it('follows the project and adopts the one setChatPinned returns', async () => {
      vi.mocked(gremlinClient.getProject).mockResolvedValue({
        ...mockProject,
        pinnedChatIds: ['chat_123'],
      });
      const { result } = await mount();
      expect(result.current.isPinned).toBe(true);

      vi.mocked(gremlinClient.setChatPinned).mockResolvedValueOnce({
        ...mockProject,
        pinnedChatIds: ['chat_other'],
      });
      await act(async () => {
        await result.current.setPinned(false);
      });
      expect(gremlinClient.setChatPinned).toHaveBeenLastCalledWith('chat_123', false);
      expect(result.current.isPinned).toBe(false);
      expect(result.current.project?.pinnedChatIds).toEqual(['chat_other']);

      vi.mocked(gremlinClient.setChatPinned).mockResolvedValueOnce({
        ...mockProject,
        pinnedChatIds: ['chat_123', 'chat_other'],
      });
      await act(async () => {
        await result.current.setPinned(true);
      });
      expect(gremlinClient.setChatPinned).toHaveBeenLastCalledWith('chat_123', true);
      expect(result.current.isPinned).toBe(true);

      // A pin change pushed by the backend shows up too
      act(() => {
        activeSession!.fireEvent({ type: 'project_updated', project: mockProject });
      });
      expect(result.current.isPinned).toBe(false);
      // Pinning never touches the chat
      expect(gremlinClient.patchChat).not.toHaveBeenCalled();
    });

    it('alerts and keeps the pin state when setChatPinned fails', async () => {
      vi.mocked(gremlinClient.setChatPinned).mockRejectedValueOnce(new Error('offline'));
      const { result } = await mount();

      await act(async () => {
        await result.current.setPinned(true);
      });

      expect(alerts.showAlert).toHaveBeenCalledWith('Chat not pinned', 'offline');
      expect(result.current.isPinned).toBe(false);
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
});
