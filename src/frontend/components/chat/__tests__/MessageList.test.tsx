import { act, createRef } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import MessageList from '../MessageList';
import type { MessageListHandle } from '../types';
import type { Message, MessageRole } from '../../../../shared/protocol/types';
import type { RenderingBlockGroup } from '../../../../shared/protocol/types/content';

// The list's tail-follow ResizeObservers; `fireResize` reports a size change
// to the ones still connected
let resizeObservers: { callback: ResizeObserverCallback; connected: boolean }[];
const fireResize = () => {
  for (const observer of resizeObservers) {
    if (observer.connected) observer.callback([], observer as unknown as ResizeObserver);
  }
};

// Mock IntersectionObserver
let mockObserver: {
  observe: ReturnType<typeof vi.fn>;
  unobserve: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
};

const originalScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
const originalIntersectionObserver = global.IntersectionObserver;
const originalResizeObserver = global.ResizeObserver;

beforeEach(() => {
  // jsdom has no Element.scrollTo
  HTMLElement.prototype.scrollTo = vi.fn() as unknown as typeof HTMLElement.prototype.scrollTo;

  mockObserver = {
    observe: vi.fn(),
    unobserve: vi.fn(),
    disconnect: vi.fn(),
  };

  // A function, not an arrow: the window's sentinels construct it with `new`
  global.IntersectionObserver = vi.fn(function () {
    return mockObserver as unknown as IntersectionObserver;
  }) as unknown as typeof IntersectionObserver;

  resizeObservers = [];
  global.ResizeObserver = vi.fn(function (callback: ResizeObserverCallback) {
    const observer = {
      callback,
      connected: true,
      observe: vi.fn(),
      unobserve: vi.fn(),
      disconnect: () => {
        observer.connected = false;
      },
    };
    resizeObservers.push(observer);
    return observer;
  }) as unknown as typeof ResizeObserver;
});

afterEach(() => {
  vi.useRealTimers();
  if (originalScrollTo) {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', originalScrollTo);
  } else {
    delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
  }
  global.IntersectionObserver = originalIntersectionObserver;
  global.ResizeObserver = originalResizeObserver;
  vi.clearAllMocks();
});

const bubbleRenders = vi.hoisted(() => ({ count: 0 }));
const scrubber = vi.hoisted(() => ({ props: null as any }));

// Mock child components
vi.mock('../ChatScrubber', () => ({
  default: (props: any) => {
    scrubber.props = props;
    return <div data-testid="chat-scrubber" />;
  },
}));

vi.mock('../MessageBubble', () => ({
  default: ({ message, isHidden, getHeight, onAction, actions }: any) => {
    bubbleRenders.count++;
    return (
      <div
        data-testid={`message-bubble-${message.id}`}
        data-hidden={isHidden}
        data-cached-height={getHeight(message.id)}
        data-actions={actions ? [...actions].join(',') : 'all'}
      >
        Message: {message.id}
        <button
          type="button"
          data-testid={`trigger-action-${message.id}`}
          onClick={() => onAction('copy', message.id)}
        >
          Action
        </button>
      </div>
    );
  },
}));

vi.mock('../StreamingMessage', () => ({
  default: ({ groups }: any) => (
    <div data-testid="streaming-message" data-groups-count={groups.length}>
      Streaming: {groups.length} groups
    </div>
  ),
}));

vi.mock('../BouncingDots', () => ({
  default: () => (
    <div className="flex gap-1">
      <span className="bouncing-dot text-gray-500">•</span>
      <span className="bouncing-dot text-gray-500">•</span>
      <span className="bouncing-dot text-gray-500">•</span>
    </div>
  ),
}));

vi.mock('../CacheWarning', () => ({
  default: () => null,
}));

vi.mock('../../../hooks/useVirtualScroll', () => ({
  useVirtualScroll: () => ({
    hiddenMessageIds: new Set(['msg-3']),
    registerMessage: vi.fn(),
    measureHeight: vi.fn(),
    getHeight: (id: string) => (id === 'msg-1' ? 150 : undefined),
    getElement: () => undefined,
  }),
}));

describe('MessageList', () => {
  const mockOnAction = vi.fn();

  const createMessage = (id: string, role: MessageRole = 'user'): Message<unknown> => ({
    id,
    role,
    content: { type: 'text' as const, content: `Test message ${id}` },
    timestamp: new Date(),
  });

  const createStreamingGroups = (text: string): RenderingBlockGroup[] => [
    {
      category: 'text',
      blocks: [{ type: 'text', text }],
    },
  ];

  const setScrollMetrics = (
    scrollContainer: HTMLElement,
    metrics: Partial<Record<'scrollTop' | 'scrollHeight' | 'clientHeight', number>>
  ) => {
    for (const [key, value] of Object.entries(metrics)) {
      Object.defineProperty(scrollContainer, key, { value, writable: true, configurable: true });
    }
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Basic Functionality', () => {
    it('renders every message with its own action set or the list-wide one, and forwards actions', () => {
      const listWide = new Set(['rollback'] as const);
      const forkOnly = new Set(['fork'] as const);
      const view = (actionsByMessageId?: ReadonlyMap<string, ReadonlySet<'fork'>>) => (
        <MessageList
          messages={[createMessage('msg-1'), createMessage('msg-2'), createMessage('msg-3')]}
          onAction={mockOnAction}
          actions={listWide}
          actionsByMessageId={actionsByMessageId}
          isLoading={false}
          streamingGroups={[]}
          currentApiDefId={null}
          currentModelId={null}
        />
      );
      const bubbleActions = () =>
        ['msg-1', 'msg-2', 'msg-3'].map(id =>
          screen.getByTestId(`message-bubble-${id}`).getAttribute('data-actions')
        );
      const { rerender } = render(view(new Map([['msg-1', forkOnly]])));

      for (const id of ['msg-1', 'msg-2', 'msg-3']) {
        expect.soft(screen.getByTestId(`message-bubble-${id}`)).toHaveTextContent(`Message: ${id}`);
      }
      expect.soft(bubbleActions(), 'msg-1 overridden').toEqual(['fork', 'rollback', 'rollback']);
      rerender(view());
      expect.soft(bubbleActions(), 'no overrides').toEqual(['rollback', 'rollback', 'rollback']);

      fireEvent.click(screen.getByTestId('trigger-action-msg-2'));
      expect(mockOnAction).toHaveBeenCalledTimes(1);
      expect(mockOnAction).toHaveBeenCalledWith('copy', 'msg-2');
    });

    it('shows bouncing dots loading indicator when isLoading=true and no streaming groups', () => {
      const { container } = render(
        <MessageList
          messages={[]}
          onAction={mockOnAction}
          isLoading={true}
          streamingGroups={[]}
          currentApiDefId={null}
          currentModelId={null}
        />
      );

      const bouncingDots = container.querySelectorAll('.bouncing-dot');
      expect(bouncingDots.length).toBe(3);
    });

    it('renders StreamingMessage with its groups and hides loading dots when streamingGroups exist', () => {
      const groups: RenderingBlockGroup[] = [
        {
          category: 'backstage',
          blocks: [{ type: 'thinking', thinking: 'Thinking...' }],
        },
        {
          category: 'text',
          blocks: [{ type: 'text', text: 'Content' }],
        },
      ];

      const { container } = render(
        <MessageList
          messages={[]}
          onAction={mockOnAction}
          isLoading={true}
          streamingGroups={groups}
          currentApiDefId={null}
          currentModelId={null}
        />
      );

      const streamingMessage = screen.getByTestId('streaming-message');
      expect(streamingMessage).toBeInTheDocument();
      expect(streamingMessage).toHaveAttribute('data-groups-count', '2');
      expect(container.querySelectorAll('.bouncing-dot').length).toBe(0);
    });
  });

  describe('Auto-Scroll Behavior', () => {
    it('auto-scrolls to bottom when a new message is added', () => {
      const { container, rerender } = render(
        <MessageList
          messages={[createMessage('msg-1')]}
          onAction={mockOnAction}
          isLoading={false}
          streamingGroups={[]}
          currentApiDefId={null}
          currentModelId={null}
        />
      );
      const scrollContainer = container.querySelector('.overflow-y-auto') as HTMLElement;
      setScrollMetrics(scrollContainer, { scrollTop: 100, scrollHeight: 800, clientHeight: 500 });

      rerender(
        <MessageList
          messages={[createMessage('msg-1'), createMessage('msg-2')]}
          onAction={mockOnAction}
          isLoading={false}
          streamingGroups={[]}
          currentApiDefId={null}
          currentModelId={null}
        />
      );

      expect(screen.getByTestId('message-bubble-msg-2')).toBeInTheDocument();
      expect(scrollContainer.scrollTop).toBe(800);
    });

    it('auto-scrolls during streaming content updates', () => {
      const { container, rerender } = render(
        <MessageList
          messages={[]}
          onAction={mockOnAction}
          isLoading={true}
          streamingGroups={createStreamingGroups('Initial')}
          currentApiDefId={null}
          currentModelId={null}
        />
      );
      const scrollContainer = container.querySelector('.overflow-y-auto') as HTMLElement;
      setScrollMetrics(scrollContainer, { scrollTop: 100, scrollHeight: 900, clientHeight: 500 });

      rerender(
        <MessageList
          messages={[]}
          onAction={mockOnAction}
          isLoading={true}
          streamingGroups={createStreamingGroups('Initial updated content')}
          currentApiDefId={null}
          currentModelId={null}
        />
      );

      expect(screen.getByTestId('streaming-message')).toBeInTheDocument();
      expect(scrollContainer.scrollTop).toBe(900);
    });

    it('should not disable auto-scroll when DOM grows (scrollHeight increases, scrollTop unchanged)', () => {
      vi.useFakeTimers();

      const { container, rerender } = render(
        <MessageList
          messages={[createMessage('msg-1')]}
          onAction={mockOnAction}
          isLoading={true}
          streamingGroups={createStreamingGroups('Initial')}
          currentApiDefId={null}
          currentModelId={null}
        />
      );

      const scrollContainer = container.querySelector('.overflow-y-auto') as HTMLElement;
      setScrollMetrics(scrollContainer, { scrollTop: 500, scrollHeight: 1000, clientHeight: 500 });

      // Initial scroll to establish prevScrollTop
      fireEvent.scroll(scrollContainer);
      vi.advanceTimersByTime(250);

      // Simulate DOM growth: scrollHeight jumps but scrollTop stays the same
      setScrollMetrics(scrollContainer, { scrollHeight: 1500 });

      fireEvent.scroll(scrollContainer);
      vi.advanceTimersByTime(250);

      // Auto-scroll should still be active — DOM growth must not disable it
      rerender(
        <MessageList
          messages={[createMessage('msg-1')]}
          onAction={mockOnAction}
          isLoading={true}
          streamingGroups={createStreamingGroups('Much larger content now')}
          currentApiDefId={null}
          currentModelId={null}
        />
      );

      expect(scrollContainer.scrollTop).toBe(scrollContainer.scrollHeight);
    });

    it('should disable auto-scroll when user scrolls up away from bottom', () => {
      vi.useFakeTimers();

      const { container, rerender } = render(
        <MessageList
          messages={[createMessage('msg-1')]}
          onAction={mockOnAction}
          isLoading={true}
          streamingGroups={createStreamingGroups('Initial')}
          currentApiDefId={null}
          currentModelId={null}
        />
      );

      const scrollContainer = container.querySelector('.overflow-y-auto') as HTMLElement;
      setScrollMetrics(scrollContainer, { scrollTop: 500, scrollHeight: 1000, clientHeight: 500 });

      fireEvent.scroll(scrollContainer);
      vi.advanceTimersByTime(250);

      // User scrolls up — scrollTop decreases, far from bottom
      setScrollMetrics(scrollContainer, { scrollTop: 100 });

      fireEvent.scroll(scrollContainer);
      vi.advanceTimersByTime(250);

      // Auto-scroll should be disabled — new messages shouldn't snap to bottom
      rerender(
        <MessageList
          messages={[createMessage('msg-1'), createMessage('msg-2')]}
          onAction={mockOnAction}
          isLoading={true}
          streamingGroups={createStreamingGroups('Updated')}
          currentApiDefId={null}
          currentModelId={null}
        />
      );

      expect(scrollContainer.scrollTop).not.toBe(scrollContainer.scrollHeight);
    });

    it('pulls an overscroll back once streaming ends, unless the list is gone by the next frame', () => {
      vi.useFakeTimers();
      const list = (isLoading: boolean) => (
        <MessageList
          messages={[createMessage('msg-1')]}
          onAction={mockOnAction}
          isLoading={isLoading}
          streamingGroups={isLoading ? createStreamingGroups('Streaming') : []}
          currentApiDefId={null}
          currentModelId={null}
        />
      );
      const { container, rerender, unmount } = render(list(true));
      const scrollContainer = container.querySelector('.overflow-y-auto') as HTMLElement;
      // Collapsing the live output left the view past the new end
      setScrollMetrics(scrollContainer, { scrollTop: 900, scrollHeight: 1000, clientHeight: 500 });
      rerender(list(false));
      setScrollMetrics(scrollContainer, { scrollTop: 900, scrollHeight: 800 });
      vi.advanceTimersToNextFrame();
      expect(scrollContainer.scrollTop).toBe(300);

      rerender(list(true));
      rerender(list(false));
      unmount();
      expect(() => vi.advanceTimersToNextFrame()).not.toThrow();
    });
  });

  describe('Following through resizes', () => {
    const renderList = (props: { snapshotLoading?: boolean } = {}) =>
      render(
        <MessageList
          messages={[createMessage('msg-1')]}
          onAction={mockOnAction}
          isLoading={false}
          streamingGroups={[]}
          currentApiDefId={null}
          currentModelId={null}
          {...props}
        />
      );

    it('keeps the bottom in view when content grows without new messages', () => {
      const { container } = renderList();
      const scrollContainer = container.querySelector('.overflow-y-auto') as HTMLElement;
      setScrollMetrics(scrollContainer, { scrollTop: 500, scrollHeight: 1000, clientHeight: 500 });

      // A banner or late-loading image grows the content by 300px
      setScrollMetrics(scrollContainer, { scrollHeight: 1300 });
      fireResize();

      expect(scrollContainer.scrollTop).toBe(1300);
    });

    it('leaves a reader who scrolled up where they are', () => {
      const { container } = renderList();
      const scrollContainer = container.querySelector('.overflow-y-auto') as HTMLElement;
      setScrollMetrics(scrollContainer, { scrollTop: 500, scrollHeight: 1000, clientHeight: 500 });
      fireEvent.scroll(scrollContainer);
      scrollContainer.scrollTop = 100;
      fireEvent.scroll(scrollContainer);

      setScrollMetrics(scrollContainer, { scrollHeight: 1300 });
      fireResize();

      expect(scrollContainer.scrollTop).toBe(100);
    });

    it('waits out snapshot replay', () => {
      const { container } = renderList({ snapshotLoading: true });
      const scrollContainer = container.querySelector('.overflow-y-auto') as HTMLElement;
      setScrollMetrics(scrollContainer, { scrollTop: 0, scrollHeight: 1000, clientHeight: 500 });

      fireResize();

      expect(scrollContainer.scrollTop).toBe(0);
    });
  });

  describe('Virtual Scrolling Integration', () => {
    it('passes isHidden and getHeight from useVirtualScroll to each MessageBubble', () => {
      const messages = [createMessage('msg-1'), createMessage('msg-2'), createMessage('msg-3')];

      render(
        <MessageList
          messages={messages}
          onAction={mockOnAction}
          isLoading={false}
          streamingGroups={[]}
          currentApiDefId={null}
          currentModelId={null}
        />
      );

      const msg1 = screen.getByTestId('message-bubble-msg-1');
      const msg2 = screen.getByTestId('message-bubble-msg-2');
      const msg3 = screen.getByTestId('message-bubble-msg-3');

      expect(msg1).toHaveAttribute('data-hidden', 'false');
      expect(msg1).toHaveAttribute('data-cached-height', '150');
      expect(msg2).toHaveAttribute('data-hidden', 'false');
      expect(msg2.getAttribute('data-cached-height')).toBeNull();
      expect(msg3).toHaveAttribute('data-hidden', 'true');
    });

    it('shows a loading indicator while the initial snapshot replays', () => {
      const { rerender } = render(
        <MessageList
          messages={[]}
          onAction={mockOnAction}
          isLoading={false}
          streamingGroups={[]}
          currentApiDefId={null}
          currentModelId={null}
          snapshotLoading={true}
        />
      );
      expect(screen.getByTestId('snapshot-loading')).toBeInTheDocument();

      rerender(
        <MessageList
          messages={[createMessage('msg-1')]}
          onAction={mockOnAction}
          isLoading={false}
          streamingGroups={[]}
          currentApiDefId={null}
          currentModelId={null}
          snapshotLoading={false}
        />
      );
      expect(screen.queryByTestId('snapshot-loading')).not.toBeInTheDocument();
    });
  });

  describe('Container Styling', () => {
    it('renders scroll container with scroll, overscroll, flex-shrink, and inner padding classes', () => {
      const { container } = render(
        <MessageList
          messages={[]}
          onAction={mockOnAction}
          isLoading={false}
          streamingGroups={[]}
          currentApiDefId={null}
          currentModelId={null}
        />
      );

      const scrollContainer = container.querySelector('.overflow-y-auto');
      expect(scrollContainer).toBeInTheDocument();
      expect(scrollContainer).toHaveClass('overscroll-contain', 'ios-scroll', 'min-h-0');
      expect(container.querySelector('.py-4')).toBeInTheDocument();
    });
  });

  describe('Scrubber', () => {
    const manyMessages = (count: number) =>
      Array.from({ length: count }, (_, i) => createMessage(`msg-${i}`));

    const fakeScrollMetrics = (scrollContainer: HTMLElement) => {
      setScrollMetrics(scrollContainer, { scrollTop: 0, scrollHeight: 1000, clientHeight: 500 });
    };

    it('replaces the scroll-to-bottom button and gets the mounted window', () => {
      const { container } = render(
        <MessageList
          messages={manyMessages(3)}
          onAction={mockOnAction}
          isLoading={false}
          streamingGroups={[]}
          currentApiDefId={null}
          currentModelId={null}
        />
      );

      expect(screen.getByTestId('chat-scrubber')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).not.toBeInTheDocument();
      expect(scrubber.props).toMatchObject({ start: 0, end: 3, followingTail: true });
      // Native scrollbar hidden; the rail controls the list
      const scrollContainer = container.querySelector('.overflow-y-auto') as HTMLElement;
      expect(scrollContainer).toHaveClass('scrollbar-none');
      expect(scrubber.props.scrollContainerId).toBe(scrollContainer.id);
    });

    it('scrolling does not re-render the list', () => {
      const { container } = render(
        <MessageList
          messages={manyMessages(3)}
          onAction={mockOnAction}
          isLoading={false}
          streamingGroups={[]}
          currentApiDefId={null}
          currentModelId={null}
        />
      );
      const scrollContainer = container.querySelector('.overflow-y-auto') as HTMLElement;
      fakeScrollMetrics(scrollContainer);
      bubbleRenders.count = 0;

      for (const top of [400, 200, 0]) {
        scrollContainer.scrollTop = top;
        fireEvent.scroll(scrollContainer);
      }

      expect(bubbleRenders.count).toBe(0);
    });

    it('a jump into history mounts a window there and hides live output', () => {
      render(
        <MessageList
          messages={manyMessages(100)}
          onAction={mockOnAction}
          isLoading={true}
          streamingGroups={createStreamingGroups('live')}
          currentApiDefId={null}
          currentModelId={null}
        />
      );
      expect(screen.getByTestId('streaming-message')).toBeInTheDocument();

      act(() => scrubber.props.onJump(0));

      expect(scrubber.props).toMatchObject({ start: 0, end: 30, followingTail: false });
      expect(screen.getByTestId('message-bubble-msg-0')).toBeInTheDocument();
      expect(screen.queryByTestId('message-bubble-msg-99')).not.toBeInTheDocument();
      // Streaming output belongs after the last message, which isn't mounted
      expect(screen.queryByTestId('streaming-message')).not.toBeInTheDocument();
    });

    it('a jump stops auto-follow; jumpToLatest through the ref resumes it', () => {
      const ref = createRef<MessageListHandle>();
      const props = {
        onAction: mockOnAction,
        isLoading: false,
        streamingGroups: [],
        currentApiDefId: null,
        currentModelId: null,
      };
      const { container, rerender } = render(
        <MessageList ref={ref} messages={manyMessages(3)} {...props} />
      );
      const scrollContainer = container.querySelector('.overflow-y-auto') as HTMLElement;
      fakeScrollMetrics(scrollContainer);

      // Jump to a message that's already mounted: the window stays on the tail
      act(() => scrubber.props.onJump(0));
      expect(scrubber.props.followingTail).toBe(true);
      rerender(<MessageList ref={ref} messages={manyMessages(4)} {...props} />);
      expect(scrollContainer.scrollTop).toBe(0);

      act(() => ref.current!.jumpToLatest());
      expect(scrollContainer.scrollTop).toBe(1000);
      scrollContainer.scrollTop = 0;
      rerender(<MessageList ref={ref} messages={manyMessages(5)} {...props} />);
      expect(scrollContainer.scrollTop).toBe(1000);
    });

    it('the latest pill animates when the tail is already mounted', () => {
      const { container } = render(
        <MessageList
          messages={manyMessages(3)}
          onAction={mockOnAction}
          isLoading={false}
          streamingGroups={[]}
          currentApiDefId={null}
          currentModelId={null}
        />
      );
      const scrollContainer = container.querySelector('.overflow-y-auto') as HTMLElement;
      fakeScrollMetrics(scrollContainer);

      act(() => scrubber.props.onJumpToLatest('smooth'));

      expect(scrollContainer.scrollTo).toHaveBeenCalledWith({ top: 1000, behavior: 'smooth' });
    });
  });
});
