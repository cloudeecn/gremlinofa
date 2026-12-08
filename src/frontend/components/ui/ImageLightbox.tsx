import { useEffect, useMemo, useRef, useState } from 'react';
import { extensionForMimeType } from '../../../shared/protocol/attachments';
import { base64ToArrayBuffer } from '../../../shared/protocol/binaryEncoding';
import { useOverlay } from '../../hooks/useOverlay';

interface ImageLightboxProps {
  /** Image source URL (data: URL or regular URL) */
  src: string;
  /** Alt text for the image */
  alt?: string;
  /** Optional filename used for download and subtle title label */
  filename?: string;
  /** Callback when lightbox is closed */
  onClose: () => void;
}

interface DataUrlHeader {
  mimeType: string;
  payloadStart: number;
}

/**
 * Parse only the short `data:<mime>;base64,` prefix so rendering does not
 * regex-copy a multi-MB base64 payload just to derive the MIME type.
 */
function parseBase64DataUrlHeader(url: string): DataUrlHeader | null {
  if (!url.startsWith('data:')) return null;
  const commaIndex = url.indexOf(',');
  if (commaIndex < 0) return null;
  const header = url.slice('data:'.length, commaIndex);
  const base64SuffixMatch = /^(.*);base64$/i.exec(header);
  if (!base64SuffixMatch) return null;
  const meta = base64SuffixMatch[1];
  const match = /^([^;,]+)(?:;[^;,]+)*$/.exec(meta);
  if (!match) return null;
  return { mimeType: match[1], payloadStart: commaIndex + 1 };
}

/**
 * Full-screen lightbox for viewing images.
 * Supports keyboard (Escape to close) and click-outside-to-close.
 */
export default function ImageLightbox({
  src,
  alt = 'Image preview',
  filename,
  onClose,
}: ImageLightboxProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [downloadBlobUrl, setDownloadBlobUrl] = useState<string | null>(null);

  useOverlay({
    active: true,
    onEscape: onClose,
    containerRef: rootRef,
    trapFocus: true,
    restoreFocus: true,
  });

  // Prevent body scroll while lightbox is open
  useEffect(() => {
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = '';
    };
  }, []);

  const dataUrlHeader = useMemo(() => parseBase64DataUrlHeader(src), [src]);

  // Build an ephemeral octet-stream Blob URL for data: URLs so large image
  // downloads bypass browser data-URI navigation caps without exposing an
  // active same-origin Blob if a non-raster data: URL is ever passed.
  useEffect(() => {
    if (!dataUrlHeader || typeof URL.createObjectURL !== 'function') {
      const clearUrl = () => setDownloadBlobUrl(null);
      clearUrl();
      return;
    }
    const base64Payload = src.slice(dataUrlHeader.payloadStart);
    const blob = new Blob([base64ToArrayBuffer(base64Payload)], {
      type: 'application/octet-stream',
    });
    const objectUrl = URL.createObjectURL(blob);
    const assignUrl = () => setDownloadBlobUrl(objectUrl);
    assignUrl();
    return () => {
      URL.revokeObjectURL(objectUrl);
    };
  }, [src, dataUrlHeader]);

  const downloadFilename =
    filename?.trim() ||
    (dataUrlHeader ? `image.${extensionForMimeType(dataUrlHeader.mimeType)}` : 'image');
  const downloadHref = downloadBlobUrl ?? src;

  // Handle backdrop click (close if clicking outside image)
  const handleBackdropClick = (e: React.MouseEvent) => {
    if (e.target === e.currentTarget) {
      onClose();
    }
  };

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={alt}
      className="animate-fade-in fixed inset-0 z-50 flex items-center justify-center bg-black/90 outline-none"
      onClick={handleBackdropClick}
    >
      {filename && (
        <div className="absolute top-4 left-4 z-10 max-w-[60vw] truncate rounded-full bg-black/50 px-3 py-1.5 text-sm text-white/90">
          {filename}
        </div>
      )}

      {/* Top-right controls */}
      <div className="absolute top-4 right-4 z-10 flex items-center gap-2">
        <a
          href={downloadHref}
          download={downloadFilename}
          rel="noopener noreferrer"
          className="flex h-10 items-center justify-center gap-1.5 rounded-full bg-white/10 px-3.5 text-sm font-medium text-white transition-colors hover:bg-white/20"
          title={`Download ${downloadFilename}`}
          aria-label="Download"
        >
          <span aria-hidden="true">⬇</span>
          <span>Download</span>
        </a>
        <button
          onClick={onClose}
          className="flex h-10 w-10 items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20"
          title="Close (Escape)"
          aria-label="Close"
        >
          <span className="text-2xl">✕</span>
        </button>
      </div>

      {/* Image container with max dimensions */}
      <div className="animate-scale-in max-h-[90dvh] max-w-[90vw]">
        <img
          src={src}
          alt={alt}
          className="max-h-[90dvh] max-w-[90vw] rounded-lg object-contain shadow-2xl"
        />
      </div>
    </div>
  );
}
