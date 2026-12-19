import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { MockInstance } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import type {
  APIDefinition,
  APIType,
  Chat,
  Message,
  Model,
} from '../../../../shared/protocol/types';
import type { MessageAction } from '../types';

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
  {
    id: 'api_claude_agent',
    name: 'Claude Agent',
    apiType: 'claude-agent',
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
  opts: {
    stopReason?: Message<unknown>['content']['stopReason'];
    /** The turn's agy stamp; absent on legacy (pre-stamp) agy turns. */
    agyMessageId?: string;
    incomplete?: boolean;
  } = {}
): Message<unknown> {
  return {
    id,
    role: 'assistant',
    timestamp: new Date(2026, 0, 1),
    content: {
      type: 'text',
      content: 'reply',
      modelFamily,
      stopReason: opts.stopReason,
      renderingContent: [{ category: 'text', blocks: [{ type: 'text', text: 'reply' }] }],
    },
    ...(opts.agyMessageId ? { metadata: { agyMessageId: opts.agyMessageId } } : {}),
    ...(opts.incomplete ? { incomplete: true } : {}),
  } as Message<unknown>;
}

type ChatState = ReturnType<typeof makeChatState>;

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
    queuedMessages: [],
    queuePaused: false,
    queuePauseReason: undefined,
    resolvedMidLoopMode: 'not-supported' as const,
    sendMessage: handedOff,
    sendEditedMessage: async () => 'sent' as const,
    editMessage: vi.fn(noop),
    rollbackBeforeMessage: vi.fn(noop),
    forkChat: vi.fn(async (): Promise<{ id: string } | null> => null),
    overrideModel: noop,
    updateAgentConfig: noop,
    setActiveHook: noop,
    updateChatMetadata: noop,
    isPinned: false,
    setPinned: noop,
    resolvePendingToolCalls: handedOff,
    rollbackToMessage: vi.fn(noop),
    requestSoftStop: () => {},
    continueAfterToolStop: vi.fn(noop),
    enqueueMessage: vi.fn(handedOff),
    updateQueuedMessage: vi.fn(handedOff),
    removeQueuedMessage: vi.fn(handedOff),
    clearMessageQueue: vi.fn(handedOff),
    resumeMessageQueue: vi.fn(handedOff),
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

function LocationProbe() {
  return <output aria-label="Location">{useLocation().pathname}</output>;
}

/** Mounts ChatView once; `show` swaps what useChat returns and re-renders in place. */
function mountChat(initial: ChatState) {
  chatState.current = initial;
  const tree = () => (
    <MemoryRouter initialEntries={['/chat/chat_1']}>
      <ChatView chatId="chat_1" />
      <LocationProbe />
    </MemoryRouter>
  );
  const view = render(tree());
  return {
    show(next: ChatState) {
      chatState.current = next;
      view.rerender(tree());
    },
  };
}

const AGY_CHAT: Partial<Chat> = {
  agySessionId: 'agy-sess-1',
  apiDefinitionId: 'api_agy',
  modelId: 'gemini-3-pro',
};

const CLAUDE_AGENT_CHAT: Partial<Chat> = {
  claudeAgentSessionId: 'sdk-1',
  apiDefinitionId: 'api_claude_agent',
  modelId: 'claude-sonnet-4-6',
};

const ACTION_TITLES: [MessageAction, string][] = [
  ['edit', 'Edit message'],
  ['fork', 'Fork chat from here'],
  ['rollback', 'Roll back to here'],
];

/** The actions each rendered bubble offers, by message id, e.g. `{ u1: 'edit,fork' }`. */
function offeredActions(): Record<string, string> {
  for (const details of document.querySelectorAll<HTMLElement>(
    '[aria-label="Message details"][aria-expanded="false"]'
  )) {
    fireEvent.click(details);
  }
  const offered: Record<string, MessageAction[]> = {};
  for (const bubble of document.querySelectorAll('[data-message-id]')) {
    offered[bubble.getAttribute('data-message-id')!] = [];
  }
  for (const [action, title] of ACTION_TITLES) {
    for (const button of screen.queryAllByTitle(title)) {
      offered[button.closest('[data-message-id]')!.getAttribute('data-message-id')!].push(action);
    }
  }
  return Object.fromEntries(Object.entries(offered).map(([id, actions]) => [id, actions.join()]));
}

const actionButton = (title: string, messageId: string) =>
  within(document.querySelector<HTMLElement>(`[data-message-id="${messageId}"]`)!).getByTitle(
    title
  );

const click = (element: HTMLElement) => act(async () => fireEvent.click(element));

describe('ChatView on agy and claude-agent chats', () => {
  let confirm: MockInstance<Window['confirm']>;
  let alert: MockInstance<Window['alert']>;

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
    localStorage.clear();
    confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
  });

  afterEach(() => {
    confirm.mockRestore();
    alert.mockRestore();
  });

  it('offers agy as a provider only while the history allows it', () => {
    const cases: [string, ChatState, boolean][] = [
      [
        'active agy chat',
        makeChatState(AGY_CHAT, [
          userMessage('u1'),
          assistantMessage('a1', 'agy', { agyMessageId: 'step-1' }),
        ]),
        true,
      ],
      ['fresh empty chat', makeChatState({}, []), true],
      [
        'chat with an anthropic reply',
        makeChatState({}, [userMessage('u1'), assistantMessage('a1', 'anthropic')]),
        false,
      ],
      [
        'agy chat that later got an anthropic reply',
        makeChatState({ agySessionId: 'agy-sess-1' }, [
          userMessage('u1'),
          assistantMessage('a1', 'agy'),
          userMessage('u2'),
          assistantMessage('a2', 'anthropic'),
        ]),
        false,
      ],
      [
        'chat marked agyUnavailable',
        makeChatState({ agyUnavailable: true }, [userMessage('u1'), assistantMessage('a1', 'agy')]),
        false,
      ],
    ];
    // One open provider list, opened on the agy chat with agy selected; each
    // case re-renders the chat underneath it
    const chat = mountChat(cases[0][1]);
    fireEvent.click(screen.getByText(/▼/).closest('button')!);
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const trigger = within(dialog).getAllByText('Antigravity')[0].closest('button')!;
    fireEvent.click(trigger);
    const offeredProviders = () =>
      apiDefinitions
        .map(def => def.name)
        .filter(name =>
          within(dialog)
            .queryAllByText(name)
            .some(el => !trigger.contains(el))
        );

    for (const [label, state, agyOffered] of cases) {
      chat.show(state);
      expect
        .soft(offeredProviders(), label)
        .toEqual(
          agyOffered ? ['Anthropic', 'Antigravity', 'Claude Agent'] : ['Anthropic', 'Claude Agent']
        );
    }
  });

  it('gates per-message actions on agy stamps as an agy chat moves on, and matches other providers otherwise', async () => {
    const stamped = (id: string) => assistantMessage(id, 'agy', { agyMessageId: `step-${id}` });
    const preStampHistory = [
      userMessage('u1'),
      assistantMessage('a1', 'agy'),
      userMessage('u2'),
      stamped('a2'),
      userMessage('u3'),
      stamped('a3'),
    ];

    const fresh = makeChatState(AGY_CHAT, [
      userMessage('u1'),
      stamped('a1'),
      userMessage('u2'),
      stamped('a2'),
    ]);
    const chat = mountChat(fresh);
    // Every turn stamped: Edit and Fork everywhere, Rollback on replies, never on user messages
    expect
      .soft(offeredActions(), 'all turns stamped')
      .toEqual({ u1: 'edit,fork', a1: 'rollback', u2: 'edit,fork', a2: '' });

    // A chat from before stamping, its last turn stopped: a1 can't be kept without
    // a later anchor, and the stopped tail can't rewind, so the aborted banner stays
    const stoppedPreStamp = {
      ...makeChatState(AGY_CHAT, [
        userMessage('u1'),
        assistantMessage('a1', 'agy'),
        userMessage('u2'),
        assistantMessage('a2', 'agy', { stopReason: 'aborted', incomplete: true }),
      ]),
      isLockedByIncompleteTail: true,
    };
    chat.show(stoppedPreStamp);
    expect
      .soft(offeredActions(), 'pre-stamp turn, stopped tail')
      .toEqual({ u1: 'edit,fork', a1: '', u2: 'fork', a2: '' });
    expect.soft(screen.queryByText('Last message was aborted.')).toBeInTheDocument();
    expect.soft(screen.queryByText('Last turn was stopped.')).not.toBeInTheDocument();
    await click(screen.getByText('Delete Message'));
    expect(stoppedPreStamp.editMessage).toHaveBeenCalledWith('chat_1', 'a2', '');

    // Two stamped turns later, cuts after a2 have an anchor again
    const resumed = makeChatState(AGY_CHAT, preStampHistory);
    chat.show(resumed);
    const preStampActions = {
      u1: 'edit,fork',
      a1: '',
      u2: 'fork',
      a2: 'rollback',
      u3: 'edit,fork',
      a3: '',
    };
    expect.soft(offeredActions(), 'stamped turns after a pre-stamp one').toEqual(preStampActions);
    expect.soft(screen.queryByText('Last message was aborted.')).not.toBeInTheDocument();
    await click(actionButton('Roll back to here', 'a2'));
    expect(resumed.rollbackToMessage).toHaveBeenCalledWith('chat_1', 'a2');

    // A clone waiting to fork its source session follows the same rules
    const forkPending = makeChatState(
      {
        ...AGY_CHAT,
        agySessionId: undefined,
        agyForkFromSessionId: 'agy-parent-1',
        agyForkFromMessageId: 'step-a3',
      },
      preStampHistory
    );
    chat.show(forkPending);
    expect.soft(offeredActions(), 'fork pending').toEqual(preStampActions);

    // The backend refuses to fork an agy chat mid-turn; the next fork goes through
    forkPending.forkChat
      .mockRejectedValueOnce(new Error('chat chat_1 has a running loop; stop it before cloning'))
      .mockResolvedValueOnce({ id: 'chat_2' });
    await click(actionButton('Fork chat from here', 'u1'));
    expect(forkPending.forkChat).toHaveBeenLastCalledWith('chat_1', 'u1');
    expect(alert).toHaveBeenCalledWith(expect.stringContaining('Fork failed'));
    expect(alert).toHaveBeenCalledWith(expect.stringContaining('running loop'));
    expect(screen.getByLabelText('Location')).toHaveTextContent('/chat/chat_1');
    await click(actionButton('Fork chat from here', 'u2'));
    expect(screen.getByLabelText('Location')).toHaveTextContent('/chat/chat_2');

    // No agy lineage: the list-wide actions. claude-agent drops Fork (unimplemented
    // for SDK sessions) and user-message Rollback (it only resumes at replies)
    chat.show(
      makeChatState({}, [
        userMessage('u1'),
        assistantMessage('a1', 'anthropic'),
        userMessage('u2'),
        assistantMessage('a2', 'anthropic'),
      ])
    );
    expect
      .soft(offeredActions(), 'anthropic chat')
      .toEqual({ u1: 'edit,fork,rollback', a1: 'rollback', u2: 'edit,fork,rollback', a2: '' });
    chat.show(
      makeChatState(CLAUDE_AGENT_CHAT, [
        userMessage('u1'),
        assistantMessage('a1', 'claude-agent'),
        userMessage('u2'),
        assistantMessage('a2', 'claude-agent'),
      ])
    );
    expect
      .soft(offeredActions(), 'claude-agent chat')
      .toEqual({ u1: 'edit', a1: 'rollback', u2: 'edit', a2: '' });
  });

  const HEADLINES = [
    'Last turn was stopped.',
    'Last turn failed.',
    'Your last message got no reply.',
  ];
  const bannerHeadline = () => HEADLINES.find(text => screen.queryByText(text)) ?? null;
  const composer = () => screen.getByLabelText<HTMLTextAreaElement>('Message');
  const sendButton = () => screen.getByLabelText('Send message');
  const typeDraft = () => fireEvent.change(composer(), { target: { value: 'a draft' } });

  // Both managed-loop providers lock a stopped, failed or unanswered tail the same way
  describe.each([
    { provider: 'agy', row: AGY_CHAT, stamp: (id: string) => ({ agyMessageId: `step-${id}` }) },
    { provider: 'claude-agent', row: CLAUDE_AGENT_CHAT, stamp: () => ({}) },
  ] as const)('managed-loop tail banner on $provider', ({ provider, row, stamp }) => {
    const reply = (id: string) => assistantMessage(id, provider, stamp(id));
    const failedReply = (id: string, failure: Parameters<typeof assistantMessage>[2]) =>
      assistantMessage(id, provider, failure);

    it('locks the tail through stop, failure and no reply, and stands aside otherwise', async () => {
      const answered = [userMessage('u1'), reply('a1')];
      const question = userMessage('u2', 'second question');
      const chat = mountChat(makeChatState(row, answered));
      expect.soft(bannerHeadline(), 'answered').toBeNull();
      typeDraft();
      expect.soft(sendButton(), 'answered').toBeEnabled();

      const stopped = {
        ...makeChatState(row, [
          ...answered,
          question,
          failedReply('a2', { stopReason: 'aborted', incomplete: true }),
        ]),
        isLockedByIncompleteTail: true,
      };
      chat.show(stopped);
      expect.soft(bannerHeadline(), 'stopped').toBe('Last turn was stopped.');
      expect
        .soft(screen.queryByText('Edit your message, or roll back to before it, to continue.'))
        .toBeInTheDocument();
      expect.soft(screen.queryByText('Last message was aborted.')).not.toBeInTheDocument();
      expect.soft(screen.queryByText('Continue')).not.toBeInTheDocument();
      expect.soft(sendButton(), 'stopped, with a draft').toBeDisabled();

      // Edit takes over the draft (after asking) and lifts the lock until cancelled
      await click(screen.getByText('Edit message'));
      expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('Replace your draft?'));
      expect(screen.getByText(/Editing:/).parentElement).toHaveTextContent('second question');
      expect.soft(bannerHeadline(), 'editing').toBeNull();
      expect.soft(sendButton(), 'editing').toBeEnabled();
      await click(screen.getByText('Cancel'));
      expect.soft(bannerHeadline(), 'edit cancelled').toBe('Last turn was stopped.');

      // Rolling back deletes the stopped message, so it waits for a confirm
      confirm.mockReturnValueOnce(false);
      await click(screen.getByText('Roll back to before it'));
      expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('Roll Back'));
      expect(stopped.rollbackBeforeMessage).not.toHaveBeenCalled();
      await click(screen.getByText('Roll back to before it'));
      expect(stopped.rollbackBeforeMessage).toHaveBeenCalledExactlyOnceWith('chat_1', 'u2');

      // The very first turn failing leaves nothing to keep, which still rewinds
      chat.show(makeChatState(row, [question, failedReply('a2', { stopReason: 'error' })]));
      expect.soft(bannerHeadline(), 'first turn failed').toBe('Last turn failed.');
      expect.soft(screen.queryByText('Continue')).not.toBeInTheDocument();

      // Unanswered: Continue re-sends it, in place of the suspended-after-tools banner
      const unanswered = {
        ...makeChatState(row, [...answered, question]),
        showContinueBanner: true,
      };
      chat.show(unanswered);
      typeDraft();
      expect.soft(bannerHeadline(), 'unanswered').toBe('Your last message got no reply.');
      expect.soft(screen.queryByText(/Ready to continue/)).not.toBeInTheDocument();
      expect.soft(sendButton(), 'unanswered, with a draft').toBeDisabled();
      await click(screen.getByText('Continue'));
      expect(unanswered.continueAfterToolStop).toHaveBeenCalled();

      // A running loop is answering the tail; a DUMMY hook's tail is the hook's to answer
      chat.show({
        ...unanswered,
        showContinueBanner: false,
        isLoading: true,
        loopPhase: 'streaming',
      });
      expect.soft(bannerHeadline(), 'loop running').toBeNull();
      chat.show(makeChatState({ ...row, activeHook: 'example' }, [...answered, question]));
      expect.soft(bannerHeadline(), 'hooked').toBeNull();

      // Switching the chat to an API provider drops the lock at once
      const onApiProvider = {
        currentApiDefId: 'api_anthropic',
        currentModelId: 'claude-sonnet-4-6',
      };
      chat.show({ ...unanswered, ...onApiProvider });
      expect.soft(bannerHeadline(), 'unanswered on an API provider').toBeNull();
      expect.soft(screen.queryByText(/Ready to continue/)).toBeInTheDocument();
      chat.show({ ...stopped, ...onApiProvider });
      expect.soft(bannerHeadline(), 'stopped on an API provider').toBeNull();
      expect.soft(screen.queryByText('Last message was aborted.')).toBeInTheDocument();
    });
  });
});
