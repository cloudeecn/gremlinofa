import { memo, useState } from 'react';
import {
  attachmentByteSize,
  attachmentCategoryIcon,
  attachmentDisplayExtension,
  defaultAttachmentFilename,
  formatAttachmentSize,
  isBrowserPreviewableImage,
} from '../../shared/protocol/attachments';
import type { MessageAttachment } from '../../shared/protocol/types';

type AttachmentTileVariant = 'composer' | 'bubble' | 'manager';

interface AttachmentTileProps {
  attachment: Pick<MessageAttachment, 'id' | 'type' | 'mimeType' | 'data' | 'filename' | 'size'>;
  variant: AttachmentTileVariant;
  onRemove?: (id: string) => void;
  onClick?: () => void;
}

/**
 * Memoized attachment preview shared across composer strips, sent message
 * bubbles, and the Attachment Manager grid. Previewable raster images render an
 * `<img>` that falls back to the file card if decoding fails (e.g. unsupported
 * codec on the current browser); all other types render a compact file card.
 */
const AttachmentTile = memo(function AttachmentTile({
  attachment,
  variant,
  onRemove,
  onClick,
}: AttachmentTileProps) {
  const [failedAttachmentId, setFailedAttachmentId] = useState<string | null>(null);

  const isPreviewable = isBrowserPreviewableImage(attachment);
  const showImage = isPreviewable && failedAttachmentId !== attachment.id;
  const displayName = defaultAttachmentFilename(attachment);
  const extBadge = attachmentDisplayExtension(attachment);
  const categoryIcon = attachmentCategoryIcon(attachment);
  const sizeLabel = formatAttachmentSize(attachmentByteSize(attachment));
  const imageSrc = showImage ? `data:${attachment.mimeType};base64,${attachment.data}` : undefined;
  const imageAlt =
    attachment.filename || (variant === 'composer' ? 'Attachment preview' : 'Attachment');

  if (variant === 'composer') {
    const removeButton = onRemove ? (
      <button
        type="button"
        onClick={() => onRemove(attachment.id)}
        className="absolute top-1 right-1 flex h-5 w-5 items-center justify-center rounded-full bg-red-500 text-xs text-white hover:bg-red-600"
        title="Remove attachment"
        aria-label="Remove attachment"
      >
        ✕
      </button>
    ) : null;

    if (showImage) {
      return (
        <div
          className="relative h-20 w-20 shrink-0 overflow-hidden rounded-lg border border-gray-300 bg-gray-50"
          title={attachment.filename}
        >
          <img
            src={imageSrc}
            alt={imageAlt}
            onError={() => setFailedAttachmentId(attachment.id)}
            className="h-full w-full object-cover"
          />
          {removeButton}
        </div>
      );
    }

    return (
      <div
        className="relative flex h-20 w-40 shrink-0 flex-col justify-between rounded-lg border border-gray-300 bg-gray-50 p-2 pr-7 text-left"
        title={displayName}
      >
        <div className="flex items-center gap-1.5">
          <span className="text-base leading-none" aria-hidden="true">
            {categoryIcon}
          </span>
          <span className="rounded bg-gray-200 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-gray-700">
            {extBadge}
          </span>
        </div>
        <div className="min-w-0">
          <div className="truncate text-xs font-medium text-gray-800">{displayName}</div>
          <div className="text-[11px] text-gray-500">{sizeLabel}</div>
        </div>
        {removeButton}
      </div>
    );
  }

  if (variant === 'manager') {
    if (showImage) {
      return (
        <img
          src={imageSrc}
          alt={imageAlt}
          onError={() => setFailedAttachmentId(attachment.id)}
          className="h-full w-full object-cover"
          loading="lazy"
        />
      );
    }

    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-1 bg-gray-100 p-2 pt-5 text-center">
        <span className="text-xl leading-none" aria-hidden="true">
          {categoryIcon}
        </span>
        <span className="rounded bg-gray-200 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-gray-700">
          {extBadge}
        </span>
        <span className="w-full truncate text-[10px] text-gray-700">{displayName}</span>
      </div>
    );
  }

  // `bubble` variant: rendered inside blue UserMessageBubble.
  if (showImage) {
    const content = (
      <img
        src={imageSrc}
        alt={imageAlt}
        onError={() => setFailedAttachmentId(attachment.id)}
        className="h-24 w-full object-cover"
      />
    );

    return onClick ? (
      <button
        type="button"
        onClick={onClick}
        title={attachment.filename}
        className="cursor-pointer overflow-hidden rounded transition-opacity hover:opacity-80"
      >
        {content}
      </button>
    ) : (
      <div className="overflow-hidden rounded">{content}</div>
    );
  }

  // Fallback for an image tile inside the 3-column grid whose browser decode failed.
  if (isPreviewable) {
    const fallbackCard = (
      <div className="flex h-24 w-full flex-col items-center justify-center gap-1 rounded border border-white/20 bg-white/15 p-2 text-center text-white">
        <span className="text-lg leading-none" aria-hidden="true">
          {categoryIcon}
        </span>
        <span className="rounded bg-white/20 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-white">
          {extBadge}
        </span>
        <span className="w-full truncate text-[11px] text-white">{displayName}</span>
      </div>
    );

    return onClick ? (
      <button
        type="button"
        onClick={onClick}
        title={displayName}
        className="cursor-pointer rounded transition-colors hover:opacity-90"
      >
        {fallbackCard}
      </button>
    ) : (
      fallbackCard
    );
  }

  const chipBody = (
    <>
      <span className="shrink-0 text-lg leading-none" aria-hidden="true">
        {categoryIcon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-xs font-medium text-white">{displayName}</div>
        <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-blue-100">
          <span className="rounded bg-white/20 px-1 py-0.5 font-semibold tracking-wide text-white">
            {extBadge}
          </span>
          <span>{sizeLabel}</span>
        </div>
      </div>
    </>
  );

  const chipClass =
    'flex max-w-[220px] items-center gap-2 rounded-lg border border-white/20 bg-white/15 px-2.5 py-2 text-left text-white';

  return onClick ? (
    <button
      type="button"
      onClick={onClick}
      title={displayName}
      className={`${chipClass} cursor-pointer transition-colors hover:bg-white/25`}
    >
      {chipBody}
    </button>
  ) : (
    <div title={displayName} className={chipClass}>
      {chipBody}
    </div>
  );
});

export default AttachmentTile;
