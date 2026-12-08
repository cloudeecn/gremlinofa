import { useEffect, useMemo, useState } from 'react';
import {
  attachmentByteSize,
  attachmentCategoryIcon,
  defaultAttachmentFilename,
  decodeAttachmentText,
  formatAttachmentSize,
} from '../../../shared/protocol/attachments';
import { base64ToArrayBuffer } from '../../../shared/protocol/binaryEncoding';
import type { MessageAttachment } from '../../../shared/protocol/types';
import CopyButton from './CopyButton';
import Modal from './Modal';

interface AttachmentPreviewModalProps {
  attachment: MessageAttachment;
  onClose: () => void;
}

const ACTION_BUTTON_CLASS =
  'inline-flex items-center gap-1.5 rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50';
const PRIMARY_ACTION_CLASS =
  'inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-blue-700';

/**
 * Modal for inspecting and downloading non-image (or browser-unpreviewable)
 * attachments. Builds an ephemeral Blob URL on mount and revokes it on unmount
 * so multi-megabyte payloads never linger as `data:` URLs in the DOM.
 */
export default function AttachmentPreviewModal({
  attachment,
  onClose,
}: AttachmentPreviewModalProps) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);

  const filename = defaultAttachmentFilename(attachment);
  const categoryIcon = attachmentCategoryIcon(attachment);
  const sizeLabel = formatAttachmentSize(attachmentByteSize(attachment));
  const baseMimeType = attachment.mimeType.split(';')[0].trim().toLowerCase();
  const isPdf = attachment.type === 'document' && baseMimeType === 'application/pdf';
  // Keep the attachment's MIME type on the same-origin Blob only when inline
  // media playback or the PDF viewer needs it; active web types (HTML, SVG,
  // XML) use application/octet-stream so opening the download URL in a new tab
  // cannot execute scripts on GremlinOFA's origin.
  const blobMimeType = isPdf
    ? 'application/pdf'
    : (attachment.type === 'audio' && baseMimeType.startsWith('audio/')) ||
        (attachment.type === 'video' && baseMimeType.startsWith('video/'))
      ? attachment.mimeType
      : 'application/octet-stream';

  const decodedText = useMemo(
    () => (attachment.type === 'text' ? decodeAttachmentText(attachment) : ''),
    [attachment]
  );

  useEffect(() => {
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = '';
    };
  }, []);

  useEffect(() => {
    if (typeof URL.createObjectURL !== 'function') return;
    const blob = new Blob([base64ToArrayBuffer(attachment.data)], {
      type: blobMimeType,
    });
    const objectUrl = URL.createObjectURL(blob);
    const assignUrl = () => setBlobUrl(objectUrl);
    assignUrl();
    return () => {
      URL.revokeObjectURL(objectUrl);
    };
  }, [attachment.data, blobMimeType]);

  return (
    <Modal isOpen onClose={onClose} size="2xl" ariaLabel={filename}>
      <div className="flex max-h-[85dvh] flex-col overflow-hidden rounded-xl bg-white shadow-xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-gray-200 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="shrink-0 text-xl leading-none" aria-hidden="true">
              {categoryIcon}
            </span>
            <div className="min-w-0">
              <h2 className="truncate text-base font-semibold text-gray-900">{filename}</h2>
              <p className="truncate text-xs text-gray-500">
                {attachment.mimeType} · {sizeLabel}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-700"
            title="Close (Escape)"
            aria-label="Close"
          >
            ✕
          </button>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {attachment.type === 'text' ? (
            <pre className="max-h-[60dvh] overflow-auto rounded-lg border border-gray-200 bg-gray-50 p-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-gray-800">
              {decodedText}
            </pre>
          ) : attachment.type === 'audio' ? (
            <div className="py-4">
              {blobUrl && <audio controls src={blobUrl} className="w-full" />}
            </div>
          ) : attachment.type === 'video' ? (
            <div className="flex justify-center">
              {blobUrl && (
                <video controls src={blobUrl} className="max-h-[65dvh] w-full rounded bg-black" />
              )}
            </div>
          ) : (
            <div className="flex flex-col items-center gap-2 py-6 text-center">
              <span className="text-4xl leading-none" aria-hidden="true">
                {categoryIcon}
              </span>
              <div className="max-w-full truncate text-sm font-medium text-gray-900">
                {filename}
              </div>
              <div className="text-xs text-gray-500">
                {attachment.mimeType} · {sizeLabel}
              </div>
              {!isPdf && (
                <p className="mt-1 text-xs text-gray-500">
                  Preview is not available for this file type.
                </p>
              )}
            </div>
          )}
        </div>

        {/* Footer actions */}
        <div className="flex items-center justify-end gap-2 border-t border-gray-200 bg-gray-50 px-4 py-3">
          {attachment.type === 'text' && (
            <CopyButton
              getText={() => decodedText}
              label="Copy"
              title="Copy text"
              className={ACTION_BUTTON_CLASS}
            />
          )}
          {isPdf && blobUrl && (
            <a
              href={blobUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={ACTION_BUTTON_CLASS}
            >
              Open in new tab
            </a>
          )}
          {blobUrl && (
            <a
              href={blobUrl}
              download={filename}
              rel="noopener noreferrer"
              className={PRIMARY_ACTION_CLASS}
            >
              Download
            </a>
          )}
        </div>
      </div>
    </Modal>
  );
}
