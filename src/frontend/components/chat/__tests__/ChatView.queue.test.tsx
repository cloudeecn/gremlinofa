import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { APIDefinition, Chat, Message } from '../../../../shared/protocol/types';

const apiDefinitions: APIDefinition[] = [
  {
    id: 'api_anth',
    name: 'Anthropic',
    apiType: 'anthropic',
    baseUrl: '',
    apiKey: 'sk-ant',
    createdAt: new Date(2026, 0, 1),
    updatedAt: new Date(2026, 0, 1),
  },
];

vi.mock('../../../client', () => ({
  gremlinClient: {
    getAttachments: vi.fn().mockResolvedValue([]),
    getVfsAdapter: () => ({ readDir: async () => [] }),
  },
  activeLoopsStore: { getSnapshot: () => [] },
}));

vi.mock('../../../hooks/useApp', () => ({
  useApiDefinitions: () => apiDefinitions,
  useModels: () => new Map(),
}));

const chatState = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('../../../hooks/useChat', () => ({
  useChat: () => chatState.current,
}));

import ChatView from '../ChatView';

class FakeIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

class FakeResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const originalIO = globalThis.IntersectionObserver;
const originalRO = globalThis.ResizeObserver;
const originalMatchMedia = window.matchMedia;

function makeChatState(overrides: Record<string, unknown> = {}) {
  const noop = async () => {};
  const handedOff = async () => true;
  const chat: Chat = {
    id: 'chat_1',
    projectId: 'proj_1',
    name: 'Queue Chat',
    apiDefinitionId: 'api_anth',
    modelId: 'claude-opus-4-6',
    createdAt: new Date(2026, 0, 1),
    lastModifiedAt: new Date(2026, 0, 1),
  };
  return {
    chat,
    project: null,
    messages: [] as Message<unknown>[],
    isLoading: false,
    loopPhase: 'idle',
    showContinueBanner: false,
    tokenUsage: { input: 0, output: 0, cost: 0 },
    minionTokenUsage: { input: 0, output: 0, cost: 0 },
    streamingGroups: [],
    currentApiDefId: 'api_anth',
    currentModelId: 'claude-opus-4-6',
    parentApiDefId: 'api_anth',
    parentModelId: 'claude-opus-4-6',
    unresolvedToolCalls: null,
    softStopRequested: false,
    dummyHookStatus: null,
    isLockedByIncompleteTail: false,
    snapshotLoading: false,
    queuedMessages: [],
    queuePaused: false,
    queuePauseReason: undefined,
    resolvedMidLoopMode: 'beside-tool-result' as const,
    sendMessage: vi.fn(handedOff),
    sendEditedMessage: vi.fn(async () => 'sent' as const),
    editMessage: vi.fn(noop),
    rollbackBeforeMessage: vi.fn(noop),
    forkChat: vi.fn(async () => null),
    overrideModel: vi.fn(noop),
    updateAgentConfig: vi.fn(noop),
    setActiveHook: vi.fn(noop),
    updateChatMetadata: vi.fn(noop),
    isPinned: false,
    setPinned: vi.fn(noop),
    resolvePendingToolCalls: vi.fn(handedOff),
    rollbackToMessage: vi.fn(noop),
    requestSoftStop: vi.fn(),
    continueAfterToolStop: vi.fn(noop),
    enqueueMessage: vi.fn(handedOff),
    updateQueuedMessage: vi.fn(handedOff),
    removeQueuedMessage: vi.fn(handedOff),
    clearMessageQueue: vi.fn(handedOff),
    resumeMessageQueue: vi.fn(handedOff),
    ...overrides,
  };
}

function renderChatView(state: Record<string, unknown>) {
  chatState.current = state;
  return render(
    <MemoryRouter>
      <ChatView chatId="chat_1" />
    </MemoryRouter>
  );
}

describe('ChatView message queue integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    globalThis.IntersectionObserver =
      FakeIntersectionObserver as unknown as typeof IntersectionObserver;
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockReturnValue({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    });
  });

  afterEach(() => {
    globalThis.IntersectionObserver = originalIO;
    globalThis.ResizeObserver = originalRO;
    Object.defineProperty(window, 'matchMedia', { writable: true, value: originalMatchMedia });
  });

  it('queues typed messages while a loop is running, clears composer, and restores on failure', async () => {
    const enqueueMessage = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const state = makeChatState({
      isLoading: true,
      loopPhase: 'streaming',
      enqueueMessage,
      queuedMessages: [{ id: 'qmsg_1', content: 'Already queued', createdAt: 100 }],
    });
    renderChatView(state);

    expect(screen.getByText('Queued (1)')).toBeInTheDocument();
    expect(screen.getByText('Next turn')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stop after current step' })).toBeInTheDocument();

    const textbox = screen.getByRole('textbox', { name: 'Message' });
    fireEvent.change(textbox, { target: { value: 'Follow up 1' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Queue message' }));
    });
    expect(enqueueMessage).toHaveBeenCalledWith('Follow up 1', undefined);
    expect(textbox).toHaveValue('');

    // Failure restores the draft into the composer
    fireEvent.change(textbox, { target: { value: 'Will fail' } });
    await act(async () => {
      fireEvent.keyDown(textbox, { key: 'Enter' });
    });
    expect(enqueueMessage).toHaveBeenCalledWith('Will fail', undefined);
    expect(textbox).toHaveValue('Will fail');
  });

  it('routes submits to enqueueMessage when idle with a paused queue, and lets Send all resume', async () => {
    const enqueueMessage = vi.fn(async () => true);
    const sendMessage = vi.fn(async () => true);
    const resumeMessageQueue = vi.fn(async () => true);
    const clearMessageQueue = vi.fn(async () => true);

    renderChatView(
      makeChatState({
        isLoading: false,
        loopPhase: 'idle',
        queuePaused: true,
        queuePauseReason: 'error',
        queuedMessages: [{ id: 'qmsg_1', content: 'Paused item', createdAt: 100 }],
        enqueueMessage,
        sendMessage,
        resumeMessageQueue,
        clearMessageQueue,
      })
    );

    expect(screen.getByText('Paused (after error)')).toBeInTheDocument();

    const textbox = screen.getByRole('textbox', { name: 'Message' });
    fireEvent.change(textbox, { target: { value: 'Another item' } });
    await act(async () => {
      fireEvent.keyDown(textbox, { key: 'Enter' });
    });
    expect(enqueueMessage).toHaveBeenCalledWith('Another item', undefined);
    expect(sendMessage).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send all' }));
    });
    expect(resumeMessageQueue).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    });
    expect(clearMessageQueue).toHaveBeenCalledTimes(1);
  });
});
