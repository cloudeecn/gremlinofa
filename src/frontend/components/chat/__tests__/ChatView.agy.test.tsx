import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type {
  APIDefinition,
  APIType,
  Chat,
  Message,
  Model,
} from '../../../../shared/protocol/types';

const apiDefinitions: APIDefinition[] = [
  {
    id: 'api_anthropic',
    name: 'Anthropic',
    apiType: 'anthropic',
    apiKey: 'sk-ant',
    baseUrl: '',
    createdAt: new Date(2026, 0, 1),
    updatedAt: new Date(2026, 0, 1),
  },
  {
    id: 'api_agy',
    name: 'Antigravity',
    apiType: 'agy',
    apiKey: '',
    baseUrl: '',
    createdAt: new Date(2026, 0, 1),
    updatedAt: new Date(2026, 0, 1),
  },
];

const models = new Map<string, Model[]>([
  [
    'api_anthropic',
    [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', apiType: 'anthropic' } as Model],
  ],
  ['api_agy', [{ id: 'gemini-3-pro', name: 'Gemini 3 Pro', apiType: 'agy' } as Model]],
]);

vi.mock('../../../client', () => ({
  gremlinClient: {
    getAttachments: vi.fn().mockResolvedValue([]),
    getVfsAdapter: () => ({ readDir: async () => [] }),
  },
  activeLoopsStore: { getSnapshot: () => [] },
}));

vi.mock('../../../hooks/useApp', () => ({
  useApiDefinitions: () => apiDefinitions,
  useModels: () => models,
}));

const chatState = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('../../../hooks/useChat', () => ({
  useChat: () => chatState.current,
}));

import ChatView from '../ChatView';

function userMessage(id: string, text = 'hello'): Message<unknown> {
  return {
    id,
    role: 'user',
    timestamp: new Date(2026, 0, 1),
    content: {
      type: 'text',
      content: text,
      renderingContent: [{ category: 'text', blocks: [{ type: 'text', text }] }],
    },
  } as Message<unknown>;
}

function assistantMessage(
  id: string,
  modelFamily: APIType,
  opts: { content?: string; stopReason?: Message<unknown>['content']['stopReason'] } = {}
): Message<unknown> {
  const text = opts.content ?? 'reply';
  return {
    id,
    role: 'assistant',
    timestamp: new Date(2026, 0, 1),
    content: {
      type: 'text',
      content: text,
      modelFamily,
      stopReason: opts.stopReason,
      renderingContent: text ? [{ category: 'text', blocks: [{ type: 'text', text }] }] : [],
    },
  } as Message<unknown>;
}

function makeChatState(chatOverrides: Partial<Chat>, messages: Message<unknown>[]) {
  const noop = async () => {};
  const handedOff = async () => true;
  return {
    chat: {
      id: 'chat_1',
      projectId: 'proj_1',
      name: 'Chat',
      apiDefinitionId: 'api_anthropic',
      modelId: 'claude-sonnet-4-6',
      createdAt: new Date(2026, 0, 1),
      lastModifiedAt: new Date(2026, 0, 1),
      ...chatOverrides,
    },
    project: null,
    messages,
    isLoading: false,
    loopPhase: 'idle',
    showContinueBanner: false,
    tokenUsage: { input: 0, output: 0, cost: 0 },
    minionTokenUsage: { input: 0, output: 0, cost: 0 },
    streamingGroups: [],
    currentApiDefId: chatOverrides.apiDefinitionId ?? 'api_anthropic',
    currentModelId: chatOverrides.modelId ?? 'claude-sonnet-4-6',
    parentApiDefId: 'api_anthropic',
    parentModelId: 'claude-sonnet-4-6',
    unresolvedToolCalls: null,
    softStopRequested: false,
    dummyHookStatus: null,
    isLockedByIncompleteTail: false,
    snapshotLoading: false,
    sendMessage: handedOff,
    sendEditedMessage: async () => 'sent' as const,
    editMessage: noop,
    forkChat: async () => null,
    overrideModel: noop,
    updateAgentConfig: noop,
    setActiveHook: noop,
    updateChatMetadata: noop,
    isPinned: false,
    setPinned: noop,
    resolvePendingToolCalls: handedOff,
    rollbackToMessage: noop,
    requestSoftStop: () => {},
    continueAfterToolStop: noop,
  };
}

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

function openProviderDropdown(currentProviderName = 'Anthropic') {
  render(
    <MemoryRouter>
      <ChatView chatId="chat_1" />
    </MemoryRouter>
  );
  // Click the header model selector button.
  fireEvent.click(screen.getByText(/▼/).closest('button')!);
  // Open the provider dropdown inside ModelSelector.
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  fireEvent.click(within(dialog).getAllByText(currentProviderName)[0].closest('button')!);
}

function expandAllMessageDetails() {
  for (const button of screen.getAllByLabelText('Message details')) {
    fireEvent.click(button);
  }
}

describe('ChatView agy provider-switch guard and append-only actions', () => {
  beforeAll(() => {
    globalThis.IntersectionObserver =
      FakeIntersectionObserver as unknown as typeof IntersectionObserver;
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia;
  });

  afterAll(() => {
    globalThis.IntersectionObserver = originalIO;
    globalThis.ResizeObserver = originalRO;
    window.matchMedia = originalMatchMedia;
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('allows selecting agy on a fresh empty chat', () => {
    chatState.current = makeChatState({}, []);
    openProviderDropdown();
    expect(screen.getByText('Antigravity')).toBeInTheDocument();
  });

  it('hides agy when the chat already has non-agy assistant replies, while keeping edit/rollback', () => {
    chatState.current = makeChatState({}, [userMessage('u1'), assistantMessage('a1', 'anthropic')]);
    openProviderDropdown();
    expect(screen.queryByText('Antigravity')).not.toBeInTheDocument();

    expandAllMessageDetails();
    expect(screen.getByTitle('Edit message')).toBeInTheDocument();
    expect(screen.getByTitle('Roll back to here')).toBeInTheDocument();
    expect(screen.getByTitle('Fork chat from here')).toBeInTheDocument();
  });

  it('allows selecting agy and keeps messages fork-only on an active agy chat', () => {
    chatState.current = makeChatState(
      {
        agySessionId: 'agy-sess-1',
        apiDefinitionId: 'api_agy',
        modelId: 'gemini-3-pro',
      },
      [userMessage('u1'), assistantMessage('a1', 'agy')]
    );
    openProviderDropdown('Antigravity');
    expect(screen.getAllByText('Antigravity').length).toBeGreaterThanOrEqual(2);

    expandAllMessageDetails();
    expect(screen.queryByTitle('Edit message')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Roll back to here')).not.toBeInTheDocument();
    expect(screen.getByTitle('Fork chat from here')).toBeInTheDocument();
  });

  it('allows selecting agy and treats cloned/promoted agyForkFromSessionId chats as append-only', () => {
    chatState.current = makeChatState(
      {
        agyForkFromSessionId: 'agy-parent-1',
        apiDefinitionId: 'api_agy',
        modelId: 'gemini-3-pro',
      },
      [userMessage('u1'), assistantMessage('a1', 'agy')]
    );
    openProviderDropdown('Antigravity');
    expect(screen.getAllByText('Antigravity').length).toBeGreaterThanOrEqual(2);

    expandAllMessageDetails();
    expect(screen.queryByTitle('Edit message')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Roll back to here')).not.toBeInTheDocument();
    expect(screen.getByTitle('Fork chat from here')).toBeInTheDocument();
  });

  it('hides agy when an agy chat has later received a non-agy assistant reply', () => {
    chatState.current = makeChatState({ agySessionId: 'agy-sess-1' }, [
      userMessage('u1'),
      assistantMessage('a1', 'agy'),
      userMessage('u2'),
      assistantMessage('a2', 'anthropic'),
    ]);
    openProviderDropdown();
    expect(screen.queryByText('Antigravity')).not.toBeInTheDocument();
  });

  it('hides agy when the chat is marked agyUnavailable', () => {
    chatState.current = makeChatState({ agyUnavailable: true }, [
      userMessage('u1'),
      assistantMessage('a1', 'agy'),
    ]);
    openProviderDropdown();
    expect(screen.queryByText('Antigravity')).not.toBeInTheDocument();
  });
});
