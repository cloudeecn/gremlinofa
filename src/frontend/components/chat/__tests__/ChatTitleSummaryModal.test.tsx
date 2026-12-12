import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useImperativeHandle, useState, type ComponentProps, type Ref } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import ChatTitleSummaryModal from '../ChatTitleSummaryModal';
import { AlertProvider } from '../../../contexts/AlertProvider';
import { copyText } from '../../../lib/clipboard';
import { formatChatExactTime } from '../../../lib/chatTime';

vi.mock('../../../lib/clipboard', () => ({ copyText: vi.fn() }));

type SheetProps = ComponentProps<typeof ChatTitleSummaryModal>;
type SheetChat = NonNullable<SheetProps['chat']>;
type SaveFn = SheetProps['onSave'];

const lastModifiedAt = new Date(2026, 11, 11, 14, 32);
const SUMMARY = 'Drawer stays mounted for the slide.\n\nOpen question: Safari 17.';
const notchChat: SheetChat = {
  id: 'chat_1',
  name: 'Fix iOS notch tint',
  summary: SUMMARY,
  messageCount: 38,
  lastModifiedAt,
};

interface HostControls {
  open: (mode: 'view' | 'edit') => void;
  /** The chat changing under the sheet, as the agent's metadata tool changes it; null drops it */
  agentWrites: (update: Partial<SheetChat> | null) => void;
}

/**
 * Hosts the sheet the way the chat page does: the chat lives in state, a save
 * goes through `onSave` and then shows up on the chat, and a close unmounts
 * the sheet.
 */
function SheetHost({ save, ref }: { save: SaveFn; ref: Ref<HostControls> }) {
  const [chat, setChat] = useState<SheetChat | null>(notchChat);
  const [mode, setMode] = useState<'view' | 'edit' | null>(null);
  useImperativeHandle(ref, () => ({
    open: setMode,
    agentWrites: update => setChat(current => update && { ...(current ?? notchChat), ...update }),
  }));
  return (
    <ChatTitleSummaryModal
      isOpen={mode !== null}
      chat={chat}
      initialMode={mode ?? 'view'}
      onSave={async (fields, unset) => {
        await save(fields, unset);
        setChat(current => {
          if (!current) return current;
          const saved = { ...current, ...fields };
          if (unset.includes('summary')) delete saved.summary;
          return saved;
        });
      }}
      onClose={() => setMode(null)}
    />
  );
}

function renderSheet() {
  const save = vi.fn<SaveFn>().mockResolvedValue(undefined);
  let host: HostControls | null = null;
  render(
    <AlertProvider>
      <SheetHost
        save={save}
        ref={controls => {
          host = controls;
        }}
      />
    </AlertProvider>
  );
  return {
    save,
    open: (mode: 'view' | 'edit') => act(() => host?.open(mode)),
    agentWrites: (update: Partial<SheetChat> | null) => act(() => host?.agentWrites(update)),
  };
}

// Nothing in these tests is hidden; `hidden: true` skips the inaccessibility
// check, which walks computed styles up from every candidate on each query
const sheet = () => screen.queryByRole('dialog', { hidden: true, name: 'Title and summary' });
const inSheet = () =>
  within(screen.getByRole('dialog', { hidden: true, name: 'Title and summary' }));
const sheetButton = (name: string | RegExp) =>
  inSheet().getByRole('button', { hidden: true, name });
const titleInput = () => inSheet().getByLabelText('Chat title') as HTMLInputElement;
const summaryInput = () => inSheet().getByLabelText('Chat summary') as HTMLTextAreaElement;
const heading = () => inSheet().getByRole('heading', { hidden: true, level: 2 }).textContent;
const confirmDialog = () => screen.queryByRole('alertdialog', { hidden: true });
const backdrop = () => document.querySelector('.bg-black\\/50') as HTMLElement;

async function click(element: HTMLElement) {
  await act(async () => {
    fireEvent.click(element);
  });
}

async function press(element: Element | Document, key: string, modifiers: object = {}) {
  await act(async () => {
    fireEvent.keyDown(element, { key, ...modifiers });
  });
}

const typeInto = (field: HTMLElement, text: string) =>
  fireEvent.change(field, { target: { value: text } });

const coarsePointer = () =>
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }));

beforeEach(() => {
  vi.mocked(copyText).mockReset().mockResolvedValue(true);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ChatTitleSummaryModal', () => {
  it('reads and copies, follows the agent while open, and closes three ways', async () => {
    const { open, agentWrites } = renderSheet();
    expect.soft(sheet(), 'closed').toBeNull();

    agentWrites(null);
    open('view');
    expect.soft(sheet(), 'open without a chat').toBeNull();

    agentWrites(notchChat);
    expect.soft(heading(), 'view heading').toBe('Title & summary');
    expect.soft(inSheet().getByText('Fix iOS notch tint'), 'title').toBeInTheDocument();
    // whitespace-pre-wrap keeps the paragraph break
    expect.soft(inSheet().getByText(/Drawer stays mounted/).textContent, 'summary').toBe(SUMMARY);
    expect
      .soft(
        inSheet().queryByText(`38 messages · last active ${formatChatExactTime(lastModifiedAt)}`),
        'meta line'
      )
      .toBeInTheDocument();

    await click(sheetButton('Copy title'));
    expect.soft(copyText, 'copied title').toHaveBeenLastCalledWith('Fix iOS notch tint');
    await click(sheetButton('Copy summary'));
    expect.soft(copyText, 'copied summary').toHaveBeenLastCalledWith(SUMMARY);

    agentWrites({ name: 'Renamed by the agent', summary: 'Fresh summary' });
    expect.soft(inSheet().queryByText('Renamed by the agent'), 'agent title').toBeInTheDocument();
    expect.soft(inSheet().queryByText('Fresh summary'), 'agent summary').toBeInTheDocument();

    agentWrites({ summary: '  ', messageCount: 1 });
    expect.soft(inSheet().queryByText('No summary yet'), 'blank summary').toBeInTheDocument();
    expect
      .soft(
        inSheet().queryByRole('button', { hidden: true, name: 'Copy summary' }),
        'nothing to copy'
      )
      .toBeNull();
    expect
      .soft(inSheet().queryByText(/^1 message · last active/), 'one message')
      .toBeInTheDocument();

    agentWrites({ summary: undefined, messageCount: undefined });
    expect.soft(inSheet().queryByText('No summary yet'), 'no summary').toBeInTheDocument();
    expect.soft(inSheet().queryByText(/^0 messages · last active/), 'no count').toBeInTheDocument();

    // The header ✕ and the footer button share the name
    await click(inSheet().getAllByRole('button', { hidden: true, name: 'Close' })[0]);
    expect.soft(sheet(), 'closed by ✕').toBeNull();
    open('view');
    await click(inSheet().getAllByRole('button', { hidden: true, name: 'Close' })[1]);
    expect.soft(sheet(), 'closed by Close').toBeNull();
    open('view');
    await press(document, 'Escape');
    expect.soft(sheet(), 'closed by Escape').toBeNull();
    expect.soft(confirmDialog(), 'never asked').toBeNull();
  });

  it('edits from the view: seeds from the live chat, sends only changes, keeps focus inside', async () => {
    const { open, agentWrites, save } = renderSheet();
    open('view');
    agentWrites({ name: 'Newer title' });

    await click(sheetButton('Edit'));
    expect.soft(heading(), 'edit heading').toBe('Edit title & summary');
    expect.soft(titleInput(), 'caret in the title on a keyboard device').toHaveFocus();
    expect.soft(titleInput().value, 'seeded title').toBe('Newer title');
    expect.soft(summaryInput().value, 'seeded summary').toBe(SUMMARY);
    expect.soft(titleInput().maxLength, 'title cap').toBe(200);
    expect.soft(inSheet().queryByText('11 / 200'), 'counter').toBeInTheDocument();
    expect
      .soft(inSheet().queryByText(/can overwrite both with the metadata tool/), 'agent note')
      .toBeInTheDocument();

    const saveDisabledFor: Array<[label: string, title: string]> = [
      ['nothing changed', 'Newer title'],
      ['only whitespace changed', 'Newer title  '],
      ['blank title', '   '],
    ];
    for (const [label, title] of saveDisabledFor) {
      typeInto(titleInput(), title);
      expect.soft(sheetButton('Save'), label).toBeDisabled();
    }
    await press(titleInput(), 'Enter');
    expect.soft(save, 'Enter with a blank title').not.toHaveBeenCalled();

    typeInto(titleInput(), '  Notch tint fixed  ');
    expect.soft(sheetButton('Save'), 'real change').toBeEnabled();
    await click(sheetButton('Save'));
    expect
      .soft(save, 'title only, trimmed')
      .toHaveBeenLastCalledWith({ name: 'Notch tint fixed' }, []);
    expect.soft(inSheet().queryByLabelText('Chat title'), 'back to the view').toBeNull();
    expect.soft(inSheet().queryByText('Notch tint fixed'), 'saved title shown').toBeInTheDocument();

    // The next saves leave from a focused control, as a keyboard user would
    await click(sheetButton('Edit'));
    typeInto(summaryInput(), 'Short now. ');
    summaryInput().focus();
    await press(summaryInput(), 'Enter');
    expect.soft(save, 'plain Enter in the summary').toHaveBeenCalledTimes(1);
    await press(summaryInput(), 'Enter', { ctrlKey: true });
    expect
      .soft(save, 'Ctrl+Enter: summary only')
      .toHaveBeenLastCalledWith({ summary: 'Short now.' }, []);
    expect.soft(sheetButton('Edit'), 'focus after Ctrl+Enter').toHaveFocus();

    await click(sheetButton('Edit'));
    typeInto(summaryInput(), '   ');
    await press(summaryInput(), 'Enter', { metaKey: true });
    expect.soft(save, 'Cmd+Enter: cleared summary').toHaveBeenLastCalledWith({}, ['summary']);
    expect
      .soft(inSheet().queryByText('No summary yet'), 'cleared summary shown')
      .toBeInTheDocument();

    await click(sheetButton('Edit'));
    typeInto(titleInput(), 'Abandoned');
    sheetButton('Cancel').focus();
    await click(sheetButton('Cancel'));
    expect.soft(save, 'Cancel saves nothing').toHaveBeenCalledTimes(3);
    expect
      .soft(inSheet().queryByText('Notch tint fixed'), 'Cancel: back to the view')
      .toBeInTheDocument();
    expect.soft(sheetButton('Edit'), 'focus after Cancel').toHaveFocus();
    expect.soft(confirmDialog(), 'Cancel asks nothing').toBeNull();
    // The cancelled draft is left behind, but the view has nothing to discard
    await press(document, 'Escape');
    expect.soft(sheet(), 'view closed by Escape after a cancelled edit').toBeNull();
    expect.soft(confirmDialog(), 'view close asks nothing').toBeNull();

    open('view');
    coarsePointer();
    // Edit leaves with the focus, so the dialog has to take it back
    sheetButton('Edit').focus();
    await click(sheetButton('Edit'));
    expect.soft(titleInput(), 'no caret on a touch device').not.toHaveFocus();
    expect.soft(sheet(), 'the dialog keeps focus').toHaveFocus();
  });

  it('opened from the title in edit mode: Enter saves and closes, Cancel and Escape close', async () => {
    const { open, agentWrites, save } = renderSheet();
    open('edit');
    expect.soft(heading(), 'edit heading').toBe('Edit title & summary');
    expect.soft(titleInput(), 'caret in the title').toHaveFocus();

    agentWrites({ summary: 'Agent wrote this meanwhile' });
    typeInto(titleInput(), '新しい');
    await press(titleInput(), 'Enter', { isComposing: true });
    expect.soft(save, 'Enter confirming an IME candidate').not.toHaveBeenCalled();

    typeInto(titleInput(), 'Mine');
    await press(titleInput(), 'Enter');
    // The summary wasn't edited, so the agent's newer one isn't overwritten
    expect.soft(save, 'title only').toHaveBeenCalledWith({ name: 'Mine' }, []);
    expect.soft(sheet(), 'closed after the save').toBeNull();

    open('view');
    expect.soft(inSheet().queryByText('Mine'), 'saved title').toBeInTheDocument();
    expect
      .soft(inSheet().queryByText('Agent wrote this meanwhile'), "agent's summary kept")
      .toBeInTheDocument();
    await press(document, 'Escape');

    open('edit');
    await click(sheetButton('Cancel'));
    expect.soft(sheet(), 'closed by Cancel').toBeNull();
    open('edit');
    await press(document, 'Escape');
    expect.soft(sheet(), 'unchanged edit closed by Escape').toBeNull();
    expect.soft(confirmDialog(), 'never asked').toBeNull();
    expect.soft(save, 'one save in all').toHaveBeenCalledTimes(1);
  });

  it('keeps drafts after a failed save, holds every close path while saving, confirms a discard', async () => {
    const { open, save } = renderSheet();
    open('view');
    await click(sheetButton('Edit'));
    typeInto(titleInput(), 'Renamed');

    const failures: Array<[label: string, thrown: unknown, message: string]> = [
      ['an Error', new Error('Storage is offline'), 'Storage is offline'],
      ['a string', 'quota exceeded', 'quota exceeded'],
    ];
    for (const [label, thrown, message] of failures) {
      save.mockRejectedValueOnce(thrown);
      await click(sheetButton('Save'));
      const alert = within(screen.getByRole('alertdialog', { hidden: true }));
      expect.soft(alert.queryByText('Save failed'), `${label}: alert title`).toBeInTheDocument();
      expect.soft(alert.queryByText(message), `${label}: alert message`).toBeInTheDocument();
      await click(alert.getByRole('button', { hidden: true, name: 'OK' }));
      expect.soft(titleInput().value, `${label}: draft kept`).toBe('Renamed');
      expect.soft(sheetButton('Save'), `${label}: can retry`).toBeEnabled();
    }

    let finishSave = () => {};
    save.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finishSave = resolve;
        })
    );
    await click(sheetButton('Save'));
    expect.soft(sheetButton('Cancel'), 'saving: Cancel').toBeDisabled();
    expect.soft(sheetButton('Close'), 'saving: ✕').toBeDisabled();
    expect
      .soft([titleInput().readOnly, summaryInput().readOnly], 'saving: fields locked')
      .toEqual([true, true]);
    expect
      .soft(inSheet().queryByRole('status', { hidden: true, name: 'Loading' }), 'spinner')
      .toBeInTheDocument();
    await press(document, 'Escape');
    await click(backdrop());
    await press(titleInput(), 'Enter');
    expect.soft(sheet(), 'saving: still open').not.toBeNull();
    expect.soft(confirmDialog(), 'saving: nothing asked').toBeNull();
    expect.soft(save, 'saving: no second save').toHaveBeenCalledTimes(3);
    await act(async () => finishSave());
    expect.soft(inSheet().queryByText('Renamed'), 'saved').toBeInTheDocument();

    await click(sheetButton('Edit'));
    typeInto(summaryInput(), 'Half-written');
    const question = () => within(screen.getByRole('alertdialog', { hidden: true }));
    const keptEditing: Array<
      [label: string, ask: () => Promise<void>, answerNo: () => Promise<void>]
    > = [
      [
        'Escape, answered by Escape',
        () => press(document, 'Escape'),
        () => press(document, 'Escape'),
      ],
      [
        'backdrop, answered by Cancel',
        () => click(backdrop()),
        () => click(question().getByRole('button', { hidden: true, name: 'Cancel' })),
      ],
    ];
    for (const [label, ask, answerNo] of keptEditing) {
      await ask();
      expect.soft(question().queryByText('Discard changes?'), `${label}: asked`).not.toBeNull();
      await answerNo();
      expect.soft(confirmDialog(), `${label}: answered`).toBeNull();
      expect.soft(summaryInput().value, `${label}: draft kept`).toBe('Half-written');
    }

    await click(sheetButton('Close'));
    await click(question().getByRole('button', { hidden: true, name: 'Discard' }));
    expect.soft(sheet(), 'discarded and closed').toBeNull();
    expect.soft(save, 'nothing saved on discard').toHaveBeenCalledTimes(3);
  });
});
