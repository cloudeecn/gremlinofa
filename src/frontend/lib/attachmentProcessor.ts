import {
  MAX_ATTACHMENTS,
  MAX_FILE_ATTACHMENT_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
  attachmentByteSize,
  formatAttachmentSize,
  isCompressibleImageMime,
  resolveAttachmentFile,
  type CompressibleImageMimeType,
} from '../../shared/protocol/attachments';
import { generateUniqueId } from '../../shared/protocol/idGenerator';
import type { MessageAttachment } from '../../shared/protocol/types';

const MAX_IMAGE_DIMENSION = 1920;
const MAX_FILE_SIZE_AFTER_COMPRESSION = 1024 * 1024; // 1MB
const COMPRESSION_THRESHOLD = 500 * 1024; // 500KB
const JPEG_QUALITY = 0.85;

interface ProcessAttachmentResult {
  attachment: MessageAttachment | null;
  error?: string;
}

interface ProcessAttachmentsOptions {
  maxAttachments?: number;
  existingBytes?: number;
}

async function fileToBase64(file: File): Promise<string> {
  if (file.size === 0) return '';

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      const commaIndex = dataUrl.indexOf(',');
      resolve(commaIndex >= 0 ? dataUrl.slice(commaIndex + 1) : '');
    };
    reader.onerror = () => {
      reject(new Error('Failed to read file'));
    };
    reader.readAsDataURL(file);
  });
}

async function loadImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);

    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };

    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Failed to load image'));
    };

    img.src = url;
  });
}

function resizeImage(img: HTMLImageElement): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  let { width, height } = img;

  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    if (width > height) {
      height = (height / width) * MAX_IMAGE_DIMENSION;
      width = MAX_IMAGE_DIMENSION;
    } else {
      width = (width / height) * MAX_IMAGE_DIMENSION;
      height = MAX_IMAGE_DIMENSION;
    }
  }

  canvas.width = width;
  canvas.height = height;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Failed to get canvas context');
  }

  ctx.drawImage(img, 0, 0, width, height);
  return canvas;
}

interface EncodedImage {
  mimeType: CompressibleImageMimeType;
  base64: string;
  /** Decoded size in bytes (approximate: ignores base64 padding) */
  size: number;
}

/** "data:image/png;base64,..." -> "image/png"; "" for an empty canvas ("data:,") */
function dataUrlMimeType(dataUrl: string): string {
  const header = dataUrl.slice('data:'.length, dataUrl.indexOf(','));
  return header.split(';')[0];
}

/**
 * Encode the canvas, labeling the bytes with the type the browser actually produced.
 * `toDataURL` silently falls back to PNG for formats it can't encode (GIF in every
 * browser, WebP on older Safari), so the requested type can't be trusted.
 */
function encodeCanvas(canvas: HTMLCanvasElement, mimeType: string, quality?: number): EncodedImage {
  let dataUrl = canvas.toDataURL(mimeType, quality);
  let producedType = dataUrlMimeType(dataUrl);
  if (!isCompressibleImageMime(producedType)) {
    console.debug(
      '[attachmentProcessor] Canvas produced %o for %s, re-encoding as PNG',
      producedType,
      mimeType
    );
    dataUrl = canvas.toDataURL('image/png');
    producedType = dataUrlMimeType(dataUrl);
    if (!isCompressibleImageMime(producedType)) {
      throw new Error('Failed to encode image');
    }
  }
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  return { mimeType: producedType, base64, size: Math.ceil((base64.length * 3) / 4) };
}

const toKb = (bytes: number) => (bytes / 1024).toFixed(1);

async function processCompressibleImage(
  file: File,
  mimeType: CompressibleImageMimeType
): Promise<ProcessAttachmentResult> {
  // Keep files under 500KB untouched to preserve GIF animation and original bytes.
  if (file.size < COMPRESSION_THRESHOLD) {
    console.debug(
      '[attachmentProcessor] Using original file (%s, %sKB) - no processing needed',
      mimeType,
      toKb(file.size)
    );

    return {
      attachment: {
        id: generateUniqueId('att'),
        type: 'image',
        mimeType,
        data: await fileToBase64(file),
        filename: file.name,
        size: file.size,
      },
    };
  }

  const img = await loadImage(file);
  const canvas = resizeImage(img);

  const reencoded = encodeCanvas(canvas, mimeType);
  console.debug(
    '[attachmentProcessor] Re-encoded %s as %s, size: %sKB',
    mimeType,
    reencoded.mimeType,
    toKb(reencoded.size)
  );

  let encoded = reencoded;
  if (reencoded.size > COMPRESSION_THRESHOLD) {
    const jpeg = encodeCanvas(canvas, 'image/jpeg', JPEG_QUALITY);
    console.debug('[attachmentProcessor] JPEG compressed size: %sKB', toKb(jpeg.size));
    if (jpeg.size < reencoded.size) encoded = jpeg;
  }

  console.debug(
    '[attachmentProcessor] Using %s, final size: %sKB',
    encoded.mimeType,
    toKb(encoded.size)
  );

  if (encoded.size > MAX_FILE_SIZE_AFTER_COMPRESSION) {
    return {
      attachment: null,
      error: `Image too large after compression (${toKb(encoded.size)}KB). Maximum size is 1MB.`,
    };
  }

  return {
    attachment: {
      id: generateUniqueId('att'),
      type: 'image',
      mimeType: encoded.mimeType,
      data: encoded.base64,
      filename: file.name,
      size: encoded.size,
    },
  };
}

/**
 * Process a single file into a MessageAttachment:
 * - Compressible raster images (jpeg/png/gif/webp): < 500KB kept raw, larger
 *   resized to <= 1920px and capped at 1MB.
 * - All other supported files (PDF, Office docs, text/code, audio, video,
 *   pass-through images): capped at 20MB raw and base64-encoded directly.
 */
export async function processAttachment(file: File): Promise<ProcessAttachmentResult> {
  try {
    const resolved = resolveAttachmentFile(file.name, file.type);
    if (!resolved) {
      return {
        attachment: null,
        error: 'Unsupported file type',
      };
    }

    if (resolved.type === 'image' && isCompressibleImageMime(resolved.mimeType)) {
      return await processCompressibleImage(file, resolved.mimeType);
    }

    if (file.size > MAX_FILE_ATTACHMENT_BYTES) {
      return {
        attachment: null,
        error: `File too large (${formatAttachmentSize(file.size)}). Maximum size is 20 MB.`,
      };
    }

    const base64 = await fileToBase64(file);
    return {
      attachment: {
        id: generateUniqueId('att'),
        type: resolved.type,
        mimeType: resolved.mimeType,
        data: base64,
        filename: file.name,
        size: file.size,
      },
    };
  } catch (error) {
    console.error('[attachmentProcessor] Failed to process attachment:', error);
    return {
      attachment: null,
      error: error instanceof Error ? error.message : 'Failed to process attachment',
    };
  }
}

/**
 * Process multiple attachment files, enforcing both the per-message count cap
 * and the cumulative 50 MB raw byte cap across already-staged and new files.
 */
export async function processAttachments(
  files: File[],
  options?: ProcessAttachmentsOptions | number
): Promise<{
  attachments: MessageAttachment[];
  errors: string[];
}> {
  const maxAttachments =
    typeof options === 'number' ? options : (options?.maxAttachments ?? MAX_ATTACHMENTS);
  const existingBytes = typeof options === 'number' ? 0 : (options?.existingBytes ?? 0);

  const attachments: MessageAttachment[] = [];
  const errors: string[] = [];

  const limit = Math.max(0, maxAttachments);
  const filesToProcess = files.slice(0, limit);

  if (files.length > limit) {
    errors.push(`Only the first ${limit} attachments will be attached.`);
  }

  let cumulativeBytes = existingBytes;

  for (const file of filesToProcess) {
    const fileLabel = file.name.trim() || file.type || 'unnamed file';
    const resolved = resolveAttachmentFile(file.name, file.type);
    const isCompressibleImage =
      resolved !== null && resolved.type === 'image' && isCompressibleImageMime(resolved.mimeType);

    // Reject oversized non-compressible files before base64-reading them into memory.
    if (
      resolved !== null &&
      !isCompressibleImage &&
      file.size <= MAX_FILE_ATTACHMENT_BYTES &&
      cumulativeBytes + file.size > MAX_TOTAL_ATTACHMENT_BYTES
    ) {
      errors.push(`${fileLabel}: Total attachment size exceeds 50 MB limit.`);
      continue;
    }

    const processed = await processAttachment(file);
    if (!processed.attachment) {
      if (processed.error) {
        errors.push(`${fileLabel}: ${processed.error}`);
      }
      continue;
    }

    const addedBytes = attachmentByteSize(processed.attachment);
    if (cumulativeBytes + addedBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      errors.push(`${fileLabel}: Total attachment size exceeds 50 MB limit.`);
      continue;
    }

    cumulativeBytes += addedBytes;
    attachments.push(processed.attachment);
  }

  return { attachments, errors };
}
