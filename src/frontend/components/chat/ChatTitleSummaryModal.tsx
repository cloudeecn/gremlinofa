import { Fragment, useEffect, useId, useRef, useState } from 'react';
import { MAX_CHAT_TITLE_LENGTH } from '../../../shared/protocol/chatSearch';
import type { ChatSummary } from '../../../shared/protocol/types';
import { useAlert } from '../../hooks/useAlert';
import { useImeSafeEnter } from '../../hooks/useImeSafeEnter';
import { formatChatExactTime } from '../../lib/chatTime';
import CopyButton from '../ui/CopyButton';
import Modal from '../ui/Modal';
import Spinner from '../ui/Spinner';

type ModalChat = Pick<ChatSummary, 'id' | 'name' | 'summary' | 'messageCount' | 'lastModifiedAt'>;

interface ChatTitleSummaryModalProps {
  isOpen: boolean;
  chat: ModalChat | null;
  initialMode: 'view' | 'edit';
  /** Only changed fields; a cleared summary arrives as unset ['summary']. Rejects on failure. */
  onSave: (fields: { name?: string; summary?: string }, unset: 'summary'[]) => Promise<void>;
  onClose: () => void;
}

interface ChatEdit {
  fields: { name?: string; summary?: string };
  unset: 'summary'[];
}

const ignoreClose = () => {};

const CLOSE_BUTTON_CLASS =
  'flex h-11 w-11 shrink-0 items-center justify-center text-gray-600 transition-colors hover:text-gray-900 disabled:opacity-50';
const SECONDARY_BUTTON_CLASS =
  'h-11 flex-1 rounded-lg border border-gray-300 px-4 font-semibold text-gray-700 transition-colors hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50';
const PRIMARY_BUTTON_CLASS =
  'flex h-11 flex-1 items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 font-semibold text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-blue-300';
const COPY_BUTTON_CLASS =
  'h-8 shrink-0 rounded-md border border-gray-300 bg-white px-2.5 text-sm text-gray-700 transition-colors hover:bg-gray-50';
const FIELD_CLASS =
  'w-full rounded-lg border border-gray-300 px-3 text-base text-gray-900 focus:border-transparent focus:ring-2 focus:ring-blue-500 focus:outline-none';

/**
 * What a save sends, compared against the values editing started from rather
 * than the live chat: a summary the agent wrote meanwhile is only replaced if
 * the user changed the summary too. Both sides are trimmed, so whitespace
 * alone isn't a change.
 */
function diffChatEdit(
  seed: { name: string; summary: string },
  draft: { name: string; summary: string }
): ChatEdit {
  const fields: ChatEdit['fields'] = {};
  const unset: ChatEdit['unset'] = [];
  const name = draft.name.trim();
  const summary = draft.summary.trim();
  if (name !== seed.name.trim()) fields.name = name;
  if (summary !== seed.summary.trim()) {
    if (summary) fields.summary = summary;
    else unset.push('summary');
  }
  return { fields, unset };
}

/**
 * Read-first view of a chat's title and summary (selectable, copyable), with
 * an edit mode. Opened in edit mode (a click on the chat title), Cancel and a
 * successful save close it; opened in view mode, they go back to the view.
 */
export default function ChatTitleSummaryModal({
  isOpen,
  chat,
  initialMode,
  onSave,
  onClose,
}: ChatTitleSummaryModalProps) {
  // Unmounted while closed, so each open starts from a fresh state
  if (!isOpen || !chat) return null;
  return (
    <ChatTitleSummaryContent
      key={chat.id}
      chat={chat}
      initialMode={initialMode}
      onSave={onSave}
      onClose={onClose}
    />
  );
}

function ChatTitleSummaryContent({
  chat,
  initialMode,
  onSave,
  onClose,
}: Omit<ChatTitleSummaryModalProps, 'isOpen' | 'chat'> & { chat: ModalChat }) {
  const { showAlert, showConfirm } = useAlert();
  const { onCompositionEnd, isImeEnter } = useImeSafeEnter();
  const sheetRef = useRef<HTMLDivElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const titleInputId = useId();
  const summaryInputId = useId();

  const [mode, setMode] = useState(initialMode);
  const [seed, setSeed] = useState(() => ({ name: chat.name, summary: chat.summary ?? '' }));
  const [draft, setDraft] = useState(seed);
  const [isSaving, setIsSaving] = useState(false);

  const edit = diffChatEdit(seed, draft);
  const hasChanges = Object.keys(edit.fields).length > 0 || edit.unset.length > 0;
  const canSave = !isSaving && hasChanges && draft.name.trim() !== '';

  // No autoFocus (iOS pops the keyboard over the sheet): keyboard devices get
  // the caret in the title, touch devices tap where they want it. Switching
  // modes unmounts the control that had focus (Edit, Save, Cancel, the title
  // on Enter); focus then lands on Edit, or on the dialog itself, rather
  // than dropping out of the dialog.
  useEffect(() => {
    const input = titleInputRef.current;
    if (mode === 'edit' && input && !window.matchMedia?.('(pointer: coarse)').matches) {
      input.focus();
      input.select();
      return;
    }
    const dialog = sheetRef.current?.closest<HTMLElement>('[role="dialog"]');
    if (!dialog || dialog.contains(document.activeElement)) return;
    (mode === 'view' ? editButtonRef.current : dialog)?.focus({ preventScroll: true });
  }, [mode]);

  const startEditing = () => {
    const current = { name: chat.name, summary: chat.summary ?? '' };
    setSeed(current);
    setDraft(current);
    setMode('edit');
  };

  const leaveEditing = () => {
    if (initialMode === 'edit') onClose();
    else setMode('view');
  };

  const handleSave = async () => {
    if (!canSave) return;
    setIsSaving(true);
    try {
      await onSave(edit.fields, edit.unset);
    } catch (err) {
      setIsSaving(false);
      showAlert('Save failed', err instanceof Error ? err.message : String(err));
      return;
    }
    setIsSaving(false);
    leaveEditing();
  };

  const requestClose = async () => {
    if (mode === 'edit' && hasChanges) {
      const discard = await showConfirm(
        'Discard changes?',
        'Your edits to the title and summary will be lost.',
        'Discard'
      );
      if (!discard) return;
    }
    onClose();
  };

  const summary = chat.summary?.trim() ?? '';
  const messageCount = chat.messageCount ?? 0;

  return (
    // A save in flight can't be called back, so every close path waits for it
    <Modal
      isOpen
      onClose={isSaving ? ignoreClose : requestClose}
      size="lg"
      position="bottom"
      ariaLabel="Title and summary"
    >
      <div
        ref={sheetRef}
        className="flex max-h-[85dvh] flex-col rounded-t-2xl bg-white md:max-h-[700px] md:rounded-2xl"
      >
        <div className="flex items-center justify-between border-b border-gray-200 py-2 pr-2 pl-4">
          <h2 className="text-lg font-semibold text-gray-900">
            {mode === 'view' ? 'Title & summary' : 'Edit title & summary'}
          </h2>
          <button
            type="button"
            onClick={requestClose}
            disabled={isSaving}
            aria-label="Close"
            className={CLOSE_BUTTON_CLASS}
          >
            <span className="text-2xl leading-none">✕</span>
          </button>
        </div>

        {/* Keyed: a Cancel button must not turn into Close under the user's focus */}
        {mode === 'view' ? (
          <Fragment key="view">
            <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain p-4">
              <section className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <h3 className="flex-1 text-xs font-semibold tracking-wide text-gray-600 uppercase">
                    Title
                  </h3>
                  <CopyButton
                    getText={() => chat.name}
                    label="Copy"
                    title="Copy title"
                    className={COPY_BUTTON_CLASS}
                  />
                </div>
                <p className="text-lg font-semibold break-words text-gray-900 select-text">
                  {chat.name}
                </p>
              </section>

              <section className="space-y-1.5">
                <div className="flex min-h-8 items-center gap-2">
                  <h3 className="flex-1 text-xs font-semibold tracking-wide text-gray-600 uppercase">
                    Summary
                  </h3>
                  {summary && (
                    <CopyButton
                      getText={() => summary}
                      label="Copy"
                      title="Copy summary"
                      className={COPY_BUTTON_CLASS}
                    />
                  )}
                </div>
                {summary ? (
                  <p className="text-base break-words whitespace-pre-wrap text-gray-800 select-text">
                    {summary}
                  </p>
                ) : (
                  <p className="text-base text-gray-500 italic">No summary yet</p>
                )}
              </section>

              <p className="border-t border-gray-200 pt-3 text-xs text-gray-600">
                {messageCount} {messageCount === 1 ? 'message' : 'messages'} · last active{' '}
                {formatChatExactTime(chat.lastModifiedAt)}
              </p>
            </div>

            <div className="flex gap-3 border-t border-gray-200 p-4">
              <button type="button" onClick={onClose} className={SECONDARY_BUTTON_CLASS}>
                Close
              </button>
              <button
                ref={editButtonRef}
                type="button"
                onClick={startEditing}
                className={PRIMARY_BUTTON_CLASS}
              >
                Edit
              </button>
            </div>
          </Fragment>
        ) : (
          <Fragment key="edit">
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-4">
              <div className="space-y-1.5">
                <div className="flex items-baseline text-sm font-semibold text-gray-700">
                  <label htmlFor={titleInputId} className="flex-1">
                    Title
                  </label>
                  <span className="font-normal text-gray-600">
                    {draft.name.length} / {MAX_CHAT_TITLE_LENGTH}
                  </span>
                </div>
                <input
                  ref={titleInputRef}
                  id={titleInputId}
                  type="text"
                  value={draft.name}
                  maxLength={MAX_CHAT_TITLE_LENGTH}
                  aria-label="Chat title"
                  autoComplete="off"
                  readOnly={isSaving}
                  onChange={e => setDraft(current => ({ ...current, name: e.target.value }))}
                  onCompositionEnd={onCompositionEnd}
                  onKeyDown={e => {
                    if (e.key !== 'Enter' || isImeEnter(e)) return;
                    e.preventDefault();
                    handleSave();
                  }}
                  className={`${FIELD_CLASS} h-11`}
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor={summaryInputId}
                  className="block text-sm font-semibold text-gray-700"
                >
                  Summary <span className="font-normal text-gray-600">(optional)</span>
                </label>
                <textarea
                  id={summaryInputId}
                  value={draft.summary}
                  rows={6}
                  aria-label="Chat summary"
                  readOnly={isSaving}
                  onChange={e => setDraft(current => ({ ...current, summary: e.target.value }))}
                  onCompositionEnd={onCompositionEnd}
                  onKeyDown={e => {
                    if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || isImeEnter(e)) return;
                    e.preventDefault();
                    handleSave();
                  }}
                  className={`${FIELD_CLASS} resize-y py-2`}
                />
              </div>

              <p className="text-xs text-gray-600">
                The agent can overwrite both with the metadata tool.
              </p>
            </div>

            <div className="flex gap-3 border-t border-gray-200 p-4">
              <button
                type="button"
                onClick={leaveEditing}
                disabled={isSaving}
                className={SECONDARY_BUTTON_CLASS}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSave}
                disabled={!canSave}
                className={PRIMARY_BUTTON_CLASS}
              >
                {isSaving && <Spinner size={16} colorClass="border-white" />}
                Save
              </button>
            </div>
          </Fragment>
        )}
      </div>
    </Modal>
  );
}
