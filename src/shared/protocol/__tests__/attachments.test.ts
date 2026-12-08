import { describe, it, expect } from 'vitest';
import { uint8ArrayToBase64 } from '../binaryEncoding';
import {
  ATTACHMENT_ACCEPT_ATTRIBUTE,
  COMPRESSIBLE_IMAGE_MIME_TYPES,
  MAX_ATTACHMENTS,
  MAX_FILE_ATTACHMENT_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
  attachmentByteSize,
  attachmentCategoryIcon,
  attachmentDisplayExtension,
  audioFormatForOpenAI,
  decodeAttachmentText,
  defaultAttachmentFilename,
  estimateDecodedBytes,
  extensionForMimeType,
  formatAttachmentSize,
  isBrowserPreviewableImage,
  isCompressibleImageMime,
  normalizeGeminiMimeType,
  resolveAttachmentFile,
  sanitizeBedrockDocumentName,
} from '../attachments';

describe('attachments constants', () => {
  it('defines expected size and count limits', () => {
    expect(MAX_ATTACHMENTS).toBe(10);
    expect(MAX_FILE_ATTACHMENT_BYTES).toBe(20 * 1024 * 1024);
    expect(MAX_TOTAL_ATTACHMENT_BYTES).toBe(50 * 1024 * 1024);
    expect(COMPRESSIBLE_IMAGE_MIME_TYPES).toEqual([
      'image/jpeg',
      'image/png',
      'image/gif',
      'image/webp',
    ]);
  });

  it('includes wildcards and document/text/code extensions in ATTACHMENT_ACCEPT_ATTRIBUTE', () => {
    const tokens = new Set(ATTACHMENT_ACCEPT_ATTRIBUTE.split(','));
    for (const expected of [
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
    ]) {
      expect(tokens.has(expected), `missing ${expected} in accept attribute`).toBe(true);
    }
  });
});

describe('isCompressibleImageMime', () => {
  it('returns true only for jpeg, png, gif, and webp', () => {
    expect(isCompressibleImageMime('image/jpeg')).toBe(true);
    expect(isCompressibleImageMime('image/png')).toBe(true);
    expect(isCompressibleImageMime('image/gif')).toBe(true);
    expect(isCompressibleImageMime('image/webp')).toBe(true);

    expect(isCompressibleImageMime('image/heic')).toBe(false);
    expect(isCompressibleImageMime('image/bmp')).toBe(false);
    expect(isCompressibleImageMime('image/avif')).toBe(false);
    expect(isCompressibleImageMime('image/svg+xml')).toBe(false);
    expect(isCompressibleImageMime('application/pdf')).toBe(false);
  });
});

describe('isBrowserPreviewableImage', () => {
  it('returns true for browser-renderable raster images', () => {
    for (const mimeType of [
      'image/jpeg',
      'image/png',
      'image/gif',
      'image/webp',
      'image/avif',
      'image/bmp',
    ]) {
      expect(isBrowserPreviewableImage({ type: 'image', mimeType })).toBe(true);
    }
  });

  it('returns false for non-previewable images and non-image kinds', () => {
    expect(isBrowserPreviewableImage({ type: 'image', mimeType: 'image/heic' })).toBe(false);
    expect(isBrowserPreviewableImage({ type: 'image', mimeType: 'image/heif' })).toBe(false);
    expect(isBrowserPreviewableImage({ type: 'image', mimeType: 'image/tiff' })).toBe(false);
    expect(isBrowserPreviewableImage({ type: 'text', mimeType: 'image/svg+xml' })).toBe(false);
    expect(isBrowserPreviewableImage({ type: 'document', mimeType: 'application/pdf' })).toBe(
      false
    );
    expect(isBrowserPreviewableImage({ type: 'text', mimeType: 'image/png' })).toBe(false);
  });
});

describe('resolveAttachmentFile', () => {
  it('resolves all supported image types and normalizes aliases', () => {
    expect(resolveAttachmentFile('photo.jpg', 'image/jpeg')).toEqual({
      type: 'image',
      mimeType: 'image/jpeg',
    });
    expect(resolveAttachmentFile('photo.jpg', 'image/jpg')).toEqual({
      type: 'image',
      mimeType: 'image/jpeg',
    });
    expect(resolveAttachmentFile('photo.jpeg', '')).toEqual({
      type: 'image',
      mimeType: 'image/jpeg',
    });
    expect(resolveAttachmentFile('pic.png', 'image/png')).toEqual({
      type: 'image',
      mimeType: 'image/png',
    });
    expect(resolveAttachmentFile('anim.gif', 'image/gif')).toEqual({
      type: 'image',
      mimeType: 'image/gif',
    });
    expect(resolveAttachmentFile('pic.webp', 'image/webp')).toEqual({
      type: 'image',
      mimeType: 'image/webp',
    });
    expect(resolveAttachmentFile('iphone.heic', '')).toEqual({
      type: 'image',
      mimeType: 'image/heic',
    });
    expect(resolveAttachmentFile('iphone.heif', 'application/octet-stream')).toEqual({
      type: 'image',
      mimeType: 'image/heif',
    });
    expect(resolveAttachmentFile('bitmap.bmp', 'image/x-ms-bmp')).toEqual({
      type: 'image',
      mimeType: 'image/bmp',
    });
    expect(resolveAttachmentFile('scan.tif', '')).toEqual({
      type: 'image',
      mimeType: 'image/tiff',
    });
    expect(resolveAttachmentFile('scan.tiff', 'image/tiff')).toEqual({
      type: 'image',
      mimeType: 'image/tiff',
    });
    expect(resolveAttachmentFile('modern.avif', 'image/avif')).toEqual({
      type: 'image',
      mimeType: 'image/avif',
    });
  });

  it('classifies SVG as text rather than raster image', () => {
    expect(resolveAttachmentFile('diagram.svg', 'image/svg+xml')).toEqual({
      type: 'text',
      mimeType: 'image/svg+xml',
    });
    expect(resolveAttachmentFile('diagram.svg', 'image/svg+xml; charset=utf-8')).toEqual({
      type: 'text',
      mimeType: 'image/svg+xml',
    });
    expect(resolveAttachmentFile('diagram.svg', '')).toEqual({
      type: 'text',
      mimeType: 'image/svg+xml',
    });
    expect(resolveAttachmentFile('diagram.svg', 'text/plain')).toEqual({
      type: 'text',
      mimeType: 'image/svg+xml',
    });
  });

  it('resolves all supported document types and normalizes text/rtf', () => {
    const cases: Array<[string, string, string]> = [
      ['report.pdf', 'application/pdf', 'application/pdf'],
      [
        'doc.docx',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ],
      ['legacy.doc', 'application/msword', 'application/msword'],
      [
        'sheet.xlsx',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ],
      ['legacy.xls', 'application/vnd.ms-excel', 'application/vnd.ms-excel'],
      [
        'deck.pptx',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      ],
      ['legacy.ppt', 'application/vnd.ms-powerpoint', 'application/vnd.ms-powerpoint'],
      ['formatted.rtf', 'text/rtf', 'application/rtf'],
      ['formatted.rtf', 'application/rtf', 'application/rtf'],
      [
        'writer.odt',
        'application/vnd.oasis.opendocument.text',
        'application/vnd.oasis.opendocument.text',
      ],
    ];

    for (const [filename, browserMime, expectedMime] of cases) {
      expect(resolveAttachmentFile(filename, browserMime)).toEqual({
        type: 'document',
        mimeType: expectedMime,
      });
      expect(resolveAttachmentFile(filename, '')).toEqual({
        type: 'document',
        mimeType: expectedMime,
      });
    }
  });

  it('resolves text, markup, and code files including MIME aliases and parameters', () => {
    expect(resolveAttachmentFile('notes.txt', 'text/plain; charset=utf-8')).toEqual({
      type: 'text',
      mimeType: 'text/plain',
    });
    expect(resolveAttachmentFile('.env', '')).toEqual({
      type: 'text',
      mimeType: 'text/plain',
    });
    expect(resolveAttachmentFile('README.md', 'text/plain')).toEqual({
      type: 'text',
      mimeType: 'text/markdown',
    });
    expect(resolveAttachmentFile('data.csv', 'text/plain; charset=utf-8')).toEqual({
      type: 'text',
      mimeType: 'text/csv',
    });
    expect(resolveAttachmentFile('data.csv', 'application/vnd.ms-excel')).toEqual({
      type: 'text',
      mimeType: 'text/csv',
    });
    expect(resolveAttachmentFile('table.tsv', '')).toEqual({
      type: 'text',
      mimeType: 'text/tab-separated-values',
    });
    expect(resolveAttachmentFile('page.htm', '')).toEqual({
      type: 'text',
      mimeType: 'text/html',
    });
    expect(resolveAttachmentFile('styles.css', 'text/css')).toEqual({
      type: 'text',
      mimeType: 'text/css',
    });
    expect(resolveAttachmentFile('feed.xml', 'application/xml; charset=utf-8')).toEqual({
      type: 'text',
      mimeType: 'text/xml',
    });
    expect(resolveAttachmentFile('payload.json', 'text/plain')).toEqual({
      type: 'text',
      mimeType: 'application/json',
    });
    expect(resolveAttachmentFile('events.jsonl', '')).toEqual({
      type: 'text',
      mimeType: 'application/json',
    });
    expect(resolveAttachmentFile('events.jsonl', 'application/x-ndjson')).toEqual({
      type: 'text',
      mimeType: 'application/json',
    });
    expect(resolveAttachmentFile('events.jsonl', 'application/jsonl')).toEqual({
      type: 'text',
      mimeType: 'application/json',
    });
    expect(resolveAttachmentFile('events.jsonl', 'application/ndjson')).toEqual({
      type: 'text',
      mimeType: 'application/json',
    });
    expect(resolveAttachmentFile('config.yml', 'application/x-yaml')).toEqual({
      type: 'text',
      mimeType: 'text/yaml',
    });
    expect(resolveAttachmentFile('config.yaml', 'application/yaml')).toEqual({
      type: 'text',
      mimeType: 'text/yaml',
    });
    expect(resolveAttachmentFile('Cargo.toml', 'application/toml')).toEqual({
      type: 'text',
      mimeType: 'text/toml',
    });
    expect(resolveAttachmentFile('index.mjs', 'application/javascript')).toEqual({
      type: 'text',
      mimeType: 'text/javascript',
    });
    expect(resolveAttachmentFile('legacy.js', 'application/x-javascript')).toEqual({
      type: 'text',
      mimeType: 'text/javascript',
    });
    expect(resolveAttachmentFile('App.tsx', '')).toEqual({
      type: 'text',
      mimeType: 'text/typescript',
    });
    expect(resolveAttachmentFile('main.ts', 'video/mp2t')).toEqual({
      type: 'text',
      mimeType: 'text/typescript',
    });
    expect(resolveAttachmentFile('script.py', 'text/plain')).toEqual({
      type: 'text',
      mimeType: 'text/x-python',
    });
  });

  it('resolves all allowlisted source code extensions when browser MIME is empty', () => {
    const sourceExtensions = [
      'go',
      'rs',
      'java',
      'kt',
      'swift',
      'c',
      'h',
      'cpp',
      'hpp',
      'cs',
      'rb',
      'php',
      'sh',
      'bash',
      'zsh',
      'sql',
      'r',
      'lua',
      'dart',
      'scala',
      'tex',
      'diff',
      'patch',
      'log',
      'ini',
      'conf',
      'cfg',
      'env',
    ];

    for (const ext of sourceExtensions) {
      const resolved = resolveAttachmentFile(`sample.${ext}`, '');
      expect(resolved?.type, `expected text for .${ext}`).toBe('text');
      expect(resolved?.mimeType.startsWith('text/'), `expected text/* for .${ext}`).toBe(true);
    }
  });

  it('accepts arbitrary text/* MIME types from the browser after stripping parameters', () => {
    expect(resolveAttachmentFile('captions.vtt', 'text/vtt; charset=utf-8')).toEqual({
      type: 'text',
      mimeType: 'text/vtt',
    });
    expect(resolveAttachmentFile('event.ics', 'TEXT/CALENDAR')).toEqual({
      type: 'text',
      mimeType: 'text/calendar',
    });
    expect(resolveAttachmentFile('Makefile', 'text/plain')).toEqual({
      type: 'text',
      mimeType: 'text/plain',
    });
    expect(resolveAttachmentFile('bad', 'text/')).toBeNull();
  });

  it('resolves all supported audio types, normalizes aliases, and distinguishes audio/webm', () => {
    expect(resolveAttachmentFile('song.mp3', 'audio/mp3')).toEqual({
      type: 'audio',
      mimeType: 'audio/mpeg',
    });
    expect(resolveAttachmentFile('song.mpga', '')).toEqual({
      type: 'audio',
      mimeType: 'audio/mpeg',
    });
    expect(resolveAttachmentFile('clip.wav', 'audio/x-wav')).toEqual({
      type: 'audio',
      mimeType: 'audio/wav',
    });
    expect(resolveAttachmentFile('clip.wav', 'audio/wave')).toEqual({
      type: 'audio',
      mimeType: 'audio/wav',
    });
    expect(resolveAttachmentFile('voice.ogg', 'audio/ogg')).toEqual({
      type: 'audio',
      mimeType: 'audio/ogg',
    });
    expect(resolveAttachmentFile('voice.oga', '')).toEqual({
      type: 'audio',
      mimeType: 'audio/ogg',
    });
    expect(resolveAttachmentFile('voice.opus', '')).toEqual({
      type: 'audio',
      mimeType: 'audio/opus',
    });
    expect(resolveAttachmentFile('lossless.flac', 'audio/x-flac')).toEqual({
      type: 'audio',
      mimeType: 'audio/flac',
    });
    expect(resolveAttachmentFile('track.aac', 'audio/x-aac')).toEqual({
      type: 'audio',
      mimeType: 'audio/aac',
    });
    expect(resolveAttachmentFile('memo.m4a', 'audio/x-m4a')).toEqual({
      type: 'audio',
      mimeType: 'audio/mp4',
    });
    expect(resolveAttachmentFile('memo.m4a', 'audio/m4a')).toEqual({
      type: 'audio',
      mimeType: 'audio/mp4',
    });
    expect(resolveAttachmentFile('voice.webm', 'audio/webm; codecs=opus')).toEqual({
      type: 'audio',
      mimeType: 'audio/webm',
    });
    expect(resolveAttachmentFile('studio.aif', 'audio/x-aiff')).toEqual({
      type: 'audio',
      mimeType: 'audio/aiff',
    });
    expect(resolveAttachmentFile('studio.aiff', '')).toEqual({
      type: 'audio',
      mimeType: 'audio/aiff',
    });
  });

  it('resolves all supported video types including bare .webm as video/webm', () => {
    const cases: Array<[string, string, string]> = [
      ['clip.mp4', 'video/mp4', 'video/mp4'],
      ['clip.webm', 'video/webm', 'video/webm'],
      ['clip.webm', '', 'video/webm'],
      ['clip.webm', 'application/octet-stream', 'video/webm'],
      ['clip.mov', 'video/quicktime', 'video/quicktime'],
      ['clip.mpg', '', 'video/mpeg'],
      ['clip.mpeg', 'video/mpeg', 'video/mpeg'],
      ['clip.avi', 'video/x-msvideo', 'video/x-msvideo'],
      ['clip.avi', 'video/avi', 'video/x-msvideo'],
      ['clip.avi', 'video/msvideo', 'video/x-msvideo'],
      ['clip.mkv', 'video/x-matroska', 'video/x-matroska'],
      ['clip.flv', 'video/x-flv', 'video/x-flv'],
      ['clip.wmv', 'video/x-ms-wmv', 'video/x-ms-wmv'],
      ['clip.3gp', 'video/3gpp', 'video/3gpp'],
    ];

    for (const [filename, browserMime, expectedMime] of cases) {
      expect(resolveAttachmentFile(filename, browserMime)).toEqual({
        type: 'video',
        mimeType: expectedMime,
      });
    }
  });

  it('rejects unsupported binary and unknown files', () => {
    expect(resolveAttachmentFile('setup.exe', 'application/x-msdownload')).toBeNull();
    expect(resolveAttachmentFile('setup.exe', '')).toBeNull();
    expect(resolveAttachmentFile('archive.zip', 'application/zip')).toBeNull();
    expect(resolveAttachmentFile('archive.zip', 'application/octet-stream')).toBeNull();
    expect(resolveAttachmentFile('installer.dmg', 'application/x-apple-diskimage')).toBeNull();
    expect(resolveAttachmentFile('disk.iso', 'application/x-iso9660-image')).toBeNull();
    expect(resolveAttachmentFile('blob.bin', 'application/octet-stream')).toBeNull();
    expect(resolveAttachmentFile('library.dll', '')).toBeNull();
    expect(resolveAttachmentFile('favicon.ico', 'image/x-icon')).toBeNull();
    expect(resolveAttachmentFile('no-extension', '')).toBeNull();
    expect(resolveAttachmentFile('.hidden', '')).toBeNull();
    expect(resolveAttachmentFile('foo.toString', '')).toBeNull();
    expect(resolveAttachmentFile('foo.__proto__', '')).toBeNull();
  });

  it('handles uppercase extensions and directory-prefixed filenames', () => {
    expect(resolveAttachmentFile('folder/SUB/REPORT.PDF', '')).toEqual({
      type: 'document',
      mimeType: 'application/pdf',
    });
    expect(resolveAttachmentFile('C:\\Users\\demo\\Photo.JPG', '')).toEqual({
      type: 'image',
      mimeType: 'image/jpeg',
    });
  });
});

describe('extensionForMimeType', () => {
  it('returns canonical extension without leading dot for known MIME types', () => {
    expect(extensionForMimeType('application/pdf')).toBe('pdf');
    expect(extensionForMimeType('image/jpeg')).toBe('jpg');
    expect(extensionForMimeType('image/jpg')).toBe('jpg');
    expect(extensionForMimeType('audio/mpeg')).toBe('mp3');
    expect(
      extensionForMimeType(
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      )
    ).toBe('docx');
    expect(extensionForMimeType('image/svg+xml')).toBe('svg');
    expect(extensionForMimeType('text/plain; charset=utf-8')).toBe('txt');
    expect(extensionForMimeType('text/rtf')).toBe('rtf');
    expect(extensionForMimeType('application/xml')).toBe('xml');
  });

  it('falls back to safe alphanumeric extension from filename, then bin', () => {
    expect(extensionForMimeType('text/vtt', 'subtitles.vtt')).toBe('vtt');
    expect(extensionForMimeType('application/octet-stream', 'data.PARQUET')).toBe('parquet');
    expect(extensionForMimeType('application/octet-stream', 'unsafe.a$b')).toBe('bin');
    expect(extensionForMimeType('application/octet-stream', '.hidden')).toBe('bin');
    expect(extensionForMimeType('application/octet-stream', 'noext')).toBe('bin');
    expect(extensionForMimeType('application/octet-stream')).toBe('bin');
    expect(extensionForMimeType('')).toBe('bin');
  });
});

describe('defaultAttachmentFilename', () => {
  it('returns trimmed filename when present', () => {
    expect(
      defaultAttachmentFilename({
        id: 'att_1',
        mimeType: 'application/pdf',
        filename: '  quarterly-report.pdf  ',
      })
    ).toBe('quarterly-report.pdf');
  });

  it('synthesizes filename from id and MIME extension when missing or blank', () => {
    expect(defaultAttachmentFilename({ id: 'att_42', mimeType: 'image/jpeg' })).toBe('att_42.jpg');
    expect(
      defaultAttachmentFilename({ id: 'att_43', mimeType: 'application/pdf', filename: '   ' })
    ).toBe('att_43.pdf');
    expect(defaultAttachmentFilename({ id: 'att_44', mimeType: 'audio/mpeg' })).toBe('att_44.mp3');
  });
});

describe('decodeAttachmentText', () => {
  it('decodes UTF-8 base64 payloads including multibyte characters', () => {
    const original = 'Hello, 世界! 🚀\nLine 2';
    const encoded = uint8ArrayToBase64(new TextEncoder().encode(original));
    expect(decodeAttachmentText({ data: encoded })).toBe(original);
  });

  it('decodes empty payload to empty string', () => {
    expect(decodeAttachmentText({ data: '' })).toBe('');
  });
});

describe('estimateDecodedBytes and attachmentByteSize', () => {
  it('computes exact decoded byte length across all padding modulos', () => {
    for (const byteLength of [0, 1, 2, 3, 4, 5, 6, 17, 1024, 4097]) {
      const bytes = new Uint8Array(byteLength);
      const base64 = uint8ArrayToBase64(bytes);
      expect(estimateDecodedBytes(base64)).toBe(byteLength);
    }
  });

  it('handles unpadded and whitespace-wrapped base64', () => {
    expect(estimateDecodedBytes('YQ')).toBe(1);
    expect(estimateDecodedBytes('YWI')).toBe(2);
    expect(estimateDecodedBytes('YWJj\nZA==\n')).toBe(4);
    expect(estimateDecodedBytes('==')).toBe(0);
  });

  it('uses explicit size when present (including 0) and estimates otherwise', () => {
    expect(attachmentByteSize({ data: 'YWJjZA==', size: 1234 })).toBe(1234);
    expect(attachmentByteSize({ data: 'YWJjZA==', size: 0 })).toBe(0);
    expect(attachmentByteSize({ data: 'YWJjZA==' })).toBe(4);
  });
});

describe('formatAttachmentSize', () => {
  it('formats bytes, kilobytes, megabytes, and gigabytes', () => {
    expect(formatAttachmentSize(0)).toBe('0 B');
    expect(formatAttachmentSize(-10)).toBe('0 B');
    expect(formatAttachmentSize(Number.NaN)).toBe('0 B');
    expect(formatAttachmentSize(512)).toBe('512 B');
    expect(formatAttachmentSize(1023)).toBe('1023 B');
    expect(formatAttachmentSize(1024)).toBe('1.0 KB');
    expect(formatAttachmentSize(Math.round(42.3 * 1024))).toBe('42.3 KB');
    expect(formatAttachmentSize(Math.round(3.2 * 1024 * 1024))).toBe('3.2 MB');
    expect(formatAttachmentSize(Math.round(1.5 * 1024 * 1024 * 1024))).toBe('1.5 GB');
  });
});

describe('audioFormatForOpenAI', () => {
  it('maps canonical and aliased audio MIME types to OpenAI format tokens', () => {
    expect(audioFormatForOpenAI('audio/mpeg')).toBe('mp3');
    expect(audioFormatForOpenAI('audio/mp3')).toBe('mp3');
    expect(audioFormatForOpenAI('audio/wav')).toBe('wav');
    expect(audioFormatForOpenAI('audio/x-wav')).toBe('wav');
    expect(audioFormatForOpenAI('audio/wave')).toBe('wav');
    expect(audioFormatForOpenAI('audio/ogg')).toBe('ogg');
    expect(audioFormatForOpenAI('audio/opus')).toBe('opus');
    expect(audioFormatForOpenAI('audio/flac')).toBe('flac');
    expect(audioFormatForOpenAI('audio/x-flac')).toBe('flac');
    expect(audioFormatForOpenAI('audio/aac')).toBe('aac');
    expect(audioFormatForOpenAI('audio/x-aac')).toBe('aac');
    expect(audioFormatForOpenAI('audio/mp4')).toBe('m4a');
    expect(audioFormatForOpenAI('audio/x-m4a')).toBe('m4a');
    expect(audioFormatForOpenAI('audio/m4a')).toBe('m4a');
    expect(audioFormatForOpenAI('audio/webm; codecs=opus')).toBe('webm');
    expect(audioFormatForOpenAI('audio/aiff')).toBe('aiff');
    expect(audioFormatForOpenAI('audio/x-aiff')).toBe('aiff');
  });

  it('falls back to filename extension when MIME type is unknown', () => {
    expect(audioFormatForOpenAI('audio/amr', 'recording.amr')).toBe('amr');
    expect(audioFormatForOpenAI('audio/unknown')).toBe('bin');
  });
});

describe('normalizeGeminiMimeType', () => {
  it('passes through Gemini-accepted text MIME types', () => {
    for (const mimeType of [
      'text/plain',
      'text/html',
      'text/css',
      'text/javascript',
      'text/csv',
      'text/xml',
      'text/markdown',
      'application/json',
      'text/x-python',
    ]) {
      expect(normalizeGeminiMimeType({ type: 'text', mimeType })).toBe(mimeType);
    }
    expect(normalizeGeminiMimeType({ type: 'text', mimeType: 'application/xml' })).toBe('text/xml');
    expect(normalizeGeminiMimeType({ type: 'text', mimeType: 'application/javascript' })).toBe(
      'text/javascript'
    );
  });

  it('maps other text and code MIME types to text/plain', () => {
    for (const mimeType of [
      'text/typescript',
      'text/yaml',
      'image/svg+xml',
      'text/toml',
      'text/x-rust',
      'text/x-go',
      'text/x-shellscript',
    ]) {
      expect(normalizeGeminiMimeType({ type: 'text', mimeType })).toBe('text/plain');
    }
  });

  it('returns non-text attachment MIME types unchanged', () => {
    expect(normalizeGeminiMimeType({ type: 'image', mimeType: 'image/png' })).toBe('image/png');
    expect(normalizeGeminiMimeType({ type: 'document', mimeType: 'application/pdf' })).toBe(
      'application/pdf'
    );
    expect(normalizeGeminiMimeType({ type: 'audio', mimeType: 'audio/mpeg' })).toBe('audio/mpeg');
    expect(normalizeGeminiMimeType({ type: 'video', mimeType: 'video/mp4' })).toBe('video/mp4');
  });
});

describe('sanitizeBedrockDocumentName', () => {
  it('replaces disallowed chars, collapses whitespace, and trims', () => {
    expect(sanitizeBedrockDocumentName('report.pdf')).toBe('report-pdf');
    expect(sanitizeBedrockDocumentName('  Q1   2026 (final) [v2].docx  ')).toBe(
      'Q1 2026 (final) [v2]-docx'
    );
    expect(sanitizeBedrockDocumentName('notes\t\nfile@v1!.txt')).toBe('notes file-v1--txt');
  });

  it('falls back to document when empty or whitespace-only', () => {
    expect(sanitizeBedrockDocumentName('')).toBe('document');
    expect(sanitizeBedrockDocumentName('   \t\n  ')).toBe('document');
  });
});

describe('attachmentDisplayExtension', () => {
  it('returns short uppercase badge from filename or MIME type', () => {
    expect(attachmentDisplayExtension({ mimeType: 'application/pdf', filename: 'doc.pdf' })).toBe(
      'PDF'
    );
    expect(
      attachmentDisplayExtension({
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      })
    ).toBe('DOCX');
    expect(attachmentDisplayExtension({ mimeType: 'audio/mpeg' })).toBe('MP3');
    expect(attachmentDisplayExtension({ mimeType: 'text/x-python', filename: 'main.py' })).toBe(
      'PY'
    );
    expect(attachmentDisplayExtension({ mimeType: 'text/typescript', filename: 'App.tsx' })).toBe(
      'TSX'
    );
    expect(attachmentDisplayExtension({ mimeType: 'text/plain', filename: 'error.log' })).toBe(
      'LOG'
    );
    expect(attachmentDisplayExtension({ mimeType: 'text/plain', filename: '.env' })).toBe('ENV');
    expect(
      attachmentDisplayExtension({ mimeType: 'text/markdown', filename: 'README.markdown' })
    ).toBe('MD');
    expect(attachmentDisplayExtension({ mimeType: 'application/pdf', filename: 'lie.txt' })).toBe(
      'PDF'
    );
    expect(
      attachmentDisplayExtension({ mimeType: 'application/octet-stream', filename: 'track.vtt' })
    ).toBe('VTT');
    expect(attachmentDisplayExtension({ mimeType: 'application/octet-stream' })).toBe('BIN');
  });
});

describe('attachmentCategoryIcon', () => {
  it('maps each attachment kind and Office sub-type to the expected icon', () => {
    expect(attachmentCategoryIcon({ type: 'document', mimeType: 'application/pdf' })).toBe('📄');
    expect(
      attachmentCategoryIcon({
        type: 'document',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      })
    ).toBe('📄');
    expect(attachmentCategoryIcon({ type: 'document', mimeType: 'application/msword' })).toBe('📄');
    expect(
      attachmentCategoryIcon({
        type: 'document',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      })
    ).toBe('📊');
    expect(attachmentCategoryIcon({ type: 'document', mimeType: 'application/vnd.ms-excel' })).toBe(
      '📊'
    );
    expect(
      attachmentCategoryIcon({
        type: 'document',
        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      })
    ).toBe('📑');
    expect(
      attachmentCategoryIcon({ type: 'document', mimeType: 'application/vnd.ms-powerpoint' })
    ).toBe('📑');
    expect(attachmentCategoryIcon({ type: 'text', mimeType: 'text/plain' })).toBe('📝');
    expect(attachmentCategoryIcon({ type: 'text', mimeType: 'text/x-python' })).toBe('📝');
    expect(attachmentCategoryIcon({ type: 'audio', mimeType: 'audio/mpeg' })).toBe('🎵');
    expect(attachmentCategoryIcon({ type: 'video', mimeType: 'video/mp4' })).toBe('🎬');
    expect(attachmentCategoryIcon({ type: 'image', mimeType: 'image/png' })).toBe('🖼️');
  });
});
