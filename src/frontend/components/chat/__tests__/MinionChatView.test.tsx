import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { MockInstance } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import MinionChatView from '../MinionChatView';
import type { MinionChat, Message, TokenUsage } from '../../../../shared/protocol/types';

vi.mock('../../../hooks/useIsMobile', () => ({
  useIsMobile: vi.fn(() => false),
}));

const mockUseMinionChat = vi.fn();
vi.mock('../../../hooks/useMinionChat', () => ({
  useMinionChat: (...args: unknown[]) => mockUseMinionChat(...args),
}));

// The list shows the props it got; its handlers are kept to drive the view's own
let capturedOnDeleteMessage: ((messageId: string) => Promise<void>) | undefined;
let capturedOnAction: ((action: string, messageId: string) => Promise<void>) | undefined;
vi.mock('../MessageList', () => ({
  default: ({
    messages,
    onAction,
    actions,
    actionsByMessageId,
    onDeleteMessage,
    isClaudeAgentChat,
    disableMath,
  }: {
    messages: Message<unknown>[];
    onAction?: unknown;
    actions?: ReadonlySet<string>;
    actionsByMessageId?: ReadonlyMap<string, ReadonlySet<string>>;
    onDeleteMessage?: (messageId: string) => void;
    isClaudeAgentChat?: boolean;
    disableMath?: boolean;
  }) => {
    capturedOnDeleteMessage = onDeleteMessage as typeof capturedOnDeleteMessage;
    capturedOnAction = onAction as typeof capturedOnAction;
    return (
      <div data-testid="message-list">
        <span data-testid="message-count">{messages.length}</span>
        <span data-testid="has-on-action">{onAction ? 'true' : 'false'}</span>
        <span data-testid="actions">{actions ? [...actions].join(',') : 'all'}</span>
        <span data-testid="actions-by-id">
          {actionsByMessageId
            ? messages.map(m => `${m.id}:${[...(actionsByMessageId.get(m.id) ?? [])]}`).join(' ')
            : 'none'}
        </span>
        <span data-testid="has-on-delete">{onDeleteMessage ? 'true' : 'false'}</span>
        <span data-testid="is-claude-agent">{isClaudeAgentChat ? 'true' : 'false'}</span>
        <span data-testid="disable-math">{disableMath ? 'true' : 'false'}</span>
      </div>
    );
  },
}));

const baseMinionChat: MinionChat = {
  id: 'mc_test',
  parentChatId: 'chat_parent',
  projectId: 'proj_1',
  createdAt: new Date('2025-01-01'),
  lastModifiedAt: new Date('2025-01-01'),
  totalInputTokens: 5000,
  totalOutputTokens: 2000,
  totalCost: 0.05,
};

const request: Message<unknown> = {
  id: 'msg_1',
  role: 'user',
  content: { type: 'text', content: 'Do the thing' },
  timestamp: new Date(),
};
const reply: Message<unknown> = {
  id: 'msg_2',
  role: 'assistant',
  content: { type: 'text', content: 'Done' },
  timestamp: new Date(),
};

/** request, an agy reply (stamped unless `stamp` is omitted), a follow-up request. */
const agyMessages = (stamp?: string): Message<unknown>[] => [
  request,
  {
    ...reply,
    content: { type: 'text', content: 'Done', modelFamily: 'agy' },
    ...(stamp ? { metadata: { agyMessageId: stamp } } : {}),
  },
  { ...request, id: 'msg_3' },
];

const tokenUsage: TokenUsage = { input: 5000, output: 2000, cost: 0.05 };

const deleteMessage = vi.fn();
const rollbackToMessage = vi.fn();
const cloneToChat = vi.fn();

function minionState(
  overrides: Partial<MinionChat> = {},
  messages: Message<unknown>[] = [request, reply],
  isRemote = false
) {
  return {
    minionChat: { ...baseMinionChat, ...overrides },
    messages,
    isLoading: false,
    tokenUsage,
    isRemote,
    deleteMessage,
    rollbackToMessage,
    cloneToChat,
    isCloning: false,
  };
}

function LocationProbe() {
  return <output aria-label="Location">{useLocation().pathname}</output>;
}

type ViewProps = Partial<Parameters<typeof MinionChatView>[0]>;

/** Mounts once; `show` re-renders with new hook state and props. */
function mountView(state: ReturnType<typeof minionState>, props: ViewProps = {}) {
  mockUseMinionChat.mockReturnValue(state);
  const tree = (viewProps: ViewProps) => (
    <MemoryRouter initialEntries={['/minion/mc_test']}>
      <MinionChatView minionChatId="mc_test" {...viewProps} />
      <LocationProbe />
    </MemoryRouter>
  );
  const view = render(tree(props));
  return {
    show(next: ReturnType<typeof minionState>, nextProps: ViewProps = {}) {
      mockUseMinionChat.mockReturnValue(next);
      view.rerender(tree(nextProps));
    },
  };
}

const location = () => screen.getByLabelText('Location').textContent;

describe('MinionChatView', () => {
  let confirm: MockInstance<Window['confirm']>;
  let alert: MockInstance<Window['alert']>;

  beforeEach(() => {
    vi.clearAllMocks();
    deleteMessage.mockResolvedValue(undefined);
    rollbackToMessage.mockResolvedValue(undefined);
    cloneToChat.mockResolvedValue({ newChatId: 'chat_new', notes: [] });
    confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
  });

  afterEach(() => {
    confirm.mockRestore();
    alert.mockRestore();
  });

  it('titles the minion by display name or persona and shows its usage', () => {
    const header = () => {
      const heading = document.querySelector('h1')!;
      return {
        title: heading.textContent,
        tooltip: heading.getAttribute('title'),
        subtitle: heading.nextElementSibling?.textContent ?? null,
      };
    };
    const cases: [string, Partial<MinionChat>, ReturnType<typeof header>][] = [
      ['unnamed', {}, { title: 'Minion chat', tooltip: 'mc_test', subtitle: null }],
      [
        'named, with a persona',
        { displayName: 'Researcher', persona: 'scout' },
        { title: 'Researcher', tooltip: 'mc_test', subtitle: 'Minion chat · scout' },
      ],
      [
        'named only',
        { displayName: 'Researcher' },
        { title: 'Researcher', tooltip: 'mc_test', subtitle: 'Minion chat' },
      ],
      [
        'persona only',
        { persona: 'scout' },
        { title: 'scout', tooltip: 'mc_test', subtitle: 'Minion chat' },
      ],
    ];
    const view = mountView(minionState());
    for (const [label, overrides, expected] of cases) {
      view.show(minionState(overrides));
      expect.soft(header(), label).toEqual(expected);
    }
    expect(screen.queryByText('mc_test')).not.toBeInTheDocument();
    expect(screen.getByText(/↑5000/)).toHaveTextContent(/↑5000 ↓2000 \$0\.050/);
    expect(screen.queryByText('(unreliable)')).not.toBeInTheDocument();
    // A minion transcript is read and rolled back, never typed into
    expect(document.querySelector('textarea, input')).not.toBeInTheDocument();

    view.show(minionState({ costUnreliable: true }, []));
    expect(screen.getByText('(unreliable)')).toBeInTheDocument();
  });

  it('hands the message list what each kind of minion may change', () => {
    const listProps = () => ({
      count: screen.getByTestId('message-count').textContent,
      onAction: screen.getByTestId('has-on-action').textContent,
      actions: screen.getByTestId('actions').textContent,
      byId: screen.getByTestId('actions-by-id').textContent,
      onDelete: screen.getByTestId('has-on-delete').textContent,
      claudeAgent: screen.getByTestId('is-claude-agent').textContent,
      disableMath: screen.getByTestId('disable-math').textContent,
      readOnly: screen.queryByText(/Human minion · read-only/)?.getAttribute('title') ?? null,
    });
    // Edit and Fork have no minion flow, so the list-wide set is rollback only
    const ordinary = {
      count: '2',
      onAction: 'true',
      actions: 'rollback',
      byId: 'none',
      onDelete: 'true',
      claudeAgent: 'false',
      disableMath: 'false',
      readOnly: null,
    };
    const cases: [
      string,
      ReturnType<typeof minionState>,
      ViewProps,
      Partial<Record<keyof typeof ordinary, unknown>>,
    ][] = [
      ['ordinary', minionState(), {}, {}],
      [
        "with the parent's Disable Math",
        minionState(),
        { disableMath: true },
        { disableMath: 'true' },
      ],
      // A running parent call would undo a rollback or delete
      [
        'while the parent chat runs',
        minionState(),
        { minionChatId: 'mc_custom', live: true },
        { onAction: 'false', onDelete: 'false' },
      ],
      // Neither managed loop can splice out one message. claude-agent has no
      // pre-stamp turns, so only agy gates rollback per message
      [
        'claude-agent',
        minionState({ claudeAgentSessionId: 'sess-1' }),
        {},
        { onDelete: 'false', claudeAgent: 'true' },
      ],
      [
        'agy, live session',
        minionState({ agySessionId: 'agy-1' }, agyMessages('step-1')),
        {},
        { count: '3', onDelete: 'false', byId: 'msg_1: msg_2:rollback msg_3:' },
      ],
      [
        'agy, fork pending',
        minionState(
          { agyForkFromSessionId: 'agy-1', agyForkFromMessageId: null },
          agyMessages('step-1')
        ),
        {},
        { count: '3', onDelete: 'false', byId: 'msg_1: msg_2:rollback msg_3:' },
      ],
      [
        'agy, pre-stamp reply',
        minionState({ agySessionId: 'agy-1' }, agyMessages()),
        {},
        { count: '3', onDelete: 'false', byId: 'msg_1: msg_2: msg_3:' },
      ],
      // The local copy has to keep matching the Touch Grass backend
      [
        'human (remote)',
        minionState({ remote: true, remoteSessionId: 'tg_1' }, [request, reply], true),
        {},
        { onAction: 'false', onDelete: 'false', readOnly: expect.stringMatching(/Touch Grass/) },
      ],
    ];

    const view = mountView(minionState());
    for (const [label, state, props, expected] of cases) {
      view.show(state, props);
      expect.soft(listProps(), label).toEqual({ ...ordinary, ...expected });
      expect
        .soft(mockUseMinionChat, label)
        .toHaveBeenLastCalledWith(props.minionChatId ?? 'mc_test', { live: !!props.live });
      if (expected.onDelete === 'false') {
        expect.soft(capturedOnDeleteMessage, label).toBeUndefined();
      }
    }
  });

  it('asks before a delete or rollback and alerts when the backend refuses', async () => {
    const view = mountView(minionState());

    confirm.mockReturnValueOnce(false);
    await act(() => capturedOnDeleteMessage!('msg_1'));
    expect(deleteMessage).not.toHaveBeenCalled();

    deleteMessage.mockRejectedValueOnce(new Error('chat is busy'));
    await act(() => capturedOnDeleteMessage!('msg_1'));
    expect(deleteMessage).toHaveBeenCalledWith('msg_1');
    // No alert provider here: lib/alerts falls back to `title\n\nmessage`
    expect(alert).toHaveBeenLastCalledWith('Delete failed\n\nchat is busy');

    view.show(minionState({ agySessionId: 'agy-1' }, agyMessages('step-1')));
    confirm.mockReturnValueOnce(false);
    await act(() => capturedOnAction!('rollback', 'msg_2'));
    expect(rollbackToMessage).not.toHaveBeenCalled();

    rollbackToMessage.mockRejectedValueOnce(new Error('the minion is still running'));
    await act(() => capturedOnAction!('rollback', 'msg_2'));
    expect(rollbackToMessage).toHaveBeenCalledWith('msg_2');
    expect(alert).toHaveBeenCalledTimes(2);
    expect(alert).toHaveBeenLastCalledWith('Roll back failed\n\nthe minion is still running');
  });

  it('closes as an overlay, and goes back to the parent chat as a page', () => {
    const onClose = vi.fn();
    const view = mountView(minionState(), { onClose });
    fireEvent.click(screen.getByTitle('Back to parent chat'));
    fireEvent.click(screen.getByLabelText('Close'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(3);
    expect(location()).toBe('/minion/mc_test');

    view.show(minionState());
    fireEvent.click(screen.getByTitle('Back to parent chat'));
    expect(location()).toBe('/chat/chat_parent');
    view.show(minionState({ parentChatId: '' }));
    fireEvent.click(screen.getByLabelText('Close'));
    expect(location()).toBe('/');
  });

  it('clones the transcript into a new chat and opens it, closing the overlay first', async () => {
    const onClose = vi.fn();
    cloneToChat.mockResolvedValueOnce({ newChatId: 'chat_new', notes: ['Dropped 1 return call'] });
    mountView(minionState({ displayName: 'Researcher' }), { onClose });

    fireEvent.click(screen.getByLabelText('Clone to a chat'));
    await act(async () => fireEvent.click(screen.getByText('Clone')));

    expect(cloneToChat).toHaveBeenCalledWith('Researcher (clone)');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(location()).toBe('/chat/chat_new');
    expect(alert).toHaveBeenCalledWith(expect.stringContaining('Dropped 1 return call'));
  });
});
