import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { StrictMode } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { Chat, ChatSummary, Project } from '../../../../shared/protocol/types';
import type { ActiveLoop } from '../../../../shared/protocol/protocol';

/**
 * ProjectView with the real useProject and useChatSearch hooks over an
 * in-memory chat backend. Each test mounts once and walks one scenario,
 * checking what the user sees after every step.
 */

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async importOriginal => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mockNavigate,
}));

/** Stand-in for activeLoopsStore: running loops plus relayed chat rows */
const liveLoops = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const chatListeners = new Set<(chat: Chat) => void>();
  const state = {
    loops: [] as ActiveLoop[],
    listeners,
    chatListeners,
    setLoops(loops: ActiveLoop[]) {
      state.loops = loops;
      listeners.forEach(listener => listener());
    },
    emitChat: (chat: Chat) => chatListeners.forEach(listener => listener(chat)),
  };
  return state;
});

vi.mock('../../../client', () => ({
  gremlinClient: {
    getProject: vi.fn(),
    getChats: vi.fn(),
    getVfsAdapter: vi.fn(),
    deleteChat: vi.fn(),
    saveChat: vi.fn(),
    startLoop: vi.fn(),
    setChatPinned: vi.fn(),
    patchChat: vi.fn(),
    searchChats: vi.fn(),
  },
  activeLoopsStore: {
    subscribe: (listener: () => void) => {
      liveLoops.listeners.add(listener);
      return () => liveLoops.listeners.delete(listener);
    },
    getSnapshot: () => liveLoops.loops,
    onChatUpdated: (listener: (chat: Chat) => void) => {
      liveLoops.chatListeners.add(listener);
      return () => liveLoops.chatListeners.delete(listener);
    },
  },
}));

vi.mock('../../../hooks/useApp', () => {
  const actions = {
    // Echoes the backend's merged row, which updateProject adopts
    patchProject: vi.fn(async (_id: string, fields: Partial<Project>) => ({
      ...project,
      ...fields,
    })),
    deleteProject: vi.fn(),
  };
  const apiDefinitions: never[] = [];
  return { useAppActions: () => actions, useApiDefinitions: () => apiDefinitions };
});

vi.mock('../../../hooks/useAlert', () => {
  const alerts = { showAlert: vi.fn(), showConfirm: vi.fn(), showDestructiveConfirm: vi.fn() };
  return { useAlert: () => alerts };
});

vi.mock('../../../lib/alerts', () => ({ showAlert: vi.fn() }));

const touchDevice = vi.hoisted(() => ({ value: false }));
vi.mock('../../../hooks/useIsTouchDevice', () => ({ useIsTouchDevice: () => touchDevice.value }));

/** The model picker and the project modals have their own tests: stubs that keep their last props */
const stubs = vi.hoisted(() => {
  const props: Record<string, unknown> = {};
  const stub = (name: string) => ({
    default: (componentProps: unknown) => {
      props[name] = componentProps;
      return null;
    },
  });
  return { props, stub };
});
vi.mock('../ModelSelector', () => stubs.stub('ModelSelector'));
vi.mock('../SystemPromptModal', () => stubs.stub('SystemPromptModal'));
vi.mock('../ProjectNameIconModal', () => stubs.stub('ProjectNameIconModal'));
vi.mock('../CompactModal', () => stubs.stub('CompactModal'));
vi.mock('../ExportProjectModal', () => stubs.stub('ExportProjectModal'));

interface StubbedProps {
  ModelSelector: {
    isOpen: boolean;
    onSelect: (apiDefinitionId: string | null, modelId: string | null) => void;
  };
  SystemPromptModal: {
    isOpen: boolean;
    onSave: (value: string) => Promise<boolean>;
    onCancel: () => void;
  };
  ProjectNameIconModal: {
    isOpen: boolean;
    onSave: (updated: Project) => Promise<void>;
    onCancel: () => void;
  };
  CompactModal: { isOpen: boolean; onClose: () => void };
  ExportProjectModal: { isOpen: boolean; onClose: () => void };
}
const lastProps = <Name extends keyof StubbedProps>(name: Name) =>
  stubs.props[name] as StubbedProps[Name];

import ProjectView from '../ProjectView';
import { gremlinClient } from '../../../client';
import { useAppActions } from '../../../hooks/useApp';
import { useAlert } from '../../../hooks/useAlert';
import { showAlert as showModuleAlert } from '../../../lib/alerts';
import { ProtocolError } from '../../../../shared/protocol/protocolError';
import { chatMatchesSearch, compileChatSearch } from '../../../../shared/protocol/chatSearch';
import { formatChatExactTime, formatChatListTime } from '../../../lib/chatTime';
import { CHAT_SEARCH_DEBOUNCE_MS } from '../../../hooks/useChatSearch';

const project: Project = {
  id: 'p1',
  name: 'Project',
  icon: '📁',
  createdAt: new Date(2026, 0, 1),
  lastUsedAt: new Date(2026, 0, 1),
  apiDefinitionId: 'api_1',
  modelId: 'model_1',
  systemPrompt: '',
  preFillResponse: '',
  webSearchEnabled: false,
  temperature: 1,
  maxOutputTokens: 1024,
  enableReasoning: false,
  reasoningBudgetTokens: 0,
};

const rowRenders = { count: 0 };

/** Each ChatListItem render reads `chat.name` once, so a getter counts them. */
function buildChats(count: number): Chat[] {
  return Array.from({ length: count }, (_, i) => {
    const name = `Chat ${i}`;
    return {
      id: `chat_${i}`,
      projectId: 'p1',
      get name() {
        rowRenders.count++;
        return name;
      },
      createdAt: new Date(2026, 0, 1),
      lastModifiedAt: new Date(2026, 0, 1),
      apiDefinitionId: null,
      modelId: null,
    } as Chat;
  });
}

/** A list row modified on the given day of January 2026 */
const summaryRow = (
  id: string,
  name: string,
  day = 1,
  extra: Partial<ChatSummary> = {}
): ChatSummary => ({
  id,
  projectId: 'p1',
  name,
  lastModifiedAt: new Date(2026, 0, day),
  messageCount: 3,
  ...extra,
});

const loopOn = (chatId: string): ActiveLoop => ({
  loopId: `loop_${chatId}`,
  chatId,
  startedAt: 0,
  status: 'running',
  apiDefinitionId: 'api_1',
  modelId: 'model_1',
});

/** The backend's page cursor: opaque to the UI, which must hand it back as it came */
const cursorAfter = (chatId: string) => `page-after:${chatId}`;

/**
 * The engine's side of the chat list, in memory: pages newest first with the
 * pinned chats in their own place too, pins most recent first, and search with
 * the shared matcher, pinned hits first.
 */
function installChatBackend(seed: ChatSummary[], { pinned = [] as string[], pageSize = 100 } = {}) {
  const rows = new Map(seed.map(row => [row.id, row]));
  let pins = [...pinned];
  const rowById = (id: string) => rows.get(id)!;
  const newestFirst = () =>
    [...rows.values()].sort((a, b) => b.lastModifiedAt.getTime() - a.lastModifiedAt.getTime());
  const unpinned = () => newestFirst().filter(chat => !pins.includes(chat.id));

  vi.mocked(gremlinClient.getProject).mockImplementation(async () => ({
    ...project,
    pinnedChatIds: pins,
  }));
  vi.mocked(gremlinClient.getChats).mockImplementation(async (_projectId, page) => {
    const all = newestFirst();
    const after =
      page?.before === undefined ? -1 : all.findIndex(chat => cursorAfter(chat.id) === page.before);
    if (page?.before !== undefined && after < 0) {
      throw new Error(`Not a cursor from a page: ${page.before}`);
    }
    const start = after + 1;
    const chats = all.slice(start, start + pageSize);
    return {
      chats,
      nextCursor: start + pageSize < all.length ? cursorAfter(chats.at(-1)!.id) : undefined,
      ...(page?.before ? {} : { pinned: pins.map(rowById) }),
    };
  });
  vi.mocked(gremlinClient.searchChats).mockImplementation(async (_projectId, query, opts) => {
    const matcher = compileChatSearch(query)!;
    const hits = [...pins.map(rowById), ...unpinned()].filter(chat =>
      chatMatchesSearch(chat, matcher)
    );
    const limit = opts?.limit ?? 100;
    return { chats: hits.slice(0, limit), truncated: hits.length > limit };
  });
  vi.mocked(gremlinClient.setChatPinned).mockImplementation(async (chatId, pin) => {
    pins = [...(pin ? [chatId] : []), ...pins.filter(id => id !== chatId)];
    return { ...project, pinnedChatIds: pins };
  });
  vi.mocked(gremlinClient.patchChat).mockImplementation(async (chatId, fields, opts) => {
    const updated: ChatSummary = { ...rowById(chatId), ...(fields as Partial<ChatSummary>) };
    if (opts?.unset?.includes('summary')) delete updated.summary;
    rows.set(chatId, updated);
    return { ...updated, createdAt: new Date(2026, 0, 1), apiDefinitionId: null, modelId: null };
  });
  vi.mocked(gremlinClient.deleteChat).mockImplementation(async chatId => {
    rows.delete(chatId);
    pins = pins.filter(id => id !== chatId);
  });

  const pinnedTitles = () => pins.map(id => rowById(id).name);
  return {
    pinnedTitles,
    /** Titles as the whole list shows them: pinned in pin order, then newest first */
    listOrder: () => [...pinnedTitles(), ...unpinned().map(chat => chat.name)],
  };
}

/** The next call of a backend method answers only once the returned release runs. */
function holdNextCall(method: (...args: never[]) => Promise<unknown>) {
  const mock = vi.mocked(method) as unknown as Mock<(...args: unknown[]) => Promise<unknown>>;
  const answer = mock.getMockImplementation()!;
  let release = () => {};
  mock.mockImplementationOnce(
    (...args) =>
      new Promise(resolve => {
        release = () => resolve(answer(...args));
      })
  );
  return () => act(async () => release());
}

const settle = () => act(async () => {});

describe('ProjectView', () => {
  beforeEach(() => {
    for (const method of Object.values(gremlinClient)) vi.mocked(method).mockReset();
    vi.mocked(gremlinClient.getProject).mockResolvedValue(project);
    vi.mocked(gremlinClient.getChats).mockResolvedValue({ chats: buildChats(1) });
    vi.mocked(gremlinClient.getVfsAdapter).mockReturnValue({} as never);
    vi.mocked(gremlinClient.saveChat).mockResolvedValue(undefined);
    vi.mocked(gremlinClient.startLoop).mockResolvedValue({ loopId: 'loop_1' });
    const alerts = useAlert();
    vi.mocked(alerts.showAlert).mockReset();
    vi.mocked(alerts.showDestructiveConfirm).mockReset();
    vi.mocked(showModuleAlert).mockReset();
    vi.mocked(useAppActions().patchProject).mockClear();
    mockNavigate.mockReset();
    sessionStorage.clear();
    localStorage.clear();
    rowRenders.count = 0;
    liveLoops.loops = [];
    touchDevice.value = false;
  });

  // Placeholder, title and text queries, mostly: a role or label query costs a few ms
  // per call on this page (it computes styles up the tree), and the walks make many
  const composer = () => screen.getByPlaceholderText('Type your message here...');
  const searchBox = () => screen.getByPlaceholderText('Search titles and summaries');
  /** The Pinned or Recent section, by its heading */
  const section = (heading: string) =>
    screen.queryByText(heading, { selector: 'section > h2' })?.closest('section') ?? null;
  const dialog = () => screen.getByRole('dialog', { name: 'Title and summary' });
  /** Row titles top to bottom, marks and all */
  const listedTitles = () =>
    Array.from(document.querySelectorAll('[data-chat-id] h3'), heading => heading.textContent);
  /** The bordered box of a listed chat, found by its title */
  const rowOf = (title: string) => {
    const heading = Array.from(document.querySelectorAll<HTMLElement>('[data-chat-id] h3')).find(
      candidate => candidate.textContent === title
    );
    if (!heading) throw new Error(`No row titled "${title}" in ${JSON.stringify(listedTitles())}`);
    return heading.closest<HTMLElement>('[data-chat-id]')!;
  };
  const actionsOf = (title: string) => within(rowOf(title)).getByTitle('Chat actions');

  async function renderProjectView({ strict = false } = {}) {
    const page = <ProjectView projectId="p1" />;
    const view = render(strict ? <StrictMode>{page}</StrictMode> : page);
    await settle();
    return view;
  }

  async function chooseRowAction(actionsButton: HTMLElement, action: string) {
    fireEvent.click(actionsButton);
    await act(async () => {
      fireEvent.click(within(actionsButton.parentElement!).getByText(action));
    });
    await settle();
  }

  /**
   * Title & summary… → Edit → new title → Save. The sheet should be back in
   * its read view: query it again with `dialog()`, since a sheet that closed
   * keeps its last text in the detached node.
   */
  async function renameFromRow(title: string, newTitle: string) {
    await chooseRowAction(actionsOf(title), 'Title & summary…');
    const sheet = dialog();
    fireEvent.click(within(sheet).getByText('Edit'));
    fireEvent.change(within(sheet).getByLabelText('Chat title'), { target: { value: newTitle } });
    await act(async () => {
      fireEvent.click(within(sheet).getByText('Save'));
    });
    await settle();
  }

  const pressEscape = () =>
    act(() => {
      fireEvent.keyDown(document, { key: 'Escape' });
    });

  describe('new-chat composer', () => {
    it('reuses the chat a failed start left only while the text, the mode and the model stay', async () => {
      const createFile = vi.fn().mockResolvedValue(undefined);
      vi.mocked(gremlinClient.getVfsAdapter).mockReturnValue({ createFile } as never);
      vi.mocked(gremlinClient.getProject).mockResolvedValue({
        ...project,
        showSendAsFileButton: true,
        enabledTools: ['filesystem'],
      });
      vi.mocked(gremlinClient.getChats).mockResolvedValue({ chats: buildChats(20) });
      await renderProjectView();
      expect(listedTitles()).toHaveLength(20);
      // Looked up once: each lookup walks every row
      const textarea = composer();
      const sendAsFileButton = screen.getByTitle('Send text as a VFS file');
      expect(sendAsFileButton).toHaveAccessibleName('Send as file');
      const modelButton = screen.getByText(/ ▾$/, { selector: 'button' });
      const typeText = (text: string) => fireEvent.change(textarea, { target: { value: text } });

      rowRenders.count = 0;
      for (const text of ['h', 'he', 'hel', 'hell', 'hello']) typeText(text);
      expect(textarea).toHaveValue('hello');
      expect(rowRenders.count, 'chat rows re-rendered by typing').toBe(0);

      const pressesThatDontSend: Array<[label: string, press: () => void]> = [
        [
          'the Enter that confirms an IME candidate',
          () => {
            const frames: FrameRequestCallback[] = [];
            const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(frame => {
              frames.push(frame);
              return frames.length;
            });
            fireEvent.compositionEnd(textarea);
            fireEvent.keyDown(textarea, { key: 'Enter' });
            raf.mockRestore();
            frames.forEach(frame => frame(0));
          },
        ],
        [
          'Enter while composing',
          () => fireEvent.keyDown(textarea, { key: 'Enter', isComposing: true }),
        ],
        ['Shift+Enter', () => fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true })],
        [
          'Enter on a touch keyboard',
          () => {
            touchDevice.value = true;
            typeText('hello ');
            fireEvent.keyDown(textarea, { key: 'Enter' });
            touchDevice.value = false;
          },
        ],
        [
          'Enter with only spaces',
          () => {
            typeText('   ');
            expect.soft(sendAsFileButton, '📄 with only spaces').toBeDisabled();
            fireEvent.keyDown(textarea, { key: 'Enter' });
          },
        ],
      ];
      for (const [label, press] of pressesThatDontSend) {
        await act(async () => press());
        expect.soft(gremlinClient.saveChat, label).not.toHaveBeenCalled();
      }

      type Attempt = {
        label: string;
        send: 'Enter' | '📄';
        text?: string;
        model?: [apiDefinitionId: string, modelId: string];
        outcome: 'create fails' | 'start fails' | 'starts';
        startError?: Error;
      };
      const attempts: Attempt[] = [
        {
          label: 'first Enter',
          send: 'Enter',
          text: 'hello',
          outcome: 'start fails',
          startError: new ProtocolError('CHAT_BUSY', 'busy'),
        },
        { label: 'Enter again', send: 'Enter', outcome: 'start fails' },
        { label: '📄 with the same text', send: '📄', outcome: 'start fails' },
        { label: '📄 again', send: '📄', outcome: 'start fails' },
        {
          label: 'Enter on another model',
          send: 'Enter',
          model: ['api_2', 'model_2'],
          outcome: 'create fails',
        },
        { label: 'Enter again on that model', send: 'Enter', outcome: 'start fails' },
        {
          label: 'Enter on another model of that API',
          send: 'Enter',
          model: ['api_2', 'model_3'],
          outcome: 'start fails',
        },
        {
          label: 'Enter on that model through another API',
          send: 'Enter',
          model: ['api_3', 'model_3'],
          outcome: 'start fails',
        },
        {
          label: 'Enter after editing the text',
          send: 'Enter',
          text: 'hello again',
          outcome: 'starts',
        },
      ];
      const expectedAlerts: Record<string, unknown> = {
        'first Enter': expect.stringContaining('already has a reply running'),
      };

      // The oracle: a start reuses the chat the last failed start created
      // exactly when the text, the mode and the model are all unchanged
      let composerText = '';
      let model: [string | null, string | null] = [null, null];
      let pending = null as { key: string; chatId: string; content: string } | null;
      for (const step of attempts) {
        const { label } = step;
        if (step.text !== undefined) {
          composerText = step.text;
          typeText(composerText);
        }
        if (step.model) {
          fireEvent.click(modelButton);
          expect.soft(lastProps('ModelSelector').isOpen, `${label}: picker opens`).toBe(true);
          act(() => lastProps('ModelSelector').onSelect(...step.model!));
          expect
            .soft(lastProps('ModelSelector').isOpen, `${label}: the pick closes the picker`)
            .toBe(false);
          model = step.model;
          expect.soft(modelButton, `${label}: picked model`).toHaveTextContent(`${model[1]} ▾`);
        }
        const asFile = step.send === '📄';
        const key = JSON.stringify([asFile, composerText, model]);
        const reuses: boolean = pending?.key === key;
        const saves = vi.mocked(gremlinClient.saveChat).mock.calls.length;
        const starts = vi.mocked(gremlinClient.startLoop).mock.calls.length;
        const files = createFile.mock.calls.length;

        let settleStart: (error?: Error) => void = () => {};
        if (step.outcome === 'create fails') {
          vi.mocked(gremlinClient.saveChat).mockRejectedValueOnce(new Error('disk full'));
        } else {
          vi.mocked(gremlinClient.startLoop).mockImplementationOnce(
            () =>
              new Promise((resolve, reject) => {
                settleStart = error => (error ? reject(error) : resolve({ loopId: 'loop' }));
              })
          );
        }
        await act(async () => {
          if (asFile) fireEvent.click(sendAsFileButton);
          else fireEvent.keyDown(textarea, { key: 'Enter' });
        });

        const saveCalls = vi.mocked(gremlinClient.saveChat).mock.calls;
        expect.soft(saveCalls.length - saves, `${label}: chats created`).toBe(reuses ? 0 : 1);
        if (step.outcome === 'create fails') {
          expect
            .soft(showModuleAlert, label)
            .toHaveBeenLastCalledWith('Error', 'Failed to create chat. Please try again.');
          expect
            .soft(vi.mocked(gremlinClient.startLoop).mock.calls.length - starts, `${label}: starts`)
            .toBe(0);
          expect.soft(textarea, label).toHaveValue(composerText);
          continue;
        }
        if (!reuses) {
          expect
            .soft(saveCalls.at(-1)![0], `${label}: new chat`)
            .toMatchObject({ apiDefinitionId: model[0], modelId: model[1] });
        }
        const writesFile = asFile && !reuses;
        expect
          .soft(createFile.mock.calls.length - files, `${label}: files written`)
          .toBe(writesFile ? 1 : 0);
        if (writesFile) {
          expect
            .soft(createFile.mock.calls.at(-1), `${label}: file`)
            .toEqual([expect.stringMatching(/^\/tmp\/.+\.txt$/), composerText]);
        }
        const chatId: string = reuses ? pending!.chatId : saveCalls.at(-1)![0].id;
        const content: string = reuses
          ? pending!.content
          : writesFile
            ? createFile.mock.calls.at(-1)![0]
            : composerText;
        expect
          .soft(vi.mocked(gremlinClient.startLoop).mock.calls.slice(starts), `${label}: start`)
          .toEqual([[{ chatId, mode: 'send', content, attachments: undefined }]]);

        expect.soft(textarea, `${label}: while starting`).toHaveAttribute('readonly');
        await act(async () => fireEvent.keyDown(textarea, { key: 'Enter' }));
        expect
          .soft(
            vi.mocked(gremlinClient.startLoop).mock.calls.length - starts,
            `${label}: a second Enter while starting`
          )
          .toBe(1);

        const startError =
          step.outcome === 'starts' ? undefined : (step.startError ?? new Error('socket closed'));
        await act(async () => settleStart(startError));
        if (startError) {
          expect
            .soft(useAlert().showAlert, label)
            .toHaveBeenLastCalledWith(
              'Chat not started',
              expectedAlerts[label] ?? startError.message
            );
          expect.soft(mockNavigate, `${label}: stays`).not.toHaveBeenCalled();
          expect.soft(textarea, `${label}: keeps the text`).toHaveValue(composerText);
          pending = { key, chatId, content };
        } else {
          expect
            .soft(mockNavigate, `${label}: opens the chat`)
            .toHaveBeenCalledExactlyOnceWith(`/chat/${chatId}`);
          expect.soft(textarea, `${label}: clears the text`).toHaveValue('');
          expect
            .soft(modelButton, `${label}: back on the default model`)
            .toHaveTextContent('default ▾');
        }
        expect.soft(textarea, `${label}: editable again`).not.toHaveAttribute('readonly');
      }
      expect(rowRenders.count, 'chat rows re-rendered by the whole walk').toBe(0);
    });

    it('shows the composer only with a default model, sized to a draft restored before it, and 📄 only with the opt-in and the filesystem tool', async () => {
      vi.mocked(gremlinClient.getChats).mockResolvedValue({ chats: [] });
      // Restored on mount, while the project (and so the composer) is still loading
      const draft = 'one\ntwo\nthree';
      localStorage.setItem(
        'draft_project-chat_p1',
        JSON.stringify({ content: draft, createdAt: Date.now() })
      );
      // jsdom has no layout: a textarea is 20px per line of its text
      Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
        configurable: true,
        get(this: HTMLTextAreaElement) {
          return this.value.split('\n').length * 20;
        },
      });
      const modelSetups: Array<[label: string, fields: Partial<Project>]> = [
        ['API and model', {}],
        ['no default model', { modelId: null }],
        ['no API definition', { apiDefinitionId: null }],
      ];
      try {
        for (const [modelLabel, modelFields] of modelSetups) {
          for (const optIn of [false, true]) {
            for (const filesystem of [false, true]) {
              const shown: Project = {
                ...project,
                ...modelFields,
                showSendAsFileButton: optIn || undefined,
                enabledTools: filesystem ? ['memory', 'filesystem'] : ['memory'],
              };
              const hasComposer = Boolean(shown.apiDefinitionId && shown.modelId);
              // Without a composer the 📄 flags can't matter: check them at their most permissive
              if (!hasComposer && !(optIn && filesystem)) continue;
              const label = `${modelLabel}, opt-in ${optIn}, filesystem tool ${filesystem}`;
              vi.mocked(gremlinClient.getProject).mockResolvedValue(shown);
              mockNavigate.mockClear();
              const view = await renderProjectView();

              const textarea = screen.queryByPlaceholderText<HTMLTextAreaElement>(
                'Type your message here...'
              );
              expect.soft(textarea !== null, label).toBe(hasComposer);
              if (textarea) {
                expect.soft(textarea, `${label}: restored draft`).toHaveValue(draft);
                expect.soft(textarea.style.height, `${label}: sized to the draft`).toBe('60px');
              }
              expect
                .soft(screen.queryByTitle('Send text as a VFS file') !== null, label)
                .toBe(hasComposer && optIn && filesystem);
              expect
                .soft(
                  screen.getByText(shown.modelId ?? 'set default model in project settings →'),
                  label
                )
                .toBeInTheDocument();
              if (!hasComposer) {
                expect
                  .soft(screen.getByText('No default model configured for this project.'), label)
                  .toBeInTheDocument();
                fireEvent.click(screen.getByText('Open Project Settings'));
                expect
                  .soft(mockNavigate, label)
                  .toHaveBeenCalledExactlyOnceWith('/project/p1/settings');
              }
              view.unmount();
            }
          }
        }
      } finally {
        delete (HTMLTextAreaElement.prototype as { scrollHeight?: number }).scrollHeight;
      }
    });
  });

  it('runs each 🔧 menu item once under StrictMode, and the project modals save only what they edit', async () => {
    const { patchProject } = useAppActions();
    await renderProjectView({ strict: true });
    const menuButton = screen.getByTitle('Project menu');

    const menuItems: Array<
      [
        item: string,
        effect:
          | { navigatesTo: string }
          | { opens: 'SystemPromptModal' | 'CompactModal' | 'ExportProjectModal' },
      ]
    > = [
      ['Project Settings', { navigatesTo: '/project/p1/settings' }],
      ['Project Instructions', { opens: 'SystemPromptModal' }],
      ['Files', { navigatesTo: '/project/p1/vfs' }],
      ['Compact Project', { opens: 'CompactModal' }],
      ['Export Project', { opens: 'ExportProjectModal' }],
      ['Home', { navigatesTo: '/' }],
    ];
    for (const [item, effect] of menuItems) {
      mockNavigate.mockClear();
      fireEvent.click(menuButton);
      await act(async () => {
        fireEvent.click(within(menuButton.parentElement!).getByText(item));
      });
      expect.soft(menuButton, `${item}: menu closed`).toHaveAttribute('aria-expanded', 'false');
      if ('navigatesTo' in effect) {
        expect.soft(mockNavigate.mock.calls, item).toEqual([[effect.navigatesTo]]);
        continue;
      }
      expect.soft(mockNavigate, item).not.toHaveBeenCalled();
      expect.soft(lastProps(effect.opens).isOpen, `${item}: opens`).toBe(true);
      act(() => {
        const props = lastProps(effect.opens);
        if ('onCancel' in props) props.onCancel();
        else props.onClose();
      });
      expect.soft(lastProps(effect.opens).isOpen, `${item}: closes`).toBe(false);
    }

    // Project Instructions: a failed save keeps the modal open
    fireEvent.click(menuButton);
    fireEvent.click(within(menuButton.parentElement!).getByText('Project Instructions'));
    vi.mocked(patchProject).mockRejectedValueOnce(new Error('offline'));
    let saved: boolean | undefined;
    await act(async () => {
      saved = await lastProps('SystemPromptModal').onSave('Be terse.');
    });
    expect.soft(saved, 'failed save').toBe(false);
    expect.soft(showModuleAlert).toHaveBeenCalledWith('Project not saved', 'offline');
    expect.soft(lastProps('SystemPromptModal').isOpen, 'open after a failed save').toBe(true);
    await act(async () => {
      saved = await lastProps('SystemPromptModal').onSave('Be terse.');
    });
    expect.soft(saved, 'second save').toBe(true);
    expect
      .soft(patchProject)
      .toHaveBeenLastCalledWith('p1', { systemPrompt: 'Be terse.' }, { touch: true });
    expect.soft(lastProps('SystemPromptModal').isOpen, 'closed after saving').toBe(false);

    // ✏️: name and icon, from a stale copy of the project
    fireEvent.click(screen.getByTitle('Edit project name'));
    expect.soft(lastProps('ProjectNameIconModal').isOpen, '✏️ opens').toBe(true);
    act(() => lastProps('ProjectNameIconModal').onCancel());
    expect.soft(lastProps('ProjectNameIconModal').isOpen, 'cancel closes').toBe(false);
    fireEvent.click(screen.getByTitle('Edit project name'));
    await act(async () => {
      await lastProps('ProjectNameIconModal').onSave({
        ...project,
        name: 'Renamed',
        icon: '🦊',
        systemPrompt: '',
      });
    });
    expect
      .soft(patchProject)
      .toHaveBeenLastCalledWith('p1', { name: 'Renamed', icon: '🦊' }, { touch: true });
    expect.soft(lastProps('ProjectNameIconModal').isOpen, 'closed after saving').toBe(false);
    expect.soft(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Renamed');
    expect.soft(screen.getByText('🦊')).toBeInTheDocument();
  });

  describe('chat list', () => {
    it('shows a spinner until the first page answers, then says when every chat is pinned or none exist', async () => {
      installChatBackend([summaryRow('c1', 'Alpha', 9)], { pinned: ['c1'] });
      const releaseFirstPage = holdNextCall(gremlinClient.getChats);
      await renderProjectView();
      const spinner = () => screen.queryByRole('status', { name: 'Loading chats' });

      expect.soft(spinner(), 'spinner while loading').toBeInTheDocument();
      expect.soft(screen.queryByText('No chats yet'), 'no empty state while loading').toBeNull();

      await releaseFirstPage();
      expect.soft(spinner(), 'spinner once loaded').toBeNull();
      expect.soft(within(section('Pinned')!).getByText('Alpha')).toBeInTheDocument();
      expect
        .soft(within(section('Recent')!).getByText('Every chat here is pinned'))
        .toBeInTheDocument();

      vi.mocked(useAlert().showDestructiveConfirm).mockResolvedValueOnce(true);
      await chooseRowAction(actionsOf('Alpha'), 'Delete chat…');
      expect.soft(section('Pinned'), 'Pinned after the delete').toBeNull();
      expect.soft(within(section('Recent')!).getByText('No chats yet')).toBeInTheDocument();
      expect.soft(screen.getByText('Start a conversation by typing above')).toBeInTheDocument();
    });

    it('pages older chats in from the scroll sentinel and the button until none are left', async () => {
      const observers: Array<{ callback: IntersectionObserverCallback; target?: Element }> = [];
      vi.stubGlobal(
        'IntersectionObserver',
        class {
          private entry: (typeof observers)[number];
          constructor(callback: IntersectionObserverCallback) {
            this.entry = { callback };
            observers.push(this.entry);
          }
          observe(target: Element) {
            this.entry.target = target;
          }
          disconnect() {
            this.entry.target = undefined;
          }
        }
      );
      try {
        const chats = Array.from({ length: 7 }, (_, i) => summaryRow(`c${i}`, `Chat ${i}`, 20 - i));
        const titles = chats.map(chat => chat.name);
        installChatBackend(chats, { pageSize: 3 });
        await renderProjectView();
        const watching = () => observers.filter(observer => observer.target);
        const scrollSentinel = (isIntersecting: boolean) =>
          act(async () => {
            watching()[0].callback(
              [{ isIntersecting } as IntersectionObserverEntry],
              {} as IntersectionObserver
            );
          });
        const loadButton = () =>
          screen.queryByText(/^(Load older chats|Loading\.\.\.)$/)?.closest('button') ?? null;

        expect.soft(listedTitles(), 'first page').toEqual(titles.slice(0, 3));
        expect.soft(watching(), 'sentinel observed').toHaveLength(1);
        expect.soft(watching()[0]?.target).toContainElement(loadButton());

        await scrollSentinel(false);
        expect
          .soft(gremlinClient.getChats, 'sentinel near but not in view')
          .toHaveBeenCalledTimes(1);

        await scrollSentinel(true);
        expect
          .soft(gremlinClient.getChats)
          .toHaveBeenLastCalledWith('p1', { before: cursorAfter('c2') });
        expect.soft(listedTitles(), 'second page').toEqual(titles.slice(0, 6));
        expect.soft(watching(), 're-armed on the new sentinel').toHaveLength(1);

        const releasePage = holdNextCall(gremlinClient.getChats);
        fireEvent.click(loadButton()!);
        expect.soft(loadButton(), 'while the page loads').toHaveTextContent('Loading...');
        expect.soft(loadButton()).toBeDisabled();
        expect.soft(watching(), 'unobserved while the page loads').toHaveLength(0);
        await releasePage();
        expect
          .soft(gremlinClient.getChats)
          .toHaveBeenLastCalledWith('p1', { before: cursorAfter('c5') });
        expect.soft(listedTitles(), 'last page').toEqual(titles);
        expect.soft(loadButton(), 'nothing older').toBeNull();
        expect.soft(watching(), 'nothing to observe').toHaveLength(0);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('breathes green on exactly the running chats, re-rendering only the rows that changed', async () => {
      const chats = buildChats(4);
      vi.mocked(gremlinClient.getChats).mockResolvedValue({ chats });
      liveLoops.loops = [loopOn('chat_1')];
      await renderProjectView();
      let running = ['chat_1'];
      const expectRunning = (step: string) => {
        for (let i = 0; i < chats.length; i++) {
          const row = rowOf(`Chat ${i}`);
          const isRunning = running.includes(`chat_${i}`);
          expect
            .soft(row.classList.contains('animate-running-border'), `${step}: Chat ${i}`)
            .toBe(isRunning);
          expect
            .soft(row.classList.contains('border-gray-200'), `${step}: Chat ${i}`)
            .toBe(!isRunning);
        }
        expect
          .soft(screen.queryAllByText('Agent loop running.'), step)
          .toHaveLength(running.length);
      };
      expectRunning('loaded');

      for (const next of [['chat_1', 'chat_3'], ['chat_3'], [], ['chat_1']]) {
        const step = `running [${next.join(', ')}]`;
        const flipped = [...running, ...next].filter(
          id => running.includes(id) !== next.includes(id)
        );
        rowRenders.count = 0;
        act(() => liveLoops.setLoops(next.map(loopOn)));
        running = next;
        expectRunning(step);
        expect.soft(rowRenders.count, `${step}: rows re-rendered`).toBe(flipped.length);
      }

      const lastModifiedAt = new Date(2026, 9, 10);
      const live: Chat = {
        ...chats[1],
        name: 'Chat 1',
        lastModifiedAt,
        messageCount: 12,
        contextWindowUsage: 3456,
        totalCost: 0.25,
      };
      rowRenders.count = 0;
      act(() => liveLoops.emitChat(live));
      expect.soft(rowOf('Chat 1')).toHaveTextContent(formatChatListTime(lastModifiedAt));
      expect.soft(rowOf('Chat 1')).toHaveTextContent('12 msgs · $0.25 · 3.5k ctx');
      expect.soft(rowRenders.count, 'other rows re-rendered by a live row').toBe(0);

      act(() => liveLoops.emitChat({ ...live, projectId: 'p2', messageCount: 99 }));
      expect.soft(rowOf('Chat 1'), "another project's chat").toHaveTextContent('12 msgs');
    });

    it('pins, unpins, edits and deletes from the row ⋯, keeping the list order and the focus', async () => {
      const unbreakableTitle = '/minion minion_v53raviwxlqzz24rbwpwoi435eqoll2ivb';
      const backend = installChatBackend(
        [
          summaryRow('c1', 'Alpha', 9, { summary: 'First summary' }),
          summaryRow('pin_1', 'Pinned one', 8),
          summaryRow('c2', 'Beta', 2, {
            totalCost: 0.0068,
            costUnreliable: true,
            contextWindowUsage: 3456,
          }),
          summaryRow('long', unbreakableTitle, 1),
        ],
        { pinned: ['pin_1'] }
      );
      const { showDestructiveConfirm } = useAlert();
      await renderProjectView();
      const expectListOrder = (step: string) => {
        expect.soft(listedTitles(), step).toEqual(backend.listOrder());
        const pinnedSection = section('Pinned');
        const inPinnedSection = pinnedSection
          ? Array.from(pinnedSection.querySelectorAll('h3'), heading => heading.textContent)
          : [];
        expect.soft(inPinnedSection, `${step}: Pinned section`).toEqual(backend.pinnedTitles());
        for (const title of listedTitles()) {
          const isMarked = within(rowOf(title!)).queryByText('Pinned') !== null;
          expect
            .soft(isMarked, `${step}: ${title} marked pinned`)
            .toBe(backend.pinnedTitles().includes(title!));
        }
      };

      expectListOrder('loaded');
      for (const heading of ['Pinned', 'Recent']) {
        expect
          .soft(screen.getByRole('region', { name: heading }), 'labelled by its heading')
          .toBe(section(heading));
      }
      expect.soft(within(rowOf('Pinned one')).getByText('Pinned')).toHaveClass('sr-only');
      // Line 2: the summary, then the stats; an unreliable cost is flagged
      expect.soft(rowOf('Alpha')).toHaveTextContent('First summary');
      expect.soft(rowOf('Alpha')).toHaveTextContent('3 msgs · $0.00 · 0 ctx');
      const alphaDate = new Date(2026, 0, 9);
      const alphaTime = within(rowOf('Alpha')).getByText(formatChatListTime(alphaDate));
      expect.soft(alphaTime.tagName).toBe('TIME');
      expect.soft(alphaTime).toHaveAttribute('dateTime', alphaDate.toISOString());
      expect.soft(alphaTime).toHaveAttribute('title', formatChatExactTime(alphaDate));
      expect
        .soft(within(rowOf('Beta')).getByTitle('Cost calculation may be inaccurate'))
        .toHaveTextContent('~');
      expect.soft(rowOf('Beta')).toHaveTextContent('3 msgs · ~approximately $0.0068 · 3.5k ctx');
      // jsdom has no layout: these classes keep an unbreakable title from
      // setting the row's min-content width (iPhone horizontal scrollbar)
      const longTitle = within(rowOf(unbreakableTitle)).getByRole('heading', { level: 3 });
      expect.soft(longTitle).toHaveClass('truncate', 'min-w-0');
      expect.soft(longTitle.parentElement).toHaveClass('min-w-0');
      expect.soft(longTitle.closest('[role="button"]')).toHaveClass('min-w-0', 'flex-1');

      await chooseRowAction(actionsOf('Alpha'), 'Title & summary…');
      expect.soft(within(dialog()).getByText('First summary')).toBeInTheDocument();
      pressEscape();
      expect.soft(screen.queryByRole('dialog'), 'sheet closed').toBeNull();
      expect.soft(actionsOf('Alpha'), 'focus after the sheet').toHaveFocus();

      await renameFromRow('Alpha', 'Alpha, renamed');
      expect
        .soft(gremlinClient.patchChat)
        .toHaveBeenLastCalledWith('c1', { name: 'Alpha, renamed' }, undefined);
      expectListOrder('renamed in place');
      expect
        .soft(within(dialog()).getByText('Alpha, renamed'), 'read view shows the saved title')
        .toBeInTheDocument();
      pressEscape();

      vi.mocked(showDestructiveConfirm).mockResolvedValueOnce(false);
      await chooseRowAction(actionsOf('Alpha, renamed'), 'Delete chat…');
      expect
        .soft(showDestructiveConfirm)
        .toHaveBeenLastCalledWith('Delete Chat', 'Delete "Alpha, renamed"?', 'Delete');
      expect.soft(gremlinClient.deleteChat, 'cancelled delete').not.toHaveBeenCalled();
      expect.soft(actionsOf('Alpha, renamed'), 'focus after a cancelled delete').toHaveFocus();

      // A move between the sections mounts the row anew; its ⋯ takes the focus back
      for (const [chatId, title, action] of [
        ['c2', 'Beta', 'Pin to top'],
        ['c1', 'Alpha, renamed', 'Pin to top'],
        ['pin_1', 'Pinned one', 'Unpin'],
        ['c2', 'Beta', 'Unpin'],
        // Older than every recent chat: back at the bottom
        ['long', unbreakableTitle, 'Pin to top'],
        ['long', unbreakableTitle, 'Unpin'],
      ] as const) {
        const step = `${action} ${title}`;
        await chooseRowAction(actionsOf(title), action);
        expect
          .soft(gremlinClient.setChatPinned, step)
          .toHaveBeenLastCalledWith(chatId, action === 'Pin to top');
        expectListOrder(step);
        expect.soft(actionsOf(title), `${step}: focus`).toHaveFocus();
      }

      for (const [title, action, alertTitle] of [
        ['Beta', 'Pin to top', 'Pin failed'],
        ['Alpha, renamed', 'Unpin', 'Unpin failed'],
      ] as const) {
        const step = `a refused ${action} of ${title}`;
        vi.mocked(gremlinClient.setChatPinned).mockRejectedValueOnce(new Error('offline'));
        await chooseRowAction(actionsOf(title), action);
        expect.soft(showModuleAlert, step).toHaveBeenLastCalledWith(alertTitle, 'offline');
        expectListOrder(step);
        expect.soft(actionsOf(title), `${step}: focus`).toHaveFocus();
      }

      vi.mocked(showDestructiveConfirm).mockResolvedValueOnce(true);
      await chooseRowAction(actionsOf('Alpha, renamed'), 'Delete chat…');
      expect.soft(gremlinClient.deleteChat).toHaveBeenCalledExactlyOnceWith('c1');
      expectListOrder('deleted the last pinned chat');
      expect.soft(section('Pinned'), 'nothing pinned is left').toBeNull();

      const opener = () => rowOf('Beta').querySelector<HTMLElement>('[role="button"]')!;
      for (const [label, open] of [
        ['click', () => fireEvent.click(opener())],
        ['Enter', () => fireEvent.keyDown(opener(), { key: 'Enter' })],
        ['Space', () => fireEvent.keyDown(opener(), { key: ' ' })],
        ['Tab', () => fireEvent.keyDown(opener(), { key: 'Tab' })],
      ] as const) {
        mockNavigate.mockClear();
        open();
        expect
          .soft(mockNavigate.mock.calls, `${label} on a row`)
          .toEqual(label === 'Tab' ? [] : [['/chat/c2']]);
      }
    });
  });

  describe('search', () => {
    const typeSearch = async (text: string) => {
      fireEvent.change(searchBox(), { target: { value: text } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CHAT_SEARCH_DEBOUNCE_MS);
      });
    };
    /** Every listed row shows why it matched: at least one mark, and each mark is the query */
    const expectEveryRowShowsItsHit = (query: string) => {
      for (const title of listedTitles()) {
        const marks = Array.from(rowOf(title!).querySelectorAll('mark'), mark => mark.textContent);
        expect.soft(marks.length, `${query}: marks in ${title}`).toBeGreaterThan(0);
        for (const mark of marks) {
          expect
            .soft(mark!.toLowerCase().replace(/\s+/g, ' '), `${query}: a mark in ${title}`)
            .toBe(query);
        }
      }
    };
    /** Page 1 (the newest five) leaves out the two oldest drawer chats */
    const searchRows = () => [
      summaryRow('far', 'Debugging the WebSocket reconnect loop in server mode', 12, {
        summary: 'Unrelated summary',
      }),
      summaryRow('c1', 'Alpha', 9),
      summaryRow('near', 'Server mode crash', 5, { summary: 'Stack trace attached' }),
      summaryRow('c9', 'Another drawer', 3),
      summaryRow('c2', 'Beta', 2),
      summaryRow('old', 'Old drawer fix', 1, {
        summary: 'Keep the panel mounted while the drawer slides out',
      }),
      // Last year, so the row shows the full date
      summaryRow('notes', 'Drawer notes', 0),
    ];
    const drawerHits = ['Another drawer', 'Old drawer fix', 'Drawer notes'];
    const firstPage = [
      'Debugging the WebSocket reconnect loop in server mode',
      'Alpha',
      'Server mode crash',
      'Another drawer',
      'Beta',
    ];

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('answers with marked hits, snippets and a status line, then gives the sections back', async () => {
      installChatBackend(searchRows(), { pageSize: 5 });
      liveLoops.loops = [loopOn('c9')];
      await renderProjectView();

      for (const text of ['d', 'dr', 'drawer'])
        fireEvent.change(searchBox(), { target: { value: text } });
      expect.soft(screen.getByText('Searching…'), 'before the debounce').toBeInTheDocument();
      expect.soft(section('Recent'), 'sections give way to the search').toBeNull();
      expect.soft(listedTitles(), 'no rows before the first answer').toEqual([]);
      expect.soft(gremlinClient.searchChats, 'within the debounce').not.toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CHAT_SEARCH_DEBOUNCE_MS);
      });
      expect
        .soft(gremlinClient.searchChats)
        .toHaveBeenCalledExactlyOnceWith('p1', 'drawer', { limit: 100 });
      expect.soft(listedTitles(), 'drawer').toEqual(drawerHits);
      expect.soft(screen.getByText('3 chats match')).toBeInTheDocument();
      expectEveryRowShowsItsHit('drawer');
      // The summary line starts near its hit, so the hit stays on screen
      expect.soft(rowOf('Old drawer fix')).toHaveTextContent('…while the drawer slides out');
      expect
        .soft(rowOf('Old drawer fix').querySelectorAll('mark'), 'title and summary hits')
        .toHaveLength(2);
      expect.soft(rowOf('Another drawer'), 'a running match').toHaveClass('animate-running-border');

      fireEvent.change(searchBox(), { target: { value: 'zebra' } });
      expect.soft(screen.getByText('Searching…'), 'zebra pending').toBeInTheDocument();
      expect
        .soft(rowOf('Another drawer').parentElement, 'the old answer, dimmed')
        .toHaveClass('opacity-60');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CHAT_SEARCH_DEBOUNCE_MS);
      });
      // A pasted path or URL wraps instead of widening the list
      expect
        .soft(screen.getByText('No chat title or summary contains “zebra”.'))
        .toHaveClass('break-words');
      expect.soft(screen.getByText('0 chats match')).toBeInTheDocument();

      // The engine stopped at its limit
      const answer = vi.mocked(gremlinClient.searchChats).getMockImplementation()!;
      vi.mocked(gremlinClient.searchChats).mockImplementationOnce(async (...args) => ({
        ...(await answer(...args)),
        truncated: true,
      }));
      await typeSearch('server mode');
      const farTitle = 'Debugging the WebSocket reconnect loop in server mode';
      expect.soft(listedTitles(), 'server mode').toEqual([farTitle, 'Server mode crash']);
      expect
        .soft(screen.getByText('Showing the newest 2 matches — narrow the search'))
        .toBeInTheDocument();
      expectEveryRowShowsItsHit('server mode');
      // A title hit past what a phone shows of line 1 goes on line 2
      expect.soft(rowOf(farTitle)).toHaveTextContent('…loop in server mode');
      expect.soft(rowOf(farTitle)).not.toHaveTextContent('Unrelated summary');
      expect.soft(rowOf(farTitle).querySelectorAll('mark')).toHaveLength(2);
      expect
        .soft(rowOf('Server mode crash'), 'line 1 shows the hit')
        .toHaveTextContent('Stack trace attached');

      vi.mocked(gremlinClient.searchChats).mockRejectedValueOnce(new Error('offline'));
      await typeSearch('boom');
      expect.soft(screen.getByText('Search failed: offline')).toHaveClass('text-red-600');
      expect
        .soft(screen.queryByText(/No chat title or summary contains/), 'failed search')
        .toBeNull();

      fireEvent.keyDown(searchBox(), { key: 'Escape' });
      expect.soft(listedTitles(), 'cleared').toEqual(firstPage);
      expect.soft(screen.queryByText(/Search failed|match/), 'status cleared').toBeNull();
    });

    it('pins, edits and deletes a match, showing each change before the search answers again', async () => {
      installChatBackend(searchRows(), { pageSize: 5 });
      await renderProjectView();
      await typeSearch('drawer');
      const markedPinned = () =>
        listedTitles().filter(title => within(rowOf(title!)).queryByText('Pinned') !== null);

      // Another tab pins 'Another drawer'; this tab learns of it from its own pin's answer
      await gremlinClient.setChatPinned('c9', true);
      // 'Old drawer fix' is on no loaded page; pinning it still lists it on top
      await chooseRowAction(actionsOf('Old drawer fix'), 'Pin to top');
      expect.soft(gremlinClient.setChatPinned).toHaveBeenLastCalledWith('old', true);
      expect
        .soft(gremlinClient.searchChats, 'searched again without the debounce')
        .toHaveBeenCalledTimes(2);
      expect
        .soft(listedTitles(), 'pinned hits first')
        .toEqual(['Old drawer fix', 'Another drawer', 'Drawer notes']);
      expect
        .soft(markedPinned(), "marked pinned, the other tab's pin included")
        .toEqual(['Old drawer fix', 'Another drawer']);
      expect.soft(within(rowOf('Old drawer fix')).getByText('Pinned')).toHaveClass('sr-only');

      const pinnedRenamed = 'Old drawer fix, renamed';
      await renameFromRow('Old drawer fix', pinnedRenamed);
      expect.soft(within(dialog()).getByText(pinnedRenamed)).toBeInTheDocument();
      expect
        .soft(listedTitles(), 'a pinned match renamed')
        .toEqual([pinnedRenamed, 'Another drawer', 'Drawer notes']);
      expect
        .soft(gremlinClient.searchChats, 'searched again after a rename')
        .toHaveBeenCalledTimes(3);
      pressEscape();

      // 'Drawer notes' is on no loaded page and not pinned here: only the search lists it
      const notesRenamed = 'Drawer notes, renamed';
      const releaseRenameRefresh = holdNextCall(gremlinClient.searchChats);
      await renameFromRow('Drawer notes', notesRenamed);
      expect.soft(within(dialog()).getByText(notesRenamed)).toBeInTheDocument();
      expect
        .soft(listedTitles(), 'renamed before the search answers')
        .toEqual([pinnedRenamed, 'Another drawer', notesRenamed]);
      expect
        .soft(gremlinClient.searchChats, 'searched again after a rename')
        .toHaveBeenCalledTimes(4);
      await releaseRenameRefresh();
      expect
        .soft(listedTitles(), 'renamed once it answers')
        .toEqual([pinnedRenamed, 'Another drawer', notesRenamed]);
      pressEscape();

      // Renamed out of the search, it is in no list at all: the sheet keeps its own copy
      await renameFromRow(notesRenamed, 'Meeting notes');
      expect
        .soft(listedTitles(), 'renamed out of the search')
        .toEqual([pinnedRenamed, 'Another drawer']);
      expect
        .soft(
          screen.queryByRole('dialog', { name: 'Title and summary' }),
          'the sheet stays open on it'
        )
        .toHaveTextContent('Meeting notes');
      pressEscape();
      expect.soft(screen.queryByRole('dialog'), 'sheet closed').toBeNull();

      const releaseDeleteRefresh = holdNextCall(gremlinClient.searchChats);
      vi.mocked(useAlert().showDestructiveConfirm).mockResolvedValueOnce(true);
      await chooseRowAction(actionsOf('Another drawer'), 'Delete chat…');
      expect.soft(gremlinClient.deleteChat).toHaveBeenCalledExactlyOnceWith('c9');
      expect.soft(listedTitles(), 'deleted before the search answers').toEqual([pinnedRenamed]);
      expect.soft(screen.getByText('Searching…')).toBeInTheDocument();
      expect
        .soft(gremlinClient.searchChats, 'searched again after a delete')
        .toHaveBeenCalledTimes(6);
      expect
        .soft(gremlinClient.searchChats)
        .toHaveBeenLastCalledWith('p1', 'drawer', { limit: 100 });
      await releaseDeleteRefresh();
      expect.soft(listedTitles(), 'deleted once it answers').toEqual([pinnedRenamed]);
      expect.soft(screen.getByText('1 chat matches')).toBeInTheDocument();

      fireEvent.keyDown(searchBox(), { key: 'Escape' });
      expect.soft(within(section('Pinned')!).getByText(pinnedRenamed)).toBeInTheDocument();
      // The first page as it stands now; 'Meeting notes' would come with the next
      expect
        .soft(listedTitles(), 'cleared')
        .toEqual([pinnedRenamed, ...firstPage.filter(title => title !== 'Another drawer')]);
    });

    it('clears on Escape and ✕, leaves IME keys alone, puts a touch keyboard away, and survives a remount', async () => {
      installChatBackend(searchRows());
      const view = await renderProjectView();
      const clearButton = () => screen.queryByLabelText('Clear search');
      // Leaves room for the sticky band when a focused row scrolls into view
      expect.soft(searchBox().closest('.overflow-y-auto')).toHaveClass('scroll-pt-24');

      await typeSearch('ログけんさく');
      searchBox().focus();
      fireEvent.keyDown(searchBox(), { key: 'Escape', isComposing: true });
      expect.soft(searchBox(), 'Escape that ends an IME conversion').toHaveValue('ログけんさく');
      fireEvent.keyDown(searchBox(), { key: 'Enter' });
      expect.soft(searchBox(), 'Enter without a touch keyboard').toHaveFocus();
      const escape = fireEvent.keyDown(searchBox(), { key: 'Escape' });
      expect.soft(escape, 'Escape handled here, not by an overlay').toBe(false);
      expect.soft(searchBox(), 'Escape clears').toHaveValue('');
      expect.soft(listedTitles(), 'Escape clears').toEqual(searchRows().map(row => row.name));

      await typeSearch('drawer');
      expect.soft(sessionStorage.getItem('chatSearch:p1'), 'kept for this tab').toBe('drawer');
      clearButton()!.focus();
      fireEvent.click(clearButton()!);
      expect.soft(searchBox(), '✕ clears').toHaveValue('');
      expect.soft(searchBox(), '✕ hands focus to the box').toHaveFocus();
      expect.soft(clearButton(), '✕ once cleared').toBeNull();
      expect.soft(section('Recent'), '✕ clears').toBeInTheDocument();
      expect.soft(sessionStorage.getItem('chatSearch:p1'), 'forgotten once cleared').toBeNull();
      expect
        .soft(
          fireEvent.keyDown(searchBox(), { key: 'Escape' }),
          'Escape on an empty box is let through'
        )
        .toBe(true);

      touchDevice.value = true;
      await typeSearch('drawer');
      searchBox().focus();
      fireEvent.keyDown(searchBox(), { key: 'Enter', isComposing: true });
      expect.soft(searchBox(), 'touch Enter that confirms a candidate').toHaveFocus();
      fireEvent.keyDown(searchBox(), { key: 'Enter' });
      expect.soft(searchBox(), 'touch search key puts the keyboard away').not.toHaveFocus();
      expect.soft(searchBox(), 'and keeps the query').toHaveValue('drawer');
      expect.soft(screen.getByText('3 chats match')).toBeInTheDocument();
      clearButton()!.focus();
      fireEvent.click(clearButton()!);
      expect.soft(searchBox(), 'touch ✕ clears').toHaveValue('');
      expect.soft(searchBox(), 'touch ✕ leaves the keyboard down').not.toHaveFocus();
      touchDevice.value = false;

      // Opening a chat and coming Back remounts the page
      await typeSearch('drawer');
      fireEvent.click(rowOf('Another drawer').querySelector('[role="button"]')!);
      expect.soft(mockNavigate).toHaveBeenCalledExactlyOnceWith('/chat/c9');
      view.unmount();
      const remounted = await renderProjectView();
      expect.soft(searchBox(), 'restored after a remount').toHaveValue('drawer');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CHAT_SEARCH_DEBOUNCE_MS);
      });
      expect.soft(listedTitles(), 'searched again after a remount').toEqual(drawerHits);
      remounted.unmount();

      // Session storage off (private modes, embedded views): the box works, nothing is kept
      const storageOff = () => {
        throw new Error('SecurityError');
      };
      const spies = (['getItem', 'setItem', 'removeItem'] as const).map(method => {
        const original = Storage.prototype[method] as (...args: string[]) => unknown;
        return vi.spyOn(Storage.prototype, method).mockImplementation(function (
          this: Storage,
          ...args: string[]
        ) {
          if (this === sessionStorage) storageOff();
          return original.apply(this, args);
        } as never);
      });
      try {
        await renderProjectView();
        expect.soft(searchBox(), 'nothing restored without storage').toHaveValue('');
        await typeSearch('alpha');
        expect.soft(listedTitles(), 'searches without storage').toEqual(['Alpha']);
        fireEvent.keyDown(searchBox(), { key: 'Escape' });
        expect.soft(searchBox(), 'clears without storage').toHaveValue('');
      } finally {
        spies.forEach(spy => spy.mockRestore());
      }
    });
  });
});
