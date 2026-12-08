import { base64ToUint8Array } from './binaryEncoding';
import type { AttachmentKind, MessageAttachment } from './types';

export const MAX_ATTACHMENTS = 10;
export const MAX_FILE_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_TOTAL_ATTACHMENT_BYTES = 50 * 1024 * 1024;

export const COMPRESSIBLE_IMAGE_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
] as const;

export type CompressibleImageMimeType = (typeof COMPRESSIBLE_IMAGE_MIME_TYPES)[number];

export const ATTACHMENT_ACCEPT_ATTRIBUTE = [
  'image/*',
  'audio/*',
  'video/*',
  'text/*',
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.rtf',
  '.odt',
  '.md',
  '.markdown',
  '.csv',
  '.tsv',
  '.json',
  '.jsonl',
  '.yaml',
  '.yml',
  '.toml',
  '.xml',
  '.svg',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.tsx',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.swift',
  '.c',
  '.h',
  '.cpp',
  '.hpp',
  '.cs',
  '.rb',
  '.php',
  '.sh',
  '.bash',
  '.zsh',
  '.sql',
  '.r',
  '.lua',
  '.dart',
  '.scala',
  '.tex',
  '.diff',
  '.patch',
  '.log',
  '.ini',
  '.conf',
  '.cfg',
  '.env',
].join(',');

interface AttachmentTypeEntry {
  readonly type: AttachmentKind;
  readonly mimeType: string;
  readonly primaryExtension: string;
  readonly extensions: readonly string[];
  readonly aliases?: readonly string[];
}

const ATTACHMENT_TYPE_ENTRIES: readonly AttachmentTypeEntry[] = [
  // Images
  {
    type: 'image',
    mimeType: 'image/jpeg',
    primaryExtension: 'jpg',
    extensions: ['jpg', 'jpeg'],
    aliases: ['image/jpg'],
  },
  { type: 'image', mimeType: 'image/png', primaryExtension: 'png', extensions: ['png'] },
  { type: 'image', mimeType: 'image/gif', primaryExtension: 'gif', extensions: ['gif'] },
  { type: 'image', mimeType: 'image/webp', primaryExtension: 'webp', extensions: ['webp'] },
  { type: 'image', mimeType: 'image/heic', primaryExtension: 'heic', extensions: ['heic'] },
  { type: 'image', mimeType: 'image/heif', primaryExtension: 'heif', extensions: ['heif'] },
  {
    type: 'image',
    mimeType: 'image/bmp',
    primaryExtension: 'bmp',
    extensions: ['bmp'],
    aliases: ['image/x-ms-bmp', 'image/x-bmp'],
  },
  { type: 'image', mimeType: 'image/tiff', primaryExtension: 'tiff', extensions: ['tif', 'tiff'] },
  { type: 'image', mimeType: 'image/avif', primaryExtension: 'avif', extensions: ['avif'] },

  // Documents
  { type: 'document', mimeType: 'application/pdf', primaryExtension: 'pdf', extensions: ['pdf'] },
  {
    type: 'document',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    primaryExtension: 'docx',
    extensions: ['docx'],
  },
  {
    type: 'document',
    mimeType: 'application/msword',
    primaryExtension: 'doc',
    extensions: ['doc'],
  },
  {
    type: 'document',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    primaryExtension: 'xlsx',
    extensions: ['xlsx'],
  },
  {
    type: 'document',
    mimeType: 'application/vnd.ms-excel',
    primaryExtension: 'xls',
    extensions: ['xls'],
  },
  {
    type: 'document',
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    primaryExtension: 'pptx',
    extensions: ['pptx'],
  },
  {
    type: 'document',
    mimeType: 'application/vnd.ms-powerpoint',
    primaryExtension: 'ppt',
    extensions: ['ppt'],
  },
  {
    type: 'document',
    mimeType: 'application/rtf',
    primaryExtension: 'rtf',
    extensions: ['rtf'],
    aliases: ['text/rtf'],
  },
  {
    type: 'document',
    mimeType: 'application/vnd.oasis.opendocument.text',
    primaryExtension: 'odt',
    extensions: ['odt'],
  },

  // Text, markup, and source code
  {
    type: 'text',
    mimeType: 'text/plain',
    primaryExtension: 'txt',
    extensions: ['txt', 'log', 'ini', 'conf', 'cfg', 'env'],
  },
  {
    type: 'text',
    mimeType: 'text/markdown',
    primaryExtension: 'md',
    extensions: ['md', 'markdown'],
    aliases: ['text/x-markdown'],
  },
  { type: 'text', mimeType: 'text/csv', primaryExtension: 'csv', extensions: ['csv'] },
  {
    type: 'text',
    mimeType: 'text/tab-separated-values',
    primaryExtension: 'tsv',
    extensions: ['tsv'],
  },
  { type: 'text', mimeType: 'text/html', primaryExtension: 'html', extensions: ['html', 'htm'] },
  { type: 'text', mimeType: 'text/css', primaryExtension: 'css', extensions: ['css'] },
  {
    type: 'text',
    mimeType: 'text/xml',
    primaryExtension: 'xml',
    extensions: ['xml'],
    aliases: ['application/xml'],
  },
  {
    type: 'text',
    mimeType: 'application/json',
    primaryExtension: 'json',
    extensions: ['json', 'jsonl'],
    aliases: ['application/x-ndjson', 'application/jsonl', 'application/ndjson'],
  },
  {
    type: 'text',
    mimeType: 'text/yaml',
    primaryExtension: 'yaml',
    extensions: ['yaml', 'yml'],
    aliases: ['application/x-yaml', 'application/yaml'],
  },
  {
    type: 'text',
    mimeType: 'text/toml',
    primaryExtension: 'toml',
    extensions: ['toml'],
    aliases: ['application/toml'],
  },
  // Vision APIs reject SVG raster blocks while models read SVG markup directly.
  { type: 'text', mimeType: 'image/svg+xml', primaryExtension: 'svg', extensions: ['svg'] },
  {
    type: 'text',
    mimeType: 'text/javascript',
    primaryExtension: 'js',
    extensions: ['js', 'mjs', 'cjs', 'jsx'],
    aliases: ['application/javascript', 'application/x-javascript'],
  },
  {
    type: 'text',
    mimeType: 'text/typescript',
    primaryExtension: 'ts',
    extensions: ['ts', 'tsx'],
    aliases: ['application/typescript'],
  },
  { type: 'text', mimeType: 'text/x-python', primaryExtension: 'py', extensions: ['py'] },
  { type: 'text', mimeType: 'text/x-go', primaryExtension: 'go', extensions: ['go'] },
  { type: 'text', mimeType: 'text/x-rust', primaryExtension: 'rs', extensions: ['rs'] },
  {
    type: 'text',
    mimeType: 'text/x-java',
    primaryExtension: 'java',
    extensions: ['java'],
    aliases: ['text/x-java-source'],
  },
  { type: 'text', mimeType: 'text/x-kotlin', primaryExtension: 'kt', extensions: ['kt'] },
  { type: 'text', mimeType: 'text/x-swift', primaryExtension: 'swift', extensions: ['swift'] },
  {
    type: 'text',
    mimeType: 'text/x-c',
    primaryExtension: 'c',
    extensions: ['c', 'h'],
    aliases: ['text/x-csrc', 'text/x-chdr'],
  },
  {
    type: 'text',
    mimeType: 'text/x-c++',
    primaryExtension: 'cpp',
    extensions: ['cpp', 'hpp'],
    aliases: ['text/x-c++src', 'text/x-c++hdr'],
  },
  { type: 'text', mimeType: 'text/x-csharp', primaryExtension: 'cs', extensions: ['cs'] },
  {
    type: 'text',
    mimeType: 'text/x-ruby',
    primaryExtension: 'rb',
    extensions: ['rb'],
    aliases: ['application/x-ruby'],
  },
  {
    type: 'text',
    mimeType: 'text/x-php',
    primaryExtension: 'php',
    extensions: ['php'],
    aliases: ['application/x-php', 'application/x-httpd-php'],
  },
  {
    type: 'text',
    mimeType: 'text/x-shellscript',
    primaryExtension: 'sh',
    extensions: ['sh', 'bash', 'zsh'],
    aliases: ['application/x-sh', 'text/x-sh'],
  },
  {
    type: 'text',
    mimeType: 'text/x-sql',
    primaryExtension: 'sql',
    extensions: ['sql'],
    aliases: ['application/sql', 'application/x-sql'],
  },
  { type: 'text', mimeType: 'text/x-r', primaryExtension: 'r', extensions: ['r'] },
  { type: 'text', mimeType: 'text/x-lua', primaryExtension: 'lua', extensions: ['lua'] },
  { type: 'text', mimeType: 'text/x-dart', primaryExtension: 'dart', extensions: ['dart'] },
  { type: 'text', mimeType: 'text/x-scala', primaryExtension: 'scala', extensions: ['scala'] },
  {
    type: 'text',
    mimeType: 'text/x-tex',
    primaryExtension: 'tex',
    extensions: ['tex'],
    aliases: ['application/x-tex', 'application/x-latex'],
  },
  {
    type: 'text',
    mimeType: 'text/x-diff',
    primaryExtension: 'diff',
    extensions: ['diff', 'patch'],
  },

  // Audio
  {
    type: 'audio',
    mimeType: 'audio/mpeg',
    primaryExtension: 'mp3',
    extensions: ['mp3', 'mpga'],
    aliases: ['audio/mp3'],
  },
  {
    type: 'audio',
    mimeType: 'audio/wav',
    primaryExtension: 'wav',
    extensions: ['wav'],
    aliases: ['audio/x-wav', 'audio/wave', 'audio/vnd.wave'],
  },
  { type: 'audio', mimeType: 'audio/ogg', primaryExtension: 'ogg', extensions: ['ogg', 'oga'] },
  { type: 'audio', mimeType: 'audio/opus', primaryExtension: 'opus', extensions: ['opus'] },
  {
    type: 'audio',
    mimeType: 'audio/flac',
    primaryExtension: 'flac',
    extensions: ['flac'],
    aliases: ['audio/x-flac'],
  },
  {
    type: 'audio',
    mimeType: 'audio/aac',
    primaryExtension: 'aac',
    extensions: ['aac'],
    aliases: ['audio/x-aac'],
  },
  {
    type: 'audio',
    mimeType: 'audio/mp4',
    primaryExtension: 'm4a',
    extensions: ['m4a'],
    aliases: ['audio/x-m4a', 'audio/m4a'],
  },
  // Bare .webm resolves to video/webm; audio/webm is preserved when the browser reports it.
  { type: 'audio', mimeType: 'audio/webm', primaryExtension: 'webm', extensions: [] },
  {
    type: 'audio',
    mimeType: 'audio/aiff',
    primaryExtension: 'aiff',
    extensions: ['aiff', 'aif'],
    aliases: ['audio/x-aiff'],
  },

  // Video
  { type: 'video', mimeType: 'video/mp4', primaryExtension: 'mp4', extensions: ['mp4'] },
  { type: 'video', mimeType: 'video/webm', primaryExtension: 'webm', extensions: ['webm'] },
  { type: 'video', mimeType: 'video/quicktime', primaryExtension: 'mov', extensions: ['mov'] },
  {
    type: 'video',
    mimeType: 'video/mpeg',
    primaryExtension: 'mpeg',
    extensions: ['mpeg', 'mpg'],
  },
  {
    type: 'video',
    mimeType: 'video/x-msvideo',
    primaryExtension: 'avi',
    extensions: ['avi'],
    aliases: ['video/avi', 'video/msvideo'],
  },
  { type: 'video', mimeType: 'video/x-matroska', primaryExtension: 'mkv', extensions: ['mkv'] },
  { type: 'video', mimeType: 'video/x-flv', primaryExtension: 'flv', extensions: ['flv'] },
  { type: 'video', mimeType: 'video/x-ms-wmv', primaryExtension: 'wmv', extensions: ['wmv'] },
  { type: 'video', mimeType: 'video/3gpp', primaryExtension: '3gp', extensions: ['3gp'] },
];

const MIME_ALIASES = new Map<string, string>();
const MIME_REGISTRY = new Map<string, AttachmentTypeEntry>();
const EXTENSION_REGISTRY = new Map<string, AttachmentTypeEntry>();

for (const entry of ATTACHMENT_TYPE_ENTRIES) {
  MIME_REGISTRY.set(entry.mimeType, entry);
  if (entry.aliases) {
    for (const alias of entry.aliases) {
      MIME_ALIASES.set(alias, entry.mimeType);
    }
  }
  for (const ext of entry.extensions) {
    EXTENSION_REGISTRY.set(ext, entry);
  }
}

const BROWSER_PREVIEWABLE_IMAGE_MIMES = new Set<string>([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
]);

const OPENAI_AUDIO_FORMATS = new Map<string, string>([
  ['audio/mpeg', 'mp3'],
  ['audio/wav', 'wav'],
  ['audio/ogg', 'ogg'],
  ['audio/opus', 'opus'],
  ['audio/flac', 'flac'],
  ['audio/aac', 'aac'],
  ['audio/mp4', 'm4a'],
  ['audio/webm', 'webm'],
  ['audio/aiff', 'aiff'],
]);

const GEMINI_ACCEPTED_TEXT_MIMES = new Set<string>([
  'text/plain',
  'text/html',
  'text/css',
  'text/javascript',
  'text/csv',
  'text/xml',
  'text/markdown',
  'application/json',
  'text/x-python',
]);

const SPREADSHEET_MIMES = new Set<string>([
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
]);

const PRESENTATION_MIMES = new Set<string>([
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.ms-powerpoint',
]);

const GENERIC_TEXT_MIME_RE = /^text\/[a-z0-9][a-z0-9.+-]*$/;
const SAFE_EXTENSION_RE = /^[a-z0-9]{1,16}$/;
const MAX_BADGE_EXT_LENGTH = 5;

function normalizeMimeType(rawMimeType: string): string {
  const baseMime = rawMimeType.split(';')[0].trim().toLowerCase();
  return MIME_ALIASES.get(baseMime) ?? baseMime;
}

function extractFilenameExtension(filename: string): string | null {
  const trimmed = filename.trim();
  if (!trimmed) return null;
  const lastSlash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  const basename = lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed;
  if (!basename || basename === '.' || basename === '..') return null;

  const lowerBasename = basename.toLowerCase();
  // Dotfiles normally have no extension, but `.env` is explicitly allowlisted.
  if (lowerBasename === '.env') return 'env';

  const dotIndex = lowerBasename.lastIndexOf('.');
  if (dotIndex <= 0 || dotIndex === lowerBasename.length - 1) return null;
  return lowerBasename.slice(dotIndex + 1);
}

export function isCompressibleImageMime(mimeType: string): mimeType is CompressibleImageMimeType {
  return (COMPRESSIBLE_IMAGE_MIME_TYPES as readonly string[]).includes(mimeType);
}

export function isBrowserPreviewableImage(
  attachment: Pick<MessageAttachment, 'type' | 'mimeType'>
): boolean {
  return (
    attachment.type === 'image' &&
    BROWSER_PREVIEWABLE_IMAGE_MIMES.has(normalizeMimeType(attachment.mimeType))
  );
}

export function resolveAttachmentFile(
  filename: string,
  browserMimeType: string
): { type: AttachmentKind; mimeType: string } | null {
  const normalizedMime = normalizeMimeType(browserMimeType);
  const ext = extractFilenameExtension(filename);
  const extEntry = ext ? EXTENSION_REGISTRY.get(ext) : undefined;

  if (!normalizedMime || normalizedMime === 'application/octet-stream') {
    return extEntry ? { type: extEntry.type, mimeType: extEntry.mimeType } : null;
  }

  // Common OS MIME-table collisions: TypeScript `.ts` reported as MPEG-TS,
  // and `.csv` reported as Excel on Windows.
  if (normalizedMime === 'video/mp2t' && ext === 'ts') {
    return { type: 'text', mimeType: 'text/typescript' };
  }
  if (normalizedMime === 'application/vnd.ms-excel' && ext === 'csv') {
    return { type: 'text', mimeType: 'text/csv' };
  }

  if (normalizedMime === 'text/plain' && extEntry?.type === 'text') {
    return { type: 'text', mimeType: extEntry.mimeType };
  }

  const mimeEntry = MIME_REGISTRY.get(normalizedMime);
  if (mimeEntry) {
    return { type: mimeEntry.type, mimeType: mimeEntry.mimeType };
  }

  if (GENERIC_TEXT_MIME_RE.test(normalizedMime)) {
    return { type: 'text', mimeType: normalizedMime };
  }

  return null;
}

export function extensionForMimeType(mimeType: string, filename?: string): string {
  const normalized = normalizeMimeType(mimeType);
  const entry = MIME_REGISTRY.get(normalized);
  if (entry) return entry.primaryExtension;

  if (filename) {
    const ext = extractFilenameExtension(filename);
    if (ext && SAFE_EXTENSION_RE.test(ext)) {
      return ext;
    }
  }

  return 'bin';
}

export function defaultAttachmentFilename(
  attachment: Pick<MessageAttachment, 'id' | 'mimeType' | 'filename'>
): string {
  const trimmed = attachment.filename?.trim();
  if (trimmed) return trimmed;
  return `${attachment.id}.${extensionForMimeType(attachment.mimeType)}`;
}

export function decodeAttachmentText(attachment: Pick<MessageAttachment, 'data'>): string {
  return new TextDecoder().decode(base64ToUint8Array(attachment.data));
}

export function estimateDecodedBytes(base64: string): number {
  const compact = /\s/.test(base64) ? base64.replace(/\s+/g, '') : base64;
  if (compact.length === 0) return 0;

  let padding = 0;
  if (compact.endsWith('==')) {
    padding = 2;
  } else if (compact.endsWith('=')) {
    padding = 1;
  }

  return Math.max(0, Math.floor((compact.length * 3) / 4) - padding);
}

export function attachmentByteSize(attachment: Pick<MessageAttachment, 'data' | 'size'>): number {
  return attachment.size ?? estimateDecodedBytes(attachment.data);
}

export function formatAttachmentSize(bytes: number): string {
  const safeBytes = !Number.isFinite(bytes) || bytes <= 0 ? 0 : bytes;
  if (safeBytes < 1024) {
    return `${Math.round(safeBytes)} B`;
  }
  if (safeBytes < 1024 * 1024) {
    return `${(safeBytes / 1024).toFixed(1)} KB`;
  }
  if (safeBytes < 1024 * 1024 * 1024) {
    return `${(safeBytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(safeBytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function audioFormatForOpenAI(mimeType: string, filename?: string): string {
  const normalized = normalizeMimeType(mimeType);
  return OPENAI_AUDIO_FORMATS.get(normalized) ?? extensionForMimeType(normalized, filename);
}

export function normalizeGeminiMimeType(
  attachment: Pick<MessageAttachment, 'type' | 'mimeType'>
): string {
  if (attachment.type !== 'text') {
    return attachment.mimeType;
  }
  const normalized = normalizeMimeType(attachment.mimeType);
  return GEMINI_ACCEPTED_TEXT_MIMES.has(normalized) ? normalized : 'text/plain';
}

export function sanitizeBedrockDocumentName(filename: string): string {
  const sanitized = filename
    .replace(/[^a-zA-Z0-9\s\-()[\]]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  return sanitized || 'document';
}

export function attachmentDisplayExtension(
  attachment: Pick<MessageAttachment, 'mimeType' | 'filename'>
): string {
  const normalizedMime = normalizeMimeType(attachment.mimeType);
  if (attachment.filename) {
    const ext = extractFilenameExtension(attachment.filename);
    if (ext && ext.length <= MAX_BADGE_EXT_LENGTH) {
      const extEntry = EXTENSION_REGISTRY.get(ext);
      if (
        extEntry &&
        (extEntry.mimeType === normalizedMime ||
          (normalizedMime === 'text/plain' && extEntry.type === 'text'))
      ) {
        return ext.toUpperCase();
      }
    }
  }
  return extensionForMimeType(attachment.mimeType, attachment.filename).toUpperCase();
}

export function attachmentCategoryIcon(
  attachment: Pick<MessageAttachment, 'type' | 'mimeType'>
): string {
  switch (attachment.type) {
    case 'image':
      return '🖼️';
    case 'audio':
      return '🎵';
    case 'video':
      return '🎬';
    case 'text':
      return '📝';
    case 'document': {
      const normalized = normalizeMimeType(attachment.mimeType);
      if (SPREADSHEET_MIMES.has(normalized)) return '📊';
      if (PRESENTATION_MIMES.has(normalized)) return '📑';
      return '📄';
    }
  }
}
