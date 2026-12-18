import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import MessageBubble from '../MessageBubble';
import type { Message } from '../../../../shared/protocol/types';
import type { MessageAction, MessageBubbleProps } from '../types';
import { gremlinClient } from '../../../client';

// Mock hooks - use vi.hoisted() to handle hoisting properly
const mockUseIsMobile = vi.hoisted(() => vi.fn());

vi.mock('../../../hooks/useIsMobile', () => ({
  useIsMobile: mockUseIsMobile,
}));

// Mock utilities
vi.mock('../../../lib/markdownRenderer', () => ({
  renderMarkdownSafe: (text: string) => `<div>${text}</div>`,
}));

vi.mock('../../../lib/alerts', () => ({
  showAlert: vi.fn(),
}));

vi.mock('../../../client', () => ({
  gremlinClient: {
    getAttachments: vi.fn().mockResolvedValue([]),
  },
}));

// Mock ResizeObserver - track instances for testing
let mockResizeObserverInstance: {
  observe: ReturnType<typeof vi.fn>;
  unobserve: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
} | null = null;

class MockResizeObserver {
  observe: ReturnType<typeof vi.fn>;
  unobserve: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;

  constructor(_callback: ResizeObserverCallback) {
    this.observe = vi.fn();
    this.unobserve = vi.fn();
    this.disconnect = vi.fn();
    mockResizeObserverInstance = this;
  }
}

const originalResizeObserver = global.ResizeObserver;
const originalGetBoundingClientRect = HTMLDivElement.prototype.getBoundingClientRect;

function createMessage(overrides: Partial<Message<unknown>> = {}): Message<unknown> {
  return {
    id: 'msg_test_123',
    role: 'user',
    content: {
      type: 'text',
      content: 'Test message content',
    },
    timestamp: new Date('2024-01-01T12:00:00Z'),
    ...overrides,
  };
}

function createProps(overrides: Partial<MessageBubbleProps> = {}): MessageBubbleProps {
  return {
    message: createMessage(),
    onAction: vi.fn(),
    isHidden: false,
    onRegister: vi.fn(),
    onMeasureHeight: vi.fn(),
    getHeight: () => undefined,
    ...overrides,
  };
}

describe('MessageBubble', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseIsMobile.mockReturnValue(false);
    mockResizeObserverInstance = null;
    global.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    global.ResizeObserver = originalResizeObserver;
    HTMLDivElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
  });

  describe('Component Delegation', () => {
    const assistant = () =>
      createMessage({
        role: 'assistant',
        content: {
          type: 'text',
          content: 'Test response',
          renderingContent: [
            { category: 'text', blocks: [{ type: 'text', text: 'Test response' }] },
          ],
        },
      });
    const toolResult = () =>
      createMessage({
        role: 'user',
        content: {
          type: 'text',
          content: '',
          renderingContent: [
            {
              category: 'backstage',
              blocks: [{ type: 'tool_result', name: 'fs', tool_use_id: 't1', content: 'ok' }],
            },
          ],
        },
      });

    const ACTION_TITLES: [MessageAction, string][] = [
      ['edit', 'Edit message'],
      ['fork', 'Fork chat from here'],
      ['rollback', 'Roll back to here'],
    ];

    /**
     * The list decides which actions exist (all of them without a set); on top
     * of that claude-agent has no Fork and no user-message Rollback, and the
     * last message has nothing after it to roll back.
     */
    function expectedActions(
      kind: 'user' | 'assistant' | 'tool result',
      actions: ReadonlySet<MessageAction> | undefined,
      claudeAgent: boolean,
      last: boolean
    ): MessageAction[] {
      const listAllows = (action: MessageAction) => !actions || actions.has(action);
      if (kind !== 'user') return !last && listAllows('rollback') ? ['rollback'] : [];
      return ACTION_TITLES.map(([action]) => action).filter(
        action =>
          listAllows(action) &&
          (action === 'edit' || !claudeAgent) &&
          (action !== 'rollback' || !last)
      );
    }

    // agy chats hand each message its own set, e.g. fork-only where a rewind
    // would drop an unstamped agy turn. Each set is tried on an ordinary middle
    // message; the provider and position exceptions on the full set.
    const CONDITIONS: {
      label: string;
      actions?: ReadonlySet<MessageAction>;
      isClaudeAgentChat: boolean;
      isLastMessage: boolean;
    }[] = [
      ...(
        [
          ['all (no set)', undefined],
          ['none', new Set()],
          ['fork only', new Set(['fork'])],
          ['edit and fork', new Set(['edit', 'fork'])],
          ['rollback only', new Set(['rollback'])],
        ] satisfies [string, ReadonlySet<MessageAction> | undefined][]
      ).map(([label, actions]) => ({
        label,
        actions,
        isClaudeAgentChat: false,
        isLastMessage: false,
      })),
      { label: 'claude-agent', isClaudeAgentChat: true, isLastMessage: false },
      { label: 'last message', isClaudeAgentChat: false, isLastMessage: true },
      { label: 'claude-agent, last message', isClaudeAgentChat: true, isLastMessage: true },
    ];

    it("renders each kind's bubble with the actions the list allows, minus provider and position exceptions", () => {
      const kinds = [
        ['user', createMessage({ role: 'user' })],
        ['assistant', assistant()],
        ['tool result', toolResult()],
      ] as const;
      for (const [kind, message] of kinds) {
        const onAction = vi.fn();
        const { container, rerender, unmount } = render(
          <MessageBubble {...createProps({ message, onAction })} />
        );
        // Only a typed user message gets the right-aligned blue bubble
        expect
          .soft(container.querySelector('.items-end .bg-blue-600') !== null, kind)
          .toBe(kind === 'user');
        fireEvent.click(screen.getByLabelText('Message details'));
        const actionButton = (title: string) =>
          container.querySelector<HTMLElement>(`button[title="${title}"]`);
        const offered = () =>
          ACTION_TITLES.filter(([, title]) => actionButton(title)).map(([action]) => action);

        for (const { label, actions, isClaudeAgentChat, isLastMessage } of CONDITIONS) {
          rerender(
            <MessageBubble
              {...createProps({ message, onAction, actions, isClaudeAgentChat, isLastMessage })}
            />
          );
          expect
            .soft(offered(), `${kind}, ${label}`)
            .toEqual(expectedActions(kind, actions, isClaudeAgentChat, isLastMessage));
        }

        rerender(<MessageBubble {...createProps({ message, onAction })} />);
        for (const [action, title] of ACTION_TITLES) {
          const button = actionButton(title);
          if (!button) continue;
          fireEvent.click(button);
          expect.soft(onAction, `${kind}: ${action}`).toHaveBeenLastCalledWith(action, message.id);
        }
        expect(onAction).toHaveBeenCalledTimes(
          expectedActions(kind, undefined, false, false).length
        );

        rerender(<MessageBubble {...createProps({ message, onAction: undefined })} />);
        // Still expanded, so an empty list means no buttons rather than a closed panel
        expect(screen.getByLabelText('Message details')).toHaveAttribute('aria-expanded', 'true');
        expect.soft(offered(), `${kind} without a handler`).toEqual([]);
        unmount();
      }
    });
  });

  describe('Virtual Scrolling', () => {
    it('renders hidden placeholder with aria-hidden, spacing, and height from getHeight', () => {
      const { container, rerender } = render(
        <MessageBubble {...createProps({ isHidden: true, getHeight: () => 150 })} />
      );

      const placeholder = container.querySelector('[aria-hidden="true"]');
      expect(placeholder).toBeInTheDocument();
      expect(placeholder).toHaveAttribute('aria-hidden', 'true');
      expect(placeholder).toHaveClass('mb-4', 'px-4');
      expect(placeholder).toHaveStyle({ height: '150px' });

      rerender(<MessageBubble {...createProps({ isHidden: true, getHeight: () => 250 })} />);
      expect(container.querySelector('[aria-hidden="true"]')).toHaveStyle({ height: '250px' });
    });

    it('renders full content when not hidden', () => {
      const props = createProps({
        isHidden: false,
        getHeight: () => 150,
        message: createMessage({
          content: {
            type: 'text',
            content: 'Full content visible',
          },
        }),
      });
      render(<MessageBubble {...props} />);

      expect(screen.getByText('Full content visible')).toBeInTheDocument();
    });

    it('renders full content when hidden but never measured', () => {
      const props = createProps({
        isHidden: true,
        getHeight: () => undefined,
        message: createMessage({
          content: {
            type: 'text',
            content: 'Content without cached height',
          },
        }),
      });
      render(<MessageBubble {...props} />);

      expect(screen.getByText('Content without cached height')).toBeInTheDocument();
    });

    it('measureRef callback calls onRegister on mount and null on unmount', () => {
      const onRegister = vi.fn();
      const props = createProps({ onRegister });

      const { unmount } = render(<MessageBubble {...props} />);
      expect(onRegister).toHaveBeenCalledWith('msg_test_123', expect.any(HTMLDivElement));

      onRegister.mockClear();
      unmount();
      expect(onRegister).toHaveBeenCalledWith('msg_test_123', null);
    });

    it('measureRef callback calls onMeasureHeight with measured height', () => {
      const onMeasureHeight = vi.fn();
      const props = createProps({ onMeasureHeight });

      HTMLDivElement.prototype.getBoundingClientRect = vi.fn().mockReturnValue({
        height: 120,
        width: 800,
        top: 0,
        left: 0,
        bottom: 120,
        right: 800,
        x: 0,
        y: 0,
        toJSON: () => {},
      });

      render(<MessageBubble {...props} />);

      expect(onMeasureHeight).toHaveBeenCalledWith('msg_test_123', 120);
    });

    it('ResizeObserver observes while visible and disconnects on unmount', () => {
      const { unmount } = render(<MessageBubble {...createProps({ isHidden: false })} />);

      const observerInstance = mockResizeObserverInstance;
      expect(observerInstance).not.toBeNull();
      expect(observerInstance!.observe).toHaveBeenCalled();

      unmount();
      expect(observerInstance!.disconnect).toHaveBeenCalled();
    });

    it('ResizeObserver calls onMeasureHeight on height changes', () => {
      const onMeasureHeight = vi.fn();
      const props = createProps({
        isHidden: false,
        onMeasureHeight,
      });

      let resizeCallback: ResizeObserverCallback;
      class TestResizeObserver {
        constructor(callback: ResizeObserverCallback) {
          resizeCallback = callback;
        }
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      }

      global.ResizeObserver = TestResizeObserver as unknown as typeof ResizeObserver;

      render(<MessageBubble {...props} />);

      const mockEntry = {
        target: {
          getBoundingClientRect: () => ({ height: 180 }),
        },
      } as unknown as ResizeObserverEntry;

      resizeCallback!([mockEntry], {} as ResizeObserver);

      expect(onMeasureHeight).toHaveBeenCalledWith('msg_test_123', 180);
    });

    it('ResizeObserver disconnects when it becomes hidden', () => {
      const props = createProps({ isHidden: false });

      const { rerender } = render(<MessageBubble {...props} />);

      const observerInstance = mockResizeObserverInstance;
      expect(observerInstance).not.toBeNull();

      rerender(<MessageBubble {...props} isHidden getHeight={() => 150} />);

      expect(observerInstance!.disconnect).toHaveBeenCalled();
    });
  });

  describe('Injected File Routing', () => {
    it('routes user message with injected_file blocks to UserMessageBubble (not ToolResultBubble)', () => {
      const props = createProps({
        message: createMessage({
          role: 'user',
          content: {
            type: 'text',
            content: 'Analyze this file',
            renderingContent: [
              {
                category: 'text',
                blocks: [{ type: 'text', text: 'Analyze this file' }],
              },
              {
                category: 'backstage',
                blocks: [
                  {
                    type: 'injected_file',
                    path: 'src/foo.ts',
                    content: 'const foo = 1;',
                  },
                  {
                    type: 'injected_file',
                    path: 'src/bar.ts',
                    content: 'const bar = 2;',
                  },
                ],
              },
            ],
          },
        }),
      });
      const { container } = render(<MessageBubble {...props} />);

      expect(container.querySelector('.bg-blue-600')).toBeInTheDocument();
      expect(container.querySelector('.items-end')).toBeInTheDocument();
      expect(screen.getByText('Analyze this file')).toBeInTheDocument();
    });
  });

  describe('Attachments', () => {
    it('fetches attachments once across hide/show cycles', async () => {
      const attachment = { id: 'att_1', type: 'image', mimeType: 'image/png', data: 'AAAA' };
      vi.mocked(gremlinClient.getAttachments).mockResolvedValue([attachment] as never);
      const props = createProps({
        message: createMessage({
          content: { type: 'text', content: 'with image', attachmentIds: ['att_1'] },
        }),
      });

      const { rerender } = render(<MessageBubble {...props} />);
      await act(async () => {});
      expect(screen.getByAltText('Attachment')).toBeInTheDocument();

      rerender(<MessageBubble {...props} isHidden getHeight={() => 150} />);
      rerender(<MessageBubble {...props} isHidden={false} getHeight={() => 150} />);
      rerender(<MessageBubble {...props} isHidden getHeight={() => 150} />);
      rerender(<MessageBubble {...props} isHidden={false} getHeight={() => 150} />);

      expect(screen.getByAltText('Attachment')).toBeInTheDocument();
      expect(gremlinClient.getAttachments).toHaveBeenCalledTimes(1);
    });
  });
});
