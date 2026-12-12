import { useEffect, useImperativeHandle, useRef, useState } from 'react';
import { ATTACHMENT_ACCEPT_ATTRIBUTE, MAX_ATTACHMENTS } from '../../../shared/protocol/attachments';
import { useAutoGrowTextarea } from '../../hooks/useAutoGrowTextarea';
import { useImeSafeEnter } from '../../hooks/useImeSafeEnter';
import { useIsTouchDevice } from '../../hooks/useIsTouchDevice';
import { useStableCallback } from '../../hooks/useStableCallback';
import { clipboardAttachmentFiles, pickAttachmentFiles } from '../../lib/attachmentFiles';
import AttachmentTile from '../AttachmentTile';
import Spinner from '../ui/Spinner';
import type { ChatInputProps } from './types';

// Keeps a click on Send/Stop from moving focus out of the textarea, so the
// cursor (and a phone's keyboard) stays put across a send.
const keepTextareaFocus = (e: React.MouseEvent) => e.preventDefault();

export default function ChatInput({
  ref,
  value,
  onChange,
  onSend,
  sendDisabled,
  attachments,
  onFilesAdded,
  onRemoveAttachment,
  maxAttachments = MAX_ATTACHMENTS,
  isProcessing = false,
  showSendSpinner = false,
  hasPendingToolCalls = false,
  hasCarriedFiles = false,
  softStopRequested = false,
  onRequestSoftStop,
  onQueue,
  queueDisabled = false,
  queueModeHint,
}: ChatInputProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const isTouchDevice = useIsTouchDevice();
  const { onCompositionEnd, isImeEnter } = useImeSafeEnter();
  const [validationError, setValidationError] = useState<string>('');

  // The max-h classes cap the growth (taller on desktop)
  useAutoGrowTextarea(textareaRef, value);

  // The textarea stays enabled through a reply, so focus normally never
  // leaves it. If it did (the Send button swapped for Stop under the pointer),
  // bring it back when sending unblocks — on keyboard devices only, since
  // focusing on a phone would pop the keyboard.
  const wasSendDisabledRef = useRef(sendDisabled);
  useEffect(() => {
    const unblocked = wasSendDisabledRef.current && !sendDisabled;
    wasSendDisabledRef.current = sendDisabled;
    if (unblocked && !isTouchDevice && document.activeElement === document.body) {
      textareaRef.current?.focus();
    }
  }, [sendDisabled, isTouchDevice]);

  // One rule for Enter and the Send/Queue button
  const canQueue =
    (value.trim() !== '' || attachments.length > 0) && !queueDisabled && !isProcessing;

  const canSend =
    (value.trim() !== '' || attachments.length > 0 || hasPendingToolCalls || hasCarriedFiles) &&
    !sendDisabled &&
    !isProcessing &&
    !showSendSpinner;

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeEnter(e)) return;

    // Touch devices (phone/tablet without keyboard): Enter inserts newline, button to send/queue
    // Keyboard devices (desktop, iPad + Magic Keyboard): Enter submits, Shift+Enter for newline
    if (e.key === 'Enter' && !e.shiftKey && !isTouchDevice) {
      e.preventDefault();
      if (onQueue) {
        if (canQueue) {
          onQueue();
        }
      } else if (canSend) {
        onSend();
      }
    }
  };

  const addFiles = useStableCallback((files: File[]) => {
    const { files: accepted, error } = pickAttachmentFiles(
      files,
      attachments.length,
      maxAttachments
    );
    setValidationError(error ?? '');
    if (accepted.length > 0) onFilesAdded(accepted);
  });

  useImperativeHandle(ref, () => ({ addFiles }), [addFiles]);

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const pastedFiles = clipboardAttachmentFiles(e.clipboardData);
    if (pastedFiles.length === 0) return;
    // Rich copies (a web page) carry text alongside the file: let the text paste too
    if (!e.clipboardData.getData('text/plain')) e.preventDefault();
    addFiles(pastedFiles);
  };

  const handleAttachClick = () => {
    if (attachments.length >= maxAttachments) {
      setValidationError(`Maximum ${maxAttachments} attachments allowed`);
      return;
    }
    fileInputRef.current?.click();
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;
    addFiles(files);
    // Reset input so same file can be selected again
    e.target.value = '';
  };

  const handleRemoveAttachment = useStableCallback((id: string) => {
    onRemoveAttachment(id);
    setValidationError('');
  });

  // Clear validation error after 5 seconds
  useEffect(() => {
    if (validationError) {
      const timer = setTimeout(() => setValidationError(''), 5000);
      return () => clearTimeout(timer);
    }
  }, [validationError]);

  return (
    <div className="flex w-full flex-col">
      <div className="border-t border-gray-200 bg-white p-4">
        {/* Staged attachment previews */}
        {(attachments.length > 0 || isProcessing) && (
          <div className="mb-3 flex flex-wrap gap-2">
            {attachments.map(attachment => (
              <AttachmentTile
                key={attachment.id}
                attachment={attachment}
                variant="composer"
                onRemove={handleRemoveAttachment}
              />
            ))}
            {/* Processing indicator */}
            {isProcessing && (
              <div className="flex h-20 w-20 items-center justify-center rounded-lg border border-gray-300 bg-gray-100">
                <div className="text-xs text-gray-500">
                  <span className="bouncing-dot">.</span>
                  <span className="bouncing-dot">.</span>
                  <span className="bouncing-dot">.</span>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Validation Error */}
        {validationError && (
          <div className="mb-2 rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-600">
            {validationError}
          </div>
        )}

        {/* Input Area */}
        <div className="relative flex items-end gap-2">
          {/* Hidden File Input */}
          <input
            ref={fileInputRef}
            type="file"
            accept={ATTACHMENT_ACCEPT_ATTRIBUTE}
            multiple
            onChange={handleFileSelect}
            className="hidden"
          />

          {/* Attach Button */}
          <button
            onClick={handleAttachClick}
            disabled={attachments.length >= maxAttachments || isProcessing}
            className="flex h-12 w-12 flex-shrink-0 items-center justify-center rounded-full text-gray-500 transition-colors hover:bg-gray-100 disabled:cursor-not-allowed disabled:text-gray-300 disabled:hover:bg-transparent"
            title={
              attachments.length >= maxAttachments
                ? `Maximum ${maxAttachments} files`
                : 'Attach files'
            }
            aria-label="Attach files"
          >
            <span className="text-2xl">📎</span>
          </button>

          {/* Textarea */}
          <textarea
            ref={textareaRef}
            onCompositionEnd={onCompositionEnd}
            value={value}
            onChange={e => onChange(e.target.value)}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder={
              onQueue
                ? queueModeHint === 'paused'
                  ? 'Add a message to the paused queue...'
                  : 'Queue a follow-up message...'
                : 'Type your message...'
            }
            aria-label="Message"
            rows={1}
            className={`max-h-[120px] min-h-12 flex-1 resize-none overflow-y-auto rounded-3xl border border-gray-300 px-4 py-3 text-base focus:border-transparent focus:ring-2 focus:ring-blue-500 focus:outline-none md:max-h-[40dvh] ${
              onRequestSoftStop && onQueue ? 'pr-22' : 'pr-12'
            }`}
          />

          {/* Queue / Send / Stop Buttons */}
          <div className="absolute right-2 bottom-2 flex items-center gap-1.5">
            {onQueue && (
              <button
                onClick={onQueue}
                onMouseDown={keepTextareaFocus}
                disabled={!canQueue}
                className="flex h-8 w-8 items-center justify-center rounded-full bg-indigo-600 text-white transition-colors hover:bg-indigo-700 disabled:cursor-not-allowed disabled:bg-gray-300"
                title={
                  queueModeHint === 'next-turn'
                    ? isTouchDevice
                      ? 'Queue for next turn'
                      : 'Queue for next turn (Enter)'
                    : queueModeHint === 'after-reply'
                      ? isTouchDevice
                        ? 'Queue for after reply'
                        : 'Queue for after reply (Enter)'
                      : queueModeHint === 'paused'
                        ? isTouchDevice
                          ? 'Add to paused queue'
                          : 'Add to paused queue (Enter)'
                        : isTouchDevice
                          ? 'Queue message'
                          : 'Queue message (Enter)'
                }
                aria-label="Queue message"
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M2.5 4.5h6" />
                  <path d="M2.5 8h4.5" />
                  <path d="M2.5 11.5h6" />
                  <path d="M11.5 11.5v-7" />
                  <path d="M9.25 6.75L11.5 4.5l2.25 2.25" />
                </svg>
              </button>
            )}

            {onRequestSoftStop ? (
              <button
                onClick={onRequestSoftStop}
                onMouseDown={keepTextareaFocus}
                disabled={softStopRequested}
                className={`relative flex h-8 w-8 items-center justify-center rounded-full transition-colors ${
                  softStopRequested
                    ? 'bg-gray-300 text-white'
                    : 'bg-red-600 text-white hover:bg-red-700'
                }`}
                title={softStopRequested ? 'Stopping...' : 'Stop after current step'}
                aria-label={softStopRequested ? 'Stopping' : 'Stop after current step'}
              >
                {softStopRequested ? (
                  <Spinner size={16} colorClass="border-white" />
                ) : (
                  <>
                    <Spinner size={30} colorClass="border-red-300" className="absolute" />
                    <span className="text-[10px]">&#x25A0;</span>
                  </>
                )}
              </button>
            ) : !onQueue ? (
              <button
                onClick={onSend}
                onMouseDown={keepTextareaFocus}
                disabled={!canSend}
                className="flex h-8 w-8 items-center justify-center rounded-full bg-blue-600 text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-gray-300"
                title={
                  hasPendingToolCalls
                    ? 'Resolve pending tool calls'
                    : isTouchDevice
                      ? 'Send message'
                      : 'Send message (Enter)'
                }
                aria-label={hasPendingToolCalls ? 'Resolve pending tool calls' : 'Send message'}
              >
                {showSendSpinner ? (
                  <Spinner size={16} colorClass="border-white" />
                ) : (
                  <span className="text-lg">➤</span>
                )}
              </button>
            ) : null}
          </div>
        </div>
      </div>
      {/* Safe Area Bottom Spacer — always rendered. On iOS,
        env(safe-area-inset-bottom) resolves to 0 while the keyboard is up,
        so this is visually equivalent to the previous conditional render
        without remounting a DOM node on every keyboard transition. */}
      <div className="safe-area-inset-bottom bg-white" />
    </div>
  );
}
