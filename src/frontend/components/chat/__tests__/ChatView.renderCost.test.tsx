import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Message } from '../../../../shared/protocol/types';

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
    const { container } = render(
      <MemoryRouter>
        <ChatView chatId="chat_1" />
      </MemoryRouter>
    );
    // Let the observers report and the visibility flush land.
    await act(async () => {
      vi.advanceTimersByTime(0);
      vi.advanceTimersByTime(250);
    });
    expect(container.querySelectorAll('.text-group-view').length).toBe(10);

    markdownCalls.count = 0;
    const textarea = container.querySelector('textarea')!;
    for (let i = 1; i <= 10; i++) {
      await act(async () => {
        fireEvent.change(textarea, { target: { value: 'x'.repeat(i) } });
      });
    }

    expect(textarea.value).toBe('x'.repeat(10));
    expect(markdownCalls.count).toBe(0);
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

  function renderChat() {
    return render(
      <MemoryRouter>
        <ChatView chatId="chat_1" />
      </MemoryRouter>
    );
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

  describe('editing a message', () => {
    it('fills the composer without deleting anything, and Cancel leaves edit mode', async () => {
      const editMessage = vi.fn(async () => {});
      chatState.current = { ...useChatReturn(buildMessages(3)), editMessage };
      renderChat();

      await act(async () => fireEvent.click(editButtons()[1]));

      expect(composer().value).toBe('question 1');
      expect(screen.getByText('Sending replaces it and everything after it.')).toBeInTheDocument();
      expect(editMessage).not.toHaveBeenCalled();

      await act(async () => fireEvent.click(screen.getByText('Cancel')));

      expect(composer().value).toBe('');
      expect(screen.queryByText(/Sending replaces it/)).not.toBeInTheDocument();
      expect(editMessage).not.toHaveBeenCalled();
    });

    it('sends the edit through sendEditedMessage', async () => {
      const sendMessage = vi.fn(async () => true);
      const sendEditedMessage = vi.fn(async () => 'sent' as const);
      chatState.current = { ...useChatReturn(buildMessages(3)), sendMessage, sendEditedMessage };
      renderChat();

      await act(async () => fireEvent.click(editButtons()[1]));
      await act(async () => fireEvent.change(composer(), { target: { value: 'better question' } }));
      await act(async () => fireEvent.keyDown(composer(), { key: 'Enter' }));

      expect(sendEditedMessage).toHaveBeenCalledWith(
        'chat_1',
        'u1',
        'better question',
        undefined,
        undefined
      );
      expect(sendMessage).not.toHaveBeenCalled();
      expect(screen.queryByText(/Sending replaces it/)).not.toBeInTheDocument();
    });

    it('stays in edit mode with the text when the edit could not be applied', async () => {
      const sendEditedMessage = vi.fn(async () => 'untouched' as const);
      chatState.current = { ...useChatReturn(buildMessages(3)), sendEditedMessage };
      renderChat();

      await act(async () => fireEvent.click(editButtons()[1]));
      await act(async () => fireEvent.change(composer(), { target: { value: 'better question' } }));
      await act(async () => fireEvent.keyDown(composer(), { key: 'Enter' }));

      expect(composer().value).toBe('better question');
      expect(screen.getByText('Sending replaces it and everything after it.')).toBeInTheDocument();
    });

    it('keeps the text but leaves edit mode when the old message was already deleted', async () => {
      const sendEditedMessage = vi.fn(async () => 'truncated' as const);
      chatState.current = { ...useChatReturn(buildMessages(3)), sendEditedMessage };
      renderChat();

      await act(async () => fireEvent.click(editButtons()[1]));
      await act(async () => fireEvent.change(composer(), { target: { value: 'better question' } }));
      await act(async () => fireEvent.keyDown(composer(), { key: 'Enter' }));

      expect(composer().value).toBe('better question');
      expect(screen.queryByText(/Sending replaces it/)).not.toBeInTheDocument();
    });

    it('lets an edit through on a chat locked by an incomplete tail', async () => {
      chatState.current = { ...useChatReturn(buildMessages(3)), isLockedByIncompleteTail: true };
      renderChat();
      expect(sendButton()).toBeDisabled();

      await act(async () => fireEvent.click(editButtons()[0]));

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

      it('carries them into the edit, minus the ones removed', async () => {
        const sendEditedMessage = vi.fn(async () => 'sent' as const);
        chatState.current = { ...useChatReturn(messagesWithFiles()), sendEditedMessage };
        renderChat();

        await act(async () => fireEvent.click(editButtons()[1]));
        expect(screen.getByText('📄 /a.md')).toBeInTheDocument();
        expect(screen.getByText('📄 /b.md')).toBeInTheDocument();

        await act(async () =>
          fireEvent.click(document.querySelector<HTMLElement>('[aria-label="Remove /b.md"]')!)
        );
        await act(async () => fireEvent.keyDown(composer(), { key: 'Enter' }));

        expect(sendEditedMessage).toHaveBeenCalledWith('chat_1', 'u1', 'question 1', undefined, {
          ...carried,
          after: [],
        });
        expect(screen.queryByText('📄 /a.md')).not.toBeInTheDocument();
      });

      it('sends a files-only edit with an empty composer', async () => {
        const sendEditedMessage = vi.fn(async () => 'sent' as const);
        chatState.current = { ...useChatReturn(messagesWithFiles('')), sendEditedMessage };
        renderChat();

        await act(async () => fireEvent.click(editButtons()[1]));
        expect(composer().value).toBe('');
        expect(sendButton()).toBeEnabled();
        await act(async () => fireEvent.click(sendButton()));

        expect(sendEditedMessage).toHaveBeenCalledWith('chat_1', 'u1', '', undefined, carried);
      });

      it('drops them on Cancel', async () => {
        chatState.current = useChatReturn(messagesWithFiles());
        renderChat();

        await act(async () => fireEvent.click(editButtons()[1]));
        await act(async () => fireEvent.click(screen.getByText('Cancel')));

        expect(screen.queryByText('📄 /a.md')).not.toBeInTheDocument();
      });

      it('keeps them for the next send when the old message was already deleted', async () => {
        const sendEditedMessage = vi.fn(async () => 'truncated' as const);
        const sendMessage = vi.fn(async () => true);
        chatState.current = {
          ...useChatReturn(messagesWithFiles()),
          sendEditedMessage,
          sendMessage,
        };
        renderChat();

        await act(async () => fireEvent.click(editButtons()[1]));
        await act(async () => fireEvent.keyDown(composer(), { key: 'Enter' }));
        expect(screen.getByText('📄 /a.md')).toBeInTheDocument();

        await act(async () => fireEvent.keyDown(composer(), { key: 'Enter' }));
        expect(sendMessage).toHaveBeenCalledWith('chat_1', 'question 1', undefined, carried);
      });
    });

    it('asks before replacing an unsent draft', async () => {
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
      chatState.current = useChatReturn(buildMessages(3));
      renderChat();
      await act(async () => fireEvent.change(composer(), { target: { value: 'my draft' } }));

      await act(async () => fireEvent.click(editButtons()[0]));

      expect(confirm).toHaveBeenCalled();
      expect(composer().value).toBe('my draft');
      confirm.mockRestore();
    });
  });

  describe('the ⋯ menu', () => {
    it('closes on Escape and hands focus back to its button', async () => {
      chatState.current = useChatReturn(buildMessages(1));
      renderChat();
      const button = menuButton();

      await act(async () => fireEvent.click(button));
      expect(button).toHaveAttribute('aria-expanded', 'true');
      await act(async () => fireEvent.keyDown(document, { key: 'Escape' }));

      expect(screen.queryByText('Disable Math')).not.toBeInTheDocument();
      expect(button).toHaveFocus();
    });

    it('remembers the view options for the next chat', async () => {
      chatState.current = useChatReturn(buildMessages(1));
      const first = renderChat();
      await act(async () => fireEvent.click(menuButton()));
      await act(async () => fireEvent.click(screen.getByText('Disable Math')));
      first.unmount();

      renderChat();
      await act(async () => fireEvent.click(menuButton()));

      expect(screen.getByText('Disable Math').closest('button')).toHaveTextContent('✓');
    });

    const openMenu = async () => act(async () => fireEvent.click(menuButton()));

    it('attaches a hook picked from /hooks', async () => {
      const setActiveHook = vi.fn(async () => {});
      chatState.current = { ...useChatReturn(buildMessages(1)), setActiveHook };
      renderChat();

      await openMenu();
      await act(async () => fireEvent.click(screen.getByText('Attach Hook…')));
      const picker = queryDialog('Choose a DUMMY hook')!;
      expect(picker).toBeInTheDocument();

      // Only files under /hooks ending in .js can be picked
      await act(async () => fireEvent.click(treeItem(picker, /notes\.md/)));
      expect(picker.querySelector('[role="alert"]')).toHaveTextContent('/hooks/');
      expect(within(picker).getByText('Select')).toBeDisabled();

      await act(async () => fireEvent.click(treeItem(picker, /example\.js/)));
      await act(async () => fireEvent.click(within(picker).getByText('Select')));

      expect(setActiveHook).toHaveBeenCalledWith('example');
      expect(queryDialog('Choose a DUMMY hook')).not.toBeInTheDocument();
    });

    it('detaches the attached hook', async () => {
      const setActiveHook = vi.fn(async () => {});
      const base = useChatReturn(buildMessages(1));
      chatState.current = {
        ...base,
        chat: { ...base.chat, activeHook: 'example' },
        setActiveHook,
      };
      renderChat();

      await openMenu();
      expect(screen.getByText('Change Hook…')).toBeInTheDocument();
      await act(async () => fireEvent.click(screen.getByText('Detach example')));

      expect(setActiveHook).toHaveBeenCalledWith(null);
    });

    it('locks the hook while a loop runs', async () => {
      const base = useChatReturn(buildMessages(1));
      chatState.current = {
        ...base,
        chat: { ...base.chat, activeHook: 'example' },
        loopPhase: 'streaming',
      };
      renderChat();

      await openMenu();

      expect(screen.getByText('Change Hook…').closest('button')).toBeDisabled();
      expect(screen.getByText('Detach example').closest('button')).toBeDisabled();
    });

    it('pins and unpins the chat, and marks the title while pinned', async () => {
      const setPinned = vi.fn(async () => {});
      chatState.current = { ...useChatReturn(buildMessages(1)), setPinned };
      const view = renderChat();
      const pinItem = () => screen.getByRole('menuitemcheckbox', { name: 'Pin to top' });
      expect(screen.queryByText('Pinned')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Back to project' })).toBeInTheDocument();

      await openMenu();
      expect(pinItem()).toHaveAttribute('aria-checked', 'false');
      await act(async () => fireEvent.click(pinItem()));
      expect(setPinned).toHaveBeenLastCalledWith(true);

      chatState.current = { ...chatState.current, isPinned: true };
      view.rerender(
        <MemoryRouter>
          <ChatView chatId="chat_1" />
        </MemoryRouter>
      );
      expect(screen.getByText('Pinned')).toHaveClass('sr-only');
      // A checkbox item keeps the menu open
      expect(pinItem()).toHaveAttribute('aria-checked', 'true');
      await act(async () => fireEvent.click(pinItem()));
      expect(setPinned).toHaveBeenLastCalledWith(false);
    });

    it('opens the title & summary sheet read-first', async () => {
      const updateChatMetadata = vi.fn(async () => {});
      const base = useChatReturn(buildMessages(1));
      chatState.current = {
        ...base,
        chat: { ...base.chat, summary: 'Notes on the notch tint' },
        updateChatMetadata,
      };
      renderChat();

      await openMenu();
      await act(async () => fireEvent.click(screen.getByText('Title & summary…')));
      const sheet = queryDialog('Title and summary')!;
      expect(within(sheet).getByText('Notes on the notch tint')).toBeInTheDocument();
      expect(within(sheet).queryByLabelText('Chat title')).not.toBeInTheDocument();

      // Edit from the view: clearing the summary unsets it, and the save returns to the view
      await act(async () => fireEvent.click(within(sheet).getByRole('button', { name: 'Edit' })));
      await act(async () =>
        fireEvent.change(within(sheet).getByLabelText('Chat summary'), { target: { value: '' } })
      );
      await act(async () => fireEvent.click(within(sheet).getByRole('button', { name: 'Save' })));
      expect(updateChatMetadata).toHaveBeenCalledWith('chat_1', {}, ['summary']);
      expect(within(sheet).queryByLabelText('Chat title')).not.toBeInTheDocument();

      // The menu item is gone, so closing hands focus back to ⋯
      await act(async () =>
        fireEvent.click(within(sheet).getAllByRole('button', { name: 'Close' })[1])
      );
      expect(queryDialog('Title and summary')).not.toBeInTheDocument();
      expect(menuButton()).toHaveFocus();
    });
  });

  const titleField = () => screen.getByLabelText<HTMLInputElement>('Chat title');

  it('edits the title from a click on it, and a save in flight holds the sheet open', async () => {
    let finishSave: () => void = () => {};
    const updateChatMetadata = vi.fn(
      () =>
        new Promise<void>(resolve => {
          finishSave = resolve;
        })
    );
    chatState.current = { ...useChatReturn(buildMessages(1)), updateChatMetadata };
    renderChat();

    await act(async () => fireEvent.click(screen.getByText('Chat', { selector: 'h1' })));
    expect(queryDialog('Title and summary')).toBeInTheDocument();
    expect(titleField().value).toBe('Chat');
    await act(async () => fireEvent.change(titleField(), { target: { value: 'Renamed' } }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save' })));
    // Only the changed field goes out
    expect(updateChatMetadata).toHaveBeenCalledWith('chat_1', { name: 'Renamed' }, []);

    await act(async () => fireEvent.click(document.querySelector<HTMLElement>('.bg-black\\/50')!));
    await act(async () => fireEvent.keyDown(document, { key: 'Escape' }));
    await act(async () => fireEvent.keyDown(titleField(), { key: 'Enter' }));
    expect(queryDialog('Title and summary')).toBeInTheDocument();
    expect(updateChatMetadata).toHaveBeenCalledTimes(1);

    // Opened from the title, a save closes it
    await act(async () => finishSave());
    expect(queryDialog('Title and summary')).not.toBeInTheDocument();
  });

  it('puts the text and attachments back when a send is not handed off', async () => {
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
    await act(async () =>
      fireEvent.drop(screen.getAllByText('question 0')[0], {
        dataTransfer: { types: ['Files'], files: [image] },
      })
    );
    expect(screen.getByAltText('Attachment preview')).toBeInTheDocument();

    await act(async () => fireEvent.change(composer(), { target: { value: 'hello' } }));
    await act(async () => fireEvent.keyDown(composer(), { key: 'Enter' }));

    expect(sendMessage).toHaveBeenCalledWith('chat_1', 'hello', [attachment], undefined);
    expect(composer().value).toBe('hello');
    expect(screen.getByAltText('Attachment preview')).toBeInTheDocument();
  });

  it('keeps the edit open and alerts when the save fails', async () => {
    const updateChatMetadata = vi.fn(async () => {
      throw new Error('offline');
    });
    chatState.current = { ...useChatReturn(buildMessages(1)), updateChatMetadata };
    renderChat();

    await act(async () => fireEvent.click(screen.getByText('Chat', { selector: 'h1' })));
    await act(async () => fireEvent.change(titleField(), { target: { value: 'Renamed' } }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save' })));

    expect(sheetAlerts.showAlert).toHaveBeenCalledWith('Save failed', 'offline');
    expect(queryDialog('Title and summary')).toBeInTheDocument();
    expect(titleField().value).toBe('Renamed');
  });

  it('attaches files dropped anywhere on the chat', async () => {
    chatState.current = useChatReturn(buildMessages(1));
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
  });
});
