import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { MockInstance } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Message } from '../../../../shared/protocol/types';
import type { MessageBubbleProps, MessageListProps } from '../types';

/**
 * ChatView with the real message list. Regression guard for plans/08 §1:
 * typing in the chat input must not re-render (and re-parse the markdown of)
 * messages that didn't change. Also covers sending from deep in history, and
 * the composer / ⋯ menu behavior from §6 (edit on resend, remembered view
 * options, Escape, dropped images), and the title & summary sheet and pin.
 */

const markdownCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock('../../../lib/markdownRenderer', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../lib/markdownRenderer')>();
  return {
    ...actual,
    renderMarkdownSafe: (content: string, options?: { disableMath?: boolean }) => {
      markdownCalls.count++;
      return actual.renderMarkdownSafe(content, options);
    },
  };
});

// The real list and bubbles, each behind a counting memo that makes the same
// call theirs does: a count is a render their memo let through. A broken memo
// or an unstable callback shows up here before it costs a markdown parse.
const renders = vi.hoisted(() => ({ list: 0, bubble: 0 }));
vi.mock('../MessageList', async importOriginal => {
  const { createElement, memo } = await import('react');
  const actual = await importOriginal<typeof import('../MessageList')>();
  return {
    default: memo(function CountedMessageList(props: MessageListProps) {
      renders.list++;
      return createElement(actual.default, props);
    }),
  };
});
vi.mock('../MessageBubble', async importOriginal => {
  const { createElement, memo } = await import('react');
  const actual = await importOriginal<typeof import('../MessageBubble')>();
  return {
    default: memo(function CountedMessageBubble(props: MessageBubbleProps) {
      renders.bubble++;
      return createElement(actual.default, props);
    }),
  };
});

// A project VFS with one hook and one file the hook picker must refuse
const projectVfs = vi.hoisted(() => {
  const entry = (name: string, type: 'file' | 'dir') => ({
    name,
    type,
    deleted: false,
    createdAt: 0,
    updatedAt: 0,
  });
  const listings: Record<string, unknown[]> = {
    '/': [entry('hooks', 'dir'), entry('notes.md', 'file')],
    '/hooks': [entry('example.js', 'file')],
  };
  return { readDir: async (path: string) => listings[path] ?? [] };
});

vi.mock('../../../client', () => ({
  gremlinClient: {
    getAttachments: vi.fn().mockResolvedValue([]),
    getVfsAdapter: () => projectVfs,
  },
  activeLoopsStore: { getSnapshot: () => [] },
}));

// The title & summary sheet alerts through the provider hook; lib/alerts keeps
// its window fallback for the rest of ChatView
const sheetAlerts = vi.hoisted(() => ({
  showAlert: vi.fn(),
  showConfirm: vi.fn(),
  showDestructiveConfirm: vi.fn(),
  showPrompt: vi.fn(),
}));
vi.mock('../../../hooks/useAlert', () => ({ useAlert: () => sheetAlerts }));

vi.mock('../../../lib/attachmentProcessor', () => ({
  processAttachments: vi.fn(async () => ({ attachments: [], errors: [] })),
}));

vi.mock('../../../hooks/useApp', () => {
  const apiDefinitions: never[] = [];
  const models = new Map();
  return { useApiDefinitions: () => apiDefinitions, useModels: () => models };
});

const chatState = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('../../../hooks/useChat', () => ({
  useChat: () => chatState.current,
}));

import ChatView from '../ChatView';
import { processAttachments } from '../../../lib/attachmentProcessor';

const markdown = [
  '## Heading',
  'Some **bold** text with `code` and a [link](https://example.com).',
  '- one\n- two',
].join('\n\n');

function buildMessages(pairs: number): Message<unknown>[] {
  const messages: Message<unknown>[] = [];
  for (let i = 0; i < pairs; i++) {
    messages.push({
      id: `u${i}`,
      role: 'user',
      timestamp: new Date(2026, 0, 1),
      content: {
        type: 'text',
        content: `question ${i}`,
        renderingContent: [{ category: 'text', blocks: [{ type: 'text', text: `question ${i}` }] }],
      },
    } as Message<unknown>);
    messages.push({
      id: `a${i}`,
      role: 'assistant',
      timestamp: new Date(2026, 0, 1),
      content: {
        type: 'text',
        content: `${markdown}\n\n${i}`,
        renderingContent: [
          { category: 'text', blocks: [{ type: 'text', text: `${markdown}\n\n${i}` }] },
        ],
      },
    } as Message<unknown>);
  }
  return messages;
}

function useChatReturn(messages: Message<unknown>[]) {
  const noop = async () => {};
  const handedOff = async () => true;
  return {
    chat: {
      id: 'chat_1',
      projectId: 'proj_1',
      name: 'Chat',
      apiDefinitionId: null,
      modelId: null,
      messageCount: messages.length,
      lastModifiedAt: new Date(2026, 0, 1),
    },
    project: null,
    messages,
    isLoading: false,
    loopPhase: 'idle',
    showContinueBanner: false,
    tokenUsage: { input: 0, output: 0, cost: 0 },
    minionTokenUsage: { input: 0, output: 0, cost: 0 },
    streamingGroups: [],
    currentApiDefId: 'api_1',
    currentModelId: 'model_1',
    parentApiDefId: 'api_1',
    parentModelId: 'model_1',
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
    editMessage: noop,
    rollbackBeforeMessage: noop,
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
    enqueueMessage: handedOff,
    updateQueuedMessage: handedOff,
    removeQueuedMessage: handedOff,
    clearMessageQueue: handedOff,
    resumeMessageQueue: handedOff,
  };
}

class FakeIntersectionObserver {
  private callback: IntersectionObserverCallback;
  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
  }
  observe(target: Element) {
    setTimeout(
      () =>
        this.callback(
          [{ target, isIntersecting: true } as unknown as IntersectionObserverEntry],
          this as unknown as IntersectionObserver
        ),
      0
    );
  }
  unobserve() {}
  disconnect() {}
}

class FakeResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const originalRect = HTMLElement.prototype.getBoundingClientRect;
const originalIO = globalThis.IntersectionObserver;
const originalRO = globalThis.ResizeObserver;
const originalMatchMedia = window.matchMedia;

describe('ChatView with the real message list', () => {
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
    HTMLElement.prototype.getBoundingClientRect = function () {
      return { height: 120, width: 600, top: 0, left: 0, bottom: 120, right: 600 } as DOMRect;
    };
  });

  afterAll(() => {
    globalThis.IntersectionObserver = originalIO;
    globalThis.ResizeObserver = originalRO;
    window.matchMedia = originalMatchMedia;
    HTMLElement.prototype.getBoundingClientRect = originalRect;
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
    localStorage.clear();
    chatState.current = useChatReturn(buildMessages(10));
    sheetAlerts.showAlert.mockReset().mockResolvedValue(undefined);
    sheetAlerts.showConfirm.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('typing in the input does not re-render message markdown', async () => {
    const chatTree = () => (
      <MemoryRouter>
        <ChatView chatId="chat_1" />
      </MemoryRouter>
    );
    const { container, rerender } = render(chatTree());
    // Let the observers report and the visibility flush land.
    await act(async () => {
      vi.advanceTimersByTime(0);
      vi.advanceTimersByTime(250);
    });
    expect(container.querySelectorAll('.text-group-view').length).toBe(10);

    const textarea = container.querySelector('textarea')!;
    const typeTenKeys = async () => {
      markdownCalls.count = 0;
      renders.list = 0;
      renders.bubble = 0;
      for (let i = 1; i <= 10; i++) {
        await act(async () => {
          fireEvent.change(textarea, { target: { value: 'x'.repeat(i) } });
        });
      }
      return { markdown: markdownCalls.count, ...renders };
    };

    expect(await typeTenKeys()).toEqual({ markdown: 0, list: 0, bubble: 0 });
    expect(textarea.value).toBe('x'.repeat(10));

    // agy lineage hands the list a per-message action map, which has to hold too
    const plain = chatState.current as ReturnType<typeof useChatReturn>;
    chatState.current = { ...plain, chat: { ...plain.chat, agySessionId: 'agy-1' } };
    renders.bubble = 0;
    rerender(chatTree());
    expect(renders.bubble, 'bubbles re-rendered with their own action sets').toBeGreaterThan(0);
    expect(await typeTenKeys(), 'agy chat').toEqual({ markdown: 0, list: 0, bubble: 0 });
  });

  it('sending from deep in history jumps back to the latest messages', async () => {
    const sendMessage = vi.fn(async () => true);
    chatState.current = { ...useChatReturn(buildMessages(20)), sendMessage };
    const { container } = render(
      <MemoryRouter>
        <ChatView chatId="chat_1" />
      </MemoryRouter>
    );
    const mountedIds = () =>
      Array.from(container.querySelectorAll('[data-message-id]')).map(element =>
        element.getAttribute('data-message-id')
      );

    await act(async () =>
      fireEvent.keyDown(container.querySelector<HTMLElement>('[role="scrollbar"]')!, {
        key: 'Home',
      })
    );
    expect(mountedIds()).toContain('u0');
    expect(mountedIds()).not.toContain('a19');

    const textarea = container.querySelector('textarea')!;
    await act(async () => fireEvent.change(textarea, { target: { value: 'hello' } }));
    await act(async () => fireEvent.keyDown(textarea, { key: 'Enter' }));

    expect(sendMessage).toHaveBeenCalledWith('chat_1', 'hello', undefined, undefined);
    expect(mountedIds()).toContain('a19');
    expect(mountedIds()).not.toContain('u0');
  });

  const tree = () => (
    <MemoryRouter>
      <ChatView chatId="chat_1" />
    </MemoryRouter>
  );
  function renderChat() {
    const view = render(tree());
    return {
      unmount: view.unmount,
      /** Re-renders with whatever useChat now returns, merged over its current value. */
      update(changes: Record<string, unknown>) {
        chatState.current = { ...chatState.current, ...changes };
        view.rerender(tree());
      },
    };
  }

  const composer = () =>
    document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
  const editButtons = () =>
    Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label="Edit message"]'));
  const sendButton = () =>
    document.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!;
  const menuButton = () => document.querySelector<HTMLButtonElement>('[aria-label="Chat menu"]')!;
  const queryDialog = (name: string) =>
    document.querySelector<HTMLElement>(`[role="dialog"][aria-label="${name}"]`);
  const treeItem = (root: ParentNode, pattern: RegExp) =>
    Array.from(root.querySelectorAll<HTMLElement>('[role="treeitem"]')).find(el =>
      pattern.test(el.textContent ?? '')
    )!;
  const editBanner = () => screen.queryByText('Sending replaces it and everything after it.');
  const click = (element: Element) => act(async () => fireEvent.click(element));
  const type = (text: string) =>
    act(async () => fireEvent.change(composer(), { target: { value: text } }));
  const pressEnter = (element: Element = composer()) =>
    act(async () => fireEvent.keyDown(element, { key: 'Enter' }));
  const openMenu = () => click(menuButton());

  describe('editing a message', () => {
    let confirm: MockInstance<Window['confirm']>;
    beforeEach(() => {
      confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    });
    afterEach(() => {
      confirm.mockRestore();
    });

    it('fills the composer, asks before replacing a draft, and keeps or leaves edit mode by outcome', async () => {
      const editMessage = vi.fn(async () => {});
      const sendMessage = vi.fn(async () => true);
      const sendEditedMessage = vi
        .fn<() => Promise<'sent' | 'untouched' | 'truncated'>>()
        .mockResolvedValueOnce('untouched')
        .mockResolvedValueOnce('truncated')
        .mockResolvedValueOnce('sent');
      chatState.current = {
        ...useChatReturn(buildMessages(3)),
        editMessage,
        sendMessage,
        sendEditedMessage,
      };
      const chat = renderChat();

      // Nothing is deleted until the edit is sent
      await click(editButtons()[1]);
      expect(composer().value).toBe('question 1');
      expect(editBanner()).toBeInTheDocument();
      await click(screen.getByText('Cancel'));
      expect(composer().value).toBe('');
      expect(editBanner()).not.toBeInTheDocument();

      await type('my draft');
      confirm.mockReturnValueOnce(false);
      await click(editButtons()[0]);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(composer().value).toBe('my draft');
      await click(editButtons()[1]);
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(composer().value).toBe('question 1');
      // The composer holds this very edit, so opening it again doesn't ask
      await click(editButtons()[1]);
      expect(confirm).toHaveBeenCalledTimes(2);

      // 'untouched': the edit couldn't be applied, so it stays open with the text
      await type('better question');
      await pressEnter();
      expect(sendEditedMessage).toHaveBeenLastCalledWith(
        'chat_1',
        'u1',
        'better question',
        undefined,
        undefined
      );
      expect.soft(composer().value, 'untouched').toBe('better question');
      expect.soft(editBanner(), 'untouched').toBeInTheDocument();

      // 'truncated': the old message is already gone; the text stays for a plain send
      await pressEnter();
      expect.soft(composer().value, 'truncated').toBe('better question');
      expect.soft(editBanner(), 'truncated').not.toBeInTheDocument();

      await click(editButtons()[1]);
      await type('best question');
      await pressEnter();
      expect(sendEditedMessage).toHaveBeenLastCalledWith(
        'chat_1',
        'u1',
        'best question',
        undefined,
        undefined
      );
      expect.soft(composer().value, 'sent').toBe('');
      expect.soft(editBanner(), 'sent').not.toBeInTheDocument();
      expect(sendMessage).not.toHaveBeenCalled();
      expect(editMessage).not.toHaveBeenCalled();

      // An incomplete tail locks plain sends, not edits
      chat.update({ isLockedByIncompleteTail: true });
      await type('a follow-up');
      expect(sendButton()).toBeDisabled();
      await click(editButtons()[0]);
      expect(sendButton()).toBeEnabled();
    });

    describe('with injected files', () => {
      const fileA = { path: '/a.md', content: 'alpha' };
      const fileB = { path: '/b.md', content: 'beta' };
      /** u1 as a cloned minion message: separate-block files around its text. */
      function messagesWithFiles(text = 'question 1') {
        const messages = buildMessages(3);
        messages[2] = {
          ...messages[2],
          content: {
            type: 'text',
            content: text,
            renderingContent: [
              {
                category: 'backstage',
                blocks: [{ type: 'injected_file', path: fileA.path, content: 'A bar' }],
              },
              { category: 'text', blocks: text ? [{ type: 'text', text }] : [] },
              {
                category: 'backstage',
                blocks: [{ type: 'injected_file', path: fileB.path, content: 'B bar' }],
              },
            ],
            injectedFiles: [fileA],
            injectedFilesAfter: [fileB],
            injectionMode: 'separate-block',
          },
        } as Message<unknown>;
        return messages;
      }
      const carried = {
        mode: 'separate-block',
        before: [{ path: fileA.path, display: 'A bar', entry: fileA }],
        after: [{ path: fileB.path, display: 'B bar', entry: fileB }],
        endMarker: false,
      };
      const carriedFiles = () =>
        [fileA.path, fileB.path].filter(path => screen.queryByText(`📄 ${path}`));

      it('carries them into the edit minus the removed ones, past a truncated edit, and alone', async () => {
        const sendEditedMessage = vi
          .fn<() => Promise<'sent' | 'untouched' | 'truncated'>>()
          .mockResolvedValueOnce('sent')
          .mockResolvedValueOnce('truncated')
          .mockResolvedValueOnce('sent');
        const sendMessage = vi.fn(async () => true);
        chatState.current = {
          ...useChatReturn(messagesWithFiles()),
          sendEditedMessage,
          sendMessage,
        };
        const chat = renderChat();

        await click(editButtons()[1]);
        expect(carriedFiles()).toEqual(['/a.md', '/b.md']);
        await click(screen.getByText('Cancel'));
        expect.soft(carriedFiles(), 'after Cancel').toEqual([]);

        await click(editButtons()[1]);
        await click(document.querySelector('[aria-label="Remove /b.md"]')!);
        await pressEnter();
        expect(sendEditedMessage).toHaveBeenLastCalledWith(
          'chat_1',
          'u1',
          'question 1',
          undefined,
          {
            ...carried,
            after: [],
          }
        );
        expect.soft(carriedFiles(), 'after the edit went out').toEqual([]);

        // The old message was already gone: the files ride along with the next send
        await click(editButtons()[1]);
        await pressEnter();
        expect.soft(carriedFiles(), 'after a truncated edit').toEqual(['/a.md', '/b.md']);
        await pressEnter();
        expect(sendMessage).toHaveBeenCalledWith('chat_1', 'question 1', undefined, carried);

        // Files and no text: an empty composer can still send the edit
        chat.update({ messages: messagesWithFiles('') });
        await click(editButtons()[1]);
        expect(composer().value).toBe('');
        expect(sendButton()).toBeEnabled();
        await click(sendButton());
        expect(sendEditedMessage).toHaveBeenLastCalledWith('chat_1', 'u1', '', undefined, carried);
      });
    });
  });

  it('the ⋯ menu closes on Escape, attaches and detaches hooks, locks them mid-loop and remembers view options', async () => {
    const setActiveHook = vi.fn(async () => {});
    const base = useChatReturn(buildMessages(1));
    chatState.current = { ...base, setActiveHook };
    const chat = renderChat();
    const button = menuButton();

    await openMenu();
    expect(button).toHaveAttribute('aria-expanded', 'true');
    await act(async () => fireEvent.keyDown(document, { key: 'Escape' }));
    expect(screen.queryByText('Disable Math')).not.toBeInTheDocument();
    expect(button).toHaveFocus();

    await openMenu();
    await click(screen.getByText('Attach Hook…'));
    const picker = queryDialog('Choose a DUMMY hook')!;
    expect(picker).toBeInTheDocument();
    // Only files under /hooks ending in .js can be picked
    await click(treeItem(picker, /notes\.md/));
    expect(picker.querySelector('[role="alert"]')).toHaveTextContent('/hooks/');
    expect(within(picker).getByText('Select')).toBeDisabled();
    await click(treeItem(picker, /example\.js/));
    await click(within(picker).getByText('Select'));
    expect(setActiveHook).toHaveBeenCalledWith('example');
    expect(queryDialog('Choose a DUMMY hook')).not.toBeInTheDocument();
    expect(button).toHaveFocus();

    chat.update({ chat: { ...base.chat, activeHook: 'example' } });
    await openMenu();
    expect(screen.getByText('Change Hook…')).toBeInTheDocument();
    await click(screen.getByText('Detach example'));
    expect(setActiveHook).toHaveBeenLastCalledWith(null);

    // A running loop keeps the hook it started with
    chat.update({ loopPhase: 'streaming' });
    await openMenu();
    expect.soft(screen.getByText('Change Hook…').closest('button')).toBeDisabled();
    expect.soft(screen.getByText('Detach example').closest('button')).toBeDisabled();

    await click(screen.getByText('Disable Math'));
    chat.unmount();
    renderChat();
    await openMenu();
    expect(screen.getByText('Disable Math').closest('button')).toHaveTextContent('✓');
  });

  it('pins the chat, and edits title and summary in the sheet from the ⋯ menu and from the title', async () => {
    const setPinned = vi.fn(async () => {});
    let finishSave: () => void = () => {};
    const updateChatMetadata = vi
      .fn<(...args: unknown[]) => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            finishSave = resolve;
          })
      );
    const base = useChatReturn(buildMessages(1));
    chatState.current = {
      ...base,
      chat: { ...base.chat, summary: 'Notes on the notch tint' },
      setPinned,
      updateChatMetadata,
    };
    const chat = renderChat();
    const pinItem = () => screen.getByText('Pin to top').closest('[role="menuitemcheckbox"]')!;
    const titleField = () => screen.getByLabelText<HTMLInputElement>('Chat title');

    expect(screen.queryByText('Pinned')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Back to project')).toBeInTheDocument();
    await openMenu();
    expect(pinItem()).toHaveAttribute('aria-checked', 'false');
    await click(pinItem());
    expect(setPinned).toHaveBeenLastCalledWith(true);
    chat.update({ isPinned: true });
    expect(screen.getByText('Pinned')).toHaveClass('sr-only');
    // A checkbox item keeps the menu open
    expect(pinItem()).toHaveAttribute('aria-checked', 'true');
    await click(pinItem());
    expect(setPinned).toHaveBeenLastCalledWith(false);

    // From the menu the sheet opens read-first
    await click(screen.getByText('Title & summary…'));
    const sheet = queryDialog('Title and summary')!;
    expect(within(sheet).getByText('Notes on the notch tint')).toBeInTheDocument();
    expect(within(sheet).queryByLabelText('Chat title')).not.toBeInTheDocument();
    // Clearing the summary unsets it, and the save returns to the view
    await click(within(sheet).getByText('Edit'));
    await act(async () =>
      fireEvent.change(within(sheet).getByLabelText('Chat summary'), { target: { value: '' } })
    );
    await click(within(sheet).getByText('Save'));
    expect(updateChatMetadata).toHaveBeenLastCalledWith('chat_1', {}, ['summary']);
    expect(within(sheet).queryByLabelText('Chat title')).not.toBeInTheDocument();
    // The menu item is gone, so closing hands focus back to ⋯
    await click(within(sheet).getByText('Close'));
    expect(queryDialog('Title and summary')).not.toBeInTheDocument();
    expect(menuButton()).toHaveFocus();
    chat.update({ chat: base.chat });

    // A click on the title opens it to edit; only the changed field goes out
    await click(screen.getByText('Chat', { selector: 'h1' }));
    expect(titleField().value).toBe('Chat');
    await act(async () => fireEvent.change(titleField(), { target: { value: 'Renamed' } }));
    await click(screen.getByText('Save'));
    expect(updateChatMetadata).toHaveBeenLastCalledWith('chat_1', { name: 'Renamed' }, []);
    // A failed save alerts and keeps the edit open
    expect(sheetAlerts.showAlert).toHaveBeenCalledWith('Save failed', 'offline');
    expect(queryDialog('Title and summary')).toBeInTheDocument();
    expect(titleField().value).toBe('Renamed');

    // A save in flight holds the sheet open against backdrop, Escape and Enter
    await click(screen.getByText('Save'));
    await click(document.querySelector<HTMLElement>('.bg-black\\/50')!);
    await act(async () => fireEvent.keyDown(document, { key: 'Escape' }));
    await pressEnter(titleField());
    expect(queryDialog('Title and summary')).toBeInTheDocument();
    expect(updateChatMetadata).toHaveBeenCalledTimes(3);
    // Opened from the title, a save closes it
    await act(async () => finishSave());
    expect(queryDialog('Title and summary')).not.toBeInTheDocument();
  });

  it('attaches files dropped anywhere, and puts text and attachments back when a send is not handed off', async () => {
    const attachment = {
      id: 'att_1',
      type: 'image' as const,
      mimeType: 'image/png' as const,
      data: 'AAAA',
    };
    vi.mocked(processAttachments).mockResolvedValueOnce({ attachments: [attachment], errors: [] });
    const sendMessage = vi.fn(async () => false);
    chatState.current = { ...useChatReturn(buildMessages(1)), sendMessage };
    renderChat();
    const image = new File(['png'], 'shot.png', { type: 'image/png' });
    const target = screen.getAllByText('question 0')[0];

    await act(async () =>
      fireEvent.dragEnter(target, { dataTransfer: { types: ['Files'], files: [image] } })
    );
    expect(screen.getByText('Drop files to attach')).toBeInTheDocument();
    await act(async () =>
      fireEvent.drop(target, { dataTransfer: { types: ['Files'], files: [image] } })
    );
    expect(screen.queryByText('Drop files to attach')).not.toBeInTheDocument();
    expect(processAttachments).toHaveBeenCalledWith([image], {
      maxAttachments: 10,
      existingBytes: 0,
    });
    expect(screen.getAllByAltText('Attachment preview')).toHaveLength(1);

    // A file the processor turns down adds nothing and says why
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
    vi.mocked(processAttachments).mockResolvedValueOnce({
      attachments: [],
      errors: ['huge.png: over the size limit'],
    });
    const huge = new File(['png'], 'huge.png', { type: 'image/png' });
    await act(async () =>
      fireEvent.drop(target, { dataTransfer: { types: ['Files'], files: [huge] } })
    );
    expect(alert).toHaveBeenCalledWith(expect.stringContaining('huge.png: over the size limit'));
    expect(screen.getAllByAltText('Attachment preview')).toHaveLength(1);
    alert.mockRestore();

    await type('hello');
    await pressEnter();
    expect(sendMessage).toHaveBeenCalledWith('chat_1', 'hello', [attachment], undefined);
    expect(composer().value).toBe('hello');
    expect(screen.getByAltText('Attachment preview')).toBeInTheDocument();
  });
});
