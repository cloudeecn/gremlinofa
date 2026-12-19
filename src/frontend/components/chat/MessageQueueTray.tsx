import { useState } from 'react';
import type {
  ChatQueuePauseReason,
  QueuedAttachmentSummary,
  QueuedMessageSummary,
  ResolvedMidLoopUserMessageMode,
} from '../../../shared/protocol/types';

export interface MessageQueueTrayProps {
  items: QueuedMessageSummary[];
  paused: boolean;
  pauseReason?: ChatQueuePauseReason;
  resolvedMidLoopMode: ResolvedMidLoopUserMessageMode;
  supportsAttachments: boolean;
  isRunning: boolean;
  resumeDisabled?: boolean;
  onUpdate: (itemId: string, content: string) => Promise<boolean>;
  onRemove: (itemId: string) => Promise<boolean>;
  onClear: () => Promise<boolean>;
  onResume: () => Promise<boolean>;
}

function formatPauseLabel(reason: ChatQueuePauseReason | undefined): string {
  switch (reason) {
    case 'error':
      return 'Paused (after error)';
    case 'soft_stopped':
      return 'Paused (after stop)';
    case 'aborted':
      return 'Paused (after abort)';
    case 'max_iterations':
      return 'Paused (iteration limit)';
    case undefined:
      return 'Paused';
  }
}

function formatAttachmentBadge(attachments: QueuedAttachmentSummary[]): {
  label: string;
  title: string;
} {
  const names = attachments.map(att => att.fileName || att.mimeType);
  if (attachments.length === 1 && attachments[0].fileName) {
    return { label: attachments[0].fileName, title: names[0] };
  }
  return {
    label: `${attachments.length} ${attachments.length === 1 ? 'file' : 'files'}`,
    title: names.join(', '),
  };
}

export default function MessageQueueTray({
  items,
  paused,
  pauseReason,
  resolvedMidLoopMode,
  supportsAttachments,
  isRunning,
  resumeDisabled = false,
  onUpdate,
  onRemove,
  onClear,
  onResume,
}: MessageQueueTrayProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [busy, setBusy] = useState(false);

  if (items.length === 0 && !paused) return null;

  const isMidLoopSupported = resolvedMidLoopMode !== 'not-supported';

  const startEditing = (queuedItem: QueuedMessageSummary) => {
    setCollapsed(false);
    setEditingItemId(queuedItem.id);
    setEditDraft(queuedItem.content);
  };

  const cancelEditing = () => {
    setEditingItemId(null);
    setEditDraft('');
  };

  const saveEditing = async (queuedItem: QueuedMessageSummary) => {
    const trimmed = editDraft.trim();
    const hasAttachments = (queuedItem.attachments?.length ?? 0) > 0;
    if (!trimmed && !hasAttachments) return;
    setBusy(true);
    try {
      await onUpdate(queuedItem.id, trimmed);
      setEditingItemId(null);
      setEditDraft('');
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async (itemId: string) => {
    setBusy(true);
    try {
      await onRemove(itemId);
      if (editingItemId === itemId) {
        setEditingItemId(null);
        setEditDraft('');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleClear = async () => {
    setBusy(true);
    try {
      await onClear();
      setEditingItemId(null);
      setEditDraft('');
    } finally {
      setBusy(false);
    }
  };

  const handleResume = async () => {
    setBusy(true);
    try {
      await onResume();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={`border-t px-4 py-2 ${
        paused ? 'border-amber-200 bg-amber-50/80' : 'border-gray-200 bg-gray-50'
      }`}
      aria-label="Queued messages"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setCollapsed(prev => !prev)}
            aria-expanded={!collapsed}
            className="flex items-center gap-1 text-xs font-semibold text-gray-800 hover:text-gray-950"
          >
            <span aria-hidden="true" className="text-[10px] text-gray-500">
              {collapsed ? '▶' : '▼'}
            </span>
            <span>Queued ({items.length})</span>
          </button>

          {paused ? (
            <span className="rounded-full border border-amber-300 bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-900">
              {formatPauseLabel(pauseReason)}
            </span>
          ) : isMidLoopSupported ? (
            <span
              className="rounded-full border border-blue-200 bg-blue-50 px-2 py-0.5 text-[11px] font-medium text-blue-700"
              title="Will be injected on the next tool turn, or sent after the reply finishes"
            >
              Next turn
            </span>
          ) : (
            <span
              className="rounded-full border border-gray-200 bg-white px-2 py-0.5 text-[11px] font-medium text-gray-600"
              title="Will be sent automatically after the current reply finishes"
            >
              After reply
            </span>
          )}
        </div>

        {!isRunning && (paused || items.length > 0) && (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleResume()}
              disabled={busy || items.length === 0 || resumeDisabled}
              className="rounded-md bg-blue-600 px-2.5 py-1 text-xs font-medium text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-gray-300"
            >
              Send all
            </button>
            <button
              type="button"
              onClick={() => void handleClear()}
              disabled={busy}
              className="rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-700 transition-colors hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Clear
            </button>
          </div>
        )}
      </div>

      {/* Queued items */}
      {!collapsed && items.length > 0 && (
        <ul className="mt-1.5 max-h-40 space-y-1 overflow-y-auto">
          {items.map(queuedItem => {
            const isEditing = editingItemId === queuedItem.id;
            const attachments = queuedItem.attachments ?? [];
            const hasAttachments = attachments.length > 0;
            const attachmentBadge = hasAttachments ? formatAttachmentBadge(attachments) : null;
            const defersForAttachments =
              !paused && isMidLoopSupported && !supportsAttachments && hasAttachments;

            if (isEditing) {
              const canSave = editDraft.trim() !== '' || hasAttachments;
              return (
                <li
                  key={queuedItem.id}
                  className="rounded-md border border-blue-200 bg-white p-2 shadow-2xs"
                >
                  <textarea
                    rows={2}
                    value={editDraft}
                    onChange={e => setEditDraft(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        cancelEditing();
                      } else if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        if (canSave && !busy) {
                          void saveEditing(queuedItem);
                        }
                      }
                    }}
                    aria-label="Edit queued message text"
                    className="w-full resize-none rounded border border-gray-300 px-2 py-1 text-sm text-gray-900 focus:border-blue-500 focus:ring-1 focus:ring-blue-500 focus:outline-none"
                  />
                  <div className="mt-1.5 flex items-center justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={cancelEditing}
                      disabled={busy}
                      className="rounded px-2 py-0.5 text-xs font-medium text-gray-600 hover:bg-gray-100"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={() => void saveEditing(queuedItem)}
                      disabled={busy || !canSave}
                      className="rounded bg-blue-600 px-2.5 py-0.5 text-xs font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-gray-300"
                    >
                      Save
                    </button>
                  </div>
                </li>
              );
            }

            return (
              <li
                key={queuedItem.id}
                className="flex items-start justify-between gap-2 rounded-md border border-gray-200/80 bg-white px-2.5 py-1.5 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`min-w-0 truncate text-sm ${
                        queuedItem.content.trim() ? 'text-gray-800' : 'text-gray-400 italic'
                      }`}
                    >
                      {queuedItem.content.trim() || '(Attachments only)'}
                    </span>
                    {attachmentBadge && (
                      <span
                        className="inline-flex max-w-36 shrink-0 items-center gap-0.5 truncate rounded bg-gray-100 px-1.5 py-0.5 text-[11px] text-gray-600"
                        title={attachmentBadge.title}
                      >
                        <span aria-hidden="true">📎</span>
                        <span className="truncate">{attachmentBadge.label}</span>
                      </span>
                    )}
                  </div>
                  {defersForAttachments && (
                    <div className="mt-0.5 text-[11px] text-amber-700">Will send after reply</div>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => startEditing(queuedItem)}
                    disabled={busy}
                    aria-label="Edit queued message"
                    title="Edit queued message"
                    className="rounded px-1.5 py-0.5 text-xs font-medium text-gray-600 transition-colors hover:bg-gray-100 hover:text-gray-900 disabled:opacity-50"
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleRemove(queuedItem.id)}
                    disabled={busy}
                    aria-label="Remove queued message"
                    title="Remove from queue"
                    className="flex h-6 w-6 items-center justify-center rounded text-sm text-gray-500 transition-colors hover:bg-red-50 hover:text-red-600 disabled:opacity-50"
                  >
                    ×
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
